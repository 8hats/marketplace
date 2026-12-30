import assert from 'node:assert/strict';
import { chmodSync, existsSync, readdirSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Handover, MAX_AGE_MS } from '../server/handover.mjs';
import { Bindings, prepareStorage } from '../server/storage.mjs';
import { fakeAuthor } from '../test-support/fake-room.mjs';
import { openRequest, runRooms, start, withPaseo } from '../test-support/plugin.mjs';
import { loseAnswer, ShimClient } from '../test-support/shim.mjs';
import { readRecord, scratch, stopBeforeRemoval, until } from '../test-support/storage.mjs';

const a = 'agent-a';
const file = (root, ids) => path.join(root, 'handover', `${ids[a]}.json`);
const kept = ({ root, ids }) => (existsSync(file(root, ids)) ? JSON.parse(readFileSync(file(root, ids), 'utf8')).messages : []);
const keptIds = context => kept(context).map(item => item.id);
const acked = (room, id) => room.acknowledged.some(item => item.agent === a && item.message === id);
/** What the agent saw: each text, with a mark for a repeat. */
const seen = answer => answer.messages.map(message => `${message.repeat ? 'repeat: ' : ''}${message.text ?? message.code}`);
const staged = ({ root, ids }) => readRecord(root, a, ids[a]).staged.map(event => event.resource.id);

/** `agent-a` in a running turn, with its room tools open. */
async function inTurn(t, options) {
  const context = await withPaseo(t, {}, options), { paseo } = context;
  const { mcpServers } = await paseo.plugin.hooks['agent.open.before']({ request: openRequest(a) }, { paseo: paseo.api });
  context.settings = mcpServers['paseo-rooms'];
  context.shim = new ShimClient(context.settings);
  stopBeforeRemoval(t, () => context.shim.close());
  await context.shim.open();
  await paseo.startTurn(a);
  return context;
}
/**
 * Waits until the connector has everything that was posted. Its record is on disk a moment before it uses
 * it. It has done so when it asks for later events.
 */
async function polled({ room }) {
  await until(() => room.requests.findLast(request => request.agent === a && request.route === '/events')?.after === room.lastSeq, 'the next poll');
}
/** Posts messages and waits until the agent can read them. */
async function arrive(context, ...texts) {
  const ids = texts.map(text => context.room.post('postMessage', text));
  await polled(context);
  return ids;
}
/** Calls the tool and waits until the room has the confirmation of what came for the first time. */
async function read(context, args) {
  const answer = await context.shim.call('ac_messages', args);
  await until(() => answer.messages.every(message => !staged(context).includes(message.wire_id)), 'the confirmation');
  return answer;
}
async function restart(t, context, options) {
  await context.plugin.cleanup();
  const { root, room, paseo } = context;
  context.plugin = paseo.plugin = start(t, root, room, options);
  await until(() => context.plugin.lines.some(line => line.startsWith('started')), 'the start');
}
const handedOver = context => until(() => kept(context).length === 0, 'the handover');
/** Longer than the check at the end of a turn, for what must not happen. */
const quiet = () => delay(150);

// Saved before the room hears of it, cleared only by proof.

test('a message is saved before the room gets the confirmation, and cleared by its completed turn', async t => {
  const context = await inTurn(t), { room, paseo, shim, root, ids } = context, [id] = await arrive(context, 'secret text');
  let atConfirmation;
  room.onAcknowledge = async agent => { if (agent === a) atConfirmation ??= keptIds(context); };
  const answer = await read(context);
  assert.deepEqual(seen(answer), ['secret text']);
  assert.deepEqual(atConfirmation, [id]);
  assert.ok(acked(room, id));
  // No text on disk, and nobody else can read the file.
  assert.ok(!readFileSync(file(root, ids), 'utf8').includes('secret text'));
  assert.equal(statSync(file(root, ids)).mode & 0o777, 0o600);
  paseo.record(a, answer);
  await quiet();
  assert.deepEqual(keptIds(context), [id], 'the turn still runs');
  await paseo.endTurn(a);
  await handedOver(context);
  await restart(t, context);
  assert.deepEqual(seen(await shim.call('ac_messages')), []);
});

