import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { connected, from, to as target } from '../test-support/moves.mjs';
import { agents, allPoll, FakePaseo, openRequest, runRooms, setup, start, withPaseo } from '../test-support/plugin.mjs';
import { ShimClient } from '../test-support/shim.mjs';
import { readRecord, stopBeforeRemoval, until } from '../test-support/storage.mjs';

// The pause before a wake, which the owner sets for one connection with `rooms wake-delay`.
// Without it nothing changes; that is what `wakes.test.mjs` and `cli-wakes.test.mjs` check.

const a = 'agent-a';
const file = root => path.join(root, 'bindings.json');
const saved = (root, agentId = a) => JSON.parse(readFileSync(file(root), 'utf8')).agents[agentId].connections[0];
function change(root, values) {
  const all = JSON.parse(readFileSync(file(root), 'utf8'));
  Object.assign(all.agents[a].connections[0], values);
  writeFileSync(file(root), JSON.stringify(all));
}
const to = (paseo, agentId = a) => paseo.accepted.filter(item => item.agent === agentId);
const woken = (paseo, count = 1) => until(() => to(paseo).length >= count, `wake ${count}`);
const arrived = (root, id) => until(() => readRecord(root, a, saved(root).connection_id).staged.some(event => event.resource.id === id), 'the message');
const setDelay = async (root, seconds, agent = a) => { const answer = await runRooms(root, ['wake-delay', agent, String(seconds)]); assert.equal(answer.code, 0, answer.stderr); return answer.stdout; };
/** The moment from which the pause counts. It is saved. */
const first = root => until(() => saved(root).first_waiting, 'the pause').then(({ at }) => at);
/** Notes when each wake of the agent went out. */
function times(paseo) {
  const at = [];
  paseo.onSend = async ({ agent }) => { if (agent === a) at.push(Date.now()); };
  return at;
}
async function withDelay(t, seconds, agent, options) {
  const context = await withPaseo(t, agent, options);
  await setDelay(context.root, seconds);
  return { ...context, at: times(context.paseo) };
}
/** Opens the agent's tools and reads. The turn shows the answer. */
async function read(t, paseo, root) {
  const { mcpServers } = await paseo.plugin.hooks['agent.open.before']({ request: openRequest(a) }, { paseo: paseo.api }), shim = new ShimClient(mcpServers['paseo-rooms']);
  stopBeforeRemoval(t, () => shim.close());
  await shim.open();
  const answer = await shim.call('ac_messages'), { messages } = answer;
  paseo.record(a, answer);
  await until(() => !readRecord(root, a, saved(root).connection_id).staged.some(event => messages.some(message => message.wire_id === event.resource.id)), 'the confirmation');
  return messages.map(message => message.text);
}

// They mostly wait, and each has its own room, storage and Paseo, so they run side by side.
describe('the pause before a wake', { concurrency: 4 }, () => {
test('five messages in the pause make one wake that names them all', async t => {
  const { root, room, paseo, at } = await withDelay(t, 2);
  for (let index = 1; index <= 5; index++) { room.post('postMessage', `message ${index}`); await delay(150); }
  const began = await first(root);
  await woken(paseo);
  assert.ok(at[0] >= began + 2000, `after ${at[0] - began} ms`);
  assert.match(to(paseo)[0].text, /\] 5 new messages from "Person"/);
  assert.equal((await read(t, paseo, root)).length, 5);
  await paseo.endTurn(a);
  await delay(2500);
  assert.equal(to(paseo).length, 1, 'nothing is announced twice');
  assert.equal(saved(root).first_waiting, undefined);
});

test('a steady stream does not put the wake off beyond the pause, and loses nothing', async t => {
  const { root, room, paseo, at } = await withDelay(t, 1);
  const sent = [];
  let isDone = false;
  const stream = (async () => { while (!isDone) { sent.push(`message ${sent.length + 1}`); room.post('postMessage', sent.at(-1)); await delay(100); } })();
  const began = await first(root);
  await woken(paseo);
  assert.ok(at[0] - began >= 1000 && at[0] - began < 2500, `after ${at[0] - began} ms, while the stream went on`);
  const [, named] = to(paseo)[0].text.match(/\] (\d+) new messages/);
  assert.ok(Number(named) >= 2);
  isDone = true;
  await stream;
  // What came after the wake is announced after its turn.
  await arrived(root, room.post('postMessage', 'the last'));
  await paseo.endTurn(a);
  await woken(paseo, 2);
  const [, later] = to(paseo)[1].text.match(/\] (\d+) new message/);
  assert.equal(Number(named) + Number(later), sent.length + 1, 'every message is announced once');
  assert.deepEqual(await read(t, paseo, root), [...sent, 'the last']);
});

