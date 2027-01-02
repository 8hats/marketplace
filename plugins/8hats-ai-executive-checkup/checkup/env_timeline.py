"""Local aggregate history. No transcript or upload dependencies."""
from decimal import Decimal
import json
import math
import os
import re
import secrets
import stat
import tempfile
from datetime import date, datetime, timezone
from functools import lru_cache
from html import escape, unescape
from pathlib import Path

VERSION = 'env-timeline-v1'
FILE = VERSION + '.json'
TOOLS = {'claude', 'claude-code', 'codex', 'gemini', 'gemini-cli', 'antigravity',
         'kimi', 'kimi-code', 'opencode', 'paseo'}
PACKAGES = {'base', '8hats-base', 'practice-coach', 'pit-crew', 'checkup', 'agent-system',
            'agents-coworking', 'whatsapp-read', 'night-mode', 'github-workspace',
            'practice-pack-ai-work'}
DOMAINS = ('engineering', 'business', 'mixed')
FLOORS = {'eligible_tasks': 15, 'done_claims': 15, 'active_days': 3}
LIMIT = 4 * 1024 * 1024
MAX_BASE_STATE_BYTES = 256 * 1024
MAX_RUNS = 64
MAX_CHANGES = 256

_BASE_INSTALLED_PARTS = tuple('.local/state/agent-system/installed.json'.split('/'))
_BASE_CHANGELOG_PARTS = tuple('.local/state/agent-system/change-log.jsonl'.split('/'))
_BASE_EPOCHS_PARTS = tuple('.local/state/agent-system/usage-epochs.json'.split('/'))
_BASE_BLOCKER = 'pending.json'
_RECEIPT_LOCATIONS = (
    tuple('.8hats/packages/state/receipt.json'.split('/')),
    tuple('.8hats-packages/state/receipt.json'.split('/')),
)
_RECEIPT_BLOCKER = 'undo.json'


class LocalSection(str):
    """Trusted markup, never deserialized from a package."""


def _number(value, maximum=10**9):
    return type(value) in (int, float) and 0 <= value <= maximum and math.isfinite(value)


def _version(value):
    return isinstance(value, str) and re.fullmatch(r'v?[0-9]{1,5}(?:\.[0-9]{1,5}){1,3}', value)


def _day(value):
    return date.fromisoformat(value).isoformat()


def _utc_stamp(value):
    if not isinstance(value, str):
        return None
    try:
        return datetime.strptime(value, '%Y-%m-%dT%H:%M:%SZ').isoformat() + 'Z'
    except ValueError:
        return None


def _valid_part(part):
    return (type(part) is str and bool(part) and part not in ('.', '..')
            and '/' not in part and '\\' not in part and '\x00' not in part)


def _blocker_absent(dir_fd, blocker):
    if not blocker:
        return True
    if not _valid_part(blocker):
        return False
    try:
        os.lstat(blocker, dir_fd=dir_fd)
        return False
    except FileNotFoundError:
        return True
    except OSError:
        return False


def _root_walk_parts(root):
    try:
        root_str = os.fspath(root)
    except TypeError:
        return None
    if not isinstance(root_str, str) or not root_str or '\x00' in root_str or root_str.startswith('//'):
        return None
    raw_segments = root_str.split('/')
    if any(seg == '..' or '\\' in seg for seg in raw_segments):
        return None
    rel_parts = tuple(seg for seg in raw_segments if seg and seg != '.')
    if root_str.startswith('/'):
        parts = rel_parts
    else:
        try:
            cwd = os.getcwd()
        except OSError:
            return None
        if not cwd.startswith('/') or cwd.startswith('//'):
            return None
        parts = tuple(seg for seg in cwd.split('/') if seg) + rel_parts
    return parts if all(_valid_part(p) for p in parts) else None


def _checked_stat(path):
    # Refuse links in intermediate paths too (including Windows junctions).
    for part in reversed((path, *path.parents)):
        info = part.lstat()
        if stat.S_ISLNK(info.st_mode) or getattr(info, 'st_file_attributes', 0) & 1024:
            raise OSError('Linked state')
    return info


def _private_read(path, *, limit=LIMIT):
    info = _checked_stat(path)
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
        raise OSError('Not a regular private file')
    flags = os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0) | getattr(os, 'O_NONBLOCK', 0)
    with os.fdopen(os.open(path, flags), 'rb') as f:
        if not os.path.samestat(info, os.fstat(f.fileno())):
            raise OSError('State changed')
        data = f.read(limit + 1)
        if len(data) > limit:
            raise ValueError('Oversize state')
        return data


