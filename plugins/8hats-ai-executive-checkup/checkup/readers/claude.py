"""Claude Code history reader adapter (CR-05)."""
from pathlib import Path

import agent_activity
from measurement_window import event_timestamp
from readers._common import (
    INTERACTIVE_CLAUDE,
    SDK_CLAUDE,
    NormalizedSessionStream,
    _ReadHealth,
    _check_usage,
    _open_nofollow,
    _records,
    _window_contains,
    claude_person_mark,
    count_unreadable_line,
    default_native_ids,
    paseo_author,
    paseo_resolve,
    person_text,
    text_of,
    ts,
    walk_jsonl_trees,
)

HARNESS_ID = 'claude'
_TOKEN_FIELDS = ('input_tokens', 'output_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens')
_EXPLICIT_INTERACTIVE_CLAUDE = INTERACTIVE_CLAUDE - {None}
REMOTE_CONTINUATION_CLAUDE = frozenset({'remote', 'web', 'claude-web', 'cloud'})


def _record_key(d, t):
    """Stable cross-file identity for a replayed non-sidechain Claude record, or None when ineligible."""
    uid = d.get('uuid')
    if not isinstance(uid, str) or not uid.strip():
        return None
    typ = d.get('type')
    if typ not in ('user', 'assistant') or t is None:
        return None
    m = d.get('message') or {}
    mid = m.get('id') if typ == 'assistant' and isinstance(m.get('id'), str) and m.get('id') else None
    return (uid, typ, round(t.timestamp(), 6), mid)


def _tool_pair(block):
    """Hashable (name, id) identity pair for a Claude tool_use content block."""
    name = block.get('name')
    tid = block.get('id')
    return (
        name if isinstance(name, (str, int, float, bool)) or name is None else repr(name),
        tid if isinstance(tid, (str, int, float, bool)) or tid is None else repr(tid),
    )


def _usage_target(merged, w_other, c_other):
    """Cumulative per-field tokens this file should credit up to its local watermark `merged`."""
    return {
        k: min(merged.get(k, 0), max(0, w_other.get(k, 0) - c_other.get(k, 0)))
        + max(0, merged.get(k, 0) - w_other.get(k, 0))
        for k in _TOKEN_FIELDS
    }


def discover(home, errors=None):
    """Discover Claude Code session JSONL files under pinned roots, refusing symlinks."""
    return walk_jsonl_trees(home, HARNESS_ID, errors)


def native_ids(path):
    """Extract candidate native session IDs from a Claude Code transcript path."""
    return default_native_ids(path, HARNESS_ID)


