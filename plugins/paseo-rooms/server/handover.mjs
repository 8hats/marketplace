import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { codeOf, failure } from './failure.mjs';
import { readRegularFile, writeFileAtomically } from './files.mjs';
import { isFromAnother } from './marks.mjs';
import { runTool } from './receipts.mjs';
import { SERVER_NAME } from './shims.mjs';
import { checkAgentDirectory, SEAT_DISCONNECTING } from './storage.mjs';

// The room forgets a message once it is confirmed. The agent may still lose it: its turn is cancelled,
// its provider crashes, or Paseo cuts the answer. So the plugin keeps the id of every message that it
// gave to the agent until a completed turn shows the message's text in its timeline. Until then later
// turns get the message again, marked as a repeat.

/** The longest answer, in characters of JSON. Paseo cuts a tool call at 64K, and it holds each text four times. */
const MAX_ANSWER = 32000, MAX_ANSWER_WITH_REPEATS = 16000;
/** The connector's own default for `limit`. */
const DEFAULT_LIMIT = 50;
/**
 * After how many completed turns without proof a message is no longer repeated. Some providers never show in
 * the timeline what they read. Cancelled and failed turns do not count, nor do answers that did not arrive.
 */
const MAX_UNPROVEN = 3;
/** How long an id is kept at most, and a damaged list. */
export const MAX_AGE_MS = 7 * 864e5;
/** How many messages without a readable text one call tries again. */
const MAX_RETRIES = 5;
/** How far back a turn is looked for. A page is at least this long and ends at the start of a turn. */
const PAGE = { limit: 50, wholeTurns: true }, MAX_PAGES = 4;

/** The events of messages that a participant wrote. Others, such as a heartbeat, bring a notice of the room itself. */
const WRITTEN = ['postMessage', 'replyMessage'];
const UNAVAILABLE = ['not_found', 'forbidden', 'result_visibility_changed'];
const AGAIN = 'More messages are waiting: call ac_messages again.';
const HELD_BACK = 'New messages are held back: the plugin cannot save that it gives them to you. They stay unread and are not lost. Tell your owner that "rooms status" shows the reason.';
const REPEATED = 'You may have seen the messages marked "repeat" before. Do not act on them twice.';

/** Paseo may never answer. The work itself goes on, and what it still finds counts. */
async function within(ms, work) {
  const ended = new AbortController();
  try { return await Promise.race([work, delay(ms, undefined, { ref: false, signal: ended.signal }).then(() => { throw failure('timeline_timeout', 'Paseo did not answer.'); })]); } finally { ended.abort(); }
}

const hash = text => createHash('sha256').update(text).digest('hex');
const isItem = item => typeof item?.id === 'string' && (item.sha256 === null || typeof item.sha256 === 'string') && Number.isSafeInteger(item.unproven) && Number.isFinite(Date.parse(item.since));
const isUnconfirmed = item => !item.unavailable && item.unproven >= MAX_UNPROVEN;

/** A message in the form in which the connector returns it to the agent `own`. */
const project = (message, own) => {
  const { id, author, text, at, structure, reply_to, reply_to_sentence } = message;
  return {
    wire_id: id, from: author, direction: 'in', message_kind: 'text', body: text, text, at, from_another_participant: isFromAnother(message, own),
    ...(structure ? { structure } : {}),
    ...(reply_to ? { reply_to: { wire_id: reply_to.id, ...(reply_to_sentence ? { sentence: reply_to_sentence } : {}) } } : {}),
  };
};

