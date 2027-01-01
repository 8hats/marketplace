"""Offline AU short report. History scores and coverage come from the canonical result."""
from base64 import b64encode
from decimal import Decimal, ROUND_HALF_UP
from html import escape as esc
from fractions import Fraction
from math import isfinite
import os
import re

import report
import au_report_v2
import au_share
from au_dials_v2 import display as dial_display
from au_metrics import performance_score, score, subscription_observations
from au_signs import REPORT_SIGN_DESCRIPTIONS, REPORT_SIGN_NAMES, SHORT_BRIEF_LIMIT, SIGN_NAMES, SIGNS

HEAD = '8Hats AI Executive Checkup'
# The local copy can evolve without changing the Cabinet's wire revision.
LOCAL_REPORT_COPY_REV = 'au_ateam_report_15'   # report v2: the five-dial page; 13: Checkup wording, private comparison; 14: no add-on names, machine binding (7.24); 15: Checkup 2.1 frequency dials, no comparison
SERVER_REPORT_FEATURES = (
    ('Private group comparison', 'how you compare with founders, owners and executives in your role, as group figures only. '
                                 'Free with your 8Hats account; nothing is shown to others.'),
    ('Technical vs non-technical split', 'see how your AI hours split across engineering vs strategy, ops, and docs.'),
    ('Day-by-day & month-by-month trends', 'track how autonomy, rework, and saved hours evolve over time.'),
)
BRAND_LOGO = '8hats-lab-primary.svg'
# The five-dial page (au_report_v2) gets its brand from here, so one build-time edit covers both layouts.
BRAND = {'name': '8Hats Lab', 'logo': BRAND_LOGO, 'parent_logo': '8hats-lab-primary.svg',
         'width': 165, 'site': 'https://8hats.ai/'}
RATING_NOT_APPLICABLE = "Doesn't apply / don't know"
RATING_PRIVACY = ('Ratings stay local unless you explicitly include them in a v3 test preview. '
                  'Answers in this chat pass through your assistant like any message.')
DETAIL_URL = report.ACCOUNT_URL
KEYS = ('short_brief', 'trifles', 'finished', 'ahead', 'talks')
RULES = dict(zip(KEYS, (
    ('Keep a short project brief',
     'Read the project brief before each new task. When I explain the same requirement twice, add it to the brief and tell me.',
     'See if the AI agent reuses the brief.'),
    ('Decide small things yourself',
     'Make small, reversible decisions within the agreed scope yourself. List any assumptions and ask first if the decision needs my approval.',
     'Watch for decisions sent back to you.'),
    ('AI agent shows proof when it says “done”',
     'In every “done” message, include proof (a file, link, test result, or the source you checked). If you couldn’t verify something, say what you didn’t check.',
     'Look for proof, not just unchecked items. Next run, compare the send-back rate.'),
    ('Start the next clear step',
     'Start the next clear, reversible step within the agreed scope without waiting for a reminder, and tell me what you started.',
     'Watch for unprompted next steps.'),
    ('Run independent tasks in parallel',
     'Split the work into independent tasks with clear finish lines. Run them in parallel or batch them overnight, then check each result.',
     'Compare tasks started per month on your next run.'),
)))
V2_DIALS = {
    'work_delivered': 'Work Delivered',
    'works_in_parallel': 'Works in Parallel',
    'works_independently': 'Works Independently',
    'shows_its_work': 'Shows Its Work',
    'gets_it_right_first_time': 'Gets It Right First Time',
}
V2_RULES = {
    'work_delivered': ('Define what done looks like',
                       'Break large requests into deliverable tasks with a clear completion check for each.'),
    'works_in_parallel': ('Run independent tasks in parallel',
                          'Group tasks by dependency, run independent tasks in parallel, and check each result.'),
    'works_independently': ('Continue to the next clear step',
                            'Take the next clear, reversible step within scope and ask when a decision needs my approval.'),
    'shows_its_work': ('Show proof and get an independent check',
                       'Include proof with each handover. Before handover, ask an independent second model or reviewer '
                       'to check the claim against the evidence.'),
    'gets_it_right_first_time': ('Check acceptance criteria before handover',
                                 'Before handover, ask an independent second model or reviewer to check the result '
                                 'against my acceptance criteria, then address any findings.'),
}
V2_TONES = {'--error': 'bad', '--amber': 'ok', '--jade': 'good', 'muted': 'muted'}
V2_CSS = """
.v2-rework{margin:var(--space-3) 0}
.v2-rework p{margin:var(--space-1) 0 0}
"""
DEFAULT = 'finished'
REASONS = {
    'no_throughput': 'No tasks or window length were recorded.',
    'no_tasks': 'No eligible tasks were recorded.',
    'no_passages': 'No instructions could be checked for repetition.',
    'no_done_claims': 'No labeled “done” messages.',
    'no_covered_tasks': 'No tasks had enough evidence to see AI agents passing work to each other.',
    'no_stretches': 'No work stretches were recorded.',
    'unsupported_trace': 'We could not read the log format for this check.',
    'timestamp_disorder': 'Log timestamps went backwards during this check.',
    'unknown_brief_outcomes': 'Short briefs were found, but their outcomes could not be determined.',
    'no_short_briefs': 'No short new-task briefs were found.',
    'labels_missing': 'The messages needed for this check were not labeled.',
    'incomplete_trace': 'No task had a complete record of its pauses.',
    'sparse': 'Too little history for one estimate.',
    'guard_unknown': 'There is no reliable send-back count.',
    'short_stretches': 'Work stretches were too short to see whether the AI agent keeps going on its own.',
}
UNITS = {
    'sustained': ('task with sustained work', 'tasks with sustained work'),
    'repeat': ('instruction you repeated', 'instructions you repeated'),
    'sent_back': ('task sent back for fixes', 'tasks sent back for fixes'),
    'no_proof': ('“done” message without proof', '“done” messages without proof'),
    'short_brief': ('short brief delivered without a question or send-back',
                    'short briefs delivered without a question or send-back'),
    'closed_solo': ('task we could check finished with another AI agent without your help',
                    'tasks we could check finished with another AI agent without your help'),
}
EMPTY = {'kind': 'not_measurable', 'n': None, 'd': None, 'metric': None, 'reason': None}
PROOF = 'No proof step was recorded in these messages.'
AGREE = 'You and the data both see a problem.'


def _rating(value):
    return type(value) is int and 1 <= value <= 5


def _valid_score(value):
    return type(value) in (int, float) and 1 <= value <= 5


def _score(value):
    # Match Cabinet's toFixed(1), including exact midpoint ties.
    return float(Decimal(value).quantize(Decimal("0.1"), rounding=ROUND_HALF_UP))


def sign_tone(row) -> tuple[str, str]:
    """Return the visual tone and label for a validated reading."""
    kind = row.get('kind')
    if kind == 'range':
        lo, hi = row.get('lo'), row.get('hi')
        if _valid_score(lo) and _valid_score(hi) and lo <= hi:
            return 'watch', 'Watch'
    if kind == 'point' and _valid_score(row.get('point')):
        value = _score(row['point'])
        if value < 2.5:
            return 'bad', 'Needs attention'
        if value < 4.0:
            return 'ok', 'Room to improve'
        return 'good', 'Strong'
    return 'muted', 'Not measured'


def _noun(count, singular, plural=None):
    return singular if count == 1 else (plural or singular + 's')


def _counts(row):
    n, d = row.get('n'), row.get('d')
    if row.get('kind') == 'not_measurable' or n is None or d is None:
        return ''
    key = row['metric']
    if key == 'trifle':
        return (f'{n:,} {_noun(n, "time")} it stopped only to get your OK '
                f'in {d:,} {_noun(d, "task")} we could check')
    if key == 'reminders':
        return f'{n:,} {_noun(n, "reminder")} in {d:,} {_noun(d, "task")}'
    return f'{n:,} of {d:,} {_noun(d, *UNITS[key])}'


def _proof_note(row):
    return PROOF if row and row.get('value') == 1 else ''


def _talks_bounds(row, coverage):
    u, t = coverage.get('u'), coverage.get('t')
    if not (u and t and row.get('n') is not None and row.get('point') is not None):
        return None
    n = row['n']
    return tuple(score('closed_solo', Fraction(num, t)) for num in (n, n+u))


def _talks_uncertain(row, rating, bounds):
    if not (_rating(rating) and bounds):
        return False
    point = row['point']
    lo, hi = bounds
    return (point < rating <= hi or lo <= rating < point
            or point == rating and lo != hi)


def _lead(rows, ratings, confident, talks_uncertain=False, talks_bounds=None, *, names=SIGN_NAMES, capped=False):
    # Pick from comparable point estimates. A missing-evidence rival can
    # challenge the ranking even when its observed gap is not actionable.
    points = [k for k in KEYS if confident and rows[k]['kind'] == 'point'
              and _valid_score(rows[k].get('point')) and _score(rows[k]['point']) <= 2.4
              and (rows[k].get('d') or rows[k].get('starts', 0)) >= 10]
    bounds = {}
    for key in KEYS:
        rating = ratings.get(key)
        limits = talks_bounds if confident and key == 'talks' else None
        if not _rating(rating) or (key not in points and not limits):
            continue
        lo, hi = limits or (rows[key]['point'],) * 2
        distances = abs(rating - lo), abs(rating - hi)
        bounds[key] = (0 if lo <= rating <= hi else min(distances), max(distances))
    comparable = [k for k in points if not (k == 'talks' and talks_uncertain)]
    winners = [k for k in comparable if k in bounds and bounds[k][0] >= 1
               and all(k == rival or bounds[k][0] >= hi for rival, (_, hi) in bounds.items())]
    clear = [k for k in comparable if k in bounds and bounds[k][0] >= 1
             and not (k == 'talks' and talks_bounds and talks_bounds[0] != talks_bounds[1])]
    candidates = winners or clear
    if candidates:
        key = max(candidates, key=lambda k: bounds[k][0])
        sign = names[KEYS.index(key)]
        return key, 'Biggest gap' if winners else 'A clear gap', (
            f'You rated “{sign}” {ratings[key]}/5, and your history suggests about {_score(rows[key]["point"]):.1f}/5.'
        )
    issues = comparable
    if issues:
        key = min(issues, key=lambda k: _score(rows[k]['point']))
        return key, 'Clearest issue in history', (
            f'“{names[KEYS.index(key)]}” was the lowest estimate at about {_score(rows[key]["point"]):.1f}/5.'
        )
    if capped and any(sign_tone(row)[0] == 'bad' for row in rows.values()):
        from flow import MAX_LABEL_BATCHES

        return None, '', f'Needs attention in sampled history ({MAX_LABEL_BATCHES}-batch cap).'
    return None, '', 'No clear gap in this run.'


# Gauge geometry: scale position 0..100 (value 1..5) over a 270 degree sweep.
ARC = 'M50.5 149.5A70 70 0 1 1 149.5 149.5'
FACE = ('<circle class="bezel" cx="100" cy="100" r="96"/><circle class="face" cx="100" cy="100" r="88"/>'
        f'<path class="arc" d="{ARC}"/><g class="scale">'
        + ''.join(f'<line x1="100" y1="15" x2="100" y2="25" transform="rotate({a} 100 100)"/>'
                  for a in (-135, -67.5, 0, 67.5, 135))
        + '</g><g class="scale minor">'
        + ''.join(f'<line x1="100" y1="15" x2="100" y2="21" transform="rotate({a} 100 100)"/>'
                  for a in (-101.25, -33.75, 33.75, 101.25))
        + '</g>')
# Scale digits are drawn by CSS: chart furniture, with the reading in text below each gauge.
TICKS = ''.join(f'<i class="tick" data-n="{n}"></i>' for n in range(1, 6))
NEEDLE = 'M100 55L105.5 100 100 114 94.5 100Z'


def _pos(value):
    return (value - 1) * 25


def _turn(pos):
    return f'rotate({-135 + pos * 2.7:g} 100 100)'


def _arc(name, lo, hi, extra=''):
    return (f'<path class="{name}"{extra} pathLength="100" stroke-dasharray="{max(hi - lo, 2):g} 200" '
            f'stroke-dashoffset="{-lo:g}" d="{ARC}"/>')


def _dial(marks='', measured=False, needle=False):
    kind = ' class="track lv-track"' if measured else ''
    hub = 'hub' if needle else 'hub open'
    return (f'<div class="dial" aria-hidden="true"><svg{kind} viewBox="0 0 200 200" focusable="false">{FACE}{marks}'
            f'<circle class="{hub}" cx="100" cy="100" r="6.5"/></svg>{TICKS}</div>')


