import math,html
import json,os
# The approved markup. Do not edit it for a single report: figures come from the input file, fixed copy from copy/.
C=os.path.dirname(os.path.abspath(__file__))+'/../copy/'
TIPS,LINES=json.load(open(C+'tips.json',encoding='utf-8')),json.load(open(C+'driver-card-lines.json',encoding='utf-8'))
hm=lambda t:f"{t//60:,} h {t%60:02d} min"
LI='<svg class="i" viewBox="0 0 256 256" aria-hidden="true"><path d="M216,24H40A16,16,0,0,0,24,40V216a16,16,0,0,0,16,16H216a16,16,0,0,0,16-16V40A16,16,0,0,0,216,24Zm0,192H40V40H216V216ZM96,112v64a8,8,0,0,1-16,0V112a8,8,0,0,1,16,0Zm88,28v36a8,8,0,0,1-16,0V140a20,20,0,0,0-40,0v36a8,8,0,0,1-16,0V112a8,8,0,0,1,15.79-1.78A36,36,0,0,1,184,140ZM100,84A12,12,0,1,1,88,72,12,12,0,0,1,100,84Z"/></svg>'
LOCK='<svg class="i" viewBox="0 0 256 256" role="img" aria-label="In the detailed report"><path d="M208,80H176V56a48,48,0,0,0-96,0V80H48A16,16,0,0,0,32,96V208a16,16,0,0,0,16,16H208a16,16,0,0,0,16-16V96A16,16,0,0,0,208,80ZM96,56a32,32,0,0,1,64,0V80H96ZM208,208H48V96H208V208Z"/></svg>'
FB='https://app.8hats.ai/dashboard/feedback?topic=report'
f=lambda x:f'{x:,}'
pc=lambda a,b:f'{100*a/b:.1f}%' if b else 'n/a'
sh=lambda x,d:'&lt;0.1%' if x and 100*x/d<.05 else pc(x,d)
lg=lambda v:f'<span class="long">{v}</span>' if len(v)>4 else v
pl=lambda n,w:w if n==1 else w+'s'
im=lambda n,alt='',c='':f'<img data-i="{n}" alt="{alt}" class="{c}">'
ALT={'r-team':'A team principal conducts from the pit wall while the crew changes tyres on one car and three others race past','r-sprint':'Five identical cars launch at once from a drag strip start line','r-expedition':'A convoy climbs a mountain trail while its leader points at the next ridge','r-precision':'A small sports car takes a tight mountain bend while a crew member measures the gap to the edge','r-steady':'A pickup truck carries an absurdly high load while a crew member drinks tea on top'}
PRINT='<button class="ghost" data-print>Print / PDF</button>'
H=lambda ex,kind,share=True,local=False:f'''<header><div class="w"><div class="lg">{im('logo','8Hats Lab')}<span class="tag">{('Sample '+kind.lower()+' report · Illustrative data') if ex else kind+' report'}</span></div><div class="hb">{'' if local else PRINT}{'<button class="li" data-share aria-haspopup="dialog">'+LI+'<span>Share on LinkedIn</span></button>' if share else ''}</div></div></header>'''
# Fixed wording for a number that was not measured. The input sends only the code.
WHY=dict(no_activity='No active minutes were recorded.',partial_history='Part of the history is missing, so this number is not shown.',no_business_work='No business work was read for this report.',counts_disagree='The counts in this report do not agree.',not_read='This Checkup did not collect this number.')
# Partial history: the measured number stays, with its limit right under it (owner, 17.12.2026). The partial flag alone never hides Usage.
PARTIAL_USAGE='Coverage is incomplete — measured usage may be higher or lower than actual usage.'
def notice(a):
    if not a['untested']: return ''
    rows=''.join(f"<li>Harness: {p['harness']} · LLM provider: {p['provider']}</li>" for p in a['pairs'])
    draft='Please review my setup and let me know when I can get a reliable report.'+''.join(f"&#10;Harness: {p['harness']} · LLM provider: {p['provider']}" for p in a['pairs'])
    return f'<section class="prov w" role="note"><div><h2>These results are provisional</h2><p>We haven’t tested this setup yet.</p>{"<ul>"+rows+"</ul>" if rows else ""}<button class="btn" data-feedback="support" data-draft="{draft}">Request support for my setup</button></div></section>'
# In the detailed report: a block without its numbers says so, with the reason. The complete report never uses it.
def missing(a,*names):
    k=next((n for n in names if n in a['why']),None)
    return f'<p class="gone"><b>Not measured.</b> {WHY[a["why"].get(k) or "not_read"]}</p>'
# The tile keeps its scene but stays empty and dashed: a grid without cars, a track without a lap, flags without a finish.
def blank(c):
    dash=lambda body:f'<svg viewBox="0 0 400 400">{body}</svg>'
    art=dict(tar=''.join(f'<path d="M{x} {y+84}V{y}h84v84"/>' for x,y in ((48,56),(158,80),(268,56),(48,216),(158,240),(268,216))),
      mint='<circle cx="200" cy="200" r="158" class="bed"/><circle cx="200" cy="200" r="118" class="bed"/><circle cx="200" cy="200" r="158"/><circle cx="200" cy="200" r="118"/><path d="M200 25V99" class="line"/>',
      sand=''.join(f'<g transform="translate({x} {y}) rotate(-9)"><path d="M0 128V0" class="line"/><path d="M0 4c30-18 52 18 92 0v60c-40 18-62-18-92 0"/><path d="M6 8q20-10 40 0v24q-20-6-40 0zM46 32q22 10 42 2v26q-22 8-42 0z" class="chk0"/></g>' for x,y in ((70,52),(232,52),(70,220),(232,220))))
    return f'<div class="tile {c} none" aria-hidden="true">{dash(art[c])}</div>'
def visible_metrics(a):
    """Distinct readings in Detailed, in README order. Test presence unless the page hides zero."""
    pauses = a['pause']
    tools = pauses and all(g['calls'] is not None for g in pauses.values())
    v = a.get('agent_activity_v2')
    extra = []
    if v:
        if v['activity']:
            if v['activity']['occupied_minutes']:
                extra.append('agent_daily')
            if v['activity']['occupied_minutes'] or v['activity_coverage'] == 'complete':
                extra += [k for k, n in v['activity'].items() if n is not None]
            else:
                extra.append('identity_conflicts')
        if v['jobs']:
            extra += [k for k, n in v['jobs'].items() if k != 'jobs_sampled' and n is not None
                      and not (k == 'unique_business_jobs_claimed' and not n and v['jobs_coverage'] == 'partial')]
    return extra + [name for shown, names in (
        (a['peak'] is not None, 'peak'),
        (a['claims'] is not None, 'claims'),
        (a['best'] is not None, 'best'),
        (a['flags'], 'accepted'),
        (a['chats'] is not None, 'chats'),
        (a['total'] is not None, 'total clock mean_chats overlap concurrency_mix'),
        (a['minutes'], 'provider_mix'),
        (a['spawns'] and a['spawns'][0], 'launches launch_chats largest_launch_count'),
        (pauses, 'groups median_active mean_active active long_groups long_minutes'),
        (30 in pauses, 'active_duration_mix'),
        (a['runs'] is not None, 'runs'),
        (a['runs'], 'p50 p90'),
        (a['tasks'] is not None, 'tasks'),
        (a['tasks'], 'task_mix'),
        (a['tasks'] and a['sb'], 'changed changed_by_type'),
        (a['fallback'], 'uncategorized'),
        (a['runs'] and a['buckets'], 'run_duration_mix'),
        (a['claims'] and a['proof'] is not None, 'proof_gaps'),
        (a['q'], 'business_starts'),
        (a['q'] and a['q']['outcome_d'], 'checked outcome_mix'),
        (a['flags'] and a['biz'], 'intervention_mix'),
        (tools, 'median_attempts groups_without_attempts linked_attempts'),
        (tools and a['tool_attempts'], 'tool_attempts'),
        (a['tool_minutes'], 'tool_minutes parallel_tool_minutes'),
        (a['peak_minutes'], 'peak_minutes'),
        (a['flags'], 'changed_after_claim'),
        (a['engineering_done'], 'engineering_claims engineering_gaps'),
        (a['read'], 'read eligible'),
        (a['unread'] is not None, 'unread'),
    ) if shown for name in names.split()]

def report_jump(a):
    n = len(visible_metrics(a))
    label = f'{n} {pl(n, "metric")} ↓' if n else 'No metrics measured'
    return f'<a href="#power">Charts and details<br><small>Full report below · {label}</small></a>'

def lead(a,jump):
    j='<div class="jump" aria-label="Report sections">'+'<a href="#prompts">8 prompts to try</a><a href="#subscribe">Pit Crew</a>'+report_jump(a)+'</div>' if jump else ''
    return f'''<div class="lead w"><h1>8Hats AI Executive Checkup</h1><div class="set">{''.join(f'<p><b>{k}</b> {v}</p>' for k,v in a['setup'])}{'' if a['chats'] is None else '<p><b>'+f(a['chats'])+' '+pl(a['chats'],'AI chat')+'</b></p>'}</div>{j}</div>'''+notice(a)
