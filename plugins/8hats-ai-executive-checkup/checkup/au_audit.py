"""Task rework accounting over diagnostic events and optional canonical labels."""

from bisect import bisect_left, bisect_right
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys

import au_review
from measurement_window import event_timestamp
import registry_loader

PROVIDERS = registry_loader.audit_providers(default={
    'claude': 'claude', 'anthropic': 'claude',
    'codex': 'codex', 'openai': 'codex', 'chatgpt': 'codex',
    'gemini': 'gemini', 'google': 'gemini', 'antigravity': 'gemini',
})
CATEGORIES = ('post_done_sendback', 'multi_round_fix_loop', 'unverified_done_no_proof')
ACTIVE_GAP = 600
IDLE_BOUNDARY = 900

NEW_TOPIC = re.compile(
    r'^\s*(?:new (?:task|topic|request)\b|unrelated (?:task|topic|request)\b|(?:switch(?:ing)?|mov(?:e|ing) on) to\b|'
    r'(?:separately|scope expansion|separate (?:task|request|topic))\s*[:,])', re.I)
CORRECTION = re.compile(
    r'^\s*(?:(?:please\s+)?(?:fix|correct|redo|rework)\b|bug\s*[:：]|'
    r'(?:this|it|that)\s+(?:still\s+)?(?:fails|is (?:wrong|broken)|doesn.t work)\b)', re.I)
DONE = re.compile(
    r'^\s*(?:done|fixed|completed|finished|implemented)'
    r'(?=\s*(?:[,.!:;—–]|$))', re.I | re.M)
PROOF = re.compile(
    r'^\s*(?:(?:all\s+)?(?:tests|checks)\s+(?:passed|are passing)|'
    r'\d+\s+passed\b|(?:pytest|check|test)\s+exit(?: code)?\s*[=:]?\s*0\b)', re.I | re.M)
REVIEW = re.compile(
    r'\b(claude|anthropic|codex|openai|chatgpt|gemini|google|antigravity)\s+'
    r'(?:(?:independently\s+)?(?:reviewed|verified|confirmed|cross-checked|checked)\b|'
    r'(?:review|verification|cross-check)\s*:\s*(?:pass(?:ed)?|approved|confirmed)\b)', re.I)


def _tokens(value):
    if isinstance(value, bool):
        return 0
    try:
        return max(0, int(value))
    except (TypeError, ValueError, OverflowError):
        return 0


def _provider(value):
    return PROVIDERS.get(value.casefold(), 'other') if isinstance(value, str) else 'other'


def _cross_vendor(provider, text, metadata):
    if provider == 'other':
        return False
    vendors = {_provider(match[1]) for match in REVIEW.finditer(text)}
    if metadata.get('kind') in ('review_result', 'cross_vendor_review', 'second_model_check'):
        if metadata.get('status') in ('completed', 'verified', 'passed', 'approved'):
            vendors.add(_provider(metadata.get('reviewer_provider')))
    return bool(vendors - {provider, 'other'})


