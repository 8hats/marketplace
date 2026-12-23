import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os, { tmpdir, userInfo } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkHealth, checkRecord, checkStatus, healthFile, incidentsRoot, isFresh, readIncidents, recordFile, ROOT_OVERRIDE } from '../server/incidents.mjs';

// The other repositories that implement the contract hold the same three files. See "Changing the contract".
const folder = fileURLToPath(new URL('../contract/', import.meta.url));
const pin = Object.fromEntries(readFileSync(path.join(folder, 'pin.txt'), 'utf8').trim().split('\n').map(line => line.split(': ')));
const fixtures = JSON.parse(readFileSync(path.join(folder, 'incident-fixtures-v1.json'), 'utf8'));
const checks = { health: checkHealth, record: checkRecord, status: checkStatus };

function build({ base, value, remove = [], set = {} }) {
  if (base === undefined) return value;
  const document = structuredClone(fixtures.base[base]);
  const parent = place => { const keys = place.split('.'); return [keys.slice(0, -1).reduce((node, key) => node[key], document), keys.at(-1)]; };
  for (const place of remove) { const [node, key] = parent(place); delete node[key]; }
  for (const [place, item] of Object.entries(set)) { const [node, key] = parent(place); node[key] = item; }
  return document;
}
/** The text of a file of a shared case, with `nest` lists inside each other in a further field. */
const textOf = ({ nest, ...file }) => {
  const text = JSON.stringify(build(file));
  return nest ? `${text.slice(0, -1)},"later":${'['.repeat(nest)}${']'.repeat(nest)}}` : text;
};
function scratch(context) {
  const directory = mkdtempSync(path.join(tmpdir(), 'incidents-'));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}
function write(filename, content) {
  mkdirSync(path.dirname(filename), { recursive: true });
  writeFileSync(filename, content);
}

test('the contract files are the pinned version', () => {
  assert.equal(pin.version, '1.1.0');
  assert.equal(fixtures.version, pin.version);
  const sha256 = name => createHash('sha256').update(readFileSync(path.join(folder, name))).digest('hex');
  assert.equal(sha256('incident-contract-v1.md'), pin.sha256_contract);
  assert.equal(sha256('incident-fixtures-v1.json'), pin.sha256_fixtures);
  assert.ok(readFileSync(path.join(folder, 'incident-contract-v1.md'), 'utf8').includes(`Contract version: **${pin.version}**`));
});

test('every shared case gives exactly its errors', async context => {
  assert.ok(fixtures.cases.length >= 120);
  for (const item of fixtures.cases) {
    await context.test(`${item.check}: ${item.name}`, () => assert.deepEqual(checks[item.check](build(item)).sort(), [...item.errors].sort()));
  }
});

test('fresh is at most three intervals, in both directions', () => {
  for (const { name, now, fresh, ...health } of fixtures.freshness) assert.equal(isFresh(health, Date.parse(now)), fresh, name);
});

test('the reader returns the valid files of the shared folder and names each bad one', context => {
  const root = scratch(context);
  for (const file of fixtures.tree.files) write(path.join(root, file.path), file.base ? textOf(file) : Buffer.from(file.text ?? file.base64, file.base64 === undefined ? 'utf8' : 'base64'));
  const { instances, skipped } = readIncidents(root);
  assert.deepEqual(instances.map(item => ({ ...item, health: item.health?.state ?? null, records: item.records.map(record => record.id) })), fixtures.tree.instances);
  assert.deepEqual(skipped, fixtures.tree.skipped);
});

