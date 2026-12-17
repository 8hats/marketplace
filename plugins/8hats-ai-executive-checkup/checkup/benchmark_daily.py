"""Local, screened calendar aggregates for Benchmark Board."""
from bisect import bisect_left
from collections import Counter, defaultdict
from datetime import date, datetime, time, timedelta, timezone
from functools import lru_cache
import json
import math
from pathlib import Path
import re
from statistics import median

import raw_skeleton

FILENAME = 'diagnostic-benchmark-daily.json'
SCHEMA_FILE = 'benchmark-daily-v1.schema.json'
KINDS = ('all', 'coding', 'non_coding', 'mixed', 'unknown')
METRICS = ('sent_back', 'no_proof', 'short_brief', 'closed_solo', 'sustained', 'trifle', 'reminders')
COUNTS = ('tasks', 'estimated_starts', 'session_starts', 'active_seconds', 'person_turns',
          'agent_events', 'tool_calls', 'active_minutes', 'minutes_ge2', 'peak_concurrent',
          'overnight_autonomous_minutes', 'overnight_attended_minutes', 'tokens', 'known_tokens', 'tokens_cache_read', 'tokens_output',
          'labeled_tasks', 'explicitly_accepted', 'touched_code_tasks',
          'coding_tasks', 'non_coding_tasks', 'mixed_tasks', 'unknown_tasks')
ROLE_TREE = {
    'founder_ceo': ('founder_solo_preseed', 'founder_seed_early', 'founder_growth_scale',
                    'founder_agency_services', 'md_country_head'),
    'fractional_advisor': ('fractional_cfo', 'fractional_cmo', 'fractional_coo', 'fractional_cto',
                           'fractional_cpo', 'fractional_chro', 'management_consultant', 'executive_advisor'),
    'executive_ops': ('exec_coo_cos', 'exec_strategy_pmo', 'exec_cio_ciso_it',
                      'exec_finance_legal', 'exec_gr_expansion'),
    'product_growth_revenue': ('pgr_product', 'pgr_marketing_growth', 'pgr_sales_bd_partnerships'),
    'people_ld_education': ('ple_hr_talent', 'ple_ld_edtech', 'ple_academic_dean'),
    'builder': ('builder_tech_founder', 'builder_indie', 'builder_ai_systems'),
    'investor_researcher': ('ir_investor_vc', 'ir_researcher_analyst'),
    'other': ('other_unspecified',),
}
PROVIDERS = raw_skeleton.PROVIDERS
DEFAULT_DAYS = 14
# Day spans with rolling statistics. 14 is the default full window;
# 30 stays for longer explicit windows so older 30-day consumers keep their rows.
SPANS = (1, 7, 14, 30)
SLICES = {'non_coding': 'business', 'coding': 'engineering', 'mixed': 'mixed', 'unknown': 'unknown'}
OUTCOME_FIELDS = ('starts', 'outcome_d', 'delivered_outcomes', 'checked_n', 'clean_n', 'returned_only_n',
                  'no_proof_only_n', 'both_n', 'total_return_events', 'quick_1turn_n', 'standard_n',
                  'deep_autonomous_n')
QUICK_MAX_SEC, DEEP_MIN_SEC = 180, 900
MAX_BYTES = 2 * 1024 * 1024
# The Benchmark Board window: the 14 full
# calendar days before the scan day, the diagnostic's own window.
WINDOW_DAYS = DEFAULT_DAYS


def parse_role(value):
    group, sep, sub = value.partition(':')
    if group not in ROLE_TREE or (sep and sub not in ROLE_TREE[group]):
        raise ValueError('Select a registered Benchmark Board role.')
    return {'role_group': group, **({'role_sub': sub} if sep else {})}


def suggest_role(calls):
    """Suggest only fixed broad categories when structural evidence is strong."""
    mix = Counter(kind for _, kind in calls if kind != 'unknown')
    if sum(mix.values()) >= 10:
        for kind, group in (('coding', 'builder'), ('research', 'investor_researcher')):
            if mix[kind] * 4 >= sum(mix.values()) * 3:
                return {'role_group': group}
    return {'role_group': 'other'}


def ratio(n=0, d=0, eligible=0, reason=None, covered=None):
    return dict(n=n, d=d, covered=d if covered is None else covered, eligible=eligible,
                reason=reason or (None if d else 'no_data'))


def task_observations(group, proofs, source, start, end, longest, labels):
    """Use AU pause and exchange judgments, retaining their separate denominators."""
    from au_signs import _exchange, _task_pauses
    from au_trace import REV

    returned = any(label['kind'] in ('sent_back', 'took_over') for _, _, label in group[1:])
    claims = [label.get('proof') for label in proofs if label.get('claims_done')]
    result = {'sent_back': ratio(int(returned), 1, 1),
              'no_proof': ratio(claims.count('none'), len(claims), len(claims)),
              'sustained': ratio(int(longest is not None and longest >= 180), int(longest is not None), 1),
              'reminders': ratio(sum(flags[3] for _, flags, _ in group) if longest is not None else 0,
                                 int(longest is not None), 1)}
    trace = source.get('trace') or {}
    trusted = (trace.get('rev') == REV and trace.get('ordered')
               and not any(a < end and b >= start for a, b in trace.get('disorder', ())))
    pauses = list(_task_pauses(source, labels, start, end)) if trusted and source.get('pauses') else []
    if group[0][1][1] == 'short_<15':
        delivery = next((p[1] for p in pauses if p[4] == 'result_delivered' and p[1] is not None), None)
        asked = any((ask is not None and (delivery is None or ask <= delivery))
                    or (pos is not None and (delivery is None or pos < delivery)
                        and (kind in ('required_question', 'mixed_required') or status == 'adds_input'))
                    for _, pos, ask, _, kind, status in pauses)
        unclear = any(status in ('unknown', 'unanswered', 'excluded')
                      and any(at is not None and (delivery is None or at < delivery) for at in (pos, ask))
                      for _, pos, ask, _, _, status in pauses)
        known = returned or asked or (delivery is not None and not unclear)
        result['short_brief'] = ratio(int(known and not (returned or asked)), int(known), 1,
                                      None if known else 'partial')
    exchange = None
    if trusted:
        delivery_at = next((p[1] for p in pauses if p[4] == 'result_delivered' and p[1] is not None
                            and any(start < action[0] <= p[1] for action in trace['work'])), end)
        uncertain = any(start < at < end and at <= delivery_at
                        and (kind in ('ambiguous', 'waiting', 'unresolved', 'partial_send')
                             or finished is not None and finished > delivery_at)
                        for at, _, kind, finished, *_ in trace['work'])
        exchange = _exchange(trace, pauses, start, end, cutoff=delivery_at if uncertain else None,
                             interventions={pos for pos, _, label in group[1:]
                                            if label['kind'] in ('sent_back', 'took_over')})
    result['closed_solo'] = ratio(int(bool(exchange)), int(exchange is not None), 1,
                                  None if exchange is not None else 'unsupported')
    statuses = {p[-1] for p in pauses}
    classified = bool(statuses & {'approval', 'adds_input'})
    eligible = (not (statuses & {'unknown', 'unanswered', 'excluded'})
                and ('question_window' not in statuses or classified)
                and (classified or any(pos is not None or ask is not None for _, pos, ask, *_ in pauses)))
    result['trifle'] = ratio(sum(p[-1] == 'approval' for p in pauses) if eligible else 0, int(eligible), 1,
                             None if eligible else 'unsupported')
    return result


