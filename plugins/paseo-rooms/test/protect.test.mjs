// Card 5 (R5): `rooms protect` — check/apply report, TTY confirmation, A/Settings/B/C/D/E checks,
// R2 refusal handling, pending-reload status, concurrency, and full reload with guards on.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { failure } from '../server/failure.mjs';
import { ROOT_OVERRIDE } from '../server/incidents.mjs';
import { createPlugin } from '../server/plugin.mjs';
import { createProtect } from '../server/protect.mjs';
import { bind, bindingFile, desktop, listFile, packagesDir, tiesDir, writeList, writeRecord } from '../test-support/cabinet-records.mjs';
import { FakeRoom } from '../test-support/fake-room.mjs';
import { allPoll, FakePaseo, fakePaseoBase, runRooms, shimSettings } from '../test-support/plugin.mjs';
import { loseAnswer, ShimClient } from '../test-support/shim.mjs';
import { changeRecord, commandSource, connectorSource, recordFile, saveSeat, scratch, shimSource, stopBeforeRemoval, until } from '../test-support/storage.mjs';

const origin = 'https://app.agentscoworking.com';
const folderSettings = ['PASEO_HOME', 'PASEO_ROOMS_HOME', 'AC_COWORK_SHARE_DIR'];

function snapshot(folder) {
  if (!fs.existsSync(folder)) return [];
  return [folder, ...fs.readdirSync(folder, { recursive: true }).sort().map(file => path.join(folder, file))].map(file => {
    const { ino, ctimeNs, size } = fs.lstatSync(file, { bigint: true });
    return [file, ino, ctimeNs, size];
  });
}

/**
 * Waits until the live seat enters a long poll so no background cursor write
 * races with strict `snapshot(storage)` assertions.
 */
async function quietSeat(room) {
  room.pollMs = 60000;
  const count = room.requests.filter(r => r.route === '/events' && r.waitMs > 0).length;
  await until(() => room.requests.filter(r => r.route === '/events' && r.waitMs > 0).length > count, 'long poll entered');
}

function startPlugin(t, root, room, { cabinetHome, env, tieOptions, protectOptions, programOptions, fresh = false } = {}) {
  const lines = [], events = [], exits = [], hooks = {}, calls = {};
  if (!fresh && !fs.existsSync(path.join(root, 'bindings.json')) && !fs.existsSync(bindingFile(root))) {
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(root, 'bindings.json'), '{"version":1,"agents":{}}\n', { mode: 0o600 });
  }
  const contribute = createPlugin({
    cabinetHome,
    connectorSource,
    shimSource,
    commandSource,
    pageCalls: { read: { name: 'read' }, mark: { name: 'mark' } },
    env,
    log: line => lines.push(line),
    exit: code => exits.push(code),
    seatOptions: { fetchFn: room.fetchFn, retryMs: [10, 20], onEvent: event => { events.push(event); } },
    roomsOptions: { settleMs: 10 },
    moveOptions: { retryMs: [20, 50] },
    wakeOptions: { settleMs: 20, retryMs: [20, 50] },
    tieOptions,
    protectOptions,
    programOptions,
  });
  const cleanup = contribute({
    addHook: (name, handler) => { hooks[name] = handler; },
    handle: ({ name }, handler) => { calls[name] = async input => JSON.parse((await handler(input)).json); },
  });
  stopBeforeRemoval(t, cleanup);
  return { cleanup, lines, events, exits, hooks, calls };
}

function makeFixture(t, { legacy = false } = {}) {
  const root = scratch(t, true);
  const home = path.dirname(root);
  const paseo = fakePaseoBase(t, path.join(home, 'paseo-fixture'));
  const a = desktop(home, 'a', root, path.join(home, legacy ? 'cowork-share' : 'share-a'));
  const b = desktop(home, 'b', path.join(home, 'storage-b'), path.join(home, 'share-b'));
  const room = new FakeRoom({ origin });
  const envFor = (d, extra = {}) => ({
    AC_COWORK_URL: origin,
    PASEO_HOME: d.daemon_home,
    PASEO_ROOMS_HOME: d.storage,
    AC_COWORK_SHARE_DIR: legacy ? undefined : d.share_folder,
    [ROOT_OVERRIDE]: path.join(home, 'incidents-' + path.basename(d.daemon_home)),
    ...extra,
  });
  const launch = (d = a, envExtra = {}, options = {}) => startPlugin(t, d.storage, room, {
    cabinetHome: home,
    programOptions: paseo,
    ...options,
    env: envFor(d, envExtra),
  });
  return { root, home, a, b, room, envFor, launch };
}

/** Sends a raw rooms command over owner.json socket. */
function rawRooms(root, request) {
  return loseAnswer({ args: [path.join(root, 'runtime', 'owner.json')] }, { op: 'rooms', ...request });
}

/**
 * Runs `rooms.mjs protect` inside a real pseudo-terminal (python3 pty) with clean env,
 * event-driven waiting for prompts, and guaranteed child cleanup + timeout.
 */
function runRoomsPty(t, root, steps, { args = ['protect'], timeoutMs = 15000, preWrite = '', chmodTty000 = false, allowTimeout = false } = {}) {
  const script = `
import os, pty, select, signal, subprocess, sys, termios, time, json

node = sys.argv[1]
cmd = sys.argv[2]
extra = json.loads(sys.argv[3])
pre_write = sys.argv[4]
chmod0 = sys.argv[5] == "1"
timeout_s = float(sys.argv[6])
master, slave = pty.openpty()
tty_path = os.ttyname(slave)
lflag_before = termios.tcgetattr(slave)[3]
if pre_write:
    os.write(master, pre_write.encode("utf-8"))
if chmod0:
    os.chmod(tty_path, 0o000)

def send_ev(obj):
    sys.stdout.write(json.dumps(obj) + "\\n")
    sys.stdout.flush()

proc = None
timed_out = False
try:
    env = {"PATH": "/usr/bin:/bin", "LANG": "C.UTF-8", "TERM": "xterm"}
    proc = subprocess.Popen(
        [node, cmd, *extra],
        stdin=slave, stdout=slave, stderr=slave,
        close_fds=True, env=env, preexec_fn=os.setsid,
    )
    os.close(slave)
    slave = -1

    os.set_blocking(master, False)
    os.set_blocking(sys.stdin.fileno(), False)
    in_buf = b""
    deadline = time.monotonic() + timeout_s
    while True:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            timed_out = True
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except OSError:
                proc.kill()
            break
        rlist = [master, sys.stdin.fileno()]
        try:
            r, _, _ = select.select(rlist, [], [], min(0.1, remaining))
        except OSError:
            break
        if master in r:
            try:
                data = os.read(master, 4096)
            except OSError:
                data = b""
            if not data:
                break
            send_ev({"out": data.decode("utf-8", "replace")})
        if sys.stdin.fileno() in r:
            try:
                chunk = os.read(sys.stdin.fileno(), 4096)
            except OSError:
                chunk = b""
            if chunk:
                in_buf += chunk
                while b"\\n" in in_buf:
                    line, in_buf = in_buf.split(b"\\n", 1)
                    msg = json.loads(line.decode("utf-8"))
                    if "write" in msg:
                        os.write(master, msg["write"].encode("utf-8"))
                    elif msg.get("ctrl") == "eof":
                        os.write(master, b"\\x04")
                    elif msg.get("ctrl") == "int":
                        os.write(master, b"\\x03")
                    if "ack" in msg:
                        send_ev({"ack": msg["ack"]})
        if proc.poll() is not None:
            while True:
                try:
                    data = os.read(master, 4096)
                    if not data:
                        break
                    send_ev({"out": data.decode("utf-8", "replace")})
                except OSError:
                    break
            break

    code = proc.wait(timeout=5)
    lflag_after = termios.tcgetattr(master)[3]
    send_ev({"exit": code, "timed_out": timed_out, "lflag_before": lflag_before, "lflag_after": lflag_after})
finally:
    if slave >= 0:
        os.close(slave)
    if chmod0:
        try:
            os.chmod(tty_path, 0o620)
        except OSError:
            pass
    os.close(master)
`;
  return new Promise((resolve, reject) => {
    const child = spawn('/usr/bin/python3', [
      '-u', '-c', script,
      process.execPath,
      path.join(root, 'runtime', 'rooms.mjs'),
      JSON.stringify(args),
      preWrite,
      chmodTty000 ? '1' : '0',
      String(timeoutMs / 1000),
    ], {
      env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let output = '', errOut = '', buf = '', exited = false, timedOut = false, exitCode = null;
    let lflagBefore = null, lflagAfter = null;
    let stepIndex = 0;
    let runningAction = false;
    const ackWaiters = new Map();
    const waitExit = new Promise(done => {
      child.once('exit', (code, signal) => {
        exited = true;
        for (const r of ackWaiters.values()) r();
        ackWaiters.clear();
        done({ code, signal });
      });
    });
    t.after(async () => {
      if (!exited) {
        child.kill('SIGKILL');
        await waitExit;
      }
    });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs + 5000);

    const sendWithAck = payload => new Promise(done => {
      if (exited) return done();
      const id = stepIndex;
      ackWaiters.set(id, done);
      child.stdin.write(JSON.stringify({ ...payload, ack: id }) + '\n');
    });

    const checkSteps = async () => {
      if (runningAction || exited || stepIndex >= steps.length) return;
      const step = steps[stepIndex];
      if (step.waitFor && !step.waitFor(output)) return;
      runningAction = true;
      stepIndex++;
      try {
        if (step.wait) await step.wait;
        if (exited) return;
        if (step.before) await step.before(output);
        if (step.write !== undefined) await sendWithAck({ write: step.write });
        else if (step.ctrl) await sendWithAck({ ctrl: step.ctrl });
        if (step.after) await step.after(output);
      } catch (err) {
        clearTimeout(timer);
        child.kill('SIGKILL');
        reject(err);
        return;
      } finally {
        runningAction = false;
      }
      void checkSteps();
    };

    child.stdout.on('data', chunk => {
      buf += chunk.toString('utf8');
      for (let nl; (nl = buf.indexOf('\n')) >= 0;) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const ev = JSON.parse(line);
        if (ev.out !== undefined) {
          output += ev.out;
          void checkSteps();
        }
        if (ev.ack !== undefined) {
          const waiter = ackWaiters.get(ev.ack);
          if (waiter) {
            ackWaiters.delete(ev.ack);
            waiter();
          }
        }
        if (ev.exit !== undefined) {
          exitCode = ev.exit;
          if (ev.timed_out) timedOut = true;
          if (ev.lflag_before !== undefined) lflagBefore = ev.lflag_before;
          if (ev.lflag_after !== undefined) lflagAfter = ev.lflag_after;
        }
      }
    });
    child.stderr.on('data', chunk => { errOut += chunk.toString('utf8'); });
    void waitExit.then(({ code, signal }) => {
      clearTimeout(timer);
      if (timedOut && !allowTimeout) {
        reject(new Error(`PTY rooms protect timed out after ${timeoutMs}ms (signal=${signal}). Output so far:\n${output}\nStderr:\n${errOut}`));
        return;
      }
      resolve({ code: exitCode ?? code, output, stderr: errOut, stepsCompleted: stepIndex, timedOut, lflagBefore, lflagAfter });
    });
  });
}

