#!/usr/bin/env python3
"""8Hats agent-work diagnostic — local executable (pilot v2).

Reads the person's own Claude Code and Codex logs on this computer, counts the mechanical measures in code and labels the
meaning of messages with one fixed classifier prompt (CLASSIFY.md), run through the person's own installed `claude` or
`codex`. Writes diagnostic-package.json (aggregates only: no text, names, paths or ids) and report.html into --out.

  python3 checkup.py --dry-run                 # what would be read and sent; sends nothing, writes nothing
  python3 checkup.py --classify claude         # or codex; or none (mechanics only)
  python3 checkup.py --eval TURNS LABELS_GLOB --classify codex   # agreement with reference labels (our own data)

Standard library only; no network calls of its own. The classifier step runs the person's CLI without saving the session
(claude --no-session-persistence, codex --ephemeral), without tools or MCP servers, in an empty folder inside --out.
"""
import argparse, datetime as dt, errno, glob, hashlib, html, json, math, os, random, re, shutil, stat, statistics, subprocess, sys
from pathlib import Path

import au_signs
import history_sources as sources

from measurement_window import EventWindow, event_timestamp
import agent_activity
import readers as _readers
from readers._common import (
    CODEX_AUTOMATION_ORIGINATORS,
    INTERACTIVE_CLAUDE,
    INTERACTIVE_CODEX,
    PASEO_RELAY_SUFFIX,
    PASEO_SYSTEM_RELAY,
    RELAY,
    SDK_CLAUDE,
    SKIP,
    _PREFILTER_KEEP,
    _ReadHealth,
    _TAIL_STAMP_RE,
    _check_usage,
    _is_automated_antigravity,
    _line_before,
    _norm_usage,
    _open_nofollow,
    _records,
    _safe_int,
    _strip_paseo_user_message_tags,
    _strip_user_request_wrapper,
    _tail_before,
    _tail_max_ts,
    _window_contains,
    claude_person_mark,
    count_unreadable_line,
    is_automated_turn,
    is_codex_user_event,
    is_codex_user_item,
    paseo_author,
    paseo_resolve,
    person_text,
    text_of,
    ts,
)

HERE = Path(__file__).resolve().parent
MEMO_LANGS = ('en',)              # the languages the memo code can write


def memo_langs():
    """The memo languages this copy offers: English, and another one only where its agent instructions ship next to this
    script. The English package ships only the English instructions, so it makes the memo and the share text in English
    only. The Russian code stays saved
    (19.11) and still runs in the development folder and in a Russian build."""
    return [lang for lang in MEMO_LANGS if lang == 'en' or (HERE / f'AGENT-INSTRUCTIONS.{lang}.md').is_file()]


GAP_ACTIVE, GAP_STRETCH, BATCH = 10, 30, 40
# Window rule: last 2 weeks; if too little data, a month. A share near 50 % needs about 96 cases for
# ±10 percentage points at 95 % (1.96² × 0.25 / 0.1²); about half of a person's messages react to a result,
# so ≥ 200 messages over ≥ 5 active days.
DEFAULT_DAYS, FALLBACK_DAYS, MIN_MESSAGES, MIN_ACTIVE_DAYS, ENOUGH = 14, 30, 200, 5, 96
KINDS = {'new_task', 'sent_back', 'took_over', 'accept', 'clarify', 'other'}
WORKS = {'text', 'code', 'other'}   # what a piece of work produces (CLASSIFY.md); style-only fixes count only for text
AUTHORS = {'person', 'agent', 'automated'}
PROOFS = {'test', 'file', 'link', 'output', 'none', 'n/a'}
REWORK_CAUSES = (
    'wrong_context',
    'wrong_tone_format',
    'missing_verification',
    'hallucinated_fact',
    'misunderstood_goal',
    'tool_or_env_error',
)
# Measured once on the 8Hats reference set (kept by 8Hats, not shipped); shown in the report only for that backend and model.
EVALUATED = {('codex', 'gpt-6.1-sol'): 'on 465 8Hats messages, this model\'s “sent back” label matched reference labels '
                                     '(themselves made by a model and cross-checked by a second model, kappa 0.79) on 93.5% of messages '
                                     '(precision 0.77, recall 0.68)'}


class ClassifierError(RuntimeError):
    pass


# Paseo-launched session ids (paseo_timeline.index) for one read: a native session with one of them ran under Paseo.
PASEO_SESSIONS = frozenset()


def read_claude(f, lo, hi, setup_counter=None, health=None, *, au_log=None, event_window=None):
    return _readers.get_reader('claude').read_file(
        f, lo, hi, setup_counter, health, au_log=au_log, event_window=event_window)


def read_codex(f, lo, hi, setup_counter=None, health=None, *, au_log=None, event_window=None):
    return _readers.get_reader('codex').read_file(
        f, lo, hi, setup_counter, health, au_log=au_log, event_window=event_window)


def read_antigravity(f, lo, hi, setup_counter=None, health=None, *, au_log=None, event_window=None):
    return _readers.get_reader('antigravity').read_file(
        f, lo, hi, setup_counter, health, au_log=au_log, event_window=event_window)


def read_gemini(f, lo, hi, setup_counter=None, health=None, *, au_log=None, event_window=None):
    return _readers.get_reader('gemini').read_file(
        f, lo, hi, setup_counter, health, au_log=au_log, event_window=event_window)


def read_kimi(f, lo, hi, setup_counter=None, health=None, *, au_log=None, event_window=None):
    return _readers.get_reader('kimi').read_file(
        f, lo, hi, setup_counter, health, au_log=au_log, event_window=event_window)


def read_paseo_timeline(home, agent_id, lo, hi, setup_counter=None, *, event_window=None, automated=None):
    return _readers.get_reader('paseo').read_timeline(
        home, agent_id, lo, hi, setup_counter, event_window=event_window, automated=automated)


_LEGACY_READER_WRAPPERS = {
    'claude': read_claude,
    'codex': read_codex,
    'antigravity': read_antigravity,
    'gemini': read_gemini,
    'kimi': read_kimi,
}


def log_files(home, provider, errors=None):
    """Discover the supported session files without treating denied access as absence."""
    found = [] if errors is None else errors
    before = len(found)
    files = _readers.get_reader(provider).discover(home, errors)
    # The last gate, whichever reader listed the file: its real place lies in a chosen folder and in none left out.
    found[before:] = [e for e in found[before:] if not sources.excluded(str(e))]
    return sources.readable(files, provider)

def paseo_stores(home, errors=None):
    if sources.CURRENT.get() is None:
        return [home]
    import paseo_author as pa
    return [pa.Profile(path) for path in sources.selected('paseo', errors)]


