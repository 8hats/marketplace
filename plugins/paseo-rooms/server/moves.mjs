import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { codeOf, failure } from './failure.mjs';
import { readRegularFile, writeFileAtomically } from './files.mjs';
import { Replies } from './replies.mjs';
import { boundStore, checkLease } from './seats.mjs';
import { checkAgentDirectory, SEAT_DISCONNECTING, seatDirectory } from './storage.mjs';

// A connection moves to another agent of this computer: the same member of the room, with everything unread.
// The plugin makes the new credential itself and saves it before it asks the room, which gets only its hash. The
// room ends every old credential and accepts the new one in a single step. So a lost answer costs nothing: the
// plugin asks with the new credential whether that step was made. Until it knows, neither agent has the seat.
//
// `bindings.json` says that a move is on its way, and the plugin goes on with it after a restart. The order is:
// binding of the old agent -> record of the new agent -> the room -> binding of the new agent -> old record deleted.

/** These fail before a request is sent. */
const NOT_SENT = ['dns', 'refused', 'tls'];
/** Refusals that pass by themselves. Every other 4xx answer to a valid credential is final. */
const PASSING = [408, 425, 429];
const statusOf = error => error.diagnostic?.http_status ?? null;
/** The room checks the credential first. It answers 401 only if it does not know it, or no longer, or was itself deleted. */
const isUnknown = error => statusOf(error) === 401;
/** This build of the plugin sends nothing to the server of the connection. */
const isForeign = error => error.code === 'central_origin_mismatch';
/** The connection or its room has ended: 404 after its removal, 409 in a closed room. A proxy may answer 404 as well. */
const hasEnded = error => statusOf(error) === 404 || (statusOf(error) === 409 && error.code === 'invalid_state');
const isRefusal = error => statusOf(error) >= 400 && statusOf(error) < 500 && !PASSING.includes(statusOf(error));

/** Ends a move without a change of its owner: the old agent keeps the seat. */
const refused = (code, message) => failure(code, message, { refused: true });
const lost = () => refused('seat_lost', 'The room service accepts no credential of this connection, so it is lost. Run "rooms disconnect" for the old agent and connect the new one with a new link.');
const refusedByRoom = error => refused(codeOf(error), `The room service refused the move. ${STAYS}`);
const STAYS = 'The connection was not moved, and the old agent keeps it.';

export class Moves {
  /** By old agent: `{ to, connectionId, control, error, ended }` of the moves that this process works on. */
  #runs = new Map();
  #stopping = false;

  /**
   * @param onMoved called with the old agent, the new one and the connection once the seat belongs to the new one, before it is opened.
   * @param onResumed called with the new agent after a move that no command waits for, once the seat is opened.
   * @param onStep called after each saved step, for tests of an interruption there.
   * @param retryMs first and longest pause between attempts.
   */
  constructor({ root, bindings, handover, wakes, log = () => {}, onMoved = () => {}, onResumed = () => {}, onStep = () => {}, retryMs = [2000, 60000] }) {
    Object.assign(this, { root, bindings, handover, wakes, log, onMoved, onResumed, onStep, retryMs, seats: null });
  }

  /**
   * Saves that the connection moves, and starts. Throws if that cannot be saved.
   * @returns a promise of true once it has moved, or of false if this process stopped working on it. It fails if the
   * old agent keeps the seat.
   */
  start(agentId, connectionId, to) {
    this.wakes.moving(agentId, connectionId, { id: randomUUID(), to });
    this.#report(agentId, connectionId, `starts to move to agent=${to}`);
    this.onStep('started');
    return this.#run(agentId, connectionId, true);
  }

