"""Canonical AU history contract. Scores are provisional rules of thumb."""
from __future__ import annotations

from dataclasses import asdict, dataclass
from fractions import Fraction
from math import isfinite
from typing import Literal


SIGN_METRICS = dict(short_brief='short_brief', trifles='trifle', finished='sent_back',
                    ahead='reminders', talks='closed_solo')
MIN_OPPORTUNITIES = 10
STRETCH_MINUTES = 3
GUARD_CAP = 3.5
GUARD_AT = 0.10
REASONS = frozenset({'no_tasks', 'no_passages', 'no_done_claims', 'no_covered_tasks',
                     'no_short_briefs', 'unknown_brief_outcomes', 'no_stretches', 'unsupported_trace', 'labels_missing', 'incomplete_trace',
                     'sparse', 'guard_unknown', 'missing_component', 'short_stretches'})
Reason = Literal['no_tasks', 'no_passages', 'no_done_claims', 'no_covered_tasks',
                 'no_short_briefs', 'unknown_brief_outcomes', 'no_stretches', 'unsupported_trace', 'labels_missing', 'incomplete_trace',
                 'sparse', 'guard_unknown', 'missing_component', 'short_stretches']


@dataclass(frozen=True)
class MetricSpec:
    unit: str
    direction: str
    denominator: str | None
    rule: str
    cuts: tuple[float, ...]
    empty: Reason


METRICS = {
    'short_brief': MetricSpec('fraction', 'higher', 'short_new_tasks', 'higher_au_v1', (.20, .40, .60, .80), 'no_short_briefs'),
    'sustained': MetricSpec('fraction', 'higher', 'tasks_with_stretches', 'sustained_capped_by_reminders', (), 'no_stretches'),
    'repeat': MetricSpec('fraction', 'lower', 'distinct_passages', 'lower_au_v1', (.03, .10), 'no_passages'),
    'trifle': MetricSpec('stops_per_task', 'lower', 'covered_owner_tasks', 'lower_au_v1', (.05, .20), 'no_tasks'),
    'sent_back': MetricSpec('fraction', 'lower', 'all_owner_tasks', 'lower_au_v1', (.05, .10), 'no_tasks'),
    'no_proof': MetricSpec('fraction', 'lower', 'labelled_done_claims', 'lower_au_v1', (.10, .25), 'no_done_claims'),
    'reminders': MetricSpec('reminders_per_task', 'lower', 'tasks_with_stretches', 'lower_au_v1', (.05, .20), 'no_tasks'),
    'stretch': MetricSpec('minutes', 'trend_only', None, 'trend_only', (), 'no_stretches'),
    'closed_solo': MetricSpec('fraction', 'higher', 'covered_exchange_tasks', 'talks_b_v1', (0, .10, .30, .60),
                              'no_covered_tasks'),
}


@dataclass(frozen=True)
class Metric:
    n: int | None
    d: int | None
    value: float | None
    unit: str
    dir: str
    band: str
    reason: Reason | None


@dataclass(frozen=True)
class History:
    kind: Literal['point', 'range', 'fact', 'not_measurable']
    point: float | None
    lo: float | None
    hi: float | None
    n: int | None
    d: int | None
    value: float | None
    unit: str
    reason: Reason | None
    metric: str
    band: str


def bands():
    return {key: dict(rev='au_provisional_1', as_of='2026-12-08', rule=spec.rule, cuts=list(spec.cuts))
            for key, spec in METRICS.items()}


def metric(key, n=None, d=None, *, value=None, reason=None):
    spec = METRICS[key]
    if reason is None:
        if spec.denominator:
            value = n / d if n is not None and d else None
        if value is None:
            reason = spec.empty
    return Metric(n, d, value if not reason else None, spec.unit, spec.direction, key, reason)


