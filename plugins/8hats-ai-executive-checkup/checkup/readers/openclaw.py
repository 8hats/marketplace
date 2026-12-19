"""OpenClaw JSONL session history reader adapter (CR-05)."""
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

HARNESS_ID = 'openclaw'

_FALLBACK_TOOL_MAP = {
    'exec': 'shell',
    'bash': 'shell',
    'read': 'read',
    'write': 'edit/write',
    'edit': 'edit/write',
    'web_search': 'web',
    'web_fetch': 'web',
}


def map_tool(name):
    """Map an OpenClaw tool name to its Checkup category via the compiled registry."""
    if not isinstance(name, str) or not name:
        return 'other'
    entry = registry_loader.harness(HARNESS_ID)
    tmap = ((entry.get('telemetry') or {}).get('tool_map') or {}) if isinstance(entry, dict) else _FALLBACK_TOOL_MAP
    return tmap.get(name, _FALLBACK_TOOL_MAP.get(name, 'other'))


def _state_root(home, env=None):
    env = os.environ if env is None else env
    if env.get('OPENCLAW_STATE_DIR'):
        return Path(env['OPENCLAW_STATE_DIR'])
    if env.get('OPENCLAW_HOME'):
        oc_home = Path(env['OPENCLAW_HOME'])
        if oc_home.is_symlink():
            return oc_home
        nested = oc_home / '.openclaw'
        if nested.is_symlink():
            return nested
        try:
            if stat.S_ISDIR(nested.lstat().st_mode):
                return nested
        except OSError:
            pass
        direct_agents = oc_home / 'agents'
        try:
            if not direct_agents.is_symlink() and stat.S_ISDIR(direct_agents.lstat().st_mode):
                return oc_home
        except OSError:
            pass
        return nested
    return Path(home) / '.openclaw'


def discover(home, errors=None):
    """Discover OpenClaw JSONL sessions under agents/*/sessions/*.jsonl, refusing symlinks."""
    root = _state_root(home)
    agents_dir = root / 'agents'
    files = []
    seen = set()

    def failed(error, fallback):
        if errors is not None and not isinstance(error, FileNotFoundError):
            errors.append(getattr(error, 'filename', None) or str(fallback))

    try:
        if root.is_symlink() or agents_dir.is_symlink():
            return files
        if not stat.S_ISDIR(agents_dir.lstat().st_mode):
            return files
        with os.scandir(agents_dir) as agent_entries:
            for agent_entry in sorted(agent_entries, key=lambda e: e.name):
                if agent_entry.name.startswith('.') or agent_entry.is_symlink():
                    continue
                if not agent_entry.is_dir(follow_symlinks=False):
                    continue
                sessions_dir = Path(agent_entry.path) / 'sessions'
                try:
                    if sessions_dir.is_symlink() or not stat.S_ISDIR(sessions_dir.lstat().st_mode):
                        continue
                    with os.scandir(sessions_dir) as sess_entries:
                        for sess_entry in sorted(sess_entries, key=lambda e: e.name):
                            if sess_entry.name.startswith('.') or not sess_entry.name.endswith('.jsonl'):
                                continue
                            if sess_entry.is_symlink() or not sess_entry.is_file(follow_symlinks=False):
                                continue
                            st = sess_entry.stat(follow_symlinks=False)
                            key = (st.st_dev, st.st_ino) if st.st_ino else sess_entry.path
                            if key not in seen:
                                seen.add(key)
                                files.append(sess_entry.path)
                except OSError as error:
                    failed(error, sessions_dir)
    except OSError as error:
        failed(error, agents_dir)
    return files


def native_ids(path):
    """Extract candidate native session IDs from an OpenClaw session path."""
    return default_native_ids(path, HARNESS_ID)


