// Results of the agent's own commands that the connector no longer knows: it keeps the ids of the last 200 commands.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { handoverOf, LocalFaults } from '../server/faults.mjs';
import { Health } from '../server/health.mjs';
import { readIncidents } from '../server/incidents.mjs';
import { FakeRoom } from '../test-support/fake-room.mjs';
import { allPoll, FakePaseo, incidents, openRequest, readHealth, runRooms, SERVER_ID, start } from '../test-support/plugin.mjs';
import { ShimClient } from '../test-support/shim.mjs';
import { changeRecord, connectorSource, readRecord, saveSeat, scratch, stopBeforeRemoval, until } from '../test-support/storage.mjs';

Health.tickSeconds = 1;
const a = '11111111-2222-4333-8444-555555555555', b = '22222222-2222-4333-8444-555555555555', MINUTE = 60000;
const KNOWN = 200, commands = count => Array.from({ length: count }, () => randomUUID());
const all = root => JSON.parse(readFileSync(path.join(root, 'bindings.json'), 'utf8'));
const saved = (root, agent = a) => all(root).agents[agent].connections[0];
const to = (paseo, agent = a) => paseo.accepted.filter(item => item.agent === agent);
const sent = (paseo, count, agent = a) => until(() => to(paseo, agent).length >= count, `message ${count} to the agent`);
const settled = (root, agent = a) => until(() => saved(root, agent).wake === null || saved(root, agent).wake?.text === null, 'the accepted wake');
const records = root => readIncidents(incidents(root)).instances.flatMap(item => item.records).filter(record => record.kind === 'handover-failed');
const codes = record => record.causes.filter(cause => cause.current).map(cause => cause.code);
const status = async (root, agent = a) => (await runRooms(root, ['status', agent])).stdout;
/** Two ticks and a look at the agent, for what must not happen. */
async function quiet(root) {
  for (let tick = 0; tick < 2; tick++) { const { last_tick } = readHealth(root); await until(() => readHealth(root).last_tick > last_tick, 'the next tick'); }
  await delay(250);
}

/** A seat as an earlier process left it: old results in the inbox, then perhaps a message, and the ids of `own` later commands. */
async function left(t, { results = 3, message = false, own = KNOWN, numbers = () => ({}) } = {}) {
  const root = scratch(t), room = new FakeRoom(), connection = await saveSeat({ root, room, agentId: a });
  for (let index = 0; index < results; index++) room.post('commandResult', '', { resource: 'command' });
  const last = room.lastSeq;
  if (message) room.post('postMessage', 'real');
  changeRecord(root, a, connection, { cursor: room.lastSeq, staged: room.events.map(({ only, ...event }) => event), own_commands: commands(own) });
  const bindings = all(root);
  Object.assign(bindings.agents[a].connections[0], numbers(last));
  writeFileSync(path.join(root, 'bindings.json'), JSON.stringify(bindings), { mode: 0o600 });
  return { root, room, connection, staged: () => readRecord(root, a, connection).staged.length };
}
/** The next plugin process. The end of another agent's turn gives it Paseo's API. */
async function launch(t, context) {
  const { root, room } = context, plugin = context.plugin = start(t, root, room);
  context.paseo ??= new FakePaseo(plugin, { [a]: {}, [b]: {}, other: {} });
  context.paseo.plugin = plugin;
  await allPoll(room, [a]);
  await context.paseo.endTurn('other');
  await until(() => readHealth(root).seats.some(seat => seat.last_successful_poll), 'the first tick');
  return context;
}
async function tools(t, { plugin, paseo }, agent = a) {
  const { mcpServers } = await plugin.hooks['agent.open.before']({ request: openRequest(agent) }, { paseo: paseo.api }), shim = new ShimClient(mcpServers['paseo-rooms']);
  stopBeforeRemoval(t, () => shim.close());
  await shim.open();
  return shim;
}
async function isSilent({ root, paseo }, agent = a, count = 0) {
  await quiet(root);
  assert.deepEqual(to(paseo, agent).slice(count).map(item => item.text), []);
  assert.deepEqual(records(root).flatMap(codes), []);
  const connection = JSON.parse((await runRooms(root, ['status', '--json'])).stdout).connections.find(item => item.agent === agent);
  assert.deepEqual([connection.state, connection.faults], ['running', []]);
  assert.doesNotMatch(await status(root, agent), /not proven read after a reminder/);
}
/** Its wake, its reminder and its fault. */
async function isAnnounced({ root, paseo }, count = 0) {
  await sent(paseo, count + 1);
  await settled(root);
  await paseo.endTurn(a);
  await sent(paseo, count + 2);
  assert.match(to(paseo)[count + 1].text, /Reminder: 1 command result /);
  await settled(root);
  await paseo.endTurn(a);
  await until(() => records(root).some(record => codes(record).includes('local.wake_failed')), 'the fault');
}

