"""Local, deterministic readings for the five 8Hats Lab signs."""
from collections import defaultdict
from bisect import bisect_left
import hmac
import re
import secrets
import unicodedata

import au_trace

# The established phrases are also persisted self-rating lookup keys.
# Keep them stable when changing display copy.
SIGNS = (
    'Gets it from half a sentence',
    "Doesn't ask about trifles",
    'Brings finished work, not a draft',
    'Works ahead without reminders',
    'Talks it through without you',
)

SIGN_NAMES = (
    'Gets the gist',
    'Skips trifles',
    'Finishes the job',
    'Works ahead',
    'Self-coordinates',
)

# Report labels are independent of the persisted coordination reading and rating.
REPORT_SIGN_NAMES = (*SIGN_NAMES[:-1], 'Total performance')
REPORT_SIGN_DESCRIPTIONS = (*SIGNS[:-1], 'Tasks started per month')

REPEAT_MIN_WORDS = 8
SHORT_BRIEF_LIMIT = 15
WORDS = re.compile(r"[^\W_]+(?:['’][^\W_]+)*")
PARAGRAPHS = re.compile(r'\n[^\S\n]*\n')
ASSENTS = frozenset({'yes', 'ok', 'okay', 'go', 'sure', 'yep', 'да', 'ок', 'окей', 'ага'})
NUDGES = frozenset({'ну что', 'статус', 'ты закончил', 'ты закончила', 'есть новости', 'продолжай',
                    'any update', 'any updates', 'status', 'are you done', 'did you finish', 'continue'})

REPEAT = 'repeated text — not proof that you had to explain again; a template pasted into two works also counts'
SHORT = 'short new tasks explicitly accepted without a send-back before the next task; silence is not acceptance'
ASSENT = 'a proxy: counts turns, not single questions, and does not tell whether the question was trivial'
REWORK = 'a lower bound: tasks you moved on from without a reaction count as not sent back'
PROOF = 'checks whether proof is shown, not whether the work is finished'
TOOK_OVER = 'person turns marked as taking over the work, not tasks or a rate'
PENDING_BACKGROUND_SECONDS = 3600
IDLE_SECONDS = 1800

NUDGE = 'an estimate; “continue” can be the next planned instruction'
STRETCH = ('A work stretch is the time from your message to the assistant’s last recorded action before you wrote again '
           'or before a gap of more than 30 minutes. It can include waiting. There is no typical level to compare with yet.')
HANDOFF = "partly measured: hand-offs inside your own sessions only; talks with other people's AI agents are not in your history"

LABELS = dict(repeated_passages=REPEAT, sessions_touched=REPEAT, short_briefs_accepted=SHORT,
              question_assents=ASSENT, sent_back=REWORK, done_without_proof=PROOF, took_over=TOOK_OVER,
              nudges=NUDGE, work_stretch=STRETCH, handoffs=HANDOFF)

CLAUDE_HANDOFFS = {'Task', 'Agent', 'SendMessage'}
CODEX_HANDOFFS = {'spawn_agent', 'send_input', 'send_message', 'collab_spawn_agent', 'collab_send_input',
                 'mcp__collaboration__spawn_agent', 'mcp__collaboration__send_input',
                 'mcp__collaboration__send_message', 'mcp__collaboration__followup_task'}