/** Every room message inside a tool call's details. Providers nest the answer differently, some as JSON text. */
function messagesIn(value, found = []) {
  if (typeof value === 'string') {
    if (/^\s*[{[]/.test(value)) try { messagesIn(JSON.parse(value), found); } catch { /* Cut off, or not JSON. */ }
  } else if (value !== null && typeof value === 'object') {
    if (Array.isArray(value.messages)) found.push(...value.messages.filter(message => typeof message?.wire_id === 'string'));
    for (const part of Object.values(value)) messagesIn(part, found);
  }
  return found;
}

/** The texts that a turn received from `ac_messages`, as `id/hash`. */
function textsOf(entries, turnId) {
  const calls = entries.filter(({ turnId: id, item }) => id === turnId && item?.type === 'tool_call' && item.status === 'completed' && item.mcp?.server === SERVER_NAME && item.mcp.tool === 'ac_messages');
  return new Set(calls.flatMap(({ item }) => messagesIn(item.detail)).flatMap(message => [message.text, message.body].filter(text => typeof text === 'string').map(text => `${message.wire_id}/${hash(text)}`)));
}

/** Keeps the id of each message from its first delivery until a completed turn proves that the agent has it. */
export class Handover {
  /**
   * By agent: `turn` is the id of the running one, `given` has the ids that this turn received, `arrived` has by
   * connection those of messages whose text it got, each with the place of its event, and `delivery` ends with the answer on its way.
   */
  #agents = new Map();
  /** By agent: checks of ended turns that still run. */
  #checks = new Map();
  /** By connection: why its list could not be saved the last time. */
  #unsaved = new Map();
  /** By connection: starts the check of an ended turn again, because the list could not be read for it. */
  #unchecked = new Map();
  /** Checks that took too long for a tool call. It does not wait for them again. */
  #slow = new WeakSet();
  #stopped = false;

  /**
   * @param waitMs how long a call waits for the check of the turn before it.
   * @param requests keeps when each message was given and proven, see requests.mjs. It never throws here.
   * @param checkMs how long that check may take. After that the turn proves nothing, so that the reminder can come.
   */
  constructor({ root, bindings, requests = null, log = () => {}, waitMs = 2000, checkMs = 60000 }) { Object.assign(this, { root, bindings, requests, log, waitMs, checkMs }); }

  #agent(agentId) {
    if (!this.#agents.has(agentId)) this.#agents.set(agentId, { turn: null, given: new Set(), arrived: new Map(), delivery: null });
    return this.#agents.get(agentId);
  }

  #next(agent, turn) { Object.assign(agent, { turn, given: new Set(), arrived: new Map() }); }

  turnStarted(agentId, turnId) { this.#next(this.#agent(agentId), turnId); }

  /** Clears what the ended turn proves and counts what it does not. If this fails, the messages are given again. */
  turnEnded(paseo, agentId, turnId, outcome) {
    const agent = this.#agent(agentId);
    // The next turn may have started before this one was reported, also when this one has no id.
    if (agent.turn === null || agent.turn === turnId) this.#next(agent, null);
    if (this.#stopped || !turnId || outcome?.kind !== 'completed') return;
    for (const { connection_id, reason } of this.bindings.connections(agentId)) {
      if (reason !== SEAT_DISCONNECTING) this.#check(paseo, agentId, connection_id, turnId);
    }
  }

  #check(paseo, agentId, connectionId, turnId) {
    const checks = this.#checks.get(agentId) ?? new Set();
    this.#checks.set(agentId, checks);
    const check = within(this.checkMs, this.#clear(paseo, agentId, connectionId, turnId))
      .catch(error => {
        this.#report(agentId, connectionId, 'could not check which messages a turn received', error);
        // The turn may prove them all the same. No message is given while the list cannot be read, so only the first such turn can.
        if (!this.#unchecked.has(connectionId) && !this.#isReadable(agentId, connectionId)) this.#unchecked.set(connectionId, () => this.#check(paseo, agentId, connectionId, turnId));
      })
      .finally(() => checks.delete(check));
    checks.add(check);
  }

  #isReadable(agentId, connectionId) {
    try { this.#load(agentId, connectionId); return true; } catch { return false; }
  }

  async #clear(paseo, agentId, connectionId, turnId) {
    // The turn can end before this process hears that its answer arrived.
    await this.#agent(agentId).delivery;
    if (this.#load(agentId, connectionId).length === 0) return;
    const { timeline } = paseo.agents.ref(agentId);
    let texts = null, more = true;
    // The turn is looked up by its id: a newer one may have started already.
    for (let page = 0, cursor = null; page < MAX_PAGES && !texts && more; page++) {
      const { entries, hasOlder, startCursor } = await timeline.refetch({ ...PAGE, ...(cursor ? { direction: 'before', cursor } : { direction: 'tail' }) });
      if (entries.some(entry => entry.turnId === turnId)) texts = textsOf(entries, turnId);
      more = hasOlder && Boolean(startCursor);
      cursor = startCursor;
    }
    // Read again: a call may have added messages meanwhile, or `rooms disconnect` deleted the list.
    const items = this.#load(agentId, connectionId), left = items.filter(item => !texts?.has(`${item.id}/${item.sha256}`));
    // First: if the plugin ends here, the message is given and proven once more, and no time is lost.
    this.requests?.proven(agentId, connectionId, items.filter(item => !left.includes(item)).map(({ id }) => id));
    const unproven = left.filter(item => item.turn === turnId);
    for (const item of unproven) {
      item.unproven++;
      delete item.turn;
      // A short text could be guessed from its hash, so it is kept only while it is of use.
      if (isUnconfirmed(item)) item.sha256 = null;
    }
    if (left.length < items.length || unproven.length > 0) this.#save(agentId, connectionId, left);
  }

  /** Waits for the checks of earlier turns, so that a call does not repeat what they are about to clear. */
  async settled(agentId) {
    for (const { connection_id } of this.#stopped ? [] : this.bindings.connections(agentId)) {
      const again = this.#unchecked.get(connection_id);
      if (!again || !this.#isReadable(agentId, connection_id)) continue;
      this.#unchecked.delete(connection_id);
      again();
    }
    const checks = [...this.#checks.get(agentId) ?? []].filter(check => !this.#slow.has(check));
    if (checks.length === 0) return;
    await Promise.race([Promise.all(checks), delay(this.waitMs, undefined, { ref: false })]);
    // One that hangs holds up one call only.
    for (const check of checks) this.#slow.add(check);
  }

  /** Whether the checks of all ended turns are done, after a short wait for them. */
  async isChecked(agentId) {
    await this.settled(agentId);
    return !this.#checks.get(agentId)?.size;
  }

  /**
   * Makes the answer for the agent out of the connector's: adds messages to repeat, limits the size and
   * saves the ids.
   * @param events what the connector read for this answer, in its order.
   * @param isAfter tells whether a message comes after the starting point of the call, if it has one (see start.mjs).
   * @returns the result, the events to confirm once the agent has it, and `delivered`, which must be called
   * with whether it arrived. What was cut is not confirmed, so the room's copy stays unread. If the ids cannot
   * be saved, the agent does not get the messages: it would get them again with every call, and nothing would
   * say that they are repeats. Call `arrived` after the confirmation: it returns the turn of this call, and all
   * messages from others, without notices of the room, that this turn has got from the connection and that the room has
   * as confirmed, the newest last.
   */
  async prepare(seat, args, result, events, isAfter = null) {
    const { agentId, connectionId, client } = seat, agent = this.#agent(agentId), { given: inThisTurn, arrived: byConnection, turn } = agent;
    let items = [], readable = true;
    try { items = this.#load(agentId, connectionId); } catch (error) { readable = false; this.#report(agentId, connectionId, 'could not read the list of given messages', error); }
    const known = new Map(items.map(item => [item.id, item]));
    const { messages = [], command_results: commands = [], ...rest } = result.structuredContent;

    const limit = args.limit ?? DEFAULT_LIMIT, taken = [];
    let size = JSON.stringify({ ...rest, messages: [], command_results: [], note: `${AGAIN} ${REPEATED}` }).length, repeats = false, full = false;
    /** Adds an entry if it fits. One entry always does. After the first that does not, none is added. */
    const take = entry => {
      const length = JSON.stringify(entry.value).length + 1, repeat = Boolean(entry.value.repeat);
      full ||= taken.length >= limit || (taken.length > 0 && size + length > (repeats || repeat ? MAX_ANSWER_WITH_REPEATS : MAX_ANSWER));
      if (full) return false;
      taken.push(entry);
      size += length;
      repeats ||= repeat;
      return true;
    };

    // The connector returns one entry for each event, in order: the results of commands in a list of their own, but
    // a command that the agent may not read any more among the messages.
    const lists = { message: [...messages], command: [...commands] };
    let cut = 0;
    for (const event of events) {
      const list = event.resource.kind === 'command' && lists.command[0]?.wire_id === event.event_id ? 'command' : 'message', value = lists[list].shift(), { id } = event.resource;
      const own = value.from?.id !== undefined && value.from.id === client.row?.agent_id, kept = event.resource.kind === 'message' && !own;
      const entry = { list, event, value: kept && known.has(id) ? { ...value, repeat: true } : value };
      if (kept) Object.assign(entry, { id, seq: event.seq, at: event.at, sha256: typeof value.text === 'string' ? hash(value.text) : null, unavailable: value.message_kind === 'unavailable' ? value.code : undefined, notice: !WRITTEN.includes(event.kind) });
      if (!take(entry)) cut++;
    }

    // After the news: each turn starts these over, so in front they would keep new messages from an agent for
    // as long as its turns prove nothing. What the connector still has, it returns itself.
    const staged = new Set(events.concat(client.row?.staged ?? []).map(event => event.resource.id));
    const open = this.#due(agent, items.filter(item => !staged.has(item.id)), args.wire_ids), isOlder = item => isAfter?.(item) === false;
    const due = open.due.filter(item => !isOlder(item)), retries = open.retries.filter(item => !isOlder(item));
    const tried = new Map();
    let waiting = due.length, skipped = open.due.length - due.length;
    await runTool('repeat', async () => {
      for (const item of [...due, ...retries]) {
        if (full || this.#stopped || seat.signal?.aborted) break;
        try {
          const message = await client.request(`/messages/${encodeURIComponent(item.id)}`);
          // An earlier version did not save the time of a message.
          if (isOlder({ ...item, at: message.at })) { if (due.includes(item)) { waiting--; skipped++; } continue; }
          // An earlier version did not save that it is a notice.
          if (take({ id: item.id, at: message.at ?? item.at, sha256: hash(message.text), notice: item.notice ?? message.author?.kind === 'room', value: { ...project(message, client.row?.agent_id), repeat: true } }) && due.includes(item)) waiting--;
        } catch (error) {
          // Anything else, for example an overloaded service, passes. A later call tries again.
          if (!UNAVAILABLE.includes(error.code)) break;
          tried.set(item.id, error.code);
          if (due.includes(item)) waiting--;
        }
      }
      return {};
    });

    // Saved before the agent or the room hears of it: the plugin may end at any moment after.
    const now = new Date().toISOString(), given = taken.filter(entry => entry.id);
    for (const { id, seq, at, sha256, unavailable, notice } of given) {
      if (!known.has(id)) known.set(id, { id, sha256: null, unproven: 0, since: now, seq, at });
      const item = known.get(id);
      if (notice) item.notice = true;
      if (unavailable) Object.assign(item, { unavailable, tried: now });
      else { item.sha256 = sha256; delete item.unavailable; delete item.tried; }
    }
    for (const [id, code] of tried) Object.assign(known.get(id), { unavailable: code, tried: now });
    const changed = [...given.map(({ id }) => id), ...tried.keys()];
    const saved = changed.length === 0 || (readable && this.#change(agentId, connectionId, list => { for (const id of changed) list.set(id, known.get(id)); }));
    if (saved) for (const id of tried.keys()) inThisTurn.add(id);

    const passed = saved ? taken : taken.filter(entry => !entry.id), heldBack = taken.length - passed.length;
    const valuesOf = isCommand => passed.filter(entry => (entry.list === 'command') === isCommand).map(entry => entry.value);
    const note = heldBack > 0 ? HELD_BACK : [full ? AGAIN : '', repeats ? REPEATED : ''].filter(Boolean).join(' ');
    const data = { ...rest, messages: valuesOf(false), command_results: valuesOf(true), remaining: (rest.remaining ?? 0) + cut + waiting + heldBack, ...(isAfter ? { skipped: (rest.skipped ?? 0) + skipped } : {}), ...(note ? { note } : {}) };
    const delivery = Promise.withResolvers();
    agent.delivery = delivery.promise;
    return {
      result: { ...result, content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data },
      events: passed.filter(entry => entry.event).map(entry => entry.event),
      delivered: received => {
        delivery.resolve();
        if (!saved || !received) return;
        const delivered = given.filter(entry => !entry.unavailable);
        const ids = delivered.map(({ id }) => id);
        for (const { id } of given) inThisTurn.add(id);
        byConnection.set(connectionId, new Map([...byConnection.get(connectionId) ?? [], ...ids.filter(id => !known.get(id).notice).map(id => [id, known.get(id).seq ?? 0])]));
        this.requests?.given(agentId, connectionId, delivered.map(entry => ({
          id: entry.id,
          kind: (Boolean(entry.value?.attachment) || (entry.value?.from?.kind !== 'room' && !entry.notice && typeof entry.value?.text !== 'string')) ? 'file'
            : (entry.notice || entry.value?.from?.kind === 'room') ? 'notice' : 'message',
          posted_at: entry.value?.at ?? entry.at ?? known.get(entry.id)?.at,
        })));
        // The turn counts only for what arrived in it. Its id is saved, because the next process may see its end.
        if (turn && ids.length > 0) this.#change(agentId, connectionId, list => { for (const id of ids) if (list.has(id)) list.get(id).turn = turn; });
      },
      arrived: () => {
        // A closed seat has no row, so nobody knows what is confirmed.
        if (!client.row) return { turn, ids: [] };
        const open = new Set(client.row.staged.map(event => event.resource.id));
        const inOrder = [...byConnection.get(connectionId) ?? []].sort(([, one], [, other]) => one - other);
        return { turn, ids: inOrder.map(([id]) => id).filter(id => !open.has(id)) };
      },
    };
  }

  /** Changes the list as it is now: the check of an earlier turn may have cleared ids during this call. */
  #change(agentId, connectionId, change) {
    try {
      const list = new Map(this.#load(agentId, connectionId).map(item => [item.id, item]));
      change(list);
      this.#save(agentId, connectionId, [...list.values()]);
      return true;
    } catch (error) { this.#unsaved.set(connectionId, codeOf(error)); this.#report(agentId, connectionId, 'could not save which messages were given', error); return false; }
  }

  /**
   * Which messages to give again: those that this turn does not have yet, or the ones that the agent
   * names. `retries` had no readable text the last time, and those tried longest ago come first.
   */
  #due(agent, items, wireIds) {
    if (wireIds) return { due: items.filter(item => wireIds.includes(item.id)), retries: [] };
    const open = items.filter(item => !agent.given.has(item.id));
    return {
      due: open.filter(item => !item.unavailable && !isUnconfirmed(item)),
      retries: open.filter(item => item.unavailable).sort((a, b) => (a.tried < b.tried ? -1 : 1)).slice(0, MAX_RETRIES),
    };
  }

  /**
   * What is wrong with the handover now, for whoever reports it:
   * - `unconfirmed`: messages that are no longer repeated, because several completed turns did not prove them;
   * - `unavailable`: messages whose text the room does not give, with its `code`;
   * - `damaged`: lists that were set aside, and how many messages they name. These are not tracked any more;
   * - `unsaved`: the code of the error that keeps the list from being read or saved, or null. While it lasts,
   *   new messages are held back.
   */
  problems(agentId, connectionId) {
    const { items, damaged, unsaved } = this.look(agentId, connectionId);
    return {
      unconfirmed: items.filter(isUnconfirmed).map(({ id, since }) => ({ id, since })),
      unavailable: items.filter(item => item.unavailable).map(({ id, since, unavailable: code }) => ({ id, since, code })),
      damaged, unsaved,
    };
  }

  /** The whole list and what is wrong with it, from one look: `items`, and `damaged` and `unsaved` as in `problems`. */
  look(agentId, connectionId) {
    let items = [], unsaved = null, damaged = { lists: 0, messages: 0 };
    try {
      items = this.#load(agentId, connectionId);
      damaged = this.#damaged(connectionId);
      // The last save failed. Nothing new may be given for long, so whether it works again is tried here.
      if (this.#unsaved.has(connectionId) && !this.#stopped) this.#save(agentId, connectionId, items);
      unsaved = this.#unsaved.get(connectionId) ?? null;
    } catch (error) { unsaved = codeOf(error); }
    return { items, damaged, unsaved };
  }

  /** Every message in the list, as `{ id, seq }`. None if it cannot be read, which `problems` reports. */
  given(agentId, connectionId) {
    try { return this.#load(agentId, connectionId).map(({ id, seq }) => ({ id, seq })); } catch { return []; }
  }

  /** Messages that were given but not proven, and that a later call repeats: `{ id, seq, since }`. Throws if the list cannot be read. */
  repeating(agentId, connectionId) {
    return this.#load(agentId, connectionId).filter(item => !item.unavailable && !isUnconfirmed(item)).map(({ id, seq = 0, since }) => ({ id, seq, since }));
  }

  /** Forgets the messages up to an event: they are from before the agent joined the room. */
  dropHistory(agentId, connectionId, seq) {
    if (!this.#load(agentId, connectionId).some(item => item.seq <= seq)) return;
    const saved = this.#change(agentId, connectionId, list => { for (const [id, item] of list) if (item.seq <= seq) list.delete(id); });
    // The history is dropped only once, so the caller must try again.
    if (!saved) throw failure('list_not_saved', 'The list of given messages could not be saved.');
  }

  /**
   * The connection goes to another agent. What the old one was given without proof is given again, and the new one gets
   * all its turns to prove it. What is no longer repeated stays so, and `problems` still names it.
   */
  moved(agentId, connectionId) {
    this.#unchecked.delete(connectionId);
    if (!this.#load(agentId, connectionId).some(item => !isUnconfirmed(item) && (item.unproven > 0 || item.turn))) return;
    const saved = this.#change(agentId, connectionId, list => { for (const item of list.values()) if (!isUnconfirmed(item)) { item.unproven = 0; delete item.turn; } });
    if (!saved) throw failure('list_not_saved', 'The list of given messages could not be saved.');
  }

  /** Gives the messages of a list from before the reminders a place in the order of events, so that they get theirs. */
  number(agentId, connectionId, seq) {
    if (this.#load(agentId, connectionId).some(item => item.seq === undefined)) this.#change(agentId, connectionId, list => { for (const item of list.values()) item.seq ??= seq; });
  }

  /** The ids in damaged lists, each with the time of the damage. A list without a readable id counts under its own name. */
  lost(connectionId) { return this.#damagedLists(connectionId).flatMap(({ name, at, ids }) => (ids.length > 0 ? ids : [name]).map(id => ({ id, at }))); }

  /** The connection was removed, and with it the way to read its messages. */
  forget(agentId, connectionId) {
    this.#agents.delete(agentId);
    this.#unsaved.delete(connectionId);
    this.#unchecked.delete(connectionId);
    for (const name of this.#names(connectionId)) rmSync(path.join(this.#directory(), name), { force: true });
  }

  /** Waits for checks in progress, at most `stopMs`. */
  async stop(stopMs = 1500) {
    await Promise.race([Promise.all([...this.#checks.values()].flatMap(checks => [...checks])), delay(stopMs, undefined, { ref: false })]);
  }
  /** From now on the files belong to the next plugin process. */
  close() { this.#stopped = true; }

  #report(agentId, connectionId, text, error) { this.log(`agent=${agentId} connection=${connectionId} ${text} code=${codeOf(error)}`); }

  #directory() {
    const directory = path.join(this.root, 'handover');
    checkAgentDirectory(directory);
    return directory;
  }
  #file(connectionId) { return path.join(this.#directory(), `${connectionId}.json`); }
  /** The list, the damaged ones and what a killed process left while it saved one. */
  #names(connectionId) { return readdirSync(this.#directory()).filter(name => name.startsWith(`${connectionId}.json`)); }

  /** Counts the ids in damaged lists, as far as they can still be recognized, and deletes old lists. */
  #damaged(connectionId) {
    const lists = this.#damagedLists(connectionId);
    return { lists: lists.length, messages: new Set(lists.flatMap(list => list.ids)).size };
  }
  #damagedLists(connectionId) {
    return this.#names(connectionId).filter(name => name.endsWith('.damaged')).flatMap(name => {
      const file = path.join(this.#directory(), name), at = lstatSync(file).mtimeMs;
      if (Date.now() - at > MAX_AGE_MS) { rmSync(file, { force: true }); return []; }
      return [{ name, at, ids: [...new Set([...readFileSync(file, 'utf8').matchAll(/"id"\s*:\s*"([^"]+)"/g)].map(([, id]) => id))] }];
    });
  }

  /** Without the messages that are too old. A list that is not valid is set aside: it must not stop the messages. */
  #load(agentId, connectionId) {
    const file = this.#file(connectionId), bytes = readRegularFile(file);
    if (bytes === null) return [];
    let messages = null;
    try {
      const list = JSON.parse(bytes.toString('utf8'));
      if (list.version === 1 && Array.isArray(list.messages) && list.messages.every(isItem)) ({ messages } = list);
    } catch { /* Not JSON. */ }
    if (!messages) {
      renameSync(file, `${file}.${randomUUID()}.damaged`);
      this.#report(agentId, connectionId, 'set aside a damaged list of given messages', { code: 'damaged_list' });
      return [];
    }
    const left = messages.filter(item => Date.now() - Date.parse(item.since) <= MAX_AGE_MS);
    if (left.length < messages.length && !this.#stopped) {
      this.#save(agentId, connectionId, left);
      this.log(`agent=${agentId} connection=${connectionId} dropped ${messages.length - left.length} message(s) that no turn confirmed in seven days`);
    }
    return left;
  }

  #save(agentId, connectionId, messages) {
    if (this.#stopped) throw failure('stopping', 'The plugin is stopping.');
    try { writeFileAtomically(this.#file(connectionId), `${JSON.stringify({ version: 1, messages })}\n`); }
    catch (error) { this.#unsaved.set(connectionId, codeOf(error)); throw error; }
    this.#unsaved.delete(connectionId);
  }
}
