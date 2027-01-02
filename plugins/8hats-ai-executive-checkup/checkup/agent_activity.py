"""Private observations for one scan. Never add worker events to chat/label or upload streams."""
from collections import Counter, defaultdict
from hashlib import sha256
import json
from pathlib import Path
import re

from measurement_window import event_timestamp


_AG_SUBAGENT_MARKER = 'Created the following subagent:'
_AG_SUBAGENT_CONV_RE = re.compile(r'"conversationId"\s*:\s*"([A-Za-z0-9_-]{1,128})"')


_TRAILING_META_RE = re.compile(
    r'(?:<(ADDITIONAL_METADATA|USER_SETTINGS_CHANGE)>.*?</\1>\s*)+',
    re.DOTALL,
)


def _strip_user_request(text):
    if not isinstance(text, str):
        return ''
    s = text.strip()
    if s.startswith('<USER_REQUEST>'):
        end_req = s.rfind('</USER_REQUEST>')
        if end_req != -1:
            tail = s[end_req + len('</USER_REQUEST>'):].strip()
            if not tail or _TRAILING_META_RE.fullmatch(tail):
                return s[len('<USER_REQUEST>'):end_req].strip()
    return text


def _valid_antigravity_subagent_payload(obj):
    if not isinstance(obj, dict):
        return None
    cid = identifier(obj.get('conversationId'))
    log_uri = obj.get('logAbsoluteUri')
    workspaces = obj.get('workspaceUris')
    if (not cid or not isinstance(log_uri, str) or not log_uri.endswith('transcript.jsonl')
            or not isinstance(workspaces, list)):
        return None
    return cid


def _extract_antigravity_subagent_id(content, *, explicit_tool=False):
    """Extract child conversationId strictly from an Antigravity invoke_subagent response."""
    if isinstance(content, dict):
        return identifier(content.get('conversationId')) if explicit_tool else None
    if not isinstance(content, str) or 'conversationId' not in content:
        return None
    dec = json.JSONDecoder()
    if _AG_SUBAGENT_MARKER in content:
        pos = content.find(_AG_SUBAGENT_MARKER)
        header = content[:pos]
        if not explicit_tool and ('Created At:' not in header or 'Completed At:' not in header):
            return None
        after = content[pos + len(_AG_SUBAGENT_MARKER):].lstrip()
        if after.startswith('{'):
            try:
                obj, _ = dec.raw_decode(after)
                return _valid_antigravity_subagent_payload(obj)
            except ValueError:
                return None
        return None
    if explicit_tool:
        stripped = content.lstrip()
        if stripped.startswith('{'):
            try:
                obj, _ = dec.raw_decode(stripped)
                if isinstance(obj, dict):
                    return identifier(obj.get('conversationId'))
            except ValueError:
                pass
    return None


def identifier(value):
    return value if isinstance(value, str) and value else None


def child_id(value):
    prefix, sep, suffix = value.partition('-')
    return suffix if prefix == 'agent' and sep else value


def child_artifact(name):
    stem = name.removesuffix('.jsonl')
    return child_id(stem) != stem and bool(re.fullmatch(r'[\w-]+', child_id(stem)))


def worker_prompt(text):
    """Text resemblance is an uncertainty hint only, never proof of a Checkup run."""
    if not isinstance(text, str):
        return False
    text = text.replace('\\', '/')
    generated = text.lstrip().startswith('# Task for ') and 'labels/LABELLER.txt' in text
    if not generated and not text.lstrip().startswith('Read '):
        return False
    return 'CLASSIFY.md' in text and bool(re.search(r'\bunits/(?:batch-\d+|calibration-[12])\.jsonl\b', text))


