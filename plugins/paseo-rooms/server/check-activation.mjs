// Read-only entry for the package helper, under its registration lock.
import { cabinetSettings, checkActivation } from './daemon-storage.mjs';
import { codeOf } from './failure.mjs';
import { storageRoot } from './storage.mjs';

try {
  const env = cabinetSettings(process.env);
  const proposed = checkActivation(storageRoot({ env }), env);
  console.log(JSON.stringify(proposed));
} catch (error) {
  console.error(JSON.stringify({ code: codeOf(error), message: error.message }));
  process.exitCode = 1;
}
