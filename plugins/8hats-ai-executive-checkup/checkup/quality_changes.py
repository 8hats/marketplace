"""Offline, one installation/profile and one analysis window per call. No filesystem or network."""
from __future__ import annotations
import re
from collections import Counter, defaultdict
from dataclasses import dataclass
from datetime import date, datetime, timedelta
from zoneinfo import ZoneInfo

DAY = timedelta(days=1)
LIMIT = 7
MIN_DAYS = 3
MIN_MATCHED = 10


@dataclass(frozen=True)
class Observation:
    at: datetime
    version: str | None
    model: str | None
    effort: str | None = None


@dataclass(frozen=True)
class Task:
    key: str
    start: datetime
    end: datetime
    kind: str
    complexity: str
    reworked: bool | None
    # False for incomplete labelling, ambiguous roots, cross-configuration work, etc.
    eligible: bool


def compare(observations, tasks, zone, first, last):
    """first..last are inclusive completed local dates. Task keys must identify top-level tasks."""
    tz = ZoneInfo(zone) if isinstance(zone, str) else zone
    if first > last:
        raise ValueError('reversed window')

    def local(t):
        if t.utcoffset() is None:
            raise ValueError('timezone required')
        return t.astimezone(tz)

    # A missing field breaks continuity. Never fill old events from the installed version.
    def known(v):
        return isinstance(v, str) and v.strip().lower() not in {
            '', 'other', 'unknown', 'redacted', '<synthetic>', 'n/a'}

    samples = []
    for o in observations:
        stamp = local(o.at)
        if first <= stamp.date() <= last:
            config = tuple(v if known(v) else None for v in (o.version, o.model, o.effort))
            samples.append((stamp.timestamp(), stamp, config))
    # Conflicting records at the same instant have no defensible internal ordering.
    samples.sort(key=lambda x: (x[0], tuple(v or '' for v in x[2])))
    at_time = defaultdict(set)
    for instant, _, cfg in samples:
        at_time[instant].add(cfg)
    ambiguous = {ts for ts, values in at_time.items() if len(values)>1}
    runs = []
    for _, t, cfg in samples:
        if runs and runs[-1][2] == cfg:
            runs[-1][1] = t
            runs[-1][3].add(t.date())
        else:
            runs.append([t, t, cfg, {t.date()}])
    tasks = list(tasks)
    keys = Counter(t.key for t in tasks)
    rows = []
    for t in tasks:
        start, end = local(t.start), local(t.end)
        if start.timestamp() > end.timestamp():
            raise ValueError('negative duration')
        if end.date() >= first and start.date() <= last:
            rows.append((t, start, end))

    results = []
    # A gap may hide a change. Record a dated interval per affected field only.
    fields = ('version', 'model', 'effort')
    gaps = defaultdict(list)
    for k, name in enumerate(fields):
        prev = None
        for idx, run in enumerate(runs):
            value = run[2][k]
            if value is None:
                continue
            if prev is not None and idx > prev + 1 and runs[prev][2][k] != value:
                gaps[prev,idx].append(name)
            prev = idx
    for (x,y), names in gaps.items():
        def limited(index):
            return tuple(v if name in names else None for name,v in zip(fields,runs[index][2]))
        results.append(dict(last_old=runs[x][1].isoformat(), first_new=runs[y][0].isoformat(),
                            changed=names, before=limited(x), after=limited(y),
                            effort_known=all(r[2][2] is not None for r in runs[x:y+1]), status='incomplete_metadata'))
    for i, (before, after) in enumerate(zip(runs, runs[1:])):
        a, b = before[2], after[2]
        changes = [name for name, x, y in zip(('version', 'model', 'effort'), a, b)
                   if x and y and x != y]
        if not changes:
            continue
        old, new = before[1], after[0]
        event = dict(last_old=old.isoformat(), first_new=new.isoformat(), changed=changes,
                     before=a, after=b, effort_known=bool(a[2] and b[2]))
        results.append(event)
        if any(t.timestamp() in ambiguous for t in (before[0], old, new, after[1])):
            event['status'] = 'simultaneous'
            continue
        if None in a[:2] or None in b[:2] or bool(a[2]) != bool(b[2]):
            event['status'] = 'incomplete_metadata'
            continue
        # Discard the day of first observation, any gap, and boundary days shared with another run.
        left = min(old.date(), new.date() - DAY)
        right = new.date() + DAY
        earliest = before[0].date()
        latest = after[1].date()
        if i and runs[i-1][1].date() == earliest:
            earliest += DAY
        if i + 2 < len(runs) and runs[i+2][0].date() == latest:
            latest -= DAY
        days = max(0, min(LIMIT, (left-earliest).days+1, (latest-right).days+1))
        if (new.date()-old.date()).days > LIMIT:
            event['status'] = 'long_gap'
            continue
        if days < MIN_DAYS:
            event['status'] = 'short_window'
            continue
        windows = [(left-(days-1)*DAY, left), (right, right+(days-1)*DAY)]
        event['windows'] = [[d.isoformat() for d in w] for w in windows]
        groups = [defaultdict(list), defaultdict(list)]
        excluded = [0, 0]
        for j, (lo, hi) in enumerate(windows):
            for t, begun, finished in rows:
                start, end = begun.date(), finished.date()
                if not lo <= start <= hi:
                    continue
                if (begun.timestamp() < runs[i+j][0].timestamp()
                        or finished.timestamp() > runs[i+j][1].timestamp()
                        or end > hi or not t.key or keys[t.key] != 1 or t.eligible is not True
                        or type(t.reworked) is not bool or not known(t.kind) or not known(t.complexity)
                        or start not in runs[i+j][3] or end not in runs[i+j][3]):
                    excluded[j] += 1
                    continue
                groups[j][t.kind, t.complexity].append((start, t.reworked))
        common = sorted(groups[0].keys() & groups[1].keys())
        weights = {k: min(len(g[k]) for g in groups) for k in common}
        total = sum(weights.values())
        matched = [[x for k in common for x in g[k]] for g in groups]
        event.update(weight=total, comparable=[len(m) for m in matched],
                     omitted=[excluded[j]+sum(len(v) for k,v in g.items() if k not in common)
                              for j,g in enumerate(groups)])
        if total < MIN_MATCHED or any(len({d for d,_ in m}) < MIN_DAYS for m in matched):
            event['status'] = 'small_sample'
            continue
        rates = [sum(weights[k]*sum(v for _,v in g[k])/len(g[k]) for k in common)/total
                 for g in groups]
        event.update(status='joint' if len(changes)>1 else 'descriptive',
                     rework_pct=[round(100*r, 1) for r in rates],
                     delta_pp=round(100*(rates[1]-rates[0]), 1))
    return sorted(results, key=lambda e: datetime.fromisoformat(e["first_new"]).timestamp())


