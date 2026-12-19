"""Pluggable history reader adapter registry and loader (CR-05).

Resolves each harness's reader adapter dynamically from the compiled registry
(`registry.json` -> `harnesses[id].telemetry.reader_module`), with a strict
allowlist regex guard before `importlib.import_module` and a fallback map for
older checkouts without `registry.json`. Stdlib-only Python 3.9+.
"""
import importlib
import re

import registry_loader
from readers._common import NormalizedSessionStream

READER_MODULE_RE = re.compile(r'readers\.[a-z][a-z0-9_]*')

_FALLBACK_READERS = {
    'claude': 'readers.claude',
    'codex': 'readers.codex',
    'cursor': 'readers.cursor',
    'antigravity': 'readers.antigravity',
    'gemini': 'readers.gemini',
    'grokbot': 'readers.grokbot',
    'hermes': 'readers.hermes',
    'kimi': 'readers.kimi',
    'openclaw': 'readers.openclaw',
    'opencode': 'readers.opencode',
    'paseo': 'readers.paseo',
}


def _validate_reader_module(mod_name, harness_id):
    if not isinstance(mod_name, str) or not READER_MODULE_RE.fullmatch(mod_name):
        raise ValueError(f'Invalid reader_module {mod_name!r} for harness {harness_id!r}')
    return mod_name


def get_reader(harness_id, *, path=None):
    """Load and return the reader module for harness_id from registry_loader.

    Refuses any reader_module outside `readers.<identifier>` before importing.
    """
    if not isinstance(harness_id, str) or not harness_id:
        raise ValueError(f'Invalid harness_id: {harness_id!r}')
    reg = registry_loader.load(path)
    if reg is not None:
        entry = registry_loader.harness(harness_id, path=path)
        if not isinstance(entry, dict):
            raise ValueError(f'Unknown harness in registry: {harness_id!r}')
        mod_name = (entry.get('telemetry') or {}).get('reader_module')
    else:
        mod_name = _FALLBACK_READERS.get(harness_id)
        if mod_name is None:
            raise ValueError(f'Unknown harness: {harness_id!r}')
    _validate_reader_module(mod_name, harness_id)
    return importlib.import_module(mod_name)


def registered_readers(*, path=None):
    """Return {harness_id: module} for every harness with a non-null reader_module."""
    reg = registry_loader.load(path)
    if reg is not None:
        out = {}
        for hid, entry in registry_loader.harnesses(path=path).items():
            if isinstance(entry, dict) and (entry.get('telemetry') or {}).get('reader_module'):
                out[hid] = get_reader(hid, path=path)
        return out
    return {hid: get_reader(hid, path=path) for hid in _FALLBACK_READERS}


__all__ = ['NormalizedSessionStream', 'READER_MODULE_RE', 'get_reader', 'registered_readers']