def _extract_usage(usage_raw):
    if not isinstance(usage_raw, dict):
        return None, 0
    inp = _safe_nonneg_int(usage_raw.get('input') if usage_raw.get('input') is not None else usage_raw.get('input_tokens'))
    out = _safe_nonneg_int(usage_raw.get('output') if usage_raw.get('output') is not None else usage_raw.get('output_tokens'))
    cache_read = _safe_nonneg_int(
        usage_raw.get('cacheRead') if usage_raw.get('cacheRead') is not None else usage_raw.get('cache_read_input_tokens')
    )
    cache_write = _safe_nonneg_int(
        usage_raw.get('cacheWrite') if usage_raw.get('cacheWrite') is not None else usage_raw.get('cache_creation_input_tokens')
    )
    tot_field = usage_raw.get('totalTokens') if usage_raw.get('totalTokens') is not None else usage_raw.get('total_tokens')
    total = _safe_nonneg_int(tot_field) if tot_field is not None else (inp + out + cache_read + cache_write)
    if total == 0 and not any(
        usage_raw.get(k) is not None for k in ('input', 'output', 'input_tokens', 'output_tokens', 'totalTokens')
    ):
        return None, 0
    usage = {
        'input_tokens': inp,
        'output_tokens': out,
        'cache_read_input_tokens': cache_read,
        'cache_creation_input_tokens': cache_write,
    }
    return usage, total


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
        elif btype in ('toolCall', 'tool_use', 'tool-call'):
            cid = block.get('id') or f'call-{idx}'
            name = block.get('name') or ''
            args = block.get('arguments') if isinstance(block.get('arguments'), dict) else (
                block.get('input') if isinstance(block.get('input'), dict) else {}
            )
            calls.append({
                'id': str(cid),
                'name': str(name) if isinstance(name, str) else '',
                'args': args,
                'status': None,
            })
    return '\n'.join(t for t in texts if t), calls


def read_file(path, lo, hi, setup_counter=None, health=None, *, au_log=None, event_window=None, **kwargs):
    """Read one OpenClaw JSONL session transcript into a NormalizedSessionStream."""
    health = health or au_log or _ReadHealth()
    get_stamp = lambda v: parse_timestamp(v, event_window=event_window)
    contains = event_window.contains if event_window else lambda stamp: stamp is not None and lo <= stamp < hi
    ev = []
    current_model = None
    origin = 'openclaw'

    with _open_nofollow(path) as fh:
        for _, row in _records(fh, health, lo, hi, event_window):
            rtype = row.get('type')
            if rtype == 'session':
                if setup_counter is not None:
                    if isinstance(row.get('id'), str) and row['id']:
                        setup_counter.root_id = row['id']
                    if isinstance(row.get('cwd'), str) and row['cwd']:
                        setup_counter.meta['cwd'] = row['cwd']
                continue
            if rtype == 'model_change':
                mid = row.get('modelId') or row.get('model')
                if isinstance(mid, str) and mid:
                    current_model = mid
                continue
            if rtype == 'compaction':
                stamp = get_stamp(row.get('timestamp'))
                if setup_counter is not None:
                    setup_counter.feed({'type': 'norm.compaction'}, stamp, contains(stamp))
                continue

            if rtype == 'message' and isinstance(row.get('message'), dict):
                msg = row['message']
                stamp = get_stamp(row.get('timestamp') or msg.get('timestamp'))
                mid_key = row.get('id') or msg.get('id')
            elif isinstance(row.get('role'), str):
                msg = row
                stamp = get_stamp(row.get('timestamp'))
                mid_key = row.get('id')
            else:
                continue

            role = msg.get('role')
            if event_window and role in ('user', 'assistant'):
                event_window.observe(stamp)

            if role == 'toolResult':
                call_id = msg.get('toolCallId') or msg.get('tool_use_id')
                if call_id and setup_counter is not None:
                    setup_counter.feed(
                        {'type': 'norm.result', 'call': str(call_id), 'error': bool(msg.get('isError'))},
                        stamp,
                        contains(stamp),
                    )
                continue

            txt, calls = _extract_content(msg.get('content'))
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
                model = msg.get('model') or current_model
                if isinstance(model, str) and model:
                    current_model = model
                usage, total = _extract_usage(msg.get('usage'))
                rec = {
                    'type': 'norm.reply',
                    'id': str(mid_key) if mid_key is not None else None,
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
