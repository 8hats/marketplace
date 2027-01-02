"""The Short report page (layout approved 23.12.2026): finding, comparison and Share, locked questions, one free
improvement (headline, number and advice speak of the same main problem, owner 24.12.2026), the 14-day return, collapsed details. The Detailed report does not use this module.

Every reader figure comes from the parsed input. A value that was not measured is absent or "Not measured"; a measured
zero stays 0; a partial reading keeps its coverage wording and is never compared or shared. No price is shown."""
import html, json, math
from datetime import date, timedelta

from data import minor_providers
from driver import per_day
from main_problem import history_missing, partly_read, sample_note, sample_only, taken_over
from package_prescription import render_for_report
from problem_advice import advice_for, last_result
from render import (ALL_TASKS_ABSENT, ALT, CARD_BUTTON, LOCK, PARTIAL_USAGE, deck_insight, dialogs, f, im, invite, local_card, notice, pl,
                    quality_changes, quality_short, retention, share_preview, task_evidence, top_rework_cause)

# The published 8Hats Lab founder profile (owner 23.12.2026). Approved constants with their period, never a reader's figure.
FOUNDER = dict(name='8Hats Lab founder', period='Dec 4–17, 2026', peak=41, hours=77.9, done=104, tasks=152)
PEAK_PARTIAL = 'Partial history. The measured peak may differ.'
JOBS_PARTIAL = 'Partial coverage. Additional evidence may change this count.'
TASKS_PARTIAL = 'Partial coverage. Counted in the part of your history we could read and link.'
# The history was read in full and only a sample of the messages got labels: the same places, without «history» or «partial».
IN_PART = ' in the history we could read'
IN_SAMPLE = ' in the sample of messages we read'
SAMPLE_COUNTED = 'Counted from a sample of your messages.'
SAMPLE_NO_TASKS = 'In the sample of messages we read, no task count was confirmed.'
SAMPLE_NO_JOBS = 'In the sample of messages we read, no job claims were confirmed.'
# Counts that depend on a missing or failed label check (CHECKUP-ADVICE-02), in the Cabinet's words.
WITHHELD_COUNTS = 'We could not verify how AI classified the messages.'
LESS_CERTAIN = 'Less certain than usual: AI sorted some of our test messages differently than expected.'
NOT_MEASURED = 'Not measured'
MAKER_NAMES = ('Anthropic', 'OpenAI', 'Google', 'Moonshot AI')
REPEAT_DAYS = 14
MAX_DOTS = 220
# Guard, not a measure: a history with this many chats is never called too few, even with no active minutes.
FEW_CHATS = 10
# What the reader's AI provider may see, shown with the upload notes (approved with the 23.12 layout).
PROVIDER_NOTE = ('Your AI provider may process excerpts during classification. 8Hats receives no message text, code or file contents. '
                 'You review and approve the exact summary before uploading it to 8Hats. Public sharing is a separate choice.')
ABOUT = f'<p>This short report was made on your computer. Your results are uploaded only after you approve.</p><p class="nt mt8">{PROVIDER_NOTE}</p>'


def link(url, slot):
    """Links to our own sites carry the UTM rules."""
    base, _, part = url.partition('#')
    return html.escape(f"{base}{'&' if '?' in base else '?'}utm_source=checkup&utm_medium=report&utm_campaign=checkup&utm_content={slot}"
                       + ('#' + part if part else ''))


def method(slot):
    return f'<a href="{link("https://8hats.ai/checkup/how-we-count", slot)}">Methodology</a>'


def day(d):
    return f'{d:%B} {d.day}'


def window_of(a):
    w = (a.get('short_page_v1') or {}).get('window_dates')
    return (date.fromisoformat(w['start']), date.fromisoformat(w['end'])) if w else None


def period(window):
    if not window:
        return ''
    x, y = window
    return f'{x:%b} {x.day}–{y.day}' if (x.year, x.month) == (y.year, y.month) else f'{x:%b} {x.day} – {y:%b} {y.day}'


def read_in_part(a):
    """The one answer to «was the history read in part?» for the headline, the page, the chat, the advice and the reminder."""
    own = a.get('short_page_v1')
    sampled = a.get('read') is not None and a['read'] < a['eligible'] and (own is None or not a.get('ex'))
    return bool(((own or {}).get('limits') or {}).get('part')) or partly_read(a) or sampled


def advice_figures(a):
    """What the rule for the main problem reads. A package sends its counts in short_page_v1; a complete input holds them."""
    own = a.get('short_page_v1')
    a = dict(a, partial=read_in_part(a))
    if own is None:
        return a
    if 'limits' in own and own['limits'] is None and not a.get('ex'):      # labels that cannot be used name no problem
        return {}
    ev, back, asked, kinds = (own.get(k) for k in ('done_evidence', 'rework', 'requests', 'task_kinds'))
    return dict(a, claims=ev and ev['messages'], proof=ev and ev['without_evidence'], sb=dict(all=dict(n=back['sent_back'], d=back['tasks'])) if back and 'tasks' in back else None,
                biz=kinds['business'] if kinds else a.get('biz'), eng=kinds and kinds['engineering'], pause={30: asked} if asked else {}, engineering_done=None)


def facts(a, upload=None):
    """The figures the finding, the advice and the locked questions use. A package sends them in short_page_v1; a complete input
    holds them. partial: the history was read in part, so a count is shown with that limit and is never a verdict."""
    own = a.get('short_page_v1')
    if own is not None:
        out = {k: own.get(k) for k in ('done_evidence', 'stepped_in', 'requests', 'providers', 'rework', 'limits')}
    else:
        claims, proof, flags, g = a.get('claims'), a.get('proof'), a.get('flags'), (a.get('pause') or {}).get(30)
        out = dict(
            done_evidence=dict(messages=claims, without_evidence=proof) if claims is not None and proof is not None and proof <= claims else None,
            stepped_in=dict(tasks=a['biz'], stepped=sum(flags[:3]), after_done=flags[3]) if flags and a.get('biz') else None,
            requests=dict(starts=g['starts'], long=g['long'], median_minutes=g['median']) if g else None,
            providers=a.get('minutes'), rework=None)          # a complete input has no such block: not given
    source = a if upload is None else upload
    if upload is not None:
        out['done_evidence'] = source['short_page_v1']['done_evidence']
    # More messages than one run labels: the counts come from a sample. A complete task block does not say so, it covers fewer
    # tools. The choice of the problem stays the Cabinet's.
    out['partial'] = read_in_part(a) or read_in_part(source)
    out['limits'] = dict(part=out['partial'], labels=bool((out.get('limits') or {}).get('labels')))
    missing = history_missing(a) or history_missing(source)
    # The words only. Read in part with neither missing history nor a proven sample keeps the words of missing history.
    out['sample'] = sample_note(source) or sample_note(a)
    out['missing'] = out['partial'] and (missing or not out['sample'])
    out['where'] = IN_PART if out['missing'] else IN_SAMPLE if out['partial'] else ''
    out['advice'] = advice_for(advice_figures(source))
    out['withheld'] = bool((source.get('short_page_v1') or {}).get('counts_withheld'))
    if out['withheld']:                   # the check is the reason there is no problem to name, not the amount of history
        out['advice']['say'] = f'{WITHHELD_COUNTS} So this is one thing to try.'
    if out['limits']['labels']:
        out['advice']['check'] = None
    out['own'] = own_rewrites(a, out.get('rework'), out['partial'])
    return out


