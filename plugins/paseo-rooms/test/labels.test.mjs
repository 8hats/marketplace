import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { Health } from '../server/health.mjs';
import { Bindings, checkBindings } from '../server/storage.mjs';
import { connected, files, from, holder, killedCopy, next, openShim, other, saved, to as target } from '../test-support/moves.mjs';
import { allPoll, pluginHealthFile, readHealth, runRooms, start } from '../test-support/plugin.mjs';
import { until } from '../test-support/storage.mjs';

// The two ids that the owner's own service gives a connection, `client_id` and `server_id`.
// The owner sees them in `rooms status`. The model, the room, the log, the health files and the page never get them.

Health.tickSeconds = 1;
const client = 'garden-client.0001', server = 'garden-server:01';
const ids = { client_id: client, server_id: server };
const both = ['--client-id', client, '--server-id', server];
const bindingOf = (root, agentId = from) => saved(root).agents[agentId]?.connections[0];
const idsOf = (root, agentId) => { const { client_id, server_id } = bindingOf(root, agentId); return { client_id, server_id }; };
const idLine = `  client_id: ${client}, server_id: ${server}`;
const ok = async (root, args, input) => { const answer = await runRooms(root, args, input); assert.equal(answer.code, 0, answer.stderr); return answer.stdout; };
const refusal = async (root, args, input) => { const answer = await runRooms(root, args, input); assert.equal(answer.code, 1); assert.equal(answer.stdout, ''); return answer.stderr; };
const mentions = text => [client, server].filter(id => text.includes(id));

