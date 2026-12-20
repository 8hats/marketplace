"""Optional, read-only, symlink-refusing task-outcome reader (au-task-outcomes-1).

Reads ~/.8hats/tasks.json (tasks-v1) and ~/.8hats/task-events.jsonl (task-events-v1)
when present, refuses symlinks on both ~/.8hats and target files, validates inputs
1:1 against the canonical Draft 2020-12 JSON schemas and conformance fixtures,
runs deterministic 5-level cascade resolution, and emits strictly anonymized
bt_01..bt_24 summaries conforming 100% to au-task-outcomes-1.schema.json.

Stdlib Python 3.9+ only; zero PyYAML or third-party dependencies.
"""
from __future__ import annotations

from datetime import datetime
import errno
import json
import math
import os
from pathlib import Path
import posixpath
import re
import stat

SCHEMA = 'au-task-outcomes-1'
TASKS_SCHEMA = 'tasks-v1'
EVENTS_SCHEMA = 'task-events-v1'

STORAGE_DIRNAME = '.8hats'
TASKS_FILENAME = 'tasks.json'
EVENTS_FILENAME = 'task-events.jsonl'

MIN_TASKS = 1
MAX_TASKS = 24
MAX_ANCHOR_ITEMS = 32
MAX_FILE_BYTES = 10 * 1024 * 1024  # 10 MiB safety cap per file

VALID_DOMAINS = frozenset(('business', 'engineering', 'mixed'))
VALID_SURFACES = frozenset(('app', 'cli', 'ide', 'paseo', 'bot'))
VALID_EVENTS = frozenset(('bind', 'outcome'))
VALID_OUTCOMES = frozenset(('shipped', 'edited_by_hand', 'dropped'))
VALID_SOURCES = frozenset(('auto_anchor', 'paseo_pill', 'skill', 'confirm'))

TASK_ID_RE = re.compile(r'^[a-z0-9][a-z0-9_-]{0,47}$')
HARNESS_RE = re.compile(r'^[a-z0-9][a-z0-9_-]{0,31}$')
SESSION_ID_RE = re.compile(r'^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$')
UTC_TS_RE = re.compile(r'^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$')
TASK_CODE_RE = re.compile(r'^bt_(?:0[1-9]|1[0-9]|2[0-4])$')
WIN_DRIVE_RE = re.compile(r'^([A-Za-z]):[\\/](.*)$')

_SECRET_PATTERNS = (
    re.compile(r'\bsk-[A-Za-z0-9_-]{16,}\b'),
    re.compile(r'\bgh[pousr]_[A-Za-z0-9_]{16,}\b'),
    re.compile(r'\bgithub_pat_[A-Za-z0-9_]{20,}\b'),
    re.compile(r'\bxox[baprs]-[A-Za-z0-9-]{10,}\b'),
    re.compile(r'\bAKIA[0-9A-Z]{16}\b'),
    re.compile(r'\bAIza[0-9A-Za-z_-]{20,}\b'),
    re.compile(r'\bdev_8hats_[A-Za-z0-9_-]{8,}\b'),
    re.compile(r'\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}'),
    re.compile(r'-----BEGIN [A-Z0-9 ]+PRIVATE KEY-----'),
    re.compile(r'(?i)\b(?:bearer\s+[A-Za-z0-9._-]{16,}|(?:api[_-]?key|secret|password|token)\s*[:=]\s*\S+)'),
)
_EMAIL_RE = re.compile(r'[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}')
_PATH_RE = re.compile(
    r'(?:^|[\s"\'])(?:/(?:Users|home|var|tmp|etc|opt|mnt|srv|root|private)/|~/|[A-Za-z]:\\|\\\\[^\s\\]+)'
)

_TASKS_ROOT_KEYS = frozenset(('schema', 'tasks', 'updated_at'))
_TASK_KEYS = frozenset((
    'id',
    'title',
    'domain',
    'target_outcome',
    'hourly_value_usd',
    'anchors',
    'active',
    'created_at',
    'updated_at',
))
_TASK_REQUIRED = frozenset(('id', 'title', 'domain', 'anchors', 'active'))
_ANCHOR_KEYS = frozenset(('paths', 'paseo_workspaces', 'skills'))

_EVENT_KEYS = frozenset((
    'schema',
    'ts',
    'session_id',
    'harness',
    'surface',
    'task_id',
    'event',
    'outcome',
    'source',
))
_EVENT_REQUIRED = frozenset(('ts', 'session_id', 'harness', 'task_id', 'event', 'source'))

_OUTCOMES_TOP_KEYS = frozenset((
    'schema',
    'total_sessions',
    'assigned_sessions',
    'unassigned_sessions',
    'outcomes_total',
    'tasks',
))
_OUTCOME_COUNT_KEYS = frozenset(('shipped', 'edited_by_hand', 'dropped', 'unrecorded'))
_RATE_TRIPLE_KEYS = frozenset(('n', 'd', 'pct'))
_ATTR_SOURCE_KEYS = frozenset(('bind', 'auto_anchor'))
_OUTCOME_ROW_KEYS = frozenset((
    'task_code',
    'domain',
    'active',
    'sessions',
    'turns',
    'share_pct',
    'outcomes',
    'sent_back',
    'no_proof',
    'attribution_sources',
))