def cars(n):
    c=max(2,math.ceil(math.sqrt(n*1.25)));r=math.ceil(n/c);o=''
    for k in range(n):
        x,y=k%c,k//c;w=100/c;h=90/r
        o+=f'<i style="left:{x*w+w*.14:.2f}%;top:{6+y*h+(h*.12 if x%2 else 0):.2f}%;width:{w*.72:.2f}%;height:{h*.8:.2f}%;--d:{(k*37%n)*45}ms">{im("s-car")}</i>'
    return f'<div class="tile tar" role="img" aria-label="{n} race cars on a starting grid, one for each chat">{o}</div>'
def laps(h):
    n=max(1,math.ceil(h/24));o='';R0=158;g=40 if n<4 else 80/(n-1);z='' if n<4 else f' style="stroke-width:{g*.825:.1f}"'
    for k in range(n):
        R=R0-k*g;p=min(1,h/24-k);C=2*math.pi*R
        o+=f'<circle cx="200" cy="200" r="{R}" class="ln"{z}/><circle cx="200" cy="200" r="{R}" class="dn"{z} stroke-dasharray="{C*p:.1f} {C:.1f}" transform="rotate(-90 200 200)"/><circle cx="200" cy="200" r="{R}" class="md"/>'
    p=h/24-(n-1);R=R0-(n-1)*g;q=min(1,g/40);a=360*p
    o+=f'<g transform="rotate({a:.1f} 200 200)"><image data-i="s-car" x="{200-21*q:g}" y="{200-R-44*q:g}" width="{42*q:g}" height="{88*q:g}" transform="rotate(90 200 {200-R})"/></g><path d="M200 {200-R0-17}V{200-R0+(n-1)*g+17*q:g}" class="st"/>'
    return f'<div class="tile mint" role="img" aria-label="{h} hours drawn as laps of a track, one lap is 24 hours"><svg viewBox="0 0 400 400">{o}<text x="200" y="197">One lap</text><text x="200" y="221">= 24 hours</text></svg></div>'
def flags(n,gap=0):
    # A measured zero: one empty outline of a flag and the words, so it looks neither like one flag nor like Not measured.
    if not n: return f'<div class="tile sand zero" role="img" aria-label="No finish flags: we found no done messages on business tasks">{im("s-flag")}<em class="per">No “done” messages</em></div>'
    N,G,u=n,gap,1 if n<=600 else 10;n,gap=math.ceil(n/u),math.ceil(gap/u)
    c=max(3,math.ceil(math.sqrt(n*1.15)));r=math.ceil(n/c)
    return f'<div class="tile sand {"gap" if gap else ""}" role="img" aria-label="{N} finish flags, one for each message{f"; {G} of them are marked" if G else ""}"><div class="fl" style="--c:{c};--r:{r}">'+''.join(f'<i class="{"o" if k>=n-gap else ""}">{im("s-flag")}</i>' for k in range(n))+'</div>'+('<em class="per">1 flag = 10 messages</em>' if u>1 else '')+'</div>'
# Four characters and "min" do not fit the column at full size.
wide=lambda v,u:f'<span class="mins">{v}{u}</span>' if '>min<' in u and len(v)>3 else lg(v)+u
ALL_TASKS_ABSENT = object()


def activity_deck(v, insight='', task_summary=None, partial=False, all_tasks=ALL_TASKS_ABSENT):
    from driver import per_day
    a, j = v.get('activity'), v.get('jobs')
    nm = '<span class="nm">Not measured</span>'
    chat = a and a['peak_user_chats']
    chat_text = 'Not measured' if chat is None else f(chat)
    if chat:
        if v['activity_coverage'] == 'partial':
            chat_text += ' observed'
        elif v['chat_coverage'] == 'partial':
            chat_text = 'at least ' + chat_text
    chat_note = '<b>User chats with AI activity in the busiest minute</b> ' + chat_text
    rows = []
    limits = ['', '', '']
    if a and a['occupied_minutes']:
        peak, minutes = a['peak_agents'], a['agent_minutes']
        # Limit illustration complexity independently of the measured values.
        grid = cars(peak).replace('each chat', 'each AI agent') if peak <= 600 else im('r-lanes', '', 'tile tar')
        rows.append(('Power · Busiest minute', f(peak), '', pl(peak, 'AI agent') + ' active in your busiest minute', grid, chat_note))
        value, unit = per_day(minutes)
        suffix = 'h' if unit == 'AI agent-hours' else 'min'
        track = laps(minutes / 840) if minutes <= 840 * 24 * 30 else im('r-away', '', 'tile mint')
        rows.append(('Usage · AI activity', value, f' <small>{suffix}</small>', unit + ' observed per day', track,
                     'We count each active AI agent once per minute, including child AI agents and SDK activity.'))
        if v['activity_coverage'] == 'partial':
            limits[0] = '<p class="cav">Partial history. The measured peak may differ.</p>'
            limits[1] = f'<p class="cav">{PARTIAL_USAGE}</p>'
    elif a:
        confirmed = v['activity_coverage'] == 'complete'
        desc = 'AI agents active in your busiest minute' if confirmed else 'Partial history. No active minutes observed.'
        rows.append(('Power · Busiest minute', '0' if confirmed else nm, '', desc,
                     cars(0).replace('each chat', 'each AI agent') if confirmed else blank('tar'), chat_note))
        rows.append(('Usage · AI activity', nm, '', 'No active minutes observed.', blank('mint'), ''))
    else:
        rows.extend([('Power · Busiest minute', nm, '', 'Peak AI agent count unavailable.', blank('tar'), chat_note),
                     ('Usage · AI activity', nm, '', 'AI agent time unavailable.', blank('mint'), '')])
    if all_tasks is None:
        rows.append(('Output · AI reports', nm, '', 'Task count unavailable.', blank('sand'), ''))
    elif all_tasks is not ALL_TASKS_ABSENT:
        n = all_tasks['claimed_tasks']
        value = f(n) if n or all_tasks['coverage'] == 'complete' else nm
        if value != nm and len(value) > 8:
            value = f'<span class="all-tasks-long">{value}</span>'
        notes = []
        if j and value != nm:
            business = j['unique_business_jobs_claimed']
            if business <= n and (business or v['jobs_coverage'] == 'complete'):
                notes.append(f'<b>{f(business)} business {pl(business, "task")}</b> included.')
        if all_tasks['coverage'] == 'partial':
            notes.append('Partial coverage.' if n else 'Partial coverage. No task count confirmed.')
        if notes:
            limits[2] = '<p class="cav">' + ' '.join(notes) + '</p>'
        rows.append(('Output · AI reports', value, '', 'Tasks AI reported completing across all types of work',
                     im('output-square', '', 'tile sand'), 'Each top-level task counts once. A claim alone does not verify delivery.'))
    elif j and not j['unique_business_jobs_claimed'] and v['jobs_coverage'] == 'partial':
        rows.append(('Output · AI reports', nm, '', 'Partial coverage. No job claims confirmed.', blank('sand'), ''))
    elif j:
        jobs = j['unique_business_jobs_claimed']
        art = (flags(jobs).replace('message', 'job').replace('done jobs on business tasks', 'claimed jobs')
               .replace('No “done” jobs', 'No jobs claimed')) if jobs <= 600 else im('output-square', '', 'tile sand')
        rows.append(('Output · AI reports', f(jobs), '', pl(jobs, 'Business job') + ' AI reported completing', art,
                     'Each top-level job counts once, even if AI reported it several times. A claim alone does not verify delivery.'))
        if v['jobs_coverage'] == 'partial':
            limits[2] = '<p class="cav">Partial coverage. Additional evidence may change this count.</p>'
    elif task_summary:
        business, total, claims, drift = task_summary
        why = 'Label consistency dropped.' if drift else 'Unique completions could not be counted.'
        note = f'{why} AI reported completion {f(claims)} {pl(claims, "time")} across business tasks. One task can have several reports.'
        art = im('output-square', '', 'tile sand')
        if partial or v.get('activity_coverage') == 'partial':
            limits[2] = '<p class="cav">Based on the available history.</p>'
        rows.append(('Business tasks · Estimate', f(business), '', f'of {f(total)} tasks classified as business', art, note))
    else:
        rows.append(('Output · AI reports', nm, '', 'Business job count unavailable.', blank('sand'), ''))
    return deck_rows(rows, limits, insight)


