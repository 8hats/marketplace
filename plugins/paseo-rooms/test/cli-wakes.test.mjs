// Wakes before Paseo has called a hook, when the plugin has only the Paseo CLI.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Health } from '../server/health.mjs';
import { readIncidents } from '../server/incidents.mjs';
import { Wakes } from '../server/wakes.mjs';
import { PaseoCli } from '../server/paseo-cli.mjs';
import { agents, allPoll, FakePaseo, incidents, openRequest, runRooms, setup, start } from '../test-support/plugin.mjs';
import { ShimClient } from '../test-support/shim.mjs';
import { changeRecord, readRecord, scratch, stopBeforeRemoval, until } from '../test-support/storage.mjs';

Health.tickSeconds = 1;
const a = 'agent-a';
const quiet = () => delay(250);
const file = root => path.join(root, 'bindings.json');
const saved = (root, agentId = a) => JSON.parse(readFileSync(file(root), 'utf8')).agents[agentId].connections[0];
function change(root, values) {
  const all = JSON.parse(readFileSync(file(root), 'utf8'));
  Object.assign(all.agents[a].connections[0], values);
  writeFileSync(file(root), JSON.stringify(all));
}
const to = (paseo, agentId = a) => paseo.accepted.filter(item => item.agent === agentId);
const woken = (paseo, count = 1) => until(() => to(paseo).length >= count, `wake ${count}`);
const tick = paseo => paseo.endTurn('other');

/** A plugin after a restart of the daemon: every agent is closed, and Paseo has called no hook. */
async function restarted(t, agent = {}, before = () => {}, wakeOptions = {}) {
  const { root, room, ids } = await setup(t);
  // The others are archived, so that only agent-a can bring the first hook.
  const gone = { status: 'closed', archivedAt: new Date().toISOString() };
  const paseo = new FakePaseo(null, { 'agent-a': { status: 'closed', ...agent }, 'agent-b': gone, 'agent-c': gone, other: {} });
  const run = () => { const plugin = start(t, root, room, { wakeOptions: { cli: paseo.cli, ...wakeOptions } }); paseo.plugin = plugin; return plugin; };
  before(root, paseo, room);
  const plugin = run();
  if (!agent.archivedAt) await allPoll(room, agents.slice(0, 1));
  return { root, room, ids, paseo, plugin, run };
}

test('a new event wakes a closed agent through the CLI before any hook', async t => {
  const { root, room, paseo, plugin } = await restarted(t);
  room.post('postMessage', 'the secret text');
  await woken(paseo);
  await until(() => saved(root).wake?.text === null, 'the accepted wake');
  await quiet();
  assert.equal(to(paseo).length, 1);
  assert.deepEqual([to(paseo)[0].cli, paseo.sends.filter(item => item.agent === a)], [true, []], 'one message, and not through the API too');
  assert.match(to(paseo)[0].text, /^\[Paseo Rooms\] 1 new message from "Person"/);
  assert.ok(to(paseo)[0].text.includes(saved(root).wake.id));
  assert.ok(!to(paseo)[0].text.includes('the secret text'));
  assert.ok(paseo.agent(a).mcpServers['paseo-rooms']);
  assert.equal(saved(root).wakes, 1);
  assert.ok(!plugin.lines.join('\n').includes('Person'));
  // Opening the agent gave the plugin Paseo's API, which sends the next wake.
  await paseo.endTurn(a);
  room.post();
  await woken(paseo, 2);
  assert.equal(to(paseo)[1].cli, undefined);
});

test('an archived agent is not sent a wake through the CLI, and its seat stops polling', async t => {
  const { root, room, paseo } = await restarted(t, { archivedAt: new Date().toISOString() });
  room.post();
  await until(() => saved(root).state === 'paused', 'the paused seat');
  await quiet();
  assert.deepEqual([paseo.cliSends, saved(root).reason], [[], 'agent_archived']);
  assert.ok(paseo.agent(a).archivedAt);
});

test('a busy agent is left to the hook at the end of its turn', async t => {
  const { room, paseo } = await restarted(t, { status: 'running' });
  room.post();
  await quiet();
  assert.equal(to(paseo).length, 0);
  await paseo.endTurn(a);
  await woken(paseo);
  await quiet();
  assert.deepEqual([paseo.cliSends, to(paseo).length], [[], 1]);
});

test('startup checks every active seat through the CLI without any event or hook', async t => {
  const checked = [];
  const { root, paseo } = await restarted(t, {}, (_, paseo) => {
    paseo.onCli = async (name, id) => { if (name === 'refresh') checked.push(id); };
  });
  await until(() => agents.slice(1).every(id => saved(root, id).reason === 'agent_archived'), 'both archives');
  assert.deepEqual(checked.sort(), agents);
  assert.equal(saved(root).state, 'active');
  assert.deepEqual(paseo.cliSends, []);
});

