import assert from 'node:assert/strict';
import { test } from 'node:test';
import { agents, allPoll, anyNode, FakePaseo, runRooms, setup, start } from '../test-support/plugin.mjs';
import { changeRecord, expiresSoon, scratch, until } from '../test-support/storage.mjs';

const origin = 'https://app.agentscoworking.com';

test('Cabinet rejects a daemon override before opening any seat', async t => {
  const { root, room } = await setup(t, { origin, cabinetStorage: true });
  room.requests.length = 0;
  for (const value of ['https://else.invalid', origin + '@else.invalid', origin + ':444', 'invalid']) {
    assert.throws(() => start(t, root, room, { cabinet: true, env: { AC_COWORK_URL: value } }), { code: 'central_origin_mismatch' });
  }
  assert.equal(room.requests.length, 0);
});

test('Cabinet refuses foreign saved seats before polling or renewal, other seats still poll without redirects', async t => {
  anyNode(t);
  const { root, room, ids } = await setup(t, { origin, cabinetStorage: true });
  changeRecord(root, agents[0], ids[agents[0]], { origin: 'https://else.invalid', ...expiresSoon() });
  changeRecord(root, agents[1], ids[agents[1]], { origin: origin + ':444' });
  const calls = [];
  const { lines } = start(t, root, room, { cabinet: true, env: { AC_COWORK_URL: undefined }, fetchFn(url, init) {
    calls.push([new URL(url).origin, init.redirect]);
    return room.fetchFn(url, init);
  } });
  await allPoll(room, [agents[2]]);
  assert.ok(calls.length);
  for (const call of calls) assert.deepEqual(call, [origin, 'error']);
  await until(() => lines.filter(line => line.includes('central_origin_mismatch')).length >= 2, 'two blocked seats');
});

test('ordinary plugin keeps custom servers', async t => {
  const { root, room } = await setup(t);
  start(t, root, room);
  await allPoll(room, agents);
});

test('Cabinet transport rejects a different destination even if a caller requests redirects', async () => {
  const { Seats } = await import('../server/seats.mjs');
  const sent = [];
  const seats = new Seats({ cabinet: true, fetchFn: (url, init) => sent.push([url, init.redirect]) });
  for (const url of [origin + '.invalid/room', 'http://app.agentscoworking.com/', origin + '@example.invalid/']) {
    assert.throws(() => seats.fetchFn(url, { redirect: 'follow' }), { code: 'central_origin_mismatch' });
  }
  seats.fetchFn(origin + '/api/v1/agent/exchange', { redirect: 'follow' });
  assert.deepEqual(sent, [[origin + '/api/v1/agent/exchange', 'error']]);
});

test('Cabinet rejects a foreign invitation without suggesting an override or spending the link', async t => {
  const { FakeRoom } = await import('../test-support/fake-room.mjs');
  const root = scratch(t, true), room = new FakeRoom({ origin });
  const plugin = start(t, root, room, { cabinet: true });
  const paseo = new FakePaseo(plugin, { other: {}, agent: {} });
  await until(() => plugin.lines.some(line => line.startsWith('started')), 'the start');
  await paseo.endTurn('other');
  const invite = room.invite(), join = link => runRooms(root, ['connect', 'agent'], link + '\n');
  const refusal = await join(invite.replace(origin, 'https://other.invalid'));
  assert.match(refusal.stderr, /^other_server:/);
  assert.doesNotMatch(refusal.stderr, /AC_COWORK_URL/);
  assert.equal(room.requests.length, 0);
  assert.equal((await join(invite)).code, 0);
});
