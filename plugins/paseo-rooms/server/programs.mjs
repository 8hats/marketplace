import fs from 'node:fs';
import { userInfo } from 'node:os';
import path from 'node:path';
import { failure } from './failure.mjs';

const prefixes = ['/usr', '/usr/local'];
const nodes = prefixes.map(prefix => prefix + '/bin/node');
const cliPackage = '/node_modules/@getpaseo/cli';
const cli = cliPackage + '/bin/paseo';
const entries = prefixes.map(prefix => prefix + '/lib' + cli);
const worker = '/node_modules/@getpaseo/server/dist/server/server/plugins/plugin-process.js';
const desktop = '/opt/Paseo/Paseo.bin';
const providers = prefixes.map(prefix => prefix + '/bin/codex');
const quoted = file => "'" + file.replaceAll("'", "'\\''") + "'";

// Exception for a private primary group. Local files cannot prove membership for a remote
// directory service. Check primary groups as well as /etc/group's explicit list.
function privateGroup(file, info, { io, account, storage }) {
  // ~/.local can be the common parent of the running installation and storage.
  // Never extend this exception down into the storage tree.
  if (storage && file !== path.join(account.homedir, '.local')) return false;
  if (info.uid !== account.uid || info.gid !== account.gid) return false;
  try {
    const lines = file => io.readFileSync(file, 'utf8').split('\n').map(line => line.split('#')[0].trim()).filter(Boolean);
    const sources = lines('/etc/nsswitch.conf');
    for (const name of ['passwd', 'group']) {
      const matches = sources.filter(line => line.split(':')[0].trim() === name);
      if (matches.length !== 1 || matches[0].split(':').slice(1).join(':').trim() !== 'files') return false;
    }
    const records = (file, width) => lines(file).map(line => {
      const fields = line.split(':');
      if (fields.length !== width || !fields[0] || !/^\d+$/.test(fields[2])) throw new Error('Unreadable account record');
      return fields;
    });
    const users = records('/etc/passwd', 7);
    if (users.some(row => !/^\d+$/.test(row[3]))) return false;
    const owners = users.filter(row => Number(row[3]) === info.gid);
    const groups = records('/etc/group', 4).filter(row => Number(row[2]) === info.gid);
    return owners.length === 1 && owners[0][0] === account.username && Number(owners[0][2]) === account.uid &&
      groups.length === 1 && groups[0][0] === account.username &&
      (!groups[0][3] || groups[0][3].split(',').every(name => name === account.username));
  } catch { return false; }
}

function inspect(file, kind, context, personal = false, missing = false) {
  const { io, account } = context;
  const reject = reason => { throw failure('unsafe_runtime', file + ': ' + reason); };
  let info;
  try { info = io.lstatSync(file, { throwIfNoEntry: false }); }
  catch { reject('Cannot verify permissions.'); }
  if (!info && missing) return false;
  if (!info) reject('Not found.');
  if (kind === 'folder' ? !info.isDirectory() : !info.isFile()) reject('A link or unexpected file type is not allowed.');
  if (info.uid !== 0 && !(personal && info.uid === account.uid)) reject('Unexpected owner.');
  if ((info.mode & 0o002) || ((info.mode & 0o020) && !(personal && privateGroup(file, info, context)))) {
    if (info.uid !== account.uid) reject('Shared write access. Choose a private installation or storage folder.');
    const mode = info.mode & 0o002 ? 'go-w' : 'g-w';
    reject('Shared write access or unverified group. To remove it run chmod ' + mode + ' -- ' + quoted(file) + '.');
  }
  if (kind === 'folder' && io.lstatSync(path.join(file, '.git'), { throwIfNoEntry: false })) reject('Inside a repository.');
  return true;
}

function folders(directory, context, personal, storage = false) {
  let current = '/';
  for (const name of directory.split('/')) {
    if (name) current = path.join(current, name);
    if (!inspect(current, 'folder', context, personal, storage)) break;
  }
}

export function checkRuntime(root, { io = fs, account = userInfo() } = {}) {
  folders(path.join(root, 'runtime'), { io, account, storage: true }, true, true);
}

function check(file, kind, context, personal = false) {
  const { io } = context;
  if (!path.isAbsolute(file) || path.normalize(file) !== file) throw failure('unsafe_runtime', 'Expected a fixed absolute program path.');
  folders(path.dirname(file), context, personal);
  inspect(file, kind, context, personal);
  if (kind !== 'native') return;
  const info = io.lstatSync(file);
  if (!(info.mode & (info.uid === context.account.uid ? 0o100 : 0o001))) throw failure('unsafe_runtime', file + ': Not executable.');
  const header = Buffer.alloc(4), fd = io.openSync(file, 'r');
  try {
    if (io.readSync(fd, header) !== 4 || header.toString('latin1') !== '\x7fELF') throw failure('unsafe_runtime', file + ': Expected a native executable.');
  } finally { io.closeSync(fd); }
}

