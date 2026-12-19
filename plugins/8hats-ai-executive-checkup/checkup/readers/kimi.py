"""Kimi Code CLI history reader adapter wrapping kimi_history (CR-05)."""
import history_sources as sources
import kimi_history as kh
from readers._common import (
    NormalizedSessionStream,
    _ReadHealth,
    _norm_usage,
    _open_nofollow,
    _records,
    _strip_user_request_wrapper,
    _window_contains,
    default_native_ids,
    person_text,
)

HARNESS_ID = 'kimi'

# Synchronized by diagnose.read_sessions during a run so native Kimi sessions launched under Paseo are tagged 'sdk'.
PASEO_SESSIONS = frozenset()


def discover(home, errors=None):
    """Discover Kimi Code / legacy Kimi CLI wire.jsonl files under pinned stores."""
    selected = sources.selected(HARNESS_ID, errors) if sources.CURRENT.get() is not None else None
    if selected == []:
        return []
    return kh.log_files(home, errors)


def native_ids(path):
    """Extract candidate native session IDs including the Kimi session folder name."""
    ids = default_native_ids(path, HARNESS_ID)
    ids.add((HARNESS_ID, kh.session_id(path)))
    return ids


def read_file(path, lo, hi, setup_counter=None, health=None, *, au_log=None, event_window=None, paseo_sessions=None, **kwargs):
    """Read one Kimi main-agent wire.jsonl file into a NormalizedSessionStream."""
    import paseo_author as pa
    health = health or au_log or _ReadHealth()
    contains = event_window.contains if event_window else _window_contains(lo, hi, health)
    with _open_nofollow(path) as fh:
        lines = [row for _, row in _records(fh, health, lo, hi, event_window)]
    recs = kh.records(lines)
    fmt = recs.pop()
    if fmt['lines'] and not fmt['known']:
        raise kh.UnsupportedKimiHistory(path, 'no record this version can read')
    if fmt['unknown']:
        health.partial = True          # read what is known, and say the history is partial (_read_sessions)
    sid = kh.session_id(path)
    if setup_counter is not None:
        setup_counter.root_id = sid
    if paseo_sessions is None:
        paseo_sessions = PASEO_SESSIONS
        if not paseo_sessions:
            import sys
            diag = sys.modules.get('diagnose')
            if diag is not None:
                paseo_sessions = getattr(diag, 'PASEO_SESSIONS', frozenset())
    under_paseo = sid in paseo_sessions
    automated = sid in pa.AUTOMATED
    ev, paseo_seen, paseo_proven = [], under_paseo, under_paseo
    for r in recs:
        stamp = r['time']
        kind = r['kind']
        if event_window and kind in ('input', 'reply'):
            event_window.observe(stamp)
        if kind == 'input':
            text = r['text'] or ''
            if '<paseo-message' in text or '<paseo-system' in text:
                paseo_seen = True
                paseo_proven = True
            elif '<USER_REQUEST>' in text:
                paseo_seen = True
            # A Kimi Code input the CLI itself marks as not visible (an injected prompt) is never the person's.
            person = (not automated and r['visible'] is not False and person_text(_strip_user_request_wrapper(text)))
            d = {'type': 'norm.input', 'content': text, 'human': None}
        elif kind == 'reply':
            calls = r['calls']
            d = {'type': 'norm.reply', 'id': r['id'], 'content': r['text'], 'calls': calls, 'usage': _norm_usage(r['usage'])}
        else:
            d = {'type': 'norm.' + kind, **({'call': r['call'], 'error': r['error']} if kind == 'result' else {})}
        if setup_counter is not None:
            setup_counter.feed(d, stamp, contains(stamp))
        if not contains(stamp):
            continue
        if au_log is not None:
            au_log.feed(d, len(ev), stamp)
        if kind == 'input' and person:
            ev.append((stamp, 'person', person, 0))
        elif kind == 'reply' and (r['text'] or r['calls'] or r['usage']):
            ev.append((stamp, 'agent', r['text'] or '', sum(r['usage']) if r['usage'] else 0))
    if paseo_proven:
        health.paseo = True
    return NormalizedSessionStream('kimi-code', ('sdk' if paseo_seen else True), ev)