def restricted(limits):
    return bool(limits and any(limits.values()))


def limits_line(limits, sample='', missing=True):
    """What restricts the counted figures, for a business reader. Empty when they are complete and checked."""
    limits = limits or {}
    part = ''
    if limits.get('part'):
        history = 'These counts cover only the part of your history we could read and link.'
        part = f'{history} {sample}'.strip() if missing else f'{sample} These counts cover only that sample.'
    return ' '.join(x for x in (
        part,
        LESS_CERTAIN if limits.get('labels') else '') if x)


def limits_said(fx):
    """The limits, wherever a figure or a finding from the labels is stated. Nothing to restrict, nothing said."""
    stated = fx['done_evidence'] or fx['rework'] or fx['advice']['id'] != 'unknown'
    return limits_line(fx['limits'], fx['sample'], fx['missing']) if stated else ''


def readings(a):
    """Power, Usage and Output in the wording of the headlines. text is None when not measured; value only when comparable."""
    v = a.get('agent_activity_v2') or {}
    act, jobs = v.get('activity'), v.get('jobs')
    cut = bool(a.get('partial')) or v.get('activity_coverage') == 'partial'
    power = dict(key='Power', head='Power · Busiest minute', text=None, desc='Peak AI agent count unavailable.', notes=[], value=None)
    usage = dict(key='Usage', head='Usage · AI activity', text=None, desc='AI agent time unavailable.', notes=[], value=None,
                 unit='AI agent-hours')
    if act and act['occupied_minutes']:
        peak, minutes = act['peak_agents'], act['agent_minutes']
        amount, unit = per_day(minutes)
        power.update(text=f(peak), desc=pl(peak, 'AI agent') + ' active in your busiest minute', notes=[PEAK_PARTIAL] if cut else [],
                     value=None if cut else peak)
        usage.update(text=f"{amount} {'h' if unit == 'AI agent-hours' else 'min'}", desc=unit + ' observed per day', unit=unit,
                     notes=[PARTIAL_USAGE] if cut else [], value=None if cut else minutes / 840)
    elif act:
        if v['activity_coverage'] == 'complete':
            power.update(text='0', desc='AI agents active in your busiest minute', value=None if cut else 0)
        else:
            power.update(desc='Partial history. No active minutes observed.')
        usage.update(desc='No active minutes observed.')
    chat = act and act['peak_user_chats']
    chat_text = NOT_MEASURED if chat is None else f(chat)
    if chat:
        if v['activity_coverage'] == 'partial':
            chat_text += ' observed'
        elif v['chat_coverage'] == 'partial':
            chat_text = 'at least ' + chat_text
    note = f'<b>User chats with AI activity in the busiest minute</b> {chat_text}'
    return [power, usage, output_reading(a, v, jobs)], note


def output_reading(a, v, jobs):
    tasks, summary = a.get('all_tasks_v1', ALL_TASKS_ABSENT), a.get('task_summary')
    out = dict(key='Output', head='Output · AI reports', text=None,
               desc='Tasks AI reported completing across all types of work', notes=[], how='', count=None)
    if tasks is None or (tasks is ALL_TASKS_ABSENT and not jobs and not summary):
        out['notes'].append('Task count unavailable.')
        return out
    if tasks is not ALL_TASKS_ABSENT:
        n = tasks['claimed_tasks']
        out.update(count=n, how='Each top-level task counts once. A claim alone does not verify delivery.')
        if n or tasks['coverage'] == 'complete':
            out['text'] = f(n)
            if jobs:
                business = jobs['unique_business_jobs_claimed']
                if business <= n and (business or v['jobs_coverage'] == 'complete'):
                    out['notes'].append(f'{f(business)} business {pl(business, "task")} included.')
        if tasks['coverage'] == 'partial':
            if not sample_only(a):
                out['notes'].append(TASKS_PARTIAL if n else 'Partial coverage. No task count confirmed.')
            else:
                out['notes'].append(SAMPLE_COUNTED if n else SAMPLE_NO_TASKS)
        unconfirmed = (a.get('short_page_v1') or {}).get('unconfirmed_origin')
        if unconfirmed and out['text'] is None:
            out['notes'].append('We could not confirm which chats you started yourself.')
            if unconfirmed.get('paseo_left_out'):
                out['notes'].append('To fix this, run the Checkup again and include the Paseo folder.')
    elif jobs and not jobs['unique_business_jobs_claimed'] and v['jobs_coverage'] == 'partial':
        out.update(desc='Partial coverage. No job claims confirmed.' if not sample_only(a) else SAMPLE_NO_JOBS)
    elif jobs:
        n = jobs['unique_business_jobs_claimed']
        out.update(text=f(n), count=n, desc=pl(n, 'Business job') + ' AI reported completing',
                   how='Each top-level job counts once, even if AI reported it several times. A claim alone does not verify delivery.',
                   notes=[SAMPLE_COUNTED if sample_only(a) else JOBS_PARTIAL] if v['jobs_coverage'] == 'partial' else [])
    elif summary:
        business, total, claims, drift = summary
        why = 'Label consistency dropped.' if drift else 'Unique completions could not be counted.'
        out.update(head='Business tasks · Estimate', text=f(business), count=business, desc=f'of {f(total)} tasks classified as business',
                   how=f'{why} AI reported completion {f(claims)} {pl(claims, "time")} across business tasks. One task can have several reports.',
                   notes=['Based on the available history.'] if a.get('partial') or v.get('activity_coverage') == 'partial' else [])
    if out['text'] is not None and ((a.get('short_page_v1') or {}).get('limits') or {}).get('labels'):
        out['notes'].append(LESS_CERTAIN)
    return out


