"""Cursor history reader adapter supporting SQLite state.vscdb and CLI/sidecar JSONL (CR-05)."""
import datetime as dt
import errno
import json
import os
import sqlite3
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
    open_sqlite_readonly,
    parse_timestamp,
    person_text,
)

HARNESS_ID = 'cursor'

_FALLBACK_TOOL_MAP = {
    'run_terminal_cmd': 'shell',
    'run_terminal_command': 'shell',
    'read_file': 'read',
    'edit_file': 'edit/write',
    'write': 'edit/write',
    'search_replace': 'edit/write',
    'grep_search': 'search',
    'codebase_search': 'search',
    'file_search': 'search',
    'list_dir': 'search',
    'web_search': 'web',
    'fetch_url': 'web',
    'todo_write': 'plan/todo',
}


def map_tool(name):
    """Map a Cursor tool name to its Checkup category via the compiled registry."""
    if not isinstance(name, str) or not name:
        return 'other'
    entry = registry_loader.harness(HARNESS_ID)
    tmap = ((entry.get('telemetry') or {}).get('tool_map') or {}) if isinstance(entry, dict) else _FALLBACK_TOOL_MAP
    return tmap.get(name, _FALLBACK_TOOL_MAP.get(name, 'other'))


def _is_sqlite_path(path):
    p = Path(path)
    return p.name == 'state.vscdb' or p.suffix in ('.vscdb', '.db', '.sqlite', '.sqlite3')


def _decode_kv_json(raw):
    if raw is None:
        return None
    if isinstance(raw, (bytes, bytearray)):
        try:
            raw = raw.decode('utf-8')
        except UnicodeDecodeError:
            return None
    if not isinstance(raw, str):
        return None
    try:
        parsed = json.loads(raw)
        return parsed if isinstance(parsed, dict) else None
    except ValueError:
        return None


def _candidate_user_dirs(home, env=None):
    env = os.environ if env is None else env
    raw_list = []
    if env.get('CURSOR_USER_DIR'):
        raw_list.append(Path(env['CURSOR_USER_DIR']))
    h = Path(home)
    raw_list.append(h / 'Library' / 'Application Support' / 'Cursor' / 'User')
    if env.get('XDG_CONFIG_HOME'):
        raw_list.append(Path(env['XDG_CONFIG_HOME']) / 'Cursor' / 'User')
    raw_list.append(h / '.config' / 'Cursor' / 'User')
    if env.get('APPDATA'):
        raw_list.append(Path(env['APPDATA']) / 'Cursor' / 'User')
    raw_list.append(h / 'AppData' / 'Roaming' / 'Cursor' / 'User')

    dirs = []
    seen = set()
    for candidate in raw_list:
        try:
            if candidate.is_symlink():
                continue
            st = candidate.lstat()
            if not stat.S_ISDIR(st.st_mode):
                continue
            key = (st.st_dev, st.st_ino)
            if key not in seen:
                seen.add(key)
                dirs.append(candidate)
        except OSError:
            continue
    return dirs


def _cursor_home(home, env=None):
    env = os.environ if env is None else env
    if env.get('CURSOR_HOME'):
        return Path(env['CURSOR_HOME'])
    return Path(home) / '.cursor'


