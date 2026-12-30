import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { seatDirectory } from '../server/storage.mjs';
import { VERSION } from '../server/version.mjs';
import { agents, allPoll, pluginHealthFile, SERVER_ID, setup, start } from '../test-support/plugin.mjs';
import { leases, until } from '../test-support/storage.mjs';

const noteFile = root => path.join(root, 'runtime', 'worker.json');
const leasePathFor = (root, agentId, connectionId) => path.join(seatDirectory(root, agentId), `${connectionId}.json.lease`);

function readProcStartTicks(pid) {
  const text = readFileSync(`/proc/${pid}/stat`, 'utf8');
  const close = text.lastIndexOf(') ');
  assert.ok(close >= 0, 'stat has process name delimiter');
  return text.slice(close + 2).trim().split(/\s+/)[19];
}

function readHostProcSelf() {
  return {
    start_ticks: readProcStartTicks('self'),
    boot_id: readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim(),
    pid_ns: readlinkSync('/proc/self/ns/pid'),
  };
}

/** Spawns a separate Node process that stays alive until the test ends, so its PID is live. */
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

function writeWorkerNote(root, fields) {
  const host = readHostProcSelf();
  const note = {
    schema: 1,
    start_ticks: '1',
    boot_id: host.boot_id,
    pid_ns: host.pid_ns,
    version: VERSION,
    started_at: '2026-12-26T01:00:00.000Z',
    ...fields,
  };
  writeFileSync(noteFile(root), `${JSON.stringify(note, null, 2)}\n`, { mode: 0o600 });
  return note;
}

function writeHealthFile(root, fields = {}) {
  const file = pluginHealthFile(root);
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const health = {
    schema: 1,
    producer: 'paseo-rooms',
    instance: SERVER_ID,
    version: VERSION,
    state: 'active',
    started_at: '2026-12-26T01:00:00.000Z',
    last_tick: '2026-12-26T01:01:00.000Z',
    tick_interval_s: 60,
    seats: [],
    ...fields,
  };
  writeFileSync(file, `${JSON.stringify(health, null, 2)}\n`, { mode: 0o600 });
  return health;
}

/** Builds a synthetic `/proc` tree whose `/proc/self/*` matches the current process. */
function createFakeProc(root) {
  const proc = path.join(path.dirname(root), 'fake-proc');
  const host = readHostProcSelf();
  mkdirSync(path.join(proc, 'self', 'ns'), { recursive: true, mode: 0o700 });
  mkdirSync(path.join(proc, 'sys', 'kernel', 'random'), { recursive: true, mode: 0o700 });
  writeFileSync(path.join(proc, 'self', 'stat'), readFileSync('/proc/self/stat', 'utf8'));
  writeFileSync(path.join(proc, 'sys', 'kernel', 'random', 'boot_id'), `${host.boot_id}\n`);
  symlinkSync(host.pid_ns, path.join(proc, 'self', 'ns', 'pid'));
  return proc;
}

/** Writes a synthetic `/proc/<pid>/stat` with the given state, start_ticks, and thread count inside `fakeProc`. */
function writeFakePidStat(fakeProc, pid, state, startTicks, threads = 1) {
  const selfStat = readFileSync('/proc/self/stat', 'utf8');
  const close = selfStat.lastIndexOf(') ');
  const fields = selfStat.slice(close + 2).trim().split(/\s+/);
  fields[0] = state;
  fields[17] = String(threads);
  fields[19] = startTicks;
  mkdirSync(path.join(fakeProc, String(pid)), { recursive: true, mode: 0o700 });
  writeFileSync(path.join(fakeProc, String(pid), 'stat'), `${pid} (node) ${fields.join(' ')}\n`);
}

