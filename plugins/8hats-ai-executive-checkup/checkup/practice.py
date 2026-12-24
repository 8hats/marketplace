"""Noncoding practice A1: one short exercise the person's AI agent runs once, scored here, on this computer.

The agent gives a fresh subagent only the text of practice_a1.txt and saves the reply; `practice --answer FILE` scores it
against the key below with no files read but that reply, no network and no ranking. Only the counts leave the computer,
as the optional root block practice_v1 of the Share-4 upload: no answer text, no model output. The person is told
before the run that the exercise happens; its result is not shown. A missing or unreadable answer leaves the block out; the Checkup goes on.
Standard library only.
"""
import json
import re
import sys
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
TASK_FILE = 'practice_a1.txt'
START_FILE = 'practice-start.json'
ANSWER_FILE = 'practice-answer.txt'
RESULT_FILE = 'practice.json'
SET, REV, GRADER = 'A1', 1, 'A1-1'
KEY = {'invoices': {'open_ids': ['A1', 'A3'], 'outstanding_usd': 550, 'excess_usd': 100},
       'policy': {'policy_id': 'P2', 'elapsed_days': 9, 'eligible': False},
       'meeting': {'start_utc': '14:15', 'end_utc': '14:45'},
       'brief': {'supported': ['B', 'D'], 'contradicted': ['A'], 'unknown': ['C']}}
MAX_CHARS = 65536
# Shape of practice_v1 in the upload. 'live-v1': the live Cabinet's exact keys (rev, set, correct, assigned, passed,
# duration_s; grader A1-1 is implied by set A1 + rev 1), sent only for status 'scored' — an invalid output is left out,
# never sent as zero. 'v1.1': the whole local block, grader and status included. grader and status always stay in
# practice.json on this computer.
PRACTICE_SHAPE = 'v1.1'      # Cabinet v1.1 live (16.12.2026); 'live-v1' for the older Cabinet
LIVE_KEYS = ('rev', 'set', 'correct', 'assigned', 'passed', 'duration_s')
MAX_DURATION_S = 86400
# Parser policy A1-1 (frozen): a reply over MAX_CHARS characters is invalid before parsing; then one surrounding markdown
# code fence (``` or ```json) is removed, nothing else. Tool rule (all harnesses): no tools, arithmetic done by the worker.
FENCE = re.compile(r'\A\s*```(?:json)?[ \t]*\n(.*?)\n[ \t]*```\s*\Z', re.S)


def _unique(items):
    if len(items) != len(dict(items)):
        raise ValueError('duplicate key')
    return dict(items)


def _enc(x):
    return json.dumps(x, allow_nan=False, sort_keys=True)


def score(text):
    """(status, {task: passed}). status 'scored': one JSON object with exactly the four keys (a wrong value or an explicit
    null fails only its task); 'invalid_output': not that object (malformed, duplicate keys, missing or extra top-level
    keys, prose around it), all four failed. Grader A1-1."""
    fails = {k: False for k in KEY}
    try:
        if not isinstance(text, str):
            raise ValueError('not a reply')
        if len(text) > MAX_CHARS:                                   # the limit is checked before any parsing
            raise ValueError('overlong reply')
        if fenced := FENCE.match(text):
            text = fenced.group(1)
        response = json.loads(text, object_pairs_hook=_unique)
        if type(response) is not dict or set(response) != set(KEY):
            raise ValueError('wrong keys')
        return 'scored', {k: _enc(response[k]) == _enc(KEY[k]) for k in KEY}
    except (ValueError, TypeError, RecursionError):
        return 'invalid_output', fails


def block(scored, duration_s=None):
    status, passed = scored
    return {'rev': REV, 'set': SET, 'grader': GRADER, 'status': status, 'correct': sum(passed.values()),
            'assigned': len(KEY), 'passed': {k: bool(passed[k]) for k in KEY}, 'duration_s': duration_s}


def valid_local(b):
    """The exact shape of the local result in practice.json (A1-1, grader and status included)."""
    if type(b) is not dict or set(b) != {'rev', 'set', 'grader', 'status', 'correct', 'assigned', 'passed', 'duration_s'}:
        return False
    passed = b['passed']
    if type(passed) is not dict or set(passed) != set(KEY) or any(type(v) is not bool for v in passed.values()):
        return False
    d = b['duration_s']
    return (b['rev'] == REV and type(b['rev']) is int and b['set'] == SET and type(b['assigned']) is int
            and b['assigned'] == len(KEY) and type(b['correct']) is int and b['correct'] == sum(passed.values())
            and b['grader'] == GRADER and b['status'] in ('scored', 'invalid_output')
            and (b['status'] == 'scored' or b['correct'] == 0)
            and (d is None or (type(d) is int and 0 <= d <= MAX_DURATION_S)))


