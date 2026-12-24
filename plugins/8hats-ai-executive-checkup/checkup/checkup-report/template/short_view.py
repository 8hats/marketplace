"""The Short report page (layout approved 23.12.2026): finding, comparison and Share, locked questions, one free
improvement, the 14-day return, collapsed details. The Detailed report does not use this module.

Every reader figure comes from the parsed input. A value that was not measured is absent or "Not measured"; a measured
zero stays 0; a partial reading keeps its coverage wording and is never compared or shared. No price is shown."""
import html, json, math
from datetime import date, timedelta

from driver import per_day
from render import (ALL_TASKS_ABSENT, ALT, CARD_BUTTON, LOCK, PARTIAL_USAGE, TIPS, deck_insight, dialogs, f, im, invite, local_card, notice, pl,
                    quality_changes, quality_short, retention, share_preview, task_evidence, top_rework_cause)

# The published 8Hats Lab founder profile (owner 23.12.2026). Approved constants with their period, never a reader's figure.
FOUNDER = dict(name='8Hats Lab founder', period='Dec 4–17, 2026', peak=41, hours=77.9, done=104, tasks=152)
PEAK_PARTIAL = 'Partial history. The measured peak may differ.'
JOBS_PARTIAL = 'Partial coverage. Additional evidence may change this count.'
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
DONE_VERIFY = 'https://github.com/8hats/marketplace/tree/main/plugins/done-verify'
COMMANDS = (('Claude Code', 'k-claude', 'claude plugin install done-verify <span class="nb">--marketplace</span> 8hats/marketplace'),
            ('Codex', 'k-codex', 'codex plugin marketplace add 8hats/marketplace &amp;&amp; codex plugin add done-verify@8hats'))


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


def facts(a):
    """The figures the finding and the locked questions use. A package sends them in short_page_v1; a complete input holds them."""
    own = a.get('short_page_v1')
    if own is not None:
        out = {k: own.get(k) for k in ('done_evidence', 'stepped_in', 'requests', 'providers', 'rework')}
    else:
        claims, proof, flags, g = a.get('claims'), a.get('proof'), a.get('flags'), (a.get('pause') or {}).get(30)
        out = dict(
            done_evidence=dict(messages=claims, without_evidence=proof) if claims is not None and proof is not None and proof <= claims else None,
            stepped_in=dict(tasks=a['biz'], stepped=sum(flags[:3]), after_done=flags[3]) if flags and a.get('biz') else None,
            requests=dict(starts=g['starts'], long=g['long'], median_minutes=g['median']) if g and g['active'] else None,
            providers=a.get('minutes'))
    v = a.get('agent_activity_v2') or {}
    sampled = own is None and a.get('read') is not None and a['read'] < a['eligible']
    if a.get('partial') or 'partial' in (v.get('activity_coverage'), v.get('jobs_coverage')) or sampled:
        out['done_evidence'] = out['rework'] = None   # incomplete coverage never becomes a verdict or a reminder figure
    return out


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
    out = dict(key='Output', head='Output · AI reports', text=None, desc='Business job count unavailable.', notes=[], how='', count=None)
    if tasks is None:
        out.update(desc='Task count unavailable.')
    elif tasks is not ALL_TASKS_ABSENT:
        n = tasks['claimed_tasks']
        out.update(desc='Tasks AI reported completing across all types of work', count=n,
                   how='Each top-level task counts once. A claim alone does not verify delivery.')
        if n or tasks['coverage'] == 'complete':
            out['text'] = f(n)
            if jobs:
                business = jobs['unique_business_jobs_claimed']
                if business <= n and (business or v['jobs_coverage'] == 'complete'):
                    out['notes'].append(f'{f(business)} business {pl(business, "task")} included.')
        if tasks['coverage'] == 'partial':
            out['notes'].append('Partial coverage.' if n else 'Partial coverage. No task count confirmed.')
        unconfirmed = (a.get('short_page_v1') or {}).get('unconfirmed_origin')
        if unconfirmed and out['text'] is None:
            out['notes'].append('We could not confirm which chats you started yourself.')
            if unconfirmed.get('paseo_left_out'):
                out['notes'].append('To fix this, run the Checkup again and include the Paseo folder.')
    elif jobs and not jobs['unique_business_jobs_claimed'] and v['jobs_coverage'] == 'partial':
        out.update(desc='Partial coverage. No job claims confirmed.')
    elif jobs:
        n = jobs['unique_business_jobs_claimed']
        out.update(text=f(n), count=n, desc=pl(n, 'Business job') + ' AI reported completing',
                   how='Each top-level job counts once, even if AI reported it several times. A claim alone does not verify delivery.',
                   notes=[JOBS_PARTIAL] if v['jobs_coverage'] == 'partial' else [])
    elif summary:
        business, total, claims, drift = summary
        why = 'Label consistency dropped.' if drift else 'Unique completions could not be counted.'
        out.update(head='Business tasks · Estimate', text=f(business), count=business, desc=f'of {f(total)} tasks classified as business',
                   how=f'{why} AI reported completion {f(claims)} {pl(claims, "time")} across business tasks. One task can have several reports.',
                   notes=['Based on the available history.'] if a.get('partial') or v.get('activity_coverage') == 'partial' else [])
    return out


