import assert from 'node:assert/strict';
import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Bindings } from '../server/storage.mjs';
import { connected, from, hasRecord, holder, killedCopy, moved, next, openShimOf, other, people, saved, to } from '../test-support/moves.mjs';
import { allPoll, readHealth, runRooms } from '../test-support/plugin.mjs';
import { readRecord, until } from '../test-support/storage.mjs';

test('today\'s service cannot move a seat: the old agent keeps it and its messages', async t => {
  const { root, room, connection, credential, paseo, plugin, move } = await connected(t, { agents: people({ [from]: { status: 'running' } }) });
  room.canMove = false;
  room.post();
  await until(() => paseo.agent(from).queue.length === 1, 'the queued wake');
  const { code, stdout, stderr } = await move();
  assert.deepEqual([code, stdout], [1, '']);
  assert.equal(stderr, 'move_not_supported: The room service cannot move connections yet. The connection was not moved, and the old agent keeps it.\n');
  assert.equal(room.requests.some(item => item.route === '/seat/move'), false);
  assert.deepEqual([holder(root), hasRecord(root, to, connection), readRecord(root, from, connection).credential], [[from], false, credential]);
  const [left] = saved(root).agents[from].connections;
  assert.deepEqual([left.state, left.reason, left.move], ['active', undefined, undefined]);
  await allPoll(room, [from]);
  // Its wake was withdrawn, so it is told once more.
  await until(() => paseo.accepted.filter(item => item.agent === from).length === 2 && paseo.agent(from).queue.length === 1, 'the next wake');
  assert.ok(plugin.lines.some(line => line.includes('was given up code=move_not_supported')));
  assert.deepEqual([paseo.reloaded, (await runRooms(root, ['status'])).code], [[], 0]);
});

test('without a network nothing is asked, and the old agent keeps the seat', async t => {
  const { root, room, connection, paseo, move } = await connected(t);
  room.offline = true;
  assert.match((await move()).stderr, /The room service cannot be reached\. The connection was not moved, and the old agent keeps it\./);
  assert.deepEqual([holder(root), hasRecord(root, to, connection)], [[from], false]);
  room.offline = false;
  await allPoll(room, [from]);
  assert.deepEqual(paseo.accepted, []);
  // The same command works later.
  assert.equal((await move()).code, 0);
});

const answers = (status, code) => ({ status, body: JSON.stringify({ error: { code, message: 'Refused' } }) });
for (const [status, code] of [[409, 'invalid_state'], [403, 'forbidden'], [404, 'not_found'], [409, 'connector_incompatible'], [409, 'move_conflict']]) test(`a refusal of the room (${status} ${code}) gives the seat back`, async t => {
  const { root, room, connection, credential, move } = await connected(t);
  room.onMove = () => answers(status, code);
  const { stderr } = await move();
  assert.ok(stderr.startsWith(`${code}: `) && stderr.includes('The room service refused the move. The connection was not moved'), stderr);
  assert.deepEqual([holder(root), hasRecord(root, to, connection), saved(root).agents[from].connections[0].state, room.accepts(credential)], [[from], false, 'active', true]);
});

test('a room that does not answer whether it can move seats is asked nothing else', async t => {
  const { root, room, connection, move } = await connected(t);
  room.failSession = true;
  assert.match((await move()).stderr, /^central_unavailable: .*The connection was not moved, and the old agent keeps it/);
  assert.deepEqual([holder(root), hasRecord(root, to, connection), room.requests.some(item => item.route === '/seat/move')], [[from], false, false]);
});

test('a refusal of the new credential for another reason than 401 does not end a move that the room has made', async t => {
  const { root, room, connection, move } = await connected(t);
  const asked = [];
  room.onMove = carryOut => {
    asked.push(room.moves.length);
    if (asked.length === 1) { carryOut(); throw new Error('the line broke'); }
    return asked.length < 4 ? answers(409, 'connector_incompatible') : carryOut();
  };
  assert.equal((await move()).stdout, moved);
  assert.deepEqual([asked, holder(root), room.accepts(readRecord(root, to, connection).credential)], [[0, 1, 1, 1], [to], true]);
});

