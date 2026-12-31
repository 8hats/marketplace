// What is wrong on our side: a seat that does not receive, and messages that do not reach their agent.
// The rules are in incident-state.mjs, the files follow contract v1.
import { createHash, randomUUID } from 'node:crypto';
import { codeOf, failure } from './failure.mjs';
import { writeFileAtomically } from './files.mjs';
import { MAX_AGE_MS } from './handover.mjs';
import { prepareFolder, PRODUCER } from './health.mjs';
import { awakeSince, feedTimes, nextRecord, WAKE_REFUSED } from './incident-state.mjs';
import { checkRecord, HANDOVER_FAILED, MAX_BYTES, NOT_RECEIVING, readIncidents, recordFile } from './incidents.mjs';
import { REFUSED_FAULT } from './refused.mjs';
import { isOldResult } from './seats.mjs';

const KINDS = [NOT_RECEIVING, HANDOVER_FAILED];
const WAKE_FAILED = 'local.wake_failed', BODY_MISSING = 'local.body_missing';
/** Stands for the messages that nobody can name while the list of given messages cannot be read or saved. */
const UNKNOWN = 'list-of-given-messages';
/** Stands for the messages that a record has no room for: readers skip a file of more than 1 MiB. */
const MORE = 'more-messages';
/** How many messages a record names at most, and the longest id in it. A damaged list can hold anything as an id. */
const MAX_WAITING = 2500, MAX_ID = 100;
/** A proof must be this much younger than the age at which an id is dropped. The clock moves during a tick. */
const AGE_SLACK_MS = 60000;
const short = id => (Buffer.byteLength(JSON.stringify(id)) <= MAX_ID ? id : createHash('sha256').update(id).digest('hex'));
/** The connector's states in which it polls or will poll again by itself. In any other it has stopped for good. */
const ALIVE = ['running', 'reconnecting', 'backpressure'];

/** What a seat says about its own polling. A seat that is being closed or opened has not stopped. */
export function pollingOf(seat) {
  const health = seat?.client?.row ? seat.client.monitorHealth() : null, ending = seat?.signal?.aborted ?? false;
  return {
    good_at: health?.last_success_at ? Date.parse(health.last_success_at) : null,
    failing: health?.state !== 'running' || health.consecutive_failures > 0,
    stopped: !ending && (health ? !ALIVE.includes(health.state) : Boolean(seat?.final)),
    inbox_full: health?.state === 'backpressure',
    expires_at: (health && Date.parse(seat.client.row.expires_at)) || null,
  };
}

/**
 * Which messages have not reached the agent, and why:
 * - `faults`: what is a problem now. A message that still has its reminder before it is not in it;
 * - `unread`: ids that the seat still has unread;
 * - `present`: every id that is not handed over, or null if that cannot be told now. An old result of the agent's own
 *   command is not in it, so a record that an older version opened for it closes;
 * - `refusing`: the agent's model or app has refused so many wakes in a row that it is a fault. It is saved, so it is known always.
 */
export function handoverOf({ handover, wakes, agentId, connection, seat, now }) {
  const { connection_id, refused } = connection, problems = handover.problems(agentId, connection_id), refusing = refused?.count >= REFUSED_FAULT;
  let lost = [];
  // The folder that keeps the list from being saved may be unreadable too. That fault is known all the same.
  try { lost = handover.lost(connection_id); } catch (error) { if (!problems.unsaved) throw error; }
  const staged = seat?.client?.row?.staged, unread = staged?.map(event => event.resource.id) ?? null;
  const held = problems.unsaved ? wakes.unreadMessages(agentId, connection).map(item => item.id) : [];
  const faults = [
    // The age of a given message counts from when it was given, because its id is dropped by that age.
    ...wakes.failed(agentId, connection).map(item => ({ message: item.id, code: WAKE_FAILED, at: item.since ? Date.parse(item.since) : now })),
    ...(refusing ? wakes.held(agentId, connection) : []).map(item => ({ message: item.id, code: WAKE_REFUSED, at: refused.since > 0 ? refused.since : now })),
    ...wakes.missing(agentId, connection).map(item => ({ message: item.id, code: BODY_MISSING, at: item.missing_at })),
    ...problems.unconfirmed.map(({ id, since }) => ({ message: id, code: WAKE_FAILED, at: Date.parse(since) })),
    ...problems.unavailable.map(({ id, since }) => ({ message: id, code: BODY_MISSING, at: Date.parse(since) })),
    ...lost.map(({ id, at }) => ({ message: id, code: WAKE_FAILED, at })),
    ...(problems.unsaved ? held.length > 0 ? held : [UNKNOWN] : []).map(id => ({ message: id, code: WAKE_FAILED, at: now })),
  ];
  let present = null;
  if (unread && !problems.unsaved) present = new Set([...staged.filter(event => !isOldResult(seat.client, event)).map(event => event.resource.id), ...handover.repeating(agentId, connection_id).map(item => item.id), ...faults.map(fault => fault.message)]);
  return { faults, unread: unread ?? [], present, refusing };
}

