"""Closed AU v3 cabinet contract. No legacy parser changes."""
from collections import Counter
from dataclasses import asdict
from datetime import date, timedelta
import json
import math
import re

from au_metrics import (GUARD_AT, GUARD_CAP, METRICS, REASONS, SIGN_METRICS, Metric, bands,
                        guard_state, histories)
from au_signs import SIGN_NAMES, SIGNS
from setup_profile import WIRE_PROVIDERS, wire_profile

# The sole wire field registry. The implementation below uses stable internal names.
FIELDS = {name: name for name in (
    'format tool_version method_rev run signs bands metrics trifle_guard talks_coverage '
    'start_date end_date days provider sdk_included window_mode sessions tasks active_days items labelled quality '
    'short_brief trifles finished ahead talks rating history kind point lo hi n d value unit reason metric band '
    'rev as_of rule cuts repeat trifle sent_back no_proof reminders stretch sustained closed_solo dir '
    'state cap at stop_d unknown_stops question_window_stops question_window_only_tasks t k u coverage boundary_excluded channels courier_turns partly_covered '
    'subagent direct email_chat status').split()}
FORMAT = 'agent-diagnostic-share-3'
VERSION = '2026-12-18-7.26'
METHOD = 'au_ateam_2'


def wire(obj, decode=False):
    names = {v: k for k, v in FIELDS.items()} if decode else FIELDS
    if isinstance(obj, dict):
        result = {}
        for k, v in obj.items():
            if k not in names:
                raise ValueError('unknown field')
            local = names[k] if decode else k
            if local in ('band', 'metric') and v is not None:
                if not isinstance(v, str) or v not in names:
                    raise ValueError('unknown metric reference')
                v = names[v]
            result[names[k]] = wire(v, decode)
        return result
    return obj


def _wire_run(run):
    result = dict(run)
    if 'labeled_tasks' in result:
        result['tasks'] = result.pop('labeled_tasks')
    return result


def _upload_source(pkg):
    """Older packages with combined counts cannot be safely projected after the fact."""
    source = pkg.get('_upload', pkg)
    if 'opencode' not in WIRE_PROVIDERS and (
            source.get('_local_only') or 'opencode' in (source.get('providers') or {})
            or (source.get('au_signs') or {}).get('run', {}).get('provider') == 'opencode'):
        raise ValueError('OpenCode is local only')
    return source


def payload(pkg, *, include_ratings=False):
    pkg = _upload_source(pkg)
    local = pkg['au_signs']
    method = local['canonical']
    signs = {key: {'history': method['signs'][key]} for key in SIGN_METRICS}
    if include_ratings:
        for key, sign in zip(SIGN_METRICS, SIGNS):
            signs[key]['rating'] = _rating(local, sign)
    coverage = {'partly_covered': 0, **method['talks_coverage']}
    run = _wire_run(local['run'])
    # Share-3 uses an exclusive end date and reserves incomplete for missing labels.
    run['end_date'] = (date.fromisoformat(run['start_date']) + timedelta(days=run['days'])).isoformat()
    if run['quality'] == 'incomplete' and run['items'] == run['labelled']:
        run['quality'] = 'provisional'
    return wire(dict(format=FORMAT, tool_version=VERSION, method_rev=METHOD, run=run, signs=signs,
                     trifle_guard=method['trifle_guard'],
                     talks_coverage=coverage, **{k: method[k] for k in ('bands', 'metrics')}))


def _rating(local, sign):
    r = local.get('self_ratings', {}).get(sign)
    return r if count(r) and 1 <= r <= 5 else None


def bytes_for(pkg, include_ratings=False):
    obj = payload(pkg, include_ratings=include_ratings)
    errors = problems(obj) + screening_problems(obj)
    if errors:
        raise ValueError(errors[0])
    return json.dumps(obj, indent=1, allow_nan=False).encode('utf-8')


def count(x):
    return type(x) is int and x >= 0


def number(x):
    return (type(x) is int or type(x) is float and math.isfinite(x))


def same(actual, expected):
    """No bool/int equivalence, no unapproved keys or scalar coercion."""
    if type(expected) is dict:
        return type(actual) is dict and actual.keys() == expected.keys() and all(same(actual[k], v) for k, v in expected.items())
    if type(expected) is list:
        return type(actual) is list and len(actual) == len(expected) and all(same(x, y) for x, y in zip(actual, expected))
    if number(expected):
        return number(actual) and actual == expected and (type(expected) is not int or type(actual) is int)
    return type(actual) is type(expected) and actual == expected


def _keys(obj, names):
    return type(obj) is dict and obj.keys() == set(names.split())


def _date(value):
    if not isinstance(value, str) or not re.fullmatch(r'[0-9]{4}-[0-9]{2}-[0-9]{2}', value):
        raise ValueError('invalid date')
    return date.fromisoformat(value)


def _require(ok, name):
    if not ok:
        raise ValueError(f'{name}: invalid A-team aggregate')


def is_v3(obj):
    return isinstance(obj, dict) and obj.get(FIELDS['format']) == FORMAT


def ratings_match(obj, pkg, opted_in):
    if not is_v3(obj):
        return True
    try:
        data = wire(obj, decode=True)
        expected = {k: _rating(pkg['au_signs'], s) for k, s in zip(SIGN_METRICS, SIGNS)} if opted_in else {}
        actual = {k: v['rating'] for k, v in data['signs'].items() if 'rating' in v}
        return same(actual, expected)
    except (KeyError, TypeError, ValueError, AttributeError):
        return False


def problems(obj):
    try:
        _validate(wire(obj, decode=True))
    except (TypeError, KeyError, OverflowError, AttributeError):
        return ['invalid A-team result-file structure']
    except ValueError as e:
        return [str(e)]
    return []


def _validate(obj):
    _require(_keys(obj, 'format tool_version method_rev run signs bands metrics trifle_guard talks_coverage'), 'format')
    _require((obj['format'], obj['tool_version'], obj['method_rev']) == (FORMAT, VERSION, METHOD), 'revision')
    run = obj['run']
    _require(_keys(run, 'start_date end_date days provider sdk_included window_mode sessions tasks active_days items labelled quality'), 'run')
    for k in ('days', 'sessions', 'tasks', 'active_days', 'items', 'labelled'):
        _require(count(run[k]), 'run.' + k)
    days = (_date(run['end_date']) - _date(run['start_date'])).days
    _require(days == run['days'] > 0 and run['active_days'] <= days + 1 and run['labelled'] <= run['items']
             and run['tasks'] <= run['items'] and run['provider'] in WIRE_PROVIDERS and type(run['sdk_included']) is bool
             and run['window_mode'] in ('default', 'fallback', 'custom')
             and (run['window_mode'] == 'custom' or (days <= 60 if run['window_mode'] == 'default' else days == 30))
             and run['quality'] in ('ok', 'provisional', 'incomplete')
             and ((run['labelled'] < run['items']) == (run['quality'] == 'incomplete')), 'run')
    _require(same(obj['bands'], bands()), 'bands')
    _require(type(obj['metrics']) is dict and obj['metrics'].keys() == METRICS.keys(), 'metrics')
    rows = {}
    for key, spec in METRICS.items():
        row = obj['metrics'][key]
        _require(_keys(row, 'n d value unit dir band reason'), 'metrics.' + key)
        m = rows[key] = Metric(**row)
        _require((m.unit, m.dir, m.band) == (spec.unit, spec.direction, key), key)
        _require(all(x is None or count(x) for x in (m.n, m.d)), key)
        _require(m.reason is None or m.reason in (spec.empty, 'labels_missing', 'incomplete_trace', 'unsupported_trace',
                                                  'unknown_brief_outcomes', 'no_stretches'), key)
        if m.unit == 'fraction' and m.n is not None and m.d is not None:
            _require(m.n <= m.d, key)
        if m.value is None:
            _require(m.reason is not None, key)
            if m.reason == spec.empty:
                _require(not m.d and not m.n, key)
        else:
            _require(number(m.value) and m.value >= 0 and m.reason is None and count(m.n), key)
            if spec.denominator:
                _require(m.d and m.value == m.n / m.d, key)
        if spec.denominator is None:
            _require(m.d is None and (m.value is None or m.n > 0), key)
        if key in ('sent_back', 'reminders', 'trifle') and m.d is not None:
            _require(m.d <= run['tasks'], key)

    g = obj['trifle_guard']
    _require(_keys(g, 'state cap at stop_d unknown_stops question_window_stops question_window_only_tasks'), 'trifle_guard')
    _require(same(g['cap'], GUARD_CAP) and same(g['at'], GUARD_AT)
             and g['state'] == guard_state(rows['sent_back'], rows['trifle']), 'trifle_guard')
    stop, unknown = g['stop_d'], g['unknown_stops']
    windows, unchecked = g['question_window_stops'], g['question_window_only_tasks']
    trifle = rows['trifle']
    _require(count(windows) and count(unchecked) and unchecked <= windows
             and (trifle.d or 0) + unchecked <= run['tasks'], 'trifle_guard')
    _require((stop is None and unknown is None and windows == 0 and trifle.value is None) or
             (count(stop) and count(unknown) and (trifle.n or 0) + unknown + windows <= stop), 'trifle_guard')

    c = obj['talks_coverage']
    _require(_keys(c, 't k u coverage boundary_excluded channels courier_turns partly_covered'), 'talks_coverage')
    _require(all(count(c[k]) for k in ('t', 'k', 'u', 'boundary_excluded')), 'talks_coverage')
    t, k, u = c['t'], c['k'], c['u']
    _require(k + u == t and t + c['boundary_excluded'] <= run['tasks'] and rows['closed_solo'].d == k
             and (rows['closed_solo'].value is not None) == bool(k)
             and count(c['partly_covered']) and c['partly_covered'] <= k
             and same(c['coverage'], k/t if t else None), 'talks_coverage')
    _require(c['courier_turns'] is None, 'courier_turns')
    _require(_keys(c['channels'], 'subagent direct email_chat'), 'channels')
    counts = []
    for name, channel in c['channels'].items():
        _require(_keys(channel, 'status n'), 'channels')
        if name == 'email_chat':
            _require(same(channel, dict(status='unsupported', n=None)), 'channels')
        else:
            n = channel['n']
            _require(channel['status'] == 'partial' and
                     (count(n) and n <= rows['closed_solo'].n if k else n is None), 'channels')
            counts.append(n or 0)
    _require(sum(counts) >= (rows['closed_solo'].n or 0), 'channels')

    _require(type(obj['signs']) is dict and obj['signs'].keys() == SIGN_METRICS.keys(), 'signs')
    expected = histories(rows)
    inclusion = set()
    for key, sign in obj['signs'].items():
        _require(_keys(sign, 'history') or _keys(sign, 'history rating'), 'signs.' + key)
        _require(same(sign['history'], asdict(expected[key])), 'history.' + key)
        inclusion.add('rating' in sign)
        if 'rating' in sign:
            r = sign['rating']
            _require(r is None or count(r) and 1 <= r <= 5, 'rating')
    _require(len(inclusion) == 1, 'rating')