def _read_confined_bytes(root, rel_parts, *, blocker=None, max_bytes=MAX_BASE_STATE_BYTES):
    """Read a private regular file via root-to-leaf O_NOFOLLOW + dir_fd traversal with blocker and byte cap."""
    if not rel_parts or not all(_valid_part(p) for p in rel_parts):
        return None
    if type(max_bytes) is not int or max_bytes <= 0:
        return None
    if os.name != 'posix':
        path = Path(root).joinpath(*rel_parts)
        try:
            if blocker:
                try:
                    path.with_name(blocker).lstat()
                    return None
                except FileNotFoundError:
                    pass
            data = _private_read(path, limit=max_bytes)
            if blocker:
                try:
                    path.with_name(blocker).lstat()
                    return None
                except FileNotFoundError:
                    pass
            return data
        except (OSError, ValueError):
            return None

    root_parts = _root_walk_parts(root)
    if root_parts is None:
        return None
    dir_flags = (os.O_RDONLY | getattr(os, 'O_DIRECTORY', 0)
                 | getattr(os, 'O_NOFOLLOW', 0) | getattr(os, 'O_CLOEXEC', 0))
    file_flags = (os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0)
                  | getattr(os, 'O_NONBLOCK', 0) | getattr(os, 'O_CLOEXEC', 0))
    cur_fd = -1
    file_fd = -1
    try:
        cur_fd = os.open('/', dir_flags)
        if not stat.S_ISDIR(os.fstat(cur_fd).st_mode):
            return None
        for part in (*root_parts, *rel_parts[:-1]):
            next_fd = os.open(part, dir_flags, dir_fd=cur_fd)
            os.close(cur_fd)
            cur_fd = next_fd
            if not stat.S_ISDIR(os.fstat(cur_fd).st_mode):
                return None
        if not _blocker_absent(cur_fd, blocker):
            return None
        file_fd = os.open(rel_parts[-1], file_flags, dir_fd=cur_fd)
        info = os.fstat(file_fd)
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_size > max_bytes:
            return None
        owned_fd = file_fd
        file_fd = -1
        with os.fdopen(owned_fd, 'rb') as stream:
            raw = stream.read(max_bytes + 1)
        if len(raw) > max_bytes or not _blocker_absent(cur_fd, blocker):
            return None
        return raw
    except (OSError, ValueError):
        return None
    finally:
        if file_fd >= 0:
            try:
                os.close(file_fd)
            except OSError:
                pass
        if cur_fd >= 0:
            try:
                os.close(cur_fd)
            except OSError:
                pass


def _read_confined_path(path, *, blocker=None, max_bytes=MAX_BASE_STATE_BYTES):
    p = Path(path)
    if os.name != 'posix':
        return _read_confined_bytes(p.parent, (p.name,), blocker=blocker, max_bytes=max_bytes)
    parts = _root_walk_parts(p)
    if not parts:
        return None
    return _read_confined_bytes('/', parts, blocker=blocker, max_bytes=max_bytes)


def _write(path, doc, directory):
    data = json.dumps(doc, allow_nan=False, sort_keys=True).encode()
    if len(data) > LIMIT:
        raise ValueError('Oversize state')
    if directory is None:
        fd, tmp = tempfile.mkstemp(dir=path.parent)
        destination = str(path)
    else:
        # Pin both names to the checked directory even if its pathname is swapped.
        tmp = '.timeline-' + secrets.token_hex(16)
        fd = os.open(tmp, os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_NOFOLLOW, 0o600, dir_fd=directory)
        destination = path.name
    try:
        with os.fdopen(fd, 'wb') as f:
            if directory is not None:
                os.fchmod(f.fileno(), 0o600)
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
        if directory is None:
            os.replace(tmp, destination)
        else:
            os.replace(tmp, destination, src_dir_fd=directory, dst_dir_fd=directory)
    except BaseException:
        if directory is None:
            os.unlink(tmp)
        else:
            os.unlink(tmp, dir_fd=directory)
        raise


@lru_cache(maxsize=1)
def _models():
    allowed = json.loads(Path(__file__).with_name('setup_allowlist.json').read_bytes())
    return (set(allowed['public_model_families']) | set(allowed['models'])
            | {'gpt-6.2-sol', 'claude-sonnet-4-6', 'claude-opus-5-6'})