def read_sessions(home, lo, hi, include_headless=False, include_sdk=False,
                  providers=('claude', 'codex', 'antigravity', 'gemini', 'kimi', 'opencode'), stats=None, keep_text=True, setup_counters=False, *,
                  measurement=None, skip_empty=None, progress=None):
    """Return ordered events (time, role, text, tokens) with a provider tag on each session.
    Optional stats count eligible SDK sessions even if excluded. Without keep_text, events only keep whether they had text.
    Set setup_counters to collect the setup evidence without retaining message text.
    """
    import paseo_author as pa
    import paseo_timeline as pt
    import readers.kimi as _kimi_reader
    global PASEO_SESSIONS
    previous = pa.CURRENT, pa.AUTOMATED, PASEO_SESSIONS, _kimi_reader.PASEO_SESSIONS
    try:
        stores, errors, authors, automated, agents = [], [], None, set(), {}
        conflicts = set()
        for store in paseo_stores(home, errors):
            records = pa.load(store)
            if records is not None:
                if authors is None:
                    authors = {}
                for uid, sender in records.items():
                    if authors.setdefault(uid, sender) != sender:
                        authors[uid] = pa.UNKNOWN
                        errors.append('paseo')
            elif sources.CURRENT.get() is not None:
                errors.append('paseo')
            local_agents = pt.index(store)
            automated.update(a['session_id'] for a in local_agents.values() if a['automated'] and a['session_id'])
            for aid, record in local_agents.items():
                if agents.setdefault(aid, record) != record:
                    conflicts.add(aid)
                    errors.append('paseo')
            stores.append((store, local_agents))
        for aid in conflicts:
            agents.pop(aid)
            for _, local_agents in stores:
                local_agents.pop(aid, None)
        paseo_ids = pt.session_ids(agents)
        pa.CURRENT, pa.AUTOMATED, PASEO_SESSIONS, _kimi_reader.PASEO_SESSIONS = authors, frozenset(automated), paseo_ids, paseo_ids
        activity = agent_activity.Activity(agents) if stats is not None else None
        local_scope = stats.get('local_activity_scope') if stats is not None else None
        local_activity = (agent_activity.Activity(agents)
                          if local_scope is not None and 'opencode' in local_scope.readers else None)
        if stats is not None:
            if authors is not None:
                stats['paseo_authors'] = True
            if errors:
                stats.setdefault('history_errors', set()).update(providers)
                stats['unreadable_until'] = 'unknown'
        native = set()
        out = _read_sessions(home, lo, hi, include_headless, include_sdk, providers, stats, keep_text, setup_counters,
                             measurement=measurement, native=native, activity=activity, local_activity=local_activity,
                             skip_empty=skip_empty, progress=progress)
        for store, local_agents in stores:
            out += _read_timelines(store, lo, hi, include_headless, include_sdk, providers, stats, keep_text,
                                   setup_counters, local_agents, native, measurement=measurement,
                                   activity=activity, local_activity=local_activity)
        if activity:
            scope = stats.get('activity_scope')
            losses = stats.get('history_errors', set())
            activity.partial |= bool(losses & scope.allowed if scope else losses)
            if scope:
                for session in out:
                    root_id = session.get('root_id')
                    if session['provider'] not in scope.allowed or not root_id or session.get('unlinked_job_root'):
                        continue
                    key = activity.canonical((session['provider'], root_id))
                    root, origin = activity.lineage(key)
                    if origin == 'human' and root == key:
                        session['job_root'] = key
                    else:
                        session['unlinked_job_root'] = True
            summary = activity.summary()
            if scope:
                # Include the actual admitted provider keys, even when activity
                # lies outside the declared scope due to a reader defect.
                admitted = set(activity.minutes) | {key for key, minutes in activity.fallback_minutes.items() if minutes}
                summary['activity_readers'] = tuple(sorted(scope.readers | {key[0] for key in admitted}))
            stats['agent_activity'] = summary
        if local_activity is not None:
            losses = stats.get('history_errors', set())
            local_activity.partial |= bool(losses & local_scope.allowed)
            upload_allowed = stats['activity_scope'].allowed if stats.get('activity_scope') else set()
            for session in out:
                root_id = session.get('root_id')
                if (session['provider'] not in local_scope.allowed or session['provider'] in upload_allowed
                        or not root_id or session.get('unlinked_job_root')):
                    continue
                key = local_activity.canonical((session['provider'], root_id))
                root, origin = local_activity.lineage(key)
                if origin == 'human' and root == key:
                    session['job_root'] = key
                else:
                    session['unlinked_job_root'] = True
            local_summary = local_activity.summary()
            admitted = set(local_activity.minutes) | {key for key, minutes in local_activity.fallback_minutes.items() if minutes}
            local_summary['activity_readers'] = tuple(sorted(local_scope.readers | {key[0] for key in admitted}))
            stats['local_agent_activity'] = local_summary
        return out
    finally:
        pa.CURRENT, pa.AUTOMATED, PASEO_SESSIONS, _kimi_reader.PASEO_SESSIONS = previous


def _order_claude_files(files):
    """Deterministic order for Claude JSONL files: larger files first so full transcripts precede archived
    prefixes and cross-file deduplication is independent of filesystem directory order."""
    def key(path):
        try:
            size = os.lstat(path).st_size
        except OSError:
            size = -1
        return (-size, str(path))
    return sorted(files, key=key)


def _merge_claude_msg_usage(slot_usage, exclude=None):
    """Aggregate per-message.id (watermark, credited) totals across accepted Claude slots."""
    merged = {}
    for slot, per_msg in slot_usage.items():
        if slot == exclude:
            continue
        for mid, (slot_w, slot_c) in per_msg.items():
            w_dest, c_dest = merged.setdefault(mid, ({}, {}))
            for k, v in slot_w.items():
                if v > w_dest.get(k, 0):
                    w_dest[k] = v
            for k, v in slot_c.items():
                c_dest[k] = c_dest.get(k, 0) + v
    return merged


def _same_event_prefix(prior, current, *, ignore_tokens=False, prior_ids=None, current_ids=None,
                       prior_meta=None, current_meta=None):
    """Compare the shared prefix of two event lists; Claude compares all non-token event fields
    together with per-event stable identity (rkey, msg_id, tool_ids) and structural metadata so
    distinct same-timestamp tool calls never collapse while reconciled usage deltas stay tolerated."""
    common = min(len(prior), len(current))
    if not ignore_tokens:
        return prior[:common] == current[:common]
    if (prior_ids is None) != (current_ids is None):
        return False
    if (prior_meta is None) != (current_meta is None):
        return False
    has_ids = (prior_ids is not None and current_ids is not None
               and len(prior_ids) >= common and len(current_ids) >= common)
    has_meta = (prior_meta is not None and current_meta is not None
                and len(prior_meta) >= common and len(current_meta) >= common)
    for i in range(common):
        a, b = prior[i], current[i]
        if len(a) != len(b) or a[:3] != b[:3] or a[4:] != b[4:]:
            return False
        if has_meta and prior_meta[i] != current_meta[i]:
            return False
        if has_ids:
            pid, cid = prior_ids[i], current_ids[i]
            if pid is not None and cid is not None:
                if pid != cid:
                    return False
            elif pid != cid or a != b:
                return False
        elif a != b:
            return False
    return True


