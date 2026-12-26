import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { authenticate, shimSettings } from '../server/shims.mjs';
import { Bindings, checkBindings, prepareStorage, seatDirectory, storageRoot } from '../server/storage.mjs';
import { scratch } from '../test-support/storage.mjs';

const id = '00000000-0000-4000-8000-000000000001';
const connection = { connection_id: id, room_id: 'room-1', room_name: 'Release 12' };
const mode = file => statSync(file).mode & 0o777;

test('the storage folder is configurable and private', t => {
  assert.equal(storageRoot({ env: {}, home: '/home/x' }), '/home/x/.local/share/paseo-rooms');
  assert.equal(storageRoot({ env: { PASEO_ROOMS_HOME: '/srv/rooms' } }), '/srv/rooms');
  // The connector takes only absolute paths as folders to protect.
  for (const name of ['rooms', './rooms', '../rooms', '~/rooms', '']) assert.throws(() => storageRoot({ env: { PASEO_ROOMS_HOME: name } }), { code: 'unsafe_storage_root' });
  for (const home of ['home/x', '.', '']) assert.throws(() => storageRoot({ env: {}, home }), { code: 'unsafe_storage_root' });
  assert.equal(storageRoot({ env: { PASEO_ROOMS_HOME: '/srv/x/../rooms' } }), '/srv/rooms');
  const root = scratch(t);
  prepareStorage(root);
  for (const name of ['', 'seats', 'runtime', 'shims']) assert.equal(mode(path.join(root, name)), 0o700);
});

test('a folder open to others or reached by a link is refused and not changed', t => {
  const root = scratch(t);
  mkdirSync(root, { mode: 0o755 });
  chmodSync(root, 0o755);
  assert.throws(() => prepareStorage(root), { code: 'unsafe_storage_root' });
  assert.equal(mode(root), 0o755);
  const link = `${root}-link`;
  symlinkSync(root, link);
  assert.throws(() => prepareStorage(link), { code: 'unsafe_storage_root' });
});

test('a link above the storage folder is refused before anything is created', t => {
  const root = scratch(t), target = path.join(root, 'target'), link = path.join(root, 'link');
  mkdirSync(target, { recursive: true, mode: 0o700 });
  symlinkSync(target, link);
  for (const below of [['rooms'], ['deep', 'er', 'rooms']]) {
    assert.throws(() => prepareStorage(path.join(link, ...below)), { code: 'unsafe_storage_root' });
    assert.deepEqual(readdirSync(target), []);
  }
  // The same for a link inside the storage folder: nothing else is created first.
  const inside = path.join(root, 'inside');
  mkdirSync(inside, { mode: 0o700 });
  symlinkSync(target, path.join(inside, 'runtime'));
  assert.throws(() => prepareStorage(inside), { code: 'unsafe_storage_root' });
  assert.ok(!existsSync(path.join(inside, 'seats')));
});

test('storage.mjs is still the file of 0.4.1', () => {
  // A package that carries this plugin updates it only if this file is the same in both versions, as long as connections
  // are saved. If the format of the saved connections has to change, that needs a decision first; then change this hash.
  const bytes = readFileSync(new URL('../server/storage.mjs', import.meta.url));
  assert.equal(createHash('sha256').update(bytes).digest('hex'), '31424c4c1c04370b8856ec0fb06cf933832135ccb0ba55fe7cf3f93d4d11b422');
});

test('bindings.json has the version 1 format, mode 0600 and no leftovers', t => {
  const root = scratch(t);
  prepareStorage(root);
  new Bindings(root).add('agent-a', connection);
  const file = path.join(root, 'bindings.json');
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { version: 1, agents: { 'agent-a': { connections: [{ ...connection, state: 'active', announced_seq: 0 }] } } });
  assert.equal(mode(file), 0o600);
  assert.deepEqual(readdirSync(root).sort(), ['bindings.json', 'handover', 'runtime', 'seats', 'shims']);
  assert.deepEqual(new Bindings(root).list(), [{ agentId: 'agent-a', connection: { ...connection, state: 'active', announced_seq: 0 } }]);
});

test('a link or a FIFO in place of bindings.json or grant.json is refused and not followed', t => {
  const root = scratch(t);
  prepareStorage(root);
  new Bindings(root).add('agent-a', connection);
  const bindings = path.join(root, 'bindings.json');
  const grant = shimSettings(root, '/shim.mjs', 'agent-a', 'stand-in').args[1];
  const { token } = JSON.parse(readFileSync(grant, 'utf8'));
  assert.equal(authenticate(root, { agent_id: 'agent-a', token }), 'agent-a');
  // Links first: without the guard they are followed and the valid copies are read. A FIFO would
  // block the read forever instead of failing, so it comes only after the links have been refused.
  for (const file of [bindings, grant]) {
    const target = `${file}.target`;
    copyFileSync(file, target);
    renameSync(file, `${file}.saved`);
    symlinkSync(target, file);
  }
  assert.throws(() => new Bindings(root), { code: 'unsafe_file' });
  assert.throws(() => authenticate(root, { agent_id: 'agent-a', token }), { code: 'unauthorized' });
  for (const file of [bindings, grant]) {
    rmSync(file);
    execFileSync('mkfifo', ['-m', '600', file]);
  }
  assert.throws(() => new Bindings(root), { code: 'unsafe_file' });
  assert.throws(() => authenticate(root, { agent_id: 'agent-a', token }), { code: 'unauthorized' });
  // The regular files again: the refusals above were for the kind of file only.
  for (const file of [bindings, grant]) { rmSync(file); renameSync(`${file}.saved`, file); }
  assert.equal(new Bindings(root).list().length, 1);
  assert.equal(authenticate(root, { agent_id: 'agent-a', token }), 'agent-a');
});