for (const hook of [false, true]) {
  for (const [what, hold] of [['arrived', 'sent'], ['did not arrive', 'send']]) {
    test(`a plugin that ends while the CLI sends a wake that ${what} leaves exactly one, ${hook ? 'with' : 'without'} a hook after it`, async t => {
      const { root, room, paseo, plugin, run } = await restarted(t), asked = Promise.withResolvers();
      paseo.onCli = async (name, agent) => { if (name === hold && agent === a) { asked.resolve(); await new Promise(() => {}); } };
      room.post();
      await Promise.race([asked.promise, delay(5000).then(() => { throw new Error('No wake was sent'); })]);
      const { wake } = saved(root);
      assert.ok(wake.text.includes(wake.id), 'saved before it is sent');
      await plugin.cleanup();
      paseo.onCli = async () => {};
      // The daemon restarted too, after the turn.
      paseo.agent(a).status = 'closed';
      run();
      if (hook) await tick(paseo);
      await until(() => saved(root).wake?.text === null || saved(root).wake === null, 'the settled wake');
      // Nobody has read the message. If that turn came while no plugin ran, it gets one more wake.
      const expected = what === 'arrived' ? 2 : 1;
      await woken(paseo, expected);
      await quiet();
      const same = to(paseo).filter(item => item.id === wake.id || item.text.includes(wake.id));
      assert.equal(same.length, 1, 'the same wake');
      assert.equal(to(paseo).length, expected);
      assert.equal(saved(root).wakes, to(paseo).length);
    });
  }
}

/** A plugin was killed after its CLI delivered a wake, and Paseo opened the agent without room tools. */
async function killedInMidSend(t, { settleMs } = {}) {
  const { root, room, ids, paseo, plugin, run: baseRun } = await restarted(t), delivered = Promise.withResolvers();
  const run = () => {
    if (settleMs === undefined) return baseRun();
    const next = start(t, root, room, { settleMs, wakeOptions: { cli: paseo.cli } });
    paseo.plugin = next;
    return next;
  };
  paseo.onCli = async (name, agent) => { if (name === 'sent' && agent === a) { delivered.resolve(); await new Promise(() => {}); } };
  room.post();
  await delivered.promise;
  await plugin.cleanup();
  paseo.onCli = async () => {};
  assert.equal(paseo.agent(a).status, 'running');
  paseo.agent(a).mcpServers = {};
  return { root, room, ids, paseo, first: saved(root).wake.id, run };
}

for (const hook of [false, true]) {
  test(`an idle agent left without tools by a killed send is reopened before the extra wake, ${hook ? 'with' : 'without'} a hook`, async t => {
    const { paseo, run } = await killedInMidSend(t);
    paseo.agent(a).status = 'idle';
    run();
    if (hook) await tick(paseo);
    await woken(paseo, 2);
    assert.deepEqual(paseo.reloaded, [a]);
    assert.ok(paseo.agent(a).mcpServers['paseo-rooms']);
    await paseo.endTurn(a);
    await quiet();
    assert.equal(to(paseo).length, 2);
    assert.deepEqual(paseo.interrupted, []);
  });
}

test('a provider that reopens without tools does not cause a reload loop', async t => {
  const { paseo, run } = await killedInMidSend(t);
  paseo.agent(a).status = 'idle';
  const plugin = run(), open = plugin.hooks['agent.open.before'];
  plugin.hooks['agent.open.before'] = ({ request }, context) => open({ request: { ...request, capabilities: {} } }, context);
  await tick(paseo);
  await until(() => paseo.reloaded.length, 'the reopen attempt');
  await quiet();
  assert.deepEqual([paseo.reloaded, to(paseo).length], [[a], 1]);
  plugin.hooks['agent.open.before'] = open;
  await paseo.open(a);
  await woken(paseo, 2);
  assert.deepEqual(paseo.reloaded, [a]);
});

test('recovery leaves background work alone and retries when the agent is free', async t => {
  const { paseo, run } = await killedInMidSend(t);
  Object.assign(paseo.agent(a), { status: 'idle', background: [{ id: 'shell' }] });
  run();
  await tick(paseo);
  await until(() => paseo.refreshed.filter(id => id === a).length >= 3, 'the recovery check');
  await quiet();
  assert.deepEqual([paseo.reloaded, to(paseo).length], [[], 1]);
  paseo.agent(a).background = [];
  await woken(paseo, 2);
  assert.deepEqual(paseo.reloaded, [a]);
});

