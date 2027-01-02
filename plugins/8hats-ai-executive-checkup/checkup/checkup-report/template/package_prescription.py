"""Wave 2: Finding-matched 8Hats Base & Package prescription card.

Standalone Python 3.9+ stdlib-only drop-in helper for Checkup Short reports.
- Read-only Place 1 local receipt inspection using full root-to-leaf
  O_NOFOLLOW + dir_fd traversal from '/' (never writes, never follows symlinks
  anywhere in the path, rejects hardlinks on POSIX, enforces sibling
  transaction guards and 256 KiB cap).
- Strictly closed Cabinet #51701 URL allowlist:
  https://app.8hats.ai/dashboard/packages?from=checkup&finding=<4-enum>&surface=<local|cabinet>
- Exact SPEC-wave2 finding mapping, installed-state fallback/suppression, and
  verbatim copy. Zero scripts, zero beacons, zero PII, zero filesystem paths.
- Local-only (OpenCode-only, OPENCODE_UPLOAD=False) compatibility: the card
  uploads nothing and sends zero network traffic on report open, so reliable
  local-only runs may render the optional non-upload prescription card without
  weakening OPENCODE_UPLOAD=False.
"""
from collections.abc import Mapping
import html
import json
import os
from pathlib import Path
import stat
from typing import Any, Dict, NamedTuple, Optional, Sequence, Tuple, Union
from urllib.parse import parse_qsl, urlsplit

MAX_RECEIPT_BYTES = 256 * 1024

BASE_RECEIPT_PARTS = ('.local', 'state', 'agent-system', 'installed.json')
BASE_BLOCKER = 'pending.json'

COACH_RECEIPT_PARTS = ('.8hats-packages', 'state', 'receipt.json')
COACH_BLOCKER = 'undo.json'

COACH_NOTE_PATHS = (
    ('.8hats-packages', 'practice-note.md'),
    ('ai-workspace', '.agent-context', 'practice-note.md'),
)
COACH_LAYER1_PREFIX = '- Layer: 1 done'

PACKAGES_SCHEME = 'https'
PACKAGES_HOST = 'app.8hats.ai'
PACKAGES_PATH = '/dashboard/packages'
PACKAGES_BASE_URL = f'{PACKAGES_SCHEME}://{PACKAGES_HOST}{PACKAGES_PATH}'
PACKAGES_FROM = 'checkup'

ALLOWED_FINDINGS = ('no_proof', 'sent_back', 'stops', 'finish')
ALLOWED_SURFACES = ('local', 'cabinet')

RETURNED_ADVICE_IDS = (
    'facts',
    'goal',
    'check',
    'sources',
    'style',
    'setup',
    'rewrites',
    'mixed',
)

MIN_PATTERN_COUNT = 2
MIN_STOPS_REQUESTS = 20

ACTION_LABEL = 'View recommended package'
CARD_KICKER = 'Make this fix automatic across future chats'
CABINET_BADGE = 'Recommended from your Checkup finding'

# Verbatim Wave 2 copy table (with Round-2 persona refinements): state -> (heading, sentence, has_action)
COPY = {
    'proof': (
        '8Hats Base',
        'Set a standing rule to show a check before calling work done.',
        True,
    ),
    'review': (
        'Practice Coach',
        'Practice asking for evidence before you accept a result.',
        True,
    ),
    'back': (
        'Practice Coach',
        'Practice describing what a finished task should look like.',
        True,
    ),
    'first': (
        'Practice Coach',
        'Say \u201cpractice\u201d in your AI coding chat to start your first round.',
        False,
    ),
    'done': (
        'Practice Coach',
        'Try your saved Practice Coach rule on the next task and check the result.',
        False,
    ),
    'run': (
        '8Hats Base',
        'Set a rule for when your AI agent can continue on its own.',
        True,
    ),
    'scope': (
        '8Hats Base',
        'Review your 8Hats Base permission rules for when your AI should pause.',
        False,
    ),
    'close': (
        '8Hats Base + Pit Crew',
        'Set a completion rule in Base, then review unfinished work with Pit Crew.',
        True,
    ),
    'pit': (
        'Pit Crew',
        'Review what still needs to happen before you close a task.',
        True,
    ),
}


