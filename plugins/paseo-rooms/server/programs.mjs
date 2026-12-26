import fs from 'node:fs';
import { userInfo } from 'node:os';
import path from 'node:path';
import { failure } from './failure.mjs';

const prefixes = ['/usr', '/usr/local'];
const nodes = prefixes.map(prefix => prefix + '/bin/node');
const cliPackage = '/node_modules/@getpaseo/cli';
const cli = cliPackage + '/bin/paseo';
const worker = '/node_modules/@getpaseo/server/dist/server/server/plugins/plugin-process.js';
const desktop = '/opt/Paseo/Paseo.bin';
const quoted = file => "'" + file.replaceAll("'", "'\\''") + "'";

function inspect(file, kind, context, personal = false, missing = false) {
  const { io, account, shared } = context;
  const reject = reason => { throw failure('unsafe_runtime', file + ': ' + reason); };
  let info;
  try { info = io.lstatSync(file, { throwIfNoEntry: false }); }
  catch { reject('Cannot verify permissions.'); }
  if (!info && missing) return false;
  if (!info) reject('Not found.');
  if (kind === 'folder' ? !info.isDirectory() : !info.isFile()) reject('A link or unexpected file type is not allowed.');
  if (info.uid !== 0 && !(personal && info.uid === account.uid)) reject('Unexpected owner.');
  // The group bits also bound named users' permissions in a Linux POSIX ACL.
  // A group with a single member does not make a writable mask safe.
  if ((info.mode & 0o1002) === 0o1002) reject('Public temporary folder. Choose a private location.');
  if (info.mode & 0o022) shared.push({ file, mode: info.mode, admin: info.uid !== account.uid });
  if (kind === 'folder' && io.lstatSync(path.join(file, '.git'), { throwIfNoEntry: false })) {
    reject(missing ? 'Inside a repository.' : 'Contains .git, so Cabinet runs no program below it. Use Node and Paseo installed as system packages, or a version manager installed without Git.');
  }
  return true;
}

// Collect permissions with lstat only. Never open a file through a shared
// folder. Stop at links, repositories, unexpected owners and missing folders.
function checkPath(file, kind, context, personal) {
  const shared = [], scan = { ...context, shared };
  const storage = kind === 'storage';
  const directory = storage ? file : path.dirname(file);
  let current = '/';
  try {
    for (const name of directory.split('/')) {
      if (name) current = path.join(current, name);
      if (!inspect(current, 'folder', scan, personal, storage)) break;
    }
    if (!storage) inspect(file, kind, scan, personal);
  } catch (error) {
    if (!shared.length) throw error;
    // Keep the earlier refusal even when a lower component cannot be inspected.
  }
  if (!shared.length) return;
  const mode = shared.some(item => item.mode & 0o002) ? 'go-w' : 'g-w';
  const advice = shared.some(item => item.admin) ? 'Ask the administrator to run' : 'To remove it run';
  const paths = shared.map(item => quoted(item.file)).join(' ');
  throw failure('unsafe_runtime', shared[0].file + ': Shared write access. ' + advice + ' chmod ' + mode + ' -- ' + paths + '.');
}

export function checkRuntime(root, { io = fs, account = userInfo() } = {}) {
  checkPath(path.join(root, 'runtime'), 'storage', { io, account }, true);
}

function check(file, kind, context, personal = false) {
  const { io } = context;
  if (!path.isAbsolute(file) || path.normalize(file) !== file) throw failure('unsafe_runtime', 'Expected a fixed absolute program path.');
  checkPath(file, kind, context, personal);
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

/** Whether this program lies in the home folder, under the real path of that folder now. If that path cannot be found out, the answer is yes. */
function inRealHome(file, homedir) {
  let home = homedir;
  // A home folder that does not exist holds no program.
  try { home = fs.realpathSync(homedir); } catch (error) { if (error.code !== 'ENOENT') return true; }
  return file.startsWith(home.endsWith('/') ? home : home + '/');
}

/** Whether a folder above this program is a Git repository without a `.git` entry, as `git init --bare` makes it. */
function inBareRepository(file, io) {
  for (let folder = path.dirname(file); ; folder = path.dirname(folder)) {
    if (['HEAD', 'objects', 'refs'].every(name => io.lstatSync(path.join(folder, name), { throwIfNoEntry: false }))) return true;
    if (folder === path.dirname(folder)) return false;
  }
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
  const node = execPath;
  try { checkNode(node); }
  catch (error) {
    // The plugin itself is already running. Polling, hooks and owner status
    // use no child process. Do not hand out a launcher or fall back to PATH.
    const unavailable = failure('node_not_found', error.message + ' No safe interpreter. Check the installation and reload the plugin.');
    log(unavailable.message);
    const reject = () => { throw unavailable; };
    return { interpreter: null, launcherError: unavailable.message, checkNode: reject, checkCli: reject, checkSandbox: reject };
  }
  const useElectron = isDesktop;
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
    } else if (file && file === runningCli) {
      // Outside the home folder only root may own the files and every folder above them.
      check(entry, 'script', context, homeInstall);
      check(file, 'script', context, homeInstall);
    } else throw failure('paseo_cli_not_found', (entry ?? 'Paseo worker') + ': Cannot identify the running CLI.');
  };
  let script, launcherError;
  try { checkScript(runningCli); script = runningCli; }
  catch (error) {
    launcherError = 'paseo_cli_not_found: ' + error.message + ' Wakes need the Paseo API.';
    log(launcherError);
  }
  return { node, script, interpreter, launcherError, electron: useElectron,
    checkNode: () => checkNode(node),
    checkCli: () => { checkNode(node); checkScript(script); },
    checkSandbox(reader, provider) {
      if (reader !== node || typeof provider !== 'string' || path.basename(provider) !== 'codex' || inHome(provider)) {
        throw failure('sandbox_unavailable', 'Unknown Cabinet sandbox program.');
      }
      checkNode(node);
      if (!trustedProgram(provider, true, io)) throw failure('sandbox_unavailable', provider + ': Only root may be able to change this program and every folder above it.');
      // From here on the path has no link, so it can be compared with the real path of the home folder.
      if (inRealHome(provider, account.homedir)) throw failure('sandbox_unavailable', 'Unknown Cabinet sandbox program.');
      if (inBareRepository(provider, io)) throw failure('sandbox_unavailable', provider + ': Inside a repository.');
    },
  };
}

export function cabinetShim(source, programs) {
  const marker = 'const cabinet = null;';
  if (!source.includes(marker)) throw failure('invalid_shim', 'Missing Cabinet launcher configuration.');
  return source.replace(marker, 'const cabinet = ' + JSON.stringify({ node: programs.node }) + ';');
}