def unique_object(pairs):
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError('duplicate field')
    return result


def source_problems(obj, data):
    if not (is_v3(obj) or is_extended(obj)):
        return []
    if (EXTENSION_FIELDS & obj.keys()) or 'interface' in obj:
        try:
            validate_share4_extension(obj, data=data)
        except ValueError as exc:
            return [str(exc)]
        return []

    try:
        json.loads(data.decode('utf-8'), object_pairs_hook=unique_object)
    except (ValueError, RecursionError):
        return ['invalid or repeated A-team result-file fields']
    return []


SHARE_EXTENDED = True
EXTENDED_FORMAT = 'agent-diagnostic-share-4'
# Preserve the v2 envelope and its coarse setup for existing consumers.
# The exact local aggregate package lives in a separate versioned field.
LOCAL_FIELDS = frozenset((
    'package_version window source counts classifier model labelling_check measures tool_version setup '
    'calibration control quality drift work_potential logs chosen_metric memo_lang au_signs providers scope'
).split())


def local_projection(pkg):
    pkg = _upload_source(pkg)
    # Keep the embedded legacy projection closed. Share-4 telemetry has its own top-level schemas.
    result = {key: pkg[key] for key in LOCAL_FIELDS if key in pkg}
    if 'setup' in result:
        result['setup'] = wire_profile(pkg)
    # The pinned Share-4 v3.1 `logs` enum is claude-code|codex and the Cabinet's Kimi view (checkup-kimi-1) does not
    # rewrite it: any other primary history (kimi-code, antigravity, gemini-cli) stays local; run.provider carries it.
    if result.get('logs') not in (None, 'claude-code', 'codex'):
        del result['logs']
    # Provider rows on the wire: the pinned history providers plus kimi (checkup-kimi-1). «other» (another AI agent run in
    # Paseo, structure only) stays in the local report.
    if isinstance(result.get('providers'), dict):
        result['providers'] = {k: v for k, v in result['providers'].items() if k in WIRE_PROVIDERS}
    # Share-4 Cabinet quality fields use legacy reliability codes.
    if result.get('quality') in ('provisional', 'incomplete'):
        result['quality'] = 'partial'
    if not _valid_scope(result.get('scope')):
        result.pop('scope', None)
    signs = result.get('au_signs')
    if signs:
        result['au_signs'] = {k: v for k, v in signs.items() if k != 'full_window_tasks'}
        if 'run' in signs:
            run = _wire_run(signs['run'])
            if run.get('quality') in ('provisional', 'incomplete'):
                run['quality'] = 'partial'
            result['au_signs']['run'] = run
        if any(v is not None for v in signs.get('self_ratings', {}).values()):
            result['au_signs'].pop('self_ratings')
    # One reliability state (Cabinet pins the combinations): when the summary or its run is reduced (a failed check,
    # missing coverage, capped labelling), both say partial; extended_payload marks the root provisional beside them.
    run = result.get('au_signs', {}).get('run')
    if result.get('quality') == 'partial' or (run or {}).get('quality') == 'partial':
        result['quality'] = 'partial'
        if run is not None:
            run['quality'] = 'partial'
    return dict(sorted(result.items()))


SCREEN_RULE_VERSION = 5
REDACTED = '[REDACTED]'
# Unicode letters and digits, plus the separators used inside identifiers,
# cannot immediately precede a credential prefix.
_LEFT = r'(?<![^\W_])(?<![-_.])'
_TOKEN = re.compile(
    _LEFT + r'(?:(?:sk-ant-|sk-(?!ant-)|gh[pours]_|github_pat_|xox[abprs]-|'
    r'shpat_|shpss_|dop_v1_)[A-Za-z0-9_+=-]{16,}|'
    r'glpat-[A-Za-z0-9_+=-]{14,}|'
    r'(?:AKIA|ASIA)[A-Z0-9]{16}(?![A-Z0-9])|'
    r'eyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)')
_INLINE = re.compile(
    _LEFT + r'(?:-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----|'
    r'(?:bearer|basic)\s+[\w+/=.-]+|'
    r'[a-z][a-z0-9+.-]*://[^\s/@]+:[^\s/@]+@)', re.I)
_ASSIGNMENT_KEY = (
    r'(?:[a-z0-9_-]*(?:api[_-]?key|token|secret|password|passwd|pwd|'
    r'authorization|private[_-]?key|passphrase))'
)
_ASSIGNMENT = r'(?<![\w-])' + _ASSIGNMENT_KEY + r'["\']?\s*'
_VALUE_ASSIGNMENT = re.compile(_ASSIGNMENT + r'[:=]\s*\S+', re.I)
# Quoted JSON properties are assignments even in a name position.
_NAME_ASSIGNMENT = re.compile(
    _ASSIGNMENT + r'(?:=\s*|:[ \t]+)\S+|"' + _ASSIGNMENT_KEY + r'"\s*:\s*\S+', re.I)
_SECRET_FIELD = re.compile(
    r'authorization|proxyauthorization|password|passwd|passphrase|apikey|accesstoken|'
    r'refreshtoken|authtoken|clientsecret|secret|token|privatekey|credentials?|'
    r'(?:openai|anthropic|github|aws|slack)(?:apikey|token|secretaccesskey|accesskeyid)', re.I)
# Consume an attached path in the same match as its email address.
_PATH_TAIL = r"""[^\r\n"',;]*"""
_SEGMENT_START = r"""[^\s/\\"',;]"""
_SEGMENT = _SEGMENT_START + r"""[^\r\n/\\"',;]*"""
_EMAIL_VALUE = (
    r"[\w.!#$%&'*+/=?^_{}|~-]+@"
    r"(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}(?![\w-])"
    + rf"""(?:[/\\][^\r\n"',;()]*|[^\s"',;()<>\[\]]*)""")
_EMAIL_PATH = r"(?<![\w.!#$%&'*+=?^_{}|~-])" + _EMAIL_VALUE
# Inside a wrapped path, a parenthesized directory can precede another segment.
_PAREN_PATH_TAIL = r"""(?:\([^\r\n"',;()]*\)(?=[/\\])|[^\r\n"',;)])*"""
_EMAIL = re.compile(_EMAIL_PATH, re.I)
_CONTACT_OR_PATH = re.compile(
    r"""(?<![\w./\\~+-])(?:(?P<url>(?!file://)[a-z][a-z0-9+.-]*://[^\s<>"']+)"""
    + rf"""|(?:(?<=(?P<paren>\())|(?<!\())"""
    + rf"""(?:file://|/+{_SEGMENT}/+{_SEGMENT_START}|~/|[a-z]:[/\\]|\\\\{_SEGMENT}\\)"""
    + rf"""(?(paren){_PAREN_PATH_TAIL}|{_PATH_TAIL})(?:'{_EMAIL_VALUE})?)"""
    + rf"""|{_EMAIL_PATH}""", re.I)

# Ordinary segments exempt free-form values from the generic opacity rule.
_ORDINARY_WORDS = frozenset("""
    analysis archive artifact artifacts assistant audit author automation base
    benchmark brand bridge browser build cache calendar check client cloud code codex
    config connection consultation content control crawler data database debug default
    deploy design desktop diagnostic document documents drive edit email engine
    example export feedback file files fixture flow format generate generating git
    github google history html image images import instructions integration interactive
    lab language link list local log logs long manage management market measurement
    media memory message model monitor network note notes overnight package page pages parser
    pdf pipeline plan plugin plugins preview process profile project publication
    quality read reader ready record release render report reports research results
    review rules sample schema screen search security server service session share
    shell short skill skills source space status storage style support sync system
    task team template test tests text tool tools trace track training update upload
    user verify visual web window work workflow workspace
""".split() + ['agent', 'agents'])


