import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { FakeRoom } from '../test-support/fake-room.mjs';
import { FakePaseo, openRequest, start } from '../test-support/plugin.mjs';
import { ShimClient } from '../test-support/shim.mjs';
import { changeRecord, readRecord, saveSeat, scratch, stopBeforeRemoval, until } from '../test-support/storage.mjs';

const a = 'agent-a', minute = index => new Date(Date.UTC(2026, 0, 1) + index * 60000).toISOString();
const seen = answer => answer.messages.map(message => `${message.repeat ? 'repeat: ' : ''}${message.text ?? message.body}`);
const refused = async (call, code) => { const answer = await call(); assert.equal(answer.isError, true); assert.match(JSON.stringify(answer), new RegExp(code)); };

/**
 * An agent with `unread` messages, one for each minute, of which it read the first `read`. `given` of these no turn
 * proved. Its record is from an earlier version, and the room has no join, so nothing is dropped.
 */
async function open(t, { unread = 10, read = 0, given = 0 } = {}) {
  const root = scratch(t), room = new FakeRoom(), id = await saveSeat({ root, room, agentId: a });
  const ids = Array.from({ length: unread }, (_item, index) => room.post('postMessage', `message ${index + 1}`));
  room.events.forEach((event, index) => { event.at = minute(index + 1); });
  changeRecord(root, a, id, { history_end: 0, cursor: unread, staged: room.events.slice(read).map(event => ({ ...event })) });
  mkdirSync(`${root}/handover`, { recursive: true, mode: 0o700 });
  writeFileSync(`${root}/handover/${id}.json`, JSON.stringify({ version: 1, messages: room.events.slice(read - given, read).map(event => ({ id: event.resource.id, sha256: 'x', unproven: 0, since: new Date().toISOString(), seq: event.seq })) }), { mode: 0o600 });
  const plugin = start(t, root, room), paseo = new FakePaseo(plugin, { [a]: {}, other: {} });
  await until(() => plugin.lines.some(line => line.startsWith('started')), 'the start');
  await until(() => room.requests.some(request => request.route === '/events' && request.after === unread), 'the first poll');
  await paseo.endTurn('other');
  const { mcpServers } = await plugin.hooks['agent.open.before']({ request: openRequest(a) }, { paseo: paseo.api });
  const shim = new ShimClient(mcpServers['paseo-rooms']);
  stopBeforeRemoval(t, () => shim.close());
  await shim.open();
  await paseo.startTurn(a);
  return { root, room, id, ids, shim, paseo, staged: () => readRecord(root, a, id).staged };
}

for (const [what, startAt] of [['since', () => ({ since: minute(1598) })], ['after_wire_id', ({ ids }) => ({ after_wire_id: ids[1596] })]]) {
  test(`${what} gives the newest of 1600 unread messages and leaves the others unread`, async t => {
    const context = await open(t, { unread: 1600 }), { room, ids, shim, staged } = context;
    const answer = await shim.call('ac_messages', startAt(context));
    assert.deepEqual([seen(answer), answer.remaining, answer.skipped], [['message 1598', 'message 1599', 'message 1600'], 0, 1597]);
    await until(() => staged().length === 1597, 'the confirmation');
    assert.deepEqual(room.acknowledged.map(item => item.message), ids.slice(-3));
    // Without a starting point the skipped ones come as before.
    const next = await shim.call('ac_messages', { limit: 2 });
    assert.deepEqual([seen(next), next.remaining, next.skipped], [['message 1', 'message 2'], 1595, undefined]);
  });
}

test('the messages after the starting point come in parts, the oldest first', async t => {
  const { ids, shim } = await open(t, { unread: 300 });
  const first = await shim.call('ac_messages', { after_wire_id: ids[149], limit: 75 });
  assert.deepEqual([seen(first)[0], seen(first).length, first.remaining, first.skipped], ['message 151', 75, 75, 150]);
  // The last message of an answer is the next starting point.
  const second = await shim.call('ac_messages', { after_wire_id: first.messages.at(-1).wire_id, limit: 75 });
  assert.deepEqual([seen(second)[0], seen(second).at(-1), second.remaining, second.skipped], ['message 226', 'message 300', 0, 150]);
  const third = await shim.call('ac_messages', { after_wire_id: second.messages.at(-1).wire_id });
  assert.deepEqual([seen(third), third.remaining, third.skipped], [[], 0, 150]);
});