class InstalledState(NamedTuple):
    """Locally or server-verified package state.

    coach_layer1_done:
      - True: Practice Coach Layer 1 completion note verified.
      - False: Practice Coach verified and local absence of Layer 1 completion
        note verified (selects 'first').
      - None (safe default): Practice Coach absent, or Practice Coach verified
        with unknown/unreadable Layer 1 status (e.g. Cabinet or ambiguous local
        note read); training instructions ('first'/'done') MUST be omitted.
    """

    base: bool = False
    coach: bool = False
    coach_layer1_done: Optional[bool] = None


class Prescription(NamedTuple):
    """Resolved optional next step for a qualifying Checkup finding."""

    state: str
    finding: str
    surface: str
    heading: str
    sentence: str
    action_label: Optional[str]
    href: Optional[str]


def _valid_part(part: Any) -> bool:
    return (
        type(part) is str
        and bool(part)
        and part not in ('.', '..')
        and '/' not in part
        and '\\' not in part
        and '\x00' not in part
    )


def _blocker_absent(dir_fd: int, blocker: Optional[str]) -> bool:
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


def _root_walk_parts(root: Union[str, Path]) -> Optional[Tuple[str, ...]]:
    """Return validated POSIX components from '/' to root without following symlinks."""
    try:
        root_str = os.fspath(root)
    except TypeError:
        return None
    if not isinstance(root_str, str) or not root_str or '\x00' in root_str:
        return None
    if root_str.startswith('//'):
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
        cwd_parts = tuple(seg for seg in cwd.split('/') if seg)
        parts = cwd_parts + rel_parts

    if not all(_valid_part(p) for p in parts):
        return None
    return parts


def _read_confined_status(
    root: Union[str, Path],
    rel_parts: Sequence[str],
    *,
    blocker: Optional[str] = None,
    max_bytes: int = MAX_RECEIPT_BYTES,
) -> Tuple[str, Optional[str]]:
    """Read a regular UTF-8 file relative to root using root-to-leaf O_NOFOLLOW + dir_fd.

    Walks from POSIX '/' through every ancestor of root and every relative
    directory to the leaf file with O_NOFOLLOW | O_DIRECTORY | O_CLOEXEC.
    Returns ('ok', text), ('missing', None) when a relative path component below
    root does not exist, or ('error', None) on any symlink, permission, size,
    hardlink, blocker, non-regular file, or UTF-8 failure.
    """
    if not rel_parts or not all(_valid_part(p) for p in rel_parts):
        return ('error', None)
    if type(max_bytes) is not int or max_bytes <= 0:
        return ('error', None)
    if os.name != 'posix':
        return ('error', None)

    root_parts = _root_walk_parts(root)
    if root_parts is None:
        return ('error', None)

    dir_flags = (
        os.O_RDONLY
        | getattr(os, 'O_DIRECTORY', 0)
        | getattr(os, 'O_NOFOLLOW', 0)
        | getattr(os, 'O_CLOEXEC', 0)
    )
    file_flags = (
        os.O_RDONLY
        | getattr(os, 'O_NOFOLLOW', 0)
        | getattr(os, 'O_NONBLOCK', 0)
        | getattr(os, 'O_CLOEXEC', 0)
    )

    cur_fd = -1
    file_fd = -1
    try:
        cur_fd = os.open('/', dir_flags)
        if not stat.S_ISDIR(os.fstat(cur_fd).st_mode):
            return ('error', None)

        for part in root_parts:
            next_fd = os.open(part, dir_flags, dir_fd=cur_fd)
            os.close(cur_fd)
            cur_fd = next_fd
            if not stat.S_ISDIR(os.fstat(cur_fd).st_mode):
                return ('error', None)

        for part in rel_parts[:-1]:
            try:
                next_fd = os.open(part, dir_flags, dir_fd=cur_fd)
            except FileNotFoundError:
                return ('missing', None)
            os.close(cur_fd)
            cur_fd = next_fd
            if not stat.S_ISDIR(os.fstat(cur_fd).st_mode):
                return ('error', None)

        if not _blocker_absent(cur_fd, blocker):
            return ('error', None)

        try:
            file_fd = os.open(rel_parts[-1], file_flags, dir_fd=cur_fd)
        except FileNotFoundError:
            return ('missing', None)

        info = os.fstat(file_fd)
        if not stat.S_ISREG(info.st_mode):
            return ('error', None)
        if info.st_nlink != 1:
            return ('error', None)
        if info.st_size > max_bytes:
            return ('error', None)

        owned_fd = file_fd
        file_fd = -1
        with os.fdopen(owned_fd, 'rb') as stream:
            raw = stream.read(max_bytes + 1)

        if len(raw) > max_bytes:
            return ('error', None)
        if not _blocker_absent(cur_fd, blocker):
            return ('error', None)
        return ('ok', raw.decode('utf-8'))
    except (OSError, UnicodeError, ValueError):
        return ('error', None)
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


