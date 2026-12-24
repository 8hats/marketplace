import fs from 'node:fs';
import path from 'node:path';
import { failure } from './failure.mjs';

// Linux Cabinet builds support system installs only. No user prefix, npm resolution
// relative to the daemon, shell wrappers, or symlinks (including intermediate links).
const prefixes = ['/usr', '/usr/local'];
const nodes = prefixes.map(prefix => prefix + '/bin/node');
const entries = prefixes.map(prefix => prefix + '/lib/node_modules/@getpaseo/cli/bin/paseo');
const providers = prefixes.map(prefix => prefix + '/bin/codex');

/** Walk from root before traversing each directory. A missing suffix can be created privately. */
function safeFolders(directory, io, personal) {
  let current = '/';
  for (const name of directory.split('/')) {
    if (name) current = path.join(current, name);
    const info = io.lstatSync(current, { throwIfNoEntry: false });
    if (!info) return personal;
    if (!info.isDirectory() || (info.mode & 0o022)) return false;
    if (info.uid !== 0 && !(personal && info.uid === process.getuid())) return false;
    if (io.lstatSync(path.join(current, '.git'), { throwIfNoEntry: false })) return false;
  }
  return true;
}

export function checkRuntime(root) {
  if (!safeFolders(path.join(root, 'runtime'), fs, true)) {
    throw failure('unsafe_runtime', 'Choose private Rooms storage outside repositories, with no links or shared writable parent folders.');
  }
}

export function trustedProgram(file, native, io = fs) {
  try {
    if (!safeFolders(path.dirname(file), io, false)) return false;
    const info = io.lstatSync(file);
    if (!info.isFile() || info.uid !== 0 || (info.mode & 0o022) || !(info.mode & 0o001)) return false;
    if (!native) return true;
    // Do not execute a wrapper whose shebang might look up its interpreter on PATH.
    const header = Buffer.alloc(4), fd = io.openSync(file, 'r');
    try { return io.readSync(fd, header) === 4 && header.toString('latin1') === '\x7fELF'; }
    finally { io.closeSync(fd); }
  } catch { return false; }
}

export function cabinetNode() {
  const node = nodes.find(file => trustedProgram(file, true));
  if (!node) throw failure('node_not_found', 'No safe system Node executable was found in /usr/bin or /usr/local/bin.');
  return node;
}

export function cabinetPaseo(override) {
  return entries.find(file => (!override || override === file) && trustedProgram(file, false));
}

/** The shim is a standalone file. Embed the checked paths in its bytes, outside provider control. */
export function cabinetShim(source, node) {
  const marker = 'const cabinet = null;';
  if (!source.includes(marker)) throw failure('invalid_shim', 'Missing Cabinet launcher configuration.');
  const codex = providers.filter(file => trustedProgram(file, true));
  return source.replace(marker, 'const cabinet = ' + JSON.stringify({ node, codex }) + ';');
}
