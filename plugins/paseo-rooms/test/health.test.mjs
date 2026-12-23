import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { Health } from '../server/health.mjs';
import { checkHealth, readIncidents, ROOT_OVERRIDE } from '../server/incidents.mjs';
import { agents, allPoll, configurePaseo, incidents, paseoHome, pluginHealthFile, readHealth, runRooms, SERVER_ID, setup, shimSettings, start } from '../test-support/plugin.mjs';
import { FakeRoom } from '../test-support/fake-room.mjs';
import { ShimClient } from '../test-support/shim.mjs';
import { readRecord, scratch, stopBeforeRemoval, until } from '../test-support/storage.mjs';

const everyMinute = Health.tickSeconds;
Health.tickSeconds = 1;
const written = root => until(() => existsSync(pluginHealthFile(root)), 'the first health file');
const nextTick = (root, after = readHealth(root).last_tick) => until(() => { const health = readHealth(root); return health.last_tick > after && health; }, 'the next tick');
function changeBinding(root, agentId, change) {
  const file = path.join(root, 'bindings.json'), value = JSON.parse(readFileSync(file, 'utf8'));
  Object.assign(value.agents[agentId].connections[0], change);
  writeFileSync(file, JSON.stringify(value));
}
const seatsOf = health => Object.fromEntries(health.seats.map(({ seat, expected, reason }) => [seat, [expected, reason]]));

test('each tick writes a valid health file with the connector\'s own time of the last successful poll', async t => {
  const { root, room } = await setup(t);
  assert.equal(everyMinute, 60);
  const before = new Date().toISOString(), plugin = start(t, root, room);
  await written(root);
  await allPoll(room, agents);
  const health = await nextTick(root), { started_at, last_tick, seats, ...rest } = health;
  assert.deepEqual(checkHealth(health), []);
  assert.deepEqual(rest, { schema: 1, producer: 'paseo-rooms', instance: SERVER_ID, version: JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version, state: 'active', tick_interval_s: 1 });
  assert.deepEqual(seatsOf(health), { 'agent-a': [true, 'watched'], 'agent-b': [true, 'watched'], 'agent-c': [true, 'watched'] });
  assert.ok(started_at >= before && started_at < last_tick);
  for (const seat of seats) assert.ok(seat.last_successful_poll >= started_at && seat.last_successful_poll <= last_tick, seat.last_successful_poll);

  // Failed polls are not successful ones: the tick goes on and the time stays.
  room.offline = true;
  await until(() => plugin.lines.some(line => line.includes('is reconnecting')), 'a failed poll');
  const stuck = await nextTick(root), later = await nextTick(root);
  assert.deepEqual(later.seats, stuck.seats);
  assert.ok(later.last_tick > stuck.last_tick);
  assert.deepEqual(readdirSync(path.dirname(pluginHealthFile(root))), ['health.json'], 'no temporary file is left');
  if (process.platform !== 'win32') {
    assert.equal(statSync(pluginHealthFile(root)).mode & 0o777, 0o600);
    for (let folder = path.dirname(pluginHealthFile(root)); folder !== path.dirname(incidents(root)); folder = path.dirname(folder)) assert.equal(statSync(folder).mode & 0o777, 0o700, folder);
  }
});

test('a paused seat and an archived agent\'s seat are not expected, are not polled, and stay so after a restart', async t => {
  const { root, room } = await setup(t);
  changeBinding(root, 'agent-a', { state: 'paused' });
  changeBinding(root, 'agent-b', { state: 'paused', reason: 'agent_archived' });
  for (let run = 0; run < 2; run++) {
    rmSync(pluginHealthFile(root), { force: true });
    const since = Date.now(), plugin = start(t, root, room);
    await allPoll(room, ['agent-c'], since);
    await written(root);
    const health = await nextTick(root);
    assert.deepEqual(checkHealth(health), []);
    assert.deepEqual(seatsOf(health), { 'agent-a': [false, 'paused'], 'agent-b': [false, 'agent_archived'], 'agent-c': [true, 'watched'] });
    assert.deepEqual(health.seats.map(seat => seat.last_successful_poll !== null), [false, false, true]);
    assert.deepEqual(Object.keys(room.polls(since)), ['agent-c']);
    await plugin.cleanup();
  }
});

