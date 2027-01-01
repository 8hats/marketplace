"""Reads one input file, refuses anything inconsistent or unknown, and works out every figure the report shows."""
import json, re
from driver import driver, is_count, per_day

HARNESSES = ['Claude Code', 'Codex', 'Antigravity', 'Gemini CLI', 'Kimi Code', 'OpenCode']
MAKERS = ['Anthropic', 'OpenAI', 'Google', 'Moonshot AI']
REASONS = {'no_activity', 'partial_history', 'no_business_work', 'counts_disagree', 'not_read'}
PROVIDERS = ['OpenAI', 'Anthropic', 'Google', 'Unidentified']
# The button text to the detailed report. A fixed list, so a name can never reach a page through it.
LABELS = ['Open detailed report', 'Get detailed report', 'Preview detailed report', 'Open your detailed report', 'Open your 8Hats Lab reports', 'Open Reports']
# The only places a report links to for the detailed report. Nothing in the address is free text: the one variable part is a result's UUID.
UUID = r'[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}'
ROUTE = rf'/sample-report|/dashboard\?added=link|/dashboard/diagnostics(?:\?result=(?:latest|{UUID})|\?from=diagnostic-memo#upload-diagnostic)?'
INTERFACES = ['Paseo', 'Claude Code', 'Codex', 'Antigravity']
REQUIRED = {'format', 'illustrative', 'interface', 'providers', 'chats', 'scope', 'input_activity_v1', 'five_plus_minutes',
            'daily_session_minutes', 'runs', 'domain_slices', 'business_flags', 'business_quality', 'message_sampling'}
# Counts for the reference part of the detailed report. Every one is optional in both inputs: null or left out reads Not measured.
EXTRA = ['tool_attempts', 'tool_minutes', 'peak_minutes', 'engineering_done']
OPTIONAL = {'provider_minutes', 'launches', 'groups_without_category', 'detailed_href', '_note', *EXTRA}


def minor_providers(minutes):
    """Providers with some minutes but under 0.5% of all of them. No page names them (owner 28.12.2026); the total keeps their minutes.
    Unidentified minutes belong to no provider and always stay. The package has the same rule in provider_minutes.is_minor."""
    total = sum((minutes or {}).values())
    return {k for k, n in (minutes or {}).items() if k != 'Unidentified' and 0 < n * 200 < total}


def unnamed_providers(names, minutes):
    """Who is left out of a list of names: the minor providers, and those with no minutes of their own while fewer than 0.5% are
    unidentified. The second part never empties the list by itself. The package has the same rule in provider_minutes.unnamed."""
    minor, total = minor_providers(minutes), sum((minutes or {}).values())
    if (minutes or {}).get('Unidentified', 0) * 200 >= total:          # also without minutes: no proof that a provider did not work
        return minor
    absent = {n for n in MAKERS + ['Other'] if not minutes.get(n)}
    rest = set(names) - minor
    return minor if rest and rest <= absent else minor | absent


def provider_line(v, minutes=None):
    """The setup line with the provider names, without the ones the minutes rule out."""
    left_out = unnamed_providers(v['names'], minutes)
    names = [n for n in v['names'] if n not in left_out]
    return 'AI providers' + (' include' if names and not v['complete'] else ''), ' · '.join(names) or 'Not available in this Checkup'


class BadInput(Exception):
    pass


def need(ok, msg):
    if not ok:
        raise BadInput(msg)


def keys(o, want, where):
    need(isinstance(o, dict), f'{where}: an object is expected')
    need(set(o) == set(want), f'{where}: fields must be exactly {sorted(want)}, got {sorted(o)}')


def counts(o, want, where):
    keys(o, want, where)
    for k in want:
        need(is_count(o[k]), f'{where}.{k}: a whole number, zero or more, is expected')


