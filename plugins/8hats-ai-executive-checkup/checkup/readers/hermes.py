"""Hermes Agent SQLite session history reader adapter (CR-05)."""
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
    _safe_nonneg_int,
    open_sqlite_readonly,
    parse_timestamp,
    person_text,
)

HARNESS_ID = 'hermes'

_FALLBACK_TOOL_MAP = {
    'terminal': 'shell',
    'read_file': 'read',
    'write_file': 'edit/write',
    'patch': 'edit/write',
    'search_files': 'search',
    'web_search': 'web',
    'web_extract': 'web',
}
_FALLBACK_INTERACTIVE_SURFACES = frozenset({'cli', 'tui', 'telegram', 'discord', 'slack'})
_FALLBACK_AUTOMATION_ORIGINATORS = frozenset({'cron', 'gateway'})


def map_tool(name):
    """Map a Hermes Agent tool name to its Checkup category via the compiled registry."""
    if not isinstance(name, str) or not name:
        return 'other'
    entry = registry_loader.harness(HARNESS_ID)
    tmap = ((entry.get('telemetry') or {}).get('tool_map') or {}) if isinstance(entry, dict) else _FALLBACK_TOOL_MAP
    return tmap.get(name, _FALLBACK_TOOL_MAP.get(name, 'other'))


def _automation_originators():
    entry = registry_loader.harness(HARNESS_ID)
    if isinstance(entry, dict):
        items = (entry.get('telemetry') or {}).get('automation_originators')
        if isinstance(items, list):
            return frozenset(s.strip().lower() for s in items if isinstance(s, str) and s.strip())
    return _FALLBACK_AUTOMATION_ORIGINATORS


def _interactive_surfaces():
    entry = registry_loader.harness(HARNESS_ID)
    if isinstance(entry, dict):
        items = (entry.get('telemetry') or {}).get('interactive_surfaces')
        if isinstance(items, list):
            return frozenset(s.strip().lower() for s in items if isinstance(s, str) and s.strip())
    return _FALLBACK_INTERACTIVE_SURFACES


def _hermes_root(home, env=None):
    env = os.environ if env is None else env
    if env.get('HERMES_HOME'):
        return Path(env['HERMES_HOME'])
    return Path(home) / '.hermes'


def discover(home, errors=None):
    """Discover Hermes Agent state.db store, refusing symlinks."""
    root = _hermes_root(home)
    db = root / 'state.db'
    try:
        if root.is_symlink() or db.is_symlink():
            return []
        if stat.S_ISREG(db.lstat().st_mode):
            return [str(db)]
    except OSError as error:
        if errors is not None and not isinstance(error, FileNotFoundError):
            errors.append(getattr(error, 'filename', None) or str(db))
    return []