def activity_evidence(v):
    a, j = v.get('activity'), v.get('jobs')
    time = jobs = 'Not measured.'
    if a and not a['occupied_minutes'] and v['activity_coverage'] == 'partial':
        time = f"Partial history. No active minutes observed. Unresolved identity conflicts · {f(a['identity_conflicts'])}."
    elif a:
        time = (f"{f(a['agent_minutes'])} AI agent-minutes across {f(a['occupied_minutes'])} active minutes. "
                f"User chats accounted for {f(a['human_origin_minutes'])} AI agent-minutes, independent automation for {f(a['automation_origin_minutes'])} "
                f"and {f(a['origin_unknown_minutes'])} had no known source. "
                f"SDK use can overlap both groups. We identified {f(a['sdk_minutes'])} SDK minutes "
                f"and could not classify {f(a['sdk_unknown_minutes'])}. "
                f"Unresolved identity conflicts · {f(a['identity_conflicts'])}.")
    if j:
        labels = ('Label counts unavailable.' if j['eligible_items'] is None else
                  f"We labelled {f(j['labelled_items'])} of {f(j['eligible_items'])} eligible items.")
        coverage = 'Partial job coverage.' if v['jobs_coverage'] == 'partial' else 'Full job coverage in the reviewed history.'
        jobs = (f"{f(j['business_claim_messages'])} completion messages, {f(j['unresolved_business_claims'])} unresolved. "
                f"{f(j['checked_business_jobs'])} business tasks identified, {f(j['accepted_business_jobs'])} accepted. "
                f"{labels} {coverage} We did not scale up the counts.")
    return (f'<section class="ae"><div class="w two top"><article><p class="kick">AI agent activity</p>'
            f'<h2>What started the work?</h2><p>{time}</p></article><article class="am"><p class="kick">Business jobs</p>'
            f'<h2>What did AI report?</h2><p>{jobs}</p></article></div></section>')


def deck(a, insight=''):
    v = a.get('agent_activity_v2')
    scope = ''
    if v:
        names = {'claude-code': 'Claude Code', 'codex': 'Codex', 'antigravity': 'Antigravity'}
        readers = ' and '.join(names[r] for r in v['readers'])
        scope = f'<p class="w nt">Power, Usage and Output cover {readers} and linked AI agent activity.</p>'
    return scope + activity_deck(v or {}, insight, a.get('task_summary'), a.get('partial', False),
                                 a.get('all_tasks_v1', ALL_TASKS_ABSENT))


def deck_rows(R, lim, insight=''):
    return '<section class="deck w">'+''.join(f'<article class="rd" style="--k:{k}">{t}<div class="rt"><div class="reading"><h2>{n}</h2><div class="num">{wide(v,u)}</div></div><p class="desc">{d}</p>{lim[k]}</div></article>' for k,(n,v,u,d,t,_) in enumerate(R))+''.join(f'<p class="rn" style="--k:{k}"><b class="m">{n.split(" ·")[0]}. </b>{x}</p>' if x else '<p class="rn" style="--k:%d"></p>'%k for k,(n,_,_,_,_,x) in enumerate(R))+insight+'</section>'
def invite(a):
    if not a['share']: return ''
    return f'''<section class="inv"><div class="w two"><div class="cardpic"><button data-share aria-label="Preview your card">{im('card','')}</button></div><div><h2>Your card and post are ready</h2><p class="big">{f(a['peak'])} {pl(a['peak'],'chat')} at peak · {a['daily'][0]} {a['daily'][1]} per day{'' if a['claims'] is None else ' · '+f(a['claims'])+' AI completion '+pl(a['claims'],'report')+' on business work'}</p><p>Preview the card and edit your post first. Your full report stays private.</p><button class="li w2" data-share aria-haspopup="dialog">{LI}<span>Share on LinkedIn</span></button></div></div></section>'''
BACK=f'''<section class="back"><div class="w two side"><div><h2>Come back in 14 days to see your progress</h2><p class="big">Pick one prompt to try. Then run another <a href="https://8hats.ai/checkup">Checkup</a> on the same setup and compare the two reports.</p></div>{im('r-back','The car leaves the garage for a lap that leads back to the same garage; the crew waves','shot')}</div></section>'''
FOOT=lambda t:f'<footer><div class="w"><p>{t}</p><a href="https://8hats.ai/checkup/how-we-count">Methodology ↗</a></div></footer>'
def post_text(a):
    d=a['driver'];first=f"My AI driving style: {d['title']}. {LINES[d['key']].split('. ',1)[1]}" if d else 'I took the 8Hats AI Executive Checkup.'
    return ('Illustrative example\n\n' if a['ex'] else '')+f"{first}\n\n{f(a['peak'])} {pl(a['peak'],'AI chat')} at my busiest minute. {a['daily'][0]} {a['daily'][1]} a day, because parallel chats add up.{'' if a['claims'] is None else ' AI reported “done” on business work '+f(a['claims'])+' '+pl(a['claims'],'time')+', and one task can have several of those.'}\n\nWhat kind of AI driver are you?\nhttps://8hats.ai/checkup"
def dialogs(a):
    if not a['share']: return REST
    d=a['driver'];post=post_text(a)
    alt=f"8Hats AI Executive Checkup · {'Illustrative data · ' if a['ex'] else ''}{d['title']+'. ' if d else ''}{f(a['peak'])} {pl(a['peak'],'AI chat')} at my busiest minute, {a['daily'][0]} {a['daily'][1]} a day, in parallel{'' if a['claims'] is None else ', '+f(a['claims'])+' '+pl(a['claims'],'time')+' AI reported “done”'}."
    return f'''<dialog id="preview" aria-labelledby="sharetitle"><div class="dh"><h2 id="sharetitle">Share on LinkedIn</h2><button class="ghost" data-close>Close</button></div><p>{'The image and the post show your activity numbers.' if a['claims'] is None else 'Both the image and the post include your business count.'} Only share what you’re comfortable making public.</p><div class="sg"><div>{im('card',alt)}<div class="tr"><button class="btn" id="imagecopy">Copy image</button><a class="ghost" download="8Hats-Share.png" id="download" href="#">Download PNG</a></div><p id="imagehint" role="status">Paste the image into a new LinkedIn post first.</p></div><div><label for="post">Your LinkedIn post</label><textarea id="post" spellcheck="false">{html.escape(post)}</textarea><div class="tr"><button class="btn" id="postcopy">Copy post</button><a class="ghost" rel="noopener noreferrer" target="_blank" href="https://www.linkedin.com/feed/">Open LinkedIn ↗</a></div><p role="status" id="posthint">Then copy the text and paste it above the image. You choose when to publish.</p></div></div></dialog>
'''+REST
REST=f'''<dialog id="response" aria-labelledby="rt"><div class="dh"><h2 id="rt">Feedback to 8Hats Lab</h2><button class="ghost" data-close>Close</button></div><p>Copy your note and paste it into Feedback in your 8Hats Lab account. Nothing is sent until you press Send there.</p><label for="draft">Your note</label><textarea id="draft" maxlength="1800"></textarea><div class="tr"><button class="btn" id="copydraft">Copy note</button><a class="ghost" href="{FB}" target="_blank" rel="noopener noreferrer">Open Feedback ↗</a></div><p id="draftstatus" role="status"></p></dialog>
<dialog id="fallback"><h2>Copy this prompt</h2><textarea readonly></textarea><button class="ghost" data-close>Close</button></dialog>'''
# Priority order is also the deterministic tie-break for the most frequent cause.
REWORK_CAUSES = (
    ('missing_verification', 'missing verification', 5),
    ('wrong_context', 'missing context', 6),
    ('misunderstood_goal', 'unclear goal', 2),
    ('hallucinated_fact', 'unverified facts', 4),
    ('wrong_tone_format', 'wrong tone or format', 6),
    ('tool_or_env_error', 'tool or setup error', 3),
)


def top_rework_cause(profile):
    if not profile or not profile['classified_sent_back']:
        return None
    key, label, tip = max(REWORK_CAUSES, key=lambda row: profile['causes'][row[0]]['count'])
    count = profile['causes'][key]['count']
    return (label, count, tip) if count > 0 else None


def deck_insight(streams, profile, cause):
    if not streams and cause is None:
        return ''
    parts = []
    if streams:
        parts.append(f'Detected {f(streams)} {pl(streams, "work stream")}')
    if cause:
        label, count, _ = cause
        summary = f'top rework cause: {label} ({f(count)} {pl(count, "time")})'
        parts.append(summary if streams else summary.capitalize())
        loops = sum(profile['loop_depth'][key]['tasks'] for key in ('d2', 'd3plus'))
        if streams or loops:
            parts.append(f'{f(loops)} {pl(loops, "task")} hit 2+ rework loops')
    elif profile and profile['total_sent_back'] == 0:
        parts.append('0 rework loops recorded in this window')
    elif profile and profile['total_sent_back'] > 0:
        sent = profile['total_sent_back']
        parts.append(f'{f(sent)} sent-back {pl(sent, "turn")} recorded')
    else:
        parts[0] += ' in this window'
    return '<p class="deck-insight" data-deck-insight>' + ' · '.join(parts) + '.</p>'


def retention(a, active, tasks):
    if active:
        count = f' · {f(tasks)} {pl(tasks, "task")} tracked' if tasks else ''
        return f'<section class="back bt-retention" data-bt-retention="active"><div class="w"><p>Free /bt skill active{count} — run another <a href="https://8hats.ai/checkup">Checkup</a> in 14 days to compare before → after.</p></div></section>'
    harness = a.get('primary_harness')
    label, command = {
        'Claude Code': ('Claude Code', 'claude plugin marketplace add 8hats/marketplace && claude plugin install business-task-telemetry@8hats'),
        'Codex': ('Codex', 'codex plugin marketplace add 8hats/marketplace && codex plugin add business-task-telemetry@8hats'),
    }.get(harness, ('Other harnesses', 'npx skills add 8hats/marketplace --skill bt'))
    return f'''<section class="back bt-retention" data-bt-retention="install"><div class="w"><h2>Set up /bt locally</h2><p>If the 8hats marketplace is already configured, run only the install command.</p><div class="bt-cmd-row"><span class="bt-harness">{label}</span><code id="bt-install-cmd">{html.escape(command)}</code><button type="button" class="ghost" data-copy-cmd="bt-install-cmd">Copy command</button><span class="bt-copy-status" role="status" aria-live="polite"></span><a href="https://github.com/8hats/marketplace/tree/main/plugins/business-task-telemetry" target="_blank" rel="noopener noreferrer">View /bt skill on GitHub (MIT) →</a></div></div></section>'''


