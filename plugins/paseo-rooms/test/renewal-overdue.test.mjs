// A renewal that does not succeed is a fault long before the connection ends.
import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { viewOf } from '../client/view.mjs';
import { LocalFaults } from '../server/faults.mjs';
import { Health } from '../server/health.mjs';
import { LIMITS } from '../server/incident-state.mjs';
import { checkRecord, readIncidents } from '../server/incidents.mjs';
import { incidents, readHealth, runRooms, SERVER_ID, start, withPaseo } from '../test-support/plugin.mjs';
import { changeRecord, readRecord, scratch, until } from '../test-support/storage.mjs';

const a = 'agent-a', CODE = 'local.renewal_overdue', MINUTE = 60000, HOUR = 60, DAY = 24 * HOUR, T = Date.parse('2026-12-17T08:00:00Z');
const at = minute => T + minute * MINUTE, iso = minute => new Date(at(minute)).toISOString();
const codes = record => record?.causes.filter(cause => cause.current).map(cause => cause.code) ?? [];

/** One seat that polls well, with a clock of its own: one tick a minute. `ends` is the minute at which its credential ends. */
function watch(t, ends) {
  const root = path.join(path.dirname(scratch(t)), 'incidents'), lines = [], world = { ends, good: true, stopped: false, expected: true };
  const make = () => new LocalFaults({ root, instance: SERVER_ID, tickSeconds: 60, log: line => lines.push(line) });
  let faults = make(), last = null;
  const all = () => readIncidents(root).instances.flatMap(item => item.records), open = () => all().find(record => record.state === 'open') ?? null;
  const tick = minute => {
    if (world.good) last = at(minute);
    faults.evaluate([{ target: 's', labels: { room: 'R', seat: 'S' }, expected: world.expected, polling: { good_at: last, failing: !world.good, stopped: world.stopped, inbox_full: false, expires_at: world.ends === null ? null : at(world.ends) }, handover: null }], at(minute));
    for (const record of all()) assert.deepEqual(checkRecord(record), []);
    return open();
  };
  return { world, all, lines, tick, restart: () => { faults = make(); }, run: (from, to) => { let record = null; for (let minute = from; minute <= to; minute++) record = tick(minute); return record; } };
}

test('a credential that is not renewed for two hours is a fault with its end, and closes after a renewal', t => {
  const { world, run, tick, all } = watch(t, DAY);
  assert.equal(run(0, 2 * HOUR - 1), null, 'nothing in the first two hours of the last day');
  const record = tick(2 * HOUR);
  assert.deepEqual(codes(record), [CODE]);
  assert.deepEqual([record.kind, record.target, record.alert.group, record.alert.eligible_at], ['not-receiving', 's', `not_receiving:${SERVER_ID}`, iso(2 * HOUR)]);
  assert.deepEqual(record.card.fields, { room: 'R', seat: 'S', since: iso(0), expires_at: iso(DAY), needed: 'new_invitation' });
  assert.equal(run(2 * HOUR + 1, 5 * HOUR).id, record.id);
  assert.deepEqual(codes(all()[0]), [CODE], 'good polls are no proof of a renewal');
  world.ends = 30 * DAY;
  const renewed = tick(5 * HOUR + 1);
  assert.deepEqual([codes(renewed), renewed.alert.hold_reason, Object.hasOwn(renewed.card.fields, 'expires_at')], [[], 'clearing', false]);
  assert.equal(run(5 * HOUR + 2, 5 * HOUR + 11), null);
  assert.deepEqual(all().map(item => item.state), ['recovered']);
});

test('a renewal at the beginning of the last day, at once or after failed tries, never is a fault', t => {
  for (const after of [1, 9, 2 * HOUR - 1]) {
    const { world, run, all } = watch(t, DAY);
    run(0, after);
    world.ends = 30 * DAY;
    run(after + 1, 4 * HOUR);
    assert.deepEqual(all(), [], `renewed after ${after} minutes`);
  }
});

test('a plugin that was off gets ten minutes to renew, and then the fault comes', t => {
  const fast = watch(t, 5 * HOUR);
  fast.run(0, 2);
  fast.world.ends = 30 * DAY;
  fast.run(3, 60);
  assert.deepEqual(fast.all(), []);
  const slow = watch(t, 5 * HOUR);
  assert.equal(slow.run(0, 9), null);
  assert.deepEqual(codes(slow.tick(10)), [CODE]);
  // A computer that slept is a plugin that was off.
  const asleep = watch(t, DAY);
  asleep.run(0, 60);
  assert.equal(asleep.run(10 * HOUR, 10 * HOUR + 9), null);
  assert.deepEqual(codes(asleep.tick(10 * HOUR + 10)), [CODE]);
});

test('a restart keeps the fault, also while the seat is not open yet', t => {
  const { world, run, tick, restart, all } = watch(t, DAY), { id } = run(0, 2 * HOUR);
  restart();
  world.ends = null;
  const between = tick(2 * HOUR + 1);
  assert.deepEqual([between.id, codes(between), between.card.fields.expires_at], [id, [CODE], iso(DAY)]);
  world.ends = DAY;
  run(2 * HOUR + 2, 3 * HOUR);
  assert.deepEqual(all().map(record => [record.id, codes(record)]), [[id, [CODE]]]);
});

test('a room that gives short credentials and renews them each time is no fault', t => {
  const { world, tick, all } = watch(t, 0);
  for (let minute = 0; minute <= 5 * HOUR; minute++) { world.ends = minute + 12 * HOUR; tick(minute); }
  assert.deepEqual(all(), []);
});