test('a restart in the pause neither starts it anew nor loses a message', async t => {
  const { root, room, plugin, paseo, at } = await withDelay(t, 4);
  room.post('postMessage', 'before');
  const began = await first(root);
  await delay(2000);
  await plugin.cleanup();
  room.post('postMessage', 'while nothing runs');
  const restarted = Date.now();
  paseo.plugin = start(t, root, room);
  await paseo.endTurn('other');
  await woken(paseo);
  assert.equal(at.length, 1);
  assert.ok(at[0] >= began + 4000 && at[0] < restarted + 4000, `${at[0] - began} ms after the first message, ${at[0] - restarted} ms after the restart`);
  assert.match(to(paseo)[0].text, /\] 2 new messages/);
});

test('after a restart of the daemon the pause holds for a wake through the CLI too', async t => {
  const { root, room } = await setup(t), gone = { status: 'closed', archivedAt: new Date().toISOString() };
  const paseo = new FakePaseo(null, { [a]: { status: 'closed' }, 'agent-b': gone, 'agent-c': gone, other: {} });
  change(root, { wake_delay: 2 });
  const plugin = start(t, root, room, { wakeOptions: { cli: paseo.cli } });
  paseo.plugin = plugin;
  await allPoll(room, agents.slice(0, 1));
  room.post();
  const began = await first(root);
  room.post();
  await delay(1000);
  assert.equal(paseo.cliSends.length, 0);
  await woken(paseo);
  assert.ok(Date.now() >= began + 2000);
  assert.equal(to(paseo)[0].cli, true);
  assert.match(to(paseo)[0].text, /\] 2 new messages/);
});

test('an agent that reads by itself in the pause gets no wake, and the next message starts a new pause', async t => {
  const { root, room, paseo, at } = await withDelay(t, 2);
  room.post('postMessage', 'one');
  const began = await first(root);
  await paseo.startTurn(a);
  assert.deepEqual(await read(t, paseo, root), ['one']);
  await paseo.endTurn(a);
  await delay(Math.max(0, began + 1500 - Date.now()));
  room.post('postMessage', 'two');
  const again = await until(() => saved(root).first_waiting?.at !== began && saved(root).first_waiting, 'the new pause');
  assert.ok(again.at >= began + 1500);
  await woken(paseo);
  assert.equal(at.length, 1);
  assert.ok(at[0] >= again.at + 2000);
  assert.match(to(paseo)[0].text, /\] 1 new message/);
});

test('its own messages do not start the pause', async t => {
  const { root, room, ids, paseo, at } = await withDelay(t, 2);
  await arrived(root, room.post('postMessage', 'mine', { author: { id: readRecord(root, a, ids[a]).agent_id, name: a } }));
  await delay(1200);
  assert.equal(saved(root).first_waiting, undefined);
  room.post();
  const began = await first(root);
  await woken(paseo);
  assert.ok(at[0] >= began + 2000);
  assert.match(to(paseo)[0].text, /\] 1 new message/);
});

test('a wake that waits in the queue of a busy agent takes later messages along at once', async t => {
  const { root, room, paseo } = await withDelay(t, 1, { status: 'running' });
  room.post();
  await woken(paseo);
  await until(() => saved(root).wake?.text === null, 'the accepted wake');
  room.post();
  await until(() => saved(root).announced_seq === 2, 'the joined message');
  assert.equal(saved(root).first_waiting, undefined, 'without a pause');
  await delay(1300);
  assert.equal(to(paseo).length, 1);
});

test('the one reminder: without news it comes at once, with news one wake names both at the end of the pause', async t => {
  const { root, room, paseo, at } = await withDelay(t, 2);
  room.post();
  await woken(paseo);
  const ended = Date.now();
  await paseo.endTurn(a);
  await woken(paseo, 2);
  assert.ok(at[1] < ended + 2000);
  assert.match(to(paseo)[1].text, /Reminder: 1 message/);
  await paseo.endTurn(a);
  await until(() => saved(root).failed_seq === 1, 'the end of the reminder');

  room.post();
  await woken(paseo, 3);
  const posted = Date.now();
  await arrived(root, room.post());
  await paseo.endTurn(a);
  // If the computer stands still for the whole pause, the wake is due at the first look, and no pause is ever saved.
  const began = await until(() => saved(root).first_waiting?.at ?? (to(paseo).length >= 4 && posted), 'the pause or its end');
  await woken(paseo, 4);
  assert.ok(at[3] >= began + 2000);
  assert.match(to(paseo)[3].text, /\] 1 new message .* Also waiting: 1 older message/);
  await paseo.endTurn(a);
  await woken(paseo, 5);
  assert.match(to(paseo)[4].text, /Reminder: 1 message/, 'the newest one gets its reminder too');
  await paseo.endTurn(a);
  await until(() => saved(root).failed_seq === 3, 'the end of the last reminder');
  await delay(300);
  assert.equal(to(paseo).length, 5);
});

