"""Current Stage 1 readings. Projection returns report-safe aggregates only."""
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
SCOPE_LOCAL = 'confirmed-roots-local-opencode-v1'
_DEFAULT_READERS = {'claude': 'claude-code', 'codex': 'codex', 'antigravity': 'antigravity'}
_LOCAL_READER_ORDER = ('claude-code', 'codex', 'antigravity', 'opencode')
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


def _valid_local_readers(readers):
    return (isinstance(readers, list) and 'opencode' in readers
            and readers == [r for r in _LOCAL_READER_ORDER if r in readers])


def valid(block, *, minute_limit=20280, allow_local=False):
    """Closed candidate check. Arithmetic cannot by itself establish source or review coverage.
    Upload callers keep allow_local=False (closed Cabinet enum); local report/chat may pass allow_local=True."""
    if type(minute_limit) is not int or not 0 < minute_limit <= 20280:
        return False
    if not isinstance(block, dict) or set(block) != {
            'method_rev', 'scope_rev', 'window_days', 'readers', 'activity_coverage', 'chat_coverage',
            'jobs_coverage', 'activity', 'jobs'}:
        return False
    scope_rev = block['scope_rev']
    readers = block['readers']
    valid_scope = (
        (scope_rev == SCOPE and readers in _VALID_READERS_V1)
        or (scope_rev == SCOPE_V2 and readers in _VALID_READERS_V2)
        or (allow_local and scope_rev == SCOPE_LOCAL and _valid_local_readers(readers))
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
    if (accepted > checked or unresolved > messages or claimed > min(checked, messages - unresolved)
            or bool(claimed) != (messages > unresolved)):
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
    def __init__(self, providers, *, include_antigravity=True, include_opencode=False):
        active_readers = READERS if include_antigravity else {k: v for k, v in READERS.items() if k != 'antigravity'}
        if include_opencode:
            active_readers = {**active_readers, 'opencode': 'opencode'}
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
    anchor: int | None = None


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
                               bool(RELAY.match(item['person'])), evidence, pos))
        # The native reader already merged proven transcript prefixes and marked
        # conflicting copies unlinked. An anchor is the person event's position
        # in that canonical transcript, not its batch or sampled group index.
        root_id = s.get('root_id')
        root = s.get('job_root') if not s.get('unlinked_job_root') else None
        if root is None and isinstance(root_id, str) and root_id and not s.get('unlinked_job_root'):
            root = (s['provider'], root_id)
        yield root, tuple(units)