def dated_stretches(rows):
    start = last = None
    for stamp, role in rows:
        if role != 'agent' or (start is not None and stamp - (last if last is not None else start) > 1800):
            if last is not None and last > start:
                yield start, last - start
            start, last = (stamp if role == 'person' else None), None
        elif start is not None:
            last = stamp
    if last is not None and last > start:
        yield start, last - start


def merge_ratios(values, partial=False):
    totals = {key: sum(v[key] for v in values) for key in ('n', 'd', 'covered', 'eligible')}
    reasons = {v['reason'] for v in values} - {None, 'no_data'}
    reason = ('partial' if partial or 'partial' in reasons or (reasons and totals['d'])
              else 'unsupported' if reasons else None)
    return ratio(totals['n'], totals['d'], totals['eligible'], reason, totals['covered'])


class DailyProjection:
    def __init__(self, scans, local_day, is_local, night_wall=None):
        self.is_local = is_local
        # Share counters bucket UTC days but still judge night on the person's local clock.
        self.night_wall = night_wall
        self.scans = scans
        self.local_day = local_day
        self.counts = [Counter() for _ in scans]
        self.labels = [Counter() for _ in scans]
        self.minutes = [Counter() for _ in scans]
        self.roots = []
        self.humans = set()
        self.stretches = [[] for _ in scans]
        self.longest = [[] for _ in scans]
        self.passages = [defaultdict(set) for _ in scans]
        self.quality = [defaultdict(list) for _ in scans]
        self.outcomes = [Counter() for _ in scans]
        self.activity = set()
        self.sessions = 0
        self.calls = []
        self.task_log = []      # (session index, first turn, delivered, clean business) per labelled task

    def result(self, capped, calibrated, sdk_mode, sampled=False):
        buckets = []
        humans = sorted(stamp for stamp, role in self.humans if role == 'person')
        known_night = ((self.is_local or self.night_wall is not None)
                       and all(role != 'unknown' for _, role in self.humans))
        for i, scan in enumerate(self.scans):
            counts, labels, minutes = self.counts[i], self.labels[i], self.minutes[i]
            # A stratified-day-v1 sample is complete by design: the items it did
            # not draw and the starts it estimates are weighted in window_outcomes, not gaps. Only a drawn item without its
            # label (or, unsampled, any unlabelled item) is a real gap.
            sample_gap = labels['omitted'] or counts['estimated_starts']
            gap = labels['missing'] or (sample_gap and (not sampled or not labels['labelled']))
            coverage = 'unavailable' if gap and not labels['labelled'] else 'partial' if gap else 'complete'
            if labels['missing_outcome'] and coverage == 'complete' and not sampled:
                coverage = 'partial'
            known = scan == 'complete' and not labels['unknown_author']
            counts.update(active_minutes=len(minutes), minutes_ge2=sum(n >= 2 for n in minutes.values()),
                          peak_concurrent=max(minutes.values(), default=0))
            if known_night:
                unattended, attended = raw_skeleton.night_minutes(minutes, humans, self.night_wall or self.local_day)
                counts.update(overnight_autonomous_minutes=unattended, overnight_attended_minutes=attended)
            values = {key: counts[key] for key in COUNTS}
            values['active_seconds'] = counts['active_microseconds'] / 1_000_000
            if not known:
                values['person_turns'] = None
            if not known_night or scan != 'complete':
                values['overnight_autonomous_minutes'] = values['overnight_attended_minutes'] = None
            values['known_tokens'] = values['tokens']
            if labels['unknown_usage']:
                values.update(tokens=None, tokens_cache_read=None, tokens_output=None)
            if labels['unknown_start']:
                values['session_starts'] = None
            if scan == 'missing':
                values = dict.fromkeys(COUNTS)
                coverage = 'unavailable'
            untrusted = coverage != 'complete' or scan != 'complete' or not calibrated
            quality = {kind: {metric: merge_ratios(self.quality[i][kind, metric], untrusted)
                              for metric in METRICS} for kind in KINDS}
            buckets.append(dict(day_offset=i, scan=scan, labels=coverage, author_known=known,
                                counts=values, quality=quality))
        stats = []
        for end in range(1, len(buckets) + 1):
            for span in SPANS:
                begin = end - span
                if begin < 0 or any(s != 'complete' for s in self.scans[begin:end]):
                    continue
                stretches = raw_skeleton.distribution([v for day in self.stretches[begin:end] for v in day])
                longest = [v for day in self.longest[begin:end] for v in day]
                passages = defaultdict(set)
                for day in self.passages[begin:end]:
                    for tag, sources in day.items():
                        passages[tag].update(sources)
                repeat_partial = not calibrated or any(b['labels'] != 'complete' for b in buckets[begin:end])
                stats.append(dict(end_offset_exclusive=end, span_days=span, stretch_count=stretches['count'],
                                  p50_sec=stretches['p50'], p90_sec=stretches['p90'],
                                  task_max_median_sec=round(median(longest), 1) if longest else None,
                                  reason=None if stretches['count'] and longest else 'no_data',
                                  repeat=ratio(sum(len(sources) > 1 for sources in passages.values()),
                                               len(passages), len(passages), 'partial' if repeat_partial else None)))
        labelled = [i for i, counts in enumerate(self.labels) if counts['labelled']]
        cut = capped and not sampled      # a cap that cut labelling without a weighted sample
        run = dict(items=sum(v['labelled'] + v['missing'] + (0 if sampled else v['omitted']) for v in self.labels),
                   labelled=sum(v['labelled'] for v in self.labels),
                   tasks=sum(v['tasks'] for v in self.counts), labeled_tasks=sum(v['labeled_tasks'] for v in self.counts),
                   sessions=self.sessions,
                   active_days=len(self.activity), batch_cap_hit=cut,
                   quality='ok' if len(buckets) >= 7 and calibrated and not cut and sdk_mode != 'unknown'
                   and all(b['scan'] == b['labels'] == 'complete' for b in buckets) else 'partial',
                   labeled_span_days=(labelled[-1] - labelled[0] + 1) if labelled else 0)
        activity = raw_skeleton.concurrency(self.roots, self.local_day,
                                            overnight_known=known_night and all(s == 'complete' for s in self.scans))
        activity['overnight_autonomous_minutes'] = sum(b['counts']['overnight_autonomous_minutes'] or 0 for b in buckets) \
            if activity['overnight_autonomous_minutes'] is not None else None
        activity['overnight_attended_minutes'] = sum(b['counts']['overnight_attended_minutes'] or 0 for b in buckets) \
            if activity['overnight_attended_minutes'] is not None else None
        return dict(run=run, daily_buckets=buckets, window_stats=stats, concurrency=activity)


