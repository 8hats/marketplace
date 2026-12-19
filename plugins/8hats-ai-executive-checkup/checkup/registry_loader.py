"""Stdlib-only runtime loader for the compiled Checkup registry (registry.json).

Reads only flat JSON compiled at build time, with exact fallback to
setup_allowlist.json ONLY when registry.json is absent. Fails closed with
RegistryLoadError when an existing registry.json is unreadable, corrupt,
wrong schema version, or missing required keys. Python 3.9+ compatible;
zero third-party imports.
"""
import json
import re
from pathlib import Path

HERE = Path(__file__).resolve().parent
REGISTRY_FILE = 'registry.json'
ALLOWLIST_FILE = 'setup_allowlist.json'


class RegistryLoadError(ValueError):
    """Raised when an existing registry.json is corrupt, invalid, or incomplete."""


_ALLOWLIST_KEYS = (
    'version',
    'price_table_version',
    'models',
    'model_aliases',
    'public_model_families',
    'skills',
    'plugins',
    'mcp_servers',
    'mcp_categories',
    'tool_categories',
    'tool_map',
)
_REQUIRED_STR_KEYS = ('version', 'price_table_version')
_REQUIRED_LIST_KEYS = ('public_model_families', 'skills', 'plugins', 'mcp_categories', 'tool_categories')
_REQUIRED_DICT_KEYS = ('models', 'model_aliases', 'mcp_servers', 'tool_map', 'providers', 'harnesses', 'audit_providers', 'wire_models')
_REQUIRED_WIRE_KEYS = ('exact_ids', 'patterns', 'labeller_models')

_WIRE_PRODUCT_CODES = frozenset({'claude-code', 'codex', 'cursor', 'gemini-cli', 'kimi-code', 'other'})

_DEFAULT_CAPABILITIES = {
    'history_reader': False,
    'subagent_projection': False,
    'tool_trace': False,
    'neighbor_discovery': False,
}

_CACHE = {}


def clear_cache():
    _CACHE.clear()


def _resolve_path(path):
    return Path(path).resolve() if path is not None else (HERE / REGISTRY_FILE).resolve()


def load(path=None):
    """Return the compiled registry dict, or None ONLY when registry.json does not exist.

    Fails closed with RegistryLoadError if registry.json exists but is unreadable,
    truncated, invalid JSON, wrong schema version, or missing required keys.
    """
    target = _resolve_path(path)
    if target in _CACHE:
        return _CACHE[target]
    if not target.exists():
        return None
    if not target.is_file():
        raise RegistryLoadError(f'Compiled registry path is not a file: {target}')
    try:
        raw_text = target.read_text(encoding='utf-8')
    except (OSError, UnicodeDecodeError) as exc:
        raise RegistryLoadError(f'Cannot read compiled registry {target}: {exc}') from exc
    try:
        data = json.loads(raw_text)
    except json.JSONDecodeError as exc:
        raise RegistryLoadError(f'Invalid JSON in compiled registry {target}: {exc}') from exc
    if not isinstance(data, dict) or data.get('registry_schema') != 'checkup-registry-1':
        raise RegistryLoadError(f'Invalid compiled registry schema in {target}')
    missing = [k for k in (*_REQUIRED_STR_KEYS, *_REQUIRED_LIST_KEYS, *_REQUIRED_DICT_KEYS) if k not in data]
    if missing:
        raise RegistryLoadError(f'Compiled registry {target} missing required keys: {", ".join(sorted(missing))}')
    for key in _REQUIRED_STR_KEYS:
        if not isinstance(data[key], str) or not data[key]:
            raise RegistryLoadError(f'Compiled registry {target} has invalid {key!r}')
    for key in _REQUIRED_LIST_KEYS:
        if not isinstance(data[key], list):
            raise RegistryLoadError(f'Compiled registry {target} has invalid {key!r}: expected list')
    for key in _REQUIRED_DICT_KEYS:
        if not isinstance(data[key], dict):
            raise RegistryLoadError(f'Compiled registry {target} has invalid {key!r}: expected dict')
    wire = data['wire_models']
    bad_wire = [k for k in _REQUIRED_WIRE_KEYS if k not in wire or not isinstance(wire[k], list)]
    if bad_wire:
        raise RegistryLoadError(f'Compiled registry {target} has invalid wire_models keys: {", ".join(bad_wire)}')
    _CACHE[target] = data
    return data