for (const refusal of [[409, 'invalid_state'], [403, 'forbidden'], [404, 'not_found'], [409, 'connector_incompatible']]) test(`a room that refuses every call of the agent (${refusal.join(' ')}) is not asked to move the seat`, async t => {
  const { root, room, connection, credential, move } = await connected(t);
  room.refuses = refusal;
  const { stderr } = await move();
  assert.ok(stderr.startsWith(`${refusal[1]}: `) && stderr.includes('The connection was not moved, and the old agent keeps it'), stderr);
  assert.deepEqual([room.requests.some(item => item.route === '/seat/move'), holder(root), hasRecord(root, to, connection), readRecord(root, from, connection).credential], [false, [from], false, credential]);
});

for (const [status, code] of [[429, 'rate_limited'], [500, 'internal_error']]) for (const [when, first] of [['before', 1], ['after', 2]]) test(`${status} ${code} ${when} a lost answer is asked again with the same body`, async t => {
  const { root, room, connection, move } = await connected(t), handle = room.handle.bind(room), bodies = [];
  room.handle = request => { if (request.url.endsWith('/seat/move')) bodies.push(request.body); return handle(request); };
  let asked = 0;
  room.onMove = carryOut => {
    if (++asked === first) return answers(status, code);
    const answer = carryOut();
    if (first === 2 && asked === 1) throw new Error('the line broke');
    return answer;
  };
  assert.equal((await move()).stdout, moved);
  assert.deepEqual([room.moves.length, holder(root), room.accepts(readRecord(root, to, connection).credential)], [1, [to], true]);
  assert.deepEqual([bodies.length >= 3, new Set(bodies).size], [true, 1]);
});

for (const [what, refusal] of [['the room was closed', [409, 'invalid_state']], ['the seat was removed', [404, 'not_found']]]) test(`after a lost answer the seat belongs to the new agent, also if ${what} since (${refusal.join(' ')})`, async t => {
  const { root, room, connection, credential, plugin, paseo, move } = await connected(t);
  room.onMove = carryOut => { carryOut(); room.refuses = refusal; throw new Error('the line broke'); };
  assert.equal((await move()).code, 0);
  assert.deepEqual([holder(root), hasRecord(root, from, connection), room.accepts(credential), room.accepts(readRecord(root, to, connection).credential)], [[to], false, false, true]);
  await until(async () => (await runRooms(root, ['status'])).stdout.includes(refusal[1]), 'the reason in the status');
  assert.deepEqual(paseo.accepted, []);
  // Nothing goes on in the background.
  const asked = room.requests.length + room.refused, lines = plugin.lines.length;
  await delay(200);
  assert.deepEqual([room.requests.length + room.refused, plugin.lines.length], [asked, lines]);
});

test('a room that was closed before a lost request arrived leaves the seat with the old agent', async t => {
  const { root, room, connection, credential, move } = await connected(t);
  room.onMove = () => { room.refuses = [409, 'invalid_state']; throw new Error('the line broke'); };
  assert.match((await move()).stderr, /^invalid_state: .*The connection was not moved, and the old agent keeps it/);
  assert.deepEqual([holder(root), hasRecord(root, to, connection), room.accepts(credential), room.moves.length], [[from], false, true, 0]);
});

test('a room that is deleted during a move leaves nothing to move', async t => {
  const { root, room, connection, move } = await connected(t);
  // Its credentials are deleted with it, so the answer is 401 and not 404.
  room.onMove = () => { room.revoke(from); return answers(401, 'unauthenticated'); };
  assert.match((await move()).stderr, /^seat_lost: .*accepts no credential of this connection/);
  assert.deepEqual([holder(root), hasRecord(root, to, connection)], [[from], false]);
});

/** From now on something in front of the room answers 404 to a move, whatever the credential. `asks` counts it. */
function notFoundForAll(room) {
  const handle = room.handle.bind(room), wall = { up: true, asks: 0 };
  room.handle = request => {
    if (!wall.up || !request.url.endsWith('/seat/move')) return handle(request);
    wall.asks++;
    return answers(404, 'not_found');
  };
  return wall;
}

test('404 for every credential ends a move whose first request it answers', async t => {
  const { root, room, connection, credential, move } = await connected(t), wall = notFoundForAll(room);
  assert.match((await move()).stderr, /^not_found: .*The connection was not moved, and the old agent keeps it/);
  assert.deepEqual([wall.asks, holder(root), hasRecord(root, to, connection), saved(root).agents[from].connections[0].state, room.accepts(credential)], [1, [from], false, 'active', true]);
});

