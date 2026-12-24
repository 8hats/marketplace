import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { failure } from './failure.mjs';
import { readRegularFile, writeFileAtomically } from './files.mjs';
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

/** The folder with an agent's token and saved answers, checked. Ask for it again before each use. */
export function shimDirectory(root, agentId, options) {
  const directory = path.join(root, 'shims', createHash('sha256').update(agentId).digest('hex'));
  checkAgentDirectory(directory, options);
  return directory;
}

/** The share folder as the connector names it by itself: AC_COWORK_SHARE_DIR, or `cowork-share` in the home folder. */
export const shareFolder = env => ({ folder: env.AC_COWORK_SHARE_DIR ?? path.join(homedir(), 'cowork-share'), chosen: env.AC_COWORK_SHARE_DIR !== undefined });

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
    throw failure('unsafe_runtime', 'The Cabinet shim or its interpreter changed. Restart the plugin to check its runtime.');
  }
}

/**
 * The MCP server entry for an agent. After a plugin reload Paseo asks for it again and reopens the
 * agent if it differs, so it must stay the same. It names only the token's file, because providers
 * pass it on as process arguments, which other users can read. The token is made once for each agent.
 * The file also names the provider, because the shim believes only Codex about its sandbox, and the only folder
 * whose files an agent may send. It comes from the daemon, so that an agent does not choose it with its own shell.
 */
export function shimSettings(root, shim, agentId, provider, share, programs) {
  if (programs) checkShim(root, shim, programs);
  const filename = path.join(shimDirectory(root, agentId, { create: true }), 'grant.json'), socket = socketFile(root), saved = readGrant(root, agentId);
  if (saved?.socket !== socket || saved.provider !== provider || saved.share?.folder !== share.folder || saved.share.chosen !== share.chosen) {
    writeFileAtomically(filename, `${JSON.stringify({ agent_id: agentId, token: saved?.token ?? randomBytes(32).toString('base64url'), socket, provider, share })}\n`);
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
