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

HERE = Path(__file__).resolve().parent
MEMO_LANGS = ('en',)              # the languages the memo code can write


def memo_langs():
    """The memo languages this copy offers: English, and another one only where its agent instructions ship next to this
    script. The English package ships only the English instructions, so it makes the memo and the share text in English
    only. The Russian code stays saved
    (19.11) and still runs in the development folder and in a Russian build."""
    return [lang for lang in MEMO_LANGS if lang == 'en' or (HERE / f'AGENT-INSTRUCTIONS.{lang}.md').is_file()]


SKIP = ('<command-name>', '<local-command', 'Caveat:', '<task-notification>', '[Request interrupted',
        'This session is being continued', '<environment_context>', '<user_instructions>', '# AGENTS.md', '<turn_aborted>',
        '<user_shell_command>', '<system-reminder>', '<permissions instructions>', '<skill>', '<paseo-system>')
INTERACTIVE_CLAUDE = {None, 'cli', 'claude-vscode', 'claude-desktop', 'claude-jetbrains'}
INTERACTIVE_CODEX = {None, 'codex_cli_rs', 'codex_vscode', 'codex-tui', 'Codex Desktop'}
CODEX_AUTOMATION_ORIGINATORS = ('codex_exec', 'exec')
# Claude sessions run through the Agent SDK (Paseo and similar hosts) carry these; one-prompt `claude -p` runs do too,
# so with --include-sdk only sessions with at least two person turns count, and agents' relays are filtered by author.
SDK_CLAUDE = {'sdk-cli', 'sdk-ts', 'sdk-py'}
GAP_ACTIVE, GAP_STRETCH, BATCH = 10, 30, 40
# Window rule: last 2 weeks; if too little data, a month. A share near 50 % needs about 96 cases for
# ±10 percentage points at 95 % (1.96² × 0.25 / 0.1²); about half of a person's messages react to a result,
# so ≥ 200 messages over ≥ 5 active days.
DEFAULT_DAYS, FALLBACK_DAYS, MIN_MESSAGES, MIN_ACTIVE_DAYS, ENOUGH = 14, 30, 200, 5, 96
KINDS = {'new_task', 'sent_back', 'took_over', 'accept', 'clarify', 'other'}
WORKS = {'text', 'code', 'other'}   # what a piece of work produces (CLASSIFY.md); style-only fixes count only for text
AUTHORS = {'person', 'agent', 'automated'}
PROOFS = {'test', 'file', 'link', 'output', 'none', 'n/a'}
# Measured once on the 8Hats reference set (kept by 8Hats, not shipped); shown in the report only for that backend and model.
EVALUATED = {('codex', 'gpt-6.1-sol'): 'on 465 8Hats messages, this model\'s “sent back” label matched reference labels '
                                     '(themselves made by a model and cross-checked by a second model, kappa 0.79) on 93.5% of messages '
                                     '(precision 0.77, recall 0.68)'}


class ClassifierError(RuntimeError):
    pass


def ts(v):
    try:
        t = dt.datetime.fromisoformat(str(v).replace('Z', '+00:00'))
        return t if t.tzinfo else t.replace(tzinfo=dt.timezone.utc)
    except (ValueError, TypeError):
        return None


def text_of(c):
    if isinstance(c, str):
        return c
    if isinstance(c, list):
        if any(isinstance(b, dict) and b.get('type') in ('tool_result', 'function_call_output') for b in c):
            return None
        return '\n'.join(
            b['text'] for b in c
            if isinstance(b, dict) and isinstance(b.get('text'), str) and b.get('type') in (None, 'text', 'input_text', 'output_text')
        )
    return None


RELAY = re.compile(r'^<[a-z-]+-message\b')
# Paseo can append its envelope to the relayed text instead of leading with it.
PASEO_RELAY_SUFFIX = re.compile(
    r'(?:^|\n)<paseo-message\b(?=[^>\n]*\bmessage-id="[^"]+")(?![^>\n]*\bkind="user-message")'
    r'(?=[^>\n]*(?:\bsource-agent-id="[^"]+"|\bkind="(?:schedule|agent-notification)"))[^>\n]*/>\s*$'
)


# Paseo's leading system envelope carries the sending agent or an automated kind. An explicit user-message kind stays
# a person turn even when the envelope also names a source agent.
PASEO_SYSTEM_RELAY = re.compile(
    r'^<paseo-system\b(?![^>\n]*\bkind="user-message")(?=[^>\n]*(?:\bsource-agent-id="[^"]+"|\bkind="(?:agent-message|agent-notification|schedule)"))'
)


def is_automated_turn(text):
    text = _strip_user_request_wrapper(text).lstrip()
    return bool(RELAY.match(text) or PASEO_RELAY_SUFFIX.search(text) or PASEO_SYSTEM_RELAY.match(text)
                or text.startswith((*SKIP, '<SYSTEM_MESSAGE>')))


def paseo_resolve(sender, provider_person):
    import paseo_author as pa
    return pa.resolve(sender, provider_person)


def paseo_author(record, provider='claude'):
    # The run's Paseo author map lives in paseo_author, so every importer (also diagnose.py run as a script) sees one state.
    import paseo_author as pa
    return pa.author(record, provider)


def is_codex_user_item(record):
    payload = record.get('payload') or {}
    return record.get('type') == 'response_item' and payload.get('type') == 'message' and payload.get('role') == 'user'


def is_codex_user_event(record):
    payload = record.get('payload') or {}
    return record.get('type') == 'event_msg' and payload.get('type') == 'user_message'


def claude_person_mark(record):
    origin = record.get('origin')
    return isinstance(origin, dict) and origin.get('kind') == 'human'


def person_text(s):
    return s.strip() if isinstance(s, str) and s.strip() and not is_automated_turn(s) else None


class _ReadHealth:
    """One source file, including preview reads where no text or trace is retained."""
    parsed = dropped_lines = truncated_tail_lines = 0
    line = 0
    partial = False
    hash_digest = True
    prefilter_lo = None
    prefilter_min_bytes = 0
    origin_ready = True
    index_lo = None
    boundary_hit = False


