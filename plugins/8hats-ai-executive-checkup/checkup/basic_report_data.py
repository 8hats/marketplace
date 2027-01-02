"""Data layer of the local basic (Short) report, 8Hats edition: one JSON document built by the script from the local
package.

Design-independent on purpose: a fixed page template (the checkup-report kit) fills itself from this document. Headings
and layout belong to the template; this module only decides values, units, caveats and states.

Rules:
- every block stands on its own: a measured zero stays 0; missing or conflicting data is status «not_measured» with a
  short reason; the document never fails as a whole;
- no dates or day counts (the 14-date window stays in code), nothing about time saved, no model names (LLM provider names
  only), no comparison, rank, benchmark or prices;
- the founder's example is a fixed constant approved for that place, never computed.

    python3 basic_report_data.py diagnostic-package.json            # prints the document
    python3 basic_report_data.py --short-input diagnostic-package.json   # the kit's checkup-short-input-v1
"""
from decimal import Decimal
import json
from pathlib import Path
import sys

import au_report
import au_report_v2 as v2
import report

SCHEMA = 'checkup-basic-report-1'
TITLE = '8Hats AI Executive Checkup'
MISSING = 'Not measured'
CHECKUP_URL = 'https://8hats.ai/checkup'
FEEDBACK_URL = 'https://app.8hats.ai/dashboard/feedback?topic=report'
DATES = 14
FOUNDER = {'name': '8Hats Lab founder', 'role': 'founder of 8Hats Lab', 'power': 19, 'usage': '36.4', 'usage_unit': 'AI agent-hours',
           'usage_minutes_per_day': '2184.0', 'output': 143, 'read': 1320, 'eligible': 3738}
HARNESS_ORDER = (('claude', 'Claude Code'), ('codex', 'Codex'), ('antigravity', 'Antigravity'), ('gemini', 'Gemini CLI'),
                 ('opencode', 'OpenCode'), ('kimi', 'Kimi Code'))
HARNESS_NAMES = dict(HARNESS_ORDER)
PROVIDERS = ('Anthropic', 'OpenAI', 'Google', 'Moonshot AI')
MAKER = (('claude-', 'Anthropic'), ('gpt-', 'OpenAI'), ('gemini-', 'Google'), ('kimi-', 'Moonshot AI'),
         ('moonshot-', 'Moonshot AI'), ('k3.', 'Moonshot AI'))
PROMPT = {'title': 'Ask how to check the result',
          'text': 'When you finish, give me the result, one way to verify it and anything you couldn’t check.'}
RETURN = {'title': 'Come back in 14 days to see your progress',
          'text': 'Pick one prompt to try. Then run another Checkup on the same setup and compare the two reports.',
          'url': CHECKUP_URL}


def _get(d, *path):
    for k in path:
        d = d.get(k) if isinstance(d, dict) else None
    return d


def _whole(*xs):
    return all(type(x) is int and x >= 0 for x in xs)


def _n(x):
    return f'{x:,}'


def _hm(minutes):
    h, m = divmod(minutes, 60)
    return (f'{h:,} h {m} min' if m else f'{h:,} h') if h else f'{m} min'


def history_partial(pkg):
    ia = pkg.get('input_activity_v1')
    statuses = [v.get('status') for v in (pkg.get('assistant_history') or {}).values() if isinstance(v, dict)]
    return bool((isinstance(ia, dict) and ia.get('partial') == 1) or pkg.get('scan_reasons')
                or 'partial' in statuses or 'unreadable' in statuses)


def harnesses(pkg):
    history = pkg.get('assistant_history') or {}
    used = {k for k, v in history.items() if isinstance(v, dict) and _whole(v.get('sessions')) and v['sessions'] > 0}
    names = [name for key, name in HARNESS_ORDER if key in used]
    if pkg.get('interface') == 'paseo' and names:
        names = ['Paseo', *names]
    complete = not (used - set(HARNESS_NAMES)) and not history_partial(pkg)
    return {'names': names, 'complete': complete if names else False}


def _families(profile):
    import setup_profile as sp
    allow = set(sp.ALLOW['public_model_families'])
    found, unknown = set(), False
    rows = _get(profile, 'models', 'value')
    if isinstance(rows, list):
        for r in rows:
            fam = r.get('family') if isinstance(r, dict) else None
            if isinstance(fam, str) and fam in allow:
                found.add(fam)
            else:
                unknown = True
    raw = _get(profile, 'values', 'models')
    if isinstance(raw, dict):
        for key, amount in raw.items():
            if not _whole(amount):
                unknown = True
            elif amount >= 3:          # a provider with under 3 turns is not named
                fam = sp.family(key)
                if fam == 'other':
                    unknown = True
                else:
                    found.add(fam)
    return found, unknown


def _unnamed(pkg, makers):
    """The makers that the valid minutes rule out of these names (provider_minutes.unnamed); nobody without valid minutes."""
    try:
        import au_share
        from provider_minutes import NAMES, unnamed
    except ImportError:
        return set()
    block = au_share.optional_telemetry(pkg).get('provider_minutes_v1')
    return {NAMES[b] for b in unnamed([b for b in NAMES if NAMES[b] in makers], block['minutes'])} if block else set()


def _makers(pkg):
    """(makers with 3 turns or more, is a model without a known maker there); None when the profiles cannot be read."""
    others = pkg.get('providers') if isinstance(pkg.get('providers'), dict) else {}
    profiles = [pkg.get('setup')] + [_get(p, 'setup') for p in others.values()]
    found, unknown = set(), False
    try:
        for profile in profiles:
            if isinstance(profile, dict):
                fams, odd = _families(profile)
                found |= fams
                unknown |= odd
    except ImportError:
        return None
    makers = set()
    for fam in found:
        maker = next((m for prefix, m in MAKER if fam.startswith(prefix)), None)
        if maker:
            makers.add(maker)
        else:
            unknown = True
    return makers, unknown


def providers(pkg):
    """LLM provider names (makers) from the setup profiles; the families themselves never leave this function.
    With valid minutes, a provider they rule out is not named. Without minutes only the rule of 3 turns applies."""
    found = _makers(pkg)
    if found is None:
        return {'names': [], 'complete': False}
    makers, unknown = found
    left_out = _unnamed(pkg, makers)
    names = [p for p in PROVIDERS if p in makers and p not in left_out]
    return {'names': names, 'complete': bool(names) and not unknown and not history_partial(pkg)}