def allowlist(path=None):
    """Return the setup allowlist dict from registry.json with exact fallback to setup_allowlist.json."""
    reg = load(path)
    if reg is not None:
        return {k: reg[k] for k in _ALLOWLIST_KEYS}
    fallback = (Path(path).resolve().parent if path is not None else HERE) / ALLOWLIST_FILE
    return json.loads(fallback.read_text(encoding='utf-8'))


def providers(path=None):
    """Return compiled provider entries keyed by provider id."""
    reg = load(path)
    return dict(reg['providers']) if reg is not None else {}


def harnesses(path=None):
    """Return compiled harness telemetry entries keyed by harness id."""
    reg = load(path)
    return dict(reg['harnesses']) if reg is not None else {}


def harness(harness_id, *, path=None):
    """Return one compiled harness entry by id, or None when absent."""
    reg = load(path)
    if reg is not None:
        entry = reg['harnesses'].get(harness_id)
        return dict(entry) if isinstance(entry, dict) else None
    return None


def _is_active(entry):
    return isinstance(entry, dict) and entry.get('status', 'active') == 'active'


def history_providers(*, default=None, path=None, include_draft=False):
    """Return active history-reader harness IDs with an audit-mapped provider, plus 'other'."""
    reg = load(path)
    if reg is not None:
        provs = reg['providers']
        found = [
            hid for hid, entry in reg['harnesses'].items()
            if isinstance(entry, dict)
            and (include_draft or _is_active(entry))
            and (entry.get('telemetry') or {}).get('capabilities', {}).get('history_reader')
            and isinstance(entry.get('default_provider'), str)
            and isinstance(provs.get(entry['default_provider']), dict)
            and provs[entry['default_provider']].get('audit_key') is not None
        ]
        base = [h for h in (default or ()) if h in found]
        extra = [h for h in sorted(found) if h not in base]
        return tuple(base + extra + ['other'])
    return tuple(default) if default is not None else ('other',)


def delegation_ops(harness, *, default=None, path=None):
    """Return the delegation_ops mapping for one harness."""
    reg = load(path)
    if reg is not None:
        entry = reg['harnesses'].get(harness)
        if isinstance(entry, dict):
            ops = (entry.get('telemetry') or {}).get('delegation_ops')
            if isinstance(ops, dict):
                return dict(ops)
    return dict(default) if default is not None else {}


def ask_user_tools(*, default=None, path=None, include_draft=False):
    """Return the union of ask_user_tools across registered active harnesses."""
    reg = load(path)
    if reg is not None:
        out = set()
        for entry in reg['harnesses'].values():
            if isinstance(entry, dict) and (include_draft or _is_active(entry)):
                tools = (entry.get('telemetry') or {}).get('ask_user_tools')
                if isinstance(tools, list):
                    out.update(t for t in tools if isinstance(t, str) and t)
        if out:
            return out
    return set(default) if default is not None else set()


def audit_providers(*, default=None, path=None):
    """Return the lowercase alias -> audit provider mapping."""
    reg = load(path)
    if reg is not None:
        return dict(reg['audit_providers'])
    return dict(default) if default is not None else {}


def history_names(*, default=None, path=None, include_draft=False):
    """Return active harness id -> display name mapping plus unknown fallback."""
    reg = load(path)
    if reg is not None:
        out = {hid: entry['display_name'] for hid, entry in reg['harnesses'].items()
               if isinstance(entry, dict) and (include_draft or _is_active(entry))
               and isinstance(entry.get('display_name'), str)}
        out['unknown'] = 'Unknown'
        return out
    return dict(default) if default is not None else {}


