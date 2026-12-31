import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, renameSync, rmSync, utimesSync } from 'node:fs';
import path from 'node:path';
import { readRegularFile, writeFileAtomically } from './files.mjs';
import { MAX_AGE_MS } from './handover.mjs';
import { shimDirectory } from './shims.mjs';

const sorted = (_key, value) => (value !== null && typeof value === 'object' && !Array.isArray(value) ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1))) : value);

/**
 * The files in an answer that the agent does not have, as `{ id, seq }`. `seq` is undefined where it is not known, as in
 * an answer that an older version saved. Files of the agent `own` are not in it.
 */
function filesIn(reply, own) {
  const all = reply?.result?.structuredContent?.files;
  if (!Array.isArray(all)) return [];
  const mine = new Set(all.filter(file => own && file?.from?.id === own).map(file => file.wire_id));
  return (reply.files ?? all.map(file => ({ id: file?.wire_id }))).filter(file => !mine.has(file.id));
}

/**
 * The answer of a call that changed something, saved until the shim confirms it. If the confirmation
 * never comes, the same call gets this answer instead of being carried out twice. It is on disk
 * because the plugin may end in between.
 */
export class Replies {
  constructor(root, agentId) { Object.assign(this, { root, agentId }); }

  /** Where the answers are. Each access checks the folder again and throws if it is not private. */
  #directory(options) { return shimDirectory(this.root, this.agentId, options); }
  #names() {
    let names = [];
    try { names = readdirSync(this.#directory()); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    return names.filter(name => /^reply-[a-f0-9]{64}\.json$/.test(name));
  }

  /** One name for the same tool with the same arguments in the same room connection. */
  key(connectionId, name, args) {
    return `reply-${createHash('sha256').update(JSON.stringify([connectionId, name, args], sorted)).digest('hex')}.json`;
  }
  find(key) {
    const directory = this.#directory();
    try { return JSON.parse(readRegularFile(path.join(directory, key)).toString('utf8')); } catch { return null; }
  }
  #read(name) { return JSON.parse(readRegularFile(path.join(this.#directory(), name))?.toString('utf8') ?? 'null'); }
  /** Whether it is not too old to say what the agent does not have: as long as a given message is kept without proof. */
  #counts(name) { return Date.now() - lstatSync(path.join(this.#directory(), name)).mtimeMs <= MAX_AGE_MS; }
  /** Whether it may say of a file that the agent does not have it. Nothing else says so, because the room counts the file as received. */
  #holds(name) {
    if (!this.#counts(name)) return false;
    try { return filesIn(this.#read(name)).length > 0; } catch { return true; }
  }
  /**
   * The files in lost answers, as `{ id, seq }`: the agent does not have them, and the room counts them as received.
   * Files of the agent `own` do not count. Throws if an answer cannot be read.
   */
  files(connectionId, own) {
    return this.#names().filter(name => this.#counts(name)).map(name => this.#read(name))
      .filter(reply => (reply?.connection_id ?? connectionId) === connectionId).flatMap(reply => filesIn(reply, own));
  }
  /** The agent has got this file in another way. The answers stay for the same calls, and keep their age. */
  opened(id) {
    for (const name of this.#names()) {
      let reply = null;
      try { reply = this.#read(name); } catch { /* Nobody knows what it holds. */ }
      const files = filesIn(reply);
      if (!files.some(file => file.id === id)) continue;
      const file = path.join(this.#directory(), name), { atime, mtime } = lstatSync(file);
      this.save(name, { ...reply, files: files.filter(item => item.id !== id) });
      utimesSync(file, atime, mtime);
    }
  }
  save(key, reply) { writeFileAtomically(path.join(this.#directory({ create: true }), key), JSON.stringify(reply)); }
  /**
   * Keeps at most one answer beside this one, the last lost one, and those that hold a file. This is the limit also
   * when answers are not removed, for example because the plugin was killed each time before it could.
   */
  limit(key) {
    const directory = this.#directory(), age = name => lstatSync(path.join(directory, name), { bigint: true }).mtimeNs;
    const others = this.#names().filter(name => name !== key).map(name => [name, age(name)]).sort(([, a], [, b]) => (a > b ? -1 : 1));
    for (const [name] of others.slice(1)) if (!this.#holds(name)) this.remove(name);
  }
  remove(key) { rmSync(path.join(this.#directory(), key), { force: true }); }
  /** Keeps only the last lost answer and those that hold a file, so they do not pile up. */
  removeOthers(key) {
    for (const name of this.#names()) if (name !== key && !this.#holds(name)) this.remove(name);
  }
  /** The connection has ended, and with it every call that could get one of these answers. */
  clear() { for (const name of this.#names()) this.remove(name); }
  /**
   * The connection goes to the agent `to`, which does not have the files either and gets the answers by the same calls.
   * What else the old agent did is no answer for the new one. An attempt that was interrupted can be repeated.
   */
  moved(to) {
    const next = new Replies(this.root, to);
    for (const name of this.#names()) {
      if (this.#holds(name)) renameSync(path.join(this.#directory(), name), path.join(next.#directory({ create: true }), name));
      else this.remove(name);
    }
  }
}
