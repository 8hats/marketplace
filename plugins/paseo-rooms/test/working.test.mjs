import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { importConnector, installConnector } from '../server/connector.mjs';
import { prepareStorage, seatDirectory } from '../server/storage.mjs';
import { Working } from '../server/working.mjs';
import { FakeRoom } from '../test-support/fake-room.mjs';
import { connectorSource, readRecord, saveSeat, scratch } from '../test-support/storage.mjs';

const agent = 'agent-a', repeat = 30000;

/** Lets everything that can happen without the clock happen. */
const settled = async () => { for (let round = 0; round < 50; round++) await new Promise(resolve => setImmediate(resolve)); };

/** An agent with a seat, the connector's own client and a clock that only the test moves. */
async function setup(t, { answerMs, seats = [agent] } = {}) {
  const root = scratch(t), room = new FakeRoom(), lines = [], asked = [], state = { doing: 'busy' };
  prepareStorage(root);
  const { CentralClient, ConnectionStore } = await importConnector(installConnector(root, connectorSource));
  const open = async agentId => {
    const connectionId = await saveSeat({ root, room, agentId });
    // As the plugin opens it: without its record the client knows no server.
    const client = new CentralClient({ store: new ConnectionStore(seatDirectory(root, agentId)), origin: null, fetchFn: room.fetchFn }), closing = new AbortController();
    client.row = readRecord(root, agentId, connectionId);
    return { agentId, connectionId, client, closing, signal: closing.signal };
  };
  const opened = [];
  for (const agentId of seats) opened.push(await open(agentId));
  // What connecting has asked does not count.
  room.requests.length = 0;
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.parse('2026-01-01T00:00:00Z') });
  const working = new Working({ activity: async agentId => { asked.push(agentId); return typeof state.doing === 'function' ? state.doing(agentId) : state.doing; }, log: line => lines.push(line), ...(answerMs && { answerMs }) });
  /** Posts messages, from a person unless `author` is given, and confirms them, as when a tool has given them to the agent. */
  const receive = async (count = 1, seat = opened[0], author) => {
    const ids = Array.from({ length: count }, () => room.post('postMessage', 'Hello', author && { author }));
    await seat.client.request('/ack', { method: 'POST', body: { event_ids: room.events.filter(event => ids.includes(event.resource.id)).map(event => event.event_id) } });
    return ids;
  };
  const calls = route => room.requests.filter(request => request.route === route).length;
  /** Moves the clock and lets everything due happen. */
  const pass = async ms => { t.mock.timers.tick(ms); await settled(); };
  const lists = () => room.marked.map(({ ids }) => ids);
  return { room, working, state, lines, asked, seat: opened[0], seats: opened, receive, calls, pass, lists };
}

test('the test room keeps one list for each seat and refuses what the room service refuses', async t => {
  const { room, seat, seats: [, other], receive, pass } = await setup(t, { seats: [agent, 'agent-b'] });
  const mark = (message_ids, { client } = seat, more = {}) => client.request('/working', { method: 'POST', body: { message_ids, ...more } });
  const [first, next] = await receive(2), [theirs] = await receive(1, other);
  assert.deepEqual(await mark([first]), { working_ms_left: 90000 });
  assert.deepEqual(await mark([theirs], other), { working_ms_left: 90000 });
  await mark([next]);
  assert.deepEqual([first, next, theirs].map(id => room.working(id)), [[], [agent], ['agent-b']], 'a call replaces the list of its own seat only');

  const unconfirmed = room.post(), notice = room.post('roomStatusNotice', 'The room is paused.');
  await seat.client.request('/ack', { method: 'POST', body: { event_ids: room.events.filter(event => event.resource.id === notice).map(event => event.event_id) } });
  await seat.client.request('/messages', { method: 'POST', body: { text: 'Mine', idempotency_key: 'key-1' } });
  const own = room.posted.at(-1).id, [gone] = await receive();
  room.gone.add(gone);
  const [ownConfirmed] = await receive(1, seat, { id: seat.client.row.agent_id, name: agent });
  const many = await receive(51);
  for (const [ids, code, more] of [
    [[unconfirmed], 'forbidden'], [[notice], 'forbidden'], [[own], 'forbidden'], [[ownConfirmed], 'forbidden'], [[next, unconfirmed], 'forbidden'], [['unknown'], 'not_found'], [[gone], 'not_found'], [[own, 'unknown'], 'not_found'],
    [[next, next], 'invalid_request'], [[''], 'invalid_request'], [[1], 'invalid_request'], ['text', 'invalid_request'], [many, 'invalid_request'], [[next], 'invalid_request', { more: 1 }],
  ]) await assert.rejects(mark(ids, seat, more), { code }, `${code} for ${ids}`);
  assert.deepEqual(room.working(next), [agent], 'a refused call changes nothing');
  assert.deepEqual(await mark(many.slice(1)), { working_ms_left: 90000 });
  assert.deepEqual(await mark([]), { working_ms_left: 0 });
  assert.deepEqual(room.working(many[1]), []);

  await mark([next]);
  await pass(89999);
  assert.deepEqual(room.working(next), [agent]);
  await pass(1);
  assert.deepEqual(room.working(next), [], 'the room ends it by itself');
  await assert.rejects(seat.client.request('/working', { method: 'POST', body: null }), { code: 'invalid_request' });
  // A new credential, a move and a removed seat end the list at once.
  await mark([next]);
  const { credential } = await seat.client.request('/credentials/rotate', { method: 'POST', body: {} });
  assert.deepEqual(room.working(next), []);
  seat.client.row = { ...seat.client.row, credential };
  await mark([next]);
  const secret = 'the credential of the new agent';
  await seat.client.request('/seat/move', { method: 'POST', body: { move_id: randomUUID(), successor_sha256: createHash('sha256').update(secret).digest('hex') } });
  assert.deepEqual(room.working(next), []);
  seat.client.row = { ...seat.client.row, credential: secret };
  await mark([next]);
  room.revoke(agent);
  assert.deepEqual(room.working(next), []);
});

