"""Wave 1 Checkup link recovery & single-step unlock runtime module.

Stdlib-only, Python 3.9+ compatible, zero external runtime dependencies.

Implements:
- Exact-file preview SHA-256 consent verification & OPENCODE_UPLOAD local-only gate
  (zero outbound requests and zero preview_id binding before explicit user consent).
- Wire-only `/connect?code=...` URL builder and strict same-origin validator
  (Cabinet #51701 contract: zero `intent` query parameter, zero fragments, zero
  foreign-host redirects).
- Deterministic, bounded error taxonomy (`classify_link_error`,
  `classify_upload_error`) with verbatim Wave 1 English copy.
- Bounded single-reissue device-code state machine (`UnlockSession`,
  `run_guided_unlock`) with `max_reissues=1`, durable terminal & interrupted-upload
  reconciliation across continuations, full replacement-wait continuation, concurrent-run
  lock, no eager relink on 401/403, and no blind upload retry on ambiguous delivery.
- Secret-redacting error & recovery formatters (`redact_secrets`,
  `format_recovery_message`, `format_sandbox_command` for POSIX & PowerShell).
- POSIX private state I/O (`0700`/`0600`, full `dir_fd` + `O_NOFOLLOW` descriptor-relative
  traversal, regular-file & `st_nlink == 1` enforcement, atomic replace + fsync).
- Cabinet #51701 post-upload diagnostic-status polling helper
  (`GET /api/agent/device/diagnostic-status`, `X-Checkup-Wait`,
  `Cache-Control: no-store`, 30-read / strict 90s cap + post-response deadline/abort
  re-check, safe `/dashboard/diagnostics` fallback).
"""
from __future__ import annotations

import contextlib
from dataclasses import dataclass
import datetime as dt
import errno
import hashlib
import json
import math
import os
from pathlib import Path
import re
import secrets
import shlex
import stat
import time
from typing import Any, Callable, Dict, Iterator, List, Mapping, Optional, Sequence, Tuple, Union
import urllib.parse
import uuid

try:
    import fcntl
except ImportError:  # pragma: no cover - Windows
    fcntl = None  # type: ignore[assignment]


# ---------------------------------------------------------------------------
# Protocol & Contract Constants (Checkup 7.26.14 + Cabinet #51701)
# ---------------------------------------------------------------------------

APP_ORIGIN = 'https://app.8hats.ai'
CONNECT_PATH = '/connect'
REPORTS_PATH = '/dashboard/diagnostics'
ACCOUNT_DEVICES_PATH = '/dashboard/account'

DEVICE_ME_PATH = '/api/agent/device/me'
DEVICE_START_PATH = '/api/agent/device/start'
DEVICE_TOKEN_PATH = '/api/agent/device/token'
DEVICE_BIND_PATH = '/api/agent/device/bind'
DEVICE_UPLOAD_PATH = '/api/agent/diagnostics'
DIAGNOSTIC_STATUS_PATH = '/api/agent/device/diagnostic-status'

CHECKUP_WAIT_HEADER = 'X-Checkup-Wait'
PREVIEW_ID_HEADER = 'X-Diagnostic-Preview-Id'
IDEMPOTENCY_KEY_HEADER = 'Idempotency-Key'
DIAGNOSTIC_STATUS_CACHE_CONTROL = 'no-store'

DIAGNOSTIC_STATUS_INTERVAL_S = 3
DIAGNOSTIC_STATUS_MAX_SECONDS = 90
DIAGNOSTIC_STATUS_MAX_READS = 30

DEFAULT_MAX_REISSUES = 1
DEFAULT_DEVICE_TTL_S = 600
DEFAULT_POLL_INTERVAL_S = 5.0
DEFAULT_WAIT_BUDGET_S = 100.0
DEFAULT_REPLACE_TTL_S = 600.0
DEFAULT_REPLACE_STEP_S = 5.0
SLOW_DOWN_INCREMENT_S = 5.0

MAX_DIAGNOSTIC_BYTES = 1_048_576
MAX_SHARE4_BYTES = 5_242_880

DEVICE_TOKEN_PREFIX = 'dev_8hats_'
DEVICE_SCOPES = ('diagnostics:write',)
REQUIRED_UPLOAD_SCOPES = ('diagnostics:write',)

DEVICE_RECOVERY_STATE_FILE = 'device-recovery.json'
DEVICE_AUTH_FILE = 'device-auth.json'
DEVICE_REPLACE_FILE = 'device-replace.json'
DEVICE_PUSH_KEY_FILE = 'device-push-key.json'
DEVICE_PUSH_KEY_LOCK = 'device-push-key.lock'
UPLOADED_FILE = 'uploaded.json'
UNCERTAIN_FILE = 'upload-uncertain.json'
LINK_RESULT_FILE = 'link-result.json'

WAVE1_RESET_ALLOWLIST = frozenset((
    DEVICE_RECOVERY_STATE_FILE,
    DEVICE_AUTH_FILE,
    DEVICE_REPLACE_FILE,
    DEVICE_PUSH_KEY_FILE,
    DEVICE_PUSH_KEY_LOCK,
    UPLOADED_FILE,
    UNCERTAIN_FILE,
    LINK_RESULT_FILE,
))

DEVICE_USER_CODE_RE = re.compile(r'^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$')
REPLACE_ID_RE = re.compile(r'^[A-Za-z0-9_-]{1,80}$')
UUID_RE = re.compile(r'^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$', re.IGNORECASE)
_STRICT_UUID_RE = re.compile(r'\A[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\Z')
SHA256_HEX_RE = re.compile(r'^[0-9a-f]{64}$')


def _is_valid_uuid(value: Any) -> bool:
    """Return True iff `value` is a canonical 36-char hyphenated UUID string."""
    return isinstance(value, str) and len(value) == 36 and bool(_STRICT_UUID_RE.match(value))
SAFE_ERROR_CODE_RE = re.compile(r'^[A-Za-z0-9._-]{1,48}$')
DEVICE_ID_RE = re.compile(r'^[0-9A-Za-z-]{1,80}$')
WAIT_HANDLE_RE = re.compile(r'^[A-Za-z0-9._~-]{8,256}$')
DEVICE_NAME_LIMIT = 80

FREE_LIMIT_ERRORS = frozenset(('free_monthly_limit', 'free_limit'))
HARD_STOP_MACHINE_PROOF = frozenset((
    (401, 'invalid_machine_proof'),
    (403, 'invalid_machine_proof'),
    (403, 'machine_binding_mismatch'),
    (409, 'bind_required'),
))
TERMINAL_DIAGNOSTIC_STATUS_CODES = frozenset((401, 403, 404, 410))
SHARE4_FORMAT = 'agent-diagnostic-share-4'
SHARE2_FORMAT = 'agent-diagnostic-share-2'


# ---------------------------------------------------------------------------
# Verbatim Wave 1 English Copy
# ---------------------------------------------------------------------------

COPY = {
    'offer_disclosure': (
        'You can save your Short Report in your 8Hats account and compare runs. '
        'Review the file here before you decide. Uploading does not join the Benchmark. '
        'On a free account, opening the Detailed Report requires joining the 8Hats AI Executive Benchmark '
        'publicly or anonymously, sharing only aggregate metrics, never your chats. '
        'On a paid plan, you can keep your results private and still open the Detailed Report.'
    ),
    'upload_question': 'Upload this file (diagnostic-share-preview.json) to your 8Hats account?',
    'upload_now_label': 'Upload now',
    'upload_now_description': 'Sends this file to your 8Hats account → Reports.',
    'cancel_label': 'Cancel',
    'cancel_description': 'Keep this report on this computer only. Nothing is uploaded.',
    'reconnect_label': 'Reconnect',
    'open_reports_label': 'Open Reports',
    'cabinet_waiting': 'Waiting for your report upload…',
    'cabinet_timeout': 'Your report is taking longer than expected. Check Reports for updates.',
    'expired_code_reissue': 'This code expired. I’ll request one new code.',
    'expired_code_exhausted': 'This code no longer works. Your local report is still saved on this computer. Ask me to upload again when you’re ready.',
    'already_connected': 'I can use your previous 8Hats sign-in to upload the file you approved.',
    'sandbox_network_blocked': 'This chat cannot reach 8Hats. To continue, run this command in your own terminal.',
    'device_revoked': 'Your 8Hats upload sign-in on this computer was revoked. Would you like to connect it again?',
    'stale_receipt': 'Your 8Hats upload sign-in needs fresh permission. Would you like to connect it again?',
    'payload_too_large': 'This summary file exceeds the upload limit. Keep your local report and write to coach@8hats.ai (no need to attach private chats).',
    'upload_rejected': (
        '8Hats could not accept this file. Nothing was saved. Please run the Checkup again. '
        'If this happens again, write to coach@8hats.ai.'
    ),
    'offline_timeout_pre_send': 'I couldn’t reach 8Hats. Your local report is still saved on this computer. Check your connection and ask me to upload again.',
    'ambiguous_delivery': 'I couldn’t confirm the upload. Check Reports before trying again.',
    'local_only_blocked': (
        'Your Short Report is ready on this computer. Uploading OpenCode results to your 8Hats account '
        'is not enabled yet, so nothing was sent.'
    ),
    'consent_mismatch': 'The results no longer match the approved file. Nothing was sent.',
    'machine_proof_failed': (
        '8Hats did not accept this computer’s key; nothing was saved. '
        'Signing in again does not fix this, so no new sign-in was started.'
    ),
    'foreign_host_rejected': '8Hats answered with a page on another address; nothing was opened and nothing was sent.',
    'insufficient_scope': 'This computer needs permission to upload Checkups. Would you like to reconnect?',
    'device_limit_reached': 'You reached the computer limit. Review your devices at https://app.8hats.ai/dashboard/account.',
    'idempotency_conflict': '8Hats reported an idempotency conflict (this upload key was already used for different data); nothing was saved.',
    'quota_exceeded': 'You reached the Checkup limit. Try again when your limit resets.',
    'already_used': 'This link has already been used. Check Reports before trying again.',
    'cancelled': 'Nothing was sent to 8Hats.',
    'replace_expired': 'The old computer was not replaced within 10 minutes, so nothing was sent. The report stays on this computer.',
    'concurrent_run_blocked': 'Another upload continuation is already running for this folder. Nothing was sent.',
}


# ---------------------------------------------------------------------------
# Exceptions
# ---------------------------------------------------------------------------

class LinkRecoveryError(Exception):
    """Base error for Wave 1 link recovery operations."""


class OriginSecurityError(LinkRecoveryError):
    """Raised when an origin, URL, redirect, or query string violates strict allowlists."""


class ConsentError(LinkRecoveryError):
    """Raised when consent, preview digest, screening, or local-only gates block outbound I/O."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code


class PrivateFileError(OSError):
    """Raised when private state file checks fail (symlink, permissions, owner, hardlink)."""


class CommandFormatError(ValueError):
    """Raised when refusing to emit a shell recovery command."""


class ConcurrencyError(LinkRecoveryError):
    """Raised when a concurrent continuation lock is already held."""


# ---------------------------------------------------------------------------
# r21 Adapter Helpers (W1-07)
# ---------------------------------------------------------------------------

def make_r21_device_writer(
    save_device_token: Callable[..., Any],
) -> Callable[[Mapping[str, Any]], Any]:
    """Adapt `UnlockSession.device_writer(record)` to r21 `flow._save_device_token(base, token, *, ...)`."""
    def _write_device(record: Mapping[str, Any]) -> Any:
        return save_device_token(
            record['origin'],
            record['token'],
            scopes=record.get('scopes'),
            device_id=record.get('device_id'),
            account_salt=record.get('account_salt'),
        )
    return _write_device


# ---------------------------------------------------------------------------
# Secret Redaction & Safe Diagnostics
# ---------------------------------------------------------------------------

REDACTED = '[REDACTED]'

_PEM_BLOCK_RE = re.compile(
    r'-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)'
)
_HEADER_SECRET_RE = re.compile(
    r'(?im)^(\s*(?:authorization|proxy-authorization|cookie|set-cookie|'
    r'x-8hats-signature|x-8hats-public-key|x-8hats-nonce|x-checkup-wait)\s*:\s*)([^\r\n]+)'
)
_INLINE_AUTH_RE = re.compile(r'(?i)\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{6,}')
_TOKEN_PREFIX_RE = re.compile(
    r'(?<![A-Za-z0-9_-])(?:'
    r'(?:dev_8hats_|ak_8hats_|sk-ant-|sk-(?!ant-)|gh[pours]_|github_pat_|xox[abprs]-|shpat_|shpss_|dop_v1_|glpat-)[A-Za-z0-9._~+/=-]{6,}'
    r'|(?:AKIA|ASIA)[A-Z0-9]{16}(?![A-Z0-9])'
    r'|eyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}'
    r')'
)
_URL_USERINFO_RE = re.compile(r'([a-z][a-z0-9+.-]*://)([^\s/@]+:[^\s/@]+)(@)', re.IGNORECASE)
_QUERY_SECRET_RE = re.compile(
    r'([?&](?:token|access_token|refresh_token|secret|device_code|api_key|apikey|key|auth|session|wait_handle|signature|code)=)'
    r'([^&#\s"\']+)',
    re.IGNORECASE,
)
_JSON_SECRET_FIELD_RE = re.compile(
    r'(?i)(["\'](?:token|access_token|refresh_token|device_code|signing_seed|bind_seed|'
    r'account_salt|secret|password|passwd|passphrase|api_key|apikey|cookie|authorization|'
    r'wait_handle|signature|private_key)["\']\s*:\s*)(?:"[^"]*"|\'[^\']*\'|[^\s,}\]]+)'
)
_KV_SECRET_RE = re.compile(
    r'(?i)(?<![A-Za-z0-9_-])((?:token|access_token|refresh_token|device_code|signing_seed|'
    r'bind_seed|account_salt|secret|password|passwd|passphrase|api_key|apikey|cookie|'
    r'authorization|wait_handle|signature|private_key)\s*[=:]\s*)([^\s,;\'"}\]]+)'
)


def redact_secrets(text: Any) -> str:
    """Scrub bearer tokens, device keys, cookies, proof headers, seeds, and query secrets."""
    if text is None:
        return ''
    s = str(text)
    if not s:
        return ''
    s = _PEM_BLOCK_RE.sub(REDACTED, s)
    s = _HEADER_SECRET_RE.sub(r'\1' + REDACTED, s)
    s = _INLINE_AUTH_RE.sub(r'\1 ' + REDACTED, s)
    s = _URL_USERINFO_RE.sub(r'\1' + REDACTED + r'\3', s)
    s = _QUERY_SECRET_RE.sub(r'\1' + REDACTED, s)
    s = _JSON_SECRET_FIELD_RE.sub(r'\1"' + REDACTED + '"', s)
    s = _KV_SECRET_RE.sub(r'\1' + REDACTED, s)
    s = _TOKEN_PREFIX_RE.sub(REDACTED, s)
    return s


def sanitize_error_code(response: Any) -> Optional[str]:
    """Return an allowlisted error code string from a server response dict, or None."""
    if isinstance(response, Mapping):
        for key in ('error', 'code'):
            val = response.get(key)
            if isinstance(val, str) and SAFE_ERROR_CODE_RE.fullmatch(val):
                return val
    return None


def _has_control_chars(value: str) -> bool:
    return any(ord(ch) < 32 or ord(ch) == 127 for ch in value)


def _one_line_device_name(value: Any) -> Optional[str]:
    if not isinstance(value, str):
        return None
    cleaned = ' '.join(''.join(ch if ch.isprintable() else ' ' for ch in value).split())[:DEVICE_NAME_LIMIT].strip()
    return cleaned or None


_SAFE_LABEL_EMAIL_RE = re.compile(r'\S+@\S+\.\S+')


def format_already_connected_notice(device_label: Any = None) -> str:
    """Format the reused sign-in notice, inserting a safe device/account label only when known."""
    cleaned = _one_line_device_name(device_label)
    if cleaned:
        scrubbed = redact_secrets(cleaned)
        if (
            scrubbed == cleaned
            and REDACTED not in scrubbed
            and not _SAFE_LABEL_EMAIL_RE.search(scrubbed)
            and '://' not in scrubbed
        ):
            return f'I can use your previous 8Hats sign-in ({scrubbed}) to upload the file you approved.'
    return COPY['already_connected']


# ---------------------------------------------------------------------------
# Origin & Wire-Only URL Validation (Cabinet #51701)
# ---------------------------------------------------------------------------

def validate_device_origin(origin: str, *, allow_loopback: bool = False) -> str:
    """Allow strictly `https://app.8hats.ai`, plus `http://127.0.0.1:<port>`/`localhost:<port>` for tests."""
    if not isinstance(origin, str) or not origin or _has_control_chars(origin):
        raise OriginSecurityError('Invalid device origin.')
    try:
        origin.encode('utf-8')
    except UnicodeError as exc:
        raise OriginSecurityError('Invalid device origin encoding.') from exc
    cleaned = origin.strip().rstrip('/')
    parts = urllib.parse.urlsplit(cleaned)
    if parts.path or parts.query or parts.fragment or parts.username or parts.password:
        raise OriginSecurityError('Origin must not include path, query, fragment, or credentials.')
    host = (parts.hostname or '').lower()
    if cleaned == APP_ORIGIN and parts.scheme == 'https' and host == 'app.8hats.ai' and parts.port is None:
        return APP_ORIGIN
    if allow_loopback and parts.scheme == 'http' and host in ('127.0.0.1', 'localhost') and parts.port is not None:
        return f'{parts.scheme}://{parts.netloc}'
    raise OriginSecurityError(f'Disallowed origin: {redact_secrets(cleaned)}')


def same_origin(url: Any, base: str, *, allow_loopback: bool = False) -> bool:
    """Return True iff `url` is a valid UTF-8 string without control chars matching `base`'s scheme+netloc."""
    if not isinstance(url, str) or not url or _has_control_chars(url):
        return False
    try:
        valid_base = validate_device_origin(base, allow_loopback=allow_loopback)
        url.encode('utf-8')
        u = urllib.parse.urlsplit(url)
        b = urllib.parse.urlsplit(valid_base)
    except (OriginSecurityError, ValueError, UnicodeError):
        return False
    return u.scheme == b.scheme and u.netloc == b.netloc and not u.username and not u.password


def build_connect_url(user_code: str, *, base: str = APP_ORIGIN, allow_loopback: bool = False) -> str:
    """Build the wire-only `/connect?code=<CODE>` URL (never includes `intent` or fragment)."""
    valid_base = validate_device_origin(base, allow_loopback=allow_loopback)
    if not isinstance(user_code, str) or not DEVICE_USER_CODE_RE.fullmatch(user_code):
        raise OriginSecurityError('Invalid device user_code format.')
    return f'{valid_base}{CONNECT_PATH}?code={urllib.parse.quote(user_code, safe="-")}'


def validate_connect_url(
    url: str,
    expected_code: str,
    *,
    base: str = APP_ORIGIN,
    allow_loopback: bool = False,
) -> str:
    """Verify server-supplied `verification_uri_complete` is exact same-origin `/connect?code=<expected_code>`."""
    canonical = build_connect_url(expected_code, base=base, allow_loopback=allow_loopback)
    if not same_origin(url, base, allow_loopback=allow_loopback):
        raise OriginSecurityError('verification_uri_complete is not on the allowed origin.')
    parsed = urllib.parse.urlsplit(url)
    if parsed.path != CONNECT_PATH or parsed.fragment:
        raise OriginSecurityError('verification_uri_complete must point to /connect with no fragment.')
    params = urllib.parse.parse_qsl(parsed.query, keep_blank_values=True)
    if params != [('code', expected_code)]:
        raise OriginSecurityError('verification_uri_complete must be wire-only /connect?code=... without intent or extra params.')
    return canonical


