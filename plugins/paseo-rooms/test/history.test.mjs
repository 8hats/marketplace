import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Bindings } from '../server/storage.mjs';
import { FakeRoom } from '../test-support/fake-room.mjs';
import { FakePaseo, openRequest, runRooms, start } from '../test-support/plugin.mjs';
import { ShimClient } from '../test-support/shim.mjs';
import { changeRecord, readRecord, saveSeat, scratch, stopBeforeRemoval, until } from '../test-support/storage.mjs';

const a = 'agent-a';
const seen = answer => answer.messages.map(message => `${message.repeat ? 'repeat: ' : ''}${message.text ?? message.body}`);
const post = (room, count, word) => Array.from({ length: count }, (_item, index) => room.post('postMessage', `${word} ${index + 1}`));

/** `agent-a` joins a room that already has `old` messages and files. Its seat is saved and not open yet. */
async function joined(t, { old = 0, files = 0 } = {}) {
  const root = scratch(t), room = new FakeRoom({ joinEvents: true });
  post(room, old, 'old');
  for (let index = 1; index <= files; index++) room.post('postMessage', `old file ${index}`, { resource: 'attachment' });
  const id = await saveSeat({ root, room, agentId: a });
  return { root, room, id };
}
/** Starts the plugin and opens the agent with its room tools. */
async function open(t, context) {
  const { root, room } = context;
  const plugin = context.plugin = start(t, root, room), paseo = context.paseo = new FakePaseo(plugin, { [a]: {}, other: {} });
  await until(() => plugin.lines.some(line => line.startsWith('started')), 'the start');
  await caughtUp(context);
  await paseo.endTurn('other');
  const { mcpServers } = await plugin.hooks['agent.open.before']({ request: openRequest(a) }, { paseo: paseo.api });
  const shim = context.shim = new ShimClient(mcpServers['paseo-rooms']);
  stopBeforeRemoval(t, () => shim.close());
  await shim.open();
}
const caughtUp = ({ room }) => until(() => room.requests.findLast(request => request.agent === a && request.route === '/events')?.after === room.lastSeq, 'the last event');
const staged = ({ root, id }) => readRecord(root, a, id).staged;
const wakes = ({ paseo }) => paseo.accepted.filter(item => item.agent === a);

for (const old of [0, 99, 100, 350]) test(`an agent that joins after ${old} messages gets only what is new`, async t => {
  const context = await joined(t, { old }), { room } = context;
  // Posted after the join and before the first poll of the seat.
  post(room, 2, 'early');
  await open(t, context);
  await until(() => wakes(context).length === 1, 'the wake');
  assert.match(wakes(context)[0].text, /^\[Paseo Rooms\] 2 new messages from /);
  const first = await context.shim.call('ac_messages');
  assert.deepEqual([seen(first), first.remaining], [['early 1', 'early 2'], 0]);
  post(room, 1, 'late');
  await caughtUp(context);
  assert.deepEqual(seen(await context.shim.call('ac_messages')), ['late 1']);
});

test('a long history wakes nobody', async t => {
  const context = await joined(t, { old: 250 });
  await open(t, context);
  await delay(200);
  assert.deepEqual([wakes(context).length, staged(context).length], [0, 0]);
});

test('a new file is listed also behind more than 100 old ones', async t => {
  const context = await joined(t, { files: 130 }), { room } = context;
  await open(t, context);
  const id = room.post('postMessage', 'new file', { resource: 'attachment' });
  await caughtUp(context);
  assert.deepEqual((await context.shim.call('ac_files')).incoming.map(file => file.wire_id), [id]);
});

test('a lost connection and a restart during the look at the history lose nothing', async t => {
  const context = await joined(t, { old: 350 }), { root, room, id } = context, handle = room.handle.bind(room);
  post(room, 1, 'early');
  let polls = 0;
  room.handle = request => {
    if (new URL(request.url, room.origin).pathname.endsWith('/events') && ++polls === 3) throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } });
    return handle(request);
  };
  const first = start(t, root, room);
  await until(() => polls === 3, 'the failure');
  await first.cleanup();
  assert.deepEqual([readRecord(root, a, id).cursor, staged(context).length], [0, 0]);
  await open(t, context);
  assert.deepEqual(seen(await context.shim.call('ac_messages')), ['early 1']);
});

