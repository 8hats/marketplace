"""Forward-compatible raw model and harness telemetry (raw_models_v1 + raw_harnesses_v1).

Collects sanitized public model IDs without collapsing newly released public models
(e.g. gemini-4.5-pro, grok-4, minimax-m2.5, deepseek-r2) into 'other', while strictly
redacting paths, URLs, emails, secrets, and private-org/custom model tokens to
'redacted'. Also aggregates per-harness session, turn, active-minute, launcher, and
reader capability tier counts.

Stdlib Python 3.9+ only; zero PyYAML or third-party dependencies.
"""
import datetime as dt
import math
import re

import registry_loader

MODELS_SCHEMA = 'raw-models-1'
HARNESSES_SCHEMA = 'raw-harnesses-1'
REDACTED = 'redacted'
GAP_ACTIVE_SEC = 600.0

MODEL_ID_RE = re.compile(r'^[a-z0-9][a-z0-9._:-]{1,63}$')
HARNESS_SLUG_RE = re.compile(r'^[a-z][a-z0-9_-]{0,31}$')
_UUID_RE = re.compile(r'[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}')
_LONG_HEX_RE = re.compile(r'^[0-9a-f]{16,}$')
_VERSION_SEG_RE = re.compile(r'^\d{1,8}(?:\.\d{1,4}){0,3}$')
_LETTER_VER_RE = re.compile(r'^[vrmkgtabce]\d{1,4}(?:\.\d{1,4}){0,2}[a-z]?$')
_SIZE_OR_PREC_RE = re.compile(r'^\d{1,5}(?:\.\d{1,2})?(?:b|m|k|e|t|o|x|gb|tb|fp8|fp16|bf16|int4|int8|q4|q8)$')
_VER_TAG_RE = re.compile(r'^\d{1,8}(?:\.\d{1,4})?(?:rc\d{0,3}|a\d{0,3}|b\d{0,3})$')
_BRACKET_CTX_SUFFIX_RE = re.compile(r'^([^\[\]]+)\[(\d{1,4}[km])\]$', re.IGNORECASE)

_FORBIDDEN_CHARS = set('/\\@?#&=%~;,\'"()[]{}<>*$!| \t\r\n')
_SECRET_PREFIXES = (
    'sk-', 'pk-', 'rk-', 'ak-', 'ghp_', 'gho_', 'ghu_', 'ghs_', 'ghr_', 'github_pat_',
    'xoxb-', 'xoxp-', 'xoxa-', 'xoxr-', 'akia', 'asia', 'aiza', 'ya29.', 'eyj',
    'ft:', 'arn:', 'bearer', 'token-', 'token_', 'secret-', 'secret_',
    'apikey', 'api_key', 'api-key', 'password', 'passwd', 'auth-', 'auth_',
)
_DOMAIN_TLDS = (
    '.com', '.io', '.org', '.net', '.ai', '.dev', '.co', '.edu', '.gov',
    '.internal', '.local', '.corp', '.lan', '.home',
)
_PRODUCT_CODES = frozenset(('claude-code', 'gemini-cli', 'kimi-code', 'cursor', 'paseo'))

_PUBLIC_PROVIDER_PREFIXES = frozenset((
    'anthropic', 'openai', 'google', 'xai', 'deepseek', 'minimax', 'moonshot',
    'alibaba', 'qwen', 'meta', 'mistral', 'zhipu', 'cohere', 'amazon', 'ai21',
    'perplexity', 'stepfun', 'bytedance', 'tencent', 'baidu', 'ibm', 'nvidia',
    'microsoft', 'allenai', 'upstage', 'reka', 'inception',
))

# Known public model family roots (any future version suffix is preserved verbatim).
_PUBLIC_MODEL_ROOTS = frozenset((
    'claude', 'sonnet', 'opus', 'haiku', 'fable', 'mythos',
    'gpt', 'chatgpt', 'o1', 'o3', 'o4', 'o5', 'codex',
    'gemini', 'gemma',
    'grok',
    'minimax', 'abab',
    'deepseek',
    'kimi', 'moonshot', 'k2', 'k3',
    'qwen', 'qwq',
    'llama',
    'mistral', 'mixtral', 'ministral', 'codestral', 'devstral', 'pixtral', 'magistral',
    'glm', 'chatglm',
    'yi', 'phi', 'command', 'nova', 'titan', 'jamba', 'sonar',
    'step', 'doubao', 'seed', 'hunyuan', 'ernie', 'granite', 'olmo',
    'nemotron', 'falcon', 'starcoder', 'solar', 'reka', 'mercury',
))
_ROOT_WITH_VER_RE = re.compile(
    r'^(' + '|'.join(sorted(_PUBLIC_MODEL_ROOTS, key=len, reverse=True)) + r')(\d{1,4}(?:\.\d{1,4})*[a-z]?)$'
)