test('the connector still keeps the ids of the last 200 commands', () => {
  assert.ok(connectorSource.includes(`own_commands??[],s.command_id].slice(-${KNOWN})`));
});

describe('an old result of its own command is no fault and wakes nobody', { concurrency: true }, () => {
  const kinds = {
    'its reminder failed under an older version': last => ({ announced_seq: last, reminded_seq: last, failed_seq: last }),
    'it was announced without a reminder': last => ({ announced_seq: last }),
    'no wake has named it': () => ({}),
  };
  for (const [name, numbers] of Object.entries(kinds)) test(name, async t => {
    const context = await launch(t, await left(t, { numbers }));
    await isSilent(context);
    // Nothing was confirmed or thrown away for this.
    assert.deepEqual([context.staged(), context.room.acknowledged], [3, []]);
  });

  test('beside an unread message, which alone is named', async t => {
    const context = await launch(t, await left(t, { message: true, numbers: last => ({ announced_seq: last }) })), { root, paseo } = context;
    await sent(paseo, 1);
    assert.match(to(paseo)[0].text, /1 new message /);
    assert.doesNotMatch(to(paseo)[0].text, /command/);
    await settled(root);
    await paseo.endTurn(a);
    await sent(paseo, 2);
    assert.match(to(paseo)[1].text, /Reminder: 1 message /);
    assert.doesNotMatch(to(paseo)[1].text, /command/);
    await settled(root);
    await paseo.endTurn(a);
    const record = await until(() => records(root).find(item => codes(item).includes('local.wake_failed')), 'the fault of the message');
    assert.equal(record.card.fields.messages, 1);
    assert.match(await status(root), /not proven read after a reminder: 1/);
  });

  test('with 199 known commands nothing was pushed out of the list, so a result that is not in it is announced', async t => {
    await isAnnounced(await launch(t, await left(t, { results: 1, own: KNOWN - 1 })));
  });

  test('after 200 pages of the history that the agent read, and ac_messages still gives it', async t => {
    const context = await launch(t, await left(t, { results: 0, own: 0 })), { root, room, connection, paseo } = context;
    const shim = await tools(t, context);
    await paseo.startTurn(a);
    const change = { event_id: 'event-1', text: 'note', reason: 'reason', evidence: [] };
    for (let index = 0; index < 2; index++) assert.equal((await shim.call('ac_history_annotate', change)).status, 'committed');
    for (let index = 0; index < KNOWN; index++) assert.equal((await shim.call('ac_read', { kind: 'history' })).status, 'ok');
    await until(() => { const row = readRecord(root, a, connection); return row.cursor === room.lastSeq && row.staged.length === 2 && row.own_commands.length === KNOWN; }, 'the confirmation of the pages');
    await shim.close();
    await context.plugin.cleanup();
    await paseo.endTurn(a).catch(() => {});
    const before = to(paseo).length;
    await launch(t, context);
    await isSilent(context, a, before);
    assert.equal(context.staged(), 2);
    const answer = await (await tools(t, context)).call('ac_messages');
    assert.deepEqual([answer.command_results.map(item => item.result.status), answer.remaining], [['committed', 'committed'], 0]);
  });
});

describe('a seat that is opened again in the same process', { concurrency: true }, () => {
  test('after a pause an old result stays silent, and a lost answer from this process stays a fault', async t => {
    const context = await launch(t, await left(t)), { root, room, paseo } = context;
    await isSilent(context);
    room.post('commandResult', '', { resource: 'command' });
    await isAnnounced(context);
    const count = to(paseo).length;
    await paseo.archive(a);
    await until(() => saved(root).state === 'paused', 'the pause');
    const since = Date.now();
    await paseo.open(a);
    await allPoll(room, [a], since);
    await quiet(root);
    assert.deepEqual(to(paseo).slice(count).map(item => item.text), []);
    assert.match(await status(root), /not proven read after a reminder: 1/);
    assert.deepEqual(records(root).map(record => [record.state, record.card.fields.messages, codes(record)]), [['open', 1, ['local.wake_failed']]]);
  });

  test('after rooms move an old result stays silent, and a lost answer is announced to the new agent', async t => {
    for (const isLost of [false, true]) await t.test(isLost ? 'with a lost answer' : 'without', async t => {
      const context = await launch(t, await left(t)), { root, room, paseo } = context;
      if (isLost) { room.post('commandResult', '', { resource: 'command' }); await sent(paseo, 1); await settled(root); await paseo.endTurn(a); await sent(paseo, 2); await settled(root); }
      const answer = await runRooms(root, ['move', a, b]);
      assert.equal(answer.code, 0, answer.stderr);
      if (!isLost) return isSilent(context, b);
      await sent(paseo, 1, b);
      assert.match(to(paseo, b)[0].text, /1 (new )?command result /);
    });
  });
});

