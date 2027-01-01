"""observed_activity_v1 (rev 1): how often sessions overlapped, in days, from the same stream as input_activity_v1.

Optional top-level block beside input_activity_v1, which stays unchanged. Contract: Checkup measurement specification 2.1
and openspec change 2026-12-16-checkup-observed-activity (its design, "Additive optional aggregate" and "Review disposition ·
mandatory safeguards"). Numbers and nulls only: no events, dates, IDs, names or text. Self-contained: needs only the
standard library and input_activity.py, so it can ship in any Checkup package that ships input_activity.py.

It is never uploaded by default. The local report keeps the computed block under PRIVATE_KEY in diagnostic-package.json;
the upload carries it only after its own scoped consent (`observed-share yes`), shown field by field in the preview.
"""
from bisect import bisect_right
from collections import Counter, defaultdict
from datetime import datetime, time, timedelta

import input_activity as ia

KEY = 'observed_activity_v1'
# Release gate (16.12.2026). Off: the block is computed for the local package only; it is never offered,
# never written into the upload and any file carrying it fails the share check. On since Cabinet confirmed the consumer
# live with the staff projection fix (on production).
OBSERVED_UPLOAD = False
# The private business breakdown stays null unless it is expressly authorized for upload.
OBSERVED_BUSINESS = False
PRIVATE_KEY = '_observed_activity_v1'       # local package only; never copied into the upload without consent
ANSWER = 'observed'                          # answers.json step of the scoped consent
KEYS = ('rev', 'multi_app', 'five', 'tool_minutes', 'tool_multi', 'peak_minutes', 'days', 'five_daily', 'apps',
        'robustness', 'business')
DAY_ROWS = ('Session overlap', 'Across apps', 'Five or more sessions', 'Tool activity in two or more sessions',
            'After your input (10+ active minutes)')
APPS = ('claude', 'codex', 'antigravity')               # Claude Code, Codex, Antigravity
# Session-reader provider families (raw_skeleton_v1 'provider'). Kimi counts as its own family (parity,
# 17.12); it has no slot in the three-slot `apps` of rev 1 and is never put under another slot.
FAMILIES = frozenset(('claude', 'codex', 'antigravity', 'gemini', 'kimi'))
MAX_DAY_MINUTES = 1500                                  # the longest local date (DST fall back plus margin)
LIMIT = ia.LIMIT
_business_rows = None


def _int(n, cap=LIMIT):
    return type(n) is int and 0 <= n <= cap


def _bp(n, d):
    """Basis points of n/d, rounded half up, in integers only."""
    return (20000 * n + d) // (2 * d)


def _bounds(state):
    """The 15 local midnights of the window, or None when the civil day boundaries are not certain."""
    from flow import resolve_tz
    zone = resolve_tz(state['window']['timezone'])[0]
    if zone is None:
        return None
    lo, hi = map(ia.stamp, state['scan_bounds'])
    day = datetime.fromtimestamp(lo, zone).date()
    bounds = [datetime.combine(day + timedelta(days=i), time(), zone).timestamp() for i in range(15)]
    if bounds[0] != lo or bounds[-1] != hi or any(b % 60 for b in bounds) or bounds != sorted(set(bounds)):
        return None
    return bounds


def remember_business(rows):
    """flow.py hands over the same task rows that built domain_slices (raw_skeleton.document)."""
    global _business_rows
    _business_rows = list(rows) if rows is not None else None


def business(rows, slices):
    """[change_only, takeover_only, both, any_after_claim, explicit_accept] over domain_slices.business groups, or None."""
    row = (slices or {}).get('business') if isinstance(slices, dict) else None
    if rows is None or not isinstance(row, dict):
        return None
    groups = [r for r in rows if r.get('domain') == 'business']
    if any(type(r.get('sent_back')) is not bool or not {'change', 'takeover', 'after_claim', 'accepted'} <= r.keys()
           for r in groups):
        return None
    out = [sum(bool(r['change']) and not r['takeover'] for r in groups),
           sum(bool(r['takeover']) and not r['change'] for r in groups),
           sum(bool(r['change']) and bool(r['takeover']) for r in groups),
           sum(bool(r['after_claim']) for r in groups),
           sum(bool(r['accepted']) for r in groups)]
    sent_back = row.get('sent_back') or {}
    if (len(groups) != row.get('tasks') or len(groups) != sent_back.get('d') or sum(out[:3]) != sent_back.get('n')
            or any(r['sent_back'] != (r['change'] or r['takeover']) for r in groups)):
        return None
    return out


