import fs from 'node:fs';
import { userInfo } from 'node:os';
import path from 'node:path';
import { failure } from './failure.mjs';
import { serverId } from './health.mjs';
import { destination, isInstance } from './incidents.mjs';
import { shareFolder } from './shims.mjs';

const activate = 'Run ~/.8hats-packages/paseo-rooms/bin/paseo-rooms.py activate for this daemon.';
const invalid = () => failure('unsafe_daemon_record', 'The private Rooms binding or daemon index is missing, unsafe or damaged. ' + activate);
const mismatch = () => failure('storage_owner_mismatch', 'The Paseo home, server ID, storage or share folder does not match the Rooms registration. ' + activate);
const absolute = value => typeof value === 'string' && path.isAbsolute(value) && path.resolve(value) === value && !value.includes('\0');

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

const matches = (left, right) => left.daemon_home === right.daemon_home && left.server_id === right.server_id &&
  left.storage === right.storage && left.share_folder === right.share_folder;

function current(root, env, home) {
  if (!absolute(env.PASEO_HOME)) throw mismatch();
  const daemon_home = fs.realpathSync.native(env.PASEO_HOME);
  const file = path.join(daemon_home, 'server-id');
  if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) throw mismatch();
  const share = shareFolder(env, { home });
  if (!absolute(share.folder)) throw mismatch();
  return { version: 1, daemon_home, server_id: serverId(daemon_home), storage: root, share_folder: destination(share.folder) };
}

function records(home) {
  const parent = path.join(home, '.8hats-packages');
  const info = fs.lstatSync(parent, { throwIfNoEntry: false });
  if (!info?.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o022)) throw invalid();
  const index = privateRecord(path.join(parent, 'paseo-rooms-records/index.json'));
  if (index?.version !== 1 || !Array.isArray(index.daemons)) throw invalid();
  return index.daemons.map(validate);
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
    remember(stores, row.storage, row.daemon_home);
  }
}

// The account index is independent of the worker's HOME and PASEO_ROOMS_HOME.
// The plugin only verifies a helper-created binding. It must never adopt storage.
export function checkDaemonStorage(root, env, home = userInfo().homedir) {
  const binding = privateRecord(path.join(root, 'daemon.json'), true);
  if (binding === undefined) throw failure('storage_unbound', 'This storage has no Rooms registration. ' + activate);
  const actual = current(root, env, home);
  if (!matches(validate(binding), actual)) throw mismatch();
  const rows = records(home);
  checkOwners(rows);
  if (!rows.some(row => matches(row, actual))) throw mismatch();
  return actual;
}