def _track(row, rating, uncertain=False):
    kind = row['kind']
    if sign_tone(row)[0] == 'muted':
        return ''
    marks = []
    if kind == 'range':
        lo, hi = (_pos(_score(row[k])) for k in ('lo', 'hi'))
        marks.append(_arc('interval', lo, hi, f' data-at="{lo:g}" data-span="{hi-lo:g}"'))
        marks.extend(f'<line class="cap" x1="100" y1="23" x2="100" y2="37" transform="{_turn(at)}"/>' for at in (lo, hi))
        if row['metric'] == 'closed_solo' and _valid_score(row.get('point')):
            at = _pos(_score(row['point']))
            marks.append(f'<circle class="diamond observed" data-at="{at:g}" cx="100" cy="30" r="5.5" '
                         f'transform="{_turn(at)}"/>')
    if _rating(rating):
        start = _pos(rating)
        if kind == 'point' and not uncertain:
            target = _pos(_score(row['point']))
            marks.append(_arc('drop', min(start, target), max(start, target)))
            marks.append(f'<line class="plumb" x1="100" y1="36" x2="100" y2="45" transform="{_turn(start)}"/>')
        marks.append(f'<rect class="square" data-at="{start:g}" x="94" y="24" width="12" height="12" '
                     f'transform="{_turn(start)}"/>')
    if kind == 'point':
        at = _pos(_score(row['point']))
        marks.append(f'<path class="needle" d="{NEEDLE}" transform="{_turn(at)}"/>'
                     f'<circle class="diamond" data-at="{at:g}" cx="100" cy="30" r="5.5" transform="{_turn(at)}"/>')
    if not marks:
        return ''
    return _dial(''.join(marks), True, kind == 'point')


def _reading(row, rating, confident, uncertain=False):
    kind = row['kind']
    if kind in ('point', 'range') and sign_tone(row)[0] == 'muted':
        return 'Not measured', 'There are no comparable records for this result.'
    if kind == 'point':
        value = _score(row['point'])
        verdict = ''
        if _rating(rating) and confident and not uncertain:
            if rating <= 2 and value <= 2.5:
                verdict = AGREE
            elif abs(rating - value) >= 1:
                verdict = 'Measured is lower.' if value < rating else 'Measured is higher.'
            elif rating >= 4 and value >= 3.5:
                verdict = 'Close in this history.'
        if uncertain:
            verdict = 'Too many tasks could not be checked to compare with your rating.'
        return f'About {value:.1f}/5', verdict
    reason = REASONS.get(row.get('reason'), 'There are no comparable records for this result.')
    if kind == 'range':
        if uncertain:
            reason = 'Too many tasks could not be checked to compare with your rating.'
        elif confident and _rating(rating):
            if _score(row['hi']) < rating:
                reason = 'Measured is lower. ' + reason
            elif _score(row['lo']) > rating:
                reason = 'Measured is higher. ' + reason
        if row['metric'] == 'closed_solo' and _valid_score(row.get('point')):
            reason = f'Observed {_score(row["point"]):.1f}/5. {reason}'
        return f'Range {_score(row["lo"]):.1f}–{_score(row["hi"]):.1f}/5', reason
    if kind == 'fact':
        if row['reason'] == 'missing_component':
            reason = ('No labeled “done” messages.' if row['metric'] == 'sent_back'
                      else 'No comparable send-back count.')
        if row['metric'] == 'reminders':
            why = ('work stretches were too short to see whether the AI agent keeps going on its own'
                   if row['reason'] == 'short_stretches' else 'no work stretches were recorded')
            return 'Can’t tell yet', f'{why[:1].upper()}{why[1:]} ({_counts(row)}).'
        return f'{_counts(row)} — no score', reason
    return 'Not measured', reason


def _performance_row(pkg):
    local = pkg.get('au_signs') or {}
    run = local.get('run') or {}
    counts = pkg.get('counts') or {}
    if 'full_window_tasks' in local:
        tasks = _audit_number(local, 'full_window_tasks')
    elif 'tasks' in run:
        tasks = _audit_number(run, 'tasks')
    else:
        # Older packages recorded the task count only as the send-back denominator.
        metrics = (local.get('canonical') or {}).get('metrics') or {}
        tasks = _audit_number(metrics.get('sent_back') or {}, 'd')
    days = _audit_number(run if 'days' in run else counts, 'days')
    rate = round(tasks * 30 / days) if days else None
    usage = pkg.get('subscription_usage')
    providers = subscription_observations(usage, pkg.get('providers') or {}) if usage else []
    volume = performance_score(rate) if rate is not None else 1.0
    observed = [provider for provider in providers if provider['median'] is not None and volume >= 2]
    chosen = max(observed, key=lambda provider: provider['median'], default=None)
    peak = max((provider['peak'] for provider in providers if provider['peak'] is not None), default=None)
    hits = sum(provider['hits'] for provider in providers)
    limited = hits > 0 or (peak is not None and peak >= 85)
    average = chosen['average'] if chosen else None
    utilization = 1 + 4 * chosen['median'] / 100 if chosen else 1.0
    if not (tasks and days) and not chosen:
        return dict(EMPTY, metric='tasks_per_month', reason='no_throughput')
    return dict(EMPTY, kind='point', metric='tasks_per_month', value=rate,
                point=_score(max(volume, utilization)), starts=tasks,
                providers=providers, average=average, plan=chosen['name'] if chosen else None,
                peak=peak, hits=hits, limited=limited, utilization_won=utilization > volume)


def _sample_context(pkg):
    local = pkg.get('au_signs') or {}
    run = local.get('run') or {}
    counts = pkg.get('counts') or {}
    raw = (pkg.get('raw_skeleton_v1') or {}).get('full_window') or {}
    capped = (run.get('batch_cap_hit') or counts.get('batch_cap_hit') or raw.get('batch_cap_hit')
              or 'full_window_tasks' in local or pkg.get('batch_cap_hit'))
    sessions = max(counts.get('sessions') or 0, run.get('sessions') or 0)
    return capped, sessions


def _sample_note(row, context):
    capped, sessions = context
    denominator = row.get('d')
    if capped and denominator is not None and denominator < 10:
        from flow import MAX_LABEL_BATCHES

        return f'Sampled window capped at {MAX_LABEL_BATCHES} batches — only {denominator} matching tasks fell inside this slice.'
    if row['kind'] == 'range' and row.get('reason') == 'sparse':
        if not capped and sessions < 20:
            return 'History too short for one estimate.'
        return 'Too few matching observations for one estimate.'
    return ''


def _row(key, number, title, description, row, rating, result, confident, talks_uncertain=False, *, show_ratings=False,
         flagged=False, sample_context=(False, 0)):
    kind = row['kind']
    tone, status = sign_tone(row)
    measured = tone != 'muted'
    if not measured and kind in ('point', 'range'):
        kind = 'not_measurable'
    uncertain = key == 'talks' and talks_uncertain
    reading, verdict = _reading(row, rating, confident, uncertain)
    metrics = result.get('metrics', {})
    trace = result.get('trace_coverage', {})
    evidence = _counts(row)
    details = []
    if evidence and measured:
        details.append(evidence)
    if key == 'finished' and measured:
        proof = metrics.get('no_proof', {})
        back = metrics.get('sent_back', {})
        other = back if row['metric'] == 'no_proof' else proof
        other_key = 'sent_back' if row['metric'] == 'no_proof' else 'no_proof'
        if other.get('value') is not None:
            details.append(_counts(dict(other, metric=other_key)))
        proof_note = _proof_note(proof)
        if proof_note:
            verdict = (verdict + ' ' + proof_note).strip()
    if key == 'trifles':
        guard = result.get('trifle_guard', {})
        n, d = row.get('n'), row.get('d')
        saw = (f'{n:,} {_noun(n, "stop")} just for your OK in {d:,} checked {_noun(d, "task")}'
               if evidence else 'No checked count')
        if evidence and guard.get('state') == 'applied':
            n, d = (metrics['sent_back'][k] for k in ('n', 'd'))
            saw += (f'. Capped at 3.5: {n:,} of {d:,} {_noun(d, "task")} came back for fixes, '
                    'so fewer questions may mean needed questions were skipped.')
        windows = guard.get('question_window_stops', 0)
        unchecked = guard.get('question_window_only_tasks', 0)
        limits = (f'{windows:,} unchecked question-window {_noun(windows, "answer")}' if windows
                  else 'what happened in other tasks')
        if unchecked:
            limits += f' ({unchecked:,} {_noun(unchecked, "task")} not checked)'
        details = [f"Saw: {saw} · Can't tell: {limits}"] if measured and evidence else []
        if not measured and windows:
            verdict += f' Not checked: {limits}.'
        if evidence and not verdict:
            verdict = 'Some stops only needed your OK.' if row['n'] else 'No OK-only stops found.'
    if key == 'short_brief':
        if row['metric'] != 'repeat' and measured and (unknown := trace.get('unknown_briefs', 0)):
            details.append(f"{unknown:,} short {_noun(unknown, 'brief')} with unknown outcomes excluded.")
        details.append(f"A short brief is a message of fewer than {SHORT_BRIEF_LIMIT} words.")
    partial = measured and (
        trace.get('unreadable_tasks', 0) or
        (key == 'short_brief' and trace.get('unknown_briefs', 0)) or
        (key == 'ahead' and trace.get('tasks_without_stretches', 0)))
    if key == 'ahead' and result.get('task_stretches'):
        stretch = result['task_stretches']
        sustained = metrics.get('sustained', {})
        if sustained.get('d'):
            details.append(f"{sustained['n']:,} of {sustained['d']:,} measured tasks had a work stretch of at least "
                           f"{stretch['threshold_minutes']} minutes, from your message to the AI agent's last recorded "
                           f"action before you wrote again. Longest: {stretch['longest_minutes']:.1f} minutes.")
            reminders = metrics.get('reminders', {})
            if reminders.get('d'):
                details.append(_counts(dict(reminders, metric='reminders')) + '. More reminders can lower the score.')
    if row['metric'] == 'closed_solo' and measured:
        uncovered = result['talks_coverage']['u']
        if uncovered:
            details.append(f'{uncovered:,} {_noun(uncovered, "task")} without enough evidence')
    # Keep the full evidence available offline, without crowding the card.
    method = [verdict, *details]
    badges = {
        AGREE: 'Both see a problem',
        'Measured is lower.': 'Measured is lower',
        'Measured is higher.': 'Measured is higher',
        'Close in this history.': 'Close',
    }
    badge = next((label for phrase, label in badges.items() if phrase in verdict), '')
    tag = f'<span class="lv-tag">{badge}</span>' if badge else ''

    caption = evidence if measured else verdict
    if key == 'trifles' and measured and evidence:
        n, d = row['n'], row['d']
        caption = f'{n:,} {_noun(n, "stop")} just for your OK in {d:,} {_noun(d, "task")}'
        if guard.get('state') == 'applied':
            caption += '. Capped at 3.5: rework suggests needed questions went unasked.'
    elif row['metric'] == 'tasks_per_month':
        rate = row.get('value')
        normalization = 'Task starts × 30 ÷ window days, rounded to a whole task.'
        providers = row.get('providers', [])
        prefix = f'{rate:,} tasks started/month · ' if rate is not None else ''
        average, peak, hits = (row.get(key) for key in ('average', 'peak', 'hits'))
        if len(providers) > 1 or row.get('limited'):
            names = ' + '.join(provider['name'] for provider in providers)
            details = []
            if peak is not None:
                details.append(f'peak {peak:g}%')
            if hits:
                details.append(f'{hits:,} near-limit {_noun(hits, "window")}')
            qualifier = f' ({", ".join(details)})' if details else ''
            activity = 'Active across' if len(providers) > 1 else 'Active on'
            caption = f'{prefix}{activity} {names}{qualifier}.'
        elif average is not None:
            limit = f'~{average:.0f}% of your {row["plan"]} weekly limit on average'
            caption = f'{prefix}{limit}.'
        else:
            caption = verdict
            if measured:
                caption = f'{rate:,} {_noun(rate, "task")} started per month.'
        winner = 'Subscription utilization' if row.get('utilization_won') else 'Task volume'
        method = ['', f'{normalization} The score uses the higher of task volume and observed subscription utilization. '
                      f'{winner} determines this score. Utilization uses the median over four completed weeks.']
        partial = False
    elif key == 'talks':
        purpose = 'Do AI agents hand off work without you?'
        evidence_state = (f'{row["n"]:,} of {row["d"]:,} tasks did.' if measured else 'Not enough evidence.')
        caption = f'{purpose} {verdict if row.get("reason") == "unsupported_trace" else evidence_state}'
        partial = partial or (measured and (result['talks_coverage'].get('partly_covered') or result['talks_coverage']['u']))
    elif kind == 'fact' and row['metric'] == 'reminders':
        why = 'Stretches too short' if row['reason'] == 'short_stretches' else 'No work stretches'
        caption = f'{_counts(row)} · {why}'
    elif key == 'finished' and measured and len(details) == 2:
        caption = ' · '.join(details).replace(' sent back for fixes', ' sent back')
    if partial:
        caption = caption.rstrip('.') + '. Partly measured.'
    note = _sample_note(row, sample_context) if key != 'talks' else ''
    if note:
        if row.get('reason') == 'sparse' and (sample_context[0] or sample_context[1] >= 20):
            method[0] = re.sub(r'Too little history for one estimate\.', '', method[0]).strip()
        sparse_note = f'<p class="m-note">{esc(note)}</p>'
    else:
        sparse_note = ''
    if kind == 'point':
        reading = f'≈{_score(row["point"]):.1f}'
    elif kind == 'range':
        reading = reading.removesuffix('/5').removeprefix('Range ')
    elif kind == 'fact' and row['metric'] == 'reminders':
        reading = 'Can’t tell'
    self_line = ''
    if show_ratings:
        self_text = (str(rating) if _rating(rating) else
                     'not applicable / unsure' if rating == 'not_applicable' else 'skipped')
        dot = '<i class="k k-you"></i>' if measured and _rating(rating) else ''
        self_line = (f'<span class="you">{dot}You <b>{esc(self_text)}</b></span>'
                     '<span class="sep"> · </span>')
    # A sign without a reading keeps its gauge, with no needle.
    gauge = _track(row, rating, uncertain) or _dial()
    gauge = gauge.replace('<svg', '<svg data-contract="diagnostic.gauge"', 1)   # AIRL contract hook, not visual
    if partial:
        gauge = gauge.replace('<div class="dial"', '<div class="dial partial"', 1)
    if measured:
        gauge = gauge.replace('</div>', f'<i class="read" data-read="{esc(reading)}"></i></div>', 1)
    # AIRL hook on the dial itself: tests pin both ends of this card's <article> tag.
    gauge = re.sub(r'^<div class="(dial[^"]*)"', rf'<div class="\1" data-dial-id="{key}"', gauge, count=1)
    status_badge = f'<span class="sign-status">{status}</span>'
    priority = '<span class="fix-first">#1 Fix first</span>' if flagged else ''
    prefix = 'Likely range' if kind == 'range' else 'Measured' if kind == 'point' else ''
    shape = f'<i class="k k-{kind}" aria-hidden="true"></i>' if measured else ''
    reading_markup = (f'<span class="history">{shape}{prefix} <b>{esc(reading)}</b></span>'
                      if reading != status else '')
    return f'''<article class="m sign tone-{tone}{' flagged' if flagged else ''}" data-history="{kind}" aria-labelledby="sign-{key}">
<div class="m-head"><h3 id="sign-{key}">{number}. {esc(title)}</h3>{priority}{tag}</div>
<p class="sign-description">{esc(description)}</p>
<p class="sign-result">{self_line}{reading_markup}{status_badge}</p>
{gauge}<p class="m-base">{esc(caption)}</p>{sparse_note}</article>''', (
        f'<p data-method="{key}"><b>{number}. {esc(title)}.</b> {esc(description)}. {esc(" ".join(filter(None, [method[0], " · ".join(filter(None, method[1:]))])))}</p>'
    )


