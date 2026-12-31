"""Local folder selection. Discovery uses directory entries and stat only."""
import hashlib
import json
import os
from contextvars import ContextVar
from itertools import islice
from pathlib import Path
import registry_loader

LAUNCH = True  # enabled only in the public 8Hats archive
FILE = 'history-sources.json'
CURRENT = ContextVar('history_sources', default=None)  # None preserves historical reader APIs
NAMES = registry_loader.history_names(default={
    'claude': 'Claude Code', 'codex': 'Codex', 'paseo': 'Paseo',
    'gemini': 'Gemini CLI', 'antigravity': 'Antigravity', 'kimi': 'Kimi Code', 'unknown': 'Unknown',
})
NAMES['opencode'] = 'OpenCode'
TREES = registry_loader.neighbor_trees(default={
    'claude': ('projects',), 'codex': ('sessions', 'archived_sessions'), 'paseo': ('paseo.db',),
})
ENV = registry_loader.neighbor_env_vars(default={
    'claude': 'CLAUDE_CONFIG_DIR', 'codex': 'CODEX_HOME', 'paseo': 'PASEO_HOME',
})
MAX_ENTRIES, MAX_PROFILES = 256, 48


def digest(doc):
    return hashlib.sha256(json.dumps(doc, sort_keys=True).encode()).hexdigest()


def _path(raw):
    # Avoid expanding another user's ~name or running shell/variable substitution.
    path = Path(raw)
    if path.parts and path.parts[0] == '~':
        path = Path.home().joinpath(*path.parts[1:])
    if not path.is_absolute() or (os.name == 'nt' and path.drive.startswith('\\\\')):
        raise ValueError
    return path.resolve(strict=True)


def _accessible(path, file=False):
    if file:
        return path.is_file() and os.access(path, os.R_OK)
    with os.scandir(path):
        if not os.access(path, os.R_OK | os.X_OK):
            raise PermissionError
    return True


def _looks_like_history(tree):
    """A bare 'projects' or 'sessions' folder can also be an unrelated workspace."""
    remaining = 128

    def probe(folder, depth):
        nonlocal remaining
        with os.scandir(folder) as entries:
            for entry in entries:
                if not remaining:
                    break
                remaining -= 1
                try:
                    if entry.name.endswith('.jsonl') and entry.is_file(follow_symlinks=False):
                        return True
                    if depth and entry.is_dir(follow_symlinks=False) and not link(entry.path):
                        if probe(entry.path, depth - 1):
                            return True
                except OSError:
                    continue  # a denied child should not hide readable siblings
        return False

    return probe(tree, 4)


def _add(doc, provider, folder, *, kind=None, store=None, explicit=False):
    """Pin each history tree separately, so a new archive or retargeted link cannot widen scope."""
    added = False
    for name in (TREES[provider] if kind is None else (kind,)):
        candidate = folder / name
        try:
            path = candidate.resolve(strict=True)
            if provider == 'opencode' and name == 'opencode.db':
                if path != candidate or not _accessible(path, file=True):
                    raise PermissionError
            elif provider == 'paseo':
                if path != folder / name or not _accessible(path, file=True):
                    raise PermissionError
                path = folder
            else:
                if path == path.parent or path == Path.home():
                    raise PermissionError
                _accessible(path)
                if explicit and not _looks_like_history(path):
                    continue
            st = path.stat()
            identity = [st.st_dev, st.st_ino]
            status = 'available'
        except FileNotFoundError:
            continue
        except (OSError, RuntimeError, ValueError):
            path, identity, status = candidate, None, 'unavailable'
        added = True
        row = dict(provider=provider, root=str(folder), path=str(path), kind=name, identity=identity, status=status)
        if store:
            row['store'] = store
        for index, previous in enumerate(doc['rows']):
            if previous['provider'] == provider and Path(previous['path']) == path:
                if status == 'available':
                    doc['rows'][index] = row
                break
        else:
            doc['rows'].append(row)
    return added


def _issue(doc, path, provider='unknown', reason='unavailable'):
    row = dict(provider=provider, root=str(path), path=str(path), status=reason)
    if row not in doc['rows']:
        doc['rows'].append(row)


