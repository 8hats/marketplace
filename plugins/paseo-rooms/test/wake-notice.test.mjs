// Card: say it when messages cannot wake an agent (Points 1, 3, A, B, C, D & Condition 6).
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { viewOf } from '../client/view.mjs';
import { ROOT_OVERRIDE } from '../server/incidents.mjs';
import { createPlugin, GUARD_NOTICES } from '../server/plugin.mjs';
import { createProtect, PENDING_RELOAD_NOTICE } from '../server/protect.mjs';
import { cabinetPrograms } from '../server/programs.mjs';
import { usualServer } from '../server/seats.mjs';
import {
  createZeroLinkBudget,
  inspectRecordFile,
  inspectStorageTie,
  readAllListFiles,
  tiesDir,
  ZERO_LINK_MAX_WAIT_MS,
  ZERO_LINK_WAIT_STEP_MS,
} from '../server/storage-tie.mjs';
import { Bindings } from '../server/storage.mjs';
import { bind, bindingFile, desktop, listFile } from '../test-support/cabinet-records.mjs';
import { FakeRoom } from '../test-support/fake-room.mjs';
import { allPoll, FakePaseo, runRooms, shimSettings } from '../test-support/plugin.mjs';
import { loseAnswer } from '../test-support/shim.mjs';
import { commandSource, connectorSource, saveSeat, scratch, shimSource, stopBeforeRemoval, until } from '../test-support/storage.mjs';

const ORIGIN = 'https://app.agentscoworking.com';
const SERVER_REL = 'node_modules/@getpaseo/server/dist/server/server/plugins/plugin-process.js';
const CLI_REL = 'node_modules/@getpaseo/cli/bin/paseo';
const UNTIED_NOTICE = GUARD_NOTICES.untied;
const UNSUPPORTED_NOTICE = GUARD_NOTICES.unsupported;

const PROTECT_WAKE_SENTENCE = 'With the guards on, messages would not wake agents after a start of Paseo until the first activity.';
const PROTECT_UNCHANGED_SENTENCE = 'Nothing was changed, and this storage goes on as before.';
const PROTECT_RETRY_SENTENCE = 'After the repair, run "rooms protect" again.';

function snapshot(folder) {
  if (!fs.existsSync(folder)) return [];
  return [folder, ...fs.readdirSync(folder, { recursive: true }).sort().map(file => path.join(folder, file))].map(file => {
    const { ino, ctimeNs, size } = fs.lstatSync(file, { bigint: true });
    return [file, ino, ctimeNs, size];
  });
}

async function quietSeat(room) {
  room.pollMs = 60000;
  const count = room.requests.filter(r => r.route === '/events' && r.waitMs > 0).length;
  await until(() => room.requests.filter(r => r.route === '/events' && r.waitMs > 0).length > count, 'long poll entered');
}

function rawRooms(root, request) {
  return loseAnswer({ args: [path.join(root, 'runtime', 'owner.json')] }, { op: 'rooms', ...request });
}

function runShell(command, { env = { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' }, timeout = 15000 } = {}) {
  return new Promise(resolve => {
    const child = execFile('/bin/sh', ['-c', command], { env, timeout, killSignal: 'SIGKILL' }, (error, stdout, stderr) => {
      resolve({ code: error ? (error.code ?? 1) : 0, stdout, stderr });
    });
    child.stdin?.end();
  });
}

function makeFakePaseoInstall(base, { cliLog = null, dirMode = 0o700, fileMode = 0o700 } = {}) {
  const entry = path.join(base, SERVER_REL);
  const cli = path.join(base, CLI_REL);
  const cliBody = cliLog
    ? `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(cliLog)}, JSON.stringify(args) + '\\n');
if (args[0] === 'inspect') process.stdout.write(JSON.stringify({ Status: 'idle', ArchivedAt: null, PendingPermissions: [] }));
else if (args[0] === 'logs') process.stdout.write(JSON.stringify({ items: [] }));
else process.stdout.write(JSON.stringify({ ok: true }));
`
    : '#!/usr/bin/env node\n';
  for (const [file, body] of [[entry, '// fake plugin worker\n'], [cli, cliBody]]) {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: dirMode });
    // Enforce exact modes along every created folder inside `base` regardless of umask.
    let walk = base;
    fs.chmodSync(walk, dirMode);
    for (const part of path.relative(base, path.dirname(file)).split(path.sep).filter(Boolean)) {
      walk = path.join(walk, part);
      fs.chmodSync(walk, dirMode);
    }
    fs.writeFileSync(file, body, { mode: fileMode });
    fs.chmodSync(file, fileMode);
  }
  return { base, entry, cli };
}

function readCliCalls(cliLog) {
  if (!fs.existsSync(cliLog)) return [];
  return fs.readFileSync(cliLog, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
}

function makeFixture(t, { withCliLog = false } = {}) {
  const root = scratch(t, true);
  const home = path.dirname(root);
  const d = desktop(home, 'a', root, path.join(home, 'share-a'));
  const room = new FakeRoom({ origin: ORIGIN });
  const cliLog = withCliLog ? path.join(home, 'cli-calls.jsonl') : null;
  const paseoBase = path.join(home, 'paseo-install');
  const install = makeFakePaseoInstall(paseoBase, { cliLog });

  const envFor = (extra = {}) => ({
    AC_COWORK_URL: ORIGIN,
    PASEO_HOME: d.daemon_home,
    PASEO_ROOMS_HOME: d.storage,
    AC_COWORK_SHARE_DIR: d.share_folder,
    ...(cliLog ? { PASEO_CLI: install.cli } : {}),
    [ROOT_OVERRIDE]: path.join(home, 'incidents-a'),
    ...extra,
  });

  const launch = ({ envExtra = {}, fresh = false, room: activeRoom = room, programOptions, protectOptions, tieOptions, wakeOptions, roomsOptions } = {}) => {
    const lines = [], events = [], exits = [], hooks = {}, calls = {};
    if (!fresh && !fs.existsSync(path.join(d.storage, 'bindings.json')) && !fs.existsSync(bindingFile(d.storage))) {
      fs.mkdirSync(d.storage, { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(d.storage, 'bindings.json'), '{"version":1,"agents":{}}\n', { mode: 0o600 });
    }
    const effectiveProgramOptions = programOptions ?? { entry: install.entry, execPath: '/usr/bin/node', electron: false };
    const contribute = createPlugin({
      cabinetHome: home,
      connectorSource,
      shimSource,
      commandSource,
      pageCalls: { read: { name: 'read' }, mark: { name: 'mark' } },
      env: envFor(envExtra),
      log: line => lines.push(line),
      exit: code => exits.push(code),
      seatOptions: { fetchFn: activeRoom.fetchFn, retryMs: [10, 20], onEvent: event => { events.push(event); } },
      roomsOptions: { settleMs: 10, ...roomsOptions },
      moveOptions: { retryMs: [20, 50] },
      wakeOptions: { settleMs: 20, retryMs: [20, 50], ...wakeOptions },
      tieOptions,
      programOptions: effectiveProgramOptions,
      protectOptions,
    });
    const cleanup = contribute({
      addHook: (name, handler) => { hooks[name] = handler; },
      handle: ({ name }, handler) => { calls[name] = async input => JSON.parse((await handler(input)).json); },
    });
    stopBeforeRemoval(t, cleanup);
    return { cleanup, lines, events, exits, hooks, calls };
  };

  return { root, home, d, room, cliLog, install, envFor, launch };
}

function runRoomsPty(t, root, steps, { args = ['protect'], timeoutMs = 15000 } = {}) {
  const script = `
import os, pty, select, signal, subprocess, sys, time, json

node, cmd, extra, timeout_s = sys.argv[1], sys.argv[2], json.loads(sys.argv[3]), float(sys.argv[4])
master, slave = pty.openpty()
def send_ev(obj):
    sys.stdout.write(json.dumps(obj) + "\\n")
    sys.stdout.flush()
proc = None
try:
    env = {"PATH": "/usr/bin:/bin", "LANG": "C.UTF-8", "TERM": "xterm"}
    proc = subprocess.Popen([node, cmd, *extra], stdin=slave, stdout=slave, stderr=slave, close_fds=True, env=env, preexec_fn=os.setsid)
    os.close(slave)
    slave = -1
    os.set_blocking(master, False)
    os.set_blocking(sys.stdin.fileno(), False)
    in_buf = b""
    deadline = time.monotonic() + timeout_s
    while True:
        rem = deadline - time.monotonic()
        if rem <= 0:
            try: os.killpg(proc.pid, signal.SIGKILL)
            except OSError: proc.kill()
            break
        r, _, _ = select.select([master, sys.stdin.fileno()], [], [], min(0.1, rem))
        if master in r:
            try: data = os.read(master, 4096)
            except OSError: data = b""
            if not data: break
            send_ev({"out": data.decode("utf-8", "replace")})
        if sys.stdin.fileno() in r:
            try: chunk = os.read(sys.stdin.fileno(), 4096)
            except OSError: chunk = b""
            if chunk:
                in_buf += chunk
                while b"\\n" in in_buf:
                    line, in_buf = in_buf.split(b"\\n", 1)
                    if not line: continue
                    msg = json.loads(line.decode("utf-8"))
                    if "write" in msg: os.write(master, msg["write"].encode("utf-8"))
        if proc.poll() is not None:
            while True:
                try:
                    data = os.read(master, 4096)
                    if not data: break
                    send_ev({"out": data.decode("utf-8", "replace")})
                except OSError:
                    break
            break
    rc = proc.wait(timeout=2)
    send_ev({"done": True, "code": rc})
finally:
    if slave >= 0:
        try: os.close(slave)
        except OSError: pass
    try: os.close(master)
    except OSError: pass
    if proc is not None and proc.poll() is None:
        try: os.killpg(proc.pid, signal.SIGKILL)
        except OSError: proc.kill()
        proc.wait()
`;
  return new Promise((resolve, reject) => {
    const child = spawn('/usr/bin/python3', ['-u', '-c', script, '/usr/bin/node', path.join(root, 'runtime', 'rooms.mjs'), JSON.stringify(args), String(timeoutMs / 1000)], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' },
    });
    let output = '', stderr = '', buf = '', stepIndex = 0, settled = false;
    const finish = (fn, val) => { if (!settled) { settled = true; fn(val); } };
    t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
    const tryStep = async () => {
      while (stepIndex < steps.length) {
        const step = steps[stepIndex];
        const matched = step.wait instanceof RegExp ? step.wait.test(output) : output.includes(step.wait);
        if (!matched) return;
        stepIndex++;
        if (step.beforeWrite) await step.beforeWrite(output);
        if (step.write !== undefined) child.stdin.write(`${JSON.stringify({ write: step.write })}\n`);
      }
    };
    child.stdout.on('data', chunk => {
      buf += chunk.toString('utf8');
      for (;;) {
        const nl = buf.indexOf('\n');
        if (nl < 0) break;
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const ev = JSON.parse(line);
        if (ev.out !== undefined) { output += ev.out; void tryStep(); }
        else if (ev.done) finish(resolve, { code: ev.code, output, stderr });
      }
    });
    child.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });
    child.on('error', err => finish(reject, err));
    child.on('close', code => finish(resolve, { code: code ?? 1, output, stderr }));
  });
}