const other = { text: 'other text' };
for (const [what, finish] of [
  ['was cancelled', async ({ paseo }, answer) => { paseo.record(a, answer); await paseo.endTurn(a, 'idle', { outcome: { kind: 'canceled', reason: 'user' } }); }],
  ['failed', async ({ paseo }, answer) => { paseo.record(a, answer); await paseo.endTurn(a, 'idle', { outcome: { kind: 'failed', error: { message: 'x' } } }); }],
  ['has no id', async ({ paseo }, answer) => { paseo.record(a, answer); await paseo.endTurn(a, 'idle', { turnId: null }); }],
  ['has no id, like the entry', async ({ paseo }, answer) => { paseo.record(a, answer, { turnId: null }); await paseo.endTurn(a, 'idle', { turnId: null }); }],
  ['has no body', async ({ paseo }) => { paseo.chat(a, 3); await paseo.endTurn(a); }],
  ['has another text for the id', async ({ paseo }, answer) => { paseo.record(a, { messages: answer.messages.map(message => ({ ...message, ...other, body: other.text })) }); await paseo.endTurn(a); }],
  ['has the body cut off', async ({ paseo }, answer) => { paseo.record(a, null, { detail: { type: 'plain_text', text: `${JSON.stringify(answer).slice(0, 60)}…[truncated 1 KB]` } }); await paseo.endTurn(a); }],
  ['has a failed call', async ({ paseo }, answer) => { paseo.record(a, answer, { status: 'failed' }); await paseo.endTurn(a); }],
  ['has the body only from another tool', async ({ paseo }, answer) => { paseo.record(a, answer, { server: 'another' }); await paseo.endTurn(a); }],
  ['is another one than the entry\'s', async ({ paseo }, answer) => { paseo.record(a, answer, { turnId: 'another' }); await paseo.endTurn(a); }],
  ['has a timeline that cannot be read', async ({ paseo }, answer) => { paseo.record(a, answer); paseo.onTimeline = async () => { throw new Error('secret detail'); }; await paseo.endTurn(a); await quiet(); paseo.onTimeline = async () => {}; }],
]) {
  test(`a turn that ${what} keeps the message across a restart, and it is repeated`, async t => {
    const context = await inTurn(t), { room, paseo } = context, [id] = await arrive(context, 'one');
    await finish(context, await read(context));
    await quiet();
    assert.deepEqual(keptIds(context), [id]);
    assert.ok(acked(room, id), 'the room will not send it again');
    await restart(t, context);
    // An unrelated turn and an unrelated event clear nothing.
    await paseo.startTurn(a);
    paseo.chat(a);
    await paseo.endTurn(a);
    room.post('shareFile', 'a file', { resource: 'attachment' });
    await quiet();
    assert.deepEqual(keptIds(context), [id]);
    assert.ok(!context.plugin.lines.join('\n').includes('secret detail'));

    await paseo.startTurn(a);
    await arrive(context, 'two');
    const answer = await read(context);
    assert.deepEqual(seen(answer), ['two', 'repeat: one']);
    assert.deepEqual([answer.messages[1].wire_id, answer.messages[1].body, answer.messages[1].from], [id, 'one', fakeAuthor('person-1', 'Person')]);
    paseo.record(a, answer);
    await paseo.endTurn(a);
    await handedOver(context);
  });
}

test('a plugin that ends after the confirmation repeats the message, also in the same turn', async t => {
  const context = await inTurn(t), [id] = await arrive(context, 'one');
  await read(context);
  await restart(t, context);
  assert.ok(!staged(context).includes(id), 'the connector no longer has it');
  assert.deepEqual(seen(await read(context)), ['repeat: one']);
});

test('a turn that ends in the next plugin process clears what the last one gave', async t => {
  const context = await inTurn(t), { paseo, shim } = context;
  await arrive(context, 'one');
  paseo.record(a, await read(context));
  await restart(t, context);
  await paseo.endTurn(a);
  await handedOver(context);
  assert.deepEqual(seen(await shim.call('ac_messages')), []);
});

test('a lost answer is given once by the next call, marked as a repeat', async t => {
  const context = await inTurn(t), { room, settings } = context, [id] = await arrive(context, 'one');
  await loseAnswer(settings, { name: 'ac_messages' });
  assert.deepEqual(keptIds(context), [id]);
  assert.ok(!acked(room, id));
  assert.deepEqual(seen(await read(context)), ['repeat: one']);
  assert.deepEqual(keptIds(context), [id]);
});