test('P2-1 Path 1A: orphan CLI wake keeps tool recovery across wake: null while seat reopens slowly', async t => {
  const { root, room, ids, paseo, run } = await killedInMidSend(t);
  changeRecord(root, a, ids[a], { rotation_pending: true });
  const sessionAsked = Promise.withResolvers(), releaseSession = Promise.withResolvers(), realFetch = room.fetchFn;
  room.fetchFn = async (url, init) => {
    if (new URL(url).pathname.endsWith('/session')) { sessionAsked.resolve(); await releaseSession.promise; }
    return realFetch(url, init);
  };
  let hasToolsAtReminder = null;
  paseo.onSend = async ({ agent }) => { if (agent === a) hasToolsAtReminder = Boolean(paseo.agent(a).mcpServers['paseo-rooms']); };
  run();
  await tick(paseo);
  await sessionAsked.promise;
  await until(() => saved(root).wake?.text === null, 'the orphan wake settled while seat is still opening');
  // The orphan turn ends before the seat finishes opening, clearing wake to null.
  await paseo.endTurn(a);
  await until(() => saved(root).wake === null, 'wake cleared to null');
  assert.deepEqual(paseo.reloaded, []);
  room.fetchFn = realFetch;
  releaseSession.resolve();
  await woken(paseo, 2);
  assert.deepEqual(paseo.reloaded, [a]);
  assert.equal(hasToolsAtReminder, true, 'agent must have room tools before the reminder is sent');
  await paseo.endTurn(a);
  await quiet();
  assert.deepEqual([to(paseo).length, paseo.reloaded], [2, [a]]);
});

test('P2-1 Path 1B: orphan CLI reminder keeps tool recovery across wake: null for the next message', async t => {
  const { root, room, paseo, plugin, run } = await restarted(t);
  room.post('postMessage', 'first');
  await woken(paseo, 1);
  await until(() => saved(root).wake?.text === null, 'the first wake');
  await plugin.cleanup();
  paseo.agent(a).status = 'closed';
  const delivered = Promise.withResolvers();
  paseo.onCli = async (name, agent) => { if (name === 'sent' && agent === a) { delivered.resolve(); await new Promise(() => {}); } };
  const second = run();
  await delivered.promise;
  await second.cleanup();
  paseo.onCli = async () => {};
  assert.equal(saved(root).reminded_seq, 1);
  assert.equal(saved(root).failed_seq ?? 0, 0);
  assert.equal(saved(root).wake.reminder, true);
  Object.assign(paseo.agent(a), { status: 'idle', mcpServers: {} });

  run();
  await tick(paseo);
  await until(() => saved(root).wake === null && saved(root).failed_seq === 1, 'the orphan reminder settled');
  await quiet();
  assert.deepEqual(paseo.reloaded, [], 'no reload until something follows');

  let hasToolsAtW2 = null;
  paseo.onSend = async ({ agent }) => { if (agent === a && hasToolsAtW2 === null) hasToolsAtW2 = Boolean(paseo.agent(a).mcpServers['paseo-rooms']); };
  room.post('postMessage', 'second');
  await woken(paseo, 3);
  assert.deepEqual(paseo.reloaded, [a]);
  assert.equal(hasToolsAtW2, true, 'agent must be reopened with room tools before W2');
  assert.match(to(paseo)[2].text, /1 new message/);
  await paseo.endTurn(a);
  await woken(paseo, 4);
  await paseo.endTurn(a);
  await quiet();
  assert.deepEqual([to(paseo).length, paseo.reloaded], [4, [a]]);
});

test('P2-2 Path 2A: permission arriving during #tryReopen settle wait blocks reload until resolved', async t => {
  const { root, paseo, run } = await killedInMidSend(t, { settleMs: 180 });
  run();
  await tick(paseo);
  await until(() => saved(root).wake?.text === null, 'the settled orphan wake');
  await paseo.endTurn(a);
  // Permission arrives during Rooms.#tryReopen settle wait.
  await delay(40);
  paseo.agent(a).pendingPermissions = [{ id: 'perm-1', tool: 'bash' }];
  await delay(300);
  assert.deepEqual([paseo.reloaded, to(paseo).length], [[], 1]);
  paseo.agent(a).pendingPermissions = [];
  await woken(paseo, 2);
  assert.deepEqual(paseo.reloaded, [a]);
  assert.ok(paseo.agent(a).mcpServers['paseo-rooms']);
});

test('P2-2 Path 2B: deferred recovery retry via Rooms.turnEnded respects pendingPermissions and retries once resolved', async t => {
  const { root, paseo, run } = await killedInMidSend(t);
  Object.assign(paseo.agent(a), { status: 'idle', background: [{ id: 'shell' }] });
  run();
  await tick(paseo);
  await until(() => saved(root).wake?.text === null, 'the settled orphan wake');
  await until(async () => (await runRooms(root, ['status', a])).stdout.includes('background'), 'recovery deferred for background work');
  assert.deepEqual(paseo.reloaded, []);
  paseo.agent(a).background = [];
  paseo.agent(a).pendingPermissions = [{ id: 'perm-2', tool: 'bash' }];
  await paseo.endTurn(a);
  await quiet();
  assert.deepEqual([paseo.reloaded, to(paseo).length], [[], 1]);
  paseo.agent(a).pendingPermissions = [];
  await woken(paseo, 2);
  assert.deepEqual(paseo.reloaded, [a]);
  assert.ok(paseo.agent(a).mcpServers['paseo-rooms']);
});