def count_unreadable_line(evidence, raw, lo, hi, timestamp=None, *, malformed_json=False, event_window=None):
    if (malformed_json and evidence.parsed and not raw.endswith(b'\n')
            and raw.lstrip().startswith(b'{')):
        # 7.25: the file is being written; its unfinished last line is skipped and counted
        # as a warning, never a dropped line, and never makes the file, session or harness partial.
        evidence.truncated_tail_lines += 1
        return
    if timestamp is None:
        # A damaged record can still have an intact timestamp field.
        match = re.search(rb'"timestamp"\s*:\s*"([^"\\]+)"', raw)
        if match:
            parse = event_timestamp if event_window else ts
            timestamp = parse(match[1].decode('ascii', errors='replace'))
    if event_window:
        if timestamp is None:
            evidence.partial = True
        event_window.observe(timestamp)
        in_window = event_window.contains(timestamp)
    else:
        in_window = timestamp is None or lo <= timestamp < hi
    index_lo = getattr(evidence, 'index_lo', None)
    if timestamp is not None and index_lo is not None and lo is not None and index_lo <= timestamp < lo:
        evidence.boundary_hit = True
    if in_window:
        evidence.dropped_lines += 1


_TAIL_STAMP_RE = re.compile(rb'"(?:timestamp|created_at)"\s*:\s*"([^"\\]+)"')
_PREFILTER_KEEP = (
    b'session_meta', b'"type":"user"', b'"type": "user"', b'"role":"user"', b'"role": "user"',
    b'user_message', b'USER_INPUT', b'UserMessage', b'is_subagent',
    b'totalCostUSD', b'totalLinesAdded', b'totalLinesRemoved',
)


def _window_contains(lo, hi, health):
    index_lo = getattr(health, 'index_lo', None)
    def contains(stamp):
        if stamp is None:
            return False
        if lo <= stamp < hi:
            return True
        if index_lo is not None and index_lo <= stamp < lo:
            health.boundary_hit = True
        return False
    return contains


def _tail_max_ts(f):
    """Latest parseable tail timestamp when f opens safely without symlinks and every tail timestamp is parseable, else None."""
    try:
        with _open_nofollow(f) as fh:
            size = os.fstat(fh.fileno()).st_size
            if size > 65536:
                fh.seek(size - 65536)
            tail = fh.read()
    except OSError:
        return None
    latest = None
    for match in _TAIL_STAMP_RE.finditer(tail):
        stamp = ts(match.group(1).decode('ascii', errors='replace'))
        if stamp is None:
            return None
        if latest is None or stamp > latest:
            latest = stamp
    return latest


def _tail_before(f, lo):
    """True only when f opens safely without symlinks, has >=1 parseable tail timestamp, and every tail timestamp < lo."""
    latest = _tail_max_ts(f)
    return latest is not None and latest < lo


def _line_before(raw, prefilter_lo, health=None):
    """True only when raw is a complete JSON-object line with >=1 parseable timestamp and every timestamp < prefilter_lo."""
    if not raw.endswith(b'\n'):
        return False
    stripped = raw.strip()
    if not (stripped.startswith(b'{') and stripped.endswith(b'}')):
        return False
    for token in _PREFILTER_KEEP:
        if token in raw:
            return False
    index_lo = getattr(health, 'index_lo', None)
    found = saw_boundary = False
    for match in _TAIL_STAMP_RE.finditer(raw):
        stamp = ts(match.group(1).decode('ascii', errors='replace'))
        if stamp is None or stamp >= prefilter_lo:
            return False
        if index_lo is not None and stamp >= index_lo:
            saw_boundary = True
        found = True
    if found and saw_boundary:
        health.boundary_hit = True
    return found


def _records(lines, health, lo, hi, event_window):
    prefilter_lo = None if event_window is not None else getattr(health, 'prefilter_lo', None)
    prefilter_min = getattr(health, 'prefilter_min_bytes', 0)
    hash_digest = getattr(health, 'hash_digest', True)
    for raw in lines:
        if hash_digest and getattr(health, 'activity', None):
            health.activity.digest.update(raw)
        if not raw.strip():
            continue
        if (prefilter_lo is not None and health.parsed >= 5 and getattr(health, 'origin_ready', True)
                and not (getattr(health, 'activity', None) and health.activity.labelling)
                and len(raw) >= prefilter_min and _line_before(raw, prefilter_lo, health)):
            continue
        health.line += 1
        try:
            row = json.loads(raw)
        except (ValueError, RecursionError):
            count_unreadable_line(health, raw, lo, hi, malformed_json=True, event_window=event_window)
            continue
        if not isinstance(row, dict) or not row:
            count_unreadable_line(health, raw, lo, hi, event_window=event_window)
            continue
        health.parsed += 1
        yield raw, row


def _check_usage(record, key, health):
    """Invalid counters are missing evidence. Keep the rest of the message and its action."""
    usage = record.get(key)
    if usage is None:
        return
    fields = ('input_tokens', 'output_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens',
              'cached_input_tokens', 'total_tokens')
    if not isinstance(usage, dict) or any(type(usage[k]) is not int or usage[k] < 0
                                          for k in fields if usage.get(k) is not None):
        health.partial = True
        record.pop(key)