def validate_verification_uri(url: str, *, base: str = APP_ORIGIN, allow_loopback: bool = False) -> str:
    """Verify server-supplied `verification_uri` is exact same-origin `/connect` with no query or fragment."""
    valid_base = validate_device_origin(base, allow_loopback=allow_loopback)
    if not same_origin(url, valid_base, allow_loopback=allow_loopback):
        raise OriginSecurityError('verification_uri is not on the allowed origin.')
    parsed = urllib.parse.urlsplit(url)
    if parsed.path != CONNECT_PATH or parsed.query or parsed.fragment:
        raise OriginSecurityError('verification_uri must be /connect with no query or fragment.')
    return f'{valid_base}{CONNECT_PATH}'


def validate_replace_url(
    response: Mapping[str, Any],
    *,
    base: str = APP_ORIGIN,
    allow_loopback: bool = False,
) -> Optional[str]:
    """Extract and validate a same-origin `/connect?replace=<id>` URL from a 409 replace_required body."""
    valid_base = validate_device_origin(base, allow_loopback=allow_loopback)
    for key in ('replace_url', 'replace_path', 'url', 'connect_url', 'next'):
        val = response.get(key)
        if not isinstance(val, str) or not val or _has_control_chars(val):
            continue
        if val.startswith(valid_base + '/'):
            rel = val[len(valid_base):]
        elif val.startswith('/'):
            rel = val
        else:
            continue
        parsed = urllib.parse.urlsplit(rel)
        params = urllib.parse.parse_qsl(parsed.query, keep_blank_values=True)
        if (
            parsed.path == CONNECT_PATH
            and not parsed.fragment
            and len(params) == 1
            and params[0][0] == 'replace'
            and REPLACE_ID_RE.fullmatch(params[0][1])
        ):
            return f'{valid_base}{CONNECT_PATH}?replace={params[0][1]}'
    ident = response.get('replace')
    if isinstance(ident, str) and REPLACE_ID_RE.fullmatch(ident):
        return f'{valid_base}{CONNECT_PATH}?replace={ident}'
    return None


def validate_results_receipt(
    response: Mapping[str, Any],
    *,
    base: str = APP_ORIGIN,
    allow_loopback: bool = False,
) -> Dict[str, Any]:
    """Validate same-origin results URL from upload receipt; fail closed to `/dashboard/diagnostics`."""
    valid_base = validate_device_origin(base, allow_loopback=allow_loopback)
    res = response.get('results_url')
    rid = response.get('result_id')
    if isinstance(res, str) and same_origin(res, valid_base, allow_loopback=allow_loopback):
        url = res
    else:
        url = f'{valid_base}{REPORTS_PATH}'
        if isinstance(rid, str) and UUID_RE.fullmatch(rid):
            url = f'{valid_base}{REPORTS_PATH}?result={urllib.parse.quote(rid, safe="")}'
    parsed = urllib.parse.urlsplit(url)
    result_ids = urllib.parse.parse_qs(parsed.query).get('result', [])
    query_exact = len(result_ids) == 1 and bool(UUID_RE.fullmatch(result_ids[0]))
    exact = (
        same_origin(url, valid_base, allow_loopback=allow_loopback)
        and (
            parsed.path.rstrip('/') not in ('', '/dashboard', REPORTS_PATH)
            or parsed.fragment.startswith('result-')
            or query_exact
        )
    )
    return {'results_url': url, 'results_exact': bool(exact)}


# ---------------------------------------------------------------------------
# POSIX Private File I/O (Full Descriptor-Relative O_NOFOLLOW + dir_fd, W1-06)
# ---------------------------------------------------------------------------

def _open_dir_component(parent_fd: Optional[int], name: str, *, create: bool, label: str) -> int:
    """Open one directory component strictly via O_DIRECTORY | O_NOFOLLOW (and dir_fd when walking)."""
    dir_flags = os.O_RDONLY | getattr(os, 'O_DIRECTORY', 0) | getattr(os, 'O_NOFOLLOW', 0)
    try:
        return os.open(name, dir_flags, dir_fd=parent_fd) if parent_fd is not None else os.open(name, dir_flags)
    except FileNotFoundError:
        if not create:
            raise
        try:
            if parent_fd is not None:
                os.mkdir(name, 0o700, dir_fd=parent_fd)
            else:
                os.mkdir(name, 0o700)
        except FileExistsError:
            pass
        except OSError as exc:
            raise PrivateFileError(f'Cannot create directory component safely: {label}') from exc
        try:
            return os.open(name, dir_flags, dir_fd=parent_fd) if parent_fd is not None else os.open(name, dir_flags)
        except OSError as exc:
            raise PrivateFileError(f'Cannot open created directory safely: {label}') from exc
    except OSError as exc:
        raise PrivateFileError(f'Refusing symlink or unsafe directory component: {label}') from exc


def _open_verified_dir_fd(
    directory: Path,
    *,
    create: bool = False,
    strict_mode: bool = True,
    verified_root: Optional[Path] = None,
) -> int:
    """Traverse to `directory` strictly via descriptor-relative O_DIRECTORY | O_NOFOLLOW opens.

    Walks every ancestor component from `/` (or `.` for relative paths), including all ancestors
    of `verified_root` itself, without pathname pre-checks (`exists()`, `islink()`, `lstat(str(...))`,
    or `Path.mkdir`).
    """
    target_dir = Path(directory)
    if verified_root is not None:
        anchor = Path(verified_root)
        try:
            rel = target_dir.relative_to(anchor)
        except ValueError as exc:
            raise PrivateFileError(f'Directory {target_dir} escapes verified root {anchor}') from exc
        anchor_parts = anchor.parts
        if not anchor_parts:
            root_str = '.'
            pre_parts: List[str] = []
        elif anchor.is_absolute():
            root_str = anchor_parts[0]
            pre_parts = [p for p in anchor_parts[1:] if p not in ('', '.')]
        else:
            root_str = '.'
            pre_parts = [p for p in anchor_parts if p not in ('', '.')]
        desc_parts = [p for p in rel.parts if p not in ('', '.')]
    else:
        parts = target_dir.parts
        if not parts:
            root_str = '.'
            pre_parts = []
            desc_parts = []
        elif target_dir.is_absolute():
            root_str = parts[0]
            pre_parts = []
            desc_parts = [p for p in parts[1:] if p not in ('', '.')]
        else:
            root_str = '.'
            pre_parts = []
            desc_parts = [p for p in parts if p not in ('', '.')]

    if any(p == '..' for p in pre_parts) or any(p == '..' for p in desc_parts):
        raise PrivateFileError(f'Refusing parent-traversal component in directory path: {target_dir}')

    cur_fd = _open_dir_component(None, root_str, create=False, label=root_str)
    try:
        st = os.fstat(cur_fd)
        if not stat.S_ISDIR(st.st_mode):
            raise PrivateFileError(f'Anchor is not a directory: {root_str}')
        for part in pre_parts:
            next_fd = _open_dir_component(cur_fd, part, create=False, label=part)
            os.close(cur_fd)
            cur_fd = next_fd
            st = os.fstat(cur_fd)
            if not stat.S_ISDIR(st.st_mode):
                raise PrivateFileError(f'Non-directory component encountered: {part}')
        for part in desc_parts:
            next_fd = _open_dir_component(cur_fd, part, create=create, label=part)
            os.close(cur_fd)
            cur_fd = next_fd
            st = os.fstat(cur_fd)
            if not stat.S_ISDIR(st.st_mode):
                raise PrivateFileError(f'Non-directory component encountered: {part}')

        if os.name == 'posix':
            if st.st_uid != os.getuid():
                raise PrivateFileError(f'Directory not owned by current user: {target_dir}')
            if strict_mode and (stat.S_IMODE(st.st_mode) & 0o077) != 0:
                if create:
                    os.fchmod(cur_fd, 0o700)
                    st = os.fstat(cur_fd)
                if (stat.S_IMODE(st.st_mode) & 0o077) != 0:
                    raise PrivateFileError(f'Directory permissions too permissive (expected 0700): {target_dir}')
        return cur_fd
    except BaseException:
        os.close(cur_fd)
        raise


def safe_read_private_bytes(
    path: Union[str, Path],
    *,
    max_bytes: int = 65536,
    require_private_mode: bool = True,
    strict_parent: Optional[bool] = None,
    verified_root: Optional[Path] = None,
) -> bytes:
    """Read a regular private file without following symlinks or accepting hardlinks/wide modes."""
    target = Path(path)
    dir_fd = _open_verified_dir_fd(
        target.parent,
        create=False,
        strict_mode=require_private_mode if strict_parent is None else strict_parent,
        verified_root=verified_root,
    )
    try:
        flags = os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0) | getattr(os, 'O_BINARY', 0)
        try:
            fd = os.open(target.name, flags, dir_fd=dir_fd)
        except FileNotFoundError:
            raise
        except OSError as exc:
            raise PrivateFileError(f'Refusing unsafe open of {target.name}') from exc
        try:
            st = os.fstat(fd)
            if not stat.S_ISREG(st.st_mode):
                raise PrivateFileError(f'Refusing non-regular file: {target.name}')
            if st.st_nlink > 1:
                raise PrivateFileError(f'Refusing multiply-linked file: {target.name}')
            if os.name == 'posix':
                if st.st_uid != os.getuid():
                    raise PrivateFileError(f'File not owned by current user: {target.name}')
                if require_private_mode and (stat.S_IMODE(st.st_mode) & 0o077) != 0:
                    raise PrivateFileError(f'File permissions too permissive (expected 0600): {target.name}')
            if st.st_size > max_bytes:
                raise PrivateFileError(f'Private file exceeds size limit ({max_bytes} bytes): {target.name}')
            chunks: List[bytes] = []
            total = 0
            while total <= max_bytes:
                chunk = os.read(fd, 8192)
                if not chunk:
                    break
                chunks.append(chunk)
                total += len(chunk)
            if total > max_bytes:
                raise PrivateFileError(f'Private file exceeded {max_bytes} bytes during read: {target.name}')
            return b''.join(chunks)
        finally:
            os.close(fd)
    finally:
        os.close(dir_fd)


def safe_read_private_json(
    path: Union[str, Path],
    *,
    max_bytes: int = 65536,
    require_private_mode: bool = True,
    strict_parent: Optional[bool] = None,
    strict_json: bool = False,
    verified_root: Optional[Path] = None,
) -> Optional[Dict[str, Any]]:
    """Read a private JSON dict safely. Returns None if missing; raises PrivateFileError on security violations
    (and on malformed or non-dict JSON when `strict_json=True`)."""
    try:
        raw = safe_read_private_bytes(
            path,
            max_bytes=max_bytes,
            require_private_mode=require_private_mode,
            strict_parent=strict_parent,
            verified_root=verified_root,
        )
    except FileNotFoundError:
        return None
    try:
        doc = json.loads(raw.decode('utf-8'))
    except (UnicodeDecodeError, ValueError) as exc:
        if strict_json:
            raise PrivateFileError(f'Malformed JSON in private state file: {Path(path).name}') from exc
        return None
    if not isinstance(doc, dict):
        if strict_json:
            raise PrivateFileError(f'Invalid non-object JSON in private state file: {Path(path).name}')
        return None
    return doc


def safe_write_private_bytes(
    path: Union[str, Path],
    data: bytes,
    *,
    strict_parent: bool = True,
    verified_root: Optional[Path] = None,
) -> bool:
    """Atomically write a private 0600 file inside a verified 0700 directory using dir_fd + O_NOFOLLOW + fsync."""
    target = Path(path)
    dir_fd = _open_verified_dir_fd(
        target.parent,
        create=True,
        strict_mode=strict_parent,
        verified_root=verified_root,
    )
    try:
        try:
            existing = os.lstat(target.name, dir_fd=dir_fd)
        except FileNotFoundError:
            existing = None
        if existing is not None:
            if stat.S_ISLNK(existing.st_mode):
                raise PrivateFileError(f'Refusing to overwrite symlink: {target.name}')
            if not stat.S_ISREG(existing.st_mode):
                raise PrivateFileError(f'Refusing to overwrite non-regular file: {target.name}')
            if existing.st_nlink > 1:
                raise PrivateFileError(f'Refusing to overwrite multiply-linked file: {target.name}')
            if os.name == 'posix' and existing.st_uid != os.getuid():
                raise PrivateFileError(f'Refusing to overwrite file not owned by current user: {target.name}')

        tmp_name = f'.{target.name}.{secrets.token_hex(8)}.tmp'
        flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, 'O_NOFOLLOW', 0) | getattr(os, 'O_BINARY', 0)
        fd = os.open(tmp_name, flags, 0o600, dir_fd=dir_fd)
        try:
            try:
                view = memoryview(data)
                written = 0
                while written < len(data):
                    n = os.write(fd, view[written:])
                    if n <= 0:
                        raise OSError('incomplete write')
                    written += n
                if os.name == 'posix':
                    os.fchmod(fd, 0o600)
                os.fsync(fd)
            finally:
                os.close(fd)
            os.replace(tmp_name, target.name, src_dir_fd=dir_fd, dst_dir_fd=dir_fd)
        except BaseException:
            try:
                os.unlink(tmp_name, dir_fd=dir_fd)
            except OSError:
                pass
            raise

        dir_synced = False
        if os.name != 'nt' and hasattr(os, 'fsync'):
            try:
                os.fsync(dir_fd)
                dir_synced = True
            except OSError as exc:
                if exc.errno not in (errno.EINVAL, errno.EROFS, errno.EBADF):
                    raise
        return dir_synced
    finally:
        os.close(dir_fd)


def safe_write_private_json(
    path: Union[str, Path],
    obj: Mapping[str, Any],
    *,
    strict_parent: bool = True,
    verified_root: Optional[Path] = None,
) -> bool:
    """Serialize `obj` as compact UTF-8 JSON and write atomically with 0600 permissions."""
    raw = json.dumps(obj, separators=(',', ':'), sort_keys=True, ensure_ascii=False).encode('utf-8')
    return safe_write_private_bytes(path, raw, strict_parent=strict_parent, verified_root=verified_root)


def safe_unlink_private(path: Union[str, Path], *, verified_root: Optional[Path] = None) -> None:
    """Unlink a regular file inside a verified directory without following symlinks."""
    target = Path(path)
    try:
        dir_fd = _open_verified_dir_fd(target.parent, create=False, strict_mode=False, verified_root=verified_root)
    except FileNotFoundError:
        return
    try:
        try:
            st = os.lstat(target.name, dir_fd=dir_fd)
        except FileNotFoundError:
            return
        if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode):
            raise PrivateFileError(f'Refusing to unlink symlink or non-regular file: {target.name}')
        os.unlink(target.name, dir_fd=dir_fd)
    finally:
        os.close(dir_fd)


@contextlib.contextmanager
def run_lock(
    lock_path: Union[str, Path],
    *,
    nonblocking: bool = True,
    verified_root: Optional[Path] = None,
) -> Iterator[None]:
    """Exclusive run lock that rejects concurrent continuation cleanly."""
    target = Path(lock_path)
    dir_fd = _open_verified_dir_fd(target.parent, create=True, strict_mode=True, verified_root=verified_root)
    fd: Optional[int] = None
    try:
        if fcntl is not None:
            flags = os.O_CREAT | os.O_RDWR | getattr(os, 'O_NOFOLLOW', 0)
            fd = os.open(target.name, flags, 0o600, dir_fd=dir_fd)
            st = os.fstat(fd)
            if not stat.S_ISREG(st.st_mode) or st.st_nlink > 1:
                raise PrivateFileError(f'Refusing unsafe lock file: {target.name}')
            if os.name == 'posix':
                os.fchmod(fd, 0o600)
            lock_op = fcntl.LOCK_EX | (fcntl.LOCK_NB if nonblocking else 0)
            try:
                fcntl.flock(fd, lock_op)
            except OSError as exc:
                if exc.errno in (errno.EACCES, errno.EAGAIN, errno.EWOULDBLOCK):
                    raise ConcurrencyError(COPY['concurrent_run_blocked']) from None
                raise
            try:
                yield
            finally:
                fcntl.flock(fd, fcntl.LOCK_UN)
        else:  # pragma: no cover - Windows fallback
            flags = os.O_CREAT | os.O_EXCL | os.O_WRONLY
            try:
                fd = os.open(target.name, flags, 0o600, dir_fd=dir_fd)
            except FileExistsError:
                raise ConcurrencyError(COPY['concurrent_run_blocked']) from None
            try:
                yield
            finally:
                os.close(fd)
                fd = None
                try:
                    os.unlink(target.name, dir_fd=dir_fd)
                except OSError:
                    pass
    finally:
        if fd is not None:
            os.close(fd)
        os.close(dir_fd)


# ---------------------------------------------------------------------------
# Consent & Local-Only Verification (OPENCODE_UPLOAD = False Gate)
# ---------------------------------------------------------------------------

@dataclass(frozen=True)
class ConsentRecord:
    """Explicit user consent bound to a specific preview SHA-256 digest."""

    decision: str          # 'yes' | 'no' | 'cancel' | ''
    preview_sha256: str    # 64-hex SHA-256 emitted by `share-check --preview`
    recorded_at: str = ''


@dataclass(frozen=True)
class VerifiedPayload:
    """Immutable checked upload buffer + post-consent preview_id."""

    data: bytes
    obj: Dict[str, Any]
    sha256: str
    preview_id: str
    diagnostic_format: str
    names_withheld: bool


def _reject_nonfinite(const: str) -> Any:
    raise ValueError(f'non-finite JSON constant: {const}')


def _extract_names_withheld(obj: Mapping[str, Any]) -> bool:
    local_result = obj.get('local_result')
    if isinstance(local_result, Mapping):
        return local_result.get('names_withheld') is True
    return 'local_result' not in obj and obj.get('names_withheld') is True


def is_local_only_package(
    pkg: Optional[Mapping[str, Any]] = None,
    payload_obj: Optional[Mapping[str, Any]] = None,
    *,
    opencode_upload: bool = False,
) -> bool:
    """Respect Checkup 7.26.14 `OPENCODE_UPLOAD = False` local-only gate."""
    for doc in (pkg, payload_obj):
        if not isinstance(doc, Mapping):
            continue
        source = doc.get('_upload') if isinstance(doc.get('_upload'), Mapping) else doc
        if source.get('_local_only') is True:
            return True
        if not opencode_upload:
            providers = source.get('providers')
            if isinstance(providers, Mapping) and 'opencode' in providers:
                return True
            au_signs = source.get('au_signs')
            if isinstance(au_signs, Mapping):
                run = au_signs.get('run')
                if isinstance(run, Mapping) and run.get('provider') == 'opencode':
                    return True
            setup = source.get('setup')
            if isinstance(setup, Mapping):
                pop = setup.get('population')
                if isinstance(pop, Mapping) and pop.get('provider') == 'opencode':
                    return True
            local_res = source.get('local_result')
            if isinstance(local_res, Mapping) and is_local_only_package(local_res, opencode_upload=opencode_upload):
                return True
            if source.get('provider') == 'opencode' or source.get('agent') == 'opencode':
                return True
    return False