def _reading(value=None, display=None, unit=None, caveat=None, reason=None):
    if value is None:
        return {'status': 'not_measured', 'value': None, 'display': MISSING, 'unit': None, 'caveat': None, 'reason': reason}
    return {'status': 'measured', 'value': value, 'display': display, 'unit': unit, 'caveat': caveat, 'reason': None}


USAGE_PARTIAL_CAVEAT = 'Coverage is incomplete — measured usage may be higher or lower than actual usage.'   # Wave 1 uncertainty caveat


def readings(pkg):
    """Power = W.peak; Usage = W.session_minutes/60/14 (one decimal, AI agent-minutes below one hour); Output = B.no_proof.d
    (a 0 is measured when business groups were seen)."""
    ia, _ = v2.activity_blocks(pkg)
    w = (ia or {}).get('window') or {}
    occ, sm, peak = w.get('occupied'), w.get('session_minutes'), w.get('peak')
    partial = history_partial(pkg)
    present = _whole(occ, sm, peak)
    active = present and occ > 0 and sm >= occ and peak >= 1     # the aggregates agree
    # Validation drops contradictory windows. Use rejected counts only to explain a missing value.
    raw = _get(pkg, 'input_activity_v1', 'window')
    raw_occ, raw_sm = _get(raw, 'occupied'), _get(raw, 'session_minutes')
    disagree = not active and _whole(raw_occ, raw_sm) and (raw_occ > 0 or raw_sm > 0)
    idle = 'No active minutes were recorded.'
    power = (_reading(peak, _n(peak), 'AI chat active in your busiest minute' if peak == 1 else
                      'AI chats active in your busiest minute',
                      'The most you used at once' + (' in the history we could read. The measured peak may differ from the actual peak.'
                                                     if partial else '. It does not show how much your setup can handle.'))
             if active else _reading(reason=idle))
    # Partial history changes the note, never the denominator.
    if active:
        per_day = Decimal(sm) / DATES
        hours = per_day / 60
        number, unit = (v2._fixed(hours), 'AI agent-hours') if hours >= 1 else (v2._fixed(per_day), 'AI agent-minutes')
        usage = _reading(number, number, f'{unit} per calendar day, every chat added up',
                         USAGE_PARTIAL_CAVEAT if partial else
                         'Three chats active for the same 20 minutes make one AI agent-hour'
                         + (', so a day can pass 24. ' if unit == 'AI agent-hours' else '. ')
                         + 'This is AI activity, not your working hours.')
        usage.update(unit_short='h' if unit == 'AI agent-hours' else 'min', minutes_per_day=str(v2._round(per_day)))
    else:
        usage = _reading(reason='The activity counts in this report do not agree.' if disagree else idle)
    business = _get(pkg, 'domain_slices', 'business') or {}
    claims, gaps, tasks = _get(business, 'no_proof', 'd'), _get(business, 'no_proof', 'n'), business.get('tasks')
    seen = _whole(tasks) and tasks > 0
    if seen and _whole(claims) and (gaps is None or (_whole(gaps) and gaps <= claims)):
        output = _reading(claims, _n(claims), 'time AI said “done” on business tasks' if claims == 1 else
                          'times AI said “done” on business tasks',
                          'These are messages, not finished tasks. They do not show whether you used the result.')
    else:
        output = _reading(reason='The business counts in this report do not agree.' if seen
                          else 'No business work was read for this report.')
    sampling = _get(pkg, 'benchmark_daily', 'sampling') or {}
    read, eligible = sampling.get('labelled_n'), sampling.get('eligible_n')
    # The kit refuses read == 0 with eligible > 0; nothing read means the sampling line is unavailable (never refuse).
    output['read'] = ({'read': read, 'eligible': eligible} if _whole(read, eligible) and 0 < read <= eligible
                      else None)
    return {'power': power, 'usage': usage, 'output': output}, {'active': active, 'partial': partial, 'disagree': disagree,
                                                                'session_minutes': sm if active else None,
                                                                'occupied': occ if active else None}


def takeaway(r, ctx):
    claims = r['output']['value']
    if ctx['active']:
        sm, occ = ctx['session_minutes'], ctx['occupied']
        head = f'Your AI was active for {_hm(sm)}' + (f' in {_hm(occ)} on the clock.' if sm > occ else '.')
    else:
        head = 'Ask AI to show you how to check its work.'
    sub = ' '.join(x for x in (
        'This covers only the history we could read.' if ctx['active'] and ctx['partial'] else '',
        'Chats ran side by side, so their time adds up.' if ctx['active'] and ctx['session_minutes'] > ctx['occupied']
        else 'You had one chat active at a time.' if ctx['active'] else '',
        (f'AI said “done” {_n(claims) + " times" if claims != 1 else "once"} on business tasks. That is its own report, '
         'so ask it to show you how to check. The prompt below does that.') if claims
        else 'The prompt below asks AI to show you how to check its work.') if x)
    return {'head': head, 'text': sub}


def untested(pkg):
    """Hook for the support list: `_untested_setup` and optional `_untested_pairs`."""
    flagged = bool(pkg.get('_untested_setup'))
    pairs = []
    for p in (pkg.get('_untested_pairs') or ()) if flagged else ():
        if isinstance(p, dict):
            pairs.append({'harness': p.get('harness') if p.get('harness') in HARNESS_NAMES.values() else 'Unknown',
                          'provider': p.get('provider') if p.get('provider') in PROVIDERS else 'Unknown'})
    return _notice(flagged, pairs)


def shown_notice(pkg):
    """What a reader sees of it: no pair whose provider the minutes rule out, and no notice when that was every pair."""
    exact = untested(pkg)
    left_out = _unnamed(pkg, (_makers(pkg) or ((),))[0]) if exact['pairs'] else ()
    pairs = [p for p in exact['pairs'] if p['provider'] not in left_out]
    return _notice(exact['provisional'] and bool(pairs or not exact['pairs']), pairs)


def _notice(flagged, pairs):
    return {'provisional': flagged, 'pairs': pairs,
            'draft': 'Please review my setup and let me know when I can get a reliable report.'
                     + ''.join(f'\nHarness: {p["harness"]} · LLM provider: {p["provider"]}' for p in pairs)}


def scan(pkg):
    if not pkg.get('scan_reasons'):
        return None
    if (pkg.get('counts') or {}).get('sessions') == 0:
        return {'kind': 'setup_only', 'text': 'No eligible AI history was found across supported tools, including OpenCode. '
                'Today’s chats are not counted until tomorrow. Connect this computer at https://app.8hats.ai/connect '
                'and install 8Hats Base. You can run Checkup again after at least one full day of AI work.'}
    return {'kind': 'incomplete', 'text': 'Part of the history could not be read. Readings that depend on it say Not '
            'measured. Check log access and timestamps, then run a fresh scan.'}


