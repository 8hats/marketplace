// The health file and the records stay below 1 MiB and valid with many connections, also with the longest names and all faults.
import assert from 'node:assert/strict';
import { mkdirSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { LocalFaults } from '../server/faults.mjs';
import { Health } from '../server/health.mjs';
import { checkHealth, checkRecord, healthFile, MAX_BYTES, readIncidents, ROOT_OVERRIDE } from '../server/incidents.mjs';
import { paseoHome } from '../test-support/plugin.mjs';
import { scratch } from '../test-support/storage.mjs';

const T = Date.parse('2026-12-17T08:00:00Z'), MINUTE = 60000;
/** The longest instance and agent id that are allowed, and names of 200 characters that take four bytes each. */
const INSTANCE = `srv_${'i'.repeat(124)}`, agentId = number => `${'a'.repeat(124)}${String(number).padStart(4, '0')}`, NAME = '🌻'.repeat(300);
/** The longest id that a record keeps as it is: 100 bytes with its quotes. */
const messageId = number => String(number).padStart(98, 'm');

/** Every fault that a connection can have at once, with `count` messages for each code. */
function broken(number, count, now) {
  const messages = Array.from({ length: count }, (_item, index) => messageId(index)), codes = ['local.wake_failed', 'local.wake_refused', 'local.body_missing'];
  return { target: agentId(number), labels: { room: NAME, seat: NAME }, expected: true,
    polling: { good_at: T, failing: true, stopped: true, inbox_full: true, expires_at: T + 60 * MINUTE },
    handover: { faults: codes.flatMap(code => messages.map(message => ({ message, code, at: now }))), unread: messages, present: new Set(messages), refusing: true } };
}
const largest = folder => Math.max(...readdirSync(folder).map(name => statSync(path.join(folder, name)).size));

for (const count of [100, 150, 1000]) test(`${count} connections with the longest names and all faults: every file is valid and below 1 MiB`, t => {
  const home = paseoHome(scratch(t)), root = path.join(path.dirname(home), 'incidents');
  mkdirSync(home, { recursive: true });
  writeFileSync(path.join(home, 'server-id'), INSTANCE);
  const lines = [], log = line => { if (!line.startsWith('record id=')) lines.push(line); };
  const faults = new LocalFaults({ root, instance: INSTANCE, tickSeconds: 60, log });
  // A tick of the plugin writes the records first and the health file after them.
  const health = new Health({ env: { PASEO_HOME: home, [ROOT_OVERRIDE]: root }, log, seats: () => {
    for (const minute of [0, 2, 4, 6, 8, 10]) { const now = T + minute * MINUTE; faults.evaluate(Array.from({ length: count }, (_item, number) => broken(number, number === 0 ? 2600 : 10, now)), now); }
    return Array.from({ length: count }, (_item, number) => ({ seat: agentId(number), expected: false, reason: 'agent_archived', last_successful_poll: new Date(T).toISOString() }));
  } });
  t.after(() => health.stop());
  health.start();
  assert.deepEqual(lines, []);
  const file = healthFile(root, 'paseo-rooms', INSTANCE), folder = path.join(path.dirname(file), 'records'), { instances, skipped } = readIncidents(root);
  assert.deepEqual([skipped, instances.length], [[], 1]);
  const [{ health: read, records }] = instances;
  assert.deepEqual([checkHealth(read), read.seats.length, records.length, readdirSync(folder).length], [[], count, 2 * count, 2 * count]);
  for (const record of records) assert.deepEqual(checkRecord(record), []);
  const all = { 'not-receiving': 4, 'handover-failed': 3 };
  for (const { kind, causes } of records) assert.equal(causes.filter(cause => cause.current).length, all[kind], kind);
  const bytes = { health: statSync(file).size, record: largest(folder) };
  t.diagnostic(`${count} connections: health.json ${bytes.health} bytes, largest record ${bytes.record} bytes, limit ${MAX_BYTES}`);
  assert.ok(bytes.health < MAX_BYTES && bytes.record < MAX_BYTES, JSON.stringify(bytes));
});
