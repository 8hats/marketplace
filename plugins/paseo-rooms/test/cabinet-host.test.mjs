import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { PaseoCli } from '../server/paseo-cli.mjs';
import { cabinetPrograms, checkRuntime } from '../server/programs.mjs';
import fs, { mkdirSync } from 'node:fs';
import path from 'node:path';
import { scratch } from '../test-support/storage.mjs';

const home = '/home/owner', local = home + '/.local', prefix = local + '/opt/paseo-0.22.4';
const worker = '/node_modules/@getpaseo/server/dist/server/server/plugins/plugin-process.js';
const cli = '/node_modules/@getpaseo/cli/bin/paseo';
const desktop = '/opt/Paseo/Paseo.bin', archive = '/opt/Paseo/resources/app.asar';
const account = { username: 'owner', uid: 1000, gid: 2000, homedir: home };
const node = local + '/opt/node-v22.20.0-linux-x64/bin/node';

// A synthetic Linux installation. No provider, account file or live daemon is changed.
function host({ base = prefix, execPath = node, electron = false } = {}) {
  const files = new Set([execPath, base + worker, base + cli, '/usr/bin/env']);
  if (electron) files.add(archive);
  const logs = [], permissions = new Map(), data = {
    '/etc/passwd': 'owner:x:1000:2000::/home/owner:/bin/sh\n',
    '/etc/group': 'owner:x:2000:owner\n',
    '/etc/nsswitch.conf': 'passwd: files\ngroup: files\n',
  };
  const io = {
    lstatSync(file) {
      if (!files.has(file) && ![...files].some(item => item.startsWith(file === '/' ? '/' : file + '/'))) return undefined;
      const personal = file === home || file.startsWith(home + '/');
      return { uid: personal ? 1000 : 0, gid: personal ? 2000 : 0, mode: file === archive ? 0o644 : 0o755,
        isFile: () => files.has(file), isDirectory: () => !files.has(file), ...permissions.get(file) };
    },
    readFileSync(file) { if (!data[file]) throw new Error('unreadable'); return data[file]; },
    openSync: () => 1, closeSync() {}, readSync(_fd, buffer) { return buffer.write('\x7fELF'); },
  };
  return { files, permissions, data, logs, io, options: { entry: base + worker, execPath, electron, io, account, log: line => logs.push(line) } };
}

test('the user installation wins over system programs, changed PATH and PASEO_CLI', t => {
  const { options, files, permissions } = host();
  files.add('/usr/bin/node');
  files.add('/usr/lib' + cli);
  const root = scratch(t);
  mkdirSync(root + '/runtime', { recursive: true });
  for (const PATH of ['/tmp/first', '/tmp/other']) {
    const programs = cabinetPrograms(options);
    const found = PaseoCli.find({ root, cabinet: true, programs, env: { PASEO_HOME: root, PATH, PASEO_CLI: '/usr/lib' + cli } });
    assert.equal(found.command[0], node);
    assert.equal(found.command.at(-1), prefix + cli);
    assert.equal(found.env.PATH, '/dev/null');
    permissions.set(prefix, { mode: 0o777 });
    assert.throws(() => programs.checkCli(), /chmod.*paseo-0.22.4/);
    permissions.clear();
  }
});

test('Desktop checks the physical archive and uses Electron in Node mode', t => {
  const { options, permissions } = host({ base: archive, execPath: desktop, electron: true });
  const programs = cabinetPrograms(options), root = scratch(t);
  mkdirSync(root + '/runtime', { recursive: true });
  const found = PaseoCli.find({ root, cabinet: true, programs, env: { PASEO_HOME: root, PATH: '/tmp' } });
  assert.deepEqual(found.command, [desktop, archive + cli]);
  assert.equal(found.env.ELECTRON_RUN_AS_NODE, '1');
  assert.equal(programs.interpreter, '/usr/bin/env -S ELECTRON_RUN_AS_NODE=1 ' + desktop);
  permissions.set(archive, { mode: 0o666 });
  assert.throws(() => programs.checkCli(), /app\.asar/);
});

test('a refused running program cannot select an otherwise valid system Node or CLI', () => {
  for (const [file, change] of [[node, { uid: 1001 }], [node, { isFile: () => false }],
    [node, { mode: 0o775 }], [local, { mode: 0o775 }], [local + '/.git', null]]) {
    const { options, files, permissions, logs } = host();
    files.add('/usr/bin/node');
    files.add('/usr/lib' + cli);
    if (change) permissions.set(file, change);
    else files.add(file);
    const programs = cabinetPrograms(options);
    assert.equal(programs.node, undefined);
    assert.equal(programs.script, undefined);
    assert.equal(programs.interpreter, null);
    assert.equal(PaseoCli.find({ root: home, cabinet: true, programs, env: { PASEO_HOME: home } }), null);
    assert.throws(() => programs.checkNode(), /No safe interpreter/);
    assert.ok(logs[0].includes(change ? file : local + ': Contains .git'), logs[0]);
  }
});

test('both system prefixes work when the worker and programs actually run there', () => {
  for (const root of ['/usr', '/usr/local']) {
    const execPath = root + '/bin/node', base = root + '/lib';
    const { options } = host({ execPath, base });
    const programs = cabinetPrograms(options);
    assert.equal(programs.node, execPath);
    assert.equal(programs.script, base + cli);
    programs.checkCli();
  }
});

test('private storage is allowed and a group-writable .local names the repair', () => {
  const { options, permissions } = host();
  const root = local + '/share/paseo-rooms';
  checkRuntime(root, options);
  permissions.set(local, { mode: 0o775 });
  assert.throws(() => checkRuntime(root, options), error => error.message.includes("chmod g-w -- '" + local + "'"));
});

test('unsafe installation paths disable the CLI with the original reason, without trusting arbitrary npm resolution', () => {
  for (const change of [{ uid: 1001 }, { isDirectory: () => false }, { mode: 0o777 }]) {
    const { options, permissions, logs } = host();
    permissions.set(prefix, change);
    assert.equal(cabinetPrograms(options).script, undefined);
    assert.ok(logs[0].includes(prefix));
  }
});