def _snapshot(raw):
    models = _models()
    start = _day(raw.get('window_start') or raw['window']['start_date'])
    end = _day(raw.get('window_end') or raw['window']['end_date'])
    if start > end:
        raise ValueError('Invalid window')
    run = dict(window_start=start, window_end=end, run_id=start + '_' + end,
               coverage='complete' if raw.get('coverage') == 'complete' else 'partial')
    for key in FLOORS:
        value = raw.get(key)
        run[key] = value if type(value) is int and _number(value) else 0
    for key in ('done_without_proof_pct', 'rework_pct', 'active_hours'):
        value = raw.get(key)
        run[key] = value if _number(value, 10000 if key == 'active_hours' else 100) else None
    run['domain_mix'] = {k: v for k, v in raw.get('domain_mix', {}).items()
                         if k in DOMAINS and type(v) is int and _number(v)}
    tools = raw.get('harnesses', {})
    if isinstance(tools, list):
        tools = dict.fromkeys(tools)
    run['harnesses'] = {k: v if _version(v) else None for k, v in tools.items() if k in TOOLS}
    values = raw.get('models', [])
    if isinstance(values, dict):
        values = list(values) + list(values.values())
    run['models'] = sorted({v for v in values if isinstance(v, str) and v in models})
    run['packages'] = {k: v for k, v in raw.get('packages', {}).items() if k in PACKAGES and _version(v)}
    return run


def _log_rows(path, *, blocker=None):
    data = _read_confined_path(path, blocker=blocker, max_bytes=MAX_BASE_STATE_BYTES)
    if data is None:
        return
    yield from _parse_rows(data.splitlines())


def _parse_rows(lines):
    for line in lines:
        try:
            row = json.loads(line)
            if not isinstance(row, dict):
                continue
            kind = row.get('kind')
            if not isinstance(kind, str) or kind not in ('base_update', 'install', 'remove', 'update'):
                continue
            raw_mod = row.get('module')
            name = 'base' if (raw_mod is None and kind == 'base_update') else raw_mod
            if not isinstance(name, str) or name not in PACKAGES:
                continue
            at = _utc_stamp(row.get('at'))
            if at is None:
                continue
            old, new = row.get('from_version'), row.get('to_version')
            if (kind == 'remove') != (new is None):
                continue
            if old != new and all(v is None or _version(v) for v in (old, new)):
                yield dict(at=at, module=name, kind=kind, from_version=old, to_version=new)
        except (AttributeError, KeyError, TypeError, ValueError, RecursionError):
            continue


def _receipt_rows(home):
    """Extract allowlisted timestamped package changes from standalone receipts (strictly scalar, zero paths)."""
    for rel in _RECEIPT_LOCATIONS:
        raw = _read_confined_bytes(home, rel, blocker=_RECEIPT_BLOCKER, max_bytes=MAX_BASE_STATE_BYTES)
        if raw is None:
            continue
        try:
            data = json.loads(raw.decode('utf-8'))
        except (UnicodeError, ValueError, RecursionError):
            continue
        if not isinstance(data, dict) or type(data.get('format')) is not int or data['format'] != 1:
            continue
        pkgs = data.get('packages')
        if isinstance(pkgs, dict):
            for name, item in sorted(pkgs.items()):
                if not isinstance(name, str) or name not in PACKAGES or not isinstance(item, dict):
                    continue
                at = _utc_stamp(item.get('installed_at'))
                new = item.get('version')
                if at is None or not _version(new):
                    continue
                prev = item.get('previous')
                old = prev.get('version') if isinstance(prev, dict) and _version(prev.get('version')) else None
                if old != new:
                    yield dict(at=at, module=name, kind='update' if old else 'install',
                               from_version=old, to_version=new)
        removed = data.get('removed')
        if isinstance(removed, dict):
            for name, item in sorted(removed.items()):
                if not isinstance(name, str) or name not in PACKAGES or not isinstance(item, dict):
                    continue
                at_raw = item.get('removed_at')
                if at_raw is None:
                    at_raw = item.get('at')
                at = _utc_stamp(at_raw)
                old = item.get('version')
                if at is not None and _version(old):
                    yield dict(at=at, module=name, kind='remove', from_version=old, to_version=None)