def read_claude(f, lo, hi, setup_counter=None, health=None, *, au_log=None, event_window=None):
    health = health or au_log or _ReadHealth()
    get_stamp = event_timestamp if event_window else ts
    contains = event_window.contains if event_window else _window_contains(lo, hi, health)
    ev, origin = [], None
    health.origin_ready = False
    seen_responses = set()
    activity = getattr(health, 'activity', None)
    if activity is None and Path(f).parent.name == 'subagents':
        activity = agent_activity.Native('claude', f)
    with _open_nofollow(f) as fh:
        for raw, d in _records(fh, health, lo, hi, event_window):
            t = get_stamp(d.get('timestamp'))
            if (not isinstance(d.get('type'), str) or isinstance(d.get('sessionId'), (list, dict))
                    or isinstance(d.get('entrypoint'), (list, dict)) or isinstance(d.get('uuid'), (list, dict))):
                count_unreadable_line(health, raw, lo, hi, t, event_window=event_window)
                continue
            if d.get('type') in ('user', 'assistant'):
                message = d.get('message')
                if (t is None or not isinstance(message, dict)
                        or not isinstance(message.get('content') or [], (str, list))
                        or isinstance(message.get('id'), (dict, list))):
                    count_unreadable_line(health, raw, lo, hi, t, event_window=event_window)
                    continue
                _check_usage(message, 'usage', health)
                if activity:
                    activity.claude(d, t, contains(t), text_of)
                    if (d['type'] == 'user' and not d.get('isMeta') and not d.get('isSidechain')
                            and not activity.child and not activity.labelling and t < lo
                            and person_text(text_of(message.get('content')))):
                        sender = paseo_resolve(paseo_author(d), claude_person_mark(d))
                        activity.human |= sender == 'person' or sender is None and claude_person_mark(d)
            if activity and (activity.child or activity.labelling):
                if activity.labelling and d.get('type') == 'assistant' and isinstance(d.get('uuid'), str):
                    activity.masked.add(d['uuid'])
                continue
            if event_window and not d.get('isSidechain') and d.get('type') in ('user', 'assistant'):
                event_window.observe(t)
            if setup_counter is not None:
                setup_counter.feed(d, t, contains(t))
            origin = origin or d.get('entrypoint')
            if origin:
                health.origin_ready = True
            if au_log is not None and t and (event_window.before_window(t) if event_window else t < lo) and not d.get('isSidechain'):
                au_log.trace.before_window |= d.get('type') in ('assistant', 'user')
            if not contains(t) or d.get('isSidechain'):
                continue
            if au_log is not None:
                au_log.feed(d, len(ev), t)
            m = d.get('message') or {}
            if d.get('type') == 'assistant':
                u = m.get('usage') or {}
                tok = sum(int(u.get(k) or 0) for k in ('input_tokens', 'output_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens'))
                txt = '\n'.join(b['text'] for b in m.get('content') or []
                                if isinstance(b, dict) and b.get('type') == 'text' and isinstance(b.get('text'), str))
                blocks = m.get('content') or []
                action = bool(txt or any(isinstance(block, dict) and block.get('type') == 'tool_use' for block in blocks))
                key = (m.get('id'), txt, tuple(str(block.get('id')) for block in blocks
                                             if isinstance(block, dict) and block.get('type') == 'tool_use'))
                if activity and isinstance(d.get('uuid'), str):
                    activity.ids[len(ev)] = d['uuid']
                if not action or key[0] and key in seen_responses:
                    if activity:
                        activity.ignored.add(len(ev))
                    if setup_counter is not None:
                        setup_counter.structural_ignored.append(len(ev))
                if key[0]:
                    seen_responses.add(key)
                ev.append((t, 'agent', txt, tok))
            elif d.get('type') == 'user' and not d.get('isMeta'):
                actor = d.get('origin')
                origin_kind = actor.get('kind') if isinstance(actor, dict) else None
                if origin_kind in ('peer', 'agent') and not d.get('holdsPersonsWords'):
                    if activity:
                        activity.ignored.add(len(ev))
                    ev.append((t, 'agent', '', 0))
                    continue
                s = person_text(text_of(m.get('content')))
                actor = d.get('origin')
                if isinstance(actor, dict) and actor.get('kind') in ('peer', 'agent') and not d.get('holdsPersonsWords'):
                    continue
                sender = paseo_resolve(paseo_author(d), claude_person_mark(d))
                if s and activity and (sender == 'person' or sender is None and claude_person_mark(d)):
                    activity.human = True
                if s and sender != 'agent':
                    ev.append((t, 'person', s, 0))
    if activity and activity.worker and origin in INTERACTIVE_CLAUDE:
        activity.worker = False
    if activity and activity.child:
        return origin, 'sub', []
    return origin, origin in INTERACTIVE_CLAUDE or ('sdk' if origin in SDK_CLAUDE else False), ev