def verify_upload_consent(
    payload_bytes: bytes,
    consent: Optional[Union[ConsentRecord, Mapping[str, Any]]],
    *,
    preview_bytes: Optional[bytes] = None,
    pkg: Optional[Mapping[str, Any]] = None,
    opencode_upload: bool = False,
    upload_held: bool = False,
    screened_ok: bool = True,
    max_bytes: Optional[int] = None,
) -> VerifiedPayload:
    """Verify local-only gate, screening, size limits, and exact-file preview SHA-256 consent."""
    if not isinstance(payload_bytes, (bytes, bytearray)) or len(payload_bytes) == 0:
        raise ConsentError('invalid_payload', 'No checked results file is available. Nothing was sent.')
    immutable = bytes(payload_bytes)

    if upload_held:
        raise ConsentError('upload_held', 'Upload is held for this run. Nothing was sent.')
    if is_local_only_package(pkg, opencode_upload=opencode_upload):
        raise ConsentError('local_only_blocked', COPY['local_only_blocked'])

    try:
        parsed = json.loads(immutable.decode('utf-8'), parse_constant=_reject_nonfinite)
    except (UnicodeDecodeError, ValueError) as exc:
        raise ConsentError('invalid_json', COPY['upload_rejected']) from exc
    if not isinstance(parsed, dict):
        raise ConsentError('invalid_json', COPY['upload_rejected'])

    if is_local_only_package(payload_obj=parsed, opencode_upload=opencode_upload):
        raise ConsentError('local_only_blocked', COPY['local_only_blocked'])
    if not screened_ok:
        raise ConsentError('share_check_failed', 'The results file did not pass its checks. Nothing was sent.')

    fmt = SHARE4_FORMAT if parsed.get('format') == SHARE4_FORMAT else SHARE2_FORMAT
    byte_limit = max_bytes if max_bytes is not None else (MAX_SHARE4_BYTES if fmt == SHARE4_FORMAT else MAX_DIAGNOSTIC_BYTES)
    if len(immutable) > byte_limit:
        raise ConsentError('payload_too_large', COPY['payload_too_large'])

    digest = hashlib.sha256(immutable).hexdigest()
    if isinstance(consent, ConsentRecord):
        decision, approved_sha = consent.decision, consent.preview_sha256
    elif isinstance(consent, Mapping):
        decision = str(consent.get('decision') or consent.get('value') or '')
        approved_sha = str(consent.get('preview_sha256') or consent.get('sha256') or consent.get('preview_id') or '')
    else:
        decision, approved_sha = '', ''

    if decision != 'yes':
        raise ConsentError('consent_required', 'Explicit user confirmation is required before connecting or uploading.')
    if not SHA256_HEX_RE.fullmatch(approved_sha) or approved_sha != digest:
        raise ConsentError('consent_mismatch', COPY['consent_mismatch'])
    if preview_bytes is not None:
        if not isinstance(preview_bytes, (bytes, bytearray)) or hashlib.sha256(bytes(preview_bytes)).hexdigest() != digest:
            raise ConsentError('consent_mismatch', COPY['consent_mismatch'])

    return VerifiedPayload(
        data=immutable,
        obj=parsed,
        sha256=digest,
        preview_id=digest,
        diagnostic_format=fmt,
        names_withheld=_extract_names_withheld(parsed),
    )


# ---------------------------------------------------------------------------
# Deterministic Error Taxonomy & Classification (Refactored, W1-10)
# ---------------------------------------------------------------------------

@dataclass(frozen=True)
class ClassifiedError:
    """Typed Wave 1 recovery event (safe to serialize into local diagnostics)."""

    phase: str                            # 'preflight' | 'me' | 'start' | 'poll' | 'bind' | 'upload'
    kind: str                             # canonical error taxonomy key
    http_status: Optional[int]
    error_code: Optional[str]
    before_send: bool
    outcome: str                          # 'reissue' | 'ask_reconnect' | 'ask_uncertain' | 'sandbox_cli' | 'stop' | 'fallback_legacy' | 'replace_wait' | 'retry_with_approval'
    after_copy: str
    do_instruction: str
    retryable: bool = False
    terminal: bool = False
    allow_auto_reissue: bool = False
    requires_relink_consent: bool = False
    requires_fresh_file_consent: bool = False
    clear_device_binding: bool = False
    persist_uncertain: bool = False
    reissue_count: int = 0
    actions: Tuple[str, ...] = ()
    retry_after_seconds: Optional[int] = None


_SANDBOX_DETAIL_MARKERS = (
    'sandbox',
    'operation not permitted',
    'network is disabled',
    'network access is disabled',
    'network disabled',
    'outbound network blocked',
    'egress blocked',
    'permission denied',
)


def is_sandbox_network_error(
    detail: Optional[str] = None,
    *,
    errno_val: Optional[int] = None,
    env: Optional[Mapping[str, str]] = None,
    sandbox_blocked: bool = False,
) -> bool:
    """Detect explicit sandbox network refusal (only valid before request transmission)."""
    if sandbox_blocked:
        return True
    active_env = os.environ if env is None else env
    if str(active_env.get('CODEX_SANDBOX_NETWORK_DISABLED', '')).strip().lower() in ('1', 'true', 'yes'):
        return True
    if errno_val in (errno.EPERM, errno.EACCES):
        return True
    if isinstance(detail, str) and detail:
        low = detail.lower()
        return any(marker in low for marker in _SANDBOX_DETAIL_MARKERS)
    return False


def _free_limit_copy(response: Optional[Mapping[str, Any]]) -> str:
    if isinstance(response, Mapping):
        details = response.get('details')
        for fields in (details if isinstance(details, Mapping) else {}, response):
            for key in ('next_eligible_at', 'next_eligible_date', 'reset_at', 'next_available_at'):
                value = fields.get(key)
                if isinstance(value, str):
                    try:
                        parsed_date = dt.datetime.fromisoformat(value.replace('Z', '+00:00')).date()
                    except ValueError:
                        continue
                    return f'Your next free Checkup upload is available on {parsed_date.isoformat()}.'
    return 'You have already used your free Checkup upload for the current 14-day window.'


def _extract_retry_after(response: Optional[Mapping[str, Any]]) -> int:
    if isinstance(response, Mapping):
        val = response.get('retry_after_seconds')
        if isinstance(val, int) and not isinstance(val, bool) and val > 0:
            return val
    return 60


def _extract_transport_hints(
    response: Optional[Mapping[str, Any]],
    before_send: bool,
    sandbox_blocked: bool,
    errno_val: Optional[int],
) -> Tuple[Mapping[str, Any], Optional[str], Optional[str], bool, bool, Optional[int]]:
    resp: Mapping[str, Any] = response if isinstance(response, Mapping) else {}
    err = sanitize_error_code(resp)
    detail = resp.get('detail') if isinstance(resp.get('detail'), str) else None
    if isinstance(resp.get('before_send'), bool):
        before_send = resp['before_send']
    if resp.get('sandbox_blocked') is True:
        sandbox_blocked = True
    if errno_val is None and isinstance(resp.get('errno'), int):
        errno_val = resp['errno']
    return resp, err, detail, before_send, sandbox_blocked, errno_val


def _classify_shared_error(
    phase: str,
    status: Optional[int],
    resp: Mapping[str, Any],
    err: Optional[str],
    *,
    before_send: bool,
    reissue_count: int,
    upload_mode: bool,
) -> Optional[ClassifiedError]:
    """Shared deterministic rules common to link and upload phases."""
    fresh = upload_mode
    reconnect_actions = (COPY['reconnect_label'], COPY['cancel_label'])

    if (status, err) in HARD_STOP_MACHINE_PROOF or err == 'machine_proof':
        return ClassifiedError(
            phase, 'machine_proof_failed', status, err or 'machine_proof', before_send,
            'stop', COPY['machine_proof_failed'],
            'Stop. Never relink on machine proof failure.',
            terminal=True, reissue_count=reissue_count,
        )

    if err == 'other_address' or (isinstance(status, int) and 300 <= status < 400):
        return ClassifiedError(
            phase, 'foreign_host_rejected', status, err or 'redirect_blocked', before_send,
            'stop', COPY['foreign_host_rejected'],
            'Stop. Never follow redirects with device credentials.' if upload_mode else 'Stop. Do not follow redirects or open untrusted addresses.',
            terminal=True, reissue_count=reissue_count,
        )

    if status == 403 and err in FREE_LIMIT_ERRORS:
        return ClassifiedError(
            phase, 'free_limit', status, err, False,
            'stop', _free_limit_copy(resp), 'Stop this upload.',
            terminal=True, reissue_count=reissue_count,
        )

    if status == 403 and err == 'insufficient_scope':
        return ClassifiedError(
            phase, 'insufficient_scope', status, err, False,
            'ask_reconnect', COPY['insufficient_scope'],
            'Wait for explicit agreement to reconnect and fresh file consent before another POST.'
            if upload_mode else 'Ask for explicit agreement to reconnect and approve diagnostics:write.',
            requires_relink_consent=True, requires_fresh_file_consent=fresh,
            reissue_count=reissue_count, actions=reconnect_actions,
        )

    if status == 429 or err == 'rate_limited':
        wait_s = _extract_retry_after(resp)
        return ClassifiedError(
            phase, 'rate_limited', status, err or 'rate_limited', False,
            'retry_with_approval', f'8Hats is busy. Shall I try again in {wait_s} seconds?',
            'Run upload only after explicit approval.' if upload_mode else 'Stop and retry only with explicit approval.',
            retryable=True, requires_fresh_file_consent=fresh,
            reissue_count=reissue_count, retry_after_seconds=wait_s,
        )

    if err == 'quota':
        return ClassifiedError(
            phase, 'quota', status, 'quota', False,
            'stop', COPY['quota_exceeded'], 'Stop this upload.',
            terminal=True, reissue_count=reissue_count,
        )

    if (upload_mode and status == 409 and err == 'already_used') or (not upload_mode and err == 'already_used'):
        return ClassifiedError(
            phase, 'already_used', status, 'already_used', False,
            'stop', COPY['already_used'], 'Do not resend.',
            terminal=True, reissue_count=reissue_count, actions=(COPY['open_reports_label'],),
        )

    if status in (401, 403) and err == 'device_revoked':
        return ClassifiedError(
            phase, 'device_revoked', status, 'device_revoked', False,
            'ask_reconnect', COPY['device_revoked'],
            'Invalidate that binding only after explicit agreement. Require fresh file consent before any further POST.'
            if upload_mode else 'Invalidate that binding only after explicit agreement. Wait for Reconnect or Cancel.',
            requires_relink_consent=True, requires_fresh_file_consent=fresh,
            clear_device_binding=True, reissue_count=reissue_count, actions=reconnect_actions,
        )

    if status == 401 or (status == 403 and err in ('consent_required', 'consent_update_required', 'stale_receipt')):
        return ClassifiedError(
            phase, 'stale_receipt', status, err or ('unauthorized' if status == 401 else 'consent_required'), False,
            'ask_reconnect', COPY['stale_receipt'],
            'Stop using the stale binding. On explicit agreement start clean link and Allow, then require fresh file consent before another POST.'
            if upload_mode else 'Stop using the stale binding. On explicit agreement start clean link and Allow. Never replace another device automatically.',
            requires_relink_consent=True, requires_fresh_file_consent=fresh,
            clear_device_binding=(status == 401), reissue_count=reissue_count, actions=reconnect_actions,
        )

    return None


def _classify_pre_send_network(
    phase: str,
    err: Optional[str],
    detail: Optional[str],
    *,
    before_send: bool,
    reissue_count: int,
    sandbox_blocked: bool,
    errno_val: Optional[int],
    env: Optional[Mapping[str, str]],
) -> ClassifiedError:
    if before_send and is_sandbox_network_error(detail, errno_val=errno_val, env=env, sandbox_blocked=sandbox_blocked):
        return ClassifiedError(
            phase, 'sandbox_network_blocked', None, 'sandbox_network_blocked', True,
            'sandbox_cli', COPY['sandbox_network_blocked'],
            'Show one copyable terminal command only on a host sharing the run. Stop the AI agent.',
            terminal=True, reissue_count=reissue_count,
        )
    return ClassifiedError(
        phase, 'offline_timeout', None, err or 'network', before_send,
        'retry_with_approval', COPY['offline_timeout_pre_send'],
        'Stop. Resume only on request.',
        retryable=True, reissue_count=reissue_count,
    )


def classify_link_error(
    status: Optional[int],
    response: Optional[Mapping[str, Any]] = None,
    *,
    phase: str = 'link',
    before_send: bool = True,
    expired_by_clock: bool = False,
    reissue_count: int = 0,
    max_reissues: int = DEFAULT_MAX_REISSUES,
    sandbox_blocked: bool = False,
    errno_val: Optional[int] = None,
    env: Optional[Mapping[str, str]] = None,
) -> ClassifiedError:
    """Classify `/me`, `/start`, `/token`, `/bind` failures into the Wave 1 taxonomy."""
    resp, err, detail, before_send, sandbox_blocked, errno_val = _extract_transport_hints(
        response, before_send, sandbox_blocked, errno_val
    )

    if phase == 'start' and status == 404:
        return ClassifiedError(
            phase, 'legacy_unsupported', 404, err or 'not_found', False,
            'fallback_legacy', '', 'Fall back to legacy one-time link route.',
            reissue_count=reissue_count,
        )

    if status == 403 and err == 'device_limit_reached':
        return ClassifiedError(
            phase, 'device_limit_reached', status, err, False,
            'stop', COPY['device_limit_reached'], 'Wait for approval before running link again.',
            terminal=True, reissue_count=reissue_count,
        )

    if status == 409 and err == 'replace_required':
        return ClassifiedError(
            phase, 'replace_required', status, err, False,
            'replace_wait', '',
            'Show the validated /connect?replace=... link and wait for Replace without starting a new sign-in.',
            retryable=True, reissue_count=reissue_count,
        )

    if (status == 400 and err == 'access_denied') or err in ('cancelled', 'replace_denied'):
        return ClassifiedError(
            phase, 'cancelled', status, err or 'cancelled', False,
            'stop', COPY['cancelled'], 'Stop locally. Do not retry.',
            terminal=True, reissue_count=reissue_count,
        )

    if err in ('replace_pending', 'replace_expired'):
        return ClassifiedError(
            phase, 'replace_expired', status, err, False,
            'stop', COPY['replace_expired'], 'Stop locally. Keep the report on this computer.',
            terminal=True, reissue_count=reissue_count,
        )

    shared = _classify_shared_error(
        phase, status, resp, err, before_send=before_send, reissue_count=reissue_count, upload_mode=False
    )
    if shared is not None:
        return shared

    # Device code expiry: bounded single automatic reissue ONLY during `poll` on verified expiry.
    verified_expiry = bool(expired_by_clock) or (status in (400, 410) and err in ('expired_token', 'expired'))
    if verified_expiry:
        can_reissue = (phase == 'poll') and (reissue_count < max_reissues)
        return ClassifiedError(
            phase, 'expired_code', status, err or 'expired_token', False,
            'reissue' if can_reissue else 'stop',
            COPY['expired_code_reissue'] if can_reissue else COPY['expired_code_exhausted'],
            'Invalidate old wait. Once only, if approval is current and no push started, obtain fresh start and TTL. Show normal link SAY and wait.'
            if can_reissue else 'Stop. No automatic restart. Explicit new attempt requires fresh confirmation.',
            retryable=can_reissue, terminal=not can_reissue,
            allow_auto_reissue=can_reissue, requires_relink_consent=not can_reissue,
            reissue_count=reissue_count,
        )

    # invalid_grant without verified expiry MUST NOT auto-reissue.
    if status == 400 and err == 'invalid_grant':
        return ClassifiedError(
            phase, 'expired_code', status, 'invalid_grant', False,
            'stop', COPY['expired_code_exhausted'],
            'Stop. No automatic restart. Explicit new attempt requires fresh confirmation.',
            terminal=True, requires_relink_consent=True, reissue_count=reissue_count,
        )

    if status is None or err == 'network':
        return _classify_pre_send_network(
            phase, err, detail, before_send=before_send, reissue_count=reissue_count,
            sandbox_blocked=sandbox_blocked, errno_val=errno_val, env=env,
        )

    if isinstance(status, int) and 400 <= status < 500 and status not in (408, 429):
        return ClassifiedError(
            phase, 'upload_rejected', status, err or f'http_{status}', False,
            'stop', COPY['upload_rejected'], 'Stop. Do not retry automatically.',
            terminal=True, reissue_count=reissue_count,
        )

    return ClassifiedError(
        phase, 'offline_timeout', status, err or (f'http_{status}' if status is not None else 'network'), False,
        'retry_with_approval', COPY['offline_timeout_pre_send'], 'Stop. Resume only on request.',
        retryable=True, reissue_count=reissue_count,
    )


def classify_upload_error(
    status: Optional[int],
    response: Optional[Mapping[str, Any]] = None,
    *,
    before_send: bool = False,
    sandbox_blocked: bool = False,
    errno_val: Optional[int] = None,
    env: Optional[Mapping[str, str]] = None,
    local_only: bool = False,
    reissue_count: int = 0,
) -> ClassifiedError:
    """Classify `POST /api/agent/diagnostics` outcomes into the Wave 1 taxonomy."""
    if local_only:
        return ClassifiedError(
            'upload', 'local_only_blocked', None, 'local_only_blocked', True,
            'stop', COPY['local_only_blocked'], 'Stop. Keep the local report. Do not upload.',
            terminal=True, reissue_count=reissue_count,
        )

    resp, err, detail, before_send, sandbox_blocked, errno_val = _extract_transport_hints(
        response, before_send, sandbox_blocked, errno_val
    )

    if status == 409 and err == 'idempotency_conflict':
        return ClassifiedError(
            'upload', 'idempotency_conflict', status, err, False,
            'stop', COPY['idempotency_conflict'], 'Stop. Never resend with a conflicting idempotency key.',
            terminal=True, reissue_count=reissue_count,
        )

    shared = _classify_shared_error(
        'upload', status, resp, err, before_send=before_send, reissue_count=reissue_count, upload_mode=True
    )
    if shared is not None:
        return shared

    if status == 413 or err == 'payload_too_large':
        return ClassifiedError(
            'upload', 'payload_too_large', status or 413, 'payload_too_large', False,
            'stop', COPY['payload_too_large'], 'Stop. No trimming or manual resend.',
            terminal=True, reissue_count=reissue_count,
        )

    if (isinstance(status, int) and 400 <= status < 500 and status not in (408, 429)) or err in ('invalid_file', 'invalid_json'):
        return ClassifiedError(
            'upload', 'upload_rejected', status, err or (f'http_{status}' if status is not None else 'invalid_file'), False,
            'stop', COPY['upload_rejected'], 'Stop. Never resend these bytes.',
            terminal=True, reissue_count=reissue_count,
        )

    if status is None and before_send:
        return _classify_pre_send_network(
            'upload', err, detail, before_send=True, reissue_count=reissue_count,
            sandbox_blocked=sandbox_blocked, errno_val=errno_val, env=env,
        )

    return ClassifiedError(
        'upload', 'ambiguous_delivery', status, err or (f'http_{status}' if status is not None else 'ambiguous_delivery'), False,
        'ask_uncertain', COPY['ambiguous_delivery'],
        'Show Open Reports. Persist uncertain. Require confirmation of absence and explicit retry. Reuse same Idempotency-Key for identical bytes only.',
        persist_uncertain=True, reissue_count=reissue_count, actions=(COPY['open_reports_label'],),
    )


# ---------------------------------------------------------------------------
# Shell Command & Recovery Message Formatters (POSIX & PowerShell)
# ---------------------------------------------------------------------------

_SAFE_UNQUOTED_TOKEN_RE = re.compile(r'^[A-Za-z0-9_./:@%+=,-]+$')


def _validate_shell_path(value: Union[str, Path], label: str) -> str:
    raw = str(value)
    if not raw or _has_control_chars(raw):
        raise CommandFormatError(f'{label} contains control characters or is empty.')
    if not (raw.startswith('/') or bool(re.match(r'^[A-Za-z]:[\\/]', raw))):
        raise CommandFormatError(f'{label} must be an absolute trusted path.')
    return raw


def _quote_shell_word(word: str, shell: str, *, always_quote: bool = False) -> str:
    if shell == 'powershell':
        if not always_quote and _SAFE_UNQUOTED_TOKEN_RE.fullmatch(word):
            return word
        return "'" + word.replace("'", "''") + "'"
    if shell == 'bash':
        if not always_quote and _SAFE_UNQUOTED_TOKEN_RE.fullmatch(word):
            return word
        if always_quote:
            return "'" + word.replace("'", "'\"'\"'") + "'"
        return shlex.quote(word)
    raise CommandFormatError(f'Unsupported shell: {shell}')