QUALITY_VALUES = {
    'version': r'[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,5}(-alpha\.[0-9]{1,3})?',
    'model': r'claude-fable-5(-[12])?|claude-(opus|sonnet|haiku)-[345](-[0-9])?|gpt-[456](\.[0-9])?(-codex)?',
    'effort': r'low|medium|high|xhigh|max',
    'joint': r'multiple',
}


def valid_quality_changes(rows):
    from datetime import date
    keys = 'client kind old new last_old first_new days before_n after_n before_pct after_pct effort_known'.split()
    if type(rows) is not list or not 1 <= len(rows) <= 3:
        return False
    previous = None
    for row in rows:
        if type(row) is not dict or set(row) != set(keys):
            return False
        if not all(type(row[k]) is str for k in keys[:6]):
            return False
        kind = row['kind']
        if row['client'] not in ('claude', 'codex') or kind not in QUALITY_VALUES:
            return False
        if not all(re.fullmatch(QUALITY_VALUES[kind], row[k]) for k in ('old', 'new')):
            return False
        if kind != 'joint' and row['old'] == row['new']:
            return False
        if type(row['effort_known']) is not bool or (kind == 'effort' and not row['effort_known']):
            return False
        if type(row['days']) is not int or not 3 <= row['days'] <= 7:
            return False
        if not all(type(row[k]) is int and 10 <= row[k] <= 1000000 for k in ('before_n', 'after_n')):
            return False
        if not all(type(row[k]) in (int, float) and 0 <= row[k] <= 100 and round(row[k], 1) == row[k]
                   for k in ('before_pct', 'after_pct')):
            return False
        try:
            old, new = (date.fromisoformat(row[k]) for k in ('last_old', 'first_new'))
        except ValueError:
            return False
        if (not 2000 <= old.year <= new.year < 2100 or old.isoformat() != row['last_old']
                or new.isoformat() != row['first_new'] or not 0 <= (new-old).days <= 7
                or (previous and previous < new)):
            return False
        previous = new
    return True




def record(marks, timestamp, version, model, effort):
    """Keep only closed values. A synthetic response is not an observation."""
    if model == '<synthetic>':
        return
    if isinstance(model, str) and model.startswith('claude-'):
        base, _, suffix = model.rpartition('-')
        if re.fullmatch(r'20[0-9]{6}', suffix):
            try:
                datetime.strptime(suffix, '%Y%m%d')
            except ValueError:
                pass
            else:
                model = base
    def clean(kind, value):
        if isinstance(value, str) and re.fullmatch(QUALITY_VALUES[kind], value):
            return value
    marks.append((timestamp.isoformat(), clean('version', version), clean('model', model), clean('effort', effort)))


