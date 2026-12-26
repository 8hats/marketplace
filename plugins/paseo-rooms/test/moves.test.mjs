import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { arrived, connected, from, hasRecord, holder, leaks, moved, openShimOf, people, saved, to } from '../test-support/moves.mjs';
import { runRooms } from '../test-support/plugin.mjs';
import { readRecord, stopBeforeRemoval, until } from '../test-support/storage.mjs';

test('a seat moves with its unread messages, and the old agent has no access any more', async t => {
  const { root, room, connection, credential, plugin, paseo, move } = await connected(t);
  room.post('postMessage', 'For whoever sits here');
  await until(() => paseo.accepted.some(item => item.agent === from), 'the wake of the old agent');
  const old = await openShimOf(t, paseo);
  const answer = await move();
  assert.deepEqual(answer, { code: 0, stderr: '', stdout: moved });

  assert.equal(room.accepts(credential), false);
  assert.deepEqual([holder(root), hasRecord(root, from, connection), hasRecord(root, to, connection)], [[to], false, true]);
  assert.equal(saved(root).agents[to].connections[0].move, undefined);
  const record = readRecord(root, to, connection);
  assert.ok(room.accepts(record.credential));
  assert.equal(record.expires_at, room.moves[0].answer.expires_at);
  assert.equal((await old.call('ac_messages')).isError, true);

  // The new agent is told, and reads it. The message was never read by the old one.
  await until(() => paseo.accepted.some(item => item.agent === to && /1 new message from "Person"/.test(item.text)), 'the wake of the new agent');
  assert.deepEqual(await arrived(t, paseo), ['For whoever sits here']);
  await until(() => room.acknowledged.length === 1, 'the confirmation');
  await until(() => readRecord(root, to, connection).staged.length === 0, 'the saved confirmation');
  assert.equal((await runRooms(root, ['status'])).stdout.split('\n')[0], `${to}  "Fake room"  connected, wakes: 1, the agent is working`);

  // Neither credential is anywhere but in the folders for them.
  const secrets = [credential, record.credential];
  assert.deepEqual(leaks(root, secrets), []);
  assert.ok(secrets.every(secret => ![...plugin.lines, answer.stdout, JSON.stringify(room.moves), JSON.stringify(paseo.accepted)].join('\n').includes(secret)));
});

test('messages that the old agent was given without proof are given to the new one', async t => {
  const { root, room, connection, paseo, move } = await connected(t);
  const shim = await openShimOf(t, paseo);
  room.post('postMessage', 'Given once');
  await paseo.startTurn(from);
  await until(async () => (await shim.call('ac_messages')).messages.length === 1, 'the message');
  await until(() => room.acknowledged.length === 1, 'the confirmation');
  // This turn does not show the message.
  await paseo.endTurn(from);
  const list = path.join(root, 'handover', `${connection}.json`);
  await until(() => JSON.parse(readFileSync(list, 'utf8')).messages[0].unproven === 1, 'the check of the turn');
  assert.equal((await move()).code, 0);
  assert.equal(JSON.parse(readFileSync(list, 'utf8')).messages[0].unproven, 0);
  await until(() => paseo.accepted.some(item => item.agent === to), 'the wake of the new agent');
  assert.deepEqual(await arrived(t, paseo), ['Given once']);
});

test('what a person closed in the list of requests moves with the seat', async t => {
  const { root, room, move } = await connected(t), id = room.post('postMessage', 'Could you look?');
  assert.equal((await runRooms(root, ['close', from, `${id}/1`, '--by', 'Kim'])).code, 0);
  assert.equal((await move()).code, 0);
  // A move ends a moment before the connection is open for the new agent. Until then the command says that it is not open.
  const { stdout } = await until(async () => { const answer = await runRooms(root, ['requests', to]); return answer.code === 0 && answer; }, 'the open connection of the new agent');
  const { agent_id, rows } = JSON.parse(stdout);
  assert.deepEqual([agent_id, rows.map(row => [row.id, row.state, row.by.name])], [to, [[`${id}/1`, 'closed', 'Kim']]]);
});