def local_card(a):
    """Use the same units as activity_deck. Never include paths, journal text or account links."""
    from driver import per_day
    d = a.get('driver')
    v = a.get('agent_activity_v2') or {}
    activity = v.get('activity')
    if not d or not activity or not activity['occupied_minutes'] or a['ex'] or a.get('untested'):
        return None
    value, unit = per_day(activity['agent_minutes'])
    numbers = [[f(activity['peak_agents']), pl(activity['peak_agents'], 'AI agent'), 'at peak'],
               [value, 'agent-minutes' if unit.endswith('minutes') else 'agent-hours', 'per day']]
    partial = a['partial'] or v['activity_coverage'] == 'partial'
    jobs = v.get('jobs')
    tasks = a.get('all_tasks_v1', ALL_TASKS_ABSENT)
    if tasks is not ALL_TASKS_ABSENT:
        if tasks is not None:
            n = tasks['claimed_tasks']
            partial = partial or tasks['coverage'] == 'partial'
            if n or tasks['coverage'] == 'complete':
                numbers.append([f(n), pl(n, 'task'), 'AI marked done'])
    elif jobs:
        n = jobs['unique_business_jobs_claimed']
        if n or v['jobs_coverage'] == 'complete':
            numbers.append([f(n), pl(n, 'business job'), 'AI marked done'])
            partial = partial or v['jobs_coverage'] == 'partial'
    elif a.get('task_summary'):
        numbers.append([f(a['task_summary'][0]), pl(a['task_summary'][0], 'business task'), 'estimated'])
    return dict(title=d['title'], picture='r-'+d['key'], sample=False, partial=partial, numbers=numbers)


CARD_BUTTON = '<button type="button" class="btn share-open" data-card-open aria-haspopup="dialog" hidden>Share</button>'


def share_preview(card):
    alt = html.escape(card['title'] + '. ' + '. '.join(' '.join(row) for row in card['numbers']))
    alt += '. Based on available history from supported tools.' if card['partial'] else '. Supported tools only.'
    return f"""<dialog id="share-card" aria-labelledby="card-title"><div class="dh"><h2 id="card-title">Share your card</h2><button class="ghost" data-close>Close</button></div>
<p>Only this image will be shared.</p>
<img id="card-art" alt="{alt}">
<div class="tr"><button id="card-send" class="btn" hidden>Share image</button>
<a class="btn" id="card-save" download="8Hats-Checkup.png" hidden>Download PNG</a>
<button class="ghost" id="card-copy" hidden>Copy image</button></div>
<p role="status" id="card-status">Preparing your image…</p></dialog>"""


def task_evidence(a, active, tasks):
    data = a.get('all_tasks_v1')
    j = (a.get('agent_activity_v2') or {}).get('jobs')
    if not data or not j or not data['claimed_tasks']:
        return ''
    count = data['claimed_tasks']
    total, lost = data['claim_messages'], data['unresolved_claims']
    linked = total - lost
    sample = ''
    if j.get('labelled_items') is not None and j.get('eligible_items'):
        sample = f"We classified {f(j['labelled_items'])} of {f(j['eligible_items'])} items. "
    label = 'Partial coverage' if data['coverage'] == 'partial' else 'How we counted'
    advice = retention(a, active, tasks)
    if not active:
        advice = ('<h2>Which results did you use?</h2><p>Link a chat to a task with the free /bt skill. Mark the result as used, edited or discarded. Task names stay on this computer.</p>'
                  '<details><summary class="btn">Get the free /bt skill</summary>' + advice +
                  '<p>Run /bt to select a task. At review use /bt shipped, /bt edited_by_hand or /bt dropped.</p></details>'
                  '<details class="example"><summary>Preview a future report</summary><p>Example only · 10 tagged tasks</p><ul><li>Used as delivered <b>6</b></li><li>Edited by hand <b>2</b></li><li>Discarded <b>1</b></li><li>Not recorded <b>1</b></li></ul></details>')
    return (f'<section class="w evidence"><div><p class="eyeline">Output · {label}</p>'
            f'<h2>How we counted {f(count)} {pl(count, "task")}</h2>'
            f'<p>AI reported completion {f(total)} {pl(total,"time")}. We linked {f(linked)} of those messages to distinct tasks. Repeated updates count once.</p>'
            f'<div class="bar" aria-hidden="true"><i style="flex:{linked}"></i><i style="flex:{lost}"></i></div>'
            f'<div class="legend"><span>{f(linked)} linked</span><span>{f(lost)} unlinked</span></div>'
            f'<p class="note">{sample}A completion message alone cannot confirm delivery.</p></div>'
            f'<div class="advice"><p class="eyeline">For your next Checkup</p>{advice}</div></section>')


# Quality changes: rework rate before and after a version, model or effort change. Timing only, never a cause.
QC_CLIENT = {'claude': 'Claude Code', 'codex': 'Codex'}
QC_KIND = {'version': 'Version', 'model': 'Model', 'effort': 'Reasoning effort'}
QC_MONTHS = 'Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec'.split()
QC_RATE = 'Rework rate: tasks you sent back or took over, per task, adjusted for task type.'


def quality_changes(a):
    """Newest first, three at most. Each row carries its two date windows and the difference in points."""
    from datetime import date, timedelta
    day = lambda d, year=False: f'{d.day}&nbsp;{QC_MONTHS[d.month-1]}' + (f'&nbsp;{d.year}' if year else '')
    span = lambda x, y: day(x, True) if x == y else f'{day(x, x.year != y.year)} – {day(y, True)}'
    out = []
    for r in (a.get('quality_changes_v1') or [])[:3]:
        old, new, one = date.fromisoformat(r['last_old']), date.fromisoformat(r['first_new']), timedelta(days=1)
        end, start, n = min(old, new - one), new + one, max(r['days'], 1) - 1
        diff = round(r['after_pct'] - r['before_pct'], 1)
        what = 'Several settings changed' if r['kind'] == 'joint' else f"{QC_KIND[r['kind']]} {html.escape(str(r['old']))} → {html.escape(str(r['new']))}"
        out.append(dict(r, title=f"{QC_CLIENT[r['client']]} · {what}", last=day(old, True), first=day(new, True),
                        before=span(end - n * one, end), after=span(start, start + n * one), diff=diff,
                        points='No difference' if not diff else f"{'+' if diff > 0 else '−'}{abs(diff):.1f} <small>{pl(abs(diff), 'point')}</small>",
                        way='same' if not diff else 'more' if diff > 0 else 'less'))
    return out


def quality_short(r):
    """Wording of one change for the short card: compact windows, whole percentages where exact, points as pp."""
    from datetime import date, timedelta
    old, new, one = date.fromisoformat(r['last_old']), date.fromisoformat(r['first_new']), timedelta(days=1)
    end, start, n = min(old, new - one), new + one, (max(r['days'], 1) - 1) * one
    day = lambda d: f'{d.day}&nbsp;{QC_MONTHS[d.month-1]}'
    def span(x, y):
        if x.year != y.year: return f'{day(x)}&nbsp;{x.year} – {day(y)}&nbsp;{y.year}'
        return f'{day(x)} – {day(y)}' if x.month != y.month else f'{x.day}–{day(y)}'
    client, was, now = QC_CLIENT[r['client']], html.escape(str(r['old'])), html.escape(str(r['new']))
    name = {'joint': f'{client} · several settings', 'version': f'{client} {was}&nbsp;→&nbsp;{now}',
            'model': f'{client} · {was} → {now}'}.get(r['kind'], f'{client} · {was}&nbsp;→&nbsp;{now}')
    side = lambda label, when, pct, count, tone: (
        f'<div class="qc-w"><p><b>{label}</b> · {when} · {f(count)} {pl(count, "task")}</p>'
        f'<div class="rail {tone}" role="img" aria-label="{label}: {pct:g}% of comparable tasks returned or taken over"><i style="width:{min(max(pct, 0), 100):.2f}%"></i></div></div>')
    diff = r['diff']
    return dict(name=name, seen=f'{new.day:02d}&nbsp;{QC_MONTHS[new.month-1]}&nbsp;{new.year}',
                kind='Several settings' if r['kind'] == 'joint' else QC_KIND[r['kind']],
                rates=f"{r['before_pct']:g}% → {r['after_pct']:g}%",
                pp='0 pp' if not diff else f"{'+' if diff > 0 else '-'}{abs(diff):g} pp",
                sides=side('Before', span(end - n, end), r['before_pct'], r['before_n'], 'was')
                      + side('After', span(start, start + n), r['after_pct'], r['after_n'], {'more': 'hum', 'less': '', 'same': 'was'}[r['way']]),
                effort='' if r['effort_known'] else '<span class="qc-q">Reasoning effort: unknown</span>')