def _usage_epoch_rows(home):
    """Extract allowlisted module install markers from Base 0.4.7 usage epochs (confined, zero text/paths)."""
    raw = _read_confined_bytes(home, _BASE_EPOCHS_PARTS, blocker=_BASE_BLOCKER, max_bytes=MAX_BASE_STATE_BYTES)
    if raw is None:
        return
    try:
        data = json.loads(raw.decode('utf-8'))
    except (UnicodeError, ValueError, RecursionError):
        return
    if not isinstance(data, dict) or type(data.get('format')) is not int or data['format'] != 1:
        return
    epochs = data.get('epochs')
    if not isinstance(epochs, list):
        return
    for epoch in epochs:
        if not isinstance(epoch, dict):
            continue
        name = epoch.get('module')
        ver = epoch.get('version')
        at = _utc_stamp(epoch.get('installed_at'))
        if isinstance(name, str) and name in PACKAGES and _version(ver) and at is not None:
            yield dict(at=at, module=name, kind='install', from_version=None, to_version=ver)


def _change_key(row):
    return (row['at'][:10], row['module'], row['kind'], row['from_version'], row['to_version'])


def _pair_for_day(runs, pairs, day):
    """Prefer the most recent non-overlapping (before, after) pair bracketing day; fall back to consecutive pairs."""
    for before in reversed(runs):
        if before['window_end'] > day:
            continue
        for after in runs:
            if after['window_start'] > before['window_end'] and after['window_end'] >= day:
                return (before, after)
    for pair in pairs:
        if pair[0]['window_start'] <= day <= pair[1]['window_end']:
            return pair
    return None


def _legacy_r23_events(runs, rows):
    """Exact derived-event layout produced by Checkup 7.26.16 (r23) for validated upgrade migration."""
    events = []

    def add(day, title, pair):
        events.append(dict(date_utc=day, title=title, before_run_id=pair[0]['run_id'], after_run_id=pair[1]['run_id'],
                           coverage_complete=all(r['coverage'] == 'complete' for r in pair)))

    pairs = list(zip(runs, runs[1:]))
    for row in rows:
        day = row['at'][:10]
        for pair in pairs:
            if pair[0]['window_start'] <= day <= pair[1]['window_end']:
                add(day, '{} {}: {} → {}'.format(row['module'], row['kind'], row['from_version'] or '—',
                                                 row['to_version'] or '—'), pair)
                break
    for a, b in pairs:
        day = b['window_end']
        for key in ('harnesses', 'packages'):
            for name, value in sorted(b[key].items()):
                if key == 'packages' and any(row['module'] == name and row['to_version'] == value
                                             and a['window_start'] <= row['at'][:10] <= day for row in rows):
                    continue
                if name not in a[key] or (value and a[key][name] and value != a[key][name]):
                    previous = a[key].get(name)
                    detail = f': {previous} → {value}' if previous else (' ' + value if value else '')
                    add(day, 'Observed ' + name + detail, (a, b))
        for model in sorted(set(b['models']) - set(a['models'])):
            add(day, 'Observed model: ' + model, (a, b))
    events.sort(key=lambda e: e['date_utc'])
    for i, event in enumerate(events, 1):
        event['event_id'] = 'change-' + str(i)
    return events


def _events(runs, rows):
    events = []
    seen = set()

    def add(day, title, pair):
        key = (day, title, pair[0]['run_id'], pair[1]['run_id'])
        if key in seen:
            return
        seen.add(key)
        events.append(dict(date_utc=day, title=title, before_run_id=pair[0]['run_id'], after_run_id=pair[1]['run_id'],
                           coverage_complete=all(r['coverage'] == 'complete' for r in pair)))

    pairs = list(zip(runs, runs[1:]))
    for row in rows:
        day = row['at'][:10]
        pair = _pair_for_day(runs, pairs, day)
        if pair is not None:
            add(day, '{} {}: {} → {}'.format(row['module'], row['kind'], row['from_version'] or '—',
                                             row['to_version'] or '—'), pair)
    for a, b in pairs:
        day = b['window_end']
        for key in ('harnesses', 'packages'):
            for name, value in sorted(b[key].items()):
                if key == 'packages' and any(row['module'] == name and row['to_version'] == value
                                             and a['window_start'] <= row['at'][:10] <= day for row in rows):
                    continue
                if name not in a[key] or (value and a[key][name] and value != a[key][name]):
                    previous = a[key].get(name)
                    detail = f': {previous} → {value}' if previous else (' ' + value if value else '')
                    add(day, 'Observed ' + name + detail, (a, b))
        for model in sorted(set(b['models']) - set(a['models'])):
            add(day, 'Observed model: ' + model, (a, b))
    events.sort(key=lambda e: (e['date_utc'], e['before_run_id'], e['after_run_id'], e['title']))
    for i, event in enumerate(events, 1):
        event['event_id'] = 'change-' + str(i)
    return events


