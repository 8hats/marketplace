import { randomBytes } from 'node:crypto';
import { chmodSync, lstatSync, rmSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createConnect, createTurns } from './connect.mjs';
import { codeOf, failure, problemOf } from './failure.mjs';
import { pollingOf } from './faults.mjs';
import { readRegularFile, writeFileAtomically } from './files.mjs';
import { paseoHome } from './health.mjs';
import { RENEWAL, WAKE_REFUSED } from './incident-state.mjs';
import { authorName } from './marks.mjs';
import { PageChoice } from './page-choice.mjs';
import { renewalWindowMs } from './renewal.mjs';
import { REFUSED_FAULT } from './refused.mjs';
import { Replies } from './replies.mjs';
import { boundStore, checkLease, hasLeft, usualServer } from './seats.mjs';
import { sameToken, socketFile } from './shims.mjs';
import { areOwnerIds, checkAgentDirectory, checkAgentId, MAX_WAKE_DELAY, ownerIdsOf, SEAT_DISCONNECTING, seatDirectory } from './storage.mjs';

/** Links are accepted only from this server, or from the one in AC_COWORK_URL. A link alone cannot choose who the agent talks to. */
const originOf = link => { try { return new URL(link).origin; } catch { return null; } };

/** Paseo's own background items, such as a schedule. They outlive a reopened agent. */
const ownedByPaseo = item => /^(heartbeat|daemon):/.test(item.id);

/** The connector's errors carry only a code. Whether the link is spent is what the owner must know; `link` says it to a program. */
function explain(error, name) {
  if (error.code === 'invalid_invitation') return failure('invalid_invitation', 'This is not an invitation link for an agent, or the link was used before. Ask for a new one.', { link: error.input_format ? 'not_used' : 'not_known' });
  if (error.code === 'expired') return failure('expired', 'The invitation link has expired. Ask for a new one.');
  // These fail before the request with the link is sent.
  if (['dns', 'refused', 'tls'].includes(error.diagnostic?.category)) return failure('central_unavailable', 'The room service cannot be reached. The link was not used.');
  if (error.exchange_uncertain) return failure('link_maybe_used', `The room service gave no usable answer (${codeOf(error)}), so the link may be used up. If the room lists "${name}", remove it there, and ask for a new link.`, { link: 'not_known' });
  return failure(codeOf(error), 'The connection was not made. The link was not used.');
}

/** The owner's ids of a connection. The answer does not repeat a wrong one: it may be anything, also a link. */
function checkOwnerIds(ids, unchanged) {
  if (!areOwnerIds(ids.client_id, ids.server_id)) throw failure('invalid_ids', `Give both a client id and a server id. Each has 1 to 64 letters, digits and ". _ : -", and begins with a letter or a digit. ${unchanged}`);
}

function checkWakeDelay(seconds, unchanged) {
  if (!Number.isSafeInteger(seconds) || seconds < 0 || seconds > MAX_WAKE_DELAY) throw failure('invalid_delay', `Give a whole number of seconds from 0 to ${MAX_WAKE_DELAY}. ${unchanged}`);
}

/**
 * Writes the `rooms` command and the file that lets it reach this plugin process. The command finds
 * that file next to itself, so it needs no setting when the storage folder is not the usual one.
 */
export function installCommand(root, source, node, { env = process.env, daemon } = {}) {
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
  const config = path.join(daemon?.daemon_home ?? paseoHome(env), 'config.json');
  writeFileAtomically(path.join(directory, 'owner.json'), `${JSON.stringify({ socket: socketFile(root), token, config })}\n`);
  return token;
}

