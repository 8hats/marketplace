import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Health } from '../server/health.mjs';
import { Rooms } from '../server/rooms.mjs';
import { Seats } from '../server/seats.mjs';
import { Bindings, seatDirectory } from '../server/storage.mjs';
import { VERSION } from '../server/version.mjs';
import { agents, allPoll, FakePaseo, pluginHealthFile, readHealth, runRooms, SERVER_ID, setup, start, withPaseo } from '../test-support/plugin.mjs';
import { ShimClient } from '../test-support/shim.mjs';
import { leases, recordFile, stopBeforeRemoval, until } from '../test-support/storage.mjs';

Health.tickSeconds = 1;

const leaseFile = (root, agentId, connectionId) => path.join(seatDirectory(root, agentId), `${connectionId}.json.lease`);
const handoverFile = (root, connectionId) => path.join(root, 'handover', `${connectionId}.json`);
const noteFile = root => path.join(root, 'runtime', 'worker.json');
const readBindings = root => JSON.parse(readFileSync(path.join(root, 'bindings.json'), 'utf8'));
const nextTick = (root, after = readHealth(root).last_tick) => until(() => {
  if (!existsSync(pluginHealthFile(root))) return null;
  const health = readHealth(root);
  return health.last_tick > after ? health : null;
}, 'the next health tick');

async function openShim(t, paseo, agentId = 'agent-a') {
  await paseo.open(agentId);
  const shim = new ShimClient(paseo.agent(agentId).mcpServers['paseo-rooms']);
  stopBeforeRemoval(t, () => shim.close());
  await shim.open();
  return shim;
}

/** Creates an unproven handover list entry for `agentId` by reading a message without finishing a turn. */
async function createHandover(room, shim, root, connectionId, agentId = 'agent-a') {
  room.post('postMessage', 'keep in handover list');
  await until(() => room.requests.findLast(request => request.agent === agentId && request.route === '/events')?.after === room.lastSeq, 'message polled by seat');
  const received = await shim.call('ac_messages');
  assert.ok(received.messages?.length >= 1);
  await until(() => existsSync(handoverFile(root, connectionId)), 'handover file');
}

function readHostProcSelf() {
  const text = readFileSync('/proc/self/stat', 'utf8');
  const close = text.lastIndexOf(') ');
  return {
    start_ticks: text.slice(close + 2).trim().split(/\s+/)[19],
    boot_id: readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim(),
    pid_ns: readlinkSync('/proc/self/ns/pid'),
  };
}

async function deadPid() {
  const child = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
  const { pid } = child;
  await once(child, 'exit');
  return pid;
}

async function spawnSleeper(t) {
  const child = spawn(process.execPath, ['-e', 'console.log("UP"); setInterval(() => {}, 60000);'], { stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
      await once(child, 'exit').catch(() => {});
    }
  });
  let out = '';
  for await (const chunk of child.stdout) {
    out += chunk.toString('utf8');
    if (out.includes('UP')) break;
  }
  return child;
}

function writePredecessorState(root, pid, startedAt = '2026-12-26T01:00:00.000Z') {
  const host = readHostProcSelf();
  writeFileSync(noteFile(root), `${JSON.stringify({
    schema: 1, pid, start_ticks: '1', boot_id: host.boot_id, pid_ns: host.pid_ns, version: VERSION, started_at: startedAt,
  }, null, 2)}\n`, { mode: 0o600 });
  const healthPath = pluginHealthFile(root);
  mkdirSync(path.dirname(healthPath), { recursive: true, mode: 0o700 });
  writeFileSync(healthPath, `${JSON.stringify({
    schema: 1, producer: 'paseo-rooms', instance: SERVER_ID, version: VERSION,
    state: 'active', started_at: startedAt, last_tick: '2026-12-26T01:01:00.000Z', tick_interval_s: 60, seats: [],
  }, null, 2)}\n`, { mode: 0o600 });
}

test('a room call lasting longer than the limit answers disconnect_in_progress, keeps the call alive, and repeating finishes cleanly', async t => {
  // What the check waits for is seen in the plugin itself, so that a busy computer cannot change the order of the steps.
  let rooms, asked = 0;
  const joined = Promise.withResolvers(), { run } = Rooms.prototype;
  t.mock.method(Rooms.prototype, 'run', function (request) {
    const answer = run.call(this, request);
    // `run` has reached the running work before it returns its promise.
    if (request.command === 'disconnect') { rooms = this; if (++asked === 2) joined.resolve(); }
    return answer;
  });
  const closing = t.mock.method(Seats.prototype, 'close');
  const { root, room, ids, paseo } = await withPaseo(t, {}, { disconnectMs: 300 });
  const shim = await openShim(t, paseo, 'agent-a');
  await createHandover(room, shim, root, ids['agent-a']);

  const posting = Promise.withResolvers(), release = Promise.withResolvers();
  t.after(() => release.resolve());
  room.onMessage = async post => { posting.resolve(); await release.promise; return post(); };

  let callEnded = false;
  const call = shim.call('ac_message', { text: 'slow message' }).finally(() => { callEnded = true; });
  await posting.promise;

  // The call ends only when this check says so. A disconnect that waited for it would be stopped by the time limit of runRooms.
  const first = await runRooms(root, ['disconnect', 'agent-a']);
  assert.equal(callEnded, false);
  assert.equal(first.code, 1);
  assert.match(first.stderr, /^disconnect_in_progress: A room call is still running\./);
  assert.match(first.stderr, /rooms disconnect agent-a/);

  // Marked as paused/disconnecting; credential, lease and handover list are still on disk.
  const [saved] = new Bindings(root).connections('agent-a');
  assert.equal(saved?.state, 'paused');
  assert.equal(saved?.reason, 'disconnecting');
  assert.ok(existsSync(recordFile(root, 'agent-a', ids['agent-a'])));
  assert.ok(existsSync(leaseFile(root, 'agent-a', ids['agent-a'])));
  assert.ok(existsSync(handoverFile(root, ids['agent-a'])));

  // Status names the unfinished state and next step; new room calls are refused immediately.
  const status = await runRooms(root, ['status', 'agent-a']);
  assert.equal(status.code, 0);
  assert.match(status.stdout, /disconnecting; run "rooms disconnect agent-a" to finish/);
  assert.equal((await shim.call('get_room_status')).error.code, 'not_connected');

  // Repeat joins the work in progress; once the call finishes, the call gets its answer and everything is cleaned up.
  // It waits for the end of that work and not for the 300 ms, which are only for the first answer.
  rooms.disconnectMs = 10000;
  const second = runRooms(root, ['disconnect', 'agent-a']);
  await Promise.race([joined.promise, second]);
  assert.equal(asked, 2);
  assert.equal(callEnded, false);
  release.resolve();
  assert.equal((await call).sent, true);
  const done = await second;
  assert.equal(done.code, 0);
  assert.match(done.stdout, /^Agent agent-a is disconnected from the room "Fake room"/);
  assert.equal(closing.mock.callCount(), 1, 'the second disconnect finishes the work of the first one');

  assert.equal(new Bindings(root).connections('agent-a').length, 0);
  assert.ok(!existsSync(recordFile(root, 'agent-a', ids['agent-a'])));
  assert.ok(!existsSync(leaseFile(root, 'agent-a', ids['agent-a'])));
  assert.ok(!existsSync(handoverFile(root, ids['agent-a'])));

  // Repeating once finished says not_connected, as before.
  const after = await runRooms(root, ['disconnect', 'agent-a']);
  assert.equal(after.code, 1);
  assert.match(after.stderr, /^not_connected:/);
});