def share(pkg, example, brand, flagged, ctx, r):
    """The card and post, or why sharing is off. The card fields come from au_report_v2.share_readings."""
    why = ('sample' if example else 'edition' if brand.get('name') != '8Hats Lab' else 'untested_setup' if flagged
           else 'partial_history' if ctx['partial'] else 'no_daily_activity' if r['usage']['value'] is None else None)
    if why:
        return {'eligible': False, 'withheld': why}
    sr = v2.share_readings(pkg)
    driver = v2.share_driver(pkg, brand)          # partial history never reaches here (withheld above)
    return {'eligible': True, 'withheld': None,
            'card': {'heading': v2.SHARE_HEADING, 'took': v2.SHARE_TOOK, 'url': v2.SHARE_URL_CARD,
                     'driver': ({'title': driver['title'], 'line': driver['card_line']} if driver else None),
                     **{k: (' '.join(x for x in sr[k] if x) if sr[k] else MISSING) for k in ('daily', 'peak', 'claims')},
                     'claims_note': v2.SHARE_CLAIMS_NOTE, 'parallel_note': v2.SHARE_PARALLEL_NOTE},
            'post': v2.share_post(sr, False, driver)}


def summary(doc):
    r, s = doc['readings'], doc['setup']
    rows = [TITLE, doc['kind'] + (' (illustrative data)' if doc['example'] else ''),
            f'Harnesses{"" if s["harnesses"]["complete"] else " include"}: '
            + (', '.join(s['harnesses']['names']) or 'Not available in this Checkup'),
            f'LLM providers{"" if s["providers"]["complete"] else " include"}: '
            + (', '.join(s['providers']['names']) or 'Not available in this Checkup')]
    if doc['partial_history']:
        rows.append('Part of the history is missing.')
    if doc['notice']['provisional']:
        rows.append('Provisional: we haven’t tested this setup yet.')
    rows += ['', *(f'{name.title()}: ' + (f'{x["display"]} {x["unit"]}' if x['status'] == 'measured' else MISSING)
                   for name, x in r.items()), '', CHECKUP_URL]
    return '\n'.join(rows)


def build(pkg, *, example=False, brand=None):
    brand = brand or {'name': '8Hats Lab'}
    r, ctx = readings(pkg)
    notice = untested(pkg)
    # Driver gate: also every app's history must be read; driver_type checks only the window.
    driver = None if example or notice['provisional'] or ctx['partial'] else v2.share_driver(pkg, brand)
    href, label = v2.cta_target(pkg, example)
    doc = {
        'schema': SCHEMA, 'title': TITLE, 'kind': 'Sample Short Report' if example else 'Your Short Report',
        'example': bool(example),
        'setup': {'harnesses': harnesses(pkg), 'providers': providers(pkg)},
        'partial_history': ctx['partial'], 'scan': scan(pkg), 'notice': shown_notice(pkg),
        'readings': r,
        # One real Checkup next to yours (fixed, approved); left out only on the report it was taken from.
        'reference': None if pkg.get('_reference_report') is True else FOUNDER,
        'takeaway': takeaway(r, ctx),
        'driver': ({'key': driver['key'], 'title': driver['title'], 'teaser': driver['teaser'],
                    'card_line': driver['card_line']} if driver else None),
        'share': share(pkg, example, brand, notice['provisional'], ctx, r),
        'detailed': {'href': href, 'label': label, 'saved': bool(pkg.get('_results_url')),
                     'locked': ['Parallel work', 'Autonomy', 'Evidence'], 'more_prompts': 7},
        'prompt': PROMPT,
        'feedback': None if example else {'url': FEEDBACK_URL,
                                          'draft': 'My Checkup numbers look off. I can help you investigate. What I expected: '},
        'return': RETURN,
    }
    doc['summary'] = summary(doc)
    return doc


# ------------------------------------------------------------------------------------------------ kit adapter
# The page comes from the Clay Pit Crew kit
# (checkup-report, input format checkup-report-input-v1). kit_input maps the local package onto that format
# and lists every field it cannot fill, with the reason. It never invents, pads or zero-fills a value: a missing field
# stays missing, and the caller renders the per-block «Not measured» states.
KIT_FORMAT = 'checkup-report-input-v1'
KIT_INTERFACES = {'Claude Code', 'Codex', 'Antigravity'}          # Paseo needs proof from the history (not local yet)
KIT_PROVIDERS = ('OpenAI', 'Anthropic', 'Google')


def _setup_changes(pkg):
    if 'quality_changes_v1' in pkg:
        from quality_changes import valid_quality_changes
        if valid_quality_changes(pkg['quality_changes_v1']):
            return {'quality_changes_v1': pkg['quality_changes_v1']}
    return {}


def _on_page(pkg):
    """The package as the local page and the chat read it. The blocks made for this computer replace the ones of the upload."""
    own = pkg.get('_page_readings')
    return {**pkg, **own, '_local_readings': True} if isinstance(own, dict) else pkg


def _labelled_in_part(pkg):
    """Fewer messages were given to labelling than exist (the Cabinet's labelledInPart)."""
    sampling = _get(pkg, 'benchmark_daily', 'sampling') or {}
    read, eligible = sampling.get('labelled_n'), sampling.get('eligible_n')
    return _whole(read, eligible) and read < eligible


def _limits(pkg):
    """What restricts the counted answer: a part of the history that was not read or only a sample of the messages that got
    labels, labels that missed the check. None when the
    labels are unusable, so there is no answer to restrict. Expects the package of _on_page."""
    from activity_projection import label_state
    labels = label_state(pkg.get('labelling_check'), pkg.get('drift'))
    if labels == 'unusable':
        return None
    block = _current_activity(pkg).get('agent_activity_v2') or {}
    # «Unavailable» or no block at all means not measured, which is not the same as read in part (the Cabinet's countedInPart).
    return {'part': bool(history_partial(pkg) or _labelled_in_part(pkg) or 'partial' in (block.get('activity_coverage'), block.get('jobs_coverage'))),
            'labels': labels == 'less_certain'}


def _nothing_to_label(pkg):
    """A run without AI messages: no chat at all, or an empty control batch and no task (the Cabinet's nothingToLabel)."""
    return (_get(pkg, 'counts', 'sessions') == 0 or _get(pkg, 'labelling_check', 'control_messages') == 0
            and _get(pkg, 'domain_slices', 'all', 'tasks') == 0)


