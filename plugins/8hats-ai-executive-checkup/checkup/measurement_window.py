"""Explicit measurement bounds shared by the CLI, log readers and share file."""
from bisect import bisect_right
from collections import Counter
import datetime as dt
import re

UTC = dt.timezone.utc
_TIMESTAMP = re.compile(r'[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}'
                        r'(?::[0-9]{2}(?:\.[0-9]{1,6})?)?(?:Z|[+-](?:[01][0-9]|2[0-3]):[0-5][0-9])')


def parse_timestamp(value):
    if not isinstance(value, str) or not _TIMESTAMP.fullmatch(value):
        raise ValueError('Expected an ISO8601 timestamp with Z or an explicit ±HH:MM offset.')
    try:
        return dt.datetime.fromisoformat(value.replace('Z', '+00:00')).astimezone(UTC)
    except (ValueError, OverflowError):
        raise ValueError('Invalid ISO8601 timestamp.') from None


class _SubmicrosecondTimestamp(dt.datetime):
    """A floored event timestamp with a nonzero submicrosecond remainder."""


# An aware clock fraction is followed by Z or the start of its numeric offset.
_EVENT_FRACTION = re.compile(r'[.,]([0-9]+)(?=Z$|[+-])')


def event_timestamp(value):
    """Parse an aware provider timestamp, including compact offsets and nanoseconds."""
    if not isinstance(value, str):
        return None
    try:
        stamp = dt.datetime.fromisoformat(value.replace('Z', '+00:00'))
        if stamp.tzinfo is None:
            return None
        stamp = stamp.astimezone(UTC)
    except (ValueError, OverflowError):
        return None
    fraction = _EVENT_FRACTION.search(value)
    if fraction and fraction[1][6:].strip('0'):
        return _SubmicrosecondTimestamp(stamp.year, stamp.month, stamp.day,
                                        stamp.hour, stamp.minute, stamp.second,
                                        stamp.microsecond, tzinfo=UTC)
    return stamp


def after_bound(stamp, bound):
    # At a tie the nonzero remainder puts the event after the bound.
    return stamp > bound or (stamp == bound and isinstance(stamp, _SubmicrosecondTimestamp))


def utc_text(value):
    return value.isoformat().replace('+00:00', 'Z')


class MeasurementWindow:
    def __init__(self, since, until=None):
        self.half_open = False
        self.since = parse_timestamp(since)
        self.until = parse_timestamp(until) if until is not None else dt.datetime.now(UTC)
        if self.until <= self.since:
            raise ValueError('--until must be later than --since.')

    def before(self, stamp):
        return stamp < self.since if self.half_open else not after_bound(stamp, self.since)

    def after(self, stamp):
        return stamp >= self.until if self.half_open else after_bound(stamp, self.until)

    def contains(self, stamp):
        return stamp is not None and not self.before(stamp) and not self.after(stamp)

    def wire(self):
        return {'since': utc_text(self.since), 'until': utc_text(self.until)}


class EventWindow:
    """Track attribution gaps within one source session."""
    def __init__(self, window):
        self.window = window
        self.before = self.inside = self.after = self.undated = False

    def observe(self, stamp):
        if stamp is None:
            self.undated = True
        elif self.before_window(stamp):
            self.before = True
        elif self.window.after(stamp):
            self.after = True
        else:
            self.inside = True

    def before_window(self, stamp):
        return stamp is not None and self.window.before(stamp)

    def contains(self, stamp):
        return self.window.contains(stamp)

    @property
    def incomplete(self):
        return self.inside and (self.undated or self.before or self.after)