test('T1: tied and unsupported storages print their sentence and end without changes', async t => {
  const { home, a, room, launch } = makeFixture(t);
  await saveSeat({ root: a.storage, room, agentId: 'agent-a' });

  // Unsupported (non-Linux)
  const unsup = launch(a, {}, { tieOptions: { platform: 'darwin' } });
  await allPoll(room, ['agent-a']);
  await quietSeat(room);
  const beforeUnsup = snapshot(a.storage);
  const resUnsup = await runRooms(a.storage, ['protect']);
  assert.equal(resUnsup.code, 0, resUnsup.stderr);
  assert.match(resUnsup.stdout, /Linux/i);
  assert.equal(fs.existsSync(bindingFile(a.storage)), false);
  assert.deepEqual(snapshot(a.storage), beforeUnsup);
  // Extra arguments to rooms protect are refused with Usage.
  const badArgs = await runRooms(a.storage, ['protect', 'extra']);
  assert.notEqual(badArgs.code, 0);
  assert.match(badArgs.stderr, /^Usage:/);
  await unsup.cleanup();

  // Tied
  room.pollMs = 20;
  bind(home, a);
  const since = Date.now();
  const tied = launch(a);
  await allPoll(room, ['agent-a'], since);
  await quietSeat(room);
  const beforeTied = snapshot(a.storage);
  const beforeList = snapshot(tiesDir(home));
  const resTied = await runRooms(a.storage, ['protect']);
  assert.equal(resTied.code, 0, resTied.stderr);
  assert.match(resTied.stdout, /Guards are already on for this storage\./);
  assert.deepEqual(snapshot(a.storage), beforeTied);
  assert.deepEqual(snapshot(tiesDir(home)), beforeList);
});

test('T2: without a terminal, rooms protect shows the report, asks nothing, changes nothing, and exits with an error', async t => {
  const { home, a, room, launch } = makeFixture(t);
  await saveSeat({ root: a.storage, room, agentId: 'agent-a' });
  const plugin = launch(a, { PASEO_CLI: '/custom/paseo' });
  await allPoll(room, ['agent-a']);
  await quietSeat(room);

  const beforeRoot = snapshot(a.storage);
  const beforeHome = snapshot(home);
  const res = await runRooms(a.storage, ['protect'], 'yes\n');
  assert.notEqual(res.code, 0);
  assert.ok(res.stdout.includes(a.daemon_home), `report names Paseo home: ${res.stdout}`);
  assert.ok(res.stdout.includes(a.storage), `report names storage: ${res.stdout}`);
  assert.ok(res.stdout.includes(a.share_folder), `report names share folder: ${res.stdout}`);
  assert.ok(res.stdout.includes('agent-a'), `report names seat agent: ${res.stdout}`);
  assert.ok(res.stdout.includes('Fake room'), `report names seat room: ${res.stdout}`);
  assert.match(res.stdout, /PASEO_CLI/i);
  assert.match(res.stderr, /terminal/i);
  assert.doesNotMatch(res.stdout, /Type "yes"/);
  assert.equal(fs.existsSync(bindingFile(a.storage)), false);
  assert.equal(fs.existsSync(listFile(home, a.storage)), false);
  assert.deepEqual(snapshot(a.storage), beforeRoot);
  assert.deepEqual(snapshot(home), beforeHome);
  await plugin.cleanup();
});

test('T3: interactive terminal rejects no, YES, y, empty line, EOF, and Ctrl-C with zero disk changes', async t => {
  const { home, a, room, launch } = makeFixture(t);
  await saveSeat({ root: a.storage, room, agentId: 'agent-a' });
  const plugin = launch(a);
  await allPoll(room, ['agent-a']);
  await quietSeat(room);

  const waitPrompt = out => out.includes(a.storage) && /Type "yes"/i.test(out);
  const cases = [
    ['no', [{ waitFor: waitPrompt, write: 'no\n' }]],
    ['YES', [{ waitFor: waitPrompt, write: 'YES\n' }]],
    ['y', [{ waitFor: waitPrompt, write: 'y\n' }]],
    ['empty', [{ waitFor: waitPrompt, write: '\n' }]],
    ['eof', [{ waitFor: waitPrompt, ctrl: 'eof' }]],
    ['ctrl-c', [{ waitFor: waitPrompt, ctrl: 'int' }]],
  ];
  for (const [label, steps] of cases) {
    const beforeRoot = snapshot(a.storage);
    const beforeHome = snapshot(home);
    const res = await runRoomsPty(t, a.storage, steps);
    assert.equal(res.stepsCompleted, 1, `${label}: prompt did not appear:\n${res.output}`);
    assert.notEqual(res.code, 0, `${label}: expected non-zero exit`);
    assert.equal(fs.existsSync(bindingFile(a.storage)), false, `${label}: no daemon.json`);
    assert.equal(fs.existsSync(listFile(home, a.storage)), false, `${label}: no list file`);
    assert.deepEqual(snapshot(a.storage), beforeRoot, `${label}: storage unchanged`);
    assert.deepEqual(snapshot(home), beforeHome, `${label}: home unchanged`);
  }
  await plugin.cleanup();
});

