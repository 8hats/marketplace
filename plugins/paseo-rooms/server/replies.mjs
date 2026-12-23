import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { readRegularFile, writeFileAtomically } from './files.mjs';
import { shimDirectory } from './shims.mjs';

const sorted = (_key, value) => (value !== null && typeof value === 'object' && !Array.isArray(value) ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1))) : value);

/**
 * The answer of a call that changed something, saved until the shim confirms it. If the confirmation
 * never comes, the same call gets this answer instead of being carried out twice. It is on disk
 * because the plugin may end in between.
 */
export class Replies {
  constructor(root, agentId) { Object.assign(this, { root, agentId }); }

  /** Where the answers are. Each access checks the folder again and throws if it is not private. */
  #directory(options) { return shimDirectory(this.root, this.agentId, options); }
  #names() { return readdirSync(this.#directory()).filter(name => /^reply-[a-f0-9]{64}\.json$/.test(name)); }

  /** One name for the same tool with the same arguments in the same room connection. */
  key(connectionId, name, args) {
    return `reply-${createHash('sha256').update(JSON.stringify([connectionId, name, args], sorted)).digest('hex')}.json`;
  }
  find(key) {
    const directory = this.#directory();
    try { return JSON.parse(readRegularFile(path.join(directory, key)).toString('utf8')); } catch { return null; }
  }
  save(key, reply) { writeFileAtomically(path.join(this.#directory({ create: true }), key), JSON.stringify(reply)); }
  /**
   * Keeps at most one answer beside this one, the last lost one. This is the limit also when answers
   * are not removed, for example because the plugin was killed each time before it could.
   */
  limit(key) {
    const directory = this.#directory(), age = name => lstatSync(path.join(directory, name), { bigint: true }).mtimeNs;
    const others = this.#names().filter(name => name !== key).map(name => [name, age(name)]).sort(([, a], [, b]) => (a > b ? -1 : 1));
    for (const [name] of others.slice(1)) this.remove(name);
  }
  remove(key) { rmSync(path.join(this.#directory(), key), { force: true }); }
  /** Keeps only the last lost answer, so they do not pile up. */
  removeOthers(key) {
    for (const name of this.#names()) if (name !== key) this.remove(name);
  }
}
