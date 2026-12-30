import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { userInfo } from 'node:os';
import path from 'node:path';
import {
  cabinetSettings,
  checkHome,
  currentRecord,
  findOwnerClash,
  findShareOverlap,
  isValidRecord,
  matchesRecord,
  pathExists,
  sameOwner,
} from './daemon-storage.mjs';
import { failure } from './failure.mjs';
import { destination } from './incidents.mjs';
import { checkRuntime } from './programs.mjs';
import { usualServer } from './seats.mjs';
import { shareFolder, socketFile } from './shims.mjs';
import { prepareStorage, storageRoot } from './storage.mjs';

const STORAGE_DIRS = ['seats', 'runtime', 'shims', 'handover'];
const MARK_RE = /^\.tie-[A-Za-z0-9_-]+\.tmp$/;
const OLD_TIE_RE = /^old-tie-[A-Za-z0-9_-]+\.json$/;
const MAX_RECORD_BYTES = 1024 * 1024;
export const ZERO_LINK_MAX_WAIT_MS = 200;
export const ZERO_LINK_WAIT_STEP_MS = 5;

const ZERO_LINK_SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));
const sleepSync = ms => { if (ms > 0) Atomics.wait(ZERO_LINK_SLEEP_BUFFER, 0, 0, ms); };

/**
 * Shared wait budget for `nlink === 0` retries across one outer action (one start of Rooms,
 * one `rooms protect`, one `rooms status`, or one `checkSend`). Created fresh at the start
 * of each outer action and handed down to every record read inside it.
 */
export function createZeroLinkBudget({
  maxWaitMs = ZERO_LINK_MAX_WAIT_MS,
  stepMs = ZERO_LINK_WAIT_STEP_MS,
  wait = sleepSync,
  now = () => performance.now(),
} = {}) {
  let remainingMs = Math.max(0, maxWaitMs);
  let waitedMs = 0;
  let waits = 0;
  return {
    get remainingMs() { return remainingMs; },
    get waitedMs() { return waitedMs; },
    get waits() { return waits; },
    canWait() {
      return remainingMs > 0 && stepMs > 0;
    },
    pause() {
      if (remainingMs <= 0 || stepMs <= 0) return false;
      const planned = Math.min(stepMs, remainingMs);
      const started = now();
      wait(planned);
      const elapsed = Math.max(0, now() - started);
      const spent = Math.max(planned, elapsed);
      remainingMs = Math.max(0, remainingMs - spent);
      waitedMs += spent;
      waits++;
      return true;
    },
  };
}

export const tieFile = root => path.join(root, 'daemon.json');
export const packagesDir = (home = userInfo().homedir) => path.join(path.resolve(home), '.8hats-packages');
export const recordsDir = (home = userInfo().homedir) => path.join(packagesDir(home), 'paseo-rooms-records');
export const tiesDir = (home = userInfo().homedir) => path.join(recordsDir(home), 'ties');
export const recordsTmpDir = (home = userInfo().homedir) => path.join(recordsDir(home), 'tmp');
export const storageHash = root => createHash('sha256').update(path.resolve(root)).digest('hex');
export const listFile = (home, root) => path.join(tiesDir(home), storageHash(root));
export const shellQuote = value => "'" + String(value).replaceAll("'", "'\\''") + "'";

const randomTag = () => randomBytes(6).toString('hex');
const formatRecord = record => JSON.stringify(record) + '\n';
const octal = mode => (mode & 0o777).toString(8).padStart(3, '0');

function tryAccountHome(cabinetHome, lookup = () => userInfo().homedir) {
  if (cabinetHome !== undefined) return { ok: true, home: cabinetHome };
  let home;
  try { home = lookup(); } catch { home = ''; }
  if (typeof home !== 'string' || !home) {
    return {
      ok: false,
      error: failure('no_account_home', 'This user account has no entry in the system, so the home folder for Rooms tie records is not known.'),
    };
  }
  return { ok: true, home };
}

function requireAccountHome(cabinetHome, lookup) {
  const res = tryAccountHome(cabinetHome, lookup);
  if (!res.ok) throw res.error;
  return res.home;
}

