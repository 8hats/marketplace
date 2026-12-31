import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { failure } from './failure.mjs';
import { readRegularFile, writeFileAtomically } from './files.mjs';

/** v1: one agent holds one room connection. The stored format is a list, so this can grow later. */
export const MAX_CONNECTIONS_PER_AGENT = 1;
/** `active` seats are polled. `paused` seats keep their connection but are not opened. */
export const CONNECTION_STATES = ['active', 'paused'];
/** The longest pause before a wake that the owner can set, in seconds. */
export const MAX_WAKE_DELAY = 300;
/** The reason saved with a paused seat while `rooms disconnect` is finishing. */
export const SEAT_DISCONNECTING = 'disconnecting';

export function storageRoot({ env = process.env, home = homedir() } = {}) {
  const root = env.PASEO_ROOMS_HOME ?? path.join(home, '.local', 'share', 'paseo-rooms');
  if (!path.isAbsolute(root)) throw failure('unsafe_storage_root', 'PASEO_ROOMS_HOME must be an absolute path.');
  return path.normalize(root);
}

/**
 * Every existing part of the path must be a real folder. The connector refuses a seat below a link, so
 * the plugin must refuse it too, and before it creates anything at the link's destination.
 */
function refuseLinks(directory) {
  let part = path.parse(directory).root;
  for (const name of directory.slice(part.length).split(path.sep).filter(Boolean)) {
    part = path.join(part, name);
    const info = lstatSync(part, { throwIfNoEntry: false });
    if (!info) return;
    if (!info.isDirectory()) throw failure('unsafe_storage_root', `${part} must be a directory, not a link. Set PASEO_ROOMS_HOME to a path without links.`);
  }
}

function refuseShared(directory) {
  const info = lstatSync(directory, { throwIfNoEntry: false });
  if (!info || process.platform === 'win32') return;
  if (info.uid !== process.getuid()) throw failure('unsafe_storage_root', `${directory} belongs to another user.`);
  if (info.mode & 0o077) throw failure('unsafe_storage_root', `${directory} is open to other users. Run chmod 700 on it.`);
}

function privateDirectory(directory) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  refuseShared(directory);
}

/** Creates the storage folders. An existing folder open to others is refused, not changed. */
export function prepareStorage(root) {
  const directories = [root, ...['seats', 'runtime', 'shims', 'handover'].map(name => path.join(root, name))];
  directories.forEach(refuseLinks);
  directories.forEach(privateDirectory);
}

/**
 * The same checks for the folder of one agent, and for the folder that holds it. Call this before each
 * use, also before reading and removing. The folder is created only on request.
 */
export function checkAgentDirectory(directory, { create = false } = {}) {
  refuseLinks(directory);
  for (const part of [path.dirname(directory), directory]) (create ? privateDirectory : refuseShared)(part);
}

/** Each agent has its own connector store: its credential, unread events and lease. */
export function seatDirectory(root, agentId) {
  return path.join(root, 'seats', createHash('sha256').update(agentId).digest('hex'));
}

const agentIdPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const connectionIdPattern = /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
/** Check an id before an invitation link is used for it: the binding would be refused afterwards. */
export function checkAgentId(agentId) {
  if (typeof agentId !== 'string' || !agentIdPattern.test(agentId)) throw failure('invalid_agent_id', 'This is not a Paseo agent id. "paseo ls" shows the ids.');
}
/** The ids that the owner's own service gives a connection. They are for the owner only: never for the model, the room, a log or the page. */
const ownerIdPattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
/** Whether these are both ids. One alone says nothing. */
export const areOwnerIds = (...ids) => ids.length === 2 && ids.every(id => typeof id === 'string' && ownerIdPattern.test(id));
/** The two ids of a connection as fields to copy, or no field. */
export const ownerIdsOf = ({ client_id, server_id }) => (client_id === undefined ? {} : { client_id, server_id });
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const invalid = where => failure('invalid_bindings', `bindings.json is not valid at ${where}. The file was left unchanged.`);

