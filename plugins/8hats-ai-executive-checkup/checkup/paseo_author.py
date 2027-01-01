"""Optional Paseo author source: who sent each user message on a Paseo host.

Paseo keeps its own local history next to the provider logs. A message the person typed in the Paseo app carries a
client message id of the form ``msg_<epoch ms>_<random>`` (``draft_msg_…`` for a sent draft); messages sent through the
CLI, MCP, schedules and heartbeats carry a UUID. The provider's own id of the message (``providerMessageId``) is the Claude
Code record ``uuid`` and the Codex user item id, so the two histories join on it exactly.

The database is opened read-only. The query returns only the provider message id and the client message id; message text
never reaches this process and nothing from the database is stored. Any problem (no database, locked, unreadable,
another schema) gives ``None`` and the readers keep their usual author rules.
"""
import errno
import json
import os
import re
import shutil
import sqlite3
import stat
import tempfile
from contextlib import contextmanager
from pathlib import Path
from urllib.parse import quote

PERSON, AGENT = 'person', 'agent'
TYPED = re.compile(r'^(?:draft_)?msg_\d{10,}(?:_|$)')
COLUMNS = {'timeline_rows': {'scope_id', 'item_type', 'client_message_id', 'retired_by', 'row'},
           'timeline_scopes': {'id', 'subagent_id'}}
QUERY = ("SELECT json_extract(r.row, '$.providerMessageId'), r.client_message_id "
         "FROM timeline_rows r JOIN timeline_scopes s ON s.id = r.scope_id "
         "WHERE s.subagent_id IS NULL AND r.item_type = 'user_message' AND r.retired_by IS NULL "
         "AND json_valid(r.row)")
_cache = {}
# The map of the history being read; set by diagnose.read_sessions for the length of one read.
CURRENT = None
# Provider session ids of Paseo agents that an agent or a schedule started (worker or schedule run, harness-reading HR-01):
# their unjoined person-role turns are agent turns. Set with CURRENT.
AUTOMATED = frozenset()
AUTOMATED_LABELS = ('paseo.parent-agent-id', 'paseo.schedule-id', 'paseo.schedule-run')
_agents_cache = {}


class Profile:
    """One explicitly selected Paseo store, independent of the current PASEO_HOME."""
    def __init__(self, folder):
        self.folder = folder


def agent_paths(home):
    if isinstance(home, Profile):
        from history_sources import excluded, link
    else:
        link, excluded = os.path.islink, lambda path: False
    base = db_path(home).parent / 'agents'
    if link(base) or excluded(base):
        return
    for group in base.glob('*'):
        if link(group) or excluded(group):
            continue
        for path in group.glob('*.json'):
            if not link(path) and not excluded(path) and path.is_file():
                yield path


def db_path(home):
    """The Paseo database for this history home: $PASEO_HOME when it lies inside that home, else <home>/.paseo."""
    if isinstance(home, Profile):
        return home.folder / 'paseo.db'
    home = Path(home)
    base = home / '.paseo'
    env = os.environ.get('PASEO_HOME')
    if env:
        try:
            candidate = Path(env).expanduser().resolve()
            candidate.relative_to(home.resolve())
            base = candidate
        except (OSError, ValueError):
            pass
    return base / 'paseo.db'


def author_of(client_message_id):
    return PERSON if isinstance(client_message_id, str) and TYPED.match(client_message_id) else AGENT


def _open(path, immutable):
    uri = f"file:{quote(str(path))}?mode=ro" + ('&immutable=1' if immutable else '')
    return sqlite3.connect(uri, uri=True, timeout=2)


def _open_nofollow(path):
    p = Path(path)
    if p.is_symlink():
        raise OSError(errno.ELOOP, 'Refusing symlink', str(p))
    flags = os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0) | getattr(os, 'O_BINARY', 0)
    fd = os.open(str(p), flags)
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            raise OSError(errno.EINVAL, 'Not a regular file', str(p))
        return os.fdopen(fd, 'rb')
    except Exception:
        os.close(fd)
        raise


def _db_state(path):
    """Capture identity and change markers for a SQLite DB and its WAL/SHM sidecars without following links."""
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


def _is_wal_header(path):
    """SQLite header bytes 18-19 equal 2 when the database file uses WAL journal mode."""
    with _open_nofollow(path) as fh:
        hdr = fh.read(20)
    return len(hdr) >= 20 and hdr[:16] == b'SQLite format 3\x00' and (hdr[18] == 2 or hdr[19] == 2)


