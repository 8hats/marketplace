// Local faults and pauses.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { handoverOf, LocalFaults } from '../server/faults.mjs';
import { Handover } from '../server/handover.mjs';
import { Health } from '../server/health.mjs';
import { checkRecord, MAX_BYTES, readIncidents } from '../server/incidents.mjs';
import { allPoll, configurePaseo, incidents, openRequest, pluginHealthFile, readHealth, runRooms, SERVER_ID, start, withPaseo } from '../test-support/plugin.mjs';
import { ShimClient } from '../test-support/shim.mjs';
import { changeRecord, leases, readRecord, scratch, stopBeforeRemoval, until } from '../test-support/storage.mjs';

Health.tickSeconds = 1;
const a = 'agent-a', MINUTE = 60000, T = Date.parse('2026-12-17T08:00:00Z');
/** Longer than the pause before a wake and the check of a turn, for what must not happen. */
const quiet = () => delay(250);
const saved = root => JSON.parse(readFileSync(path.join(root, 'bindings.json'), 'utf8')).agents[a].connections[0];
const to = paseo => paseo.accepted.filter(item => item.agent === a);
const reminders = paseo => to(paseo).filter(item => item.text.includes('Reminder'));
const sent = (paseo, count) => until(() => to(paseo).length >= count, `message ${count} to the agent`);
const settled = root => until(() => saved(root).wake === null || saved(root).wake?.text === null, 'the accepted wake');
const records = (root, target) => readIncidents(incidents(root)).instances.flatMap(item => item.records).filter(record => !target || record.target === target);
const open = (root, target) => records(root, target).find(record => record.state === 'open');
const codes = record => record.causes.filter(cause => cause.current).map(cause => cause.code);
const faulty = (root, target, code) => until(() => { const record = open(root, target); return record && codes(record).includes(code) && record; }, `the fault ${code}`);
const nextTick = (root, after = readHealth(root).last_tick) => until(() => readHealth(root).last_tick > after, 'the next tick');
const status = async root => (await runRooms(root, ['status', a])).stdout;