def pause(x, where):
    keys(x, ['starts', 'active', 'hist', 'calls', 'median_calls_x2', 'no_calls'], where)
    for k in ('starts', 'active', 'calls', 'median_calls_x2', 'no_calls'):
        need(is_count(x[k]), f'{where}.{k}: a whole number, zero or more, is expected')
    need(x['starts'] > 0, f'{where}.starts: at least one message group is needed')
    h, prev = x['hist'], -1
    need(isinstance(h, list), f'{where}.hist: a list of [minutes, groups] pairs is expected')
    for p in h:
        need(isinstance(p, list) and len(p) == 2 and all(map(is_count, p)) and p[0] > prev, f'{where}.hist: [minutes, groups] pairs in rising order are expected')
        prev = p[0]
    need(sum(n for _, n in h) == x['starts'], f'{where}.hist: groups do not add up to starts')
    need(sum(m * n for m, n in h) == x['active'], f'{where}.hist: minutes do not add up to active')
    need(x['no_calls'] <= x['starts'], f'{where}.no_calls is larger than starts')
    vals, seen, mid = [(x['starts'] - 1) // 2, x['starts'] // 2], 0, 0
    for m, n in h:
        mid += sum(m for i in vals if seen <= i < seen + n)
        seen += n
    long = [(m, n) for m, n in h if m >= 10]
    return dict(starts=x['starts'], active=x['active'], mean=x['active'] / x['starts'], median=mid / 2, calls=x['calls'], mcalls=x['median_calls_x2'] / 2,
                nocalls=x['no_calls'], long=sum(n for _, n in long), longmin=sum(m * n for m, n in long),
                bins=[sum(n for m, n in h if a <= m < b) for a, b in ((0, 1), (1, 3), (3, 5), (5, 10), (10, 10 ** 9))],
                bands=[sum(n for m, n in h if a <= m < b) for a, b in ((0, 1), (1, 3), (3, 10), (10, 30), (30, 10 ** 9))])  # the same bands as runs.buckets


def check_window(w, where):
    counts(w, ['session_minutes', 'occupied', 'overlap', 'peak'], where)
    t, c, o, p = w['session_minutes'], w['occupied'], w['overlap'], w['peak']
    need(1 <= c <= 20160 and o <= c and p >= 1 and (o == 0) == (p == 1), f'{where}: occupied, overlap and peak contradict each other')
    need(c + o + max(0, p - 2) <= t <= c + o * (p - 1), f'{where}: session_minutes does not fit occupied, overlap and peak')
    return t, c, o, p


def runs_block(r):
    need(isinstance(r, dict) and set(r) - {'buckets'} == {'count', 'p50_seconds', 'p90_seconds'}, 'runs: count, p50_seconds, p90_seconds and optional buckets')
    need(is_count(r['count']) and all(type(r[k]) in (int, float) and 0 <= r[k] < 1e9 for k in ('p50_seconds', 'p90_seconds')) and r['p50_seconds'] <= r['p90_seconds'], 'runs: wrong values')
    b = r.get('buckets')
    need(b is None or isinstance(b, list) and len(b) == 5 and all(map(is_count, b)) and sum(b) == r['count'], 'runs.buckets: five numbers that add up to count (<1, 1-3, 3-10, 10-30, 30+ minutes)')
    return r, b


FLAGS = ['change_only', 'takeover_only', 'both', 'after_completion_claim', 'explicitly_accepted']


def flags_block(fl, sent_back, groups):
    counts(fl, FLAGS, 'business_flags')
    need(sum(fl[k] for k in FLAGS[:3]) == sent_back, 'business_flags: change_only + takeover_only + both must equal domain_slices.business.sent_back.n')
    need(fl[FLAGS[3]] <= sent_back and fl[FLAGS[4]] <= groups, 'business_flags: after_completion_claim or explicitly_accepted is too large')
    return fl


def quality_block(q):
    cells = ['clean_n', 'returned_only_n', 'no_proof_only_n', 'both_returned_and_no_proof_n']
    counts(q, ['outcome_d', 'checked_n'] + cells, 'business_quality')
    need(sum(q[k] for k in cells) == q['checked_n'] <= q['outcome_d'], 'business_quality: the four cells must add up to checked_n, and checked_n must fit outcome_d')
    return q


def sampling_block(ms):
    counts(ms, ['read', 'eligible', 'unreadable_tasks'], 'message_sampling')
    need(0 < ms['read'] <= ms['eligible'], 'message_sampling: read must be above zero and no larger than eligible')
    return ms


def launches_block(la):
    counts(la, ['attempts', 'chats', 'largest_chat'], 'launches')
    need(la['largest_chat'] <= la['attempts'] and la['chats'] <= la['attempts'] and len({la[k] == 0 for k in la}) == 1, 'launches: wrong values')
    return la


def tool_attempts_block(v, pauses):
    need(is_count(v) and all(v >= g['calls'] for g in pauses if g and g['calls'] is not None), 'tool_attempts: every recorded tool attempt, at least as many as the ones linked to input')
    return v


def tool_minutes_block(v):
    counts(v, ['total', 'two_plus'], 'tool_minutes')
    need(v['two_plus'] <= v['total'] <= 20160, 'tool_minutes: two_plus cannot be larger than total')
    return v


def peak_minutes_block(v, w):
    need(is_count(v) and 1 <= v <= (w['overlap'] if w['peak'] > 1 else w['occupied']), 'peak_minutes: minutes at the busiest level, at least one and within the active minutes')
    return v


def engineering_done_block(v):
    counts(v, ['messages', 'no_proof'], 'engineering_done')
    need(v['no_proof'] <= v['messages'], 'engineering_done: no_proof cannot be larger than messages')
    return v


def shown_pairs(su, names, minutes):
    """The untested setups the notice lists. None = no notice: a tested setup, or every listed provider is left out of the names."""
    if su['status'] != 'untested':
        return None
    left_out = unnamed_providers(names, minutes)
    pairs = [p for p in su['pairs'] if p['provider'] not in left_out]
    return pairs if pairs or not su['pairs'] else None


def load_short(x, named_other=False, minutes=None):
    """The short report alone. Any main number may be missing, with a reason code; the page then says Not measured."""
    keys(x, ['format', 'illustrative', 'interface', 'harnesses', 'providers', 'chats', 'setup', 'partial_history', 'activity', 'power', 'usage', 'output', 'detailed', 'driver_allowed', 'show_multiplier'], 'input')
    need(type(x['illustrative']) is bool and type(x['partial_history']) is bool and type(x['show_multiplier']) is bool, 'illustrative, partial_history and show_multiplier: true or false')
    need(x['interface'] in (None, 'Paseo'), 'interface: "Paseo" when the history proves it, otherwise null')
    more = ['Other'] if named_other else []
    for k, names in (('harnesses', HARNESSES + more), ('providers', MAKERS + more)):
        keys(x[k], ['names', 'complete'], k)
        v = x[k]['names']
        need(isinstance(v, list) and all(n in names for n in v) and len(set(v)) == len(v) and type(x[k]['complete']) is bool, f'{k}: names from {names}, and complete true or false')
    need(x['chats'] is None or is_count(x['chats']), 'chats: a whole number or null')
    su = x['setup']
    keys(su, ['status', 'pairs'], 'setup')
    need(su['status'] in ('tested', 'untested', 'unknown') and isinstance(su['pairs'], list), 'setup.status: tested, untested or unknown')
    need(bool(su['pairs']) <= (su['status'] == 'untested'), 'setup.pairs: only for an untested setup')
    for p in su['pairs']:
        keys(p, ['harness', 'provider'], 'setup.pairs')
        need(p['harness'] in HARNESSES + more + ['Unknown'] and p['provider'] in MAKERS + more + ['Unknown'], 'setup.pairs: names from the fixed lists or Unknown')
    partial, act, w = x['partial_history'], x['activity'], None
    if act is not None:
        keys(act, ['window', 'classified'], 'activity')
        w = check_window(act['window'], 'activity.window')
        need(act['classified'] is None or isinstance(act['classified'], dict) and set(act['classified']) == {'g30'}, 'activity.classified: g30 or null')
    got = {}
    for k, want in (('power', ['value']), ('usage', ['session_minutes']), ('output', ['value', 'read', 'eligible', 'business_groups', 'without_category'])):
        o = x[k]
        need(isinstance(o, dict), f'{k}: an object is expected')
        if set(o) == {'reason'}:
            need(o['reason'] in REASONS, f'{k}.reason: one of {sorted(REASONS)}')
            got[k] = None
        else:
            keys(o, want, k)
            need(is_count(o[want[0]]), f'{k}.{want[0]}: a whole number, zero or more, is expected')
            got[k] = o
    need(not got['power'] or w and got['power']['value'] == w[3], 'power.value must equal activity.window.peak')
    need(not got['usage'] or w and got['usage']['session_minutes'] == w[0], 'usage.session_minutes must equal activity.window.session_minutes')
    o = got['output'] or dict(value=None, read=None, eligible=None, business_groups=None, without_category=None)
    need(all(o[k] is None or is_count(o[k]) for k in o), 'output: whole numbers or null')
    need((o['read'] is None) == (o['eligible'] is None) and (o['read'] is None or 0 < o['read'] <= o['eligible']), 'output: read and eligible go together, and read cannot be larger')
    need(o['without_category'] is None or o['business_groups'] is not None and o['without_category'] <= o['business_groups'], 'output.without_category needs business_groups and cannot be larger')
    keys(x['detailed'], ['href', 'label'], 'detailed')
    href, label = x['detailed']['href'], x['detailed']['label']
    need(isinstance(href, str) and re.fullmatch(rf'detailed\.html|#detail-prompt|(?:https://app\.8hats\.ai)?(?:{ROUTE})', href), 'detailed.href: detailed.html, #detail-prompt, or a known report address of the 8Hats Lab account (ROUTE in data.py)')
    need(isinstance(label, str) and label in LABELS, f'detailed.label: one of {LABELS}')
    need(type(x['driver_allowed']) is bool, 'driver_allowed: true or false')
    need(not x['driver_allowed'] or su['status'] == 'tested' and not partial, 'driver_allowed: only for a tested setup with a complete history')
    t = got['usage'] and w[0]
    scope = dict(tested=x['driver_allowed'], complete=x['driver_allowed'])
    d = driver(dict(partial=0, **act), scope) if act and got['power'] and got['usage'] else None
    inc = lambda v: '' if v['complete'] else ' include'
    none = 'Not available in this Checkup'
    setup = [('AI interface', 'Paseo')] if x['interface'] else [('AI harnesses' + (inc(x['harnesses']) if x['harnesses']['names'] else ''), ' · '.join(x['harnesses']['names']) or none)]
    setup.append(provider_line(x['providers'], minutes))
    return dict(ex=x['illustrative'], setup=setup, chats=x['chats'], peak=got['power'] and w[3], avg=None if t is None else (20 * t + 840) // 1680 / 10, hours=None if t is None else t / 840,
                daily=None if t is None else per_day(t), claims=o['value'], fallback=o['without_category'], biz=o['business_groups'], read=o['read'], eligible=o['eligible'],
                why={k: x[k].get('reason') for k in got}, partial=partial, pairs=shown_pairs(su, x['providers']['names'], minutes), untested=su['status'] == 'untested', driver=d,
                share=not partial and su['status'] != 'untested' and bool(t) and bool(got['power']), href=href, label=label, only_short=True, mult=x['show_multiplier'], all_read=x['driver_allowed'])


SHORT_FIELDS = ['format', 'illustrative', 'interface', 'harnesses', 'providers', 'chats', 'setup', 'partial_history', 'activity', 'power', 'usage', 'output', 'detailed', 'driver_allowed', 'show_multiplier']
BLOCKS = ['g10', 'g30', 'g60', 'five_plus_minutes', 'daily_session_minutes', 'runs', 'provider_minutes', 'launches', 'task_groups', 'sent_back', 'no_proof', 'business_flags', 'business_quality', 'message_sampling'] + EXTRA


def load_detailed(x, minutes_seen=None):
    """Both reports from any run. The first part is the short report input. Each block in "blocks" is a value or a reason code.
    A block that contradicts the rest is dropped and reads Not measured (counts_disagree); it never stops the report."""
    need(set(x) == set(SHORT_FIELDS) | {'blocks'}, f'input: fields must be exactly {sorted(SHORT_FIELDS + ["blocks"])}, got {sorted(x)}')
    need(isinstance(x['detailed'], dict) and x['detailed'].get('href') != '#detail-prompt', 'detailed.href: the detailed page exists here, so link to its address')
    bl = x['blocks']
    need(isinstance(bl, dict) and set(bl) <= set(BLOCKS), f'blocks: names from {BLOCKS}')
    # A name outside the fixed lists never reaches a page: it reads Other.
    other = lambda names, known: list(dict.fromkeys(n if n in known else 'Other' for n in names)) if isinstance(names, list) and all(isinstance(n, str) for n in names) else names
    x = json.loads(json.dumps(x))
    for k, known in (('harnesses', HARNESSES), ('providers', MAKERS)):
        if isinstance(x[k], dict) and 'names' in x[k]:
            x[k]['names'] = other(x[k]['names'], known)
    if isinstance(x['setup'], dict) and isinstance(x['setup'].get('pairs'), list):
        for p in x['setup']['pairs']:
            if isinstance(p, dict):
                for k, known in (('harness', HARNESSES), ('provider', MAKERS)):
                    if k in p and p[k] not in known + ['Unknown']:
                        p[k] = 'Other'
    act = x['activity']
    need(act is None or isinstance(act, dict) and set(act) == {'window'}, 'activity: {"window": ...} or null. The message groups go to blocks.g10, g30 and g60')
    # Main numbers that contradict the window read Not measured as well.
    no = {'reason': 'counts_disagree'}
    if act is not None:
        try:
            w = check_window(act['window'], 'activity.window')
        except BadInput:
            act = x['activity'] = None
    for k, field, i in (('power', 'value', 3), ('usage', 'session_minutes', 0)):
        if isinstance(x[k], dict) and set(x[k]) == {field} and (act is None or x[k][field] != w[i]):
            x[k] = dict(no)
    why, got = {}, {}

    def block(k, check):
        v = bl.get(k)
        if v is None:  # null and left out are the same: nobody measured it
            v = {'reason': 'not_read'}
        if isinstance(v, dict) and set(v) == {'reason'}:
            need(v['reason'] in REASONS, f'blocks.{k}.reason: one of {sorted(REASONS)}')
            why[k], got[k] = v['reason'], None
            return
        try:
            got[k] = check(v)
        except BadInput:
            why[k], got[k] = 'counts_disagree', None

    def group(v):
        keys(v, ['starts', 'active', 'hist', 'calls', 'median_calls_x2', 'no_calls'], 'group')
        need(isinstance(v['hist'], list) and all(isinstance(h, list) and h and is_count(h[0]) and h[0] <= 20160 for h in v['hist']), 'group: more minutes than 14 days have')
        tools = [v[k] for k in ('calls', 'median_calls_x2', 'no_calls')]
        if tools == [None] * 3:
            return dict(pause(dict(v, calls=0, median_calls_x2=0, no_calls=0), 'group'), calls=None, mcalls=None, nocalls=None)
        return pause(v, 'group')

    for k in ('g10', 'g30', 'g60'):
        block(k, group)
    if act is not None:
        act['classified'] = {'g30': bl['g30']} if got['g30'] else None
    a = load_short(dict({k: x[k] for k in SHORT_FIELDS}), True)
    w = act and act['window']
    t, o, p = (w['session_minutes'], w['overlap'], w['peak']) if w else (None, None, None)
    seen = lambda v: need(v is not None, 'this block needs another one that is missing')

    def five(v):
        seen(w)
        need(is_count(v) and v <= o and (v > 0) == (p >= 5) and w['occupied'] + o + 3 * v <= t, 'five_plus_minutes')
        return v

    def days(v):
        seen(w)
        need(isinstance(v, list) and len(v) == 14 and all(map(is_count, v)) and sum(v) == t, 'daily_session_minutes')
        return v

    def minutes(v):
        seen(w)
        need(isinstance(v, dict) and all(map(is_count, v.values())) and sum(v.values()) == t, 'provider_minutes')
        out = {}
        for k, n in v.items():
            k = k if k in MAKERS + ['Unidentified'] else 'Other'
            out[k] = out.get(k, 0) + n
        return out

    def groups(v):
        counts(v, ['all', 'business', 'engineering'], 'task_groups')
        need(v['all'] >= v['business'] + v['engineering'] and a['biz'] in (None, v['business']), 'task_groups')
        return v

    def sent(v):
        seen(got['task_groups'])
        counts(v, ['all', 'business', 'engineering'], 'sent_back')
        g = got['task_groups']
        need(all(v[k] <= g[k] for k in v) and 0 <= v['all'] - v['business'] - v['engineering'] <= g['all'] - g['business'] - g['engineering'], 'sent_back')
        return {k: dict(n=v[k], d=g[k]) for k in v}

    def proof(v):
        seen(a['claims'])
        need(is_count(v) and v <= a['claims'], 'no_proof')
        return v

    def flagged(v):
        seen(got['sent_back'])
        return flags_block(v, got['sent_back']['business']['n'], got['task_groups']['business'])

    def sampled(v):
        sampling_block(v)
        need(a['read'] is None or (a['read'], a['eligible']) == (v['read'], v['eligible']), 'message_sampling differs from output')
        return v

    def attempts(v):
        return tool_attempts_block(v, [got[k] for k in ('g10', 'g30', 'g60')])

    def busiest(v):
        seen(w)
        seen(a['peak'])
        return peak_minutes_block(v, w)

    for k, check in (('five_plus_minutes', five), ('daily_session_minutes', days), ('runs', runs_block), ('provider_minutes', minutes), ('launches', launches_block), ('task_groups', groups),
                     ('sent_back', sent), ('no_proof', proof), ('business_flags', flagged), ('business_quality', quality_block), ('message_sampling', sampled),
                     ('tool_attempts', attempts), ('tool_minutes', tool_minutes_block), ('peak_minutes', busiest), ('engineering_done', engineering_done_block)):
        block(k, check)
    known = got['provider_minutes'] or minutes_seen
    a['setup'][-1], a['pairs'] = provider_line(x['providers'], known), shown_pairs(x['setup'], x['providers']['names'], known)
    g, r, ms = got['task_groups'], got['runs'], got['message_sampling']
    if g and a['biz'] is None:
        a['biz'] = g['business']
    if ms and a['read'] is None:
        a['read'], a['eligible'] = ms['read'], ms['eligible']
    a['why'].update(why)
    if not w:
        a['why']['window'] = x['power'].get('reason', 'not_read')
    a.update(only_short=False, total=t, clock=w and w['occupied'], overlap=o, five=got['five_plus_minutes'], best=got['daily_session_minutes'] and max(got['daily_session_minutes']),
             proof=got['no_proof'], eng=g and g['engineering'], tasks=g and g['all'], sb=got['sent_back'], flags=got['business_flags'] and [got['business_flags'][k] for k in FLAGS],
             q=got['business_quality'], unread=ms and ms['unreadable_tasks'], runs=r and r[0]['count'], p50=r and r[0]['p50_seconds'] / 60, p90=r and r[0]['p90_seconds'] / 60, buckets=r and r[1],
             minutes=got['provider_minutes'], spawns=got['launches'] and [got['launches'][k] for k in ('attempts', 'chats', 'largest_chat')], pause={k: got[f'g{k}'] for k in (10, 30, 60) if got[f'g{k}']}, **{k: got[k] for k in EXTRA})
    return a


def load(path):
    try:
        x = json.load(open(path, encoding='utf-8'))
    except ValueError as e:
        raise BadInput(f'not valid JSON: {e}')
    return parse(x)


TASK_TELEMETRY = ('au_work_slices', 'au_rework_profile', 'au_task_outcomes')
REWORK_CAUSES = ('wrong_context', 'wrong_tone_format', 'missing_verification',
                 'hallucinated_fact', 'misunderstood_goal', 'tool_or_env_error')
LOOP_DEPTHS = ('d0', 'd1', 'd2', 'd3plus')
OUTCOMES = ('shipped', 'edited_by_hand', 'dropped', 'unrecorded')
READER_HARNESSES = {'claude-code': 'Claude Code', 'codex': 'Codex', 'antigravity': 'Antigravity', 'opencode': 'OpenCode'}


def telemetry_keys(obj, expected, where):
    # Do not echo unexpected field names or values into diagnostics.
    need(isinstance(obj, dict) and set(obj) == set(expected), f'{where}: invalid fields')


def telemetry_counts(obj, expected, where):
    telemetry_keys(obj, expected, where)
    need(all(is_count(obj[k]) for k in expected), f'{where}: non-negative integer counts expected')


def telemetry_pct(value, where):
    need(value is None or type(value) in (int, float) and 0 <= value <= 100,
         f'{where}: percentage from 0 through 100 or null expected')


def telemetry_rate(obj, where):
    telemetry_keys(obj, ('n', 'd', 'pct'), where)
    need(is_count(obj['n']) and is_count(obj['d']), f'{where}: non-negative integer counts expected')
    telemetry_pct(obj['pct'], where + '.pct')


def telemetry_counts_pct(obj, count_key, where):
    telemetry_keys(obj, (count_key, 'share_pct'), where)
    need(is_count(obj[count_key]), f'{where}.{count_key}: non-negative integer count expected')
    telemetry_pct(obj['share_pct'], where + '.share_pct')


def work_slices_block(v):
    where = 'au_work_slices'
    telemetry_keys(v, ('schema', 'window_days', 'total_sessions', 'assigned_sessions', 'unassigned_sessions', 'slices'), where)
    need(v['schema'] == 'au-work-slices-1' and is_count(v['window_days']) and 1 <= v['window_days'] <= 366,
         f'{where}: wrong schema or window_days')
    need(all(is_count(v[k]) for k in ('total_sessions', 'assigned_sessions', 'unassigned_sessions')),
         f'{where}: non-negative session counts expected')
    need(isinstance(v['slices'], list) and len(v['slices']) <= 10, f'{where}.slices: at most ten items')
    for row in v['slices']:
        at = where + '.slices[]'
        telemetry_keys(row, ('slice_id', 'anchor_kind', 'domain', 'sessions', 'turns', 'share_pct',
                             'sent_back', 'no_proof', 'took_over'), at)
        need(isinstance(row['slice_id'], str) and re.fullmatch(r'ws_(0[1-9]|10)', row['slice_id']),
             f'{at}: invalid slice_id')
        need(row['anchor_kind'] in ('cwd_cluster', 'paseo_workspace', 'git_repo', 'skill', 'mixed')
             and row['domain'] in ('business', 'engineering', 'mixed', 'unknown'), f'{at}: invalid category')
        need(is_count(row['sessions']) and is_count(row['turns']), f'{at}: non-negative integer counts expected')
        telemetry_pct(row['share_pct'], at + '.share_pct')
        for key in ('sent_back', 'no_proof', 'took_over'):
            telemetry_rate(row[key], at + '.' + key)
    return v


def rework_profile_block(v):
    where = 'au_rework_profile'
    telemetry_keys(v, ('schema', 'total_sent_back', 'classified_sent_back', 'unclassified_sent_back', 'causes', 'loop_depth'), where)
    need(v['schema'] == 'au-rework-profile-1', f'{where}: wrong schema')
    need(all(is_count(v[k]) for k in ('total_sent_back', 'classified_sent_back', 'unclassified_sent_back')),
         f'{where}: non-negative integer counts expected')
    telemetry_keys(v['causes'], REWORK_CAUSES, where + '.causes')
    for key in REWORK_CAUSES:
        telemetry_counts_pct(v['causes'][key], 'count', where + '.causes.' + key)
    telemetry_keys(v['loop_depth'], LOOP_DEPTHS, where + '.loop_depth')
    for key in LOOP_DEPTHS:
        telemetry_counts_pct(v['loop_depth'][key], 'tasks', where + '.loop_depth.' + key)
    return v


def task_outcomes_block(v):
    where = 'au_task_outcomes'
    telemetry_keys(v, ('schema', 'total_sessions', 'assigned_sessions', 'unassigned_sessions', 'outcomes_total', 'tasks'), where)
    need(v['schema'] == 'au-task-outcomes-1', f'{where}: wrong schema')
    need(all(is_count(v[k]) for k in ('total_sessions', 'assigned_sessions', 'unassigned_sessions')),
         f'{where}: non-negative session counts expected')
    telemetry_counts(v['outcomes_total'], OUTCOMES, where + '.outcomes_total')
    need(isinstance(v['tasks'], list) and len(v['tasks']) <= 24, f'{where}.tasks: at most 24 items')
    for row in v['tasks']:
        at = where + '.tasks[]'
        telemetry_keys(row, ('task_code', 'domain', 'active', 'sessions', 'turns', 'share_pct',
                             'outcomes', 'sent_back', 'no_proof', 'attribution_sources'), at)
        need(isinstance(row['task_code'], str) and re.fullmatch(r'bt_(0[1-9]|1[0-9]|2[0-4])', row['task_code']),
             f'{at}: invalid task_code')
        need(row['domain'] in ('business', 'engineering', 'mixed') and type(row['active']) is bool,
             f'{at}: invalid domain or active state')
        need(is_count(row['sessions']) and is_count(row['turns']), f'{at}: non-negative integer counts expected')
        telemetry_pct(row['share_pct'], at + '.share_pct')
        telemetry_counts(row['outcomes'], OUTCOMES, at + '.outcomes')
        telemetry_rate(row['sent_back'], at + '.sent_back')
        telemetry_rate(row['no_proof'], at + '.no_proof')
        telemetry_counts(row['attribution_sources'], ('bind', 'auto_anchor'), at + '.attribution_sources')
    return v


def valid_activity_v2(v):
    """The extension is optional. A contradiction drops the entire extension."""
    def closed(obj, fields):
        return type(obj) is dict and obj.keys() == set(fields.split())

    def safe(n):
        return is_count(n) and n <= 2**53 - 1

    if not closed(v, 'method_rev scope_rev window_days readers activity_coverage chat_coverage activity jobs_coverage jobs'):
        return False
    valid_scope = (
        (v['scope_rev'] == 'confirmed-roots-claude-codex-v1'
         and v['readers'] in (['claude-code'], ['codex'], ['claude-code', 'codex']))
        or (v['scope_rev'] == 'confirmed-roots-claude-codex-antigravity-v1'
            and v['readers'] in (['antigravity'], ['claude-code', 'antigravity'],
                                 ['codex', 'antigravity'], ['claude-code', 'codex', 'antigravity']))
        or (v['scope_rev'] == 'confirmed-roots-local-opencode-v1'
            and isinstance(v['readers'], list) and 'opencode' in v['readers']
            and v['readers'] == [r for r in ('claude-code', 'codex', 'antigravity', 'opencode') if r in v['readers']])
    )
    if (v['method_rev'] != 'stage1-stream-job-v2' or not valid_scope
            or not safe(v['window_days']) or v['window_days'] != 14):
        return False
    ac, cc, jc = v['activity_coverage'], v['chat_coverage'], v['jobs_coverage']
    if any(c not in ('complete', 'partial', 'unavailable') for c in (ac, cc, jc)):
        return False
    a, j = v['activity'], v['jobs']
    if ac == 'unavailable':
        if a is not None or cc != 'unavailable':
            return False
    else:
        if not closed(a, 'agent_minutes occupied_minutes peak_agents peak_user_chats sdk_minutes sdk_unknown_minutes '
                         'human_origin_minutes automation_origin_minutes origin_unknown_minutes identity_conflicts'):
            return False
        if not all(safe(n) for k, n in a.items() if k != 'peak_user_chats'):
            return False
        t, o, p, c = a['agent_minutes'], a['occupied_minutes'], a['peak_agents'], a['peak_user_chats']
        if not (t == o == p == 0 or (1 <= o <= 20280 and p >= 1 and o + p - 1 <= t <= o * p)):
            return False
        human = a['human_origin_minutes']
        if (c is None) != (cc == 'unavailable'):
            return False
        if c is not None and (not safe(c) or c > min(p, human) or (c == 0 and cc != 'complete')):
            return False
        if human and not c:
            return False
        if cc == 'complete' and (ac != 'complete' or a['origin_unknown_minutes']):
            return False
        if (a['sdk_minutes'] + a['sdk_unknown_minutes'] > t
                or a['human_origin_minutes'] + a['automation_origin_minutes'] + a['origin_unknown_minutes'] != t
                or (ac == 'complete' and a['identity_conflicts'])):
            return False
    if jc == 'unavailable':
        return j is None
    if not closed(j, 'unique_business_jobs_claimed checked_business_jobs accepted_business_jobs business_claim_messages '
                     'unresolved_business_claims eligible_items labelled_items jobs_sampled'):
        return False
    if not all(safe(n) for k, n in j.items() if k not in ('eligible_items', 'labelled_items', 'jobs_sampled')):
        return False
    u, b, r = j['unique_business_jobs_claimed'], j['checked_business_jobs'], j['unresolved_business_claims']
    if (u > b or j['accepted_business_jobs'] > b or u + r > j['business_claim_messages']
            or (u > 0) != (j['business_claim_messages'] > r)):
        return False
    e, l, sampled = j['eligible_items'], j['labelled_items'], j['jobs_sampled']
    if sampled is not None and type(sampled) is not bool:
        return False
    if e is None and l is None:
        if sampled is not None:
            return False
    else:
        if not safe(e) or not safe(l) or l > e or sampled != (l < e):
            return False
        # With no labels and no independent job or claim evidence, jobs must be unavailable.
        if e and not l and not b and not j['business_claim_messages']:
            return False
    return jc != 'complete' or (e is not None and l == e and sampled is False and not r)


def valid_all_tasks_v1(tasks, parent):
    """The optional all-domain measure requires a validated v2 jobs block."""
    counts = ('checked_tasks', 'claimed_tasks', 'claim_messages', 'unresolved_claims')
    if not parent or parent['jobs'] is None:
        return False
    if type(tasks) is not dict or tasks.keys() != {*counts, 'coverage'}:
        return False
    if not all(is_count(tasks[k]) and tasks[k] <= 2**53 - 1 for k in counts):
        return False
    if tasks['coverage'] not in ('complete', 'partial'):
        return False
    resolved = tasks['claim_messages'] - tasks['unresolved_claims']
    if tasks['coverage'] == 'complete' and (tasks['unresolved_claims'] or parent['jobs_coverage'] != 'complete'):
        return False
    claimed = tasks['claimed_tasks']
    return claimed <= min(tasks['checked_tasks'], resolved) and (claimed > 0) == (resolved > 0)


QUALITY_VALUES = {
    'version': r'[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,5}(-alpha\.[0-9]{1,3})?',
    'model': r'claude-fable-5(-[12])?|claude-(opus|sonnet|haiku)-[345](-[0-9])?|gpt-[456](\.[0-9])?(-codex)?',
    'effort': r'low|medium|high|xhigh|max',
    'joint': r'multiple',
}


def valid_quality_changes(rows):
    from datetime import date
    keys = 'client kind old new last_old first_new days before_n after_n before_pct after_pct effort_known'.split()
    if type(rows) is not list or not 1 <= len(rows) <= 3:
        return False
    previous = None
    for row in rows:
        if type(row) is not dict or set(row) != set(keys):
            return False
        if not all(type(row[k]) is str for k in keys[:6]):
            return False
        kind = row['kind']
        if row['client'] not in ('claude', 'codex') or kind not in QUALITY_VALUES:
            return False
        if not all(re.fullmatch(QUALITY_VALUES[kind], row[k]) for k in ('old', 'new')):
            return False
        if kind != 'joint' and row['old'] == row['new']:
            return False
        if type(row['effort_known']) is not bool or (kind == 'effort' and not row['effort_known']):
            return False
        if type(row['days']) is not int or not 3 <= row['days'] <= 7:
            return False
        if not all(type(row[k]) is int and 10 <= row[k] <= 1000000 for k in ('before_n', 'after_n')):
            return False
        if not all(type(row[k]) in (int, float) and 0 <= row[k] <= 100 and round(row[k], 1) == row[k]
                   for k in ('before_pct', 'after_pct')):
            return False
        try:
            old, new = (date.fromisoformat(row[k]) for k in ('last_old', 'first_new'))
        except ValueError:
            return False
        if (not 2000 <= old.year <= new.year < 2100 or old.isoformat() != row['last_old']
                or new.isoformat() != row['first_new'] or not 0 <= (new-old).days <= 7
                or (previous and previous < new)):
            return False
        previous = new
    return True


def short_page_block(v):
    """Optional figures only the Short page reads: the finding, the locked questions and the window dates.
    Each part is a value or null. A part left null is not shown."""
    from datetime import date
    where = 'short_page_v1'
    extra = {'rework', 'unconfirmed_origin', 'task_kinds', 'limits', 'counts_withheld'}          # optional
    need(isinstance(v, dict), f'{where}: an object is expected')
    keys({k: x for k, x in v.items() if k not in extra}, ['window_dates', 'done_evidence', 'stepped_in', 'requests', 'providers'], where)
    back, unconfirmed, kinds = (v.get(k) for k in ('rework', 'unconfirmed_origin', 'task_kinds'))
    if back is not None:
        part, whole = ('unlinked', 'messages') if isinstance(back, dict) and 'messages' in back else ('sent_back', 'tasks')
        counts(back, [part, whole], where + '.rework')
        need(back[part] <= back[whole], f'{where}.rework: {part} cannot be larger than {whole}')
    if v.get('limits') is not None:
        keys(v['limits'], ['part', 'labels'], where + '.limits')
        need(all(type(x) is bool for x in v['limits'].values()), f'{where}.limits: true or false')
    need(type(v.get('counts_withheld', False)) is bool, f'{where}.counts_withheld: true or false')
    if unconfirmed is not None:
        keys(unconfirmed, ['paseo_left_out'], where + '.unconfirmed_origin')
        need(type(unconfirmed['paseo_left_out']) is bool, f'{where}.unconfirmed_origin.paseo_left_out: true or false')
    if kinds is not None:
        counts(kinds, ['business', 'engineering'], where + '.task_kinds')
    w, e, s, r, p = (v[k] for k in ('window_dates', 'done_evidence', 'stepped_in', 'requests', 'providers'))
    if w is not None:
        keys(w, ['start', 'end'], where + '.window_dates')
        try:
            start, end = (date.fromisoformat(w[k]) for k in ('start', 'end'))
        except (TypeError, ValueError):
            raise BadInput(f'{where}.window_dates: two dates are expected')
        need(w == {'start': start.isoformat(), 'end': end.isoformat()} and 2000 <= start.year <= 2098 and 0 <= (end - start).days <= 31,
             f'{where}.window_dates: a window of at most 32 days is expected')
    if e is not None:
        counts(e, ['messages', 'without_evidence'], where + '.done_evidence')
        need(e['without_evidence'] <= e['messages'], f'{where}.done_evidence: without_evidence cannot be larger than messages')
    if s is not None:
        counts(s, ['tasks', 'stepped', 'after_done'], where + '.stepped_in')
        need(s['after_done'] <= s['stepped'] <= s['tasks'], f'{where}.stepped_in: after_done, stepped and tasks contradict each other')
    if r is not None:
        keys(r, ['starts', 'long', 'median_minutes'], where + '.requests')
        need(is_count(r['starts']) and is_count(r['long']) and r['long'] <= r['starts']
             and type(r['median_minutes']) in (int, float) and 0 <= r['median_minutes'] <= 20160, f'{where}.requests: wrong values')
    if p is not None:
        need(isinstance(p, dict) and set(p) <= set(MAKERS + ['Other', 'Unidentified']) and all(map(is_count, p.values())),
             f'{where}.providers: minutes by provider name')
    return v


def parse(x):
    need(isinstance(x, dict), 'an object is expected')
    fields = x.copy()
    page_figures = fields.pop('short_page_v1', None)
    if page_figures is not None:
        short_page_block(page_figures)
    changes = fields.pop('quality_changes_v1', None)
    v = fields.pop('agent_activity_v2', None)
    all_tasks_present = 'all_tasks_v1' in fields
    all_tasks = fields.pop('all_tasks_v1', None)
    telemetry = dict.fromkeys(TASK_TELEMETRY)
    for key, check in zip(TASK_TELEMETRY, (work_slices_block, rework_profile_block, task_outcomes_block)):
        block = fields.pop(key, None)
        if block is not None:
            telemetry[key] = check(block)
    a = parse_charts(fields, page_figures and page_figures['providers'])
    if page_figures is not None:
        a['short_page_v1'] = page_figures
    if valid_quality_changes(changes):
        a["quality_changes_v1"] = changes
    # The approved driver, reference and social labels use incompatible units.
    a.update(driver=None, mult=False, share=False, **telemetry)
    if valid_activity_v2(v):
        a['agent_activity_v2'] = v
    parent = a.get('agent_activity_v2')
    if all_tasks_present or (parent is not None and parent['jobs'] is None):
        a['all_tasks_v1'] = all_tasks if valid_all_tasks_v1(all_tasks, parent) else None
    names = fields.get('harnesses', {}).get('names', [])
    if names:
        a['primary_harness'] = names[0] if names[0] in HARNESSES else None
    else:
        readers = a.get('agent_activity_v2', {}).get('readers', [])
        a['primary_harness'] = READER_HARNESSES.get(readers[0]) if readers else None
    return a


def parse_charts(x, minutes=None):
    if x.get('format') == 'checkup-short-input-v1':
        return load_short(x, minutes=minutes)
    if x.get('format') == 'checkup-detailed-input-v1':
        return load_detailed(x, minutes)
    need(x.get('format') == 'checkup-report-input-v1', 'format must be "checkup-report-input-v1", "checkup-short-input-v1" or "checkup-detailed-input-v1"')
    need(not REQUIRED - set(x), f'missing fields: {sorted(REQUIRED - set(x))}')
    need(not set(x) - REQUIRED - OPTIONAL, f'unknown fields: {sorted(set(x) - REQUIRED - OPTIONAL)}. Nothing outside the format is accepted')
    need(type(x['illustrative']) is bool, 'illustrative: true for invented numbers, false for a real reader')
    need(x['interface'] in INTERFACES, f'interface: one of {INTERFACES}')
    pv = x['providers']
    need(isinstance(pv, list) and pv and len(set(map(str, pv))) == len(pv) and all(p in PROVIDERS[:3] for p in pv), f'providers: a list from {PROVIDERS[:3]}')
    need(is_count(x['chats']) and x['chats'] > 0, 'chats: at least one chat is needed')
    sc = x['scope']
    keys(sc, ['tested', 'complete'], 'scope')
    need(sc['tested'] is True and sc['complete'] is True, 'scope: this template is only for a tested setup with complete data. An untested or partial Checkup has its own notice')

    ia = x['input_activity_v1']
    keys(ia, ['partial', 'window', 'classified'], 'input_activity_v1')
    need(type(ia['partial']) is int and ia['partial'] == 0, 'input_activity_v1.partial must be 0')
    w = ia['window']
    t, c, o, p = check_window(w, 'input_activity_v1.window')
    need(c >= 60, 'window: there are under 60 active minutes')
    keys(ia['classified'], ['g10', 'g30', 'g60'], 'input_activity_v1.classified')
    ps = {k: pause(ia['classified'][f'g{k}'], f'classified.g{k}') for k in (10, 30, 60)}
    five = x['five_plus_minutes']
    need(is_count(five) and five <= o and (five > 0) == (p >= 5), 'five_plus_minutes contradicts overlap or peak')
    days = x['daily_session_minutes']
    need(isinstance(days, list) and len(days) == 14 and all(map(is_count, days)) and sum(days) == t, 'daily_session_minutes: 14 whole numbers that add up to session_minutes are expected')

    r, b = runs_block(x['runs'])

    d = x['domain_slices']
    keys(d, ['all', 'business', 'engineering'], 'domain_slices')
    sb = {}
    for k in d:
        keys(d[k], ['tasks', 'sent_back'] + (['no_proof'] if k == 'business' else []), f'domain_slices.{k}')
        need(is_count(d[k]['tasks']), f'domain_slices.{k}.tasks: a whole number is expected')
        for q in ('sent_back', 'no_proof'):
            if q in d[k]:
                counts(d[k][q], ['n', 'd'], f'domain_slices.{k}.{q}')
                need(d[k][q]['n'] <= d[k][q]['d'], f'domain_slices.{k}.{q}: n is larger than d')
        sb[k] = d[k]['sent_back']
        need(sb[k]['d'] == d[k]['tasks'], f'domain_slices.{k}.sent_back.d must equal tasks')
    al, bu, en = (d[k]['tasks'] for k in ('all', 'business', 'engineering'))
    mixed = dict(n=sb['all']['n'] - sb['business']['n'] - sb['engineering']['n'], d=al - bu - en)
    need(al > 0 and 0 <= mixed['n'] <= mixed['d'], 'domain_slices: business and engineering do not fit into all')
    fl = flags_block(x['business_flags'], sb['business']['n'], bu)
    q = quality_block(x['business_quality'])
    ms = sampling_block(x['message_sampling'])

    pm = x.get('provider_minutes')
    if pm is not None:
        need(isinstance(pm, dict) and set(pm) <= set(PROVIDERS) and all(map(is_count, pm.values())) and sum(pm.values()) == t, f'provider_minutes: names from {PROVIDERS}, adding up to session_minutes')
        need({k for k, v in pm.items() if v and k != 'Unidentified'} - minor_providers(pm) <= set(pv), 'provider_minutes names a provider that is not in providers')
    la = x.get('launches')
    if la is not None:
        launches_block(la)
    nc = x.get('groups_without_category')
    need(nc is None or is_count(nc) and nc <= bu, 'groups_without_category: a whole number no larger than the business groups')

    extra = {k: x.get(k) for k in EXTRA}
    for k, check in (('tool_attempts', lambda v: tool_attempts_block(v, ps.values())), ('tool_minutes', tool_minutes_block), ('peak_minutes', lambda v: peak_minutes_block(v, w)), ('engineering_done', engineering_done_block)):
        if extra[k] is not None:
            check(extra[k])

    dh = x.get('detailed_href', 'detailed.html')
    need(isinstance(dh, str) and re.fullmatch(rf'detailed\.html|/sample-report|/dashboard/diagnostics\?result={UUID}', dh), 'detailed_href: detailed.html, /sample-report or /dashboard/diagnostics?result=UUID')
    return dict(ex=x['illustrative'], setup=[('AI interface', x['interface']), provider_line(dict(names=pv, complete=True), pm)], why={}, partial=False, untested=False, share=True, href=dh, label='Open detailed report', only_short=False, mult=True,
                chats=x['chats'], peak=p, avg=(20 * t + 840) // 1680 / 10, hours=t / 840, daily=per_day(t), total=t, clock=c, overlap=o,
                five=five, best=max(days), claims=d['business']['no_proof']['d'], proof=d['business']['no_proof']['n'], biz=bu, eng=en, tasks=al, sb=sb,
                flags=[fl[k] for k in FLAGS], q=q, fallback=nc, read=ms['read'], eligible=ms['eligible'], unread=ms['unreadable_tasks'], p50=r['p50_seconds'] / 60,
                p90=r['p90_seconds'] / 60, runs=r['count'], buckets=b, minutes=pm, spawns=la and [la['attempts'], la['chats'], la['largest_chat']], pause=ps,
                driver=driver(ia, sc), all_read=True, **extra)