test('when the credential ends, the stopped seat joins the same record; a paused seat closes it', t => {
  const { world, run, tick, all } = watch(t, 3 * HOUR), { id } = run(0, 3 * HOUR);
  Object.assign(world, { good: false, stopped: true });
  const ended = tick(3 * HOUR + 1);
  assert.deepEqual([ended.id, codes(ended).sort()], [id, [CODE, 'local.seat_stopped'].sort()]);
  world.expected = false;
  assert.equal(tick(3 * HOUR + 2), null);
  assert.deepEqual(all().map(record => record.state), ['tracking_changed']);
});

test('rooms status and the page say when the connection ends and what to do, until a renewal succeeds', async t => {
  const { noPoll } = LIMITS, { tickSeconds } = Health;
  LIMITS.noPoll = 1500; Health.tickSeconds = 1;
  t.after(() => { LIMITS.noPoll = noPoll; Health.tickSeconds = tickSeconds; });
  const context = await withPaseo(t), { root, room, ids } = context, status = async (...args) => (await runRooms(root, ['status', ...args])).stdout;
  await context.plugin.cleanup();
  const ends = new Date(Date.now() + 10.5 * HOUR * MINUTE).toISOString();
  changeRecord(root, a, ids[a], { expires_at: ends });
  let failed = 0;
  room.onRenewal = () => { failed++; throw new TypeError('fetch failed'); };
  context.plugin = start(t, root, room);
  await until(() => failed > 0, 'a failed renewal');
  assert.doesNotMatch(await status(), /renewed/, 'one failed try is no fault');
  // A renewal that fails sets the seat to `reconnecting` until its next good poll, so the first status with the fault may say that.
  const shown = await until(async () => { const text = await status(); return text.includes('"  connected, ') && text.includes('fault: the connection has not been renewed') && text; }, 'the fault in the status of a seat that still receives', 15000);
  const line = `  It ends in 10 hours, at ${ends.slice(0, 16).replace('T', ' ')} UTC, unless a renewal succeeds; the plugin keeps trying. Ask for a new invitation link now. If this is still shown when the time gets short, let the agent read everything, run "rooms disconnect ${a}", and then "rooms connect ${a}" with the link.`;
  assert.ok(shown.split('\n').includes(line), shown);
  assert.match(shown.split('\n')[0], /^agent-a {2}"Fake room" {2}connected, /, 'it still receives');
  const page = async () => viewOf(await context.plugin.calls.read({ agent: a })).fault, { isHealthy, text } = await page();
  assert.equal(isHealthy, false);
  assert.match(text, /^Our room connection could not be renewed and ends on \d+ \w+(?: \d+)? \d\d:\d\d UTC\. The plugin keeps trying, but ask for a new invitation now\. "rooms status" in a terminal says what to do\.$/);
  const { credential } = readRecord(root, a, ids[a]);
  assert.ok(!shown.includes(credential) && !context.plugin.lines.join('\n').includes(credential));
  const records = () => readIncidents(incidents(root)).instances.flatMap(item => item.records).filter(record => record.target === a);
  assert.deepEqual([codes(records()[0]), records()[0].card.fields.expires_at], [[CODE], ends]);
  room.onRenewal = renew => renew();
  await until(() => readRecord(root, a, ids[a]).credential !== credential, 'a renewal', 15000);
  assert.doesNotMatch(await status(), /renewed|It ends/, 'at once, before the next tick');
  assert.doesNotMatch((await page()).text ?? '', /renewed/);
  await until(() => codes(records()[0]).length === 0, 'the cause that has ended', 5000);
});

test('one failed renewal of the real connector, followed by a good one, leaves no record', async t => {
  const { noPoll } = LIMITS, { tickSeconds } = Health;
  LIMITS.noPoll = 1500; Health.tickSeconds = 1;
  t.after(() => { LIMITS.noPoll = noPoll; Health.tickSeconds = tickSeconds; });
  const context = await withPaseo(t), { root, room, ids } = context;
  await context.plugin.cleanup();
  changeRecord(root, a, ids[a], { expires_at: new Date(Date.now() + 23.5 * HOUR * MINUTE).toISOString() });
  const { credential } = readRecord(root, a, ids[a]);
  let tries = 0;
  room.onRenewal = renew => { if (tries++ === 0) throw new TypeError('fetch failed'); return renew(); };
  start(t, root, room);
  await until(() => readRecord(root, a, ids[a]).credential !== credential, 'the second try', 15000);
  assert.equal(tries, 2);
  const from = Date.now(), tickAt = () => Date.parse(readHealth(root).last_tick);
  await until(() => tickAt() - from > 2 * LIMITS.noPoll, 'ticks after the renewal', 15000);
  assert.deepEqual(readIncidents(incidents(root)).instances.flatMap(item => item.records).filter(record => record.target === a), []);
});

test('the last minute of a connection reads as a time', async t => {
  const { noPoll } = LIMITS, { tickSeconds } = Health;
  LIMITS.noPoll = 1500; Health.tickSeconds = 1;
  t.after(() => { LIMITS.noPoll = noPoll; Health.tickSeconds = tickSeconds; });
  const context = await withPaseo(t), { root, room, ids } = context;
  await context.plugin.cleanup();
  const ends = new Date(Date.now() + 55000).toISOString();
  changeRecord(root, a, ids[a], { expires_at: ends });
  room.onRenewal = () => { throw new TypeError('fetch failed'); };
  start(t, root, room);
  const text = await until(async () => { const { stdout } = await runRooms(root, ['status']); return stdout.includes('has not been renewed') && stdout; }, 'the fault', 15000);
  assert.ok(text.includes(`  It ends in less than a minute, at ${ends.slice(0, 16).replace('T', ' ')} UTC, unless a renewal succeeds;`), text);
});