async function restart(t, context, options) {
  await context.plugin.cleanup();
  const { started_at } = existsSync(pluginHealthFile(context.root)) ? readHealth(context.root) : {};
  context.plugin = context.paseo.plugin = start(t, context.root, context.room, options);
  await until(() => existsSync(pluginHealthFile(context.root)) && readHealth(context.root).started_at !== started_at, 'the first tick');
}
/** Opens the room tools of `agent-a`. Opening an agent does not end its turn in these tests. */
async function withTools(t, context) {
  const { mcpServers } = await context.paseo.plugin.hooks['agent.open.before']({ request: openRequest(a) }, { paseo: context.paseo.api });
  const shim = context.shim = new ShimClient(mcpServers['paseo-rooms']);
  stopBeforeRemoval(t, () => shim.close());
  await shim.open();
  return shim;
}
const staged = ({ root, ids }) => readRecord(root, a, ids[a]).staged.map(event => event.resource.id);
async function read(context, args) {
  const answer = await context.shim.call('ac_messages', args);
  await until(() => answer.messages.every(message => !staged(context).includes(message.wire_id)), 'the confirmation');
  return answer;
}
const listed = ({ root, ids }) => { const file = path.join(root, 'handover', `${ids[a]}.json`); return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')).messages.map(item => item.id) : []; };

// One reminder, then a fault.

test('an unread turn gets one reminder, then a fault, and nothing more until something new arrives', async t => {
  const context = await withPaseo(t), { root, room, paseo } = context;
  room.post('postMessage', 'secret text');
  await sent(paseo, 1);
  await settled(root);
  assert.equal(reminders(paseo).length, 0);
  await paseo.endTurn(a);
  await sent(paseo, 2);
  assert.match(to(paseo)[1].text, /^\[Paseo Rooms\] Reminder: 1 message from "Person" in the room "Fake room"/);
  assert.ok(!to(paseo)[1].text.includes('secret text'));
  await settled(root);
  await nextTick(root);
  await nextTick(root);
  assert.equal(open(root, `${a}/handover`), undefined, 'the reminder\'s turn still runs');
  await paseo.endTurn(a);
  const record = await faulty(root, `${a}/handover`, 'local.wake_failed');
  assert.deepEqual(checkRecord(record), []);
  assert.deepEqual([record.kind, record.card.fields.messages, record.card.fields.room, record.card.fields.seat, record.alert.group], ['handover-failed', 1, 'Fake room', a, null]);
  assert.match(await status(root), /not proven read after a reminder: 1/);
  for (let turn = 0; turn < 3; turn++) { await paseo.startTurn(a); await paseo.endTurn(a); await quiet(); }
  await restart(t, context);
  await paseo.endTurn('other');
  await quiet();
  assert.equal(to(paseo).length, 2, 'silence');
  assert.equal(records(root, `${a}/handover`).length, 1, 'the same record after a restart');
  // Something new wakes the agent as usual and gets a reminder of its own.
  room.post();
  await sent(paseo, 3);
  await settled(root);
  assert.equal(reminders(paseo).length, 1);
  await paseo.endTurn(a);
  await sent(paseo, 4);
  assert.equal(reminders(paseo).length, 2);
  // Reading and a completed turn end the fault.
  await withTools(t, context);
  await paseo.startTurn(a);
  paseo.record(a, await read(context));
  await paseo.endTurn(a);
  await until(() => codes(open(root, `${a}/handover`)).length === 0, 'the end of the fault');
  assert.equal(open(root, `${a}/handover`).alert.hold_reason, 'clearing');
  assert.ok(!(await status(root)).includes('after a reminder'));
  await quiet();
  assert.equal(to(paseo).length, 4);
});

test('an agent that reads what it was woken for gets no reminder', async t => {
  const context = await withPaseo(t), { root, room, paseo } = context;
  room.post();
  await sent(paseo, 1);
  await withTools(t, context);
  await paseo.startTurn(a);
  paseo.record(a, await read(context));
  await paseo.endTurn(a);
  await quiet();
  assert.equal(to(paseo).length, 1);
  assert.equal(open(root), undefined);
});

test('constant news does not put off the fault of an older message', async t => {
  const { root, room, paseo } = await withPaseo(t);
  room.post();
  await sent(paseo, 1);
  for (let count = 2; count <= 3; count++) {
    await settled(root);
    const before = room.lastSeq;
    room.post();
    // It arrives during the wake's own turn.
    await until(() => room.requests.findLast(request => request.agent === a && request.route === '/events')?.after > before, 'the poll');
    await quiet();
    await paseo.endTurn(a);
    await sent(paseo, count);
  }
  assert.equal(reminders(paseo).length, 0, 'the wake for the new message was the reminder too');
  const record = await faulty(root, `${a}/handover`, 'local.wake_failed');
  assert.equal(record.card.fields.messages, 1, 'only the first message');
});

test('a message that a cancelled turn lost gets a reminder after its wake was withdrawn', async t => {
  const context = await withPaseo(t, { status: 'running' }), { root, room, paseo } = context;
  const id = room.post();
  await sent(paseo, 1);
  await settled(root);
  await withTools(t, context);
  paseo.agent(a).status = 'running';
  await paseo.startTurn(a);
  await read(context);
  await until(() => paseo.withdrawn.length === 1, 'the withdrawal');
  await until(() => saved(root).wake === null, 'the saved withdrawal');
  await paseo.endTurn(a, 'idle', { outcome: { kind: 'canceled', reason: 'user' } });
  await sent(paseo, 2);
  assert.match(to(paseo)[1].text, /Reminder: 1 message in the room/);
  assert.deepEqual(listed(context), [id]);
  await settled(root);
  // The reminder's turn is cancelled too.
  await paseo.endTurn(a, 'idle', { outcome: { kind: 'canceled', reason: 'user' } });
  await faulty(root, `${a}/handover`, 'local.wake_failed');
  await quiet();
  assert.equal(to(paseo).length, 2);
});

test('messages cut off by the size limit count as not handed over', async t => {
  const context = await withPaseo(t), { root, room, paseo } = context, posted = [1, 2].map(number => room.post('postMessage', `${number} ${'x'.repeat(20000)}`));
  await sent(paseo, 1);
  await until(() => staged(context).length === 2, 'both messages');
  await quiet();
  await withTools(t, context);
  await paseo.startTurn(a);
  const answer = await read(context);
  assert.equal(answer.messages.length, 1);
  paseo.record(a, answer);
  await paseo.endTurn(a);
  await until(() => reminders(paseo).length === 1, 'the reminder');
  assert.match(reminders(paseo)[0].text, /Reminder: 1 message/);
  assert.deepEqual(staged(context), [posted[1]]);
  await settled(root);
  await paseo.endTurn(a);
  await faulty(root, `${a}/handover`, 'local.wake_failed');
  await quiet();
  assert.equal(reminders(paseo).length, 1);
});

test('messages held back because the list cannot be saved get one reminder and are a fault at once', { skip: process.platform === 'win32' }, async t => {
  const context = await withPaseo(t), { root, room, paseo } = context, folder = path.join(root, 'handover');
  room.post();
  await sent(paseo, 1);
  const shim = await withTools(t, context);
  await paseo.startTurn(a);
  chmodSync(folder, 0o500);
  stopBeforeRemoval(t, () => chmodSync(folder, 0o700));
  assert.deepEqual((await shim.call('ac_messages')).messages, []);
  const record = await faulty(root, `${a}/handover`, 'local.wake_failed');
  assert.equal(record.card.fields.messages, 1);
  await paseo.endTurn(a);
  await until(() => reminders(paseo).length === 1, 'the reminder');
  await settled(root);
  await paseo.endTurn(a);
  await quiet();
  assert.equal(to(paseo).length, 2);
  chmodSync(folder, 0o700);
  await paseo.startTurn(a);
  paseo.record(a, await read(context));
  await paseo.endTurn(a);
  await until(() => codes(open(root, `${a}/handover`)).length === 0, 'the end of the fault');
});

test('messages without a text, without proof and in damaged lists are faults', async t => {
  const context = await withPaseo(t), { root, ids, plugin } = context, file = path.join(root, 'handover', `${ids[a]}.json`);
  await plugin.cleanup();
  const since = new Date(Date.now() - MINUTE).toISOString();
  writeFileSync(file, JSON.stringify({ version: 1, messages: [{ id: 'gone', sha256: null, unproven: 0, since, seq: 1, unavailable: 'not_found', tried: since }, { id: 'capped', sha256: null, unproven: 3, since, seq: 2 }] }));
  writeFileSync(`${file}.x.damaged`, '{"messages":[{"id":"lost"');
  writeFileSync(`${file}.y.damaged`, '\0');
  await restart(t, context);
  const record = await faulty(root, `${a}/handover`, 'local.body_missing');
  assert.deepEqual(codes(record).sort(), ['local.body_missing', 'local.wake_failed']);
  assert.equal(record.card.fields.messages, 4);
  assert.equal(record.opened_at >= since, true);
  assert.equal(to(context.paseo).length, 0, 'a reminder could not help');
});

test('a wake for something new names the older messages too, and every tool that reads them', async t => {
  for (const [first, second, text] of [
    ['message', 'attachment', /1 new file from "Person" in the room "Fake room"\. Also waiting: 1 older message from "Person"\..* Call ac_messages and ac_files to read/],
    ['attachment', 'message', /1 new message from "Person" in the room "Fake room"\. Also waiting: 1 older file from "Person"\..* Call ac_messages and ac_files to read/],
  ]) {
    const { root, room, paseo } = await withPaseo(t);
    room.post('postMessage', 'one', { resource: first });
    await sent(paseo, 1);
    await settled(root);
    const before = room.lastSeq;
    room.post('postMessage', 'two', { resource: second });
    await until(() => room.requests.findLast(request => request.agent === a && request.route === '/events')?.after > before, 'the poll');
    await quiet();
    await paseo.endTurn(a);
    await sent(paseo, 2);
    assert.match(to(paseo)[1].text, text);
    assert.equal(saved(root).reminded_seq, 1);
  }
});

test('a message that is gone before anyone was told is a fault without a wake, and is announced if it comes back', async t => {
  for (const other of [false, true]) {
    const { root, room, paseo } = await withPaseo(t, {}, { wakeOptions: { lookEvery: 1 } }), id = room.post();
    room.gone.add(id);
    // A failure that passes is not a missing message.
    if (other) room.unreadable.add(room.post());
    const record = await faulty(root, `${a}/handover`, 'local.body_missing');
    assert.deepEqual([codes(record), record.card.fields.messages], [['local.body_missing'], 1]);
    assert.equal(to(paseo).length, 0);
    room.gone.delete(id);
    await sent(paseo, 1);
    assert.match(to(paseo)[0].text, /\] 1 new message from "Person"/);
    if (!other) {
      await settled(root);
      await paseo.endTurn(a);
      await sent(paseo, 2);
      assert.match(to(paseo)[1].text, /Reminder: 1 message from "Person"/);
      await settled(root);
      await paseo.endTurn(a);
      await faulty(root, `${a}/handover`, 'local.wake_failed');
      await quiet();
      assert.equal(to(paseo).length, 2);
    }
  }
});