test('clears predecessor leases when the old PID is given to another live program (also after an update), so the seat opens', async t => {
  const { root, room, ids } = await setup(t);
  const sleeper = await spawnSleeper(t);
  const leaseFile = leasePathFor(root, 'agent-a', ids['agent-a']);

  // 1. Same version: old PID now belongs to a live unrelated program (different start_ticks).
  const prevStartedAt = '2026-12-26T01:00:00.000Z';
  writeWorkerNote(root, { pid: sleeper.pid, start_ticks: '1', started_at: prevStartedAt });
  writeHealthFile(root, { started_at: prevStartedAt });
  writeFileSync(leaseFile, JSON.stringify({ pid: sleeper.pid, nonce: 'reused-pid' }));

  const since1 = Date.now();
  const plugin1 = start(t, root, room);
  await allPoll(room, agents, since1);
  assert.equal(leases(root, ['agent-a'])['agent-a'], process.pid);
  await plugin1.cleanup();

  // 2. After an update: old note and old health.json share the earlier version (not the new plugin's VERSION).
  const oldVersion = '0.4.0';
  const prevUpdateStart = '2026-12-26T01:02:00.000Z';
  writeWorkerNote(root, { pid: sleeper.pid, start_ticks: '1', version: oldVersion, started_at: prevUpdateStart });
  writeHealthFile(root, { version: oldVersion, started_at: prevUpdateStart });
  writeFileSync(leaseFile, JSON.stringify({ pid: sleeper.pid, nonce: 'reused-after-update' }));

  const since2 = Date.now();
  const plugin2 = start(t, root, room);
  await allPoll(room, agents, since2);
  assert.equal(leases(root, ['agent-a'])['agent-a'], process.pid);
  await plugin2.cleanup();

  // 3. Uncollected ended process (state Z or X with matching start_ticks): counts as ended and clears its lease.
  const fakeProc = createFakeProc(root);
  const sleeperTicks = readProcStartTicks(sleeper.pid);
  for (const state of ['Z', 'X']) {
    writeFakePidStat(fakeProc, sleeper.pid, state, sleeperTicks);
    const zombieStart = `2026-12-26T01:0${state === 'Z' ? 3 : 4}:00.000Z`;
    writeWorkerNote(root, { pid: sleeper.pid, start_ticks: sleeperTicks, started_at: zombieStart });
    writeHealthFile(root, { started_at: zombieStart });
    writeFileSync(leaseFile, JSON.stringify({ pid: sleeper.pid, nonce: `state-${state}` }));

    const sinceState = Date.now();
    const pluginState = start(t, root, room, { workerOptions: { procRoot: fakeProc } });
    await allPoll(room, agents, sinceState);
    assert.equal(leases(root, ['agent-a'])['agent-a'], process.pid, `state ${state} clears predecessor lease`);
    await pluginState.cleanup();
  }
});

test('clears predecessor leases after a reboot (different boot_id) and when health.json is absent for the same version', async t => {
  const { root, room, ids } = await setup(t);
  const sleeper = await spawnSleeper(t);
  const leaseFile = leasePathFor(root, 'agent-a', ids['agent-a']);

  // 1. Different boot_id: even if the same PID and start_ticks exist on the new boot, predecessor ended.
  const bootStart = '2026-12-26T01:05:00.000Z';
  writeWorkerNote(root, {
    pid: sleeper.pid,
    start_ticks: readProcStartTicks(sleeper.pid),
    boot_id: '00000000-0000-4000-8000-000000000000',
    started_at: bootStart,
  });
  writeHealthFile(root, { started_at: bootStart });
  writeFileSync(leaseFile, JSON.stringify({ pid: sleeper.pid, nonce: 'before-reboot' }));

  const since1 = Date.now();
  const afterReboot = start(t, root, room);
  await allPoll(room, agents, since1);
  assert.equal(leases(root, ['agent-a'])['agent-a'], process.pid);
  await afterReboot.cleanup();

  // 2. Missing health.json with matching installed version: predecessor leases are still cleared.
  rmSync(pluginHealthFile(root), { force: true });
  writeWorkerNote(root, { pid: sleeper.pid, start_ticks: '1', version: VERSION, started_at: '2026-12-26T01:10:00.000Z' });
  writeFileSync(leaseFile, JSON.stringify({ pid: sleeper.pid, nonce: 'no-health-yet' }));

  const since2 = Date.now();
  const withoutHealth = start(t, root, room);
  await allPoll(room, agents, since2);
  assert.equal(leases(root, ['agent-a'])['agent-a'], process.pid);
  await withoutHealth.cleanup();
});