def stage(sessions, items=(), *, include_text=False, starts=None):
    """Reduce raw events to allowlisted signals before writing the diagnostic work state."""
    by_event = {(item['session'], item.get('event')): item['id'] for item in items}
    result = []
    for si, session in enumerate(sessions):
        provider = _provider(session.get('provider'))
        rows = []
        previous_agent = None
        overrides = session.get('token_overrides', {})
        start = starts[si] if starts is not None else 0
        for ei, (when, role, text, tokens, *extra) in enumerate(session['events'][start:], start):
            metadata = extra[0] if extra and isinstance(extra[0], dict) else {}
            if role == 'person':
                uid = by_event.get((si, ei))
                if previous_agent is not None:
                    previous_agent['reply_to'] = uid
                    previous_agent = None
                flags = dict(uid=uid, new=bool(NEW_TOPIC.search(text)) or metadata.get('kind') == 'new_task',
                             correction=bool(CORRECTION.search(text)) or metadata.get('kind') == 'sent_back',
                             takeover=metadata.get('kind') == 'took_over')
            elif role == 'agent':
                done = DONE.search(text)
                proof = PROOF.search(text)
                flags = dict(done=bool(done) or metadata.get('kind') in ('done', 'completion_claim'),
                             proof=bool(proof) or metadata.get('kind') == 'verification',
                             proof_before_done=bool(proof and (not done or proof.start() < done.start())),
                             delivery=bool(text.strip() and not text.rstrip().endswith(('?', '？'))),
                             cross=_cross_vendor(provider, text, metadata))
                if text.strip():
                    previous_agent = flags
            else:
                continue
            flags.update(event=ei, at=when.timestamp(), minute=when.strftime('%Y-%m-%d %H:%M'),
                         role=role, tokens=_tokens(tokens))
            if ei in overrides:
                flags['counted_tokens'] = _tokens(overrides[ei])
            if include_text:
                flags['text'] = text
            rows.append(flags)
        if previous_agent is not None:
            previous_agent['reply_to'] = by_event.get((si, None))
        review = session.get('au_log', {}).get('review', ())
        # A tool row at slot n precedes message n, including a human turn.
        indexes = [row['event'] for row in rows]
        for slot, kind, launched, weight in review:
            index = bisect_left(indexes, slot) - 1
            if index >= 0:
                rows[index].setdefault('review_signals', []).append((kind, launched, weight))
        checks = session.get('setup_counter', {}).get('check_evidence', ())
        if checks:
            times = [row['at'] for row in rows]
            for launched, received, kind in checks:
                index = bisect_right(times, received) - 1
                if index >= 0:
                    rows[index].setdefault('check_signals', []).append((kind, launched))
        staged = dict(provider=provider, rows=rows)
        if include_text:
            source = session.get('provider')
            staged['history_provider'] = 'antigravity' if source == 'antigravity' else provider
        result.append(staged)
    return result


def _gap(left, right):
    return right['at'] - left['at']


def _tasks(staged, labels):
    """Stage 1: split at owner boundaries and keep timing and token accounting per task."""
    for session in staged:
        provider = session.get('history_provider', session['provider'])
        task = []
        for row in sorted(session['rows'], key=lambda event: event['at']):
            if row['role'] == 'person':
                label = labels.get(row['uid'], {})
                if label.get('author', 'person') != 'person':
                    continue
                idle = task and not label and _gap(task[-1], row) >= IDLE_BOUNDARY
                if task and (row['new'] or label.get('kind') == 'new_task' or idle):
                    yield provider, task
                    task = []
            if task or row['role'] == 'person':
                task.append(row)
        if task:
            yield provider, task


def _active(rows):
    return sum(gap for left, right in zip(rows, rows[1:])
               if 0 <= (gap := _gap(left, right)) <= ACTIVE_GAP)


def _candidate(provider, rows, labels):
    """Stage 2: find ordered signals and account once even when two categories overlap."""
    delivery = completion = None
    verified = unverified_done = False
    corrections = []
    for i, row in enumerate(rows):
        if row['role'] == 'person':
            label = labels.get(row['uid'], {})
            if label.get('kind') == 'sent_back' or (not label.get('kind') and row['correction']):
                corrections.append(i)
            continue
        label = labels.get(row.get('reply_to'), {})
        if label.get('author', 'person') != 'person':
            label = {}
        done = label.get('claims_done', row['done']) or label.get('kind') == 'done'
        proof = label.get('proof')
        if done:
            has_proof = proof in ('test', 'file', 'link', 'output') or row['proof_before_done']
            unverified_done |= not (verified or has_proof)
            verified |= has_proof
            if completion is None:
                completion = i
        verified |= row['proof']
        if delivery is None and (done or label.get('prev_is_result', row['delivery'])):
            delivery = i

    categories = []
    post_done = [i for i in corrections if completion is not None and i > completion]
    post_delivery = [i for i in corrections if delivery is not None and i > delivery]
    anchor = None
    if post_done:
        categories.append('post_done_sendback')
        anchor = completion
    if len(post_delivery) >= 2:
        categories.append('multi_round_fix_loop')
        anchor = delivery
    if unverified_done:
        categories.append('unverified_done_no_proof')

    # Raw totals continue to drive the fingerprint, eligibility and episode ranking.
    rework = rows[anchor + 1:] if anchor is not None else ()
    baseline = dict(provider=provider, start_iso=rows[0]['minute'], duration_s=_active(rows),
                    total_tokens=sum(row['tokens'] for row in rows),
                    agent_turns=sum(row['role'] == 'agent' for row in rows),
                    person_turns=sum(row['role'] == 'person' for row in rows),
                    has_cross_vendor=any(row.get('cross', False) for row in rows))
    return dict(baseline, categories=categories, has_completion=completion is not None,
                rework_rounds=sum(i > anchor for i in corrections) if anchor is not None else 0,
                rework_s=_active(rows[anchor:]) if anchor is not None else 0,
                raw_rework_tokens=sum(row['tokens'] for row in rework),
                rework_tokens=sum(row.get('counted_tokens', row['tokens']) for row in rework))