class LogEvidence:
    """Collect only typed tool names and their positions, from the same reader pass and window."""
    def __init__(self, provider):
        self.provider = provider
        self.covered = False
        self.calls = []
        self.seen_ids = set()
        self.trace = au_trace.Trace(provider)
        self.rows = []
        self.dropped_lines = 0

    def feed(self, row, event, stamp=None):
        kind = row.get('type')
        if isinstance(kind, str) and kind.startswith('norm.'):        # Kimi (kimi_history), already one stream
            relevant = kind in ('norm.input', 'norm.reply', 'norm.result')
        elif self.provider == 'claude':
            relevant = kind in ('assistant', 'user')
        elif self.provider == 'antigravity':
            relevant = kind in ('USER_INPUT', 'PLANNER_RESPONSE', 'TOOL_RESULT')
        elif self.provider == 'gemini':
            relevant = kind in ('user', 'gemini')
        else:
            typ = (row.get('payload') or {}).get('type')
            relevant = (kind == 'response_item' and typ in ('message', 'agent_message', 'function_call',
                        'custom_tool_call', 'function_call_output', 'custom_tool_call_output')
                        or kind == 'event_msg' and typ in ('user_message', 'agent_message', 'item_completed', 'task_started'))
        if relevant and stamp is not None:
            self.rows.append((stamp, event, row))
        if row.get('type') == 'norm.reply':
            tools = (c for c in (row.get('calls') or ()) if isinstance(c, dict))
            names = ()
        elif self.provider == 'claude' and row.get('type') == 'assistant':
            blocks = (row.get('message') or {}).get('content') or []
            tools = (b for b in blocks if isinstance(b, dict) and b.get('type') == 'tool_use')
            names = CLAUDE_HANDOFFS
        elif self.provider == 'antigravity' and row.get('type') == 'PLANNER_RESPONSE':
            tools = (tc for tc in (row.get('tool_calls') or ()) if isinstance(tc, dict))
            names = ()
        elif self.provider == 'gemini' and row.get('type') == 'gemini':
            tools = (tc for tc in (row.get('toolCalls') or ()) if isinstance(tc, dict))
            names = ()
        elif self.provider == 'codex' and row.get('type') == 'response_item':
            p = row.get('payload') or {}
            tools = (p,) if p.get('type') in ('function_call', 'custom_tool_call') else ()
            names = CODEX_HANDOFFS
        else:
            return
        for call in tools:
            name = call.get('name')
            if not isinstance(name, str) or not name:
                continue
            self.covered = True
            if name in names:
                call_id = call.get('id' if self.provider == 'claude' else 'call_id')
                if isinstance(call_id, str) and call_id:
                    if call_id in self.seen_ids:
                        continue
                    self.seen_ids.add(call_id)
                self.calls.append(event)

    def finish(self, events):
        # Non-message rows share the insertion slot of the next message. Use
        # timestamp plus original slot to preserve equal-time file ordering.
        keys = sorted((e[0], i) for i, e in enumerate(events))
        def position(stamp, slot):
            return bisect_left(keys, (stamp, slot))
        disorder, stamps = [], {}
        previous = None
        for stamp, slot, _ in self.rows:
            if previous and previous[0] > stamp:
                disorder.append(sorted((position(*previous), position(stamp, slot))))
            previous = (stamp, slot)
        for stamp, slot, row in sorted(self.rows, key=lambda r: (r[0], r[1])):
            pos = position(stamp, slot)
            self.trace.feed(row, pos, stamp)
            # Owner messages (including Codex's duplicate user rows) are
            # boundaries, not assistant activity. Tool receipts and peer replies are.
            if str(row.get('type')).startswith('norm.'):
                owner = row.get('type') == 'norm.input'
            elif self.provider == 'claude':
                owner = (row['type'] == 'user' and _claude_owner_row(row))
            elif self.provider == 'antigravity':
                owner = (row.get('type') == 'USER_INPUT')
            elif self.provider == 'gemini':
                owner = (row.get('type') == 'user')
            else:
                payload = row.get('payload') or {}
                owner = payload.get('type') == 'user_message' or payload.get('role') == 'user'
            if not owner:
                stamps.setdefault(pos, set()).add(stamp.timestamp())
        positions = {before: after for after, (_, before) in enumerate(keys)}
        trace = self.trace.finish(True)
        trace['dropped_lines'] = self.dropped_lines
        trace['disorder'] = disorder
        return {'covered': self.covered, 'handoffs': sorted(set(
                    [positions[i] for i in self.calls] + [a[0] for a in trace['work']])),
                'trace': trace, 'review': self.trace.review.signals, 'activity': sorted((pos, at) for pos, values in stamps.items() for at in values)}