test('the test room can answer like a service that has the call switched off, and like one that does not know it', async t => {
  const { room, seat, receive } = await setup(t), ids = await receive();
  const mark = () => seat.client.request('/working', { method: 'POST', body: { message_ids: ids } });
  assert.equal((await seat.client.request('/session')).working_marks, true);
  room.workingMarks = false;
  assert.equal((await seat.client.request('/session')).working_marks, false);
  await assert.rejects(mark(), { code: 'not_found' });
  room.workingMarks = null;
  assert.ok(!('working_marks' in await seat.client.request('/session')));
  await assert.rejects(mark(), { code: 'not_found' });
  assert.deepEqual(room.marked, []);
});

test('the room is told at once, again every 30 seconds while the agent works, and once when the turn is over', async t => {
  const { room, working, seat, receive, pass, lists, calls, lines } = await setup(t), ids = await receive();
  working.turnStarted(agent, 'turn-1');
  await settled();
  assert.equal(calls('/session') + calls('/working'), 0, 'a turn without messages tells the room nothing');
  working.arrived(seat, 'turn-1', ids);
  await settled();
  assert.deepEqual(lists(), [ids]);
  await pass(repeat - 1);
  assert.equal(lists().length, 1);
  await pass(1);
  assert.deepEqual(lists(), [ids, ids]);
  for (let round = 0; round < 6; round++) await pass(repeat);
  assert.equal(lists().length, 8);
  assert.deepEqual(room.working(ids[0]), [agent]);
  working.turnEnded(agent, 'turn-1');
  await settled();
  assert.deepEqual(lists().slice(8), [[]]);
  for (let round = 0; round < 4; round++) await pass(repeat);
  assert.equal(calls('/working'), 9, 'nothing after the end');
  assert.equal(calls('/session'), 1, 'the room is asked once whether it knows the call');
  assert.deepEqual(lines, []);
});

test('nothing is repeated while a permission is open or while Paseo does not answer, and it goes on afterwards', async t => {
  const { room, working, state, seat, receive, pass, lists } = await setup(t), ids = await receive();
  working.turnStarted(agent, 'turn-1');
  working.arrived(seat, 'turn-1', ids);
  await settled();
  for (const doing of ['awaiting_permission', null, () => { throw new Error('no answer'); }]) {
    state.doing = doing;
    for (let round = 0; round < 3; round++) await pass(repeat);
    assert.equal(lists().length, 1);
  }
  assert.deepEqual(room.working(ids[0]), [], 'the room has ended it by itself');
  state.doing = 'busy';
  await pass(repeat);
  assert.deepEqual(lists(), [ids, ids]);
  assert.deepEqual(room.working(ids[0]), [agent]);
});