test('a repeated message says whose words it holds, as the first time', async t => {
  const context = await inTurn(t), { room, paseo } = context;
  await arrive(context, 'one');
  room.post('postMessage', 'notice', { author: { kind: 'room', id: 'room-1' } });
  await polled(context);
  const marks = answer => answer.messages.map(message => [message.text, message.from_another_participant]);
  const first = await read(context);
  assert.deepEqual(marks(first), [['one', true], ['notice', false]]);
  await paseo.endTurn(a);
  await paseo.startTurn(a);
  const again = await read(context);
  assert.deepEqual([seen(again), marks(again)], [['repeat: one', 'repeat: notice'], marks(first)]);
  assert.equal(again.room_content_notice, first.room_content_notice);
});

test('a repeated message keeps the mark of the connector, whatever fields name the sender', async t => {
  const context = await inTurn(t), { room, paseo } = context, person = { id: 'person-1', kind: 'human' };
  // The agent's own messages are not repeated, so none is here.
  const cases = { notice: { author: { id: 'system:room', kind: 'room' }, recorded_by: person }, nobody: {}, nothing: { author: null }, 'no id': { author: { kind: 'human', name: 'No id' } } };
  for (const [text, senders] of Object.entries(cases)) room.post('postMessage', text, { senders });
  await polled(context);
  const marks = answer => answer.messages.map(message => [message.text, message.from_another_participant]), first = await read(context);
  assert.deepEqual(marks(first), Object.keys(cases).map(text => [text, true]));
  await paseo.endTurn(a);
  await paseo.startTurn(a);
  const again = await read(context);
  assert.deepEqual([seen(again), marks(again)], [Object.keys(cases).map(text => `repeat: ${text}`), marks(first)]);
});

test('a lost answer with a repeat is given again in the same turn', async t => {
  const context = await inTurn(t), { paseo, settings, shim } = context, [id] = await arrive(context, 'one');
  await read(context);
  await paseo.endTurn(a);
  await paseo.startTurn(a);
  await loseAnswer(settings, { name: 'ac_messages' });
  assert.deepEqual(keptIds(context), [id]);
  assert.deepEqual(seen(await shim.call('ac_messages')), ['repeat: one']);
});

test('a message whose id cannot be saved is held back, and rooms status says so', async t => {
  const context = await inTurn(t), { root, room, shim, plugin, ids } = context, folder = path.join(root, 'handover');
  const [id] = await arrive(context, 'one');
  chmodSync(folder, 0o500);
  stopBeforeRemoval(t, () => chmodSync(folder, 0o700));
  for (let call = 0; call < 2; call++) {
    const answer = await shim.call('ac_messages');
    assert.deepEqual([seen(answer), answer.remaining], [[], 1]);
    assert.match(answer.note, /held back/);
  }
  await quiet();
  assert.ok(!acked(room, id));
  assert.ok(plugin.lines.some(line => line.includes('could not save')));
  assert.match((await runRooms(root, ['status', a])).stdout, /messages are held back, because the list of given messages cannot be saved \(EACCES\)/);
  chmodSync(folder, 0o700);
  assert.deepEqual(seen(await read(context)), ['one']);
  assert.ok(acked(room, id));
  assert.deepEqual(keptIds(context), [id]);
  assert.ok(!(await runRooms(root, ['status', a])).stdout.includes('held back'));
  // The same when the list cannot be read.
  chmodSync(file(root, ids), 0o000);
  await arrive(context, 'two');
  assert.deepEqual(seen(await shim.call('ac_messages')), []);
  assert.match((await runRooms(root, ['status', a])).stdout, /held back/);
  chmodSync(file(root, ids), 0o600);
  assert.deepEqual(seen(await read(context)), ['two']);
});

// Which turn a message belongs to.

test('a newer turn that has already started does not hide the turn of the message', async t => {
  const context = await inTurn(t), { paseo } = context;
  await arrive(context, 'one');
  paseo.record(a, await read(context));
  const { turn } = paseo.agent(a);
  await paseo.startTurn(a);
  // More than one page of entries, in several turns.
  for (const newer of ['t1', 't2', 't3']) paseo.chat(a, 40, newer);
  await paseo.endTurn(a, 'running', { turnId: turn });
  await handedOver(context);
});

