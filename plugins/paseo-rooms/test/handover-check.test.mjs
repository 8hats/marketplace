import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkRecovery, isReminder, notices } from '../test-support/handover-check.mjs';

const ordinary = { event: 'turn started', text: '[Paseo Rooms] 1 new message' };
const reminder = { event: 'turn started', text: '[Paseo Rooms] Reminder: 1 message' };
const other = { event: 'turn started', text: 'read something' };
const read = { event: 'read', texts: ['lost'], repeats: 1 };
const check = events => checkRecovery(events, 'lost', 'no-text');

test('a queued ordinary notice can recover a loss without proving a reminder', () => {
  assert.equal(check([ordinary, read]).kind, 'ordinary');
  assert.equal([ordinary, read].some(isReminder), false);
});

test('a reminder can recover the same loss', () => {
  assert.equal(check([reminder, read]).kind, 'reminder');
  assert.equal([reminder, read].some(isReminder), true);
});

for (const [fault, events] of [
  ['no notice', [other, read]],
  ['two notices', [ordinary, read, reminder]],
  ['wrong text', [reminder, { ...read, texts: ['other'] }]],
  ['no repeat', [reminder, { ...read, repeats: 0 }]],
  ['extra read', [reminder, read, read]],
  ['read before the notice', [read, reminder]],
  ['read in another turn', [reminder, other, read]],
]) test(`recovery rejects ${fault}`, () => assert.throws(() => check(events), assert.AssertionError));

test('an unreadable message must stay quiet after either kind of recovery', () => {
  for (const previous of [ordinary, reminder]) {
    const events = [previous, read], start = events.length;
    events.push(other, { event: 'read', texts: [null] });
    assert.equal(notices(events.slice(start)).length, 0);
    for (const extra of [ordinary, reminder]) assert.equal(notices([...events.slice(start), extra]).length, 1);
  }
});
