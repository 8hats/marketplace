"""Current Stage 1 readings. Only project() returns a report-safe aggregate."""
from __future__ import annotations

from collections import Counter, defaultdict
from dataclasses import asdict, dataclass, replace
import datetime as dt

import diagnose as d
from agent_activity import BusinessJobs
from au_domain import classify_domain
from raw_skeleton import RELAY, task_kind

METHOD = 'stage1-stream-job-v2'
SCOPE = 'confirmed-roots-claude-codex-v1'
SCOPE_V2 = 'confirmed-roots-claude-codex-antigravity-v1'
_DEFAULT_READERS = {'claude': 'claude-code', 'codex': 'codex', 'antigravity': 'antigravity'}
_VALID_READERS_V1 = (['claude-code'], ['codex'], ['claude-code', 'codex'])
_VALID_READERS_V2 = (
    ['antigravity'],
    ['claude-code', 'antigravity'],
    ['codex', 'antigravity'],
    ['claude-code', 'codex', 'antigravity'],
)
try:
    import registry_loader as _reg
except ImportError:
    _reg = None


def _tier2_readers():
    """Derive Tier-2 subagent_projection harnesses via registry_loader.capabilities() (CR-03)."""
    if _reg is None or _reg.load() is None:
        return dict(_DEFAULT_READERS)
    harnesses = _reg.harnesses()
    allowed = set(_DEFAULT_READERS) if SCOPE == 'confirmed-roots-claude-codex-v1' else None
    found = {}
    for hid, entry in harnesses.items():
        if not isinstance(entry, dict) or entry.get('status', 'active') != 'active':
            continue
        if allowed is not None and hid not in allowed:
            continue
        if _reg.capabilities(hid).get('subagent_projection'):
            code = entry.get('product_code')
            if isinstance(code, str) and code:
                found[hid] = hid if code == 'other' else code
    order = [hid for hid in _DEFAULT_READERS if hid in found] + sorted(hid for hid in found if hid not in _DEFAULT_READERS)
    return {hid: found[hid] for hid in order}


READERS = _tier2_readers()
COVERAGE = ('complete', 'partial', 'unavailable')
ACTIVITY = ('agent_minutes', 'occupied_minutes', 'peak_agents', 'peak_user_chats', 'sdk_minutes',
            'sdk_unknown_minutes', 'human_origin_minutes', 'automation_origin_minutes',
            'origin_unknown_minutes', 'identity_conflicts')
JOB_COUNTS = ('checked_business_jobs', 'unique_business_jobs_claimed', 'accepted_business_jobs',
              'business_claim_messages', 'unresolved_business_claims')
JOBS = (*JOB_COUNTS, 'eligible_items', 'labelled_items', 'jobs_sampled')


def _count(value):
    return type(value) is int and 0 <= value < 2**53


def valid(block, *, minute_limit=20221):
    """Closed candidate check. Arithmetic cannot by itself establish source or review coverage."""
    if not isinstance(block, dict) or set(block) != {
            'method_rev', 'scope_rev', 'window_days', 'readers', 'activity_coverage', 'chat_coverage',
            'jobs_coverage', 'activity', 'jobs'}:
        return False
    scope_rev = block['scope_rev']
    readers = block['readers']
    valid_scope = (
        (scope_rev == SCOPE and readers in _VALID_READERS_V1)
        or (scope_rev == SCOPE_V2 and readers in _VALID_READERS_V2)
    )
    if (block['method_rev'] != METHOD or not valid_scope or
            type(block['window_days']) is not int or block['window_days'] != 14):
        return False
    ac, cc, jc = (block[key + '_coverage'] for key in ('activity', 'chat', 'jobs'))
    if any(x not in COVERAGE for x in (ac, cc, jc)):
        return False
    a, j = block['activity'], block['jobs']
    if ac == 'unavailable':
        if a is not None or cc != 'unavailable':
            return False
    else:
        if (not isinstance(a, dict) or set(a) != set(ACTIVITY) or
                any(not _count(a[k]) for k in ACTIVITY if k != 'peak_user_chats')):
            return False
        total, occupied, peak, chats = (a[k] for k in ACTIVITY[:4])
        if total == 0:
            if occupied or peak:
                return False
        elif not (1 <= occupied <= minute_limit and peak >= 1 and
                  occupied + peak - 1 <= total <= occupied * peak):
            return False
        human = a['human_origin_minutes']
        if (human + a['automation_origin_minutes'] + a['origin_unknown_minutes'] != total or
                a['sdk_minutes'] + a['sdk_unknown_minutes'] > total or
                a['identity_conflicts'] and ac != 'partial'):
            return False
        if cc == 'unavailable':
            if chats is not None or human:
                return False
        elif not _count(chats) or chats > min(peak, human) or bool(chats) != bool(human):
            return False
        elif cc == 'complete':
            if ac != 'complete' or a['origin_unknown_minutes']:
                return False
        elif not chats:
            return False
    if jc == 'unavailable':
        return j is None
    if not isinstance(j, dict) or set(j) != set(JOBS) or not all(_count(j[k]) for k in JOB_COUNTS):
        return False
    checked, claimed, accepted, messages, unresolved = (j[k] for k in JOB_COUNTS)
    if accepted > checked or claimed > min(checked, messages - unresolved):
        return False
    eligible, labelled, sampled = (j[k] for k in JOBS[-3:])
    if eligible is None:
        return labelled is None and sampled is None and jc == 'partial'
    if not (_count(eligible) and _count(labelled) and labelled <= eligible and sampled is (labelled < eligible)):
        return False
    if eligible and not (labelled or checked or messages):
        return False
    return jc == 'partial' or not (unresolved or sampled)


