import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PaseoCli } from '../server/paseo-cli.mjs';
import { cabinetPrograms, checkRuntime } from '../server/programs.mjs';
import { mkdirSync } from 'node:fs';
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
      return { uid: personal ? 1000 : 0, gid: personal ? 2000 : 0, mode: file.startsWith(local) ? 0o775 : file === archive ? 0o644 : 0o755,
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

test('system fallback ignores an unrelated worker and keeps the first reason if both routes fail', () => {
  const { options, files, logs } = host();
  options.entry = '/tmp/daemon.js';
  options.execPath = '/tmp/node';
  files.add('/usr/local/bin/node');
  files.add('/usr/local/lib' + cli);
  const programs = cabinetPrograms(options);
  assert.equal(programs.node, '/usr/local/bin/node');
  assert.equal(programs.script, '/usr/local/lib' + cli);
  files.delete('/usr/local/lib' + cli);
  assert.equal(cabinetPrograms(options).script, undefined);
  assert.match(logs.join(' '), /daemon\.js/);
});

test('private group proof covers primary and supplementary membership and fails closed', () => {
  for (const change of [
    data => { data['/etc/group'] += 'other:x:2000:other\n'; },
    data => { data['/etc/group'] = 'owner:x:2000:owner,other\n'; },
    data => { data['/etc/passwd'] += 'other:x:1001:2000::/:/bin/sh\n'; },
    data => { delete data['/etc/passwd']; },
    data => { data['/etc/nsswitch.conf'] = 'passwd: files sss\ngroup: files\n'; },
  ]) {
    const { options, data } = host();
    change(data);
    assert.throws(() => cabinetPrograms(options), error => error.message.includes(local) && error.message.includes('chmod g-w'));
  }
});

test('shared .local can be repaired, while private .local permits ordinary private Rooms storage', () => {
  const { options, data, files } = host();
  const root = local + '/share/paseo-rooms';
  files.add(root + '/runtime/placeholder');
  const storage = host();
  // Only the existing .local is shared with the running installation. Missing storage is created privately.
  checkRuntime(root, storage.options);
  data['/etc/group'] = 'owner:x:2000:someone\n';
  assert.throws(() => checkRuntime(root, options), error => error.message.includes(local) && error.message.includes('chmod g-w'));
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

test('the installation exception does not authorize an arbitrary shared storage path', () => {
  const { options, files } = host();
  const root = local + '/other/storage';
  files.add(root + '/runtime/placeholder');
  assert.throws(() => checkRuntime(root, options), /other.*chmod g-w/);
});

test('Cabinet reports a shared parent before using the fallback, with quoted repair advice', () => {
  const { options, files, permissions, logs } = host();
  files.add('/usr/lib' + cli);
  permissions.set(prefix, { gid: 555 });
  assert.equal(cabinetPrograms(options).script, '/usr/lib' + cli);
  assert.ok(logs.some(line => line.includes("chmod g-w -- '" + prefix + "'")));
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
