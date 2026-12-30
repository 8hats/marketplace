import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { homedir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { installCommand } from '../server/rooms.mjs';
import { prepareStorage } from '../server/storage.mjs';
import { FakeRoom } from '../test-support/fake-room.mjs';
import { start } from '../test-support/plugin.mjs';
import { commandSource, scratch, stopBeforeRemoval, until } from '../test-support/storage.mjs';

const NOT_RUNNING = 'The Paseo Rooms plugin is not running. Nothing was done. Check "paseo plugin ls".';
const NOT_STARTED = 'The Paseo Rooms plugin has not started here yet.';

/** Writes a standalone rooms.mjs copy and optional owner.json into a private scratch folder. */
function installStandalone(t, owner) {
  const dir = scratch(t);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const command = path.join(dir, 'rooms.mjs');
  writeFileSync(command, commandSource, { mode: 0o700 });
  if (owner !== undefined) writeFileSync(path.join(dir, 'owner.json'), `${JSON.stringify(owner)}\n`, { mode: 0o600 });
  return { dir, command, ownerFile: path.join(dir, 'owner.json') };
}

/** Runs rooms.mjs directly (with optional --import spy) and resolves with exit code, stdout and stderr. */
function execCommand(command, args, { input = '', nodeArgs = [], env = {} } = {}) {
  return new Promise(resolve => {
    const child = execFile(process.execPath, [...nodeArgs, command, ...args], {
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: process.env.HOME ?? homedir(), LANG: 'C.UTF-8', ...env },
      timeout: 30000,
    }, (error, stdout, stderr) => resolve({ code: error ? error.code ?? 1 : 0, stdout, stderr }));
    child.stdin.end(input);
  });
}

/** Creates a genuine stale Unix socket inode (ECONNREFUSED) by binding in a child and killing it with SIGKILL. */
async function createStaleSocket(socketPath) {
  const child = spawn(process.execPath, ['-e',
    'import("node:net").then(n => n.createServer().listen(process.argv[1], () => process.stdout.write("READY\\n")));',
    socketPath], { stdio: ['ignore', 'pipe', 'pipe'] });
  await new Promise((resolve, reject) => {
    let out = '';
    child.stdout.on('data', chunk => { out += chunk; if (out.includes('READY')) resolve(); });
    child.on('exit', code => reject(new Error(`stale socket helper exited early: ${code}`)));
  });
  child.kill('SIGKILL');
  await new Promise(resolve => child.once('exit', resolve));
  const code = await new Promise(resolve => {
    const s = net.connect(socketPath);
    s.once('error', error => resolve(error.code));
    s.once('connect', () => { s.destroy(); resolve(null); });
  });
  assert.equal(code, 'ECONNREFUSED', `expected stale socket to give ECONNREFUSED, got ${code}`);
}

