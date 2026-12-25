import { randomBytes } from 'node:crypto';
import { chmodSync, rmSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createConnect, createTurns } from './connect.mjs';
import { codeOf, failure, problemOf } from './failure.mjs';
import { writeFileAtomically } from './files.mjs';
import { hasLeft, usualServer } from './seats.mjs';
import { sameToken, socketFile } from './shims.mjs';
import { checkAgentDirectory, checkAgentId, seatDirectory } from './storage.mjs';

/** Links are accepted only from this server, or from the one in AC_COWORK_URL. A link alone cannot choose who the agent talks to. */
const originOf = link => { try { return new URL(link).origin; } catch { return null; } };

/** Paseo's own background items, such as a schedule. They outlive a reopened agent. */
const ownedByPaseo = item => /^(heartbeat|daemon):/.test(item.id);

/** The connector's errors carry only a code. Whether the link is spent is what the owner must know. */
function explain(error, name) {
  if (error.code === 'invalid_invitation') return failure('invalid_invitation', 'This is not an invitation link for an agent, or the link was used before. Ask for a new one.');
  if (error.code === 'expired') return failure('expired', 'The invitation link has expired. Ask for a new one.');
  // These fail before the request with the link is sent.
  if (['dns', 'refused', 'tls'].includes(error.diagnostic?.category)) return failure('central_unavailable', 'The room service cannot be reached. The link was not used.');
  if (error.exchange_uncertain) return failure('link_maybe_used', `The room service gave no usable answer (${codeOf(error)}), so the link may be used up. If the room lists "${name}", remove it there, and ask for a new link.`);
  return failure(codeOf(error), 'The connection was not made. The link was not used.');
}

/**
 * Writes the `rooms` command and the file that lets it reach this plugin process. The command finds
 * that file next to itself, so it needs no setting when the storage folder is not the usual one.
 */
export function installCommand(root, source, node) {
  // undefined keeps the ordinary command. null means Cabinet found no safe
  // interpreter. Replace any previous launcher with non-executable source,
  // while keeping the authenticated owner socket available for status.
  if (node !== undefined) {
    if (!source.startsWith('#!/usr/bin/env node\n')) throw failure('invalid_command', 'Unknown rooms interpreter.');
    source = (node ? '#!' + node : '') + source.slice(source.indexOf('\n'));
  }
  const directory = path.join(root, 'runtime'), command = path.join(directory, 'rooms.mjs'), token = randomBytes(32).toString('base64url');
  writeFileAtomically(command, source);
  if (node !== null) chmodSync(command, 0o700);
  writeFileAtomically(path.join(directory, 'owner.json'), `${JSON.stringify({ socket: socketFile(root), token })}\n`);
  return token;
}

/** Carries out the owner's commands: connect an agent to a room, show the connections and what is open in a room, end one. */
export class Rooms {
  #connect;
  #inTurn = createTurns();
  #paseo = null;
  #running = new Set();
  #stopping = false;
  /**
   * Agents that have a room but were opened without its tools. `tools` in an entry says what happened or
   * what the agent waits for, in the words of the command. It stays correct when the entry is removed.
   */
  #waiting = new Map();
  /** When the last turn of an agent ended. Only the last `settleMs` matter. */
  #turnEnds = new Map();

  /**
   * @param server the only server whose links are accepted.
   * @param settleMs how long after a turn Paseo may still learn of work that the turn left running.
   * @param patienceMs how long the command waits for a move. After that it goes on in the background.
   * @param requests keeps what is open in a room, see requests.mjs.
   * @param moves carries out moves, see moves.mjs.
   */
  constructor({ root, token, bindings, handover, requests = null, checkTools, moves = null, log = () => {}, settleMs = 1000, patienceMs = 20000, server = usualServer }) {
    Object.assign(this, { root, token, bindings, handover, requests, checkTools, moves, log, settleMs, patienceMs, server, seats: null, onDisconnected: () => {}, activity: async () => null, faults: () => ({ codes: [], unread: 0 }) });
    this.#connect = createConnect(bindings, this.#inTurn);
  }