test('P2-3 Probe 4: unavailable never-announced message returning after a later reminder gets a normal wake and reminder', async t => {
  for (const withRestart of [false, true]) {
    const context = await withPaseo(t, {}, { wakeOptions: { lookEvery: 1 } }), { root, room, paseo } = context;
    const m1 = room.post('postMessage', 'first hidden');
    room.gone.add(m1);
    await faulty(root, `${a}/handover`, 'local.body_missing');
    assert.equal(to(paseo).length, 0);

    // M2 arrives while M1 is unavailable and runs through wake -> reminder -> failed_seq=2.
    const m2 = room.post('postMessage', 'second readable');
    await sent(paseo, 1);
    await settled(root);
    await paseo.endTurn(a);
    await sent(paseo, 2);
    assert.match(to(paseo)[1].text, /Reminder: 1 message/);
    await settled(root);
    await paseo.endTurn(a);
    await until(() => saved(root).failed_seq === 2, 'M2 reminder failed');
    const beforeReturn = await faulty(root, `${a}/handover`, 'local.wake_failed');
    assert.deepEqual(beforeReturn.evidence.messages.filter(item => item.code === 'local.wake_failed').map(item => item.id), [m2]);

    if (withRestart) {
      await restart(t, context, { wakeOptions: { lookEvery: 1 } });
      await paseo.endTurn('other');
      await quiet();
      assert.equal(to(paseo).length, 2);
    }

    // M1 returns: must get a normal wake, NOT immediate local.wake_failed.
    room.gone.delete(m1);
    await sent(paseo, 3);
    assert.match(to(paseo)[2].text, /\] 1 new message from "Person"/);
    await settled(root);
    await nextTick(root);
    assert.deepEqual(open(root, `${a}/handover`).evidence.messages.filter(item => item.code === 'local.wake_failed').map(item => item.id), [m2], 'M1 must not be local.wake_failed during its first wake');

    // M1's wake ends unread -> gets one Reminder, still not local.wake_failed while reminder runs.
    await paseo.endTurn(a);
    await sent(paseo, 4);
    assert.match(to(paseo)[3].text, /Reminder: 1 message from "Person"/);
    await settled(root);
    await nextTick(root);
    assert.deepEqual(open(root, `${a}/handover`).evidence.messages.filter(item => item.code === 'local.wake_failed').map(item => item.id), [m2], 'M1 must not be local.wake_failed during its reminder');

    // M1's reminder ends unread -> now M1 becomes local.wake_failed, then silence.
    await paseo.endTurn(a);
    await until(() => open(root, `${a}/handover`).evidence.messages.some(item => item.id === m1 && item.code === 'local.wake_failed'), 'M1 fails after its reminder');
    await quiet();
    assert.equal(to(paseo).length, 4);
  }
});

test('an id that the given list drops for its age never counts as handed over', async t => {
  const { root, ids, plugin } = await withPaseo(t);
  await plugin.cleanup();
  const lines = [], file = path.join(root, 'handover', `${ids[a]}.json`), connection = saved(root), start = Date.now(), since = new Date(start - 7 * 864e5 + 30000).toISOString();
  const write = messages => writeFileSync(file, JSON.stringify({ version: 1, messages }));
  write([{ id: 'old', sha256: 'x', unproven: 0, since, seq: 1 }]);
  const handover = new Handover({ root, bindings: null }), faults = new LocalFaults({ root: incidents(root), instance: SERVER_ID, tickSeconds: 60, log: line => lines.push(line) });
  // As in the plugin: the turn of its reminder has ended.
  const wakes = { failed: () => handover.repeating(a, ids[a]), missing: () => [], unreadMessages: () => [] }, seat = { client: { row: { staged: [] } } };
  const tick = now => faults.evaluate([{ target: a, labels: {}, expected: true, polling: { good_at: now, failing: false, stopped: false, inbox_full: false }, handover: handoverOf({ handover, wakes, agentId: a, connection, seat, now }) }], now);
  tick(start);
  assert.deepEqual(codes(open(root, `${a}/handover`)), ['local.wake_failed']);
  write([]);
  for (let minute = 1; minute <= 12; minute++) tick(start + minute * MINUTE);
  assert.deepEqual(records(root, `${a}/handover`).map(record => record.state), ['outcome_unknown']);
});

test('the fault stays known when the folder of the given messages cannot even be read', { skip: process.platform === 'win32' }, async t => {
  const context = await withPaseo(t), { root, room, paseo } = context, folder = path.join(root, 'handover');
  room.post();
  await sent(paseo, 1);
  const shim = await withTools(t, context);
  chmodSync(folder, 0o000);
  stopBeforeRemoval(t, () => chmodSync(folder, 0o700));
  assert.match((await shim.call('ac_messages')).note, /held back/);
  const record = await faulty(root, `${a}/handover`, 'local.wake_failed');
  assert.equal(record.card.fields.messages, 1);
});

test('a list from before the reminders gets one reminder before it is a fault', async t => {
  const context = await withPaseo(t), { root, ids, paseo } = context, id = 'old';
  await context.plugin.cleanup();
  writeFileSync(path.join(root, 'handover', `${ids[a]}.json`), JSON.stringify({ version: 1, messages: [{ id, sha256: 'x', unproven: 0, since: new Date().toISOString() }] }));
  await restart(t, context);
  await paseo.endTurn('other');
  await sent(paseo, 1);
  assert.equal(reminders(paseo).length, 1);
  assert.equal(open(root), undefined);
  await settled(root);
  await paseo.endTurn(a);
  await faulty(root, `${a}/handover`, 'local.wake_failed');
  await quiet();
  assert.equal(to(paseo).length, 1);
});