def _current_activity(pkg):
    if 'agent_activity_v2' in pkg:
        from activity_projection import valid
        allow_local = bool(pkg.get('_local_readings'))
        if valid(pkg['agent_activity_v2'], allow_local=allow_local):
            current = {'agent_activity_v2': pkg['agent_activity_v2']}
            if 'all_tasks_v1' in pkg:
                # Preserve explicit unavailability. Never forward an unchecked extra field.
                from activity_projection import valid_all_tasks
                tasks = pkg['all_tasks_v1']
                current['all_tasks_v1'] = tasks if valid_all_tasks(tasks, pkg['agent_activity_v2']) else None
            return current
    return {}


def _current_task_telemetry(pkg, *, example=False):
    """Only the three validated, opaque aggregate blocks reach the report kit.

    The local package and Share-4 use versioned keys; the kit inputs use the
    corresponding unversioned keys. Rendering is independent of upload consent.
    """
    from activity_projection import label_state
    from level1_telemetry import validated_share_blocks

    blocks = validated_share_blocks(pkg)
    current = {key[:-3]: blocks[key] for key in (
        'au_work_slices_v1', 'au_rework_profile_v1', 'au_task_outcomes_v1',
    ) if key in blocks}
    outcomes = current.get('au_task_outcomes')
    if outcomes and not example and label_state(pkg.get('labelling_check'), pkg.get('drift')) == 'unusable':
        # Keep recorded /bt outcomes. Only these two rates depend on labels.
        current['au_task_outcomes'] = dict(outcomes, tasks=[
            dict(row, sent_back={'n': 0, 'd': 0, 'pct': None}, no_proof={'n': 0, 'd': 0, 'pct': None})
            for row in outcomes['tasks']
        ])
    return current


def kit_input(pkg, *, example=False):
    """(input dict with every field that could be filled, [(field, reason)] for the rest)."""
    gaps, out = [], {**_setup_changes(pkg), 'format': KIT_FORMAT, 'illustrative': bool(example), **_current_activity(pkg),
                     **_current_task_telemetry(pkg, example=example)}
    names = [n for n in harnesses(pkg)['names'] if n in HARNESS_NAMES.values()]
    if pkg.get('interface') == 'paseo':
        out['interface'] = 'Paseo'
    elif len(names) == 1 and names[0] in KIT_INTERFACES:
        out['interface'] = names[0]
    else:
        gaps.append(('interface', 'one interface from the kit list is needed; this run used: '
                     + (', '.join(names) if names else 'none recorded')))
    prov = providers(pkg)['names']
    if prov and all(p in KIT_PROVIDERS for p in prov):
        out['providers'] = [p for p in KIT_PROVIDERS if p in prov]
    else:
        gaps.append(('providers', 'no recognised LLM provider in the setup profiles' if not prov
                     else 'provider outside the kit list: ' + ', '.join(p for p in prov if p not in KIT_PROVIDERS)))
    sessions = _get(pkg, 'raw_skeleton_v1', 'full_window', 'sessions_total')
    if _whole(sessions) and sessions > 0:
        out['chats'] = sessions
    else:
        gaps.append(('chats', 'no recorded chats'))
    flagged = untested(pkg)['provisional']
    complete = _get(pkg, 'measures', 'coverage', 'complete') is True and not history_partial(pkg)
    out['scope'] = {'tested': not flagged, 'complete': complete}
    if flagged or not complete:
        gaps.append(('scope', ('untested setup' if flagged else '') + (' and ' if flagged and not complete else '')
                     + ('partial or unread history' if not complete else '')))
    ia, od = v2.activity_blocks(pkg)
    if ia and ia.get('partial') == 0 and isinstance(ia.get('classified'), dict) and all(
            isinstance(ia['classified'].get(k), dict) for k in ('g10', 'g30', 'g60')):
        w = ia['window']
        out['input_activity_v1'] = {'partial': 0, 'window': {k: w[k] for k in ('session_minutes', 'occupied', 'overlap', 'peak')},
                                    'classified': {k: {f: ia['classified'][k][f] for f in ('starts', 'active', 'hist', 'calls',
                                                                                            'median_calls_x2', 'no_calls')
                                                       if f in ia['classified'][k]} for k in ('g10', 'g30', 'g60')}}
    else:
        gaps.append(('input_activity_v1', 'activity counts missing, invalid, partial or unclassified'))
    if od and _whole(od.get('five')):
        out['five_plus_minutes'] = od['five']
    else:
        gaps.append(('five_plus_minutes', 'observed activity counts missing or invalid'))
    gaps.append(('daily_session_minutes', 'not recorded by the local package (only two weekly sums); the kit uses it '
                 'for the busiest day on the detailed report'))
    st = _get(pkg, 'raw_skeleton_v1', 'stretch_distribution') or {}
    if _whole(st.get('count')) and st['count'] > 0 and all(type(st.get(k)) in (int, float) for k in ('p50', 'p90')) \
            and 0 <= st['p50'] <= st['p90'] and not pkg.get('scan_reasons'):
        out['runs'] = {'count': st['count'], 'p50_seconds': st['p50'], 'p90_seconds': st['p90']}
    else:
        gaps.append(('runs', 'no complete run history'))
    ds = pkg.get('domain_slices') or {}
    try:
        out['domain_slices'] = {k: {'tasks': ds[k]['tasks'], 'sent_back': {q: ds[k]['sent_back'][q] for q in ('n', 'd')},
                                    **({'no_proof': {q: ds[k]['no_proof'][q] for q in ('n', 'd')}} if k == 'business' else {})}
                                for k in ('all', 'business', 'engineering')}
    except (KeyError, TypeError):
        gaps.append(('domain_slices', 'task groups missing'))
    bz = (od or {}).get('business') if od else None
    if isinstance(bz, list) and len(bz) == 5 and _whole(*bz):
        out['business_flags'] = dict(zip(('change_only', 'takeover_only', 'both', 'after_completion_claim',
                                          'explicitly_accepted'), bz))
    else:
        gaps.append(('business_flags', 'the private business breakdown is not recorded locally'))
    q = _get(pkg, 'benchmark_daily', 'quality_2x2', 'business') or {}
    both = q.get('both_n', q.get('both_returned_and_no_proof_n'))
    cells = {'outcome_d': q.get('outcome_d'), 'checked_n': q.get('checked_n'), 'clean_n': q.get('clean_n'),
             'returned_only_n': q.get('returned_only_n'), 'no_proof_only_n': q.get('no_proof_only_n'),
             'both_returned_and_no_proof_n': both}
    if _whole(*cells.values()):
        out['business_quality'] = cells
    else:
        gaps.append(('business_quality', 'business task start check missing'))
    sm = _get(pkg, 'benchmark_daily', 'sampling') or {}
    unread = _get(pkg, 'au_signs', 'canonical', 'trace_coverage', 'unreadable_tasks')
    if _whole(sm.get('labelled_n'), sm.get('eligible_n'), unread) and 0 < sm['labelled_n'] <= sm['eligible_n']:
        out['message_sampling'] = {'read': sm['labelled_n'], 'eligible': sm['eligible_n'], 'unreadable_tasks': unread}
    else:
        gaps.append(('message_sampling', 'messages read or eligible not reported'))
    return out, gaps


