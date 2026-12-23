// Proves on a real, throwaway Paseo daemon that every saved seat polls again after a plugin reload
// and after a daemon restart, with no agent and no tool call, also when the reload interrupts a
// credential renewal. Proves too that one open shim keeps working through all of this and that a lost
// answer loses and doubles nothing. Last, the health file: written only below the test's own incident
// folder, and retired when the plugin is disabled or removed. Usage:
//   PASEO_BIN=/path/to/paseo node scripts/daemon-check.mjs [evidence.json]
// It uses its own home, storage, port and a fake room on localhost, and deletes them at the end.
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import path from 'node:path';
import { checkHealth, healthFile, readIncidents } from '../server/incidents.mjs';
import { shimSettings } from '../server/shims.mjs';
import { seatDirectory } from '../server/storage.mjs';
import { ThrowawayDaemon } from '../test-support/daemon.mjs';
import { FakeRoom } from '../test-support/fake-room.mjs';
import { loseAnswer, ShimClient } from '../test-support/shim.mjs';
import { changeRecord, expiresSoon, leases, readRecord, saveSeat, until } from '../test-support/storage.mjs';

const agents = ['agent-a', 'agent-b', 'agent-c'], ids = {};
const daemon = new ThrowawayDaemon(), { work, root, plugin, paseo } = daemon;
// The seats here belong to no agent of this daemon. If the plugin could ask, it would pause them as deleted.
// No agent is opened, so it gets no API either.
daemon.env.PASEO_CLI = '/bin/false';
const evidence = { started: new Date().toISOString(), work, steps: [] };
const room = new FakeRoom({ pollMs: 300 });
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
const pluginStatus = async () => JSON.parse(await paseo('plugin', 'ls', '--json')).find(item => item.id === 'paseo-rooms')?.status;
const step = entry => { evidence.steps.push({ at: new Date().toISOString(), ...entry }); console.log(JSON.stringify(evidence.steps.at(-1))); };

let previousPid = null, shim;
/** Waits until every seat has polled again and is held by one new, living plugin process. */
async function everySeatPolls(name, since) {
  await until(() => agents.every(agent => (room.polls(since)[agent] ?? 0) >= 3), `${name}: three polls from each seat`, 60000);
  const held = leases(root, agents), pids = new Set(Object.values(held));
  assert.deepEqual(Object.keys(held).sort(), agents);
  assert.equal(pids.size, 1, 'one process holds every lease');
  const [pid] = pids;
  assert.ok(alive(pid));
  assert.notEqual(pid, previousPid, 'a new plugin process');
  const routes = [...new Set(room.requests.filter(request => request.at >= since).map(request => request.route))];
  assert.deepEqual(routes, ['/events'], 'polling is the only traffic');
  step({ step: name, pluginPid: pid, polls: room.polls(since), routes, pluginStatus: await pluginStatus() });
  previousPid = pid;
}
/** Reloads the plugin and returns how long the old process took to stop, as Paseo logged it. */
async function reload() {
  await paseo('plugin', 'reload', 'paseo-rooms');
  const log = JSON.parse(await paseo('plugin', 'logs', 'paseo-rooms', '--json')).map(line => [line.message, Date.parse(line.timestamp)]);
  return Object.fromEntries(log)['[paseo] Plugin stopped'] - Object.fromEntries(log)['[paseo] Stopping plugin'];
}
const renewalsBy = since => room.requests.filter(request => request.route === '/credentials/rotate' && request.at >= since).map(request => request.agent).sort();
const marked = () => agents.filter(agent => readRecord(root, agent, ids[agent]).rotation_pending);
/** Starts the daemon with seats whose credentials are due, and waits until each has asked for a new one. */
async function startDue(due, onRenewal) {
  await paseo('daemon', 'stop');
  for (const agent of due) changeRecord(root, agent, ids[agent], expiresSoon());
  room.onRenewal = onRenewal;
  const since = Date.now();
  await paseo('daemon', 'start');
  await until(() => renewalsBy(since).length >= due.length, 'the renewals', 60000);
  return since;
}
const incidentRoot = daemon.env.INCIDENTS_ROOT_FOR_TESTS;
const serverId = () => readFileSync(path.join(daemon.home, 'server-id'), 'utf8').trim();
const readHealth = () => JSON.parse(readFileSync(healthFile(incidentRoot, 'paseo-rooms', serverId()), 'utf8'));
/** Waits for the health of the running plugin, or for the retired one that it left. */
async function healthIs(name, state, check = () => true) {
  const health = await until(() => { const found = readHealth(); return found.state === state && check(found) && found; }, `${name}: ${state} health`, 90000);
  assert.deepEqual(checkHealth(health), []);
  step({ step: name, health });
  return health;
}
async function silent(name) {
  assert.deepEqual(leases(root, agents), {}, 'every lease is released');
  const count = room.requests.length;
  await new Promise(resolve => setTimeout(resolve, 1500));
  assert.equal(room.requests.length, count, 'no seat polls');
  step({ step: name, leases: 0, requestsIn1500ms: 0, oldPluginAlive: alive(previousPid) });
}