/** Of the messages that are settled, one of each code and outcome says as much as all of them. */
function compact(record) {
  if (record?.state !== 'open' || !record.evidence?.messages) return record;
  const seen = new Set(), messages = record.evidence.messages.filter(({ code, state }) => {
    if (state === 'waiting') return true;
    const kept = seen.has(`${code} ${state}`);
    seen.add(`${code} ${state}`);
    return !kept;
  });
  return messages.length === record.evidence.messages.length ? record : { ...record, evidence: { ...record.evidence, messages } };
}

/** The faults that fit in a record. Those that it names already come first, and the rest share one entry. */
function limited(faults, previous) {
  const key = (id, code) => `${code} ${id}`, byKey = new Map();
  for (const fault of faults) {
    const entry = { ...fault, message: short(fault.message) }, id = key(entry.message, entry.code), prior = byKey.get(id);
    if (!prior || entry.at < prior.at) byKey.set(id, entry);
  }
  const all = [...byKey.values()];
  const named = new Set((previous?.state === 'open' ? previous.evidence.messages : []).filter(item => item.state === 'waiting').map(item => key(item.id, item.code)));
  const isNamed = fault => named.has(key(fault.message, fault.code)), ordered = [...all.filter(isNamed), ...all.filter(fault => !isNamed(fault))];
  // A message that is named and no fault now keeps its place until it is settled.
  const room = Math.max(0, MAX_WAITING - [...named].filter(name => !byKey.has(name)).length), left = ordered.slice(room);
  return [...ordered.slice(0, room), ...[...new Set(left.map(fault => fault.code))].map(code => ({ message: MORE, code, at: Math.min(...left.filter(fault => fault.code === code).map(fault => fault.at)) }))];
}

/**
 * Turns what each tick finds into incident records, one open record for a target and kind. It writes and
 * closes only records of these two kinds in this plugin's own folder.
 *
 * No time that this process did not watch counts: after a start, and after a gap of more than two ticks
 * (sleep), every count starts again.
 */
export class LocalFaults {
  /** The last record of each target and kind, the times of its check, and when a message was last seen unread. */
  #records = null;
  #feeds = new Map();
  #polled = new Map();
  /** By target: when its credential ends, and since when this process has seen that time. */
  #renewals = new Map();
  #unread = new Map();
  #awake = null;
  #reported = new Map();

  constructor({ root, instance, tickSeconds, log = () => {} }) { Object.assign(this, { root, instance, tickSeconds, log }); }

