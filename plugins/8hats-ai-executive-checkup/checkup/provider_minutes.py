"""LLM vendor split of active agent session-minutes (provider-minutes-1). Detailed report only.

The minutes are exactly the unique (session, minute) pairs that make input_activity_v1.window.session_minutes: the same
streams (input_activity.project), the same window, exclusions and parallel sessions. Each activity point (an agent event
or a tool attempt) is attributed only from the model its own record names, or the model of its own turn, never from
the app that ran it (Claude Code may run a Kimi model; Paseo may run anything) and never carried over from another
reply, turn or step:

- Claude Code: the model of the assistant record (reply) the event or tool call is in;
- Codex: the model in the turn_context of the turn the record belongs to (one model for every event of the turn);
- Antigravity: the model of the planner step; Gemini CLI: the model of the reply;
- Kimi Code and Paseo timelines record no model: their points are unknown.

Per session-minute: two or more identified vendors count as mixed (even beside an unresolved point); exactly one, with
every point resolved, counts for that vendor; otherwise the minute is unknown. Placeholders, unmapped names and
synthetic replies are no evidence. «other» is kept for positively identified outside providers. Replies and turns are
never counted or added up: only minutes are. Mixed and unknown stay in the total, so the buckets sum to session_minutes.

Only fixed counters leave this module: no model names, ids, paths, dates or text. prepare keeps vendor codes, not model
names, in the local state (provider_marks_v1).
"""
import re
from collections import Counter

SCHEMA = 'provider-minutes-1'
KEY = 'provider_minutes_v1'
STATE_KEY = 'provider_marks_v1'
NAMED = ('openai', 'anthropic', 'google', 'moonshot')
VENDORS = NAMED + ('other',)
BUCKETS = VENDORS + ('mixed', 'unknown')
STATUSES = ('complete', 'partial', 'unsupported')
UNRESOLVED = 'unknown'
LIMIT = 100_000_000
# The same flags that make input_activity_v1 partial.
PARTIAL_FLAGS = ('history_errors', 'au_dropped_lines', 'partial_dates', 'clock_skew', 'incomplete_coverage', 'agent_limit')

_PREFIX = re.compile(r'^(?:models|anthropic|openai|google|moonshotai|x-ai|xai|qwen|deepseek-ai|mistralai|meta-llama|zai-org)/')
# Trusted families only, each with a delimiter after the family word. Kimi ids without the «kimi-» family are exact.
_RULES = (
    ('anthropic', re.compile(r'^claude-(?:opus|sonnet|haiku|fable|mythos|instant|\d)(?:$|[-.\d])')),
    ('openai', re.compile(r'^(?:gpt-\d|o[134](?:$|-)|codex-mini|chatgpt-\d)')),
    ('google', re.compile(r'^(?:gemini-(?:\d|pro|flash|ultra|exp)|gemma-\d)')),
    ('moonshot', re.compile(r'^(?:kimi-(?:k\d|for-coding|latest|thinking|dev)|k3\.1-pro(?:-highspeed)?$)')),
    # outside providers, positively identified: each keeps its own local code so two of them in one minute are mixed
    ('x-alibaba', re.compile(r'^(?:qwen|qwq)[-\d.]')),
    ('x-xai', re.compile(r'^grok-\d')),
    ('x-deepseek', re.compile(r'^deepseek-')),
    ('x-zhipu', re.compile(r'^glm-\d')),
    ('x-mistral', re.compile(r'^(?:mistral|codestral|devstral|magistral)-')),
    ('x-meta', re.compile(r'^llama-?\d')),
    ('x-minimax', re.compile(r'^minimax-')),
)
LOCAL_CODES = tuple(code for code, _ in _RULES)


def vendor(model):
    """The maker of a recorded model id as a fixed code, or None: no model call, a placeholder or an unmapped name."""
    if not isinstance(model, str):
        return None
    name = _PREFIX.sub('', model.strip().lower())
    return next((code for code, rule in _RULES if rule.match(name)), None)


def bucket_of(code):
    return code if code in NAMED else 'other'


def marks(counter):
    """[[instant in microseconds, [codes]], ...] of one session: the evidence of every in-window activity record, in
    vendor codes («unknown» for a record whose model is absent or unmapped). Records at one instant keep all codes."""
    out = []
    for key, models in sorted(((counter or {}).get('model_at') or {}).items()):
        codes = sorted({vendor(m) or UNRESOLVED for m in models})
        out.append([int(key), codes])
    return out


def stage(sessions):
    """For state.json at prepare: one list of marks per session, in the order of state['events']."""
    return [marks(s.get('setup_counter')) for s in sessions]