test('404 for every credential after a lost answer decides nothing, because the seat may have moved', async t => {
  const { root, room, connection, move } = await connected(t);
  let wall;
  room.onMove = carryOut => { carryOut(); room.onMove = again => again(); wall = notFoundForAll(room); throw new Error('the line broke'); };
  const moving = move();
  await until(() => wall?.asks >= 3, 'more attempts');
  assert.deepEqual([holder(root), hasRecord(root, to, connection)], [[from], true]);
  wall.up = false;
  assert.equal((await moving).stdout, moved);
  assert.deepEqual([holder(root), room.accepts(readRecord(root, to, connection).credential)], [[to], true]);
});

test('a seat that is lost after the room moved it is not given to anyone', async t => {
  const { root, room, connection, move } = await connected(t);
  room.onMove = carryOut => { carryOut(); room.revoke(from); throw new Error('the line broke'); };
  assert.match((await move()).stderr, /^seat_lost: .*accepts no credential of this connection/);
  assert.deepEqual([holder(root), hasRecord(root, to, connection)], [[from], false]);
});

test('a lost answer costs nothing: the new credential asks whether the seat has moved', async t => {
  const { root, room, connection, credential, move } = await connected(t);
  let asked = 0;
  room.onMove = carryOut => { const answer = carryOut(); if (++asked === 1) throw new Error('the line broke'); return answer; };
  assert.equal((await move()).stdout, moved);
  assert.deepEqual([asked, room.moves.length, room.accepts(credential), room.accepts(readRecord(root, to, connection).credential)], [2, 1, false, true]);
  assert.equal(room.refused, 0, 'the old credential is not tried again');
});

for (const [status, code] of [[401, 'unauthenticated'], [409, 'move_conflict']]) test(`a request that arrives late, while the old credential asks again and gets ${status}, does not lose the seat`, async t => {
  const { root, room, connection, credential, move } = await connected(t);
  let late = null;
  room.onMove = carryOut => {
    if (!late) { late = carryOut; throw new Error('the line broke'); }
    room.onMove = again => again();
    late();
    return { status, body: JSON.stringify({ error: { code, message: 'Refused' } }) };
  };
  assert.equal((await move()).stdout, moved);
  assert.deepEqual([holder(root), room.moves.length, room.accepts(credential), room.accepts(readRecord(root, to, connection).credential)], [[to], 1, false, true]);
});

test('a lost request is sent again with the same new credential', async t => {
  const { room, move } = await connected(t);
  let asked = 0;
  room.onMove = carryOut => { if (++asked === 1) throw new Error('the line broke'); return carryOut(); };
  assert.equal((await move()).stdout, moved);
  assert.deepEqual([asked, room.moves.length], [2, 1]);
  assert.equal(room.refused, 1, 'the new credential asked before the old one');
});

test('an answer that is not a move proves nothing', async t => {
  const { room, move } = await connected(t);
  let asked = 0;
  room.onMove = carryOut => { const answer = carryOut(); return ++asked === 1 ? { status: 200, body: JSON.stringify({ data: { move_id: 'x' } }) } : answer; };
  assert.equal((await move()).stdout, moved);
  assert.equal(asked, 2);
});

test('a seat that was lost before the move is not moved', async t => {
  const { root, room, connection, move } = await connected(t);
  room.revoke(from);
  assert.match((await move()).stderr, /seat_lost: .*accepts no credential of this connection/);
  assert.deepEqual([holder(root), hasRecord(root, to, connection)], [[from], false]);
});

test('an agent that left the room has nothing to move', async t => {
  const { root, paseo, move } = await connected(t);
  assert.equal((await (await openShimOf(t, paseo)).call('disconnect_from_room')).isError, undefined);
  assert.match((await move()).stderr, /left_by_agent: .*The old agent has left the room\. Nothing was moved\./);
  assert.deepEqual(holder(root), [from]);
});

