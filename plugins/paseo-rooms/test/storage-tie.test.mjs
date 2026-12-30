import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { bind, bindingFile, desktop, listFile, packagesDir, recordsDir, tiesDir, writeList, writeRecord } from '../test-support/cabinet-records.mjs';
import { FakeRoom } from '../test-support/fake-room.mjs';
import { allPoll, configurePaseo, fakePaseoBase, incidents, runRooms, shimSettings, start } from '../test-support/plugin.mjs';
import { loseAnswer } from '../test-support/shim.mjs';
import { saveSeat, scratch, until } from '../test-support/storage.mjs';

const origin = 'https://app.agentscoworking.com';
const storageTieUrl = new URL('../server/storage-tie.mjs', import.meta.url).href;
const daemonStorageUrl = new URL('../server/daemon-storage.mjs', import.meta.url).href;
const pluginUrl = new URL('../server/plugin.mjs', import.meta.url).href;
const storageSupportUrl = new URL('../test-support/storage.mjs', import.meta.url).href;

function snapshot(target) {
  if (!fs.existsSync(target)) return [];
  const rootStat = fs.lstatSync(target, { bigint: true });
  const entries = rootStat.isDirectory()
    ? [target, ...fs.readdirSync(target, { recursive: true }).sort().map(file => path.join(target, file))]
    : [target];
  return entries.map(file => {
    const { ino, ctimeNs, size } = fs.lstatSync(file, { bigint: true });
    return [file, ino, ctimeNs, size];
  });
}

function makeHome(t) {
  const root = scratch(t, true);
  const home = path.dirname(root);
  const a = desktop(home, 'a', root, path.join(home, 'share-a'));
  const b = desktop(home, 'b', path.join(home, 'storage-b'), path.join(home, 'share-b'));
  const room = new FakeRoom({ origin });
  const envFor = (d, extra = {}) => ({
    AC_COWORK_URL: origin,
    PASEO_HOME: d.daemon_home,
    PASEO_ROOMS_HOME: d.storage,
    AC_COWORK_SHARE_DIR: d.share_folder,
    INCIDENTS_ROOT_FOR_TESTS: path.join(home, 'incidents-' + path.basename(d.daemon_home)),
    ...extra,
  });
  const launch = (d, envExtra = {}, options = {}) => start(t, d.storage, room, {
    cabinet: false, fresh: true, cabinetHome: home, autoBind: false, ...options,
    env: envFor(d, envExtra),
  });
  return { home, root, a, b, room, envFor, launch };
}

function runChild(t, script, { env = process.env, timeoutMs = 10000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '', timedOut = false, exited = false;
    const waitExit = new Promise(done => {
      child.once('exit', (code, signal) => {
        exited = true;
        done({ code, signal });
      });
    });
    t.after(async () => {
      if (!exited) {
        child.kill('SIGKILL');
        await waitExit;
      }
    });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);
    child.stdout.on('data', chunk => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });
    void waitExit.then(({ code, signal }) => {
      clearTimeout(timer);
      if (timedOut) {
        reject(new Error(`Child process timed out after ${timeoutMs} ms and was terminated (signal=${signal}).`));
        return;
      }
      resolve({ code, signal, stdout, stderr });
    });
  });
}

function extractMvCommands(message) {
  return message.split('\n').map(line => line.trim()).filter(line => line.startsWith('mv -n '));
}

test('R1.1: non-Linux returns unsupported and runs unguarded without writing tie or list', async t => {
  const { inspectStorageTie } = await import(storageTieUrl);
  const { home, a, room, launch } = makeHome(t);
  const res = inspectStorageTie({ env: { PASEO_HOME: a.daemon_home, PASEO_ROOMS_HOME: a.storage, AC_COWORK_SHARE_DIR: a.share_folder }, cabinetHome: home, platform: 'darwin' });
  assert.equal(res.state, 'unsupported');
  const plugin = launch(a, { AC_COWORK_URL: 'https://other.invalid', AC_COWORK_SHARE_DIR: 'relative' }, { tieOptions: { platform: 'darwin' } });
  await until(() => plugin.lines.some(line => line.startsWith('started')), 'start on unsupported platform');
  assert.equal(fs.existsSync(bindingFile(a.storage)), false);
  assert.equal(fs.existsSync(listFile(home, a.storage)), false);
  const settings = await shimSettings(plugin, 'agent-a');
  assert.equal(settings, undefined); // no seat saved yet, check runtime shim instead
  await plugin.cleanup();
  await saveSeat({ root: a.storage, room, agentId: 'agent-a' });
  const plugin2 = launch(a, { AC_COWORK_URL: room.origin }, { tieOptions: { platform: 'darwin' } });
  await allPoll(room, ['agent-a']);
  assert.equal((await shimSettings(plugin2, 'agent-a')).env.PATH, undefined);
});

test('R1.2: read-only R1 rejects symlink storage/ancestor/runtime, shared permissions, and long socket path without writing', async t => {
  const { inspectStorageTie } = await import(storageTieUrl);
  const { home, a, envFor } = makeHome(t);
  // 1. Storage itself is a symlink
  const target = path.join(home, 'real-target');
  fs.mkdirSync(target, { mode: 0o700 });
  fs.symlinkSync(target, a.storage);
  const before = snapshot(home);
  assert.throws(() => inspectStorageTie({ env: envFor(a), cabinetHome: home }), { code: 'unsafe_storage_root' });
  assert.deepEqual(snapshot(home), before);
  fs.unlinkSync(a.storage);

  // 1b. Ancestor of non-empty storage is a symlink (must fail at R1.2, not fall through to untied)
  const realStore = path.join(home, 'real-store');
  fs.mkdirSync(realStore, { mode: 0o700 });
  fs.writeFileSync(path.join(realStore, 'bindings.json'), '{"version":1,"agents":{}}\n', { mode: 0o600 });
  const linkedParent = path.join(home, 'linked-parent');
  fs.symlinkSync(home, linkedParent);
  const beforeAnc = snapshot(home);
  assert.throws(() => inspectStorageTie({ env: envFor(a, { PASEO_ROOMS_HOME: path.join(linkedParent, 'real-store') }), cabinetHome: home }), { code: 'unsafe_storage_root' });
  assert.deepEqual(snapshot(home), beforeAnc);
  fs.unlinkSync(linkedParent);

  // 2. Runtime is open to others
  fs.mkdirSync(path.join(a.storage, 'runtime'), { recursive: true, mode: 0o700 });
  fs.chmodSync(path.join(a.storage, 'runtime'), 0o755);
  assert.throws(() => inspectStorageTie({ env: envFor(a), cabinetHome: home }), { code: 'unsafe_storage_root' });
  fs.chmodSync(path.join(a.storage, 'runtime'), 0o700);

  // 3. Socket path too long (>103 bytes)
  const longRoot = path.join(home, 'x'.repeat(100));
  assert.throws(() => inspectStorageTie({ env: envFor(a, { PASEO_ROOMS_HOME: longRoot }), cabinetHome: home }), { code: 'storage_path_too_long' });
});