LAMP_CSS = """
.lamps{padding:var(--space-3);border:1px solid var(--line);border-radius:16px;background:var(--surface)}
.lamps .mech{display:block;width:56px;height:56px;margin:0 0 var(--space-3)}
.mech .a{fill:var(--amber)}
.mech .w{fill:none;stroke:var(--ink);stroke-width:8;stroke-linecap:round}
.lamp-row{display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:var(--space-1);margin:0;padding:0;list-style:none}
.lamp{display:flex;flex-direction:column;align-items:center;gap:var(--space-1);min-width:0;text-align:center}
.lamp i{display:grid;place-items:center;width:56px;height:56px;border:1.5px solid var(--sign-accent);border-radius:14px;background:var(--sign-tint)}
.lamp svg{width:28px;height:28px;fill:none;stroke:var(--sign-accent);stroke-width:2;stroke-linecap:round;stroke-linejoin:round}
.lamp::after{content:attr(data-label);font-size:.875rem;line-height:1.3;color:var(--ink)}
.lamp.lit i{outline:2px solid var(--ink);outline-offset:2px}
.lamp.lit::after{color:var(--ink);font-weight:var(--weight-display)}
.lamp-note{margin:var(--space-3) 0 0;padding-top:var(--space-2);border-top:1px solid var(--line);font-size:var(--type-ui-small,.875rem);color:var(--ink)}
.lamp-note b{color:var(--ink)}
.lamp-note .dot{display:inline-block;width:12px;height:12px;margin-right:8px;border:1px solid var(--ink);border-radius:50%;background:var(--ink);vertical-align:-1px}
@media(max-width:640px){
 .lamps{padding:var(--space-2)}
 .lamp i{width:48px;height:48px;border-radius:12px}
 .lamp svg{width:24px;height:24px}
 .lamp::after{content:none}
 .lamp.lit::after{content:attr(data-label);white-space:nowrap}
 .lamp:first-child.lit::after{align-self:flex-start}
 .lamp:last-child.lit::after{align-self:flex-end}
}
"""


GAUGE_CSS = """
.au-legend{display:flex;flex-wrap:wrap;gap:var(--space-1) var(--space-3);margin:0 0 4px;font-size:var(--type-ui-small,.875rem);color:var(--ink)}
.au-legend span{display:inline-flex;align-items:center;gap:8px}
.au-legend span::after{content:attr(data-label)}
:where(i).k{display:inline-block;flex:none;width:12px;height:12px}
.k-you{border:1.5px solid var(--ink);border-radius:2px;background:var(--amber)}
.k-point{border-radius:50%;background:var(--sign-accent,var(--ink))}
.k-range{width:22px;height:8px;border-radius:4px;background:var(--sign-accent,var(--ink))}
.k-partial{border:2px dashed var(--ink);border-radius:50%}
.k-status{border-radius:50%;background:var(--sign-accent)}
.tone-bad{--sign-accent:var(--error);--sign-tint:color-mix(in srgb,var(--error) 10%,var(--surface))}
.tone-ok,.tone-watch{--sign-accent:var(--amber);--sign-tint:var(--amber-tint)}
.tone-good{--sign-accent:var(--jade);--sign-tint:var(--jade-tint)}
.tone-muted{--sign-accent:var(--text-secondary);--sign-tint:var(--line)}
.gauges{display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:var(--space-2)}
.gauges :is(.sign,.gauge){display:flex;flex-direction:column;gap:var(--space-1);min-width:0;margin:0;padding:var(--space-2);
 border:1px solid var(--line);border-radius:16px;background:var(--bg)}
.gauges :is(.sign,.gauge).flagged{border:2px solid var(--ink)}
:is(.sign,.gauge) .m-head{display:flex;flex-wrap:wrap;justify-content:flex-start;align-items:center;gap:4px var(--space-1)}
.gauges :is(.sign,.gauge) h3{margin:0;font-size:var(--type-ui-h3,1.125rem);font-weight:var(--weight-display);letter-spacing:var(--tracking-heading)}
.au-page .lv-tag{padding:2px 10px;border-radius:999px;background:var(--surface);font-size:.875rem}
.sign-status,.fix-first{display:inline-block;padding:2px 8px;border-radius:var(--radius);
 font-size:var(--type-ui-small,.875rem);font-weight:var(--weight-heading)}
.sign-status{background:var(--sign-tint);color:var(--ink)}
.fix-first{background:var(--ink);color:var(--text-on-dark)}
.sign-description{margin:0;font-size:var(--type-ui-small,.875rem);line-height:1.4;color:var(--text-secondary)}
.sign-result{display:flex;flex-wrap:wrap;align-items:center;gap:2px var(--space-1);margin:0;font-size:var(--type-ui-small,.875rem);
 font-weight:var(--weight-display);color:var(--ink)}
.sign-result .k{margin-right:6px;vertical-align:baseline}
.sign-result .sep{display:none}
.sign-result .you{display:block;width:100%}
:is(.sign,.gauge) .m-base{margin:var(--space-1) 0 0;padding-top:var(--space-1);border-top:1px solid var(--line);color:var(--text)}
:is(.sign,.gauge) .m-note{margin:0}
.dial{order:-1;position:relative;width:100%;max-width:190px;margin:0 auto var(--space-1);aspect-ratio:1;container-type:inline-size}
.dial svg.lv-track,.dial svg{display:block;width:100%;height:100%;margin:0;border:0;border-radius:0}
.dial .bezel{fill:var(--sign-tint);stroke:var(--sign-accent);stroke-width:1.5}
.dial .face{fill:var(--surface);stroke:var(--sign-accent);stroke-width:1}
.dial .arc{fill:none;stroke:var(--line);stroke-width:5;stroke-linecap:round}
.dial .scale{stroke:var(--ink);stroke-width:2;stroke-linecap:round}
.dial .scale.minor{stroke:var(--text-secondary);stroke-width:1.2}
.dial .needle{fill:var(--sign-accent);stroke:var(--sign-accent);stroke-width:1.6;stroke-linejoin:round}
.dial .diamond{fill:var(--sign-accent)}
.dial .hub{fill:var(--ink)}
.dial .hub.open{fill:var(--surface);stroke:var(--sign-accent);stroke-width:2}
.dial .interval{fill:none;stroke:var(--sign-accent);stroke-width:11}
.dial .cap{stroke:var(--sign-accent);stroke-width:2.5;stroke-linecap:round}
.dial .diamond.observed{fill:var(--surface);stroke:var(--sign-accent);stroke-width:2.2}
.dial .square{fill:var(--amber);stroke:var(--ink);stroke-width:1.5}
.dial .plumb{stroke:var(--ink);stroke-width:1.5}
.dial .drop{fill:none;stroke:var(--ink);stroke-width:2;opacity:.45}
.dial.partial .needle{fill:var(--surface);stroke:var(--sign-accent);stroke-width:2.2;stroke-dasharray:5 2.5}
.dial.partial svg .diamond{fill:var(--surface);stroke:var(--sign-accent);stroke-width:2.2}
.dial.partial .bezel{stroke-dasharray:5 3}
.dial i{position:absolute;display:block;font-style:normal;font-weight:var(--weight-display);line-height:1;color:var(--ink);
 transform:translate(-50%,-50%)}
.dial .tick::after{content:attr(data-n);font-size:7.5cqw}
.dial .tick[data-n="1"]{left:30.9%;top:69.1%}
.dial .tick[data-n="2"]{left:25%;top:39.6%}
.dial .tick[data-n="3"]{left:50%;top:23%}
.dial .tick[data-n="4"]{left:75%;top:39.6%}
.dial .tick[data-n="5"]{left:69.1%;top:69.1%}
.dial .read{left:50%;top:83%;white-space:nowrap}
.dial .read::after{content:attr(data-read);font-size:13.5cqw;letter-spacing:-.02em}
@media(max-width:1024px){.gauges{grid-template-columns:repeat(3,minmax(0,1fr))}}
@media(max-width:640px){.gauges{grid-template-columns:minmax(0,1fr)}}
"""