test('Electron checks the physical archive even if its virtual filesystem reports a directory', () => {
  const { options, io } = host({ base: archive, execPath: desktop, electron: true });
  const stat = io.lstatSync, previous = process.noAsar;
  io.lstatSync = file => {
    if (file === archive && !process.noAsar) return { ...stat(file), isFile: () => false };
    if (file.startsWith(archive + '/') && process.noAsar) return undefined;
    return stat(file);
  };
  assert.equal(cabinetPrograms(options).script, archive + cli);
  assert.equal(process.noAsar, previous);
});

test('shared storage parents are refused', () => {
  const { options, files } = host();
  const root = local + '/other/storage';
  files.add(root + '/runtime/placeholder');
  const stat = options.io.lstatSync;
  options.io.lstatSync = file => file === local + '/other' ? { ...stat(file), mode: 0o775 } : stat(file);
  assert.throws(() => checkRuntime(root, options), /other.*chmod g-w/);
});

test('shared storage runtime folder itself is refused', () => {
  const { options, files } = host();
  const root = local + '/other/storage';
  const runtime = root + '/runtime';
  files.add(runtime + '/placeholder');
  const stat = options.io.lstatSync;
  options.io.lstatSync = file => file === runtime ? { ...stat(file), mode: 0o775 } : stat(file);
  assert.throws(() => checkRuntime(root, options), error => error.code === 'unsafe_runtime' && error.message.includes("chmod g-w -- '" + runtime + "'"));
  // The quotes show where the command ends, as in the other texts for the owner.
  assert.throws(() => checkRuntime(root, options), error => error.message.endsWith(` run "chmod g-w -- '${runtime}'".`));
});

test('Cabinet reports a shared CLI parent without trying a replacement', () => {
  const { options, files, permissions, logs } = host();
  files.add('/usr/lib' + cli);
  permissions.set(prefix, { mode: 0o775, gid: 555 });
  assert.equal(cabinetPrograms(options).script, undefined);
  assert.ok(logs.some(line => line.includes("chmod g-w -- '" + prefix + "'")));
});

test('programs in a version manager that is a Git clone are refused, with the folder and what to use instead', () => {
  const manager = home + '/.nvm', version = manager + '/versions/node/v22.20.0';
  const { options, files, permissions, logs } = host({ base: version + '/lib/node_modules/@getpaseo/cli', execPath: version + '/bin/node' });
  files.add(version + '/lib' + cli);
  assert.equal(cabinetPrograms(options).node, version + '/bin/node');
  assert.deepEqual(logs, []);
  files.add(manager + '/.git/HEAD');
  const advice = manager + ': Contains .git, so with guards on no program below it is run. ' +
    'Use Node and Paseo installed as system packages, or a version manager installed without Git.';
  const refused = cabinetPrograms(options);
  assert.equal(refused.interpreter, null);
  assert.ok(refused.launcherError.includes(advice), refused.launcherError);
  // Programs of the system are no replacement for the refused ones.
  files.add('/usr/bin/node');
  files.add('/usr/lib' + cli);
  logs.length = 0;
  const still = cabinetPrograms(options);
  assert.deepEqual([still.node, still.script, still.interpreter], [undefined, undefined, null]);
  assert.ok(still.launcherError.includes(advice), still.launcherError);
  assert.equal(logs.length, 1);
  // The same for the CLI alone, when Node itself is a program of the system.
  const cliOnly = cabinetPrograms({ ...options, execPath: '/usr/bin/node' });
  assert.deepEqual([cliOnly.node, cliOnly.script], ['/usr/bin/node', undefined]);
  assert.ok(cliOnly.launcherError.includes(advice), cliOnly.launcherError);
  assert.doesNotMatch(logs.join(' '), /delete|remove/i);
  permissions.set(manager, { mode: 0o775 });
  assert.throws(() => checkRuntime(manager + '/rooms', options), /chmod g-w/);
  permissions.clear();
  assert.throws(() => checkRuntime(manager + '/rooms', options), { message: 'unsafe_runtime: ' + manager + ': Inside a repository.' });
});

test('the shim checks both sandbox programs again after a change of permissions', () => {
  const { options, permissions, files } = host(), codex = '/usr/bin/codex';
  files.add(codex);
  const programs = cabinetPrograms(options);
  programs.checkSandbox(node, codex);
  assert.throws(() => programs.checkSandbox('/tmp/node', codex));
  assert.throws(() => programs.checkSandbox(node, '/tmp/codex'));
  permissions.set(codex, { mode: 0o777 });
  assert.throws(() => programs.checkSandbox(node, codex));
  permissions.clear();
  permissions.set(node, { mode: 0o777 });
  assert.throws(() => programs.checkSandbox(node, codex));
});

const opt = '/opt/tools', system = '/usr/bin/node';
const refusals = [['owned by the current user', { uid: 1000 }], ['owned by another user', { uid: 1001 }], ['group-writable', { mode: 0o775 }],
  ['writable by everybody', { mode: 0o777 }], ['a public temporary folder', { mode: 0o1777 }], ['a link', { isFile: () => false, isDirectory: () => false }]];
/** The file and every folder above it. */
const parts = file => file.split('/').map((_, index, names) => names.slice(0, index + 1).join('/') || '/');

test('a running CLI in any folder works when only root can change its whole path', () => {
  for (const base of [opt + '/lib', opt + '/lib/node_modules/@getpaseo/cli', '/srv/tools/paseo-0.22.4']) {
    const { options, files, permissions, logs } = host({ base, execPath: system });
    const script = base.endsWith('/cli') ? opt + '/lib' + cli : base + cli;
    files.add(script);
    const programs = cabinetPrograms(options);
    assert.deepEqual([programs.node, programs.script, programs.launcherError], [system, script, undefined]);
    assert.deepEqual(logs, []);
    programs.checkCli();
    // The same rules as below /usr, for the CLI and for the worker that names it, also after the selection.
    for (const file of new Set([...parts(script), ...parts(base + worker)])) {
      for (const [reason, change] of refusals) {
        permissions.set(file, change);
        assert.equal(cabinetPrograms(options).script, undefined, file + ' ' + reason);
        assert.throws(() => programs.checkCli(), { code: 'unsafe_runtime' }, file + ' ' + reason);
        permissions.clear();
      }
    }
    files.add('/opt/.git/HEAD'); files.add('/srv/.git/HEAD');
    assert.throws(() => programs.checkCli(), /Contains \.git/);
  }
});