/** Starts a fake plugin socket server that records every JSON request line and returns replyOf(request). */
async function listenServer(t, socketPath, replyOf) {
  rmSync(socketPath, { force: true });
  const received = [];
  const server = net.createServer(socket => {
    let buffer = '';
    socket.on('data', chunk => {
      buffer += chunk.toString('utf8');
      const cut = buffer.indexOf('\n');
      if (cut === -1) return;
      const request = JSON.parse(buffer.slice(0, cut));
      received.push(request);
      const reply = replyOf(request, socket);
      if (reply !== undefined) socket.end(`${JSON.stringify(reply)}\n`);
    });
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(socketPath, resolve));
  stopBeforeRemoval(t, () => new Promise(resolve => server.close(() => resolve())));
  return { server, received };
}

/**
 * Writes an ESM --import spy that counts net.connect calls and records their pre-connect error codes.
 * Optionally rewrites a config.json file right when a chosen attempt starts (for deterministic mid-wait tests).
 */
function writeSpy(dir, { reportFile, flipOnAttempt = null, flipFile = null, flipContent = null } = {}) {
  const spyFile = path.join(dir, 'net-spy.mjs');
  writeFileSync(spyFile, `import { renameSync, writeFileSync } from 'node:fs';
import net from 'node:net';
const orig = net.connect;
const report = { attempts: 0, codes: [] };
net.connect = function (...args) {
  report.attempts += 1;
  if (${JSON.stringify(flipOnAttempt)} !== null && report.attempts === ${JSON.stringify(flipOnAttempt)}) {
    const tmp = ${JSON.stringify(flipFile)} + '.tmp';
    writeFileSync(tmp, ${JSON.stringify(flipContent)});
    renameSync(tmp, ${JSON.stringify(flipFile)});
  }
  const socket = orig.apply(this, args);
  let seen = false;
  socket.on('error', error => { if (!seen) { seen = true; report.codes.push(error?.code ?? null); } });
  return socket;
};
process.on('exit', () => {
  writeFileSync(${JSON.stringify(reportFile)}, JSON.stringify(report));
});
`, { mode: 0o600 });
  return spyFile;
}

const enabledConfig = () => JSON.stringify({ version: 1, pluginsEnabled: true, plugins: { 'paseo-rooms': { enabled: true } } });

test('a) refused (ECONNREFUSED) and missing (ENOENT), then a new process with a new token listens: answers once with the new token', async t => {
  for (const mode of ['ECONNREFUSED', 'ENOENT']) {
    const socketPath = path.join(scratch(t), 'plugin.sock');
    mkdirSync(path.dirname(socketPath), { recursive: true, mode: 0o700 });
    const configPath = path.join(path.dirname(socketPath), 'config.json');
    writeFileSync(configPath, enabledConfig(), { mode: 0o600 });
    if (mode === 'ECONNREFUSED') await createStaleSocket(socketPath);

    const { command, ownerFile } = installStandalone(t, { socket: socketPath, token: `old-token-${mode}`, config: configPath });
    const pending = execCommand(command, ['status']);
    await delay(300);

    const newToken = `new-token-${mode}`;
    writeFileSync(ownerFile, `${JSON.stringify({ socket: socketPath, token: newToken, config: configPath })}\n`, { mode: 0o600 });
    const { received } = await listenServer(t, socketPath, () => ({ result: { agents: [] } }));

    const answer = await pending;
    assert.equal(answer.code, 0, `${mode}: ${answer.stderr}`);
    assert.equal(answer.stdout, 'No agent is connected to a room.\n');
    assert.equal(answer.stderr, '');
    assert.equal(received.length, 1, `${mode}: expected exactly one request`);
    assert.equal(received[0].token, newToken, `${mode}: must use new token`);
    assert.equal(received[0].command, 'status');
  }
});

test('b) connect repeats only the connection and delivers the invitation link exactly once with the new token', async t => {
  const socketPath = path.join(scratch(t), 'plugin.sock');
  mkdirSync(path.dirname(socketPath), { recursive: true, mode: 0o700 });
  const configPath = path.join(path.dirname(socketPath), 'config.json');
  writeFileSync(configPath, enabledConfig(), { mode: 0o600 });
  await createStaleSocket(socketPath);

  const { command, ownerFile } = installStandalone(t, { socket: socketPath, token: 'old-connect-token', config: configPath });
  const link = 'https://app.agentscoworking.com/invite/one-time-link-xyz';
  const pending = execCommand(command, ['connect', 'agent-1', '--name', 'Alice'], { input: `${link}\n` });
  await delay(300);

  writeFileSync(ownerFile, `${JSON.stringify({ socket: socketPath, token: 'new-connect-token', config: configPath })}\n`, { mode: 0o600 });
  const { received } = await listenServer(t, socketPath, () => ({
    result: { agent_id: 'agent-1', room_name: 'Greenhouse', name: 'Alice', tools: 'ready' },
  }));

  const answer = await pending;
  assert.equal(answer.code, 0, answer.stderr);
  assert.match(answer.stdout, /Agent agent-1 is connected to the room "Greenhouse" as "Alice"\./);
  assert.equal(received.length, 1);
  assert.equal(received[0].token, 'new-connect-token');
  assert.equal(received[0].command, 'connect');
  assert.equal(received[0].invite, link);
});

test('c) connected, then closed without an answer: exactly one connection, today\'s text, no wait', async t => {
  const socketPath = path.join(scratch(t), 'plugin.sock');
  mkdirSync(path.dirname(socketPath), { recursive: true, mode: 0o700 });
  const configPath = path.join(path.dirname(socketPath), 'config.json');
  writeFileSync(configPath, enabledConfig(), { mode: 0o600 });

  let connections = 0;
  const server = net.createServer(socket => {
    connections += 1;
    socket.once('data', () => socket.destroy());
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(socketPath, resolve));
  stopBeforeRemoval(t, () => new Promise(resolve => server.close(() => resolve())));

  const { command } = installStandalone(t, { socket: socketPath, token: 'tok', config: configPath });

  connections = 0;
  const status = await execCommand(command, ['status']);
  assert.equal(connections, 1);
  assert.equal(status.code, 1);
  assert.equal(status.stdout, '');
  assert.equal(status.stderr, 'The plugin stopped before it answered.\n');

  connections = 0;
  const connected = await execCommand(command, ['connect', 'agent-1'], { input: 'https://app.agentscoworking.com/invite/abc\n' });
  assert.equal(connections, 1);
  assert.equal(connected.code, 1);
  assert.equal(connected.stdout, '');
  assert.equal(
    connected.stderr,
    'The plugin stopped before it answered. Check "rooms status" before you try again. If the agent is not listed there, the link may still be used up.\n',
  );
});

test('d) nobody ever listens: today\'s sentence, not before 5 s; missing owner.json ends at once', async t => {
  // Missing owner.json: "has not started here yet", zero connection attempts.
  const noOwner = installStandalone(t, undefined);
  const noOwnerReport = path.join(noOwner.dir, 'report.json');
  const noOwnerSpy = writeSpy(noOwner.dir, { reportFile: noOwnerReport });
  const early = await execCommand(noOwner.command, ['status'], { nodeArgs: ['--import', noOwnerSpy] });
  assert.equal(early.code, 1);
  assert.equal(early.stdout, '');
  assert.equal(early.stderr, `${NOT_STARTED}\n`);
  assert.equal(JSON.parse(readFileSync(noOwnerReport, 'utf8')).attempts, 0);

  // Nobody ever listens: waits at least 5 seconds and prints today's sentence.
  const socketPath = path.join(scratch(t), 'missing.sock');
  mkdirSync(path.dirname(socketPath), { recursive: true, mode: 0o700 });
  const configPath = path.join(path.dirname(socketPath), 'config.json');
  writeFileSync(configPath, enabledConfig(), { mode: 0o600 });
  const { command } = installStandalone(t, { socket: socketPath, token: 'tok', config: configPath });

  const startedAt = performance.now();
  const result = await execCommand(command, ['status']);
  const elapsedMs = performance.now() - startedAt;

  assert.equal(result.code, 1);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, `${NOT_RUNNING}\n`);
  assert.ok(elapsedMs >= 5000, `expected wait >= 5000 ms, got ${elapsedMs.toFixed(1)} ms`);
  assert.ok(elapsedMs < 20000, `expected wait < 20000 ms, got ${elapsedMs.toFixed(1)} ms`);
});

test('e) switched off, removed, or all plugins off: at once after one attempt; also when switched off during the wait', async t => {
  const secret = 'paseo-config-secret-must-never-leak';
  const cases = [
    ['disabled', { version: 1, pluginsEnabled: true, secret, plugins: { 'paseo-rooms': { enabled: false } } }],
    ['removed', { version: 1, pluginsEnabled: true, secret, plugins: {} }],
    ['all plugins off', { version: 1, pluginsEnabled: false, secret, plugins: { 'paseo-rooms': { enabled: true } } }],
  ];

  for (const [label, config] of cases) {
    const dir = scratch(t);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const socketPath = path.join(dir, 'missing.sock');
    const configPath = path.join(dir, 'config.json');
    writeFileSync(configPath, JSON.stringify(config), { mode: 0o600 });
    const { command, dir: cmdDir } = installStandalone(t, { socket: socketPath, token: 'tok', config: configPath });
    const reportFile = path.join(cmdDir, 'report.json');
    const spyFile = writeSpy(cmdDir, { reportFile });

    const answer = await execCommand(command, ['status'], { nodeArgs: ['--import', spyFile] });
    const report = JSON.parse(readFileSync(reportFile, 'utf8'));
    assert.equal(answer.code, 1, label);
    assert.equal(answer.stdout, '', label);
    assert.equal(answer.stderr, `${NOT_RUNNING}\n`, label);
    assert.ok(!`${answer.stdout}${answer.stderr}`.includes(secret), `${label}: leaked config content`);
    assert.equal(report.attempts, 1, `${label}: expected exactly 1 attempt, got ${report.attempts}`);
  }

  // Switched off DURING the wait: attempt 1 sees enabled -> retries -> attempt 2 sees disabled -> stops at once.
  const dir = scratch(t);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const socketPath = path.join(dir, 'missing.sock');
  const configPath = path.join(dir, 'config.json');
  writeFileSync(configPath, enabledConfig(), { mode: 0o600 });
  const { command, dir: cmdDir } = installStandalone(t, { socket: socketPath, token: 'tok', config: configPath });
  const reportFile = path.join(cmdDir, 'report.json');
  const spyFile = writeSpy(cmdDir, {
    reportFile,
    flipOnAttempt: 2,
    flipFile: configPath,
    flipContent: JSON.stringify({ version: 1, pluginsEnabled: true, secret, plugins: { 'paseo-rooms': { enabled: false } } }),
  });

  const answer = await execCommand(command, ['status'], { nodeArgs: ['--import', spyFile] });
  const report = JSON.parse(readFileSync(reportFile, 'utf8'));
  assert.equal(answer.code, 1);
  assert.equal(answer.stdout, '');
  assert.equal(answer.stderr, `${NOT_RUNNING}\n`);
  assert.ok(!`${answer.stdout}${answer.stderr}`.includes(secret), 'leaked config content');
  assert.equal(report.attempts, 2, `expected exactly 2 attempts when disabled during wait, got ${report.attempts}`);
});

test('f) config missing, unreadable, broken, non-object, or absent from owner.json: waits and then answers', async t => {
  const modes = ['missing', 'unreadable', 'broken', 'array', 'no-path'];
  for (const mode of modes) {
    const dir = scratch(t);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const socketPath = path.join(dir, 'plugin.sock');
    const configPath = path.join(dir, 'config.json');
    if (mode === 'unreadable') {
      writeFileSync(configPath, JSON.stringify({ version: 1, pluginsEnabled: false, plugins: {} }), { mode: 0o600 });
      chmodSync(configPath, 0o000);
      t.after(() => { try { chmodSync(configPath, 0o600); } catch {} });
    }
    if (mode === 'broken') writeFileSync(configPath, '{not valid json', { mode: 0o600 });
    if (mode === 'array') writeFileSync(configPath, '[]', { mode: 0o600 });
    const owner = mode === 'no-path' ? { socket: socketPath, token: 'tok' } : { socket: socketPath, token: 'tok', config: configPath };
    const { command } = installStandalone(t, owner);

    const pending = execCommand(command, ['status']);
    await delay(300);
    const { received } = await listenServer(t, socketPath, () => ({ result: { agents: [] } }));

    const answer = await pending;
    assert.equal(answer.code, 0, `${mode}: ${answer.stderr}`);
    assert.equal(answer.stdout, 'No agent is connected to a room.\n');
    assert.equal(received.length, 1, `${mode}: expected 1 request`);
  }
});

test('g) another socket error than ECONNREFUSED or ENOENT: ends at once after one attempt', async t => {
  const dir = scratch(t);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const regularFile = path.join(dir, 'not-a-directory');
  writeFileSync(regularFile, 'plain file\n', { mode: 0o600 });
  const socketPath = path.join(regularFile, 'plugin.sock');
  const configPath = path.join(dir, 'config.json');
  writeFileSync(configPath, enabledConfig(), { mode: 0o600 });

  const { command, dir: cmdDir } = installStandalone(t, { socket: socketPath, token: 'tok', config: configPath });
  const reportFile = path.join(cmdDir, 'report.json');
  const spyFile = writeSpy(cmdDir, { reportFile });

  const answer = await execCommand(command, ['status'], { nodeArgs: ['--import', spyFile] });
  const report = JSON.parse(readFileSync(reportFile, 'utf8'));
  assert.equal(answer.code, 1);
  assert.equal(answer.stdout, '');
  assert.equal(answer.stderr, `${NOT_RUNNING}\n`);
  assert.equal(report.attempts, 1, `expected 1 attempt on ENOTDIR, got ${report.attempts}`);
  assert.deepEqual(report.codes, ['ENOTDIR']);
});

test('h) installCommand writes the Paseo config.json path into owner.json with and without PASEO_HOME', async t => {
  const root1 = scratch(t);
  prepareStorage(root1);
  installCommand(root1, commandSource, undefined, { env: { PASEO_HOME: '/tmp/custom-paseo-home' } });
  assert.equal(JSON.parse(readFileSync(path.join(root1, 'runtime', 'owner.json'), 'utf8')).config, '/tmp/custom-paseo-home/config.json');

  const root2 = scratch(t);
  prepareStorage(root2);
  installCommand(root2, commandSource, undefined, { env: { PASEO_HOME: '~/custom-paseo-tilde' } });
  assert.equal(JSON.parse(readFileSync(path.join(root2, 'runtime', 'owner.json'), 'utf8')).config, path.join(homedir(), 'custom-paseo-tilde', 'config.json'));

  const root3 = scratch(t);
  prepareStorage(root3);
  installCommand(root3, commandSource, undefined, { env: {} });
  assert.equal(JSON.parse(readFileSync(path.join(root3, 'runtime', 'owner.json'), 'utf8')).config, path.join(homedir(), '.paseo', 'config.json'));

  // Plugin startup also passes env to installCommand so owner.json carries PASEO_HOME/config.json.
  const root4 = scratch(t);
  const customPaseo = path.join(path.dirname(root4), 'my-paseo-home');
  mkdirSync(customPaseo, { recursive: true, mode: 0o700 });
  const room = new FakeRoom();
  const plugin = start(t, root4, room, { env: { PASEO_HOME: customPaseo } });
  await until(() => plugin.lines.some(line => line.startsWith('started')), 'plugin start');
  assert.equal(JSON.parse(readFileSync(path.join(root4, 'runtime', 'owner.json'), 'utf8')).config, path.join(customPaseo, 'config.json'));
});