def quality_latest(a, href):
    """Short report: the latest change in one compact card."""
    rows = quality_changes(a)
    if not rows:
        return ''
    r = rows[0]
    s = quality_short(r)
    more = f'See all {len(rows)} changes' if len(rows) > 1 else 'See dates and method'
    # Only a paired local HTML file has a guaranteed changes anchor.
    if href != 'detailed.html#changes':
        more = html.escape(a['label'])
    return (f'<section class="qc-s" data-quality-change><div class="w"><div class="paper"><div><p class="kick">Latest change in your AI setup</p>'
            f'<h3>{s["name"]}</h3><p class="mu">First observed {s["seen"]}</p><p class="qc-p"><span>{s["kind"]}</span>{s["effort"]}</p></div>'
            f'<div class="qc-n"><p class="qc-r"><strong>{s["rates"]}</strong><b class="qc-pp {r["way"]}">{s["pp"]}</b></p>{s["sides"]}</div>'
            f'<p class="nt">Share of comparable tasks you returned or took over. Timing alone does not prove cause. <a href="{href}">{more} →</a></p></div></div></section>')


def quality_section(a):
    """Detailed report: every change with its dates, comparable task counts and the caveat."""
    rows = quality_changes(a)
    if not rows:
        return ''
    cell = lambda t, when, pct, n: (f'<div><p><b>{t}</b> · {when}</p><strong>{pct:.1f}%</strong>'
                                    f'<div class="rail hum" role="img" aria-label="{t}: {pct:.1f}% of tasks sent back or taken over"><i style="width:{min(max(pct, 0), 100):.2f}%"></i></div>'
                                    f'<p>{f(n)} comparable {pl(n, "task")}</p></div>')
    body = ''
    for r in rows:
        effort = '' if r['effort_known'] or r['kind'] == 'effort' else ' Reasoning effort was not recorded, so it may have changed too.'
        body += paper(r['title'],
                      f'<p class="mu">Old setting last seen {r["last"]} · new setting first seen {r["first"]} · {r["days"]} {pl(r["days"], "day")} on each side</p>'
                      f'<div class="qc-m">{cell("Before", r["before"], r["before_pct"], r["before_n"])}{cell("After", r["after"], r["after_pct"], r["after_n"])}'
                      f'<div class="qc-d {r["way"]}"><p><b>Difference</b></p><strong>{r["points"]}</strong><p>{"same rework rate" if not r["diff"] else r["way"] + " rework after the change"}</p></div></div>'
                      + (mini(effort.strip()) if effort else ''), 'full')
    return (f'<section class="qc" id="changes"><div class="w hd"><h2 class="xl">What changed in your AI setup</h2><p class="sub">Rework before and after</p></div>'
            f'<div class="w"><p class="big">{QC_RATE} A lower rate means you stepped in less often.</p>{body}'
            f'<p class="mini">Dates are local. The day a new setting first appeared is left out, and both sides use the same mix of task types. '
            f'The dates line up, which alone does not show that the change caused the difference: other things may have changed in the same days, '
            f'and periods of neighbouring changes can overlap. No significance test was run. To confirm, repeat a few tasks under the same conditions.</p></div></section>')


def short(a,slot='',local=False,*,findings_html=''):
    link=html.escape(a['href']);to=lambda part:link+part if link=='detailed.html' or link[0]=='/' and '#' not in link else link
    profile = a.get('au_rework_profile')
    cause = top_rework_cause(profile)
    streams = len((a.get('au_work_slices') or {}).get('slices', []))
    outcomes = a.get('au_task_outcomes')
    active = bool(outcomes and outcomes['assigned_sessions'] > 0)
    tasks = len(outcomes['tasks']) if active else 0
    tip_index = cause[2] if cause else 5
    d=a['driver'];tip=TIPS[tip_index]
    if active:
        task_text = f'{f(tasks)} tracked {pl(tasks, "task")}' if tasks else 'tracked tasks'
        mask, title, description = '•• / •• / ••', 'Task outcomes', f'Shipped · edited by hand · dropped across your {task_text} — see which tasks stall.'
    else:
        stream_text = f'{f(streams)} {pl(streams, "work stream")}' if streams else 'work streams'
        mask, title, description = '••', 'Work streams', f'Which of your {stream_text} burned the most rework?'
    caveat = '<p class="nt">Based on the available history.</p>' if a.get('partial') else ''
    image = local_card(a) if local else None
    panel = share_preview(image) if image else ''
    header = H(a['ex'],'Short',a['share'],local)
    if image:
        header = header.replace('<div class="hb">', '<div class="hb">'+CARD_BUTTON)
    more = 'Open the detailed report' if local else 'See your driving style in the detailed report'
    drv=f'''<section class="drv" id="driver"><div class="w two side"><div><p class="kick">What kind of AI driver are you?</p><h2 class="xl">{d['title']}</h2><p class="big">{d['teaser']}</p>{caveat}<a href="{to('#driver')}">{more} →</a></div>{im('r-'+d['key'],ALT['r-'+d['key']],'shot')}</div></section>''' if d else ''
    if image:
        drv = drv.replace('</a></div>', '</a><div class="tr">'+CARD_BUTTON+'</div></div>')
    evidence = task_evidence(a, active, tasks)
    task_evidence_present = bool(evidence)
    if local:
        evidence = findings_html + evidence
        if drv:
            drv = '<details class="w driver-link"><summary>Discover your AI driver style</summary>' + drv + '</details>'
    return header+'<main id="summary">'+lead(a,0)+deck(a,deck_insight(streams,profile,cause))+evidence+(quality_latest(a,to('#changes')) if local else '')+(drv if local else '')+f'''<section class="tease"><div class="w"><div class="two"><div><p class="kick">Detailed report</p><h2>See what happened after you asked</h2><a class="btn" href="{link}">{a['label']} →</a></div>{im('r-cover','A race car under a white cloth; the crew is about to pull it off while the driver peeks under the edge','melt')}</div>
<div class="locks"><div><span class="lk">{LOCK}<span aria-hidden="true">••{'' if a['claims'] is None else ' / '+f(a['claims'])}</span></span><h3>Unverified “done”</h3><p>How many “done” messages came without supporting evidence?</p></div><div><span class="lk">{LOCK}<span aria-hidden="true">•• %</span></span><h3>Rework &amp; 6 causes</h3><p>Why did AI get sent back, and how deep were the fix loops?</p></div><div><span class="lk">{LOCK}<span aria-hidden="true">{mask}</span></span><h3>{title}</h3><p>{description}</p></div></div></div></section>
{slot}<section class="one"><div class="w"><div class="onep">{im(f'p-{tip_index}','','prop')}<div><p class="kick">One prompt to try now</p><h2>{tip[1]}</h2><p class="q" id="tip{tip_index}">{tip[2]}</p><div class="tr"><button class="btn" data-prompt="tip{tip_index}">Copy prompt</button><span class="prompt-copy-status" role="status" aria-live="polite"></span><a href="{to('#prompts')}">Explore the prompts in your free detailed report →</a></div><p class="nt">Try one change and check the result.</p></div></div></div></section>'''+('' if task_evidence_present else retention(a,active,tasks))+('' if local else drv)+panel+invite(a)+FOOT(('Share only the card and post you previewed. ' if a['share'] else '')+'Your detailed report stays private.')+'</main>'+dialogs(a)
PAGES=9 # printed pages of the complete detailed report; shoot.js checks the same number. The output section continues the page of the work section
PH=lambda a,n,t=None:f'<div class="ph">8Hats AI Executive Checkup<span>{t or ("Sample · Illustrative data" if a["ex"] else "Detailed report")} · {n+1} / {PAGES}</span></div>'
def sec(a,id,n,title,sub,pic,alt,h,p,body):
    return f'''<section class="det" id="{id}">{PH(a,n)}{f'<div class="w two side"><div><h2 class="xl">{title}</h2><p class="sub">{sub}</p></div>'+im(pic,alt,'shot')+'</div>' if pic else f'<div class="w hd"><h2 class="xl">{title}</h2><p class="sub">{sub}</p></div>'}<div class="w"><div class="bill"><h3>{h}</h3><p>{p}</p></div>{body}<a class="up" href="#summary">Back to overview ↑</a></div></section>'''
def strip(labels,vals,den,unit,cls=('c1','c2','c3','c4')):
    assert sum(vals)==den
    return '<div class="strip" aria-hidden="true">'+''.join(f'<i class="{c}" style="flex:{v}"></i>' for v,c in zip(vals,cls) if v)+'</div><ul class="key">'+''.join(f'<li><i class="{c}"></i><span>{l}</span><b>{unit(v)} · {sh(v,den)}</b></li>' for l,v,c in zip(labels,vals,cls))+'</ul>'
