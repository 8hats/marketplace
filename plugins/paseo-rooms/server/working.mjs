import { codeOf } from './failure.mjs';

// The author of a message can see that an agent that received it is working. The room shows this for 90 seconds after
// each call, so the plugin repeats the call while the turn goes on, and ends it with an empty list. If the plugin, the
// computer or the network stops, nothing is repeated and the room ends it by itself. Only ids of messages are sent.

/** The room accepts no longer list. */
const MAX_IDS = 50;
/** Nobody knows whether the room has carried out the call. */
const UNANSWERED = ['central_unavailable', 'cancelled'];
/** The call may work a little later. After any other error it is not made again in this turn. */
const PASSING = [...UNANSWERED, 'rate_limited'];

/** After a move the connection keeps its id but belongs to another agent. */
const keyOf = ({ agentId, connectionId }) => `${agentId}/${connectionId}`;
/** Whether the seat is closed or is being closed. The connector drops its row when it closes. */
const isClosed = ({ signal, client }) => signal.aborted || !client?.row || Boolean(client.disconnecting);

/** Tells the room which messages an agent is working on, for as long as the turn runs that received them. */
export class Working {
  /** By agent: the id of its running turn. After a restart of the plugin it is not known until the next turn. */
  #turns = new Map();
  /**
   * By agent and connection: `turn` is the one whose messages are shown, or null. `held` tells whether the room may still
   * show a list, `over` that its turn is over, `due` whether a list must be sent, and `off` that nothing more is sent in
   * this turn. `left` is aborted once nothing at all may be sent any more, also not what is under way.
   */
  #marks = new Map();
  /** By agent and connection: those whose room has said that it knows the call. */
  #able = new Set();
  /** By agent and connection, after a call without success: `until` when nothing is asked, and the last `pause`. */
  #waits = new Map();
  #stopped = false;

  /**
   * @param activity tells what an agent does now, see `Wakes.activity`. Only `busy` lets a call be repeated.
   * @param longestMs how far the pause grows while calls fail that may work later.
   * @param answerMs how long a call may take. The end of a turn waits for a call that is still under way.
   */
  constructor({ activity, log = () => {}, repeatMs = 30000, longestMs = 300000, answerMs = 10000 }) { Object.assign(this, { activity, log, repeatMs, longestMs, answerMs }); }

  /** The end of the turn before may be reported later, or never, so this ends it too. */
  turnStarted(agentId, turnId) {
    void this.ended(agentId);
    this.#turns.set(agentId, turnId);
  }