def read_codex(f, lo, hi, setup_counter=None, health=None, *, au_log=None, event_window=None):
    health = health or au_log or _ReadHealth()
    get_stamp = event_timestamp if event_window else ts
    contains = event_window.contains if event_window else _window_contains(lo, hi, health)
    rows, origin, sub, automated = [], None, False, False
    native_user_thread = False
    breaks, previous = set(), 0
    activity = getattr(health, 'activity', None)
    with _open_nofollow(f) as fh:
        for raw, record in _records(fh, health, lo, hi, event_window):
            stamp = get_stamp(record.get('timestamp'))
            payload = record.get('payload') or {}
            if (not isinstance(record.get('type'), str) or not isinstance(payload, dict)
                    or record.get('type') == 'session_meta' and (
                        isinstance(payload.get('originator'), (dict, list)) or isinstance(payload.get('id'), (dict, list)))
                    or record.get('type') in ('event_msg', 'response_item') and not isinstance(payload.get('type'), str)
                    or record.get('type') in ('event_msg', 'response_item') and stamp is None
                    or payload.get('type') == 'token_count' and not isinstance(payload.get('info') or {}, dict)
                    or payload.get('type') in ('user_message', 'agent_message') and not isinstance(payload.get('message'), str)):
                count_unreadable_line(health, raw, lo, hi, stamp, event_window=event_window)
                continue
            if payload.get('type') == 'token_count':
                _check_usage(payload.get('info') or {}, 'last_token_usage', health)
            if health.line != previous + 1:
                breaks.add(len(rows))
            previous = health.line
            rows.append(record)
            if setup_counter is not None:
                setup_counter.feed(record, stamp, contains(stamp))
    # Newer rollouts carry the person's text twice (event user_message and response_item role=user); use the events then.
    has_event_user = any(r.get('type') == 'event_msg' and (r.get('payload') or {}).get('type') == 'user_message' for r in rows)
    ev = []
    # Response-item text is the canonical action when the event stream logs
    # the same assistant text a second time.
    response_text = {}
    for row in rows:
        payload = row.get('payload') or {}
        if row.get('type') == 'response_item' and payload.get('role') == 'assistant':
            text = text_of(payload.get('content'))
            stamp = get_stamp(row.get('timestamp'))
            if text and contains(stamp):
                response_text.setdefault(text, []).append(stamp)
    ignored = set()
    import paseo_author as pa
    # Both representations of a person's message belong to the logical turn, so the Paseo join decides before the
    # reader picks event_msg or response_item.
    senders = pa.codex_turns(rows, lambda row: is_codex_user_item(row) or is_codex_user_event(row), breaks=breaks)
    for index, d in enumerate(rows):
        p = d.get('payload') or {}
        if d.get('type') == 'session_meta':
            if activity:
                activity.codex(p)
            if au_log is not None:
                au_log.trace.root_id = p.get('id')
            origin = p.get('originator')
            native_user_thread |= p.get('thread_source') == 'user' and p.get('source') in ('cli', 'vscode')
            # a sub-agent's thread (e.g. the guardian auto-review, fed the parent's history as a user message) is not the person's
            sub = (sub or p.get('thread_source') == 'subagent' or p.get('source') == 'subagent'
                   or p.get('parent_thread_id') or isinstance(p.get('source'), dict) and 'subagent' in p['source'])
            # Automation (harness-reading HR-01/HR-06): exec runs whatever the originator, guardian reviews and spawned
            # threads. Their user turns are known agent turns: never the person's, never unknown.
            automated = automated or bool(sub) or p.get('source') == 'exec' or origin in CODEX_AUTOMATION_ORIGINATORS \
                or p.get('thread_source') in ('guardian_review', 'subagent')
            continue
        if activity and (is_codex_user_event(d) or is_codex_user_item(d)):
            activity.input(p.get('message') or text_of(p.get('content')))
            activity.human |= (not automated and not activity.labelling and get_stamp(d.get('timestamp')) < hi
                               and (senders.get(index) == 'person' or
                                    senders.get(index) is None and p.get('author') == 'human'))
        if activity and activity.labelling:
            event_id = agent_activity.identifier(p.get('call_id')) or agent_activity.identifier(p.get('id'))
            if event_id:
                activity.masked.add(((d.get('type'), p.get('type')), event_id))
            continue
        t = get_stamp(d.get('timestamp'))
        if event_window and d.get('type') in ('event_msg', 'response_item'):
            event_window.observe(t)
        if au_log is not None and t and (event_window.before_window(t) if event_window else t < lo):
            au_log.trace.before_window |= d.get('type') in ('response_item', 'event_msg')
        if not contains(t):
            continue
        if au_log is not None:
            au_log.feed(d, len(ev), t)
        kind = (d.get('type'), p.get('type'))
        if activity and (kind == ('event_msg', 'agent_message') or
                         kind == ('response_item', 'message') and p.get('role') == 'assistant' or
                         kind in (('response_item', 'function_call'), ('response_item', 'custom_tool_call'))):
            event_id = agent_activity.identifier(p.get('call_id')) or agent_activity.identifier(p.get('id'))
            if event_id:
                activity.ids[len(ev)] = (kind, event_id)
        if kind == ('event_msg', 'token_count'):
            info = (p.get('info') or {}).get('last_token_usage') or {}
            ignored.add(len(ev))
            ev.append((t, 'agent', '', int(info.get('total_tokens') or 0)))
        elif kind == ('event_msg', 'agent_message'):
            message = p.get('message') or ''
            if isinstance(message, str) and any(abs((t - stamp).total_seconds()) <= 2
                                                for stamp in response_text.get(message, ())):
                ignored.add(len(ev))
            ev.append((t, 'agent', message, 0))
        elif kind == ('event_msg', 'user_message'):
            s = person_text(p.get('message'))
            if s and not automated and senders.get(index) != 'agent':
                ev.append((t, 'person', s, 0))
        elif kind == ('response_item', 'message') and p.get('role') == 'user':
            s = person_text(text_of(p.get('content')))
            if s and not automated and not has_event_user and senders.get(index) != 'agent':
                ev.append((t, 'person', s, 0))
        elif kind == ('response_item', 'message') and p.get('role') == 'assistant':
            ev.append((t, 'agent', text_of(p.get('content')) or '', 0))
        elif kind in (('response_item', 'function_call'), ('response_item', 'custom_tool_call')):
            ev.append((t, 'agent', '', 0))
    if setup_counter is not None:
        # Paseo-typed Codex turns are confirmed person turns (paseo_author.codex_turns).
        for index, sender in senders.items():
            stamp = get_stamp(rows[index].get('timestamp'))
            if sender == 'person' and contains(stamp) and not automated:
                setup_counter.benchmark_human.add(stamp.timestamp())
        # The overnight lookback was fed while streaming, before the Codex join was known: apply the same attribution
        # to it now, so a joined agent turn is not an unknown author and a typed one is the person's.
        lookback = getattr(setup_counter, 'benchmark_lookback', None)
        since = getattr(setup_counter, 'benchmark_since', None)
        if lookback is not None and since is not None:
            # The Codex overnight lookback is built here, after the per-turn join: one entry per
            # person message the reader itself would keep — the event copy when the rollout has one, else the user
            # response items — then the same attribution: automation and joined agent turns drop out, a typed join or
            # the provider's human mark is the person, anything else is unknown.
            for index, row in enumerate(rows):
                payload = row.get('payload') or {}
                if has_event_user:
                    if not is_codex_user_event(row):
                        continue
                    text, marked = person_text(payload.get('message')), payload.get('author') == 'human'
                elif is_codex_user_item(row):
                    text, marked = person_text(text_of(payload.get('content'))), False
                else:
                    continue
                stamp = get_stamp(row.get('timestamp'))
                if stamp is None or not text or automated or not 0 <= (since - stamp).total_seconds() < 1800:
                    continue
                sender = senders.get(index)
                if sender != 'agent':
                    lookback.add((stamp.timestamp(), 'person' if sender == 'person' or marked else 'unknown'))
    if activity:
        activity.ignored.update(ignored)
        activity.worker &= bool(automated or activity.sdk)
    if setup_counter is not None and ignored:
        setup_counter.structural_ignored = [
            position for position, original in enumerate(sorted(range(len(ev)), key=lambda index: ev[index][0]))
            if original in ignored
        ]
    if activity and activity.sdk and not sub and not automated:
        return origin, 'sdk', ev
    return origin, ('sub' if sub else (origin in INTERACTIVE_CODEX or native_user_thread) and not automated), ev


