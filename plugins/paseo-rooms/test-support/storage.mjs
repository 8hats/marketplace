import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { userInfo } from 'node:os';
import { importConnector, installConnector } from '../server/connector.mjs';
import { Bindings, prepareStorage, seatDirectory } from '../server/storage.mjs';

export const connectorSource = readFileSync(new URL('../server/connector/cowork-mcp.txt', import.meta.url), 'utf8');
export const commandSource = readFileSync(new URL('../server/rooms-command.mjs.txt', import.meta.url), 'utf8');
export const shimSource = readFileSync(new URL('../server/shim.mjs.txt', import.meta.url), 'utf8');

const stops = new WeakMap();
/** Runs before the scratch folder is removed; a seat that stops later would create it again. */
export const stopBeforeRemoval = (t, stop) => { stops.get(t).push(stop); };

/** A private scratch folder, removed after the test. Never the default storage folder. */
export function scratch(t, cabinetStorage = false) {
  // /var/tmp is writable by other users, so Cabinet cannot run scripts there.
  const directory = mkdtempSync(path.join(cabinetStorage ? userInfo().homedir : '/var/tmp', 'paseo-rooms-test-'));
  // A test may have several folders.
  if (!stops.has(t)) stops.set(t, []);
  t.after(async () => {
    for (const stop of stops.get(t)) await stop();
    rmSync(directory, { recursive: true, force: true });
  });
  return path.join(directory, 'storage');
}

/** Uses an invitation and leaves the credential in the agent's store, without a binding. */
export async function saveCredential({ root, room, agentId, name = agentId }) {
  prepareStorage(root);
  const { CentralClient, ConnectionStore } = await importConnector(installConnector(root, connectorSource));
  const client = new CentralClient({ store: new ConnectionStore(seatDirectory(root, agentId)), origin: room.origin, fetchFn: room.fetchFn });
  const { connection_id, room_id, room_name } = await client.connect({ invite: room.invite(), as_agent: name });
  await client.disconnect({ preserveWatch: true });
  return { connection_id, room_id, room_name };
}

/** Saves a seat the way a later `rooms connect` will: use the invitation, then record the binding. */
export async function saveSeat({ root, room, agentId }) {
  const connection = await saveCredential({ root, room, agentId });
  new Bindings(root).add(agentId, connection);
  return connection.connection_id;
}

/** The connector's own record of a seat, and a way to change it while no plugin runs. */
export const recordFile = (root, agentId, connectionId) => path.join(seatDirectory(root, agentId), `${connectionId}.json`);
export const readRecord = (root, agentId, connectionId) => JSON.parse(readFileSync(recordFile(root, agentId, connectionId), 'utf8'));
export function changeRecord(root, agentId, connectionId, change) {
  writeFileSync(recordFile(root, agentId, connectionId), JSON.stringify({ ...readRecord(root, agentId, connectionId), ...change }));
}
/** The connector renews a credential during its last 24 hours. */
export const expiresSoon = () => ({ expires_at: new Date(Date.now() + 36e5).toISOString() });

/** Process ids holding a lease now, by agent id. */
export function leases(root, agentIds) {
  return Object.fromEntries(agentIds.flatMap(agentId => {
    const directory = seatDirectory(root, agentId);
    return readdirSync(directory).filter(name => name.endsWith('.lease')).map(name => [agentId, JSON.parse(readFileSync(path.join(directory, name), 'utf8')).pid]);
  }));
}

export async function until(check, what, timeoutMs = 5000) {
  for (const end = Date.now() + timeoutMs; Date.now() < end;) {
    const value = await check();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out waiting for ${what}`);
}