def business_done(a):
    """(claimed, total) business tasks, only for a complete reading of the founder's scope. An all-task count is another scope."""
    v = a.get('agent_activity_v2') or {}
    jobs = v.get('jobs')
    # A null all-task count is never replaced by another one.
    missing = a.get('all_tasks_v1', ALL_TASKS_ABSENT) is None
    if a.get('partial') or missing or not jobs or v.get('jobs_coverage') != 'complete' or not jobs['checked_business_jobs']:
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


def case_of(a, fx, rs):
    """Which first screen: gap, clean, none_done, limited or unavailable."""
    ev = fx['done_evidence']
    if ev and ev['messages']:
        return 'gap' if ev['without_evidence'] else 'clean'
    act = (a.get('agent_activity_v2') or {}).get('activity')
    worked = bool(act and act['occupied_minutes']) or bool(rs[2]['count'])
    if not a.get('partial') and not worked and (a.get('chats') or 0) < FEW_CHATS:
        # Only the kit's own statement of no activity makes the history too short. Never a guess from a missing reading.
        idle = bool(act) and a['agent_activity_v2']['activity_coverage'] == 'complete'
        why = a.get('why') or {}
        if idle or 'no_activity' in (why.get('power'), why.get('usage')):
            return 'limited'
    return 'none_done' if ev else 'unavailable'


def found_chats(chats):
    """What a too-short history held. A count that was not read is never called zero chats."""
    return f'{f(chats)} {pl(chats, "chat")}' if chats else 'no chats' if chats == 0 else 'no AI activity'


def headline(case, ev, chats):
    if case == 'limited':
        return f'We found {found_chats(chats)} in {REPEAT_DAYS} days. Too few for a fair reading.'
    if case == 'none_done':
        return 'We found no “done” messages on business work'
    if case == 'unavailable':
        return 'Here is what we measured'
    m, n = ev['messages'], ev['without_evidence']
    said = 'AI said “done” once.' if m == 1 else f'AI said “done” {f(m)} times.'
    if case == 'clean':
        return said + (' That message came with evidence of a check.' if m == 1 else ' Every message came with evidence of a check.')
    if n == m:
        return said + (' We found no evidence of a check.' if m == 1 else f' In all {f(m)}, we found no evidence of a check.')
    return said + f' In {f(n)}, we found no evidence of a check.'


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


def rework_line(r):
    """One count and one name for rework, on the page and in the chat."""
    if not r or not r['sent_back']:
        return ''
    return f'{f(r["sent_back"])} of {f(r["tasks"])} {pl(r["tasks"], "task")} sent back or taken over'


def why_line(ev):
    """Why the recommended rule is for this person, from their own count. No count, no line."""
    if not ev or not ev['without_evidence']:
        return ''
    m, n = ev['messages'], ev['without_evidence']
    return f'Why this is for you: {f(n)} of {f(m)} “done” {pl(m, "message")} had no proof.'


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