test('nothing is repeated inside the turn that got it, also when the turn before ends late', async t => {
  const context = await inTurn(t), { paseo, shim } = context, { turn: before } = paseo.agent(a);
  const now = await paseo.startTurn(a);
  await arrive(context, 'one');
  await read(context);
  assert.deepEqual(seen(await shim.call('ac_messages')), []);
  await paseo.endTurn(a, 'running', { turnId: before });
  await quiet();
  assert.deepEqual(seen(await shim.call('ac_messages')), []);
  await paseo.endTurn(a, 'idle', { turnId: now });
  await paseo.startTurn(a);
  assert.deepEqual(seen(await shim.call('ac_messages')), ['repeat: one']);
});

test('a turn that ends without an id does not repeat messages inside the newer turn', async t => {
  const context = await inTurn(t), { paseo, shim } = context;
  await paseo.startTurn(a);
  await arrive(context, 'one');
  await read(context);
  await paseo.endTurn(a, 'running', { turnId: null });
  assert.deepEqual(seen(await shim.call('ac_messages')), []);
});

test('a call right after the end of a turn waits for the check of that turn', async t => {
  const context = await inTurn(t), { paseo, shim } = context, asked = Promise.withResolvers(), go = Promise.withResolvers();
  await arrive(context, 'one');
  paseo.record(a, await read(context));
  paseo.onTimeline = async () => { asked.resolve(); await go.promise; };
  await paseo.endTurn(a);
  await asked.promise;
  await paseo.startTurn(a);
  const answer = shim.call('ac_messages');
  await delay(50);
  go.resolve();
  assert.deepEqual(seen(await answer), []);
});

test('the end of another agent\'s turn changes nothing, and a turn without messages reads no timeline', async t => {
  const context = await inTurn(t), { paseo } = context;
  await paseo.endTurn(a);
  await quiet();
  assert.equal(paseo.timelineReads, 0);
  const turn = await paseo.startTurn(a), [id] = await arrive(context, 'one');
  paseo.record(a, await read(context));
  await paseo.endTurn('agent-b', 'idle', { turnId: turn });
  await quiet();
  assert.deepEqual(keptIds(context), [id]);
});

test('an agent\'s own messages are not kept', async t => {
  const context = await inTurn(t), { root, room, ids } = context, author = { id: readRecord(root, a, ids[a]).agent_id, name: a };
  room.post('postMessage', 'mine', { author });
  await polled(context);
  assert.deepEqual(seen(await read(context)), ['mine']);
  assert.deepEqual(keptIds(context), []);
});

// Bodies that the room does not give.

test('a message whose body is gone is flagged, not cleared, and given once it can be read', async t => {
  const context = await inTurn(t), { root, room, paseo, shim } = context, [id] = await arrive(context, 'one');
  room.gone.add(id);
  const answer = await shim.call('ac_messages');
  assert.deepEqual(seen(answer), ['not_found']);
  await until(() => acked(room, id), 'the confirmation of the connector');
  paseo.record(a, answer);
  await paseo.endTurn(a);
  await quiet();
  assert.deepEqual(kept(context).map(item => [item.id, item.unavailable]), [[id, 'not_found']]);
  assert.match((await runRooms(root, ['status', a])).stdout, /content not received: 1/);
  await restart(t, context);
  await paseo.startTurn(a);
  assert.deepEqual(seen(await shim.call('ac_messages')), [], 'the agent is not told again');
  await paseo.endTurn(a);
  assert.deepEqual(keptIds(context), [id]);

  room.gone.delete(id);
  await paseo.startTurn(a);
  const later = await shim.call('ac_messages');
  assert.deepEqual(seen(later), ['repeat: one']);
  paseo.record(a, later);
  await paseo.endTurn(a);
  await handedOver(context);
  assert.ok(!(await runRooms(root, ['status', a])).stdout.includes('not received'));
});

test('a repeat that cannot be fetched now is tried again by a later call', async t => {
  const context = await inTurn(t), { room, paseo, shim } = context, [id] = await arrive(context, 'one');
  await read(context);
  await paseo.endTurn(a);
  await paseo.startTurn(a);
  room.unreadable.add(id);
  const answer = await shim.call('ac_messages');
  assert.deepEqual([seen(answer), answer.remaining], [[], 1]);
  room.unreadable.delete(id);
  assert.deepEqual(seen(await shim.call('ac_messages')), ['repeat: one']);
});

// The size and the number of repeats.