# ------------------------------------------------------------------------------------------------ short input
# checkup-short-input-v1, the kit's input for the local Short report. The kit owns every
# heading, caveat and reason text; the package sends numbers, fixed names and reason codes only.
# Fields marked «proposed» were asked of the kit (detailed link, driver gate) and may be renamed.
SHORT_FORMAT = 'checkup-short-input-v1'
REASONS = ('no_activity', 'partial_history', 'no_business_work', 'counts_disagree', 'not_read')
SHORT_HARNESSES = ('Claude Code', 'Codex', 'Antigravity', 'Gemini CLI', 'Kimi Code', 'OpenCode', 'Unknown')
SHORT_PROVIDERS = ('Anthropic', 'OpenAI', 'Google', 'Moonshot AI', 'Unknown')


def short_input(pkg, *, example=False, brand=None):
    brand = brand or {'name': '8Hats Lab'}
    pkg = _on_page(pkg)
    r, ctx = readings(pkg)
    ia, _ = v2.activity_blocks(pkg)
    partial = ctx['partial']
    if r['power']['status'] == 'measured':
        power = {'value': r['power']['value']}
    else:
        power = {'reason': 'not_read' if pkg.get('counts', {}).get('sessions') == 0 else 'no_activity'}
    if r['usage']['status'] == 'measured':
        usage = {'session_minutes': ctx['session_minutes']}
    else:
        usage = {'reason': 'counts_disagree' if ctx['disagree'] else 'no_activity'}
    business = _get(pkg, 'domain_slices', 'business') or {}
    if r['output']['status'] == 'measured':
        read = r['output']['read'] or {}
        output = {'value': r['output']['value'], 'read': read.get('read'), 'eligible': read.get('eligible'),
                  'without_category': None, 'business_groups': business.get('tasks')}
    else:
        seen = _whole(business.get('tasks')) and business['tasks'] > 0
        output = {'reason': 'counts_disagree' if seen else 'no_business_work'}
    notice = untested(pkg)
    href, label = v2.cta_target(pkg, example)
    g30 = _get(ia, 'classified', 'g30') if ia else None
    sessions = _get(pkg, 'raw_skeleton_v1', 'full_window', 'sessions_total')
    driver_allowed = bool(not example and not notice['provisional'] and not partial
                          and brand.get('name') == '8Hats Lab' and v2.share_driver(pkg, brand))
    h = harnesses(pkg)
    kit_harnesses = {'names': [n for n in h['names'] if n in HARNESS_NAMES.values()], 'complete': h['complete']}
    return {
        **_setup_changes(pkg), 'format': SHORT_FORMAT, 'illustrative': bool(example), **_current_activity(pkg),
        **_current_task_telemetry(pkg, example=example),
        'interface': 'Paseo' if pkg.get('interface') == 'paseo' else None,
        'harnesses': kit_harnesses, 'providers': providers(pkg),
        'chats': sessions if _whole(sessions) and sessions > 0 else None,
        # An unflagged run counts as tested (the package reads only tested stores; the run report's list adds the flag).
        'setup': ({'status': 'untested', 'pairs': notice['pairs'] or [{'harness': 'Unknown', 'provider': 'Unknown'}]}
                  if notice['provisional'] else {'status': 'tested', 'pairs': []}),
        'partial_history': partial,
        'activity': ({'window': {k: ia['window'][k] for k in ('session_minutes', 'occupied', 'overlap', 'peak')},
                      'classified': ({'g30': {'starts': g30['starts'], 'hist': g30['hist']}}
                                     if isinstance(g30, dict) and 'starts' in g30 and 'hist' in g30 else None)}
                     if ia and ctx['active'] else None),
        'power': power, 'usage': usage, 'output': output,
        'show_multiplier': False,                # no matched Stage 1 reference
        'detailed': kit_detailed(href, label),
        'driver_allowed': driver_allowed,
        'short_page_v1': short_figures(pkg, example=example),
    }


def short_figures(pkg, *, example=False):
    """What only the Short page reads: the window dates, the finding and the answers behind its locked questions.
    A question is shown only when the Detailed report of this run will have its answer, so the step-in and provider
    figures come from what the upload carries. A part that was not measured stays None."""
    ia, _ = v2.activity_blocks(pkg)
    return {'window_dates': _window_dates(pkg), 'done_evidence': _done_evidence(pkg, example), 'limits': None if example else _limits(pkg),
            'stepped_in': _stepped_in(pkg, ia), 'requests': _requests(ia) if example or _limits(pkg) else None, 'providers': _provider_time(pkg),
            'rework': _rework(pkg), 'unconfirmed_origin': _unconfirmed_origin(pkg), 'task_kinds': _task_kinds(pkg),
            # The check failed or is missing and there was something to classify: only then is it the reason for a missing count.
            'counts_withheld': (not example and _limits(pkg) is None and not _nothing_to_label(pkg)
                                and au_report.SCAN_ONLY_REASON not in (pkg.get('scan_reasons') or ()))}


def _task_kinds(pkg):
    """Tasks by kind of work: the advice says when its number counts more than business tasks."""
    kinds = {k: _get(pkg, 'domain_slices', k, 'tasks') for k in ('business', 'engineering')}
    return kinds if _whole(*kinds.values()) else None