def _sqlite_session_ids(con):
    tables = {row[0] for row in con.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    ordered = []
    seen = set()
    if 'sessions' in tables:
        scols = {row[1] for row in con.execute('PRAGMA table_info(sessions)')}
        id_col = 'id' if 'id' in scols else ('session_id' if 'session_id' in scols else None)
        if id_col is not None:
            order = f'started_at, {id_col}' if 'started_at' in scols else id_col
            for (sid,) in con.execute(f'SELECT {id_col} FROM sessions ORDER BY {order}').fetchall():
                if isinstance(sid, str) and sid and sid not in seen:
                    seen.add(sid)
                    ordered.append(sid)
    if 'messages' in tables:
        mcols = {row[1] for row in con.execute('PRAGMA table_info(messages)')}
        if 'session_id' in mcols:
            ts_col = 'timestamp' if 'timestamp' in mcols else ('created_at' if 'created_at' in mcols else None)
            order = f'MIN({ts_col}), session_id' if ts_col else 'session_id'
            query = f'SELECT session_id FROM messages WHERE session_id IS NOT NULL GROUP BY session_id ORDER BY {order}'
            for (sid,) in con.execute(query).fetchall():
                if isinstance(sid, str) and sid and sid not in seen:
                    seen.add(sid)
                    ordered.append(sid)
    return ordered


def list_sessions(path):
    """List distinct session IDs in a Hermes Agent state.db store."""
    con = None
    try:
        con = open_sqlite_readonly(path)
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


def native_ids(path, *, session_id=None):
    """Extract candidate native session IDs from a Hermes state.db store."""
    if isinstance(session_id, str) and session_id.strip():
        return {(HARNESS_ID, session_id.strip())}
    try:
        return {(HARNESS_ID, sid) for sid in list_sessions(path)}
    except OSError:
        return set()


def _parse_tool_calls(raw_calls, msg_id):
    if not raw_calls:
        return []
    parsed = raw_calls
    if isinstance(raw_calls, str):
        try:
            parsed = json.loads(raw_calls)
        except ValueError:
            return []
    if not isinstance(parsed, list):
        return []
    calls = []
    for idx, item in enumerate(parsed):
        if not isinstance(item, dict):
            continue
        fn = item.get('function') if isinstance(item.get('function'), dict) else {}
        name = fn.get('name') or item.get('name') or ''
        raw_args = fn.get('arguments') if 'arguments' in fn else (
            item.get('arguments') if 'arguments' in item else item.get('args')
        )
        args = {}
        if isinstance(raw_args, dict):
            args = raw_args
        elif isinstance(raw_args, str) and raw_args.strip():
            try:
                loaded = json.loads(raw_args)
                if isinstance(loaded, dict):
                    args = loaded
            except ValueError:
                args = {}
        cid = item.get('id') or f'{msg_id}:{idx}'
        calls.append({
            'id': str(cid),
            'name': str(name) if isinstance(name, str) else '',
            'args': args,
            'status': None,
        })
    return calls


def _tool_result_error(rmap):
    """Return explicit True/False if a Hermes tool row carries a known status, else None."""
    if 'is_error' in rmap and rmap['is_error'] is not None:
        return bool(rmap['is_error'])
    if 'error' in rmap and rmap['error'] is not None:
        return bool(rmap['error'])
    status = rmap.get('status')
    if isinstance(status, str) and status.strip():
        low = status.strip().lower()
        if low in ('completed', 'success', 'ok', 'done'):
            return False
        if low in ('failed', 'error', 'canceled', 'cancelled'):
            return True
    return None


def _extract_usage(row_map):
    if isinstance(row_map.get('usage'), str):
        try:
            u = json.loads(row_map['usage'])
            if isinstance(u, dict):
                inp = _safe_nonneg_int(u.get('input_tokens') if u.get('input_tokens') is not None else u.get('prompt_tokens'))
                out = _safe_nonneg_int(u.get('output_tokens') if u.get('output_tokens') is not None else u.get('completion_tokens'))
                cr = _safe_nonneg_int(u.get('cache_read_input_tokens'))
                cw = _safe_nonneg_int(u.get('cache_creation_input_tokens'))
                tot = inp + out + cr + cw
                if tot > 0:
                    return {
                        'input_tokens': inp,
                        'output_tokens': out,
                        'cache_read_input_tokens': cr,
                        'cache_creation_input_tokens': cw,
                    }, tot
        except ValueError:
            pass
    inp = _safe_nonneg_int(row_map.get('input_tokens'))
    out = _safe_nonneg_int(row_map.get('output_tokens'))
    if inp or out:
        return {
            'input_tokens': inp,
            'output_tokens': out,
            'cache_read_input_tokens': 0,
            'cache_creation_input_tokens': 0,
        }, inp + out
    tok_count = _safe_nonneg_int(row_map.get('token_count'))
    if tok_count:
        return {
            'input_tokens': 0,
            'output_tokens': tok_count,
            'cache_read_input_tokens': 0,
            'cache_creation_input_tokens': 0,
        }, tok_count
    return None, 0


def read_sessions(path, lo, hi, *, setup_counter_factory=None, health=None, event_window=None, **kwargs):
    """Yield (session_id, NormalizedSessionStream) for each session in a Hermes state.db store."""
    for sid in list_sessions(path):
        counter = setup_counter_factory(sid) if setup_counter_factory is not None else None
        yield sid, read_file(
            path, lo, hi, setup_counter=counter, health=health,
            event_window=event_window, session_id=sid, **kwargs,
        )


def read_file(path, lo, hi, setup_counter=None, health=None, *, au_log=None, event_window=None,
              session_id=None, **kwargs):
    """Read one Hermes Agent session from SQLite state.db into a NormalizedSessionStream."""
    if session_id is not None and (not isinstance(session_id, str) or not session_id.strip()):
        raise ValueError('Hermes session_id must be a non-empty string when provided')
    health = health or au_log or _ReadHealth()
    contains = event_window.contains if event_window else lambda stamp: stamp is not None and lo <= stamp < hi
    con = None
    sess_meta = {}
    msg_rows = []
    select_cols = []
    target_sid = session_id.strip() if isinstance(session_id, str) else None
    try:
        con = open_sqlite_readonly(path, health=health)
        tables = {row[0] for row in con.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        if 'messages' not in tables:
            health.partial = True
            return NormalizedSessionStream('hermes', False, [])

        if target_sid is None:
            sessions = _sqlite_session_ids(con)
            if len(sessions) > 1:
                raise ValueError(
                    f'Multiple sessions ({len(sessions)}) in {Path(path).name}; '
                    'pass session_id=... or use list_sessions()/read_sessions()'
                )
            target_sid = sessions[0] if sessions else None

        if 'sessions' in tables:
            scols = {row[1] for row in con.execute('PRAGMA table_info(sessions)')}
            sid_col = 'id' if 'id' in scols else ('session_id' if 'session_id' in scols else None)
            if sid_col is not None:
                s_select = [sid_col]
                for c in ('model', 'source', 'started_at'):
                    if c in scols:
                        s_select.append(c)
                s_query = f"SELECT {', '.join(s_select)} FROM sessions"
                s_params = ()
                if target_sid is not None:
                    s_query += f' WHERE {sid_col} = ?'
                    s_params = (target_sid,)
                for srow in con.execute(s_query, s_params).fetchall():
                    smap = dict(zip(s_select, srow))
                    sid_val = smap.get(sid_col)
                    if isinstance(sid_val, str) and sid_val:
                        sess_meta[sid_val] = smap

        mcols = {row[1] for row in con.execute('PRAGMA table_info(messages)')}
        if 'role' not in mcols:
            health.partial = True
            return NormalizedSessionStream('hermes', False, [])
        for c in (
            'id', 'session_id', 'role', 'content', 'tool_call_id', 'tool_calls', 'tool_name',
            'timestamp', 'created_at', 'token_count', 'input_tokens', 'output_tokens', 'model', 'usage',
            'is_error', 'error', 'status',
        ):
            if c in mcols:
                select_cols.append(c)

        query = f"SELECT {', '.join(select_cols)} FROM messages"
        params = ()
        if target_sid and 'session_id' in mcols:
            query += ' WHERE session_id = ?'
            params = (target_sid,)
        order_parts = []
        if 'timestamp' in mcols:
            order_parts.append('timestamp')
        elif 'created_at' in mcols:
            order_parts.append('created_at')
        if 'id' in mcols:
            order_parts.append('id')
        if order_parts:
            query += ' ORDER BY ' + ', '.join(order_parts)
        msg_rows = con.execute(query, params).fetchall()
    except OSError as exc:
        if exc.errno == errno.ELOOP:
            raise
        health.partial = True
        return NormalizedSessionStream('hermes', False, [])
    except sqlite3.Error:
        health.partial = True
        return NormalizedSessionStream('hermes', False, [])
    finally:
        if con is not None:
            con.close()

    root_sid = target_sid
    sinfo = sess_meta.get(root_sid, {}) if isinstance(root_sid, str) else {}
    raw_source = sinfo.get('source').strip() if isinstance(sinfo.get('source'), str) and sinfo['source'].strip() else None
    is_automated = raw_source is not None and raw_source.lower() in _automation_originators()
    if is_automated:
        origin = 'automation'
        interactive = False
    else:
        origin = raw_source or 'hermes'
        interactive = True if (raw_source is None or raw_source.lower() in _interactive_surfaces()) else False

    ev = []
    for idx, raw_row in enumerate(msg_rows):
        rmap = dict(zip(select_cols, raw_row))
        sid = rmap.get('session_id')
        if root_sid is None and isinstance(sid, str) and sid:
            root_sid = sid
        row_sinfo = sess_meta.get(sid, sinfo) if isinstance(sid, str) else sinfo
        role = rmap.get('role')
        raw_ts = rmap.get('timestamp') if rmap.get('timestamp') is not None else rmap.get('created_at')
        stamp = parse_timestamp(raw_ts, event_window=event_window)
        if event_window and role in ('user', 'assistant'):
            event_window.observe(stamp)
        if role == 'tool':
            cid = rmap.get('tool_call_id')
            err = _tool_result_error(rmap)
            if cid and err is not None and setup_counter is not None:
                setup_counter.feed({'type': 'norm.result', 'call': str(cid), 'error': err}, stamp, contains(stamp))
            continue

        content = rmap.get('content')
        txt = content if isinstance(content, str) else ''
        if role == 'user':
            person = None if is_automated else person_text(txt)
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
            msg_id = str(rmap.get('id') if rmap.get('id') is not None else idx)
            calls = _parse_tool_calls(rmap.get('tool_calls'), msg_id)
            model = rmap.get('model') or row_sinfo.get('model')
            usage, total = _extract_usage(rmap)
            rec = {
                'type': 'norm.reply',
                'id': msg_id,
                'content': txt,
                'model': model if isinstance(model, str) and model else None,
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

    if setup_counter is not None and root_sid:
        setup_counter.root_id = root_sid
    return NormalizedSessionStream(origin, interactive, ev)