test('one answer stays small, and the rest stays unread until the agent asks again', async t => {
  const context = await inTurn(t), { room, paseo, shim } = context, long = number => `${number} ${'x'.repeat(5000)}`, texts = [1, 2, 3, 4, 5].map(long);
  const posted = await arrive(context, ...texts), got = [];
  for (let left = 5; left > 0;) {
    const answer = await read(context);
    assert.ok(JSON.stringify(answer).length <= 33000);
    got.push(...seen(answer));
    left -= answer.messages.length;
    assert.equal(answer.remaining, left);
    assert.equal(Boolean(answer.note?.includes('ac_messages again')), left > 0);
    assert.deepEqual(posted.map(id => acked(room, id)), posted.map((_id, index) => index < 5 - left));
  }
  assert.deepEqual(got, texts);
  // Not handed over, so they come again, in smaller answers.
  await paseo.endTurn(a);
  await paseo.startTurn(a);
  const repeats = [];
  for (let answer; (answer = await shim.call('ac_messages')).messages.length > 0;) {
    assert.ok(JSON.stringify(answer).length <= 17000);
    repeats.push(...seen(answer));
  }
  assert.deepEqual(repeats, texts.map(text => `repeat: ${text}`));
});

test('a message larger than the limit comes alone', async t => {
  const context = await inTurn(t), large = 'x'.repeat(40000);
  await arrive(context, 'small', large, 'last');
  assert.deepEqual([seen(await read(context)), seen(await read(context)), seen(await read(context))], [['small'], [large], ['last']]);
});

test('the limit of a call counts repeats too, and wire_ids selects them', async t => {
  const context = await inTurn(t), { paseo, shim } = context, [one, two] = await arrive(context, 'one', 'two');
  await read(context);
  await paseo.endTurn(a);
  await paseo.startTurn(a);
  await arrive(context, 'three');
  assert.deepEqual(seen(await shim.call('ac_messages', { wire_ids: [two] })), ['repeat: two']);
  const answer = await shim.call('ac_messages', { limit: 1 });
  assert.deepEqual([seen(answer), answer.remaining], [['three'], 1]);
  assert.deepEqual(seen(await shim.call('ac_messages')), ['repeat: one']);
  // Asked for by its id, it comes again also in the same turn.
  assert.deepEqual(seen(await shim.call('ac_messages', { wire_ids: [one] })), ['repeat: one']);
});

const problems = ({ root, ids }) => new Handover({ root, bindings: new Bindings(root) }).problems(a, ids[a]);

test('a message that three completed turns do not prove is kept and reported, without its hash', async t => {
  const context = await inTurn(t), { root, paseo, shim } = context, [id] = await arrive(context, 'one'), got = [];
  for (let turn = 0; turn < 5; turn++) {
    got.push(seen(await shim.call('ac_messages')));
    await paseo.endTurn(a);
    await paseo.startTurn(a);
  }
  assert.deepEqual(got, [['one'], ['repeat: one'], ['repeat: one'], [], []]);
  const [item] = kept(context);
  assert.deepEqual([item.id, item.sha256], [id, null]);
  assert.deepEqual(problems(context), { unconfirmed: [{ id, since: item.since }], unavailable: [], damaged: { lists: 0, messages: 0 }, unsaved: null });
  assert.match((await runRooms(root, ['status', a])).stdout, /not confirmed by a finished turn: 1/);
  // The agent can still ask for it, and a turn that shows it clears it.
  const answer = await shim.call('ac_messages', { wire_ids: [id] });
  assert.deepEqual(seen(answer), ['repeat: one']);
  paseo.record(a, answer);
  await paseo.endTurn(a);
  await handedOver(context);
});

for (const kind of ['canceled', 'failed']) test(`turns that were ${kind} do not use up the repeats`, async t => {
  const context = await inTurn(t), { paseo, shim } = context, [id] = await arrive(context, 'one');
  await read(context);
  for (let turn = 0; turn < 5; turn++) {
    await paseo.endTurn(a, 'idle', { outcome: { kind } });
    await paseo.startTurn(a);
    assert.deepEqual(seen(await shim.call('ac_messages')), ['repeat: one']);
  }
  assert.deepEqual([keptIds(context), problems(context).unconfirmed], [[id], []]);
});

test('an answer that never arrived does not use up a repeat', async t => {
  const context = await inTurn(t), { paseo, settings } = context, got = [];
  await arrive(context, 'one');
  await loseAnswer(settings, { name: 'ac_messages' });
  for (let turn = 0; turn < 4; turn++) {
    await paseo.endTurn(a);
    await paseo.startTurn(a);
    got.push(seen(await read(context)));
  }
  assert.deepEqual(got, [['repeat: one'], ['repeat: one'], ['repeat: one'], []]);
});