def log_files(home, provider, errors=None):
    """Discover the supported session files without treating denied access as absence."""
    selected = sources.selected(provider, errors) if sources.CURRENT.get() is not None else None
    if selected == []:
        return []
    if provider == 'kimi':
        import kimi_history
        return kimi_history.log_files(home, errors)
    from setup_profile import delivery_roots
    root = delivery_roots(home)[provider]
    files = []

    def failed(error):
        if errors is not None and not isinstance(error, FileNotFoundError):
            errors.append(error.filename)

    if provider == 'antigravity':
        seen = set()
        brain = selected[0] if selected else root / 'brain'
        if brain.is_symlink():
            return files
        try:
            brain_root = brain.resolve()
            bi = brain.stat()
            seen.add((bi.st_dev, bi.st_ino))
            with os.scandir(brain) as entries:
                convs = [entry for entry in entries if not entry.name.startswith('.')]
            for entry in convs:
                try:
                    if entry.is_symlink() or not entry.is_dir(follow_symlinks=False):
                        continue
                    ci = entry.stat(follow_symlinks=False)
                    ckey = (ci.st_dev, ci.st_ino)
                    if ckey in seen:
                        continue
                    seen.add(ckey)
                    sys_gen = Path(entry.path) / '.system_generated'
                    if sys_gen.is_symlink():
                        continue
                    logs_dir = sys_gen / 'logs'
                    if logs_dir.is_symlink():
                        continue
                    li = logs_dir.lstat()
                    lkey = (li.st_dev, li.st_ino)
                    if lkey in seen:
                        continue
                    seen.add(lkey)
                    transcript = logs_dir / 'transcript.jsonl'
                    if transcript.is_symlink() or not transcript.is_file():
                        continue
                    if not transcript.resolve().is_relative_to(brain_root):
                        continue
                    files.append(str(transcript))
                except OSError as error:
                    failed(error)
        except OSError as error:
            failed(error)
        return files

    if provider == 'gemini':
        seen = set()
        tmp_dir = selected[0] if selected else root / 'tmp'
        if tmp_dir.is_symlink():
            return files
        try:
            tmp_root = tmp_dir.resolve()
            ti = tmp_dir.stat()
            seen.add((ti.st_dev, ti.st_ino))
            with os.scandir(tmp_dir) as entries:
                projects = [entry for entry in entries if not entry.name.startswith('.')]
            for entry in projects:
                try:
                    if entry.is_symlink() or not entry.is_dir(follow_symlinks=False):
                        continue
                    pi = entry.stat(follow_symlinks=False)
                    pkey = (pi.st_dev, pi.st_ino)
                    if pkey in seen:
                        continue
                    seen.add(pkey)
                    chats_dir = Path(entry.path) / 'chats'
                    if chats_dir.is_symlink():
                        continue
                    ci = chats_dir.lstat()
                    ckey = (ci.st_dev, ci.st_ino)
                    if ckey in seen:
                        continue
                    seen.add(ckey)
                    with os.scandir(chats_dir) as chat_entries:
                        for ce in chat_entries:
                            try:
                                if ce.is_symlink() or not ce.is_file(follow_symlinks=False):
                                    continue
                                if not (ce.name.startswith('session-') and (ce.name.endswith('.json') or ce.name.endswith('.jsonl'))):
                                    continue
                                if not Path(ce.path).resolve().is_relative_to(tmp_root):
                                    continue
                                files.append(ce.path)
                            except OSError as error:
                                failed(error)
                except OSError as error:
                    failed(error)
        except OSError as error:
            failed(error)
        return files

    if selected is not None:
        trees = [(path, True) for path in selected]
    else:
        trees = ((root / 'projects', True),) if provider == 'claude' else (
            (root / 'sessions', True), (root / 'archived_sessions', False))
    seen_files = set()

    def walk(folder, recursive, ancestors=()):
        try:
            if folder.is_symlink():
                return
            identity = folder.stat()
            key = (identity.st_dev, identity.st_ino)
            if key in ancestors:
                return
            with os.scandir(folder) as entries:
                visible = [entry for entry in entries if not entry.name.startswith('.')]
            # Match the original recursive glob order. Session order feeds the batches.
            for entry in visible:
                if not entry.name.endswith('.jsonl') or folder.parent.name == 'subagents':
                    continue
                if folder.name == 'subagents' and not agent_activity.child_artifact(entry.name):
                    continue
                try:
                    if not entry.is_file(follow_symlinks=False):
                        continue
                    st = entry.stat(follow_symlinks=False)
                    identity = (st.st_dev, st.st_ino) if st.st_ino else entry.path
                    if identity not in seen_files:
                        seen_files.add(identity)
                        files.append(entry.path)
                except OSError as error:
                    failed(error)
            if recursive:
                for entry in visible:
                    try:
                        if not entry.is_dir(follow_symlinks=False) or (selected is not None and sources.link(entry.path)):
                            continue
                        if entry.name == 'subagents' and provider != 'claude':
                            continue
                        if folder.name == 'subagents' and not agent_activity.child_artifact(entry.name):
                            continue
                        if folder.parent.name == 'subagents' and entry.name != 'subagents':
                            continue
                        walk(Path(entry.path), True, (*ancestors, key))
                    except OSError as error:
                        failed(error)
        except OSError as error:
            failed(error)

    for folder, recursive in trees:
        walk(folder, recursive)
    return files


def _open_nofollow(path):
    """Open path for binary reading, refusing symlinks."""
    if Path(path).is_symlink():
        raise OSError(errno.ELOOP, 'Refusing symlink', str(path))
    flags = os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0)
    fd = os.open(path, flags)
    return os.fdopen(fd, 'rb')


def _is_automated_antigravity(text):
    return '<paseo-message' in text or text.lstrip().startswith('<SYSTEM_MESSAGE>')


def _strip_user_request_wrapper(text):
    """Strip Paseo's <USER_REQUEST>...</USER_REQUEST> outer wrapper when present."""
    if not isinstance(text, str):
        return text
    s = text.strip()
    if s.startswith('<USER_REQUEST>') and s.endswith('</USER_REQUEST>'):
        return s[len('<USER_REQUEST>'):-len('</USER_REQUEST>')].strip()
    return text


def _safe_int(val):
    if isinstance(val, bool) or val is None:
        return 0
    if isinstance(val, float) and not math.isfinite(val):
        return 0
    try:
        return int(val)
    except (ValueError, TypeError, OverflowError):
        return 0


