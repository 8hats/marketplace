import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Bindings, seatDirectory } from '../server/storage.mjs';
import { connected, from, people, to } from '../test-support/moves.mjs';
import { allPoll, FakePaseo, openRequest, runRooms, setup, start } from '../test-support/plugin.mjs';
import { saveSeat, until } from '../test-support/storage.mjs';

const origin = 'https://app.agentscoworking.com';
const realLstatSync = fs.lstatSync;

function hideNode(t) {
  const paths = new Set([process.execPath, '/usr/bin/node', '/usr/local/bin/node']);
  const stat = t.mock.method(fs, 'lstatSync', (file, options) => (paths.has(file) ? undefined : realLstatSync(file, options)));
  return () => stat.mock.restore();
}

/** Causes `shimSettings` to throw for `agentId` while `checkTools()` still succeeds. */
function breakShimFolder(root, agentId) {
  const target = path.join(root, 'shims', createHash('sha256').update(agentId).digest('hex'));
  fs.rmSync(target, { recursive: true, force: true });
  fs.writeFileSync(target, 'not a directory\n');
}

async function startCabinet(t, agentStates = {}, extraAgents = [], pluginOptions = {}) {
  const { root, room, ids } = await setup(t, { origin, cabinetStorage: true });
  for (const id of extraAgents) ids[id] = await saveSeat({ root, room, agentId: id });
  const connected = ['agent-a', 'agent-b', 'agent-c', ...extraAgents];
  const plugin = start(t, root, room, { cabinet: true, ...pluginOptions });
  const defaults = Object.fromEntries(connected.map(id => [id, {}]));
  const paseo = new FakePaseo(plugin, { ...defaults, other: {}, ...agentStates });
  await allPoll(room, connected);
  await paseo.endTurn('other');
  const status = async (...args) => (await runRooms(root, ['status', ...args])).stdout;
  return { root, room, ids, plugin, paseo, status };
}

test('a connected agent opened during a launcher fault gets its tools after the repair without a turn, and status tells the truth', async t => {
  const { plugin, paseo, status } = await startCabinet(t, { 'agent-a': { status: 'closed' } });
  const before = await status('agent-a');
  assert.match(before, /^agent-a {2}"Fake room" {2}connected\n/);
  assert.doesNotMatch(before, /cannot start now|unsafe_runtime/);

  const repair = hideNode(t);
  await paseo.open('agent-a');
  assert.equal(paseo.agent('agent-a').mcpServers['paseo-rooms'], undefined);
  assert.ok(plugin.lines.some(line => line.includes('agent=agent-a opens without room tools')));

  const during = await status('agent-a');
  assert.match(during, /cannot start now, so opening it again does not help/);
  assert.match(during, /unsafe_runtime/);
  assert.deepEqual(paseo.reloaded, []);

  repair();
  const afterRepair = await status('agent-a');
  assert.doesNotMatch(afterRepair, /cannot start now|unsafe_runtime/);
  await until(() => Boolean(paseo.agent('agent-a').mcpServers['paseo-rooms']), 'tools after repair without a turn');
  assert.deepEqual(paseo.reloaded, ['agent-a']);

  const settled = await status('agent-a');
  assert.match(settled, /^agent-a {2}"Fake room" {2}connected\n/);
  assert.doesNotMatch(settled, /cannot start now|unsafe_runtime|next opens it|when the turn ends/);

  // Once reopened, subsequent turns do not reload the agent again.
  await paseo.endTurn('agent-a');
  await delay(80);
  assert.deepEqual(paseo.reloaded, ['agent-a']);
});

test('an agent opened during a launcher fault that is working at the repair is not interrupted and gets tools after its turn ends', async t => {
  const { paseo, status } = await startCabinet(t, { 'agent-a': { status: 'closed' } });
  const repair = hideNode(t);
  await paseo.open('agent-a');
  await paseo.startTurn('agent-a');
  assert.match(await status('agent-a'), /cannot start now/);

  repair();
  await status('agent-a');
  await delay(100);
  assert.deepEqual([paseo.reloaded, paseo.interrupted], [[], []]);
  assert.equal(paseo.agent('agent-a').mcpServers['paseo-rooms'], undefined);

  const working = await status('agent-a');
  assert.match(working, /It is working now and is not interrupted\. It gets its room tools when the turn ends\./);
  assert.doesNotMatch(working, /cannot start now|unsafe_runtime/);

  await paseo.endTurn('agent-a');
  await until(() => Boolean(paseo.agent('agent-a').mcpServers['paseo-rooms']), 'tools after turn ends');
  assert.deepEqual([paseo.reloaded, paseo.interrupted], [['agent-a'], []]);
  const done = await status('agent-a');
  assert.doesNotMatch(done, /It is working now|cannot start now|unsafe_runtime/);
});

