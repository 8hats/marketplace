import assert from 'node:assert/strict';
import { chmodSync, existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Calls } from '../server/calls.mjs';
import { importConnector, installConnector } from '../server/connector.mjs';
import { Bindings, seatDirectory } from '../server/storage.mjs';
import { FakeRoom } from '../test-support/fake-room.mjs';
import { allPoll, FakePaseo, openRequest, runRooms, setup, start } from '../test-support/plugin.mjs';
import { ShimClient } from '../test-support/shim.mjs';
import { connectorSource, leases, recordFile, scratch, stopBeforeRemoval, until } from '../test-support/storage.mjs';

const id = '11111111-2222-4333-8444-555555555555', other = '22222222-2222-4333-8444-555555555555';
const name = 'Paseo agent 11111111';

/** A running plugin without any connection, with Paseo's API already known to it. */
async function running(t, agent = {}, options) {
  const root = scratch(t), room = new FakeRoom(), plugin = start(t, root, room, options), paseo = new FakePaseo(plugin, { [id]: agent, [other]: {} });
  await until(() => plugin.lines.some(line => line.startsWith('started')), 'the start');
  await paseo.endTurn(other);
  return { root, room, plugin, paseo, connect: (link = room.invite(), args = []) => runRooms(root, ['connect', id, ...args], `${link}\n`) };
}
const exchanges = room => room.requests.filter(request => request.route === '/exchange').length;
const credentials = (root, agentId = id) => (existsSync(seatDirectory(root, agentId)) ? readdirSync(seatDirectory(root, agentId)).filter(file => file.endsWith('.json')) : []);
const files = directory => readdirSync(directory, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile()).map(entry => path.join(entry.parentPath, entry.name));
async function openShim(t, paseo) {
  const shim = new ShimClient(paseo.agent(id).mcpServers['paseo-rooms']);
  stopBeforeRemoval(t, () => shim.close());
  await shim.open();
  return shim;
}

test('connect uses the link, polls the room and gives an idle agent its tools', async t => {
  const { root, room, plugin, paseo, connect } = await running(t);
  assert.deepEqual(paseo.agent(id).mcpServers, {});
  const link = room.invite(), answer = await connect(link);
  assert.deepEqual(answer, { code: 0, stderr: '', stdout: `Agent ${id} is connected to the room "Fake room" as "${name}".\nIt has been reopened and has its room tools.\n` });
  assert.deepEqual(paseo.reloaded, [id]);
  await allPoll(room, [name]);
  const shim = await openShim(t, paseo);
  assert.equal((await shim.call('get_room_status')).data.can_send, true);

  const token = link.split('/').at(-1);
  assert.ok(files(root).every(file => !readFileSync(file).includes(token)), 'no file holds the link');
  assert.ok(!plugin.lines.join('\n').includes(token));
  const status = await runRooms(root, ['status']);
  assert.equal(status.stdout, `${id}  "Fake room"  connected\nGuards are off for this storage. To switch them on, run "rooms protect" in a terminal.\n`);
});

test('connect accepts the start of an id and a name for the room', async t => {
  const { root, room, paseo } = await running(t);
  const { stdout } = await runRooms(root, ['connect', id.slice(0, 8), '--name', 'Helper'], room.invite());
  assert.match(stdout, new RegExp(`^Agent ${id} .* as "Helper"`));
  assert.deepEqual(paseo.reloaded, [id]);
  assert.equal(room.requests[0].agent, 'Helper');
});