def read_antigravity(f, lo, hi, setup_counter=None, health=None, *, au_log=None, event_window=None):
    health = health or au_log or _ReadHealth()
    get_stamp = event_timestamp if event_window else ts
    contains = event_window.contains if event_window else _window_contains(lo, hi, health)
    ev, origin, is_paseo, sub = [], None, False, False
    with _open_nofollow(f) as fh:
        for raw, record in _records(fh, health, lo, hi, event_window):
            if (not isinstance(record.get('type'), str) or record.get('type') in ('USER_INPUT', 'PLANNER_RESPONSE')
                    and get_stamp(record.get('created_at')) is None):
                count_unreadable_line(health, raw, lo, hi, event_window=event_window)
                continue
            if record.get('tool_calls') is not None and not isinstance(record['tool_calls'], list):
                health.partial = True
                record.pop('tool_calls')
            d = record
            stamp = get_stamp(d.get('created_at'))
            if au_log is not None and contains(stamp):
                au_log.feed(d, len(ev), stamp)
            if setup_counter is not None:
                setup_counter.feed(d, stamp, contains(stamp))
            src = d.get('source')
            if isinstance(src, str) and src and origin is None:
                origin = src
            if d.get('is_subagent') or (isinstance(src, str) and 'subagent' in src.lower()):
                sub = True
            typ = d.get('type')
            if event_window and typ in ('USER_INPUT', 'PLANNER_RESPONSE'):
                event_window.observe(stamp)
            if typ == 'USER_INPUT':
                raw_txt = text_of(d.get('content')) or ''
                if '<paseo-message' in raw_txt or '<USER_REQUEST>' in raw_txt:
                    is_paseo = True
            if not contains(stamp):
                continue
            if typ == 'USER_INPUT':
                raw_txt = text_of(d.get('content')) or ''
                # Automated Paseo wakeups, schedules, agent notifications, and agent-to-agent relays are not human turns.
                if _is_automated_antigravity(raw_txt):
                    continue
                unwrapped = _strip_user_request_wrapper(raw_txt)
                if _is_automated_antigravity(unwrapped):
                    continue
                s = person_text(unwrapped)
                if s:
                    ev.append((stamp, 'person', s, 0))
            elif typ == 'PLANNER_RESPONSE':
                tok = sum(_safe_int(d.get(k)) for k in ('input_tokens', 'output_tokens', 'cache_read_tokens'))
                txt = text_of(d.get('content')) or ''
                if txt or tok or d.get('tool_calls'):
                    ev.append((stamp, 'agent', txt, tok))
    interactive = 'sub' if sub else ('sdk' if (is_paseo or origin in SDK_CLAUDE) else True)
    return origin, interactive, ev


def read_gemini(f, lo, hi, setup_counter=None, health=None, *, au_log=None, event_window=None):
    health = health or au_log or _ReadHealth()
    get_stamp = event_timestamp if event_window else ts
    contains = event_window.contains if event_window else _window_contains(lo, hi, health)
    ev = []
    with _open_nofollow(f) as fh:
        raw_bytes = fh.read()

    def _feed_msg(m):
        if not isinstance(m, dict):
            return
        stamp = get_stamp(m.get('timestamp'))
        if setup_counter is not None:
            setup_counter.feed(m, stamp, contains(stamp))
        if event_window and m.get('type') in ('user', 'gemini'):
            event_window.observe(stamp)
        if not contains(stamp):
            return
        if au_log is not None:
            au_log.feed(m, len(ev), stamp)
        mtype = m.get('type')
        if mtype == 'user':
            s = person_text(text_of(m.get('content')))
            if s:
                ev.append((stamp, 'person', s, 0))
        elif mtype == 'gemini':
            toks = m.get('tokens')
            if isinstance(toks, dict):
                tot = toks.get('total')
                if tot is not None and not isinstance(tot, bool):
                    tok = _safe_int(tot)
                else:
                    tok = sum(_safe_int(toks.get(k)) for k in ('input', 'output', 'cached', 'thoughts'))
            else:
                tok = 0
            txt = text_of(m.get('content')) or ''
            if txt or tok or m.get('toolCalls'):
                ev.append((stamp, 'agent', txt, tok))

    msgs = []
    id_index = {}

    def _push_msg(m):
        if (not isinstance(m, dict) or m.get('type') in ('user', 'gemini') and get_stamp(m.get('timestamp')) is None):
            health.partial = True
            return
        if m.get('toolCalls') is not None and not isinstance(m['toolCalls'], list):
            health.partial = True
            m.pop('toolCalls')
        rewind = m.get('$rewindTo')
        if isinstance(rewind, str) and rewind:
            if rewind in id_index:
                cut = id_index[rewind]
                del msgs[cut:]
                id_index.clear()
                for idx, item in enumerate(msgs):
                    item_id = item.get('id')
                    if isinstance(item_id, str) and item_id:
                        id_index[item_id] = idx
            return
        mid = m.get('id')
        if isinstance(mid, str) and mid:
            if mid in id_index:
                msgs[id_index[mid]] = m
            else:
                id_index[mid] = len(msgs)
                msgs.append(m)
        else:
            msgs.append(m)

    if str(f).endswith('.jsonl'):
        for _, rec in _records(raw_bytes.splitlines(keepends=True), health, lo, hi, event_window):
            if isinstance(rec.get('messages'), list):
                for m in rec['messages']:
                    _push_msg(m)
            else:
                _push_msg(rec)
        for m in msgs:
            _feed_msg(m)
        return 'gemini-cli', True, ev

    try:
        data = json.loads(raw_bytes.decode('utf-8'))
    except (ValueError, RecursionError):
        data = None
    if not isinstance(data, dict) or not isinstance(data.get('messages'), list):
        health.partial = True
        return None, False, []
    if setup_counter is not None:
        setup_counter.root_id = data.get('sessionId')
    messages = data.get('messages')
    for m in messages:
        _push_msg(m)
    for m in msgs:
        _feed_msg(m)
    return 'gemini-cli', True, ev


# Paseo-launched session ids (paseo_timeline.index) for one read: a native session with one of them ran under Paseo.
PASEO_SESSIONS = frozenset()


def _norm_usage(u):
    """kimi_history usage tuple → the counter's usage keys (Claude names, as setup_profile._token_components reads)."""
    if u is None:
        return None
    return {'input_tokens': u[0], 'output_tokens': u[1], 'cache_read_input_tokens': u[2], 'cache_creation_input_tokens': u[3]}