test('a message that a completed turn does not prove stays listed until the reminder\'s turn proves it', async t => {
  const context = await withPaseo(t), { root, room, paseo } = context, id = room.post();
  await sent(paseo, 1);
  await withTools(t, context);
  await paseo.startTurn(a);
  await read(context);
  paseo.onSend = async ({ agent }) => { if (agent === a) throw new Error('not yet'); };
  await paseo.endTurn(a);
  await quiet();
  const [item] = JSON.parse(readFileSync(path.join(root, 'handover', `${context.ids[a]}.json`), 'utf8')).messages;
  assert.deepEqual([item.id, item.unproven, staged(context)], [id, 1, []]);
  paseo.onSend = async () => {};
  await sent(paseo, 2);
  await settled(root);
  await paseo.startTurn(a);
  const answer = await read(context);
  assert.deepEqual(answer.messages.map(message => [message.wire_id, message.repeat]), [[id, true]]);
  paseo.record(a, answer);
  await paseo.endTurn(a);
  await until(() => listed(context).length === 0, 'the proof');
  await quiet();
  assert.equal(to(paseo).length, 2);
});

test('a check of a turn that Paseo never answers ends, so that the reminder can come', async t => {
  const { root, ids, plugin } = await withPaseo(t);
  await plugin.cleanup();
  writeFileSync(path.join(root, 'handover', `${ids[a]}.json`), JSON.stringify({ version: 1, messages: [{ id: 'm', sha256: 'x', unproven: 0, since: new Date().toISOString(), seq: 1 }] }));
  // The plugin's own timers do not keep a process alive.
  const alive = setInterval(() => {}, 1000);
  stopBeforeRemoval(t, () => clearInterval(alive));
  const lines = [], handover = new Handover({ root, bindings: { connections: () => [saved(root)] }, log: line => lines.push(line), waitMs: 20, checkMs: 100 });
  handover.turnEnded({ agents: { ref: () => ({ timeline: { refetch: () => new Promise(() => {}) } }) } }, a, 'turn', { kind: 'completed' });
  assert.equal(await handover.isChecked(a), false);
  await delay(150);
  assert.equal(await handover.isChecked(a), true);
  assert.match(lines.join('\n'), /timeline_timeout/);
});

// Restarts, lost answers and archiving.

for (const down of [false, true]) test(`a reminder that ended unread is a fault after a restart before the first tick${down ? ', also if it ended meanwhile' : ''}`, async t => {
  const context = await withPaseo(t), { root, room, paseo } = context;
  room.post();
  room.post('postMessage', 'mine', { author: { id: readRecord(root, a, context.ids[a]).agent_id, name: a } });
  await sent(paseo, 1);
  await until(() => saved(root).announced_seq === 2, 'both events');
  await settled(root);
  await paseo.endTurn(a);
  await sent(paseo, 2);
  await settled(root);
  if (!down) { await paseo.endTurn(a); await until(() => saved(root).failed_seq === 1, 'the end of the reminder'); }
  await context.plugin.cleanup();
  paseo.agent(a).status = 'idle';
  // As if no tick had come in between.
  rmSync(path.join(path.dirname(pluginHealthFile(root)), 'records'), { recursive: true, force: true });
  await restart(t, context);
  await paseo.endTurn('other');
  const record = await faulty(root, `${a}/handover`, 'local.wake_failed');
  assert.equal(record.card.fields.messages, 1, 'without its own');
  await nextTick(root);
  assert.deepEqual([records(root, `${a}/handover`).length, to(paseo).length], [1, 2]);
});

for (const [what, state] of [['awaits a permission', { status: 'idle', pendingPermissions: [{ id: 'p' }] }], ['works', { status: 'running' }]]) {
  test(`a reminder that failed is not sent again while the agent ${what}`, async t => {
    const { root, room, paseo } = await withPaseo(t);
    room.post();
    await sent(paseo, 1);
    await settled(root);
    let failed = false;
    paseo.onSend = async ({ agent }) => { if (agent === a && !failed) { failed = true; Object.assign(paseo.agent(a), state); throw new Error('refused'); } };
    await paseo.endTurn(a);
    await until(() => failed, 'the failure');
    await quiet();
    assert.deepEqual([to(paseo).length, paseo.agent(a).queue], [1, []]);
    Object.assign(paseo.agent(a), { status: 'idle', pendingPermissions: [] });
    await paseo.endTurn(a);
    await sent(paseo, 2);
    await quiet();
    assert.deepEqual([to(paseo).length, reminders(paseo).length, saved(root).wakes], [2, 1, 2]);
    assert.equal(new Set(paseo.sends.filter(item => item.agent === a && item.text.includes('Reminder')).map(item => item.id)).size, 1, 'the same message');
  });
}

test('a reminder is not sent to an agent that began to work while the authors were looked up', async t => {
  const context = await withPaseo(t), { root, room, paseo } = context;
  room.post();
  await sent(paseo, 1);
  await settled(root);
  await context.plugin.cleanup();
  paseo.agent(a).status = 'idle';
  const reads = room.holdReads();
  await restart(t, context);
  await paseo.endTurn('other');
  await reads.asked;
  await quiet();
  paseo.agent(a).status = 'running';
  reads.release();
  await quiet();
  assert.deepEqual([to(paseo).length, paseo.agent(a).queue], [1, []]);
  await paseo.endTurn(a);
  await sent(paseo, 2);
  assert.equal(reminders(paseo).length, 1);
});

for (const history of [true, false]) for (const what of ['wake', 'reminder']) {
  test(`a ${what} whose acceptance was not heard counts as given after a restart, ${history ? 'with' : 'without'} a history`, async t => {
    const context = await withPaseo(t, {}, { stopMs: 100 }), { root, room, paseo } = context, accepted = Promise.withResolvers(), hold = async ({ agent }) => { if (agent === a) { accepted.resolve(); await new Promise(() => {}); } };
    if (what === 'wake') paseo.onSent = hold;
    room.post();
    if (what === 'reminder') {
      await sent(paseo, 1);
      await settled(root);
      await withTools(t, context);
      await paseo.startTurn(a);
      await read(context);
      paseo.onSent = hold;
      await paseo.endTurn(a);
    }
    await accepted.promise;
    assert.ok(saved(root).wake.text);
    await context.plugin.cleanup();
    paseo.onSent = async () => {};
    // Its turn ends while no plugin runs.
    paseo.agent(a).status = 'idle';
    if (!history) paseo.agent(a).timeline = [];
    await restart(t, context);
    await paseo.endTurn('other');
    if (what === 'wake') { await sent(paseo, 2); assert.equal(reminders(paseo).length, 1); }
    else await faulty(root, `${a}/handover`, 'local.wake_failed');
    await quiet();
    assert.equal(to(paseo).length, 2);
  });
}