test('a lost answer that comes while the plugin runs keeps its wake, its reminder and its fault, also with a full list', async t => {
  const context = await launch(t, await left(t, { results: 0 }));
  context.room.post('commandResult', '', { resource: 'command' });
  await isAnnounced(context);
  assert.match(await status(context.root), /not proven read after a reminder: 1/);
});

/** Records with a clock of their own, one tick a minute. `failed` is what the plugin still counts as a fault. */
function watch(t, own = KNOWN) {
  const root = path.join(path.dirname(scratch(t)), 'incidents'), faults = new LocalFaults({ root, instance: SERVER_ID, tickSeconds: 60 }), begin = Date.parse('2026-12-17T08:00:00Z');
  const old = commands(3), world = { failed: [...old], staged: old.map(id => ({ event_id: `event-${id}`, resource: { kind: 'command', id } })), minute: 0 };
  const handover = { problems: () => ({ unconfirmed: [], unavailable: [], unsaved: null }), lost: () => [], repeating: () => [] };
  const wakes = { failed: () => world.failed.map(id => ({ id })), missing: () => [], unreadMessages: () => [] }, connection = { connection_id: randomUUID() };
  world.run = minutes => {
    for (let index = 0; index < minutes; index++) {
      const now = begin + world.minute++ * MINUTE, seat = { client: { row: { staged: world.staged, own_commands: commands(own) } } };
      faults.evaluate([{ target: a, labels: {}, expected: true, polling: { good_at: now, failing: false, stopped: false, inbox_full: false }, handover: handoverOf({ handover, wakes, agentId: a, connection, seat, now }) }], now);
    }
    return readIncidents(root).instances[0].records;
  };
  return world;
}

describe('a fault that an older version left open', () => {
  test('closes after ten clean minutes, although the agent has not read the old results', async t => {
    const world = watch(t);
    assert.deepEqual(world.run(1).map(record => [record.state, record.card.fields.messages]), [['open', 3]]);
    world.failed = [];
    assert.deepEqual(world.run(10).map(record => record.state), ['open']);
    assert.deepEqual(world.run(2).map(record => record.state), ['recovered']);
  });

  test('closes in the same way if it is older than seven days', async t => {
    const world = watch(t);
    world.run(1);
    world.minute += 10 * 24 * 60;
    world.failed = [];
    assert.deepEqual(world.run(14).map(record => record.state), ['recovered']);
  });

  test('stays open for a real message in it until that is read', async t => {
    const world = watch(t), message = { event_id: 'event-m', resource: { kind: 'message', id: 'm' } };
    world.staged.push(message);
    world.failed.push('m');
    assert.deepEqual(world.run(1).map(record => record.card.fields.messages), [4]);
    world.failed = ['m'];
    assert.deepEqual(world.run(20).map(record => [record.state, record.card.fields.messages]), [['open', 1]]);
    // Still unread, but no fault at the moment, as right after a start.
    world.failed = [];
    assert.deepEqual(world.run(20).map(record => [record.state, record.card.fields.messages]), [['open', 1]]);
    world.staged.pop();
    assert.deepEqual(world.run(13).map(record => record.state), ['recovered']);
  });

  test('stays open while the list holds fewer than 200 commands', async t => {
    const world = watch(t, KNOWN - 1);
    world.run(1);
    world.failed = [];
    assert.deepEqual(world.run(20).map(record => record.state), ['open']);
  });

  test('is no longer in rooms status after the update', async t => {
    const context = await left(t, { numbers: last => ({ announced_seq: last, reminded_seq: last, failed_seq: last }) }), { root } = context;
    const messages = readRecord(root, a, context.connection).staged.map(event => event.resource.id), now = Date.now() - 5 * MINUTE;
    new LocalFaults({ root: incidents(root), instance: SERVER_ID, tickSeconds: 1 }).evaluate([{ target: a, labels: {}, expected: true, polling: { good_at: now, failing: false, stopped: false, inbox_full: false },
      handover: { faults: messages.map(message => ({ message, code: 'local.wake_failed', at: now })), unread: messages, present: new Set(messages) } }], now);
    assert.deepEqual(records(root).map(record => [record.state, record.card.fields.messages]), [['open', 3]]);
    await launch(t, context);
    await isSilent(context);
    assert.deepEqual(records(root).map(record => [record.state, record.alert.hold_reason, record.card.fields.messages]), [['open', 'clearing', 0]]);
  });
});