test('a root-owned CLI is refused when the running worker does not belong to it', () => {
  for (const entry of [undefined, opt + '/daemon.js', opt + '/lib/../lib' + worker, 'lib' + worker, opt + '/lib' + worker + '.js']) {
    const { options } = host({ base: opt + '/lib', execPath: system });
    // Without an entry the default would be this test file.
    const programs = cabinetPrograms({ ...options, entry: entry ?? '' });
    assert.equal(programs.script, undefined);
    assert.match(programs.launcherError, /Cannot identify the running CLI/);
    assert.throws(() => programs.checkCli(), { code: 'paseo_cli_not_found' });
  }
});

test('Codex in any folder can be the sandbox when only root can change its whole path', () => {
  const vendor = opt + '/lib/node_modules/@openai/codex/vendor/x86_64-unknown-linux-musl/bin/codex';
  for (const codex of ['/usr/bin/codex', '/usr/local/bin/codex', opt + '/bin/codex', vendor]) {
    const { options, files, permissions, io } = host({ base: opt + '/lib', execPath: system });
    files.add(codex);
    const programs = cabinetPrograms(options), refused = { code: 'sandbox_unavailable' };
    programs.checkSandbox(system, codex);
    for (const file of parts(codex)) {
      for (const [reason, change] of refusals) {
        permissions.set(file, change);
        assert.throws(() => programs.checkSandbox(system, codex), { code: parts(system).includes(file) ? 'unsafe_runtime' : refused.code }, file + ' ' + reason);
        permissions.clear();
      }
    }
    permissions.set(codex, { mode: 0o644 });
    assert.throws(() => programs.checkSandbox(system, codex), refused);
    permissions.clear();
    const repository = parts(codex).at(-2) + '/.git';
    files.add(repository);
    assert.throws(() => programs.checkSandbox(system, codex), { code: repository === '/usr/bin/.git' ? 'unsafe_runtime' : refused.code });
    files.delete(repository);
    const { openSync, readSync } = io;
    io.openSync = file => file;
    io.readSync = (file, buffer) => buffer.write(file === codex ? '#!/u' : '\x7fELF');
    assert.throws(() => programs.checkSandbox(system, codex), refused);
    Object.assign(io, { openSync, readSync });
    programs.checkSandbox(system, codex);
  }
});

test('a program named codex that a user of the computer can write or replace is refused in every place', () => {
  for (const [codex, changes] of [
    ['/tmp/codex', { '/tmp': { mode: 0o1777 }, '/tmp/codex': { uid: 1001 } }],
    ['/tmp/codex', { '/tmp': { mode: 0o1777 } }],
    ['/tmp/tools/bin/codex', { '/tmp': { mode: 0o1777 } }],
    ['/var/tmp/codex', { '/var/tmp': { mode: 0o1777 } }],
    ['/dev/shm/codex', { '/dev/shm': { mode: 0o1777 } }],
    [local + '/bin/codex', {}],
    [local + '/lib/node_modules/@openai/codex/vendor/bin/codex', {}],
    ['/home/other/bin/codex', { '/home/other': { uid: 1001 }, '/home/other/bin': { uid: 1001 }, '/home/other/bin/codex': { uid: 1001 } }],
    ['/home/other/bin/codex', { '/home/other': { uid: 1001 } }],
    ['/usr/local/bin/codex', { '/usr/local/bin': { mode: 0o775, gid: 50 } }],
    ['/usr/bin/codex', { '/usr/bin/codex': { uid: 1001 } }],
    [opt + '/bin/codex', { [opt]: { uid: 1000 } }],
    [opt + '/bin/codex', { [opt + '/bin/codex']: { isFile: () => false } }],
    [opt + '/current/bin/codex', { [opt + '/current']: { isDirectory: () => false } }],
  ]) {
    const { options, files, permissions } = host({ base: opt + '/lib', execPath: system });
    files.add(codex);
    const programs = cabinetPrograms(options);
    for (const [file, change] of Object.entries(changes)) permissions.set(file, change);
    assert.throws(() => programs.checkSandbox(system, codex), error => ['sandbox_unavailable', 'unsafe_runtime'].includes(error.code), codex);
  }
});

test('a safe Codex that was installed or repaired after the plugin started can be the sandbox', () => {
  for (const codex of ['/usr/bin/codex', opt + '/bin/codex']) {
    const { options, files, permissions } = host({ base: opt + '/lib', execPath: system });
    const programs = cabinetPrograms(options);
    assert.throws(() => programs.checkSandbox(system, codex), { code: 'sandbox_unavailable' });
    files.add(codex);
    permissions.set(codex, { mode: 0o775 });
    assert.throws(() => programs.checkSandbox(system, codex), { code: 'sandbox_unavailable' });
    permissions.clear();
    programs.checkSandbox(system, codex);
  }
});

test('no other program, no relative path and no Codex in the home folder can be the sandbox', () => {
  const { options, files, permissions } = host({ base: opt + '/lib', execPath: system });
  const own = local + '/bin/codex', names = ['/usr/bin/bash', opt + '/bin/codex-helper', opt + '/bin/Codex', own];
  for (const file of [...names, opt + '/bin/codex']) files.add(file);
  // Even if root owns the home folder.
  for (const file of parts(own).slice(2)) permissions.set(file, { uid: 0 });
  const programs = cabinetPrograms(options);
  programs.checkSandbox(system, opt + '/bin/codex');
  for (const file of [...names, 'codex', opt + '/bin/../bin/codex', opt + '//bin/codex', opt + '/missing/codex', undefined, null, 1, {}]) {
    assert.throws(() => programs.checkSandbox(system, file), { code: 'sandbox_unavailable' }, String(file));
  }
});

test('npm global installation finds the CLI containing the worker', () => {
  for (const root of [local + '/lib', '/usr/local/lib']) {
    const base = root + '/node_modules/@getpaseo/cli';
    const { options, files } = host({ base, execPath: root.startsWith(home) ? node : '/usr/bin/node' });
    files.delete(base + cli);
    files.add(root + cli);
    const programs = cabinetPrograms(options);
    assert.equal(programs.script, root + cli);
    programs.checkCli();
  }
});