test('a busy agent finishes its turn, and then gets its tools', async t => {
  const { root, room, paseo, connect } = await running(t, { status: 'running' });
  assert.match((await connect()).stdout, /is not interrupted\. It gets its room tools when the turn ends/);
  await allPoll(room, [name]);
  assert.match((await runRooms(root, ['status'])).stdout, /connected, the agent is working\n {2}It is working now/);
  // The turn of another agent, and a queued message that starts the next turn at once, change nothing.
  await paseo.endTurn(other);
  await paseo.endTurn(id, 'running');
  await delay(50);
  assert.deepEqual([paseo.reloaded, paseo.interrupted], [[], []]);
  await paseo.endTurn(id);
  await until(() => paseo.reloaded.length > 0, 'the reload');
  assert.ok(paseo.agent(id).mcpServers['paseo-rooms']);
  // Once is enough.
  await paseo.endTurn(id);
  await delay(50);
  assert.deepEqual([paseo.reloaded, paseo.interrupted], [[id], []]);
  assert.equal((await runRooms(root, ['status'])).stdout, `${id}  "Fake room"  connected\nGuards are off for this storage. To switch them on, run "rooms protect" in a terminal.\n`);
});

test('work in the background is not ended, and what belongs to Paseo does not count', async t => {
  const { paseo, connect } = await running(t, { background: [{ id: 'heartbeat:1' }, { id: 'shell-1' }] });
  assert.match((await connect()).stdout, /work running in the background/);
  assert.deepEqual(paseo.reloaded, []);
  paseo.agent(id).background.pop();
  await paseo.endTurn(id);
  await until(() => paseo.reloaded.length > 0, 'the reload');
});

test('P2-2 Path 2C: connect on an idle agent awaiting a permission does not reload until resolved', async t => {
  const { root, paseo, connect } = await running(t, { status: 'idle', pendingPermissions: [{ id: 'perm-3', tool: 'bash' }] });
  const answer = await connect();
  assert.equal(answer.code, 0, answer.stderr);
  assert.match(answer.stdout, /permission/i);
  assert.deepEqual(paseo.reloaded, []);
  assert.match((await runRooms(root, ['status', id])).stdout, /permission/i);
  paseo.agent(id).pendingPermissions = [];
  await paseo.endTurn(id);
  await until(() => paseo.reloaded.length > 0, 'the reload after permission resolves');
  assert.deepEqual(paseo.reloaded, [id]);
  assert.ok(paseo.agent(id).mcpServers['paseo-rooms']);
});

test('work that a turn left running, and a turn that starts right after it, are found before a reload', async t => {
  const { paseo, connect } = await running(t, { status: 'running' }, { settleMs: 200 });
  await connect();
  await paseo.endTurn(id);
  // Paseo learns of such work a moment after the end of the turn.
  await delay(20);
  paseo.agent(id).background = [{ id: 'shell-1' }];
  await delay(400);
  assert.deepEqual(paseo.reloaded, []);
  paseo.agent(id).background = [];
  await paseo.endTurn(id);
  await delay(20);
  paseo.agent(id).status = 'running';
  await delay(400);
  assert.deepEqual([paseo.reloaded, paseo.interrupted], [[], []]);
  await paseo.endTurn(id);
  await until(() => paseo.reloaded.length > 0, 'the reload');
});

for (const [when, fail] of [
  ['before', async () => { throw new Error('secret detail'); }],
  // Paseo asked the plugin for the tools, and then the provider did not start.
  ['after', async paseo => { await paseo.plugin.hooks['agent.open.before']({ request: openRequest(id) }, { paseo: paseo.api }); throw new Error('secret detail'); }],
]) test(`a reload that fails ${when} the tools were handed out is tried again when the next turn ends`, async t => {
  const { root, plugin, paseo, connect } = await running(t);
  const { open } = paseo;
  paseo.open = () => fail(paseo);
  assert.match((await connect()).stdout, /could not reopen it/);
  assert.match((await runRooms(root, ['status', id])).stdout, /could not reopen it/);
  assert.ok(plugin.lines.some(line => line.includes('could not be reopened')) && !plugin.lines.join().includes('secret detail'));
  paseo.open = open;
  await paseo.endTurn(id);
  await until(() => paseo.reloaded.length > 0, 'the reload');
  assert.ok(paseo.agent(id).mcpServers['paseo-rooms']);
});

