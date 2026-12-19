"""Paseo as a provider-neutral source.

1. Index: Paseo's agent records (<paseo>/agents/*/*.json). Only metadata is read: id, provider, model, the native session
   id, the parent/schedule labels. Never cwd, title or text.
2. For a Paseo agent whose history this package reads natively (Claude, Codex, Antigravity, Gemini, Kimi), the native
   transcript is the one authoritative stream. The timeline is read only when that native session cannot be found: a Kimi
   session missing from both Kimi stores, or a provider this package has no reader for. One stream per event, so no
   double counting.
3. The timeline (<paseo>/paseo.db, tables timeline_scopes and timeline_rows) gives structure only. The query returns the
   item type, timestamp, provider, turn id, tool status, an error flag, a kind of tool (shell, write, …) and two booleans
   computed inside SQLite: typed in the Paseo app (client message id msg_<ms>_…), and has text. Message text, tool
   details, arguments and client message ids are never selected. Child scopes (sub-agents) are never the person's.
   Tokens are not in the timeline: they stay unavailable (None), never zero.
4. The database is opened read-only (URI mode=ro, then immutable=1 if the daemon holds a lock). Any other schema raises
   UnsupportedTimeline, which the caller reports as partial history, never as zero.

Model ids from agent records pass a closed allowlist (contract checkup-kimi-1 D1), else «other».
"""
import errno
import json
import sqlite3
from pathlib import Path
from urllib.parse import quote

import paseo_author as pa

TIMELINE_VERSION = 2
NATIVE = ('claude', 'codex', 'antigravity', 'gemini')
ROW_COLUMNS = {'scope_id', 'seq_start', 'retired_by', 'turn_id', 'item_type', 'client_message_id', 'row'}
SCOPE_COLUMNS = {'id', 'agent_id', 'subagent_id', 'min_seq', 'rewind'}
ACTIVITY = ('assistant_message', 'tool_call', 'reasoning')
# Paseo's tool kinds → the package's tool names (setup_allowlist tool_map), for the tool category only.
TOOL_KIND = {'shell': 'Bash', 'write': 'Write', 'edit': 'Edit', 'read': 'Read', 'search': 'Grep', 'web': 'WebFetch'}


class UnsupportedTimeline(OSError):
    def __init__(self, path, why):
        super().__init__(errno.EINVAL, why, str(path))


def family(provider_id):
    """A Paseo provider id → the package's provider key: the native ones as they are, any Kimi variant «kimi» (the
    observed_activity_v1 family key), everything else «other». Never dropped."""
    if not isinstance(provider_id, str) or not provider_id:
        return 'other'
    low = provider_id.lower()
    if low in NATIVE:
        return low
    if 'kimi' in low:
        return 'kimi'
    return 'other'


def model_code(model, allowlist):
    return model.lower() if isinstance(model, str) and model.lower() in allowlist else 'other'


def unwrap_session_id(raw, persistence=None, runtime=None):
    """Extract a plain native session id from Paseo persistence/runtime metadata.

    Plugin providers (such as Antigravity) wrap persistence.sessionId as
    ``plugin:{"version":1,"data":{"sessionId":"<id>"}}`` while also exposing the
    unwrapped id under persistence.metadata.pluginProviderPersistence.data.sessionId
    and runtimeInfo.sessionId.
    """
    if isinstance(raw, str) and raw:
        if raw.startswith('plugin:'):
            try:
                parsed = json.loads(raw[len('plugin:'):])
                if isinstance(parsed, dict):
                    data = parsed.get('data')
                    if isinstance(data, dict):
                        inner = data.get('sessionId')
                        if isinstance(inner, str) and inner:
                            return inner
            except ValueError:
                pass
        else:
            return raw
    if isinstance(persistence, dict):
        meta = persistence.get('metadata')
        if isinstance(meta, dict):
            plugin_meta = meta.get('pluginProviderPersistence')
            if isinstance(plugin_meta, dict):
                data = plugin_meta.get('data')
                if isinstance(data, dict):
                    inner = data.get('sessionId')
                    if isinstance(inner, str) and inner:
                        return inner
    if isinstance(runtime, dict):
        rsid = runtime.get('sessionId')
        if isinstance(rsid, str) and rsid and not rsid.startswith('plugin:'):
            return rsid
    return None


