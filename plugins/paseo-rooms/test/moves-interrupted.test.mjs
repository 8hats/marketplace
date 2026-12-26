import assert from 'node:assert/strict';
import { chmodSync, readdirSync } from 'node:fs';
import { test } from 'node:test';
import { seatDirectory } from '../server/storage.mjs';
import { arrived, connected, from, hasRecord, holder, killedCopy, leaks, next, saved, to } from '../test-support/moves.mjs';
import { allPoll } from '../test-support/plugin.mjs';
import { readRecord, recordFile, until } from '../test-support/storage.mjs';

// The storage is copied right after each saved step, as a killed process would leave it, and the next process starts on
// the copy. Until then the room has not heard of the move in the first two cases, and has carried it out in the others.
for (const [step, asked] of [['started', false], ['prepared', false], ['asked', true], ['completed', true], ['given', true], ['deleted', true]]) {
  test(`a process that is killed after the step "${step}" leaves a move that the next one ends`, async t => {
    let root = null, copy = null;
    const moveOptions = { onStep: name => { if (name === step) copy = killedCopy(t, root); } };
    const before = await connected(t, { ...(!asked && { patienceMs: 100 }), moveOptions }), { room, connection, credential } = before;
    ({ root } = before);
    room.post('postMessage', 'Still unread');
    await until(() => before.paseo.accepted.length === 1, 'the wake of the old agent');
    if (!asked) room.onMove = () => new Promise(() => {});
    await before.move();
    await until(() => copy, 'the step');
    await before.plugin.cleanup();
    room.onMove = carryOut => carryOut();
    const prepared = hasRecord(copy, to, connection) ? readRecord(copy, to, connection).credential : null;

    const { plugin, paseo } = await next(t, copy, room);
    await until(() => holder(copy)[0] === to && !saved(copy).agents[to].connections[0].move, 'the end of the move');
    const record = readRecord(copy, to, connection);
    if (prepared) assert.equal(record.credential, prepared);
    assert.deepEqual([room.moves.length, room.accepts(credential), room.accepts(record.credential), hasRecord(copy, from, connection)], [1, false, true, false]);
    assert.equal(record.expires_at, room.moves[0].answer.expires_at);
    await until(() => paseo.reloaded.includes(to) || paseo.agent(to).mcpServers['paseo-rooms'], 'the tools');
    await until(() => paseo.accepted.some(item => item.agent === to), 'the wake of the new agent');
    assert.deepEqual(await arrived(t, paseo), ['Still unread']);
    assert.ok(!paseo.accepted.some(item => item.agent === from));
    assert.deepEqual(leaks(copy, [credential, record.credential]), []);
    assert.ok(![...before.plugin.lines, ...plugin.lines].join('\n').includes(record.credential));
  });
}

test('a process that is killed while the seat is given back leaves the same answer to the next one', async t => {
  let root = null, copy = null;
  const before = await connected(t, { moveOptions: { onStep: name => { if (name === 'discarded') copy = killedCopy(t, root); } } }), { room, connection } = before;
  ({ root } = before);
  room.canMove = false;
  await before.move();
  await before.plugin.cleanup();
  assert.equal(saved(copy).agents[from].connections[0].reason, 'moving');
  await next(t, copy, room);
  await until(() => saved(copy).agents[from].connections[0].state === 'active', 'the seat of the old agent');
  assert.equal(hasRecord(copy, to, connection), false);
  await allPoll(room, [from]);
});

test('a plugin that stops in the middle of a request leaves the move to the next one', async t => {
  const { root, room, connection, plugin, move } = await connected(t);
  const asked = Promise.withResolvers();
  // The room carries it out, and nobody hears the answer.
  room.onMove = carryOut => { carryOut(); asked.resolve(); return new Promise(() => {}); };
  const command = move();
  await asked.promise;
  await plugin.cleanup();
  assert.match((await command).stderr, /has not ended yet|stopped before it answered/);
  assert.deepEqual([holder(root), readdirSync(seatDirectory(root, from)).filter(name => name.endsWith('.lease'))], [[from], []]);
  const credential = readRecord(root, to, connection).credential;
  room.onMove = carryOut => carryOut();
  await next(t, root, room);
  await until(() => holder(root)[0] === to, 'the move');
  assert.deepEqual([room.moves.length, readRecord(root, to, connection).credential], [1, credential]);
});

test('a prepared credential that cannot be read for a while is kept, and the move goes on with it', { skip: process.getuid?.() === 0 }, async t => {
  let root = null, copy = null;
  const before = await connected(t, { moveOptions: { onStep: name => { if (name === 'asked') copy = killedCopy(t, root); } } }), { room, connection } = before;
  ({ root } = before);
  room.post('postMessage', 'Still unread');
  await until(() => before.paseo.accepted.length === 1, 'the wake of the old agent');
  await before.move();
  await before.plugin.cleanup();
  const file = recordFile(copy, to, connection), { credential } = readRecord(copy, to, connection);
  chmodSync(file, 0o000);
  const { plugin, paseo } = await next(t, copy, room);
  await until(() => plugin.lines.some(line => /has not moved .* code=EACCES/.test(line) || line.includes('was given up')), 'the first attempt');
  assert.deepEqual([holder(copy), saved(copy).agents[from].connections[0].reason, hasRecord(copy, to, connection)], [[from], 'moving', true]);
  chmodSync(file, 0o600);
  await until(() => holder(copy)[0] === to, 'the move');
  assert.deepEqual([room.moves.length, readRecord(copy, to, connection).credential, room.accepts(credential)], [1, credential, true]);
  await until(() => paseo.accepted.some(item => item.agent === to), 'the wake of the new agent');
  assert.deepEqual(await arrived(t, paseo), ['Still unread']);
});

test('without a network the next process waits and does not reopen the old seat', async t => {
  const { root, room, plugin, move } = await connected(t, { patienceMs: 50 });
  room.onMove = () => ({ status: 503, body: '{}' });
  await move();
  await plugin.cleanup();
  room.offline = true;
  const { plugin: second } = await next(t, root, room);
  await until(() => second.lines.some(line => line.includes('has not moved')), 'the first attempt');
  assert.deepEqual(holder(root), [from]);
  Object.assign(room, { offline: false, onMove: carryOut => carryOut() });
  const since = Date.now();
  await until(() => holder(root)[0] === to, 'the move');
  await allPoll(room, [from], since);
});
