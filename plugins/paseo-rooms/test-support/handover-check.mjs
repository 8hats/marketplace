import assert from 'node:assert/strict';

export const isReminder = item => item.event === 'turn started' && item.text.includes('[Paseo Rooms] Reminder: ');
export const notices = events => events.filter(item => item.event === 'turn started' && item.text.includes('[Paseo Rooms]'));

export function checkRecovery(events, text, what) {
  const turns = notices(events), reads = events.filter(item => item.event === 'read');
  assert.deepEqual([turns.length, reads.length], [1, 1], `${what}: exactly one notice and one read`);
  const [answer] = reads;
  const turn = events.slice(0, events.indexOf(answer)).findLast(item => item.event === 'turn started' || item.event === 'turn finished');
  assert.equal(turn, turns[0], `${what}: the notice caused the read`);
  assert.deepEqual([answer.texts, answer.repeats], [[text], 1], what);
  return { kind: isReminder(turns[0]) ? 'reminder' : 'ordinary', notice: turns[0].text, repeated: answer.texts };
}
