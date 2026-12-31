import assert from 'node:assert/strict';
import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Handover } from '../server/handover.mjs';
import { Health } from '../server/health.mjs';
import { Bindings } from '../server/storage.mjs';
import { openRequest, runRooms, start, withPaseo } from '../test-support/plugin.mjs';
import { ShimClient } from '../test-support/shim.mjs';
import { readRecord, stopBeforeRemoval, until } from '../test-support/storage.mjs';

// A message that was given and confirmed stands only in the list of given messages. A list that cannot be read for a
// while is not an empty one: the one reminder of such a message comes once the list can be read again.

const a = 'agent-a';
const notAsRoot = { skip: process.getuid?.() === 0 };
const saved = root => JSON.parse(readFileSync(path.join(root, 'bindings.json'), 'utf8')).agents[a].connections[0];
const to = paseo => paseo.accepted.filter(item => item.agent === a);
/** The numbers of the last reminder. `failed_seq` never goes past `reminded_seq`: 0.8.0 takes all up to there for failed. */
const numbers = root => { const { reminded_seq = 0, failed_seq = 0, delayed, failed_delayed } = saved(root); return { reminded_seq, failed_seq, delayed, failed_delayed }; };
const woken = (paseo, count) => until(() => to(paseo).length >= count, `wake ${count}`);
/** Long enough for many looks: the longest pause between two is 50 ms here. */
const looks = () => delay(500);

/**
 * The first wake of the agent runs, and it has read the message with its tools. `shows`: the turn shows the answer.
 * `inQueue`: the turn is one of a person instead, so that the next wake waits in the queue.
 */
async function given(t, { shows = false, inQueue = false, ...options } = {}) {
  const context = await withPaseo(t, {}, options), { root, room, paseo, ids } = context, list = path.join(root, 'handover', `${ids[a]}.json`);
  if (inQueue) await paseo.startTurn(a);
  room.post();
  await woken(paseo, 1);
  const shim = await tools(t, paseo);
  const read = async () => {
    const answer = await shim.call('ac_messages');
    if (shows) paseo.record(a, answer);
    await until(() => readRecord(root, a, ids[a]).staged.length === 0, 'the confirmation');
    return answer.messages;
  };
  assert.equal((await read()).length, 1);
  return { ...context, list, shim, read, hide: () => chmodSync(list, 0), show: () => chmodSync(list, 0o600) };
}
async function tools(t, paseo) {
  const { mcpServers } = await paseo.plugin.hooks['agent.open.before']({ request: openRequest(a) }, { paseo: paseo.api }), shim = new ShimClient(mcpServers['paseo-rooms']);
  stopBeforeRemoval(t, () => shim.close());
  await shim.open();
  return shim;
}
/** The one reminder comes, and nothing after its turn. */
async function reminded(paseo, count, text = /Reminder: 1 message /) {
  await woken(paseo, count);
  assert.match(to(paseo)[count - 1].text, text);
  await paseo.endTurn(a);
  await looks();
  assert.equal(to(paseo).length, count, 'one reminder');
}
/** Counts the looks at the list of the agent. Several belong to one pass. */
function countLooks(t, id) {
  const { repeating } = Handover.prototype, at = [];
  t.mock.method(Handover.prototype, 'repeating', function (agentId, connectionId) { if (connectionId === id) at.push(Date.now()); return repeating.call(this, agentId, connectionId); });
  return at;
}

