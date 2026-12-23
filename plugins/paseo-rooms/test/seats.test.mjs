import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { importConnector, installConnector } from '../server/connector.mjs';
import { CONNECTOR } from '../server/connector/pin.mjs';
import { Rooms } from '../server/rooms.mjs';
import { Seats } from '../server/seats.mjs';
import { Bindings, seatDirectory } from '../server/storage.mjs';
import { FakeRoom } from '../test-support/fake-room.mjs';
import { agents, allPoll, setup, start } from '../test-support/plugin.mjs';
import { connectorSource, leases, recordFile, scratch, until } from '../test-support/storage.mjs';

test('every saved seat polls after each start, and stopping releases every lease', async t => {
  const { root, room } = await setup(t);
  assert.deepEqual(leases(root, agents), {});
  for (let run = 0; run < 3; run++) {
    const from = room.requests.length, { cleanup, exits } = start(t, root, room);
    await allPoll(room, agents);
    assert.deepEqual(leases(root, agents), Object.fromEntries(agents.map(agent => [agent, process.pid])));
    await cleanup();
    assert.deepEqual(leases(root, agents), {});
    const stopped = room.requests.length;
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(room.requests.length, stopped, 'no request after stop');
    // Opening and polling are the only traffic: nothing was read, confirmed or exchanged again.
    assert.deepEqual([...new Set(room.requests.slice(from).map(request => request.route))], ['/events']);
    assert.deepEqual(exits, []);
  }
});

test('an unread event is saved once, hinted after each start, and never confirmed', async t => {
  const { root, room } = await setup(t);
  const first = start(t, root, room);
  await allPoll(room, agents);
  room.post();
  await until(() => first.events.length === 3, 'one hint for each seat');
  assert.deepEqual(first.events.map(({ agentId, event }) => [agentId, event.status, event.event.seq]).sort(), agents.map(agent => [agent, 'event', 1]));
  await first.cleanup();
  const since = Date.now(), second = start(t, root, room);
  await allPoll(room, agents, since);
  assert.equal(second.events.length, 3);
  assert.ok(room.requests.filter(request => request.at >= since).every(request => request.after === 1), 'polling resumes at the saved position');
  assert.ok(!room.requests.some(request => request.route === '/ack'));
});

test('one broken seat does not stop the others and opens once it is repaired', async t => {
  const { root, room, ids } = await setup(t);
  const file = path.join(seatDirectory(root, 'agent-b'), `${ids['agent-b']}.json`), good = readFileSync(file);
  writeFileSync(file, '{');
  // Saving a seat polls briefly too, so count only what follows.
  room.requests.length = 0;
  const { lines } = start(t, root, room);
  await allPoll(room, ['agent-a', 'agent-c']);
  assert.equal(room.polls()['agent-b'], undefined);
  assert.equal(lines.filter(line => line.includes('agent-b')).length, 1, 'the same reason is logged once');
  writeFileSync(file, good);
  await allPoll(room, ['agent-b']);
});

test('a seat whose lease is still held opens when the holder lets go', async t => {
  const { root, room } = await setup(t);
  const old = start(t, root, room);
  await allPoll(room, agents);
  const next = start(t, root, room);
  await until(() => next.lines.filter(line => line.includes('code=connection_in_use')).length === 3, 'three refusals');
  await old.cleanup();
  await until(() => next.lines.filter(line => line.endsWith('is polling')).length === 3, 'three open seats');
  await allPoll(room, agents);
});

test('a lease left by a dead process is recovered', async t => {
  const { root, room, ids } = await setup(t);
  // Above the largest process id Linux can assign.
  writeFileSync(path.join(seatDirectory(root, 'agent-a'), `${ids['agent-a']}.json.lease`), JSON.stringify({ pid: 2 ** 22 + 1, nonce: 'x' }));
  start(t, root, room);
  await allPoll(room, agents);
  assert.equal(leases(root, agents)['agent-a'], process.pid);
});