for (const [what, change] of [
  ['that does not say whether more events follow', data => delete data.has_more],
  ['that promises more events and does not move on', data => Object.assign(data, { events: [], cursor: 0, has_more: true })],
]) test(`an answer ${what} is no proof that there is no join`, async t => {
  const context = await joined(t, { old: 150 }), { root, room, id } = context, handle = room.handle.bind(room);
  let broken = 1;
  room.handle = async request => {
    const answer = await handle(request);
    if (!new URL(request.url, room.origin).pathname.endsWith('/events') || broken-- <= 0) return answer;
    const { data } = JSON.parse(answer.body);
    change(data);
    return { ...answer, body: JSON.stringify({ data }) };
  };
  post(room, 1, 'new');
  await open(t, context);
  assert.deepEqual(seen(await context.shim.call('ac_messages')), ['new 1']);
  assert.equal(readRecord(root, a, id).history_end, 151);
});

for (const [status, code] of [[401, 'unauthenticated'], [403, 'forbidden'], [404, 'not_found'], [409, 'invalid_state']]) test(`a connection that the room refuses with ${status} before its first opening stops, as any other does`, async t => {
  const { root, room } = await joined(t, { old: 10 }), handle = room.handle.bind(room);
  room.handle = async request => (request.url.includes('/exchange') ? handle(request) : { status, body: JSON.stringify({ error: { code, message: code, request_id: 'fake' } }) });
  start(t, root, room);
  await until(async () => new RegExp(code).test((await runRooms(root, ['status'])).stdout), 'the status');
  let asked = 0;
  const count = room.handle;
  room.handle = request => { asked++; return count(request); };
  await delay(3000);
  assert.equal(asked, 0, 'it still asks the room');
});

test('without a join event the agent gets everything, as nothing tells what is new', async t => {
  const context = await joined(t, { old: 150 }), { root, room, id } = context;
  changeRecord(root, a, id, { membership_id: 'other' });
  await open(t, context);
  const answer = await context.shim.call('ac_messages', { limit: 1 });
  assert.deepEqual([seen(answer), answer.remaining >= 149], [['old 1'], true]);
  assert.ok(context.plugin.lines.some(line => line.includes('no join event')));
  assert.equal(room.lastSeq, 151);
});

test('rooms connect gives an agent only what is new', async t => {
  const root = scratch(t), room = new FakeRoom({ joinEvents: true });
  post(room, 350, 'old');
  const plugin = start(t, root, room), paseo = new FakePaseo(plugin, { [a]: {}, other: {} });
  await until(() => plugin.lines.some(line => line.startsWith('started')), 'the start');
  await paseo.endTurn('other');
  const answer = await runRooms(root, ['connect', a], room.invite());
  assert.equal(answer.code, 0, answer.stderr);
  post(room, 1, 'new');
  await until(() => wakes({ paseo }).length === 1, 'the wake');
  const shim = new ShimClient(paseo.agent(a).mcpServers['paseo-rooms']);
  stopBeforeRemoval(t, () => shim.close());
  await shim.open();
  const read = await shim.call('ac_messages');
  assert.deepEqual([seen(read), read.remaining], [['new 1'], 0]);
});

// A connection from before this rule has the history among its unread events, and perhaps among the given ones.

/** The record as an earlier version left it: it loaded the events up to `cursor`, and the agent read up to `read`. */
function earlier({ root, room, id }, { cursor = room.lastSeq, read = 0, given = 0, told = {} }) {
  const events = room.events.filter(event => event.seq <= cursor), at = new Date().toISOString();
  changeRecord(root, a, id, { cursor, staged: events.filter(event => event.seq > read || event.resource.kind === 'attachment').map(({ seq, event_id, kind, resource }) => ({ seq, event_id, kind, resource, at })) });
  const messages = events.slice(0, given).map(event => ({ id: event.resource.id, sha256: 'x', unproven: 0, since: at, seq: event.seq }));
  mkdirSync(`${root}/handover`, { recursive: true, mode: 0o700 });
  writeFileSync(`${root}/handover/${id}.json`, JSON.stringify({ version: 1, messages }), { mode: 0o600 });
  new Bindings(root).update(a, id, { announced_seq: cursor, ...told });
}
for (const [what, state] of [
  ['that the agent did not read', { given: 10, read: 10 }],
  ['in part, up to an event before the join', { cursor: 100, given: 10, read: 10 }],
  ['and that the agent read past the join', { read: 351, given: 351 }],
]) test(`the history that an earlier version loaded ${what} is dropped, also from the repeats`, async t => {
  const context = await joined(t, { old: 220, files: 130 }), { room } = context;
  assert.equal(room.lastSeq, 351);
  post(room, 1, 'new');
  const file = room.post('postMessage', 'new file', { resource: 'attachment' });
  earlier(context, state);
  await open(t, context);
  await context.paseo.startTurn(a);
  const answer = await context.shim.call('ac_messages');
  assert.deepEqual(seen(answer), ['new 1']);
  assert.deepEqual((await context.shim.call('ac_files')).incoming.map(item => item.wire_id), [file]);
});