test('unpacked home Desktop always pairs the archive CLI with its own Electron', () => {
  const app = local + '/opt/paseo-desktop-0.22.4/opt/Paseo', base = app + '/resources/app.asar';
  const execPath = app + '/Paseo.bin';
  const { options, files, permissions } = host({ base, execPath, electron: true });
  files.add(base);
  files.add('/usr/bin/node');
  const programs = cabinetPrograms(options);
  assert.deepEqual([programs.node, programs.script, programs.electron], [execPath, base + cli, true]);
  permissions.set(base, { mode: 0o777 });
  assert.throws(() => programs.checkCli(), /app\.asar/);
  permissions.clear();
  permissions.set(execPath, { mode: 0o777 });
  const refused = cabinetPrograms(options);
  assert.equal(refused.node, undefined);
  assert.equal(refused.script, undefined);
});

test('private groups are refused equally with files and files systemd', () => {
  for (const sources of ['files', 'files systemd']) {
    const { options, data, permissions, logs } = host();
    data['/etc/nsswitch.conf'] = 'passwd: ' + sources + '\ngroup: ' + sources + '\n';
    assert.equal(cabinetPrograms(options).node, node);
    permissions.set(local, { mode: 0o775 });
    assert.equal(cabinetPrograms(options).node, undefined);
    assert.ok(logs.some(line => line.includes("chmod g-w -- '" + local + "'")));
    assert.throws(() => checkRuntime(local + '/share/paseo-rooms', options), /chmod g-w/);
  }
});

test('reject a writable ACL mask on files and parents even after selection', () => {
  for (const target of [node, prefix + cli, prefix, local]) {
    const { options, permissions } = host();
    const programs = cabinetPrograms(options);
    permissions.set(target, { mode: 0o775 });
    assert.throws(() => programs.checkCli(), error => error.message.includes("chmod g-w -- '" + target + "'"));
  }
});

test('real Linux access ACL on a private-group directory prevents reuse', async t => {
  if (process.platform !== 'linux' || !fs.existsSync('/usr/bin/python3')) return t.skip('Linux Python ACL fixture unavailable');
  const { execFileSync } = await import('node:child_process');
  const { chmodSync } = await import('node:fs');
  const { userInfo } = await import('node:os');
  const root = scratch(t, true), account = { ...userInfo(), homedir: root }, folder = root + '/.local';
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  chmodSync(folder, 0o755);
  const own = account.username + ':x:';
  const io = { ...fs, readFileSync(file, encoding) {
    if (file === '/etc/nsswitch.conf') return 'passwd: files\ngroup: files\n';
    if (file === '/etc/passwd') return own + account.uid + ':' + account.gid + '::/:/bin/sh\n';
    if (file === '/etc/group') return own + account.gid + ':\n';
    return fs.readFileSync(file, encoding);
  } };
  const verify = () => checkRuntime(folder + '/share/paseo-rooms', { io, account });
  verify();
  execFileSync('/usr/bin/python3', ['-I', '-S', '-c', `
import os, struct, sys
entries = [(1,7,-1),(2,7,65534),(4,5,-1),(16,7,-1),(32,5,-1)]
os.setxattr(sys.argv[1], 'system.posix_acl_access', struct.pack('<I',2) + b''.join(struct.pack('<HHi',*e) for e in entries))
`, folder]);
  assert.equal(fs.statSync(folder).mode & 0o777, 0o775);
  assert.throws(verify, /chmod g-w/);
});

test('saved seats poll and API hooks work when no interpreter can be launched', async t => {
  const { anyNode, setup, start, allPoll, shimSettings, FakePaseo } = await import('../test-support/plugin.mjs');
  anyNode(t);
  const { root, room } = await setup(t, { origin: 'https://app.agentscoworking.com', cabinetStorage: true });
  const original = fs.lstatSync;
  t.mock.method(fs, 'lstatSync', (file, options) => [process.execPath, '/usr/bin/node', '/usr/local/bin/node'].includes(file) ? undefined : original(file, options));
  room.requests.length = 0;
  const plugin = start(t, root, room, { cabinet: true });
  await allPoll(room, ['agent-a']);
  assert.ok(plugin.lines.some(line => line.includes('node_not_found')));
  assert.equal(await shimSettings(plugin, 'agent-a'), undefined);
  const { loseAnswer } = await import('../test-support/shim.mjs');
  const owner = { args: [root + '/runtime/owner.json'] };
  const { result } = await loseAnswer(owner, { op: 'rooms', command: 'status' });
  assert.ok(result.agents.some(agent => agent.agent_id === 'agent-a'));
  assert.ok(result.launcher_error.includes(process.execPath));
  assert.equal(fs.statSync(root + '/runtime/rooms.mjs').mode & 0o111, 0);
  assert.ok(!fs.readFileSync(root + '/runtime/rooms.mjs', 'utf8').startsWith('#!'));
  const paseo = new FakePaseo(plugin, { other: {} });
  await paseo.endTurn('other');
  assert.deepEqual(plugin.exits, []);
});

test('all writable parents on each path are named in a single quoted repair command', () => {
  const { options, files, permissions, logs } = host();
  const storage = local + "/share/owner's rooms";
  files.add(storage + '/runtime/placeholder');
  const programFolders = [local, local + '/opt', node.slice(0, -5)];
  const storageFolders = [local, local + '/share', storage];
  for (const name of [...programFolders, ...storageFolders]) permissions.set(name, { mode: 0o775 });
  const result = cabinetPrograms(options);
  assert.equal(result.node, undefined);
  assert.ok(logs[0].includes("chmod g-w -- '" + programFolders.join("' '") + "'"));
  assert.equal(logs[0].split('chmod ').length, 2);
  assert.throws(() => checkRuntime(storage, options), error => {
    assert.ok(error.message.includes("chmod g-w -- '" + local + "' '" + local + "/share' '" + local + "/share/owner'\\''s rooms'"));
    assert.equal(error.message.split('chmod ').length, 2);
    return true;
  });
});

/** Real folders, seen as installed by root. `codex` puts a program there and says whether it may be the sandbox. */
function place(t) {
  const root = scratch(t);
  mkdirSync(root, { recursive: true });
  const top = fs.realpathSync(root), { options } = host({ execPath: system }), io = { ...options.io }, synthetic = io.lstatSync;
  io.lstatSync = (file, look) => {
    if (!file.startsWith(top + '/') && !top.startsWith(file)) return synthetic(file, look);
    const info = fs.lstatSync(file, look);
    if (info) Object.assign(info, { uid: 0, mode: info.mode & ~0o7777 | 0o755 });
    return info;
  };
  const codex = (folder, homedir) => {
    const file = path.join(top, folder, 'codex');
    mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '');
    try { cabinetPrograms({ ...options, io, account: { ...account, homedir } }).checkSandbox(system, file); return 'accepted'; }
    catch (error) { assert.equal(error.code, 'sandbox_unavailable'); return 'refused'; }
  };
  mkdirSync(path.join(top, 'homes/me'), { recursive: true });
  return { top, codex };
}

