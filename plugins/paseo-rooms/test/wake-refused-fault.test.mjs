// Refused wakes in `rooms status`, on the page and in the incident records, and how that meets the other new lines.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { viewOf } from '../client/view.mjs';
import { LocalFaults } from '../server/faults.mjs';
import { Health } from '../server/health.mjs';
import { LIMITS } from '../server/incident-state.mjs';
import { checkRecord, readIncidents } from '../server/incidents.mjs';
import { REFUSED_FAULT } from '../server/refused.mjs';
import { fakeAuthor } from '../test-support/fake-room.mjs';
import { connected, from, to as target } from '../test-support/moves.mjs';
import { allPoll, incidents, openRequest, runRooms, SERVER_ID, start, withPaseo } from '../test-support/plugin.mjs';
import { ShimClient } from '../test-support/shim.mjs';
import { changeRecord, readRecord, scratch, stopBeforeRemoval, until } from '../test-support/storage.mjs';

const a = 'agent-a', CODE = 'local.wake_refused', FAILED = 'local.wake_failed', MINUTE = 60000, LONG = 10 * MINUTE;
const T = Date.parse('2026-12-17T08:00:00Z'), at = minute => T + minute * MINUTE, iso = minute => new Date(at(minute)).toISOString();
const codes = record => record?.causes.filter(cause => cause.current).map(cause => cause.code) ?? [];
const SECRET = 'usage limit of Robin at robin@lindenhof.example', limit = { kind: 'failed', error: { message: SECRET, code: 'limit_robin' } };

/** One target with a clock of its own: one tick a minute. `world` is what `handoverOf` would say. */
function watch(t) {
  const root = path.join(path.dirname(scratch(t)), 'incidents'), world = { waiting: [], failed: [], unread: [], refusing: false, open: true };
  const make = () => new LocalFaults({ root, instance: SERVER_ID, tickSeconds: 60 });
  let faults = make();
  const all = () => readIncidents(root).instances.flatMap(item => item.records);
  const tick = minute => {
    const { waiting, failed, unread, refusing, open } = world;
    const list = open ? [...waiting.map(message => ({ message, code: CODE, at: at(0) })), ...failed.map(message => ({ message, code: FAILED, at: at(0) }))] : [];
    faults.evaluate([{ target: 's', labels: { room: 'R', seat: 'S' }, expected: open, polling: { good_at: at(minute), failing: false, stopped: false, inbox_full: false, expires_at: null },
      handover: { faults: list, unread: open ? unread : [], present: open ? new Set(unread) : null, refusing } }], at(minute));
    for (const record of all()) assert.deepEqual(checkRecord(record), []);
    return all().find(record => record.kind === 'handover-failed' && record.state === 'open') ?? null;
  };
  return { world, all, tick, restart: () => { faults = make(); }, run: (first, last) => { let record = null; for (let minute = first; minute <= last; minute++) record = tick(minute); return record; } };
}

test('the record: open while the wakes are refused, over when the agent works, although the message is still unread', t => {
  const { world, tick, run, all } = watch(t);
  Object.assign(world, { waiting: ['m1'], unread: ['m1'], refusing: true });
  const record = tick(6);
  assert.deepEqual([codes(record), record.target, record.alert.eligible_at], [[CODE], 's/handover', iso(0)]);
  assert.deepEqual(record.card.fields, { room: 'R', seat: 'S', since: iso(0), messages: 1 });
  Object.assign(world, { waiting: ['m1', 'm2'], unread: ['m1', 'm2'] });
  assert.deepEqual([tick(7).id, tick(8).card.fields.messages], [record.id, 2]);
  Object.assign(world, { waiting: [], refusing: false });
  const worked = tick(9);
  assert.deepEqual([worked.id, codes(worked), worked.alert.hold_reason], [record.id, [], 'clearing']);
  assert.equal(run(10, 20), null);
  assert.deepEqual(all().map(item => item.state), ['recovered']);
});

test('the record: a closed seat and a restart keep it, and work of the agent meanwhile ends it', t => {
  const { world, tick, restart } = watch(t);
  Object.assign(world, { waiting: ['m1'], unread: ['m1'], refusing: true });
  const { id } = tick(6);
  world.open = false;
  assert.deepEqual([tick(7).id, codes(tick(8))], [id, [CODE]]);
  restart();
  assert.deepEqual([tick(9).id, codes(tick(10))], [id, [CODE]]);
  world.refusing = false;
  assert.deepEqual([tick(11).id, codes(tick(12))], [id, []]);
});