def _review_events(rows, labels):
    turn = rows[0].get('event', 0)
    human_at = rows[0]['at']
    for index, row in enumerate(rows):
        if row['role'] == 'person':
            turn = row.get('event', turn)
            human_at = row['at']
            kind = labels.get(row['uid'], {}).get('kind')
            returned = index > 0 and (kind in ('sent_back', 'took_over')
                                      or (not kind and (row['correction'] or row.get('takeover'))))
            yield 'return' if returned else 'human', 0
        else:
            label = labels.get(row.get('reply_to'), {})
            if label.get('author', 'person') == 'person' and (
                label.get('au_outcome') in ('result_delivered', 'optional_offer', 'required_question', 'mixed_required')
                or label.get('claims_done', row['done']) or label.get('kind') == 'done'
            ):
                yield 'handover', 0
        for kind, launched, weight in row.get('review_signals', ()):
            if launched > turn:
                yield kind, weight
        for kind, launched in row.get('check_signals', ()):
            if launched >= human_at:
                yield kind, 0


def _dial_task_evidence(events):
    """Reduce code-edit and check receipts in each pre-handover turn."""
    handed_over = code_edit = checked = eligible = adhered = outcome = False
    for kind, _ in events:
        if kind in ('human', 'return'):
            handed_over = code_edit = checked = False
            outcome |= kind == 'return'
        elif kind == 'handover':
            outcome = handed_over = True
            eligible |= code_edit
            adhered |= code_edit and checked
        elif not handed_over:
            code_edit |= kind == 'code_edit'
            checked |= kind == 'check'
    return outcome, eligible, adhered


def _eligible(task):
    """Stage 3: apply the trivial-task gate after checking ordered evidence."""
    return task['agent_turns'] >= 2 and (task['total_tokens'] > 0 or task['duration_s'] >= 60)


def _counts():
    return dict(eligible_tasks=0, tasks_with_rework=0, mono_vendor_miss_tasks=0,
                rework_tokens=0, rework_minutes=0)


def _accumulate(counts, task):
    rework = task['rework_rounds'] > 0
    counts['eligible_tasks'] += 1
    counts['tasks_with_rework'] += rework
    counts['mono_vendor_miss_tasks'] += rework and not task['has_cross_vendor']
    counts['rework_tokens'] += task['rework_tokens']
    counts['rework_minutes'] += task['rework_s'] / 60