def business_done(a):
    """(claimed, total) business tasks, only for a complete reading of the founder's scope. An all-task count is another scope."""
    v = a.get('agent_activity_v2') or {}
    jobs = v.get('jobs')
    # A null all-task count is never replaced by another one.
    missing = a.get('all_tasks_v1', ALL_TASKS_ABSENT) is None
    if ((a.get('short_page_v1') or {}).get('limits') or {}).get('labels'):
        return None                       # labels that missed the check are never compared or shared
    if read_in_part(a) or missing or not jobs or v.get('jobs_coverage') != 'complete' or not jobs['checked_business_jobs']:
        return None
    return jobs['unique_business_jobs_claimed'], jobs['checked_business_jobs']


def share_of(n, d):
    return f'{f(n)} of {f(d)} <small>({math.floor(100 * n / d + .5)}%)</small>'


def share_fields(a):
    """The only three values that may leave the private report, each from a complete reading."""
    if a.get('untested'):
        return {}
    power, usage, _ = readings(a)[0]
    out, done = {}, business_done(a)
    if power['value'] is not None:
        out['peak'] = power['value']
    if usage['value'] is not None:
        hours = f'{usage["value"]:,.1f}'
        if hours != '0.0' or not usage['value']:
            out['hours'] = hours
    if done:
        out['tasks'] = done
    return out


def share_stats(share):
    out = []
    if 'peak' in share:
        out.append((f(share['peak']), pl(share['peak'], 'AI agent'), 'at peak'))
    if 'hours' in share:
        out.append((share['hours'] + ' h', 'AI agent-hours', 'per day'))
    if 'tasks' in share:
        claimed, total = share['tasks']
        out.append((f(claimed), f'of {f(total)} business {pl(total, "task")}', 'AI marked done'))
    return out


def share_text(share, sample):
    parts = []
    if 'peak' in share:
        parts.append(f"{f(share['peak'])} {pl(share['peak'], 'AI agent')} at {'the' if sample else 'my'} busiest minute.")
    if 'hours' in share:
        parts.append(f"{share['hours']} AI agent-hours a day.")
    if not parts and 'tasks' in share:
        claimed, total = share['tasks']
        parts.append(f'AI marked {f(claimed)} of {f(total)} business {pl(total, "task")} done.')
    return f"{'Sample, illustrative data: ' if sample else ''}{' '.join(parts)} How does your AI setup compare? https://8hats.ai/checkup"


def case_of(a, fx, rs, status_html=""):
    """Which first screen: problem (tasks or requests), gap (messages without evidence), clean, none_done, limited, empty or unavailable."""
    ev = fx['done_evidence']
    if fx['advice']['headline']:
        return 'problem'
    if ev and ev['messages']:
        if ev['without_evidence']:
            return 'gap'
        if not fx['partial']:
            return 'clean'
    act = (a.get('agent_activity_v2') or {}).get('activity')
    worked = bool(act and act['occupied_minutes']) or bool(rs[2]['count'])
    if status_html and not worked and not a.get('chats'):
        return 'empty'
    if not a.get('partial') and not worked and (a.get('chats') or 0) < FEW_CHATS:
        # Only the kit's own statement of no activity makes the history too short. Never a guess from a missing reading.
        idle = bool(act) and a['agent_activity_v2']['activity_coverage'] == 'complete'
        why = a.get('why') or {}
        if idle or 'no_activity' in (why.get('power'), why.get('usage')):
            return 'limited'
    return 'none_done' if ev and not fx['partial'] else 'unavailable'


def found_chats(chats):
    """What a too-short history held. A count that was not read is never called zero chats."""
    return f'{f(chats)} {pl(chats, "chat")}' if chats else 'no chats' if chats == 0 else 'no AI activity'


def headline(case, ev, chats):
    if case == 'limited':
        return f'We found {found_chats(chats)} in {REPEAT_DAYS} days. Too few for a fair reading.'
    if case == 'none_done':
        return 'We found no “done” messages on business work'
    if case in ('unavailable', 'empty'):
        return 'Here is what we measured'
    m, n = ev['messages'], ev['without_evidence']
    said = 'AI said “done” once.' if m == 1 else f'AI said “done” {f(m)} times.'
    if case == 'clean':
        return said + (' That message came with evidence of a check.' if m == 1 else ' Every message came with evidence of a check.')
    if n == m:
        return said + (' We found no evidence of a check.' if m == 1 else f' In all {f(m)}, we found no evidence of a check.')
    return said + f' In {f(n)}, we found no evidence of a check.'


def problem_dots(advice):
    """The number of the headline as dots. Amber marks what should become less: for requests these are the short ones."""
    n, total, stops = advice['reading']['n'], advice['reading']['total'], advice['id'] == 'stops'
    unit = 1
    while math.ceil(total / unit) > MAX_DOTS:
        unit *= 10
    shown, amber = math.ceil(total / unit), math.ceil((total - n if stops else n) / unit)
    key = 'Less than 10 minutes of AI work' if stops else 'Never reported finished' if advice['id'] == 'finish' else 'Sent back or taken over'
    thing = 'request' if stops else 'task'
    per = f'1 dot = {f(unit)} {thing}s' if unit > 1 else ''
    return (f'<div class="dotrow"><div class="dots" role="img" aria-label="{html.escape(advice["headline"]["title"])}{" " + per if per else ""}">'
            + '<i></i>' * (shown - amber) + '<i class="g"></i>' * amber + f'</div><span class="lgd">{key}</span>'
            + (f'<span class="per">{per}</span>' if per else '') + '</div>')