/** Carries out the owner's commands: connect an agent to a room, show the connections and what is open in a room, end one. */
export class Rooms {
  #connect;
  #pageChoice;
  #inTurn = createTurns();
  #paseo = null;
  #running = new Set();
  #disconnecting = new Map();
  #disconnectErrors = new Map();
  #disconnectLeases = new Map();
  #stopping = false;
  #stopped = false;
  #stopControl = new AbortController();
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
   * @param disconnectMs how long the command waits for a disconnect to close the seat. After that it goes on in the background.
   * @param requests keeps what is open in a room, see requests.mjs.
   * @param moves carries out moves, see moves.mjs.
   */
  constructor({ root, token, bindings, handover, requests = null, checkTools, moves = null, protect = null, guardNotice = null, log = () => {}, settleMs = 1000, patienceMs = 20000, startRetryMs = null, disconnectMs = 5000, server = usualServer }) {
    const startPauses = startRetryMs ?? [0.5, 1, 2, 4, 8, 15].map(factor => Math.max(10, Math.round(factor * settleMs)));
    Object.assign(this, { root, token, bindings, handover, requests, checkTools, moves, protect, guardNotice, log, settleMs, patienceMs, startPauses, disconnectMs, server, seats: null, onDisconnected: () => {}, onWakeDelay: () => {}, activity: async () => null, faults: () => ({ codes: [], isKnown: false, unread: 0 }), isOwn: () => false, noTry: () => null, notRead: () => ({ messages: 0, files: 0, commands: 0, oldest_at: null }), launcherError: () => undefined, pageGuardNotice: () => null });
    this.#connect = createConnect(bindings, this.#inTurn);
    this.#pageChoice = new PageChoice({ root, log });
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
    const current = this.#seatBinding(agentId);
    if (!current) return;
    if (!this.#waiting.has(agentId)) this.#waiting.set(agentId, { connectionId: current.connection_id, tools: 'next_open', queue: Promise.resolve() });
    return this.#reopen(agentId);
  }
  /** The room tools can start again. A waiting agent that has nothing to do gets them now, without another turn. */
  repaired() {
    for (const [agentId, waiting] of this.#waiting) {
      if (waiting.tools === 'launcher_unavailable') waiting.tools = 'next_open';
      if (waiting.starting) waiting.startAttempts = 0;
      void this.#reopen(agentId);
    }
  }
  /**
   * The agent was opened without its room tools. Remember it when the launcher itself is broken so
   * `repaired()` reopens it; an entry that is already there is kept, because `#tryReopen` compares it.
   * For another failure during a direct open, drop any prior wait so wakes are not held back forever.
   */
  openFailed(agentId, { launcherBroken = false } = {}) {
    let waiting = this.#waiting.get(agentId);
    if (launcherBroken) {
      if (!waiting) {
        const current = this.#seatBinding(agentId);
        if (!current) return;
        waiting = { connectionId: current.connection_id, tools: 'launcher_unavailable', queue: Promise.resolve() };
        this.#waiting.set(agentId, waiting);
      }
      waiting.starting = true;
      waiting.startAttempts = 0;
      if (waiting.reloading) waiting.reloadBroken = true;
    } else if (waiting && !waiting.reloading) {
      this.#settle(agentId, 'without_tools');
    }
  }
  /** The agent was archived: stop any startup retry so it is not asked about again. */
  archived(agentId) {
    const waiting = this.#waiting.get(agentId);
    if (!waiting) return;
    waiting.starting = false;
    waiting.tools = 'next_open';
    this.#clearRetry(waiting);
  }
  /** The agent is being opened with its room tools. */
  opened(agentId) { this.#settle(agentId, 'opened'); }
  /** The connection of one agent belongs to another now, which was opened without it. */
  moved(from, to) {
    const fromCurrent = this.#seatBinding(from);
    const fromWaiting = this.#waiting.get(from);
    if (!fromCurrent || (fromWaiting && fromWaiting.connectionId !== fromCurrent.connection_id)) {
      this.#settle(from, 'disconnected');
    }
    const current = this.#seatBinding(to);
    if (current?.move?.from === from) this.#awaitTools(to, current.connection_id);
  }
  /** Gives an agent that waits for its tools a chance to get them. */
  giveTools(agentId) { return this.#reopen(agentId); }
  /** Remembered for every agent: a link may be in use for this one, or be used a moment later. */
  turnEnded(agentId) {
    for (const id of this.#turnEnds.keys()) if (this.#settleLeft(id) <= 0) this.#turnEnds.delete(id);
    this.#turnEnds.set(agentId, performance.now());
    void this.#reopen(agentId);
  }

  /** @param request `{ token, command, agent, invite, name, client_id, server_id, to, row }` from the `rooms` command. */
  async run({ token, ...request }) {
    if (!sameToken(this.token, token)) throw failure('unauthorized', 'This token does not belong to the rooms command of this plugin.');
    return this.#do(request);
  }

  /**
   * What the page of the owner shows: every connection as in `rooms status`, but without the owner's two ids, and the list of one of them as in
   * `rooms requests`. Why there is no list is in `error`, so that the page can still show the connections.
   */
  async page(agent, { loadOlderUnsorted = false, chosen = false } = {}) {
    const answer = { version: 1, connections: [], agent: null, list: null, error: null };
    const countsOf = connection => {
      const summary = connection && this.requests ? this.requests.summary(connection.connection_id) : { open: 0, unsorted: 0, unknown: 0, lastGiven: 0, readable: false };
      return {
        open_requests: summary.readable ? summary.open : null,
        unsorted_messages: summary.readable ? summary.unsorted : null,
        unknown_notes: summary.readable ? summary.unknown : null,
      };
    };
    try {
      // The connections are known only once the plugin has started.
      if (!this.seats) throw failure('plugin_starting', 'The plugin is still starting.');
      if (this.#stopping) throw failure('plugin_stopping', 'The plugin is stopping. Nothing was done. Try again in a moment.');
      // Save a person's choice before awaiting status so two quick choices keep the last one.
      if (chosen && agent) {
        const connectionId = this.#seatBinding(agent)?.connection_id;
        if (connectionId) this.#pageChoice.save(connectionId);
      }
      const notReadOf = (agentId, connection) => {
        if (!connection) return { messages: 0, files: 0, commands: 0, oldest_at: null };
        try { return this.notRead(agentId, connection); }
        catch { return null; }
      };
      answer.connections = (await this.#do({ command: 'status' })).agents.map(({ client_id: _client, server_id: _server, ...item }) => {
        const connection = this.bindings.connections(item.agent_id)[0];
        // A paused seat is closed or closing.
        const seat = connection && connection.state !== 'paused' ? this.#seatOf(item.agent_id, connection) : null;
        return { ...item, room_agent_name: authorName(seat?.client?.row), ...countsOf(connection), not_read: notReadOf(item.agent_id, connection) };
      });
      const launcher = this.launcherError();
      if (launcher) answer.launcher_error = launcher;
      const guard = this.pageGuardNotice();
      if (guard) answer.guard_notice = guard;
      const direct = agent ? answer.connections.find(item => item.agent_id === agent) : null;
      answer.agent = (direct ?? this.#pickConnection(answer.connections))?.agent_id ?? null;
      if (answer.agent) {
        answer.list = await this.#do({ command: 'requests', agent: answer.agent, loadOlderUnsorted });
        // Refresh the shown room's counts after its list was read so selector and page agree.
        const shown = answer.connections.find(item => item.agent_id === answer.agent);
        if (shown) {
          Object.assign(shown, countsOf(this.bindings.connections(shown.agent_id)[0]));
          if (answer.list?.problems?.unsaved) {
            shown.unsorted_messages = null;
            shown.unknown_notes = null;
          }
        }
      }
    } catch (error) { answer.error = problemOf(error); }
    return answer;
  }
  /** Picks which room the page opens when no connected agent was asked for, using only the plugin's own notes. */
  #pickConnection(connections) {
    if (connections.length <= 1) return connections[0];
    const ranked = connections.map((item, index) => {
      const connectionId = this.bindings.connections(item.agent_id)[0]?.connection_id;
      const { open, lastGiven } = connectionId && this.requests ? this.requests.summary(connectionId) : { open: 0, lastGiven: 0 };
      return { item, index, connectionId, disconnecting: item.state === SEAT_DISCONNECTING ? 1 : 0, gone: ['agent_archived', 'agent_deleted'].includes(item.state) ? 1 : 0, open, lastGiven };
    });
    const savedId = this.#pageChoice.read();
    if (savedId) {
      const saved = ranked.find(entry => entry.connectionId === savedId);
      if (saved && saved.disconnecting === 0 && saved.gone === 0) {
        const otherHasOpen = ranked.some(entry => entry !== saved && entry.disconnecting === 0 && entry.gone === 0 && entry.open > 0);
        if (saved.open > 0 || !otherHasOpen) return saved.item;
      }
    }
    ranked.sort((one, other) => one.disconnecting - other.disconnecting || one.gone - other.gone || other.open - one.open || other.lastGiven - one.lastGiven || one.index - other.index);
    return ranked[0].item;
  }
  /** Closes or reopens a row for the person at the page. The page can do nothing else. */
  async pageMark({ agent, row, state, name }) {
    try { return { result: await this.#do({ command: state === 'closed' ? 'close' : 'reopen', agent, row, name }), error: null }; }
    catch (error) { return { result: null, error: problemOf(error) }; }
  }

  async #do({ command, agent, invite, name, client_id, server_id, to, row, seconds, loadOlderUnsorted, ...extra }) {
    if (this.#stopping) throw failure('plugin_stopping', 'The plugin is stopping. Nothing was done. Try again in a moment.');
    const commands = { connect: () => this.#connectAgent(agent, invite, name, { client_id, server_id }), 'connect-row': () => this.#connectRow(agent, invite, name, { client_id, server_id }, seconds), label: async () => this.#label(agent, { client_id, server_id }), status: () => this.#status(agent), 'status-json': async () => this.#statusJson(agent), move: () => this.#move(agent, to), disconnect: () => this.#disconnect(agent),
      requests: () => this.requests.list(this.#openSeat(agent), { loadOlderUnsorted: Boolean(loadOlderUnsorted) }), close: () => this.requests.mark(this.#openSeat(agent), row, 'closed', name), reopen: () => this.requests.mark(this.#openSeat(agent), row, 'open', name), 'wake-delay': async () => this.#wakeDelay(agent, seconds), ...(this.protect ? { protect: () => this.protect(extra) } : {}) };
    if (!Object.hasOwn(commands, command)) throw failure('invalid_request', 'Unknown command.');
    const work = commands[command]();
    this.#running.add(work);
    try { return await work; } finally { this.#running.delete(work); }
  }

  /** Finishes disconnects that an earlier process began, without opening their seats. */
  resume() {
    if (this.#stopping) return;
    for (const { agentId, connection } of this.bindings.list()) {
      if (connection.state === 'paused' && connection.reason === SEAT_DISCONNECTING) this.#startDisconnect(agentId, connection);
    }
  }

  /**
   * Accepts no new command and waits for the ones in progress, so that a link in use becomes a saved
   * connection. Paseo ends the process soon after `stopMs`.
   */
  async stop(stopMs = 1500) {
    this.#stopping = true;
    for (const waiting of this.#waiting.values()) this.#clearRetry(waiting);
    const active = [...this.#running, ...[...this.#disconnecting.values()].map(entry => entry.work)];
    await Promise.race([Promise.allSettled(active), delay(stopMs, undefined, { ref: false })]);
    this.#stopped = true;
    this.#stopControl.abort();
  }

  /**
   * @param ids the owner's two ids for the connection, or neither.
   * @param seconds the pause before a wake. It is saved together with the connection, so no wake can come between.
   * @param link its `state` tells the caller, also after a failure, whether the link is `used`, `not_used` or `not_known`.
   */
  async #connectAgent(agent, invite, name, ids, { seconds = 0, link = {} } = {}) {
    link.state = 'not_used';
    const isLabelled = ids.client_id !== undefined || ids.server_id !== undefined;
    if (isLabelled) checkOwnerIds(ids, 'The link was not used.');
    const id = await this.#findAgent(agent);
    name ??= `Paseo agent ${id.slice(0, 8)}`;
    if (typeof name !== 'string' || name.length < 1 || name.length > 128 || /[\u0000-\u001f\u007f-\u009f]/.test(name)) throw failure('invalid_name', 'The name in the room must have 1 to 128 ordinary characters. The link was not used.');
    let used = null;
    try { await this.#connect(id, async () => {
      try { used = await this.#useLink(id, invite, name); } catch (error) { link.state = error.link ?? 'not_used'; throw error; }
      link.state = 'used';
      return { ...used, ...(isLabelled && ids), wake_delay: seconds };
    }); }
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
    if (this.#seatBinding(id)?.connection_id !== used.connection_id) return { ...result, tools: 'disconnected' };
    if (this.#stopping) return { ...result, tools: 'next_open' };
    this.seats.open(id, used.connection_id);
    // Paseo may have opened, closed or archived the agent while the link was in use, so it is asked again.
    this.#awaitTools(id, used.connection_id);
    return { ...result, tools: await this.#reopen(id, performance.now() + 2 * this.settleMs) };
  }

  /**
   * One row of `rooms connect-many`. It connects as `rooms connect` does, unless the agent has a connection already.
   * It never fails: the answer says what happened, and what became of the link.
   */
  async #connectRow(agent, invite, name, ids, seconds = 0) {
    const link = { state: 'not_used' };
    let id = agent;
    try {
      checkAgentId(agent);
      checkOwnerIds(ids, 'The link was not used.');
      checkWakeDelay(seconds, 'The link was not used.');
      // With a complete id this needs no Paseo, so a repeat also skips agents that are closed by now.
      const compared = this.#compareRow(agent, ids, seconds);
      if (compared) return compared;
      id = await this.#findAgent(agent);
      const { tools } = await this.#connectAgent(id, invite, name, ids, { seconds, link });
      return { result: tools === 'disconnected' ? 'failed' : 'connected', code: tools ?? 'next_open', reason: null, link: link.state };
    } catch (error) {
      // The agent may have got a connection since, or the row gives only the start of its id.
      const compared = link.state === 'not_used' ? this.#compareRow(id, ids, seconds) : null;
      if (compared) return compared;
      const { code, message } = problemOf(error);
      return { result: link.state === 'not_used' ? 'refused' : 'failed', code, reason: message, link: link.state };
    }
  }

  /** The answer for a row whose agent has a connection already, or null. An unused link does not tell its room, so only the two ids are compared. */
  #compareRow(agentId, ids, seconds) {
    const [connection] = this.bindings.connections(agentId);
    if (!connection) return null;
    const refused = (code, reason) => ({ result: 'refused', code, reason: `${reason} The link was not used.`, link: 'not_used' });
    const renew = `run "rooms disconnect ${agentId}" and then this row again`, seat = this.#seatOf(agentId, connection);
    if (connection.reason === SEAT_DISCONNECTING) return refused('disconnect_in_progress', `The connection of this agent is being disconnected. To finish, ${renew}.`);
    if (connection.move?.to) return refused('move_in_progress', `The connection of this agent is being moved to agent ${connection.move.to}. Wait until "rooms status" shows that this has ended.`);
    if (connection.client_id === undefined) return refused('connected_without_ids', `This agent has a connection without the two ids. If it is the right one, give it the ids with "rooms label". For another connection, ${renew}.`);
    if (connection.client_id !== ids.client_id || connection.server_id !== ids.server_id) return refused('connected_with_other_ids', `This agent has a connection with other ids. If it is the right one, change the ids with "rooms label". For another connection, ${renew}.`);
    if (hasLeft(seat)) return refused('left_by_agent', `This agent has left the room. To connect it again, ${renew}.`);
    if (connection.state === 'paused') {
      if (connection.reason === 'agent_archived') return refused('agent_archived', 'The connection of this agent is paused, because the agent is archived. Open the agent again; the connection then goes on.');
      return refused(connection.reason === 'agent_deleted' ? 'agent_deleted' : 'connection_paused', `The connection of this agent is paused. "rooms status" shows why. To end it, run "rooms disconnect ${agentId}".`);
    }
    if (pollingOf(seat).stopped) return refused('connection_stopped', `The connection of this agent has ended. "rooms status" shows why. To connect it again, ${renew}.`);
    const delay = connection.wake_delay ?? 0, isOther = delay !== seconds;
    return { result: 'skipped', code: isOther ? 'already_connected_other_delay' : 'already_connected', link: 'not_used',
      reason: `This agent already has a connection with these two ids. Nothing was changed. The link was not used.${isOther ? ` The pause before a wake differs: it is ${delay} s, and this row says ${seconds} s. "rooms wake-delay" changes it.` : ''}` };
  }

  /** The agent's room connection if it still holds one that is not being disconnected. */
  #seatBinding(agentId) {
    const active = this.#disconnecting.get(agentId);
    return this.bindings.connections(agentId).find(item => item.reason !== SEAT_DISCONNECTING && item.connection_id !== active?.connectionId) ?? null;
  }

  /** The agent has a room now, but was opened without its tools. */
  #awaitTools(agentId, connectionId) { this.#waiting.set(agentId, { connectionId, tools: 'next_open', queue: Promise.resolve() }); }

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
    if (found.capabilities?.supportsMcpServers === false) {
      const open = 'only has to be opened first: send it any message, wait until it is idle, and run the command again.';
      // Paseo reports every agent that is not open like this, whatever its provider can do. It says "closed" then, but
      // not always: after Paseo was killed, an agent that was idle is still reported as idle.
      throw failure('tools_not_supported', found.status === 'closed'
        ? `This agent is closed. It ${open} ${unchanged}`
        : `Paseo reports that this agent takes no tools. If it is closed, it ${open} If it is open, its provider does not accept tools from a plugin. ${unchanged}`);
    }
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
      if (current.reason === SEAT_DISCONNECTING) throw failure('disconnect_in_progress', `This connection is being disconnected. ${unchanged} Run "rooms disconnect ${agentId}" to finish.`);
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
      work.then(done => { if (done && this.#seatBinding(to)?.connection_id === connection.connection_id) this.giveTools(to); }, () => {});
      const [left] = this.bindings.connections(agentId);
      if ((left?.connection_id !== connection.connection_id || left?.reason === SEAT_DISCONNECTING) && !this.bindings.connections(to).some(item => item.connection_id === connection.connection_id)) throw failure('disconnected', 'The connection was ended while it was being moved.');
      return { ...result, unfinished: true, error: this.moves.problem(agentId) };
    }
    return { ...result, tools: this.#seatBinding(to)?.connection_id !== connection.connection_id ? 'disconnected' : this.#stopping ? 'next_open' : await this.#reopen(to, Math.min(giveUpAt, performance.now() + 2 * this.settleMs)) ?? 'opened' };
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
    if (this.seats.cabinet && origin && origin !== usualServer) throw failure('other_server', `With guards on, only links from ${usualServer} are accepted. The link was not used.`);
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
    this.#pageChoice.forget(connectionId);
  }

  #clearRetry(waiting) {
    if (!waiting?.timer) return;
    clearTimeout(waiting.timer);
    waiting.timer = null;
  }

  /** Retries reopening a recently opened agent while Paseo still reports it as closed or initializing. */
  #scheduleStartRetry(agentId, waiting) {
    if (!waiting.starting || this.#stopping || this.#waiting.get(agentId) !== waiting) return;
    const pause = this.startPauses[waiting.startAttempts ?? 0];
    if (pause === undefined) { waiting.starting = false; return; }
    waiting.startAttempts = (waiting.startAttempts ?? 0) + 1;
    this.#clearRetry(waiting);
    waiting.timer = setTimeout(() => {
      waiting.timer = null;
      if (this.#stopping || this.#waiting.get(agentId) !== waiting) return;
      void this.#reopen(agentId);
    }, pause);
    waiting.timer.unref();
  }

  /** Ends an agent's wait for its tools. */
  #settle(agentId, tools) {
    const waiting = this.#waiting.get(agentId);
    if (waiting) {
      this.#clearRetry(waiting);
      waiting.starting = false;
      waiting.tools = tools;
    }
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
      this.#clearRetry(waiting);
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
      if (found.archivedAt) { waiting.starting = false; return waiting.tools = 'next_open'; }
      if (found.status === 'closed') { this.#scheduleStartRetry(agentId, waiting); return waiting.tools = 'next_open'; }
      if (found.status === 'initializing') { this.#scheduleStartRetry(agentId, waiting); return waiting.tools = 'initializing'; }
      waiting.starting = false;
      if (found.status === 'running') return waiting.tools = 'turn_end';
      if (found.pendingPermissions?.length > 0) return waiting.tools = 'awaiting_permission';
      // Without a summary there is no list to ask for: the provider reported no such work, or never does.
      const background = found.backgroundWork?.count > 0 ? await agent.backgroundWork.list() : [];
      if (!waits()) return waiting.tools;
      if (background.some(item => !ownedByPaseo(item))) return waiting.tools = 'background_work';
      // A turn ended during these checks, so they may be too early. `turnEnded` has queued the next ones.
      if (this.#settleLeft(agentId) > 0) return waiting.tools = 'turn_end';
      reloading = true;
      waiting.reloading = true;
      waiting.reloadBroken = false;
      try { await agent.reload(); } finally { waiting.reloading = false; }
      // The reload opened the agent through `opened`, unless its tools could not be prepared.
      if (this.#seatBinding(agentId)?.connection_id !== waiting.connectionId) {
        waiting.tools = 'disconnected';
      } else {
        if (waiting.tools === 'opened') waiting.tools = 'ready';
        else if (this.#waiting.get(agentId) === waiting) {
          const broken = this.#isBroken();
          if (waiting.reloadBroken || broken) waiting.tools = broken ? 'launcher_unavailable' : 'next_open';
          else this.#settle(agentId, 'without_tools');
        }
        this.log(`agent=${agentId} was reopened for its room tools`);
      }
    } catch (error) {
      this.log(`agent=${agentId} could not be reopened for its room tools code=${codeOf(error)}`);
      // A failed reload may have passed `opened` already, and the agent then still waits. An agent that was
      // disconnected, lost that seat, or that Paseo opened by itself, does not, and a newer entry is not replaced.
      const current = this.#seatBinding(agentId);
      const sameSeat = current !== null && current.connection_id === waiting.connectionId;
      const ended = !sameSeat || waiting.tools === 'disconnected' || (waiting.tools === 'opened' && !reloading);
      if (!ended) {
        waiting.tools = this.#isBroken() ? 'launcher_unavailable' : 'reopen_failed';
        if (!this.#stopping && !this.#waiting.has(agentId)) this.#waiting.set(agentId, waiting);
      } else if (!sameSeat) {
        waiting.tools = 'disconnected';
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

  /**
   * The number of a room event behind which another service can go on for this agent without losing anything: the last
   * event, or the one before the oldest that the agent may not have, also a file whose answer was lost. The connector's `cursor` alone is only what was
   * fetched. `held` counts the events behind the number that were fetched already. Without a number, `unknown` says why.
   * Nothing here may wait: a message is in the list of given ones before it leaves the inbox, so one look sees it.
   */
  #position(agentId, connection) {
    const seat = this.#seatOf(agentId, connection), { client } = seat ?? {}, { row } = client ?? {}, { connection_id } = connection;
    if (connection.state === 'paused' || !row) return { after: null, unknown: 'not_open' };
    const { items: given, damaged, unsaved } = this.handover.look(agentId, connection_id);
    let taken = [];
    try { taken = new Replies(this.root, agentId).files(connection_id, row.agent_id); } catch { return { after: null, unknown: 'list_unsaved' }; }
    if (unsaved) return { after: null, unknown: 'list_unsaved' };
    // A damaged list still names messages, but not where they stand.
    if (damaged.lists > 0) return { after: null, unknown: 'list_damaged' };
    const unread = row.staged.filter(event => !client.isRead(event) && !this.isOwn(agentId, connection, event)).map(event => ({ id: event.resource.id, seq: event.seq }));
    // Several events can be about the same thing, and then the first one counts.
    const open = [...given, ...taken, ...unread], places = open.map(item => item.seq);
    if (!places.every(Number.isSafeInteger)) return { after: null, unknown: 'place_unknown' };
    return { after: Math.max(0, Math.min(row.cursor, ...places.map(seq => seq - 1))), held: new Set(open.map(item => item.id)).size };
  }

  async #status(agent) {
    const items = agent === undefined ? this.bindings.list() : [this.#findConnected(agent)];
    const isBroken = this.#isBroken(), toolsOf = waiting => (waiting && isBroken ? 'launcher_unavailable' : waiting?.tools ?? null);
    const protectNotice = this.protect?.statusNotice?.();
    const guardNotice = protectNotice ? null : (typeof this.guardNotice === 'function' ? this.guardNotice() : this.guardNotice);
    return {
      agents: await Promise.all(items.map(async ({ agentId, connection }) => {
        const seat = this.#seatOf(agentId, connection), { move } = connection;
        const health = seat?.client?.row ? seat.client.monitorHealth() : null;
        const disconnecting = connection.state === 'paused' && connection.reason === SEAT_DISCONNECTING;
        // A paused seat may still be closing.
        const state = connection.state === 'paused' ? connection.reason ?? 'paused' : health?.state ?? (hasLeft(seat) ? 'left_by_agent' : seat?.error ?? 'opening');
        const problem = disconnecting ? this.#disconnectErrors.get(agentId) : null;
        const disconnectError = problem?.connectionId === connection.connection_id ? problem.code : null;
        const { codes, unread, refused, noTry, expiresAt } = this.#faultsNow(agentId, connection, seat);
        return { agent_id: agentId, room_name: connection.room_name, ...ownerIdsOf(connection), state, ...(!disconnecting && move?.to && { move: { to: move.to, error: this.moves.problem(agentId) } }), ...(disconnectError && { disconnect_error: disconnectError }), unread: disconnecting ? null : health?.pending_events ?? null, wakes: connection.wakes ?? 0, ...(connection.wake_delay && { wake_delay: connection.wake_delay }), tools: toolsOf(this.#waiting.get(agentId)),
          activity: await this.activity(agentId), faults: codes, handover: { ...this.handover.problems(agentId, connection.connection_id), unread },
          ...(codes.includes(RENEWAL) && { expires_at: expiresAt }),
          ...(refused && !disconnecting && { refused: { count: refused.count, next_at: connection.state === 'active' && !noTry ? new Date(refused.at).toISOString() : null, ...(noTry && { no_try: noTry }) } }),
          ...(agent !== undefined && { position: this.#position(agentId, connection) }) };
      })),
      ...(protectNotice && { protect_notice: protectNotice }),
      ...(guardNotice && { guard_notice: guardNotice }),
    };
  }

  /** The faults of a connection, without those that are over but stay until the next tick, and what belongs to them. */
  #faultsNow(agentId, connection, seat) {
    const { codes: known, isKnown, unread } = this.faults(agentId, connection);
    const noTry = connection.refused ? this.noTry(agentId, connection) : null, refused = noTry === 'nothing_waits' ? undefined : connection.refused;
    // The next tick would clear these. A renewal that has succeeded, or a refusal that is over, is not shown until then.
    const expiresAt = seat?.client?.row?.expires_at ?? null, isOver = { [RENEWAL]: Date.parse(expiresAt) - Date.now() > renewalWindowMs, [WAKE_REFUSED]: !(refused?.count >= REFUSED_FAULT) };
    return { codes: known.filter(code => !isOver[code]), isKnown, unread, refused, noTry, expiresAt };
  }

  /**
   * `rooms status --json`, for a program of the owner that watches the connections. Every saved connection is in it, and each
   * has every field: null is what is not known. It asks neither the room nor Paseo. The README lists the values, so
   * a new value or field is written there; a changed meaning needs a new `schema_version`.
   */
  #statusJson(agent) {
    const items = agent === undefined ? this.bindings.list() : [this.#findConnected(agent)];
    // What fails for one connection is not known there. It must not hide the connection, or the others.
    const known = look => { try { return look(); } catch { return null; } };
    return { schema_version: 1, generated_at: new Date().toISOString(), connections: items.map(({ agentId, connection }) => {
      const seat = this.#seatOf(agentId, connection), faults = known(() => this.#faultsNow(agentId, connection, seat));
      // A paused connection is not open, also while its seat is still closing.
      const open = connection.state === 'paused' ? undefined : seat;
      const { after = null, held = null, unknown = null } = known(() => this.#position(agentId, connection)) ?? { unknown: 'list_unsaved' };
      return {
        agent: agentId, client_id: connection.client_id ?? null, server_id: connection.server_id ?? null,
        state: this.#publicState(connection, seat), position: { after, held, unknown }, wake_delay_s: connection.wake_delay ?? 0,
        // As in the health file for an open connection.
        last_successful_poll: open?.client?.lastSuccessAt ?? null,
        renewal: this.#renewalOf(open, faults?.codes ?? []), faults: faults?.isKnown ? faults.codes : null,
      };
    }) };
  }

  /** A closed list of states, unlike the one of `rooms status`, which also names the errors of the connector. */
  #publicState(connection, seat) {
    if (connection.state === 'paused') return ['agent_archived', 'agent_deleted', 'moving', SEAT_DISCONNECTING].includes(connection.reason) ? connection.reason : 'paused';
    if (hasLeft(seat)) return 'left_by_agent';
    if (pollingOf(seat).stopped) return 'stopped';
    const state = seat?.client?.row ? seat.client.monitorHealth().state : null;
    // The connector says that it runs from its start on, also while its first poll still waits for an answer.
    if (state === 'running' && !seat.client.lastSuccessAt) return 'opening';
    if (['running', 'reconnecting', 'backpressure'].includes(state)) return state;
    return seat?.error ? 'not_open' : 'opening';
  }

  /** How it stands with the end of the credential. The plugin renews it during its last 24 hours. */
  #renewalOf(seat, codes) {
    if (seat?.error === 'credential_rotation_uncertain') return { state: 'failed', expires_at: null };
    const at = seat?.client?.row?.expires_at ?? null, left = Date.parse(at) - Date.now();
    if (!Number.isFinite(left)) return { state: null, expires_at: null };
    return { state: left <= 0 ? 'ended' : codes.includes(RENEWAL) ? 'overdue' : left <= renewalWindowMs ? 'due' : 'not_due', expires_at: at };
  }

  /** Sets the pause before a wake. 0 removes it, and the wakes are as if it had never been set. */
  #wakeDelay(agent, seconds) {
    checkWakeDelay(seconds, 'Nothing was changed.');
    const { agentId, connection } = this.#findConnected(agent);
    if (connection.reason === SEAT_DISCONNECTING) throw failure('disconnect_in_progress', `This connection is being disconnected. Nothing was changed. Run "rooms disconnect ${agentId}" to finish.`);
    try { this.bindings.update(agentId, connection.connection_id, { wake_delay: seconds || undefined, ...(seconds === 0 && { first_waiting: undefined }) }); }
    catch (error) { throw failure(codeOf(error), 'The plugin cannot write to its storage folder. Nothing was changed.'); }
    this.log(`agent=${agentId} connection=${connection.connection_id} pause before a wake seconds=${seconds}`);
    this.onWakeDelay(agentId);
    return { agent_id: agentId, room_name: connection.room_name, wake_delay: seconds };
  }

  /** Gives a connection the owner's two ids, or replaces them. The log does not name them. */
  #label(agent, ids) {
    checkOwnerIds(ids, 'Nothing was changed.');
    const { agentId, connection } = this.#findConnected(agent);
    if (connection.reason === SEAT_DISCONNECTING) throw failure('disconnect_in_progress', `This connection is being disconnected. Nothing was changed. Run "rooms disconnect ${agentId}" to finish.`);
    try { this.bindings.update(agentId, connection.connection_id, ids); }
    catch (error) { throw failure(codeOf(error), 'The plugin cannot write to its storage folder. Nothing was changed.'); }
    this.log(`agent=${agentId} connection=${connection.connection_id} the owner's ids were saved`);
    return { agent_id: agentId, ...ids, before: connection.client_id === undefined ? null : ownerIdsOf(connection) };
  }

  async #disconnect(agent) {
    const { agentId, connection } = this.#findConnected(agent);
    return this.#waitForDisconnect(agentId, this.#startDisconnect(agentId, connection));
  }

  /** Starts disconnecting a saved connection, or returns the work already running for it. */
  #startDisconnect(agentId, connection) {
    const existing = this.#disconnecting.get(agentId);
    if (existing?.connectionId === connection.connection_id) return existing;
    const work = this.#carryOutDisconnect(agentId, connection.connection_id).finally(() => {
      if (this.#disconnecting.get(agentId)?.work === work) this.#disconnecting.delete(agentId);
    });
    // Background work can outlive a timed-out command or startup resume; callers await `entry.work` directly.
    work.catch(() => {});
    const entry = { connectionId: connection.connection_id, work };
    this.#disconnecting.set(agentId, entry);
    return entry;
  }

  #leaseError(agentId, error, { credentialDeleted = false } = {}) {
    if (credentialDeleted) {
      if (error.code === 'connection_in_use') return `The credential is deleted, and only the room lease could not be released because another process holds it. Run "rooms disconnect ${agentId}" again once that process has released it.`;
      if (error.code === 'connection_lease_changed') return `The credential is deleted, and only the room lease could not be released because another process changed it; the lease file was left untouched. Run "rooms disconnect ${agentId}" again once the lease is free.`;
      if (error.code === 'malformed_lease') return `The credential is deleted, and only the room lease could not be released because the lease file is damaged and was left untouched. "rooms status" shows the connection as unfinished.`;
      return `The credential is deleted, and only the room lease could not be released (${codeOf(error)}). Fix the cause and run "rooms disconnect ${agentId}" again.`;
    }
    if (error.code === 'connection_in_use') return `Another process still holds the room lease. The credential was kept; run "rooms disconnect ${agentId}" again once that process has released it.`;
    if (error.code === 'connection_lease_changed') return `The room lease was changed by another process and was left untouched. The credential was kept; run "rooms disconnect ${agentId}" again once the lease is free.`;
    if (error.code === 'malformed_lease') return `The room lease file is damaged and was left untouched. The credential was kept; "rooms status" shows the connection as unfinished.`;
    return `The room lease could not be released (${codeOf(error)}). The credential was kept; fix the cause and run "rooms disconnect ${agentId}" again.`;
  }

  async #carryOutDisconnect(agentId, connectionId) {
    const current = this.bindings.connections(agentId).find(item => item.connection_id === connectionId);
    if (!current) throw failure('not_connected', 'This agent is not connected to a room.');
    if (this.#stopped) throw failure('stopping', 'The plugin is stopping.');
    const { room_name, move } = current;
    const marked = current.state === 'paused' && current.reason === SEAT_DISCONNECTING;
    // Mark first and stop any move in the same turn (no await between them), so new calls, wakes and
    // restarts see the disconnect at once while `move.to` stays saved until both credentials are gone.
    if (!marked) {
      this.bindings.update(agentId, connectionId, { state: 'paused', reason: SEAT_DISCONNECTING, wake: null, reopen_for: undefined, cleared: undefined }, !this.#paseo && current.wake?.id);
      this.#settle(agentId, 'disconnected');
      this.onDisconnected(agentId, current);
    }
    const moveEnded = this.moves?.abort(agentId);
    this.#disconnectErrors.delete(agentId);
    try {
      await moveEnded;
      if (this.#stopped) throw failure('stopping', 'The plugin is stopping.');
      try { await this.seats.close(agentId, connectionId); }
      catch (error) {
        this.log(`agent=${agentId} connection=${connectionId} could not release its lease code=${codeOf(error)}`);
        throw failure('lease_not_released', this.#leaseError(agentId, error));
      }
      if (this.#stopped) throw failure('stopping', 'The plugin is stopping.');
      const directory = seatDirectory(this.root, agentId);
      const credentialPath = path.join(directory, `${connectionId}.json`);
      const leasePath = path.join(directory, `${connectionId}.json.lease`);
      const { ConnectionStore } = this.seats.connector;
      const leaseKey = `${agentId}/${connectionId}`;
      let store = this.#disconnectLeases.get(leaseKey);
      const heldNonce = store?.leases?.get(connectionId);
      const holdsOwnLease = () => {
        if (!heldNonce) return false;
        const bytes = readRegularFile(leasePath);
        if (bytes === null) return false;
        const lease = JSON.parse(bytes.toString('utf8'));
        return lease?.pid === process.pid && lease?.nonce === heldNonce;
      };
      const credentialsGone = () => {
        try {
          return !lstatSync(credentialPath, { throwIfNoEntry: false }) &&
            (!move?.to || !lstatSync(path.join(seatDirectory(this.root, move.to), `${connectionId}.json`), { throwIfNoEntry: false }));
        } catch { return false; }
      };
      // Acquire the seat lease through the connector before deleting anything: this takes over only a dead
      // process's lease (including without /proc) and refuses any living or damaged lease without deleting it.
      // Reuse a lease already held by an earlier disconnect attempt in this process whose release failed.
      try {
        checkAgentDirectory(directory);
        checkLease(leasePath);
        if (!holdsOwnLease()) {
          this.#disconnectLeases.delete(leaseKey);
          store = boundStore(ConnectionStore, this.root, agentId, connectionId, this.seats.cabinet);
          await store.acquire(connectionId);
          this.#disconnectLeases.set(leaseKey, store);
        }
      } catch (error) {
        const deleted = credentialsGone();
        if (!deleted && !lstatSync(leasePath, { throwIfNoEntry: false }) && ['EACCES', 'EPERM', 'EROFS'].includes(error.code)) {
          this.log(`agent=${agentId} connection=${connectionId} could not delete its credential code=${codeOf(error)}`);
          throw failure('credential_not_deleted', `The room credential could not be deleted (${codeOf(error)}). Fix the cause and run "rooms disconnect ${agentId}" again.`);
        }
        this.log(`agent=${agentId} connection=${connectionId} could not acquire its lease code=${codeOf(error)}`);
        throw failure('lease_not_released', this.#leaseError(agentId, error, { credentialDeleted: deleted }));
      }
      let deleteError = null, credentialsDeleted = false;
      try {
        if (this.#stopped) throw failure('stopping', 'The plugin is stopping.');
        if (move?.to) {
          try { this.moves.discard(move.to, connectionId); }
          catch (error) {
            this.log(`agent=${move.to} connection=${connectionId} could not delete its credential code=${codeOf(error)}`);
            throw failure('credential_not_deleted', `The prepared credential could not be deleted (${codeOf(error)}). Fix the cause and run "rooms disconnect ${agentId}" again.`);
          }
        }
        try {
          checkAgentDirectory(directory);
          rmSync(credentialPath, { force: true });
        } catch (error) {
          this.log(`agent=${agentId} connection=${connectionId} could not delete its credential code=${codeOf(error)}`);
          throw failure('credential_not_deleted', `The room credential could not be deleted (${codeOf(error)}). Fix the cause and run "rooms disconnect ${agentId}" again.`);
        }
        credentialsDeleted = true;
      } catch (error) {
        deleteError = error;
        throw error;
      } finally {
        try {
          await store.release(connectionId);
          this.#disconnectLeases.delete(leaseKey);
        } catch (error) {
          this.log(`agent=${agentId} connection=${connectionId} could not release its lease code=${codeOf(error)}`);
          if (!deleteError) throw failure('lease_not_released', this.#leaseError(agentId, error, { credentialDeleted: credentialsDeleted }));
        }
      }
      try { this.handover.forget(agentId, connectionId); }
      catch (error) {
        this.log(`agent=${agentId} connection=${connectionId} could not delete its list of given messages code=${codeOf(error)}`);
        throw failure('handover_not_deleted', `The list of given messages could not be deleted (${codeOf(error)}). Fix the cause and run "rooms disconnect ${agentId}" again.`);
      }
      try { this.requests?.forget(connectionId); }
      catch (error) { this.log(`agent=${agentId} connection=${connectionId} could not delete the marks of its requests code=${codeOf(error)}`); }
      // An agent has one connection, so all of them are of this one or an earlier one.
      for (const id of move?.to ? [agentId, move.to] : [agentId]) {
        try { new Replies(this.root, id).clear(); }
        catch (error) { this.log(`agent=${id} connection=${connectionId} could not delete its saved answers code=${codeOf(error)}`); }
      }
      this.#pageChoice.forget(connectionId);
      if (this.#stopped) throw failure('stopping', 'The plugin is stopping.');
      this.bindings.remove(agentId, connectionId);
      this.#disconnectErrors.delete(agentId);
      this.log(`agent=${agentId} connection=${connectionId} disconnected`);
      return { agent_id: agentId, room_name };
    } catch (error) {
      if (error.code !== 'stopping') this.#disconnectErrors.set(agentId, { connectionId, code: codeOf(error) });
      throw error;
    }
  }

  async #waitForDisconnect(agentId, active) {
    const timedOut = Symbol('timedOut'), ended = new AbortController();
    const signal = AbortSignal.any([ended.signal, this.#stopControl.signal]);
    const outcome = await Promise.race([
      active.work,
      delay(this.disconnectMs, timedOut, { signal, ref: false }).catch(() => timedOut),
    ]).finally(() => ended.abort());
    if (this.#stopped) throw failure('stopping', 'The plugin is stopping.');
    if (outcome === timedOut) {
      const seat = this.#seatOf(agentId, { connection_id: active.connectionId });
      const message = (seat?.activeCalls ?? 0) > 0
        ? `A room call is still running. Disconnecting continues in the background; run "rooms disconnect ${agentId}" again.`
        : `Disconnecting has not finished yet; it continues in the background. Run "rooms disconnect ${agentId}" again.`;
      throw failure('disconnect_in_progress', message);
    }
    return outcome;
  }
}