def record_run(home, run_summary, *, base_change_log=None, now=None):
    # A repeated report of the same window replaces the previous snapshot.
    home = Path(home)
    if not home.is_absolute() or not stat.S_ISDIR(_checked_stat(home).st_mode):
        raise ValueError('Invalid home')
    folder = home / '.8hats'
    folder.mkdir(mode=0o700, exist_ok=True)
    if not stat.S_ISDIR(_checked_stat(folder).st_mode):
        raise OSError('Invalid state directory')
    log = Path(base_change_log) if base_change_log else home.joinpath(*_BASE_CHANGELOG_PARTS)
    now = now or datetime.now(timezone.utc)
    today = (now.date() if isinstance(now, datetime) else now).isoformat()
    if os.name != 'posix':
        return _update(folder / FILE, home, run_summary, log, today, None)
    import fcntl
    fd = os.open(folder, os.O_DIRECTORY | os.O_NOFOLLOW | os.O_RDONLY)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        os.fchmod(fd, 0o700)
        if os.fstat(fd).st_mode & 0o7777 != 0o700:
            raise OSError('Cannot secure local history')
        return _update(folder / FILE, home, run_summary, log, today, fd)
    finally:
        os.close(fd)


def _strict_json_eq(a, b):
    if type(a) is not type(b):
        return False
    if isinstance(a, dict):
        return a.keys() == b.keys() and all(_strict_json_eq(a[k], b[k]) for k in a)
    if isinstance(a, list):
        return len(a) == len(b) and all(_strict_json_eq(x, y) for x, y in zip(a, b))
    return a == b


def _load(path):
    previous = json.loads(_private_read(path))
    if (not isinstance(previous, dict)
            or previous.keys() != {'version', 'runs', 'changes', 'events'}
            or not _strict_json_eq(previous.get('version'), VERSION)
            or not all(isinstance(previous.get(k), list) for k in ('runs', 'changes', 'events'))
            or not all(isinstance(item, dict) for k in ('runs', 'changes', 'events') for item in previous[k])):
        raise ValueError('Unknown history')
    try:
        runs = list(map(_snapshot, previous['runs']))
    except (AttributeError, KeyError, TypeError, ValueError) as exc:
        raise ValueError('Malformed history') from exc
    rows = list(_parse_rows(json.dumps(r).encode() for r in previous['changes']))
    if (not _strict_json_eq(runs, previous['runs'])
            or not _strict_json_eq(rows, previous['changes'])
            or len({r['run_id'] for r in runs}) != len(runs)):
        raise ValueError('Inconsistent history')
    current_events = _events(runs, rows)
    # Never trust tampered event titles, identifiers or comparison permissions, while allowing
    # validated legacy Checkup 7.26.16 (r23) histories to migrate cleanly with rebuilt events.
    if (not _strict_json_eq(previous['events'], current_events)
            and not _strict_json_eq(previous['events'], _legacy_r23_events(runs, rows))):
        raise ValueError('Inconsistent history')
    return dict(version=VERSION, runs=runs, changes=rows, events=current_events)


def refresh(pkg):
    """Rerender the original comparison after a receipt, without recording a run."""
    try:
        if pkg.get('_alt_home') or not pkg['counts']['sessions'] or pkg.get('scan_reasons'):
            return ''
        doc = _load(Path.home() / '.8hats' / FILE)
        if _bounds(doc['runs'][-1]) == _bounds(pkg['window']):
            return render_timeline_section(doc)
    except (OSError, ValueError, TypeError, KeyError, IndexError, AttributeError, RuntimeError):
        pass
    return ''