def colu(labels,vals,d):
    assert sum(vals)==d
    return '<div class="cols">'+''.join(f'<div><strong>{f(v)}</strong><span class="cb" aria-hidden="true"><i style="height:{100*v/(max(vals) or 1):.2f}%"></i></span><span>{l}</span><span class="s">{pc(v,d)}</span></div>' for l,v in zip(labels,vals))+'</div>'
fx=lambda r:'<div class="facts">'+''.join(f'<div><strong>{v}</strong><span>{l}</span></div>' for v,l in r)+'</div>'
ln=lambda n,c,d,l,k='':f'<div class="ml"><span>{n}</span><b>{l}</b></div><div class="rail {k}" aria-hidden="true"><i style="width:{100*c/(d or 1):.2f}%"></i></div>'
paper=lambda t,b,c='':f'<article class="paper {c}"><h3>{t}</h3>{b}</article>'
mini=lambda t:f'<p class="mini">{t}</p>'
tip=lambda t,b:f'<div class="tip"><strong>{t}</strong><p>{b}</p></div>'
# The reference part of the detailed report. Every block stands alone: without its numbers it says Not measured, or the line is left out.
NONE='<p>No task groups were found.</p>'
key=lambda *rows:'<p class="lg2">'+''.join(f'<span><i class="{c}"></i>{t}</span>' for c,t in rows)+'</p>'
BANDS=['Under 1 min','1 to under 3 min','3 to under 10 min','10 to under 30 min','30 min or more']
def kinds(a):
    """Business, engineering and mixed task groups on one scale. Amber is the part where the reader asked for a change or took over."""
    if a['tasks'] is None: return missing(a,'task_groups')
    if not a['tasks']: return NONE
    S=a['sb'];al,bu,en=a['tasks'],a['biz'],a['eng'];rows=[('Business',bu),('Engineering',en),('Mixed',al-bu-en)];top=max(n for _,n in rows) or 1
    ch=[S['business']['n'],S['engineering']['n'],S['all']['n']-S['business']['n']-S['engineering']['n']] if S else [None]*3
    o=key(('c5','You asked for a change or took over'),('c1','No change recorded')) if S else ''
    for (t,n),c in zip(rows,ch):
        o+=f'<div class="ml"><span>{t}</span><b>{f(n)} {pl(n,"group")} · {sh(n,al)}</b></div>'
        if not n: continue
        parts=[('c5',c),('c1',n-c)] if c is not None else [('c1',n)]
        o+='<div class="rail duo" aria-hidden="true">'+''.join(f'<i class="{k}" style="width:{100*v/top:.2f}%"></i>' for k,v in parts if v)+'</div>'
        if c is not None: o+=f'<p class="rate"><b>{f(c)} of {f(n)} · {sh(c,n)}</b> changed or taken over</p>'
    if S: o+=f'<div class="ml tot"><span>Changed or taken over, all groups</span><b>{f(S["all"]["n"])} of {f(al)} · {pc(S["all"]["n"],al)}</b></div>'
    else: o+=missing(a,'sent_back').replace('Not measured.','Changes and takeovers were not measured.')
    nc=a['fallback']
    return o+mini((f"Business includes {f(nc)} {pl(nc,'group')} with no clear category." if nc else 'Business includes work with no clear category.')+' Mixed work is counted on its own.')
def lasted(a):
    """The two sets of times in the same five bands. Each set is a share of its own count."""
    g=a['pause'].get(30);A=g and g['bands'];B=a['buckets'] if a['runs'] else None
    late='' if B else '<p>No AI runs were recorded.</p>' if a['runs']==0 else '<p class="gone"><b>Whole runs were not measured by length.</b></p>'
    if not A and not B: return missing(a,'g30','runs')
    o=key(*([('c1','Active minutes after your message')] if A else []),*([('c3','Whole run, start to finish')] if B else []))+'<div class="dur">'
    for i,t in enumerate(BANDS):
        o+=f'<div><b>{t}</b>'+''.join(f'<p><span class="rail" aria-hidden="true"><i class="{c}" style="width:{100*v[i]/d:.2f}%"></i></span><span>{w}{sh(v[i],d)}</span></p>' for c,v,d,w in (('c1',A,g and g['starts'],'<span class="vh2">Active: </span>'),('c3',B,a['runs'],'<span class="vh2">Whole run: </span>')) if v)+'</div>'
    o+='</div>'+late+('' if A else missing(a,'g30').replace('Not measured.','Active minutes were not measured.'))
    n=' and '.join(([f"{f(g['starts'])} {pl(g['starts'],'input group')}"] if A else [])+([f"{f(a['runs'])} whole {pl(a['runs'],'run')}"] if B else []))
    return o+mini(n+(', counted separately. Each set adds up to 100%.' if A and B else '.')+(' Active minutes skip waits.' if A else '')+(' Whole runs include them.' if A and B else ' Whole runs include waits.' if B else '')+' Longer does not mean better.')
def work(a):
    n,S=a['tasks'],a['sb']
    h='The kind of work was not measured' if n is None else 'No task groups were found' if not n else f"{f(a['biz'])} of {f(n)} task groups were business work"
    p='The parts below show what this Checkup could read.' if not n else (f"You asked for a change or took over in {f(S['all']['n'])} of {f(n)} groups. " if S else '')+'A change may be a new idea. It doesn’t tell us whether the work was good.'
    return sec(a,'work',6,'What your AI worked on','' if not n else f"{f(n)} {pl(n,'group')} of related requests",None,None,h,p,'<div class="pair">'+paper('What kind of work was it?',kinds(a))+paper('How long did work last?',lasted(a))+'</div>')
def starts(a):
    q=a['q']
    if not q: return missing(a,'business_quality')
    d=q['outcome_d']
    if not d: return '<p>No business task starts were found.</p>'
    return f'<p class="mu">{f(d)} business task {pl(d,"start")}</p>'+strip(['No flag','Changed or taken over','“Done” with no evidence','Both','Not checked, outcome unknown'],[q['clean_n'],q['returned_only_n'],q['no_proof_only_n'],q['both_returned_and_no_proof_n'],d-q['checked_n']],d,f,('c1','c5','c3','c7','c6'))+mini(f"{f(q['checked_n'])} could be checked, because the history had a “done” message, a change or a takeover. Starts are counted separately from task groups. A flag is a reason to look, not proof of a mistake.")
def steps(a):
    fl=a['flags']
    if not fl: return missing(a,'business_flags','sent_back','task_groups')
    d,n=a['biz'],a['sb']['business']['n']
    if not d: return '<p>No business task groups were found.</p>'
    return f'<p class="mu">{f(d)} business task {pl(d,"group")}</p>'+strip(['You asked for a change','You took over','Both','Neither recorded'],fl[:3]+[d-n],d,f,('c5','c8','c9','c6'))+mini('“Neither recorded” does not mean you approved. You may have used the result without replying.')
def pauses(a):
    """One table of counts for three pause limits. The switch only changes this table."""
    KS=[k for k in (10,30,60) if k in a['pause']]
    if not KS: return missing(a,'g30','g10','g60')
    on=30 if 30 in KS else KS[0];tc=all(a['pause'][k]['calls'] is not None for k in KS);al=a['tool_attempts'];pd='';rows=''
    for k in KS:
        x=a['pause'][k]
        linked=(pc(x['calls'],al),f"of tool attempts linked to your input<br>{f(x['calls'])} of {f(al)}") if tc and al else (f(x['calls']),'tool attempts linked to your input') if tc else None
        pd+=f'<div data-pd="{k}" {"hidden" if k!=on else ""}>'+fx([(f(x['starts']),'input groups'),(f"{x['median']:g} min",'median active time per group'),(f"{x['mean']:.1f} min",'mean active time per group')]+([(f"{x['mcalls']:g}",'median tool attempts per group'),(pc(x['nocalls'],x['starts']),f"of groups had no tool attempt<br>{f(x['nocalls'])} of {f(x['starts'])}"),linked] if tc else []))+ln('Groups followed by 10+ active minutes',x['long'],x['starts'],f"{f(x['long'])} of {f(x['starts'])} · {pc(x['long'],x['starts'])}")+ln('Share of active minutes in those groups',x['longmin'],x['active'],f"{f(x['longmin'])} of {f(x['active'])} min · {pc(x['longmin'],x['active'])}")+'</div>'
        tools=f"<td>{x['mcalls']:g}</td><td>{pc(x['nocalls'],x['starts'])}</td><td>{f(x['calls'])}{' · '+pc(x['calls'],al) if al else ''}</td>" if tc else ''
        rows+=f"<tr><th scope='row'>{k} min</th><td>{f(x['starts'])}</td><td>{x['median']:g} min</td><td>{x['mean']:.1f} min</td>{tools}<td>{pc(x['long'],x['starts'])}</td><td>{pc(x['longmin'],x['active'])}</td></tr>"
    th='<th>Median tool attempts</th><th>No tool attempt</th><th>Linked tool attempts</th>' if tc else ''
    sw='<div class="sw" role="group" aria-label="Pause limit">'+''.join(f'<button data-pause="{k}" aria-pressed="{str(k==on).lower()}">{k} min</button>' for k in KS)+'</div>' if len(KS)>1 else ''
    note='A group is your messages plus the AI activity that follows in the same chat. '+('<span class="scr">Choose the pause that ends a group.</span>' if sw else f'A pause of {on} minutes ends a group.')
    return f'<p class="mu">{note}</p>{sw}<div class="po"><table><thead><tr><th>Pause</th><th>Input groups</th><th>Median active</th><th>Mean active</th>{th}<th>10+ min groups</th><th>Their share of minutes</th></tr></thead><tbody>{rows}</tbody></table></div><div id="pauseData" aria-live="polite">{pd}</div>'+mini(('The pause changes only this table. ' if sw else '')+'The readings above always use 30 minutes.')
