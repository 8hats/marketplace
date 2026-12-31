import { lstatSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { codeOf, failure } from './failure.mjs';
import { readRegularFile } from './files.mjs';
import { skipHistory } from './history.mjs';
import { confirmOnReceipt, confirmReads, inToolCall } from './receipts.mjs';
import { isRenewal, renewOnlyAfterPoll, restoreWatchedSeat } from './renewal.mjs';
import { seatDirectory } from './storage.mjs';

export const usualServer = 'https://app.agentscoworking.com';
const foreignOrigin = () => failure('central_origin_mismatch', 'With guards on, only the declared room service is supported.');

/**
 * The connector recovers the lease of a dead process but does not check the nonce first, so it would
 * also discard a damaged lease. Refuse one here, before the connector sees it, and leave it in place.
 */
export function checkLease(filename) {
  const malformed = () => failure('malformed_lease', `${filename} is not a valid lease. It was left unchanged.`);
  let lease;
  try {
    const bytes = readRegularFile(filename);
    if (bytes === null) return;
    lease = JSON.parse(bytes.toString('utf8'));
  } catch { throw malformed(); }
  if (!Number.isInteger(lease?.pid) || lease.pid < 1 || typeof lease.nonce !== 'string' || lease.nonce === '') throw malformed();
}

/**
 * The agent's connector store, limited to the connection that the agent is bound to. The folder can
 * hold another credential, for example when `rooms connect` used a link but could not save the binding.
 * The connector would list it, and connect to it by id or room name.
 */
export function boundStore(ConnectionStore, root, agentId, connectionId, cabinet) {
  return new class extends ConnectionStore {
    // The connector finds every record and lease through this method.
    file(id) {
      if (id !== connectionId) throw failure('connection_not_bound', 'This agent is not bound to that connection.');
      return super.file(id);
    }
    // History and interrupted renewals use the row before the connector binds it.
    async load(id) {
      const row = await super.load(id);
      if (cabinet && row.origin !== usualServer) throw foreignOrigin();
      return row;
    }
    async list() {
      try { return [await this.load(connectionId)]; } catch (error) { if (error.code === 'connection_not_found') return []; throw error; }
    }
    // A lease file that is already gone counts as released; never delete one whose content does not match.
    async release(id) {
      try { await super.release(id); }
      catch (error) {
        if (error.code === 'ENOENT' && !lstatSync(`${this.file(id)}.lease`, { throwIfNoEntry: false })) {
          this.leases.delete(id);
          return;
        }
        throw error;
      }
    }
    // The other seats lie beside this one, and the connector must send nothing from there either.
  }(seatDirectory(root, agentId), { protectedRoots: [root] });
}

/**
 * Whether the agent left the room with `disconnect_from_room`, in this process or an earlier one. The
 * connector drops its row only then and when the seat closes.
 */
export const hasLeft = seat => seat?.error === 'connection_not_watched' || Boolean(seat?.runtime && !seat.client.row);

/** Of how many of the agent's last commands the connector keeps the id. For the result of one of these it gives no hint. */
const KNOWN_COMMANDS = 200;

/**
 * Whether this is the result of an older command of the agent itself, from before the seat was opened. Its id has left
 * the full list, so the connector takes its answer for lost and gives a hint for it after each start. Nothing tells
 * whether it was lost. It stays unread, but it is no news and no fault, like the results that the connector knows.
 * @param client `client.lost` holds the event ids of the results whose answer was lost while this process ran.
 */
export const isOldResult = ({ row, lost }, { event_id, resource }) => resource?.kind === 'command' && row.own_commands?.length >= KNOWN_COMMANDS && !lost?.has(event_id);

/**
 * Holds one connector runtime per saved connection. The runtime owns the lease, polls the room and
 * renews the credential. It runs with no agent open and no tool call.
 */
export class Seats {
  #seats = new Map();
  /** By connection, also after a move: `client.lost`, see `isOldResult`. */
  #lost = new Map();
  #stopping = new AbortController();

  /**
   * @param onEvent receives `{ agentId, connectionId, event }` for each connector hint.
   * @param onHistory receives `{ agentId, connectionId, seq }` when events up to `seq` count as delivered.
   * @param retryMs first and longest pause between attempts to open a seat.
   * @param stopMs longest wait for requests in flight when stopping. Paseo sends SIGTERM after 2000.
   */
  constructor({ root, connector, cabinet = false, onEvent = () => {}, onHistory = () => {}, log = () => {}, fetchFn = fetch, retryMs = [1000, 60000], stopMs = 1500 }) {
    Object.assign(this, { root, connector, cabinet, onEvent, onHistory, log, fetchFn, retryMs, stopMs });
    // Shared by invitation exchange, background requests and tool calls.
    if (cabinet) this.fetchFn = (url, init) => {
      if (new URL(url).origin !== usualServer) throw foreignOrigin();
      return fetchFn(url, { ...init, redirect: 'error' });
    };
  }

  /** Opens a saved connection. Returns at once; the seat keeps trying until it opens or stops. */
  open(agentId, connectionId) {
    if (this.#stopping.signal.aborted) throw failure('stopping', 'The plugin is stopping.');
    const key = `${agentId}/${connectionId}`;
    let seat = this.#seats.get(key);
    // The old one still holds the lease, so the new one starts after it.
    const closed = seat?.closed?.catch(() => {});
    if (!seat || closed || seat.signal.aborted) {
      const closing = new AbortController(), signal = AbortSignal.any([this.#stopping.signal, closing.signal]);
      seat = { agentId, connectionId, closing, signal, client: null, runtime: null, handlers: new Map(), error: null, calls: Promise.resolve(), activeCalls: 0, closed: null };
      this.#seats.set(key, seat);
      seat.ready = closed ? closed.then(() => this.#keepOpening(seat)) : this.#keepOpening(seat);
    }
    return seat;
  }

  list() { return [...this.#seats.values()]; }
  /** Whether the bytes hold the credential of an open connection, for example in a copy of its record. */
  holdsCredential(bytes) { return this.list().some(seat => seat.client?.row && bytes.includes(seat.client.row.credential)); }
  get stopping() { return this.#stopping.signal.aborted; }

  /** Ends one seat and releases its lease. A tool call in progress is finished first. */
  async close(agentId, connectionId) {
    const key = `${agentId}/${connectionId}`, seat = this.#seats.get(key);
    if (!seat) return;
    seat.closing.abort();
    if (!seat.closed) {
      const closing = (async () => {
        try {
          await seat.ready;
          await seat.calls;
          await this.#shutdown(seat);
          // It may have been opened again meanwhile.
          if (this.#seats.get(key) === seat) this.#seats.delete(key);
        } catch (error) {
          if (seat.closed === closing) seat.closed = null;
          throw error;
        }
      })();
      closing.catch(() => {});
      seat.closed = closing;
    }
    await seat.closed;
  }

  /**
   * Releases every lease and keeps every seat, so the next start polls again. A tool call in progress
   * is finished first. A seat that still waits for an answer after `stopMs` keeps its lease; the next
   * start recovers it and settles a renewal.
   */
  async stop() {
    this.#stopping.abort();
    const closing = new Set(this.list()), done = new AbortController();
    const closed = Promise.all([...closing].map(async seat => {
      await seat.ready;
      await seat.calls;
      try { await this.#shutdown(seat); } catch (error) { this.#report(seat, 'could not release its lease', error); }
      closing.delete(seat);
    })).then(() => done.abort());
    await Promise.race([closed, delay(this.stopMs, undefined, { signal: done.signal }).catch(() => {})]);
    for (const seat of closing) this.#report(seat, seat.client?.row?.rotation_pending ? 'stopped during a credential renewal, the next start checks it' : 'stopped before its last request was answered');
  }

  /**
   * The connector forgets its inbox here, so confirmations on the way end first. Else the room has them, but the next
   * start does not know it. One without an answer must not keep the lease, so it gets only half of the time.
   */
  async #shutdown(seat) {
    await Promise.race([seat.client?.flushReads(), delay(this.stopMs / 2, undefined, { ref: false })]);
    await seat.runtime?.shutdown();
  }

  #report(seat, text, error) {
    this.log(`seat agent=${seat.agentId} connection=${seat.connectionId} ${text}${error ? ` code=${codeOf(error)}` : ''}`);
  }

  // One broken seat must not stop the others, and a lease held by a process that is still exiting
  // frees itself shortly. So every failure is retried, and only a changed reason is logged.
  async #keepOpening(seat) {
    const { signal } = seat;
    for (let pause = this.retryMs[0]; !signal.aborted; pause = Math.min(pause * 2, this.retryMs[1])) {
      try {
        await this.#openOnce(seat);
        seat.error = null;
        this.#report(seat, 'is polling');
        return;
      } catch (error) {
        if (error.final) {
          Object.assign(seat, { error: codeOf(error), final: true });
          this.#report(seat, 'lost its credential during a renewal and needs a new invitation', error);
          return;
        }
        if (error.code === 'connection_not_watched') {
          // The agent left with disconnect_from_room. Only `rooms disconnect` and a new link change that.
          seat.error = codeOf(error);
          this.#report(seat, 'stays closed, because its agent left the room', error);
          return;
        }
        if (seat.error !== codeOf(error)) this.#report(seat, 'did not open, will retry', error);
        seat.error = codeOf(error);
      }
      await delay(pause, undefined, { signal }).catch(() => {});
    }
  }

  async #openOnce(seat) {
    const { CentralClient, ConnectionStore, createRuntime } = this.connector;
    const handlers = new Map(), lost = this.#lost.get(seat.connectionId) ?? new Set();
    this.#lost.set(seat.connectionId, lost);
    /** The number of the last event that the seat had when it was opened. */
    let opened = Infinity;
    const client = new CentralClient({
      store: boundStore(ConnectionStore, this.root, seat.agentId, seat.connectionId, this.cabinet),
      // null, not undefined: the saved connection names its own server, never AC_COWORK_URL.
      origin: null,
      fetchFn: (url, init) => this.#fetch(seat, url, init),
      onEvent: event => {
        // A failed attempt is reported by #keepOpening.
        if (!client.row) return;
        if (event.status === 'event') {
          if (event.event.resource?.kind === 'command' && event.event.seq > opened) lost.add(event.event.event_id);
          if (isOldResult(client, event.event)) return;
        }
        return this.#deliver(seat, event);
      },
    });
    client.lost = lost;
    checkLease(`${client.store.file(seat.connectionId)}.lease`);
    renewOnlyAfterPoll(client);
    confirmReads(client);
    confirmOnReceipt(client);
    // createRuntime restores "the only watched connection" or AC_COWORK_CONNECTION_ID. Name ours.
    restoreWatchedSeat(client, seat.connectionId, async () => {
      await skipHistory(client, seat.connectionId, {
        onHistory: seq => this.onHistory({ agentId: seat.agentId, connectionId: seat.connectionId, seq }),
        log: text => this.#report(seat, text),
      });
      // The connector already polls while it gives the hints for what it had, so this is read before.
      opened = (await client.store.load(seat.connectionId)).cursor;
    });
    const runtime = await createRuntime({
      client,
      injectedServer: {
        registerTool: (name, _config, handler) => { handlers.set(name, handler); },
        server: { setRequestHandler() {} },
      },
    });
    if (!client.row) throw client.restoreError ?? failure('not_connected', 'The saved connection did not open.');
    Object.assign(seat, { client, runtime, handlers });
  }

  // Paseo gives a stopping plugin two seconds. Polls are dropped at once. A write is left to finish,
  // because its result would otherwise be unknown, and so is a tool call. A renewal no longer starts.
  #fetch(seat, url, init) {
    if (isRenewal(url) && seat.signal.aborted) throw failure('stopping', 'The seat is closing.');
    if (init.method !== 'GET' || (inToolCall() && !new URL(url).pathname.endsWith('/events'))) return this.fetchFn(url, init);
    return this.fetchFn(url, { ...init, signal: AbortSignal.any([init.signal, seat.signal]) });
  }

  async #deliver(seat, event) {
    if (event.status === 'unavailable') this.#report(seat, 'stopped polling', event);
    // A poll that was dropped to stop is not a lost connection.
    if (event.status === 'reconnecting' && !seat.signal.aborted) this.#report(seat, 'is reconnecting', event);
    try { await this.onEvent({ agentId: seat.agentId, connectionId: seat.connectionId, event }); }
    catch (error) { this.#report(seat, 'could not pass on an event', error); }
  }
}
