import math,html
import json,os
# The approved markup. Do not edit it for a single report: figures come from the input file, fixed copy from copy/.
C=os.path.dirname(os.path.abspath(__file__))+'/../copy/'
TIPS,LINES=json.load(open(C+'tips.json',encoding='utf-8')),json.load(open(C+'driver-card-lines.json',encoding='utf-8'))
REF=dict(peak=19,avg=36.4,claims=143) # 8Hats Lab setup, the fixed comparison
hm=lambda t:f"{t//60:,} h {t%60:02d} min"
LI='<svg class="i" viewBox="0 0 256 256" aria-hidden="true"><path d="M216,24H40A16,16,0,0,0,24,40V216a16,16,0,0,0,16,16H216a16,16,0,0,0,16-16V40A16,16,0,0,0,216,24Zm0,192H40V40H216V216ZM96,112v64a8,8,0,0,1-16,0V112a8,8,0,0,1,16,0Zm88,28v36a8,8,0,0,1-16,0V140a20,20,0,0,0-40,0v36a8,8,0,0,1-16,0V112a8,8,0,0,1,15.79-1.78A36,36,0,0,1,184,140ZM100,84A12,12,0,1,1,88,72,12,12,0,0,1,100,84Z"/></svg>'
LOCK='<svg class="i" viewBox="0 0 256 256" role="img" aria-label="In the detailed report"><path d="M208,80H176V56a48,48,0,0,0-96,0V80H48A16,16,0,0,0,32,96V208a16,16,0,0,0,16,16H208a16,16,0,0,0,16-16V96A16,16,0,0,0,208,80ZM96,56a32,32,0,0,1,64,0V80H96ZM208,208H48V96H208V208Z"/></svg>'
FB='https://app.8hats.ai/dashboard/feedback?topic=report'
f=lambda x:f'{x:,}'
pc=lambda a,b:f'{100*a/b:.1f}%' if b else 'n/a'
lg=lambda v:f'<span class="long">{v}</span>' if len(v)>4 else v
pl=lambda n,w:w if n==1 else w+'s'
im=lambda n,alt='',c='':f'<img data-i="{n}" alt="{alt}" class="{c}">'
ALT={'r-team':'A team principal conducts from the pit wall while the crew changes tyres on one car and three others race past','r-sprint':'Five identical cars launch at once from a drag strip start line','r-expedition':'A convoy climbs a mountain trail while its leader points at the next ridge','r-precision':'A small sports car takes a tight mountain bend while a crew member measures the gap to the edge','r-steady':'A pickup truck carries an absurdly high load while a crew member drinks tea on top'}
H=lambda ex,kind,share=True:f'''<header><div class="w"><div class="lg">{im('logo','8Hats Lab')}<span class="tag">{('Sample '+kind.lower()+' report · Illustrative data') if ex else kind+' report'}</span></div><div class="hb"><button class="ghost" data-print>Print / PDF</button>{'<button class="li" data-share aria-haspopup="dialog">'+LI+'<span>Share on LinkedIn</span></button>' if share else ''}</div></div></header>'''
# Fixed wording for a number that was not measured. The input sends only the code.
WHY=dict(no_activity='No active minutes were recorded.',partial_history='Part of the history is missing, so a daily average would mislead.',no_business_work='No business work was read for this report.',counts_disagree='The counts in this report do not agree.',not_read='This Checkup did not collect this number.')
PARTIAL_PEAK='This covers only the history we could read. The real peak may be higher.'
def notice(a):
    if not a['untested']: return ''
    rows=''.join(f"<li>Harness: {p['harness']} · LLM provider: {p['provider']}</li>" for p in a['pairs'])
    draft='Please review my setup and let me know when I can get a reliable report.'+''.join(f"&#10;Harness: {p['harness']} · LLM provider: {p['provider']}" for p in a['pairs'])
    return f'<section class="prov w" role="note"><div><h2>These results are provisional</h2><p>We haven’t tested this setup yet.</p>{"<ul>"+rows+"</ul>" if rows else ""}<button class="btn" data-feedback="support" data-draft="{draft}">Request support for my setup</button></div></section>'