test('a closed agent is not started, and gets its tools when it opens', async t => {
  const { paseo, connect } = await running(t, { status: 'closed' });
  assert.match((await connect()).stdout, /when Paseo next opens it/);
  assert.deepEqual(paseo.reloaded, []);
  await paseo.open(id);
  assert.ok(paseo.agent(id).mcpServers['paseo-rooms']);
});

test('an agent archived meanwhile is not reloaded, which would unarchive it', async t => {
  const { paseo, connect } = await running(t, { status: 'running' });
  await connect();
  paseo.agent(id).archivedAt = new Date().toISOString();
  await paseo.endTurn(id);
  await delay(50);
  assert.deepEqual(paseo.reloaded, []);
});

const nextOpen = 'It gets its room tools when Paseo next opens it, or at the latest after its next turn.';
const turnEnd = 'It is working now and is not interrupted. It gets its room tools when the turn ends.';
const starting = 'It is starting; it gets its room tools after its first turn.';
/** What the command printed about the tools, next to what really happened to the agent. */
const outcome = ({ stdout }, paseo) => ({ text: stdout.split('\n')[1], reloads: paseo.reloaded.length, tools: 'paseo-rooms' in paseo.agent(id).mcpServers });

test('R1: a turn that ends while the link is in use gets the same pause before the check', async t => {
  const { room, paseo, connect } = await running(t, { status: 'running' }, { settleMs: 500 });
  room.onExchanged = async () => {
    await paseo.endTurn(id);
    setTimeout(() => { paseo.agent(id).background = [{ id: 'shell-1' }]; }, 100);
  };
  const { text, reloads } = outcome(await connect(), paseo);
  assert.match(text, /work running in the background/);
  assert.equal(reloads, 0);
  paseo.agent(id).background = [];
  await paseo.endTurn(id);
  await until(() => paseo.reloaded.length > 0, 'the reload');
});

test('R1: so does a turn that ended just before the command, and a later turn end starts the pause again', async t => {
  const { paseo, connect } = await running(t, { status: 'running' }, { settleMs: 1000 });
  await paseo.endTurn(id);
  const ended = performance.now(), answer = connect();
  await delay(600);
  assert.deepEqual(paseo.reloaded, []);
  await paseo.endTurn(id);
  assert.deepEqual(outcome(await answer, paseo), { text: 'It has been reopened and has its room tools.', reloads: 1, tools: true });
  assert.ok(performance.now() - ended >= 1600);
});

test('R1: a turn that ends during the check itself is waited out', async t => {
  const { paseo, connect } = await running(t, {}, { settleMs: 300 }), { ref } = paseo.api.agents;
  let refreshes = 0;
  paseo.api.agents.ref = name => ({ ...ref(name), refresh: async () => {
    const found = await ref(name).refresh();
    // The first one is the check before the link is used.
    if (++refreshes === 2) { await paseo.endTurn(id); setTimeout(() => { paseo.agent(id).background = [{ id: 'shell-1' }]; }, 100); }
    return found;
  } });
  await connect();
  await delay(500);
  assert.deepEqual([refreshes, paseo.reloaded], [3, []]);
});

test('N1: connect answers while turns keep ending before the pause is over, and the agent gets its tools later', async t => {
  const settleMs = 900, { plugin, paseo, connect } = await running(t, {}, { settleMs });
  await paseo.endTurn(id);
  const turns = setInterval(() => void paseo.endTurn(id), settleMs * 2 / 3);
  t.after(() => clearInterval(turns));
  const answer = connect();
  await until(() => plugin.lines.some(line => line.endsWith(' connected')), 'the connection');
  const result = await Promise.race([answer, delay(settleMs * 2 + 500, null, { ref: false })]);
  assert.ok(result, 'connect answers within twice the pause');
  assert.deepEqual(outcome(result, paseo), { text: turnEnd, reloads: 0, tools: false });
  clearInterval(turns);
  await until(() => paseo.reloaded.length > 0, 'the reload');
  assert.ok(paseo.agent(id).mcpServers['paseo-rooms']);
});

