"""The AU-only local rating stage and run artifacts."""
import json
import os
import sys

import au_audit
from measurement_window import MeasurementWindow
import au_report
import au_share
from au_signs import SIGN_NAMES, SIGNS, _tasks, canonical, readings

# No self-ratings for now, may come back; set True to restore
ASK_SELF_RATINGS = False

RATING_STEPS = tuple(f'au_rating_{i}' for i in range(1, len(SIGNS) + 1))
RATING_OPTIONS = {**{str(n): str(n) for n in range(1, 6)},
                  'not_applicable': au_report.RATING_NOT_APPLICABLE, 'skip': 'Skip'}
BEHAVIOURS = (
    'You give a short brief and get what you meant without explaining again.',
    'Your assistant handles small decisions on its own and asks only when your input matters.',
    'You get work that is ready to use without asking for fixes.',
    'Your assistant starts the next useful piece of work without waiting for a reminder.',
    'Your assistant works things out with other AI agents when it helps, without asking you to relay messages.',
)
def completion_line(report_path, flow):
    if not os.environ.get('DIAGNOSTIC_NO_BROWSER') and flow.has_browser():
        return flow.report_completion(report_path, flow._open(report_path.resolve().as_uri()))
    return flow.report_completion(report_path)


def pending(answers):
    if not ASK_SELF_RATINGS:
        return None
    return next((step for step in RATING_STEPS if answers.get(step, {}).get('value') not in RATING_OPTIONS), None)


def question(step):
    i = RATING_STEPS.index(step)
    return f'{SIGN_NAMES[i]}\n{SIGNS[i]}\n{BEHAVIOURS[i]}\nHow often is this true? (1 = rarely, 5 = consistently)'


def intro(step):
    if step == RATING_STEPS[0]:
        return 'Your report shows these optional ratings next to the history counts. ' + au_report.RATING_PRIVACY
    return None


def require_ratings(answers):
    if pending(answers):
        raise SystemExit('The optional ratings step is pending. Run next to rate or skip each sign before continuing.')


def gap_task_starts(session, labels):
    """Estimated task starts among the eligible turns the stratified sample left out after the first labelled one: a
    turn starts a task when it opens a new topic or follows the previous person turn by 30 minutes or more; a labelled
    person turn resets the chain (raw_skeleton.document counts the same starts)."""
    times = session.get('times') or []
    sequence = sorted([(turn[0], None) for turn in session['turns'] if labels.get(turn[1], {}).get('author') == 'person']
                      + [(ei, flag) for ei, flag in session.get('gap_turns', ())])
    previous, count = session.get('prefix_last'), 0
    for ei, flag in sequence:
        if flag is not None and (previous is None or flag or times[ei] - times[previous] >= 1800):
            count += 1
        previous = ei
    return count