test('T4: change between report and yes changes nothing, returns new report, and asks again; plugin does not block while waiting', async t => {
  const { home, a, b, room, launch } = makeFixture(t);
  await saveSeat({ root: a.storage, room, agentId: 'agent-a' });
  const plugin = launch(a);
  await allPoll(room, ['agent-a']);
  await quietSeat(room);

  // Direct two-request check: mutate list files between check and apply -> state: changed, nothing tied.
  const first = await rawRooms(a.storage, { command: 'protect', action: 'check' });
  assert.equal(first.error, undefined);
  assert.equal(first.result.state, 'ready');
  assert.match(first.result.sha256, /^[0-9a-f]{64}$/);
  writeList(home, b);
  const beforeApply = snapshot(a.storage);
  const beforeTies = snapshot(tiesDir(home));
  const changed = await rawRooms(a.storage, { command: 'protect', action: 'apply', sha256: first.result.sha256 });
  assert.equal(changed.error, undefined);
  assert.equal(changed.result.state, 'changed');
  assert.notEqual(changed.result.sha256, first.result.sha256);
  assert.equal(fs.existsSync(bindingFile(a.storage)), false);
  assert.deepEqual(snapshot(a.storage), beforeApply);
  assert.deepEqual(snapshot(tiesDir(home)), beforeTies);

  // Interactive PTY: while waiting at the prompt, `rooms status` answers right away (no blocked socket),
  // and adding a new list file before `yes` causes a second prompt; answering `no` leaves disk unchanged.
  const c = desktop(home, 'c', path.join(home, 'storage-c'), path.join(home, 'share-c'));
  let promptCount = 0;
  const countPrompts = out => (out.match(/Type "yes"/gi) ?? []).length;
  const beforePtyRoot = snapshot(a.storage);
  const res = await runRoomsPty(t, a.storage, [
    {
      waitFor: out => countPrompts(out) >= 1,
      before: async () => {
        promptCount = 1;
        // Plugin must serve other commands immediately while the user is thinking.
        const st = await runRooms(a.storage, ['status']);
        assert.equal(st.code, 0, st.stderr);
        assert.ok(st.stdout.includes('agent-a'));
        // Change something the report is based on before the user says yes.
        writeList(home, b, c);
      },
      write: 'yes\n',
    },
    {
      waitFor: out => countPrompts(out) >= 2,
      before: () => { promptCount = 2; },
      write: 'no\n',
    },
  ]);
  assert.equal(promptCount, 2, `expected second prompt after change:\n${res.output}`);
  assert.notEqual(res.code, 0);
  assert.equal(fs.existsSync(bindingFile(a.storage)), false);
  assert.equal(fs.existsSync(listFile(home, a.storage)), false);
  assert.deepEqual(snapshot(a.storage), beforePtyRoot);
  await plugin.cleanup();
});

test('T5: guard A refuses foreign AC_COWORK_URL, foreign saved seat, and unreadable seat, naming the agent', async t => {
  // Foreign AC_COWORK_URL
  {
    const { home, a, room, launch } = makeFixture(t);
    await saveSeat({ root: a.storage, room, agentId: 'agent-a' });
    const plugin = launch(a, { AC_COWORK_URL: 'https://other.invalid' });
    await allPoll(room, ['agent-a']);
    await quietSeat(room);
    const before = snapshot(a.storage);
    const res = await runRooms(a.storage, ['protect']);
    assert.notEqual(res.code, 0);
    assert.match(res.stderr, /central_origin_mismatch/);
    assert.doesNotMatch(res.stdout, /Type "yes"/);
    assert.equal(fs.existsSync(bindingFile(a.storage)), false);
    assert.deepEqual(snapshot(a.storage), before);
    await plugin.cleanup();
  }

  // Foreign seat origin
  {
    const { home, a, room, launch } = makeFixture(t);
    const connId = await saveSeat({ root: a.storage, room, agentId: 'agent-foreign' });
    changeRecord(a.storage, 'agent-foreign', connId, { origin: 'https://other.invalid' });
    const plugin = launch(a);
    await allPoll(room, ['agent-foreign']);
    await quietSeat(room);
    const before = snapshot(a.storage);
    const checked = await rawRooms(a.storage, { command: 'protect', action: 'check' });
    assert.equal(checked.result.state, 'refused');
    assert.equal(checked.result.code, 'central_origin_mismatch');
    assert.ok(checked.result.message.includes('agent-foreign'), checked.result.message);
    const res = await runRooms(a.storage, ['protect']);
    assert.notEqual(res.code, 0);
    assert.ok(res.stderr.includes('agent-foreign') || res.stdout.includes('agent-foreign'));
    assert.doesNotMatch(res.stdout, /Type "yes"/);
    assert.equal(fs.existsSync(bindingFile(a.storage)), false);
    assert.equal(fs.existsSync(listFile(home, a.storage)), false);
    assert.deepEqual(snapshot(a.storage), before);
    await plugin.cleanup();
  }

  // Unreadable seat credential (corrupt JSON and missing file)
  {
    const { home, a, room, launch } = makeFixture(t);
    const connId = await saveSeat({ root: a.storage, room, agentId: 'agent-broken' });
    fs.writeFileSync(recordFile(a.storage, 'agent-broken', connId), '{not-json');
    const plugin = launch(a);
    await until(() => plugin.lines.some(line => line.startsWith('started')), 'start with unreadable seat');
    const before = snapshot(a.storage);
    const checked = await rawRooms(a.storage, { command: 'protect', action: 'check' });
    assert.equal(checked.result.state, 'refused');
    assert.equal(checked.result.code, 'unreadable_seat');
    assert.ok(checked.result.message.includes('agent-broken'), checked.result.message);
    const res = await runRooms(a.storage, ['protect']);
    assert.notEqual(res.code, 0);
    assert.ok(res.stderr.includes('agent-broken') || res.stdout.includes('agent-broken'));
    assert.doesNotMatch(res.stdout, /Type "yes"/);
    assert.equal(fs.existsSync(bindingFile(a.storage)), false);
    assert.deepEqual(snapshot(a.storage), before);
    await plugin.cleanup();
  }
});

test('T6: settings refuse relative folder settings and linked home folder; default share folder switches dynamically', async t => {
  // Relative folder settings (PASEO_HOME, AC_COWORK_SHARE_DIR; PASEO_ROOMS_HOME checked via createProtect directly)
  for (const name of ['PASEO_HOME', 'AC_COWORK_SHARE_DIR']) {
    const { home, a, room, launch } = makeFixture(t);
    await saveSeat({ root: a.storage, room, agentId: 'agent-a' });
    const plugin = launch(a, { [name]: 'relative/path' });
    await allPoll(room, ['agent-a']);
    await quietSeat(room);
    const before = snapshot(a.storage);
    const checked = await rawRooms(a.storage, { command: 'protect', action: 'check' });
    assert.equal(checked.error, undefined, JSON.stringify(checked.error));
    assert.equal(checked.result.state, 'refused');
    assert.equal(checked.result.code, 'invalid_folder_setting');
    assert.ok(checked.result.message.includes(name), checked.result.message);
    assert.equal(fs.existsSync(bindingFile(a.storage)), false);
    assert.deepEqual(snapshot(a.storage), before);
    await plugin.cleanup();
  }
  {
    const { home, a, envFor } = makeFixture(t);
    const protect = createProtect({
      root: a.storage,
      env: envFor(a, { PASEO_ROOMS_HOME: 'relative/storage' }),
      cabinetHome: home,
      bindings: { list: () => [] },
      initialState: 'untied',
    });
    const checked = await protect.check();
    assert.equal(checked.state, 'refused');
    assert.equal(checked.code, 'invalid_folder_setting');
    assert.ok(checked.message.includes('PASEO_ROOMS_HOME'), checked.message);
  }

  // Trailing slashes normalize to the same canonical path
  {
    const { home, a, room, launch } = makeFixture(t);
    await saveSeat({ root: a.storage, room, agentId: 'agent-a' });
    const pluginPlain = launch(a);
    await allPoll(room, ['agent-a']);
    const rPlain = await rawRooms(a.storage, { command: 'protect', action: 'check' });
    assert.equal(rPlain.result.state, 'ready');
    await pluginPlain.cleanup();

    const pluginSlash = launch(a, Object.fromEntries(folderSettings.map(name => [name, (name === 'PASEO_HOME' ? a.daemon_home : name === 'PASEO_ROOMS_HOME' ? a.storage : a.share_folder) + '/'])));
    const since = Date.now();
    await allPoll(room, ['agent-a'], since);
    const rSlash = await rawRooms(a.storage, { command: 'protect', action: 'check' });
    assert.equal(rSlash.result.state, 'ready');
    assert.equal(rSlash.result.report.paseo_home, rPlain.result.report.paseo_home);
    assert.equal(rSlash.result.report.storage, rPlain.result.report.storage);
    assert.equal(rSlash.result.report.share_folder, rPlain.result.report.share_folder);
    await pluginSlash.cleanup();
  }

  // Linked account home folder
  {
    const { home, a, room, launch } = makeFixture(t);
    const linked = path.join(home, 'linked-home');
    fs.symlinkSync(home, linked);
    await saveSeat({ root: a.storage, room, agentId: 'agent-a' });
    const plugin = launch(a, {}, { cabinetHome: linked });
    await allPoll(room, ['agent-a']);
    await quietSeat(room);
    const before = snapshot(a.storage);
    const checked = await rawRooms(a.storage, { command: 'protect', action: 'check' });
    assert.equal(checked.result.state, 'refused');
    assert.equal(checked.result.code, 'linked_home_folder');
    assert.ok(checked.result.message.includes(linked), checked.result.message);
    assert.ok(checked.result.message.includes(home), checked.result.message);
    assert.equal(fs.existsSync(bindingFile(a.storage)), false);
    assert.deepEqual(snapshot(a.storage), before);
    await plugin.cleanup();
  }

  // Default share folder selection on untied storage (legacy cowork-share vs current .local/share/au-cowork-share)
  {
    const { home, a, room, launch } = makeFixture(t, { legacy: true });
    fs.mkdirSync(a.share_folder, { mode: 0o700 });
    await saveSeat({ root: a.storage, room, agentId: 'agent-a' });
    const plugin = launch(a);
    await allPoll(room, ['agent-a']);
    const first = await rawRooms(a.storage, { command: 'protect', action: 'check' });
    assert.equal(first.result.state, 'ready');
    assert.equal(first.result.report.share_folder, a.share_folder);
    const current = path.join(home, '.local', 'share', 'au-cowork-share');
    fs.mkdirSync(current, { recursive: true, mode: 0o700 });
    const second = await rawRooms(a.storage, { command: 'protect', action: 'check' });
    assert.equal(second.result.state, 'ready');
    assert.equal(second.result.report.share_folder, current);
    assert.notEqual(second.result.sha256, first.result.sha256);
    await plugin.cleanup();
  }
});