def add_session(projection, index, events, staged, source, items, labels, offset, boundaries):
    """Attribute original events to dates before aggregating or dropping local evidence."""
    times = [datetime.fromisoformat(event[0]).timestamp() for event in events]
    if not times:
        return
    stops = [offset(stamp) for stamp in times]
    valid = range(len(projection.scans))
    own, rows = {}, []
    confirmed = set(staged.get('confirmed_humans', ()))
    ignored = set(staged['ignored'])
    turns = {int(pos): flags for pos, flags in staged['turns'].items()}
    for pos, (_, role, *_) in enumerate(events):
        day = stops[pos]
        if role == 'person':
            flags = turns[pos]
            author = labels.get(flags[0], {}).get('author', 'person' if pos in confirmed else None)
            if flags[-1] or author not in (None, 'person'):
                continue
            own[pos] = flags
            if day in valid:
                if author == 'person':
                    projection.counts[day]['person_turns'] += 1
                else:
                    projection.labels[day]['unknown_author'] += 1
        elif role == 'agent' and pos not in ignored:
            if day in valid:
                projection.counts[day]['agent_events'] += 1
        else:
            continue
        # Unconfirmed authors break a stretch, but cannot initiate a measured one.
        rows.append((times[pos], 'unknown' if role == 'person' and author is None else role))
        if day in valid:
            projection.activity.add(day)
    calls = sorted(staged['calls'], key=lambda row: row[0])
    call_times = [stamp for stamp, _ in calls]
    selected = [(offset(stamp), call) for stamp, call in calls if offset(stamp) in valid]
    if not (any(offset(stamp) in valid for stamp, _ in rows) or selected):
        return
    projection.sessions += 1
    for day, call in selected:
        projection.calls.append(call)
        projection.counts[day]['tool_calls'] += 1
        projection.activity.add(day)
    first = staged.get('benchmark_first')
    if first is not None and (day := offset(first)) in valid:
        projection.counts[day]['session_starts'] += 1
    elif first is None:
        for day in set(stops) & set(valid):
            projection.labels[day]['unknown_start'] += 1

    usage = staged.get('benchmark_usage', ())
    for stamp, total, output, cache_read in usage:
        if (day := offset(stamp)) in valid:
            projection.counts[day].update(tokens=total, tokens_output=output, tokens_cache_read=cache_read)
    for stamp in staged.get('benchmark_missing_usage', ()):
        if (day := offset(stamp)) in valid:
            projection.labels[day]['unknown_usage'] += 1
    if not usage and any(role == 'agent' for _, role in rows):
        for stamp, role in rows:
            if role == 'agent' and (day := offset(stamp)) in valid:
                projection.labels[day]['unknown_usage'] += 1

    activity = list(raw_skeleton.activity_rows(events, staged, labels))
    projection.humans.update((stamp, role) for stamp, role in activity if role != 'agent')
    projection.roots.append([(stamp, role) for stamp, role in activity if offset(stamp) in valid])
    for minute in raw_skeleton.action_minutes(activity):
        if (day := offset(minute * 60)) in valid:
            projection.minutes[day][minute] += 1
    for start, end in raw_skeleton.active_intervals(rows):
        for day in range(max(0, offset(start)), min(len(valid), offset(end) + 1)):
            first = round(max(start, boundaries[day]) * 1_000_000)
            last = round(min(end, boundaries[day + 1]) * 1_000_000)
            projection.counts[day]['active_microseconds'] += max(0, last - first)

    for stamp, length in dated_stretches(rows):
        if (day := offset(stamp)) in valid:
            projection.stretches[day].append(length)
    for item in items:
        pos = staged['terminal_event'] if item['event'] is None else item['event']
        if pos is not None and (day := stops[pos]) in valid:
            projection.labels[day]['labelled' if item['id'] in labels else 'missing'] += 1
    for pos, uid, _, _, tags in source.get('turns', ()):
        if (day := stops[pos]) in valid and labels.get(uid, {}).get('author') == 'person':
            for tag in tags:
                projection.passages[day][tag].add(index)

    for pos in staged.get('benchmark_omitted', ()):
        if (day := stops[pos]) in valid:
            projection.labels[day]['omitted'] += 1

    previous = None
    estimated = []
    cutoff = staged['label_start']
    for pos, flags in own.items():
        if flags[0] in labels:
            previous = pos
            continue
        # Treat unlabeled turns as estimates, including the cap's unlabelled prefix.
        if previous is None or flags[2] or times[pos] - times[previous] >= 1800:
            estimated.append(pos)
        previous = pos
    openers = sorted(set(estimated) | {pos for pos, flags in own.items()
                                      if labels.get(flags[0], {}).get('kind') == 'new_task'})
    following_opener = dict(zip(openers, [*openers[1:], None]))
    for begin in estimated:
        if (day := stops[begin]) in valid:
            kind = raw_skeleton.estimated_kind(begin, following_opener[begin], confirmed, times, calls, call_times)
            projection.counts[day].update(tasks=1, estimated_starts=1)
            projection.counts[day][f'{kind}_tasks'] += 1
            projection.outcomes[day][SLICES[kind], 'starts'] += 1

    groups = raw_skeleton.task_groups(own, labels, set(staged.get('benchmark_omitted', ())))
    for j, (group, following) in enumerate(groups):
        begin, _, lead = group[0]
        day = stops[begin]
        if day not in valid:
            continue
        if j == 0 and lead['kind'] != 'new_task' and (any(pos < cutoff for pos in own)
                or first is not None and first < boundaries[0]):
            continue
        end = len(events) if following is None else following
        subset = [(times[pos], 'person' if pos in own else 'agent') for pos in range(begin, end)
                  if (pos in own and own[pos][0] in labels) or (events[pos][1] == 'agent' and pos not in ignored)]
        first_call = bisect_left(call_times, times[begin])
        last_call = len(calls) if following is None else bisect_left(call_times, times[following])
        task_calls = [call for _, call in calls[first_call:last_call]]
        last_label = labels.get(staged['terminal'] if following is None else own[following][0], {})
        proofs = [label for _, _, label in group[1:]] + [last_label]
        kind = raw_skeleton.task_kind(task_calls, proofs)
        projection.counts[day][f'{kind}_tasks'] += 1
        longest = max(raw_skeleton.stretches(subset), default=None)
        observations = task_observations(group, proofs, source, begin, end, longest, labels)
        cells = outcome_counts(SLICES[kind], group, proofs, longest)
        projection.outcomes[day].update(cells)
        projection.task_log.append((index, begin, sum(v for (_, key), v in cells.items() if key == 'delivered_outcomes'),
                                    cells[('business', 'clean_n')]))
        if any(pos in own and own[pos][0] not in labels or stops[pos] >= len(valid) for pos in range(begin, end)):
            projection.labels[day]['missing_outcome'] += 1
        if longest is not None:
            projection.longest[day].append(longest)
        projection.counts[day].update(tasks=1, labeled_tasks=1,
                                      explicitly_accepted=sum(label['kind'] == 'accept' for _, _, label in group[1:]) > 0,
                                      touched_code_tasks=any(name == 'edit' and artifact in ('coding', 'mixed')
                                                             for name, artifact in task_calls))
        for metric, reading in observations.items():
            for task_kind in ('all', kind):
                projection.quality[day][task_kind, metric].append(reading)