test('Codex in the home folder is refused as the sandbox, also when the system names that folder through a link', t => {
  const { top, codex } = place(t), linked = path.join(top, 'link/me');
  fs.symlinkSync('homes', path.join(top, 'link'));
  assert.equal(codex('homes/me/tools', linked), 'refused');
  assert.equal(codex('homes/me2/tools', linked), 'accepted');
  // The link is followed again for every use.
  mkdirSync(path.join(top, 'moved'));
  fs.rmSync(path.join(top, 'link'));
  fs.symlinkSync('moved', path.join(top, 'link'));
  mkdirSync(path.join(top, 'moved/me'));
  assert.equal(codex('homes/me/tools', linked), 'accepted');
  assert.equal(codex('moved/me/tools', linked), 'refused');
});

test('Codex in the home folder is refused as the sandbox, also when the system names that folder with a slash at the end', t => {
  const { top, codex } = place(t), slash = path.join(top, 'homes/me') + '/';
  assert.equal(codex('homes/me/tools', slash), 'refused');
  assert.equal(codex('homes/me2/tools', slash), 'accepted');
});

test('no Codex is the sandbox when the home folder is the root of the system', t => {
  const { top, codex } = place(t);
  assert.equal(codex('opt/tools', path.join(top, 'homes/me')), 'accepted');
  assert.equal(codex('opt/tools', '/'), 'refused');
});

test('Codex inside a bare Git repository is refused as the sandbox', t => {
  const { top, codex } = place(t), homedir = path.join(top, 'homes/me'), parts = ['HEAD', 'objects', 'refs'];
  for (const missing of parts) {
    for (const name of parts) if (name !== missing) mkdirSync(path.join(top, 'no-' + missing, name), { recursive: true });
    assert.equal(codex('no-' + missing + '/tools', homedir), 'accepted', missing);
  }
  execFileSync('git', ['init', '--quiet', '--bare', path.join(top, 'bare')]);
  assert.equal(codex('bare', homedir), 'refused');
  assert.equal(codex('bare/tools/bin', homedir), 'refused');
});

const rootNode = '/opt/node-v22/bin/node';

function rootHost({ base = opt + '/lib', execPath = rootNode } = {}) {
  const result = host({ base, execPath });
  // A valid system Node is present, to verify refusals never fall back to it.
  result.files.add('/usr/bin/node');
  result.files.add('/usr/lib' + cli);
  return result;
}

function assertNodeRefused(options, checkRoot = home) {
  const programs = cabinetPrograms(options);
  assert.equal(programs.node, undefined);
  assert.equal(programs.script, undefined);
  assert.equal(programs.interpreter, null);
  assert.equal(PaseoCli.find({ root: checkRoot, cabinet: true, programs, env: { PASEO_HOME: checkRoot, PATH: '/usr/bin' } }), null);
  assert.throws(() => programs.checkNode(), { code: 'node_not_found' });
  return programs;
}

test('a running Node outside the home folder works when only root can change its whole path', t => {
  const root = scratch(t);
  mkdirSync(root + '/runtime', { recursive: true });
  for (const base of [opt + '/lib', prefix]) {
    const { options, files, logs } = rootHost({ base, execPath: rootNode });
    const codex = opt + '/bin/codex';
    files.add(codex);
    const programs = cabinetPrograms(options);
    assert.deepEqual([programs.node, programs.script, programs.interpreter, programs.launcherError],
      [rootNode, base + cli, rootNode, undefined]);
    assert.deepEqual(logs, []);
    programs.checkNode();
    programs.checkCli();
    programs.checkSandbox(rootNode, codex);
    const found = PaseoCli.find({ root, cabinet: true, programs, env: { PASEO_HOME: root, PATH: '/tmp/other' } });
    assert.equal(found.command[0], rootNode);
    assert.equal(found.command.at(-1), base + cli);
    assert.equal(found.env.PATH, '/dev/null');
  }
  // Wrong file names, unsupported path characters, non-executable and non-ELF scripts stay refused.
  for (const bad of ['/opt/node-v22/bin/nodejs', '/opt/node-v22/bin/node22', '/opt/node-v22/bin/Node',
    '/opt/node@22/bin/node', '/opt/node v22/bin/node', '/opt/node-v22/bin/../bin/node', 'node',
    '/' + 'a/'.repeat(120) + 'node']) {
    const { options } = rootHost({ execPath: bad });
    assertNodeRefused(options);
  }
  {
    const { options, permissions } = rootHost();
    permissions.set(rootNode, { mode: 0o644 });
    assertNodeRefused(options);
  }
  {
    const { options, io } = rootHost();
    io.readSync = (_fd, buffer) => buffer.write('#!/u');
    assertNodeRefused(options);
  }
});

test('a running Node outside the home folder is refused when a group may write it or a parent', () => {
  for (const part of parts(rootNode)) {
    const { options, permissions } = rootHost();
    permissions.set(part, { mode: 0o775 });
    assertNodeRefused(options);
  }
});

test('a running Node outside the home folder is refused when everybody may write it or a parent', () => {
  for (const part of parts(rootNode)) {
    const { options, permissions } = rootHost();
    permissions.set(part, { mode: 0o777 });
    assertNodeRefused(options);
  }
});

test('a running Node outside the home folder is refused when the file has the wrong owner', () => {
  for (const uid of [1000, 1001]) {
    const { options, permissions } = rootHost();
    permissions.set(rootNode, { uid });
    assertNodeRefused(options);
  }
});

test('a running Node outside the home folder is refused when a parent folder has the wrong owner', () => {
  for (const part of parts(rootNode).slice(0, -1)) {
    for (const uid of [1000, 1001]) {
      const { options, permissions } = rootHost();
      permissions.set(part, { uid });
      assertNodeRefused(options);
    }
  }
});