test('a seat whose agent left its room is not in the health file, also after a restart', async t => {
  const { root, room } = await setup(t), plugin = start(t, root, room), seatNames = () => readHealth(root).seats.map(({ seat }) => seat);
  await written(root);
  await allPoll(room, agents);
  assert.deepEqual(seatNames(), agents);
  const shim = new ShimClient(await shimSettings(plugin, 'agent-a'));
  stopBeforeRemoval(t, () => shim.close());
  await shim.open();
  assert.equal((await shim.call('disconnect_from_room')).ok, true);
  await nextTick(root);
  assert.deepEqual(seatNames(), ['agent-b', 'agent-c']);
  // The owner's command removes the connection itself.
  assert.equal((await runRooms(root, ['disconnect', 'agent-b'])).code, 0);
  await nextTick(root);
  assert.deepEqual(seatNames(), ['agent-c']);
  await plugin.cleanup();
  const { started_at } = readHealth(root), next = start(t, root, room);
  await until(() => next.lines.some(line => line.includes('agent=agent-a') && line.includes('stays closed')), 'the refusal');
  await until(() => readHealth(root).started_at !== started_at, 'the new health file');
  await nextTick(root);
  assert.deepEqual(seatNames(), ['agent-c']);
});

test('a seat that the room no longer accepts stays in the health file as expected', async t => {
  const { root, room, ids } = await setup(t), { credential } = readRecord(root, 'agent-a', ids['agent-a']);
  let refused = false;
  const plugin = start(t, root, { fetchFn: (url, init) => room.fetchFn(url, refused && init.headers.authorization === `Bearer ${credential}` ? { ...init, headers: { ...init.headers, authorization: 'Bearer unknown' } } : init) });
  await allPoll(room, agents);
  refused = true;
  await until(() => plugin.lines.some(line => line.includes('agent=agent-a') && line.includes('stopped polling')), 'the refusal');
  await written(root);
  await nextTick(root);
  assert.deepEqual(seatsOf(readHealth(root))['agent-a'], [true, 'watched']);
});

test('a plugin without seats writes its health too', async t => {
  const root = scratch(t);
  start(t, root, new FakeRoom());
  await written(root);
  const health = await nextTick(root);
  assert.deepEqual([checkHealth(health), health.state, health.seats], [[], 'active', []]);
});

for (const [name, entry, settings] of [
  ['removed', undefined], ['disabled', { source: 'directory', path: '/plugin', enabled: false }],
  ['stopped with all plugins', { source: 'directory', path: '/plugin', enabled: true }, { pluginsEnabled: false }],
]) {
  test(`a plugin that is ${name} retires, and the next start is active again`, async t => {
    const { root, room } = await setup(t);
    const plugin = start(t, root, room);
    await written(root);
    const active = readHealth(root);
    configurePaseo(root, entry, settings);
    await plugin.cleanup();
    const retired = readHealth(root);
    assert.deepEqual(checkHealth(retired), []);
    assert.equal(retired.state, 'retired');
    assert.equal(retired.started_at, active.started_at);
    assert.deepEqual(seatsOf(retired), seatsOf(active));
    configurePaseo(root, { source: 'directory', path: '/plugin', enabled: true });
    start(t, root, room);
    await until(() => readHealth(root).state === 'active', 'an active health file');
  });
}

test('a plugin that is removed before its first tick still retires the health of the process before it', async t => {
  const { root, room } = await setup(t);
  const first = start(t, root, room);
  await written(root);
  await first.cleanup();
  assert.equal(readHealth(root).state, 'active', 'a reload or a daemon stop retires nothing');
  const second = start(t, root, room);
  configurePaseo(root, undefined);
  await second.cleanup();
  assert.equal(readHealth(root).state, 'retired');
});

test('no tick follows the stop, also when the stop comes during the start', async t => {
  const { root, room } = await setup(t);
  for (const ticked of [true, false]) {
    const plugin = start(t, root, room);
    if (ticked) await written(root);
    await plugin.cleanup();
    const { mtimeMs } = statSync(pluginHealthFile(root));
    await new Promise(resolve => setTimeout(resolve, 1500));
    assert.equal(statSync(pluginHealthFile(root)).mtimeMs, mtimeMs);
  }
});

test('a stop between the opening of the seats and the first tick leaves no ticks', async t => {
  const { root, room } = await setup(t);
  await start(t, root, room).cleanup();
  const env = { PASEO_HOME: paseoHome(root), [ROOT_OVERRIDE]: incidents(root) };
  const health = new Health({ env, seats: () => [] });
  health.stop();
  health.start();
  assert.equal(existsSync(pluginHealthFile(root)), false);
});

test('without readable Paseo settings nothing is retired', async t => {
  const { root, room } = await setup(t);
  for (const content of [null, '{"plugins":', '[]']) {
    const plugin = start(t, root, room), config = path.join(paseoHome(root), 'config.json');
    await until(() => plugin.lines.some(line => line.startsWith('started')), 'the start');
    if (content === null) rmSync(config); else writeFileSync(config, content);
    await plugin.cleanup();
    assert.equal(readHealth(root).state, 'active');
    assert.ok(plugin.lines.some(line => line.includes('could not tell whether the plugin was removed')), plugin.lines.join('\n'));
    configurePaseo(root, { source: 'directory', path: '/plugin', enabled: true });
  }
});