def _connect_readonly(path):
    last = None
    for immutable in (False, True):
        con = None
        try:
            con = _open(path, immutable)
            con.execute('SELECT 1 FROM sqlite_master LIMIT 1').fetchone()
            return con
        except sqlite3.Error as err:
            last = err
            if con is not None:
                con.close()
    raise last or sqlite3.OperationalError('cannot open read-only')


@contextmanager
def open_db(path):
    """Open paseo.db read-only without mutating live WAL/SHM sidecars or directory mtimes."""
    path = Path(path)
    if path.is_symlink() or path.parent.is_symlink():
        raise OSError(errno.ELOOP, 'Refusing symlink', str(path))
    before = _db_state(path)
    if len(before) > 1 or _is_wal_header(path):
        for _ in range(3):
            before = _db_state(path)
            with tempfile.TemporaryDirectory() as tmp:
                snap = Path(tmp) / 'paseo.db'
                try:
                    for suffix in ('', '-wal'):
                        if suffix in before:
                            target = Path(f'{snap}{suffix}')
                            with _open_nofollow(Path(f'{path}{suffix}')) as src, target.open('xb') as dst:
                                shutil.copyfileobj(src, dst)
                except FileNotFoundError:
                    continue
                if before != _db_state(path):
                    continue
                con = _connect_readonly(snap)
                try:
                    yield con
                finally:
                    con.close()
                return
        con = _open(path, True)
        try:
            con.execute('SELECT 1 FROM sqlite_master LIMIT 1').fetchone()
            yield con
        finally:
            con.close()
        return
    con = _connect_readonly(path)
    try:
        yield con
    finally:
        con.close()


def _read(path):
    try:
        with open_db(path) as con:
            for table, needed in COLUMNS.items():
                have = {row[1] for row in con.execute(f'PRAGMA table_info({table})')}
                if not needed <= have:
                    return None
            authors = {}
            for provider_id, client_id in con.execute(QUERY):
                if isinstance(provider_id, str) and provider_id:
                    # A message the app shows twice keeps the person if either copy was typed.
                    if authors.get(provider_id) != PERSON:
                        authors[provider_id] = author_of(client_id)
            return authors
    except (OSError, sqlite3.Error):
        return None


def _file_marker(path):
    try:
        st = Path(path).lstat()
    except OSError:
        return None
    if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode):
        return None
    return (st.st_mtime_ns, st.st_size)


def load(home):
    """{provider message id: 'person' | 'agent'} from the local Paseo history, or None when it cannot be used."""
    path = db_path(home)
    try:
        if path.is_symlink() or path.parent.is_symlink() or not path.is_file():
            return None
        st = path.lstat()
        if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode):
            return None
        key = (str(path), st.st_mtime_ns, st.st_size, _file_marker(f'{path}-wal'))
    except OSError:
        return None
    if key not in _cache:
        _cache.clear()
        _cache[key] = _read(path)
    return _cache[key]


def _plain_session_id(value):
    if not isinstance(value, str):
        return None
    s = value.strip()
    if not s or s.startswith('plugin:') or s.startswith('{') or s.startswith('['):
        return None
    return s


def unwrap_session_id(raw, persistence=None, runtime=None):
    """Extract a plain native session id from Paseo persistence/runtime metadata."""
    if isinstance(raw, str) and raw:
        if raw.startswith('plugin:'):
            try:
                parsed = json.loads(raw[len('plugin:'):])
                if isinstance(parsed, dict):
                    data = parsed.get('data')
                    if isinstance(data, dict):
                        inner = _plain_session_id(data.get('sessionId'))
                        if inner:
                            return inner
            except ValueError:
                pass
        else:
            plain = _plain_session_id(raw)
            if plain:
                return plain
    if isinstance(persistence, dict):
        meta = persistence.get('metadata')
        if isinstance(meta, dict):
            plugin_meta = meta.get('pluginProviderPersistence')
            if isinstance(plugin_meta, dict):
                data = plugin_meta.get('data')
                if isinstance(data, dict):
                    inner = _plain_session_id(data.get('sessionId'))
                    if inner:
                        return inner
    if isinstance(runtime, dict):
        rsid = _plain_session_id(runtime.get('sessionId'))
        if rsid:
            return rsid
    return None