  /** The next turn may have started before this one was reported. Then there is nothing left to end. */
  turnEnded(agentId, turnId) { if (this.#turns.get(agentId) === turnId) void this.ended(agentId); }

  /**
   * Messages from others that the agent has received in this turn, and that the room has accepted as confirmed, the
   * newest last. Returns at once: neither the agent nor its next call waits for the room.
   */
  arrived(seat, turn, ids) {
    const { agentId, connectionId } = seat, key = keyOf(seat);
    if (this.#stopped || !turn || this.#turns.get(agentId) !== turn) return;
    if (!this.#marks.has(key)) this.#marks.set(key, { agentId, connectionId, turn: null, ids: new Set(), held: false, over: false, due: false, off: false, sending: false, left: new AbortController(), done: null, timer: null, check: null });
    const mark = this.#marks.get(key), before = mark.turn === turn ? mark.ids.size : 0;
    if (mark.turn !== turn) Object.assign(mark, { turn, ids: new Set(), off: false });
    mark.seat = seat;
    // Also in this order when it had some of them before.
    for (const id of ids) { mark.ids.delete(id); mark.ids.add(id); }
    if (mark.off || mark.ids.size === before) return;
    mark.due = true;
    void this.#send(mark);
  }

  /**
   * The turn is over, the agent was archived, or `connectionId` alone is being disconnected.
   * @returns a promise that ends once the room has been told, or cannot be told. It never fails.
   */
  async ended(agentId, connectionId = null) {
    if (connectionId === null) this.#turns.delete(agentId);
    else this.#able.delete(keyOf({ agentId, connectionId }));
    await Promise.all([...this.#marks.values()].filter(mark => mark.agentId === agentId && (connectionId === null || mark.connectionId === connectionId)).map(mark => {
      this.#clear(mark);
      return this.#send(mark);
    }));
    // Only now: a call that was still under way may have failed and set it again.
    if (connectionId !== null) this.#waits.delete(keyOf({ agentId, connectionId }));
  }

  /** The connection does not belong to this agent any more, so nothing can be sent for it. The room ends what it shows. */
  forget(agentId, connectionId) {
    const key = keyOf({ agentId, connectionId }), mark = this.#marks.get(key);
    if (mark) this.#clear(mark).left.abort();
    this.#marks.delete(key);
    this.#able.delete(key);
    this.#waits.delete(key);
  }

  /** Sends nothing more, also no end: the room ends what it shows by itself. */
  stop() {
    this.#stopped = true;
    for (const mark of this.#marks.values()) this.#clear(mark).left.abort();
  }

  #clear(mark) {
    clearTimeout(mark.timer);
    return Object.assign(mark, { turn: null, ids: new Set(), over: true, due: false, check: null, timer: null });
  }

  /** Counts from the start of a call, so that a slow answer does not delay the next one. */
  #repeatLater(mark, ms = this.repeatMs) {
    clearTimeout(mark.timer);
    mark.timer = setTimeout(() => { void this.#repeat(mark); }, ms);
    mark.timer.unref?.();
  }

  /** Asks beside the calls, not between them: Paseo may never answer, and the end must not wait for that. */
  async #repeat(mark) {
    this.#repeatLater(mark);
    const check = mark.check = {};
    let found = null;
    try { found = await this.activity(mark.agentId); } catch { /* Not known. */ }
    // A late answer says nothing about now. The end of the turn also makes it one.
    if (mark.check !== check || found !== 'busy') return;
    mark.due = true;
    await this.#send(mark);
  }

  /** One call after another for each connection. What changes meanwhile is sent after it. */
  #send(mark) {
    if (!mark.sending) {
      mark.sending = true;
      mark.done = this.#sendAll(mark);
    }
    return mark.done;
  }

  async #sendAll(mark) {
    // After `left` is aborted, each call fails before it is sent.
    while (true) {
      // First the end, also when the next turn has begun during a call: the room may refuse what that one received.
      if (mark.held && mark.over) {
        mark.held = false;
        // If this fails, the room ends it by itself.
        try { await this.#post(mark, []); } catch { /* See above. */ }
      } else if (mark.turn !== null && mark.due && !mark.off) {
        const wait = (this.#waits.get(keyOf(mark))?.until ?? 0) - Date.now();
        if (wait > 0) { this.#repeatLater(mark, wait); break; }
        Object.assign(mark, { due: false, over: false });
        this.#repeatLater(mark);
        await this.#show(mark, mark.turn);
      } else break;
    }
    mark.sending = false;
    if (mark.turn === null && this.#marks.get(keyOf(mark)) === mark) this.#marks.delete(keyOf(mark));
  }

  async #show(mark, turn) {
    // The agent may get the seat back in this turn, so the repeats go on.
    if (isClosed(mark.seat)) return;
    const key = keyOf(mark), before = mark.held;
    try {
      if (!this.#able.has(key)) {
        const session = await this.#request(mark, '/session');
        // An older room, or one that has not told its people yet. The next turn asks again.
        if (session?.working_marks !== true) { this.#giveUp(mark, turn); return; }
        // A disconnect or a move has ended the turn here, and what the room said does not count after it.
        if (mark.turn !== turn) return;
        this.#able.add(key);
      }
      // Without an answer nobody knows whether the room shows it, so the end is sent then too.
      mark.held = true;
      await this.#post(mark, [...mark.ids].slice(-MAX_IDS));
      this.#waits.delete(key);
    } catch (error) {
      // After a move or a stop this is nobody's fault, and it says nothing about a connection that has come back since.
      if (mark.left.signal.aborted || isClosed(mark.seat)) return;
      // The room shows what it showed before.
      if (!UNANSWERED.includes(error.code)) mark.held = before;
      if (PASSING.includes(error.code)) {
        // Also when messages arrive meanwhile or the next turn begins: a room in trouble gets fewer calls, not more.
        const pause = Math.min((this.#waits.get(key)?.pause ?? this.repeatMs / 2) * 2, this.longestMs), wait = Math.max(pause, error.retry_after_ms ?? 0);
        this.#waits.set(key, { until: Date.now() + wait, pause });
        if (mark.turn === turn) this.#repeatLater(mark, wait);
        return;
      }
      this.#able.delete(key);
      this.#giveUp(mark, turn);
      this.log(`seat agent=${mark.agentId} connection=${mark.connectionId} could not tell the room that the agent is working code=${codeOf(error)}`);
    }
  }

  #giveUp(mark, turn) {
    if (mark.turn !== turn) return;
    clearTimeout(mark.timer);
    Object.assign(mark, { off: true, check: null });
  }

  #post(mark, ids) { return this.#request(mark, '/working', { method: 'POST', body: { message_ids: ids } }); }
  async #request(mark, route, options = {}) {
    return mark.seat.client.request(route, { ...options, signal: AbortSignal.any([AbortSignal.timeout(this.answerMs), mark.left.signal]) });
  }
}