test('R1.3 & R2: missing and empty storage (including prepareStorage dirs and helper names) are tied automatically with guards on', async t => {
  const { inspectStorageTie } = await import(storageTieUrl);
  // Case 1: missing storage
  {
    const { home, a, launch } = makeHome(t);
    assert.equal(fs.existsSync(a.storage), false);
    const inspected = inspectStorageTie({ env: { AC_COWORK_URL: origin, PASEO_HOME: a.daemon_home, PASEO_ROOMS_HOME: a.storage, AC_COWORK_SHARE_DIR: a.share_folder }, cabinetHome: home });
    assert.equal(inspected.state, 'new');
    const plugin = launch(a);
    await until(() => plugin.lines.some(line => line.startsWith('started')), 'new missing storage tied');
    assert.equal(fs.existsSync(bindingFile(a.storage)), true);
    assert.equal(fs.existsSync(listFile(home, a.storage)), true);
    assert.deepEqual(JSON.parse(fs.readFileSync(bindingFile(a.storage), 'utf8')), a);
    assert.equal(fs.readFileSync(bindingFile(a.storage), 'utf8'), fs.readFileSync(listFile(home, a.storage), 'utf8'));
    assert.equal(fs.readdirSync(a.storage).filter(name => name.startsWith('.tie-')).length, 0);
    await plugin.cleanup();
    // Restart sees tied
    const next = inspectStorageTie({ env: { AC_COWORK_URL: origin, PASEO_HOME: a.daemon_home, PASEO_ROOMS_HOME: a.storage, AC_COWORK_SHARE_DIR: a.share_folder }, cabinetHome: home });
    assert.equal(next.state, 'tied');
  }

  // Case 2: empty storage containing empty prepareStorage dirs + helper names (.tie-*.tmp, old-tie-*.json)
  {
    const { home, a, room, launch } = makeHome(t);
    for (const sub of ['seats', 'runtime', 'shims', 'handover']) fs.mkdirSync(path.join(a.storage, sub), { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(a.storage, '.tie-stale123.tmp'), 'stale\n', { mode: 0o600 });
    fs.writeFileSync(path.join(a.storage, 'old-tie-deadbeef.json'), '{"old":true}\n', { mode: 0o600 });
    const plugin = launch(a);
    await until(() => plugin.lines.some(line => line.startsWith('started')), 'empty storage with helpers tied');
    assert.equal(fs.existsSync(bindingFile(a.storage)), true);
    assert.equal(fs.existsSync(listFile(home, a.storage)), true);
    assert.equal(fs.existsSync(path.join(a.storage, '.tie-stale123.tmp')), false, 'step 5 deletes stale marks');
    assert.equal(fs.existsSync(path.join(a.storage, 'old-tie-deadbeef.json')), true, 'old-tie file is kept');
    await plugin.cleanup();
    await saveSeat({ root: a.storage, room, agentId: 'agent-a' });
    const second = launch(a);
    await allPoll(room, ['agent-a']);
    assert.equal((await shimSettings(second, 'agent-a')).env.PATH, '/dev/null', 'guards are on');
  }
});

test('R1.3: untied storage ignores relative share, custom server, linked home, unsafe ~/.8hats-packages (without ties/), unreadable sibling list, and ignored cabinet param', async t => {
  const { createPlugin } = await import(pluginUrl);
  const { connectorSource, shimSource, commandSource } = await import(storageSupportUrl);

  const runUntiedCase = async ({ extraEnv = {}, setup, useLinkedHome = false, passCabinet = false }) => {
    const { home, a, room } = makeHome(t);
    await saveSeat({ root: a.storage, room, agentId: 'agent-a' });
    setup?.(home, a);
    let cabinetHome = home;
    if (useLinkedHome) {
      cabinetHome = path.join(home, 'linked-home');
      fs.symlinkSync(home, cabinetHome);
    }
    const lines = [];
    const contribute = createPlugin({
      ...(passCabinet ? { cabinet: true } : {}),
      cabinetHome,
      connectorSource, shimSource, commandSource,
      env: {
        AC_COWORK_URL: origin,
        AC_COWORK_SHARE_DIR: a.share_folder,
        PASEO_ROOMS_HOME: a.storage,
        PASEO_HOME: a.daemon_home,
        INCIDENTS_ROOT_FOR_TESTS: incidents(a.storage),
        ...extraEnv,
      },
      log: line => lines.push(line),
      seatOptions: { fetchFn: room.fetchFn, retryMs: [10, 20] },
    });
    const hooks = {};
    const cleanup = contribute({ addHook: (name, fn) => { hooks[name] = fn; } });
    t.after(() => cleanup());
    await until(() => lines.some(line => line.startsWith('started')), 'untied start');
    assert.equal(fs.existsSync(bindingFile(a.storage)), false);
    await cleanup();
  };

  // 1. Custom AC_COWORK_URL alone
  await runUntiedCase({ extraEnv: { AC_COWORK_URL: 'https://custom.invalid' } });
  // 2. Relative AC_COWORK_SHARE_DIR alone
  await runUntiedCase({ extraEnv: { AC_COWORK_SHARE_DIR: 'relative-share' } });
  // 3. Linked account home folder alone
  await runUntiedCase({ useLinkedHome: true });
  // 4. Unsafe ~/.8hats-packages (0777) with no ties/ folder alone
  await runUntiedCase({
    setup: home => {
      fs.mkdirSync(packagesDir(home), { mode: 0o777 });
      fs.chmodSync(packagesDir(home), 0o777);
    },
  });
  // 5. Legacy cabinet: true parameter ignored when untied
  await runUntiedCase({ passCabinet: true });

  // 6. Safe ties/ folder containing an unreadable sibling list file: untied storage does not read the list.
  const { home, a, b, room } = makeHome(t);
  await saveSeat({ root: a.storage, room, agentId: 'agent-a' });
  fs.mkdirSync(tiesDir(home), { recursive: true, mode: 0o700 });
  fs.writeFileSync(listFile(home, b.storage), '{broken', { mode: 0o600 });
  const plugin2 = start(t, a.storage, room, {
    cabinet: false, fresh: true, cabinetHome: home,
    env: { AC_COWORK_URL: room.origin, AC_COWORK_SHARE_DIR: 'relative', PASEO_ROOMS_HOME: a.storage, PASEO_HOME: a.daemon_home },
  });
  await allPoll(room, ['agent-a']);
  assert.equal((await shimSettings(plugin2, 'agent-a')).env.PATH, undefined);
});

test('R2 & R1.5: real-process stop after EVERY step (1..5) of R2, for BOTH new and untied storage, then real start ends tied', async t => {
  for (const kind of ['new', 'untied']) {
    for (const stopStep of [1, 2, 3, 4, 5]) {
      const { home, a, room, envFor, launch } = makeHome(t);
      const paseo = fakePaseoBase(t, path.join(home, 'fake-paseo'));
      if (kind === 'untied') {
        await saveSeat({ root: a.storage, room, agentId: 'agent-a' });
      }
      const before = snapshot(home);
      const script = kind === 'new'
        ? `
          import { createPlugin } from ${JSON.stringify(pluginUrl)};
          import { connectorSource, shimSource, commandSource } from ${JSON.stringify(storageSupportUrl)};
          const contribute = createPlugin({
            cabinetHome: ${JSON.stringify(home)},
            connectorSource, shimSource, commandSource,
            env: ${JSON.stringify(envFor(a))},
            log: () => {},
            programOptions: ${JSON.stringify({ entry: paseo.entry, execPath: paseo.execPath, electron: false })},
            tieOptions: { afterStep: step => { if (step === ${stopStep}) process.exit(42); } },
          });
          contribute({ addHook() {} });
        `
        : `
          import { tieStorage } from ${JSON.stringify(storageTieUrl)};
          tieStorage({
            env: ${JSON.stringify(envFor(a))},
            cabinetHome: ${JSON.stringify(home)},
            afterStep: step => { if (step === ${stopStep}) process.exit(42); },
          });
        `;
      const stopped = await runChild(t, script);
      assert.equal(stopped.code, 42, `kind=${kind} step=${stopStep} stderr=${stopped.stderr}`);

      if (stopStep === 1) {
        assert.deepEqual(snapshot(home), before, `step 1 wrote nothing (${kind})`);
        if (kind === 'untied') {
          // For untied storage, stopping after step 1 left it untied; finish via tieStorage then start.
          const { tieStorage } = await import(storageTieUrl);
          tieStorage({ env: envFor(a), cabinetHome: home });
        }
      } else if (stopStep < 5) {
        // Steps 2, 3, 4: daemon.json exists with nlink === 2 and a .tie-*.tmp mark.
        const tieStat = fs.lstatSync(bindingFile(a.storage));
        assert.equal(tieStat.nlink, 2, `kind=${kind} step=${stopStep} has mark`);
        assert.equal(fs.readdirSync(a.storage).filter(n => n.startsWith('.tie-')).length, 1);
        assert.equal(fs.existsSync(listFile(home, a.storage)), stopStep >= 3);
      } else {
        // Step 5: mark already deleted, tie and list file present.
        assert.equal(fs.lstatSync(bindingFile(a.storage)).nlink, 1);
        assert.equal(fs.readdirSync(a.storage).filter(n => n.startsWith('.tie-')).length, 0);
        assert.equal(fs.existsSync(listFile(home, a.storage)), true);
      }

      // Now a real start runs and must succeed as tied!
      const since = Date.now();
      const plugin = launch(a);
      if (kind === 'untied') {
        await allPoll(room, ['agent-a'], since);
        assert.equal((await shimSettings(plugin, 'agent-a')).env.PATH, '/dev/null');
      } else {
        await until(() => plugin.lines.some(line => line.startsWith('started')), `recovery start ${kind} step ${stopStep}`);
      }
      assert.equal(fs.lstatSync(bindingFile(a.storage)).nlink, 1);
      assert.equal(fs.readdirSync(a.storage).filter(n => n.startsWith('.tie-')).length, 0);
      assert.equal(fs.readFileSync(bindingFile(a.storage), 'utf8'), fs.readFileSync(listFile(home, a.storage), 'utf8'));
      await plugin.cleanup();
    }
  }
});

test('R2: a start that fails at step 1, 2, 3 or 4 leaves an empty storage, never an untied one, and mark-guarded undo protects a finished tie', async t => {
  const { inspectStorageTie, tieStorage } = await import(storageTieUrl);

  // Step 1 refusal (share overlap): nothing written at all
  {
    const { home, a, b, envFor, launch } = makeHome(t);
    bind(home, { ...b, share_folder: a.storage });
    const before = snapshot(home);
    assert.throws(() => launch(a), { code: 'share_folder_refused' });
    assert.deepEqual(snapshot(home), before);
    assert.equal(fs.existsSync(a.storage), false);
  }

  // Step 2 refusal (`link` fails because another tie with its mark already exists): deletes own mark ONLY, leaves other tie + mark untouched
  {
    const { home, a, b, envFor } = makeHome(t);
    fs.mkdirSync(a.storage, { recursive: true, mode: 0o700 });
    const otherMark = path.join(a.storage, '.tie-other999.tmp');
    fs.writeFileSync(otherMark, JSON.stringify({ ...b, storage: a.storage }) + '\n', { mode: 0o600 });
    fs.linkSync(otherMark, bindingFile(a.storage));
    assert.throws(() => tieStorage({ env: envFor(a), cabinetHome: home }), { code: 'storage_owner_mismatch' });
    // Other Paseo's tie AND its mark stay untouched; own temporary mark was deleted!
    assert.deepEqual(fs.readdirSync(a.storage).filter(n => n.startsWith('.tie-')), ['.tie-other999.tmp']);
    assert.equal(fs.lstatSync(bindingFile(a.storage)).nlink, 2);
    assert.deepEqual(JSON.parse(fs.readFileSync(bindingFile(a.storage), 'utf8')), { ...b, storage: a.storage });
  }

  // Step 3 refusal (foreign list file appeared for this storage between step 1 and step 3): undoes own tie + mark, touches nothing in foreign list
  {
    const { home, a, b, envFor, launch } = makeHome(t);
    const foreign = { ...b, storage: a.storage };
    assert.throws(() => launch(a, {}, {
      tieOptions: {
        afterStep: step => {
          if (step === 2) writeRecord(listFile(home, a.storage), foreign);
        },
      },
    }), { code: 'storage_owner_mismatch' });
    assert.equal(fs.existsSync(bindingFile(a.storage)), false);
    assert.equal(fs.readdirSync(a.storage).filter(n => n.startsWith('.tie-')).length, 0);
    assert.equal(fs.existsSync(path.join(a.storage, 'runtime', 'worker.json')), false);
    assert.deepEqual(JSON.parse(fs.readFileSync(listFile(home, a.storage), 'utf8')), foreign);
  }

  // Step 4 refusal (overlapping list file appeared between step 1 and step 4): undoes list, tie, mark; storage stays empty (never untied!)
  {
    const { home, a, b, envFor, launch } = makeHome(t);
    assert.throws(() => launch(a, {}, {
      tieOptions: {
        afterStep: step => {
          if (step === 3) writeRecord(listFile(home, b.storage), { ...b, share_folder: a.storage });
        },
      },
    }), { code: 'share_folder_refused' });
    assert.equal(fs.existsSync(bindingFile(a.storage)), false);
    assert.equal(fs.existsSync(listFile(home, a.storage)), false);
    assert.equal(fs.readdirSync(a.storage).filter(n => n.startsWith('.tie-')).length, 0);
    assert.equal(fs.readdirSync(path.join(a.storage, 'runtime')).length, 0);
    // Remove conflicting b -> storage is still seen as `new`, NOT `untied`!
    fs.unlinkSync(listFile(home, b.storage));
    assert.equal(inspectStorageTie({ env: envFor(a), cabinetHome: home }).state, 'new');
  }

  // Step 4 mark-guarded undo: if another start of THIS Paseo already finished (deleted the mark), undo stops and deletes nothing
  {
    const { home, a, b, envFor } = makeHome(t);
    assert.throws(() => tieStorage({
      env: envFor(a),
      cabinetHome: home,
      afterStep: step => {
        if (step === 3) {
          // Simulate another start of this Paseo finishing step 5 (removing the mark) AND an overlap appearing
          for (const name of fs.readdirSync(a.storage)) if (name.startsWith('.tie-')) fs.unlinkSync(path.join(a.storage, name));
          writeRecord(listFile(home, b.storage), { ...b, share_folder: a.storage });
        }
      },
    }), { code: 'share_folder_refused' });
    // Because daemon.json no longer had its mark, undo deleted neither listFile nor daemon.json!
    assert.equal(fs.existsSync(bindingFile(a.storage)), true);
    assert.equal(fs.existsSync(listFile(home, a.storage)), true);
  }

  // Untied storage with seats refused at steps 1..4: seats/bindings untouched on disk and storage remains untied
  {
    // Step 1 refusal on untied storage with seats: entire home snapshot unchanged
    const { home, a, b, room, envFor } = makeHome(t);
    await saveSeat({ root: a.storage, room, agentId: 'agent-a' });
    bind(home, { ...b, share_folder: a.storage });
    const before = snapshot(home);
    assert.throws(() => tieStorage({ env: envFor(a), cabinetHome: home }), { code: 'share_folder_refused' });
    assert.deepEqual(snapshot(home), before);
    assert.equal(inspectStorageTie({ env: envFor(a), cabinetHome: home }).state, 'untied');
  }
  {
    // Step 2 refusal on untied storage with seats: seats, bindings, and winning tie+mark untouched; own mark gone
    const { home, a, b, room, envFor } = makeHome(t);
    await saveSeat({ root: a.storage, room, agentId: 'agent-a' });
    const otherMark = path.join(a.storage, '.tie-other999.tmp');
    fs.writeFileSync(otherMark, JSON.stringify({ ...b, storage: a.storage }) + '\n', { mode: 0o600 });
    fs.linkSync(otherMark, bindingFile(a.storage));
    const seatsBefore = snapshot(path.join(a.storage, 'seats'));
    const bindingsBefore = snapshot(path.join(a.storage, 'bindings.json'));
    const tieBefore = snapshot(bindingFile(a.storage));
    assert.throws(() => tieStorage({ env: envFor(a), cabinetHome: home }), { code: 'storage_owner_mismatch' });
    assert.deepEqual(snapshot(path.join(a.storage, 'seats')), seatsBefore);
    assert.deepEqual(snapshot(path.join(a.storage, 'bindings.json')), bindingsBefore);
    assert.deepEqual(snapshot(bindingFile(a.storage)), tieBefore);
    assert.deepEqual(fs.readdirSync(a.storage).filter(n => n.startsWith('.tie-')), ['.tie-other999.tmp']);
  }
  {
    // Step 3 refusal on untied storage with seats: own tie+mark undone, seats/bindings/foreign list untouched
    const { home, a, b, room, envFor } = makeHome(t);
    await saveSeat({ root: a.storage, room, agentId: 'agent-a' });
    const foreign = { ...b, storage: a.storage };
    const seatsBefore = snapshot(path.join(a.storage, 'seats'));
    const bindingsBefore = snapshot(path.join(a.storage, 'bindings.json'));
    assert.throws(() => tieStorage({
      env: envFor(a),
      cabinetHome: home,
      afterStep: step => { if (step === 2) writeRecord(listFile(home, a.storage), foreign); },
    }), { code: 'storage_owner_mismatch' });
    assert.deepEqual(snapshot(path.join(a.storage, 'seats')), seatsBefore);
    assert.deepEqual(snapshot(path.join(a.storage, 'bindings.json')), bindingsBefore);
    assert.equal(fs.existsSync(bindingFile(a.storage)), false);
    assert.equal(fs.readdirSync(a.storage).filter(n => n.startsWith('.tie-')).length, 0);
    assert.deepEqual(JSON.parse(fs.readFileSync(listFile(home, a.storage), 'utf8')), foreign);
    fs.unlinkSync(listFile(home, a.storage));
    assert.equal(inspectStorageTie({ env: envFor(a), cabinetHome: home }).state, 'untied');
  }
  {
    // Step 4 refusal on untied storage with seats: own list+tie+mark undone, seats/bindings untouched, stays untied and polls
    const { home, a, b, room, envFor, launch } = makeHome(t);
    await saveSeat({ root: a.storage, room, agentId: 'agent-a' });
    const seatsBefore = snapshot(path.join(a.storage, 'seats'));
    const bindingsBefore = snapshot(path.join(a.storage, 'bindings.json'));
    assert.throws(() => tieStorage({
      env: envFor(a),
      cabinetHome: home,
      afterStep: step => { if (step === 3) writeRecord(listFile(home, b.storage), { ...b, share_folder: a.storage }); },
    }), { code: 'share_folder_refused' });
    assert.deepEqual(snapshot(path.join(a.storage, 'seats')), seatsBefore);
    assert.deepEqual(snapshot(path.join(a.storage, 'bindings.json')), bindingsBefore);
    assert.equal(fs.existsSync(bindingFile(a.storage)), false);
    assert.equal(fs.existsSync(listFile(home, a.storage)), false);
    assert.equal(fs.readdirSync(a.storage).filter(n => n.startsWith('.tie-')).length, 0);
    assert.equal(inspectStorageTie({ env: envFor(a), cabinetHome: home }).state, 'untied');
    const plugin = launch(a);
    await allPoll(room, ['agent-a']);
    assert.equal((await shimSettings(plugin, 'agent-a')).env.PATH, undefined);
  }
});

test('R2 race: two real processes of two Paseos on ONE empty storage at once — one ties and runs, the other changes nothing', async t => {
  const { home, a, b, envFor } = makeHome(t);
  const paseo = fakePaseoBase(t, path.join(home, 'fake-paseo'));
  const barrierDir = path.join(home, 'barrier');
  fs.mkdirSync(barrierDir, { mode: 0o700 });
  const envA = envFor(a);
  const envB = envFor({ ...b, storage: a.storage });

  const makeRaceScript = (name, envObj) => `
    import fs from 'node:fs';
    import path from 'node:path';
    import { createPlugin } from ${JSON.stringify(pluginUrl)};
    import { connectorSource, shimSource, commandSource } from ${JSON.stringify(storageSupportUrl)};
    const barrier = ${JSON.stringify(barrierDir)};
    const mine = path.join(barrier, ${JSON.stringify(name)});
    const other = path.join(barrier, ${JSON.stringify(name === 'a' ? 'b' : 'a')});
    class BarrierTimeout extends Error {}
    try {
      const contribute = createPlugin({
        cabinetHome: ${JSON.stringify(home)},
        connectorSource, shimSource, commandSource,
        env: ${JSON.stringify(envObj)},
        log: () => {},
        programOptions: ${JSON.stringify({ entry: paseo.entry, execPath: paseo.execPath, electron: false })},
        tieOptions: {
          afterStep: step => {
            if (step === 1) {
              fs.writeFileSync(mine, '1');
              const end = Date.now() + 5000;
              while (!fs.existsSync(other) && Date.now() < end) {}
              if (!fs.existsSync(other)) throw new BarrierTimeout('other process did not arrive at barrier in time');
            }
          },
        },
        seatOptions: { fetchFn: () => new Promise(() => {}) },
      });
      const stop = contribute({ addHook() {} });
      console.log(JSON.stringify({ won: ${JSON.stringify(name)} }));
      await stop();
      process.exit(0);
    } catch (error) {
      if (error instanceof BarrierTimeout) {
        console.error(error.message);
        process.exit(3);
      }
      console.log(JSON.stringify({ lost: ${JSON.stringify(name)}, code: error.code, message: error.message }));
      process.exit(2);
    }
  `;

  const [resA, resB] = await Promise.all([runChild(t, makeRaceScript('a', envA)), runChild(t, makeRaceScript('b', envB))]);
  const wins = [resA, resB].filter(r => r.code === 0);
  const losses = [resA, resB].filter(r => r.code === 2);
  assert.equal(wins.length, 1, `expected 1 winner, got A=${resA.code}(${resA.stderr}) B=${resB.code}(${resB.stderr})`);
  assert.equal(losses.length, 1);
  const winnerName = JSON.parse(wins[0].stdout.trim()).won;
  const expectedWinner = winnerName === 'a' ? a : { ...b, storage: a.storage };
  assert.deepEqual(JSON.parse(fs.readFileSync(bindingFile(a.storage), 'utf8')), expectedWinner);
  assert.equal(fs.readFileSync(bindingFile(a.storage), 'utf8'), fs.readFileSync(listFile(home, a.storage), 'utf8'));
  assert.equal(fs.lstatSync(bindingFile(a.storage)).nlink, 1);
  assert.equal(fs.readdirSync(a.storage).filter(n => n.startsWith('.tie-')).length, 0, 'loser left no stray mark');
});

test('R2 race: two real processes of two Paseos with overlapping share folders at once undo cleanly, then next start ties', async t => {
  const { home, a, b, envFor, launch } = makeHome(t);
  const barrierDir = path.join(home, 'barrier-overlap');
  fs.mkdirSync(barrierDir, { mode: 0o700 });
  // a's share folder is b's storage -> overlap!
  const envA = envFor({ ...a, share_folder: b.storage });
  const envB = envFor(b);

  const makeOverlapScript = (name, envObj) => `
    import fs from 'node:fs';
    import path from 'node:path';
    import { tieStorage } from ${JSON.stringify(storageTieUrl)};
    const barrier = ${JSON.stringify(barrierDir)};
    class BarrierTimeout extends Error {}
    const syncAt = tag => {
      fs.writeFileSync(path.join(barrier, tag + '-' + ${JSON.stringify(name)}), '1');
      const other = path.join(barrier, tag + '-' + ${JSON.stringify(name === 'a' ? 'b' : 'a')});
      const end = Date.now() + 5000;
      while (!fs.existsSync(other) && Date.now() < end) {}
      if (!fs.existsSync(other)) throw new BarrierTimeout('other process did not arrive at barrier ' + tag + ' in time');
    };
    try {
      tieStorage({
        env: ${JSON.stringify(envObj)},
        cabinetHome: ${JSON.stringify(home)},
        afterStep: step => {
          if (step === 1) syncAt('s1');
          if (step === 3) syncAt('s3');
        },
      });
      console.log('TIED');
      process.exit(0);
    } catch (error) {
      if (error instanceof BarrierTimeout) {
        console.error(error.message);
        process.exit(3);
      }
      console.log(JSON.stringify({ code: error.code }));
      process.exit(2);
    }
  `;

  const [resA, resB] = await Promise.all([runChild(t, makeOverlapScript('a', envA)), runChild(t, makeOverlapScript('b', envB))]);
  // Both passed step 1 and wrote their list files in step 3 before step 4.
  // At step 4, either both see the overlap and undo (0 winners), or one unlinks first so at most 1 wins — NEVER both!
  const entries = [
    { name: 'a', d: a, res: resA },
    { name: 'b', d: b, res: resB },
  ];
  const wins = entries.filter(e => e.res.code === 0);
  const losses = entries.filter(e => e.res.code === 2);
  assert.ok(wins.length <= 1, `at most one may win an overlapping race, got A=${resA.code} B=${resB.code}`);
  assert.ok(losses.length >= 1, `at least one must undo an overlapping race, got A=${resA.code} B=${resB.code}`);
  assert.equal(wins.length + losses.length, 2, `unexpected exit codes A=${resA.code}(${resA.stderr}) B=${resB.code}(${resB.stderr})`);
  for (const loser of losses) {
    assert.equal(JSON.parse(loser.res.stdout.trim()).code, 'share_folder_refused');
    assert.equal(fs.existsSync(bindingFile(loser.d.storage)), false, `${loser.name} tie undone`);
    assert.equal(fs.existsSync(listFile(home, loser.d.storage)), false, `${loser.name} list undone`);
    assert.equal(fs.readdirSync(loser.d.storage).filter(n => n.startsWith('.tie-')).length, 0, `${loser.name} mark undone`);
  }
  for (const winner of wins) {
    assert.equal(fs.existsSync(bindingFile(winner.d.storage)), true);
    assert.equal(fs.existsSync(listFile(home, winner.d.storage)), true);
    assert.equal(fs.lstatSync(bindingFile(winner.d.storage)).nlink, 1);
    assert.equal(fs.readdirSync(winner.d.storage).filter(n => n.startsWith('.tie-')).length, 0);
  }
  if (wins.length === 0) {
    // Mutual undo: next start of b ties cleanly!
    const pluginB = launch(b);
    await until(() => pluginB.lines.some(line => line.startsWith('started')), 'b ties after mutual undo');
    assert.equal(fs.existsSync(bindingFile(b.storage)), true);
    assert.equal(fs.existsSync(listFile(home, b.storage)), true);
  }
});

test('R1 & R4.1: unsafe folders of the records refuse with R4 point 1 and change nothing', async t => {
  const cases = [
    ['packagesDir mode 0775', home => { fs.mkdirSync(tiesDir(home), { recursive: true, mode: 0o700 }); fs.chmodSync(packagesDir(home), 0o775); return packagesDir(home); }],
    ['packagesDir symlink', home => { const real = path.join(home, 'real-pkg'); fs.mkdirSync(path.join(real, 'paseo-rooms-records/ties'), { recursive: true, mode: 0o700 }); fs.symlinkSync(real, packagesDir(home)); return packagesDir(home); }],
    ['recordsDir mode 0755', home => { fs.mkdirSync(tiesDir(home), { recursive: true, mode: 0o700 }); fs.chmodSync(recordsDir(home), 0o755); return recordsDir(home); }],
    ['tiesDir mode 0755', home => { fs.mkdirSync(tiesDir(home), { recursive: true, mode: 0o700 }); fs.chmodSync(tiesDir(home), 0o755); return tiesDir(home); }],
    ['tmpDir mode 0755', home => { const tmp = path.join(recordsDir(home), 'tmp'); fs.mkdirSync(tiesDir(home), { recursive: true, mode: 0o700 }); fs.mkdirSync(tmp, { mode: 0o755 }); fs.chmodSync(tmp, 0o755); return tmp; }],
  ];
  for (const [label, breakFn] of cases) {
    const { home, a, room, launch } = makeHome(t);
    const badPath = breakFn(home);
    const before = snapshot(home);
    assert.throws(() => launch(a), error => {
      assert.equal(error.code, 'unsafe_daemon_record', `${label}: ${error.message}`);
      assert.ok(error.message.includes(badPath), `${label} names folder: ${error.message}`);
      assert.ok(error.message.includes(a.storage), `${label} names storage`);
      assert.ok(error.message.includes(a.daemon_home), `${label} names paseo home`);
      assert.doesNotMatch(error.message, /mv -n /, `${label} point 1 never offers mv`);
      return true;
    });
    assert.deepEqual(snapshot(home), before, `${label}: nothing changed`);
    assert.equal(room.requests.length, 0);
  }
});

test('R1 & R4.3: list file under a wrong name in ties/ refuses with unsafe_daemon_record, with mv only when not a living foreign Paseo', async t => {
  // Case 1: wrong-named file naming a LIVING foreign Paseo -> NO mv offered
  {
    const { home, a, b, room, launch } = makeHome(t);
    bind(home, a);
    const wrong = path.join(tiesDir(home), 'wrong-living');
    writeRecord(wrong, b);
    const before = snapshot(home);
    assert.throws(() => launch(a), error => {
      assert.equal(error.code, 'unsafe_daemon_record');
      assert.ok(error.message.includes(wrong), error.message);
      assert.ok(error.message.includes(b.daemon_home), error.message);
      assert.ok(error.message.includes(b.storage), error.message);
      assert.doesNotMatch(error.message, /mv -n /, 'living foreign Paseo: never offer mv');
      return true;
    });
    assert.deepEqual(snapshot(home), before);
    assert.equal(room.requests.length, 0);
  }

  // Case 2: wrong-named file naming a GONE Paseo home -> DOES offer mv -n
  {
    const { home, a, b, room, launch } = makeHome(t);
    bind(home, a);
    fs.rmSync(b.daemon_home, { recursive: true, force: true });
    const wrong = path.join(tiesDir(home), 'wrong-gone');
    writeRecord(wrong, b);
    const before = snapshot(home);
    assert.throws(() => launch(a), error => {
      assert.equal(error.code, 'unsafe_daemon_record');
      assert.ok(error.message.includes(wrong), error.message);
      assert.match(error.message, /only if nobody uses that storage any more/i);
      const mvs = extractMvCommands(error.message);
      assert.equal(mvs.length, 1, error.message);
      assert.ok(mvs[0].includes(wrong));
      return true;
    });
    assert.deepEqual(snapshot(home), before);
    assert.equal(room.requests.length, 0);
  }
});

test('R1 E: record of a Paseo whose home is gone does not block owner/server-id, still blocks share overlap with mv -n', async t => {
  const { home, a, b, room, launch } = makeHome(t);
  // b has the SAME server_id as a, and its home is GONE -> must NOT block a!
  bind(home, { ...b, server_id: a.server_id });
  fs.rmSync(b.daemon_home, { recursive: true, force: true });
  const plugin = launch(a);
  await until(() => plugin.lines.some(line => line.startsWith('started')), 'gone home does not block server_id');
  await plugin.cleanup();

  // Now b's gone-home record overlaps a's share folder -> MUST still block with share_folder_refused and offer mv -n!
  const overlapB = { ...b, storage: path.join(a.share_folder, 'old-store') };
  writeList(home, a, overlapB);
  const before = snapshot(home);
  assert.throws(() => launch(a), error => {
    assert.equal(error.code, 'share_folder_refused');
    assert.ok(error.message.includes(listFile(home, overlapB.storage)), error.message);
    assert.ok(error.message.includes(overlapB.daemon_home));
    assert.ok(error.message.includes(overlapB.storage));
    assert.match(error.message, /only if nobody uses that storage any more/i);
    assert.equal(extractMvCommands(error.message).length, 1);
    return true;
  });
  assert.deepEqual(snapshot(home), before);
  assert.equal(room.requests.length, 0);
});

test('R1.6: storage deleted and list file left ties again, picks share folder anew without registered, and logs once', async t => {
  const { home, a, room, launch } = makeHome(t);
  // Previously tied with legacy cowork-share
  const legacyShare = path.join(home, 'cowork-share');
  const currentShare = path.join(home, '.local/share/au-cowork-share');
  fs.mkdirSync(legacyShare, { mode: 0o700 });
  const oldRec = { ...a, share_folder: legacyShare };
  writeRecord(listFile(home, a.storage), oldRec);
  // Now currentShare also exists, and storage was deleted (does not exist)
  fs.mkdirSync(currentShare, { recursive: true, mode: 0o700 });
  assert.equal(fs.existsSync(a.storage), false);

  const plugin = launch(a, { AC_COWORK_SHARE_DIR: undefined });
  await until(() => plugin.lines.some(line => line.startsWith('started')), 're-tied after storage deleted');
  const saved = JSON.parse(fs.readFileSync(bindingFile(a.storage), 'utf8'));
  // Chose share folder anew WITHOUT registered -> picked currentShare instead of legacyShare!
  assert.equal(saved.share_folder, currentShare);
  assert.equal(fs.readFileSync(listFile(home, a.storage), 'utf8'), fs.readFileSync(bindingFile(a.storage), 'utf8'));
  const noteLines = plugin.lines.filter(line => /empty.*tied again/i.test(line) && /disk.*not connected/i.test(line));
  assert.equal(noteLines.length, 1, `expected one R1.6 log line, got: ${JSON.stringify(plugin.lines)}`);
  assert.equal(room.requests.length, 0);
});

test('R4: every point (1, 2, 3, 4) and precedence — fails closed, zero changes, zero room requests, secret content never repeated', async t => {
  // R4.1: unsafe file content is NEVER read or repeated (mode 0644 and non-mark hard link)
  {
    const { home, a, room, launch } = makeHome(t);
    bind(home, a);
    const secret = 'SECRET-SHOULD-NEVER-APPEAR-IN-ERROR';
    fs.writeFileSync(bindingFile(a.storage), JSON.stringify({ ...a, secret }) + '\n', { mode: 0o644 });
    fs.chmodSync(bindingFile(a.storage), 0o644);
    const before = snapshot(home);
    assert.throws(() => launch(a), error => {
      assert.equal(error.code, 'unsafe_daemon_record');
      assert.ok(error.message.includes(bindingFile(a.storage)));
      assert.match(error.message, /chmod 600/);
      assert.equal(error.message.includes(secret), false, 'unsafe file content must not be read/repeated');
      return true;
    });
    assert.deepEqual(snapshot(home), before);
    assert.equal(room.requests.length, 0);

    // Non-mark hard link on daemon.json (nlink === 2 with wrong name)
    fs.chmodSync(bindingFile(a.storage), 0o600);
    fs.linkSync(bindingFile(a.storage), path.join(a.storage, 'not-a-mark.json'));
    const beforeLink = snapshot(home);
    assert.throws(() => launch(a), error => {
      assert.equal(error.code, 'unsafe_daemon_record');
      assert.equal(error.message.includes(secret), false);
      return true;
    });
    assert.deepEqual(snapshot(home), beforeLink);
  }

  // R4.2: readable half names another EXISTING Paseo home or EXISTING storage -> PASEO_ROOMS_HOME, NEVER mv
  {
    const { home, a, b, room, launch } = makeHome(t);
    fs.mkdirSync(b.storage, { mode: 0o700 });
    bind(home, { ...b, storage: a.storage });
    const before = snapshot(home);
    assert.throws(() => launch(a), error => {
      assert.equal(error.code, 'storage_owner_mismatch');
      assert.ok(error.message.includes(a.storage));
      assert.ok(error.message.includes(a.daemon_home));
      assert.ok(error.message.includes(b.daemon_home));
      assert.ok(error.message.includes('PASEO_ROOMS_HOME'));
      assert.doesNotMatch(error.message, /mv -n /);
      assert.doesNotMatch(error.message, /rooms protect/);
      return true;
    });
    assert.deepEqual(snapshot(home), before);
    assert.equal(room.requests.length, 0);

    // Even when list file is missing, readable tie naming living b still gives Point 2 (no mv!) with code unsafe_daemon_record
    fs.unlinkSync(listFile(home, a.storage));
    const before2 = snapshot(home);
    assert.throws(() => launch(a), error => {
      assert.equal(error.code, 'unsafe_daemon_record');
      assert.ok(error.message.includes('PASEO_ROOMS_HOME'));
      assert.doesNotMatch(error.message, /mv -n /);
      return true;
    });
    assert.deepEqual(snapshot(home), before2);

    // Copy of another existing storage (tie names b.storage which exists, with a's own daemon_home) -> Point 2, no mv
    writeRecord(bindingFile(a.storage), { ...a, storage: b.storage });
    writeRecord(listFile(home, a.storage), { ...a, storage: b.storage });
    const beforeCopy = snapshot(home);
    assert.throws(() => launch(a), error => {
      assert.equal(error.code, 'unsafe_daemon_record'); // listFile name doesn't match b.storage -> wrong_name!
      assert.ok(error.message.includes('PASEO_ROOMS_HOME'));
      assert.doesNotMatch(error.message, /mv -n /);
      return true;
    });
    assert.deepEqual(snapshot(home), beforeCopy);
    assert.equal(room.requests.length, 0);
  }

  // R4.3: E refuses with living foreign Paseo (NO mv) vs this Paseo home with another server_id (WITH mv) vs damaged sibling list file (WITH mv)
  {
    const { home, a, b, room, launch } = makeHome(t);
    bind(home, a, { ...b, share_folder: a.storage });
    const before = snapshot(home);
    assert.throws(() => launch(a), error => {
      assert.equal(error.code, 'share_folder_refused');
      assert.ok(error.message.includes(listFile(home, b.storage)));
      assert.doesNotMatch(error.message, /mv -n /, 'living foreign Paseo: no mv');
      return true;
    });
    assert.deepEqual(snapshot(home), before);
    assert.equal(room.requests.length, 0);

    // This Paseo home with another server_id in another storage's list file -> WITH mv -n
    writeList(home, a, { ...b, daemon_home: a.daemon_home, server_id: 'srv_old_reinstall' });
    const beforeReinstall = snapshot(home);
    assert.throws(() => launch(a), error => {
      assert.equal(error.code, 'storage_owner_mismatch');
      assert.match(error.message, /only if nobody uses that storage any more/i);
      assert.equal(extractMvCommands(error.message).length, 1);
      return true;
    });
    assert.deepEqual(snapshot(home), beforeReinstall);
    assert.equal(room.requests.length, 0);

    // Damaged sibling list file -> unsafe_daemon_record WITH mv -n
    writeList(home, a);
    fs.writeFileSync(listFile(home, b.storage), '{not json', { mode: 0o600 });
    const beforeDamaged = snapshot(home);
    assert.throws(() => launch(a), error => {
      assert.equal(error.code, 'unsafe_daemon_record');
      assert.ok(error.message.includes(listFile(home, b.storage)));
      assert.equal(extractMvCommands(error.message).length, 1);
      return true;
    });
    assert.deepEqual(snapshot(home), beforeDamaged);
    assert.equal(room.requests.length, 0);
  }

  // R4.4: share folder changed (no "not found" note, no AC_COWORK_SHARE_DIR), gone Paseo home (HAS "not found" note), one half missing (only ONE mv)
  {
    const { home, a, room, launch } = makeHome(t);
    bind(home, a);
    const beforeShare = snapshot(home);
    assert.throws(() => launch(a, { AC_COWORK_SHARE_DIR: path.join(home, 'other-share') }), error => {
      assert.equal(error.code, 'storage_owner_mismatch');
      assert.doesNotMatch(error.message, /AC_COWORK_SHARE_DIR/);
      assert.doesNotMatch(error.message, /was not found/);
      assert.match(error.message, /do this only if no other Paseo uses this storage/i);
      assert.equal(extractMvCommands(error.message).length, 2);
      assert.match(error.message, /paseo plugin reload paseo-rooms/);
      assert.match(error.message, /rooms protect/);
      return true;
    });
    assert.deepEqual(snapshot(home), beforeShare);
    assert.equal(room.requests.length, 0);

    // Recorded Paseo home not found -> includes unmounted-disk warning
    const goneHome = path.join(home, 'gone-paseo');
    bind(home, { ...a, daemon_home: goneHome });
    const beforeGone = snapshot(home);
    assert.throws(() => launch(a), error => {
      assert.equal(error.code, 'storage_owner_mismatch');
      assert.ok(error.message.includes(`the Paseo home ${goneHome} was not found, and a disk that is not connected looks the same`), error.message);
      assert.equal(extractMvCommands(error.message).length, 2);
      return true;
    });
    assert.deepEqual(snapshot(home), beforeGone);
    assert.equal(room.requests.length, 0);

    // Only one half exists (list file missing) -> only ONE mv -n command (for daemon.json)
    bind(home, a);
    fs.unlinkSync(listFile(home, a.storage));
    const before = snapshot(home);
    assert.throws(() => launch(a), error => {
      assert.equal(error.code, 'unsafe_daemon_record');
      const mvs = extractMvCommands(error.message);
      assert.equal(mvs.length, 1, error.message);
      assert.ok(mvs[0].includes(bindingFile(a.storage)));
      assert.equal(mvs[0].includes(listFile(home, a.storage)), false);
      return true;
    });
    assert.deepEqual(snapshot(home), before);
    assert.equal(room.requests.length, 0);
  }
});

test('R4.4: printed commands run verbatim in /bin/sh (with space and single quote in path), stop between them fails and names the rest, then all seats poll', async t => {
  const { home, room, launch } = makeHome(t);
  const quotedStorage = path.join(home, "my 'room' store");
  const d = desktop(home, 'q', quotedStorage, path.join(home, 'share-q'));
  await saveSeat({ root: d.storage, room, agentId: 'agent-a' });
  await saveSeat({ root: d.storage, room, agentId: 'agent-b' });
  bind(home, d);
  // Reinstall Paseo with a new server_id -> triggers R4 point 4
  fs.writeFileSync(path.join(d.daemon_home, 'server-id'), 'srv_reinstalled\n');
  configurePaseo(d.storage, { enabled: true });

  let firstError;
  assert.throws(() => launch(d), error => { firstError = error; return error.code === 'storage_owner_mismatch'; });
  const mvs = extractMvCommands(firstError.message);
  assert.equal(mvs.length, 2, firstError.message);
  assert.ok(mvs[0].includes("'\\''"), `single quote is shell-quoted: ${mvs[0]}`);

  // Run ONLY the first printed mv command
  execFileSync('/bin/sh', ['-c', mvs[0]], { timeout: 15000, killSignal: 'SIGKILL' });

  // Start between the two commands MUST fail and name ONLY the remaining file
  let secondError;
  assert.throws(() => launch(d), error => { secondError = error; return error.code === 'unsafe_daemon_record'; });
  const remaining = extractMvCommands(secondError.message);
  assert.equal(remaining.length, 1, secondError.message);
  assert.notEqual(remaining[0], mvs[0]);

  // Run the remaining printed command
  execFileSync('/bin/sh', ['-c', remaining[0]], { timeout: 15000, killSignal: 'SIGKILL' });

  // Now the storage is untied and EVERY saved seat polls!
  const since = Date.now();
  const plugin = launch(d);
  await allPoll(room, ['agent-a', 'agent-b'], since);
  assert.equal(fs.existsSync(bindingFile(d.storage)), false);
  assert.equal(fs.existsSync(listFile(home, d.storage)), false);
  assert.equal((await shimSettings(plugin, 'agent-a')).env.PATH, undefined);
});

test('Card 5 plug-in points: rooms protect is wired into CLI and socket, and Rooms accepts a protect handler override', async t => {
  const { home, a, room, launch } = makeHome(t);
  const plugin = launch(a);
  await until(() => plugin.lines.some(line => line.startsWith('started')), 'start for rooms check');

  // CLI: usage mentions protect and `rooms protect` runs the wired handler (already tied here)
  const usage = await runRooms(a.storage, []);
  assert.equal(usage.code, 1);
  assert.match(usage.stderr, /^Usage:/);
  assert.match(usage.stderr, /protect/);
  const cli = await runRooms(a.storage, ['protect']);
  assert.equal(cli.code, 0, cli.stderr);
  assert.match(cli.stdout, /Guards are already on for this storage\./);

  // Socket: command 'protect' dispatches to the wired handler
  const raw = await loseAnswer({ args: [path.join(a.storage, 'runtime', 'owner.json')] }, { op: 'rooms', command: 'protect', action: 'check' });
  assert.equal(raw.error, undefined, JSON.stringify(raw));
  assert.equal(raw.result?.state, 'tied');
  await plugin.cleanup();

  // `roomsOptions.protect` still overrides the socket handler cleanly
  const seen = [];
  const plugin2 = launch(a, {}, { roomsOptions: { protect: req => { seen.push(req); return { plugged: true }; } } });
  await until(() => plugin2.lines.some(line => line.startsWith('started')), 'start with protect hook');
  const hooked = await loseAnswer({ args: [path.join(a.storage, 'runtime', 'owner.json')] }, { op: 'rooms', command: 'protect', action: 'check' });
  assert.deepEqual(hooked.result, { plugged: true });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].action, 'check');
});