test('an answer of Paseo that comes after the end of the turn repeats nothing, and the end does not wait for it', async t => {
  const { working, state, seat, receive, pass, lists } = await setup(t), ids = await receive(), answer = Promise.withResolvers();
  working.turnStarted(agent, 'turn-1');
  working.arrived(seat, 'turn-1', ids);
  await settled();
  state.doing = () => answer.promise;
  await pass(repeat);
  await working.ended(agent);
  assert.deepEqual(lists(), [ids, []]);
  answer.resolve('busy');
  await settled();
  assert.deepEqual(lists(), [ids, []]);
});

test('a late answer of Paseo does not count when a newer question was asked', async t => {
  const { working, state, seat, receive, pass, lists } = await setup(t), ids = await receive(), answer = Promise.withResolvers();
  working.turnStarted(agent, 'turn-1');
  working.arrived(seat, 'turn-1', ids);
  await settled();
  state.doing = () => answer.promise;
  await pass(repeat);
  state.doing = 'awaiting_permission';
  await pass(repeat);
  answer.resolve('busy');
  await settled();
  assert.deepEqual(lists(), [ids], 'a permission is open');
});

test('the end is sent after a repeat that is still under way', async t => {
  const { room, working, seat, receive, pass, lists, calls } = await setup(t), ids = await receive(), held = Promise.withResolvers();
  working.turnStarted(agent, 'turn-1');
  working.arrived(seat, 'turn-1', ids);
  await settled();
  room.onWorking = async mark => { await held.promise; return mark(); };
  await pass(repeat);
  let ended = false;
  const end = working.ended(agent).then(() => { ended = true; });
  await settled();
  assert.equal(calls('/working'), 2, 'the end waits');
  assert.equal(ended, false);
  held.resolve();
  await end;
  assert.deepEqual(lists(), [ids, ids, []]);
  assert.deepEqual(room.working(ids[0]), []);
});

test('a call that never gets an answer is given up, and the end is still sent', async t => {
  const { room, working, seat, receive, lists } = await setup(t, { answerMs: 300 }), ids = await receive();
  let first = true;
  // The room carries it out, but the answer is lost.
  room.onWorking = mark => { if (!first) return mark(); first = false; mark(); return new Promise(() => {}); };
  working.turnStarted(agent, 'turn-1');
  working.arrived(seat, 'turn-1', ids);
  await settled();
  assert.deepEqual(room.working(ids[0]), [agent]);
  // The time limit of a call alone does not keep this process running.
  const running = setInterval(() => {}, 1000);
  t.after(() => clearInterval(running));
  const from = performance.now();
  await working.ended(agent);
  // The connector's own limit is 30 seconds.
  assert.ok(performance.now() - from < 15000, 'the end came late');
  assert.deepEqual(lists(), [ids, []]);
  assert.deepEqual(room.working(ids[0]), []);
});

test('an older service gets no call, and is asked again in the next turn that receives messages', async t => {
  const { room, working, seat, receive, pass, lists, calls, lines } = await setup(t), ids = await receive();
  for (const [turn, answer] of [['turn-1', null], ['turn-2', false]]) {
    room.workingMarks = answer;
    working.turnStarted(agent, turn);
    working.arrived(seat, turn, ids);
    await settled();
    working.arrived(seat, turn, await receive());
    await pass(repeat);
    await pass(repeat);
    working.turnEnded(agent, turn);
    await settled();
  }
  assert.equal(calls('/working'), 0);
  assert.equal(calls('/session'), 2, 'once in each turn');
  assert.deepEqual(lines, [], 'this is no fault');
  room.workingMarks = true;
  working.turnStarted(agent, 'turn-3');
  working.arrived(seat, 'turn-3', ids);
  await settled();
  assert.deepEqual(lists(), [ids]);
});

test('after a refusal this turn sends nothing more, and the next one asks the room again', async t => {
  const { room, working, seat, receive, pass, lists, calls, lines } = await setup(t), [read] = await receive(), unconfirmed = room.post();
  working.turnStarted(agent, 'turn-1');
  working.arrived(seat, 'turn-1', [read]);
  await settled();
  working.arrived(seat, 'turn-1', [unconfirmed]);
  await settled();
  assert.equal(calls('/working'), 2);
  await pass(repeat);
  await pass(repeat);
  assert.equal(calls('/working'), 2);
  working.turnEnded(agent, 'turn-1');
  await settled();
  assert.deepEqual(lists(), [[read], []], 'the earlier list still counted, so it is ended');
  assert.equal(lines.length, 1);
  assert.match(lines[0], /code=forbidden$/);
  assert.ok(!lines[0].includes(read) && !lines[0].includes(unconfirmed));
  working.turnStarted(agent, 'turn-2');
  working.arrived(seat, 'turn-2', [read]);
  await settled();
  assert.equal(calls('/session'), 2);
  assert.deepEqual(lists().at(-1), [read]);
});