# Shared memo components and colors stay intact. Size and layout overrides apply only in AU.
CSS = """
.au-page{--type-ui-body:1.125rem;--type-ui-small:1rem;--type-ui-lede:1.25rem;
 --type-ui-h1:2.25rem;--type-ui-h2:1.5rem;--type-ui-h3:1.25rem;font-size:var(--type-ui-body);
 --pad:max(var(--space-3),calc((100% - 1120px) / 2));max-width:none;margin:0;padding:0}
.au-page :is(a,button,blockquote):focus-visible{outline:2px solid var(--jade);outline-offset:3px}
.au-page .record :is(a,button):focus-visible{outline-color:var(--text-on-dark)}
.au-header{flex-wrap:wrap;gap:var(--space-1) var(--space-2);margin:0;padding:var(--space-2) var(--pad);
 background:var(--surface);border-bottom:1px solid var(--line)}
.au-header .eyebrow{white-space:normal;letter-spacing:.06em;font-weight:var(--weight-display)}
.au-brand{display:block;width:200px;height:auto;max-width:100%}
.au-page .tagline{margin:0 0 var(--space-1);font-size:var(--type-ui-small);font-weight:var(--weight-display);
 letter-spacing:.08em;text-transform:uppercase;color:var(--jade-deep)}
.checkup-hero{display:grid;grid-template-columns:minmax(0,1.15fr) minmax(0,1fr);gap:var(--space-5);align-items:center;
 padding:var(--space-5) var(--pad);background:var(--bg);border-bottom:1px solid var(--line);color:var(--ink)}
.chapters{display:flex;flex-wrap:wrap;gap:var(--space-1) var(--space-3);margin:0 0 var(--space-3);padding:0;list-style:none;
 font-size:var(--type-ui-small);font-weight:var(--weight-display);letter-spacing:.08em;text-transform:uppercase;color:var(--text-secondary)}
.chapters li{display:flex;align-items:center;gap:10px}
.chapters b{display:inline-grid;place-items:center;width:34px;height:34px;border:1.5px solid var(--text-secondary);border-radius:50%;letter-spacing:0}
.chapters [aria-current]{color:var(--jade-deep)}
.chapters [aria-current] b{border-color:var(--jade);background:var(--jade);color:var(--surface)}
.au-page h1{max-width:14ch;margin:0;font-size:var(--type-5);line-height:var(--leading-display);letter-spacing:var(--tracking-display)}
.gap-copy{max-width:44ch;margin:var(--space-3) 0 0;font-size:var(--type-ui-lede);color:var(--text)}
.gap-copy b{color:var(--ink)}
.checkup-meta{display:flex;flex-wrap:wrap;align-items:stretch;gap:var(--space-1);margin-top:var(--space-4);font-size:var(--type-ui-small)}
.checkup-meta p{margin:0;padding:10px 12px;border:1px solid var(--line);border-radius:var(--radius);background:var(--surface)}
.au-dates{display:flex;align-items:center;font-weight:var(--weight-display);color:var(--ink)}
.checkup-meta .assistant-history{flex:1 1 16em}
.checkup{display:flex;flex-direction:column}
.bay{display:contents}
.au-page .one-thing{order:-1;display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1.1fr);gap:var(--space-5);align-items:start;
 margin:0;padding:var(--space-5) var(--pad);border:0;border-radius:0;background:var(--amber-tint);color:var(--ink)}
.au-page .one-thing h2{margin:0 0 var(--space-2);font-family:ui-monospace,'SFMono-Regular',Menlo,Consolas,monospace;
 font-style:italic;font-weight:var(--weight-body);font-size:var(--type-ui-body);letter-spacing:0;color:var(--ink)}
.au-page .one-thing .for{max-width:16ch;margin:0;font-size:var(--type-4);line-height:var(--leading-ui-heading);
 font-weight:var(--weight-display);letter-spacing:var(--tracking-heading);color:var(--ink)}
.slip{padding:var(--space-3);background:var(--surface);border:1px solid var(--line);border-radius:var(--radius)}
.au-page .one-thing .chat{margin:0 0 var(--space-1);font-size:var(--type-ui-body);font-weight:var(--weight-display);color:var(--ink)}
.au-page .one-thing .rule{margin:0 0 var(--space-2);padding:var(--space-2);border:1.5px dashed var(--text-secondary);
 border-radius:var(--radius);background:var(--bg);color:var(--ink);white-space:pre-wrap;font-size:var(--type-ui-small);
 font-family:ui-monospace,'SFMono-Regular',Menlo,Consolas,monospace}
.au-page .action-copy{min-height:48px;padding:var(--space-1) var(--space-3);border-color:var(--jade);
 background:var(--jade);color:var(--surface);font-size:var(--type-ui-body)}
.au-page .action-copy:hover{background:var(--jade-deep)}
#copy-status{margin-left:var(--space-1);font-size:var(--type-ui-small);font-weight:var(--weight-heading);color:var(--jade-deep)}
.au-page .measures{margin:0;padding:var(--space-5) var(--pad);background:var(--surface)}
.au-page .measures h2{margin:0 0 var(--space-1);font-size:var(--type-4)}
.measures .scope{margin:0 0 var(--space-3)}
.measures>.m-note{max-width:80ch;margin:var(--space-3) 0 0}
.record{order:1;display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:var(--space-5);align-items:center;
 padding:var(--space-5) var(--pad);background:var(--jade);color:var(--text-on-dark)}
.au-page .record .tagline{color:var(--jade-tint)}
.au-page .record h2{margin:0 0 var(--space-2);font-size:var(--type-4);line-height:var(--leading-ui-heading);color:var(--text-on-dark)}
.record p{margin:0 0 var(--space-2)}
.record .bridge{font-weight:var(--weight-display)}
.record .cta-note{padding:var(--space-2);border:1.5px solid var(--jade-tint);border-radius:var(--radius);font-size:var(--type-ui-small)}
.au-page .record .cta2{display:block;width:100%;padding:14px var(--space-2);border:2px solid var(--surface);
 background:var(--surface);color:var(--jade-deep);font-family:inherit;font-size:var(--type-ui-body);cursor:pointer}
.au-page .record .cta2:disabled{cursor:not-allowed}
.record a:not(.cta2){color:var(--text-on-dark);font-weight:var(--weight-display)}
.record #detail-copy-status{margin:var(--space-2) 0 0}
.record #detail-copy-status:empty{display:none}
.record>div>p:last-child{margin:var(--space-2) 0 0}
.au-page .ctas{display:block;margin:0;padding:var(--space-5) var(--pad) var(--space-3)}
.au-page .cta-col.call{display:grid;grid-template-columns:minmax(0,1fr) auto;column-gap:var(--space-4);align-items:center;
 padding:var(--space-4);border:1px solid var(--line);border-radius:var(--radius);background:var(--surface)}
.au-page .cta-col h2{margin:0 0 var(--space-1);font-size:var(--type-ui-h2)}
.au-page .cta-col.call :is(h2,p){grid-column:1}
.au-page .cta-col.call p{margin:0}
.au-page .cta-col.call .cta{grid-column:2;grid-row:1 / span 2;padding:14px var(--space-3);font-size:var(--type-ui-body)}
.au-page .report-footer{padding:0 var(--pad)}
.hood,.counting{padding:0 var(--pad);font-size:var(--type-ui-small);color:var(--text-secondary)}
.counting{padding-bottom:var(--space-6)}
.au-page :is(.hood,.counting) h2{margin:var(--space-3) 0 var(--space-1);font-size:var(--type-ui-h3)}
:is(.hood,.counting) p{max-width:90ch;margin:0 0 var(--space-1)}
.hood ul{margin:0;padding-left:20px}
.hood .disclaimer{margin-top:var(--space-2)}
:is(.hood,.counting) b{color:var(--ink)}
.winback{padding:var(--space-5) var(--pad);background:var(--bg)}
.au-page .winback section{margin:0;padding:var(--space-4);border:1px solid var(--line);border-radius:16px;background:var(--surface);color:var(--ink)}
.au-page .winback h2{margin:0;font-size:var(--type-ui-h2);letter-spacing:-.01em}
.au-page .winback .big{margin:var(--space-2) 0 0;font-size:clamp(1.75rem,4vw,3rem);line-height:var(--leading-ui-heading);
 letter-spacing:var(--tracking-heading);color:var(--ink);font-variant-numeric:tabular-nums}
.au-page .winback ul{max-width:70ch;margin:var(--space-2) 0 0;font-size:var(--type-ui-body);color:var(--text)}
.winback li+li{margin-top:var(--space-1)}
.au-page .winback .note{margin:var(--space-2) 0 0;padding-top:var(--space-2);border-top:1px solid var(--line)}
.au-page .winback .night-tip p{max-width:70ch;margin:var(--space-2) 0 0}
@media(max-width:1024px){
 .checkup-hero,.au-page .one-thing,.record{grid-template-columns:minmax(0,1fr);gap:var(--space-4)}
 .au-page .cta-col.call{grid-template-columns:minmax(0,1fr)}
 .au-page .cta-col.call .cta{grid-column:1;grid-row:auto;margin-top:var(--space-2)}
}
@media(max-width:640px){
 .au-page{--pad:var(--space-2);--type-ui-body:1rem;--type-ui-small:.875rem;--type-ui-h2:1.375rem}
 .au-brand{width:150px}
 .au-page h1{font-size:var(--type-4)}
 .checkup-hero,.au-page .one-thing,.au-page .measures,.record{padding-top:var(--space-4);padding-bottom:var(--space-4)}
 .au-page .one-thing .for,.au-page .record h2,.au-page .measures h2{font-size:var(--type-3)}
 .slip{padding:var(--space-2)}
 .winback{padding-top:var(--space-4);padding-bottom:var(--space-4)}
 .au-page .winback section{padding:var(--space-3)}
 .au-page :is(.sign,.gauge){display:grid;grid-template-columns:136px minmax(0,1fr);grid-template-rows:auto auto 1fr;column-gap:var(--space-2);row-gap:6px}
 :is(.sign,.gauge) .dial{grid-column:1;grid-row:1 / span 3;align-self:center;max-width:136px;margin:0}
 :is(.sign,.gauge) .m-head,.sign-description,.sign-result{grid-column:2}
 :is(.sign,.gauge) :is(.m-base,.m-note){grid-column:1 / -1}
 .au-page .cta-col.call{padding:var(--space-3) var(--space-2)}
}
@media print{.au-page .sign,.au-page .one-thing,.winback section,.record,.au-page .cta-col{break-inside:avoid}}
@media print{.au-page .measures{break-inside:avoid;padding-top:var(--space-1);padding-bottom:var(--space-1)}.au-page :is(.sign,.gauge) .dial{max-width:124px;margin-inline:auto}.au-page .measures>:not(.gauges),.au-page :is(.hood,.counting) h2{break-after:avoid}}
"""

# Lamp icons, one per sign in KEYS order.
ICONS = ('<path d="M4 5h16v11H11l-4 4v-4H4z"/><path d="M8 10.5h5"/>',
         '<circle cx="12" cy="12" r="9"/><path d="M10 9v6M14 9v6"/>',
         '<rect x="4" y="4" width="16" height="16" rx="3"/><path d="M8 12.5l3 3 5-6"/>',
         '<path d="M5 6l6 6-6 6M13 6l6 6-6 6"/>',
         '<rect x="3" y="8.5" width="7" height="7"/><rect x="14" y="8.5" width="7" height="7"/><path d="M10 12h4"/>')

# The cover's mark: a person (amber = human) with a wrench. Inline shapes only, coloured by the tokens above.
MECHANIC = ('<svg class="mech" viewBox="0 0 96 96" aria-hidden="true" focusable="false">'
            '<circle class="a" cx="30" cy="36" r="13"/><rect class="a" x="9" y="54" width="42" height="30" rx="10"/>'
            '<g class="w" transform="rotate(38 62 56)"><path d="M62 88V54"/><path d="M52 31a14 14 0 1 0 20 0"/></g>'
            '<path class="a" d="M82 6l3 8 8 3-8 3-3 8-3-8-8-3 8-3z"/></svg>')

COPY_FIELD = ('<textarea id="rule-copy-text" aria-label="Prompt to copy" hidden readonly rows="5" '
              'style="width:100%;box-sizing:border-box"></textarea>')
COPY = """
<script>
(() => {
  function bindCopy(buttonId, fieldId, statusId, success, textSource, promptBox) {
    const button = document.getElementById(buttonId);
    if (!button) return;
    const field = document.getElementById(fieldId);
    const status = document.getElementById(statusId);

    button.addEventListener('click', async () => {
      const text = textSource ? textSource.textContent : field.value;
      field.value = text;
      if (promptBox) promptBox.hidden = false;
      if (window.isSecureContext && typeof navigator.clipboard?.writeText === 'function') {
        try {
          await navigator.clipboard.writeText(text);
          field.hidden = !promptBox;
          status.textContent = success;
          return;
        } catch {
          // Try the selection-based copy in browsers that deny clipboard access.
        }
      }
      field.hidden = false;
      field.focus();
      field.select();
      let copied = false;
      try {
        copied = document.execCommand('copy');
      } catch {
        // Keep the selected prompt available for manual copying.
      }
      if (copied) {
        field.hidden = !promptBox;
        button.focus();
        status.textContent = success;
      } else {
        status.textContent = buttonId === 'copy-scorecard'
        ? 'Text selected. Use Copy on your device, then paste into your comment.'
        : 'Text selected. Use Copy on your device, then paste into your AI chat.';
      }
    });
  }

  bindCopy('copy-scorecard', 'scorecard-text', 'scorecard-status', 'Scorecard copied.', null,
    document.getElementById('scorecard-preview'));
  bindCopy('copy-rule', 'rule-copy-text', 'copy-status', 'Copied.', document.getElementById('rule-text'));
  // T8: "Get detailed report" opens its prompt without a script; the script only adds the Copy button.
  const copyDetail = document.getElementById('copy-detail-again');
  if (copyDetail) {
    copyDetail.hidden = false;
    bindCopy('copy-detail-again', 'detail-phrase', 'detail-copy-status', copyDetail.dataset.copied, null,
      document.getElementById('detail-prompt'));
  }
})();
</script>
"""


SCORECARD_CSS = """
#copy-scorecard:disabled{background:var(--surface);color:var(--text-secondary);
 border-color:var(--line);cursor:not-allowed}
"""


DISCLOSURE_CSS = """
.report-footer{display:flex;align-items:baseline;flex-wrap:wrap;gap:var(--space-2)}
.report-footer .counting{padding:0}
.manual-upload{font-size:var(--type-0, .875rem);color:var(--text-secondary)}
.detail-prompt{position:relative;margin-top:var(--space-2)}
.detail-prompt[hidden]{display:none}
.detail-prompt textarea{display:block;margin:0;padding:2.5rem var(--space-2) var(--space-2);
 border:1px solid var(--line);border-radius:var(--radius);background:var(--surface);color:var(--ink)}
.copy-detail-again{position:absolute;top:var(--space-1);right:var(--space-1);display:inline-flex;align-items:center;gap:4px;
 min-width:32px;height:32px;padding:0 var(--space-1);cursor:pointer;border:1px solid var(--line);border-radius:var(--radius);
 background:var(--surface);color:var(--jade-deep);font:inherit;font-size:var(--type-0, .875rem)}
.copy-detail-again[hidden]{display:none}
summary.cta2{list-style:none;cursor:pointer}
summary.cta2::-webkit-details-marker{display:none}
summary.cta2::marker{content:""}
.detail-request .detail-hint{margin:var(--space-2) 0 0;max-width:none}
.report-toggle{display:inline-block;list-style:none;cursor:pointer;padding:var(--space-1) var(--space-2);
 border:1px solid var(--product-line);border-radius:var(--radius);background:var(--surface);color:var(--ink)}
.report-toggle::-webkit-details-marker{display:none}
.report-toggle::marker{content:""}
.report-toggle:focus-visible{outline:2px solid var(--ink);outline-offset:3px}
details:not([open])>.report-toggle .hide,details[open]>.report-toggle .show{display:none}
"""