def read_kimi(f, lo, hi, setup_counter=None, health=None, *, au_log=None, event_window=None):
    """Kimi Code CLI history (kimi_history): one session's main-agent wire, native or started by Paseo over ACP."""
    import kimi_history as kh
    import paseo_author as pa
    health = health or au_log or _ReadHealth()
    contains = event_window.contains if event_window else _window_contains(lo, hi, health)
    with _open_nofollow(f) as fh:
        lines = [row for _, row in _records(fh, health, lo, hi, event_window)]
    recs = kh.records(lines)
    fmt = recs.pop()
    if fmt['lines'] and not fmt['known']:
        raise kh.UnsupportedKimiHistory(f, 'no record this version can read')
    if fmt['unknown']:
        health.partial = True          # read what is known, and say the history is partial (_read_sessions)
    sid = kh.session_id(f)
    if setup_counter is not None:
        setup_counter.root_id = sid
    under_paseo = sid in PASEO_SESSIONS
    automated = sid in pa.AUTOMATED
    ev, paseo_seen = [], under_paseo
    for r in recs:
        stamp = r['time']
        kind = r['kind']
        if event_window and kind in ('input', 'reply'):
            event_window.observe(stamp)
        if kind == 'input':
            text = r['text'] or ''
            if '<paseo-message' in text or '<USER_REQUEST>' in text or '<paseo-system' in text:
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
    return 'kimi-code', ('sdk' if paseo_seen else True), ev


def read_paseo_timeline(home, agent_id, lo, hi, setup_counter=None, *, event_window=None, automated=None):
    """A Paseo agent with no native history this package can read: the structure-only timeline (paseo_timeline).
    Person turns are the ones typed in the Paseo app; tokens are unknown (0 here, and the session says so)."""
    import paseo_timeline as pt
    import paseo_author as pa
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


def paseo_stores(home, errors=None):
    if sources.CURRENT.get() is None:
        return [home]
    import paseo_author as pa
    return [pa.Profile(path) for path in sources.selected('paseo', errors)]


def read_sessions(home, lo, hi, include_headless=False, include_sdk=False,
                  providers=('claude', 'codex', 'antigravity', 'gemini', 'kimi'), stats=None, keep_text=True, setup_counters=False, *,
                  measurement=None, skip_empty=None, progress=None):
    """Return ordered events (time, role, text, tokens) with a provider tag on each session.
    Optional stats count eligible SDK sessions even if excluded. Without keep_text, events only keep whether they had text.
    Set setup_counters to collect the setup evidence without retaining message text.
    """
    import paseo_author as pa
    import paseo_timeline as pt
    global PASEO_SESSIONS
    previous = pa.CURRENT, pa.AUTOMATED, PASEO_SESSIONS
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
        pa.CURRENT, pa.AUTOMATED, PASEO_SESSIONS = authors, frozenset(automated), pt.session_ids(agents)
        activity = agent_activity.Activity(agents) if stats is not None else None
        if stats is not None:
            if authors is not None:
                stats['paseo_authors'] = True
            if errors:
                stats.setdefault('history_errors', set()).update(providers)
                stats['unreadable_until'] = 'unknown'
        native = set()
        out = _read_sessions(home, lo, hi, include_headless, include_sdk, providers, stats, keep_text, setup_counters,
                             measurement=measurement, native=native, activity=activity,
                             skip_empty=skip_empty, progress=progress)
        for store, local_agents in stores:
            out += _read_timelines(store, lo, hi, include_headless, include_sdk, providers, stats, keep_text,
                                   setup_counters, local_agents, native, measurement=measurement, activity=activity)
        if activity:
            scope = stats.get('activity_scope')
            losses = stats.get('history_errors', set())
            activity.partial |= bool(losses & scope.allowed if scope else losses)
            stats['agent_activity'] = activity.summary()
        return out
    finally:
        pa.CURRENT, pa.AUTOMATED, PASEO_SESSIONS = previous