function makeFakeFs(tree) {
  const entries = new Map();
  for (const [file, spec] of Object.entries(tree)) entries.set(file, spec);
  const ensureParents = file => {
    for (let dir = path.dirname(file); ; dir = path.dirname(dir)) {
      if (!entries.has(dir)) entries.set(dir, { kind: 'dir', uid: 0, mode: 0o755 });
      if (dir === '/') break;
    }
  };
  for (const file of [...entries.keys()]) ensureParents(file);
  return {
    lstatSync(file, { throwIfNoEntry = true } = {}) {
      const spec = entries.get(file);
      if (!spec) {
        if (!throwIfNoEntry) return undefined;
        throw Object.assign(new Error(`ENOENT: ${file}`), { code: 'ENOENT' });
      }
      return {
        uid: spec.uid ?? 0,
        gid: spec.gid ?? 0,
        mode: spec.mode ?? (spec.kind === 'dir' ? 0o755 : 0o644),
        isDirectory: () => spec.kind === 'dir',
        isFile: () => spec.kind === 'file',
        isSymbolicLink: () => spec.kind === 'link',
      };
    },
    openSync() { return 42; },
    readSync(_fd, buf) { buf.write('\x7fELF', 0, 'latin1'); return 4; },
    closeSync() {},
  };
}

function extractChmodPaths(text) {
  const match = text.match(/"chmod (go-w|g-w) -- (.+?)"\.(?:\s|$)/);
  assert.ok(match, `expected chmod command in: ${text}`);
  const items = [];
  const re = /'((?:[^']|'\\'')*)'/g;
  for (const m of match[2].matchAll(re)) items.push(m[1].replaceAll("'\\''", "'"));
  return { mode: match[1], paths: items, command: `chmod ${match[1]} -- ${match[2]}` };
}

// ============================================================================
// POINT 3: One repair line for both plugin-process.js and cli/bin/paseo
// ============================================================================
test('P3: one repair line covers both paths without duplicates and without weakening any refusal (full table)', () => {
  const account = { uid: 1000, homedir: '/home/owner' };
  const base = '/home/owner/.local/opt/paseo-0.22.4';
  const entry = `${base}/${SERVER_REL}`;
  const cli = `${base}/${CLI_REL}`;
  const serverDir = path.dirname(entry);
  const cliDir = path.dirname(cli);

  const baseHomeTree = () => ({
    '/': { kind: 'dir', uid: 0, mode: 0o755 },
    '/usr': { kind: 'dir', uid: 0, mode: 0o755 },
    '/usr/bin': { kind: 'dir', uid: 0, mode: 0o755 },
    '/usr/bin/node': { kind: 'file', uid: 0, mode: 0o755 },
    '/home': { kind: 'dir', uid: 0, mode: 0o755 },
    '/home/owner': { kind: 'dir', uid: 1000, mode: 0o755 },
    '/home/owner/.local': { kind: 'dir', uid: 1000, mode: 0o755 },
    '/home/owner/.local/opt': { kind: 'dir', uid: 1000, mode: 0o755 },
    [base]: { kind: 'dir', uid: 1000, mode: 0o755 },
    [`${base}/node_modules`]: { kind: 'dir', uid: 1000, mode: 0o755 },
    [`${base}/node_modules/@getpaseo`]: { kind: 'dir', uid: 1000, mode: 0o755 },
    [`${base}/node_modules/@getpaseo/server`]: { kind: 'dir', uid: 1000, mode: 0o755 },
    [`${base}/node_modules/@getpaseo/server/dist`]: { kind: 'dir', uid: 1000, mode: 0o755 },
    [`${base}/node_modules/@getpaseo/server/dist/server`]: { kind: 'dir', uid: 1000, mode: 0o755 },
    [`${base}/node_modules/@getpaseo/server/dist/server/server`]: { kind: 'dir', uid: 1000, mode: 0o755 },
    [serverDir]: { kind: 'dir', uid: 1000, mode: 0o755 },
    [entry]: { kind: 'file', uid: 1000, mode: 0o644 },
    [`${base}/node_modules/@getpaseo/cli`]: { kind: 'dir', uid: 1000, mode: 0o755 },
    [cliDir]: { kind: 'dir', uid: 1000, mode: 0o755 },
    [cli]: { kind: 'file', uid: 1000, mode: 0o755 },
  });

  // Row 1: server path only wrong
  {
    const tree = baseHomeTree();
    tree[serverDir].mode = 0o775;
    tree[entry].mode = 0o664;
    const p = cabinetPrograms({ entry, execPath: '/usr/bin/node', electron: false, io: makeFakeFs(tree), account });
    assert.equal(p.script, undefined);
    const { mode, paths } = extractChmodPaths(p.launcherError);
    assert.equal(mode, 'g-w');
    assert.deepEqual(paths, [serverDir, entry]);
  }

  // Row 2: cli path only wrong
  {
    const tree = baseHomeTree();
    tree[cliDir].mode = 0o775;
    tree[cli].mode = 0o775;
    const p = cabinetPrograms({ entry, execPath: '/usr/bin/node', electron: false, io: makeFakeFs(tree), account });
    assert.equal(p.script, undefined);
    const { mode, paths } = extractChmodPaths(p.launcherError);
    assert.equal(mode, 'g-w');
    assert.deepEqual(paths, [cliDir, cli]);
  }

  // Row 3: both wrong (shared ancestor once, server + cli paths all in one chmod; mixed g-w / o-w -> go-w)
  {
    const tree = baseHomeTree();
    tree['/home/owner/.local'].mode = 0o775;
    tree[serverDir].mode = 0o775;
    tree[entry].mode = 0o664;
    tree[cliDir].mode = 0o777;
    tree[cli].mode = 0o775;
    const p = cabinetPrograms({ entry, execPath: '/usr/bin/node', electron: false, io: makeFakeFs(tree), account });
    assert.equal(p.script, undefined);
    const { mode, paths } = extractChmodPaths(p.launcherError);
    assert.equal(mode, 'go-w');
    assert.deepEqual(paths, ['/home/owner/.local', serverDir, entry, cliDir, cli]);
    assert.equal(new Set(paths).size, paths.length, 'each path named once');
  }

  // Row 4: both wrong + link on cli OR link on server -> refuses link (unsafe_runtime), never suggests chmod
  for (const linkTarget of [cli, entry]) {
    const tree = baseHomeTree();
    tree['/home/owner/.local'].mode = 0o775;
    tree[entry].mode = 0o664;
    tree[cli].mode = 0o775;
    tree[linkTarget] = { kind: 'link', uid: 1000, mode: 0o777 };
    const p = cabinetPrograms({ entry, execPath: '/usr/bin/node', electron: false, io: makeFakeFs(tree), account });
    assert.equal(p.script, undefined);
    assert.match(p.launcherError, /unsafe_runtime: .*A link or unexpected file type is not allowed/);
    assert.doesNotMatch(p.launcherError, /chmod/);
  }

  // Row 5: both wrong + foreign owner on cli OR server -> refuses foreign owner (unsafe_runtime), never suggests chmod
  for (const foreignTarget of [cli, entry]) {
    const tree = baseHomeTree();
    tree['/home/owner/.local'].mode = 0o775;
    tree[entry].mode = 0o664;
    tree[cli].mode = 0o775;
    tree[foreignTarget] = { kind: 'file', uid: 2000, mode: 0o644 };
    const p = cabinetPrograms({ entry, execPath: '/usr/bin/node', electron: false, io: makeFakeFs(tree), account });
    assert.equal(p.script, undefined);
    assert.match(p.launcherError, /unsafe_runtime: .*Unexpected owner/);
    assert.doesNotMatch(p.launcherError, /chmod/);
  }

  // Row 6: both wrong + .git folder on one side -> refuses .git (unsafe_runtime), never suggests chmod
  for (const gitDir of [`${base}/node_modules/@getpaseo/cli/.git`, `${base}/node_modules/@getpaseo/server/.git`]) {
    const tree = baseHomeTree();
    tree['/home/owner/.local'].mode = 0o775;
    tree[entry].mode = 0o664;
    tree[cli].mode = 0o775;
    tree[gitDir] = { kind: 'dir', uid: 1000, mode: 0o755 };
    const p = cabinetPrograms({ entry, execPath: '/usr/bin/node', electron: false, io: makeFakeFs(tree), account });
    assert.equal(p.script, undefined);
    assert.match(p.launcherError, /unsafe_runtime: .*Contains \.git/);
    assert.doesNotMatch(p.launcherError, /chmod/);
  }

  // Row 7: live checkCli() after startup also combines both paths
  {
    const tree = baseHomeTree();
    const io = makeFakeFs(tree);
    const p = cabinetPrograms({ entry, execPath: '/usr/bin/node', electron: false, io, account });
    assert.equal(p.script, cli);
    // Make both writable after startup:
    tree[serverDir].mode = 0o775;
    tree[cliDir].mode = 0o775;
    assert.throws(() => p.checkCli(), err => {
      assert.equal(err.code, 'unsafe_runtime');
      const { paths } = extractChmodPaths(err.message);
      assert.deepEqual(paths, [serverDir, cliDir]);
      return true;
    });
  }
});