def add_results(pkg, state, labels, answers):
    # Ignore ratings saved by earlier runs while keeping the local result schema.
    ratings = {sign: _rating(answers.get(step, {}).get('value')) if ASK_SELF_RATINGS else None
               for step, sign in zip(RATING_STEPS, SIGNS)}
    evidence = state.get('au_evidence')
    bounds = state.get('request', {}).get('measurement_window')
    measurement = MeasurementWindow(**bounds) if bounds else None
    pkg['task_audit'] = au_audit.audit_staged(
        (s['task_audit'] for s in evidence or () if 'task_audit' in s), labels, measurement=measurement,
        include_independent_review=True)
    if pkg['task_audit']['summary']['cross_validation'].get('incomplete_coverage'):
        pkg['incomplete_coverage'] = True
    measures = pkg['measures']
    legacy = readings(evidence, labels, measures)
    result, stops = canonical(evidence, labels, legacy, measures, dropped_lines=state.get('au_dropped_lines'))
    days = pkg['counts']['days']
    counts = measures['coverage']
    task_d = result['metrics']['sent_back']['d']
    if task_d is None:
        task_d = result['metrics']['reminders']['d']
    if evidence is not None and counts['complete']:
        task_d = result['talks_coverage']['t'] + result['talks_coverage']['boundary_excluded']
    full_window_tasks = None
    if 'label_starts' in state and evidence is not None and counts['complete']:
        full_window_tasks = task_d
        # The older prefix was not labeled. Count structural starts there and
        # avoid counting its continuation at the label boundary as a second start.
        for session in evidence:
            prefix = session['excluded_task_starts']
            first = next((labels[turn[1]] for turn in session['turns']
                          if labels[turn[1]]['author'] == 'person'), None)
            full_window_tasks += prefix - bool(prefix and first and first['kind'] != 'new_task')
            full_window_tasks += gap_task_starts(session, labels)
    run = dict(start_date=pkg['window']['start_date'], end_date=pkg['window']['end_date'], days=days,
               provider=state['agent'], sdk_included=state.get('au_sdk_included', False),
               window_mode=state.get('au_window_mode', {14: 'default', 30: 'fallback'}.get(days, 'custom')),
               sessions=pkg['counts']['sessions'], tasks=task_d or 0, active_days=pkg['counts']['active_days'],
               items=counts['items'], labelled=counts['labelled'],
               quality=('incomplete' if not counts['complete'] or pkg.get('incomplete_coverage')
                        else 'provisional' if days < 7 or 'label_starts' in state
                        else pkg.get('quality', 'provisional')))
    talks = result['talks_coverage']
    n, t, u = result['metrics']['closed_solo']['n'], talks['t'], talks['u']
    profiles = state.get('au_providers', {})
    for profile in profiles.values():
        profile.update(person_messages=0, tasks=0)
    for session, provider in zip(evidence or (), state.get('au_provider_order', ())):
        own = [turn for turn in session['turns'] if labels.get(turn[1], {}).get('author') == 'person']
        profiles.setdefault(provider, {'sessions': 0, 'candidate_messages': 0, 'active_days': 0,
                                       'person_messages': 0, 'tasks': 0})
        profiles[provider]['person_messages'] += len(own)
        profiles[provider]['tasks'] += len(_tasks(own, labels))
    pkg['providers'] = profiles
    pkg['au_signs'] = dict(readings=legacy, self_ratings=ratings, canonical=result, run=run, stops=stops,
                           approval_share=stops['approval']/stops['total'] if stops['total'] else None,
                           talks_missing_bounds=[n/t, (n+u)/t] if t else None)
    if full_window_tasks is not None:
        run.update(labeled_tasks=run['tasks'], tasks=full_window_tasks)
        pkg['au_signs']['full_window_tasks'] = full_window_tasks


def share_v3(a, flow):
    """Emit an explicit cabinet-test preview without touching the v2 export."""
    out = flow.Path(a.out).resolve()
    flow._gate(out, 'consent', work=a.work)
    pkg = flow._try_json(out / 'diagnostic-package.json') or {}
    if pkg.get('_local_only'):
        raise SystemExit(flow.UPLOAD_HOLD if pkg['_local_only'] == 'other' else flow.LOCAL_ONLY)
    pkg = pkg.get('_upload', pkg)
    if 'canonical' not in pkg.get('au_signs', {}):
        raise SystemExit('Run the A-team report before previewing v3.')
    include = ASK_SELF_RATINGS and flow.answered(out, 'au_share_ratings') == 'yes'
    sys.stdout.buffer.write(au_share.bytes_for(pkg, include))
    return 0