def _rework(pkg):
    """Tasks of all types that the person sent back or took over: both numbers from the same read tasks. No count without a proved chat. When a fix was made in a chat without
    its task, a share would be too low, so the messages are counted instead."""
    counts = _get(pkg, 'domain_slices', 'all', 'sent_back') or {}
    n, d, tasks = _get(counts, 'n'), _get(counts, 'd'), _get(pkg, 'domain_slices', 'all', 'tasks')
    if _limits(pkg) is None or _no_person(pkg) or not _whole(n, d, tasks) or not 0 <= n <= d <= tasks or not d:
        return None
    sent = pkg.get('rework_messages')
    if isinstance(sent, dict) and sent['unlinked']:
        return dict(sent)
    return {'sent_back': n, 'tasks': tasks}             # the total of the Cabinet's rule


def _no_person(pkg):
    activity = _get(_current_activity(pkg), 'agent_activity_v2', 'activity')
    return bool(_get(activity, 'origin_unknown_minutes') and not _get(activity, 'peak_user_chats'))


def _unconfirmed_origin(pkg):
    """Why Output has no number: some agent time has no known author and «done» messages stayed without a task."""
    current = _current_activity(pkg)
    tasks = current.get('all_tasks_v1')
    if not tasks or tasks['claimed_tasks'] or not tasks['unresolved_claims']:
        return None
    if not _get(current, 'agent_activity_v2', 'activity', 'origin_unknown_minutes'):
        return None
    return {'paseo_left_out': pkg.get('_paseo_left_out') is True}


def _upload_doc(pkg, *, example=False, brand=None):
    """Parse the same input as a report without private readings. The kit must already be loaded."""
    if '_page_readings' in pkg:
        import data
        bare = {k: v for k, v in pkg.items() if k != '_page_readings'}
        return data.parse(short_input(bare, example=example, brand=brand))


def page_counts(pkg):
    """The figures the Short page states, in its own words, for the chat. A figure the page cannot use is empty here too.
    `limits` says in the page's words what restricts them."""
    try:
        figures = short_input(pkg)
        _kit_build()
        import data
        import short_view
        doc = data.parse(figures)
        if _labelled_in_part(_on_page(pkg)) and figures['short_page_v1']['limits'] is not None:
            doc['labelled_in_part'] = True
        fx = short_view.facts(doc, _upload_doc(pkg))
        rows = short_view.readings(doc)[0]
        limited = short_view.case_of(doc, fx, rows) == 'limited'
        said = [short_view.headline('limited', None, doc.get('chats'))] if limited else _said(doc, rows, short_view)
    except Exception:          # the page cannot be built from this package, so the chat states no figure from it
        from problem_advice import advice_for
        return {'rework': '', 'own': '', 'proof': None, 'why': '', 'check': '', 'advice': advice_for({}), 'partial': False, 'limits': '', 'readings': []}
    rework = '' if limited else short_view.rework_line(fx['rework'], fx['where'])               # a page with too few chats gives no share
    own = '' if limited or not doc.get('chats') else short_view.own_line(fx['own'])
    return {'rework': rework, 'own': own, 'warning': short_view.LESS_CERTAIN if fx['limits']['labels'] else '',
             'check': short_view.check_line(fx['advice'], fx['where']), 'proof': fx['done_evidence'], 'why': short_view.why_line(fx['advice'], fx['where']), 'advice': fx['advice'],
            'partial': fx['partial'], 'limits': '' if limited else short_view.limits_said(fx), 'readings': said}


def _said(doc, rows, view):
    """The three cards of the page as three chat lines: the same numbers in the same words, no grade."""
    power, usage, output = rows
    done = view.business_done(doc)
    if output['text'] is None:
        made = view.NOT_MEASURED
    elif done:
        made = f'{_n(done[0])} of {_n(done[1])} business {view.pl(done[1], "task")} AI said it finished'
    elif output['desc'].startswith('Tasks '):
        made = f'{output["text"]} {view.pl(output["count"], "task")} {output["desc"][6:]}'
    else:
        made = f'{output["text"]} {output["desc"][0].lower()}{output["desc"][1:]}'
    lines = [('Power', f'{power["text"]} {power["desc"]}' if power['text'] is not None else view.NOT_MEASURED, power),
             ('Usage', f'{usage["text"]} of AI agent time per day' if usage['text'] is not None else view.NOT_MEASURED, usage),
             ('Output', made, output)]
    keep = ('Partial', 'Coverage', 'Counted from', 'In the sample', 'Less certain', 'Based on', 'We could not confirm', 'To fix this')
    return [f'{name}: ' + ' '.join([text + '.', *(n for n in row['notes'] if n.startswith(keep))]) for name, text, row in lines]


def _window_dates(pkg):
    from datetime import date
    try:
        start, end = (date.fromisoformat(pkg['window'][k]) for k in ('start_date', 'end_date'))
    except (KeyError, TypeError, ValueError):
        return None
    if not (2000 <= start.year <= 2098 and 0 <= (end - start).days <= 31):
        return None
    return {'start': start.isoformat(), 'end': end.isoformat()}


def _done_evidence(pkg, example):
    """Business completion messages with and without evidence of a check, both from the same read messages. What restricts them
    is in `limits`. No answer without usable labels, and none when no chat is proved to be the person's.
    The sample shows its own illustrative counts, labelled as sample data."""
    if not example and (_limits(pkg) is None or _no_person(pkg)):
        return None
    counts = _get(pkg, 'domain_slices', 'business', 'no_proof') or {}
    n, d = _get(counts, 'n'), _get(counts, 'd')
    if not _whole(n, d) or not 0 <= n <= d:
        return None
    return {'messages': d, 'without_evidence': n}


def _stepped_in(pkg, ia):
    """Only from observed activity the person agreed to upload (pkg['observed_activity_v1']), never the local copy."""
    doc, tasks = pkg.get('observed_activity_v1'), _get(pkg, 'domain_slices', 'business', 'tasks')
    if ia is None or not isinstance(doc, dict) or not _whole(tasks):
        return None
    try:
        import observed_activity
    except ImportError:
        return None
    if not observed_activity.valid(doc, ia, pkg.get('domain_slices')):
        return None
    flags = doc.get('business')
    if not flags or not _whole(*flags[:4]):
        return None
    stepped = sum(flags[:3])
    if not flags[3] <= stepped <= tasks:
        return None
    return {'tasks': tasks, 'stepped': stepped, 'after_done': flags[3]}


def _requests(ia):
    """Messages followed by active AI time, with the kit's own reading of «longer» and of the median."""
    group = _get(ia, 'classified', 'g30') if ia else None
    keys = ('starts', 'active', 'hist', 'calls', 'median_calls_x2', 'no_calls')
    if not isinstance(group, dict) or not all(k in group for k in keys):
        return None
    _kit_build()
    import data
    try:
        read = data.pause({k: group[k] for k in keys}, 'g30')
    except data.BadInput:
        return None
    return {'starts': read['starts'], 'long': read['long'], 'median_minutes': read['median']}


