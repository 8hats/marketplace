"""Grouped activity after provider-marked inputs, not proof of work or human time."""
from collections import Counter
from datetime import datetime, time, timedelta
from math import ceil, expm1, fsum, isfinite, log1p, sqrt

GAPS=(10,30,60)
LIMIT=100_000_000
KEYS='starts empty active root_minutes clock_minutes calls blocks'.split()

def stamp(value):
    dt=datetime.fromisoformat(value.replace('Z','+00:00'))
    if dt.tzinfo is None:
        raise ValueError('zone missing')
    return dt.timestamp()

def project(state,labels=None):
    start,end=map(stamp,state['scan_bounds'])
    raw=state['raw_skeleton_v1']
    if not 335*3600<=end-start<=337*3600 or len(raw)!=len(state['events']):
        raise ValueError('window mismatch')
    streams=[]
    flags=Counter()
    for skeleton,events in zip(raw,state['events']):
        keep=set(skeleton['confirmed_humans'])
        skip=set(skeleton['ignored'])
        stream=[]
        for i,event in enumerate(events):
            if i in skip: continue
            t=stamp(event[0])
            if not start<=t<end: continue
            if event[1]=='person':
                turns=skeleton['turns']
                relay=turns[str(i) if str(i) in turns else i][-1]
                item=turns[str(i) if str(i) in turns else i][0]
                label=labels.get(item,{}).get('author') if labels is not None else None
                own=(label=='person' if label is not None else i in keep) and not relay
                if labels is not None and not own:
                    flags['unknown' if label is None and not relay else 'other']+=1
                flags['marked' if own else 'excluded']+=1
                stream.append((t,0 if own else 1))
            elif event[1]=='agent':
                stream.append((t,2))
        for call in skeleton['calls']:
            t=float(call[0])
            if not isfinite(t): raise ValueError('bad timestamp')
            if start<=t<end:
                flags['calls']+=1
                stream.append((t,3))
        streams.append(sorted(stream))
    return start,streams,flags