test('a lease that cannot be released returns an error, keeps everything, is no polling fault, and finishes when repeated', { skip: process.getuid?.() === 0 }, async t => {
  const { root, room, ids, paseo } = await withPaseo(t);
  const shim = await openShim(t, paseo, 'agent-a');
  await createHandover(room, shim, root, ids['agent-a']);
  const dir = seatDirectory(root, 'agent-a');
  t.after(() => { try { chmodSync(dir, 0o700); } catch {} });

  chmodSync(dir, 0o500);
  const first = await runRooms(root, ['disconnect', 'agent-a']);
  assert.equal(first.code, 1);
  assert.match(first.stderr, /^lease_not_released:/);

  // Lease, credential, handover list and binding all stay.
  assert.ok(existsSync(leaseFile(root, 'agent-a', ids['agent-a'])));
  assert.ok(existsSync(recordFile(root, 'agent-a', ids['agent-a'])));
  assert.ok(existsSync(handoverFile(root, ids['agent-a'])));
  const [saved] = new Bindings(root).connections('agent-a');
  assert.equal(saved?.state, 'paused');
  assert.equal(saved?.reason, 'disconnecting');

  // Status shows the unfinished state and error; health does not treat it as a polling fault.
  const status = await runRooms(root, ['status', 'agent-a']);
  assert.equal(status.code, 0);
  assert.match(status.stdout, /disconnecting \(lease_not_released\); run "rooms disconnect agent-a" to finish/);
  assert.doesNotMatch(status.stdout, /fault:/);
  await until(() => existsSync(pluginHealthFile(root)), 'initial health file');
  const health = await nextTick(root);
  assert.equal(health.seats.some(seat => seat.seat === 'agent-a'), false);

  // Fixing the cause lets a repeated disconnect genuinely retry release and finish.
  chmodSync(dir, 0o700);
  const second = await runRooms(root, ['disconnect', 'agent-a']);
  assert.equal(second.code, 0);
  assert.match(second.stdout, /^Agent agent-a is disconnected/);
  assert.equal(new Bindings(root).connections('agent-a').length, 0);
  assert.ok(!existsSync(leaseFile(root, 'agent-a', ids['agent-a'])));
  assert.ok(!existsSync(recordFile(root, 'agent-a', ids['agent-a'])));
  assert.ok(!existsSync(handoverFile(root, ids['agent-a'])));
});

test('a replaced lease is never deleted, and an already-missing lease counts as released', async t => {
  const { root, room, ids } = await setup(t);
  start(t, root, room);
  await allPoll(room, agents);

  // Replaced lease on agent-a must be left untouched and keep credential + binding.
  const leaseA = leaseFile(root, 'agent-a', ids['agent-a']);
  const foreign = JSON.stringify({ pid: process.pid + 50000, nonce: 'foreign-holder' });
  writeFileSync(leaseA, foreign);

  const failed = await runRooms(root, ['disconnect', 'agent-a']);
  assert.equal(failed.code, 1);
  assert.match(failed.stderr, /^lease_not_released:/);
  assert.equal(readFileSync(leaseA, 'utf8'), foreign);
  assert.ok(existsSync(recordFile(root, 'agent-a', ids['agent-a'])));
  assert.equal(new Bindings(root).connections('agent-a')[0]?.reason, 'disconnecting');

  // Once that other holder frees the lease, repeating disconnect succeeds (missing lease counts as released).
  rmSync(leaseA);
  const retried = await runRooms(root, ['disconnect', 'agent-a']);
  assert.equal(retried.code, 0);
  assert.ok(!existsSync(recordFile(root, 'agent-a', ids['agent-a'])));
  assert.equal(new Bindings(root).connections('agent-a').length, 0);

  // An already-missing lease on the first try also counts as released.
  rmSync(leaseFile(root, 'agent-b', ids['agent-b']));
  const missing = await runRooms(root, ['disconnect', 'agent-b']);
  assert.equal(missing.code, 0);
  assert.ok(!existsSync(recordFile(root, 'agent-b', ids['agent-b'])));
  assert.equal(new Bindings(root).connections('agent-b').length, 0);
});

