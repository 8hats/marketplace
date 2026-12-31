import assert from 'node:assert/strict';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Handover } from '../server/handover.mjs';
import { Health } from '../server/health.mjs';
import { LIMITS } from '../server/incident-state.mjs';
import { Bindings } from '../server/storage.mjs';
import { Wakes } from '../server/wakes.mjs';
import { FakeRoom } from '../test-support/fake-room.mjs';
import { connected, files, from, next, openShim, openShimOf, other, people, saved, to as target } from '../test-support/moves.mjs';
import { allPoll, readHealth, runRooms, start } from '../test-support/plugin.mjs';
import { changeRecord, readRecord, recordFile, saveSeat, scratch, until } from '../test-support/storage.mjs';

// `rooms status --json`, for a program of the owner that watches the connections. README, "status --json", lists all values.
Health.tickSeconds = 1;

const fields = ['agent', 'client_id', 'server_id', 'state', 'position', 'wake_delay_s', 'last_successful_poll', 'renewal', 'faults'];
const states = ['running', 'reconnecting', 'backpressure', 'opening', 'not_open', 'stopped', 'left_by_agent', 'agent_archived', 'agent_deleted', 'moving', 'disconnecting', 'paused'];
const agentOf = number => `${String(number).padStart(8, '0')}-2222-4333-8444-555555555555`;
const time = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;
/** Runs the command and checks what holds for every answer. */
async function look(root, ...args) {
  const { code, stdout, stderr } = await runRooms(root, ['status', ...args, '--json']);
  assert.deepEqual([code, stderr], [0, '']);
  const value = JSON.parse(stdout);
  assert.deepEqual(Object.keys(value), ['schema_version', 'generated_at', 'connections']);
  assert.equal(value.schema_version, 1);
  assert.match(value.generated_at, time);
  for (const item of value.connections) {
    assert.deepEqual(Object.keys(item), fields);
    assert.ok(states.includes(item.state), item.state);
    assert.deepEqual(Object.keys(item.position), ['after', 'held', 'unknown']);
    assert.equal(item.position.after === null, item.position.unknown !== null);
    assert.deepEqual(Object.keys(item.renewal), ['state', 'expires_at']);
    assert.ok(item.last_successful_poll === null || time.test(item.last_successful_poll));
  }
  return value.connections;
}
const one = async (root, agent = from) => (await look(root, agent))[0];
/** Changes a saved connection while no plugin runs. */
function change(root, agentId, values) { const bindings = new Bindings(root); bindings.update(agentId, bindings.connections(agentId)[0].connection_id, values); }