def others(a):
    """Each count stands alone. What was not measured is named once, in one calm line."""
    tm,pk,fl,en=a['tool_minutes'],a['peak_minutes'],a['flags'],a['engineering_done'];R=[];no=[]
    if tm: R.append((pc(tm['two_plus'],tm['total']) if tm['total'] else '0','Tools called in 2+ chats in the same minute',f"{f(tm['two_plus'])} of {f(tm['total'])} minutes with tool attempts" if tm['total'] else 'no minutes with tool attempts'))
    else: no.append('tools called in 2+ chats in the same minute')
    if pk: R.append((f'{f(pk)} min','Busiest minute level lasted',f"in total, with {f(a['peak'])} {pl(a['peak'],'chat')} active"))
    else: no.append('how long the busiest minute level lasted')
    if fl: n=a['sb']['business']['n'];R.append((f'{f(fl[3])} of {f(n)}' if n else '0','Changes or takeovers after a “done” message','business groups with a change or takeover' if n else 'no changes or takeovers on business work'))
    else: no.append('changes or takeovers after a “done” message')
    if en: R.append((f"{f(en['no_proof'])} of {f(en['messages'])}" if en['messages'] else '0','Engineering “done” messages with no evidence','the work may still be correct' if en['messages'] else 'no “done” messages on engineering work'))
    else: no.append('engineering “done” messages with no evidence')
    return (f'<div class="facts four">'+''.join(f'<div><strong>{v}</strong><span><b>{t}</b></span><span class="why">{u}</span></div>' for v,t,u in R)+'</div>' if R else '')+(f'<p class="gone"><b>Not measured:</b> {" · ".join(no)}.</p>' if no else '')+(mini('A later change does not say why it was made or whether the work was poor.') if fl else '')
def counts(a):
    return f'''<section class="det" id="counts">{PH(a,7)}<div class="w hd"><h2 class="xl">All counts and method</h2><p class="sub"><a href="https://8hats.ai/checkup/how-we-count" target="_blank" rel="noopener noreferrer">Methodology ↗</a></p></div><div class="w">{paper('Active time after your input',pauses(a),'full')}{paper('Other counts',others(a),'full')}<a class="up" href="#summary">Back to overview ↑</a></div></section>'''
WORDS=[('AI chat','One recorded AI session. It counts once per minute with an AI event or a tool attempt.'),
 ('AI harness and provider','A harness is the app that runs AI agents. A provider is the company that makes the model, whichever app ran it.'),
 ('AI agent-hour', 'One AI agent active for 60 minutes. The charts below the prompts count chats and messages separately.'),
 ('Per day','The total spread over every date in the period, including dates when AI was idle.'),
 ('Input group','Messages you sent together, plus the AI activity that followed in the same chat.'),
 ('Active time and whole run','Active minutes skip idle time. A whole run goes from start to finish and includes waits.'),
 ('“Done” message','AI reported that a task was complete. It can say so more than once for the same task.'),
 ('No evidence','The record does not show how the result was checked. The work may still be correct.'),
 ('Task group','Related requests that belong to one piece of work. AI sorts them, so a label can miss context.'),
 ('Business work','Everything except engineering, including work with no clear category. Mixed work is counted on its own.'),
 ('Change or takeover','You asked AI to change a result, or finished the work yourself. It can be a new idea, not a fault.'),
 ('Tool attempt','One try by AI to use a tool, such as opening a file or running a command. It may not succeed.')]
def covers(a):
    nm='<span class="na">Not measured</span>';R=[]
    if a['chats'] is not None: R.append(('AI chats recorded',f(a['chats'])))
    if a['partial'] or a['all_read']: R.append(('History','Part of it is missing' if a['partial'] else 'Read in full'))
    R.append(('Messages read for business results',f"<span>{f(a['read'])} of {f(a['eligible'])}</span> eligible <span>· {sh(a['read'],a['eligible'])}</span>" if a['read'] else nm))
    R.append(('Tasks AI could not interpret',nm if a['unread'] is None else f(a['unread'])))
    cov='<dl class="cov">'+''.join(f'<div><dt>{t}</dt><dd>{v}</dd></div>' for t,v in R)+'</dl>'+mini('Business results count only the messages read. Nothing is scaled up. AI labels can miss context, especially when you develop an idea over several drafts.')
    return f'''<section class="det" id="covers">{PH(a,8)}<div class="w hd"><h2 class="xl">What this report covers</h2></div><div class="w">{paper('What was read',cov,'full')}{paper('What the words mean','<dl class="defs">'+''.join(f'<div><dt>{t}</dt><dd>{d}</dd></div>' for t,d in WORDS)+'</dl>','full')}<a class="up" href="#summary">Back to overview ↑</a></div></section>'''