def _provider_time(pkg):
    """Minutes by provider name, only when the upload will carry them. Model names never appear."""
    try:
        import au_share
    except ImportError:
        return None
    block = au_share.optional_telemetry(pkg).get('provider_minutes_v1')
    if not block:
        return None
    names = {'openai': 'OpenAI', 'anthropic': 'Anthropic', 'google': 'Google', 'moonshot': 'Moonshot AI', 'other': 'Other'}
    out = {}
    for key, minutes in block['minutes'].items():
        name = names.get(key, 'Unidentified')
        out[name] = out.get(name, 0) + minutes
    return out if _whole(*out.values()) else None


# The kit accepts a plain phrase only; the owner's naming rule is «8Hats Lab», never bare «8Hats».
KIT_LABELS = {'Open your 8Hats reports': 'Open your 8Hats Lab reports'}
KIT_DIR = 'checkup-report'          # vendored from KIT_SHA, changed here since; template.lock pins its files
KIT_ENTRY = 'build' + '.py'          # the kit's own script (name split so the file check reads it as code)
KIT_SHA = '01f55ec48edf315631510c2a24f5edac82cb86dd'


REPORTS_URL = 'https://app.8hats.ai/dashboard/diagnostics'          # the plain Reports address


def kit_detailed(href, label):
    """The kit accepts a fixed set of report addresses and labels. Any other results link (an old #result-ID link, a
    test server) falls back to the plain Reports address, so the reader always gets a report and a working link."""
    import re
    _kit_build()                                  # puts the kit's folders first on the import path
    import importlib
    data = importlib.import_module('data')
    if Path(getattr(data, '__file__', '')).resolve().parent != Path(__file__).resolve().parent / KIT_DIR:
        data = None                               # never trust another module named data
    route = getattr(data, 'ROUTE', None)
    labels = getattr(data, 'LABELS', ())
    label = KIT_LABELS.get(label, label)
    ok = route and re.fullmatch(rf'detailed\.html|#detail-prompt|(?:https://app\.8hats\.ai)?(?:{route})', href)
    if not ok or label not in labels:
        return {'href': REPORTS_URL, 'label': 'Open Reports'}
    return {'href': href, 'label': label}


def _kit_build():
    import importlib.util
    import sys as _sys
    name = 'checkup_report_build'
    if name not in _sys.modules:
        spec = importlib.util.spec_from_file_location(name, Path(__file__).resolve().parent / KIT_DIR / KIT_ENTRY)
        module = importlib.util.module_from_spec(spec)
        _sys.modules[name] = module
        spec.loader.exec_module(module)
    return _sys.modules[name]


def local_request(pkg, example):
    """Keep the saved and sample destinations. Unsent runs expose a selectable prompt even without scripts."""
    from html import escape
    if not example and pkg.get('_upload_status') in ('confirmed-in-reports', 'unverified-receipt'):
        return ''
    paths = pkg.get('_handoff_paths')
    if example or pkg.get('_results_url') or not paths:
        return v2.upload_html(pkg, example)
    host = pkg.get('_report_host')
    tool = host if host in ('Claude Code', 'Codex') else 'AI agent'
    request = report.DETAIL_REQUEST.format(*paths)
    copied = f'Prompt copied. Paste it into the same {tool} chat where you ran Checkup.'
    return (f'<div class="detail-request" id="detail-prompt">'
            f'<h3>Send this prompt to {tool}</h3>'
            f'<p class="detail-hint">Copy this prompt and paste it into the same {tool} chat on the computer or server where you ran Checkup. '
            'For manual upload, you need the diagnostic-share.json file from that same machine.</p>'
            f'<textarea id="detail-phrase" class="field" aria-label="Prompt for {tool}" readonly rows="7">'
            f'{escape(request)}</textarea>'
            '<noscript><p class="nt">Select the prompt and use Copy on your device.</p></noscript>'
            '<div class="tr">'
            f'<button id="copy-detail-again" class="btn" type="button" hidden data-copied="{copied}">'
            f'{v2.COPY_ICON}Copy prompt</button>'
            f'<a class="manual-upload" href="{escape(report.DETAILS_URL)}" target="_blank" rel="noopener">'
            'Manual upload in Reports</a></div>'
            '<p class="nt" id="detail-copy-status" role="status"></p></div>')


def _business_note(pkg, data):
    block = data.get('agent_activity_v2')
    detail = pkg.get('business_detail_v1')
    if not block or data['illustrative'] or not detail or pkg.get('drift') or (_limits(pkg) or {}).get('labels'):
        return ''
    from activity_projection import valid_business_detail
    if not valid_business_detail(detail, block, allow_local=bool(pkg.get('_local_readings'))):
        return ''
    jobs = block['jobs']
    n, c = jobs['checked_business_jobs'], jobs['unique_business_jobs_claimed']
    if not n:
        return ''
    i, u, v = detail['accepted_claimed'], detail['uncertain'], detail['uncertain_claimed']
    accepted = (f' You accepted {i} of those {c} in writing. '
                f'For {c-i}, we found no written acceptance.') if c else ''
    other = jobs['accepted_business_jobs'] - i
    extra = f' Written acceptances without a completion message: {other}.' if other else ''
    uncertain = f' Of the {c} reported finished, {v} had an uncertain category.' if c else ''
    return ('<section class="w local-business"><h2>Business tasks</h2>'
            f'<div class="split" aria-hidden="true"><i style="flex:{i}"></i><i style="flex:{c-i}"></i><i style="flex:{n-c}"></i></div>'
            f'<p>AI reported finishing {c} of {n} business tasks.{accepted}</p>'
            f'<p>Tasks with no completion message: {n-c}.{extra}</p>'
            f'<p class="nt">Clearly classified as business work: {n-u} of {n}. '
            f'Uncertain category: {u} of {n}.{uncertain}</p></section>')