test('a message is dropped from the list after seven days', async t => {
  const context = await inTurn(t), { root, ids, paseo, shim, plugin } = context, [old, recent] = await arrive(context, 'old', 'recent');
  await read(context);
  await paseo.endTurn(a, 'idle', { outcome: { kind: 'canceled' } });
  const age = { [old]: 7 * 864e5 + 1000, [recent]: 7 * 864e5 - 60000 };
  writeFileSync(file(root, ids), JSON.stringify({ version: 1, messages: kept(context).map(item => ({ ...item, since: new Date(Date.now() - age[item.id]).toISOString() })) }));
  await paseo.startTurn(a);
  assert.deepEqual(seen(await shim.call('ac_messages')), ['repeat: recent']);
  assert.deepEqual(keptIds(context), [recent]);
  assert.ok(plugin.lines.some(line => line.includes('dropped 1 message')));
});

// The file.

test('rooms disconnect deletes the list', async t => {
  const context = await inTurn(t), { root, ids } = context;
  await arrive(context, 'one');
  await read(context);
  assert.ok(existsSync(file(root, ids)));
  assert.equal((await runRooms(root, ['disconnect', a])).code, 0);
  assert.ok(!existsSync(file(root, ids)));
});

test('rooms disconnect during the check of a turn leaves no list', async t => {
  const context = await inTurn(t), { root, paseo, ids } = context, asked = Promise.withResolvers(), go = Promise.withResolvers();
  await arrive(context, 'one');
  paseo.record(a, await read(context));
  paseo.onTimeline = async () => { asked.resolve(); await go.promise; };
  await paseo.endTurn(a);
  await asked.promise;
  assert.equal((await runRooms(root, ['disconnect', a])).code, 0);
  go.resolve();
  await quiet();
  assert.ok(!existsSync(file(root, ids)));
});

test('damaged lists are set aside, counted and deleted with the connection', async t => {
  const context = await inTurn(t), { root, ids, plugin } = context, folder = path.join(root, 'handover'), damaged = () => readdirSync(folder).filter(name => name.endsWith('.damaged'));
  const [one] = await arrive(context, 'one');
  const broken = ['{"version":1,"messages":[{"id":"lost-1"},{"id":"lost-2"}]}', '{"version":1,"messages":[{"id":"lost-3","sha2'];
  writeFileSync(file(root, ids), broken[0]);
  assert.deepEqual(seen(await read(context)), ['one']);
  assert.deepEqual(keptIds(context), [one]);
  writeFileSync(file(root, ids), broken[1]);
  await arrive(context, 'two');
  assert.deepEqual(seen(await read(context)), ['two']);
  assert.deepEqual(damaged().map(name => readFileSync(path.join(folder, name), 'utf8')).sort(), [...broken].sort());
  assert.ok(plugin.lines.some(line => line.includes('damaged')));
  assert.deepEqual(problems(context).damaged, { lists: 2, messages: 3 });
  assert.match((await runRooms(root, ['status', a])).stdout, /messages in damaged lists: 3/);
  assert.equal((await runRooms(root, ['disconnect', a])).code, 0);
  assert.deepEqual(readdirSync(folder), []);
});

test('damaged lists older than seven days are deleted while fresh ones stay counted', t => {
  const root = scratch(t), connectionId = '11111111-2222-4333-8444-555555555555', folder = path.join(root, 'handover');
  prepareStorage(root);
  const expired = path.join(folder, `${connectionId}.json.old.damaged`);
  const fresh = path.join(folder, `${connectionId}.json.fresh.damaged`);
  writeFileSync(expired, '{"version":1,"messages":[{"id":"expired-1"},{"id":"expired-2"}]}');
  writeFileSync(fresh, '{"version":1,"messages":[{"id":"fresh-1"}]}');
  const now = Date.now(), oldTime = new Date(now - MAX_AGE_MS - 60000), freshTime = new Date(now - MAX_AGE_MS + 60000);
  utimesSync(expired, oldTime, oldTime);
  utimesSync(fresh, freshTime, freshTime);

  const handover = new Handover({ root, bindings: new Bindings(root) });
  assert.deepEqual(handover.problems(a, connectionId).damaged, { lists: 1, messages: 1 });
  assert.ok(!existsSync(expired), 'expired damaged list is deleted');
  assert.ok(existsSync(fresh), 'fresh damaged list is kept');
  assert.deepEqual(handover.lost(connectionId).map(item => item.id), ['fresh-1']);
});

