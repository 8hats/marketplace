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
PRINT=''
H=lambda ex,kind,share=True,local=False:f'''<header><div class="w"><div class="lg">{im('logo','8Hats Lab')}<span class="tag">{('Sample '+kind.lower()+' report · Illustrative data') if ex else kind+' report'}</span></div><div class="hb">{'' if local else PRINT}{'<button class="li" data-share aria-haspopup="dialog">'+LI+'<span>Share on LinkedIn</span></button>' if share else ''}</div></div></header>'''
# Fixed wording for a number that was not measured. The input sends only the code.
WHY=dict(no_activity='No active minutes were recorded.',partial_history='Part of the history is missing, so this number is not shown.',no_business_work='No business work was read for this report.',counts_disagree='The counts in this report do not agree.',not_read='This Checkup did not collect this number.')
# Partial history: the measured number stays, with its limit right under it (owner, 17.12.2026). The partial flag alone never hides Usage.
PARTIAL_USAGE='Covers only the history we could read — real usage may be higher.'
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
def activity_deck(v):
    from driver import per_day
    a, j = v.get('activity'), v.get('jobs')
    nm = '<span class="nm">Not measured</span>'
    chat = a and a['peak_user_chats']
    chat_text = 'Not measured' if chat is None else f(chat)
    if chat is not None and 'partial' in (v['chat_coverage'], v['activity_coverage']):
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
            limits[0] = '<p class="cav">Partial history. The peak may be higher.</p>'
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
    if j and not j['unique_business_jobs_claimed'] and v['jobs_coverage'] == 'partial':
        rows.append(('Output · AI reports', nm, '', 'Partial coverage. No job claims confirmed.', blank('sand'), ''))
    elif j:
        jobs = j['unique_business_jobs_claimed']
        art = (flags(jobs).replace('message', 'job').replace('done jobs on business tasks', 'claimed jobs')
               .replace('No “done” jobs', 'No jobs claimed')) if jobs <= 600 else im('r-proof', '', 'tile sand')
        rows.append(('Output · AI reports', f(jobs), '', pl(jobs, 'Business job') + ' AI reported completing', art,
                     'Each top-level job counts once, even if AI reported it several times. A claim alone does not verify delivery.'))
        if v['jobs_coverage'] == 'partial':
            limits[2] = '<p class="cav">Partial coverage. More jobs may have been claimed.</p>'
    else:
        rows.append(('Output · AI reports', nm, '', 'Business job count unavailable.', blank('sand'), ''))
    return deck_rows(rows, limits)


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
                f"{f(j['checked_business_jobs'])} business jobs checked, {f(j['accepted_business_jobs'])} accepted. "
                f"{labels} {coverage} We did not scale up the counts.")
    return (f'<section class="ae"><div class="w two top"><article><p class="kick">AI agent activity</p>'
            f'<h2>What started the work?</h2><p>{time}</p></article><article class="am"><p class="kick">Business jobs</p>'
            f'<h2>What did AI report?</h2><p>{jobs}</p></article></div></section>')


def deck(a):
    v = a.get('agent_activity_v2')
    scope = ''
    if v:
        names = {'claude-code': 'Claude Code', 'codex': 'Codex'}
        readers = ' and '.join(names[r] for r in v['readers'])
        scope = f'<p class="w nt">Power, Usage and Output cover {readers} and linked AI agent activity.</p>'
    return scope + activity_deck(v or {})


def deck_rows(R, lim):
    return '<section class="deck w">'+''.join(f'<article class="rd" style="--k:{k}">{t}<div class="rt"><h2>{n}</h2><div class="num">{wide(v,u)}</div><p class="desc">{d}</p>{lim[k]}</div></article>' for k,(n,v,u,d,t,_) in enumerate(R))+''.join(f'<p class="rn" style="--k:{k}"><b class="m">{n.split(" ·")[0]}. </b>{x}</p>' if x else '<p class="rn" style="--k:%d"></p>'%k for k,(n,_,_,_,_,x) in enumerate(R))+'</section>'
BACK=f'''<section class="back"><div class="w two side"><div><h2>Come back in 14 days to see your progress</h2><p class="big">Pick one prompt to try. Then run another <a href="https://8hats.ai/checkup">Checkup</a> on the same setup and compare the two reports.</p></div>{im('r-back','The car leaves the garage for a lap that leads back to the same garage; the crew waves','shot')}</div></section>'''
FOOT=lambda t:f'<footer><div class="w"><p>{t}</p><a href="https://8hats.ai/checkup/how-we-count">Methodology ↗</a></div></footer>'
def dialogs(a):
    return REST
REST=f'''<dialog id="response" aria-labelledby="rt"><div class="dh"><h2 id="rt">Feedback to 8Hats Lab</h2><button class="ghost" data-close>Close</button></div><p>Copy your note and paste it into Feedback in your 8Hats Lab account. Nothing is sent until you press Send there.</p><label for="draft">Your note</label><textarea id="draft" maxlength="1800"></textarea><div class="tr"><button class="btn" id="copydraft">Copy note</button><a class="ghost" href="{FB}" target="_blank" rel="noopener noreferrer">Open Feedback ↗</a></div><p id="draftstatus" role="status"></p></dialog>
<dialog id="fallback"><h2>Copy this prompt</h2><textarea readonly></textarea><button class="ghost" data-close>Close</button></dialog>'''
def short(a,slot='',local=False):
    link=html.escape(a['href']);to=lambda part:link+part if link=='detailed.html' or link[0]=='/' and '#' not in link else link
    d=a['driver'];tip=TIPS[5]
    drv=f'''<section class="drv" id="driver"><div class="w two side"><div><p class="kick">What kind of AI driver are you?</p><h2 class="xl">{d['title']}</h2><p class="big">{d['teaser']}</p><a href="{to('#driver')}">See your driving style in the detailed report →</a></div>{im('r-'+d['key'],ALT['r-'+d['key']],'shot')}</div></section>''' if d else ''
    return H(a['ex'],'Short',a['share'],local)+'<main id="summary">'+lead(a,0)+deck(a)+drv+f'''<section class="tease"><div class="w"><div class="two"><div><p class="kick">Optional sharing</p><h2>Your results in your 8Hats account</h2><a class="btn" href="{link}">{a['label']} →</a></div>{im('r-cover','A race car under a white cloth; the crew is about to pull it off while the driver peeks under the edge','melt')}</div>
</div></section>
{slot}<section class="one"><div class="w"><div class="onep">{im('p-5','','prop')}<div><p class="kick">One prompt to try now</p><h2>{tip[1]}</h2><p class="q" id="tip5">{tip[2]}</p><div class="tr"><button class="btn" data-prompt="tip5">Copy prompt</button></div><p class="nt">Try one change and check the result.</p></div></div></div></section>'''+BACK+FOOT('You control what you share.')+'</main>'+dialogs(a)
