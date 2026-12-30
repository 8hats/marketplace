import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { connected, from, openShim as openShimFor, openShimOf, to } from '../test-support/moves.mjs';
import { openRequest, runRooms, start, withPaseo } from '../test-support/plugin.mjs';
import { ShimClient } from '../test-support/shim.mjs';
import { stopBeforeRemoval, until } from '../test-support/storage.mjs';

// The plugin as a whole: which turn, archive, move or disconnect changes what the room shows.
const a = 'agent-a', workingOptions = { repeatMs: 40 };
/** Several repeats long, for what must not happen. */
const quiet = () => delay(200);
/** The accepted lists, and all calls, also those without an answer. Every room name of an agent is the id it joined with. */
const lists = (room, agent = a) => room.marked.filter(item => item.agent === agent).map(item => item.ids);
const calls = (room, agent = a) => room.requests.filter(request => request.agent === agent && request.route === '/working').length;
const faults = plugin => plugin.lines.filter(line => line.includes('could not tell'));
const asked = (paseo, agent = a) => paseo.refreshed.filter(name => name === agent).length;
const never = () => new Promise(() => {});

/** `agent-a` in a running turn, with its room tools open. */
async function inTurn(t, options) {
  const context = await withPaseo(t, {}, { workingOptions, ...options }), { paseo } = context;
  const { mcpServers } = await paseo.plugin.hooks['agent.open.before']({ request: openRequest(a) }, { paseo: paseo.api });
  context.shim = new ShimClient(mcpServers['paseo-rooms']);
  stopBeforeRemoval(t, () => context.shim.close());
  await context.shim.open();
  await paseo.startTurn(a);
  return context;
}
/** Posts a message, lets the agent read it, and returns its id. */
async function receive({ room, shim }, text, agent = a) {
  const id = room.post('postMessage', text);
  await until(() => room.requests.findLast(request => request.agent === agent && request.route === '/events')?.after === room.lastSeq, 'the next poll');
  const answer = await shim.call('ac_messages');
  assert.ok(answer.messages.some(message => message.wire_id === id));
  return id;
}
const shown = (room, id, agent = a) => until(() => room.working(id).includes(agent), 'the mark');
/** Waits for repeats that began after this moment. */
async function repeats(room, agent = a) {
  const { length } = lists(room, agent);
  await until(() => lists(room, agent).length >= length + 3, 'more repeats');
}
/** Nothing is sent any more, and Paseo is not asked about the agent any more. */
async function silent(context, agent = a, room = agent) {
  // An answer that is on its way may still come.
  await delay(60);
  const before = [calls(context.room, room), asked(context.paseo, agent)];
  await quiet();
  assert.deepEqual([calls(context.room, room), asked(context.paseo, agent)], before);
}

test('a message that the agent has read is shown until its turn ends', async t => {
  const context = await inTurn(t), { room, paseo, plugin } = context;
  // The room refuses a whole list that has one of its own notices in it.
  room.post('roomStatusNotice', 'The room is paused.');
  const waiting = room.post('postMessage', 'one');
  await quiet();
  assert.deepEqual([calls(room), room.working(waiting)], [0, []], 'not before the agent has read it');
  const id = await receive(context, 'two');
  await shown(room, id);
  await repeats(room);
  assert.deepEqual([...new Set(lists(room).map(ids => ids.join()))], [[waiting, id].join()]);
  // The plugin wakes the agent, because its history does not show the messages. The start of that turn would send the end too.
  plugin.hooks['agent.turn.before'] = async () => {};
  await paseo.endTurn(a);
  await until(() => lists(room).at(-1).length === 0, 'the end');
  await silent(context);
  assert.equal(lists(room).filter(ids => ids.length === 0).length, 1);
  assert.deepEqual(plugin.lines.filter(line => line.includes(id) || line.includes(waiting)), []);
  assert.deepEqual(faults(plugin), []);
});

test('the end of an earlier turn that is reported late ends nothing, also without its id', async t => {
  const context = await inTurn(t), { room, paseo, plugin, shim } = context, old = paseo.agent(a).turn;
  await shown(room, await receive(context, 'one'));
  await paseo.startTurn(a);
  await until(() => lists(room).at(-1).length === 0, 'the end of the first turn');
  room.post('postMessage', 'two');
  await until(() => room.requests.findLast(request => request.agent === a && request.route === '/events')?.after === room.lastSeq, 'the next poll');
  const ids = (await shim.call('ac_messages')).messages.map(message => message.wire_id);
  await until(() => lists(room).at(-1).length > 0, 'the mark of the second turn');
  for (const turnId of [old, undefined]) {
    await plugin.hooks['agent.turn.after']({ agent: { id: a }, turnId, outcome: { kind: 'completed' } }, { paseo: paseo.api });
    await repeats(room);
    assert.deepEqual(lists(room).at(-1).toSorted(), ids.toSorted());
  }
  assert.equal(lists(room).filter(item => item.length === 0).length, 1);
});