test('archiving does not bring a spent reminder back, also across a restart', async t => {
  const context = await withPaseo(t), { root, room, paseo } = context;
  room.post();
  await sent(paseo, 1);
  await settled(root);
  await paseo.endTurn(a);
  await sent(paseo, 2);
  await settled(root);
  await paseo.endTurn(a);
  await until(() => saved(root).failed_seq === 1, 'the end of the reminder');
  for (const again of [false, true]) {
    await paseo.archive(a);
    if (again) { await restart(t, context); await paseo.endTurn('other'); }
    await paseo.open(a);
    await until(() => saved(root).state === 'active', 'the resumed seat');
    await allPoll(room, [a]);
    await paseo.endTurn(a);
    await quiet();
    assert.equal(to(paseo).length, 2);
  }
  await faulty(root, `${a}/handover`, 'local.wake_failed');
});

test('a wake that archiving took out of the queue is announced again, and one that had its turn gets the reminder', async t => {
  for (const queued of [true, false]) {
    const context = await withPaseo(t, { status: queued ? 'running' : 'idle' }), { root, room, paseo } = context;
    room.post();
    await sent(paseo, 1);
    await settled(root);
    assert.equal(paseo.agent(a).queue.length, queued ? 1 : 0);
    await paseo.archive(a);
    await restart(t, context);
    await paseo.endTurn('other');
    await quiet();
    assert.equal(to(paseo).length, 1);
    await paseo.open(a);
    await sent(paseo, 2);
    assert.match(to(paseo)[1].text, queued ? /\] 1 new message/ : /Reminder: 1 message/);
    await settled(root);
    await paseo.endTurn(a);
    if (queued) { await sent(paseo, 3); await settled(root); await paseo.endTurn(a); }
    await faulty(root, `${a}/handover`, 'local.wake_failed');
    await quiet();
    assert.deepEqual([to(paseo).length, reminders(paseo).length, saved(root).cleared], [queued ? 3 : 2, 1, undefined]);
  }
});

for (const unheard of [true, false]) test(`the CLI sends no reminder while the last ${unheard ? 'reminder, whose acceptance was not heard,' : 'wake'} may still be in the queue`, async t => {
  const context = await withPaseo(t, {}, { stopMs: 100 }), { root, room, paseo } = context, accepted = Promise.withResolvers();
  if (unheard) {
    // A turn starts between the check and the send, so the reminder waits in the queue, and its answer is lost.
    paseo.onSend = async ({ agent, text }) => { if (agent === a && text.includes('Reminder')) paseo.agent(a).status = 'running'; };
    paseo.onSent = async ({ agent, text }) => { if (agent === a && text.includes('Reminder')) { accepted.resolve(); await new Promise(() => {}); } };
  } else paseo.agent(a).status = 'running';
  room.post();
  await sent(paseo, 1);
  await settled(root);
  if (unheard) { await paseo.endTurn(a); await accepted.promise; }
  const count = unheard ? 2 : 1;
  assert.deepEqual([paseo.agent(a).queue.length, Boolean(saved(root).wake.text)], [1, unheard]);
  await context.plugin.cleanup();
  // Stopped by a person: the queue is held.
  paseo.onSend = paseo.onSent = async () => {};
  paseo.agent(a).status = 'idle';
  await restart(t, context, { wakeOptions: { cli: paseo.cli } });
  await quiet();
  await quiet();
  assert.deepEqual([paseo.cliSends.filter(item => item.agent === a), to(paseo).length], [[], count]);
  await paseo.endTurn('other');
  await quiet();
  assert.deepEqual([to(paseo).length, paseo.agent(a).queue.length], [count, 1]);
});

// Not while the agent works or waits for a person.

test('a reminder waits while the agent is busy or awaits a permission', async t => {
  const { root, room, paseo } = await withPaseo(t);
  room.post();
  await sent(paseo, 1);
  await settled(root);
  // A turn of another origin follows at once.
  await paseo.endTurn(a, 'running');
  await quiet();
  assert.equal(to(paseo).length, 1);
  assert.match(await status(root), /the agent is working/);
  paseo.agent(a).pendingPermissions = [{ id: 'p' }];
  assert.match(await status(root), /the agent waits for a permission/);
  await paseo.endTurn(a);
  await quiet();
  assert.equal(to(paseo).length, 1);
  assert.equal(open(root), undefined, 'a pause is no fault');
  paseo.agent(a).pendingPermissions = [];
  await sent(paseo, 2);
  await quiet();
  assert.equal(reminders(paseo).length, 1);
});

for (const viaCli of [false, true]) test(`a turn that ended while no plugin ran gets its reminder after the restart, ${viaCli ? 'through the CLI' : 'at the first hook'}`, async t => {
  const { root, room, plugin, paseo } = await withPaseo(t);
  room.post();
  await sent(paseo, 1);
  await settled(root);
  // The others too: a wake to one of them after the restart would come with a hook.
  await until(() => new Set(paseo.accepted.map(item => item.agent)).size === 3, 'the wakes of all agents');
  await until(() => Object.values(JSON.parse(readFileSync(path.join(root, 'bindings.json'), 'utf8')).agents).every(({ connections }) => !connections[0].wake?.text), 'the accepted wakes');
  await plugin.cleanup();
  paseo.agent(a).status = 'closed';
  const since = Date.now();
  paseo.plugin = start(t, root, room, viaCli ? { wakeOptions: { cli: paseo.cli } } : {});
  if (!viaCli) { await allPoll(room, [a], since); await paseo.endTurn('other'); }
  await sent(paseo, 2);
  await quiet();
  assert.deepEqual([to(paseo).length, reminders(paseo).length, Boolean(to(paseo)[1].cli)], [2, 1, viaCli]);
});

// Seats.

test('a seat that the room refuses is a stopped seat, at once and without any message', async t => {
  const context = await withPaseo(t), { root, room } = context, { credential } = readRecord(root, a, context.ids[a]);
  await context.plugin.cleanup();
  const refuse = { fetchFn: (url, init) => room.fetchFn(url, init.headers.authorization === `Bearer ${credential}` ? { ...init, headers: { ...init.headers, authorization: 'Bearer unknown' } } : init) };
  context.plugin = context.paseo.plugin = start(t, root, refuse);
  const record = await faulty(root, a, 'local.seat_stopped');
  assert.deepEqual(checkRecord(record), []);
  assert.deepEqual([record.kind, record.target, record.alert.group, codes(record)], ['not-receiving', a, `not_receiving:${SERVER_ID}`, ['local.seat_stopped']]);
  assert.deepEqual(records(root).map(item => item.target), [a], 'the other seats are fine');
  assert.match(await status(root), /fault: the seat has stopped/);
});