def discover(home, env=None):
    """Probe known stores first, then one bounded level of neighbors. Never recurse through home."""
    from setup_profile import delivery_roots
    import kimi_history
    env = os.environ if env is None else env
    home = Path(home).resolve()
    doc = {'rows': [], 'limited': False}
    parents = {home, home / '.config'}
    for provider in TREES:
        parents.add(home / ('.' + provider + '-profiles'))
    for provider, variable in ENV.items():
        for raw in (home / ('.' + provider), env.get(variable)):
            if not raw:
                continue
            try:
                folder = _path(raw)
            except FileNotFoundError:
                if raw == env.get(variable) and Path(raw) != home / ('.' + provider):
                    _issue(doc, raw, provider, 'missing')
                continue
            except (OSError, RuntimeError, ValueError):
                _issue(doc, raw, provider)
                continue
            if not _add(doc, provider, folder) and raw == env.get(variable) and folder != home / ('.' + provider):
                _issue(doc, folder, provider, 'unrecognized history format')
            parents.add(folder.parent)
            parents.add(folder / 'profiles')
    # Keep the existing readers' exact locations. No neighbor search for these clients.
    roots = delivery_roots(home, env)
    for provider, name in (('gemini', 'tmp'), ('antigravity', 'brain')):
        _add(doc, provider, roots[provider], kind=name)
    from readers import opencode
    for root in opencode._candidate_roots(home, env):
        # _candidate_roots resolves the configured base and rejects links below it.
        _add(doc, 'opencode', root, kind='opencode.db')
        if not link(root / 'storage') and not link(root / 'storage/session'):
            _add(doc, 'opencode', root, kind='storage/session')
    for store, root in kimi_history.roots(home, env):
        for name in (('sessions',) if store == kimi_history.CODE else ('sessions', 'imported_sessions')):
            _add(doc, 'kimi', root, kind=name, store=store)
    remaining = MAX_PROFILES
    for parent in sorted(parents):
        if parent == parent.parent:
            continue
        try:
            with os.scandir(parent) as entries:
                for entry in islice(entries, MAX_ENTRIES):
                    stem = entry.name.lower().lstrip('.')
                    clients = [key for key in TREES if key in stem]
                    if not clients and not parent.name.lower().endswith('profiles'):
                        continue
                    if remaining == 0:
                        doc['limited'] = True
                        return doc
                    remaining -= 1
                    try:
                        folder = Path(entry.path).resolve(strict=True)
                        if not folder.is_dir():
                            continue
                    except (OSError, RuntimeError):
                        _issue(doc, entry.path)
                        continue
                    for provider in clients or TREES:
                        _add(doc, provider, folder)
                if next(entries, None) is not None:
                    doc['limited'] = True
        except FileNotFoundError:
            pass
        except OSError:
            doc['limited'] = True
    return doc


def edit(doc, action, paths):
    """An explicit path can name the profile itself or just one native history tree."""
    if not paths:
        raise SystemExit('Supply one --path per folder from the same chat. Then run next.')
    for raw in paths:
        try:
            folder = _path(raw)
            if not folder.is_dir():
                raise ValueError
        except (OSError, RuntimeError, ValueError):
            if action == 'exclude':
                doc['rows'] = [r for r in doc['rows'] if raw not in (r['path'], r['root'])]
            else:
                _issue(doc, raw, reason='missing or unreadable')
            continue
        if action == 'exclude':
            before = len(doc['rows'])
            doc['rows'] = [r for r in doc['rows'] if folder != Path(r['root'])
                           and folder not in (Path(r['path']), *Path(r['path']).parents)]
            # A folder inside a chosen history folder stays closed too: the readers skip it on their way down.
            inside = any(r['status'] == 'available'
                         and Path(r['path']) in folder.parents for r in doc['rows'])
            if inside:
                if str(folder) not in doc.setdefault('excluded', []):
                    doc['excluded'].append(str(folder))
            elif len(doc['rows']) == before:
                _issue(doc, folder, reason='no matching folder to exclude')
            continue
        doc['rows'] = [r for r in doc['rows'] if r['status'] == 'available' or r['path'] not in (raw, str(folder))]
        found = _add(doc, 'opencode', folder, kind='opencode.db')
        if not link(folder / 'storage') and not link(folder / 'storage/session'):
            found |= _add(doc, 'opencode', folder, kind='storage/session')
        for provider, names in TREES.items():
            if provider != 'paseo' and folder.name in names:
                found |= _add(doc, provider, folder.parent, kind=folder.name, explicit=True)
            else:
                found |= _add(doc, provider, folder, explicit=True)
        if not found:
            _issue(doc, folder, reason='unrecognized history format')
        elif 'excluded' in doc:      # added again: open it again
            doc['excluded'] = [p for p in doc['excluded'] if folder not in (Path(p), *Path(p).parents)]


