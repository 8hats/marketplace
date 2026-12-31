"""OpenCode history reader adapter supporting SQLite and legacy JSON storage (CR-05)."""
import datetime as dt
import errno
import json
import os
import shutil
import sqlite3
import tempfile
from contextlib import closing, contextmanager, nullcontext
import stat
from pathlib import Path

import registry_loader
from readers._common import (
    NormalizedSessionStream,
    _ReadHealth,
    _open_nofollow,
    _safe_nonneg_int,
    default_native_ids,
    is_safe_id,
    open_sqlite_readonly,
    parse_timestamp,
    person_text,
)

HARNESS_ID = 'opencode'

_FALLBACK_TOOL_MAP = {
    'bash': 'shell',
    'read': 'read',
    'edit': 'edit/write',
    'write': 'edit/write',
    'grep': 'search',
    'glob': 'search',
    'webfetch': 'web',
    'todowrite': 'plan/todo',
}


def map_tool(name):
    """Map an OpenCode tool name to its Checkup category via the compiled registry."""
    if not isinstance(name, str) or not name:
        return 'other'
    entry = registry_loader.harness(HARNESS_ID)
    tmap = ((entry.get('telemetry') or {}).get('tool_map') or {}) if isinstance(entry, dict) else _FALLBACK_TOOL_MAP
    return tmap.get(name, _FALLBACK_TOOL_MAP.get(name, 'other'))


def _is_sqlite_path(path):
    p = Path(path)
    override = os.environ.get('OPENCODE_DB')
    if override and override != ':memory:':
        custom = Path(override)
        if p == custom or (not custom.is_absolute() and p.name == custom.name):
            return True
    return p.name == 'opencode.db' or p.suffix in ('.db', '.sqlite', '.sqlite3')


def _data_locations(home, env):
    for key in ('OPENCODE_DATA_DIR', 'OPENCODE_DATA'):
        if env.get(key):
            yield Path(env[key]), Path()
    if env.get('XDG_DATA_HOME'):
        yield Path(env['XDG_DATA_HOME']), Path('opencode')
    yield Path(home or env.get('USERPROFILE') or env['HOME']), Path('.local/share/opencode')


def _data_roots(home, env):
    for base, relative in _data_locations(home, env):
        yield base / relative


def _candidate_roots(home, env=None):
    env = os.environ if env is None else env
    roots = []
    seen = set()
    for base, relative in _data_locations(home, env):
        try:
            # Ancestors above the configured base may be links (macOS /var).
            # Never follow one in the history tree itself.
            if not base.is_absolute() or base.is_symlink():
                continue
            candidate = base.resolve() / relative
            if candidate.resolve() != candidate:
                continue
            st = candidate.lstat()
            if not stat.S_ISDIR(st.st_mode):
                continue
            key = (st.st_dev, st.st_ino)
            if key not in seen:
                seen.add(key)
                roots.append(candidate)
        except (OSError, RuntimeError):
            continue
    return roots


def _read_json_nofollow(path):
    with _open_nofollow(path) as fh:
        return json.loads(fh.read().decode('utf-8'))


def _columns(con, table):
    return {row[1] for row in con.execute(f'PRAGMA table_info({table})')}


