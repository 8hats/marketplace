"""What the Cabinet says about this computer's own key (GET /api/agent/device/me), the approved words for it, and the
non-sensitive description of this computer sent at sign-in.

The check only reads: it never writes or prints the key. flow.py passes in its own request and proof functions."""
import os
import platform
import sys

NAME_LIMIT = 80


def next_steps(base):
    """The four lines that are also true right after a new connection."""
    return ('One entry in your 8Hats Cabinet stands for this computer, whether you use Claude Code, Codex or both on it.\n'
            'A Checkup reads the Claude Code and Codex history it finds here. If you use only one of them, it covers that one.\n'
            f'To use a package, open {base}/dashboard/packages\n'
            'In Codex: choose a package that says it installs for Codex, then paste its prompt into a new Codex session.')


def connected_block(base, name):
    return f'ALREADY CONNECTED\nThis computer is in your 8Hats Cabinet as "{name}".\n{next_steps(base)}'


def partial_line(info):
    return f'CONNECTED as "{info["name"]}", but not yet allowed: {", ".join(info["missing"])}.'


def _one_line(value):
    """A server's computer name as one printable line: no control, bidi or line characters that could fake output, and
    nothing the console cannot encode."""
    text = ' '.join(''.join(ch if ch.isprintable() else ' ' for ch in value).split())[:NAME_LIMIT].strip()
    encoding = getattr(sys.stdout, 'encoding', None) or 'utf-8'
    return text.encode(encoding, 'replace').decode(encoding, 'replace')


def check_device(base, token, proof_fn, call_fn, required_scopes):
    """(state, info). state: complete, missing_scopes, refused, busy, unsupported (an older Cabinet or an answer that
    cannot be read) or skip (no usable bound key, so nothing was asked)."""
    if not token:
        return 'skip', None
    url = base + '/api/agent/device/me'
    proof = proof_fn('GET', url, b'')
    if proof is None:
        return 'skip', None
    status, r = call_fn('GET', url, secret=token, headers=proof)
    if status in (401, 403, 409):
        return 'refused', {'status': status, 'body': r}
    if status is None or status == 429 or status >= 500:
        return 'busy', {'status': status, 'body': r}
    name, scopes = r.get('name'), r.get('scopes')
    if status != 200 or not isinstance(name, str) or not isinstance(scopes, list) \
            or not all(isinstance(s, str) for s in scopes):
        return 'unsupported', None
    name = _one_line(name)
    if not name:
        return 'unsupported', None
    missing = [s for s in required_scopes if s not in scopes]
    if missing:
        return 'missing_scopes', {'name': name, 'scopes': scopes, 'missing': missing}
    return 'complete', {'name': name, 'scopes': scopes}


def before_link(base, token, proof_fn, call_fn, required_scopes, upload_cmd):
    """Before a code is asked for: the exit code when there is nothing to start, or None to go on and ask for one."""
    state, info = check_device(base, token, proof_fn, call_fn, required_scopes)
    if state == 'complete':
        print(connected_block(base, info['name']) + '\nNo code was needed and nothing was changed.')
        print(f'Run {upload_cmd}')
        return 0
    if state == 'busy':
        why = f'answered {info["status"]}' if info['status'] else 'could not be reached'
        print(f'8Hats is busy or unreachable (it {why}); no code was started and nothing was changed. Run link again in a '
              'minute.')
        return 1
    if state == 'missing_scopes':
        print(partial_line(info) + ' Asking for it now.')
    return None


def needs_allow(checked):
    """Before an upload: True (and the line saying so) when the person has to click Allow before anything can be sent."""
    state, info = checked
    if state != 'missing_scopes' or 'diagnostics:write' not in info['missing']:
        return False
    print(partial_line(info) + ' Asking for it now.')
    return True


def after_upload(checked, base, link_cmd, last_link):
    """After the report arrived. link_cmd is a function; last_link is what the last sign-in of this run recorded: a
    computer connected just now was not 'already connected', and its next steps were printed then."""
    state, info = checked
    if state == 'missing_scopes':
        print(partial_line(info) + f'\nRun {link_cmd()} to add the missing permissions.')
    elif state == 'complete' and (last_link.get('route'), last_link.get('state')) != ('agent-device', 'allowed'):
        print(connected_block(base, info['name']))


def _names_withheld(payload_obj):
    local_result = payload_obj.get('local_result')
    if isinstance(local_result, dict):
        return local_result.get('names_withheld') is True
    return 'local_result' not in payload_obj and payload_obj.get('names_withheld') is True


def device_metadata(payload_obj, scopes, codex_env_names):
    """Build non-sensitive device_label, os, shell, and format metadata for /api/agent/device/start."""
    sys_name = platform.system().lower()
    os_val = {'darwin': 'macos', 'linux': 'linux', 'windows': 'windows'}.get(sys_name)
    claude_env = os.environ.get('CLAUDECODE') == '1'
    codex_env = any(os.environ.get(k) for k in codex_env_names)
    if os.environ.get('PASEO_AGENT_ID'):
        shell_val = 'paseo'
    elif claude_env and codex_env:
        shell_val = 'claude-codex'
    elif claude_env:
        shell_val = 'claude'
    elif codex_env:
        shell_val = 'codex'
    else:
        raw_agent = payload_obj.get('agent') if isinstance(payload_obj, dict) else None
        if raw_agent in ('claude', 'codex', 'claude-codex', 'paseo'):
            shell_val = raw_agent
        elif raw_agent == 'claude-code':
            shell_val = 'claude'
        else:
            shell_val = None
    os_disp = {'macos': 'macOS', 'linux': 'Linux', 'windows': 'Windows'}.get(os_val, platform.system() or 'Device')
    agent_disp = {'claude': 'Claude Code', 'codex': 'Codex', 'claude-codex': 'Claude Code & Codex', 'paseo': 'Paseo'}.get(
        shell_val, 'AI Assistant'
    )
    device_label = f'{os_disp} · {agent_disp}'[:80]
    fmt = 'agent-diagnostic-share-4' if isinstance(payload_obj, dict) and payload_obj.get('format') == 'agent-diagnostic-share-4' else 'agent-diagnostic-share-2'
    meta = {
        'intent': 'diagnostic_push',
        'scopes': list(scopes),
        'device_label': device_label,
        'diagnostic_format': fmt,
        'device_bind': True,                 # Cabinet rule: the token is bind-only until POST device/bind
    }
    if os_val:
        meta['os'] = os_val
    if shell_val:
        meta['shell'] = shell_val
    if fmt == 'agent-diagnostic-share-4':
        meta['names_withheld'] = _names_withheld(payload_obj)
    return meta