export function trustedProgram(file, native, io = fs) {
  try { check(file, native ? 'native' : 'script', { io, account: userInfo() }); return true; }
  catch { return false; }
}

// The worker is forked by Paseo. Derive only its sibling or enclosing CLI, never walk up
// through unrelated node_modules, NODE_PATH or a PASEO_CLI from the environment.
export function cabinetPrograms({ entry = process.argv[1], execPath = process.execPath, electron = Boolean(process.versions.electron),
  io = fs, account = userInfo(), log = () => {} } = {}) {
  const context = { io, account };
  const inHome = file => file.startsWith(account.homedir + '/');
  const own = entry?.endsWith(worker) && path.isAbsolute(entry) && path.normalize(entry) === entry;
  const base = own ? entry.slice(0, -worker.length) : null;
  const homeInstall = own && inHome(entry);
  const archive = path.join(path.dirname(execPath), 'resources/app.asar');
  const isDesktop = electron && base === archive &&
    (execPath === desktop || (homeInstall && inHome(execPath) && execPath.endsWith(desktop)));
  const checkNode = file => {
    if (!nodes.includes(file) && !(isDesktop && file === execPath) &&
        !(homeInstall && file === execPath && inHome(file) && path.basename(file) === 'node')) {
      throw failure('node_not_found', file + ': Outside the running Paseo installation and system Node locations.');
    }
    if (!/^\/[a-zA-Z0-9_./+-]+$/.test(file) || file.length > 240) throw failure('node_not_found', file + ': Unsupported interpreter path.');
    check(file, 'native', context, inHome(file));
    if (isDesktop && file === execPath) check('/usr/bin/env', 'native', context);
  };
  const choose = (first, fallback, verify) => {
    let reason;
    for (const file of new Set([first, ...fallback])) {
      try { verify(file); }
      catch (error) { reason ??= error; continue; }
      if (reason) log(reason.message + ' Using ' + file + ' instead.');
      return file;
    }
    throw reason;
  };
  const node = choose(execPath, nodes, checkNode);
  const useElectron = isDesktop && node === execPath;
  const interpreter = useElectron ? '/usr/bin/env -S ELECTRON_RUN_AS_NODE=1 ' + node : node;
  // npm may nest the server inside the globally installed CLI package.
  const runningCli = base && (base.endsWith(cliPackage) ? base + '/bin/paseo' : base + cli);
  const checkScript = file => {
    if (file === runningCli && base?.endsWith('.asar')) {
      if (!useElectron) throw failure('paseo_cli_not_found', file + ': The archive requires its own Paseo Desktop executable.');
      // The CLI and plugin worker are virtual members. Verify the actual archive
      // and its parents, not permissions synthesized for files inside it.
      const previous = process.noAsar;
      try {
        process.noAsar = true;
        check(archive, 'archive', context, homeInstall);
      } finally {
        if (previous === undefined) delete process.noAsar;
        else process.noAsar = previous;
      }
      if (!io.lstatSync(file, { throwIfNoEntry: false })?.isFile()) throw failure('paseo_cli_not_found', file + ': Missing Desktop CLI.');
    } else if (file === runningCli && (homeInstall || entries.includes(file))) {
      check(entry, 'script', context, homeInstall);
      check(file, 'script', context, homeInstall);
    } else if (entries.includes(file)) check(file, 'script', context);
    else throw failure('paseo_cli_not_found', (entry ?? 'Paseo worker') + ': Cannot identify the running CLI.');
  };
  let script;
  try { script = choose(runningCli, entries, checkScript); }
  catch (error) { log('paseo_cli_not_found: ' + error.message + ' Wakes need the Paseo API.'); }
  return { node, script, interpreter, electron: useElectron,
    checkNode: () => checkNode(node),
    checkCli: () => { checkNode(node); checkScript(script); },
    checkSandbox(reader, provider) {
      if (reader !== node || !providers.includes(provider)) throw failure('sandbox_unavailable', 'Unknown Cabinet sandbox program.');
      checkNode(node);
      check(provider, 'native', context);
    },
  };
}

export function cabinetShim(source, programs) {
  const marker = 'const cabinet = null;';
  if (!source.includes(marker)) throw failure('invalid_shim', 'Missing Cabinet launcher configuration.');
  const codex = providers.filter(file => trustedProgram(file, true));
  return source.replace(marker, 'const cabinet = ' + JSON.stringify({ node: programs.node, codex }) + ';');
}
