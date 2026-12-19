"""User-consented Checkup CLI opt-in flow for experimental harness format checks.

Two-step design (privacy-first, stdlib Python 3.9-3.13, zero third-party deps):
1. Preview (default, ZERO network calls): runs the zero-PII structural format check
   for experimental harnesses (Cursor, OpenCode, OpenClaw, Hermes, Grok Bot), runs
   the built-in self-audit gate, and writes harness-schema-check.json/.txt locally.
2. Upload (ONLY with explicit --upload --yes on an existing preview file): re-runs
   all symlink, size (<= 512 KiB), closed-schema, optional --sha256 match, and
   zero-PII self-audit checks, then POSTs to the hard-pinned public endpoint.
"""
from __future__ import annotations

import argparse
import errno
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import platform
import stat
import sys
import urllib.error
import urllib.request

EXPERIMENTAL_HARNESSES = ('cursor', 'opencode', 'openclaw', 'hermes', 'grokbot')
SUPPORTED_TOOLS_URL = 'https://8hats.ai/checkup/supported-tools'
SCHEMA_ENDPOINT = 'https://app.8hats.ai/api/harness-probe'
SCHEMA_VERSION = '8hats-harness-probe/1'
MAX_SCHEMA_BYTES = 512 * 1024
SCHEMA_JSON_NAME = 'harness-schema-check.json'
SCHEMA_TXT_NAME = 'harness-schema-check.txt'
SCHEMA_PREVIEW_FILE = 'schema-check-preview.json'
SCHEMA_UPLOADED_FILE = 'schema-check-uploaded.json'
SCHEMA_RESULT_FILE = 'schema-check-result.json'
EXPERIMENTAL_NAMES = {
    'cursor': 'Cursor',
    'opencode': 'OpenCode',
    'openclaw': 'OpenClaw',
    'hermes': 'Hermes',
    'grokbot': 'Grok Bot',
}
USER_AGENT = '8hats-checkup/7.26'
_TOP_KEYS = frozenset(('schema_version', 'meta', 'harnesses'))
_HERE = Path(__file__).resolve().parent


def _load_harness_schema():
    """Load canonical harness_schema module from sibling dir (or repo dev fallback)."""
    mod = sys.modules.get('harness_schema')
    if mod is not None and hasattr(mod, 'run_probe') and hasattr(mod, 'audit_output_text'):
        return mod
    dev_fallback = _HERE.parent / ('harness-' + 'probe') / ('harness_' + 'probe' + '.py')
    for cand in (_HERE / 'harness_schema.py', dev_fallback):
        if cand.is_symlink() or not cand.is_file():
            continue
        spec = importlib.util.spec_from_file_location('harness_schema', str(cand))
        if spec is None or spec.loader is None:
            continue
        loaded = importlib.util.module_from_spec(spec)
        sys.modules['harness_schema'] = loaded
        spec.loader.exec_module(loaded)
        return loaded
    raise ImportError('harness_schema.py not found next to checkup.py')


def _assert_no_symlink_ancestors(path: Path) -> None:
    """Refuse symlinks on path or any existing ancestor directory."""
    p = Path(path)
    for node in (p, *p.parents):
        if node.is_symlink():
            raise ValueError('Refusing symlinked path or ancestor directory')


def _read_regular_nofollow(path: Path, max_bytes: int) -> bytes:
    """Read a regular non-symlink file up to max_bytes + 1 using O_NOFOLLOW."""
    p = Path(path)
    _assert_no_symlink_ancestors(p)
    flags = os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0) | getattr(os, 'O_BINARY', 0)
    try:
        fd = os.open(str(p), flags)
    except OSError as exc:
        if exc.errno == errno.ELOOP:
            raise ValueError('Refusing to read symlink') from exc
        raise
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            raise ValueError('Schema-check file must be a regular file')
        if st.st_size > max_bytes:
            raise ValueError(f'Schema-check file exceeds {max_bytes} bytes ({st.st_size} bytes)')
        with os.fdopen(fd, 'rb') as fh:
            fd = -1
            data = fh.read(max_bytes + 1)
    finally:
        if fd >= 0:
            os.close(fd)
    if len(data) > max_bytes:
        raise ValueError(f'Schema-check file exceeds {max_bytes} bytes')
    return data


