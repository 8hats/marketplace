import { closeSync, constants, fsyncSync, lstatSync, openSync, readFileSync, renameSync, rmSync, writeSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';

/** Returns the file's bytes, or null when it is absent. A link or a special file is refused. */
export function readRegularFile(filename) {
  let info;
  try { info = lstatSync(filename); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  if (!info.isFile()) throw Object.assign(new Error(`Not a regular file: ${filename}`), { code: 'unsafe_file' });
  return readFileSync(filename);
}

/** Replaces the file in one step, so a crash leaves either the old or the new content. */
export function writeFileAtomically(filename, content) {
  const temporary = `${filename}.${randomUUID()}.tmp`;
  const bytes = Buffer.from(content);
  try {
    const handle = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
    try {
      for (let offset = 0; offset < bytes.length;) offset += writeSync(handle, bytes, offset);
      fsyncSync(handle);
    } finally { closeSync(handle); }
    renameSync(temporary, filename);
  } catch (error) { rmSync(temporary, { force: true }); throw error; }
  if (process.platform === 'win32') return;
  const directory = openSync(path.dirname(filename), constants.O_RDONLY);
  try { fsyncSync(directory); } finally { closeSync(directory); }
}