def collect(start,streams,gap):
    rows=[]
    for root,stream in enumerate(streams):
        row=None
        for t,kind in stream:
            if row is not None and t-last>gap*60: row=None
            if kind==0:
                if row is None or row[2]:
                    row=[root,None,set(),0]
                    rows.append(row)
                row[1]=min(13,int((t-start)//86400))
            elif kind==1: row=None
            elif row is not None:
                row[2].add(int(t//60))
                row[3]+=int(kind==3)
            last=t
    return rows

def stats(rows):
    wall=set()
    width=0
    hist=Counter()
    previous=None
    rootset=set()
    calls=0
    blocks=set()
    attempts=[]
    for root,block,minutes,n in rows:
        attempts.append(n)
        if root!=previous:
            width+=len(rootset)
            rootset.clear()
            previous=root
        rootset.update(minutes)
        wall.update(minutes)
        hist[len(minutes)]+=1
        calls+=n
        blocks.add(block)
    attempts.sort()
    mid=len(attempts)//2
    twice=attempts[mid]+attempts[(len(attempts)-1)//2] if attempts else None
    return dict(no_calls=attempts.count(0),median_calls_x2=twice,starts=sum(hist.values()),empty=hist[0],active=sum(k*v for k,v in hist.items()),
                root_minutes=width+len(rootset),clock_minutes=len(wall),calls=calls,
                blocks=len(blocks),hist=[[k,v] for k,v in sorted(hist.items())])

def readings(s):
    n=s['starts']
    if not n or not s['clock_minutes']: return None
    def nth(rank):
        for length,count in s['hist']:
            rank-=count
            if rank<=0:return length
        raise ValueError('invalid rank')
    cap=nth((9*n+9)//10)
    med=(nth((n+1)//2)+nth((n+2)//2))/2
    width=s['root_minutes']/s['clock_minutes']
    means=[s['active']/n,med,sum(min(cap,k)*v for k,v in s['hist'])/n,
           expm1(fsum(log1p(k)*v for k,v in s['hist'])/n)]
    return [sqrt(x*width) for x in means]

def scenario(rows):
    total=stats(rows)
    ref=readings(total)
    worst=[None]*4
    if ref and total['blocks']>=2:
        samples=[readings(stats(r for r in rows if r[1]!=b)) for b in sorted({r[1] for r in rows})]
        if all(samples):
            for i,x in enumerate(ref):
                if x: worst[i]=ceil(max(abs(s[i]/x-1) for s in samples)*1_000_000)
    total['omit_ppm']=worst
    return total

def full_window(streams):
    # Count session-minutes across every stream, including sessions without a marked input.
    minutes=Counter()
    reasons={'no_prior_input':0,'past_gap':0,'other_input':0}
    for f in streams:
        minutes.update({int(t//60) for t,k in f if k>=2})
        state='no_prior_input'
        for t,k in f:
            if k<2:state=None if k==0 else 'other_input'
            elif state is None and t-last>1800:state='past_gap'
            if k==3 and state is not None:reasons[state]+=1
            last=t
    return dict(session_minutes=sum(minutes.values()),occupied=len(minutes),
                overlap=sum(v>1 for v in minutes.values()),peak=max(minutes.values(),default=0),**reasons)

def paired(state,labels):
    if labels is None:return None
    start,streams,counts=project(state,labels)
    out=dict(human=counts['marked'],unknown=counts['unknown'],other=counts['other'])
    for gap in GAPS:
        rows=collect(start,streams,gap)
        out['g'+str(gap)]=scenario(rows)
    return out

def weeks(state,streams,partial):
    if partial or state.get('tz_source')=='unknown':return None
    try:
        from flow import resolve_tz
        zone=resolve_tz(state['window']['timezone'])[0]
        if zone is None:return None
        lo,hi=map(stamp,state['scan_bounds'])
        day=datetime.fromtimestamp(lo,zone).date()
        a,b,c=[datetime.combine(day+timedelta(days=i),time(),zone).timestamp() for i in (0,7,14)]
        if lo!=a or hi!=c or not a<b<c or b%60:return None
    except (LookupError,ValueError,TypeError,OverflowError,OSError,ImportError):
        return None
    counters=[Counter(),Counter()]
    for stream in streams:
        for minute in {int(t//60) for t,k in stream if k>=2}:
            counters[int(minute>=b//60)][minute]+=1
    return [dict(occupied=len(w),overlap=sum(x>1 for x in w.values()),
                 session_minutes=sum(w.values())) for w in counters]

def build(state,labels=None):
    start,streams,counts=project(state)
    # Partial only on real loss (a cut day window, a whole unreadable store; measurement_window.scan_loss).
    # Clock skew, a session crossing the window edge, one skipped file or line are local warnings; an agent scope the
    # person chose is exact for that scope and labelled in the share's scope block.
    from measurement_window import scan_loss
    partial=scan_loss(state)
    result=dict(rev=1,weeks=weeks(state,streams,partial),classified=paired(state,labels),window=full_window(streams),partial=int(partial),marked=counts['marked'],excluded=counts['excluded'],
                all_calls=counts['calls'],**{'g'+str(g):scenario(collect(start,streams,g)) for g in GAPS})
    if not valid(result): raise ValueError('invalid activity')
    return result

def num(n,cap=LIMIT):
    return type(n) is int and 0<=n<=cap

def valid(doc):
    if type(doc) is not dict or set(doc)!=set('rev weeks classified window partial marked excluded all_calls g10 g30 g60'.split()):return False
    if not num(doc['rev']) or doc['rev']!=1 or not num(doc['partial'],1): return False
    if not all(num(doc[k]) for k in ('marked','excluded','all_calls')):return False
    w=doc['window']
    if type(w) is not dict or set(w)!=set('occupied session_minutes overlap peak no_prior_input past_gap other_input'.split()):return False
    if not all(num(v) for v in w.values()):return False
    m,p,t,h=(w[k] for k in ('occupied','overlap','session_minutes','peak'))
    if m>20221 or p>m or bool(h)!=bool(m) or bool(p)!=(h>1):return False
    if not m+p+max(0,h-2)<=t<=m+p*max(0,h-1):return False
    weeks=doc['weeks']
    if weeks is not None:
        keys={'occupied','overlap','session_minutes'}
        if doc['partial'] or type(weeks) is not list or len(weeks)!=2:return False
        for day in weeks:
            if type(day) is not dict or set(day)!=keys or not all(num(v) for v in day.values()):return False
            a,b,c=(day[k] for k in ('occupied','overlap','session_minutes'))
            if a>10141 or b>a or not a+b<=c<=a+b*max(h-1,0):return False
        if any(sum(day[k] for day in weeks)!=w[k] for k in keys):return False
    classified=doc['classified']
    if classified is not None:
        if type(classified) is not dict or set(classified)!=set('human unknown other g10 g30 g60'.split()):return False
        if any(not num(classified[k]) for k in ('human','unknown','other')):return False
        if sum(classified[k] for k in ('human','unknown','other'))!=doc['marked']+doc['excluded']:return False
        if not _series_valid(classified,classified['human'],doc['all_calls'],m,t):return False
    if not _series_valid(doc,doc['marked'],doc['all_calls'],m,t):return False
    return doc['all_calls']==doc['g30']['calls']+sum(w[k] for k in ('no_prior_input','past_gap','other_input'))

def _series_valid(data,inputs,all_calls,m,t):
    prev=None
    for gap in GAPS:
        s=data['g'+str(gap)]
        if type(s) is not dict or set(s)!=set(KEYS+['hist','omit_ppm','no_calls','median_calls_x2']): return False
        if not all(num(s[k]) for k in KEYS): return False
        n=s['starts']
        zero,x,att=s['no_calls'],s['median_calls_x2'],s['calls']
        if not num(zero,n) or zero<s['empty'] or att<n-zero or bool(att)!=bool(n-zero):return False
        if n==0:
            if x is not None:return False
        elif not num(x,2*att) or (n%2 and x%2) or (x==0)!=(zero>n//2):return False
        elif n==1 and x!=2*att or n==2 and x!=att:return False
        elif n%2 and x//2*(n//2+1)+max(0,n//2-zero)>att:return False
        elif n%2==0:
            low=0 if zero>=n//2 else x//2
            if (low==0 and zero<n//2) or low+(x-low)*(n//2)+max(0,n//2-1-zero)>att:return False
        if not (bool(n)==bool(inputs)==bool(s['blocks']) and n<=inputs
                and s['blocks']<=min(14,n) and s['calls']<=all_calls
                and s['clock_minutes']<=20221 and s['clock_minutes']<=s['root_minutes']<=s['active']
                and bool(s['clock_minutes'])==bool(s['active']) and (s['active'] or not s['calls'])):return False
        if type(s['hist']) is not list or len(s['hist'])>2048:return False
        last=-1
        size=minutes=empty=0
        for pair in s['hist']:
            if type(pair) is not list or len(pair)!=2:return False
            k,v=pair
            if not num(k,s['clock_minutes']) or k<=last or not num(v) or not v:return False
            last=k
            size+=v
            minutes+=k*v
            if not k:empty=v
        if (size,minutes,empty)!=(n,s['active'],s['empty']):return False
        om=s['omit_ppm']
        if type(om) is not list or len(om)!=4 or not all(x is None or
                (s['blocks']>=2 and s['active']>0 and num(x,2**53-1)) for x in om):return False
        if prev and any(s[k]<prev[k] for k in ('calls','clock_minutes','root_minutes','active')):return False
        if s['clock_minutes']>m or s['root_minutes']>t:return False
        prev=s
    return True


def attach(pkg,state,labels=None):
    try:
        pkg['input_activity_v1']=build(state,labels)
    except (LookupError,ValueError,TypeError,ArithmeticError,OSError,AttributeError):
        pkg.pop('input_activity_v1',None)