test('T7: guard B refuses unsafe Node, unsafe storage folders, and unusable Paseo CLI', async t => {
  // Unsafe Node
  {
    const { home, a, room, launch } = makeFixture(t);
    await saveSeat({ root: a.storage, room, agentId: 'agent-a' });
    const plugin = launch(a, {}, { protectOptions: { programOptions: { execPath: '/var/tmp/not-safe-node' } } });
    await allPoll(room, ['agent-a']);
    await quietSeat(room);
    const before = snapshot(a.storage);
    const checked = await rawRooms(a.storage, { command: 'protect', action: 'check' });
    assert.equal(checked.result.state, 'refused');
    assert.equal(checked.result.code, 'node_not_found');
    assert.doesNotMatch(checked.result.message, /node_not_found:\s*node_not_found:/);
    assert.doesNotMatch(checked.result.report.text, /node_not_found:\s*node_not_found:/);
    assert.equal(fs.existsSync(bindingFile(a.storage)), false);
    assert.deepEqual(snapshot(a.storage), before);
    await plugin.cleanup();
  }

  // Unsafe folder above storage (/var/tmp)
  {
    const root = scratch(t, false); // in /var/tmp
    const home = path.dirname(root);
    const d = desktop(home, 'v', root, path.join(home, 'share-v'));
    const room = new FakeRoom({ origin });
    await saveSeat({ root, room, agentId: 'agent-a' });
    const plugin = startPlugin(t, root, room, {
      cabinetHome: home,
      env: { AC_COWORK_URL: origin, PASEO_HOME: d.daemon_home, PASEO_ROOMS_HOME: root, AC_COWORK_SHARE_DIR: d.share_folder, [ROOT_OVERRIDE]: path.join(home, 'incidents-v') },
    });
    await allPoll(room, ['agent-a']);
    await quietSeat(room);
    const before = snapshot(root);
    const checked = await rawRooms(root, { command: 'protect', action: 'check' });
    assert.equal(checked.result.state, 'refused');
    assert.equal(checked.result.code, 'unsafe_runtime');
    assert.equal(fs.existsSync(bindingFile(root)), false);
    assert.deepEqual(snapshot(root), before);
    await plugin.cleanup();
  }

  // Unusable Paseo CLI refuses under Guard B (without a doubled error code or reload advice) and ties nothing
  {
    const { home, a, room, launch } = makeFixture(t);
    await saveSeat({ root: a.storage, room, agentId: 'agent-a' });
    const plugin = launch(a, {}, { protectOptions: { programOptions: { entry: '/var/tmp/not-a-worker.js' } } });
    await allPoll(room, ['agent-a']);
    await quietSeat(room);
    const before = snapshot(a.storage);
    const checked = await rawRooms(a.storage, { command: 'protect', action: 'check' });
    assert.equal(checked.result.state, 'refused', JSON.stringify(checked.result));
    assert.equal(checked.result.code, 'paseo_cli_not_found');
    assert.equal(checked.result.report.b.ok, false);
    assert.equal(checked.result.report.b.paseo_cli_warning, null);
    assert.match(checked.result.message, /Cannot identify the running CLI/);
    assert.match(checked.result.message, /With the guards on, messages would not wake agents after a start of Paseo until the first activity\./);
    assert.match(checked.result.message, /Nothing was changed, and this storage goes on as before\./);
    assert.match(checked.result.message, /After the repair, run "rooms protect" again\./);
    assert.doesNotMatch(checked.result.message, /paseo_cli_not_found:\s*paseo_cli_not_found:/);
    assert.doesNotMatch(checked.result.message, /reload the plugin/i);
    assert.doesNotMatch(checked.result.report.text, /warning, does not refuse/i);
    assert.equal(fs.existsSync(bindingFile(a.storage)), false);
    assert.equal(fs.existsSync(listFile(home, a.storage)), false);
    assert.deepEqual(snapshot(a.storage), before);
    await plugin.cleanup();
  }
});

test('T7b: guard B shows "Paseo command: ok" when the running Paseo CLI passes', async t => {
  const { home, a, room, launch } = makeFixture(t);
  await saveSeat({ root: a.storage, room, agentId: 'agent-a' });
  const base = path.join(home, 'fake-paseo');
  const entry = path.join(base, 'node_modules/@getpaseo/server/dist/server/server/plugins/plugin-process.js');
  const cli = path.join(base, 'node_modules/@getpaseo/cli/bin/paseo');
  for (const file of [entry, cli]) {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, '#!/usr/bin/env node\n', { mode: 0o700 });
  }
  const plugin = launch(a, {}, { protectOptions: { programOptions: { entry, execPath: '/usr/bin/node', electron: false } } });
  await allPoll(room, ['agent-a']);
  const checked = await rawRooms(a.storage, { command: 'protect', action: 'check' });
  assert.equal(checked.result.state, 'ready', JSON.stringify(checked.result));
  assert.equal(checked.result.report.b.ok, true);
  assert.equal(checked.result.report.b.paseo_cli, cli);
  assert.equal(checked.result.report.b.paseo_cli_warning, null);
  assert.match(checked.result.report.text, new RegExp(`Paseo command: ok \\(${cli.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\)`));
  await plugin.cleanup();
});

test('T8: guard C explains Codex without refusing, guard D notes PASEO_CLI, and terminal output strips control characters', async t => {
  const { home, a, room, launch } = makeFixture(t);
  room.name = 'Ops\x1b[31mRoom\r\x07';
  await saveSeat({ root: a.storage, room, agentId: 'agent-codex' });
  const plugin = launch(a, { PASEO_CLI: '/opt/custom/paseo\x1b[2J' });
  const paseo = new FakePaseo(plugin, { 'agent-codex': { provider: 'codex' }, other: {} });
  await allPoll(room, ['agent-codex']);
  await shimSettings(plugin, 'agent-codex', { provider: 'codex' });
  await paseo.endTurn('other');

  const checked = await rawRooms(a.storage, { command: 'protect', action: 'check' });
  assert.equal(checked.result.state, 'ready', JSON.stringify(checked.result));
  assert.match(checked.result.report.text, /when a file is sent/i);
  assert.match(checked.result.report.text, /Codex/i);
  assert.match(checked.result.report.text, /root/i);
  assert.match(checked.result.report.text, /shell command/i);
  assert.match(checked.result.report.text, /PASEO_CLI.*ignored/i);
  assert.equal(checked.result.report.text.includes('\x1b'), false, 'no ESC in report');
  assert.equal(checked.result.report.text.includes('\r'), false, 'no CR in report');
  assert.equal(checked.result.report.text.includes('\x07'), false, 'no BEL in report');

  const cli = await runRooms(a.storage, ['protect']);
  assert.equal(cli.stdout.includes('\x1b'), false, 'no ESC in CLI stdout');
  assert.equal(cli.stderr.includes('\x1b'), false, 'no ESC in CLI stderr');
  await plugin.cleanup();
});

test('T9: guard E refuses share/storage overlaps in both directions, owner clash, and unreadable list files with nothing changed', async t => {
  const { home, a, b, room, launch } = makeFixture(t);
  await saveSeat({ root: a.storage, room, agentId: 'agent-a' });
  const plugin = launch(a);
  await allPoll(room, ['agent-a']);

  // Share overlaps another storage
  await quietSeat(room);
  for (const storage of [a.share_folder, path.join(a.share_folder, 'kept'), home]) {
    writeList(home, b, { ...b, storage });
    const before = snapshot(a.storage);
    const checked = await rawRooms(a.storage, { command: 'protect', action: 'check' });
    assert.equal(checked.result.state, 'refused');
    assert.equal(checked.result.code, 'share_folder_refused');
    assert.deepEqual(snapshot(a.storage), before);
  }

  // Another storage's share overlaps our storage
  writeList(home, { ...b, share_folder: path.join(a.storage, 'incoming') });
  assert.equal((await rawRooms(a.storage, { command: 'protect', action: 'check' })).result.code, 'share_folder_refused');

  // Same server_id for another Paseo home
  writeList(home, { ...b, server_id: a.server_id });
  assert.equal((await rawRooms(a.storage, { command: 'protect', action: 'check' })).result.code, 'storage_owner_mismatch');

  // Damaged sibling list file
  writeList(home, b);
  fs.writeFileSync(listFile(home, b.storage), '{broken');
  assert.equal((await rawRooms(a.storage, { command: 'protect', action: 'check' })).result.code, 'unsafe_daemon_record');

  assert.equal(fs.existsSync(bindingFile(a.storage)), false);
  await plugin.cleanup();
});

