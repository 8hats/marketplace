import assert from 'node:assert/strict';
import { chmodSync, readdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Handover } from '../server/handover.mjs';
import { Health } from '../server/health.mjs';
import { fakeAuthor } from '../test-support/fake-room.mjs';
import { connected, from, to as target } from '../test-support/moves.mjs';
import { openRequest, runRooms, start, withPaseo } from '../test-support/plugin.mjs';
import { ShimClient } from '../test-support/shim.mjs';
import { readRecord, stopBeforeRemoval, until } from '../test-support/storage.mjs';

// A wake whose turn failed before the agent did anything, as at a usage limit. It counts neither as told nor as
// reminded and comes again after a pause. The pauses are short here; the real ones are checked at the end.

const a = 'agent-a';
const file = root => path.join(root, 'bindings.json');
const saved = (root, agentId = a) => JSON.parse(readFileSync(file(root), 'utf8')).agents[agentId].connections[0];
const to = (paseo, agentId = a) => paseo.accepted.filter(item => item.agent === agentId);
const woken = (paseo, count = 1) => until(() => to(paseo).length >= count, `wake ${count}`);
const pauses = (...refusedPausesMs) => ({ wakeOptions: { refusedPausesMs, refusedSureMs: 60 } });
/** Notes when each wake of the agent went out. */
function times(paseo) {
  const at = [];
  paseo.onSend = async ({ agent }) => { if (agent === a) at.push(Date.now()); };
  return at;
}
async function withPauses(t, agent, ...values) {
  const context = await withPaseo(t, agent, pauses(...values));
  return { ...context, at: times(context.paseo) };
}
const limit = { kind: 'failed', error: { message: 'You have reached your usage limit', code: '429' } };
/** Paseo adds its own entry about the error, which looks like an answer but belongs to no turn. */
async function refuse(paseo, { outcome = limit, turnId = paseo.agent(a).turn ?? 'turn' } = {}) {
  const { timeline } = paseo.agent(a);
  timeline.push({ turnId: null, seqStart: timeline.length + 1, item: { type: 'assistant_message', text: '[System Error] the turn failed' } });
  await paseo.endTurn(a, 'error', { turnId, outcome });
  return Date.now();
}
/** Opens the agent's tools and reads. The turn shows the answer. */
async function read(t, paseo, root) {
  const { mcpServers } = await paseo.plugin.hooks['agent.open.before']({ request: openRequest(a) }, { paseo: paseo.api }), shim = new ShimClient(mcpServers['paseo-rooms']);
  stopBeforeRemoval(t, () => shim.close());
  await shim.open();
  const answer = await shim.call('ac_messages');
  paseo.record(a, answer);
  await until(() => readRecord(root, a, saved(root).connection_id).staged.length === 0, 'the confirmation');
  return answer.messages.map(message => message.text);
}
/** Paseo gives a turn that begins with a message from the queue an id of its own. */
function ownTurn(paseo) { const agent = paseo.agent(a); agent.turn = agent.timeline.at(-1).turnId = `turn ${agent.timeline.length}`; }
const waits = (root, count) => until(() => saved(root).refused?.count === count, `pause ${count}`);