test('when one message can no longer be read, the mark stops for this turn and the next turn starts without it', async t => {
  const { room, working, seat, receive, pass, lists, calls, lines } = await setup(t), [kept, deleted] = await receive(2), [next] = await receive();
  working.turnStarted(agent, 'turn-1');
  working.arrived(seat, 'turn-1', [kept, deleted]);
  await settled();
  room.gone.add(deleted);
  // The room refuses the whole call, also for the message that can still be read.
  for (let round = 0; round < 3; round++) await pass(repeat);
  assert.equal(calls('/working'), 2, 'one refused repeat, then none');
  assert.deepEqual(room.working(kept), [], 'the room has ended it by itself');
  assert.match(lines.join(), /code=not_found$/);
  working.turnEnded(agent, 'turn-1');
  working.turnStarted(agent, 'turn-2');
  working.arrived(seat, 'turn-2', [next]);
  await settled();
  assert.deepEqual(lists().at(-1), [next]);
  assert.deepEqual(room.working(next), [agent]);
});

test('a first call that is refused leaves nothing to end', async t => {
  const { room, working, seat, calls } = await setup(t);
  working.turnStarted(agent, 'turn-1');
  working.arrived(seat, 'turn-1', [room.post()]);
  await settled();
  await working.ended(agent);
  assert.equal(calls('/working'), 1);
});

test('without the network the next repeat tries again', async t => {
  const { room, working, seat, receive, pass, lists, lines } = await setup(t), ids = await receive();
  room.offline = true;
  working.turnStarted(agent, 'turn-1');
  working.arrived(seat, 'turn-1', ids);
  await settled();
  await pass(repeat - 1);
  assert.deepEqual(lists(), []);
  room.offline = false;
  await pass(1);
  assert.deepEqual(lists(), [ids]);
  room.offline = true;
  await pass(repeat);
  room.offline = false;
  await pass(repeat);
  assert.deepEqual(lists(), [ids, ids], 'a success has ended the longer pauses');
  assert.deepEqual(lines, []);
});

test('messages that come later in the turn are added at once, and only the newest 50 are named', async t => {
  const { working, seat, receive, pass, lists } = await setup(t), first = await receive(2), later = await receive(49);
  working.turnStarted(agent, 'turn-1');
  working.arrived(seat, 'turn-1', first);
  await settled();
  await pass(10000);
  working.arrived(seat, 'turn-1', later);
  await settled();
  const all = [...first, ...later];
  assert.deepEqual(lists(), [first, all.slice(1)]);
  working.arrived(seat, 'turn-1', all);
  await settled();
  assert.equal(lists().length, 2, 'nothing new');
  await pass(repeat - 1);
  assert.equal(lists().length, 2, 'the time counts from the last call');
  await pass(1);
  assert.deepEqual(lists()[2], all.slice(1));
});

test('only the running turn counts', async t => {
  const { working, seat, receive, calls, lists } = await setup(t), ids = await receive(), [next] = await receive();
  // After a restart of the plugin the running turn is not known.
  working.arrived(seat, 'turn-0', ids);
  working.arrived(seat, null, ids);
  working.turnStarted(agent, 'turn-1');
  working.arrived(seat, 'turn-0', ids);
  await settled();
  assert.equal(calls('/session') + calls('/working'), 0);
  working.arrived(seat, 'turn-1', ids);
  await settled();
  // The next turn starts before the end of this one is reported.
  working.turnStarted(agent, 'turn-2');
  await settled();
  assert.deepEqual(lists(), [ids, []]);
  working.arrived(seat, 'turn-2', [next]);
  working.turnEnded(agent, 'turn-1');
  await settled();
  assert.deepEqual(lists(), [ids, [], [next]], 'the late report ends nothing, and the old messages are not named again');
});

test('each connection has its own list, and one can end alone', async t => {
  const { room, working, seats: [one, two], receive, pass } = await setup(t, { seats: [agent, 'agent-b'] });
  // Two seats of one agent. The room knows them under two names.
  const other = { ...two, agentId: agent }, [first] = await receive(1, one), [next] = await receive(1, other);
  working.turnStarted(agent, 'turn-1');
  working.arrived(one, 'turn-1', [first]);
  working.arrived(other, 'turn-1', [next]);
  await settled();
  await working.ended(agent, other.connectionId);
  await pass(repeat);
  assert.deepEqual([room.working(first), room.working(next)], [[agent], []]);
  assert.equal(room.marked.filter(item => item.agent === 'agent-b').length, 2);
  await working.ended(agent);
  assert.deepEqual(room.working(first), []);
});