def _sqlite_session_ids(con):
    tables = {row[0] for row in con.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    ordered = {}
    for sessions, messages in (('session_v2', 'session_message'), ('session', 'message')):
        if sessions in tables:
            cols = _columns(con, sessions)
            if 'id' in cols:
                order = 'time_created, id' if 'time_created' in cols else 'id'
                for (sid,) in con.execute(f'SELECT id FROM {sessions} ORDER BY {order}'):
                    if isinstance(sid, str) and sid:
                        ordered[sid] = None
        if messages in tables:
            cols = _columns(con, messages)
            if 'session_id' in cols:
                order = 'MIN(time_created), session_id' if 'time_created' in cols else 'session_id'
                query = f'SELECT session_id FROM {messages} GROUP BY session_id ORDER BY {order}'
                for (sid,) in con.execute(query):
                    if isinstance(sid, str) and sid:
                        ordered[sid] = None
    return list(ordered)


def _db_state(path):
    """Capture identity and change markers without following any sidecar links."""
    state = {}
    for suffix in ('', '-wal', '-shm'):
        file = Path(f'{path}{suffix}')
        try:
            st = file.lstat()
        except FileNotFoundError:
            if not suffix:
                raise
            continue
        if stat.S_ISLNK(st.st_mode):
            raise OSError(errno.ELOOP, 'Refusing symlink', str(file))
        if not stat.S_ISREG(st.st_mode):
            raise OSError(errno.EINVAL, 'Not a regular file', str(file))
        state[suffix] = (st.st_dev, st.st_ino, st.st_size, st.st_mtime_ns, st.st_ctime_ns)
    return state


@contextmanager
def _open_db(path, health=None):
    # Even mode=ro can update SQLite read marks in the live shared-memory
    # index. Give SQLite a private index and the matching committed WAL.
    path = Path(path)
    for parent in path.parents:
        if parent.is_symlink():
            raise OSError(errno.ELOOP, 'Refusing symlink', str(parent))
    for _ in range(3):
        before = _db_state(path)
        if len(before) == 1:
            with closing(open_sqlite_readonly(path, health=health, check_sidecars=True)) as con:
                yield con
            return
        with tempfile.TemporaryDirectory() as tmp:
            db = Path(tmp) / 'opencode.db'
            try:
                for suffix in ('', '-wal'):
                    if suffix in before:
                        target = Path(f'{db}{suffix}')
                        with _open_nofollow(Path(f'{path}{suffix}')) as src, target.open('xb') as dst:
                            shutil.copyfileobj(src, dst)
            except FileNotFoundError:
                continue
            if before != _db_state(path):
                continue
            with closing(open_sqlite_readonly(db, health=health, check_sidecars=True)) as con:
                yield con
            return
    raise sqlite3.OperationalError('OpenCode database changed during snapshot')


def list_sessions(path):
    """List distinct session IDs in an OpenCode SQLite database or legacy session JSON file."""
    p = Path(path)
    if _is_sqlite_path(p):
        try:
            with _open_db(p) as con:
                return _sqlite_session_ids(con)
        except OSError as exc:
            if exc.errno == errno.ELOOP:
                raise
            return []
        except sqlite3.Error:
            return []
    try:
        doc = _read_json_nofollow(p)
    except OSError as exc:
        if exc.errno == errno.ELOOP:
            raise
        return []
    except (ValueError, UnicodeDecodeError):
        return []
    if not isinstance(doc, dict):
        return []
    raw_sid = doc['id'] if 'id' in doc else p.stem
    return [raw_sid] if is_safe_id(raw_sid) else []


def _legacy_session_id(path):
    p = Path(path)
    try:
        doc = _read_json_nofollow(p)
        if isinstance(doc, dict) and isinstance(doc.get('id'), str) and doc['id']:
            return doc['id']
    except (OSError, ValueError, UnicodeDecodeError):
        pass
    return p.stem


def discover(home, errors=None):
    """Discover OpenCode SQLite DBs and non-migrated legacy flat-JSON session files, refusing symlinks."""
    env = os.environ
    db_files = []
    legacy_files = []
    seen_files = set()

    def record_file(path_obj, bucket):
        try:
            if path_obj.is_symlink() or any(parent.is_symlink() for parent in path_obj.parents):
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

    import history_sources as sources
    pinned = sources.CURRENT.get() is not None
    selected = sources.selected('opencode', errors) if pinned else []
    override = None if pinned else env.get('OPENCODE_DB')
    if override and override != ':memory:':
        custom = Path(override)
        if not custom.is_absolute():
            custom = next(_data_roots(home, env)) / custom
        record_file(Path(os.path.normpath(custom)), db_files)

    roots = _candidate_roots(home, env) if not pinned else []
    for path in selected:
        if path.name == 'opencode.db':
            record_file(path, db_files)
    for root in roots:
        record_file(root / 'opencode.db', db_files)
        if env.get('OPENCODE_DISABLE_CHANNEL_DB') not in ('1', 'true'):
            for channel in sorted(root.glob('opencode-?*.db')):
                record_file(channel, db_files)

    db_session_ids = set()
    for db_path in db_files:
        try:
            db_session_ids.update(list_sessions(db_path))
        except OSError:
            continue

    if pinned:
        roots = [path.parent.parent for path in selected if path.name == 'session']
    for root in roots:
        storage_root = root / 'storage'
        sess_root = storage_root / 'session'
        try:
            if storage_root.is_symlink() or not stat.S_ISDIR(storage_root.lstat().st_mode):
                continue
            if sess_root.is_symlink() or not stat.S_ISDIR(sess_root.lstat().st_mode):
                continue
            with os.scandir(sess_root) as top_entries:
                for entry in sorted(top_entries, key=lambda e: e.name):
                    if entry.name.startswith('.') or entry.is_symlink() or sources.excluded(entry.path):
                        continue
                    try:
                        if entry.is_file(follow_symlinks=False) and entry.name.endswith('.json'):
                            p_obj = Path(entry.path)
                            if not sources.excluded(p_obj) and _legacy_session_id(p_obj) not in db_session_ids:
                                record_file(p_obj, legacy_files)
                        elif entry.is_dir(follow_symlinks=False):
                            with os.scandir(entry.path) as sub_entries:
                                for sub in sorted(sub_entries, key=lambda e: e.name):
                                    if sub.name.startswith('.') or sub.is_symlink():
                                        continue
                                    if sub.is_file(follow_symlinks=False) and sub.name.endswith('.json'):
                                        p_obj = Path(sub.path)
                                        if not sources.excluded(p_obj) and _legacy_session_id(p_obj) not in db_session_ids:
                                            record_file(p_obj, legacy_files)
                    except OSError as error:
                        if errors is not None and not isinstance(error, FileNotFoundError):
                            errors.append(getattr(error, 'filename', None) or entry.path)
        except OSError as error:
            if errors is not None and not isinstance(error, FileNotFoundError):
                errors.append(getattr(error, 'filename', None) or str(sess_root))
    return db_files + legacy_files


def session_entries(files, errors):
    """Keep one private snapshot open while the scanner creates a counter for each session."""
    for path in files:
        if not _is_sqlite_path(path):
            yield path, None, None
            continue
        try:
            with _open_db(path) as con:
                for sid in _sqlite_session_ids(con):
                    yield path, sid, con
        except (OSError, sqlite3.Error):
            errors.append(path)


def native_ids(path, *, session_id=None):
    """Extract candidate native session IDs from an OpenCode SQLite DB or legacy session file."""
    if isinstance(session_id, str) and session_id.strip():
        return {(HARNESS_ID, session_id.strip())}
    p = Path(path)
    if _is_sqlite_path(p):
        try:
            return {(HARNESS_ID, sid) for sid in list_sessions(p)}
        except OSError:
            return set()
    return default_native_ids(p, HARNESS_ID)


def _extract_model(msg_data):
    model = msg_data.get('modelID') or msg_data.get('model_id')
    if isinstance(model, str) and model:
        return model
    m_obj = msg_data.get('model')
    if isinstance(m_obj, str) and m_obj:
        return m_obj
    if isinstance(m_obj, dict):
        mid = m_obj.get('modelID') or m_obj.get('id') or m_obj.get('model_id')
        if isinstance(mid, str) and mid:
            return mid
    return None


def _extract_usage(toks):
    if not isinstance(toks, dict):
        return None, 0
    cache = toks.get('cache') if isinstance(toks.get('cache'), dict) else {}
    inp = _safe_nonneg_int(toks.get('input') if toks.get('input') is not None else toks.get('input_tokens'))
    out = _safe_nonneg_int(toks.get('output') if toks.get('output') is not None else toks.get('output_tokens'))
    reasoning = _safe_nonneg_int(toks.get('reasoning'))
    cache_read = _safe_nonneg_int(
        cache.get('read') if cache.get('read') is not None else toks.get('cache_read_input_tokens')
    )
    cache_write = _safe_nonneg_int(
        cache.get('write') if cache.get('write') is not None else toks.get('cache_creation_input_tokens')
    )
    total = inp + out + reasoning + cache_read + cache_write
    if total == 0 and not any(
        toks.get(k) is not None for k in ('input', 'output', 'input_tokens', 'output_tokens', 'reasoning')
    ):
        return None, 0
    usage = {
        'input_tokens': inp,
        'output_tokens': out + reasoning,
        'cache_read_input_tokens': cache_read,
        'cache_creation_input_tokens': cache_write,
    }
    return usage, total


def _extract_parts(parts):
    texts = []
    calls = []
    step_usage = None
    step_total = 0
    for idx, part in enumerate(parts):
        if not isinstance(part, dict):
            continue
        ptype = part.get('type')
        if ptype == 'text' and isinstance(part.get('text'), str):
            texts.append(part['text'])
        elif ptype in ('tool', 'tool-invocation', 'tool_use'):
            tname = part.get('tool') or part.get('toolName') or part.get('name') or ''
            cid = part.get('callID') or part.get('callId') or part.get('id') or f'call-{idx}'
            state = part.get('state') if isinstance(part.get('state'), dict) else {}
            args = state.get('input') if isinstance(state.get('input'), dict) else (
                part.get('input') if isinstance(part.get('input'), dict) else {}
            )
            status = state.get('status') or part.get('status')
            if status in ('done', 'success'):
                status = 'completed'
            calls.append({
                'id': str(cid),
                'name': str(tname) if isinstance(tname, str) else '',
                'args': args,
                'status': status if isinstance(status, str) else None,
            })
        elif ptype == 'step-finish' and isinstance(part.get('tokens'), dict):
            u, tot = _extract_usage(part['tokens'])
            if u is not None:
                step_usage = u
                step_total = tot
    return '\n'.join(t for t in texts if t), calls, step_usage, step_total


def _emit_messages(messages, parts_by_msg, lo, hi, setup_counter, au_log, event_window):
    contains = event_window.contains if event_window else lambda stamp: stamp is not None and lo <= stamp < hi
    ev = []
    for msg in messages:
        role = msg.get('role')
        stamp = parse_timestamp(msg.get('timestamp'), event_window=event_window)
        if event_window and role in ('user', 'assistant'):
            event_window.observe(stamp)
        parts = parts_by_msg.get(msg['id'], [])
        part_text, calls, step_usage, step_total = _extract_parts(parts)
        raw_text = msg.get('text') or ''
        txt = part_text or (raw_text if isinstance(raw_text, str) else '')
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
            usage, total = _extract_usage(msg.get('tokens'))
            if usage is None and step_usage is not None:
                usage, total = step_usage, step_total
            rec = {
                'type': 'norm.reply',
                'id': msg['id'],
                'content': txt,
                'model': msg.get('model'),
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
    return ev


def _payload(raw, health):
    try:
        obj = json.loads(raw)
        if isinstance(obj, dict):
            return obj
    except (TypeError, ValueError):
        pass
    health.partial = True
    return {}


def _read_v2(con, tables, sid, health):
    cols = _columns(con, 'session_message')
    if not {'id', 'session_id', 'type', 'data'} <= cols:
        raise sqlite3.DatabaseError('Incomplete OpenCode session_message schema')
    created = 'time_created' if 'time_created' in cols else 'NULL'
    order = 'time_created, id' if 'time_created' in cols else 'id'
    if 'seq' in cols:
        order = 'seq, id'
    query = (f'SELECT id, type, {created}, data FROM session_message '
             f'WHERE session_id = ? ORDER BY {order}')
    messages = []
    inline = {}
    for mid, role, stamp, raw in con.execute(query, (sid,)):
        if role not in ('user', 'assistant'):
            continue
        data = _payload(raw, health)
        if not isinstance(mid, str) or not mid:
            health.partial = True
            continue
        times = data.get('time')
        created_at = times.get('created') if isinstance(times, dict) else None
        messages.append({
            'id': mid, 'role': role, 'timestamp': created_at or stamp,
            # Failed steps still feed one norm.reply. Error bodies and tool
            # results are not assistant text, even when there is no usage.
            'text': data.get('text', '') if role == 'user' else '',
            'model': _extract_model(data),
            'tokens': data.get('tokens'),
        })
        if role == 'assistant':
            content = data.get('content')
            inline[mid] = content if isinstance(content, list) else []

    parts = {mid: [] for mid in inline}
    if inline and 'session_part' in tables:
        cols = _columns(con, 'session_part')
        if not {'message_id', 'data'} <= cols:
            raise sqlite3.DatabaseError('Incomplete OpenCode session_part schema')
        kind = 'type' if 'type' in cols else 'NULL'
        call = 'call_id' if 'call_id' in cols else 'NULL'
        order = 'time_created, rowid' if 'time_created' in cols else 'rowid'
        if 'ordinal' in cols:
            order = 'ordinal'
        query = f'SELECT message_id, {kind}, {call}, data FROM session_part'
        params = ()
        if 'session_id' in cols:
            query += ' WHERE session_id = ?'
            params = (sid,)
        for mid, ptype, call_id, raw in con.execute(query + f' ORDER BY message_id, {order}', params):
            if mid not in parts:
                continue
            part = _payload(raw, health)
            if ptype is not None:
                part['type'] = ptype
            if call_id:
                part.setdefault('id', call_id)
            if part.get('type') in ('text', 'tool'):
                parts[mid].append(part)
    for mid, content in inline.items():
        parts[mid].extend(item for item in content
                          if isinstance(item, dict) and item.get('type') in ('text', 'tool'))
    return messages, parts


def _read_v1(con, tables, target_sid, health):
    if 'message' not in tables:
        raise sqlite3.DatabaseError('Incomplete OpenCode message schema')
    msg_cols = {row[1] for row in con.execute('PRAGMA table_info(message)')}
    if 'id' not in msg_cols:
        raise sqlite3.DatabaseError('Incomplete OpenCode message schema')

    has_data = 'data' in msg_cols
    has_sid = 'session_id' in msg_cols
    has_tc = 'time_created' in msg_cols
    select_cols = ['id']
    if has_sid:
        select_cols.append('session_id')
    if has_tc:
        select_cols.append('time_created')
    if has_data:
        select_cols.append('data')
    for extra_col in ('role', 'content', 'text', 'model', 'model_id', 'tokens'):
        if extra_col in msg_cols and extra_col not in select_cols:
            select_cols.append(extra_col)

    query = f"SELECT {', '.join(select_cols)} FROM message"
    params = ()
    if target_sid and has_sid:
        query += ' WHERE session_id = ?'
        params = (target_sid,)
    order_col = 'time_created, id' if has_tc else 'id'
    query += f' ORDER BY {order_col}'

    rows = con.execute(query, params).fetchall()
    messages = []
    root_sid = target_sid
    msg_ids = set()
    for row in rows:
        rec_map = dict(zip(select_cols, row))
        data = {}
        if has_data and isinstance(rec_map.get('data'), str):
            try:
                parsed = json.loads(rec_map['data'])
                if isinstance(parsed, dict):
                    data = parsed
            except ValueError:
                health.partial = True
        sid = rec_map.get('session_id') or data.get('sessionID')
        if target_sid is not None and isinstance(sid, str) and sid and sid != target_sid:
            continue
        if root_sid is None and isinstance(sid, str) and sid:
            root_sid = sid
        time_obj = data.get('time') if isinstance(data.get('time'), dict) else {}
        raw_ts = time_obj.get('created') or rec_map.get('time_created') or data.get('timestamp')
        tokens_val = data.get('tokens')
        if tokens_val is None and isinstance(rec_map.get('tokens'), str):
            try:
                tokens_val = json.loads(rec_map['tokens'])
            except ValueError:
                tokens_val = None
        mid_str = str(rec_map['id'])
        msg_ids.add(mid_str)
        messages.append({
            'id': mid_str,
            'session_id': sid,
            'role': data.get('role') or rec_map.get('role'),
            'timestamp': raw_ts,
            'model': _extract_model(data) or rec_map.get('model') or rec_map.get('model_id'),
            'tokens': tokens_val,
            'text': data.get('text') or rec_map.get('content') or rec_map.get('text') or '',
        })

    parts_by_msg = {}
    if 'part' in tables:
        part_cols = {row[1] for row in con.execute('PRAGMA table_info(part)')}
        if 'message_id' in part_cols:
            p_select = ['id', 'message_id']
            if 'time_created' in part_cols:
                p_select.append('time_created')
            if 'data' in part_cols:
                p_select.append('data')
            for extra_col in ('type', 'text', 'tool', 'state'):
                if extra_col in part_cols and extra_col not in p_select:
                    p_select.append(extra_col)
            p_query = f"SELECT {', '.join(p_select)} FROM part"
            p_params = ()
            if target_sid and 'session_id' in part_cols:
                p_query += ' WHERE session_id = ?'
                p_params = (target_sid,)
            p_order = 'time_created, id' if 'time_created' in part_cols else 'id'
            p_query += f' ORDER BY {p_order}'
            for prow in con.execute(p_query, p_params).fetchall():
                pmap = dict(zip(p_select, prow))
                pmid = str(pmap['message_id'])
                if pmid not in msg_ids:
                    continue
                pdata = {}
                if 'data' in pmap and isinstance(pmap.get('data'), str):
                    try:
                        parsed = json.loads(pmap['data'])
                        if isinstance(parsed, dict):
                            pdata = parsed
                    except ValueError:
                        health.partial = True
                        continue
                else:
                    pdata = dict(pmap)
                parts_by_msg.setdefault(pmid, []).append(pdata)
    return messages, parts_by_msg, root_sid


def _read_sqlite(path, lo, hi, setup_counter, health, au_log, event_window, session_id, *, connection=None):
    if session_id is not None and (not isinstance(session_id, str) or not session_id.strip()):
        raise ValueError('OpenCode session_id must be a non-empty string when provided')
    try:
        with (nullcontext(connection) if connection is not None else _open_db(path, health)) as con:
            tables = {row[0] for row in con.execute("SELECT name FROM sqlite_master WHERE type='table'")}
            target_sid = session_id.strip() if isinstance(session_id, str) else None
            if target_sid is None:
                sessions = _sqlite_session_ids(con)
                if len(sessions) > 1:
                    raise ValueError(
                        f'Multiple sessions ({len(sessions)}) in {Path(path).name}; '
                        'pass session_id=... or use list_sessions()/read_sessions()'
                    )
                target_sid = sessions[0] if sessions else None

            if 'session_message' in tables and (
                'message' not in tables or con.execute(
                    'SELECT 1 FROM session_message WHERE session_id = ? LIMIT 1', (target_sid,)
                ).fetchone()
            ):
                root_sid = target_sid
                messages, parts_by_msg = _read_v2(con, tables, target_sid, health)
            else:
                messages, parts_by_msg, root_sid = _read_v1(con, tables, target_sid, health)
    except OSError as exc:
        if exc.errno == errno.ELOOP:
            raise
        health.partial = True
        return NormalizedSessionStream('opencode-tui', False, [])
    except sqlite3.Error:
        health.partial = True
        return NormalizedSessionStream('opencode-tui', False, [])

    if setup_counter is not None and root_sid:
        setup_counter.root_id = root_sid
    ev = _emit_messages(messages, parts_by_msg, lo, hi, setup_counter, au_log, event_window)
    return NormalizedSessionStream('opencode-tui', True, ev)


def _find_storage_dir(session_file):
    """Find ancestor `storage` dir, refusing any symlinked directory component along the way."""
    cur = session_file.parent
    for _ in range(4):
        if cur.is_symlink():
            return None, True
        if cur.name == 'storage':
            return cur, False
        if cur.parent == cur:
            break
        cur = cur.parent
    return None, False


def _read_legacy_json(path, lo, hi, setup_counter, health, au_log, event_window):
    p = Path(path)
    try:
        sess_doc = _read_json_nofollow(p)
    except OSError as exc:
        if exc.errno == errno.ELOOP:
            raise
        health.partial = True
        return NormalizedSessionStream('opencode-tui', False, [])
    except (ValueError, UnicodeDecodeError):
        health.partial = True
        return NormalizedSessionStream('opencode-tui', False, [])

    if not isinstance(sess_doc, dict):
        health.partial = True
        return NormalizedSessionStream('opencode-tui', False, [])

    raw_sid = sess_doc['id'] if 'id' in sess_doc else p.stem
    if not is_safe_id(raw_sid):
        health.partial = True
        return NormalizedSessionStream('opencode-tui', False, [])
    sid = raw_sid

    if setup_counter is not None:
        setup_counter.root_id = sid

    storage_dir, hit_symlink = _find_storage_dir(p)
    if hit_symlink:
        health.partial = True
        return NormalizedSessionStream('opencode-tui', False, [])

    messages = []
    parts_by_msg = {}
    if storage_dir is not None:
        msg_root = storage_dir / 'message'
        part_root = storage_dir / 'part'
        msg_dir = msg_root / sid
        part_root_ok = False
        try:
            if part_root.is_symlink():
                health.partial = True
            elif part_root.exists() and stat.S_ISDIR(part_root.lstat().st_mode):
                part_root_ok = True
        except OSError:
            health.partial = True

        try:
            if storage_dir.is_symlink() or msg_root.is_symlink() or msg_dir.is_symlink():
                health.partial = True
            elif msg_root.exists() and stat.S_ISDIR(msg_root.lstat().st_mode) and msg_dir.exists() and stat.S_ISDIR(msg_dir.lstat().st_mode):
                msg_files = []
                with os.scandir(msg_dir) as entries:
                    for entry in entries:
                        if not entry.name.startswith('.') and entry.name.endswith('.json') and not entry.is_symlink():
                            if entry.is_file(follow_symlinks=False):
                                msg_files.append(Path(entry.path))
                for mfile in sorted(msg_files, key=lambda x: x.name):
                    try:
                        mdoc = _read_json_nofollow(mfile)
                    except (OSError, ValueError, UnicodeDecodeError):
                        health.partial = True
                        continue
                    if not isinstance(mdoc, dict):
                        health.partial = True
                        continue
                    raw_mid = mdoc['id'] if 'id' in mdoc else mfile.stem
                    if not is_safe_id(raw_mid):
                        health.partial = True
                        continue
                    mid = raw_mid
                    time_obj = mdoc.get('time') if isinstance(mdoc.get('time'), dict) else {}
                    raw_ts = time_obj.get('created') or mdoc.get('timestamp')
                    messages.append({
                        'id': mid,
                        'session_id': sid,
                        'role': mdoc.get('role'),
                        'timestamp': raw_ts,
                        'model': _extract_model(mdoc),
                        'tokens': mdoc.get('tokens'),
                        'text': mdoc.get('text') or '',
                    })
                    if not part_root_ok:
                        continue
                    part_dir = part_root / mid
                    try:
                        if part_dir.is_symlink():
                            health.partial = True
                            continue
                        if part_dir.exists() and stat.S_ISDIR(part_dir.lstat().st_mode):
                            part_files = []
                            with os.scandir(part_dir) as pentries:
                                for pe in pentries:
                                    if not pe.name.startswith('.') and pe.name.endswith('.json') and not pe.is_symlink():
                                        if pe.is_file(follow_symlinks=False):
                                            part_files.append(Path(pe.path))
                            for pfile in sorted(part_files, key=lambda x: x.name):
                                try:
                                    pdoc = _read_json_nofollow(pfile)
                                except (OSError, ValueError, UnicodeDecodeError):
                                    health.partial = True
                                    continue
                                if isinstance(pdoc, dict):
                                    parts_by_msg.setdefault(mid, []).append(pdoc)
                    except OSError:
                        health.partial = True
        except OSError:
            health.partial = True

    messages.sort(key=lambda m: (parse_timestamp(m.get('timestamp')) or dt.datetime.min.replace(tzinfo=dt.timezone.utc), m['id']))
    ev = _emit_messages(messages, parts_by_msg, lo, hi, setup_counter, au_log, event_window)
    return NormalizedSessionStream('opencode-tui', True, ev)


def read_sessions(path, lo, hi, *, setup_counter_factory=None, health=None, event_window=None, **kwargs):
    """Yield (session_id, NormalizedSessionStream) for each session in an OpenCode store."""
    if _is_sqlite_path(path):
        # One snapshot for the entire enumeration, even with multiple sessions.
        health = health or kwargs.get('au_log') or _ReadHealth()
        try:
            with _open_db(path, health) as con:
                for sid in _sqlite_session_ids(con):
                    counter = setup_counter_factory(sid) if setup_counter_factory is not None else None
                    yield sid, _read_sqlite(path, lo, hi, counter, health, kwargs.get('au_log'),
                                            event_window, sid, connection=con)
        except (OSError, sqlite3.Error) as exc:
            if isinstance(exc, OSError) and exc.errno == errno.ELOOP:
                raise
            health.partial = True
        return
    for sid in list_sessions(path):
        counter = setup_counter_factory(sid) if setup_counter_factory is not None else None
        yield sid, read_file(
            path, lo, hi, setup_counter=counter, health=health,
            event_window=event_window, session_id=sid, **kwargs,
        )


def read_file(path, lo, hi, setup_counter=None, health=None, *, au_log=None, event_window=None,
              session_id=None, **kwargs):
    """Read one OpenCode SQLite session or legacy JSON session into a NormalizedSessionStream."""
    health = health or au_log or _ReadHealth()
    p = Path(path)
    if _is_sqlite_path(p):
        return _read_sqlite(p, lo, hi, setup_counter, health, au_log, event_window, session_id,
                            connection=kwargs.get('connection'))
    return _read_legacy_json(p, lo, hi, setup_counter, health, au_log, event_window)
