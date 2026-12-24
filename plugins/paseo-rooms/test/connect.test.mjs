import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { createConnect } from '../server/connect.mjs';
import { importConnector, installConnector } from '../server/connector.mjs';
import { Bindings, prepareStorage, seatDirectory } from '../server/storage.mjs';
import { FakeRoom } from '../test-support/fake-room.mjs';
import { connectorSource, saveSeat, scratch } from '../test-support/storage.mjs';

async function exchange(root, room, agentId, invite) {
  const { CentralClient, ConnectionStore } = await importConnector(installConnector(root, connectorSource));
  const client = new CentralClient({ store: new ConnectionStore(seatDirectory(root, agentId)), origin: room.origin, fetchFn: room.fetchFn });
  try {
    return await client.connect({ invite, as_agent: agentId });
  } finally {
    await client.disconnect({ preserveWatch: true });
  }
}

for (const state of ['active', 'paused']) {
  test(`a second connect returns the saved room name for a binding in the ${state} state`, async t => {
    const root = scratch(t), room = new FakeRoom();
    await saveSeat({ root, room, agentId: 'agent-a' });
    const file = path.join(root, 'bindings.json');
    const saved = JSON.parse(readFileSync(file, 'utf8'));
    saved.agents['agent-a'].connections[0].state = state;
    saved.agents['agent-a'].connections[0].room_name = 'Release 12';
    const before = JSON.stringify(saved);
    writeFileSync(file, before);
    const connect = createConnect(new Bindings(root));

    await assert.rejects(connect('agent-a', () => exchange(root, room, 'agent-a', room.invite())), {
      code: 'connection_limit_reached',
      room_name: 'Release 12',
      message: 'connection_limit_reached: This agent is already connected to the room "Release 12". In this version an agent can be in one room at a time. Your invitation link was not used. To switch, run rooms disconnect agent-a and connect again.',
    });
    assert.equal(readFileSync(file, 'utf8'), before);
  });
}

test('the fake room records no exchange for the rejected invitation', async t => {
  const root = scratch(t), room = new FakeRoom();
  await saveSeat({ root, room, agentId: 'agent-a' });
  const connect = createConnect(new Bindings(root));
  const invite = room.invite();
  const before = room.requests.slice();

  await assert.rejects(connect('agent-a', () => exchange(root, room, 'agent-a', invite)), { code: 'connection_limit_reached' });
  assert.deepEqual(room.requests, before);

  const joined = await connect('agent-b', () => exchange(root, room, 'agent-b', invite));
  assert.deepEqual(room.requests.filter(request => request.route === '/exchange').map(request => request.agent), ['agent-a', 'agent-b']);
  assert.equal(new Bindings(root).connections('agent-b')[0].connection_id, joined.connection_id);
});

test('overlapping connects for one agent exchange only the first invitation', async t => {
  const root = scratch(t), room = new FakeRoom();
  prepareStorage(root);
  const connect = createConnect(new Bindings(root));
  const held = Promise.withResolvers();
  const firstInvite = room.invite(), secondInvite = room.invite();
  const first = connect('agent-a', async () => {
    await held.promise;
    return exchange(root, room, 'agent-a', firstInvite);
  });
  const rejected = assert.rejects(connect('agent-a', () => exchange(root, room, 'agent-a', secondInvite)), {
    code: 'connection_limit_reached', room_name: 'Fake room',
  });
  held.resolve();
  await Promise.all([first, rejected]);

  assert.deepEqual(room.requests.filter(request => request.route === '/exchange').map(request => request.agent), ['agent-a']);
});

test('an unsuccessful exchange does not block the next connect attempt', async t => {
  const root = scratch(t), room = new FakeRoom();
  prepareStorage(root);
  const connect = createConnect(new Bindings(root));
  const validInvite = room.invite();
  const invalidInvite = validInvite.replace(/[^/]+$/, 'a'.repeat(43));
  const failed = assert.rejects(connect('agent-a', () => exchange(root, room, 'agent-a', invalidInvite)), { code: 'invalid_invitation' });
  const joined = await connect('agent-a', () => exchange(root, room, 'agent-a', validInvite));
  await failed;
  assert.equal(new Bindings(root).connections('agent-a')[0].connection_id, joined.connection_id);
});

test('an id that could not be saved is refused before the link is used', async t => {
  const root = scratch(t), room = new FakeRoom();
  prepareStorage(root);
  const bindings = new Bindings(root), connect = createConnect(bindings);
  const invite = room.invite();
  for (const agentId of ['Room Helper', '', '-x', undefined, ['agent-a'], '../agent-a']) {
    await assert.rejects(connect(agentId, () => exchange(root, room, 'agent-a', invite)), { code: 'invalid_agent_id' });
  }
  assert.deepEqual([room.requests, bindings.list(), room.unused(invite)], [[], [], true]);
  await connect('agent-a', () => exchange(root, room, 'agent-a', invite));
});