test('messages that a killed plugin\'s wake left unread get exactly one more wake after its turn', async t => {
  const { root, paseo, first, run } = await killedInMidSend(t);
  run();
  await tick(paseo);
  await until(() => saved(root).wake?.text === null, 'the settled wake');
  await quiet();
  assert.equal(to(paseo).length, 1, 'the agent may still read in this turn');
  await paseo.endTurn(a);
  await woken(paseo, 2);
  assert.ok(to(paseo)[1].id !== first && !to(paseo)[1].text.includes(first));
  // That turn reads nothing either. There is no second reminder.
  await paseo.endTurn(a);
  await quiet();
  assert.deepEqual([to(paseo).length, saved(root).wakes], [2, 2]);
});

test('if the turn of a killed plugin\'s wake read everything, no other wake follows', async t => {
  const { root, paseo, run } = await killedInMidSend(t);
  run();
  const { mcpServers } = await paseo.plugin.hooks['agent.open.before']({ request: openRequest(a) }, { paseo: paseo.api }), shim = new ShimClient(mcpServers['paseo-rooms']);
  stopBeforeRemoval(t, () => shim.close());
  await shim.open();
  const answer = await shim.call('ac_messages');
  assert.equal(answer.messages.length, 1);
  paseo.record(a, answer);
  await until(() => readRecord(root, a, saved(root).connection_id).staged.length === 0, 'the confirmation');
  await paseo.endTurn(a);
  await until(() => !saved(root).wake?.text, 'the settled wake');
  await quiet();
  await paseo.endTurn(a);
  await quiet();
  assert.equal(to(paseo).length, 1);
});

test('a killed plugin\'s wake that still waits in the queue covers its messages', async t => {
  const { root, paseo, first, run } = await killedInMidSend(t);
  const { announced_seq } = saved(root), [{ id: given, text: sent }] = paseo.agent(a).history.splice(0);
  paseo.agent(a).queue.push({ id: given, text: sent });
  run();
  await tick(paseo);
  await until(() => saved(root).wake?.text === null, 'the settled wake');
  await quiet();
  assert.deepEqual([saved(root).wake.id, saved(root).announced_seq, to(paseo).length], [first, announced_seq, 1]);
});

test('a killed send found in the queue that leaves the queue cleanly does not roll back, re-send, or reopen', async t => {
  const { root, paseo, first, run } = await killedInMidSend(t);
  const { announced_seq } = saved(root), [queued] = paseo.agent(a).history.splice(0);
  paseo.agent(a).queue.push({ id: queued.id, text: queued.text });
  let queueLists = 0;
  const realRef = paseo.api.agents.ref;
  paseo.api.agents.ref = name => {
    const ref = realRef(name);
    if (name !== a) return ref;
    const realList = ref.queue.list;
    return {
      ...ref,
      queue: {
        ...ref.queue,
        list: async () => {
          const result = await realList();
          // Dispatched cleanly between #arrived's queue look and #pass's queue check.
          if (++queueLists === 1) paseo.agent(a).history.push(...paseo.agent(a).queue.splice(0));
          return result;
        },
      },
    };
  };
  run();
  await tick(paseo);
  await until(() => saved(root).wake?.text === null, 'the settled wake');
  await quiet();
  assert.ok(queueLists >= 2, 'checked the queue both in #arrived and after accepting');
  assert.deepEqual(
    [saved(root).wake.id, saved(root).reopen_for, saved(root).announced_seq, to(paseo).length, paseo.sends.filter(item => item.agent === a).length, paseo.reloaded],
    [first, undefined, announced_seq, 1, 0, []],
  );
  // When that dispatched turn ends unread, it gets one normal reminder (not a re-announce or orphan reopen).
  await paseo.endTurn(a);
  await woken(paseo, 2);
  assert.match(to(paseo)[1].text, /Reminder: 1 message/);
  assert.deepEqual(paseo.reloaded, []);
  await until(() => saved(root).wake?.text === null, 'the accepted reminder');
  await paseo.endTurn(a);
  await quiet();
  assert.deepEqual([to(paseo).length, saved(root).wakes], [2, 2]);
});

test('a killed send on a tool-less agent only triggers reopen when found in history, not in the queue', async t => {
  // In queue: no reopen, and a new event still joins the queued wake without reload.
  const inQueue = await killedInMidSend(t);
  const [queued] = inQueue.paseo.agent(a).history.splice(0);
  inQueue.paseo.agent(a).queue.push({ id: queued.id, text: queued.text });
  inQueue.run();
  await tick(inQueue.paseo);
  await until(() => saved(inQueue.root).wake?.text === null, 'the queued wake settled');
  assert.equal(saved(inQueue.root).reopen_for, undefined);
  inQueue.room.post();
  await until(() => saved(inQueue.root).announced_seq === 2, 'new event joins the queued wake');
  await quiet();
  assert.deepEqual([to(inQueue.paseo).length, inQueue.paseo.reloaded], [1, []]);

  // In history: marked reopen and reloaded once the turn ends before the reminder.
  const inHistory = await killedInMidSend(t);
  inHistory.run();
  await tick(inHistory.paseo);
  await until(() => saved(inHistory.root).wake?.text === null, 'the history wake settled');
  assert.equal(saved(inHistory.root).reopen_for, inHistory.first);
  await inHistory.paseo.endTurn(a);
  await woken(inHistory.paseo, 2);
  assert.deepEqual(inHistory.paseo.reloaded, [a]);
  assert.match(to(inHistory.paseo)[1].text, /Reminder: 1 message/);
});

