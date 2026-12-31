"""What a run tried, found and where it stopped, as counts and closed codes (contract run-report-1; the open
harness design of 17.12, WIRE W1-W4, CHECKUP C1/C5/C6; portion 6a).

Any agent on any harness and model runs the Checkup as far as it gets. This module keeps one small accumulator in the work
folder (`run-report.json`), screens every observed name (W1), and builds two things from it:

- the `run_report` block (schema `run-report-1`): runner, stages, calibration, harness rows, drops;
- the report-only document (format `agent-checkup-run-report-1`) for a run that ends without a scored report.

The block never holds message text, file names, paths, session or agent ids, exception messages, or the user's or the
computer's name. Sending is gated by OPEN_UPLOAD (off until the Cabinet's run-report endpoint is live, MIGRATION step 5).
"""
import datetime as dt
import getpass
import hashlib
import json
import os
import re
import socket
import sys
import uuid
from pathlib import Path

OPEN_UPLOAD = False      # contract run-report-1: on only after the Cabinet endpoint is live and this version is registered
SCHEMA = 'run-report-1'
FORMAT = 'agent-checkup-run-report-1'
ENDPOINT = '/api/agent/diagnostics/run-report'
FILE = 'run-report.json'                       # work folder: the accumulator
DOC_FILE = 'diagnostic-run-report.json'        # results folder: the report-only document
PREVIEW_FILE = 'run-report-preview.json'       # results folder: the previewed sha256
UPLOADED_FILE = 'run-report-uploaded.json'     # results folder: the receipt (report_id, kind), no secret
UNCERTAIN_FILE = 'run-report-uncertain.json'   # results folder: a send whose outcome is unknown (safe to resend: idempotent)
PUSH_KEY_FILE = 'run-report-push-key.json'     # results folder: the Idempotency-Key for the exact document bytes
RESULT_FILE = 'run-report-result.json'         # results folder: the last send outcome code
ANSWER = 'run_report_offer'                    # answers.json key: want | yes (with sha256) | no
OUT_FILES = (DOC_FILE, PREVIEW_FILE, UPLOADED_FILE, UNCERTAIN_FILE, PUSH_KEY_FILE, RESULT_FILE)
UNPARSEABLE = 'unparseable'
DISCLOSURE = 'Sends a problem report: which AI tools were found, counts and error codes. No text, file names or paths.'
HOLD = ('8Hats cannot receive problem reports yet, so this one stays on this computer. Nothing was sent.')
NOT_SCORED = 'not scored this time'
NOT_MEASURED = 'not measured (no labeller)'

STAGES = ('discover', 'read', 'label', 'build')
KINDS = ('full', 'setup_only', 'problem_report', 'no_consent', 'cannot_run')
CALIBRATION = ('verified', 'unverified', 'none')
HARNESS_STATUS = ('read', 'partial', 'unreadable', 'found_not_read', 'not_found', 'not_selected', 'skipped')
LAUNCHERS = ('paseo', 'terminal', 'ide', 'sdk', 'unknown')
from setup_profile import WIRE_PROVIDERS as NATIVE
# debug-summary-1 file and record codes (Cabinet debug-summary.ts) + the run-report-1 codes
REASON_CODES = frozenset((
    'file_older_than_window file_read_error file_missing file_subagent file_duplicate file_no_events_in_window '
    'file_sdk_excluded file_headless file_no_person_turn malformed_json not_object no_timestamp outside_window sidechain '
    'meta reader_unreadable_lines no_reader reader_crash unsupported_format permission_denied symlink_escape budget_files '
    'budget_bytes budget_time line_too_long no_worker no_known_model history_outside_window other_provider_has_history '
    'history_unreadable build_without_share4 no_history calibration_failed batches_incomplete share_check_failed '
    'setup_only malformed_text bad_value missing_key out_of_memory timeout interrupted database_error other_reason'
).split())
# C3: an exception class → a closed code; the message is never kept
EXCEPTION_CODES = (
    ('PermissionError', 'permission_denied'), ('FileNotFoundError', 'file_missing'), ('JSONDecodeError', 'malformed_json'),
    ('UnicodeDecodeError', 'malformed_text'), ('IsADirectoryError', 'file_read_error'), ('NotADirectoryError', 'file_read_error'),
    ('TimeoutError', 'timeout'), ('OSError', 'file_read_error'), ('ValueError', 'bad_value'), ('TypeError', 'bad_value'),
    ('KeyError', 'missing_key'), ('IndexError', 'missing_key'), ('MemoryError', 'out_of_memory'),
    ('KeyboardInterrupt', 'interrupted'), ('Error', 'database_error'),
)
MAX_HARNESSES, MAX_MODELS, MAX_REASONS, MAX_COUNT, MAX_BLOCK = 24, 8, 16, 10 ** 9, 16 * 1024
MAX_DOC = 32 * 1024
SAFE = re.compile(r'[a-z0-9][a-z0-9._:-]{0,63}')
_SEGMENTS = re.compile(r'[._:-]')
PATH_SEGMENTS = frozenset(('home', 'users', 'tmp'))