def count_unreadable_line(evidence, raw, lo, hi, timestamp=None, *, malformed_json=False, event_window=None):
    if evidence is None or not raw.strip() or (malformed_json and not raw.endswith(b'\n')):
        return
    if timestamp is None:
        # A damaged record can still have an intact timestamp field.
        match = re.search(rb'"timestamp"\s*:\s*"([^"\\]+)"', raw)
        if match:
            from diagnose import event_timestamp, ts
            parse = event_timestamp if event_window else ts
            timestamp = parse(match[1].decode('ascii', errors='replace'))
    if event_window:
        event_window.observe(timestamp)
        in_window = event_window.contains(timestamp)
    else:
        in_window = timestamp is None or lo <= timestamp < hi
    if in_window:
        evidence.dropped_lines += 1


def _claude_owner_row(row):
    origin = row.get('origin')
    if isinstance(origin, dict) and origin.get('kind') in ('peer', 'agent') and not row.get('holdsPersonsWords'):
        return False
    content = (row.get('message') or {}).get('content')
    if isinstance(content, str):
        return True
    kinds = {b.get('type') for b in content or () if isinstance(b, dict)}
    return 'text' in kinds and 'tool_result' not in kinds


def _normalize(text):
    return unicodedata.normalize('NFKC', text).casefold()


def _short_phrase(text):
    return ' '.join(_normalize(text).split()).rstrip('.!?').rstrip()


def _words(text):
    return WORDS.findall(_normalize(text).replace('’', "'"))


RELAY_PREFIX = re.compile(r'^\s*<[a-z-]+-message\b')     # raw_skeleton.RELAY: not a person turn of the task count


def prepare(sessions, items, *, starts=None):
    """Reduce full text before excerpt truncation. The work state holds no message text or tool arguments."""
    import au_audit

    audit = au_audit.stage(sessions, items, starts=starts)
    # Only this step needs the key. The report compares the staged tags for equality, not against text.
    passage_key = secrets.token_bytes(32)
    result = []
    by_session_end = {i['session']: i['id'] for i in items if 'event' not in i}
    by_event = {(i['session'], i['event']): i['id'] for i in items if 'event' in i}
    for si, session in enumerate(sessions):
        turns, questions = [], []
        last = ''
        last_event = None
        pauses = []
        has_reply = False
        events = session['events']
        start = starts[si] if starts is not None else 0
        # Prefix turns are explicitly recorded as outside the label window, never missing labels.
        excluded = [(ts, text) for ts, role, text, _ in events[:start] if role == 'person']
        excluded_task_starts = int(bool(excluded)) + sum(
            bool(au_audit.NEW_TOPIC.search(text)) or (ts - previous).total_seconds() >= 1800
            for (previous, _), (ts, text) in zip(excluded, excluded[1:])
        )
        # stratified-day-v1: eligible turns after the first labelled one that the sampler left out, with the new-topic flag;
        # au_run estimates their task starts like the prefix, as raw_skeleton does (none when every item is labelled).
        gap_turns = []
        if starts is not None:
            from diagnose import is_automated_turn
            from raw_skeleton import RELAY

            gap_turns = [[ei, bool(au_audit.NEW_TOPIC.search(text))]
                         for ei, (_, role, text, _) in enumerate(events[start:], start)
                         if role == 'person' and (si, ei) not in by_event and not is_automated_turn(text)
                         and not RELAY.match(text)]
        last_excluded = next((ei for ei in range(start - 1, -1, -1) if events[ei][1] == 'person'
                              and not RELAY_PREFIX.match(events[ei][2])), None)
        for ei, (_, role, text, _) in enumerate(events[start:], start):
            if role == 'agent':
                if text.strip():
                    last = text.rstrip()
                    last_event = ei
                    has_reply = True
                continue
            uid = by_event.get((si, ei))
            if uid is None:
                last = ''
                last_event = None
                continue
            phrase = _short_phrase(text)
            if last.endswith(('?', '？')):
                questions.append([uid, phrase in ASSENTS])
            pauses.append(_pause(ei, uid, last_event, last, phrase))
            last = ''
            last_event = None
            passages = set()
            for paragraph in PARAGRAPHS.split(text.replace('\r\n', '\n')):
                words = _words(paragraph)
                if len(words) >= REPEAT_MIN_WORDS:
                    passages.add(hmac.digest(passage_key, ' '.join(words).encode('utf-8'), 'sha256').hex())
            turns.append([ei, uid, len(_words(text)) < SHORT_BRIEF_LIMIT, phrase in NUDGES, sorted(passages)])
        if last.endswith(('?', '？')):
            questions.append([None, False])
        pauses.append(_pause(len(session['events']), by_session_end.get(si), last_event, last, None))
        trace = session.get('au_log', {})
        result.append({'turns': turns, 'questions': questions, 'has_reply': has_reply,
                       'has_tool_trace': trace.get('covered', False), 'handoffs': trace.get('handoffs', []),
                       'trace': trace.get('trace'), 'pauses': pauses,
                       'short_turns': [i for i, (_, role, text, _) in enumerate(events[start:], start)
                                       if role == 'person' and len(_words(text)) <= 6],
                       'task_audit': audit[si],
                       'label_start': start,
                       'excluded_task_starts': excluded_task_starts,
                       **({'gap_turns': gap_turns, 'prefix_last': last_excluded} if starts is not None else {}),
                       'times': [t.timestamp() for t, *_ in session['events']], 'activity': trace.get('activity', [])})
    return result


