import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { bind, desktop, indexFile, writeRecord } from '../test-support/cabinet-records.mjs';
import { FakeRoom } from '../test-support/fake-room.mjs';
import { allPoll, shimSettings, start } from '../test-support/plugin.mjs';
import { ShimClient } from '../test-support/shim.mjs';
import { saveSeat, scratch, stopBeforeRemoval } from '../test-support/storage.mjs';

function fixture(t, legacy = false) {
  const root = scratch(t, true), home = path.dirname(root);
  const a = desktop(home, 'a', root, home + (legacy ? '/cowork-share' : '/send'));
  const b = desktop(home, 'b', home + '/other', home + '/other-send');
  const room = new FakeRoom({ origin: 'https://app.agentscoworking.com' });
  const env = { PASEO_HOME: a.daemon_home, AC_COWORK_SHARE_DIR: legacy ? undefined : a.share_folder, PASEO_ROOMS_HOME: root };
  const launch = () => start(t, root, room, { cabinet: true, cabinetHome: home, autoBind: false, env });
  const index = (...rows) => writeRecord(indexFile(home), { version: 1, daemons: rows });
  return { root, home, a, b, env, room, launch, index };
}

test('activation checks all retained shares and stores in both directions before binding', async t => {
  const { root, home, a, b, env, index } = fixture(t);
  const preload = home + '/home.cjs';
  fs.writeFileSync(preload, `
const os = require('node:os'), account = os.userInfo();
os.userInfo = () => ({ ...account, homedir: process.env.HOME });
require('node:module').syncBuiltinESMExports();`);
  const run = () => spawnSync(process.execPath, ['--require', preload, fileURLToPath(new URL('../server/check-activation.mjs', import.meta.url))],
    { env: { ...env, HOME: home }, encoding: 'utf8' });
  index(b);
  const ok = run();
  assert.equal(ok.status, 0, ok.stderr);
  assert.deepEqual(JSON.parse(ok.stdout), a);
  const { checkActivation } = await import('../server/daemon-storage.mjs');
  assert.deepEqual(checkActivation(root, env, home), a);
  assert.equal(fs.existsSync(root), false);
  for (const storage of [a.share_folder, a.share_folder + '/kept', home]) {
    index(b, { ...b, storage, state: 'kept' });
    assert.throws(() => checkActivation(root, env, home), { code: 'share_folder_refused' });
  }
  const refused = run();
  assert.equal(refused.status, 1);
  assert.equal(JSON.parse(refused.stderr).code, 'share_folder_refused');
  index({ ...b, share_folder: root + '/incoming' });
  assert.throws(() => checkActivation(root, env, home), { code: 'share_folder_refused' });
  index({ ...b, server_id: a.server_id });
  assert.throws(() => checkActivation(root, env, home), { code: 'storage_owner_mismatch' });
  assert.equal(fs.existsSync(root), false);
  bind(home, a, b);
  assert.throws(() => checkActivation(root, { ...env, PASEO_HOME: b.daemon_home }, home), { code: 'storage_owner_mismatch' });
  const changed = { ...a, share_folder: home + '/new-share' };
  assert.deepEqual(checkActivation(root, { ...env, AC_COWORK_SHARE_DIR: changed.share_folder }, home), changed);
  assert.deepEqual(JSON.parse(fs.readFileSync(root + '/daemon.json')), a);
});

test('startup checks every pair, including retained storage and paths with a missing suffix below a link', t => {
  const { root, home, a, b, env, room, launch, index } = fixture(t);
  fs.mkdirSync(a.share_folder);
  fs.symlinkSync(a.share_folder, home + '/alias');
  bind(home, a, b);
  for (const storage of [a.share_folder, a.share_folder + '/sub', home + '/alias/not-created', home]) {
    index(a, b, { ...b, storage, state: 'kept' });
    assert.throws(launch, { code: 'share_folder_refused' });
  }
  index(a, { ...b, share_folder: root + '/out' });
  assert.throws(launch, { code: 'share_folder_refused' });
  index(a, b, { ...b, storage: b.share_folder + '/old' });
  assert.throws(launch, { code: 'share_folder_refused' });
  assert.equal(room.requests.length, 0);
  assert.equal(fs.existsSync(root + '/runtime'), false);
  env.AC_COWORK_SHARE_DIR = undefined;
  const fallback = home + '/.local/share/au-cowork-share';
  bind(home, { ...a, share_folder: fallback }, { ...b, storage: fallback + '/private' });
  assert.throws(launch, { code: 'share_folder_refused' });
});