/** A refused reminder of a message that the room has as confirmed, so that it stands only in the list of given messages. */
async function onlyInList(t, options, withUnread = false) {
  const context = await withPaseo(t, {}, options), { root, room, paseo, ids } = context, list = path.join(root, 'handover', `${ids[a]}.json`), row = () => readRecord(root, a, ids[a]);
  // With a second message it all happens in a turn of a person, so that both wakes wait in the queue.
  if (withUnread) await paseo.startTurn(a);
  room.post();
  await woken(paseo);
  if (!withUnread) await paseo.startTurn(a);
  const { mcpServers } = await paseo.plugin.hooks['agent.open.before']({ request: openRequest(a) }, { paseo: paseo.api }), shim = new ShimClient(mcpServers['paseo-rooms']);
  stopBeforeRemoval(t, () => shim.close());
  await shim.open();
  assert.equal((await shim.call('ac_messages')).messages.length, 1);
  await until(() => row().staged.length === 0, 'the confirmation');
  if (withUnread) {
    // The turn of its wake ends without a look at it, so one reminder is due for both.
    await until(() => saved(root).wake === null, 'the wake that is not needed any more');
    room.post('postMessage', 'two');
    await woken(paseo, 2);
    await until(() => saved(root).wake?.text === null, 'the second wake in the queue');
    await paseo.endTurn(a);
    ownTurn(paseo);
  }
  // The turn does not show the message, so the reminder comes.
  await paseo.endTurn(a);
  await woken(paseo, withUnread ? 3 : 2);
  await refuse(paseo);
  await waits(root, 1);
  return { ...context, list, row };
}
/** What `rooms status` says about the refusal. */
const sentence = async root => (await runRooms(root, ['status', a])).stdout.split('\n').find(line => line.includes('model or app refused')) ?? '';
/** As after seven days, when the plugin deletes a damaged list. */
function ageDamaged(list) {
  const at = new Date(Date.now() - 8 * 864e5), names = readdirSync(path.dirname(list)).filter(name => name.endsWith('.damaged'));
  for (const name of names) utimesSync(path.join(path.dirname(list), name), at, at);
  return names.length;
}
const notAsRoot = { skip: process.getuid?.() === 0 };