test('a setting changed in the pause counts from the same first message', async t => {
  const { root, room, paseo, at } = await withDelay(t, 300);
  room.post();
  const began = await first(root);
  assert.match((await runRooms(root, ['status', a])).stdout, /, wake delay: 300 s/);
  assert.match(await setDelay(root, 2), /is woken 2 s after the first new message/);
  await woken(paseo);
  assert.ok(at[0] >= began + 2000);
  await read(t, paseo, root);
  await paseo.endTurn(a);

  // Longer: the old end passes without a wake. Removed: the wake comes at once, and nothing of it stays saved.
  room.post();
  const second = await first(root);
  await setDelay(root, 200);
  await delay(Math.max(0, second + 2500 - Date.now()));
  assert.equal(to(paseo).length, 1);
  assert.equal(saved(root).first_waiting.at, second);
  assert.match(await setDelay(root, 0), /is woken at once again/);
  await woken(paseo, 2);
  assert.deepEqual([saved(root).wake_delay, saved(root).first_waiting], [undefined, undefined]);
  assert.doesNotMatch((await runRooms(root, ['status', a])).stdout, /wake delay/);
});

test('the pause is no fault: status and the regular look show none, and the look does not end it', async t => {
  const { root, room, plugin, paseo } = await withDelay(t, 300, {}, { wakeOptions: { lookEvery: 1 } });
  room.post();
  const began = await first(root), looks = paseo.refreshed.length;
  await plugin.hooks['agent.turn.after']({ agent: { id: 'other' }, turnId: 'x', outcome: { kind: 'completed' } }, { paseo: paseo.api });
  await delay(1000);
  const { stdout } = await runRooms(root, ['status', a]);
  assert.match(stdout, /connected, unread events: 1, wake delay: 300 s\n/);
  assert.doesNotMatch(stdout, /fault|not proven read after a reminder/);
  assert.ok(paseo.refreshed.length >= looks);
  assert.deepEqual([to(paseo).length, saved(root).first_waiting.at, saved(root).failed_seq ?? 0, saved(root).state], [0, began, 0, 'active']);
  assert.ok(!plugin.lines.some(line => line.includes('will retry') || line.includes('cannot wake')));
});

test('rooms disconnect in the pause ends it', async t => {
  const { root, room, paseo } = await withDelay(t, 1);
  room.post();
  await first(root);
  assert.equal((await runRooms(root, ['disconnect', a])).code, 0);
  await delay(1500);
  assert.equal(to(paseo).length, 0);
});

test('rooms move in the pause takes the setting and the first moment along', async t => {
  const { root, room, paseo, move } = await connected(t);
  await setDelay(root, 4, from);
  room.post();
  const { at } = await until(() => saved(root, from).first_waiting, 'the pause');
  assert.equal((await move()).code, 0);
  assert.equal(saved(root, target).wake_delay, 4);
  await until(() => paseo.accepted.some(item => item.agent === target), 'the wake of the new agent');
  assert.ok(Date.now() >= at + 4000);
  assert.ok(!paseo.accepted.some(item => item.agent === from));
  assert.equal(saved(root, target).first_waiting, undefined);
});

test('rooms wake-delay refuses other values and changes nothing then', async t => {
  const { root } = await withPaseo(t), before = readFileSync(file(root), 'utf8');
  for (const value of ['301', '1.5', '-1', 'soon', '']) {
    const answer = await runRooms(root, ['wake-delay', a, value]);
    assert.deepEqual([answer.code, answer.stdout], [1, ''], value);
    assert.match(answer.stderr, value === '-1' ? /^Usage:/ : /^invalid_delay: Give a whole number of seconds from 0 to 300\. Nothing was changed\./, value);
  }
  for (const args of [['wake-delay'], ['wake-delay', a], ['wake-delay', a, '1', '2'], ['wake-delay', a, '1', '--name', 'x']]) assert.match((await runRooms(root, args)).stderr, /^Usage:/);
  assert.match((await runRooms(root, ['wake-delay', 'agent-x', '3'])).stderr, /^not_connected/);
  assert.equal(readFileSync(file(root), 'utf8'), before);
  await setDelay(root, 0);
  assert.equal(readFileSync(file(root), 'utf8'), before, '0 is the same as not set');
});

test('a bindings file with a damaged pause is refused', async t => {
  const { root, room, plugin } = await withPaseo(t);
  await plugin.cleanup();
  for (const values of [{ wake_delay: 0 }, { wake_delay: 301 }, { wake_delay: '30' }, { wake_delay: 1.5 }, { first_waiting: 1 }, { first_waiting: { seq: 1 } }, { first_waiting: { seq: -1, at: 1 } }, { first_waiting: { seq: 1, at: 'x' } }]) {
    change(root, { wake_delay: undefined, first_waiting: undefined, ...values });
    assert.throws(() => start(t, root, room), /invalid_bindings/, JSON.stringify(values));
  }
});
});
