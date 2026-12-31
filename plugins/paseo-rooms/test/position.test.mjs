// The number in `rooms status <agent>`, behind which another service can go on.
import assert from 'node:assert/strict';
import fs, { chmodSync, lstatSync, readdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { test } from 'node:test';
import { fakeAuthor } from '../test-support/fake-room.mjs';
import { connected as seated, from, openShim, openShimOf, saved as bindings, to } from '../test-support/moves.mjs';
import { allPoll, runRooms, start, withPaseo } from '../test-support/plugin.mjs';
import { loseAnswer, ShimClient } from '../test-support/shim.mjs';
import { readRecord, stopBeforeRemoval, until } from '../test-support/storage.mjs';

const a = 'agent-a';
const status = async (root, ...args) => (await runRooms(root, ['status', ...args])).stdout;
/** The line about the position, or undefined. */
const line = async (root, agent = a) => (await status(root, agent)).split('\n').find(text => text.startsWith('  Position in the room: '));
const number = async (root, agent = a) => { const found = /^ {2}Position in the room: (\d+)\./.exec(await line(root, agent) ?? ''); return found && Number(found[1]); };

async function connected(t, options) {
  const context = await withPaseo(t, {}, options), { root, room, ids, paseo } = context;
  await paseo.open(a);
  const shim = new ShimClient(paseo.agent(a).mcpServers['paseo-rooms']);
  stopBeforeRemoval(t, () => shim.close());
  await shim.open();
  const row = () => readRecord(root, a, ids[a]);
  // The record is written a moment before the connector itself goes on with it. By its next poll it has.
  const fetched = async seq => { await until(() => row().cursor >= seq, `event ${seq} in the record`); await allPoll(room, [a], Date.now()); };
  return { ...context, shim, row, fetched, list: path.join(root, 'handover', `${ids[a]}.json`) };
}
/** One turn that reads the messages, and proves it unless `proven` is false. */
async function read({ paseo, shim }, { proven = true, args = {} } = {}) {
  await paseo.startTurn(a);
  const answer = await shim.call('ac_messages', args);
  assert.ok(Array.isArray(answer.messages), JSON.stringify(answer));
  if (proven) paseo.record(a, answer);
  await paseo.endTurn(a);
  return answer;
}

test('the status of one agent names the last event, and the list of all agents does not', async t => {
  const context = await connected(t), { root, room, fetched } = context;
  room.post(); room.post();
  await fetched(2);
  await read(context);
  await until(async () => await number(root) === 2, 'the number of the last event');
  assert.equal(await line(root), '  Position in the room: 2. A service that starts behind this number misses nothing.');
  assert.doesNotMatch(await status(root), /Position/);
});

test('the number is before the oldest event that is unread or not proven read', async t => {
  const context = await connected(t), { root, room, fetched, row } = context;
  room.post(); room.post(); room.post();
  await fetched(3);
  assert.equal(await number(root), 0);
  assert.match(await line(root), /^ {2}Position in the room: 0\. .* It is before the oldest of 3 events not read or not proven read\. To avoid repeats, let the agent read first\.$/);
  // Read and confirmed, but no turn proves it: `cursor` and the inbox alone would say 3 now.
  await read(context, { proven: false });
  await until(() => row().staged.length === 0, 'an empty inbox');
  assert.deepEqual([row().cursor, await number(root)], [3, 0]);
  await read(context);
  await until(async () => await number(root) === 3, 'the number after the proof');
  // A file stays unread until the agent takes it.
  const file = room.post('shareFile', 'plan.txt', { resource: 'attachment' });
  room.files.push({ id: file, agent: 'agent-b', name: 'plan.txt', mime: 'text/plain', bytes: Buffer.from('plan') });
  room.post();
  await fetched(5);
  await read(context);
  await until(() => row().staged.length === 1, 'only the file unread');
  await until(async () => (await line(root)).includes(' oldest of 1 event '), 'the message proven');
  assert.equal(await number(root), 3);
  const taken = await context.shim.call('ac_files', { wire_ids: [file] });
  assert.deepEqual(taken.files?.map(item => item.wire_id), [file], JSON.stringify(taken));
  await until(async () => await number(root) === 5, 'the number after the file');
});

test('a message that waits longer than others were read holds the number before it', async t => {
  const context = await connected(t), { root, room, fetched, row } = context;
  room.post(); room.post();
  await fetched(2);
  await read(context, { args: { wire_ids: [row().staged[1].resource.id] } });
  await until(() => row().staged.length === 1, 'one message read');
  assert.equal(await number(root), 0);
});

test('the agent\'s own messages do not hold the number back once their author is known', async t => {
  const context = await connected(t), { root, room, fetched, row } = context, own = fakeAuthor(row().agent_id, a);
  room.post(); room.post('postMessage', 'Mine', { author: own });
  await fetched(2);
  await read(context, { args: { limit: 1 } });
  await until(() => row().staged.length === 1, 'the own message unread');
  await until(async () => await number(root) === 2, 'the number behind the own message');
  // One from somebody else after it holds the number, and the own one before it still does not.
  room.post(); room.post('postMessage', 'Mine too', { author: own });
  await fetched(4);
  await until(async () => await number(root) === 2 && (await line(root)).includes(' oldest of 1 event '), 'the number before the message of somebody else');
});

test('an unread event of an unknown author holds the number', async t => {
  const context = await connected(t), { root, room, fetched, row } = context;
  const id = room.post('postMessage', 'Mine', { author: fakeAuthor(row().agent_id, a) });
  room.unreadable.add(id);
  await fetched(1);
  assert.equal(await number(root), 0);
  room.unreadable.delete(id);
  await until(async () => await number(root) === 1, 'the author');
});

test('no number, and the reason, when it is not known what the agent has', async t => {
  const context = await connected(t), { root, room, fetched, list, paseo, row } = context;
  room.post();
  await fetched(1);
  await read(context, { proven: false });
  await until(() => row().staged.length === 0, 'an empty inbox');
  const saved = readFileSync(list, 'utf8');
  // An entry without a place in the order of events.
  writeFileSync(list, JSON.stringify(JSON.parse(saved, (key, value) => (key === 'seq' ? undefined : value))));
  assert.match(await line(root), /Position in the room: not known, because it is not saved where a given message stands\./);
  chmodSync(list, 0);
  assert.match(await line(root), /not known, because the list of given messages cannot be read or saved\./);
  chmodSync(list, 0o600);
  writeFileSync(list, saved);
  assert.equal(await number(root), 0);
  writeFileSync(list, saved.slice(0, -3));
  assert.match(await line(root), /not known, because a list of given messages was damaged\./);
  await paseo.archive(a);
  await until(async () => /not known, because the connection is not open\./.test(await line(root)), 'the paused connection');
});

test('of two events about the same thing the first one holds the number', async t => {
  const { root, room, fetched } = await connected(t), id = room.post();
  room.post();
  room.events.push({ ...room.events[0], seq: 3, event_id: randomUUID() });
  assert.equal(room.events[2].resource.id, id);
  await fetched(3);
  assert.equal(await number(root), 0);
});

test('a file whose answer was lost holds the number, also after a restart, until the same call returns it', async t => {
  const context = await connected(t), { root, room, fetched, paseo, plugin, row } = context;
  room.post();
  const file = room.post('shareFile', 'plan.txt', { resource: 'attachment' });
  room.files.push({ id: file, agent: 'agent-b', name: 'plan.txt', mime: 'text/plain', bytes: Buffer.from('plan') });
  await fetched(2);
  await read(context);
  await until(async () => await number(root) === 1, 'the number before the file');
  await loseAnswer(paseo.agent(a).mcpServers['paseo-rooms'], { name: 'ac_files', arguments: { wire_ids: [file] } });
  await until(() => row().staged.length === 0, 'the file taken');
  assert.match(await line(root), /room: 1\. .* oldest of 1 event /);
  await plugin.cleanup();
  context.plugin = paseo.plugin = start(t, root, room);
  await paseo.endTurn('other');
  await allPoll(room, [a]);
  assert.equal(await number(root), 1);
  // As an older version saved it: without the place of the file.
  const folder = path.join(root, 'shims'), saved = path.join(folder, readdirSync(folder, { recursive: true }).find(name => path.basename(name).startsWith('reply-'))), reply = JSON.parse(readFileSync(saved, 'utf8'));
  writeFileSync(saved, JSON.stringify({ id: reply.id, at: reply.at, result: reply.result }));
  assert.match(await line(root), /not known, because it is not saved where a given message stands\./);
  writeFileSync(saved, JSON.stringify(reply));
  const again = await context.shim.call('ac_files', { wire_ids: [file] });
  assert.deepEqual([again.files?.map(item => item.wire_id), Boolean(again.saved_answer)], [[file], true], JSON.stringify(again));
  await until(async () => await number(root) === 2, 'the number after the file');
});

/** Puts a file into the room and returns its id. `event` is false while the room has not told of it yet. */
function share(room, name, { event = true, author } = {}) {
  const file = event ? room.post('shareFile', name, { resource: 'attachment' }) : randomUUID();
  room.files.push({ id: file, agent: 'agent-b', name, mime: 'text/plain', bytes: Buffer.from(name), author });
  return file;
}
const take = (...files) => ({ name: 'ac_files', arguments: { wire_ids: files } });
const open = file => ({ name: 'ac_files', arguments: { open_wire_id: file } });
const settings = (paseo, agent = a) => paseo.agent(agent).mcpServers['paseo-rooms'];
/** The saved answers of all agents, as paths. */
const answers = root => { const folder = path.join(root, 'shims'); return readdirSync(folder, { recursive: true }).filter(name => path.basename(name).startsWith('reply-')).map(name => path.join(folder, name)); };
const change = (file, edit) => { const { mtime } = lstatSync(file); writeFileSync(file, edit(readFileSync(file, 'utf8'))); utimesSync(file, mtime, mtime); };
/** As 0.7.1 saves an answer. */
const older = file => change(file, text => { const { id, at, result } = JSON.parse(text); return JSON.stringify({ id, at, result }); });
function age(file, days) {
  const at = new Date(Date.now() - days * 864e5);
  try { change(file, text => JSON.stringify({ ...JSON.parse(text), at: at.toISOString() })); } catch { /* A damaged one. */ }
  utimesSync(file, at, at);
}
const UNKNOWN = /not known, because it is not saved where a given message stands\./;

test('a file that the agent opens no longer holds the number, unless that answer is lost too', async t => {
  const { root, room, fetched, paseo, shim, row } = await connected(t), files = [share(room, 'one'), share(room, 'two')];
  await fetched(2);
  await loseAnswer(settings(paseo), take(...files));
  await until(() => row().staged.length === 0, 'the files taken');
  assert.equal(await number(root), 0);
  await loseAnswer(settings(paseo), open(files[0]));
  assert.equal((await shim.call('ac_files', { open_wire_id: randomUUID() })).isError, true);
  // An answer that only names files: the agent has none of them from it.
  await shim.call('ac_files');
  assert.equal(await number(root), 0);
  assert.equal((await shim.call('ac_files', { open_wire_id: files[0] })).file?.id, files[0]);
  await until(async () => await number(root) === 1, 'the number between the two');
  assert.match(await line(root), / oldest of 1 event /);
  assert.equal((await shim.call('ac_files', { open_wire_id: files[1] })).file?.id, files[1]);
  await until(async () => await number(root) === 2, 'the number after both');
  // The same call still gets its answer.
  const again = await shim.call('ac_files', { wire_ids: files });
  assert.deepEqual([again.files?.map(item => item.wire_id), Boolean(again.saved_answer)], [files, true], JSON.stringify(again));
});

test('a file in a lost answer holds the number for seven days at most, and the answer stays', async t => {
  const { root, room, fetched, paseo, shim, row } = await connected(t), file = share(room, 'one');
  await fetched(1);
  await loseAnswer(settings(paseo), take(file));
  await until(() => row().staged.length === 0, 'the file taken');
  const [answer] = await until(() => { const all = answers(root); return all.length === 1 && all; }, 'the saved answer');
  age(answer, 6.9);
  assert.equal(await number(root), 0);
  age(answer, 7.1);
  assert.equal(await number(root), 1);
  const again = await shim.call('ac_files', { wire_ids: [file] });
  assert.deepEqual([again.files?.map(item => item.wire_id), Boolean(again.saved_answer)], [[file], true], JSON.stringify(again));
});

test('a saved answer that is damaged gives the reason, for seven days at most', async t => {
  const { root, room, fetched, paseo, row } = await connected(t), file = share(room, 'one');
  await fetched(1);
  await loseAnswer(settings(paseo), take(file));
  await until(() => row().staged.length === 0, 'the file taken');
  const [answer] = await until(() => { const all = answers(root); return all.length === 1 && all; }, 'the saved answer');
  change(answer, text => text.slice(0, -3));
  // A later lost answer does not hide that something is not known.
  await loseAnswer(settings(paseo), { name: 'ac_message', arguments: { text: 'later' } });
  await until(() => answers(root).length === 2, 'both saved answers');
  assert.match(await line(root), /not known, because /);
  age(answer, 7.1);
  assert.equal(await number(root), 1);
});

test('the agent\'s own file in a lost answer does not hold the number', async t => {
  const { root, room, fetched, paseo, row } = await connected(t), own = share(room, 'mine', { author: fakeAuthor(row().agent_id, a) }), file = share(room, 'one');
  await fetched(2);
  await loseAnswer(settings(paseo), take(own, file));
  await until(() => row().staged.length === 0, 'the files taken');
  assert.equal(await number(root), 1);
  const [answer] = await until(() => { const all = answers(root); return all.length === 1 && all; }, 'the saved answer');
  older(answer);
  assert.match(await line(root), UNKNOWN);
  change(answer, text => { const reply = JSON.parse(text); reply.result.structuredContent.files.length = 1; return JSON.stringify(reply); });
  assert.equal(await number(root), 2);
});

test('a later lost answer does not end what an earlier one holds', async t => {
  const { root, room, fetched, paseo, shim, row } = await connected(t), files = [share(room, 'one'), share(room, 'two')];
  await fetched(2);
  await loseAnswer(settings(paseo), take(files[0]));
  await loseAnswer(settings(paseo), take(files[1]));
  await until(() => row().staged.length === 0, 'the files taken');
  await loseAnswer(settings(paseo), { name: 'ac_message', arguments: { text: 'lost' } });
  await until(() => room.posted.length === 1, 'the message');
  assert.equal(await number(root), 0);
  // Each of these saves an answer for a moment, and it arrives.
  for (const text of ['two', 'three']) assert.equal((await shim.call('ac_message', { text })).isError, undefined);
  assert.equal(await number(root), 0);
  const again = await shim.call('ac_files', { wire_ids: [files[0]] });
  assert.deepEqual([again.files?.map(item => item.wire_id), Boolean(again.saved_answer)], [[files[0]], true], JSON.stringify(again));
  await until(async () => await number(root) === 1, 'the number before the second file');
  await shim.call('ac_files', { open_wire_id: files[1] });
  await until(async () => await number(root) === 2, 'the number after both');
  // What holds nothing any more is limited as before.
  await loseAnswer(settings(paseo), { name: 'ac_message', arguments: { text: 'last' } });
  await until(() => answers(root).length === 1, 'only the last lost answer');
});

test('a file that was taken before the room told of it is not skipped, until the agent opens it', async t => {
  const { root, room, fetched, paseo, shim, row } = await connected(t);
  room.post('postMessage', 'Mine', { author: fakeAuthor(row().agent_id, a) });
  await fetched(1);
  await until(async () => await number(root) === 1, 'the number before the file');
  const file = share(room, 'one', { event: false });
  await loseAnswer(settings(paseo), take(file));
  await until(() => row().consumed_files.includes(file), 'the file taken');
  assert.match(await line(root), UNKNOWN);
  // Its event comes now, and the connector confirms it at once, as the agent has taken it.
  room.events.push({ seq: 2, event_id: randomUUID(), kind: 'shareFile', resource: { kind: 'attachment', id: file }, at: new Date().toISOString() });
  await fetched(2);
  await until(() => !row().staged.some(event => event.resource.id === file), 'the confirmed file');
  assert.match(await line(root), UNKNOWN);
  await shim.call('ac_files', { open_wire_id: file });
  await until(async () => await number(root) === 2, 'the number after the file');
});

for (const isOlder of [false, true]) test(`after a disconnect a lost answer${isOlder ? ' of 0.7.1' : ''} says nothing about the next connection`, async t => {
  const { root, room, fetched, paseo, row } = await connected(t), file = share(room, 'one');
  await fetched(1);
  await loseAnswer(settings(paseo), take(file));
  await until(() => row().staged.length === 0, 'the file taken');
  const [answer] = await until(() => { const all = answers(root); return all.length === 1 && all; }, 'the saved answer');
  if (isOlder) older(answer);
  assert.equal((await runRooms(root, ['disconnect', a])).code, 0);
  assert.deepEqual(answers(root), []);
  const { code, stderr } = await runRooms(root, ['connect', a], room.invite());
  assert.equal(code, 0, stderr);
  await until(async () => await number(root) !== null, 'a number for the new connection');
});

test('a file whose answer the old agent lost holds the number of the new one after a move', async t => {
  const { root, room, connection, paseo, move } = await seated(t), old = await openShimOf(t, paseo), row = () => readRecord(root, from, connection);
  room.post();
  const file = share(room, 'one');
  await until(() => row().staged.length === 2, 'both events');
  await paseo.startTurn(from);
  const read = await old.call('ac_messages');
  paseo.record(from, read);
  await paseo.endTurn(from);
  await loseAnswer(settings(paseo, from), take(file));
  await until(() => row().staged.length === 0, 'the file taken');
  await until(async () => await number(root, from) === 1, 'the number before the file');
  // What the old agent wrote is not an answer for the new one.
  await loseAnswer(settings(paseo, from), { name: 'ac_message', arguments: { text: 'same' } });
  assert.equal((await move()).code, 0);
  assert.deepEqual(Object.keys(bindings(root).agents), [to]);
  await until(async () => (await line(root, to)) && !/is not open/.test(await line(root, to)), 'the open connection of the new agent');
  assert.equal(await number(root, to), 1);
  const next = await openShim(t, paseo, to);
  assert.equal((await next.call('ac_message', { text: 'same' })).saved_answer, undefined);
  assert.equal(room.posted.length, 2);
  await next.call('ac_files', { open_wire_id: file });
  await until(async () => await number(root, to) === 2, 'the number after the file');
});

// Not beside others: it changes how this process reads files.
test('a list that cannot be read at one moment gives the reason, never a number that is too high', async t => {
  const context = await connected(t), { root, room, fetched, list, row } = context;
  room.post();
  await fetched(1);
  await read(context, { proven: false });
  await until(() => row().staged.length === 0, 'an empty inbox');
  assert.equal(await number(root), 0);
  const original = fs.readFileSync;
  let left = null, reads = 0;
  t.mock.method(fs, 'readFileSync', (file, ...rest) => {
    if (file === list) { reads++; if (left !== null && left-- === 0) throw Object.assign(new Error('EIO'), { code: 'EIO' }); }
    return original(file, ...rest);
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  await number(root);
  const count = reads, shown = [];
  assert.ok(count > 0);
  for (let failing = 0; failing < count + 2; failing++) { left = failing; shown.push(await line(root)); left = null; }
  t.diagnostic(`${count} reads of the list for one status`);
  assert.ok(shown.some(text => /not known, because the list of given messages cannot be read or saved\./.test(text)), shown.join('\n'));
  for (const text of shown) assert.match(text, /room: (?:0\.|not known, because the list)/, shown.join('\n'));
});