test('an agent that is archived while the authors are looked up is not sent a wake', async t => {
  let archived = null;
  const { root, room, paseo } = await restarted(t, {}, (root, paseo, room) => {
    const real = room.fetchFn;
    room.fetchFn = async (url, options) => {
      if (/\/messages\/[^/]+$/.test(new URL(url).pathname)) await (archived ??= paseo.archive(a));
      return real(url, options);
    };
  });
  room.post();
  await until(() => saved(root).state === 'paused', 'the paused seat');
  await quiet();
  assert.deepEqual([paseo.cliSends, to(paseo)], [[], []]);
  assert.ok(paseo.agent(a).archivedAt);
});

const id = '11111111-2222-4333-8444-555555555555', text = `[Paseo Rooms] before (notice ${id})`;
const unfinished = cli => root => change(root, { wake: { id, text, cli: cli() }, announced_seq: 1 });

test('a CLI that a killed plugin left may still send, so the wake is not sent again at once', async t => {
  const { root, paseo } = await restarted(t, {}, (root, paseo) => { paseo.cli.doubtMs = 60000; unfinished(Date.now)(root); });
  await quiet();
  assert.deepEqual([paseo.cliSends, saved(root).wake.text], [[], text]);
  // It arrives late, and the time is over.
  paseo.agent(a).history.push({ id: 'given by Paseo', text });
  paseo.cli.doubtMs = 1;
  await until(() => saved(root).wake?.text === null, 'the settled wake');
  await quiet();
  assert.deepEqual([paseo.cliSends, to(paseo)], [[], []]);
});

test('a wake of the CLI that is in neither the queue nor the history of a busy agent waits for the end of its turn', async t => {
  const { root, paseo } = await restarted(t, { status: 'running' }, unfinished(() => 1));
  await tick(paseo);
  await quiet();
  assert.deepEqual(paseo.sends.filter(item => item.agent === a), []);
  paseo.agent(a).history.push({ id: 'given by Paseo', text });
  await paseo.endTurn(a);
  await until(() => !saved(root).wake?.text, 'the settled wake');
  await quiet();
  assert.deepEqual(to(paseo), []);
});

test('a new event gives Paseo time to deliver the last wake from its queue', async t => {
  const { root, room, paseo } = await restarted(t, { queue: [{ id, text }] }, root => change(root, { wake: { id, text: null } }), { retryMs: [60000, 60000] });
  room.post();
  await quiet();
  assert.deepEqual(paseo.cliSends, []);
  // Paseo opens the agent for it, which is a hook.
  await paseo.open(a);
  await until(() => saved(root).announced_seq === 1, 'the joined event');
  await quiet();
  assert.deepEqual([to(paseo), saved(root).wake.id], [[], id]);
});

test('the CLI works for one seat at a time, and its first wake brings the API for the others', async t => {
  const { room, paseo } = await restarted(t, {}, (_, paseo) => { paseo.agent('agent-b').archivedAt = null; });
  let now = 0, most = 0;
  const real = paseo.cli.agent;
  paseo.cli.agent = name => Object.fromEntries(Object.entries(real(name)).map(([key, run]) => [key, async (...args) => {
    most = Math.max(most, ++now);
    try { await delay(30); return await run(...args); } finally { now--; }
  }]));
  await allPoll(room, agents.slice(0, 2));
  room.post();
  await woken(paseo);
  await until(() => to(paseo, 'agent-b').length > 0, 'the other wake');
  await quiet();
  assert.deepEqual([most, paseo.cliSends.length, to(paseo).length, to(paseo, 'agent-b').length], [1, 1, 1, 1]);
});

test('an idle agent\'s CLI-woken turn delivers Paseo\'s API via agent.turn.before so a second idle agent wakes by API', async t => {
  const { room, paseo, plugin } = await restarted(t, { status: 'idle' }, (_, paseo) => {
    Object.assign(paseo.agent('agent-b'), { status: 'idle', archivedAt: null });
  });
  let opens = 0;
  const turnStarts = [];
  const realOpen = plugin.hooks['agent.open.before'], realBefore = plugin.hooks['agent.turn.before'];
  plugin.hooks['agent.open.before'] = (...args) => { opens++; return realOpen(...args); };
  plugin.hooks['agent.turn.before'] = (event, context) => { turnStarts.push(event); return realBefore(event, context); };
  await allPoll(room, agents.slice(0, 2));
  room.post();
  await until(() => to(paseo, a).length > 0 && to(paseo, 'agent-b').length > 0, 'both idle agents woken');
  await quiet();
  assert.equal(opens, 0, 'neither idle agent needed opening');
  assert.equal(paseo.cliSends.length, 1, 'only the first idle agent used the CLI');
  const firstId = paseo.cliSends[0].agent, secondId = firstId === a ? 'agent-b' : a;
  assert.equal(to(paseo, firstId)[0].cli, true);
  assert.equal(to(paseo, secondId)[0].cli, undefined, 'the second idle agent was woken through Paseo\'s API');
  assert.deepEqual(paseo.sends.map(item => item.agent), [secondId]);
  assert.ok(paseo.agent(firstId).turn, 'the CLI-woken turn has an id');
  assert.ok(turnStarts.some(event => event.agent.id === firstId && event.turnId === paseo.agent(firstId).turn));
});

