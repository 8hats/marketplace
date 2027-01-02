"""Shared low-level reading, symlink-safe I/O, and discovery helpers for readers/ (CR-05)."""
import datetime as dt
import errno
import json
import math
import os
import re
import sqlite3
import stat
from pathlib import Path
from typing import NamedTuple
from urllib.parse import quote

import agent_activity
import history_sources as sources
from measurement_window import event_timestamp


class NormalizedSessionStream(NamedTuple):
    """Normalized 3-tuple returned by every reader adapter's read_file()."""
    origin: object
    interactive: object
    events: list


SKIP = (
    '<command-name>', '<local-command', 'Caveat:', '<task-notification>', '[Request interrupted',
    'This session is being continued', '<environment_context>', '<user_instructions>', '# AGENTS.md', '<turn_aborted>',
    '<user_shell_command>', '<system-reminder>', '<permissions instructions>', '<skill>', '<paseo-system>',
)
INTERACTIVE_CLAUDE = {None, 'cli', 'claude-vscode', 'claude-desktop', 'claude-jetbrains'}
INTERACTIVE_CODEX = {None, 'codex_cli_rs', 'codex_vscode', 'codex-tui', 'Codex Desktop'}
CODEX_AUTOMATION_ORIGINATORS = ('codex_exec', 'exec')
# Codex apps where a person types. A typed message in a real Codex log carries no author, so the app is the mark, or a
# thread the app itself opened for its user (thread_source). Paseo and other hosts of the app server run as codex_cli_rs
# with the source vscode and no thread_source: their messages stay unknown without a Paseo join.
TYPED_CODEX = ('codex-tui', 'codex_vscode', 'Codex Desktop')
# Claude sessions run through the Agent SDK (Paseo and similar hosts) carry these; one-prompt `claude -p` runs do too,
# so with --include-sdk only sessions with at least two person turns count, and agents' relays are filtered by author.
SDK_CLAUDE = {'sdk-cli', 'sdk-ts', 'sdk-py'}

RELAY = re.compile(r'^<[a-z-]+-message\b')
# Paseo can append its envelope to the relayed text instead of leading with it.
PASEO_RELAY_SUFFIX = re.compile(
    r'(?:^|\n)<paseo-message\b(?=[^>\n]*\bmessage-id="[^"]+")(?![^>\n]*\bkind="user-message")'
    r'(?=[^>\n]*(?:\bsource-agent-id="[^"]+"|\bkind="(?:schedule|agent-notification)"))[^>\n]*/>\s*$'
)
# Paseo's leading system envelope carries the sending agent or an automated kind. An explicit user-message kind stays
# a person turn even when the envelope also names a source agent.
PASEO_SYSTEM_RELAY = re.compile(
    r'^<paseo-system\b(?![^>\n]*\bkind="user-message")(?=[^>\n]*(?:\bsource-agent-id="[^"]+"|\bkind="(?:agent-message|agent-notification|schedule)"))'
)

_TAIL_STAMP_RE = re.compile(rb'"(?:timestamp|created_at)"\s*:\s*"([^"\\]+)"')
_PREFILTER_KEEP = (
    b'session_meta', b'"type":"user"', b'"type": "user"', b'"role":"user"', b'"role": "user"',
    b'user_message', b'USER_INPUT', b'UserMessage', b'is_subagent', b'subagent',
    b'parent_conversation_id', b'parentConversationId',
    b'invoke_subagent', b'Created the following subagent:',
    b'totalCostUSD', b'totalLinesAdded', b'totalLinesRemoved',
)
_PREFILTER_KEEP_CI = re.compile(rb'subagent', re.IGNORECASE)
_UUID_RE = re.compile(r'[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}')
_SAFE_ID_RE = re.compile(r'[A-Za-z0-9_-]{1,128}')
_ASCII_FLOAT_RE = re.compile(r'\d+(?:\.\d+)?')


def ts(v):
    try:
        t = dt.datetime.fromisoformat(str(v).replace('Z', '+00:00'))
        return t if t.tzinfo else t.replace(tzinfo=dt.timezone.utc)
    except (ValueError, TypeError):
        return None


def text_of(c):
    if isinstance(c, str):
        return c
    if isinstance(c, list):
        if any(isinstance(b, dict) and b.get('type') in ('tool_result', 'function_call_output') for b in c):
            return None
        return '\n'.join(
            b['text'] for b in c
            if isinstance(b, dict) and isinstance(b.get('text'), str) and b.get('type') in (None, 'text', 'input_text', 'output_text')
        )
    return None