describe('a list of given messages that cannot be read', { concurrency: 8, ...notAsRoot }, () => {
test('a turn ends meanwhile: the reminder comes once the list can be read', async t => {
  const { paseo, hide, show } = await given(t);
  hide();
  await paseo.endTurn(a);
  await looks();
  assert.equal(to(paseo).length, 1, 'no wake because of the list');
  show();
  await reminded(paseo, 2);
});

test('the turn of a reminder ends meanwhile: what the agent read in it gets a reminder of its own', async t => {
  const { room, plugin, paseo, read, hide, show } = await given(t);
  await paseo.endTurn(a);
  await woken(paseo, 2);
  room.post('postMessage', 'two');
  // The record on disk has it a moment before the plugin gives it.
  await until(() => plugin.events.some(({ agentId, event }) => agentId === a && event.event?.seq === 2), 'the second message');
  assert.equal((await read()).filter(message => !message.repeat).length, 1);
  hide();
  await paseo.endTurn(a);
  await looks();
  assert.equal(to(paseo).length, 2);
  show();
  await reminded(paseo, 3);
});

test('it can no longer be read when the authors have been looked up: the reminder that was due comes later', async t => {
  const { paseo, hide, show } = await given(t), ref = paseo.api.agents.ref;
  // The last look at the agent before a reminder comes after the authors.
  let refreshes = 0;
  paseo.api.agents.ref = id => { const agent = ref(id); return { ...agent, refresh: async () => { const found = await agent.refresh(); if (id === a && ++refreshes === 2) hide(); return found; } }; };
  await paseo.endTurn(a);
  await until(() => refreshes >= 2, 'the second look at the agent');
  await looks();
  assert.equal(to(paseo).length, 1);
  show();
  await reminded(paseo, 2);
});

test('a turn ends well after a refused one: the reminder comes once the list can be read', async t => {
  const { root, paseo, hide, show } = await given(t, { wakeOptions: { refusedPausesMs: [60000], refusedSureMs: 60 } });
  await paseo.endTurn(a);
  await woken(paseo, 2);
  await paseo.endTurn(a, 'error', { outcome: { kind: 'failed', error: { message: 'You have reached your usage limit', code: '429' } } });
  await until(() => saved(root).refused?.count === 1, 'the refusal');
  hide();
  await paseo.startTurn(a);
  paseo.chat(a);
  await paseo.endTurn(a);
  await until(() => saved(root).refused === undefined, 'the end of the refusal');
  await looks();
  assert.equal(to(paseo).length, 2);
  show();
  await reminded(paseo, 3);
});

/** One message stands only in the list, the other one is unread. The turn of its wake has ended while the list cannot be read. */
async function unreadToo(t, options) {
  const context = await given(t, { ...options, inQueue: true }), { root, room, paseo, hide } = context;
  await until(() => saved(root).wake === null, 'the wake that is not needed any more');
  room.post('postMessage', 'two');
  await woken(paseo, 2);
  await until(() => saved(root).wake?.text === null, 'the second wake in the queue');
  hide();
  await paseo.endTurn(a);
  // The turn of the second wake ends too, without a look into the room.
  await paseo.endTurn(a);
  await woken(paseo, 3);
  assert.match(to(paseo)[2].text, /Reminder: 1 message from/);
  return { ...context, faults: async () => Number(/not proven read after a reminder: (\d+)/.exec((await runRooms(root, ['status', a])).stdout)?.[1] ?? 0) };
}

for (const restart of [false, true]) test(`an unread message gets its reminder meanwhile, and what stands only in the list its own later${restart ? ', also after a restart' : ''}`, async t => {
  const { root, room, plugin, paseo, show, faults } = await unreadToo(t);
  await paseo.endTurn(a);
  await looks();
  assert.equal(to(paseo).length, 3, 'one reminder of the unread one');
  assert.equal(await faults(), 1);
  if (restart) {
    await plugin.cleanup();
    paseo.plugin = start(t, root, room);
    await paseo.endTurn('other');
    await looks();
    assert.equal(to(paseo).length, 3, 'none because of the restart');
  }
  show();
  await reminded(paseo, 4);
  assert.equal(await faults(), 2);
});

test('the reminder of the unread message is refused meanwhile: the next one names both', async t => {
  const { root, paseo, show } = await unreadToo(t, { wakeOptions: { refusedPausesMs: [300, 60000], refusedSureMs: 60 } });
  await paseo.endTurn(a, 'error', { outcome: { kind: 'failed', error: { message: 'You have reached your usage limit', code: '429' } } });
  await until(() => saved(root).refused?.count === 1, 'the refusal');
  await delay(700);
  assert.equal(to(paseo).length, 3);
  show();
  await reminded(paseo, 4, /Reminder: 2 messages from/);
});

test('the agent reads the unread message before the other one has its reminder: that one still gets it, and is no fault before', async t => {
  const { paseo, shim, show, faults } = await unreadToo(t);
  await paseo.endTurn(a);
  await looks();
  await paseo.startTurn(a);
  show();
  const { messages } = await shim.call('ac_messages');
  assert.deepEqual(messages.map(message => [message.text, Boolean(message.repeat)]), [['two', false], ['Hello', true]]);
  // The turn shows only the first of them.
  paseo.record(a, { messages: messages.slice(0, 1) });
  await looks();
  await paseo.endTurn(a);
  await woken(paseo, 4);
  await until(async () => await faults() === 0, 'no fault while the reminder is with the agent');
  await reminded(paseo, 4);
  assert.equal(await faults(), 1);
});

test('once a reminder has failed the plugin looks at the list, and asks Paseo for nothing', async t => {
  const { ids, root, paseo } = await unreadToo(t);
  await paseo.endTurn(a);
  await until(() => saved(root).wake === null, 'the end of the reminder');
  await looks();
  const at = countLooks(t, ids[a]), asked = paseo.refreshed.length;
  await looks();
  assert.ok(at.length > 0, 'it looks at the list');
  assert.equal(paseo.refreshed.length, asked);
});

test('the numbers do not go past what the list may hide, and the failed ones stand by themselves until it can be read', async t => {
  const { root, paseo, show } = await unreadToo(t);
  assert.deepEqual(numbers(root), { reminded_seq: 0, failed_seq: 0, delayed: { 2: 'reminded' }, failed_delayed: undefined });
  await paseo.endTurn(a);
  await until(() => saved(root).wake === null, 'the end of the reminder');
  await looks();
  assert.deepEqual(numbers(root), { reminded_seq: 0, failed_seq: 0, delayed: { 2: 'reminded' }, failed_delayed: [2] });
  show();
  await woken(paseo, 4);
  // The first one is reminded of below the number, as when its text came late.
  assert.deepEqual(numbers(root), { reminded_seq: 2, failed_seq: 2, delayed: { 1: 'reminded' }, failed_delayed: undefined });
  await paseo.endTurn(a);
  await looks();
  assert.deepEqual([to(paseo).length, numbers(root)], [4, { reminded_seq: 2, failed_seq: 2, delayed: undefined, failed_delayed: undefined }]);
});

test('an old value among the failed ones says nothing about a new reminder', async t => {
  const { root, ids, room, paseo, plugin, faults } = await unreadToo(t);
  await paseo.endTurn(a);
  await until(() => saved(root).wake === null, 'the end of the reminder');
  await plugin.cleanup();
  // What 0.8.0 leaves: the second one counts again there, and the field that it does not know stays. The third number comes only now.
  new Bindings(root).update(a, ids[a], { delayed: undefined, failed_delayed: [2, 3, 99] });
  paseo.plugin = start(t, root, room);
  await paseo.endTurn('other');
  await woken(paseo, 4);
  const reminder = async count => {
    assert.match(to(paseo).at(-1).text, /Reminder: 1 message from/);
    await looks();
    assert.equal(await faults(), count - 1, 'its reminder is still with the agent');
    await paseo.endTurn(a);
    await until(async () => await faults() === count, 'now it has failed');
    await looks();
  };
  await reminder(1);
  assert.equal(to(paseo).length, 4);
  room.post('postMessage', 'three');
  await woken(paseo, 5);
  await paseo.endTurn(a);
  await woken(paseo, 6);
  await reminder(2);
  assert.equal(to(paseo).length, 6);
});

test('a move gives the new agent everything, and none of the old numbers', async t => {
  const { root, paseo, show } = await unreadToo(t);
  await paseo.endTurn(a);
  await until(() => saved(root).wake === null, 'the end of the reminder');
  await looks();
  show();
  assert.equal((await runRooms(root, ['move', a, 'other'])).code, 0);
  await until(() => paseo.accepted.some(item => item.agent === 'other'), 'the wake of the new agent');
  const connection = JSON.parse(readFileSync(path.join(root, 'bindings.json'), 'utf8')).agents.other.connections[0];
  assert.deepEqual([connection.failed_seq, connection.delayed, connection.failed_delayed], [undefined, undefined, undefined]);
  const { mcpServers } = paseo.agent('other'), shim = new ShimClient(mcpServers['paseo-rooms']);
  stopBeforeRemoval(t, () => shim.close());
  await shim.open();
  assert.deepEqual((await shim.call('ac_messages')).messages.map(message => message.text).sort(), ['Hello', 'two']);
});

test('the list can be read again in the middle of a look: what it hid still gets its reminder', async t => {
  const context = await given(t, { inQueue: true }), { root, room, paseo, hide, show } = context, ref = paseo.api.agents.ref;
  await until(() => saved(root).wake === null, 'the wake that is not needed any more');
  room.post('postMessage', 'two');
  await woken(paseo, 2);
  await until(() => saved(root).wake?.text === null, 'the second wake in the queue');
  hide();
  await paseo.endTurn(a);
  // The last look at the agent before a reminder comes after the first look at the list.
  let refreshes = 0;
  paseo.api.agents.ref = id => { const agent = ref(id); return { ...agent, refresh: async () => { const found = await agent.refresh(); if (id === a && ++refreshes === 2) show(); return found; } }; };
  await paseo.endTurn(a);
  await woken(paseo, 3);
  assert.ok(refreshes >= 2);
  await paseo.endTurn(a);
  await woken(paseo, 4);
  await paseo.endTurn(a);
  await looks();
  assert.equal(to(paseo).length, 4);
});

test('a list that is damaged when the turn ends is set aside as before: no reminder, and no looks', async t => {
  const { ids, paseo, list } = await given(t);
  writeFileSync(list, readFileSync(list, 'utf8').slice(0, -5));
  await paseo.endTurn(a);
  await looks();
  const at = countLooks(t, ids[a]);
  await looks();
  assert.deepEqual([to(paseo).length, at.length], [1, 0]);
});

test('a turn that ended meanwhile and shows the message proves it later: no reminder, and the looks end', async t => {
  const { ids, paseo, hide, show, list } = await given(t, { shows: true });
  hide();
  await paseo.endTurn(a);
  // A later turn does not take its place.
  await paseo.startTurn(a);
  await paseo.endTurn(a);
  await looks();
  show();
  await until(() => JSON.parse(readFileSync(list, 'utf8')).messages.length === 0, 'the proof');
  await looks();
  const at = countLooks(t, ids[a]);
  await looks();
  assert.deepEqual([to(paseo).length, at.length], [1, 0]);
});

test('a message that got too old meanwhile gets no reminder, and the looks end', async t => {
  const { ids, paseo, hide, show, list } = await given(t);
  const old = JSON.parse(readFileSync(list, 'utf8'));
  for (const item of old.messages) item.since = new Date(Date.now() - 8 * 864e5).toISOString();
  writeFileSync(list, JSON.stringify(old));
  hide();
  await paseo.endTurn(a);
  await looks();
  show();
  await looks();
  assert.deepEqual(JSON.parse(readFileSync(list, 'utf8')).messages, []);
  const at = countLooks(t, ids[a]);
  await looks();
  assert.deepEqual([to(paseo).length, at.length], [1, 0]);
});
});