describe('a wake that the model refused', { concurrency: 4 }, () => {
test('it comes again after growing pauses until the agent works, and is no reminder and no fault', async t => {
  const { root, room, paseo, at } = await withPauses(t, {}, 300, 900, 5000);
  room.post('postMessage', 'one');
  await woken(paseo);
  const first = await refuse(paseo);
  await waits(root, 1);
  assert.deepEqual([saved(root).announced_seq, saved(root).reminded_seq ?? 0, saved(root).failed_seq ?? 0, saved(root).wake], [0, 0, 0, null]);
  assert.doesNotMatch((await runRooms(root, ['status', a])).stdout, /fault|not proven read after a reminder/);
  await woken(paseo, 2);
  const second = await refuse(paseo);
  await woken(paseo, 3);
  assert.ok(at[1] - first >= 300 && at[2] - second >= 900, `${at[1] - first} and ${at[2] - second} ms`);
  for (const { text } of to(paseo)) assert.match(text, /^\[Paseo Rooms\] 1 new message from "Person"/);
  assert.equal(new Set(to(paseo).map(item => item.id)).size, 3, 'each has its own id, or Paseo would drop it');
  assert.deepEqual(await read(t, paseo, root), ['one']);
  await paseo.endTurn(a);
  await until(() => saved(root).refused === undefined, 'the cleared count');

  // The next refusal begins with the first pause again.
  room.post('postMessage', 'two');
  await woken(paseo, 4);
  await refuse(paseo);
  await waits(root, 1);
  await woken(paseo, 5);
  assert.deepEqual(await read(t, paseo, root), ['two']);
  await paseo.endTurn(a);
  await delay(600);
  assert.equal(to(paseo).length, 5);
});

test('a refused reminder comes again as a reminder, and is a fault only after a turn that the agent had', async t => {
  const { root, room, paseo } = await withPauses(t, {}, 200, 200);
  room.post();
  await woken(paseo);
  await paseo.endTurn(a);
  await woken(paseo, 2);
  await refuse(paseo);
  await waits(root, 1);
  assert.deepEqual([saved(root).announced_seq, saved(root).reminded_seq, saved(root).failed_seq ?? 0], [1, 0, 0]);
  await woken(paseo, 3);
  for (const { text } of to(paseo).slice(1)) assert.match(text, /Reminder: 1 message/);
  await paseo.endTurn(a);
  await until(() => saved(root).failed_seq === 1, 'the fault');
  assert.equal(saved(root).refused, undefined);
  await delay(500);
  assert.equal(to(paseo).length, 3);
});

test('after the last pause it is a fault as today, and only a new message wakes the agent again', async t => {
  const { root, room, paseo, plugin } = await withPauses(t, {}, 100, 150);
  room.post();
  for (let count = 1; count <= 3; count++) { await woken(paseo, count); await refuse(paseo); }
  await until(() => saved(root).failed_seq === 1, 'the fault');
  assert.deepEqual([saved(root).announced_seq, saved(root).reminded_seq, saved(root).refused, saved(root).wake], [1, 1, undefined, null]);
  assert.match((await runRooms(root, ['status', a])).stdout, /not proven read after a reminder/);
  assert.ok(plugin.lines.some(line => line.includes('gives up after wakes=3')));
  await delay(600);
  assert.equal(to(paseo).length, 3, 'the tries have an end');
  room.post();
  await woken(paseo, 4);
  assert.match(to(paseo)[3].text, /\] 1 new message/);
  await refuse(paseo);
  await waits(root, 1);
});

// What is not surely a refusal goes on as in 0.7.1: one reminder, then a fault. These pass on 0.7.1 too.
const notRefused = {
  'a person\'s stop, or that of another program': paseo => refuse(paseo, { outcome: { kind: 'canceled', reason: 'interrupted' } }),
  'a stop that the app reports as an error': paseo => refuse(paseo, { outcome: { kind: 'failed', error: { message: 'Request was aborted.' } } }),
  'an app that another program ended': paseo => refuse(paseo, { outcome: { kind: 'failed', error: { message: 'Claude Code process terminated by signal SIGTERM' } } }),
  'a failure without any text': paseo => refuse(paseo, { outcome: { kind: 'failed', error: { message: '' } } }),
  'a stop that is followed by an error of the same turn': async paseo => {
    const { turn } = paseo.agent(a);
    await refuse(paseo, { outcome: { kind: 'canceled', reason: 'interrupted' } });
    await paseo.plugin.hooks['agent.turn.after']({ agent: { id: a }, turnId: turn, outcome: limit }, { paseo: paseo.api });
  },
  'a failure without the id of its turn': paseo => refuse(paseo, { turnId: null }),
  'a failure after a tool call': paseo => { paseo.record(a, {}, { tool: 'shell', server: 'other' }); return refuse(paseo); },
  'a failure after an answer': paseo => { paseo.chat(a); return refuse(paseo); },
  'a failure whose turn cannot be looked at': paseo => {
    let left = 2;
    paseo.onTimeline = async () => { if (left-- > 0) throw new Error('timeline unavailable'); };
    return refuse(paseo);
  },
};
for (const [name, end] of Object.entries(notRefused)) test(`${name}: as before, one reminder and then a fault`, async t => {
  const { root, room, paseo } = await withPauses(t, {}, 5000);
  room.post();
  await woken(paseo);
  await end(paseo);
  await woken(paseo, 2);
  assert.match(to(paseo)[1].text, /Reminder: 1 message/);
  assert.equal(saved(root).refused, undefined);
  await paseo.endTurn(a);
  await until(() => saved(root).failed_seq === 1, 'the fault');
  await delay(300);
  assert.equal(to(paseo).length, 2);
});

test('a wake that begins right after a stopped turn and fails: as before, the reminder', async t => {
  const { root, room, paseo } = await withPauses(t, { status: 'running', turn: 'the turn of a person' }, 5000);
  room.post();
  await woken(paseo);
  await until(() => saved(root).wake?.text === null, 'the accepted wake');
  await paseo.endTurn(a, 'idle', { outcome: { kind: 'canceled', reason: 'interrupted' } });
  ownTurn(paseo);
  await paseo.startTurn(a, paseo.agent(a).turn);
  await refuse(paseo);
  await woken(paseo, 2);
  assert.match(to(paseo)[1].text, /Reminder: 1 message/);
  assert.equal(saved(root).refused, undefined);
});

test('new messages in the pause make no further tries and are in the next wake', async t => {
  const { root, room, paseo, at } = await withPauses(t, {}, 1500, 5000);
  room.post('postMessage', 'one');
  await woken(paseo);
  const ended = await refuse(paseo);
  await waits(root, 1);
  for (let count = 2; count <= 6; count++) { room.post('postMessage', `message ${count}`); await delay(100); }
  await delay(300);
  assert.equal(to(paseo).length, 1);
  await woken(paseo, 2);
  assert.ok(at[1] >= ended + 1500);
  assert.match(to(paseo)[1].text, /\] 6 new messages/);
  assert.equal((await read(t, paseo, root)).length, 6);
  await paseo.endTurn(a);
  await delay(300);
  assert.equal(to(paseo).length, 2);
});