_TRAILING_META_RE = re.compile(
    r'(?:<(ADDITIONAL_METADATA|USER_SETTINGS_CHANGE)>.*?</\1>\s*)+',
    re.DOTALL,
)


def _strip_user_request_wrapper(text):
    """Strip <USER_REQUEST>...</USER_REQUEST> (and trailing <ADDITIONAL_METADATA>...</ADDITIONAL_METADATA>) when present."""
    if not isinstance(text, str):
        return text
    s = text.strip()
    if s.startswith('<USER_REQUEST>'):
        end_req = s.rfind('</USER_REQUEST>')
        if end_req != -1:
            tail = s[end_req + len('</USER_REQUEST>'):].strip()
            if not tail or _TRAILING_META_RE.fullmatch(tail):
                return s[len('<USER_REQUEST>'):end_req].strip()
    return text


def is_automated_turn(text):
    text = _strip_user_request_wrapper(text).lstrip()
    return bool(RELAY.match(text) or PASEO_RELAY_SUFFIX.search(text) or PASEO_SYSTEM_RELAY.match(text)
                or text.startswith((*SKIP, '<SYSTEM_MESSAGE>')))


def paseo_resolve(sender, provider_person):
    import paseo_author as pa
    return pa.resolve(sender, provider_person)


def paseo_author(record, provider='claude'):
    # The run's Paseo author map lives in paseo_author, so every importer sees one state.
    import paseo_author as pa
    return pa.author(record, provider)


def is_codex_user_item(record):
    payload = record.get('payload') or {}
    return record.get('type') == 'response_item' and payload.get('type') == 'message' and payload.get('role') == 'user'


def is_codex_user_event(record):
    payload = record.get('payload') or {}
    return record.get('type') == 'event_msg' and payload.get('type') == 'user_message'


def claude_person_mark(record):
    origin = record.get('origin')
    return isinstance(origin, dict) and origin.get('kind') == 'human'


def person_text(s):
    return s.strip() if isinstance(s, str) and s.strip() and not is_automated_turn(s) else None


class _ReadHealth:
    """One source file, including preview reads where no text or trace is retained."""
    parsed = dropped_lines = truncated_tail_lines = 0
    line = 0
    partial = False
    hash_digest = True
    prefilter_lo = None
    prefilter_min_bytes = 0
    origin_ready = True
    index_lo = None
    boundary_hit = False
    paseo = False


def count_unreadable_line(evidence, raw, lo, hi, timestamp=None, *, malformed_json=False, event_window=None):
    if (malformed_json and evidence.parsed and not raw.endswith(b'\n')
            and raw.lstrip().startswith(b'{')):
        # 7.25: the file is being written; its unfinished last line is skipped and counted
        # as a warning, never a dropped line, and never makes the file, session or harness partial.
        evidence.truncated_tail_lines += 1
        return
    if timestamp is None:
        # A damaged record can still have an intact timestamp or created_at field.
        match = _TAIL_STAMP_RE.search(raw)
        if match:
            parse = event_timestamp if event_window else ts
            timestamp = parse(match[1].decode('ascii', errors='replace'))
    if event_window:
        if timestamp is None:
            evidence.partial = True
        event_window.observe(timestamp)
        in_window = event_window.contains(timestamp)
    else:
        in_window = timestamp is None or lo <= timestamp < hi
    index_lo = getattr(evidence, 'index_lo', None)
    if timestamp is not None and index_lo is not None and lo is not None and index_lo <= timestamp < lo:
        evidence.boundary_hit = True
    if in_window:
        evidence.dropped_lines += 1


def _open_nofollow(path):
    """Open path for binary reading, refusing symlinks."""
    if isinstance(path, str) and hasattr(path, "open_checked"):
        return path.open_checked()
    if Path(path).is_symlink():
        raise OSError(errno.ELOOP, 'Refusing symlink', str(path))
    flags = os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0)
    fd = os.open(path, flags)
    return os.fdopen(fd, 'rb')


def _window_contains(lo, hi, health):
    index_lo = getattr(health, 'index_lo', None)
    def contains(stamp):
        if stamp is None:
            return False
        if lo <= stamp < hi:
            return True
        if index_lo is not None and index_lo <= stamp < lo:
            health.boundary_hit = True
        return False
    return contains