function checkConnection(connection, where) {
  if (!isObject(connection)) throw invalid(where);
  if (typeof connection.connection_id !== 'string' || !connectionIdPattern.test(connection.connection_id)) throw invalid(`${where}.connection_id`);
  for (const key of ['room_id', 'room_name']) if (typeof connection[key] !== 'string') throw invalid(`${where}.${key}`);
  if (!CONNECTION_STATES.includes(connection.state)) throw invalid(`${where}.state`);
  for (const key of ['announced_seq', 'wakes', 'reminded_seq', 'failed_seq']) {
    const value = key === 'announced_seq' ? connection[key] : connection[key] ?? 0;
    if (!Number.isSafeInteger(value) || value < 0) throw invalid(`${where}.${key}`);
  }
  if ((connection.client_id !== undefined || connection.server_id !== undefined) && !areOwnerIds(connection.client_id, connection.server_id)) throw invalid(`${where}.client_id or server_id`);
  if (connection.reason !== undefined && typeof connection.reason !== 'string') throw invalid(`${where}.reason`);
  if (connection.reopen_for !== undefined && (typeof connection.reopen_for !== 'string' || connection.reopen_for === '')) throw invalid(`${where}.reopen_for`);
  const { move } = connection;
  if (move !== undefined) {
    // Either on its way `to` an agent, or here `from` one whose record may still have to be deleted.
    const matches = (value, pattern) => typeof value === 'string' && pattern.test(value), ends = [move?.to, move?.from].filter(value => value !== undefined);
    if (!isObject(move) || !matches(move.id, connectionIdPattern) || ends.length !== 1 || !matches(ends[0], agentIdPattern) || (move.was !== undefined && typeof move.was !== 'string')) throw invalid(`${where}.move`);
    if (move.to !== undefined && connection.state !== 'paused') throw invalid(`${where}.state`);
  }
  const { wake_delay, first_waiting, refused } = connection;
  if (wake_delay !== undefined && (!Number.isSafeInteger(wake_delay) || wake_delay < 1 || wake_delay > MAX_WAKE_DELAY)) throw invalid(`${where}.wake_delay`);
  if (first_waiting !== undefined && !(isObject(first_waiting) && [first_waiting.seq, first_waiting.at].every(value => Number.isSafeInteger(value) && value >= 0))) throw invalid(`${where}.first_waiting`);
  if (refused !== undefined && !(isObject(refused) && [refused.count, refused.at].every(value => Number.isSafeInteger(value) && value > 0))) throw invalid(`${where}.refused`);
  const { delayed } = connection;
  if (delayed !== undefined && (!isObject(delayed) || Object.entries(delayed).some(([seq, stage]) => !/^[1-9]\d*$/.test(seq) || !['unannounced', 'announced', 'reminded'].includes(stage)))) throw invalid(`${where}.delayed`);
  const isSeqList = value => value === undefined || (Array.isArray(value) && value.every(seq => Number.isSafeInteger(seq) && seq > 0));
  if (!isSeqList(connection.failed_delayed)) throw invalid(`${where}.failed_delayed`);
  const isCount = value => value === undefined || (Number.isSafeInteger(value) && value >= 0);
  const wake = connection.wake ?? null;
  // `from` and `reminded_from` are copied into `cleared` when the agent is archived, which is checked the same way.
  if (wake !== null && !(isObject(wake) && typeof wake.id === 'string' && wake.id !== '' && (wake.text === null || typeof wake.text === 'string') && isCount(wake.from) && isCount(wake.reminded_from)
    && (wake.cli === undefined || (typeof wake.cli === 'number' && Number.isFinite(wake.cli))) && isSeqList(wake.delayed_announced) && isSeqList(wake.delayed_reminded))) throw invalid(`${where}.wake`);
  const { cleared } = connection;
  if (cleared !== undefined && !(isObject(cleared) && typeof cleared.id === 'string' && [cleared.from, cleared.reminded_from].every(value => Number.isSafeInteger(value) && value >= 0) && isSeqList(cleared.delayed_announced) && isSeqList(cleared.delayed_reminded))) throw invalid(`${where}.cleared`);
}