// What the plugin can tell the room that the agent is working on: messages from others that it has, and that the room has as confirmed.

/** As `inTurn`. `told` gets what has arrived, `turn` is the running one. */
async function toldInTurn(t, onArrived = () => {}) {
  const told = [], options = { callOptions: { onArrived: (seat, turn, ids) => { told.push({ agent: seat.agentId, connection: seat.connectionId, turn, ids }); return onArrived(); } } };
  const context = await inTurn(t, options);
  return Object.assign(context, { told, options, turn: () => context.paseo.agent(a).turn });
}

test('a message has arrived once the room has its confirmation, and it counts for the turn that got it', async t => {
  const context = await toldInTurn(t), { room, paseo, shim, told, ids } = context, [id] = await arrive(context, 'one'), turn = context.turn(), asked = Promise.withResolvers(), held = Promise.withResolvers();
  room.onAcknowledge = async agent => { if (agent === a) { asked.resolve(); await held.promise; } };
  assert.deepEqual(seen(await shim.call('ac_messages')), ['one']);
  await asked.promise;
  assert.deepEqual(told, []);
  // The turn ends and the next one starts before the room has answered.
  await paseo.endTurn(a);
  await paseo.startTurn(a);
  held.resolve();
  await until(() => told.length > 0, 'the message');
  assert.deepEqual(told, [{ agent: a, connection: ids[a], turn, ids: [id] }]);
  assert.notEqual(turn, context.turn());
});

test('a turn does not name what the turn before it got', async t => {
  const context = await toldInTurn(t), { paseo, told } = context, [one] = await arrive(context, 'one');
  // The history shows the message, so the next turn does not get it again.
  paseo.record(a, await read(context));
  await until(() => told.length === 1, 'the first message');
  await paseo.endTurn(a);
  await handedOver(context);
  await paseo.startTurn(a);
  const [two] = await arrive(context, 'two');
  assert.deepEqual(seen(await read(context)), ['two']);
  await until(() => told.length === 2, 'the second message');
  assert.deepEqual(told.map(item => item.ids), [[one], [two]]);
});

test('a message whose confirmation fails has arrived with the next call that confirms it', async t => {
  const context = await toldInTurn(t), { room, shim, settings, told } = context, [one] = await arrive(context, 'one');
  room.failAcknowledge = 1;
  assert.deepEqual(seen(await shim.call('ac_messages')), ['one']);
  await arrive(context, 'two');
  // This answer is lost, but the call has confirmed the message before.
  await loseAnswer(settings, { name: 'ac_messages' });
  await until(() => told.length > 0, 'the first message');
  assert.deepEqual(told.map(item => item.ids), [[one]], 'not the one that the agent did not get');
  const two = room.events.at(-1).resource.id;
  assert.deepEqual(seen(await shim.call('ac_messages')), ['repeat: two']);
  await until(() => told.length > 1, 'the second message');
  assert.deepEqual(told[1].ids, [one, two]);
});

test('neither an answer nor the next call waits for whoever is told, and a fault there harms none', async t => {
  for (const [name, onArrived, faults] of [['it never answers', () => new Promise(() => {}), 0], ['it fails', () => { throw Object.assign(new Error('secret detail'), { code: 'some_fault' }); }, 2]]) await t.test(name, async t => {
    const context = await toldInTurn(t, onArrived), { shim, told, plugin } = context;
    for (const text of ['one', 'two']) {
      await arrive(context, text);
      assert.deepEqual(seen(await read(context)), [text]);
    }
    assert.equal((await shim.call('get_room_status')).isError, undefined);
    assert.deepEqual(told.map(item => item.ids.length), [1, 2]);
    const lines = plugin.lines.filter(line => line.includes('some_fault'));
    assert.equal(lines.length, faults);
    assert.ok(!lines.join().includes('secret detail') && !told[1].ids.some(id => lines.join().includes(id)));
  });
});