def dots(ev):
    m, n = ev['messages'], ev['without_evidence']
    unit = 1
    while math.ceil(m / unit) > MAX_DOTS:
        unit *= 10
    total, amber = math.ceil(m / unit), math.ceil(n / unit)
    marked = (f'{f(n)} {"is" if n == 1 else "are"} amber: no evidence of a check.' if n
              else 'None is amber: every message came with evidence of a check.')
    if unit == 1:
        label = f'{f(m)} {pl(m, "dot")}, one per “done” message. {marked}'
    else:                       # one dot stands for many messages, so dots and messages are counted apart
        grouped = (f'{f(amber)} {"dot is" if amber == 1 else "dots are"} amber, for {f(n)} {pl(n, "message")} with no evidence of a check.'
                   if n else marked)
        label = f'{f(total)} {pl(total, "dot")} for {f(m)} “done” messages, up to {f(unit)} messages each. {grouped}'
    key = '<span class="lgd">No evidence of a check</span>' if n else ''
    per = f'<span class="per">1 dot = {f(unit)} messages</span>' if unit > 1 else ''
    return (f'<div class="dotrow"><div class="dots" role="img" aria-label="{label}">'
            + '<i></i>' * (total - amber) + '<i class="g"></i>' * amber + f'</div>{key}{per}</div>')


def rework_line(r, where=''):
    """One count and one name for rework, on the page and in the chat."""
    if r and 'messages' in r:            # a fix without its task: messages are counted, a share of tasks would be too low
        n, loose = r['messages'], r['unlinked']
        which = '' if n == 1 else f'For {"all " if loose == n else ""}{f(loose)} of them we' if loose else None
        rest = '' if which is None else f'. {which or "We"} could not tell which task {"it belongs" if loose == 1 else "they belong"} to'
        return f'You sent work back or took it over in {f(n)} {pl(n, "message")}{rest}'
    if not r or not r['sent_back']:
        return ''
    return f'{f(r["sent_back"])} of {f(r["tasks"])} {pl(r["tasks"], "task")} sent back or taken over' + where


def own_rewrites(a, rework, partial):
    """Tasks the person took over, including statements of intent. None when that was not measured.
    Where every fix has its task, each of them is also one of the tasks sent back or taken over (of)."""
    found, act = taken_over(a), (a.get('agent_activity_v2') or {}).get('activity') or {}
    if not rework or not found or act.get('origin_unknown_minutes'):      # «yourself» needs chats with a known author
        return None
    n, seen = found
    back, tasks = rework.get('sent_back'), rework.get('tasks')
    whole = not partial and seen == tasks
    if not n and not whole:
        return None                       # nothing found in a part is no zero
    return dict(n=n, of=back if back is not None and n <= back else None, tasks=tasks, whole=whole)


def own_line(own):
    """The second line on rework, on the page and in the chat."""
    meaning = 'Taking over means you rewrote a task or said you would finish it without AI.'
    if own is None:
        return 'How many tasks you took over yourself: not measured. ' + meaning
    n, of = own['n'], own['of']
    number = f(n) if own['whole'] else 'at least ' + f(n)
    if of:
        if n == of and own['whole'] and n > 1:
            number = 'both' if n == 2 else 'all ' + number
        said = f'Of the {f(of)} {pl(of, "task")} sent back or taken over, you took over {number} yourself'
    elif not n:
        said = f'You took over 0 of your {f(own["tasks"])} {pl(own["tasks"], "task")} yourself'
    else:
        said = f'You took over {number} {pl(n, "task")} yourself'
    word = 'it' if n == 1 else 'them'
    said += f': you rewrote {word} or said you would finish {word} without AI.' if n else '. ' + meaning
    return said + ' Only what left a trace in the chat history is counted.'


def returned(advice):
    """The main problem is work sent back or taken over, so the headline already carries that count."""
    return bool(advice['headline']) and advice['id'] not in ('finish', 'stops')


def why_line(advice, where=''):
    """Why the advice is for this person, from the count it was chosen by. The same line on the page and in the chat."""
    if not advice['reading']:
        return ''
    n, total = advice['reading']['n'], advice['reading']['total']
    what = f'“done” {pl(total, "message")} had no proof' if advice['id'] == 'proof' else advice['result']
    return f'Why this is for you: {f(n)} of {f(total)} {what}{where}.'


def check_line(advice, where=''):
    """The number to watch and where it should go, for every named problem. The same line on the page and in the chat."""
    if not advice['check']:
        return ''
    check = advice['check'].replace('. The number', f'{where}. The number') if where else advice['check']
    return f'How you’ll know it works: run Checkup again in {REPEAT_DAYS} days. {check}'


def evidence_note(ev, where, withheld=False):
    """The reading of «done» messages where the first screen speaks of something else and no question card holds it."""
    if ev is None and withheld:
        return WITHHELD_COUNTS
    if ev is None:
        return 'This time we could not count how many “done” messages had evidence of a check.'
    m = ev['messages']
    if where:
        said = f'AI said “done” {"once" if m == 1 else f(m) + " times"}' if m else 'We found no “done” messages on business work'
        return said + where + '.' + ((' That message' if m == 1 else ' Each of them') + ' came with evidence of a check.' if m else '')
    if m:
        return headline('clean', ev, None)
    return 'We found no “done” messages on business work, so there was no evidence to check.'


def detail_link(a, cls):
    """The main action. A local run copies the upload instruction; otherwise it opens the address the input names."""
    href = html.escape(a['href'])
    if a['href'] == '#detail-prompt':
        return f'<a class="{cls}" href="{href}" data-detail>Get my free detailed report</a>'
    return f'<a class="{cls}" href="{href}">{html.escape(a["label"])} →</a>'


def return_day(window):
    """14 days after the run. The window ends the day before the run, so the next one starts right after this one."""
    return window[1] + timedelta(days=REPEAT_DAYS + 1) if window else None


def reminder(cls, text, on):
    return (f'<button class="{cls}" type="button" data-ics="{html.escape(text)}" data-on="{on.isoformat() if on else ""}" hidden>'
            f'Add a {REPEAT_DAYS}-day reminder</button>')


