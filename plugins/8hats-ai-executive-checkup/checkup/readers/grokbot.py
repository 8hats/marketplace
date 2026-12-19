"""Grok Bot and Grok Build CLI JSONL session history reader adapter (CR-05)."""
import json
import os
import stat
from pathlib import Path

import registry_loader
from readers._common import (
    NormalizedSessionStream,
    _ReadHealth,
    _open_nofollow,
    _records,
    _safe_nonneg_int,
    default_native_ids,
    parse_timestamp,
    person_text,
)

HARNESS_ID = 'grokbot'

_FALLBACK_TOOL_MAP = {
    'bash': 'shell',
    'shell': 'shell',
    'run_command': 'shell',
    'read_file': 'read',
    'read': 'read',
    'write_file': 'edit/write',
    'edit_file': 'edit/write',
    'patch': 'edit/write',
    'grep': 'search',
    'search_files': 'search',
    'glob': 'search',
    'web_search': 'web',
    'web_fetch': 'web',
}


def map_tool(name):
    """Map a Grok Bot / Grok Build CLI tool name to its Checkup category via the compiled registry."""
    if not isinstance(name, str) or not name:
        return 'other'
    entry = registry_loader.harness(HARNESS_ID)
    tmap = ((entry.get('telemetry') or {}).get('tool_map') or {}) if isinstance(entry, dict) else _FALLBACK_TOOL_MAP
    return tmap.get(name, _FALLBACK_TOOL_MAP.get(name, 'other'))


def _grok_bot_root(home, env=None):
    env = os.environ if env is None else env
    if env.get('GROK_BOT_HOME'):
        return Path(env['GROK_BOT_HOME'])
    return Path(home) / '.grok-bot'


def _grok_cli_root(home, env=None):
    env = os.environ if env is None else env
    if env.get('GROK_HOME'):
        return Path(env['GROK_HOME'])
    return Path(home) / '.grok'


def discover(home, errors=None):
    """Discover Grok Bot agent-transcripts and Grok Build CLI sessions, refusing symlinks."""
    files = []
    seen = set()

    def failed(error, fallback):
        if errors is not None and not isinstance(error, FileNotFoundError):
            errors.append(getattr(error, 'filename', None) or str(fallback))

    def record_file(path_obj):
        try:
            if path_obj.is_symlink() or path_obj.parent.is_symlink():
                return
            st = path_obj.lstat()
            if not stat.S_ISREG(st.st_mode):
                return
            key = (st.st_dev, st.st_ino) if st.st_ino else str(path_obj)
            if key not in seen:
                seen.add(key)
                files.append(str(path_obj))
        except OSError as error:
            failed(error, path_obj)

    # 1. Grok Bot: ~/.grok-bot/agent-transcripts/*.jsonl
    bot_root = _grok_bot_root(home)
    tr_dir = bot_root / 'agent-transcripts'
    try:
        if not bot_root.is_symlink() and not tr_dir.is_symlink() and stat.S_ISDIR(tr_dir.lstat().st_mode):
            with os.scandir(tr_dir) as entries:
                for entry in sorted(entries, key=lambda e: e.name):
                    if entry.name.startswith('.') or not entry.name.endswith('.jsonl'):
                        continue
                    if entry.is_symlink() or not entry.is_file(follow_symlinks=False):
                        continue
                    record_file(Path(entry.path))
    except OSError as error:
        failed(error, tr_dir)

    # 2. Grok Build CLI: ~/.grok/sessions/*/*/updates.jsonl
    cli_root = _grok_cli_root(home)
    sess_root = cli_root / 'sessions'
    try:
        if not cli_root.is_symlink() and not sess_root.is_symlink() and stat.S_ISDIR(sess_root.lstat().st_mode):
            with os.scandir(sess_root) as lvl1:
                for e1 in sorted(lvl1, key=lambda e: e.name):
                    if e1.name.startswith('.') or e1.is_symlink() or not e1.is_dir(follow_symlinks=False):
                        continue
                    try:
                        with os.scandir(e1.path) as lvl2:
                            for e2 in sorted(lvl2, key=lambda e: e.name):
                                if e2.name.startswith('.') or e2.is_symlink() or not e2.is_dir(follow_symlinks=False):
                                    continue
                                upd = Path(e2.path) / 'updates.jsonl'
                                if not upd.is_symlink() and upd.exists():
                                    record_file(upd)
                    except OSError as error:
                        failed(error, e1.path)
    except OSError as error:
        failed(error, sess_root)

    return files


def native_ids(path):
    """Extract candidate native session IDs from a Grok Bot or Grok Build CLI transcript path."""
    return default_native_ids(path, HARNESS_ID)


def _parse_args(raw):
    if isinstance(raw, dict):
        return raw
    if isinstance(raw, str) and raw.strip():
        try:
            loaded = json.loads(raw)
            if isinstance(loaded, dict):
                return loaded
        except ValueError:
            pass
    return {}