def first_screen(a, case, fx, rs, window, slot, tool, status_html):
    """(extra class, left column, picture)."""
    ev, chats = fx['done_evidence'], a.get('chats')
    title = f'<h1 id="finding">{headline(case, ev, chats)}</h1>'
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
    body = title
    if case == 'gap':
        body += '<p class="say">The results may still be right. You just can’t tell from the chat.</p>' + dots(ev)
    elif case == 'clean':
        body += '<p class="say">That is the habit to keep. A recorded check can still miss an error, so it is worth a look now and then.</p>' + dots(ev)
    elif case == 'none_done':
        body += '<p class="say">Without completion reports there was no evidence to check.</p>'
    else:
        # A run without a chat of the person says why, right under the headline.
        body += f'<div class="say" style="font-weight:400">{status_html}</div>' if status_html else '<p class="say">This time we could not count how many “done” messages had evidence of a check.</p>'
        status_html = ''
    asks = a['href'] == '#detail-prompt'
    compare = f'ave today’s result to compare in {REPEAT_DAYS} days.'
    if case in ('gap', 'clean'):
        ask = 'See what happened next, and s' + compare
    else:                        # no finding to follow up: name the tasks only when a task count was measured
        ask = 'See your tasks in detail, and s' + compare if rs[2]['text'] is not None else 'S' + compare
    lead = f'<p class="big">{ask}</p>' if asks else ''
    note = f'<p class="nt">Copies a prompt for your {html.escape(tool)} chat. You approve what is uploaded.</p>' if asks else ''
    body += f'<div class="act">{lead}{detail_link(a, "btn xl")}{note}{slot}{status_html}</div>'
    return ('', body, 'r-proof')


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
    rework = '' if limited else rework_line(fx.get('rework'))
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
        also += [x for x in output['notes'] if x.startswith('Partial')] + ([f'{rework}.'] if rework else [])
        cards.append(card('Output', 'Business tasks AI said it finished', share_of(n, total), n / total,
                          share_of(FOUNDER['done'], FOUNDER['tasks']), FOUNDER['done'] / FOUNDER['tasks'], also))
    else:
        label = output['desc'] if output['head'].startswith('Output') else f'{output["head"]}: {output["desc"]}'
        cards.append(card('Output', label, output['text'], extra=output['notes'] + ([f'{rework}.'] if rework else [])))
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
                if a['href'] == '#detail-prompt' else '')
        tail = ('<p class="cav">More AI agents or hours does not mean better results. Two AI agents working for one hour count as two AI agent-hours. '
                'This is one example, not a target.</p>'
                f'<p class="duo mt16"><a class="ghost" href="{link("https://app.8hats.ai/best-performers", "compare")}">See how I compare</a>{share_button}</p>'
                f'{keep}<p class="nt mt8">Founder figures: verified Checkup, {FOUNDER["period"]}. Comparison with people in your role is coming.</p>')
    else:
        tail = '' if limited else example       # the first screen of a short history has its own example link
    heading = 'How do you compare?' if can else 'What we measured'
    say = f'<p class="big mt8">{" ".join(sentences)}</p>' if sentences else ''
    return (f'<section class="sec w" id="compare-you" aria-labelledby="compare-h"><h2 id="compare-h">{heading}</h2>{say}'
            f'<div class="three mt16">{"".join(cards)}</div>{tail}</section>')


def locks(a, fx):
    """A locked question appears only when the Detailed report of the same run has its answer."""
    cards = []

    href = html.escape(a['href'])
    opens = ' data-detail' if a['href'] == '#detail-prompt' else ''      # the same action as the main button

    def add(hero, unit, known, question):
        cards.append(f'<div class="paper lock"><p class="hero">{hero}<small> {unit}</small></p><p class="known">{known}</p>'
                     f'<div class="q"><a href="{href}"{opens}>{LOCK}<span>{question}</span></a></div></div>')
    s, r, p = fx['stepped_in'], fx['requests'], fx['providers']
    if s and s['stepped']:
        add(f(s['stepped']), f'of {f(s["tasks"])}', f'{pl(s["tasks"], "task")} where you stepped in', 'How many were after AI said “done”?')
    if r and r['long']:
        add(f'{r["median_minutes"]:g}', 'min', 'of AI work after a typical request', 'How much active time followed longer requests?')
    names = [n for n in MAKER_NAMES if (p or {}).get(n)]
    if len(names) > 1:
        add(str(len(names)), 'AI providers', f'shared your AI’s work: {", ".join(names[:-1])} and {names[-1]}', 'Which one did most of the work?')
    if not cards:
        return ''
    return (f'<section class="sec w locked" aria-labelledby="answers"><h2 id="answers">Your detailed report answers</h2>'
            f'<div class="three mt16">{"".join(cards)}</div><p class="mt16">{detail_link(a, "btn")}</p></section>')


