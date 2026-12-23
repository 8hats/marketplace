// Copies the connector built in this repository into the plugin and pins its version and hash.
import { createHash } from 'node:crypto';
import { copyFileSync, readFileSync, writeFileSync } from 'node:fs';
import { builtVersion } from '../server/connector.mjs';
import { failure } from '../server/failure.mjs';

const connector = new URL('../../au-cowork-personal/', import.meta.url);
const target = new URL('../server/connector/', import.meta.url);
const { version } = JSON.parse(readFileSync(new URL('package.json', connector), 'utf8'));
const bundle = new URL('dist/cowork-mcp.mjs', connector);
const bytes = readFileSync(bundle), sha256 = createHash('sha256').update(bytes).digest('hex');
const built = builtVersion(bytes.toString('utf8'));
if (built !== version) throw failure('connector_version_mismatch', `dist was built from ${built ?? 'an unknown version'}, package.json says ${version}. Build the connector first.`);

writeFileSync(new URL('cowork-mcp.txt', target), bytes);
copyFileSync(new URL('dist/THIRD_PARTY_LICENSES.txt', connector), new URL('THIRD_PARTY_LICENSES.txt', target));
writeFileSync(new URL('pin.mjs', target), `// Written by scripts/vendor-connector.mjs. Do not edit by hand.
export const CONNECTOR = Object.freeze({
  package: 'au-cowork-personal',
  version: '${version}',
  sha256: '${sha256}',
});
`);
console.log(`Pinned au-cowork-personal ${version} ${sha256}`);
