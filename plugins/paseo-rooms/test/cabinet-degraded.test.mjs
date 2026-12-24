import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { FakeRoom } from '../test-support/fake-room.mjs';
import { allPoll, FakePaseo, runRooms, setup, start } from '../test-support/plugin.mjs';
import { loseAnswer } from '../test-support/shim.mjs';
import { readRecord, scratch, until } from '../test-support/storage.mjs';

const origin = 'https://app.agentscoworking.com';

function hideNode(t) {
  const original = fs.lstatSync;
  const paths = new Set([process.execPath, '/usr/bin/node', '/usr/local/bin/node']);
  const stat = t.mock.method(fs, 'lstatSync', (file, options) => paths.has(file) ? undefined : original(file, options));
  return () => stat.mock.restore();
}

test('without an interpreter a saved message waits for tools, then wakes closed and idle agents after repair', async t => {
  const { root, room, ids } = await setup(t, { origin, cabinetStorage: true });
  const repair = hideNode(t);
  const first = start(t, root, room, { cabinet: true });
  const paseo = new FakePaseo(first, { 'agent-a': { status: 'closed' }, 'agent-b': {}, 'agent-c': {}, other: {} });
  await allPoll(room, ['agent-a', 'agent-b']);
  await paseo.endTurn('other');
  const message = room.post('postMessage', 'waiting for tools');
  const agents = ['agent-a', 'agent-b'];
  await until(() => agents.every(id => readRecord(root, id, ids[id]).staged.some(event => event.resource.id === message)), 'saved message');
  await delay(200);
  assert.deepEqual(paseo.sends, []);
  const bindings = JSON.parse(fs.readFileSync(root + '/bindings.json', 'utf8'));
  for (const id of agents) assert.equal(bindings.agents[id].connections[0].announced_seq, 0);
  await first.cleanup();
  repair();
  paseo.plugin = start(t, root, room, { cabinet: true });
  await allPoll(room, agents);
  await paseo.endTurn('other');
  await until(() => agents.every(id => paseo.accepted.some(item => item.agent === id)), 'wake after repair');
  for (const id of agents) assert.equal(paseo.accepted.filter(item => item.agent === id).length, 1);
});

test('an interpreter that becomes unsafe while the plugin runs is reported once, in the log and in status, until it is repaired', async t => {
  const { root, room } = await setup(t, { origin, cabinetStorage: true }), agents = ['agent-a', 'agent-b'];
  const plugin = start(t, root, room, { cabinet: true });
  const paseo = new FakePaseo(plugin, { 'agent-a': { status: 'closed' }, 'agent-b': {}, 'agent-c': {}, other: {} });
  const owner = { args: [root + '/runtime/owner.json'] };
  const reason = async () => (await loseAnswer(owner, { op: 'rooms', command: 'status' })).result.launcher_error;
  const reports = () => plugin.lines.filter(line => line.startsWith('wakes wait'));
  await allPoll(room, agents);
  await paseo.endTurn('other');
  // In this test the CLI cannot be identified, which status says from the start.
  const before = await reason();
  const repair = hideNode(t);
  room.post('postMessage', 'while the interpreter is unsafe');
  await until(() => reports().length > 0, 'a line in the log');
  room.post('postMessage', 'another one');
  await delay(200);
  assert.equal(reports().length, 1, 'one line for all agents and messages');
  assert.ok(reports()[0].includes(process.execPath), 'the line names the program');
  assert.match(await reason(), /^unsafe_runtime/);
  assert.ok((await reason()).includes(process.execPath), 'status names the program');
  assert.deepEqual(paseo.sends, []);
  repair();
  assert.equal(await reason(), before);
  assert.equal(plugin.lines.filter(line => line.startsWith('wakes go on')).length, 1);
  await until(() => agents.every(id => paseo.accepted.some(item => item.agent === id)), 'wakes after the repair, without a restart or a new message');
});

test('connect refuses before exchanging a one-use invitation until the launcher is repaired', async t => {
  const root = scratch(t, true), room = new FakeRoom({ origin }), invite = room.invite();
  const repair = hideNode(t);
  const first = start(t, root, room, { cabinet: true });
  const paseo = new FakePaseo(first, { agent: {}, other: {} });
  const ready = async () => {
    await until(() => paseo.plugin.lines.some(line => line.startsWith('started')), 'plugin start');
    await paseo.endTurn('other');
  };
  const connect = () => runRooms(root, ['connect', 'agent'], invite + '\n');
  await ready();
  const refusal = await connect();
  assert.equal(refusal.code, 1);
  assert.match(refusal.stderr, /node_not_found/);
  assert.match(refusal.stderr, /not used/i);
  assert.equal(room.requests.length, 0);
  assert.deepEqual(paseo.reloaded, []);
  await first.cleanup();
  repair();
  paseo.plugin = start(t, root, room, { cabinet: true });
  await ready();
  assert.equal((await connect()).code, 0);
  assert.ok(paseo.agent('agent').mcpServers['paseo-rooms']);
});