def outcome_counts(slice_name, group, proofs, longest):
    """Exact per-task 2x2 cells: a task is checked when it claimed done or was returned."""
    events = sum(label['kind'] in ('sent_back', 'took_over') for _, _, label in group[1:])
    returned = events > 0
    claims = [label for label in proofs if label.get('claims_done')]
    delivered = bool(claims)
    no_proof = any(label.get('proof') == 'none' for label in claims)
    cells = Counter(starts=1, outcome_d=1, total_return_events=events)
    if delivered:
        cells['delivered_outcomes'] += 1
        if slice_name == 'business':
            depth = ('deep_autonomous_n' if longest is not None and longest >= DEEP_MIN_SEC
                     else 'quick_1turn_n' if len(group) == 1 and (longest is None or longest < QUICK_MAX_SEC)
                     else 'standard_n')
            cells[depth] += 1
    if delivered or returned:
        cells['checked_n'] += 1
        cells['both_n' if returned and no_proof else 'returned_only_n' if returned
              else 'no_proof_only_n' if no_proof else 'clean_n'] += 1
    return Counter({(slice_name, key): value for key, value in cells.items()})


def document(state, labels, *, days=DEFAULT_DAYS, policy='local', role=None, calibrated=False):
    """Build from report state with event evidence, never from standalone skeleton rows."""
    return _build(state, labels, days=days, policy=policy, role=role, calibrated=calibrated)[:2]