test('the record: after the last try the old cause takes over in the same record; nothing left to wake for ends it too', t => {
  const { world, tick } = watch(t);
  Object.assign(world, { waiting: ['m1'], unread: ['m1'], refusing: true });
  const { id } = tick(6);
  Object.assign(world, { waiting: [], failed: ['m1'], refusing: false });
  const last = tick(7);
  assert.deepEqual([last.id, codes(last), last.card.fields.messages], [id, [FAILED], 1]);
  const other = watch(t);
  Object.assign(other.world, { waiting: ['m1'], unread: ['m1'], refusing: true });
  other.tick(6);
  other.world.waiting = [];
  assert.deepEqual(codes(other.tick(7)), []);
});

const file = root => path.join(root, 'bindings.json');
const saved = (root, agentId = a) => JSON.parse(readFileSync(file(root), 'utf8')).agents[agentId].connections[0];
const sent = (paseo, agentId = a) => paseo.accepted.filter(item => item.agent === agentId);
const status = async (root, ...args) => (await runRooms(root, ['status', ...args])).stdout;
const refusal = text => text.split('\n').find(line => line.startsWith("  The agent's model or app refused"));
const refuse = (paseo, agentId = a) => paseo.endTurn(agentId, 'error', { turnId: paseo.agent(agentId).turn ?? 'turn', outcome: limit });
const recordsOf = (root, agentId = a) => readIncidents(incidents(root)).instances.flatMap(item => item.records).filter(record => record.target === `${agentId}/handover`);
/** Refuses wakes until `count` in a row were refused. */
async function refused(root, paseo, count, agentId = a) {
  for (let number = saved(root, agentId).refused?.count ?? 0; number < count; number++) {
    const before = sent(paseo, agentId).length;
    if (number > 0 || before === 0) await until(() => sent(paseo, agentId).length > (number > 0 ? before - 1 : 0) && saved(root, agentId).wake?.text === null, `wake ${number + 1}`);
    await refuse(paseo, agentId);
    await until(() => saved(root, agentId).refused?.count === number + 1, `refusal ${number + 1}`);
  }
}
const options = (...refusedPausesMs) => ({ wakeOptions: { refusedPausesMs, refusedSureMs: 60 } });
const fault = "fault: the agent's model or app keeps refusing its wakes";
const page = async plugin => viewOf(await plugin.calls.read({ agent: a })).fault;