# The approved offer. A site with its own catalog passes other HTML for these two parts: render.detailed(a, dict(price=..., guarantee=...))
OFFER=dict(price='<strong>$149 <small>/ month</small></strong><a class="btn inv2" target="_blank" rel="noreferrer" href="https://app.8hats.ai/checkout/pit-crew">Subscribe to Pit Crew →</a>',guarantee='<a target="_blank" rel="noreferrer" href="https://8hats.ai/legal/refunds.html#money-back">Money-back guarantee</a> · Cancel anytime')
def detailed(a,offer=None):
    if offer is not None and set(offer)!=set(OFFER): raise ValueError('offer needs exactly price and guarantee')
    offer=offer or OFFER
    d=a['driver'];g=a['pause'].get(30);o=''
    o+=H(a['ex'],'Detailed',a['share'])+'<main id="summary">'+lead(a,1)+deck(a)
    o += activity_evidence(a.get('agent_activity_v2', {}))
    o += '<p class="w nt">The remaining charts use the earlier method. They count chats, messages and task groups and may cover other apps.</p>'
    if d: o+=f'''<section class="drv" id="driver"><div class="w two side"><div><p class="kick">What kind of AI driver are you?</p><h2 class="xl">{d['title']}</h2></div>{im('r-'+d['key'],ALT['r-'+d['key']],'shot')}</div><div class="w"><div class="two top"><p class="big">{d['setup']}</p><p class="big">{d['rhythm']}</p></div><div class="chal"><p><b>Your next challenge</b> · {d['challenge']}</p></div><div class="votes"><button class="ghost" data-vote="matches" aria-pressed="false">Sounds like me</button><button class="ghost" data-vote="misses" aria-pressed="false">Doesn’t sound like me</button><button class="lnk" data-feedback="accuracy">Feedback to 8Hats Lab</button></div><p class="nt votestatus" role="status">Preview only. Your choice stays on this page.</p></div></section>
'''
    W=a['total'] is not None;CP=a['claims'] is not None and a['proof'] is not None
    RT=f'''<dl><div><dt>Median elapsed run</dt><dd>{a['p50']:.1f} min</dd></div><div><dt>Longest tenth of {f(a['runs'])} runs</dt><dd>{a['p90']:.1f} min or more</dd></div></dl>{mini('Runs are timed separately. They include waits and may miss human input. A longer run can simply be slower.')}''' if a['runs'] else ''
    if a['best'] is not None: o+=f'''<section class="busy"><div class="w"><strong>{hm(a['best']).replace(' h',' <small>h</small>').replace(' min',' <small>min</small>')}</strong><p><b>of chat activity on your busiest day</b><br>Each chat counts once per active minute.</p></div></section>
'''
    AU=f'''<p>After you wrote, AI typically logged <strong>{g['median']:g} active minutes</strong> in the same chat (median). The average was {g['mean']:.1f} minutes.</p><div class="rail big1" aria-hidden="true"><i style="width:{100*g['long']/g['starts']:.2f}%"></i></div><p><strong>{pc(g['long'],g['starts'])} · {f(g['long'])} of {f(g['starts'])}</strong> requests were followed by at least 10 active minutes. Messages you sent together count as one request.</p>''' if g else missing(a,'g30')
    EV=f'''<p>You explicitly accepted work in <strong>{f(a['flags'][4])} of {f(a['biz'])} business task groups</strong>. Other results may have been useful without a written reply.</p>''' if a['flags'] else ''
    EV+=f'''<dl><div><dt>You requested changes or took over</dt><dd>{f(a['sb']['business']['n'])} of {f(a['biz'])}</dd></div></dl>{mini('You can accept a result and then develop the idea further. Changes alone tell us little about quality.')}''' if a['sb'] else ''
    EV+=f'''<div class="chk">{flags(a['claims'],a['proof'])}<p><b>Worth checking</b> · For {f(a['proof'])} of {f(a['claims'])} “done” messages, the record lacked supporting evidence. The work may still be correct. Check the original result before relying on it.</p></div>''' if CP and a['claims'] else ''
    o+=f'''<section class="ae"><div class="w two top"><article><p class="kick">Autonomy</p><h2>How long did AI work after you wrote?</h2>{AU}{RT}</article>
<article class="am"><p class="kick">Evidence</p><h2>Which results did you confirm?</h2>{EV or missing(a,'business_flags','sent_back','no_proof')}</article></div><p class="w pon"><a href="#prompts">Find 8 prompts to improve your setup on the next page →</a></p></section>'''
    o+=quality_section(a)
    cards=''.join(f'<article class="pr {"on" if j==5 else ""}">{im(f"p-{j}","","prop")}<p class="kick">{tg.split(" · ")[1]}</p><h3>{ti}</h3><p id="tip{j}">{m}</p><button class="btn" data-prompt="tip{j}" aria-label="Copy prompt · {ti}">Copy prompt</button></article>' for j,(tg,ti,m) in enumerate(TIPS))
    gap=f"In {f(a['proof'])} of {f(a['claims'])} “done” messages, we couldn’t see how AI checked the result. " if CP and a['claims'] else ''
    o+=f'''<section class="det prs" id="prompts">{PH(a,2)}<div class="w"><div class="hd"><h2 class="xl">8 prompts to improve your setup</h2><p class="sub">Ready to copy</p></div><p class="big sl">Start with <a href="#tip5">Make “done” easy to verify</a>. {gap}Paste the prompt into your next request.</p><div class="pg">{cards}</div><a class="up" href="#summary">Back to overview ↑</a></div></section>
<section class="det nx" id="plans">{PH(a,3,'Your next step')}<div class="w"><div class="hd"><h2 class="xl">Put the prompts to work</h2><p class="sub">Your next step</p></div><div class="try"><h3>Try this on your next client proposal</h3><p class="big">Give one AI chat the brief. Ask another to compare the draft with your source and flag any figures it cannot verify. You decide what to send.</p></div></div>
<div class="pit" id="subscribe"><div class="w two"><div><p class="kick">Pit Crew by 8Hats Lab</p><h2>Get a second AI to check the work</h2><p>When you ask for a proposal, one AI can draft it while another checks the figures against your source. Pit Crew helps you set up that review so you can reuse it on the next proposal.</p><p>Includes a reviewed setup for Claude Code and up to 150 independent AI reviews per month. Check which AI subscriptions you need before you buy.</p><div class="price">{offer['price']}</div><p class="gu">{offer['guarantee']}</p></div><div class="pp">{im('r-second','One crew member has tightened a wheel; a second one checks it with a magnifying glass')}</div></div></div><div class="w"><a class="up" href="#power">Explore the charts and how we counted →</a></div></section>'''+BACK
    ov,oc,fv=a['overlap'],a['clock'],a['five']
    if a['minutes']:
        e=sorted(((k,v) for k,v in a['minutes'].items() if v),key=lambda x:-x[1])
        prov=f'<p class="mu">Estimated share of {hm(a["total"])} of chat activity</p>'+strip([k for k,_ in e],[v for _,v in e],a['total'],lambda x:hm(x) if x>59 else f'{x} min',('c1','c3','c2','c4','c5','c6'))+mini('Each active chat counts once per minute. For two sources, we inferred the provider from all identified models in that source.')
    else: prov=missing(a,'provider_minutes') if 'provider_minutes' in a['why'] else '<p>AI agent time by provider is unavailable in this example.</p>'
    dl=tip(f"Delegation · {f(a['spawns'][0])} launch attempts in {f(a['spawns'][1])} chats",f"One chat accounted for {f(a['spawns'][2])} launch attempts. A launch alone cannot establish which job finished. Ask the coordinating AI agent to collect one result and one verification step from each worker.") if a['spawns'] and a['spawns'][0] else tip('Try separate workstreams','Give independent work to different chats and assign a single editor for the final result.')
    hh=lambda t:hm(t).replace(' 00 min','') if a['ex'] and t%60==0 else hm(t)
    top='' if a['peak'] is None else f" The busiest minute had {f(a['peak'])} chats."
    if not W: how=missing(a,'window')
    elif fv is None: how=f'<p class="mu">{f(oc)} distinct minutes with AI activity</p>'+strip(['One chat','Two or more chats'],[oc-ov,ov],oc,hm)+mini(f"In {pc(ov,oc)} of active minutes, at least two chats showed activity.{top}")
    else: how=f'<p class="mu">{f(oc)} distinct minutes with AI activity</p>'+strip(['One chat','Two to four chats','Five or more'],[oc-ov,ov-fv,fv],oc,hm)+mini(f"In {pc(ov,oc)} of active minutes, at least two chats showed activity.{top}")
    if a['partial'] and W: how+=mini('This covers only the history we could read.')
    o+=sec(a,'power',4,'Parallel activity and LLM providers','' if a['chats'] is None else f"{f(a['chats'])} recorded {pl(a['chats'],'chat')}",'r-lanes','Five identical cars do five different office jobs in parallel lanes',f"{hh(a['total'])} of chat activity in {hh(oc)} of active clock time" if W else 'Chat activity was not measured',f"Several chats can contribute to the same clock minute. On average, {a['total']/oc:.2f} chats recorded activity during each active minute. They may have been working on unrelated tasks." if W else 'The parts below show what this Checkup could read.',
      '<div class="pair">'+paper('How many chats were active?',how)+paper('LLM providers',prov)+'</div>'+dl)
    runs=missing(a,'runs') if a['runs'] is None else '<p>No AI runs were recorded.</p>' if not a['runs'] else fx([(f"{a['p50']:.1f} min",'median'),(f"{a['p90']:.1f} min",'90th percentile'),(f(a['runs']),'runs')])
    o+=sec(a,'autonomy',5,'What happened after your input','Messages and AI runs','r-away','The driver waves from a folding chair while the car drives itself down a long road',f"{pc(g['long'],g['starts'])} of your requests accounted for {pc(g['longmin'],g['active'])} of linked AI activity" if g else 'Activity after your messages was not measured',f"We count messages sent together as one request. After {f(g['long'])} of those requests, AI logged at least 10 active minutes in the same chat. These bursts accounted for {hm(g['longmin'])} out of {hm(g['active'])} linked to your input." if g else 'The parts below show what this Checkup could read.',
      '<div class="pair">'+paper('Active minutes after input',missing(a,'g30') if not g else f'<p class="mu">{f(g["starts"])} message groups · zeroes included</p>'+colu(['0 min','1–2','3–4','5–9','10+'],g['bins'],g['starts'])+mini('Only minutes with AI activity count. Consecutive messages before a reply form one input group. The main reading uses a 30-minute pause limit.'))+paper('Elapsed time per AI run',('' if a['runs'] is None else f'<p class="mu">{f(a["runs"])} runs · waits included</p>')+runs+(mini(f"The median run lasted {a['p50']:.1f} minutes. About one in ten lasted {a['p90']:.1f} minutes or longer. A run can include waits or miss human input. Longer does not imply better work.") if a['runs'] else ''))+'</div>'
      +tip('Why the two counts differ','Message groups start with your input. Runs are timed separately and may involve automated work. A pause can split a run, and work in a child chat may not be linked back to the original request.'))
    o+=work(a)
    if a['claims'] is None: said,gaps='AI completion reports were not measured','The parts below show what this Checkup could read.'
    elif not a['claims']: said,gaps='We found no “done” messages on business work','Without completion reports there was no evidence to check.'
    else: said,gaps=f"AI reported finishing business work {f(a['claims'])} times",f"In {f(a['proof'])} of those reports, the record lacked supporting evidence. The other {f(a['claims']-a['proof'])} had no gap flagged. That still leaves the accuracy and business impact of each result open." if CP else 'Supporting evidence was not measured. '+WHY[a['why'].get('no_proof') or 'not_read']+' The accuracy and business impact of each result are still open.'
    o+=sec(a,'output',7,'Business work and evidence','Labelled by AI','r-proof','A crew member stops a conveyor belt to inspect a parcel without a seal',said,gaps,
      '<div class="pair">'+paper('What happened after business tasks started?',starts(a))+paper('How did you step in on business work?',steps(a))+'</div>')
    o+=counts(a)+covers(a)
    o+=invite(a)+FOOT(('The share card includes the three headline numbers. Review the business count before sharing. ' if a['share'] and a['claims'] is not None else 'Your full report stays private. ')+'Each chat counts once per minute with an AI event or tool attempt. Idle minutes are excluded. Messages before a reply are grouped with a 30-minute pause limit.')+'</main>'+dialogs(a)
    return o
def card(a):
    """What card.js draws. Nothing else from the report reaches the card."""
    if not a['share']: return None
    d=a['driver']
    return dict(title=d['title'] if d else '',picture='r-'+d['key'] if d else 'r-lanes',sample=a['ex'],numbers=[[f(a['peak']),pl(a['peak'],'AI chat')+' at my','busiest minute'],[a['daily'][0],a['daily'][1],'a day, in parallel']]+([] if a['claims'] is None else [[f(a['claims']),pl(a['claims'],'time')+' AI','reported “done”']]))