test('a plugin that stops ends its CLI', async t => {
  const { paseo, plugin } = await restarted(t);
  let stops = 0;
  paseo.cli.stop = () => { stops++; };
  await plugin.cleanup();
  assert.equal(stops, 1);
});

test('a wake that the API accepted before the restart is not sent again through the CLI', async t => {
  const id = '11111111-2222-4333-8444-555555555555', text = '[Paseo Rooms] before';
  const { root, paseo } = await restarted(t, { history: [{ id, text }] }, root => change(root, { wake: { id, text }, announced_seq: 1 }));
  await until(() => saved(root).wake.text === null, 'the settled wake');
  await quiet();
  assert.deepEqual(paseo.cliSends, []);
});

test('a wake that fails in the CLI is sent again, once the history shows that it did not arrive', async t => {
  const { root, room, paseo, plugin } = await restarted(t);
  let failures = 2;
  paseo.onCli = async name => { if (name === 'send' && failures-- > 0) throw Object.assign(new Error('secret detail'), { code: 'paseo_cli_failed' }); };
  room.post();
  await woken(paseo);
  await quiet();
  assert.equal(to(paseo).length, 1);
  assert.equal(new Set(paseo.cliSends.map(item => item.text)).size, 1, 'the same message');
  assert.equal(saved(root).wakes, 1);
  assert.ok(!plugin.lines.join('\n').includes('secret detail'));
});

test('a wake whose answer was lost is found in the history and not sent again', async t => {
  const { root, room, paseo } = await restarted(t);
  let lost = true;
  paseo.onCli = async name => { if (name === 'sent' && lost) { lost = false; throw new Error('lost'); } };
  room.post();
  await woken(paseo);
  await until(() => saved(root).wake === null || saved(root).wake.text === null, 'the settled wake');
  await quiet();
  assert.equal(to(paseo).length, 1);
  // Its turn ends unread: one reminder, then a fault and silence.
  await paseo.endTurn(a);
  await woken(paseo, 2);
  assert.match(to(paseo)[1].text, /Reminder: 1 message/);
  await until(() => saved(root).wake?.text === null, 'the accepted reminder');
  for (let turn = 0; turn < 2; turn++) { await paseo.endTurn(a); await quiet(); }
  assert.equal(to(paseo).length, 2);
  const records = () => readIncidents(incidents(root)).instances.flatMap(item => item.records).filter(record => record.target === `${a}/handover`);
  await until(() => records().length > 0, 'the fault');
  assert.deepEqual(records().map(record => [record.state, record.card.fields.messages]), [['open', 1]]);
});

test('a wake that the CLI left in the queue is withdrawn when the agent is disconnected', async t => {
  const { root, room, paseo } = await restarted(t);
  // A turn starts between the check and the send.
  paseo.onCli = async (name, agent) => { if (name === 'send') paseo.agent(agent).status = 'running'; };
  room.post();
  await until(() => saved(root).wake?.text === null, 'the accepted wake');
  assert.equal(paseo.agent(a).queue.length, 1);
  assert.equal((await runRooms(root, ['disconnect', a])).code, 0);
  await quiet();
  assert.equal(paseo.agent(a).queue.length, 1, 'only Paseo\'s API can withdraw it');
  await tick(paseo);
  await until(() => paseo.agent(a).queue.length === 0, 'the withdrawal at the first hook');
});

test('later events join a wake that the CLI left in the queue', async t => {
  const { root, room, paseo } = await restarted(t);
  paseo.onCli = async (name, agent) => { if (name === 'send') paseo.agent(agent).status = 'running'; };
  room.post();
  await until(() => saved(root).wake?.text === null, 'the accepted wake');
  room.post();
  await tick(paseo);
  await until(() => saved(root).announced_seq === 2, 'the joined event');
  await quiet();
  assert.equal(to(paseo).length, 1);
});

test('rooms disconnect before the first hook withdraws a wake of the last process', async t => {
  const id = '11111111-2222-4333-8444-555555555555';
  const { root, paseo } = await restarted(t, { status: 'running', queue: [{ id, text: 'wake' }] }, root => change(root, { wake: { id, text: null }, announced_seq: 1 }));
  assert.equal((await runRooms(root, ['disconnect', a])).code, 0);
  await tick(paseo);
  await until(() => paseo.withdrawn.length > 0, 'the withdrawal');
  assert.deepEqual(paseo.withdrawn, [id]);
});