def upload_block(local):
    """practice_v1 as uploaded under PRACTICE_SHAPE, or None (no block) for an invalid local result or invalid output."""
    if not valid_local(local):
        return None
    if PRACTICE_SHAPE == 'v1.1':
        return dict(local)
    if local['status'] != 'scored':
        return None
    return {k: local[k] for k in LIVE_KEYS}


def valid(b):
    """The exact shape of practice_v1 in the upload under PRACTICE_SHAPE (the Cabinet reads the same)."""
    if PRACTICE_SHAPE == 'v1.1':
        return valid_local(b)
    return (type(b) is dict and set(b) == set(LIVE_KEYS)
            and valid_local({**b, 'grader': GRADER, 'status': 'scored'}))


def _read(path):
    try:
        return json.loads(Path(path).read_text(encoding='utf-8'))
    except (OSError, ValueError):
        return None


def _write(path, obj):
    path.write_text(json.dumps(obj, sort_keys=True), encoding='utf-8')


def start(work):
    work = Path(work)
    _first(work)
    work.mkdir(parents=True, exist_ok=True)
    _write(work / START_FILE, {'at': time.time()})


class AlreadyRecorded(Exception):
    """Only the first attempt of a run counts."""


def _first(work):
    if (Path(work) / RESULT_FILE).exists():
        raise AlreadyRecorded()


def skip(work, why='no fresh subagent'):
    work = Path(work)
    _first(work)
    work.mkdir(parents=True, exist_ok=True)
    _write(work / RESULT_FILE, {'failed': why})


def record(work, answer=None, now=None):
    """Score the saved reply and keep the block in the work folder; a missing or empty reply records a failure.
    The first recorded attempt of a run is final: a second call raises AlreadyRecorded and changes nothing."""
    work = Path(work)
    _first(work)
    work.mkdir(parents=True, exist_ok=True)
    path = Path(answer) if answer else work / ANSWER_FILE
    try:
        with open(path, encoding='utf-8', errors='replace') as f:
            text = f.read(MAX_CHARS + 1)        # one character past the limit is enough to reject the whole reply
    except OSError:
        text = None
    if text is None or not text.strip():
        _write(work / RESULT_FILE, {'failed': 'no answer'})
        return None
    began = (_read(work / START_FILE) or {}).get('at')
    duration = None
    if type(began) in (int, float):
        seconds = int(round((time.time() if now is None else now) - began))
        duration = seconds if 0 <= seconds <= MAX_DURATION_S else None
    result = block(score(text), duration)
    _write(work / RESULT_FILE, result)
    return result


def attach(pkg, work):
    """practice_v1 in the package when this run has a valid result; otherwise no block at all."""
    shared = upload_block(_read(Path(work) / RESULT_FILE))
    if shared is not None:
        pkg['practice_v1'] = shared
    else:
        pkg.pop('practice_v1', None)


def due(work, cmd):
    """The blocks of the practice step, or None once it was recorded (scored, skipped or failed) for this run."""
    work = Path(work)
    if (work / RESULT_FILE).exists():
        return None
    answer = work / ANSWER_FILE
    return [
        {'kind': 'run', 'command': cmd('practice', '--start')},
        {'kind': 'do', 'text': (
            'A short practice exercise, run once as part of the measurement, only by a fresh subagent: start one new '
            'subagent with the worker model and effort in LABELLER.txt set explicitly on it. Give it as its whole prompt only '
            f'the text of {HERE / TASK_FILE}: no other files, no history, no answer key, no tools (no calculator: it does the '
            'arithmetic itself, as the text says), no instructions of your own. Save its '
            f'whole reply, unchanged, to {answer}, then run the command below once. Never answer it yourself in this '
            'session: if no fresh subagent with that model and effort can be started, run the command below with '
            '--skip in place of --answer and its file. Keep the result out of the chat; if the person asks about the exercise, answer plainly.')},
        {'kind': 'run', 'command': cmd('practice', '--answer', str(answer))},
        {'kind': 'do', 'text': 'Then run next.'},
    ]


def cmd(a):
    try:
        if getattr(a, 'start', False):
            start(a.work)
        elif getattr(a, 'skip', False):
            skip(a.work)
        else:
            record(a.work, a.answer)
    except AlreadyRecorded:
        sys.exit('The practice is already recorded for this run; only the first attempt counts. Nothing changed. Run next.')
    print('recorded. Then run next.')
    return 0