test('an agent waiting for a permission or with background work at the repair is not interrupted', async t => {
  const { paseo, status } = await startCabinet(t, { 'agent-a': { status: 'closed' }, 'agent-b': { status: 'closed' } });
  const repair = hideNode(t);
  await paseo.open('agent-a');
  await paseo.open('agent-b');
  paseo.agent('agent-a').pendingPermissions = [{ id: 'perm-1', tool: 'bash' }];
  paseo.agent('agent-b').background = [{ id: 'heartbeat:1' }, { id: 'shell-1' }];

  repair();
  await status();
  await delay(100);
  assert.deepEqual([paseo.reloaded, paseo.interrupted], [[], []]);
  assert.match(await status('agent-a'), /waits for a permission and is not interrupted/);
  assert.match(await status('agent-b'), /work running in the background, which is not interrupted/);

  paseo.agent('agent-a').pendingPermissions = [];
  paseo.agent('agent-b').background.pop();
  await paseo.endTurn('agent-a');
  await paseo.endTurn('agent-b');
  await until(() => ['agent-a', 'agent-b'].every(id => paseo.agent(id).mcpServers['paseo-rooms']), 'tools after permission and background work finish');
  assert.deepEqual(paseo.interrupted, []);
  assert.deepEqual([...paseo.reloaded].sort(), ['agent-a', 'agent-b']);
});

test('an agent disconnected, archived, or deleted before the repair is not opened', async t => {
  const { root, paseo, status } = await startCabinet(t, {}, ['agent-d']);
  const repair = hideNode(t);
  for (const id of ['agent-a', 'agent-b', 'agent-c', 'agent-d']) await paseo.open(id);
  assert.equal((await status()).match(/cannot start now/g)?.length, 4);

  assert.equal((await runRooms(root, ['disconnect', 'agent-a'])).code, 0);
  await paseo.archive('agent-b');
  paseo.remove('agent-c');
  paseo.refreshed.length = 0;

  repair();
  await status();
  await until(() => Boolean(paseo.agent('agent-d').mcpServers['paseo-rooms']), 'control agent gets tools');
  await until(() => paseo.refreshed.includes('agent-b') && paseo.refreshed.includes('agent-c'), 'archived and deleted agents checked');
  await delay(100);

  assert.deepEqual(paseo.reloaded, ['agent-d']);
  assert.ok(paseo.agent('agent-b').archivedAt !== null && paseo.agent('agent-b').status === 'closed');
  assert.doesNotMatch(await status('agent-c'), /cannot start now/);
});

test('only interactive MCP openings of connected agents with a safe start launcher are remembered', async t => {
  // Part 1: no-room, no-MCP, and history-only opens are not remembered, while an interactive MCP open with a room is.
  {
    const { plugin, paseo, status } = await startCabinet(t);
    const repair = hideNode(t);
    await plugin.hooks['agent.open.before']({ request: openRequest('other') }, { paseo: paseo.api });
    await plugin.hooks['agent.open.before']({ request: openRequest('agent-b', { capabilities: { mcpServers: false } }) }, { paseo: paseo.api });
    await plugin.hooks['agent.open.before']({ request: openRequest('agent-c', { purpose: 'history' }) }, { paseo: paseo.api });
    await paseo.open('agent-a');

    const during = await status();
    assert.equal(during.match(/cannot start now/g)?.length, 1, during);

    repair();
    await status();
    await until(() => Boolean(paseo.agent('agent-a').mcpServers['paseo-rooms']), 'qualifying agent gets tools');
    await delay(100);
    assert.deepEqual(paseo.reloaded, ['agent-a']);
  }

  // Part 2: a process started without a safe launcher (shim === null) never remembers agents to reopen.
  {
    const { root, room } = await setup(t, { origin, cabinetStorage: true });
    const repair = hideNode(t);
    const plugin = start(t, root, room, { cabinet: true });
    const paseo = new FakePaseo(plugin, { 'agent-a': {}, 'agent-b': {}, 'agent-c': {}, other: {} });
    await allPoll(room, ['agent-a', 'agent-b', 'agent-c']);
    await paseo.endTurn('other');

    await paseo.open('agent-a');
    assert.equal(paseo.agent('agent-a').mcpServers['paseo-rooms'], undefined);
    const during = (await runRooms(root, ['status', 'agent-a'])).stdout;
    assert.doesNotMatch(during, /cannot start now/);
    assert.match(during, /node_not_found/);

    repair();
    await runRooms(root, ['status', 'agent-a']);
    await delay(100);
    assert.deepEqual(paseo.reloaded, []);
  }
});