test('a turn that the agent finishes ends the pause at once', async t => {
  const { root, room, paseo } = await withPauses(t, {}, 60000);
  room.post();
  await woken(paseo);
  await refuse(paseo);
  await waits(root, 1);
  await paseo.startTurn(a);
  paseo.chat(a);
  await delay(300);
  assert.equal(to(paseo).length, 1, 'not in the running turn');
  await paseo.endTurn(a);
  await woken(paseo, 2);
  assert.match(to(paseo)[1].text, /\] 1 new message/);
  assert.equal(saved(root).refused, undefined);
});

test('a stop in the pause does not end it', async t => {
  const { root, room, paseo } = await withPauses(t, {}, 60000);
  room.post();
  await woken(paseo);
  await refuse(paseo);
  await waits(root, 1);
  const { refused } = saved(root);
  await paseo.startTurn(a);
  await paseo.endTurn(a, 'idle', { outcome: { kind: 'canceled', reason: 'interrupted' } });
  await delay(400);
  assert.equal(to(paseo).length, 1);
  assert.deepEqual(saved(root).refused, refused);
});

test('an agent that reads by itself in the pause gets no second wake', async t => {
  const { root, room, paseo } = await withPauses(t, {}, 1500);
  room.post('postMessage', 'one');
  await woken(paseo);
  await refuse(paseo);
  await waits(root, 1);
  await paseo.startTurn(a);
  assert.deepEqual(await read(t, paseo, root), ['one']);
  await until(() => saved(root).refused === undefined, 'the cleared count');
  await paseo.endTurn(a);
  await delay(1700);
  assert.equal(to(paseo).length, 1);
});

test('what it read by itself in a turn that was stopped is not proven, and gets the one reminder as before', async t => {
  const { root, room, paseo } = await withPauses(t, {}, 60000);
  room.post('postMessage', 'one');
  await woken(paseo);
  await refuse(paseo);
  await waits(root, 1);
  await paseo.startTurn(a);
  assert.deepEqual(await read(t, paseo, root), ['one']);
  await paseo.endTurn(a, 'idle', { outcome: { kind: 'canceled', reason: 'interrupted' } });
  await woken(paseo, 2);
  assert.match(to(paseo)[1].text, /Reminder: 1 message/);
  assert.equal(saved(root).refused, undefined);
});

for (const viaCli of [false, true]) test(`a restart in the pause keeps it${viaCli ? ', also for a wake through the CLI' : ''}`, async t => {
  const { root, room, plugin, paseo } = await withPauses(t, {}, 3000, 5000);
  room.post();
  await woken(paseo);
  const ended = await refuse(paseo);
  await waits(root, 1);
  await plugin.cleanup();
  const options = pauses(3000, 5000);
  if (viaCli) { Object.assign(options.wakeOptions, { cli: paseo.cli }); paseo.agent(a).status = 'closed'; }
  paseo.plugin = start(t, root, room, options);
  if (!viaCli) await paseo.endTurn('other');
  await delay(1000);
  assert.equal(to(paseo).length, 1);
  await woken(paseo, 2);
  assert.ok(Date.now() >= ended + 3000);
  assert.equal(Boolean(to(paseo)[1].cli), viaCli);
  assert.match(to(paseo)[1].text, /\] 1 new message/);
});

test('a wake that waited behind a busy turn and is then refused comes again', async t => {
  const { root, room, paseo } = await withPauses(t, { status: 'running' }, 200);
  room.post('postMessage', 'one');
  await woken(paseo);
  await until(() => saved(root).wake?.text === null, 'the accepted wake');
  await paseo.endTurn(a);
  await until(() => saved(root).wake === null, 'the look after the busy turn');
  await refuse(paseo);
  await woken(paseo, 2);
  assert.match(to(paseo)[1].text, /\] 1 new message/);
  assert.deepEqual(await read(t, paseo, root), ['one']);
  await paseo.endTurn(a);
  await delay(400);
  assert.equal(to(paseo).length, 2);
});

