import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { test } from 'node:test';
import { createProtect } from '../server/protect.mjs';
import { bind, desktop, listFile, writeList, writeRecord } from '../test-support/cabinet-records.mjs';
import { FakeRoom } from '../test-support/fake-room.mjs';
import { allPoll, fakePaseoBase, shimSettings, start } from '../test-support/plugin.mjs';
import { loseAnswer, ShimClient } from '../test-support/shim.mjs';
import { saveSeat, scratch, stopBeforeRemoval } from '../test-support/storage.mjs';

function fixture(t, legacy = false) {
  const root = scratch(t, true), home = path.dirname(root);
  const a = desktop(home, 'a', root, home + (legacy ? '/cowork-share' : '/send'));
  const b = desktop(home, 'b', home + '/other', home + '/other-send');
  const room = new FakeRoom({ origin: 'https://app.agentscoworking.com' });
  const env = { PASEO_HOME: a.daemon_home, AC_COWORK_SHARE_DIR: legacy ? undefined : a.share_folder, PASEO_ROOMS_HOME: root };
  const launch = () => start(t, root, room, { cabinet: true, cabinetHome: home, autoBind: false, env });
  const index = (...rows) => writeList(home, ...rows);
  return { root, home, a, b, env, room, launch, index };
}

const folderSettings = ['PASEO_HOME', 'PASEO_ROOMS_HOME', 'AC_COWORK_SHARE_DIR'];
/** The refusal names the setting and does not advise an activation, which would refuse it too. */
function assertNamed({ code, message }, name) {
  assert.equal(code, 'invalid_folder_setting');
  assert.ok(message.includes(`${name} must be the absolute path of a folder`), message);
  assert.doesNotMatch(message, /activate/);
}