test('a malformed lease is refused and kept, also when its process is gone', async t => {
  const { root, room, ids } = await setup(t), gone = 2 ** 22 + 1;
  const file = path.join(seatDirectory(root, 'agent-a'), `${ids['agent-a']}.json.lease`);
  for (const content of [`{"pid":${gone}}`, `{"pid":${gone},"nonce":""}`, `{"pid":${gone},"nonce":7}`, '{"nonce":"x"}', 'null', '{']) {
    writeFileSync(file, content);
    room.requests.length = 0;
    const { lines, cleanup } = start(t, root, room);
    await allPoll(room, ['agent-b', 'agent-c']);
    await until(() => lines.some(line => line.includes('agent-a') && line.includes('code=malformed_lease')), `a refusal of ${content}`);
    assert.equal(room.polls()['agent-a'], undefined);
    await cleanup();
    assert.equal(readFileSync(file, 'utf8'), content);
  }
  const { lines } = start(t, root, room);
  await until(() => lines.some(line => line.includes('code=malformed_lease')), 'a refusal');
  rmSync(file);
  await allPoll(room, agents);
});

test('a wake callback that fails later stops neither the plugin nor polling', async t => {
  const { root, room } = await setup(t);
  const { lines } = start(t, root, room, { onEvent: async () => { await null; throw Object.assign(new Error('no agent'), { code: 'wake_failed' }); } });
  await allPoll(room, agents);
  room.post();
  await until(() => lines.filter(line => line.includes('code=wake_failed')).length === 3, 'three reports');
  await allPoll(room, agents);
});

test('the daemon environment cannot redirect or select a seat', async t => {
  const { root, room } = await setup(t);
  Object.assign(process.env, { AC_COWORK_URL: 'https://elsewhere.invalid', AC_COWORK_CONNECTION_ID: '00000000-0000-4000-8000-000000000009' });
  t.after(() => { delete process.env.AC_COWORK_URL; delete process.env.AC_COWORK_CONNECTION_ID; });
  start(t, root, room);
  await allPoll(room, agents);
});

test('stopping does not wait for a server that hangs', async t => {
  const { root, room } = await setup(t);
  room.post('roomHeartbeatNotice');
  const first = start(t, root, room);
  await allPoll(room, agents);
  await first.cleanup();
  // With a saved heartbeat notice the connector asks for the session while it opens.
  room.heartbeatSessionHangs = true;
  const since = Date.now(), second = start(t, root, room);
  await until(() => room.requests.filter(request => request.at >= since && request.route === '/session').length >= 3, 'hanging reads');
  const stopping = Date.now();
  await second.cleanup();
  assert.ok(Date.now() - stopping < 1500, 'within the two seconds Paseo allows');
  assert.deepEqual(leases(root, agents), {});
});

test('stopping during start opens nothing', async t => {
  const { root, room } = await setup(t);
  const since = room.requests.length, { cleanup, lines } = start(t, root, room);
  await cleanup();
  assert.equal(room.requests.length, since);
  assert.deepEqual(lines, []);
  assert.deepEqual(leases(root, agents), {});
});

test('a paused seat is kept but not opened', async t => {
  const { root, room } = await setup(t);
  const file = path.join(root, 'bindings.json'), saved = JSON.parse(readFileSync(file, 'utf8'));
  saved.agents['agent-b'].connections[0].state = 'paused';
  writeFileSync(file, JSON.stringify(saved));
  room.requests.length = 0;
  start(t, root, room);
  await allPoll(room, ['agent-a', 'agent-c']);
  assert.equal(room.polls()['agent-b'], undefined);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), saved);
});

test('unusable storage fails the start, so Paseo shows the plugin as failed', t => {
  const root = scratch(t);
  mkdirSync(root, { mode: 0o700 });
  writeFileSync(path.join(root, 'bindings.json'), '{"version":9}');
  assert.throws(() => start(t, root, new FakeRoom()), { code: 'unsupported_bindings_version' });
});

