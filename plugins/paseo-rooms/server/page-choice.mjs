// Remembers the room connection that a person chose last in the page selector, so it can survive a new load of the app.
// Never holds room texts, names, or secrets — only { version: 1, connection_id }.
import { lstatSync, rmSync } from 'node:fs';
import path from 'node:path';
import { codeOf, failure } from './failure.mjs';
import { readRegularFile, writeFileAtomically } from './files.mjs';

const FILE = 'page-choice.json';
const connectionIdPattern = /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

/** Checks the storage root itself (real private folder, no links in its path). */
function checkRoot(root) {
  let part = path.parse(root).root;
  for (const name of root.slice(part.length).split(path.sep).filter(Boolean)) {
    part = path.join(part, name);
    const info = lstatSync(part, { throwIfNoEntry: false });
    if (!info || !info.isDirectory()) throw failure('unsafe_storage_root', `${part} must be a directory, not a link.`);
  }
  const info = lstatSync(root);
  if (process.platform === 'win32') return;
  if (info.uid !== process.getuid()) throw failure('unsafe_storage_root', `${root} belongs to another user.`);
  if (info.mode & 0o077) throw failure('unsafe_storage_root', `${root} is open to other users.`);
}

export class PageChoice {
  constructor({ root, log = () => {} }) {
    this.root = root;
    this.log = log;
    this.file = path.join(root, FILE);
  }

  /** Returns the saved connection_id, or null if absent or unusable. Logs one line on any fault, never throws. */
  read() {
    try {
      checkRoot(this.root);
      const parsed = this.#inspect();
      return parsed.state === 'ok' ? parsed.connectionId : null;
    } catch (error) {
      this.log(`page choice could not be read code=${codeOf(error)}`);
      return null;
    }
  }

  /** Saves `connectionId` only if it differs from what is on disk. Never overwrites a link or another version; never throws. */
  save(connectionId) {
    if (typeof connectionId !== 'string' || !connectionIdPattern.test(connectionId)) return;
    try {
      checkRoot(this.root);
      const current = this.#inspect({ quietInvalid: true });
      if (current.state === 'ok' && current.connectionId === connectionId) return;
      if (current.state === 'unsupported_version') {
        this.log('page choice was written by another version and was left unchanged');
        return;
      }
      if (current.state === 'unsafe') {
        this.log('page choice is not a regular file and was left unchanged');
        return;
      }
      writeFileAtomically(this.file, `${JSON.stringify({ version: 1, connection_id: connectionId })}\n`);
    } catch (error) {
      this.log(`page choice could not be saved code=${codeOf(error)}`);
    }
  }

  /** Removes the file on `rooms disconnect` only if it points to `connectionId`. Never follows links; never throws. */
  forget(connectionId) {
    try {
      checkRoot(this.root);
      const current = this.#inspect({ quietInvalid: true });
      if (current.state === 'ok' && current.connectionId === connectionId) {
        rmSync(this.file, { force: true });
      }
    } catch (error) {
      this.log(`page choice could not be removed code=${codeOf(error)}`);
    }
  }

  #inspect({ quietInvalid = false } = {}) {
    const info = lstatSync(this.file, { throwIfNoEntry: false });
    if (!info) return { state: 'missing' };
    if (!info.isFile()) {
      if (!quietInvalid) this.log('page choice is not a regular file and was ignored');
      return { state: 'unsafe' };
    }
    const bytes = readRegularFile(this.file);
    if (bytes === null) return { state: 'missing' };
    let value;
    try { value = JSON.parse(bytes.toString('utf8')); }
    catch {
      if (!quietInvalid) this.log('page choice is damaged and was ignored');
      return { state: 'damaged' };
    }
    if (isObject(value) && value.version !== undefined && value.version !== 1) {
      if (!quietInvalid) this.log('page choice was written by another version and was ignored');
      return { state: 'unsupported_version' };
    }
    if (!isObject(value) || value.version !== 1 || typeof value.connection_id !== 'string' || !connectionIdPattern.test(value.connection_id)) {
      if (!quietInvalid) this.log('page choice is damaged and was ignored');
      return { state: 'damaged' };
    }
    return { state: 'ok', connectionId: value.connection_id };
  }
}