def _sanitize_agent_record(record):
    """Keep strictly scalar metadata fields (id, provider, persistence, runtimeInfo, config, labels, internal).
    Never retain raw plugin:{...} envelopes, persistence.metadata, cwd, title, prompts, or arbitrary label payloads."""
    if not isinstance(record, dict):
        return None
    aid = record.get('id')
    if not isinstance(aid, str) or not aid:
        return None
    out = {'id': aid}
    provider = record.get('provider')
    if isinstance(provider, str) and provider:
        out['provider'] = provider
    raw_pers = record.get('persistence')
    if isinstance(raw_pers, dict):
        pers = {}
        if isinstance(raw_pers.get('provider'), str) and raw_pers['provider']:
            pers['provider'] = raw_pers['provider']
        sid = _plain_session_id(unwrap_session_id(raw_pers.get('sessionId'), raw_pers, None))
        if sid:
            pers['sessionId'] = sid
        if pers:
            out['persistence'] = pers
    raw_rt = record.get('runtimeInfo')
    if isinstance(raw_rt, dict):
        rt = {}
        rsid = _plain_session_id(raw_rt.get('sessionId'))
        if rsid:
            rt['sessionId'] = rsid
        if isinstance(raw_rt.get('model'), str) and raw_rt['model']:
            rt['model'] = raw_rt['model']
        if rt:
            out['runtimeInfo'] = rt
    raw_cfg = record.get('config')
    if isinstance(raw_cfg, dict) and isinstance(raw_cfg.get('model'), str) and raw_cfg['model']:
        out['config'] = {'model': raw_cfg['model']}
    raw_labels = record.get('labels')
    if isinstance(raw_labels, dict):
        labels = {}
        parent_id = _plain_session_id(raw_labels.get('paseo.parent-agent-id'))
        if parent_id:
            labels['paseo.parent-agent-id'] = parent_id
        for flag_key in ('paseo.schedule-id', 'paseo.schedule-run'):
            if flag_key in raw_labels:
                labels[flag_key] = True
        if labels:
            out['labels'] = labels
    if record.get('internal') is True:
        out['internal'] = True
    return out


def iter_agent_records(home):
    """Yield sanitized metadata-only Paseo agent records: primary paseo.db agents.record_json (Paseo 0.23.0+),
    falling back to legacy <paseo>/agents/*/*.json. Deduplicates by id with paseo.db taking precedence."""
    seen = set()
    db = db_path(home)
    if isinstance(home, Profile):
        from history_sources import excluded, link
    else:
        link, excluded = os.path.islink, lambda _p: False
    try:
        db_ok = not link(db) and not link(db.parent) and not excluded(db) and db.is_file()
    except OSError:
        db_ok = False
    if db_ok:
        try:
            with open_db(db) as con:
                cols = {row[1] for row in con.execute('PRAGMA table_info(agents)')}
                if 'record_json' in cols:
                    for (raw_json,) in con.execute('SELECT record_json FROM agents'):
                        if not isinstance(raw_json, str) or not raw_json:
                            continue
                        try:
                            parsed = json.loads(raw_json)
                        except ValueError:
                            continue
                        clean = _sanitize_agent_record(parsed)
                        if clean and clean['id'] not in seen:
                            seen.add(clean['id'])
                            yield clean
        except (OSError, sqlite3.Error):
            pass
    base = db.parent / 'agents'
    try:
        if link(base) or link(base.parent) or excluded(base):
            return
        paths = sorted(agent_paths(home))
    except OSError:
        return
    for path in paths:
        try:
            if link(path) or not path.is_file():
                continue
            parsed = json.loads(path.read_text(encoding='utf-8'))
        except (OSError, ValueError):
            continue
        clean = _sanitize_agent_record(parsed)
        if clean and clean['id'] not in seen:
            seen.add(clean['id'])
            yield clean


def _agents_cache_key(home):
    db = db_path(home)
    base = db.parent / 'agents'
    try:
        agents_dir = base.is_dir() and not base.is_symlink() and not base.parent.is_symlink()
    except OSError:
        agents_dir = False
    legacy = ()
    if agents_dir:
        try:
            legacy = tuple((str(p), _file_marker(p)) for p in sorted(agent_paths(home)))
        except OSError:
            legacy = ()
    return (str(db), _file_marker(db), _file_marker(f'{db}-wal'), agents_dir, legacy)