class TaskTelemetryError(ValueError):
    """Fail-closed validation or read error for tasks-v1 / task-events-v1."""

    def __init__(self, message, *, code='telemetry_error'):
        super().__init__(message)
        self.code = code


class EventLog(list):
    """List of validated events recording skipped corrupt line counts and 1-based line numbers."""

    def __init__(self, iterable=(), *, corrupt_count=0, corrupt_lines=None):
        super().__init__(iterable)
        self.corrupt_count = int(corrupt_count)
        self.corrupt_lines = list(corrupt_lines or ())


def _nonneg_int(val):
    return type(val) is int and val >= 0


def _strict_number(val):
    return isinstance(val, (int, float)) and not isinstance(val, bool) and math.isfinite(val)


def _opt_pct(val):
    if val is None:
        return True
    return _strict_number(val) and 0.0 <= val <= 100.0


def _pct(n, d):
    if d <= 0:
        return None
    return round(min(100.0, max(0.0, n * 100.0 / d)), 1)


def _contains_secret(text):
    return any(pattern.search(text) for pattern in _SECRET_PATTERNS)


def _contains_email_or_path(text):
    if _EMAIL_RE.search(text):
        return True
    if '/' in text or '\\' in text:
        return True
    return False


def _parse_utc_ts(ts):
    """Parse strict UTC ISO-8601 Z timestamp with up to 6 fractional digits."""
    if not isinstance(ts, str) or not UTC_TS_RE.fullmatch(ts):
        raise TaskTelemetryError(f'invalid UTC ISO-8601 timestamp: {ts!r}', code='invalid_timestamp')
    try:
        seconds, _, fraction = ts[:-1].partition('.')
        return datetime.fromisoformat(seconds + '.' + fraction.ljust(6, '0') + '+00:00')
    except ValueError as exc:
        raise TaskTelemetryError(f'invalid UTC timestamp: {ts!r}', code='invalid_timestamp') from exc


def storage_dir(home=None):
    """Resolve the ~/.8hats storage directory."""
    if home is not None:
        return Path(os.path.expanduser(str(home))) / STORAGE_DIRNAME
    hats_home = os.environ.get('HATS_HOME', '').strip()
    if hats_home:
        return Path(os.path.expanduser(hats_home))
    raw_home = str(Path.home()) if os.name == 'nt' else os.environ.get('HOME', str(Path.home()))
    return Path(os.path.expanduser(raw_home)) / STORAGE_DIRNAME


def _read_regular_nofollow(path, *, max_bytes=MAX_FILE_BYTES, require_private_mode=True):
    """Read a regular file without following symlinks.

    Returns (bytes_data, status) where status is one of:
    'ok', 'missing', 'symlink', 'oversize', 'unsafe_permissions', 'unreadable'.
    """
    p = Path(path)
    try:
        info = os.lstat(p)
    except FileNotFoundError:
        return None, 'missing'
    except OSError:
        return None, 'unreadable'

    if stat.S_ISLNK(info.st_mode):
        return None, 'symlink'
    if not stat.S_ISREG(info.st_mode):
        return None, 'unreadable'
    if require_private_mode and os.name == 'posix' and (stat.S_IMODE(info.st_mode) & 0o077):
        return None, 'unsafe_permissions'
    if info.st_size > max_bytes:
        return None, 'oversize'

    flags = os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0) | getattr(os, 'O_NONBLOCK', 0)
    flags |= getattr(os, 'O_BINARY', 0)
    try:
        fd = os.open(p, flags)
    except OSError as exc:
        if exc.errno == errno.ELOOP:
            return None, 'symlink'
        if exc.errno == errno.ENOENT:
            return None, 'missing'
        return None, 'unreadable'

    try:
        with os.fdopen(fd, 'rb') as fh:
            finfo = os.fstat(fh.fileno())
            if not stat.S_ISREG(finfo.st_mode):
                return None, 'unreadable'
            if require_private_mode and os.name == 'posix' and (stat.S_IMODE(finfo.st_mode) & 0o077):
                return None, 'unsafe_permissions'
            data = fh.read(max_bytes + 1)
            if len(data) > max_bytes:
                return None, 'oversize'
            return data, 'ok'
    except OSError:
        return None, 'unreadable'


def _check_storage_dir(base_dir, *, require_private_mode=True):
    try:
        info = os.lstat(base_dir)
    except FileNotFoundError:
        return 'missing'
    except OSError:
        return 'unreadable'
    if stat.S_ISLNK(info.st_mode):
        return 'symlink'
    if not stat.S_ISDIR(info.st_mode):
        return 'unreadable'
    if require_private_mode and os.name == 'posix' and (stat.S_IMODE(info.st_mode) & 0o077):
        return 'unsafe_permissions'
    return 'ok'


