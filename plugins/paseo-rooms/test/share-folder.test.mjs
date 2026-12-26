// The checks on a file that an agent sends, while somebody swaps files and folders. As the tests of the connector they
// run a swap at every step of the check, so none of them depends on a lucky moment.
import assert from 'node:assert/strict';
import fs, { linkSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { shareFolder } from '../server/shims.mjs';
import { scratch } from '../test-support/storage.mjs';

const source = readFileSync(new URL('../server/shim.mjs.txt', import.meta.url), 'utf8');
/** The function as it is in the shim, which runs when imported. It uses nothing else from there. */
const fileChecks = Function(`return ${/^function fileChecks[^]*?^}$/m.exec(source)[0]}`)();

const calls = ['openSync', 'lstatSync', 'statSync', 'fstatSync', 'readlinkSync', 'closeSync', 'readSync', 'mkdirSync'];
/** The file system, with `before` run in front of each call. */
const watched = before => {
  const through = original => (...args) => { before(); return original(...args); };
  return { constants: fs.constants, ...Object.fromEntries(calls.map(name => [name, through(fs[name])])), realpathSync: { native: through(realpathSync.native) } };
};

/** Folders `share`, `outside` and `storage`, each with a file a.txt, and a home folder. */
function folders(t) {
  const base = path.join(realpathSync(path.dirname(scratch(t))), 'swaps'), at = (...parts) => path.join(base, ...parts);
  const reset = () => {
    rmSync(base, { recursive: true, force: true });
    for (const name of ['share', 'outside', 'storage']) { mkdirSync(at(name), { recursive: true }); writeFileSync(at(name, 'a.txt'), name); }
    mkdirSync(at('home'));
  };
  return { at, reset };
}

/** Finds the share folder and sends `file` as the shim does: in its own process, or with the reader in the sandbox of Codex. */
function send(files, { at }, file, inSandbox) {
  let share, reopened;
  const checks = fileChecks(files, path, [at('storage')]);
  try {
    share = checks.openShare({ folder: at('share'), chosen: true }, [at('home')]);
    if (inSandbox) reopened = checks.reopenShare({ real: share.real, dev: String(share.info.dev), ino: String(share.info.ino) });
    const { bytes, error } = checks.read(file, 100, reopened ?? share);
    return bytes ? String(bytes) : error;
  } catch (error) { return error.code ?? 'refused'; } finally { for (const { handle } of [share, reopened].filter(Boolean)) if (handle !== undefined) fs.closeSync(handle); }
}

const swaps = {
  'a folder becomes a link to the share folder': ({ at }) => ({
    file: at('outside', 'a.txt'), secret: 'outside',
    changes: [() => { renameSync(at('outside'), at('moved')); symlinkSync(at('share'), at('outside')); }],
  }),
  // From the step after the share folder was found. Before that, the setting leads to the other folder.
  'the share folder becomes a link to another one': ({ at }) => ({
    file: at('share', 'a.txt'), secret: 'outside', from: 2,
    changes: [() => { renameSync(at('share'), at('moved')); symlinkSync(at('outside'), at('share')); }],
  }),
  // From the step after its identity was read.
  'another folder takes the place of the share folder': ({ at }) => ({
    file: at('share', 'a.txt'), secret: 'outside', from: 3,
    changes: [() => { renameSync(at('share'), at('moved')); renameSync(at('outside'), at('share')); }],
  }),
  'a hard link is removed': ({ at }) => ({
    file: at('share', 'hard'), secret: 'outside', prepare: () => linkSync(at('outside', 'a.txt'), at('share', 'hard')),
    changes: [() => unlinkSync(at('share', 'hard'))],
  }),
  // Two changes, because one is not enough: the path leads to a harmless file, and that one becomes a link.
  'a link and then the file it leads to change': ({ at }) => ({
    file: at('way'), secret: 'storage', prepare: () => symlinkSync(at('storage', 'a.txt'), at('way')),
    changes: [() => { unlinkSync(at('way')); symlinkSync(at('share', 'a.txt'), at('way')); }, () => { unlinkSync(at('share', 'a.txt')); symlinkSync(at('storage', 'a.txt'), at('share', 'a.txt')); }],
  }),
};

// 'darwin' stands for every system where the kernel does not tell the path of an open file.
const ways = { linux: ['linux', false], darwin: ['darwin', false], 'the sandbox of Codex, where Codex has /proc': ['linux', true] };
for (const [name, swap] of Object.entries(swaps)) {
  for (const [way, [platform, inSandbox]] of Object.entries(ways)) {
    test(`${name}, at any step: no other file is sent (${way})`, { skip: process.platform === 'win32' || (platform === 'linux' && process.platform !== 'linux') }, t => {
      const context = folders(t), { file, secret, prepare, changes, from = 1 } = swap(context), own = Object.getOwnPropertyDescriptor(process, 'platform'), seen = new Set();
      /** One attempt with the changes in front of the calls of these numbers. Returns how many calls there were. */
      const attempt = steps => {
        context.reset();
        prepare?.();
        let count = 0;
        const files = watched(() => { count++; steps.forEach((step, index) => { if (step === count) changes[index](); }); });
        Object.defineProperty(process, 'platform', { ...own, value: platform });
        let result;
        try { result = send(files, context, file, inSandbox); } finally { Object.defineProperty(process, 'platform', own); }
        assert.notEqual(result, secret, `changed at step ${steps}`);
        seen.add(result);
        return count;
      };
      const most = attempt([]) + 5;
      assert.ok(most > 20, 'the steps were seen');
      for (let first = from; first <= most; first++) {
        if (changes.length === 1) attempt([first]);
        else for (let second = first; second <= most; second++) attempt([first, second]);
      }
      assert.ok([...seen].some(result => /refused|outside_share|other_names|ENOENT/.test(result)), 'some changes were refused');
    });
  }
}

test('without a change the file is sent, and every file that was opened is closed', t => {
  const context = folders(t), open = new Set();
  context.reset();
  const files = { ...watched(() => {}), openSync: (...args) => { const handle = fs.openSync(...args); open.add(handle); return handle; }, closeSync: handle => { open.delete(handle); fs.closeSync(handle); } };
  const checks = fileChecks(files, path, [context.at('storage')]), share = checks.openShare({ folder: context.at('share'), chosen: true }, [context.at('home')]);
  assert.equal(String(checks.read(context.at('share', 'a.txt'), 100, share).bytes), 'share');
  assert.equal(checks.read(context.at('outside', 'a.txt'), 100, share).error, 'file_outside_share_folder');
  assert.equal(checks.read(context.at('storage', 'a.txt'), 100, share).error, 'file_path_refused');
  assert.deepEqual([...open], share.handle === undefined ? [] : [share.handle]);
  if (share.handle !== undefined) fs.closeSync(share.handle);
});

test('the daemon prefers a setting, then the new location, then an existing old folder', t => {
  const home = path.dirname(scratch(t)), folder = path.join(home, '.local', 'share', 'au-cowork-share'), legacy = path.join(home, 'cowork-share');
  const select = (env = {}) => shareFolder(env, { home, platform: 'linux' });
  assert.equal(select().folder, folder);
  assert.equal(fs.existsSync(folder), false);
  symlinkSync(path.join(home, 'missing'), legacy);
  assert.equal(select().folder, legacy);
  assert.throws(() => fileChecks(fs, path, []).openShare(select(), [home]));
  assert.equal(fs.existsSync(folder), false);
  unlinkSync(legacy);
  mkdirSync(legacy, { mode: 0o700 });
  assert.equal(select().folder, legacy);
  mkdirSync(path.dirname(folder), { recursive: true });
  symlinkSync(path.join(home, 'missing'), folder);
  assert.equal(select().folder, folder, 'even a dangling link must go through the checks');
  assert.equal(select().chosen, false);
  assert.deepEqual(shareFolder({}, { home, platform: 'linux', registered: legacy }), { folder: legacy, chosen: false }, 'the registered one stays');
  assert.throws(() => fileChecks(fs, path, []).openShare(select(), [home]));
  assert.deepEqual(select({ AC_COWORK_SHARE_DIR: '' }), { folder: '', chosen: true });
  assert.deepEqual(select({ AC_COWORK_SHARE_DIR: legacy }), { folder: legacy, chosen: true });
  unlinkSync(folder);
  mkdirSync(folder, { mode: 0o700 });
  assert.equal(select().folder, folder);
});

test('Windows uses the daemon’s local application data', () => {
  assert.equal(shareFolder({ LOCALAPPDATA: 'D:\\Local' }, { home: 'C:\\Users\\test', platform: 'win32' }).folder, 'D:\\Local\\au-cowork-share');
});

test('the shim makes missing parents and a private share folder on first use', t => {
  const home = path.dirname(scratch(t)), folder = path.join(home, '.local', 'share', 'au-cowork-share');
  const share = fileChecks(fs, path, []).openShare(shareFolder({}, { home, platform: 'darwin' }), [home]);
  try {
    assert.equal(share.real, realpathSync(folder));
    assert.equal(fs.statSync(folder).mode & 0o777, 0o700);
    assert.equal(fs.existsSync(path.join(home, 'cowork-share')), false);
  } finally { if (share.handle !== undefined) fs.closeSync(share.handle); }
});
