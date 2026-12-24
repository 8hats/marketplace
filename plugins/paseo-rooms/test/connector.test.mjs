import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { importConnector, installConnector } from '../server/connector.mjs';
import { CONNECTOR } from '../server/connector/pin.mjs';
import { prepareStorage } from '../server/storage.mjs';
import { connectorSource, scratch } from '../test-support/storage.mjs';

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

test('the packaged connector is the pinned build, unchanged', () => {
  assert.equal(sha256(readFileSync(new URL('../server/connector/cowork-mcp.txt', import.meta.url))), CONNECTOR.sha256);
  const built = new URL('../../au-cowork-personal/', import.meta.url);
  // The connector may move on. While the version is the same, the bytes must be the same.
  if (existsSync(built) && JSON.parse(readFileSync(new URL('package.json', built), 'utf8')).version === CONNECTOR.version) {
    assert.equal(sha256(readFileSync(new URL('dist/cowork-mcp.mjs', built))), CONNECTOR.sha256);
  }
});

test('a changed connector is refused before anything is written', t => {
  const root = scratch(t);
  prepareStorage(root);
  assert.throws(() => installConnector(root, `${connectorSource}\n`), { code: 'connector_hash_mismatch' });
  assert.deepEqual(readdirSync(path.join(root, 'runtime')), []);
});

test('a build of another version than its pin is refused before anything is written', t => {
  const root = scratch(t);
  prepareStorage(root);
  // What a pin made from new package metadata and an old build looks like: the hash fits the old build.
  assert.throws(() => installConnector(root, connectorSource, { ...CONNECTOR, version: '0.0.1' }), { code: 'connector_version_mismatch' });
  const unknown = 'export const VERSION = "2.3.0";';
  assert.throws(() => installConnector(root, unknown, { ...CONNECTOR, sha256: sha256(unknown) }), { code: 'connector_version_mismatch' });
  assert.deepEqual(readdirSync(path.join(root, 'runtime')), []);
});

test('vendoring refuses a build that does not match its package version', t => {
  const plugins = scratch(t), own = path.join(plugins, 'paseo-rooms'), other = path.join(plugins, 'au-cowork-personal');
  for (const name of ['scripts', 'server']) cpSync(fileURLToPath(new URL(`../${name}`, import.meta.url)), path.join(own, name), { recursive: true });
  mkdirSync(path.join(other, 'dist'), { recursive: true });
  writeFileSync(path.join(other, 'dist', 'cowork-mcp.mjs'), connectorSource);
  writeFileSync(path.join(other, 'dist', 'THIRD_PARTY_LICENSES.txt'), 'licenses');
  const pin = path.join(own, 'server', 'connector', 'pin.mjs'), before = readFileSync(pin, 'utf8');
  const vendor = version => {
    writeFileSync(path.join(other, 'package.json'), JSON.stringify({ version }));
    return spawnSync(process.execPath, [path.join(own, 'scripts', 'vendor-connector.mjs')], { encoding: 'utf8' });
  };
  const refused = vendor('0.0.1');
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /connector_version_mismatch/);
  assert.equal(readFileSync(pin, 'utf8'), before);
  assert.equal(vendor(CONNECTOR.version).status, 0);
  assert.equal(readFileSync(pin, 'utf8'), before);
});

test('a damaged installed copy is replaced, and the version is checked', async t => {
  const root = scratch(t);
  prepareStorage(root);
  const filename = installConnector(root, connectorSource);
  writeFileSync(filename, 'throw new Error("damaged")');
  assert.equal(installConnector(root, connectorSource), filename);
  assert.equal(sha256(readFileSync(filename)), CONNECTOR.sha256);
  const connector = await importConnector(filename);
  for (const name of ['CentralClient', 'ConnectionStore', 'createRuntime']) assert.equal(typeof connector[name], 'function');
  await assert.rejects(importConnector(filename, { ...CONNECTOR, version: '0.0.0' }), { code: 'connector_version_mismatch' });
});