def _secret_field(key):
    return (_SECRET_FIELD.fullmatch(re.sub(r'[^a-zA-Z]', '', key))
            or re.search(r'(?:^|[_-])(?:api[_-]?key|password|token)$', key, re.I))


def _credential(text, *, name=False):
    assignment = _NAME_ASSIGNMENT if name else _VALUE_ASSIGNMENT
    return bool(_TOKEN.search(text) or _INLINE.search(text) or assignment.search(text))


def _opaque(text):
    if len(text) < 32 or any(c.isspace() for c in text):
        return False
    if re.fullmatch(r'[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}', text, re.I):
        return False
    if re.search(r'[0-9a-fA-F]{32,}', text):
        return True
    if any(part.lower() in _ORDINARY_WORDS for part in re.split(r'[-_/.]+', text)):
        return False
    mixed = re.search(r'[a-zA-Z]', text) and re.search(r'[0-9]', text)
    base64 = len(text) >= 40 and re.fullmatch(r'(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?', text)
    return bool(mixed or base64)


# Exact aggregate maps and lists, including the coarse profile's name lists.
_NAME_MAPS = frozenset(('skills', 'mcp', 'mcp_servers', 'plugins', 'plugins_enabled',
                        'models', 'tools', 'tool_names', 'model_names', 'public_names',
                        'tool_calls_per_session', 'tool_failure_share'))
_NAME_GROUPS = frozenset(('skills_used', 'mcp_used'))


def _redact_contacts_and_paths(text):
    found = 0

    def replace(match):
        nonlocal found
        # Keep public URLs intact, but do not leave a broken URL whose
        # remaining path could be picked up by the next screening pass.
        if match['url'] and not _EMAIL.search(match[0]):
            return match[0]
        found += 1
        return REDACTED

    return _CONTACT_OR_PATH.sub(replace, text), found


# Free keys in either the primary or a secondary raw setup profile.
_FREE_KEY_MAPS = frozenset(('models', 'effort', 'permission_modes', 'stop_reasons'))
_IDENTIFIER = re.compile(r'[A-Za-z0-9._:@/+-]{1,64}')


def _wire_identifier(value):
    return (_IDENTIFIER.fullmatch(value) and not _opaque(value)
            and not _credential(value, name=True)
            and not _redact_contacts_and_paths(value)[1])


def screen(payload):
    """Return a screened copy and counts. Unsafe map entries and bare list items leave no label."""
    counts = dict(redacted=0, dropped=0, rule_version=SCREEN_RULE_VERSION)

    omit = object()

    def visit(value, *, path=(), name=False, list_item=False):
        field = path[-1] if path else None
        names = field in _NAME_MAPS or (field in ('names', 'sessions') and
                                       len(path) > 1 and path[-2] in _NAME_GROUPS)
        if isinstance(value, dict):
            result = {}
            free_keys = (field in _FREE_KEY_MAPS or
                         (field in ('names', 'sessions') and len(path) > 1 and path[-2] in _NAME_GROUPS))
            for key, item in value.items():
                if free_keys and not _wire_identifier(key):
                    counts['dropped'] += 1
                    continue
                if _credential(key, name=names) or (not names and _secret_field(key)):
                    counts['dropped'] += 1
                else:
                    clean_key, redacted = _redact_contacts_and_paths(key)
                    counts['redacted'] += redacted
                    # A redacted key must not overwrite another entry.
                    if redacted and (clean_key in value or clean_key in result):
                        counts['dropped'] += 1
                        continue
                    result[clean_key] = visit(item, path=(*path, key),
                                              name=names or key in ('model', 'labeller_model') or
                                              (key == 'family' and path[-2:] == ('models', 'value')))
            return result
        if isinstance(value, list):
            result = []
            for item in value:
                if isinstance(item, str) and (field == 'plugins_enabled' or field == 'public_names'):
                    if not _wire_identifier(item):
                        counts['dropped'] += 1
                        continue
                clean_item = visit(item, path=path, name=names or name, list_item=True)
                if clean_item is not omit:
                    result.append(clean_item)
            return result
        if isinstance(value, str):
            if _credential(value, name=names or name):
                counts['dropped' if list_item else 'redacted'] += 1
                return omit if list_item else REDACTED
            clean, redacted = _redact_contacts_and_paths(value)
            if not (names or name) and _opaque(clean):
                if list_item and not redacted:
                    counts['dropped'] += 1
                    return omit
                counts['redacted'] += redacted or 1
                return REDACTED
            counts['redacted'] += redacted
            return clean
        return value

    return visit(payload), counts


REPORT_COPY_REV = 'au_ateam_report_1'

_SCOPE_PROVIDERS = ('claude', 'codex')
_ALL_PROVIDERS = WIRE_PROVIDERS
_HISTORY_STATUSES = ('read', 'partial', 'unreadable', 'not_selected', 'empty')
_WINDOW_MODES = ('default', 'custom')
_AUTHOR_POLICIES = ('exclude_labelled_non_person', 'unfiltered')


def run_scope(pkg, state):
    # The default request scans both providers, even when only one has sessions.
    requested = state.get('agent_limit')
    history = pkg.get('assistant_history')
    run = pkg['au_signs']['run']
    # Prepare records one entry per provider with a read error (0–2), not per file or error.
    errors = state.get('history_errors')
    dropped = state.get('au_dropped_lines')
    observed = state.get('au_provider_order') or (state.get('au_providers') or {})
    error_set = set(errors) if isinstance(errors, list) else set()
    observed_set = set(observed)
    scope_providers = [
        p for p in _ALL_PROVIDERS
        if p in _SCOPE_PROVIDERS or p == requested or p in observed_set or p in error_set
    ]
    # Old work folders may not have these readings. Keep unknowns local;
    # the wire projection rejects incomplete scope rather than inventing values.
    return {
        'assistant_history': ({p: {'status': history[p]['status']} for p in scope_providers if p in history}
                              if history is not None else None),
        'sdk_included': run['sdk_included'],
        'sdk_excluded': pkg.get('sdk_excluded'),
        'requested_providers': requested if requested in _ALL_PROVIDERS else 'both',
        'mixed_history': len(set(observed)) > 1,
        'window_mode': 'default' if run['window_mode'] == 'fallback' else run['window_mode'],
        'author_filter_policy': _AUTHOR_POLICIES[0 if state['author_filter'] else 1],
        'history_errors': len(errors) if type(errors) is list else None,
        'au_dropped_lines': dropped if count(dropped) else None,
        'method_rev': METHOD,
        'report_copy_rev': REPORT_COPY_REV,
    }


def _valid_scope(scope):
    if not _keys(scope, 'assistant_history sdk_included sdk_excluded requested_providers mixed_history window_mode '
                        'author_filter_policy history_errors au_dropped_lines method_rev report_copy_rev'):
        return False
    history = scope['assistant_history']
    req = scope['requested_providers']
    required = set(_SCOPE_PROVIDERS) | ({req} if req in _ALL_PROVIDERS else set())
    return (type(history) is dict and set(history.keys()) <= set(_ALL_PROVIDERS) and required <= history.keys()
            and all(_keys(row, 'status') and row['status'] in _HISTORY_STATUSES for row in history.values())
            and type(scope['sdk_included']) is bool and count(scope['sdk_excluded'])
            and req in ('both', *_ALL_PROVIDERS)
            and type(scope['mixed_history']) is bool and scope['window_mode'] in _WINDOW_MODES
            and scope['author_filter_policy'] in _AUTHOR_POLICIES
            and all(scope[k] is None or count(scope[k]) for k in ('history_errors', 'au_dropped_lines'))
            and scope['method_rev'] == METHOD and scope['report_copy_rev'] == REPORT_COPY_REV)


_ADDON_GROUPS = ('skills_used', 'mcp_used', 'plugins_enabled')


def _addon_counts(local):
    # Wire providers only: «other» (another AI agent run in Paseo) has no setup reading and stays local.
    profiles = {provider: entry.get('setup', {}) for provider, entry in local['providers'].items() if provider in _ALL_PROVIDERS}
    primary = local.get('setup', {})
    provider = primary.get('population', {}).get('provider')
    if provider in profiles:
        profiles[provider] = primary
    counts = {}
    for provider, profile in profiles.items():
        values = profile.get('values', {})
        readings = counts[provider] = dict.fromkeys(_ADDON_GROUPS)
        for group in _ADDON_GROUPS[:2]:
            entries = values.get(group)
            if isinstance(entries, dict):
                # 7.24: the profile keeps a count; a profile from an older package may still hold the name map.
                readings[group] = entries['count'] if count(entries.get('count')) else len(entries.get('names', {}))
            elif (profile.get('reasons', {}).get(group) == 'not_in_logs'
                  and profile.get('denominators', {}).get('turns', 0) > 0):
                # Usable session records, but no observed uses of a supported kind.
                readings[group] = 0
        if count(values.get('plugins_enabled')):
            readings['plugins_enabled'] = values['plugins_enabled']
        elif isinstance(values.get('plugins_enabled'), list):
            readings['plugins_enabled'] = len(values['plugins_enabled'])
    return counts


