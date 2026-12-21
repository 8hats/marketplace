"""Closed structural telemetry for the local report and Share-4 v3.2."""
from bisect import bisect_left, bisect_right
from collections import Counter, defaultdict
from datetime import date, datetime
from measurement_window import (AUTHOR_COVERAGE_MIN_PCT, scan_loss, action_minutes, author_coverage, author_status, concurrency,
                                night_minutes, night_roles)
import math
import re

LEGACY_SCHEMA = 'au-raw-skeleton-1'
SCHEMA = 'au-raw-skeleton-2'
# kimi (checkup-kimi-1): the observed_activity_v1 family key. FAMILIES are the values a session or task row may carry;
# PROVIDERS are the fixed breakdown keys on the wire; kimi since the checkup-kimi-1 gate opened (the Cabinet has deployed it).
PROVIDERS = ('claude', 'codex', 'antigravity', 'gemini', 'kimi', 'other')
FAMILIES = ('claude', 'codex', 'antigravity', 'gemini', 'kimi', 'other')
CLASSES = ('read', 'edit', 'bash', 'search', 'subagent', 'mcp', 'other')
WORDS = ('short_<15', 'medium_15_50', 'long_51_150', 'very_long_>150', 'unknown')
OUTCOMES = ('accepted', 'sent_back', 'abandoned', 'clarified', 'unknown')
KINDS = ('coding', 'non_coding', 'mixed', 'unknown')
BUCKETS = ('lt_1m', '1m_3m', '3m_10m', '10m_30m', 'ge_30m')
# Recognize transport envelopes before the label cap. Other unknown authors
# in the unlabelled prefix remain estimates, as in the full-window task metric.
RELAY = re.compile(r'^\s*<[a-z-]+-message\b')
# The task-kind rule (setup_profile.target_kind: an edit counts as coding inside a version-controlled project folder,
# VCS_MARKERS) exported as benchmark_daily.domain_rule_version (audit A22).
DOMAIN_RULE_VERSION = 'vcs-v1'


# Only an explicit, nonempty task header. The broader topic heuristic is
# for estimates and cannot establish a boundary in reviewed work.
_TASK_HEADER = re.compile(r'^\s*(?:new task|new request|separate task)\s*:\s*\S', re.I)


def resolve_turns(staged, items, labels):
    """Apply structural evidence to reviewed rows only, after scoring controls."""
    resolved = labels.copy()
    counts = Counter(item['id'] for item in items)
    positions = {(item['session'], item.get('event')): item['id'] for item in items}
    for index, row in enumerate(staged):
        known = set(row.get('unique_humans', ()))
        explicit = set(row.get('task_headers', ()))
        for pos, flags in row.get('turns', {}).items():
            pos = int(pos)
            key = flags[0]
            label = labels.get(key)
            if (not label or label.get('id') != key or counts[key] != 1
                    or positions.get((index, pos)) != key):
                continue
            # The preceding assistant reply is still scored independently.
            if flags[-1]:
                resolved[key] = dict(label, author='agent', kind='other')
            elif pos in known and not row.get('sdk') and not row.get('unlinked_job_root'):
                resolved[key] = dict(label, author='person',
                                     kind='new_task' if pos in explicit else label['kind'])
    return resolved


def provider(value):
    return value if value in FAMILIES else 'other'


