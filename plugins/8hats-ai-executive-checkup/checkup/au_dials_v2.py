"""Local A-Team D06a scores and human rework estimate."""

from decimal import Decimal, ROUND_HALF_UP
from fractions import Fraction

from au_metrics import performance_score


def _clamp(value):
    return max(0.0, min(1.0, value))


def _scale(value):
    return 1 + 4 * _clamp(value)


def display(score):
    """Return the displayed tenths and the corresponding D06 enums."""
    if score is None:
        return dict(score=None, displayed=None, label='Not measurable', color='muted')
    if type(score) not in (int, float) or not 1 <= score <= 5:
        raise ValueError('Expected a finite dial score from 1 to 5')
    rounded = float(Decimal.from_float(float(score)).quantize(Decimal('0.1'), rounding=ROUND_HALF_UP))
    if rounded < 2.5:
        label, color = 'Needs attention', '--error'
    elif rounded < 4:
        label, color = 'Room to improve', '--amber'
    else:
        label, color = 'Strong', '--jade'
    return dict(score=score, displayed=rounded, label=label, color=color)


def rule_adherence(setup_profile, telemetry, eligible, checked, *, cursor_rules=False):
    """Require both standing rules and verified checks on eligible edits."""
    if not eligible:
        return None
    values = setup_profile.get('values', {})
    standing = (cursor_rules or (values.get('instructions') or {}).get('present')
                or (values.get('hooks') or {}).get('configured')
                or telemetry.get('instruction_files_present')
                or telemetry.get('addon_counts', {}).get('hooks'))
    return checked / eligible if standing else 0.0


def score_dials(*, tasks_per_month, parallel_share, peak_sessions, subagent_share,
                stretch_p90_minutes, overnight_autonomous_minutes, trifle_rate, reminders_per_task,
                no_proof, review_coverage, rule_coverage, human_return_rate, internal_fix_rate,
                batch_cap_hit, window_days, returned=None, outcome_d=None):
    """Score measured inputs. Unavailable required inputs leave their dial unscored.

    Work Delivered counts task starts per month, not verified outcomes. The rework estimate uses
    the same returned / outcome_d denominator as the first-time dial; both counts are exported
    with tasks_per_month as starts_per_month so a reader can recompute the hours exactly.
    """
    volume = performance_score(tasks_per_month) if tasks_per_month is not None else None
    parallel = None
    if None not in (parallel_share, peak_sessions, subagent_share):
        parallel = _scale(.60 * _clamp(parallel_share / .60)
                          + .20 * _clamp((peak_sessions - 1) / 9)
                          + .20 * _clamp(subagent_share / .50))

    independent = None
    overnight_measured = overnight_autonomous_minutes is not None
    if None not in (stretch_p90_minutes, trifle_rate, reminders_per_task):
        stretch = _clamp(stretch_p90_minutes / 20)
        trifles = _clamp(1 - trifle_rate / .30)
        reminders = _clamp(1 - reminders_per_task / .05)
        if overnight_measured:
            independent = _scale(.40 * stretch + .25 * _clamp(overnight_autonomous_minutes / 600)
                                 + .25 * trifles + .10 * reminders)
        else:
            independent = _scale((.40 * stretch + .25 * trifles + .10 * reminders) / .75)

    proof = None
    # D06a requires observed review coverage for the proof dial.
    if no_proof is not None and review_coverage is not None:
        proof_weight = .60 * (1 - no_proof) + .25 * review_coverage
        proof = _scale(proof_weight / .85 if rule_coverage is None else proof_weight + .15 * rule_coverage)
    first_time = None
    if None not in (human_return_rate, internal_fix_rate):
        first_time = _scale(1 - (human_return_rate + .15 * internal_fix_rate) / .30)
    if returned is not None or outcome_d is not None:
        hours = rework_hours(tasks_per_month, returned, outcome_d)
    else:
        # Rate-only callers (no counts to export): the same half-up rounding on the given rate.
        hours = None if None in (tasks_per_month, human_return_rate) else _half_up_tenths(
            Decimal(tasks_per_month) * Decimal.from_float(float(human_return_rate)) * 15 / 60)

    return dict(work_delivered=display(volume), works_in_parallel=display(parallel),
                works_independently=dict(display(independent), overnight_measured=overnight_measured),
                shows_its_work=dict(display(proof), rule_adherence_measured=rule_coverage is not None,
                                    rule_adherence_coverage=rule_coverage),
                gets_it_right_first_time=display(first_time),
                where_youre_losing_time=dict(human_rework_hours_per_month=hours,
                                            minutes_per_return=15,
                                            capped_sample=bool(batch_cap_hit or window_days < 7),
                                            starts_per_month=tasks_per_month,
                                            returned=returned, outcome_d=outcome_d),
                # from_package sets the report's own #1 choice; without package context there is none.
                priority_dial=None)