// ============================================================================
// POINT A: New storage stays untied when Paseo command is refused;
// storage_deleted and unfinished stay tied; repair does not auto-tie.
// ============================================================================
test('PA-1: new empty storage stays untied on refused Paseo command (775, link, not found, Node refused), runs as 0.5.0, and does not auto-tie after repair', async t => {
  // 1. 775 folder rights on brand-new empty storage -> NOT tied, runs untied, wakes without activity
  {
    const { root, home, d, room, cliLog, install, launch } = makeFixture(t, { withCliLog: true });
    const serverDir = path.dirname(install.entry);
    const cliDir = path.dirname(install.cli);
    fs.chmodSync(serverDir, 0o775);
    fs.chmodSync(cliDir, 0o775);

    const plugin = launch({ fresh: true });
    await until(() => plugin.lines.some(line => line.startsWith('started')), 'new storage started untied');

    assert.equal(fs.existsSync(bindingFile(d.storage)), false, 'no daemon.json written');
    assert.equal(fs.existsSync(listFile(home, d.storage)), false, 'no list file written');
    assert.ok(!plugin.lines.some(line => line.includes('Until then agents are not woken')), 'never writes wake-wait line while untied');

    // Connect an agent (runs as 0.5.0 untied: shim env is {}, custom server would work, etc.)
    const paseo = new FakePaseo(plugin, { 'agent-a': {}, other: {} });
    await paseo.endTurn('other');
    const conn = await runRooms(root, ['connect', 'agent-a'], `${room.invite()}\n`);
    assert.equal(conn.code, 0, conn.stderr);
    const settings = await shimSettings(plugin, 'agent-a');
    assert.deepEqual(settings.env, process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}, 'untied 0.5.0 shim env');
    await plugin.cleanup();

    // Now repair rights to 700 and reload/restart -> storage now holds something, so guards do NOT come on by themselves!
    fs.chmodSync(serverDir, 0o700);
    fs.chmodSync(cliDir, 0o700);
    const reloaded = launch({ fresh: true });
    await until(() => reloaded.lines.some(line => line.startsWith('started')), 'reloaded after repair');
    assert.equal(fs.existsSync(bindingFile(d.storage)), false, 'still untied after reload');
    assert.equal(fs.existsSync(listFile(home, d.storage)), false, 'still no list file after reload');
    const status = await runRooms(root, ['status']);
    assert.equal(status.code, 0);
    assert.equal(status.stdout.trimEnd().split('\n').at(-1), UNTIED_NOTICE);

    // Message arrives with ZERO activity (no FakePaseo hooks on reloaded) -> wakes through untied CLI!
    room.post('postMessage', 'wake untied after repair');
    await until(() => readCliCalls(cliLog).some(args => args[0] === 'send'), 'untied wakes without activity');
    await reloaded.cleanup();
  }

  // 2. Other refusal reasons on brand-new storage: unknown CLI path, symlink, Node refused -> all stay untied
  for (const [label, progOpts] of [
    ['unknown entry', { entry: '/var/tmp/not-a-worker.js', execPath: '/usr/bin/node', electron: false }],
    ['Node refused', { entry: '/var/tmp/not-a-worker.js', execPath: '/var/tmp/not-a-node', electron: false }],
  ]) {
    const { home, d, launch } = makeFixture(t);
    const plugin = launch({ fresh: true, programOptions: progOpts });
    await until(() => plugin.lines.some(line => line.startsWith('started')), `started untied (${label})`);
    assert.equal(fs.existsSync(bindingFile(d.storage)), false, `no tie (${label})`);
    assert.equal(fs.existsSync(listFile(home, d.storage)), false, `no list (${label})`);
    await plugin.cleanup();
  }

  // Symlink on CLI on brand-new storage -> stays untied
  {
    const { home, d, install, launch } = makeFixture(t);
    const realCli = path.join(home, 'real-cli-target');
    fs.writeFileSync(realCli, '#!/usr/bin/env node\n', { mode: 0o700 });
    fs.rmSync(install.cli);
    fs.symlinkSync(realCli, install.cli);
    const plugin = launch({ fresh: true });
    await until(() => plugin.lines.some(line => line.startsWith('started')), 'started untied (symlink)');
    assert.equal(fs.existsSync(bindingFile(d.storage)), false);
    assert.equal(fs.existsSync(listFile(home, d.storage)), false);
    await plugin.cleanup();
  }
});

test('PA-2: storage_deleted and unfinished stay tied even when Paseo command has wrong rights (guards never go off)', async t => {
  // 1. storage_deleted (list file exists, empty storage) + 775 rights -> STILL ties!
  {
    const { home, d, install, launch } = makeFixture(t);
    bind(home, d);
    fs.rmSync(d.storage, { recursive: true, force: true });
    fs.chmodSync(path.dirname(install.cli), 0o775);

    const plugin = launch({ fresh: true });
    await until(() => plugin.lines.some(line => line.startsWith('started')), 'storage_deleted re-tied');
    assert.equal(fs.existsSync(bindingFile(d.storage)), true, 'daemon.json re-created');
    assert.equal(fs.existsSync(listFile(home, d.storage)), true, 'list file still present');
    assert.ok(plugin.lines.some(line => line.includes('paseo_cli_not_found:')), 'tied logs paseo_cli_not_found');
    await plugin.cleanup();
  }

  // 2. unfinished (daemon.json has .tie-*.tmp mark) + 775 rights -> STILL finishes tying!
  {
    const { home, d, install, launch } = makeFixture(t);
    bind(home, d);
    const mark = path.join(d.storage, '.tie-unfinished.tmp');
    fs.linkSync(bindingFile(d.storage), mark);
    fs.rmSync(listFile(home, d.storage));
    fs.chmodSync(path.dirname(install.cli), 0o775);

    const plugin = launch({ fresh: true });
    await until(() => plugin.lines.some(line => line.startsWith('started')), 'unfinished tie finished');
    assert.equal(fs.existsSync(bindingFile(d.storage)), true);
    assert.equal(fs.existsSync(listFile(home, d.storage)), true, 'unfinished list file written');
    assert.equal(fs.existsSync(mark), false, 'mark removed');
    assert.ok(plugin.lines.some(line => line.includes('paseo_cli_not_found:')));
    await plugin.cleanup();
  }
});

// ============================================================================
// POINT B: Three places (connect, status, page) on untied storage with wrong rights
// ============================================================================
test('PB-1: untied storage with wrong rights shows ONE single-source notice in status, connect (exit 0), and page (Notice, not Fault); chmod fixes without reload; right rights & non-Linux unchanged', async t => {
  const { root, home, d, room, install, launch } = makeFixture(t);
  const serverDir = path.dirname(install.entry);
  const cliDir = path.dirname(install.cli);
  fs.chmodSync(serverDir, 0o775);
  fs.chmodSync(cliDir, 0o775);

  // Start as old 0.5.0 untied storage (bindings.json exists, no tie)
  const plugin = launch({ fresh: false });
  await until(() => plugin.lines.some(line => line.startsWith('started')), 'untied 0.5.0 start');
  const paseo = new FakePaseo(plugin, { 'agent-a': {}, 'agent-b': {}, other: {} });
  await paseo.endTurn('other');

  // 1. connect exits 0, keeps its 2 lines, appends the notice
  const conn = await runRooms(root, ['connect', 'agent-a', '--name', 'seat-a'], `${room.invite()}\n`);
  assert.equal(conn.code, 0, conn.stderr);
  assert.equal(conn.stderr, '');
  const connLines = conn.stdout.trimEnd().split('\n');
  assert.equal(connLines.length, 3, `expected 3 lines:\n${conn.stdout}`);
  assert.match(connLines[0], /^Agent agent-a is connected to the room "Fake room" as "seat-a"\.$/);
  assert.equal(connLines[1], 'It has been reopened and has its room tools.');
  const notice = connLines[2];
  assert.match(notice, /Guards are off/i);
  assert.ok(notice.includes('rooms protect'), notice);
  assert.ok(!notice.includes('Until then agents are not woken'), `must NOT say agents are not woken: ${notice}`);
  assert.ok(!notice.includes('reload the plugin'), `must NOT say reload: ${notice}`);
  const { paths, command } = extractChmodPaths(notice);
  assert.deepEqual(paths, [serverDir, cliDir], 'one complete repair line covers both paths');

  // 2. status prints the EXACT same string from the same source
  const status = await runRooms(root, ['status']);
  assert.equal(status.code, 0, status.stderr);
  assert.equal(status.stdout.trimEnd().split('\n').at(-1), notice);

  // 3. page gets the EXACT same string as guard_notice (NOT a Fault!)
  await allPoll(room, ['seat-a']);
  const pageData = await plugin.calls.read({ agent: 'agent-a' });
  assert.equal(pageData.launcher_error, undefined, 'untied must not set launcher_error');
  assert.equal(pageData.guard_notice, notice, 'page guard_notice equals exact status/connect notice');
  const pageView = viewOf(pageData);
  assert.equal(pageView.fault.isHealthy, true, 'page stays healthy (not a Fault)');
  assert.equal(pageView.fault.badge, 'No faults');
  assert.equal(pageView.guardNotice, 'Extra protection (guards) is off. Rooms works without it, and there is nothing you need to do. If you want it one day, run "rooms protect" in a terminal: it checks first and tells you what is missing.', 'page view carries plain page guardNotice');

  // 4. Run the exact printed chmod WITHOUT reloading the plugin -> notice updates afresh immediately!
  const ran = await runShell(command);
  assert.equal(ran.code, 0, ran.stderr);

  const statusAfter = await runRooms(root, ['status']);
  assert.equal(statusAfter.code, 0);
  assert.equal(statusAfter.stdout.trimEnd().split('\n').at(-1), UNTIED_NOTICE, 'status returns to GUARD_NOTICES.untied without reload');

  const connAfter = await runRooms(root, ['connect', 'agent-b', '--name', 'seat-b'], `${room.invite()}\n`);
  assert.equal(connAfter.code, 0, connAfter.stderr);
  assert.equal(connAfter.stdout.trimEnd().split('\n').length, 2, `connect returns to 2 lines without reload:\n${connAfter.stdout}`);

  const pageAfter = await plugin.calls.read({ agent: 'agent-a' });
  assert.equal(pageAfter.guard_notice, undefined, 'page omits guard_notice after chmod without reload');
  assert.equal(viewOf(pageAfter).guardNotice, '');
  assert.equal(viewOf(pageAfter).fault.isHealthy, true);
  await plugin.cleanup();

  // 5. Control characters in path are sanitized through plain() on connect/status
  {
    const f = makeFixture(t);
    const plugin2 = f.launch({ fresh: false, programOptions: { entry: '/var/tmp/bad\x1b[31m\x07worker.js', execPath: '/usr/bin/node', electron: false } });
    await until(() => plugin2.lines.some(line => line.startsWith('started')), 'ctrl char start');
    const p2 = new FakePaseo(plugin2, { 'agent-a': {}, other: {} });
    await p2.endTurn('other');
    const c2 = await runRooms(f.root, ['connect', 'agent-a'], `${f.room.invite()}\n`);
    assert.equal(c2.code, 0);
    assert.equal(c2.stdout.includes('\x1b'), false);
    assert.equal(c2.stdout.includes('\x07'), false);
    assert.equal(c2.stdout.trimEnd().split('\n').length, 3);
    await plugin2.cleanup();
  }

  // 6. Not Linux (darwin): status has GUARD_NOTICES.unsupported, connect & page unchanged even with wrong rights
  {
    const f = makeFixture(t);
    fs.chmodSync(path.dirname(f.install.cli), 0o775);
    const plugin3 = f.launch({ fresh: true, tieOptions: { platform: 'darwin' } });
    await until(() => plugin3.lines.some(line => line.startsWith('started')), 'darwin start');
    const p3 = new FakePaseo(plugin3, { 'agent-a': {}, other: {} });
    await p3.endTurn('other');
    const c3 = await runRooms(f.root, ['connect', 'agent-a'], `${f.room.invite()}\n`);
    assert.equal(c3.code, 0);
    assert.equal(c3.stdout.trimEnd().split('\n').length, 2, 'darwin connect unchanged');
    const s3 = await runRooms(f.root, ['status']);
    assert.equal(s3.stdout.trimEnd().split('\n').at(-1), UNSUPPORTED_NOTICE);
    const page3 = await plugin3.calls.read({ agent: 'agent-a' });
    assert.equal(page3.guard_notice, undefined);
    await plugin3.cleanup();
  }
});