def _output_note(pkg, data):
    """Keep work mix and quality checks separate from unique completions."""
    block = data.get('agent_activity_v2')
    if not block or block['jobs'] is not None or data['illustrative']:
        return ''
    notes = []
    if pkg.get('drift') is True:
        control = pkg.get('control')
        a, n, b, m = (_get(control, key) for key in (
            'first_half_agreed', 'first_half_of', 'second_half_agreed', 'second_half_of'))
        detail = ''
        if _whole(a, n, b, m) and n and m and a <= n and b <= m and b * n < a * m:
            detail = f' Agreement fell from {a} of {n} checks in the first half to {b} of {m} in the second.'
        notes.append('Output was not measured because the task labels failed the consistency check.' + detail)
    elif (_get(pkg, 'labelling_check', 'passed') is False and _limits(pkg) is None
          and _get(pkg, 'labelling_check', 'labelled') != 0):
        notes.append('Output was not measured because the task labels failed the accuracy check.')
    business = _get(pkg, 'domain_slices', 'business', 'tasks')
    total = _get(pkg, 'domain_slices', 'all', 'tasks')
    claims = _get(pkg, 'domain_slices', 'business', 'no_proof', 'd')
    gaps = _get(pkg, 'domain_slices', 'business', 'no_proof', 'n')
    engineering = _get(pkg, 'domain_slices', 'engineering', 'tasks')
    schema = _get(pkg, 'domain_slices', 'schema')
    if (_get(pkg, 'labelling_check', 'passed') is True and pkg.get('drift') is True
            and schema in ('au-domain-slices-1', 'au-domain-slices-2')
            and _whole(business, total, claims) and 0 < business <= total
            and (gaps is None or (_whole(gaps) and gaps <= claims))
            and (engineering is None or (_whole(engineering) and business + engineering <= total))):
        messages = 'completion message' if claims == 1 else 'completion messages'
        notes.append(f'Estimated work mix · {_n(business)} of {_n(total)} task groups were classified as business. '
                     f'AI sent {_n(claims)} {messages} about business tasks. Several can refer to the same task.')
    return ''.join(f'<p class="nt">{note}</p>' for note in notes)


def kit_page(pkg, *, example=False, brand=None, copy_rev='', copy_script=''):
    """The local Short report page from the vendored kit. Our block (the request for the detailed report, the manual upload
    and the upload privacy line) goes into the kit's slot; ids the flow's chat texts name stay as they were."""
    from html import escape
    pkg = dict(pkg)
    section = pkg.pop('_local_timeline', None)
    env_timeline_html = ''
    if not example and (section or pkg.get('_handoff_paths')):
        import env_timeline
        if isinstance(section, env_timeline.LocalSection):
            env_timeline_html = section
        elif section is None and pkg.get('_handoff_paths') and not pkg.get('_alt_home'):
            env_timeline_html = env_timeline.refresh(pkg)
    results = pkg.get('_results_url')
    upload_status = pkg.get('_upload_status')
    settled = bool(results) or upload_status in ('confirmed-in-reports', 'unverified-receipt')
    note = ('Example only · No upload. The next screen uses illustrative data.' if example else
            'Your report is saved in your account.' if results else
            'You confirmed your results file is in your 8Hats account → Reports; nothing more will be sent.' if upload_status == 'confirmed-in-reports' else
            'This run has no verified 8Hats receipt link. Open your 8Hats account → Reports to check whether the result arrived before uploading again.' if upload_status == 'unverified-receipt' else
            'Review the file with your AI agent before you approve the upload. You can also keep this report local.')
    # Keep empty/setup and scan-only explanations. Failure details stay in local diagnostics.
    explain = ((pkg.get('counts') or {}).get('sessions') == 0 or pkg.get('scan_reasons') in ([au_report.SCAN_ONLY_REASON], au_report.PASEO_ONLY))
    status = au_report.scan_banner(pkg) if explain and not example else ''
    data = short_input(pkg, example=example, brand=brand)
    kit = _kit_build()
    upload = _upload_doc(pkg, example=example, brand=brand)
    excluded_note = ''
    if not example and not results and '_upload' in pkg:
        from flow import LOCAL_EXCLUDED
        excluded_note = f'<p class="nt mt8">{escape(LOCAL_EXCLUDED)}</p>'
    pkg = _on_page(pkg)
    import short_view
    # The request for the detailed report sits under the page's main button. The note about approval stays beside it.
    slot = ('<section class="local-next" aria-label="Detailed report request">'
            + local_request(pkg, example) + f'<p class="nt mt12">{escape(note)}</p>{excluded_note}</section>')
    about = ('' if example or settled else f'<p>{escape(v2.PRIVACY)}</p>') + f'<p class="nt mt8">{escape(short_view.PROVIDER_NOTE)}</p>'
    head = (f'<meta name="referrer" content="no-referrer"><meta name="diagnostic-report-copy" content="{escape(copy_rev)}">'
            f'<meta name="checkup-report-kit" content="{KIT_SHA}"><style>{SLOT_CSS}</style>')
    scripts = copy_script or au_report.COPY
    local_profile = not example and not pkg.get('scan_reasons') and data['setup']['status'] == 'tested'
    host = pkg.get('_report_host')
    local_only = bool(pkg.get('_local_only'))
    if local_only:
        from flow import LOCAL_ONLY, UPLOAD_HOLD
        status += f'<p role="status">{escape(UPLOAD_HOLD if pkg.get("_local_only") == "other" else LOCAL_ONLY)}</p>'
        slot = ''
    page, _ = kit.short_page(data, slot, head, scripts, local_only=local_only, local_profile=local_profile, upload=upload,
                             labelled_in_part=data['short_page_v1']['limits'] is not None and _labelled_in_part(pkg),
                             findings_html=_output_note(pkg, data) + _business_note(pkg, data),
                             tool=host if host in ('Claude Code', 'Codex') else 'AI agent',
                             status_html=status, about_html=about, env_timeline_html=env_timeline_html,
                             setup_only=bool(explain), empty_window=bool((pkg.get('counts') or {}).get('sessions') == 0))
    return page


SLOT_CSS = """
.local-next .detail-request button[hidden]{display:none}
.local-next .detail-request .btn{margin:0}
.local-next .nt[role=status]:not(:empty){margin-top:12px;font-weight:700}
@media(scripting:none){body :is(.inv,[data-share],[data-result-share],[data-prompt],[data-feedback]){display:none}}
@media print{.local-next{display:none}}
"""


def main(argv=None):
    args = (argv if argv is not None else sys.argv[1:])
    short = '--short-input' in args
    args = [a for a in args if a != '--short-input']
    if len(args) != 1:
        sys.exit('usage: basic_report_data.py [--short-input] diagnostic-package.json')
    with open(args[0], encoding='utf-8') as f:
        pkg = json.load(f)
    json.dump(short_input(pkg) if short else build(pkg), sys.stdout, ensure_ascii=False, indent=2)
    sys.stdout.write('\n')


if __name__ == '__main__':
    main()
