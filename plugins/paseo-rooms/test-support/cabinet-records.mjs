import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export const indexFile = home => path.join(home, '.8hats-packages/paseo-rooms-records/index.json');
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

// Emulate the package helper, never the plugin being tested.
export function bind(home, ...daemons) {
  for (const record of daemons) writeRecord(bindingFile(record.storage), record);
  writeRecord(indexFile(home), { version: 1, daemons });
}
