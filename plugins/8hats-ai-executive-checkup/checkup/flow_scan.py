"""Scan request validation, progress reporting, and benchmark boundary helpers extracted from flow.py."""
from pathlib import Path, PurePath
import datetime as dt
import importlib.util
import json
import math
import os
import sys
import time


def run_request(RunRequestError, _run_request, a, previous=None):
    try:
        return _run_request(a, previous)
    except ValueError as exc:
        raise RunRequestError(str(exc)) from None


def _run_request(MeasurementWindow, _reject_nonfinite, parse_timestamp, utc_text, a, previous=None):
    """Resolve explicit options against a saved preview without moving its scan end."""
    previous = previous or {}
    saved_bounds = previous.get('measurement_window', {})
    since = getattr(a, 'since', None)
    until = getattr(a, 'until', None)
    kind = getattr(a, 'run_kind', None)
    health_file = getattr(a, 'setup_health_file', None)
    setup_health = getattr(a, 'setup_health', None)
    bounds = dict(saved_bounds)
    if since is not None:
        same_start = utc_text(parse_timestamp(since)) == saved_bounds.get('since')
        fixed_end = saved_bounds.get('until') if until is None and same_start else until
        bounds = MeasurementWindow(since, fixed_end).wire()
    elif until is not None:
        if not saved_bounds:
            raise ValueError('--until requires --since.')
        bounds = MeasurementWindow(saved_bounds['since'], until).wire()
    kind = kind if kind is not None else previous.get('run_kind')
    if kind not in (None, 'baseline', 'health_check'):
        raise ValueError('Invalid run kind.')
    request = {'measurement_window': bounds} if bounds else {}
    if kind is not None:
        try:
            import au_share
        except ModuleNotFoundError as exc:
            if exc.name != 'au_share':
                raise
            raise ValueError('Run kind requires a Share-4 build.') from None
        if not au_share.SHARE_EXTENDED:
            raise ValueError('Run kind requires a Share-4 build.')
        request['run_kind'] = kind
    if kind == 'health_check':
        if not bounds or (previous.get('run_kind') != 'health_check' and (since is None or until is None)):
            raise ValueError('Health checks require explicit --since and --until.')
        request['health_window'] = bounds
        if health_file is not None:
            try:
                with Path(health_file).open('rb') as stream:
                    data = stream.read(au_share.MAX_SHARE_BYTES + 1)
                if len(data) > au_share.MAX_SHARE_BYTES:
                    raise ValueError('input too large')
                setup_health = json.loads(data, object_pairs_hook=au_share.unique_object,
                                          parse_constant=_reject_nonfinite)
                au_share.validate_setup_health(setup_health)
            except (OSError, ValueError, RecursionError):
                raise ValueError('Invalid setup-health JSON file.') from None
        if setup_health is None:
            setup_health = previous.get('setup_health')
        if setup_health is not None:
            au_share.validate_share4_extension({'format': au_share.EXTENDED_FORMAT,
                                                'run_kind': kind, 'health_window': bounds,
                                                'setup_health': setup_health})
            request['setup_health'] = setup_health
    elif health_file is not None or setup_health is not None:
        raise ValueError('Setup health requires --run-kind health_check.')
    if bounds and getattr(a, 'days', None) is not None:
        raise ValueError('--days cannot be combined with explicit measurement bounds.')
    return request


def measurement_for(MeasurementWindow, local, request, tz=None):
    bounds = request.get('measurement_window')
    if not bounds:
        return None
    measurement = MeasurementWindow(**bounds)
    if tz is not None:
        measurement.half_open = all(local(bound, tz).time() == dt.time()
                                    for bound in (measurement.since, measurement.until))
    return measurement


