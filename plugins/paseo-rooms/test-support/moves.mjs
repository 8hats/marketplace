import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { FakeRoom } from './fake-room.mjs';
import { allPoll, FakePaseo, runRooms, start } from './plugin.mjs';
import { ShimClient } from './shim.mjs';
import { readRecord, recordFile, saveSeat, scratch, stopBeforeRemoval, until } from './storage.mjs';

export const from = '11111111-2222-4333-8444-555555555555', to = '22222222-2222-4333-8444-555555555555', other = '33333333-2222-4333-8444-555555555555';
export const people = (change = {}) => ({ [from]: {}, [to]: {}, [other]: {}, ...change });
export const moved = `Agent ${to} now has the connection of agent ${from} to the room "Fake room", with everything unread. The old agent has no access any more.\nIt has been reopened and has its room tools.\n`;

/** A running plugin in which `from` has a seat, with Paseo's API already known to it. */
export async function connected(t, { agents = people(), joinEvents = false, ...options } = {}) {
  const root = scratch(t), room = new FakeRoom({ joinEvents }), connection = await saveSeat({ root, room, agentId: from }), credential = readRecord(root, from, connection).credential;
  const plugin = start(t, root, room, options), paseo = new FakePaseo(plugin, agents);
  await until(() => plugin.lines.some(line => line.startsWith('started')), 'the start');
  await allPoll(room, [from]);
  await paseo.endTurn(other);
  return { root, room, connection, credential, plugin, paseo, move: (args = [from, to]) => runRooms(root, ['move', ...args]) };
}
/** The next plugin process on a storage folder. `other` ends a turn, so that it knows Paseo's API. */
export async function next(t, root, room, { agents = people(), hook = true, ...options } = {}) {
  const plugin = start(t, root, room, options), paseo = new FakePaseo(plugin, agents);
  await until(() => plugin.lines.some(line => line.startsWith('started')), 'the start');
  if (hook) await paseo.endTurn(other);
  return { plugin, paseo };
}
export const saved = root => JSON.parse(readFileSync(path.join(root, 'bindings.json'), 'utf8'));
export const holder = root => Object.keys(saved(root).agents);
export const hasRecord = (root, agentId, connection) => existsSync(recordFile(root, agentId, connection));
export const files = directory => readdirSync(directory, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile()).map(entry => path.join(entry.parentPath, entry.name));
/** Files outside the agents' own folders for credentials that hold one of these secrets. */
export const leaks = (root, secrets) => files(path.dirname(root)).filter(file => !file.startsWith(path.join(root, 'seats')) && secrets.some(secret => readFileSync(file).includes(secret)));
export async function openShim(t, paseo, agentId) {
  const shim = new ShimClient(paseo.agent(agentId).mcpServers['paseo-rooms']);
  stopBeforeRemoval(t, () => shim.close());
  await shim.open();
  return shim;
}
export const arrived = async (t, paseo) => (await (await openShim(t, paseo, to)).call('ac_messages')).messages.map(message => message.text);
/** What a killed process leaves: a copy of its storage, with leases of a process that is gone. */
export function killedCopy(t, root) {
  const copy = scratch(t);
  mkdirSync(path.dirname(copy), { recursive: true });
  cpSync(root, copy, { recursive: true, filter: file => !lstatSync(file).isSocket() });
  for (const file of files(copy).filter(name => name.endsWith('.lease'))) {
    const lease = readFileSync(file, 'utf8');
    // The process still runs, so the copy can meet a lease that is just being written. Then it is as before that.
    if (lease) writeFileSync(file, JSON.stringify({ ...JSON.parse(lease), pid: 999999999 })); else rmSync(file);
  }
  return copy;
}

/** A shim of the old agent, as it was opened before the move. */
export async function openShimOf(t, paseo) {
  await paseo.open(from);
  return openShim(t, paseo, from);
}