def _read_sessions(home, lo, hi, include_headless, include_sdk, providers, stats, keep_text, setup_counters, *, measurement,
                   native=None, activity=None, local_activity=None, skip_empty=None, progress=None):
    """native (optional set): gets the ids of every native stream that parsed or lay wholly before the window (so it was
    authoritative and needs no reading); a Paseo agent with one of these ids is never read from its timeline."""
    out = []
    seen, ambiguous = {}, set()
    scope = (stats or {}).get('activity_scope')
    local_scope = (stats or {}).get('local_activity_scope')
    graph = activity
    local_graph = local_activity
    plan = []
    for prov in providers:
        errors = []
        plan.append((prov, log_files(home, prov, errors), errors))
    files_total = sum(len(files) for _, files, _ in plan)
    files_scanned = sessions_found = 0
    record_empty = stats.setdefault('scan_empty', {}) if (stats is not None and measurement is None and not keep_text) else None
    pending_empty = []
    if measurement is None and lo > dt.datetime.min.replace(tzinfo=dt.timezone.utc) + dt.timedelta(days=2):
        mtime_cutoff = lo - dt.timedelta(hours=24)
        prefilter_cutoff = lo - dt.timedelta(hours=1)
        index_lo = lo - dt.timedelta(days=1)
    else:
        mtime_cutoff = prefilter_cutoff = index_lo = None
    for prov, files, errors in plan:
        activity = graph if not scope or prov in scope.allowed else None
        local_act = local_graph if local_graph is not None and local_scope is not None and prov in local_scope.allowed else None
        adapter = _readers.get_reader(prov)
        patched = globals().get('read_' + prov)
        reader = patched if (patched is not None and patched is not _LEGACY_READER_WRAPPERS.get(prov)) else adapter.read_file
        kimi_seen = set()
        if scope and prov in scope.readers and not errors and not files:
            scope.readable = True  # a confirmed empty tree
        if local_scope and prov in local_scope.readers and not errors and not files:
            local_scope.readable = True
        if errors and stats is not None:          # folders that could not be listed (counted; their files are unknown)
            stats['unreadable_folders'] = stats.get('unreadable_folders', 0) + len(errors)
            _harness(stats, prov, 'unreadable', len(errors))
            stats['unreadable_until'] = 'unknown'   # files in a folder we cannot list: any day may hold their activity
        if prov == 'antigravity':
            ag_children = set()
        else:
            ag_children = None
        claude_seen_records = {} if prov == 'claude' else None
        claude_seen_msg_usage = {} if prov == 'claude' else None
        claude_slot_records = {} if prov == 'claude' else None
        claude_slot_usage = {} if prov == 'claude' else None
        claude_slot_event_ids = {} if prov == 'claude' else None
        claude_slot_event_meta = {} if prov == 'claude' else None
        claude_orig_order = None
        prov_start = len(out)
        if prov == 'claude' and len(files) > 1:
            claude_orig_order = {str(p): idx for idx, p in enumerate(files)}
            files = _order_claude_files(files)
        entries = ((path, None, None) for path in files)
        if prov == 'opencode':
            entries = adapter.session_entries(files, errors)
        previous_path = None
        for f, session_id, connection in entries:
            if progress is not None and files_scanned:
                progress(files_scanned, files_total, sessions_found, False)
            if previous_path != f:
                files_scanned += 1
                previous_path = f
            if prov == 'kimi':
                import kimi_history
                sid = kimi_history.session_id(f)
                if sid in kimi_seen:
                    continue            # the same session in the legacy store after Kimi Code (an import): read once
            st = None
            try:
                if prov != 'opencode' and skip_empty and measurement is None:
                    cached = skip_empty.get(str(f))
                    if cached is not None:
                        try:
                            st = os.lstat(f)
                        except OSError:
                            st = None
                        if (st is not None and stat.S_ISREG(st.st_mode)
                                and [st.st_size, st.st_mtime_ns] == cached):
                            if prov == 'kimi':
                                kimi_seen.add(sid)
                            if scope and prov in scope.readers:
                                scope.readable = True
                            if local_scope and prov in local_scope.readers:
                                local_scope.readable = True
                            if native is not None:
                                native.update(_native_ids_of(f, prov))
                            continue
                if prov != 'opencode' and mtime_cutoff is not None:
                    if st is None:
                        st = os.lstat(f)
                    if (stat.S_ISREG(st.st_mode)
                            and dt.datetime.fromtimestamp(st.st_mtime, dt.timezone.utc) < mtime_cutoff):
                        latest = _tail_max_ts(f)
                        if latest is not None and latest < lo:
                            if record_empty is not None and index_lo is not None and latest < index_lo:
                                pending_empty.append((str(f), prov, Path(f).stem, [st.st_size, st.st_mtime_ns]))
                            if prov == 'kimi':
                                kimi_seen.add(sid)
                            if scope and prov in scope.readers:
                                scope.readable = True
                            if local_scope and prov in local_scope.readers:
                                local_scope.readable = True
                            if native is not None:
                                native.update(_native_ids_of(f, prov))
                            continue
                from setup_profile import SessionCounter
                counter = SessionCounter(prov) if keep_text or setup_counters or sources.CURRENT.get() is not None else None
                event_window = EventWindow(measurement) if measurement else None
                if counter is not None:
                    counter.measurement = measurement
                    counter.benchmark_since = lo
                options = {'event_window': event_window} if event_window else {}
                health = _ReadHealth()
                health.hash_digest = bool(keep_text or scope is not None)
                if record_empty is not None:
                    health.index_lo = index_lo
                if prefilter_cutoff is not None and prov in ('claude', 'codex', 'antigravity'):
                    health.prefilter_lo = prefilter_cutoff
                    health.prefilter_min_bytes = 0 if not keep_text else 4096
                file = health.activity = agent_activity.Native(prov, f)
                if claude_seen_records is not None:
                    health.seen_claude_records = claude_seen_records
                    health.seen_claude_msg_usage = claude_seen_msg_usage
                if session_id is not None:
                    options.update(session_id=session_id, connection=connection)
                    file.session = session_id
                au_log = au_signs.LogEvidence(prov) if keep_text else None
                _, interactive, ev = reader(f, lo, hi, counter, health, au_log=au_log, **options)
                if au_log is not None:
                    au_log.dropped_lines = health.dropped_lines
                if ag_children is not None:
                    if file.antigravity_parent_links:
                        ag_children.update(file.antigravity_parent_links)
                    if file.parent and isinstance(file.session, str) and file.session:
                        ag_children.add(file.session)
            except (OSError, ValueError, TypeError, OverflowError, RecursionError) as error:
                # Last resort for malformed nested values in a provider decoder. One file cannot abort its siblings.
                if not isinstance(error, IsADirectoryError):
                    errors.append(f)
                    _warn(stats, 'unreadable_files')
                    _harness(stats, prov, 'unreadable')
                    _unread_until(stats, f)
                continue
            if (prov == 'claude' and ev and file.session and (prov, file.session) in seen
                    and seen[(prov, file.session)][0] in getattr(health, 'deduped_owners', ())):
                position, prior = seen[(prov, file.session)]
                try:
                    raw_counter = SessionCounter(prov) if counter is not None else None
                    raw_ew = EventWindow(measurement) if measurement else None
                    if raw_counter is not None:
                        raw_counter.measurement = measurement
                        raw_counter.benchmark_since = lo
                    raw_opts = {'event_window': raw_ew} if raw_ew else {}
                    raw_health = _ReadHealth()
                    raw_health.hash_digest = health.hash_digest
                    raw_health.index_lo = health.index_lo
                    raw_health.prefilter_lo = health.prefilter_lo
                    raw_health.prefilter_min_bytes = health.prefilter_min_bytes
                    raw_file = raw_health.activity = agent_activity.Native(prov, f)
                    raw_health.seen_claude_records = {
                        k: owner for k, owner in claude_seen_records.items() if owner != position
                    }
                    raw_health.seen_claude_msg_usage = _merge_claude_msg_usage(claude_slot_usage, exclude=position)
                    orig_au_log = getattr(health, 'au_log', None)
                    raw_au_log = type(orig_au_log)(prov) if orig_au_log is not None else None
                    if raw_au_log is not None:
                        raw_opts['au_log'] = raw_au_log
                    _, raw_interactive, raw_ev = reader(f, lo, hi, raw_counter, raw_health, **raw_opts)
                    if raw_ev and _same_event_prefix(
                        prior, raw_ev,
                        ignore_tokens=True,
                        prior_ids=claude_slot_event_ids.get(position),
                        current_ids=getattr(raw_health, 'claude_event_ids', None),
                        prior_meta=claude_slot_event_meta.get(position),
                        current_meta=getattr(raw_health, 'claude_event_meta', None),
                    ):
                        ev, interactive, counter, health, file, event_window = (
                            raw_ev, raw_interactive, raw_counter, raw_health, raw_file, raw_ew
                        )
                        if orig_au_log is not None:
                            orig_au_log.__dict__.clear()
                            orig_au_log.__dict__.update(raw_au_log.__dict__)
                            orig_au_log.dropped_lines = raw_health.dropped_lines
                except (OSError, ValueError, TypeError, OverflowError, RecursionError):
                    pass
            if (record_empty is not None and index_lo is not None and not ev and not health.boundary_hit
                    and not getattr(health, 'deduped_records', 0)
                    and not health.partial and not health.dropped_lines
                    and not health.truncated_tail_lines and (health.parsed or prov not in ('claude', 'codex', 'antigravity'))
                    and not (file.sidechains or file.workers or file.worker or file.parent
                             or file.antigravity_parent_links
                             or file.masked or file.masked_children or file.partial)
                    and not (counter and counter.benchmark_lookback)):
                try:
                    st = st or os.lstat(f)
                    if stat.S_ISREG(st.st_mode):
                        key_sid = file.session or (counter.root_id if counter else None) or Path(f).stem
                        pending_empty.append((str(f), prov, key_sid, [st.st_size, st.st_mtime_ns]))
                except OSError:
                    pass
            persons = sum(1 for e in ev if e[1] == 'person')
            raw_persons = persons + getattr(health, 'deduped_persons', 0)
            if activity and not health.parsed and prov in ('claude', 'codex', 'antigravity'):
                activity.partial = True
            if local_act and not health.parsed and prov in ('claude', 'codex', 'antigravity', 'opencode'):
                local_act.partial = True
            if activity or local_act:
                if counter and not file.session:
                    file.session = agent_activity.identifier(counter.root_id)
                # A role=user row alone is not proof of a person. Keep legacy eligibility separate.
                chat = file.human
                readable_now = bool(health.parsed and (ev or file.sidechains or not health.dropped_lines))
                unlabelled = bool(ev and interactive == 'sdk' and not (include_sdk and raw_persons >= 2))
                unknown_codex = bool(prov == 'codex' and ev and not interactive and not file.automated and not file.worker)
                if activity and scope:
                    scope.readable |= readable_now
                    scope.partial |= bool(health.truncated_tail_lines)
                    scope.job_gap |= unlabelled or unknown_codex
                if local_act and local_scope:
                    local_scope.readable |= readable_now
                    local_scope.partial |= bool(health.truncated_tail_lines)
                    local_scope.job_gap |= unlabelled or unknown_codex
                file.partial |= bool(health.partial or health.dropped_lines or health.truncated_tail_lines)
                if activity:
                    activity.partial |= file.partial
                if local_act:
                    local_act.partial |= file.partial
                if (ev or file.sidechains or file.workers or file.worker or file.human
                        or file.parent or file.antigravity_parent_links or file.masked or file.masked_children):
                    if activity:
                        activity.native(file, interactive, ev, chat)
                    if local_act:
                        local_act.native(file, interactive, ev, chat)
            if (ev or (health.parsed and not getattr(health, 'deduped_records', 0))) and (interactive == 'sub' or file.worker) and stats is not None:
                stats['automated_files'] = stats.get('automated_files', 0) + 1
            if interactive == 'sub':
                if not file.child and native is not None and (ev or file.worker):
                    native.update({(prov, session_id)} if session_id else _native_ids_of(f, prov))
                    if file.session:
                        native.add((prov, file.session))
                continue
            if stats is not None:
                for key in ('dropped_lines', 'truncated_tail_lines'):
                    stats[key] = stats.get(key, 0) + getattr(health, key)
            if health.partial or health.dropped_lines:
                errors.append(f)
                _warn(stats, 'partly_read_files' if ev else 'unreadable_files')
                _harness(stats, prov, 'partial' if ev else 'unreadable')
                _unread_until(stats, f)
                if not ev:
                    continue
            if prov == 'kimi':
                kimi_seen.add(sid)
            if native is not None and (health.parsed or ev or prov not in ('claude', 'codex', 'antigravity')):
                native.update({(prov, session_id)} if session_id else _native_ids_of(f, prov))
                if counter is not None and isinstance(counter.root_id, str) and counter.root_id:
                    native.add((prov, counter.root_id))
                if file.session:
                    native.add((prov, file.session))
            if file.worker:
                continue
            is_sdk = interactive == 'sdk'
            eligible_sdk = False
            if is_sdk:
                eligible_sdk = bool(ev) and (bool(measurement) or raw_persons >= 2)
                interactive = include_sdk and eligible_sdk
                if eligible_sdk and not (interactive or include_headless) and stats is not None:
                    stats['sdk_sessions'] = stats.get('sdk_sessions', 0) + 1
            if ev and not file.worker and not interactive and not include_headless and stats is not None:
                stats['automated_files'] = stats.get('automated_files', 0) + 1     # read, but not a chat we can call the person's
            if stats is not None and counter and (interactive or include_headless):
                stats.setdefault('benchmark_lookback', set()).update(counter.benchmark_lookback)
            if ev and (interactive or include_headless) and (measurement or raw_persons):
                replace_copy = None
                if file.session:
                    # Prefer a full native transcript over its archived prefix, independent of discovery order.
                    previous = seen.get((prov, file.session))
                    if previous:
                        position, prior = previous
                        if _same_event_prefix(
                            prior, ev,
                            ignore_tokens=(prov == 'claude'),
                            prior_ids=claude_slot_event_ids.get(position) if claude_slot_event_ids is not None else None,
                            current_ids=getattr(health, 'claude_event_ids', None) if prov == 'claude' else None,
                            prior_meta=claude_slot_event_meta.get(position) if claude_slot_event_meta is not None else None,
                            current_meta=getattr(health, 'claude_event_meta', None) if prov == 'claude' else None,
                        ):
                            if len(prior) >= len(ev):
                                continue
                            replace_copy = position
                        else:
                            # Two non-prefix versions share a root. Activity can union their evidence, but
                            # their local task positions are not comparable across transcripts.
                            ambiguous.add((prov, file.session))
                            out[position]['unlinked_job_root'] = True
                            if activity:
                                activity.partial = True
                            if local_act:
                                local_act.partial = True
                    seen[prov, file.session] = (len(out) if replace_copy is None else replace_copy, ev)
                if eligible_sdk and stats is not None and (replace_copy is None or not out[replace_copy].get('is_sdk')):
                    stats['sdk_sessions'] = stats.get('sdk_sessions', 0) + 1
                if event_window and event_window.incomplete and stats is not None:
                    stats['incomplete_coverage'] = True
                    _warn(stats, 'boundary_sessions')
                overrides = getattr(health, 'token_overrides', {})
                if overrides or (counter is not None and prov != 'codex'):
                    order = sorted(range(len(ev)), key=lambda index: ev[index][0])
                if counter is not None and prov != 'codex':
                    ignored = set(counter.structural_ignored)
                    counter.structural_ignored = [position for position, original in enumerate(order) if original in ignored]
                if not keep_text:
                    ev = [(t, role, _shape(txt), tok) for t, role, txt, tok in ev]
                skew = any(later[0] < earlier[0] for earlier, later in zip(ev, ev[1:]))
                if skew and stats is not None:
                    stats['clock_skew'] = True        # a warning only: the events are sorted just below
                    _warn(stats, 'clock_skew_sessions')
                # source: the log file, in memory only; it keeps a session's identity across two reads
                session = {'provider': prov, 'is_sdk': is_sdk, 'events': sorted(ev, key=lambda e: e[0]),
                           'clock_skew': skew, 'source': str(f)}
                if overrides:
                    session['token_overrides'] = {i: overrides[j] for i, j in enumerate(order) if j in overrides}
                if counter is not None:
                    session['setup_counter'] = counter.finish()
                if au_log is not None:
                    session['au_log'] = au_log.finish(ev)
                    if isinstance(counter.root_id, str) and counter.root_id:
                        session['root_id'] = counter.root_id     # in memory only: one-to-one session matching
                if prov in ('antigravity', 'opencode') and not session.get('root_id') and isinstance(file.session, str) and file.session:
                    session['root_id'] = file.session
                native_idents = {session_id} if session_id else {ident for _, ident in _native_ids_of(f, prov)}
                if 'root_id' in session:
                    native_idents.add(session['root_id'])
                if file.session:
                    native_idents.add(file.session)
                if getattr(health, 'paseo', False) or (PASEO_SESSIONS and (native_idents & PASEO_SESSIONS)):
                    session['launcher'] = 'paseo'
                    if stats is not None and (replace_copy is None or out[replace_copy].get('launcher') != 'paseo'):
                        stats['paseo_sessions'] = stats.get('paseo_sessions', 0) + 1
                if ((prov, file.session) in ambiguous or (activity and (prov, file.session) in activity.parents)
                        or (local_act and (prov, file.session) in local_act.parents)):
                    session['unlinked_job_root'] = True
                slot = len(out) if replace_copy is None else replace_copy
                if replace_copy is None:
                    out.append(session)
                    sessions_found += 1
                    if progress is not None:
                        progress(files_scanned, files_total, sessions_found, False)
                else:
                    out[replace_copy] = session
                if claude_seen_records is not None:
                    eids = getattr(health, 'claude_event_ids', None)
                    if eids is not None:
                        claude_slot_event_ids[slot] = list(eids)
                    elif replace_copy is not None:
                        claude_slot_event_ids.pop(slot, None)
                    emeta = getattr(health, 'claude_event_meta', None)
                    if emeta is not None:
                        claude_slot_event_meta[slot] = list(emeta)
                    elif replace_copy is not None:
                        claude_slot_event_meta.pop(slot, None)
                    if replace_copy is not None:
                        for old_key in claude_slot_records.pop(slot, ()):
                            if claude_seen_records.get(old_key) == slot:
                                claude_seen_records.pop(old_key, None)
                    claimed = getattr(health, 'claimed_claude_records', None)
                    if claimed:
                        claude_slot_records[slot] = set(claimed)
                        for key in claimed:
                            claude_seen_records.setdefault(key, slot)
                    claimed_usage = getattr(health, 'claimed_claude_msg_usage', None)
                    if replace_copy is not None:
                        if claimed_usage:
                            claude_slot_usage[slot] = claimed_usage
                        else:
                            claude_slot_usage.pop(slot, None)
                        claude_seen_msg_usage.clear()
                        claude_seen_msg_usage.update(_merge_claude_msg_usage(claude_slot_usage))
                    elif claimed_usage:
                        claude_slot_usage[slot] = claimed_usage
                        for mid, (slot_w, slot_c) in claimed_usage.items():
                            w_dest, c_dest = claude_seen_msg_usage.setdefault(mid, ({}, {}))
                            for k, v in slot_w.items():
                                if v > w_dest.get(k, 0):
                                    w_dest[k] = v
                            for k, v in slot_c.items():
                                c_dest[k] = c_dest.get(k, 0) + v
        if claude_orig_order is not None and len(out) - prov_start > 1:
            out[prov_start:] = sorted(
                out[prov_start:],
                key=lambda s: claude_orig_order.get(s.get('source', ''), len(claude_orig_order)),
            )
        if prov == 'antigravity' and (ag_children or (activity and activity.parents)):
            # Antigravity parent->child links live in the parent transcript, so drop any child discovered first,
            # independently of stats, keep_text, setup_counters, or optional activity graph collection.
            known_children = set(ag_children or ())
            if activity and activity.parents:
                known_children.update(key[1] for key in activity.parents if len(key) == 2 and key[0] == 'antigravity')
            kept = [s for s in out if not (s['provider'] == 'antigravity' and s.get('root_id') in known_children)]
            if len(kept) != len(out):
                sessions_found -= len(out) - len(kept)
                out[:] = kept
        if errors and stats is not None:
            stats.setdefault('history_errors', set()).add(prov)
    if record_empty is not None and pending_empty:
        referenced = (set(graph.parents.values()) | set(graph.launch)) if graph else set()
        for path_str, prov_k, sid_k, meta in pending_empty:
            if (prov_k, sid_k) not in referenced:
                record_empty[path_str] = meta
    if progress is not None:
        progress(files_scanned, files_total, sessions_found, True)
    return out