test('one agent holds one connection, and other agents are not affected', t => {
  const root = scratch(t);
  prepareStorage(root);
  const bindings = new Bindings(root);
  bindings.add('agent-a', connection);
  const before = readFileSync(path.join(root, 'bindings.json'), 'utf8');
  assert.throws(() => bindings.assertCanConnect('agent-a'), { code: 'connection_limit_reached', room_name: 'Release 12' });
  assert.throws(() => bindings.add('agent-a', { ...connection, connection_id: id.replace('1', '2') }), { code: 'connection_limit_reached' });
  assert.equal(readFileSync(path.join(root, 'bindings.json'), 'utf8'), before);
  bindings.assertCanConnect('agent-b');
  // An agent id that is also a built-in property name is an ordinary unknown agent.
  bindings.assertCanConnect('constructor');
});

test('a file of another version or a damaged file is refused and left unchanged', t => {
  const root = scratch(t);
  prepareStorage(root);
  const file = path.join(root, 'bindings.json');
  for (const [content, code] of [['{"version":2,"agents":{}}', 'unsupported_bindings_version'], ['{"version":1', 'invalid_bindings'], ['{"version":1,"agents":[]}', 'invalid_bindings']]) {
    writeFileSync(file, content);
    assert.throws(() => new Bindings(root), { code });
    assert.equal(readFileSync(file, 'utf8'), content);
  }
});

test('a saved file over the limit of one connection is refused and left unchanged', t => {
  const root = scratch(t);
  prepareStorage(root);
  const file = path.join(root, 'bindings.json'), saved = { ...connection, state: 'active', announced_seq: 0 };
  for (const state of ['active', 'paused']) {
    const content = JSON.stringify({ version: 1, agents: { 'agent-a': { connections: [saved, { ...saved, connection_id: id.replace('1', '2'), state }] } } });
    writeFileSync(file, content);
    assert.throws(() => new Bindings(root), { code: 'connection_limit_reached' });
    assert.equal(readFileSync(file, 'utf8'), content);
  }
});

test('one connection belongs to one agent', t => {
  const root = scratch(t);
  prepareStorage(root);
  const file = path.join(root, 'bindings.json'), saved = { ...connection, state: 'active', announced_seq: 0 };
  const bindings = new Bindings(root);
  bindings.add('agent-a', connection);
  const before = readFileSync(file, 'utf8');
  assert.throws(() => bindings.add('agent-b', connection), { code: 'invalid_bindings' });
  assert.equal(readFileSync(file, 'utf8'), before);
  for (const state of ['active', 'paused']) {
    const content = JSON.stringify({ version: 1, agents: { 'agent-a': { connections: [saved] }, 'agent-b': { connections: [{ ...saved, state }] } } });
    writeFileSync(file, content);
    assert.throws(() => new Bindings(root), { code: 'invalid_bindings' });
    assert.equal(readFileSync(file, 'utf8'), content);
  }
});

test('a UUID inside an array is refused on load and add', t => {
  const root = scratch(t);
  prepareStorage(root);
  const bindings = new Bindings(root), file = path.join(root, 'bindings.json');
  bindings.add('agent-a', connection);
  const saved = readFileSync(file, 'utf8'), parsed = JSON.parse(saved);
  const malformed = { ...bindings.connections('agent-a')[0], connection_id: [id] };
  parsed.agents['agent-b'] = { connections: [malformed] };
  const content = JSON.stringify(parsed);
  writeFileSync(file, content);
  assert.throws(() => new Bindings(root), { code: 'invalid_bindings' });
  assert.equal(readFileSync(file, 'utf8'), content);
  writeFileSync(file, saved);
  assert.throws(() => bindings.add('agent-b', malformed), { code: 'invalid_bindings' });
  assert.equal(readFileSync(file, 'utf8'), saved);
});

test('each field is checked, the list may be longer later, and unknown fields are kept', () => {
  const saved = { ...connection, state: 'active', announced_seq: 0 };
  const file = connections => ({ version: 1, agents: { 'agent-a': { connections } } });
  for (const broken of [{ connection_id: '../x' }, { room_name: 1 }, { state: 'gone' }, { announced_seq: -1 }]) {
    assert.throws(() => checkBindings(file([{ ...saved, ...broken }])), { code: 'invalid_bindings' });
  }
  assert.throws(() => checkBindings(file([saved, saved])), { code: 'invalid_bindings' });
  assert.throws(() => checkBindings({ version: 1, agents: { '../x': { connections: [] } } }), { code: 'invalid_bindings' });
  const longer = file([{ ...saved, note: 'kept' }, { ...saved, connection_id: id.replace('1', '2'), state: 'paused' }]);
  assert.deepEqual(checkBindings(structuredClone(longer)), longer);
});

test('agents never share a seat folder', () => {
  assert.notEqual(seatDirectory('/r', 'a'), seatDirectory('/r', 'b'));
  assert.match(seatDirectory('/r', '../../x'), /^\/r\/seats\/[a-f0-9]{64}$/);
});