def _tail_max_ts(f):
    """Latest parseable tail timestamp when f opens safely without symlinks and every tail timestamp is parseable, else None."""
    try:
        with _open_nofollow(f) as fh:
            size = os.fstat(fh.fileno()).st_size
            if size > 65536:
                fh.seek(size - 65536)
            tail = fh.read()
    except OSError:
        return None
    latest = None
    for match in _TAIL_STAMP_RE.finditer(tail):
        stamp = ts(match.group(1).decode('ascii', errors='replace'))
        if stamp is None:
            return None
        if latest is None or stamp > latest:
            latest = stamp
    return latest


def _tail_before(f, lo):
    """True only when f opens safely without symlinks, has >=1 parseable tail timestamp, and every tail timestamp < lo."""
    latest = _tail_max_ts(f)
    return latest is not None and latest < lo


def _line_before(raw, prefilter_lo, health=None):
    """True only when raw is a complete JSON-object line with >=1 parseable timestamp and every timestamp < prefilter_lo."""
    if not raw.endswith(b'\n'):
        return False
    stripped = raw.strip()
    if not (stripped.startswith(b'{') and stripped.endswith(b'}')):
        return False
    for token in _PREFILTER_KEEP:
        if token in raw:
            return False
    if _PREFILTER_KEEP_CI.search(raw):
        return False
    index_lo = getattr(health, 'index_lo', None)
    found = saw_boundary = False
    for match in _TAIL_STAMP_RE.finditer(raw):
        stamp = ts(match.group(1).decode('ascii', errors='replace'))
        if stamp is None or stamp >= prefilter_lo:
            return False
        if index_lo is not None and stamp >= index_lo:
            saw_boundary = True
        found = True
    if found and saw_boundary:
        health.boundary_hit = True
    return found


def _records(lines, health, lo, hi, event_window):
    prefilter_lo = None if event_window is not None else getattr(health, 'prefilter_lo', None)
    prefilter_min = getattr(health, 'prefilter_min_bytes', 0)
    hash_digest = getattr(health, 'hash_digest', True)
    for raw in lines:
        if hash_digest and getattr(health, 'activity', None):
            health.activity.digest.update(raw)
        if not raw.strip():
            continue
        if (prefilter_lo is not None and health.parsed >= 5 and getattr(health, 'origin_ready', True)
                and not (getattr(health, 'activity', None) and health.activity.labelling)
                and len(raw) >= prefilter_min and _line_before(raw, prefilter_lo, health)):
            continue
        health.line += 1
        try:
            row = json.loads(raw)
        except (ValueError, RecursionError):
            count_unreadable_line(health, raw, lo, hi, malformed_json=True, event_window=event_window)
            continue
        if not isinstance(row, dict) or not row:
            count_unreadable_line(health, raw, lo, hi, event_window=event_window)
            continue
        health.parsed += 1
        yield raw, row


def _check_usage(record, key, health):
    """Invalid counters are missing evidence. Keep the rest of the message and its action."""
    usage = record.get(key)
    if usage is None:
        return
    fields = ('input_tokens', 'output_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens',
              'cached_input_tokens', 'total_tokens')
    if not isinstance(usage, dict) or any(type(usage[k]) is not int or usage[k] < 0
                                          for k in fields if usage.get(k) is not None):
        health.partial = True
        record.pop(key)


_PASEO_ATTR_RE = re.compile(r'([a-zA-Z0-9_-]+)\s*=\s*(?:"([^"]*)"|\'([^\']*)\')')


def _parse_paseo_message_tag(text, start):
    """Parse one <paseo-message ...> tag at start into (end_exclusive, attrs_dict), or None if malformed."""
    n = len(text)
    i = start + len('<paseo-message')
    if i >= n or text[i] not in (' ', '\t', '\r', '\n', '/', '>'):
        return None
    attrs = {}
    while i < n:
        while i < n and text[i] in (' ', '\t', '\r', '\n'):
            i += 1
        if i >= n:
            return None
        if text[i] == '>':
            return i + 1, attrs
        if text[i] == '/' and i + 1 < n and text[i + 1] == '>':
            return i + 2, attrs
        m = _PASEO_ATTR_RE.match(text, i)
        if not m:
            return None
        key = m.group(1).lower()
        val = m.group(2) if m.group(2) is not None else m.group(3)
        if key in attrs:
            return None
        attrs[key] = val
        i = m.end()
    return None