test('R2: a closed agent that Paseo opens while the link is in use is reopened for its tools', async t => {
  const { room, paseo, connect } = await running(t, { status: 'closed' });
  room.onExchanged = () => paseo.open(id);
  assert.deepEqual(outcome(await connect(), paseo), { text: 'It has been reopened and has its room tools.', reloads: 1, tools: true });
});

test('R2: one that Paseo still calls closed while it opens gets its tools after its next turn', async t => {
  const { root, room, paseo, connect } = await running(t, { status: 'closed' });
  room.onExchanged = async () => { await paseo.open(id); paseo.agent(id).status = 'closed'; };
  assert.deepEqual(outcome(await connect(), paseo), { text: nextOpen, reloads: 0, tools: false });
  assert.equal((await runRooms(root, ['status', id])).stdout.split('\n')[1], `  ${nextOpen}`);
  await paseo.endTurn(id);
  await until(() => paseo.reloaded.length > 0, 'the reload');
  assert.ok(paseo.agent(id).mcpServers['paseo-rooms']);
});

test('R2: an agent that is just starting is not interrupted, and gets its tools after its first turn', async t => {
  const { root, room, paseo, connect } = await running(t, { status: 'closed' });
  room.onExchanged = async () => { paseo.agent(id).status = 'initializing'; };
  assert.deepEqual(outcome(await connect(), paseo), { text: starting, reloads: 0, tools: false });
  assert.equal((await runRooms(root, ['status', id])).stdout.split('\n')[1], `  ${starting}`);
  await paseo.endTurn(id);
  await until(() => paseo.reloaded.length > 0, 'the reload');
  assert.ok(paseo.agent(id).mcpServers['paseo-rooms']);
});

test('R3: connect says "reopened" only when the agent was reopened', async t => {
  const reopened = 'It has been reopened and has its room tools.';
  for (const [title, during, text, reloads, tools] of [
    ['idle', () => {}, reopened, 1, true],
    ['archived meanwhile', ({ agent }) => { agent.archivedAt = 'now'; }, nextOpen, 0, false],
    ['closed meanwhile', ({ agent }) => { agent.status = 'closed'; }, nextOpen, 0, false],
    ['deleted meanwhile', ({ paseo }) => { const { ref } = paseo.api.agents; paseo.api.agents.ref = name => ({ ...ref(name), refresh: async () => null }); },
      'Paseo no longer has this agent. To end the connection, run "rooms disconnect" for it.', 0, false],
    ['reopened without tools', ({ paseo }) => { paseo.open = async () => {}; },
      'It has been reopened, but its room tools could not be prepared. "paseo plugin logs paseo-rooms" shows why.', 1, false],
  ]) await t.test(title, async t => {
    const { room, paseo, connect } = await running(t);
    room.onExchanged = async () => during({ paseo, agent: paseo.agent(id) });
    assert.deepEqual(outcome(await connect(), paseo), { text, reloads, tools });
  });
  // These two happen after the connection was saved, during the pause after a turn.
  for (const [title, during, text, tools] of [
    ['opened by Paseo during the pause', ({ paseo }) => paseo.open(id), 'Paseo opened it meanwhile, and it has its room tools.', true],
    ['disconnected during the pause', ({ root }) => runRooms(root, ['disconnect', id]), 'It was disconnected again meanwhile.', false],
  ]) await t.test(title, async t => {
    const { root, plugin, paseo, connect } = await running(t, {}, { settleMs: 1500 });
    await paseo.endTurn(id);
    const answer = connect();
    await until(() => plugin.lines.some(line => line.endsWith(' connected')), 'the connection');
    await during({ root, paseo });
    assert.deepEqual(outcome(await answer, paseo), { text, reloads: 0, tools });
  });
});