test('when limit: 100 does not fit in one answer, continuing from the last message gives every message once in order', async t => {
  const { ids, shim } = await open(t, { unread: 300 });
  const got = [];
  let cursor = ids[99], left = 200;
  for (let call = 0; left > 0; call++) {
    assert.ok(call < 20, 'too many calls to drain 200 messages');
    const answer = await shim.call('ac_messages', { after_wire_id: cursor, limit: 100 });
    assert.ok(answer.messages.length >= 1, 'at least one message fits');
    if (call === 0) assert.ok(answer.messages.length < 100, `expected fewer than 100 messages to fit, got ${answer.messages.length}`);
    assert.equal(answer.remaining, left - answer.messages.length);
    assert.equal(answer.skipped, 100);
    got.push(...seen(answer));
    cursor = answer.messages.at(-1).wire_id;
    left = answer.remaining;
  }
  assert.deepEqual(got, Array.from({ length: 200 }, (_item, index) => `message ${index + 101}`));
  const done = await shim.call('ac_messages', { after_wire_id: cursor });
  assert.deepEqual([seen(done), done.remaining, done.skipped], [[], 0, 100]);
});

test('a message that the agent has for good is a starting point too', async t => {
  // Neither unread nor listed as given: only the room still knows it.
  const { room, ids, shim } = await open(t, { unread: 10, read: 6 });
  // Two events of one moment: the one after it must not be missed.
  room.events[5].at = minute(7);
  assert.deepEqual(seen(await shim.call('ac_messages', { after_wire_id: ids[5], limit: 2 })), ['message 7', 'message 8']);
});

test('messages that no turn proved are repeated only after the starting point', async t => {
  const { ids, shim } = await open(t, { unread: 10, read: 8, given: 6 });
  // Message 3 to 8 were given. The list of the earlier version has no times.
  const answer = await shim.call('ac_messages', { since: minute(7) });
  assert.deepEqual([seen(answer), answer.remaining, answer.skipped], [['message 9', 'message 10', 'repeat: message 7', 'repeat: message 8'], 0, 4]);
  const byId = await shim.call('ac_messages', { after_wire_id: ids[4] });
  assert.deepEqual([seen(byId), byId.remaining, byId.skipped], [['repeat: message 6'], 0, 3]);
  assert.deepEqual(seen(await shim.call('ac_messages')), ['repeat: message 3', 'repeat: message 4', 'repeat: message 5']);
});

test('an old notice that the connector drops meanwhile is not counted twice', async t => {
  const { room, shim, staged } = await open(t, { unread: 5 });
  for (const kind of ['roomHeartbeatNotice', 'postMessage', 'postMessage']) room.post(kind, `new ${room.lastSeq}`);
  room.events.slice(-3).forEach((event, index) => { event.at = minute(6 + index); });
  // The next poll shows that the connector can hand them out. It saves them a moment before that.
  await until(() => room.requests.some(request => request.route === '/events' && request.after === 8), 'the new events');
  assert.equal(staged().length, 8);
  // The room has no current notice any more, so the connector drops the saved one during the next call.
  room.events[5].kind = 'ended';
  const answer = await shim.call('ac_messages', { since: minute(7), limit: 1 });
  assert.deepEqual([seen(answer), answer.remaining, answer.skipped], [['new 6'], 1, 5]);
});

test('an unknown id and a wrong starting point are errors and change nothing', async t => {
  const { ids, shim, staged } = await open(t);
  await refused(() => shim.call('ac_messages', { after_wire_id: 'no-such-message' }), 'unknown_message');
  for (const args of [{ since: 'yesterday' }, { since: '2026-01-01T00:00:00' }, { since: 5 }, { after_wire_id: '' }, { after_wire_id: ids[0], since: minute(1) }, { wire_ids: [ids[0]], since: minute(1) }]) {
    await refused(() => shim.call('ac_messages', args), 'invalid_request');
  }
  assert.equal(staged().length, 10);
  const future = await shim.call('ac_messages', { since: '2099-01-01' });
  assert.deepEqual([seen(future), future.remaining, future.skipped], [[], 0, 10]);
});

test('agents see both arguments in the list of tools', async t => {
  const { shim } = await open(t);
  const { inputSchema } = (await shim.tools()).find(tool => tool.name === 'ac_messages');
  assert.deepEqual(Object.keys(inputSchema.properties), ['wire_ids', 'limit', 'after_wire_id', 'since']);
});