test('P2-1: moved storage with symlink at old place gives Point 4, while foreign or dangling storage behind link still gives Point 2', async t => {
  // 1. Storage moved to new place with a symlink left at the old place -> Point 4 (NEVER "another Paseo" or "a copy")
  {
    const { home, a, room, launch } = makeHome(t);
    const oldStore = path.join(home, 'old-storage');
    const newStore = path.join(home, 'new-storage');
    fs.mkdirSync(newStore, { mode: 0o700 });
    fs.symlinkSync(newStore, oldStore);
    // Tie was created at oldStore before the move; list file still sits under oldStore's hash or newStore's hash
    const movedRec = { ...a, storage: oldStore };
    writeRecord(bindingFile(newStore), movedRec);
    const before = snapshot(home);
    assert.throws(() => launch({ ...a, storage: newStore }), error => {
      assert.equal(error.code, 'unsafe_daemon_record');
      assert.doesNotMatch(error.message, /belongs to another Paseo|is a copy|PASEO_ROOMS_HOME/i, error.message);
      assert.equal(extractMvCommands(error.message).length, 1, error.message);
      assert.match(error.message, /paseo plugin reload paseo-rooms/);
      assert.match(error.message, /rooms protect/);
      return true;
    });
    assert.deepEqual(snapshot(home), before);
    assert.equal(room.requests.length, 0);
  }

  // 2. Real foreign storage behind a symlink -> STILL Point 2 (no mv)
  {
    const { home, a, b, room, launch } = makeHome(t);
    fs.mkdirSync(b.storage, { mode: 0o700 });
    const linkToB = path.join(home, 'link-to-b-storage');
    fs.symlinkSync(b.storage, linkToB);
    writeRecord(bindingFile(a.storage), { ...a, storage: linkToB });
    const before = snapshot(home);
    assert.throws(() => launch(a), error => {
      assert.equal(error.code, 'unsafe_daemon_record');
      assert.match(error.message, /is a copy/i, error.message);
      assert.ok(error.message.includes('PASEO_ROOMS_HOME'));
      assert.doesNotMatch(error.message, /mv -n /);
      return true;
    });
    assert.deepEqual(snapshot(home), before);
    assert.equal(room.requests.length, 0);
  }

  // 3. Dangling symlink at recorded storage -> cannot tell where it leads -> STILL Point 2 (no mv)
  {
    const { home, a, room, launch } = makeHome(t);
    const dangling = path.join(home, 'dangling-storage');
    fs.symlinkSync(path.join(home, 'missing-target'), dangling);
    writeRecord(bindingFile(a.storage), { ...a, storage: dangling });
    const before = snapshot(home);
    assert.throws(() => launch(a), error => {
      assert.equal(error.code, 'unsafe_daemon_record');
      assert.ok(error.message.includes('PASEO_ROOMS_HOME'), error.message);
      assert.doesNotMatch(error.message, /mv -n /);
      return true;
    });
    assert.deepEqual(snapshot(home), before);
    assert.equal(room.requests.length, 0);
  }
});