def fix(case, advice=None, why=''):
    # «Fix» names a problem, so it is used only when a gap was found.
    title = {'gap': 'Not ready for the full report? Fix this one thing.', 'clean': 'Keep it that way',
             'limited': 'One thing you can set up today'}.get(case, 'Not ready for the full report? Try this one thing.')
    if advice:          # the package's one action: a prompt for the AI agent
        reason = f'<p class="mt12" data-why><b>{why}</b></p>' if why else ''
        return (f'<section class="sec w" aria-labelledby="fix"><h2 id="fix">{title}</h2><div class="paper mt16">'
                f'<blockquote id="p-verify">{html.escape(advice)}</blockquote>{reason}'
                '<p class="row mt12"><button class="ghost sm" type="button" data-copy="p-verify" hidden>Copy prompt</button>'
                '<span class="nt">Paste it into your AI agent chat. It asks before it changes a file.</span></p></div></section>')
    what = ('Ask your assistant to use it to define what “finished” means, run a fresh check and flag anything that still needs your review.'
            if case == 'clean' else 'Your assistant states what “finished” means, runs a fresh check and flags what still needs your review.')
    rows = ''.join(f'<div class="cmd"><b>{name}</b><code id="{key}">{command}</code>'
                   f'<button class="ghost sm" type="button" data-copy="{key}" aria-label="Copy the {name} command" hidden>Copy</button></div>'
                   for name, key, command in COMMANDS)
    return (f'<section class="sec w" aria-labelledby="fix"><h2 id="fix">{title}</h2><div class="paper mt16">'
            f'<p class="big"><b>Done Verify</b> is a free 8Hats skill. {what}</p><div class="mt12">{rows}</div>'
            f'<p class="mt12">Start a new chat and ask your assistant to use done-verify. <a href="{DONE_VERIFY}" rel="noreferrer" target="_blank">View Done Verify</a></p>'
            '<details class="tap"><summary>Prefer not to install? Copy one prompt</summary><div class="in">'
            '<blockquote id="p-verify">When you finish, show me what you produced, how you checked it and what you found. Flag anything you couldn’t verify.</blockquote>'
            '<p class="row mt12"><button class="ghost sm" type="button" data-copy="p-verify" hidden>Copy prompt</button>'
            '<span class="nt">You decide whether to accept the result.</span></p></div></details></div></section>')


