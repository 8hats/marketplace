import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { PaseoCli } from '../server/paseo-cli.mjs';
import { fakeCodex } from '../test-support/codex.mjs';
import { allPoll, setup, shimSettings, start } from '../test-support/plugin.mjs';
import { ShimClient } from '../test-support/shim.mjs';
import { scratch, stopBeforeRemoval } from '../test-support/storage.mjs';

test('Cabinet never selects a PATH entry, relative override or an adjacent npm tree', t => {
  const root = scratch(t), bin = path.join(root, 'node_modules/@getpaseo/cli/bin');
  mkdirSync(bin, { recursive: true });
  mkdirSync(path.join(root, 'runtime'));
  const trap = path.join(bin, 'paseo');
  writeFileSync(trap, '#!/usr/bin/env node\nprocess.exit(1)', { mode: 0o755 });
  for (const PASEO_CLI of [trap, 'paseo', '/usr/bin/../bin/paseo']) {
    assert.equal(PaseoCli.find({ root, cabinet: true, entry: path.join(root, 'daemon.js'), env: { PASEO_CLI, PATH: bin, PASEO_HOME: root } }), null);
  }
  const cli = PaseoCli.find({ root, cabinet: true, entry: path.join(root, 'daemon.js'), env: { PATH: bin, PASEO_HOME: root } });
  if (cli) {
    assert.match(cli.command[0], /^\/usr\/(local\/)?bin\/node$/);
    assert.match(cli.command.at(-1), /^\/usr\/(local\/)?lib\/node_modules\/@getpaseo\/cli\/bin\/paseo$/);
    assert.equal(cli.env.PATH, '');
  }
});

test('Cabinet pins the owner command, shim, file commands and refuses even a matching untrusted Codex parent', async t => {
  const { root, room } = await setup(t, { origin: 'https://app.agentscoworking.com' });
  const plugin = start(t, root, room, { cabinet: true, env: { PATH: root } });
  await allPoll(room, ['agent-a']);
  const settings = await shimSettings(plugin, 'agent-a', { provider: 'codex' });
  assert.match(settings.command, /^\/usr\/(local\/)?bin\/node$/);
  assert.equal(readFileSync(path.join(root, 'runtime/rooms.mjs'), 'utf8').split('\n')[0], '#!' + settings.command);
  assert.equal(settings.env.NODE_OPTIONS, '');
  const codex = fakeCodex(root, root);
  const shim = new ShimClient(codex.start(settings), { PATH: root });
  stopBeforeRemoval(t, () => shim.close());
  assert.ok((await shim.open()).instructions.includes("'" + settings.command + "'"));
  const result = await shim.call('ac_send_file', { path: path.join(root, 'file') }, codex.meta);
  assert.equal(result.error?.code, 'sandbox_unavailable');
  assert.deepEqual(codex.calls(), []);
});