def stage(sessions):
    """Defensively re-check the local-only records before saving state."""
    result = []
    for session in sessions:
        marks = []
        for stamp, v, m, e in session.get('setup_counter', {}).get('quality_marks', ()):
            record(marks, datetime.fromisoformat(stamp), v, m, e)
        result.append(marks)
    return result


def _tasks(units, labels, counts, events, marks):
    from activity_projection import _Unit, _review
    opened = []
    for raw in units:
        unit = _Unit(**raw)
        label = _review(unit, labels, counts)
        if label is None or unit.relay:
            return  # a gap can conceal a task boundary or a return
        if unit.terminal or label['author'] != 'person':
            continue
        when = datetime.fromisoformat(events[unit.anchor][0])
        if label['kind'] == 'new_task':
            opened.append([when, unit.key, label['work'], False])
        elif opened and label['kind'] in ('sent_back', 'took_over'):
            opened[-1][3] = True
    if not opened:
        return
    # The task's settings are observed on assistant responses, never inferred
    # from another session, an installed version or the user's current settings.
    from bisect import bisect_right
    starts = [t[0] for t in opened]
    if starts != sorted(set(starts)):
        return
    replies = defaultdict(list)
    for mark in marks:
        replies[bisect_right(starts, mark.at)-1].append(mark)
    for i, (_, key, work, returned) in enumerate(opened):
        own = replies[i]
        if not own or len({(o.version, o.model, o.effort) for o in own}) != 1:
            continue
        if not own[0].version or not own[0].model:
            continue
        yield Task(key, min(o.at for o in own), max(o.at for o in own), work, 'all', returned, True)


def _rows(state, labels, zone):
    groups = state['activity_review']['groups']
    roots = Counter(tuple(root) for root, _ in groups if root)
    counts = Counter(u['key'] for _, units in groups for u in units)
    index = {item['id']: item['session'] for item in state['items']}
    tasks, observations = defaultdict(list), defaultdict(list)
    # Every observed setting contributes to continuity, even if the root
    # is ambiguous or a session was omitted from the labelling sample.
    timeline = {}
    for i, client in enumerate(state['session_providers']):
        if client not in ('claude', 'codex'):
            continue
        timeline[i] = [Observation(datetime.fromisoformat(t), v, m, e)
                       for t, v, m, e in state['quality_marks_v1'][i]]
        observations[client].extend(timeline[i])
    for root, units in groups:
        if not root or root[0] not in ('claude', 'codex') or not root[1] or roots[tuple(root)] != 1:
            continue
        ids = {index.get(u['key']) for u in units}
        if len(ids) != 1 or None in ids:
            continue
        i = ids.pop()
        client = root[0]
        if state['session_providers'][i] != client:
            continue
        tasks[client].extend(_tasks(units, labels, counts, state['events'][i], timeline[i]))
    window = state['window']
    for client, marks in sorted(observations.items()):
        for event in compare(marks, tasks[client], zone, date.fromisoformat(window['start_date']),
                             date.fromisoformat(window['end_date'])):
            if event['status'] not in ('descriptive', 'joint'):
                continue
            kind = 'joint' if event['status'] == 'joint' else event['changed'][0]
            old = new = 'multiple'
            if kind != 'joint':
                pos = ('version', 'model', 'effort').index(kind)
                old, new = event['before'][pos], event['after'][pos]
            lo, hi = map(date.fromisoformat, event['windows'][0])
            before, after = event['comparable']
            left, right = event['rework_pct']
            yield dict(client=client, kind=kind, old=old, new=new, days=(hi-lo).days+1,
                       last_old=event['last_old'][:10], first_new=event['first_new'][:10],
                       before_n=before, after_n=after, before_pct=left, after_pct=right,
                       effort_known=event['effort_known'])


def attach(pkg, state, labels, zone):
    pkg.pop('quality_changes_v1', None)
    if not labels or not state.get('quality_marks_v1'):
        return
    try:
        rows = sorted(_rows(state, labels, zone), key=lambda r: r['first_new'], reverse=True)[:3]
        if valid_quality_changes(rows):
            pkg['quality_changes_v1'] = rows
    except (KeyError, ValueError, TypeError, IndexError, AttributeError, OverflowError):
        return  # optional comparison cannot invalidate the rest of a report