test('a running Node outside the home folder is refused when there is a link on the way', () => {
  for (const part of parts(rootNode)) {
    const { options, permissions } = rootHost();
    permissions.set(part, { isFile: () => false, isDirectory: () => false });
    assertNodeRefused(options);
  }
});

test('a running Node outside the home folder is refused below /tmp', () => {
  for (const [execPath, dir] of [['/tmp/node', '/tmp'], ['/tmp/tools/bin/node', '/tmp'],
    ['/var/tmp/node', '/var/tmp'], ['/dev/shm/node', '/dev/shm']]) {
    const { options, permissions } = rootHost({ execPath });
    permissions.set(dir, { mode: 0o1777 });
    assertNodeRefused(options);
  }
});

/** Real folders, seen as installed by root, for testing Node or Paseo against real home links and bare repos. */
function realPlace(t) {
  const root = scratch(t);
  mkdirSync(root, { recursive: true });
  const top = fs.realpathSync(root);
  mkdirSync(path.join(top, 'homes/me'), { recursive: true });
  const wrapIo = baseIo => {
    const synthetic = baseIo.lstatSync;
    return {
      ...baseIo,
      lstatSync(file, look) {
        if (!file.startsWith(top + '/') && !top.startsWith(file)) return synthetic(file, look);
        const info = fs.lstatSync(file, look);
        if (info) Object.assign(info, { uid: 0, mode: (info.mode & ~0o7777) | 0o755 });
        return info;
      },
    };
  };
  const makeNode = folder => {
    const file = path.join(top, folder, 'node');
    mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '');
    return file;
  };
  return { top, wrapIo, makeNode };
}

test('a running Node in the home folder is refused when Paseo was installed by root', t => {
  // Direct home path, owned by user and even owned by root.
  for (const rootOwned of [false, true]) {
    const { options, permissions } = rootHost({ base: opt + '/lib', execPath: node });
    if (rootOwned) for (const part of parts(node).slice(2)) permissions.set(part, { uid: 0 });
    assertNodeRefused(options);
  }
  // Home folder behind a symlink, with a trailing slash, or "/".
  const { top, wrapIo, makeNode } = realPlace(t);
  const linked = path.join(top, 'link/me');
  fs.symlinkSync('homes', path.join(top, 'link'));
  const check = (folder, homedir) => {
    const file = makeNode(folder);
    const { options } = rootHost({ base: opt + '/lib', execPath: file });
    const programs = cabinetPrograms({ ...options, io: wrapIo(options.io), account: { ...account, homedir } });
    return programs.node === file ? 'accepted' : 'refused';
  };
  assert.equal(check('homes/me/tools', linked), 'refused');
  assert.equal(check('homes/me2/tools', linked), 'accepted');
  assert.equal(check('homes/me/tools', path.join(top, 'homes/me') + '/'), 'refused');
  assert.equal(check('opt/tools', '/'), 'refused');
  // A Node in the home folder with Paseo in the home folder stays accepted.
  assert.equal(cabinetPrograms(host().options).node, node);
});

test('a running Node outside the home folder is refused inside a Git repository', t => {
  // Normal repository (.git directory) and worktree (.git file).
  for (const gitEntry of ['/opt/node-v22/.git/HEAD', '/opt/node-v22/.git']) {
    const { options, files } = rootHost();
    files.add(gitEntry);
    assertNodeRefused(options);
  }
  // Bare Git repository, and partial lookalikes that are not bare repositories.
  const { top, wrapIo, makeNode } = realPlace(t), homedir = path.join(top, 'homes/me');
  const bareParts = ['HEAD', 'objects', 'refs'];
  const check = folder => {
    const file = makeNode(folder);
    const { options } = rootHost({ base: opt + '/lib', execPath: file });
    const programs = cabinetPrograms({ ...options, io: wrapIo(options.io), account: { ...account, homedir } });
    return programs.node === file ? 'accepted' : 'refused';
  };
  for (const missing of bareParts) {
    for (const name of bareParts) if (name !== missing) mkdirSync(path.join(top, 'no-' + missing, name), { recursive: true });
    assert.equal(check('no-' + missing + '/tools'), 'accepted', missing);
  }
  execFileSync('git', ['init', '--quiet', '--bare', path.join(top, 'bare')]);
  assert.equal(check('bare'), 'refused');
  assert.equal(check('bare/tools/bin'), 'refused');
});

test('a running Node outside the home folder is refused if its path changes after start', t => {
  const codex = opt + '/bin/codex';
  const { options, files, permissions, io } = rootHost();
  files.add(codex);
  const programs = cabinetPrograms(options);
  assert.equal(programs.node, rootNode);
  programs.checkNode();
  programs.checkCli();
  programs.checkSandbox(rootNode, codex);
  for (const part of parts(rootNode)) {
    for (const [reason, change] of refusals) {
      permissions.set(part, change);
      assert.throws(() => programs.checkNode(), { code: 'unsafe_runtime' }, part + ' ' + reason);
      assert.throws(() => programs.checkCli(), { code: 'unsafe_runtime' }, part + ' ' + reason);
      assert.throws(() => programs.checkSandbox(rootNode, codex), { code: 'unsafe_runtime' }, part + ' ' + reason);
      permissions.clear();
    }
  }
  files.add('/opt/node-v22/.git');
  assert.throws(() => programs.checkNode(), /Contains \.git/);
  files.delete('/opt/node-v22/.git');
  for (const name of ['HEAD', 'objects', 'refs']) files.add('/opt/node-v22/' + name);
  assert.throws(() => programs.checkNode(), /Inside a repository/);
  for (const name of ['HEAD', 'objects', 'refs']) files.delete('/opt/node-v22/' + name);
  permissions.set(rootNode, { mode: 0o644 });
  assert.throws(() => programs.checkNode(), { code: 'unsafe_runtime' });
  permissions.clear();
  const { readSync } = io;
  io.readSync = (_fd, buffer) => buffer.write('#!/u');
  assert.throws(() => programs.checkNode(), { code: 'unsafe_runtime' });
  io.readSync = readSync;
  programs.checkNode();
  // Home link redirected after start so the accepted Node now lies inside real home.
  const { top, wrapIo, makeNode } = realPlace(t);
  const moved = makeNode('moved/me/tools'), linked = path.join(top, 'link/me');
  fs.symlinkSync('homes', path.join(top, 'link'));
  const realHost = rootHost({ base: opt + '/lib', execPath: moved });
  const live = cabinetPrograms({ ...realHost.options, io: wrapIo(realHost.options.io), account: { ...account, homedir: linked } });
  assert.equal(live.node, moved);
  live.checkNode();
  fs.rmSync(path.join(top, 'link'));
  fs.symlinkSync('moved', path.join(top, 'link'));
  assert.throws(() => live.checkNode(), { code: 'node_not_found' });
});