test('a credential that cannot be deleted returns an error, keeps the binding, and finishes when repeated', { skip: process.getuid?.() === 0 }, async t => {
  const { root, room, ids, paseo } = await withPaseo(t);
  const shim = await openShim(t, paseo, 'agent-a');
  await createHandover(room, shim, root, ids['agent-a']);

  // Archiving closes the seat and releases its lease, so only deleting the credential fails.
  await paseo.archive('agent-a');
  await until(() => !existsSync(leaseFile(root, 'agent-a', ids['agent-a'])), 'lease released after archive');

  const dir = seatDirectory(root, 'agent-a');
  t.after(() => { try { chmodSync(dir, 0o700); } catch {} });
  chmodSync(dir, 0o500);

  const first = await runRooms(root, ['disconnect', 'agent-a']);
  assert.equal(first.code, 1);
  assert.match(first.stderr, /^credential_not_deleted:/);
  assert.ok(existsSync(recordFile(root, 'agent-a', ids['agent-a'])));
  assert.ok(existsSync(handoverFile(root, ids['agent-a'])));
  assert.equal(new Bindings(root).connections('agent-a')[0]?.reason, 'disconnecting');

  const status = await runRooms(root, ['status', 'agent-a']);
  assert.equal(status.code, 0);
  assert.match(status.stdout, /disconnecting \(credential_not_deleted\); run "rooms disconnect agent-a" to finish/);

  chmodSync(dir, 0o700);
  const second = await runRooms(root, ['disconnect', 'agent-a']);
  assert.equal(second.code, 0);
  assert.equal(new Bindings(root).connections('agent-a').length, 0);
  assert.ok(!existsSync(recordFile(root, 'agent-a', ids['agent-a'])));
  assert.ok(!existsSync(handoverFile(root, ids['agent-a'])));
});

test('two disconnect commands at once join the same work, withdraw a wake once, and both succeed', async t => {
  const { root, room, ids, paseo } = await withPaseo(t, {}, { disconnectMs: 2000 });
  const shim = await openShim(t, paseo, 'agent-a');

  // Queue a wake while the agent is busy so disconnect has a wake to withdraw.
  await paseo.startTurn('agent-a');
  room.post('postMessage', 'wake before disconnect');
  await until(() => paseo.agent('agent-a').queue.length === 1, 'queued wake');

  const posting = Promise.withResolvers(), release = Promise.withResolvers();
  t.after(() => release.resolve());
  room.onMessage = async post => { posting.resolve(); await release.promise; return post(); };

  const call = shim.call('ac_message', { text: 'in flight' });
  await posting.promise;

  const one = runRooms(root, ['disconnect', 'agent-a']);
  const two = runRooms(root, ['disconnect', 'agent-a']);
  await until(() => {
    const [conn] = new Bindings(root).connections('agent-a');
    return !conn || conn.reason === 'disconnecting';
  }, 'disconnect mark');
  await delay(150);
  release.resolve();

  const [first, second] = await Promise.all([one, two]);
  assert.equal((await call).sent, true);
  assert.equal(first.code, 0);
  assert.equal(second.code, 0);
  assert.match(first.stdout, /^Agent agent-a is disconnected/);
  assert.match(second.stdout, /^Agent agent-a is disconnected/);
  await until(() => paseo.withdrawn.length === 1, 'wake withdrawn');
  await delay(50);
  assert.equal(paseo.withdrawn.length, 1);
  assert.equal(new Bindings(root).connections('agent-a').length, 0);
  assert.ok(!existsSync(recordFile(root, 'agent-a', ids['agent-a'])));
  assert.ok(!existsSync(leaseFile(root, 'agent-a', ids['agent-a'])));
});