test('nothing is sent for a seat that was moved away, or after the plugin has stopped, also not after a call under way', async t => {
  for (const leave of [(working, seat) => working.forget(agent, seat.connectionId), working => working.stop()]) await t.test(async t => {
    const { room, working, seat, receive, pass, calls, lines } = await setup(t), ids = await receive(), held = Promise.withResolvers();
    working.turnStarted(agent, 'turn-1');
    working.arrived(seat, 'turn-1', ids);
    await settled();
    room.onWorking = async () => { await held.promise; return { status: 403, body: JSON.stringify({ error: { code: 'forbidden' } }) }; };
    await pass(repeat);
    assert.equal(calls('/working'), 2);
    leave(working, seat);
    held.resolve();
    await working.ended(agent);
    await pass(repeat);
    await pass(repeat);
    assert.equal(calls('/working'), 2);
    assert.deepEqual(lines, []);
  });
});

test('a repeat for a seat that was closed sends nothing and is no fault', async t => {
  for (const [name, close, lists] of [
    ['the plugin is closing it, so the end can still be sent', seat => seat.closing.abort(), ids => [ids, []]],
    ['it is closed', seat => seat.client.disconnect({ preserveWatch: true }), ids => [ids]],
    ['the connector has begun to close it', seat => { seat.client.work = new Promise(() => {}); void seat.client.disconnect({ preserveWatch: true }); }, ids => [ids, []]],
  ]) await t.test(name, async t => {
    const { working, seat, receive, pass, lists: sent, calls, lines } = await setup(t), ids = await receive();
    working.turnStarted(agent, 'turn-1');
    working.arrived(seat, 'turn-1', ids);
    await settled();
    await close(seat);
    for (let round = 0; round < 3; round++) await pass(repeat);
    assert.equal(calls('/working') + calls('/session'), 2, 'nothing after the first call');
    await working.ended(agent);
    assert.deepEqual(sent(), lists(ids));
    assert.deepEqual(lines, []);
  });
});

test('a seat that is closed while a call is under way is no fault', async t => {
  const { room, working, seat, receive, pass, lines } = await setup(t), ids = await receive(), held = Promise.withResolvers();
  working.turnStarted(agent, 'turn-1');
  working.arrived(seat, 'turn-1', ids);
  await settled();
  room.onWorking = async () => { await held.promise; return { status: 401, body: JSON.stringify({ error: { code: 'unauthenticated' } }) }; };
  await pass(repeat);
  await seat.client.disconnect({ preserveWatch: true });
  held.resolve();
  await working.ended(agent);
  assert.deepEqual(lines, []);
});

test('a seat that is opened again in the same turn goes on with the next message', async t => {
  const { room, working, seat, receive, pass, lists } = await setup(t), ids = await receive(), [next] = await receive();
  working.turnStarted(agent, 'turn-1');
  working.arrived(seat, 'turn-1', ids);
  await settled();
  const again = { ...seat, client: Object.create(seat.client, { row: { value: seat.client.row } }), signal: new AbortController().signal };
  seat.closing.abort();
  await pass(repeat);
  assert.deepEqual(lists(), [ids]);
  working.arrived(again, 'turn-1', [next]);
  await settled();
  assert.deepEqual(lists(), [ids, [...ids, next]]);
  assert.deepEqual(room.working(next), [agent]);
});

test('after a move the new agent has its own mark, and Paseo is asked about the new agent', async t => {
  const { working, seat, receive, pass, lists, calls, asked } = await setup(t), ids = await receive(), [next] = await receive();
  working.turnStarted(agent, 'turn-1');
  working.arrived(seat, 'turn-1', ids);
  await settled();
  // The connection keeps its id. The new agent may read before the plugin has forgotten the old one.
  const moved = { ...seat, agentId: 'agent-b' };
  working.turnStarted('agent-b', 'turn-2');
  working.arrived(moved, 'turn-2', [next]);
  await settled();
  assert.deepEqual(lists(), [ids, [next]], 'the messages of the old agent are not named for the new one');
  working.forget(agent, seat.connectionId);
  asked.length = 0;
  await pass(repeat);
  assert.deepEqual(asked, ['agent-b']);
  assert.deepEqual(lists(), [ids, [next], [next]]);
  working.turnEnded(agent, 'turn-1');
  await settled();
  assert.equal(lists().length, 3, 'the end of the old agent is not the end of the new one');
  await working.ended('agent-b');
  assert.deepEqual(lists().at(-1), []);
  assert.equal(calls('/session'), 2, 'each agent asks for itself');
});