# In the detailed report: a block without its numbers says so, with the reason. The complete report never uses it.
def missing(a,*names):
    k=next((n for n in names if n in a['why']),None)
    return f'<p class="gone"><b>Not measured.</b> {WHY[a["why"].get(k) or "not_read"]}</p>'
def blank(c): return f'<div class="tile {c} none" aria-hidden="true"></div>'
def lead(a,jump):
    j='<div class="jump" aria-label="Report sections">'+('<a href="#compare">Is there room to grow?</a>' if compare(a) else '')+'<a href="#prompts">8 prompts to try</a><a href="#subscribe">Pit Crew</a><a href="#power">Charts and details</a></div>' if jump else ''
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
def deck(a):
    no=lambda k:WHY[a['why'][k]];nm='<span class="nm">Not measured</span>';A=a['daily'] or ('','')
    note=(f"{f(a['fallback'])} of {f(a['biz'])} business groups had no clear category." if a['fallback'] else 'Business includes work with no clear category.')
    R=[('Power · Busiest minute',*((nm,'',no('power'),blank('tar'),'') if a['peak'] is None else (f(a['peak']),'',pl(a['peak'],'AI chat')+' active in your busiest minute',cars(a['peak']),PARTIAL_PEAK if a['partial'] else 'The average covers minutes with AI activity. Your busiest minute shows what you used. Your setup may handle more.'))),
       ('Usage · AI activity',*((nm,'',no('usage'),blank('mint'),'') if not a['daily'] else (A[0],' <small>h</small>' if A[1]=='AI agent-hours' else ' <small>min</small>',A[1]+' per day, including parallel work',laps(a['avg']),'Three chats active for 20 minutes each add up to one AI agent-hour. That’s how a day can exceed 24 hours.'))),
       ('Output · AI reports*',*((nm,'',no('output'),blank('sand'),'') if a['claims'] is None else (f(a['claims']),'',pl(a['claims'],'time')+' AI said “done” on business tasks',flags(a['claims']),f"* {note} One task can generate several “done” messages."+(f" We reviewed {f(a['read'])} of {f(a['eligible'])} eligible messages." if a['read'] else ''))))]
    return '<section class="deck w">'+''.join(f'<article class="rd" style="--k:{k}">{t}<div class="rt"><h2>{n}</h2><div class="num">{wide(v,u)}</div><p class="desc">{d}</p></div></article>' for k,(n,v,u,d,t,_) in enumerate(R))+''.join(f'<p class="rn" style="--k:{k}"><b class="m">{n.split(" ·")[0]}. </b>{x}</p>' if x else '<p class="rn" style="--k:%d"></p>'%k for k,(n,_,_,_,_,x) in enumerate(R))+'</section>'
def mult(cur,ref):
    if not cur: return 'Unavailable'
    r=ref/cur;x=round(r,1)
    return '&lt;0.1×' if r<.1 else f'≈{round(r,2):g}×' if x==1 and r!=1 else f'{x:g}×'