test('a full inbox is told apart from a stopped seat', async t => {
  const context = await withPaseo(t), { root, ids } = context;
  await context.plugin.cleanup();
  const events = Array.from({ length: 5000 }, (_item, index) => ({ seq: index + 1, event_id: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`, kind: 'postMessage', resource: { kind: 'message', id: `m${index}` }, at: new Date().toISOString() }));
  changeRecord(root, a, ids[a], { staged: events, cursor: 5000 });
  context.plugin = context.paseo.plugin = start(t, root, context.room);
  const record = await faulty(root, a, 'local.inbox_full');
  assert.deepEqual(codes(record), ['local.inbox_full']);
});

test('an archived agent\'s seat is not expected and its fault is closed, also after a restart', async t => {
  const context = await withPaseo(t), { root, room, paseo } = context, { credential } = readRecord(root, a, context.ids[a]);
  await context.plugin.cleanup();
  context.plugin = paseo.plugin = start(t, root, { fetchFn: (url, init) => room.fetchFn(url, init.headers.authorization === `Bearer ${credential}` ? { ...init, headers: { ...init.headers, authorization: 'Bearer unknown' } } : init) });
  const { id } = await faulty(root, a, 'local.seat_stopped');
  await paseo.archive(a);
  const closed = await until(() => records(root, a).find(record => record.state !== 'open'), 'the closed record');
  assert.deepEqual([closed.id, closed.state, closed.alert.eligible_at], [id, 'tracking_changed', null]);
  const seat = () => { const { expected, reason } = readHealth(root).seats.find(item => item.seat === a); return [expected, reason]; };
  assert.deepEqual(seat(), [false, 'agent_archived']);
  await restart(t, context);
  await nextTick(root);
  assert.deepEqual(seat(), [false, 'agent_archived']);
  assert.equal(records(root, a).length, 1);
  // Unarchived but not opened: still a pause.
  Object.assign(paseo.agent(a), { archivedAt: null, status: 'closed' });
  await paseo.endTurn('other');
  await nextTick(root);
  await nextTick(root);
  assert.deepEqual([seat(), open(root, a)], [[false, 'agent_archived'], undefined]);
  await paseo.open(a);
  await until(() => seat()[0], 'the watched seat');
});

test('the seat of a deleted agent is paused, and opening the agent again resumes it', async t => {
  const { root, room, paseo, plugin } = await withPaseo(t);
  paseo.agent(a).id = 'zzz';
  room.post();
  await until(() => saved(root).state === 'paused', 'the pause');
  assert.equal(saved(root).reason, 'agent_deleted');
  await until(() => plugin.lines.some(line => line.includes('no longer has its agent')), 'the log line');
  await until(() => readHealth(root).seats.some(item => item.seat === a && !item.expected && item.reason === 'paused'), 'the paused seat');
  assert.equal(open(root), undefined);
  assert.match(await status(root), /paused, because Paseo no longer has the agent/);
  paseo.agent(a).id = a;
  await paseo.open(a);
  await sent(paseo, 1);
  assert.equal(saved(root).state, 'active');
});

for (const viaCli of [false, true]) test(`an agent that was deleted is found without any event, through the ${viaCli ? 'CLI' : 'API'}`, async t => {
  const context = await withPaseo(t, {}, { wakeOptions: { lookEvery: 1 } }), { root, paseo } = context;
  if (viaCli) {
    paseo.onCli = async () => { throw Object.assign(new Error('down'), { code: 'DAEMON_NOT_RUNNING' }); };
    await restart(t, context, { wakeOptions: { lookEvery: 1, absentMs: 1500, cli: paseo.cli } });
  }
  await nextTick(root);
  const agent = paseo.agent(a);
  paseo.remove(a);
  if (viaCli) {
    await nextTick(root);
    await quiet();
    assert.equal(saved(root).state, 'active', 'a CLI that fails says nothing about the agent');
    const asked = Promise.withResolvers();
    let times = 0;
    paseo.onCli = async (_what, id) => { if (id === a && ++times === 3) asked.resolve(); };
    await asked.promise;
    // The daemon was still starting.
    paseo.put(agent);
    await nextTick(root);
    await nextTick(root);
    assert.equal(saved(root).state, 'active');
    paseo.remove(a);
  }
  await until(() => saved(root).reason === 'agent_deleted', 'the pause');
  await until(() => readHealth(root).seats.some(item => item.seat === a && !item.expected), 'the paused seat');
  assert.equal(open(root), undefined);
});

test('P3-3 Probe 7: CLI absentMs resets on transient CLI transport errors', async t => {
  const context = await withPaseo(t, {}, { wakeOptions: { lookEvery: 1 } }), { root, paseo } = context;
  const agent = paseo.agent(a);
  let phase = 'not_found_1', notFound1 = Promise.withResolvers(), transientDone = Promise.withResolvers(), notFound2 = Promise.withResolvers();
  let transientCount = 0;
  paseo.onCli = async (what, id) => {
    if (what !== 'refresh' || id !== a) return;
    if (phase === 'not_found_1') { phase = 'transient'; notFound1.resolve(); return; }
    if (phase === 'transient') {
      transientCount++;
      if (transientCount >= 2) transientDone.resolve();
      throw Object.assign(new Error('down'), { code: 'DAEMON_NOT_RUNNING' });
    }
    if (phase === 'not_found_2') { phase = 'after_not_found_2'; notFound2.resolve(); return; }
    if (phase === 'after_not_found_2') { phase = 'restored'; paseo.put(agent); }
  };
  paseo.remove(a);
  await restart(t, context, { wakeOptions: { lookEvery: 1, absentMs: 300, retryMs: [30, 40], cli: paseo.cli } });
  await notFound1.promise;
  await transientDone.promise;
  // Wait longer than absentMs while transient CLI errors keep arriving.
  await delay(400);
  phase = 'not_found_2';
  await notFound2.promise;
  // Give the single post-outage AGENT_NOT_FOUND time to either pause (bug) or retry and restore (fixed).
  await delay(150);
  assert.equal(saved(root).state, 'active', 'transient CLI errors must reset state.absent');
  // Sustained AGENT_NOT_FOUND for >= absentMs still pauses as agent_deleted.
  paseo.onCli = async () => {};
  paseo.remove(a);
  await until(() => saved(root).reason === 'agent_deleted', 'sustained absence pauses seat');
});

test('P3-2: reopening an archived agent with slow /session still sends a repeat-only handover reminder', async t => {
  const context = await withPaseo(t, {}, { wakeOptions: { lookEvery: 100 } }), { root, room, ids, paseo } = context;
  room.post('postMessage', 'repeat only');
  await sent(paseo, 1);
  await settled(root);
  await withTools(t, context);
  await paseo.startTurn(a);
  await read(context);
  assert.deepEqual(staged(context), []);
  assert.equal(listed(context).length, 1);
  await paseo.archive(a);
  await until(() => saved(root).state === 'paused' && leases(root, [a])[a] === undefined, 'paused and lease released on archive');

  changeRecord(root, a, ids[a], { rotation_pending: true });
  const sessionAsked = Promise.withResolvers(), releaseSession = Promise.withResolvers(), realHandle = room.handle.bind(room);
  room.handle = async req => {
    if (new URL(req.url, room.origin).pathname.endsWith('/session')) { sessionAsked.resolve(); await releaseSession.promise; }
    return realHandle(req);
  };
  try {
    await paseo.open(a);
    await sessionAsked.promise;
    // Wait longer than wakes.settleMs (20ms) while /session is still pending so initial #plan runs with isOpen === false.
    await delay(100);
  } finally {
    room.handle = realHandle;
    releaseSession.resolve();
  }
  await until(() => to(paseo).length >= 2, 'the repeat-only reminder after seat opens', 2000);
  assert.equal(reminders(paseo).length, 1);
});

test('leaving the room or removing the plugin closes the plugin\'s own records and no others', async t => {
  const context = await withPaseo(t), { root, room, paseo, plugin } = context, unproven = [{ id: 'capped', sha256: null, unproven: 3, since: new Date().toISOString(), seq: 1 }];
  const foreign = path.join(incidents(root), 'producers', 'paseo-rooms', SERVER_ID, 'records');
  for (const agent of [a, 'agent-b']) writeFileSync(path.join(root, 'handover', `${context.ids[agent]}.json`), JSON.stringify({ version: 1, messages: unproven }));
  await faulty(root, `${a}/handover`, 'local.wake_failed');
  await faulty(root, 'agent-b/handover', 'local.wake_failed');
  const remote = { ...open(root, `${a}/handover`), id: 'remote', kind: 'remote-delivery', target: 'x', scope: 'remote', causes: [{ code: 'remote.seat_removed', current: true }], card: { template: 'remote-delivery', fields: { room: null, seat: null, since: new Date().toISOString(), messages: null } } };
  assert.deepEqual(checkRecord(remote), []);
  writeFileSync(path.join(foreign, 'remote.json'), JSON.stringify(remote));
  assert.equal((await runRooms(root, ['disconnect', a])).code, 0);
  await until(() => records(root, `${a}/handover`)[0].state === 'tracking_changed', 'the closed record');
  assert.ok(open(root, 'agent-b/handover'));
  configurePaseo(root, undefined);
  await plugin.cleanup();
  assert.equal(records(root, 'agent-b/handover')[0].state, 'tracking_changed');
  assert.equal(readHealth(root).state, 'retired');
  assert.deepEqual(open(root, 'x'), remote);
  assert.ok(room && paseo);
});

test('a record that cannot be written stops neither the health file nor the polling', { skip: process.platform === 'win32' }, async t => {
  const context = await withPaseo(t), { root, room, plugin, ids } = context, folder = path.dirname(pluginHealthFile(root)), elsewhere = path.join(path.dirname(root), 'elsewhere');
  await until(() => existsSync(pluginHealthFile(root)), 'the health file');
  mkdirSync(elsewhere);
  symlinkSync(elsewhere, path.join(folder, 'records'));
  writeFileSync(path.join(root, 'handover', `${ids[a]}.json`), JSON.stringify({ version: 1, messages: [{ id: 'capped', sha256: null, unproven: 3, since: new Date().toISOString(), seq: 1 }] }));
  await until(() => plugin.lines.some(line => line.includes('a record was not written')), 'the log line');
  await nextTick(root);
  await nextTick(root);
  await allPoll(room, [a]);
  assert.equal(plugin.lines.filter(line => line.includes('a record was not written')).length, 1);
  assert.deepEqual(readdirSync(elsewhere), []);
});

// Time, with a clock of its own: ticks of a minute, and no plugin.

function watch(t) {
  const root = path.join(path.dirname(scratch(t)), 'incidents'), lines = [], world = { expected: true, state: 'running', good: true };
  const make = () => new LocalFaults({ root, instance: SERVER_ID, tickSeconds: 60, log: line => lines.push(line) });
  let faults = make(), last = null;
  const tick = now => {
    if (world.good) last = now;
    faults.evaluate([{ target: 's', labels: { room: 'R', seat: 'S' }, expected: world.expected, polling: { good_at: world.started ? null : last, failing: !world.good, stopped: world.state === 'stopped', inbox_full: world.state === 'full' }, handover: null }], now);
    return open2();
  };
  const all = () => readIncidents(root).instances.flatMap(item => item.records), open2 = () => all().find(record => record.state === 'open') ?? null;
  return { world, tick, all, lines, restart: () => { faults = make(); }, run: (from, to) => { let record = null; for (let minute = from; minute <= to; minute++) record = tick(T + minute * MINUTE); return record; } };
}

test('ten minutes without a successful poll are a fault, also if none worked since the start', t => {
  for (const started of [false, true]) {
    const { world, run, tick } = watch(t);
    Object.assign(world, { started, good: true });
    assert.equal(tick(T), null);
    world.good = false;
    assert.equal(run(1, 9), null, 'no time of a successful poll is no fault by itself');
    const record = run(10, 10);
    assert.deepEqual([codes(record), record.alert.group, record.target, record.card.fields.since], [['local.polling_stopped'], `not_receiving:${SERVER_ID}`, 's', new Date(T).toISOString()]);
  }
});

test('a suspend restarts the count, and the failure must be seen again after the wake', t => {
  const { world, run, tick } = watch(t);
  tick(T);
  world.good = false;
  assert.equal(run(1, 8), null);
  // Asleep for an hour. The first tick after it comes at once, and then one each minute.
  assert.equal(run(68, 77), null);
  assert.deepEqual(codes(run(78, 78)), ['local.polling_stopped']);
  // A gap of two intervals is not a suspend.
  const other = watch(t);
  other.tick(T);
  other.world.good = false;
  assert.equal(other.run(1, 4), null);
  assert.equal(other.run(6, 9), null);
  assert.deepEqual(codes(other.run(10, 10)), ['local.polling_stopped']);
});

test('a polling fault survives a restart as one record and closes after ten good minutes', t => {
  const { world, run, tick, all, restart } = watch(t);
  tick(T);
  world.good = false;
  const { id } = run(1, 10);
  restart();
  world.started = true;
  assert.equal(run(12, 13).id, id);
  Object.assign(world, { good: true, started: false });
  assert.equal(run(14, 14).alert.hold_reason, 'clearing');
  const before = run(15, 15);
  assert.equal(run(16, 16).revision, before.revision, 'nothing new is not written');
  assert.ok(run(17, 23));
  assert.equal(run(24, 24), null);
  assert.deepEqual(all().map(record => [record.id, record.state]), [[id, 'recovered']]);
});

test('a paused seat has no fault, and gets its ten minutes again when it resumes', t => {
  const { world, run, tick, all } = watch(t);
  tick(T);
  world.good = false;
  run(1, 10);
  world.expected = false;
  assert.equal(run(11, 30), null);
  assert.deepEqual(all().map(record => record.state), ['tracking_changed']);
  world.expected = true;
  assert.equal(run(31, 40), null);
  assert.ok(run(41, 41));
});

// The size of a record.

function bigList(t) {
  const root = path.join(path.dirname(scratch(t)), 'incidents'), faults = new LocalFaults({ root, instance: SERVER_ID, tickSeconds: 60 });
  const tick = (now, ids) => faults.evaluate([{ target: 's', labels: {}, expected: true, polling: { good_at: now, failing: false, stopped: false, inbox_full: false }, handover: { faults: ids.map(message => ({ message, code: 'local.wake_failed', at: now })), unread: ids, present: new Set(ids) } }], now);
  return { root, tick, all: () => readIncidents(root) };
}
const minted = count => Array.from({ length: count }, () => randomUUID());

test('a record of very many messages can still be read, and does not claim what it could not name', t => {
  const { tick, all } = bigList(t), ids = minted(6500);
  tick(T, ids);
  const { instances: [{ records: [record] }], skipped } = all();
  assert.deepEqual([skipped, record?.state, record?.card.fields.messages], [[], 'open', 2501]);
  for (let minute = 1; minute <= 12; minute++) tick(T + minute * MINUTE, []);
  assert.deepEqual(all().instances[0].records.map(item => item.state), ['outcome_unknown']);
});

test('settled messages and long ids do not make a record grow', t => {
  const { root, tick, all } = bigList(t), odd = Array.from({ length: 1000 }, (_item, index) => `${index}${'\u0001'.repeat(500)}`);
  for (const [minute, ids] of [...Array.from({ length: 8 }, () => minted(1000)), odd, minted(1000)].entries()) {
    tick(T + minute * MINUTE, ids);
    const { instances: [{ records: [record] }], skipped } = all();
    assert.deepEqual([skipped, record.card.fields.messages], [[], 1000]);
  }
  for (let minute = 10; minute <= 21; minute++) tick(T + minute * MINUTE, []);
  assert.deepEqual(all().instances[0].records.map(item => [item.state, item.card.fields.messages]), [['recovered', 0]]);
  // A record that readers skip is at least in the log.
  const lines = [], folder = path.join(root, 'producers', 'paseo-rooms', SERVER_ID, 'records');
  writeFileSync(path.join(folder, 'bad.json'), '{');
  new LocalFaults({ root, instance: SERVER_ID, tickSeconds: 60, log: line => lines.push(line) }).evaluate([], T);
  assert.deepEqual(lines, ['skipped an own record file=bad.json (file): not_json']);
});

test('P2-4: 2,500 distinct 98-CJK-char UTF-8 ids fit within MAX_BYTES and round-trip cleanly', t => {
  const root = path.join(path.dirname(scratch(t)), 'incidents'), lines = [];
  const faults = new LocalFaults({ root, instance: SERVER_ID, tickSeconds: 60, log: line => lines.push(line) });
  const ids = Array.from({ length: 2500 }, (_item, index) => `${'漢'.repeat(97)}${String.fromCodePoint(0x4e00 + index)}`);
  faults.evaluate([{ target: 's', labels: {}, expected: true, polling: { good_at: T, failing: false, stopped: false, inbox_full: false },
    handover: { faults: ids.map(message => ({ message, code: 'local.wake_failed', at: T })), unread: ids, present: new Set(ids) } }], T);
  assert.ok(!lines.some(line => line.includes('record_too_large')), lines.join('\n'));
  const { instances, skipped } = readIncidents(root);
  assert.deepEqual(skipped, []);
  assert.equal(instances.length, 1);
  assert.equal(instances[0].records.length, 1);
  const [record] = instances[0].records;
  assert.deepEqual(checkRecord(record), []);
  assert.equal(record.card.fields.messages, 2500);
  const folder = path.join(root, 'producers', 'paseo-rooms', SERVER_ID, 'records');
  const [file] = readdirSync(folder);
  assert.ok(readFileSync(path.join(folder, file)).length <= MAX_BYTES);
});

test('P3-1: 1,500 failed + unsaved messages are deduplicated and close as recovered', t => {
  const root = path.join(path.dirname(scratch(t)), 'incidents');
  const faults = new LocalFaults({ root, instance: SERVER_ID, tickSeconds: 60 });
  const ids = minted(1500), connection = { connection_id: '00000000-0000-4000-8000-000000000001' };
  let unsaved = 'EACCES', remaining = ids;
  const handover = {
    problems: () => ({ unconfirmed: [], unavailable: [], damaged: { lists: 0, messages: 0 }, unsaved }),
    lost: () => [],
    repeating: () => [],
  };
  const wakes = {
    failed: () => remaining.map(id => ({ id })),
    missing: () => [],
    unreadMessages: () => remaining.map(id => ({ id })),
  };
  const tick = now => {
    const seat = { client: { row: { staged: remaining.map(id => ({ resource: { id } })) } } };
    faults.evaluate([{ target: 's', labels: {}, expected: true, polling: { good_at: now, failing: false, stopped: false, inbox_full: false },
      handover: handoverOf({ handover, wakes, agentId: a, connection, seat, now }) }], now);
  };
  tick(T);
  const [opened] = readIncidents(root).instances[0].records;
  assert.equal(opened.card.fields.messages, 1500);
  assert.ok(!opened.evidence.messages.some(item => item.id === 'more-messages'));
  unsaved = null;
  remaining = [];
  for (let minute = 1; minute <= 12; minute++) tick(T + minute * MINUTE);
  assert.deepEqual(readIncidents(root).instances[0].records.map(record => record.state), ['recovered']);
});