test('while a permission is open nothing is repeated, and afterwards it goes on', async t => {
  const context = await inTurn(t), { room, paseo } = context;
  await shown(room, await receive(context, 'one'));
  paseo.agent(a).pendingPermissions = [{ id: 'permission-1' }];
  await delay(60);
  const before = calls(room);
  await quiet();
  assert.equal(calls(room), before);
  paseo.agent(a).pendingPermissions = [];
  await repeats(room);
});

test('an archive and "rooms disconnect" each end the mark once', async t => {
  for (const [name, leave] of [['archive', ({ paseo }) => paseo.archive(a)], ['disconnect', async ({ root }) => assert.equal((await runRooms(root, ['disconnect', a])).code, 0)]]) await t.test(name, async t => {
    const context = await inTurn(t), { room, plugin } = context;
    await shown(room, await receive(context, 'one'));
    await leave(context);
    await until(() => lists(room).at(-1).length === 0, 'the end');
    await silent(context);
    assert.equal(lists(room).filter(ids => ids.length === 0).length, 1);
    assert.deepEqual(faults(plugin), []);
  });
});

test('neither "rooms disconnect" nor the stop of the plugin waits for a room that does not answer', async t => {
  for (const [name, leave] of [['disconnect', async ({ root }) => assert.equal((await runRooms(root, ['disconnect', a])).code, 0)], ['stop', ({ plugin }) => plugin.cleanup()]]) await t.test(name, async t => {
    const context = await inTurn(t), { room, plugin } = context;
    await shown(room, await receive(context, 'one'));
    const before = calls(room), since = Date.now();
    room.onWorking = never;
    await until(() => calls(room) > before, 'a call without an answer');
    await leave(context);
    assert.ok(Date.now() - since < 4000);
    assert.deepEqual(faults(plugin), []);
  });
});

test('after a move the old agent sends nothing, and the new one has its own mark', async t => {
  const context = await connected(t, { workingOptions }), { room, paseo, plugin, move } = context;
  context.shim = await openShimOf(t, paseo);
  await paseo.startTurn(from);
  // The room knows the seat under the name of the agent that joined, also after the move.
  await shown(room, await receive(context, 'one', from), from);
  const answer = await move();
  assert.equal(answer.code, 0, answer.stderr);
  await silent(context, from, from);
  assert.equal(lists(room, from).filter(ids => ids.length === 0).length, 0, 'the room has ended it by itself');

  const id = room.post('postMessage', 'two');
  await until(() => paseo.agent(to).turn && paseo.agent(to).status === 'running', 'the turn of the new agent');
  const shim = await openShimFor(t, paseo, to);
  await until(async () => (await shim.call('ac_messages')).messages.some(message => message.wire_id === id), 'the message');
  await shown(room, id, from);
  await paseo.endTurn(from);
  await repeats(room, from);
  assert.ok(room.working(id).includes(from), 'the end of the old agent\'s turn ends nothing');
  paseo.agent(to).queue = [];
  await paseo.endTurn(to);
  await until(() => lists(room, from).at(-1).length === 0, 'the end');
  assert.deepEqual(faults(plugin), []);
});

test('after the agent has left the room by itself nothing is sent', async t => {
  const context = await inTurn(t), { room, plugin, shim, paseo } = context;
  await shown(room, await receive(context, 'one'));
  assert.equal((await shim.call('disconnect_from_room')).isError, undefined);
  await silent(context);
  await paseo.endTurn(a);
  await silent(context);
  assert.deepEqual(faults(plugin), []);
});

test('after a stop nothing is sent, and the next process begins with the next turn', async t => {
  const context = await inTurn(t), { root, room, paseo, plugin, shim } = context;
  await shown(room, await receive(context, 'one'));
  await plugin.cleanup();
  await silent(context);
  assert.deepEqual(faults(plugin), []);
  const before = calls(room), next = context.plugin = paseo.plugin = start(t, root, room, { workingOptions });
  await until(() => next.lines.some(line => line.startsWith('started')), 'the start');
  await receive(context, 'two');
  await quiet();
  assert.equal(calls(room), before, 'it does not know the turn that runs');
  await paseo.endTurn(a);
  await paseo.startTurn(a);
  const id = await receive(context, 'three');
  await shown(room, id);
  assert.equal((await shim.call('get_room_status')).isError, undefined);
  assert.deepEqual(faults(next), []);
});