test('a disconnect before the first hook survives a plugin restart and withdraws by notice id', async t => {
  const { root, paseo, plugin, run } = await restarted(t, { status: 'running', queue: [{ id: 'assigned', text }] },
    root => change(root, { wake: { id, text: null } }));
  assert.equal((await runRooms(root, ['disconnect', a])).code, 0);
  await plugin.cleanup();
  run();
  await tick(paseo);
  await until(() => paseo.withdrawn.length > 0, 'the saved withdrawal');
  assert.deepEqual(paseo.withdrawn, ['assigned']);
  assert.equal(JSON.parse(readFileSync(file(root), 'utf8')).withdrawals, undefined);
});

test('a read before the first hook survives a plugin restart and withdraws only an empty seat’s wake', async t => {
  const { root, paseo, plugin, run, room } = await restarted(t, { status: 'running', queue: [{ id, text }] },
    root => change(root, { wake: { id, text: null }, announced_seq: 1 }));
  room.post();
  await until(() => readRecord(root, a, saved(root).connection_id).staged.length === 1, 'the message');
  const { mcpServers } = await plugin.hooks['agent.open.before']({ request: openRequest(a) });
  const shim = new ShimClient(mcpServers['paseo-rooms']);
  stopBeforeRemoval(t, () => shim.close());
  await shim.open();
  assert.equal((await shim.call('ac_messages')).messages.length, 1);
  await until(() => !readRecord(root, a, saved(root).connection_id).staged.length, 'the confirmation');
  await quiet();
  await plugin.cleanup();
  run();
  await allPoll(room, [a]);
  await tick(paseo);
  await until(() => saved(root).wake === null, 'the saved read');
  assert.deepEqual(paseo.withdrawn, [id]);
});

test('without a CLI the wake waits for the first hook', async t => {
  const { root, room } = await setup(t), paseo = new FakePaseo(null, { 'agent-a': { status: 'closed' }, 'agent-b': {}, 'agent-c': {}, other: {} });
  paseo.plugin = start(t, root, room);
  await allPoll(room, [a]);
  room.post();
  await quiet();
  assert.equal(to(paseo).length, 0);
  await tick(paseo);
  await woken(paseo);
});

// The command itself.

/** A `paseo` that notes how it was started and answers with `answer`. */
function fakeCommand(t, answer) {
  const root = scratch(t), home = path.join(root, 'home'), command = path.join(root, 'paseo'), notes = path.join(root, 'notes.json');
  mkdirSync(path.join(root, 'runtime'), { recursive: true });
  writeFileSync(command, `#!${process.execPath}
const fs = require('node:fs'), args = process.argv.slice(2), at = args.indexOf('--prompt-file') + 1;
fs.writeFileSync(${JSON.stringify(notes)}, JSON.stringify({ args, env: process.env, prompt: at ? fs.readFileSync(args[at], 'utf8') : null, mode: at ? fs.statSync(args[at]).mode & 0o777 : null }));
(${answer})(args);
`);
  chmodSync(command, 0o755);
  const env = { PASEO_CLI: command, PASEO_HOME: home, PATH: process.env.PATH, HOME: root, PASEO_AGENT_ID: 'someone', PASEO_PASSWORD: 'hunter2', SECRET: 'hunter2' };
  return { root, home, env, cli: PaseoCli.find({ root, env }), seen: () => JSON.parse(readFileSync(notes, 'utf8')) };
}

test('the CLI gets the text in a private file, a bare environment and the right daemon', { skip: process.platform === 'win32' }, async t => {
  const { root, home, cli, seen } = fakeCommand(t, '() => console.log("{}")');
  await cli.agent(a).send('names and a room');
  const { args, env, prompt, mode } = seen();
  assert.equal(prompt, 'names and a room');
  assert.equal(mode, 0o600);
  assert.deepEqual(args.filter((arg, index) => args[index - 1] !== '--prompt-file'), ['send', '--no-wait', '--json', '--behavior', 'queue', '--prompt-file', '--home', home, a]);
  assert.ok(!JSON.stringify([args, env]).includes('names and a room'));
  assert.ok(!JSON.stringify(env).includes('hunter2'));
  assert.deepEqual([env.PASEO_AGENT_ID, env.PASEO_HOME], [undefined, home]);
  assert.deepEqual(readdirSync(path.join(root, 'runtime')), [], 'the file is deleted');
});