test('after a disconnect the room is asked again whether it knows the call, but not after the end of a turn', async t => {
  const { room, working, seat, receive, calls } = await setup(t), ids = await receive();
  const turn = async id => { working.turnStarted(agent, id); working.arrived(seat, id, ids); await settled(); };
  await turn('turn-1');
  await turn('turn-2');
  assert.equal(calls('/session'), 1);
  await working.ended(agent, seat.connectionId);
  await turn('turn-3');
  assert.equal(calls('/session'), 2);
  // Also when nothing is shown at the time of the disconnect.
  await working.ended(agent);
  await working.ended(agent, seat.connectionId);
  // And when the room answers that question only after it.
  const { handle } = room, held = Promise.withResolvers();
  room.handle = async request => { const answer = await handle.call(room, request); if (request.url.endsWith('/session')) await held.promise; return answer; };
  await turn('turn-4');
  assert.equal(calls('/session'), 3);
  const end = working.ended(agent, seat.connectionId);
  held.resolve();
  await end;
  await turn('turn-5');
  assert.equal(calls('/session'), 4);
});

test('a disconnect ends the wait after a failed call, also after one that fails only during the disconnect', async t => {
  for (const underWay of [false, true]) await t.test(underWay ? 'during' : 'before', async t => {
    const { room, working, seat, receive, calls, lists } = await setup(t), ids = await receive(), held = Promise.withResolvers();
    room.onWorking = async () => { if (underWay) await held.promise; return { status: 503, body: JSON.stringify({ error: { code: 'central_unavailable' } }) }; };
    working.turnStarted(agent, 'turn-1');
    working.arrived(seat, 'turn-1', ids);
    await settled();
    assert.equal(calls('/working'), 1);
    const end = working.ended(agent, seat.connectionId);
    held.resolve();
    await end;
    room.onWorking = mark => mark();
    working.turnStarted(agent, 'turn-2');
    working.arrived(seat, 'turn-2', ids);
    await settled();
    assert.deepEqual(lists(), [ids]);
  });
});

test('the end of a turn is sent also when the next turn has started during a call', async t => {
  for (const [name, more, lists] of [
    ['which has received nothing', () => [], ids => [ids, ids, []]],
    ['whose own messages the room refuses', ({ room }) => [room.post()], ids => [ids, ids, []]],
    ['whose own messages the room accepts', ({ next }) => [next], (ids, next) => [ids, ids, [], [next]]],
  ]) await t.test(name, async t => {
    const context = await setup(t), { room, working, seat, receive, pass, lists: sent } = context, ids = await receive(), [next] = await receive(), held = Promise.withResolvers();
    working.turnStarted(agent, 'turn-1');
    working.arrived(seat, 'turn-1', ids);
    await settled();
    room.onWorking = async mark => { await held.promise; return mark(); };
    await pass(repeat);
    working.turnStarted(agent, 'turn-2');
    working.arrived(seat, 'turn-2', more({ ...context, next }));
    held.resolve();
    await settled();
    assert.deepEqual(room.working(ids[0]), [], 'the turn that received it is over');
    assert.deepEqual(sent(), lists(ids, next));
  });
});

