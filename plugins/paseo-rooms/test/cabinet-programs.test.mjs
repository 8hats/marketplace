import assert from 'node:assert/strict';
import fs, { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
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
  assert.ok((await shim.open()).instructions.includes("'" + settings.command + "'"));
  const result = await shim.call('ac_send_file', { path: path.join(root, 'file') }, codex.meta);
  assert.equal(result.error?.code, 'sandbox_unavailable');
  assert.deepEqual(codex.calls(), []);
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

test('Cabinet launches a fixed npm entry with system Node even when PATH and daemon entry point elsewhere', t => {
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
  assert.match(cli.command[0], /^\/usr\/(local\/)?bin\/node$/);
  assert.equal(cli.command.at(-1), script);
  assert.equal(cli.env.PATH, '/dev/null');
});