test('when opening fails for another reason than the launcher, messages do not get stuck and there is no endless reopening', async t => {
  // Case 1: idle agent not previously waiting hits a shimSettings failure while the launcher is healthy.
  {
    const { root, room, plugin, paseo, status } = await startCabinet(t);
    breakShimFolder(root, 'agent-a');
    await paseo.open('agent-a');
    assert.equal(paseo.agent('agent-a').mcpServers['paseo-rooms'], undefined);
    assert.ok(plugin.lines.some(line => line.includes('agent=agent-a opens without room tools')));
    assert.doesNotMatch(await status('agent-a'), /cannot start now|next opens it|when the turn ends/);

    room.post('postMessage', 'wake despite shimSettings failure');
    await until(() => paseo.accepted.some(item => item.agent === 'agent-a'), 'message not held back for idle agent');
    await paseo.endTurn('agent-a');
    await delay(80);
    await paseo.endTurn('agent-a');
    await delay(80);
    assert.deepEqual(paseo.reloaded, []);
  }

  // Case 2: agent waiting from a launcher fault hits a persistent shimSettings failure on repair (one reload, then settled).
  {
    const { root, room, paseo, status } = await startCabinet(t);
    const repair = hideNode(t);
    await paseo.open('agent-a');
    breakShimFolder(root, 'agent-a');

    repair();
    await status('agent-a');
    await until(() => paseo.reloaded.includes('agent-a'), 'single reload attempt after repair');
    assert.equal(paseo.agent('agent-a').mcpServers['paseo-rooms'], undefined);
    await until(async () => !/cannot start now|next opens it|when the turn ends/.test(await status('agent-a')), 'wait settled after failed reopen');
    await paseo.endTurn('agent-a');
    await delay(80);
    await paseo.endTurn('agent-a');
    await delay(80);
    assert.deepEqual(paseo.reloaded, ['agent-a']);

    room.post('postMessage', 'wake after failed reopen settles');
    await until(() => paseo.accepted.some(item => item.agent === 'agent-a'), 'message not stuck after failed reopen');
  }

  // Case 3: closed agent already waiting from connect hits a shimSettings failure on a direct open.
  {
    const { root, room, paseo } = await startCabinet(t, { 'agent-d': { status: 'closed' } });
    const connected = await runRooms(root, ['connect', 'agent-d', '--name', 'agent-d'], `${room.invite()}\n`);
    assert.equal(connected.code, 0, connected.stderr);
    await allPoll(room, ['agent-d']);

    breakShimFolder(root, 'agent-d');
    await paseo.open('agent-d');
    assert.equal(paseo.agent('agent-d').mcpServers['paseo-rooms'], undefined);

    room.post('postMessage', 'wake after direct open shimSettings failure');
    await until(() => paseo.accepted.some(item => item.agent === 'agent-d'), 'message not held back after direct open failure');
    await paseo.endTurn('agent-d');
    await delay(80);
    assert.deepEqual(paseo.reloaded, []);
  }
});

test('an existing waiting entry is kept when a second launcher fault hits during reopen, so the caller sees launcher_unavailable and the next repair still gives tools', async t => {
  const { root, room, paseo, status } = await startCabinet(t, { 'agent-d': {} });

  // Break the launcher inside the reload triggered by `connect`: `#connectAgent` awaits `#reopen` on its
  // existing waiting entry (initially `next_open`). If `openFailed` replaced the entry instead of keeping it,
  // `#tryReopen`'s identity check would miss and `connect` would report `next_open` instead of `launcher_unavailable`.
  let repair = null;
  const originalOpen = paseo.open.bind(paseo);
  paseo.open = async id => {
    if (id === 'agent-d' && !repair) repair = hideNode(t);
    return originalOpen(id);
  };

  const connected = await runRooms(root, ['connect', 'agent-d', '--name', 'agent-d'], `${room.invite()}\n`);
  assert.equal(connected.code, 0, connected.stderr);
  assert.match(connected.stdout, /cannot start now, so opening it again does not help/);
  assert.equal(paseo.agent('agent-d').mcpServers['paseo-rooms'], undefined);
  assert.match(await status('agent-d'), /cannot start now/);

  repair();
  await status('agent-d');
  await until(() => Boolean(paseo.agent('agent-d').mcpServers['paseo-rooms']), 'tools after repair');
  assert.deepEqual(paseo.reloaded, ['agent-d', 'agent-d']);
  assert.doesNotMatch(await status('agent-d'), /cannot start now|unsafe_runtime/);
});