def _read_confined_text(
    root: Union[str, Path],
    rel_parts: Sequence[str],
    *,
    blocker: Optional[str] = None,
    max_bytes: int = MAX_RECEIPT_BYTES,
) -> Optional[str]:
    """Read a regular UTF-8 file relative to root using root-to-leaf O_NOFOLLOW + dir_fd."""
    status, text = _read_confined_status(
        root,
        rel_parts,
        blocker=blocker,
        max_bytes=max_bytes,
    )
    return text if status == 'ok' else None


def _read_receipt(
    root: Union[str, Path],
    rel_parts: Sequence[str],
    blocker: str,
) -> Dict[str, Any]:
    text = _read_confined_text(root, rel_parts, blocker=blocker)
    if text is None:
        return {}
    try:
        doc = json.loads(text)
    except (ValueError, RecursionError):
        return {}
    if isinstance(doc, dict) and type(doc.get('format')) is int and doc['format'] == 1:
        return doc
    return {}


def _has_version(doc: Any) -> bool:
    return (
        isinstance(doc, dict)
        and type(doc.get('version')) is str
        and bool(doc['version'].strip())
    )


def detect_installed_state(home: Optional[Union[str, Path]] = None) -> InstalledState:
    """Inspect Place 1 local receipts read-only. Never writes or leaks paths.

    Call ONLY for local report rendering; never call on Cabinet server home.
    """
    try:
        root = Path.home() if home is None else Path(home)
    except (OSError, RuntimeError, TypeError, ValueError):
        return InstalledState()

    base_doc = _read_receipt(root, BASE_RECEIPT_PARTS, BASE_BLOCKER)
    base_installed = _has_version(base_doc) and isinstance(base_doc.get('targets'), dict)

    coach_doc = _read_receipt(root, COACH_RECEIPT_PARTS, COACH_BLOCKER)
    packages = coach_doc.get('packages')
    coach_installed = isinstance(packages, dict) and _has_version(packages.get('practice-coach'))

    layer1_done: Optional[bool] = None
    if coach_installed:
        note_error = False
        for note_parts in COACH_NOTE_PATHS:
            status, note_text = _read_confined_status(root, note_parts)
            if status == 'ok' and note_text is not None:
                if any(
                    line.startswith(COACH_LAYER1_PREFIX)
                    for line in note_text.splitlines()
                ):
                    layer1_done = True
                    break
            elif status == 'error':
                note_error = True
        if layer1_done is None and not note_error:
            layer1_done = False

    return InstalledState(
        base=base_installed,
        coach=coach_installed,
        coach_layer1_done=layer1_done,
    )


def build_packages_url(finding: Any, surface: Any) -> Optional[str]:
    """Build the strict #51701 Packages URL from closed allowlists only."""
    if type(finding) is not str or type(surface) is not str:
        return None
    if finding not in ALLOWED_FINDINGS or surface not in ALLOWED_SURFACES:
        return None
    return f'{PACKAGES_BASE_URL}?from={PACKAGES_FROM}&finding={finding}&surface={surface}'


def validate_packages_url(url: Any) -> Optional[Tuple[str, str]]:
    """Validate a #51701 Packages URL strictly; return (finding, surface) or None."""
    if (
        type(url) is not str
        or not url
        or any(ch.isspace() or ord(ch) < 32 or ord(ch) == 127 for ch in url)
    ):
        return None
    try:
        parts = urlsplit(url)
    except ValueError:
        return None
    if (
        parts.scheme != PACKAGES_SCHEME
        or parts.netloc != PACKAGES_HOST
        or parts.path != PACKAGES_PATH
        or parts.fragment != ''
        or parts.username is not None
        or parts.password is not None
    ):
        return None
    pairs = parse_qsl(parts.query, keep_blank_values=True, strict_parsing=False)
    if len(pairs) != 3:
        return None
    seen = {}
    for key, val in pairs:
        if key in seen:
            return None
        seen[key] = val
    if set(seen.keys()) != {'from', 'finding', 'surface'}:
        return None
    if seen['from'] != PACKAGES_FROM:
        return None
    finding, surface = seen['finding'], seen['surface']
    if finding not in ALLOWED_FINDINGS or surface not in ALLOWED_SURFACES:
        return None
    if url != build_packages_url(finding, surface):
        return None
    return (finding, surface)


