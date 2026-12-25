// The page of the owner: what the plugin tells it, the words it shows, and what the page file may not contain.
// How it looks and how it behaves in a browser is checked by scripts/page-check.mjs.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { isDark, partsOf, viewOf } from '../client/view.mjs';
import { agents, runRooms, withPaseo } from '../test-support/plugin.mjs';

const [a, b] = agents;
const them = { id: 'person-1', name: 'Robin', kind: 'human' };
const at = '2030-01-02T10:00:00.000Z', now = '2030-01-02T12:00:00.000Z';

/** A list as the plugin gives it, with one incoming message and one row; `row` and `message` change them. */
function answerOf({ row = {}, message = {}, list = {}, connection = {}, ...rest } = {}) {
  const asked = { id: 'message-1', direction: 'in', from: them, at, text: 'One?\nTwo?', reply_to: null, split: null, cues: 0, steps: [{ step: 'received', state: 'known', at }], answers: [], ...message };
  return {
    version: 1, connections: [{ agent_id: a, room_name: 'Greenhouse', state: 'running', faults: [], handover: {}, ...connection }], agent: a, error: null,
    list: { version: 1, as_of: now, agent_id: a, room: { name: 'Greenhouse' }, me: { id: 'me', name: a }, looked_at: { messages: 1, from: at, complete: true, files_left_out: 0, notices_left_out: 0, older_gone: 0, older_not_loaded: 0 },
      problems: { damaged: 0, unsaved: null }, messages: { [asked.id]: asked },
      rows: [{ id: 'message-1/1', message: 'message-1', part: 1, parts: 1, group: 'us', kind: 'unknown', line: 'One? Two?', line_from: 'first_words', quote: null, until: null, state: 'open', by: null, at: null, answered: null, now: 'received', ...row }], ...list },
    ...rest,
  };
}
const rowOf = change => viewOf(answerOf(change)).groups.flatMap(group => group.rows)[0];
const faultOf = change => viewOf(answerOf(change)).fault;

test('the page gets the list that the command prints, and closes and reopens as they do', async t => {
  const { root, room, plugin } = await withPaseo(t), { read, mark } = plugin.calls;
  const id = await room.post('postMessage', 'Could you look?', { senders: { author: them } });
  const printed = async (...args) => JSON.parse((await runRooms(root, args)).stdout), { version, connections, agent, list, error } = await read({});
  assert.deepEqual([version, error, agent, connections.map(item => [item.agent_id, item.room_name, item.state])], [1, null, agents[0], agents.map(id => [id, 'Fake room', 'running'])]);
  assert.deepEqual((await read({ agent: b })).agent, b);
  assert.deepEqual((await read({ agent: 'nobody' })).agent, agent);
  assert.deepEqual({ ...list, as_of: 0 }, { ...await printed('requests', agent), as_of: 0 });

  assert.equal((await mark({ agent, row: `${id}/1`, state: 'closed', name: 'Kim' })).error, null);
  const [closed] = (await printed('requests', agent)).rows;
  assert.deepEqual([closed.state, closed.by], ['closed', { kind: 'person', name: 'Kim' }]);
  assert.equal((await mark({ agent, row: `${id}/1`, state: 'open', name: 'Kim' })).error, null);
  assert.equal((await printed('requests', agent)).rows[0].state, 'open');

  const refused = await mark({ agent, row: 'nothing/1', state: 'closed', name: 'Kim' });
  assert.equal(refused.result, null);
  assert.match(refused.error.code, /^[a-z_]+$/);
  assert.ok(refused.error.message && !refused.error.message.includes(refused.error.code));
  assert.ok((await mark({ agent, row: `${id}/1`, state: 'closed', name: ' ' })).error);
  assert.equal(room.posted.length, 0);
});

test('without a connection, or while the plugin stops, the page gets no list and the reason', async t => {
  const { root, plugin } = await withPaseo(t);
  for (const agent of agents) assert.equal((await runRooms(root, ['disconnect', agent])).code, 0);
  assert.deepEqual(await plugin.calls.read({}), { version: 1, connections: [], agent: null, list: null, error: null });
  assert.ok((await plugin.calls.mark({ agent: a, row: 'x/1', state: 'closed', name: 'Kim' })).error.message);
  await plugin.cleanup();
  assert.equal((await plugin.calls.read({})).error.code, 'plugin_stopping');
});