def _read_sessions(home, lo, hi, include_headless, include_sdk, providers, stats, keep_text, setup_counters, *, measurement,
                   native=None, activity=None, skip_empty=None, progress=None):
    """native (optional set): gets the ids of every native stream that parsed or lay wholly before the window (so it was
    authoritative and needs no reading); a Paseo agent with one of these ids is never read from its timeline."""
    out = []
    seen, ambiguous = {}, set()
    scope = (stats or {}).get('activity_scope')
    graph = activity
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
        reader = (read_claude if prov == 'claude' else read_codex if prov == 'codex'
                  else read_antigravity if prov == 'antigravity' else read_kimi if prov == 'kimi' else read_gemini)
        kimi_seen = set()
        if scope and prov in scope.readers and not errors and not files:
            scope.readable = True  # a confirmed empty tree
        if errors and stats is not None:          # folders that could not be listed (counted; their files are unknown)
            stats['unreadable_folders'] = stats.get('unreadable_folders', 0) + len(errors)
            _harness(stats, prov, 'unreadable', len(errors))
            stats['unreadable_until'] = 'unknown'   # files in a folder we cannot list: any day may hold their activity
        for f in files:
            if progress is not None and files_scanned:
                progress(files_scanned, files_total, sessions_found, False)
            files_scanned += 1
            if prov == 'kimi':
                import kimi_history
                sid = kimi_history.session_id(f)
                if sid in kimi_seen:
                    continue            # the same session in the legacy store after Kimi Code (an import): read once
            st = None
            try:
                if skip_empty and measurement is None:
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
                            if native is not None:
                                native.update(_native_ids_of(f, prov))
                            continue
                if mtime_cutoff is not None:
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
                au_log = au_signs.LogEvidence(prov) if keep_text else None
                _, interactive, ev = reader(f, lo, hi, counter, health, au_log=au_log, **options)
                if au_log is not None:
                    au_log.dropped_lines = health.dropped_lines
            except (OSError, ValueError, TypeError, OverflowError, RecursionError) as error:
                # Last resort for malformed nested values in a provider decoder. One file cannot abort its siblings.
                if not isinstance(error, IsADirectoryError):
                    errors.append(f)
                    _warn(stats, 'unreadable_files')
                    _harness(stats, prov, 'unreadable')
                    _unread_until(stats, f)
                continue
            if (record_empty is not None and index_lo is not None and not ev and not health.boundary_hit
                    and not health.partial and not health.dropped_lines
                    and not health.truncated_tail_lines and (health.parsed or prov not in ('claude', 'codex'))
                    and not (file.sidechains or file.workers or file.worker or file.parent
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
            if activity and not health.parsed and prov in ('claude', 'codex'):
                activity.partial = True
            if activity:
                if counter and not file.session:
                    file.session = agent_activity.identifier(counter.root_id)
                # A role=user row alone is not proof of a person. Keep legacy eligibility separate.
                chat = file.human
                if scope:
                    scope.readable |= bool(health.parsed and (ev or file.sidechains or not health.dropped_lines))
                    scope.partial |= bool(health.truncated_tail_lines)
                    scope.job_gap |= bool(ev and interactive == 'sdk' and not (include_sdk and persons >= 2))
                    if prov == 'codex' and ev and not interactive and not file.automated and not file.worker:
                        # An observed root of unknown launch type has no eligible task labels.
                        scope.job_gap = True
                activity.partial |= bool(health.partial or health.dropped_lines or file.partial)
                if ev or file.sidechains or file.workers or file.worker or file.human or file.parent or file.masked or file.masked_children:
                    activity.native(file, interactive, ev, chat)
            if interactive == 'sub':
                if not file.child and native is not None and (ev or file.worker):
                    native.update(_native_ids_of(f, prov))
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
            if native is not None and (health.parsed or ev or prov not in ('claude', 'codex')):
                native.update(_native_ids_of(f, prov))
                if counter is not None and isinstance(counter.root_id, str) and counter.root_id:
                    native.add((prov, counter.root_id))
                if file.session:
                    native.add((prov, file.session))
            if file.worker:
                continue
            is_sdk = interactive == 'sdk'
            if is_sdk:
                eligible_sdk = bool(ev) if measurement else persons >= 2
                if eligible_sdk and stats is not None:
                    stats['sdk_sessions'] = stats.get('sdk_sessions', 0) + 1
                interactive = include_sdk and eligible_sdk
            if stats is not None and counter and (interactive or include_headless):
                stats.setdefault('benchmark_lookback', set()).update(counter.benchmark_lookback)
            if ev and (interactive or include_headless) and (measurement or persons):
                replace_copy = None
                if file.session:
                    # Prefer a full native transcript over its archived prefix, independent of discovery order.
                    previous = seen.get((prov, file.session))
                    if previous:
                        position, prior = previous
                        common = min(len(prior), len(ev))
                        if prior[:common] == ev[:common]:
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
                    seen[prov, file.session] = (len(out) if replace_copy is None else replace_copy, ev)
                if event_window and event_window.incomplete and stats is not None:
                    stats['incomplete_coverage'] = True
                    _warn(stats, 'boundary_sessions')
                if counter is not None and prov != 'codex':
                    order = sorted(range(len(ev)), key=lambda index: ev[index][0])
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
                if counter is not None:
                    session['setup_counter'] = counter.finish()
                if au_log is not None:
                    session['au_log'] = au_log.finish(ev)
                    if isinstance(counter.root_id, str) and counter.root_id:
                        session['root_id'] = counter.root_id     # in memory only: one-to-one session matching
                if (prov, file.session) in ambiguous or (activity and (prov, file.session) in activity.parents):
                    session['unlinked_job_root'] = True
                if replace_copy is None:
                    out.append(session)
                    sessions_found += 1
                    if progress is not None:
                        progress(files_scanned, files_total, sessions_found, False)
                else:
                    out[replace_copy] = session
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
    p = Path(f)
    ids = {p.stem, p.parent.name, *re.findall(r'[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}', p.name)}
    if prov == 'kimi':
        import kimi_history as kh
        ids.add(kh.session_id(f))
    return {(prov, ident) for ident in ids}


def _read_timelines(home, lo, hi, include_headless, include_sdk, providers, stats, keep_text, setup_counters, agents,
                    native=frozenset(), *, measurement, activity=None):
    """Paseo agents whose native history was not read here: missing, unparseable, or of a provider without a reader.
    Any requested family (Claude, Codex, Antigravity, Gemini, Kimi) falls back to its Paseo timeline when no native stream
    with its session id parsed (`native`, from _read_sessions); «other» is read only when every provider is requested.
    Agents sharing one native session id are one session (read once). Structure only."""
    from setup_profile import SessionCounter
    wanted = [(aid, a) for aid, a in sorted(agents.items())
              if not a['internal'] and ((a['family'] != 'other' and a['family'] in providers)
                                        or (a['family'] == 'other' and set(providers) >= {'claude', 'codex', 'kimi'}))]
    scope = (stats or {}).get('activity_scope')
    if activity and (wanted or scope):
        contains = measurement.contains if measurement else lambda t: lo <= t < hi
        compatible = [(aid, a) for aid, a in wanted if not scope or a['family'] in scope.allowed]
        activity.children(home, compatible, contains, scope)
    if not wanted:
        return []
    out, errors, streams = [], set(), set()
    for aid, a in wanted:
        stream = (a['family'], a['session_id'])
        if a['session_id'] and stream in native:
            continue                                        # the native stream parsed: it is the authoritative one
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
            minutes = {int(t.timestamp() // 60) for t, role, _, _ in ev if role == 'agent'}
            activity.register(activity.root(aid), minutes, 'sdk', bool(persons), fallback=True)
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
        for t, role, _, tok in ev:
            tokens += tok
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
    return [dict(s, events=[e for ei, e in enumerate(s['events'][start:], start) if (si, ei) not in drop])
            for si, (s, start) in enumerate(zip(sessions, starts if starts is not None else [0] * len(sessions)))]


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
    if 'nudge' in o and not isinstance(o['nudge'], bool):
        return False
    import au_trace
    if any(k in o and (not isinstance(o[k], str) or o[k] not in allowed)
           for k, allowed in (('au_answer', au_trace.ANSWERS), ('au_outcome', au_trace.OUTCOMES))):
        return False
    return (o['proof'] == 'n/a') == (not o['claims_done']) and (not o.get('style_only') or o['kind'] == 'sent_back')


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
        cmd = ['codex', 'exec', *iso, '--ephemeral', '-c', 'mcp_servers={}', '-s', 'read-only', '--skip-git-repo-check',
               '-C', str(workdir), '-o', str(outf)] + (['-m', model] if model else []) + ['-']
        r = subprocess.run(cmd, input=prompt, capture_output=True, text=True, timeout=900, cwd=workdir)
        if r.returncode != 0:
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


FLOW_COMMANDS = ('prepare', 'collect', 'health-check', 'status', 'report', 'open', 'choose', 'share-check', 'link', 'upload', 'run-report', 'next', 'answer', 'reset', 'share-ratings', 'share-v3', 'observed-share')   # the agent flow (flow.py)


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
