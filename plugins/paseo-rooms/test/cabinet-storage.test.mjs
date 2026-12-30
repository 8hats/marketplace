import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { createProtect } from '../server/protect.mjs';
import { bind, bindingFile, desktop, listFile, writeList, writeRecord } from '../test-support/cabinet-records.mjs';
import { FakeRoom } from '../test-support/fake-room.mjs';
import { allPoll, anyNode, configurePaseo, incidents, shimSettings, start } from '../test-support/plugin.mjs';
import { saveSeat, scratch } from '../test-support/storage.mjs';

const origin = 'https://app.agentscoworking.com';

function fixture(t) {
  const home = path.dirname(scratch(t, true));
  const previous = process.env.HOME;
  process.env.HOME = home;
  t.after(() => { if (previous === undefined) delete process.env.HOME; else process.env.HOME = previous; });
  const a = desktop(home, 'a', home + '/.local/share/paseo-rooms', home + '/out');
  const b = desktop(home, 'b', home + '/room-b', home + '/out-b');
  const room = new FakeRoom({ origin });
  const launch = (daemon, env = {}, options = {}) => start(t, a.storage, room, {
    cabinet: true, cabinetHome: home, autoBind: false, ...options,
    env: { PASEO_HOME: daemon.daemon_home, PASEO_ROOMS_HOME: daemon.storage, AC_COWORK_SHARE_DIR: daemon.share_folder, ...env },
  });
  fs.mkdirSync(a.storage, { recursive: true, mode: 0o700 });
  configurePaseo(a.storage, { enabled: true });
  return { home, a, b, room, launch };
}

// Includes inode and ctime so an identical atomic replacement also fails.
function snapshot(folder) {
  return [folder, ...fs.readdirSync(folder, { recursive: true }).sort().map(file => path.join(folder, file))].map(file => {
    const { ino, ctimeNs, size } = fs.lstatSync(file, { bigint: true });
    return [file, ino, ctimeNs, size];
  });
}

test('losing a storage override cannot replace another daemon’s command, socket, seats or incident files', async t => {
  const { home, a, b, room, launch } = fixture(t);
  bind(home, a, b);
  await saveSeat({ root: a.storage, room, agentId: 'agent-a' });
  for (const file of ['plugin.sock', 'runtime/rooms.mjs', 'runtime/owner.json']) writeRecord(path.join(a.storage, file), 'untouched');
  writeRecord(path.join(incidents(a.storage), 'producers/paseo-rooms/srv_a/health.json'), 'untouched');
  room.requests.length = 0;
  const before = snapshot(home);
  assert.throws(() => launch(b, { PASEO_ROOMS_HOME: undefined }), { code: 'storage_owner_mismatch' });
  assert.deepEqual(snapshot(home), before);
  assert.equal(room.requests.length, 0);
});

test('Cabinet never claims an unbound ordinary installation, even with saved seats', async t => {
  const { home, a, room, launch } = fixture(t);
  await saveSeat({ root: a.storage, room, agentId: 'agent-a' });
  room.requests.length = 0;
  const untied = launch(a);
  await allPoll(room, ['agent-a']);
  assert.equal(fs.existsSync(bindingFile(a.storage)), false);
  assert.equal(fs.existsSync(listFile(home, a.storage)), false);
  // Guards are off when untied: the shim runs without Cabinet's empty PATH/NODE_OPTIONS env.
  const untiedShim = await shimSettings(untied, 'agent-a');
  assert.equal(untiedShim.env.PATH, undefined);
  await untied.cleanup();
  bind(home, a);
  const since = Date.now();
  const tied = launch(a);
  await allPoll(room, ['agent-a'], since);
  const tiedShim = await shimSettings(tied, 'agent-a');
  assert.equal(tiedShim.env.PATH, '/dev/null');
});

