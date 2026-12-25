"""The advice for the main problem: the same words as in the Cabinet (problem-advice.ts). Every text lives in copy/advice.json."""
import json, os

from main_problem import main_problem

with open(os.path.dirname(os.path.abspath(__file__)) + '/../copy/advice.json', encoding='utf-8') as _file:
    COPY = json.load(_file)
SAY = COPY['sentences']


def count(n):
    return f'{n:,}'


def _returned_text(p, n):
    own = p['own']
    if own:
        return SAY['own_both'] if own == n == 2 else SAY['own_all'].format(n=count(n)) if own == n else SAY['own_some'].format(own=count(own))
    if p['id'] == 'mixed':
        return SAY['reason_none']
    return SAY['reason_tied' if p['tied'] else 'reason'].format(reason=COPY['reasons'][p['id']])


def _headline(p):
    """Tasks and requests lead the first screen themselves; messages without evidence keep the page's own headline."""
    if not p['reading'] or p['id'] == 'proof':
        return None
    n, total = p['reading']['n'], p['reading']['total']
    fill = dict(n=count(n), total=count(total), kinds=SAY['kinds'] if p['all_kinds'] else '')
    if p['id'] == 'finish':
        return dict(title=SAY['finish_all' if n == total else 'finish'].format(**fill), text=SAY['finish_text'])
    if p['id'] == 'stops':
        return dict(title=SAY['stops' if n else 'stops_none'].format(**fill), text=SAY['stops_text'])
    return dict(title=SAY['returned'].format(**fill), text=_returned_text(p, n))


def _finding(p, headline):
    if not p['reading']:
        return SAY[p['id']]
    if headline:
        return f"{headline['title']} {headline['text']}"
    n, total = p['reading']['n'], p['reading']['total']
    return SAY['proof_one'] if n == 1 else SAY['proof_all'] if n == total else SAY['proof_some'].format(n=count(n))


def advice_for(a):
    """Everything a place needs to give one piece of advice. a holds the figures main_problem reads."""
    p = main_problem(a)
    kind, reading, headline = p['id'], p['reading'], _headline(p)
    words = COPY['words'][kind]
    measure = COPY['measures'].get(kind, COPY['measures']['returned'])
    out = dict(words, id=kind, reading=reading, named=reading is not None, headline=headline, say=_finding(p, headline),
               counts=measure['counts'], result=measure['result'], direction=None, check=None,
               heading=SAY['heading' if reading else 'heading_try'].format(action=words['action']))
    if reading:
        out['direction'] = 'up' if kind == 'stops' else 'down'
        out['check'] = SAY['check'].format(n=count(reading['n']), total=count(reading['total']), unit=measure['unit'], direction=out['direction'])
    return out


def last_result(advice):
    """The line in the reminder: the number the advice is about."""
    n, total = advice['reading']['n'], advice['reading']['total']
    return SAY['last'].format(n=count(n), total=count(total), result=advice['result'])