test('the history is dropped later if the list of given messages cannot be saved now', async t => {
  const context = await joined(t, { old: 30 }), { root, room } = context, directory = `${root}/handover`;
  post(room, 1, 'new');
  earlier(context, { read: 10, given: 10 });
  chmodSync(directory, 0o500);
  try {
    const first = start(t, root, room);
    await until(() => first.lines.some(line => line.includes('did not open, will retry')), 'the failure');
    assert.equal(staged(context).length, 22);
    await first.cleanup();
  } finally { chmodSync(directory, 0o700); }
  await open(t, context);
  await context.paseo.startTurn(a);
  assert.deepEqual(seen(await context.shim.call('ac_messages')), ['new 1']);
});

test('an unread new message that was announced behind the history is announced again', async t => {
  const context = await joined(t, { old: 10 }), { root, room, id } = context;
  post(room, 1, 'new');
  // The wake and the reminder went out, and the agent only got to old messages in them.
  earlier(context, { told: { reminded_seq: 12, failed_seq: 12, delayed: { 3: 'announced', 12: 'reminded' }, failed_delayed: [12] } });
  await open(t, context);
  await until(() => wakes(context).length === 1, 'the wake');
  assert.match(wakes(context)[0].text, /^\[Paseo Rooms\] 1 new message from /);
  await delay(300);
  assert.equal(wakes(context).length, 1);
  const { delayed, failed_delayed } = new Bindings(root).connections(a)[0];
  assert.deepEqual([delayed, failed_delayed], [undefined, undefined]);
  // Once: after a restart there is only the usual reminder of what is still unread.
  await context.plugin.cleanup();
  await open(t, context);
  await until(() => wakes(context).length === 1, 'the reminder');
  assert.match(wakes(context)[0].text, /^\[Paseo Rooms\] Reminder: 1 message from /);
  assert.equal(readRecord(root, a, id).history_end, 11);
});

test('a look at the agent that began before the history was dropped does not bring the old marks back', async t => {
  const context = await joined(t, { old: 10 }), { root, room, id } = context, handle = room.handle.bind(room);
  post(room, 1, 'new');
  // The agent was archived and opened again. Its last wake is looked for in its timeline.
  earlier(context, { told: { reminded_seq: 12, failed_seq: 12, cleared: { id: 'old-wake', from: 12, reminded_from: 12 } } });
  const looked = Promise.withResolvers(), dropped = Promise.withResolvers();
  room.handle = async request => { if (request.url.includes('/events?after=0&')) await looked.promise; return handle(request); };
  const plugin = start(t, root, room), paseo = context.paseo = new FakePaseo(plugin, { [a]: { status: 'closed' }, other: {} });
  paseo.onTimeline = async name => { if (name === a) { looked.resolve(); await dropped.promise; } };
  await until(() => plugin.lines.some(line => line.startsWith('started')), 'the start');
  await paseo.endTurn('other');
  await until(() => readRecord(root, a, id).history_end === 11, 'the drop');
  dropped.resolve();
  await until(() => wakes(context).length === 1, 'the wake');
  assert.match(wakes(context)[0].text, /^\[Paseo Rooms\] 1 new message from /);
});