test('P2-1: moved Paseo home with symlink at old place gives Point 4, while foreign Paseo home behind link stays Point 2 (and sibling list files use same check)', async t => {
  // 1. Paseo home moved with symlink left at old place -> Point 4 (NEVER "another Paseo" or "a copy")
  {
    const { home, a, room, launch } = makeHome(t);
    const oldHome = path.join(home, 'old-paseo-home');
    fs.symlinkSync(a.daemon_home, oldHome);
    bind(home, { ...a, daemon_home: oldHome });
    const before = snapshot(home);
    assert.throws(() => launch(a), error => {
      assert.equal(error.code, 'storage_owner_mismatch');
      assert.doesNotMatch(error.message, /belongs to another Paseo|is a copy|PASEO_ROOMS_HOME/i, error.message);
      assert.equal(extractMvCommands(error.message).length, 2, error.message);
      assert.match(error.message, /paseo plugin reload paseo-rooms/);
      assert.match(error.message, /rooms protect/);
      return true;
    });
    assert.deepEqual(snapshot(home), before);
    assert.equal(room.requests.length, 0);
  }

  // 2. Real foreign Paseo home behind a symlink -> STILL Point 2 (no mv)
  {
    const { home, a, b, room, launch } = makeHome(t);
    const linkToBHome = path.join(home, 'link-to-b-home');
    fs.symlinkSync(b.daemon_home, linkToBHome);
    bind(home, { ...b, daemon_home: linkToBHome, storage: a.storage });
    const before = snapshot(home);
    assert.throws(() => launch(a), error => {
      assert.equal(error.code, 'storage_owner_mismatch');
      assert.match(error.message, /belongs to another Paseo/i, error.message);
      assert.ok(error.message.includes('PASEO_ROOMS_HOME'));
      assert.doesNotMatch(error.message, /mv -n /);
      return true;
    });
    assert.deepEqual(snapshot(home), before);
    assert.equal(room.requests.length, 0);
  }

  // 3. Sibling list files (Point 3 owner clash & share overlap): old home symlink leading HERE with another server_id DOES offer mv -n
  {
    const { home, a, b, room, launch } = makeHome(t);
    const oldHome = path.join(home, 'old-paseo-home');
    fs.symlinkSync(a.daemon_home, oldHome);

    // 3a. Owner clash (line 463): sibling list file records oldHome symlink + different server_id -> offers mv -n
    bind(home, a, { ...b, daemon_home: oldHome, server_id: 'srv_old_reinstall' });
    const beforeOwner = snapshot(home);
    assert.throws(() => launch(a), error => {
      assert.equal(error.code, 'storage_owner_mismatch');
      assert.match(error.message, /only if nobody uses that storage any more/i, error.message);
      assert.equal(extractMvCommands(error.message).length, 1, error.message);
      return true;
    });
    assert.deepEqual(snapshot(home), beforeOwner);
    assert.equal(room.requests.length, 0);

    // 3b. Share overlap (line 475): sibling list file records oldHome symlink + different server_id with self-overlapping share (while a's own list file is absent so E reaches share overlap) -> offers mv -n
    writeList(home, { ...b, daemon_home: oldHome, server_id: 'srv_old_reinstall', share_folder: b.storage });
    const beforeOverlap = snapshot(home);
    assert.throws(() => launch(a), error => {
      assert.equal(error.code, 'unsafe_daemon_record');
      assert.match(error.message, /overlaps Rooms storage/i, error.message);
      assert.match(error.message, /only if nobody uses that storage any more/i, error.message);
      assert.equal(extractMvCommands(error.message).length, 1, error.message);
      return true;
    });
    assert.deepEqual(snapshot(home), beforeOverlap);
    assert.equal(room.requests.length, 0);

    // 3c. Foreign Paseo behind a symlink in sibling share overlap -> STILL NO mv -n
    const linkToBHome = path.join(home, 'link-to-b-home');
    fs.symlinkSync(b.daemon_home, linkToBHome);
    writeList(home, a, { ...b, daemon_home: linkToBHome, share_folder: a.storage });
    const beforeForeign = snapshot(home);
    assert.throws(() => launch(a), error => {
      assert.equal(error.code, 'share_folder_refused');
      assert.doesNotMatch(error.message, /mv -n /, error.message);
      return true;
    });
    assert.deepEqual(snapshot(home), beforeForeign);
    assert.equal(room.requests.length, 0);
  }
});

