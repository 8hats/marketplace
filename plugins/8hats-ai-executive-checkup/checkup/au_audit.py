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

PROVIDERS = {
    'claude': 'claude', 'anthropic': 'claude',
    'codex': 'codex', 'openai': 'codex', 'chatgpt': 'codex',
    'gemini': 'gemini', 'google': 'gemini', 'antigravity': 'gemini',
}
CATEGORIES = ('post_done_sendback', 'multi_round_fix_loop', 'unverified_done_no_proof')
ACTIVE_GAP = 600
IDLE_BOUNDARY = 900

NEW_TOPIC = re.compile(
    r'^\s*(?:new (?:task|topic|request)\b|unrelated (?:task|topic|request)\b|(?:switch(?:ing)?|mov(?:e|ing) on) to\b|'
    r'(?:separately|scope expansion|separate (?:task|request|topic))\s*[:,]|'
    r'нов(?:ая задача|ая тема|ое поручение)\b|отдельн(?:о|ая задача)\s*[:,])', re.I)
CORRECTION = re.compile(
    r'^\s*(?:(?:please\s+)?(?:fix|correct|redo|rework)\b|bug\s*[:：]|'
    r'(?:this|it|that)\s+(?:still\s+)?(?:fails|is (?:wrong|broken)|doesn.t work)\b|'
    r'исправ(?:ь|ьте|ить)\b|переделай\b|не работает\b|ошибка\s*[:：])', re.I)
DONE = re.compile(
    r'^\s*(?:done|fixed|completed|finished|implemented|готово|исправлено|выполнено)'
    r'(?=\s*(?:[,.!:;—–]|$))', re.I | re.M)
PROOF = re.compile(
    r'^\s*(?:(?:all\s+)?(?:tests|checks)\s+(?:passed|are passing)|'
    r'\d+\s+passed\b|(?:pytest|check|test)\s+exit(?: code)?\s*[=:]?\s*0\b|'
    r'тесты прошли\b)', re.I | re.M)
REVIEW = re.compile(
    r'\b(claude|anthropic|codex|openai|chatgpt|gemini|google|antigravity)\s+'
    r'(?:(?:independently\s+)?(?:reviewed|verified|confirmed|cross-checked|checked)\b|'
    r'(?:review|verification|cross-check)\s*:\s*(?:pass(?:ed)?|approved|confirmed)\b)', re.I)


CV_ENGINE = 'cross-validate.py'
SEVERITIES = ('p1', 'p2', 'p3')


def _nonnegative_int(value):
    return type(value) is int and value >= 0


def _read_verdict(path, directory_fd, max_bytes):
    try:
        info = path.lstat()
        if not stat.S_ISREG(info.st_mode) or info.st_size > max_bytes:
            return None
        # Anchor the open to the checked directory and reject a link or FIFO swap.
        fd = os.open(path.name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory_fd)
        with os.fdopen(fd, 'rb') as stream:
            info = os.fstat(stream.fileno())
            if not stat.S_ISREG(info.st_mode) or info.st_size > max_bytes:
                return None
            data = stream.read(max_bytes + 1)
        return json.loads(data) if len(data) <= max_bytes else None
    except (OSError, ValueError, RecursionError):
        return None


def read_cross_validation_verdicts(verdicts_dir=None, *, max_bytes=4096, measurement=None) -> dict:
    """Aggregate only the verdict fields used by the local audit."""
    result = dict(engine=CV_ENGINE, verdicts_read=0, accepted=0, returned=0,
                  caught_by_cross_validation=0, p1_total=0, p2_total=0, p3_total=0)
    if verdicts_dir is None:
        override = os.environ.get('AGENT_SYSTEM_VERDICTS_DIR')
        verdicts_dir = (Path(override) if override is not None else
                        Path.home() / '.local' / 'state' / 'agent-system' / 'telemetry' / 'verdicts')
    directory = Path(verdicts_dir)
    if not hasattr(os, 'O_NOFOLLOW') or os.open not in os.supports_dir_fd or os.listdir not in os.supports_fd:
        return result
    try:
        if not stat.S_ISDIR(directory.lstat().st_mode):
            return result
        fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    except OSError:
        return result

    seen = set()
    try:
        names = os.listdir(fd)
        for name in names:
            if not name.endswith('.json'):
                continue
            record = _read_verdict(directory / name, fd, max_bytes)
            if (not isinstance(record, dict) or record.get('verdict') not in ('accept', 'return')
                    or type(record.get('caught_by_cross_validation')) is not bool
                    or not all(_nonnegative_int(record.get(key)) for key in SEVERITIES)):
                continue
            if measurement:
                stamp = event_timestamp(record.get('timestamp'))
                if stamp is None:
                    result['incomplete_coverage'] = True
                if not measurement.contains(stamp):
                    continue
                identity = record.get('record_id')
                if isinstance(identity, str) and identity:
                    if identity in seen:
                        continue
                    seen.add(identity)
            result['verdicts_read'] += 1
            result['accepted' if record['verdict'] == 'accept' else 'returned'] += 1
            result['caught_by_cross_validation'] += record['caught_by_cross_validation']
            for key in SEVERITIES:
                result[f'{key}_total'] += record[key]
    except OSError:
        pass
    finally:
        os.close(fd)
    return result


