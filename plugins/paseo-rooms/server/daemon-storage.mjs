import fs from 'node:fs';
import { userInfo } from 'node:os';
import path from 'node:path';
import { failure } from './failure.mjs';
import { serverId } from './health.mjs';
import { destination, isInstance } from './incidents.mjs';
import { checkRuntime } from './programs.mjs';
import { shareFolder } from './shims.mjs';

const activate = 'Run ~/.8hats-packages/paseo-rooms/bin/paseo-rooms.py activate for this daemon.';
const invalid = () => failure('unsafe_daemon_record', 'The private Rooms binding or daemon index is missing, unsafe or damaged. ' + activate);
const mismatch = () => failure('storage_owner_mismatch', 'The Paseo home, server ID, storage or share folder does not match the Rooms registration. ' + activate);
const overlap = () => failure('share_folder_refused', 'A share folder contains saved Rooms storage or lies inside it. Choose a separate folder. ' + activate);
const absolute = value => typeof value === 'string' && path.isAbsolute(value) && path.resolve(value) === value && !value.includes('\0');

/**
 * The daemon's settings with each folder in one form. The records hold that form, so a slash at the end does not count
 * as another folder.
 */
export function cabinetSettings(env) {
  const folders = {};
  for (const name of ['PASEO_HOME', 'PASEO_ROOMS_HOME', 'AC_COWORK_SHARE_DIR']) {
    if (env[name] === undefined) continue;
    if (!path.isAbsolute(env[name])) {
      throw failure('invalid_folder_setting', `${name} must be the absolute path of a folder, but it is "${env[name]}". Correct or remove it in the environment of the Paseo daemon, and restart the daemon.`);
    }
    folders[name] = path.resolve(env[name]);
  }
  return { ...env, ...folders };
}

/** The package helper refuses a home folder behind a link as well. Say so before a check that seems to have another repair. */
export function checkHome(home = userInfo().homedir) {
  let real;
  try { real = fs.realpathSync.native(home); } catch { return; /* The checks below refuse it. */ }
  if (real !== path.resolve(home)) {
    throw failure('linked_home_folder', `The account entry names the home folder ${home}, which is a link or lies below one. Cabinet needs the real path of the home folder in the account entry: ${real}. A setting of Rooms does not help.`);
  }
}

// The helper replaces each JSON file atomically. Check the descriptor we read,
// including that the same file cannot also be reached through a hard link.
function privateRecord(file, optional = false) {
  let fd;
  try {
    const directory = path.dirname(file), parent = fs.lstatSync(directory);
    if (!parent.isDirectory() || parent.uid !== process.getuid() || (parent.mode & 0o077) || fs.realpathSync.native(directory) !== directory) throw invalid();
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const info = fs.fstatSync(fd);
    if (!info.isFile() || info.uid !== process.getuid() || (info.mode & 0o077) || info.nlink !== 1 || info.size > 1024 * 1024) throw invalid();
    return JSON.parse(fs.readFileSync(fd, 'utf8'));
  } catch (error) {
    if (optional && error.code === 'ENOENT') return undefined;
    throw invalid();
  } finally { if (fd !== undefined) fs.closeSync(fd); }
}

function validate(record) {
  if (record?.version !== 1 || !isInstance(record.server_id) ||
      ![record.daemon_home, record.storage, record.share_folder].every(absolute)) throw invalid();
  return record;
}

const sameOwner = (left, right) => left.daemon_home === right.daemon_home && left.server_id === right.server_id && left.storage === right.storage;
const matches = (left, right) => sameOwner(left, right) && left.share_folder === right.share_folder;

function current(root, env, share) {
  if (!absolute(root) || !absolute(env.PASEO_HOME)) throw mismatch();
  const daemon_home = fs.realpathSync.native(env.PASEO_HOME);
  const file = path.join(daemon_home, 'server-id');
  if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) throw mismatch();
  if (!absolute(share.folder)) throw mismatch();
  return { version: 1, daemon_home, server_id: serverId(daemon_home), storage: root, share_folder: destination(share.folder) };
}