class Scope:
    """In-memory read evidence. Never serialize the selected folders, source IDs or graph."""
    def __init__(self, providers, *, include_antigravity=False):
        active_readers = READERS if include_antigravity else {k: v for k, v in READERS.items() if k != 'antigravity'}
        self.allowed = set(providers).intersection(active_readers)
        self.readers = set()
        self.readable = self.partial = self.job_gap = False
        doc = d.sources.CURRENT.get()
        if doc is None:
            self.allowed.clear()
            return
        for row in doc['rows']:
            if row['provider'] in self.allowed and row['status'] in ('available', 'unavailable'):
                self.readers.add(row['provider'])
                self.partial |= row['status'] != 'available'

    def timeline(self, agents, aid):
        agent = agents.get(aid)
        if not agent:
            self.partial = True
        elif not agent['internal'] and agent['family'] in self.allowed:
            self.readers.add(agent['family'])
            self.readable = True


@dataclass(frozen=True)
class _Unit:
    key: str | None
    terminal: bool
    has_reply: bool
    relay: bool
    calls: tuple


@dataclass(frozen=True)
class _Snapshot:
    readers: tuple
    minute_limit: int
    activity: dict | None
    partial: bool
    groups: tuple
    job_gap: bool
    omitted: int = 0


def _units(sessions, all_items, readers):
    """Keep original pre-sampling handles. A mixed run's positions must not be renumbered."""
    items = defaultdict(list)
    for item in all_items:
        if sessions[item['session']]['provider'] in readers:
            items[item['session']].append(item)
    for i, own in items.items():
        s = sessions[i]
        calls = iter(sorted(s.get('setup_counter', {}).get('structural_calls', ())))
        call = next(calls, None)
        units = []
        for item in own:
            pos = item.get('event')
            when = s['events'][pos][0].timestamp() if pos is not None else float('inf')
            actions = []
            while call and call[0] < when:
                actions.append(call[1])
                call = next(calls, None)
            # Reduce each interval to its artifact kind rather than retaining a tool trace.
            evidence = (('action', task_kind(actions)),) if actions else ()
            units.append(_Unit(item['id'], pos is None, bool(item['agent_before']),
                               bool(RELAY.match(item['person'])), evidence))
        yield bool(s.get('root_id')) and not s.get('unlinked_job_root'), tuple(units)


