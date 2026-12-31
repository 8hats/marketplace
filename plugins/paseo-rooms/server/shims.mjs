import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { lstatSync, readdirSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { codeOf, failure } from './failure.mjs';
import { readRegularFile, writeFileAtomically } from './files.mjs';
import { destination } from './incidents.mjs';
import { checkRuntime } from './programs.mjs';
import { checkAgentDirectory } from './storage.mjs';

/** The name of the MCP server in an agent's settings. */
export const SERVER_NAME = 'paseo-rooms';

/** One path for every plugin process, so an open shim finds the next one after a restart. */
export function socketFile(root) {
  const filename = path.join(root, 'plugin.sock');
  // The smallest limit of the supported systems is 104 bytes with the final zero (macOS).
  if (Buffer.byteLength(filename) > 103) throw failure('storage_path_too_long', `${filename} is too long for a socket. Set PASEO_ROOMS_HOME to a shorter path.`);
  return filename;
}

/** Writes the shim into private storage. Its name changes with its content, so a new one reopens agents. */
export function installShim(root, source) {
  const filename = path.join(root, 'runtime', `shim-${createHash('sha256').update(source).digest('hex')}.mjs`);
  if (readRegularFile(filename)?.toString('utf8') !== source) writeFileAtomically(filename, source);
  return filename;
}

/** Runs `change` for the shim of each other version. What fails is logged and stops nothing. */
function eachOther(shim, log, what, change) {
  const directory = path.dirname(shim), report = error => log(`could not ${what} an old shim code=${codeOf(error)}`);
  let entries = [];
  try { entries = readdirSync(directory, { withFileTypes: true }); } catch (error) { report(error); }
  for (const entry of entries) {
    if (!entry.isFile() || !/^shim-[a-f0-9]{64}\.mjs$/.test(entry.name) || entry.name === path.basename(shim)) continue;
    try { change(path.join(directory, entry.name)); } catch (error) { report(error); }
  }
}

/**
 * Deletes the shims of other versions, so that a command which an agent kept from one does not run any more. A shim
 * that is already running goes on. Only for Cabinet: elsewhere this would break the commands that agents still have.
 */
export function retireShims(shim, log) {
  eachOther(shim, log, 'delete', file => rmSync(file, { force: true }));
}

/**
 * Puts the current program in the place of the shims of other versions. So a command that an agent kept from before an
 * update goes on working, with the checks of now: until 0.7.0 the shim also ran for another agent. One that cannot be
 * replaced is deleted, so that it does not run without them. A version that is installed again writes its own shim anew.
 */
export function renewShims(shim, source, log) {
  eachOther(shim, log, 'renew', file => {
    try {
      const current = readRegularFile(file);
      if (current && current.toString('utf8') !== source) writeFileAtomically(file, source);
    } catch (error) {
      // Often still possible, for example on a full disk.
      try { rmSync(file, { force: true }); } catch { throw error; }
    }
  });
}

/** The folder with an agent's token and saved answers, checked. Ask for it again before each use. */
export function shimDirectory(root, agentId, options) {
  const directory = path.join(root, 'shims', createHash('sha256').update(agentId).digest('hex'));
  checkAgentDirectory(directory, options);
  return directory;
}

// Only absence permits fallback. A broken link or inaccessible path must face the usual safety checks.
function present(folder) {
  try { lstatSync(folder); return true; } catch (error) { return error.code !== 'ENOENT'; }
}

/**
 * Resolve the same folder as the connector, using only the daemon's settings. If one of the two default folders is
 * `registered`, it stays the choice, whichever of them exists now.
 */
export function shareFolder(env, { home = homedir(), platform = process.platform, registered } = {}) {
  if (env.AC_COWORK_SHARE_DIR !== undefined) return { folder: env.AC_COWORK_SHARE_DIR, chosen: true };
  const paths = platform === 'win32' ? path.win32 : path.posix;
  const data = platform === 'win32' ? env.LOCALAPPDATA || paths.join(home, 'AppData', 'Local') : paths.join(home, '.local', 'share');
  const folder = paths.join(data, 'au-cowork-share'), legacy = paths.join(home, 'cowork-share');
  const current = { folder, chosen: false, create: true }, old = { folder: legacy, chosen: false };
  // A link may have taken the place of one of them. Then it is the registered folder only if it leads there.
  const isRegistered = item => { try { return destination(item.folder) === registered; } catch { return false; } };
  return (registered && [current, old].find(isRegistered)) ?? (!present(folder) && present(legacy) ? old : current);
}

/** Where the daemon's settings put saved connections. The agent's shell may have other settings or none. */
export function storageFolders(env) {
  return [...(env.AC_COWORK_HOME ? [env.AC_COWORK_HOME] : []), ...(env.LOCALAPPDATA ? [path.join(env.LOCALAPPDATA, 'au-cowork-central')] : [])].map(folder => path.resolve(folder));
}

function readGrant(root, agentId) {
  const directory = shimDirectory(root, agentId);
  try {
    const grant = JSON.parse(readRegularFile(path.join(directory, 'grant.json')).toString('utf8'));
    return grant.agent_id === agentId && typeof grant.token === 'string' && grant.token.length >= 43 ? grant : null;
  } catch { return null; }
}

// Connecting and waking must be possible with the same tools that an agent open would receive.
export function checkShim(root, shim, programs) {
  programs.checkNode();
  checkRuntime(root);
  const info = lstatSync(shim);
  if (!info.isFile() || info.uid !== process.getuid() || (info.mode & 0o022) ||
      path.basename(shim) !== 'shim-' + createHash('sha256').update(readRegularFile(shim)).digest('hex') + '.mjs') {
    throw failure('unsafe_runtime', 'The shim or its interpreter changed. Restart the plugin to check its runtime.');
  }
}

/**
 * The MCP server entry for an agent. After a plugin reload Paseo asks for it again and reopens the
 * agent if it differs, so it must stay the same. It names only the token's file, because providers
 * pass it on as process arguments, which other users can read. The token is made once for each agent.
 * The file also names the provider, because the shim believes only Codex about its sandbox, and the only folder
 * whose files an agent may send. It comes from the daemon, so that an agent does not choose it with its own shell.
 * So do `folders`, which hold saved connections.
 */
export function shimSettings(root, shim, agentId, provider, share, programs, folders = []) {
  if (programs) checkShim(root, shim, programs);
  const filename = path.join(shimDirectory(root, agentId, { create: true }), 'grant.json'), socket = socketFile(root), saved = readGrant(root, agentId);
  if (saved?.socket !== socket || saved.provider !== provider || saved.share?.folder !== share.folder || saved.share.chosen !== share.chosen || saved.share.create !== share.create || JSON.stringify(saved.folders) !== JSON.stringify(folders)) {
    writeFileAtomically(filename, `${JSON.stringify({ agent_id: agentId, token: saved?.token ?? randomBytes(32).toString('base64url'), socket, provider, share, folders })}\n`);
  }
  if (programs) return { type: 'stdio', command: programs.node, args: [shim, filename], env: { NODE_OPTIONS: '', NODE_PATH: '', PATH: '/dev/null', ...(programs.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}) } };
  // In the desktop app Node is part of Electron, which runs a script only when told to.
  return { type: 'stdio', command: process.execPath, args: [shim, filename], env: process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {} };
}

const digest = value => createHash('sha256').update(value).digest();
export const sameToken = (expected, token) => typeof token === 'string' && timingSafeEqual(digest(expected), digest(token));

/** The agent that a request comes from. The token prevents mix-ups between agents of one user. */
export function authenticate(root, { agent_id, token } = {}) {
  const grant = typeof agent_id === 'string' && typeof token === 'string' ? readGrant(root, agent_id) : null;
  if (!grant || !sameToken(grant.token, token)) throw failure('unauthorized', 'This token does not belong to a connected agent.');
  return agent_id;
}