def capture(start, end, sessions, all_items, stats, *, window_mode=None, local=False):
    """Freeze the actual read before sampling. The local clock boundaries are resolved by flow."""
    scope = stats.get('local_activity_scope' if local else 'activity_scope')
    if (window_mode != 'calendar_14d' or not scope or not scope.readers or start.tzinfo is None or end.tzinfo is None
            or start.time() != dt.time() or end.time() != dt.time() or (end.date() - start.date()).days != 14):
        return None
    if local and 'opencode' not in scope.readers:
        return None
    reader_map = {**READERS, 'opencode': 'opencode'} if local else READERS
    readers = tuple(p for p in reader_map if p in scope.readers)
    limit = int((end.timestamp() - start.timestamp()) // 60)
    observed = stats.get('local_agent_activity' if local else 'agent_activity')
    actual_readers = observed.get('activity_readers') if isinstance(observed, dict) else None
    if (not isinstance(actual_readers, (list, tuple)) or tuple(actual_readers) != tuple(sorted(readers))
            or not 0 < limit <= 20280):
        return None
    gap = scope.partial or observed['partial'] or bool(observed['identity_conflicts'])
    gap |= any(not s.get('root_id') and not s.get('structure_only') for s in sessions if s['provider'] in readers)
    scoped = [s for s in sessions if local or s['provider'] != 'opencode']
    uncovered = any(s['provider'] not in readers or s.get('structure_only') for s in scoped)
    gap |= uncovered
    activity = {key: observed[key] for key in ACTIVITY} if scope.readable or observed['agent_minutes'] else None
    if (uncovered and not observed['agent_minutes']) or (scoped and all(s.get('structure_only') for s in scoped)):
        activity = None
    job_gap = gap or scope.job_gap or bool(observed['origin_unknown_minutes'] or observed['timeline_agents'])
    return _Snapshot(readers, limit, activity, gap, tuple(_units(sessions, all_items, readers)), job_gap)


def stage(snapshot, selected):
    """Bound local evidence to the sample. One gap separates disjoint reviewed runs."""
    keep = {it['id'] for it in selected}
    groups, omitted = [], 0
    for root, units in snapshot.groups:
        sample = []
        for unit in units:
            if unit.key in keep:
                sample.append(unit)
            else:
                omitted += 1
                if sample and sample[-1].key is not None:
                    sample.append(_Unit(None, False, False, False, ()))
        if sample:
            groups.append((root, tuple(sample)))
    return asdict(replace(snapshot, groups=tuple(groups), omitted=omitted))


def label_state(check, drift):
    """How far the labels of a run can be trusted: checked, less_certain or unusable.
    A missed check restricts confidence and keeps the reading (METHODOLOGY-SPEC section 6). Labels are unusable only when a
    control line has no label or most of them are wrong.
    For independent uniform guesses among 12 answers (six kinds times two completion states), the probability of at least
    two correct answers in three is (3 x 11 + 1)/12³ = 34/1728. This is no general guarantee. A constant guess can match a repeated pair."""
    check = check if isinstance(check, dict) else {}
    if check.get('passed') is True:
        return 'less_certain' if drift else 'checked'
    of, labelled, agreed = (check.get(k) for k in ('control_messages', 'labelled', 'agreed'))
    if not all(map(_count, (of, labelled, agreed))) or not of or labelled != of or 2 * agreed < of:
        return 'unusable'
    return 'less_certain'


def local_readings(state, labels):
    """The blocks of the local page and the chat, from the same evidence as the upload's blocks (or local OpenCode-inclusive
    evidence when present). Never in the upload: they keep counts from usable labels that missed the check, local OpenCode
    sessions while OPENCODE_UPLOAD is False, and messages with no task link."""
    key = 'local_activity_review' if state.get('local_activity_review') is not None else 'activity_review'
    saved = state.get(key)
    if saved is None:
        return None
    page = {}
    detail = attach(page, state, labels, key=key, allow_local=(key == 'local_activity_review'))
    if 'agent_activity_v2' not in page:
        return None
    return {**page, 'business_detail_v1': detail,
            'rework_messages': rework_messages(saved['groups'], labels)}


def rework_messages(groups, labels):
    """Messages of the person that send work back or take it over, and how many of them have no opened task in their chat (a fix
    made in a later chat). With such a message a share of tasks would count its task as one that went well."""
    units = [(root, [_Unit(**unit) for unit in chat]) for root, chat in groups]
    keys = Counter(unit.key for _, chat in units for unit in chat if unit.key is not None)
    messages = unlinked = 0
    for root, chat in units:
        opened = False
        for unit in chat:
            label = _review(unit, labels, keys)
            if label is None:
                opened = False
            elif root is not None and not unit.terminal and not unit.relay and label['author'] == 'person':
                opened |= label['kind'] == 'new_task'
                if label['kind'] in ('sent_back', 'took_over'):
                    messages += 1
                    unlinked += not opened
    return {'messages': messages, 'unlinked': unlinked}


def attach(pkg, state, labels, *, key='activity_review', allow_local=False):
    """Only validated, sampled batch handles from this run can supply human or job evidence."""
    saved = state.get(key)
    if saved is None:
        return
    try:
        groups = tuple((tuple(root) if root is not None else None, tuple(_Unit(**unit) for unit in units))
                       for root, units in saved['groups'])
        if any(root is not None and (len(root) != 2 or root[0] not in saved['readers'] or
                                     not isinstance(root[1], str) or not root[1]) for root, _ in groups):
            return
        if any(unit.anchor is not None and not _count(unit.anchor) for _, units in groups for unit in units):
            return
        snapshot = _Snapshot(**{**saved, 'groups': groups})
        reviewed = {item['id']: labels[item['id']] for item in state['items'] if item['id'] in labels}
        block, all_tasks, detail = _project(snapshot, reviewed, allow_local=allow_local)
    except (KeyError, TypeError, ValueError, AttributeError, IndexError):
        return  # a damaged optional snapshot supplies no reading
    if block is not None:
        pkg['agent_activity_v2'] = block
        if block['jobs'] is not None:
            pkg['all_tasks_v1'] = all_tasks
            return detail  # The caller applies quality gates before building the private preview.
        else:
            pkg.pop('all_tasks_v1', None)


def _review(unit, labels, multiplicity):
    if not unit.key or multiplicity[unit.key] != 1:
        return None
    label = labels.get(unit.key)
    if not d.valid_label(label) or label['id'] != unit.key:
        return None
    if (label['claims_done'] and not unit.has_reply) or (unit.terminal and label['kind'] != 'other'):
        return None
    if 'prev_domain' in label and label['prev_domain'] not in ('business', 'engineering', 'mixed'):
        return None
    return label


def _jobs(snapshot, labels):
    counts = BusinessJobs()
    confirmed = set()
    all_tasks = BusinessJobs()
    keys = Counter(unit.key for _, units in snapshot.groups for unit in units if unit.key is not None)
    eligible, labelled = sum(keys.values()) + snapshot.omitted, 0
    gap = snapshot.job_gap or bool(snapshot.omitted)
    for root, units in snapshot.groups:
        anchor = None
        group, calls, claims, accepted = [], [], 0, False

        def close():
            # An unresolved domain can fall back only for reviewed, eligible work.
            # No fallback for an orphan reply with no reviewed work evidence.
            evidence = task_kind(calls)
            domain = ('mixed' if evidence == 'unknown' and any(label.get('domain') == 'mixed' for label in group)
                      else classify_domain(group, evidence=evidence))
            if domain == 'business' or (domain is None and root is not None and anchor is not None):
                counts.observe(root, anchor, claims, accepted)
                if domain == "business" and root is not None and anchor is not None:
                    confirmed.add((root, anchor))
            # Use the same reviewed group and canonical anchor across every task domain.
            if group:
                all_tasks.observe(root, anchor, claims)

        for unit in units:
            label = _review(unit, labels, keys)
            if label is None:
                close()
                anchor, group, calls, claims, accepted = None, [], [], 0, False
                gap = True
                continue
            labelled += 1
            calls.extend(unit.calls)
            person = not unit.terminal and not unit.relay and label['author'] == 'person'
            opens = person and label['kind'] == 'new_task'
            # The claim and actions describe the preceding reply, regardless of
            # who wrote the following input (or the synthetic terminal row).
            if label['claims_done']:
                if group:
                    claims += 1
                    if 'prev_domain' in label:
                        group.append({'domain': label['prev_domain']})
                else:
                    gap = True
                    all_tasks.observe(None, None, 1)
                    # A new opener's own domain cannot classify the orphan.
                    previous = {'domain': label['prev_domain']} if 'prev_domain' in label else None
                    context = [previous] if previous is not None else ([label] if unit.terminal or (person and not opens) else [])
                    if previous is not None and previous['domain'] == 'mixed':
                        context = []
                    if classify_domain(context, evidence=task_kind(unit.calls)) == 'business':
                        counts.observe(None, None, 1)
            if unit.terminal:
                if group and 'prev_domain' not in label:
                    # Terminal domain evidence is about the preceding reply.
                    group.append(label)
                break
            if not person:
                continue
            if opens:
                close()
                anchor, group, calls, claims, accepted = unit.anchor, [], [], 0, False
            if anchor is None or root is None:
                gap = True
            group.append(label)
            accepted |= label['kind'] == 'accept'
        close()
    if (eligible and not labelled) or (not eligible and snapshot.activity is None):
        return None, 'unavailable', None, None
    if not eligible and snapshot.activity is not None and snapshot.activity['agent_minutes']:
        # A child-only or structural reading cannot establish a complete absence of jobs.
        gap = True
    result = dict(counts.counts(), eligible_items=eligible, labelled_items=labelled,
                  jobs_sampled=labelled < eligible)
    coverage = 'partial' if gap or counts.unresolved else 'complete'
    detail = business_detail(counts, confirmed) if coverage == 'complete' else None
    return result, coverage, _all_tasks_value(all_tasks, coverage), detail


def business_detail(counts, confirmed):
    """Intersect deduplicated scoped job keys locally before discarding them."""
    return dict(accepted_claimed=len(counts.accepted & counts.claimed),
                uncertain=len(counts.checked - confirmed),
                uncertain_claimed=len(counts.claimed - confirmed))


def valid_business_detail(detail, parent, *, allow_local=False):
    if not valid(parent, allow_local=allow_local) or parent['jobs_coverage'] != 'complete':
        return False
    if type(detail) is not dict or detail.keys() != {'accepted_claimed', 'uncertain', 'uncertain_claimed'}:
        return False
    if not all(_count(value) for value in detail.values()):
        return False
    jobs = parent['jobs']
    total, claimed = jobs['checked_business_jobs'], jobs['unique_business_jobs_claimed']
    def possible(group, overlap):
        return max(0, group + claimed - total) <= overlap <= min(group, claimed)
    return (possible(jobs['accepted_business_jobs'], detail['accepted_claimed'])
            and possible(detail['uncertain'], detail['uncertain_claimed']))


def valid_all_tasks(tasks, parent):
    """Validate the closed aggregate after validating its activity parent."""
    fields = ('checked_tasks', 'claimed_tasks', 'claim_messages', 'unresolved_claims')
    if not parent or parent['jobs'] is None or type(tasks) is not dict or tasks.keys() != {*fields, 'coverage'}:
        return False
    if not all(_count(tasks[k]) for k in fields) or tasks['coverage'] not in ('complete', 'partial'):
        return False
    if tasks['coverage'] == 'complete' and (tasks['unresolved_claims'] or parent['jobs_coverage'] != 'complete'):
        return False
    resolved = tasks['claim_messages'] - tasks['unresolved_claims']
    claimed = tasks['claimed_tasks']
    return claimed <= min(tasks['checked_tasks'], resolved) and bool(claimed) == (resolved > 0)


def _all_tasks_value(counts, parent_coverage):
    """Closed owner-only sibling; every count comes from validated ephemeral evidence."""
    checked, claimed = len(counts.checked), len(counts.claimed)
    messages, unresolved = counts.claims, counts.unresolved
    if not all(_count(n) for n in (checked, claimed, messages, unresolved)):
        return None
    resolved = messages - unresolved
    if claimed > min(checked, resolved) or bool(claimed) != (resolved > 0):
        return None
    coverage = 'complete' if parent_coverage == 'complete' and not unresolved else 'partial'
    return dict(checked_tasks=checked, claimed_tasks=claimed, claim_messages=messages,
                unresolved_claims=unresolved, coverage=coverage)


def project(snapshot, labels, *, allow_local=False):
    """Preserve the existing agent_activity_v2 projection for callers."""
    block, _, _ = _project(snapshot, labels, allow_local=allow_local)
    return block


def _project(snapshot, labels, *, allow_local=False):
    """Build both optional values after batch validation. No persistence or transport."""
    if snapshot is None:
        return None, None, None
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
    jobs, jc, all_tasks, detail = _jobs(snapshot, labels or {})
    reader_map = {**READERS, 'opencode': 'opencode'} if allow_local else READERS
    readers = [reader_map[p] for p in snapshot.readers]
    scope_rev = SCOPE_LOCAL if 'opencode' in readers else (SCOPE_V2 if 'antigravity' in readers else SCOPE)
    block = dict(method_rev=METHOD, scope_rev=scope_rev, readers=readers,
                 window_days=14, activity=a, activity_coverage=ac, chat_coverage=cc, jobs=jobs, jobs_coverage=jc)
    return (block, all_tasks, detail) if valid(block, minute_limit=snapshot.minute_limit, allow_local=allow_local) else (None, None, None)