def _is_automated_antigravity(text):
    if not isinstance(text, str):
        return False
    if text.lstrip().startswith('<SYSTEM_MESSAGE>'):
        return True
    if '<paseo-message' not in text:
        return False
    pos = 0
    while True:
        start = text.find('<paseo-message', pos)
        if start == -1:
            break
        parsed = _parse_paseo_message_tag(text, start)
        if parsed is None or parsed[1].get('kind') != 'user-message':
            return True
        pos = parsed[0]
    return False


def _strip_paseo_user_message_tags(text):
    if not isinstance(text, str) or '<paseo-message' not in text:
        return text
    out = []
    pos = 0
    while True:
        start = text.find('<paseo-message', pos)
        if start == -1:
            out.append(text[pos:])
            break
        parsed = _parse_paseo_message_tag(text, start)
        if parsed is not None and parsed[1].get('kind') == 'user-message':
            out.append(text[pos:start])
            pos = parsed[0]
        else:
            out.append(text[pos:start + len('<paseo-message')])
            pos = start + len('<paseo-message')
    return ''.join(out).strip()


def _safe_int(val):
    if isinstance(val, bool) or val is None:
        return 0
    if isinstance(val, float) and not math.isfinite(val):
        return 0
    try:
        return int(val)
    except (ValueError, TypeError, OverflowError):
        return 0


def _safe_nonneg_int(val):
    n = _safe_int(val)
    return n if n > 0 else 0


def is_safe_id(value):
    """Return True iff value is a safe ASCII identifier ([A-Za-z0-9_-]{1,128})."""
    return isinstance(value, str) and bool(_SAFE_ID_RE.fullmatch(value))


def parse_timestamp(value, event_window=None):
    """Parse an epoch (s/ms int, float, or ASCII numeric string) or ISO-8601 timestamp safely."""
    if value is None or isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        if isinstance(value, float) and not math.isfinite(value):
            return None
        if value <= 0:
            return None
        try:
            secs = value / 1000.0 if value >= 1e12 else float(value)
            if not math.isfinite(secs):
                return None
            return dt.datetime.fromtimestamp(secs, tz=dt.timezone.utc)
        except (OSError, OverflowError, ValueError):
            return None
    if isinstance(value, str):
        val = value.strip()
        if not val:
            return None
        if val.isascii() and val.isdigit():
            try:
                return parse_timestamp(int(val), event_window=event_window)
            except (OverflowError, ValueError):
                return None
        if val.isascii() and _ASCII_FLOAT_RE.fullmatch(val):
            try:
                return parse_timestamp(float(val), event_window=event_window)
            except (OverflowError, ValueError):
                return None
        return (event_timestamp if event_window else ts)(val)
    return None


def open_sqlite_readonly(path, health=None, *, check_sidecars=False):
    """Open a SQLite DB strictly read-only with WAL support and safe immutable fallback.

    1. Refuses symlinks on path and its immediate parent, and refuses non-regular files.
    2. Percent-encodes URI-reserved characters (?, #, %, etc.) in file: URI.
    With check_sidecars, refuse unsafe WAL/index files, use immutable only
    when closed and propagate live read failures. Default for other readers:
    3. Tries mode=ro first (with timeout=2.0 and a probe query) so live/uncheckpointed WAL rows are read.
    4. Only on sqlite3.OperationalError falls back to mode=ro&immutable=1; if a non-empty -wal file exists
       (checked via lstat, refusing symlinks), marks health.partial = True.
    """
    p = Path(path)
    if p.is_symlink() or p.parent.is_symlink():
        raise OSError(errno.ELOOP, 'Refusing symlink', str(p))
    st = p.lstat()
    if not stat.S_ISREG(st.st_mode):
        raise OSError(errno.EINVAL, 'Not a regular file', str(p))
    encoded = quote(p.resolve().as_posix(), safe='/:')
    uri_ro = f'file:{encoded}?mode=ro'
    if check_sidecars:
        # Closed WAL-mode files would create -wal and -shm even with mode=ro.
        # Never retry a live DB as immutable: that would drop committed WAL rows.
        live = False
        for suffix in ('-wal', '-shm'):
            sidecar = Path(f'{p}{suffix}')
            try:
                mode = sidecar.lstat().st_mode
            except FileNotFoundError:
                continue
            if stat.S_ISLNK(mode):
                raise OSError(errno.ELOOP, 'Refusing symlink', str(sidecar))
            if not stat.S_ISREG(mode):
                raise OSError(errno.EINVAL, 'Not a regular file', str(sidecar))
            live = True
        uri = uri_ro if live else uri_ro + '&immutable=1'
        con = sqlite3.connect(uri, uri=True, timeout=5.0)
        try:
            con.execute('PRAGMA busy_timeout = 5000')
            con.execute('SELECT 1 FROM sqlite_master LIMIT 1').fetchone()
            return con
        except Exception:
            con.close()
            raise

    try:
        con = sqlite3.connect(uri_ro, uri=True, timeout=2.0)
        try:
            con.execute('SELECT 1 FROM sqlite_master LIMIT 1').fetchone()
            return con
        except Exception:
            con.close()
            raise
    except sqlite3.OperationalError:
        pass

    uri_imm = f'file:{encoded}?mode=ro&immutable=1'
    con = sqlite3.connect(uri_imm, uri=True, timeout=2.0)
    try:
        con.execute('SELECT 1 FROM sqlite_master LIMIT 1').fetchone()
    except Exception:
        con.close()
        raise

    wal_path = Path(f'{p}-wal')
    try:
        if wal_path.is_symlink():
            if health is not None:
                health.partial = True
        else:
            wal_st = wal_path.lstat()
            if stat.S_ISREG(wal_st.st_mode) and wal_st.st_size > 0 and health is not None:
                health.partial = True
    except FileNotFoundError:
        pass
    except OSError:
        if health is not None:
            health.partial = True
    return con