# Known public model tier, architecture, and capability qualifiers.
_PUBLIC_QUALIFIERS = frozenset((
    'pro', 'flash', 'lite', 'ultra', 'nano', 'micro', 'mini', 'small', 'medium', 'large',
    'max', 'plus', 'turbo', 'fast', 'instant', 'air', 'spark', 'express', 'heavy', 'light',
    'opus', 'sonnet', 'haiku', 'fable', 'mythos',
    'codex', 'coder', 'coding', 'code', 'chat', 'instruct', 'it', 'base',
    'thinking', 'think', 'reasoner', 'reasoning', 'deep', 'research', 'search',
    'vision', 'vl', 'omni', 'audio', 'realtime', 'live', 'tts', 'stt', 'transcribe',
    'embed', 'embedding', 'image', 'video', 'ocr', 'rerank', 'translate',
    'preview', 'exp', 'experimental', 'alpha', 'beta', 'rc', 'latest', 'stable', 'free',
    'high', 'low', 'xhigh', 'highspeed', 'long', 'ctx', 'extended', 'standard',
    'maverick', 'scout', 'behemoth', 'distill', 'moe', 'dense', 'hybrid',
    'oss', 'open', 'versatile', 'specdec', 'customtools',
    'fp8', 'bf16', 'int4', 'int8', 'awq', 'gguf',
    'sol', 'astra', 'terra', 'luna', 'carbon', 'hydrogen', 'neon', 'helium',
    'orchestrator', 'sky', 'dusk', 'for', 'next', 'zero', 'one',
    'math', 'swe', 'agent', 'agentic', 'tool', 'tools', 'guard', 'shield', 'safety',
    'multilingual', 'a', 'b', 'c', 'l', 'm', 'r', 's', 'v', 'x', 'xl', 'xxl',
))

LAUNCHERS = ('cli', 'desktop', 'ide', 'paseo', 'sdk', 'web', 'native', 'mixed', 'unknown')
READER_TIERS = ('tier2', 'tier1', 'tier0', 'unknown')

_HARNESS_ALIASES = {
    'claude-code': 'claude',
    'claude_code': 'claude',
    'codex-cli': 'codex',
    'codex_cli': 'codex',
    'gemini-cli': 'gemini',
    'gemini_cli': 'gemini',
    'kimi-code': 'kimi',
    'kimi_code': 'kimi',
}
_KNOWN_PUBLIC_HARNESSES = frozenset((
    'claude', 'codex', 'antigravity', 'gemini', 'kimi', 'cursor',
    'opencode', 'openclaw', 'hermes', 'grokbot', 'paseo',
    'windsurf', 'aider', 'cline', 'roo', 'continue', 'copilot',
    'amp', 'goose', 'devin', 'zed', 'other',
))

_MODEL_VAL_KEYS = frozenset(('turns', 'input_tokens', 'output_tokens', 'cache_read'))
_HARNESS_VAL_KEYS = frozenset(('sessions', 'turns', 'active_minutes', 'launcher', 'reader_tier'))


def _safe_nonneg_int(val):
    if isinstance(val, bool) or val is None:
        return 0
    if isinstance(val, float) and not math.isfinite(val):
        return 0
    try:
        n = int(val)
    except (ValueError, TypeError, OverflowError):
        return 0
    return n if n > 0 else 0


def _finite_nonneg(val):
    return isinstance(val, (int, float)) and not isinstance(val, bool) and math.isfinite(val) and val >= 0


def _registry_exact_models(path=None):
    try:
        exact = set(x.lower() for x in registry_loader.exact_wire_models(path=path))
        exact.update(x.lower() for x in registry_loader.labeller_models(path=path))
        return exact
    except registry_loader.RegistryLoadError:
        return set()


