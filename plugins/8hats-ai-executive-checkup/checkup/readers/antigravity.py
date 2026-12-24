"""Antigravity history reader adapter (CR-05)."""
import os
from pathlib import Path

import history_sources as sources
from measurement_window import event_timestamp
from readers._common import (
    SDK_CLAUDE,
    NormalizedSessionStream,
    _ReadHealth,
    _is_automated_antigravity,
    _open_nofollow,
    _records,
    _safe_int,
    _strip_paseo_user_message_tags,
    _strip_user_request_wrapper,
    _window_contains,
    count_unreadable_line,
    default_native_ids,
    person_text,
    text_of,
    ts,
)

HARNESS_ID = 'antigravity'


def discover(home, errors=None):
    """Discover Antigravity transcript.jsonl files under brain/, refusing symlinks."""
    selected = sources.selected(HARNESS_ID, errors) if sources.CURRENT.get() is not None else None
    if selected == []:
        return []
    from setup_profile import delivery_roots
    root = delivery_roots(home)[HARNESS_ID]
    files = []

    def failed(error):
        if errors is not None and not isinstance(error, FileNotFoundError):
            errors.append(error.filename)

    seen = set()
    brain = selected[0] if selected else root / 'brain'
    if brain.is_symlink():
        return files
    try:
        brain_root = brain.resolve()
        bi = brain.stat()
        seen.add((bi.st_dev, bi.st_ino))
        with os.scandir(brain) as entries:
            convs = [entry for entry in entries if not entry.name.startswith('.')]
        for entry in convs:
            try:
                if entry.is_symlink() or not entry.is_dir(follow_symlinks=False) or sources.excluded(entry.path):
                    continue
                ci = entry.stat(follow_symlinks=False)
                ckey = (ci.st_dev, ci.st_ino)
                if ckey in seen:
                    continue
                seen.add(ckey)
                sys_gen = Path(entry.path) / '.system_generated'
                if sys_gen.is_symlink():
                    continue
                logs_dir = sys_gen / 'logs'
                if logs_dir.is_symlink():
                    continue
                li = logs_dir.lstat()
                lkey = (li.st_dev, li.st_ino)
                if lkey in seen:
                    continue
                seen.add(lkey)
                transcript = logs_dir / 'transcript.jsonl'
                if transcript.is_symlink() or not transcript.is_file():
                    continue
                if not transcript.resolve().is_relative_to(brain_root):
                    continue
                files.append(str(transcript))
            except OSError as error:
                failed(error)
    except OSError as error:
        failed(error)
    return files


def _conversation_id(path):
    """Extract the brain conversation UUID from .../brain/<uuid>/.system_generated/logs/transcript.jsonl."""
    p = Path(path)
    if len(p.parents) >= 3 and p.parent.name == 'logs' and p.parents[1].name == '.system_generated':
        return p.parents[2].name or None
    return None


def native_ids(path):
    """Extract candidate native session IDs from an Antigravity transcript path."""
    ids = default_native_ids(path, HARNESS_ID)
    conv_id = _conversation_id(path)
    if conv_id:
        ids.add((HARNESS_ID, conv_id))
    return ids


def read_file(path, lo, hi, setup_counter=None, health=None, *, au_log=None, event_window=None, **kwargs):
    """Read one Antigravity transcript.jsonl file into a NormalizedSessionStream."""
    import paseo_author as pa
    health = health or au_log or _ReadHealth()
    get_stamp = event_timestamp if event_window else ts
    contains = event_window.contains if event_window else _window_contains(lo, hi, health)
    ev, origin, is_paseo, paseo_tag, sub = [], None, False, False, False
    conv_id = _conversation_id(path)
    activity = getattr(health, 'activity', None)
    if activity is not None and conv_id:
        activity.session = activity.session or conv_id
    if setup_counter is not None and conv_id and not getattr(setup_counter, 'root_id', None):
        setup_counter.root_id = conv_id
    is_paseo_automated = bool(conv_id and conv_id in pa.AUTOMATED)
    with _open_nofollow(path) as fh:
        for raw, record in _records(fh, health, lo, hi, event_window):
            if (not isinstance(record.get('type'), str) or record.get('type') in ('USER_INPUT', 'PLANNER_RESPONSE')
                    and get_stamp(record.get('created_at')) is None):
                count_unreadable_line(health, raw, lo, hi, event_window=event_window)
                continue
            if record.get('tool_calls') is not None and not isinstance(record['tool_calls'], list):
                health.partial = True
                record.pop('tool_calls')
            d = record
            stamp = get_stamp(d.get('created_at'))
            src = d.get('source')
            if isinstance(src, str) and src and origin is None:
                origin = src
            if d.get('is_subagent') or (isinstance(src, str) and 'subagent' in src.lower()):
                sub = True
            typ = d.get('type')
            if activity is not None:
                activity.antigravity(d, stamp, contains(stamp), text_of)
            if typ == 'USER_INPUT':
                raw_txt = text_of(d.get('content')) or ''
                if '<paseo-message' in raw_txt or '<paseo-system' in raw_txt:
                    is_paseo = True
                    paseo_tag = True
                elif '<USER_REQUEST>' in raw_txt:
                    is_paseo = True
                before_hi = (
                    (stamp is not None and not event_window.window.after(stamp))
                    if event_window else (stamp is not None and stamp < hi)
                )
                if (activity is not None and before_hi and not sub
                        and not is_paseo_automated and not activity.labelling):
                    if not _is_automated_antigravity(raw_txt):
                        unwrapped = _strip_user_request_wrapper(raw_txt)
                        if not _is_automated_antigravity(unwrapped) and person_text(unwrapped):
                            activity.human = True
            if activity is not None and activity.labelling:
                continue
            if au_log is not None and contains(stamp):
                au_log.feed(d, len(ev), stamp)
            if setup_counter is not None:
                setup_counter.feed(d, stamp, contains(stamp))
            if event_window and typ in ('USER_INPUT', 'PLANNER_RESPONSE'):
                event_window.observe(stamp)
            if not contains(stamp):
                continue
            if typ == 'USER_INPUT':
                if is_paseo_automated:
                    continue
                raw_txt = text_of(d.get('content')) or ''
                # Automated Paseo wakeups, schedules, agent notifications, and agent-to-agent relays are not human turns.
                if _is_automated_antigravity(raw_txt):
                    continue
                unwrapped = _strip_user_request_wrapper(raw_txt)
                if _is_automated_antigravity(unwrapped):
                    continue
                cleaned = _strip_user_request_wrapper(_strip_paseo_user_message_tags(unwrapped))
                if _is_automated_antigravity(cleaned):
                    continue
                s = person_text(cleaned)
                if s:
                    ev.append((stamp, 'person', s, 0))
            elif typ == 'PLANNER_RESPONSE':
                tok = sum(_safe_int(d.get(k)) for k in ('input_tokens', 'output_tokens', 'cache_read_tokens'))
                txt = text_of(d.get('content')) or ''
                if txt or tok or d.get('tool_calls'):
                    if activity is not None and type(d.get('step_index')) is int:
                        activity.ids[len(ev)] = ('PLANNER_RESPONSE', d['step_index'])
                    ev.append((stamp, 'agent', txt, tok))
    if paseo_tag:
        health.paseo = True
    interactive = 'sub' if sub else ('sdk' if (is_paseo or origin in SDK_CLAUDE) else True)
    return NormalizedSessionStream(origin, interactive, ev)
