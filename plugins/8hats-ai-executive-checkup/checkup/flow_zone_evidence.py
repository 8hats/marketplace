"""Timezone evidence helpers extracted from flow.py (Paseo client zone, desktop session, git commit zone)."""
from pathlib import Path, PurePath
import json
import os
import re
import subprocess
import sys


def paseo_client_zone(PASEO_DOMINANT_SHARE, PASEO_MAX_BYTES, PASEO_MAX_FILES, PASEO_MIN_SCHEDULES, UTC_LABELS, _zones, sources, home):
    """The zone the person's Paseo app gives its schedules, read only from `<home>/.paseo/schedules/*.json`
    (`cadence.timezone`), as (zone, certainty), or None. Paseo runs agents on a server but the app on the person's own
    device sets the schedules' zone, so it is the person's zone even when the server's clock is UTC. Symbolic links are
    not followed; a UTC majority, too few schedules or no clear majority give None."""
    if sources.CURRENT.get() is not None and Path(home) / '.paseo' not in sources.selected('paseo'):
        return None
    folder = Path(home) / '.paseo' / 'schedules'
    try:
        if folder.is_symlink() or Path(home, '.paseo').is_symlink() or not folder.is_dir():
            return None
        files = [] if sources.excluded(folder) else [
            f for f in sorted(folder.glob('*.json')) if not sources.excluded(f)][:PASEO_MAX_FILES]
    except OSError:
        return None
    counts = {}
    for f in files:
        try:
            if f.is_symlink() or not f.is_file() or f.stat().st_size > PASEO_MAX_BYTES:
                continue
            doc = json.loads(f.read_text(encoding='utf-8'))
        except (OSError, ValueError, UnicodeDecodeError):
            continue
        cadence = doc.get('cadence') if isinstance(doc, dict) else None
        zone = cadence.get('timezone') if isinstance(cadence, dict) else None
        if isinstance(zone, str) and zone.strip():
            counts[zone.strip()] = counts.get(zone.strip(), 0) + 1
    total = sum(counts.values())
    if total < PASEO_MIN_SCHEDULES:
        return None
    zone, n = max(counts.items(), key=lambda kv: (kv[1], kv[0]))
    if n / total < PASEO_DOMINANT_SHARE or zone in UTC_LABELS or zone not in _zones():
        return None
    return zone, 'high' if n / total >= 0.95 and n >= 5 else 'medium'


def desktop_session(env=None):
    """True when the run is clearly on the person's own computer: macOS or Windows, or a Linux graphical session, and
    not over SSH."""
    env = os.environ if env is None else env
    if any(env.get(k) for k in ('SSH_CONNECTION', 'SSH_CLIENT', 'SSH_TTY')):
        return False
    if sys.platform in ('darwin', 'win32'):
        return True
    return bool(env.get('DISPLAY') or env.get('WAYLAND_DISPLAY'))


def _recorded_workdirs(d, home, limit=40):
    """Folders the person's assistant sessions recorded as their working folder (Claude Code `cwd`, Codex
    `session_meta.payload.cwd`), newest sessions first; never this process's own folder."""
    files = []
    for provider in ('claude', 'codex'):      # only the history folders the person confirmed (history_sources.selected)
        try:
            files += [f for f in map(Path, d.log_files(home, provider))
                      if f.parent.name != 'subagents' and f.is_file() and not f.is_symlink()]
        except OSError:
            pass
    try:
        files.sort(key=lambda f: f.stat().st_mtime, reverse=True)
    except OSError:
        return []
    seen = []
    for f in files[:limit]:
        try:
            with open(f, encoding='utf-8', errors='replace') as fh:
                for _, line in zip(range(30), fh):
                    try:
                        row = json.loads(line)
                    except ValueError:
                        continue
                    cwd = row.get('cwd') or ((row.get('payload') or {}).get('cwd') if isinstance(row.get('payload'), dict) else None)
                    if isinstance(cwd, str) and cwd:
                        if cwd not in seen:
                            seen.append(cwd)
                        break
        except OSError:
            continue
    return seen


def _repo_root(folder, depth=8):
    """The nearest Git checkout at or above a recorded folder (a .git folder or a worktree's .git file), without
    following symbolic links."""
    p = Path(folder)
    for _ in range(depth):
        try:
            if p.is_symlink():
                return None
            if (p / '.git').exists() and not (p / '.git').is_symlink():
                return p
        except OSError:
            return None
        if p.parent == p:
            return None
        p = p.parent
    return None


def git_commit_zone(GIT_DAYS, GIT_MAX_REPOS, GIT_MIN_COMMITS, PASEO_DOMINANT_SHARE, _recorded_workdirs, _repo_root, home):
    """The UTC offset the person's own commits carry, as (offset spec, certainty), or None. Repositories come from the
    sessions' recorded working folders; commits are those whose author email is the repository's configured
    `user.email` from the last GIT_DAYS days. Commits at +0000 are left out (a UTC server writes them); the rest must
    number GIT_MIN_COMMITS and share one offset by PASEO_DOMINANT_SHARE. Nothing is stored but the result."""
    import shutil
    if not shutil.which('git'):
        return None
    repos = []
    for folder in _recorded_workdirs(home):
        root = _repo_root(folder)
        if root and root not in repos:
            repos.append(root)
        if len(repos) >= GIT_MAX_REPOS:
            break
    counts = {}
    for repo in repos:
        try:
            email = subprocess.run(['git', '-C', str(repo), 'config', 'user.email'], capture_output=True, text=True,
                                   timeout=5).stdout.strip()
            if not email:
                continue
            out = subprocess.run(['git', '-C', str(repo), 'log', '--all', '-n', '500', f'--since={GIT_DAYS}.days',
                                  '--author', f'<{email}>', '--format=%ad', '--date=format:%z'],
                                 capture_output=True, text=True, timeout=10).stdout
        except (OSError, subprocess.SubprocessError):
            continue
        for line in out.split():
            if re.fullmatch(r'[+-]\d{4}', line) and line not in ('+0000', '-0000'):
                counts[line] = counts.get(line, 0) + 1
    total = sum(counts.values())
    if total < GIT_MIN_COMMITS:
        return None
    offset, n = max(counts.items(), key=lambda kv: (kv[1], kv[0]))
    if n / total < PASEO_DOMINANT_SHARE:
        return None
    return f'{offset[:3]}:{offset[3:]}', 'medium' if n >= 20 else 'low'


def person_zone(UTC_LABELS, desktop_session, git_commit_zone, paseo_client_zone, resolve_tz, spec, home, env=None):
    """The person's time zone. Returns (zone spec for resolve_tz, or None for this computer's zone;
    source; certainty), in this order:
    0 `--tz`, a hidden override for tests and support;
    1 the device: this computer when the run is clearly on the person's own computer; else the zone the person's
      Paseo app records on its schedules; else this computer's zone when it is not UTC;
    2 determined from evidence: the offset of the person's own recent commits;
    3 unknown: the scan uses this computer's zone, night readings stay empty and `next` asks the person once."""
    if spec:
        return spec, 'flag', 'explicit'
    host_utc = resolve_tz(None)[1] in UTC_LABELS
    if desktop_session(env):
        return None, 'host', 'medium' if host_utc else 'high'
    found = paseo_client_zone(home) if home is not None else None
    if found:
        return found[0], 'paseo_client', found[1]
    if not host_utc:
        return None, 'host', 'medium'
    found = git_commit_zone(home) if home is not None else None
    if found:
        return found[0], 'git_commits', found[1]
    return None, 'unknown', 'none'