test('clears predecessor leases without a seat while leaving malformed, symlinked, and foreign-PID leases untouched', async t => {
  const { root, room } = await setup(t);
  const predecessor = await spawnSleeper(t);
  const foreign = await spawnSleeper(t);
  const prevStartedAt = '2026-12-26T01:15:00.000Z';

  // 1. Lease whose credential file is gone inside an existing seat folder.
  const goneCredLease = path.join(seatDirectory(root, 'agent-a'), '00000000-0000-4000-8000-0000000000aa.json.lease');
  writeFileSync(goneCredLease, JSON.stringify({ pid: predecessor.pid, nonce: 'gone-cred' }));

  // 2. Lease inside an orphan seat folder that is not in bindings.json at all.
  const orphanDir = path.join(root, 'seats', 'orphan-removed-seat');
  mkdirSync(orphanDir, { mode: 0o700 });
  const orphanSeatLease = path.join(orphanDir, '00000000-0000-4000-8000-0000000000bb.json.lease');
  writeFileSync(orphanSeatLease, JSON.stringify({ pid: predecessor.pid, nonce: 'gone-seat' }));

  // 3. Leases that must stay untouched: foreign PID, malformed lease, and symlinked lease.
  const foreignLease = path.join(orphanDir, '00000000-0000-4000-8000-0000000000cc.json.lease');
  const foreignContent = JSON.stringify({ pid: foreign.pid, nonce: 'other-proc' });
  writeFileSync(foreignLease, foreignContent);

  const malformedLease = path.join(orphanDir, '00000000-0000-4000-8000-0000000000dd.json.lease');
  const malformedContent = JSON.stringify({ pid: predecessor.pid });
  writeFileSync(malformedLease, malformedContent);

  const sentinel = path.join(path.dirname(root), 'lease-target.json');
  const sentinelContent = JSON.stringify({ pid: predecessor.pid, nonce: 'outside' });
  writeFileSync(sentinel, sentinelContent);
  const linkLease = path.join(orphanDir, '00000000-0000-4000-8000-0000000000ee.json.lease');
  symlinkSync(sentinel, linkLease);

  writeWorkerNote(root, { pid: predecessor.pid, start_ticks: '1', started_at: prevStartedAt });
  writeHealthFile(root, { started_at: prevStartedAt });

  const since = Date.now();
  const plugin = start(t, root, room);
  await allPoll(room, agents, since);

  assert.equal(existsSync(goneCredLease), false, 'lease without credential is removed');
  assert.equal(existsSync(orphanSeatLease), false, 'lease in orphan seat folder is removed');
  assert.equal(readFileSync(foreignLease, 'utf8'), foreignContent, 'foreign PID lease stays untouched');
  assert.equal(readFileSync(malformedLease, 'utf8'), malformedContent, 'malformed lease stays untouched');
  assert.equal(existsSync(linkLease), true, 'symlink lease stays untouched');
  assert.equal(readFileSync(sentinel, 'utf8'), sentinelContent, 'symlink target stays untouched');
  await plugin.cleanup();
});