class Native:
    """Ephemeral per-file evidence. Store minutes, never another copy of message text."""
    def __init__(self, provider, path):
        self.provider = provider
        self.path = Path(path)
        self.session = self.parent = self.child = None
        self.sdk = None
        self.worker = self.partial = self.automated = self.human = False
        self.ignored = set()
        self.labelling = False
        self.has_regular_input = False
        self.ids = {}
        self.masked = set()
        self.digest = sha256()
        self.sidechains = defaultdict(set)
        self.workers = set()
        self.labelling_children = set()
        self.regular_children = set()
        self.masked_children = set()
        self.antigravity_parent_links = set()
        self._pending_subagent_calls = 0
        if provider == 'claude' and self.path.parent.name == 'subagents':
            self.child = child_id(self.path.stem)
            self.parent = self.path.parent.parent.name
        elif (provider == 'antigravity' and len(self.path.parents) >= 3
              and self.path.parent.name == 'logs' and self.path.parents[1].name == '.system_generated'):
            self.session = identifier(self.path.parents[2].name)

    def input(self, text):
        if not text:
            return
        # A pasted assignment, ordinary development task or historical Checkup worker can look
        # identical. No native producer currently persists a trusted Checkup run/event marker.
        # Keep all such events and surface uncertain coverage instead of deleting ordinary work.
        self.partial |= worker_prompt(text)

    def claude(self, row, stamp, inside, text_of):
        self.session = self.session or identifier(row.get('sessionId'))
        if row.get('entrypoint'):
            self.sdk = row['entrypoint'] in ('sdk-ts', 'sdk-py', 'sdk-cli')
        side = self.child or row.get('isSidechain')
        agent = identifier(row.get('agentId')) or self.child
        if self.child and agent:
            self.child = child_id(agent)
        message = row['message']
        if row['type'] == 'user':
            text = text_of(message.get('content'))
            if side and agent and text:
                self.partial |= worker_prompt(text)
            elif not side and not row.get('isMeta'):
                self.input(text)
        elif side and inside:
            blocks = message.get('content') or []
            if text_of(blocks) or any(isinstance(b, dict) and b.get('type') == 'tool_use' for b in blocks):
                if agent:
                    self.sidechains[child_id(agent)].add((stamp.timestamp(), identifier(row.get('uuid'))))
                else:
                    self.partial = True  # cannot distinguish multiple unnamed sidechains

    def codex(self, meta):
        self.session = identifier(meta.get('id')) or self.session
        source = meta.get('source')
        sub = source.get('subagent') if isinstance(source, dict) else None
        spawn = sub.get('thread_spawn') if isinstance(sub, dict) else None
        self.parent = (identifier(meta.get('parent_thread_id')) or
                       (identifier(spawn.get('parent_thread_id')) if isinstance(spawn, dict) else None) or self.parent)
        if source == 'sdk' or meta.get('originator') in ('codex_sdk', 'sdk'):
            self.sdk = True
        elif source in ('cli', 'vscode', 'exec'):
            self.sdk = False
        self.automated |= (source == 'exec' or meta.get('originator') in ('exec', 'codex_exec')
                           or meta.get('thread_source') not in (None, '', 'user', 'subagent'))

    def antigravity(self, record, stamp, inside, text_of):
        self.parent = (identifier(record.get('parent_conversation_id'))
                       or identifier(record.get('parentConversationId'))
                       or self.parent)
        src = record.get('source')
        if isinstance(src, str):
            if src in ('sdk-cli', 'sdk-ts', 'sdk-py', 'sdk'):
                self.sdk = True
            elif src in ('cli', 'ide') and self.sdk is None:
                self.sdk = False
        typ = record.get('type')
        if typ == 'USER_INPUT':
            raw_txt = text_of(record.get('content')) or ''
            if '<paseo-message' in raw_txt or '<USER_REQUEST>' in raw_txt:
                self.sdk = True
            elif self.sdk is None:
                self.sdk = False
            unwrapped = _strip_user_request(raw_txt)
            automated = ('<paseo-message' in raw_txt or raw_txt.lstrip().startswith('<SYSTEM_MESSAGE>')
                         or '<paseo-message' in unwrapped or unwrapped.lstrip().startswith('<SYSTEM_MESSAGE>'))
            if worker_prompt(unwrapped):
                self.input(unwrapped)
            elif not automated:
                self.input(unwrapped)
        elif typ == 'SYSTEM_MESSAGE':
            raw_txt = text_of(record.get('content')) or ''
            if worker_prompt(raw_txt):
                self.input(raw_txt)
        elif typ == 'PLANNER_RESPONSE':
            tool_calls = record.get('tool_calls')
            if isinstance(tool_calls, list):
                self._pending_subagent_calls = sum(
                    1 for tc in tool_calls
                    if isinstance(tc, dict) and tc.get('name') == 'invoke_subagent'
                )
            else:
                self._pending_subagent_calls = 0

        elif typ == 'GENERIC':
            tool_names = [v for v in (record.get('tool_name'), record.get('name')) if isinstance(v, str) and v]
            if any(v != 'invoke_subagent' for v in tool_names):
                return
            explicit_tool = bool(tool_names)
            if self._pending_subagent_calls > 0 or explicit_tool:
                cid = _extract_antigravity_subagent_id(record.get('content'), explicit_tool=explicit_tool)
                if cid and cid != self.session:
                    self.antigravity_parent_links.add(cid)
                    if self._pending_subagent_calls > 0:
                        self._pending_subagent_calls -= 1


