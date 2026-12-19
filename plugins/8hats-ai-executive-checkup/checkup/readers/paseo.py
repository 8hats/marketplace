"""Paseo SQLite timeline reader adapter wrapping paseo_timeline (CR-05)."""
import errno
from pathlib import Path

import history_sources as sources
from measurement_window import event_timestamp
from readers._common import NormalizedSessionStream, _ReadHealth

HARNESS_ID = 'paseo'


def discover(home, errors=None):
    """Discover Paseo SQLite timeline stores under pinned roots, refusing symlinks."""
    import paseo_author as pa
    selected = sources.selected(HARNESS_ID, errors) if sources.CURRENT.get() is not None else None
    if selected == []:
        return []
    candidates = selected if selected is not None else [pa.db_path(home)]
    files = []
    for cand in candidates:
        p = Path(cand)
        if p.is_dir():
            p = p / 'paseo.db'
        try:
            if not p.is_symlink() and p.is_file():
                files.append(str(p))
        except OSError as error:
            if errors is not None and not isinstance(error, FileNotFoundError):
                errors.append(getattr(error, 'filename', None) or str(p))
    return files


def native_ids(path, *, agent_id=None):
    """Return matching Paseo agent session ID when supplied, else an empty set.

    A single paseo.db holds multiple agents, so the database filename itself never
    identifies an individual session.
    """
    if isinstance(agent_id, str) and agent_id.strip():
        return {(HARNESS_ID, agent_id.strip())}
    return set()


def read_timeline(home, agent_id, lo, hi, setup_counter=None, *, event_window=None, automated=None):
    """Read one Paseo agent's structure-only timeline (returns origin, interactive, events, partial)."""
    import paseo_timeline as pt
    contains = event_window.contains if event_window else lambda stamp: stamp is not None and lo <= stamp < hi
    rows, partial = pt.read_agent(home, agent_id)
    if automated is None:
        automated = pt.index(home).get(agent_id, {}).get('automated', False)
    ev = []
    labelling = False
    for r in rows:
        if r['item_type'] in ('user_message', 'checkup_label'):
            labelling = r['item_type'] == 'checkup_label'
        if labelling:
            continue
        stamp = event_timestamp(r['timestamp']) if isinstance(r['timestamp'], str) else None
        if stamp is None:
            partial = True
            continue
        kind = r['item_type']
        if event_window and kind in ('user_message', *pt.ACTIVITY):
            event_window.observe(stamp)
        if kind == 'user_message':
            d = {'type': 'norm.input', 'content': '', 'human': bool(r['typed']) and not automated or None}
        elif kind in pt.ACTIVITY:
            calls = ([{'id': f"seq{r['seq']}", 'name': pt.TOOL_KIND.get(r['tool_kind'], ''), 'args': {},
                       'status': 'failed' if r['error'] else r['status']}] if kind == 'tool_call' else [])
            d = {'type': 'norm.reply', 'id': f"seq{r['seq']}", 'content': 'x' if r['has_text'] else '', 'calls': calls,
                 'usage': None}
        elif kind == 'compaction':
            d = {'type': 'norm.compaction'}
        else:
            continue
        if setup_counter is not None:
            setup_counter.feed(d, stamp, contains(stamp))
        if not contains(stamp):
            continue
        if kind == 'user_message' and r['typed'] and not automated:
            ev.append((stamp, 'person', '', 0))
        elif kind in pt.ACTIVITY:
            ev.append((stamp, 'agent', '', 0))
    return 'paseo', 'sdk', ev, partial


def read_file(path, lo, hi, setup_counter=None, health=None, *, au_log=None, event_window=None,
              agent_id=None, automated=None, **kwargs):
    """Uniform adapter entry point reading one named Paseo agent from a paseo.db store.

    Production reads iterate agents via read_timeline(). This adapter entry point
    strictly requires `Path(path).name == 'paseo.db'` (refusing symlinks) and a
    non-empty `agent_id` string, raising ValueError otherwise.
    """
    import paseo_author as pa
    health = health or au_log or _ReadHealth()
    p = Path(path)
    if p.name != 'paseo.db':
        raise ValueError(f'Paseo read_file requires a file named paseo.db, got {p.name!r}')
    if not isinstance(agent_id, str) or not agent_id.strip():
        raise ValueError('Paseo read_file requires a non-empty agent_id')
    if p.is_symlink():
        raise OSError(errno.ELOOP, 'Refusing symlink', str(p))
    store = pa.Profile(p.parent)
    origin, interactive, ev, partial = read_timeline(
        store, agent_id.strip(), lo, hi, setup_counter, event_window=event_window, automated=automated,
    )
    if partial:
        health.partial = True
    return NormalizedSessionStream(origin, interactive, ev)