def _norm_usage(u):
    """kimi_history usage tuple -> the counter's usage keys (Claude names, as setup_profile._token_components reads)."""
    if u is None:
        return None
    return {'input_tokens': u[0], 'output_tokens': u[1], 'cache_read_input_tokens': u[2], 'cache_creation_input_tokens': u[3]}


def default_native_ids(path, harness_id):
    """Extract candidate native session identifiers from a transcript path."""
    p = Path(path)
    ids = {p.stem, p.parent.name, *_UUID_RE.findall(p.name)}
    return {(harness_id, ident) for ident in ids}


def walk_jsonl_trees(home, provider, errors=None):
    """Bounded symlink-refusing recursive discovery for Claude Code and Codex JSONL trees."""
    selected = sources.selected(provider, errors) if sources.CURRENT.get() is not None else None
    if selected == []:
        return []
    from setup_profile import delivery_roots
    root = delivery_roots(home)[provider]
    files = []

    def failed(error):
        if errors is not None and not isinstance(error, FileNotFoundError):
            errors.append(error.filename)

    if selected is not None:
        trees = [(path, True) for path in selected]
    else:
        trees = ((root / 'projects', True),) if provider == 'claude' else (
            (root / 'sessions', True), (root / 'archived_sessions', False))
    seen_files = set()

    def walk(folder, recursive, ancestors=()):
        try:
            if folder.is_symlink():
                return
            identity = folder.stat()
            key = (identity.st_dev, identity.st_ino)
            if key in ancestors:
                return
            with os.scandir(folder) as entries:
                visible = [entry for entry in entries if not entry.name.startswith('.')]
            # Match the original recursive glob order. Session order feeds the batches.
            for entry in visible:
                if not entry.name.endswith('.jsonl') or folder.parent.name == 'subagents':
                    continue
                if folder.name == 'subagents' and not agent_activity.child_artifact(entry.name):
                    continue
                try:
                    if not entry.is_file(follow_symlinks=False):
                        continue
                    st = entry.stat(follow_symlinks=False)
                    identity = (st.st_dev, st.st_ino) if st.st_ino else entry.path
                    if identity not in seen_files:
                        seen_files.add(identity)
                        files.append(entry.path)
                except OSError as error:
                    failed(error)
            if recursive:
                for entry in visible:
                    try:
                        if not entry.is_dir(follow_symlinks=False) or (
                                selected is not None and (sources.link(entry.path) or sources.excluded(entry.path))):
                            continue
                        if entry.name == 'subagents' and provider != 'claude':
                            continue
                        if folder.name == 'subagents' and not agent_activity.child_artifact(entry.name):
                            continue
                        if folder.parent.name == 'subagents' and entry.name != 'subagents':
                            continue
                        walk(Path(entry.path), True, (*ancestors, key))
                    except OSError as error:
                        failed(error)
        except OSError as error:
            failed(error)

    for folder, recursive in trees:
        walk(folder, recursive)
    return files