// Monitor the actual command in the child. Even opening the protected file fails this test.
async function send(settings, file, home) {
  const preload = home + '/observe.cjs';
  fs.writeFileSync(preload, `
const fs = require('node:fs'), os = require('node:os'), open = fs.openSync, read = fs.readSync, account = os.userInfo();
fs.readSync = (fd, ...args) => {
  if (fs.readlinkSync('/proc/self/fd/' + fd) === process.env.HOME + '/other/private.txt') {
    fs.writeFileSync(process.env.HOME + '/read-private', 'yes');
  }
  return read(fd, ...args);
};
os.userInfo = () => ({ ...account, homedir: process.env.HOME });
fs.openSync = (name, ...args) => {
  if (name === process.argv.at(-1)) fs.writeFileSync(process.env.HOME + '/opened', 'yes');
  return open(name, ...args);
};
require('node:module').syncBuiltinESMExports();`);
  return new Promise((resolve, reject) => {
    execFile(settings.command, ['--require', preload, ...settings.args, 'send', file],
      { env: { ...settings.env, HOME: home }, timeout: 10000 }, (error, stdout) => {
        if (!stdout) return reject(error);
        resolve(JSON.parse(stdout));
      });
  });
}

test('a running agent rechecks the index and its own share before reading any file for sending', async t => {
  const { root, home, a, b, room, launch, index } = fixture(t);
  fs.mkdirSync(a.share_folder);
  bind(home, a, b);
  await saveSeat({ root, room, agentId: 'agent-a' });
  const plugin = launch();
  await allPoll(room, ['agent-a']);
  const settings = await shimSettings(plugin, 'agent-a', { provider: 'codex' });
  const shim = new ShimClient(settings, { HOME: home });
  stopBeforeRemoval(t, () => shim.close());
  await shim.open();
  const privateRoot = a.share_folder + '/kept', file = privateRoot + '/sample.txt';
  fs.mkdirSync(privateRoot, { mode: 0o700 });
  fs.writeFileSync(file, 'synthetic data');
  index(a, b, { ...b, storage: privateRoot, state: 'kept' });
  assert.equal((await send(settings, file, home)).error?.code, 'share_folder_refused');
  assert.equal((await shim.call('ac_send_file', { path: file }, {})).error?.code, 'share_folder_refused');
  index(a, b);
  const grant = settings.args.at(-1), original = JSON.parse(fs.readFileSync(grant));
  writeRecord(grant, { ...original, share: { folder: b.storage, chosen: true } });
  assert.equal((await send(settings, file, home)).error?.code, 'share_folder_refused');
  writeRecord(grant, original);
  fs.writeFileSync(indexFile(home), '{');
  const damaged = await send(settings, file, home);
  fs.unlinkSync(indexFile(home));
  const missing = await shim.call('ac_send_file', { path: file }, {});
  for (const { error } of [damaged, missing]) {
    assert.equal(error?.code, 'unsafe_daemon_record');
    assert.match(error.message, /paseo-rooms\.py activate/);
    assert.match(error.message, /Nothing was sent/);
    assert.doesNotMatch(error.message, /AC_COWORK_SHARE_DIR/);
  }
  for (const code of ['share_folder_refused', 'unsafe_daemon_record']) {
    assert.equal(plugin.lines.filter(line => line.includes('code=' + code)).length, 1);
  }
  assert.equal(fs.existsSync(home + '/opened'), false);
  assert.equal(room.files.length, 0);
  index(a, b);
  const link = a.share_folder + '/link.txt';
  fs.writeFileSync(b.storage + '/private.txt', 'synthetic secret');
  fs.symlinkSync(b.storage + '/private.txt', link);
  assert.equal((await send(settings, link, home)).error?.code, 'file_path_refused');
  assert.equal(fs.existsSync(home + '/read-private'), false);
  assert.equal(room.files.length, 0);
  const safe = a.share_folder + '/safe.txt';
  fs.writeFileSync(safe, 'public example');
  assert.equal((await send(settings, safe, home)).sent, true);
  assert.equal(room.files[0].bytes.toString(), 'public example');
});

test('the appearance of a new default share invalidates an open grant for the legacy folder', async t => {
  const { root, home, a, room, launch } = fixture(t, true);
  fs.mkdirSync(a.share_folder);
  bind(home, a);
  await saveSeat({ root, room, agentId: 'agent-a' });
  const plugin = launch();
  await allPoll(room, ['agent-a']);
  const settings = await shimSettings(plugin, 'agent-a');
  fs.mkdirSync(home + '/.local/share/au-cowork-share', { recursive: true, mode: 0o700 });
  const file = a.share_folder + '/old.txt';
  fs.writeFileSync(file, 'synthetic data');
  assert.equal((await send(settings, file, home)).error?.code, 'storage_owner_mismatch');
  assert.equal(fs.existsSync(home + '/opened'), false);
  assert.equal(room.files.length, 0);
});