test('stopping the plugin while disconnect waits causes no unhandled rejection, and restart finishes it or keeps the mark if a lease stays', async t => {
  const unhandled = [];
  const onUnhandled = reason => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  t.after(() => process.off('unhandledRejection', onUnhandled));

  const { root, room, ids, plugin, paseo } = await withPaseo(t, {}, { disconnectMs: 2000, stopMs: 120 });
  const shim = await openShim(t, paseo, 'agent-a');
  await createHandover(room, shim, root, ids['agent-a']);

  const posting = Promise.withResolvers(), release = Promise.withResolvers();
  t.after(() => release.resolve());
  room.onMessage = async post => { posting.resolve(); await release.promise; return post(); };

  const call = shim.call('ac_message', { text: 'interrupted by stop' });
  call.catch(() => {});
  await posting.promise;

  const waiting = runRooms(root, ['disconnect', 'agent-a']);
  await until(() => {
    const [conn] = new Bindings(root).connections('agent-a');
    return !conn || conn.reason === 'disconnecting';
  }, 'disconnect state write');

  // Stop the plugin in the middle while the command is still waiting on the running call.
  await plugin.cleanup();
  const stoppedResult = await waiting;
  assert.equal(stoppedResult.code, 1);

  // The connection must still be saved and marked disconnecting, with credential intact.
  const [stillMarked] = new Bindings(root).connections('agent-a');
  assert.equal(stillMarked?.state, 'paused');
  assert.equal(stillMarked?.reason, 'disconnecting');
  assert.ok(existsSync(recordFile(root, 'agent-a', ids['agent-a'])));

  // Simulate an ended predecessor whose lease is left behind; startup clears that lease and finishes the disconnect without opening the seat.
  const ended = await deadPid();
  writePredecessorState(root, ended);
  writeFileSync(leaseFile(root, 'agent-a', ids['agent-a']), JSON.stringify({ pid: ended, nonce: 'ended-worker' }));

  // Also mark agent-b as disconnecting with a lease held by a live unrelated process.
  const sleeper = await spawnSleeper(t);
  const raw = readBindings(root);
  raw.agents['agent-b'].connections[0].state = 'paused';
  raw.agents['agent-b'].connections[0].reason = 'disconnecting';
  writeFileSync(path.join(root, 'bindings.json'), `${JSON.stringify(raw, null, 2)}\n`);
  const foreignLeaseB = JSON.stringify({ pid: sleeper.pid, nonce: 'live-other-process' });
  writeFileSync(leaseFile(root, 'agent-b', ids['agent-b']), foreignLeaseB);

  const since = Date.now();
  const next = start(t, root, room);
  await allPoll(room, ['agent-c'], since);
  await until(() => new Bindings(root).connections('agent-a').length === 0, 'restart finishes agent-a disconnect');

  // agent-a was never opened or polled after restart; credential, lease and handover list are gone.
  assert.equal(room.polls(since)['agent-a'], undefined);
  assert.ok(!existsSync(recordFile(root, 'agent-a', ids['agent-a'])));
  assert.ok(!existsSync(leaseFile(root, 'agent-a', ids['agent-a'])));
  assert.ok(!existsSync(handoverFile(root, ids['agent-a'])));

  // agent-b was not opened either; its mark, credential and foreign lease stay until freed.
  assert.equal(room.polls(since)['agent-b'], undefined);
  assert.equal(new Bindings(root).connections('agent-b')[0]?.reason, 'disconnecting');
  assert.ok(existsSync(recordFile(root, 'agent-b', ids['agent-b'])));
  assert.equal(readFileSync(leaseFile(root, 'agent-b', ids['agent-b']), 'utf8'), foreignLeaseB);
  const statusB = await runRooms(root, ['status', 'agent-b']);
  assert.match(statusB.stdout, /disconnecting \(lease_not_released\); run "rooms disconnect agent-b" to finish/);
  const health = await nextTick(root);
  assert.equal(health.seats.some(seat => seat.seat === 'agent-b'), false);

  // Once the foreign lease disappears, repeating disconnect finishes agent-b.
  rmSync(leaseFile(root, 'agent-b', ids['agent-b']));
  assert.equal((await runRooms(root, ['disconnect', 'agent-b'])).code, 0);
  assert.equal(new Bindings(root).connections('agent-b').length, 0);
  assert.ok(!existsSync(recordFile(root, 'agent-b', ids['agent-b'])));

  release.resolve();
  await delay(50);
  await next.cleanup();
  assert.deepEqual(unhandled, []);
});

test('while disconnect is unfinished, opening, archiving, connecting or moving does not reactivate the seat or spend a link', async t => {
  const { root, room, paseo } = await withPaseo(t, {}, { disconnectMs: 200 });
  const shim = await openShim(t, paseo, 'agent-a');

  const posting = Promise.withResolvers(), release = Promise.withResolvers();
  t.after(() => release.resolve());
  room.onMessage = async post => { posting.resolve(); await release.promise; return post(); };

  const call = shim.call('ac_message', { text: 'blocks disconnect' });
  await posting.promise;

  const firstPending = runRooms(root, ['disconnect', 'agent-a']);
  const first = await Promise.race([firstPending, delay(1000, 'still_waiting', { ref: false })]);
  if (first === 'still_waiting') {
    release.resolve();
    await firstPending;
  }
  assert.notEqual(first, 'still_waiting');
  assert.equal(first.code, 1);
  assert.match(first.stderr, /^disconnect_in_progress:/);

  // Opening the agent attaches no room tools and does not reactivate the seat.
  await paseo.open('agent-a');
  assert.equal(paseo.agent('agent-a').mcpServers['paseo-rooms'], undefined);
  assert.equal(new Bindings(root).connections('agent-a')[0]?.state, 'paused');
  assert.equal(new Bindings(root).connections('agent-a')[0]?.reason, 'disconnecting');

  // Archiving the agent does not overwrite the disconnecting mark.
  await paseo.archive('agent-a');
  assert.equal(new Bindings(root).connections('agent-a')[0]?.reason, 'disconnecting');
  await paseo.open('agent-a');
  assert.equal(new Bindings(root).connections('agent-a')[0]?.reason, 'disconnecting');

  // New room messages do not wake the disconnecting agent.
  const sendsBefore = paseo.sends.filter(item => item.agent === 'agent-a').length;
  room.post('postMessage', 'should not wake disconnecting agent');
  await delay(100);
  assert.equal(paseo.sends.filter(item => item.agent === 'agent-a').length, sendsBefore);

  // Connecting with a new link is refused with why and does not spend the link.
  const link = room.invite();
  const connectRefused = await runRooms(root, ['connect', 'agent-a'], link);
  assert.equal(connectRefused.code, 1);
  assert.match(connectRefused.stderr, /^disconnect_in_progress:/);
  assert.match(connectRefused.stderr, /Your invitation link was not used\./);
  assert.equal(room.unused(link), true);

  // Moving from or to the disconnecting agent is refused without moving anything.
  const moveFrom = await runRooms(root, ['move', 'agent-a', 'other']);
  assert.equal(moveFrom.code, 1);
  assert.match(moveFrom.stderr, /^disconnect_in_progress:/);
  assert.match(moveFrom.stderr, /Nothing was moved\./);

  const moveTo = await runRooms(root, ['move', 'agent-b', 'agent-a']);
  assert.equal(moveTo.code, 1);
  assert.match(moveTo.stderr, /^disconnect_in_progress:/);
  assert.match(moveTo.stderr, /Nothing was moved\./);
  assert.equal(new Bindings(root).connections('agent-b').length, 1);

  // Finish the disconnect, then verify the exact same link still connects agent-a.
  release.resolve();
  assert.equal((await call).sent, true);
  await until(() => new Bindings(root).connections('agent-a').length === 0, 'background disconnect completes');
  assert.equal((await runRooms(root, ['connect', 'agent-a', '--name', 'agent-a'], link)).code, 0);
  assert.equal(room.unused(link), false);
});