test('a root-owned Paseo command inside a bare Git repository is refused', t => {
  const { top, wrapIo } = realPlace(t), homedir = path.join(top, 'homes/me');
  const bare = path.join(top, 'bare');
  execFileSync('git', ['init', '--quiet', '--bare', bare]);
  const base = path.join(bare, 'paseo'), entryFile = base + worker, cliFile = base + cli;
  mkdirSync(path.dirname(entryFile), { recursive: true });
  mkdirSync(path.dirname(cliFile), { recursive: true });
  fs.writeFileSync(entryFile, '');
  fs.writeFileSync(cliFile, '');
  const { options } = host({ base, execPath: system });
  const programs = cabinetPrograms({ ...options, io: wrapIo(options.io), account: { ...account, homedir } });
  assert.equal(programs.node, system);
  assert.equal(programs.script, undefined);
  assert.match(programs.launcherError, /Inside a repository/);
  assert.throws(() => programs.checkCli(), { code: 'paseo_cli_not_found' });
  // Also refused when a bare repository appears after start.
  const cleanBase = path.join(top, 'clean/paseo'), cleanEntry = cleanBase + worker, cleanCli = cleanBase + cli;
  mkdirSync(path.dirname(cleanEntry), { recursive: true });
  mkdirSync(path.dirname(cleanCli), { recursive: true });
  fs.writeFileSync(cleanEntry, '');
  fs.writeFileSync(cleanCli, '');
  const cleanHost = host({ base: cleanBase, execPath: system });
  const cleanPrograms = cabinetPrograms({ ...cleanHost.options, io: wrapIo(cleanHost.options.io), account: { ...account, homedir } });
  assert.equal(cleanPrograms.script, cleanCli);
  cleanPrograms.checkCli();
  for (const name of ['HEAD', 'objects', 'refs']) mkdirSync(path.join(top, 'clean', name), { recursive: true });
  assert.throws(() => cleanPrograms.checkCli(), /Inside a repository/);
});

function assertCliRefused(options, { expectNode = true, checkRoot = home } = {}) {
  const programs = cabinetPrograms(options);
  if (expectNode) assert.equal(programs.node, options.execPath);
  assert.equal(programs.script, undefined);
  assert.ok(programs.launcherError);
  assert.equal(PaseoCli.find({ root: checkRoot, cabinet: true, programs, env: { PASEO_HOME: checkRoot, PATH: '/usr/bin' } }), null);
  assert.throws(() => programs.checkCli(), { code: expectNode ? 'paseo_cli_not_found' : 'node_not_found' });
  return programs;
}

test('a root-owned Paseo command is refused when a group or another user can change it or a folder above it', () => {
  const base = opt + '/lib', cliFile = base + cli, entryFile = base + worker;
  const good = rootHost({ base, execPath: system });
  assert.equal(cabinetPrograms(good.options).script, cliFile);
  const targets = [...new Set([...parts(cliFile), ...parts(entryFile)])];
  for (const part of targets) {
    for (const change of [{ mode: 0o775 }, { mode: 0o777 }, { uid: 1000 }, { uid: 1001 }]) {
      const { options, permissions } = rootHost({ base, execPath: system });
      permissions.set(part, change);
      assertCliRefused(options, { expectNode: part !== '/' });
    }
  }
});

test('a root-owned Paseo command is refused inside a Git clone or worktree', () => {
  const base = opt + '/lib', cliFile = base + cli;
  assert.equal(cabinetPrograms(rootHost({ base, execPath: system }).options).script, cliFile);
  // Clone (.git directory) and worktree (.git file), at the package folder or an ancestor folder.
  for (const gitEntry of [base + '/.git/HEAD', base + '/.git', opt + '/.git/HEAD', opt + '/.git']) {
    const { options, files } = rootHost({ base, execPath: system });
    files.add(gitEntry);
    assertCliRefused(options);
  }
});

test('a root-owned Paseo command is refused when there is a link on the way', () => {
  const base = opt + '/lib', cliFile = base + cli, entryFile = base + worker;
  assert.equal(cabinetPrograms(rootHost({ base, execPath: system }).options).script, cliFile);
  const targets = [...new Set([...parts(cliFile), ...parts(entryFile)])];
  for (const part of targets) {
    for (const uid of [0, 1000, 1001]) {
      const { options, permissions } = rootHost({ base, execPath: system });
      permissions.set(part, { isFile: () => false, isDirectory: () => false, uid });
      assertCliRefused(options, { expectNode: part !== '/' });
    }
  }
});

test('a system Node inside a bare Git repository is refused', () => {
  const bareParts = ['HEAD', 'objects', 'refs'];
  for (const execPath of ['/usr/bin/node', '/usr/local/bin/node']) {
    const dir = path.dirname(execPath), prefixDir = path.dirname(dir);
    // Partial lookalikes (missing one bare-repository entry) stay accepted.
    for (const missing of bareParts) {
      const { options, files } = host({ base: opt + '/lib', execPath });
      for (const name of bareParts) if (name !== missing) files.add(dir + '/' + name);
      const programs = cabinetPrograms(options);
      assert.equal(programs.node, execPath, execPath + ' missing ' + missing);
      programs.checkNode();
    }
    // Complete bare repository at the bin folder or its parent prefix is refused at start and after start.
    for (const repo of [dir, prefixDir]) {
      const { options, files } = host({ base: opt + '/lib', execPath });
      const live = cabinetPrograms(options);
      assert.equal(live.node, execPath);
      live.checkNode();
      live.checkCli();
      for (const name of bareParts) files.add(repo + '/' + name);
      const refused = assertNodeRefused(options);
      assert.match(refused.launcherError, /Inside a repository/);
      assert.throws(() => live.checkNode(), /Inside a repository/);
      assert.throws(() => live.checkCli(), /Inside a repository/);
    }
  }
});

