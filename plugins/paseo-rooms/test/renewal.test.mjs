import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { importConnector, installConnector } from '../server/connector.mjs';
import { renewOnlyAfterPoll } from '../server/renewal.mjs';
import { Seats } from '../server/seats.mjs';
import { agents, allPoll, setup, start } from '../test-support/plugin.mjs';
import { changeRecord, connectorSource, expiresSoon, leases, readRecord, recordFile, until } from '../test-support/storage.mjs';

const seat = 'agent-a', others = ['agent-b', 'agent-c'];
const renewals = room => room.requests.filter(request => request.route === '/credentials/rotate').length;

/** Three saved seats; the credential of one is inside its last 24 hours, so this one was opened before. */
async function setupRenewal(t) {
  const { root, room, ids } = await setup(t);
  changeRecord(root, seat, ids[seat], { ...expiresSoon(), history_end: 0 });
  room.requests.length = 0;
  return { root, room, record: () => readRecord(root, seat, ids[seat]), file: recordFile(root, seat, ids[seat]), change: change => changeRecord(root, seat, ids[seat], change) };
}
/** A renewal the test answers, or fails, when it chooses. */
function holdRenewal(room) {
  const held = {};
  room.onRenewal = renew => new Promise((resolve, reject) => Object.assign(held, { answer: () => resolve(renew()), renew, drop: () => reject(new TypeError('fetch failed')) }));
  return held;
}
/** Never waits for a stop that hangs, so a failing test ends. */
const stopTime = async cleanup => { const from = Date.now(); await Promise.race([cleanup(), delay(2500)]); return Date.now() - from; };

test('a renewal starts only after a successful poll, and the new credential is saved and used', async t => {
  const { root, room, record } = await setupRenewal(t), old = record().credential;
  start(t, root, room);
  await until(() => renewals(room) === 1 && record().rotation_pending === false, 'a saved renewal');
  assert.equal(room.requests.find(request => request.agent === seat).route, '/events');
  assert.notEqual(record().credential, old);
  await allPoll(room, agents);
  assert.deepEqual([renewals(room), room.refused], [1, 0]);
});

test('no renewal starts while the room cannot be reached', async t => {
  const { root, room, record } = await setupRenewal(t);
  room.offline = true;
  const { events } = start(t, root, room);
  await until(() => events.some(event => event.agentId === seat && event.event.status === 'reconnecting'), 'a failed poll');
  assert.ok(!record().rotation_pending);
  room.offline = false;
  await until(() => renewals(room) === 1 && record().rotation_pending === false, 'a saved renewal');
  await allPoll(room, agents);
});

for (const phase of ['startup', 'reconnect']) test(`less than one poll left at ${phase} still allows renewal`, async t => {
  const { root, room, record, change } = await setupRenewal(t), old = record().credential;
  room.offline = phase === 'reconnect';
  const remaining = room.offline ? 2500 : 1100;
  room.pollMs = remaining + 700;
  change({ expires_at: new Date(Date.now() + remaining).toISOString() });
  const { events } = start(t, root, room);
  if (room.offline) {
    await until(() => events.some(e => e.agentId === seat && e.event.status === 'reconnecting'), 'reconnect');
    assert.ok(!record().rotation_pending);
    room.offline = false;
  }
  const stopped = () => events.find(e => e.agentId === seat && e.event.status === 'unavailable');
  await until(() => stopped() || room.polls()[seat] >= 2, 'polling with a renewed credential');
  assert.equal(stopped()?.event.code, undefined);
  assert.deepEqual(room.requests.filter(r => r.agent === seat).slice(0, 3).map(r => [r.route, r.waitMs]),
    [['/events', 0], ['/credentials/rotate', undefined], ['/events', 25000]]);
  assert.notEqual(record().credential, old);
  assert.equal(record().rotation_pending, false);
  assert.equal(room.refused, 0);
});

test('stopping waits for a slow renewal answer and saves it', async t => {
  const { root, room, record } = await setupRenewal(t), held = holdRenewal(room), old = record().credential;
  const { cleanup } = start(t, root, room);
  await until(() => held.answer, 'a renewal');
  setTimeout(held.answer, 300);
  assert.ok(await stopTime(cleanup) < 1500);
  assert.deepEqual(leases(root, agents), {});
  assert.notEqual(record().credential, old);
  assert.equal(record().rotation_pending, false);
  start(t, root, room);
  await allPoll(room, agents);
  assert.deepEqual([renewals(room), room.refused], [1, 0]);
});