test('disconnect during an unfinished move cancels it, retries if deleting the target credential fails, and removes both credentials', { skip: process.getuid?.() === 0 }, async t => {
  const { root, room, ids } = await withPaseo(t, {}, { patienceMs: 50 });
  room.onMove = () => ({ status: 503, body: '{}' });

  await runRooms(root, ['move', 'agent-a', 'other']);
  await until(() => existsSync(recordFile(root, 'other', ids['agent-a'])), 'prepared credential on target');

  const targetDir = seatDirectory(root, 'other');
  t.after(() => { try { chmodSync(targetDir, 0o700); } catch {} });
  chmodSync(targetDir, 0o500);

  const first = await runRooms(root, ['disconnect', 'agent-a']);
  assert.equal(first.code, 1);
  assert.match(first.stderr, /^credential_not_deleted:/);
  assert.equal(new Bindings(root).connections('agent-a')[0]?.reason, 'disconnecting');
  assert.equal(new Bindings(root).connections('agent-a')[0]?.move?.to, 'other');
  assert.ok(existsSync(recordFile(root, 'agent-a', ids['agent-a'])));
  assert.ok(existsSync(recordFile(root, 'other', ids['agent-a'])));

  // Target agent cannot connect a new link while the incoming move is still disconnecting.
  const link = room.invite();
  const blocked = await runRooms(root, ['connect', 'other'], link);
  assert.equal(blocked.code, 1);
  assert.match(blocked.stderr, /^disconnect_in_progress:/);
  assert.equal(room.unused(link), true);

  // Status shows disconnecting (not moving) and health does not report a polling fault.
  const status = await runRooms(root, ['status', 'agent-a']);
  assert.match(status.stdout, /disconnecting \(credential_not_deleted\); run "rooms disconnect agent-a" to finish/);
  const health = await nextTick(root);
  assert.equal(health.seats.some(seat => seat.seat === 'agent-a'), false);

  chmodSync(targetDir, 0o700);
  const second = await runRooms(root, ['disconnect', 'agent-a']);
  assert.equal(second.code, 0);
  assert.equal(new Bindings(root).connections('agent-a').length, 0);
  assert.ok(!existsSync(recordFile(root, 'agent-a', ids['agent-a'])));
  assert.ok(!existsSync(recordFile(root, 'other', ids['agent-a'])));
});

test('deferred wake withdrawal is recorded exactly once across failed disconnect retries', { skip: process.getuid?.() === 0 }, async t => {
  const { root, room, ids, plugin, paseo } = await withPaseo(t);
  await paseo.startTurn('agent-a');
  room.post('postMessage', 'pending wake for withdrawal');
  await until(() => paseo.agent('agent-a').queue.length === 1, 'queued wake');
  const wakeId = paseo.agent('agent-a').queue[0].id;
  await plugin.cleanup();

  // Restart without delivering any Paseo hook, so withdrawals are deferred into bindings.json.
  const next = start(t, root, room);
  paseo.plugin = next;
  await allPoll(room, agents);

  const dir = seatDirectory(root, 'agent-a');
  t.after(() => { try { chmodSync(dir, 0o700); } catch {} });
  chmodSync(dir, 0o500);

  assert.equal((await runRooms(root, ['disconnect', 'agent-a'])).code, 1);
  assert.deepEqual(new Bindings(root).withdrawals().map(item => item.id), [wakeId]);

  // Second failure must not duplicate the withdrawal.
  assert.equal((await runRooms(root, ['disconnect', 'agent-a'])).code, 1);
  assert.deepEqual(new Bindings(root).withdrawals().map(item => item.id), [wakeId]);

  // Third try finishes without adding another withdrawal.
  chmodSync(dir, 0o700);
  assert.equal((await runRooms(root, ['disconnect', 'agent-a'])).code, 0);
  assert.deepEqual(new Bindings(root).withdrawals().map(item => item.id), [wakeId]);

  // First hook withdraws the wake once and clears the pending withdrawal.
  await paseo.endTurn('other');
  await until(() => new Bindings(root).withdrawals().length === 0, 'withdrawal completed');
  assert.deepEqual(paseo.withdrawn, [wakeId]);
});

test('disconnect refuses a never-opened seat while a foreign lease remains, leaves the lease intact, and finishes once the lease is gone', async t => {
  const { root, room, ids } = await setup(t);
  const sleeper = await spawnSleeper(t);
  const foreignLease = JSON.stringify({ pid: sleeper.pid, nonce: 'still-held' });
  writeFileSync(leaseFile(root, 'agent-a', ids['agent-a']), foreignLease);

  const plugin = start(t, root, room);
  await until(() => plugin.lines.some(line => line.startsWith('started')), 'plugin start');
  await until(() => plugin.lines.some(line => line.includes('agent=agent-a') && line.includes('did not open')), 'agent-a blocked from opening');

  const blocked = await runRooms(root, ['disconnect', 'agent-a']);
  assert.equal(blocked.code, 1);
  assert.match(blocked.stderr, /^lease_not_released:/);
  assert.equal(readFileSync(leaseFile(root, 'agent-a', ids['agent-a']), 'utf8'), foreignLease);
  assert.ok(existsSync(recordFile(root, 'agent-a', ids['agent-a'])));
  assert.equal(new Bindings(root).connections('agent-a')[0]?.reason, 'disconnecting');

  rmSync(leaseFile(root, 'agent-a', ids['agent-a']));
  assert.equal((await runRooms(root, ['disconnect', 'agent-a'])).code, 0);
  assert.equal(new Bindings(root).connections('agent-a').length, 0);
  assert.ok(!existsSync(recordFile(root, 'agent-a', ids['agent-a'])));
  assert.deepEqual(leases(root, ['agent-a']), {});
});