def format_sandbox_command(
    script_path: Union[str, Path],
    work_dir: Union[str, Path],
    out_dir: Union[str, Path],
    *,
    python_exe: Union[str, Path] = 'python3',
    shell: str = 'bash',
    before_send: bool = True,
    include_dash_b: bool = True,
) -> str:
    """Format one exact, copyable, shell-escaped `resume-upload` command for POSIX or PowerShell."""
    if not before_send:
        raise CommandFormatError('Never emit a sandbox recovery command for a possible send.')
    if shell not in ('bash', 'powershell'):
        raise CommandFormatError(f'Unsupported shell: {shell}')
    py_raw = str(python_exe)
    if not py_raw or _has_control_chars(py_raw):
        raise CommandFormatError('python_exe contains control characters or is empty.')

    script_str = _validate_shell_path(script_path, 'script_path')
    work_str = _validate_shell_path(work_dir, 'work_dir')
    out_str = _validate_shell_path(out_dir, 'out_dir')

    if shell == 'powershell':
        py_word = _quote_shell_word(py_raw, shell, always_quote=not bool(_SAFE_UNQUOTED_TOKEN_RE.fullmatch(py_raw)))
        if py_word.startswith("'"):
            py_word = '& ' + py_word
    else:
        py_word = _quote_shell_word(py_raw, shell, always_quote=False)

    parts = [py_word]
    if include_dash_b:
        parts.append('-B')
    parts.extend([
        _quote_shell_word(script_str, shell, always_quote=True),
        'resume-upload',
        '--work',
        _quote_shell_word(work_str, shell, always_quote=True),
        '--out',
        _quote_shell_word(out_str, shell, always_quote=True),
    ])
    return ' '.join(parts)


def format_recovery_message(
    event: ClassifiedError,
    *,
    base: str = APP_ORIGIN,
    sandbox_command: Optional[str] = None,
    extra_detail: Optional[str] = None,
    allow_loopback: bool = False,
) -> Dict[str, Any]:
    """Produce a secret-redacted, user-facing recovery message + structured diagnostic."""
    valid_base = validate_device_origin(base, allow_loopback=allow_loopback)
    cleaned_extra = (
        redact_secrets(extra_detail).splitlines()[0][:200].strip() if extra_detail else None
    )
    safe_cmd = (
        redact_secrets(sandbox_command)
        if event.kind == 'sandbox_network_blocked' and sandbox_command and event.before_send
        else None
    )
    reports_url = (
        f'{valid_base}{REPORTS_PATH}'
        if event.kind in ('ambiguous_delivery', 'already_used') or COPY['open_reports_label'] in event.actions
        else None
    )
    return {
        'kind': event.kind,
        'phase': event.phase,
        'outcome': event.outcome,
        'say': redact_secrets(event.after_copy),
        'do': redact_secrets(event.do_instruction),
        'actions': list(event.actions),
        'reports_url': reports_url,
        'sandbox_command': safe_cmd,
        'diagnostic': {
            'phase': event.phase,
            'kind': event.kind,
            'http_status': event.http_status,
            'error_code': event.error_code,
            'before_send': event.before_send,
            'reissue_count': event.reissue_count,
            'terminal': event.terminal,
            'note': cleaned_extra,
        },
    }


# ---------------------------------------------------------------------------
# Cabinet #51701 Diagnostic-Status Polling & Post-Upload Handoff (W1-03)
# ---------------------------------------------------------------------------

@dataclass(frozen=True)
class DiagnosticStatusPollResult:
    """Outcome of polling `GET /api/agent/device/diagnostic-status` (Cabinet #51701)."""

    state: str                          # 'ready' | 'terminal_fallback' | 'timeout' | 'aborted'
    reads: int
    redirect_url: Optional[str]
    fallback_url: str
    result_id: Optional[str] = None
    http_status: Optional[int] = None
    say: str = ''


def build_diagnostic_status_request(
    wait_handle: str,
    *,
    base: str = APP_ORIGIN,
    allow_loopback: bool = False,
) -> Dict[str, Any]:
    """Build the authenticated same-origin `GET /api/agent/device/diagnostic-status` request descriptor."""
    valid_base = validate_device_origin(base, allow_loopback=allow_loopback)
    if not isinstance(wait_handle, str) or not WAIT_HANDLE_RE.fullmatch(wait_handle):
        raise OriginSecurityError('Invalid X-Checkup-Wait handle.')
    return {
        'method': 'GET',
        'url': f'{valid_base}{DIAGNOSTIC_STATUS_PATH}',
        'headers': {
            CHECKUP_WAIT_HEADER: wait_handle,
            'Cache-Control': DIAGNOSTIC_STATUS_CACHE_CONTROL,
            'Accept': 'application/json',
        },
    }


def parse_diagnostic_status_response(
    status: Optional[int],
    body: Optional[Mapping[str, Any]],
    *,
    base: str = APP_ORIGIN,
    allow_loopback: bool = False,
) -> Tuple[str, Optional[str], Optional[str]]:
    """Parse one `GET /api/agent/device/diagnostic-status` response."""
    valid_base = validate_device_origin(base, allow_loopback=allow_loopback)
    data: Mapping[str, Any] = body if isinstance(body, Mapping) else {}

    if status in TERMINAL_DIAGNOSTIC_STATUS_CODES:
        return ('terminal_fallback', None, None)
    if status == 202 and data.get('state') == 'pending':
        return ('pending', None, None)
    if status == 200 and data.get('state') == 'ready':
        rid = data.get('result_id')
        if isinstance(rid, str) and UUID_RE.fullmatch(rid):
            return ('ready', rid, f'{valid_base}{REPORTS_PATH}?result={urllib.parse.quote(rid, safe="")}')
        return ('terminal_fallback', None, None)
    if isinstance(status, int) and 300 <= status < 400:
        return ('terminal_fallback', None, None)
    return ('transient', None, None)


def poll_diagnostic_status(
    wait_handle: str,
    transport: Callable[..., Tuple[Optional[int], Mapping[str, Any]]],
    *,
    base: str = APP_ORIGIN,
    clock: Callable[[], float] = time.time,
    sleep_fn: Callable[[float], None] = time.sleep,
    abort_check: Optional[Callable[[], bool]] = None,
    interval_s: int = DIAGNOSTIC_STATUS_INTERVAL_S,
    max_seconds: int = DIAGNOSTIC_STATUS_MAX_SECONDS,
    max_reads: int = DIAGNOSTIC_STATUS_MAX_READS,
    allow_loopback: bool = False,
) -> DiagnosticStatusPollResult:
    """Poll `GET /api/agent/device/diagnostic-status` per Cabinet #51701 contract.

    Re-checks unmount/cancellation AND strict `clock() > deadline` immediately AFTER
    each transport return and BEFORE parsing or accepting a `200 ready` response (W1-03).
    """
    req = build_diagnostic_status_request(wait_handle, base=base, allow_loopback=allow_loopback)
    valid_base = validate_device_origin(base, allow_loopback=allow_loopback)
    fallback_url = f'{valid_base}{REPORTS_PATH}'

    started = clock()
    deadline = started + max_seconds
    reads = 0
    next_tick = 0

    def _aborted() -> DiagnosticStatusPollResult:
        return DiagnosticStatusPollResult('aborted', reads, None, fallback_url, say='')

    def _timed_out() -> DiagnosticStatusPollResult:
        return DiagnosticStatusPollResult('timeout', reads, None, fallback_url, say=COPY['cabinet_timeout'])

    while reads < max_reads:
        if abort_check is not None and abort_check():
            return _aborted()
        elapsed = clock() - started
        if elapsed >= max_seconds:
            break
        scheduled_at = next_tick * interval_s
        if scheduled_at >= max_seconds:
            break
        if elapsed < scheduled_at:
            sleep_fn(scheduled_at - elapsed)
            if abort_check is not None and abort_check():
                return _aborted()
            elapsed = clock() - started
            if elapsed >= max_seconds:
                break

        status, body = transport('GET', req['url'], headers=dict(req['headers']))
        reads += 1

        # W1-03: enforce cancellation and strict 90s deadline BEFORE accepting `200 ready`.
        if abort_check is not None and abort_check():
            return _aborted()
        now_after = clock()
        if now_after > deadline:
            return _timed_out()

        outcome, rid, redirect_url = parse_diagnostic_status_response(
            status, body, base=valid_base, allow_loopback=allow_loopback
        )
        if outcome == 'ready' and redirect_url is not None:
            return DiagnosticStatusPollResult('ready', reads, redirect_url, fallback_url, result_id=rid, http_status=status)
        if outcome == 'terminal_fallback':
            return DiagnosticStatusPollResult(
                'terminal_fallback', reads, None, fallback_url, http_status=status, say=COPY['cabinet_timeout']
            )

        after_elapsed = max(0.0, now_after - started)
        if after_elapsed >= max_seconds:
            break
        next_tick = max(next_tick + 1, int(math.floor(after_elapsed / interval_s)) + 1)

    return _timed_out()


def build_handoff_metadata(
    verified: VerifiedPayload,
    *,
    device_reused: bool = False,
    cabinet_polling_supported: bool = True,
    result_receipt: Optional[Mapping[str, Any]] = None,
    base: str = APP_ORIGIN,
    allow_loopback: bool = False,
) -> Dict[str, Any]:
    """Build post-upload handoff metadata honoring Cabinet #51701 contract."""
    valid_base = validate_device_origin(base, allow_loopback=allow_loopback)
    cabinet_handles_navigation = (not device_reused) and bool(cabinet_polling_supported)
    receipt = (
        validate_results_receipt(result_receipt, base=valid_base, allow_loopback=allow_loopback)
        if isinstance(result_receipt, Mapping)
        else {'results_url': f'{valid_base}{REPORTS_PATH}', 'results_exact': False}
    )
    return {
        'contract': '#51701',
        'connect_url_wire_only': True,
        'preview_id_bound_post_consent': True,
        'preview_id': verified.preview_id,
        'correlation_key': ['grant', 'preview', 'account'],
        'device_reused': bool(device_reused),
        'cabinet_polling_supported': bool(cabinet_polling_supported),
        'open_new_tab_from_chat': not cabinet_handles_navigation,
        'diagnostic_status': {
            'method': 'GET',
            'endpoint': f'{valid_base}{DIAGNOSTIC_STATUS_PATH}',
            'wait_header': CHECKUP_WAIT_HEADER,
            'cache_control': DIAGNOSTIC_STATUS_CACHE_CONTROL,
            'interval_seconds': DIAGNOSTIC_STATUS_INTERVAL_S,
            'max_seconds': DIAGNOSTIC_STATUS_MAX_SECONDS,
            'max_reads': DIAGNOSTIC_STATUS_MAX_READS,
            'waiting_copy': COPY['cabinet_waiting'],
            'timeout_copy': COPY['cabinet_timeout'],
            'fallback_label': COPY['open_reports_label'],
            'fallback_url': f'{valid_base}{REPORTS_PATH}',
        },
        'receipt': receipt,
        'auto_enrol_benchmark': False,
    }


# ---------------------------------------------------------------------------
# Bounded Single-Reissue Unlock State Machine (W1-01, W1-02, W1-05)
# ---------------------------------------------------------------------------

@dataclass(frozen=True)
class UnlockResult:
    """Structured outcome of any `UnlockSession` operation."""

    status: str  # 'uploaded' | 'already_uploaded' | 'awaiting_browser_approval' | 'pending' | 'approved' | 'replace_required' | 'legacy_unsupported' | 'error'
    say: str = ''
    do_instruction: str = ''
    connect_url: Optional[str] = None
    user_code: Optional[str] = None
    expires_at: Optional[str] = None
    replace_url: Optional[str] = None
    reissue_count: int = 0
    device_reused: bool = False
    reuse_notice: Optional[str] = None
    receipt: Optional[Dict[str, Any]] = None
    handoff: Optional[Dict[str, Any]] = None
    error: Optional[ClassifiedError] = None
    recovery: Optional[Dict[str, Any]] = None


class _MemoryStateBackend:
    """In-memory state store used when `state_dir` is omitted (unit tests / dry-run)."""

    def __init__(self) -> None:
        self._files: Dict[str, Dict[str, Any]] = {}
        self._locked = False

    def read_json(self, name: str, *, strict_json: bool = False) -> Optional[Dict[str, Any]]:
        if name not in self._files:
            return None
        doc = self._files[name]
        if not isinstance(doc, dict):
            if strict_json:
                raise PrivateFileError(f'Invalid non-object JSON in private state file: {name}')
            return None
        return json.loads(json.dumps(doc))

    def write_json(self, name: str, obj: Mapping[str, Any]) -> bool:
        self._files[name] = json.loads(json.dumps(dict(obj)))
        return True

    def unlink(self, name: str) -> None:
        self._files.pop(name, None)

    @contextlib.contextmanager
    def lock(self, nonblocking: bool = True) -> Iterator[None]:
        if self._locked:
            raise ConcurrencyError(COPY['concurrent_run_blocked'])
        self._locked = True
        try:
            yield
        finally:
            self._locked = False


class _FileStateBackend:
    """POSIX-hardened private file state store inside `state_dir`."""

    def __init__(self, state_dir: Path, verified_root: Optional[Path] = None) -> None:
        self._dir = Path(state_dir)
        self._root = Path(verified_root) if verified_root is not None else None

    def read_json(self, name: str, *, strict_json: bool = False) -> Optional[Dict[str, Any]]:
        return safe_read_private_json(self._dir / name, verified_root=self._root, strict_json=strict_json)

    def write_json(self, name: str, obj: Mapping[str, Any]) -> bool:
        return safe_write_private_json(self._dir / name, obj, strict_parent=True, verified_root=self._root)

    def unlink(self, name: str) -> None:
        safe_unlink_private(self._dir / name, verified_root=self._root)

    @contextlib.contextmanager
    def lock(self, nonblocking: bool = True) -> Iterator[None]:
        with run_lock(self._dir / DEVICE_PUSH_KEY_LOCK, nonblocking=nonblocking, verified_root=self._root):
            yield


def _utc_iso(ts: float) -> str:
    return dt.datetime.fromtimestamp(ts, tz=dt.timezone.utc).strftime('%Y-%m-%dT%H:%M:%S.%fZ')


def _parse_utc_ts(value: Any) -> Optional[float]:
    if not isinstance(value, str) or not value:
        return None
    try:
        parsed = dt.datetime.fromisoformat(value.replace('Z', '+00:00'))
    except ValueError:
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=dt.timezone.utc)
    return parsed.timestamp()


def _valid_device_token(token: Any) -> bool:
    return (
        isinstance(token, str)
        and token.startswith(DEVICE_TOKEN_PREFIX)
        and len(token) > len(DEVICE_TOKEN_PREFIX)
        and '\n' not in token
        and '\r' not in token
    )


def _fresh_recovery_state(approval_sha256: str) -> Dict[str, Any]:
    return {
        'approval_sha256': approval_sha256,
        'start_count': 0,
        'reissue_count': 0,
        'device_bound': False,
        'push_started': False,
        'push_resolved': True,
        'push_idempotency_key': None,
        'push_started_at': None,
        'requires_fresh_file_consent': False,
        'terminal_state': None,
        'terminal_error_code': None,
        'terminal_http_status': None,
    }


def _validate_recovery_doc(doc: Dict[str, Any]) -> Dict[str, Any]:
    """Fail closed on corrupt recovery state fields instead of silently resetting counters or push state."""
    if 'approval_sha256' in doc and doc['approval_sha256'] is not None and not isinstance(doc['approval_sha256'], str):
        raise PrivateFileError('Corrupt recovery state: invalid approval_sha256')
    for int_field in ('start_count', 'reissue_count'):
        if int_field in doc and (type(doc[int_field]) is not int or doc[int_field] < 0):
            raise PrivateFileError(f'Corrupt recovery state: invalid {int_field}')
    for bool_field in ('push_started', 'push_resolved', 'device_bound', 'requires_fresh_file_consent'):
        if bool_field in doc and type(doc[bool_field]) is not bool:
            raise PrivateFileError(f'Corrupt recovery state: invalid {bool_field}')
    return doc


def _merge_recovery_state(doc: Optional[Dict[str, Any]], approval_sha256: str) -> Dict[str, Any]:
    base_state = _fresh_recovery_state(approval_sha256)
    if doc is not None:
        _validate_recovery_doc(doc)
        if doc.get('approval_sha256') == approval_sha256:
            count = doc.get('reissue_count', 0)
            base_state.update(doc)
            if 'start_count' not in doc:
                base_state['start_count'] = 1 + count if count > 0 else 0
            if 'push_resolved' not in doc:
                base_state['push_resolved'] = not bool(doc.get('push_started', False))
    return base_state


def _replace_say(url: str) -> str:
    return (
        f'This 8Hats account already has a computer. To use this one instead, open {url} and click Replace. '
        'The Checkup waits up to 10 minutes and continues by itself; no new sign-in is needed.'
    )