def _write_regular_nofollow(path: Path, data: bytes) -> None:
    """Write a file safely without following symlinks on the target or any ancestor."""
    p = Path(path)
    _assert_no_symlink_ancestors(p)
    p.parent.mkdir(parents=True, exist_ok=True)
    _assert_no_symlink_ancestors(p)
    flags = os.O_WRONLY | os.O_CREAT | os.O_TRUNC | getattr(os, 'O_NOFOLLOW', 0) | getattr(os, 'O_BINARY', 0)
    fd = os.open(str(p), flags, 0o600)
    try:
        with os.fdopen(fd, 'wb') as fh:
            fd = -1
            fh.write(data)
    finally:
        if fd >= 0:
            os.close(fd)


def detect_experimental_harnesses(home=None, env=None, os_name=None):
    """Read-only, stat-only detection of experimental harnesses (refuses symlinks, reads zero content)."""
    hs = _load_harness_schema()
    eff_home = Path(home) if home is not None else Path.home()
    eff_env = dict(os.environ) if env is None else dict(env)
    eff_os = os_name or platform.system()
    specs = hs.get_harness_probe_specs(eff_home, eff_env, os_name=eff_os)
    detected = []
    for hname in EXPERIMENTAL_HARNESSES:
        spec = specs.get(hname)
        if not isinstance(spec, dict):
            continue
        found = False
        for _, raw_root in spec.get('roots', ()):
            root = Path(raw_root)
            try:
                if root.is_symlink():
                    continue
                if not root.exists():
                    continue
                stop_at = hs._symlink_boundary_for_root(root, eff_home, eff_env)
                if not hs._is_safe_symlink_free_path(root, stop_at=stop_at):
                    continue
                found = True
                break
            except OSError:
                continue
        if found:
            detected.append(hname)
    return detected


def validate_schema_payload(raw_bytes: bytes, *, home=None, env=None):
    """Validate serialized schema-check payload bytes and run zero-PII self-audit."""
    hs = _load_harness_schema()
    if len(raw_bytes) > MAX_SCHEMA_BYTES:
        raise ValueError(f'Schema-check payload exceeds {MAX_SCHEMA_BYTES} bytes ({len(raw_bytes)} bytes)')
    try:
        text = raw_bytes.decode('utf-8')
    except UnicodeDecodeError as exc:
        raise ValueError('Schema-check payload is not valid UTF-8') from exc
    try:
        payload = json.loads(text)
    except ValueError as exc:
        raise ValueError('Schema-check payload is not valid JSON') from exc
    if not isinstance(payload, dict) or set(payload.keys()) != _TOP_KEYS:
        raise ValueError('Schema-check payload top-level keys must be exactly schema_version, meta, harnesses')
    if payload.get('schema_version') != SCHEMA_VERSION:
        raise ValueError(f'Unsupported schema_version: {payload.get("schema_version")!r}')
    if not isinstance(payload.get('meta'), dict) or not isinstance(payload.get('harnesses'), dict):
        raise ValueError('Schema-check payload meta and harnesses must be JSON objects')
    eff_home = Path(home) if home is not None else Path.home()
    eff_env = dict(os.environ) if env is None else dict(env)
    violations = hs.audit_output_text(text, home=eff_home, env=eff_env)
    if violations:
        raise ValueError('Privacy self-audit failed: ' + ', '.join(violations[:5]))
    return payload, text


