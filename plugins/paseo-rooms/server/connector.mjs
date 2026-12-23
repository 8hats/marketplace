import { createHash } from 'node:crypto';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { failure } from './failure.mjs';
import { readRegularFile, writeFileAtomically } from './files.mjs';
import { CONNECTOR } from './connector/pin.mjs';

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

/** The version a build was made from, read from its text without running it, or null. */
export function builtVersion(source, name = CONNECTOR.package) {
  const variable = /[{,]([\w$]+) as VERSION[,}]/.exec(source)?.[1];
  if (!variable) return null;
  const start = `="${name}",${variable}="`, at = source.indexOf(start);
  return at < 0 ? null : source.slice(at + start.length, source.indexOf('"', at + start.length));
}

/**
 * Writes the pinned connector into private storage and returns its path. The bytes and their version
 * are checked on every start before anything is written, so a damaged copy is replaced and a wrong
 * build never runs.
 */
export function installConnector(root, source, pin = CONNECTOR) {
  if (sha256(source) !== pin.sha256) throw failure('connector_hash_mismatch', `The packaged connector is not ${pin.package} ${pin.version}.`);
  if (builtVersion(source, pin.package) !== pin.version) throw failure('connector_version_mismatch', `The packaged connector was not built from ${pin.package} ${pin.version}.`);
  const filename = path.join(root, 'runtime', `cowork-mcp-${pin.sha256}.mjs`);
  let current = null;
  try { current = readRegularFile(filename); } catch (error) { if (error.code !== 'unsafe_file') throw error; }
  if (current === null || sha256(current) !== pin.sha256) writeFileAtomically(filename, source);
  return filename;
}

export async function importConnector(filename, pin = CONNECTOR) {
  const connector = await import(pathToFileURL(filename).href);
  if (connector.VERSION !== pin.version) throw failure('connector_version_mismatch', `Expected ${pin.package} ${pin.version}.`);
  return connector;
}