test('P2-2: account without system entry — untied with content starts as 0.5.0; with a tie or empty fails with a sentence', async t => {
  const { createPlugin } = await import(pluginUrl);
  const { inspectStorageTie } = await import(storageTieUrl);
  const { connectorSource, shimSource, commandSource } = await import(storageSupportUrl);
  const noEntry = () => {
    const err = new Error('uv_os_get_passwd returned ENOENT (no such file or directory)');
    err.code = 'ERR_SYSTEM_ERROR';
    throw err;
  };
  const startWithoutAccount = (a, room, extraEnv = {}) => {
    const lines = [], hooks = {};
    const contribute = createPlugin({
      connectorSource, shimSource, commandSource,
      env: {
        AC_COWORK_URL: room.origin,
        AC_COWORK_SHARE_DIR: a.share_folder,
        PASEO_ROOMS_HOME: a.storage,
        PASEO_HOME: a.daemon_home,
        INCIDENTS_ROOT_FOR_TESTS: incidents(a.storage),
        ...extraEnv,
      },
      log: line => lines.push(line),
      seatOptions: { fetchFn: room.fetchFn, retryMs: [10, 20] },
      tieOptions: { accountHome: noEntry },
    });
    const cleanup = contribute({ addHook: (name, fn) => { hooks[name] = fn; } });
    t.after(() => cleanup());
    return { cleanup, lines, hooks };
  };

  // 1. Untied storage with content (saved seat) starts as in 0.5.0 without failing on missing account entry
  {
    const { home, a, room, envFor } = makeHome(t);
    await saveSeat({ root: a.storage, room, agentId: 'agent-a' });
    const inspected = inspectStorageTie({ env: envFor(a), accountHome: noEntry });
    assert.equal(inspected.state, 'untied');
    const plugin = startWithoutAccount(a, room);
    await allPoll(room, ['agent-a']);
    assert.equal(fs.existsSync(bindingFile(a.storage)), false);
    assert.equal((await shimSettings(plugin, 'agent-a')).env.PATH, undefined);
    await plugin.cleanup();
  }

  // 2. Storage WITH a tie fails with a clear sentence (not raw ERR_SYSTEM_ERROR) and changes nothing
  {
    const { home, a, room, envFor } = makeHome(t);
    writeRecord(bindingFile(a.storage), a);
    const before = snapshot(home);
    assert.throws(() => inspectStorageTie({ env: envFor(a), accountHome: noEntry }), error => {
      assert.equal(error.code, 'no_account_home', `expected no_account_home, got ${error.code}: ${error.message}`);
      assert.doesNotMatch(error.message, /uv_os_get_passwd/i);
      assert.match(error.message, /account.*no entry|home folder/i);
      return true;
    });
    assert.throws(() => startWithoutAccount(a, room), { code: 'no_account_home' });
    assert.deepEqual(snapshot(home), before);
    assert.equal(room.requests.length, 0);
  }

  // 3. Empty/missing storage fails with a clear sentence (not raw ERR_SYSTEM_ERROR) and changes nothing
  {
    const { home, a, room, envFor } = makeHome(t);
    const before = snapshot(home);
    // Check read-only inspectStorageTie first so a broken lookup can never proceed to tieStorage on real home.
    assert.throws(() => inspectStorageTie({ env: envFor(a), accountHome: noEntry }), error => {
      assert.equal(error.code, 'no_account_home', `expected no_account_home, got ${error.code}: ${error.message}`);
      assert.doesNotMatch(error.message, /uv_os_get_passwd/i);
      assert.match(error.message, /account.*no entry|home folder/i);
      return true;
    });
    assert.throws(() => startWithoutAccount(a, room), { code: 'no_account_home' });
    assert.deepEqual(snapshot(home), before);
    assert.equal(room.requests.length, 0);
  }
});