test('a wake that waits in the queue of the old agent is withdrawn', async t => {
  const { room, paseo, move } = await connected(t, { agents: people({ [from]: { status: 'running' } }) });
  room.post();
  await until(() => paseo.agent(from).queue.length === 1, 'the queued wake');
  assert.equal((await move()).code, 0);
  await until(() => paseo.agent(from).queue.length === 0, 'the withdrawal');
  await until(() => paseo.accepted.some(item => item.agent === to), 'the wake of the new agent');
});

test('a wake that Paseo accepts only after the move began is withdrawn too', async t => {
  const { root, room, paseo, move } = await connected(t, { agents: people({ [from]: { status: 'running' } }) });
  const sending = Promise.withResolvers(), sent = Promise.withResolvers();
  paseo.onSend = async ({ agent }) => { if (agent === from) { sending.resolve(); await sent.promise; } };
  room.post();
  await sending.promise;
  assert.equal((await move()).code, 0);
  sent.resolve();
  await until(() => paseo.withdrawn.length === 1, 'the withdrawal');
  assert.deepEqual([paseo.agent(from).queue, saved(root).withdrawals], [[], undefined]);
});

test('a tool call in progress is answered before the seat moves', async t => {
  const { room, paseo, plugin, move } = await connected(t);
  const shim = await openShimOf(t, paseo), posting = Promise.withResolvers(), posted = Promise.withResolvers();
  // Also if the test fails before: a call that never ends would keep the plugin from stopping.
  stopBeforeRemoval(t, () => posted.resolve());
  room.onMessage = async post => { posting.resolve(); await posted.promise; return post(); };
  const call = shim.call('ac_message', { text: 'Last words' });
  await posting.promise;
  const moving = move();
  await until(() => plugin.lines.some(line => line.includes('starts to move')), 'the move');
  // The seat is still open for the first call, but not for another one.
  const { error } = await shim.call('ac_message', { text: 'One more' });
  assert.deepEqual([error?.code, room.moves.length], ['not_connected', 0]);
  posted.resolve();
  assert.equal((await call).isError, undefined);
  assert.equal((await moving).code, 0);
  assert.deepEqual(room.posted.map(item => item.text), ['Last words']);
});

test('a new agent that works is not interrupted and gets its tools when its turn ends', async t => {
  const { root, room, paseo, move } = await connected(t, { agents: people({ [to]: { status: 'running' } }) });
  room.post();
  assert.match((await move()).stdout, /is not interrupted\. It gets its room tools when the turn ends/);
  await delay(100);
  assert.deepEqual([paseo.reloaded, paseo.interrupted, paseo.accepted.filter(item => item.agent === to)], [[], [], []]);
  assert.match((await runRooms(root, ['status'])).stdout, /connected, unread events: 1, the agent is working\n {2}It is working now/);
  await paseo.endTurn(to);
  await until(() => paseo.accepted.some(item => item.agent === to), 'the wake');
  assert.deepEqual(paseo.reloaded, [to]);
});

for (const [what, prepare] of [['archived', paseo => paseo.archive(from)], ['deleted', async paseo => paseo.remove(from)]]) {
  test(`the seat of an agent that is ${what} moves`, async t => {
    const { root, room, paseo, move } = await connected(t, { wakeOptions: { lookEvery: 1 } });
    await prepare(paseo);
    room.post();
    if (what === 'archived') await until(() => saved(root).agents[from].connections[0].state === 'paused', 'the pause');
    assert.equal((await move()).stdout, moved);
    await until(() => paseo.accepted.some(item => item.agent === to), 'the wake of the new agent');
  });
}

test('the line about the move in the history of the room wakes nobody', async t => {
  const { root, room, paseo, move } = await connected(t, { joinEvents: true });
  assert.equal((await move()).code, 0);
  const line = room.events.at(-1);
  assert.deepEqual([line.kind, line.resource, line.only], ['moveAgentSeat', { kind: 'members', id: room.moves[0].answer.membership_id }, from]);
  await until(() => room.requests.some(item => item.route === '/events' && item.after >= line.seq), 'the new seat to have got the line');
  await delay(100);
  assert.equal(paseo.accepted.length, 0);
  // It counts as unread, like every event, until the agent reads its messages the next time.
  assert.deepEqual(await arrived(t, paseo), [undefined], 'the line, which has no text');
  await until(async () => (await runRooms(root, ['status'])).stdout.startsWith(`${to}  "Fake room"  connected\n`), 'nothing unread');
});
