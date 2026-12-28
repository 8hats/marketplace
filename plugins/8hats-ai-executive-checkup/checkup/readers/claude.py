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
    ev, origin = [], None
    health.origin_ready = False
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
            if setup_counter is not None:
                setup_counter.feed(d, t, contains(t))
            origin = origin or d.get('entrypoint')
            if origin:
                health.origin_ready = True
            if au_log is not None and t and (event_window.before_window(t) if event_window else t < lo) and not d.get('isSidechain'):
                au_log.trace.before_window |= d.get('type') in ('assistant', 'user')
            if not contains(t) or d.get('isSidechain'):
                continue
            if au_log is not None:
                au_log.feed(d, len(ev), t)
            m = d.get('message') or {}
            if d.get('type') == 'assistant':
                u = m.get('usage') or {}
                tok = sum(u.get(k) or 0 for k in _TOKEN_FIELDS)
                # Charge the first usage row in file order. Keep the original event for
                # transcript matching and the audit's historical task selection.
                mid = m.get('id')
                if mid and u:
                    first, merged = usage_by_id.setdefault(mid, (len(ev), {}))
                    merged.update((k, u[k]) for k in _TOKEN_FIELDS if u.get(k) is not None)
                    if first != len(ev):
                        overrides[first] = sum(merged.values())
                        overrides[len(ev)] = 0
                txt = '\n'.join(b['text'] for b in m.get('content') or []
                                if isinstance(b, dict) and b.get('type') == 'text' and isinstance(b.get('text'), str))
                blocks = m.get('content') or []
                action = bool(txt or any(isinstance(block, dict) and block.get('type') == 'tool_use' for block in blocks))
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
    if activity and activity.worker and origin in INTERACTIVE_CLAUDE:
        activity.worker = False
    if activity and activity.child:
        return NormalizedSessionStream(origin, 'sub', [])
    return NormalizedSessionStream(origin, origin in INTERACTIVE_CLAUDE or ('sdk' if origin in SDK_CLAUDE else False), ev)