// Not beside the others: it counts the looks.
test('the looks at a list that cannot be read get rarer', notAsRoot, async t => {
  const { ids, paseo, hide } = await given(t, { wakeOptions: { retryMs: [100, 400] } }), at = countLooks(t, ids[a]);
  hide();
  await paseo.endTurn(a);
  await delay(2000);
  const passes = at.filter((time, index) => index === 0 || time - at[index - 1] > 50), gaps = passes.slice(1).map((time, index) => time - passes[index]);
  assert.ok(passes.length >= 4 && passes.length <= 8, `${gaps}`);
  assert.ok(gaps.at(-1) >= 380, `${gaps}`);
  assert.equal(to(paseo).length, 1);
});

/** The first message stands only in the list, nobody could read the second one yet, and the third one had its reminder. That turn has ended. */
async function secondHidden(t) {
  // A text that could not be read is asked for again at a tick, and these tests set how often one comes for the whole process.
  const { tickSeconds } = Health;
  Health.tickSeconds = 1;
  t.after(() => { Health.tickSeconds = tickSeconds; });
  const context = await given(t, { inQueue: true, wakeOptions: { lookEvery: 1 } }), { root, room, paseo, hide } = context;
  await until(() => saved(root).wake === null, 'the wake that is not needed any more');
  const second = room.post('postMessage', 'two');
  room.gone.add(second);
  room.post('postMessage', 'three');
  await woken(paseo, 2);
  await until(() => saved(root).wake?.text === null, 'the second wake in the queue');
  hide();
  await paseo.endTurn(a);
  await paseo.endTurn(a);
  await woken(paseo, 3);
  assert.match(to(paseo)[2].text, /Reminder: 1 message from/);
  const faults = async () => Number(/not proven read after a reminder: (\d+)/.exec((await runRooms(root, ['status', a])).stdout)?.[1] ?? 0);
  assert.equal(await faults(), 0, 'its reminder is with the agent');
  await paseo.endTurn(a);
  await until(async () => await faults() === 1, 'the third one has failed');
  return { ...context, faults, giveSecond: () => room.gone.delete(second) };
}