def without_names(obj, *, source=None):
    # Work from the screened payload so screening counts and all unrelated fields stay intact.
    from copy import deepcopy
    result = deepcopy(obj)
    local = result['local_result']
    if local.get('names_withheld') is not True:
        # Count from the private aggregates, including names removed by screening.
        local['addon_counts'] = _addon_counts(source if source is not None else local)
    local['names_withheld'] = True
    for profile in (local.get('setup', {}), *(v.get('setup', {}) for v in local['providers'].values())):
        values = profile.get('values', {})
        for group in ('skills_used', 'mcp_used'):
            entries = values.get(group)
            if isinstance(entries, dict) and 'count' in entries and 'names' not in entries:
                # 7.24: the profile keeps counts only; the wire keeps Cabinet's raw shape with empty maps
                # (the counts travel in addon_counts).
                values[group] = {'names': {}, 'sessions': {}}
            elif isinstance(entries, dict):
                for key in ('names', 'sessions'):
                    if key in entries:
                        entries[key] = {}
        if isinstance(values.get('plugins_enabled'), list) or count(values.get('plugins_enabled')):
            values['plugins_enabled'] = []
    for group in ('skills_used', 'mcp_used', 'plugins_enabled'):
        value = result.get('setup', {}).get(group, {}).get('value')
        if isinstance(value, dict) and 'public_names' in value:
            value['public_names'] = []
    return result


def extended_payload(base, pkg):
    pkg = _upload_source(pkg)
    base = {k: v for k, v in base.items() if k not in EXTENSION_FIELDS and k not in TELEMETRY_FIELDS
            and k not in OPTIONAL_FIELDS and k not in ('screening', 'local_result', 'raw_structural', 'interface')}
    telemetry = {k: pkg[k] for k in TELEMETRY_FIELDS if k in pkg}
    if errors := _telemetry_problems(telemetry):
        raise ValueError(errors[0])
    telemetry.update(optional_telemetry(pkg))
    unscreened = {k: telemetry.pop(k) for k in _UNSCREENED_FIELDS if k in telemetry}
    local = local_projection(pkg)
    if local.get('quality') == 'partial':
        base['quality'] = 'provisional'    # the pinned root code for a partial local result and run
    top_interface = {'interface': 'paseo'} if pkg.get('interface') == 'paseo' else {}
    obj, counts = screen({**base, 'format': EXTENDED_FORMAT, 'local_result': local, **telemetry, **top_interface})
    if any(key not in obj or not same(obj[key], value) for key, value in telemetry.items()):
        raise ValueError('Share-4 telemetry failed screening')
    obj.update(unscreened)
    obj.update({k: pkg[k] for k in ('run_kind', 'health_window', 'setup_health') if k in pkg})
    obj['screening'] = counts
    if (EXTENSION_FIELDS & obj.keys()) or 'interface' in obj:
        validate_share4_extension(obj, data=json.dumps(obj, indent=1).encode('utf-8'))
    # 7.24: the free file is always the one without add-on names.
    return without_names({**obj, 'screening': counts}, source=pkg)


def screening_problems(obj):
    """Fail closed on unscreened bytes. Never silently change the preview or upload snapshot."""
    if not isinstance(obj, dict):
        return ['invalid screening input']
    base = ({k: v for k, v in obj.items() if k not in EXTENSION_FIELDS and k not in _UNSCREENED_FIELDS}
            if is_extended(obj) else obj)
    clean, _ = screen(base)
    return [] if same(clean, base) else ['results file contains unscreened credentials']


def raw_structural_problems(doc):
    from raw_skeleton import valid_document

    if not valid_document(doc):
        return ['invalid raw skeleton schema']
    return screening_problems(doc)


_DIAL_TELEMETRY_FIELDS = ('domain_slices', 'ateam_v2_dials', 'benchmark_daily')
# 7.24: binding (checkup-binding-2) is a closed schema of enums and a 64-hex fingerprint; it is validated, not screened.
# input_activity_v1 (rev 1): optional closed numeric block, validated by input_activity.valid (Cabinet: input-activity.ts).
TELEMETRY_FIELDS = ('raw_skeleton_v1', 'subscription_usage', 'extended_telemetry', *_DIAL_TELEMETRY_FIELDS, 'binding', 'input_activity_v1',
                    'observed_activity_v1', 'practice_v1', 'agent_activity_v2', 'all_tasks_v1', 'business_detail_v1', 'quality_changes_v1')
# observed_activity_v1 (rev 1): optional, in the upload only after its own scoped consent (observed_activity.set_choice);
# validated against input_activity_v1 and domain_slices of the same file.
# practice_v1 (rev 1): optional closed block of practice A1 counts, validated by practice.valid; no answer text.
_UNSCREENED_FIELDS = frozenset(('binding',))
# provider_minutes_v1 (provider-minutes-1): optional LLM vendor split of active session-minutes, for the Detailed report.
# Cabinet accepts the optional block. A valid block is included in the preview,
# while a missing or invalid one is omitted without stopping the preview.
PROVIDER_MINUTES_UPLOAD = True
LEVEL1_TELEMETRY_UPLOAD = True
OPTIONAL_FIELDS = (
    'provider_minutes_v1',
    'au_work_slices_v1',
    'au_rework_profile_v1',
    'au_task_outcomes_v1',
    'raw_models_v1',
    'raw_harnesses_v1',
)


def optional_telemetry(pkg):
    out = {}
    if PROVIDER_MINUTES_UPLOAD:
        try:
            import provider_minutes
            window = (pkg.get('input_activity_v1') or {}).get('window') if isinstance(pkg.get('input_activity_v1'), dict) else None
            total = window.get('session_minutes') if isinstance(window, dict) else None
            doc = pkg.get(provider_minutes.KEY)
            if (total is not None and isinstance(doc, dict) and doc.get('status') != 'unsupported'
                    and provider_minutes.valid(doc, total)):
                out[provider_minutes.KEY] = doc
        except ImportError:
            pass
    if LEVEL1_TELEMETRY_UPLOAD:
        try:
            import level1_telemetry
            out.update(level1_telemetry.validated_share_blocks(pkg))
            # Registry membership does not enable upload. Apply the gate to raw rows too.
            if 'opencode' not in WIRE_PROVIDERS and 'raw_harnesses_v1' in out:
                rows = [row for row in out.pop('raw_harnesses_v1') if row['id'] != 'opencode']
                if rows:
                    out['raw_harnesses_v1'] = rows
        except ImportError:
            pass
    return out
_MAX_TELEMETRY_NUMBER = 2**53 - 1
_USAGE_NUMBERS = 'median_weekly_pct avg_last_30d_pct peak_pct headroom_pct'
_TELEMETRY_PCT = ('cache_read_share_pct error_retry_rate_pct subagent_session_share_pct parallel_time_share_pct '
                  'test_run_session_share_pct git_commit_session_share_pct')
_TELEMETRY_NUMBERS = ('compact_events_per_week permission_denies_per_week tool_calls_per_turn_median '
                      'tool_calls_per_turn_p90 session_duration_min_median session_duration_min_p90')


def _telemetry_count(value):
    return count(value) and value <= _MAX_TELEMETRY_NUMBER


def _telemetry_number(value, limit=_MAX_TELEMETRY_NUMBER):
    return number(value) and 0 <= value <= limit


def _valid_subscription_usage(doc):
    from setup_profile import CLAUDE_TIERS, CODEX_TIERS

    google_tiers = ('free', 'pro', 'ultra', 'enterprise', 'api', 'other', 'unknown')
    tiers = {'claude': CLAUDE_TIERS, 'codex': CODEX_TIERS, 'gemini': google_tiers, 'antigravity': google_tiers}
    flags = {'claude': 'has_extra_usage_enabled', 'codex': 'has_credits unlimited'}
    if (type(doc) is not dict or doc.get('schema') != 'au-sub-usage-1'
            or not doc.keys() <= (tiers.keys() | {'schema'})):
        return False
    for provider in tiers.keys() & doc.keys():
        row = doc[provider]
        flag_names = flags.get(provider, '').split()
        required = set(('tier weekly_peaks_pct weeks_observed rate_limit_hits api_equiv_monthly_usd '
                        + _USAGE_NUMBERS).split()) | set(flag_names)
        if provider == 'claude':
            required.add('billing_kind')
        if type(row) is not dict or not required <= row.keys() <= (required | {'completed_pool_median_pct'}):
            return False
        peaks = row['weekly_peaks_pct']
        if (row['tier'] not in tiers[provider]
                or (provider == 'claude' and row['billing_kind'] not in ('api', 'subscription', 'unknown'))
                or any(row[k] is not None and type(row[k]) is not bool for k in flag_names)
                or type(peaks) is not list or len(peaks) > 9
                or not all(_telemetry_number(value, 100) for value in peaks)
                or not count(row['weeks_observed']) or row['weeks_observed'] != len(peaks)
                or not _telemetry_count(row['rate_limit_hits'])
                or any(row.get(k) is not None and not _telemetry_number(row[k], 100)
                       for k in (_USAGE_NUMBERS + ' completed_pool_median_pct').split())
                or (row['api_equiv_monthly_usd'] is not None and not _telemetry_number(row['api_equiv_monthly_usd']))):
            return False
    return True


def _valid_binding(doc):
    from setup_profile import valid_binding

    return valid_binding(doc)