// ============================================================================
// POINT D (and Point 1): rooms protect refuses, real chmod without reload,
// rights change between report and yes, and Node refusal stays as before
// ============================================================================
test('PD-1: rooms protect refuses (from old untied AND from Point A new-untied), exact 4-part order, no reload, real chmod works without reload, rights change between report & yes refuses', async t => {
  // 1. Brand-new storage stayed untied under Point A -> protect refuses -> exact chmod -> same protect works without reload -> yes -> tied!
  {
    const { root, home, d, room, install, launch } = makeFixture(t);
    const serverDir = path.dirname(install.entry);
    const cliDir = path.dirname(install.cli);
    fs.chmodSync(serverDir, 0o775);
    fs.chmodSync(cliDir, 0o775);

    const plugin = launch({ fresh: true });
    await until(() => plugin.lines.some(line => line.startsWith('started')), 'new storage stayed untied');
    assert.equal(fs.existsSync(bindingFile(d.storage)), false);

    const before = snapshot(d.storage);
    const checked = await rawRooms(d.storage, { command: 'protect', action: 'check' });
    assert.equal(checked.result.state, 'refused');
    assert.equal(checked.result.code, 'paseo_cli_not_found');
    assert.equal(checked.result.report.b.ok, false);
    assert.doesNotMatch(checked.result.report.text, /warning, does not refuse/i);

    // Non-TTY CLI also refuses immediately without asking for a terminal or changing disk
    const cliRefusal = await runRooms(d.storage, ['protect']);
    assert.equal(cliRefusal.code, 1);
    assert.match(cliRefusal.stderr, /^paseo_cli_not_found: unsafe_runtime: /);
    assert.doesNotMatch(cliRefusal.stderr, /paseo_cli_not_found:\s*paseo_cli_not_found:/);
    assert.doesNotMatch(cliRefusal.stderr, /reload the plugin/i);
    assert.doesNotMatch(cliRefusal.stderr, /warning, does not refuse/i);
    const idxReason = cliRefusal.stderr.indexOf('Shared write access.');
    const idxWake = cliRefusal.stderr.indexOf(PROTECT_WAKE_SENTENCE);
    const idxUnchanged = cliRefusal.stderr.indexOf(PROTECT_UNCHANGED_SENTENCE);
    const idxRetry = cliRefusal.stderr.indexOf(PROTECT_RETRY_SENTENCE);
    assert.ok(idxReason > 0 && idxReason < idxWake && idxWake < idxUnchanged && idxUnchanged < idxRetry, `wrong order:\n${cliRefusal.stderr}`);
    assert.equal(fs.existsSync(bindingFile(d.storage)), false);
    assert.equal(fs.existsSync(listFile(home, d.storage)), false);
    assert.deepEqual(snapshot(d.storage), before);

    // Run exact printed chmod (covers BOTH serverDir and cliDir), NO reload!
    const { paths, command } = extractChmodPaths(cliRefusal.stderr);
    assert.deepEqual(paths, [serverDir, cliDir]);
    const ran = await runShell(command);
    assert.equal(ran.code, 0, ran.stderr);

    // Same rooms protect command in PTY without reload -> ready -> yes -> tied!
    const pty = await runRoomsPty(t, d.storage, [{ wait: 'Type "yes" to continue:', write: 'yes\r' }]);
    assert.equal(pty.code, 0, `${pty.output}\n${pty.stderr}`);
    assert.equal(fs.existsSync(bindingFile(d.storage)), true, 'daemon.json written after yes');
    assert.equal(fs.existsSync(listFile(home, d.storage)), true, 'list file written after yes');
    await plugin.cleanup();
  }

  // 2. Rights change between report and yes -> apply refuses and ties nothing
  {
    const { home, d, room, install, launch } = makeFixture(t);
    await saveSeat({ root: d.storage, room, agentId: 'agent-a' });
    const plugin = launch({ fresh: false });
    await allPoll(room, ['agent-a']);
    await quietSeat(room);

    const before = snapshot(d.storage);
    const pty = await runRoomsPty(t, d.storage, [{
      wait: 'Type "yes" to continue:',
      beforeWrite: () => { fs.chmodSync(path.dirname(install.cli), 0o775); },
      write: 'yes\r',
    }]);
    assert.equal(pty.code, 1, pty.output);
    assert.match(pty.output, /paseo_cli_not_found: unsafe_runtime:/);
    assert.ok(pty.output.includes(PROTECT_UNCHANGED_SENTENCE), pty.output);
    assert.equal(fs.existsSync(bindingFile(d.storage)), false);
    assert.equal(fs.existsSync(listFile(home, d.storage)), false);
    assert.deepEqual(snapshot(d.storage), before);
    await plugin.cleanup();
  }

  // 3. When Node is refused too, Node refusal stays as it is (no paseo_cli_not_found added)
  {
    const { d, room, launch } = makeFixture(t);
    await saveSeat({ root: d.storage, room, agentId: 'agent-a' });
    const plugin = launch({ fresh: false, programOptions: { entry: '/var/tmp/not-a-worker.js', execPath: '/var/tmp/not-a-node', electron: false } });
    await allPoll(room, ['agent-a']);
    const checked = await rawRooms(d.storage, { command: 'protect', action: 'check' });
    assert.equal(checked.result.state, 'refused');
    assert.equal(checked.result.code, 'node_not_found');
    assert.equal(checked.result.refusals.some(item => item.code === 'paseo_cli_not_found'), false);
    await plugin.cleanup();
  }
});

// ============================================================================
// POINT C & CONDITION 6 TABLE:
// Both rights (755 and 775) for:
//   1. new storage
//   2. protect
//   3. reload
//   4. plain update
//   5. way back to 0.5.0 and forward again
//   6. folder becomes 775 after guards are on (live + after reload/restart)
// Each row verifies: tied/not, all 3 places (status, connect, page), and whether
// a message wakes an agent WITHOUT ANY ACTIVITY.
// ============================================================================
test('C6 Row 1: new storage — 755 (tied, clean 3 places, wakes without activity) vs 775 (untied, Point B notice in 3 places, wakes without activity)', async t => {
  // 755
  {
    const { root, home, d, room, cliLog, launch } = makeFixture(t, { withCliLog: true });
    const plugin = launch({ fresh: true });
    await until(() => plugin.lines.some(line => line.startsWith('started')), 'new 755 started');
    assert.equal(fs.existsSync(bindingFile(d.storage)), true, '755 new storage is tied');
    assert.equal(fs.existsSync(listFile(home, d.storage)), true);

    const paseo = new FakePaseo(plugin, { 'agent-a': {}, other: {} });
    await paseo.endTurn('other');
    const conn = await runRooms(root, ['connect', 'agent-a'], `${room.invite()}\n`);
    assert.equal(conn.code, 0, conn.stderr);
    assert.equal(conn.stdout.trimEnd().split('\n').length, 2, '755 tied connect has 2 lines');
    await allPoll(room, [`Paseo agent ${'agent-a'.slice(0, 8)}`]);
    const status = await runRooms(root, ['status']);
    assert.ok(!status.stdout.includes('Guards are off') && !status.stdout.includes('paseo_cli_not_found'), status.stdout);
    const page = await plugin.calls.read({ agent: 'agent-a' });
    assert.equal(page.launcher_error, undefined);
    assert.equal(page.guard_notice, undefined);
    assert.equal(viewOf(page).fault.isHealthy, true);
    await plugin.cleanup();

    // Restart with ZERO activity -> wakes through real Cabinet CLI without activity!
    const restarted = launch({ fresh: true });
    await allPoll(room, [`Paseo agent ${'agent-a'.slice(0, 8)}`]);
    room.post('postMessage', 'row1-755-no-activity');
    await until(() => readCliCalls(cliLog).some(args => args[0] === 'send'), '755 tied wakes without activity');
    await restarted.cleanup();
  }

  // 775
  {
    const { root, home, d, room, cliLog, install, launch } = makeFixture(t, { withCliLog: true });
    fs.chmodSync(path.dirname(install.cli), 0o775);
    const plugin = launch({ fresh: true });
    await until(() => plugin.lines.some(line => line.startsWith('started')), 'new 775 started');
    assert.equal(fs.existsSync(bindingFile(d.storage)), false, '775 new storage stays untied');
    assert.equal(fs.existsSync(listFile(home, d.storage)), false);

    const paseo = new FakePaseo(plugin, { 'agent-a': {}, other: {} });
    await paseo.endTurn('other');
    const conn = await runRooms(root, ['connect', 'agent-a'], `${room.invite()}\n`);
    assert.equal(conn.code, 0, conn.stderr);
    const notice = conn.stdout.trimEnd().split('\n')[2];
    assert.ok(notice && notice.includes('Guards are off') && notice.includes('chmod g-w') && notice.includes('rooms protect'), conn.stdout);
    await allPoll(room, [`Paseo agent ${'agent-a'.slice(0, 8)}`]);
    assert.equal((await runRooms(root, ['status'])).stdout.trimEnd().split('\n').at(-1), notice);
    const page = await plugin.calls.read({ agent: 'agent-a' });
    assert.equal(page.guard_notice, notice);
    assert.equal(viewOf(page).fault.isHealthy, true);
    await plugin.cleanup();

    // Restart with ZERO activity -> still untied, wakes through CLI without activity!
    const restarted = launch({ fresh: true });
    await allPoll(room, [`Paseo agent ${'agent-a'.slice(0, 8)}`]);
    room.post('postMessage', 'row1-775-no-activity');
    await until(() => readCliCalls(cliLog).some(args => args[0] === 'send'), '775 untied wakes without activity');
    await restarted.cleanup();
  }
});