def stage(sessions, items, starts, tz):
    """Reduce logs to fixed labels and numbers before persisting report state."""
    from au_signs import NUDGES, _short_phrase, _words
    from setup_profile import _token_components, numeric

    # The full-window estimate uses the same new-topic heuristic as AU.
    from au_audit import NEW_TOPIC

    staged = []
    by_session = defaultdict(dict)
    for item in items:
        by_session[item['session']][item.get('event')] = item['id']
    for index, session in enumerate(sessions):
        events = session['events']
        prov = provider(session.get('provider'))
        counter = session.get('setup_counter', {})
        misc = counter.get('misc', {})
        tokens = counter.get('structural_tokens', [0] * 4)
        if prov != 'codex':
            usages = ((row.get('usage') or {}) for row in counter.get('turns', ()))
            tokens = [sum(parts) for parts in zip(*(_token_components(usage, prov) for usage in usages))] or [0] * 4
        tokens = [int(n) for n in tokens]
        usage = counter.get('benchmark_usage', ())
        total = sum(row[1] for row in usage) if usage else sum(tokens)
        human = set(counter.get('benchmark_human', ()))
        slots = by_session[index]
        turns = {}
        stamps = Counter(stamp.timestamp() for stamp, role, *_ in events if role == 'person')
        for pos, (_, role, text, _) in enumerate(events):
            if role != 'person':
                continue
            words = len(_words(text))
            bucket = WORDS[bisect_right((15, 51, 151), words)] if words else 'unknown'
            turns[pos] = [slots.get(pos), bucket, bool(NEW_TOPIC.search(text)), _short_phrase(text) in NUDGES,
                          bool(RELAY.match(text))]
        confirmed = [pos for pos in turns if events[pos][0].timestamp() in human]
        unique = [pos for pos in confirmed if stamps[events[pos][0].timestamp()] == 1
                  and not turns[pos][-1]]
        calls = counter.get('structural_calls', ())
        terminal_event = next((pos for pos in range(len(events) - 1, -1, -1)
                               if events[pos][1] == 'agent' and events[pos][2].strip()), None) if None in slots else None
        staged.append({
            'provider': prov, 'sdk': bool(session.get('is_sdk')), 'turns': turns,
            'terminal': slots.get(None), 'terminal_event': terminal_event, 'label_start': starts[index] if starts is not None else 0,
            'benchmark_first': counter.get('benchmark_first'),
            'benchmark_usage': usage,
            'benchmark_missing_usage': counter.get('benchmark_missing_usage', ()),
            'confirmed_humans': confirmed,
            'unique_humans': unique,
            'task_headers': [pos for pos in unique if _TASK_HEADER.match(events[pos][2])],
            'ignored': counter.get('structural_ignored', ()), 'calls': calls, 'tokens': tokens, 'total': total,
            'subagent_spawns': sum(kind == 'subagent' for _, (kind, _) in calls),
            'compactions': misc.get('compact', 0), 'permission_denies': misc.get('denials', 0),
            'has_test_run': bool(misc.get('test')), 'has_git_commit': bool(misc.get('commit')),
            'lines_added': int(counter['added']) if numeric(counter.get('added')) else None,
            'lines_deleted': int(counter['removed']) if numeric(counter.get('removed')) else None,
            'files_touched': counter.get('structural_files_touched'), 'aborted_turns': counter.get('structural_aborted'),
        })
        if session.get('unlinked_job_root'):
            staged[-1]['unlinked_job_root'] = True
    return staged


def active_intervals(events):
    previous = None
    for stamp, role in events:
        if role == 'agent':
            if previous is None or not 0 < stamp - previous <= 600:
                yield stamp, stamp
            else:
                yield previous, stamp
            previous = stamp


def stretches(events):
    start = last = None
    for stamp, role in events:
        if role == 'person' or (start is not None and stamp - (last if last is not None else start) > 1800):
            if last is not None and last > start:
                yield last - start
            start, last = (stamp if role == 'person' else None), None
        elif start is not None:
            last = stamp
    if last is not None and last > start:
        yield last - start


def distribution(values):
    values = sorted(values)
    counts = Counter(BUCKETS[bisect_right((60, 180, 600, 1800), value)] for value in values)

    def percentile(fraction):
        if not values:
            return None
        position = fraction * (len(values) - 1)
        lower, upper = math.floor(position), math.ceil(position)
        return round(values[lower] + (values[upper] - values[lower]) * (position - lower), 1)

    return {'count': len(values), 'buckets': {key: counts[key] for key in BUCKETS},
            **{key: percentile(q) for key, q in (
                ('p25', .25), ('p50', .5), ('p75', .75), ('p90', .9), ('p95', .95), ('max', 1))}}