def neighbor_trees(*, default=None, path=None, include_draft=False):
    """Return active harness id -> tuple of history trees for harnesses with neighbor discovery enabled."""
    reg = load(path)
    if reg is not None:
        out = {}
        for hid, entry in reg['harnesses'].items():
            if not (isinstance(entry, dict) and (include_draft or _is_active(entry))):
                continue
            tel = entry.get('telemetry')
            if not isinstance(tel, dict):
                continue
            nd = tel.get('neighbor_discovery') or {}
            roots = tel.get('history_roots') or []
            if nd.get('enabled') and roots and isinstance(roots[0].get('trees'), list):
                out[hid] = tuple(roots[0]['trees'])
        return out
    return dict(default) if default is not None else {}


def neighbor_env_vars(*, default=None, path=None, include_draft=False):
    """Return active harness id -> primary env var for harnesses with neighbor discovery enabled."""
    reg = load(path)
    if reg is not None:
        out = {}
        for hid, entry in reg['harnesses'].items():
            if not (isinstance(entry, dict) and (include_draft or _is_active(entry))):
                continue
            tel = entry.get('telemetry')
            if not isinstance(tel, dict):
                continue
            nd = tel.get('neighbor_discovery') or {}
            roots = tel.get('history_roots') or []
            if nd.get('enabled') and roots and isinstance(roots[0].get('env_var'), str):
                out[hid] = roots[0]['env_var']
        return out
    return dict(default) if default is not None else {}


def capabilities(harness, *, path=None):
    """Return explicit capability tier booleans for one harness (CR-03)."""
    reg = load(path)
    if reg is not None:
        entry = reg['harnesses'].get(harness)
        if isinstance(entry, dict):
            caps = (entry.get('telemetry') or {}).get('capabilities')
            if isinstance(caps, dict):
                return {k: bool(caps.get(k, False)) for k in _DEFAULT_CAPABILITIES}
    return dict(_DEFAULT_CAPABILITIES)


def exact_wire_models(*, default=(), path=None):
    """Return exact Cabinet-allowlisted wire model IDs (e.g. Kimi exact allowlist)."""
    reg = load(path)
    if reg is not None:
        return tuple(x for x in reg['wire_models']['exact_ids'] if isinstance(x, str))
    return tuple(default)


def labeller_models(*, default=(), path=None):
    """Return known labeller model IDs from the compiled registry."""
    reg = load(path)
    if reg is not None:
        return tuple(x for x in reg['wire_models']['labeller_models'] if isinstance(x, str))
    return tuple(default)


def wire_patterns(*, default=(), path=None):
    """Return Cabinet-approved wire model regex patterns from the compiled registry."""
    reg = load(path)
    if reg is not None:
        return tuple(x for x in reg['wire_models']['patterns'] if isinstance(x, str))
    return tuple(default)


def wire_model_allowed(model_id, *, path=None):
    """Return True iff model_id is allowed as a named wire model under CR-04."""
    if not isinstance(model_id, str) or not model_id.isascii():
        return False
    if any(ch.isspace() for ch in model_id):
        return False
    tok = model_id.lower()
    if not (2 <= len(tok) <= 64) or tok in _WIRE_PRODUCT_CODES:
        return False
    reg = load(path)
    if reg is None:
        return False
    wire = reg['wire_models']
    if tok in {x.lower() for x in wire['exact_ids'] if isinstance(x, str)}:
        return True
    for pat in wire['patterns']:
        if isinstance(pat, str) and re.fullmatch(pat, tok):
            return True
    return False


def project_wire_model(model_id, *, path=None):
    """Project any model id onto the Cabinet wire-safe domain, mapping disallowed ids to 'other' (CR-04)."""
    if wire_model_allowed(model_id, path=path):
        return model_id.lower()
    return 'other'


wire_model = project_wire_model