test('T10: R2 refusal after yes leaves Rooms running untied with its seats', async t => {
  const { home, a, b, room, launch } = makeFixture(t);
  await saveSeat({ root: a.storage, room, agentId: 'agent-a' });
  let planted = false;
  const plugin = launch(a, {}, {
    tieOptions: {
      afterStep(step) {
        if (step === 3 && !planted) {
          planted = true;
          // Plant a colliding sibling list file right before step 4 so R2 undoes and refuses.
          writeRecord(listFile(home, a.share_folder), { ...b, storage: a.share_folder });
        }
      },
    },
  });
  await allPoll(room, ['agent-a']);

  const waitPrompt = out => out.includes(a.storage) && /Type "yes"/i.test(out);
  const res = await runRoomsPty(t, a.storage, [{ waitFor: waitPrompt, write: 'yes\n' }]);
  assert.equal(planted, true, 'afterStep ran during tieStorage');
  assert.notEqual(res.code, 0);
  assert.match(res.output, /share_folder_refused/);
  assert.equal(fs.existsSync(bindingFile(a.storage)), false, 'tie undone');
  assert.equal(fs.existsSync(listFile(home, a.storage)), false, 'own list file undone');

  // Rooms stays untied and seats continue polling; status does NOT say guards switched on at next start.
  const st = await runRooms(a.storage, ['status']);
  assert.equal(st.code, 0, st.stderr);
  assert.doesNotMatch(st.stdout, /Guards are switched on at the next start\./);
  const afterRefusal = Date.now();
  room.post('postMessage', 'still untied and alive');
  await allPoll(room, ['agent-a'], afterRefusal);
  const settings = await shimSettings(plugin, 'agent-a');
  assert.equal(settings.env.PATH, undefined, 'still running untied');
  await plugin.cleanup();
});

test('T10b: R2 owner-clash and unsafe-list refusals after yes undo the tie and keep Rooms running untied', async t => {
  const cases = [
    {
      name: 'owner clash (same server_id)',
      code: /storage_owner_mismatch/,
      plant: (home, a, b) => writeRecord(listFile(home, b.storage), { ...b, server_id: a.server_id }),
    },
    {
      name: 'unsafe sibling list file (mode 0644)',
      code: /unsafe_daemon_record/,
      plant: (home, a, b) => {
        const file = listFile(home, b.storage);
        writeRecord(file, b);
        fs.chmodSync(file, 0o644);
      },
    },
  ];
  for (const item of cases) {
    const { home, a, b, room, launch } = makeFixture(t);
    await saveSeat({ root: a.storage, room, agentId: 'agent-a' });
    let planted = false;
    const plugin = launch(a, {}, {
      tieOptions: {
        afterStep(step) {
          if (step === 3 && !planted) {
            planted = true;
            item.plant(home, a, b);
          }
        },
      },
    });
    await allPoll(room, ['agent-a']);

    const waitPrompt = out => out.includes(a.storage) && /Type "yes"/i.test(out);
    const res = await runRoomsPty(t, a.storage, [{ waitFor: waitPrompt, write: 'yes\n' }]);
    assert.equal(planted, true, `${item.name}: afterStep ran during tieStorage`);
    assert.notEqual(res.code, 0, `${item.name}: non-zero exit`);
    assert.match(res.output, item.code, `${item.name}: ${res.output}`);
    assert.equal(fs.existsSync(bindingFile(a.storage)), false, `${item.name}: tie undone`);
    assert.equal(fs.existsSync(listFile(home, a.storage)), false, `${item.name}: own list file undone`);

    const st = await runRooms(a.storage, ['status']);
    assert.equal(st.code, 0, st.stderr);
    assert.doesNotMatch(st.stdout, /Guards are switched on at the next start\./);
    const afterRefusal = Date.now();
    room.post('postMessage', `still untied (${item.name})`);
    await allPoll(room, ['agent-a'], afterRefusal);
    assert.equal((await shimSettings(plugin, 'agent-a')).env.PATH, undefined, `${item.name}: still untied`);
    await plugin.cleanup();
  }
});

test('T11: after yes before reload status & second protect; after reload all guards on and seats + unread messages preserved', async t => {
  const { home, a, room, launch } = makeFixture(t);
  await saveSeat({ root: a.storage, room, agentId: 'agent-a' });
  await saveSeat({ root: a.storage, room, agentId: 'agent-b' });
  const plugin = launch(a);
  await allPoll(room, ['agent-a', 'agent-b']);

  // Post an unread message while still untied.
  const beforeMsg = Date.now();
  room.post('postMessage', 'unread-before-protect');
  await allPoll(room, ['agent-a', 'agent-b'], beforeMsg);

  const waitPrompt = out => out.includes(a.storage) && /Type "yes"/i.test(out);
  const res = await runRoomsPty(t, a.storage, [{ waitFor: waitPrompt, write: 'yes\n' }]);
  assert.equal(res.code, 0, res.output);
  assert.match(res.output, /paseo plugin reload paseo-rooms/);
  assert.match(res.output, /quiet/i);
  assert.match(res.output, /opened again/i);
  assert.equal(fs.existsSync(bindingFile(a.storage)), true);
  assert.equal(fs.existsSync(listFile(home, a.storage)), true);

  // Before reload: still running untied; status shows the pending sentence; second protect asks nothing.
  assert.equal((await shimSettings(plugin, 'agent-a')).env.PATH, undefined);
  const stBefore = await runRooms(a.storage, ['status']);
  assert.equal(stBefore.code, 0, stBefore.stderr);
  assert.ok(stBefore.stdout.trimEnd().endsWith('Guards are switched on at the next start.'), stBefore.stdout);
  const secondProtect = await runRooms(a.storage, ['protect']);
  assert.equal(secondProtect.code, 0, secondProtect.stderr);
  assert.match(secondProtect.stdout, /Guards are switched on at the next start\./);
  assert.doesNotMatch(secondProtect.stdout, /Type "yes"/);

  // Reload plugin on the same storage and cabinetHome (without autoBind).
  await plugin.cleanup();
  const reloadAt = Date.now();
  const reloaded = launch(a, {}, { fresh: true });
  await allPoll(room, ['agent-a', 'agent-b'], reloadAt);

  // Guards are ON!
  const tiedSettings = await shimSettings(reloaded, 'agent-a');
  assert.equal(tiedSettings.env.PATH, '/dev/null');
  assert.equal(tiedSettings.env.NODE_OPTIONS, '');
  assert.equal(fs.readFileSync(path.join(a.storage, 'runtime', 'rooms.mjs'), 'utf8').split('\n')[0], '#!/usr/bin/node', 'the Node of the Paseo that the test gave the plugin');

  // Unread message from before protect is still there!
  const shim = new ShimClient(tiedSettings);
  stopBeforeRemoval(t, () => shim.close());
  await shim.open();
  const msgs = await shim.call('ac_messages');
  assert.ok(msgs.messages.some(m => m.text === 'unread-before-protect'), JSON.stringify(msgs));

  // Status no longer prints pending-reload line; protect says guards are on.
  const stAfter = await runRooms(a.storage, ['status']);
  assert.equal(stAfter.code, 0, stAfter.stderr);
  assert.doesNotMatch(stAfter.stdout, /Guards are switched on at the next start\./);
  const protectAfter = await runRooms(a.storage, ['protect']);
  assert.equal(protectAfter.code, 0, protectAfter.stderr);
  assert.match(protectAfter.stdout, /Guards are already on for this storage\./);
  await reloaded.cleanup();
});

test('T11b: second rooms protect before reload shows R4 error if tie was damaged after first protect', async t => {
  const { home, a, room, launch } = makeFixture(t);
  await saveSeat({ root: a.storage, room, agentId: 'agent-a' });
  const plugin = launch(a);
  await allPoll(room, ['agent-a']);

  const first = await rawRooms(a.storage, { command: 'protect', action: 'check' });
  assert.equal(first.result.state, 'ready');
  const applied = await rawRooms(a.storage, { command: 'protect', action: 'apply', sha256: first.result.sha256 });
  assert.equal(applied.result.state, 'applied');

  // Damage daemon.json before reload.
  fs.writeFileSync(bindingFile(a.storage), '{damaged');
  const again = await runRooms(a.storage, ['protect']);
  assert.notEqual(again.code, 0);
  assert.match(again.stderr, /unsafe_daemon_record/);
  assert.match(again.stderr, /mv -n/);
  await plugin.cleanup();
});