def score(key, rate):
    spec = METRICS[key]
    if key == 'closed_solo':
        return 1 if rate == 0 else 2 + sum(rate >= (Fraction(str(cut)) if isinstance(rate, Fraction) else cut)
                                          for cut in spec.cuts[1:])
    if key == 'sustained':
        return 1 + 4 * rate
    if key == 'short_brief':
        return 1 + sum(rate >= cut for cut in spec.cuts)
    lower, upper = spec.cuts
    if rate >= upper:
        return max(1, 2.5 - 1.5 * (rate - upper) / upper)
    if rate >= lower:
        return 2.5 + (upper - rate) / (upper - lower)
    return 5 - 1.5 * rate / lower


def guard_state(back, trifle):
    if back.value is None:
        return 'unknown'
    if back.n * 10 >= back.d and trifle.value is not None:
        h = history('trifle', trifle)
        if max(x for x in (h.point, h.hi) if x is not None) > GUARD_CAP:
            return 'applied'
    return 'clear'


def _wilson_bounds(n, d, z=1.96):
    p = n / d
    scale = 1 + z*z/d
    center = (p + z*z/(2*d)) / scale
    half = z * (p*(1-p)/d + z*z/(4*d*d))**0.5 / scale
    return max(0, center-half), min(1, center+half)


def history(key, m, *, cap=5, fact=None):
    def row(kind, point=None, lo=None, hi=None, reason=None):
        return History(kind, point, lo, hi, m.n, m.d, m.value, m.unit, reason, key, m.band)
    if m.value is None:
        return row('not_measurable', reason=m.reason)
    if fact and (m.d >= MIN_OPPORTUNITIES or fact == 'missing_component'):
        return row('fact', reason=fact)
    # Compare N/K exactly. Only interval endpoints come from a numerical approximation.
    rate = Fraction(m.n, m.d) if key == 'closed_solo' else m.value
    point = min(cap, score(key, rate))
    if m.d >= MIN_OPPORTUNITIES:
        return row('point', point)
    # Event rates can exceed one. Use the whole score scale before pilot calibration,
    # not a binomial CI or a zero-width interval when no events happened.
    if m.unit == 'fraction':
        ends = sorted(score(key, p) for p in _wilson_bounds(m.n, m.d))
        lo, hi = min(ends[0], point), max(ends[1], point)
    else:
        lo, hi = 1, 5
    return row('range', None if fact else point, min(cap, lo), min(cap, hi), fact or 'sparse')


def histories(rows):
    keys = {**SIGN_METRICS, 'short_brief': 'short_brief' if 'short_brief' in rows else 'repeat'}
    result = {sign: history(key, rows[key]) for sign, key in keys.items()}
    guard = guard_state(rows['sent_back'], rows['trifle'])
    result['trifles'] = history('trifle', rows['trifle'], cap=GUARD_CAP if guard == 'applied' else 5,
                                 fact='guard_unknown' if guard == 'unknown' else None)
    if 'sustained' in rows:
        sustained, reminders = rows['sustained'], rows['reminders']
        if sustained.reason == 'no_stretches' and reminders.value is None:
            result['ahead'] = History('fact', None, None, None, reminders.n, reminders.d, None,
                                      reminders.unit, 'no_stretches', 'reminders', reminders.band)
        elif sustained.value == 0:
            result['ahead'] = History('fact', None, None, None, reminders.n, reminders.d, reminders.value,
                                      reminders.unit, 'short_stretches', 'reminders', reminders.band)
        else:
            cap = score('reminders', reminders.value) if reminders.value is not None else 5
            result['ahead'] = history('sustained', sustained, cap=cap if sustained.d and sustained.d >= MIN_OPPORTUNITIES else 5)
            if result['ahead'].kind == 'range' and reminders.value is not None:
                from dataclasses import replace
                h = result['ahead']
                # Sparse reminder rates cannot narrow the displayed interval.
                result['ahead'] = replace(h, point=min(h.point, cap), lo=min(h.lo, cap))
    elif rows['reminders'].value is not None and rows['reminders'].value < METRICS['reminders'].cuts[0]:
        stretch = rows['stretch']
        if stretch.value is None:
            result['ahead'] = history('reminders', rows['reminders'], fact='no_stretches')
        elif stretch.n >= MIN_OPPORTUNITIES and stretch.value < STRETCH_MINUTES:
            result['ahead'] = history('reminders', rows['reminders'], fact='short_stretches')
    two = [history(key, rows[key]) for key in ('sent_back', 'no_proof')]
    measured = [h for h in two if h.point is not None]
    if len(measured) == 1:
        key = measured[0].metric
        result['finished'] = history(key, rows[key], fact='missing_component')
    elif len(measured) == 2:
        h = min(measured, key=lambda v: v.point)
        if any(v.kind == 'range' for v in measured):
            h = History('range', h.point, min(v.lo if v.lo is not None else v.point for v in measured),
                        min(v.hi if v.hi is not None else v.point for v in measured),
                        h.n, h.d, h.value, h.unit, 'sparse', h.metric, h.band)
        result['finished'] = h
    return result