def run_schema_check(home=None, out_dir=None, *, harnesses=None, max_sessions=3, env=None, os_name=None):
    """Run local zero-PII format check (ZERO network calls) and write preview files."""
    if out_dir is None:
        raise ValueError('out_dir is required')
    hs = _load_harness_schema()
    eff_home = Path(home) if home is not None else Path.home()
    eff_env = dict(os.environ) if env is None else dict(env)
    eff_os = os_name or platform.system()
    selected = list(harnesses) if harnesses else list(EXPERIMENTAL_HARNESSES)

    report = hs.run_probe(
        selected_harnesses=selected,
        max_sessions=max(1, int(max_sessions)),
        home=eff_home,
        env=eff_env,
        os_name=eff_os,
    )
    json_text = json.dumps(report, indent=2, sort_keys=True, ensure_ascii=True, allow_nan=False) + '\n'
    json_bytes = json_text.encode('utf-8')
    validate_schema_payload(json_bytes, home=eff_home, env=eff_env)

    summary_text = (
        hs.format_summary_text(report)
        .replace('harness-schema-' + 'probe' + '.json', SCHEMA_JSON_NAME)
        .replace('harness-schema-' + 'probe' + '.txt', SCHEMA_TXT_NAME)
        .replace('Schema Probe Summary', 'Format Check Summary')
        .replace('Probe Version', 'Format-Check Version')
    )
    summary_violations = hs.audit_output_text(summary_text, home=eff_home, env=eff_env, check_username=False)
    if summary_violations:
        raise ValueError('Summary privacy self-audit failed: ' + ', '.join(summary_violations[:5]))

    out = Path(out_dir)
    _assert_no_symlink_ancestors(out)
    out.mkdir(parents=True, exist_ok=True)
    _assert_no_symlink_ancestors(out)
    json_path = out / SCHEMA_JSON_NAME
    txt_path = out / SCHEMA_TXT_NAME
    preview_path = out / SCHEMA_PREVIEW_FILE
    digest = hashlib.sha256(json_bytes).hexdigest()
    _write_regular_nofollow(json_path, json_bytes)
    _write_regular_nofollow(txt_path, summary_text.encode('utf-8'))
    _write_regular_nofollow(preview_path, (json.dumps({'sha256': digest}, sort_keys=True) + '\n').encode('utf-8'))
    return json_path, summary_text, report


def preview_digest(out_dir) -> str | None:
    """Return the verified SHA-256 digest of harness-schema-check.json iff schema-check-preview.json matches it."""
    out = Path(out_dir)
    preview_path = out / SCHEMA_PREVIEW_FILE
    json_path = out / SCHEMA_JSON_NAME
    try:
        prev = json.loads(_read_regular_nofollow(preview_path, 4096).decode('utf-8'))
        expected = prev.get('sha256') if isinstance(prev, dict) else None
        if not isinstance(expected, str) or len(expected) != 64:
            return None
        live = hashlib.sha256(_read_regular_nofollow(json_path, MAX_SCHEMA_BYTES)).hexdigest()
        return live if live == expected else None
    except (OSError, ValueError):
        return None


def upload_schema_check(json_path, *, confirmed=False, expected_sha256=None, home=None, env=None, opener=None, timeout=30):
    """Upload a verified local harness-schema-check.json to the hard-pinned 8Hats endpoint.

    Refuses unless confirmed=True, optional expected_sha256 matches the exact bytes read,
    and all symlink, size, closed-schema, and zero-PII checks pass.
    """
    if confirmed is not True:
        raise ValueError('Explicit confirmation (confirmed=True / --yes) is required before uploading')
    raw = _read_regular_nofollow(Path(json_path), MAX_SCHEMA_BYTES)
    if expected_sha256 is not None:
        live_sha = hashlib.sha256(raw).hexdigest()
        if live_sha != expected_sha256:
            raise ValueError('Schema-check file changed after preview approval (sha256 mismatch)')
    validate_schema_payload(raw, home=home, env=env)

    req = urllib.request.Request(
        SCHEMA_ENDPOINT,
        data=raw,
        method='POST',
        headers={
            'Content-Type': 'application/json',
            'Accept': 'application/json',
            'User-Agent': USER_AGENT,
        },
    )
    if req.full_url != SCHEMA_ENDPOINT:
        raise ValueError('Refusing non-canonical schema-check endpoint')

    send = opener if opener is not None else urllib.request.urlopen
    try:
        with send(req, timeout=timeout) as resp:
            status = getattr(resp, 'status', None) or resp.getcode()
            body_bytes = resp.read(65536)
    except urllib.error.HTTPError as exc:
        try:
            body_bytes = exc.read(65536) if hasattr(exc, 'read') else b''
        except (TimeoutError, OSError):
            body_bytes = b''
        err_code = None
        try:
            err_doc = json.loads(body_bytes.decode('utf-8', errors='replace'))
            if isinstance(err_doc, dict) and isinstance(err_doc.get('error'), str):
                err_code = err_doc['error']
        except ValueError:
            err_code = None
        return {
            'ok': False,
            'status': exc.code,
            'error': err_code or f'http_{exc.code}',
        }
    except urllib.error.URLError as exc:
        return {
            'ok': False,
            'status': 0,
            'error': f'network_error: {type(exc.reason).__name__}',
        }
    except (TimeoutError, OSError) as exc:
        return {
            'ok': False,
            'status': 0,
            'error': f'network_error: {type(exc).__name__}',
        }

    try:
        body = json.loads(body_bytes.decode('utf-8'))
    except ValueError:
        body = {}
    if status in (200, 201) and isinstance(body, dict) and body.get('ok') is True:
        return {
            'ok': True,
            'status': status,
            'submission_id': body.get('submission_id'),
            'received_at': body.get('received_at'),
            'detected_harnesses': body.get('detected_harnesses') or [],
        }
    return {
        'ok': False,
        'status': status,
        'error': (body.get('error') if isinstance(body, dict) else None) or f'http_{status}',
    }