TASK_AUDIT_CSS = """
.task-audit{margin:1.5rem auto;padding:1rem;max-width:70rem;border:1px solid currentColor;border-radius:.75rem}
.task-audit h2,.task-audit p{margin:0 0 .5rem}
.task-audit h3{margin:.75rem 0 .25rem;font-size:1rem}
.task-audit-table{overflow-x:auto}
.task-audit table{width:100%;border-collapse:collapse;font-size:.875rem}
.task-audit th,.task-audit td{padding:.35rem .5rem;text-align:left;border-bottom:1px solid currentColor}
"""
AUDIT_CATEGORIES = {
    'post_done_sendback': 'Sent back after “done”',
    'multi_round_fix_loop': 'Repeated fixes',
    'unverified_done_no_proof': 'Done without proof',
}


def _audit_number(row, key):
    value = row.get(key)
    if type(value) is int and value >= 0:
        return value
    if type(value) is float and isfinite(value) and value >= 0:
        return value
    return 0


def page_counts(pkg):
    """The figures of the local page, so that the chat states the same ones. None where the edition has no such page."""
    try:
        import basic_report_data
    except ImportError:
        return None
    return basic_report_data.page_counts(pkg)


def rework_said(pkg, counts):
    """(the count, the line on own rewrites) for the chat. The company chat keeps its count and words of 7.26.4: only a full, checked
    count of the uploaded reading, and no second line."""
    if not SCORES_IN_CHAT:
        return counts['rework'], counts['own']
    counts = page_counts({k: v for k, v in pkg.items() if k not in ('_page_readings', 'benchmark_daily')})          # a sample does not change its count
    return '' if counts['limits'] else counts['rework'], ''


def advice_text(pkg, runner='this chat'):
    """The one piece of advice in the chat: the same problem, line and prompt as on the local page."""
    counts = page_counts(pkg)
    if counts is None:
        return ''
    advice = counts['advice']
    # The page has the finding as its headline. The chat says it beside the number.
    more = advice['headline']['text'] if advice['headline'] else '' if advice['named'] else advice['say']
    why = ' '.join(x for x in (counts['why'], more) if x)
    how = advice['how']
    return '\n'.join(('## ' + advice['heading'], *(x for x in (why, counts.get('warning'), counts['check']) if x),
                      '', '### Prompt to try', how, '', '~~~', advice['prompt'], '~~~', '', 'What you get: ' + advice['benefit']))


def no_chat_note(pkg):
    """What to say when no chat of the person was counted. Never «nothing was found» beside figures or left-out files."""
    left_out = pkg.get('_automated_left_out')
    left_out = left_out if type(left_out) is int and left_out > 0 else 0
    activity = ((pkg.get('agent_activity_v2') or {}).get('activity') or {}).get('occupied_minutes')
    if not left_out and not activity:
        return EMPTY_REPORT_LINE
    note = ['No chat that you started was found on this computer.']
    if left_out:
        note.append('We read history files, but could not count any of them as a chat you typed.')
    if activity:
        note.append('The activity figures come from AI agent runs that we could not count as your chats.')
    return ' '.join(note)


SCORES_IN_CHAT = False   # with the local Short page the chat gives the page's readings; the company build keeps its scores


def _sign_lines(pkg):
    """The five signs with their scores (AU and company chats), and the sign to work on first."""
    from au_run import ASK_SELF_RATINGS

    local = pkg.get('au_signs') or {}
    rows = presentation_rows(pkg)
    ratings = {key: (local.get('self_ratings') or {}).get(sign) if ASK_SELF_RATINGS else None
               for key, sign in zip(KEYS, SIGNS)}
    confident = priority_ready(pkg)
    rows['talks'] = _performance_row(pkg)
    ratings['talks'] = None
    lead, _, _ = _lead(rows, ratings, confident, names=REPORT_SIGN_NAMES)

    lines = []
    for name, row in zip(REPORT_SIGN_NAMES, rows.values()):
        reading = 'Not enough data'
        if row['kind'] in ('point', 'range'):
            reading, _ = _reading(row, None, confident)
        lines.append(f'{name}: {reading}')
    return lines, lead


PASEO_ONLY = ['Paseo supplied session structure and timing only.']
PASEO_NOTE = 'These Paseo chats include only session structure and timing. Power, Usage and Output could not be measured.'


def chat_summary(pkg, runner='this chat'):
    """Summarize the short report using only fixed copy and aggregate numbers."""
    counts = page_counts(pkg)
    lines, lead = _sign_lines(pkg) if counts is None or SCORES_IN_CHAT else (list(counts['readings']), None)
    advice = advice_text(pkg, runner)
    if pkg.get('scan_reasons'):
        setup_only = pkg['scan_reasons'] == [SETUP_ONLY_REASON] and (pkg.get('counts') or {}).get('sessions') == 0
        return '\n'.join(x for x in (
            no_chat_note(pkg) if setup_only else PASEO_NOTE if pkg['scan_reasons'] == PASEO_ONLY else 'Incomplete scan. ' + ' '.join(pkg['scan_reasons']) + ' Run a fresh scan.',
            *lines,
            advice,
            detailed_report_teaser(pkg),
        ) if x)
    if advice:
        lines.append(advice)
    elif lead:
        title, rule, _ = RULES[lead]
        lines.append(f'Top rule: {title}')
        lines.append(f'Add this rule to your standing instructions: {priority_rule(pkg, lead, rule)}')

    audit = pkg.get('task_audit') or {}
    summary = audit.get('summary') or {}
    eligible = _audit_number(summary, 'eligible_tasks')
    details = []
    if counts is not None:
        eligible = 0                        # rework has one count and one name: the page's
        rework, _ = rework_said(pkg, counts)
        by_task = ' sent back or taken over' in rework               # a count of messages is a sentence of its own, in the last lines
        if by_task and rework.split(' tasks')[0] not in counts['why']:       # said once, beside the advice
            details.append(rework)
    if eligible:
        details.append(f"{_audit_number(summary, 'tasks_with_rework'):g} of {eligible:g} tasks needed rework")
    if details:
        lines.append('Task rework and checks: ' + ', '.join(details) + '.')
    lines.append(detailed_report_teaser(pkg))
    return '\n'.join(lines)


DETAILED_REPORT_TEASER_CLEAN = (
    'See how your setup compares and get your 7 tailored prompts in your Detailed Report.'
)


def detailed_report_teaser(pkg):
    """Describe only the readings available to the account."""
    if not isinstance(pkg, dict):
        return DETAILED_REPORT_TEASER_CLEAN
    if pkg.get('_local_only'):
        from flow import LOCAL_ONLY, UPLOAD_HOLD
        return UPLOAD_HOLD if pkg.get('_local_only') == 'other' else LOCAL_ONLY
    excluded = ''
    if '_upload' in pkg:
        from flow import LOCAL_EXCLUDED
        excluded = LOCAL_EXCLUDED + ' '
        pkg = pkg['_upload']
    if pkg.get('scan_reasons'):
        return excluded + DETAILED_REPORT_TEASER_CLEAN
    local = pkg.get('au_signs') or {}
    readings = local.get('readings') if isinstance(local, dict) else None
    readings = readings if isinstance(readings, dict) else {}

    def _measured(key):
        row = readings.get(key)
        if not isinstance(row, dict) or row.get('status') != 'measured':
            return None
        n, d = row.get('numerator'), row.get('denominator')
        if type(n) is int and type(d) is int and n >= 0 and d > 0:
            return n, d
        return None

    findings, most, limits = [], 2, ''        # limits: what is said below the figures
    counts = page_counts(pkg)
    sb = _measured('sent_back')
    if counts is not None:                  # the same figures as the local page, or none
        rework, own = rework_said(pkg, counts)
        by_task = ' sent back or taken over' in rework
        if by_task:
            findings.append(rework.removesuffix(' in the history we could read').removesuffix(' in the sample of messages we read'))
        said = f'{rework}.' if rework and not by_task else ''
        limits = ''.join('\n' + x for x in (said, own, counts['limits']) if x)       # each said once, on its own line
        proof = counts['proof']
        if proof and proof['without_evidence']:
            n, m = proof['without_evidence'], proof['messages']
            findings.append(f'{n:,} of {m:,} “done” {_noun(m, "message")} with no proof')
        advice = counts['advice']
        if advice['id'] in ('finish', 'stops'):         # the main problem comes first and pushes no other figure out
            n, m = advice['reading']['n'], advice['reading']['total']
            findings.insert(0, f"{n:,} of {m:,} {advice['counts']}")
            most = 3
    elif sb is not None:
        if sb[0] > 0:
            n = sb[0]
            findings.append(f"{n} {'task' if n == 1 else 'tasks'} needing rework")
    else:
        audit_summary = (pkg.get('task_audit') or {}).get('summary') or {}
        rw = audit_summary.get('tasks_with_rework') if isinstance(audit_summary, dict) else None
        if type(rw) is int and rw > 0:
            findings.append(f"{rw} {'task' if rw == 1 else 'tasks'} needing rework")

    dwp = _measured('done_without_proof')
    if counts is None and dwp is not None and dwp[0] > 0:
        n, d = dwp
        pct = round(100 * n / d)
        if pct > 0:
            findings.append(f'{pct}% done claims without shown proof')
        else:
            findings.append(f"{n} done {'claim' if n == 1 else 'claims'} without shown proof")

    st = _measured('sessions_touched')
    if st is not None and st[0] > 0:
        n, d = st
        pct = round(100 * n / d)
        if pct > 0:
            findings.append(f'{pct}% of eligible sessions with repeated text')
        else:
            findings.append(f"{n} eligible {'session' if n == 1 else 'sessions'} with repeated text")

    if findings:
        *first, last = findings[:most]
        joined = f"{', '.join(first)} and {last}" if first else last
        return (
            f'{excluded}This run spotted {joined}. Uploading lets you get the breakdown and 7 copy-paste fixes in your Detailed Report.{limits}'
        )
    return excluded + DETAILED_REPORT_TEASER_CLEAN + limits


def _compact_tokens(tokens):
    for size, suffix in ((1_000_000_000, 'B'), (1_000_000, 'M'), (1_000, 'K')):
        if tokens >= size:
            return f'{tokens / size:.1f}'.removesuffix('.0') + suffix
    return f'{tokens:g}'


def _task_audit_html(pkg):
    audit = pkg.get('task_audit')
    if not isinstance(audit, dict):
        return ''
    summary = audit.get('summary') or {}
    categories = summary.get('by_category') or {}
    cv = summary.get('cross_validation') or {}
    rework = _audit_number(summary, 'tasks_with_rework')
    unverified = _audit_number(categories, 'unverified_done_no_proof')
    verdicts = _audit_number(cv, 'verdicts_read')
    checked = 0
    proof = (((pkg.get('au_signs') or {}).get('canonical') or {}).get('metrics') or {}).get('no_proof') or {}
    eligible = _audit_number(summary, 'eligible_tasks')
    if not (rework or unverified or verdicts or checked or (eligible and proof.get('n'))):
        return ''
    rate = ''
    if summary.get('evidence_state') == 'measured' and summary.get('rework_task_pct') is not None:
        rate = f" ({_audit_number(summary, 'rework_task_pct'):g}%)"
    review = ''
    if verdicts:
        review = (
            f"<p>{verdicts:,} verdicts · "
            f"{_audit_number(cv, 'returned'):,} returned · "
            f"{_audit_number(cv, 'caught_by_cross_validation'):,} caught · "
            f"P1 {_audit_number(cv, 'p1_total'):,} · P2 {_audit_number(cv, 'p2_total'):,}</p>"
        )

    live_review = ''

    rows = []
    for episode in audit.get('local_episodes') or ():
        date = episode.get('date')
        date = date if isinstance(date, str) and re.fullmatch(r'[0-9]{4}-[0-9]{2}-[0-9]{2}', date) else '—'
        provider = episode.get('provider')
        provider = provider if provider in ('claude', 'codex', 'gemini') else 'other'
        labels = ', '.join(label for key, label in AUDIT_CATEGORIES.items()
                           if key in (episode.get('categories') or ())) or '—'
        cells = (date, provider, labels, f"{_audit_number(episode, 'rework_rounds'):,}",
                 f"{_audit_number(episode, 'rework_minutes'):,}", _compact_tokens(_audit_number(episode, 'rework_tokens')))
        rows.append('<tr>' + ''.join(f'<td>{esc(cell)}</td>' for cell in cells) + '</tr>')
    episodes = ''
    if rows or review or live_review:
        headers = ('Date', 'Provider', 'Categories', 'Rounds', 'Active minutes', 'Tokens')
        head = ''.join(f'<th scope="col">{label}</th>' for label in headers)
        table = (f'<div class="task-audit-table"><table><thead><tr>{head}</tr></thead>'
                 f'<tbody>{"".join(rows)}</tbody></table></div>') if rows else ''
        episodes = f'<details>{_disclosure("episodes" if rows else "review details", "audit-episodes", review + live_review + table)}</details>'

    proof_scope = ''
    if unverified:
        proof_scope = f'{unverified:,} of {eligible:,} sampled tasks had a “done” claim without proof. '
    elif proof.get('n'):
        proof_scope = 'The sampled rework tasks and the labeled claims cover different evidence. '
    if proof.get('d') and proof.get('n') is not None:
        proof_scope += f'Across labeled messages, {proof["n"]:,} of {proof["d"]:,} “done” messages lacked proof.'
    return (f'<section class="task-audit" aria-labelledby="task-audit-h">'
            f'<h2 id="task-audit-h">Task rework</h2>'
            f'<p>{rework:,} of {eligible:,} eligible tasks with rework{rate} · '
            f'{proof_scope}<br>{_audit_number(summary, "rework_minutes"):,} active rework minutes · '
            f'{_compact_tokens(_audit_number(summary, "rework_tokens"))} rework tokens</p>{episodes}</section>')