def activity_rows(events, staged, labels):
    """Emit typed action timestamps and author boundaries for one root."""
    ignored = set(staged['ignored'])
    turns = {int(pos): flags for pos, flags in staged['turns'].items()}
    confirmed = set(staged.get('confirmed_humans', ()))
    for pos, (stamp, role, *_) in enumerate(events):
        if pos in ignored:
            continue
        if role == 'person':
            flags = turns[pos]
            if flags[-1]:
                continue
            author = labels.get(flags[0], {}).get('author')
            # A labelled agent or automated author is known but not human; only an unresolved author is unknown.
            role = ('person' if pos in confirmed else 'unknown') if author is None else \
                'person' if author == 'person' else 'nonhuman'
        yield datetime.fromisoformat(stamp).timestamp(), role


def unknown_author_turns(state, labels):
    """Person-role turns of the whole window whose author is unresolved: the population author_coverage calls unknown."""
    return sum(role == 'unknown' for staged, events in zip(state['raw_skeleton_v1'], state['events']) if events
               for _, role in activity_rows(events, staged, labels))


def task_groups(turns, labels, omitted=()):
    """Labelled tasks of one session. An eligible turn the sampler left out (stratified-day-v1) ends the open task, whose
    outcome is then unknown, and the labelled turns after it count only from the next new task: the ones before belong
    to a task that began in an unlabelled cluster. Without omitted turns (every eligible item labelled) nothing changes."""
    group, gap = [], False
    for pos, flags in turns.items():
        if pos in omitted:
            if group:
                yield group, pos
                group = []
            gap = True
            continue
        label = labels.get(flags[0])
        if not label:
            continue
        if gap and not group and label['kind'] != 'new_task':
            continue
        gap = False
        if group and label['kind'] == 'new_task':
            yield group, pos
            group = []
        group.append((pos, flags, label))
    if group:
        yield group, None


def task_kind(calls, handovers=()):
    kinds = {kind for _, kind in calls} - {'unknown'}
    if not kinds:
        kinds = {{'code': 'coding', 'text': 'non_coding'}[label['work']]
                 for label in handovers if label.get('work') in ('code', 'text')
                 and label.get('au_outcome') == 'result_delivered' and label.get('prev_is_result')}
    return 'mixed' if len(kinds) > 1 or 'mixed' in kinds else next(iter(kinds), 'unknown')


def work_mix(kinds, days):
    coding, document, mixed, unknown = (kinds[kind] for kind in KINDS)
    known = coding + document
    total = known + mixed + unknown
    track = 'unclassified'
    if known and days == 30:
        if 2 * document >= total:
            track = 'leaders'
        elif 2 * (document + mixed + unknown) < total:
            track = 'builders'
        else:
            track = 'pending'
    return {**{key: kinds[key] for key in KINDS}, 'track': track,
            'non_coding_pct': round(100 * document / known, 1) if known else None,
            'covered_pct': round(100 * known / total, 1) if total else None}


def estimated_kind(begin, end, confirmed, times, calls, call_times):
    if begin not in confirmed:
        return 'unknown'
    left = bisect_left(call_times, times[begin])
    right = bisect_left(call_times, times[end]) if end is not None else len(calls)
    return task_kind([call for _, call in calls[left:right]])