def _build(state, labels, *, days, policy, role, calibrated, local_night=False, last_date=None):
    from flow import local, measurement_for, resolve_tz

    if type(days) is not int or not 1 <= days <= 60 or policy not in ('local', 'utc'):
        raise ValueError('Invalid benchmark window.')
    lo, hi = map(datetime.fromisoformat, state['scan_bounds'])
    scan_zone = resolve_tz(state['window']['timezone'])[0]
    measurement = measurement_for(state.get('request', {}), scan_zone)
    zone = timezone.utc if policy == 'utc' else scan_zone

    def wall(stamp):
        return local(datetime.fromtimestamp(stamp, timezone.utc), zone)

    local_end = wall(hi.timestamp())
    end_date = local_end.date()
    if local_end.time() == time.max:
        end_date += timedelta(days=1)
    if last_date is not None:
        end_date = last_date + timedelta(days=1)
    start = end_date - timedelta(days=days)

    def offset(stamp):
        return (wall(stamp).date() - start).days

    dates = [start + timedelta(days=i) for i in range(days + 1)]
    boundaries = [datetime.combine(day, time(), zone).timestamp() for day in dates]
    from measurement_window import scan_loss
    bad_scan = scan_loss(dict(state, partial_dates=False))    # a lost store only; the cut window is per day below
    first = lo + timedelta(microseconds=1) if measurement and not measurement.half_open else lo
    # #1932 r1 P1: a skipped or partly read file may hold activity on any day up to its mtime (every day when unknown):
    # those days are partial, never complete zeros. The other days stay complete.
    until = state.get('unreadable_until')
    unread = (float('inf') if until == 'unknown' else datetime.fromisoformat(until).timestamp() if until else None)
    scans = [('missing' if b <= first.timestamp() else 'partial' if a < first.timestamp() or bad_scan
              or (unread is not None and a <= unread) else 'complete')
             for a, b in zip(boundaries, boundaries[1:])]
    if not (len(state['events']) == len(state['raw_skeleton_v1']) == len(state['au_evidence'])):
        raise ValueError('Missing benchmark event evidence.')
    # Night needs the person's own zone (wave-tz): no night readings when the zone could not be attributed.
    zone_known = state.get('tz_source') != 'unknown' and (
        bool(state.get('tz_source')) or state['window']['timezone'] != 'UTC')
    # The share counters (local_night) also need a zone attributed to the person: the bare UTC label leaves night null.
    is_local = policy == 'local' and state.get('tz_source') != 'unknown' and (zone_known or not local_night)
    night_wall = None
    if local_night and zone_known:
        night_wall = lambda stamp: local(datetime.fromtimestamp(stamp, timezone.utc), scan_zone)
    total = DailyProjection(scans, wall, is_local, night_wall)
    breakdown = {}
    items = defaultdict(list)
    for item in state['items']:
        items[item['session']].append(item)
    sdk_mode = 'sdk_included' if state['include_sdk'] else 'interactive'
    if not state['include_sdk'] and any(s['sdk'] for s in state['raw_skeleton_v1']):
        sdk_mode = 'unknown'
    for index, (events, staged, source) in enumerate(zip(state['events'], state['raw_skeleton_v1'], state['au_evidence'])):
        provider = staged['provider']
        if provider not in breakdown:
            breakdown[provider] = DailyProjection(scans, wall, is_local)
        for projection in (total, breakdown[provider]):
            add_session(projection, index, events, staged, source, items[index], labels, offset, boundaries)
    # The lookback guards overnight across every provider without adding activity.
    total.humans.update(tuple(row) for row in state.get('benchmark_lookback', ()))
    for projection in breakdown.values():
        projection.humans = total.humans
    # A zero-observation slice of a scanned provider is meaningful.
    for provider in (state['agent_limit'],) if state.get('agent_limit') else PROVIDERS:
        if provider:
            breakdown.setdefault(provider, DailyProjection(scans, wall, is_local))
    capped = 'label_starts' in state
    sampled = capped and (state.get('label_sampling') or {}).get('method') == 'stratified-day-v1'
    provider = state.get('agent_limit') or 'all'
    root = dict(schema='au-benchmark-daily-1', source_schema=raw_skeleton.SCHEMA,
                tool_version=state['tool_version'], parser_rev='benchmark-events-2', method_rev='benchmark-daily-2',
                role_tree='role_tree_v2', start_date=start.isoformat(), window_days=days, day_policy=policy,
                zone_revision=1, provider=provider, sdk_mode=sdk_mode,
                mixed_history=sum(p.sessions > 0 for p in breakdown.values()) > 1,
                screening={'redacted': 0, 'dropped': 0},
                provider_breakdown={key: p.result(capped, calibrated, sdk_mode, sampled) for key, p in breakdown.items()},
                **total.result(capped, calibrated, sdk_mode, sampled))
    if role:
        root.update(role)
        root['role_confirmed'] = True
    return root, suggest_role(total.calls), total, dates[:-1]


@lru_cache(maxsize=1)
def schema():
    return json.loads(Path(__file__).with_name(SCHEMA_FILE).read_text(encoding='utf-8'))


def matches(value, rule):
    """Check the closed subset of JSON Schema used by this version, without runtime dependencies."""
    if '$ref' in rule:
        return matches(value, schema()['$defs'][rule['$ref'].removeprefix('#/$defs/')])
    if 'anyOf' in rule:
        return any(matches(value, option) for option in rule['anyOf'])
    if 'const' in rule:
        return type(value) is type(rule['const']) and value == rule['const']
    if 'enum' in rule:
        return any(type(value) is type(item) and value == item for item in rule['enum'])
    kind = rule['type']
    if kind == 'object':
        props = rule['properties']
        return (type(value) is dict and value.keys() >= set(rule['required']) and value.keys() <= props.keys()
                and all(matches(item, props[key]) for key, item in value.items()))
    if kind == 'array':
        return (type(value) is list and rule.get('minItems', 0) <= len(value) <= rule['maxItems']
                and all(matches(item, rule['items']) for item in value))
    if kind in ('number', 'integer'):
        return (type(value) in ((int, float) if kind == 'number' else (int,))
                and rule['minimum'] <= value <= rule['maximum'])
    if kind == 'string':
        return type(value) is str and re.fullmatch(rule['pattern'], value) is not None
    return (kind == 'null' and value is None) or (kind == 'boolean' and type(value) is bool)


def valid_ratio(reading, uncapped=False):
    n, d = reading['n'], reading['d']
    counts = (n, d, reading['covered'], reading['eligible'])
    return (all(type(value) is int and value >= 0 for value in counts)
            and (n <= d or (uncapped and d > 0)) and d == reading['covered'] <= reading['eligible']
            and (d > 0 or reading['reason'] is not None)
            and (reading['reason'] != 'no_data' or d == 0))