def _warn(stats, key):
    """Count one absorbed anomaly (measurement_window.WARNING_KEYS) in the read's stats."""
    if stats is not None:
        stats[key] = stats.get(key, 0) + 1


def _harness(stats, provider, key, n=1):
    """7.25: per harness, how many history files (or unlistable folders) were unreadable or read only in part. Counts
    and the closed provider key only: no path, file name or session id."""
    if stats is not None:
        row = stats.setdefault('unreadable_by_harness', {}).setdefault(provider, {'unreadable': 0, 'partial': 0})
        row[key] += n


def _unread_until(stats, f):
    """The latest instant a skipped or partly read file could hold activity: its mtime ('unknown' when even that fails).
    The days before it are partial in the daily buckets, never complete zeros."""
    if stats is None or stats.get('unreadable_until') == 'unknown':
        return
    try:
        stamp = os.path.getmtime(f)
    except (OSError, ValueError):
        stats['unreadable_until'] = 'unknown'
        return
    stats['unreadable_until'] = max(stamp, stats.get('unreadable_until') or stamp)


def _native_ids_of(f, prov):
    """The ids a native stream answers to (file stem, parent folder, uuids in the name, the Kimi session folder)."""
    return _readers.get_reader(prov).native_ids(f)


def _read_timelines(home, lo, hi, include_headless, include_sdk, providers, stats, keep_text, setup_counters, agents,
                    native=frozenset(), *, measurement, activity=None, local_activity=None):
    """Paseo agents whose native history was not read here: missing, unparseable, or of a provider without a reader.
    Any requested family (Claude, Codex, Antigravity, Gemini, Kimi) falls back to its Paseo timeline when no native stream
    with its session id parsed (`native`, from _read_sessions); «other» is read only when every provider is requested.
    Agents sharing one native session id are one session (read once). Structure only."""
    from setup_profile import SessionCounter
    wanted = [(aid, a) for aid, a in sorted(agents.items())
              if not a['internal'] and ((a['family'] != 'other' and a['family'] in providers)
                                        or (a['family'] == 'other' and set(providers) >= {'claude', 'codex', 'kimi'}))]
    scope = (stats or {}).get('activity_scope')
    local_scope = (stats or {}).get('local_activity_scope')
    if activity and (wanted or scope):
        contains = measurement.contains if measurement else lambda t: lo <= t < hi
        compatible = [(aid, a) for aid, a in wanted if not scope or a['family'] in scope.allowed]
        activity.children(home, compatible, contains, scope)
    if local_activity is not None and (wanted or local_scope):
        contains = measurement.contains if measurement else lambda t: lo <= t < hi
        compatible = [(aid, a) for aid, a in wanted if not local_scope or a['family'] in local_scope.allowed]
        local_activity.children(home, compatible, contains, local_scope)
    if not wanted:
        return []
    out, errors, streams = [], set(), set()
    for aid, a in wanted:
        stream = (a['family'], a['session_id'])
        native_stream = bool(a['session_id'] and stream in native)
        # Read scoped native-root timelines for interval reconciliation, while
        # leaving the legacy returned session and its counters native-only.
        if native_stream and (not activity or (scope and a['family'] not in scope.allowed)):
            continue
        if a['session_id']:
            if stream in streams:
                continue                                    # another Paseo agent on the same native session: read once
        counter = SessionCounter(a['family']) if keep_text or setup_counters else None
        event_window = EventWindow(measurement) if measurement else None
        if counter is not None:
            counter.measurement = measurement
            counter.benchmark_since = lo
        try:
            _, _, ev, partial = read_paseo_timeline(home, aid, lo, hi, counter, automated=a['automated'],
                                                    **({'event_window': event_window} if event_window else {}))
        except FileNotFoundError:
            break
        except OSError:
            errors.add(a['family'])
            _warn(stats, 'unreadable_files')
            _harness(stats, a['family'], 'unreadable')
            if stats is not None:
                stats['unreadable_until'] = 'unknown'
            continue
        if a['session_id'] and ev:
            streams.add(stream)
            if isinstance(native, set):
                native.add(stream)
        if partial:
            errors.add(a['family'])
            _warn(stats, 'partly_read_files')
            _harness(stats, a['family'], 'partial')
            if stats is not None:
                stats['unreadable_until'] = 'unknown'
        persons = sum(1 for e in ev if e[1] == 'person')
        eligible = bool(ev) if measurement else persons >= 2
        if activity and (not scope or a['family'] in scope.allowed):
            # Root evidence is independent of successful enumeration of child scopes.
            if scope and (ev or partial):
                scope.timeline(agents, aid)
            minutes = {int(t.timestamp() // 60) for t, role, _, _ in ev if role == 'agent'}
            activity.register(activity.root(aid), minutes, 'sdk', bool(persons), fallback=True)
        if local_activity is not None and (not local_scope or a['family'] in local_scope.allowed):
            if local_scope and (ev or partial):
                local_scope.timeline(agents, aid)
            minutes = {int(t.timestamp() // 60) for t, role, _, _ in ev if role == 'agent'}
            local_activity.register(local_activity.root(aid), minutes, 'sdk', bool(persons), fallback=True)
        if native_stream:
            continue
        if eligible and stats is not None:
            stats['sdk_sessions'] = stats.get('sdk_sessions', 0) + 1
        if not ev or not ((include_sdk and eligible) or include_headless) or not (measurement or persons):
            continue
        if event_window and event_window.incomplete and stats is not None:
            stats['incomplete_coverage'] = True
            _warn(stats, 'boundary_sessions')
        session = {'provider': a['family'], 'is_sdk': True, 'events': sorted(ev, key=lambda e: e[0]),
                   'clock_skew': False, 'source': 'paseo:' + aid, 'structure_only': True, 'launcher': 'paseo'}
        if counter is not None:
            session['setup_counter'] = counter.finish()
        if stats is not None:
            stats['paseo_sessions'] = stats.get('paseo_sessions', 0) + 1
        out.append(session)
    if errors and stats is not None:
        stats.setdefault('history_errors', set()).update(errors)
    return out


def _shape(txt):
    """What items needs to know of a text without the text: empty, blank, or not."""
    return ('x' if txt.strip() else ' ') if txt else ''


def item_counts(sessions):
    """(units, person units) that items would make, without building any excerpt (the preview before the consent)."""
    units = persons = 0
    for s in sessions:
        if s.get('structure_only'):
            continue
        prev = False
        for _, role, txt, _ in s['events']:
            if role == 'agent' and txt.strip():
                prev = True
            elif role == 'person':
                units += 1
                persons += bool(txt)
                prev = False
        units += prev
    return units, persons


def own_work_stretches(sessions):
    """Person-started stretches, counted within each session even if they overlap."""
    minutes = []
    for session in sessions:
        start = last_action = None
        for timestamp, role, _, _ in session['events']:
            if role == 'person':
                if last_action is not None:
                    minutes.append((last_action - start).total_seconds() / 60)
                start, last_action = timestamp, None
            elif start is not None:
                if (timestamp - (last_action or start)).total_seconds() > GAP_STRETCH * 60:
                    if last_action is not None:
                        minutes.append((last_action - start).total_seconds() / 60)
                    start = last_action = None
                else:
                    last_action = timestamp
        if last_action is not None:
            minutes.append((last_action - start).total_seconds() / 60)
    return {'mean_minutes': round(statistics.mean(minutes), 1) if minutes else None,
            'median_minutes': round(statistics.median(minutes), 1) if minutes else None,
            'count': len(minutes), 'enough': len(minutes) >= 30}


def mechanics(sessions):
    """M7 by the 8Hats method: a stretch starts at a person turn and ends at the agent's last action before the next person turn;
    an agent pause over 30 minutes ends it, and agent work resumed after the pause starts a new stretch. Overlapping
    stretches of parallel sessions merge. M8: agent active minutes (pauses up to 10 minutes) and tokens."""
    stretches, active, tokens, person_turns = [], 0.0, 0, 0
    for s in sessions:
        ev = s['events']
        last_agent = None
        overrides = s.get('token_overrides', {})
        for i, (t, role, _, tok) in enumerate(ev):
            tokens += overrides.get(i, tok)
            if role == 'agent':
                if last_agent and (t - last_agent).total_seconds() <= GAP_ACTIVE * 60:
                    active += (t - last_agent).total_seconds() / 60
                last_agent = t
            else:
                person_turns += 1
        start = end = None
        for t, role, _, _ in ev:
            if role == 'person':
                if start is not None and end > start:
                    stretches.append((start, end))
                start = end = t
            elif start is not None:
                if (t - end).total_seconds() > GAP_STRETCH * 60:
                    if end > start:
                        stretches.append((start, end))
                    start = end = t
                else:
                    end = t
        if start is not None and end > start:
            stretches.append((start, end))
    merged = []
    for a, b in sorted(stretches):
        if merged and a <= merged[-1][1]:
            merged[-1] = (merged[-1][0], max(b, merged[-1][1]))
        else:
            merged.append((a, b))
    mins = [(b - a).total_seconds() / 60 for a, b in merged]
    return {'person_turns': person_turns, 'sessions': len(sessions),
            'M7': {'median_minutes': round(statistics.median(mins), 1) if mins else None,
                   'longest_minutes': round(max(mins), 1) if mins else None, 'count': len(mins)},
            'agent_active_minutes': round(active, 1), 'tokens': tokens or None}


def items(sessions):
    """Units for the classifier, in session order: each person turn with the agent text just before it, and each final
    agent text of a session that no person turn followed (so a done claim nobody answered is still counted)."""
    out = []
    for si, s in enumerate(sessions):
        if s.get('structure_only'):
            continue                    # a Paseo timeline session: structure only, no text to label
        prev = ''
        for ei, (t, role, txt, _) in enumerate(s['events']):
            if role == 'agent' and txt.strip():
                prev = txt
            elif role == 'person' and not is_automated_turn(txt):
                # The event index keeps ids unique when a log repeats a message at the same moment.
                out.append({'id': hashlib.sha1(f'{si}|{ei}|{t.isoformat()}|{txt[:50]}'.encode()).hexdigest()[:12], 'session': si, 'event': ei,
                            'agent_before': prev[-700:], 'person': txt[:800]})
                prev = ''
        if prev:
            out.append({'id': hashlib.sha1(f'{si}|end|{prev[-50:]}'.encode()).hexdigest()[:12], 'session': si,
                        'agent_before': prev[-700:], 'person': ''})
    return out


def without_others(sessions, its, labels, *, starts=None):
    """Sessions with the turns the classifier marked as written by an agent or a script removed, so M7 and M8 count check-ins
    with the person only; unlabelled turns stay."""
    drop = {(i['session'], i['event']) for i in its if 'event' in i and labels.get(i['id'], {}).get('author', 'person') != 'person'}
    result = []
    for si, s in enumerate(sessions):
        start = starts[si] if starts is not None else 0
        overrides = s.get('token_overrides', {})
        events, remapped = [], {}
        for i in range(start, len(s['events'])):
            if (si, i) in drop:
                continue
            if i in overrides:
                remapped[len(events)] = overrides[i]
            events.append(s['events'][i])
        kept = dict(s, events=events)
        if overrides:
            kept['token_overrides'] = remapped
        result.append(kept)
    return result


def valid_label(o):
    """One label in the shape CLASSIFY.md gives, every field present, and consistent with its definitions: proof is n/a
    exactly when claims_done is false. Older development inputs may still have a style-only label."""
    if not isinstance(o, dict) or not all(isinstance(o.get(k), str) for k in ('id', 'author', 'kind', 'proof', 'work')):
        return False
    if not (o.get('author') in AUTHORS and o.get('kind') in KINDS and isinstance(o.get('claims_done'), bool)
            and isinstance(o.get('prev_is_result'), bool) and o.get('proof') in PROOFS and o.get('work') in WORKS):
        return False
    if 'domain' in o and o['domain'] not in ('business', 'engineering'):
        return False
    if 'prev_domain' in o and o['prev_domain'] not in ('business', 'engineering', 'mixed'):
        return False
    if 'nudge' in o and not isinstance(o['nudge'], bool):
        return False
    if 'rework_cause' in o:
        rc = o['rework_cause']
        if rc is None:
            pass
        elif isinstance(rc, str):
            if rc.strip().lower() in ('', 'n/a', 'none'):
                pass
            elif rc not in REWORK_CAUSES or o['kind'] not in ('sent_back', 'took_over'):
                return False
        else:
            return False
    import au_trace
    if any(k in o and (not isinstance(o[k], str) or o[k] not in allowed)
           for k, allowed in (('au_answer', au_trace.ANSWERS), ('au_outcome', au_trace.OUTCOMES))):
        return False
    return (o['proof'] == 'n/a') == (not o['claims_done']) and (not o.get('style_only') or o['kind'] == 'sent_back')


CODEX_NO_TOOLS = ('--disable', 'apps', '--disable', 'plugins')


def run_cli(tool, prompt, model, workdir, allow_claude_config=False):
    workdir = Path(workdir).resolve()
    workdir.mkdir(parents=True, exist_ok=True)
    if tool == 'claude':
        cmd = ['claude', '-p', '--no-session-persistence', '--strict-mcp-config', '--tools', '', '--output-format', 'json']
        if os.environ.get('ANTHROPIC_API_KEY'):
            cmd.append('--bare')  # skips hooks, plugins and CLAUDE.md discovery; needs an API key
        elif not allow_claude_config:
            raise ClassifierError('claude without ANTHROPIC_API_KEY would load your hooks, plugins and CLAUDE.md, which could see '
                                  'the text; set ANTHROPIC_API_KEY, use --classify codex, or pass --allow-claude-config to accept that')
        cmd += ['--model', model] if model else []
        r = subprocess.run(cmd, input=prompt, capture_output=True, text=True, timeout=600, cwd=workdir)
        if r.returncode != 0:
            raise ClassifierError(f'claude exited {r.returncode}')
        try:
            return json.loads(r.stdout).get('result', '')
        except ValueError:
            raise ClassifierError('claude returned no JSON')
    if tool == 'codex':
        outf = workdir / 'answer.txt'
        # --ignore-user-config only on request: it would drop a person's own provider routing (review 14.11, P2), but a
        # shared host whose Codex config starts MCP servers needs it for internal runs (8Hats developer notes, «Former mode»).
        iso = ['--ignore-user-config'] if os.environ.get('DIAGNOSE_CODEX_ISOLATED') == '1' else []
        # Apps and plugins of the person's Codex account are tools too; mcp_servers={} does not switch them off. A Codex that
        # does not know these switches exits with an error, so the text is never read with the tools connected.
        cmd = ['codex', 'exec', *iso, *CODEX_NO_TOOLS, '--ephemeral', '-c', 'mcp_servers={}', '-s', 'read-only', '--skip-git-repo-check',
               '-C', str(workdir), '-o', str(outf)] + (['-m', model] if model else []) + ['-']
        r = subprocess.run(cmd, input=prompt, capture_output=True, text=True, timeout=900, cwd=workdir)
        if r.returncode != 0:
            if any(s in (r.stderr or '').lower() for s in ('unknown feature', "unexpected argument '--disable'")):
                raise ClassifierError('this Codex version cannot switch off connected apps and plugins; update Codex and run Checkup again')
            raise ClassifierError(f'codex exited {r.returncode}')
        try:
            return outf.read_text()
        finally:
            outf.unlink(missing_ok=True)
    raise ClassifierError('unknown classifier')


def _ask(batch, tool, model, workdir, allow_claude_config):
    prompt = (HERE / 'CLASSIFY.md').read_text() + '\n\nInput lines:\n' + '\n'.join(
        json.dumps({k: i[k] for k in ('id', 'agent_before', 'person')}, ensure_ascii=False) for i in batch)
    want = {i['id'] for i in batch}
    labels = {}
    for line in run_cli(tool, prompt, model, workdir, allow_claude_config).splitlines():
        line = line.strip().strip(',')
        if line.startswith('{'):
            try:
                o = json.loads(line)
            except ValueError:
                continue
            if o.get('id') in want and valid_label(o):
                labels[o['id']] = o
    return labels


def classify(batch, tool, model, workdir, allow_claude_config=False):
    """Labels a batch; one retry sends only the units still unlabelled, and labels from the first answer are kept."""
    labels = _ask(batch, tool, model, workdir, allow_claude_config)
    rest = [i for i in batch if i['id'] not in labels]
    if rest:
        labels.update(_ask(rest, tool, model, workdir, allow_claude_config))
    return labels  # still incomplete after one retry: the caller marks the run incomplete


def label_all(its, tool, model, workdir, log=print, allow_claude_config=False):
    labels, missing = {}, 0
    for i in range(0, len(its), BATCH):
        b = its[i:i + BATCH]
        got = classify(b, tool, model, workdir, allow_claude_config)
        labels.update(got)
        missing += len(b) - len(got)
        log(f'classified {min(i + BATCH, len(its))}/{len(its)}; missing so far {missing}')
    return labels, missing


def wilson(num, den, z=1.96):
    if not den or not (0 <= num <= den):
        return None
    p = num / den
    c = (p + z * z / (2 * den)) / (1 + z * z / den)
    h = z * ((p * (1 - p) / den + z * z / (4 * den * den)) ** 0.5) / (1 + z * z / den)
    return [round(max(0.0, c - h), 3), round(min(1.0, c + h), 3)]


def share(num, den, status):
    if not den:
        return {'numerator': num, 'denominator': den, 'status': 'not available', 'share': None, 'ci95': None, 'enough': False}
    return {'numerator': num, 'denominator': den, 'status': status, 'share': round(num / den, 3),
            'ci95': wilson(num, den), 'enough': den >= ENOUGH}


def tasks_of(its, labels):
    """Group a session's person turns into tasks: a task starts at a new_task turn (or the session's first turn)."""
    tasks, cur, cur_session = [], None, None
    for i in its:
        lab = labels.get(i['id'])
        if lab is None or not i['person']:
            continue
        if cur is None or i['session'] != cur_session or lab['kind'] == 'new_task':
            cur = []
            tasks.append(cur)
            cur_session = i['session']
        cur.append(lab)
    return tasks


TASK_PROXY = 'unit = task (from a «new task» message to the next), standing in for the method\'s result'


def style_counts(accepted):
    """Style-only fixes (M5) for work on texts: accepted tasks with any text turn, and of them those with a style-only
    send-back that was itself about text. Mixed tasks count by the turn, not by which kind came first (method review 19.11)."""
    eligible = [t for t in accepted if any(x.get('work') == 'text' for x in t)]
    hit = sum(1 for t in eligible if any(x['kind'] == 'sent_back' and x.get('style_only', False) and x.get('work') == 'text' for x in t))
    return hit, len(eligible)


def measures(its, labels, mech, complete, author_filter=False):
    """Per the 8Hats method, approximated without a result identity in the logs: a task stands for its result (see README)."""
    if author_filter:
        labels = {k: v for k, v in labels.items() if v.get('author', 'person') == 'person'}
    status = 'counted from logs (model-labelled)' if complete else 'incomplete: some labels missing'
    tasks = tasks_of(its, labels)
    reacted = [t for t in tasks if any(x['kind'] in ('sent_back', 'took_over', 'accept') for x in t)]
    last_kind = [next((x['kind'] for x in reversed(t) if x['kind'] in ('sent_back', 'took_over', 'accept')), None) for t in reacted]
    accepted = [t for t, k in zip(reacted, last_kind) if k == 'accept']
    # Real logs: most tasks get no explicit reaction (the person moves on). Reacted-to tasks then over-represent
    # complaints, so M2/M3 also show the share among all tasks, where a silent move counts as not returned (a lower bound),
    # and M8 also divides by tasks not left returned or taken over.
    def last_reaction(t):
        return next((x['kind'] for x in reversed(t) if x['kind'] in ('sent_back', 'took_over', 'accept')), None)
    settled = [t for t in tasks if last_reaction(t) not in ('sent_back', 'took_over')]
    ALL_NOTE = 'among all tasks; a task you moved on from without a reaction counts as not returned, so this is a lower bound'
    # A handover is the agent's last message before your reply or at the end of a session; each occurrence counts once.
    claims = {i['id']: labels[i['id']]['proof'] for i in its if i['id'] in labels and i['agent_before'] and labels[i['id']]['claims_done']}
    tok, mins = mech['tokens'], mech['agent_active_minutes']
    return {
        'M1_explain_again': dict(share(sum(1 for t in tasks if any(x.get('re_explain', False) for x in t)), len(tasks), status), proxy=TASK_PROXY),
        'M2_fix_output': dict(share(sum(1 for t in reacted if any(x['kind'] == 'sent_back' for x in t)), len(reacted), status), proxy=TASK_PROXY,
                              all_tasks=dict(share(sum(1 for t in tasks if any(x['kind'] == 'sent_back' for x in t)), len(tasks), status), note=ALL_NOTE)),
        'M3_finish_by_hand': dict(share(sum(1 for t in reacted if any(x['kind'] == 'took_over' for x in t)), len(reacted), status), proxy=TASK_PROXY,
                                  all_tasks=dict(share(sum(1 for t in tasks if any(x['kind'] == 'took_over' for x in t)), len(tasks), status), note=ALL_NOTE)),
        'M4_done_without_proof': dict(share(sum(1 for p in claims.values() if p == 'none'), len(claims), status),
                                      proxy='handover messages (the AI assistant\'s last message before your reply or at session end)'),
        'M5_style_rewrite': dict(share(*style_counts(accepted), status),   # style is a measure of writing for people (Slava, 18.11.2026)
                                 proxy='accepted tasks with text work that had a style-only send-back about text'),
        'M6_repeat_via_skill': {'status': 'not available', 'note': 'not measured by this version'},
        'M7_time_between_checkins': dict(mech['M7'], status=(f"incomplete: authorship unknown for {mech['person_turns_unknown_author']} turns, counted as yours"
                                                              if mech.get('person_turns_unknown_author') else 'counted from logs'),
                                         proxy='a stretch ends at the AI assistant\'s last action before your next message (not at a detected request)'),
        'M8_cost_per_accepted': {
            'accepted': len(accepted),
            'agent_active_minutes_total': mins, 'tokens_total': tok,
            'agent_active_minutes_per_accepted': round(mins / len(accepted), 1) if accepted and complete else None,
            'tokens_per_accepted': round(tok / len(accepted)) if accepted and tok and complete else None,
            'settled': len(settled),
            'agent_active_minutes_per_settled': round(mins / len(settled), 1) if settled and complete else None,
            'tokens_per_settled': round(tok / len(settled)) if settled and tok and complete else None,
            'person_minutes': None, 'money': None,
            'proxy': 'per accepted task; window totals divided by accepted tasks. "settled" = tasks not left sent back or taken over '
                     '(explicitly accepted or moved on from silently), an upper bound on accepted results',
            'status': ('incomplete: some labels missing, ratios withheld' if not complete else
                       'per accepted task; person minutes and money not available' if accepted else 'not available')},
        'coverage': {'labelled': len(labels), 'items': len(its), 'complete': complete},
    }


FLOW_COMMANDS = ('prepare', 'collect', 'health-check', 'status', 'report', 'open', 'choose', 'share-check', 'link', 'upload', 'resume-upload', 'run-report', 'next', 'answer', 'reset', 'share-ratings', 'share-v3', 'observed-share')   # the agent flow (flow.py)


def report_html(pkg, path, lang='en', share_bytes=None, example=False):
    """The executive memo; only aggregates from pkg are used. `share_bytes`: the
    bytes of this run's diagnostic-share.json, for the memo's one-click import (7.15)."""
    sys.path.insert(0, str(HERE))
    import au_report
    Path(path).write_text(au_report.render(pkg, share_bytes, example), encoding='utf-8')


def run_eval(turns_path, labels_glob, tool, model, sample, workdir, seed=1114, allow_claude_config=False):
    ref = {}
    for f in sorted(glob.glob(labels_glob)):
        for line in open(f):
            try:
                o = json.loads(line)
            except ValueError:
                continue
            if o.get('id') and o.get('author') == 'owner':
                ref[o['id']] = o
    pool = [t for t in (json.loads(l) for l in open(turns_path)) if t.get('id') in ref]
    random.Random(seed).shuffle(pool)
    its = [{'id': t['id'], 'session': 0, 'agent_before': (t.get('prev_assistant') or '')[-700:], 'person': t['text'][:800]} for t in pool[:sample]]
    got, missing = label_all(its, tool, model, workdir, log=lambda m: print(m, file=sys.stderr), allow_claude_config=allow_claude_config)
    both = [i['id'] for i in its if i['id'] in got]
    tp = sum(1 for k in both if ref[k].get('rework') and got[k]['kind'] == 'sent_back')
    fp = sum(1 for k in both if not ref[k].get('rework') and got[k]['kind'] == 'sent_back')
    pos = sum(1 for k in both if ref[k].get('rework'))
    agree = lambda f: round(sum(1 for k in both if f(k)) / len(both), 3) if both else None
    return {'tool': tool, 'model': model, 'sample': len(its), 'labelled': len(both), 'missing': missing,
            'sent_back_vs_reference_rework_agreement': agree(lambda k: (got[k]['kind'] == 'sent_back') == bool(ref[k].get('rework'))),
            'prev_is_result_agreement': agree(lambda k: bool(got[k].get('prev_is_result')) == bool(ref[k].get('prev_is_result'))),
            'author_person_agreement': agree(lambda k: got[k].get('author', 'person') == 'person'),
            'reference_rework': pos, 'true_positive': tp, 'false_positive': fp,
            'recall': round(tp / pos, 3) if pos else None, 'precision': round(tp / (tp + fp), 3) if tp + fp else None,
            'reference': 'model labels (rework-share v2), not human labels'}


def main():
    if len(sys.argv) > 1 and (sys.argv[1] in FLOW_COMMANDS
                              or (sys.argv[1] == 'practice' and (HERE / 'practice').with_suffix('.py').is_file())):   # 8Hats edition only
        sys.path.insert(0, str(HERE))
        import flow
        sys.exit(flow.main(sys.argv[1:]))
    sys.exit('usage: python3 checkup.py {' + ','.join(FLOW_COMMANDS) + '} ...  (the steps are in AGENT-INSTRUCTIONS.md)')


if __name__ == '__main__':
    main()