def _sqlite_session_ids(con):
    tables = {row[0] for row in con.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    if 'cursorDiskKV' not in tables:
        return []
    cols = {row[1] for row in con.execute('PRAGMA table_info(cursorDiskKV)')}
    if 'key' not in cols:
        return []

    has_value = 'value' in cols
    ranked = {}
    if has_value:
        rows = con.execute(
            "SELECT key, value FROM cursorDiskKV WHERE key >= 'composerData:' AND key < 'composerData;'"
        ).fetchall()
    else:
        rows = [
            (k, None) for (k,) in con.execute(
                "SELECT key FROM cursorDiskKV WHERE key >= 'composerData:' AND key < 'composerData;'"
            ).fetchall()
        ]
    for key, val in rows:
        if not isinstance(key, str) or not key.startswith('composerData:'):
            continue
        cid = key[len('composerData:'):]
        if not cid:
            continue
        doc = _decode_kv_json(val) if has_value else None
        stamp = parse_timestamp(doc.get('createdAt') or doc.get('lastUpdatedAt')) if isinstance(doc, dict) else None
        ranked[cid] = stamp

    for (key,) in con.execute(
        "SELECT key FROM cursorDiskKV WHERE key >= 'bubbleId:' AND key < 'bubbleId;'"
    ).fetchall():
        if not isinstance(key, str) or not key.startswith('bubbleId:'):
            continue
        parts = key.split(':', 2)
        if len(parts) >= 2 and parts[1] and parts[1] not in ranked:
            ranked[parts[1]] = None

    max_dt = dt.datetime.max.replace(tzinfo=dt.timezone.utc)
    return [cid for cid, _ in sorted(ranked.items(), key=lambda kv: (kv[1] or max_dt, kv[0]))]


def _jsonl_session_id(path):
    p = Path(path)
    try:
        with _open_nofollow(p) as fh:
            for raw in fh:
                if not raw.strip():
                    continue
                try:
                    row = json.loads(raw)
                except ValueError:
                    break
                if isinstance(row, dict):
                    for k in ('composerId', 'sessionId', 'session_id', 'id'):
                        v = row.get(k)
                        if isinstance(v, str) and v.strip():
                            return v.strip()
                break
    except OSError:
        pass
    return p.stem


def list_sessions(path):
    """List distinct session IDs in a Cursor state.vscdb store or JSONL transcript."""
    p = Path(path)
    if _is_sqlite_path(p):
        con = None
        try:
            con = open_sqlite_readonly(p)
            return _sqlite_session_ids(con)
        except OSError as exc:
            if exc.errno == errno.ELOOP:
                raise
            return []
        except sqlite3.Error:
            return []
        finally:
            if con is not None:
                con.close()
    if p.is_symlink() or p.parent.is_symlink():
        raise OSError(errno.ELOOP, 'Refusing symlink', str(p))
    try:
        if not stat.S_ISREG(p.lstat().st_mode):
            return []
    except OSError:
        return []
    return [_jsonl_session_id(p)]


def discover(home, errors=None):
    """Discover Cursor state.vscdb DBs and non-overlapping CLI/sidecar JSONL transcripts, refusing symlinks."""
    env = os.environ
    db_files = []
    jsonl_files = []
    seen_files = set()

    def record_file(path_obj, bucket):
        try:
            if path_obj.is_symlink() or path_obj.parent.is_symlink():
                return False
            st = path_obj.lstat()
            if not stat.S_ISREG(st.st_mode):
                return False
            key = (st.st_dev, st.st_ino) if st.st_ino else str(path_obj)
            if key not in seen_files:
                seen_files.add(key)
                bucket.append(str(path_obj))
                return True
        except OSError as error:
            if errors is not None and not isinstance(error, FileNotFoundError):
                errors.append(getattr(error, 'filename', None) or str(path_obj))
        return False

    for user_dir in _candidate_user_dirs(home, env):
        gs_dir = user_dir / 'globalStorage'
        try:
            if gs_dir.is_symlink() or not stat.S_ISDIR(gs_dir.lstat().st_mode):
                continue
        except OSError:
            continue
        record_file(gs_dir / 'state.vscdb', db_files)

    db_session_ids = set()
    for db_path in db_files:
        try:
            db_session_ids.update(list_sessions(db_path))
        except OSError:
            continue

    chome = _cursor_home(home, env)
    try:
        if not chome.is_symlink() and stat.S_ISDIR(chome.lstat().st_mode):
            # 1. ~/.cursor/projects/*/agent-transcripts/*.jsonl
            proj_dir = chome / 'projects'
            if not proj_dir.is_symlink() and proj_dir.exists() and stat.S_ISDIR(proj_dir.lstat().st_mode):
                with os.scandir(proj_dir) as proj_entries:
                    for pe in sorted(proj_entries, key=lambda e: e.name):
                        if pe.name.startswith('.') or pe.is_symlink() or not pe.is_dir(follow_symlinks=False):
                            continue
                        tr_dir = Path(pe.path) / 'agent-transcripts'
                        try:
                            if tr_dir.is_symlink() or not stat.S_ISDIR(tr_dir.lstat().st_mode):
                                continue
                            with os.scandir(tr_dir) as tr_entries:
                                for te in sorted(tr_entries, key=lambda e: e.name):
                                    if te.name.startswith('.') or not te.name.endswith('.jsonl'):
                                        continue
                                    if te.is_symlink() or not te.is_file(follow_symlinks=False):
                                        continue
                                    p_obj = Path(te.path)
                                    if p_obj.stem in db_session_ids or _jsonl_session_id(p_obj) in db_session_ids:
                                        continue
                                    record_file(p_obj, jsonl_files)
                        except OSError as error:
                            if errors is not None and not isinstance(error, FileNotFoundError):
                                errors.append(getattr(error, 'filename', None) or str(tr_dir))

            # 2. ~/.cursor/chats/*.jsonl
            chats_dir = chome / 'chats'
            if not chats_dir.is_symlink() and chats_dir.exists() and stat.S_ISDIR(chats_dir.lstat().st_mode):
                with os.scandir(chats_dir) as chat_entries:
                    for ce in sorted(chat_entries, key=lambda e: e.name):
                        if ce.name.startswith('.') or not ce.name.endswith('.jsonl'):
                            continue
                        if ce.is_symlink() or not ce.is_file(follow_symlinks=False):
                            continue
                        p_obj = Path(ce.path)
                        if p_obj.stem in db_session_ids or _jsonl_session_id(p_obj) in db_session_ids:
                            continue
                        record_file(p_obj, jsonl_files)
    except OSError as error:
        if errors is not None and not isinstance(error, FileNotFoundError):
            errors.append(getattr(error, 'filename', None) or str(chome))

    return db_files + jsonl_files


def native_ids(path, *, session_id=None):
    """Extract candidate native session IDs from a Cursor state.vscdb store or JSONL file."""
    if isinstance(session_id, str) and session_id.strip():
        return {(HARNESS_ID, session_id.strip())}
    p = Path(path)
    if _is_sqlite_path(p):
        try:
            return {(HARNESS_ID, sid) for sid in list_sessions(p)}
        except OSError:
            return set()
    return default_native_ids(p, HARNESS_ID)


def _extract_usage(raw):
    if not isinstance(raw, dict):
        return None, 0
    inp = _safe_nonneg_int(
        raw.get('inputTokens') if raw.get('inputTokens') is not None else (
            raw.get('input_tokens') if raw.get('input_tokens') is not None else raw.get('input')
        )
    )
    out = _safe_nonneg_int(
        raw.get('outputTokens') if raw.get('outputTokens') is not None else (
            raw.get('output_tokens') if raw.get('output_tokens') is not None else raw.get('output')
        )
    )
    cache_read = _safe_nonneg_int(
        raw.get('cacheReadTokens') if raw.get('cacheReadTokens') is not None else (
            raw.get('cache_read_input_tokens') if raw.get('cache_read_input_tokens') is not None else raw.get('cacheRead')
        )
    )
    cache_write = _safe_nonneg_int(
        raw.get('cacheWriteTokens') if raw.get('cacheWriteTokens') is not None else (
            raw.get('cache_creation_input_tokens') if raw.get('cache_creation_input_tokens') is not None else raw.get('cacheWrite')
        )
    )
    total = inp + out + cache_read + cache_write
    if total == 0 and not any(
        raw.get(k) is not None for k in ('inputTokens', 'outputTokens', 'input_tokens', 'output_tokens', 'input', 'output')
    ):
        return None, 0
    return {
        'input_tokens': inp,
        'output_tokens': out,
        'cache_read_input_tokens': cache_read,
        'cache_creation_input_tokens': cache_write,
    }, total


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


def _extract_bubble_calls(bubble, bubble_id):
    calls = []
    tfd = bubble.get('toolFormerData')
    if isinstance(tfd, dict):
        name = tfd.get('name') or tfd.get('toolName') or ''
        cid = tfd.get('toolCallId') or tfd.get('id') or f'{bubble_id}:0'
        args = _parse_args(tfd.get('params') if 'params' in tfd else tfd.get('rawArgs'))
        status = _norm_status(tfd.get('status'))
        if name or cid:
            calls.append({
                'id': str(cid),
                'name': str(name) if isinstance(name, str) else '',
                'args': args,
                'status': status,
            })
    raw_calls = bubble.get('toolCalls') or bubble.get('tool_calls')
    if isinstance(raw_calls, list):
        for idx, item in enumerate(raw_calls):
            if not isinstance(item, dict):
                continue
            fn = item.get('function') if isinstance(item.get('function'), dict) else {}
            name = fn.get('name') or item.get('name') or ''
            cid = item.get('id') or item.get('toolCallId') or f'{bubble_id}:tc:{idx}'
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


def _extract_content_blocks(content):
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
        elif btype in ('tool_use', 'toolCall', 'tool-call'):
            cid = block.get('id') or f'call-{idx}'
            name = block.get('name') or ''
            args = _parse_args(block.get('input') if 'input' in block else block.get('arguments'))
            calls.append({
                'id': str(cid),
                'name': str(name) if isinstance(name, str) else '',
                'args': args,
                'status': _norm_status(block.get('status')),
            })
    return '\n'.join(t for t in texts if t), calls


def _extract_model(obj, default_model=None):
    minfo = obj.get('modelInfo')
    if isinstance(minfo, dict):
        mname = minfo.get('modelName') or minfo.get('model') or minfo.get('id')
        if isinstance(mname, str) and mname:
            return mname
    for k in ('modelName', 'model', 'modelId', 'model_id'):
        val = obj.get(k)
        if isinstance(val, str) and val:
            return val
    return default_model


def _read_sqlite(path, lo, hi, setup_counter, health, au_log, event_window, session_id):
    if session_id is not None and (not isinstance(session_id, str) or not session_id.strip()):
        raise ValueError('Cursor session_id must be a non-empty string when provided')
    contains = event_window.contains if event_window else lambda stamp: stamp is not None and lo <= stamp < hi
    con = None
    composer_doc = None
    bubbles_by_id = {}
    target_sid = session_id.strip() if isinstance(session_id, str) else None
    try:
        con = open_sqlite_readonly(path, health=health)
        tables = {row[0] for row in con.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        if 'cursorDiskKV' not in tables:
            health.partial = True
            return NormalizedSessionStream('cursor-ide', False, [])
        cols = {row[1] for row in con.execute('PRAGMA table_info(cursorDiskKV)')}
        if 'key' not in cols or 'value' not in cols:
            health.partial = True
            return NormalizedSessionStream('cursor-ide', False, [])

        if target_sid is None:
            sessions = _sqlite_session_ids(con)
            if len(sessions) > 1:
                raise ValueError(
                    f'Multiple sessions ({len(sessions)}) in {Path(path).name}; '
                    'pass session_id=... or use list_sessions()/read_sessions()'
                )
            target_sid = sessions[0] if sessions else None

        if target_sid is None:
            return NormalizedSessionStream('cursor-ide', True, [])

        comp_row = con.execute(
            'SELECT value FROM cursorDiskKV WHERE key = ?', (f'composerData:{target_sid}',)
        ).fetchone()
        if comp_row is not None:
            composer_doc = _decode_kv_json(comp_row[0])
            if composer_doc is None:
                health.partial = True

        prefix = f'bubbleId:{target_sid}:'
        upper = f'bubbleId:{target_sid};'
        for key, raw_val in con.execute(
            'SELECT key, value FROM cursorDiskKV WHERE key >= ? AND key < ? ORDER BY key',
            (prefix, upper),
        ).fetchall():
            if not isinstance(key, str) or not key.startswith(prefix):
                continue
            bid = key[len(prefix):]
            bdoc = _decode_kv_json(raw_val)
            if bdoc is None:
                health.partial = True
                continue
            bubbles_by_id[bid] = bdoc
    except OSError as exc:
        if exc.errno == errno.ELOOP:
            raise
        health.partial = True
        return NormalizedSessionStream('cursor-ide', False, [])
    except sqlite3.Error:
        health.partial = True
        return NormalizedSessionStream('cursor-ide', False, [])
    finally:
        if con is not None:
            con.close()

    ordered_bubbles = []
    if bubbles_by_id:
        seen_bids = set()
        headers = composer_doc.get('fullConversationHeadersOnly') if isinstance(composer_doc, dict) else None
        if isinstance(headers, list):
            for hdr in headers:
                if not isinstance(hdr, dict):
                    continue
                bid = hdr.get('bubbleId')
                if isinstance(bid, str) and bid in bubbles_by_id and bid not in seen_bids:
                    seen_bids.add(bid)
                    ordered_bubbles.append((bid, bubbles_by_id[bid]))
        remaining = [(bid, bdoc) for bid, bdoc in bubbles_by_id.items() if bid not in seen_bids]
        min_dt = dt.datetime.min.replace(tzinfo=dt.timezone.utc)
        remaining.sort(key=lambda kv: (parse_timestamp(kv[1].get('createdAt') or kv[1].get('timestamp')) or min_dt, kv[0]))
        ordered_bubbles.extend(remaining)
    elif isinstance(composer_doc, dict) and isinstance(composer_doc.get('conversation'), list):
        for idx, item in enumerate(composer_doc['conversation']):
            if isinstance(item, dict):
                bid = str(item.get('bubbleId') or item.get('id') or f'conv-{idx}')
                ordered_bubbles.append((bid, item))

    default_model = None
    composer_ts = None
    if isinstance(composer_doc, dict):
        mcfg = composer_doc.get('modelConfig')
        if isinstance(mcfg, dict) and isinstance(mcfg.get('modelName'), str) and mcfg['modelName']:
            default_model = mcfg['modelName']
        else:
            default_model = _extract_model(composer_doc)
        composer_ts = composer_doc.get('createdAt') or composer_doc.get('lastUpdatedAt')

    if setup_counter is not None and target_sid:
        setup_counter.root_id = target_sid

    ev = []
    for bid, bubble in ordered_bubbles:
        btype = bubble.get('type')
        role = bubble.get('role')
        if role not in ('user', 'assistant'):
            if btype == 1:
                role = 'user'
            elif btype == 2:
                role = 'assistant'
            else:
                continue
        stamp = parse_timestamp(bubble.get('createdAt') or bubble.get('timestamp') or composer_ts, event_window=event_window)
        if event_window:
            event_window.observe(stamp)
        raw_text = bubble.get('text') if isinstance(bubble.get('text'), str) else (
            bubble.get('rawText') if isinstance(bubble.get('rawText'), str) else ''
        )
        content_txt, content_calls = _extract_content_blocks(bubble.get('content'))
        txt = raw_text or content_txt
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
            calls = _extract_bubble_calls(bubble, bid) + content_calls
            model = _extract_model(bubble, default_model)
            usage, total = _extract_usage(bubble.get('tokenCount') or bubble.get('usage') or bubble.get('tokens'))
            rec = {
                'type': 'norm.reply',
                'id': bid,
                'content': txt,
                'model': model,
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
    return NormalizedSessionStream('cursor-ide', True, ev)


def _read_jsonl(path, lo, hi, setup_counter, health, au_log, event_window):
    contains = event_window.contains if event_window else lambda stamp: stamp is not None and lo <= stamp < hi
    ev = []
    current_model = None
    with _open_nofollow(path) as fh:
        for idx, (_, row) in enumerate(_records(fh, health, lo, hi, event_window)):
            rtype = row.get('type')
            if rtype in ('session', 'session_meta'):
                if setup_counter is not None:
                    sid = row.get('composerId') or row.get('sessionId') or row.get('session_id') or row.get('id')
                    if isinstance(sid, str) and sid:
                        setup_counter.root_id = sid
                m = _extract_model(row)
                if m:
                    current_model = m
                continue
            msg = row.get('message') if isinstance(row.get('message'), dict) else row
            role = msg.get('role') or row.get('role') or (rtype if rtype in ('user', 'assistant') else None)
            if role not in ('user', 'assistant'):
                continue
            stamp = parse_timestamp(
                row.get('timestamp') or row.get('createdAt') or msg.get('timestamp') or msg.get('createdAt'),
                event_window=event_window,
            )
            if event_window:
                event_window.observe(stamp)
            txt, content_calls = _extract_content_blocks(msg.get('content'))
            if not txt and isinstance(msg.get('text'), str):
                txt = msg['text']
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
                mid = str(row.get('id') or msg.get('id') or idx)
                calls = _extract_bubble_calls(msg, mid) + content_calls
                model = _extract_model(msg, _extract_model(row, current_model))
                if model:
                    current_model = model
                usage, total = _extract_usage(
                    msg.get('usage') or msg.get('tokenCount') or msg.get('tokens') or row.get('usage')
                )
                rec = {
                    'type': 'norm.reply',
                    'id': mid,
                    'content': txt,
                    'model': model,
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
    return NormalizedSessionStream('cursor-cli', True, ev)


def read_sessions(path, lo, hi, *, setup_counter_factory=None, health=None, event_window=None, **kwargs):
    """Yield (session_id, NormalizedSessionStream) for each session in a Cursor store."""
    for sid in list_sessions(path):
        counter = setup_counter_factory(sid) if setup_counter_factory is not None else None
        yield sid, read_file(
            path, lo, hi, setup_counter=counter, health=health,
            event_window=event_window, session_id=sid, **kwargs,
        )


def read_file(path, lo, hi, setup_counter=None, health=None, *, au_log=None, event_window=None,
              session_id=None, **kwargs):
    """Read one Cursor SQLite session or JSONL transcript into a NormalizedSessionStream."""
    health = health or au_log or _ReadHealth()
    p = Path(path)
    if _is_sqlite_path(p):
        return _read_sqlite(p, lo, hi, setup_counter, health, au_log, event_window, session_id)
    return _read_jsonl(p, lo, hi, setup_counter, health, au_log, event_window)