test('the reader follows no links, stops at 1 MiB and accepts a root that does not exist', { skip: process.platform === 'win32' }, context => {
  const root = scratch(context), outside = scratch(context), { producer, instance, id } = fixtures.base['not-receiving'];
  assert.deepEqual(readIncidents(path.join(root, 'none')), { instances: [], skipped: [] });
  const health = JSON.stringify(fixtures.base['plugin-health']), record = JSON.stringify(fixtures.base['not-receiving']);
  write(healthFile(root, producer, instance), health.padEnd(1024 * 1024));
  write(path.join(outside, 'record.json'), record);
  mkdirSync(path.dirname(recordFile(root, producer, instance, id)));
  symlinkSync(path.join(outside, 'record.json'), recordFile(root, producer, instance, id));
  mkdirSync(recordFile(root, producer, instance, 'folder'));
  write(healthFile(outside, producer, 'linked'), health);
  symlinkSync(path.dirname(healthFile(outside, producer, 'linked')), path.join(root, 'producers', producer, 'linked'));
  // A linked `records` folder is not followed either, and one file without read access hides nothing.
  symlinkSync(path.dirname(recordFile(root, producer, instance, id)), path.join(outside, 'records'));
  mkdirSync(path.join(root, 'producers', producer, 'other'));
  symlinkSync(path.join(outside, 'records'), path.join(root, 'producers', producer, 'other', 'records'));
  const locked = recordFile(root, producer, instance, 'locked'), refuses = process.getuid() !== 0;
  write(locked, record);
  chmodSync(locked, 0o000);
  let found = readIncidents(root);
  assert.deepEqual(found.instances.map(item => [item.instance, item.health?.state, item.records.length]), [['other', undefined, 0], [instance, 'active', 0]]);
  assert.deepEqual(found.skipped.map(item => [path.basename(item.file), item.errors]), [['folder.json', ['(file): not_regular']], [`${id}.json`, ['(file): not_regular']],
    ['locked.json', [refuses ? '(file): unreadable' : '(file): wrong_place']]]);
  write(healthFile(root, producer, instance), health.padEnd(1024 * 1024 + 1));
  found = readIncidents(root);
  assert.equal(found.instances[1].health, null);
  assert.deepEqual(found.skipped[0].errors, ['(file): too_large']);
});

// The plugin is no notifier, so it only makes sure that these cases are made of valid files.
test('the shared cases about what may be announced hold valid files', () => {
  assert.ok(fixtures.announcing.length >= 25);
  for (const { name, instances } of fixtures.announcing) {
    for (const { producer, instance, health, records } of instances) {
      for (const [file, checkFile] of [...(health ? [[build(health), checkHealth]] : []), ...records.map(record => [build(record), checkRecord])]) {
        assert.deepEqual([checkFile(file), file.producer, file.instance], [[], producer, instance], name);
      }
    }
  }
});

test('every shared root case, also through links', { skip: process.platform === 'win32' }, async context => {
  const folder = scratch(context), fill = text => text.replaceAll('{scratch}', folder);
  for (const name of fixtures.root.folders) mkdirSync(path.join(folder, name), { recursive: true });
  for (const [name, target] of Object.entries(fixtures.root.links)) symlinkSync(target, path.join(folder, name));
  for (const { name, home, override, opens } of fixtures.root.cases) {
    await context.test(name, () => {
      const root = () => incidentsRoot({ env: { [ROOT_OVERRIDE]: fill(override) }, home: fill(home) });
      if (opens === null) assert.throws(root, { code: 'unsafe_incidents_root' });
      else assert.equal(root(), fill(opens));
    });
  }
});

test('without an entry in the account database there is no root, whatever HOME says', context => {
  const restore = () => { context.mock.restoreAll(); syncBuiltinESMExports(); };
  context.after(restore);
  for (const lookup of [() => { throw new Error('no entry'); }, () => ({ homedir: '' })]) {
    context.mock.method(os, 'userInfo', lookup);
    syncBuiltinESMExports();
    for (const env of [{ HOME: '/elsewhere' }, { HOME: '/elsewhere', [ROOT_OVERRIDE]: '/tmp/incidents' }]) assert.throws(() => incidentsRoot({ env }), { code: 'no_account_home' });
    restore();
  }
});

test('the root comes from the account, and no other setting moves it', () => {
  const real = path.join(userInfo().homedir, '.local', 'state', 'incidents', 'v1');
  assert.equal(incidentsRoot({ env: {} }), real);
  assert.equal(incidentsRoot({ env: { HOME: '/elsewhere', PASEO_ROOMS_HOME: '/elsewhere', XDG_STATE_HOME: '/elsewhere' } }), real);
});