/**
 * Checks the format, which allows a longer list than v1 does; `Bindings` applies the v1 limit. Unknown
 * extra fields are kept. Any other version is refused, so a newer file is never overwritten.
 */
export function checkBindings(value) {
  if (!isObject(value)) throw invalid('the top level');
  if (value.version !== 1) throw failure('unsupported_bindings_version', 'bindings.json was written by another version of this plugin. The file was left unchanged.');
  if (!isObject(value.agents)) throw invalid('agents');
  if (value.withdrawals !== undefined && (!Array.isArray(value.withdrawals) || value.withdrawals.some(item =>
    !isObject(item) || typeof item.agentId !== 'string' || !agentIdPattern.test(item.agentId) ||
    typeof item.connectionId !== 'string' || !connectionIdPattern.test(item.connectionId) ||
    typeof item.id !== 'string' || !item.id))) throw invalid('withdrawals');
  // One connection is one identity with one inbox. Two agents, each with a copy in its own folder,
  // would hold separate leases for it and poll and renew it side by side.
  const owned = new Set();
  for (const [agentId, agent] of Object.entries(value.agents)) {
    if (!agentIdPattern.test(agentId)) throw invalid('an agent id');
    if (!isObject(agent) || !Array.isArray(agent.connections)) throw invalid(`agents.${agentId}`);
    agent.connections.forEach((connection, index) => {
      const where = `agents.${agentId}.connections[${index}]`;
      checkConnection(connection, where);
      if (owned.has(connection.connection_id)) throw invalid(`${where}.connection_id, which is listed twice`);
      owned.add(connection.connection_id);
    });
  }
  return value;
}

/** Which agent holds which connection. Contains no secrets; credentials stay in the seat folders. */
export class Bindings {
  #file;
  #value;