for (const isLost of [false, true]) test(`a refusal that comes before Paseo has confirmed the wake${isLost ? ', and the confirmation is lost' : ''}`, async t => {
  const { root, room, paseo } = await withPauses(t, {}, 300, 5000);
  paseo.onSent = async ({ agent }) => {
    if (agent !== a || to(paseo).length > 1) return;
    await refuse(paseo);
    if (isLost) throw new Error('connection lost');
  };
  room.post('postMessage', 'one');
  await waits(root, 1);
  assert.equal(to(paseo).length, 1, 'no reminder');
  await woken(paseo, 2);
  assert.match(to(paseo)[1].text, /\] 1 new message/);
  assert.deepEqual(await read(t, paseo, root), ['one']);
  await paseo.endTurn(a);
  await delay(300);
  assert.deepEqual([to(paseo).length, saved(root).refused], [2, undefined]);
});

test('a second wake that is already in the queue stands for the refused one', async t => {
  const { root, room, paseo } = await withPauses(t, { status: 'running' }, 5000, 300);
  room.post('postMessage', 'one');
  await woken(paseo);
  await until(() => saved(root).wake?.text === null, 'the accepted wake');
  await paseo.endTurn(a);
  ownTurn(paseo);
  await until(() => saved(root).wake === null, 'the look after the busy turn');
  room.post('postMessage', 'two');
  await woken(paseo, 2);
  await until(() => saved(root).wake?.text === null, 'the second wake in the queue');
  // The first is refused, and the queue starts the second at once. It is refused too, so both messages count as new.
  await refuse(paseo);
  ownTurn(paseo);
  await waits(root, 1);
  assert.deepEqual([saved(root).wake.from, to(paseo).length], [0, 2]);
  await refuse(paseo);
  await woken(paseo, 3);
  assert.match(to(paseo)[2].text, /\] 2 new messages/);
  assert.deepEqual(await read(t, paseo, root), ['one', 'two']);
  await paseo.endTurn(a);
  await delay(300);
  assert.deepEqual([to(paseo).length, saved(root).refused], [3, undefined]);
});

test('a failure while the daemon ends counts as before', async t => {
  const { root, room, plugin, paseo } = await withPaseo(t, {}, { wakeOptions: { refusedPausesMs: [60000], refusedSureMs: 2000 } });
  room.post();
  await woken(paseo);
  await refuse(paseo);
  await delay(300);
  await plugin.cleanup();
  assert.deepEqual([saved(root).announced_seq, saved(root).refused], [1, undefined]);
  paseo.plugin = start(t, root, room);
  await paseo.endTurn('other');
  await woken(paseo, 2);
  assert.match(to(paseo)[1].text, /Reminder: 1 message/);
});

test('with a pause before a wake the refused wake comes again without that pause', async t => {
  const { root, room, paseo, at } = await withPauses(t, {}, 200);
  assert.equal((await runRooms(root, ['wake-delay', a, '2'])).code, 0);
  room.post();
  await woken(paseo);
  const ended = await refuse(paseo);
  await woken(paseo, 2);
  assert.ok(at[1] - ended < 1500, `${at[1] - ended} ms`);
});

// After a restart, and after a longer setting, that pause would count anew for a message that has waited long enough.
for (const isRestart of [true, false]) test(`a refused wake waits for its own pause only, also after ${isRestart ? 'a restart' : 'the pause before a wake was set longer'}`, async t => {
  const { root, room, paseo, plugin, at } = await withPauses(t, {}, 500);
  const setDelay = async () => assert.equal((await runRooms(root, ['wake-delay', a, '4'])).code, 0);
  room.post();
  await woken(paseo);
  if (isRestart) await setDelay();
  const ended = await refuse(paseo);
  await waits(root, 1);
  if (isRestart) {
    await plugin.cleanup();
    paseo.plugin = start(t, root, room, pauses(500));
    await paseo.endTurn('other');
  } else await setDelay();
  await woken(paseo, 2);
  assert.ok(at[1] - ended >= 500 && at[1] - ended < 2500, `${at[1] - ended} ms`);
});