for (const restarts of [false, true]) test(`a message that can be read later is no fault while its reminder is with the agent${restarts ? ', also with a restart after every step' : ''}`, notAsRoot, async t => {
  const context = await secondHidden(t), { root, room, paseo, show, faults, giveSecond } = context;
  const step = async () => {
    if (!restarts) return;
    const before = to(paseo).length;
    await paseo.plugin.cleanup();
    paseo.plugin = start(t, root, room, { wakeOptions: { lookEvery: 1 } });
    await paseo.endTurn('other');
    await looks();
    assert.equal(to(paseo).length, before, 'no wake because of the restart');
  };
  await step();
  assert.equal(await faults(), 1);
  giveSecond();
  await woken(paseo, 4);
  assert.match(to(paseo)[3].text, /1 new message from/);
  await step();
  await paseo.endTurn(a);
  await woken(paseo, 5);
  assert.match(to(paseo)[4].text, /Reminder: 1 message from/);
  await looks();
  assert.equal(await faults(), 1, 'only the third one');
  await step();
  assert.equal(await faults(), 1, 'only the third one');
  await paseo.endTurn(a);
  await until(async () => await faults() === 2, 'the second one has failed too');
  await step();
  assert.equal(await faults(), 2);
  assert.deepEqual(numbers(root), { reminded_seq: 0, failed_seq: 0, delayed: { 2: 'reminded', 3: 'reminded' }, failed_delayed: [2, 3] });
  show();
  await woken(paseo, 6);
  assert.match(to(paseo)[5].text, /Reminder: 1 message in/);
  await step();
  assert.equal(await faults(), 2, 'the first one has its reminder now');
  await paseo.endTurn(a);
  await until(async () => await faults() === 3, 'all three');
  await looks();
  assert.equal(to(paseo).length, 6);
  assert.deepEqual(numbers(root), { reminded_seq: 3, failed_seq: 3, delayed: undefined, failed_delayed: undefined });
});