def _update(path, home, run_summary, log, today, directory):
    try:
        previous = _load(path)
    except FileNotFoundError:
        previous = dict(version=VERSION, runs=[], changes=[])
    current = _snapshot(run_summary)
    by_id = {r['run_id']: r for r in previous['runs']}
    by_id[current['run_id']] = current
    runs = sorted(by_id.values(), key=lambda r: (r['window_end'], r['window_start'], r['run_id']))[-MAX_RUNS:]
    rows = []
    seen = set()

    def admit(row):
        day = row['at'][:10]
        if day > today:
            return
        key = _change_key(row)
        if key in seen:
            return
        seen.add(key)
        rows.append(row)

    for row in previous['changes']:
        admit(row)
    blocker = _BASE_BLOCKER if log.name == _BASE_CHANGELOG_PARTS[-1] else None
    for row in _log_rows(log, blocker=blocker):
        admit(row)
    for row in _receipt_rows(home):
        admit(row)
    for row in _usage_epoch_rows(home):
        admit(row)
    rows.sort(key=lambda r: (r['at'], r['module'], r['kind'], r['from_version'] or '', r['to_version'] or ''))
    rows = rows[-MAX_CHANGES:]
    doc = dict(version=VERSION, runs=runs, changes=rows, events=_events(runs, rows))
    _write(path, doc, directory)
    return doc


def _installed(home):
    packages = {}
    raw_base = _read_confined_bytes(home, _BASE_INSTALLED_PARTS, blocker=_BASE_BLOCKER, max_bytes=MAX_BASE_STATE_BYTES)
    if raw_base is not None:
        try:
            data = json.loads(raw_base.decode('utf-8'))
            fmt_ok = isinstance(data, dict) and ('format' not in data or (type(data['format']) is int and data['format'] == 1))
            if fmt_ok:
                if _version(data.get('version')):
                    packages['base'] = data['version']
                mods = data.get('modules', [])
                if isinstance(mods, list):
                    for item in mods:
                        if not isinstance(item, dict):
                            continue
                        mod_id = item.get('id')
                        mod_ver = item.get('version')
                        if isinstance(mod_id, str) and mod_id in PACKAGES and _version(mod_ver):
                            packages[mod_id] = mod_ver
        except (UnicodeError, ValueError, TypeError, RecursionError):
            pass
    for rel in _RECEIPT_LOCATIONS:
        raw_rec = _read_confined_bytes(home, rel, blocker=_RECEIPT_BLOCKER, max_bytes=MAX_BASE_STATE_BYTES)
        if raw_rec is None:
            continue
        try:
            data = json.loads(raw_rec.decode('utf-8'))
            if (isinstance(data, dict) and type(data.get('format')) is int and data['format'] == 1
                    and isinstance(data.get('packages'), dict)):
                for key, item in data['packages'].items():
                    if isinstance(key, str) and key in PACKAGES and isinstance(item, dict) and _version(item.get('version')):
                        packages[key] = item['version']
        except (UnicodeError, ValueError, TypeError, RecursionError):
            continue
    return packages


def for_report(home, pkg, state):
    try:
        if state.get('setup_only') or state.get('alternate_home'):
            return ''
        home = Path(home) if home else Path.home()
        slices = pkg.get('domain_slices', {})
        counts = slices.get('all', {})
        proof, rework = counts.get('no_proof', {}), counts.get('sent_back', {})
        setup = pkg.get('setup', {}).get('values', {})
        aliases = {'claude': 'claude-code', 'gemini': 'gemini-cli', 'kimi': 'kimi-code'}
        tools = {aliases.get(k, k): None for k in pkg.get('providers', {})}
        models = list(setup.get('models') or [])
        for marks in state.get('quality_marks_v1', []):
            models.extend(mark[2] for mark in marks if len(mark) == 4)
        if setup.get('agent'):
            agent = setup['agent']
            tools[aliases.get(agent, agent)] = setup.get('harness_version')
        measures = pkg['measures']
        minutes = measures.get('M8_cost_per_accepted', {}).get('agent_active_minutes_total')
        local = pkg.get('_page_readings') or pkg
        activity = local.get('agent_activity_v2') or {}
        complete = (not any(activity.get(k) == 'partial' for k in ('activity_coverage', 'jobs_coverage'))
                    and not (local.get('rework_messages') or {}).get('unlinked')
                    and measures.get('coverage', {}).get('complete') is True and pkg.get('quality') == 'ok'
                    and not pkg.get('incomplete_coverage') and not pkg.get('history_limited')
                    and 'label_starts' not in state)
        summary = dict(window=pkg['window'], coverage='complete' if complete else 'partial',
                       eligible_tasks=rework.get('d'), done_claims=proof.get('d'),
                       rework_pct=rework.get('pct'), done_without_proof_pct=proof.get('pct'),
                       active_days=pkg['counts'].get('active_days'), active_hours=minutes / 60 if _number(minutes) else None,
                       domain_mix={k: slices.get(k, {}).get('tasks') for k in DOMAINS},
                       harnesses=tools, models=models, packages=_installed(home))
        return LocalSection(render_timeline_section(record_run(home, summary)))
    except Exception:
        # History is optional. Never include local error details in a report.
        return ''