test('C6 Row 2: protect — 755 (ties -> reload -> guards on, wakes without activity) vs 775 (refused, stays untied, 3 places say notice, wakes without activity)', async t => {
  // 755
  {
    const { root, home, d, room, cliLog, launch } = makeFixture(t, { withCliLog: true });
    await saveSeat({ root, room, agentId: 'agent-a' });
    const plugin = launch({ fresh: false });
    await allPoll(room, ['agent-a']);
    const pty = await runRoomsPty(t, root, [{ wait: 'Type "yes" to continue:', write: 'yes\r' }]);
    assert.equal(pty.code, 0, pty.output);
    assert.equal(fs.existsSync(bindingFile(d.storage)), true);
    await plugin.cleanup();

    // Reload -> tied, clean 3 places, wakes without activity
    const tied = launch({ fresh: true });
    await allPoll(room, ['agent-a']);
    assert.ok(!(await runRooms(root, ['status'])).stdout.includes('Guards are off'));
    const page = await tied.calls.read({ agent: 'agent-a' });
    assert.equal(page.launcher_error, undefined);
    assert.equal(page.guard_notice, undefined);
    room.post('postMessage', 'row2-755-wake');
    await until(() => readCliCalls(cliLog).some(args => args[0] === 'send'), '755 protected wakes without activity');
    await tied.cleanup();
  }

  // 775
  {
    const { root, home, d, room, cliLog, install, launch } = makeFixture(t, { withCliLog: true });
    await saveSeat({ root, room, agentId: 'agent-a' });
    const cliDir = path.dirname(install.cli);
    fs.chmodSync(cliDir, 0o775);
    const plugin = launch({ fresh: false });
    await allPoll(room, ['agent-a']);
    const beforeNonSeats = snapshot(d.storage).filter(([file]) => !file.startsWith(path.join(d.storage, 'seats')));
    const res = await runRoomsPty(t, root, [{ wait: 'Type "yes" to continue:', write: 'yes\r' }]);
    assert.equal(res.code, 1, res.output);
    assert.doesNotMatch(res.output, /Type "yes"/, res.output);
    assert.ok(res.output.includes(cliDir), res.output);
    assert.ok(res.output.includes('chmod g-w'), res.output);
    assert.ok(res.output.includes(PROTECT_UNCHANGED_SENTENCE), res.output);
    assert.equal(fs.existsSync(bindingFile(d.storage)), false);
    assert.equal(fs.existsSync(listFile(home, d.storage)), false);
    assert.deepEqual(
      snapshot(d.storage).filter(([file]) => !file.startsWith(path.join(d.storage, 'seats'))),
      beforeNonSeats,
    );
    const statusLine = (await runRooms(root, ['status'])).stdout.trimEnd().split('\n').at(-1);
    assert.ok(statusLine.includes('Guards are off') && statusLine.includes('chmod g-w'), statusLine);
    const page = await plugin.calls.read({ agent: 'agent-a' });
    assert.equal(page.guard_notice, statusLine);
    assert.equal(viewOf(page).fault.isHealthy, true);
    // Zero activity -> wakes through untied CLI!
    room.post('postMessage', 'row2-775-wake');
    await until(() => readCliCalls(cliLog).some(args => args[0] === 'send'), '775 refused-protect still wakes without activity');
    await plugin.cleanup();
  }
});

test('C6 Rows 3-5: reload, plain update, and way back to 0.5.0 & forward again — 755 (stays tied, wakes without activity) vs 775 (stays untied, 3 places say notice, wakes without activity)', async t => {
  for (const mode of [0o700, 0o775]) {
    const expectTied = mode === 0o700;
    const { root, home, d, room, cliLog, install, launch } = makeFixture(t, { withCliLog: true });
    if (!expectTied) fs.chmodSync(path.dirname(install.cli), 0o775);

    // Start new storage + connect agent-a
    const first = launch({ fresh: true });
    await until(() => first.lines.some(line => line.startsWith('started')), `initial start mode=${mode.toString(8)}`);
    assert.equal(fs.existsSync(bindingFile(d.storage)), expectTied);
    const p1 = new FakePaseo(first, { 'agent-a': {}, other: {} });
    await p1.endTurn('other');
    assert.equal((await runRooms(root, ['connect', 'agent-a', '--name', 'seat-a'], `${room.invite()}\n`)).code, 0);
    await first.cleanup();

    const verifyPhase = async (label, since) => {
      const plugin = launch({ fresh: true });
      await allPoll(room, ['seat-a'], since);
      assert.equal(fs.existsSync(bindingFile(d.storage)), expectTied, `${label} tied=${expectTied}`);
      const status = await runRooms(root, ['status']);
      const last = status.stdout.trimEnd().split('\n').at(-1);
      const page = await plugin.calls.read({ agent: 'agent-a' });
      if (expectTied) {
        assert.ok(!status.stdout.includes('Guards are off') && !status.stdout.includes('paseo_cli_not_found'), `${label}: ${status.stdout}`);
        assert.equal(page.launcher_error, undefined, label);
        assert.equal(page.guard_notice, undefined, label);
      } else {
        assert.ok(last.includes('Guards are off') && last.includes('chmod g-w'), `${label}: ${last}`);
        assert.equal(page.guard_notice, last, label);
        assert.equal(viewOf(page).fault.isHealthy, true, label);
      }
      // Wake WITHOUT any activity!
      const beforeSends = readCliCalls(cliLog).filter(a => a[0] === 'send').length;
      room.post('postMessage', `${label}-${mode.toString(8)}`);
      try {
        await until(() => readCliCalls(cliLog).filter(a => a[0] === 'send').length > beforeSends, `${label} wakes without activity`);
      } catch (err) {
        const afterStatus = await runRooms(root, ['status']);
        throw new Error(`${err.message}\nlines=${JSON.stringify(plugin.lines)}\ncliCalls=${JSON.stringify(readCliCalls(cliLog))}\nstatus=${afterStatus.stdout}`);
      }
      await plugin.cleanup();
      // Mark the woken message read on disk before the next phase so each phase tests a fresh wake.
      const clearStaged = dir => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) clearStaged(full);
          else if (entry.name.endsWith('.json')) {
            const rec = JSON.parse(fs.readFileSync(full, 'utf8'));
            if (Array.isArray(rec.staged)) {
              rec.staged = [];
              fs.writeFileSync(full, `${JSON.stringify(rec, null, 2)}\n`, { mode: 0o600 });
            }
          }
        }
      };
      clearStaged(path.join(root, 'seats'));
      const bindingsPath = path.join(root, 'bindings.json');
      if (fs.existsSync(bindingsPath)) {
        const b = JSON.parse(fs.readFileSync(bindingsPath, 'utf8'));
        for (const agent of Object.values(b.agents ?? {})) {
          for (const c of agent.connections ?? []) { c.wake = null; c.reminded_seq = 0; }
        }
        fs.writeFileSync(bindingsPath, `${JSON.stringify(b, null, 2)}\n`, { mode: 0o600 });
      }
    };

    // Row 3: reload
    await verifyPhase('reload', Date.now());

    // Row 4: plain update (command & worker files rewritten as on plugin update, same storage, shim & tie state)
    fs.rmSync(path.join(root, 'runtime', 'rooms.mjs'), { force: true });
    fs.rmSync(path.join(root, 'runtime', 'worker.json'), { force: true });
    await verifyPhase('plain-update', Date.now());

    // Row 5: way back to 0.5.0 (0.5.0 leaves daemon.json alone and runs unguarded) and forward again
    // Simulate 0.5.0 writing a 0.5.0-style bindings touch / runtime without touching daemon.json or ties/
    const tieBefore050 = fs.existsSync(bindingFile(d.storage)) ? fs.readFileSync(bindingFile(d.storage), 'utf8') : null;
    fs.writeFileSync(path.join(root, 'runtime', 'from-050.txt'), '0.5.0\n');
    if (tieBefore050 !== null) assert.equal(fs.readFileSync(bindingFile(d.storage), 'utf8'), tieBefore050);
    await verifyPhase('back-and-forward', Date.now());
  }
});

test('C6 Row 6 & Point C: folder becomes 775 AFTER guards are on — stays tied, live reports no-reload-needed & waits for activity; after reload stays tied, status/page/connect report reload-needed & waits for activity', async t => {
  const { root, home, d, room, cliLog, install, launch } = makeFixture(t, { withCliLog: true });
  const cliDir = path.dirname(install.cli);

  // 1. Start new storage with 755 -> tied, connect agent-a
  const first = launch({ fresh: true });
  await until(() => first.lines.some(line => line.startsWith('started')), 'start tied 755');
  assert.equal(fs.existsSync(bindingFile(d.storage)), true);
  const p1 = new FakePaseo(first, { 'agent-a': {}, other: {} });
  await p1.endTurn('other');
  assert.equal((await runRooms(root, ['connect', 'agent-a', '--name', 'seat-a'], `${room.invite()}\n`)).code, 0);
  await first.cleanup();

  // 2. Restart tied with 755 (NO activity yet), then folder becomes 775 while running!
  const since2 = Date.now();
  const second = launch({ fresh: true });
  await allPoll(room, ['seat-a'], since2);
  fs.chmodSync(cliDir, 0o775);

  // Message arrives with ZERO activity -> must WAIT (CLI refused)!
  const sendsBefore = readCliCalls(cliLog).filter(a => a[0] === 'send').length;
  room.post('postMessage', 'while-775-live');
  await until(() => second.lines.some(line => line.includes('Shared write access')), 'live 775 logged');
  await delay(250);
  assert.equal(readCliCalls(cliLog).filter(a => a[0] === 'send').length, sendsBefore, 'tied with live 775 waits for activity');

  // status & page say wait for activity + repair line + NO reload needed (exact live truth)
  const liveStatus = await runRooms(root, ['status']);
  const liveLast = liveStatus.stdout.trimEnd().split('\n').at(-1);
  assert.match(liveLast, /Shared write access.*chmod g-w/);
  assert.match(liveLast, /not woken between a start of Paseo and its first activity until this is repaired\. No reload is needed\.$/);
  const livePage = await second.calls.read({ agent: 'agent-a' });
  assert.equal(livePage.launcher_error, liveLast);
  assert.equal(livePage.guard_notice, undefined);
  assert.equal(viewOf(livePage).fault.isHealthy, false, 'tied launcher error is a Fault on the page');
  assert.equal(viewOf(livePage).fault.badge, 'Fault');
  assert.equal(fs.existsSync(bindingFile(d.storage)), true, 'guards stayed on');
  await second.cleanup();

  // 3. Reload/restart while STILL 775 -> stays tied (never goes off!), status/page/connect say reload IS needed, waits for activity!
  const since3 = Date.now();
  const third = launch({ fresh: true });
  await allPoll(room, ['seat-a'], since3);
  assert.equal(fs.existsSync(bindingFile(d.storage)), true, 'still tied after reload with 775');
  assert.equal(fs.existsSync(listFile(home, d.storage)), true);

  room.post('postMessage', 'while-775-after-reload');
  await delay(250);
  assert.equal(readCliCalls(cliLog).filter(a => a[0] === 'send').length, sendsBefore, 'tied started with 775 waits for activity');

  const reloadStatus = await runRooms(root, ['status']);
  const reloadLast = reloadStatus.stdout.trimEnd().split('\n').at(-1);
  assert.match(reloadLast, /^paseo_cli_not_found: unsafe_runtime: .*chmod g-w/);
  assert.match(reloadLast, /Until then agents are not woken between a start of Paseo and its first activity\. After the repair, reload the plugin\.$/);
  const reloadPage = await third.calls.read({ agent: 'agent-a' });
  assert.equal(reloadPage.launcher_error, reloadLast);
  assert.equal(reloadPage.guard_notice, undefined);
  assert.equal(viewOf(reloadPage).fault.isHealthy, false);

  // Connect another agent (once Paseo API is active) -> exits 0, 2 lines + exact same reloadLast; move adds nothing!
  const p3 = new FakePaseo(third, { 'agent-a': {}, 'agent-b': {}, 'agent-c': {}, other: {} });
  await p3.endTurn('other');
  const conn3 = await runRooms(root, ['connect', 'agent-b', '--name', 'seat-b'], `${room.invite()}\n`);
  assert.equal(conn3.code, 0, conn3.stderr);
  const conn3Lines = conn3.stdout.trimEnd().split('\n');
  assert.equal(conn3Lines.length, 3, conn3.stdout);
  assert.equal(conn3Lines[2], reloadLast);

  const moved = await runRooms(root, ['move', 'agent-b', 'agent-c']);
  assert.equal(moved.code, 0, moved.stderr);
  assert.equal(moved.stdout.trimEnd().split('\n').length, 2, 'move is unchanged');
  await third.cleanup();
});