def _valid_extended_telemetry(doc):
    if (not _keys(doc, 'schema hourly_activity_buckets instruction_files_present instruction_bytes_bucket addon_counts '
                  + _TELEMETRY_PCT + ' ' + _TELEMETRY_NUMBERS)
            or doc['schema'] != 'au-ext-telemetry-1'):
        return False
    hours = doc['hourly_activity_buckets']
    addons = doc['addon_counts']
    return (type(hours) is list and len(hours) == 24 and all(_telemetry_count(value) for value in hours)
            and _telemetry_count(doc['instruction_files_present'])
            and doc['instruction_bytes_bucket'] in ('none', 'small_<2kb', 'medium_2_10kb', 'large_>10kb')
            and _keys(addons, 'skills mcp_servers plugins hooks') and all(_telemetry_count(v) for v in addons.values())
            and all(doc[key] is None or _telemetry_number(doc[key], 100) for key in _TELEMETRY_PCT.split())
            and all(doc[key] is None or _telemetry_number(doc[key]) for key in _TELEMETRY_NUMBERS.split()))


def _valid_domain_slices(doc):
    from au_domain import DOMAINS, SCHEMA

    def rate(row):
        # Percentages are recomputed from their own counts, never trusted as given.
        return (_keys(row, 'n d pct') and all(_telemetry_count(row[k]) for k in ('n', 'd'))
                and row['n'] <= row['d']
                and (row['pct'] is None if row['d'] == 0 else _pct_matches(row['pct'], row['n'], row['d'])))

    groups = ('all', *DOMAINS)
    base = 'schema unknown_tasks ' + ' '.join(groups)
    # mixed_tasks is optional: shares made before it count mixed work inside unknown_tasks.
    if (not (_keys(doc, base) or _keys(doc, base + ' mixed_tasks'))
            or doc['schema'] != SCHEMA or not _telemetry_count(doc['unknown_tasks'])
            or not _telemetry_count(doc.get('mixed_tasks', 0))):
        return False
    # Every row's shape and counts are checked before any row's count is used as another row's denominator.
    for key in groups:
        row = doc[key]
        if (not _keys(row, 'tasks share_pct sent_back no_proof') or not _telemetry_count(row['tasks'])
                or not rate(row['sent_back']) or not rate(row['no_proof'])
                or row['sent_back']['d'] > row['tasks']):
            return False
    total = doc['all']['tasks']
    if not all(_share_matches(doc[key]['share_pct'], doc[key]['tasks'], total) for key in groups):
        return False
    # The all row is the domain rows plus the rest (mixed and unclassified tasks). Whatever the all row holds beyond
    # the domain rows must fit that rest: no returns or claims without tasks to carry them.
    rest = doc['unknown_tasks'] + doc.get('mixed_tasks', 0)
    for metric in ('sent_back', 'no_proof'):
        n, d = (doc['all'][metric][k] - sum(doc[key][metric][k] for key in DOMAINS) for k in ('n', 'd'))
        if n < 0 or d < 0 or n > d or (rest == 0 and d > 0) or (metric == 'sent_back' and d > rest):
            return False
    return doc['all']['tasks'] == rest + sum(doc[key]['tasks'] for key in DOMAINS)


def _pct_matches(pct, n, d):
    return _telemetry_number(pct, 100) and math.isclose(pct, 100 * n / d, rel_tol=1e-9, abs_tol=1e-9)


def _share_matches(share, tasks, total):
    if total == 0:
        return share is None
    return share is not None and _pct_matches(share, tasks, total)


def _valid_v2_dials(doc):
    from au_dials_v2 import display

    readings = {
        'work_delivered': '',
        'works_in_parallel': '',
        'works_independently': ' overnight_measured',
        'shows_its_work': ' rule_adherence_measured rule_adherence_coverage',
        'gets_it_right_first_time': '',
    }
    base = 'where_youre_losing_time ' + ' '.join(readings)
    # priority_dial and the rework counts arrive together; packages made before them stay valid.
    explicit = _keys(doc, base + ' priority_dial')
    if not explicit and not _keys(doc, base):
        return False
    for key, extra in readings.items():
        row = doc[key]
        if not _keys(row, 'score displayed label color' + extra):
            return False
        score = row['score']
        if score is not None and (not _telemetry_number(score, 5) or score < 1):
            return False
        if not all(same(row[k], value) for k, value in display(score).items()):
            return False
    proof = doc['shows_its_work']
    coverage = proof['rule_adherence_coverage']
    rework = doc['where_youre_losing_time']
    return (type(doc['works_independently']['overnight_measured']) is bool
            and proof['rule_adherence_measured'] is (coverage is not None)
            and (coverage is None or _telemetry_number(coverage, 1))
            and _valid_rework(rework, explicit)
            and same(rework['minutes_per_return'], 15) and type(rework['capped_sample']) is bool
            and (rework['human_rework_hours_per_month'] is None
                 or _telemetry_number(rework['human_rework_hours_per_month']))
            and (not explicit or doc['priority_dial'] is None
                 or (type(doc['priority_dial']) is str and doc['priority_dial'] in readings and doc[doc['priority_dial']]['color'] == '--error')))


_REWORK_KEYS = 'human_rework_hours_per_month minutes_per_return capped_sample'
_REWORK_COUNTS = 'starts_per_month returned outcome_d'


def _valid_rework(rework, explicit):
    """Older packages lack the counts. New ones must reproduce the hours from them exactly."""
    if not explicit:
        return _keys(rework, _REWORK_KEYS)
    if not _keys(rework, _REWORK_KEYS + ' ' + _REWORK_COUNTS):
        return False
    from au_dials_v2 import rework_hours

    starts, returned, outcome_d = (rework[k] for k in _REWORK_COUNTS.split())
    if (starts is not None and not _telemetry_count(starts)
            or any(v is not None and not _telemetry_count(v) for v in (returned, outcome_d))
            or (returned is None) is not (outcome_d is None)
            or returned is not None and returned > outcome_d):
        return False
    expected = rework_hours(starts, returned, outcome_d)
    return same(rework['human_rework_hours_per_month'], expected) if expected is not None else (
        rework['human_rework_hours_per_month'] is None)


def _valid_sampling(block, start, days):
    import benchmark_daily as b

    if (not _keys(block, 'sampling eligible_n labelled_n labelling_cap labelled_dates per_day')
            or block['sampling'] not in b.SAMPLING_METHODS
            or not all(_telemetry_count(block[k]) for k in ('eligible_n', 'labelled_n', 'labelling_cap', 'labelled_dates'))
            or block['labelled_n'] > block['eligible_n']
            or (block['sampling'] == 'all') != (block['labelled_n'] == block['eligible_n'])
            # The cap is a target for stratified-day-v1 (whole session-days): labelled_n may pass it.
            or (block['sampling'] != 'all' and block['labelled_n'] >= block['eligible_n'])
            or type(block['per_day']) is not list or len(block['per_day']) != days):
        return False
    for i, row in enumerate(block['per_day']):
        if (not _keys(row, 'date eligible_n labelled_n') or row['date'] != (start + timedelta(days=i)).isoformat()
                or not _telemetry_count(row['eligible_n']) or not _telemetry_count(row['labelled_n'])):
            return False
    return True


def _valid_window_outcomes(block, sampling, slices, clean):
    import benchmark_daily as b

    if not _keys(block, ' '.join(b.OUTCOME_ESTIMATES)):
        return False
    estimated = sampling['sampling'] != 'all'
    exact = {'tasks_completed_14d': slices['all']['delivered_outcomes'], 'clean_business_outcomes_14d': clean}
    for key, row in block.items():
        if (not _keys(row, 'value estimated ci90') or not _telemetry_count(row['value'])
                or row['estimated'] is not estimated):
            return False
        if not estimated:
            if row['ci90'] is not None or row['value'] != exact[key]:
                return False
        elif (type(row['ci90']) is not list or len(row['ci90']) != 2
              or not all(_telemetry_count(v) for v in row['ci90']) or not row['ci90'][0] <= row['ci90'][1]):
            return False
    return True