  constructor(root) {
    this.#file = path.join(root, 'bindings.json');
    const bytes = readRegularFile(this.#file);
    if (bytes === null) { this.#value = { version: 1, agents: {} }; return; }
    let parsed;
    try { parsed = JSON.parse(bytes.toString('utf8')); } catch { throw invalid('the top level'); }
    checkBindings(parsed);
    for (const [agentId, { connections }] of Object.entries(parsed.agents)) {
      if (connections.length > MAX_CONNECTIONS_PER_AGENT) {
        throw failure('connection_limit_reached', `bindings.json lists ${connections.length} connections for agent ${agentId}. This version allows ${MAX_CONNECTIONS_PER_AGENT}. The file was left unchanged.`);
      }
    }
    this.#value = parsed;
  }

  connections(agentId) {
    return Object.hasOwn(this.#value.agents, agentId) ? structuredClone(this.#value.agents[agentId].connections) : [];
  }

  /** Every saved connection as `{ agentId, connection }`. */
  list() {
    return Object.keys(this.#value.agents).flatMap(agentId => this.connections(agentId).map(connection => ({ agentId, connection })));
  }

  /** Call this before an invitation link is used, so a refused attempt does not burn the link. */
  assertCanConnect(agentId) {
    const current = this.connections(agentId);
    if (current.length >= MAX_CONNECTIONS_PER_AGENT) {
      if (current[0].reason === SEAT_DISCONNECTING) {
        throw failure('disconnect_in_progress', `This agent is still disconnecting from the room "${current[0].room_name}". Run "rooms disconnect ${agentId}" to finish, then try again.`, { room_name: current[0].room_name });
      }
      throw failure('connection_limit_reached', `This agent is already connected to the room "${current[0].room_name}".`, { room_name: current[0].room_name });
    }
    const incoming = this.list().find(({ connection }) => connection.move?.to === agentId);
    if (incoming) {
      if (incoming.connection.reason === SEAT_DISCONNECTING) {
        throw failure('disconnect_in_progress', `A connection that was being moved to this agent is still disconnecting. Run "rooms disconnect ${incoming.agentId}" to finish, then try again.`);
      }
      throw failure('move_in_progress', 'A room connection is being moved to this agent.');
    }
  }

  /** @param connection may also bring the owner's two ids and the pause before a wake, which are then saved in the same write. */
  add(agentId, { connection_id, room_id, room_name, ...more }) {
    this.assertCanConnect(agentId);
    const next = structuredClone(this.#value);
    const agent = Object.hasOwn(next.agents, agentId) ? next.agents[agentId] : (next.agents[agentId] = { connections: [] });
    agent.connections.push({ connection_id, room_id, room_name, state: 'active', announced_seq: 0, ...ownerIdsOf(more), ...(more.wake_delay && { wake_delay: more.wake_delay }) });
    this.#save(next);
  }

  /**
   * Changes fields of a saved connection. `undefined` removes a field.
   * @param withdrawn a wake that must be taken out of the agent's queue, remembered in the same write.
   */
  update(agentId, connectionId, change, withdrawn) {
    const next = structuredClone(this.#value), agent = Object.hasOwn(next.agents, agentId) ? next.agents[agentId] : null;
    const connection = agent?.connections.find(item => item.connection_id === connectionId);
    if (!connection) throw failure('not_connected', 'This agent does not have that connection.');
    Object.assign(connection, change);
    if (connection.read_wake !== connection.wake?.id) delete connection.read_wake;
    for (const key of Object.keys(change)) if (change[key] === undefined) delete connection[key];
    if (withdrawn) (next.withdrawals ??= []).push({ agentId, connectionId, id: withdrawn });
    this.#save(next);
  }

  /**
   * Gives a connection that is on its way to its new agent, in one write. For that agent nothing is announced
   * yet. `move.from` stays until the record of the old agent is deleted. The owner's ids and the pause before a wake belong
   * to the connection, so they go along, the pause with the moment from which it counts.
   */
  finishMove(agentId, connectionId) {
    const next = structuredClone(this.#value), connection = this.connections(agentId).find(item => item.connection_id === connectionId), to = connection?.move?.to;
    if (!to || connection.reason === SEAT_DISCONNECTING) throw failure('not_moving', 'This connection is not being moved.');
    // Another version of the plugin may have connected the new agent meanwhile.
    if (this.connections(to).length >= MAX_CONNECTIONS_PER_AGENT) throw failure('connection_limit_reached', 'The new agent is already connected to a room.');
    const left = next.agents[agentId].connections.filter(item => item.connection_id !== connectionId);
    if (left.length > 0) next.agents[agentId].connections = left; else delete next.agents[agentId];
    const { room_id, room_name, wake_delay, first_waiting, move: { id } } = connection;
    next.agents[to] = { ...next.agents[to], connections: [{ connection_id: connectionId, room_id, room_name, state: 'active', announced_seq: 0, ...ownerIdsOf(connection), ...(wake_delay && { wake_delay }), ...(first_waiting && { first_waiting }), move: { id, from: agentId } }] };
    this.#save(next);
  }

  remove(agentId, connectionId, pendingWake) {
    const next = structuredClone(this.#value);
    // Remember the deferred withdrawal in the same write that removes its connection.
    if (pendingWake) (next.withdrawals ??= []).push({ agentId, connectionId, id: pendingWake });
    const left = this.connections(agentId).filter(connection => connection.connection_id !== connectionId);
    if (left.length > 0) next.agents[agentId].connections = left; else delete next.agents[agentId];
    this.#save(next);
  }

  withdrawals() { return structuredClone(this.#value.withdrawals ?? []); }

  finishWithdrawal(id) {
    if (!this.#value.withdrawals?.some(item => item.id === id)) return;
    const next = structuredClone(this.#value);
    next.withdrawals = next.withdrawals.filter(item => item.id !== id);
    if (!next.withdrawals.length) delete next.withdrawals;
    this.#save(next);
  }

  /** Writes the same content again. Call this before a link is used: a full disk then costs no link. */
  checkWritable() { this.#save(this.#value); }

  #save(next) {
    writeFileAtomically(this.#file, `${JSON.stringify(checkBindings(next), null, 2)}\n`);
    this.#value = next;
  }
}