def _reading(name, numerator=None, denominator=None, *, reason=None, status='measured', **extra):
    return dict(numerator=None if reason else numerator, denominator=denominator, label=LABELS[name],
                status='not measured' if reason else status, reason=reason, **extra)


def _ratio(name, n, d, reason, status='measured', **extra):
    return _reading(name, n, d, reason=None if d else reason, status=status, **extra)


def existing(measures):
    """Project the base M2/M4 counts, without recomputing or modifying them."""
    def count(name, src, empty):
        n, d = src.get('numerator'), src.get('denominator')
        if d and n is not None and src.get('status') != 'incomplete: some labels missing':
            return _reading(name, n, d)
        return _reading(name, denominator=d, reason='labels_unavailable' if d else empty)

    m2 = measures.get('M2_fix_output') or {}
    m4 = measures.get('M4_done_without_proof') or {}
    return {'sent_back': count('sent_back', m2.get('all_tasks') or {}, 'no_detected_tasks'),
            'done_without_proof': count('done_without_proof', m4, 'no_done_claims')}


def _tasks(own, labels):
    """As in the base method, an own session's first turn opens a task, as does each new_task."""
    tasks = []
    for turn in own:
        kind = labels[turn[1]]['kind']
        if not tasks or kind == 'new_task':
            tasks.append([])
        tasks[-1].append((turn, kind))
    return tasks