def aggregate(rows, stops, talks):
    return dict(metrics={k: asdict(m) for k, m in rows.items()},
                signs={k: asdict(h) for k, h in histories(rows).items()}, bands=bands(),
                trifle_guard=dict(state=guard_state(rows['sent_back'], rows['trifle']),
                                  cap=GUARD_CAP, at=GUARD_AT, stop_d=stops['total'],
                                  unknown_stops=stops['unknown'], question_window_stops=stops.get('question_window', 0),
                                  question_window_only_tasks=stops.get('window_only_tasks', 0)),
                talks_coverage=talks)


# Interpolate between monthly task-start thresholds.
PERFORMANCE_THRESHOLDS = ((0, 1.5), (100, 2.0), (300, 3.0), (900, 4.0), (2250, 4.5), (4500, 5.0))


def performance_score(tasks_per_month):
    for (low, low_score), (high, high_score) in zip(PERFORMANCE_THRESHOLDS, PERFORMANCE_THRESHOLDS[1:]):
        if tasks_per_month < high:
            return low_score + (high_score - low_score) * (tasks_per_month - low) / (high - low)
    return 5.0


def _percentage(value):
    if type(value) in (int, float) and isfinite(value):
        return max(0.0, min(100.0, value))
    return None


def subscription_observations(usage, activity):
    """Collect measured utilization and coverage for the supported subscriptions."""
    from setup_profile import CLAUDE_TIERS, CODEX_TIERS

    observations = []
    for provider, name, tiers in (('claude', 'Claude', CLAUDE_TIERS), ('codex', 'Codex', CODEX_TIERS)):
        row = usage.get(provider) or {}
        average = _percentage(row.get('avg_last_30d_pct'))
        peak = _percentage(row.get('peak_pct'))
        hits = row.get('rate_limit_hits')
        hits = hits if type(hits) is int and hits > 0 else 0
        tier = row.get('tier')
        known_tier = tier in tiers and tier not in ('unknown', 'other')
        provider_activity = activity.get(provider) or {}
        if not (provider_activity.get('sessions') or provider_activity.get('person_messages')):
            continue
        if known_tier:
            tier_label = {'max_5x': 'Max 5x', 'max_20x': 'Max 20x', 'api': 'API'}.get(tier, tier.title())
            name = f'{name} {tier_label}'
        weeks = row.get('weekly_peaks_pct') or ()
        from statistics import median
        recent = [_percentage(value) for value in weeks[-4:]]
        middle = (_percentage(row['completed_pool_median_pct']) if 'completed_pool_median_pct' in row
                  else median(recent) if len(recent) == 4 and None not in recent else None)
        observations.append(dict(name=name, average=average, median=middle, peak=peak, hits=hits))
    return observations
