import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs, { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { test } from 'node:test';
import { fakeCodex } from '../test-support/codex.mjs';
import { allPoll, setup, shimSettings, start } from '../test-support/plugin.mjs';
import { ShimClient } from '../test-support/shim.mjs';
import { stopBeforeRemoval } from '../test-support/storage.mjs';

const MiB = 1024 * 1024;

/**
 * An open shim, started by a stand-in for Codex, and a folder that the agent's sandbox allows beside
 * one that it forbids.
 */
async function running(t, { provider = 'codex', env, ...options } = {}) {
  const { root, room } = await setup(t), plugin = start(t, root, room);
  const work = path.dirname(root), allowed = path.join(work, 'allowed'), forbidden = path.join(work, 'forbidden');
  for (const directory of [allowed, forbidden]) mkdirSync(directory);
  const secret = path.join(forbidden, 'secret.txt'), report = path.join(allowed, 'report.txt');
  writeFileSync(secret, 'secret');
  writeFileSync(report, 'report');
  const codex = fakeCodex(work, allowed, options), settings = await shimSettings(plugin, 'agent-a', { provider });
  const shim = new ShimClient({ ...settings, ...codex.start(settings) }, env);
  stopBeforeRemoval(t, () => shim.close());
  const opened = await shim.open();
  await allPoll(room, ['agent-a']);
  const send = (args, meta = codex.meta) => shim.call('ac_send_file', args, meta);
  return { root, room, plugin, shim, opened, work, allowed, secret, report, codex, send };
}

/** Records every path that this process, which runs the plugin, opens or reads from now on. */
function watchOpens(t) {
  const opened = [];
  for (const [api, names] of [[fs, ['open', 'openSync', 'readFile', 'readFileSync', 'createReadStream']], [fs.promises, ['open', 'readFile']]]) {
    for (const name of names) {
      const original = api[name];
      t.mock.method(api, name, function (file, ...rest) { opened.push(String(file)); return original.call(this, file, ...rest); });
    }
  }
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  return opened;
}

test('a path that the sandbox of the agent forbids fails, and the plugin never opens it', async t => {
  const { room, shim, secret, report, codex, send } = await running(t);
  const opened = watchOpens(t);
  const answer = await send({ path: secret });
  assert.equal(answer.isError, true);
  assert.equal(answer.error.code, 'file_not_readable');
  assert.equal(room.files.length, 0);
  assert.equal(codex.calls().length, 1);
  // The file that is allowed arrives, also without the plugin opening it.
  assert.equal((await send({ path: report })).isError, undefined);
  assert.deepEqual(room.files.map(({ agent, name, bytes }) => [agent, name, String(bytes)]), [['agent-a', 'report.txt', 'report']]);
  assert.equal((await shim.call('ac_message', { text: 'x' })).sent, true);
  assert.ok(opened.length > 0, 'the watch works');
  assert.deepEqual(opened.filter(file => [secret, report].includes(file)), []);
});

test('the shim asks the provider for its sandbox, and refuses a path when it gets none', async t => {
  const { room, shim, opened, report, codex } = await running(t);
  assert.deepEqual(opened.capabilities.experimental, { 'codex/sandbox-state-meta': {} });
  const { 'codex/sandbox-state-meta': state, 'codex/sandbox-launcher': launcher } = codex.meta;
  for (const meta of [undefined, null, {}, { 'codex/sandbox-state-meta': state }, { 'codex/sandbox-launcher': launcher }, { 'codex/sandbox-state-meta': state, 'codex/sandbox-launcher': { codexExecutable: 'codex' } }]) {
    assert.equal((await shim.call('ac_send_file', { path: report }, meta)).error.code, 'path_not_supported');
  }
  assert.equal(codex.calls().length, 0);
  assert.equal(room.files.length, 0);
});

test('a sandbox that does not start means no file, not a read without it', async t => {
  const { room, report, codex, send } = await running(t, { broken: true });
  assert.equal((await send({ path: report })).error.code, 'sandbox_unavailable');
  assert.equal(codex.calls().length, 1);
  assert.equal(room.files.length, 0);
});

test('only the program that started the shim is run as the sandbox', async t => {
  const { room, work, report, codex, send } = await running(t);
  const script = path.join(work, 'script'), ran = path.join(work, 'ran'), link = path.join(work, 'link');
  writeFileSync(script, `#!/bin/sh\ntouch '${ran}'\n`, { mode: 0o700 });
  const through = codexExecutable => send({ path: report }, { ...codex.meta, 'codex/sandbox-launcher': { codexExecutable } });
  for (const executable of [script, process.execPath, '/nonexistent/codex']) assert.equal((await through(executable)).error.code, 'sandbox_unavailable', executable);
  assert.ok(!existsSync(ran));
  assert.equal(codex.calls().length, 0);
  assert.equal(room.files.length, 0);
  // Another name of the same program is the same program.
  symlinkSync(codex.executable, link);
  assert.equal((await through(link)).isError, undefined);
});

test('a sandbox is believed only for an agent that the plugin knows to run on Codex', async t => {
  for (const provider of ['claude', 'codex-like', undefined]) {
    await t.test(String(provider), async t => {
      // Not `undefined` here, which would mean the default.
      const { room, report, codex, send } = await running(t, { provider: provider ?? null });
      assert.equal((await send({ path: report })).error.code, 'path_not_supported');
      assert.equal(codex.calls().length, 0);
      assert.equal(room.files.length, 0);
    });
  }
});

test('the provider of an agent is recorded anew when it changes, with the same token and settings', async t => {
  const { root, room } = await setup(t), plugin = start(t, root, room);
  const open = async provider => { const settings = await shimSettings(plugin, 'agent-a', { provider }); return { settings, grant: JSON.parse(readFileSync(settings.args.at(-1), 'utf8')) }; };
  const codex = await open('codex'), claude = await open('claude');
  assert.deepEqual([codex.grant.provider, claude.grant.provider], ['codex', 'claude']);
  assert.equal(claude.grant.token, codex.grant.token);
  assert.deepEqual(claude.settings, codex.settings);
});

test('the sandbox gets only PATH from the environment of the shim, and what Electron needs', async t => {
  const { report, codex, send } = await running(t, { env: { PATH: '/usr/bin:/bin', SECRET_TOKEN: 'x', HOME: '/nonexistent' } });
  assert.equal((await send({ path: report })).isError, undefined);
  assert.deepEqual(codex.calls()[0].env, { PATH: '/usr/bin:/bin' });
  await t.test('in Electron', async t => {
    const { report, codex, send } = await running(t, { env: { PATH: '/usr/bin:/bin', SECRET_TOKEN: 'x', ELECTRON_RUN_AS_NODE: '1' } });
    assert.equal((await send({ path: report })).isError, undefined);
    assert.deepEqual(codex.calls()[0].env, { PATH: '/usr/bin:/bin', ELECTRON_RUN_AS_NODE: '1' });
  });
});

test('the name, the type and the bytes arrive as they are', async t => {
  const { room, allowed, send } = await running(t);
  const file = path.join(allowed, '--odd "nämé".bin'), bytes = randomBytes(2 * MiB), empty = path.join(allowed, 'empty');
  writeFileSync(file, bytes);
  writeFileSync(empty, '');
  for (const args of [{ path: file }, { path: file, filename: 'other.png', mime: 'image/png' }, { path: empty }]) assert.equal((await send(args)).isError, undefined);
  assert.deepEqual(room.files.map(({ name, mime }) => [name, mime]), [['--odd "nämé".bin', 'application/octet-stream'], ['other.png', 'image/png'], ['empty', 'application/octet-stream']]);
  assert.ok(room.files[0].bytes.equals(bytes));
  assert.equal(room.files[2].bytes.length, 0);
});

test('what is not a file of at most 2 MiB with a full path is refused with a reason', async t => {
  const { room, allowed, report, codex, send } = await running(t);
  const large = path.join(allowed, 'large'), pipe = path.join(allowed, 'pipe');
  writeFileSync(large, Buffer.alloc(2 * MiB + 1));
  execFileSync('mkfifo', [pipe]);
  assert.equal((await send({ path: large })).error.code, 'file_too_large');
  for (const file of [allowed, pipe]) assert.equal((await send({ path: file })).error.code, 'not_a_file');
  const absent = await send({ path: path.join(allowed, 'absent') });
  assert.equal(absent.error.code, 'file_not_readable');
  assert.match(absent.error.message, /ENOENT/);
  const before = codex.calls().length;
  for (const value of ['report.txt', '', 7, null, `${report}\0`]) assert.equal((await send({ path: value })).error.code, 'invalid_path');
  assert.equal((await send({ path: report, data_base64: 'eA==' })).error.code, 'invalid_request');
  assert.equal(codex.calls().length, before);
  assert.equal(room.files.length, 0);
});

test('bytes given by the agent still pass without a sandbox', async t => {
  const { room, send } = await running(t);
  assert.equal((await send({ data_base64: 'eA==', filename: 'x.txt' }, null)).isError, undefined);
  assert.deepEqual(room.files.map(({ name, bytes }) => [name, String(bytes)]), [['x.txt', 'x']]);
});
