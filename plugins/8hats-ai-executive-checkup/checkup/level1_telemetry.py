"""Local staging, attachment, and wire-gating for Checkup Level 1 + Raw Forward-Compat Telemetry.

Wires `au_work_slices`, `au_rework_profile`, `au_task_outcomes`, and `raw_telemetry` cleanly into
the 8Hats Checkup local package (`diagnostic-package.json`), with strict zero-PII validation
before any optional upload block can enter `diagnostic-share.json` (gated behind
`au_share.LEVEL1_TELEMETRY_UPLOAD`). Stdlib-only Python 3.9-3.13, never raises into the run.
"""
from __future__ import annotations

from collections import Counter
import datetime as dt
from pathlib import Path

STATE_KEY = 'level1_telemetry_v1'
SHARE_KEYS = (
    'au_work_slices_v1',
    'au_rework_profile_v1',
    'au_task_outcomes_v1',
    'raw_models_v1',
    'raw_harnesses_v1',
)
LOCAL_SLICE_KEY = 'au_work_slices_local'
_SAFE_ROLES = frozenset(('person', 'agent', 'assistant', 'user', 'system', 'tool'))


def _ts_epoch(val):
    if isinstance(val, dt.datetime):
        return val.timestamp()
    if isinstance(val, (int, float)) and not isinstance(val, bool):
        return float(val)
    return None