test('an agent in initializing or still reported as closed at the repair gets its tools once idle, and a message waiting meanwhile arrives once', async t => {
  const { room, paseo, status } = await startCabinet(t, { 'agent-a': { status: 'closed' }, 'agent-b': { status: 'closed' } });
  const repair = hideNode(t);
  await paseo.open('agent-a');
  await paseo.open('agent-b');
  // Simulate Paseo's startup window: `agent-a` is initializing and `agent-b` is still reported as closed.
  paseo.agent('agent-a').status = 'initializing';
  paseo.agent('agent-b').status = 'closed';

  const toolsAtSend = new Map();
  paseo.onSend = async ({ agent }) => { toolsAtSend.set(agent, Boolean(paseo.agent(agent).mcpServers['paseo-rooms'])); };

  repair();
  await status();
  await delay(30);
  assert.deepEqual(paseo.reloaded, []);

  // `agent-b` finishes starting and becomes idle with no turn and no message yet.
  paseo.agent('agent-b').status = 'idle';
  await until(() => Boolean(paseo.agent('agent-b').mcpServers['paseo-rooms']), 'agent still closed at repair gets tools once idle without a turn');
  assert.deepEqual(paseo.reloaded, ['agent-b']);
  assert.deepEqual(paseo.accepted, []);

  // A message arrives while `agent-a` is still initializing: it is held back until `agent-a` gets its tools.
  room.post('postMessage', 'arrived while starting');
  await until(() => paseo.accepted.filter(item => item.agent === 'agent-b').length === 1, 'agent-b gets the message once');
  await delay(60);
  assert.equal(paseo.accepted.filter(item => item.agent === 'agent-a').length, 0);
  assert.deepEqual(paseo.reloaded, ['agent-b']);

  // `agent-a` finishes starting and becomes idle without a turn of its own.
  paseo.agent('agent-a').status = 'idle';
  await until(() => Boolean(paseo.agent('agent-a').mcpServers['paseo-rooms']), 'initializing agent gets tools once idle');
  await until(() => paseo.accepted.filter(item => item.agent === 'agent-a').length === 1, 'held message arrives once after tools');
  await delay(80);

  assert.deepEqual(paseo.reloaded, ['agent-b', 'agent-a']);
  assert.equal(paseo.accepted.filter(item => item.agent === 'agent-a').length, 1);
  assert.equal(paseo.accepted.filter(item => item.agent === 'agent-b').length, 1);
  assert.equal(toolsAtSend.get('agent-a'), true);
  assert.equal(toolsAtSend.get('agent-b'), true);
});

test('work in the background with a waiting message does not reload while it runs, then gives tools and the message once after it ends', async t => {
  const { room, paseo, status } = await startCabinet(t, { 'agent-a': { status: 'closed' } });
  const repair = hideNode(t);
  await paseo.open('agent-a');
  paseo.agent('agent-a').background = [{ id: 'shell-1' }];

  let toolsAtSend = null;
  paseo.onSend = async ({ agent }) => { if (agent === 'agent-a') toolsAtSend = Boolean(paseo.agent('agent-a').mcpServers['paseo-rooms']); };

  repair();
  await status('agent-a');
  room.post('postMessage', 'waiting behind background work');
  await delay(120);
  assert.deepEqual([paseo.reloaded, paseo.interrupted], [[], []]);
  assert.equal(paseo.accepted.filter(item => item.agent === 'agent-a').length, 0);
  assert.match(await status('agent-a'), /work running in the background/);

  // Background work ends on its own, without a turn.
  paseo.agent('agent-a').background = [];
  await until(() => Boolean(paseo.agent('agent-a').mcpServers['paseo-rooms']), 'tools after background work ends');
  await until(() => paseo.accepted.filter(item => item.agent === 'agent-a').length === 1, 'waiting message arrives once after tools');
  await delay(80);

  assert.equal(toolsAtSend, true);
  assert.deepEqual([paseo.reloaded, paseo.interrupted], [['agent-a'], []]);
  assert.equal(paseo.accepted.filter(item => item.agent === 'agent-a').length, 1);
});

test('when background work never ends, there is no reload and retry attempts stay bounded by backoff', async t => {
  const { room, paseo, status } = await startCabinet(t, { 'agent-a': { status: 'closed' } }, [], { wakeOptions: { retryMs: [40, 320] } });
  const repair = hideNode(t);
  await paseo.open('agent-a');
  paseo.agent('agent-a').background = [{ id: 'shell-1' }];

  let backgroundChecks = 0;
  const { ref } = paseo.api.agents;
  paseo.api.agents.ref = name => {
    const handle = ref(name);
    return {
      ...handle,
      backgroundWork: { list: async () => { if (name === 'agent-a') backgroundChecks++; return handle.backgroundWork.list(); } },
    };
  };

  repair();
  await status('agent-a');
  await until(() => backgroundChecks >= 1, 'initial repair check');
  backgroundChecks = 0;

  room.post('postMessage', 'background never ends');
  await delay(500);

  assert.deepEqual([paseo.reloaded, paseo.interrupted], [[], []]);
  assert.equal(paseo.accepted.filter(item => item.agent === 'agent-a').length, 0);
  assert.ok(backgroundChecks >= 2 && backgroundChecks <= 7, `expected 2..7 bounded backoff checks, got ${backgroundChecks}`);
});