def _norm_status(status):
    if not isinstance(status, str) or not status.strip():
        return None
    low = status.strip().lower()
    if low in ('completed', 'success', 'done', 'ok'):
        return 'completed'
    if low in ('failed', 'error', 'canceled', 'cancelled'):
        return low
    return None


def _extract_usage(raw):
    if not isinstance(raw, dict):
        return None, 0
    inp = _safe_nonneg_int(
        raw.get('input_tokens') if raw.get('input_tokens') is not None else (
            raw.get('prompt_tokens') if raw.get('prompt_tokens') is not None else raw.get('input')
        )
    )
    out = _safe_nonneg_int(
        raw.get('output_tokens') if raw.get('output_tokens') is not None else (
            raw.get('completion_tokens') if raw.get('completion_tokens') is not None else raw.get('output')
        )
    )
    cache_read = _safe_nonneg_int(
        raw.get('cache_read_input_tokens') if raw.get('cache_read_input_tokens') is not None else raw.get('cached_tokens')
    )
    cache_write = _safe_nonneg_int(raw.get('cache_creation_input_tokens'))
    tot_field = raw.get('total_tokens') if raw.get('total_tokens') is not None else raw.get('totalTokens')
    comp_sum = inp + out + cache_read + cache_write
    total = _safe_nonneg_int(tot_field) if (tot_field is not None and comp_sum == 0) else comp_sum
    if total == 0 and not any(
        raw.get(k) is not None for k in (
            'input_tokens', 'output_tokens', 'prompt_tokens', 'completion_tokens', 'input', 'output', 'total_tokens',
        )
    ):
        return None, 0
    return {
        'input_tokens': inp,
        'output_tokens': out,
        'cache_read_input_tokens': cache_read,
        'cache_creation_input_tokens': cache_write,
    }, total


def _extract_content(content):
    if isinstance(content, str):
        return content, []
    if not isinstance(content, list):
        return '', []
    texts = []
    calls = []
    for idx, block in enumerate(content):
        if not isinstance(block, dict):
            continue
        btype = block.get('type')
        if btype in (None, 'text', 'input_text', 'output_text') and isinstance(block.get('text'), str):
            texts.append(block['text'])
        elif btype in ('tool_use', 'toolCall', 'tool_call', 'function_call'):
            cid = block.get('id') or block.get('call_id') or f'call-{idx}'
            name = block.get('name') or ''
            args = _parse_args(block.get('input') if 'input' in block else block.get('arguments'))
            calls.append({
                'id': str(cid),
                'name': str(name) if isinstance(name, str) else '',
                'args': args,
                'status': _norm_status(block.get('status')),
            })
    return '\n'.join(t for t in texts if t), calls


def _extract_tool_calls(raw_calls, msg_id):
    if not isinstance(raw_calls, list):
        return []
    calls = []
    for idx, item in enumerate(raw_calls):
        if not isinstance(item, dict):
            continue
        fn = item.get('function') if isinstance(item.get('function'), dict) else {}
        name = fn.get('name') or item.get('name') or ''
        cid = item.get('id') or item.get('call_id') or f'{msg_id}:{idx}'
        args = _parse_args(
            fn.get('arguments') if 'arguments' in fn else (
                item.get('arguments') if 'arguments' in item else (
                    item.get('args') if 'args' in item else item.get('input')
                )
            )
        )
        calls.append({
            'id': str(cid),
            'name': str(name) if isinstance(name, str) else '',
            'args': args,
            'status': _norm_status(item.get('status')),
        })
    return calls


def _tool_result_error(obj):
    if 'is_error' in obj and obj['is_error'] is not None:
        return bool(obj['is_error'])
    if 'isError' in obj and obj['isError'] is not None:
        return bool(obj['isError'])
    if 'error' in obj and obj['error'] is not None:
        return bool(obj['error'])
    status = _norm_status(obj.get('status'))
    if status == 'completed':
        return False
    if status is not None:
        return True
    return None


