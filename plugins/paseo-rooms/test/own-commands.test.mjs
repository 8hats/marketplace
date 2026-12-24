import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { FakeRoom } from '../test-support/fake-room.mjs';
import { FakePaseo, openRequest, start } from '../test-support/plugin.mjs';
import { loseAnswer, ShimClient } from '../test-support/shim.mjs';
import { saveSeat, scratch, stopBeforeRemoval, until } from '../test-support/storage.mjs';

// The room writes an event for each command of an agent, also for each page of the history that it reads.
const a = 'agent-a', texts = answer => answer.messages.map(message => message.text);
const read = shim => shim.call('ac_read', { kind: 'history' });
const annotate = async shim => {
  const answer = await shim.call('ac_history_annotate', { event_id: 'event-1', text: 'note', reason: 'reason', evidence: [] });
  assert.equal(answer.status, 'committed', JSON.stringify(answer));
};

async function open(t, prepare = () => {}) {
  const root = scratch(t), room = new FakeRoom({ joinEvents: true });
  await saveSeat({ root, room, agentId: a });
  prepare(room);
  const context = { room };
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
    return Object.assign(context, { plugin, paseo, shim, settings: mcpServers['paseo-rooms'] });
  };
  /** The number of unread events in the connector's memory. The file on disk can be ahead of it for a moment. */
  context.unread = async () => (await context.shim.call('get_watch_status')).data.pending_events;
  /** Whether the plugin has asked for what comes after the newest event, so that it has saved all of them. */
  context.polled = () => until(() => room.requests.findLast(request => request.agent === a && request.route === '/events')?.after === room.lastSeq, 'the poll');
  return context.launch();
}

test('a page of the history that the agent read does not count as unread', async t => {
  const { room, shim, unread, polled } = await open(t);
  for (let page = 0; page < 3; page++) assert.equal((await read(shim)).status, 'ok');
  await polled();
  await until(async () => await unread() === 0, 'the confirmation');
  assert.equal(room.acknowledged.length, 3);
  const answer = await shim.call('ac_messages');
  assert.deepEqual([answer.messages, answer.command_results, answer.remaining], [[], [], 0]);
});

test('the result of a command that changed something stays unread until the agent gets it', async t => {
  const { room, shim, unread, polled } = await open(t);
  await annotate(shim);
  await read(shim);
  await polled();
  await until(async () => await unread() === 1, 'the confirmation of the read');
  const answer = await shim.call('ac_messages');
  assert.deepEqual(answer.command_results.map(item => item.result.status), ['committed']);
  assert.equal(answer.remaining, 0);
  await until(async () => await unread() === 0, 'the confirmation');
  assert.equal(room.acknowledged.length, 2);
});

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

test('a page whose answer was lost stays unread until the agent gets it, also after a restart', async t => {
  const context = await open(t), { room, shim, settings, unread, polled, plugin } = context;
  const lost = await loseAnswer(settings, { name: 'ac_read', arguments: { kind: 'history' } });
  assert.equal(lost.result.structuredContent.status, 'ok');
  await polled();
  // A page that arrives does not take the lost one with it.
  await read(shim);
  await polled();
  await until(async () => await unread() === 1, 'the confirmation of the page that arrived');
  await shim.close();
  await plugin.cleanup();
  await context.launch();
  assert.equal(await unread(), 1);
  const answer = await context.shim.call('ac_messages');
  // The connector adds its notice about room content once to each answer, not to each result.
  const { room_content_notice, ...page } = lost.result.structuredContent;
  assert.deepEqual([answer.command_results.map(item => item.result), answer.room_content_notice], [[page], room_content_notice]);
  await until(async () => await unread() === 0, 'the confirmation');
  assert.equal(room.acknowledged.length, 2);
});

test('a page that the room had not ready for the answer stays unread', async t => {
  const { room, shim, unread, polled } = await open(t);
  room.commandsPending = true;
  assert.equal((await read(shim)).status, 'pending');
  room.commandsPending = false;
  await read(shim);
  await polled();
  await until(async () => await unread() === 1, 'the confirmation of the other page');
  assert.deepEqual((await shim.call('ac_messages')).command_results.map(item => item.result.status), ['ok']);
});

test('a confirmation of a page that failed is repeated with the next page', async t => {
  const { room, shim, unread, polled } = await open(t);
  room.failAcknowledge = 1;
  await read(shim);
  await polled();
  await until(() => room.failAcknowledge === 0, 'the failed confirmation');
  assert.equal(await unread(), 1);
  await read(shim);
  await polled();
  await until(async () => await unread() === 0, 'both confirmations');
});

