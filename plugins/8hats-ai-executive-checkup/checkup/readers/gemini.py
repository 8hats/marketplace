"""Gemini CLI history reader adapter (CR-05)."""
import json
import os
from pathlib import Path

import history_sources as sources
from measurement_window import event_timestamp
from readers._common import (
    NormalizedSessionStream,
    _ReadHealth,
    _open_nofollow,
    _records,
    _safe_nonneg_int,
    _window_contains,
    default_native_ids,
    parse_timestamp,
    person_text,
    text_of,
)

HARNESS_ID = 'gemini'


def discover(home, errors=None):
    """Discover Gemini CLI session JSON/JSONL files under tmp/*/chats/, refusing symlinks."""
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
    tmp_dirs = list(selected) if selected else [root / 'tmp']
    for tmp_dir in tmp_dirs:
        if tmp_dir.is_symlink():
            continue
        try:
            tmp_root = tmp_dir.resolve()
            ti = tmp_dir.stat()
            tkey = (ti.st_dev, ti.st_ino)
            if tkey in seen:
                continue
            seen.add(tkey)
            with os.scandir(tmp_dir) as entries:
                projects = [entry for entry in entries if not entry.name.startswith('.')]
            for entry in projects:
                try:
                    if entry.is_symlink() or not entry.is_dir(follow_symlinks=False):
                        continue
                    pi = entry.stat(follow_symlinks=False)
                    pkey = (pi.st_dev, pi.st_ino)
                    if pkey in seen:
                        continue
                    seen.add(pkey)
                    chats_dir = Path(entry.path) / 'chats'
                    if chats_dir.is_symlink() or sources.excluded(chats_dir):
                        continue
                    ci = chats_dir.lstat()
                    ckey = (ci.st_dev, ci.st_ino)
                    if ckey in seen:
                        continue
                    seen.add(ckey)
                    with os.scandir(chats_dir) as chat_entries:
                        for ce in chat_entries:
                            try:
                                if ce.is_symlink() or not ce.is_file(follow_symlinks=False):
                                    continue
                                if not (ce.name.startswith('session-') and (ce.name.endswith('.json') or ce.name.endswith('.jsonl'))):
                                    continue
                                if not Path(ce.path).resolve().is_relative_to(tmp_root):
                                    continue
                                files.append(ce.path)
                            except OSError as error:
                                failed(error)
                except OSError as error:
                    failed(error)
        except OSError as error:
            failed(error)
    return files


def native_ids(path):
    """Extract candidate native session IDs from a Gemini CLI session path."""
    return default_native_ids(path, HARNESS_ID)


_GEMINI_TOKEN_KEYS = ('input', 'output', 'cached', 'thoughts', 'tool', 'total')


def _valid_token_val(val):
    return type(val) is int and val >= 0


def _sanitize_gemini_tokens(toks, health):
    """Validate every supplied Gemini token component independently of total; return (clean_dict_or_None, total)."""
    if toks is None:
        return None, 0
    if not isinstance(toks, dict):
        health.partial = True
        return None, 0
    bad = False
    clean = {}
    for key in _GEMINI_TOKEN_KEYS:
        if key in toks:
            val = toks[key]
            if not _valid_token_val(val):
                bad = True
            else:
                clean[key] = _safe_nonneg_int(val)
    if bad:
        health.partial = True
        return None, 0
    if 'total' in clean:
        return clean, clean['total']
    total = sum(clean.get(k, 0) for k in ('input', 'output', 'cached', 'thoughts', 'tool'))
    return clean, total


def _gemini_tokens(toks, health):
    _, total = _sanitize_gemini_tokens(toks, health)
    return total