def _progress_callback(PROGRESS_FILE, PROGRESS_INTERVAL_S, _write_private, work, stage, interval=None):
    if work is None:
        return None
    step = PROGRESS_INTERVAL_S if interval is None else interval
    if interval is None:
        raw = os.environ.get('CHECKUP_PROGRESS_INTERVAL_S')
        if raw:
            try:
                val = float(raw)
                if math.isfinite(val) and val >= 0:
                    step = val
            except ValueError:
                pass
    started = time.monotonic()
    last = started
    work = Path(work)

    def emit(files_scanned, files_total, sessions_found, done=False):
        nonlocal last
        now = time.monotonic()
        elapsed = now - started
        if done:
            if elapsed < step:
                return
        elif now - last < step:
            return
        last = now
        payload = {
            'stage': stage,
            'files_scanned': int(files_scanned),
            'files_total': int(files_total),
            'sessions_found': int(sessions_found),
            'elapsed_s': int(round(elapsed)),
            'updated_at': dt.datetime.now(dt.timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ'),
        }
        try:
            _write_private(work / PROGRESS_FILE, payload)
        except OSError:
            pass
        print(f'[checkup] {stage}: {files_scanned}/{files_total} files scanned, '
              f'{sessions_found} sessions in window ({int(round(elapsed))}s elapsed)',
              file=sys.stderr, flush=True)
    return emit


def _matching_scan_empty(sources, scan_index, lo, hi, include_sdk, providers, *, for_boundary=False):
    if not (isinstance(scan_index, dict) and isinstance(scan_index.get('empty'), dict)):
        return None
    scope = sources.digest(sources.CURRENT.get()) if sources.CURRENT.get() is not None else None
    if (scan_index.get('source_scope') != scope or scan_index.get('hi') != hi.isoformat()
            or bool(scan_index.get('include_sdk')) != bool(include_sdk)
            or scan_index.get('providers') != list(providers)):
        return None
    if for_boundary:
        blo = scan_index.get('boundary_lo')
        try:
            if not isinstance(blo, str) or lo < dt.datetime.fromisoformat(blo):
                return None
        except ValueError:
            return None
    elif scan_index.get('lo') != lo.isoformat():
        return None
    return scan_index['empty']


def _mark_omitted(staged_sessions, sessions, all_items, its):
    """Label-cap items that were not kept still mark their position as an unlabelled benchmark item."""
    kept = {item['id'] for item in its}
    for item in all_items:
        if item['id'] not in kept:
            events = sessions[item['session']]['events']
            pos = item.get('event')
            if pos is None:
                pos = next((i for i in range(len(events) - 1, -1, -1)
                            if events[i][1] == 'agent' and events[i][2].strip()), None)
            if pos is not None:
                staged_sessions[item['session']].setdefault('benchmark_omitted', []).append(pos)


def _state_events(local, sessions, tz):
    # The saved triples feed mechanics. Task selection has its own raw rows in au_evidence.
    # Materialize before slicing or replacing sessions, keeping old work folders readable.
    saved = []
    for session in sessions:
        overrides = session.get('token_overrides', {})
        saved.append([[local(t, tz).isoformat(), role, overrides.get(i, tok)]
                      for i, (t, role, _, tok) in enumerate(session['events'])])
    return saved


def benchmark_boundary(AGENTS, _mark_omitted, _matching_scan_empty, _state_events, _unread_until_text, d, setup, a, scan_bounds, tz, sessions, its, all_items, label_starts, *, upload=False, scan_index=None, progress=None):
    """The Share-4 counters' own continuous read.

    The counters cover the 14 completed UTC days before the scan end, which begin before the local window. They are
    built from one read of [first UTC day, scan end] and keep every session and day that read scans, whatever the
    diagnostic kept: a successfully scanned empty day is complete with zeros, a session crossing the window start stays
    one session even when only agent activity follows the start, and the run's labels move onto the sessions they belong
    to (matched by provider and the event times inside the window). Nothing here changes a diagnostic reading, and no
    text is kept.
    """
    import benchmark_daily
    import raw_skeleton

    lo, hi = map(dt.datetime.fromisoformat, scan_bounds)
    start = dt.datetime.combine(hi.astimezone(dt.timezone.utc).date() - dt.timedelta(days=benchmark_daily.DEFAULT_DAYS),
                                dt.time(), dt.timezone.utc)
    if start >= lo:
        return None
    providers = (a.agent,) if a.agent else tuple(AGENTS)
    if upload or (not setup.OPENCODE_UPLOAD and not any(s['provider'] == 'opencode' for s in sessions)):
        providers = tuple(p for p in providers if p != 'opencode')
    skip_empty = _matching_scan_empty(scan_index, start, hi, a.include_sdk, providers, for_boundary=True)
    stats = {}
    wide = d.read_sessions(Path(a.home), start, hi, False, a.include_sdk, providers=providers, stats=stats,
                           keep_text=True, skip_empty=skip_empty, progress=progress)
    # One-to-one matching: both reads carry the log file each session came from (in memory
    # only), so a crossing session is matched to the run copy read from the same file, never to another session with the
    # same event times and roles. Only sessions without a source fall back to the session id, then to times and roles;
    # every run session is consumed at most once.
    shape = lambda events: tuple((e[0], e[1]) for e in events)
    by_source, by_id, by_shape = {}, {}, {}
    for index, session in enumerate(sessions):
        if session.get('source'):
            by_source.setdefault((session['provider'], session['source']), []).append(index)
            continue
        if session.get('root_id'):
            by_id.setdefault((session['provider'], session['root_id'], shape(session['events'])), []).append(index)
        by_shape.setdefault((session['provider'], shape(session['events'])), []).append(index)
    used = set()

    def claim(candidates):
        for index in candidates or ():
            if index not in used:
                used.add(index)
                return index
        return None

    # Sessions wholly inside the window keep the run's own copy and labels; the read adds only sessions with evidence
    # before the window start: a crossing session replaces its run copy, one wholly before it is added.
    kept, replaces, moved_its, moved_all, starts = [], [], [], [], []
    for session in wide:
        if upload and session['provider'] == 'opencode':
            continue
        events = session['events']
        before = sum(e[0] < lo for e in events)
        if not before:
            continue
        match = None
        if before < len(events):
            tail = shape(events[before:])
            if session.get('source'):
                match = claim(by_source.get((session['provider'], session['source'])))
            else:
                match = claim(by_id.get((session['provider'], session.get('root_id'), tail))) if session.get('root_id') else None
                if match is None:
                    match = claim(by_shape.get((session['provider'], tail)))
        index = len(kept)
        kept.append(session)
        replaces.append(match)
        if match is not None:
            move = lambda item: dict(item, session=index, **({'event': item['event'] + before} if 'event' in item else {}))
            moved_its.extend(move(item) for item in its if item['session'] == match)
            moved_all.extend(move(item) for item in all_items if item['session'] == match)
        if label_starts is not None:
            starts.append(before + label_starts[match] if match is not None else len(events))
    starts = starts if label_starts is not None else None
    staged = raw_skeleton.stage(kept, moved_its, starts, tz)
    if label_starts is not None:
        _mark_omitted(staged, kept, moved_all, moved_its)
    boundary = {'from': start.isoformat(), 'replaces': replaces,
                'events': _state_events(kept, tz),
                'items': [{'id': i['id'], 'session': i['session'], 'event': i.get('event'), 'person': bool(i['person']),
                           'agent_before': bool(i['agent_before'])} for i in moved_its],
                'raw_skeleton_v1': staged,
                'history_errors': sorted(stats.get('history_errors', ())), 'clock_skew': bool(stats.get('clock_skew')),
                'unreadable_until': _unread_until_text(stats.get('unreadable_until'))}
    if importlib.util.find_spec('au_signs') is not None:
        import au_signs
        boundary['au_evidence'] = au_signs.prepare(kept, moved_its, starts=starts)
    return boundary