def _is_valid_model_segment(seg):
    if not seg:
        return False
    if _LONG_HEX_RE.fullmatch(seg):
        return False
    if (
        _VERSION_SEG_RE.fullmatch(seg)
        or _LETTER_VER_RE.fullmatch(seg)
        or _SIZE_OR_PREC_RE.fullmatch(seg)
        or _VER_TAG_RE.fullmatch(seg)
        or seg in _PUBLIC_QUALIFIERS
    ):
        return True
    return False


def _is_valid_root_segment(seg):
    if seg in _PUBLIC_MODEL_ROOTS:
        return True
    return bool(_ROOT_WITH_VER_RE.fullmatch(seg))


def sanitize_model_id(raw, *, registry_path=None):
    """Sanitize a raw model ID to a safe lowercase public token or 'redacted'.

    Preserves new public models (gemini-4.5-pro, grok-4, minimax-m2.5, deepseek-r2)
    without collapsing them to 'other', while redacting paths, URLs, emails, secrets,
    and private-org/custom model tokens.
    """
    if not isinstance(raw, str) or not raw:
        return REDACTED
    if not raw.isascii():
        return REDACTED
    candidate = raw
    m_ctx = _BRACKET_CTX_SUFFIX_RE.fullmatch(candidate)
    if m_ctx:
        base_part, ctx_part = m_ctx.group(1), m_ctx.group(2)
        if not base_part or not base_part[-1].isalnum():
            return REDACTED
        candidate = f'{base_part}-{ctx_part}'
    if any(ch in _FORBIDDEN_CHARS or ord(ch) < 32 or ord(ch) == 127 for ch in candidate):
        return REDACTED
    if '..' in candidate:
        return REDACTED

    tok = candidate.lower()
    if not MODEL_ID_RE.fullmatch(tok):
        return REDACTED
    if tok in _PRODUCT_CODES:
        return REDACTED
    if any(tok.startswith(prefix) for prefix in _SECRET_PREFIXES):
        return REDACTED
    if any(tld in tok for tld in _DOMAIN_TLDS):
        return REDACTED
    if _UUID_RE.search(tok):
        return REDACTED

    # Allow known exact public model IDs from the compiled registry.
    if tok in _registry_exact_models(registry_path):
        return tok

    # Handle optional public provider prefix (e.g. openai:gpt-5.2-mini).
    body = tok
    if ':' in tok:
        prefix, rest = tok.split(':', 1)
        if prefix in _PUBLIC_PROVIDER_PREFIXES and rest:
            body = rest

    parts = [p for p in re.split(r'[-_:]', body) if p]
    if not parts:
        return REDACTED
    if not _is_valid_root_segment(parts[0]):
        return REDACTED
    if len(parts) == 1:
        # Single-segment ID must include a version/digit (e.g. o3, gpt4o, qwen3), not a bare word.
        if not any(ch.isdigit() for ch in parts[0]):
            return REDACTED
        return tok

    for seg in parts[1:]:
        if not _is_valid_model_segment(seg):
            return REDACTED

    return tok


def sanitize_harness_slug(raw, *, registry_path=None):
    """Normalize a harness identifier to a safe public slug or 'other'."""
    if not isinstance(raw, str) or not raw.strip() or not raw.isascii():
        return 'other'
    if any(ch in _FORBIDDEN_CHARS for ch in raw.strip()):
        return 'other'
    slug = raw.strip().lower()
    slug = _HARNESS_ALIASES.get(slug, slug)
    if not HARNESS_SLUG_RE.fullmatch(slug):
        return 'other'
    known = set(_KNOWN_PUBLIC_HARNESSES)
    try:
        known.update(registry_loader.harnesses(path=registry_path).keys())
    except registry_loader.RegistryLoadError:
        pass
    return slug if slug in known else 'other'