def readings(evidence, labels, measures):
    results = existing(measures)
    if not evidence:
        reason = 'no_person_messages' if evidence == [] else 'no_au_evidence'
        for name in LABELS:
            if name not in results:
                results[name] = _reading(name, reason=reason)
        return results
    if any(uid not in labels for session in evidence for _, uid, *_ in session['turns']):
        for name in LABELS:
            if name not in results:
                results[name] = _reading(name, reason='labels_unavailable')
        return results

    sessions_by_passage = defaultdict(set)
    n_own = n_briefs = n_accepts = n_tasks = n_nudges = 0
    n_questions = n_assents = n_covered_tasks = n_handoffs = n_takeovers = 0
    has_reply = False
    for si, session in enumerate(evidence):
        own = [turn for turn in session['turns'] if labels[turn[1]]['author'] == 'person']
        if not own:
            continue
        n_own += len(own)
        own_ids = {turn[1] for turn in own}
        has_reply |= session['has_reply']
        n_questions += len(session['questions'])
        n_assents += sum(assent and uid in own_ids for uid, assent in session['questions'])
        for _, uid, _, nudge, passages in own:
            for passage in passages:
                sessions_by_passage[passage].add(si)
            n_nudges += nudge
            n_takeovers += labels[uid]['kind'] == 'took_over'
        tasks = _tasks(own, labels)
        n_tasks += len(tasks)
        for task in tasks:
            turn, kind = task[0]
            if kind == 'new_task' and turn[2]:
                n_briefs += 1
                later = {kind for _, kind in task[1:]}
                n_accepts += 'accept' in later and 'sent_back' not in later
        if session['has_tool_trace']:
            n_covered_tasks += len(tasks)
            n_handoffs += sum(index > own[0][0] for index in session['handoffs'])
    if not n_own:
        results.update({name: _reading(name, reason='no_person_messages') for name in LABELS if name not in results})
        return results
    repeated = [sessions for sessions in sessions_by_passage.values() if len(sessions) >= 2]
    n_eligible_sessions = len({i for sessions in sessions_by_passage.values() for i in sessions})
    n_touched = len({i for sessions in repeated for i in sessions})
    stretch = measures.get('A_works_on_own') or {}
    results.update(
        repeated_passages=_ratio('repeated_passages', len(repeated), len(sessions_by_passage),
                                 'no_eligible_passages'),
        sessions_touched=_ratio('sessions_touched', n_touched, n_eligible_sessions,
                                'no_eligible_passages'),
        short_briefs_accepted=_ratio('short_briefs_accepted', n_accepts, n_briefs,
                                     'no_short_briefs'),
        question_assents=_ratio('question_assents', n_assents, n_questions,
                                'no_question_turns' if has_reply else 'not_in_logs', 'estimated'),
        took_over=_ratio('took_over', n_takeovers, n_own, 'no_person_messages'),
        nudges=_ratio('nudges', n_nudges, n_tasks, 'no_detected_tasks', 'estimated'),
        work_stretch=_reading('work_stretch', stretch.get('count'), n_own,
                              reason=None if n_own and stretch.get('count') else 'no_work_stretches',
                              median_minutes=stretch.get('median_minutes')),
        handoffs=_ratio('handoffs', n_handoffs, n_covered_tasks, 'not_in_logs', 'partly measured', tasks_in_window=n_tasks),
    )
    return results


def _pause(end, uid, last_event, last, phrase):
    return [end, uid, last_event, last.endswith(('?', '？')), bool(au_trace.PERMISSION.search(last)),
            bool(au_trace.OPTIONAL.search(last)), None if phrase is None else phrase in ASSENTS]


def _tasks_for_trace(session, labels):
    """Yield observed root task starts and intervals without moving the next owner's turn into the prior task."""
    own = [turn for turn in session['turns'] if labels[turn[1]]['author'] == 'person']
    tasks = _tasks(own, labels)
    pauses = session.get('pauses')
    if not pauses:
        for _ in tasks:
            yield 0, 0, False
        return
    trace = session.get('trace') or {}
    for i, task in enumerate(tasks):
        first, kind = task[0]
        end = tasks[i + 1][0][0][0] if i + 1 < len(tasks) else pauses[-1][0]
        boundary = i == 0 and (trace.get('boundary') or session.get('excluded_task_starts')) and kind != 'new_task'
        yield first[0], end, boundary