test('the old health file is read before it is replaced', async t => {
  const { root, room } = await setup(t);
  const first = start(t, root, room);
  await written(root);
  await first.cleanup();
  const old = readHealth(root), second = start(t, root, room);
  await until(() => readHealth(root).started_at !== old.started_at, 'the new health file');
  assert.ok(second.lines.some(line => line.startsWith(`no checks from ${old.last_tick} to `)), second.lines.join('\n'));
  await second.cleanup();
  // A damaged one is reported and replaced.
  writeFileSync(pluginHealthFile(root), '{"schema":1}');
  const third = start(t, root, room);
  await until(() => readHealth(root).state === 'active', 'a valid health file');
  assert.ok(third.lines.some(line => line.includes('the old health file was not valid')), third.lines.join('\n'));
});

test('a health file that cannot be written is reported once, does not stop the polling and is tried again', { skip: process.platform === 'win32' }, async t => {
  const { root, room } = await setup(t), elsewhere = path.join(path.dirname(root), 'elsewhere');
  mkdirSync(elsewhere);
  mkdirSync(path.join(incidents(root), 'producers'), { recursive: true });
  symlinkSync(elsewhere, path.join(incidents(root), 'producers', 'paseo-rooms'));
  const plugin = start(t, root, room), failures = () => plugin.lines.filter(line => line.includes('health file was not written'));
  await until(() => failures().length > 0, 'the report');
  await new Promise(resolve => setTimeout(resolve, 1200));
  await allPoll(room, agents);
  assert.deepEqual([failures().length, readdirSync(elsewhere)], [1, []], 'nothing is written through a link');
  rmSync(path.join(incidents(root), 'producers', 'paseo-rooms'));
  await written(root);
  assert.deepEqual(readIncidents(incidents(root)).skipped, []);
});

test('a health that breaks the contract is not written: the old file stays and the reason is logged once', async t => {
  const root = scratch(t), lines = [];
  await start(t, root, new FakeRoom()).cleanup();
  const good = { seat: 'agent-a', expected: true, reason: 'watched', last_successful_poll: null };
  let seats = [good];
  const health = new Health({ env: { PASEO_HOME: paseoHome(root), [ROOT_OVERRIDE]: incidents(root) }, seats: () => seats, log: line => lines.push(line) });
  t.after(() => health.stop());
  health.start();
  for (const wrong of [[{ ...good, seat: 'agent a' }], [good, good], [{ ...good, expected: false }]]) {
    const old = readFileSync(pluginHealthFile(root), 'utf8');
    lines.length = 0;
    seats = wrong;
    await until(() => lines.length > 0, 'the report');
    await new Promise(resolve => setTimeout(resolve, 1200));
    assert.equal(lines.length, 1, lines.join('\n'));
    assert.match(lines[0], /not written code=invalid_health .*seats\[/);
    assert.equal(readFileSync(pluginHealthFile(root), 'utf8'), old);
    seats = [good];
    await nextTick(root);
  }
  assert.deepEqual(checkHealth(readHealth(root)), []);
});

test('ticks that nobody stopped do not keep a process alive', async t => {
  const root = scratch(t);
  await start(t, root, new FakeRoom()).cleanup();
  const code = `import { Health } from ${JSON.stringify(new URL('../server/health.mjs', import.meta.url).href)}; new Health({ env: process.env, seats: () => [] }).start();`;
  const error = await new Promise(resolve => { execFile(process.execPath, ['--input-type=module', '-e', code], { env: { PASEO_HOME: paseoHome(root), [ROOT_OVERRIDE]: incidents(root) }, timeout: 5000 }, resolve); });
  assert.equal(error, null);
  assert.equal(existsSync(pluginHealthFile(root)), true);
});

test('without a server id or with a wrong incident folder the plugin polls and writes no health', async t => {
  const { root, room } = await setup(t);
  await start(t, root, room).cleanup();
  rmSync(incidents(root), { recursive: true, force: true });
  const file = path.join(paseoHome(root), 'server-id');
  for (const [id, env] of [[SERVER_ID, { [ROOT_OVERRIDE]: 'relative' }], [SERVER_ID, { [ROOT_OVERRIDE]: '' }], [''], ['../x'], [null]]) {
    const since = Date.now();
    if (id === null) rmSync(file); else writeFileSync(file, id);
    const plugin = start(t, root, room, { env });
    await allPoll(room, agents, since);
    assert.ok(plugin.lines.some(line => line.includes('writes no health file')), plugin.lines.join('\n'));
    await plugin.cleanup();
    assert.equal(existsSync(incidents(root)), false);
  }
});