test('the result of a command that nobody can read any more does not hold up the rest', async t => {
  const { room, paseo, shim, unread, polled } = await open(t);
  room.post('postMessage', 'one');
  await polled();
  assert.deepEqual(texts(await shim.call('ac_messages')), ['one']);
  // The turn does not show the message, so the next one gets it again.
  await paseo.endTurn(a);
  await paseo.startTurn(a);
  await annotate(shim);
  room.gone.add(room.events.at(-1).resource.id);
  await annotate(shim);
  await polled();
  const answer = await shim.call('ac_messages');
  assert.equal(answer.isError, undefined, JSON.stringify(answer));
  assert.deepEqual(answer.messages.map(message => message.code ?? `${message.repeat ? 'repeat: ' : ''}${message.text}`), ['not_found', 'repeat: one']);
  assert.deepEqual([answer.command_results.map(item => item.request_wire_id), answer.remaining], [[room.events.at(-1).resource.id], 0]);
  await until(async () => await unread() === 0, 'the confirmation');
});

test('what cannot be given now does not hide a message that can', async t => {
  await t.test('messages that cannot be read now', async t => {
    const { room, shim, polled } = await open(t);
    await annotate(shim);
    for (const text of ['later 1', 'later 2']) room.unreadable.add(room.post('postMessage', text));
    for (const text of ['one', 'two']) room.post('postMessage', text);
    await polled();
    const first = await shim.call('ac_messages', { limit: 1 });
    assert.deepEqual([texts(first), first.command_results.length, first.deferred_event_ids?.length, first.remaining], [['one'], 0, 2, 4]);
    // The room is not asked again so soon, and the ones that wait take no place.
    const second = await shim.call('ac_messages', { limit: 1 });
    assert.deepEqual([texts(second), second.command_results.length, second.remaining], [['two'], 0, 3]);
  });
  await t.test('heartbeats of which nobody knows whether they are current', async t => {
    const { room, shim, polled } = await open(t);
    room.failSession = true;
    for (const text of ['heartbeat 1', 'heartbeat 2']) room.post('roomHeartbeatNotice', text);
    room.post('postMessage', 'one');
    await polled();
    const answer = await shim.call('ac_messages', { limit: 2 });
    assert.deepEqual([texts(answer), answer.remaining], [['one'], 2]);
  });
  await t.test('outdated heartbeats', async t => {
    const { room, shim, polled } = await open(t);
    room.failSession = true;
    for (const text of ['heartbeat 1', 'heartbeat 2', 'heartbeat 3']) room.post('roomHeartbeatNotice', text);
    room.post('postMessage', 'one');
    await polled();
    room.failSession = false;
    const answer = await shim.call('ac_messages', { limit: 2 });
    assert.deepEqual([texts(answer), answer.remaining], [['heartbeat 3', 'one'], 0]);
  });
});

test('a page that the agent has does not come again while its confirmation is on the way', async t => {
  const slowly = room => { room.onAcknowledge = () => delay(300); };
  await t.test('in the next call', async t => {
    const { room, shim, unread, polled } = await open(t);
    slowly(room);
    await read(shim);
    await polled();
    const answer = await shim.call('ac_messages');
    assert.deepEqual([answer.command_results, answer.remaining], [[], 0]);
    await until(async () => await unread() === 0, 'the confirmation');
  });
  await t.test('after a confirmation that failed', async t => {
    const { room, shim, unread, polled } = await open(t);
    room.failAcknowledge = 1;
    await read(shim);
    await polled();
    await until(() => room.failAcknowledge === 0, 'the failed confirmation');
    const answer = await shim.call('ac_messages');
    assert.deepEqual([answer.command_results, answer.remaining], [[], 0]);
    await until(async () => await unread() === 0, 'the repeated confirmation');
  });
  await t.test('while the room confirms nothing', async t => {
    const { room, shim, plugin, polled } = await open(t);
    await read(shim);
    await annotate(shim);
    room.failAcknowledge = 1000;
    await read(shim);
    await polled();
    const answer = await shim.call('ac_messages', { since: '2099-01-01T00:00:00Z' });
    assert.deepEqual([answer.command_results, answer.remaining, answer.skipped], [[], 0, 1]);
    // A confirmation without an answer does not keep the lease of the connection.
    room.failAcknowledge = 0;
    room.onAcknowledge = () => new Promise(() => {});
    await shim.close();
    await plugin.cleanup();
    assert.deepEqual(plugin.lines.filter(line => line.includes('stopped before')), []);
  });
  await t.test('after a restart', async t => {
    const context = await open(t), { room, shim, plugin, polled } = context;
    slowly(room);
    await read(shim);
    await polled();
    await shim.close();
    await plugin.cleanup();
    await context.launch();
    assert.equal(await context.unread(), 0);
    assert.deepEqual((await context.shim.call('ac_messages')).command_results, []);
  });
});
