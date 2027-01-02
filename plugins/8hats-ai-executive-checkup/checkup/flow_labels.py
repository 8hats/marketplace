"""Calibration, label sampling, batch validation, and labeller model validation helpers extracted from flow.py."""
from collections import Counter, defaultdict
from pathlib import Path, PurePath
import datetime as dt
import hashlib
import json
import random


def _gold_ok(item, kind, claims):
    return hashlib.sha256(f"{item['salt']}|{kind}|{bool(claims)}".encode()).hexdigest() == item['answer']


def control_counts(GOLD_PER_BATCH, n_batches, pool_size):
    """Control lines per batch: up to GOLD_PER_BATCH, never more than the pool holds in all, spread evenly over the batches, so
    no item is shown twice in one run."""
    total = min(GOLD_PER_BATCH * n_batches, pool_size)
    return [(b + 1) * total // n_batches - b * total // n_batches for b in range(n_batches)] if n_batches else []


def calibration_result(CAL_PASS, HERE, _batch_problem, _gold_ok, _read_json, work, state):
    """Where the labelling check before the batches stands (spec v2 step 5a): None for a run prepared without one, else
    {'pending': file, 'problem': why, 'retry': 0|1} while a sample waits for its labels, or the counts of the sample that
    decided with 'passed' True or False (two failures)."""
    cal = state.get('calibration')
    if not cal:
        return None
    gold = _read_json(HERE / 'gold.json')['items']
    last = None
    for k, (name, key) in enumerate(zip(cal['files'], cal['keys'])):
        f = Path(work) / 'labels' / name
        lines = f.read_text(encoding='utf-8').splitlines() if f.exists() else []
        problem = _batch_problem(list(key), lines)
        if problem:
            return {'pending': name, 'problem': problem, 'retry': k}
        labels = {o['id']: o for o in map(json.loads, (x for x in lines if x.strip()))}
        pair = sum(1 for uid, i in key.items() if _gold_ok(gold[i], labels[uid]['kind'], labels[uid]['claims_done']))
        last = {'pair': pair, 'pair_of': len(key), 'retry': k,
                'passed': len(key) == 20 and pair >= CAL_PASS}
        if last['passed']:
            return last
    return last


def _label_item_limit(BATCH, MAX_LABEL_BATCHES, MAX_LABEL_ITEMS, ):
    return min(MAX_LABEL_ITEMS, MAX_LABEL_BATCHES * BATCH)


def _label_item_time(item, sessions):
    events = sessions[item['session']]['events']
    if 'event' in item:
        return events[item['event']][0]
    # A final-agent unit comes from the last nonblank assistant message.
    return next(t for t, role, text, _ in reversed(events) if role == 'agent' and text.strip())


def _item_position(item, sessions):
    """The event index an item stands for: its person turn, or the final agent text of a terminal unit."""
    if item.get('event') is not None:
        return item['event']
    events = sessions[item['session']]['events']
    return next(i for i in range(len(events) - 1, -1, -1) if events[i][1] == 'agent' and events[i][2].strip())


def _label_window(_label_sample, items, sessions, tz=None, seed=''):
    """The items to label and, when the cap is hit, each session's first labelled event (see _label_sample)."""
    selected, starts, _ = _label_sample(items, sessions, tz, seed)
    return selected, starts


def _label_sample(SAMPLE_UNIT_MAX, SAMPLING_METHOD, _h, _item_position, _label_item_limit, _label_item_time, local, items, sessions, tz=None, seed=''):
    """Choose the items to label.

    Under the cap every item is labelled (sampling 'all', starts None). Over it, the sample is stratified by the person's
    local calendar date, with an item quota per date proportional to its eligible items (largest remainder). The unit is
    a session-day: all eligible items of one session on one date (split into equal consecutive segments of at most
    SAMPLE_UNIT_MAX items when longer, before the draw). Each date d with K_d session-days chooses
    k_d = max(2, round(quota_d / mean session-day size)), at most K_d, up front, draws them by simple random sampling
    without replacement in an order seeded from the run, and labels them fully, so every session-day of d has inclusion
    probability exactly k_d / K_d; a date with one session-day takes it with certainty.
    benchmark_daily.window_outcomes weights by K_d / k_d. The cap is a target: the overshoot is small and recorded. Each
    chosen session-day also labels the next eligible item of its session (its closer), which carries the outcome of its
    last task. Never newest-first. Returns (selected items in chronological order, per-session first labelled event or
    None, the sampling record kept in state)."""
    limit = _label_item_limit()
    zone = tz or dt.timezone.utc
    day_of = lambda item: local(_label_item_time(item, sessions), zone).date()
    per_day = Counter(day_of(item) for item in items)
    record = {'method': 'all', 'eligible_n': len(items), 'labelled_n': len(items), 'cap': limit,
              'days': [{'date': day.isoformat(), 'eligible': n, 'labelled': n} for day, n in sorted(per_day.items())],
              'clusters': []}
    if len(items) <= limit:
        return items, None, record
    ordered = sorted(items, key=lambda item: (item['session'], _item_position(item, sessions)))
    units, by_session = {}, defaultdict(list)
    for item in ordered:
        units.setdefault((item['session'], day_of(item)), {'session': item['session'], 'day': day_of(item),
                                                           'items': []})['items'].append(item)
        by_session[item['session']].append(item)
    successor = {}
    for row in by_session.values():
        for before, after in zip(row, row[1:]):
            successor[before['id']] = after
    # A session-day longer than SAMPLE_UNIT_MAX items is split, before the draw, into equal consecutive segments, so one
    # long session cannot take the whole cap (the overshoot stays small) and the probabilities stay fixed.
    clusters = []
    for unit in units.values():
        parts = -(-len(unit['items']) // SAMPLE_UNIT_MAX)
        size = -(-len(unit['items']) // parts)
        clusters += [dict(unit, items=unit['items'][k:k + size]) for k in range(0, len(unit['items']), size)]
    for cluster in clusters:
        cluster['closer'] = successor.get(cluster['items'][-1]['id'])
    days = sorted(per_day)
    # Largest-remainder quotas over the cap, proportional to each date's eligible items.
    shares = {day: limit * per_day[day] / len(items) for day in days}
    quota = {day: int(shares[day]) for day in days}
    for day in sorted(days, key=lambda day: (-(shares[day] - quota[day]), day))[:limit - sum(quota.values())]:
        quota[day] += 1
    rng = random.Random(_h(SAMPLING_METHOD, seed, len(items)))
    pools = {day: [c for c in clusters if c['day'] == day] for day in days}
    draws = {}
    for day in days:
        size = per_day[day] / len(pools[day])
        draws[day] = min(len(pools[day]), max(2, round(quota[day] / size)))
        for cluster in rng.sample(pools[day], draws[day]):
            cluster['selected'] = True
    chosen = set()
    for cluster in clusters:
        if cluster.get('selected'):
            chosen.update(item['id'] for item in cluster['items'])
            if cluster['closer'] is not None:
                chosen.add(cluster['closer']['id'])
    if len(chosen) >= len(items):     # every session-day drawn (at most two per date): nothing was sampled out
        return items, None, record
    selected = [item for item in items if item['id'] in chosen]
    selected.sort(key=lambda item: _label_item_time(item, sessions))
    starts = [len(session['events']) for session in sessions]
    for item in selected:
        starts[item['session']] = min(starts[item['session']], _item_position(item, sessions))
    labelled = Counter(day_of(item) for item in selected)
    record.update(method=SAMPLING_METHOD, labelled_n=len(selected), overshoot=max(0, len(selected) - limit),
                  days=[{'date': day.isoformat(), 'eligible': per_day[day], 'labelled': labelled[day],
                         'units': len(pools[day]), 'drawn': draws[day]} for day in days],
                  clusters=[{'date': c['day'].isoformat(), 'session': c['session'],
                             'first': _item_position(c['items'][0], sessions),
                             'last': _item_position(c['items'][-1], sessions),
                             'n': len(c['items']), 'selected': bool(c.get('selected')),
                             'pi': round(draws[c['day']] / len(pools[c['day']]), 6)} for c in clusters])
    return selected, starts, record


def _batch_problem(_n, d, want, lines):
    """Why a label file does not match its batch exactly (spec v2 section 5), or None: one valid JSON label per line, the
    batch's ids in the batch's order, no other line."""
    rows = [x.strip() for x in lines if x.strip()]
    bad = dups = 0
    ids = []
    for line in rows:
        try:
            o = json.loads(line)
        except ValueError:
            bad += 1
            continue
        if not d.valid_label(o):
            bad += 1
            continue
        dups += o['id'] in ids
        ids.append(o['id'])
    if not rows:
        return 'no labels yet'
    reasons = []
    if bad:
        reasons.append(f'{_n(bad, "line is", "lines are")} not a valid label (prose, broken JSON, a missing field or a '
                       'contradiction with CLASSIFY.md)')
    if dups:
        reasons.append(f'{_n(dups, "id")} labelled twice')
    extra = [i for i in ids if i not in want]
    if extra:
        reasons.append(f'{_n(len(set(extra)), "id")} not in this batch')
    miss = [i for i in want if i not in ids]
    if miss:
        reasons.append(f'{_n(len(miss), "line")} of the batch not labelled')
    if not reasons and ids != want:
        reasons.append('the labels are not in the order of the batch')
    return '; '.join(reasons) or None


def load_labels(_batch_problem, work, state):
    """id -> label for every batch whose label file matches it exactly; and per-batch problems (name -> reason)."""
    labels, problems = {}, {}
    for name in state['batches']:
        units = work / 'units' / name
        if not units.exists():                # a lost batch must not pass as labelled
            problems[name] = (f'the batch file units/{name} is missing, so its lines cannot be labelled: delete this work folder '
                              'and run prepare again')
            continue
        want = [json.loads(x)['id'] for x in units.read_text(encoding='utf-8').splitlines() if x.strip()]
        f = work / 'labels' / name
        lines = f.read_text(encoding='utf-8').splitlines() if f.exists() else []
        problem = _batch_problem(want, lines)
        if problem:
            problems[name] = problem
            continue
        labels.update({o['id']: o for o in map(json.loads, (x for x in lines if x.strip()))})
    return labels, problems


def _labeller_line(work):
    f = work / 'labels' / 'LABELLER.txt'
    text = f.read_text(encoding='utf-8').strip() if f.exists() else ''
    return text.splitlines()[0].strip() if text else ''


def _wire_model(KIMI_MODELS, WIRE_MODEL_RE, _LABELLER_PRODUCT_CODES, _reg, tok):
    if _reg is not None and _reg.load() is not None:
        return _reg.wire_model_allowed(tok)
    if not isinstance(tok, str) or not tok.isascii() or any(ch.isspace() for ch in tok):
        return False
    low = tok.lower()
    return (2 <= len(low) <= 64 and low not in _LABELLER_PRODUCT_CODES and low != 'other'
            and (low in KIMI_MODELS or bool(WIRE_MODEL_RE.fullmatch(low))))


def labeller_problem(ANY_MODEL_RE, KIMI_MODELS, KIMI_WORKER_HINT, LABELLER_RE, LABELLER_UNAVAILABLE, LABEL_MODELS, MODELS, MODEL_RE, WORKER_MODELS, _LABELLER_NON_MODEL_WORDS, _LABELLER_PRODUCT_CODES, _LABELLER_SECRET_PREFIXES, _wire_model, labeller_codes, line):
    """None when the line names an allowed worker model, else why not (one short phrase)."""
    raw = (line or '').strip()
    if not raw or not LABELLER_RE.fullmatch(raw) or any(bad in raw for bad in ('/', '\\', '..', '://')):
        return 'missing or invalid (one line: your product and the worker model)'
    if raw.lower() == LABELLER_UNAVAILABLE:
        return 'marks the worker model as unavailable'
    parts = [p.lower() for p in raw.split()]
    if any(p.startswith(_LABELLER_SECRET_PREFIXES) for p in parts):
        return 'missing or invalid (one line: your product and the worker model)'
    product, _ = labeller_codes(raw)
    ids = [x.lower() for x in MODEL_RE.findall(raw)]
    want = WORKER_MODELS.get(product)
    kimi = [i for i in ids if i in KIMI_MODELS]
    if kimi and any(i not in _LABELLER_PRODUCT_CODES and (i in MODELS and i not in KIMI_MODELS or i in LABEL_MODELS or i.startswith(('claude-', 'gpt-', 'gemini-')))
                    for i in ids):
        return 'names a Kimi model id and another model id; name only the one worker model that labels'
    if product == 'kimi-code' and not kimi:
        return 'names no Kimi worker model id (k3.1-pro, kimi-for-coding, …); the labelling needs it, not the parent model'
    if product == 'claude-code' and kimi:
        return None                                      # Claude Code on a Kimi Code subscription: the named Kimi worker
    if product == 'codex' and any(i.startswith(('claude-', 'gemini-')) for i in ids):
        return 'names a non-Codex model id alongside Codex; name only the one Codex model that labels'
    if product == 'codex' and len({i for i in ids if i.startswith(want) and _wire_model(i)}) > 1:
        return 'names two Codex model ids; name only the one Codex model that labels'
    if want and not any(i.startswith(want) and (product != 'codex' or _wire_model(i)) for i in ids):
        if product == 'codex':
            return 'names no Codex GPT/o-series model (such as gpt-6.2-sol or gpt-6.3-astra)'
        if product == 'claude-code':
            return f'names no Sonnet worker model ({KIMI_WORKER_HINT}); the labelling needs it, not the parent model'
        return f'names no {want[0]} worker model; the labelling needs it, not the parent model'
    if not want and not any(ANY_MODEL_RE.fullmatch(p) and any('a' <= c <= 'z' for c in p)
                            and p.rstrip('._-') not in _LABELLER_NON_MODEL_WORDS
                            for p in parts):
        return 'names no valid model id'
    return None


def labeller_unavailable(LABELLER_UNAVAILABLE, _labeller_line, work):
    return _labeller_line(work).lower() == LABELLER_UNAVAILABLE


def labeller(_labeller_line, labeller_problem, work):
    s = _labeller_line(work)
    return s if labeller_problem(s) is None else None


def labeller_codes(KIMI_MODELS, KIMI_WIRE_HOLD, MODELS, MODEL_RE, PRODUCTS, _wire_model, text):
    """Free text from LABELLER.txt → fixed codes for the share file: a product from a short list and a model id that
    matches a model-name pattern; anything else becomes «other»."""
    tokens = [x.lower() for x in MODEL_RE.findall(text or '')]
    model = next((x for x in tokens if _wire_model(x)), 'other')
    prod_text = ' '.join(x for x in tokens if not _wire_model(x))
    product = next((code for key, code in PRODUCTS if key in prod_text), None)
    if product is None:
        product = ('claude-code' if model.startswith('claude-') else
                   'kimi-code' if model in KIMI_MODELS else
                   'gemini-cli' if model.startswith('gemini-') else 'other')
    # Product detection accepts future model families, but the exported ID must
    # not copy arbitrary user-supplied suffixes from the labeller line.
    known = model in MODELS or model in ('gemini-5-ultra', 'claude-sonnet-6-0', 'o3-mini')
    return product, model if known and model not in KIMI_WIRE_HOLD else 'other'