def _valid_benchmark_share(doc):
    import benchmark_daily as b

    if (not _keys(doc, 'schema method_rev parser_rev source_schema provider sdk_mode provider_sessions '
                  'collector_version domain_rule_version window_mode window_days window_span_days '
                  'start_date day_policy time_zone '
                  'run_quality active_days slices quality_2x2 review depth sampling window_outcomes daily_buckets')
            or doc['schema'] != b.SHARE_SCHEMA or doc['method_rev'] != b.SHARE_METHOD_REV
            or doc['parser_rev'] != b.SHARE_PARSER_REV or doc['source_schema'] != b.raw_skeleton.SCHEMA
            or doc['provider'] != 'all' or doc['sdk_mode'] not in ('interactive', 'sdk_included', 'unknown')
            or not _keys(doc['provider_sessions'], ' '.join(b.PROVIDERS))
            or not all(_telemetry_count(v) for v in doc['provider_sessions'].values())
            or not doc['window_days'] == doc['window_span_days'] == b.DEFAULT_DAYS
            or doc['window_mode'] not in ('calendar_14d', 'custom') or doc['day_policy'] != 'local'
            or type(doc['time_zone']) is not str or not re.fullmatch(r'[A-Za-z][A-Za-z0-9_+:/-]{0,63}', doc['time_zone'])
            or doc['run_quality'] not in ('ok', 'partial')
            or not all(type(doc[k]) is str and re.fullmatch(r'[a-z0-9][a-z0-9._-]{0,39}', doc[k])
                       for k in ('collector_version', 'domain_rule_version'))
            or not count(doc['active_days']) or doc['active_days'] > doc['window_days']):
        return False
    start = date.fromisoformat(doc['start_date'])
    slices, cells, review, depth = (doc[k] for k in ('slices', 'quality_2x2', 'review', 'depth'))
    if (not _keys(slices, ' '.join(b.SHARE_SLICES)) or not _keys(cells, ' '.join(b.QUALITY_SLICES))
            or not _keys(review, ' '.join(b.REVIEW_FIELDS)) or not _keys(depth, ' '.join(b.DEPTHS))
            or not all(_telemetry_count(v) for v in depth.values())):
        return False
    for row in slices.values():
        if (not _keys(row, 'starts delivered_outcomes checked_n') or not all(_telemetry_count(v) for v in row.values())
                or row['delivered_outcomes'] > row['checked_n'] + row['starts'] or row['checked_n'] > row['starts']):
            return False
    if any(slices['all'][k] != sum(slices[s][k] for s in b.SHARE_SLICES[1:]) for k in slices['all']):
        return False
    for name, row in cells.items():
        if (not _keys(row, ' '.join(b.CELLS)) or not all(_telemetry_count(v) for v in row.values())
                or row['checked_n'] != sum(row[k] for k in ('clean_n', 'returned_only_n', 'no_proof_only_n',
                                                            'both_returned_and_no_proof_n'))
                or row['checked_n'] != slices[name]['checked_n'] or row['outcome_d'] > slices[name]['starts']
                or row['total_return_events'] < row['returned_only_n'] + row['both_returned_and_no_proof_n']):
            return False
    if sum(depth.values()) != slices['business']['delivered_outcomes']:
        return False
    if not _valid_sampling(doc['sampling'], start, doc['window_days']):
        return False
    if not _valid_window_outcomes(doc['window_outcomes'], doc['sampling'], slices, cells['business']['clean_n']):
        return False
    if type(review['review_measured']) is not bool:
        return False
    numbers = [review[k] for k in b.REVIEW_FIELDS[1:]]
    if not review['review_measured']:
        if any(v is not None for v in numbers):
            return False
    elif (not all(_telemetry_count(v) for v in numbers[:-1]) or not _telemetry_number(numbers[-1], 100)
          or not review['review_audited_tasks'] or review['review_supported_tasks'] > review['review_audited_tasks']
          or review['review_completed_tasks'] > review['review_supported_tasks']):
        return False
    days = doc['daily_buckets']
    if type(days) is not list or len(days) != doc['window_days']:
        return False
    totals = Counter()
    for i, row in enumerate(days):
        if (not _keys(row, ' '.join(b.DAY_FIELDS)) or row['day_offset'] != i
                or row['date'] != (start + timedelta(days=i)).isoformat()
                or row['scan'] not in ('complete', 'partial', 'missing')):
            return False
        values = [row[k] for k in (*b.DAY_COUNTS, 'parallel_share', 'autonomy_p90_s')]
        if row['scan'] != 'complete':
            if any(v is not None for v in values):
                return False
            continue
        if (not all(v is None or _telemetry_count(v) for v in (row['human_turns'], row['night_minutes']))
                or not all(_telemetry_count(row[k]) for k in b.DAY_COUNTS if k not in ('human_turns', 'night_minutes'))
                or (row['parallel_share'] is None) != (row['active_minutes_union'] == 0)
                or (row['parallel_share'] is not None and not _telemetry_number(row['parallel_share'], 100))
                or row['active_minutes_union'] > 1440
                or (row['autonomy_p90_s'] is not None and not _telemetry_number(row['autonomy_p90_s']))
                or row['both_n'] > min(row['returned_n'], row['no_proof_n'])
                or row['business_checked_n'] != sum(row[f'business_{k}'] for k in
                                                    ('clean_n', 'returned_only_n', 'no_proof_only_n', 'both_n'))):
            return False
        totals.update({k: row[k] for k in ('business_outcomes', 'business_checked_n', 'business_clean_n', 'both_n')})
    business = cells['business']
    pairs = ((totals['business_outcomes'], slices['business']['delivered_outcomes']),
             (totals['business_checked_n'], business['checked_n']), (totals['business_clean_n'], business['clean_n']),
             (totals['both_n'], cells['all']['both_returned_and_no_proof_n']))
    # Days that were not fully scanned carry null rows, so only a fully scanned window must add up exactly.
    exact = all(row['scan'] == 'complete' for row in days)
    return all(day == whole if exact else day <= whole for day, whole in pairs)


def _telemetry_problems(obj):
    if 'agent_activity_v2' in obj:
        try:
            from activity_projection import valid as activity_valid
        except ImportError:
            return ['unsupported AI activity']
        if not activity_valid(obj['agent_activity_v2']):
            return ['invalid AI activity counts or coverage']
    if 'business_detail_v1' in obj:
        try:
            from activity_projection import valid_business_detail
        except ImportError:
            return ['unsupported business detail']
        if not valid_business_detail(obj['business_detail_v1'], obj.get('agent_activity_v2')):
            return ['invalid business detail']
    if 'quality_changes_v1' in obj:
        try:
            from quality_changes import valid_quality_changes
        except ImportError:
            return ['unsupported setup comparison']
        if not valid_quality_changes(obj['quality_changes_v1']):
            return ['invalid setup comparison']
    if 'all_tasks_v1' in obj:
        if 'agent_activity_v2' not in obj:
            return ['invalid all-task parent']
        from activity_projection import valid_all_tasks
        if not valid_all_tasks(obj['all_tasks_v1'], obj['agent_activity_v2']):
            return ['invalid all-task counts or coverage']
    if 'input_activity_v1' in obj:
        try:
            from input_activity import valid
        except ImportError:
            return ['invalid input activity']
        if not valid(obj['input_activity_v1']):
            return ['invalid input activity']
    if 'observed_activity_v1' in obj:
        try:
            from observed_activity import valid as observed_valid
        except ImportError:
            return ['invalid observed activity']
        if ('input_activity_v1' not in obj
                or not observed_valid(obj['observed_activity_v1'], obj['input_activity_v1'], obj.get('domain_slices'))):
            return ['invalid observed activity']
    if 'practice_v1' in obj:
        try:
            from practice import valid as valid_practice
        except ImportError:
            return ['invalid practice']
        if not valid_practice(obj['practice_v1']):
            return ['invalid practice']
    if 'raw_skeleton_v1' in obj and (errors := raw_structural_problems(obj['raw_skeleton_v1'])):
        return errors
    for key, validate in (('subscription_usage', _valid_subscription_usage),
                          ('extended_telemetry', _valid_extended_telemetry),
                          ('domain_slices', _valid_domain_slices),
                          ('ateam_v2_dials', _valid_v2_dials),
                          ('benchmark_daily', _valid_benchmark_share),
                          ('binding', _valid_binding)):
        if key in obj and not validate(obj[key]):
            return [f'invalid {key} schema']
    return []


def is_extended(obj):
    return isinstance(obj, dict) and (obj.get('format') == EXTENDED_FORMAT or 'local_result' in obj)


def extended_problems(obj, legacy_problems):
    if not isinstance(obj, dict):
        return ['invalid Share-4 structure']
    # Reject before schema diagnostics can quote an unexpected key.
    if (EXTENSION_FIELDS & obj.keys()) or 'interface' in obj:
        try:
            validate_share4_extension(obj)
        except ValueError as exc:
            return [str(exc)]
    if errors := _telemetry_problems(obj) or screening_problems(obj):
        return errors
    # Optional fields are omitted on generation when invalid or disabled. A
    # supplied Share-4 snapshot must not bypass these same checks at preview.
    validated = optional_telemetry(obj)
    raw_keys = {'raw_models_v1': 'models', 'raw_harnesses_v1': 'harnesses'}
    if any(key in obj and (key not in validated or not same(obj[key], validated[key]))
           for key in OPTIONAL_FIELDS if key not in raw_keys):
        return ['invalid or disabled optional telemetry']
    for key, kind in raw_keys.items():
        if key not in obj:
            continue
        try:
            from raw_telemetry import valid_wire_identifier_counts
            if LEVEL1_TELEMETRY_UPLOAD and valid_wire_identifier_counts(obj[key], kind):
                if kind == 'harnesses' and 'opencode' not in WIRE_PROVIDERS and any(
                        row['id'] == 'opencode' for row in obj[key]):
                    return ['invalid or disabled optional telemetry']
                continue
        except (ImportError, ValueError, TypeError):
            pass
        return ['invalid or disabled optional telemetry']
    base = {k: v for k, v in obj.items() if k not in ('local_result', 'screening', 'interface') and k not in EXTENSION_FIELDS
            and k not in TELEMETRY_FIELDS and k not in OPTIONAL_FIELDS}
    base['format'] = 'agent-diagnostic-share-2'
    errors = legacy_problems(base)
    counts = obj.get('screening')
    if (not isinstance(counts, dict) or set(counts) != {'redacted', 'dropped', 'rule_version'}
            or not all(count(v) for v in counts.values())
            or counts['rule_version'] != SCREEN_RULE_VERSION):
        errors.append('invalid or missing screening counts')
    local = obj.get('local_result')
    required = {'package_version', 'window', 'counts', 'measures', 'tool_version', 'setup', 'au_signs', 'providers'}
    if (obj.get('format') != EXTENDED_FORMAT or not isinstance(local, dict)
            or not required <= local.keys() <= (LOCAL_FIELDS | {'names_withheld', 'addon_counts'})):
        return errors + ['invalid local_result field set']
    if not _valid_scope(local.get('scope')):
        errors.append('invalid or missing local_result.scope' if 'scope' in local else
                      'invalid or missing local_result.scope: if an older package prepared this work folder, '
                      'run prepare again, then share-check')
    else:
        scope = local['scope']
        signs = local['au_signs']
        run = signs.get('run') if isinstance(signs, dict) else None
        if (not isinstance(run, dict) or not same(run.get('sdk_included'), scope['sdk_included'])
                or ('default' if run.get('window_mode') == 'fallback' else run.get('window_mode')) != scope['window_mode']):
            errors.append('local_result.scope does not match the run')
    if 'names_withheld' not in local:
        # 7.24: a file with add-on names is refused here, before any preview or upload.
        errors.append('the results file includes add-on names; make a fresh preview with this Checkup version')
    else:
        readings = local.get('addon_counts')
        if (local['names_withheld'] is not True or not isinstance(local['providers'], dict)
                or not local['providers'].keys() <= set(WIRE_PROVIDERS)
                or not isinstance(readings, dict) or readings.keys() != local['providers'].keys()
                or any(not isinstance(row, dict) or row.keys() != set(_ADDON_GROUPS)
                       or any(v is not None and not count(v) for v in row.values())
                       for row in readings.values())
                or not same(obj, without_names(obj))):
            errors.append('invalid names_withheld variant')
    if any(not same(base.get(key), local[key]) for key in ('tool_version', 'window', 'counts')):
        errors.append('local_result does not match the summary')
    return errors