def validate_task_id(task_id, *, allow_unassigned=False):
    if not isinstance(task_id, str) or not TASK_ID_RE.fullmatch(task_id):
        raise TaskTelemetryError(f'invalid task_id: {task_id!r}', code='invalid_task_id')
    if task_id == 'unassigned' and not allow_unassigned:
        raise TaskTelemetryError("task_id 'unassigned' is reserved", code='invalid_task_id')
    return task_id


def _validate_anchor_list(items, *, field_name, max_len):
    if not isinstance(items, list):
        raise TaskTelemetryError(f'anchors.{field_name} must be a list', code='invalid_tasks_doc')
    if len(items) > MAX_ANCHOR_ITEMS:
        raise TaskTelemetryError(f'anchors.{field_name} exceeds max {MAX_ANCHOR_ITEMS}', code='invalid_tasks_doc')
    seen = set()
    for item in items:
        if not isinstance(item, str) or not item.strip() or len(item) > max_len:
            raise TaskTelemetryError(
                f'anchors.{field_name} entries must be non-empty strings <= {max_len} chars',
                code='invalid_tasks_doc',
            )
        if item in seen:
            raise TaskTelemetryError(f'duplicate entry in anchors.{field_name}: {item!r}', code='invalid_tasks_doc')
        seen.add(item)


def validate_tasks_doc(doc):
    """Validate a tasks-v1 catalog strictly against tasks-v1.schema.json."""
    if not isinstance(doc, dict):
        raise TaskTelemetryError('tasks document must be a JSON object', code='invalid_tasks_doc')
    extra_root = set(doc.keys()) - _TASKS_ROOT_KEYS
    if extra_root:
        raise TaskTelemetryError(f'unknown root fields in tasks-v1: {sorted(extra_root)}', code='invalid_tasks_doc')
    if doc.get('schema') != TASKS_SCHEMA:
        raise TaskTelemetryError(f'tasks schema must be {TASKS_SCHEMA!r}', code='invalid_tasks_doc')
    if 'updated_at' in doc:
        _parse_utc_ts(doc['updated_at'])

    tasks = doc.get('tasks')
    if not isinstance(tasks, list) or not (MIN_TASKS <= len(tasks) <= MAX_TASKS):
        raise TaskTelemetryError(f'tasks must be a list of {MIN_TASKS}..{MAX_TASKS} items', code='invalid_tasks_doc')

    seen_ids = set()
    for idx, task in enumerate(tasks):
        if not isinstance(task, dict):
            raise TaskTelemetryError(f'task[{idx}] must be an object', code='invalid_tasks_doc')
        keys = set(task.keys())
        extra = keys - _TASK_KEYS
        if extra:
            raise TaskTelemetryError(f'task[{idx}] has unknown fields: {sorted(extra)}', code='invalid_tasks_doc')
        missing = _TASK_REQUIRED - keys
        if missing:
            raise TaskTelemetryError(f'task[{idx}] missing required fields: {sorted(missing)}', code='invalid_tasks_doc')

        tid = validate_task_id(task['id'], allow_unassigned=False)
        if tid in seen_ids:
            raise TaskTelemetryError(f'duplicate task id: {tid!r}', code='invalid_tasks_doc')
        seen_ids.add(tid)

        title = task['title']
        if not isinstance(title, str) or not title.strip() or len(title) > 120:
            raise TaskTelemetryError(f'task {tid!r} title must be 1..120 chars', code='invalid_tasks_doc')

        domain = task['domain']
        if not isinstance(domain, str) or domain not in VALID_DOMAINS:
            raise TaskTelemetryError(f'task {tid!r} domain invalid', code='invalid_tasks_doc')

        if 'target_outcome' in task and task['target_outcome'] is not None:
            to = task['target_outcome']
            if not isinstance(to, str) or len(to) > 240:
                raise TaskTelemetryError(f'task {tid!r} target_outcome invalid', code='invalid_tasks_doc')

        if 'hourly_value_usd' in task and task['hourly_value_usd'] is not None:
            hv = task['hourly_value_usd']
            if not _strict_number(hv) or not (0.0 <= hv <= 100000.0):
                raise TaskTelemetryError(f'task {tid!r} hourly_value_usd invalid', code='invalid_tasks_doc')

        anchors = task['anchors']
        if not isinstance(anchors, dict) or set(anchors.keys()) != _ANCHOR_KEYS:
            raise TaskTelemetryError(f'task {tid!r} anchors invalid', code='invalid_tasks_doc')
        _validate_anchor_list(anchors['paths'], field_name='paths', max_len=512)
        _validate_anchor_list(anchors['paseo_workspaces'], field_name='paseo_workspaces', max_len=128)
        _validate_anchor_list(anchors['skills'], field_name='skills', max_len=128)

        if not isinstance(task['active'], bool):
            raise TaskTelemetryError(f'task {tid!r} active must be bool', code='invalid_tasks_doc')

        if 'created_at' in task:
            _parse_utc_ts(task['created_at'])
        if 'updated_at' in task:
            _parse_utc_ts(task['updated_at'])

    return doc