def rework_hours(starts_per_month, returned, outcome_d):
    """Monthly hours at 15 minutes per returned task, on the outcome denominator, from the exported integers.

    The one formula every reader uses (producer, share validation, the 8Hats app):
    round_half_up(starts_per_month × returned × 15 / (outcome_d × 60), 1), in exact arithmetic. No binary float.
    """
    if None in (starts_per_month, returned, outcome_d) or outcome_d == 0:
        return None
    return _half_up_tenths(Fraction(starts_per_month * returned * 15, outcome_d * 60))


def _half_up_tenths(value):
    """Round a non-negative exact value half up to one decimal (Decimal ROUND_HALF_UP on the exact value)."""
    value = Fraction(value)
    tenths = (value * 10 + Fraction(1, 2)).__floor__()
    return float(Decimal(tenths) / 10)


def from_package(pkg, *, batch_cap_hit, cursor_rules=False):
    """Adapt the local report's canonical aggregates to the scoring inputs."""
    signs = pkg['au_signs']
    run = signs['run']
    metrics = signs['canonical']['metrics']
    raw = pkg.get('raw_skeleton_v1', {})
    concurrency = raw.get('concurrency', {})
    telemetry = pkg.get('extended_telemetry', {})
    audit = pkg['task_audit']
    review = audit['independent_review']
    evidence = audit['dial_evidence']
    days = run['days']
    starts = run['tasks'] if pkg['measures']['coverage']['complete'] else None
    overnight = concurrency.get('overnight_autonomous_minutes')
    if days < 7 or pkg['window'].get('timezone') == 'UTC':
        overnight = None
    parallel_pct = concurrency.get('parallel_share_pct')
    subagent_pct = telemetry.get('subagent_session_share_pct')
    p90_seconds = raw.get('stretch_distribution', {}).get('p90')
    outcomes = evidence['outcome_tasks']
    returned = review['human_return_tasks_U']
    result = score_dials(
        tasks_per_month=round(starts * 30 / days) if days and starts is not None else None,
        parallel_share=parallel_pct / 100 if parallel_pct is not None else None,
        peak_sessions=concurrency.get('peak_concurrent_sessions'),
        subagent_share=subagent_pct / 100 if subagent_pct is not None else None,
        stretch_p90_minutes=p90_seconds / 60 if p90_seconds is not None else None,
        overnight_autonomous_minutes=overnight * 30 / days if overnight is not None else None,
        trifle_rate=metrics['trifle']['value'],
        reminders_per_task=metrics['reminders']['value'],
        no_proof=metrics['no_proof']['value'],
        review_coverage=review['weighted_coverage_R'],
        rule_coverage=rule_adherence(pkg.get('setup', {}), telemetry, evidence['code_edit_tasks'],
                                     evidence['checked_code_edit_tasks'], cursor_rules=cursor_rules),
        human_return_rate=returned / outcomes if outcomes else None,
        internal_fix_rate=evidence['outcome_internal_fix_tasks'] / outcomes if outcomes else None,
        batch_cap_hit=batch_cap_hit,
        window_days=days,
        returned=returned,
        outcome_d=outcomes,
    )
    # Export the report's own #1 choice so other readers never re-derive it with looser rules.
    import au_report

    dials = {**pkg, 'ateam_v2_dials': result}
    result['priority_dial'] = au_report.v2_priority(dials, au_report.v2_readings(dials))
    return result