class UnlockSession:
    """Bounded single-reissue Wave 1 unlock & upload session."""

    def __init__(
        self,
        transport: Callable[..., Tuple[Optional[int], Mapping[str, Any]]],
        *,
        base: str = APP_ORIGIN,
        allow_loopback: bool = False,
        state_dir: Optional[Union[str, Path]] = None,
        verified_root: Optional[Union[str, Path]] = None,
        clock: Callable[[], float] = time.time,
        sleep_fn: Callable[[float], None] = time.sleep,
        proof_fn: Optional[Callable[[str, str, bytes, str], Optional[Dict[str, str]]]] = None,
        device_reader: Optional[Callable[[], Optional[Mapping[str, Any]]]] = None,
        device_writer: Optional[Callable[[Dict[str, Any]], None]] = None,
        device_clearer: Optional[Callable[[], None]] = None,
        bind_fn: Optional[Callable[[str, str], Tuple[str, Any]]] = None,
        consent_checker: Optional[Callable[[], Optional[str]]] = None,
        max_reissues: int = DEFAULT_MAX_REISSUES,
        env: Optional[Mapping[str, str]] = None,
        script_path: Optional[Union[str, Path]] = None,
        work_dir: Optional[Union[str, Path]] = None,
        out_dir: Optional[Union[str, Path]] = None,
        shell: str = 'bash',
        python_exe: Union[str, Path] = 'python3',
        cabinet_polling_supported: bool = True,
    ) -> None:
        if max_reissues < 0 or max_reissues > 1:
            raise ValueError('Wave 1 bounds max_reissues to 0 or 1.')
        self.base = validate_device_origin(base, allow_loopback=allow_loopback)
        self.allow_loopback = allow_loopback
        self.transport = transport
        self.clock = clock
        self.sleep_fn = sleep_fn
        self.proof_fn = proof_fn
        self.device_reader = device_reader
        self.device_writer = device_writer
        self.device_clearer = device_clearer
        self.bind_fn = bind_fn
        self.consent_checker = consent_checker
        self.max_reissues = max_reissues
        self.env = env
        self.script_path = script_path
        self.work_dir = work_dir
        self.out_dir = out_dir
        self.shell = shell
        self.python_exe = python_exe
        self.cabinet_polling_supported = cabinet_polling_supported
        self._ephemeral_bound_token: Optional[str] = None
        self._store: Union[_MemoryStateBackend, _FileStateBackend] = (
            _FileStateBackend(Path(state_dir), Path(verified_root) if verified_root is not None else None)
            if state_dir is not None
            else _MemoryStateBackend()
        )

    # ---- Private recovery state keyed to exact approval digest ----

    def _load_recovery_state(self, approval_sha256: str) -> Dict[str, Any]:
        doc = self._store.read_json(DEVICE_RECOVERY_STATE_FILE, strict_json=True)
        return _merge_recovery_state(doc, approval_sha256)

    def _save_recovery_state(self, state: Mapping[str, Any]) -> None:
        self._store.write_json(DEVICE_RECOVERY_STATE_FILE, state)

    def _record_terminal_state(
        self,
        rstate: Dict[str, Any],
        terminal_state: str,
        *,
        error_code: Optional[str] = None,
        http_status: Optional[int] = None,
    ) -> None:
        rstate['terminal_state'] = terminal_state
        rstate['terminal_error_code'] = error_code
        rstate['terminal_http_status'] = http_status
        self._save_recovery_state(rstate)

    def _link_err(
        self,
        status: Optional[int],
        resp: Optional[Mapping[str, Any]],
        *,
        phase: str,
        rstate: Mapping[str, Any],
        before_send: bool = False,
        expired_by_clock: bool = False,
        reissue_count_override: Optional[int] = None,
    ) -> UnlockResult:
        count = int(rstate.get('reissue_count', 0))
        eff_count = count if reissue_count_override is None else reissue_count_override
        event = classify_link_error(
            status, resp, phase=phase, before_send=before_send,
            expired_by_clock=expired_by_clock, reissue_count=eff_count,
            max_reissues=self.max_reissues, env=self.env,
        )
        return self._error_result(event, reissue_count=count)

    def _upload_err(
        self,
        status: Optional[int],
        resp: Optional[Mapping[str, Any]],
        *,
        rstate: Mapping[str, Any],
        before_send: bool = False,
    ) -> UnlockResult:
        count = int(rstate.get('reissue_count', 0))
        event = classify_upload_error(
            status, resp, before_send=before_send, reissue_count=count, env=self.env,
        )
        return self._error_result(event, reissue_count=count)

    def _terminal_state_result(self, rstate: Mapping[str, Any]) -> UnlockResult:
        tstate = str(rstate.get('terminal_state') or 'terminal_expired')
        err_code = rstate.get('terminal_error_code')
        status = rstate.get('terminal_http_status')
        specs = {
            'terminal_invalid_grant': ('poll', 400, 'invalid_grant', False, False),
            'terminal_cancelled': ('poll', 400, 'access_denied', False, False),
            'terminal_device_limit': ('bind', 403, 'device_limit_reached', False, False),
            'terminal_replace_expired': ('bind', 410, 'replace_expired', False, False),
            'terminal_bind_failed': ('bind', 400, 'bind_failed', False, False),
        }
        phase, def_status, def_err, exp_clock, clamp_max = specs.get(
            tstate, ('poll', 400, 'expired_token', True, True)
        )
        eff_status = status if isinstance(status, int) else def_status
        eff_err = err_code if isinstance(err_code, str) and err_code else def_err
        count = int(rstate.get('reissue_count', 0))
        return self._link_err(
            eff_status, {'error': eff_err}, phase=phase, rstate=rstate,
            expired_by_clock=exp_clock,
            reissue_count_override=max(count, self.max_reissues) if clamp_max else count,
        )

    def _reconcile_terminal_state(self, rstate: Mapping[str, Any]) -> Optional[UnlockResult]:
        """If durable terminal state exists, clean up any stale pending auth/replace files and stop (W1-01, W1-05)."""
        if not rstate.get('terminal_state'):
            return None
        self._store.unlink(DEVICE_AUTH_FILE)
        self._store.unlink(DEVICE_REPLACE_FILE)
        return self._terminal_state_result(rstate)

    def _reconcile_interrupted_push(self) -> Optional[Dict[str, Any]]:
        """Promote any unclosed `push_started` crash state into durable `upload-uncertain.json` (W1-02)."""
        raw_rstate = self._store.read_json(DEVICE_RECOVERY_STATE_FILE, strict_json=True)
        if raw_rstate is not None:
            _validate_recovery_doc(raw_rstate)
        uncertain = self._store.read_json(UNCERTAIN_FILE, strict_json=True)
        if isinstance(raw_rstate, dict) and raw_rstate.get('push_started') is True and not raw_rstate.get('push_resolved', False):
            if not isinstance(uncertain, dict):
                sha = raw_rstate.get('approval_sha256')
                push_key = raw_rstate.get('push_idempotency_key')
                if not (isinstance(push_key, str) and push_key):
                    key_doc = self._store.read_json(DEVICE_PUSH_KEY_FILE)
                    if isinstance(key_doc, dict) and key_doc.get('sha256') == sha and isinstance(key_doc.get('key'), str):
                        push_key = key_doc['key']
                uncertain = {
                    'at': raw_rstate.get('push_started_at') or _utc_iso(self.clock()),
                    'sha256': sha,
                    'idempotency_key': push_key,
                    'reason': 'interrupted_push',
                }
                self._store.write_json(UNCERTAIN_FILE, uncertain)
                self._store.write_json(
                    LINK_RESULT_FILE,
                    {'code': None, 'route': 'agent-device', 'error': 'uncertain', 'at': _utc_iso(self.clock())},
                )
        return uncertain if isinstance(uncertain, dict) else None

    def _sandbox_cmd_if_available(self, event: ClassifiedError) -> Optional[str]:
        if event.kind != 'sandbox_network_blocked' or not event.before_send:
            return None
        if self.script_path is None or self.work_dir is None or self.out_dir is None:
            return None
        try:
            return format_sandbox_command(
                self.script_path, self.work_dir, self.out_dir,
                python_exe=self.python_exe, shell=self.shell, before_send=True,
            )
        except CommandFormatError:
            return None

    def _error_result(self, event: ClassifiedError, *, reissue_count: int = 0) -> UnlockResult:
        rec = format_recovery_message(
            event,
            base=self.base,
            sandbox_command=self._sandbox_cmd_if_available(event),
            allow_loopback=self.allow_loopback,
        )
        return UnlockResult(
            status='error',
            say=rec['say'],
            do_instruction=rec['do'],
            reissue_count=reissue_count,
            error=event,
            recovery=rec,
        )

    def _stored_device_token(self) -> Optional[str]:
        if self.device_reader is None:
            return None
        rec = self.device_reader()
        if not isinstance(rec, Mapping) or rec.get('origin') != self.base:
            return None
        token = rec.get('token')
        return str(token) if _valid_device_token(token) else None

    def _read_or_create_push_key(self, payload_sha256: str, *, preferred_key: Optional[str] = None) -> str:
        if preferred_key is not None:
            if not _is_valid_uuid(preferred_key):
                raise ValueError('preferred_key must be a valid canonical UUID.')
            self._store.write_json(DEVICE_PUSH_KEY_FILE, {'sha256': payload_sha256, 'key': preferred_key})
            return preferred_key
        rec = self._store.read_json(DEVICE_PUSH_KEY_FILE)
        if isinstance(rec, dict) and rec.get('sha256') == payload_sha256 and _is_valid_uuid(rec.get('key')):
            return rec['key']
        key = str(uuid.uuid4())
        self._store.write_json(DEVICE_PUSH_KEY_FILE, {'sha256': payload_sha256, 'key': key})
        return key

    def _live_consent_ok(self, verified: VerifiedPayload) -> bool:
        """Revalidate live consent digest when a `consent_checker` is configured (W1-CONSENT-01)."""
        if self.consent_checker is None:
            return True
        live_sha = self.consent_checker()
        return isinstance(live_sha, str) and live_sha == verified.sha256 and live_sha == verified.preview_id

    def _consent_mismatch_result(self, rstate: Mapping[str, Any]) -> UnlockResult:
        return UnlockResult(
            status='consent_mismatch',
            say=COPY['consent_mismatch'],
            reissue_count=int(rstate.get('reissue_count', 0)),
        )

    def _pending_auth_matches(self, verified: VerifiedPayload, device_code: str) -> bool:
        live_auth = self._store.read_json(DEVICE_AUTH_FILE)
        return (
            isinstance(live_auth, dict)
            and live_auth.get('base') == self.base
            and live_auth.get('approval_sha256') == verified.sha256
            and live_auth.get('device_code') == device_code
        )

    def _pending_replace_matches(self, verified: VerifiedPayload, rep_url: str) -> bool:
        live_rep = self._store.read_json(DEVICE_REPLACE_FILE)
        return (
            isinstance(live_rep, dict)
            and live_rep.get('base') == self.base
            and live_rep.get('approval_sha256') in (None, verified.sha256)
            and live_rep.get('url') == rep_url
        )

    # ---- Step 1: Proof-bound /api/agent/device/me check ----

    def check_existing_device(
        self,
        verified: VerifiedPayload,
        *,
        required_scopes: Sequence[str] = REQUIRED_UPLOAD_SCOPES,
    ) -> Tuple[str, Any]:
        """Check bound device status via proof-bound `GET /api/agent/device/me`."""
        token = self._stored_device_token()
        if not token or self.proof_fn is None:
            return ('skip', None)
        url = f'{self.base}{DEVICE_ME_PATH}'
        proof = self.proof_fn('GET', url, b'', '')
        if proof is None:
            return ('skip', None)

        status, resp = self.transport('GET', url, secret=token, headers=dict(proof))
        if status == 200 and isinstance(resp, Mapping):
            name = _one_line_device_name(resp.get('name'))
            scopes = resp.get('scopes')
            if name and isinstance(scopes, list) and all(isinstance(s, str) for s in scopes):
                missing = [s for s in required_scopes if s not in scopes]
                if missing:
                    return ('missing_scopes', {'name': name, 'scopes': list(scopes), 'missing': missing})
                if self._live_consent_ok(verified):
                    for stale in (DEVICE_AUTH_FILE, DEVICE_REPLACE_FILE, LINK_RESULT_FILE):
                        self._store.unlink(stale)
                return ('already_connected', {'name': name, 'scopes': list(scopes), 'token': token})
            return ('unsupported', None)

        if status in (401, 403, 409) or status is None or (isinstance(status, int) and (status == 429 or status >= 500 or 300 <= status < 400)):
            rstate = self._load_recovery_state(verified.sha256)
            event = classify_link_error(
                status, resp, phase='me',
                before_send=bool(resp.get('before_send', True)) if isinstance(resp, Mapping) else True,
                reissue_count=rstate['reissue_count'], max_reissues=self.max_reissues, env=self.env,
            )
            return ('error', event)
        return ('unsupported', None)

    # ---- Step 2: Device start (preview_id bound POST-CONSENT ONLY) ----

    def start_device_link(
        self,
        verified: VerifiedPayload,
        *,
        device_meta: Optional[Mapping[str, Any]] = None,
        is_reissue: bool = False,
    ) -> UnlockResult:
        """Start Device Flow (`POST /api/agent/device/start`) binding `preview_id` post-consent only."""
        rstate = self._load_recovery_state(verified.sha256)

        # W1-01: enforce durable terminal states and total start cap (1 initial + max_reissues) BEFORE any POST.
        terminal_res = self._reconcile_terminal_state(rstate)
        if terminal_res is not None:
            return terminal_res
        if not self._live_consent_ok(verified):
            return self._consent_mismatch_result(rstate)
        max_total_starts = 1 + self.max_reissues
        if rstate['start_count'] >= max_total_starts or (not is_reissue and rstate['reissue_count'] >= self.max_reissues and rstate['start_count'] >= 1):
            self._record_terminal_state(rstate, 'terminal_expired', error_code='expired_token', http_status=400)
            self._store.unlink(DEVICE_AUTH_FILE)
            self._store.unlink(DEVICE_REPLACE_FILE)
            return self._terminal_state_result(rstate)

        meta: Dict[str, Any] = {
            'intent': 'diagnostic_push',
            'scopes': list(DEVICE_SCOPES),
            'device_label': 'Checkup Device',
            'diagnostic_format': verified.diagnostic_format,
            'device_bind': True,
        }
        if isinstance(device_meta, Mapping):
            for k, v in device_meta.items():
                if k not in ('preview_id', 'intent'):
                    meta[k] = v
        meta['intent'] = 'diagnostic_push'
        meta['preview_id'] = verified.preview_id
        if verified.diagnostic_format == SHARE4_FORMAT:
            meta['names_withheld'] = verified.names_withheld

        # Persist start_count BEFORE transmission so crashes mid-POST cannot loop starts.
        prev_start_count = rstate['start_count']
        rstate['start_count'] = prev_start_count + 1
        self._save_recovery_state(rstate)

        url = f'{self.base}{DEVICE_START_PATH}'
        status, resp = self.transport('POST', url, body=meta)

        # If confirmed pre-send failure (zero bytes left the machine), restore start_count so host CLI can resume.
        if status is None and isinstance(resp, Mapping) and resp.get('before_send') is True and not is_reissue:
            rstate['start_count'] = prev_start_count
            self._save_recovery_state(rstate)

        if status == 404:
            rstate['start_count'] = prev_start_count
            self._save_recovery_state(rstate)
            event = classify_link_error(404, resp, phase='start', reissue_count=rstate['reissue_count'], env=self.env)
            return UnlockResult(status='legacy_unsupported', do_instruction=event.do_instruction, reissue_count=rstate['reissue_count'], error=event)

        if status not in (200, 201) or not isinstance(resp, Mapping):
            before = bool(resp.get('before_send', status is None)) if isinstance(resp, Mapping) else (status is None)
            return self._link_err(status, resp if isinstance(resp, Mapping) else {}, phase='start', rstate=rstate, before_send=before)

        device_code = resp.get('device_code')
        user_code = resp.get('user_code')
        if not (isinstance(device_code, str) and device_code and isinstance(user_code, str) and DEVICE_USER_CODE_RE.fullmatch(user_code)):
            return self._link_err(status, {'error': 'invalid_start_response'}, phase='start', rstate=rstate)

        v_complete = resp.get('verification_uri_complete')
        v_uri = resp.get('verification_uri')
        try:
            if isinstance(v_complete, str) and v_complete:
                connect_url = validate_connect_url(v_complete, user_code, base=self.base, allow_loopback=self.allow_loopback)
            elif isinstance(v_uri, str) and v_uri:
                validate_verification_uri(v_uri, base=self.base, allow_loopback=self.allow_loopback)
                connect_url = build_connect_url(user_code, base=self.base, allow_loopback=self.allow_loopback)
            else:
                raise OriginSecurityError('Missing verification URI.')
        except OriginSecurityError:
            return self._link_err(status, {'error': 'other_address'}, phase='start', rstate=rstate)

        now = self.clock()
        raw_ttl = resp.get('expires_in')
        ttl = int(raw_ttl) if isinstance(raw_ttl, (int, float)) and not isinstance(raw_ttl, bool) and raw_ttl > 0 else DEFAULT_DEVICE_TTL_S
        expiry_ts = now + ttl
        server_exp = _parse_utc_ts(resp.get('expires_at'))
        if server_exp is not None:
            expiry_ts = min(expiry_ts, server_exp)

        raw_interval = resp.get('interval')
        interval = float(raw_interval) if isinstance(raw_interval, (int, float)) and not isinstance(raw_interval, bool) and raw_interval > 0 else DEFAULT_POLL_INTERVAL_S

        auth_state = {
            'base': self.base,
            'device_code': device_code,
            'user_code': user_code,
            'verification_uri_complete': connect_url,
            'interval': interval,
            'expires_at': _utc_iso(expiry_ts),
            'approval_sha256': verified.sha256,
            'diagnostic_format': verified.diagnostic_format,
            'names_withheld': verified.names_withheld,
        }
        if not self._live_consent_ok(verified):
            return self._consent_mismatch_result(rstate)
        self._store.write_json(DEVICE_AUTH_FILE, auth_state)
        self._store.unlink(LINK_RESULT_FILE)

        say = COPY['expired_code_reissue'] if is_reissue else f'Open this link in your browser: {connect_url}\nSign in to your 8Hats account and click Allow.'
        return UnlockResult(
            status='awaiting_browser_approval',
            say=say,
            do_instruction='Show the link in chat and wait for browser Allow.',
            connect_url=connect_url,
            user_code=user_code,
            expires_at=auth_state['expires_at'],
            reissue_count=rstate['reissue_count'],
            device_reused=False,
        )

    # ---- Step 3: Device bind, poll & replacement continuation (W1-05) ----

    def _bind_new_device(self, token: str) -> Tuple[str, Any]:
        if self.bind_fn is not None:
            return self.bind_fn(self.base, token)
        url = f'{self.base}{DEVICE_BIND_PATH}'
        status, resp = self.transport('POST', url, body={'device_bind': True}, secret=token)
        if status == 409 and isinstance(resp, Mapping) and resp.get('error') == 'replace_required':
            rep_url = validate_replace_url(resp, base=self.base, allow_loopback=self.allow_loopback)
            return ('replace_required', rep_url) if rep_url else ('failed', {'status': status, 'error': 'replace_required'})
        if status == 403 and isinstance(resp, Mapping) and resp.get('error') == 'device_limit_reached':
            return ('limit_reached', resp)
        if status in (200, 201, 204):
            return ('bound', resp)
        return ('failed', {'status': status, **(dict(resp) if isinstance(resp, Mapping) else {})})

    def _handle_bind_outcome(
        self,
        verified: VerifiedPayload,
        token: str,
        user_code: Optional[str],
        bound_state: str,
        bound_info: Any,
        rstate: Dict[str, Any],
        *,
        existing_replace_url: Optional[str] = None,
    ) -> UnlockResult:
        if bound_state == 'bound':
            self._ephemeral_bound_token = token
            # W1-05: persist durable bound completion BEFORE deleting replacement wait record
            # so an interruption between `bound` and cleanup never re-enters replacement wait or `/start`.
            rstate['device_bound'] = True
            self._save_recovery_state(rstate)
            self._store.unlink(DEVICE_REPLACE_FILE)
            self._store.write_json(
                LINK_RESULT_FILE,
                {'code': user_code, 'state': 'allowed', 'route': 'agent-device', 'at': _utc_iso(self.clock())},
            )
            return UnlockResult(
                status='approved',
                say='Computer connected.',
                user_code=user_code,
                reissue_count=rstate['reissue_count'],
                device_reused=False,
            )

        if bound_state == 'replace_required':
            rep_url = bound_info if isinstance(bound_info, str) else existing_replace_url
            if isinstance(rep_url, str) and validate_replace_url({'replace_url': rep_url}, base=self.base, allow_loopback=self.allow_loopback):
                if existing_replace_url is None:
                    self._store.write_json(
                        DEVICE_REPLACE_FILE,
                        {
                            'base': self.base,
                            'url': rep_url,
                            'user_code': user_code,
                            'started': _utc_iso(self.clock()),
                            'approval_sha256': verified.sha256,
                        },
                    )
                self._store.write_json(
                    LINK_RESULT_FILE,
                    {'code': user_code, 'state': 'replace_waiting', 'route': 'agent-device', 'at': _utc_iso(self.clock())},
                )
                return UnlockResult(
                    status='replace_required',
                    replace_url=rep_url,
                    user_code=user_code,
                    reissue_count=rstate['reissue_count'],
                    say=_replace_say(rep_url),
                )

        if bound_state == 'limit_reached':
            # W1-05: persist durable terminal state BEFORE deleting replacement wait record.
            self._record_terminal_state(rstate, 'terminal_device_limit', error_code='device_limit_reached', http_status=403)
            self._store.unlink(DEVICE_REPLACE_FILE)
            return self._link_err(403, {'error': 'device_limit_reached'}, phase='bind', rstate=rstate)

        binfo = bound_info if isinstance(bound_info, Mapping) else {}
        bstatus = binfo.get('status') if isinstance(binfo.get('status'), int) else 500
        res = self._link_err(bstatus, binfo, phase='bind', rstate=rstate)
        event = res.error
        assert event is not None
        if event.terminal:
            tstate = 'terminal_cancelled' if event.kind == 'cancelled' else ('terminal_replace_expired' if event.kind == 'replace_expired' else 'terminal_bind_failed')
            # W1-05: persist durable terminal state BEFORE deleting replacement wait record.
            self._record_terminal_state(rstate, tstate, error_code=event.error_code, http_status=event.http_status)
            self._store.unlink(DEVICE_REPLACE_FILE)
        self._store.write_json(
            LINK_RESULT_FILE,
            {'code': user_code, 'route': 'agent-device', 'error': event.error_code or 'bind_failed', 'http_status': event.http_status, 'at': _utc_iso(self.clock())},
        )
        return res

    def poll_replace_wait(
        self,
        verified: VerifiedPayload,
        replace_state: Mapping[str, Any],
        *,
        wait: bool = False,
        max_wait_seconds: float = DEFAULT_WAIT_BUDGET_S,
        replace_ttl_seconds: float = DEFAULT_REPLACE_TTL_S,
        replace_step_seconds: float = DEFAULT_REPLACE_STEP_S,
    ) -> UnlockResult:
        """Continue a saved `device-replace.json` wait matching r21 `flow._replace_wait()` (W1-05).

        Retries `POST /api/agent/device/bind` with the SAME sign-in token (no new `/start`),
        respecting the 10-minute replacement window.
        """
        rstate = self._load_recovery_state(verified.sha256)
        terminal_res = self._reconcile_terminal_state(rstate)
        if terminal_res is not None:
            return terminal_res
        user_code = replace_state.get('user_code') if isinstance(replace_state.get('user_code'), str) else None
        if rstate.get('device_bound'):
            if not self._live_consent_ok(verified):
                return self._consent_mismatch_result(rstate)
            self._store.unlink(DEVICE_REPLACE_FILE)
            self._store.unlink(DEVICE_AUTH_FILE)
            return UnlockResult(
                status='approved',
                say='Computer connected.',
                user_code=user_code,
                reissue_count=rstate['reissue_count'],
                device_reused=False,
            )
        rep_url = validate_replace_url({'replace_url': replace_state.get('url')}, base=self.base, allow_loopback=self.allow_loopback)
        if rep_url is None:
            raise OriginSecurityError('Saved device-replace.json url is not a valid same-origin /connect?replace=... URL.')

        token = self._stored_device_token() or self._ephemeral_bound_token
        if not _valid_device_token(token):
            return self._link_err(401, {'error': 'device_file'}, phase='bind', rstate=rstate, before_send=True)

        started_ts = _parse_utc_ts(replace_state.get('started')) or 0.0
        expiry_ts = started_ts + replace_ttl_seconds
        poll_started = self.clock()
        until = poll_started + max_wait_seconds
        had_replace_state = isinstance(self._store.read_json(DEVICE_REPLACE_FILE), dict)

        def _expire_replace() -> UnlockResult:
            # W1-05: persist durable terminal state BEFORE deleting replacement wait record.
            self._record_terminal_state(rstate, 'terminal_replace_expired', error_code='replace_pending', http_status=410)
            self._store.unlink(DEVICE_REPLACE_FILE)
            self._store.write_json(
                LINK_RESULT_FILE,
                {'code': user_code, 'route': 'agent-device', 'error': 'replace_pending', 'at': _utc_iso(self.clock())},
            )
            return self._link_err(410, {'error': 'replace_pending'}, phase='bind', rstate=rstate)

        while True:
            # W1-CONSENT-01 & W1-IO-06: revalidate live consent, pending state, and recovery state on every iteration.
            rstate = self._load_recovery_state(verified.sha256)
            terminal_res = self._reconcile_terminal_state(rstate)
            if terminal_res is not None:
                return terminal_res
            if not self._live_consent_ok(verified):
                return self._consent_mismatch_result(rstate)
            if had_replace_state and not self._pending_replace_matches(verified, rep_url):
                return self._consent_mismatch_result(rstate)
            if self.clock() >= expiry_ts:
                return _expire_replace()

            bound_state, bound_info = self._bind_new_device(str(token))
            # W1-CONSENT-01: revalidate live consent and pending replace state after in-flight /bind.
            if not self._live_consent_ok(verified):
                return self._consent_mismatch_result(rstate)
            if had_replace_state and not self._pending_replace_matches(verified, rep_url):
                return self._consent_mismatch_result(rstate)
            if bound_state != 'replace_required':
                return self._handle_bind_outcome(
                    verified, str(token), user_code, bound_state, bound_info, rstate, existing_replace_url=rep_url
                )

            now = self.clock()
            if now >= expiry_ts:
                return _expire_replace()
            left = until - now
            rem = expiry_ts - now
            if not (wait and left >= replace_step_seconds and rem >= replace_step_seconds):
                return self._handle_bind_outcome(
                    verified, str(token), user_code, 'replace_required', rep_url, rstate, existing_replace_url=rep_url
                )
            self.sleep_fn(replace_step_seconds)

    def poll_device_link(
        self,
        verified: VerifiedPayload,
        *,
        wait: bool = False,
        max_wait_seconds: float = DEFAULT_WAIT_BUDGET_S,
        device_meta: Optional[Mapping[str, Any]] = None,
    ) -> UnlockResult:
        """Poll `POST /api/agent/device/token`. Auto-reissues at most once (`max_reissues=1`) on verified expiry."""
        rstate = self._load_recovery_state(verified.sha256)
        terminal_res = self._reconcile_terminal_state(rstate)
        if terminal_res is not None:
            return terminal_res
        auth = self._store.read_json(DEVICE_AUTH_FILE)
        if not isinstance(auth, dict) or auth.get('approval_sha256') != verified.sha256:
            # W1-01: persist terminal state BEFORE deleting any stale/mismatched pending auth.
            self._record_terminal_state(rstate, 'terminal_invalid_grant', error_code='invalid_grant', http_status=400)
            self._store.unlink(DEVICE_AUTH_FILE)
            return self._link_err(400, {'error': 'invalid_grant'}, phase='poll', rstate=rstate)
        if auth.get('base') != self.base:
            raise OriginSecurityError('Saved device-auth.json origin does not match allowed base.')
        device_code = auth.get('device_code')
        user_code = auth.get('user_code')
        if not (isinstance(device_code, str) and device_code):
            raise OriginSecurityError('Saved device-auth.json is missing a valid device_code.')
        # W1-RESUME-04: strictly validate saved verification_uri_complete before any network call or printing.
        connect_url = validate_connect_url(
            auth.get('verification_uri_complete') if isinstance(auth.get('verification_uri_complete'), str) else '',
            user_code if isinstance(user_code, str) else '',
            base=self.base,
            allow_loopback=self.allow_loopback,
        )

        interval = float(auth.get('interval') or DEFAULT_POLL_INTERVAL_S)
        expiry_ts = _parse_utc_ts(auth.get('expires_at')) or 0.0
        started = self.clock()
        until = started + min(max_wait_seconds, max(0.0, expiry_ts - started))

        while True:
            # W1-CONSENT-01: revalidate live consent and pending auth state on EVERY loop iteration (after sleep).
            rstate = self._load_recovery_state(verified.sha256)
            terminal_res = self._reconcile_terminal_state(rstate)
            if terminal_res is not None:
                return terminal_res
            if not self._live_consent_ok(verified) or not self._pending_auth_matches(verified, device_code):
                return self._consent_mismatch_result(rstate)
            if expiry_ts - self.clock() <= 0:
                # W1-01: _handle_expiry persists durable terminal/reissue state BEFORE deleting pending auth.
                return self._handle_expiry(
                    verified, status=400, resp={'error': 'expired_token'}, expired_by_clock=True, device_meta=device_meta
                )

            status, resp = self.transport(
                'POST', f'{self.base}{DEVICE_TOKEN_PATH}', body={'device_code': device_code}
            )
            resp_map: Mapping[str, Any] = resp if isinstance(resp, Mapping) else {}

            if status == 200:
                # W1-CONSENT-01: revalidate live consent and pending device-auth.json after in-flight /token 200
                # BEFORE saving credentials, unlinking pending auth, or calling /bind.
                if not self._live_consent_ok(verified) or not self._pending_auth_matches(verified, device_code):
                    return self._consent_mismatch_result(rstate)
                token = resp_map.get('access_token')
                if not _valid_device_token(token):
                    return self._link_err(status, {'error': 'invalid_token_response'}, phase='poll', rstate=rstate)
                self._ephemeral_bound_token = str(token)
                if self.device_writer is not None:
                    self.device_writer({
                        'origin': self.base,
                        'token': str(token),
                        'scopes': list(resp_map.get('scopes') or DEVICE_SCOPES),
                        'device_id': resp_map.get('device_id'),
                        'account_salt': resp_map.get('account_salt'),
                    })
                self._store.unlink(DEVICE_AUTH_FILE)
                bound_state, bound_info = self._bind_new_device(str(token))
                # W1-CONSENT-01: revalidate live consent after in-flight /bind BEFORE returning bound/approved.
                if not self._live_consent_ok(verified):
                    return self._consent_mismatch_result(rstate)
                return self._handle_bind_outcome(verified, str(token), user_code, bound_state, bound_info, rstate)

            err = sanitize_error_code(resp_map)
            if status == 400 and err in ('authorization_pending', 'slow_down'):
                if not self._live_consent_ok(verified) or not self._pending_auth_matches(verified, device_code):
                    return self._consent_mismatch_result(rstate)
                if err == 'slow_down':
                    interval += SLOW_DOWN_INCREMENT_S
                    auth = dict(auth, interval=interval)
                    self._store.write_json(DEVICE_AUTH_FILE, auth)
                now = self.clock()
                if not (wait and (until - now) >= interval and (expiry_ts - now) >= interval):
                    return UnlockResult(
                        status='pending',
                        connect_url=connect_url,
                        user_code=user_code,
                        expires_at=auth['expires_at'],
                        reissue_count=rstate['reissue_count'],
                    )
                self.sleep_fn(interval)
                continue

            if (status == 400 and err == 'access_denied') or err == 'cancelled':
                # W1-01: persist durable terminal state BEFORE deleting pending auth so interruption cannot restart /start.
                eff_err = err or 'access_denied'
                eff_status = status if isinstance(status, int) else 400
                self._record_terminal_state(rstate, 'terminal_cancelled', error_code=eff_err, http_status=eff_status)
                self._store.unlink(DEVICE_AUTH_FILE)
                return self._link_err(eff_status, {'error': eff_err}, phase='poll', rstate=rstate)

            if status in (400, 410) and err in ('expired_token', 'expired'):
                # W1-01: _handle_expiry persists durable terminal/reissue state BEFORE deleting pending auth.
                return self._handle_expiry(verified, status=status, resp=resp_map, expired_by_clock=False, device_meta=device_meta)

            if status == 400 and err == 'invalid_grant':
                # W1-01: persist durable terminal state BEFORE deleting pending auth so continuation NEVER auto-restarts.
                self._record_terminal_state(rstate, 'terminal_invalid_grant', error_code='invalid_grant', http_status=400)
                self._store.unlink(DEVICE_AUTH_FILE)
                return self._link_err(400, {'error': 'invalid_grant'}, phase='poll', rstate=rstate)

            if status == 403 and err == 'device_limit_reached':
                self._record_terminal_state(rstate, 'terminal_device_limit', error_code='device_limit_reached', http_status=403)
                self._store.unlink(DEVICE_AUTH_FILE)
                return self._link_err(403, {'error': 'device_limit_reached'}, phase='poll', rstate=rstate)

            return self._link_err(status, resp_map, phase='poll', rstate=rstate, before_send=bool(resp_map.get('before_send', status is None)))

    def _handle_expiry(
        self,
        verified: VerifiedPayload,
        *,
        status: int,
        resp: Mapping[str, Any],
        expired_by_clock: bool,
        device_meta: Optional[Mapping[str, Any]],
    ) -> UnlockResult:
        rstate = self._load_recovery_state(verified.sha256)
        if not self._live_consent_ok(verified):
            return self._consent_mismatch_result(rstate)
        count = rstate['reissue_count']
        # W1-01: once reissue budget is exhausted (or a push started), persist durable terminal_expired BEFORE unlinking pending auth!
        if rstate.get('push_started') or count >= self.max_reissues:
            err_code = sanitize_error_code(resp) or 'expired_token'
            self._record_terminal_state(rstate, 'terminal_expired', error_code=err_code, http_status=status)
            self._store.unlink(DEVICE_AUTH_FILE)
            return self._link_err(
                status, resp, phase='poll', rstate=rstate,
                expired_by_clock=expired_by_clock, reissue_count_override=max(count, self.max_reissues),
            )

        # Persist incremented reissue_count BEFORE deleting old pending auth and starting the fresh code.
        rstate['reissue_count'] = count + 1
        self._save_recovery_state(rstate)
        self._store.unlink(DEVICE_AUTH_FILE)
        return self.start_device_link(verified, device_meta=device_meta, is_reissue=True)

    # ---- Step 4: Upload verified bytes once (W1-02 crash reconciliation) ----

    def upload_verified(
        self,
        verified: VerifiedPayload,
        *,
        token: Optional[str] = None,
        after_checking: bool = False,
        device_reused: bool = False,
        device_label: Optional[str] = None,
    ) -> UnlockResult:
        """Upload the exact checked buffer once. Never blindly retries ambiguous or interrupted delivery."""
        rstate = self._load_recovery_state(verified.sha256)

        if rstate.get('requires_fresh_file_consent'):
            raise ConsentError(
                'fresh_file_consent_required',
                'A prior upload failed. Fresh preview confirmation is required before another POST.',
            )

        existing_up = self._store.read_json(UPLOADED_FILE)
        if isinstance(existing_up, dict):
            handoff = build_handoff_metadata(
                verified, device_reused=device_reused,
                cabinet_polling_supported=self.cabinet_polling_supported,
                result_receipt=existing_up, base=self.base, allow_loopback=self.allow_loopback,
            )
            return UnlockResult(
                status='already_uploaded',
                say=f"Your results are already uploaded: {handoff['receipt']['results_url']}",
                reissue_count=rstate['reissue_count'],
                device_reused=device_reused,
                receipt=handoff['receipt'],
                handoff=handoff,
            )

        # W1-02 & W1-CRASH-03: reconcile any unclosed push_started crash into upload-uncertain.json before checking retry.
        uncertain = self._reconcile_interrupted_push()
        preferred_push_key: Optional[str] = None
        if isinstance(uncertain, dict):
            if not after_checking:
                return self._upload_err(None, {'error': 'ambiguous_delivery'}, rstate=rstate)
            rec_sha = uncertain.get('sha256')
            rec_preview = uncertain.get('preview_id')
            if not (isinstance(rec_sha, str) and SHA256_HEX_RE.fullmatch(rec_sha) and rec_sha == verified.sha256):
                raise ConsentError('consent_mismatch', COPY['consent_mismatch'])
            if rec_preview is not None and rec_preview != verified.sha256:
                raise ConsentError('consent_mismatch', COPY['consent_mismatch'])
            rec_key = uncertain.get('idempotency_key')
            if not _is_valid_uuid(rec_key):
                return self._upload_err(None, {'error': 'ambiguous_delivery'}, rstate=rstate)
            preferred_push_key = rec_key

        active_token = token or self._stored_device_token() or self._ephemeral_bound_token
        if not _valid_device_token(active_token):
            return self._upload_err(401, {'error': 'unauthorized'}, rstate=rstate, before_send=True)

        if hashlib.sha256(verified.data).hexdigest() != verified.sha256:
            raise ConsentError('consent_mismatch', COPY['consent_mismatch'])

        # W1-CONSENT-01: revalidate live consent BEFORE push-key creation, proof, push_started, or POST /diagnostics.
        if not self._live_consent_ok(verified):
            return self._consent_mismatch_result(rstate)

        push_key = self._read_or_create_push_key(verified.sha256, preferred_key=preferred_push_key)
        url = f'{self.base}{DEVICE_UPLOAD_PATH}'
        headers: Dict[str, str] = {
            IDEMPOTENCY_KEY_HEADER: push_key,
            PREVIEW_ID_HEADER: verified.preview_id,
            'Content-Type': 'application/json; charset=utf-8',
        }
        if self.proof_fn is not None:
            proof = self.proof_fn('POST', url, verified.data, push_key)
            if proof is None:
                return self._upload_err(None, {'error': 'machine_proof'}, rstate=rstate, before_send=True)
            headers.update(proof)

        # W1-CONSENT-01: final live consent check immediately BEFORE persisting push_started=True and sending POST.
        if not self._live_consent_ok(verified):
            return self._consent_mismatch_result(rstate)

        # Persist unclosed push_started + Idempotency-Key BEFORE transmission (W1-02), then clear uncertain marker.
        prev_rstate = dict(rstate)
        prev_uncertain = dict(uncertain) if isinstance(uncertain, dict) else None
        rstate['push_started'] = True
        rstate['push_resolved'] = False
        rstate['push_idempotency_key'] = push_key
        rstate['push_started_at'] = _utc_iso(self.clock())
        self._save_recovery_state(rstate)
        if not self._live_consent_ok(verified):
            self._save_recovery_state(prev_rstate)
            return self._consent_mismatch_result(prev_rstate)
        if isinstance(uncertain, dict):
            self._store.unlink(UNCERTAIN_FILE)
            if not self._live_consent_ok(verified):
                if prev_uncertain is not None:
                    self._store.write_json(UNCERTAIN_FILE, prev_uncertain)
                self._save_recovery_state(prev_rstate)
                return self._consent_mismatch_result(prev_rstate)

        status, resp = self.transport('POST', url, secret=str(active_token), raw=verified.data, headers=headers)
        resp_map: Mapping[str, Any] = resp if isinstance(resp, Mapping) else {}

        if status in (200, 201) and isinstance(resp_map.get('result_id'), str) and UUID_RE.fullmatch(resp_map['result_id']):
            receipt = validate_results_receipt(resp_map, base=self.base, allow_loopback=self.allow_loopback)
            measurement = resp_map.get('measurement_number') if isinstance(resp_map.get('measurement_number'), int) else resp_map.get('measurement')
            saved_receipt = {
                'measurement': measurement if isinstance(measurement, int) else None,
                'result_id': resp_map['result_id'],
                'route': 'agent-device',
                **receipt,
            }
            synced = self._store.write_json(UPLOADED_FILE, saved_receipt)
            rstate['push_started'] = False
            rstate['push_resolved'] = True
            self._save_recovery_state(rstate)
            if synced:
                self._store.unlink(DEVICE_PUSH_KEY_FILE)
            for cleanup in (UNCERTAIN_FILE, LINK_RESULT_FILE, DEVICE_AUTH_FILE, DEVICE_REPLACE_FILE):
                self._store.unlink(cleanup)
            handoff = build_handoff_metadata(
                verified, device_reused=device_reused,
                cabinet_polling_supported=self.cabinet_polling_supported,
                result_receipt=saved_receipt, base=self.base, allow_loopback=self.allow_loopback,
            )
            return UnlockResult(
                status='uploaded',
                say=f"Your detailed report: {receipt['results_url']}",
                reissue_count=rstate['reissue_count'],
                device_reused=device_reused,
                reuse_notice=format_already_connected_notice(device_label) if device_reused else None,
                receipt=saved_receipt,
                handoff=handoff,
            )

        event = classify_upload_error(
            status, resp_map, before_send=bool(resp_map.get('before_send', False)),
            reissue_count=rstate['reissue_count'], env=self.env,
        )
        if event.persist_uncertain:
            self._store.write_json(
                UNCERTAIN_FILE,
                {'at': _utc_iso(self.clock()), 'sha256': verified.sha256, 'idempotency_key': push_key},
            )
            self._store.write_json(
                LINK_RESULT_FILE,
                {'code': None, 'route': 'agent-device', 'error': 'uncertain', 'at': _utc_iso(self.clock())},
            )
        else:
            # Definitive pre-send or server refusal: mark push resolved so it is not misclassified as interrupted.
            rstate['push_started'] = False
            rstate['push_resolved'] = True
            if event.requires_fresh_file_consent:
                rstate['requires_fresh_file_consent'] = True
            self._save_recovery_state(rstate)
            self._store.write_json(
                LINK_RESULT_FILE,
                {
                    'code': None, 'route': 'agent-device',
                    'error': event.error_code or event.kind,
                    'http_status': event.http_status,
                    'retryable': event.retryable,
                    'at': _utc_iso(self.clock()),
                },
            )
        return self._error_result(event, reissue_count=rstate['reissue_count'])

    # ---- Explicit post-revocation / stale-receipt reconnect ----

    def reconnect_with_consent(
        self,
        payload_bytes: bytes,
        fresh_consent: Union[ConsentRecord, Mapping[str, Any]],
        *,
        user_approved_relink: bool,
        clear_previous_binding: bool = True,
        preview_bytes: Optional[bytes] = None,
        pkg: Optional[Mapping[str, Any]] = None,
        opencode_upload: bool = False,
        device_meta: Optional[Mapping[str, Any]] = None,
    ) -> UnlockResult:
        """Start a clean link ONLY after explicit user agreement to reconnect + fresh file consent."""
        if not user_approved_relink:
            raise ConsentError('relink_consent_required', 'Explicit user approval is required before reconnecting.')
        verified = verify_upload_consent(
            payload_bytes, fresh_consent, preview_bytes=preview_bytes, pkg=pkg, opencode_upload=opencode_upload
        )
        with self._store.lock(nonblocking=True):
            self._ephemeral_bound_token = None
            if clear_previous_binding and self.device_clearer is not None:
                self.device_clearer()
            for stale in (DEVICE_AUTH_FILE, DEVICE_REPLACE_FILE, LINK_RESULT_FILE):
                self._store.unlink(stale)
            self._save_recovery_state(_fresh_recovery_state(verified.sha256))
            return self.start_device_link(verified, device_meta=device_meta, is_reissue=False)

    # ---- Top-level guided unlock orchestration ----

    def run(
        self,
        payload_bytes: bytes,
        consent: Optional[Union[ConsentRecord, Mapping[str, Any]]],
        *,
        preview_bytes: Optional[bytes] = None,
        pkg: Optional[Mapping[str, Any]] = None,
        opencode_upload: bool = False,
        upload_held: bool = False,
        screened_ok: bool = True,
        wait: bool = False,
        after_checking: bool = False,
        device_meta: Optional[Mapping[str, Any]] = None,
    ) -> UnlockResult:
        """Execute one guided Wave 1 unlock/upload step under the exclusive run lock."""
        try:
            verified = verify_upload_consent(
                payload_bytes, consent, preview_bytes=preview_bytes, pkg=pkg,
                opencode_upload=opencode_upload, upload_held=upload_held, screened_ok=screened_ok,
            )
        except ConsentError as exc:
            if exc.code == 'local_only_blocked':
                return self._error_result(classify_upload_error(None, local_only=True))
            if exc.code == 'payload_too_large':
                return self._error_result(classify_upload_error(413, {'error': 'payload_too_large'}))
            raise

        with self._store.lock(nonblocking=True):
            # 1. Existing confirmed receipt -> zero network traffic.
            if isinstance(self._store.read_json(UPLOADED_FILE), dict):
                return self.upload_verified(verified, after_checking=after_checking)

            # 2. W1-02 & W1-CRASH-03: reconcile unclosed push_started crash & uncertain upload BEFORE any network call!
            uncertain = self._reconcile_interrupted_push()
            rstate = self._load_recovery_state(verified.sha256)
            had_uncertain = isinstance(uncertain, dict)
            if had_uncertain:
                if not after_checking:
                    return self.upload_verified(verified, after_checking=False)
                rec_sha = uncertain.get('sha256')
                rec_preview = uncertain.get('preview_id')
                if not (isinstance(rec_sha, str) and SHA256_HEX_RE.fullmatch(rec_sha) and rec_sha == verified.sha256):
                    raise ConsentError('consent_mismatch', COPY['consent_mismatch'])
                if rec_preview is not None and rec_preview != verified.sha256:
                    raise ConsentError('consent_mismatch', COPY['consent_mismatch'])
                if not _is_valid_uuid(uncertain.get('idempotency_key')):
                    return self._upload_err(None, {'error': 'ambiguous_delivery'}, rstate=rstate)

            if rstate.get('requires_fresh_file_consent'):
                raise ConsentError(
                    'fresh_file_consent_required',
                    'A prior upload failed. Fresh preview confirmation is required before another POST.',
                )

            # 3. W1-01 & W1-05: durable terminal state wins over any stale pending auth/replace record (zero network calls).
            terminal_res = self._reconcile_terminal_state(rstate)
            if terminal_res is not None:
                return terminal_res

            # 3b. W1-05: interrupted replacement/bind completion right after `bound` before cleanup.
            if rstate.get('device_bound'):
                if not self._live_consent_ok(verified):
                    return self._consent_mismatch_result(rstate)
                self._store.unlink(DEVICE_REPLACE_FILE)
                self._store.unlink(DEVICE_AUTH_FILE)
                return self.upload_verified(
                    verified,
                    token=self._stored_device_token() or self._ephemeral_bound_token,
                    after_checking=after_checking,
                    device_reused=False,
                )

            # 4. W1-05 & W1-RESUME-04: consume active replacement wait without re-prompting /start.
            active_replace = self._store.read_json(DEVICE_REPLACE_FILE)
            if isinstance(active_replace, dict):
                if active_replace.get('approval_sha256') in (None, verified.sha256):
                    if active_replace.get('base') != self.base:
                        raise OriginSecurityError('Saved device-replace.json origin does not match allowed base.')
                    rep = self.poll_replace_wait(verified, active_replace, wait=wait)
                    if rep.status == 'approved':
                        if not self._live_consent_ok(verified):
                            return self._consent_mismatch_result(rstate)
                        return self.upload_verified(
                            verified,
                            token=self._stored_device_token() or self._ephemeral_bound_token,
                            after_checking=after_checking,
                            device_reused=False,
                        )
                    return rep
                self._store.unlink(DEVICE_REPLACE_FILE)

            # 5. Consume active device-code wait for this exact approval (W1-RESUME-04: fail closed on bad origin/URL).
            active_auth = self._store.read_json(DEVICE_AUTH_FILE)
            if isinstance(active_auth, dict):
                if active_auth.get('approval_sha256') == verified.sha256:
                    if active_auth.get('base') != self.base:
                        raise OriginSecurityError('Saved device-auth.json origin does not match allowed base.')
                    polled = self.poll_device_link(verified, wait=wait, device_meta=device_meta)
                    if polled.status == 'approved':
                        if not self._live_consent_ok(verified):
                            return self._consent_mismatch_result(rstate)
                        return self.upload_verified(
                            verified,
                            token=self._ephemeral_bound_token,
                            after_checking=after_checking,
                            device_reused=False,
                        )
                    return polled
                self._store.unlink(DEVICE_AUTH_FILE)

            # 6. Check existing bound device via proof-bound /me (never falls through on refused/missing_scopes).
            if not self._live_consent_ok(verified):
                return self._consent_mismatch_result(rstate)
            me_state, me_info = self.check_existing_device(verified)
            if not self._live_consent_ok(verified):
                return self._consent_mismatch_result(rstate)
            if me_state == 'already_connected':
                return self.upload_verified(
                    verified,
                    token=me_info['token'],
                    after_checking=after_checking,
                    device_reused=True,
                    device_label=me_info.get('name'),
                )
            if me_state == 'missing_scopes':
                return self._link_err(403, {'error': 'insufficient_scope'}, phase='me', rstate=rstate)
            if me_state == 'error':
                return self._error_result(me_info, reissue_count=rstate['reissue_count'])

            # If retrying an interrupted/uncertain upload after checking Reports with a stored token (no proof_fn).
            if had_uncertain and after_checking:
                saved_tok = self._stored_device_token() or self._ephemeral_bound_token
                if saved_tok:
                    return self.upload_verified(verified, token=saved_tok, after_checking=True, device_reused=False)

            # 7. Start fresh device link (guarded internally by W1-01 durable start cap & terminal check).
            return self.start_device_link(verified, device_meta=device_meta, is_reissue=False)