def validate_event(event):
    """Validate a task-events-v1 record strictly against task-events-v1.schema.json."""
    if not isinstance(event, dict):
        raise TaskTelemetryError('event must be a JSON object', code='invalid_event')
    keys = set(event.keys())
    extra = keys - _EVENT_KEYS
    if extra:
        raise TaskTelemetryError(f'unknown event fields: {sorted(extra)}', code='invalid_event')
    missing = _EVENT_REQUIRED - keys
    if missing:
        raise TaskTelemetryError(f'missing required event fields: {sorted(missing)}', code='invalid_event')

    if 'schema' in event and event['schema'] != EVENTS_SCHEMA:
        raise TaskTelemetryError(f'event schema must be {EVENTS_SCHEMA!r}', code='invalid_event')

    _parse_utc_ts(event['ts'])

    session_id = event['session_id']
    if not isinstance(session_id, str):
        raise TaskTelemetryError('session_id must be a string', code='invalid_event')
    if _contains_secret(session_id) or _contains_email_or_path(session_id):
        raise TaskTelemetryError('session_id contains forbidden pattern', code='unsafe_event')
    if not SESSION_ID_RE.fullmatch(session_id):
        raise TaskTelemetryError(f'invalid session_id: {session_id!r}', code='invalid_event')

    harness = event['harness']
    if not isinstance(harness, str):
        raise TaskTelemetryError('harness must be a string', code='invalid_event')
    if _contains_secret(harness) or _contains_email_or_path(harness):
        raise TaskTelemetryError('harness contains forbidden pattern', code='unsafe_event')
    if not HARNESS_RE.fullmatch(harness):
        raise TaskTelemetryError(f'invalid harness: {harness!r}', code='invalid_event')

    if 'surface' in event:
        surf = event['surface']
        if not isinstance(surf, str) or surf not in VALID_SURFACES:
            raise TaskTelemetryError('invalid surface', code='invalid_event')

    task_id = event['task_id']
    if not isinstance(task_id, str):
        raise TaskTelemetryError('task_id must be a string', code='invalid_event')
    if _contains_secret(task_id) or _contains_email_or_path(task_id):
        raise TaskTelemetryError('task_id contains forbidden pattern', code='unsafe_event')
    validate_task_id(task_id, allow_unassigned=True)

    ev_type = event['event']
    if not isinstance(ev_type, str) or ev_type not in VALID_EVENTS:
        raise TaskTelemetryError('invalid event type', code='invalid_event')

    if ev_type == 'outcome':
        out_val = event.get('outcome')
        if not isinstance(out_val, str) or out_val not in VALID_OUTCOMES:
            raise TaskTelemetryError('outcome event requires valid outcome enum', code='invalid_event')
        if task_id == 'unassigned':
            raise TaskTelemetryError("outcome event cannot target 'unassigned'", code='invalid_event')
    else:
        if 'outcome' in event:
            raise TaskTelemetryError('bind event must not contain outcome', code='invalid_event')

    source = event['source']
    if not isinstance(source, str) or source not in VALID_SOURCES:
        raise TaskTelemetryError('invalid source enum', code='invalid_event')

    for key, val in event.items():
        if isinstance(val, str) and _contains_secret(val):
            raise TaskTelemetryError(f'event field {key!r} matched secret pattern', code='unsafe_event')

    return event


def load_tasks(home=None, *, require_private_mode=True):
    """Load and validate ~/.8hats/tasks.json, or return None if absent."""
    base_dir = storage_dir(home)
    dir_status = _check_storage_dir(base_dir, require_private_mode=require_private_mode)
    if dir_status == 'missing':
        return None
    if dir_status != 'ok':
        raise TaskTelemetryError(f'refusing storage directory ({dir_status})', code=dir_status)

    data, status = _read_regular_nofollow(base_dir / TASKS_FILENAME, require_private_mode=require_private_mode)
    if status == 'missing':
        return None
    if status != 'ok':
        raise TaskTelemetryError(f'refusing tasks.json ({status})', code=status)

    try:
        doc = json.loads(data.decode('utf-8'))
    except (UnicodeDecodeError, ValueError, RecursionError) as exc:
        raise TaskTelemetryError(f'invalid tasks.json: {exc}', code='invalid_tasks_doc') from exc
    return validate_tasks_doc(doc)


def parse_events_bytes(raw_bytes, *, strict=False):
    """Parse task-events-v1 JSONL bytes line-by-line (preserving valid neighbors on invalid UTF-8)."""
    events = []
    corrupt_lines = []
    for lineno, raw_line in enumerate(raw_bytes.splitlines(), start=1):
        if not raw_line.strip(b' \t\r\n'):
            continue
        try:
            decoded = raw_line.decode('utf-8')
            parsed = json.loads(decoded)
            events.append(validate_event(parsed))
        except (UnicodeDecodeError, ValueError, RecursionError, TaskTelemetryError) as exc:
            if strict:
                raise TaskTelemetryError(f'corrupt event on line {lineno}: {exc}', code='corrupt_event') from exc
            corrupt_lines.append(lineno)
    return EventLog(events, corrupt_count=len(corrupt_lines), corrupt_lines=corrupt_lines)


