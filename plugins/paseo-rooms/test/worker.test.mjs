import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { ROOT_OVERRIDE } from '../server/incidents.mjs';
import { seatDirectory } from '../server/storage.mjs';
import { VERSION } from '../server/version.mjs';
import { agents, allPoll, incidents, paseoHome, pluginHealthFile, readHealth, SERVER_ID, setup, start } from '../test-support/plugin.mjs';
import { leases, recordFile, until } from '../test-support/storage.mjs';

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

/** Captures every file in `runtime/` and its contents so a refused start can be proved to touch nothing. */
function snapshotRuntime(root) {
  const dir = path.join(root, 'runtime');
  return Object.fromEntries(readdirSync(dir).sort().map(name => {
    const file = path.join(dir, name);
    const info = statSync(file, { throwIfNoEntry: false });
    return [name, info?.isFile() ? readFileSync(file, 'utf8') : null];
  }));
}

/** Builds a synthetic `/proc` tree whose `/proc/self/*` matches this process, plus one target PID stat entry. */
function createFakeProcWithPid(root, pid, state, startTicks, threads = 1) {
  const proc = path.join(path.dirname(root), `fake-proc-${state}-${threads}`);
  const host = readHostProcSelf();
  const selfStat = readFileSync('/proc/self/stat', 'utf8');
  const close = selfStat.lastIndexOf(') ');
  const fields = selfStat.slice(close + 2).trim().split(/\s+/);
  fields[0] = state;
  fields[17] = String(threads);
  fields[19] = startTicks;
  mkdirSync(path.join(proc, 'self', 'ns'), { recursive: true, mode: 0o700 });
  mkdirSync(path.join(proc, 'sys', 'kernel', 'random'), { recursive: true, mode: 0o700 });
  mkdirSync(path.join(proc, String(pid)), { recursive: true, mode: 0o700 });
  writeFileSync(path.join(proc, 'self', 'stat'), selfStat);
  writeFileSync(path.join(proc, 'sys', 'kernel', 'random', 'boot_id'), `${host.boot_id}\n`);
  rmSync(path.join(proc, 'self', 'ns', 'pid'), { force: true });
  symlinkSync(host.pid_ns, path.join(proc, 'self', 'ns', 'pid'));
  writeFileSync(path.join(proc, String(pid), 'stat'), `${pid} (node) ${fields.join(' ')}\n`);
  return proc;
}

/** Spawns a separate Node process that stays alive until killed. */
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