def index(home):
    """Paseo agents on this host: {agent_id: {...metadata...}}. Any problem gives {} (today's behaviour)."""
    base = pa.db_path(home).parent / 'agents'
    out = {}
    try:
        if base.is_symlink() or base.parent.is_symlink():
            return out
        paths = sorted(pa.agent_paths(home))
    except OSError:
        return out
    for path in paths:
        try:
            if path.is_symlink() or not path.is_file():
                continue
            record = json.loads(path.read_text(encoding='utf-8'))
        except (OSError, ValueError):
            continue
        if not isinstance(record, dict) or not isinstance(record.get('id'), str):
            continue
        persistence = record.get('persistence') if isinstance(record.get('persistence'), dict) else {}
        runtime = record.get('runtimeInfo') if isinstance(record.get('runtimeInfo'), dict) else {}
        config = record.get('config') if isinstance(record.get('config'), dict) else {}
        labels = record.get('labels') if isinstance(record.get('labels'), dict) else {}
        provider = record.get('provider') or persistence.get('provider')
        session = unwrap_session_id(persistence.get('sessionId'), persistence, runtime)
        model = runtime.get('model') or config.get('model')
        out[record['id']] = {
            'provider_id': provider if isinstance(provider, str) else None,
            'family': family(provider),
            'session_id': session if isinstance(session, str) and session else None,
            'model': model if isinstance(model, str) else None,      # in memory only; shared through model_code
            'automated': any(k in labels for k in pa.AUTOMATED_LABELS),
            'parent': labels.get('paseo.parent-agent-id') if isinstance(labels.get('paseo.parent-agent-id'), str) else None,
            'scheduled': any(k in labels for k in ('paseo.schedule-id', 'paseo.schedule-run')),
            'internal': record.get('internal') is True,
        }
    return out


def session_ids(agents):
    """Native session ids of Paseo-launched sessions (a native session with one of these ids was started by Paseo)."""
    return frozenset(a['session_id'] for a in agents.values() if a['session_id'])


def _connect(path):
    last = None
    for immutable in (False, True):
        uri = f"file:{quote(str(path))}?mode=ro" + ('&immutable=1' if immutable else '')
        try:
            db = sqlite3.connect(uri, uri=True, timeout=2)
            db.execute('SELECT 1 FROM sqlite_master LIMIT 1').fetchone()
            return db
        except sqlite3.Error as error:
            last = error
    raise UnsupportedTimeline(path, f'cannot open read-only: {type(last).__name__}')


def _check(db, path):
    try:
        version = db.execute("SELECT version FROM schema_versions WHERE module = 'timeline'").fetchone()
        rows = {r[1] for r in db.execute('PRAGMA table_info(timeline_rows)')}
        scopes = {r[1] for r in db.execute('PRAGMA table_info(timeline_scopes)')}
    except sqlite3.Error as error:
        raise UnsupportedTimeline(path, f'schema: {type(error).__name__}')
    if not version or version[0] != TIMELINE_VERSION or not ROW_COLUMNS <= rows or not SCOPE_COLUMNS <= scopes:
        raise UnsupportedTimeline(path, 'unsupported timeline schema')


# Only these values leave SQLite. No text, detail text, arguments or client message ids.
# Only the structural marker leaves SQLite. A normal mention of Checkup is not a worker assignment.
_TEXT = "CASE WHEN json_valid(row) THEN ltrim(json_extract(row, '$.item.text')) END"
_LABEL = (f"item_type = 'user_message' AND ({_TEXT} GLOB 'Read *CLASSIFY.md*' OR "
          f"{_TEXT} GLOB '# Task for *CLASSIFY.md*labels/LABELLER.txt*') AND "
          f"({_TEXT} GLOB '*units/batch-[0-9]*.jsonl*' OR {_TEXT} GLOB '*units/calibration-[12].jsonl*')")