def load_events(home=None, *, strict=False, require_private_mode=True):
    """Load ~/.8hats/task-events.jsonl with symlink refusal and strict/lenient modes."""
    base_dir = storage_dir(home)
    dir_status = _check_storage_dir(base_dir, require_private_mode=require_private_mode)
    if dir_status == 'missing':
        return EventLog()
    if dir_status != 'ok':
        raise TaskTelemetryError(f'refusing storage directory ({dir_status})', code=dir_status)

    data, status = _read_regular_nofollow(base_dir / EVENTS_FILENAME, require_private_mode=require_private_mode)
    if status == 'missing':
        return EventLog()
    if status != 'ok':
        raise TaskTelemetryError(f'refusing task-events.jsonl ({status})', code=status)
    return parse_events_bytes(data, strict=strict)


def _normalize_path_parts(raw_path):
    if not isinstance(raw_path, str):
        return None
    text = raw_path.strip()
    if not text:
        return None
    if text == '~' or text.startswith('~/') or text.startswith('~\\'):
        text = os.path.expanduser(text)

    win_match = WIN_DRIVE_RE.match(text)
    if win_match:
        drive = win_match.group(1).lower()
        rest = win_match.group(2).replace('\\', '/')
        norm = posixpath.normpath('/' + rest)
        segs = tuple(part for part in norm.split('/') if part)
        return (f'{drive}:/', segs, f'{drive}:{norm}')

    slash_text = text.replace('\\', '/')
    if slash_text.startswith('/'):
        norm = posixpath.normpath(slash_text)
        while norm.startswith('//'):
            norm = norm[1:]
        segs = tuple(part for part in norm.split('/') if part)
        return ('/', segs, norm)

    norm = posixpath.normpath(slash_text)
    if norm == '.':
        return ('', (), '.')
    segs = tuple(part for part in norm.split('/') if part)
    return ('', segs, norm)


def _path_prefix_match(cwd_parts, anchor_parts):
    cwd_root, cwd_segs, _ = cwd_parts
    anc_root, anc_segs, _ = anchor_parts
    if cwd_root != anc_root or len(cwd_segs) < len(anc_segs):
        return False
    return cwd_segs[:len(anc_segs)] == anc_segs


def _latest_matching_outcome(events, *, session_id, harness, task_id):
    if not session_id or task_id == 'unassigned':
        return None
    best_key = None
    best_outcome = None
    for idx, ev in enumerate(events):
        if not isinstance(ev, dict):
            continue
        if ev.get('event') != 'outcome':
            continue
        if ev.get('session_id') != session_id:
            continue
        if harness is not None and ev.get('harness') != harness:
            continue
        if ev.get('task_id') != task_id:
            continue
        outcome = ev.get('outcome')
        if not isinstance(outcome, str) or outcome not in VALID_OUTCOMES:
            continue
        try:
            ts = _parse_utc_ts(ev.get('ts', ''))
        except TaskTelemetryError:
            continue
        key = (ts, idx)
        if best_key is None or key >= best_key:
            best_key = key
            best_outcome = outcome
    return best_outcome


def _norm_session_surface(raw):
    """Return canonical VALID_SURFACES member or None for unknown/absent session surfaces."""
    if isinstance(raw, str):
        val = raw.strip().lower()
        if val in VALID_SURFACES:
            return val
    return None


def _extract_session_id(sess):
    """Extract session_id from explicit session dicts or native diagnose.py session dicts."""
    for key in ('session_id', 'id', 'root_id'):
        val = sess.get(key)
        if isinstance(val, str) and val.strip():
            return val.strip()
    source = sess.get('source')
    if isinstance(source, str) and source.strip():
        stem = Path(source.strip().replace('\\', '/')).stem
        if stem:
            return stem
    return None


def _extract_session_turns(sess):
    """Extract turn count from explicit 'turns' or len(events) for diagnose.py session dicts."""
    if 'turns' in sess and _nonneg_int(sess.get('turns')):
        return sess['turns']
    events = sess.get('events')
    if isinstance(events, (list, tuple)):
        return len(events)
    return 0