test('a second join event of the same membership drops nothing, also after a restart', async t => {
  const context = await joined(t, { old: 10 }), { root, room } = context, join = room.events.at(-1);
  post(room, 2, 'before the copy');
  const file = room.post('postMessage', 'new file', { resource: 'attachment' });
  room.events.push({ ...join, seq: room.lastSeq + 1, event_id: 'copy-of-the-join' });
  post(room, 1, 'after the copy');
  await open(t, context);
  await context.paseo.startTurn(a);
  // Given in a turn that is cancelled, so it must come again.
  assert.deepEqual(seen(await context.shim.call('ac_messages', { limit: 1 })), ['before the copy 1']);
  await context.paseo.endTurn(a, { kind: 'canceled' });
  await context.plugin.cleanup();
  await open(t, context);
  await context.paseo.startTurn(a);
  const answer = seen(await context.shim.call('ac_messages')).filter(text => !text.startsWith('{'));
  assert.deepEqual(answer, ['before the copy 2', 'after the copy 1', 'repeat: before the copy 1']);
  assert.deepEqual((await context.shim.call('ac_files')).incoming.map(item => item.wire_id), [file]);
  assert.equal(readRecord(root, a, context.id).history_end, join.seq);
});

test('a connection whose inbox is full of history gets its new messages', async t => {
  const context = await joined(t, { old: 5010 }), { room } = context;
  post(room, 1, 'new');
  earlier(context, { cursor: 5000 });
  assert.equal(staged(context).length, 5000);
  await open(t, context);
  const answer = await context.shim.call('ac_messages');
  assert.deepEqual([seen(answer), answer.remaining], [['new 1'], 0]);
});

test('1600 unread events with the join among them and some repeats leave only what is new', async t => {
  const context = await joined(t, { old: 1200 }), { root, room, id } = context;
  post(room, 420, 'new');
  // The agent read 20 of the old ones, and no turn proved 5 of them.
  earlier(context, { read: 20, given: 5 });
  assert.equal(staged(context).length, 1601);
  await open(t, context);
  await context.paseo.startTurn(a);
  const first = await context.shim.call('ac_messages');
  assert.deepEqual([seen(first)[0], first.messages.length, first.remaining], ['new 1', 50, 370]);
  const all = seen(first);
  for (let left = first.remaining; left > 0;) {
    const answer = await context.shim.call('ac_messages', { limit: 100 });
    assert.ok(answer.remaining < left);
    left = answer.remaining;
    all.push(...seen(answer));
  }
  assert.deepEqual(all, Array.from({ length: 420 }, (_item, index) => `new ${index + 1}`));
  await until(() => staged(context).length === 0, 'the last confirmation');
  assert.equal(readRecord(root, a, id).history_end, 1201);
});

test('new messages that an earlier version handed over for good do not come again', async t => {
  const context = await joined(t, { old: 30 }), { room } = context;
  post(room, 3, 'read');
  post(room, 1, 'unread');
  // Read past the join, and the finished turns proved it.
  earlier(context, { read: 34 });
  await open(t, context);
  const answer = await context.shim.call('ac_messages');
  assert.deepEqual([seen(answer), answer.remaining], [['unread 1'], 0]);
});

test('a connection looks for its join only once', async t => {
  const context = await joined(t, { old: 150 }), { root, room } = context;
  await open(t, context);
  await context.plugin.cleanup();
  room.requests.length = 0;
  start(t, root, room);
  await caughtUp(context);
  assert.ok(room.requests.filter(request => request.route === '/events').every(request => request.after === room.lastSeq));
});

// The queue does not go back.

test('messages that no turn proves come after the new ones, also in every later turn', async t => {
  const context = await joined(t), { room } = context;
  await open(t, context);
  const { paseo, shim } = context;
  post(room, 30, 'long '.repeat(300));
  await caughtUp(context);
  await paseo.startTurn(a);
  // The turn that read them ends, and nothing in its timeline shows it: another agent called the tool.
  const first = seen(await shim.call('ac_messages'));
  const rest = [];
  for (let turn = 0; rest.length < 30 - first.length; turn++) {
    assert.ok(turn < 10, 'the queue goes back with each turn');
    await paseo.endTurn(a);
    await paseo.startTurn(a);
    const answer = seen(await shim.call('ac_messages'));
    rest.push(...answer.filter(text => !text.startsWith('repeat: ')));
    const repeat = answer.findIndex(text => text.startsWith('repeat: '));
    assert.ok(repeat < 0 || answer.slice(repeat).every(text => text.startsWith('repeat: ')));
  }
  assert.equal(new Set([...first, ...rest]).size, 30);
  post(room, 1, 'newest');
  await caughtUp(context);
  await paseo.endTurn(a);
  await paseo.startTurn(a);
  const last = seen(await shim.call('ac_messages'));
  assert.equal(last[0], 'newest 1');
  assert.ok(last.length > 1, 'the unproven ones still follow');
});