def run_guided_unlock(
    payload_bytes: bytes,
    consent: Optional[Union[ConsentRecord, Mapping[str, Any]]],
    transport: Callable[..., Tuple[Optional[int], Mapping[str, Any]]],
    **kwargs: Any,
) -> UnlockResult:
    """Convenience entry point constructing an `UnlockSession` and running one guided step."""
    run_keys = {
        'preview_bytes', 'pkg', 'opencode_upload', 'upload_held',
        'screened_ok', 'wait', 'after_checking', 'device_meta',
    }
    run_kw = {k: kwargs.pop(k) for k in list(kwargs) if k in run_keys}
    return UnlockSession(transport, **kwargs).run(payload_bytes, consent, **run_kw)


# ---------------------------------------------------------------------------
# Thin CLI Integration Bridges for flow.py (Option A Headroom Extraction)
# ---------------------------------------------------------------------------

def _is_loopback_origin(base: str) -> bool:
    return isinstance(base, str) and (base.startswith('http://127.0.0.1:') or base.startswith('http://localhost:'))


def _flow_read_recovery_doc(out: Path) -> Optional[Dict[str, Any]]:
    doc = safe_read_private_json(
        Path(out) / DEVICE_RECOVERY_STATE_FILE,
        require_private_mode=True,
        strict_parent=False,
        strict_json=True,
    )
    if doc is not None:
        _validate_recovery_doc(doc)
    return doc