def local_problems(obj, out):
    if not is_extended(obj):
        return []
    try:
        local = json.loads((out / 'diagnostic-package.json').read_bytes())
        local = local.get('_upload', local)
        # Previously generated Share-4 files did not carry the dial telemetry.
        for key in _DIAL_TELEMETRY_FIELDS:
            if key not in obj:
                local.pop(key, None)
        rebuilt = extended_payload(obj, local)
        if (all(same(obj[key], rebuilt[key]) for key in ('local_result', 'screening'))
                and all((key in obj) == (key in rebuilt) and same(obj.get(key), rebuilt.get(key))
                        for key in (*EXTENSION_FIELDS, *TELEMETRY_FIELDS, *OPTIONAL_FIELDS, 'interface'))):
            return []
    except (KeyError, OSError, ValueError):
        pass
    return ['local_result does not match the generated Checkup package']


def model_preview_lead(lead, obj):
    """Keep setup family names separate from optional public model-turn counts."""
    if 'raw_models_v1' not in obj:
        return lead
    return (lead.replace('Models are listed by family only.', 'Setup models are listed by family only.')
            + ' Additional model-turn counts use exact registered public model identifiers; '
              'unregistered local identifiers are grouped as redacted.')


def short_contents(obj):
    """The plain list the person reads before the upload question. A reading can be missing in any run, so the list says what the
    file can include; a part that is a block of its own is named only when the file has it."""
    hours = 'how many messages were sent in each hour of the day, ' if 'extended_telemetry' in obj else ''
    records = ['- Rows of numbers, one per session and one per checked task: length, size, kind of work, tools used, refused permissions, '
               'and whether you accepted the result or sent it back. No text.'] if 'raw_skeleton_v1' in obj else []
    practice = ', and the result of a short exercise your AI assistant did' if 'practice_v1' in obj else ''
    plan = ['- Your subscription: plan, how it is billed, how much of the limits you used, and whether extra credits or extra usage are on.'
            ] if 'subscription_usage' in obj else []
    code = (', and a one-way code that recognises it in your account'
            if (obj.get('binding') or {}).get('machine_fingerprint') else '')
    withheld = (obj.get('local_result') or {}).get('names_withheld') is True      # the company edition sends the names
    names = [] if withheld else ['- The names of your skills, MCP servers and plugins.']
    never = 'your messages, code, file contents, your name'
    never += (', the name of this computer, or the names of your skills, MCP servers and plugins.' if withheld
              else ', or the name of this computer.')
    return ['What this file can include:',
            f'- How much you and your AI agents worked: counts, dates, {hours}your time zone.',
            *records,
            f'- Your results for five ways of working, tasks and rework{practice}.',
            '- Your AI tools and models, usage and estimated cost.',
            *plan,
            '- Your settings: permissions, sandbox, hooks, and how many skills, MCP servers and plugins were used or switched on.',
            *names,
            f'- Basic facts about this computer{code}.',
            'If something was not found on this computer, the file marks it as missing, leaves it out or shows 0.',
            f'Not in this file: {never}']


def _telemetry_summary(obj, lang='en'):
    observed = []
    if 'observed_activity_v1' in obj:      # every field in words, in the preview of a file that carries it (safeguard 1)
        from observed_activity import preview_lines
        observed = ['', *preview_lines(obj)]
    lines = _telemetry_categories(obj, lang)
    if 'agent_activity_v2' in obj:
        block = obj['agent_activity_v2']
        readers = ', '.join({'claude-code': 'Claude Code', 'codex': 'Codex', 'antigravity': 'Antigravity'}[p] for p in block['readers'])
        lines.extend(['', f'AI activity over 14 days for {readers} and linked workers.',
                      'This includes AI agent and user chat peaks, active and occupied minutes, SDK use, human-led, '
                      'automated and unknown activity, identity conflicts and history coverage.',
                      'Business counts include reviewed jobs, jobs AI reported completing, acceptance, completion '
                      'messages, unresolved claims, eligible and labelled items and review coverage.',
                      'No messages, identifiers or file paths are included in these counts. '
                      'If the file changes, review the new preview and approve it again.'])
    if 'all_tasks_v1' in obj:
        tasks = obj['all_tasks_v1']
        message_unit = 'message' if tasks['claim_messages'] == 1 else 'messages'
        lines.append(f"All task types ({tasks['coverage']} coverage): {tasks['checked_tasks']} identified, "
                     f"{tasks['claimed_tasks']} reported complete, {tasks['claim_messages']} completion {message_unit}, "
                     f"{tasks['unresolved_claims']} unresolved. Only counts and coverage are included.")
    if 'business_detail_v1' in obj:
        detail = obj['business_detail_v1']
        jobs = obj['agent_activity_v2']['jobs']
        lines.append(f"Business tasks: you accepted {detail['accepted_claimed']} of the "
                     f"{jobs['unique_business_jobs_claimed']} AI reported finishing. Acceptance means written confirmation. Uncertain category: "
                     f"{detail['uncertain']} overall, including {detail['uncertain_claimed']} reported finished.")
    for q in obj.get('quality_changes_v1', []):
        client = {'claude': 'Claude Code', 'codex': 'Codex'}[q['client']]
        kind = {'version': 'version', 'model': 'model', 'effort': 'reasoning effort', 'joint': 'several settings'}[q['kind']]
        change = kind if q['kind'] == 'joint' else f"{kind} {q['old']} to {q['new']}"
        effort = 'recorded' if q['effort_known'] else 'unknown'
        lines.append(f"{client}: {change}. Old setting last seen {q['last_old']}, new setting first seen {q['first_new']}. "
                     f"{q['days']} days per period. Rework before: {q['before_pct']:g}% ({q['before_n']} tasks). "
                     f"After: {q['after_pct']:g}% ({q['after_n']} tasks). Reasoning effort: {effort}.")
    return lines + observed


def _telemetry_categories(obj, lang='en'):
    categories = {
        'business_detail_v1': 'counts of accepted completions and uncertain business categories',
        'quality_changes_v1': 'local dates, setup changes, comparable task counts and rework rates',
        'input_activity_v1': 'Aggregate activity counts over the 14 days: for each request, how many minutes the AI agent worked and how many tool calls it tried, plus overlapping sessions and a first-week/second-week split. No content, dates, names or file paths.',
        'practice_v1': 'Results of a short practice exercise the assistant ran: which of 4 answers were correct, and how many seconds it took.',
        'raw_skeleton_v1': 'anonymized session and task counts and durations',
        'subscription_usage': 'subscription plan tier, billing type, utilization and estimated API costs',
        'domain_slices': 'anonymized work mix counts and percentages by domain',
        'ateam_v2_dials': 'Five Dials scores, measurement flags and estimated rework',
        'benchmark_daily': '14-day daily benchmark counts: tasks, outcomes, returns, missing proof and review coverage',
        'extended_telemetry': 'hourly activity buckets and tool-use statistics',
        'provider_minutes_v1': 'active session-minutes by LLM provider, with mixed and unknown minutes',
        'au_work_slices_v1': 'opaque work-stream counts and rework, missing-proof and takeover rates',
        'au_rework_profile_v1': 'rework cause counts and loop-depth totals',
        'au_task_outcomes_v1': 'opaque tracked-task counts and shipped, hand-edited, dropped and unrecorded outcomes',
        'raw_models_v1': 'turn counts by exact registered public model identifiers, with unregistered IDs grouped as redacted',
        'raw_harnesses_v1': 'session counts by known public AI harness, with unregistered names grouped as other',
    }
    readings = [label for key, label in categories.items() if key in obj]
    if not readings:
        return []
    contents = ', '.join(readings)
    return [f'Additional data: {contents}. These fields contain no message text, code, file paths, or secrets.']