def resolve_session(
    tasks_doc,
    events,
    *,
    session_id=None,
    harness=None,
    surface=None,
    cwd=None,
    workspace=None,
    skills=None,
):
    """Resolve a session deterministically via the TT-04 5-level cascade."""
    surface = _norm_session_surface(surface)

    event_list = [
        ev for ev in (events or ())
        if surface is None or not isinstance(ev, dict) or ev.get('surface') in (None, surface)
    ]
    tasks = list(tasks_doc.get('tasks', ())) if isinstance(tasks_doc, dict) else []
    existing_ids = {t['id'] for t in tasks if isinstance(t, dict) and isinstance(t.get('id'), str)}
    active_tasks = [t for t in tasks if isinstance(t, dict) and t.get('active') is True]

    # Level 1: Latest bind event referencing an existing task or explicit 'unassigned'.
    if session_id:
        best_bind_key = None
        best_bind_ev = None
        for idx, ev in enumerate(event_list):
            if not isinstance(ev, dict):
                continue
            if ev.get('event') != 'bind':
                continue
            if ev.get('session_id') != session_id:
                continue
            if harness is not None and ev.get('harness') != harness:
                continue
            tid = ev.get('task_id')
            if not isinstance(tid, str) or (tid != 'unassigned' and tid not in existing_ids):
                continue
            try:
                ts = _parse_utc_ts(ev.get('ts', ''))
            except TaskTelemetryError:
                continue
            key = (ts, idx)
            if best_bind_key is None or key >= best_bind_key:
                best_bind_key = key
                best_bind_ev = ev
        if best_bind_ev is not None:
            resolved_id = best_bind_ev['task_id']
            return {
                'task_id': resolved_id,
                'source': best_bind_ev.get('source', 'confirm'),
                'confidence': 'high',
                'outcome': _latest_matching_outcome(
                    event_list, session_id=session_id, harness=harness, task_id=resolved_id
                ),
            }

    # Level 2: Exact paseo_workspace anchor match among active tasks (ASCII task_id tie-break).
    if workspace:
        ws_matches = [
            t['id']
            for t in active_tasks
            if workspace in (t.get('anchors') or {}).get('paseo_workspaces', ())
        ]
        if ws_matches:
            resolved_id = sorted(ws_matches)[0]
            return {
                'task_id': resolved_id,
                'source': 'auto_anchor:workspace',
                'confidence': 'high' if len(ws_matches) == 1 else 'medium',
                'outcome': _latest_matching_outcome(
                    event_list, session_id=session_id, harness=harness, task_id=resolved_id
                ),
            }

    # Level 3: Longest normalized cwd path prefix match among active tasks (segment boundary).
    if cwd:
        cwd_parts = _normalize_path_parts(cwd)
        if cwd_parts is not None:
            candidates = []
            for task in active_tasks:
                for raw_anchor in (task.get('anchors') or {}).get('paths', ()):
                    anc_parts = _normalize_path_parts(raw_anchor)
                    if anc_parts is not None and _path_prefix_match(cwd_parts, anc_parts):
                        candidates.append((-len(anc_parts[1]), -len(anc_parts[2]), task['id']))
            if candidates:
                candidates.sort()
                resolved_id = candidates[0][2]
                return {
                    'task_id': resolved_id,
                    'source': 'auto_anchor:path',
                    'confidence': 'medium',
                    'outcome': _latest_matching_outcome(
                        event_list, session_id=session_id, harness=harness, task_id=resolved_id
                    ),
                }

    # Level 4: Exact skill anchor match among active tasks (ASCII task_id tie-break).
    if skills:
        if isinstance(skills, str):
            skill_set = {skills}
        elif isinstance(skills, dict):
            skill_set = {k for k, v in skills.items() if isinstance(k, str) and k and v}
        else:
            skill_set = {s for s in skills if isinstance(s, str) and s}
        if skill_set:
            skill_matches = [
                t['id']
                for t in active_tasks
                if skill_set.intersection((t.get('anchors') or {}).get('skills', ()))
            ]
            if skill_matches:
                resolved_id = sorted(skill_matches)[0]
                return {
                    'task_id': resolved_id,
                    'source': 'auto_anchor:skill',
                    'confidence': 'medium' if len(skill_matches) == 1 else 'low',
                    'outcome': _latest_matching_outcome(
                        event_list, session_id=session_id, harness=harness, task_id=resolved_id
                    ),
                }

    # Level 5: Unassigned.
    return {
        'task_id': 'unassigned',
        'source': 'unassigned',
        'confidence': 'none',
        'outcome': None,
    }


def _extract_rate_pair(session, prefix):
    nested = session.get(prefix)
    if isinstance(nested, dict):
        n = nested.get('n', 0)
        d = nested.get('d', 0)
    else:
        n = session.get(f'{prefix}_n', 0)
        d = session.get(f'{prefix}_d', 0)
    if _nonneg_int(n) and _nonneg_int(d) and n <= d:
        return n, d
    return 0, 0


def _session_label_counts(session_items, labels):
    tasks = []
    cur_task = None
    done_claims = 0
    no_proof_claims = 0
    for item in session_items:
        if not isinstance(item, dict):
            continue
        lab = labels.get(item.get('id'))
        if not isinstance(lab, dict):
            continue
        if not item.get('person'):
            if lab.get('claims_done') is True:
                done_claims += 1
                if lab.get('proof') == 'none':
                    no_proof_claims += 1
            continue
        if lab.get('author', 'person') != 'person':
            continue
        if cur_task is None or lab.get('kind') == 'new_task':
            cur_task = []
            tasks.append(cur_task)
        cur_task.append(lab)
        if lab.get('claims_done') is True:
            done_claims += 1
            if lab.get('proof') == 'none':
                no_proof_claims += 1
    sb_n = sum(1 for t in tasks if any(x.get('kind') == 'sent_back' for x in t))
    return sb_n, len(tasks), no_proof_claims, done_claims