def valid_projection(projection, days, policy):
    run, buckets, stats = (projection[key] for key in ('run', 'daily_buckets', 'window_stats'))
    concurrency = projection['concurrency']
    summed = lambda key: sum(bucket['counts'][key] or 0 for bucket in buckets)
    if (concurrency['active_minutes_union'] != summed('active_minutes')
            or concurrency['active_minutes_ge2_sessions'] != summed('minutes_ge2')
            or concurrency['peak_concurrent_sessions'] != max((b['counts']['peak_concurrent'] or 0 for b in buckets), default=0)):
        return False
    if len(buckets) != days or run['labelled'] > run['items'] or run['active_days'] > days or run['labeled_span_days'] > days:
        return False
    if run['quality'] == 'ok' and (run['batch_cap_hit'] or run['items'] != run['labelled']
                                  or any(b['scan'] != 'complete' or b['labels'] != 'complete' for b in buckets)):
        return False
    if any(sum(b['counts'][key] or 0 for b in buckets) != run[key] for key in ('tasks', 'labeled_tasks')):
        return False
    for i, bucket in enumerate(buckets):
        counts = bucket['counts']
        if (bucket['day_offset'] != i or (counts['minutes_ge2'] or 0) > (counts['active_minutes'] or 0)
                or (counts['estimated_starts'] or 0) + (counts['labeled_tasks'] or 0) != (counts['tasks'] or 0)
                or sum(counts[f'{kind}_tasks'] or 0 for kind in raw_skeleton.KINDS) != (counts['tasks'] or 0)
                or (not bucket['author_known'] and counts['person_turns'] is not None)
                or (policy == 'utc' and any(counts[key] is not None for key in
                                         ('overnight_autonomous_minutes', 'overnight_attended_minutes')))
                or (bucket['scan'] == 'missing' and (bucket['labels'] != 'unavailable'
                    or any(v is not None for v in counts.values())))):
            return False
        active = counts['active_minutes'] or 0
        peak = counts['peak_concurrent'] or 0
        if ((peak == 0) != (active == 0) or peak > run['sessions']
                or (peak >= 2) != bool(counts['minutes_ge2'])
                or any((counts[k] or 0) > (counts['known_tokens'] or 0) for k in ('tokens_output', 'tokens_cache_read'))
                or counts['tokens'] is not None and counts['tokens'] != counts['known_tokens']
                or sum(counts[k] or 0 for k in ('overnight_autonomous_minutes', 'overnight_attended_minutes')) > active):
            return False
        if any(not valid_ratio(r, metric in ('trifle', 'reminders'))
               for quality in bucket['quality'].values() for metric, r in quality.items()):
            return False
    expected = [(end, span) for end in range(1, days + 1) for span in SPANS
                if end >= span and all(b['scan'] == 'complete' for b in buckets[end - span:end])]
    if [(s['end_offset_exclusive'], s['span_days']) for s in stats] != expected:
        return False
    for stat in stats:
        p50, p90 = stat['p50_sec'], stat['p90_sec']
        if not valid_ratio(stat['repeat']):
            return False
        if stat['stretch_count'] and (p50 is None or p90 is None or p50 > p90):
            return False
        if any(stat[key] is None for key in ('p50_sec', 'p90_sec', 'task_max_median_sec')) != (stat['reason'] is not None):
            return False
        if not stat['stretch_count'] and (p50 is not None or p90 is not None):
            return False
    return True


def export_bytes(doc):
    return (json.dumps(doc, separators=(',', ':'), allow_nan=False) + '\n').encode('utf-8')


def read_export(path):
    def unique(pairs):
        result = dict(pairs)
        if len(result) != len(pairs):
            raise ValueError('Duplicate benchmark key.')
        return result

    with path.open('rb') as stream:
        raw = stream.read(MAX_BYTES + 1)
    if len(raw) > MAX_BYTES:
        raise ValueError('Benchmark file exceeds the size limit.')
    try:
        doc = json.loads(raw.decode('utf-8'), object_pairs_hook=unique)
    except RecursionError as exc:
        raise ValueError('Benchmark file is too deeply nested.') from exc
    if problems(doc):
        raise ValueError('Invalid benchmark export.')
    return doc


def problems(doc):
    """Return fixed, privacy-safe diagnostics. Reject instead of sanitizing exports."""
    from au_share import screening_problems

    error = ['invalid benchmark export']
    try:
        if not matches(doc, schema()):
            return error
        date.fromisoformat(doc['start_date']) + timedelta(days=doc['window_days'])
        group, sub = doc.get('role_group'), doc.get('role_sub')
        if ((group is None) != ('role_confirmed' not in doc)
                or (sub is not None and sub not in ROLE_TREE.get(group, ()))):
            return error
        projection = doc['provider_breakdown']
        if not projection or (doc['sdk_mode'] == 'unknown' and doc['run']['quality'] == 'ok'):
            return error
        provider = doc['provider']
        if provider != 'all' and (set(projection) != {provider}
                                   or any(doc[key] != projection[provider][key]
                                          for key in ('run', 'daily_buckets', 'window_stats', 'concurrency'))):
            return error
        if (sum(p['run']['sessions'] for p in projection.values()) != doc['run']['sessions']
                or doc['mixed_history'] != (sum(p['run']['sessions'] > 0 for p in projection.values()) > 1)):
            return error
        if any(not valid_projection(p, doc['window_days'], doc['day_policy']) for p in (doc, *projection.values())):
            return error
        joint = doc['daily_buckets']
        for i, bucket in enumerate(joint):
            observed = bucket['counts']
            parts = [part['daily_buckets'][i]['counts'] for part in projection.values()]
            if observed['active_seconds'] is not None and (
                    any(part['active_seconds'] is None for part in parts)
                    or round(observed['active_seconds'] * 1_000_000) !=
                    sum(round(part['active_seconds'] * 1_000_000) for part in parts)):
                return error
            for key in ('tasks', 'estimated_starts', 'labeled_tasks', 'person_turns', 'agent_events',
                        'tool_calls', 'known_tokens', 'tokens', 'tokens_output', 'tokens_cache_read'):
                if observed[key] is not None and (
                        any(part[key] is None for part in parts) or observed[key] != sum(part[key] for part in parts)):
                    return error
        if len(export_bytes(doc)) > MAX_BYTES:
            return error
        return screening_problems(doc)
    except (ValueError, TypeError, KeyError, OSError, OverflowError):
        return error


SHARE_SCHEMA = 'au-bench-14d-1'
# Share-4 `benchmark_daily` revisions; the cabinet allow-lists them (wire-contract reconciliation rows 2-3).
# benchmark-daily-4: local calendar dates (day_policy 'local' and
# time_zone), domain_rule_version vcs-v1, the sampling block and the full-window window_outcomes.
SHARE_METHOD_REV, SHARE_PARSER_REV = 'benchmark-daily-4', 'benchmark-events-3'
SAMPLING_METHODS = ('all', 'stratified-day-v1')
OUTCOME_ESTIMATES = ('tasks_completed_14d', 'clean_business_outcomes_14d')
BOOTSTRAP_REPS = 2000
SHARE_SLICES = ('all', 'business', 'engineering', 'mixed', 'unknown')
QUALITY_SLICES = ('all', 'business')
CELLS = ('checked_n', 'clean_n', 'returned_only_n', 'no_proof_only_n', 'both_returned_and_no_proof_n',
         'total_return_events', 'outcome_d')
DEPTHS = ('quick_1turn_n', 'standard_n', 'deep_autonomous_n')
DAY_COUNTS = ('active_minutes_union', 'parallel_peak', 'tool_calls', 'human_turns', 'night_minutes',
              'business_outcomes', 'engineering_tasks', 'mixed_tasks', 'returned_n', 'no_proof_n', 'both_n',
              'business_checked_n', 'business_clean_n', 'business_returned_only_n', 'business_no_proof_only_n',
              'business_both_n')