test('a step that nobody can see is called not visible, with the reason', () => {
  const steps = [{ step: 'received', state: 'known', at }, { step: 'with_our_agent', state: 'not_visible', at: null, reason: 'not_recorded' },
    { step: 'with_their_agent', state: 'not_visible', at: null, reason: 'needs_room_service' }];
  const shown = viewOf(answerOf({ message: { steps } })).messages['message-1'].steps;
  assert.deepEqual(shown.map(({ tone, when }) => [tone, when]), [['lit', '10:00:00 UTC'], ['grey', 'not visible yet'], ['grey', 'not visible yet']]);
  assert.match(shown[2].proof, /only the room service/);
  assert.doesNotMatch(JSON.stringify(shown), /not read|unread|not seen/i);
  const picked = viewOf(answerOf({ message: { steps: [{ step: 'picked_up_by_our_program', state: 'known', at, at_is: 'latest' }] } })).messages['message-1'].steps[0];
  assert.deepEqual([picked.name, picked.tone, picked.when], ['Picked up by our program', 'lit', 'at the latest 10:00:00 UTC']);
  const given = viewOf(answerOf({ message: { steps: [{ step: 'with_our_agent', state: 'not_visible', at: null, reason: 'not_proven', given_at: at }] } })).messages['message-1'].steps[0];
  assert.deepEqual([given.tone, given.proof], ['grey', '(given 10:00:00 UTC, not yet shown by a completed turn)']);
});

test('each kind of row says how it stands and offers what fits', () => {
  const labels = change => rowOf(change).actions.map(({ label, state }) => `${label}>${state}`), person = { kind: 'person', name: 'Kim' };
  assert.deepEqual(labels(), ['Close>closed']);
  assert.deepEqual(labels({ row: { kind: 'hold', group: 'hold' } }), ['No longer applies>closed']);
  assert.deepEqual(labels({ row: { state: 'closed', by: person, at, group: 'rest' } }), ['Reopen>open']);
  const answer = { id: 'message-2', at: now, linked: true, recorded: [1] };
  assert.deepEqual(labels({ row: { answered: { id: 'message-2', by: 'agent', at: now }, group: 'rest', now: 'answered' }, message: { answers: [answer] } }), ['Reopen>open', 'Close>closed']);

  // The agent may have missed a request, so a person can put such a message on the list.
  const split = { by: 'agent', at, requests: 0 };
  assert.deepEqual(labels({ row: { kind: 'none', group: 'rest', parts: 0 }, message: { split } }), ['Reopen>open']);
  const back = rowOf({ row: { by: person, at }, message: { split } });
  assert.deepEqual([back.actions[0].label, back.status.lead, back.status.name, back.note], ['Close', 'Reopened by ', 'Kim', 'Our agent found no request here. A person has reopened or closed it, and that counts.']);
  const shut = rowOf({ row: { state: 'closed', by: person, at, group: 'rest' }, message: { split } });
  assert.deepEqual([shut.closed, shut.note, shut.source], [{ by: 'Kim', at: '2 Jan 10:00' }, back.note, 'First line (not split)']);

  assert.deepEqual(rowOf({ row: { state: 'closed', by: person, at, group: 'rest' } }).closed, { by: 'Kim', at: '2 Jan 10:00' });
  assert.deepEqual(rowOf({ row: { state: 'closed', by: person, at: '2030-01-01T09:05:00.000Z', group: 'rest' } }).closed, { by: 'Kim', at: '1 Jan 09:05' });
  assert.equal(rowOf({ row: { part: 2, parts: 3 } }).part, '2 of 3');
  assert.equal(rowOf().part, '');
  // A reply closes nothing, and a closed row is not called open.
  assert.match(rowOf({ row: { now: 'reply_sent' }, message: { answers: [answer] } }).current, /still open/);
  assert.doesNotMatch(rowOf({ row: { now: 'reply_sent', state: 'closed', by: person, at, group: 'rest' }, message: { answers: [answer] } }).current, /open/);
});

test('every row says when it was posted, with the date, and how long ago', () => {
  const row = (posted, change) => rowOf({ row: change, message: { at: posted } }), age = (...args) => row(...args).age;
  const times = ['2030-01-02T12:00:00.000Z', '2030-01-02T11:00:01.000Z', '2030-01-02T11:00:00.000Z', '2030-01-01T12:00:00.000Z', '2029-12-31T12:00:01.000Z', '2029-12-31T12:00:00.000Z', '2029-12-20T12:00:00.000Z', '2030-01-02T12:30:00.000Z'];
  assert.deepEqual(times.map(posted => age(posted)?.text), ['0 min', '59 min', '1 h', '24 h', '47 h', '2 d', '13 d', undefined]);
  assert.deepEqual([row('2030-01-02T09:05:07.000Z').time, row('2029-12-20T12:00:00.000Z').time, row('2030-01-02T09:05:07.000Z').readableTime], ['2 Jan 09:05', '20 Dec 2029 12:00', '2 January 2030, 09:05:07 UTC']);
  assert.equal(age('2030-01-02T11:00:00.000Z').title, 'Posted 1 hour ago and still open');
  for (const change of [{ group: 'them' }, { group: 'hold', kind: 'hold' }]) assert.equal(age('2029-12-20T12:00:00.000Z', change).title, 'Posted 13 days ago and still open');
  for (const change of [{ group: 'rest', kind: 'none' }, { group: 'rest', state: 'closed', by: { kind: 'person', name: 'Kim' }, at }]) assert.deepEqual(age('2029-12-20T12:00:00.000Z', change), { text: '13 d', title: 'Posted 13 days ago' });
});

