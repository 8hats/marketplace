"""Codex history reader adapter (CR-05)."""
import agent_activity
from measurement_window import event_timestamp
from readers._common import (
    CODEX_AUTOMATION_ORIGINATORS,
    INTERACTIVE_CODEX,
    TYPED_CODEX,
    NormalizedSessionStream,
    _ReadHealth,
    _check_usage,
    _open_nofollow,
    _records,
    _window_contains,
    count_unreadable_line,
    default_native_ids,
    is_codex_user_event,
    is_codex_user_item,
    person_text,
    text_of,
    ts,
    walk_jsonl_trees,
)

HARNESS_ID = 'codex'


def discover(home, errors=None):
    """Discover Codex session JSONL files under pinned roots, refusing symlinks."""
    return walk_jsonl_trees(home, HARNESS_ID, errors)


def native_ids(path):
    """Extract candidate native session IDs from a Codex transcript path."""
    return default_native_ids(path, HARNESS_ID)


def body(payload):
    return str(payload.get('message') or text_of(payload.get('content')) or '').strip()


def read_file(path, lo, hi, setup_counter=None, health=None, *, au_log=None, event_window=None, **kwargs):
    """Read one Codex rollout JSONL file into a NormalizedSessionStream."""
    health = health or au_log or _ReadHealth()
    get_stamp = event_timestamp if event_window else ts
    contains = event_window.contains if event_window else _window_contains(lo, hi, health)
    rows, origin, sub, automated = [], None, False, False
    native_user_thread = typed_app = False
    breaks, previous = set(), 0
    activity = getattr(health, 'activity', None)
    with _open_nofollow(path) as fh:
        for raw, record in _records(fh, health, lo, hi, event_window):
            stamp = get_stamp(record.get('timestamp'))
            payload = record.get('payload') or {}
            if (not isinstance(record.get('type'), str) or not isinstance(payload, dict)
                    or record.get('type') == 'session_meta' and (
                        isinstance(payload.get('originator'), (dict, list)) or isinstance(payload.get('id'), (dict, list)))
                    or record.get('type') in ('event_msg', 'response_item') and not isinstance(payload.get('type'), str)
                    or record.get('type') in ('event_msg', 'response_item') and stamp is None
                    or payload.get('type') == 'token_count' and not isinstance(payload.get('info') or {}, dict)
                    or record.get('type') == 'event_msg' and payload.get('type') in ('user_message', 'agent_message')
                    and not isinstance(payload.get('message'), str)):
                count_unreadable_line(health, raw, lo, hi, stamp, event_window=event_window)
                continue
            if payload.get('type') == 'token_count':
                _check_usage(payload.get('info') or {}, 'last_token_usage', health)
            if health.line != previous + 1:
                breaks.add(len(rows))
            previous = health.line
            rows.append(record)
            if setup_counter is not None:
                setup_counter.feed(record, stamp, contains(stamp))
    # Newer rollouts carry the person's text twice (event user_message and response_item role=user); use the events then.
    has_event_user = any(r.get('type') == 'event_msg' and (r.get('payload') or {}).get('type') == 'user_message' for r in rows)
    ev = []
    # Response-item text is the canonical action when the event stream logs
    # the same assistant text a second time.
    response_text = {}
    for row in rows:
        payload = row.get('payload') or {}
        if row.get('type') == 'response_item' and payload.get('role') == 'assistant':
            text = text_of(payload.get('content'))
            stamp = get_stamp(row.get('timestamp'))
            if text and contains(stamp):
                response_text.setdefault(text, []).append(stamp)
    ignored = set()
    import paseo_author as pa
    # Both representations of a person's message belong to the logical turn, so the Paseo join decides before the
    # reader picks event_msg or response_item.
    senders = pa.codex_turns(rows, lambda row: is_codex_user_item(row) or is_codex_user_event(row), breaks=breaks)
    # A log can hold one message twice, at the same moment, and name its author in only one of the two rows.
    agent_said = {}
    for row in rows:
        payload = row.get('payload') or {}
        stamp = get_stamp(row.get('timestamp'))
        if (is_codex_user_item(row) or is_codex_user_event(row)) and stamp and payload.get('author') not in (None, '', 'human'):
            agent_said.setdefault(body(payload), []).append(stamp)

    def by_agent(row):
        payload = row.get('payload') or {}
        if payload.get('author') not in (None, ''):
            return payload['author'] != 'human'
        stamp = get_stamp(row.get('timestamp'))
        return bool(stamp) and any(abs((stamp - other).total_seconds()) <= 2 for other in agent_said.get(body(payload), ()))

    for index, d in enumerate(rows):
        p = d.get('payload') or {}
        if d.get('type') == 'session_meta':
            if activity:
                activity.codex(p)
            if au_log is not None:
                au_log.trace.root_id = p.get('id')
            origin = p.get('originator')
            native_user_thread |= p.get('thread_source') == 'user' and p.get('source') in ('cli', 'vscode')
            typed_app |= native_user_thread or origin in TYPED_CODEX or origin == 'codex_cli_rs' and p.get('source') == 'cli'
            # A sub-agent's thread (e.g. the guardian auto-review, fed the parent's history as a user message) is not the person's
            sub = (sub or p.get('thread_source') == 'subagent' or p.get('source') == 'subagent'
                   or p.get('parent_thread_id') or isinstance(p.get('source'), dict) and 'subagent' in p['source'])
            # Automation (harness-reading HR-01/HR-06): exec runs whatever the originator, guardian reviews and spawned
            # threads, and every thread that names a source other than the person (an automation of the desktop app). Their
            # user turns are known agent turns: never the person's, never unknown.
            automated = (automated or bool(sub) or p.get('source') == 'exec' or origin in CODEX_AUTOMATION_ORIGINATORS
                         or p.get('thread_source') not in (None, '', 'user'))
            continue
        if activity and (is_codex_user_event(d) or is_codex_user_item(d)):
            activity.input(p.get('message') or text_of(p.get('content')))
            activity.human |= (not automated and not activity.labelling and get_stamp(d.get('timestamp')) < hi
                               and (senders.get(index) == 'person' or
                                    senders.get(index) is None and
                                    (p.get('author') == 'human' or
                                     typed_app and not by_agent(d) and person_text(p.get('message') or text_of(p.get('content'))) is not None)))
        if activity and activity.labelling:
            event_id = agent_activity.identifier(p.get('call_id')) or agent_activity.identifier(p.get('id'))
            if event_id:
                activity.masked.add(((d.get('type'), p.get('type')), event_id))
            continue
        t = get_stamp(d.get('timestamp'))
        if event_window and d.get('type') in ('event_msg', 'response_item'):
            event_window.observe(t)
        if au_log is not None and t and (event_window.before_window(t) if event_window else t < lo):
            au_log.trace.before_window |= d.get('type') in ('response_item', 'event_msg')
        if not contains(t):
            continue
        if au_log is not None:
            au_log.feed(d, len(ev), t)
        kind = (d.get('type'), p.get('type'))
        if activity and (kind == ('event_msg', 'agent_message') or
                         kind == ('response_item', 'message') and p.get('role') == 'assistant' or
                         kind in (('response_item', 'function_call'), ('response_item', 'custom_tool_call'))):
            event_id = agent_activity.identifier(p.get('call_id')) or agent_activity.identifier(p.get('id'))
            if event_id:
                activity.ids[len(ev)] = (kind, event_id)
        if kind == ('event_msg', 'token_count'):
            info = (p.get('info') or {}).get('last_token_usage') or {}
            ignored.add(len(ev))
            ev.append((t, 'agent', '', int(info.get('total_tokens') or 0)))
        elif kind == ('event_msg', 'agent_message'):
            message = p.get('message') or ''
            if isinstance(message, str) and any(abs((t - stamp).total_seconds()) <= 2
                                                for stamp in response_text.get(message, ())):
                ignored.add(len(ev))
            ev.append((t, 'agent', message, 0))
        elif kind == ('event_msg', 'user_message'):
            s = person_text(p.get('message'))
            if s and not automated and senders.get(index) != 'agent' and not (senders.get(index) is None and by_agent(d)):
                ev.append((t, 'person', s, 0))
        elif kind == ('response_item', 'message') and p.get('role') == 'user':
            s = person_text(text_of(p.get('content')))
            if s and not automated and not has_event_user and senders.get(index) != 'agent' and not (
                    senders.get(index) is None and by_agent(d)):
                ev.append((t, 'person', s, 0))
        elif kind == ('response_item', 'message') and p.get('role') == 'assistant':
            ev.append((t, 'agent', text_of(p.get('content')) or '', 0))
        elif kind in (('response_item', 'function_call'), ('response_item', 'custom_tool_call')):
            ev.append((t, 'agent', '', 0))
    if setup_counter is not None:
        # Paseo-typed Codex turns are confirmed person turns (paseo_author.codex_turns).
        for index, sender in senders.items():
            stamp = get_stamp(rows[index].get('timestamp'))
            if sender == 'person' and contains(stamp) and not automated:
                setup_counter.benchmark_human.add(stamp.timestamp())
        # The overnight lookback was fed while streaming, before the Codex join was known: apply the same attribution
        # to it now, so a joined agent turn is not an unknown author and a typed one is the person's.
        lookback = getattr(setup_counter, 'benchmark_lookback', None)
        since = getattr(setup_counter, 'benchmark_since', None)
        if lookback is not None and since is not None:
            for index, row in enumerate(rows):
                payload = row.get('payload') or {}
                if has_event_user:
                    if not is_codex_user_event(row):
                        continue
                    text, marked = person_text(payload.get('message')), payload.get('author') == 'human'
                elif is_codex_user_item(row):
                    text, marked = person_text(text_of(payload.get('content'))), False
                else:
                    continue
                stamp = get_stamp(row.get('timestamp'))
                if stamp is None or not text or automated or not 0 <= (since - stamp).total_seconds() < 1800:
                    continue
                sender = senders.get(index)
                if sender != 'agent':
                    lookback.add((stamp.timestamp(), 'person' if sender == 'person' or marked else 'unknown'))
    if activity:
        activity.ignored.update(ignored)
        activity.worker &= bool(automated or activity.sdk)
    if setup_counter is not None and ignored:
        setup_counter.structural_ignored = [
            position for position, original in enumerate(sorted(range(len(ev)), key=lambda index: ev[index][0]))
            if original in ignored
        ]
    if activity and activity.sdk and not sub and not automated:
        return NormalizedSessionStream(origin, 'sdk', ev)
    return NormalizedSessionStream(origin, ('sub' if sub else (origin in INTERACTIVE_CODEX or native_user_thread) and not automated), ev)