CROSS_CHECK_ERRORS = {
    'cli_not_found': 'Install the 8Hats Pit Crew client (cross-validate.py) to use the optional accuracy check, or pass its location using --cli.',
    'codex_only_unsupported': 'The hosted OpenAI reviewer cannot independently review Codex-authored tasks.',
    'no_eligible_candidates': 'No completed mono-vendor tasks were found in this Checkup window.',
}


def cross_check_cli(cli_path=None):
    path = cli_path if cli_path is not None else os.environ.get('EIGHTHATS_CROSS_VALIDATE_CLI')
    return Path(path).expanduser() if path else Path.home() / '.8hats' / CV_ENGINE


def check_cross_check_availability(candidates, *, cli_path=None, dry_run=False):
    """Check the local client and the hosted router's cross-vendor eligibility."""
    if not cross_check_cli(cli_path).is_file():
        return [], 'cli_not_found'
    if not candidates:
        return [], 'no_eligible_candidates'
    eligible = [candidate for candidate in candidates if dry_run or candidate['author_vendor'] != 'openai']
    return eligible, None if eligible else 'codex_only_unsupported'


def run_cross_validation(*, brief, author_vendor, work_id, target_file=None, content=None,
                         cli_path=None, agentic=True, timeout_s=200, dry_run=False,
                         project_root=None) -> dict:
    """Invoke the unified engine on explicit request and return its structured verdict or dry-run summary."""
    if (target_file is None) == (content is None):
        raise ValueError('provide exactly one of target_file or content')
    if author_vendor not in ('claude', 'openai', 'gemini', 'other'):
        raise ValueError('invalid author_vendor')
    cli = cross_check_cli(cli_path)
    failure = dict(ok=False, engine=CV_ENGINE)
    if not cli.is_file():
        return dict(failure, error='cli_not_found')

    target = ['--file', str(target_file)] if target_file is not None else ['--content', content]
    # Keep inline values opaque to argparse even when log text starts with a dash.
    args = [*target, '--brief', brief, '--author-vendor', author_vendor, '--work-id', work_id]
    cmd = [sys.executable, str(cli)]
    for option, value in zip(args[::2], args[1::2]):
        cmd.extend([f'{option}={value}'] if value.startswith('-') else [option, value])
    cmd.append('--json')
    if agentic:
        cmd.append('--agentic')
    if dry_run:
        cmd.append('--dry-run')
    if project_root is not None:
        cmd.extend(['--project-root', str(project_root)])
    try:
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout_s, check=False)
    except subprocess.TimeoutExpired:
        return dict(failure, error='timeout', returncode=None)
    except UnicodeError:
        return dict(failure, error='invalid_json', returncode=None)
    except OSError:
        return dict(failure, error='cli_error', returncode=None)
    if proc.returncode:
        codes = {'http_429': 'quota_limited', 'network_error': 'network_error',
                 'privacy_notice_required': 'privacy_notice_required',
                 'cross_vendor_unavailable': 'cross_vendor_unavailable'}
        error = next((kind for code, kind in codes.items()
                      if re.search(rf'^Error \({code}\):', proc.stderr, re.M)), 'nonzero_exit')
        return dict(failure, error=error, returncode=proc.returncode)
    invalid = dict(failure, error='invalid_json', returncode=proc.returncode)
    try:
        review = json.loads(proc.stdout)
    except (ValueError, RecursionError):
        return invalid
    if dry_run:
        if (not isinstance(review, dict) or not isinstance(review.get('mode'), str)
                or not isinstance(review.get('route'), str) or not _nonnegative_int(review.get('wire_bytes'))
                or not isinstance(review.get('context_manifest'), dict)):
            return invalid
        return dict(ok=True, engine=CV_ENGINE, dry_run=review)
    if (not isinstance(review, dict) or review.get('verdict') not in ('ACCEPT', 'REVISE')
            or not isinstance(review.get('summary'), str) or not isinstance(review.get('findings'), list)
            or not isinstance(review.get('usage'), dict)):
        return invalid
    counts = {key: review.get(f'{key}_count') for key in SEVERITIES}
    if not all(_nonnegative_int(value) for value in counts.values()):
        return invalid
    return dict(ok=True, engine=CV_ENGINE, verdict=review['verdict'], summary=review['summary'],
                findings=review['findings'], usage=review['usage'], **counts)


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

    baseline = dict(provider=provider, start_iso=rows[0]['minute'], duration_s=_active(rows),
                    total_tokens=sum(row['tokens'] for row in rows),
                    agent_turns=sum(row['role'] == 'agent' for row in rows),
                    person_turns=sum(row['role'] == 'person' for row in rows),
                    has_cross_vendor=any(row.get('cross', False) for row in rows))
    return dict(baseline, categories=categories, has_completion=completion is not None,
                rework_rounds=sum(i > anchor for i in corrections) if anchor is not None else 0,
                rework_s=_active(rows[anchor:]) if anchor is not None else 0,
                rework_tokens=sum(row['tokens'] for row in rows[anchor + 1:]) if anchor is not None else 0)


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
        summary['total_tokens'] += task['total_tokens']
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
    summary['cross_validation'] = read_cross_validation_verdicts(verdicts_dir, measurement=measurement)

    episodes.sort(key=lambda t: (-t['rework_tokens'], -t['rework_s'], -t['rework_rounds'],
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


HISTORY_PROVIDERS = ('claude', 'codex', 'gemini', 'antigravity', 'other')
AUTHOR_VENDORS = {'claude': 'claude', 'codex': 'openai', 'gemini': 'gemini', 'antigravity': 'gemini'}


def select_cross_check_candidates(sessions, labels=None, *, limit=3, max_limit=5,
                                  max_brief_chars=1200, max_content_chars=8000, exclude_openai=False) -> list[dict]:
    """Select recent completed mono-vendor tasks and keep their excerpts in memory."""
    limit = max(1, min(int(limit), max_limit))
    staged = _stage_sessions(sessions, labels, include_text=True)
    labels = labels or {}
    completed = []
    for provider, rows in _tasks(staged, labels):
        task = _candidate(provider, rows, labels)
        if _eligible(task) and task['has_completion'] and not task['has_cross_vendor']:
            completed.append((provider, rows))
    completed.sort(key=lambda entry: entry[1][-1]['at'], reverse=True)

    candidates = []
    eligible = [(index, provider, rows) for index, (provider, rows) in enumerate(completed)
                if not exclude_openai or AUTHOR_VENDORS.get(provider) != 'openai']
    # Keep one unsupported candidate as a reason for an otherwise empty selection.
    for index, provider, rows in (eligible or [(i, p, r) for i, (p, r) in enumerate(completed[:1])])[:limit]:
        key = f"{provider}:{rows[0]['at']}:{rows[-1]['at']}:{index}"
        # Preserve the most recent evidence when a long conversation exceeds the cap.
        excerpts = []
        remaining = max(0, max_content_chars)
        for row in reversed(rows):
            if not remaining:
                break
            text = row['text'][-remaining:].replace('\x00', '')
            excerpt = f"{row['role']}: {text}\n"[-remaining:]
            excerpts.append(excerpt)
            remaining -= len(excerpt)
        candidates.append(dict(candidate_id=hashlib.sha256(key.encode()).hexdigest()[:16],
                               date=rows[0]['minute'][:10], provider=provider,
                               author_vendor=AUTHOR_VENDORS.get(provider, 'other'),
                               brief=rows[0]['text'][:max(0, max_brief_chars)].replace('\x00', ''),
                               content=''.join(reversed(excerpts))))
    return candidates


def summarize_cross_check_runs(results) -> dict:
    """Project bridge results onto allowlisted counts and episode metadata."""
    summary = dict(schema='au-cross-check-1', engine=CV_ENGINE, checked=0, failed=0, accepted=0,
                   missed_issues=0, p1_total=0, p2_total=0, p3_total=0, episodes=[])
    for result in results:
        verdict = result.get('verdict')
        if result.get('ok') is not True or verdict not in ('ACCEPT', 'REVISE'):
            summary['failed'] += 1
            continue
        counts = {key: result[key] if _nonnegative_int(result.get(key)) else 0 for key in SEVERITIES}
        summary['checked'] += 1
        summary['accepted'] += verdict == 'ACCEPT'
        summary['missed_issues'] += bool(counts['p1'] or counts['p2'])
        for key, value in counts.items():
            summary[f'{key}_total'] += value
        date = result.get('date')
        provider = result.get('provider')
        summary['episodes'].append(dict(
            date=date if isinstance(date, str) and re.fullmatch(r'[0-9]{4}-[0-9]{2}-[0-9]{2}', date) else '',
            provider=provider if provider in HISTORY_PROVIDERS else 'other', verdict=verdict, **counts))
    return summary