test('T12: two concurrent apply requests serialize so only one ties and the second sees pending_reload', async t => {
  const { home, a, room, launch } = makeFixture(t);
  await saveSeat({ root: a.storage, room, agentId: 'agent-a' });
  let tieCalls = 0;
  let activeApplies = 0;
  let maxConcurrent = 0;
  let applyRequests = 0;
  let pauseApply = false;
  const applyGate = Promise.withResolvers();
  const enteredFirst = Promise.withResolvers();
  const plugin = launch(a, {}, {
    tieOptions: {
      afterStep(step) {
        if (step === 1) tieCalls++;
      },
    },
    protectOptions: {
      onApplyRequest() {
        applyRequests++;
      },
      async onApplyEnter() {
        activeApplies++;
        if (activeApplies > maxConcurrent) maxConcurrent = activeApplies;
        if (pauseApply) {
          pauseApply = false;
          enteredFirst.resolve();
          await applyGate.promise;
        }
      },
      onApplyExit() {
        activeApplies--;
      },
    },
  });
  await allPoll(room, ['agent-a']);

  const check = await rawRooms(a.storage, { command: 'protect', action: 'check' });
  assert.equal(check.result.state, 'ready');

  pauseApply = true;
  const req1 = rawRooms(a.storage, { command: 'protect', action: 'apply', sha256: check.result.sha256 });
  await enteredFirst.promise;
  const req2 = rawRooms(a.storage, { command: 'protect', action: 'apply', sha256: check.result.sha256 });
  await until(() => applyRequests >= 2, 'second apply request arrived');
  applyGate.resolve();

  const [res1, res2] = await Promise.all([req1, req2]);
  assert.equal(res1.error, undefined, JSON.stringify(res1));
  assert.equal(res2.error, undefined, JSON.stringify(res2));
  assert.deepEqual([res1.result.state, res2.result.state].sort(), ['applied', 'pending_reload']);
  assert.equal(tieCalls, 1, 'tieStorage called exactly once');
  assert.equal(maxConcurrent, 1, 'never more than one apply in flight');
  assert.equal(fs.existsSync(bindingFile(a.storage)), true);
  assert.equal(fs.existsSync(listFile(home, a.storage)), true);
  await plugin.cleanup();
});

test('T13 (F1): pre-typed text never answers the first or repeated question; fast yes after the question still counts', async t => {
  const countPrompts = out => (out.match(/Type "yes"/gi) ?? []).length;

  // (a) Pre-typed "yes\n" before the first question must be discarded.
  {
    const { home, a, room, launch } = makeFixture(t);
    await saveSeat({ root: a.storage, room, agentId: 'agent-a' });
    const plugin = launch(a);
    await allPoll(room, ['agent-a']);
    await quietSeat(room);
    const beforeRoot = snapshot(a.storage);
    const beforeHome = snapshot(home);
    const res = await runRoomsPty(t, a.storage, [
      { waitFor: out => countPrompts(out) >= 1, write: 'no\n' },
    ], { preWrite: 'yes\n' });
    assert.notEqual(res.code, 0, `pre-typed yes before Q1 must not tie:\n${res.output}`);
    assert.equal(fs.existsSync(bindingFile(a.storage)), false, 'no daemon.json after pre-typed yes');
    assert.equal(fs.existsSync(listFile(home, a.storage)), false, 'no list file after pre-typed yes');
    assert.deepEqual(snapshot(a.storage), beforeRoot);
    assert.deepEqual(snapshot(home), beforeHome);
    await plugin.cleanup();
  }

  // (b) Pre-typed partial "ye" before Q1 + "s\n" after Q1 must NOT count as "yes".
  {
    const { home, a, room, launch } = makeFixture(t);
    await saveSeat({ root: a.storage, room, agentId: 'agent-a' });
    const plugin = launch(a);
    await allPoll(room, ['agent-a']);
    await quietSeat(room);
    const res = await runRoomsPty(t, a.storage, [
      { waitFor: out => countPrompts(out) >= 1, write: 's\n' },
    ], { preWrite: 'ye' });
    assert.notEqual(res.code, 0, `partial pre-typed ye + s must not tie:\n${res.output}`);
    assert.equal(fs.existsSync(bindingFile(a.storage)), false);
    await plugin.cleanup();
  }

  // (c) Pre-typed "yes\n" while apply is held before the second (changed) question must be discarded.
  {
    const { home, a, b, room, launch } = makeFixture(t);
    await saveSeat({ root: a.storage, room, agentId: 'agent-a' });
    const enteredApply = Promise.withResolvers();
    const releaseApply = Promise.withResolvers();
    let held = false;
    const plugin = launch(a, {}, {
      protectOptions: {
        async onApplyEnter() {
          if (!held) {
            held = true;
            writeList(home, b);
            enteredApply.resolve();
            await releaseApply.promise;
          }
        },
      },
    });
    await allPoll(room, ['agent-a']);
    await quietSeat(room);
    const res = await runRoomsPty(t, a.storage, [
      { waitFor: out => countPrompts(out) >= 1, write: 'yes\n' },
      { wait: enteredApply.promise, write: 'yes\n', after: () => releaseApply.resolve() },
      { waitFor: out => countPrompts(out) >= 2, write: 'no\n' },
    ]);
    assert.equal(res.stepsCompleted, 3, `second question must wait for input after Q2:\n${res.output}`);
    assert.notEqual(res.code, 0, `pre-typed yes before Q2 must not tie:\n${res.output}`);
    assert.equal(fs.existsSync(bindingFile(a.storage)), false, 'no tie after pre-typed yes before Q2');
    await plugin.cleanup();
  }

  // (d) Fast "yes\n" typed right after Q2 (even when pre-typed text existed before Q1 and Q2) still ties!
  {
    const { home, a, b, room, launch } = makeFixture(t);
    await saveSeat({ root: a.storage, room, agentId: 'agent-a' });
    const enteredApply = Promise.withResolvers();
    const releaseApply = Promise.withResolvers();
    let held = false;
    const plugin = launch(a, {}, {
      protectOptions: {
        async onApplyEnter() {
          if (!held) {
            held = true;
            writeList(home, b);
            enteredApply.resolve();
            await releaseApply.promise;
          }
        },
      },
    });
    await allPoll(room, ['agent-a']);
    const res = await runRoomsPty(t, a.storage, [
      { waitFor: out => countPrompts(out) >= 1, write: 'yes\n' },
      { wait: enteredApply.promise, write: 'no\n', after: () => releaseApply.resolve() },
      { waitFor: out => countPrompts(out) >= 2, write: 'yes\n' },
    ], { preWrite: 'no\n' });
    assert.equal(res.stepsCompleted, 3, `all 3 steps should complete:\n${res.output}`);
    assert.equal(res.code, 0, `fast yes after Q2 must succeed:\n${res.output}`);
    assert.equal(fs.existsSync(bindingFile(a.storage)), true);
    assert.equal(fs.existsSync(listFile(home, a.storage)), true);
    await plugin.cleanup();
  }
});

