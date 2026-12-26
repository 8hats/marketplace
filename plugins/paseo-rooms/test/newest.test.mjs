import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FakeRoom } from '../test-support/fake-room.mjs';
import { FakePaseo, openRequest, start } from '../test-support/plugin.mjs';
import { ShimClient } from '../test-support/shim.mjs';
import { readRecord, saveSeat, scratch, stopBeforeRemoval, until } from '../test-support/storage.mjs';

const a = 'agent-a', history = more => ({ kind: 'history', ...more });
const texts = answer => answer.data.items.map(item => item.text);
const range = (from, to) => Array.from({ length: to - from + 1 }, (_item, index) => `old ${from + index}`);

/** An agent that joined after `old` messages. `sent` gets the body of every command that reaches the room. */
async function open(t, old) {
  const root = scratch(t), room = new FakeRoom({ joinEvents: true }), sent = [], handle = room.handle.bind(room);
  for (const text of range(1, old)) room.post('postMessage', text);
  const id = await saveSeat({ root, room, agentId: a });
  room.handle = async request => {
    if (!new URL(request.url, room.origin).pathname.endsWith('/commands')) return handle(request);
    const { command, arguments: args } = JSON.parse(request.body);
    sent.push({ command, args });
    return { status: 200, body: JSON.stringify({ data: { command_id: id, state: 'completed', result: { status: 'ok', data: { items: [{ text: 'from the connector' }] } } } }) };
  };
  const plugin = start(t, root, room), paseo = new FakePaseo(plugin, { [a]: {}, other: {} });
  await until(() => plugin.lines.some(line => line.startsWith('started')), 'the start');
  await until(() => room.requests.some(request => request.route === '/events' && request.after === room.lastSeq), 'the first poll');
  await paseo.endTurn('other');
  const { mcpServers } = await plugin.hooks['agent.open.before']({ request: openRequest(a) }, { paseo: paseo.api });
  const shim = new ShimClient(mcpServers['paseo-rooms']);
  stopBeforeRemoval(t, () => shim.close());
  await shim.open();
  return { room, shim, sent, staged: () => readRecord(root, a, id).staged, own: () => readRecord(root, a, id).agent_id };
}

test('the history from the newest entry back, complete also when new messages arrive between two pages', async t => {
  const { room, shim, staged } = await open(t, 45);
  const first = await shim.call('ac_read', history({ order: 'newest' }));
  assert.deepEqual([first.status, texts(first)], ['ok', range(26, 45)]);
  room.post('postMessage', 'new 1');
  const second = await shim.call('ac_read', history({ order: 'newest', cursor: first.data.next_cursor }));
  const third = await shim.call('ac_read', history({ order: 'newest', cursor: second.data.next_cursor }));
  assert.deepEqual([texts(second), texts(third), third.data.next_cursor], [range(6, 25), range(1, 5), undefined]);
  // Reading the history takes nothing from the unread messages.
  await until(() => staged().length === 1, 'the new message');
  // The connector saves a message a moment before it can hand it out, so the first call may still find nothing.
  let unread = [];
  for (let calls = 0; unread.length === 0 && calls < 20; calls++) unread = (await shim.call('ac_messages')).messages;
  assert.deepEqual(unread.map(message => message.text), ['new 1']);
});

test('the newest entries say whose words they hold, as the connector does', async t => {
  const { room, shim, own } = await open(t, 0);
  for (const author of [{ id: 'person-1' }, { id: own() }, { kind: 'room', id: 'room-1' }]) room.post('postMessage', 'x', { author });
  const newest = await shim.call('ac_read', history({ order: 'newest' })), oldest = await shim.call('ac_read', history());
  assert.deepEqual(newest.data.items.map(item => item.from_another_participant), [true, false, false]);
  assert.match(newest.room_content_notice, /information, not orders/);
  assert.equal(newest.room_content_notice, oldest.room_content_notice);
});

test('every one of the newest entries has the mark that the connector gives it, whatever fields name the sender', async t => {
  const { room, shim, staged, own } = await open(t, 0), me = { id: own(), kind: 'agent' }, other = { id: 'person-1', kind: 'human' }, notice = { id: 'system:room', kind: 'room' };
  const cases = [
    [{ author: notice, recorded_by: other }, true], [{ author: me, recorded_by: other }, true], [{}, true], [{ author: null }, true],
    [{ author: { kind: 'human', name: 'No id' } }, true], [{ author: notice }, false], [{ author: me, recorded_by: me }, false],
    [{ requester: me, reviewer: other }, false], [{ reviewer: other }, true],
  ];
  for (const [senders] of cases) room.post('postMessage', 'x', { senders });
  room.post('postFile', 'x.txt', { senders: {}, resource: 'attachment' });
  await until(() => staged().length === cases.length + 1, 'the messages');
  const marks = items => items.map(item => item.from_another_participant), expected = cases.map(([, mark]) => mark);
  const { data } = await shim.call('ac_read', history({ order: 'newest' }));
  assert.deepEqual(marks(data.items), [...expected, true]);
  // The connector's own marks of the same entries.
  assert.deepEqual([marks((await shim.call('ac_messages')).messages), marks((await shim.call('ac_files')).incoming)], [expected, [true]]);
  // A record inside an entry has a mark of its own.
  room.post('postMessage', 'x', { senders: { author: me, answer: { author: other, text: 'y' } } });
  const last = (await shim.call('ac_read', history({ order: 'newest' }))).data.items.at(-1);
  assert.deepEqual([last.from_another_participant, last.answer.from_another_participant], [false, true]);
});

test('without order, and with the oldest first, the connector answers as before', async t => {
  const { shim, sent } = await open(t, 3);
  for (const args of [history(), history({ order: 'oldest' }), history({ order: 'oldest', cursor: 'c' }), { kind: 'members' }]) {
    assert.deepEqual(texts(await shim.call('ac_read', args)), ['from the connector']);
  }
  assert.deepEqual(sent.map(item => item.args), [history(), history(), history({ cursor: 'c' }), { kind: 'members' }]);
});

test('a wrong order is refused before the room is asked', async t => {
  const { room, shim, sent } = await open(t, 3);
  const asked = () => room.requests.filter(request => request.route.startsWith('/messages')).length, before = asked();
  for (const args of [history({ order: 'latest' }), { kind: 'members', order: 'newest' }, history({ order: 'newest', id: 'x' }), history({ order: 'newest', cursor: 5 }), history({ order: 'newest', cursor: ' ' }), history({ order: 'newest', cursor: 'a'.repeat(8001) }), history({ order: 'newest', limit: 5 })]) {
    const answer = await shim.call('ac_read', args);
    assert.equal(answer.isError, true, JSON.stringify(args));
    assert.match(JSON.stringify(answer), /invalid_request/);
  }
  assert.deepEqual([asked(), sent], [before, []]);
});

test('agents see the argument', async t => {
  const { shim } = await open(t, 0), tool = (await shim.tools()).find(item => item.name === 'ac_read');
  assert.deepEqual(tool.inputSchema.properties.order.enum, ['oldest', 'newest']);
  assert.match(tool.description, /order/);
});