DAY_FIELDS = ('day_offset', 'date', 'scan', *DAY_COUNTS, 'parallel_share', 'autonomy_p90_s')
REVIEW_FIELDS = ('review_measured', 'review_audited_tasks', 'review_supported_tasks', 'review_completed_tasks',
                 'verified_internal_fixes', 'review_route_coverage_pct')


def _slice_totals(outcomes, name):
    total = Counter()
    for day in outcomes:
        for (slice_name, key), value in day.items():
            if name == 'all' or slice_name == name:
                total[key] += value
    return total


def _review_block(pkg):
    """Run-level review counts. Unsupported routes stay unmeasured (null), never a silent 0."""
    audit = (pkg or {}).get('task_audit') or {}
    review, summary = audit.get('independent_review') or {}, audit.get('summary') or {}
    audited = summary.get('eligible_tasks', 0) + summary.get('excluded_trivial_tasks', 0)
    supported = review.get('covered_tasks')
    if type(supported) is not int or not audited:
        return dict.fromkeys(REVIEW_FIELDS) | {'review_measured': False}
    completed = sum(review.get(k, 0) for k in ('tier1_tasks', 'tier2_tasks', 'tier3_tasks'))
    return dict(review_measured=True, review_audited_tasks=audited, review_supported_tasks=supported,
                review_completed_tasks=completed, verified_internal_fixes=review.get('internal_fix_tasks_I', 0),
                review_route_coverage_pct=round(100 * supported / audited, 1))


def _day_row(day, bucket, outcomes, stretches):
    counts = bucket['counts']
    row = dict(day_offset=bucket['day_offset'], date=day.isoformat(), scan=bucket['scan'])
    if bucket['scan'] != 'complete':
        return row | dict.fromkeys((*DAY_COUNTS, 'parallel_share', 'autonomy_p90_s'))
    # Sum matching cells across work types (a dict keyed by cell alone would keep only the last slice).
    every, business = _slice_totals([outcomes], 'all'), _slice_totals([outcomes], 'business')
    active = counts['active_minutes'] or 0
    p90 = raw_skeleton.distribution(stretches)['p90']
    row.update(active_minutes_union=active, parallel_peak=counts['peak_concurrent'] or 0,
               tool_calls=counts['tool_calls'] or 0, human_turns=counts['person_turns'],
               night_minutes=counts['overnight_autonomous_minutes'],
               business_outcomes=business['delivered_outcomes'],
               engineering_tasks=counts['coding_tasks'] or 0, mixed_tasks=counts['mixed_tasks'] or 0,
               returned_n=every['returned_only_n'] + every['both_n'],
               no_proof_n=every['no_proof_only_n'] + every['both_n'], both_n=every['both_n'],
               **{f'business_{key}': business[key]
                  for key in ('checked_n', 'clean_n', 'returned_only_n', 'no_proof_only_n', 'both_n')},
               parallel_share=round(100 * (counts['minutes_ge2'] or 0) / active, 1) if active else None,
               autonomy_p90_s=None if p90 is None else round(p90, 1))
    return row


def _later(a, b):
    """The later of two unreadable_until values ('unknown' covers every day; None = nothing skipped)."""
    if 'unknown' in (a, b):
        return 'unknown'
    if a is None or b is None:
        return a or b
    return max(a, b, key=datetime.fromisoformat)


def with_boundary(state):
    """The counters' continuous coverage (flow.benchmark_boundary): the run's sessions wholly inside the window with their
    own labels, a crossing session's one continuous copy in place of its run copy, and the sessions wholly before the
    window; the scan starts at the first UTC day, so a scanned empty day is complete with zeros."""
    boundary = state.get('benchmark_boundary')
    if not boundary or 'au_evidence' not in boundary or 'au_evidence' not in state:
        return state
    replaced = {index for index in boundary['replaces'] if index is not None}
    keep = [index for index in range(len(state['events'])) if index not in replaced]
    moved = {old: new for new, old in enumerate(keep)}
    n = len(keep)
    pick = lambda key: [state[key][index] for index in keep] + boundary[key]
    items = ([dict(item, session=moved[item['session']]) for item in state['items'] if item['session'] in moved]
             + [dict(item, session=item['session'] + n) for item in boundary['items']])
    return dict(state, events=pick('events'), raw_skeleton_v1=pick('raw_skeleton_v1'), au_evidence=pick('au_evidence'),
                items=items,
                history_errors=sorted(set(state.get('history_errors') or ()) | set(boundary.get('history_errors', ()))),
                clock_skew=bool(state.get('clock_skew') or boundary.get('clock_skew')),
                unreadable_until=_later(state.get('unreadable_until'), boundary.get('unreadable_until')),
                scan_bounds=[min(boundary['from'], state['scan_bounds'][0], key=datetime.fromisoformat),
                             state['scan_bounds'][1]])


def _cluster_of(clusters, session, position):
    """The sampling cluster holding a session's turn, or None (a closer labelled for an earlier cluster's outcome)."""
    for cluster in clusters.get(session, ()):
        if cluster['first'] <= position <= cluster['last']:
            return cluster
    return None