def _extract_usage_tokens(usage):
    """Extract (input_tokens, output_tokens, cache_read) from provider-specific usage dicts."""
    if not isinstance(usage, dict):
        return 0, 0, 0

    inp = _safe_nonneg_int(
        usage.get('input_tokens')
        if 'input_tokens' in usage
        else usage.get('prompt_tokens', usage.get('promptTokenCount'))
    )
    out = _safe_nonneg_int(
        usage.get('output_tokens')
        if 'output_tokens' in usage
        else usage.get('completion_tokens', usage.get('candidatesTokenCount'))
    )

    cache_read = None
    for key in ('cache_read', 'cache_read_input_tokens', 'cached_input_tokens', 'cachedContentTokenCount'):
        if key in usage and usage[key] is not None:
            cache_read = _safe_nonneg_int(usage[key])
            break
    if cache_read is None:
        details = usage.get('input_tokens_details') or usage.get('prompt_tokens_details')
        if isinstance(details, dict):
            cache_read = _safe_nonneg_int(details.get('cached_tokens'))
        else:
            cache_read = 0

    return inp, out, cache_read


def _iter_model_turns(session):
    """Yield (raw_model_id, input_tokens, output_tokens, cache_read) per model turn in a session."""
    counter = session.get('setup_counter') or {}
    turns = counter.get('turns')
    if isinstance(turns, list) and turns:
        for row in turns:
            if not isinstance(row, dict):
                continue
            raw_model = row.get('model')
            if raw_model is None:
                continue
            usage = row.get('usage') if isinstance(row.get('usage'), dict) else row
            inp, out, cr = _extract_usage_tokens(usage)
            yield raw_model, inp, out, cr
        return

    direct_turns = session.get('model_turns')
    if not isinstance(direct_turns, list):
        direct_turns = session.get('turns') if isinstance(session.get('turns'), list) else None
    if isinstance(direct_turns, list) and direct_turns:
        for row in direct_turns:
            if not isinstance(row, dict):
                continue
            raw_model = row.get('model')
            if raw_model is None:
                continue
            usage = row.get('usage') if isinstance(row.get('usage'), dict) else row
            inp, out, cr = _extract_usage_tokens(usage)
            yield raw_model, inp, out, cr
        return

    if session.get('model') is not None:
        raw_model = session['model']
        usage = session.get('usage') if isinstance(session.get('usage'), dict) else {}
        inp, out, cr = _extract_usage_tokens(usage)
        yield raw_model, inp, out, cr


def collect_raw_models(sessions, *, registry_path=None):
    """Build raw_models_v1: {model_id: {turns, input_tokens, output_tokens, cache_read}}."""
    acc = {}
    for sess in sessions or ():
        if not isinstance(sess, dict):
            continue
        for raw_model, inp, out, cr in _iter_model_turns(sess):
            mid = sanitize_model_id(raw_model, registry_path=registry_path)
            row = acc.get(mid)
            if row is None:
                row = {'turns': 0, 'input_tokens': 0, 'output_tokens': 0, 'cache_read': 0}
                acc[mid] = row
            row['turns'] += 1
            row['input_tokens'] += inp
            row['output_tokens'] += out
            row['cache_read'] += cr
    return {k: acc[k] for k in sorted(acc.keys())}


def _parse_ts(val):
    if isinstance(val, (int, float)) and not isinstance(val, bool) and math.isfinite(val):
        return float(val)
    if isinstance(val, dt.datetime):
        return val.timestamp()
    if isinstance(val, str) and val.strip():
        text = val.strip()
        if text.endswith('Z'):
            text = text[:-1] + '+00:00'
        try:
            return dt.datetime.fromisoformat(text).timestamp()
        except ValueError:
            return None
    return None


def _session_active_minutes(session):
    if _finite_nonneg(session.get('active_minutes')):
        return float(session['active_minutes'])
    events = session.get('events') or ()
    total_sec = 0.0
    last_agent = None
    for ev in events:
        if not isinstance(ev, (tuple, list)) or len(ev) < 2:
            continue
        stamp = _parse_ts(ev[0])
        role = ev[1]
        if stamp is None:
            continue
        if role == 'agent':
            if last_agent is not None:
                delta = stamp - last_agent
                if 0.0 < delta <= GAP_ACTIVE_SEC:
                    total_sec += delta
            last_agent = stamp
    return total_sec / 60.0


def _session_turn_count(session):
    if type(session.get('turns')) is int and session['turns'] >= 0:
        return session['turns']
    counter_turns = (session.get('setup_counter') or {}).get('turns')
    if isinstance(counter_turns, list) and counter_turns:
        return len(counter_turns)
    direct = session.get('model_turns')
    if isinstance(direct, list) and direct:
        return len(direct)
    events = session.get('events') or ()
    if events:
        agent_turns = sum(1 for ev in events if isinstance(ev, (tuple, list)) and len(ev) >= 2 and ev[1] == 'agent')
        if agent_turns:
            return agent_turns
        return sum(1 for ev in events if isinstance(ev, (tuple, list)) and len(ev) >= 2 and ev[1] == 'person')
    return 0