def first_screen(a, case, fx, rs, window, slot, tool, status_html, local_only=False):
    """(extra class, left column, picture)."""
    ev, chats = fx['done_evidence'], a.get('chats')
    problem = fx['advice']['headline'] if case == 'problem' else None
    title = f'<h1 id="finding">{html.escape(problem["title"], False) if problem else headline(case, ev, chats)}</h1>'
    limits = limits_said(fx)
    on = return_day(window)
    if case == 'limited':
        setup = dict(a['setup'])
        tools = setup.get('AI harnesses') or setup.get('AI harnesses include') or setup.get('AI interface')
        where = f' in {html.escape(tools).replace(" · ", " and ")}' if chats and tools and tools != 'Not available in this Checkup' else ''
        saw = found_chats(chats)
        when = f', {period(window)}, {window[1].year}' if window else ''
        again = f'on {day(on)}' if on else f'in {REPEAT_DAYS} days'
        note = 'Last time Checkup had too little history for a fair reading. Run it again.'
        return ('limited', f'''{title}<p class="say">What we saw: {saw}{where}{when}. Figures from so few chats would mislead you, so nothing below is compared with anyone.</p>{status_html}
<div class="act"><p class="big">Keep working as usual and run Checkup again {again}.</p>{reminder('btn xl', note, on)}
<p class="nt" role="status" aria-live="polite" data-ics-note>No account needed. The reminder stays in your calendar.</p>
<p><a class="quiet" href="{link('https://app.8hats.ai/best-performers', 'example')}">See an example result</a></p></div>''', 'r-back')
    body = title + (f'<p class="nt" data-limits>{limits}</p>' if limits else '')
    if problem:
        body += f'<p class="say">{html.escape(problem["text"], False)}</p>' + problem_dots(fx['advice'])
    elif case == 'gap':
        body += '<p class="say">The results may still be right. You just can’t tell from the chat.</p>' + dots(ev)
    elif case == 'clean':
        body += '<p class="say">That is the habit to keep. A recorded check can still miss an error, so it is worth a look now and then.</p>' + dots(ev)
    elif case == 'none_done':
        body += '<p class="say">Without completion reports there was no evidence to check.</p>'
    else:
        # A run without a chat of the person says why, right under the headline.
        body += f'<div class="say" style="font-weight:400">{status_html}</div>' if status_html else f'<p class="say">{evidence_note(ev, fx["where"], fx["withheld"])}</p>'
        status_html = ''
    asks = a['href'] == '#detail-prompt'
    compare = f'ave today’s result to compare in {REPEAT_DAYS} days.'
    if case == 'empty':
        ask = 'Keep this setup check, or run Checkup again after a full day of AI work.'
    elif case in ('problem', 'gap', 'clean'):
        ask = 'See what happened next, and s' + compare
    else:                        # no finding to follow up: name the tasks only when there are some
        ask = 'See your tasks in detail, and s' + compare if rs[2]['count'] else 'S' + compare
    lead = f'<p class="big">{ask}</p>' if asks else ''
    note = f'<p class="nt">Copies a prompt for your {html.escape(tool)} chat. You approve what is uploaded.</p>' if asks else ''
    if local_only:
        return ('', body + status_html, 'r-lanes' if problem else 'r-proof')
    body += f'<div class="act">{lead}{detail_link(a, "btn xl")}{note}{slot}{status_html}</div>'
    return ('', body, 'r-lanes' if problem else 'r-proof')


def tile(key):
    if key == 'Power':
        return '<div class="tile tar" aria-hidden="true">' + im('s-car') * 4 + '</div>'
    if key == 'Usage':
        return ('<div class="tile mint" aria-hidden="true"><svg viewBox="80 0 240 240" focusable="false"><circle cx="200" cy="120" r="88" class="bed"/>'
                '<path d="M200 16v32" class="st"/></svg></div>')
    return f'<div class="tile sand" aria-hidden="true">{im("s-flag")}</div>'


def bar(share, who):
    if share is None:
        return ''
    width = f'width:{round(share * 100, 1):g}%' if share else 'width:0;min-width:0'      # a measured zero draws nothing
    return f'<div class="trk" aria-hidden="true"><i class="{who}" style="{width}"></i></div>'


def card(key, label, you, you_bar=None, founder=None, founder_bar=None, extra=()):
    them = f'<div class="r"><dt>{FOUNDER["name"]}</dt><dd><b>{founder}</b></dd></div>{bar(founder_bar, "f")}' if founder else ''
    value = f'<b class="num">{you}</b>' if you is not None else f'<b class="num nm">{NOT_MEASURED}</b>'
    return (f'<article class="cmp" data-reading="{key}"><div class="top">{tile(key)}<h3><span class="lbl">{key}</span> {label}</h3></div>'
            f'<dl class="vs"><div class="r"><dt>You</dt><dd>{value}</dd></div>{bar(you_bar, "y")}{them}</dl>'
            + ''.join(f'<p class="note">{x}</p>' for x in extra if x) + '</article>')


def comparison(a, case, fx, rs, share):
    """The three number cards, always. Reader beside founder only for the same scope and complete readings."""
    power, usage, output = rs
    limited = case == 'limited'          # too little history to compare with anyone
    done = None if limited else business_done(a)
    rework = '' if limited or returned(fx['advice']) else rework_line(fx.get('rework'), fx['where'])
    given = a.get('short_page_v1') is not None          # without that block takeovers are not given, which is not «not measured»
    own = '' if limited or not given or not a.get('chats') or a.get('ex') else own_line(fx['own'])
    back = [f'{rework}.'] * bool(rework)
    takeover = f'<p class="mt12"><span data-own>{own}</span></p>' if own else ''
    example = f'<p class="mt12"><a class="quiet" href="{link("https://app.8hats.ai/best-performers", "example")}">See an example result</a></p>'
    share_button = '<button class="ghost" type="button" data-result-share aria-haspopup="dialog" hidden>Share my result</button>' if share else ''
    can = not limited and (power['value'] is not None or usage['value'] is not None or bool(done))
    cards = []
    for r, label, founder, amount in ((power, 'AI agents active in the busiest minute', str(FOUNDER['peak']), FOUNDER['peak']),
                                      (usage, f'{usage["unit"]} per day', f'{FOUNDER["hours"]} h', FOUNDER['hours'])):
        mine = None if limited else r['value']
        top = None if mine is None else max(mine, amount)
        cards.append(card(r['key'], label, r['text'], None if mine is None else mine / top, founder if mine is not None else None,
                          None if mine is None else amount / top, r['notes'] if r['text'] is not None else [r['desc']]))
    if done:
        n, total = done
        whole = output['count'] if a.get('all_tasks_v1') else None
        also = [f'AI reported completing {output["text"]} {pl(whole, "task")} across all types of work.' if whole is not None and output['text'] else None]
        also += [x for x in output['notes'] if x.startswith('Partial')] + back
        cards.append(card('Output', 'Business tasks AI said it finished', share_of(n, total), n / total,
                          share_of(FOUNDER['done'], FOUNDER['tasks']), FOUNDER['done'] / FOUNDER['tasks'], also))
    else:
        label = output['desc'] if output['head'].startswith('Output') else f'{output["head"]}: {output["desc"]}'
        cards.append(card('Output', label, output['text'], extra=output['notes'] + back))
    sentences = []
    if not limited and power['value'] is not None:
        mine = power['value']
        sentences.append('You ran the same number of AI agents at peak.' if mine == FOUNDER['peak'] else
                         f'You ran {"fewer" if mine < FOUNDER["peak"] else "more"} AI agents at peak.')
    if done:
        mine, theirs = done[0] / done[1], FOUNDER['done'] / FOUNDER['tasks']
        sentences.append('AI reported finishing a similar share of business tasks in both setups.' if abs(mine - theirs) * 100 <= 5 else
                         f'AI reported finishing a {"smaller" if mine < theirs else "larger"} share of your business tasks.')
    if can:
        keep = ('<p class="mt12">Get the detailed report to keep this comparison in your account. Only you can see it.</p>'
                if not a.get('local_only') and a['href'] == '#detail-prompt' else '')
        tail = ('<p class="cav">More AI agents or hours does not mean better results. Two AI agents working for one hour count as two AI agent-hours. '
                'This is one example, not a target.</p>'
                f'<p class="duo mt16"><a class="ghost" href="{link("https://app.8hats.ai/best-performers", "compare")}">See how I compare</a>{share_button}</p>'
                f'{keep}<p class="nt mt8">Founder figures: verified Checkup, {FOUNDER["period"]}. Comparison with people in your role is coming.</p>')
    else:
        tail = '' if limited else example       # the first screen of a short history has its own example link
    heading = 'How do you compare?' if can else 'What we measured'
    say = f'<p class="big mt8">{" ".join(sentences)}</p>' if sentences else ''
    ev = fx['done_evidence']           # with messages lacking evidence it has its own question card (locks)
    evidence = f'<p class="mt16" data-evidence>{evidence_note(ev, fx["where"], fx["withheld"])}</p>' if case == 'problem' and not (ev and ev['without_evidence']) else ''
    return (f'<section class="sec w" id="compare-you" aria-labelledby="compare-h"><h2 id="compare-h">{heading}</h2>{say}'
            f'<div class="three mt16">{"".join(cards)}</div>{takeover}{evidence}{tail}</section>')