test('what the room answers after a move or a stop is not remembered and not reported', async t => {
  const refuse = async () => ({ status: 403, body: JSON.stringify({ error: { code: 'forbidden' } }) });
  for (const [name, leave] of [['move', (working, seat) => working.forget(agent, seat.connectionId)], ['stop', working => working.stop()]]) await t.test(`a refusal after a ${name}`, async t => {
    const { room, working, seat, receive, pass, lines } = await setup(t), ids = await receive(), held = Promise.withResolvers();
    working.turnStarted(agent, 'turn-1');
    working.arrived(seat, 'turn-1', ids);
    await settled();
    room.onWorking = async () => { await held.promise; return refuse(); };
    await pass(repeat);
    leave(working, seat);
    held.resolve();
    await settled();
    assert.deepEqual(lines, []);
  });

  await t.test('the answer about the call after a move', async t => {
    const { room, working, seat, receive, calls } = await setup(t), ids = await receive(), { handle } = room, held = Promise.withResolvers();
    room.handle = async request => { const answer = await handle.call(room, request); if (request.url.endsWith('/session')) await held.promise; return answer; };
    working.turnStarted(agent, 'turn-1');
    working.arrived(seat, 'turn-1', ids);
    await settled();
    working.forget(agent, seat.connectionId);
    held.resolve();
    await settled();
    // The connection comes back.
    working.turnStarted(agent, 'turn-2');
    working.arrived(seat, 'turn-2', ids);
    await settled();
    assert.equal(calls('/session'), 2);
  });

  await t.test('a refusal from before the connection came back', async t => {
    const { room, working, seat, receive, pass, calls } = await setup(t), ids = await receive(), held = Promise.withResolvers();
    working.turnStarted(agent, 'turn-1');
    working.arrived(seat, 'turn-1', ids);
    await settled();
    let first = true;
    room.onWorking = async mark => { if (!first) return mark(); first = false; await held.promise; return refuse(); };
    await pass(repeat);
    working.forget(agent, seat.connectionId);
    working.arrived(seat, 'turn-1', ids);
    await settled();
    held.resolve();
    await settled();
    working.turnStarted(agent, 'turn-2');
    working.arrived(seat, 'turn-2', ids);
    await settled();
    assert.equal(calls('/session'), 2, 'the new answer still counts');
  });
});

test('when the room names a time to wait, nothing is asked before it has passed', async t => {
  const { room, working, seat, receive, pass, lists, calls, lines } = await setup(t), ids = await receive(), [later] = await receive(), [next] = await receive();
  // The connector takes at most 60 seconds from the room.
  const limited = async () => ({ status: 429, headers: { 'retry-after': '55' }, body: JSON.stringify({ error: { code: 'rate_limited' } }) });
  room.onWorking = limited;
  working.turnStarted(agent, 'turn-1');
  working.arrived(seat, 'turn-1', ids);
  await settled();
  assert.equal(calls('/working'), 1);
  room.onWorking = mark => mark();
  await pass(10000);
  working.arrived(seat, 'turn-1', [...ids, later]);
  await pass(44999);
  assert.equal(calls('/working'), 1);
  await pass(1);
  assert.deepEqual(lists(), [[...ids, later]]);

  // The next turn waits as well. The refused call changed nothing, so the end is still that of the list before it.
  room.onWorking = limited;
  await pass(repeat);
  room.onWorking = mark => mark();
  working.turnStarted(agent, 'turn-2');
  working.arrived(seat, 'turn-2', [next]);
  await settled();
  assert.deepEqual(lists(), [[...ids, later], []]);
  await pass(54999);
  assert.equal(lists().length, 2);
  await pass(1);
  assert.deepEqual(lists().at(-1), [next]);
  assert.deepEqual(lines, []);
});

test('while calls fail that may work later, the pause doubles up to five minutes, also when messages arrive', async t => {
  for (const [name, fail] of [
    ['too many calls', room => { room.onWorking = async () => ({ status: 429, body: JSON.stringify({ error: { code: 'rate_limited' } }) }); }],
    ['overloaded', room => { room.onWorking = async () => ({ status: 503, body: JSON.stringify({ error: { code: 'central_unavailable' } }) }); }],
  ]) await t.test(name, async t => {
    const { room, working, seat, receive, pass, lists, calls, lines } = await setup(t), ids = await receive(8);
    fail(room);
    working.turnStarted(agent, 'turn-1');
    working.arrived(seat, 'turn-1', ids.slice(0, 1));
    await settled();
    let count = 1;
    for (const seconds of [30, 60, 120, 240, 300, 300]) {
      working.arrived(seat, 'turn-1', ids.slice(0, count + 1));
      await pass(seconds * 1000 - 1);
      assert.equal(calls('/working'), count, `before ${seconds} seconds`);
      await pass(1);
      assert.equal(calls('/working'), ++count, `after ${seconds} seconds`);
    }
    room.onWorking = mark => mark();
    await pass(300000);
    await pass(repeat);
    assert.equal(lists().length, 2, 'then again every 30 seconds');
    assert.deepEqual(lines, []);
  });
});

test('a call that the room refuses for its number leaves nothing to end', async t => {
  const { room, working, seat, receive, calls } = await setup(t), ids = await receive();
  room.onWorking = async () => ({ status: 429, body: JSON.stringify({ error: { code: 'rate_limited' } }) });
  working.turnStarted(agent, 'turn-1');
  working.arrived(seat, 'turn-1', ids);
  await settled();
  await working.ended(agent);
  assert.equal(calls('/working'), 1);
});