test('only messages from others with a text have arrived', async t => {
  const context = await toldInTurn(t), { root, room, ids, shim, told } = context, author = { id: readRecord(root, a, ids[a]).agent_id, name: a };
  room.post('postMessage', 'mine', { author });
  room.post('shareFile', 'a file', { resource: 'attachment' });
  const [deleted, one] = await arrive(context, 'deleted', 'one');
  // Its result comes as an event, because it is not there at once.
  room.commandsPending = true;
  assert.equal((await shim.call('ac_read', { kind: 'history' })).status, 'pending');
  await polled(context);
  room.gone.add(deleted);
  // The file is only in `ac_files`, and results come when no news is left.
  assert.deepEqual(seen(await shim.call('ac_messages')), ['mine', 'not_found', 'one']);
  await until(() => told.length === 1, 'the message');
  const { messages, command_results: results } = await shim.call('ac_messages');
  assert.deepEqual([messages.length, results.length], [0, 1]);
  await until(() => told.length === 2, 'the messages of the turn once more');
  assert.deepEqual(told.map(item => item.ids), [[one], [one]]);
  await shim.call('ac_message', { text: 'an answer' });
  await shim.call('ac_files');
  await shim.call('get_room_status');
  assert.equal(told.length, 2, 'other tools give no messages');
});

test('a notice of the room itself is not told, also when it is given again', async t => {
  const context = await toldInTurn(t), { room, paseo, told } = context;
  room.post('roomStatusNotice', 'The room is paused.');
  const [one] = await arrive(context, 'one');
  assert.deepEqual(seen(await read(context)), ['The room is paused.', 'one']);
  await until(() => told.length === 1, 'the message');
  await paseo.endTurn(a, 'idle', { outcome: { kind: 'canceled', reason: 'user' } });
  await paseo.startTurn(a);
  assert.deepEqual(seen(await read(context)), ['repeat: The room is paused.', 'repeat: one']);
  await until(() => told.length === 2, 'the repeat');
  assert.deepEqual(told.map(item => item.ids), [[one], [one]]);
});

test('a call without messages tells nothing', async t => {
  const context = await toldInTurn(t), { shim, told } = context;
  await shim.call('ac_messages');
  await shim.call('ac_messages');
  assert.deepEqual(told, []);
});

test('a message that is repeated has arrived in the turn that gets it again, also after a restart of the plugin', async t => {
  const context = await toldInTurn(t), { paseo, told, options } = context, [id] = await arrive(context, 'one');
  await read(context);
  await until(() => told.length === 1, 'the message');
  await paseo.endTurn(a, 'idle', { outcome: { kind: 'canceled', reason: 'user' } });
  await paseo.startTurn(a);
  assert.deepEqual(seen(await read(context)), ['repeat: one']);
  await until(() => told.length === 2, 'the repeat');
  assert.deepEqual([told[1].turn, told[1].ids], [context.turn(), [id]]);
  await restart(t, context, options);
  // The new process does not know the turn that runs.
  assert.deepEqual(seen(await read(context)), ['repeat: one']);
  await paseo.endTurn(a, 'idle', { outcome: { kind: 'canceled', reason: 'user' } });
  await paseo.startTurn(a);
  assert.deepEqual(seen(await read(context)), ['repeat: one']);
  await until(() => told.at(-1).turn === context.turn(), 'the repeat after the restart');
  assert.deepEqual(told.at(-1).ids, [id]);
});

test('what has arrived is told in the order of the room, also when a repeat comes after the news', async t => {
  const context = await toldInTurn(t), { paseo, told } = context, [one, two] = await arrive(context, 'one', 'two');
  await read(context);
  await until(() => told.length === 1, 'the first messages');
  await paseo.endTurn(a, 'idle', { outcome: { kind: 'canceled', reason: 'user' } });
  await paseo.startTurn(a);
  const [three] = await arrive(context, 'three');
  assert.deepEqual(seen(await read(context)).toSorted(), ['repeat: one', 'repeat: two', 'three']);
  await until(() => told.length === 2, 'the messages');
  assert.deepEqual(told[1].ids, [one, two, three]);
});

test('after a disconnect nothing arrives any more, also not from a call that was under way', async t => {
  const context = await toldInTurn(t), { root, room, shim, told } = context, asked = Promise.withResolvers(), held = Promise.withResolvers();
  await arrive(context, 'one');
  room.onAcknowledge = async agent => { if (agent === a) { asked.resolve(); await held.promise; } };
  assert.deepEqual(seen(await shim.call('ac_messages')), ['one']);
  await asked.promise;
  const disconnected = runRooms(root, ['disconnect', a]);
  await until(() => new Bindings(root).connections(a)[0]?.reason === 'disconnecting', 'the start of the disconnect');
  held.resolve();
  assert.equal((await disconnected).code, 0);
  assert.deepEqual(told, []);
});