def locks(a, fx):
    """A locked question appears only when the Detailed report of the same run has its answer. Three at most; a fourth reading
    keeps its number in a line under them. The reading of «done» messages comes first where the headline is about tasks or requests."""
    cards = []

    href = html.escape(a['href'])
    opens = ' data-detail' if a['href'] == '#detail-prompt' else ''      # the same action as the main button

    def add(hero, unit, known, question):
        if len(cards) == 3:
            rest.append(f'{hero} {unit} {known}. <a href="{href}"{opens}>{question}</a>')
            return
        cards.append(f'<div class="paper lock"><p class="hero">{hero}<small> {unit}</small></p><p class="known">{known}</p>'
                     f'<div class="q"><a href="{href}"{opens}>{LOCK}<span>{question}</span></a></div></div>')
    rest = []
    s, r, p, ev, advice = (fx[k] for k in ('stepped_in', 'requests', 'providers', 'done_evidence', 'advice'))
    if advice['headline'] and ev and ev['without_evidence']:
        add(f(ev['without_evidence']), f'of {f(ev["messages"])}', f'business “done” {pl(ev["messages"], "message")} without evidence of a check',
            'What counts as evidence?')
    repeats = returned(advice) and s and advice['reading'] == dict(n=s['stepped'], total=s['tasks'])       # the headline has this number
    if s and s['stepped'] and not repeats:
        add(f(s['stepped']), f'of {f(s["tasks"])}', f'{pl(s["tasks"], "task")} where you stepped in', 'How many were after AI said “done”?')
    if r and r['long']:
        add(f'{r["median_minutes"]:g}', 'min', 'of AI work after a typical request', 'How much active time followed longer requests?')
    names = [n for n in MAKER_NAMES if (p or {}).get(n) and n not in minor_providers(p)]
    if len(names) > 1:
        add(str(len(names)), 'AI providers', f'shared your AI’s work: {", ".join(names[:-1])} and {names[-1]}', 'Which one did most of the work?')
    if not cards:
        return ''
    warning = f'<p class="nt">{LESS_CERTAIN}</p>' if (fx.get('limits') or {}).get('labels') else ''
    return (f'<section class="sec w locked" aria-labelledby="answers"><h2 id="answers">Your detailed report answers</h2>{warning}'
            f'<div class="three mt16">{"".join(cards)}</div>{"".join(f"""<p class="mt12">{x}</p>""" for x in rest)}<p class="mt16">{detail_link(a, "btn")}</p></section>')


def fix(case, advice, where='', uncertain=False, local_only=False, prescription_html=''):
    """The one action: the prompt for the main problem, why it is for this person, and the number to watch."""
    # «Fix» names a problem, so it is used only when one was found.
    title = ('Not ready for the full report? Fix this one thing.' if advice['named'] else
             'One thing you can set up today' if case == 'limited' else 'Keep it that way' if case == 'clean' and advice['id'] == 'nothing' else
             'Not ready for the full report? Try this one thing.')
    if local_only and title.startswith('Not ready'):
        title = 'One thing you can set up today'
    told = advice['headline'] or advice['id'] == 'proof' and advice['reading']['n'] > 1         # the first screen already says it
    say = '' if told else f'<p data-finding>{html.escape(advice["say"], False)}</p>'
    why = why_line(advice, where)
    why = f'<p class="mt8" data-why><b>{html.escape(why, False)}</b></p>' if why else ''
    if uncertain and why:
        why += f'<p class="nt">{LESS_CERTAIN}</p>'
    lead, _, know = check_line(advice, where).partition(':')
    know = know and f'<p class="mt8" data-check><b>{lead}:</b>{html.escape(know, False)}</p>'
    return (f'<section class="sec w" aria-labelledby="fix" data-advice="{advice["id"]}"><h2 id="fix">{title}</h2><div class="paper mt16">{say}'
            f'<h3{" class=mt12" if say else ""}>{html.escape(advice["heading"], False)}</h3>{why}'
            f'<p class="mt8"><b>What you get:</b> {html.escape(advice["benefit"], False)}</p>{know}'
            f'<blockquote id="p-verify" class="prompt mt12">{html.escape(advice["prompt"], False)}</blockquote>'
            '<p class="row mt12"><button class="ghost sm" type="button" data-copy="p-verify" hidden>Copy prompt</button>'
            f'<span class="nt">{html.escape(advice["how"], False)}</span></p>{prescription_html}</div></section>')