def _derive_sessions_from_events(events):
    seen = set()
    derived = []
    for ev in events:
        if not isinstance(ev, dict):
            continue
        sid = ev.get('session_id')
        harness = ev.get('harness')
        if not isinstance(sid, str) or not isinstance(harness, str):
            continue
        key = (harness, sid)
        if key not in seen:
            seen.add(key)
            derived.append({'session_id': sid, 'harness': harness, 'turns': 0})
    return derived


def build_task_outcomes_share(tasks_doc, events, sessions=None, *, items=None, labels=None, surface=None):
    """Build a privacy-clean au-task-outcomes-1 share dict with bt_01..bt_24 codes."""
    if tasks_doc is not None:
        validate_tasks_doc(tasks_doc)
    event_list = list(events or ())
    if sessions is None:
        sessions_list = _derive_sessions_from_events(event_list)
    else:
        sessions_list = list(sessions)

    items_by_session = {}
    if items:
        for item in items:
            if isinstance(item, dict) and type(item.get('session')) is int:
                items_by_session.setdefault(item['session'], []).append(item)

    tasks = list(tasks_doc['tasks']) if tasks_doc is not None else []
    buckets = {}
    for idx, task in enumerate(tasks, start=1):
        code = f'bt_{idx:02d}'
        tid = task['id']
        buckets[tid] = {
            'task_code': code,
            'domain': task['domain'],
            'active': bool(task['active']),
            'sessions': 0,
            'turns': 0,
            'outcomes': {'shipped': 0, 'edited_by_hand': 0, 'dropped': 0, 'unrecorded': 0},
            'sent_back_n': 0,
            'sent_back_d': 0,
            'no_proof_n': 0,
            'no_proof_d': 0,
            'attribution_sources': {'bind': 0, 'auto_anchor': 0},
        }

    total_sessions = 0
    assigned_sessions = 0
    unassigned_sessions = 0
    outcomes_total = {'shipped': 0, 'edited_by_hand': 0, 'dropped': 0, 'unrecorded': 0}

    for si, sess in enumerate(sessions_list):
        if not isinstance(sess, dict):
            continue
        total_sessions += 1

        counter = sess.get('setup_counter') if isinstance(sess.get('setup_counter'), dict) else {}
        meta = counter.get('meta') if isinstance(counter.get('meta'), dict) else {}
        sess_surface = _norm_session_surface(
            surface if surface is not None else (sess.get('surface') or meta.get('surface'))
        )
        sess_cwd = sess.get('cwd') or meta.get('cwd') or sess.get('workdir') or meta.get('workdir')
        sess_workspace = (
            sess.get('workspace')
            or sess.get('paseo_workspace')
            or meta.get('paseo_workspace')
            or meta.get('workspace')
        )
        sess_skills = sess.get('skills') or counter.get('skills')

        res = resolve_session(
            tasks_doc,
            event_list,
            session_id=_extract_session_id(sess),
            harness=sess.get('harness') or sess.get('provider'),
            surface=sess_surface,
            cwd=sess_cwd,
            workspace=sess_workspace,
            skills=sess_skills,
        )
        tid = res['task_id']
        outcome_key = res['outcome'] if isinstance(res['outcome'], str) and res['outcome'] in VALID_OUTCOMES else 'unrecorded'
        outcomes_total[outcome_key] += 1

        if tid == 'unassigned' or tid not in buckets:
            unassigned_sessions += 1
            continue

        assigned_sessions += 1
        bucket = buckets[tid]
        bucket['sessions'] += 1
        bucket['turns'] += _extract_session_turns(sess)
        bucket['outcomes'][outcome_key] += 1

        sess_items = items_by_session.get(si)
        if sess_items and labels:
            sb_n, sb_d, np_n, np_d = _session_label_counts(sess_items, labels)
        else:
            sb_n, sb_d = _extract_rate_pair(sess, 'sent_back')
            np_n, np_d = _extract_rate_pair(sess, 'no_proof')
        bucket['sent_back_n'] += sb_n
        bucket['sent_back_d'] += sb_d
        bucket['no_proof_n'] += np_n
        bucket['no_proof_d'] += np_d

        if str(res['source']).startswith('auto_anchor:'):
            bucket['attribution_sources']['auto_anchor'] += 1
        else:
            bucket['attribution_sources']['bind'] += 1

    task_rows = []
    for task in tasks:
        b = buckets[task['id']]
        task_rows.append({
            'task_code': b['task_code'],
            'domain': b['domain'],
            'active': b['active'],
            'sessions': b['sessions'],
            'turns': b['turns'],
            'share_pct': _pct(b['sessions'], total_sessions),
            'outcomes': b['outcomes'],
            'sent_back': {
                'n': b['sent_back_n'],
                'd': b['sent_back_d'],
                'pct': _pct(b['sent_back_n'], b['sent_back_d']),
            },
            'no_proof': {
                'n': b['no_proof_n'],
                'd': b['no_proof_d'],
                'pct': _pct(b['no_proof_n'], b['no_proof_d']),
            },
            'attribution_sources': b['attribution_sources'],
        })

    share_doc = {
        'schema': SCHEMA,
        'total_sessions': total_sessions,
        'assigned_sessions': assigned_sessions,
        'unassigned_sessions': unassigned_sessions,
        'outcomes_total': outcomes_total,
        'tasks': task_rows,
    }
    if not valid_outcomes(share_doc):
        raise TaskTelemetryError('generated au-task-outcomes-1 payload failed schema/privacy check', code='privacy_violation')
    return share_doc