test('a connection that replaced the old one while the new agent was looked up is not moved', async t => {
  const { root, room, connection, paseo, move } = await connected(t);
  const asked = Promise.withResolvers(), answer = Promise.withResolvers(), { ref } = paseo.api.agents;
  paseo.api.agents.ref = name => (name !== to ? ref(name) : { ...ref(name), refresh: async () => { asked.resolve(); await answer.promise; return ref(name).refresh(); } });
  const moving = move();
  await asked.promise;
  assert.equal((await runRooms(root, ['disconnect', from])).code, 0);
  assert.equal((await runRooms(root, ['connect', from], room.invite())).code, 0);
  const [{ connection_id: replacement }] = saved(root).agents[from].connections;
  assert.notEqual(replacement, connection);
  answer.resolve();
  const { code, stderr } = await moving;
  assert.deepEqual([code, holder(root), room.requests.some(item => item.route === '/seat/move')], [1, [from], false]);
  assert.match(stderr, /^connection_replaced: .*Nothing was moved\. .*"rooms status"/);
  const [left] = saved(root).agents[from].connections;
  assert.deepEqual([left.connection_id, left.state, left.move, hasRecord(root, to, replacement)], [replacement, 'active', undefined, false]);
  await allPoll(room, [`Paseo agent ${from.slice(0, 8)}`]);
});

test('what cannot take the seat is refused before anything changes', async t => {
  const { root, room, move } = await connected(t, { agents: people({ [to]: { archivedAt: '2026-01-01' }, '44444444-2222-4333-8444-555555555555': { capabilities: { supportsMcpServers: false } } }) });
  const before = readFileSync(path.join(root, 'bindings.json'), 'utf8');
  for (const [args, code] of [[[from, to], 'agent_archived'], [[from, '44444444'], 'tools_not_supported'], [[from, '5555'], 'agent_not_found'], [[from, from], 'same_agent'], [[other, to], 'not_connected']]) {
    const { stderr } = await move(args);
    assert.match(stderr, new RegExp(`^${code}: `));
    assert.ok(!stderr.includes('link'));
  }
  assert.match((await runRooms(root, ['connect', other], room.invite())).stdout, /is connected/);
  assert.match((await move([from, other])).stderr, /^connection_limit_reached: .*already connected to the room "Fake room"\. Nothing was moved\./);
  assert.equal(JSON.stringify(saved(root).agents[from]), JSON.stringify(JSON.parse(before).agents[from]));
  for (const args of [['move'], ['move', from], ['move', from, to, other], ['move', from, to, '--name', 'x']]) assert.match((await runRooms(root, args)).stderr, /^Usage:/);
});

test('a move to a closed agent says that it only has to be opened, and works after that', async t => {
  const noTools = { capabilities: { supportsMcpServers: false } }, noProvider = '44444444-2222-4333-8444-555555555555', archived = '66666666-2222-4333-8444-555555555555';
  const { root, paseo, move } = await connected(t, { agents: people({ [to]: { status: 'closed', ...noTools }, [noProvider]: noTools, [archived]: { status: 'closed', archivedAt: '2026-01-01', ...noTools } }) });
  const before = readFileSync(path.join(root, 'bindings.json'), 'utf8');
  const closed = await move();
  assert.equal(closed.code, 1);
  assert.match(closed.stderr, /^tools_not_supported: .*only has to be opened first: send it any message, wait until it is idle, and run the command again\. Nothing was moved\.\n$/);
  assert.doesNotMatch(closed.stderr, /provider/);
  assert.match((await move([from, noProvider])).stderr, /^tools_not_supported: .*If it is closed, .*If it is open, its provider does not accept tools from a plugin\. Nothing was moved\.\n$/);
  assert.equal((await move([from, archived])).stderr, 'agent_archived: This agent is archived. Unarchive it first. Nothing was moved.\n');
  assert.equal(readFileSync(path.join(root, 'bindings.json'), 'utf8'), before);
  Object.assign(paseo.agent(to), { status: 'idle', capabilities: { supportsMcpServers: true } });
  assert.equal((await move()).code, 0);
  assert.deepEqual(holder(root), [to]);
});

test('a move that takes long goes on in the background, and status tells about it', async t => {
  const { root, room, connection, paseo, move } = await connected(t, { patienceMs: 100 });
  room.post();
  await until(() => paseo.accepted.length === 1, 'the wake of the old agent');
  room.onMove = () => ({ status: 503, body: '{}' });
  const { code, stderr } = await move();
  assert.equal(code, 1);
  assert.match(stderr, /has not ended yet( \(central_unavailable\))?\. The plugin goes on with it by itself.*neither agent receives messages from the room "Fake room"; none is lost/);
  await until(async () => (await runRooms(root, ['status'])).stdout.startsWith(`${from}  "Fake room"  paused, because it is being moved to agent ${to} (last attempt: central_unavailable); neither agent`), 'the status');
  // Nobody takes part twice, and a link for the new agent is not burned.
  assert.match((await move([from, other])).stderr, /^move_in_progress: /);
  const link = room.invite();
  assert.match((await runRooms(root, ['connect', to], link)).stderr, /^move_in_progress: .*Your invitation link was not used\./);
  assert.ok(room.unused(link));
  room.onMove = carryOut => carryOut();
  await until(() => holder(root)[0] === to, 'the move');
  await until(() => paseo.reloaded.includes(to) && paseo.accepted.some(item => item.agent === to), 'tools and wake');
  assert.ok(room.accepts(readRecord(root, to, connection).credential));
});