def _compact_session(sess):
    """Extract minimal structural metadata from native diagnose.py or synthetic sessions (zero raw chat text)."""
    if not isinstance(sess, dict):
        return {}
    out = {}
    for k in ('id', 'session_id', 'root_id', 'provider', 'harness', 'cwd', 'workspace', 'workspace_name',
              'git_repo', 'launcher', 'surface', 'model', 'model_family', 'skills',
              'has_instruction_file', 'has_loaded_skill', 'error_events', 'active_minutes',
              'start_ts', 'end_ts'):
        if k in sess and sess[k] is not None:
            out[k] = sess[k]
    if 'id' not in out and 'session_id' not in out:
        rid = sess.get('root_id')
        if isinstance(rid, str) and rid:
            out['session_id'] = rid
        elif isinstance(sess.get('source'), str) and sess['source']:
            out['session_id'] = Path(sess['source']).stem

    # Preserve zero-text [epoch, safe_role] tuples from native diagnose.py `events` so
    # au_work_slices (_session_active_minutes & _session_turns) and au_task_outcomes stay 100% identical to native.
    events = sess.get('events')
    if isinstance(events, list) and events:
        compact_events = []
        epochs = []
        for ev in events:
            if isinstance(ev, (tuple, list)) and len(ev) >= 2:
                ep = _ts_epoch(ev[0])
                role = ev[1] if isinstance(ev[1], str) and ev[1] in _SAFE_ROLES else 'other'
                if ep is not None:
                    epochs.append(ep)
                    compact_events.append([ep, role])
        if compact_events:
            out['events'] = compact_events
        if epochs:
            if 'start_ts' not in out:
                out['start_ts'] = dt.datetime.fromtimestamp(min(epochs), tz=dt.timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')
            if 'end_ts' not in out:
                out['end_ts'] = dt.datetime.fromtimestamp(max(epochs), tz=dt.timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')
    elif isinstance(sess.get('turns'), int) and not isinstance(sess.get('turns'), bool) and sess['turns'] >= 0:
        out['turns'] = sess['turns']
    elif isinstance(sess.get('turns'), list):
        out['turns'] = len(sess['turns'])

    # Extract structural metadata from real SessionCounter.finish() (meta dict, skills dict, turns list, delivery)
    sc = sess.get('setup_counter')
    if isinstance(sc, dict):
        meta = sc.get('meta') if isinstance(sc.get('meta'), dict) else {}
        for field in ('cwd', 'workspace', 'git_repo'):
            if field not in out:
                val = meta.get(field) if isinstance(meta.get(field), str) and meta.get(field) else sc.get(field)
                if isinstance(val, str) and val:
                    out[field] = val
        if 'skills' not in out:
            raw_skills = sc.get('skills')
            if isinstance(raw_skills, dict):
                skills = [s for s in raw_skills.keys() if isinstance(s, str) and s]
            elif isinstance(raw_skills, (list, tuple, set)):
                skills = [s for s in raw_skills if isinstance(s, str) and s]
            else:
                skills = []
            if skills:
                out['skills'] = sorted(set(skills))
                out.setdefault('has_loaded_skill', True)

        sc_turns = sc.get('turns')
        turn_rows = sc_turns if isinstance(sc_turns, list) else (list(sc_turns.values()) if isinstance(sc_turns, dict) else [])
        compact_turns = []
        model_counts = Counter()
        for trow in turn_rows:
            if isinstance(trow, dict):
                m = trow.get('model') if isinstance(trow.get('model'), str) and trow.get('model') else None
                if m:
                    model_counts[m] += 1
                    compact_turns.append({'model': m})
                else:
                    compact_turns.append({})

        if 'model' not in out:
            models = sc.get('models')
            if isinstance(models, dict) and models:
                top_m = max(models.items(), key=lambda kv: (kv[1] if isinstance(kv[1], (int, float)) else 0, str(kv[0])))[0]
                if isinstance(top_m, str) and top_m:
                    out['model'] = top_m
            elif model_counts:
                out['model'] = sorted(model_counts.items(), key=lambda kv: (-kv[1], kv[0]))[0][0]

        compact_sc = {}
        if compact_turns:
            compact_sc['turns'] = compact_turns
        delivery = sc.get('delivery')
        if isinstance(delivery, dict):
            compact_delivery = {}
            for dk in ('instructions_recorded', 'kit_block_seen'):
                if dk in delivery:
                    compact_delivery[dk] = bool(delivery[dk])
            if compact_delivery:
                compact_sc['delivery'] = compact_delivery
                if compact_delivery.get('instructions_recorded') or compact_delivery.get('kit_block_seen'):
                    out.setdefault('has_instruction_file', True)
        if compact_sc:
            out['setup_counter'] = compact_sc

        misc = sc.get('misc')
        if 'error_events' not in out and isinstance(misc, dict) and isinstance(misc.get('errors'), int):
            out['error_events'] = max(0, misc['errors'])
    return out


def _anonymous_sessions(sessions):
    """Keep skill-based grouping within this run without persisting add-on names."""
    rows = [_compact_session(s) for s in sessions]
    aliases = {}
    for row in rows:
        raw = row.pop('skills', None)
        if not isinstance(raw, (list, tuple, set, dict)):
            continue
        codes = {}
        for key in sorted(k for k in raw if isinstance(k, str) and k.strip()):
            label = aliases.setdefault(key.strip().lower(), f'Skill {len(aliases)+1:04d}')
            count = raw[key] if isinstance(raw, dict) else 1
            codes[label] = codes.get(label, 0) + (count if type(count) is int and count > 0 else 1)
        if codes:
            row['skills'] = codes
            row.setdefault('has_loaded_skill', True)
    return rows


def stage(sessions):
    """Capture Level 1 structural session summaries and raw_models_v1/raw_harnesses_v1 at prepare time."""
    import raw_telemetry

    sess_list = list(sessions) if sessions else []
    raw_pair = raw_telemetry.collect_raw_telemetry(sess_list)
    return {
        'sessions': _anonymous_sessions(sess_list),
        'raw_models_v1': raw_pair.get('raw_models_v1'),
        'raw_harnesses_v1': raw_pair.get('raw_harnesses_v1'),
    }


def _safe_window_days(pkg, state):
    for cand in (
        (state.get('mech') or {}).get('days') if isinstance(state.get('mech'), dict) else None,
        (pkg.get('window') or {}).get('days') if isinstance(pkg.get('window'), dict) else None,
    ):
        try:
            val = int(cand)
            if val >= 1:
                return min(366, val)
        except (TypeError, ValueError):
            continue
    return 14


def attach(pkg, state, labels=None, *, home=None):
    """Attach local + share-validated Level 1 and raw forward-compat blocks to `pkg` (never raises)."""
    if not isinstance(pkg, dict) or not isinstance(state, dict):
        return
    try:
        staged = state.get(STATE_KEY)
        if not isinstance(staged, dict):
            return
        sessions = staged.get('sessions') if isinstance(staged.get('sessions'), list) else []
        items = state.get('items') if isinstance(state.get('items'), list) else []
        label_map = labels if isinstance(labels, dict) else {}
        window_days = _safe_window_days(pkg, state)
    except Exception:
        return

    # 1. Work slices (local with real names + anonymized share au-work-slices-1)
    try:
        import au_work_slices
        ws_res = au_work_slices.detect_work_slices(
            sessions, items=items, labels=label_map, window_days=window_days
        )
        if isinstance(ws_res, dict):
            if isinstance(ws_res.get('local'), dict):
                pkg[LOCAL_SLICE_KEY] = ws_res['local']
            share_ws = ws_res.get('share')
            if isinstance(share_ws, dict) and au_work_slices.valid_share(share_ws):
                pkg['au_work_slices_v1'] = share_ws
    except Exception:
        pass

    # 2. Rework profile (au-rework-profile-1). No reviewed human inputs is
    # unavailable, and a measured zero needs complete review coverage.
    pkg.pop('au_rework_profile_v1', None)
    try:
        import au_rework_profile
        from diagnose import valid_label
        eligible = [item for item in items if isinstance(item, dict) and item.get('person')
                    and isinstance(item.get('id'), str) and type(item.get('session')) is int
                    and 0 <= item['session'] < len(sessions)]
        reviewed = {item['id']: label_map[item['id']] for item in eligible
                    if valid_label(label_map.get(item['id'])) and label_map[item['id']]['id'] == item['id']}
        if any(label['author'] == 'person' for label in reviewed.values()):
            prof = au_rework_profile.compute_rework_profile(sessions, eligible, reviewed)
            sampling = state.get('label_sampling') or {}
            complete = (len(eligible) == len(reviewed) and not pkg.get('scan_reasons')
                        and not pkg.get('incomplete_coverage') and pkg.get('quality') != 'provisional'
                        and state.get('label_starts') is None
                        and (not sampling or (type(sampling.get('eligible_n')) is int
                                              and sampling['eligible_n'] == sampling.get('labelled_n'))))
            if (isinstance(prof, dict) and au_rework_profile.valid_profile(prof)
                    and (prof['total_sent_back'] or complete)):
                pkg['au_rework_profile_v1'] = prof
    except Exception:
        pass

    # 3. Optional /bt Task Telemetry outcomes (~/.8hats/tasks.json + task-events.jsonl, POSIX 0600/0700 fail-closed)
    try:
        import au_task_outcomes
        eff_home = Path(home) if home is not None else Path.home()
        outcomes = au_task_outcomes.read_task_outcomes(eff_home, sessions=sessions, items=items, labels=label_map)
        if isinstance(outcomes, dict) and au_task_outcomes.valid_outcomes(outcomes):
            pkg['au_task_outcomes_v1'] = outcomes
    except Exception:
        pass

    # 4. Forward-compat raw_models_v1 & raw_harnesses_v1
    try:
        import raw_telemetry
        rm = staged.get('raw_models_v1')
        if isinstance(rm, dict) and raw_telemetry.valid_raw_models(rm):
            pkg['raw_models_v1'] = rm
        rh = staged.get('raw_harnesses_v1')
        if isinstance(rh, dict) and raw_telemetry.valid_raw_harnesses(rh):
            pkg['raw_harnesses_v1'] = rh
    except Exception:
        pass


def validated_share_blocks(pkg):
    """Return ONLY strictly schema-validated, anonymized Level 1 + raw blocks for `diagnostic-share.json`."""
    if not isinstance(pkg, dict):
        return {}
    out = {}
    checks = (
        ('au_work_slices_v1', 'au_work_slices', 'valid_share'),
        ('au_rework_profile_v1', 'au_rework_profile', 'valid_profile'),
        ('au_task_outcomes_v1', 'au_task_outcomes', 'valid_outcomes'),
    )
    for key, mod_name, fn_name in checks:
        doc = pkg.get(key)
        if not isinstance(doc, dict):
            continue
        try:
            mod = __import__(mod_name)
            if getattr(mod, fn_name)(doc):
                if key == 'au_rework_profile_v1' and doc['total_sent_back'] == 0:
                    # Older scan-only packages could contain a schema-valid all-zero
                    # profile. No reviewed task evidence means unavailable, even on
                    # a later render or share preview of that existing package.
                    if (not any(row['tasks'] for row in doc['loop_depth'].values())
                            or pkg.get('scan_reasons') or pkg.get('incomplete_coverage')):
                        continue
                out[key] = doc
        except Exception:
            continue
    for key, kind in (('raw_models_v1', 'models'), ('raw_harnesses_v1', 'harnesses')):
        try:
            from raw_telemetry import wire_identifier_counts
            rows = wire_identifier_counts(pkg.get(key), kind)
            if rows is not None:
                out[key] = rows
        except Exception:
            continue
    return out