_QUERY = (f"SELECT CASE WHEN {_LABEL} THEN 'checkup_label' ELSE r.item_type END, "
          "json_extract(r.row, '$.timestamp'), json_extract(r.row, '$.provider'), r.turn_id, "
          "json_extract(r.row, '$.item.status'), json_extract(r.row, '$.item.error') IS NOT NULL, "
          "(r.client_message_id GLOB 'msg_[0-9]*' OR r.client_message_id GLOB 'draft_msg_[0-9]*'), "
          "length(coalesce(json_extract(r.row, '$.item.text'), '')) > 0, json_extract(r.row, '$.item.detail.type'), "
          "r.seq_start "
          "FROM timeline_rows r WHERE r.scope_id = ? AND r.retired_by IS NULL AND json_valid(r.row) ORDER BY r.seq_start")


def read_agent(home, agent_id):
    """(records, partial) for one Paseo agent's root scope. records: dicts with only the structural values above.
    partial: the scope lost earlier rows (pruned or rewound), so coverage is incomplete."""
    path = pa.db_path(home)
    if path.is_symlink() or path.parent.is_symlink() or not path.is_file():
        raise FileNotFoundError(errno.ENOENT, 'no Paseo database', str(path))
    db = _connect(path)
    try:
        _check(db, path)
        scope = db.execute('SELECT id, min_seq, rewind FROM timeline_scopes WHERE agent_id = ? AND subagent_id IS NULL',
                           (agent_id,)).fetchone()
        if scope is None:
            return [], False
        damaged = db.execute('SELECT 1 FROM timeline_rows WHERE scope_id = ? AND retired_by IS NULL '
                             'AND json_valid(row) IS NOT 1 LIMIT 1', (scope[0],)).fetchone()
        rows = db.execute(_QUERY, (scope[0],)).fetchall()
    except sqlite3.Error as error:
        raise UnsupportedTimeline(path, f'query: {type(error).__name__}')
    finally:
        db.close()
    partial = bool(damaged) or (isinstance(scope[1], int) and scope[1] > 1) or scope[2] is not None
    keys = ('item_type', 'timestamp', 'provider', 'turn', 'status', 'error', 'typed', 'has_text', 'tool_kind', 'seq')
    return [dict(zip(keys, row)) for row in rows], partial


def children(home, wanted, seen=None):
    """Structural child observations, independent of whether the native *root* was available.

    Keep the legacy read_agent API root-only. No child inputs, tool payloads or message text leave SQLite.
    """
    path = pa.db_path(home)
    if path.is_symlink() or path.parent.is_symlink() or not path.is_file():
        raise FileNotFoundError(errno.ENOENT, 'no Paseo database', str(path))
    db = _connect(path)
    try:
        _check(db, path)
        scopes = db.execute('SELECT id, agent_id, subagent_id, min_seq, rewind FROM timeline_scopes')
        for scope, aid, sub, minimum, rewind in scopes:
            if seen:
                seen(aid)
            if sub is None or aid not in wanted:
                continue
            if not isinstance(sub, str) or not sub:
                raise UnsupportedTimeline(path, 'missing subagent id')
            partial = (isinstance(minimum, int) and minimum > 1) or rewind is not None
            rows = db.execute(f"""
                SELECT item_type, json_valid(row),
                       CASE WHEN json_valid(row) THEN json_extract(row, '$.timestamp') END,
                       {_LABEL}
                FROM timeline_rows WHERE scope_id = ? AND retired_by IS NULL ORDER BY seq_start
            """, (scope,))
            stamps, worker, regular = [], False, False
            for kind, valid, stamp, own in rows:
                if not valid:
                    partial = True
                elif kind == 'user_message':
                    worker = bool(own)
                    regular |= not worker
                elif kind in ACTIVITY and not worker:
                    stamps.append(stamp)
                    regular = True
            yield aid, sub, stamps, partial, worker and not regular
    except sqlite3.Error as error:
        raise UnsupportedTimeline(path, f'child query: {type(error).__name__}')
    finally:
        db.close()