def comeback(case, fx, window):
    if case == 'limited':
        return ''
    on = return_day(window)
    title = f'Come back on {day(on)}' if on else f'Come back in {REPEAT_DAYS} days to see your progress'
    if case in ('gap', 'clean'):
        m, n = fx['done_evidence']['messages'], fx['done_evidence']['without_evidence']
        panel = (f'<div class="paper mt16 ba"><div><p class="nt">Today</p><p class="hero">{f(n)}<small> of {f(m)}</small></p>'
                 '<p class="nt">without evidence of a check</p></div><div class="arr" aria-hidden="true">→</div>'
                 f'<div><p class="nt">{f"{day(on)}, {on.year}" if on else f"In {REPEAT_DAYS} days"}</p>'
                 f'<p class="hero q" aria-label="Not known yet">?</p><p class="nt">the same share, {REPEAT_DAYS} days on</p></div></div>')
        verb = 'had no' if n else 'lacked'
        text = f"Last result: {f(n)} of {f(m)} 'done' {pl(m, 'message')} {verb} evidence of a check. Run Checkup again and compare."
        kept = 'The reminder includes today’s result, so choose a private calendar.'
    else:
        panel = '<p class="big mt12">Pick one prompt to try. Then run another Checkup on the same setup and compare the two reports.</p>'
        text, kept = 'Run Checkup again on the same setup and compare.', 'The reminder stays in your calendar.'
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
    if v:
        names = {'claude-code': 'Claude Code', 'codex': 'Codex', 'antigravity': 'Antigravity'}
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

    def to(part):
        return href + part if href == 'detailed.html' or href[0] == '/' and '#' not in href else href
    profile = a.get('au_rework_profile')
    cause = top_rework_cause(profile)
    streams = len((a.get('au_work_slices') or {}).get('slices', []))
    outcomes = a.get('au_task_outcomes')
    active = bool(outcomes and outcomes['assigned_sessions'] > 0)
    tasks = len(outcomes['tasks']) if active else 0
    evidence = task_evidence(a, active, tasks)
    body = findings_html if local else ''
    body += deck_insight(streams, profile, cause) + evidence + how_we_count(a, rs, chat_note)
    tip_index = cause[2] if cause else 5
    tip = TIPS[tip_index]
    body += (f'<div class="one"><h3>One prompt to try now</h3><p><b>{tip[1]}</b></p><blockquote id="tip{tip_index}">{tip[2]}</blockquote>'
             f'<p class="row mt12"><button class="ghost sm" type="button" data-prompt="tip{tip_index}">Copy prompt</button>'
             '<span class="prompt-copy-status nt" role="status" aria-live="polite"></span></p>'
             f'<p><a class="quiet" href="{to("#prompts")}">Explore the prompts in your free detailed report →</a></p></div>')
    if local:
        body += setup_change(a, to)
    d = a['driver']
    if d:
        caveat = '<p class="nt">Based on the available history.</p>' if a.get('partial') else ''
        opened = 'Open the detailed report' if local else 'See your driving style in the detailed report'
        button = f'<div class="tr">{CARD_BUTTON}</div>' if image else ''
        body += (f'<details class="tap driver-link"><summary>Discover your AI driver style</summary><div class="in" id="driver">'
                 f'<p class="nt">What kind of AI driver are you?</p><h3>{d["title"]}</h3><p>{d["teaser"]}</p>{caveat}'
                 f'<a class="quiet" href="{to("#driver")}">{opened} →</a>{button}{im("r-" + d["key"], ALT["r-" + d["key"]], "pic")}</div></details>')
    if not evidence:
        body += retention(a, active, tasks)
    body += invite(a)      # the LinkedIn card and post, where this report has them
    body += (f'<h3>Also in this report</h3><p class="row"><a href="{link("https://app.8hats.ai/checkout/pit-crew", "pit_crew")}">See 8Hats Pit Crew</a>'
             '<button class="quiet js" type="button" data-print>Print / PDF</button></p>')
    return ('<details class="fold"><summary><span>More from this report<span class="nt">How we count, one prompt, task tracking</span></span></summary>'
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


def short(a, slot='', local=False, *, findings_html='', tool='AI agent', about_html=None, status_html=''):
    """slot, findings_html, about_html and status_html are trusted HTML from the caller. slot holds the upload instruction."""
    fx, window = facts(a), window_of(a)
    rs, chat_note = readings(a)
    case = case_of(a, fx, rs)
    limited = case == 'limited'
    share = {} if limited else share_fields(a)
    image = local_card(a) if local else None
    header_share = '<button class="ghost sm" type="button" data-result-share aria-haspopup="dialog" hidden>Share</button>' if share else ''
    tag = 'Short report' + (f' · {period(window)}' if window else '')
    sample = '<span class="sample">Sample data</span>' if a['ex'] else ''
    header = f'<header><div class="lg">{im("logo", "8Hats Lab")}<span class="tag">{tag}</span>{sample}</div>{header_share}</header>'
    compared = comparison(a, case, fx, rs, share)
    screen, body, art = first_screen(a, case, fx, rs, window, '' if limited else slot, tool, status_html)
    panel = (f'<section class="w" aria-labelledby="finding"><div class="band find {screen}" data-case="{case}"><div>{body}</div>'
             f'<div class="side">{im(art, ALT.get(art, ""), "")}</div></div></section>')
    middle = compared + ('' if limited else locks(a, fx))
    why = request = ''
    if limited:
        chats = a.get('chats')
        subject = f'{f(chats)} {pl(chats, "chat")} {"is" if chats == 1 else "are"}' if chats else 'this is'
        why = (f'<details class="fold"><summary>Why {subject} too few</summary>'
               '<div class="in"><p>Checkup reports shares: how often AI said “done” without evidence of a check, how often you stepped in. With few chats, '
               'one message moves a share a long way, and the reading says more about chance than about how you work.</p>'
               f'<p class="mt8">{method("limited")}</p></div></details>')
        # No main upload action on a history this short; the instruction stays one tap away.
        if slot or a['href'] != '#detail-prompt':
            action = '' if a['href'] == '#detail-prompt' else f'<p>{detail_link(a, "ghost")}</p>'
            request = f'<details class="fold send"><summary>Get the detailed report</summary><div class="in">{slot}{action}</div></details>'
    about = f'<details class="fold" id="upload"><summary>What is uploaded</summary><div class="in">{ABOUT if about_html is None else about_html}</div></details>'
    rest = f'<section class="sec w" aria-label="More">{why}{request}{more(a, case, rs, chat_note, local, findings_html, image)}{about}</section>'
    footer = f'<footer><span>8Hats AI Executive Checkup. Your detailed report stays private.</span>{method("footer")}</footer>'
    return (header + '<main id="summary" data-short>' + notice(a) + panel + middle + fix(case, (a.get('short_page_v1') or {}).get('advice_prompt'), why_line(fx['done_evidence'])) + comeback(case, fx, window) + rest + '</main>' + footer
            + result_dialog(share, a['ex']) + (share_preview(image) if image else '') + dialogs(a))