def comeback(case, fx, window):
    if case == 'limited':
        return ''
    on = return_day(window)
    whole = not restricted(fx['limits'])       # a figure read in part is not a figure to compare the next Checkup with
    title = f'Come back on {day(on)}' if on else f'Come back in {REPEAT_DAYS} days to see your progress'
    advice = fx['advice']
    if case in ('problem', 'gap', 'clean') and whole:       # the number the advice is about, or «0 of n» when every message had evidence
        m, n = ((advice['reading']['total'], advice['reading']['n']) if case == 'problem' else
                (fx['done_evidence']['messages'], fx['done_evidence']['without_evidence']))
        counts = advice['counts'] if case == 'problem' else 'without evidence of a check'
        panel = (f'<div class="paper mt16 ba"><div><p class="nt">Today</p><p class="hero">{f(n)}<small> of {f(m)}</small></p>'
                 f'<p class="nt">{counts}</p></div><div class="arr" aria-hidden="true">→</div>'
                 f'<div><p class="nt">{f"{day(on)}, {on.year}" if on else f"In {REPEAT_DAYS} days"}</p>'
                 f'<p class="hero q" aria-label="Not known yet">?</p><p class="nt">the same share, {REPEAT_DAYS} days on</p></div></div>')
        verb = 'had no' if n else 'lacked'
        text = f"Last result: {f(n)} of {f(m)} 'done' {pl(m, 'message')} {verb} evidence of a check. Run Checkup again and compare."
        if case == 'problem':
            text = last_result(advice)
        kept = 'The reminder includes today’s result, so choose a private calendar.'
    else:
        if case == 'empty':
            panel = ('<p class="big mt12">Work with your AI agent for at least one full day (today is not counted until tomorrow), '
                     'then run Checkup again to get your first readings.</p>')
        else:
            panel = '<p class="big mt12">Try the prompt above. Then run another Checkup on the same setup and compare the two reports.</p>'
        text = 'Run Checkup again on the same setup and compare.' if whole else 'Run Checkup again and compare.'      # no result from a restricted reading
        kept = 'The reminder stays in your calendar.'
    return (f'<section class="sec w back" aria-labelledby="back-h"><div class="two mid"><div><h2 id="back-h">{title}</h2>{panel}'
            f'<p class="mt16">{reminder("ghost", text, on)}</p><p class="nt mt8" role="status" aria-live="polite" data-ics-note>No account needed. {kept}</p>'
            f'<p><a class="quiet" href="{link("https://8hats.ai/checkup", "return")}">Run another Checkup</a></p></div>{im("r-back", "", "pic")}</div></section>')


def setup_change(a, to):
    rows = quality_changes(a)
    if not rows:
        return ''
    r = rows[0]
    s = quality_short(r)
    more = f'See all {len(rows)} changes' if len(rows) > 1 else 'See dates and method'
    href = to('#changes')
    if href != 'detailed.html#changes':       # only a paired local HTML file has a guaranteed changes anchor
        more = html.escape(a['label'])
    return (f'<div class="qc-s" data-quality-change><h3>Latest change in your AI setup</h3><p><b>{s["name"]}</b></p>'
            f'<p class="nt">First observed {s["seen"]}</p><p class="qc-p"><span>{s["kind"]}</span>{s["effort"]}</p>'
            f'<p class="qc-r"><strong>{s["rates"]}</strong> <b class="{r["way"]}">{s["pp"]}</b></p>{s["sides"]}'
            f'<p class="nt">Share of comparable tasks you returned or took over. Timing alone does not prove cause. <a href="{href}">{more} →</a></p></div>')


def how_we_count(a, rs, chat_note):
    v = a.get('agent_activity_v2') or {}
    parts = [f'<p><b>{k}</b> {html.escape(str(val))}</p>' for k, val in a['setup']]
    if a.get('chats') is not None:
        parts.append(f'<p><b>{f(a["chats"])} AI {pl(a["chats"], "chat")}</b></p>')
    if v and any(r['text'] is not None for r in rs):
        names = {'claude-code': 'Claude Code', 'codex': 'Codex', 'antigravity': 'Antigravity', 'opencode': 'OpenCode'}
        readers = ' and '.join(names[r] for r in v['readers'])
        parts.append(f'<p>Power, Usage and Output cover {readers} and linked AI agent activity.</p>')
    parts.append(f'<p>{chat_note}</p>')
    if rs[1]['text']:
        parts.append('<p>We count each active AI agent once per minute, including child AI agents and SDK activity.</p>')
    if rs[2]['how']:
        parts.append(f'<p>{rs[2]["how"]}</p>')
    jobs = v.get('jobs')
    if jobs and v.get('jobs_coverage') == 'complete' and jobs['business_claim_messages'] > jobs['unique_business_jobs_claimed']:
        messages, claimed = jobs['business_claim_messages'], jobs['unique_business_jobs_claimed']
        parts.append(f'<p>Messages and tasks are different units. AI can say “done” more than once for one task: '
                     f'{f(messages)} {pl(messages, "message")}, {f(claimed)} {pl(claimed, "task")}.</p>')
    parts.append(f'<p>{method("how_we_count")}</p>')
    return '<h3>How we count</h3><div class="grid mt8">' + ''.join(parts) + '</div>'