def compare(a):
    o=''
    if a['peak'] is None and a['avg'] is None and a['claims'] is None: return ''
    for t,c,r,d in (('Peak active AI chats',a['peak'],REF['peak'],0),('AI agent-hours per day',a['avg'],REF['avg'],1),('Business “done” messages',a['claims'],REF['claims'],0)):
        X='<strong class="x">%s</strong>'%('Not measured' if c is None else mult(a['hours'] if d else c,r)) if a['mult'] else ''
        if c is None:
            o+=f'<article class="pod"><h3>{t}</h3><div class="pd"><div class="pc you off">{im("s-driver")}<i style="--h:0"></i></div><div class="pc lab">{im("s-crew")}<i style="--h:1"></i></div></div><div class="pl"><p><b aria-label="Not measured">–</b>You</p><p><b>{r:.{d}f}</b>8Hats Lab setup</p></div>{X}</article>'
            continue
        C_=f'{c:,.{d}f}'
        if d and a['daily'][1]=='AI agent-minutes': c=a['hours'];C_=a['daily'][0]+' min'
        m=max(c,r)
        o+=f'<article class="pod"><h3>{t}</h3><div class="pd"><div class="pc you">{im("s-driver")}<i style="--h:{c/m:.4f}"></i></div><div class="pc lab">{im("s-crew")}<i style="--h:{r/m:.4f}"></i></div></div><div class="pl"><p><b>{lg(C_)}</b>You</p><p><b>{r:.{d}f}</b>8Hats Lab setup</p></div>{X}</article>'
    N='<p class="nt">Multiplier = 8Hats Lab setup ÷ You.</p>' if a['mult'] else ''
    return f'<section id="compare" class="cmp"><div class="w"><div class="hd"><h2>Is there room to grow?</h2><p>We don’t have enough Checkups from people in your role to show where you stand just yet. In the meantime, see your setup next to the 8Hats Lab founder’s.</p></div><div class="pods">{o}</div>{N}</div></section>'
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
def short(a,slot=''):
    link=html.escape(a['href']);to=lambda part:link+part if link=='detailed.html' or link[0]=='/' and '#' not in link else link
    d=a['driver'];tip=TIPS[5]
    drv=f'''<section class="drv" id="driver"><div class="w two side"><div><p class="kick">What kind of AI driver are you?</p><h2 class="xl">{d['title']}</h2><p class="big">{d['teaser']}</p><a href="{to('#driver')}">See your driving style in the detailed report →</a></div>{im('r-'+d['key'],ALT['r-'+d['key']],'shot')}</div></section>''' if d else ''
    return H(a['ex'],'Short',a['share'])+'<main id="summary">'+lead(a,0)+deck(a)+compare(a)+drv+invite(a)+f'''<section class="tease"><div class="w"><div class="two"><div><p class="kick">Detailed report</p><h2>See what your AI did after you asked</h2><a class="btn" href="{link}">{a['label']} →</a></div>{im('r-cover','A race car under a white cloth; the crew is about to pull it off while the driver peeks under the edge','melt')}</div>
<div class="locks"><div><span class="lk">{LOCK}<span aria-hidden="true">••• %</span></span><h3>Parallel work</h3><p>How often did several chats work in the same minute?</p></div><div><span class="lk">{LOCK}<span aria-hidden="true">•• min</span></span><h3>Autonomy</h3><p>How long did AI keep going after you wrote?</p></div><div><span class="lk">{LOCK}<span aria-hidden="true">••{'' if a['claims'] is None else ' / '+f(a['claims'])}</span></span><h3>Evidence</h3><p>How many “done” messages came without supporting evidence?</p></div></div></div></section>
{slot}<section class="one"><div class="w"><div class="onep">{im('p-5','','prop')}<div><p class="kick">One prompt to try now</p><h2>{tip[1]}</h2><p class="q" id="tip5">{tip[2]}</p><div class="tr"><button class="btn" data-prompt="tip5">Copy prompt</button><a href="{to('#prompts')}">Get 7 more prompts in the detailed report →</a></div><p class="nt">See how the founder of 8Hats Lab uses AI and what you could try next.</p></div></div></div></section>'''+BACK+FOOT(('Share only the card and post you previewed. ' if a['share'] else '')+'Your detailed report stays private.')+'</main>'+dialogs(a)
PH=lambda a,n,t=None:f'<div class="ph">8Hats AI Executive Checkup<span>{t or ("Sample · Illustrative data" if a["ex"] else "Detailed report")} · {n+1} / 7</span></div>'
def sec(a,id,n,title,sub,pic,alt,h,p,body):
    return f'''<section class="det" id="{id}">{PH(a,n)}{f'<div class="w two side"><div><h2 class="xl">{title}</h2><p class="sub">{sub}</p></div>'+im(pic,alt,'shot')+'</div>' if pic else f'<div class="w hd"><h2 class="xl">{title}</h2><p class="sub">{sub}</p></div>'}<div class="w"><div class="bill"><h3>{h}</h3><p>{p}</p></div>{body}<a class="up" href="#summary">Back to overview ↑</a></div></section>'''