def _disclosure(label, target, content, *, anchor=None):
    summary_id = f' id="{anchor}"' if anchor else ''
    return (f'<summary class="report-toggle"{summary_id} aria-controls="{target}">'
            f'<span class="show">Show {label}</span><span class="hide">Hide {label}</span></summary>'
            f'<div id="{target}">{content}</div>')


def _manual_upload(example):
    if example:
        return ''
    return (f'<a class="manual-upload" href="{esc(report.DETAILS_URL)}" target="_blank" '
            'rel="noopener">Manual upload in Reports</a>')


def _telemetry_html(pkg):
    from setup_profile import numeric

    telemetry = pkg.get('extended_telemetry')
    if not isinstance(telemetry, dict):
        return ''
    metrics = (
        ('cache_read_share_pct', 'Cached input', '%'),
        ('compact_events_per_week', 'Compactions per week', ''),
        ('permission_denies_per_week', 'Permission denials per week', ''),
        ('error_retry_rate_pct', 'Retry events among errors', '%'),
        ('subagent_session_share_pct', 'Sessions using subagents', '%'),
        ('parallel_time_share_pct', 'Action minutes with overlapping sessions', '%'),
        ('tool_calls_per_turn_median', 'Tool calls per turn, median', ''),
        ('tool_calls_per_turn_p90', 'Tool calls per turn, 90th percentile', ''),
        ('session_duration_min_median', 'Session span (first to last message), median', ' min'),
        ('session_duration_min_p90', 'Session span (first to last message), 90th percentile', ' min'),
        ('instruction_files_present', 'Standing instruction files', ''),
        ('test_run_session_share_pct', 'Sessions with a test command', '%'),
        ('git_commit_session_share_pct', 'Sessions with a commit command', '%'),
    )
    rows = [f'<li>{label}: {telemetry[key]:g}{unit}</li>'
            for key, label, unit in metrics if numeric(telemetry.get(key))]
    bucket = {'none': 'No files', 'small_<2kb': 'Under 2 KiB', 'medium_2_10kb': '2 to 10 KiB',
              'large_>10kb': 'Over 10 KiB'}.get(telemetry.get('instruction_bytes_bucket'))
    if bucket:
        rows.append(f'<li>Total instruction file size: {bucket}</li>')
    addons = telemetry.get('addon_counts') or {}
    for key, label in (('skills', 'Skills observed'), ('mcp_servers', 'MCP servers observed'),
                       ('plugins', 'Plugins observed'), ('hooks', 'Hooks observed')):
        if numeric(addons.get(key)):
            rows.append(f'<li>{label}: {addons[key]:g}</li>')
    hours = telemetry.get('hourly_activity_buckets')
    if isinstance(hours, list) and len(hours) == 24 and all(type(n) is int and n >= 0 for n in hours):
        counts = ', '.join(f'{hour:02d}h {count}' for hour, count in enumerate(hours))
        rows.append(f'<li>Messages by local hour: {counts}</li>')
    body = '<ul>' + ''.join(rows) + '</ul>'
    return f'<details>{_disclosure("usage telemetry", "usage-telemetry", body)}</details>' if rows else ''


def _winback_html(pkg):
    rate = _performance_row(pkg).get('value') or 0
    potential = pkg.get('work_potential') or {}
    overnight = (potential.get('parts') or {}).get('overnight') or {}
    concurrency = (pkg.get('raw_skeleton_v1') or {}).get('concurrency') or {}
    minutes = max(_audit_number(concurrency, 'overnight_autonomous_minutes'),
                  _audit_number(pkg, 'overnight_autonomous_minutes'),
                  _audit_number(potential, 'overnight_autonomous_minutes'),
                  _audit_number(overnight, 'overnight_autonomous_minutes'))
    if report.value_parts(pkg) is None and (minutes >= 60 or rate >= 500):
        text = 'Your setup already handles substantial work. This sample shows limited measurable rework savings.'
        if minutes >= 60 or _audit_number(potential, 'observed_nights') > 0:
            text = 'Your setup already works overnight. This sample shows limited measurable rework savings.'
        value = ('<section class="night-tip" data-section="win_back" data-variant="thin">'
                 f'<h2>Work already underway</h2><p>{text}</p></section>')
    elif report.value_parts(pkg) is not None:
        value = report.value_html(pkg, '')
    elif (concurrency.get('overnight_autonomous_minutes') == 0
          and concurrency.get('overnight_attended_minutes') == 0
          and _audit_number((pkg.get('au_signs') or {}).get('run') or {}, 'days') >= 7):
        value = report.value_html(pkg, '')
    else:
        value = ''
    return value + _telemetry_html(pkg)


def presentation_rows(pkg):
    result = ((pkg.get('au_signs') or {}).get('canonical') or {}).get('signs') or {}
    skew = any('timestamps went backwards' in reason for reason in pkg.get('scan_reasons', ()))
    rows = {key: result.get(key, EMPTY) for key in KEYS}
    if skew:
        rows = {key: dict(row, reason='timestamp_disorder') if row.get('reason') == 'unsupported_trace'
                else row for key, row in rows.items()}
    return rows


def priority_rule(pkg, key, rule):
    activity = (pkg.get('raw_skeleton_v1') or {}).get('concurrency') or {}
    if key == 'talks' and (activity.get('parallel_share_pct') or 0) >= 100:
        return 'After each work block, check which independent tasks are ready and give each a clear completion check.'
    return rule


def task_mix_html(pkg):
    mix = (pkg.get('raw_skeleton_v1') or {}).get('task_mix') or {}
    if mix.get('covered_pct') is None:
        return ''
    counts = (f'{mix["coding"]:,} coding · {mix["non_coding"]:,} non-coding · '
              f'{mix["mixed"]:,} mixed · {mix["unknown"]:,} unknown')
    share = mix.get('non_coding_pct')
    headline = (f'{share:g}% non-coding among classified tasks. ' if share is not None else '')
    return f'<p>{headline}{mix["covered_pct"]:g}% classification coverage. {counts}.</p>'


def sample_banner(pkg):
    raw = (pkg.get('raw_skeleton_v1') or {}).get('full_window') or {}
    if not raw.get('batch_cap_hit'):
        return ''
    labeled = len((pkg['raw_skeleton_v1']).get('tasks_skeleton') or ())
    total = raw['tasks_total']
    return (f'<p role="status">Sample limit · 35 batches across {raw["labeled_span_days"]} dates '
            f'of a {raw["window_days"]}-day window. {labeled:,} labeled task starts and '
            f'{max(0, total - labeled):,} estimated starts.</p>')


def priority_ready(pkg):
    local = pkg.get('au_signs') or {}
    run = local.get('run') or {}
    return (run.get('quality', pkg.get('quality')) == 'ok'
            and run.get('days', 0) >= 7 and not _sample_context(pkg)[0]
            and not pkg.get('incomplete_coverage') and not pkg.get('drift')
            and (pkg.get('labelling_check') or {}).get('passed', False))


def v2_readings(pkg):
    dials = pkg['ateam_v2_dials']
    readings = {}
    for key in V2_DIALS:
        value = dials.get(key, {}).get('score')
        readings[key] = dial_display(value if _valid_score(value) else None)
    return readings


def v2_priority(pkg, readings):
    local = pkg.get('au_signs') or {}
    run = local.get('run') or {}
    metrics = (local.get('canonical') or {}).get('metrics') or {}
    audit = pkg.get('task_audit') or {}
    review = audit.get('independent_review') or {}
    evidence = audit.get('dial_evidence') or {}
    raw = pkg.get('raw_skeleton_v1') or {}
    concurrency = raw.get('concurrency') or {}
    dials = pkg['ateam_v2_dials']
    if (not priority_ready(pkg)
            or not ((pkg.get('measures') or {}).get('coverage') or {}).get('complete')
            or dials.get('where_youre_losing_time', {}).get('capped_sample')):
        return None
    proof_denominators = [metrics.get('no_proof', {}).get('d'), review.get('covered_tasks')]
    if dials.get('shows_its_work', {}).get('rule_adherence_measured'):
        proof_denominators.append(evidence.get('code_edit_tasks'))
    denominators = {
        'work_delivered': [run.get('tasks')],
        'works_in_parallel': [run.get('sessions'), concurrency.get('active_minutes_union')],
        'works_independently': [
            (raw.get('stretch_distribution') or {}).get('count'),
            metrics.get('trifle', {}).get('d'),
            metrics.get('reminders', {}).get('d'),
        ],
        'shows_its_work': proof_denominators,
        'gets_it_right_first_time': [evidence.get('outcome_tasks')],
    }
    candidates = [key for key, reading in readings.items()
                  if reading['color'] == '--error' and all((n or 0) >= 10 for n in denominators[key])]
    return min(candidates, key=lambda key: readings[key]['displayed'], default=None)


def v2_cards_html(pkg, readings, lead):
    dials = pkg['ateam_v2_dials']
    audit = pkg.get('task_audit') or {}
    review = audit.get('independent_review') or {}
    evidence = audit.get('dial_evidence') or {}
    metrics = ((pkg.get('au_signs') or {}).get('canonical') or {}).get('metrics') or {}
    no_proof = metrics.get('no_proof', {}).get('value')
    outcomes = evidence.get('outcome_tasks')
    returns = review.get('human_return_tasks_U')
    fixes = evidence.get('outcome_internal_fix_tasks')
    adherence = dials.get('shows_its_work', {}).get('rule_adherence_coverage')
    review_coverage = review.get('weighted_coverage_R')
    starts = dials.get('where_youre_losing_time', {}).get('starts_per_month')
    notes = {
        'work_delivered': [f'Counts task starts, {starts:,} a month, including open and estimated starts. '
                           'Not verified outcomes.' if starts is not None else ''],
        'works_independently': ['Overnight autonomy was not measured.']
        if dials.get('works_independently', {}).get('overnight_measured') is False else [],
        'shows_its_work': [
            f'Proof in {1 - no_proof:.1%} of completed-work claims.' if no_proof is not None else '',
            f'Weighted independent review coverage (R) {review_coverage:.1%}.' if review_coverage is not None else '',
            f'Rule and check adherence (G) {adherence:.1%}.' if adherence is not None else '',
        ],
        'gets_it_right_first_time': [
            f'Human returns or takeovers (U) {returns:,} of {outcomes:,} tasks with a known outcome '
            f'({returns / outcomes:.1%}).'
            if outcomes and returns is not None else '',
            f'Internal review fixes (I) {fixes:,} of {outcomes:,} tasks ({fixes / outcomes:.1%}).'
            if outcomes and fixes else '',
        ],
    }
    cards = []
    for number, (key, reading) in enumerate(readings.items(), 1):
        value = reading['displayed']
        tone = V2_TONES[reading['color']]
        flagged = ' flagged' if key == lead else ''
        priority = '<span class="fix-first">#1 Fix first</span>' if flagged else ''
        gauge = _dial()
        measured = ''
        if value is not None:
            gauge = _track({'kind': 'point', 'point': reading['score']}, None)
            gauge = gauge.replace('</div>', f'<i class="read" data-read="{value:.1f}"></i></div>', 1)
            measured = f'<span><i class="k k-point" aria-hidden="true"></i>Measured <b>{value:.1f}/5</b></span>'
        status = f'<span class="sign-status">{reading["label"]}</span>'
        facts = ''.join(f'<p class="m-base">{esc(note)}</p>' for note in notes.get(key, ()) if note)
        # Stable hooks for the accepted-report contract (AIRL); they do not change the visuals.
        gauge = gauge.replace('<svg', '<svg data-contract="diagnostic.gauge"', 1)
        cards.append(
            f'<article class="gauge tone-{tone}{flagged}" aria-labelledby="dial-{key}" data-dial-id="{key}">'
            f'<div class="m-head"><h3 id="dial-{key}">{number}. {V2_DIALS[key]}</h3>{priority}</div>'
            f'<p class="sign-result">{measured}{status}</p>{gauge}{facts}</article>'
        )
    return '<div class="gauges" data-contract="diagnostic.gauges">' + ''.join(cards) + '</div>'