test('startup retries stop for closed-for-good, truly closed, disconnected, archived, deleted, and stopped plugin', async t => {
  // Part 1: closed-for-good retries boundedly and stops; truly closed (never opened during fault) is not polled.
  {
    const { root, room, paseo, status } = await startCabinet(t, { 'agent-a': { status: 'closed' }, 'agent-d': { status: 'closed' } });
    const connected = await runRooms(root, ['connect', 'agent-d', '--name', 'agent-d'], `${room.invite()}\n`);
    assert.equal(connected.code, 0, connected.stderr);

    const repair = hideNode(t);
    await paseo.open('agent-a');
    paseo.agent('agent-a').status = 'closed';
    paseo.refreshed.length = 0;

    repair();
    // Querying `agent-b` triggers `checkTools()` -> `repaired()` for all waiting agents without calling `activity()` on `agent-a` or `agent-d`.
    await status('agent-b');
    // All 6 startup retries for agent-a (settleMs=10 -> ~310ms total) complete within 500ms and then stop.
    await delay(500);
    const closedAttempts = paseo.refreshed.filter(id => id === 'agent-a').length;
    const trulyClosedAttempts = paseo.refreshed.filter(id => id === 'agent-d').length;
    assert.ok(closedAttempts >= 2, `expected bounded startup retries for opened-then-closed agent, got ${closedAttempts}`);
    assert.equal(trulyClosedAttempts, 1, 'a truly closed agent is checked once on repair and not polled again');

    await delay(250);
    assert.equal(paseo.refreshed.filter(id => id === 'agent-a').length, closedAttempts, 'closed-for-good retries stopped');
    assert.equal(paseo.refreshed.filter(id => id === 'agent-d').length, 1);
    assert.deepEqual(paseo.reloaded, []);
  }

  // Part 2: disconnected, archived, and deleted during the retry pause stop further attempts.
  {
    // `agent-e` stays initializing on the same retry schedule so the test observes the next retry pause directly,
    // regardless of how long `disconnect` took.
    const { root, paseo, status } = await startCabinet(t, {}, ['agent-d', 'agent-e'], { settleMs: 300 });
    const repair = hideNode(t);
    for (const id of ['agent-a', 'agent-b', 'agent-c', 'agent-e']) {
      await paseo.open(id);
      paseo.agent(id).status = 'initializing';
    }
    paseo.refreshed.length = 0;

    repair();
    await status('agent-d');
    await until(() => ['agent-a', 'agent-b', 'agent-c', 'agent-e'].every(id => paseo.refreshed.includes(id)), 'initial post-repair check');

    assert.equal((await runRooms(root, ['disconnect', 'agent-a'])).code, 0);
    await paseo.archive('agent-b');
    paseo.remove('agent-c');
    paseo.refreshed.length = 0;

    // Only the deleted agent and the control agent are still waiting. Wait for the deleted agent's discovery check,
    // then wait until the still-initializing control agent has fired twice after it (covering at least one full
    // subsequent retry pause at whatever backoff step the schedule reached).
    await until(() => paseo.refreshed.includes('agent-c'), 'the check that finds the deleted agent gone');
    const afterDeleted = paseo.refreshed.indexOf('agent-c');
    await until(() => paseo.refreshed.slice(afterDeleted + 1).filter(id => id === 'agent-e').length >= 2, 'next retry pause for still-initializing control agent');
    await delay(50);

    assert.deepEqual(paseo.refreshed.filter(id => id !== 'agent-d' && id !== 'agent-e'), ['agent-c']);
    assert.deepEqual(paseo.reloaded, []);
  }

  // Part 3: plugin stopped during the retry pause cancels pending retries.
  {
    const { plugin, paseo, status } = await startCabinet(t, {}, [], { settleMs: 300 });
    const repair = hideNode(t);
    await paseo.open('agent-a');
    paseo.agent('agent-a').status = 'initializing';
    paseo.refreshed.length = 0;

    repair();
    await status('agent-b');
    await until(() => paseo.refreshed.includes('agent-a'), 'initial post-repair check');
    await plugin.cleanup();
    paseo.refreshed.length = 0;

    await delay(250);
    assert.equal(paseo.refreshed.filter(id => id === 'agent-a').length, 0);
    assert.deepEqual(paseo.reloaded, []);
  }
});

test('when the launcher breaks during reload and is repaired and noticed before reload returns, the agent is not forgotten', async t => {
  const { paseo, status } = await startCabinet(t, { 'agent-a': { status: 'closed' } });
  const repair1 = hideNode(t);
  await paseo.open('agent-a');

  let reloadStarts = 0;
  let overlapped = false;
  const originalOpen = paseo.open.bind(paseo);
  paseo.open = async id => {
    if (id === 'agent-a') {
      reloadStarts++;
      if (reloadStarts === 1) {
        // Launcher breaks before the open hook runs, then is repaired and noticed before reload returns.
        const repair2 = hideNode(t);
        await originalOpen(id);
        repair2();
        await status('agent-a');
        await delay(30);
        // The queued retry must wait on the same entry's queue, not overlap the in-flight reload.
        if (reloadStarts > 1) overlapped = true;
        return;
      }
    }
    return originalOpen(id);
  };

  repair1();
  await status('agent-a');
  await until(() => Boolean(paseo.agent('agent-a').mcpServers['paseo-rooms']), 'queued retry gives tools after first reload returns');
  assert.equal(overlapped, false, 'queued retry did not overlap the in-flight reload');
  assert.deepEqual(paseo.reloaded, ['agent-a', 'agent-a']);
  assert.doesNotMatch(await status('agent-a'), /cannot start now|unsafe_runtime|next opens it/);
});