def load_automated(home):
    """Session ids of worker and schedule-run agents from paseo.db agents.record_json and legacy
    <paseo>/agents/*/*.json; only labels and persistence/runtime sessionId are looked at. Any problem gives an empty set."""
    key = _agents_cache_key(home)
    if key in _agents_cache:
        return _agents_cache[key]
    found = set()
    try:
        for record in iter_agent_records(home):
            labels = record.get('labels')
            if not isinstance(labels, dict) or not any(k in labels for k in AUTOMATED_LABELS):
                continue
            persistence = record.get('persistence') if isinstance(record.get('persistence'), dict) else None
            runtime = record.get('runtimeInfo') if isinstance(record.get('runtimeInfo'), dict) else None
            raw_session = persistence.get('sessionId') if persistence else None
            session = unwrap_session_id(raw_session, persistence, runtime)
            if isinstance(session, str) and session:
                found.add(session)
    except OSError:
        found = set()
    _agents_cache[key] = frozenset(found)
    return _agents_cache[key]


def author(record, provider='claude'):
    """'person' or 'agent' when the current Paseo map knows who sent this Claude Code user record, else None.
    Codex turns are joined per logical turn by codex_turns."""
    if not isinstance(record, dict):
        return None
    origin = record.get('origin')
    if record.get('isSidechain') or record.get('isMeta') or (isinstance(origin, dict) and origin.get('kind') in ('peer', 'agent')):
        return None     # provider exclusions come first; Paseo never turns them into person turns
    if provider == 'claude':
        key = record.get('uuid') if record.get('type') == 'user' else None
    else:
        key = None
    sender = (CURRENT or {}).get(key) if isinstance(key, str) else None
    if sender is None and record.get('type') == 'user' and record.get('sessionId') in AUTOMATED:
        return AGENT    # an unjoined turn in a worker or schedule-run session was sent by the agent that started it
    return sender


UNKNOWN = 'unknown'


def resolve(sender, provider_person):
    """Precedence after the provider exclusions (meta, sidechain, notifications, peers, relays, exec/subagent sessions):
    the Paseo join, then the provider's own person mark. None: Paseo does not know the turn, the provider rules apply.
    A Paseo agent turn that the provider marks as the person's is a conflict: unknown, neither confirmed nor dropped."""
    if sender is None:
        return None
    if sender == AGENT and provider_person:
        return UNKNOWN
    return sender


def codex_turns(rows, is_user_item, *, breaks=()):
    """{row index of a user response item: 'person' | 'agent'} for Codex logical turns.

    One logical turn is an item_completed UserMessage and the user response items logged since the previous one. Its
    item.id is the id Paseo knows. A turn without a UserMessage, followed by more than one, or whose id repeats in the
    file stays out of the map (unknown to Paseo)."""
    if not CURRENT and not AUTOMATED:
        return {}
    ids, turns, group, closing = {}, [], [], []
    for index, row in enumerate(rows):
        # A skipped row could have closed a turn. Never lend the next typed id to an earlier relay.
        if index in breaks:
            if closing:
                turns.append((group, closing))
            group, closing = [], []
        if is_user_item(row):
            if closing:
                turns.append((group, closing))
                group, closing = [], []
            group.append(index)
            continue
        payload = row.get('payload') or {}
        item = payload.get('item') if isinstance(payload, dict) else None
        if (row.get('type') == 'event_msg' and payload.get('type') == 'item_completed' and isinstance(item, dict)
                and item.get('type') == 'UserMessage'):
            key = item.get('id')
            key = key if isinstance(key, str) else None
            ids[key] = ids.get(key, 0) + 1
            closing.append(key)
    if closing:
        turns.append((group, closing))
    senders = {}
    session = next(((row.get('payload') or {}).get('id') for row in rows if row.get('type') == 'session_meta'), None)
    if session in AUTOMATED:
        # Every unjoined user item of a worker or schedule-run session is the starting agent's; a typed join still wins.
        senders.update(dict.fromkeys((index for index, row in enumerate(rows) if is_user_item(row)), AGENT))
    for group, closing in turns:
        if not group or len(closing) != 1 or not isinstance(closing[0], str) or ids[closing[0]] != 1:
            continue
        sender = (CURRENT or {}).get(closing[0])
        if sender:
            senders.update(dict.fromkeys(group, sender))
    return senders