def lamp_panel_html(names, tones, lead):
    # The panel repeats the readings below, so it is hidden from screen readers.
    lamps = ''.join(f'<li class="lamp tone-{tones[key]}{" lit" if key == lead else ""}" data-label="{esc(name)}" '
                    f'data-dial-id="{key}">'
                    f'<i><svg viewBox="0 0 24 24" focusable="false">{icon}</svg></i></li>'
                    for (key, name), icon in zip(names.items(), ICONS))
    note = (f'<p class="lamp-note"><span class="dot"></span><b>{esc(names[lead])}</b> · #1 Fix first.</p>'
            if lead else '')
    return f'<div class="lamps" aria-hidden="true" data-contract="diagnostic.header-indicators">{MECHANIC}<ul class="lamp-row">{lamps}</ul>{note}</div>'


def scales_html(*, v2=False, you_key='', partial_key=''):
    bands = [('good', 'Strong 4.0–5.0'), ('ok', 'Room to improve 2.5–3.9')]
    if not v2:
        bands.append(('watch', 'Watch'))
    bands.append(('bad', 'Needs attention 1.0–2.4'))
    status = ''.join(f'<span class="tone-{tone}" data-label="{label}"><i class="k k-status"></i></span>'
                     for tone, label in bands)
    likely = '' if v2 else '<span data-label="Likely range"><i class="k k-range"></i></span>'
    return (f'<p class="au-legend" aria-hidden="true">{you_key}<span data-label="Measured"><i class="k k-point"></i></span>'
            f'{likely}{partial_key}{status}</p>')


def v2_rework_html(pkg):
    estimate = pkg['ateam_v2_dials'].get('where_youre_losing_time', {})
    hours = estimate.get('human_rework_hours_per_month')
    reading = (f'Estimated human rework · {hours:,.1f} hours/month' if hours is not None
               else 'Estimated human rework · Not measurable')
    starts, returned, outcome_d = (estimate.get(k) for k in ('starts_per_month', 'returned', 'outcome_d'))
    basis = 'Estimate assumes 15 min per returned task. Excludes internal review fixes.'
    if hours is not None and None not in (starts, returned) and outcome_d:
        # Same denominator as the first-time dial: returned tasks among tasks with a known outcome.
        basis = (f'Estimate: {starts:,} task starts a month × {returned:,} returned of {outcome_d:,} tasks '
                 f'with a known outcome ({returned / outcome_d:.1%}) × 15 min per returned task. '
                 'Excludes internal review fixes.')
    caveat = ('<p>This run used a capped sample or covered fewer than seven days. '
              'The estimate may differ from your usual monthly rework.</p>'
              if estimate.get('capped_sample') else '')
    return (f"""<section class="v2-rework" aria-labelledby="rework-estimate">
<h3 id="rework-estimate">Where you're losing time</h3><p><strong>{reading}</strong></p>
<p>{basis}</p>{caveat}</section>""")


DOMAIN_MIX_CSS = """
.domain-mix{margin:var(--space-3) 0;overflow-x:auto}
.domain-mix table{width:100%;border-collapse:collapse;font-size:.875rem}
.domain-mix caption{text-align:left;font-weight:700;margin-bottom:.5rem}
.domain-mix th,.domain-mix td{padding:.5rem;text-align:right;border-bottom:1px solid var(--line)}
.domain-mix th:first-child{text-align:left}
"""

DOMAIN_MIX_COPY = {
    'title': 'Work mix',
    'columns': ('Work', 'Tasks', 'Share', 'Sent back', 'Done without proof'),
    'slices': {'all': 'All', 'business': 'Business / Leadership', 'engineering': 'Software Engineering'},
    'missing': '—',
    'unknown': 'Tasks with unclassified intent',
    'mixed': 'Mixed tasks (business and engineering output)',
}


def domain_mix_html(pkg):
    slices = pkg.get('domain_slices')
    if not slices:
        return ''
    copy = DOMAIN_MIX_COPY

    def pct(value):
        return f'{value:.1f}%' if value is not None else copy['missing']

    def rate(metric):
        return f'{pct(metric["pct"])} ({metric["n"]:d}/{metric["d"]:d})' if metric['d'] else copy['missing']

    rows = []
    for key, label in copy['slices'].items():
        row = slices[key]
        rows.append(f'<tr><th scope="row">{label}</th><td>{row["tasks"]:d}</td>'
                    f'<td>{pct(row["share_pct"])}</td><td>{rate(row["sent_back"])}</td>'
                    f'<td>{rate(row["no_proof"])}</td></tr>')
    columns = ''.join(f'<th scope="col">{label}</th>' for label in copy['columns'])
    unknown = slices['unknown_tasks']
    mixed = slices.get('mixed_tasks', 0)
    footer = ''.join(f'<p>{copy[key]} · {value:d}</p>' for key, value in (('mixed', mixed), ('unknown', unknown))
                     if value)
    return (f'<section class="domain-mix"><table><caption>{copy["title"]}</caption>'
            f'<thead><tr>{columns}</tr></thead><tbody>{"".join(rows)}</tbody></table>{footer}</section>')


def v2_benchmark_cta(pkg):
    """Checkup 2.1-R1 (REPORT-FREEZE-2026-12-17, «All surfaces»): no benchmark link on any page; kept for the engine call."""
    return ''


def history_scope(pkg):
    names = [name for provider, name in (('claude', 'Claude Code'), ('codex', 'Codex'),
                                        ('antigravity', 'Antigravity'), ('gemini', 'Gemini CLI'), ('opencode', 'OpenCode'), ('kimi', 'Kimi Code'))
             if ((pkg.get('assistant_history') or {}).get(provider) or {}).get('sessions')]
    scope = ', '.join(names)
    return f'Five signs from your {scope} history on this computer.' if scope else 'Five signs from your AI history on this computer.'


SETUP_ONLY_REASON = 'No AI sessions were found. This report records your setup.'   # written by flow.py
SCAN_ONLY_REASON = ('No labelling model was available, so the estimates that need labels are not shown. '
                    'The other readings come from the scan.')                    # written by flow.py (7.25 scan-only)
EMPTY_REPORT_LINE = 'No AI conversations were found in the last 14 full days across supported tools, including OpenCode. Today’s chats are not counted until tomorrow. Connect this computer at https://app.8hats.ai/connect and install 8Hats Base. You can run Checkup again after at least one full day of AI work.'


def trace_note(pkg, unreadable):
    """Tasks the trace checks left out. Since 17.12 out-of-order log records (normal in Claude Code) are a counted warning,
    not a format problem: say so neutrally instead of «could not read the log format»."""
    if not unreadable:
        return ''
    if any('timestamps' in reason for reason in pkg.get('scan_reasons', ())):
        return ''                    # an older package: its banner already says it
    if ((pkg.get('scan_warnings') or {}).get('clock_skew_sessions') or 0) > 0:
        return (f' {unreadable:,} {_noun(unreadable, "task")} with out-of-order log records '
                f'{"was" if unreadable == 1 else "were"} left out of the step-by-step checks.')
    return f' We could not read the log format for {unreadable:,} {_noun(unreadable, "task")}.'


def skipped_note(pkg):
    """One neutral line when whole history files were skipped and the rest was measured; nothing for
    anomalies that change no number (clock skew, a session crossing the window edge). Empty under a scan banner."""
    if pkg.get('unreadable_by_harness'):               # 7.25: per harness, closed names and counts only
        from measurement_window import unreadable_lines
        lines = unreadable_lines(pkg['unreadable_by_harness'])
        return (' ' + '. '.join(lines) + '.') if lines else ''
    warnings = pkg.get('scan_warnings') or {}
    skipped = sum(warnings.get(key, 0) for key in ('unreadable_files', 'unreadable_folders')
                  if type(warnings.get(key)) is int)
    if not skipped or pkg.get('scan_reasons'):
        return ''
    return ' 1 history file was skipped.' if skipped == 1 else f' {skipped:,} history files were skipped.'


def scan_banner(pkg):
    reasons = pkg.get('scan_reasons')
    if not reasons:
        return ''
    if reasons == PASEO_ONLY:
        return f'<p role="status">{PASEO_NOTE}</p>'
    if reasons == [SCAN_ONLY_REASON]:
        # 7.25 scan-only (no labelling model): a calm line, not «Incomplete scan … run a fresh scan».
        return f'<p role="status">{esc(SCAN_ONLY_REASON)}</p>'
    if (pkg.get('counts') or {}).get('sessions') == 0:
        # T11 (Slava: an empty report did not say why). Page wording only; the package keeps flow's reason.
        shown = [no_chat_note(pkg) if reason == SETUP_ONLY_REASON else reason for reason in reasons]
        return f'<p role="status">{esc(" ".join(shown))}</p>'
    return (f'<p role="status"><strong>Incomplete scan.</strong> {esc(" ".join(reasons))} '
            'Check log access and timestamps, then run a fresh scan.</p>')


def _scorecard_number(value):
    rounded = Decimal(value).quantize(Decimal('0.1'), rounding=ROUND_HALF_UP)
    return f'{rounded:,.1f}'.removesuffix('.0')


def _scorecard_unit(value, singular, plural):
    return singular if _scorecard_number(value) == '1' else plural


def _scorecard_tokens(value):
    unit = ''
    for name in ('thousand', 'million', 'billion', 'trillion'):
        if Decimal(value).quantize(Decimal('0.1'), rounding=ROUND_HALF_UP) < 1000:
            break
        value /= 1000
        unit = ' ' + name
    return f'{_scorecard_number(value)}{unit}'


def scorecard_text(pkg):
    """Format the five optional lines from one verified operator-wide period."""
    raw = pkg.get('raw_skeleton_v1') or {}
    full = raw.get('full_window') or {}
    days = full.get('window_days', 0)
    task_rows = raw.get('tasks_skeleton') or []
    scope = pkg.get('scope') or {}
    capped = full.get('batch_cap_hit') is True
    if (pkg.get('incomplete_coverage') or pkg.get('scan_reasons') or pkg.get('drift')
            or pkg.get('partial_dates') or pkg.get('history_errors') or scope.get('history_errors')
            or pkg.get('au_dropped_lines') or scope.get('au_dropped_lines')
            or not (pkg.get('labelling_check') or {}).get('passed')
            or pkg.get('history_limited') or pkg.get('window_complete') is False
            or pkg.get('run_kind') == 'health_check' or not full.get('sessions_total')):
        return ''
    # The default window is 14 calendar days (15.12.2026); older 30-day runs keep their /month line.
    eligible_window = days >= 7 and len(task_rows) >= 50 if capped else days in (14, 30)
    if not eligible_window:
        return ''
    activity = raw.get('concurrency') or {}
    stretch = raw.get('stretch_distribution') or {}
    tasks = full.get('tasks_total')
    person_turns = full.get('person_turns_total')
    calls = full.get('tool_calls_total')
    period = f'in {days} days'
    total_period = '/month' if days == 30 else f' {period}'

    def reading(value, suffix, singular=None):
        if value is None:
            return ''
        unit = _scorecard_unit(value, singular or suffix, suffix)
        return f'{_scorecard_number(value)} {unit}'

    active = full.get('active_minutes_total')
    # Unresolved authors leave the canonical readings null; a local estimate (raw_skeleton.document) stands in, labelled.
    coverage = pkg.get('author_coverage') or {}
    turns_estimated = night_estimated = ''
    if person_turns is None and (coverage.get('person_turns') or {}).get('status') == 'estimate':
        person_turns, turns_estimated = coverage['person_turns']['estimate'], 'Estimated '
    token_total = full.get('tokens_total')
    parallel = activity.get('parallel_share_pct')
    night = activity.get('overnight_autonomous_minutes')
    if night is None and (coverage.get('overnight') or {}).get('status') == 'estimate':
        night, night_estimated = coverage['overnight']['estimate'], 'Estimated '
    hands_off = activity.get('longest_hands_off_system_min')
    line1 = [f'{"Estimated " if capped and tasks > len(task_rows) else ""}{tasks:,} '
             f'{_noun(tasks, "task start")}{total_period}' if tasks is not None else '',
             reading(active / 60, 'active session-hours' + total_period, 'active session-hour' + total_period) if active is not None else '']
    line2 = [f'{_scorecard_tokens(token_total)} {_noun(token_total, "token")} {period}'
             if token_total is not None else '',
             turns_estimated + reading(calls / person_turns, 'tool calls per human turn', 'tool call per human turn')
             if person_turns and calls is not None else '']
    line3 = [f'{_scorecard_number(parallel)}% parallel minutes' if parallel is not None else '',
             reading(activity.get('peak_concurrent_sessions'), 'peak concurrent sessions', 'peak concurrent session')]
    single = stretch.get('max')
    line4 = [night_estimated + reading(night / 60, f'unattended overnight hours {period}', f'unattended overnight hour {period}')
             if night is not None else '',
             reading(hands_off, 'minutes hands-off across sessions', 'minute hands-off across sessions') if hands_off is not None else
             reading(single / 60, 'minutes hands-off in one session', 'minute hands-off in one session') if single is not None else '']
    kinds = {kind: sum(row.get('task_kind') == kind for row in task_rows) for kind in ('coding', 'non_coding')}
    classified = sum(kinds.values())
    p90 = stretch.get('p90')
    sent_back = [row['sent_back'] for row in task_rows if type(row.get('sent_back')) is bool]
    proof = [row['no_proof'] for row in task_rows if type(row.get('no_proof')) is bool]
    line5 = [
        f'{_scorecard_number(100 * sum(sent_back) / len(sent_back))}% sent back among labeled tasks' if sent_back else '',
        f'{_scorecard_number(100 * sum(proof) / len(proof))}% without proof among labeled done claims' if proof else '',
    ]
    if not capped:
        line5.extend([
            reading(p90 / 60, 'minutes p90 stretch', 'minute p90 stretch')
            if p90 is not None and stretch.get('count') == tasks else '',
            f'{_scorecard_number(100 * kinds["non_coding"] / classified)}% non-coding tasks'
            if tasks and classified and classified / tasks >= .80 else '',
        ])
    return '\n'.join(filter(None, (' | '.join(filter(None, line)) for line in (line1, line2, line3, line4, line5))))