test('a renewal without an answer does not hold up stopping, and the next start keeps the seat', async t => {
  const { root, room, record } = await setupRenewal(t), held = holdRenewal(room), old = record().credential;
  const { cleanup, lines } = start(t, root, room);
  await until(() => held.answer, 'a renewal');
  const took = await stopTime(cleanup);
  // What the killed process leaves behind: a started renewal and, for that seat only, a lease.
  assert.equal(record().rotation_pending, true);
  assert.deepEqual(Object.keys(leases(root, agents)), [seat]);
  held.drop();
  await until(() => Object.keys(leases(root, agents)).length === 0, 'the end of the old client');
  assert.ok(took < 1800, `within the two seconds Paseo allows, took ${took} ms`);
  assert.equal(lines.filter(line => line.includes(seat) && line.includes('renewal')).length, 1);

  room.onRenewal = renew => renew();
  start(t, root, room);
  await until(() => renewals(room) === 2 && record().rotation_pending === false, 'the repeated renewal');
  assert.notEqual(record().credential, old);
  await allPoll(room, agents);
  assert.equal(room.refused, 0);
});

for (const moment of ['before', 'after']) test(`a stop just ${moment} a renewal is marked sends nothing and costs nothing`, async t => {
  const { root, room, record } = await setupRenewal(t), old = record().credential;
  // The same module instance the plugin uses.
  const { ConnectionStore } = await importConnector(installConnector(root, connectorSource));
  const save = ConnectionStore.prototype.save;
  let stopped = null;
  ConnectionStore.prototype.save = async function (row) {
    const now = row.rotation_pending && !stopped;
    if (now && moment === 'before') stopped = cleanup();
    await save.call(this, row);
    if (now && moment === 'after') stopped = cleanup();
  };
  const { cleanup } = start(t, root, room);
  await until(() => stopped !== null, 'the mark');
  await stopped;
  assert.equal(renewals(room), 0);
  assert.deepEqual(leases(root, agents), {});
  assert.equal(record().credential, old);
  start(t, root, room);
  await until(() => renewals(room) === 1 && record().rotation_pending === false, 'a saved renewal');
  await allPoll(room, agents);
});

test('once stopping, a renewal is refused even if the connector asks for one', async t => {
  const { root, room, ids } = await setup(t);
  const seats = new Seats({ root, connector: await importConnector(installConnector(root, connectorSource)), fetchFn: room.fetchFn });
  const { client } = await until(() => { const opened = seats.open(seat, ids[seat]); return opened.client && opened; }, 'an open seat');
  const url = `${room.origin}/api/v1/agent/credentials/rotate`, init = { method: 'POST', headers: { authorization: `Bearer ${client.row.credential}` } };
  const stopped = seats.stop();
  assert.throws(() => client.fetchFn(url, init), { code: 'stopping' });
  await stopped;
  assert.equal(renewals(room), 0);
});

for (const flag of [false, undefined]) test(`startup leaves a pending renewal alone when watch_enabled is ${flag}`, async t => {
  const { root, room, file, change } = await setupRenewal(t);
  change({ watch_enabled: flag, rotation_pending: true });
  const before = readFileSync(file, 'utf8');
  const { ConnectionStore } = await importConnector(installConnector(root, connectorSource));
  const acquire = t.mock.method(ConnectionStore.prototype, 'acquire');
  const { lines } = start(t, root, room);
  await until(() => lines.some(line => line.includes(seat) && line.includes('code=connection_not_watched')), 'watch refusal');
  await allPoll(room, others);
  assert.deepEqual(room.requests.filter(r => r.agent === seat), []);
  assert.ok(!acquire.mock.calls.some(call => call.this.file(call.arguments[0]) === file));
  assert.equal(readFileSync(file, 'utf8'), before);
});

for (const pending of [true, false]) test(`a disconnect before lease acquisition wins at startup (pending=${pending})`, async t => {
  const { root, room, file, change } = await setupRenewal(t);
  change({ rotation_pending: pending });
  const { ConnectionStore } = await importConnector(installConnector(root, connectorSource));
  const acquire = ConnectionStore.prototype.acquire;
  let disconnected;
  t.mock.method(ConnectionStore.prototype, 'acquire', function (id) {
    if (this.file(id) === file && !disconnected) {
      change({ watch_enabled: false });
      disconnected = readFileSync(file, 'utf8');
    }
    return acquire.call(this, id);
  });
  const { lines } = start(t, root, room);
  await until(() => lines.some(line => line.includes(seat) && (line.includes('code=connection_not_watched') || line.endsWith('is polling'))), 'open attempt');
  await allPoll(room, others);
  assert.ok(disconnected);
  assert.deepEqual(room.requests.filter(r => r.agent === seat), []);
  assert.equal(readFileSync(file, 'utf8'), disconnected);
  assert.equal(leases(root, agents)[seat], undefined);
});