describe('the two ids of a connection', { concurrency: 4 }, () => {
test('connect saves both ids with the connection, and status shows them', async t => {
  const { root, room } = await connected(t);
  await ok(root, ['connect', target, ...both], room.invite());
  assert.deepEqual(idsOf(root, target), ids);
  for (const args of [['status'], ['status', target]]) assert.ok((await ok(root, args)).split('\n').includes(idLine));
  assert.doesNotMatch(await ok(root, ['status', from]), /client_id|server_id/);
});

test('connect refuses a value that holds the secret of its link, before the link is used', async t => {
  const { root, room } = await connected(t), link = room.invite(), secret = link.split('/').at(-1), form = `${room.origin}/agent-instructions#invite=${encodeURIComponent(link)}&name=50%`;
  const values = [`c-${secret}`, `${secret.replace(/^[_-]+/, '')}x`, `c${secret.slice(3, 23)}`];
  for (const input of [link, form]) {
    for (const args of values.flatMap(id => [[target, '--client-id', id, '--server-id', server], [target, '--client-id', client, '--server-id', id], [target, '--name', `Robin ${id}`], [id]])) {
      const error = await refusal(root, ['connect', ...args], input);
      assert.match(error, /^link_in_wrong_field: .*The link was not used\.\n$/);
      assert.ok(!error.includes(secret.slice(3, 23)));
    }
  }
  assert.ok(room.unused(link));
  assert.equal(bindingOf(root, target), undefined);
  await ok(root, ['connect', target, '--client-id', 'c0'.repeat(32), '--server-id', server, '--name', '100% Robin'], form);
  assert.equal(bindingOf(root, target).client_id, 'c0'.repeat(32));
});

test('connect refuses a name with any link in it, before its own link is used', async t => {
  const { root, room } = await connected(t), link = room.invite(), other = room.invite(), secret = other.split('/').at(-1);
  const names = [other, `Robin ${other}`, `${room.origin}/agent-instructions#token=${secret}`, encodeURIComponent(other), encodeURIComponent(encodeURIComponent(other)), other.replace('https://', '').toUpperCase(), 'https://garden.invalid'];
  for (const name of names) {
    const error = await refusal(root, ['connect', target, '--name', name], link);
    assert.match(error, /^link_in_wrong_field: .*The link was not used\.\n$/);
    assert.ok(!error.includes(name) && !error.includes(secret));
  }
  assert.ok(room.unused(link) && room.unused(other));
  assert.equal(bindingOf(root, target), undefined);
  await ok(root, ['connect', target, '--name', 'Robin: tulips/roses'], link);
});

test('connect takes the name and the host in its link for no secret', async t => {
  const { root, room } = await connected(t), name = 'customer-support-department-europe-west-001', host = 'agents-coworking-production-eu-central-0001';
  assert.match(await refusal(root, ['connect', target, '--name', host], `https://${host}.example.com/#/agent-invite/${'a'.repeat(43)}`), /^other_server: /);
  await ok(root, ['connect', target, '--name', name, '--client-id', 'customer-support-department-01', '--server-id', server], `${room.origin}/agent-instructions#invite=${encodeURIComponent(room.invite())}&name=${name}`);
  assert.equal(bindingOf(root, target).client_id, 'customer-support-department-01');
});

test('connect without ids stays as it is', async t => {
  const { root, room } = await connected(t);
  await ok(root, ['connect', target], room.invite());
  assert.deepEqual(Object.keys(bindingOf(root, target)).filter(key => key.endsWith('_id')), ['connection_id', 'room_id']);
});

test('one id alone or a wrong one is refused before the link is used, and is not repeated', async t => {
  const { root, room } = await connected(t);
  const wrong = ['', '-first', 'a b', 'a/b', 'ü', 'a'.repeat(65), 'a\n'];
  const pairs = [['--client-id', client], ['--server-id', server], ...wrong.flatMap(id => [[`--client-id=${id}`, '--server-id', server], ['--client-id', client, `--server-id=${id}`]])];
  await Promise.all(pairs.map(async pair => {
    const link = room.invite(), error = await refusal(root, ['connect', target, ...pair], link);
    assert.match(error, /^invalid_ids: /);
    assert.deepEqual(mentions(error), []);
    assert.ok(room.unused(link));
    assert.match(await refusal(root, ['label', from, ...pair]), /^invalid_ids: .*Nothing was changed\./);
  }));
  assert.equal(bindingOf(root, target), undefined);
  assert.equal(bindingOf(root).client_id, undefined);
});

test('the longest and the shortest id are accepted', async t => {
  const { root } = await connected(t);
  for (const id of ['a', '9', `A${'._:-'.repeat(15)}xyz`]) {
    await ok(root, ['label', from, '--client-id', id, '--server-id', id]);
    assert.deepEqual(idsOf(root), { client_id: id, server_id: id });
  }
});

test('label sets and replaces the ids and prints old and new', async t => {
  const { root } = await connected(t);
  assert.equal(await ok(root, ['label', from.slice(0, 8), ...both]), `Agent ${from} now has client_id ${client} and server_id ${server}. Before it had none.\n`);
  assert.deepEqual(idsOf(root), ids);
  assert.equal(await ok(root, ['label', from, '--client-id', 'c-2', '--server-id', 's-2']), `Agent ${from} now has client_id c-2 and server_id s-2. Before: client_id ${client} and server_id ${server}.\n`);
  assert.deepEqual(idsOf(root), { client_id: 'c-2', server_id: 's-2' });
});

test('label is refused without ids, for an unknown agent and while disconnecting', async t => {
  const { root, room, plugin } = await connected(t);
  assert.match(await refusal(root, ['label', from]), /^invalid_ids: /);
  assert.match(await refusal(root, ['label', target, ...both]), /^not_connected: /);
  assert.match(await refusal(root, ['label', from, 'more', ...both]), /^Usage:/);
  assert.match(await refusal(root, ['status', from, ...both]), /^Usage:/);
  await plugin.cleanup();
  new Bindings(root).update(from, bindingOf(root).connection_id, { state: 'paused', reason: 'disconnecting' });
  // The seat's lease is held by a living process, so the disconnect stays unfinished.
  const record = files(path.join(root, 'seats')).find(file => file.endsWith('.json'));
  writeFileSync(`${record}.lease`, JSON.stringify({ pid: process.ppid, nonce: 'x' }), { mode: 0o600 });
  await next(t, root, room);
  assert.match(await refusal(root, ['label', from, ...both]), /^disconnect_in_progress: .*Nothing was changed\./);
  assert.equal(bindingOf(root).client_id, undefined);
});

test('two agents may have the same client_id, and the same pair', async t => {
  const { root, room } = await connected(t);
  await ok(root, ['label', from, ...both]);
  await ok(root, ['connect', target, ...both], room.invite());
  assert.deepEqual([idsOf(root), idsOf(root, target)], [ids, ids]);
  await ok(root, ['label', target, '--client-id', client, '--server-id', 'another']);
  assert.deepEqual(idsOf(root, target), { client_id: client, server_id: 'another' });
});

test('the ids go with the connection when it is moved, and end with disconnect', async t => {
  const { root, room, move } = await connected(t);
  await ok(root, ['label', from, ...both]);
  assert.equal((await move()).code, 0);
  assert.deepEqual(holder(root), [target]);
  assert.deepEqual(idsOf(root, target), ids);
  assert.ok((await ok(root, ['status'])).includes(idLine));
  await ok(root, ['disconnect', target]);
  assert.deepEqual(mentions(readFileSync(path.join(root, 'bindings.json'), 'utf8')), []);
  await ok(root, ['connect', target], room.invite());
  assert.equal(bindingOf(root, target).client_id, undefined);
});

for (const step of ['asked', 'moved']) test(`the ids stay after a move that was interrupted when it was ${step}, and can be changed meanwhile`, async t => {
  const { root, room, move } = await connected(t, { patienceMs: 50 });
  await ok(root, ['label', from, ...both]);
  const reached = Promise.withResolvers();
  room.onMove = carryOut => { if (step === 'moved') carryOut(); reached.resolve(); return new Promise(() => {}); };
  const answer = move();
  await reached.promise;
  await answer;
  await ok(root, ['label', from, '--client-id', client, '--server-id', 'changed']);
  const copy = killedCopy(t, root);
  room.onMove = carryOut => carryOut();
  await next(t, copy, room);
  await until(() => holder(copy)[0] === target, 'the move');
  assert.deepEqual(idsOf(copy, target), { client_id: client, server_id: 'changed' });
});

test('the ids stay after a pause, an archive and a restart', async t => {
  const { root, room, plugin, paseo } = await connected(t);
  await ok(root, ['label', from, ...both]);
  await paseo.archive(from);
  await until(() => bindingOf(root).state === 'paused', 'the pause');
  assert.deepEqual(idsOf(root), ids);
  assert.ok((await ok(root, ['status'])).includes(idLine));
  await plugin.cleanup();
  const { paseo: later } = await next(t, root, room);
  assert.deepEqual(idsOf(root), ids);
  await later.open(from);
  await until(() => bindingOf(root).state === 'active', 'the end of the pause');
  assert.deepEqual(idsOf(root), ids);
});

test('nothing but bindings.json and the status holds the ids', async t => {
  const { root, room, plugin, paseo, move } = await connected(t, { joinEvents: true });
  // The room gets the body of each request too.
  const sent = [], { fetchFn } = room;
  room.fetchFn = (...args) => { sent.push(JSON.stringify([String(args[0]), args[1]?.headers, String(args[1]?.body)])); return fetchFn(...args); };
  await plugin.cleanup();
  const second = start(t, root, room);
  paseo.plugin = second;
  await until(() => second.lines.some(line => line.startsWith('started')), 'the start');
  await allPoll(room, [from]);
  await paseo.endTurn(other);
  await ok(root, ['label', from, ...both]);
  await ok(root, ['connect', target, '--name', 'Robin', ...both], room.invite());
  await paseo.open(from);
  const shim = await openShim(t, paseo, from), told = [JSON.stringify(await shim.tools())];
  room.post('postMessage', 'The tulips are here');
  await until(() => paseo.accepted.length >= 2, 'both wakes');
  told.push(JSON.stringify(paseo.accepted), JSON.stringify(paseo.agent(from).mcpServers));
  for (const [name, args] of [['ac_messages', {}], ['get_room_status', {}], ['get_watch_status', {}], ['ac_files', {}], ['ac_message', { text: 'Thank you' }], ['ac_messages', { client_id: 'x' }]]) told.push(JSON.stringify(await shim.call(name, args)));
  await paseo.archive(target);
  await ok(root, ['disconnect', target]);
  await paseo.endTurn(from);
  assert.equal((await move([from, other])).code, 0);
  told.push(JSON.stringify(await second.calls.read({ agent: other })), JSON.stringify(paseo.accepted));
  assert.match(told.at(-2), /"connections":\[\{/, 'the page shows the connection');
  await until(() => JSON.stringify(readHealth(root)).includes(other), 'the health file');
  assert.ok(sent.some(text => text.includes('Robin')), 'the requests were recorded');
  assert.deepEqual(mentions(told.join('\n')), [], 'the model and the page');
  assert.deepEqual(mentions(sent.join('\n')), [], 'the room');
  assert.deepEqual(mentions([...plugin.lines, ...second.lines].join('\n')), [], 'the log');
  assert.deepEqual(mentions(readFileSync(pluginHealthFile(root), 'utf8')), [], 'the health file');
  const holding = files(path.dirname(root)).filter(file => mentions(readFileSync(file, 'utf8')).length > 0);
  assert.deepEqual(holding, [path.join(root, 'bindings.json')]);
});
});

test('saved ids are checked when they are read', () => {
  const connection = { connection_id: '11111111-1111-4111-8111-111111111111', room_id: 'r', room_name: 'Garden', state: 'active', announced_seq: 0 };
  const value = change => ({ version: 1, agents: { [from]: { connections: [{ ...connection, ...change }] } } });
  assert.doesNotThrow(() => checkBindings(value({})));
  assert.doesNotThrow(() => checkBindings(value(ids)));
  for (const change of [{ client_id: client }, { server_id: server }, { ...ids, client_id: '' }, { ...ids, server_id: 5 }, { ...ids, client_id: null }, { ...ids, server_id: 'a b' }, { ...ids, client_id: 'a'.repeat(65) }]) {
    assert.throws(() => checkBindings(value(change)), { code: 'invalid_bindings' });
  }
});