def scorecard_html(pkg):
    text = scorecard_text(pkg)
    return ('<section id="scorecard-preview" aria-label="LinkedIn or comment scorecard" style="min-width:0;margin:1rem 0">'
            f'<button class="action-copy btn btn-jade" type="button" id="copy-scorecard"{"" if text else " disabled"}>'
            'Copy scorecard for LinkedIn / comments</button> <span id="scorecard-status" role="status"></span>'
            + ('<p>Active session-hours add up time from concurrent sessions.</p>' if text else '')
            + f'<textarea id="scorecard-text" aria-label="Scorecard preview" readonly rows="5" '
            f'style="width:100%;box-sizing:border-box"{"" if text else " hidden"}>{esc(text)}</textarea></section>')


def five_dial_page(pkg, period, window_note, notes, *, example=False):
    """The short report v2, for every package that carries five-dial scores (panel style)."""
    readings = v2_readings(pkg)
    history = pkg.get('assistant_history') or {}
    assistants = [name for provider, name in report.ASSISTANT_NAMES.items()
                  if (history.get(provider) or {}).get('sessions')]
    notes = notes.strip()
    return au_report_v2.page(
        pkg, readings=readings, lead=v2_priority(pkg, readings), assistants=assistants, period=period,
        window_note=window_note, notices=scan_banner(pkg) + sample_banner(pkg), notes=notes, brand=BRAND, head=HEAD,
        copy_rev=LOCAL_REPORT_COPY_REV, copy_script=COPY, example=example)


def render(pkg, share_bytes=None, example=False, style=None):
    chosen_style = (style if style is not None else os.environ.get('AU_REPORT_STYLE', 'panel')).strip().lower() or 'panel'
    audit = '' if example else _task_audit_html(pkg)
    if chosen_style == 'engine':
        import au_report_engine
        html = au_report_engine.render(pkg, share_bytes=share_bytes, example=example)
        if audit:
            html = html.replace('</head>', f'<style>{TASK_AUDIT_CSS}</style></head>', 1)
            html = html.replace('</main>', f'{audit}</main>', 1)
        return html
    if chosen_style != 'panel':
        raise ValueError(f'unknown report style: {chosen_style!r} (expected "panel" or "engine")')
    from au_run import ASK_SELF_RATINGS

    # share_bytes is accepted for the common renderer interface, never embedded.
    local = pkg.get('au_signs') or {}
    result = local.get('canonical') or {}
    run = local.get('run') or {}
    quality = run.get('quality', pkg.get('quality'))
    date_range = ''
    if run.get('end_date'):
        date_range = (report.short_window(run['start_date'], run['end_date']) if run.get('start_date')
                      else f'{run["days"]} days ending {run["end_date"]}' if run.get('days')
                      else f'Ending {run["end_date"]}')
    window_note = ' (wider window)' if date_range and run.get('window_mode') == 'fallback' else ''
    labels = {'provisional': 'Message labels are provisional. ', 'incomplete': 'Message labels are incomplete. '}
    limits = labels.get(quality, '') + 'Estimates are rough.'
    coverage = ''
    trace = result.get('trace_coverage', {})
    dropped = trace.get('dropped_lines', 0)
    if dropped:
        coverage += (' 1 unreadable log line was skipped.' if dropped == 1
                   else f' {dropped:,} unreadable log lines were skipped.')
    coverage += skipped_note(pkg)
    coverage += trace_note(pkg, trace.get('unreadable_tasks', 0))
    if 'ateam_v2_dials' in pkg:
        return five_dial_page(pkg, date_range, window_note, labels.get(quality, '') + coverage.strip(), example=example)
    date_range += window_note
    rows = presentation_rows(pkg)
    ratings = (dict(zip(KEYS, ((local.get('self_ratings') or {}).get(title) for title in SIGNS)))
               if ASK_SELF_RATINGS else dict.fromkeys(KEYS))
    confident = priority_ready(pkg)
    rows['talks'] = _performance_row(pkg)
    ratings['talks'] = None
    sample_context = _sample_context(pkg)
    lead, kicker, headline = _lead(rows, ratings, confident, names=REPORT_SIGN_NAMES, capped=sample_context[0])
    chosen = lead or DEFAULT
    title, rule, _ = RULES[chosen]
    rule = priority_rule(pkg, chosen, rule)
    paste, prompt = report.standing_prompt(pkg, rule, example=example)
    you_key = '<span data-label="You"><i class="k k-you"></i></span>' if ASK_SELF_RATINGS else ''
    cards = [_row(k, i, t, d, rows[k], ratings[k], result, confident,
                  show_ratings=ASK_SELF_RATINGS and k != 'talks', flagged=k == lead,
                  sample_context=sample_context)
             for i, (k, t, d) in enumerate(zip(KEYS, REPORT_SIGN_NAMES, REPORT_SIGN_DESCRIPTIONS), 1)]
    history, method = (''.join(parts) for parts in zip(*cards))
    partial_key = ('<span data-label="Partly measured"><i class="k k-partial"></i></span>'
                   if 'dial partial' in history else '')
    history = f'<div class="gauges" data-contract="diagnostic.gauges">{history}</div>'
    if not sample_context[0] and any(
            row['kind'] == 'range' and row.get('reason') == 'sparse' for row in rows.values()):
        counts = pkg.get('counts') or {}
        sessions = run.get('sessions', counts.get('sessions', 0))
        days = run.get('active_days', counts.get('active_days', 0))
        if sessions is not None and days is not None and (sessions < 20 or days < 7):
            history += (f'<p class="m-note">Found {sessions:,} {_noun(sessions, "session")} on '
                        f'{days:,} active {_noun(days, "day")} on this computer. Run the Checkup on '
                        'the computer where you do most of your AI work, or point CODEX_HOME or '
                        'CLAUDE_CONFIG_DIR at that history.</p>')
    lamp_panel = lamp_panel_html(dict(zip(KEYS, REPORT_SIGN_NAMES)),
                                {k: sign_tone(rows[k])[0] for k in KEYS}, lead)
    scales = scales_html(you_key=you_key, partial_key=partial_key)
    fonts_path = report.HERE / 'report-fonts.css'
    fonts = fonts_path.read_text(encoding='utf-8') if fonts_path.is_file() else ''
    logo = b64encode((report.HERE / BRAND_LOGO).read_bytes()).decode('ascii')
    measured_intro = history_scope({} if example else pkg)
    incomplete = bool(pkg.get('scan_reasons'))
    headline_title = 'One adjustment worth trying' if lead else 'Your 8Hats AI Executive Checkup'
    gap_copy = (f'<b>{esc(kicker)}</b> · ' if kicker else '') + esc(headline)
    disclosure = 'Nothing is sent until you ask your AI assistant to send it: counts, dates, tool versions, setup details.'
    private = 'No project names, message text or ratings.' if ASK_SELF_RATINGS else 'No project names or message text.'
    if au_share.SHARE_EXTENDED:
        disclosure = 'The file for 8Hats contains a summary of how you use AI and details about your setup. Skill, MCP server and plugin names are not included, only their counts. Your chats and file contents are never included in this file. Nothing is sent unless you say yes to uploading this file. The file includes results for five ways of working, activity counts and dates, your time zone, working durations, the share of work at night, usage and estimated cost, as precise figures and as ranges, and details about your AI agent setup (OS, shell, setup model families, the exact labeller model ID (or "other"), and counts of skills, MCP servers and plugins). It includes permission and sandbox settings, hooks, and readings on whether standing instructions reach your AI agents. It also includes how the readings were made and checked, work and handoff patterns, time-saving estimates, and the measure you chose to track, if any. We keep a few basic facts about this computer and your AI assistant — the operating system and its version, the chip type, which assistant you use and its version. To recognise this computer in your account, the Checkup sends a one-way code made from this computer’s system ID and your account; the ID itself never leaves the computer. No computer name, user name, file paths or serial numbers are included. The check removes values that look like keys, tokens or passwords, or hides them with [REDACTED]. It also hides email addresses and full file paths. Only authorized 8Hats staff can see the full contents. In your 8Hats account, you see only a short line (AI agent and OS) and your report. On the Reports page of your 8Hats account, you can delete Checkups one by one or all at once. Uploading saves your Short Report in your 8Hats account → Reports so you can open it there and track changes across runs. Uploading does not opt you in. On a free account, opening the Detailed Report requires joining the 8Hats AI Executive Benchmark publicly or anonymously, sharing only aggregate metrics, never your chats. On a paid plan, you can keep your results private and still open the Detailed Report. If you say no, you keep this report on your computer.'
        private = ''
    method_content = (f'<p>{measured_intro}{esc(coverage)}</p>{method}'
                      f'<p class="cta-note">{disclosure} {private}</p>')
    server_features = ''.join(f'<li><strong>{esc(title)}</strong> — {esc(description)}</li>'
                              for title, description in SERVER_REPORT_FEATURES)
    mechanic_note = '' if incomplete and not lead else f'''<section class="one-thing" aria-labelledby="action"><div>
<h2 id="action">Mechanic’s note · try this now</h2>
<p class="for">{'Optional rule · ' if not lead else ''}<b>{esc(title)}</b></p></div>
<div class="slip"><p class="chat">{esc(paste)}</p>
<blockquote class="rule" id="rule-text" tabindex="-1">{esc(prompt)}</blockquote>
<button class="action-copy" type="button" id="copy-rule">Copy prompt</button> <span id="copy-status" role="status"></span>{COPY_FIELD}</div>
</section>'''
    action_html = f'''<div class="bay">{mechanic_note}
<section class="record" aria-labelledby="next"><div>
<h2 id="next">Open your service record</h2>
<p>Your private group comparison is in your detailed report.</p>
<ul class="server-features">{server_features}</ul></div>
<div><p>Preview what will be shared before you approve.</p>
{report.detail_control(pkg, example=example, shared_copy=True)}</div></section>
</div>'''
    return f'''<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer">
<meta name="diagnostic-report-copy" content="{LOCAL_REPORT_COPY_REV}">
<meta name="design-system" content="8hats/design-system@{report.DESIGN_SYSTEM_COMMIT}">
<title>8Hats Lab · {HEAD}</title>
<style>{fonts}{report.design_tokens()}{report.CSS}{report.SHORT_CSS}{GAUGE_CSS}{LAMP_CSS}{CSS}{SCORECARD_CSS}{DISCLOSURE_CSS}{TASK_AUDIT_CSS if audit else ''}</style></head><body><main class="au-page">
<header class="au-header"><img class="au-brand" alt="8Hats Lab" width="999" height="133" src="data:image/svg+xml;base64,{logo}">
<div class="eyebrow">{HEAD}{' · Example' if example else ''}</div></header>
<section class="checkup-hero" aria-labelledby="checkup"><div>
<h1 id="checkup">{headline_title}</h1>
{scan_banner(pkg)}{sample_banner(pkg)}
{f'<p class="gap-copy">{gap_copy}</p>' if lead or not incomplete else ''}
<div class="checkup-meta">{f'<p class="au-dates">{esc(date_range)}</p>' if date_range else ''}{report.assistant_history_html(pkg)}</div>
</div>{lamp_panel}</section>
<div class="checkup">
<section class="measures" aria-labelledby="five"><h2 id="five">Five signs</h2>
{scales}
<p class="scope">1 · More problems &nbsp; 5 · Fewer. {esc(limits)}</p>
{history}</section>
{scorecard_html(pkg)}{audit}<div class="winback">{"" if incomplete else _winback_html(pkg)}</div>
{action_html}
</div>
<div class="ctas"><div class="cta-col call"><h2>{esc(report.S['call_h'])}</h2>
<p>Get two AI setup changes. Pick a time in the calendar. No account needed. Booking sends none of your Checkup data.</p>
<a class="cta" href="{report.DISCOVERY_CALL_URL}">Book a free 15-minute call</a></div></div>
<div class="hood"><p class="disclaimer">We build and maintain setups; we do not review every answer.</p></div>
<footer class="report-footer">{_manual_upload(example)}
<details class="methodology counting">{_disclosure("method", "report-method", method_content, anchor="methodology")}</details></footer>
{COPY}</main></body></html>
'''