def _task_pauses(session, labels, start, end):
    """Join the last assistant text and ask-user calls to a single owner-facing pause."""
    trace = session.get('trace') or {}
    asks = trace.get('ask', [])
    previous = start
    for stop, uid, pos, question, permission, optional, assent in session['pauses']:
        if stop <= start:
            continue
        if stop > end:
            break
        lab = labels.get(uid) or {}
        outcome = lab.get('au_outcome')
        if outcome not in au_trace.OUTCOMES:
            outcome = 'unknown'
        answer = lab.get('au_answer')
        author = lab.get('author') if assent is not None else None
        tools = [(p, r) for p, r in asks if previous < p <= stop]
        # Count each returned question-window call without reading its answer.
        pending = []
        closed_at = None
        for call, returned in tools:
            if returned is not None and call <= returned < stop:
                yield returned, None, call, None, 'unknown', 'question_window'
                closed_at = returned if closed_at is None else max(closed_at, returned)
            else:
                pending.append(call)
        if closed_at is not None and (pos is None or pos <= closed_at):
            pos, question, permission, outcome = None, False, False, 'unknown'
        optional = outcome in ('optional_offer', 'result_delivered') or (optional and lab.get('prev_is_result') is True)
        required = bool(pending) or outcome in ('required_question', 'mixed_required')
        is_stop = required or (not optional and (question or permission))
        state = None
        if is_stop:
            if assent is None:
                state = 'unanswered'
            elif author != 'person':
                state = 'excluded'
            elif lab.get('kind') == 'new_task':
                state = 'unanswered'
            elif answer == 'adds_input' or lab.get('kind') in ('sent_back', 'took_over'):
                state = 'adds_input'
            elif answer == 'approval_only':
                state = 'approval'
            else:
                state = 'unknown'
        yield stop, pos, min(pending, default=None), author, outcome, state
        previous = stop


def _exchange(trace, pauses, start, end, cutoff=None, interventions=()):
    """Earliest episode wins. Return None for unknown, empty set for a covered non-success."""
    actions = [a for a in trace['work'] if start < a[0] < end]
    first = actions[0][0] if actions else None
    last_unknown = None
    if cutoff is not None:
        readable = [a for a in actions if a[2] not in ('ambiguous', 'waiting', 'unresolved', 'partial_send')
                    and a[0] <= cutoff and (a[3] is None or a[3] <= cutoff)]
        last_unknown = max((a[0] for a in actions if a[0] <= cutoff and a not in readable), default=None)
        actions = readable
    for stop, pos, ask, author, outcome, state in pauses:
        delivery = (pos is not None and outcome == 'result_delivered'
                    and (first is None or first <= pos))
        frontier = pos if delivery else stop
        blockers = [p for p in trace['barriers'] if first is not None and first <= p <= frontier]
        if first is not None and ask is not None and first <= ask <= frontier:
            blockers.append(ask)
        episode_end = min(blockers, default=frontier)
        if any(a[2] in ('ambiguous', 'partial_send') and a[0] <= episode_end for a in actions):
            return None
        if blockers:
            return set()
        if delivery:
            if state is not None:
                return None
            eligible = [a for a in actions if a[0] < pos and a[2] != 'failed']
            if any(a[2] == 'mediated' and a[3] <= pos for a in eligible):
                return set()
            if any(a[2] in ('unresolved', 'waiting') or a[3] is None or a[3] > pos for a in eligible):
                return None
            replies = {a[1] for a in eligible if a[2] == 'reply'}
            if not replies and last_unknown is not None and not any(
                    a[2] == 'failed' and last_unknown < a[0] < pos for a in actions):
                return None
            return replies
        if first is None and author == 'agent':
            return None
        if first is not None and first < stop:
            if outcome in ('required_question', 'mixed_required') or (cutoff is not None and stop in interventions):
                return set()
            if pos is not None and pos >= first and outcome == 'unknown':
                return None
            if author == 'person' and (cutoff is None or state == 'adds_input'
                                       or any(a[2] not in ('failed', 'acknowledged') for a in actions)):
                return set()
            if author is not None:
                return None
    return None