class BusinessJobs:
    """Count explicit top-level job links. A subtask is never promoted to a root claim."""
    def __init__(self):
        self.checked = set()
        self.claimed = set()
        self.accepted = set()
        self.unresolved = self.claims = 0
        self.human_inputs = 0
        self.unknown_inputs = 0

    def observe(self, root, anchor, claims, accepted=False):
        self.claims += claims
        if root is None or anchor is None:
            self.unresolved += claims
            return
        key = (root, anchor)
        self.checked.add(key)
        if claims:
            self.claimed.add(key)
        if accepted:
            self.accepted.add(key)

    def group(self, root, group, proofs, domain, accepted):
        # Each label describes the reply BEFORE the labelled input. The next opener or terminal item
        # carries the previous group's last claim. A sampled prefix/continuation has no proved anchor.
        if domain not in ('business', None):
            return
        pos, _, opener = group[0]
        anchor = pos if opener.get('kind') == 'new_task' and opener.get('author') == 'person' else None
        self.observe(root, anchor, sum(lab.get('claims_done') is True for lab in proofs), accepted)

    def result(self, state):
        sampling = state.get('label_sampling') or {}
        return dict(self.counts(), human_inputs=self.human_inputs, unknown_inputs=self.unknown_inputs,
                    jobs_sampled=sampling.get('method') not in (None, 'all'),
                    eligible_items=sampling.get('eligible_n'), labelled_items=sampling.get('labelled_n'))

    def counts(self):
        return dict(unique_business_jobs_claimed=len(self.claimed), unresolved_business_claims=self.unresolved,
                    business_claim_messages=self.claims, checked_business_jobs=len(self.checked),
                    accepted_business_jobs=len(self.accepted))