test('an unfinished move is a seat that does not receive, for whoever watches the plugin', async t => {
  const { root, room, move } = await connected(t, { patienceMs: 50, env: { PASEO_ROOMS_HEALTH_TICK_MS: '20' } });
  room.onMove = () => ({ status: 503, body: '{}' });
  await move();
  const copy = killedCopy(t, root);
  await next(t, copy, room, { hook: false });
  const { seats } = await until(() => { try { return readHealth(copy); } catch { return null; } }, 'the health file');
  assert.deepEqual(seats.map(({ seat, expected, reason }) => ({ seat, expected, reason })), [{ seat: from, expected: true, reason: 'watched' }]);
});

test('disconnect ends an unfinished move and deletes both credentials', async t => {
  const { root, room, connection, move } = await connected(t, { patienceMs: 50 });
  room.onMove = () => ({ status: 503, body: '{}' });
  await move();
  await until(() => hasRecord(root, to, connection), 'the prepared record');
  assert.equal((await runRooms(root, ['disconnect', from])).code, 0);
  assert.deepEqual([holder(root), hasRecord(root, from, connection), hasRecord(root, to, connection)], [[], false, false]);
  room.onMove = carryOut => carryOut();
  await delay(100);
  assert.equal(room.moves.length, 0);
  assert.match((await runRooms(root, ['connect', to], room.invite())).stdout, /is connected/);
});

test('an archived agent that is opened during a move given up later gets its seat back', async t => {
  const { root, room, paseo, move } = await connected(t, { patienceMs: 50 });
  await paseo.archive(from);
  await until(() => saved(root).agents[from].connections[0].state === 'paused', 'the pause');
  room.onMove = () => ({ status: 503, body: '{}' });
  await move();
  assert.equal(saved(root).agents[from].connections[0].move.was, 'agent_archived');
  await paseo.open(from);
  room.canMove = false;
  await until(() => saved(root).agents[from].connections[0].state === 'active', 'the seat of the old agent');
  await allPoll(room, [from]);
});

test('storage that cannot be written moves nothing', { skip: process.getuid?.() === 0 }, async t => {
  const { root, room, move } = await connected(t);
  chmodSync(root, 0o500);
  const { stderr } = await move().finally(() => chmodSync(root, 0o700));
  assert.match(stderr, /The plugin cannot write to its storage folder\. Nothing was moved\./);
  assert.equal(room.moves.length, 0);
  await allPoll(room, [from]);
});

test('a seat moves back and forth', async t => {
  const { root, room, connection, move } = await connected(t);
  for (const args of [[from, to], [to, from], [from, to]]) assert.equal((await move(args)).code, 0);
  assert.deepEqual([holder(root), room.moves.length, hasRecord(root, from, connection), hasRecord(root, to, connection)], [[to], 3, false, true]);
});

test('bindings refuse a move that is not valid', async t => {
  const { root, plugin } = await connected(t);
  await plugin.cleanup();
  const value = saved(root), [seat] = value.agents[from].connections, id = '99999999-2222-4333-8444-555555555555', file = path.join(root, 'bindings.json');
  for (const change of [{ move: {} }, { move: { id, to, from } }, { move: { id: 'x', to } }, { move: { id, to: 5 } }, { move: { id, to } }, { state: 'paused', move: { id, to, was: 1 } }]) {
    writeFileSync(file, JSON.stringify({ ...value, agents: { [from]: { connections: [{ ...seat, ...change }] } } }));
    assert.throws(() => new Bindings(root), { code: 'invalid_bindings' });
  }
  writeFileSync(file, JSON.stringify({ ...value, agents: { [from]: { connections: [{ ...seat, state: 'paused', reason: 'moving', move: { id, to } }] } } }));
  assert.throws(() => new Bindings(root).assertCanConnect(to), { code: 'move_in_progress' });
});