test('when nothing waits any more, the refusal is over too', async t => {
  const { root, room, paseo, plugin } = await withPauses(t, {}, 60000);
  const id = room.post();
  await woken(paseo);
  await refuse(paseo);
  await waits(root, 1);
  // The room does not give the message any more. The next process finds that out when it asks for the author.
  await plugin.cleanup();
  room.gone.add(id);
  paseo.plugin = start(t, root, room, pauses(60000));
  await paseo.endTurn('other');
  await until(() => saved(root).refused === undefined, 'the end of the refusal');
  assert.doesNotMatch((await runRooms(root, ['status', a])).stdout, /refused|next try/);
  assert.equal(to(paseo).length, 1);
});

// The message is only in the list of given ones here, so a list taken for empty would end the refusal.
for (const isDamaged of [false, true]) test(`a list of given messages that ${isDamaged ? 'was damaged' : 'cannot be read'} does not end a refusal`, notAsRoot, async t => {
  const { root, room, paseo, list, row } = await onlyInList(t, pauses(60000));
  /** An own message makes the plugin look at the agent, and nothing else waits because of it. */
  const look = async () => {
    const seq = room.lastSeq + 1;
    room.post('postMessage', 'Mine', { author: fakeAuthor(row().agent_id, a) });
    await until(() => row().cursor >= seq, `event ${seq}`);
    await delay(400);
  };
  const before = readFileSync(list, 'utf8');
  if (isDamaged) writeFileSync(list, before.slice(0, -5)); else chmodSync(list, 0);
  await look();
  assert.equal(saved(root).refused?.count, 1);
  if (!isDamaged) {
    chmodSync(list, 0o600);
    await look();
    assert.equal(saved(root).refused?.count, 1, 'the message waits still');
    writeFileSync(list, JSON.stringify({ version: 1, messages: [] }));
  } else assert.equal(ageDamaged(list), 1);
  room.post('postMessage', 'Mine', { author: fakeAuthor(row().agent_id, a) });
  await until(() => saved(root).refused === undefined, 'the end of the refusal');
  assert.equal(to(paseo).length, 2);
});

test('a message that stands only in a list that cannot be read gets its try once the list can be read', notAsRoot, async t => {
  const { root, paseo, list } = await onlyInList(t, pauses(300, 60000));
  chmodSync(list, 0);
  // The pause ends meanwhile. Nothing else happens in the room, and nobody restarts or repairs anything but the list.
  await delay(900);
  assert.deepEqual([to(paseo).length, saved(root).refused?.count], [2, 1], 'no wake because of the list, and the refusal stays');
  chmodSync(list, 0o600);
  await woken(paseo, 3);
  assert.match(to(paseo)[2].text, /Reminder: 1 message/);
  await delay(300);
  assert.equal(to(paseo).length, 3, 'one try');
  await refuse(paseo);
  await waits(root, 2);
});

test('a reminder waits for a list that cannot be read, so that what stands only there does not lose its try', notAsRoot, async t => {
  const { root, paseo, list } = await onlyInList(t, pauses(300, 60000), true);
  assert.match(to(paseo)[2].text, /Reminder: 2 messages/);
  chmodSync(list, 0);
  await delay(900);
  assert.equal(to(paseo).length, 3, 'no reminder of the unread one alone');
  assert.match(await sentence(root), /No try comes before the list of given messages can be read again\./);
  chmodSync(list, 0o600);
  await woken(paseo, 4);
  assert.match(to(paseo)[3].text, /Reminder: 2 messages/);
});

test('news wakes the agent although the list cannot be read, and what stands there gets its try later', notAsRoot, async t => {
  const { root, room, paseo, list } = await onlyInList(t, pauses(300, 60000));
  chmodSync(list, 0);
  await delay(600);
  room.post('postMessage', 'two');
  await woken(paseo, 3);
  assert.match(to(paseo)[2].text, /^\[Paseo Rooms\] 1 new message from "Person"/);
  await refuse(paseo);
  await waits(root, 2);
  assert.match(await sentence(root), /The next try comes in 1 minute/);
});