def task_row(index, prov, group, events, calls, terminal, pauses):
    lead = group[0][1][1]
    kinds = {label['kind'] for _, _, label in group[1:]}
    sent_back = bool(kinds & {'sent_back', 'took_over'})
    proofs = [label['proof'] for label in terminal if label.get('claims_done')]
    accepted = 'accept' in kinds
    outcome = ('sent_back' if 'sent_back' in kinds else 'abandoned' if 'took_over' in kinds else
               'accepted' if accepted else 'clarified' if 'clarify' in kinds else 'unknown')
    runs = list(stretches(events))
    agent_turns = sum(role == 'agent' for _, role in events)
    tool_classes = {kind for kind, _ in calls} - {'other'}
    return {'session_idx': index, 'provider': prov, 'word_count_bucket': lead,
            'duration_sec': round(max(0, max(events)[0] - min(events)[0]), 1), 'agent_turns': agent_turns,
            'tool_calls_total': len(calls), 'active_model_min': active_minutes(events),
            'touched_code_bool': any(kind == 'edit' and artifact in ('coding', 'mixed') for kind, artifact in calls)
            if tool_classes else None,
            'task_kind': task_kind(calls, terminal), 'sent_back': sent_back, 'no_proof': 'none' in proofs if proofs else None,
            'short_brief': lead == 'short_<15', 'approval_stops': sum(p[-1] == 'approval' for p in pauses),
            'reminder_count': sum(flags[3] for _, flags, _ in group),
            'closed_solo': None, 'explicitly_accepted': accepted, 'outcome': outcome,
            'longest_stretch_sec': round(max(runs), 1) if runs else None}


def active_seconds(events):
    return sum(end - start for start, end in active_intervals(events))


def active_minutes(events):
    return round(active_seconds(events) / 60, 1)