try {
  evidence.paseo = await daemon.prepare(room);
  for (const agentId of agents) ids[agentId] = await saveSeat({ root, room, agentId });
  step({ step: 'prepared', paseo: evidence.paseo, port: daemon.port, room: room.origin });

  await paseo('daemon', 'start');
  let since = Date.now();
  await paseo('plugin', 'install', plugin);
  await everySeatPolls('first start', since);

  room.post();
  await until(() => agents.every(agent => room.requests.some(request => request.agent === agent && request.after === 1)), 'the event to be saved', 10000);
  step({ step: 'one room event saved by every seat' });

  since = Date.now();
  const stopMs = await reload();
  assert.ok(stopMs < 2000, `the plugin stopped by itself, not by a signal (${stopMs} ms)`);
  step({ step: 'plugin reloaded', stopMs });
  // The old process may still poll between `since` and its stop, so count from the reload's end.
  await everySeatPolls('after plugin reload', Date.now());

  await paseo('daemon', 'stop');
  await silent('daemon stopped');
  since = Date.now();
  await paseo('daemon', 'start');
  await everySeatPolls('after daemon stop and start', since);

  await paseo('daemon', 'restart');
  await everySeatPolls('after daemon restart', Date.now());
  assert.ok(room.requests.filter(request => request.at >= since).every(request => request.after === 1), 'polling resumed at the saved position');

  process.kill(previousPid, 'SIGKILL');
  await until(() => !alive(previousPid), 'the plugin process to die');
  const left = leases(root, agents);
  assert.deepEqual(left, Object.fromEntries(agents.map(agent => [agent, previousPid])), 'a killed plugin leaves its leases');
  step({ step: 'plugin killed', leasesLeft: Object.keys(left).length, pluginStatus: await until(async () => { const status = await pluginStatus(); return status === 'running' ? null : status; }, 'a failed status') });
  since = Date.now();
  await paseo('plugin', 'reload', 'paseo-rooms');
  await everySeatPolls('after kill and reload', since);

  // One shim for agent-a, started as a provider starts it, stays open through all of the next steps.
  const script = readdirSync(path.join(root, 'runtime')).filter(name => name.startsWith('shim-'));
  assert.equal(script.length, 1, 'the plugin wrote its shim');
  const settings = shimSettings(root, path.join(root, 'runtime', script[0]), 'agent-a');
  shim = new ShimClient(settings);
  await shim.open();
  const tools = (await shim.tools()).map(tool => tool.name);
  assert.ok(tools.includes('ac_messages') && !tools.includes('wait_for_room_event') && !tools.includes('enter_room'));
  const texts = async () => (await shim.call('ac_messages')).messages.map(message => message.text);
  const arrive = async text => {
    const id = room.post('postMessage', text), at = Date.now();
    await until(() => (room.polls(at)['agent-a'] ?? 0) >= 2, 'the message to be saved', 60000);
    return id;
  };
  const killAndReload = async () => {
    const [pid] = Object.values(leases(root, agents));
    process.kill(pid, 'SIGKILL');
    await until(() => !alive(pid), 'the plugin process to die');
    await paseo('plugin', 'reload', 'paseo-rooms');
  };
  await arrive('before');
  assert.deepEqual(await texts(), ['Hello', 'before'], 'also the event that arrived before any shim');
  step({ step: 'shim opened', shimPid: shim.child.pid, tools });

  // Calls without a pause while the plugin reloads.
  let reloading = true, reloadMs;
  const reloaded = reload().then(ms => { reloadMs = ms; }).finally(() => { reloading = false; }), sent = [];
  while (reloading) {
    sent.push(`call ${sent.length}`);
    assert.equal((await shim.call('ac_message', { text: sent.at(-1) })).sent, true);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  await reloaded;
  assert.deepEqual(room.posted.map(message => message.text), sent, 'each message once and in order');
  await arrive('after reload');
  // `agent-a` is no agent of this daemon, so no turn proves what it read. Each new process repeats it.
  assert.deepEqual(await texts(), ['Hello', 'before', 'after reload']);
  step({ step: 'shim calls during a plugin reload', stopMs: reloadMs, calls: sent.length, refused: 0, postedOnce: true });

  await paseo('daemon', 'restart');
  await arrive('after restart');
  assert.deepEqual(await texts(), ['Hello', 'before', 'after reload', 'after restart']);
  step({ step: 'shim call after a daemon restart' });

  const lostMessage = await arrive('answer lost');
  assert.equal((await loseAnswer(settings, { name: 'ac_messages' })).result.structuredContent.messages[0].text, 'answer lost');
  await killAndReload();
  const confirmed = () => room.acknowledged.filter(item => item.agent === 'agent-a' && item.message === lostMessage).length;
  assert.equal(confirmed(), 0);
  assert.deepEqual(await texts(), ['Hello', 'before', 'after reload', 'after restart', 'answer lost']);
  await until(() => confirmed() === 1, 'the confirmation');
  step({ step: 'messages with a lost answer, then plugin killed and reloaded', returnedByNextCall: true });

  // The room has the message, but the plugin dies before it hears so.
  let committed = false;
  room.onMessage = post => { post(); committed = true; return new Promise(() => {}); };
  const posting = shim.call('ac_message', { text: 'exactly once' });
  await until(() => committed, 'the post');
  room.onMessage = post => post();
  await killAndReload();
  assert.equal((await posting).sent, true);
  assert.equal(room.posted.filter(message => message.text === 'exactly once').length, 1);
  assert.equal(shim.child.exitCode, null);
  step({ step: 'plugin killed between a post and its answer', shimPid: shim.child.pid, postedOnce: true });
  await shim.close();
  await until(() => Object.keys(leases(root, agents)).length === 3, 'every seat to open', 60000);
  await everySeatPolls('after the shim checks', Date.now());

  // A reload while one renewal gets no answer and did not take effect (agent-a), and one is answered
  // 300 ms after the plugin began to stop (agent-b). A stopping plugin releases the lease of agent-c at once.
  const asked = new Set();
  since = await startDue(['agent-a', 'agent-b'], async (renew, agent) => {
    // The new process asks again before the reload command returns. Answer that one.
    if (asked.has(agent)) return renew();
    asked.add(agent);
    if (agent === 'agent-a') return new Promise(() => {});
    // Not a dropped poll: between two polls there is none to drop.
    await until(() => !readdirSync(seatDirectory(root, 'agent-c')).some(name => name.endsWith('.lease')), 'the plugin to stop', 60000);
    await new Promise(resolve => setTimeout(resolve, 300));
    return renew();
  });
  assert.deepEqual(marked(), ['agent-a', 'agent-b']);
  [previousPid] = Object.values(leases(root, agents));
  const refusedBefore = room.refused;
  const interruptedMs = await reload();
  assert.ok(interruptedMs >= 1900 && interruptedMs < 3000, `Paseo ended the process that still waited (${interruptedMs} ms)`);
  // Open again: the first renewal is settled and repeated, the second was saved in time.
  await until(() => renewalsBy(since).length === 3 && marked().length === 0, 'the settled renewal', 60000);
  assert.deepEqual(renewalsBy(since), ['agent-a', 'agent-a', 'agent-b']);
  assert.equal(room.refused, refusedBefore, 'no seat used a replaced credential');
  step({ step: 'reload during two renewals', stopMs: interruptedMs, renewals: renewalsBy(since), refused: 0 });
  await everySeatPolls('after reload during two renewals', Date.now());

  // The limit of what the plugin can do: the renewal took effect, but its answer never arrived.
  await startDue(['agent-a'], renew => { renew(); return new Promise(() => {}); });
  const refused = room.refused;
  await reload();
  const lost = await until(async () => (await paseo('plugin', 'logs', 'paseo-rooms')).split('\n').find(line => line.includes('needs a new invitation')), 'the report', 60000);
  since = Date.now();
  await until(() => ['agent-b', 'agent-c'].every(agent => (room.polls(since)[agent] ?? 0) >= 3), 'the other seats to poll', 60000);
  assert.deepEqual(Object.keys(leases(root, agents)), ['agent-b', 'agent-c']);
  [previousPid] = Object.values(leases(root, agents));
  assert.equal(room.refused, refused + 1, 'one check, not repeated');
  step({ step: 'reload after a renewal took effect without an answer', polls: room.polls(since), refused: 1, log: lost.trim() });

  const polled = health => ['agent-b', 'agent-c'].every(agent => health.seats.find(seat => seat.seat === agent).last_successful_poll !== null);
  const running = await healthIs('health of the running plugin', 'active', polled);
  assert.deepEqual(running.seats.map(seat => [seat.seat, seat.expected]), agents.map(agent => [agent, true]));
  assert.equal(running.version, JSON.parse(readFileSync(path.join(plugin, 'package.json'), 'utf8')).version);
  await paseo('plugin', 'reload', 'paseo-rooms');
  await healthIs('health after a reload', 'active', health => health.started_at > running.started_at);
  await paseo('daemon', 'stop');
  assert.equal(readHealth().state, 'active', 'a stopped daemon retires nothing');
  await paseo('daemon', 'start');
  await paseo('plugin', 'disable', 'paseo-rooms');
  await healthIs('plugin disabled', 'retired');
  await paseo('plugin', 'enable', 'paseo-rooms');
  await healthIs('plugin enabled', 'active');
  // Paseo deletes the logs with the plugin.
  evidence.log = (await paseo('plugin', 'logs', 'paseo-rooms')).split('\n');
  await paseo('plugin', 'remove', 'paseo-rooms');
  await healthIs('plugin removed', 'retired');
  const found = readIncidents(incidentRoot);
  assert.deepEqual([found.instances.map(item => item.instance), found.skipped], [[serverId()], []], 'one instance, and no bad file');
  const real = path.join(userInfo().homedir, '.local', 'state', 'incidents', 'v1');
  assert.equal(existsSync(path.dirname(healthFile(real, 'paseo-rooms', serverId()))), false, 'nothing in the real incident files');
  step({ step: 'incident files', root: incidentRoot, instance: serverId(), inRealRoot: false });

  evidence.agentsInDaemon = JSON.parse(await paseo('ls', '--json')).length;
  assert.equal(evidence.agentsInDaemon, 0, 'no agent took part');
  evidence.result = 'pass';
} catch (error) {
  evidence.result = 'fail';
  evidence.error = String(error?.stack ?? error);
  evidence.log = await paseo('plugin', 'logs', 'paseo-rooms').catch(() => null);
  process.exitCode = 1;
} finally {
  await shim?.close('SIGKILL');
  evidence.cleanup = { ...await daemon.remove(), pluginAlive: previousPid ? alive(previousPid) : false };
  room.close();
  evidence.finished = new Date().toISOString();
  if (process.argv[2]) writeFileSync(process.argv[2], `${JSON.stringify(evidence, null, 2)}\n`);
  console.log(JSON.stringify({ result: evidence.result, error: evidence.error, cleanup: evidence.cleanup }, null, 2));
}
