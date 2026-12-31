// Decides from facts what one watched target looks like and which incident record follows. Pure: no clock,
// no files, no network. Every time is a number of milliseconds, and `now` is a parameter. The records
// follow contract/incident-contract-v1.md.
//
// A "feed" is what is known about one kind of check:
//   good_at    last complete, authorized answer (null: none yet)
//   failed_at  last failed or incomplete check
//   lost_at    when its live subscription ended, if it has one: the first or the latest time, see feedTimes
//   service_time  the room service's clock in that answer. Ages of messages and requests use only this clock.
import { isDeepStrictEqual } from 'node:util';
import { HANDOVER_FAILED, NOT_RECEIVING, REMOTE_DELIVERY } from './incidents.mjs';
import { renewalWindowMs } from './renewal.mjs';

const SECOND = 1000, MINUTE = 60 * SECOND, HOUR = 60 * MINUTE;
export const LIMITS = {
  feed: 3 * MINUTE, offline: 10 * MINUTE, noOffer: 10 * MINUTE, overdue: 30 * MINUTE, overdueWhileWorking: 2 * HOUR,
  unknown: 30 * MINUTE, seatStatus: 120 * SECOND, noPoll: 10 * MINUTE, clear: 10 * MINUTE,
  // Tries are at most five minutes apart, so by then more than twenty have failed, and 22 hours are left to act.
  noRenewal: 2 * HOUR,
};
const OVERDUE = 'remote.acknowledgement_overdue', REMOVED = 'remote.seat_removed', REPLACED = 'remote.seat_replaced';
const FEEDS = { 'remote.roster_unknown': 'roster', 'remote.presence_unknown': 'presence', 'remote.receipts_unknown': 'receipts' };
const POLLING = 'local.polling_stopped', STOPPED = 'local.seat_stopped', FULL = 'local.inbox_full';
/** The kind `not-receiving` is the nearest that the contract has: the seat still receives, but only until its credential expires. */
export const RENEWAL = 'local.renewal_overdue';
/** The agent's model or app refuses its wakes. The messages wait for the next try, so this ends when the agent works again. */
export const WAKE_REFUSED = 'local.wake_refused';