describe('rooms status --json', { concurrency: 4 }, () => {
test('shows a connection with every field, and nothing that is not for this list', async t => {
  const { root, room, connection, credential } = await connected(t);
  await runRooms(root, ['label', from, '--client-id', 'c-0001', '--server-id', 's-01']);
  await runRooms(root, ['wake-delay', from, '30']);
  room.post('postMessage', 'The tulips are here');
  await until(async () => (await one(root)).position.held === 1, 'the message');
  const answer = await one(root), record = readRecord(root, from, connection);
  assert.deepEqual({ ...answer, last_successful_poll: null }, { agent: from, client_id: 'c-0001', server_id: 's-01', state: 'running', position: { after: 0, held: 1, unknown: null }, wake_delay_s: 30, last_successful_poll: null, renewal: { state: 'not_due', expires_at: record.expires_at }, faults: [] });
  const { stdout } = await runRooms(root, ['status', '--json']);
  for (const secret of [connection, credential, 'Fake room', saved(root).agents[from].connections[0].room_id, 'tulips', 'Person']) assert.ok(!stdout.includes(secret), secret);
  assert.deepEqual(await look(root, from.slice(0, 8)).then(items => items.map(({ agent }) => agent)), [from]);
});

test('no connection gives an empty list, and one without ids or a pause gives null and 0', async t => {
  const { root } = await connected(t), { client_id, server_id, wake_delay_s } = await one(root);
  assert.deepEqual([client_id, server_id, wake_delay_s], [null, null, 0]);
  await runRooms(root, ['disconnect', from]);
  assert.deepEqual(await look(root), []);
});

test('the last successful poll is the one of the health file, and stays behind when polls fail', async t => {
  const { root, room } = await connected(t);
  room.offline = true;
  await until(async () => (await one(root)).state === 'reconnecting', 'the failure');
  const { last_successful_poll: at } = await one(root);
  assert.match(at, time);
  await until(() => readHealth(root).seats.find(({ seat }) => seat === from)?.last_successful_poll === at, 'the same value in the health file');
  assert.equal((await one(root)).last_successful_poll, at);
});

test('every saved connection is in the list, whatever its state', async t => {
  const names = Array.from({ length: 7 }, (_, index) => agentOf(index + 1)), root = scratch(t), room = new FakeRoom();
  for (const name of [from, ...names]) await saveSeat({ root, room, agentId: name });
  const [archived, deleted, moving, disconnecting, left, ended, lost] = names;
  change(root, archived, { state: 'paused', reason: 'agent_archived' });
  change(root, deleted, { state: 'paused', reason: 'agent_deleted' });
  change(root, moving, { state: 'paused', reason: 'moving', move: { id: '11111111-1111-4111-8111-111111111111', to: target } });
  change(root, disconnecting, { state: 'paused', reason: 'disconnecting' });
  const idOf = name => saved(root).agents[name].connections[0].connection_id;
  // The seat's lease is held by a living process, so the disconnect stays unfinished.
  writeFileSync(`${files(path.join(root, 'seats')).find(file => file.endsWith(`${idOf(disconnecting)}.json`))}.lease`, JSON.stringify({ pid: process.ppid, nonce: 'x' }), { mode: 0o600 });
  changeRecord(root, lost, idOf(lost), { rotation_pending: true });
  room.revoke(lost);
  room.onMove = () => new Promise(() => {});
  const gone = { status: 'closed', archivedAt: new Date().toISOString() };
  const { paseo } = await next(t, root, room, { agents: people({ [archived]: gone, [moving]: {}, [disconnecting]: {}, [left]: {}, [ended]: {}, [lost]: {} }) });
  await allPoll(room, [from, left, ended]);
  await paseo.open(left);
  await (await openShim(t, paseo, left)).call('disconnect_from_room');
  room.revoke(ended);
  const wanted = { [from]: 'running', [archived]: 'agent_archived', [deleted]: 'agent_deleted', [moving]: 'moving', [disconnecting]: 'disconnecting', [left]: 'left_by_agent', [ended]: 'stopped', [lost]: 'stopped' };
  const now = async () => Object.fromEntries((await look(root)).map(item => [item.agent, item]));
  const seen = await until(async () => { const items = await now(); return Object.entries(wanted).every(([name, state]) => items[name]?.state === state) && items[ended].faults.length > 0 && items; }, 'all states');
  assert.deepEqual(Object.keys(seen).sort(), Object.keys(wanted).sort());
  for (const name of [archived, deleted, moving, disconnecting]) assert.deepEqual([seen[name].position, seen[name].last_successful_poll], [{ after: null, held: null, unknown: 'not_open' }, null]);
  assert.deepEqual(seen[lost].renewal, { state: 'failed', expires_at: null });
  assert.deepEqual(seen[archived].renewal, { state: null, expires_at: null });
  assert.deepEqual(seen[ended].faults, ['local.seat_stopped']);
});

test('a connection that cannot open is not_open while the plugin keeps trying', async t => {
  const { root, room, plugin } = await connected(t);
  await plugin.cleanup();
  const record = files(path.join(root, 'seats')).find(file => file.endsWith('.json'));
  writeFileSync(`${record}.lease`, JSON.stringify({ pid: process.ppid, nonce: 'x' }), { mode: 0o600 });
  await next(t, root, room, { hook: false });
  await until(async () => (await one(root)).state === 'not_open', 'the failed opening');
});

test('a connection is opening until the first poll of this opening has succeeded', async t => {
  const { root, room, connection, plugin } = await connected(t);
  await until(async () => (await one(root)).state === 'running', 'the first opening');
  await plugin.cleanup();
  // As in a quiet room, where the answer to a poll comes late.
  const asked = Promise.withResolvers(), answer = Promise.withResolvers();
  t.after(() => answer.resolve());
  const fetchFn = async (url, init) => {
    if (new URL(url).pathname.endsWith('/events')) {
      asked.resolve();
      const { signal } = init, stopped = new Promise((_resolve, reject) => { signal?.addEventListener('abort', () => reject(signal.reason), { once: true }); });
      await Promise.race([answer.promise, stopped]);
    }
    return room.fetchFn(url, init);
  };
  await next(t, root, room, { hook: false, fetchFn });
  await asked.promise;
  const { state, last_successful_poll, position, renewal } = await one(root);
  assert.deepEqual([state, last_successful_poll], ['opening', null]);
  // The rest is known already.
  assert.deepEqual([position, renewal], [{ after: 0, held: 0, unknown: null }, { state: 'not_due', expires_at: readRecord(root, from, connection).expires_at }]);
  answer.resolve();
  const polled = await until(async () => { const item = await one(root); return item.state === 'running' && item; }, 'the first answer');
  assert.match(polled.last_successful_poll, time);
});

for (const [name, state, pause] of [
  ['disconnected', 'disconnecting', async ({ root }) => { assert.match((await runRooms(root, ['disconnect', from])).stderr, /^disconnect_in_progress: /); }],
  ['archived', 'agent_archived', async ({ paseo }) => { await paseo.archive(from); }],
]) test(`a connection that is ${name} during a room call is not open any more, although its seat is still closing`, async t => {
  const context = await connected(t, { disconnectMs: 100 }), { root, room, paseo, connection } = context, shim = await openShimOf(t, paseo);
  const posting = Promise.withResolvers(), release = Promise.withResolvers();
  t.after(() => release.resolve());
  room.onMessage = async post => { posting.resolve(); await release.promise; return post(); };
  let hasEnded = false;
  const call = shim.call('ac_message', { text: 'The tulips are here' }).catch(() => {}).finally(() => { hasEnded = true; });
  await posting.promise;
  await pause(context);
  const seen = await until(async () => { const item = await one(root); return item.state === state && item; }, 'the pause');
  assert.deepEqual([hasEnded, existsSync(`${recordFile(root, from, connection)}.lease`)], [false, true], 'the seat is still closing');
  assert.deepEqual(seen, { agent: from, client_id: null, server_id: null, state, position: { after: null, held: null, unknown: 'not_open' }, wake_delay_s: 0, last_successful_poll: null, renewal: { state: null, expires_at: null }, faults: [] });
  release.resolve();
  await call;
});

test('a connection with a full inbox is in backpressure', async t => {
  const { root, room, connection, plugin } = await connected(t);
  await plugin.cleanup();
  const staged = Array.from({ length: 5000 }, (_, index) => ({ seq: index + 1, event_id: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`, kind: 'postMessage', resource: { kind: 'message', id: `m${index}` }, at: new Date().toISOString() }));
  changeRecord(root, from, connection, { staged, cursor: 5000 });
  await next(t, root, room, { hook: false });
  const { position } = await until(async () => { const item = await one(root); return item.state === 'backpressure' && item; }, 'the full inbox');
  assert.deepEqual(position, { after: 0, held: 5000, unknown: null });
});

test('the reason is there when the place of an agent is not known', async t => {
  const { root, room, connection, paseo } = await connected(t), shim = await openShimOf(t, paseo), list = path.join(root, 'handover', `${connection}.json`);
  const position = async () => (await one(root)).position, unknown = reason => ({ after: null, held: null, unknown: reason });
  room.post('postMessage', 'The tulips are here');
  await until(async () => (await position()).held === 1, 'the message');
  await paseo.startTurn(from);
  assert.equal((await shim.call('ac_messages')).messages.length, 1);
  await paseo.endTurn(from);
  await until(() => readRecord(root, from, connection).staged.length === 0, 'an empty inbox');
  assert.deepEqual(await position(), { after: 0, held: 1, unknown: null });
  const given = readFileSync(list, 'utf8');
  writeFileSync(list, JSON.stringify(JSON.parse(given, (key, value) => (key === 'seq' ? undefined : value))));
  assert.deepEqual(await position(), unknown('place_unknown'));
  writeFileSync(list, given);
  // Root reads every file.
  if (process.getuid() !== 0) {
    chmodSync(list, 0);
    assert.deepEqual(await position(), unknown('list_unsaved'));
    chmodSync(list, 0o600);
  }
  assert.deepEqual(await position(), { after: 0, held: 1, unknown: null });
  writeFileSync(list, given.slice(0, -3));
  assert.deepEqual(await position(), unknown('list_damaged'));
});

test('what fails for one connection is not known there, and hides neither it nor the others', async t => {
  const root = scratch(t), room = new FakeRoom(), { look: given } = Handover.prototype, { failed } = Wakes.prototype;
  for (const name of [from, target, other]) await saveSeat({ root, room, agentId: name });
  await next(t, root, room, { hook: false });
  const healthy = await until(async () => { const items = await look(root); return items.every(item => item.state === 'running') && items; }, 'three open connections');
  // These two fail for one connection each. The other checks of this file run in the same process.
  const idOf = name => saved(root).agents[name].connections[0].connection_id, broken = { position: idOf(from), faults: idOf(target) };
  t.mock.method(Handover.prototype, 'look', function (agentId, connectionId) { if (connectionId === broken.position) throw new Error('broken'); return given.call(this, agentId, connectionId); });
  t.mock.method(Wakes.prototype, 'failed', function (agentId, connection, ...rest) { if (connection.connection_id === broken.faults) throw new Error('broken'); return failed.call(this, agentId, connection, ...rest); });
  const steady = items => Object.fromEntries(items.map(({ last_successful_poll, ...item }) => [item.agent, item])), before = steady(healthy);
  assert.deepEqual(steady(await look(root)), {
    [from]: { ...before[from], position: { after: null, held: null, unknown: 'list_unsaved' } }, [target]: { ...before[target], faults: null }, [other]: before[other],
  });
});

test('the renewal goes from not due to due, and past its end', async t => {
  const { root, room, connection, plugin } = await connected(t);
  assert.equal((await one(root)).renewal.state, 'not_due');
  await plugin.cleanup();
  room.onRenewal = () => { throw new TypeError('fetch failed'); };
  const soon = new Date(Date.now() + 36e5).toISOString();
  changeRecord(root, from, connection, { expires_at: soon });
  const { plugin: second } = await next(t, root, room);
  await until(async () => (await one(root)).renewal.expires_at === soon, 'the open seat');
  assert.deepEqual((await one(root)).renewal, { state: 'due', expires_at: soon });
  await second.cleanup();
  const end = new Date(Date.now() + 2500).toISOString();
  changeRecord(root, from, connection, { expires_at: end, rotation_pending: false });
  await next(t, root, room);
  await until(async () => (await one(root)).renewal.state === 'due', 'the open seat before the end');
  await until(async () => (await one(root)).renewal.state === 'ended', 'the end');
  room.revoke(from);
  await until(async () => (await one(root)).state === 'stopped', 'the answer of the room');
  assert.deepEqual((await one(root)).renewal, { state: 'ended', expires_at: end });
});

test('without the incident files the faults are not known', async t => {
  const { root } = await connected(t, { env: { PASEO_HOME: '/nonexistent/paseo' } });
  assert.equal((await one(root)).faults, null);
});

test('an error gives exit code 1 and nothing on standard output', async t => {
  const { root, plugin } = await connected(t);
  const refused = async (args, message) => { const { code, stdout, stderr } = await runRooms(root, args); assert.deepEqual([code, stdout], [1, '']); assert.match(stderr, message); };
  await refused(['status', target, '--json'], /^not_connected: /);
  await refused(['status', 'no/id', '--json'], /^invalid_agent_id: /);
  await refused(['status', from, other, '--json'], /^Usage:/);
  await refused(['requests', from, '--json'], /^Usage:/);
  await refused(['connect-many', '--json'], /^Usage:/);
  await plugin.cleanup();
  await refused(['status', '--json'], /plugin is not running/);
});

test('a hundred connections with waiting messages: the room is not asked, and the answer is quick', async t => {
  const root = scratch(t), room = new FakeRoom({ pollMs: 500 }), names = Array.from({ length: 100 }, (_, index) => agentOf(index + 1));
  for (const name of names) await saveSeat({ root, room, agentId: name });
  let isCut = false, asked = 0;
  start(t, root, room, { fetchFn: (...args) => { if (!isCut) return room.fetchFn(...args); asked++; return new Promise(() => {}); } });
  await until(async () => { const { stdout } = await runRooms(root, ['status', '--json']); return stdout && JSON.parse(stdout).connections.every(item => item.state === 'running'); }, 'the start', 20000);
  for (let index = 0; index < 5; index++) room.post('postMessage', 'The tulips are here');
  await until(async () => (await look(root)).every(item => item.position.held === 5), 'the messages', 20000);
  // From here no answer comes from the room. A look that asked it would wait for good.
  isCut = true;
  const before = performance.now(), items = await look(root), ms = Math.round(performance.now() - before);
  t.diagnostic(`100 connections in ${ms} ms, with the start of the command; ${asked} polls waited meanwhile`);
  assert.equal(items.length, 100);
  assert.ok(items.every(item => item.position.after === 0 && item.position.held === 5));
  assert.ok(ms < 2000, `${ms} ms`);
});
});

// It shortens a limit for the whole process, so it runs after the others.
test('a renewal that has not succeeded for two hours is overdue, and the fault says so', async t => {
  const { noPoll } = LIMITS;
  LIMITS.noPoll = 1500;
  t.after(() => { LIMITS.noPoll = noPoll; });
  const { root, room, connection, plugin } = await connected(t);
  await plugin.cleanup();
  room.onRenewal = () => { throw new TypeError('fetch failed'); };
  const at = new Date(Date.now() + 10 * 36e5).toISOString();
  changeRecord(root, from, connection, { expires_at: at });
  const { paseo } = await next(t, root, room, { disconnectMs: 100 });
  const { faults, renewal } = await until(async () => { const item = await one(root); return item.renewal.state === 'overdue' && item; }, 'the fault', 15000);
  assert.deepEqual([faults, renewal], [['local.renewal_overdue'], { state: 'overdue', expires_at: at }]);
  // A disconnect that waits for a room call: the fault is over with the next look at the seats, also while the seat still closes.
  const shim = await openShimOf(t, paseo), posting = Promise.withResolvers(), release = Promise.withResolvers();
  t.after(() => release.resolve());
  room.onMessage = async post => { posting.resolve(); await release.promise; return post(); };
  let hasEnded = false;
  const call = shim.call('ac_message', { text: 'The tulips are here' }).catch(() => {}).finally(() => { hasEnded = true; });
  await posting.promise;
  assert.match((await runRooms(root, ['disconnect', from])).stderr, /^disconnect_in_progress: /);
  const closing = await until(async () => { const item = await one(root); return item.faults.length === 0 && item; }, 'the end of the fault');
  assert.deepEqual([hasEnded, closing.state, closing.renewal], [false, 'disconnecting', { state: null, expires_at: null }]);
  release.resolve();
  await call;
});

test('without the incident files a renewal that does not succeed stays due', async t => {
  const { noPoll } = LIMITS;
  LIMITS.noPoll = 1500;
  t.after(() => { LIMITS.noPoll = noPoll; });
  const { root, room, connection, plugin } = await connected(t);
  await plugin.cleanup();
  let tried = 0;
  room.onRenewal = () => { tried++; throw new TypeError('fetch failed'); };
  const at = new Date(Date.now() + 10 * 36e5).toISOString();
  changeRecord(root, from, connection, { expires_at: at });
  await next(t, root, room, { env: { PASEO_HOME: '/nonexistent/paseo' } });
  await until(() => tried > 0, 'a renewal');
  // Twice the time after which the check above sees the fault.
  await delay(LIMITS.noPoll * 2 + Health.tickSeconds * 2000);
  const { state, renewal, faults } = await one(root);
  assert.deepEqual([state, renewal, faults], ['running', { state: 'due', expires_at: at }, null]);
});
