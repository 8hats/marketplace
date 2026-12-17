"""AI driver v1: a deterministic, playful type from the checked
input_activity_v1 snapshot. Port of the 8Hats reference implementation (sha256 1ea49c35…); the shared test vectors give
the same result in both. Editorial copy, never a measured trait, rank,
score or entitlement. Local only: the key is kept in the local package as `_driver_v1` and never added to an upload.
No model call, no telemetry, no URL parameter. The fixed card lines come from
driver-card-lines.json. The reserved names Garage Collector, Autopilot Pioneer and Tinkerer are
never inferred.
"""
from decimal import Decimal, ROUND_HALF_UP
import json
from pathlib import Path
import re

HERE = Path(__file__).resolve().parent
COPY = json.loads((HERE / 'driver-copy.json').read_text(encoding='utf-8'))
# One fixed first-person sentence under the type name on the card, keyed by type.
CARD_LINES = json.loads((HERE / 'driver-card-lines.json').read_text(encoding='utf-8'))
PRIVATE_KEY = '_driver_v1'
KEYS = ('team', 'sprint', 'expedition', 'precision', 'steady')


def _integer(x):
    return type(x) is int and 0 <= x <= 2 ** 53 - 1


def _fixed1(num, den):
    """JavaScript (num / den).toFixed(1) for these small rationals (ties go up, as toFixed does)."""
    return str((Decimal(num) / Decimal(den)).quantize(Decimal('0.1'), rounding=ROUND_HALF_UP))


def _js_number(x):
    return f'{int(x):,}' if x == int(x) else f'{x:,}'


def rhythm(g):
    if not isinstance(g, dict) or not _integer(g.get('starts')) or g['starts'] < 30 or not isinstance(g.get('hist'), list):
        return None
    count = short = long = middle = 0
    prev = -1
    starts = g['starts']
    for pair in g['hist']:
        if not isinstance(pair, list) or len(pair) != 2 or not all(_integer(v) for v in pair):
            return None
        x, n = pair
        if x <= prev or x > 20160:
            return None
        for i in ((starts - 1) // 2, starts // 2):
            if count <= i < count + n:
                middle += x
        count += n
        prev = x
        if x >= 10:
            long += n
        if 1 <= x <= 3:
            short += n
    return {'starts': starts, 'short': short, 'long': long, 'median': middle / 2} if count == starts else None


def driver(ia, tested=None, complete=None):
    """The reference driver: the copy entry with key, filled setup and rhythm, or None. The caller checks the window."""
    if tested is not True or complete is not True or not isinstance(ia, dict) or ia.get('partial') != 0 \
            or not ia.get('window'):
        return None
    w = ia['window']
    t, c, o, p = (w.get(k) for k in ('session_minutes', 'occupied', 'overlap', 'peak'))
    if not all(_integer(v) for v in (t, c, o, p)) or c < 60 or c > 20160 or o > c or p < 1 or (o == 0) != (p == 1):
        return None
    if t < c + o + max(0, p - 2) or t > c + o * (p - 1):
        return None
    g = rhythm((ia.get('classified') or {}).get('g30') if isinstance(ia.get('classified'), dict) else None)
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
    daily = _fixed1(t, 14) + ' AI agent-minutes' if t < 840 else _fixed1(t, 840) + ' AI agent-hours'
    facts = {'peak': p, 'daily': daily, 'total': f'{t // 60} h {t % 60:02d} min',
             'overlap': _fixed1(o * 100, c) + '%', 'solo': _fixed1((c - o) * 100, c) + '%'}
    raw = COPY[key]
    if g:
        facts.update(g, median=_js_number(g['median']) + ' active minute' + ('' if g['median'] == 1 else 's'))

    def fill(template):
        def one(m):
            if m[1] not in facts:
                raise KeyError('Missing fact ' + m[1])
            value = facts[m[1]]
            return _js_number(value) if isinstance(value, (int, float)) else value
        return re.sub(r'\{(\w+)\}', one, template)
    fallback = ('Your busiest minute had {peak} active chats. Several chats were active together in {overlap} of minutes '
                'with activity.' if key == 'steady' else
                'The full run added up to {total} of AI activity. Each parallel chat contributed its own active minutes.')
    return {**raw, 'key': key, 'setup': fill(raw['setup']), 'rhythm': fill(raw['rhythm'] if g else fallback)}


def for_package(pkg):
    """The type for this local package, or None. Gates (driver spec v1 «Rules»): a tested setup, complete coverage, a
    validated full 14-day window, at least 60 occupied minutes and consistent counters; unknown never qualifies."""
    ia = pkg.get('input_activity_v1')
    try:
        import input_activity
        if not input_activity.valid(ia):
            return None
    except ImportError:
        return None
    full = (pkg.get('raw_skeleton_v1') or {}).get('full_window') or {}
    coverage = (pkg.get('measures') or {}).get('coverage') or {}
    if full.get('window_days') != 14 or pkg.get('scan_reasons'):
        return None
    # Every app's history must be read (SPEC-for-cabinet AI-DRIVER; lead 17.12): a partial or unreadable app history
    # withholds the type, as in the basic report's data layer.
    history = pkg.get('assistant_history') or {}
    if any(isinstance(v, dict) and v.get('status') in ('partial', 'unreadable') for v in history.values()):
        return None
    # Untested = the support list flagged the setup. The package reads only the stores of tested setups, so
    # an unflagged run counts as tested.
    tested = not pkg.get('_untested_setup')
    found = driver(ia, tested=tested, complete=coverage.get('complete') is True)
    return dict(found, card_line=CARD_LINES[found['key']]) if found else None


def attach(pkg):
    """Record the type key in the local package only (never in an upload)."""
    found = for_package(pkg)
    pkg[PRIVATE_KEY] = {'rev': 1, 'key': found['key']} if found else None
    return found