test('T13b (F1 unreopenable TTY): chmod 000 terminal device shows question, drops early yes, accepts later yes, handles Ctrl-C and restores terminal mode', async t => {
  if (typeof process.getuid === 'function' && process.getuid() === 0) {
    t.diagnostic('running as root: chmod 000 on terminal device cannot simulate an unreopenable TTY; case could not be shown');
    return;
  }
  const countPrompts = out => (out.match(/Type "yes"/gi) ?? []).length;

  // (a) Early "yes\n" on chmod 000 PTY: question appears without blocking, early yes is dropped, "no\n" cancels, mode restored.
  {
    const { home, a, room, launch } = makeFixture(t);
    await saveSeat({ root: a.storage, room, agentId: 'agent-a' });
    const plugin = launch(a);
    await allPoll(room, ['agent-a']);
    await quietSeat(room);
    const beforeRoot = snapshot(a.storage);
    const beforeHome = snapshot(home);
    const res = await runRoomsPty(t, a.storage, [
      { waitFor: out => countPrompts(out) >= 1, write: 'no\n' },
    ], { preWrite: 'yes\n', chmodTty000: true, timeoutMs: 3000, allowTimeout: true });
    assert.equal(res.timedOut, false, `question did not appear on chmod 000 PTY:\n${res.output}`);
    assert.equal(res.stepsCompleted, 1, `prompt did not appear:\n${res.output}`);
    assert.notEqual(res.code, 0, `early yes must not tie:\n${res.output}`);
    assert.equal(res.lflagAfter, res.lflagBefore, `terminal mode not restored (before=${res.lflagBefore}, after=${res.lflagAfter})`);
    assert.equal(fs.existsSync(bindingFile(a.storage)), false);
    assert.deepEqual(snapshot(a.storage), beforeRoot);
    assert.deepEqual(snapshot(home), beforeHome);
    await plugin.cleanup();
  }

  // (b) Ctrl-C on chmod 000 PTY (with no pre-typed text): question appears, Ctrl-C ends cleanly, mode restored, disk unchanged.
  {
    const { home, a, room, launch } = makeFixture(t);
    await saveSeat({ root: a.storage, room, agentId: 'agent-a' });
    const plugin = launch(a);
    await allPoll(room, ['agent-a']);
    await quietSeat(room);
    const beforeRoot = snapshot(a.storage);
    const beforeHome = snapshot(home);
    const res = await runRoomsPty(t, a.storage, [
      { waitFor: out => countPrompts(out) >= 1, ctrl: 'int' },
    ], { chmodTty000: true, timeoutMs: 3000, allowTimeout: true });
    assert.equal(res.timedOut, false, `chmod 000 PTY blocked before question or ignored Ctrl-C:\n${res.output}`);
    assert.equal(res.stepsCompleted, 1, `prompt did not appear:\n${res.output}`);
    assert.notEqual(res.code, 0);
    assert.equal(res.lflagAfter, res.lflagBefore, `terminal mode not restored after Ctrl-C (before=${res.lflagBefore}, after=${res.lflagAfter})`);
    assert.equal(fs.existsSync(bindingFile(a.storage)), false);
    assert.deepEqual(snapshot(a.storage), beforeRoot);
    assert.deepEqual(snapshot(home), beforeHome);
    await plugin.cleanup();
  }

  // (c) Early "yes\n" dropped, then "yes\n" typed AFTER question on chmod 000 PTY ties cleanly and restores mode.
  {
    const { home, a, room, launch } = makeFixture(t);
    await saveSeat({ root: a.storage, room, agentId: 'agent-a' });
    const plugin = launch(a);
    await allPoll(room, ['agent-a']);
    const res = await runRoomsPty(t, a.storage, [
      { waitFor: out => countPrompts(out) >= 1, write: 'yes\n' },
    ], { preWrite: 'yes\n', chmodTty000: true, timeoutMs: 3000, allowTimeout: true });
    assert.equal(res.timedOut, false, `chmod 000 PTY blocked:\n${res.output}`);
    assert.equal(res.stepsCompleted, 1, `prompt did not appear:\n${res.output}`);
    assert.equal(res.code, 0, `yes after question must tie:\n${res.output}`);
    assert.equal(res.lflagAfter, res.lflagBefore, `terminal mode not restored (before=${res.lflagBefore}, after=${res.lflagAfter})`);
    assert.equal(fs.existsSync(bindingFile(a.storage)), true);
    assert.equal(fs.existsSync(listFile(home, a.storage)), true);
    await plugin.cleanup();
  }
});

test('T14 (F2): tieStorage error re-checks disk and reports untied, tied/unfinished, or unreadable truthfully', async t => {
  const waitPrompt = storage => out => out.includes(storage) && /Type "yes"/i.test(out);

  // (a) Error at step 1 (surely untied): exact sentence, no status notice.
  {
    const { home, a, room, launch } = makeFixture(t);
    await saveSeat({ root: a.storage, room, agentId: 'agent-a' });
    const plugin = launch(a, {}, {
      tieOptions: {
        afterStep(step) {
          if (step === 1) throw failure('tie_failed', 'simulated step 1 failure');
        },
      },
    });
    await allPoll(room, ['agent-a']);
    const res = await runRoomsPty(t, a.storage, [{ waitFor: waitPrompt(a.storage), write: 'yes\n' }]);
    assert.notEqual(res.code, 0);
    assert.ok(res.output.includes('Nothing was changed; Rooms goes on running untied.'), res.output);
    const st = await runRooms(a.storage, ['status']);
    assert.equal(st.code, 0, st.stderr);
    assert.doesNotMatch(st.stdout, /Guards are switched on at the next start\./);
    assert.equal(fs.existsSync(bindingFile(a.storage)), false);
    assert.equal(fs.existsSync(listFile(home, a.storage)), false);
    await plugin.cleanup();
  }

  // (b) Error after step 2 (unfinished tie on disk): never "Nothing was changed"; says tie is on disk and status shows line.
  {
    const { a, room, launch } = makeFixture(t);
    await saveSeat({ root: a.storage, room, agentId: 'agent-a' });
    const plugin = launch(a, {}, {
      tieOptions: {
        afterStep(step) {
          if (step === 2) throw failure('fsync_failed', 'simulated step 2 fsync failure');
        },
      },
    });
    await allPoll(room, ['agent-a']);
    const res = await runRoomsPty(t, a.storage, [{ waitFor: waitPrompt(a.storage), write: 'yes\n' }]);
    assert.notEqual(res.code, 0);
    assert.doesNotMatch(res.output, /Nothing was changed/, `must not claim nothing changed:\n${res.output}`);
    assert.match(res.output, /Guards are switched on at the next start\./, res.output);
    const st = await runRooms(a.storage, ['status']);
    assert.equal(st.code, 0, st.stderr);
    assert.match(st.stdout, /Guards are switched on at the next start\./, st.stdout);
    await plugin.cleanup();
  }

  // (c) Error after step 5 (full tie on disk): never "Nothing was changed"; says tie is on disk and status shows line.
  {
    const { a, room, launch } = makeFixture(t);
    await saveSeat({ root: a.storage, room, agentId: 'agent-a' });
    const plugin = launch(a, {}, {
      tieOptions: {
        afterStep(step) {
          if (step === 5) throw failure('fsync_failed', 'simulated step 5 fsync failure');
        },
      },
    });
    await allPoll(room, ['agent-a']);
    const res = await runRoomsPty(t, a.storage, [{ waitFor: waitPrompt(a.storage), write: 'yes\n' }]);
    assert.notEqual(res.code, 0);
    assert.doesNotMatch(res.output, /Nothing was changed/, `must not claim nothing changed:\n${res.output}`);
    assert.match(res.output, /Guards are switched on at the next start\./, res.output);
    const st = await runRooms(a.storage, ['status']);
    assert.equal(st.code, 0, st.stderr);
    assert.match(st.stdout, /Guards are switched on at the next start\./, st.stdout);
    await plugin.cleanup();
  }

  // (d) Error leaving tie damaged/unreadable: never "Nothing was changed"; says could not check and points to rooms protect.
  {
    const { a, room, launch } = makeFixture(t);
    await saveSeat({ root: a.storage, room, agentId: 'agent-a' });
    const plugin = launch(a, {}, {
      tieOptions: {
        afterStep(step) {
          if (step === 5) {
            fs.writeFileSync(bindingFile(a.storage), '{damaged');
            throw failure('fsync_failed', 'simulated write corruption');
          }
        },
      },
    });
    await allPoll(room, ['agent-a']);
    const res = await runRoomsPty(t, a.storage, [{ waitFor: waitPrompt(a.storage), write: 'yes\n' }]);
    assert.notEqual(res.code, 0);
    assert.doesNotMatch(res.output, /Nothing was changed/, `must not claim nothing changed:\n${res.output}`);
    assert.doesNotMatch(res.output, /Guards are switched on at the next start\./, res.output);
    assert.match(res.output, /could not check/i, res.output);
    assert.match(res.output, /rooms protect/, res.output);
    await plugin.cleanup();
  }
});

test('T15 (F3): rooms status promises guards only while tie is on disk, handles gone/damaged/unreadable safely, and adds no field when untouched', async t => {
  const { home, a, room, launch } = makeFixture(t);
  await saveSeat({ root: a.storage, room, agentId: 'agent-a' });
  const plugin = launch(a);
  await allPoll(room, ['agent-a']);

  // (a) Untouched untied storage: no protect_notice field at all.
  const untouchedRaw = await rawRooms(a.storage, { command: 'status' });
  assert.equal(untouchedRaw.error, undefined);
  assert.equal(Object.hasOwn(untouchedRaw.result, 'protect_notice'), false, JSON.stringify(untouchedRaw.result));

  // (b) Tie via check/apply: status promises guards at next start.
  const first = await rawRooms(a.storage, { command: 'protect', action: 'check' });
  assert.equal(first.result.state, 'ready');
  assert.equal((await rawRooms(a.storage, { command: 'protect', action: 'apply', sha256: first.result.sha256 })).result.state, 'applied');
  const stTied = await runRooms(a.storage, ['status']);
  assert.equal(stTied.code, 0, stTied.stderr);
  assert.match(stTied.stdout, /Guards are switched on at the next start\./);

  // (c) Tie and list file removed: status drops the line and the field.
  fs.rmSync(bindingFile(a.storage));
  fs.rmSync(listFile(home, a.storage));
  const goneRaw = await rawRooms(a.storage, { command: 'status' });
  assert.equal(goneRaw.error, undefined);
  assert.equal(Object.hasOwn(goneRaw.result, 'protect_notice'), false, JSON.stringify(goneRaw.result));
  const stGone = await runRooms(a.storage, ['status']);
  assert.equal(stGone.code, 0, stGone.stderr);
  assert.doesNotMatch(stGone.stdout, /Guards are switched on at the next start\./);

  // (d) Re-tie, then damage daemon.json: status must NOT promise guards and must NOT fail.
  const second = await rawRooms(a.storage, { command: 'protect', action: 'check' });
  assert.equal(second.result.state, 'ready');
  assert.equal((await rawRooms(a.storage, { command: 'protect', action: 'apply', sha256: second.result.sha256 })).result.state, 'applied');
  fs.writeFileSync(bindingFile(a.storage), '{damaged');
  const stDamaged = await runRooms(a.storage, ['status']);
  assert.equal(stDamaged.code, 0, stDamaged.stderr);
  assert.doesNotMatch(stDamaged.stdout, /Guards are switched on at the next start\./, stDamaged.stdout);
  assert.match(stDamaged.stdout, /rooms protect/, stDamaged.stdout);

  // (e) Disk check fails (unreadable .8hats-packages): status still exits 0 and never promises guards.
  const pkg = packagesDir(home);
  fs.chmodSync(pkg, 0o000);
  try {
    const stUnreadable = await runRooms(a.storage, ['status']);
    assert.equal(stUnreadable.code, 0, stUnreadable.stderr);
    assert.doesNotMatch(stUnreadable.stdout, /Guards are switched on at the next start\./, stUnreadable.stdout);
  } finally {
    fs.chmodSync(pkg, 0o700);
  }
  await plugin.cleanup();
});