def window_outcomes(state, task_log, dates, exact=None):
    """Full-window tasks completed and clean business outcomes (stratified-day-v1).

    Unsampled runs give exact counts. A sampled run draws k of the K clusters of each local date with equal probability
    (flow._label_sample), so each chosen cluster stands for K / k clusters: the Horvitz-Thompson total of a date is
    K / k times the delivered (and clean business) tasks that begin in its chosen clusters. Tasks begun at a closer
    belong to an unchosen cluster and stay out. The 90% interval is a deterministic stratified cluster bootstrap:
    BOOTSTRAP_REPS resamples of the chosen clusters with replacement inside each sampled date (census dates, k = K, stay
    fixed), the same K / k weight, 5th and 95th percentiles; the lower bound is never below what the sample itself observed."""
    import random
    from flow import _h

    delivered, clean = exact if exact is not None else (sum(row[2] for row in task_log), sum(row[3] for row in task_log))
    sampling = state.get('label_sampling') or {}
    if sampling.get('method') != 'stratified-day-v1':
        return {'tasks_completed_14d': {'value': delivered, 'estimated': False, 'ci90': None},
                'clean_business_outcomes_14d': {'value': clean, 'estimated': False, 'ci90': None}}
    window = {day.isoformat() for day in dates}
    population = Counter(cluster['date'] for cluster in sampling['clusters'])
    clusters = defaultdict(list)
    for cluster in sampling['clusters']:
        if cluster['selected']:
            clusters[cluster['session']].append(dict(cluster, y=0, z=0))
    for session, begin, done, good in task_log:
        cluster = _cluster_of(clusters, session, begin)
        if cluster is not None:
            cluster['y'] += done
            cluster['z'] += good
    strata = defaultdict(list)
    for rows in clusters.values():
        for cluster in rows:
            if cluster['date'] in window:
                strata[cluster['date']].append((cluster['y'], cluster['z']))

    def estimate(samples):
        total_y = total_z = 0.0
        for day, rows in samples.items():
            weight = population[day] / len(rows)
            total_y += weight * sum(row[0] for row in rows)
            total_z += weight * sum(row[1] for row in rows)
        return total_y, total_z

    point_y, point_z = estimate(strata)
    ordered = sorted(strata)
    census = {day for day in ordered if len(strata[day]) >= population[day]}
    rng = random.Random(_h('stratified-day-v1-ci90', sampling['eligible_n'], sampling['labelled_n'], *ordered))
    draws_y, draws_z = [], []
    for _ in range(BOOTSTRAP_REPS):
        # Census dates (every unit drawn, k = K) have no sampling error and stay fixed (Codex r3 on #1882).
        y, z = estimate({day: strata[day] if day in census else [rng.choice(strata[day]) for _ in strata[day]]
                         for day in ordered})
        draws_y.append(y)
        draws_z.append(z)

    def interval(draws, observed):
        draws = sorted(draws)
        low = draws[int(0.05 * (len(draws) - 1))]
        high = draws[math.ceil(0.95 * (len(draws) - 1))]
        return [max(observed, math.floor(low)), max(observed, math.ceil(high))]

    seen_y = sum(row[0] for rows in strata.values() for row in rows)
    seen_z = sum(row[1] for rows in strata.values() for row in rows)
    return {'tasks_completed_14d': {'value': max(seen_y, round(point_y)), 'estimated': True,
                                    'ci90': interval(draws_y, seen_y)},
            'clean_business_outcomes_14d': {'value': max(seen_z, round(point_z)), 'estimated': True,
                                            'ci90': interval(draws_z, seen_z)}}


def sampling_block(state, dates):
    """The labelling facts of the run, per date of the share window (zeros on dates without eligible items)."""
    sampling = state.get('label_sampling') or {}
    per_day = {row['date']: row for row in sampling.get('days', ())}
    method = sampling.get('method', 'all')
    return dict(sampling=method if method in SAMPLING_METHODS else 'all',
                eligible_n=sampling.get('eligible_n', len(state.get('items', ()))),
                labelled_n=sampling.get('labelled_n', len(state.get('items', ()))),
                labelling_cap=sampling.get('cap', 0),
                labelled_dates=sum(1 for row in per_day.values() if row['labelled']),
                per_day=[{'date': day.isoformat(), 'eligible_n': per_day.get(day.isoformat(), {}).get('eligible', 0),
                          'labelled_n': per_day.get(day.isoformat(), {}).get('labelled', 0)} for day in dates])


def share_counters(state, labels, pkg=None, *, calibrated=False):
    """Privacy-safe counts for the 14 full calendar days before the scan day: no text, names, paths or ids.

    Rolling 7 days and Best 1 day are left to the server, which slides over daily_buckets.
    """
    # Local calendar dates (audit A21): the run's own 14 dates in the person's zone, ending the day before the scan day.
    # The run's own last local date; states without one (older runs) keep the completed dates before the scan end.
    last = date.fromisoformat(state['window']['end_date']) if state['window'].get('end_date') else None
    doc, _, total, dates = _build(with_boundary(state), labels, days=DEFAULT_DAYS, policy='local', role=None,
                                  calibrated=calibrated, local_night=True, last_date=last)
    log = total.task_log
    if state.get('benchmark_boundary'):
        # Session indexes moved with the boundary copies: estimate from the run's own sessions.
        log = _build(state, labels, days=DEFAULT_DAYS, policy='local', role=None, calibrated=calibrated,
                     local_night=True, last_date=last)[2].task_log
    window = state.get('window') or {}
    try:
        span = (date.fromisoformat(window['end_date']) - date.fromisoformat(window['start_date'])).days + 1
    except (KeyError, TypeError, ValueError):
        span = None
    custom = bool(state.get('request', {}).get('measurement_window')) or span != DEFAULT_DAYS
    slices = {name: _slice_totals(total.outcomes, name) for name in SHARE_SLICES}
    return dict(
        schema=SHARE_SCHEMA, method_rev=SHARE_METHOD_REV, parser_rev=SHARE_PARSER_REV,
        source_schema=raw_skeleton.SCHEMA, provider='all', sdk_mode=doc['sdk_mode'],
        provider_sessions={name: doc['provider_breakdown'][name]['run']['sessions']
                            if name in doc['provider_breakdown'] else 0 for name in PROVIDERS},
        collector_version=state['tool_version'],
        domain_rule_version=raw_skeleton.DOMAIN_RULE_VERSION,
        window_mode='custom' if custom else 'calendar_14d', window_days=DEFAULT_DAYS,
        window_span_days=DEFAULT_DAYS, start_date=doc['start_date'], day_policy='local',
        time_zone=state['window']['timezone'], run_quality=doc['run']['quality'],
        active_days=doc['run']['active_days'],
        slices={name: {key: slices[name][key] for key in ('starts', 'delivered_outcomes', 'checked_n')}
                for name in SHARE_SLICES},
        quality_2x2={name: {key: slices[name]['both_n' if key == 'both_returned_and_no_proof_n' else key]
                            for key in CELLS} for name in QUALITY_SLICES},
        review=_review_block(pkg),
        depth={key: slices['business'][key] for key in DEPTHS},
        sampling=sampling_block(state, dates),
        window_outcomes=window_outcomes(state, log, dates, exact=(slices['all']['delivered_outcomes'],
                                                                 slices['business']['clean_n'])),
        daily_buckets=[_day_row(day, bucket, total.outcomes[i], total.stretches[i])
                       for i, (day, bucket) in enumerate(zip(dates, doc['daily_buckets']))])