test('bindings that break a rule open no seat', async t => {
  const { root, room, ids } = await setup(t);
  const file = path.join(root, 'bindings.json'), { agents: saved } = JSON.parse(readFileSync(file, 'utf8'));
  const [a] = saved['agent-a'].connections, [b] = saved['agent-b'].connections;
  for (const [agentsNow, code] of [[{ 'agent-a': { connections: [a, b] } }, 'connection_limit_reached'], [{ ...saved, 'agent-b': { connections: [a] } }, 'invalid_bindings']]) {
    const content = JSON.stringify({ version: 1, agents: agentsNow });
    writeFileSync(file, content);
    room.requests.length = 0;
    assert.throws(() => start(t, root, room), { code });
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(room.requests.length, 0);
    assert.deepEqual(leases(root, agents), {});
    assert.equal(readFileSync(file, 'utf8'), content);
  }
  assert.equal(Object.keys(ids).length, 3);
});

test('no log line contains a credential or a link', async t => {
  const { root, room, ids } = await setup(t);
  const { credential } = JSON.parse(readFileSync(path.join(seatDirectory(root, 'agent-a'), `${ids['agent-a']}.json`), 'utf8'));
  const { lines, cleanup } = start(t, root, room);
  await allPoll(room, agents);
  await cleanup();
  assert.ok(lines.length > 0);
  for (const line of lines) assert.ok(!line.includes(credential) && !line.includes('https://'));
});

// The plugin passes no path of an agent to the connector. These are for the case that one gets there: the connector
// protects the folder of its own store, and must know that the other seats lie beside it.
test('the connector gets the whole storage as a place that it sends nothing from', async t => {
  const { root, room, ids } = await setup(t), connector = await importConnector(installConnector(root, connectorSource)), given = [];
  class ConnectionStore extends connector.ConnectionStore {
    constructor(directory, options) {
      // As the connector does from version 2.3.1. Version 2.3.0 takes anything.
      const { legacyRoots, protectedRoots = [], ...unknown } = options;
      assert.deepEqual(unknown, {});
      assert.ok(Array.isArray(protectedRoots) && protectedRoots.every(folder => typeof folder === 'string' && path.isAbsolute(folder)));
      super(directory, options);
      given.push([directory, options]);
    }
  }
  const seats = new Seats({ root, connector: { ...connector, ConnectionStore }, fetchFn: room.fetchFn });
  // A seat that the connector refuses tries again without end.
  seats.open('agent-a', ids['agent-a']);
  try { await until(() => given.length > 0, 'a store that the connector accepts'); }
  finally { await seats.stop(); }
  assert.deepEqual(given, [[seatDirectory(root, 'agent-a'), { protectedRoots: [root] }]]);

  given.length = 0;
  const id = '11111111-2222-4333-8444-555555555555', rooms = new Rooms({ root, token: 'token', bindings: new Bindings(root) });
  rooms.use({ agents: { ref: () => ({ refresh: async () => ({ agent: { id } }) }) } });
  rooms.seats = { connector: { ConnectionStore, CentralClient: class { async connect() { throw new Error('no link here'); } async disconnect() {} } }, fetchFn: room.fetchFn };
  await assert.rejects(rooms.run({ token: 'token', command: 'connect', agent: id, invite: 'x' }));
  assert.deepEqual(given, [[seatDirectory(root, id), { protectedRoots: [root] }]]);
});

test('the connector itself refuses the record of another seat', { skip: CONNECTOR.version === '2.3.0' && 'needs a connector that knows protectedRoots' }, async t => {
  const { root, room, ids } = await setup(t), connector = await importConnector(installConnector(root, connectorSource));
  const seats = new Seats({ root, connector, fetchFn: room.fetchFn }), seat = seats.open('agent-a', ids['agent-a']);
  try {
    await seat.ready;
    const answer = await seat.handlers.get('ac_send_file')({ path: recordFile(root, 'agent-b', ids['agent-b']) }, {});
    assert.equal(answer.isError, true);
    assert.match(JSON.stringify(answer), /file_path_refused/);
    assert.equal(room.files.length, 0);
  } finally { await seats.stop(); }
});