test('the CLI tells the state of an agent and what it received', { skip: process.platform === 'win32' }, async t => {
  const state = fakeCommand(t, '() => console.log(JSON.stringify({ Id: "x", Name: "n", Status: "closed", ArchivedAt: null }))');
  assert.deepEqual(await state.cli.agent(a).refresh(), { agent: { status: 'closed', archivedAt: null, pendingPermissions: [] } });
  const unknown = fakeCommand(t, '() => { console.error(JSON.stringify({ error: { code: "AGENT_NOT_FOUND", message: "m" } })); process.exit(1); }');
  assert.equal(await unknown.cli.agent(a).refresh(), null);
  const history = fakeCommand(t, '() => console.log(JSON.stringify({ items: [{ type: "user_message", text: "with id-1 inside", messageId: "m" }, { type: "user_message", text: "t", clientMessageId: "id-2" }] }))');
  assert.deepEqual([await history.cli.agent(a).received('id-1'), await history.cli.agent(a).received('id-2'), await history.cli.agent(a).received('id-3')], [true, true, false]);
});

test('a failed CLI gives a code and none of its output', { skip: process.platform === 'win32' }, async t => {
  const down = fakeCommand(t, '() => { console.error(JSON.stringify({ error: { code: "DAEMON_NOT_RUNNING", message: "names" } })); process.exit(1); }');
  await assert.rejects(down.cli.agent(a).send('x'), error => error.code === 'DAEMON_NOT_RUNNING' && !String(error.stack).includes('names'));
  assert.deepEqual(readdirSync(path.join(down.root, 'runtime')), []);
  const broken = fakeCommand(t, '() => console.log("not JSON: names")');
  await assert.rejects(broken.cli.agent(a).refresh(), error => error.code === 'paseo_cli_failed' && !String(error.stack).includes('names'));
});

test('a stop ends a CLI in progress, and the next start deletes a file that was left', { skip: process.platform === 'win32' }, async t => {
  const { root, env, cli } = fakeCommand(t, '() => setInterval(() => {}, 1000)'), work = cli.agent(a).send('x');
  setTimeout(() => cli.stop(), 200);
  await assert.rejects(work, error => error.code === 'paseo_cli_failed');
  // The second one is left by a crash while the file was written.
  const left = ['wake-left.txt', 'wake-left.txt.0b5c.tmp'], runtime = path.join(root, 'runtime');
  for (const name of [...left, 'other.txt']) writeFileSync(path.join(runtime, name), 'x');
  PaseoCli.find({ root, env });
  assert.deepEqual(readdirSync(runtime), ['other.txt']);
});

test('a CLI whose plugin was killed ends by itself', { skip: process.platform === 'win32' }, async t => {
  const root = scratch(t), bin = path.join(root, 'node_modules', '@getpaseo', 'cli', 'bin'), note = path.join(root, 'pid');
  mkdirSync(path.join(root, 'runtime'), { recursive: true });
  mkdirSync(bin, { recursive: true });
  // As Paseo's: a module without an extension, in a package of modules.
  writeFileSync(path.join(bin, '..', 'package.json'), '{"name":"@getpaseo/cli","type":"module"}');
  writeFileSync(path.join(bin, 'paseo'), `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(note)}, String(process.pid)); setInterval(() => {}, 1000);`);
  const settings = JSON.stringify({ root, env: { PASEO_HOME: root, PATH: process.env.PATH }, entry: path.join(root, 'plugin.js'), timeoutMs: 1500 });
  const plugin = spawn(process.execPath, ['--input-type=module', '-e', `import { PaseoCli } from ${JSON.stringify(new URL('../server/paseo-cli.mjs', import.meta.url).href)}; await PaseoCli.find(${settings}).agent('a').send('x');`]);
  const closed = once(plugin, 'exit');
  const pid = await until(() => existsSync(note) && Number(readFileSync(note, 'utf8')), 'the CLI');
  plugin.kill('SIGKILL');
  await closed;
  const runs = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
  assert.ok(runs(), 'it outlives the plugin');
  await until(() => !runs(), 'the end of the CLI', 10000);
});

test('without a command or a Paseo home there is no CLI', t => {
  const root = scratch(t);
  assert.equal(PaseoCli.find({ root, env: { PASEO_HOME: root } }), null);
  assert.equal(PaseoCli.find({ root, env: { PASEO_CLI: '/bin/paseo' } }), null);
});

test('the CLI is needed until the first hook, and after it only to finish a wake that it began', () => {
  let wake = null;
  const bindings = { list: () => [{ agentId: 'agent', connection: { connection_id: 'one', state: 'active', wake } }], withdrawals: () => [] };
  const wakes = new Wakes({ bindings, cli: {} });
  assert.equal(new Wakes({ bindings }).needsCli(), false, 'without a CLI');
  assert.equal(wakes.needsCli(), true);
  wakes.use({});
  assert.equal(wakes.needsCli(), false);
  for (const [saved, needed] of [[{ id: 'a', text: 'x' }, false], [{ id: 'a', text: 'x', cli: 0 }, true], [{ id: 'a', text: 'x', cli: 5 }, true], [{ id: 'a', text: null }, false]]) {
    wake = saved;
    assert.equal(wakes.needsCli(), needed, JSON.stringify(saved));
  }
});