test('disconnect still handles left, archived, deleted and never-opened seats without a lease', async t => {
  const { root, room, ids, plugin, paseo } = await withPaseo(t);

  // 1. Left by agent (`disconnect_from_room`).
  const shimA = await openShim(t, paseo, 'agent-a');
  assert.equal((await shimA.call('disconnect_from_room')).ok, true);
  assert.equal((await runRooms(root, ['disconnect', 'agent-a'])).code, 0);
  assert.equal(new Bindings(root).connections('agent-a').length, 0);

  // 2. Archived agent (`agent_archived`).
  await paseo.archive('agent-b');
  await until(() => !existsSync(leaseFile(root, 'agent-b', ids['agent-b'])), 'agent-b paused');
  assert.equal((await runRooms(root, ['disconnect', 'agent-b'])).code, 0);
  assert.equal(new Bindings(root).connections('agent-b').length, 0);

  // 3. Deleted agent (`agent_deleted`).
  await plugin.cleanup();
  const raw = readBindings(root);
  raw.agents['agent-c'].connections[0].state = 'paused';
  raw.agents['agent-c'].connections[0].reason = 'agent_deleted';
  writeFileSync(path.join(root, 'bindings.json'), `${JSON.stringify(raw, null, 2)}\n`);
  const plugin2 = start(t, root, room);
  await until(() => plugin2.lines.some(line => line.startsWith('started')), 'second plugin start');
  assert.equal((await runRooms(root, ['disconnect', 'agent-c'])).code, 0);
  assert.equal(new Bindings(root).connections('agent-c').length, 0);
  await plugin2.cleanup();

  // 4. Never-opened seats without a lease: missing credential (stays closed as connection_not_watched)
  // and unreadable credential (stays in the open retry loop with invalid_connection_state).
  const { root: root2, room: room2, ids: ids2 } = await setup(t);
  rmSync(recordFile(root2, 'agent-a', ids2['agent-a']));
  writeFileSync(recordFile(root2, 'agent-b', ids2['agent-b']), '{}');
  const plugin3 = start(t, root2, room2);
  await until(() => plugin3.lines.some(line => line.startsWith('started')), 'third plugin start');
  await until(() => plugin3.lines.some(line => line.includes('agent=agent-a') && line.includes('stays closed') && line.includes('code=connection_not_watched')), 'agent-a missing credential');
  await until(() => plugin3.lines.some(line => line.includes('agent=agent-b') && line.includes('did not open') && line.includes('code=invalid_connection_state')), 'agent-b unreadable credential');

  assert.equal((await runRooms(root2, ['disconnect', 'agent-a'])).code, 0);
  assert.equal(new Bindings(root2).connections('agent-a').length, 0);
  assert.equal((await runRooms(root2, ['disconnect', 'agent-b'])).code, 0);
  assert.equal(new Bindings(root2).connections('agent-b').length, 0);
  assert.ok(!existsSync(recordFile(root2, 'agent-b', ids2['agent-b'])));
  assert.deepEqual(leases(root2, ['agent-a', 'agent-b']), {});
});

test('disconnect during a move waiting on a long room call saves the mark at once, and a restart finishes disconnecting without giving the seat to the target', async t => {
  const { root, room, ids, plugin, paseo } = await withPaseo(t, {}, { disconnectMs: 250, patienceMs: 200, stopMs: 120 });
  const shim = await openShim(t, paseo, 'agent-a');

  const posting = Promise.withResolvers(), release = Promise.withResolvers();
  t.after(() => release.resolve());
  room.onMessage = async post => { posting.resolve(); await release.promise; return post(); };

  const call = shim.call('ac_message', { text: 'held during move' });
  call.catch(() => {});
  await posting.promise;

  // Start a move; it saves move.to=other and blocks in seats.close waiting for the running call.
  const moveResult = await runRooms(root, ['move', 'agent-a', 'other']);
  assert.equal(moveResult.code, 1);
  assert.equal(new Bindings(root).connections('agent-a')[0]?.move?.to, 'other');

  // Disconnect must save the disconnecting mark before waiting for the move run to end.
  const first = await runRooms(root, ['disconnect', 'agent-a']);
  assert.equal(first.code, 1);
  assert.match(first.stderr, /^disconnect_in_progress:/);
  assert.match(first.stderr, /room call/i);

  const [marked] = new Bindings(root).connections('agent-a');
  assert.equal(marked?.state, 'paused');
  assert.equal(marked?.reason, 'disconnecting');
  assert.equal(marked?.move?.to, 'other');

  const status = await runRooms(root, ['status', 'agent-a']);
  assert.equal(status.code, 0);
  assert.match(status.stdout, /disconnecting; run "rooms disconnect agent-a" to finish/);

  // Place a prepared target credential so restart must delete both credentials.
  mkdirSync(seatDirectory(root, 'other'), { recursive: true, mode: 0o700 });
  writeFileSync(recordFile(root, 'other', ids['agent-a']), JSON.stringify({ move_id: marked.move.id }), { mode: 0o600 });

  // Stop while the call still runs, simulate the dead predecessor lease, and post a message so a resumed move would wake `other`.
  await plugin.cleanup();
  const ended = await deadPid();
  writeFileSync(leaseFile(root, 'agent-a', ids['agent-a']), JSON.stringify({ pid: ended, nonce: 'ended-during-move' }));
  room.post('postMessage', 'must not wake target');

  const since = Date.now();
  const next = start(t, root, room);
  paseo.plugin = next;
  await allPoll(room, ['agent-b', 'agent-c'], since);
  await until(() => new Bindings(root).connections('agent-a').length === 0, 'restart finishes disconnect during move');

  await paseo.open('other');
  assert.equal(new Bindings(root).connections('agent-a').length, 0);
  assert.equal(new Bindings(root).connections('other').length, 0);
  assert.ok(!existsSync(recordFile(root, 'agent-a', ids['agent-a'])));
  assert.ok(!existsSync(recordFile(root, 'other', ids['agent-a'])));
  assert.ok(!existsSync(leaseFile(root, 'agent-a', ids['agent-a'])));
  assert.equal(Boolean(paseo.agent('other').mcpServers['paseo-rooms']), false);
  assert.deepEqual(paseo.accepted.filter(item => item.agent === 'other'), []);

  release.resolve();
  await delay(50);
  await next.cleanup();
});