def flow_load_recovery(flow_mod: Any, out: Path, approval_sha256: str) -> Dict[str, Any]:
    doc = _flow_read_recovery_doc(out)
    return _merge_recovery_state(doc, approval_sha256)


def flow_save_recovery(flow_mod: Any, out: Path, state: Mapping[str, Any]) -> None:
    safe_write_private_json(Path(out) / DEVICE_RECOVERY_STATE_FILE, dict(state), strict_parent=False)


def flow_read_uncertain(out: Path) -> Optional[Dict[str, Any]]:
    return safe_read_private_json(
        Path(out) / UNCERTAIN_FILE,
        require_private_mode=True,
        strict_parent=False,
        strict_json=True,
    )


def flow_write_uncertain(out: Path, doc: Mapping[str, Any]) -> bool:
    return safe_write_private_json(Path(out) / UNCERTAIN_FILE, dict(doc), strict_parent=False)


def flow_validate_uncertain_for_retry(
    out: Path, payload_sha256: str,
) -> Tuple[Optional[Dict[str, Any]], Optional[str], Optional[str]]:
    """Read and validate `upload-uncertain.json` via confined I/O before `--after-checking` retry."""
    uncertain = flow_read_uncertain(out)
    if uncertain is None:
        return None, None, None
    rec_sha = uncertain.get('sha256')
    rec_preview = uncertain.get('preview_id')
    if not (isinstance(rec_sha, str) and SHA256_HEX_RE.fullmatch(rec_sha) and rec_sha == payload_sha256):
        return uncertain, None, COPY['consent_mismatch']
    if rec_preview is not None and rec_preview != payload_sha256:
        return uncertain, None, COPY['consent_mismatch']
    rec_key = uncertain.get('idempotency_key')
    if not _is_valid_uuid(rec_key):
        return uncertain, None, (
            'The recorded upload recovery key is missing or invalid. Check Reports before trying again. Nothing was sent.'
        )
    return uncertain, rec_key, None


def flow_check_non_device_uncertain(
    flow_mod: Any,
    a: Any,
    out: Path,
    payload_sha256: str,
    *,
    has_legacy_link: bool,
    link_result: Mapping[str, Any],
) -> Optional[int]:
    """Validate uncertain state on non-device upload routes without unlinking before validation (W1-CRASH-03-B)."""
    try:
        flow_reconcile_interrupted_push(flow_mod, out, payload_sha256)
        uncertain = flow_read_uncertain(out)
    except PrivateFileError as exc:
        print(f'SAY: Local upload recovery state could not be verified safely ({exc}). Nothing was sent.')
        return 1
    if uncertain is None:
        return None
    if not getattr(a, 'after_checking', False):
        print(
            "the last upload may already be in the person's 8Hats account; nothing was sent now. Ask them to check their "
            f"Reports page: {flow_mod._app_base()}/dashboard/diagnostics. Only if the file is not there, run "
            + flow_mod._cmd(a.work, out, 'upload', '--after-checking')
        )
        return 1
    legacy_key_uncertain = (
        not has_legacy_link
        and link_result.get('route') == 'key'
        and 'idempotency_key' not in uncertain
        and not (Path(out) / DEVICE_RECOVERY_STATE_FILE).exists()
    )
    if legacy_key_uncertain:
        rec_sha = uncertain.get('sha256')
        if not (isinstance(rec_sha, str) and SHA256_HEX_RE.fullmatch(rec_sha) and rec_sha == payload_sha256):
            print('SAY: ' + COPY['consent_mismatch'])
            return 1
        return None
    _, _, uncertain_err = flow_validate_uncertain_for_retry(out, payload_sha256)
    print('SAY: ' + (uncertain_err or (
        'This computer is no longer connected to 8Hats, so the previous upload cannot be retried safely. '
        'Check Reports before trying again. Nothing was sent.'
    )))
    return 1


def format_unlock_instructions(
    res: UnlockResult,
    *,
    link_say_fn: Optional[Callable[[str, Optional[str], Optional[str]], str]] = None,
    base: Optional[str] = None,
    allow_loopback: Optional[bool] = None,
) -> str:
    """Render full user-facing sign-in/recovery text, strictly validating any connect or replace URL first."""
    eff_base = base if base is not None else APP_ORIGIN
    eff_allow_lb = _is_loopback_origin(eff_base) if allow_loopback is None else bool(allow_loopback)
    parts: List[str] = []
    if res.status in ('awaiting_browser_approval', 'pending') and res.connect_url:
        safe_url = validate_connect_url(
            res.connect_url,
            res.user_code if isinstance(res.user_code, str) else '',
            base=eff_base,
            allow_loopback=eff_allow_lb,
        )
        if res.say and safe_url not in res.say and res.connect_url not in res.say:
            parts.append(res.say)
        if link_say_fn is not None:
            parts.append(link_say_fn(safe_url, res.user_code, res.expires_at))
        else:
            line = f'Open this link in your browser: {safe_url}\nSign in to your 8Hats account and click Allow.'
            if isinstance(res.user_code, str) and DEVICE_USER_CODE_RE.fullmatch(res.user_code):
                line += f'\nVerification code: {res.user_code}'
            parts.append(line)
        return '\n'.join(p for p in parts if p)
    if res.status == 'replace_required' and res.replace_url:
        safe_rep = validate_replace_url({'replace_url': res.replace_url}, base=eff_base, allow_loopback=eff_allow_lb)
        if safe_rep is None:
            raise OriginSecurityError('replace_url is not a valid same-origin /connect?replace=... URL.')
        if res.say and safe_rep in res.say:
            return res.say
        if res.say and res.replace_url not in res.say:
            parts.append(res.say)
        parts.append(_replace_say(safe_rep))
        return '\n'.join(p for p in parts if p)
    return res.say


def flow_record_result(flow_mod: Any, out: Path, code: Optional[str], event: ClassifiedError, rec: Mapping[str, Any]) -> None:
    flow_mod._link_result(
        out, code, route='agent-device',
        error=event.error_code or event.kind,
        kind=event.kind, outcome=event.outcome,
        http_status=event.http_status, retryable=event.retryable,
        before_send=event.before_send, say=rec['say'],
    )


def flow_recovery_session(flow_mod: Any, a: Any, out: Path) -> UnlockSession:
    base = flow_mod._device_base()

    def _transport(method: str, url: str, *, body: Any = None, raw: Optional[bytes] = None,
                   headers: Optional[Mapping[str, str]] = None, secret: Optional[str] = None) -> Tuple[Optional[int], Mapping[str, Any]]:
        kw: Dict[str, Any] = dict(secret=secret, raw=raw, headers=headers)
        if raw is not None:
            kw['content_type'] = 'application/json; charset=utf-8'
        return flow_mod._call(method, url, body=body, **kw)

    def _live_consent_sha() -> Optional[str]:
        share_path = Path(out) / 'diagnostic-share.json'
        try:
            share_sha = hashlib.sha256(share_path.read_bytes()).hexdigest()
        except OSError:
            return None
        prev = flow_mod._try_json(Path(out) / flow_mod.SHARE_PREVIEW_FILE)
        if not isinstance(prev, dict) or prev.get('sha256') != share_sha:
            return None
        offer = flow_mod._offer_answer(out)
        if isinstance(offer, dict) and offer:
            if offer.get('value') != 'yes' or offer.get('sha256') != share_sha:
                return None
        return share_sha

    return UnlockSession(
        _transport, base=base, allow_loopback=_is_loopback_origin(base),
        state_dir=Path(out), verified_root=Path(out).resolve().parent,
        proof_fn=flow_mod._device_proof, device_reader=flow_mod.setup.read_device,
        device_writer=make_r21_device_writer(flow_mod._save_device_token),
        device_clearer=flow_mod._clear_device_token, bind_fn=flow_mod._device_bind,
        consent_checker=_live_consent_sha,
        script_path=flow_mod.HERE / 'checkup.py', work_dir=Path(a.work).resolve(),
        out_dir=Path(out).resolve(), shell=flow_mod.shell_for(a.work),
    )


def flow_device_start(
    flow_mod: Any, out: Path, base: str, payload_obj: Any, *, preview_id: Optional[str] = None, is_reissue: bool = False
) -> Any:
    allow_lb = _is_loopback_origin(base)
    rsha = preview_id or ''
    rstate = flow_load_recovery(flow_mod, out, rsha) if rsha else None
    prev_starts = 0
    if rstate is not None:
        if rstate.get('terminal_state') or rstate.get('start_count', 0) >= 1 + DEFAULT_MAX_REISSUES:
            rstate['terminal_state'] = rstate.get('terminal_state') or 'terminal_expired'
            flow_save_recovery(flow_mod, out, rstate)
            safe_unlink_private(Path(out) / DEVICE_AUTH_FILE)
            return ('terminal', rstate)
        prev_starts = rstate['start_count']
        rstate['start_count'] = prev_starts + 1
        flow_save_recovery(flow_mod, out, rstate)
    meta = flow_mod._device_metadata(payload_obj, preview_id=preview_id)
    status, r = flow_mod._call('POST', base + DEVICE_START_PATH, meta)
    if rstate is not None and status is None and isinstance(r, dict) and r.get('before_send') is True and not is_reissue:
        rstate['start_count'] = prev_starts
        flow_save_recovery(flow_mod, out, rstate)
    if status == 404:
        if rstate is not None:
            rstate['start_count'] = prev_starts
            flow_save_recovery(flow_mod, out, rstate)
        return 'unsupported'
    if status not in (200, 201):
        return ('error', status, r)
    device_code, user_code = r.get('device_code'), r.get('user_code')
    if not (isinstance(device_code, str) and device_code
            and isinstance(user_code, str) and DEVICE_USER_CODE_RE.fullmatch(user_code)):
        return ('error', status, r)
    v_complete, v_uri = r.get('verification_uri_complete'), r.get('verification_uri')
    try:
        if isinstance(v_complete, str) and v_complete:
            url = validate_connect_url(v_complete, user_code, base=base, allow_loopback=allow_lb)
        elif isinstance(v_uri, str) and v_uri:
            validate_verification_uri(v_uri, base=base, allow_loopback=allow_lb)
            url = build_connect_url(user_code, base=base, allow_loopback=allow_lb)
        else:
            return ('error', status, r)
    except OriginSecurityError:
        return ('other_address', status, r)
    expires_in = r.get('expires_in')
    ttl = int(expires_in) if isinstance(expires_in, (int, float)) and expires_in > 0 else DEFAULT_DEVICE_TTL_S
    expiry = dt.datetime.now(dt.timezone.utc) + dt.timedelta(seconds=ttl)
    if isinstance(r.get('expires_at'), str):
        try:
            expiry = min(expiry, dt.datetime.fromisoformat(r['expires_at'].replace('Z', '+00:00')))
        except ValueError:
            pass
    raw_interval = r.get('interval')
    interval = float(raw_interval) if isinstance(raw_interval, (int, float)) and raw_interval > 0 else DEFAULT_POLL_INTERVAL_S
    st = {
        'base': base, 'device_code': device_code, 'user_code': user_code,
        'verification_uri_complete': url, 'interval': interval, 'expires_at': expiry.isoformat(),
        'diagnostic_format': meta['diagnostic_format'], 'names_withheld': meta.get('names_withheld'),
        'approval_sha256': preview_id,
    }
    safe_write_private_json(Path(out) / DEVICE_AUTH_FILE, st, strict_parent=False)
    return ('ok', st)