/** Holds the next look at an agent. `asked` resolves when it started, `answer` ends it. */
function holdRefresh(paseo) {
  const { ref } = paseo.api.agents, asked = Promise.withResolvers(), held = Promise.withResolvers();
  paseo.api.agents.ref = name => ({ ...ref(name), refresh: () => { paseo.api.agents.ref = ref; asked.resolve(); return held.promise; } });
  return { asked: asked.promise, fail: () => held.reject(new Error('x')), answer: async () => held.resolve(await ref(id).refresh()) };
}

test('R4: a check that fails after disconnect does not bring the reopening back', async t => {
  const { root, paseo, connect } = await running(t, { status: 'running' });
  await connect();
  const check = holdRefresh(paseo);
  await paseo.endTurn(id);
  await check.asked;
  assert.equal((await runRooms(root, ['disconnect', id])).code, 0);
  check.fail();
  await delay(50);
  await paseo.endTurn(id);
  await delay(100);
  assert.deepEqual(paseo.reloaded, []);
});

test('R4: nor does it replace the wait of a new connection', async t => {
  const { root, room, paseo, connect } = await running(t, { status: 'running' });
  await connect();
  const check = holdRefresh(paseo);
  await paseo.endTurn(id, 'running');
  await check.asked;
  await runRooms(root, ['disconnect', id]);
  assert.equal((await runRooms(root, ['connect', id], room.invite())).code, 0);
  check.fail();
  await delay(50);
  assert.match((await runRooms(root, ['status', id])).stdout, /It is working now/);
  await paseo.endTurn(id);
  await until(() => paseo.reloaded.length > 0, 'the reload');
});

test('R4: a check that ends after the plugin stopped reloads nothing', async t => {
  const { plugin, paseo, connect } = await running(t, { status: 'running' });
  await connect();
  const check = holdRefresh(paseo);
  await paseo.endTurn(id);
  await check.asked;
  await plugin.cleanup();
  await check.answer();
  await delay(50);
  assert.deepEqual(paseo.reloaded, []);
});

test('R5: connect is refused until the plugin can ask Paseo, and the link still works after that', async t => {
  const root = scratch(t), room = new FakeRoom(), plugin = start(t, root, room), paseo = new FakePaseo(plugin, { [id]: {}, [other]: {} }), link = room.invite();
  await until(() => plugin.lines.some(line => line.startsWith('started')), 'the start');
  for (const agent of [id, id.slice(0, 8), '99999999-2222-4333-8444-555555555555']) {
    const { code, stderr } = await runRooms(root, ['connect', agent], link);
    assert.equal(code, 1);
    assert.match(stderr, /^paseo_not_ready: .*Send any agent a message or open it first, .*The link was not used\./);
  }
  assert.deepEqual([exchanges(room), room.unused(link), new Bindings(root).list()], [0, true, []]);
  await paseo.open(other);
  assert.match((await runRooms(root, ['connect', '99999999-2222-4333-8444-555555555555'], link)).stderr, /^agent_not_found/);
  assert.equal((await runRooms(root, ['connect', id], link)).code, 0);
  await allPoll(room, [name]);
});