def canonical(evidence, labels, legacy, measures, *, dropped_lines=None):
    from au_metrics import aggregate, metric

    complete = bool(evidence is not None and (measures.get('coverage') or {}).get('complete', True))
    complete &= all(uid in labels for s in evidence or () for _, uid, *_ in s['turns'])
    total = covered = successes = boundary = partly = briefs = clean_briefs = 0
    short_candidates = unreadable = nudges = trusted_back = 0
    proofs = []
    dropped = (sum((s.get('trace') or {}).get('dropped_lines', 0) for s in evidence or ())
               if dropped_lines is None else dropped_lines)
    longest = []
    channels = dict(subagent=0, direct=0)
    stops = dict(total=0, unanswered=0, unknown=0, excluded=0, approval=0, adds_input=0, question_window=0)
    rate_n = rate_d = trace_tasks = window_only_tasks = 0
    if complete:
        for session in evidence:
            trace = session.get('trace') or {}
            trusted = trace.get('rev') == au_trace.REV and trace.get('ordered')
            own = [turn for turn in session['turns'] if labels[turn[1]]['author'] == 'person']
            tasks = _tasks(own, labels)
            for task, (start, end, left) in zip(tasks, _tasks_for_trace(session, labels)):
                if left:
                    boundary += 1
                else:
                    total += 1
                if left:
                    continue
                if not trusted or any(a < end and b >= start for a, b in trace.get('disorder', [])):
                    unreadable += 1
                    continue
                trace_tasks += 1
                trusted_back += any(kind in ('sent_back', 'took_over') for _, kind in task[1:])
                for stop, uid, pos, *_ in session['pauses']:
                    if stop > end:
                        break
                    if start < stop and pos is not None and labels.get(uid, {}).get('claims_done'):
                        proofs.append(labels[uid].get('proof'))
                pauses = list(_task_pauses(session, labels, start, end))
                stretch = _longest_stretch(session, trace, task, start, end)
                if stretch is not None:
                    longest.append(stretch)
                    nudges += sum(turn[3] for turn, _ in task)
                if task[0][1] == 'new_task' and task[0][0][2]:
                    short_candidates += 1
                    delivery = next((p[1] for p in pauses if p[4] == 'result_delivered' and p[1] is not None), None)
                    returned = any(kind in ('sent_back', 'took_over') for _, kind in task[1:])
                    asked = any(
                        (p[2] is not None and (delivery is None or p[2] <= delivery)) or
                        (p[1] is not None and (delivery is None or p[1] < delivery)
                         and (p[4] in ('required_question', 'mixed_required') or p[-1] == 'adds_input'))
                        for p in pauses)
                    unclear = any(
                        state in ('unknown', 'unanswered', 'excluded')
                        and any(at is not None and (delivery is None or at < delivery) for at in (pos, ask))
                        for _, pos, ask, _, _, state in pauses)
                    if returned or asked or (delivery is not None and not unclear):
                        briefs += 1
                        clean_briefs += not (returned or asked)
                states = [p[-1] for p in pauses if p[-1]]
                stops['total'] += len(states)
                for state in states:
                    stops[state] += 1
                classified = any(s in ('approval', 'adds_input') for s in states)
                has_window = 'question_window' in states
                # A returned tool answer is not a classified stop. Keep any
                # separately classified stop on the same task.
                if has_window and not classified:
                    window_only_tasks += 1
                elif (not any(s in ('unknown', 'unanswered', 'excluded') for s in states)
                      and (classified or any(pos is not None or ask is not None for _, pos, ask, *_ in pauses))):
                    rate_d += 1
                    rate_n += states.count('approval')
                delivery_at = next((p[1] for p in pauses if p[4] == 'result_delivered' and p[1] is not None
                                    and any(start < a[0] <= p[1] for a in trace['work'])), end)
                uncertain = any(start < a[0] < end and a[0] <= delivery_at and (a[2] in ('ambiguous', 'waiting', 'unresolved', 'partial_send')
                                or a[3] is not None and a[3] > delivery_at) for a in trace['work'])
                interventions = {turn[0] for turn, kind in task[1:] if kind in ('sent_back', 'took_over')}
                outcome = _exchange(trace, pauses, start, end, cutoff=delivery_at if uncertain else None,
                                    interventions=interventions)
                if uncertain and outcome is not None:
                    partly += 1
                if outcome is not None:
                    covered += 1
                    successes += bool(outcome)
                    for channel in outcome:
                        channels[channel] += 1
    coverage = dict(t=total, k=covered, u=total-covered, coverage=covered/total if total else None,
                    boundary_excluded=boundary, courier_turns=None, partly_covered=partly,
                    channels={**{c: dict(status='partial', n=n if covered else None) for c, n in channels.items()},
                              'email_chat': dict(status='unsupported', n=None)})

    def old(key, name):
        row = legacy[name]
        why = 'labels_missing' if row['reason'] == 'labels_unavailable' else None
        return metric(key, row['numerator'], row['denominator'], reason=why)

    from statistics import median
    from au_metrics import STRETCH_MINUTES
    trace_reason = 'labels_missing' if not complete else 'unsupported_trace' if (unreadable or dropped) and not trace_tasks else None
    def missing(denominator, reason=None):
        return trace_reason or ('unsupported_trace' if unreadable and not denominator else reason)

    trifle_reason = missing(rate_d, 'incomplete_trace' if trace_tasks and not rate_d else None)
    back, proof = old('sent_back', 'sent_back'), old('no_proof', 'done_without_proof')
    if evidence is not None and complete:
        back = metric('sent_back', trusted_back, trace_tasks, reason=missing(trace_tasks))
        proof = metric('no_proof', proofs.count('none'), len(proofs), reason=missing(len(proofs)))
    rows = dict(short_brief=metric('short_brief', clean_briefs, briefs,
                                  reason=missing(briefs, 'unknown_brief_outcomes' if short_candidates and not briefs else None)),
                sustained=metric('sustained', sum(t >= STRETCH_MINUTES for t in longest), len(longest),
                                 reason=missing(longest)),
                repeat=old('repeat', 'repeated_passages'),
                trifle=metric('trifle', rate_n if complete else None, rate_d if complete else None, reason=trifle_reason),
                sent_back=back, no_proof=proof,
                reminders=metric('reminders', nudges, len(longest), reason=missing(longest, 'no_stretches' if not longest else None)),
                stretch=metric('stretch', len(longest), value=median(longest) if longest else None, reason=missing(longest)),
                closed_solo=metric('closed_solo', successes, covered, reason=missing(covered)))
    exported_stops = dict(total=stops['total'] if trace_tasks else None,
                          unknown=(stops['unknown'] + stops['unanswered'] + stops['excluded']) if trace_tasks else None,
                          question_window=stops['question_window'], window_only_tasks=window_only_tasks)
    result = aggregate(rows, exported_stops, coverage)
    result['task_stretches'] = dict(longest_minutes=max(longest, default=None), threshold_minutes=STRETCH_MINUTES)
    result['trace_coverage'] = dict(checked_tasks=trace_tasks, unreadable_tasks=unreadable,
                                    dropped_lines=dropped, unknown_briefs=short_candidates - briefs,
                                    tasks_without_stretches=trace_tasks - len(longest))
    return result, stops