def share_ratings(a, flow):
    out = flow.Path(a.out).resolve()
    flow._gate(out, 'consent', work=a.work)
    if not ASK_SELF_RATINGS:
        print('Nothing to include. The upload file is unchanged.')
        return 0
    pkg = flow._try_json(out / 'diagnostic-package.json') or {}
    local = pkg.get('au_signs', {})
    if 'canonical' not in local or 'self_ratings' not in local:
        raise SystemExit('Run the A-team report before changing ratings sharing.')
    # Consent is local and separate from the outbound file. Existing uploads are untouched.
    path = out / flow.ANSWERS_FILE
    answers = flow._try_json(path) or {}
    answers['au_share_ratings'] = {'value': a.choice}
    path.write_text(json.dumps(answers, indent=1, ensure_ascii=False), encoding='utf-8')
    print('Ratings ' + ('included in v3 previews.' if a.choice == 'yes' else 'not included in v3 previews.') +
          ' The upload file is unchanged.')
    return 0


def share_ratings_problems(out, obj, flow):
    pkg = flow._try_json(out / 'diagnostic-package.json') or {}
    opted_in = (ASK_SELF_RATINGS and flow.answered(out, 'consent') == 'yes'
                and flow.answered(out, 'au_share_ratings') == 'yes')
    return [] if au_share.ratings_match(obj, pkg, opted_in) else ['ratings do not match local sharing consent']



def _rating(value):
    if value == 'not_applicable':
        return value
    return int(value) if value in ('1', '2', '3', '4', '5') else None


def clean(work, out, state, answers, answers_file):
    """Once the memo is written, keep no staged AU readings or ratings in the run files."""
    if ('activity_review' in state or 'local_activity_review' in state or 'au_evidence' in state
            or 'au_evidence' in state.get('benchmark_boundary', {})):
        state.pop('upload_state', None)
        state.pop('activity_review', None)
        state.pop('local_activity_review', None)
        state.pop('au_evidence', None)
        state.get('benchmark_boundary', {}).pop('au_evidence', None)
        (work / 'state.json').write_text(json.dumps(state), encoding='utf-8')
    if any(step in answers for step in RATING_STEPS):
        remaining = {key: value for key, value in answers.items() if key not in RATING_STEPS}
        (out / answers_file).write_text(json.dumps(remaining, indent=1, ensure_ascii=False), encoding='utf-8')


def _read_existing_share(path):
    try:
        return json.loads(path.read_bytes())
    except ValueError:
        return None


def withdraw(out, pkg):
    """Remove ratings from an already-rendered local memo and package, and remove ratings from any local v3 result file."""
    local = pkg.get('au_signs') or {}
    if 'self_ratings' not in local:
        return
    del local['self_ratings']
    for name in ('share-checked.json', 'share-check.json'):
        (out / name).unlink(missing_ok=True)
    share = out / 'diagnostic-share.json'
    # A run made by an earlier AU build may still have v3 in the upload slot.
    if 'canonical' in local and share.is_file() and au_share.is_v3(_read_existing_share(share)):
        share.write_bytes(au_share.bytes_for(pkg))
    (out / 'diagnostic-package.json').write_text(json.dumps(pkg, indent=1), encoding='utf-8')
    (out / 'report.html').write_text(au_report.render(pkg), encoding='utf-8')


def provider_profiles(sessions, window, primary, sdk, home, tz, *, bounded=False):
    import diagnose as diagnostic
    import setup_profile as setup
    result = {}
    for provider in ('claude', 'codex', 'antigravity', 'gemini', 'kimi', 'opencode', 'other'):
        selected = [s for s in sessions if s['provider'] == provider]
        if not selected and provider != primary:
            continue
        persons = [e for s in selected for e in s['events'] if e[1] == 'person']
        result[provider] = {'sessions': len(selected), 'candidate_messages': len(persons),
                            'active_days': len({e[0].astimezone(tz).date() for e in persons})}
        if provider == 'other' and provider != primary:
            continue        # another AI agent run in Paseo (structure only): counts, no setup reading; kept off the upload
        result[provider]['setup'] = setup.build_profile(
            selected, window, provider, sdk, home, tz, diagnostic.mechanics(selected)['agent_active_minutes'],
            result[provider]['active_days'], bounded=bounded)
    return result