def more(a, case, rs, chat_note, local, findings_html, image):
    href = html.escape(a['href'])
    opens = ' data-detail' if href == '#detail-prompt' else ''

    def to(part):
        return href + part if href == 'detailed.html' or href[0] == '/' and '#' not in href else href
    page = a.get('short_page_v1') or {}
    unusable = 'limits' in page and page['limits'] is None and not a.get('ex')
    profile = None if unusable else a.get('au_rework_profile')
    cause = top_rework_cause(profile)
    streams = len((a.get('au_work_slices') or {}).get('slices', []))
    outcomes = a.get('au_task_outcomes')
    active = bool(outcomes and outcomes['assigned_sessions'] > 0)
    tasks = len(outcomes['tasks']) if active else 0
    evidence = task_evidence(a, active, tasks)
    body = findings_html if local else ''
    insight = deck_insight(streams, profile, cause)
    if insight and profile and (page.get('limits') or {}).get('labels'):
        insight += f'<p class="nt">{LESS_CERTAIN}</p>'
    body += insight + evidence + how_we_count(a, rs, chat_note)
    if not a.get('local_only'):
        body += f'<p><a class="quiet" href="{to("#prompts")}"{opens}>Explore the prompts in your free detailed report →</a></p>'      # no second prompt here
    if local:
        body += setup_change(a, to)
    d = a['driver']
    if d:
        caveat = '<p class="nt">Based on the available history.</p>' if a.get('partial') else ''
        opened = 'Open the detailed report' if local else 'See your driving style in the detailed report'
        driver_link = '' if a.get('local_only') else f'<a class="quiet" href="{to("#driver")}"{opens}>{opened} →</a>'
        button = f'<div class="tr">{CARD_BUTTON}</div>' if image else ''
        body += (f'<details class="tap driver-link"><summary>Discover your AI driver style</summary><div class="in" id="driver">'
                 f'<p class="nt">What kind of AI driver are you?</p><h3>{d["title"]}</h3><p>{d["teaser"]}</p>{caveat}'
                 f'{driver_link}{button}{im("r-" + d["key"], ALT["r-" + d["key"]], "pic")}</div></details>')
    if not evidence:
        body += retention(a, active, tasks)
    body += invite(a)      # the LinkedIn card and post, where this report has them
    body += (f'<h3>Also in this report</h3><p class="row"><a href="{link("https://app.8hats.ai/checkout/pit-crew", "pit_crew")}">See 8Hats Pit Crew</a>'
             '<button class="quiet js" type="button" data-print>Print / PDF</button></p>')
    return ('<details class="fold"><summary><span>More from this report<span class="nt">How we count, task tracking</span></span></summary>'
            f'<div class="in">{body}</div></details>')


def result_dialog(share, sample):
    stats = share_stats(share)
    if not stats:
        return ''
    alt = ('Share card: 8Hats AI Executive Checkup. ' + ('Sample, illustrative data. ' if sample else '')
           + ''.join(' '.join(x) + '. ' for x in stats) + '8hats.ai/checkup')
    data = html.escape(json.dumps(dict(stats=stats, sample=bool(sample), cars=min(share.get('peak', 0), 4))))
    return (f'<dialog id="result-dlg" aria-labelledby="result-h"><h2 id="result-h">Share your result</h2>'
            f'<canvas id="result-cv" width="1200" height="630" role="img" aria-label="{html.escape(alt)}" data-result="{data}"></canvas>'
            '<img data-i="s-car" alt="" id="result-car" hidden>'
            '<p class="mt12">Only this image is shared. Your report stays private.</p>'
            '<p class="duo mt12"><button class="btn" type="button" id="result-save">Download image</button>'
            '<button class="ghost" type="button" data-copy="result-text">Copy post text</button><button class="ghost" type="button" data-close>Close</button></p>'
            f'<p class="nt mt8" id="result-text">{html.escape(share_text(share, sample))}</p></dialog>')


def short(a, slot='', local=False, *, upload=None, findings_html='', tool='AI agent', about_html=None, status_html='', local_only=False, env_timeline_html='', installed_state=None, setup_only=False, empty_window=False):
    """slot, findings_html, about_html and status_html are trusted HTML from the caller. slot holds the upload instruction."""
    if local_only:
        a = dict(a, local_only=True)
    fx, window = facts(a, upload), window_of(a)
    rs, chat_note = readings(a)
    case = case_of(a, fx, rs, status_html)
    limited = case == 'limited'
    share = {} if limited else share_fields(a)
    image = local_card(a) if local else None
    header_share = '<button class="ghost sm" type="button" data-result-share aria-haspopup="dialog" hidden>Share</button>' if share else ''
    tag = 'Short report' + (f' · {period(window)}' if window else '')
    sample = '<span class="sample">Sample data</span>' if a['ex'] else ''
    header = f'<header><div class="lg">{im("logo", "8Hats Lab")}<span class="tag">{tag}</span>{sample}</div>{header_share}</header>'
    compared = comparison(a, case, fx, rs, share)
    screen, body, art = first_screen(a, case, fx, rs, window, '' if limited else slot, tool, status_html, local_only)
    panel = (f'<section class="w" aria-labelledby="finding"><div class="band find {screen}" data-case="{case}"><div>{body}</div>'
             f'<div class="side">{im(art, ALT.get(art, ""), "")}</div></div></section>')
    middle = compared + ('' if limited or local_only else locks(a, fx))
    why = request = ''
    if limited:
        chats = a.get('chats')
        subject = f'{f(chats)} {pl(chats, "chat")} {"is" if chats == 1 else "are"}' if chats else 'this is'
        why = (f'<details class="fold"><summary>Why {subject} too few</summary>'
               '<div class="in"><p>Checkup reports shares: how often AI said “done” without evidence of a check, how often you stepped in. With few chats, '
               'one message moves a share a long way, and the reading says more about chance than about how you work.</p>'
               f'<p class="mt8">{method("limited")}</p></div></details>')
        # No main upload action on a history this short; the instruction stays one tap away.
        if not local_only and (slot or a['href'] != '#detail-prompt'):
            action = '' if a['href'] == '#detail-prompt' else f'<p>{detail_link(a, "ghost")}</p>'
            request = f'<details class="fold send"><summary>Get the detailed report</summary><div class="in">{slot}{action}</div></details>'
    about = f'<details class="fold" id="upload"><summary>What is uploaded</summary><div class="in">{ABOUT if about_html is None else about_html}</div></details>'
    if local_only:
        about = ''
    rest = f'<section class="sec w" aria-label="More">{why}{request}{more(a, case, rs, chat_note, local, findings_html, image)}{about}</section>'
    footer = f'<footer><span>8Hats AI Executive Checkup. Your chats stay private. Free accounts join the Benchmark to open the Detailed Report. Paid accounts can keep results private.</span>{method("footer")}</footer>'
    if local_only:
        footer = f'<footer><span>8Hats AI Executive Checkup. Your chats stay private.</span>{method("footer")}</footer>'
    prescription = render_for_report(
        a, case, fx,
        surface='local' if local else 'cabinet',
        installed_state=installed_state,
        setup_only=setup_only,
        empty_window=empty_window,
    )
    return (header + '<main id="summary" data-short>' + notice(a) + panel + middle + fix(case, fx['advice'], fx['where'], fx['limits']['labels'], local_only, prescription) + (env_timeline_html if local else '') + comeback(case, fx, window) + rest + '</main>' + footer
            + result_dialog(share, a['ex']) + (share_preview(image) if image else '') + dialogs(a))