def document(state, labels, *, domain_tasks=None, coverage=None, jobs=None):
    from au_domain import classify_domain
    from au_share import screen
    from au_signs import _task_pauses, _exchange

    start = date.fromisoformat(state['window']['start_date'])
    window = {key: state['window'][key] for key in ('start_date', 'end_date')}
    sessions, tasks, durations, active = [], [], [], []
    own_days, labeled_days = set(), set()
    kinds = Counter()
    total_active_seconds = total_tasks = total_tokens = 0
    missing_usage = False
    # Reconstruct the person's zone from local event offsets. Minute buckets
    # below use the offset of the nearest recorded event in each active interval.
    if len(state['raw_skeleton_v1']) != len(state['events']):
        raise ValueError('raw skeleton session evidence does not match the run')
    for i, (staged, raw_events) in enumerate(zip(state['raw_skeleton_v1'], state['events'])):
        if not raw_events:
            continue
        times = [datetime.fromisoformat(event[0]) for event in raw_events]
        timeline = [t.timestamp() for t in times]
        rows = [(stamp, event[1]) for stamp, event in zip(timeline, raw_events)]
        own = {}
        for key, flags in staged['turns'].items():
            if not flags[-1] and labels.get(flags[0], {}).get('author', 'person') == 'person':
                own[int(key)] = flags
        ignored = set(staged['ignored'])
        # Exported session counts never default an unresolved author to the person: a session
        # with an unlabelled, unconfirmed person-role turn has no human-turn count.
        sure = set(staged.get('confirmed_humans', ()))
        unresolved = any(labels.get(flags[0], {}).get('author') is None and pos not in sure for pos, flags in own.items())
        human_turns = None if unresolved else len(own)
        if jobs is not None:
            for pos, flags in own.items():
                if pos in sure or labels.get(flags[0], {}).get('author') == 'person':
                    jobs.human_inputs += 1
                else:
                    jobs.unknown_inputs += 1
        included = {pos for pos, event in enumerate(rows) if pos in own or (event[1] == 'agent' and pos not in ignored)}
        rows_own = [event for pos, event in enumerate(rows) if pos in included]
        if not rows_own:
            continue
        index = len(sessions)
        prov = staged['provider']
        first_pos = min(included)
        first = times[first_pos]
        hours = first.hour
        calls = sorted(staged['calls'], key=lambda item: item[0])
        call_times = [stamp for stamp, _ in calls]
        tool_counts = Counter(kind for _, (kind, _) in calls)
        root = list(activity_rows(raw_events, staged, labels))
        active.append(root)
        missing_usage |= bool(staged.get('benchmark_missing_usage')) or (
            not staged.get('benchmark_usage') and any(role == 'agent' for _, role in root))
        own_days.update(times[pos].date() for pos in included)
        durations.extend(stretches(root))
        total_active_seconds += active_seconds(rows_own)
        total_tokens += staged['total']
        row = {key: staged[key] for key in ('sdk', 'subagent_spawns', 'compactions', 'permission_denies',
                                            'lines_added', 'lines_deleted',
                                            'files_touched', 'aborted_turns')}
        classified = bool(tool_counts.keys() - {'other'})
        row.update({key: staged[key] if classified else None for key in ('has_test_run', 'has_git_commit')})
        tokens_in, tokens_out, cache_read, cache_write = staged['tokens']
        sessions.append({**row, 'session_idx': index, 'day_offset': max(0, (first.date() - start).days),
                         'tod_bucket': 'night' if hours < 6 else 'day' if hours < 18 else 'evening',
                         'provider': prov, 'is_subagent': False, 'duration_sec': round(max(0, max(rows_own)[0] - min(rows_own)[0]), 1),
                         'active_model_min': active_minutes(rows_own), 'human_turns': human_turns,
                         'agent_turns': sum(role == 'agent' for _, role in rows_own),
                         'tool_calls_by_class': {key: tool_counts[key] for key in CLASSES},
                         'tokens_in': tokens_in, 'tokens_out': tokens_out, 'cache_read': cache_read, 'cache_write': cache_write})
        previous = None
        estimated = []
        estimate_before = staged['label_start'] if labels else len(rows)
        omitted = set(staged.get('benchmark_omitted', ()))
        for pos, flags in own.items():
            if pos >= estimate_before and pos not in omitted:
                if not omitted:
                    break
                # stratified-day-v1: a labelled turn resets the estimate; unsampled clusters are estimated like the prefix.
                previous = pos
                continue
            if previous is None or flags[2] or timeline[pos] - timeline[previous] >= 1800:
                estimated.append(pos)
            previous = pos
        prefix = len(estimated)
        total_tasks += prefix
        boundary = next((pos for pos, flags in own.items()
                         if labels.get(flags[0], {}).get('kind') == 'new_task'), None)
        confirmed = set(staged.get('confirmed_humans', ()))
        if omitted:
            openers = sorted(set(estimated) | {pos for pos, flags in own.items()
                                              if labels.get(flags[0], {}).get('kind') == 'new_task'})
            following_opener = dict(zip(openers, [*openers[1:], None]))
            ends = [following_opener[pos] for pos in estimated]
        else:
            ends = [*estimated[1:], boundary]
        for begin, end in zip(estimated, ends):
            kinds[estimated_kind(begin, end, confirmed, timeline, calls, call_times)] += 1
        evidence = state.get('au_evidence', ())
        source = evidence[i] if i < len(evidence) else {}
        if jobs is not None:
            pending = {flags[0] for flags in own.values()} | {staged['terminal']}
        for j, (group, following) in enumerate(task_groups(own, labels, omitted)):
            begin = group[0][0]
            counted = not (j == 0 and group[0][2]['kind'] != 'new_task' and any(pos < begin for pos in estimated))
            total_tasks += counted
            end = following if following is not None else len(rows)
            subset = [rows[pos] for pos in range(begin, end) if pos in included]
            first_call = bisect_left(call_times, timeline[begin])
            last_call = len(calls) if following is None else bisect_left(call_times, timeline[following])
            selected_calls = [kind for _, kind in calls[first_call:last_call]]
            final = labels.get(staged['terminal'], {}) if following is None else labels.get(own[following][0], {})
            proofs = [label for _, _, label in group[1:]] + [final]
            pauses = list(_task_pauses(source, labels, begin, end)) if source.get('pauses') else []
            task = task_row(index, prov, group, subset, selected_calls, proofs, pauses)
            if source.get('trace'):
                interventions = {pos for pos, _, lab in group[1:] if lab['kind'] in ('sent_back', 'took_over')}
                exchanges = _exchange(source['trace'], pauses, begin, end, interventions=interventions)
                task['closed_solo'] = bool(exchanges) if exchanges is not None else None
            if domain_tasks is not None:
                domain = classify_domain([label for _, _, label in group], task['task_kind'],
                                         evidence=task_kind(selected_calls))
                replies = {lab['kind'] for _, _, lab in group[1:]}
                if jobs is not None:
                    # The reader clips to the requested window before staging. Only replies in this group
                    # supply claims, including the last reply labelled on the following opener.
                    pending.difference_update(own[pos][0] for pos, _, _ in group[1:])
                    pending.discard(staged['terminal'] if following is None else own[following][0])
                    root_index = None if staged.get('unlinked_job_root') else i
                    jobs.group(root_index, group, proofs, domain, 'accept' in replies)
                claimed = after_claim = False
                for j, (_, _, lab) in enumerate(group):   # a label's claims_done is about the agent reply after it
                    after_claim |= claimed and j > 0 and lab['kind'] in ('sent_back', 'took_over')
                    claimed |= bool(lab.get('claims_done'))
                # observed_activity_v1.business (spec 2.1): separate change, takeover, after-claim and accept flags.
                domain_tasks.append({'domain': domain, 'sent_back': task['sent_back'],
                                     'done_proofs': [label['proof'] != 'none' for label in proofs
                                                     if label.get('claims_done')],
                                     'change': 'sent_back' in replies, 'takeover': 'took_over' in replies,
                                     'after_claim': after_claim, 'accepted': 'accept' in replies})
            tasks.append(task)
            if counted:
                kinds[task['task_kind']] += 1
        if jobs is not None:
            # No eligible opener before this reply (for example across a sampling gap).
            # The following user's request cannot tell us the domain of that earlier reply.
            for key in pending:
                if labels.get(key, {}).get('claims_done') is True:
                    jobs.observe(None, None, 1)
    for item in state['items']:
        if item['id'] not in labels:
            continue
        index = item['session']
        pos = item.get('event')
        if pos is None:
            pos = state['raw_skeleton_v1'][index]['terminal_event']
        if pos is not None:
            labeled_days.add(date.fromisoformat(state['events'][index][pos][0][:10]))
    # Publish in structural order, independent of the provider's file traversal.
    sessions.sort(key=lambda row: (row['day_offset'], row['tod_bucket'], row['provider'],
                                  tuple(-1 if row[key] is None else row[key]
                                        for key in ('duration_sec', 'human_turns', 'agent_turns', 'tokens_in'))))
    indices = {row['session_idx']: index for index, row in enumerate(sessions)}
    for index, row in enumerate(sessions):
        row['session_idx'] = index
    for task in tasks:
        task['session_idx'] = indices[task['session_idx']]
    tasks.sort(key=lambda row: row['session_idx'])
    providers = Counter(row['provider'] for row in sessions)
    person_turns, known_turns, unknown_turns, covered = author_coverage(
        role for root in active for _, role in root if role != 'agent')
    full = {'window_days': state['mech']['days'], 'active_days': len(own_days),
            'sessions_total': len(sessions), 'tasks_total': total_tasks,
            'person_turns_total': None if unknown_turns else person_turns,
            'agent_turns_total': sum(row['agent_turns'] for row in sessions), 'tokens_total': None if missing_usage else total_tokens, 'known_tokens_total': total_tokens,
            'tool_calls_total': sum(sum(row['tool_calls_by_class'].values()) for row in sessions),
            'tokens_cache_read': sum(row['cache_read'] for row in sessions),
            'tokens_output': sum(row['tokens_out'] for row in sessions),
            'active_minutes_total': round(total_active_seconds / 60, 1), 'sdk_included': bool(state['include_sdk']),
            'provider_breakdown': {key: providers[key] for key in PROVIDERS},
            'batch_cap_hit': 'label_starts' in state, 'labeled_items': len(labels),
            'labeled_span_days': (max(labeled_days) - min(labeled_days)).days + 1 if labeled_days else 0}
    from flow import resolve_tz

    try:
        zone, _ = resolve_tz(state.get('window', {}).get('timezone'))
        # A zone the run could not attribute to the person (a UTC server, no --tz, no client zone) leaves night empty.
        reliable_zone = bool(state.get('window', {}).get('timezone')) and state.get('tz_source') != 'unknown'
    except SystemExit:
        zone, reliable_zone = None, False
    # Only real loss blanks the overnight readings; absorbed anomalies are warnings (scan_loss).
    known = reliable_zone and 'benchmark_lookback' in state and not scan_loss(state)
    doc = {'schema': SCHEMA, 'tool_version': state['tool_version'], 'window': window, 'provider': provider(state['agent']),
           'full_window': full, 'task_mix': work_mix(kinds, full['window_days']), 'sessions_skeleton': sessions, 'stretch_distribution': distribution(durations),
           'concurrency': concurrency(active, lambda stamp: datetime.fromtimestamp(stamp, zone), overnight_known=known,
                                      lookback=state.get('benchmark_lookback', ())), 'tasks_skeleton': tasks}
    lookback = state.get('benchmark_lookback', ())
    _, night_known, night_unknown, night_covered = author_coverage(night_roles(active, lookback))
    if coverage is not None and (unknown_turns or night_unknown):
        # Local-only estimate, one per reading over its own population. Canonical fields above stay null (D04/B03).
        night = concurrency(active, lambda stamp: datetime.fromtimestamp(stamp, zone), overnight_known=known,
                            lookback=lookback, estimate=True)['overnight_autonomous_minutes'] if night_unknown else None
        coverage.update(min_known_pct=AUTHOR_COVERAGE_MIN_PCT,
                        person_turns=author_status(person_turns, known_turns, unknown_turns, covered),
                        overnight=author_status(night, night_known, night_unknown, night_covered))
    _, doc['screening'] = screen(doc)
    return doc


