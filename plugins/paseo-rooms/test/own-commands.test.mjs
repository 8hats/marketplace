import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FakeRoom } from '../test-support/fake-room.mjs';
import { FakePaseo, openRequest, start } from '../test-support/plugin.mjs';
import { ShimClient } from '../test-support/shim.mjs';
import { readRecord, saveSeat, scratch, stopBeforeRemoval, until } from '../test-support/storage.mjs';

// The room writes an event for each command of an agent, also for each page of the history that it reads.
const a = 'agent-a', texts = answer => answer.messages.map(message => message.text);
const annotate = async shim => {
  const answer = await shim.call('ac_history_annotate', { event_id: 'event-1', text: 'note', reason: 'reason', evidence: [] });
  assert.equal(answer.status, 'committed', JSON.stringify(answer));
};

async function open(t, prepare = () => {}) {
  const root = scratch(t), room = new FakeRoom({ joinEvents: true }), id = await saveSeat({ root, room, agentId: a });
  prepare(room);
  const context = { root, room, id, staged: () => readRecord(root, a, id).staged };
  context.launch = async () => {
    const plugin = start(t, root, room), paseo = new FakePaseo(plugin, { [a]: {}, other: {} });
    await until(() => plugin.lines.some(line => line.startsWith('started')), 'the start');
    await context.polled();
    await paseo.endTurn('other');
    const { mcpServers } = await plugin.hooks['agent.open.before']({ request: openRequest(a) }, { paseo: paseo.api });
    const shim = new ShimClient(mcpServers['paseo-rooms']);
    stopBeforeRemoval(t, () => shim.close());
    await shim.open();
    await paseo.startTurn(a);
    return Object.assign(context, { plugin, paseo, shim });
  };
  /** Whether the plugin has asked for what comes after the newest event, so that it has saved all of them. */
  context.polled = () => until(() => room.requests.findLast(request => request.agent === a && request.route === '/events')?.after === room.lastSeq, 'the poll');
  return context.launch();
}

test('a new message comes before the results of commands that waited longer', async t => {
  const { room, shim, polled } = await open(t);
  room.commandSize = 20000;
  for (let index = 0; index < 12; index++) await annotate(shim);
  room.post('postMessage', 'new 1');
  room.post('postMessage', 'new 2');
  await polled();
  const first = await shim.call('ac_messages');
  assert.deepEqual([texts(first), first.command_results.length, first.remaining], [['new 1', 'new 2'], 0, 12]);
  // Nothing is lost: the results come after the news, and all of them.
  const seen = new Set();
  for (let call = 0; call < 12; call++) for (const item of (await shim.call('ac_messages')).command_results) seen.add(item.request_wire_id);
  assert.equal(seen.size, 12);
  const last = await shim.call('ac_messages');
  assert.deepEqual([last.messages, last.command_results, last.remaining], [[], [], 0]);
});

test('a starting point too gives a new message before the results of commands', async t => {
  const { room, shim, polled } = await open(t);
  room.commandSize = 20000;
  for (let index = 0; index < 3; index++) await annotate(shim);
  room.post('postMessage', 'new');
  await polled();
  const answer = await shim.call('ac_messages', { since: '2026-01-01T00:00:00Z' });
  assert.deepEqual([texts(answer), answer.command_results.length, answer.remaining, answer.skipped], [['new'], 0, 3, 0]);
});

test('many large results do not make the answer too large for the connector', async t => {
  const { room, shim, polled } = await open(t);
  room.commandSize = 90000;
  for (let index = 0; index < 40; index++) await annotate(shim);
  await polled();
  const answer = await shim.call('ac_messages');
  assert.deepEqual([answer.isError, answer.command_results?.length, answer.remaining], [undefined, 1, 39]);
});

test('news or results too large for one answer of the connector come in smaller parts', async t => {
  const { room, shim, polled } = await open(t);
  room.commandSize = 400000;
  for (let index = 0; index < 10; index++) await annotate(shim);
  for (let index = 0; index < 20; index++) room.post('postMessage', `${index} ${'x'.repeat(100000)}`);
  await polled();
  const seen = [], results = new Set();
  for (let call = 0; call < 30; call++) {
    const answer = await shim.call('ac_messages');
    assert.equal(answer.isError, undefined, JSON.stringify(answer).slice(0, 200));
    seen.push(...texts(answer).map(text => Number(text.split(' ')[0])));
    for (const item of answer.command_results) results.add(item.request_wire_id);
  }
  assert.deepEqual([seen, results.size], [Array.from({ length: 20 }, (_, index) => index), 10]);
});

test('a message that cannot be read now does not hold up the results of commands', async t => {
  const { room, shim, polled } = await open(t);
  await annotate(shim);
  room.unreadable.add(room.post('postMessage', 'later'));
  await polled();
  const answer = await shim.call('ac_messages');
  assert.deepEqual([answer.messages, answer.command_results.length, answer.deferred_event_ids?.length, answer.remaining], [[], 1, 1, 1]);
});
