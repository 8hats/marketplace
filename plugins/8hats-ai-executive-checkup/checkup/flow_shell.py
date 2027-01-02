"""Shell quoting, command formatting, and per-assistant history summary helpers extracted from flow.py."""
from pathlib import Path, PurePath
import datetime as dt
import os
import re
import shlex


def shell_for(run_option, work=None, env=None, platform=None):
    """Quote for the command shell, independently of the history provider."""
    env = os.environ if env is None else env
    platform = os.name if platform is None else platform
    override = (run_option(work, 'shell') if work is not None else None) or env.get('DIAGNOSTIC_SHELL', '').lower()
    if override in ('bash', 'powershell'):
        return override
    if platform == 'nt' and not (env.get('MSYSTEM') or env.get('SHELL') or env.get('CLAUDECODE') == '1'):
        return 'powershell'
    return 'bash'


def recorded_agent(AGENTS, PREVIEW_FILE, _try_json, answered, work, out, flag=None):
    """The agent of this run: the --agent given now, else the one the run recorded (its batches, its preview, the person's
    answer); None when nothing is recorded yet and only the environment can tell."""
    if flag:
        return flag
    agent = (_try_json(Path(work) / 'state.json') or {}).get('agent')     # the batches: final for this run
    if agent:
        return agent
    if answered(out, 'agent') in AGENTS:                                   # the person's answer, newer than any preview
        return answered(out, 'agent')
    return (_try_json(Path(work) / PREVIEW_FILE) or {}).get('agent')


def command_text(p):
    """Render path arguments consistently for both Git Bash and PowerShell."""
    return p.as_posix() if isinstance(p, PurePath) else str(p)


def executable_word(_q, exe, shell):
    word = _q(exe, shell)
    return ('& ' + word) if shell == 'powershell' and word.startswith("'") else word


def _q(SHELL, command_text, shell_for, p, shell=None):
    """One word of a command line, exactly as that shell must see it: paths with forward slashes (Windows takes them, and
    Git Bash would eat backslashes), quoted only when needed — POSIX quoting for bash, literal single quotes for PowerShell."""
    s = command_text(p)
    if s and re.fullmatch(r'[A-Za-z0-9_./:@%+=,-]+', s):
        return s
    if (shell or SHELL or shell_for()) == 'powershell':
        return "'" + s.replace("'", "''") + "'"
    return shlex.quote(s)


def _cmd(work, out, *args):
    """A command line to print: this package, both run folders, quoted for the run's shell (steps.cmd). Every command but next
    refuses to run without both folders, so every printed one carries them."""
    import steps
    return steps.cmd(Path(work).resolve(), Path(out).resolve(), *args)


def _unread_until_text(value):
    """Local state only: None, 'unknown', or the UTC instant up to which a skipped file could hold activity."""
    if value is None or value == 'unknown':
        return value
    return dt.datetime.fromtimestamp(value, dt.timezone.utc).isoformat()


def assistant_history(AGENTS, sessions, limit=None, errors=()):
    split = {}
    for provider in AGENTS:
        selected = [s for s in sessions if s['provider'] == provider]
        split[provider] = {
            'sessions': len(selected),
            'person_messages': sum(e[1] == 'person' for s in selected for e in s['events']),
            'status': ('not_selected' if limit and limit != provider else
                       'partial' if selected and provider in errors else
                       'unreadable' if provider in errors else 'read' if selected else 'empty'),
        }
    # Paseo agents of a provider this package has no reader for (paseo_timeline «other»): shown, never dropped.
    others = [s for s in sessions if s['provider'] not in AGENTS]
    if others or 'other' in errors:
        split['other'] = {'sessions': len(others), 'person_messages': sum(e[1] == 'person' for s in others for e in s['events']),
                          'status': 'partial' if others and 'other' in errors else 'unreadable' if not others else 'read'}
    return split