test('P3-1: Point 1 prints each command on its own line without a full stop and runs verbatim in /bin/sh with space and single quote', async t => {
  const { home, room, launch } = makeHome(t);
  const quotedHome = path.join(home, "user 'home' dir");
  fs.mkdirSync(quotedHome, { mode: 0o700 });
  const quotedStorage = path.join(quotedHome, "my 'room' store");
  const d = desktop(quotedHome, 'q1', quotedStorage, path.join(quotedHome, 'share-q1'));
  bind(quotedHome, d);

  // 1. Unsafe daemon.json mode 0644 -> chmod 600 on its own line without a trailing full stop
  fs.chmodSync(bindingFile(d.storage), 0o644);
  let err1;
  assert.throws(() => launch(d, {}, { cabinetHome: quotedHome }), error => { err1 = error; return error.code === 'unsafe_daemon_record'; });
  const chmodFileLines = err1.message.split('\n').filter(line => line.startsWith('chmod 600 '));
  assert.equal(chmodFileLines.length, 1, `expected chmod 600 on its own line:\n${err1.message}`);
  assert.equal(chmodFileLines[0].endsWith('.'), false, `must not end with full stop: ${chmodFileLines[0]}`);
  execFileSync('/bin/sh', ['-c', chmodFileLines[0]], { timeout: 15000, killSignal: 'SIGKILL' });
  assert.equal(fs.lstatSync(bindingFile(d.storage)).mode & 0o777, 0o600);

  // 2. Unsafe ties/ mode 0755 and packagesDir mode 0775 -> each chmod on its own line without trailing full stop
  fs.chmodSync(packagesDir(quotedHome), 0o775);
  fs.chmodSync(tiesDir(quotedHome), 0o755);
  let err2;
  assert.throws(() => launch(d, {}, { cabinetHome: quotedHome }), error => { err2 = error; return error.code === 'unsafe_daemon_record'; });
  const chmodDirLines = err2.message.split('\n').filter(line => /^chmod (700|go-w) /.test(line));
  assert.equal(chmodDirLines.length, 2, `expected 2 chmod lines on their own:\n${err2.message}`);
  for (const cmd of chmodDirLines) {
    assert.equal(cmd.endsWith('.'), false, `must not end with full stop: ${cmd}`);
    execFileSync('/bin/sh', ['-c', cmd], { timeout: 15000, killSignal: 'SIGKILL' });
  }

  // Now the start succeeds cleanly!
  const plugin = launch(d, {}, { cabinetHome: quotedHome });
  await until(() => plugin.lines.some(line => line.startsWith('started')), 'start after P3-1 chmod repairs');
});

test('P3-2: undo after interrupted step 3..5 and failed list write removes own list file, leaving untied storage with seats untied', async t => {
  const { inspectStorageTie } = await import(storageTieUrl);
  const { home, a, room, envFor, launch } = makeHome(t);
  await saveSeat({ root: a.storage, room, agentId: 'agent-a' });

  // 1. Real child stops after step 3 (daemon.json + mark + own list file all exist on disk)
  const stopScript = `
    import { tieStorage } from ${JSON.stringify(storageTieUrl)};
    tieStorage({
      env: ${JSON.stringify(envFor(a))},
      cabinetHome: ${JSON.stringify(home)},
      afterStep: step => { if (step === 3) process.exit(42); },
    });
  `;
  const stopped = await runChild(t, stopScript);
  assert.equal(stopped.code, 42, stopped.stderr);
  assert.equal(fs.lstatSync(bindingFile(a.storage)).nlink, 2);
  assert.equal(fs.existsSync(listFile(home, a.storage)), true);

  // 2. Resuming start fails while writing the list file (records/tmp made read-only right before write)
  const tmpDir = path.join(recordsDir(home), 'tmp');
  t.after(() => { try { fs.chmodSync(tmpDir, 0o700); } catch {} });
  assert.throws(() => launch(a, {}, {
    tieOptions: {
      beforeListWrite: () => { fs.chmodSync(tmpDir, 0o500); },
    },
  }));
  fs.chmodSync(tmpDir, 0o700);

  // 3. Undo MUST have removed the own list file too — never leaving a wrong tie!
  assert.equal(fs.existsSync(bindingFile(a.storage)), false, 'daemon.json removed');
  assert.equal(fs.readdirSync(a.storage).filter(n => n.startsWith('.tie-')).length, 0, 'mark removed');
  assert.equal(fs.existsSync(listFile(home, a.storage)), false, 'own list file removed by undo');
  assert.equal(inspectStorageTie({ env: envFor(a), cabinetHome: home }).state, 'untied');

  // 4. Subsequent start runs untied and polls saved seats cleanly
  const since = Date.now();
  const plugin = launch(a);
  await allPoll(room, ['agent-a'], since);
  assert.equal((await shimSettings(plugin, 'agent-a')).env.PATH, undefined);
});