test('while the list cannot be read, no try is said to be due', notAsRoot, async t => {
  const { root, list } = await onlyInList(t, pauses(300, 60000));
  chmodSync(list, 0);
  await delay(900);
  assert.doesNotMatch(await sentence(root), /next try is due|next try comes in/);
  assert.match(await sentence(root), /refused the last wake.*No try comes before the list of given messages can be read again\./);
});

test('after a damaged list no try is said to come, and that its messages are not known', async t => {
  const { root, paseo, list } = await onlyInList(t, pauses(300, 60000));
  writeFileSync(list, readFileSync(list, 'utf8').slice(0, -5));
  await delay(900);
  assert.deepEqual([to(paseo).length, saved(root).refused?.count], [2, 1]);
  assert.doesNotMatch(await sentence(root), /next try|so its room messages still wait/);
  assert.match(await sentence(root), /refused the last wake\. A list of given messages was damaged, so it is not known which of them still wait/);
});

// 0.7.1 keeps the field and ignores it, so it wakes the agent and leaves the old count standing.
for (const isReminder of [false, true]) test(`a refusal from before ${isReminder ? 'a reminder' : 'a wake'} of 0.7.1 is over at the next start`, async t => {
  const { root, room, paseo, plugin } = await withPauses(t, {}, 60000);
  room.post();
  await woken(paseo);
  if (isReminder) { await paseo.endTurn(a); await woken(paseo, 2); }
  const count = to(paseo).length;
  await refuse(paseo);
  await waits(root, 1);
  await plugin.cleanup();
  const all = JSON.parse(readFileSync(file(root), 'utf8')), [connection] = all.agents[a].connections;
  Object.assign(connection, { announced_seq: 1, ...(isReminder && { reminded_seq: 1 }), wakes: connection.wakes + 1 });
  writeFileSync(file(root), JSON.stringify(all));
  paseo.plugin = start(t, root, room, pauses(60000));
  // Before the first hook, so nothing else can have ended it.
  await until(() => saved(root).refused === undefined, 'the end of the old refusal');
  await paseo.endTurn('other');
  // The message is unread still, so it goes on as if the refusal had never been.
  if (!isReminder) await woken(paseo, count + 1);
  assert.doesNotMatch((await runRooms(root, ['status', a])).stdout, /refused/);
});

test('a restart while the next try is with the agent keeps the count', async t => {
  const { root, room, paseo, plugin } = await withPauses(t, {}, 100, 60000);
  room.post();
  await woken(paseo);
  await refuse(paseo);
  await woken(paseo, 2);
  await until(() => saved(root).wake?.text === null, 'the accepted wake');
  await plugin.cleanup();
  paseo.plugin = start(t, root, room, pauses(100, 60000));
  await paseo.endTurn('other');
  await refuse(paseo);
  await waits(root, 2);
});

test('rooms move in the pause: the new agent is woken at once', async t => {
  const { root, room, paseo, move } = await connected(t);
  room.post();
  await until(() => to(paseo, from).length === 1, 'the wake');
  const { timeline, turn } = paseo.agent(from);
  timeline.push({ turnId: null, seqStart: timeline.length + 1, item: { type: 'assistant_message', text: '[System Error] x' } });
  await paseo.endTurn(from, 'error', { turnId: turn, outcome: limit });
  await until(() => saved(root, from).refused?.count === 1, 'the pause');
  assert.equal((await move()).code, 0);
  await until(() => to(paseo, target).length === 1, 'the wake of the new agent');
  assert.equal(saved(root, target).refused, undefined);
  assert.equal(to(paseo, from).length, 1);
});

test('a bindings file with a damaged count is refused', async t => {
  const { root, room, plugin } = await withPaseo(t);
  await plugin.cleanup();
  for (const refused of [1, {}, { count: 0, at: 1 }, { count: 1 }, { count: 1, at: 'x' }, { count: 1.5, at: 1 }]) {
    const all = JSON.parse(readFileSync(file(root), 'utf8'));
    Object.assign(all.agents[a].connections[0], { refused });
    writeFileSync(file(root), JSON.stringify(all));
    assert.throws(() => start(t, root, room), /invalid_bindings/, JSON.stringify(refused));
  }
});