// ============================================================================
// POINT 10: AC_COWORK_URL on new storage (755 & 775) vs existing 0.5.0 storage
// ============================================================================
test('P10-1: new storage with foreign AC_COWORK_URL is refused identically on 755 and 775 with plain text and writes nothing', async t => {
  const foreignUrl = 'https://own-room.example';
  const messages = {};
  for (const mode of [0o700, 0o775]) {
    const { root, home, d, install, launch } = makeFixture(t);
    if (mode === 0o775) fs.chmodSync(path.dirname(install.cli), 0o775);
    assert.equal(fs.existsSync(d.storage), false, 'storage starts absent');
    let caught = null;
    try {
      launch({ fresh: true, envExtra: { AC_COWORK_URL: foreignUrl } });
    } catch (error) {
      caught = error;
    }
    assert.ok(caught, `mode ${mode.toString(8)} must refuse foreign AC_COWORK_URL`);
    assert.equal(caught.code, 'central_origin_mismatch');
    assert.ok(caught.message.includes('Remove AC_COWORK_URL from the environment Paseo is started with, then start Paseo again.'), caught.message);
    assert.ok(caught.message.includes(usualServer), caught.message);
    assert.ok(caught.message.includes('Nothing was changed.'), caught.message);
    assert.doesNotMatch(caught.message, /cabinet/i, caught.message);
    assert.equal(caught.message.includes(foreignUrl), false, caught.message);
    assert.equal(fs.existsSync(bindingFile(d.storage)), false, 'no tie file written');
    assert.equal(fs.existsSync(listFile(home, d.storage)), false, 'no list file written');
    assert.equal(fs.existsSync(root), false, 'nothing written into storage');
    messages[mode] = caught.message;
  }
  assert.equal(messages[0o775], messages[0o700], '755 and 775 must produce the exact same refusal text');
});

test('P10-2: existing 0.5.0 storage with own room server in AC_COWORK_URL goes on untied, polls own server, and wakes without activity on 755 and 775', async t => {
  for (const mode of [0o700, 0o775]) {
    const { root, home, d, cliLog, install, launch } = makeFixture(t, { withCliLog: true });
    const ownRoom = new FakeRoom({ origin: 'https://own-room-050.example' });
    if (mode === 0o775) fs.chmodSync(path.dirname(install.cli), 0o775);
    await saveSeat({ root, room: ownRoom, agentId: 'agent-a' });
    const plugin = launch({ fresh: true, room: ownRoom, envExtra: { AC_COWORK_URL: ownRoom.origin } });
    await allPoll(ownRoom, ['agent-a']);
    assert.equal(fs.existsSync(bindingFile(d.storage)), false, `mode ${mode.toString(8)}: stays untied`);
    assert.equal(fs.existsSync(listFile(home, d.storage)), false, `mode ${mode.toString(8)}: no list file`);
    ownRoom.post('postMessage', `own-server-wake-${mode.toString(8)}`);
    await until(() => readCliCalls(cliLog).some(args => args[0] === 'send'), `mode ${mode.toString(8)}: wakes without activity`);
    await plugin.cleanup();
  }
});

// ============================================================================
// POINT 13: inspectRecordFile() nlink === 0 retry (deterministic, zero luck)
// ============================================================================
test('P13: inspectRecordFile retries only on nlink 0 up to the wait limit, re-checks every rule, refuses persistent 0 links, and never re-opens 2-link files', async t => {
  const dir = scratch(t, true);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const makeRecord = id => JSON.stringify({
    version: 1,
    daemon_home: path.join(dir, `paseo-${id}`),
    server_id: `srv_${id}`,
    storage: path.join(dir, `storage-${id}`),
    share_folder: path.join(dir, `share-${id}`),
  }) + '\n';
  const write600 = (file, text) => {
    fs.writeFileSync(file, text, { mode: 0o600 });
    fs.chmodSync(file, 0o600);
  };

  // 1. Deleted right after open 1 -> fstat sees nlink 0 -> retry gets ENOENT -> missing
  {
    const file = path.join(dir, 'case1-deleted');
    write600(file, makeRecord('1'));
    let opens = 0;
    const io = {
      ...fs,
      openSync(target, flags) {
        opens++;
        const fd = fs.openSync(target, flags);
        if (opens === 1) fs.unlinkSync(file);
        return fd;
      },
    };
    const res = inspectRecordFile(file, { allowMark: false, checkParent: true, io });
    assert.equal(res.status, 'missing');
    assert.equal(opens, 2);
  }

  // 2. Replaced atomically right after open 1 -> retry reads new content
  {
    const file = path.join(dir, 'case2-replaced');
    const replacement = path.join(dir, 'case2-replacement');
    write600(file, makeRecord('2a'));
    write600(replacement, makeRecord('2b'));
    let opens = 0;
    const io = {
      ...fs,
      openSync(target, flags) {
        opens++;
        const fd = fs.openSync(target, flags);
        if (opens === 1) fs.renameSync(replacement, file);
        return fd;
      },
    };
    const res = inspectRecordFile(file, { allowMark: false, checkParent: true, io });
    assert.equal(res.status, 'ok');
    assert.equal(res.record.server_id, 'srv_2b');
    assert.equal(opens, 2);
  }

  // 3. Replaced right after open 1 by a file with mode 644 -> refused
  {
    const file = path.join(dir, 'case3-mode644');
    const bad = path.join(dir, 'case3-bad644');
    write600(file, makeRecord('3a'));
    fs.writeFileSync(bad, makeRecord('3b'), { mode: 0o644 });
    fs.chmodSync(bad, 0o644);
    let opens = 0;
    const io = {
      ...fs,
      openSync(target, flags) {
        opens++;
        const fd = fs.openSync(target, flags);
        if (opens === 1) fs.renameSync(bad, file);
        return fd;
      },
    };
    const res = inspectRecordFile(file, { allowMark: false, checkParent: true, io });
    assert.equal(res.status, 'unsafe');
    assert.equal(res.reason, 'has mode 644, must be 600');
    assert.equal(opens, 2);
  }

  // 4. Replaced right after open 1 by a symlink -> refused
  {
    const file = path.join(dir, 'case4-symlink');
    const realTarget = path.join(dir, 'case4-target');
    write600(file, makeRecord('4a'));
    write600(realTarget, makeRecord('4b'));
    let opens = 0;
    const io = {
      ...fs,
      openSync(target, flags) {
        opens++;
        const fd = fs.openSync(target, flags);
        if (opens === 1) {
          fs.unlinkSync(file);
          fs.symlinkSync(realTarget, file);
        }
        return fd;
      },
    };
    const res = inspectRecordFile(file, { allowMark: false, checkParent: true, io });
    assert.equal(res.status, 'unsafe');
    assert.equal(res.reason, 'is a link, not a regular file');
    assert.equal(opens, 2);
  }

  // 5. Replaced right after open 1 by a file with 2 hard links -> refused
  {
    const file = path.join(dir, 'case5-twolink');
    const bad = path.join(dir, 'case5-bad2');
    const extra = path.join(dir, 'case5-extra');
    write600(file, makeRecord('5a'));
    write600(bad, makeRecord('5b'));
    fs.linkSync(bad, extra);
    let opens = 0;
    const io = {
      ...fs,
      openSync(target, flags) {
        opens++;
        const fd = fs.openSync(target, flags);
        if (opens === 1) fs.renameSync(bad, file);
        return fd;
      },
    };
    const res = inspectRecordFile(file, { allowMark: false, checkParent: true, io });
    assert.equal(res.status, 'unsafe');
    assert.equal(res.reason, 'has 2 hard links, must be 1');
    assert.equal(opens, 2);
  }

  // 6. 0 links on every open -> refused at the wait budget limit with unchanged refusal text
  {
    const file = path.join(dir, 'case6-always-zero');
    write600(file, makeRecord('6'));
    let opens = 0;
    let clock = 0;
    const zeroLinkBudget = createZeroLinkBudget({ wait: ms => { clock += ms; }, now: () => clock });
    const io = {
      ...fs,
      openSync(target, flags) {
        opens++;
        if (!fs.existsSync(file)) write600(file, makeRecord('6'));
        const fd = fs.openSync(target, flags);
        fs.unlinkSync(file);
        return fd;
      },
    };
    const res = inspectRecordFile(file, { allowMark: false, checkParent: true, io, zeroLinkBudget });
    assert.equal(res.status, 'unsafe');
    assert.equal(res.reason, 'has 0 hard links, must be 1');
    assert.match(res.advice, /Remove extra hard links/);
    assert.equal(opens, Math.ceil(ZERO_LINK_MAX_WAIT_MS / ZERO_LINK_WAIT_STEP_MS) + 1);
    assert.equal(clock, ZERO_LINK_MAX_WAIT_MS);
  }

  // 7. File with 2 hard links -> refused immediately on open 1, NEVER opened a second time
  {
    const file = path.join(dir, 'case7-two-links-once');
    const extra = path.join(dir, 'case7-extra');
    write600(file, makeRecord('7'));
    fs.linkSync(file, extra);
    let opens = 0;
    const io = {
      ...fs,
      openSync(target, flags) {
        opens++;
        return fs.openSync(target, flags);
      },
    };
    const res = inspectRecordFile(file, { allowMark: false, checkParent: true, io });
    assert.equal(res.status, 'unsafe');
    assert.equal(res.reason, 'has 2 hard links, must be 1');
    assert.equal(opens, 1);
  }
});