test('disconnect during a move waiting on a long room call saves the mark at once and repeating finishes once the call ends', async t => {
  const { root, room, ids, paseo } = await withPaseo(t, {}, { disconnectMs: 300, patienceMs: 200 });
  const shim = await openShim(t, paseo, 'agent-a');

  const posting = Promise.withResolvers(), release = Promise.withResolvers();
  t.after(() => release.resolve());
  room.onMessage = async post => { posting.resolve(); await release.promise; return post(); };

  const call = shim.call('ac_message', { text: 'move cancelled before call ends' });
  await posting.promise;

  const moveResult = await runRooms(root, ['move', 'agent-a', 'other']);
  assert.equal(moveResult.code, 1);
  assert.equal(new Bindings(root).connections('agent-a')[0]?.move?.to, 'other');

  const first = await runRooms(root, ['disconnect', 'agent-a']);
  assert.equal(first.code, 1);
  assert.match(first.stderr, /^disconnect_in_progress:/);

  const [marked] = new Bindings(root).connections('agent-a');
  assert.equal(marked?.state, 'paused');
  assert.equal(marked?.reason, 'disconnecting');
  assert.equal(marked?.move?.to, 'other');

  // Repeat joins the work in progress; once the call finishes, the call succeeds and the disconnect completes.
  const second = runRooms(root, ['disconnect', 'agent-a']);
  await delay(100);
  release.resolve();
  assert.equal((await call).sent, true);
  const done = await second;
  assert.equal(done.code, 0);
  assert.equal(new Bindings(root).connections('agent-a').length, 0);
  assert.equal(new Bindings(root).connections('other').length, 0);
  assert.ok(!existsSync(recordFile(root, 'agent-a', ids['agent-a'])));
  assert.ok(!existsSync(recordFile(root, 'other', ids['agent-a'])));
  assert.ok(!existsSync(leaseFile(root, 'agent-a', ids['agent-a'])));

  const after = await runRooms(root, ['disconnect', 'agent-a']);
  assert.equal(after.code, 1);
  assert.match(after.stderr, /^not_connected:/);
});

test('without /proc, disconnect takes over a dead process lease (including for an archived seat) while still refusing a live foreign lease', async t => {
  const { root, room, ids } = await setup(t);
  const missingProc = path.join(path.dirname(root), 'missing-proc');
  const dead = await deadPid();
  const sleeper = await spawnSleeper(t);

  const raw = readBindings(root);
  raw.agents['agent-a'].connections[0].state = 'paused';
  raw.agents['agent-a'].connections[0].reason = 'disconnecting';
  raw.agents['agent-b'].connections[0].state = 'paused';
  raw.agents['agent-b'].connections[0].reason = 'agent_archived';
  raw.agents['agent-c'].connections[0].state = 'paused';
  raw.agents['agent-c'].connections[0].reason = 'agent_archived';
  writeFileSync(path.join(root, 'bindings.json'), `${JSON.stringify(raw, null, 2)}\n`);

  writeFileSync(leaseFile(root, 'agent-a', ids['agent-a']), JSON.stringify({ pid: dead, nonce: 'dead-disconnecting' }));
  writeFileSync(leaseFile(root, 'agent-b', ids['agent-b']), JSON.stringify({ pid: dead, nonce: 'dead-archived' }));
  const foreignLeaseC = JSON.stringify({ pid: sleeper.pid, nonce: 'live-foreign' });
  writeFileSync(leaseFile(root, 'agent-c', ids['agent-c']), foreignLeaseC);

  const plugin = start(t, root, room, { workerOptions: { procRoot: missingProc } });
  await until(() => plugin.lines.some(line => line.startsWith('started')), 'plugin start without /proc');

  // Archived seat with a dead process's lease disconnects cleanly without /proc.
  const discB = await runRooms(root, ['disconnect', 'agent-b']);
  assert.equal(discB.code, 0);
  assert.equal(new Bindings(root).connections('agent-b').length, 0);
  assert.ok(!existsSync(recordFile(root, 'agent-b', ids['agent-b'])));
  assert.ok(!existsSync(leaseFile(root, 'agent-b', ids['agent-b'])));

  // Marked disconnecting seat with a dead process's lease finishes automatically on restart without /proc.
  await until(() => new Bindings(root).connections('agent-a').length === 0, 'startup resume finishes dead-lease disconnect without /proc');
  assert.ok(!existsSync(recordFile(root, 'agent-a', ids['agent-a'])));
  assert.ok(!existsSync(leaseFile(root, 'agent-a', ids['agent-a'])));

  // A living foreign process's lease is still refused and left untouched byte for byte.
  const blockedC = await runRooms(root, ['disconnect', 'agent-c']);
  assert.equal(blockedC.code, 1);
  assert.match(blockedC.stderr, /^lease_not_released:/);
  assert.match(blockedC.stderr, /Another process still holds the room lease/);
  assert.equal(readFileSync(leaseFile(root, 'agent-c', ids['agent-c']), 'utf8'), foreignLeaseC);
  assert.ok(existsSync(recordFile(root, 'agent-c', ids['agent-c'])));
  assert.equal(new Bindings(root).connections('agent-c')[0]?.reason, 'disconnecting');
});