test('what cannot work is refused before the link is used', async t => {
  const archivedAt = new Date().toISOString();
  for (const [agent, change, code] of [
    ['Room Helper', {}, 'invalid_agent_id'], ['', {}, 'invalid_agent_id'], ['99999999', {}, 'agent_not_found'],
    [id, { archivedAt }, 'agent_archived'], [id, { capabilities: { supportsMcpServers: false } }, 'tools_not_supported'],
  ]) await t.test(`${code}: "${agent}"`, async t => {
    const { root, room } = await running(t, change), link = room.invite();
    const answer = await runRooms(root, ['connect', agent], link);
    assert.equal(answer.code, 1);
    assert.match(answer.stderr, new RegExp(`^${code}: `));
    assert.deepEqual([exchanges(room), room.unused(link), credentials(root)], [0, true, []]);
  });
  await t.test('a name that does not fit', async t => {
    const { room, connect } = await running(t), link = room.invite();
    for (const bad of ['', 'x'.repeat(129), 'a\nb']) assert.match((await connect(link, ['--name', bad])).stderr, /^invalid_name/);
    assert.ok(room.unused(link));
  });
  await t.test('storage that cannot be written', async t => {
    const { root, room, connect } = await running(t), link = room.invite();
    chmodSync(root, 0o500);
    try { assert.match((await connect(link)).stderr, /cannot write to its storage folder\. The link was not used/); } finally { chmodSync(root, 0o700); }
    assert.ok(room.unused(link));
  });
  await t.test('a room service that cannot be reached', async t => {
    const { room, connect } = await running(t), link = room.invite();
    room.offline = true;
    assert.match((await connect(link)).stderr, /cannot be reached\. The link was not used/);
    room.offline = false;
    assert.equal((await connect(link)).code, 0);
  });
});

test('a closed agent is told that it only has to be opened, and the same link works after that', async t => {
  const noTools = { capabilities: { supportsMcpServers: false } }, opened = { status: 'idle', capabilities: { supportsMcpServers: true } };
  const toOpen = /only has to be opened first: send it any message, wait until it is idle, and run the command again\./;
  // Paseo says "closed", or still "idle" for an agent that was not opened again after Paseo was killed.
  for (const status of ['closed', 'idle']) await t.test(`not open, reported as ${status}`, async t => {
    const { root, room, paseo, connect } = await running(t, { status, ...noTools }), link = room.invite();
    const { code, stderr } = await connect(link);
    assert.equal(code, 1);
    assert.match(stderr, /^tools_not_supported: /);
    assert.match(stderr, toOpen);
    assert.match(stderr, /The link was not used\.\n$/);
    if (status === 'closed') assert.doesNotMatch(stderr, /provider/);
    assert.deepEqual([exchanges(room), room.unused(link), credentials(root)], [0, true, []]);
    Object.assign(paseo.agent(id), opened);
    assert.equal((await connect(link)).code, 0);
  });
  await t.test('open, and its provider takes no tools: both cases, the closed agent first', async t => {
    const { room, connect } = await running(t, noTools), link = room.invite();
    const { stderr } = await connect(link);
    assert.match(stderr, /^tools_not_supported: .*If it is closed, .*If it is open, its provider does not accept tools from a plugin\. The link was not used\.\n$/);
    assert.ok(room.unused(link));
  });
  await t.test('archived: its own answer, also when it is closed', async t => {
    const { room, connect } = await running(t, { status: 'closed', archivedAt: new Date().toISOString(), ...noTools }), link = room.invite();
    assert.equal((await connect(link)).stderr, 'agent_archived: This agent is archived. Unarchive it first. The link was not used.\n');
    assert.ok(room.unused(link));
  });
});

test('a second connect names the room and the way to switch, and keeps the link', async t => {
  const { room, connect } = await running(t), link = room.invite();
  await connect();
  assert.equal((await connect(link)).stderr, `connection_limit_reached: This agent is already connected to the room "Fake room". In this version an agent can be in one room at a time. Your invitation link was not used. To switch, run rooms disconnect ${id} and connect again.\n`);
  assert.ok(room.unused(link));
});

test('a link to another server is refused before any request, and the answer names the setting', async t => {
  const { room, connect } = await running(t, {}, { env: { AC_COWORK_URL: undefined } }), link = room.invite();
  const { code, stderr } = await connect(link);
  assert.equal(code, 1);
  assert.match(stderr, /^other_server: .*https:\/\/app\.agentscoworking\.com.*AC_COWORK_URL.*The link was not used/);
  assert.equal(room.requests.length, 0);
  assert.ok(room.unused(link));
  // The usual server is accepted without the setting. This one is a stand-in with the same name.
  const usual = await running(t, {}, { env: { AC_COWORK_URL: undefined } });
  usual.room.origin = 'https://app.agentscoworking.com';
  assert.equal((await usual.connect()).code, 0);
});