def action_minutes(rows):
    return {int(stamp // 60) for stamp, role in rows if role == 'agent'}


def night_minutes(minutes, humans, wall):
    night = {minute for minute in minutes if wall(minute * 60).hour < 6}
    attended = 0
    for minute in night:
        t = minute * 60
        i = bisect_right(humans, t - 1800)
        attended += i < len(humans) and humans[i] < t + 60
    return len(night) - attended, attended


# Canonical author-dependent readings need complete authorship. A separate local estimate needs this share of
# person-role turns with a known author: unknown authors are not counted as human turns but guard overnight minutes,
# so the estimate is a lower bound. It is never written into canonical, benchmark or share fields.
AUTHOR_COVERAGE_MIN_PCT = 80


# Roles of person-role turns: a confirmed or labelled person, a labelled agent or automated author, an unresolved author.
AUTHOR_ROLES = ('person', 'nonhuman', 'unknown')
# Roles that may be the person and so guard overnight minutes.
MAYBE_HUMAN = ('person', 'unknown')


def author_coverage(roles):
    """Count person-role turns by author state; known authors include labelled agents (every turn counts)."""
    counts = Counter(roles)
    known, unknown = counts['person'] + counts['nonhuman'], counts['unknown']
    return counts['person'], known, unknown, 100 * known >= AUTHOR_COVERAGE_MIN_PCT * (known + unknown)


def author_status(estimate, known, unknown, covered):
    """Local estimate of one author-dependent reading over its own population; the canonical field stays null."""
    usable = bool(unknown) and covered and estimate is not None
    return {'status': 'exact' if not unknown else 'estimate' if usable else 'unavailable',
            'known_pct': coverage_pct(known, unknown), 'estimate': estimate if usable else None}


def coverage_pct(known, unknown):
    return round(100 * known / (known + unknown), 1) if known + unknown else None


def night_roles(roots, lookback=()):
    """The author population of the overnight guard: window turns of every root plus the lookback."""
    return [role for rows in roots for _, role in rows if role != 'agent'] + [role for _, role in lookback]


def concurrency(roots, wall, *, overnight_known, lookback=(), estimate=False):
    counts = Counter(minute for rows in roots for minute in action_minutes(rows))
    parallel = sum(count >= 2 for count in counts.values())
    order = {'person': 0, 'unknown': 1, 'nonhuman': 1, 'agent': 2}
    stream = sorted((stamp, order[role], index, role) for index, rows in enumerate(roots)
                    for stamp, role in rows)
    seed = last = longest = None
    roots_seen = set()
    for stamp, _, root, role in stream:
        action = role == 'agent'
        if not action or (last is not None and stamp - last > 1800):
            seed = stamp if role == 'person' else None
            last = seed
            roots_seen.clear()
        if action and seed is not None:
            last = stamp
            roots_seen.add(root)
            if len(roots_seen) >= 2 and stamp > seed:
                longest = max(longest or 0, stamp - seed)
    *_, unknown, covered = author_coverage(night_roles(roots, lookback))
    # Canonical minutes need complete authorship; the local estimate (estimate=True) needs the coverage minimum.
    if overnight_known and (covered if estimate else not unknown):
        # An unknown author may be the person, so it attends its minutes: the estimate stays a lower bound.
        humans = sorted([t for t, _, _, r in stream if r in MAYBE_HUMAN] + [t for t, r in lookback if r in MAYBE_HUMAN])
        unattended, attended = night_minutes(counts, humans, wall)
    else:
        unattended = attended = None
    return {'active_minutes_union': len(counts), 'active_minutes_ge2_sessions': parallel,
            'parallel_share_pct': round(100 * parallel / len(counts), 1) if counts else None,
            'peak_concurrent_sessions': max(counts.values(), default=0),
            'overnight_autonomous_minutes': unattended, 'overnight_attended_minutes': attended,
            'longest_hands_off_system_min': round(longest / 60, 1) if longest is not None else None}


# Anomalies the readers absorb are counted here and never turn a run partial. A closed map of counts, local files only.
WARNING_KEYS = ('clock_skew_sessions', 'boundary_sessions', 'unreadable_files', 'unreadable_folders',
                'partly_read_files', 'dropped_lines', 'truncated_tail_lines')


def scan_warnings(stats):
    """The closed warnings map (counts only) from a read's stats."""
    return {key: int(stats.get(key) or 0) for key in WARNING_KEYS}


def lost_stores(history_errors, sessions):
    """Providers with read errors and not one session read: their whole history is missing (real loss)."""
    read = {s['provider'] for s in sessions}
    return sorted(p for p in (history_errors or ()) if p not in read)


def scan_loss(state):
    """A number would be wrong: a cut day window or a whole unreadable store. Clock skew, a session crossing the window
    edge, one skipped file or line are warnings (scan_warnings), not loss. States written before 17.12 carry no
    lost_stores: any history error counts as loss there, as it did."""
    stores = state.get('lost_stores', state.get('history_errors'))
    return bool(state.get('partial_dates') or stores)


# 7.25: the local report names, per harness, how many history files it could not read. Closed names,
# counts only: never a path, file name or session id. Local package only (no accepted share field carries it).
HARNESS_NAMES = {'claude': 'Claude Code', 'codex': 'Codex', 'antigravity': 'Antigravity', 'gemini': 'Gemini CLI',
                 'kimi': 'Kimi Code', 'other': 'Other AI agents in Paseo'}


def unreadable_by_harness(stats):
    """{provider: {'unreadable': n, 'partial': m}} for closed providers with a nonzero count."""
    out = {}
    for provider, row in sorted((stats.get('unreadable_by_harness') or {}).items()):
        if provider not in HARNESS_NAMES or not isinstance(row, dict):
            continue
        counts = {key: int(row.get(key) or 0) for key in ('unreadable', 'partial')}
        if any(counts.values()):
            out[provider] = counts
    return out


def unreadable_lines(by_harness):
    """One line per harness, e.g. 'Antigravity: 2 files unreadable', 'Kimi Code: 1 file read in part'."""
    lines = []
    for provider, row in sorted((by_harness or {}).items()):
        if provider not in HARNESS_NAMES or not isinstance(row, dict):
            continue
        parts = []
        n, m = row.get('unreadable') or 0, row.get('partial') or 0
        if type(n) is int and n > 0:
            parts.append(f'{n:,} {"file" if n == 1 else "files"} unreadable')
        if type(m) is int and m > 0:
            parts.append(f'{m:,} {"file" if m == 1 else "files"} read in part')
        if parts:
            lines.append(f'{HARNESS_NAMES[provider]}: {", ".join(parts)}')
    return lines