def lint_copy(text):
    plain = ' '.join(unescape(re.sub('<[^>]*>', ' ', text)).split())
    return re.findall(r'\b(?:caused|thanks to|prov(?:ed|es|ing) that|because of|resulted in|due to|led to|made your|'
                      r'(?:improved|reduced|cut)\b[^!?]{0,70}?\d+(?:\.\d+)?x?)\b', plain, re.I)


def assert_safe(markup):
    if lint_copy(markup) or re.search(r'https?://|<script|<link|\bfetch\s*\(|XMLHttpRequest', markup, re.I):
        raise ValueError('Unsafe timeline copy')


def _bounds(run):
    return (_day(run.get('window_start') or run['start_date']),
            _day(run.get('window_end') or run['end_date']))


def _refs(event):
    return [key for key in (event.get('before_run_id'), event.get('after_run_id'),
                            event.get('before_window', {}).get('run_id'), event.get('after_window', {}).get('run_id'),
                            *event.get('compared_runs', []), *event.get('run_ids', [])) if key]


def _coverage(runs, events, before, after, event):
    lo = min(_bounds(before)[0], _bounds(after)[0])
    hi = max(_bounds(before)[1], _bounds(after)[1])
    ids = {r['run_id'] for r in runs}
    refs = set()
    reasons = [side + ' lacks confirmed coverage'
               for side, window in (('Before', before), ('After', after))
               if window not in runs and window.get('coverage') != 'complete']
    for other in events:
        intersects = ('before_window' in other and 'after_window' in other
                      and _bounds(other['before_window'])[0] <= hi and _bounds(other['after_window'])[1] >= lo)
        if (other is event or intersects or lo <= other['date_utc'] <= hi
                or set(_refs(other)) & {before.get('run_id'), after.get('run_id')}):
            refs.update(_refs(other))
            if other.get('coverage_complete') is not True:
                reasons.append(other['event_id'] + ' lacks confirmed coverage')
    if refs - ids:
        reasons.append('missing referenced run')
    for index, run in enumerate(runs, 1):
        start, end = _bounds(run)
        if (run['run_id'] in refs or start <= hi and end >= lo) and run.get('coverage') != 'complete':
            issue = 'partial' if run.get('coverage') == 'partial' else 'unconfirmed'
            reasons.append(f'Run {index} is {issue}')
    return reasons


def _deficits(before, after):
    for side, run in [('Before', before), ('After', after)]:
        for key, minimum in FLOORS.items():
            n = run.get(key)
            if type(n) is not int or n < minimum:
                count = str(n) if type(n) is int else 'unknown'
                yield f"{side} {key.replace('_', ' ')}: {count} (need {minimum})"


def _shifts(a, b):
    left, right = (r.get('domain_mix', {}) for r in (a, b))
    x, y = sum(left.values()), sum(right.values())
    if x and y:
        for k in DOMAINS:
            u, v = left.get(k, 0), right.get(k, 0)
            if abs(u*y - v*x) * 5 >= x*y:
                yield f'{k} {100*u/x:.1f}% → {100*v/y:.1f}%'
    u, v = (r.get('active_hours', r.get('active_agent_hours')) for r in (a, b))
    if _number(u) and _number(v) and u != v:
        start, end = Decimal(str(u)), Decimal(str(v))
        if abs(end - start) * 2 >= start:
            yield f'active hours {u:.1f} → {v:.1f}'


def _rate(run, key, denominator):
    value = run.get(key + '_pct')
    if value is None and _number(run.get(key + '_n')) and run.get(denominator):
        value = 100 * run[key + '_n'] / run[denominator]
    return value if _number(value, 100) else None


def _dates(run):
    months = 'Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec'.split()
    start, end = map(date.fromisoformat, _bounds(run))
    first = f'{months[start.month-1]} {start.day}'
    if start.year != end.year:
        first += f', {start.year}'
    last = str(end.day) if (start.year, start.month) == (end.year, end.month) else f'{months[end.month-1]} {end.day}'
    return f'{first}–{last}, {end.year}'