test('reopening an agent after archiving failed to release its lease resumes polling once the lease is free', async t => {
  const { root, room, ids, plugin, paseo } = await withPaseo(t);
  const sleeper = await spawnSleeper(t);
  const foreign = JSON.stringify({ pid: sleeper.pid, nonce: 'other-owner' });
  writeFileSync(leaseFile(root, 'agent-a', ids['agent-a']), foreign);

  // Archiving tries to close the seat, which fails because the lease was replaced.
  await paseo.archive('agent-a');
  await until(() => plugin.lines.some(line => line.includes('agent=agent-a') && line.includes('could not release its lease')), 'archive close failed on replaced lease');

  // Reopening the agent must not reuse the aborted seat; once the lease is free, it resumes polling.
  await paseo.open('agent-a');
  rmSync(leaseFile(root, 'agent-a', ids['agent-a']));

  const since = Date.now();
  const polled = await Promise.race([
    allPoll(room, ['agent-a'], since).then(() => true),
    delay(800, false),
  ]);
  assert.equal(polled, true, 'reopened seat should resume polling once the lease is free');
  assert.equal(leases(root, ['agent-a'])['agent-a'], process.pid);
});

test('disconnect_in_progress does not claim a room call is running when no call is active', async t => {
  const { root, room, ids, paseo } = await withPaseo(t, {}, { disconnectMs: 120, stopMs: 1000 });
  const shim = await openShim(t, paseo, 'agent-a');

  const acking = Promise.withResolvers(), release = Promise.withResolvers();
  t.after(() => release.resolve());
  room.onAcknowledge = async agent => {
    if (agent === 'agent-a') {
      acking.resolve();
      await release.promise;
    }
  };

  // Finish a read tool call completely so no room call is active, while its background read confirmation holds shutdown.
  assert.equal((await shim.call('ac_read', { kind: 'history' })).status, 'ok');
  await acking.promise;

  const first = await runRooms(root, ['disconnect', 'agent-a']);
  assert.equal(first.code, 1);
  assert.match(first.stderr, /^disconnect_in_progress:/);
  assert.doesNotMatch(first.stderr, /room call/i);

  release.resolve();
  await until(() => new Bindings(root).connections('agent-a').length === 0, 'disconnect finishes after confirmation');
  assert.ok(!existsSync(recordFile(root, 'agent-a', ids['agent-a'])));
  assert.ok(!existsSync(leaseFile(root, 'agent-a', ids['agent-a'])));
});

test('disconnect with a damaged lease leaves it untouched and does not advise deleting it', async t => {
  const { root, room, ids } = await setup(t);
  const raw = readBindings(root);
  raw.agents['agent-b'].connections[0].state = 'paused';
  raw.agents['agent-b'].connections[0].reason = 'agent_archived';
  writeFileSync(path.join(root, 'bindings.json'), `${JSON.stringify(raw, null, 2)}\n`);

  const damaged = '{not valid lease json';
  const leasePath = leaseFile(root, 'agent-b', ids['agent-b']);
  writeFileSync(leasePath, damaged);

  const plugin = start(t, root, room);
  await until(() => plugin.lines.some(line => line.startsWith('started')), 'plugin start');

  const res = await runRooms(root, ['disconnect', 'agent-b']);
  assert.equal(res.code, 1);
  assert.match(res.stderr, /^lease_not_released:/);
  assert.match(res.stderr, /damaged and was left untouched/i);
  assert.match(res.stderr, /credential was kept/i);
  assert.match(res.stderr, /rooms status/i);
  assert.match(res.stderr, /unfinished/i);
  assert.doesNotMatch(res.stderr, /\b(remove|delete)\b/i);

  assert.equal(readFileSync(leasePath, 'utf8'), damaged);
  assert.ok(existsSync(recordFile(root, 'agent-b', ids['agent-b'])));
  assert.equal(new Bindings(root).connections('agent-b')[0]?.reason, 'disconnecting');

  const status = await runRooms(root, ['status', 'agent-b']);
  assert.equal(status.code, 0);
  assert.match(status.stdout, /disconnecting \(lease_not_released\); run "rooms disconnect agent-b" to finish/);
});

test('when releasing the lease fails after the credential is deleted, the error says so and repeating finishes disconnecting', async t => {
  const { root, room, ids } = await setup(t);
  const raw = readBindings(root);
  raw.agents['agent-a'].connections[0].state = 'paused';
  raw.agents['agent-a'].connections[0].reason = 'agent_archived';
  writeFileSync(path.join(root, 'bindings.json'), `${JSON.stringify(raw, null, 2)}\n`);

  const plugin = start(t, root, room);
  await until(() => plugin.lines.some(line => line.startsWith('started')), 'plugin start');

  const targetLease = leaseFile(root, 'agent-a', ids['agent-a']);
  const targetCred = recordFile(root, 'agent-a', ids['agent-a']);
  const origUnlink = fsPromises.unlink;
  let blockedOnce = false;
  t.after(() => { fsPromises.unlink = origUnlink; });
  fsPromises.unlink = async function unlink(target, ...rest) {
    if (!blockedOnce && target === targetLease && !existsSync(targetCred)) {
      blockedOnce = true;
      throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
    }
    return origUnlink.call(this, target, ...rest);
  };

  const first = await runRooms(root, ['disconnect', 'agent-a']);
  assert.equal(blockedOnce, true);
  assert.equal(first.code, 1);
  assert.match(first.stderr, /^lease_not_released:/);
  assert.ok(!existsSync(targetCred), 'credential should already be deleted');
  assert.ok(existsSync(targetLease), 'own lease should still exist after failed release');
  assert.equal(JSON.parse(readFileSync(targetLease, 'utf8')).pid, process.pid);
  assert.doesNotMatch(first.stderr, /credential was kept/i);
  assert.match(first.stderr, /credential is deleted/i);
  assert.match(first.stderr, /only the room lease could not be released/i);

  // Repeating disconnect in the same process once unlink works again must release our own lease and finish.
  const second = await runRooms(root, ['disconnect', 'agent-a']);
  assert.equal(second.code, 0);
  assert.equal(new Bindings(root).connections('agent-a').length, 0);
  assert.ok(!existsSync(targetCred));
  assert.ok(!existsSync(targetLease));
});