  /**
   * One tick. Never throws: a record that cannot be written is tried again at the next one.
   * @param seats `{ target, labels, expected, polling, handover }` for each connected seat, see `pollingOf` and
   * `handoverOf`. An open record of a target that is not in the list is closed.
   * @param retired the plugin was removed or disabled, so every open record is closed.
   */
  evaluate(seats, now, { retired = false } = {}) {
    this.#awake = { awake_since: this.#awake ? awakeSince(this.#awake, now) : now, last_tick: now, tick_interval_s: this.tickSeconds };
    if (!this.#load()) return;
    const watched = new Map(seats.map(seat => [seat.target, seat]));
    for (const target of new Set([...watched.keys(), ...[...this.#records.keys()].map(key => key.split(' ')[1])])) {
      for (const kind of KINDS) this.#judge(kind, target, retired ? undefined : watched.get(target), now);
    }
  }

  /** The seat's connection was removed. The next one of the same agent has other messages. */
  close(target, now = Date.now()) {
    if (!this.#load()) return;
    for (const kind of KINDS) this.#judge(kind, target, undefined, now);
    for (const times of [this.#polled, this.#renewals, this.#unread]) times.delete(target);
  }

  /** The causes that are a problem now, as codes. */
  current(target) {
    const open = KINDS.map(kind => this.#records?.get(`${kind} ${target}`)).filter(record => record?.state === 'open');
    return open.flatMap(record => record.causes.filter(cause => cause.current).map(cause => cause.code));
  }

  /** Records that an earlier process left open go on. Without them every fault would get a second record. */
  #load() {
    if (this.#records) return true;
    try {
      const { instances, skipped } = readIncidents(this.root), own = instances.find(item => item.producer === PRODUCER && item.instance === this.instance);
      // Such a file is lost to every reader, and its fault gets a new record.
      for (const { file, errors } of skipped) if (file.startsWith(`producers/${PRODUCER}/${this.instance}/records/`)) this.log(`skipped an own record file=${file.split('/').at(-1)} ${errors.slice(0, 3).join(', ')}`);
      const open = (own?.records ?? []).filter(record => record.state === 'open' && KINDS.includes(record.kind));
      this.#records = new Map(open.map(record => [`${record.kind} ${record.target.replace(/\/handover$/, '')}`, record]));
      for (const [key, record] of this.#records) this.#feeds.set(key, record.evidence?.feeds ?? null);
      this.#reported.delete('load');
    } catch (error) { this.#report('load', 'the open records could not be read', error); }
    return this.#records !== null;
  }

  #judge(kind, target, seat, now) {
    const key = `${kind} ${target}`, previous = compact(this.#records.get(key) ?? null);
    if (kind === HANDOVER_FAILED && seat && !seat.handover) return;
    try {
      const old = previous?.card.fields, facts = {
        kind, target, awake_since: this.#awake?.awake_since ?? now, retired: !seat, expected: seat?.expected ?? false,
        labels: { room: seat?.labels.room ?? old?.room, seat: seat?.labels.seat ?? old?.seat },
      };
      if (seat && kind === NOT_RECEIVING) facts.polling = this.#polling(target, seat.polling, now);
      if (seat && kind === HANDOVER_FAILED) facts.handover = this.#handover(target, seat.handover, previous, now);
      facts.feed_times = feedTimes(this.#feeds.get(key) ?? null, facts, now);
      this.#feeds.set(key, facts.feed_times);
      const next = nextRecord({ previous, facts, now, id: randomUUID(), producer: PRODUCER, instance: this.instance });
      if (next !== previous) this.#write(key, next);
      this.#reported.delete(key);
    } catch (error) { this.#report(key, 'a record was not written', error); }
  }

  /** The connector forgets its last good poll when a seat is opened again. */
  #polling(target, { good_at, failing, stopped, inbox_full, expires_at = null }, now) {
    if (good_at !== null) this.#polled.set(target, good_at);
    if (expires_at === null) this.#renewals.delete(target);
    else if (this.#renewals.get(target)?.expires_at !== expires_at) this.#renewals.set(target, { expires_at, seen_at: now });
    return { good_at: this.#polled.get(target) ?? null, failed_at: failing ? now : null, lost_at: null, stopped, inbox_full, renewal: this.#renewals.get(target) ?? null };
  }

  /**
   * A message that was a fault and is neither unread nor listed any more is handed over: only proof takes it
   * off the list, or its age. So a message that may have been dropped for its age counts as unknown.
   */
  #handover(target, given, previous, now) {
    const unread = given.unread.map(short), present = given.present && new Set([...given.present].map(short)), faults = limited(given.faults, previous);
    const seen = this.#unread.get(target) ?? new Map();
    const waiting = new Set(previous?.state === 'open' ? (previous.evidence?.messages ?? []).map(item => item.id) : []);
    for (const id of seen.keys()) if (!waiting.has(id)) seen.delete(id);
    for (const id of unread) if (waiting.has(id)) seen.set(id, now);
    this.#unread.set(target, seen);
    const gone = present && previous?.state === 'open' ? previous.evidence.messages.filter(item => !present.has(item.id)) : [];
    const isProven = item => item.id === UNKNOWN || (item.id !== MORE && now - Math.max(item.at, seen.get(item.id) ?? 0) < MAX_AGE_MS - AGE_SLACK_MS);
    return {
      good_at: present ? now : null, failed_at: present ? null : now, lost_at: null, faults, refusing: given.refusing ?? false,
      handed_over: gone.filter(isProven).map(item => item.id), unobtainable: gone.filter(item => !isProven(item)).map(item => item.id),
    };
  }

  #write(key, record) {
    // As a later process reads it, so that nothing differs between the two.
    const value = JSON.parse(JSON.stringify(record)), errors = checkRecord(value);
    if (errors.length > 0) throw failure('invalid_record', errors.join(', '));
    const bytes = Buffer.from(`${JSON.stringify(value, null, 2)}\n`);
    if (bytes.length > MAX_BYTES) throw failure('record_too_large', 'A record must fit in 1 MiB.');
    prepareFolder(this.root, this.instance, 'records');
    writeFileAtomically(recordFile(this.root, PRODUCER, this.instance, value.id), bytes);
    this.#records.set(key, value);
    this.log(`record id=${value.id} kind=${value.kind} target=${value.target} state=${value.state} causes=${value.causes.filter(cause => cause.current).map(cause => cause.code).join(',') || 'none'}`);
  }

  #report(key, text, error) {
    const code = codeOf(error);
    if (this.#reported.get(key) !== code) this.log(`${text} code=${code}${code === 'invalid_record' ? ` ${error.message}` : ''}`);
    this.#reported.set(key, code);
  }
}