test('an id is short, and the full one goes with it', () => {
  const full = '0123abcd-1111-4222-8333-444455556666', id = { short: '0123abcd', full };
  const view = viewOf(answerOf({ message: { id: full, reply_to: full, answers: [{ id: full, at: now, linked: true, recorded: [] }] }, row: { message: full, now: 'reply_sent_still_open' } })), [row] = view.groups[0].rows;
  assert.deepEqual([row.messageId, view.messages[full].replyTo, row.replies.items[0].id], [id, id, id]);
});

test('without a list the page never says that nothing waits', () => {
  for (const view of [viewOf(null), viewOf(null, { failed: true }), viewOf({ ...answerOf(), list: null, error: { code: 'room_unavailable', message: 'The room does not answer.' } })]) {
    assert.deepEqual(view.groups.map(group => [group.count, group.empty]), Array(4).fill(['?', 'Not known now.']));
  }
  assert.equal(viewOf(null).notice, 'Loading…');
  assert.equal(viewOf(null, { failed: true }).fault.text, 'Paseo does not answer, so there is no list now.');
  assert.equal(viewOf({ version: 1, connections: [], agent: null, list: null, error: null }).notice, 'No agent on this computer is connected to a room.');
});

test('while Paseo does not answer, the faults that were known stay beside the old list', () => {
  const { fault } = viewOf(answerOf({ connection: { state: 'reconnecting' } }), { failed: true });
  assert.equal(fault.badge, '2 faults');
  assert.match(fault.text, /^Paseo does not answer, so this list may be old\. .*interrupted/);
});

test('a time of another year says the year, also inside an opened row', () => {
  const { status } = rowOf({ row: { state: 'closed', by: { kind: 'person', name: 'Kim' }, at: '2029-12-20T12:00:00.000Z', group: 'rest' } });
  assert.match(status.rest, /20 December 2029 12:00:00 UTC/);
});

test('what makes the list less certain is a fault', () => {
  assert.equal(faultOf().isHealthy, true);
  const faults = [[{ connection: { state: 'reconnecting' } }, /interrupted/], [{ connection: { state: 'something_new' } }, /something_new/], [{ connection: { faults: ['local.polling_stopped'] } }, /stopped checking/],
    [{ connection: { handover: { unread: 2 } } }, /2 messages were/], [{ list: { problems: { damaged: 1, unsaved: null } } }, /damaged/], [{ list: { problems: { damaged: 0, unsaved: 'ENOSPC' } } }, /could not be saved/],
    [{ list: { looked_at: { messages: 1, from: at, complete: false, files_left_out: 0, notices_left_out: 0, older_gone: 0, older_not_loaded: 1 } } }, /not complete/]];
  for (const [change, expected] of faults) {
    const fault = faultOf(change);
    assert.deepEqual([fault.isHealthy, fault.badge], [false, 'Fault'], String(expected));
    assert.match(fault.text, expected);
  }
  assert.match(viewOf(answerOf(), { failed: true }).fault.text, /may be old/);
  assert.equal(viewOf(answerOf(), { failed: true }).groups[0].rows.length, 1);
});

test('the page suggests the person who closed or reopened something last', () => {
  assert.equal(viewOf(answerOf()).person, '');
  assert.equal(viewOf(answerOf({ row: { by: { kind: 'person', name: 'Kim' }, at } })).person, 'Kim');
});

test('a long view arrives whole in parts that Paseo takes', () => {
  const text = '\u0436"\\\u2028'.repeat(300000), parts = partsOf(viewOf(answerOf({ message: { text } })));
  assert.ok(parts.length > 1);
  for (const part of parts) assert.ok(Buffer.byteLength(JSON.stringify(part)) < 4_000_000);
  assert.deepEqual(parts.map(({ index, total }) => [index, total]), parts.map((_part, index) => [index, parts.length]));
  assert.equal(JSON.parse(parts.map(part => part.text).join('')).messages['message-1'].text, text);
});

test('the page follows the colours of the app', () => {
  assert.deepEqual(['#101319', '#fff', '#171c25ff', 'rgb(250, 250, 250)', 'rgba(16, 19, 25, 1)', undefined].map(isDark), [true, false, true, false, true, false]);
});

test('the page file loads nothing from elsewhere and never makes HTML of a text', () => {
  const page = readFileSync(new URL('../client/page.html.txt', import.meta.url), 'utf8');
  assert.doesNotMatch(page, /https?:|\/\/[a-z0-9-]+\.[a-z]|url\(|@import|<link|<img|<iframe|\bsrc\s*=/i);
  assert.doesNotMatch(page, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\b|new Function|DOMParser|\bfetch\b|XMLHttpRequest|WebSocket|\son[a-z]+\s*=\s*["']/);
});