function records(home) {
  const parent = path.join(home, '.8hats-packages');
  const info = fs.lstatSync(parent, { throwIfNoEntry: false });
  if (!info?.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o022)) throw invalid();
  const index = privateRecord(path.join(parent, 'paseo-rooms-records/index.json'));
  if (index?.version !== 1 || !Array.isArray(index.daemons)) throw invalid();
  const rows = index.daemons.map(validate);
  checkOwners(rows);
  if (new Set(rows.map(row => row.storage)).size !== rows.length) throw invalid();
  return rows;
}

function checkOwners(rows) {
  const homes = new Map(), ids = new Map(), stores = new Map();
  function remember(map, key, value) {
    if (map.has(key) && map.get(key) !== value) throw mismatch();
    map.set(key, value);
  }
  for (const row of rows) {
    remember(homes, row.daemon_home, row.server_id);
    remember(ids, row.server_id, row.daemon_home);
    remember(stores, destination(row.storage), row.daemon_home);
  }
}

// Kept and changed storages count too. Keep their recorded names protected even
// if an existing parent now leads elsewhere. Walk parents, not string prefixes.
function checkShares(rows) {
  const stores = new Set(), shares = new Set();
  for (const { storage, share_folder } of rows) {
    stores.add(storage).add(destination(storage));
    shares.add(share_folder).add(destination(share_folder));
  }
  function checkAbove(paths, forbidden) {
    for (const folder of paths) {
      for (let at = folder; ; at = path.dirname(at)) {
        if (forbidden.has(at)) throw overlap();
        if (at === path.dirname(at)) break;
      }
    }
  }
  checkAbove(shares, stores);
  checkAbove(stores, shares);
  return [...stores];
}

// Only the package helper writes the index and binding. While holding its lock
// it may propose a new storage or replace the share for an existing owner.
export function checkActivation(root, env, home) {
  checkHome(home);
  checkRuntime(root);
  const actual = current(root, env, shareFolder(env, { home }));
  const rows = records(home ?? userInfo().homedir);
  checkOwners([...rows, actual]);
  const binding = privateRecord(path.join(root, 'daemon.json'), true);
  if (binding !== undefined) {
    validate(binding);
    if (!sameOwner(binding, actual) ||
        !rows.some(row => matches(row, binding))) throw mismatch();
  } else if (rows.some(row => row.storage === root)) throw mismatch();
  checkShares([...rows.filter(row => row.storage !== root), actual]);
  return actual;
}

// The account index is independent of the worker's HOME and PASEO_ROOMS_HOME.
// The plugin only verifies a helper-created binding. It must never adopt storage.
export function checkDaemonStorage(root, env, home) {
  checkRuntime(root);
  const binding = privateRecord(path.join(root, 'daemon.json'), true);
  if (binding === undefined) throw failure('storage_unbound', 'This storage has no Rooms registration. ' + activate);
  const share = shareFolder(env, { home, registered: validate(binding).share_folder });
  const actual = current(root, env, share);
  if (!matches(binding, actual)) throw mismatch();
  const rows = records(home ?? userInfo().homedir);
  if (!rows.some(row => matches(row, actual))) throw mismatch();
  return { daemon: actual, share, folders: checkShares(rows) };
}

// Re-read from the daemon side. An agent may have a different HOME, an old
// grant or no access to the index. Do not follow a path supplied by an agent.
export function checkSend(started, root, env, home) {
  if (root !== started.storage) throw mismatch();
  const { daemon, folders, share } = checkDaemonStorage(root, env, home);
  if (!matches(daemon, started)) throw mismatch();
  // Only the first send makes the current default folder. The old one is never made.
  if (!share.chosen && !share.create && !fs.lstatSync(share.folder, { throwIfNoEntry: false })) {
    throw failure('share_folder_refused', `The registered share folder ${share.folder} is missing. Make it again, or stop Rooms for this daemon and choose a share folder anew. ${activate}`);
  }
  return { folders, real: daemon.share_folder, share };
}
