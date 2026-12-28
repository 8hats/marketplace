"""The confirmed harness + model-provider setups.

Outside this list the detection step and the local short report say that the setup is not tested yet and link the
feedback page. Local only: nothing here goes on the wire. In portion 6b the list moves to the registry's `support` facet.
A test pins the list, so a change here is a reviewed change.
"""
import html
import json
try:
    import registry_loader as _reg
except ImportError:
    _reg = None

FEEDBACK_URL = 'https://app.8hats.ai/dashboard/feedback?topic=report'
_FALLBACK_HARNESS_OF = {
    'claude': 'claude-code', 'codex': 'codex', 'antigravity': 'antigravity',
    'gemini': 'gemini-cli', 'kimi': 'kimi-code',
}
_FALLBACK_DEFAULT_PROVIDER = {
    'claude-code': 'anthropic', 'codex': 'openai', 'antigravity': 'google',
    'gemini-cli': 'google', 'kimi-code': 'moonshot',
}
# Verified cross-provider setups beyond each harness's own default provider.
_EXTRA_CONFIRMED = (
    ('claude-code', 'moonshot'),      # Claude Code on a Kimi Code subscription (checkup-kimi-2)
    ('antigravity', 'anthropic'),     # Antigravity with a Claude model
)
# Registry provider id -> local support-matrix provider name (Moonshot AI uses id 'kimi' / 'kimi-coding' in the registry).
_PROVIDER_SUPPORT_NAME = {'kimi': 'moonshot', 'kimi-coding': 'moonshot'}
_FALLBACK_MODEL_PREFIXES = (
    ('claude', 'anthropic'), ('sonnet', 'anthropic'), ('opus', 'anthropic'), ('haiku', 'anthropic'),
    ('fable', 'anthropic'), ('gpt', 'openai'), ('codex', 'openai'), ('o1', 'openai'), ('o3', 'openai'),
    ('o4', 'openai'), ('gemini', 'google'), ('kimi', 'moonshot'), ('k2', 'moonshot'), ('k3', 'moonshot'),
    ('qwen', 'alibaba'), ('grok', 'xai'), ('deepseek', 'deepseek'), ('glm', 'zhipu'), ('mistral', 'mistral'),
    ('llama', 'meta'),
)


def _derive_tables():
    """Derive HARNESS_OF, DEFAULT_PROVIDER, CONFIRMED, and MODEL_PREFIXES from registry_loader."""
    if _reg is None or _reg.load() is None:
        confirmed = frozenset((*_FALLBACK_DEFAULT_PROVIDER.items(), *_EXTRA_CONFIRMED))
        return dict(_FALLBACK_HARNESS_OF), dict(_FALLBACK_DEFAULT_PROVIDER), confirmed, _FALLBACK_MODEL_PREFIXES
    harness_of = {}
    default_provider = {}
    for hid, entry in _reg.harnesses().items():
        if not isinstance(entry, dict) or entry.get('status', 'active') != 'active':
            continue
        dp = entry.get('default_provider')
        if not isinstance(dp, str) or not dp:
            continue
        code = entry.get('product_code')
        hname = hid if (not isinstance(code, str) or not code or code == 'other') else code
        harness_of[hid] = hname
        default_provider[hname] = _PROVIDER_SUPPORT_NAME.get(dp, dp)
    if not harness_of:
        harness_of = dict(_FALLBACK_HARNESS_OF)
        default_provider = dict(_FALLBACK_DEFAULT_PROVIDER)
    confirmed = frozenset((*default_provider.items(), *_EXTRA_CONFIRMED))
    return harness_of, default_provider, confirmed, _FALLBACK_MODEL_PREFIXES


# (harness, model provider): harness = the program that runs the Checkup and whose history is read; provider = whose model
HARNESS_OF, DEFAULT_PROVIDER, CONFIRMED, MODEL_PREFIXES = _derive_tables()
TEXT = 'This setup is not tested yet: {harness} + {provider}. Tell us how it went: ' + FEEDBACK_URL


def provider_of(model):
    if not isinstance(model, str) or not model or model == 'unparseable':
        return None
    for prefix, provider in MODEL_PREFIXES:
        if model.startswith(prefix):
            return provider
    return 'unknown'


def setups(rr):
    """(harness, provider) pairs this run used, from the run report accumulator (names already W1-screened)."""
    runner = rr.get('runner') or {}
    harness = HARNESS_OF.get(runner.get('harness'))
    declared = runner.get('declared')
    pairs = []
    # Only a setup we positively know is judged: nothing detected and nothing declared is no evidence either way.
    if harness is not None or declared is not None or runner.get('model') is not None:
        if harness is None:
            harness = declared if declared and declared != 'unparseable' else 'unknown'
        provider = provider_of(runner.get('model')) or DEFAULT_PROVIDER.get(harness, 'unknown')
        pairs.append((harness, provider))
    for row in rr.get('harnesses') or ():
        if row.get('known') is False:            # a Paseo provider without a reader of ours
            models = row.get('models') or ()
            pairs.append(('paseo:' + row['name'], provider_of(models[0]['name']) if models else 'unknown'))
    return pairs


def untested(rr):
    seen, out = set(), []
    for pair in setups(rr):
        if pair not in CONFIRMED and pair not in seen:
            seen.add(pair)
            out.append(pair)
    return out


def _left_out(pkg, harness, provider):
    """Do the package's valid provider minutes rule this provider out of the text (provider_minutes)? No minutes of its own say
    nothing about a program whose history we do not read, so such a setup stays unless its provider is under 0.5%."""
    try:
        import au_share
        from provider_minutes import VENDORS, bucket_of, is_minor, unnamed
        block = au_share.optional_telemetry(pkg).get('provider_minutes_v1')
        if not block or provider == 'unknown':
            return False
        code = provider if provider in VENDORS else bucket_of(provider)
        if is_minor(code, block['minutes'][code], block['session_minutes']):
            return True
        return harness in DEFAULT_PROVIDER and code in unnamed((), block['minutes'])
    except Exception:          # no provider minutes in this edition or package: the text stays as it is
        return False


def notices(rr, pkg=None):
    """The lines a reader sees. The setups themselves (untested) do not depend on the package."""
    return [TEXT.format(harness=h, provider=p) for h, p in untested(rr) if not (pkg and _left_out(pkg, h, p))]


MARK = '<!-- untested-setup -->'


def mark_report(path, rr):
    """Put the notice at the top of the local report page (only when the setup is outside the confirmed list)."""
    try:
        pkg = json.loads((path.parent / 'diagnostic-package.json').read_text(encoding='utf-8'))
    except (OSError, ValueError):
        pkg = None
    lines = notices(rr, pkg)
    if not lines:
        return False
    try:
        text = path.read_text(encoding='utf-8')
    except OSError:
        return False
    if MARK in text:
        start = text.index(MARK)
        end = text.index(MARK, start + len(MARK)) + len(MARK)
        text = text[:start] + text[end:]
    items = ''.join(
        f'<p style="margin:0">{html.escape(t.split(FEEDBACK_URL)[0])}<a href="{FEEDBACK_URL}">{FEEDBACK_URL}</a></p>'
        for t in lines)
    note = (f'{MARK}<div role="note" style="margin:12px auto;max-width:960px;padding:10px 14px;border:1px solid #d9a400;'
            f'border-radius:8px;background:#fff8e1;color:#3a2e00;font:14px/1.45 system-ui,sans-serif">{items}</div>{MARK}')
    at = text.find('<body')
    if at < 0:
        return False
    at = text.index('>', at) + 1
    path.write_text(text[:at] + note + text[at:], encoding='utf-8')
    return True