test('P13b: nlink 0 wait budget — waits past 3 opens, refuses at limit, no wait for 2+ links, one shared limit per outer action, fresh on next action', async t => {
  assert.ok(ZERO_LINK_MAX_WAIT_MS > 21, 'limit must be clearly above the 21 ms measured streak');
  assert.ok(ZERO_LINK_WAIT_STEP_MS > 0 && ZERO_LINK_WAIT_STEP_MS <= ZERO_LINK_MAX_WAIT_MS);

  const dir = scratch(t, true);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const makeRecord = (id, rootDir = dir) => JSON.stringify({
    version: 1,
    daemon_home: path.join(rootDir, `paseo-${id}`),
    server_id: `srv_${id}`,
    storage: path.join(rootDir, `storage-${id}`),
    share_folder: path.join(rootDir, `share-${id}`),
  }) + '\n';
  const write600 = (file, text) => {
    fs.writeFileSync(file, text, { mode: 0o600 });
    fs.chmodSync(file, 0o600);
  };
  const makeFakeClock = () => {
    let clock = 0;
    const pauses = [];
    return {
      get clock() { return clock; },
      pauses,
      options: {
        wait: ms => { pauses.push(ms); clock += ms; },
        now: () => clock,
      },
    };
  };

  // 1. 0 links for longer than 3 opens (6 opens) and then gone -> missing
  {
    const file = path.join(dir, 'gt3-then-gone');
    write600(file, makeRecord('gone'));
    const fc = makeFakeClock();
    const zeroLinkBudget = createZeroLinkBudget(fc.options);
    let opens = 0;
    const io = {
      ...fs,
      openSync(target, flags) {
        opens++;
        const fd = fs.openSync(target, flags);
        if (opens <= 6) {
          fs.unlinkSync(file);
          if (opens < 6) write600(file, makeRecord('gone'));
        }
        return fd;
      },
    };
    const res = inspectRecordFile(file, { allowMark: false, checkParent: true, io, zeroLinkBudget });
    assert.equal(res.status, 'missing');
    assert.equal(opens, 7);
    assert.equal(fc.pauses.length, 6);
    assert.equal(fc.clock, 6 * ZERO_LINK_WAIT_STEP_MS);
  }

  // 2. 0 links for longer than 3 opens (6 opens) and then replaced -> reads new file
  {
    const file = path.join(dir, 'gt3-then-replaced');
    const replacement = path.join(dir, 'gt3-replacement');
    write600(file, makeRecord('old'));
    write600(replacement, makeRecord('new'));
    const fc = makeFakeClock();
    const zeroLinkBudget = createZeroLinkBudget(fc.options);
    let opens = 0;
    const io = {
      ...fs,
      openSync(target, flags) {
        opens++;
        const fd = fs.openSync(target, flags);
        if (opens < 6) {
          fs.unlinkSync(file);
          write600(file, makeRecord('old'));
        } else if (opens === 6) {
          fs.renameSync(replacement, file);
        }
        return fd;
      },
    };
    const res = inspectRecordFile(file, { allowMark: false, checkParent: true, io, zeroLinkBudget });
    assert.equal(res.status, 'ok');
    assert.equal(res.record.server_id, 'srv_new');
    assert.equal(opens, 7);
    assert.equal(fc.pauses.length, 6);
    assert.equal(fc.clock, 6 * ZERO_LINK_WAIT_STEP_MS);
  }

  // 3. 0 links forever -> refused at the limit with exact same words
  {
    const file = path.join(dir, 'forever-zero');
    write600(file, makeRecord('forever'));
    const fc = makeFakeClock();
    const zeroLinkBudget = createZeroLinkBudget(fc.options);
    let opens = 0;
    const io = {
      ...fs,
      openSync(target, flags) {
        opens++;
        if (!fs.existsSync(file)) write600(file, makeRecord('forever'));
        const fd = fs.openSync(target, flags);
        fs.unlinkSync(file);
        return fd;
      },
    };
    const res = inspectRecordFile(file, { allowMark: false, checkParent: true, io, zeroLinkBudget });
    assert.equal(res.status, 'unsafe');
    assert.equal(res.reason, 'has 0 hard links, must be 1');
    assert.match(res.advice, /Remove extra hard links/);
    assert.equal(fc.clock, ZERO_LINK_MAX_WAIT_MS);
    assert.equal(fc.pauses.length, Math.ceil(ZERO_LINK_MAX_WAIT_MS / ZERO_LINK_WAIT_STEP_MS));
    assert.equal(opens, fc.pauses.length + 1);
    assert.equal(zeroLinkBudget.remainingMs, 0);
  }

  // 4. Real default wait (Atomics.wait) actually pauses between 0-link opens
  {
    const file = path.join(dir, 'real-wait-zero');
    write600(file, makeRecord('real'));
    let opens = 0;
    const io = {
      ...fs,
      openSync(target, flags) {
        opens++;
        if (!fs.existsSync(file)) write600(file, makeRecord('real'));
        const fd = fs.openSync(target, flags);
        fs.unlinkSync(file);
        return fd;
      },
    };
    const started = performance.now();
    const res = inspectRecordFile(file, {
      allowMark: false,
      checkParent: true,
      io,
      zeroLinkBudget: createZeroLinkBudget({ maxWaitMs: 25, stepMs: 5 }),
    });
    const elapsed = performance.now() - started;
    assert.equal(res.status, 'unsafe');
    assert.equal(res.reason, 'has 0 hard links, must be 1');
    assert.ok(opens >= 2, `expected at least 2 opens, got ${opens}`);
    assert.ok(elapsed >= 20, `expected real wait >= 20 ms, got ${elapsed.toFixed(1)} ms`);
  }

  // 5. 2 or more links -> refused at once on open 1, zero wait
  for (const extraCount of [1, 2]) {
    const file = path.join(dir, `multi-links-${extraCount + 1}`);
    write600(file, makeRecord(`links-${extraCount + 1}`));
    for (let i = 0; i < extraCount; i++) {
      fs.linkSync(file, path.join(dir, `multi-links-${extraCount + 1}-extra-${i}`));
    }
    const fc = makeFakeClock();
    const zeroLinkBudget = createZeroLinkBudget(fc.options);
    let opens = 0;
    const io = {
      ...fs,
      openSync(target, flags) {
        opens++;
        return fs.openSync(target, flags);
      },
    };
    const res = inspectRecordFile(file, { allowMark: false, checkParent: true, io, zeroLinkBudget });
    assert.equal(res.status, 'unsafe');
    assert.equal(res.reason, `has ${extraCount + 1} hard links, must be 1`);
    assert.equal(opens, 1);
    assert.equal(fc.pauses.length, 0);
    assert.equal(fc.clock, 0);
    assert.equal(zeroLinkBudget.remainingMs, ZERO_LINK_MAX_WAIT_MS);
  }

  // 6. Several files with 0 links in one readAllListFiles -> one shared limit
  {
    const home = scratch(t, true);
    const ties = tiesDir(home);
    fs.mkdirSync(path.join(home, '.8hats-packages'), { recursive: true, mode: 0o700 });
    fs.chmodSync(path.join(home, '.8hats-packages'), 0o700);
    fs.mkdirSync(path.join(home, '.8hats-packages', 'paseo-rooms-records'), { recursive: true, mode: 0o700 });
    fs.chmodSync(path.join(home, '.8hats-packages', 'paseo-rooms-records'), 0o700);
    fs.mkdirSync(ties, { recursive: true, mode: 0o700 });
    fs.chmodSync(ties, 0o700);
    const files = ['a'.repeat(64), 'b'.repeat(64), 'c'.repeat(64)].map(name => path.join(ties, name));
    for (let i = 0; i < files.length; i++) write600(files[i], makeRecord(`multi-${i}`, home));

    const fc = makeFakeClock();
    const zeroLinkBudget = createZeroLinkBudget(fc.options);
    const opensByFile = new Map();
    const io = {
      ...fs,
      openSync(target, flags) {
        opensByFile.set(target, (opensByFile.get(target) ?? 0) + 1);
        if (!fs.existsSync(target)) write600(target, makeRecord('regen', home));
        const fd = fs.openSync(target, flags);
        fs.unlinkSync(target);
        return fd;
      },
    };
    const all = readAllListFiles(home, { zeroLinkBudget, io });
    assert.equal(all.fileFaults.length, 3);
    for (const fault of all.fileFaults) {
      assert.equal(fault.reason, 'has 0 hard links, must be 1');
    }
    assert.equal(fc.clock, ZERO_LINK_MAX_WAIT_MS, 'all 3 files together share one limit');
    assert.equal(opensByFile.get(files[0]), Math.ceil(ZERO_LINK_MAX_WAIT_MS / ZERO_LINK_WAIT_STEP_MS) + 1);
    assert.equal(opensByFile.get(files[1]), 1, 'second file after budget used up refuses immediately without waiting');
    assert.equal(opensByFile.get(files[2]), 1, 'third file after budget used up refuses immediately without waiting');
  }

  // 7. One start of Rooms (`createPlugin`) with several 0-link files (daemon.json + multiple list files) shares ONE limit,
  //    and a second start after the used-up one gets the full budget again.
  {
    const base = scratch(t, true);
    const home = path.dirname(base);
    const d1 = desktop(home, 's1', path.join(base, 'storage-1'), path.join(base, 'share-1'));
    const d2 = desktop(home, 's2', path.join(base, 'storage-2'), path.join(base, 'share-2'));
    bind(home, d1, d2);
    const install = makeFakePaseoInstall(path.join(base, 'paseo-install'));
    const programOptions = { entry: install.entry, execPath: '/usr/bin/node', electron: false };
    const env = {
      AC_COWORK_URL: ORIGIN,
      PASEO_HOME: d1.daemon_home,
      PASEO_ROOMS_HOME: d1.storage,
      AC_COWORK_SHARE_DIR: d1.share_folder,
      [ROOT_OVERRIDE]: path.join(base, 'incidents-1'),
    };
    const room = new FakeRoom({ origin: ORIGIN });
    const tiePath = bindingFile(d1.storage);
    const list1 = listFile(home, d1.storage);
    const list2 = listFile(home, d2.storage);
    const rec2Text = fs.readFileSync(list2, 'utf8');
    const rec1Text = fs.readFileSync(list1, 'utf8');
    const contentByPath = new Map([[tiePath, rec1Text], [list1, rec1Text], [list2, rec2Text]]);
    const fakeServer = () => ({ addHook: () => {}, handle: () => {} });

    // Start 1: daemon.json + both list files all hit nlink 0 forever -> ONE shared 200 ms limit total.
    const fc1 = makeFakeClock();
    const opensStart1 = new Map();
    const io1 = {
      ...fs,
      openSync(target, flags) {
        if (contentByPath.has(target)) {
          opensStart1.set(target, (opensStart1.get(target) ?? 0) + 1);
          if (!fs.existsSync(target)) write600(target, contentByPath.get(target));
          const fd = fs.openSync(target, flags);
          fs.unlinkSync(target);
          return fd;
        }
        return fs.openSync(target, flags);
      },
    };
    const plugin1 = createPlugin({
      cabinetHome: home,
      connectorSource,
      shimSource,
      commandSource,
      env,
      log: () => {},
      exit: () => {},
      seatOptions: { fetchFn: room.fetchFn },
      programOptions,
      tieOptions: { io: io1, zeroLinkBudgetOptions: fc1.options },
    });
    assert.throws(() => plugin1(fakeServer()), /has 0 hard links, must be 1/);
    assert.equal(fc1.clock, ZERO_LINK_MAX_WAIT_MS, 'one start shares one limit across daemon.json and all list files');
    assert.equal(opensStart1.get(tiePath), Math.ceil(ZERO_LINK_MAX_WAIT_MS / ZERO_LINK_WAIT_STEP_MS) + 1);
    assert.equal(opensStart1.get(list1), 1, 'list file 1 refuses immediately after tie used up start budget');
    assert.equal(opensStart1.get(list2), 1, 'list file 2 refuses immediately after tie used up start budget');

    // Restore files on disk, then Start 2: hits 0 links for 6 opens (30 ms) on tie and 6 opens (30 ms) on list1 -> succeeds with fresh budget!
    for (const [p, text] of contentByPath) write600(p, text);
    const fc2 = makeFakeClock();
    const opensStart2 = new Map();
    const io2 = {
      ...fs,
      openSync(target, flags) {
        if (contentByPath.has(target)) {
          const n = (opensStart2.get(target) ?? 0) + 1;
          opensStart2.set(target, n);
          if (!fs.existsSync(target)) write600(target, contentByPath.get(target));
          const fd = fs.openSync(target, flags);
          if ((target === tiePath || target === list1) && n <= 6) {
            fs.unlinkSync(target);
            write600(target, contentByPath.get(target));
          }
          return fd;
        }
        return fs.openSync(target, flags);
      },
    };
    const plugin2 = createPlugin({
      cabinetHome: home,
      connectorSource,
      shimSource,
      commandSource,
      env,
      log: () => {},
      exit: () => {},
      seatOptions: { fetchFn: room.fetchFn },
      programOptions,
      tieOptions: { io: io2, zeroLinkBudgetOptions: fc2.options },
    });
    const stop2 = plugin2(fakeServer());
    stopBeforeRemoval(t, stop2);
    assert.equal(fc2.clock, 12 * ZERO_LINK_WAIT_STEP_MS, 'second start gets a fresh full budget');
    assert.equal(opensStart2.get(tiePath), 7);
    assert.equal(opensStart2.get(list1), 7);
  }

  // 8. One start spanning BOTH inspectStorageTie AND tieStorage (storage_deleted path) shares ONE limit.
  {
    const base = scratch(t, true);
    const home = path.dirname(base);
    const d1 = desktop(home, 'tp1', path.join(base, 'storage-tp1'), path.join(base, 'share-tp1'));
    const d2 = desktop(home, 'tp2', path.join(base, 'storage-tp2'), path.join(base, 'share-tp2'));
    bind(home, d1, d2);
    // Delete d1's daemon.json so inspectStorageTie returns state: 'new', reason: 'storage_deleted', and plugin start calls tieStorage!
    fs.unlinkSync(bindingFile(d1.storage));
    const list1 = listFile(home, d1.storage);
    const list2 = listFile(home, d2.storage);
    const rec1Text = fs.readFileSync(list1, 'utf8');
    const rec2Text = fs.readFileSync(list2, 'utf8');
    const install = makeFakePaseoInstall(path.join(base, 'paseo-install'));
    const programOptions = { entry: install.entry, execPath: '/usr/bin/node', electron: false };
    const env = {
      AC_COWORK_URL: ORIGIN,
      PASEO_HOME: d1.daemon_home,
      PASEO_ROOMS_HOME: d1.storage,
      AC_COWORK_SHARE_DIR: d1.share_folder,
      [ROOT_OVERRIDE]: path.join(base, 'incidents-tp1'),
    };
    const room = new FakeRoom({ origin: ORIGIN });
    const fc = makeFakeClock();
    let list2Opens = 0;
    const io = {
      ...fs,
      openSync(target, flags) {
        if (target === list2) {
          list2Opens++;
          if (!fs.existsSync(target)) write600(target, rec2Text);
          const fd = fs.openSync(target, flags);
          // First 10 opens (50 ms) during inspectStorageTie see nlink 0; open 11 succeeds so inspectStorageTie finishes.
          // Then during tieStorage Step 1 (open 12+), list2 stays nlink 0 forever -> uses only remaining 150 ms!
          if (list2Opens <= 10 || list2Opens >= 12) {
            fs.unlinkSync(target);
            write600(target, rec2Text);
          }
          return fd;
        }
        return fs.openSync(target, flags);
      },
    };
    const plugin = createPlugin({
      cabinetHome: home,
      connectorSource,
      shimSource,
      commandSource,
      env,
      log: () => {},
      exit: () => {},
      seatOptions: { fetchFn: room.fetchFn },
      programOptions,
      tieOptions: { io, zeroLinkBudgetOptions: fc.options },
    });
    assert.throws(() => plugin({ addHook: () => {}, handle: () => {} }), /has 0 hard links, must be 1/);
    assert.equal(fc.clock, ZERO_LINK_MAX_WAIT_MS, 'inspectStorageTie + tieStorage in one start share ONE 200 ms limit');
    assert.ok(list2Opens > 12, 'both inspectStorageTie and tieStorage ran in this start');
    assert.ok(rec1Text.includes(d1.storage));
  }

  // 9. `rooms protect` (`check`) and `rooms status` (`statusNotice`): second outer action after a used-up one gets full time again.
  {
    const base = scratch(t, true);
    const home = path.dirname(base);
    const untied = desktop(home, 'pu', path.join(base, 'storage-untied'), path.join(base, 'share-untied'));
    const sibling = desktop(home, 'ps', path.join(base, 'storage-sibling'), path.join(base, 'share-sibling'));
    bind(home, sibling);
    // Make untied storage non-empty (has bindings.json) with no tie file -> untied.
    fs.mkdirSync(untied.storage, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(untied.storage, 'bindings.json'), '{"version":1,"agents":{}}\n', { mode: 0o600 });
    const bindings = new Bindings(untied.storage);
    const siblingList = listFile(home, sibling.storage);
    const siblingText = fs.readFileSync(siblingList, 'utf8');
    const install = makeFakePaseoInstall(path.join(base, 'paseo-install'));
    const programOptions = { entry: install.entry, execPath: '/usr/bin/node', electron: false };
    const env = {
      AC_COWORK_URL: ORIGIN,
      PASEO_HOME: untied.daemon_home,
      PASEO_ROOMS_HOME: untied.storage,
      AC_COWORK_SHARE_DIR: untied.share_folder,
    };

    let phase = 'exhaust';
    let siblingOpens = 0;
    let actionClock = 0;
    const actionPauses = [];
    const io = {
      ...fs,
      openSync(target, flags) {
        if (target === siblingList) {
          siblingOpens++;
          if (!fs.existsSync(target)) write600(target, siblingText);
          const fd = fs.openSync(target, flags);
          if (phase === 'exhaust' || (phase === 'recover6' && siblingOpens <= 6)) {
            fs.unlinkSync(target);
            write600(target, siblingText);
          }
          return fd;
        }
        return fs.openSync(target, flags);
      },
    };
    const protect = createProtect({
      root: untied.storage,
      env,
      cabinetHome: home,
      bindings,
      initialState: 'untied',
      tieOptions: {
        io,
        zeroLinkBudgetOptions: {
          wait: ms => { actionPauses.push(ms); actionClock += ms; },
          now: () => actionClock,
        },
      },
      programOptions,
      getPaseo: () => null,
      log: () => {},
    });

    // First `rooms protect` check: exhausts the 200 ms budget on sibling list file -> refused.
    const check1 = await protect.check();
    assert.equal(check1.state, 'refused');
    assert.match(check1.message, /has 0 hard links, must be 1/);
    assert.equal(actionClock, ZERO_LINK_MAX_WAIT_MS);

    // Second `rooms protect` check: gets a fresh full budget -> survives 6 opens (30 ms) and succeeds!
    phase = 'recover6';
    siblingOpens = 0;
    actionClock = 0;
    actionPauses.length = 0;
    write600(siblingList, siblingText);
    const check2 = await protect.check();
    assert.equal(check2.state, 'ready');
    assert.equal(actionClock, 6 * ZERO_LINK_WAIT_STEP_MS, 'second rooms protect gets fresh full budget');

    // Apply so pendingReload = true, then exercise `rooms status` (`statusNotice`) twice:
    phase = 'clean';
    write600(siblingList, siblingText);
    const applied = await protect.apply({ sha256: check2.sha256 });
    assert.equal(applied.state, 'applied');

    // First `rooms status`: exhausts 200 ms budget -> reports damaged tie notice.
    phase = 'exhaust';
    siblingOpens = 0;
    actionClock = 0;
    const status1 = protect.statusNotice();
    assert.match(status1, /tie on disk has a problem/);
    assert.equal(actionClock, ZERO_LINK_MAX_WAIT_MS);

    // Second `rooms status`: gets a fresh full budget -> survives 6 opens (30 ms) -> reports PENDING_RELOAD_NOTICE!
    phase = 'recover6';
    siblingOpens = 0;
    actionClock = 0;
    write600(siblingList, siblingText);
    const status2 = protect.statusNotice();
    assert.equal(status2, PENDING_RELOAD_NOTICE);
    assert.equal(actionClock, 6 * ZERO_LINK_WAIT_STEP_MS, 'second rooms status gets fresh full budget');
  }
});