def question(doc):
    lines = ['I checked common history locations on this computer.']
    for available in (True, False):
        rows = [r for r in doc['rows'] if (r['status'] == 'available') == available]
        if not rows and available:
            lines.append('No readable history folders found.')
        if rows and not available:
            lines.append('Skipped locations')
        for r in rows:
            # Escape controls, including newlines, in untrusted local filenames.
            path = ''.join(c if c.isprintable() else ascii(c)[1:-1] for c in r['path'])
            lines.append(f"• {NAMES[r['provider']]} — {path} ({r['status']})")
    if doc.get('excluded'):
        lines.append('Not read, as you asked')
        lines += ['• ' + ''.join(c if c.isprintable() else ascii(c)[1:-1] for c in p) for p in doc['excluded']]
    if doc['limited']:
        lines.append('I could only check some nearby folders.')
    available = {r['provider'] for r in doc['rows'] if r['status'] == 'available'}
    lines += ['To add or exclude folders, send their paths here, one per line.',
              'I also check locally which 8Hats packages are installed here and whether your first training round is done, '
              'only to pick the right next step. Nothing from this is uploaded.',
              'Results stay here unless you approve an upload. You can stop at any time.']
    if not available:
        lines.append('May I finish the local check to suggest your next step?')
    elif available == {'paseo'}:
        lines.append('May I use Paseo session structure and timing only, without message text, to measure your activity?')
    else:
        lines.append('May I read short excerpts from the listed histories to measure your AI work?')

    return '\n'.join(lines)


def selected(provider, errors=None):
    """Resolve only pinned locations. A disappearing folder is partial coverage."""
    paths = []
    for row in CURRENT.get()['rows']:
        if row['provider'] != provider or row['status'] in ('missing', 'unrecognized history format'):
            continue
        path = Path(row['path'])
        try:
            if row['status'] != 'available' or path.resolve(strict=True) != path:
                raise OSError
            st = path.stat()
            if [st.st_dev, st.st_ino] != row['identity']:
                raise OSError
            if provider == 'paseo':
                db = path / 'paseo.db'
                if db.is_symlink() or not _accessible(db, file=True):
                    raise OSError
            paths.append(path)
        except (OSError, RuntimeError, ValueError):
            # A denied store is still a read failure when no other store is available.
            if errors is not None:
                errors.append(provider)
    return paths


def excluded(path):
    """The person left this folder, or one above it, out, although a folder higher up is read."""
    doc = CURRENT.get()
    closed = doc.get('excluded') if doc is not None else None
    if not closed:
        return False
    names = {os.path.normpath(path), os.path.realpath(path)}
    return any(name == folder or name.startswith(folder.rstrip(os.sep) + os.sep) for name in names for folder in closed)


def may_read(path, provider):
    """Whether the confirmed list lets us read this file or folder of a history tree."""
    if CURRENT.get() is None:
        return True
    real = Path(os.path.realpath(path))
    return not excluded(path) and any(root == real or root in real.parents for root in selected(provider))


def readable(files, provider):
    """The listed files whose real place lies in a folder the person confirmed and in none they left out."""
    if CURRENT.get() is None:
        return files
    roots = set(selected(provider))
    return [f for f in files if not excluded(f) and roots.intersection((real := Path(os.path.realpath(f)), *real.parents))]


def link(path):
    return os.path.islink(path) or (hasattr(os.path, 'isjunction') and os.path.isjunction(path))