def read_file(path, lo, hi, setup_counter=None, health=None, *, au_log=None, event_window=None, **kwargs):
    """Read one Grok Bot or Grok Build CLI JSONL transcript into a NormalizedSessionStream."""
    health = health or au_log or _ReadHealth()
    contains = event_window.contains if event_window else lambda stamp: stamp is not None and lo <= stamp < hi
    p = Path(path)
    origin = 'grok-cli' if p.name == 'updates.jsonl' else 'grok-bot'
    current_model = None
    ev = []

    with _open_nofollow(p) as fh:
        for idx, (_, row) in enumerate(_records(fh, health, lo, hi, event_window)):
            rtype = row.get('type')
            body = row
            for wrap_key in ('message', 'payload', 'update', 'data'):
                if isinstance(row.get(wrap_key), dict):
                    body = row[wrap_key]
                    break

            if rtype in ('session', 'session_meta', 'session_start'):
                if setup_counter is not None:
                    sid = body.get('session_id') or body.get('sessionId') or body.get('id') or row.get('session_id')
                    if isinstance(sid, str) and sid:
                        setup_counter.root_id = sid
                    cwd = body.get('cwd') or row.get('cwd')
                    if isinstance(cwd, str) and cwd:
                        setup_counter.meta['cwd'] = cwd
                m = body.get('model') or row.get('model')
                if isinstance(m, str) and m:
                    current_model = m
                continue

            if rtype == 'model_change':
                m = body.get('model') or body.get('modelId') or row.get('model')
                if isinstance(m, str) and m:
                    current_model = m
                continue

            stamp = parse_timestamp(
                row.get('timestamp') if row.get('timestamp') is not None else (
                    row.get('created_at') if row.get('created_at') is not None else (
                        body.get('timestamp') if body.get('timestamp') is not None else body.get('created_at')
                    )
                ),
                event_window=event_window,
            )

            role = body.get('role') or row.get('role')
            if role == 'tool' or rtype in ('tool_result', 'toolResult'):
                cid = (
                    body.get('tool_call_id') or body.get('call_id') or body.get('toolCallId')
                    or row.get('tool_call_id') or row.get('call_id')
                )
                err = _tool_result_error(body)
                if err is None and body is not row:
                    err = _tool_result_error(row)
                if cid and err is not None and setup_counter is not None:
                    setup_counter.feed({'type': 'norm.result', 'call': str(cid), 'error': err}, stamp, contains(stamp))
                continue

            if rtype == 'tool_call':
                mid = str(row.get('id') or body.get('id') or f'tc-{idx}')
                cid = body.get('call_id') or body.get('id') or mid
                tname = body.get('name') or body.get('tool') or ''
                args = _parse_args(
                    body.get('arguments') if 'arguments' in body else (
                        body.get('args') if 'args' in body else body.get('input')
                    )
                )
                model = body.get('model') or row.get('model') or current_model
                if isinstance(model, str) and model:
                    current_model = model
                call = {'id': str(cid), 'name': str(tname) if isinstance(tname, str) else '', 'args': args, 'status': None}
                if event_window:
                    event_window.observe(stamp)
                rec = {
                    'type': 'norm.reply',
                    'id': mid,
                    'content': '',
                    'model': current_model,
                    'calls': [call],
                    'usage': None,
                }
                if setup_counter is not None:
                    setup_counter.feed(rec, stamp, contains(stamp))
                if not contains(stamp):
                    continue
                if au_log is not None:
                    au_log.feed(rec, len(ev), stamp)
                ev.append((stamp, 'agent', '', 0))
                continue

            if role is None:
                if rtype in ('user', 'user_message', 'user_prompt'):
                    role = 'user'
                elif rtype in ('assistant', 'assistant_message', 'response', 'turn_complete'):
                    role = 'assistant'
                else:
                    continue

            if event_window and role in ('user', 'assistant'):
                event_window.observe(stamp)

            txt, content_calls = _extract_content(body.get('content'))
            if not txt:
                raw_txt = body.get('text') if isinstance(body.get('text'), str) else (
                    row.get('text') if isinstance(row.get('text'), str) else ''
                )
                txt = raw_txt

            if role == 'user':
                person = person_text(txt)
                rec = {'type': 'norm.input', 'content': txt, 'human': True if person else None}
                if setup_counter is not None:
                    setup_counter.feed(rec, stamp, contains(stamp))
                if not contains(stamp):
                    continue
                if au_log is not None:
                    au_log.feed(rec, len(ev), stamp)
                if person:
                    ev.append((stamp, 'person', person, 0))
            elif role == 'assistant':
                mid = str(row.get('id') or body.get('id') or idx)
                calls = _extract_tool_calls(
                    body.get('tool_calls') or body.get('toolCalls') or row.get('tool_calls') or row.get('toolCalls'),
                    mid,
                ) + content_calls
                model = body.get('model') or row.get('model') or current_model
                if isinstance(model, str) and model:
                    current_model = model
                usage, total = _extract_usage(
                    body.get('usage') or body.get('tokens') or row.get('usage') or row.get('tokens')
                )
                rec = {
                    'type': 'norm.reply',
                    'id': mid,
                    'content': txt,
                    'model': current_model,
                    'calls': calls,
                    'usage': usage,
                }
                if setup_counter is not None:
                    setup_counter.feed(rec, stamp, contains(stamp))
                if not contains(stamp):
                    continue
                if au_log is not None:
                    au_log.feed(rec, len(ev), stamp)
                if txt or calls or total:
                    ev.append((stamp, 'agent', txt, total))

    return NormalizedSessionStream(origin, True, ev)