test('T16 (F4): guard A seat refusals name rooms disconnect + new link + unread loss, and rooms disconnect clears every case', async t => {
  const cases = [
    {
      name: 'missing',
      agentId: 'agent-missing',
      expectedCode: 'unreadable_seat',
      corrupt: (storage, agentId, connId) => fs.rmSync(recordFile(storage, agentId, connId)),
    },
    {
      name: 'not valid JSON',
      agentId: 'agent-badjson',
      expectedCode: 'unreadable_seat',
      corrupt: (storage, agentId, connId) => fs.writeFileSync(recordFile(storage, agentId, connId), '{not-json'),
    },
    {
      name: 'no server',
      agentId: 'agent-noserver',
      expectedCode: 'unreadable_seat',
      corrupt: (storage, agentId, connId) => changeRecord(storage, agentId, connId, { origin: '' }),
    },
    {
      name: 'foreign server',
      agentId: 'agent-foreign',
      expectedCode: 'central_origin_mismatch',
      corrupt: (storage, agentId, connId) => changeRecord(storage, agentId, connId, { origin: 'https://other.invalid' }),
    },
  ];

  for (const item of cases) {
    const { a, room, launch } = makeFixture(t);
    const connId = await saveSeat({ root: a.storage, room, agentId: item.agentId });
    item.corrupt(a.storage, item.agentId, connId);
    const plugin = launch(a);
    await until(() => plugin.lines.some(line => line.startsWith('started')), `${item.name}: plugin started`);

    const res = await runRooms(a.storage, ['protect']);
    assert.notEqual(res.code, 0, `${item.name}: protect must refuse`);
    assert.match(res.stderr, new RegExp(item.expectedCode), `${item.name}: ${res.stderr}`);
    assert.ok(res.stderr.includes(`rooms disconnect ${item.agentId}`), `${item.name}: missing disconnect command:\n${res.stderr}`);
    assert.match(res.stderr, /new link/i, `${item.name}: missing new link guidance:\n${res.stderr}`);
    assert.match(res.stderr, /not read yet.*lost|unread.*lost/i, `${item.name}: missing unread loss notice:\n${res.stderr}`);

    // Prove the promised way out actually works for this case!
    const disc = await runRooms(a.storage, ['disconnect', item.agentId]);
    assert.equal(disc.code, 0, `${item.name}: rooms disconnect failed: ${disc.stderr}`);
    const after = await rawRooms(a.storage, { command: 'protect', action: 'check' });
    assert.equal(after.result.state, 'ready', `${item.name}: protect ready after disconnect: ${JSON.stringify(after.result)}`);
    await plugin.cleanup();
  }
});

test('T17 (F5): refusals appear once in full with line breaks on stderr; report shows only "REFUSED, see below" and loses none', async t => {
  const { home, a, room, launch } = makeFixture(t);
  const connId = await saveSeat({ root: a.storage, room, agentId: 'agent-foreign' });
  changeRecord(a.storage, 'agent-foreign', connId, { origin: 'https://other.invalid' });

  // Create unsafe ~/.8hats-packages (mode 0777) for a multi-line Guard E refusal with chmod on its own line.
  const pkg = packagesDir(home);
  fs.mkdirSync(pkg, { mode: 0o777 });
  fs.chmodSync(pkg, 0o777);

  const plugin = launch(
    a,
    { AC_COWORK_URL: 'https://other.invalid' },
    { protectOptions: { programOptions: { execPath: '/var/tmp/not-safe-node' } } },
  );
  await until(() => plugin.lines.some(line => line.startsWith('started')), 'plugin started');

  const res = await runRooms(a.storage, ['protect']);
  assert.notEqual(res.code, 0);

  // Report (stdout) shows ONLY "REFUSED, see below" for each refusing guard and never repeats refusal details.
  assert.match(res.stdout, /^A \(room service\): REFUSED, see below$/m, res.stdout);
  assert.match(res.stdout, /^B \(Node & folders\): REFUSED, see below$/m, res.stdout);
  assert.match(res.stdout, /^E \(tie list & overlap\): REFUSED, see below$/m, res.stdout);
  assert.doesNotMatch(res.stdout, /REFUSED —/, res.stdout);
  assert.equal(res.stdout.includes('Remove AC_COWORK_URL'), false, `report repeated Guard A:\n${res.stdout}`);
  assert.equal(res.stdout.includes('saved room server'), false, `report repeated seat refusal:\n${res.stdout}`);
  assert.equal(res.stdout.includes('chmod go-w'), false, `report repeated Guard E command:\n${res.stdout}`);

  // Stderr shows EVERY refusal once in full, keeping real line breaks intact.
  const combined = `${res.stdout}\n${res.stderr}`;
  for (const needle of [
    'Remove AC_COWORK_URL',
    'Agent agent-foreign',
    'No safe interpreter',
    'unsafe_daemon_record:',
    'chmod go-w',
  ]) {
    assert.ok(res.stderr.includes(needle), `stderr missing "${needle}":\n${res.stderr}`);
    assert.equal(combined.split(needle).length - 1, 1, `"${needle}" must appear once across stdout+stderr:\nSTDOUT:\n${res.stdout}\nSTDERR:\n${res.stderr}`);
  }
  // Verify Guard E's chmod command keeps its own line break (not flattened onto the refusal line).
  const chmodLine = res.stderr.split('\n').find(line => line.includes('chmod go-w'));
  assert.ok(chmodLine, res.stderr);
  assert.equal(chmodLine.includes('unsafe_daemon_record'), false, `line break lost before chmod:\n${res.stderr}`);

  fs.chmodSync(pkg, 0o700);
  await plugin.cleanup();
});

test('T15b (F3 + card 3): whole output of rooms status restores the untied notice when tie and list file are put aside before reload', async t => {
  const { home, a, room, launch } = makeFixture(t);
  await saveSeat({ root: a.storage, room, agentId: 'agent-a' });
  const plugin = launch(a);
  await allPoll(room, ['agent-a']);

  const untiedNotice = 'Guards are off for this storage. To switch them on, run "rooms protect" in a terminal.';
  const pendingNotice = 'Guards are switched on at the next start.';

  const stBefore = await runRooms(a.storage, ['status']);
  assert.equal(stBefore.code, 0, stBefore.stderr);
  assert.equal(stBefore.stdout, `agent-a  "Fake room"  connected\n${untiedNotice}\n`);

  const waitPrompt = out => out.includes(a.storage) && /Type "yes"/i.test(out);
  const pty = await runRoomsPty(t, a.storage, [{ waitFor: waitPrompt, write: 'yes\n' }]);
  assert.equal(pty.code, 0, pty.output);

  const stAfterYes = await runRooms(a.storage, ['status']);
  assert.equal(stAfterYes.code, 0, stAfterYes.stderr);
  assert.equal(stAfterYes.stdout, `agent-a  "Fake room"  connected\n${pendingNotice}\n`);

  // Put tie and list file aside before reload.
  fs.renameSync(bindingFile(a.storage), path.join(a.storage, 'old-tie-aside.json'));
  fs.rmSync(listFile(home, a.storage));

  const stPutAside = await runRooms(a.storage, ['status']);
  assert.equal(stPutAside.code, 0, stPutAside.stderr);
  assert.doesNotMatch(stPutAside.stdout, /Guards are switched on at the next start\./);
  assert.equal(stPutAside.stdout, stBefore.stdout);
  assert.equal(stPutAside.stdout, `agent-a  "Fake room"  connected\n${untiedNotice}\n`);

  await plugin.cleanup();
});