def count(value):
    return type(value) is int and value >= 0


def number(value):
    return count(value) or (type(value) is float and math.isfinite(value) and value >= 0
                            and round(value, 1) == value)


def boolean(value):
    return type(value) is bool


def nullable(check):
    return lambda value: value is None or check(value)


def enum(values):
    return lambda value: isinstance(value, str) and value in values


def fields(schema):
    return lambda value: (isinstance(value, dict) and value.keys() == schema.keys()
                          and all(check(value[key]) for key, check in schema.items()))


def rows(check):
    return lambda value: isinstance(value, list) and all(check(row) for row in value)


def counts(names):
    return dict.fromkeys(names.split(), count)


def day(value):
    if not isinstance(value, str) or not re.fullmatch(r'[0-9]{4}-[0-9]{2}-[0-9]{2}', value):
        return False
    try:
        date.fromisoformat(value)
    except ValueError:
        return False
    return True


PERCENT = nullable(lambda v: number(v) and v <= 100)
FULL = fields({
    **counts('window_days active_days sessions_total tasks_total agent_turns_total known_tokens_total '
             'tool_calls_total tokens_cache_read tokens_output labeled_span_days labeled_items'),
    'tokens_total': nullable(count), 'person_turns_total': nullable(count),
    'active_minutes_total': number, 'sdk_included': boolean, 'batch_cap_hit': boolean,
    'provider_breakdown': fields(dict.fromkeys(PROVIDERS, count)),
})
SESSION = fields({
    **counts('session_idx day_offset agent_turns subagent_spawns tokens_in tokens_out cache_read cache_write '
             'compactions permission_denies'),
    'human_turns': nullable(count),
    **dict.fromkeys(('lines_added', 'lines_deleted', 'files_touched', 'aborted_turns'), nullable(count)),
    'sdk': boolean, 'is_subagent': boolean,
    **dict.fromkeys(('has_test_run', 'has_git_commit'), nullable(boolean)),
    'tod_bucket': enum(('day', 'evening', 'night')), 'provider': enum(FAMILIES),
    'duration_sec': number, 'active_model_min': number,
    'tool_calls_by_class': fields(dict.fromkeys(CLASSES, count)),
})
STRETCH = fields({
    'count': count, 'buckets': fields(dict.fromkeys(BUCKETS, count)),
    **dict.fromkeys(('p25', 'p50', 'p75', 'p90', 'p95', 'max'), nullable(number)),
})
CONCURRENCY = fields({
    **counts('active_minutes_union active_minutes_ge2_sessions peak_concurrent_sessions'),
    'overnight_autonomous_minutes': nullable(count), 'overnight_attended_minutes': nullable(count),
    'longest_hands_off_system_min': nullable(number),
    'parallel_share_pct': PERCENT,
})
TASK_FIELDS = {
    **counts('session_idx agent_turns tool_calls_total approval_stops reminder_count'),
    **dict.fromkeys(('sent_back', 'short_brief', 'explicitly_accepted'), boolean),
    'touched_code_bool': nullable(boolean),
    'provider': enum(FAMILIES), 'word_count_bucket': enum(WORDS), 'task_kind': enum(KINDS), 'outcome': enum(OUTCOMES),
    'duration_sec': number, 'active_model_min': number, 'longest_stretch_sec': nullable(number),
    'no_proof': nullable(boolean), 'closed_solo': nullable(boolean),
}