def read_task_outcomes(home, sessions=None, *, items=None, labels=None, surface=None, require_private_mode=True):
    """Read ~/.8hats/tasks.json & task-events.jsonl and emit anonymized au-task-outcomes-1.

    Returns None gracefully when ~/.8hats or both files are absent, when POSIX
    permissions are overly permissive (mode & 0o077 != 0), or when symlink
    refusal leaves no regular readable source file.
    """
    base_dir = storage_dir(home)
    if _check_storage_dir(base_dir, require_private_mode=require_private_mode) != 'ok':
        return None

    tasks_bytes, tasks_status = _read_regular_nofollow(
        base_dir / TASKS_FILENAME, require_private_mode=require_private_mode
    )
    events_bytes, events_status = _read_regular_nofollow(
        base_dir / EVENTS_FILENAME, require_private_mode=require_private_mode
    )

    if tasks_status == 'unsafe_permissions' or events_status == 'unsafe_permissions':
        return None
    if tasks_status != 'ok' and events_status != 'ok':
        return None

    tasks_doc = None
    if tasks_status == 'ok':
        try:
            tasks_doc = validate_tasks_doc(json.loads(tasks_bytes.decode('utf-8')))
        except (UnicodeDecodeError, ValueError, RecursionError, TaskTelemetryError):
            tasks_doc = None

    events = EventLog()
    if events_status == 'ok':
        events = parse_events_bytes(events_bytes, strict=False)

    if tasks_doc is None and not events and sessions is None:
        return None

    return build_task_outcomes_share(
        tasks_doc,
        events,
        sessions=sessions,
        items=items,
        labels=labels,
        surface=surface,
    )


def _collect_strings(obj):
    out = []
    if isinstance(obj, dict):
        for v in obj.values():
            out.extend(_collect_strings(v))
    elif isinstance(obj, list):
        for item in obj:
            out.extend(_collect_strings(item))
    elif isinstance(obj, str):
        out.append(obj)
    return out


def _valid_outcome_counts(counts):
    if not isinstance(counts, dict) or set(counts.keys()) != _OUTCOME_COUNT_KEYS:
        return False
    return all(_nonneg_int(counts[k]) for k in _OUTCOME_COUNT_KEYS)


def _valid_rate_triple(triple):
    if not isinstance(triple, dict) or set(triple.keys()) != _RATE_TRIPLE_KEYS:
        return False
    if not (_nonneg_int(triple['n']) and _nonneg_int(triple['d'])):
        return False
    if triple['n'] > triple['d']:
        return False
    return _opt_pct(triple['pct'])


def valid_outcomes(doc):
    """Strictly validate an anonymized au-task-outcomes-1 document against the canonical schema."""
    if not isinstance(doc, dict) or set(doc.keys()) != _OUTCOMES_TOP_KEYS:
        return False
    if doc['schema'] != SCHEMA:
        return False
    for k in ('total_sessions', 'assigned_sessions', 'unassigned_sessions'):
        if not _nonneg_int(doc[k]):
            return False
    if doc['assigned_sessions'] + doc['unassigned_sessions'] != doc['total_sessions']:
        return False
    if not _valid_outcome_counts(doc['outcomes_total']):
        return False

    tasks = doc['tasks']
    if not isinstance(tasks, list) or len(tasks) > MAX_TASKS:
        return False

    seen_codes = set()
    for row in tasks:
        if not isinstance(row, dict) or set(row.keys()) != _OUTCOME_ROW_KEYS:
            return False
        code = row['task_code']
        if not isinstance(code, str) or not TASK_CODE_RE.fullmatch(code) or code in seen_codes:
            return False
        seen_codes.add(code)
        if not isinstance(row['domain'], str) or row['domain'] not in VALID_DOMAINS:
            return False
        if not isinstance(row['active'], bool):
            return False
        if not (_nonneg_int(row['sessions']) and _nonneg_int(row['turns'])):
            return False
        if not _opt_pct(row['share_pct']):
            return False
        if not _valid_outcome_counts(row['outcomes']):
            return False
        if not (_valid_rate_triple(row['sent_back']) and _valid_rate_triple(row['no_proof'])):
            return False
        attr = row['attribution_sources']
        if not isinstance(attr, dict) or set(attr.keys()) != _ATTR_SOURCE_KEYS:
            return False
        if not all(_nonneg_int(attr[k]) for k in _ATTR_SOURCE_KEYS):
            return False

    allowed_strings = {SCHEMA} | set(VALID_DOMAINS)
    for val in _collect_strings(doc):
        if val not in allowed_strings and not TASK_CODE_RE.fullmatch(val):
            return False
        if _contains_secret(val) or _EMAIL_RE.search(val) or _PATH_RE.search(val):
            return False

    return True