test('a root-owned Paseo command is refused when only the CLI folder is a bare Git repository', t => {
  const { top, wrapIo } = realPlace(t), homedir = path.join(top, 'homes/me');
  for (const [label, nested] of [['flat', false], ['nested', true]]) {
    const base = path.join(top, 'cli-bare-' + label, nested ? 'node_modules/@getpaseo/cli' : 'paseo');
    const entryFile = base + worker;
    const cliFile = nested ? base + '/bin/paseo' : base + cli;
    const cliOnlyDir = path.dirname(cliFile);
    mkdirSync(path.dirname(entryFile), { recursive: true });
    mkdirSync(cliOnlyDir, { recursive: true });
    execFileSync('git', ['init', '--quiet', '--bare', cliOnlyDir]);
    fs.writeFileSync(entryFile, '');
    fs.writeFileSync(cliFile, '');
    const { options } = host({ base, execPath: system });
    const refused = assertCliRefused({ ...options, io: wrapIo(options.io), account: { ...account, homedir } });
    assert.match(refused.launcherError, /Inside a repository/);
    // Also refused when a bare repository appears only around the CLI after start.
    const cleanBase = path.join(top, 'cli-clean-' + label, nested ? 'node_modules/@getpaseo/cli' : 'paseo');
    const cleanEntry = cleanBase + worker;
    const cleanCli = nested ? cleanBase + '/bin/paseo' : cleanBase + cli;
    mkdirSync(path.dirname(cleanEntry), { recursive: true });
    mkdirSync(path.dirname(cleanCli), { recursive: true });
    fs.writeFileSync(cleanEntry, '');
    fs.writeFileSync(cleanCli, '');
    const cleanHost = host({ base: cleanBase, execPath: system });
    const live = cabinetPrograms({ ...cleanHost.options, io: wrapIo(cleanHost.options.io), account: { ...account, homedir } });
    assert.equal(live.script, cleanCli);
    live.checkCli();
    for (const name of ['HEAD', 'objects', 'refs']) mkdirSync(path.join(path.dirname(cleanCli), name), { recursive: true });
    assert.throws(() => live.checkCli(), /Inside a repository/);
  }
});

test('a root-owned Paseo command is refused when only the worker folder is a bare Git repository', t => {
  const { top, wrapIo } = realPlace(t), homedir = path.join(top, 'homes/me');
  for (const [label, nested] of [['flat', false], ['nested', true]]) {
    const base = path.join(top, 'worker-bare-' + label, nested ? 'node_modules/@getpaseo/cli' : 'paseo');
    const entryFile = base + worker;
    const cliFile = nested ? base + '/bin/paseo' : base + cli;
    const workerOnlyDir = path.dirname(entryFile);
    mkdirSync(workerOnlyDir, { recursive: true });
    mkdirSync(path.dirname(cliFile), { recursive: true });
    execFileSync('git', ['init', '--quiet', '--bare', workerOnlyDir]);
    fs.writeFileSync(entryFile, '');
    fs.writeFileSync(cliFile, '');
    const { options } = host({ base, execPath: system });
    const refused = assertCliRefused({ ...options, io: wrapIo(options.io), account: { ...account, homedir } });
    assert.match(refused.launcherError, /Inside a repository/);
    // Also refused when a bare repository appears only around the worker after start.
    const cleanBase = path.join(top, 'worker-clean-' + label, nested ? 'node_modules/@getpaseo/cli' : 'paseo');
    const cleanEntry = cleanBase + worker;
    const cleanCli = nested ? cleanBase + '/bin/paseo' : cleanBase + cli;
    mkdirSync(path.dirname(cleanEntry), { recursive: true });
    mkdirSync(path.dirname(cleanCli), { recursive: true });
    fs.writeFileSync(cleanEntry, '');
    fs.writeFileSync(cleanCli, '');
    const cleanHost = host({ base: cleanBase, execPath: system });
    const live = cabinetPrograms({ ...cleanHost.options, io: wrapIo(cleanHost.options.io), account: { ...account, homedir } });
    assert.equal(live.script, cleanCli);
    live.checkCli();
    for (const name of ['HEAD', 'objects', 'refs']) mkdirSync(path.join(path.dirname(cleanEntry), name), { recursive: true });
    assert.throws(() => live.checkCli(), /Inside a repository/);
  }
});

test('Second addition (Findings 2 and 5): CLI fault keeps the repair command, names reload instead of Paseo API, and never repeats an error code', () => {
  const ending = 'Until then agents are not woken between a start of Paseo and its first activity. After the repair, reload the plugin.';

  // 1. CLI folder with shared write access: keeps chmod command, ends with reload text, drops Paseo API wording, no doubled code.
  const cliDir = opt + '/lib/node_modules/@getpaseo/cli';
  const { options, permissions } = host({ base: opt + '/lib', execPath: system });
  permissions.set(cliDir, { mode: 0o775 });
  const writable = cabinetPrograms(options);
  assert.equal(writable.script, undefined);
  assert.ok(writable.launcherError.includes("chmod g-w -- '" + cliDir + "'"), writable.launcherError);
  assert.ok(writable.launcherError.endsWith(ending), writable.launcherError);
  assert.doesNotMatch(writable.launcherError, /Paseo API/);
  assert.doesNotMatch(writable.launcherError, /^([a-z_]+): \1:/);

  // 2. Unidentifiable CLI (paseo_cli_not_found): error code is not doubled, ends with reload text.
  const unknownCli = cabinetPrograms({ ...options, entry: opt + '/daemon.js' });
  assert.equal(unknownCli.script, undefined);
  assert.match(unknownCli.launcherError, /^paseo_cli_not_found: /);
  assert.doesNotMatch(unknownCli.launcherError, /^paseo_cli_not_found: paseo_cli_not_found:/);
  assert.ok(unknownCli.launcherError.endsWith(ending), unknownCli.launcherError);
  assert.doesNotMatch(unknownCli.launcherError, /Paseo API/);

  // 3. Refused Node (node_not_found): error code is not doubled.
  const badNode = cabinetPrograms({ ...options, execPath: '/tmp/not-node' });
  assert.equal(badNode.interpreter, null);
  assert.match(badNode.launcherError, /^node_not_found: /);
  assert.doesNotMatch(badNode.launcherError, /^node_not_found: node_not_found:/);
});