def _longest_stretch(session, trace, task, start, end):
    times = session.get('times', ())
    if not times or start >= len(times):
        return None
    owner_turns = {turn[0] for turn, _ in task}
    all_person_slots = {turn[0] for turn in session['turns']}
    # Later owner turns can resume work without opening a new task.
    starts = {turn[0] for turn, kind in task
              if turn[0] != start or kind == 'new_task'
              or start not in session.get('short_turns', ())}
    activity = defaultdict(list)
    for i, at in session.get('activity', ()):
        if start <= i <= end and not (i in all_person_slots and at == times[i]):
            activity[i].append(at)

    def activity_time(i, choose):
        return choose(activity[i], default=times[min(i, len(times) - 1)])

    background = [(activity_time(a, min), activity_time(b, max) if b is not None and b <= end
                   else activity_time(a, min) + PENDING_BACKGROUND_SECONDS)
                  for a, b in trace.get('background', ()) if start < a < end]
    first = last = None
    longest = None
    for i in range(start, end + 1):
        # Non-message rows before a person turn share that turn's slot.
        # Process those actions before closing the stretch, never the owner timestamp.
        for at in sorted(activity[i]):
            if first is None or at < last or (i == end < len(times) and at > times[end]):
                continue
            if at - last <= IDLE_SECONDS or any(a <= last <= b and at <= b for a, b in background):
                longest = max(longest or 0, (at - first) / 60)
                last = at
            else:
                first = last = None
        if i in owner_turns:
            first = last = times[i] if i in starts else None
    return longest