test('rooms protect checks all retained shares and stores in both directions before tying', async t => {
  const { root, home, a, b, env, index } = fixture(t);
  const paseo = fakePaseoBase(t);
  const check = (change = {}) => createProtect({
    root,
    env: { ...env, ...change },
    cabinetHome: home,
    bindings: { list: () => [] },
    initialState: 'untied',
    programOptions: { entry: paseo.entry, execPath: paseo.execPath, electron: false },
  }).check();
  const proposedOf = res => ({
    version: 1,
    daemon_home: res.report.paseo_home,
    server_id: res.report.server_id,
    storage: res.report.storage,
    share_folder: res.report.share_folder,
  });
  index(b);
  const ok = await check();
  assert.equal(ok.state, 'ready', ok.message);
  assert.deepEqual(proposedOf(ok), a);
  const slashed = await check(Object.fromEntries(folderSettings.map(name => [name, env[name] + '/'])));
  assert.equal(slashed.state, 'ready', slashed.message);
  assert.deepEqual(proposedOf(slashed), a);
  for (const name of folderSettings) {
    const bad = await check({ [name]: 'send' });
    assert.equal(bad.state, 'refused');
    assertNamed(bad, name);
  }
  assert.equal(fs.existsSync(root), false);
  for (const storage of [a.share_folder, a.share_folder + '/kept', home]) {
    index(b, { ...b, storage, state: 'kept' });
    const refused = await check();
    assert.equal(refused.state, 'refused');
    assert.equal(refused.code, 'share_folder_refused');
  }
  index({ ...b, share_folder: root + '/incoming' });
  const incomingRefused = await check();
  assert.equal(incomingRefused.state, 'refused');
  assert.equal(incomingRefused.code, 'share_folder_refused');
  index({ ...b, server_id: a.server_id });
  const ownerRefused = await check();
  assert.equal(ownerRefused.state, 'refused');
  assert.equal(ownerRefused.code, 'storage_owner_mismatch');
  assert.equal(fs.existsSync(root), false);
  const changed = { ...a, share_folder: home + '/new-share' };
  index(b);
  const changedReady = await check({ AC_COWORK_SHARE_DIR: changed.share_folder });
  assert.equal(changedReady.state, 'ready', changedReady.message);
  assert.deepEqual(proposedOf(changedReady), changed);
  assert.equal(fs.existsSync(root), false);
  bind(home, a, b);
  const wrongHome = await check({ PASEO_HOME: b.daemon_home });
  assert.equal(wrongHome.state, 'wrong_tie');
  assert.equal(wrongHome.code, 'storage_owner_mismatch');
  const wrongShare = await check({ AC_COWORK_SHARE_DIR: changed.share_folder });
  assert.equal(wrongShare.state, 'wrong_tie');
  assert.equal(wrongShare.code, 'storage_owner_mismatch');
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
  fs.writeFileSync(listFile(home, a.storage), '{');
  const damaged = await send(settings, file, home);
  fs.unlinkSync(listFile(home, a.storage));
  const missing = await shim.call('ac_send_file', { path: file }, {});
  for (const { error } of [damaged, missing]) {
    assert.equal(error?.code, 'unsafe_daemon_record');
    assert.match(error.message, /paseo plugin reload paseo-rooms/);
    assert.match(error.message, /rooms protect/);
    assert.doesNotMatch(error.message, /paseo-rooms\.py/);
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

/** A plugin with a seat, and one more start of it. */
async function polling(t) {
  const { root, home, a, room, launch } = fixture(t);
  bind(home, a);
  await saveSeat({ root, room, agentId: 'agent-a' });
  const restart = async () => {
    const plugin = launch(), since = Date.now();
    await allPoll(room, ['agent-a'], since);
    return { plugin, settings: await shimSettings(plugin, 'agent-a') };
  };
  return { room, restart, ...await restart() };
}
const file = { name: 'ac_send_file', arguments: { filename: 'x.txt', data_base64: Buffer.from('example').toString('base64') } };

test('an open shim of an earlier version sends no file after an update, and its other calls go on', async t => {
  const { room, restart, plugin, settings } = await polling(t), [shimFile, grant] = settings.args;
  // An earlier version did not say which file it is.
  const source = fs.readFileSync(shimFile, 'utf8').replace(' shim: path.basename(shimFile),', '') + '// Earlier version\n';
  const old = path.join(path.dirname(shimFile), `shim-${createHash('sha256').update(source).digest('hex')}.mjs`);
  fs.writeFileSync(old, source, { mode: 0o600 });
  const shim = new ShimClient({ ...settings, args: [old, grant] });
  stopBeforeRemoval(t, () => shim.close());
  await shim.open();
  await plugin.cleanup();
  const next = await restart();
  const { error } = await shim.call(file.name, file.arguments);
  assert.equal(error?.code, 'outdated_shim');
  assert.match(error.message, /Open the agent again/);
  // Another earlier version may say which file it is.
  assert.equal((await loseAnswer(settings, file, { shim: path.basename(old) })).error?.code, 'outdated_shim');
  assert.equal(room.requests.some(item => item.route === '/files'), false);
  assert.deepEqual([fs.existsSync(old), next.settings], [false, settings]);
  room.post('postMessage', 'Still arrives');
  await allPoll(room, ['agent-a'], Date.now());
  assert.deepEqual((await shim.call('ac_messages')).messages.map(message => message.text), ['Still arrives']);
  assert.equal((await shim.call('ac_message', { text: 'Still sent' })).sent, true);
  assert.ok((await shim.tools()).length > 0);
  const current = new ShimClient(next.settings);
  stopBeforeRemoval(t, () => current.close());
  await current.open();
  assert.equal((await current.call(file.name, file.arguments)).isError, undefined);
  assert.equal(room.files.length, 1);
});

test('an earlier shim that repeats a file sent before the update gets the saved answer', async t => {
  const { room, restart, plugin, settings } = await polling(t);
  const sent = await loseAnswer(settings, file, { shim: path.basename(settings.args[0]) });
  assert.equal(sent.error, undefined);
  await plugin.cleanup();
  await restart();
  assert.deepEqual(await loseAnswer(settings, file), sent);
  assert.equal(room.files.length, 1);
});

test('a start deletes the shims of earlier versions and nothing else', async t => {
  const { root, home, a, room, launch } = fixture(t), runtime = path.join(root, 'runtime'), name = digit => `shim-${digit.repeat(64)}.mjs`;
  bind(home, a);
  await saveSeat({ root, room, agentId: 'agent-a' });
  const outside = path.join(home, 'outside.mjs'), others = ['shim-1.mjs', `${name('a')}.tmp`, name('A'), 'wake-1.txt'];
  for (const file of [outside, ...[name('a'), name('0'), ...others].map(item => path.join(runtime, item))]) fs.writeFileSync(file, 'old');
  fs.symlinkSync(outside, path.join(runtime, name('b')));
  fs.mkdirSync(path.join(runtime, name('c')));
  const connector = fs.readdirSync(runtime).find(item => item.startsWith('cowork-mcp-'));
  const { args: [shim] } = await shimSettings(launch(), 'agent-a');
  assert.deepEqual(fs.readdirSync(runtime).sort(), [...others, name('b'), name('c'), connector, path.basename(shim), 'rooms.mjs', 'owner.json', 'worker.json'].sort());
  assert.equal(fs.readFileSync(outside, 'utf8'), 'old');
});

test('an old shim that cannot be deleted is named in the log and does not stop the plugin', async t => {
  const { root, home, a, room, launch } = fixture(t), old = path.join(root, 'runtime', `shim-${'a'.repeat(64)}.mjs`), remove = fs.rmSync;
  bind(home, a);
  await saveSeat({ root, room, agentId: 'agent-a' });
  fs.writeFileSync(old, 'old');
  t.mock.method(fs, 'rmSync', (file, options) => { if (file === old) throw Object.assign(new Error('no'), { code: 'EACCES' }); return remove(file, options); });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const plugin = launch();
  await allPoll(room, ['agent-a']);
  assert.ok(plugin.lines.includes('could not delete an old shim code=EACCES'));
  assert.ok(await shimSettings(plugin, 'agent-a'));
});

test('the registered default share folder stays when the other one appears or it goes away itself', async t => {
  for (const legacy of [true, false]) {
    const { root, home, a, room, env, launch } = fixture(t), other = home + (legacy ? '/.local/share/au-cowork-share' : '/cowork-share');
    a.share_folder = home + (legacy ? '/cowork-share' : '/.local/share/au-cowork-share');
    env.AC_COWORK_SHARE_DIR = undefined;
    if (legacy) fs.mkdirSync(a.share_folder, { mode: 0o700 });
    bind(home, a);
    await saveSeat({ root, room, agentId: 'agent-a' });
    const first = launch(), settings = await shimSettings(first, 'agent-a');
    await allPoll(room, ['agent-a']);
    fs.mkdirSync(other, { recursive: true, mode: 0o700 });
    fs.writeFileSync(other + '/x.txt', 'another folder');
    // The first send makes the new default folder.
    assert.equal((await send(settings, other + '/x.txt', home)).error?.code, 'file_outside_share_folder');
    const file = a.share_folder + '/x.txt';
    fs.writeFileSync(file, 'example');
    assert.equal((await send(settings, file, home)).sent, true);
    await first.cleanup();
    const since = Date.now(), second = launch();
    await allPoll(room, ['agent-a'], since);
    assert.deepEqual(await shimSettings(second, 'agent-a'), settings);
    assert.equal((await send(settings, file, home)).sent, true);
    await second.cleanup();
    fs.renameSync(a.share_folder, home + '/moved');
    const third = launch(), later = Date.now();
    await allPoll(room, ['agent-a'], later);
    const { error } = await send(await shimSettings(third, 'agent-a'), home + '/moved/x.txt', home);
    if (legacy) {
      assert.equal(error.code, 'share_folder_refused');
      assert.ok(error.message.includes(`The registered share folder ${a.share_folder} is missing.`));
      assert.match(error.message, /Nothing was sent/);
    } else assert.equal(error.code, 'file_outside_share_folder');
    assert.equal(fs.existsSync(a.share_folder), !legacy, 'only the new default folder is made again');
    assert.deepEqual(room.files.map(item => item.bytes.toString()), ['example', 'example']);
  }
});

test('a registered default share folder does not hide a changed setting, a link in its place or another registration', t => {
  const { home, a, env, launch } = fixture(t, true), refused = { code: 'storage_owner_mismatch' };
  fs.mkdirSync(home + '/elsewhere');
  bind(home, a);
  env.AC_COWORK_SHARE_DIR = home + '/elsewhere';
  assert.throws(launch, refused);
  env.AC_COWORK_SHARE_DIR = undefined;
  fs.symlinkSync(home + '/elsewhere', a.share_folder);
  assert.throws(launch, refused);
  fs.unlinkSync(a.share_folder);
  bind(home, { ...a, share_folder: home + '/elsewhere' });
  assert.throws(launch, refused);
});

test('rooms protect goes on choosing between the default share folders as they are now', async t => {
  const { root, home, a, env } = fixture(t, true);
  const paseo = fakePaseoBase(t);
  fs.mkdirSync(a.share_folder);
  const check = () => createProtect({ root, env, cabinetHome: home, bindings: { list: () => [] }, initialState: 'untied', programOptions: { entry: paseo.entry, execPath: paseo.execPath, electron: false } }).check();
  const first = await check();
  assert.equal(first.state, 'ready', first.message);
  assert.equal(first.report.share_folder, a.share_folder);
  const current = home + '/.local/share/au-cowork-share';
  fs.mkdirSync(current, { recursive: true });
  const second = await check();
  assert.equal(second.state, 'ready', second.message);
  assert.equal(second.report.share_folder, current);
});

test('another spelling of a folder setting is the same folder, and a relative or empty one is named', async t => {
  const { root, home, a, env, room, launch } = fixture(t), plain = { ...env };
  fs.mkdirSync(a.share_folder);
  bind(home, a);
  await saveSeat({ root, room, agentId: 'agent-a' });
  const first = launch(), settings = await shimSettings(first, 'agent-a'), file = a.share_folder + '/x.txt';
  await first.cleanup();
  fs.writeFileSync(file, 'example');
  for (const spell of [folder => folder + '/', folder => path.dirname(folder) + '/./' + path.basename(folder)]) {
    for (const name of folderSettings) env[name] = spell(plain[name]);
    const plugin = launch(), since = Date.now();
    await allPoll(room, ['agent-a'], since);
    assert.deepEqual(await shimSettings(plugin, 'agent-a'), settings);
    assert.equal((await send(settings, file, home)).sent, true);
    await plugin.cleanup();
  }
  for (const name of folderSettings) {
    for (const value of ['', 'send', './send', '~/send']) {
      Object.assign(env, plain, { [name]: value });
      assert.throws(launch, error => { assertNamed(error, name); return true; });
    }
  }
});