  /** Goes on with the moves that no run of this process works on, and cleans up after finished ones. */
  resume() {
    if (this.#stopping) return;
    for (const { agentId, connection: { connection_id, move, reason } } of this.bindings.list()) {
      if (reason === SEAT_DISCONNECTING) continue;
      if (move?.from) {
        this.onMoved(move.from, agentId, connection_id);
        this.#cleanUp(move.from, agentId, connection_id);
        this.onResumed(agentId);
      }
      if (move?.to && !this.#runs.has(agentId)) this.#run(agentId, connection_id, false).then(moved => { if (moved) this.onResumed(move.to); }, () => { /* It is in the log. */ });
    }
  }

  /** Why the last attempt did not finish, or null. */
  problem(agentId) { return this.#runs.get(agentId)?.error ?? null; }

  /** Signals a running move to stop without waiting for it. Returns a promise that settles when the run ends. */
  abort(agentId) {
    const run = this.#runs.get(agentId);
    run?.control.abort();
    return run?.ended ?? Promise.resolve();
  }

  /** Stops working on a move. It may have ended just before. */
  async cancel(agentId) {
    await this.abort(agentId);
  }

  /** Deletes what a move prepared for its new agent. */
  discard(to, connectionId) { this.#delete(to, connectionId); }

  /** Works on nothing from now on, and waits for what is in progress. The next process goes on. */
  async stop(stopMs = 1500) {
    this.#stopping = true;
    const runs = [...this.#runs.values()];
    for (const run of runs) run.control.abort();
    await Promise.race([Promise.all(runs.map(run => run.ended)), delay(stopMs, undefined, { ref: false })]);
  }

  #report(agentId, connectionId, text, error) { this.log(`seat agent=${agentId} connection=${connectionId} ${text}${error ? ` code=${codeOf(error)}` : ''}`); }

  #run(agentId, connectionId, fresh) {
    const { id, to } = this.bindings.connections(agentId).find(connection => connection.connection_id === connectionId).move;
    const run = { id, agentId, to, connectionId, fresh, asked: false, control: new AbortController(), error: null };
    this.#runs.set(agentId, run);
    const work = this.#keepTrying(run).finally(() => { if (this.#runs.get(agentId) === run) this.#runs.delete(agentId); });
    run.ended = work.then(() => {}, () => {});
    return work;
  }

  async #keepTrying(run) {
    const { agentId, connectionId, to, control: { signal } } = run;
    let given = false;
    for (let pause = this.retryMs[0]; !given && !signal.aborted; pause = Math.min(pause * 2, this.retryMs[1])) {
      try {
        await this.#attempt(run);
        given = true;
        break;
      } catch (error) {
        if (signal.aborted) break;
        // The owner still waits for the command, and the room was not asked. So it is simply not done.
        const ends = error.refused || (run.fresh && !run.asked);
        if (ends && this.#giveUp(run, error)) throw error.refused ? error : failure(codeOf(error), `${NOT_SENT.includes(error.diagnostic?.category) ? 'The room service cannot be reached' : 'The move could not be prepared'}. ${STAYS}`);
        const waits = isForeign(error) && !error.refused;
        if (run.error !== codeOf(error)) this.#report(agentId, connectionId, `has not moved to agent=${to} yet, ${waits ? 'a plugin that uses its server can go on' : 'will retry'}`, error);
        run.error = codeOf(error);
        // The room may have been asked by another build, so only that one can find out who has the seat.
        if (waits) await new Promise(resolve => { signal.addEventListener('abort', resolve, { once: true }); });
      }
      await delay(pause, undefined, { signal }).catch(() => {});
    }
    // From here on the seat belongs to the new agent, so nothing may be given up any more.
    if (given) this.#finish(run);
    return given;
  }

  /** One attempt up to the answer of the room. It repeats what an earlier one did, with the same result. */
  async #attempt(run) {
    const { agentId, to, connectionId, control: { signal } } = run, { CentralClient, ConnectionStore } = this.seats.connector;
    // A tool call in progress is finished first. If the lease is not released, `acquire` says so.
    await this.seats.close(agentId, connectionId).catch(() => {});
    signal.throwIfAborted();
    const directory = seatDirectory(this.root, agentId), store = boundStore(ConnectionStore, this.root, agentId, connectionId, this.seats.cabinet);
    checkAgentDirectory(directory);
    checkLease(`${store.file(connectionId)}.lease`);
    // An earlier plugin process that is still ending may write to this record until it releases the lease.
    await store.acquire(connectionId);
    try {
      signal.throwIfAborted();
      const row = await store.load(connectionId).catch(error => {
        // Nothing was sent. Without a prepared credential nothing was sent earlier either.
        if (isForeign(error) && !this.#prepared(run)) throw refused(error.code, `This plugin does not use the room service of this connection. ${STAYS}`);
        throw error;
      });
      signal.throwIfAborted();
      const client = new CentralClient({ store, origin: null, fetchFn: this.seats.fetchFn });
      const request = (route, secret, more) => client.request(route, { origin: row.origin, credential: secret, signal, ...more });
      let next = this.#prepared(run);
      // The room may know this one already. Another one would lose the seat.
      if (next) run.asked = true;
      else {
        await this.#checkRoom(row, request);
        signal.throwIfAborted();
        next = this.#prepare(run, row);
      }
      this.onStep('prepared');
      const answer = await this.#ask(run, (secret, body) => request('/seat/move', secret, { method: 'POST', body }), row.credential, next.credential);
      signal.throwIfAborted();
      this.onStep('asked');
      if (answer) this.#save(to, { ...next, credential_id: answer.credential_id, expires_at: answer.expires_at });
      this.onStep('completed');
      this.handover.moved(agentId, connectionId);
      new Replies(this.root, agentId).moved(to);
      this.bindings.finishMove(agentId, connectionId);
      this.onStep('given');
    } finally { await store.release(connectionId).catch(error => this.#report(agentId, connectionId, 'could not release its lease', error)); }
  }

  /**
   * The record that an earlier attempt of this move saved for the new agent, or null if it is absent or damaged. Any
   * other failure to read it passes and must be tried again: it may hold the only credential that the room still accepts.
   */
  #prepared({ id, to, connectionId }) {
    const directory = seatDirectory(this.root, to);
    checkAgentDirectory(directory, { create: true });
    const bytes = readRegularFile(path.join(directory, `${connectionId}.json`));
    let saved = null;
    try { saved = JSON.parse(bytes); } catch { /* Damaged. */ }
    return saved?.move_id === id ? saved : null;
  }

  /** Before anything is prepared: whether there is a seat to move, and whether the room can move it. */
  async #checkRoom(row, request) {
    if (row.watch_enabled !== true) throw refused('left_by_agent', `The old agent has left the room. ${STAYS}`);
    let session;
    try { session = await request('/session', row.credential); }
    catch (error) {
      if (isUnknown(error)) throw lost();
      throw isRefusal(error) ? refusedByRoom(error) : error;
    }
    if (session?.seat_move !== true) throw refused('move_not_supported', `The room service cannot move connections yet. ${STAYS}`);
  }

  /** Saves the record for the new agent, with a credential that the room does not know yet. */
  #prepare({ id, to }, row) {
    const next = { ...row, credential: randomBytes(32).toString('base64url'), credential_id: null, rotation_pending: false, move_id: id };
    this.#save(to, next);
    return next;
  }

  /**
   * Asks the room to accept the new credential instead of all old ones. After any doubt the new one asks first: if the
   * room knows it, the seat has moved. Only a clear answer ends the move.
   * @returns the answer of the room, or null if the seat has moved and then ended, so that no answer will come.
   */
  async #ask(run, request, old, next) {
    const body = { move_id: run.id, successor_sha256: createHash('sha256').update(next).digest('hex') };
    const send = async secret => {
      const answer = await request(secret, body);
      if (answer?.move_id !== run.id || typeof answer.credential_id !== 'string' || !Number.isFinite(Date.parse(answer.expires_at))) throw failure('invalid_central_response', 'The room answered with something else than a move.');
      return answer;
    };
    /** Null if the room does not know the credential. */
    const ask = async secret => { try { return await send(secret); } catch (error) { if (isUnknown(error)) return null; throw error; } };
    /** Whether the room knows the new credential, after any doubt: `{ answer }`, or null if it does not. */
    const settle = async () => {
      try {
        const answer = await ask(next);
        return answer && { answer };
      } catch (error) {
        if (!hasEnded(error)) throw error;
        // If the room knows the new credential, it no longer knows the old one. A proxy cannot tell them apart.
        const answer = await ask(old).catch(() => { throw error; });
        return { answer };
      }
    };
    if (run.asked) {
      const moved = await settle();
      if (moved) return moved.answer;
    }
    const before = run.asked;
    run.asked = true;
    try {
      const moved = await ask(old);
      if (moved) return moved;
    } catch (error) {
      if (isRefusal(error)) {
        // The first request of a move was refused, so nothing has moved. After a lost answer that is not certain: an
        // earlier request may have arrived meanwhile, and this one is refused because of it. Then the new credential
        // decides, and only by 401. A proxy may answer 404 to both although the seat has moved.
        const moved = before ? await settle() : null;
        if (moved) return moved.answer;
        throw refusedByRoom(error);
      }
      if (NOT_SENT.includes(error.diagnostic?.category)) run.asked = before;
      throw error;
    }
    // An earlier request may have arrived between the two.
    const moved = await settle();
    if (moved) return moved.answer;
    throw lost();
  }

  #finish({ agentId, to, connectionId }) {
    this.#report(agentId, connectionId, `has moved to agent=${to}`);
    this.onMoved(agentId, to, connectionId);
    this.#cleanUp(agentId, to, connectionId);
    this.wakes.moved(agentId, to, connectionId);
  }

  /** The room no longer accepts the old agent's credential, but it is a secret all the same. */
  #cleanUp(from, to, connectionId) {
    try {
      this.#delete(from, connectionId);
      this.onStep('deleted');
      this.bindings.update(to, connectionId, { move: undefined });
    } catch (error) { this.#report(from, connectionId, 'could not delete its old credential, the next start tries again', error); }
  }

  /** @returns whether it is saved that the old agent keeps the seat. If not, the move goes on. */
  #giveUp({ agentId, connectionId, to }, reason) {
    if (this.bindings.connections(agentId).some(item => item.connection_id === connectionId && item.reason === SEAT_DISCONNECTING)) return false;
    try {
      this.#delete(to, connectionId);
      this.onStep('discarded');
      this.wakes.staying(agentId, connectionId);
    } catch (error) { this.#report(agentId, connectionId, 'could not give up its move', error); return false; }
    this.#report(agentId, connectionId, `stays, the move to agent=${to} was given up`, reason);
    return true;
  }

  #save(agentId, row) {
    const directory = seatDirectory(this.root, agentId);
    checkAgentDirectory(directory);
    writeFileAtomically(path.join(directory, `${row.connection_id}.json`), JSON.stringify(row));
  }

  #delete(agentId, connectionId) {
    const directory = seatDirectory(this.root, agentId);
    checkAgentDirectory(directory);
    rmSync(path.join(directory, `${connectionId}.json`), { force: true });
  }
}