def read_file(path, lo, hi, setup_counter=None, health=None, *, au_log=None, event_window=None, **kwargs):
    """Read one Claude Code JSONL transcript into a NormalizedSessionStream."""
    health = health or au_log or _ReadHealth()
    get_stamp = event_timestamp if event_window else ts
    contains = event_window.contains if event_window else _window_contains(lo, hi, health)
    ev, origin, interactive_origin, typed_local_turn = [], None, None, False
    health.origin_ready = False
    seen_records = getattr(health, 'seen_claude_records', None)
    seen_msg_usage = getattr(health, 'seen_claude_msg_usage', None)
    claimed_records = set()
    claimed_msg_usage = {}
    event_ids = []
    event_meta = []
    health.claimed_claude_records = claimed_records
    health.claimed_claude_msg_usage = claimed_msg_usage
    health.claude_event_ids = event_ids
    health.claude_event_meta = event_meta
    health.deduped_records = 0
    health.deduped_persons = 0
    health.deduped_owners = set()
    health.au_log = au_log
    seen_responses = set()
    usage_by_id = {}
    overrides = health.token_overrides = {}
    activity = getattr(health, 'activity', None)
    if activity is None and Path(path).parent.name == 'subagents':
        activity = agent_activity.Native('claude', path)
    with _open_nofollow(path) as fh:
        for raw, d in _records(fh, health, lo, hi, event_window):
            t = get_stamp(d.get('timestamp'))
            if (not isinstance(d.get('type'), str) or isinstance(d.get('sessionId'), (list, dict))
                    or isinstance(d.get('entrypoint'), (list, dict)) or isinstance(d.get('uuid'), (list, dict))):
                count_unreadable_line(health, raw, lo, hi, t, event_window=event_window)
                continue
            if d.get('type') in ('user', 'assistant'):
                message = d.get('message')
                if (t is None or not isinstance(message, dict)
                        or not isinstance(message.get('content') or [], (str, list))
                        or isinstance(message.get('id'), (dict, list))):
                    count_unreadable_line(health, raw, lo, hi, t, event_window=event_window)
                    continue
                _check_usage(message, 'usage', health)
                if activity:
                    activity.claude(d, t, contains(t), text_of)
                    if (d['type'] == 'user' and not d.get('isMeta') and not d.get('isSidechain')
                            and not activity.child and not activity.labelling and t < lo
                            and person_text(text_of(message.get('content')))):
                        sender = paseo_resolve(paseo_author(d), claude_person_mark(d))
                        activity.human |= sender == 'person' or sender is None and claude_person_mark(d)
            if activity and (activity.child or activity.labelling):
                if activity.labelling and d.get('type') == 'assistant' and isinstance(d.get('uuid'), str):
                    activity.masked.add(d['uuid'])
                continue
            if event_window and not d.get('isSidechain') and d.get('type') in ('user', 'assistant'):
                event_window.observe(t)
            ep = d.get('entrypoint')
            if isinstance(ep, str) and ep:
                if origin is None:
                    origin = ep
                if not d.get('isSidechain') and interactive_origin is None and ep in _EXPLICIT_INTERACTIVE_CLAUDE:
                    interactive_origin = ep
            if origin:
                health.origin_ready = True
            if (not d.get('isSidechain') and d.get('type') == 'user' and not d.get('isMeta')
                    and d.get('promptSource') == 'typed'
                    and (not ep or (isinstance(ep, str) and ep.lower() in REMOTE_CONTINUATION_CLAUDE))):
                m_probe = d.get('message') or {}
                actor_probe = d.get('origin')
                if not (isinstance(actor_probe, dict) and actor_probe.get('kind') in ('peer', 'agent')
                        and not d.get('holdsPersonsWords')):
                    sender_probe = paseo_resolve(paseo_author(d), claude_person_mark(d))
                    if sender_probe != 'agent' and person_text(text_of(m_probe.get('content'))):
                        typed_local_turn = True
            if au_log is not None and t and (event_window.before_window(t) if event_window else t < lo) and not d.get('isSidechain'):
                au_log.trace.before_window |= d.get('type') in ('assistant', 'user')
            in_window = contains(t)
            rkey = _record_key(d, t) if (in_window and not d.get('isSidechain')) else None
            if rkey is not None and seen_records is not None and rkey in seen_records:
                health.deduped_records += 1
                if isinstance(seen_records, dict):
                    health.deduped_owners.add(seen_records[rkey])
                if setup_counter is not None and not setup_counter.root_id and isinstance(d.get('sessionId'), str) and d.get('sessionId'):
                    setup_counter.root_id = d['sessionId']
                if d.get('type') == 'user' and not d.get('isMeta'):
                    m_dup = d.get('message') or {}
                    actor_dup = d.get('origin')
                    if not (isinstance(actor_dup, dict) and actor_dup.get('kind') in ('peer', 'agent')
                            and not d.get('holdsPersonsWords')):
                        sender_dup = paseo_resolve(paseo_author(d), claude_person_mark(d))
                        if person_text(text_of(m_dup.get('content'))):
                            if activity and (sender_dup == 'person' or sender_dup is None and claude_person_mark(d)):
                                activity.human = True
                            if sender_dup != 'agent':
                                health.deduped_persons += 1
                continue
            feed_d = d
            tok = 0
            if in_window and not d.get('isSidechain') and d.get('type') == 'assistant':
                m = d.get('message') or {}
                u = m.get('usage') or {}
                mid = m.get('id')
                prior = seen_msg_usage.get(mid) if (rkey is not None and mid and seen_msg_usage) else None
                if mid and u:
                    first, merged = usage_by_id.setdefault(mid, (len(ev), {}))
                    if prior is not None:
                        w_other, c_other = prior
                        prev_target = _usage_target(merged, w_other, c_other)
                        for k in _TOKEN_FIELDS:
                            if u.get(k) is not None and u[k] > merged.get(k, 0):
                                merged[k] = u[k]
                        target = _usage_target(merged, w_other, c_other)
                        inc_delta = {k: target[k] - prev_target[k] for k in _TOKEN_FIELDS}
                        claimed_msg_usage[mid] = ({k: merged.get(k, 0) for k in _TOKEN_FIELDS}, target)
                        tok = sum(inc_delta.values())
                        if first != len(ev):
                            overrides[first] = sum(target.values())
                            overrides[len(ev)] = 0
                        if isinstance(m.get('usage'), dict):
                            feed_d = {**d, 'message': {**m, 'usage': {**u, **target}}}
                    else:
                        merged.update((k, u[k]) for k in _TOKEN_FIELDS if u.get(k) is not None)
                        if rkey is not None:
                            snap = {k: max(0, merged[k]) for k in _TOKEN_FIELDS if k in merged}
                            claimed_msg_usage[mid] = (snap, dict(snap))
                        tok = sum(u.get(k) or 0 for k in _TOKEN_FIELDS)
                        # Charge the first usage row in file order. Keep the original event for
                        # transcript matching and the audit's historical task selection.
                        if first != len(ev):
                            overrides[first] = sum(merged.values())
                            overrides[len(ev)] = 0
                else:
                    tok = sum(u.get(k) or 0 for k in _TOKEN_FIELDS)
            if setup_counter is not None:
                setup_counter.feed(feed_d, t, in_window)
            if not in_window or d.get('isSidechain'):
                continue
            if rkey is not None:
                claimed_records.add(rkey)
            if au_log is not None:
                au_log.feed(d, len(ev), t)
            m = d.get('message') or {}
            if d.get('type') == 'assistant':
                txt = '\n'.join(b['text'] for b in m.get('content') or []
                                if isinstance(b, dict) and b.get('type') == 'text' and isinstance(b.get('text'), str))
                blocks = m.get('content') or []
                action = bool(txt or any(isinstance(block, dict) and block.get('type') == 'tool_use' for block in blocks))
                tool_ids = tuple(
                    _tool_pair(block)
                    for block in blocks
                    if isinstance(block, dict) and block.get('type') == 'tool_use'
                )
                key = (m.get('id'), txt, tuple(str(block.get('id')) for block in blocks
                                               if isinstance(block, dict) and block.get('type') == 'tool_use'))
                if activity and isinstance(d.get('uuid'), str):
                    activity.ids[len(ev)] = d['uuid']
                if not action or key[0] and key in seen_responses:
                    if activity:
                        activity.ignored.add(len(ev))
                    if setup_counter is not None:
                        setup_counter.structural_ignored.append(len(ev))
                if key[0]:
                    seen_responses.add(key)
                ev.append((t, 'agent', txt, tok))
                msg_id = m.get('id') if isinstance(m.get('id'), str) and m.get('id') else None
                event_ids.append((rkey, msg_id, tool_ids) if rkey is not None else None)
                event_meta.append((msg_id, tool_ids))
            elif d.get('type') == 'user' and not d.get('isMeta'):
                actor = d.get('origin')
                origin_kind = actor.get('kind') if isinstance(actor, dict) else None
                if origin_kind in ('peer', 'agent') and not d.get('holdsPersonsWords'):
                    if activity:
                        activity.ignored.add(len(ev))
                    ev.append((t, 'agent', '', 0))
                    continue
                s = person_text(text_of(m.get('content')))
                actor = d.get('origin')
                if isinstance(actor, dict) and actor.get('kind') in ('peer', 'agent') and not d.get('holdsPersonsWords'):
                    continue
                sender = paseo_resolve(paseo_author(d), claude_person_mark(d))
                if s and activity and (sender == 'person' or sender is None and claude_person_mark(d)):
                    activity.human = True
                if s and sender != 'agent':
                    ev.append((t, 'person', s, 0))
                    event_ids.append((rkey, None, ()) if rkey is not None else None)
                    event_meta.append((None, ()))
    effective_origin = interactive_origin or origin
    if interactive_origin is not None:
        interactive = True
    elif origin in INTERACTIVE_CLAUDE:
        interactive = True
    elif origin in SDK_CLAUDE:
        interactive = 'sdk'
    elif typed_local_turn and isinstance(origin, str) and origin.lower() in REMOTE_CONTINUATION_CLAUDE:
        interactive = True
    else:
        interactive = False
    if activity and activity.worker and interactive is True:
        activity.worker = False
    if activity and activity.child:
        event_ids.clear()
        event_meta.clear()
        return NormalizedSessionStream(effective_origin, 'sub', [])
    return NormalizedSessionStream(effective_origin, interactive, ev)