test('a saved connection to another server keeps polling without the setting', async t => {
  const { root, room } = await setup(t);
  start(t, root, room, { env: { AC_COWORK_URL: undefined } });
  await allPoll(room, ['agent-a']);
});

test('a link that does not work, or whose use is unclear, is reported as such', async t => {
  const { root, room, connect } = await running(t);
  for (const link of ['https://room.invalid/', 'hello', `${room.origin}/#/agent-invite/${'x'.repeat(43)}`]) assert.match((await connect(link)).stderr, /^invalid_invitation: /);
  room.onExchanged = async () => { throw new TypeError('connection reset'); };
  assert.match((await connect()).stderr, /^link_maybe_used: .*If the room lists "Paseo agent 11111111", remove it/);
  assert.deepEqual(new Bindings(root).list(), []);
});

test('a connection that cannot be saved leaves no credential, and a new link works', async t => {
  const { root, room, plugin, connect } = await running(t);
  const add = t.mock.method(Bindings.prototype, 'add', () => { throw Object.assign(new Error('disk full'), { code: 'ENOSPC' }); });
  assert.match((await connect()).stderr, /^connection_not_saved: The link was used, .*\(ENOSPC\)\. Remove "Paseo agent 11111111" from the room "Fake room"/);
  assert.equal(exchanges(room), 1);
  assert.deepEqual(credentials(root), []);
  assert.ok(plugin.lines.some(line => line.includes('could not be saved code=ENOSPC')));
  add.mock.restore();
  assert.equal((await connect()).code, 0);
  await allPoll(room, [name]);
});

test('a plugin that stops saves the connection whose link it is using', async t => {
  const { root, room, plugin, paseo, connect } = await running(t);
  const used = Promise.withResolvers();
  room.onExchanged = async () => { used.resolve(); await delay(500); };
  const answer = connect();
  await used.promise;
  await plugin.cleanup();
  assert.match((await answer).stdout, /is connected/);
  assert.deepEqual(new Bindings(root).list().map(item => item.agentId), [id]);
  assert.deepEqual([paseo.reloaded, leases(root, [id])], [[], {}]);
  start(t, root, room);
  await allPoll(room, [name]);
});

test('disconnect stops the seat, deletes its credential and leaves the others alone', async t => {
  const { root, room, ids } = await setup(t), plugin = start(t, root, room), paseo = new FakePaseo(plugin, { 'agent-a': {}, 'agent-b': {}, 'agent-c': {} });
  await allPoll(room, ['agent-a', 'agent-b', 'agent-c']);
  await paseo.open('agent-a');
  const shim = new ShimClient(paseo.agent('agent-a').mcpServers['paseo-rooms']);
  stopBeforeRemoval(t, () => shim.close());
  await shim.open();
  // A call in progress is finished and answered first.
  const posting = Promise.withResolvers();
  room.onMessage = async post => { posting.resolve(); await delay(200); return post(); };
  const call = shim.call('ac_message', { text: 'last words' });
  await posting.promise;
  assert.match((await runRooms(root, ['disconnect', 'agent-a'])).stdout, /^Agent agent-a is disconnected from the room "Fake room"/);
  const since = Date.now();
  assert.equal((await call).sent, true);
  assert.equal((await shim.call('ac_messages')).error.code, 'not_connected');
  assert.ok(!existsSync(recordFile(root, 'agent-a', ids['agent-a'])));
  assert.deepEqual(Object.keys(leases(root, ['agent-a', 'agent-b', 'agent-c'])), ['agent-b', 'agent-c']);
  await allPoll(room, ['agent-b', 'agent-c'], since);
  assert.equal(room.polls(since)['agent-a'], undefined);
  assert.match((await runRooms(root, ['disconnect', 'agent-a'])).stderr, /^not_connected/);
  // To switch rooms, use the next link. The open shim works again at once.
  assert.equal((await runRooms(root, ['connect', 'agent-a', '--name', 'agent-a'], room.invite())).code, 0);
  assert.equal((await shim.call('get_room_status')).data.can_send, true);
});