const { tickSeconds } = Health, { noPoll } = LIMITS;
describe('with the plugin', { concurrency: 4 }, () => {
test.before(() => { Health.tickSeconds = 1; });
test.after(() => { Health.tickSeconds = tickSeconds; LIMITS.noPoll = noPoll; });

test('the status says it from the first refusal on, the third is a fault everywhere, and work of the agent ends both', async t => {
  assert.equal(REFUSED_FAULT, 3);
  const { root, room, paseo, plugin } = await withPaseo(t, {}, options(400, 2500, LONG, LONG));
  room.post('postMessage', 'The hedge at Lindenhof');
  await refused(root, paseo, 1);
  const first = await status(root, a), began = saved(root).refused.since;
  assert.match(refusal(first), /^ {2}The agent's model or app refused the last wake, so its room messages still wait\. The next try (?:comes in 1 minute, at \d{4}-\d\d-\d\d \d\d:\d\d UTC|is due now, or as soon as the agent is free)\. The agent's chat shows the reason, for example a usage limit\. When that is solved, send the agent any message\.$/);
  assert.ok(refusal(await status(root)), 'in the list of all agents too');
  await refused(root, paseo, 2);
  const second = await status(root, a);
  assert.match(refusal(second), /refused the last 2 wakes in a row/);
  assert.ok(!second.includes('fault:') && !first.includes('fault:'), second);
  assert.deepEqual([recordsOf(root), (await page(plugin)).text?.includes('refused') ?? false], [[], false]);
  await refused(root, paseo, 3);
  const { since, at: next } = saved(root).refused;
  assert.ok(since === began && since < next && since <= Date.now(), 'since the first refusal');
  const third = await until(async () => { const text = await status(root, a); return text.includes(fault) && text; }, 'the fault', 10000);
  assert.ok(refusal(third).includes(`refused the last 3 wakes in a row, so its room messages still wait. The next try comes in `), third);
  assert.ok(refusal(third).includes(`, at ${new Date(next).toISOString().slice(0, 16).replace('T', ' ')} UTC.`), third);
  const [record] = recordsOf(root);
  assert.deepEqual([codes(record), record.card.fields.messages, record.card.fields.since], [[CODE], 1, new Date(since).toISOString()]);
  const shown = await page(plugin);
  assert.equal(shown.isHealthy, false);
  assert.match(shown.text, /The model or app of our agent refused the last 3 wakes in a row, so its room messages still wait\. The next try comes on .* UTC\. The agent's chat shows the reason, for example a usage limit\./);
  // Neither the text or the code of the error nor anything from the room. A code of digits could stand in a random id by chance.
  for (const text of [first, second, third, JSON.stringify(record), shown.text, plugin.lines.join('\n')]) assert.doesNotMatch(text, /robin|lindenhof/i);
  await paseo.startTurn(a);
  await paseo.endTurn(a);
  await until(() => !saved(root).refused, 'the end of the pause');
  const after = await status(root, a);
  assert.ok(!refusal(after) && !after.includes(fault), after);
  assert.doesNotMatch((await page(plugin)).text ?? '', /refused/);
  await until(() => codes(recordsOf(root)[0]).length === 0, 'the cause that has ended', 5000);
  assert.equal(recordsOf(root)[0].id, record.id);
});

test('a refused reminder stays a fault while its next try runs', async t => {
  const { root, room, paseo } = await withPaseo(t, {}, options(150, 150, 1500, LONG));
  room.post();
  await until(() => sent(paseo).length === 1, 'the wake');
  await paseo.endTurn(a);
  await until(() => sent(paseo).length === 2, 'the reminder');
  await refused(root, paseo, 3);
  await until(() => codes(recordsOf(root)[0]).includes(CODE), 'the fault', 5000);
  const updated = () => recordsOf(root)[0].evidence.causes[CODE];
  await until(() => sent(paseo).length === 5 && saved(root).wake?.text === null, 'the next try', 5000);
  for (const end = Date.now() + 2500; Date.now() < end; await allPoll(room, [a], Date.now())) assert.equal(updated().proof, null);
});

test('after the last try it stays a fault as before', async t => {
  const { root, room, paseo } = await withPaseo(t, {}, options(100, 100, 2500));
  room.post();
  await refused(root, paseo, 3);
  await until(() => codes(recordsOf(root)[0]).includes(CODE), 'the fault', 5000);
  await until(() => sent(paseo).length === 4 && saved(root).wake?.text === null, 'the last try', 5000);
  await refuse(paseo);
  await until(() => codes(recordsOf(root)[0]).join() === FAILED, 'the old cause', 5000);
  const text = await status(root, a);
  assert.ok(!refusal(text) && text.includes('not proven read after a reminder: 1'), text);
  assert.equal(recordsOf(root).length, 1);
});

test('rooms disconnect ends it, and an archived agent gets no time of a next try', async t => {
  const { root, room, paseo, plugin } = await withPaseo(t, {}, options(100, 100, LONG));
  room.post();
  await refused(root, paseo, 3);
  await until(() => codes(recordsOf(root)[0]).includes(CODE), 'the fault', 5000);
  await plugin.hooks['agent.archive.after']({ agent: { id: a } }, { paseo: paseo.api });
  await until(() => saved(root).state === 'paused', 'the pause of the seat');
  assert.match(refusal(await status(root, a)), /The tries go on when this connection is active again\./);
  assert.match((await page(plugin)).text, /The plugin tries again when the connection is active\./);
  assert.equal((await runRooms(root, ['disconnect', a])).code, 0);
  assert.deepEqual(recordsOf(root).map(item => item.state), ['tracking_changed']);
});

test('rooms move ends it: the new agent has neither the line nor the fault', async t => {
  const context = await connected(t, options(100, 100, LONG)), { root, room, paseo } = context;
  room.post();
  await refused(root, paseo, 3, from);
  await until(() => codes(recordsOf(root, from)[0]).includes(CODE), 'the fault', 5000);
  const moved = await runRooms(root, ['move', from, target]);
  assert.equal(moved.code, 0, moved.stderr);
  await until(() => sent(paseo, target).length === 1, 'the wake of the new agent', 5000);
  const text = await status(root);
  assert.ok(!refusal(text) && !text.includes(fault), text);
  assert.deepEqual([recordsOf(root, from).map(item => item.state), recordsOf(root, target)], [['tracking_changed'], []]);
});

test('a restart in the pause keeps the count, the time and the fault, and does not count the agent\'s own messages', async t => {
  const context = await withPaseo(t, {}, options(100, 100, LONG)), { root, room, ids, paseo } = context;
  room.post();
  room.post('postMessage', 'Mine', { author: fakeAuthor(readRecord(root, a, ids[a]).agent_id, a) });
  await refused(root, paseo, 3);
  await until(() => codes(recordsOf(root)[0]).includes(CODE), 'the fault', 5000);
  const before = saved(root).refused, [{ id }] = recordsOf(root);
  await context.plugin.cleanup();
  const plugin = paseo.plugin = start(t, root, room, options(100, 100, LONG));
  await plugin.hooks['agent.turn.before']({ agent: { id: 'agent-other' }, turnId: 'other' }, { paseo: paseo.api });
  await until(async () => (await status(root, a)).includes(fault), 'the fault after the restart', 10000);
  assert.deepEqual(saved(root).refused, before);
  // More than two ticks of the new process: the record on disk may be that of the old one until then.
  await delay(2500);
  await until(() => recordsOf(root)[0].card.fields.messages === 1 && codes(recordsOf(root)[0]).includes(CODE), 'one message', 5000);
  assert.deepEqual(recordsOf(root).map(item => item.id), [id]);
});

test('the position stays before what waits in a pause, set by the owner or after a refusal', async t => {
  const context = await withPaseo(t, {}, options(LONG)), { root, room, ids, paseo } = context;
  const position = async () => Number(/^ {2}Position in the room: (\d+)\./m.exec(await status(root, a))?.[1]);
  const fetched = async seq => { await until(() => readRecord(root, a, ids[a]).cursor >= seq, `event ${seq}`); await allPoll(room, [a], Date.now()); };
  const read = async () => {
    const { mcpServers } = await paseo.plugin.hooks['agent.open.before']({ request: openRequest(a) }, { paseo: paseo.api }), shim = new ShimClient(mcpServers['paseo-rooms']);
    stopBeforeRemoval(t, () => shim.close());
    await shim.open();
    await paseo.startTurn(a);
    paseo.record(a, await shim.call('ac_messages'));
    await until(() => readRecord(root, a, ids[a]).staged.length === 0, 'the confirmation');
    await paseo.endTurn(a);
  };
  assert.equal((await runRooms(root, ['wake-delay', a, '300'])).code, 0);
  room.post(); room.post();
  await fetched(2);
  await until(() => saved(root).first_waiting, 'the pause of the owner');
  assert.deepEqual([await position(), sent(paseo).length], [0, 0]);
  await read();
  await until(async () => await position() === 2, 'the position after the read');
  assert.equal((await runRooms(root, ['wake-delay', a, '0'])).code, 0);
  room.post();
  await fetched(3);
  await refused(root, paseo, 1);
  room.post();
  await fetched(4);
  assert.equal(await position(), 2, 'before the message whose wake was refused, and the one that came in the pause');
  await read();
  await until(async () => await position() === 4, 'the position after the second read');
});
});

test('all new lines at once: each stands for itself, and each keeps its place', async t => {
  Health.tickSeconds = 1; LIMITS.noPoll = 1500;
  t.after(() => { Health.tickSeconds = tickSeconds; LIMITS.noPoll = noPoll; });
  const pauses = options(100, 100, LONG), context = await withPaseo(t, {}, pauses), { root, room, ids, paseo } = context;
  await context.plugin.cleanup();
  const ends = new Date(Date.now() + 10.5 * 60 * MINUTE).toISOString();
  changeRecord(root, a, ids[a], { expires_at: ends });
  room.onRenewal = () => { throw new TypeError('fetch failed'); };
  context.plugin = paseo.plugin = start(t, root, room, pauses);
  await context.plugin.hooks['agent.turn.before']({ agent: { id: 'agent-other' }, turnId: 'other' }, { paseo: paseo.api });
  assert.equal((await runRooms(root, ['wake-delay', a, '1'])).code, 0);
  room.post();
  await refused(root, paseo, 3);
  // A try to renew that has just failed shows the seat as reconnecting until its next good poll.
  const text = await until(async () => { const all = await status(root, a); return all.includes('  connected, ') && all.includes(fault) && all.includes('not been renewed') && all; }, 'both faults on a seat that receives', 15000);
  t.diagnostic(text);
  const lines = text.trimEnd().split('\n').filter(line => line.startsWith('agent-a') || line.startsWith('  '));
  assert.match(lines[0], /^agent-a {2}"Fake room" {2}connected, unread events: 1, wakes: 3, wake delay: 1 s, fault: .*, fault: /);
  assert.deepEqual(lines.slice(-3).map(line => /^ {2}(It ends in|The agent's model or app refused|Position in the room: 0\.)/.exec(line)?.[1]), ['It ends in', "The agent's model or app refused", 'Position in the room: 0.']);
  const shown = (await page(context.plugin)).text;
  assert.ok(shown.includes('could not be renewed') && shown.includes('refused the last 3 wakes'), shown);
  assert.deepEqual(readIncidents(incidents(root)).instances.flatMap(item => item.records).filter(item => item.state === 'open').map(item => [item.kind, codes(item).join()]).sort(),
    [['handover-failed', CODE], ['not-receiving', 'local.renewal_overdue']]);
});

test('a new refusal right after the agent worked is no fault before the third, also while the old one is still recorded', async t => {
  Health.tickSeconds = 1;
  t.after(() => { Health.tickSeconds = tickSeconds; });
  const { root, room, paseo, plugin } = await withPaseo(t, {}, options(100, 100, LONG));
  room.post();
  await refused(root, paseo, 3);
  await until(async () => (await status(root, a)).includes(fault), 'the fault', 10000);
  // No tick from here on, so the record still says what was.
  t.mock.method(LocalFaults.prototype, 'evaluate', () => {});
  await paseo.startTurn(a);
  await paseo.endTurn(a);
  await until(() => !saved(root).refused && sent(paseo).length === 4 && saved(root).wake?.text === null, 'the wake after the pause');
  await refuse(paseo);
  await until(() => saved(root).refused?.count === 1, 'the new refusal');
  const text = await status(root, a);
  assert.ok(refusal(text).includes('refused the last wake,') && !text.includes(fault), text);
  assert.doesNotMatch((await page(plugin)).text ?? '', /refused/);
});

const onPage = (refused, more) => viewOf({ connections: [{ agent_id: a, room_name: 'R', state: 'running', faults: [CODE], handover: {}, refused, ...more }], agent: a, list: null }).fault.text;
test('the page names the number of wakes as one would say it', () => {
  assert.match(onPage({ count: 1, next_at: null }), /refused the last wake, so/);
  assert.match(onPage({ count: 3, next_at: null }), /refused the last 3 wakes in a row, so/);
});

test('the page promises no try that does not come', () => {
  const unreadable = onPage({ count: 3, next_at: null, no_try: 'list_not_readable' }), damaged = onPage({ count: 3, next_at: null, no_try: 'list_damaged' });
  assert.match(unreadable, /in a row, so its room messages still wait\. No try comes before the list of given messages can be read again\./);
  assert.match(damaged, /in a row\. A list of given messages was damaged, so it is not known which of them still wait\. No try comes for them, only for new messages\./);
  for (const text of [unreadable, damaged]) assert.doesNotMatch(text, /next try|tries again/);
});

test('without a list too, the page says of what is past that it is past', () => {
  const text = onPage({ count: 3, next_at: iso(0) }, { faults: [CODE, 'local.renewal_overdue'], expires_at: iso(0) });
  assert.match(text, /The next try is due now\./);
  assert.match(text, /Our room connection was not renewed and ended on /);
  const later = new Date(Date.now() + 10 * MINUTE).toISOString(), ahead = onPage({ count: 3, next_at: later }, { faults: [CODE, 'local.renewal_overdue'], expires_at: later });
  assert.match(ahead, /The next try comes on /);
  assert.match(ahead, /could not be renewed and ends on /);
});