function fsyncDir(directory) {
  if (process.platform === 'win32') return;
  const fd = fs.openSync(directory, fs.constants.O_RDONLY);
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function writeAndFsyncExclusive(filename, bytes) {
  const fd = fs.openSync(filename, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
  try {
    for (let offset = 0; offset < bytes.length;) offset += fs.writeSync(fd, bytes, offset);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function unlinkIgnoreMissing(filename) {
  try { fs.unlinkSync(filename); } catch (error) { if (error.code !== 'ENOENT') throw error; }
}

/** Checks a single directory against the safe-folder rules without creating or changing anything. */
function inspectFolder(dir, { exact700 = true } = {}) {
  let info;
  try { info = fs.lstatSync(dir); }
  catch (error) {
    if (error.code === 'ENOENT') return { status: 'missing', path: dir, isDir: false };
    return { status: 'unsafe', path: dir, isDir: false, reason: `cannot be inspected (${error.code})`, advice: `Check permissions on ${shellQuote(dir)}` };
  }
  if (!info.isDirectory()) {
    return {
      status: 'unsafe',
      path: dir,
      isDir: false,
      reason: info.isSymbolicLink() ? 'is a link, not a directory' : 'is not a directory',
      advice: `Replace ${shellQuote(dir)} with a real directory owned by your account with mode ${exact700 ? '700' : '700 or 755'}`,
    };
  }
  if (info.uid !== process.getuid()) {
    return { status: 'unsafe', path: dir, isDir: true, reason: 'belongs to another user', advice: `Make ${shellQuote(dir)} owned by your account` };
  }
  if (exact700) {
    if ((info.mode & 0o777) !== 0o700) {
      return { status: 'unsafe', path: dir, isDir: true, reason: `has mode ${octal(info.mode)}, must be 700`, command: `chmod 700 ${shellQuote(dir)}` };
    }
  } else if ((info.mode & 0o022) !== 0) {
    return { status: 'unsafe', path: dir, isDir: true, reason: `is writable by group or others (mode ${octal(info.mode)})`, command: `chmod go-w ${shellQuote(dir)}` };
  }
  return { status: 'ok', path: dir, isDir: true, info };
}

/**
 * Checks whether `<records>/ties` exists for R1.3 without rejecting `~/.8hats-packages` when `<records>` or `ties` is absent.
 * Never calls `realpathSync` on the account home so a linked home folder is reported by `checkHome` in R1.4.
 * Only `ENOENT` means "no list file", as does `ENOTDIR` when the account home or something above it is not a folder;
 * `ENOTDIR` is a fault only when `.8hats-packages` or `paseo-rooms-records` itself is not a folder.
 * `<records>/tmp` is not on the way to the list file and is not checked here.
 */
function inspectRecordsPresence(homeRaw) {
  const pkg = packagesDir(homeRaw), rec = recordsDir(homeRaw), ties = tiesDir(homeRaw);
  try {
    fs.lstatSync(ties);
  } catch (error) {
    if (error.code === 'ENOENT') {
      return { exists: false, unsafe: [] };
    }
    if (error.code === 'ENOTDIR') {
      const faults = [];
      let pkgInfo;
      try { pkgInfo = fs.lstatSync(pkg); } catch { pkgInfo = null; }
      if (!pkgInfo) return { exists: false, unsafe: [] };
      if (!pkgInfo.isDirectory()) {
        faults.push(inspectFolder(pkg, { exact700: false }));
      } else {
        const pkgCheck = inspectFolder(pkg, { exact700: false });
        if (pkgCheck.status === 'unsafe') faults.push(pkgCheck);
        let recInfo;
        try { recInfo = fs.lstatSync(rec); } catch { recInfo = null; }
        if (!recInfo) return { exists: false, unsafe: [] };
        if (!recInfo.isDirectory()) faults.push(inspectFolder(rec, { exact700: true }));
      }
      if (faults.length === 0) return { exists: false, unsafe: [] };
      return { exists: true, unsafe: faults };
    }
    const faults = [];
    const pkgCheck = inspectFolder(pkg, { exact700: false });
    if (pkgCheck.status === 'unsafe') faults.push(pkgCheck);
    if (pkgCheck.isDir) {
      const recCheck = inspectFolder(rec, { exact700: true });
      if (recCheck.status === 'unsafe') faults.push(recCheck);
    }
    if (faults.length === 0) {
      faults.push({ status: 'unsafe', path: ties, reason: `cannot be inspected (${error.code})`, advice: `Check permissions on ${shellQuote(ties)}` });
    }
    return { exists: true, unsafe: faults };
  }
  // `ties` exists: every folder on the way (`pkg`, `rec`, `ties`) must be safe.
  const unsafe = [];
  for (const check of [
    inspectFolder(pkg, { exact700: false }),
    inspectFolder(rec, { exact700: true }),
    inspectFolder(ties, { exact700: true }),
  ]) {
    if (check.status !== 'ok') unsafe.push(check);
  }
  return { exists: true, unsafe };
}

/** Checks safety of all existing records folders (`pkg`, `rec`, `ties`, `tmp`). */
function checkExistingRecordsFolders(home) {
  const faults = [];
  const pkg = inspectFolder(packagesDir(home), { exact700: false });
  if (pkg.status === 'unsafe') faults.push(pkg);
  if (pkg.isDir) {
    const rec = inspectFolder(recordsDir(home), { exact700: true });
    if (rec.status === 'unsafe') faults.push(rec);
    if (rec.isDir) {
      const ties = inspectFolder(tiesDir(home), { exact700: true });
      if (ties.status === 'unsafe') faults.push(ties);
      const tmp = inspectFolder(recordsTmpDir(home), { exact700: true });
      if (tmp.status === 'unsafe') faults.push(tmp);
    }
  }
  return faults;
}

/** Finds a `.tie-<random>.tmp` file in `dir` that is a hard link to the same inode as `info`. */
function findMarkForInode(dir, info) {
  let names;
  try { names = fs.readdirSync(dir); } catch { return null; }
  for (const name of names) {
    if (!MARK_RE.test(name)) continue;
    let stat;
    try { stat = fs.lstatSync(path.join(dir, name)); } catch { continue; }
    if (stat.isFile() && stat.dev === info.dev && stat.ino === info.ino) return name;
  }
  return null;
}

/**
 * Inspects a tie or list file safely. Never reads file content if the file or parent is unsafe.
 * Only `ENOENT` counts as `missing`; every other error is `unsafe` or `damaged`.
 */
export function inspectRecordFile(file, { allowMark = false, checkParent = true, io = fs, zeroLinkBudget } = {}) {
  const budget = zeroLinkBudget ?? createZeroLinkBudget();
  const dir = path.dirname(file);

  for (let attempt = 1; ; attempt++) {
    if (checkParent) {
      let parent;
      try { parent = io.lstatSync(dir); }
      catch (error) {
        if (error.code === 'ENOENT') return { status: 'missing', path: file };
        return { status: 'unsafe', path: dir, reason: `cannot be inspected (${error.code})`, advice: `Check permissions on ${shellQuote(dir)}` };
      }
      if (!parent.isDirectory() || parent.uid !== process.getuid() || (parent.mode & 0o077)) {
        const reason = !parent.isDirectory()
          ? (parent.isSymbolicLink() ? 'is a link, not a directory' : 'is not a directory')
          : parent.uid !== process.getuid() ? 'belongs to another user' : `has mode ${octal(parent.mode)}, must be 700`;
        if (parent.isDirectory() && parent.uid === process.getuid() && (parent.mode & 0o077)) {
          return { status: 'unsafe', path: dir, reason, command: `chmod 700 ${shellQuote(dir)}` };
        }
        return { status: 'unsafe', path: dir, reason, advice: `Fix folder ${shellQuote(dir)} so it is a private directory owned by your account` };
      }
      let realParent;
      try { realParent = io.realpathSync.native(dir); } catch { realParent = null; }
      if (realParent !== dir) {
        return { status: 'unsafe', path: dir, reason: 'lies behind a link', advice: `Use the real path ${shellQuote(realParent ?? dir)} without links` };
      }
    }

    let fd;
    try {
      fd = io.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    } catch (error) {
      if (error.code === 'ENOENT') return { status: 'missing', path: file };
      if (error.code === 'ELOOP') {
        return { status: 'unsafe', path: file, reason: 'is a link, not a regular file', advice: `Remove the link ${shellQuote(file)} or replace it with the regular file` };
      }
      // Check lstat for more helpful chmod advice without reading content.
      const stat = io.lstatSync(file, { throwIfNoEntry: false });
      if (stat?.isSymbolicLink()) {
        return { status: 'unsafe', path: file, reason: 'is a link, not a regular file', advice: `Remove the link ${shellQuote(file)} or replace it with the regular file` };
      }
      if (stat && !stat.isFile()) {
        return { status: 'unsafe', path: file, reason: 'is not a regular file', advice: `Remove ${shellQuote(file)} if it is not a regular file` };
      }
      return { status: 'unsafe', path: file, reason: `cannot be opened safely (${error.code})`, command: `chmod 600 ${shellQuote(file)}` };
    }

    let shouldWaitAndRetry = false;
    try {
      const info = io.fstatSync(fd);
      if (!info.isFile()) {
        return { status: 'unsafe', path: file, reason: 'is not a regular file', advice: `Remove ${shellQuote(file)} if it is not a regular file` };
      }
      if (info.uid !== process.getuid()) {
        return { status: 'unsafe', path: file, reason: 'belongs to another user', advice: `Make ${shellQuote(file)} owned by your account with mode 600` };
      }
      if ((info.mode & 0o077) !== 0) {
        return { status: 'unsafe', path: file, reason: `has mode ${octal(info.mode)}, must be 600`, command: `chmod 600 ${shellQuote(file)}` };
      }
      if (info.size > MAX_RECORD_BYTES) {
        return { status: 'unsafe', path: file, reason: 'is larger than 1 MiB', advice: `Check ${shellQuote(file)}; a tie record is smaller than 1 MiB` };
      }
      let hasMark = false, markName = null;
      if (info.nlink === 1) {
        hasMark = false;
      } else if (allowMark && info.nlink === 2) {
        markName = findMarkForInode(dir, info);
        if (!markName) {
          return { status: 'unsafe', path: file, reason: 'has another hard link that is not a tie mark', advice: `Remove the extra hard link to ${shellQuote(file)} so its link count is 1` };
        }
        hasMark = true;
      } else if (info.nlink === 0 && budget.canWait()) {
        shouldWaitAndRetry = true;
      } else {
        return { status: 'unsafe', path: file, reason: `has ${info.nlink} hard links, must be 1`, advice: `Remove extra hard links to ${shellQuote(file)} so its link count is 1` };
      }

      if (!shouldWaitAndRetry) {
        // Safe to read now.
        const raw = io.readFileSync(fd, 'utf8');
        let parsed;
        try { parsed = JSON.parse(raw); }
        catch { return { status: 'damaged', path: file, reason: 'is not valid JSON' }; }
        if (!isValidRecord(parsed)) {
          return { status: 'damaged', path: file, reason: 'is missing required tie record fields' };
        }
        return { status: 'ok', path: file, record: parsed, raw, hasMark, markName, stat: info };
      }
    } finally {
      io.closeSync(fd);
    }

    if (shouldWaitAndRetry) {
      budget.pause();
    }
  }
}

/** Reads every list file in `<records>/ties/` after verifying safe folders. */
export function readAllListFiles(home, { zeroLinkBudget, io = fs } = {}) {
  const budget = zeroLinkBudget ?? createZeroLinkBudget();
  const resolvedHome = path.resolve(home ?? userInfo().homedir);
  const folderFaults = checkExistingRecordsFolders(resolvedHome);
  const byPath = new Map();
  if (folderFaults.length > 0) {
    return { folderFaults, entries: [], fileFaults: [], byPath };
  }
  const ties = tiesDir(resolvedHome);
  if (!fs.lstatSync(ties, { throwIfNoEntry: false })) {
    return { folderFaults: [], entries: [], fileFaults: [], byPath };
  }
  let realTies;
  try { realTies = fs.realpathSync.native(ties); } catch { realTies = null; }
  if (realTies !== ties) {
    return {
      folderFaults: [{ status: 'unsafe', path: ties, reason: 'lies behind a link', advice: `Use the real path ${shellQuote(realTies ?? ties)} without links` }],
      entries: [],
      fileFaults: [],
      byPath,
    };
  }
  const names = fs.readdirSync(ties).sort();
  const entries = [], fileFaults = [];
  for (const name of names) {
    const full = path.join(ties, name);
    const inspected = inspectRecordFile(full, { allowMark: false, checkParent: false, io, zeroLinkBudget: budget });
    if (inspected.status === 'missing') continue;
    if (inspected.status === 'unsafe') {
      const item = { kind: 'unsafe', status: 'unsafe', path: full, name, reason: inspected.reason, ...(inspected.command ? { command: inspected.command } : { advice: inspected.advice }) };
      fileFaults.push(item);
      byPath.set(full, item);
    } else if (inspected.status === 'damaged') {
      const item = { kind: 'damaged', status: 'damaged', path: full, name, reason: inspected.reason };
      fileFaults.push(item);
      byPath.set(full, item);
    } else if (name !== storageHash(inspected.record.storage)) {
      const item = { kind: 'wrong_name', status: 'wrong_name', path: full, name, record: inspected.record, raw: inspected.raw, reason: 'file name is not the SHA-256 of its recorded storage path' };
      fileFaults.push(item);
      byPath.set(full, item);
    } else {
      const item = { status: 'ok', path: full, name, record: inspected.record, raw: inspected.raw };
      entries.push(item);
      byPath.set(full, item);
    }
  }
  return { folderFaults: [], entries, fileFaults, byPath };
}

/** Empty storage: missing, or holds nothing but empty prepareStorage folders and helper files. */
export function isEmptyStorage(root) {
  let info;
  try { info = fs.lstatSync(root); }
  catch (error) { if (error.code === 'ENOENT') return true; throw error; }
  if (!info.isDirectory()) return false;
  for (const name of fs.readdirSync(root)) {
    const full = path.join(root, name);
    const entry = fs.lstatSync(full);
    if (STORAGE_DIRS.includes(name)) {
      if (!entry.isDirectory()) return false;
      if (fs.readdirSync(full).length > 0) return false;
    } else if (MARK_RE.test(name) || OLD_TIE_RE.test(name)) {
      if (!entry.isFile()) return false;
    } else {
      return false;
    }
  }
  return true;
}

/**
 * Kept local instead of exporting from `storage.mjs` because `test/storage.test.mjs` pins the
 * SHA-256 of `storage.mjs` ("storage.mjs changes only on purpose").
 */
function refuseLinks(directory) {
  let part = path.parse(directory).root;
  for (const name of directory.slice(part.length).split(path.sep).filter(Boolean)) {
    part = path.join(part, name);
    const info = fs.lstatSync(part, { throwIfNoEntry: false });
    if (!info) return;
    if (!info.isDirectory()) throw failure('unsafe_storage_root', `${part} must be a directory, not a link. Set PASEO_ROOMS_HOME to a path without links.`);
  }
}

function refuseShared(directory) {
  const info = fs.lstatSync(directory, { throwIfNoEntry: false });
  if (!info || process.platform === 'win32') return;
  if (info.uid !== process.getuid()) throw failure('unsafe_storage_root', `${directory} belongs to another user.`);
  if (info.mode & 0o077) throw failure('unsafe_storage_root', `${directory} is open to other users. Run chmod 700 on it.`);
}

/** Read-only check matching `prepareStorage` + `socketFile` for R1.2. */
function checkStorageBasic(env) {
  if (env.PASEO_ROOMS_HOME !== undefined && !path.isAbsolute(env.PASEO_ROOMS_HOME)) {
    throw failure('invalid_folder_setting', `PASEO_ROOMS_HOME must be the absolute path of a folder, but it is "${env.PASEO_ROOMS_HOME}". Correct or remove it in the environment of the Paseo daemon, and restart the daemon.`);
  }
  const root = path.resolve(storageRoot({ env }));
  socketFile(root);
  for (const dir of [root, path.join(root, 'runtime')]) {
    refuseLinks(dir);
    refuseShared(dir);
  }
  return root;
}

/** R1.4 checks: guard A, home folder, settings, folders above storage. */
function checkCabinetPrerequisites(root, env, cabinetHome) {
  if (env.AC_COWORK_URL && ![usualServer, usualServer + '/'].includes(env.AC_COWORK_URL)) {
    throw failure(
      'central_origin_mismatch',
      `Remove AC_COWORK_URL from the environment Paseo is started with, then start Paseo again. It names another room server, and a storage with guards, which includes every new storage, works only with ${usualServer}. Nothing was changed.`,
    );
  }
  checkHome(cabinetHome);
  const normEnv = cabinetSettings(env);
  checkRuntime(root);
  return { env: normEnv, home: path.resolve(cabinetHome ?? userInfo().homedir) };
}

function tryCurrentRecord(root, env, share) {
  try { return { ok: true, record: currentRecord(root, env, share) }; }
  catch (error) { return { ok: false, error }; }
}

function describeReadable(filePath, record) {
  return `${filePath} (records Paseo home ${record.daemon_home}, storage ${record.storage})`;
}

/** Computes the R4 error code following the exact precedence in SPEC-TIE.md. */
function pickR4Code({ tieInfo, ownListInfo, allLists, ownerClash, shareOverlap }) {
  if (allLists.folderFaults.length > 0) return 'unsafe_daemon_record';
  if (tieInfo.status === 'missing' || tieInfo.status === 'unsafe' || tieInfo.status === 'damaged') return 'unsafe_daemon_record';
  if (ownListInfo.status === 'missing' || ownListInfo.status === 'unsafe' || ownListInfo.status === 'damaged' || ownListInfo.status === 'wrong_name') return 'unsafe_daemon_record';
  if (allLists.fileFaults.length > 0) return 'unsafe_daemon_record';
  if (ownerClash) return 'storage_owner_mismatch';
  // Check if tie/ownList/actual differ (home, server_id, storage, share_folder)
  if (tieInfo.status === 'ok' && ownListInfo.status === 'ok' && tieInfo.raw !== ownListInfo.raw) return 'storage_owner_mismatch';
  if (shareOverlap) return 'share_folder_refused';
  return 'storage_owner_mismatch';
}

function sameTargetPath(recordedPath, currentPath) {
  if (!recordedPath || !currentPath) return false;
  if (recordedPath === currentPath) return true;
  if (!pathExists(recordedPath)) return false;
  try {
    return destination(recordedPath) === destination(currentPath);
  } catch {
    return false;
  }
}

function isLivingForeignHome(record, currentHome) {
  return Boolean(record && record.daemon_home !== currentHome && pathExists(record.daemon_home) && !sameTargetPath(record.daemon_home, currentHome));
}

function isLivingForeignStorage(record, root) {
  return Boolean(record && record.storage !== root && pathExists(record.storage) && !sameTargetPath(record.storage, root));
}

function afterTieRemovalSteps() {
  return [
    'Then look at "paseo plugin ls". If it lists paseo-rooms, run:',
    'paseo plugin reload paseo-rooms',
    'If it does not list paseo-rooms, run the same install command again instead. An install that ends with this message leaves the plugin out.',
    'When Rooms runs again, switch the guards on:',
    'rooms protect',
    'If it says that the guards are already on, nothing is left to do. Otherwise it prints the last step.',
  ];
}

/** Formats the R4 message and picks the exact error code. Never reads or repeats unsafe file content. */
export function formatWrongTieError({
  root,
  home,
  currentHome,
  currentServerId,
  actual,
  tieInfo,
  ownListInfo,
  allLists,
  ownerClash = null,
  shareOverlap = null,
  forTieStep = false,
}) {
  const code = forTieStep
    ? (allLists.folderFaults.length > 0 || allLists.fileFaults.length > 0 || tieInfo.status === 'unsafe' || ownListInfo.status === 'unsafe'
        ? 'unsafe_daemon_record'
        : ownerClash ? 'storage_owner_mismatch'
        : shareOverlap ? 'share_folder_refused'
        : 'storage_owner_mismatch')
    : pickR4Code({ tieInfo, ownListInfo, allLists, ownerClash, shareOverlap });

  const ownListPath = listFile(home, root);
  const header = `Storage tie problem for storage ${root} (this Paseo home: ${currentHome ?? 'unknown'}).`;

  // Point 1: any unsafe file or folder (never read or repeat its content).
  const unsafeItems = [
    ...allLists.folderFaults,
    ...(tieInfo.status === 'unsafe' ? [tieInfo] : []),
    ...(ownListInfo.status === 'unsafe' && !allLists.fileFaults.some(f => f.path === ownListInfo.path) ? [ownListInfo] : []),
    ...allLists.fileFaults.filter(f => f.kind === 'unsafe'),
  ];
  if (unsafeItems.length > 0) {
    const details = unsafeItems.flatMap(item => item.command
      ? [`${item.path}: ${item.reason}. Fix:`, item.command]
      : [`${item.path}: ${item.reason}. Fix: ${item.advice}.`]);
    return failure('unsafe_daemon_record', [header, ...details].join('\n'));
  }

  // Point 2: a readable half of this storage names an existing Paseo home != this one, or an existing storage != this one.
  const readableHalves = [tieInfo, ownListInfo].filter(h => h.record);
  const foreignHalf = readableHalves.find(h => isLivingForeignHome(h.record, currentHome) || isLivingForeignStorage(h.record, root));
  if (foreignHalf) {
    const wrongFiles = [];
    if (tieInfo.status !== 'missing') {
      wrongFiles.push(tieInfo.record ? describeReadable(tieInfo.path, tieInfo.record) : `${tieInfo.path} (${tieInfo.reason})`);
    } else {
      wrongFiles.push(`${tieInfo.path} (missing)`);
    }
    if (ownListInfo.status !== 'missing') {
      wrongFiles.push(ownListInfo.record ? describeReadable(ownListInfo.path, ownListInfo.record) : `${ownListInfo.path} (${ownListInfo.reason})`);
    } else {
      wrongFiles.push(`${ownListInfo.path} (missing)`);
    }
    const reason = isLivingForeignHome(foreignHalf.record, currentHome)
      ? `This storage belongs to another Paseo (${foreignHalf.record.daemon_home}).`
      : `This storage is a copy of another existing storage (${foreignHalf.record.storage}).`;
    return failure(code, [
      header,
      `Files: ${wrongFiles.join('; ')}.`,
      `${reason} Give this Paseo a storage folder of its own with PASEO_ROOMS_HOME and restart it.`,
    ].join('\n'));
  }

  // Point 3: E refuses, or another storage's list file is unreadable (damaged) or under a wrong name.
  const otherFileFaults = allLists.fileFaults.filter(f => f.path !== ownListPath);
  if (otherFileFaults.length > 0 || ownerClash || shareOverlap) {
    const lines = [header];
    const mvTargets = [];

    if (otherFileFaults.length > 0) {
      for (const fault of otherFileFaults) {
        if (fault.record) {
          lines.push(`List file ${describeReadable(fault.path, fault.record)} is invalid: ${fault.reason}.`);
          // Offer mv only if it does NOT name another existing Paseo home.
          if (!isLivingForeignHome(fault.record, currentHome)) mvTargets.push(fault.path);
        } else {
          lines.push(`List file ${fault.path} cannot be read: ${fault.reason}.`);
          mvTargets.push(fault.path);
        }
      }
      lines.push('Choose another share folder or storage.');
    } else if (ownerClash) {
      const offending = [ownerClash.entry, ownerClash.other].find(e => e.path && e.path !== ownListPath)
        ?? [ownerClash.entry, ownerClash.other].find(e => e.path)
        ?? ownerClash.entry;
      const targetFile = offending.path;
      const targetRecord = offending.record;
      const what = ownerClash.field === 'daemon_home'
        ? `Paseo home ${targetRecord.daemon_home} is recorded with another server ID (${targetRecord.server_id})`
        : ownerClash.field === 'server_id'
          ? `server ID ${targetRecord.server_id} is already recorded for Paseo home ${targetRecord.daemon_home}`
          : `storage ${targetRecord.storage} is already recorded for Paseo home ${targetRecord.daemon_home}`;
      lines.push(`List file ${targetFile ? describeReadable(targetFile, targetRecord) : `${targetRecord.storage}`} clashes: ${what}.`);
      lines.push('Choose another share folder or storage.');
      if (targetFile) {
        const canOfferMv = !pathExists(targetRecord.daemon_home) ||
          (sameTargetPath(targetRecord.daemon_home, currentHome) && targetRecord.server_id !== currentServerId);
        if (canOfferMv) mvTargets.push(targetFile);
      }
    } else if (shareOverlap) {
      const offending = shareOverlap.candidates.find(e => e.path && e.path !== ownListPath)
        ?? shareOverlap.candidates.find(e => e.path)
        ?? shareOverlap.entry;
      const targetFile = offending.path;
      const targetRecord = offending.record;
      lines.push(`Share folder ${shareOverlap.sharePath} overlaps Rooms storage ${shareOverlap.storagePath}${targetFile ? ` recorded in ${describeReadable(targetFile, targetRecord)}` : ''}.`);
      lines.push('Choose another share folder or storage.');
      if (targetFile && targetFile !== ownListPath) {
        const canOfferMv = !pathExists(targetRecord.daemon_home) ||
          (sameTargetPath(targetRecord.daemon_home, currentHome) && targetRecord.server_id !== currentServerId);
        if (canOfferMv) mvTargets.push(targetFile);
      } else if (targetFile && !pathExists(targetRecord.daemon_home)) {
        mvTargets.push(targetFile);
      }
    }

    if (mvTargets.length > 0) {
      lines.push(mvTargets.length === 1
        ? 'Only if nobody uses that storage any more, put that list file aside:'
        : 'Only if nobody uses those storages any more, put those list files aside:');
      for (const file of mvTargets) {
        const dest = path.join(recordsDir(home), `old-tie-${randomTag()}.json`);
        lines.push(`mv -n ${shellQuote(file)} ${shellQuote(dest)}`);
      }
    }
    return failure(code, lines.join('\n'));
  }

  // Point 4: everything else (moved/reinstalled Paseo, changed share folder, one half missing/damaged, tie & list differ).
  const diffs = [];
  const wrongFiles = [];
  let shareChanged = false;
  let missingHome = null;

  const inspectHalf = (label, info) => {
    if (info.status === 'missing') {
      wrongFiles.push(`${info.path} (missing)`);
      diffs.push(`${label} is missing`);
    } else if (info.status === 'damaged') {
      wrongFiles.push(`${info.path} (${info.reason})`);
      diffs.push(`${label} is damaged (${info.reason})`);
    } else if (info.record) {
      wrongFiles.push(describeReadable(info.path, info.record));
      if (!pathExists(info.record.daemon_home) && !missingHome) missingHome = info.record.daemon_home;
      if (actual) {
        if (info.record.daemon_home !== actual.daemon_home) diffs.push(`recorded Paseo home ${info.record.daemon_home} differs from ${actual.daemon_home}`);
        if (info.record.server_id !== actual.server_id) diffs.push(`recorded server ID ${info.record.server_id} differs from ${actual.server_id}`);
        if (info.record.storage !== actual.storage) diffs.push(`recorded storage ${info.record.storage} differs from ${actual.storage}`);
        if (info.record.share_folder !== actual.share_folder) {
          shareChanged = true;
          diffs.push(`recorded share folder ${info.record.share_folder} differs from ${actual.share_folder}`);
        }
      }
    }
  };
  inspectHalf('tie file', tieInfo);
  inspectHalf('list file', ownListInfo);
  if (tieInfo.status === 'ok' && ownListInfo.status === 'ok' && tieInfo.raw !== ownListInfo.raw) {
    diffs.push('tie file and list file do not match');
  }

  const lines = [header, `Files: ${wrongFiles.join('; ')}.`];
  if (diffs.length > 0) lines.push(`Difference: ${[...new Set(diffs)].join('; ')}.`);
  if (shareChanged) lines.push('Set the old share folder back if it was changed by mistake.');

  const warning = missingHome
    ? `Do this only if no other Paseo uses this storage; the Paseo home ${missingHome} was not found, and a disk that is not connected looks the same.`
    : 'Do this only if no other Paseo uses this storage.';
  lines.push(`Otherwise put the tie aside. ${warning}`);

  const tag = randomTag();
  if (fs.lstatSync(tieInfo.path, { throwIfNoEntry: false })) {
    lines.push(`mv -n ${shellQuote(tieInfo.path)} ${shellQuote(path.join(root, `old-tie-${tag}.json`))}`);
  }
  if (fs.lstatSync(ownListPath, { throwIfNoEntry: false })) {
    lines.push(`mv -n ${shellQuote(ownListPath)} ${shellQuote(path.join(recordsDir(home), `old-tie-${tag}.json`))}`);
  }
  lines.push(...afterTieRemovalSteps());

  return failure(code, lines.join('\n'));
}

/** R4-style message for a missing legacy registered share folder in `checkSend` (never mentions `paseo-rooms.py` or `AC_COWORK_SHARE_DIR`). */
export function formatMissingLegacyShareError(root, home, daemon, folder) {
  const tag = randomTag();
  const lines = [
    `The registered share folder ${folder} is missing. Storage ${root} (Paseo home ${daemon.daemon_home}).`,
    'Make that share folder again, or put the tie aside and choose a share folder anew. Do this only if no other Paseo uses this storage.',
  ];
  if (fs.lstatSync(tieFile(root), { throwIfNoEntry: false })) {
    lines.push(`mv -n ${shellQuote(tieFile(root))} ${shellQuote(path.join(root, `old-tie-${tag}.json`))}`);
  }
  const ownListPath = listFile(home, root);
  if (fs.lstatSync(ownListPath, { throwIfNoEntry: false })) {
    lines.push(`mv -n ${shellQuote(ownListPath)} ${shellQuote(path.join(recordsDir(home), `old-tie-${tag}.json`))}`);
  }
  lines.push(...afterTieRemovalSteps());
  return lines.join('\n');
}

/**
 * R1: read-only inspection of storage tie state.
 * Returns `{ state: 'unsupported' | 'new' | 'unfinished' | 'untied' | 'tied', reason, ... }`
 * or throws an error with the R4 message (or R1.2 / R1.4 refusal).
 */
export function inspectStorageTie({ env = process.env, cabinetHome, platform = process.platform, accountHome, zeroLinkBudget, zeroLinkBudgetOptions, io = fs } = {}) {
  const budget = zeroLinkBudget ?? createZeroLinkBudget(zeroLinkBudgetOptions);
  // R1.1
  if (platform !== 'linux') {
    return { state: 'unsupported', reason: 'not_linux' };
  }

  // R1.2 (read-only storage/runtime/socket check)
  const root = checkStorageBasic(env);

  // R1.3 (neither tie nor list file exists -> new if empty, else untied without running R1.4)
  const tiePath = tieFile(root);
  let tieExists;
  try {
    fs.lstatSync(tiePath);
    tieExists = true;
  } catch (error) {
    tieExists = error.code !== 'ENOENT';
  }

  const homeLookup = tryAccountHome(cabinetHome, accountHome);
  if (!homeLookup.ok) {
    if (!tieExists && !isEmptyStorage(root)) {
      return { state: 'untied', reason: 'no_tie', root };
    }
    throw homeLookup.error;
  }
  const homeRaw = homeLookup.home;
  const presence = inspectRecordsPresence(homeRaw);
  let listExists = false;
  let recordsFolderFault = false;
  if (presence.exists) {
    if (presence.unsafe.length > 0) {
      recordsFolderFault = true;
    } else {
      try {
        fs.lstatSync(listFile(homeRaw, root));
        listExists = true;
      } catch (error) {
        listExists = error.code !== 'ENOENT';
      }
    }
  }

  if (!tieExists && !listExists && !recordsFolderFault) {
    if (!isEmptyStorage(root)) {
      return { state: 'untied', reason: 'no_tie', root };
    }
    const { env: normEnv, home } = checkCabinetPrerequisites(root, env, homeRaw);
    return { state: 'new', reason: 'empty_storage', root, env: normEnv, home };
  }

  // R1.4 (settings, home folder, folders above storage, guard A)
  const { env: normEnv, home } = checkCabinetPrerequisites(root, env, homeRaw);

  // Read tie, records folders, own list file, and all list files.
  const tieInfo = inspectRecordFile(tiePath, { allowMark: true, checkParent: true, io, zeroLinkBudget: budget });
  const allLists = readAllListFiles(home, { zeroLinkBudget: budget, io });
  const ownListPath = listFile(home, root);
  const ownListInfo = allLists.byPath.get(ownListPath) ?? { status: 'missing', path: ownListPath };

  // Compute current Paseo identity (for R1.5, R1.6, R1.7, and R4 reporting).
  const registeredShare = tieInfo.status === 'ok' ? tieInfo.record.share_folder : undefined;
  const shareWithReg = shareFolder(normEnv, { home, registered: registeredShare });
  const actualWithReg = tryCurrentRecord(root, normEnv, shareWithReg);

  // R1.5: tying not ended (tie has mark, matches this Paseo, list file missing or equal, records folders safe).
  if (
    allLists.folderFaults.length === 0 &&
    tieInfo.status === 'ok' &&
    tieInfo.hasMark &&
    actualWithReg.ok &&
    matchesRecord(tieInfo.record, actualWithReg.record) &&
    (ownListInfo.status === 'missing' || (ownListInfo.status === 'ok' && ownListInfo.raw === tieInfo.raw))
  ) {
    return {
      state: 'unfinished',
      reason: 'tie_marked',
      root,
      env: normEnv,
      home,
      daemon: actualWithReg.record,
      share: shareWithReg,
      tie: tieInfo,
      ownList: ownListInfo,
    };
  }

  // R1.6: storage was deleted (no tie, empty storage, readable own list file naming this Paseo home, server id, and storage).
  if (
    allLists.folderFaults.length === 0 &&
    tieInfo.status === 'missing' &&
    isEmptyStorage(root) &&
    ownListInfo.status === 'ok'
  ) {
    const freshShare = shareFolder(normEnv, { home });
    const actualFresh = tryCurrentRecord(root, normEnv, freshShare);
    if (actualFresh.ok && sameOwner(ownListInfo.record, actualFresh.record)) {
      return {
        state: 'new',
        reason: 'storage_deleted',
        root,
        env: normEnv,
        home,
        daemon: actualFresh.record,
        share: freshShare,
      };
    }
  }

  // R1.7 & R1.8: verify tie, list file, owner, and Guard E; otherwise refuse with R4.
  const verified = verifyOrRefuseTied({
    root,
    home,
    env: normEnv,
    tieInfo,
    allLists,
    ownListInfo,
    share: shareWithReg,
    actualRes: actualWithReg,
    zeroLinkBudget: budget,
    io,
  });
  return { state: 'tied', reason: 'verified', root, env: normEnv, home, ...verified };
}

/**
 * Reads tie and all list files (when not already provided), checks Guard E, compares tie/list/actual,
 * and returns `{ daemon, share, folders }` or throws the exact R4 refusal (or `actualRes.error`).
 */
function verifyOrRefuseTied({
  root,
  home,
  env,
  tieInfo = null,
  allLists = null,
  ownListInfo = null,
  share = null,
  actualRes = null,
  expectedRaw = null,
  beforeRefuse = null,
  forTieStep = false,
  zeroLinkBudget = null,
  io = fs,
}) {
  const budget = zeroLinkBudget ?? createZeroLinkBudget();
  const ownListPath = listFile(home, root);
  const resolvedLists = allLists ?? readAllListFiles(home, { zeroLinkBudget: budget, io });
  const resolvedOwnList = ownListInfo ?? resolvedLists.byPath.get(ownListPath) ?? { status: 'missing', path: ownListPath };
  const resolvedTie = tieInfo ?? (expectedRaw === null ? inspectRecordFile(tieFile(root), { allowMark: true, checkParent: true, io, zeroLinkBudget: budget }) : null);
  const registeredShare = resolvedTie?.status === 'ok' ? resolvedTie.record.share_folder : undefined;
  const resolvedShare = share ?? shareFolder(env, { home, registered: registeredShare });
  const resolvedActual = actualRes ?? tryCurrentRecord(root, env, resolvedShare);
  const currentHome = resolvedActual.ok ? resolvedActual.record.daemon_home : (env.PASEO_HOME ?? null);
  const currentServerId = resolvedActual.ok ? resolvedActual.record.server_id : null;

  let ownerClash = null;
  let shareOverlap = null;
  let folders = null;
  if (resolvedLists.folderFaults.length === 0 && resolvedLists.fileFaults.length === 0) {
    ownerClash = findOwnerClash(resolvedLists.entries);
    if (!ownerClash) {
      const shareCheck = findShareOverlap(resolvedLists.entries);
      if (!shareCheck.ok) shareOverlap = shareCheck;
      else folders = shareCheck.folders;
    }
  }

  const listClean = resolvedLists.folderFaults.length === 0 && resolvedLists.fileFaults.length === 0 && !ownerClash && !shareOverlap;
  const matched = expectedRaw !== null
    ? (listClean && resolvedOwnList.status === 'ok' && resolvedOwnList.raw === expectedRaw)
    : (
        listClean &&
        resolvedTie.status === 'ok' &&
        resolvedOwnList.status === 'ok' &&
        resolvedTie.raw === resolvedOwnList.raw &&
        resolvedActual.ok &&
        matchesRecord(resolvedTie.record, resolvedActual.record)
      );

  if (matched) {
    return { daemon: resolvedActual.record, share: resolvedShare, folders };
  }

  if (
    expectedRaw === null &&
    resolvedLists.folderFaults.length === 0 &&
    resolvedLists.fileFaults.length === 0 &&
    resolvedTie.status === 'ok' &&
    resolvedOwnList.status === 'ok' &&
    !resolvedActual.ok
  ) {
    throw resolvedActual.error;
  }

  const refusalTie = resolvedTie ?? inspectRecordFile(tieFile(root), { allowMark: true, checkParent: true, io, zeroLinkBudget: budget });
  beforeRefuse?.();
  throw formatWrongTieError({
    root,
    home,
    currentHome,
    currentServerId,
    actual: resolvedActual.ok ? resolvedActual.record : null,
    tieInfo: refusalTie,
    ownListInfo: resolvedOwnList,
    allLists: resolvedLists,
    ownerClash,
    shareOverlap,
    forTieStep,
  });
}

/** Verifies an already-tied storage (used by `checkDaemonStorage` / `checkSend`). */
export function verifyTiedStorage(root, env, home, { zeroLinkBudget, zeroLinkBudgetOptions, io = fs } = {}) {
  checkRuntime(root);
  const budget = zeroLinkBudget ?? createZeroLinkBudget(zeroLinkBudgetOptions);
  return verifyOrRefuseTied({ root, home: path.resolve(home ?? userInfo().homedir), env, zeroLinkBudget: budget, io });
}

/** Creates missing records folders (`0o700`) and verifies every folder is safe. Returns array of faults (empty if OK). */
function ensureSafeRecordsFolders(home) {
  const specs = [
    { dir: packagesDir(home), exact700: false },
    { dir: recordsDir(home), exact700: true },
    { dir: tiesDir(home), exact700: true },
    { dir: recordsTmpDir(home), exact700: true },
  ];
  for (const { dir, exact700 } of specs) {
    let check = inspectFolder(dir, { exact700 });
    if (check.status === 'missing') {
      try { fs.mkdirSync(dir, { mode: 0o700 }); }
      catch (error) { if (error.code !== 'EEXIST') return [{ status: 'unsafe', path: dir, reason: `could not be created (${error.code})`, advice: `Check permissions on ${shellQuote(path.dirname(dir))}` }]; }
      fsyncDir(path.dirname(dir));
      check = inspectFolder(dir, { exact700 });
    }
    if (check.status !== 'ok') return [check];
  }
  return [];
}

/** Checks if `daemon.json` still points to the same inode as `markStat` with `nlink === 2` (mark still attached). */
function tieStillHasMark(root, markStat) {
  const tieStat = fs.lstatSync(tieFile(root), { throwIfNoEntry: false });
  if (!tieStat || !tieStat.isFile()) return false;
  return tieStat.dev === markStat.dev && tieStat.ino === markStat.ino && tieStat.nlink === 2;
}

/** Reads `file` safely only if it is a private regular file owned by this user with `nlink === 1`; returns Buffer or null. */
function readExactOwnListBytes(file) {
  let fd;
  try { fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK); }
  catch { return null; }
  try {
    const info = fs.fstatSync(fd);
    if (!info.isFile() || info.uid !== process.getuid() || (info.mode & 0o077) || info.nlink !== 1 || info.size > MAX_RECORD_BYTES) return null;
    return fs.readFileSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * R2: ties a new storage at start, finishes an unfinished tie (`resume: true`), or ties an untied storage (`rooms protect`).
 * Writes files completely with `fsync` before naming them.
 */
export function tieStorage({
  env = process.env,
  cabinetHome,
  resume = false,
  existingTie = null,
  daemon: resumedDaemon = null,
  share: resumedShare = null,
  platform = process.platform,
  accountHome,
  afterStep,
  beforeListWrite,
  zeroLinkBudget,
  zeroLinkBudgetOptions,
  io = fs,
} = {}) {
  if (platform !== 'linux') {
    throw failure('unsupported_platform', 'Guards work only on Linux.');
  }

  const budget = zeroLinkBudget ?? createZeroLinkBudget(zeroLinkBudgetOptions);
  const homeRaw = requireAccountHome(cabinetHome, accountHome);
  let root, normEnv, home, actual, share, bytes, markPath, markStat;

  if (!resume) {
    // Step 1: R1.2 + R1.4 + E with this record in place of the list file of this storage. Write NOTHING on refusal.
    root = checkStorageBasic(env);
    ({ env: normEnv, home } = checkCabinetPrerequisites(root, env, homeRaw));
    share = shareFolder(normEnv, { home });
    actual = currentRecord(root, normEnv, share);

    const allLists = readAllListFiles(home, { zeroLinkBudget: budget, io });
    const ownListPath = listFile(home, root);
    const ownListInfo = allLists.byPath.get(ownListPath) ?? { status: 'missing', path: ownListPath };
    const tieInfo = { status: 'missing', path: tieFile(root) };

    if (allLists.folderFaults.length > 0 || allLists.fileFaults.length > 0) {
      throw formatWrongTieError({ root, home, currentHome: actual.daemon_home, currentServerId: actual.server_id, actual, tieInfo, ownListInfo, allLists, forTieStep: true });
    }
    const proposedEntries = [...allLists.entries.filter(e => e.record.storage !== root), { path: null, name: null, record: actual, isProposed: true }];
    const ownerClash = findOwnerClash(proposedEntries);
    if (ownerClash) {
      throw formatWrongTieError({ root, home, currentHome: actual.daemon_home, currentServerId: actual.server_id, actual, tieInfo, ownListInfo, allLists, ownerClash, forTieStep: true });
    }
    const shareCheck = findShareOverlap(proposedEntries);
    if (!shareCheck.ok) {
      throw formatWrongTieError({ root, home, currentHome: actual.daemon_home, currentServerId: actual.server_id, actual, tieInfo, ownListInfo, allLists, shareOverlap: shareCheck, forTieStep: true });
    }

    afterStep?.(1, { root, home, daemon: actual, share });

    // Step 2: prepareStorage, write `.tie-<rand>.tmp` + fsync, `link` to `daemon.json`, fsync dir.
    prepareStorage(root);
    bytes = Buffer.from(formatRecord(actual), 'utf8');
    markPath = path.join(root, `.tie-${randomTag()}.tmp`);
    writeAndFsyncExclusive(markPath, bytes);
    markStat = fs.lstatSync(markPath);
    try {
      fs.linkSync(markPath, tieFile(root));
    } catch (linkError) {
      // Delete ONLY own temporary mark; leave any other `.tie-*.tmp` untouched.
      unlinkIgnoreMissing(markPath);
      const winningTie = inspectRecordFile(tieFile(root), { allowMark: true, checkParent: true, io, zeroLinkBudget: budget });
      if (winningTie.status === 'ok' && sameOwner(winningTie.record, actual)) {
        throw failure(
          'storage_owner_mismatch',
          `Another start of this Paseo is tying this storage (${root}, Paseo home ${actual.daemon_home}); start again.`,
        );
      }
      const latestLists = readAllListFiles(home, { zeroLinkBudget: budget, io });
      const latestOwn = latestLists.byPath.get(ownListPath) ?? { status: 'missing', path: ownListPath };
      if (winningTie.status !== 'missing') {
        throw formatWrongTieError({
          root,
          home,
          currentHome: actual.daemon_home,
          currentServerId: actual.server_id,
          actual,
          tieInfo: winningTie,
          ownListInfo: latestOwn,
          allLists: latestLists,
          forTieStep: true,
        });
      }
      throw failure('unsafe_daemon_record', `Could not create tie file ${tieFile(root)} (${linkError.code}).`);
    }
    fsyncDir(root);
    afterStep?.(2, { root, home, daemon: actual, share, markPath });
  } else {
    // R1.5 resume at step 3.
    root = checkStorageBasic(env);
    ({ env: normEnv, home } = checkCabinetPrerequisites(root, env, homeRaw));
    share = resumedShare ?? shareFolder(normEnv, { home, registered: existingTie?.record?.share_folder });
    actual = resumedDaemon ?? currentRecord(root, normEnv, share);
    bytes = Buffer.from(formatRecord(actual), 'utf8');
    markPath = path.join(root, existingTie.markName);
    markStat = existingTie.stat;
  }

  const ownListPath = listFile(home, root);

  /** Mark-guarded undo in strict R2.4 order: list file (if exact own bytes), daemon.json, own mark. */
  const undo = () => {
    if (!tieStillHasMark(root, markStat)) return;
    const disk = readExactOwnListBytes(ownListPath);
    if (disk !== null && Buffer.compare(disk, bytes) === 0) {
      unlinkIgnoreMissing(ownListPath);
      fsyncDir(tiesDir(home));
    }
    if (!tieStillHasMark(root, markStat)) return;
    unlinkIgnoreMissing(tieFile(root));
    unlinkIgnoreMissing(markPath);
    fsyncDir(root);
  };

  // Step 3: ensure safe records folders, inspect own list file first, write in `<records>/tmp/` + fsync + rename.
  const folderFaults = ensureSafeRecordsFolders(home);
  if (folderFaults.length > 0) {
    undo();
    const tieInfo = inspectRecordFile(tieFile(root), { allowMark: true, checkParent: true, io, zeroLinkBudget: budget });
    throw formatWrongTieError({
      root,
      home,
      currentHome: actual.daemon_home,
      currentServerId: actual.server_id,
      actual,
      tieInfo,
      ownListInfo: { status: 'missing', path: ownListPath },
      allLists: { folderFaults, entries: [], fileFaults: [], byPath: new Map() },
      forTieStep: true,
    });
  }

  const existingList = inspectRecordFile(ownListPath, { allowMark: false, checkParent: false, io, zeroLinkBudget: budget });
  const canWriteList = existingList.status === 'missing' ||
    (existingList.status === 'ok' && (existingList.raw === bytes.toString('utf8') || sameOwner(existingList.record, actual)));
  if (!canWriteList) {
    undo();
    const allLists = readAllListFiles(home, { zeroLinkBudget: budget, io });
    throw formatWrongTieError({
      root,
      home,
      currentHome: actual.daemon_home,
      currentServerId: actual.server_id,
      actual,
      tieInfo: { status: 'missing', path: tieFile(root) },
      ownListInfo: existingList,
      allLists,
      forTieStep: true,
    });
  }

  const tmpList = path.join(recordsTmpDir(home), `${storageHash(root)}-${randomTag()}.tmp`);
  try {
    beforeListWrite?.();
    writeAndFsyncExclusive(tmpList, bytes);
    fs.renameSync(tmpList, ownListPath);
    fsyncDir(tiesDir(home));
  } catch (writeError) {
    unlinkIgnoreMissing(tmpList);
    undo();
    throw writeError;
  }
  afterStep?.(3, { root, home, daemon: actual, share, markPath, listPath: ownListPath });

  // Step 4: re-check E once more; on refusal, mark-guarded undo and refuse.
  const { folders } = verifyOrRefuseTied({
    root,
    home,
    env: normEnv,
    share,
    actualRes: { ok: true, record: actual },
    expectedRaw: bytes.toString('utf8'),
    beforeRefuse: undo,
    forTieStep: true,
    zeroLinkBudget: budget,
    io,
  });
  afterStep?.(4, { root, home, daemon: actual, share, markPath, listPath: ownListPath, folders });

  // Step 5: delete all `.tie-*.tmp` files of the storage (ENOENT ignored), fsync dir.
  for (const name of fs.readdirSync(root)) {
    if (!MARK_RE.test(name)) continue;
    const candidate = path.join(root, name);
    const stat = fs.lstatSync(candidate, { throwIfNoEntry: false });
    if (stat?.isFile()) unlinkIgnoreMissing(candidate);
  }
  fsyncDir(root);
  const finalTie = inspectRecordFile(tieFile(root), { allowMark: false, checkParent: true, io, zeroLinkBudget: budget });
  if (finalTie.status !== 'ok' || finalTie.raw !== bytes.toString('utf8')) {
    const finalLists = readAllListFiles(home, { zeroLinkBudget: budget, io });
    const finalOwnList = finalLists.byPath.get(ownListPath) ?? { status: 'missing', path: ownListPath };
    throw formatWrongTieError({
      root,
      home,
      currentHome: actual.daemon_home,
      currentServerId: actual.server_id,
      actual,
      tieInfo: finalTie,
      ownListInfo: finalOwnList,
      allLists: finalLists,
    });
  }
  afterStep?.(5, { root, home, daemon: actual, share, listPath: ownListPath, folders });

  return { state: 'tied', root, env: normEnv, home, daemon: actual, share, folders };
}