test('after a stop nothing starts any more', async t => {
  const { room, working, seat, receive, pass } = await setup(t), ids = await receive();
  working.turnStarted(agent, 'turn-1');
  working.stop();
  working.arrived(seat, 'turn-1', ids);
  await pass(repeat);
  assert.equal(room.requests.filter(({ route }) => ['/session', '/working'].includes(route)).length, 0);
});

test('without messages there is nothing to tell', async t => {
  const { working, seat, calls, pass } = await setup(t);
  working.turnStarted(agent, 'turn-1');
  working.arrived(seat, 'turn-1', []);
  await pass(repeat);
  await working.ended(agent);
  assert.equal(calls('/session') + calls('/working'), 0);
});

test('after a move or a stop nobody waits for a call that gets no answer', async t => {
  for (const [name, leave] of [['move', (working, seat) => working.forget(agent, seat.connectionId)], ['stop', working => working.stop()]]) await t.test(name, async t => {
    const { room, working, seat, receive, lines } = await setup(t), ids = await receive();
    room.onWorking = () => new Promise(() => {});
    working.turnStarted(agent, 'turn-1');
    working.arrived(seat, 'turn-1', ids);
    await settled();
    let over = false;
    void working.ended(agent).then(() => { over = true; });
    await settled();
    assert.equal(over, false);
    leave(working, seat);
    await settled();
    assert.equal(over, true);
    assert.deepEqual(lines, []);
  });
});

test('a closed room, a removed seat and a call that was switched off meanwhile each stop the mark for this turn, with one line', async t => {
  for (const [code, change] of [
    ['invalid_state', room => { room.onWorking = async () => ({ status: 409, body: JSON.stringify({ error: { code: 'invalid_state' } }) }); }],
    ['unauthenticated', room => room.revoke(agent)],
    ['not_found', room => { room.workingMarks = false; }],
  ]) await t.test(code, async t => {
    const { room, working, seat, receive, pass, lines } = await setup(t), ids = await receive(), sent = () => room.requests.length + room.refused;
    working.turnStarted(agent, 'turn-1');
    working.arrived(seat, 'turn-1', ids);
    await settled();
    change(room);
    await pass(repeat);
    const before = sent();
    await pass(repeat);
    await pass(repeat);
    assert.equal(sent(), before);
    assert.equal(lines.length, 1);
    assert.ok(lines[0].endsWith(`code=${code}`), lines[0]);
  });
});

test('an overloaded room is asked again with the next repeat', async t => {
  const { room, working, seat, receive, pass, lists, lines } = await setup(t), ids = await receive();
  room.onWorking = async () => ({ status: 503, body: JSON.stringify({ error: { code: 'central_unavailable' } }) });
  working.turnStarted(agent, 'turn-1');
  working.arrived(seat, 'turn-1', ids);
  await settled();
  room.onWorking = mark => mark();
  await pass(repeat - 1);
  assert.deepEqual(lists(), []);
  await pass(1);
  assert.deepEqual(lists(), [ids]);
  assert.deepEqual(lines, []);
});

test('two agents work at the same time, and each has its own turn', async t => {
  const { room, working, seats: [one, two], receive, pass } = await setup(t, { seats: [agent, 'agent-b'] }), [first] = await receive(1, one), [next] = await receive(1, two);
  working.turnStarted(agent, 'turn-1');
  working.turnStarted('agent-b', 'turn-2');
  working.arrived(one, 'turn-1', [first]);
  working.arrived(two, 'turn-2', [next]);
  await settled();
  assert.deepEqual([room.working(first), room.working(next)], [[agent], ['agent-b']]);
  working.turnEnded(agent, 'turn-1');
  await pass(repeat);
  assert.deepEqual([room.working(first), room.working(next)], [[], ['agent-b']]);
  assert.equal(room.marked.filter(item => item.agent === 'agent-b').length, 2);
});

test('of more than 50 messages the newest are named, also when an older one is given again later', async t => {
  const { working, seat, receive, lists } = await setup(t), [old] = await receive(), later = await receive(50);
  working.turnStarted(agent, 'turn-1');
  working.arrived(seat, 'turn-1', later.slice(0, 49));
  await settled();
  working.arrived(seat, 'turn-1', [old, ...later]);
  await settled();
  assert.deepEqual(lists().at(-1), later);
});