test('P3-3: loser of two starts of one Paseo on the same storage gets the same-Paseo sentence and no mv', async t => {
  const { home, a, envFor } = makeHome(t);
  const barrierDir = path.join(home, 'barrier-same-paseo');
  fs.mkdirSync(barrierDir, { mode: 0o700 });
  const envA = envFor(a);

  const makeSamePaseoScript = tag => `
    import fs from 'node:fs';
    import path from 'node:path';
    import { tieStorage } from ${JSON.stringify(storageTieUrl)};
    const barrier = ${JSON.stringify(barrierDir)};
    const mine = path.join(barrier, ${JSON.stringify(tag)});
    const other = path.join(barrier, ${JSON.stringify(tag === 'p1' ? 'p2' : 'p1')});
    class BarrierTimeout extends Error {}
    try {
      tieStorage({
        env: ${JSON.stringify(envA)},
        cabinetHome: ${JSON.stringify(home)},
        afterStep: step => {
          if (step === 1) {
            fs.writeFileSync(mine, '1');
            const end = Date.now() + 5000;
            while (!fs.existsSync(other) && Date.now() < end) {}
            if (!fs.existsSync(other)) throw new BarrierTimeout('other start did not arrive in time');
          }
        },
      });
      console.log(JSON.stringify({ won: ${JSON.stringify(tag)} }));
      process.exit(0);
    } catch (error) {
      if (error instanceof BarrierTimeout) {
        console.error(error.message);
        process.exit(3);
      }
      console.log(JSON.stringify({ lost: ${JSON.stringify(tag)}, code: error.code, message: error.message }));
      process.exit(2);
    }
  `;

  const [r1, r2] = await Promise.all([runChild(t, makeSamePaseoScript('p1')), runChild(t, makeSamePaseoScript('p2'))]);
  const wins = [r1, r2].filter(r => r.code === 0);
  const losses = [r1, r2].filter(r => r.code === 2);
  assert.equal(wins.length, 1, `expected 1 winner, got p1=${r1.code}(${r1.stderr}) p2=${r2.code}(${r2.stderr})`);
  assert.equal(losses.length, 1);
  const loser = JSON.parse(losses[0].stdout.trim());
  assert.match(loser.message, /another start of this Paseo is tying this storage/i, loser.message);
  assert.match(loser.message, /start again/i, loser.message);
  assert.doesNotMatch(loser.message, /\bmv\b/, `no mv offered to same Paseo loser: ${loser.message}`);
  assert.equal(fs.lstatSync(bindingFile(a.storage)).nlink, 1);
  assert.equal(fs.readdirSync(a.storage).filter(n => n.startsWith('.tie-')).length, 0);
});

test('P3-4: step 5 verifies daemon.json is still present and is the own tie before answering tied', async t => {
  const { tieStorage } = await import(storageTieUrl);

  // 1. daemon.json disappears between step 4 and step 5 (e.g. concurrent undo) -> refuses instead of answering tied
  {
    const { home, a, envFor } = makeHome(t);
    assert.throws(() => tieStorage({
      env: envFor(a),
      cabinetHome: home,
      afterStep: step => {
        if (step === 4) {
          fs.unlinkSync(bindingFile(a.storage));
          fs.unlinkSync(listFile(home, a.storage));
        }
      },
    }), { code: 'unsafe_daemon_record' });
  }

  // 2. daemon.json is replaced by another record between step 4 and step 5 -> refuses instead of answering tied
  {
    const { home, a, b, envFor } = makeHome(t);
    assert.throws(() => tieStorage({
      env: envFor(a),
      cabinetHome: home,
      afterStep: step => {
        if (step === 4) {
          fs.unlinkSync(bindingFile(a.storage));
          writeRecord(bindingFile(a.storage), { ...b, storage: a.storage });
        }
      },
    }), { code: 'storage_owner_mismatch' });
  }
});

test('P3-5 & P3-6: unsafe records/tmp does not stop untied storage; non-directory .8hats-packages or paseo-rooms-records (ENOTDIR) is a fault', async t => {
  // P3-5: unsafe <records>/tmp does NOT stop an untied storage
  {
    const { home, a, room, launch } = makeHome(t);
    await saveSeat({ root: a.storage, room, agentId: 'agent-a' });
    fs.mkdirSync(tiesDir(home), { recursive: true, mode: 0o700 });
    const tmpDir = path.join(recordsDir(home), 'tmp');
    fs.mkdirSync(tmpDir, { mode: 0o755 });
    fs.chmodSync(tmpDir, 0o755);
    const plugin = launch(a, { AC_COWORK_URL: room.origin });
    await allPoll(room, ['agent-a']);
    assert.equal(fs.existsSync(bindingFile(a.storage)), false);
    assert.equal((await shimSettings(plugin, 'agent-a')).env.PATH, undefined);
  }

  // P3-6a: ~/.8hats-packages is a regular file (ENOTDIR) -> fault even for untied storage
  {
    const { home, a, room, launch } = makeHome(t);
    await saveSeat({ root: a.storage, room, agentId: 'agent-a' });
    fs.writeFileSync(packagesDir(home), 'not a directory\n', { mode: 0o600 });
    const before = snapshot(home);
    const reqBefore = room.requests.length;
    assert.throws(() => launch(a), error => {
      assert.equal(error.code, 'unsafe_daemon_record', error.message);
      assert.ok(error.message.includes(packagesDir(home)), error.message);
      return true;
    });
    assert.deepEqual(snapshot(home), before);
    assert.equal(room.requests.length, reqBefore);
  }

  // P3-6b: ~/.8hats-packages/paseo-rooms-records is a regular file (ENOTDIR) -> fault even for untied storage
  {
    const { home, a, room, launch } = makeHome(t);
    await saveSeat({ root: a.storage, room, agentId: 'agent-a' });
    fs.mkdirSync(packagesDir(home), { mode: 0o700 });
    fs.writeFileSync(recordsDir(home), 'not a directory\n', { mode: 0o600 });
    const before = snapshot(home);
    const reqBefore = room.requests.length;
    assert.throws(() => launch(a), error => {
      assert.equal(error.code, 'unsafe_daemon_record', error.message);
      assert.ok(error.message.includes(recordsDir(home)), error.message);
      return true;
    });
    assert.deepEqual(snapshot(home), before);
    assert.equal(room.requests.length, reqBefore);
  }
});

test('P3-7: checkSend refuses if home folder / records folder becomes a symlink after startup', async t => {
  const { checkSend } = await import(daemonStorageUrl);
  const { home, a, envFor } = makeHome(t);
  const realHome = path.join(home, 'account-home');
  fs.mkdirSync(realHome, { mode: 0o700 });
  bind(realHome, a);
  const env = envFor(a);

  // Works before the home folder becomes a symlink
  const ok = checkSend(a, a.storage, env, realHome);
  assert.equal(ok.real, a.share_folder);

  // Move the account home and leave a symlink at the old path while Rooms is running
  const movedHome = path.join(home, 'account-home-moved');
  fs.renameSync(realHome, movedHome);
  fs.symlinkSync(movedHome, realHome);
  assert.throws(() => checkSend(a, a.storage, env, realHome), { code: 'unsafe_daemon_record' });
});

test('P3-8: Point 3 names every damaged list file with distinct mv commands', async t => {
  const { home, a, b, room, launch } = makeHome(t);
  bind(home, a);
  const bad1 = listFile(home, b.storage);
  const bad2 = listFile(home, path.join(home, 'storage-c'));
  fs.writeFileSync(bad1, '{broken-1', { mode: 0o600 });
  fs.writeFileSync(bad2, '{broken-2', { mode: 0o600 });
  const before = snapshot(home);
  assert.throws(() => launch(a), error => {
    assert.equal(error.code, 'unsafe_daemon_record', error.message);
    assert.ok(error.message.includes(bad1), `missing first damaged file: ${error.message}`);
    assert.ok(error.message.includes(bad2), `missing second damaged file: ${error.message}`);
    const mvs = extractMvCommands(error.message);
    assert.equal(mvs.length, 2, `expected 2 mv commands: ${error.message}`);
    assert.ok(mvs.some(m => m.includes(bad1)) && mvs.some(m => m.includes(bad2)));
    // Distinct destinations so running both in /bin/sh moves both files
    const dests = mvs.map(m => m.split(' ').at(-1));
    assert.notEqual(dests[0], dests[1], `mv destinations collided: ${mvs.join(' | ')}`);
    return true;
  });
  assert.deepEqual(snapshot(home), before);
  assert.equal(room.requests.length, 0);
});

test('R2-P2-1 Case A: storage and Paseo home both moved with links — Point 4, printed mv, untied, then tieStorage ends tied', async t => {
  const { inspectStorageTie, tieStorage } = await import(storageTieUrl);
  const { home, a, room, envFor } = makeHome(t);
  await saveSeat({ root: a.storage, room, agentId: 'agent-a' });
  bind(home, a);

  const newStorage = path.join(home, 'storage-a-moved');
  const newHome = path.join(home, 'paseo-a-moved');
  fs.renameSync(a.storage, newStorage);
  fs.symlinkSync(newStorage, a.storage);
  fs.renameSync(a.daemon_home, newHome);
  fs.symlinkSync(newHome, a.daemon_home);

  const moved = { ...a, daemon_home: newHome, storage: newStorage };
  const movedEnv = envFor(moved);

  // 1. Start fails with Point 4 (never Point 2), offering mv -n for newStorage/daemon.json
  let mvCmds = [];
  assert.throws(() => inspectStorageTie({ env: movedEnv, cabinetHome: home }), error => {
    assert.doesNotMatch(error.message, /belongs to another Paseo|copy of another existing storage/i, error.message);
    assert.match(error.message, /paseo plugin reload paseo-rooms/);
    assert.match(error.message, /rooms protect/);
    mvCmds = extractMvCommands(error.message);
    assert.equal(mvCmds.length, 1, `expected 1 mv command (only daemon.json exists at new path): ${error.message}`);
    return true;
  });

  // 2. Run the printed mv command verbatim in /bin/sh
  for (const cmd of mvCmds) {
    execFileSync('/bin/sh', ['-c', cmd], { env: { PATH: '/usr/bin:/bin' }, timeout: 10000, killSignal: 'SIGKILL' });
  }

  // 3. After mv, storage is untied and starts unguarded with its saved seat polling
  assert.equal(inspectStorageTie({ env: movedEnv, cabinetHome: home }).state, 'untied');
  const untiedPlugin = start(t, newStorage, room, {
    cabinet: false, fresh: true, cabinetHome: home, autoBind: false,
    env: { ...movedEnv, AC_COWORK_URL: room.origin },
  });
  await allPoll(room, ['agent-a']);
  assert.equal((await shimSettings(untiedPlugin, 'agent-a')).env.PATH, undefined);
  await untiedPlugin.cleanup();

  // 4. tieStorage (used by `rooms protect`) succeeds despite the older list file for a.storage still in ties/
  const tied = tieStorage({ env: movedEnv, cabinetHome: home });
  assert.equal(tied.state, 'tied');
  assert.equal(tied.daemon.daemon_home, newHome);
  assert.equal(tied.daemon.storage, newStorage);

  // 5. Subsequent inspect and start run as tied with guards on
  assert.equal(inspectStorageTie({ env: movedEnv, cabinetHome: home }).state, 'tied');
  const guardedPlugin = start(t, newStorage, room, {
    cabinet: false, fresh: true, cabinetHome: home, autoBind: false,
    env: movedEnv,
  });
  assert.ok((await shimSettings(guardedPlugin, 'agent-a')).env.PATH);
});

