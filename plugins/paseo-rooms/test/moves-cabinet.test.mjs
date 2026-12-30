import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { FakeRoom } from '../test-support/fake-room.mjs';
import { from, hasRecord, holder, moved, next, saved, to } from '../test-support/moves.mjs';
import { allPoll, anyNode, runRooms } from '../test-support/plugin.mjs';
import { changeRecord, readRecord, recordFile, saveSeat, scratch, until } from '../test-support/storage.mjs';

const origin = 'https://app.agentscoworking.com', foreign = 'https://else.invalid';
const move = root => runRooms(root, ['move', from, to]);
/** Storage in which `from` has a seat, with no plugin running yet. `sent` gets every request of `fetchFn`. */
async function prepared(t) {
  const root = scratch(t, true), room = new FakeRoom({ origin }), connection = await saveSeat({ root, room, agentId: from }), sent = [];
  return { root, room, connection, sent, options: { cabinet: true, fetchFn: (url, init) => { sent.push(url); return room.fetchFn(url, init); } } };
}
/** What a plugin leaves that stopped during a move. */
function leaveMoving(root) {
  const file = path.join(root, 'bindings.json'), value = saved(root), [seat] = value.agents[from].connections, id = '99999999-2222-4333-8444-555555555555';
  Object.assign(seat, { state: 'paused', reason: 'moving', move: { id, to } });
  fs.writeFileSync(file, JSON.stringify(value));
  return id;
}

test('Cabinet moves a connection of its own room service', async t => {
  const { root, room, connection, options } = await prepared(t);
  await next(t, root, room, options);
  await allPoll(room, [from]);
  assert.equal((await move(root)).stdout, moved);
  assert.deepEqual([holder(root), hasRecord(root, from, connection), room.accepts(readRecord(root, to, connection).credential)], [[to], false, true]);
});

test('Cabinet does not move a connection of another server: nothing is sent, and the old agent keeps it', async t => {
  const { root, room, connection, sent, options } = await prepared(t), { credential } = readRecord(root, from, connection);
  changeRecord(root, from, connection, { origin: foreign });
  const { plugin, paseo } = await next(t, root, room, options);
  const { code, stderr } = await move(root);
  assert.equal(code, 1);
  assert.equal(stderr, 'central_origin_mismatch: This plugin does not use the room service of this connection. The connection was not moved, and the old agent keeps it.\n');
  const [left] = saved(root).agents[from].connections, lines = plugin.lines.length;
  assert.deepEqual([holder(root), left.state, left.move, hasRecord(root, to, connection), readRecord(root, from, connection).credential], [[from], 'active', undefined, false, credential]);
  await delay(200);
  assert.deepEqual([sent, paseo.reloaded, plugin.lines.slice(lines).filter(line => line.includes('move'))], [[], [], []]);
});

test('Cabinet gives up a saved move of a connection of another server if no credential was prepared', async t => {
  anyNode(t);
  const { root, room, connection, sent, options } = await prepared(t);
  changeRecord(root, from, connection, { origin: foreign });
  leaveMoving(root);
  const { plugin } = await next(t, root, room, options);
  await until(() => plugin.lines.some(line => line.includes('was given up code=central_origin_mismatch')), 'the end of the move');
  const [left] = saved(root).agents[from].connections;
  assert.deepEqual([holder(root), left.state, left.move, hasRecord(root, to, connection), sent], [[from], 'active', undefined, false, []]);
});

test('Cabinet keeps both credentials if another build may have asked another server, and does not try again', async t => {
  anyNode(t);
  const { root, room, connection, sent, options } = await prepared(t);
  changeRecord(root, from, connection, { origin: foreign });
  const id = leaveMoving(root), row = readRecord(root, from, connection);
  fs.mkdirSync(path.dirname(recordFile(root, to, connection)), { mode: 0o700 });
  fs.writeFileSync(recordFile(root, to, connection), JSON.stringify({ ...row, credential: 'x'.repeat(43), move_id: id }), { mode: 0o600 });
  const { plugin } = await next(t, root, room, options);
  await until(() => plugin.lines.some(line => line.includes('a plugin that uses its server can go on code=central_origin_mismatch')), 'the report');
  // The lease shows an attempt. None may follow.
  let attempts = 0;
  const lease = `${recordFile(root, from, connection)}.lease`, watcher = fs.watch(path.dirname(lease), (event, name) => { if (name === path.basename(lease)) attempts++; });
  await delay(300);
  watcher.close();
  assert.deepEqual([attempts, sent, saved(root).agents[from].connections[0].move.to, readRecord(root, from, connection).credential, hasRecord(root, to, connection)], [0, [], to, row.credential, true]);
  assert.match((await runRooms(root, ['status'])).stdout, /central_origin_mismatch/);
  assert.equal((await runRooms(root, ['disconnect', from])).code, 0);
  assert.deepEqual([holder(root), hasRecord(root, from, connection), hasRecord(root, to, connection)], [[], false, false]);
});

test('without a safe interpreter nothing is moved, and the same command works after the repair', async t => {
  const { root, room, connection, sent, options } = await prepared(t);
  const original = fs.lstatSync, nodes = new Set([process.execPath, '/usr/bin/node', '/usr/local/bin/node']);
  const stat = t.mock.method(fs, 'lstatSync', (file, how) => nodes.has(file) ? undefined : original(file, how));
  const { plugin, paseo } = await next(t, root, room, options);
  await allPoll(room, [from]);
  const before = saved(root), { code, stderr } = await move(root);
  assert.equal(code, 1);
  assert.match(stderr, /^node_not_found: Room tools are unavailable, so the new agent could not use the connection\. Nothing was moved\./);
  assert.deepEqual([saved(root), hasRecord(root, to, connection), paseo.reloaded, sent.some(url => String(url).endsWith('/seat/move'))], [before, false, [], false]);
  await allPoll(room, [from]);
  await plugin.cleanup();
  stat.mock.restore();
  await next(t, root, room, options);
  await allPoll(room, [from]);
  assert.equal((await move(root)).stdout, moved);
});