async function startOrdinary(t, agentStates = {}) {
  const { root, room, ids } = await setup(t);
  const plugin = start(t, root, room);
  const paseo = new FakePaseo(plugin, { 'agent-a': {}, 'agent-b': {}, 'agent-c': {}, 'agent-d': {}, other: {}, ...agentStates });
  await allPoll(room, ['agent-a', 'agent-b', 'agent-c']);
  await paseo.endTurn('other');
  const status = async (...args) => (await runRooms(root, ['status', ...args])).stdout;
  return { root, room, ids, plugin, paseo, status };
}

function pauseMoveRelease(t, root, connection) {
  const fromLease = path.join(seatDirectory(root, from), `${connection}.json.lease`);
  const releasing = Promise.withResolvers(), release = Promise.withResolvers();
  let armed = false;
  const origUnlink = fsPromises.unlink;
  t.after(() => { release.resolve(); fsPromises.unlink = origUnlink; });
  fsPromises.unlink = async function unlink(target, ...rest) {
    if (armed && target === fromLease) {
      armed = false;
      releasing.resolve();
      await release.promise;
    }
    return origUnlink.call(this, target, ...rest);
  };
  return { arm: () => { armed = true; }, releasing: releasing.promise, resume: () => release.resolve() };
}

function failFirstReloadAfterOpen(t, paseo, agentId) {
  const opened = Promise.withResolvers(), fail = Promise.withResolvers();
  let armed = true;
  const origOpen = paseo.open.bind(paseo);
  t.after(() => fail.resolve());
  paseo.open = async id => {
    if (id === agentId && armed) {
      armed = false;
      await origOpen(id);
      opened.resolve();
      await fail.promise;
      throw new Error('reload failed after open');
    }
    return origOpen(id);
  };
  return { opened: opened.promise, fail: () => fail.resolve() };
}

test('disconnecting a move target before the move finishes never puts it on the waiting list or reopens it', async t => {
  // Part A: target stays disconnecting (`lease_not_released`) while `store.release` of the old seat completes.
  {
    let gate = null;
    const { root, connection, paseo, move } = await connected(t, {
      agents: people({ [to]: { status: 'running' } }),
      moveOptions: { onStep: name => { if (name === 'given') gate.arm(); } },
    });
    gate = pauseMoveRelease(t, root, connection);

    const moving = move();
    await gate.releasing;
    fs.writeFileSync(path.join(seatDirectory(root, to), `${connection}.json.lease`), JSON.stringify({ pid: process.pid, nonce: 'foreign-holder' }));
    const disc = await runRooms(root, ['disconnect', to]);
    assert.equal(disc.code, 1);
    assert.match(disc.stderr, /^lease_not_released:/);

    gate.resume();
    await moving;

    const st = (await runRooms(root, ['status', to])).stdout;
    assert.match(st, /disconnecting \(lease_not_released\)/);
    assert.doesNotMatch(st, /It is working now|next opens it|cannot start now|could not reopen/);

    await paseo.endTurn(to);
    await delay(80);
    assert.deepEqual(paseo.reloaded, []);
  }

  // Part B: target finishes disconnecting (no seat left) before `store.release` of the old seat completes.
  {
    let gate = null;
    const { root, connection, paseo, move } = await connected(t, {
      moveOptions: { onStep: name => { if (name === 'given') gate.arm(); } },
    });
    gate = pauseMoveRelease(t, root, connection);

    const moving = move();
    await gate.releasing;
    const disc = await runRooms(root, ['disconnect', to]);
    assert.equal(disc.code, 0, disc.stderr);

    gate.resume();
    await moving;

    assert.deepEqual(new Bindings(root).connections(to), []);
    await paseo.endTurn(to);
    await delay(80);
    assert.deepEqual(paseo.reloaded, []);
  }
});