def audit_staged(staged, labels=None, *, min_eligible_tasks=5, max_local_episodes=10, verdicts_dir=None,
                 measurement=None, include_independent_review=False):
    """Stage 4: publish only aggregate counts and bounded, text-free local episodes."""
    labels = labels or {}
    summary = dict(_counts(), schema='au-task-audit-1', min_eligible_tasks=min_eligible_tasks,
                   excluded_trivial_tasks=0, by_category=dict.fromkeys(CATEGORIES, 0), total_tokens=0)
    providers, episodes, seen = {}, [], set()
    review_tasks = []
    dial_evidence = dict(outcome_tasks=0, outcome_internal_fix_tasks=0,
                         code_edit_tasks=0, checked_code_edit_tasks=0)
    for provider, rows in _tasks(staged, labels):
        task = _candidate(provider, rows, labels)
        fingerprint = (provider, rows[0]['at'], rows[-1]['at'], task['total_tokens'], task['agent_turns'])
        if fingerprint in seen:
            continue
        seen.add(fingerprint)
        if include_independent_review:
            events = tuple(_review_events(rows, labels))
            review = au_review.task_signal(events)
            review_tasks.append(review)
            outcome, eligible, adhered = _dial_task_evidence(events)
            dial_evidence['outcome_tasks'] += outcome
            dial_evidence['outcome_internal_fix_tasks'] += outcome and review[2]
            dial_evidence['code_edit_tasks'] += eligible
            dial_evidence['checked_code_edit_tasks'] += adhered
        if not _eligible(task):
            summary['excluded_trivial_tasks'] += 1
            continue
        _accumulate(summary, task)
        _accumulate(providers.setdefault(provider, _counts()), task)
        summary['total_tokens'] += sum(row.get('counted_tokens', row['tokens']) for row in rows)
        for category in task['categories']:
            summary['by_category'][category] += 1
        if task['rework_rounds']:
            episodes.append(task)
    for counts in [summary, *providers.values()]:
        counts['rework_minutes'] = round(counts['rework_minutes'], 1)
    eligible = summary['eligible_tasks']
    measured = eligible >= min_eligible_tasks
    summary['evidence_state'] = 'measured' if measured else 'insufficient_sample'
    for name, count, denominator in (
        ('rework_task_pct', 'tasks_with_rework', eligible),
        ('mono_vendor_miss_pct', 'mono_vendor_miss_tasks', eligible),
        ('rework_token_share_pct', 'rework_tokens', summary['total_tokens']),
    ):
        summary[name] = round(100 * (summary[count] / denominator), 1) if measured and denominator else None
    summary['by_provider'] = dict(sorted(providers.items()))
    summary['cross_validation'] = {}

    episodes.sort(key=lambda t: (-t['raw_rework_tokens'], -t['rework_s'], -t['rework_rounds'],
                                 t['start_iso'], t['provider'], t['categories']))
    fields = ('provider', 'categories', 'rework_rounds', 'rework_tokens', 'has_cross_vendor')
    audit = dict(summary=summary, local_episodes=[
        dict({key: task[key] for key in fields}, date=task['start_iso'][:10],
             rework_minutes=round(task['rework_s'] / 60, 1))
        for task in episodes[:max(0, max_local_episodes)]
    ])
    if include_independent_review:
        audit['independent_review'] = au_review.summarize(review_tasks)
        audit['dial_evidence'] = dial_evidence
    return audit


def _stage_sessions(sessions, labels, *, include_text=False):
    if labels is None:
        return stage(sessions, include_text=include_text)
    else:
        from diagnose import items

        sessions = list(sessions)
        # Canonical items consume the four-field event shape; the audit can also read
        # typed evidence attached as a fifth field.
        canonical = [{'events': [event[:4] for event in s['events']]} for s in sessions]
        return stage(sessions, items(canonical), include_text=include_text)


def audit_tasks(sessions, labels=None, *, min_eligible_tasks=5, max_local_episodes=10, verdicts_dir=None):
    """Audit diagnostic sessions using canonical item labels or local structural signals."""
    return audit_staged(_stage_sessions(sessions, labels), labels, min_eligible_tasks=min_eligible_tasks,
                        max_local_episodes=max_local_episodes, verdicts_dir=verdicts_dir)


_DEFAULT_HISTORY_PROVIDERS = ('claude', 'codex', 'gemini', 'antigravity', 'other')
_DEFAULT_AUTHOR_VENDORS = {'claude': 'claude', 'codex': 'openai', 'gemini': 'gemini', 'antigravity': 'gemini'}
HISTORY_PROVIDERS = registry_loader.history_providers(default=_DEFAULT_HISTORY_PROVIDERS)


def _derive_author_vendors():
    reg = registry_loader.load()
    if reg is None:
        return dict(_DEFAULT_AUTHOR_VENDORS)
    provs = reg['providers']
    out = {}
    for hid in HISTORY_PROVIDERS:
        if hid == 'other':
            continue
        entry = reg['harnesses'].get(hid) or {}
        dp = entry.get('default_provider')
        if isinstance(dp, str) and dp in provs:
            out[hid] = provs[dp]['public_family']
    return out or dict(_DEFAULT_AUTHOR_VENDORS)


AUTHOR_VENDORS = _derive_author_vendors()
