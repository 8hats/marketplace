// While the list of given messages cannot be read or saved, an incident record says so, and it closes once the list works again.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { handoverOf, LocalFaults } from '../server/faults.mjs';
import { Handover } from '../server/handover.mjs';
import { checkRecord, readIncidents } from '../server/incidents.mjs';
import { SERVER_NAME } from '../server/shims.mjs';
import { incidents, SERVER_ID } from '../test-support/plugin.mjs';
import { scratch, stopBeforeRemoval } from '../test-support/storage.mjs';

const a = 'agent-a', ID = '00000000-0000-4000-8000-000000000001', MINUTE = 60000, FAILED = 'local.wake_failed', UNKNOWN = 'list-of-given-messages';
const codes = record => record?.causes.filter(cause => cause.current).map(cause => cause.code) ?? [];
const notAsRoot = { skip: process.platform === 'win32' || process.getuid?.() === 0 };

/** The real list and the real records of one connection, with one tick a minute. Nothing is unread in the room. */
function watch(t, messages) {
  const root = scratch(t), folder = path.join(root, 'handover'), file = path.join(folder, `${ID}.json`), begin = Date.now(), lines = [];
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  stopBeforeRemoval(t, () => { chmodSync(folder, 0o700); if (existsSync(file)) chmodSync(file, 0o600); });
  writeFileSync(file, JSON.stringify({ version: 1, messages }), { mode: 0o600 });
  const connection = { connection_id: ID }, bindings = { connections: () => [connection] };
  const handover = new Handover({ root, bindings, log: line => lines.push(line) }), faults = new LocalFaults({ root: incidents(root), instance: SERVER_ID, tickSeconds: 60 });
  const wakes = { failed: () => [], held: () => [], missing: () => [], unreadMessages: () => [] }, seat = { client: { row: { staged: [] } } };
  const records = () => readIncidents(incidents(root)).instances.flatMap(item => item.records);
  const tick = minute => {
    const now = begin + minute * MINUTE;
    faults.evaluate([{ target: a, labels: {}, expected: true, polling: { good_at: now, failing: false, stopped: false, inbox_full: false }, handover: handoverOf({ handover, wakes, agentId: a, connection, seat, now }) }], now);
    for (const record of records()) assert.deepEqual(checkRecord(record), []);
    return records().find(record => record.state === 'open') ?? null;
  };
  return { folder, file, handover, lines, records, tick, run: (first, last) => { let record = null; for (let minute = first; minute <= last; minute++) record = tick(minute); return record; } };
}
const given = (change = {}) => ({ id: 'm1', sha256: 'x', unproven: 0, since: new Date().toISOString(), seq: 1, ...change });

describe('a record while the list of given messages does not work', notAsRoot, () => {
test('a list that cannot be read is a fault at the next tick, and the record closes ten minutes after it can be read again', t => {
  const { file, tick, run, records } = watch(t, [given()]);
  assert.equal(tick(0), null);
  chmodSync(file, 0);
  const record = tick(1);
  assert.deepEqual([record.kind, codes(record), record.card.fields.messages, record.alert.hold_reason], ['handover-failed', [FAILED], 1, null]);
  assert.equal(record.alert.eligible_at, record.opened_at, 'it may be told at once');
  assert.deepEqual(record.evidence.messages.map(item => item.id), [UNKNOWN]);
  assert.equal(run(2, 60).id, record.id);
  chmodSync(file, 0o600);
  const readable = tick(61);
  assert.deepEqual([codes(readable), readable.alert.hold_reason], [[], 'clearing']);
  assert.equal(run(62, 71), null);
  assert.deepEqual(records().map(item => [item.id, item.state]), [[record.id, 'recovered']]);
});

test('a list that could not be saved once is no fault any more when it can be saved again, although nothing new is given', t => {
  const { folder, file, handover, tick, run, records } = watch(t, [given()]);
  chmodSync(folder, 0o500);
  assert.throws(() => handover.dropHistory(a, ID, 1), { code: 'list_not_saved' });
  const { id } = tick(1);
  assert.deepEqual(codes(run(2, 20)), [FAILED], 'it lasts while the folder is as it is');
  chmodSync(folder, 0o700);
  assert.deepEqual(codes(tick(21)), []);
  assert.equal(run(22, 31), null);
  assert.deepEqual(records().map(item => [item.id, item.state]), [[id, 'recovered']]);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).messages.map(item => item.id), ['m1'], 'the list itself is as it was');
});

test('a proof that cannot be saved at the end of a turn is a fault at the next tick', async t => {
  const { folder, handover, tick, lines } = watch(t, [given({ turn: 'turn-1' })]);
  chmodSync(folder, 0o500);
  handover.turnEnded({ agents: { ref: () => ({ timeline: { refetch: async () => ({ entries: [{ turnId: 'turn-1', item: { type: 'user_message', text: 'Hi' } }], hasOlder: false }) } }) } }, a, 'turn-1', { kind: 'completed' });
  assert.equal(await handover.isChecked(a), true);
  assert.match(lines.join('\n'), /could not check which messages a turn received code=EACCES/);
  assert.deepEqual(codes(tick(1)), [FAILED]);
  chmodSync(folder, 0o700);
  assert.deepEqual(codes(tick(2)), []);
});

test('a proof that is found and cannot be saved is a fault at the next tick, until it is saved', async t => {
  const text = 'The tulips are here', { folder, file, handover, tick, lines } = watch(t, [given({ turn: 'turn-1', sha256: createHash('sha256').update(text).digest('hex') })]);
  const saved = () => JSON.parse(readFileSync(file, 'utf8')).messages;
  const answer = { turnId: 'turn-1', item: { type: 'tool_call', status: 'completed', mcp: { server: SERVER_NAME, tool: 'ac_messages' }, detail: { messages: [{ wire_id: 'm1', text }] } } };
  const paseo = { agents: { ref: () => ({ timeline: { refetch: async () => ({ entries: [answer], hasOlder: false }) } }) } };
  chmodSync(folder, 0o500);
  handover.turnEnded(paseo, a, 'turn-1', { kind: 'completed' });
  assert.equal(await handover.isChecked(a), true);
  assert.match(lines.join('\n'), /could not check which messages a turn received code=EACCES/);
  assert.deepEqual(codes(tick(1)), [FAILED]);
  assert.equal(saved().length, 1);
  chmodSync(folder, 0o700);
  assert.deepEqual(codes(tick(2)), []);
  // The same proof on a list that can be saved, to show that it is one.
  handover.turnEnded(paseo, a, 'turn-1', { kind: 'completed' });
  assert.equal(await handover.isChecked(a), true);
  assert.deepEqual(saved(), []);
});
});

test('a plugin that is stopping does not report a list that cannot be saved', t => {
  const { handover, tick } = watch(t, [given()]);
  handover.close();
  assert.equal(handover.look(a, ID).unsaved, null);
  assert.equal(tick(1), null);
});
