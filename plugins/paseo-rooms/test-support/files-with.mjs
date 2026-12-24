import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

const maxPasses = 5;

// A temporary file can move to a name missing from this listing. Require a complete
// pass before returning, but never forget a match seen during an interrupted pass.
export function filesWith(work, text, read = readFileSync) {
  const matches = new Set();
  for (let pass = 1; pass <= maxPasses; pass++) {
    try {
      for (const entry of readdirSync(work, { recursive: true, withFileTypes: true })) {
        if (!entry.isFile()) continue;
        const file = path.join(entry.parentPath, entry.name);
        if (read(file).includes(text)) matches.add(path.relative(work, file));
      }
      return [...matches];
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      if (pass === maxPasses) throw new Error(`Incomplete file search: files disappeared during ${maxPasses} passes`, { cause: error });
    }
  }
}