def capture(start, end, sessions, all_items, stats):
    """Freeze the actual read before sampling. The local clock boundaries are resolved by flow."""
    scope = stats.get('activity_scope')
    if (not scope or not scope.readers or start.tzinfo is None or end.tzinfo is None
            or start.time() != dt.time() or end.time() != dt.time() or (end.date() - start.date()).days != 14):
        return None
    readers = tuple(p for p in READERS if p in scope.readers)
    limit = int((end.timestamp() - start.timestamp()) // 60)
    observed = stats['agent_activity']
    gap = scope.partial or observed['partial'] or bool(observed['identity_conflicts'])
    gap |= any(not s.get('root_id') and not s.get('structure_only') for s in sessions if s['provider'] in readers)
    activity = {key: observed[key] for key in ACTIVITY} if scope.readable or observed['agent_minutes'] else None
    job_gap = gap or scope.job_gap or bool(observed['origin_unknown_minutes'] or observed['timeline_agents'])
    return _Snapshot(readers, limit, activity, gap, tuple(_units(sessions, all_items, readers)), job_gap)


def stage(snapshot, selected):
    """Bound local evidence to the sample. One gap separates disjoint reviewed runs."""
    keep = {it['id'] for it in selected}
    groups, omitted = [], 0
    for linked, units in snapshot.groups:
        sample = []
        for unit in units:
            if unit.key in keep:
                sample.append(unit)
            else:
                omitted += 1
                if sample and sample[-1].key is not None:
                    sample.append(_Unit(None, False, False, False, ()))
        if sample:
            groups.append((linked, tuple(sample)))
    return asdict(replace(snapshot, groups=tuple(groups), omitted=omitted))


def attach(pkg, state, labels):
    """Only validated, sampled batch handles from this run can supply human or job evidence."""
    saved = state.get('activity_review')
    if saved is None:
        return
    try:
        groups = tuple((linked, tuple(_Unit(**unit) for unit in units)) for linked, units in saved['groups'])
        snapshot = _Snapshot(**{**saved, 'groups': groups})
        reviewed = {item['id']: labels[item['id']] for item in state['items'] if item['id'] in labels}
        block = project(snapshot, reviewed)
    except (KeyError, TypeError, ValueError, AttributeError, IndexError):
        return  # a damaged optional snapshot supplies no reading
    if block is not None:
        pkg['agent_activity_v2'] = block


def _review(unit, labels, multiplicity):
    if not unit.key or multiplicity[unit.key] != 1:
        return None
    label = labels.get(unit.key)
    if not d.valid_label(label) or label['id'] != unit.key:
        return None
    if (label['claims_done'] and not unit.has_reply) or (unit.terminal and label['kind'] != 'other'):
        return None
    return label


def _jobs(snapshot, labels):
    counts = BusinessJobs()
    keys = Counter(unit.key for _, units in snapshot.groups for unit in units if unit.key is not None)
    eligible, labelled = sum(keys.values()) + snapshot.omitted, 0
    gap = snapshot.job_gap or bool(snapshot.omitted)
    for root, (linked, units) in enumerate(snapshot.groups):
        anchor = None
        group, calls, claims, accepted = [], [], 0, False

        def close():
            # An unresolved domain can fall back only for reviewed, eligible work.
            # No fallback for an orphan reply with no reviewed work evidence.
            domain = classify_domain(group, evidence=task_kind(calls))
            if domain == 'business' or (domain is None and linked and anchor is not None):
                counts.observe(root if linked else None, anchor, claims, accepted)

        for pos, unit in enumerate(units):
            label = _review(unit, labels, keys)
            if label is None:
                close()
                anchor, group, calls, claims, accepted = None, [], [], 0, False
                gap = True
                continue
            labelled += 1
            if unit.relay or label['author'] != 'person':
                continue
            calls.extend(unit.calls)
            opens = label['kind'] == 'new_task'
            # claims_done always describes the previous reply. The next opener's own
            # domain must never classify the previous job.
            if label['claims_done']:
                if group:
                    claims += 1
                else:
                    gap = True
                    if not opens and classify_domain([label], evidence=task_kind(calls)) == 'business':
                        counts.observe(None, None, 1)
            if unit.terminal:
                if group:
                    group.append(label)
                break
            if opens:
                close()
                anchor, group, calls, claims, accepted = pos, [], [], 0, False
            if anchor is None or not linked:
                gap = True
            group.append(label)
            accepted |= label['kind'] == 'accept'
        close()
    if (eligible and not labelled) or (not eligible and snapshot.activity is None):
        return None, 'unavailable'
    if not eligible and snapshot.activity is not None and snapshot.activity['agent_minutes']:
        # A child-only or structural reading cannot establish a complete absence of jobs.
        gap = True
    result = dict(counts.counts(), eligible_items=eligible, labelled_items=labelled,
                  jobs_sampled=labelled < eligible)
    return result, 'partial' if gap or counts.unresolved else 'complete'


def project(snapshot, labels):
    """Build only the optional value after batch validation. No persistence or transport."""
    if snapshot is None:
        return None
    a = snapshot.activity.copy() if snapshot.activity is not None else None
    ac = 'unavailable' if a is None else 'partial' if snapshot.partial else 'complete'
    cc = 'unavailable'
    if a is not None:
        if ac == 'complete' and not a['origin_unknown_minutes']:
            cc = 'complete'
        elif a['peak_user_chats']:
            cc = 'partial'
        else:
            a['peak_user_chats'] = None
    jobs, jc = _jobs(snapshot, labels or {})
    readers = [READERS[p] for p in snapshot.readers]
    scope_rev = SCOPE_V2 if 'antigravity' in readers else SCOPE
    block = dict(method_rev=METHOD, scope_rev=scope_rev, readers=readers,
                 window_days=14, activity=a, activity_coverage=ac, chat_coverage=cc, jobs=jobs, jobs_coverage=jc)
    return block if valid(block, minute_limit=snapshot.minute_limit) else None