class Activity:
    """One ephemeral graph per read. A root and a named Claude sidechain may share a sessionId."""
    def __init__(self, agents, *, aliases=None, bounds=None):
        self.aliases = aliases or {}
        self.bounds = bounds
        self.masked = set()
        self.agents = agents
        self.launch = defaultdict(list)
        self.minutes = defaultdict(set)
        self.fallback_minutes = defaultdict(set)
        self.kind = {}
        self.native_kinds = defaultdict(set)
        self.native_partial = set()
        self.fallback_kinds = defaultdict(set)
        self.parents = {}
        self.parent_candidates = defaultdict(set)
        self.chats = set()
        self.automated = set()
        self.transport = {}
        self.transport_evidence = defaultdict(set)
        self.ambiguous = set()
        self.excluded = set()
        self.partial = False
        self.identities = {}
        self.event_minutes = defaultdict(set)
        self.conflict_categories = {name: set() for name in ('event', 'stream', 'parent', 'overlap')}
        self.conflicts = 0
        self.fallback = set()
        for aid, agent in agents.items():
            self.launch[self.canonical(self.root(aid))].append(agent)

    def root(self, aid):
        a = self.agents[aid]
        return (a['family'], a['session_id'] or ('paseo', aid))

    def conflict(self, category, key):
        self.conflict_categories[category].add(key)
        self.partial = True

    def canonical(self, key):
        seen = {}
        while key in self.aliases:
            if self.aliases[key] == key:
                return key
            if key in seen:
                cycle = frozenset(item for item, order in seen.items() if order >= seen[key])
                self.conflict('stream', cycle)
                self.ambiguous.update(cycle)
                return min(cycle, key=repr)
            seen[key] = len(seen)
            key = self.aliases[key]
        return key

    def set_parent(self, key, parent):
        candidates = self.parent_candidates[key]
        candidates.add(parent)
        self.parents[key] = min(candidates, key=repr)
        if len(candidates) > 1 or key == parent:
            self.ambiguous.add(key)
            self.conflict('parent', key)

    def register(self, key, minutes, kind, chat=False, parent=None, fallback=False, sdk=None, automated=False):
        key = self.canonical(key)
        records = self.launch.get(key, ())
        # Every record for a canonical stream contributes evidence; no row wins by position.
        flags = {(bool(a.get('scheduled')), bool(a.get('automated')), bool(a.get('internal'))) for a in records}
        if len(flags) > 1:
            self.ambiguous.add(key)
            self.conflict('stream', key)
        scheduled = any(f[0] for f in flags)
        if flags and all(f[2] for f in flags):
            self.excluded.add(key)
        linked = False
        for agent in records:
            aid = agent.get('parent')
            if aid:
                linked = True
                if aid in self.agents:
                    self.set_parent(key, self.canonical(self.root(aid)))
                else:
                    # An unresolvable parent remains an explicit orphan, not a fabricated root.
                    self.set_parent(key, (agent['family'], ('paseo', aid)))
        if parent:
            self.set_parent(key, self.canonical(parent))
        if automated or scheduled or any(f[1] for f in flags):
            self.automated.add(key)
        if scheduled:
            kind = 'scheduled'
        elif linked or key in self.parents:
            kind = 'child'
        elif records and not chat:
            kind = 'sdk'
        if chat and kind != 'child':
            self.chats.add(key)
        if sdk is not None:
            self.transport_evidence[key].add(sdk)
        evidence = self.transport_evidence[key]
        if len(evidence) > 1:
            self.conflict('stream', key)
        self.transport[key] = next(iter(evidence)) if len(evidence) == 1 else None
        priority = ('unknown', 'interactive', 'sdk', 'automation', 'child', 'scheduled')
        if fallback:
            self.fallback_kinds[key].add(kind)
            self.fallback_minutes[key].update(minutes)
        else:
            self.native_kinds[key].add(kind)
            self.minutes[key].update(minutes)
        # Structural ancestry outranks source-specific display labels. Otherwise keep the native kind
        # even when it was discovered after the fallback; compatible duplicate records merge.
        kinds = self.native_kinds[key] or self.fallback_kinds[key]
        if key in self.parents:
            kinds = kinds | {'child'}
        self.kind[key] = max(kinds, key=priority.index)

    def link_child(self, child_key, parent_key):
        """Link a spawned child stream to its parent regardless of file discovery order."""
        child_key, parent_key = self.canonical(child_key), self.canonical(parent_key)
        self.set_parent(child_key, parent_key)
        self.chats.discard(child_key)
        if child_key in self.kind and self.kind[child_key] != 'scheduled':
            self.kind[child_key] = 'child'

    def record(self, key, event, second, kind='ai', *, job=None, business=False, checkup=False):
        """Canonical event identity is scoped to the stream. A marked copy suppresses every alias."""
        key = self.canonical(key)
        if checkup:
            if event is not None:
                self.masked.add((key, event))
            return
        if self.bounds and not self.bounds[0] <= second < self.bounds[1]:
            return
        if event is None:
            if kind not in ('ai', 'tool_attempt'):
                return
            # No event ID does not justify bypassing copy reconciliation. Only minute activity is evidenced.
            event = ('anonymous', second, kind)
        identity = (key, event)
        value = (second, kind, job, business)
        if kind in ('ai', 'tool_attempt', 'job_claim', 'subtask_claim'):
            self.event_minutes[identity].add(int(second // 60))
        if self.identities.setdefault(identity, value) != value:
            self.identities[identity] = None

    def native(self, file, interactive, events, chat):
        prov = file.provider
        self.partial |= file.partial
        # Identical session-less copies share a provider-partitioned content identity. A filename is not proof.
        digest = file.digest.digest()
        sid = file.session or (('path', str(file.path.absolute())) if digest == sha256().digest() else ('content', digest))
        key = (prov, sid)
        if file.child:
            # Claude uses the root sessionId even for grandchildren. A deeper path can name their direct parent.
            ancestor = file.path.parent.parent
            while ancestor.parent.name == 'subagents':
                ancestor = ancestor.parent.parent
            key = (prov, file.session or ancestor.name)
            parent = (*key, child_id(file.parent)) if ancestor != file.path.parent.parent else key
        else:
            parent = key
        for child in file.workers:
            self.excluded.add((*key, child))
        for child, event in file.masked_children:
            self.record((*key, child), event, None, checkup=True)
        for child, observations in file.sidechains.items():
            if file.partial:
                self.native_partial.add(self.canonical((*key, child)))
            self.register((*key, child), (), 'child', parent=parent, sdk=file.sdk)
            for second, event in observations:
                self.record((*key, child), event, second)
        if file.child:
            return
        if file.worker:
            self.excluded.add(key)
        if interactive == 'sub':
            kind = 'child'
        elif file.automated:
            kind = 'automation'
        elif interactive == 'sdk' or file.sdk:
            kind = 'sdk'
        elif interactive:
            kind = 'interactive'
        elif key in self.launch:
            kind = 'sdk'
        elif prov == 'codex':
            # Valid native actions still occupy agent-minutes when a new client
            # reports a launch type we cannot yet classify.
            kind = 'unknown'
        else:
            return
        if file.partial:
            self.native_partial.add(self.canonical(key))
        self.register(key, (), kind, chat, (prov, file.parent) if file.parent else None,
                      sdk=file.sdk, automated=file.automated)
        for child_sid in file.antigravity_parent_links:
            self.link_child((prov, child_sid), key)
        for i, (t, role, _, _) in enumerate(events):
            if role == 'agent' and i not in file.ignored:
                self.record(key, file.ids.get(i), t.timestamp())
        for event in file.masked:
            self.record(key, event, None, checkup=True)

    def children(self, home, wanted, contains, scope=None):
        """A native root does not imply its children are available natively."""
        import paseo_timeline as pt
        if not wanted and not scope:
            return
        try:
            seen = (lambda aid: scope.timeline(self.agents, aid)) if scope else None
            for aid, sub, stamps, partial, worker in pt.children(home, {aid for aid, _ in wanted}, seen):
                root = self.root(aid)
                key = (*root, child_id(sub))
                # Codex scopes can name a separate native thread.
                if root[0] == 'codex' and (root[0], sub) in self.kind:
                    key = (root[0], sub)
                if worker:
                    self.excluded.add(key)
                self.partial |= partial
                minutes = set()
                for value in stamps:
                    stamp = event_timestamp(value)
                    if stamp is None:
                        self.partial = True
                    elif contains(stamp):
                        minutes.add(int(stamp.timestamp() // 60))
                self.register(key, minutes, 'child', parent=root, fallback=True)
        except OSError:
            self.partial = True

    def lineage(self, key):
        seen = {}
        while key in self.parents:
            if key in self.ambiguous:
                return None, 'unknown'
            if key in seen:
                cycle = frozenset(item for item, order in seen.items() if order >= seen[key])
                self.conflict('parent', cycle)
                return None, 'unknown'
            seen[key] = len(seen)
            key = self.parents[key]
        if key in self.ambiguous:
            return None, 'unknown'
        if key in self.chats and key in self.automated:
            self.conflict('stream', key)
            return None, 'unknown'
        if key in self.chats:
            return key, 'human'
        if key in self.automated:
            return key, 'automation'
        if seen:
            self.partial = True
        return None, 'unknown'

    def summary(self, *, classified=False):
        # Exclude descendants regardless of file order. Avoid traversing cycles in damaged parent metadata.
        descendants = defaultdict(list)
        for key, parent in self.parents.items():
            if key not in self.ambiguous:
                descendants[parent].append(key)
        pending = list(self.excluded)
        while pending:
            for key in descendants[pending.pop()]:
                if key not in self.excluded:
                    self.excluded.add(key)
                    pending.append(key)
        jobs = BusinessJobs()
        humans = 0
        occupied_native = defaultdict(set)
        measured = defaultdict(set, {key: set(minutes) for key, minutes in self.minutes.items()})
        fallback_keys = set()
        for (key, event), row in self.identities.items():
            if key in self.excluded:
                continue
            occupied_native[key].update(self.event_minutes.get((key, event), ()))
            if row is None:
                if (key, event) not in self.masked:
                    self.conflict('event', (key, event))
                continue
            second, kind, anchor, business = row
            if (key, event) in self.masked:
                continue
            if kind == 'human':
                humans += 1
            if kind in ('ai', 'tool_attempt', 'job_claim', 'subtask_claim'):
                measured[key].add(int(second // 60))
            if kind == 'job_claim' and business:
                root, _ = self.lineage(key)
                jobs.observe(root, anchor, 1)
        # A fallback observation in a native minute is a safe duplicate at this resolution.
        # Without cross-source event IDs, an adjacent minute can be the same event stamped
        # on the other side of a UTC-minute boundary. Likewise an interior gap in an otherwise
        # complete native interval has no proof of missing history. Keep native observations,
        # mark these overlaps uncertain, and admit only separate or evidenced missing intervals.
        for key, minutes in self.fallback_minutes.items():
            if key in self.excluded:
                continue
            covered = measured[key] | occupied_native[key]
            missing = minutes - covered
            uncertain = minutes & (occupied_native[key] - measured[key])
            if covered:
                first, last = min(covered), max(covered)
                uncertain.update(m for m in missing
                                 if m - 1 in covered or m + 1 in covered
                                 or (key not in self.native_partial and first < m < last))
            if uncertain:
                self.conflict('overlap', key)
            missing.difference_update(uncertain)
            if missing:
                measured[key].update(missing)
                fallback_keys.add(key)
        active, chats, origin, transport = Counter(), Counter(), Counter(), Counter()
        by_chat = defaultdict(set)
        totals = dict.fromkeys(('interactive', 'sdk', 'scheduled', 'child', 'automation'), 0)
        agents = linked = fallback = 0
        for key, minutes in measured.items():
            if not minutes or key in self.excluded:
                continue
            agents += 1
            active.update(minutes)
            kind = self.kind.get(key, 'unknown')
            totals[kind] = totals.get(kind, 0) + len(minutes)
            linked += key in self.parents
            fallback += key in fallback_keys
            root, source = self.lineage(key)
            origin[source] += len(minutes)
            transport[self.transport.get(key)] += len(minutes)
            if source == 'human':
                by_chat[root].update(minutes)
        for minutes in by_chat.values():
            chats.update(minutes)
        self.fallback = fallback_keys
        self.conflicts = sum(len(conflicts) for conflicts in self.conflict_categories.values())
        return dict(agent_minutes=sum(active.values()), occupied_minutes=len(active), occupied=len(active),
                    peak_user_chats=max(chats.values(), default=0), reference_comparison_enabled=False,
                    human_inputs=humans if classified else None, **(jobs.counts() if classified else {}),
                    peak_agents=max(active.values(), default=0), peak_chats=max(chats.values(), default=0),
                    active_agents=agents, minutes_by_kind=totals, linked_agents=linked,
                    timeline_agents=fallback, partial=self.partial, chat_minutes=sum(chats.values()),
                    activity_available=bool(active), chat_attribution_incomplete=bool(origin['unknown']),
                    concurrency_minutes=dict(Counter(active.values())), identity_conflicts=self.conflicts,
                    sdk_minutes=transport[True], sdk_unknown_minutes=transport[None],
                    automation_origin_minutes=origin['automation'], human_origin_minutes=origin['human'],
                    origin_unknown_minutes=origin['unknown'])


def upload_history(sessions, selected, items, starts, sampling, day_of):
    """Project the approved scan and its actual sample before any upload counters are built."""
    kept = [i for i, s in enumerate(sessions) if s['provider'] != 'opencode']
    index = {i: n for n, i in enumerate(kept)}
    if not index:
        return None
    rows = [sessions[i] for i in index]

    def project_items(values):
        return [dict(item, session=index[item['session']]) for item in values if item['session'] in index]

    chosen, eligible = project_items(selected), project_items(items)

    def days(values):
        return Counter(day_of(item, rows) for item in values)

    counts, labelled = days(eligible), days(chosen)
    dates = [dict(date=k, eligible=n, labelled=labelled[k]) for k, n in sorted(counts.items())]
    sample = dict(method='all', eligible_n=len(eligible), labelled_n=len(chosen),
                  cap=sampling['cap'], days=dates, clusters=[])
    offsets = None
    if len(chosen) < len(eligible):
        offsets = [starts[i] for i in index]
        clusters = project_items(sampling['clusters'])
        for day in dates:
            group = [c for c in clusters if c['date'] == day['date']]
            day.update(units=len(group), drawn=sum(c['selected'] for c in group))
            for c in group:
                c['pi'] = round(day['drawn'] / len(group), 6)
        sample.update(method=sampling['method'], overshoot=max(0, len(chosen) - sampling['cap']), clusters=clusters)
    return rows, chosen, eligible, offsets, sample
