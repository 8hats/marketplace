"""Driver type and its two paragraphs. Same rules as AI driver v1 (driver-v1.cjs): fixed copy, numbers inserted, no model."""
import json, os

HERE = os.path.dirname(os.path.abspath(__file__))
COPY = json.load(open(HERE + '/copy/driver-copy.json', encoding='utf-8'))


def is_count(x):
    return type(x) is int and x >= 0


def half(x2):
    """A median stored doubled: 5 -> '2.5', 4 -> '2'."""
    return f'{x2 / 2:g}'


def per_day(t):
    """(text, unit) of agent time per day over 14 days. One decimal, halves go up; minutes when it is under one hour."""
    d, unit = (14, 'AI agent-minutes') if t < 840 else (840, 'AI agent-hours')
    tenths = (20 * t + d) // (2 * d)
    return f'{tenths // 10:,}.{tenths % 10}', unit


def rhythm(g):
    if not g or not is_count(g.get('starts')) or g['starts'] < 30 or not isinstance(g.get('hist'), list):
        return None
    count = short = long = middle = 0
    prev = -1
    for pair in g['hist']:
        if not isinstance(pair, list) or len(pair) != 2 or not all(map(is_count, pair)):
            return None
        x, n = pair
        if x <= prev or x > 20160:
            return None
        for i in ((g['starts'] - 1) // 2, g['starts'] // 2):
            if count <= i < count + n:
                middle += x
        count += n
        prev = x
        long += n if x >= 10 else 0
        short += n if 1 <= x <= 3 else 0
    return dict(starts=g['starts'], short=short, long=long, median2=middle) if count == g['starts'] else None


def driver(activity, scope):
    """Returns None when no type qualifies. The report then simply leaves the type out."""
    w = (activity or {}).get('window')
    if scope.get('tested') is not True or scope.get('complete') is not True or not w or activity.get('partial') != 0:
        return None
    t, c, o, p = (w.get(k) for k in ('session_minutes', 'occupied', 'overlap', 'peak'))
    if not all(map(is_count, (t, c, o, p))) or c < 60 or c > 20160 or o > c or p < 1 or (o == 0) != (p == 1):
        return None
    if t < c + o + max(0, p - 2) or t > c + o * (p - 1):
        return None
    g = rhythm((activity.get('classified') or {}).get('g30'))
    if p >= 5 and 2 * o >= c and t >= 6720:
        key = 'team'
    elif p >= 5 and 5 * o <= c:
        key = 'sprint'
    elif g and 2 * g['long'] >= g['starts']:
        key = 'expedition'
    elif g and 5 * o <= c and 5 * g['short'] >= 3 * g['starts']:
        key = 'precision'
    elif t >= 3360:
        key = 'steady'
    else:
        return None
    facts = dict(peak=f'{p:,}', total=f'{t // 60:,} h {t % 60:02d} min', overlap=f'{100 * o / c:.1f}%', solo=f'{100 * (c - o) / c:.1f}%',
                 daily=' '.join(per_day(t)))
    if g:
        facts.update(starts=f"{g['starts']:,}", short=f"{g['short']:,}", long=f"{g['long']:,}",
                     median=half(g['median2']) + ' active minute' + ('' if g['median2'] == 2 else 's'))
        text = COPY[key]['rhythm']
    elif key == 'steady':
        text = 'Your busiest minute had {peak} active chats. Several chats were active together in {overlap} of minutes with activity.'
    else:
        text = 'The full run added up to {total} of AI activity. Each parallel chat contributed its own active minutes.'
    c_ = COPY[key]
    return dict(key=key, title=c_['title'], teaser=c_['teaser'], setup=c_['setup'].format(**facts), rhythm=text.format(**facts), challenge=c_['challenge'])
