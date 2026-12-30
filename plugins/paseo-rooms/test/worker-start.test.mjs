import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { seatDirectory } from '../server/storage.mjs';
import { VERSION } from '../server/version.mjs';
import { agents, allPoll, pluginHealthFile, setup, start } from '../test-support/plugin.mjs';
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

function snapshotRuntime(root) {
  const dir = path.join(root, 'runtime');
  return Object.fromEntries(readdirSync(dir).sort().map(name => {
    const file = path.join(dir, name);
    const info = statSync(file, { throwIfNoEntry: false });
    return [name, info?.isFile() ? readFileSync(file, 'utf8') : null];
  }));
}

async function spawnSleeper(t) {
  const child = spawn(process.execPath, ['-e', 'console.log("UP"); setTimeout(() => process.exit(0), 30000);'], { stdio: ['ignore', 'pipe', 'pipe'] });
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

async function spawnSignaledExitingChild(t, exitAfterMs) {
  const child = spawn(
    process.execPath,
    ['-e', `const guard = setTimeout(() => process.exit(2), 15000); process.once("SIGUSR2", () => { clearTimeout(guard); setTimeout(() => process.exit(0), ${exitAfterMs}); }); console.log("UP");`],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );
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

function makeFakeProcWithFifos(root, entries) {
  const host = readHostProcSelf();
  const procRoot = path.join(path.dirname(root), `fake-proc-${randomUUID()}`);
  mkdirSync(path.join(procRoot, 'self', 'ns'), { recursive: true });
  mkdirSync(path.join(procRoot, 'sys', 'kernel', 'random'), { recursive: true });
  writeFileSync(path.join(procRoot, 'self', 'stat'), readFileSync('/proc/self/stat', 'utf8'));
  writeFileSync(path.join(procRoot, 'sys', 'kernel', 'random', 'boot_id'), `${host.boot_id}\n`);
  symlinkSync(host.pid_ns, path.join(procRoot, 'self', 'ns', 'pid'));
  for (const { pid, statText, fifo } of entries) {
    const dir = path.join(procRoot, String(pid));
    mkdirSync(dir, { recursive: true });
    const statPath = path.join(dir, 'stat');
    if (fifo) execFileSync('/usr/bin/mkfifo', [statPath]);
    else writeFileSync(statPath, statText);
  }
  return { procRoot, host };
}

async function spawnFifoMutator(t, steps) {
  const script = `
    const { closeSync, constants, openSync, renameSync, rmSync, writeFileSync, writeSync } = require("node:fs");
    const steps = JSON.parse(process.env.FIFO_STEPS);
    const guard = setTimeout(() => process.exit(2), 15000);
    console.log("READY");
    for (const step of steps) {
      const fd = openSync(step.fifoPath, constants.O_WRONLY);
      writeSync(fd, step.statText);
      if (step.replaceRegular) {
        const tmp = step.fifoPath + ".reg";
        writeFileSync(tmp, typeof step.replaceRegular === "string" ? step.replaceRegular : step.statText);
        renameSync(tmp, step.fifoPath);
      }
      if (step.killPid) {
        try { process.kill(step.killPid, "SIGKILL"); } catch {}
      }
      if (step.unlinkStat) {
        rmSync(step.fifoPath, { force: true });
      }
      if (step.mutateNote) {
        const m = step.mutateNote;
        if (m.action === "unlink") {
          rmSync(m.path, { force: true });
        } else if (m.action === "write") {
          const tmp = m.path + ".swap.tmp";
          writeFileSync(tmp, m.content, { mode: 0o600 });
          renameSync(tmp, m.path);
        }
      }
      closeSync(fd);
    }
    clearTimeout(guard);
  `;
  const child = spawn(process.execPath, ['-e', script], {
    env: { ...process.env, FIFO_STEPS: JSON.stringify(steps) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
      await once(child, 'exit').catch(() => {});
    }
  });
  let out = '';
  for await (const chunk of child.stdout) {
    out += chunk.toString('utf8');
    if (out.includes('READY')) break;
  }
  return child;
}

test('A: waits a short bounded moment for an ending earlier process, clears its stale lease, and starts', async t => {
  const { root, room, ids } = await setup(t);
  const initial = start(t, root, room);
  await allPoll(room, agents);
  await until(() => existsSync(pluginHealthFile(root)), 'initial health file');
  const health = JSON.parse(readFileSync(pluginHealthFile(root), 'utf8'));
  await initial.cleanup();

  const ending = await spawnSignaledExitingChild(t, 250);
  const host = readHostProcSelf();
  const childNote = {
    schema: 1,
    pid: ending.pid,
    start_ticks: readProcStartTicks(ending.pid),
    boot_id: host.boot_id,
    pid_ns: host.pid_ns,
    version: VERSION,
    started_at: health.started_at,
  };
  writeFileSync(noteFile(root), `${JSON.stringify(childNote, null, 2)}\n`, { mode: 0o600 });

  const leaseFile = leasePathFor(root, 'agent-a', ids['agent-a']);
  writeFileSync(leaseFile, JSON.stringify({ pid: ending.pid, nonce: 'ending-predecessor-lease' }));

  // Confirm the earlier process is genuinely still alive, then signal it to end right before start().
  assert.equal(ending.exitCode, null);
  process.kill(ending.pid, 0);

  const since = Date.now();
  const t0 = performance.now();
  process.kill(ending.pid, 'SIGUSR2');
  const next = start(t, root, room);
  const elapsedMs = performance.now() - t0;

  assert.ok(elapsedMs >= 150, `expected start() to wait while the earlier process finished ending (elapsed=${Math.round(elapsedMs)}ms)`);
  assert.ok(elapsedMs < 10000, `expected bounded wait well below Paseo's 30 s start timeout (elapsed=${Math.round(elapsedMs)}ms)`);

  const note = JSON.parse(readFileSync(noteFile(root), 'utf8'));
  assert.equal(note.pid, process.pid, 'worker.json names the new process after the earlier process ends');
  assert.equal(statSync(noteFile(root)).mode & 0o777, 0o600);

  await allPoll(room, agents, since);
  assert.equal(leases(root, ['agent-a'])['agent-a'], process.pid, 'stale lease of the ended predecessor was cleared');
  await next.cleanup();
});

test('A: still refuses a process that keeps running after the bounded wait, with the same message and touching nothing', async t => {
  const { root, room, ids } = await setup(t);
  const initial = start(t, root, room);
  await allPoll(room, agents);
  await until(() => existsSync(pluginHealthFile(root)), 'initial health file');
  await initial.cleanup();

  const sleeper = await spawnSleeper(t);
  const host = readHostProcSelf();
  const childNote = {
    schema: 1,
    pid: sleeper.pid,
    start_ticks: readProcStartTicks(sleeper.pid),
    boot_id: host.boot_id,
    pid_ns: host.pid_ns,
    version: VERSION,
    started_at: '2026-12-26T02:00:00.000Z',
  };
  writeFileSync(noteFile(root), `${JSON.stringify(childNote, null, 2)}\n`, { mode: 0o600 });

  const oldShim = path.join(root, 'runtime', `shim-${'c'.repeat(64)}.mjs`);
  writeFileSync(oldShim, '// kept shim\n', { mode: 0o600 });
  const leaseFile = leasePathFor(root, 'agent-a', ids['agent-a']);
  const leaseContent = JSON.stringify({ pid: sleeper.pid, nonce: 'still-running-lease' });
  writeFileSync(leaseFile, leaseContent);

  const noteBefore = readFileSync(noteFile(root), 'utf8');
  const healthBefore = readFileSync(pluginHealthFile(root), 'utf8');
  const runtimeBefore = snapshotRuntime(root);

  const t0 = performance.now();
  assert.throws(
    () => start(t, root, room),
    error => error.code === 'worker_still_running'
      && error.message === `worker_still_running: The earlier Paseo Rooms process (PID ${sleeper.pid}) is still running. Wait until it has ended, then start Paseo Rooms again. If it does not end, restart the computer.`,
  );
  const elapsedMs = performance.now() - t0;

  assert.ok(elapsedMs >= 1500, `expected bounded wait before refusing a running process (elapsed=${Math.round(elapsedMs)}ms)`);
  assert.ok(elapsedMs < 10000, `expected bounded wait well below Paseo's 30 s start timeout (elapsed=${Math.round(elapsedMs)}ms)`);
  assert.equal(readFileSync(noteFile(root), 'utf8'), noteBefore, 'old note unchanged');
  assert.equal(readFileSync(pluginHealthFile(root), 'utf8'), healthBefore, 'health.json unchanged');
  assert.equal(readFileSync(leaseFile, 'utf8'), leaseContent, 'lease unchanged');
  assert.deepEqual(snapshotRuntime(root), runtimeBefore, 'runtime files unchanged');
});

test('B: stops before opening any seat with its own message when another process replaces runtime/worker.json right after commit', async t => {
  const { root, room } = await setup(t);
  const initial = start(t, root, room);
  await allPoll(room, agents);
  await until(() => existsSync(pluginHealthFile(root)), 'initial health file');
  await initial.cleanup();

  const rival = await spawnSleeper(t);
  const host = readHostProcSelf();
  const rivalNote = {
    schema: 1,
    pid: rival.pid,
    start_ticks: readProcStartTicks(rival.pid),
    boot_id: host.boot_id,
    pid_ns: host.pid_ns,
    version: VERSION,
    started_at: '2026-12-26T03:00:00.000Z',
  };
  const rivalText = `${JSON.stringify(rivalNote, null, 2)}\n`;

  const oldShim = path.join(root, 'runtime', `shim-${'d'.repeat(64)}.mjs`);
  writeFileSync(oldShim, '// untouched shim\n', { mode: 0o600 });
  const healthBefore = readFileSync(pluginHealthFile(root), 'utf8');
  room.requests.length = 0;

  let hookRan = false;
  assert.throws(
    () => start(t, root, room, {
      workerOptions: {
        afterCommit: () => {
          hookRan = true;
          writeFileSync(noteFile(root), rivalText, { mode: 0o600 });
        },
      },
    }),
    error => error.code === 'worker_note_replaced'
      && error.message === `worker_note_replaced: Another Paseo Rooms process (PID ${rival.pid}) replaced runtime/worker.json during start. This process stopped before opening any seats.`,
  );

  assert.equal(hookRan, true, 'post-commit race simulation ran');
  assert.equal(readFileSync(noteFile(root), 'utf8'), rivalText, 'rival note stays intact on disk');
  assert.deepEqual(leases(root, agents), {}, 'no seat lease was opened');
  assert.equal(room.requests.length, 0, 'no connector request was made');
  assert.equal(readFileSync(pluginHealthFile(root), 'utf8'), healthBefore, 'health.json unchanged');
  assert.equal(readFileSync(oldShim, 'utf8'), '// untouched shim\n', 'existing shim file untouched');
});

test('B: stops before opening any seat with its own message when runtime/worker.json disappears right after commit', async t => {
  const { root, room } = await setup(t);
  room.requests.length = 0;

  let hookRan = false;
  assert.throws(
    () => start(t, root, room, {
      workerOptions: {
        afterCommit: () => {
          hookRan = true;
          rmSync(noteFile(root), { force: true });
        },
      },
    }),
    error => error.code === 'worker_note_replaced'
      && error.message === 'worker_note_replaced: runtime/worker.json changed during start and no longer names this process. This process stopped before opening any seats.',
  );

  assert.equal(hookRan, true, 'post-commit race simulation ran');
  assert.equal(existsSync(noteFile(root)), false, 'missing note was not rewritten');
  assert.deepEqual(leases(root, agents), {}, 'no seat lease was opened');
  assert.equal(room.requests.length, 0, 'no connector request was made');
});

test('B: stops before opening any seat without claiming another writer when the second reading fails', async t => {
  const { root, room } = await setup(t);
  room.requests.length = 0;
  const target = noteFile(root);
  t.after(() => { try { chmodSync(target, 0o600); } catch {} });

  let hookRan = false;
  assert.throws(
    () => start(t, root, room, {
      workerOptions: {
        afterCommit: () => {
          hookRan = true;
          chmodSync(target, 0o000);
        },
      },
    }),
    error => error.code === 'worker_note_replaced'
      && /could not read runtime\/worker\.json back/i.test(error.message)
      && error.message.includes('EACCES')
      && !/replaced runtime\/worker\.json|no longer names this process/i.test(error.message),
  );

  assert.equal(hookRan, true, 'post-commit read failure simulation ran');
  assert.deepEqual(leases(root, agents), {}, 'no seat lease was opened');
  assert.equal(room.requests.length, 0, 'no connector request was made');
});

test('Start note 1: refuses with worker_still_running when runtime/worker.json disappears during the wait', async t => {
  const { root, room, ids } = await setup(t);
  const first = await spawnSleeper(t);
  const firstStat = readFileSync(`/proc/${first.pid}/stat`, 'utf8');
  const { procRoot, host } = makeFakeProcWithFifos(root, [{ pid: first.pid, statText: firstStat, fifo: true }]);
  const firstNote = {
    schema: 1, pid: first.pid, start_ticks: readProcStartTicks(first.pid),
    boot_id: host.boot_id, pid_ns: host.pid_ns, version: VERSION, started_at: '2026-12-26T04:00:00.000Z',
  };
  writeFileSync(noteFile(root), `${JSON.stringify(firstNote, null, 2)}\n`, { mode: 0o600 });
  const leaseFile = leasePathFor(root, 'agent-a', ids['agent-a']);
  const leaseContent = JSON.stringify({ pid: first.pid, nonce: 'disappeared-note-lease' });
  writeFileSync(leaseFile, leaseContent);
  room.requests.length = 0;

  const mutator = await spawnFifoMutator(t, [{
    fifoPath: path.join(procRoot, String(first.pid), 'stat'),
    statText: firstStat,
    replaceRegular: true,
    mutateNote: { path: noteFile(root), action: 'unlink' },
  }]);

  assert.throws(
    () => start(t, root, room, { workerOptions: { procRoot } }),
    error => error.code === 'worker_still_running' && error.message.includes(`PID ${first.pid}`),
  );
  const [mutatorCode] = await once(mutator, 'exit');
  assert.equal(mutatorCode, 0);
  assert.equal(existsSync(noteFile(root)), false, 'disappeared note was not overwritten');
  assert.equal(readFileSync(leaseFile, 'utf8'), leaseContent, 'lease untouched');
  assert.equal(room.requests.length, 0, 'no connector request was made');
});

test('Start note 1: refuses with worker_still_running when runtime/worker.json becomes invalid during the wait', async t => {
  const { root, room, ids } = await setup(t);
  const first = await spawnSleeper(t);
  const firstStat = readFileSync(`/proc/${first.pid}/stat`, 'utf8');
  const { procRoot, host } = makeFakeProcWithFifos(root, [{ pid: first.pid, statText: firstStat, fifo: true }]);
  const firstNote = {
    schema: 1, pid: first.pid, start_ticks: readProcStartTicks(first.pid),
    boot_id: host.boot_id, pid_ns: host.pid_ns, version: VERSION, started_at: '2026-12-26T04:01:00.000Z',
  };
  writeFileSync(noteFile(root), `${JSON.stringify(firstNote, null, 2)}\n`, { mode: 0o600 });
  const leaseFile = leasePathFor(root, 'agent-a', ids['agent-a']);
  const leaseContent = JSON.stringify({ pid: first.pid, nonce: 'invalid-note-lease' });
  writeFileSync(leaseFile, leaseContent);
  room.requests.length = 0;

  const mutator = await spawnFifoMutator(t, [{
    fifoPath: path.join(procRoot, String(first.pid), 'stat'),
    statText: firstStat,
    replaceRegular: true,
    mutateNote: { path: noteFile(root), action: 'write', content: '{not-valid-json\n' },
  }]);

  assert.throws(
    () => start(t, root, room, { workerOptions: { procRoot } }),
    error => error.code === 'worker_still_running' && error.message.includes(`PID ${first.pid}`),
  );
  const [mutatorCode] = await once(mutator, 'exit');
  assert.equal(mutatorCode, 0);
  assert.equal(readFileSync(noteFile(root), 'utf8'), '{not-valid-json\n', 'invalid note was not overwritten');
  assert.equal(readFileSync(leaseFile, 'utf8'), leaseContent, 'lease untouched');
  assert.equal(room.requests.length, 0, 'no connector request was made');
});

test('Start note 1: refuses with worker_still_running when runtime/worker.json names another running process during the wait', async t => {
  // Part A: first process stays running while the note switches to another running process that then ends.
  {
    const { root, room, ids } = await setup(t);
    const first = await spawnSleeper(t);
    const second = await spawnSleeper(t);
    const firstStat = readFileSync(`/proc/${first.pid}/stat`, 'utf8');
    const secondStat = readFileSync(`/proc/${second.pid}/stat`, 'utf8');
    const { procRoot, host } = makeFakeProcWithFifos(root, [
      { pid: first.pid, statText: firstStat, fifo: true },
      { pid: second.pid, statText: secondStat, fifo: true },
    ]);
    const firstNote = {
      schema: 1, pid: first.pid, start_ticks: readProcStartTicks(first.pid),
      boot_id: host.boot_id, pid_ns: host.pid_ns, version: VERSION, started_at: '2026-12-26T04:02:00.000Z',
    };
    const secondNote = {
      schema: 1, pid: second.pid, start_ticks: readProcStartTicks(second.pid),
      boot_id: host.boot_id, pid_ns: host.pid_ns, version: VERSION, started_at: '2026-12-26T04:02:01.000Z',
    };
    writeFileSync(noteFile(root), `${JSON.stringify(firstNote, null, 2)}\n`, { mode: 0o600 });
    const leaseFile = leasePathFor(root, 'agent-a', ids['agent-a']);
    const leaseContent = JSON.stringify({ pid: first.pid, nonce: 'switched-note-lease' });
    writeFileSync(leaseFile, leaseContent);
    room.requests.length = 0;

    const mutator = await spawnFifoMutator(t, [
      {
        fifoPath: path.join(procRoot, String(first.pid), 'stat'),
        statText: firstStat,
        replaceRegular: true,
        mutateNote: { path: noteFile(root), action: 'write', content: `${JSON.stringify(secondNote, null, 2)}\n` },
      },
      {
        fifoPath: path.join(procRoot, String(second.pid), 'stat'),
        statText: secondStat,
        killPid: second.pid,
        unlinkStat: true,
      },
    ]);

    assert.throws(
      () => start(t, root, room, { workerOptions: { procRoot } }),
      error => error.code === 'worker_still_running' && error.message.includes(`PID ${first.pid}`),
    );
    const [mutatorCode] = await once(mutator, 'exit');
    assert.equal(mutatorCode, 0);
    assert.equal(readFileSync(leaseFile, 'utf8'), leaseContent, 'lease untouched');
    assert.equal(room.requests.length, 0, 'no connector request was made');
  }

  // Part B: first process ends during the wait while the note switches to another process that stays running.
  {
    const { root, room } = await setup(t);
    const first = await spawnSleeper(t);
    const second = await spawnSleeper(t);
    const firstStat = readFileSync(`/proc/${first.pid}/stat`, 'utf8');
    const secondStat = readFileSync(`/proc/${second.pid}/stat`, 'utf8');
    const { procRoot, host } = makeFakeProcWithFifos(root, [
      { pid: first.pid, statText: firstStat, fifo: true },
      { pid: second.pid, statText: secondStat, fifo: false },
    ]);
    const firstNote = {
      schema: 1, pid: first.pid, start_ticks: readProcStartTicks(first.pid),
      boot_id: host.boot_id, pid_ns: host.pid_ns, version: VERSION, started_at: '2026-12-26T04:03:00.000Z',
    };
    const secondNote = {
      schema: 1, pid: second.pid, start_ticks: readProcStartTicks(second.pid),
      boot_id: host.boot_id, pid_ns: host.pid_ns, version: VERSION, started_at: '2026-12-26T04:03:01.000Z',
    };
    writeFileSync(noteFile(root), `${JSON.stringify(firstNote, null, 2)}\n`, { mode: 0o600 });
    room.requests.length = 0;

    const mutator = await spawnFifoMutator(t, [{
      fifoPath: path.join(procRoot, String(first.pid), 'stat'),
      statText: firstStat,
      killPid: first.pid,
      unlinkStat: true,
      mutateNote: { path: noteFile(root), action: 'write', content: `${JSON.stringify(secondNote, null, 2)}\n` },
    }]);

    assert.throws(
      () => start(t, root, room, { workerOptions: { procRoot } }),
      error => error.code === 'worker_still_running' && error.message.includes(`PID ${second.pid}`),
    );
    const [mutatorCode] = await once(mutator, 'exit');
    assert.equal(mutatorCode, 0);
    assert.equal(room.requests.length, 0, 'no connector request was made');
  }
});

test('Finding 1: refuses with worker_state_unconfirmed when the first process ends during the wait and the note is gone or invalid', async t => {
  for (const variant of [
    { label: 'gone', mutateNote: p => ({ path: p, action: 'unlink' }), checkNote: p => assert.equal(existsSync(p), false) },
    { label: 'invalid', mutateNote: p => ({ path: p, action: 'write', content: '{not-valid-json\n' }), checkNote: p => assert.equal(readFileSync(p, 'utf8'), '{not-valid-json\n') },
  ]) {
    const { root, room, ids } = await setup(t);
    const first = await spawnSleeper(t);
    const firstStat = readFileSync(`/proc/${first.pid}/stat`, 'utf8');
    const { procRoot, host } = makeFakeProcWithFifos(root, [{ pid: first.pid, statText: firstStat, fifo: true }]);
    const firstNote = {
      schema: 1, pid: first.pid, start_ticks: readProcStartTicks(first.pid),
      boot_id: host.boot_id, pid_ns: host.pid_ns, version: VERSION, started_at: '2026-12-26T04:04:00.000Z',
    };
    writeFileSync(noteFile(root), `${JSON.stringify(firstNote, null, 2)}\n`, { mode: 0o600 });
    const leaseFile = leasePathFor(root, 'agent-a', ids['agent-a']);
    const leaseContent = JSON.stringify({ pid: first.pid, nonce: `ended-note-${variant.label}-lease` });
    writeFileSync(leaseFile, leaseContent);
    room.requests.length = 0;

    const mutator = await spawnFifoMutator(t, [{
      fifoPath: path.join(procRoot, String(first.pid), 'stat'),
      statText: firstStat,
      killPid: first.pid,
      unlinkStat: true,
      mutateNote: variant.mutateNote(noteFile(root)),
    }]);

    assert.throws(
      () => start(t, root, room, { workerOptions: { procRoot } }),
      error => error.code === 'worker_state_unconfirmed'
        && error.message === `worker_state_unconfirmed: Could not confirm that the earlier Paseo Rooms process (PID ${first.pid}) has ended. Start Paseo Rooms again.`
        && !/still running|restart the computer/i.test(error.message),
      `variant ${variant.label}`,
    );
    const [mutatorCode] = await once(mutator, 'exit');
    assert.equal(mutatorCode, 0);
    variant.checkNote(noteFile(root));
    assert.equal(readFileSync(leaseFile, 'utf8'), leaseContent, 'lease untouched');
    assert.equal(room.requests.length, 0, 'no connector request was made');
  }
});

test('Finding 1: refuses with worker_state_unconfirmed when a process cannot be judged during the wait', async t => {
  // Part A: first process cannot be judged (malformed stat) during the wait.
  {
    const { root, room, ids } = await setup(t);
    const first = await spawnSleeper(t);
    const firstStat = readFileSync(`/proc/${first.pid}/stat`, 'utf8');
    const { procRoot, host } = makeFakeProcWithFifos(root, [{ pid: first.pid, statText: firstStat, fifo: true }]);
    const firstNote = {
      schema: 1, pid: first.pid, start_ticks: readProcStartTicks(first.pid),
      boot_id: host.boot_id, pid_ns: host.pid_ns, version: VERSION, started_at: '2026-12-26T04:05:00.000Z',
    };
    writeFileSync(noteFile(root), `${JSON.stringify(firstNote, null, 2)}\n`, { mode: 0o600 });
    const leaseFile = leasePathFor(root, 'agent-a', ids['agent-a']);
    const leaseContent = JSON.stringify({ pid: first.pid, nonce: 'unjudged-first-lease' });
    writeFileSync(leaseFile, leaseContent);
    room.requests.length = 0;

    const mutator = await spawnFifoMutator(t, [{
      fifoPath: path.join(procRoot, String(first.pid), 'stat'),
      statText: firstStat,
      replaceRegular: 'not-a-valid-proc-stat\n',
    }]);

    assert.throws(
      () => start(t, root, room, { workerOptions: { procRoot } }),
      error => error.code === 'worker_state_unconfirmed'
        && error.message === `worker_state_unconfirmed: Could not confirm that the earlier Paseo Rooms process (PID ${first.pid}) has ended. Start Paseo Rooms again.`
        && !/still running|restart the computer/i.test(error.message),
    );
    const [mutatorCode] = await once(mutator, 'exit');
    assert.equal(mutatorCode, 0);
    assert.equal(readFileSync(leaseFile, 'utf8'), leaseContent, 'lease untouched');
    assert.equal(room.requests.length, 0, 'no connector request was made');
  }

  // Part B: first process ends while the note switches to another process in a different PID namespace (cannot be judged).
  {
    const { root, room } = await setup(t);
    const first = await spawnSleeper(t);
    const firstStat = readFileSync(`/proc/${first.pid}/stat`, 'utf8');
    const { procRoot, host } = makeFakeProcWithFifos(root, [{ pid: first.pid, statText: firstStat, fifo: true }]);
    const firstNote = {
      schema: 1, pid: first.pid, start_ticks: readProcStartTicks(first.pid),
      boot_id: host.boot_id, pid_ns: host.pid_ns, version: VERSION, started_at: '2026-12-26T04:06:00.000Z',
    };
    const foreignPid = 987654;
    const otherPidNs = host.pid_ns === 'pid:[1]' ? 'pid:[2]' : 'pid:[1]';
    const foreignNote = {
      schema: 1, pid: foreignPid, start_ticks: '12345',
      boot_id: host.boot_id, pid_ns: otherPidNs, version: VERSION, started_at: '2026-12-26T04:06:01.000Z',
    };
    writeFileSync(noteFile(root), `${JSON.stringify(firstNote, null, 2)}\n`, { mode: 0o600 });
    room.requests.length = 0;

    const mutator = await spawnFifoMutator(t, [{
      fifoPath: path.join(procRoot, String(first.pid), 'stat'),
      statText: firstStat,
      killPid: first.pid,
      unlinkStat: true,
      mutateNote: { path: noteFile(root), action: 'write', content: `${JSON.stringify(foreignNote, null, 2)}\n` },
    }]);

    assert.throws(
      () => start(t, root, room, { workerOptions: { procRoot } }),
      error => error.code === 'worker_state_unconfirmed'
        && error.message === `worker_state_unconfirmed: Could not confirm that the earlier Paseo Rooms process (PID ${foreignPid}) has ended. Start Paseo Rooms again.`
        && !/still running|restart the computer/i.test(error.message),
    );
    const [mutatorCode] = await once(mutator, 'exit');
    assert.equal(mutatorCode, 0);
    assert.equal(room.requests.length, 0, 'no connector request was made');
  }
});