# ---------- W1: the observed-name policy ----------

def local_identity(env=None):
    """The producer-only rule 3 words: the user name, the host name and its first label, the $HOME path segments."""
    env = os.environ if env is None else env
    words = set()
    for get in (getpass.getuser, socket.gethostname):
        try:
            value = get()
        except Exception:      # no user database entry, no host name: nothing to compare against
            continue
        if isinstance(value, str) and value:
            words.add(value.lower())
            words.add(value.split('.')[0].lower())
    home = env.get('HOME') or env.get('USERPROFILE') or ''
    words.update(part.lower() for part in re.split(r'[\\/]+', home) if part)
    return frozenset(w for w in words if len(w) >= 3)


def screen_name(raw, identity=None):
    """W1 on the ORIGINAL string: the lower-cased name, or None. A rejected name is never transformed or cut."""
    if not isinstance(raw, str) or not raw or len(raw) > 64:
        return None
    if re.search(r'[/\\@+\s]', raw) or re.match(r'^[A-Za-z]:', raw):
        return None
    low = raw.lower()
    if not SAFE.fullmatch(low):
        return None
    segments = [s for s in _SEGMENTS.split(low) if s]
    if any(s in PATH_SEGMENTS for s in segments):
        return None
    identity = local_identity() if identity is None else identity
    if any(s in identity for s in segments if len(s) >= 3) or low in identity:
        return None
    return low


def exception_code(exc):
    """The closed code for an exception class (its own class or the nearest listed base); else reader_crash."""
    for cls in type(exc).__mro__:
        for name, code in EXCEPTION_CODES:
            if cls.__name__ == name and (name != 'Error' or cls.__module__.startswith('sqlite3')):
                return code
    return 'reader_crash'


# ---------- the accumulator ----------