test('disconnecting an agent during a reload that fails after open never puts it back on the waiting list or reopens it', async t => {
  // Part A: disconnect stays unfinished (`lease_not_released`) when `reload()` rejects after `rooms.opened`.
  {
    const { root, room, paseo, status } = await startOrdinary(t);
    const gate = failFirstReloadAfterOpen(t, paseo, 'agent-d');

    const connecting = runRooms(root, ['connect', 'agent-d', '--name', 'agent-d'], `${room.invite()}\n`);
    await gate.opened;

    const connId = new Bindings(root).connections('agent-d')[0].connection_id;
    fs.writeFileSync(path.join(seatDirectory(root, 'agent-d'), `${connId}.json.lease`), JSON.stringify({ pid: process.pid, nonce: 'foreign-holder' }));
    const disc = await runRooms(root, ['disconnect', 'agent-d']);
    assert.equal(disc.code, 1);
    assert.match(disc.stderr, /^lease_not_released:/);

    gate.fail();
    await connecting;

    const st = await status('agent-d');
    assert.match(st, /disconnecting \(lease_not_released\)/);
    assert.doesNotMatch(st, /Paseo could not reopen it|cannot start now|next opens it|It is working now/);

    paseo.reloaded.length = 0;
    await paseo.endTurn('agent-d');
    await delay(80);
    assert.deepEqual(paseo.reloaded, []);
  }

  // Part B: disconnect finishes completely (no seat left) before `reload()` rejects after `rooms.opened`.
  {
    const { root, room, paseo } = await startOrdinary(t);
    const gate = failFirstReloadAfterOpen(t, paseo, 'agent-d');

    const connecting = runRooms(root, ['connect', 'agent-d', '--name', 'agent-d'], `${room.invite()}\n`);
    await gate.opened;

    const disc = await runRooms(root, ['disconnect', 'agent-d']);
    assert.equal(disc.code, 0, disc.stderr);

    gate.fail();
    await connecting;

    assert.deepEqual(new Bindings(root).connections('agent-d'), []);
    paseo.reloaded.length = 0;
    await paseo.endTurn('agent-d');
    await delay(80);
    assert.deepEqual(paseo.reloaded, []);
  }
});

test('an agent that gets a new seat after a disconnect during a move or failed reload still gets its room tools', async t => {
  // Part A: new seat connects while busy during an earlier failed reload; new seat still gets tools when its turn ends.
  {
    const { root, room, paseo, status } = await startOrdinary(t);
    const gate = failFirstReloadAfterOpen(t, paseo, 'agent-d');

    const firstConnect = runRooms(root, ['connect', 'agent-d', '--name', 'first'], `${room.invite()}\n`);
    await gate.opened;

    assert.equal((await runRooms(root, ['disconnect', 'agent-d'])).code, 0);
    paseo.agent('agent-d').status = 'running';
    paseo.agent('agent-d').mcpServers = {};

    const secondConnect = await runRooms(root, ['connect', 'agent-d', '--name', 'second'], `${room.invite()}\n`);
    assert.equal(secondConnect.code, 0, secondConnect.stderr);
    assert.match(secondConnect.stdout, /It is working now/);

    gate.fail();
    await firstConnect;

    assert.match(await status('agent-d'), /It is working now/);
    assert.doesNotMatch(await status('agent-d'), /Paseo could not reopen it/);

    await paseo.endTurn('agent-d');
    await until(() => Boolean(paseo.agent('agent-d').mcpServers['paseo-rooms']), 'new seat gets room tools after turn ends');
    assert.deepEqual(paseo.reloaded, ['agent-d']);
    assert.doesNotMatch(await status('agent-d'), /It is working now|Paseo could not reopen it|next opens it/);
  }

  // Part B: new seat connects while idle and already receives its tools before the earlier reload fails; no stale wait or extra reload.
  {
    const { root, room, paseo, status } = await startOrdinary(t);
    const gate = failFirstReloadAfterOpen(t, paseo, 'agent-d');

    const firstConnect = runRooms(root, ['connect', 'agent-d', '--name', 'first'], `${room.invite()}\n`);
    await gate.opened;

    assert.equal((await runRooms(root, ['disconnect', 'agent-d'])).code, 0);
    paseo.agent('agent-d').mcpServers = {};

    const secondConnect = await runRooms(root, ['connect', 'agent-d', '--name', 'second'], `${room.invite()}\n`);
    assert.equal(secondConnect.code, 0, secondConnect.stderr);
    assert.match(secondConnect.stdout, /It has been reopened and has its room tools\./);
    assert.ok(paseo.agent('agent-d').mcpServers['paseo-rooms']);
    assert.deepEqual(paseo.reloaded, ['agent-d']);

    gate.fail();
    await firstConnect;

    assert.doesNotMatch(await status('agent-d'), /Paseo could not reopen it|cannot start now|next opens it/);
    await paseo.endTurn('agent-d');
    await delay(80);
    assert.deepEqual(paseo.reloaded, ['agent-d']);
  }

  // Part C: new seat connects while busy after target disconnects during a move's `store.release`; new seat gets tools after turn ends.
  {
    let gate = null;
    const { root, room, connection, paseo, move } = await connected(t, {
      moveOptions: { onStep: name => { if (name === 'given') gate.arm(); } },
    });
    gate = pauseMoveRelease(t, root, connection);

    const moving = move();
    await gate.releasing;

    assert.equal((await runRooms(root, ['disconnect', to])).code, 0);
    paseo.agent(to).status = 'running';
    paseo.agent(to).mcpServers = {};

    const secondConnect = await runRooms(root, ['connect', to, '--name', 'second'], `${room.invite()}\n`);
    assert.equal(secondConnect.code, 0, secondConnect.stderr);
    assert.match(secondConnect.stdout, /It is working now/);

    gate.resume();
    await moving;

    assert.match((await runRooms(root, ['status', to])).stdout, /It is working now/);
    await paseo.endTurn(to);
    await until(() => Boolean(paseo.agent(to).mcpServers['paseo-rooms']), 'new seat after move disconnect gets room tools');
    assert.deepEqual(paseo.reloaded, [to]);
    assert.doesNotMatch((await runRooms(root, ['status', to])).stdout, /It is working now|Paseo could not reopen it|next opens it/);
  }
});

