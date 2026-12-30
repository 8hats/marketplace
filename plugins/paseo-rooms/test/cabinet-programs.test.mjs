import assert from 'node:assert/strict';
import fs, { chmodSync, linkSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { PaseoCli } from '../server/paseo-cli.mjs';
import { fakeCodex } from '../test-support/codex.mjs';
import { allPoll, setup, shimSettings, start } from '../test-support/plugin.mjs';
import { loseAnswer, ShimClient } from '../test-support/shim.mjs';
import { scratch, stopBeforeRemoval } from '../test-support/storage.mjs';

test('Cabinet never selects a PATH entry, relative override or an adjacent npm tree', t => {
  const root = scratch(t), bin = path.join(root, 'node_modules/@getpaseo/cli/bin');
  mkdirSync(bin, { recursive: true });
  mkdirSync(path.join(root, 'runtime'));
  const trap = path.join(bin, 'paseo');
  writeFileSync(trap, '#!/usr/bin/env node\nprocess.exit(1)', { mode: 0o755 });
  const find = PASEO_CLI => PaseoCli.find({ root, cabinet: true, entry: path.join(root, 'daemon.js'), env: { PASEO_CLI, PATH: bin, PASEO_HOME: root } });
  const cli = find();
  for (const override of [trap, 'paseo', '/usr/bin/../bin/paseo']) assert.deepEqual(find(override)?.command, cli?.command);
  if (cli) {
    assert.match(cli.command[0], /^\/usr\/(local\/)?bin\/node$/);
    assert.match(cli.command.at(-1), /^\/usr\/(local\/)?lib\/node_modules\/@getpaseo\/cli\/bin\/paseo$/);
    assert.equal(cli.env.PATH, '/dev/null');
  }
});

test('Cabinet pins the owner command, shim, file commands and refuses even a matching untrusted Codex parent', async t => {
  const { root, room } = await setup(t, { origin: 'https://app.agentscoworking.com', cabinetStorage: true });
  const plugin = start(t, root, room, { cabinet: true, env: { PATH: root } });
  await allPoll(room, ['agent-a']);
  const settings = await shimSettings(plugin, 'agent-a', { provider: 'codex' });
  assert.match(settings.command, /^\/usr\/(local\/)?bin\/node$/);
  assert.equal(readFileSync(path.join(root, 'runtime/rooms.mjs'), 'utf8').split('\n')[0], '#!' + settings.command);
  assert.equal(settings.env.NODE_OPTIONS, '');
  const rejected = await loseAnswer(settings, { op: 'check_sandbox', node: settings.command, codex: '/tmp/codex' });
  assert.equal(rejected.error.code, 'sandbox_unavailable');
  const codex = fakeCodex(root, root);
  const shim = new ShimClient(codex.start(settings), { PATH: root });
  stopBeforeRemoval(t, () => shim.close());
  await shim.open();
  const result = await shim.call('ac_send_file', { path: path.join(root, 'file') }, codex.meta);
  assert.equal(result.error?.code, 'sandbox_unavailable');
  assert.ok(result.error.message.includes("The command:\n'" + settings.command + "' '"), result.error.message);
  assert.deepEqual(codex.calls(), []);
});

test('Cabinet reads a file through its own Codex parent only while both the shim and the plugin find that only root can change it', async t => {
  const { root, room } = await setup(t, { origin: 'https://app.agentscoworking.com', cabinetStorage: true });
  const work = path.dirname(scratch(t)), share = path.join(path.dirname(root), 'share'), report = path.join(share, 'report.txt');
  mkdirSync(share, { recursive: true, mode: 0o700 });
  writeFileSync(report, 'report');
  const codex = fakeCodex(work, share), folder = path.dirname(codex.executable), original = fs.lstatSync;
  // A real program outside the home folder. This process, which runs the plugin, and the shim each see it as installed by root, with the changes of `seen`.
  const seen = { plugin: {}, shim: {} }, shimSees = path.join(work, 'shim-sees.json'), preload = path.join(work, 'preload.cjs');
  const look = (info, name, changes) => {
    if (info && (name === '/var/tmp' || name === work || name.startsWith(work + '/'))) {
      info.uid = 0;
      info.mode = (info.mode & ~0o7777) | 0o755;
      const { link, ...change } = changes[name] ?? {};
      Object.assign(info, change, link && { isSymbolicLink: () => true, isFile: () => false, isDirectory: () => false });
    }
    return info;
  };
  writeFileSync(preload, `const fs = require('node:fs'), original = fs.lstatSync, work = ${JSON.stringify(work)}, look = ${look};
fs.lstatSync = (name, options) => look(original(name, options), name, JSON.parse(fs.readFileSync(${JSON.stringify(shimSees)}, 'utf8')));`);
  let asked = 0;
  t.mock.method(fs, 'lstatSync', (name, options) => {
    if (name.startsWith('/var/tmp')) asked++;
    return look(original(name, options), name, seen.plugin);
  });
  const see = change => { Object.assign(seen, { plugin: {}, shim: {} }, change); writeFileSync(shimSees, JSON.stringify(seen.shim)); asked = 0; };
  // Codex is repaired only after the plugin has started.
  see({ plugin: { [codex.executable]: { uid: process.getuid() } } });
  const plugin = start(t, root, room, { cabinet: true });
  see({});
  await allPoll(room, ['agent-a']);
  const settings = await shimSettings(plugin, 'agent-a', { provider: 'codex' }), started = codex.start({ ...settings, args: ['--require', preload, ...settings.args] });
  const open = async command => {
    const shim = new ShimClient({ ...started, command });
    stopBeforeRemoval(t, () => shim.close());
    await shim.open();
    return (codexExecutable = command) => shim.call('ac_send_file', { path: report }, { ...codex.meta, 'codex/sandbox-launcher': { codexExecutable } });
  };
  const send = await open(codex.executable), sent = await send();
  assert.equal(sent.error, undefined, JSON.stringify(sent));
  assert.deepEqual(room.files.map(({ agent, name, bytes }) => [agent, name, String(bytes)]), [['agent-a', 'report.txt', 'report']]);
  assert.equal(codex.calls().length, 1);
  // Both check again for every file. A refusal of the shim does not need the plugin.
  const ownUid = process.getuid();
  for (const part of [codex.executable, folder, '/var/tmp']) {
    for (const change of [{ uid: ownUid }, { mode: 0o775 }, { mode: 0o757 }, { mode: 0o1777 }, { link: true }]) {
      for (const side of ['shim', 'plugin']) {
        see({ [side]: { [part]: change } });
        const refused = await send(), name = [side, part, JSON.stringify(change)].join(' ');
        assert.equal(refused.error?.code, 'sandbox_unavailable', name);
        assert.equal(asked > 0, side === 'plugin', name);
      }
    }
  }
  // Another name of the same program.
  see({});
  const link = path.join(work, 'link'), other = path.join(folder, 'codex-other');
  symlinkSync(codex.executable, link);
  linkSync(codex.executable, other);
  for (const { error } of [await send(link), await (await open(other))()]) {
    assert.equal(error?.code, 'sandbox_unavailable');
    assert.match(error.message, /could not be confirmed as your provider/);
  }
  assert.equal(asked, 0);
  assert.equal(codex.calls().length, 1);
  assert.equal(room.files.length, 1);
  assert.equal((await send()).error, undefined);
});

test('fixed locations still reject links, repositories, writable components and interpreter wrappers', async () => {
  const { trustedProgram } = await import('../server/programs.mjs');
  const file = '/usr/bin/node';
  function allowed(change = {}) {
    return trustedProgram(file, true, {
      lstatSync(name) {
        if (name.endsWith('/.git')) return name === change.repo ? {} : undefined;
        return { uid: change.foreign === name ? 42 : 0, mode: change.writable === name ? 0o775 : 0o755,
          isDirectory: () => name !== file && name !== change.link, isFile: () => name === file && name !== change.link };
      },
      openSync: () => 1, closeSync() {}, readSync(_fd, buffer) { return buffer.write(change.header ?? '\x7fELF'); },
    });
  }
  assert.equal(allowed(), true);
  for (const part of ['/', '/usr', '/usr/bin', file]) {
    for (const kind of ['foreign', 'link', 'writable']) assert.equal(allowed({ [kind]: part }), false);
  }
  assert.equal(allowed({ repo: '/usr/.git' }), false);
  assert.equal(allowed({ header: '#!/u' }), false);
});

test('Cabinet refuses generated scripts below shared or repository folders', async t => {
  const { root, room } = await setup(t, { origin: 'https://app.agentscoworking.com', cabinetStorage: true });
  const dir = path.dirname(root);
  writeFileSync(path.join(dir, '.git'), 'gitdir: other');
  assert.throws(() => start(t, root, room, { cabinet: true }), { code: 'unsafe_runtime' });
  const shared = scratch(t);
  assert.throws(() => start(t, shared, room, { cabinet: true }), { code: 'unsafe_runtime' });
});

test('Cabinet refuses an altered or shared shim when the provider asks for its command', async t => {
  const { root, room } = await setup(t, { origin: 'https://app.agentscoworking.com', cabinetStorage: true });
  const plugin = start(t, root, room, { cabinet: true });
  await allPoll(room, ['agent-a']);
  const { args: [file] } = await shimSettings(plugin, 'agent-a');
  chmodSync(file, 0o660);
  assert.equal(await shimSettings(plugin, 'agent-a'), undefined);
  chmodSync(file, 0o600);
  writeFileSync(file, 'changed');
  assert.equal(await shimSettings(plugin, 'agent-a'), undefined);
});

test('Cabinet refuses an unrelated system CLI even when PATH and PASEO_CLI offer it', t => {
  const root = scratch(t), script = '/usr/lib/node_modules/@getpaseo/cli/bin/paseo';
  mkdirSync(path.join(root, 'runtime'), { recursive: true });
  const original = fs.lstatSync;
  t.mock.method(fs, 'lstatSync', (name, options) => {
    if (name.startsWith('/usr/lib/node_modules')) {
      if (name.endsWith('/.git')) return undefined;
      return { uid: 0, mode: 0o755, isDirectory: () => name !== script, isFile: () => name === script };
    }
    return original(name, options);
  });
  const env = { PATH: root, PASEO_HOME: root, PASEO_CLI: script };
  const cli = PaseoCli.find({ root, cabinet: true, entry: path.join(root, 'daemon.js'), env });
  assert.equal(cli, null);
});