def is_report_reliable(
    report_data: Any,
    fx: Any,
    *,
    setup_only: bool = False,
    empty_window: bool = False,
) -> bool:
    """SPEC-wave2 pre-normalize reliability predicate. Fails closed on missing evidence."""
    if setup_only is not False or empty_window is not False:
        return False
    if not isinstance(report_data, Mapping) or not isinstance(fx, Mapping):
        return False

    # Require explicit non-sample, non-partial report flags and clean fx flags.
    if report_data.get('ex') is not False or report_data.get('partial') is not False:
        return False
    if any(
        report_data.get(key) is not None and report_data.get(key) is not False
        for key in (
            'sample',
            'untested',
            'setup_only',
            'empty_window',
            'labelled_in_part',
            'drift',
            'partial_history',
        )
    ):
        return False
    if fx.get('partial') is not False or fx.get('withheld') is not False:
        return False

    limits = fx.get('limits')
    if (
        not isinstance(limits, Mapping)
        or limits.get('part') is not False
        or limits.get('labels') is not False
    ):
        return False

    if 'label_state' in report_data and report_data['label_state'] is not None:
        if report_data['label_state'] != 'checked':
            return False

    if 'labelling_check' in report_data and report_data['labelling_check'] is not None:
        check = report_data['labelling_check']
        if not isinstance(check, Mapping) or check.get('passed') is not True:
            return False

    coverage_verified = False

    has_read = 'read' in report_data and report_data['read'] is not None
    has_eligible = 'eligible' in report_data and report_data['eligible'] is not None
    if has_read != has_eligible:
        return False
    if has_read and has_eligible:
        read_n = report_data['read']
        eligible_n = report_data['eligible']
        if (
            type(read_n) is not int
            or type(eligible_n) is not int
            or eligible_n <= 0
            or read_n != eligible_n
        ):
            return False
        coverage_verified = True

    if 'short_page_v1' in report_data:
        short_page = report_data['short_page_v1']
        if not isinstance(short_page, Mapping):
            return False
        cw = short_page.get('counts_withheld')
        if cw is not None and cw is not False:
            return False
        sp_limits = short_page.get('limits')
        if (
            not isinstance(sp_limits, Mapping)
            or sp_limits.get('part') is not False
            or sp_limits.get('labels') is not False
        ):
            return False
        coverage_verified = True

    if 'agent_activity_v2' in report_data:
        activity = report_data['agent_activity_v2']
        if not isinstance(activity, Mapping):
            return False
        if (
            activity.get('activity_coverage') != 'complete'
            or activity.get('jobs_coverage') != 'complete'
        ):
            return False
        coverage_verified = True

    if 'all_tasks_v1' in report_data:
        all_tasks = report_data['all_tasks_v1']
        if not isinstance(all_tasks, Mapping) or all_tasks.get('coverage') != 'complete':
            return False
        coverage_verified = True

    return coverage_verified


def normalize_finding(case: Any, advice: Any, *, reliable: bool = True) -> Optional[str]:
    """Map an existing short_view winner (case, advice) to the 4-enum finding or None.

    Never re-ranks problems or inspects headline text; fails closed on missing,
    inconsistent, single-occurrence, or unreliable evidence.
    """
    if reliable is not True:
        return None
    if type(case) is not str or not isinstance(advice, Mapping):
        return None
    if advice.get('named') is not True:
        return None

    advice_id = advice.get('id')
    if type(advice_id) is not str:
        return None

    reading = advice.get('reading')
    if not isinstance(reading, Mapping):
        return None
    n = reading.get('n')
    total = reading.get('total')
    if type(n) is not int or type(total) is not int:
        return None
    if n < 0 or total <= 0 or n > total:
        return None

    if case == 'gap' and advice_id == 'proof':
        return 'no_proof' if n >= MIN_PATTERN_COUNT else None

    if case == 'problem':
        if advice_id in RETURNED_ADVICE_IDS:
            return 'sent_back' if n >= MIN_PATTERN_COUNT and 4 * n >= total else None
        if advice_id == 'finish':
            return 'finish' if n >= MIN_PATTERN_COUNT and 4 * n >= total else None
        if advice_id == 'stops':
            return 'stops' if total >= MIN_STOPS_REQUESTS and 5 * n < total else None

    return None