def _session_launcher(session):
    explicit = session.get('launcher')
    if isinstance(explicit, str) and explicit.strip().lower() in LAUNCHERS:
        return explicit.strip().lower()
    source = session.get('source')
    if isinstance(source, str) and source.startswith('paseo:'):
        return 'paseo'
    if session.get('is_sdk') is True:
        return 'sdk'
    meta = (session.get('setup_counter') or {}).get('meta') or {}
    surface = ' '.join(
        str(meta.get(k) or '')
        for k in ('surface', 'entrypoint', 'originator')
    ).lower()
    if any(tok in surface for tok in ('vscode', 'jetbrains', 'ide', 'cursor')):
        return 'ide'
    if 'desktop' in surface:
        return 'desktop'
    if any(tok in surface for tok in ('web', 'cloud')):
        return 'web'
    if 'sdk' in surface:
        return 'sdk'
    if any(tok in surface for tok in ('cli', 'tui')):
        return 'cli'
    if isinstance(source, str) and source.strip():
        return 'native'
    return 'unknown'


def _reader_tier_for(harness_slug, explicit_tier=None, *, registry_path=None):
    if isinstance(explicit_tier, str) and explicit_tier.strip().lower() in READER_TIERS:
        return explicit_tier.strip().lower()
    try:
        caps = registry_loader.capabilities(harness_slug, path=registry_path)
    except registry_loader.RegistryLoadError:
        return 'unknown'
    if caps.get('subagent_projection'):
        return 'tier2'
    if caps.get('history_reader'):
        return 'tier1'
    return 'tier0'


def collect_raw_harnesses(sessions, *, registry_path=None):
    """Build raw_harnesses_v1: {harness_slug: {sessions, turns, active_minutes, launcher, reader_tier}}."""
    acc = {}
    for sess in sessions or ():
        if not isinstance(sess, dict):
            continue
        slug = sanitize_harness_slug(sess.get('provider') or sess.get('harness'), registry_path=registry_path)
        entry = acc.get(slug)
        if entry is None:
            entry = {
                'sessions': 0,
                'turns': 0,
                'active_minutes': 0.0,
                'launchers': set(),
                'tiers': set(),
            }
            acc[slug] = entry
        entry['sessions'] += 1
        entry['turns'] += _session_turn_count(sess)
        entry['active_minutes'] += _session_active_minutes(sess)
        launcher = _session_launcher(sess)
        if launcher != 'unknown':
            entry['launchers'].add(launcher)
        tier = _reader_tier_for(slug, sess.get('reader_tier'), registry_path=registry_path)
        entry['tiers'].add(tier)

    out = {}
    tier_rank = {'tier2': 3, 'tier1': 2, 'tier0': 1, 'unknown': 0}
    for slug in sorted(acc.keys()):
        e = acc[slug]
        if len(e['launchers']) == 1:
            launcher = next(iter(e['launchers']))
        elif len(e['launchers']) > 1:
            launcher = 'mixed'
        else:
            launcher = 'unknown'
        tier = max(e['tiers'], key=lambda t: tier_rank.get(t, 0)) if e['tiers'] else 'unknown'
        out[slug] = {
            'sessions': e['sessions'],
            'turns': e['turns'],
            'active_minutes': round(e['active_minutes'], 1),
            'launcher': launcher,
            'reader_tier': tier,
        }
    return out


def collect_raw_telemetry(sessions, *, registry_path=None):
    """Return both raw_models_v1 and raw_harnesses_v1 in one dict."""
    return {
        'raw_models_v1': collect_raw_models(sessions, registry_path=registry_path),
        'raw_harnesses_v1': collect_raw_harnesses(sessions, registry_path=registry_path),
    }