def preview_summary(obj, lang='en'):
    if not is_extended(obj):
        return 'Contains aggregate counts, ranges, and setup facts.'
    local = obj['local_result']
    # 7.24: the free Checkup keeps add-on counts only, never names.
    counts = obj['screening']
    lines = [f"The check hid parts of text or entire values in {counts['redacted']} places.",
             f"The check removed {counts['dropped']} items that failed screening."]
    lines.extend(_telemetry_summary(obj, 'en'))
    labels = ('Skills', 'MCP servers', 'Plugins')
    unavailable = 'not available'
    lines += ['', SHARE4_WITHHELD['en']]
    for provider, readings in sorted((local.get('addon_counts') or {}).items()):
        lines.append({'claude': 'Claude Code', 'codex': 'Codex', 'antigravity': 'Antigravity', 'gemini': 'Gemini CLI', 'opencode': 'OpenCode', 'kimi': 'Kimi Code'}[provider])
        for label, group in zip(labels, _ADDON_GROUPS):
            value = readings[group]
            lines.append(f"  {label}: {unavailable if value is None else value}")
    return '\n'.join(lines)


EXTENSION_FIELDS = frozenset(('run_kind', 'health_window', 'setup_health'))
MAX_SHARE_BYTES = 5_242_880
_SLUG = re.compile(r'[a-z0-9]+(?:[-_][a-z0-9]+)*')
_VERSION_TAG = re.compile(
    r'(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)'
    r'(?:-(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][A-Za-z0-9-]*)'
    r'(?:\.(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][A-Za-z0-9-]*))*)?'
    r'(?:\+[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*)?')


def _safe_health_string(value, pattern):
    return (isinstance(value, str) and len(value) <= 64 and pattern.fullmatch(value)
            and not _credential(value, name=True) and not _opaque(value)
            and not _redact_contacts_and_paths(value)[1])


def _health_count(value):
    return type(value) is int and 0 <= value <= 2_147_483_647


def _health_counts(obj, fields):
    return _keys(obj, fields) and all(_health_count(value) for value in obj.values())


def _module_ids(rows, fields):
    _require(type(rows) is list, 'module list')
    ids = set()
    for row in rows:
        _require(_keys(row, fields) and _safe_health_string(row['id'], _SLUG), 'module entry')
        _require(row['id'] not in ids, 'duplicate module id')
        ids.add(row['id'])
    return ids


def validate_setup_health(health):
    """Validate the five screened sections. Errors contain schema labels only."""
    _require(_keys(health, 'installed_modules lease_health rule_integrity cross_validation_adoption addon_usage'),
             'setup_health fields')
    modules = health['installed_modules']
    ids = _module_ids(modules, 'id version latest_version')
    _require(1 <= len(modules) <= 64 and 'base' in ids, 'installed_modules')
    for row in modules:
        _require(_safe_health_string(row['version'], _VERSION_TAG) and
                 (row['latest_version'] is None or _safe_health_string(row['latest_version'], _VERSION_TAG)),
                 'module version')
    _require(health['lease_health'] in ('valid', 'expiring', 'grace', 'invalid'), 'lease_health')
    rules = health['rule_integrity']
    _require(rules is None or _health_counts(rules, 'intact overridden shadowed missing'), 'rule_integrity')
    cv = health['cross_validation_adoption']
    if cv is not None:
        fields = 'rounds ACCEPT REVISE P1 P2 eligible_tasks reviewed_tasks'
        _require(_keys(cv, fields + ' share') and all(_health_count(cv[name]) for name in fields.split()),
                 'cross_validation_adoption fields and counts')
        eligible, reviewed = cv['eligible_tasks'], cv['reviewed_tasks']
        _require(cv['ACCEPT'] + cv['REVISE'] == cv['rounds'] and reviewed <= eligible,
                 'cross_validation_adoption totals')
        share = cv['share']
        _require((type(share) in (int, float) and share == round(reviewed / eligible, 6))
                 if eligible else share is None, 'cross_validation_adoption share')
    usage = health['addon_usage']
    _require('base' not in _module_ids(usage, 'id uses state'), 'addon_usage module id')
    for row in usage:
        uses = row['uses']
        _require(uses is None or _health_count(uses), 'addon_usage uses')
        expected = None if uses is None else 'active' if uses else 'idle'
        _require(row['state'] == expected, 'addon_usage state')


def validate_share4_extension(payload, *, data=None):
    """Raise ValueError for an invalid Share-4 extension, including its wire size.

    Pass the original bytes as data at intake. The legacy Share-4 validator
    continues to own fields outside this extension.
    """
    from measurement_window import MeasurementWindow

    _require(isinstance(payload, dict) and payload.get('format') == EXTENDED_FORMAT, 'Share-4 format')
    if 'interface' in payload:
        _require(payload['interface'] in ('paseo', None), 'interface')
    fields = EXTENSION_FIELDS & payload.keys()
    if data is not None:
        if fields:
            _require(len(data) <= MAX_SHARE_BYTES, 'Share-4 exceeds 5 MiB')
        try:
            decoded = json.loads(data.decode('utf-8'), object_pairs_hook=unique_object)
            matches = same(decoded, payload)
        except (ValueError, RecursionError):
            raise ValueError('Invalid Share-4 JSON value') from None
        _require(matches, 'Share-4 bytes do not match the payload')
    if not fields:
        return
    try:
        encoded = json.dumps(payload, allow_nan=False).encode('utf-8')
    except (TypeError, ValueError, OverflowError, RecursionError):
        raise ValueError('Invalid Share-4 JSON value') from None
    if data is None:
        _require(len(encoded) <= MAX_SHARE_BYTES, 'Share-4 exceeds 5 MiB')
    kind = payload.get('run_kind')
    _require(kind in ('baseline', 'health_check'), 'run_kind')
    if kind == 'baseline':
        _require(fields == {'run_kind'}, 'baseline fields')
        return
    bounds = payload.get('health_window')
    _require(_keys(bounds, 'since until'), 'health_window fields')
    _require(all(isinstance(value, str) and re.fullmatch(
        r'[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]{1,6})?(?:Z|\+00:00)', value)
        for value in bounds.values()), 'health_window must use UTC RFC3339 timestamps')
    MeasurementWindow(**bounds)
    if 'setup_health' in fields:
        validate_setup_health(payload['setup_health'])


SHARE4_SUMMARY = {'en': ('The file for 8Hats contains a summary of how you use AI and details about your setup. Skill, MCP server and plugin names are not included, only their counts.', 'Your chats and file contents are never included in this file.', 'Nothing is sent unless you say yes to uploading this file.')}
SHARE4_CONSENT = {'en': ('The file includes results for five ways of working, activity counts and dates, your time zone, working durations, the share of work at night, usage and estimated cost, as precise figures and as ranges, and details about your AI agent setup (OS, shell, setup model families, the exact labeller model ID (or "other"), and counts of skills, MCP servers and plugins). It includes permission and sandbox settings, hooks, and readings on whether standing instructions reach your AI agents.', 'It also includes how the readings were made and checked, work and handoff patterns, time-saving estimates, and the measure you chose to track, if any.', 'We keep a few basic facts about this computer and your AI assistant — the operating system and its version, the chip type, which assistant you use and its version. To recognise this computer in your account, the Checkup sends a one-way code made from this computer’s system ID and your account; the ID itself never leaves the computer.', 'No computer name, user name, file paths or serial numbers are included.', 'The check removes values that look like keys, tokens or passwords, or hides them with [REDACTED]. It also hides email addresses and full file paths.', 'Only authorized 8Hats staff can see the full contents. In your 8Hats account, you see only a short line (AI agent and OS) and your report. On the Reports page of your 8Hats account, you can delete Checkups one by one or all at once.')}
SHARE4_CATEGORIES = {'en': '- Your AI use and results\n- Aggregate activity counts over the 14 days: for each request, how many minutes the AI agent worked and how many tool calls it tried, plus overlapping sessions and a first-week/second-week split. No content, dates, names or file paths. The file can also include 14-day AI agent and chat peaks, active minutes including linked workers, SDK and automation counts, AI-reported business jobs and review coverage. Review the file and approve it separately before upload.\n- Results of a short practice exercise the assistant ran: which of 4 answers were correct, and how many seconds it took.\n- Your setup\n- A few basic facts about this computer\n- Counts of add-ons\n\nEverything in the file:'}
SHARE4_OPEN = {'en': 'Open the file before deciding. If it changes, you need a fresh preview and must say yes again.'}
SHARE4_BENEFIT = {'en': 'Uploading saves your Short Report in your 8Hats account → Reports so you can open it there and track changes across runs. Uploading does not opt you in. On a free account, opening the Detailed Report requires joining the 8Hats AI Executive Benchmark publicly or anonymously, sharing only aggregate metrics, never your chats. On a paid plan, you can keep your results private and still open the Detailed Report. If you say no, you keep this report on your computer.'}
SHARE4_WITHHELD = {'en': 'Add-ons (counts only, no names)'}
SHARE4_BINDING = 'We keep a few basic facts about this computer and your AI assistant — the operating system and its version, the chip type, which assistant you use and its version. To recognise this computer in your account, the Checkup sends a one-way code made from this computer’s system ID and your account; the ID itself never leaves the computer.'
SHARE4_BINDING_NOTE = 'No computer name, user name, file paths or serial numbers are included.'
SHARE4_PREVIEW_LEAD = 'This is the file that will be uploaded: counts, dates and setup details. Skill, plugin and connector (MCP server) names are not included. Setup models are listed by family; the labeller model is included as its exact model ID (or "other"). No message text, code or file contents.'