test('disconnect works while the room cannot be reached, and cancels a waiting reload', async t => {
  const { root, room, paseo, connect } = await running(t, { status: 'running' });
  await connect();
  room.offline = true;
  assert.equal((await runRooms(root, ['disconnect', id.slice(0, 8)])).code, 0);
  await paseo.endTurn(id);
  await delay(50);
  assert.deepEqual([paseo.reloaded, credentials(root), leases(root, [id])], [[], [], {}]);
  assert.equal((await runRooms(root, ['status'])).stdout, 'No agent is connected to a room.\nGuards are off for this storage. To switch them on, run "rooms protect" in a terminal.\n');
});

test('a seat that its agent left is not tried again, and status says what to do', async t => {
  const { root, room, plugin, paseo, connect } = await running(t);
  await connect();
  await (await openShim(t, paseo)).call('disconnect_from_room');
  const left = /the agent left the room; to connect it again, run "rooms disconnect" and use a new link/;
  assert.match((await runRooms(root, ['status', id])).stdout, left);
  await plugin.cleanup();
  const next = start(t, root, room);
  await until(() => next.lines.some(line => line.includes('stays closed') && line.includes('code=connection_not_watched')), 'the report');
  const { ConnectionStore } = await importConnector(installConnector(root, connectorSource)), load = t.mock.method(ConnectionStore.prototype, 'load');
  await delay(200);
  assert.equal(load.mock.callCount(), 0);
  assert.match((await runRooms(root, ['status', id])).stdout, left);
  assert.equal((await runRooms(root, ['disconnect', id])).code, 0);
  paseo.plugin = next;
  await paseo.endTurn(other);
  assert.equal((await runRooms(root, ['connect', id], room.invite())).code, 0);
});

test('an agent cannot use a link itself, also where the limit would allow it', async () => {
  const calls = new Calls({ tools: [{ name: 'connect_to_room' }], seats: { list: () => [] }, bindings: { assertCanConnect() {}, connections: () => [] } });
  await assert.rejects(calls.run('agent-a', { id: '1', name: 'connect_to_room', arguments: { invite: 'https://room.invalid/' } }, {}), { code: 'use_rooms_connect' });
});

test('the command takes no link as an argument and never repeats one', async t => {
  const { root, room } = await running(t), link = room.invite();
  for (const args of [['connect', id, link], ['connect', link], ['connect', id, '--link', link], [link], []]) {
    const { code, stdout, stderr } = await runRooms(root, args, link);
    assert.equal(code, 1);
    assert.ok(!`${stdout}${stderr}`.includes(link), args.join(' '));
  }
  assert.match((await runRooms(root, ['connect', id])).stderr, /No invitation link was given/);
  assert.ok(room.unused(link));
});

test('only the installed command reaches the owner\'s requests, and it says when the plugin is down', async t => {
  const { root, plugin } = await running(t);
  for (const file of ['rooms.mjs', 'owner.json']) assert.equal(statSync(path.join(root, 'runtime', file)).mode & 0o077, 0);
  const answer = await new Promise(resolve => {
    const socket = net.connect(path.join(root, 'plugin.sock'), () => socket.write(`${JSON.stringify({ op: 'rooms', token: 'x'.repeat(43), command: 'status' })}\n`));
    socket.on('data', data => resolve(JSON.parse(data)));
  });
  assert.equal(answer.error.code, 'unauthorized');
  await plugin.cleanup();
  assert.match((await runRooms(root, ['status'])).stderr, /plugin is not running/);
});