test('R2-P2-1 Case B & B2: moved Paseo home with link + earlier storage(s) in list — new empty storage ties, and two-storage move ends tied', async t => {
  const { inspectStorageTie, tieStorage } = await import(storageTieUrl);

  // Case B: earlier storage of this Paseo is still in the list, Paseo home moved with link, PASEO_ROOMS_HOME names a new empty folder
  {
    const { home, a, room, envFor } = makeHome(t);
    bind(home, a);
    const newHome = path.join(home, 'paseo-a-moved');
    fs.renameSync(a.daemon_home, newHome);
    fs.symlinkSync(newHome, a.daemon_home);

    const freshStorage = path.join(home, 'storage-fresh-empty');
    const freshEnv = envFor({ ...a, daemon_home: newHome, storage: freshStorage });
    assert.equal(inspectStorageTie({ env: freshEnv, cabinetHome: home }).state, 'new');
    const plugin = start(t, freshStorage, room, {
      cabinet: false, fresh: true, cabinetHome: home, autoBind: false,
      env: freshEnv,
    });
    assert.equal(inspectStorageTie({ env: freshEnv, cabinetHome: home }).state, 'tied');
    assert.ok(fs.existsSync(bindingFile(freshStorage)));
    assert.ok(fs.existsSync(listFile(home, freshStorage)));
    await plugin.cleanup();
    await saveSeat({ root: freshStorage, room, agentId: 'agent-a' });
    const second = start(t, freshStorage, room, {
      cabinet: false, fresh: true, cabinetHome: home, autoBind: false,
      env: freshEnv,
    });
    await allPoll(room, ['agent-a']);
    assert.equal((await shimSettings(second, 'agent-a')).env.PATH, '/dev/null');
    await second.cleanup();
  }

  // Case B2: two storages of one Paseo, then Paseo home moved with link -> Point 4, printed mv, untied, then tieStorage ends tied
  {
    const { home, a, room, envFor } = makeHome(t);
    const a2 = { ...a, storage: path.join(home, 'storage-a2') };
    await saveSeat({ root: a.storage, room, agentId: 'agent-a' });
    bind(home, a, a2);

    const newHome = path.join(home, 'paseo-a-moved');
    fs.renameSync(a.daemon_home, newHome);
    fs.symlinkSync(newHome, a.daemon_home);

    const movedEnv1 = envFor({ ...a, daemon_home: newHome });
    let mvCmds = [];
    assert.throws(() => inspectStorageTie({ env: movedEnv1, cabinetHome: home }), error => {
      assert.doesNotMatch(error.message, /belongs to another Paseo/i, error.message);
      mvCmds = extractMvCommands(error.message);
      assert.equal(mvCmds.length, 2, `expected 2 mv commands (tie + list for store1): ${error.message}`);
      return true;
    });
    for (const cmd of mvCmds) {
      execFileSync('/bin/sh', ['-c', cmd], { env: { PATH: '/usr/bin:/bin' }, timeout: 10000, killSignal: 'SIGKILL' });
    }
    assert.equal(inspectStorageTie({ env: movedEnv1, cabinetHome: home }).state, 'untied');
    // Sibling list file for a2 (still naming old a.daemon_home) must not block tieStorage on a.storage
    const tied1 = tieStorage({ env: movedEnv1, cabinetHome: home });
    assert.equal(tied1.state, 'tied');
    assert.equal(inspectStorageTie({ env: movedEnv1, cabinetHome: home }).state, 'tied');
  }
});

test('R2-P2-1 Opposites: truly different living Paseo with same server ID or on same storage (also behind links) refuses without mv and changes nothing', async t => {
  // Opposite 1a (direct) & 1b (behind link): truly different living Paseo with the SAME server ID
  for (const viaLink of [false, true]) {
    const { home, a, b, room, launch } = makeHome(t);
    const foreignHome = viaLink ? path.join(home, 'foreign-home-link') : b.daemon_home;
    if (viaLink) fs.symlinkSync(b.daemon_home, foreignHome);
    writeList(home, { ...b, daemon_home: foreignHome, server_id: a.server_id });
    const before = snapshot(home);
    assert.throws(() => launch(a), error => {
      assert.equal(error.code, 'storage_owner_mismatch', error.message);
      assert.doesNotMatch(error.message, /\bmv\b/, `foreign living Paseo must never offer mv: ${error.message}`);
      return true;
    });
    assert.deepEqual(snapshot(home), before);
    assert.equal(room.requests.length, 0);
  }

  // Opposite 2a (direct) & 2b (behind links): truly different living Paseo (different server ID) on the SAME storage
  for (const viaLink of [false, true]) {
    const { home, a, b, room, launch } = makeHome(t);
    fs.mkdirSync(a.storage, { recursive: true, mode: 0o700 });
    const foreignHome = viaLink ? path.join(home, 'foreign-home-link') : b.daemon_home;
    const foreignStore = viaLink ? path.join(home, 'foreign-store-link') : a.storage;
    if (viaLink) {
      fs.symlinkSync(b.daemon_home, foreignHome);
      fs.symlinkSync(a.storage, foreignStore);
    }
    writeList(home, { ...b, daemon_home: foreignHome, storage: foreignStore });
    const before = snapshot(home);
    assert.throws(() => launch(a), error => {
      assert.ok(['storage_owner_mismatch', 'unsafe_daemon_record'].includes(error.code), error.message);
      assert.doesNotMatch(error.message, /\bmv\b/, `foreign living Paseo on same storage must never offer mv: ${error.message}`);
      return true;
    });
    assert.deepEqual(snapshot(home), before);
    assert.equal(room.requests.length, 0);
  }
});

test('R2-P3-1: non-directory account home (/dev/null) — untied storage starts as 0.5.0; empty storage is refused with a sentence', async t => {
  const { createPlugin } = await import(pluginUrl);
  const { inspectStorageTie } = await import(storageTieUrl);
  const { connectorSource, shimSource, commandSource } = await import(storageSupportUrl);
  const devNullHome = () => '/dev/null';
  const paseo = fakePaseoBase(t);
  const startWithDevNull = (a, room, extraEnv = {}) => {
    const lines = [], hooks = {};
    const contribute = createPlugin({
      connectorSource, shimSource, commandSource,
      env: {
        AC_COWORK_URL: room.origin,
        AC_COWORK_SHARE_DIR: a.share_folder,
        PASEO_ROOMS_HOME: a.storage,
        PASEO_HOME: a.daemon_home,
        INCIDENTS_ROOT_FOR_TESTS: incidents(a.storage),
        ...extraEnv,
      },
      log: line => lines.push(line),
      seatOptions: { fetchFn: room.fetchFn, retryMs: [10, 20] },
      programOptions: { entry: paseo.entry, execPath: paseo.execPath, electron: false },
      tieOptions: { accountHome: devNullHome },
    });
    const cleanup = contribute({ addHook: (name, fn) => { hooks[name] = fn; } });
    t.after(() => cleanup());
    return { cleanup, lines, hooks };
  };

  // 1. Untied storage with content starts as in 0.5.0 when account home is /dev/null
  {
    const { a, room, envFor } = makeHome(t);
    await saveSeat({ root: a.storage, room, agentId: 'agent-a' });
    const inspected = inspectStorageTie({ env: envFor(a), accountHome: devNullHome });
    assert.equal(inspected.state, 'untied');
    const plugin = startWithDevNull(a, room);
    await allPoll(room, ['agent-a']);
    assert.equal(fs.existsSync(bindingFile(a.storage)), false);
    assert.equal((await shimSettings(plugin, 'agent-a')).env.PATH, undefined);
    await plugin.cleanup();
  }

  // 2. Empty storage with /dev/null account home is still refused with a clear sentence and writes nothing
  {
    const { home, a, room, envFor } = makeHome(t);
    const inspected = inspectStorageTie({ env: envFor(a), accountHome: devNullHome });
    assert.equal(inspected.state, 'new');
    assert.equal(inspected.home, '/dev/null');
    const before = snapshot(home);
    assert.throws(() => startWithDevNull(a, room, { AC_COWORK_URL: origin }), error => {
      assert.equal(error.code, 'unsafe_daemon_record', error.message);
      assert.match(error.message, /\/dev\/null\/\.8hats-packages.*ENOTDIR/, error.message);
      return true;
    });
    assert.deepEqual(snapshot(home), before);
    assert.equal(room.requests.length, 0);
  }
});

test('Install step after mv -n: both formatWrongTieError and formatMissingLegacyShareError print listed/not-listed steps in order with standalone commands and non-command last line', async t => {
  const { checkSend } = await import(daemonStorageUrl);
  const expectedTail = [
    'Then look at "paseo plugin ls". If it lists paseo-rooms, run:',
    'paseo plugin reload paseo-rooms',
    'If it does not list paseo-rooms, run the same install command again instead. An install that ends with this message leaves the plugin out.',
    'When Rooms runs again, switch the guards on:',
    'rooms protect',
    'If it says that the guards are already on, nothing is left to do. Otherwise it prints the last step.',
  ];

  const assertAfterMvSteps = (label, message) => {
    const lines = message.split('\n');
    const lastMvIndex = lines.findLastIndex(line => line.startsWith('mv -n '));
    assert.ok(lastMvIndex >= 0, `${label}: expected at least one mv -n line:\n${message}`);
    const tail = lines.slice(lastMvIndex + 1);
    const listedIndex = tail.findIndex(line => line.includes('If it lists paseo-rooms'));
    const notListedIndex = tail.findIndex(line => line.includes('If it does not list paseo-rooms'));
    assert.ok(listedIndex >= 0, `${label}: missing "listed" case:\n${message}`);
    assert.ok(notListedIndex > listedIndex, `${label}: "not listed" case must follow "listed" case:\n${message}`);
    assert.equal(tail.filter(line => line === 'paseo plugin reload paseo-rooms').length, 1, `${label}: reload command must stand alone on its own line:\n${message}`);
    assert.equal(tail.filter(line => line === 'rooms protect').length, 1, `${label}: rooms protect must stand alone on its own line:\n${message}`);
    assert.equal(tail[listedIndex + 1], 'paseo plugin reload paseo-rooms', `${label}: reload command must follow the "listed" line:\n${message}`);
    const lastLine = lines.at(-1);
    assert.notEqual(lastLine, 'rooms protect', `${label}: rooms protect must not be the last line:\n${message}`);
    assert.ok(lastLine.endsWith('.') && !/^(rooms|paseo|mv|chmod)\b/.test(lastLine), `${label}: last line must be a sentence, not a command: ${JSON.stringify(lastLine)}`);
    assert.deepEqual(tail, expectedTail, `${label}: exact follow-up lines after mv -n`);
  };

  // Place 1: formatWrongTieError (last part / Point 4) — old Paseo home gone, new home + new server ID.
  {
    const { home, a, launch } = makeHome(t);
    const goneHome = path.join(home, 'gone-paseo-home');
    bind(home, { ...a, daemon_home: goneHome, server_id: 'srv_old_moved' });
    let err;
    assert.throws(() => launch(a), error => { err = error; return error.code === 'storage_owner_mismatch'; });
    assertAfterMvSteps('formatWrongTieError', err.message);
  }

  // Place 2: formatMissingLegacyShareError — tied legacy cowork-share missing when checkSend runs.
  {
    const { home, a, envFor } = makeHome(t);
    const legacyShare = path.join(home, 'cowork-share');
    const legacyRec = { ...a, share_folder: legacyShare };
    bind(home, legacyRec);
    assert.equal(fs.existsSync(legacyShare), false);
    let err;
    assert.throws(() => checkSend(legacyRec, a.storage, envFor(a, { AC_COWORK_SHARE_DIR: undefined }), home), error => {
      err = error;
      return error.code === 'share_folder_refused';
    });
    assertAfterMvSteps('formatMissingLegacyShareError', err.message);
  }
});