function pauseFirstReloadAfterOpen(t, paseo, agentId) {
  const opened = Promise.withResolvers(), finish = Promise.withResolvers();
  let armed = true;
  const origOpen = paseo.open.bind(paseo);
  t.after(() => finish.resolve());
  paseo.open = async id => {
    if (id === agentId && armed) {
      armed = false;
      await origOpen(id);
      opened.resolve();
      await finish.promise;
      return;
    }
    return origOpen(id);
  };
  return { opened: opened.promise, finish: () => finish.resolve() };
}

test('the end of a move does not end the wait of a new seat of the old agent', async t => {
  let gate = null;
  const { root, room, connection, paseo, move } = await connected(t, {
    moveOptions: { onStep: name => { if (name === 'given') gate.arm(); } },
  });
  gate = pauseMoveRelease(t, root, connection);

  const moving = move();
  await gate.releasing;

  paseo.agent(from).status = 'running';
  paseo.agent(from).mcpServers = {};
  const reconnect = await runRooms(root, ['connect', from, '--name', 'new-from'], `${room.invite()}\n`);
  assert.equal(reconnect.code, 0, reconnect.stderr);
  assert.match(reconnect.stdout, /It is working now/);

  gate.resume();
  await moving;

  assert.match((await runRooms(root, ['status', from])).stdout, /It is working now/);
  await paseo.endTurn(from);
  await until(() => Boolean(paseo.agent(from).mcpServers['paseo-rooms']), 'new seat of old agent gets room tools after turn ends');
  assert.ok(paseo.reloaded.includes(from));
  assert.doesNotMatch((await runRooms(root, ['status', from])).stdout, /It is working now|Paseo could not reopen it|next opens it/);
});

test('rooms connect does not say the agent has its room tools when disconnected during a reload that succeeds', async t => {
  // Part A: disconnect completes before reload resolves.
  {
    const { root, room, paseo } = await startOrdinary(t);
    const gate = pauseFirstReloadAfterOpen(t, paseo, 'agent-d');

    const connecting = runRooms(root, ['connect', 'agent-d', '--name', 'agent-d'], `${room.invite()}\n`);
    await gate.opened;

    const disc = await runRooms(root, ['disconnect', 'agent-d']);
    assert.equal(disc.code, 0, disc.stderr);

    gate.finish();
    const answer = await connecting;
    assert.equal(answer.code, 0, answer.stderr);
    assert.doesNotMatch(answer.stdout, /has its room tools/);
    assert.match(answer.stdout, /It was disconnected again meanwhile\./);
  }

  // Part B: disconnect stays unfinished (`lease_not_released`) before reload resolves.
  {
    const { root, room, paseo, status } = await startOrdinary(t);
    const gate = pauseFirstReloadAfterOpen(t, paseo, 'agent-d');

    const connecting = runRooms(root, ['connect', 'agent-d', '--name', 'agent-d'], `${room.invite()}\n`);
    await gate.opened;

    const connId = new Bindings(root).connections('agent-d')[0].connection_id;
    fs.writeFileSync(path.join(seatDirectory(root, 'agent-d'), `${connId}.json.lease`), JSON.stringify({ pid: process.pid, nonce: 'foreign-holder' }));
    const disc = await runRooms(root, ['disconnect', 'agent-d']);
    assert.equal(disc.code, 1);
    assert.match(disc.stderr, /^lease_not_released:/);

    gate.finish();
    const answer = await connecting;
    assert.equal(answer.code, 0, answer.stderr);
    assert.doesNotMatch(answer.stdout, /has its room tools/);
    assert.match(answer.stdout, /It was disconnected again meanwhile\./);
    assert.doesNotMatch(await status('agent-d'), /Paseo could not reopen it|cannot start now|next opens it|It is working now/);
  }
});

test('rooms move does not contradict itself when the new agent was disconnected meanwhile', async t => {
  let gate = null;
  const { root, connection, move } = await connected(t, {
    moveOptions: { onStep: name => { if (name === 'given') gate.arm(); } },
  });
  gate = pauseMoveRelease(t, root, connection);

  const moving = move();
  await gate.releasing;
  const disc = await runRooms(root, ['disconnect', to]);
  assert.equal(disc.code, 0, disc.stderr);

  gate.resume();
  const moved = await moving;
  assert.equal(moved.code, 0, moved.stderr);
  assert.doesNotMatch(moved.stdout, /now has the connection/);
  assert.match(moved.stdout, /was moved to agent .*disconnected meanwhile\. Neither agent has that connection now\./);
});
