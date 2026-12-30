import fs from 'node:fs';
import { userInfo } from 'node:os';
import path from 'node:path';
import { failure } from './failure.mjs';
import { serverId } from './health.mjs';
import { destination, isInstance } from './incidents.mjs';
import {
  formatMissingLegacyShareError,
  verifyTiedStorage,
} from './storage-tie.mjs';

export const absolute = value => typeof value === 'string' && path.isAbsolute(value) && path.resolve(value) === value && !value.includes('\0');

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

/** The home folder behind a link is refused first, before a check that seems to have another repair. */
export function checkHome(home = userInfo().homedir) {
  let real;
  try { real = fs.realpathSync.native(home); } catch { return; /* The checks below refuse it. */ }
  if (real !== path.resolve(home)) {
    throw failure('linked_home_folder', `The account entry names the home folder ${home}, which is a link or lies below one. Guards need the real path of the home folder in the account entry: ${real}. A setting of Rooms does not help.`);
  }
}

export function isValidRecord(record) {
  return Boolean(
    record &&
    typeof record === 'object' &&
    !Array.isArray(record) &&
    record.version === 1 &&
    isInstance(record.server_id) &&
    [record.daemon_home, record.storage, record.share_folder].every(absolute),
  );
}

export const sameOwner = (left, right) => left.daemon_home === right.daemon_home && left.server_id === right.server_id && left.storage === right.storage;
export const matchesRecord = (left, right) => sameOwner(left, right) && left.share_folder === right.share_folder;

export function pathExists(target) {
  try {
    fs.lstatSync(target);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false;
    return true;
  }
}

function safeDestination(folder) {
  try { return destination(folder); } catch { return folder; }
}

/** Builds the record for this running Paseo. Throws `storage_owner_mismatch` if Paseo home / server-id / share cannot be resolved. */
export function currentRecord(root, env, share) {
  const mismatch = detail => failure('storage_owner_mismatch', `Cannot identify the Paseo daemon for storage ${root}: ${detail}`);
  if (!absolute(root)) throw mismatch('storage path is not an absolute canonical path.');
  if (!absolute(env.PASEO_HOME)) throw mismatch('PASEO_HOME is missing or not an absolute path.');
  let daemon_home;
  try { daemon_home = fs.realpathSync.native(env.PASEO_HOME); } catch { throw mismatch(`Paseo home ${env.PASEO_HOME} cannot be inspected.`); }
  const idFile = path.join(daemon_home, 'server-id');
  if (!fs.lstatSync(idFile, { throwIfNoEntry: false })?.isFile()) throw mismatch(`server-id file is missing in ${daemon_home}.`);
  if (!absolute(share.folder)) throw mismatch('share folder is not an absolute canonical path.');
  let shareDest;
  try { shareDest = destination(share.folder); } catch { throw mismatch(`share folder ${share.folder} cannot be resolved.`); }
  return { version: 1, daemon_home, server_id: serverId(daemon_home), storage: root, share_folder: shareDest };
}

/**
 * Guard E owner uniqueness across list entries `{ file, record, isProposed }`.
 * Records whose Paseo home no longer exists do not count for owner/server-id/storage uniqueness.
 */
export function findOwnerClash(entries) {
  const homes = new Map(), ids = new Map(), stores = new Map();
  for (const entry of entries) {
    const { record } = entry;
    if (!entry.isProposed && !pathExists(record.daemon_home)) continue;
    const homeDest = safeDestination(record.daemon_home);
    const prevHome = homes.get(homeDest);
    if (prevHome && prevHome.record.server_id !== record.server_id) {
      return { field: 'daemon_home', entry, other: prevHome };
    }
    homes.set(homeDest, entry);

    const prevId = ids.get(record.server_id);
    if (prevId && safeDestination(prevId.record.daemon_home) !== homeDest) {
      return { field: 'server_id', entry, other: prevId };
    }
    ids.set(record.server_id, entry);

    const storeDest = safeDestination(record.storage);
    const prevStore = stores.get(storeDest);
    if (prevStore && safeDestination(prevStore.record.daemon_home) !== homeDest) {
      return { field: 'storage', entry, other: prevStore };
    }
    stores.set(storeDest, entry);
  }
  return null;
}

/**
 * Guard E share/storage overlap check across ALL entries (including gone Paseo homes).
 * Walks parents, never string prefixes.
 */
export function findShareOverlap(entries) {
  const stores = new Map(), shares = new Map();
  const add = (map, key, entry) => {
    let list = map.get(key);
    if (!list) { list = []; map.set(key, list); }
    list.push(entry);
  };
  for (const entry of entries) {
    const { storage, share_folder } = entry.record;
    add(stores, storage, entry);
    add(stores, safeDestination(storage), entry);
    add(shares, share_folder, entry);
    add(shares, safeDestination(share_folder), entry);
  }
  function checkAbove(source, forbidden, sourceIsShare) {
    for (const [folder, sourceEntries] of source) {
      for (let at = folder; ; at = path.dirname(at)) {
        const hits = forbidden.get(at);
        if (hits) {
          return {
            ok: false,
            entry: sourceEntries[0],
            other: hits[0],
            candidates: [...sourceEntries, ...hits],
            sharePath: sourceIsShare ? folder : at,
            storagePath: sourceIsShare ? at : folder,
          };
        }
        if (at === path.dirname(at)) break;
      }
    }
    return null;
  }
  const hit = checkAbove(shares, stores, true) ?? checkAbove(stores, shares, false);
  if (hit) return hit;
  return { ok: true, folders: [...stores.keys()] };
}

/** Verifies a tied storage against its list file and all sibling list files, throwing R4 messages on any fault. */
export function checkDaemonStorage(root, env, home, options) {
  return verifyTiedStorage(root, env, home, options);
}

// Re-read from the daemon side. An agent may have a different HOME, an old
// grant or no access to the list files. Do not follow a path supplied by an agent.
export function checkSend(started, root, env, home, options) {
  const resolvedHome = path.resolve(home ?? userInfo().homedir);
  if (root !== started.storage) {
    throw failure('storage_owner_mismatch', `Storage ${root} does not match the started storage ${started.storage} for Paseo home ${started.daemon_home}. Restart the Paseo daemon.`);
  }
  const { daemon, folders, share } = checkDaemonStorage(root, env, resolvedHome, options);
  if (!matchesRecord(daemon, started)) {
    throw failure('storage_owner_mismatch', `Storage ${root} or its tie changed while Paseo home ${started.daemon_home} was running. Reload the plugin with "paseo plugin reload paseo-rooms".`);
  }
  // Only the first send makes the current default folder. The old one is never made.
  if (!share.chosen && !share.create && !fs.lstatSync(share.folder, { throwIfNoEntry: false })) {
    throw failure('share_folder_refused', formatMissingLegacyShareError(root, resolvedHome, daemon, share.folder));
  }
  return { folders, real: daemon.share_folder, share };
}