test('an unconfirmed renewal is settled once the room can be reached', async t => {
  const { root, room, record, change } = await setupRenewal(t);
  change({ rotation_pending: true });
  room.offline = true;
  const { lines } = start(t, root, room);
  await until(() => lines.some(line => line.includes(seat) && line.includes('code=central_unavailable')), 'a failed check');
  assert.equal(record().rotation_pending, true);
  room.offline = false;
  await allPoll(room, agents);
});

test('a renewal that took effect but whose answer was lost is reported once and not tried again', async t => {
  const { root, room, file, change } = await setupRenewal(t), held = holdRenewal(room);
  const first = start(t, root, room);
  await until(() => held.answer, 'a renewal');
  held.renew();
  held.drop();
  await until(() => first.lines.some(line => line.includes('stopped polling code=credential_rotation_uncertain')), 'the report');
  await first.cleanup();
  const left = readFileSync(file, 'utf8');
  room.refused = 0;

  const { lines } = start(t, root, room);
  await until(() => lines.some(line => line.includes(seat) && line.includes('new invitation')), 'the report');
  await allPoll(room, others);
  await delay(100);
  assert.equal(room.refused, 1, 'one check for each start');
  assert.equal(lines.filter(line => line.includes(seat)).length, 1);
  assert.deepEqual(Object.keys(leases(root, agents)), others);
  assert.equal(readFileSync(file, 'utf8'), left, 'the record is kept');
});

test('while renewals fail and polls work, the pause before the next renewal grows, and the seat keeps polling without a rush', async t => {
  const { root, room, record } = await setupRenewal(t), old = record().credential;
  room.pollMs = 25000;
  // Connector 2.3.0 gives up after one failed renewal, later ones take back the mark and try again. This makes both do that.
  const { CentralClient } = await importConnector(installConnector(root, connectorSource)), renew = CentralClient.prototype.renewCredential;
  t.mock.method(CentralClient.prototype, 'renewCredential', async function () {
    try { await renew.call(this); }
    catch (error) {
      if (error.code !== 'credential_rotation_uncertain') throw error;
      await this.update(row => { row.rotation_pending = false; });
      throw Object.assign(new Error('central_unavailable'), { code: 'central_unavailable' });
    }
  });
  room.onRenewal = () => { throw new TypeError('fetch failed'); };
  start(t, root, room);
  const times = () => room.requests.filter(request => request.route === '/credentials/rotate').map(request => request.at);
  await until(() => times().length === 4, 'four attempts', 15000);
  const [first, second, third, fourth] = times(), polls = room.requests.filter(r => r.agent === seat && r.route === '/events').length;
  assert.ok(second - first >= 990 && third - second >= 1990 && fourth - third >= 3990, `the attempts came after ${[second - first, third - second, fourth - third]} ms`);
  assert.ok(polls <= 12, `${polls} polls in ${fourth - first} ms`);

  room.onRenewal = renewed => renewed();
  await until(() => record().credential !== old && record().rotation_pending === false, 'a saved renewal', 15000);
  await until(() => room.requests.filter(r => r.agent === seat).at(-1).waitMs === 25000, 'a long poll');
  assert.equal(room.refused, 0);
});

test('failed renewals are at most five minutes apart, and go on until shortly before the credential expires', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-01-01T00:00:00Z') });
  const attempts = [], expires = Date.now() + 864e5, error = Object.assign(new Error('central_unavailable'), { code: 'central_unavailable' });
  const client = {
    row: { expires_at: new Date(expires).toISOString() }, monitorState: 'running', lastSuccessAt: 'before',
    request: async route => route,
    renewCredential: async () => { attempts.push(Date.now()); throw error; },
  };
  renewOnlyAfterPoll(client);
  while (Date.now() < expires) {
    const before = attempts.length;
    await client.renewCredential().catch(caught => { assert.equal(caught, error); });
    const waitMs = Number(/wait_ms=(\d+)$/.exec(await client.request('/events?after=0&limit=100&wait_ms=25000'))[1]);
    assert.ok(waitMs <= 25000 && (waitMs > 0 || attempts.length === before), `waits ${waitMs}`);
    t.mock.timers.tick(Math.max(waitMs, 1));
  }
  const pauses = attempts.slice(1).map((at, index) => at - attempts[index]);
  assert.deepEqual(pauses.slice(0, 10), [1, 2, 4, 8, 16, 32, 64, 128, 256, 300].map(seconds => seconds * 1000));
  assert.equal(Math.max(...pauses), 300000);
  assert.equal(Math.min(...pauses), 1000);
  assert.ok(expires - attempts.at(-1) <= 2000, `the last attempt was ${expires - attempts.at(-1)} ms before the end`);
});