def build_parser() -> argparse.ArgumentParser:
    ap = argparse.ArgumentParser(
        prog='checkup.py inspect',
        description='Generate a local zero-PII format check for experimental harnesses, and optionally upload it after explicit approval.',
        allow_abbrev=False,
    )
    ap.add_argument('--out', required=True, help='Output directory for harness-schema-check.json and .txt')
    ap.add_argument('--home', default=None, help='Override home directory (for testing)')
    ap.add_argument('--harness', default=None, help='Comma-separated harness slugs (default: experimental harnesses)')
    ap.add_argument('--max-sessions', type=int, default=3, help='Max sampled sessions per harness (default: 3)')
    ap.add_argument('--upload', action='store_true', help='Upload an already-previewed harness-schema-check.json (requires --yes)')
    ap.add_argument('--yes', action='store_true', help='Explicit user confirmation required with --upload')
    ap.add_argument('--sha256', default=None, help='Require exact SHA-256 digest of harness-schema-check.json before uploading')
    return ap


def cli(argv=None, *, opener=None) -> int:
    args = build_parser().parse_args(argv)
    out = Path(args.out)
    home = Path(args.home) if args.home else None
    if args.upload:
        if not args.yes:
            print('Refused: --upload requires explicit --yes confirmation after inspecting the local preview.', file=sys.stderr)
            return 2
        json_path = out / SCHEMA_JSON_NAME
        if not json_path.exists():
            print(f'Refused: {json_path} does not exist. Run without --upload first to generate and inspect the preview.', file=sys.stderr)
            return 2
        try:
            res = upload_schema_check(json_path, confirmed=True, expected_sha256=args.sha256, home=home, opener=opener)
        except ValueError as exc:
            print(f'Upload blocked: {exc}', file=sys.stderr)
            return 2
        if res.get('ok'):
            receipt = {
                'ok': True,
                'submission_id': res.get('submission_id'),
                'received_at': res.get('received_at'),
                'detected_harnesses': res.get('detected_harnesses') or [],
            }
            _write_regular_nofollow(out / SCHEMA_UPLOADED_FILE, (json.dumps(receipt, sort_keys=True) + '\n').encode('utf-8'))
            print(f"Uploaded zero-PII format check to {SCHEMA_ENDPOINT}")
            print(f"submission_id: {res.get('submission_id')}")
            print(f"detected_harnesses: {', '.join(res.get('detected_harnesses') or []) or 'none'}")
            return 0
        fail_receipt = {'ok': False, 'status': res.get('status'), 'error': res.get('error')}
        _write_regular_nofollow(out / SCHEMA_RESULT_FILE, (json.dumps(fail_receipt, sort_keys=True) + '\n').encode('utf-8'))
        print(f"Upload failed (status={res.get('status')}): {res.get('error')}", file=sys.stderr)
        return 1

    harnesses = [h.strip().lower() for h in args.harness.split(',') if h.strip()] if args.harness else None
    try:
        json_path, summary_text, _ = run_schema_check(
            home=home, out_dir=out, harnesses=harnesses, max_sessions=args.max_sessions
        )
    except ValueError as exc:
        print(f'Format check aborted: {exc}', file=sys.stderr)
        return 2
    print(summary_text)
    print('---')
    print(f'Local preview saved (nothing was uploaded): {json_path}')
    print(f'To share this verified zero-PII file with 8Hats, run: python3 checkup.py inspect --out {out} --upload --yes')
    print(f'Supported tools & tiers: {SUPPORTED_TOOLS_URL}')
    return 0


if __name__ == '__main__':
    raise SystemExit(cli())