def _groups(start, streams, gap=30):
    """input_activity.collect, keeping the time of the last merged input of each group."""
    rows = []
    for stream in streams:
        row = None
        last = None
        for t, kind in stream:
            if row is not None and t - last > gap * 60:
                row = None
            if kind == 0:
                if row is None or row[0]:
                    row = [set(), t, 0]
                    rows.append(row)
                row[1] = t
            elif kind == 1:
                row = None
            elif row is not None:
                row[0].add(int(t // 60))
                row[2] += int(kind == 3)
            last = t
    return rows


def build(state, ia_doc, labels=None, slices=None, rows=None):
    """The block, or None when it cannot be computed exactly (partial scan, uncertain day boundaries, any mismatch)."""
    if not ia.valid(ia_doc) or ia_doc['partial'] or ia_doc['weeks'] is None:
        return None
    bounds = _bounds(state)
    if bounds is None:
        return None
    start, streams, _ = ia.project(state)
    raw = state['raw_skeleton_v1']

    def date(ts):
        return bisect_right(bounds, ts) - 1

    sessions, tools, families = defaultdict(set), defaultdict(set), defaultdict(set)
    shifted, quarter = defaultdict(set), defaultdict(set)
    app_sessions = {app: Counter() for app in APPS}
    known = True
    for root, stream in enumerate(streams):
        family = raw[root].get('provider')
        active = {int(t // 60) for t, k in stream if k >= 2}
        if active and family not in FAMILIES:
            known = False
        for t, k in stream:
            if k < 2:
                continue
            m = int(t // 60)
            sessions[m].add(root)
            families[m].add(family)
            shifted[int((t - 30) // 60)].add(root)
            quarter[int(t // 15)].add(root)
            if k == 3:
                tools[m].add(root)
        if family in app_sessions:
            app_sessions[family].update(active)
    s = {m: len(v) for m, v in sessions.items()}
    occupied, overlap, total = len(s), sum(v > 1 for v in s.values()), sum(s.values())
    peak = max(s.values(), default=0)
    w = ia_doc['window']
    # Safeguard 3: both blocks from the identical stream, checked before emission.
    if (occupied, overlap, total, peak) != (w['occupied'], w['overlap'], w['session_minutes'], w['peak']):
        return None
    multi = {m for m in s if len(families[m] - {None}) >= 2} if known else None
    five = {m for m, v in s.items() if v >= 5}
    tool_minutes = {m for m, v in tools.items() if v}
    tool_multi = {m for m, v in tools.items() if len(v) >= 2}
    ov = {m for m, v in s.items() if v > 1}

    def dates(minutes):
        return {date(m * 60) for m in minutes}

    classified = ia_doc['classified']
    after = None
    if classified is not None:
        if labels is None:
            return None
        cstart, cstreams, _ = ia.project(state, labels)
        groups = _groups(cstart, cstreams)
        hist = Counter(len(g[0]) for g in groups)
        g30 = classified['g30']
        if ([[k, v] for k, v in sorted(hist.items())] != g30['hist'] or len(groups) != g30['starts']
                or sum(g[2] for g in groups) != g30['calls'] or sum(g[2] == 0 for g in groups) != g30['no_calls']):
            return None                 # same groups and the same tool attempts as the classified series, or nothing
        after = len({date(t) for minutes, t, _ in groups if len(minutes) >= 10})
    days = [len(dates(ov)), None if multi is None else len(dates(multi)), len(dates(five)), len(dates(tool_multi)), after]
    daily = Counter(date(m * 60) for m in five)
    counts = sorted(daily.get(i, 0) for i in range(14))
    per_date = Counter(date(m * 60) for m in s)
    per_date_ov = Counter(date(m * 60) for m in ov)
    drops = [_bp(overlap - per_date_ov[d], occupied - per_date[d]) for d in range(14) if occupied - per_date[d] > 0]
    robustness = None
    if drops and shifted and quarter:
        shift_ov = sum(len(v) > 1 for v in shifted.values())
        quarter_ov = sum(len(v) > 1 for v in quarter.values())
        robustness = [min(drops), max(drops), _bp(shift_ov, len(shifted)), _bp(quarter_ov, len(quarter)),
                      len({date(q * 15) for q, v in quarter.items() if len(v) >= 5}),
                      len({date(m * 60) for m, v in tools.items() if len(v) >= 5})]
    apps = None
    if known:
        apps = [[len(app_sessions[a]), sum(v > 1 for v in app_sessions[a].values())] for a in APPS]
    doc = dict(rev=1, multi_app=None if multi is None else len(multi), five=len(five), tool_minutes=len(tool_minutes),
               tool_multi=len(tool_multi), peak_minutes=sum(v == peak for v in s.values()) if peak else 0, days=days,
               five_daily=[counts[0], counts[6] + counts[7], counts[13]], apps=apps, robustness=robustness,
               business=business(rows, slices) if OBSERVED_BUSINESS else None)
    if not valid(doc, ia_doc, slices):
        raise ValueError('invalid observed activity')
    return doc


def valid(doc, ia_doc, slices=None):
    """Every bound of the design and safeguards 3–5. Day arrays use zero-based indexing, as in the safeguards."""
    if type(doc) is not dict or tuple(sorted(doc)) != tuple(sorted(KEYS)) or doc['rev'] != 1 or type(doc['rev']) is not int:
        return False
    if not ia.valid(ia_doc) or ia_doc['partial'] or ia_doc['weeks'] is None:
        return False
    w = ia_doc['window']
    U, P, S, h = w['occupied'], w['overlap'], w['session_minutes'], w['peak']
    multi, five, tm, tmul, pm = (doc[k] for k in ('multi_app', 'five', 'tool_minutes', 'tool_multi', 'peak_minutes'))
    if not (multi is None or _int(multi, P)) or not all(_int(x) for x in (five, tm, tmul, pm)):
        return False
    if not (five <= P <= U and tm <= U and tmul <= min(P, tm) and pm <= U and (pm > 0) == (U > 0)
            and (five > 0) == (h >= 5)):
        return False
    if (h >= 2 and pm > P) or (h >= 5 and pm > five) or S < U + P + 3 * five or S < h * pm:
        return False
    days = doc['days']
    if type(days) is not list or len(days) != 5:
        return False
    classified = ia_doc['classified']
    after = (None if classified is None else
             sum(v for k, v in classified['g30']['hist'] if k >= 10))
    counts = (P, multi, five, tmul, after)
    for d, n in zip(days, counts):
        if (d is None) != (n is None):
            return False
        if d is not None and (not _int(d, 14) or d > n or (d > 0) != (n > 0)):
            return False
    if any(d is not None and d > days[0] for d in days[1:4]):
        return False
    fd = doc['five_daily']
    if fd is not None:
        if type(fd) is not list or len(fd) != 3 or not all(_int(x, 2 * MAX_DAY_MINUTES) for x in fd):
            return False
        lo, mid2, hi = fd
        if not (lo <= hi <= MAX_DAY_MINUTES and 2 * lo <= mid2 <= 2 * hi and hi <= five <= days[2] * hi
                and (hi > 0) == (five > 0) and (lo > 0) == (days[2] == 14) and (mid2 > 0) == (days[2] >= 7)):
            return False
    apps = doc['apps']
    if apps is not None:
        if type(apps) is not list or len(apps) != len(APPS):
            return False
        for pair in apps:
            if type(pair) is not list or len(pair) != 2 or not all(_int(x) for x in pair):
                return False
            if pair[0] > U or pair[1] > min(pair[0], P):
                return False
    rb = doc['robustness']
    if rb is not None:
        if type(rb) is not list or len(rb) != 6 or not all(_int(x) for x in rb):
            return False
        dmin, dmax, shift, quarter, qfive, tfive = rb
        if not (dmin <= dmax <= 10000 and shift <= 10000 and quarter <= 10000 and qfive <= days[2]
                and tfive <= min(days[2], days[3])):
            return False
    bz = doc['business']
    if bz is not None:
        row = (slices or {}).get('business') if isinstance(slices, dict) else None
        if type(bz) is not list or len(bz) != 5 or not all(_int(x) for x in bz) or not isinstance(row, dict):
            return False
        sent, checked = ((row.get('sent_back') or {}).get(k) for k in ('n', 'd'))
        if (type(sent) is not int or type(checked) is not int or sum(bz[:3]) != sent or bz[3] > sent
                or bz[4] > min(checked, row.get('tasks') or 0)):
            return False
    return True


def digest(doc):
    """sha256 of the canonical JSON of one block: the scoped yes covers exactly these numbers."""
    import hashlib
    import json
    return hashlib.sha256(json.dumps(doc, sort_keys=True, separators=(',', ':')).encode('ascii')).hexdigest()


def approved(consent, doc):
    """True only for a recorded yes whose digest is the digest of this block; any change voids it."""
    return (isinstance(consent, dict) and consent.get('value') == 'yes' and isinstance(doc, dict)
            and consent.get('sha256') == digest(doc))


def consent_problems(obj, consent):
    """An upload file may carry the block only under a yes recorded for these exact numbers."""
    if isinstance(obj, dict) and KEY in obj and not OBSERVED_UPLOAD:
        return ['observed activity is not enabled for upload in this build']
    if isinstance(obj, dict) and KEY in obj and not approved(consent, obj[KEY]):
        return ['observed activity changed or was not approved; run observed-share again']
    return []


def attach(pkg, state, labels=None, consent=None):
    """Compute into the local package; copy into the upload root only under a yes for these exact numbers."""
    pkg.pop(KEY, None)
    pkg.pop(PRIVATE_KEY, None)
    try:
        doc = build(state, pkg.get('input_activity_v1'), labels, pkg.get('domain_slices'), _business_rows)
    except (LookupError, ValueError, TypeError, ArithmeticError, OSError, AttributeError, ImportError):
        doc = None
    finally:
        remember_business(None)         # one run's rows never reach another run
    if doc is None:
        return
    pkg[PRIVATE_KEY] = doc
    if OBSERVED_UPLOAD and approved(consent, doc):
        pkg[KEY] = doc


def _n(value):
    return 'not available' if value is None else f'{value:,}'


def describe(doc):
    """Every field, in words, exactly as it would be sent (preview, safeguard 1)."""
    days = doc['days']
    lines = [f'- {name}: {_n(d)} of 14 days' for name, d in zip(DAY_ROWS, days)]
    lines += [f'- Minutes with sessions from two or more apps: {_n(doc["multi_app"])}',
              f'- Minutes with five or more sessions: {_n(doc["five"])}',
              f'- Minutes with a tool attempt: {_n(doc["tool_minutes"])}; in two or more sessions: {_n(doc["tool_multi"])}',
              f'- Minutes at your peak session count: {_n(doc["peak_minutes"])}']
    fd = doc['five_daily']
    lines.append('- Five-session minutes per day (lowest, twice the median, highest): '
                 + ('not available' if fd is None else ', '.join(f'{x:,}' for x in fd)))
    apps = doc['apps']
    lines.append('- Per app, active and overlapping minutes (Claude Code, Codex, Antigravity): '
                 + ('not available' if apps is None else '; '.join(f'{a:,} and {b:,}' for a, b in apps)))
    rb = doc['robustness']
    lines.append('- Overlap share checks in basis points (drop one day lowest and highest, 30-second shift, '
                 '15-second bins) and days with five sessions in 15 seconds or five tool-active sessions: '
                 + ('not available' if rb is None else ', '.join(f'{x:,}' for x in rb)))
    bz = doc['business']
    lines.append('- Private business outcome counts (change request only, takeover only, both, after a "done" claim, '
                 'explicit acceptance): ' + ('not available' if bz is None else ', '.join(f'{x:,}' for x in bz)))
    return lines


CONSENT_TITLE = ('Optional: how often your sessions overlapped, in days (observed_activity_v1). Counts only: no dates, '
                 'names, text or file paths. Stored privately with your report; it is not added to any group comparison '
                 'without a separate choice. It includes the private business outcome counts below.')


def preview_lines(obj):
    """Lines for the exact preview of a file that carries the block."""
    doc = obj.get(KEY) if isinstance(obj, dict) else None
    if not isinstance(doc, dict):
        return []
    return ['Included because you said yes: ' + CONSENT_TITLE, *describe(doc),
            'To remove it, run observed-share no and preview again.']


def offer_lines(pkg, obj, consent=None):
    """Lines for a preview whose file does not carry the block although the run computed one."""
    doc = pkg.get(PRIVATE_KEY) if isinstance(pkg, dict) else None
    if not OBSERVED_UPLOAD or not isinstance(doc, dict) or (isinstance(obj, dict) and KEY in obj):
        return []
    void = (['An earlier yes covered different numbers, so it no longer applies.']
            if isinstance(consent, dict) and consent.get('value') == 'yes' else [])
    return [*void, 'Not included unless you say yes. ' + CONSENT_TITLE, *describe(doc),
            'To include exactly these numbers, ask the person; only on an explicit yes run observed-share yes, then '
            'preview again and use the new Preview ID. Without a yes nothing of this is sent.']


def set_choice(out, choice, flow, au_share):
    """observed-share yes|no: record the scoped answer and rebuild the upload file from the local package."""
    import json
    out = out.resolve()
    if flow.answered(out, 'offer') == 'yes':
        raise SystemExit('Upload consent is already recorded for the current file. Run answer offer no first, then '
                         'observed-share, then preview again. Nothing was sent.')
    pkg_file, share_file = out / 'diagnostic-package.json', out / 'diagnostic-share.json'
    local = flow._try_json(pkg_file)
    if isinstance(local, dict) and local.get('_local_only'):
        raise SystemExit(flow.UPLOAD_HOLD if local['_local_only'] == 'other' else flow.LOCAL_ONLY)
    pkg = local.get('_upload', local) if isinstance(local, dict) else None
    share = flow._try_json(share_file)
    if not isinstance(pkg, dict) or not isinstance(share, dict) or not au_share.is_extended(share):
        raise SystemExit('No results file to change. Run report first. Nothing was sent.')
    doc = pkg.get(PRIVATE_KEY)
    if choice == 'yes' and not OBSERVED_UPLOAD:
        raise SystemExit('Observed activity is not enabled for upload in this Checkup build. Nothing was sent.')
    if choice == 'yes' and not isinstance(doc, dict):
        raise SystemExit('Observed activity is not available for this run, so there is nothing to add. Nothing was sent.')
    answers = flow._try_json(out / flow.ANSWERS_FILE)
    answers = answers if isinstance(answers, dict) else {}
    answers[ANSWER] = {'value': choice, **({'sha256': digest(doc)} if choice == 'yes' else {})}
    if choice == 'yes':
        pkg[KEY] = doc
    else:
        pkg.pop(KEY, None)
    share = au_share.extended_payload(share, pkg)
    (out / flow.ANSWERS_FILE).write_text(json.dumps(answers, indent=1, ensure_ascii=False), encoding='utf-8')
    pkg_file.write_text(json.dumps(local, indent=1), encoding='utf-8')
    share_file.write_text(json.dumps(share, indent=1), encoding='utf-8')
    for name in ('share-checked.json', 'share-check.json', flow.SHARE_PREVIEW_FILE):
        (out / name).unlink(missing_ok=True)
    print(('Observed activity will be included. ' if choice == 'yes' else 'Observed activity will not be sent. ')
          + 'Run share-check --preview again and show the new preview before any upload.')
    return 0
