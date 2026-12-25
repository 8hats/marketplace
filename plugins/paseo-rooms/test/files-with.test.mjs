import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { filesWith } from '../test-support/files-with.mjs';
import { scratch } from '../test-support/storage.mjs';

function fixture(t) {
  const root = scratch(t);
  mkdirSync(path.join(root, 'seat'), { recursive: true });
  const temp = path.join(root, 'seat', 'record.json.id.tmp');
  writeFileSync(temp, 'invitation');
  return { root, temp };
}

test('a rename between listing and reading exposes the invitation under its new name', t => {
  const { root, temp } = fixture(t);
  const hits = filesWith(root, 'invitation', file => {
    if (file === temp) renameSync(temp, path.join(root, 'seat', 'record.json'));
    return readFileSync(file);
  });
  assert.deepEqual(hits, ['seat/record.json']);
});

test('the scan finds the decoy and reports no matches for absent text', t => {
  const { root } = fixture(t);
  writeFileSync(path.join(root, 'daemon.log'), 'a decoy here');
  assert.deepEqual(filesWith(root, 'decoy'), ['daemon.log']);
  assert.deepEqual(filesWith(root, 'absent'), []);
});

test('a read error other than ENOENT fails immediately', t => {
  const { root } = fixture(t);
  const denied = Object.assign(new Error('denied'), { code: 'EACCES' });
  let calls = 0;
  assert.throws(() => filesWith(root, 'invitation', () => { calls++; throw denied; }), error => error === denied);
  assert.equal(calls, 1);
});

test('repeated disappearances fail the scan after a bounded number of passes', t => {
  const { root } = fixture(t);
  let calls = 0;
  assert.throws(() => filesWith(root, 'invitation', () => {
    assert.ok(++calls <= 5);
    throw Object.assign(new Error('gone'), { code: 'ENOENT' });
  }), /files disappeared.*5 passes/);
  assert.equal(calls, 5);
});