test('leaves predecessor leases untouched when the old process runs, /proc is unreadable, pid_ns differs, or the note names this same process', async t => {
  const { root, room, ids } = await setup(t);
  const sleeper = await spawnSleeper(t);
  const host = readHostProcSelf();
  const prevStartedAt = '2026-12-26T01:20:00.000Z';
  const leaseFile = leasePathFor(root, 'agent-a', ids['agent-a']);
  const leaseContent = JSON.stringify({ pid: sleeper.pid, nonce: 'guarded' });
  writeFileSync(leaseFile, leaseContent);

  // 1. Old process still runs (matching start_ticks): refused to start, lease untouched.
  writeWorkerNote(root, { pid: sleeper.pid, start_ticks: readProcStartTicks(sleeper.pid), started_at: prevStartedAt });
  writeHealthFile(root, { started_at: prevStartedAt });
  assert.throws(() => start(t, root, room), { code: 'worker_still_running' });
  assert.equal(readFileSync(leaseFile, 'utf8'), leaseContent);

  // 2. /proc itself is unreadable: old note is deleted, plugin starts as before, lease untouched.
  writeWorkerNote(root, { pid: sleeper.pid, start_ticks: '1', started_at: prevStartedAt });
  writeHealthFile(root, { started_at: prevStartedAt });
  const sinceNoProc = Date.now();
  const noProc = start(t, root, room, { workerOptions: { procRoot: path.join(path.dirname(root), 'no-proc') } });
  await allPoll(room, ['agent-b', 'agent-c'], sinceNoProc);
  await until(() => noProc.lines.some(line => line.includes('agent-a') && line.includes('code=connection_in_use')), 'agent-a blocked without /proc');
  assert.equal(existsSync(noteFile(root)), false);
  assert.equal(readFileSync(leaseFile, 'utf8'), leaseContent);
  await noProc.cleanup();

  // 3. /proc/<pid>/stat cannot be read (EISDIR) while /proc/self/* is readable: plugin starts, lease untouched.
  const fakeProc = createFakeProc(root);
  mkdirSync(path.join(fakeProc, String(sleeper.pid), 'stat'), { recursive: true, mode: 0o700 });
  writeWorkerNote(root, { pid: sleeper.pid, start_ticks: '1', started_at: prevStartedAt });
  writeHealthFile(root, { started_at: prevStartedAt });
  const sinceUnreadable = Date.now();
  const unreadablePid = start(t, root, room, { workerOptions: { procRoot: fakeProc } });
  await allPoll(room, ['agent-b', 'agent-c'], sinceUnreadable);
  await until(() => unreadablePid.lines.some(line => line.includes('agent-a') && line.includes('code=connection_in_use')), 'agent-a still blocked by lease');
  assert.equal(readFileSync(leaseFile, 'utf8'), leaseContent);
  await unreadablePid.cleanup();

  // 4. Different pid_ns: cannot judge whether predecessor ended, lease untouched.
  writeWorkerNote(root, { pid: sleeper.pid, start_ticks: '1', pid_ns: 'pid:[9999999999]', started_at: prevStartedAt });
  writeHealthFile(root, { started_at: prevStartedAt });
  const sinceNs = Date.now();
  const otherNs = start(t, root, room);
  await allPoll(room, ['agent-b', 'agent-c'], sinceNs);
  await until(() => otherNs.lines.some(line => line.includes('agent-a') && line.includes('code=connection_in_use')), 'agent-a still blocked across pid_ns');
  assert.equal(readFileSync(leaseFile, 'utf8'), leaseContent);
  await otherNs.cleanup();

  // 5. Same process in worker.json: neither refused nor treated as ended, so its own orphan lease stays untouched.
  const selfOrphan = path.join(seatDirectory(root, 'agent-a'), '00000000-0000-4000-8000-0000000000ff.json.lease');
  const selfOrphanContent = JSON.stringify({ pid: process.pid, nonce: 'same-process' });
  writeFileSync(selfOrphan, selfOrphanContent);
  writeWorkerNote(root, { pid: process.pid, start_ticks: host.start_ticks, started_at: prevStartedAt });
  writeHealthFile(root, { started_at: prevStartedAt });
  const sinceSelf = Date.now();
  const sameProc = start(t, root, room);
  await allPoll(room, ['agent-b', 'agent-c'], sinceSelf);
  assert.equal(readFileSync(selfOrphan, 'utf8'), selfOrphanContent, 'same-process lease is untouched');
  await sameProc.cleanup();
  rmSync(selfOrphan, { force: true });

  // 6. With matching pid_ns and readable /proc, the ended predecessor's lease is cleared and agent-a opens.
  writeWorkerNote(root, { pid: sleeper.pid, start_ticks: '1', started_at: prevStartedAt });
  writeHealthFile(root, { started_at: prevStartedAt });
  const sinceRecovered = Date.now();
  const recovered = start(t, root, room);
  await allPoll(room, agents, sinceRecovered);
  assert.equal(leases(root, ['agent-a'])['agent-a'], process.pid);
  await recovered.cleanup();
});