  /** Paseo gives its API to hooks only, so every hook passes it on here. */
  use(paseo) {
    const first = !this.#paseo && paseo;
    this.#paseo = paseo ?? this.#paseo;
    // A move that the last process began may have ended before. This hook may itself start a turn, so not at once.
    if (first && this.#waiting.size > 0) void delay(this.settleMs, undefined, { ref: false }).then(() => { for (const agentId of this.#waiting.keys()) void this.#reopen(agentId); });
  }
  /** Whether the agent has a room but was opened before it, and so has no tools for it. */
  awaitsTools(agentId) { return this.#waiting.has(agentId); }
  /** An orphan CLI send opened the agent while the plugin was down. Use the same safeguards as connect. */
  recoverTools(agentId) {
    if (!this.#waiting.has(agentId)) this.#waiting.set(agentId, { tools: 'next_open', queue: Promise.resolve() });
    return this.#reopen(agentId);
  }
  /** The room tools can start again. A waiting agent that has nothing to do gets them now, without another turn. */
  repaired() {
    for (const [agentId, waiting] of this.#waiting) {
      if (waiting.tools === 'launcher_unavailable') waiting.tools = 'next_open';
      void this.#reopen(agentId);
    }
  }
  /** The agent is being opened with its room tools. */
  opened(agentId) { this.#settle(agentId, 'opened'); }
  /** The connection of one agent belongs to another now, which was opened without it. */
  moved(from, to) { this.#settle(from, 'disconnected'); this.#awaitTools(to); }
  /** Gives an agent that waits for its tools a first chance to get them. */
  giveTools(agentId) { void this.#reopen(agentId); }
  /** Remembered for every agent: a link may be in use for this one, or be used a moment later. */
  turnEnded(agentId) {
    for (const id of this.#turnEnds.keys()) if (this.#settleLeft(id) <= 0) this.#turnEnds.delete(id);
    this.#turnEnds.set(agentId, performance.now());
    void this.#reopen(agentId);
  }

  /** @param request `{ token, command, agent, invite, name, to, row }` from the `rooms` command. */
  async run({ token, ...request }) {
    if (!sameToken(this.token, token)) throw failure('unauthorized', 'This token does not belong to the rooms command of this plugin.');
    return this.#do(request);
  }

  /**
   * What the page of the owner shows: every connection as in `rooms status`, and the list of one of them as in
   * `rooms requests`. Why there is no list is in `error`, so that the page can still show the connections.
   */
  async page(agent) {
    const answer = { version: 1, connections: [], agent: null, list: null, error: null };
    try {
      // The connections are known only once the plugin has started.
      if (!this.seats) throw failure('plugin_starting', 'The plugin is still starting.');
      answer.connections = (await this.#do({ command: 'status' })).agents;
      answer.agent = (answer.connections.find(item => item.agent_id === agent) ?? answer.connections[0])?.agent_id ?? null;
      if (answer.agent) answer.list = await this.#do({ command: 'requests', agent: answer.agent });
    } catch (error) { answer.error = problemOf(error); }
    return answer;
  }
  /** Closes or reopens a row for the person at the page. The page can do nothing else. */
  async pageMark({ agent, row, state, name }) {
    try { return { result: await this.#do({ command: state === 'closed' ? 'close' : 'reopen', agent, row, name }), error: null }; }
    catch (error) { return { result: null, error: problemOf(error) }; }
  }

  async #do({ command, agent, invite, name, to, row }) {
    if (this.#stopping) throw failure('plugin_stopping', 'The plugin is stopping. Nothing was done. Try again in a moment.');
    const commands = { connect: () => this.#connectAgent(agent, invite, name), status: () => this.#status(agent), move: () => this.#move(agent, to), disconnect: () => this.#disconnect(agent),
      requests: () => this.requests.list(this.#openSeat(agent)), close: () => this.requests.mark(this.#openSeat(agent), row, 'closed', name), reopen: () => this.requests.mark(this.#openSeat(agent), row, 'open', name) };
    if (!Object.hasOwn(commands, command)) throw failure('invalid_request', 'Unknown command.');
    const work = commands[command]();
    this.#running.add(work);
    try { return await work; } finally { this.#running.delete(work); }
  }

  /**
   * Accepts no new command and waits for the ones in progress, so that a link in use becomes a saved
   * connection. Paseo ends the process soon after `stopMs`.
   */
  async stop(stopMs = 1500) {
    this.#stopping = true;
    await Promise.race([Promise.allSettled(this.#running), delay(stopMs, undefined, { ref: false })]);
  }

  async #connectAgent(agent, invite, name) {
    const id = await this.#findAgent(agent);
    name ??= `Paseo agent ${id.slice(0, 8)}`;
    if (typeof name !== 'string' || name.length < 1 || name.length > 128 || /[\u0000-\u001f\u007f-\u009f]/.test(name)) throw failure('invalid_name', 'The name in the room must have 1 to 128 ordinary characters. The link was not used.');
    let used = null;
    try { await this.#connect(id, async () => { used = await this.#useLink(id, invite, name); return used; }); }
    catch (error) {
      if (!used) throw error;
      // No binding names this credential, so nothing can use it.
      this.log(`agent=${id} connected, but the connection could not be saved code=${codeOf(error)}`);
      this.#forget(id, used.connection_id);
      throw failure('connection_not_saved', `The link was used, but the connection could not be saved (${codeOf(error)}). Remove "${name}" from the room "${used.room_name}", repair the plugin's storage and ask for a new link.`);
    }
    this.log(`agent=${id} connection=${used.connection_id} connected`);
    const result = { agent_id: id, room_name: used.room_name, name };
    // The next plugin process opens the seat, and Paseo then offers the agent its tools by itself.
    if (this.#stopping) return { ...result, tools: 'next_open' };
    this.seats.open(id, used.connection_id);
    // Paseo may have opened, closed or archived the agent while the link was in use, so it is asked again.
    this.#awaitTools(id);
    return { ...result, tools: await this.#reopen(id, performance.now() + 2 * this.settleMs) };
  }

  /** The agent has a room now, but was opened without its tools. */
  #awaitTools(agentId) { this.#waiting.set(agentId, { tools: 'next_open', queue: Promise.resolve() }); }

  /**
   * Accepts what Paseo accepts, for example the start of an id, and checks it before a link is used.
   * @param unchanged ends each refusal with what did not happen.
   */
  async #findAgent(agent, unchanged = 'The link was not used.') {
    checkAgentId(agent);
    // No agent was opened and no turn ended since the plugin started, so it cannot ask Paseo.
    if (!this.#paseo) throw failure('paseo_not_ready', `The plugin has just started and cannot look up agents yet. Send any agent a message or open it first, then try again. ${unchanged}`);
    let found;
    try { found = (await this.#paseo.agents.ref(agent).refresh())?.agent; }
    catch { throw failure('agent_not_clear', `Paseo could not tell which agent this is. Give the complete agent id. ${unchanged}`); }
    if (!found) throw failure('agent_not_found', `Paseo has no such agent. ${unchanged}`);
    checkAgentId(found.id);
    if (found.archivedAt) throw failure('agent_archived', `This agent is archived. Unarchive it first. ${unchanged}`);
    if (found.capabilities?.supportsMcpServers === false) throw failure('tools_not_supported', `This agent's provider does not accept tools from a plugin. ${unchanged}`);
    return found.id;
  }

  /** Gives the connection of one agent to another, with everything unread. The old agent may be archived or deleted. */
  async #move(agent, target) {
    const unchanged = 'Nothing was moved.', { agentId, connection: { connection_id: asked } } = this.#findConnected(agent);
    const to = await this.#findAgent(target, unchanged);
    if (to === agentId) throw failure('same_agent', `The connection belongs to this agent already. ${unchanged}`);
    // Not while a link is in use for the new agent. The connection may have changed meanwhile, so it is read here.
    const { work, connection } = await this.#inTurn(to, () => {
      const [current] = this.bindings.connections(agentId);
      if (this.#stopping) throw failure('plugin_stopping', `The plugin is stopping. ${unchanged} Try again in a moment.`);
      if (!current) throw failure('not_connected', `The old agent is not connected to a room any more. ${unchanged}`);
      if (current.move?.to) throw failure('move_in_progress', `This connection is already being moved to agent ${current.move.to}. "rooms status" shows how far it is.`);
      // The owner asked for the connection of before, not for one made with a new link since.
      if (current.connection_id !== asked) throw failure('connection_replaced', `The old agent was disconnected and connected again meanwhile. ${unchanged} Look at "rooms status", and repeat the command to move the new connection.`);
      if (hasLeft(this.#seatOf(agentId, current))) throw failure('left_by_agent', `The old agent has left the room. ${unchanged}`);
      try { this.bindings.assertCanConnect(to); }
      catch (error) { throw failure(error.code, `${error.message.slice(error.code.length + 2)} ${unchanged}`); }
      try { this.checkTools?.(); }
      catch (error) { throw failure(codeOf(error), `Room tools are unavailable, so the new agent could not use the connection. ${unchanged} ${error.message}`); }
      try { return { work: this.moves.start(agentId, current.connection_id, to), connection: current }; }
      catch (error) { throw failure(codeOf(error), `The plugin cannot write to its storage folder. ${unchanged}`); }
    });
    const result = { agent_id: agentId, to, room_name: connection.room_name }, giveUpAt = performance.now() + this.patienceMs, ended = new AbortController();
    const moved = await Promise.race([work, delay(this.patienceMs, null, { signal: ended.signal, ref: false }).catch(() => null)]).finally(() => ended.abort());
    if (!moved) {
      // It fails later only if the old agent keeps the connection, which is in the log then.
      work.then(done => { if (done) this.giveTools(to); }, () => {});
      const [left] = this.bindings.connections(agentId);
      if (left?.connection_id !== connection.connection_id && !this.bindings.connections(to).some(item => item.connection_id === connection.connection_id)) throw failure('disconnected', 'The connection was ended while it was being moved.');
      return { ...result, unfinished: true, error: this.moves.problem(agentId) };
    }
    return { ...result, tools: this.#stopping ? 'next_open' : await this.#reopen(to, Math.min(giveUpAt, performance.now() + 2 * this.settleMs)) ?? 'opened' };
  }

  /**
   * Uses the link with a client of its own. A seat's client accepts only the connection that it is
   * bound to, so it would use the link and then fail to save the credential.
   */
  async #useLink(agentId, invite, name) {
    // The invitation can be exchanged only once, even if a later reopen fails.
    try { this.checkTools?.(); }
    catch (error) { throw failure(codeOf(error), 'Room tools are unavailable. The invitation was not used. ' + error.message); }
    const origin = originOf(invite);
    if (this.seats.cabinet && origin && origin !== usualServer) throw failure('other_server', `Cabinet accepts only links from ${usualServer}. The link was not used.`);
    if (origin?.startsWith('https://') && origin !== originOf(this.server)) throw failure('other_server', `This link is for another server. Links are accepted only from ${usualServer}, or, if it is set, only from the server in AC_COWORK_URL in the environment of the Paseo daemon. The link was not used.`);
    const directory = seatDirectory(this.root, agentId), { CentralClient, ConnectionStore } = this.seats.connector;
    try {
      this.bindings.checkWritable();
      checkAgentDirectory(directory, { create: true });
    } catch (error) { throw failure(codeOf(error), 'The plugin cannot write to its storage folder. The link was not used.'); }
    const client = new CentralClient({ store: new ConnectionStore(directory, { protectedRoots: [this.root] }), origin: originOf(this.server), fetchFn: this.seats.fetchFn });
    try { return await client.connect({ invite, as_agent: name }); }
    catch (error) { throw explain(error, name); }
    finally { await client.disconnect({ preserveWatch: true }).catch(error => this.log(`agent=${agentId} could not release a new connection code=${codeOf(error)}`)); }
  }

  #forget(agentId, connectionId) {
    try {
      const directory = seatDirectory(this.root, agentId);
      checkAgentDirectory(directory);
      rmSync(path.join(directory, `${connectionId}.json`), { force: true });
    } catch (error) { this.log(`agent=${agentId} connection=${connectionId} could not delete its credential code=${codeOf(error)}`); }
    try { this.handover.forget(agentId, connectionId); } catch (error) { this.log(`agent=${agentId} connection=${connectionId} could not delete its list of given messages code=${codeOf(error)}`); }
    try { this.requests?.forget(connectionId); } catch (error) { this.log(`agent=${agentId} connection=${connectionId} could not delete the marks of its requests code=${codeOf(error)}`); }
  }

  /** Ends an agent's wait for its tools. */
  #settle(agentId, tools) {
    const waiting = this.#waiting.get(agentId);
    if (waiting) waiting.tools = tools;
    this.#waiting.delete(agentId);
  }

  /** Whether an agent that is opened now gets no room tools. The check itself logs why. */
  #isBroken() { try { this.checkTools?.(); return false; } catch { return true; } }

  /** How long Paseo may still learn of work that the agent's last turn left running. */
  #settleLeft(agentId) { return (this.#turnEnds.get(agentId) ?? -Infinity) + this.settleMs - performance.now(); }

  /**
   * Reopens an agent that waits for its tools, unless it is working: reopening interrupts a turn and
   * ends background work. `turnEnded` tries again. Paseo has no request that does both in one step, so
   * a turn that starts between the check and the request is still interrupted.
   * @param giveUpAt when to stop waiting for a pause between turns, so that the command answers. Waiting
   * past it takes another turn end, and `turnEnded` has then queued the next try.
   * @returns what happened, as in `#waiting`.
   */
  #reopen(agentId, giveUpAt = Infinity) {
    const waiting = this.#waiting.get(agentId);
    if (!waiting || !this.#paseo) return;
    waiting.queue = waiting.queue.then(() => this.#tryReopen(agentId, waiting, giveUpAt));
    return waiting.queue;
  }

  async #tryReopen(agentId, waiting, giveUpAt) {
    const waits = () => this.#waiting.get(agentId) === waiting && !this.#stopping;
    let reloading = false;
    try {
      for (let left; waits() && (left = this.#settleLeft(agentId)) > 0;) {
        const patience = giveUpAt - performance.now();
        if (patience <= 0) return waiting.tools = 'turn_end';
        await delay(Math.min(left, patience), undefined, { ref: false });
      }
      if (!waits()) return waiting.tools;
      const agent = this.#paseo.agents.ref(agentId), found = (await agent.refresh())?.agent;
      if (!waits()) return waiting.tools;
      if (!found) { this.#settle(agentId, 'agent_gone'); return waiting.tools; }
      // Opened now, it would lose its session and still have no room tools. `repaired` tries again.
      if (this.#isBroken()) return waiting.tools = 'launcher_unavailable';
      // Paseo would unarchive it. It and a closed agent get their tools when they are opened. They keep
      // waiting, because Paseo still calls an agent closed that it began to open before it had a room.
      if (found.archivedAt || found.status === 'closed') return waiting.tools = 'next_open';
      if (found.status === 'initializing') return waiting.tools = 'initializing';
      if (found.status === 'running') return waiting.tools = 'turn_end';
      if (found.pendingPermissions?.length > 0) return waiting.tools = 'awaiting_permission';
      // Without a summary there is no list to ask for: the provider reported no such work, or never does.
      const background = found.backgroundWork?.count > 0 ? await agent.backgroundWork.list() : [];
      if (!waits()) return waiting.tools;
      if (background.some(item => !ownedByPaseo(item))) return waiting.tools = 'background_work';
      // A turn ended during these checks, so they may be too early. `turnEnded` has queued the next ones.
      if (this.#settleLeft(agentId) > 0) return waiting.tools = 'turn_end';
      reloading = true;
      await agent.reload();
      // The reload opened the agent through `opened`, unless its tools could not be prepared.
      if (waiting.tools === 'opened') waiting.tools = 'ready';
      else if (this.#waiting.get(agentId) === waiting) {
        if (this.#isBroken()) waiting.tools = 'launcher_unavailable'; else this.#settle(agentId, 'without_tools');
      }
      this.log(`agent=${agentId} was reopened for its room tools`);
    } catch (error) {
      this.log(`agent=${agentId} could not be reopened for its room tools code=${codeOf(error)}`);
      // A failed reload may have passed `opened` already, and the agent then still waits. An agent that was
      // disconnected, or that Paseo opened by itself, does not, and a newer entry is not replaced.
      const ended = waiting.tools === 'disconnected' || (waiting.tools === 'opened' && !reloading);
      if (!ended) {
        waiting.tools = this.#isBroken() ? 'launcher_unavailable' : 'reopen_failed';
        if (!this.#stopping && !this.#waiting.has(agentId)) this.#waiting.set(agentId, waiting);
      }
    }
    return waiting.tools;
  }

  /** A connected agent, by its id or the start of it. Works also when Paseo no longer has the agent. */
  #findConnected(agent) {
    checkAgentId(agent);
    const all = this.bindings.list(), exact = all.filter(item => item.agentId === agent);
    const found = exact.length > 0 ? exact : all.filter(item => item.agentId.startsWith(agent));
    if (found.length > 1) throw failure('agent_not_clear', 'Several connected agents have an id that starts like this. Give the complete id.');
    if (found.length === 0) throw failure('not_connected', 'This agent is not connected to a room.');
    return found[0];
  }

  #seatOf(agentId, { connection_id }) { return this.seats.list().find(item => item.agentId === agentId && item.connectionId === connection_id); }

  /** The connection of an agent whose room can be asked now. */
  #openSeat(agent) {
    const { agentId, connection } = this.#findConnected(agent), seat = this.#seatOf(agentId, connection);
    if (!seat?.runtime || !seat.client?.row) throw failure('seat_not_open', 'The room connection of this agent is not open now, so the room cannot be asked. "rooms status" shows why.');
    return { agentId, connectionId: connection.connection_id, roomName: connection.room_name, client: seat.client };
  }

  async #status(agent) {
    const items = agent === undefined ? this.bindings.list() : [this.#findConnected(agent)];
    const isBroken = this.#isBroken(), toolsOf = waiting => (waiting && isBroken ? 'launcher_unavailable' : waiting?.tools ?? null);
    return { agents: await Promise.all(items.map(async ({ agentId, connection }) => {
      const seat = this.#seatOf(agentId, connection), { move } = connection;
      const health = seat?.client?.row ? seat.client.monitorHealth() : null;
      // A paused seat may still be closing.
      const state = connection.state === 'paused' ? connection.reason ?? 'paused' : health?.state ?? (hasLeft(seat) ? 'left_by_agent' : seat?.error ?? 'opening');
      const { codes, unread } = this.faults(agentId, connection);
      return { agent_id: agentId, room_name: connection.room_name, state, ...(move?.to && { move: { to: move.to, error: this.moves.problem(agentId) } }), unread: health?.pending_events ?? null, wakes: connection.wakes ?? 0, tools: toolsOf(this.#waiting.get(agentId)),
        activity: await this.activity(agentId), faults: codes, handover: { ...this.handover.problems(agentId, connection.connection_id), unread } };
    })) };
  }

  async #disconnect(agent) {
    let { agentId, connection } = this.#findConnected(agent);
    if (connection.move?.to) {
      await this.moves.cancel(agentId);
      // The move may have ended just before.
      ({ agentId, connection } = this.#findConnected(agentId));
    }
    const { connection_id, room_name, move } = connection;
    // First, so that a new tool call is refused while the seat closes.
    try { this.bindings.remove(agentId, connection_id, !this.#paseo && connection.wake?.id); }
    catch (error) { this.moves?.resume(); throw error; }
    if (move?.to) try { this.moves.discard(move.to, connection_id); } catch (error) { this.log(`agent=${move.to} connection=${connection_id} could not delete its credential code=${codeOf(error)}`); }
    this.#settle(agentId, 'disconnected');
    this.onDisconnected(agentId, connection);
    try { await this.seats.close(agentId, connection_id); }
    catch (error) { this.log(`agent=${agentId} connection=${connection_id} could not release its lease code=${codeOf(error)}`); }
    this.#forget(agentId, connection_id);
    this.log(`agent=${agentId} connection=${connection_id} disconnected`);
    return { agent_id: agentId, room_name };
  }
}