/** Spawns a separate Node process that runs `createPlugin` on `root` and prints READY once registered. */
async function spawnPluginChild(t, root) {
  const pluginUrl = new URL('../server/plugin.mjs', import.meta.url).href;
  const storageSupportUrl = new URL('../test-support/storage.mjs', import.meta.url).href;
  const script = `
    import { createPlugin } from ${JSON.stringify(pluginUrl)};
    import { connectorSource, shimSource, commandSource } from ${JSON.stringify(storageSupportUrl)};
    const contribute = createPlugin({
      cabinetHome: ${JSON.stringify(path.dirname(root))},
      connectorSource, shimSource, commandSource,
      env: {
        PASEO_ROOMS_HOME: ${JSON.stringify(root)},
        PASEO_HOME: ${JSON.stringify(paseoHome(root))},
        ${JSON.stringify(ROOT_OVERRIDE)}: ${JSON.stringify(incidents(root))},
      },
      log: () => {},
      seatOptions: { fetchFn: () => new Promise(() => {}) },
    });
    contribute({ addHook() {} });
    console.log('READY');
    setInterval(() => {}, 60000);
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
      await once(child, 'exit').catch(() => {});
    }
  });
  let out = '', err = '';
  child.stderr.on('data', chunk => { err += chunk.toString('utf8'); });
  await new Promise((resolve, reject) => {
    child.stdout.on('data', chunk => {
      out += chunk.toString('utf8');
      if (out.includes('READY')) resolve();
    });
    child.once('exit', (code, signal) => reject(new Error(`child exited early code=${code} signal=${signal} stderr=${err}`)));
  });
  return child;
}

test('writes runtime/worker.json before the first seat opens, with mode 0600 and the same started_at as health.json', async t => {
  const { root, room, ids } = await setup(t);
  // Break one seat record and inspect immediately after start(), before any seat has opened.
  const broken = recordFile(root, 'agent-b', ids['agent-b']), saved = readFileSync(broken);
  writeFileSync(broken, '{');
  room.requests.length = 0;

  const { cleanup } = start(t, root, room);
  assert.equal(existsSync(noteFile(root)), true, 'worker.json exists immediately on start, before seats open');
  assert.deepEqual(leases(root, agents), {}, 'no seat lease exists yet when worker.json is written');
  assert.equal(statSync(noteFile(root)).mode & 0o777, 0o600);

  const note = JSON.parse(readFileSync(noteFile(root), 'utf8'));
  const expected = readHostProcSelf();
  assert.deepEqual(Object.keys(note).sort(), ['boot_id', 'pid', 'pid_ns', 'schema', 'start_ticks', 'started_at', 'version']);
  assert.equal(note.schema, 1);
  assert.equal(note.pid, process.pid);
  assert.equal(note.start_ticks, expected.start_ticks);
  assert.equal(note.boot_id, expected.boot_id);
  assert.equal(note.pid_ns, expected.pid_ns);
  assert.equal(note.version, VERSION);
  assert.match(note.started_at, /^20\d\d-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);

  writeFileSync(broken, saved);
  await allPoll(room, agents);
  await until(() => existsSync(pluginHealthFile(root)), 'the health file');
  const health = readHealth(root);
  assert.equal(health.started_at, note.started_at, 'worker.json and health.json share the exact same start time');
  await cleanup();
});

test('keeps runtime/worker.json after a normal stop and after a SIGKILL', async t => {
  const { root, room } = await setup(t);
  const first = start(t, root, room);
  await allPoll(room, agents);
  const beforeStop = readFileSync(noteFile(root), 'utf8');
  await first.cleanup();
  assert.equal(existsSync(noteFile(root)), true, 'worker.json stays after normal stop');
  assert.equal(readFileSync(noteFile(root), 'utf8'), beforeStop);

  // Real child process on its own storage, killed with SIGKILL: its worker.json remains on disk.
  const { root: childRoot, room: childRoom } = await setup(t);
  const child = await spawnPluginChild(t, childRoot);
  await until(() => existsSync(noteFile(childRoot)) && JSON.parse(readFileSync(noteFile(childRoot), 'utf8')).pid === child.pid, 'child worker note');
  const killedNote = JSON.parse(readFileSync(noteFile(childRoot), 'utf8'));
  assert.equal(killedNote.pid, child.pid);
  assert.equal(killedNote.start_ticks, readProcStartTicks(child.pid));

  child.kill('SIGKILL');
  await once(child, 'exit');
  assert.equal(existsSync(noteFile(childRoot)), true, 'worker.json stays after SIGKILL');
  assert.deepEqual(JSON.parse(readFileSync(noteFile(childRoot), 'utf8')), killedNote);

  // After the killed process is gone, the next plugin starts cleanly and replaces the note.
  const next = start(t, childRoot, childRoom);
  await allPoll(childRoom, agents);
  assert.equal(JSON.parse(readFileSync(noteFile(childRoot), 'utf8')).pid, process.pid);
  await next.cleanup();
});

test('refuses to start when runtime/worker.json cannot be written, leaving old note, health.json, leases, and tool files unchanged', async t => {
  const { root, room, ids } = await setup(t);
  // Start and stop once so runtime/ holds tool files, connector, rooms.mjs, owner.json, worker.json, and health.json.
  const initial = start(t, root, room);
  await allPoll(room, agents);
  await until(() => existsSync(pluginHealthFile(root)), 'initial health file');
  await initial.cleanup();

  // Add an old shim file (as from an earlier version) and a leftover lease to prove nothing is touched on refusal.
  const runtimeDir = path.join(root, 'runtime');
  const oldShim = path.join(runtimeDir, `shim-${'a'.repeat(64)}.mjs`);
  writeFileSync(oldShim, '// old shim\n', { mode: 0o600 });
  const leaseFile = leasePathFor(root, 'agent-a', ids['agent-a']);
  const leaseContent = JSON.stringify({ pid: 2 ** 22 + 1, nonce: 'kept' });
  writeFileSync(leaseFile, leaseContent);

  const healthBefore = readFileSync(pluginHealthFile(root), 'utf8');
  const noteBefore = readFileSync(noteFile(root), 'utf8');
  const runtimeBefore = snapshotRuntime(root);

  t.after(() => { try { chmodSync(runtimeDir, 0o700); } catch {} });

  // 1. Read-only runtime folder: throws clear message naming file + system error, touches nothing.
  chmodSync(runtimeDir, 0o500);
  try {
    assert.throws(
      () => start(t, root, room),
      error => error.code === 'worker_note_unwritable'
        && error.message.startsWith('worker_note_unwritable: Cannot write runtime/worker.json (')
        && error.message.includes('EACCES')
        && error.message.endsWith('Repair that, then start Paseo Rooms again.'),
    );
    assert.equal(readFileSync(noteFile(root), 'utf8'), noteBefore);
    assert.equal(readFileSync(pluginHealthFile(root), 'utf8'), healthBefore);
    assert.equal(readFileSync(leaseFile, 'utf8'), leaseContent);
    assert.deepEqual(snapshotRuntime(root), runtimeBefore);
  } finally {
    chmodSync(runtimeDir, 0o700);
  }

  // 2. Symlink at runtime/worker.json: refused without touching the target, health.json, leases, or tool files.
  const target = path.join(path.dirname(root), 'do-not-touch.txt');
  writeFileSync(target, 'untouched');
  rmSync(noteFile(root), { force: true });
  symlinkSync(target, noteFile(root));
  assert.throws(
    () => start(t, root, room),
    error => error.code === 'worker_note_unwritable'
      && error.message === 'worker_note_unwritable: Cannot write runtime/worker.json (not a regular file). Repair that, then start Paseo Rooms again.',
  );
  assert.equal(readFileSync(target, 'utf8'), 'untouched');
  assert.equal(readFileSync(pluginHealthFile(root), 'utf8'), healthBefore);
  assert.equal(readFileSync(leaseFile, 'utf8'), leaseContent);
  assert.equal(readFileSync(oldShim, 'utf8'), '// old shim\n');
  assert.equal(existsSync(path.join(runtimeDir, 'start-error.json')), false, 'no extra start-error file is written');
  rmSync(noteFile(root));

  // 3. Directory at runtime/worker.json: refused with same fixed message, leaves everything unchanged.
  mkdirSync(noteFile(root), { mode: 0o700 });
  assert.throws(
    () => start(t, root, room),
    error => error.code === 'worker_note_unwritable'
      && error.message === 'worker_note_unwritable: Cannot write runtime/worker.json (not a regular file). Repair that, then start Paseo Rooms again.',
  );
  assert.equal(readFileSync(pluginHealthFile(root), 'utf8'), healthBefore);
  assert.equal(readFileSync(leaseFile, 'utf8'), leaseContent);
  assert.equal(readFileSync(oldShim, 'utf8'), '// old shim\n');
  rmSync(noteFile(root), { recursive: true, force: true });
});

test('refuses to start when a real earlier process still runs (without checking health.json) and leaves all files unchanged', async t => {
  const { root, room, ids } = await setup(t);
  const initial = start(t, root, room);
  await allPoll(room, agents);
  await until(() => existsSync(pluginHealthFile(root)), 'initial health file');
  await initial.cleanup();

  // Plant a real second live process in worker.json, with a DIFFERENT health.json (simulating start before first health report).
  const sleeper = await spawnSleeper(t);
  const host = readHostProcSelf();
  const childNote = {
    schema: 1,
    pid: sleeper.pid,
    start_ticks: readProcStartTicks(sleeper.pid),
    boot_id: host.boot_id,
    pid_ns: host.pid_ns,
    version: '0.3.0',
    started_at: '2026-12-26T02:00:00.000Z',
  };
  writeFileSync(noteFile(root), `${JSON.stringify(childNote, null, 2)}\n`, { mode: 0o600 });

  const oldShim = path.join(root, 'runtime', `shim-${'b'.repeat(64)}.mjs`);
  writeFileSync(oldShim, '// active shim\n', { mode: 0o600 });
  const leaseFile = leasePathFor(root, 'agent-a', ids['agent-a']);
  const leaseContent = JSON.stringify({ pid: sleeper.pid, nonce: 'held-by-old' });
  writeFileSync(leaseFile, leaseContent);

  const noteBefore = readFileSync(noteFile(root), 'utf8');
  const healthBefore = readFileSync(pluginHealthFile(root), 'utf8');
  const runtimeBefore = snapshotRuntime(root);

  assert.throws(
    () => start(t, root, room),
    error => error.code === 'worker_still_running'
      && error.message === `worker_still_running: The earlier Paseo Rooms process (PID ${sleeper.pid}) is still running. Wait until it has ended, then start Paseo Rooms again. If it does not end, restart the computer.`,
  );
  assert.equal(readFileSync(noteFile(root), 'utf8'), noteBefore, 'old note unchanged');
  assert.equal(readFileSync(pluginHealthFile(root), 'utf8'), healthBefore, 'health.json unchanged');
  assert.equal(readFileSync(leaseFile, 'utf8'), leaseContent, 'lease unchanged');
  assert.deepEqual(snapshotRuntime(root), runtimeBefore, 'tool files unchanged');
  assert.equal(existsSync(path.join(root, 'runtime', 'start-error.json')), false, 'no extra start-error file is written');

  // Once the earlier process is uncollected (state Z or X in /proc) or gone, the next start succeeds.
  for (const state of ['Z', 'X']) {
    writeFileSync(noteFile(root), `${JSON.stringify(childNote, null, 2)}\n`, { mode: 0o600 });
    const fakeProc = createFakeProcWithPid(root, sleeper.pid, state, childNote.start_ticks);
    const sinceState = Date.now();
    const reaped = start(t, root, room, { workerOptions: { procRoot: fakeProc } });
    await allPoll(room, ['agent-b', 'agent-c'], sinceState);
    assert.equal(JSON.parse(readFileSync(noteFile(root), 'utf8')).pid, process.pid, `state ${state} counts as ended`);
    await reaped.cleanup();
  }

  writeFileSync(noteFile(root), `${JSON.stringify(childNote, null, 2)}\n`, { mode: 0o600 });
  sleeper.kill('SIGKILL');
  await once(sleeper, 'exit');
  const recovered = start(t, root, room);
  await allPoll(room, agents);
  assert.equal(JSON.parse(readFileSync(noteFile(root), 'utf8')).pid, process.pid);
  await recovered.cleanup();
});

test('without a readable /proc, deletes any old note, logs once, leaves leases untouched, and starts — refusing only if old note cannot be deleted', async t => {
  const { root, room, ids } = await setup(t);
  const sleeper = await spawnSleeper(t);
  const host = readHostProcSelf();
  const missingProc = path.join(path.dirname(root), 'no-proc');
  const runtimeDir = path.join(root, 'runtime');
  const leaseFile = leasePathFor(root, 'agent-a', ids['agent-a']);
  const leaseContent = JSON.stringify({ pid: sleeper.pid, nonce: 'untouched-without-proc' });
  writeFileSync(leaseFile, leaseContent);

  // 1. Old note exists + /proc unreadable + runtime/ read-only: old note cannot be deleted, so start is refused.
  const oldNote = {
    schema: 1,
    pid: sleeper.pid,
    start_ticks: '1',
    boot_id: host.boot_id,
    pid_ns: host.pid_ns,
    version: VERSION,
    started_at: '2026-12-26T01:00:00.000Z',
  };
  writeFileSync(noteFile(root), `${JSON.stringify(oldNote, null, 2)}\n`, { mode: 0o600 });
  t.after(() => { try { chmodSync(runtimeDir, 0o700); } catch {} });
  chmodSync(runtimeDir, 0o500);
  try {
    assert.throws(
      () => start(t, root, room, { workerOptions: { procRoot: missingProc } }),
      error => error.code === 'worker_note_unwritable'
        && error.message.startsWith('worker_note_unwritable: Cannot write runtime/worker.json (cannot remove old note:')
        && error.message.includes('EACCES')
        && error.message.endsWith('Repair that, then start Paseo Rooms again.'),
    );
    assert.equal(existsSync(noteFile(root)), true, 'old note still there');
    assert.equal(readFileSync(leaseFile, 'utf8'), leaseContent, 'lease untouched');
  } finally {
    chmodSync(runtimeDir, 0o700);
  }

  // 2. Writable runtime/ + /proc unreadable: deletes old note, writes one log line, leaves leases untouched, starts normally.
  const withoutProc = start(t, root, room, { workerOptions: { procRoot: missingProc } });
  await allPoll(room, ['agent-b', 'agent-c']);
  await until(() => withoutProc.lines.some(line => line.includes('agent-a') && line.includes('code=connection_in_use')), 'agent-a lease untouched');
  assert.equal(existsSync(noteFile(root)), false, 'old note deleted and no new note written');
  assert.equal(withoutProc.lines.filter(line => line.includes('/proc')).length, 1, 'one log line about missing /proc');
  assert.equal(readFileSync(leaseFile, 'utf8'), leaseContent, 'lease untouched without /proc');
  await withoutProc.cleanup();
});

test('refuses to start and touches no lease when a zombie process (state Z) still has 2 threads, while 1 thread starts', async t => {
  const { root, room, ids } = await setup(t);
  const sleeper = await spawnSleeper(t);
  const host = readHostProcSelf();
  const sleeperTicks = readProcStartTicks(sleeper.pid);
  const leaseFile = leasePathFor(root, 'agent-a', ids['agent-a']);
  const leaseContent = JSON.stringify({ pid: sleeper.pid, nonce: 'zombie-two-threads' });
  writeFileSync(leaseFile, leaseContent);

  const startedAt = '2026-12-26T02:00:00.000Z';
  const oldNote = {
    schema: 1,
    pid: sleeper.pid,
    start_ticks: sleeperTicks,
    boot_id: host.boot_id,
    pid_ns: host.pid_ns,
    version: VERSION,
    started_at: startedAt,
  };
  writeFileSync(noteFile(root), `${JSON.stringify(oldNote, null, 2)}\n`, { mode: 0o600 });
  const healthFile = pluginHealthFile(root);
  mkdirSync(path.dirname(healthFile), { recursive: true, mode: 0o700 });
  writeFileSync(healthFile, `${JSON.stringify({
    schema: 1, producer: 'paseo-rooms', instance: SERVER_ID, version: VERSION,
    state: 'active', started_at: startedAt, last_tick: startedAt, tick_interval_s: 60, seats: [],
  })}\n`, { mode: 0o600 });

  // State Z with 2 threads: refuses start and leaves note and lease untouched.
  const twoThreadsProc = createFakeProcWithPid(root, sleeper.pid, 'Z', sleeperTicks, 2);
  assert.throws(
    () => start(t, root, room, { workerOptions: { procRoot: twoThreadsProc } }),
    error => error.code === 'worker_still_running' && error.message.includes(`PID ${sleeper.pid}`),
  );
  assert.equal(readFileSync(leaseFile, 'utf8'), leaseContent, 'lease untouched when Z has 2 threads');
  assert.equal(JSON.parse(readFileSync(noteFile(root), 'utf8')).pid, sleeper.pid, 'note untouched when Z has 2 threads');

  // State Z with 1 thread: counts as ended, clears lease, and starts cleanly.
  const oneThreadProc = createFakeProcWithPid(root, sleeper.pid, 'Z', sleeperTicks, 1);
  const since = Date.now();
  const started = start(t, root, room, { workerOptions: { procRoot: oneThreadProc } });
  await allPoll(room, agents, since);
  assert.equal(leases(root, ['agent-a'])['agent-a'], process.pid, 'lease cleared when Z has 1 thread');
  assert.equal(JSON.parse(readFileSync(noteFile(root), 'utf8')).pid, process.pid);
  await started.cleanup();
});

test('logs once when the earlier process cannot be verified (state unknown) and starts without clearing leases', async t => {
  const { root, room, ids } = await setup(t);
  const sleeper = await spawnSleeper(t);
  const host = readHostProcSelf();
  const leaseFile = leasePathFor(root, 'agent-a', ids['agent-a']);
  const leaseContent = JSON.stringify({ pid: sleeper.pid, nonce: 'unknown-ns-lease' });
  writeFileSync(leaseFile, leaseContent);

  const startedAt = '2026-12-26T02:05:00.000Z';
  const foreignNsNote = {
    schema: 1,
    pid: sleeper.pid,
    start_ticks: '1',
    boot_id: host.boot_id,
    pid_ns: 'pid:[999999999]',
    version: VERSION,
    started_at: startedAt,
  };
  writeFileSync(noteFile(root), `${JSON.stringify(foreignNsNote, null, 2)}\n`, { mode: 0o600 });

  const plugin = start(t, root, room);
  await allPoll(room, ['agent-b', 'agent-c']);
  await until(() => plugin.lines.some(line => line.includes('agent-a') && line.includes('code=connection_in_use')), 'lease untouched');
  const unknownLogs = plugin.lines.filter(line => line.includes(`PID ${sleeper.pid}`) && line.includes('without clearing leases'));
  assert.equal(unknownLogs.length, 1, 'logs once when previous worker state is unknown');
  assert.equal(readFileSync(leaseFile, 'utf8'), leaseContent, 'lease stays untouched');
  assert.equal(JSON.parse(readFileSync(noteFile(root), 'utf8')).pid, process.pid, 'new note replaces unverified old note');
  await plugin.cleanup();
});