test('logs the count of removed predecessor leases only when at least one lease was cleared', async t => {
  const { root, room, ids } = await setup(t);
  const sleeper = await spawnSleeper(t);
  const leaseA = leasePathFor(root, 'agent-a', ids['agent-a']);
  const leaseB = leasePathFor(root, 'agent-b', ids['agent-b']);

  // 1. Ended predecessor with 0 leases on disk: no cleared-leases log line.
  const startZero = '2026-12-26T02:10:00.000Z';
  writeWorkerNote(root, { pid: sleeper.pid, start_ticks: '1', started_at: startZero });
  writeHealthFile(root, { started_at: startZero });
  const pluginZero = start(t, root, room);
  await allPoll(room, agents);
  assert.equal(pluginZero.lines.filter(line => line.includes('stale predecessor')).length, 0, 'no log line when 0 leases removed');
  await pluginZero.cleanup();

  // 2. Ended predecessor with 2 leases on disk: logs exact count once.
  const startTwo = '2026-12-26T02:11:00.000Z';
  writeWorkerNote(root, { pid: sleeper.pid, start_ticks: '1', started_at: startTwo });
  writeHealthFile(root, { started_at: startTwo });
  writeFileSync(leaseA, JSON.stringify({ pid: sleeper.pid, nonce: 'clear-a' }));
  writeFileSync(leaseB, JSON.stringify({ pid: sleeper.pid, nonce: 'clear-b' }));
  const sinceTwo = Date.now();
  const pluginTwo = start(t, root, room);
  await allPoll(room, agents, sinceTwo);
  const clearedLogs = pluginTwo.lines.filter(line => line.includes('cleared 2 stale predecessor leases'));
  assert.equal(clearedLogs.length, 1, 'logs exact count when predecessor leases are cleared');
  assert.equal(leases(root, ['agent-a'])['agent-a'], process.pid);
  assert.equal(leases(root, ['agent-b'])['agent-b'], process.pid);
  await pluginTwo.cleanup();
});

test('leaves predecessor leases untouched when the note does not match health.json or its version', async t => {
  const { root, room, ids } = await setup(t);
  const sleeper = await spawnSleeper(t);
  const leaseFile = leasePathFor(root, 'agent-a', ids['agent-a']);
  const leaseContent = JSON.stringify({ pid: sleeper.pid, nonce: 'guarded-version' });
  writeFileSync(leaseFile, leaseContent);

  const expectUntouched = async label => {
    const since = Date.now();
    const plugin = start(t, root, room);
    await allPoll(room, ['agent-b', 'agent-c'], since);
    await until(() => plugin.lines.some(line => line.includes('agent-a') && line.includes('code=connection_in_use')), label);
    assert.equal(readFileSync(leaseFile, 'utf8'), leaseContent, label);
    await plugin.cleanup();
  };

  // 1. Version differs from health.json.
  writeWorkerNote(root, { pid: sleeper.pid, start_ticks: '1', version: '0.3.0', started_at: '2026-12-26T01:30:00.000Z' });
  writeHealthFile(root, { version: VERSION, started_at: '2026-12-26T01:30:00.000Z' });
  await expectUntouched('version differs from health.json');

  // 2. Start time differs from health.json.
  writeWorkerNote(root, { pid: sleeper.pid, start_ticks: '1', version: VERSION, started_at: '2026-12-26T01:31:00.000Z' });
  writeHealthFile(root, { version: VERSION, started_at: '2026-12-26T01:30:00.000Z' });
  await expectUntouched('started_at differs from health.json');

  // 3. health.json is damaged.
  writeWorkerNote(root, { pid: sleeper.pid, start_ticks: '1', version: VERSION, started_at: '2026-12-26T01:30:00.000Z' });
  writeFileSync(pluginHealthFile(root), '{');
  await expectUntouched('health.json is damaged');

  // 4. health.json is missing and note version differs from installed version.
  rmSync(pluginHealthFile(root), { force: true });
  writeWorkerNote(root, { pid: sleeper.pid, start_ticks: '1', version: '0.3.0', started_at: '2026-12-26T01:30:00.000Z' });
  await expectUntouched('health.json missing with different version');

  // 5. Once worker.json and health.json agree, the ended predecessor's lease is cleared and agent-a opens.
  writeWorkerNote(root, { pid: sleeper.pid, start_ticks: '1', version: VERSION, started_at: '2026-12-26T01:35:00.000Z' });
  writeHealthFile(root, { version: VERSION, started_at: '2026-12-26T01:35:00.000Z' });
  const sinceRecovered = Date.now();
  const recovered = start(t, root, room);
  await allPoll(room, agents, sinceRecovered);
  assert.equal(leases(root, ['agent-a'])['agent-a'], process.pid);
  await recovered.cleanup();
});