test('the real pauses never get shorter, have an end, and outlast a limit of a day', async () => {
  const { mayBeRefused, REFUSED_PAUSES_MS } = await import('../server/refused.mjs'), minutes = REFUSED_PAUSES_MS.map(value => value / 60000);
  assert.deepEqual(minutes, [1, 5, 15, 30, 60, ...Array(12).fill(120)]);
  assert.ok(minutes.reduce((sum, value) => sum + value) > 24 * 60);
  const failed = (message, code) => mayBeRefused('turn', { kind: 'failed', error: { message, code } });
  for (const [message, code] of [['Rate limit reached', '429'], ['Overloaded', undefined], ['', '429'], ['usage limit reached, please sign in again', undefined], ['stop_reason: refusal', undefined], ['Claude Code process exited with code 1', undefined]]) assert.equal(failed(message, code), true, message);
  for (const [message, code] of [['The operation was aborted', undefined], ['Turn cancelled by the user', undefined], ['x', -32800], ['x', 'ABORT_ERR'], ['Interrupted', undefined], ['stopped by the user', undefined],
    ['Process terminated', undefined], ['killed', undefined], ['kill', undefined], ['SIGTERM', undefined], ['x', 'SIGKILL'], ['Codex app-server exited with code null and signal SIGINT', undefined], ['Stop', undefined],
    ['Claude Code process exited with code 143', undefined], ['', undefined], [' ', undefined], [undefined, undefined]]) assert.equal(failed(message, code), false, message);
  for (const outcome of [undefined, { kind: 'failed' }, { kind: 'completed' }, { kind: 'canceled' }]) assert.equal(mayBeRefused('turn', outcome), false);
});
});

// Not beside the others: it changes the clock of this process.
test('a clock that is set back while a refusal is confirmed does not hold the next try up', async t => {
  const { root, room, paseo } = await withPaseo(t, {}, { wakeOptions: { refusedPausesMs: [200, 60000], refusedSureMs: 500 } });
  room.post();
  await woken(paseo);
  await refuse(paseo);
  const now = Date.now;
  t.mock.method(Date, 'now', () => now() - 3600000);
  await waits(root, 1);
  assert.ok(saved(root).refused.since <= Date.now());
  await woken(paseo, 2);
});

// Not beside the others: the regular check of the plugin comes every second here.
test('in a quiet room the regular check ends a refusal once a damaged list is older than seven days', async t => {
  const { tickSeconds } = Health;
  Health.tickSeconds = 1;
  t.after(() => { Health.tickSeconds = tickSeconds; });
  const { root, paseo, list } = await onlyInList(t, { wakeOptions: { ...pauses(300, 60000).wakeOptions, lookEvery: 1 } });
  writeFileSync(list, readFileSync(list, 'utf8').slice(0, -5));
  await delay(2500);
  assert.equal(saved(root).refused?.count, 1, 'not before');
  assert.equal(ageDamaged(list), 1);
  await until(() => saved(root).refused === undefined, 'the end of the refusal');
  assert.equal(to(paseo).length, 2);
});

// Not beside the others: it counts the looks.
test('the looks at a list that cannot be read get rarer, and none comes in the pause', notAsRoot, async t => {
  const { list, ids } = await onlyInList(t, { wakeOptions: { ...pauses(700, 60000).wakeOptions, retryMs: [100, 400] } });
  const { repeating } = Handover.prototype, at = [];
  chmodSync(list, 0);
  t.mock.method(Handover.prototype, 'repeating', function (agentId, connectionId) { if (connectionId === ids[a]) at.push(Date.now()); return repeating.call(this, agentId, connectionId); });
  await delay(2700);
  // Several looks belong to one pass.
  const passes = at.filter((time, index) => index === 0 || time - at[index - 1] > 50), gaps = passes.slice(1).map((time, index) => time - passes[index]);
  assert.ok(passes.length >= 4 && passes.length <= 9, `${gaps}`);
  assert.ok(gaps.at(-1) >= 380, `${gaps}`);
});