test('another daemon home cannot reuse the same server ID, and a changed ID cannot reuse the same home', t => {
  const { home, a, b, launch } = fixture(t);
  bind(home, a);
  fs.writeFileSync(b.daemon_home + '/server-id', a.server_id);
  assert.throws(() => launch(a, { PASEO_HOME: b.daemon_home }), { code: 'storage_owner_mismatch' });
  fs.writeFileSync(a.daemon_home + '/server-id', 'srv_changed');
  assert.throws(() => launch(a), { code: 'storage_owner_mismatch' });
  fs.writeFileSync(a.daemon_home + '/server-id', a.server_id);
  bind(home, a, { ...b, server_id: a.server_id });
  assert.throws(() => launch(a), { code: 'storage_owner_mismatch' });
});

test('a copied binding, changed share setting or untrusted record fails closed before startup', t => {
  const { home, a, b, launch } = fixture(t);
  bind(home, a, b);
  assert.throws(() => launch(a, { AC_COWORK_SHARE_DIR: home + '/elsewhere' }), { code: 'storage_owner_mismatch' });
  writeRecord(bindingFile(a.storage), { ...a, storage: b.storage });
  assert.throws(() => launch(a), { code: 'storage_owner_mismatch' });
  for (const file of [bindingFile(a.storage), listFile(home, a.storage)]) {
    bind(home, a, b);
    fs.chmodSync(file, 0o644);
    assert.throws(() => launch(a), { code: 'unsafe_daemon_record' });
    fs.chmodSync(file, 0o600);
    const copy = file + '.old';
    fs.renameSync(file, copy);
    fs.symlinkSync(copy, file);
    assert.throws(() => launch(a), { code: 'unsafe_daemon_record' });
    fs.unlinkSync(file);
    fs.renameSync(copy, file);
    fs.writeFileSync(file, '{');
    assert.throws(() => launch(a), { code: 'unsafe_daemon_record' });
  }
});

test('a private binding also needs a readable matching entry in the account index', t => {
  const { home, a, b, launch } = fixture(t);
  bind(home, a);
  writeList(home, b);
  assert.throws(() => launch(a), { code: 'unsafe_daemon_record' });
  writeList(home, a, { ...b, storage: a.storage });
  assert.throws(() => launch(a), { code: 'unsafe_daemon_record' });
  writeList(home, a, { ...a, share_folder: b.share_folder });
  assert.throws(() => launch(a), { code: 'unsafe_daemon_record' });
  for (const row of [{ ...b, version: 2 }, { ...b, storage: 'relative' }, { ...b, share_folder: null }]) {
    writeList(home, a, row);
    assert.throws(() => launch(a), { code: 'unsafe_daemon_record' });
  }
  fs.unlinkSync(listFile(home, a.storage));
  assert.throws(() => launch(a), { code: 'unsafe_daemon_record' });
});

test('a home folder behind a link is refused first, with the real path that the account entry needs', async t => {
  anyNode(t);
  const { home, a, launch } = fixture(t);
  const linked = home + '/linked', below = home + '/accounts/owner';
  fs.mkdirSync(below, { recursive: true });
  fs.symlinkSync(home, linked);
  fs.symlinkSync(path.dirname(below), home + '/parent');
  const env = { PASEO_HOME: a.daemon_home, PASEO_ROOMS_HOME: a.storage, AC_COWORK_SHARE_DIR: a.share_folder };
  for (const registered of [false, true]) {
    if (registered) bind(home, a);
    for (const [cabinetHome, real] of [[linked, home], [home + '/parent/owner', below]]) {
      const logs = [], before = snapshot(a.storage);
      const refusal = error => {
        assert.equal(error.code, 'linked_home_folder');
        assert.ok(error.message.includes(cabinetHome + ',') && error.message.includes('real path of the home folder in the account entry: ' + real + '.'), error.message);
        assert.match(error.message, /A setting of Rooms does not help/);
        assert.doesNotMatch(error.message, /activate/);
        return true;
      };
      assert.throws(() => launch(a, {}, { cabinetHome, log: line => logs.push(line) }), refusal);
      const checked = await createProtect({ root: a.storage, env, cabinetHome, bindings: { list: () => [] }, initialState: 'untied' }).check();
      assert.equal(checked.can_protect, false);
      assert.equal(refusal(checked), true);
      assert.deepEqual(logs, []);
      assert.deepEqual(snapshot(a.storage), before);
    }
  }
  launch(a, {}, { cabinetHome: home + '/' });
});