def valid_document(doc):
    from au_share import SCREEN_RULE_VERSION
    from flow import TOOL_VERSION

    legacy = isinstance(doc, dict) and doc.get('schema') == LEGACY_SCHEMA
    schema = {
        'schema': enum((LEGACY_SCHEMA if legacy else SCHEMA,)), 'tool_version': enum((TOOL_VERSION,)),
        'window': fields({'start_date': day, 'end_date': day}), 'provider': enum(FAMILIES),
        'screening': fields({'rule_version': lambda value: type(value) is int and value == SCREEN_RULE_VERSION,
                             'redacted': lambda value: count(value) and value == 0,
                             'dropped': lambda value: count(value) and value == 0}),
        'full_window': FULL, 'task_mix': fields({
            **dict.fromkeys(KINDS, count), 'track': enum(('leaders', 'builders', 'pending', 'unclassified')),
            'non_coding_pct': PERCENT, 'covered_pct': PERCENT,
        }), 'sessions_skeleton': rows(SESSION), 'stretch_distribution': STRETCH,
        'concurrency': CONCURRENCY, 'tasks_skeleton': rows(fields(TASK_FIELDS)),
    }
    if legacy:
        schema.pop('task_mix')
        schema['full_window'] = fields({
            **counts('window_days active_days sessions_total tasks_total person_turns_total agent_turns_total tokens_total '
                     'tool_calls_total tokens_cache_read tokens_output labeled_span_days labeled_items'),
            'active_minutes_total': number, 'sdk_included': boolean, 'batch_cap_hit': boolean,
            'provider_breakdown': fields(dict.fromkeys(PROVIDERS, count)),
        })
        schema['concurrency'] = fields({
            **counts('active_minutes_union active_minutes_ge2_sessions peak_concurrent_sessions overnight_autonomous_minutes'),
            'parallel_share_pct': PERCENT,
        })
        schema['tasks_skeleton'] = rows(fields({**TASK_FIELDS,
            'task_kind': enum(('coding', 'research', 'ops', 'writing', 'mixed', 'unknown')),
        }))
    if not fields(schema)(doc):
        return False
    if not legacy:
        full = doc['full_window']
        kinds = doc['task_mix']
        if sum(kinds[key] for key in KINDS) != full['tasks_total'] or kinds != work_mix(kinds, full['window_days']):
            return False
    sessions = doc['sessions_skeleton']
    return (doc['window']['start_date'] <= doc['window']['end_date']
            and all(row['session_idx'] == i for i, row in enumerate(sessions))
            and all(row['session_idx'] < len(sessions) and sessions[row['session_idx']]['provider'] == row['provider']
                    for row in doc['tasks_skeleton']))