def valid_raw_models(doc, *, registry_path=None):
    """Strictly validate a raw_models_v1 mapping."""
    if not isinstance(doc, dict):
        return False
    for model_id, row in doc.items():
        if not isinstance(model_id, str):
            return False
        if model_id != REDACTED and sanitize_model_id(model_id, registry_path=registry_path) != model_id:
            return False
        if not isinstance(row, dict) or set(row.keys()) != _MODEL_VAL_KEYS:
            return False
        if not all(type(row[k]) is int and row[k] >= 0 for k in _MODEL_VAL_KEYS):
            return False
    return True


def valid_raw_harnesses(doc, *, registry_path=None):
    """Strictly validate a raw_harnesses_v1 mapping."""
    if not isinstance(doc, dict):
        return False
    for slug, row in doc.items():
        if not isinstance(slug, str) or sanitize_harness_slug(slug, registry_path=registry_path) != slug:
            return False
        if not isinstance(row, dict) or set(row.keys()) != _HARNESS_VAL_KEYS:
            return False
        if not (type(row['sessions']) is int and row['sessions'] >= 0):
            return False
        if not (type(row['turns']) is int and row['turns'] >= 0):
            return False
        if not _finite_nonneg(row['active_minutes']):
            return False
        if row['launcher'] not in LAUNCHERS:
            return False
        if row['reader_tier'] not in READER_TIERS:
            return False
    return True


# Cabinet Share-4 raw_identifier_counts accepts only bounded opaque/public ID counts.
# Local detailed maps retain their existing forward-compatible schema. The wire
# projection requires exact registered public IDs rather than permissive patterns.
MAX_WIRE_IDENTIFIER_ROWS = 128
MAX_WIRE_IDENTIFIER_COUNT = 2147483647
MAX_WIRE_IDENTIFIER_LENGTH = 80
WIRE_IDENTIFIER_RE = re.compile(r'^[a-z0-9][a-z0-9._:/-]{0,79}$', re.ASCII)


def _wire_identifiers(kind):
    if kind == 'models':
        reg = registry_loader.load() or {}
        exact = set(reg.get('models', ()))
        for key in ('exact_ids', 'labeller_models'):
            exact.update(reg.get('wire_models', {}).get(key, ()))
        return {identity for identity in exact if isinstance(identity, str)
                and len(identity) <= MAX_WIRE_IDENTIFIER_LENGTH and WIRE_IDENTIFIER_RE.fullmatch(identity)
                and sanitize_model_id(identity) == identity} | {REDACTED}
    if kind == 'harnesses':
        return set(_KNOWN_PUBLIC_HARNESSES) | {'other'}
    return set()


def wire_identifier_counts(doc, kind):
    """Project model turns or harness sessions into Cabinet's exact count rows.

    Unregistered local identifiers collapse into a neutral bucket. Unrepresentable
    totals fail closed instead of truncating counts or emitting arbitrary aliases.
    """
    if kind == 'models':
        check, count_key, unknown = valid_raw_models, 'turns', REDACTED
    elif kind == 'harnesses':
        check, count_key, unknown = valid_raw_harnesses, 'sessions', 'other'
    else:
        return None
    if not isinstance(doc, dict):
        return None
    allowed = _wire_identifiers(kind)
    counts = {}
    for identity, row in doc.items():
        if not isinstance(identity, str):
            return None
        key = identity if identity in allowed else unknown
        # Validate the complete value, replacing the identifier before checking
        # it. An unknown local alias contributes only to the neutral bucket.
        if not check({key: row}):
            return None
        counts[key] = counts.get(key, 0) + row[count_key]
    rows = [{'id': key, 'count': count} for key, count in sorted(counts.items())]
    return rows if valid_wire_identifier_counts(rows, kind) else None


def valid_wire_identifier_counts(rows, kind):
    if not isinstance(rows, list) or len(rows) > MAX_WIRE_IDENTIFIER_ROWS:
        return False
    allowed = _wire_identifiers(kind)
    if not allowed:
        return False
    seen = set()
    for row in rows:
        if not isinstance(row, dict) or set(row) != {'id', 'count'}:
            return False
        identity, count = row['id'], row['count']
        if (not isinstance(identity, str) or len(identity) > MAX_WIRE_IDENTIFIER_LENGTH
                or not WIRE_IDENTIFIER_RE.fullmatch(identity) or identity not in allowed or identity in seen
                or type(count) is not int or not 0 <= count <= MAX_WIRE_IDENTIFIER_COUNT):
            return False
        seen.add(identity)
    return True