def flow_device_poll(
    flow_mod: Any, out: Path, base: str, st: Mapping[str, Any], *,
    wait: bool = False, payload_obj: Any = None, approval_sha256: Optional[str] = None,
) -> Tuple[str, Any]:
    live_entry_sha = flow_mod._verified_preview_id(out)
    cur_sha = (
        approval_sha256
        if isinstance(approval_sha256, str) and SHA256_HEX_RE.fullmatch(approval_sha256)
        else live_entry_sha
    )
    saved_sha = st.get('approval_sha256')
    if saved_sha is not None and (not cur_sha or saved_sha != cur_sha or (live_entry_sha is not None and live_entry_sha != cur_sha)):
        return ('consent_mismatch', {'error': 'consent_mismatch'})
    if approval_sha256 is not None and (not cur_sha or live_entry_sha != cur_sha):
        return ('consent_mismatch', {'error': 'consent_mismatch'})
    if isinstance(st.get('verification_uri_complete'), str) and st.get('verification_uri_complete'):
        try:
            validate_connect_url(
                st['verification_uri_complete'],
                st.get('user_code') if isinstance(st.get('user_code'), str) else '',
                base=base,
                allow_loopback=_is_loopback_origin(base),
            )
        except OriginSecurityError:
            return ('other_address', {'error': 'other_address'})
    rsha = cur_sha or ''
    rstate = flow_load_recovery(flow_mod, out, rsha)
    if rstate.get('terminal_state'):
        safe_unlink_private(Path(out) / DEVICE_AUTH_FILE)
        return ('expired', {'error': rstate.get('terminal_error_code') or 'expired_token'})
    had_auth_file = (Path(out) / DEVICE_AUTH_FILE).exists()
    enforce_live_consent = bool(cur_sha or saved_sha is not None or had_auth_file)
    raw_iv = st.get('interval')
    interval = float(raw_iv) if isinstance(raw_iv, (int, float)) and raw_iv > 0 else DEFAULT_POLL_INTERVAL_S
    until = flow_mod.time.monotonic() + min(flow_mod.WAIT_SECONDS, flow_mod._link_remaining(st))

    def _live_offer_ok() -> bool:
        if not enforce_live_consent:
            return True
        if cur_sha or saved_sha is not None:
            live_sha = flow_mod._verified_preview_id(out)
            if not live_sha or (cur_sha and live_sha != cur_sha) or (saved_sha is not None and saved_sha != live_sha):
                return False
        return True

    def _consent_still_valid(cur_auth: Mapping[str, Any]) -> bool:
        if not _live_offer_ok():
            return False
        if enforce_live_consent and had_auth_file:
            live_auth = flow_mod._device_auth_state(out)
            if (
                not isinstance(live_auth, dict)
                or live_auth.get('device_code') != cur_auth.get('device_code')
                or (cur_sha and live_auth.get('approval_sha256') != cur_sha)
            ):
                return False
        return True

    def _on_expiry(err_code: str) -> Tuple[str, Any]:
        live_sha = flow_mod._verified_preview_id(out)
        if not live_sha or (saved_sha is not None and saved_sha != live_sha) or (cur_sha and live_sha != cur_sha):
            return ('consent_mismatch', {'error': 'consent_mismatch'})
        if not rstate.get('push_started') and rstate['reissue_count'] < DEFAULT_MAX_REISSUES:
            rstate['reissue_count'] += 1
            flow_save_recovery(flow_mod, out, rstate)
            safe_unlink_private(Path(out) / DEVICE_AUTH_FILE)
            reissued = flow_mod._device_start(out, base, payload_obj or {}, preview_id=live_sha, is_reissue=True)
            if isinstance(reissued, tuple) and reissued[0] == 'ok':
                return ('reissued', reissued[1])
            return ('expired', {'error': err_code})
        rstate['terminal_state'] = 'terminal_expired'
        rstate['terminal_error_code'] = err_code
        flow_save_recovery(flow_mod, out, rstate)
        safe_unlink_private(Path(out) / DEVICE_AUTH_FILE)
        return ('expired', {'error': err_code})

    cur = dict(st)
    while True:
        # W1-CONSENT-01: revalidate live consent, pending auth file, and recovery state BEFORE each poll (after sleep).
        if not _consent_still_valid(cur):
            return ('consent_mismatch', {'error': 'consent_mismatch'})
        rstate = flow_load_recovery(flow_mod, out, rsha)
        if rstate.get('terminal_state'):
            safe_unlink_private(Path(out) / DEVICE_AUTH_FILE)
            return ('expired', {'error': rstate.get('terminal_error_code') or 'expired_token'})
        if flow_mod._link_remaining(cur) <= 0:
            return _on_expiry('expired_token')
        status, r = flow_mod._call('POST', base + DEVICE_TOKEN_PATH, {'device_code': cur['device_code']})
        if status == 200:
            if not _consent_still_valid(cur):
                return ('consent_mismatch', {'error': 'consent_mismatch'})
            token = r.get('access_token')
            if _valid_device_token(token):
                flow_mod._save_device_token(base, token, scopes=r.get('scopes'), device_id=r.get('device_id'),
                                            account_salt=r.get('account_salt'))
                safe_unlink_private(Path(out) / DEVICE_AUTH_FILE)
                bound, info = flow_mod._device_bind(base, token)
                if not _live_offer_ok():
                    return ('consent_mismatch', {'error': 'consent_mismatch'})
                return ('approved', token) if bound == 'bound' else (bound, info)
            return ('error', {'status': status, **r})
        err = r.get('error') if isinstance(r, dict) else None
        if status == 400 and err in ('authorization_pending', 'slow_down'):
            if not _consent_still_valid(cur):
                return ('consent_mismatch', {'error': 'consent_mismatch'})
            if err == 'slow_down':
                interval += SLOW_DOWN_INCREMENT_S
                cur = dict(cur, interval=interval)
                safe_write_private_json(Path(out) / DEVICE_AUTH_FILE, cur, strict_parent=False)
            left = until - flow_mod.time.monotonic()
            if not (wait and left >= interval and flow_mod._link_remaining(cur) >= interval):
                return ('pending', r)
            flow_mod.time.sleep(interval)
            continue
        if status == 400 and err == 'access_denied':
            rstate.update(terminal_state='terminal_cancelled', terminal_error_code='access_denied')
            flow_save_recovery(flow_mod, out, rstate)
            safe_unlink_private(Path(out) / DEVICE_AUTH_FILE)
            return ('denied', r)
        if status in (400, 410) and err in ('expired_token', 'expired'):
            return _on_expiry(err)
        if status == 400 and err == 'invalid_grant':
            rstate.update(terminal_state='terminal_invalid_grant', terminal_error_code='invalid_grant')
            flow_save_recovery(flow_mod, out, rstate)
            safe_unlink_private(Path(out) / DEVICE_AUTH_FILE)
            return ('invalid_grant', r)
        if status == 403 and err == 'device_limit_reached':
            rstate.update(terminal_state='terminal_device_limit', terminal_error_code='device_limit_reached')
            flow_save_recovery(flow_mod, out, rstate)
            safe_unlink_private(Path(out) / DEVICE_AUTH_FILE)
            return ('limit_reached', r)
        return ('error', {'status': status, **(r if isinstance(r, dict) else {})})


def flow_replace_wait(flow_mod: Any, a: Any, out: Path, st: Mapping[str, Any], *, first: bool = False) -> int:
    base = flow_mod._device_base()
    if st['base'] != base:
        raise SystemExit(f'the sign-in was made for {st["base"]}, not {base}: run link again')
    cur_sha = flow_mod._verified_preview_id(out)
    if not cur_sha or st.get('approval_sha256') != cur_sha:
        print('SAY: ' + COPY['consent_mismatch'])
        return 1
    # W1-RESUME-04: validate saved replace URL before printing or sending any outbound request.
    url = validate_replace_url({'replace_url': st.get('url')}, base=base, allow_loopback=_is_loopback_origin(base))
    if url is None:
        print('SAY: ' + COPY['foreign_host_rejected'])
        return 1
    # W1-IO-06: load and validate device-recovery.json BEFORE making any outbound _device_bind() call.
    rsha = cur_sha
    rstate = flow_load_recovery(flow_mod, out, rsha)
    code = st.get('user_code')
    if rstate.get('terminal_state'):
        safe_unlink_private(Path(out) / DEVICE_REPLACE_FILE)
        print('SAY: ' + COPY['expired_code_exhausted'])
        return 1
    if rstate.get('device_bound'):
        safe_unlink_private(Path(out) / DEVICE_REPLACE_FILE)
        print(f'allowed: the old computer was replaced and this one is registered. Run {flow_mod._cmd(a.work, out, "upload")}')
        flow_mod._print_next_steps(base)
        flow_mod._link_result(out, code, state='allowed', route='agent-device')
        return 0
    rec = flow_mod.setup.read_device()
    token = rec.get('token') if isinstance(rec, dict) and rec.get('origin') == base else None
    wait = bool(getattr(a, 'wait', False))
    until = flow_mod.time.monotonic() + flow_mod.WAIT_SECONDS
    had_replace_file = (Path(out) / DEVICE_REPLACE_FILE).exists()
    def _replace_consent_ok() -> bool:
        live_sha = flow_mod._verified_preview_id(out)
        if not live_sha or live_sha != cur_sha or st.get('approval_sha256') != live_sha:
            return False
        if had_replace_file:
            live_rep = flow_mod._replace_state(out)
            if (
                not isinstance(live_rep, dict)
                or live_rep.get('approval_sha256') != cur_sha
                or live_rep.get('url') != url
            ):
                return False
        return True

    if first:
        print(flow_mod.replace_say(url))
    while True:
        # W1-CONSENT-01 & W1-IO-06: revalidate live consent, pending replace file, and recovery state on every iteration.
        if not _replace_consent_ok():
            print('SAY: ' + COPY['consent_mismatch'])
            return 1
        rstate = flow_load_recovery(flow_mod, out, rsha)
        if rstate.get('terminal_state'):
            safe_unlink_private(Path(out) / DEVICE_REPLACE_FILE)
            print('SAY: ' + COPY['expired_code_exhausted'])
            return 1
        if first:
            outcome, info, first = 'replace_required', url, False
        elif not _valid_device_token(token):
            outcome, info = 'failed', {'error': 'device_file'}
        else:
            outcome, info = flow_mod._device_bind(base, token)
            # W1-CONSENT-01: revalidate live consent and pending replace state after in-flight /bind.
            if not _replace_consent_ok():
                print('SAY: ' + COPY['consent_mismatch'])
                return 1
        if outcome == 'bound':
            rstate = flow_load_recovery(flow_mod, out, rsha)
            rstate['device_bound'] = True
            flow_save_recovery(flow_mod, out, rstate)
            safe_unlink_private(Path(out) / DEVICE_REPLACE_FILE)
            print(f'allowed: the old computer was replaced and this one is registered. Run {flow_mod._cmd(a.work, out, "upload")}')
            flow_mod._print_next_steps(base)
            flow_mod._link_result(out, code, state='allowed', route='agent-device')
            return 0
        if outcome != 'replace_required':
            rstate = flow_load_recovery(flow_mod, out, rsha)
            rstate['terminal_state'] = 'terminal_bind_failed'
            flow_save_recovery(flow_mod, out, rstate)
            safe_unlink_private(Path(out) / DEVICE_REPLACE_FILE)
            print('SAY: I could not connect this computer. Shall I try again?\nAGENT: Run link again only with approval.')
            bstatus = info.get('status') if isinstance(info, dict) else None
            flow_mod._link_result(out, code, error='bind_failed', route='agent-device', **flow_mod._http_error_fields(bstatus, info))
            return 1
        if flow_mod._replace_left(st) <= 0:
            rstate = flow_load_recovery(flow_mod, out, rsha)
            rstate['terminal_state'] = 'terminal_replace_expired'
            flow_save_recovery(flow_mod, out, rstate)
            safe_unlink_private(Path(out) / DEVICE_REPLACE_FILE)
            flow_mod._rr('upload', a.work, 'replace_pending')
            flow_mod._print_upload_message(
                'the old computer was not replaced within 10 minutes, so nothing was sent. The report stays '
                'on this computer. ' + flow_mod.OTHER_WAYS, out,
            )
            flow_mod._link_result(out, code, error='replace_pending', route='agent-device')
            return 1
        left = until - flow_mod.time.monotonic()
        if not (wait and left >= flow_mod.REPLACE_STEP and flow_mod._replace_left(st) >= flow_mod.REPLACE_STEP):
            print(f'waiting: the person has not clicked Replace on {url} yet. Repeat link --wait within the 10 minutes; '
                  'do not ask them and do not end your turn: their click is detected here.')
            flow_mod._link_result(out, code, state='replace_waiting', route='agent-device')
            return 0
        flow_mod.time.sleep(flow_mod.REPLACE_STEP)


def flow_reconcile_interrupted_push(flow_mod: Any, out: Path, payload_sha256: str) -> Dict[str, Any]:
    raw_rstate = _flow_read_recovery_doc(out)
    rstate = _merge_recovery_state(raw_rstate, payload_sha256)
    if isinstance(raw_rstate, dict) and raw_rstate.get('push_started') is True and not raw_rstate.get('push_resolved', False):
        existing_uncertain = flow_read_uncertain(out)
        if existing_uncertain is None:
            sha = raw_rstate.get('approval_sha256') or payload_sha256
            push_key = raw_rstate.get('push_idempotency_key')
            if not (isinstance(push_key, str) and push_key):
                key_doc = safe_read_private_json(
                    Path(out) / DEVICE_PUSH_KEY_FILE, require_private_mode=True, strict_parent=False
                )
                if isinstance(key_doc, dict) and key_doc.get('sha256') == sha and isinstance(key_doc.get('key'), str):
                    push_key = key_doc['key']
            flow_write_uncertain(out, {
                'at': raw_rstate.get('push_started_at') or _utc_iso(time.time()),
                'sha256': sha,
                'idempotency_key': push_key,
                'reason': 'interrupted_push',
            })
            flow_mod._link_result(out, None, route='agent-device', error='uncertain')
    return rstate


def flow_handle_upload_error(
    flow_mod: Any, a: Any, out: Path, base: str, status: Optional[int], r: Any,
    payload_sha256: str, push_key: str, obj: Mapping[str, Any], rstate: Dict[str, Any],
) -> int:
    allow_lb = _is_loopback_origin(base)
    resp_map = r if isinstance(r, dict) else {}
    ev = classify_upload_error(
        status, resp_map, before_send=bool(resp_map.get('before_send')),
        reissue_count=rstate.get('reissue_count', 0), env=os.environ,
    )
    scmd = None
    if ev.kind == 'sandbox_network_blocked' and ev.before_send:
        scmd = format_sandbox_command(
            flow_mod.HERE / 'checkup.py', Path(a.work).resolve(), out,
            shell=flow_mod.shell_for(a.work), before_send=True,
        )
    rec = format_recovery_message(ev, base=base, sandbox_command=scmd, allow_loopback=allow_lb)
    if ev.persist_uncertain:
        flow_write_uncertain(out, {
            'at': _utc_iso(time.time()), 'sha256': payload_sha256,
            'idempotency_key': push_key, **flow_mod._ver(obj.get('tool_version')),
        })
        flow_mod._link_result(out, None, route='agent-device', error='uncertain', say=rec['say'])
        print(f"SAY: {rec['say']}\nAGENT: Upload outcome unknown. Do not resend. Run next to ask the person to check Reports.")
        return 1
    rstate['push_started'] = False
    rstate['push_resolved'] = True
    if ev.requires_fresh_file_consent:
        rstate['requires_fresh_file_consent'] = True
    flow_save_recovery(flow_mod, out, rstate)
    print(f"SAY: {rec['say']}\nAGENT: {rec['do']}")
    if rec['sandbox_command']:
        print(rec['sandbox_command'])
    flow_record_result(flow_mod, out, None, ev, rec)
    return 1


def flow_start_error(flow_mod: Any, a: Any, out: Path, base: str, status: Optional[int], r: Any) -> int:
    resp_map = r if isinstance(r, dict) else {}
    ev = classify_link_error(status, resp_map, phase='start', before_send=bool(resp_map.get('before_send')))
    scmd = None
    if ev.kind == 'sandbox_network_blocked' and ev.before_send:
        scmd = format_sandbox_command(
            flow_mod.HERE / 'checkup.py', Path(a.work).resolve(), out,
            shell=flow_mod.shell_for(a.work), before_send=True,
        )
    rec = format_recovery_message(ev, base=base, sandbox_command=scmd, allow_loopback=_is_loopback_origin(base))
    print(f"SAY: {rec['say']}\nAGENT: {rec['do']}")
    if rec['sandbox_command']:
        print(rec['sandbox_command'])
    flow_record_result(flow_mod, out, None, ev, rec)
    return 1


def flow_resume_upload(flow_mod: Any, a: Any) -> int:
    import argparse as _argparse
    out = Path(a.out).resolve()
    pkg = flow_mod._try_json(out / 'diagnostic-package.json')
    if isinstance(pkg, dict) and pkg.get('_local_only'):
        raise SystemExit(flow_mod.UPLOAD_HOLD if pkg['_local_only'] == 'other' else flow_mod.LOCAL_ONLY)
    if isinstance(pkg, dict) and pkg.get('run_kind') == 'health_check':
        raise SystemExit('Submit the approved health-check file through Base.')
    if flow_mod.upload_hold(a.work):
        raise SystemExit(flow_mod.UPLOAD_HOLD)
    preview_args = _argparse.Namespace(work=a.work, out=str(out), lang='en', preview=True)
    if flow_mod.cmd_share_check(preview_args) != 0:
        return 1
    prev = flow_mod._try_json(out / flow_mod.SHARE_PREVIEW_FILE) or {}
    preview_id = prev.get('sha256')
    if not (isinstance(preview_id, str) and SHA256_HEX_RE.fullmatch(preview_id)):
        raise SystemExit('No valid preview was produced. Nothing was sent.')
    try:
        reply = input(COPY['upload_question'] + ' [y/N]: ').strip().lower()
    except EOFError:
        reply = ''
    if reply not in ('y', 'yes'):
        print(COPY['cancelled'])
        return 1
    data = (out / 'diagnostic-share.json').read_bytes()
    consent = ConsentRecord(
        decision='yes', preview_sha256=preview_id,
        recorded_at=dt.datetime.now(dt.timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ'),
    )
    base = flow_mod._device_base()
    try:
        res = flow_recovery_session(flow_mod, a, out).run(
            data, consent, pkg=pkg, opencode_upload=flow_mod.setup.OPENCODE_UPLOAD,
            wait=True, after_checking=bool(getattr(a, 'after_checking', False)),
        )
        output = format_unlock_instructions(
            res, link_say_fn=flow_mod.link_say, base=base, allow_loopback=_is_loopback_origin(base),
        )
    except OriginSecurityError:
        print('SAY: ' + COPY['foreign_host_rejected'])
        return 1
    except PrivateFileError as exc:
        print(f'SAY: Local upload recovery state could not be verified safely ({exc}). Nothing was sent.')
        return 1
    if output:
        print(output)
    if res.status in ('uploaded', 'already_uploaded'):
        flow_mod.refresh_uploaded_report(out, a.work)
        import steps
        steps.write_next_steps(out)
        return 0
    return 0 if res.status in ('awaiting_browser_approval', 'pending', 'replace_required') else 1