const iso = at => (at === null ? null : new Date(at).toISOString());
const later = (...times) => Math.max(...times.map(at => at ?? -Infinity));
const earliest = times => (times.length ? Math.min(...times) : null);
/** Each feed expires on its own: after 3 minutes, or at once when its subscription ends. */
const isCurrent = (feed, now) => feed.good_at !== null && Math.abs(now - feed.good_at) < LIMITS.feed && !(feed.lost_at > feed.good_at);
/** A time of the room service on this computer's clock. */
const local = (feed, at) => feed.good_at - (feed.service_time - at);
/** Room and seat names come from other people. A card takes one line of at most 200 characters. */
const cardText = name => [...String(name ?? '').replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').trim()].slice(0, 200).join('') || null;
/** Receipts that are withheld on purpose are not a failed feed. Any other state of access is. */
const sharesReceipts = ({ receipts }) => !['withheld', 'unsupported'].includes(receipts.access);

/**
 * Since when this process has watched without a gap. Pass the result as `awake_since` in every set of
 * facts. A pause of more than two intervals (sleep, boot) or a clock that went back starts it again, so
 * time that nobody watched never counts as a failure or as recovery.
 */
export const awakeSince = ({ awake_since, last_tick, tick_interval_s }, now) => (now < last_tick || now - last_tick > 2 * tick_interval_s * SECOND ? now : awake_since);

/**
 * For each feed that is needed now: since when it has been needed, and since when it has been unknown (null: it is known).
 * Call it on every tick, also while nothing is watched, and pass the result as `feed_times` in the facts. `saved` is its
 * last result. At the start of the process that is `evidence.feeds` of the target's open record, or null.
 *
 * A feed is unknown from its expiry or from the first loss after its last good answer, whichever came first. That
 * time stays until the next good answer: a subscription that keeps ending must not put off the alert.
 */
export function feedTimes(saved, facts, now) {
  const kind = KINDS[facts.kind], needed = kind.watched(facts) && !facts.retired ? kind.feeds(facts, now) : {};
  return Object.fromEntries(Object.entries(needed).map(([name, feed]) => {
    const old = saved?.[name], required_since = Math.min(old?.required_since ?? now, now); // min: the clock may have gone back
    if (isCurrent(feed, now)) return [name, { required_since, unknown_since: null }];
    const answered = feed.good_at > old?.unknown_since && feed.good_at <= now; // known again for a while between two ticks
    const ended = feed.good_at === null ? required_since : Math.min(feed.good_at + LIMITS.feed, feed.lost_at > feed.good_at ? feed.lost_at : Infinity);
    return [name, { required_since, unknown_since: Math.min(answered ? ended : old?.unknown_since ?? ended, now) }];
  }));
}

/**
 * What is known now about a watched membership. Codes only: the texts belong to the display.
 * facts: { tracked, roster: {…feed, state: active|removed, replacement}, presence: {…feed, last_request_at, grace_over},
 *   receipts: {…feed, access, messages: [{ id, sent_at, offered, acknowledged, replied }]} }
 */
export function remoteView(facts, now) {
  if (!facts.tracked) return { selected: false };
  const { roster, presence, receipts } = facts, shared = sharesReceipts(facts), visible = shared && isCurrent(receipts, now);
  const seat = !isCurrent(roster, now) ? 'unknown' : roster.state === 'removed' ? 'removed' : roster.replacement ? 'maybe_replaced' : 'active';
  const presenceCode = () => {
    if (!isCurrent(presence, now)) return 'unknown';
    if (presence.last_request_at === null) return presence.grace_over ? 'never_seen_offline' : 'never_seen';
    return presence.service_time - presence.last_request_at < LIMITS.offline ? 'recent' : 'offline';
  };
  const messageCode = row => {
    if (!visible) return null;
    if (row.acknowledged) return 'acknowledged';
    if (row.offered) return 'offered';
    return receipts.service_time - row.sent_at >= LIMITS.noOffer ? 'no_offer' : 'sent';
  };
  const open = receipts.messages.filter(row => !row.acknowledged);
  return {
    selected: true, seat, presence: presenceCode(), receipts: shared ? (visible ? 'per_message' : 'unknown') : receipts.access,
    // A removed membership receives nothing, so its count would say nothing.
    waiting: visible && seat !== 'removed' ? { count: open.length, oldest_sent_at: earliest(open.map(row => local(receipts, row.sent_at))) } : null,
    messages: receipts.messages.map(row => ({ id: row.id, state: messageCode(row), replied: row.replied })),
  };
}

// A judge returns, for one kind of record:
//   faults     what is wrong now: { code, since, eligible_at, moves }. `moves`: eligible_at is worked out anew each time
//   proof      for a cause that is no fault now: recovered, lost (the evidence is out of reach) or null (not proven)
//   messages   the affected messages, each `waiting`, `done` or `lost`
function messageFaults(messages, delay) {
  return [...new Set(messages.map(item => item.code))].flatMap(code => {
    const since = earliest(messages.filter(item => item.code === code && item.state === 'waiting').map(item => item.at));
    return since === null ? [] : [{ code, since, eligible_at: delay === null ? null : since + delay, moves: true }];
  });
}
function messageProof(messages, code) {
  const states = messages.filter(item => item.code === code).map(item => item.state);
  return states.includes('lost') ? 'lost' : 'recovered';
}

/** A removed membership is asked about nothing else, and withheld receipts are not asked for. */
const remoteFeeds = (facts, now) => ({
  roster: facts.roster,
  ...(remoteView(facts, now).seat !== 'removed' && { presence: facts.presence, ...(sharesReceipts(facts) && { receipts: facts.receipts }) }),
});
/** Receipts that we may no longer see leave no detail behind, only the fact that some were lost. */
const visibleMessages = ({ receipts }, messages) => (messages.length === 0 || (receipts && sharesReceipts({ receipts })) ? messages : [{ id: null, code: OVERDUE, at: null, state: 'lost' }]);

/** facts: those of remoteView, and seat_status: { at, value: working|asleep|needs_person, conflict } or null. */
function judgeRemote(facts, now, saved) {
  const { presence, receipts, seat_status: status } = facts, view = remoteView(facts, now), shared = sharesReceipts(facts);
  let { messages } = saved;
  if (view.receipts === 'per_message') {
    const rows = new Map(receipts.messages.map(row => [row.id, row])), known = new Set(messages.map(item => item.id));
    // A missing row proves nothing: the message may have left the seven days that the service shows.
    messages = messages.map(item => ({ ...item, state: !rows.has(item.id) ? 'lost' : rows.get(item.id).acknowledged ? 'done' : 'waiting' }));
    for (const row of view.waiting ? receipts.messages : []) {
      if (!row.acknowledged && !known.has(row.id) && receipts.service_time - row.sent_at >= LIMITS.overdue) messages.push({ id: row.id, code: OVERDUE, at: local(receipts, row.sent_at), state: 'waiting' });
    }
  }
  // Only a fresh status without a contradiction moves the alert, and only for waiting messages.
  const reported = status && !status.conflict && Math.abs(now - status.at) < LIMITS.seatStatus ? status.value : null;
  const delay = reported === 'asleep' ? null : reported === 'working' ? LIMITS.overdueWhileWorking : LIMITS.overdue;
  const faults = messageFaults(messages, delay);
  if (view.seat === 'removed') faults.push({ code: REMOVED, since: now, eligible_at: now });
  if (view.seat === 'maybe_replaced' && (view.waiting?.count > 0 || saved.causes[REPLACED])) faults.push({ code: REPLACED, since: now, eligible_at: now });
  for (const [code, name] of Object.entries(FEEDS)) {
    const times = facts.feed_times[name];
    if (!times || times.unknown_since === null) continue;
    const since = later(facts.awake_since, times.required_since, times.unknown_since);
    if (now - since >= LIMITS.unknown) faults.push({ code, since, eligible_at: since + LIMITS.unknown });
  }
  return {
    faults, messages, accessChanged: !shared,
    proof(code, cause) {
      if (code === OVERDUE) return messageProof(messages, code);
      if (code in FEEDS) return FEEDS[code] === 'receipts' && !shared ? 'lost' : isCurrent(facts[FEEDS[code]], now) ? 'recovered' : cause.proof;
      // A seat that is back must also stay: one request and then silence proves nothing, so it takes the proof away.
      if (view.seat === 'active' && !['recent', 'unknown'].includes(view.presence)) return null;
      const back = view.seat === 'active' && view.presence === 'recent' && local(presence, presence.last_request_at) > cause.at;
      return back ? 'recovered' : cause.proof;
    },
  };
}

/**
 * facts: { expected, polling: {…feed, stopped, inbox_full, renewal} }. Only an event poll is a good check here.
 * `renewal` is { expires_at, seen_at }: when the credential ends, and since when this process has seen that time. A renewal
 * changes it. Null while the seat is not open.
 */
function judgeReceiving({ polling, awake_since, feed_times }, now) {
  // A seat that was paused gets its 10 minutes from the moment when it is expected again.
  const since = later(polling.good_at, awake_since, feed_times.polling.required_since), faults = [];
  if (now - since >= LIMITS.noPoll) faults.push({ code: POLLING, since, eligible_at: since + LIMITS.noPoll });
  if (polling.stopped) faults.push({ code: STOPPED, since: now, eligible_at: now });
  if (polling.inbox_full) faults.push({ code: FULL, since: now, eligible_at: now });
  // The time comes from the credential, so a restart does not hide it. A plugin that was off renews right after its first
  // poll, so it gets ten minutes for that.
  const renewal = polling.renewal ?? null, due = renewal && renewal.expires_at - renewalWindowMs, isOverdue = renewal !== null && now - due >= LIMITS.noRenewal;
  if (isOverdue && now - later(awake_since, renewal.seen_at) >= LIMITS.noPoll) faults.push({ code: RENEWAL, since: due, eligible_at: now });
  const isRenewed = cause => (renewal !== null && !isOverdue ? 'recovered' : cause.proof);
  return { faults, messages: [], proof: (code, cause) => code === RENEWAL ? isRenewed(cause) : (isCurrent(polling, now) && polling.good_at > cause.at ? 'recovered' : cause.proof) };
}

/**
 * facts: { handover: {…feed, faults: [{ message, code, at }], handed_over: [id], unobtainable: [id], refusing } }.
 * A refused wake is about the agent, not about the proof of a message: once the agent works again, or nothing waits for a
 * next try any more, it is over. While a seat is closed, only `refusing` can tell.
 */
function judgeHandover({ handover }, now, saved) {
  const same = (item, fault) => item.id === fault.message && item.code === fault.code;
  const isOver = !handover.refusing || handover.good_at !== null;
  const messages = saved.messages.map(item => ({ ...item, state: handover.faults.some(fault => same(item, fault)) ? 'waiting'
    : item.code === WAKE_REFUSED ? (isOver ? 'done' : item.state)
    : handover.handed_over.includes(item.id) ? 'done' : handover.unobtainable.includes(item.id) ? 'lost' : item.state }));
  for (const fault of handover.faults) {
    if (!messages.some(item => same(item, fault))) messages.push({ id: fault.message, code: fault.code, at: fault.at, state: 'waiting' });
  }
  return { faults: messageFaults(messages, 0), messages, proof: code => messageProof(messages, code) };
}

// `feeds` are needed now. They must also stay good for 10 minutes before the record closes.
const KINDS = {
  [REMOTE_DELIVERY]: { scope: 'remote', judge: judgeRemote, watched: facts => facts.tracked, feeds: remoteFeeds, visible: visibleMessages, counts: true },
  [NOT_RECEIVING]: { scope: 'local', judge: judgeReceiving, watched: facts => facts.expected, feeds: ({ polling }) => ({ polling }), group: instance => `not_receiving:${instance}`,
    // Further fields, which the contract lets every reader ignore: until when a new invitation is needed.
    fields: ({ polling }, causes, old) => (causes[RENEWAL]?.proof === null ? { expires_at: iso(polling?.renewal?.expires_at ?? null) ?? old?.expires_at ?? null, needed: 'new_invitation' } : {}) },
  // A message that did not reach our agent stays a fault when its seat is paused.
  [HANDOVER_FAILED]: { scope: 'local', judge: judgeHandover, watched: () => true, feeds: ({ handover }) => ({ handover }), counts: true, suffix: '/handover' },
};

/** Since when nothing is wrong on good checks, or null. Any doubt starts the interval again. */
function clearSince(checks, saved, causes, awake_since, now) {
  const open = Object.values(causes).some(cause => cause.proof === null);
  if (open || !checks.every(feed => isCurrent(feed, now) && !(feed.failed_at > feed.good_at))) return null;
  const interrupted = later(awake_since, ...checks.flatMap(feed => [feed.failed_at, feed.lost_at]));
  const sameProof = Object.entries(causes).every(([code, cause]) => cause.proof === saved.causes[code]?.proof);
  if (saved.clear_since !== null && saved.clear_since >= interrupted && saved.clear_since <= now && sameProof) return saved.clear_since;
  return later(...checks.map(feed => feed.good_at));
}

/**
 * The record to write for this target now. `previous` is the target's last record of this kind, as read
 * from its file, or null. If there is nothing to write, the result is `previous` itself. A closed record
 * never changes: a later fault opens a new one with `id`.
 * facts: { kind, target, labels: { room, seat }, awake_since, feed_times, retired } and those of the kind's judge.
 */
export function nextRecord({ previous = null, facts, now, id, producer, instance }) {
  const kind = KINDS[facts.kind], last = previous?.state === 'open' ? previous : null;
  const { messages: known, ...rest } = last?.evidence ?? { causes: {}, messages: [], clear_since: null };
  const saved = { ...rest, messages: kind.visible?.(facts, known) ?? known };
  const watched = kind.watched(facts) && !facts.retired;
  if (!watched && !last) return previous;
  const judged = watched ? kind.judge(facts, now, saved) : { faults: [], messages: saved.messages }, checks = watched ? Object.values(kind.feeds(facts, now)) : [];

  const causes = {};
  for (const [code, cause] of Object.entries(saved.causes)) causes[code] = { ...cause, proof: watched ? judged.proof(code, cause) : cause.proof };
  for (const { code, since, eligible_at, moves = false } of judged.faults) {
    const old = saved.causes[code], lasts = old?.proof === null;
    causes[code] = { since: old?.since ?? since, at: lasts ? old.at : now, eligible_at: lasts && !moves ? old.eligible_at : eligible_at, proof: null };
  }
  const all = Object.values(causes), open = all.filter(cause => cause.proof === null);
  if (all.length === 0) return previous;

  const clear_since = watched ? clearSince(checks, saved, causes, facts.awake_since, now) : null;
  // The last of the ten minutes needs a real check of every feed, not only time that passed.
  const closes = clear_since !== null && Math.min(...checks.map(feed => feed.good_at)) - clear_since >= LIMITS.clear;
  const lost = all.some(cause => cause.proof === 'lost');
  const state = !watched ? 'tracking_changed' : !closes ? 'open' : lost ? 'outcome_unknown' : 'recovered';

  let eligible_at = null, hold_reason = null;
  if (open.length === 0 && lost && judged.accessChanged) hold_reason = 'access_changed';
  else if (state === 'open' && open.length === 0) hold_reason = 'clearing';
  else if (state === 'open') {
    eligible_at = earliest(open.map(cause => cause.eligible_at).filter(at => at !== null));
    if (eligible_at === null) hold_reason = 'asleep';
  }
  const waiting = new Set(judged.messages.filter(item => item.state === 'waiting').map(item => item.id));
  const next = {
    schema: 1, id: last?.id ?? id, producer, instance, target: facts.target + (kind.suffix ?? ''), kind: facts.kind, scope: kind.scope,
    causes: Object.entries(causes).map(([code, cause]) => ({ code, current: state === 'open' && cause.proof === null })), opened_at: last?.opened_at ?? iso(now), updated_at: last?.updated_at, revision: last?.revision,
    state, alert: { eligible_at: iso(eligible_at), hold_reason, group: kind.group?.(instance) ?? null }, seats: null,
    card: {
      template: facts.kind,
      fields: {
        room: cardText(facts.labels?.room), seat: cardText(facts.labels?.seat), since: iso(earliest(all.map(cause => cause.since))),
        ...(kind.counts && { messages: judged.messages.length ? waiting.size : null }),
        ...(state === 'open' && kind.fields?.(facts, causes, last?.card.fields)),
      },
    },
    // Nothing reads the evidence of a closed record again, so it keeps no message ids.
    evidence: { causes, messages: state === 'open' ? judged.messages : [], clear_since, feeds: facts.feed_times },
  };
  if (last && isDeepStrictEqual(next, last)) return previous;
  return { ...next, updated_at: iso(now), revision: (last?.revision ?? 0) + 1 };
}