def resolve_prescription(
    finding: Any,
    surface: Any = 'local',
    installed_state: Optional[InstalledState] = None,
    *,
    eligible: bool = True,
) -> Optional[Prescription]:
    """Resolve the single finding-matched prescription or None when suppressed."""
    if eligible is not True:
        return None
    href = build_packages_url(finding, surface)
    if href is None:
        return None

    if installed_state is None:
        state = InstalledState()
    elif isinstance(installed_state, InstalledState):
        state = installed_state
    else:
        return None

    if (
        type(state.base) is not bool
        or type(state.coach) is not bool
        or (state.coach_layer1_done is not None and type(state.coach_layer1_done) is not bool)
    ):
        return None

    if finding == 'stops':
        key = 'scope' if state.base else 'run'
    elif finding == 'finish':
        key = 'pit' if state.base else 'close'
    elif finding == 'no_proof':
        if not state.base:
            key = 'proof'
        elif state.coach:
            if state.coach_layer1_done is None:
                return None
            key = 'done' if state.coach_layer1_done else 'first'
        else:
            key = 'review'
    elif finding == 'sent_back':
        if state.coach:
            if state.coach_layer1_done is None:
                return None
            key = 'done' if state.coach_layer1_done else 'first'
        else:
            key = 'back'
    else:
        return None

    heading, sentence, has_action = COPY[key]
    return Prescription(
        state=key,
        finding=finding,
        surface=surface,
        heading=heading,
        sentence=sentence,
        action_label=ACTION_LABEL if has_action else None,
        href=href if has_action else None,
    )


def render_prescription_card(
    prescription: Optional[Prescription] = None,
    *,
    finding: Any = None,
    surface: Any = 'local',
    installed_state: Optional[InstalledState] = None,
    eligible: bool = True,
) -> str:
    """Render the escaped HTML <aside> placed below the free prompt inside fix().

    Returns '' (no empty container) when suppressed or invalid. Contains zero
    scripts, zero beacons, zero images, zero prices, and zero filesystem paths.
    """
    if prescription is None and finding is not None:
        prescription = resolve_prescription(
            finding,
            surface,
            installed_state,
            eligible=eligible,
        )
    if prescription is None or not isinstance(prescription, Prescription):
        return ''
    if prescription.state not in COPY:
        return ''

    expected_heading, expected_sentence, expected_action = COPY[prescription.state]
    if prescription.heading != expected_heading or prescription.sentence != expected_sentence:
        return ''

    action_html = ''
    kicker_html = ''
    if expected_action:
        expected_href = build_packages_url(prescription.finding, prescription.surface)
        if (
            expected_href is None
            or prescription.href != expected_href
            or prescription.action_label != ACTION_LABEL
        ):
            return ''
        kicker_html = f'<p class="prescription-kicker">{html.escape(CARD_KICKER, quote=True)}</p>'
        action_html = (
            '<p class="mt8">'
            f'<a class="quiet" rel="noreferrer noopener" href="{html.escape(expected_href, quote=True)}">'
            f'{html.escape(ACTION_LABEL, quote=True)}</a></p>'
        )
    elif prescription.href is not None or prescription.action_label is not None:
        return ''

    return (
        '<aside class="mt16 prescription" aria-label="Optional next step">'
        f'{kicker_html}'
        f'<h4>{html.escape(expected_heading, quote=True)}</h4>'
        f'<p class="mt8">{html.escape(expected_sentence, quote=True)}</p>'
        f'{action_html}'
        '</aside>'
    )


def render_for_report(
    report_data: Any,
    case: Any,
    fx: Any,
    *,
    surface: Any = 'local',
    installed_state: Optional[InstalledState] = None,
    home: Optional[Union[str, Path]] = None,
    setup_only: bool = False,
    empty_window: bool = False,
) -> str:
    """Single-call Short-report hook for short_view.py.

    Never reads local home when surface == 'cabinet'. For surface == 'local',
    inspects Place 1 receipts once only when the finding is eligible and
    installed_state was not supplied by the caller.
    """
    if type(surface) is not str or surface not in ALLOWED_SURFACES:
        return ''
    reliable = is_report_reliable(
        report_data,
        fx,
        setup_only=setup_only,
        empty_window=empty_window,
    )
    if not reliable:
        return ''
    advice = fx.get('advice') if isinstance(fx, Mapping) else None
    finding = normalize_finding(case, advice, reliable=True)
    if finding is None:
        return ''

    state = installed_state
    if state is None:
        state = detect_installed_state(home) if surface == 'local' else InstalledState()

    prescription = resolve_prescription(finding, surface, state, eligible=True)
    return render_prescription_card(prescription)
