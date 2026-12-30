import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export const packagesDir = home => path.join(home, '.8hats-packages');
export const recordsDir = home => path.join(packagesDir(home), 'paseo-rooms-records');
export const tiesDir = home => path.join(recordsDir(home), 'ties');
export const storageHash = root => createHash('sha256').update(path.resolve(root)).digest('hex');
export const listFile = (home, root) => path.join(tiesDir(home), storageHash(root));
export const bindingFile = root => path.join(root, 'daemon.json');

export function writeRecord(file, value) {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, JSON.stringify(value) + '\n', { mode: 0o600 });
}

export function desktop(home, name, storage, share) {
  const daemon_home = path.join(home, name), server_id = 'srv_' + name;
  mkdirSync(daemon_home, { recursive: true, mode: 0o700 });
  writeFileSync(path.join(daemon_home, 'server-id'), server_id + '\n');
  return { version: 1, daemon_home, server_id, storage, share_folder: share };
}

/**
 * Replaces the list files under `<home>/.8hats-packages/paseo-rooms-records/ties/`.
 * A second row for the same storage (or a row without a string storage) is written under a wrong name.
 */
export function writeList(home, ...daemons) {
  const dir = tiesDir(home);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const name of readdirSync(dir)) rmSync(path.join(dir, name), { recursive: true, force: true });
  const used = new Set();
  let extra = 0;
  for (const record of daemons) {
    let name;
    if (typeof record?.storage === 'string' && path.isAbsolute(record.storage)) {
      const hash = storageHash(record.storage);
      name = used.has(hash) ? `wrong-${++extra}-${hash.slice(0, 12)}` : hash;
    } else {
      name = `bad-${++extra}`;
    }
    used.add(name);
    writeRecord(path.join(dir, name), record);
  }
}

// Emulate a completed tie without invoking the plugin under test.
export function bind(home, ...daemons) {
  for (const record of daemons) writeRecord(bindingFile(record.storage), record);
  writeList(home, ...daemons);
}