def split(streams, session_marks):
    """{bucket: minutes} over the unique (session, minute) pairs of the activity points (kind >= 2) of each stream."""
    counts = Counter({b: 0 for b in BUCKETS})
    for stream, points in zip(streams, session_marks):
        evidence = {int(k): set(codes) for k, codes in points}
        seen = {}
        for t, kind in stream:
            if kind < 2:
                continue
            codes = evidence.get(round(t * 1_000_000)) or {UNRESOLVED}     # no record of its own: no proof
            seen.setdefault(int(t // 60), set()).update(codes)
        for codes in seen.values():
            known = codes - {UNRESOLVED}
            counts['mixed' if len(known) > 1 else 'unknown' if UNRESOLVED in codes or not known
                   else bucket_of(next(iter(known)))] += 1
    return {b: counts[b] for b in BUCKETS}


def unsupported():
    return {'schema': SCHEMA, 'status': 'unsupported', 'session_minutes': None, 'minutes': None}


def build(state):
    session_marks = state.get(STATE_KEY)
    if not isinstance(session_marks, list) or len(session_marks) != len(state.get('events') or ()):
        return unsupported()            # prepared before provider-minutes-1, or not lined up: genuinely unavailable
    import input_activity
    try:
        _, streams, _ = input_activity.project(state)
        total = input_activity.full_window(streams)['session_minutes']
    except (LookupError, ValueError, TypeError, ArithmeticError, AttributeError):
        return unsupported()
    minutes = split(streams, session_marks)
    if sum(minutes.values()) != total:
        return unsupported()
    # Instrumented: minutes without proof stay in the total as unknown, and the status says the split is incomplete.
    partial = any(state.get(k) for k in PARTIAL_FLAGS) or minutes['unknown'] > 0
    doc = {'schema': SCHEMA, 'status': 'partial' if partial else 'complete', 'session_minutes': total, 'minutes': minutes}
    return doc if valid(doc) else unsupported()


def _num(n):
    return type(n) is int and 0 <= n <= LIMIT


def valid(doc, session_minutes=None):
    """The closed shape; with session_minutes (input_activity_v1.window), the total must match it too."""
    if type(doc) is not dict or set(doc) != {'schema', 'status', 'session_minutes', 'minutes'}:
        return False
    if doc['schema'] != SCHEMA or doc['status'] not in STATUSES:
        return False
    if doc['status'] == 'unsupported':
        return doc['session_minutes'] is None and doc['minutes'] is None
    m = doc['minutes']
    if not _num(doc['session_minutes']) or type(m) is not dict or set(m) != set(BUCKETS):
        return False
    if not all(_num(v) for v in m.values()) or sum(m.values()) != doc['session_minutes']:
        return False
    if doc['status'] == 'complete' and m['unknown']:
        return False
    return session_minutes is None or doc['session_minutes'] == session_minutes


def attach(pkg, state):
    """Local package only (the upload takes it only behind au_share.PROVIDER_MINUTES_UPLOAD)."""
    try:
        pkg[KEY] = build(state)
    except Exception:          # an optional block never stops the report
        pkg[KEY] = unsupported()


NAMES = {'openai': 'OpenAI', 'anthropic': 'Anthropic', 'google': 'Google', 'moonshot': 'Moonshot AI',
         'other': 'Other providers', 'mixed': 'More than one provider in the same minute', 'unknown': 'Not identified'}


def is_minor(bucket, minutes, total):
    """A provider with some minutes but under 0.5% of the total: no page names it (owner 28.12.2026). The block and the upload
    keep its exact minutes. Mixed and unknown minutes are no provider. The report kit has the same rule in data.minor_providers."""
    return bucket in VENDORS and 0 < minutes * 200 < total


def unnamed(names, minutes):
    """The buckets a list of names leaves out: the minor ones, and those with no minutes of their own while mixed and unknown
    minutes together are under 0.5% of the total. From 0.5% on such a provider may really have worked (Paseo and Kimi record no
    model). The second part never empties the list by itself. The kit has the same rule in data.unnamed_providers."""
    total = sum(minutes.values())
    minor = {b for b in VENDORS if is_minor(b, minutes[b], total)}
    if (minutes['mixed'] + minutes['unknown']) * 200 >= total:
        return minor
    absent = {b for b in VENDORS if not minutes[b]}
    rest = set(names) - minor
    return minor if rest and rest <= absent else minor | absent


def rows(doc):
    """[(bucket, name, minutes, percent with one decimal)] for the buckets to show, fixed order; None when not shown."""
    if not valid(doc) or doc['status'] == 'unsupported' or not doc['session_minutes']:
        return None
    total = doc['session_minutes']
    return [(b, NAMES[b], doc['minutes'][b], round(doc['minutes'][b] * 100 / total, 1))
            for b in BUCKETS if doc['minutes'][b] and not is_minor(b, doc['minutes'][b], total)]


def section_html(doc):
    """The Detailed-report section: one horizontal bar and a table of minutes and shares. No other wording."""
    from html import escape as esc
    lines = rows(doc)
    head = '<section class="provider-minutes" id="llm-providers"><h2>LLM providers</h2>'
    if lines is None:
        return head + '<p class="small">Not measured in this Checkup.</p></section>'
    bar = ''.join(f'<span class="pm-{b}" style="width:{p}%" title="{esc(n)}: {p}%"></span>' for b, n, _, p in lines)
    body = ''.join(f'<tr><th scope="row">{esc(n)}</th><td>{m:,}</td><td>{p}%</td></tr>' for _, n, m, p in lines)
    extra = ((' Some minutes have no recorded model.' if doc['minutes']['unknown']
              else ' History coverage in this window was partial.')
             if doc['status'] == 'partial' else '')
    if any(is_minor(b, n, doc['session_minutes']) for b, n in doc['minutes'].items()):
        extra += ' Providers under 0.5% are not listed.'
    note = ('Active AI agent minutes, counted once per chat and minute, by the maker of the model the history recorded.'
            + extra)
    return (head + f'<div class="pm-bar" role="img" aria-label="Share of active AI agent minutes by LLM provider">{bar}</div>'
            f'<table class="pm-table"><thead><tr><th scope="col">Provider</th><th scope="col">Minutes</th>'
            f'<th scope="col">Share</th></tr></thead><tbody>{body}</tbody>'
            f'<tfoot><tr><th scope="row">All</th><td>{doc["session_minutes"]:,}</td><td>100%</td></tr></tfoot></table>'
            f'<p class="small">{esc(note)}</p></section>')