def read_file(path, lo, hi, setup_counter=None, health=None, *, au_log=None, event_window=None, **kwargs):
    """Read one Gemini CLI session JSON or JSONL file into a NormalizedSessionStream."""
    health = health or au_log or _ReadHealth()
    get_stamp = lambda v: parse_timestamp(v, event_window=event_window)
    contains = event_window.contains if event_window else _window_contains(lo, hi, health)
    ev = []
    with _open_nofollow(path) as fh:
        raw_bytes = fh.read()

    def _feed_msg(m):
        if not isinstance(m, dict):
            return
        stamp = get_stamp(m.get('timestamp'))
        mtype = m.get('type')
        tok = 0
        feed_m = m
        if mtype == 'gemini' and 'tokens' in m:
            clean_toks, tok = _sanitize_gemini_tokens(m.get('tokens'), health)
            if clean_toks is None:
                feed_m = {k: v for k, v in m.items() if k != 'tokens'}
            elif clean_toks != m.get('tokens'):
                feed_m = dict(m, tokens=clean_toks)
        if setup_counter is not None:
            setup_counter.feed(feed_m, stamp, contains(stamp))
        if event_window and mtype in ('user', 'gemini'):
            event_window.observe(stamp)
        if not contains(stamp):
            return
        if au_log is not None:
            au_log.feed(feed_m, len(ev), stamp)
        if mtype == 'user':
            s = person_text(text_of(m.get('content')))
            if s:
                ev.append((stamp, 'person', s, 0))
        elif mtype == 'gemini':
            txt = text_of(m.get('content')) or ''
            if txt or tok or m.get('toolCalls'):
                ev.append((stamp, 'agent', txt, tok))

    msgs = []
    id_index = {}

    def _push_msg(m):
        if (not isinstance(m, dict) or m.get('type') in ('user', 'gemini') and get_stamp(m.get('timestamp')) is None):
            health.partial = True
            return
        m = dict(m)
        if m.get('toolCalls') is not None:
            if not isinstance(m['toolCalls'], list):
                health.partial = True
                m.pop('toolCalls')
            else:
                valid_calls = [tc for tc in m['toolCalls'] if isinstance(tc, dict)]
                if len(valid_calls) != len(m['toolCalls']):
                    health.partial = True
                m['toolCalls'] = valid_calls
        if '$rewindTo' in m and m.get('$rewindTo') is not None:
            rewind = m.get('$rewindTo')
            if isinstance(rewind, str) and rewind and rewind in id_index:
                cut = id_index[rewind]
                del msgs[cut:]
                id_index.clear()
                for idx, item in enumerate(msgs):
                    item_id = item.get('id')
                    if isinstance(item_id, str) and item_id:
                        id_index[item_id] = idx
            else:
                health.partial = True
            return
        mid = m.get('id')
        if isinstance(mid, str) and mid:
            if mid in id_index:
                msgs[id_index[mid]] = m
            else:
                id_index[mid] = len(msgs)
                msgs.append(m)
        else:
            msgs.append(m)

    if str(path).endswith('.jsonl'):
        for _, rec in _records(raw_bytes.splitlines(keepends=True), health, lo, hi, event_window):
            if setup_counter is not None and not getattr(setup_counter, 'root_id', None):
                sid = rec.get('sessionId')
                if isinstance(sid, str) and sid:
                    setup_counter.root_id = sid
            if isinstance(rec.get('messages'), list):
                for m in rec['messages']:
                    _push_msg(m)
            else:
                _push_msg(rec)
        for m in msgs:
            _feed_msg(m)
        return NormalizedSessionStream('gemini-cli', True, ev)

    try:
        data = json.loads(raw_bytes.decode('utf-8'))
    except (ValueError, RecursionError):
        data = None
    if not isinstance(data, dict) or not isinstance(data.get('messages'), list):
        health.partial = True
        return NormalizedSessionStream(None, False, [])
    health.parsed += 1
    if setup_counter is not None:
        setup_counter.root_id = data.get('sessionId')
    messages = data.get('messages')
    for m in messages:
        _push_msg(m)
    for m in msgs:
        _feed_msg(m)
    return NormalizedSessionStream('gemini-cli', True, ev)