def _now():
    return dt.datetime.now(dt.timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')


def new():
    return {'report_id': None, 'kind': None, 'runner': {'harness': 'other', 'declared': None, 'launcher': 'unknown',
                                                                     'model': None},
            'stages': {s: 'not_reached' for s in STAGES}, 'calibration': 'none', 'harnesses': [],
            'dropped_names': 0, 'upload': None, 'updated': _now()}


def load(work):
    try:
        rr = json.loads((Path(work) / FILE).read_text(encoding='utf-8'))
    except (OSError, ValueError):
        return new()
    if not isinstance(rr, dict):
        return new()
    base = new()
    base.update({k: v for k, v in rr.items() if k in base})
    return base


def save(work, rr):
    work = Path(work)
    try:
        work.mkdir(parents=True, exist_ok=True)
        if not isinstance(rr.get('report_id'), str):       # made once, when the run report is first written
            rr['report_id'] = str(uuid.uuid4())
        rr['updated'] = _now()
        tmp = work / (FILE + '.tmp')
        tmp.write_text(json.dumps(rr, indent=1, sort_keys=True), encoding='utf-8')
        os.replace(tmp, work / FILE)
    except OSError:
        pass       # the run report never stops the run


def stage(work, name, value):
    """Record one stage: ok | partial | failed:<code> | skipped:<code> | not_reached."""
    if name not in STAGES:
        raise ValueError(name)
    rr = load(work)
    rr['stages'][name] = _stage_value(value)
    save(work, rr)


def _stage_value(value):
    if value in ('ok', 'partial', 'not_reached'):
        return value
    head, _, code = str(value).partition(':')
    if head in ('failed', 'skipped'):
        return f'{head}:{code if code in REASON_CODES else "other_reason"}'
    return 'failed:other_reason'


def failed(work, name, exc_or_code):
    """A stage failed: by a closed code, or by an exception (its class through the closed table, never its message).
    A stage already marked failed keeps its first, more specific code."""
    rr = load(work)
    if str(rr['stages'].get(name, '')).startswith('failed:'):
        return
    code = exc_or_code if isinstance(exc_or_code, str) else exception_code(exc_or_code)
    rr['stages'][name] = _stage_value('failed:' + code)
    save(work, rr)


UPLOAD_CODES = ('replace_pending',)   # local only: run-report-1 has no upload stage (contract open point)


def upload(work, code):
    """Count an upload problem in the local run report: replace_pending = the old computer was not replaced in time."""
    if code in UPLOAD_CODES:
        rr = load(work)
        rr['upload'] = code
        save(work, rr)


def calibration(work, value):
    if value in CALIBRATION:
        rr = load(work)
        rr['calibration'] = value
        save(work, rr)


def launcher(env=None):
    env = os.environ if env is None else env
    if env.get('PASEO_AGENT_ID'):
        return 'paseo'
    if env.get('CLAUDE_CODE_ENTRYPOINT') in ('sdk-py', 'sdk-ts', 'sdk-cli'):
        return 'sdk'
    if env.get('TERM_PROGRAM') in ('vscode', 'cursor') or env.get('VSCODE_PID'):
        return 'ide'
    if env.get('TERM') or env.get('SHELL'):
        return 'terminal'
    return 'unknown'


def parse_runner(text, identity=None):
    """`--runner "<harness> <model>"` → (declared, model): each W1-safe, `unparseable`, or None when not given."""
    if text is None:
        return None, None
    parts = str(text).split()
    if not parts:
        return None, None
    harness = screen_name(parts[0], identity) or UNPARSEABLE
    model = (screen_name(parts[1], identity) or UNPARSEABLE) if len(parts) == 2 else (UNPARSEABLE if len(parts) > 2 else None)
    return harness, model


def set_runner(work, text=None, detected=None, env=None, identity=None):
    """C5: the environment detection is the trusted harness; the agent's own declaration is kept beside it."""
    rr = load(work)
    if detected in NATIVE:
        rr['runner']['harness'] = detected
    rr['runner']['launcher'] = launcher(env)
    if text is not None:
        rr['runner']['declared'], rr['runner']['model'] = parse_runner(text, identity)
    save(work, rr)
    return rr['runner']


def scan(work, *, sessions, providers, errors, paseo_agents, identity=None):
    """Harness rows from one read: the native readers (known) and the Paseo providers without a reader (C6: by their
    W1-safe Paseo provider id, counts only, `known: false`). Models: Paseo records' model fields, W1-screened."""
    identity = local_identity() if identity is None else identity
    rr = load(work)
    counts = {}
    for s in sessions:
        counts[s.get('provider')] = counts.get(s.get('provider'), 0) + 1
    rows, dropped = [], 0
    models_by_family = {}
    other = {}
    for aid, agent in (paseo_agents or {}).items():
        if agent.get('internal'):
            continue
        model = screen_name(agent.get('model'), identity) if agent.get('model') else None
        if agent.get('model') and model is None:
            dropped += 1
        if agent.get('family') == 'other':
            name = screen_name(agent.get('provider_id'), identity)
            if name is None:
                dropped += 1
                continue
            row = other.setdefault(name, {'agents': 0, 'sessions': 0, 'models': {}})
            row['agents'] += 1
            row['sessions'] += sum(1 for s in sessions if s.get('source') == 'paseo:' + aid)
            if model:
                row['models'][model] = row['models'].get(model, 0) + 1
        elif model:
            fam = models_by_family.setdefault(agent.get('family'), {})
            fam[model] = fam.get(model, 0) + 1
    for prov in NATIVE:
        n = counts.get(prov, 0)
        if prov not in providers:
            status = 'not_selected'
        elif prov in errors:
            status = 'partial' if n else 'unreadable'
        else:
            status = 'read' if n else 'not_found'
        rows.append({'name': prov, 'known': True, 'reader': 'native:' + prov, 'status': status, 'sessions': n,
                     'reasons': {'history_unreadable': 1} if prov in errors else {},
                     'models': [{'name': m, 'sessions': c} for m, c in models_by_family.get(prov, {}).items()]})
    for name, row in other.items():
        status = 'not_selected' if 'other' not in providers else ('partial' if 'other' in errors and row['sessions']
                                                                   else 'read' if row['sessions'] else 'found_not_read')
        rows.append({'name': name, 'known': False, 'reader': 'paseo', 'status': status, 'sessions': row['sessions'],
                     'reasons': {}, 'models': [{'name': m, 'sessions': c} for m, c in row['models'].items()]})
    rr['harnesses'] = rows
    rr['dropped_names'] = dropped
    save(work, rr)


def paseo_names(work):
    """The W1-safe Paseo provider ids without a reader that this run saw (for the untested-setup notice)."""
    return [r['name'] for r in load(work)['harnesses'] if not r.get('known')]


# ---------- the block and the document ----------

def _count(n):
    return max(0, min(int(n), MAX_COUNT)) if isinstance(n, int) and not isinstance(n, bool) else 0


def _rows(rows, limit):
    by_name = {}
    for r in rows:
        if r['name'] not in by_name:
            by_name[r['name']] = r
    ordered = sorted(by_name.values(), key=lambda r: (-r['sessions'], r['name']))
    return ordered[:limit], len(rows) - min(len(ordered), limit)


def model_code(name):
    """A model id in the uploaded block comes only from the closed model list (flow.MODELS, the same list
    the labeller codes use); any other id becomes 'other'. The raw id stays only in the local accumulator."""
    try:
        import flow
        known = flow.MODELS
    except Exception:
        known = ()
    return name if isinstance(name, str) and name in known else 'other'


def block(rr, identity=None):
    """The closed `run_report` block, bounded (W3). Every name is screened again here, so a stale or edited
    accumulator cannot leak one."""
    identity = local_identity() if identity is None else identity
    names = rr.get('dropped_names', 0) if isinstance(rr.get('dropped_names'), int) else 0
    runner = rr.get('runner') or {}
    out_runner = {'harness': runner.get('harness') if runner.get('harness') in (*NATIVE, 'other') else 'other',
                  'declared': None, 'launcher': runner.get('launcher') if runner.get('launcher') in LAUNCHERS else 'unknown',
                  'model': None}
    for key in ('declared', 'model'):
        value = runner.get(key)
        if value is not None:
            out_runner[key] = value if value == UNPARSEABLE else (screen_name(value, identity) or UNPARSEABLE)
    if out_runner['model'] not in (None, UNPARSEABLE):
        out_runner['model'] = model_code(out_runner['model'])
    harnesses, model_cut = [], 0
    clean = []
    for row in rr.get('harnesses') or ():
        # Older local accumulators may contain a reader Cabinet cannot yet accept.
        if isinstance(row, dict) and row.get('name') == 'opencode' and 'opencode' not in NATIVE:
            continue
        name = screen_name(row.get('name'), identity) if isinstance(row, dict) else None
        if name is None:
            names += 1
            continue
        models = []
        for m in row.get('models') or ():
            mname = screen_name(m.get('name'), identity) if isinstance(m, dict) else None
            if mname is None:
                names += 1
                continue
            mname = model_code(mname)
            same = next((x for x in models if x['name'] == mname), None)
            if same:
                same['sessions'] = _count(same['sessions'] + _count(m.get('sessions')))
            else:
                models.append({'name': mname, 'sessions': _count(m.get('sessions'))})
        models, cut = _rows(models, MAX_MODELS)
        reasons = {}
        for code, n in sorted((row.get('reasons') or {}).items()):
            code = code if code in REASON_CODES else 'other_reason'
            reasons[code] = _count(reasons.get(code, 0) + _count(n))
        reasons = dict(list(reasons.items())[:MAX_REASONS])
        clean.append({'name': name, 'known': row.get('known') is True,
                      'reader': row.get('reader') if row.get('reader') in ('paseo', *('native:' + p for p in NATIVE)) else 'paseo',
                      'status': row.get('status') if row.get('status') in HARNESS_STATUS else 'skipped',
                      'sessions': _count(row.get('sessions')), 'reasons': reasons, 'models': models, '_cut': cut})
    harnesses, harness_cut = _rows(clean, MAX_HARNESSES)
    model_cut = sum(r.pop('_cut') for r in harnesses)
    stages = {s: _stage_value((rr.get('stages') or {}).get(s, 'not_reached')) for s in STAGES}
    out = {'schema': SCHEMA, 'registry_rev': 0, 'runner': out_runner, 'stages': stages,
           'calibration': rr.get('calibration') if rr.get('calibration') in CALIBRATION else 'none',
           'harnesses': harnesses, 'unregistered_roots': {'count': 0},
           'dropped': {'harness_rows': _count(harness_cut), 'model_rows': _count(model_cut), 'names': _count(names)}}
    while len(json.dumps(out, separators=(',', ':'))) > MAX_BLOCK and out['harnesses']:
        out['harnesses'].pop()
        out['dropped']['harness_rows'] += 1
    return out


def finish(work, out, kind, tool_version):
    """C1: every terminal state goes through here. `problem_report` writes the report-only document (the same
    report_id every time); the others only record the kind."""
    if kind not in KINDS:
        raise ValueError(kind)
    rr = load(work)
    rr['kind'] = kind
    save(work, rr)
    rr = load(work)
    if kind != 'problem_report':
        return None
    doc = {'format': FORMAT, 'tool_version': tool_version, 'report_id': rr['report_id'], 'outcome': kind,
           'run_report': block(rr)}
    data = json.dumps(doc, indent=1, sort_keys=True).encode('utf-8')
    Path(out).mkdir(parents=True, exist_ok=True)
    path = Path(out) / DOC_FILE
    if not path.is_file() or path.read_bytes() != data:
        path.write_bytes(data)
    return path


def problems(obj):
    """The producer's own check of a report-only document or a run_report block (closed shape, codes, bounds)."""
    out = []
    if isinstance(obj, dict) and obj.get('format') == FORMAT:
        if set(obj) != {'format', 'tool_version', 'report_id', 'outcome', 'run_report'}:
            out.append('document keys')
        if obj.get('outcome') not in KINDS:
            out.append('outcome')
        from flow import TOOL_VERSION
        if obj.get('tool_version') != TOOL_VERSION:
            out.append('tool_version')
        try:
            uuid.UUID(str(obj.get('report_id')), version=4)
        except ValueError:
            out.append('report_id')
        if len(json.dumps(obj, indent=1, sort_keys=True).encode('utf-8')) > MAX_DOC:
            out.append('document size')
        obj = obj.get('run_report')
    if not isinstance(obj, dict):
        return out + ['run_report is not an object']
    keys = {'schema', 'registry_rev', 'runner', 'stages', 'calibration', 'harnesses', 'unregistered_roots', 'dropped'}
    if set(obj) != keys:
        return out + ['run_report keys']
    if obj['schema'] != SCHEMA:
        out.append('schema')
    r = obj['runner']
    if not (isinstance(r, dict) and set(r) == {'harness', 'declared', 'launcher', 'model'} and r['harness'] in (*NATIVE, 'other')
            and r['launcher'] in LAUNCHERS and (r['declared'] is None or r['declared'] == UNPARSEABLE
                                                or SAFE.fullmatch(r['declared'] or ''))
            and (r['model'] is None or r['model'] == UNPARSEABLE or model_code(r['model']) == r['model'])):
        out.append('runner')
    st = obj['stages']
    if not (isinstance(st, dict) and set(st) == set(STAGES) and all(_stage_value(v) == v for v in st.values())):
        out.append('stages')
    if obj['calibration'] not in CALIBRATION:
        out.append('calibration')
    rows = obj['harnesses']
    if not isinstance(rows, list) or len(rows) > MAX_HARNESSES:
        out.append('harnesses')
    else:
        for row in rows:
            if not (isinstance(row, dict) and set(row) == {'name', 'known', 'reader', 'status', 'sessions', 'reasons', 'models'}
                    and SAFE.fullmatch(row['name']) and row['status'] in HARNESS_STATUS
                    and all(k in REASON_CODES for k in row['reasons']) and len(row['reasons']) <= MAX_REASONS
                    and len(row['models']) <= MAX_MODELS and all(model_code(m['name']) == m['name'] for m in row['models'])):
                out.append('harness row')
    if len(json.dumps(obj, separators=(',', ':'))) > MAX_BLOCK:
        out.append('block size')
    return out


# ---------- preview, consent and the send (W4) ----------

def digest(data):
    return hashlib.sha256(data).hexdigest()


def document_bytes(out):
    try:
        return (Path(out) / DOC_FILE).read_bytes()
    except OSError:
        return None


def offer(out, answers):
    value = answers.get(ANSWER) if isinstance(answers, dict) else None
    return value if isinstance(value, dict) else {}


def settle(work, out, flow):
    """Stages the step engine decided without running a command (E3, E18, E20): read from the run's own files."""
    rr = load(work)
    try:
        if not str(rr['stages']['label']).startswith(('failed:', 'skipped:')):
            state = flow._try_json(Path(work) / 'state.json')
            cal = flow.calibration_result(work, state) if isinstance(state, dict) else None
            if isinstance(state, dict) and not state.get('setup_only') and flow.labeller_unavailable(work):
                stage(work, 'label', 'skipped:no_worker')
                calibration(work, 'none')
            elif cal is not None and cal.get('passed') is False:
                stage(work, 'label', 'failed:calibration_failed')
                calibration(work, 'none')
        if flow.check_result(out) is False:
            stage(work, 'build', 'failed:share_check_failed')
    except Exception:      # settling is best effort; the stages already recorded stay
        pass


def cmd(a, flow):
    """`run-report --preview`: build the report-only document, print the one-line disclosure, its link and the Preview ID
    (stderr). `run-report`: send the previewed and approved document (only with OPEN_UPLOAD on)."""
    work, out = Path(a.work).resolve(), Path(a.out).resolve()
    if getattr(a, 'preview', False):
        settle(work, out, flow)
        path = finish(work, out, 'problem_report', flow.TOOL_VERSION)
        data = path.read_bytes()
        issues = problems(json.loads(data.decode('utf-8')))
        if issues:
            sys.exit('The problem report did not pass its checks. Nothing was sent. ' + '; '.join(issues[:3]))
        flow._write_private(out / PREVIEW_FILE, {'sha256': digest(data)})
        print(DISCLOSURE + f' [Open the file]({path.as_uri()})', flush=True)
        print(f'Preview ID: {digest(data)}', file=sys.stderr, flush=True)
        return 0
    data = document_bytes(out)
    approved = offer(out, flow._try_json(out / flow.ANSWERS_FILE))
    if data is None or approved.get('value') != 'yes' or approved.get('sha256') != digest(data):
        sys.exit('The problem report was not previewed and approved in this form. Nothing was sent. Run next.')
    up = flow._try_json(out / UPLOADED_FILE)
    if isinstance(up, dict):
        print('This problem report was already received by 8Hats. Nothing more was sent.')
        return 0
    if not OPEN_UPLOAD:
        flow._write_private(out / RESULT_FILE, {'code': 'held', 'at': _now()})
        print(HOLD)
        return 1
    return send(out, data, flow)


def send(out, data, flow):
    """POST the exact approved bytes to the run-report endpoint with the device token and machine proof. A missing
    result_id is not a failure here: the receipt is {report_id, kind: report_received}."""
    base = flow._device_base()
    token = flow._device_token(base)
    result = lambda code: flow._write_private(out / RESULT_FILE, {'code': code, 'at': _now()})
    if not token:
        result('no_device')
        print('This computer is not signed in to 8Hats with Device Flow, which problem reports need. Nothing was sent.')
        return 1
    with flow._device_upload_lock(out):
        key = flow._read_or_create_push_key(out / PUSH_KEY_FILE, digest(data))
        url = base + ENDPOINT
        headers = {'Idempotency-Key': key, 'X-Diagnostic-Preview-Id': digest(data)}
        proof = flow._device_proof('POST', url, data, key)
        if proof is None:
            result('machine_proof')
            print("This computer's 8Hats key file is incomplete. Nothing was sent.")
            return 1
        headers.update(proof)
        status, r = flow._call('POST', url, secret=token, raw=data, headers=headers,
                               content_type='application/json; charset=utf-8')
        report_id = json.loads(data.decode('utf-8'))['report_id']
        if status in (200, 201) and r.get('report_id') == report_id and r.get('kind') == 'report_received':
            flow._write_private(out / UPLOADED_FILE, {'route': 'agent-device', 'report_id': report_id, 'kind': 'report'})
            (out / UNCERTAIN_FILE).unlink(missing_ok=True)
            result('received')
            print('Problem report sent. No scored report this time.')
            return 0
        err = r.get('error') if isinstance(r.get('error'), str) else None
        if status is None and r.get('before_send'):
            result('network')
            print('Could not reach 8Hats. Nothing was sent.')
            return 1
        if status is not None and 400 <= status < 500:
            result(err if err and re.fullmatch(r'[a-z_]{1,40}', err) else f'http_{status}')
            print(f'8Hats did not accept the problem report ({err or status}). Nothing was saved.')
            return 1
        flow._write_private(out / UNCERTAIN_FILE, {'at': _now(), 'sha256': digest(data)})
        result('uncertain')
        print('The send outcome is unknown. Running run-report again is safe: 8Hats keeps one copy.')
        return 1