def _comparison(doc, a, b, event=None):
    events = doc['events']
    lo = min(_bounds(a)[0], _bounds(b)[0])
    hi = max(_bounds(a)[1], _bounds(b)[1])
    title = 'Run to run' if event is None else event['title']
    if event:
        title += ' · ' + event['date_utc']
    lines = ['<article style="border-top:1px solid var(--line);padding:1em 0">',
             '<h3>' + escape(title) + '</h3>',
             '<p>' + ' vs '.join(_dates(run) for run in (a, b)) + '</p>']

    def note(text, kind=''):
        style = 'margin-top:.65em'
        if kind:
            style += ';padding-left:.7em;border-left:3px solid var(--amber)'
        lines.append(f'<p class="nt" style="{style}" data-warning="{kind}">' + escape(text) + '</p>')

    reasons = _coverage(doc['runs'], events, a, b, event)
    deficits = list(_deficits(a, b))
    if reasons:
        label = 'Partial history — run-to-run headline deltas withheld' if event is None else 'Incomplete history'
        note(label + '. ' + '. '.join(reasons) + '.', 'coverage')
    if deficits:
        lines.append('<details style="margin-top:.6em"><summary style="cursor:pointer">Small sample — '
                     'see what is missing</summary><ul>')
        lines.extend('<li class="nt">' + escape(item) + '</li>' for item in deficits)
        lines.append('</ul></details>')
    others = [e for e in events if e is not event and lo <= e['date_utc'] <= hi]
    overlap = len(others) > (0 if event else 1)
    if overlap:
        same = event and any(e['date_utc'] == event['date_utc'] for e in others)
        note(('Multiple changes on the same day. ' if same else '') + 'Overlapping changes: ' +
             ', '.join(e['event_id'] + ' (' + e['date_utc'] + ')' for e in others),
             'confounded' if same else 'confounded_overlap')
    shifts = list(_shifts(a, b))
    if shifts:
        note('Workload mix shifted: ' + ', '.join(shifts) + '. Different work can move these rates.', 'workload')
    if _bounds(a)[1] >= _bounds(b)[0] and _bounds(b)[1] >= _bounds(a)[0]:
        note('These windows share days. Some activity may appear in both.')
    if event and event.get('effort_known') is not True:
        lines.append('<span class="nt" style="display:inline-block;margin-top:.6em;padding:.2em .7em;'
                     'border:1px dashed var(--mute);border-radius:1em">Reasoning effort: not recorded</span>')
    if not reasons and not deficits:
        metrics = []
        for key, label, denominator in [('done_without_proof', 'Done without proof', 'done_claims'),
                                        ('rework', 'Rework', 'eligible_tasks')]:
            x, y = (_rate(run, key, denominator) for run in (a, b))
            if x is not None and y is not None:
                metrics.append(f'{label}: {x:.1f}% → {y:.1f}% ({y-x:+.1f} pp)')
        if len(metrics) == 2:
            for line in metrics:
                lines.append('<p style="font-weight:700;margin-top:.65em">' + escape(line) + '</p>')
            if not overlap and not shifts and _bounds(a)[1] < _bounds(b)[0]:
                note('Guardrails passed')
        else:
            note('Missing measurements — differences withheld.')
    return ''.join(lines) + '</article>'


def _hero_pair(runs):
    latest = runs[-1]
    latest_start = _bounds(latest)[0]
    for prior in reversed(runs[:-1]):
        if _bounds(prior)[1] < latest_start:
            return prior, latest
    return runs[-2], latest


def render_timeline_section(doc, *, preview=False):
    runs = doc['runs']
    if len(runs) < 2 and not preview:
        return ''
    sections = ['<section id="env-timeline" class="sec w" style="overflow-wrap:anywhere;color:var(--text)">',
                '<h2>Your environment timeline</h2>',
                '<p>Local only. Timing alone does not prove cause. No significance test was run.</p>']
    if len(runs) < 2:
        sections.append('<p>Run Checkup again to compare two windows.</p>')
    else:
        by_id = {r['run_id']: r for r in runs}
        hero_before, hero_after = _hero_pair(runs)
        sections.append(_comparison(doc, hero_before, hero_after))
        for event in reversed(doc['events']):
            a = event.get('before_window') or by_id.get(event.get('before_run_id'))
            b = event.get('after_window') or by_id.get(event.get('after_run_id'))
            if a and b:
                sections.append(_comparison(doc, a, b, event))
            else:
                sections.append('<p>Incomplete history — missing comparison window.</p>')
    sections.append('<p class="nt">Snapshot dates mark the end of each window. Base records use UTC. '
                    'Missing log entries do not establish that the setup stayed unchanged.</p></section>')
    markup = ''.join(sections)
    assert_safe(markup)
    return markup