def strip(labels,vals,den,unit,cls=('c1','c2','c3','c4')):
    assert sum(vals)==den
    sh=lambda x:'&lt;0.1%' if x and 100*x/den<.05 else pc(x,den)
    return '<div class="strip" aria-hidden="true">'+''.join(f'<i class="{c}" style="flex:{v}"></i>' for v,c in zip(vals,cls) if v)+'</div><ul class="key">'+''.join(f'<li><i class="{c}"></i><span>{l}</span><b>{unit(v)} · {sh(v)}</b></li>' for l,v,c in zip(labels,vals,cls))+'</ul>'
def colu(labels,vals,d):
    assert sum(vals)==d
    return '<div class="cols">'+''.join(f'<div><strong>{f(v)}</strong><span class="cb" aria-hidden="true"><i style="height:{100*v/(max(vals) or 1):.2f}%"></i></span><span>{l}</span><span class="s">{pc(v,d)}</span></div>' for l,v in zip(labels,vals))+'</div>'
fx=lambda r:'<div class="facts">'+''.join(f'<div><strong>{v}</strong><span>{l}</span></div>' for v,l in r)+'</div>'
ln=lambda n,c,d,l,k='':f'<div class="ml"><span>{n}</span><b>{l}</b></div><div class="rail {k}" aria-hidden="true"><i style="width:{100*c/(d or 1):.2f}%"></i></div>'
paper=lambda t,b,c='':f'<article class="paper {c}"><h3>{t}</h3>{b}</article>'
mini=lambda t:f'<p class="mini">{t}</p>'
tip=lambda t,b:f'<div class="tip"><strong>{t}</strong><p>{b}</p></div>'
# The approved offer. A site with its own catalog passes other HTML for these two parts: render.detailed(a, dict(price=..., guarantee=...))
OFFER=dict(price='<strong>$149 <small>/ month</small></strong><a class="btn inv2" target="_blank" rel="noreferrer" href="https://app.8hats.ai/checkout/pit-crew">Subscribe to Pit Crew →</a>',guarantee='<a target="_blank" rel="noreferrer" href="https://8hats.ai/legal/refunds.html#money-back">Money-back guarantee</a> · Cancel anytime')
def detailed(a,offer=None):
    if offer is not None and set(offer)!=set(OFFER): raise ValueError('offer needs exactly price and guarantee')
    offer=offer or OFFER
    d=a['driver'];g=a['pause'].get(30);o=''
    o+=H(a['ex'],'Detailed',a['share'])+'<main id="summary">'+lead(a,1)+deck(a)+compare(a)
    if d: o+=f'''<section class="drv" id="driver"><div class="w two side"><div><p class="kick">What kind of AI driver are you?</p><h2 class="xl">{d['title']}</h2></div>{im('r-'+d['key'],ALT['r-'+d['key']],'shot')}</div><div class="w"><div class="two top"><p class="big">{d['setup']}</p><p class="big">{d['rhythm']}</p></div><div class="chal"><p><b>Your next challenge</b> · {d['challenge']}</p></div><div class="votes"><button class="ghost" data-vote="matches" aria-pressed="false">Sounds like me</button><button class="ghost" data-vote="misses" aria-pressed="false">Doesn’t sound like me</button><button class="lnk" data-feedback="accuracy">Feedback to 8Hats Lab</button></div><p class="nt votestatus" role="status">Preview only. Your choice stays on this page.</p></div></section>
'''
    W=a['total'] is not None;CP=a['claims'] is not None and a['proof'] is not None
    RT=f'''<dl><div><dt>Median elapsed run</dt><dd>{a['p50']:.1f} min</dd></div><div><dt>Longest tenth of {f(a['runs'])} runs</dt><dd>{a['p90']:.1f} min or more</dd></div></dl>{mini('Runs are timed separately. They include waits and may miss human input. A longer run can simply be slower.')}''' if a['runs'] else ''
    if a['best'] is not None: o+=f'''<section class="busy"><div class="w"><strong>{hm(a['best']).replace(' h',' <small>h</small>').replace(' min',' <small>min</small>')}</strong><p><b>of AI activity on your busiest day</b><br>The daily average includes periods with no activity.</p></div></section>
'''
    AU=f'''<p>After you wrote, AI typically logged <strong>{g['median']:g} active minutes</strong> in the same chat (median). The average was {g['mean']:.1f} minutes.</p><div class="rail big1" aria-hidden="true"><i style="width:{100*g['long']/g['starts']:.2f}%"></i></div><p><strong>{pc(g['long'],g['starts'])} · {f(g['long'])} of {f(g['starts'])}</strong> requests were followed by at least 10 active minutes. Messages you sent together count as one request.</p>''' if g else missing(a,'g30')
    EV=f'''<p>You explicitly accepted work in <strong>{f(a['flags'][4])} of {f(a['biz'])} business task groups</strong>. Other results may have been useful without a written reply.</p>''' if a['flags'] else ''
    EV+=f'''<dl><div><dt>You requested changes or took over</dt><dd>{f(a['sb']['business']['n'])} of {f(a['biz'])}</dd></div></dl>{mini('You can accept a result and then develop the idea further. Changes alone tell us little about quality.')}''' if a['sb'] else ''
    EV+=f'''<div class="chk">{flags(a['claims'],a['proof'])}<p><b>Worth checking</b> · For {f(a['proof'])} of {f(a['claims'])} “done” messages, the record lacked supporting evidence. The work may still be correct. Check the original result before relying on it.</p></div>''' if CP and a['claims'] else ''
    o+=f'''<section class="ae"><div class="w two top"><article><p class="kick">Autonomy</p><h2>How long did AI work after you wrote?</h2>{AU}{RT}</article>
<article class="am"><p class="kick">Evidence</p><h2>Which results did you confirm?</h2>{EV or missing(a,'business_flags','sent_back','no_proof')}</article></div><p class="w pon"><a href="#prompts">Find 8 prompts to improve your setup on the next page →</a></p></section>'''
    cards=''.join(f'<article class="pr {"on" if j==5 else ""}">{im(f"p-{j}","","prop")}<p class="kick">{tg.split(" · ")[1]}</p><h3>{ti}</h3><p id="tip{j}">{m}</p><button class="btn" data-prompt="tip{j}" aria-label="Copy prompt · {ti}">Copy prompt</button></article>' for j,(tg,ti,m) in enumerate(TIPS))
    gap=f"In {f(a['proof'])} of {f(a['claims'])} “done” messages, we couldn’t see how AI checked the result. " if CP and a['claims'] else ''
    o+=f'''<section class="det prs" id="prompts">{PH(a,2)}<div class="w"><div class="hd"><h2 class="xl">8 prompts to improve your setup</h2><p class="sub">Ready to copy</p></div><p class="big sl">Start with <a href="#tip5">Make “done” easy to verify</a>. {gap}Paste the prompt into your next request.</p><div class="pg">{cards}</div><a class="up" href="#summary">Back to overview ↑</a></div></section>
<section class="det nx" id="plans">{PH(a,3,'Your next step')}<div class="w"><div class="hd"><h2 class="xl">Put the prompts to work</h2><p class="sub">Your next step</p></div><div class="try"><h3>Try this on your next client proposal</h3><p class="big">Give one AI chat the brief. Ask another to compare the draft with your source and flag any figures it cannot verify. You decide what to send.</p></div></div>
<div class="pit" id="subscribe"><div class="w two"><div><p class="kick">Pit Crew by 8Hats Lab</p><h2>Get a second AI to check the work</h2><p>When you ask for a proposal, one AI can draft it while another checks the figures against your source. Pit Crew helps you set up that review so you can reuse it on the next proposal.</p><p>Includes a reviewed setup for Claude Code and up to 150 independent AI reviews per month. Check which AI subscriptions you need before you buy.</p><div class="price">{offer['price']}</div><p class="gu">{offer['guarantee']}</p></div><div class="pp">{im('r-second','One crew member has tightened a wheel; a second one checks it with a magnifying glass')}</div></div></div><div class="w"><a class="up" href="#power">Explore the charts and how we counted →</a></div></section>'''+BACK
    ov,oc,fv=a['overlap'],a['clock'],a['five']
    if a['minutes']:
        e=sorted(((k,v) for k,v in a['minutes'].items() if v),key=lambda x:-x[1])
        prov=f'<p class="mu">Estimated share of {hm(a["total"])} of AI agent activity</p>'+strip([k for k,_ in e],[v for _,v in e],a['total'],lambda x:hm(x) if x>59 else f'{x} min',('c1','c3','c2','c4','c5','c6'))+mini('Each active chat counts once per minute. For two sources, we inferred the provider from all identified models in that source.')
    else: prov=missing(a,'provider_minutes') if 'provider_minutes' in a['why'] else '<p>AI agent time by provider is unavailable in this example.</p>'
    dl=tip(f"Delegation · {f(a['spawns'][0])} launch attempts in {f(a['spawns'][1])} chats",f"One chat accounted for {f(a['spawns'][2])} launch attempts. A launch alone cannot establish which job finished. Ask the coordinating AI agent to collect one result and one verification step from each worker.") if a['spawns'] and a['spawns'][0] else tip('Try separate workstreams','Give independent work to different chats and assign a single editor for the final result.')
    hh=lambda t:hm(t).replace(' 00 min','') if a['ex'] and t%60==0 else hm(t)
    top='' if a['peak'] is None else f" The busiest minute had {f(a['peak'])} chats."
    if not W: how=missing(a,'window')
    elif fv is None: how=f'<p class="mu">{f(oc)} distinct minutes with AI activity</p>'+strip(['One chat','Two or more chats'],[oc-ov,ov],oc,hm)+mini(f"In {pc(ov,oc)} of active minutes, at least two chats showed activity.{top}")
    else: how=f'<p class="mu">{f(oc)} distinct minutes with AI activity</p>'+strip(['One chat','Two to four chats','Five or more'],[oc-ov,ov-fv,fv],oc,hm)+mini(f"In {pc(ov,oc)} of active minutes, at least two chats showed activity.{top}")
    if a['partial'] and W: how+=mini('This covers only the history we could read.')
    o+=sec(a,'power',4,'Parallel activity and LLM providers','' if a['chats'] is None else f"{f(a['chats'])} recorded {pl(a['chats'],'chat')}",'r-lanes','Five identical cars do five different office jobs in parallel lanes',f"{hh(a['total'])} of AI activity in {hh(oc)} of active clock time" if W else 'AI activity was not measured',f"Several chats can contribute to the same clock minute. On average, {a['total']/oc:.2f} chats recorded activity during each active minute. They may have been working on unrelated tasks." if W else 'The parts below show what this Checkup could read.',
      '<div class="pair">'+paper('How many chats were active?',how)+paper('LLM providers',prov)+'</div>'+dl)
    runs=missing(a,'runs') if a['runs'] is None else '<p>No AI runs were recorded.</p>' if not a['runs'] else colu(['&lt;1 min','1–&lt;3','3–&lt;10','10–&lt;30','30+'],a['buckets'],a['runs']) if a['buckets'] else fx([(f"{a['p50']:.1f} min",'median'),(f"{a['p90']:.1f} min",'90th percentile'),(f(a['runs']),'runs')])
    pd='';rows=''
    KS=[k for k in (10,30,60) if k in a['pause']];tc=all(a['pause'][k]['calls'] is not None for k in KS)
    th='<th>Tool attempts</th>' if tc else ''
    for k in KS:
        x=a['pause'][k];tools=f"<td>{f(x['calls'])}</td>" if tc else ''
        pd+=f'<div data-pd="{k}" {"hidden" if k!=30 else ""}>'+fx([(f(x['starts']),'message groups'),(f"{x['mean']:.2f} min",'mean active time'),(f"{x['median']:g} min",'median active time')]+([(f(x['calls']),'linked tool attempts'),(f"{x['mcalls']:g}",'median attempts per group'),(pc(x['nocalls'],x['starts']),'groups without tool use')] if tc else []))+ln('Groups followed by 10+ active minutes',x['long'],x['starts'],f"{f(x['long'])} / {f(x['starts'])} · {pc(x['long'],x['starts'])}")+ln('Share of grouped activity from those longer bursts',x['longmin'],x['active'],f"{f(x['longmin'])} / {f(x['active'])} min · {pc(x['longmin'],x['active'])}")+f'<p class="mini">Selected pause limit · {k} minutes</p></div>'
        rows+=f"<tr><th scope='row'>{k} min</th><td>{f(x['starts'])}</td><td>{x['mean']:.2f} min</td>{tools}<td>{pc(x['long'],x['starts'])}</td><td>{pc(x['longmin'],x['active'])}</td></tr>"
    note=mini(f"With a 30-minute limit, the median was {g['median']:g} active minutes and {g['mcalls']:g} tool attempts. {f(g['nocalls'])} groups had no tool attempt.") if g and tc else ''
    o+=sec(a,'autonomy',5,'What happened after your input','Messages and AI runs','r-away','The driver waves from a folding chair while the car drives itself down a long road',f"{pc(g['long'],g['starts'])} of your requests accounted for {pc(g['longmin'],g['active'])} of linked AI activity" if g else 'Activity after your messages was not measured',f"We count messages sent together as one request. After {f(g['long'])} of those requests, AI logged at least 10 active minutes in the same chat. These bursts accounted for {hm(g['longmin'])} out of {hm(g['active'])} linked to your input." if g else 'The parts below show what this Checkup could read.',
      '<div class="pair">'+paper('Active minutes after input',missing(a,'g30') if not g else f'<p class="mu">{f(g["starts"])} message groups · zeroes included</p>'+colu(['0 min','1–2','3–4','5–9','10+'],g['bins'],g['starts'])+mini('Only minutes with AI activity count. Consecutive messages before a reply form one input group. The main reading uses a 30-minute pause limit.'))+paper('Elapsed time per AI run',('' if a['runs'] is None else f'<p class="mu">{f(a["runs"])} runs · waits included</p>')+runs+(mini(f"The median run lasted {a['p50']:.1f} minutes. About one in ten lasted {a['p90']:.1f} minutes or longer. A run can include waits or miss human input. Longer does not imply better work.") if a['runs'] else ''))+'</div>'
      +('' if not g or len(KS)<2 else paper('What changes with a different pause?','<div class="sw" role="group" aria-label="Pause limit">'+''.join(f'<button data-pause="{k}" aria-pressed="{str(k==30).lower()}">{k} min</button>' for k in KS)+f'</div><p class="mu">A longer pause limit can link more activity to the same message. The main report always uses 30 minutes.</p><div class="po"><table><thead><tr><th>Pause</th><th>Groups</th><th>Mean active</th>{th}<th>10+ min groups</th><th>Their share of activity</th></tr></thead><tbody>{rows}</tbody></table>{note}</div><div id="pauseData" aria-live="polite">{pd}</div>','full'))
      +tip('Why the two counts differ','Message groups start with your input. Runs are timed separately and may involve automated work. A pause can split a run, and work in a child chat may not be linked back to the original request.'))
    S=a['sb'];q=a['q'];fl=a['flags'];mt=a['tasks']-a['biz']-a['eng'] if a['tasks'] else 0
    if S: al,bu,en=S['all'],S['business'],S['engineering'];mx=(al['n']-bu['n']-en['n'],al['d']-bu['d']-en['d']);rw=[('Business',bu['n'],bu['d']),('Engineering',en['n'],en['d'])]+([('Business + engineering',*mx)] if mx[1] else []);n=bu['n']
    if fl: cg,tk,bo,af,ye=fl
    none='<p>No task groups were found.</p>'
    work=missing(a,'task_groups') if a['tasks'] is None else none if not a['tasks'] else f'<p class="mu">{f(a["tasks"])} groups of related requests</p>'+strip(['Business','Engineering','Mixed'],[a['biz'],a['eng'],mt],a['tasks'],f)+mini(f"Business includes {f(a['biz']-a['fallback'])} groups identified as business work and {f(a['fallback'])} with no clear category. Mixed work stays separate." if a['fallback'] else 'Business includes work with no clear category. Mixed work stays separate.')
    redo=missing(a,'sent_back') if not S else none if not a['tasks'] else ''.join(ln(l,x,d,f'{f(x)} / {f(d)} · {pc(x,d)}','hum') for l,x,d in rw)+f'<div class="ml tot"><span>Total across all groups</span><b>{f(al["n"])} / {f(al["d"])} · {pc(al["n"],al["d"])}</b></div>'+mini(('Groups covering both types of work count once. ' if mx[1] else '')+'You may have changed direction or added a new idea. A change alone doesn’t tell us whether the work was good.')
    again=paper(f'What happened in the {f(n)} business groups you revisited?',fx([(f(cg),'change request only'),(f(tk),'takeover only'),(f(bo),'both actions')])+mini(f"In {f(af)} of those groups, a change or takeover followed a completion claim. Across all {f(a['biz'])} business groups, the record shows {f(ye)} explicit acceptances. A result can be accepted and later extended. Silence leaves acceptance unknown."),'full') if fl else ''
    check=f"<p>Of {f(q['outcome_d'])} starts, <strong>{f(q['checked_n'])} could be checked</strong> because the history included a completion claim, change request or takeover. The remaining {f(q['outcome_d']-q['checked_n'])} have no observed outcome.</p>"+strip(['No flag recorded','Change or takeover only','Evidence gap only','Change or takeover plus missing evidence'],[q['clean_n'],q['returned_only_n'],q['no_proof_only_n'],q['both_returned_and_no_proof_n']],q['checked_n'],f)+mini('This check starts from individual task openings. The work mix above groups related requests. The two counts answer different questions.') if q else missing(a,'business_quality')
    if a['claims'] is None: said,gaps='AI completion reports were not measured','The parts below show what this Checkup could read.'
    elif not a['claims']: said,gaps='We found no “done” messages on business work','Without completion reports there was no evidence to check.'
    else: said,gaps=f"AI reported finishing business work {f(a['claims'])} times",f"In {f(a['proof'])} of those reports, the record lacked supporting evidence. The other {f(a['claims']-a['proof'])} had no gap flagged. That still leaves the accuracy and business impact of each result open." if CP else 'Supporting evidence was not measured. '+WHY[a['why'].get('no_proof') or 'not_read']+' The accuracy and business impact of each result are still open.'
    o+=sec(a,'output',6,'Business work and evidence','AI-labelled sample','r-proof','A crew member stops a conveyor belt to inspect a parcel without a seal',said,gaps,
      '<div class="pair">'+paper('What kind of work was it?',work)+paper('Where you asked for changes or took over',redo)+'</div>'+again+paper('A separate check of business task starts',check,'full')
      +(tip('How much history did the AI read?',f"It sampled {f(a['read'])} of {f(a['eligible'])} eligible messages ({pc(a['read'],a['eligible'])}). It could not interpret {f(a['unread'])} tasks. These counts describe the sample only. AI labels can miss context, especially when you develop an idea over several drafts.") if a['unread'] is not None else ''))
    o+=invite(a)+FOOT(('The share card includes the three headline numbers. Review the business count before sharing. ' if a['share'] and a['claims'] is not None else 'Your full report stays private. ')+'Each chat counts once per minute with an AI event or tool attempt. Idle minutes are excluded. Messages before a reply are grouped with a 30-minute pause limit.')+'</main>'+dialogs(a)
    return o
def card(a):
    """What card.js draws. Nothing else from the report reaches the card."""
    if not a['share']: return None
    d=a['driver']
    return dict(title=d['title'] if d else '',picture='r-'+d['key'] if d else 'r-lanes',sample=a['ex'],numbers=[[f(a['peak']),pl(a['peak'],'AI chat')+' at my','busiest minute'],[a['daily'][0],a['daily'][1],'a day, in parallel']]+([] if a['claims'] is None else [[f(a['claims']),pl(a['claims'],'time')+' AI','reported “done”']]))
