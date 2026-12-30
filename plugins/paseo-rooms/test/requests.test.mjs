import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { countCues, firstWords, Requests, TIMES_MS } from '../server/requests.mjs';
import { Bindings, SEAT_DISCONNECTING } from '../server/storage.mjs';
import { talk } from '../test-support/example-talk.mjs';
import { fakeAuthor } from '../test-support/fake-room.mjs';
import { agents, openRequest, runRooms, start, withPaseo } from '../test-support/plugin.mjs';
import { ShimClient } from '../test-support/shim.mjs';
import { readRecord, scratch, stopBeforeRemoval, until } from '../test-support/storage.mjs';

const [a, b] = agents, tool = 'room_requests_record';
const other = fakeAuthor('person-1', 'Robin', { kind: 'human' });
const file = ({ root, ids }) => path.join(root, 'requests', `${ids[a]}.json`);
/** The saved marks. The plugin saves the time of a hand-over shortly after the answer, so there may be no file yet. */
const saved = context => (existsSync(file(context)) ? JSON.parse(readFileSync(file(context), 'utf8')).messages : {});
const stepOf = (message, step) => message.steps.find(item => item.step === step);

/** Reads until something comes: the connector saves a new message a moment before it gives it out. */
async function readNew(shim) {
  let answer;
  await until(async () => (answer = await shim.call('ac_messages')).messages.length > 0, 'a message to read');
  return answer;
}

/** Agent `a` with its tools. `theirs` and `ours` post a message, `list` reads the list as the owner does. */
async function open(t) {
  const context = await withPaseo(t, {}, { roomOptions: { joinEvents: true } }), { root, room, ids, plugin, paseo } = context;
  const { mcpServers } = await plugin.hooks['agent.open.before']({ request: openRequest(a) }, { paseo: paseo.api });
  const shim = new ShimClient(mcpServers['paseo-rooms']);
  stopBeforeRemoval(t, () => shim.close());
  await shim.open();
  const me = fakeAuthor(readRecord(root, a, ids[a]).agent_id, a);
  // Two messages never get the same time, so that their order is certain.
  const post = async (author, text, reply) => { await delay(2); return room.post('postMessage', text, { senders: { author, ...(reply && { reply_to: { kind: 'message', id: reply } }) } }); };
  const list = async () => {
    const { code, stdout, stderr } = await runRooms(root, ['requests', a]);
    assert.deepEqual([code, stderr], [0, '']);
    return JSON.parse(stdout);
  };
  return {
    ...context, shim, me, list, theirs: (text, reply) => post(other, text, reply), ours: (text, reply) => post(me, text, reply),
    row: async id => (await list()).rows.find(row => row.id === id), record: args => shim.call(tool, args),
    rooms: (...args) => runRooms(root, args),
  };
}

test('a message that nobody split is one row with its first words, open until a person closes it', async t => {
  const { list, theirs, ours, me } = await open(t), before = Date.now();
  const asked = await theirs('# Hello\n\nCould you look at **this**?\nSecond line'), told = await ours('Merge nothing yet.');
  const { version, as_of, agent_id, room, me: self, looked_at, problems, rows, messages } = await list();
  assert.deepEqual([version, agent_id, room, self, problems], [1, a, { name: 'Fake room' }, { id: me.id, name: a }, { damaged: 0, unsaved: null }]);
  assert.ok(Date.parse(as_of) >= before);
  assert.deepEqual(looked_at, { messages: 2, from: messages[asked].at, complete: true, files_left_out: 0, notices_left_out: 0, older_gone: 0, older_not_loaded: 0 });
  assert.deepEqual(rows.map(row => [row.id, row.group, row.kind, row.line, row.line_from, row.state, row.part, row.parts, row.now]), [
    [`${told}/1`, 'unsorted', 'unknown', 'Merge nothing yet.', 'first_words', 'open', 1, 1, 'in_the_room'],
    [`${asked}/1`, 'unsorted', 'unknown', 'Hello Could you look at **this**? Second line', 'first_words', 'open', 1, 1, 'received'],
  ]);
  assert.equal(messages[asked].text, '# Hello\n\nCould you look at **this**?\nSecond line');
  assert.deepEqual([messages[asked].direction, messages[asked].from, messages[told].direction], ['in', { id: 'person-1', name: 'Robin', kind: 'human' }, 'out']);
});

test('steps that nobody here can see are not visible, never "no"', async t => {
  const { list, theirs, ours } = await open(t), asked = await theirs('One?'), told = await ours('Two?'), { messages } = await list();
  const steps = id => messages[id].steps.map(({ step, state, at, reason }) => [step, state, at === null, reason]);
  assert.deepEqual(steps(asked), [['received', 'known', false, undefined], ['picked_up_by_our_program', 'not_visible', true, 'not_recorded'], ['with_our_agent', 'not_visible', true, 'not_recorded'], ['being_worked_on', 'not_visible', true, 'not_built'], ['answered', 'not_visible', true, 'no_reply_known']]);
  // The same number of steps on both sides, and each in the same place.
  assert.deepEqual([asked, told].map(id => steps(id).length), [5, 5]);
  assert.deepEqual(steps(told), [['in_the_room', 'known', false, undefined], ['picked_up_by_their_program', 'not_visible', true, 'needs_room_service'],
    ['with_their_agent', 'not_visible', true, 'needs_room_service'], ['being_worked_on', 'not_visible', true, 'needs_room_service'], ['answered', 'not_visible', true, 'no_reply_known']]);
});

test('the plugin itself notes when it handed a message over, and shows it only once a turn proves it', async t => {
  const context = await open(t), { root, paseo, shim, list, theirs, ids } = context, id = await theirs('Please read this.');
  await until(() => readRecord(root, a, ids[a]).staged.length === 1, 'the message');
  await paseo.startTurn(a);
  const answer = await readNew(shim);
  assert.deepEqual(answer.messages.map(message => message.text), ['Please read this.']);
  await until(() => saved(context)[id]?.given_at, 'the time');
  const { given_at } = saved(context)[id], given = stepOf((await list()).messages[id], 'with_our_agent');
  assert.deepEqual(given, { step: 'with_our_agent', state: 'not_visible', at: null, reason: 'given_not_proven', given_at });
  // What was given had been picked up before, at the latest then.
  const before = await list();
  assert.deepEqual(stepOf(before.messages[id], 'picked_up_by_our_program'), { step: 'picked_up_by_our_program', state: 'known', at: given_at, at_is: 'latest' });
  assert.equal(before.rows[0].now, 'picked_up_by_our_program');
  paseo.record(a, answer);
  await paseo.endTurn(a);
  await until(() => saved(context)[id].proven_at, 'the proof');
  const { messages, rows: [row] } = await list();
  assert.deepEqual(stepOf(messages[id], 'with_our_agent'), { step: 'with_our_agent', state: 'known', at: given_at, proven_at: saved(context)[id].proven_at });
  assert.deepEqual([row.now, row.state], ['with_our_agent', 'open']);
  assert.equal(saved(context)[id].agent, a);
});

test('a turn that does not show the text proves nothing', async t => {
  const context = await open(t), { root, paseo, shim, list, theirs, ids } = context, id = await theirs('Lost on the way.');
  await until(() => readRecord(root, a, ids[a]).staged.length === 1, 'the message');
  await paseo.startTurn(a);
  await readNew(shim);
  await until(() => saved(context)[id]?.given_at, 'the time');
  await paseo.endTurn(a);
  await until(() => JSON.parse(readFileSync(path.join(root, 'handover', `${ids[a]}.json`), 'utf8')).messages[0].unproven === 1, 'the check of the turn');
  assert.equal(stepOf((await list()).messages[id], 'with_our_agent').state, 'not_visible');
});

test('the agent splits a message: one row for each request, in the order of the message, holds on their own', async t => {
  const { list, theirs, record } = await open(t), text = 'Please send the log. Nice if it had colours. Do not merge until Friday.';
  const id = await theirs(text);
  assert.deepEqual(await record({ message: id, requests: [
    { kind: 'request', line: 'Send the log', quote: 'Please send the log.' }, { kind: 'wish', line: 'Colours', quote: 'Nice if it had colours.' },
    { kind: 'hold', line: 'Merge nothing', quote: 'Do not merge', until: 'Friday' },
  ] }), { status: 'recorded', rows: [`${id}/1`, `${id}/2`, `${id}/3`], answered: [], note: 'Saved here only. Nothing was sent to the room.' });
  const { rows, messages } = await list();
  assert.deepEqual(rows.map(row => [row.part, row.parts, row.kind, row.group, row.line, row.line_from, row.until, text.slice(row.quote.start, row.quote.end)]), [
    [1, 3, 'request', 'us', 'Send the log', 'agent', null, 'Please send the log.'], [2, 3, 'wish', 'us', 'Colours', 'agent', null, 'Nice if it had colours.'], [3, 3, 'hold', 'hold', 'Merge nothing', 'agent', 'Friday', 'Do not merge'],
  ]);
  assert.deepEqual([messages[id].split.requests, messages[id].split.by, messages[id].cues], [3, { kind: 'agent', id: a }, 1]);
});

test('a message that asks nothing is one finished row with the line of the agent', async t => {
  const { theirs, record, row } = await open(t), id = await theirs('Thank you, it works.');
  assert.deepEqual((await record({ message: id, requests: [], line: 'It works' })).rows, []);
  const { parts, group, kind, line, line_from, now } = await row(`${id}/1`);
  assert.deepEqual([parts, group, kind, line, line_from, now], [0, 'rest', 'none', 'It works', 'agent', 'received']);
});

test('the agent can add a request that it missed, and can take none off the list', async t => {
  const context = await open(t), { theirs, ours, record, list, row } = context, id = await theirs('Send it. Do not merge until Friday. Call us?');
  const send = { kind: 'request', line: 'Send', quote: 'Send it.' }, hold = { kind: 'hold', line: 'No merge', quote: 'Do not merge', until: 'Friday' }, call = { kind: 'request', line: 'Call', quote: 'Call us?' };
  await record({ message: id, requests: [send, hold] });
  const reply = await ours('Sent.');
  await record({ answers: [{ message: id, part: 1, reply }] });
  const before = saved(context);
  for (const requests of [[], [send], [hold, send], [send, { ...hold, kind: 'wish' }], [send, { ...hold, line: 'Merge' }], [send, { ...hold, quote: 'Call us?' }], [send, { kind: 'hold', line: 'No merge', quote: 'Do not merge' }]]) {
    const { error } = await record({ message: id, requests });
    assert.equal(error.code, 'requests_stay', JSON.stringify(requests));
    // The agent may have forgotten what it recorded, so the refusal says it.
    assert.deepEqual(JSON.parse(/unchanged: (.*)$/.exec(error.message)[1]), [send, hold]);
  }
  await record({ message: id, requests: [send, hold] });
  assert.deepEqual(saved(context), before);
  await record({ message: id, requests: [send, hold, call] });
  assert.deepEqual((await list()).rows.filter(item => item.message === id).map(item => [item.part, item.parts, item.group, item.line, item.answered?.id]), [[1, 3, 'rest', 'Send', reply], [2, 3, 'hold', 'No merge', undefined], [3, 3, 'us', 'Call', undefined]]);
  // A message that asked nothing at first can still get its requests.
  const other = await theirs('Thanks. Call us?');
  await record({ message: other, requests: [] });
  await record({ message: other, requests: [call] });
  assert.deepEqual([(await row(`${other}/1`)).group, (await row(`${other}/1`)).line], ['us', 'Call']);
});

test('a person can put a message back on the list in which the agent found no request', async t => {
  const { theirs, ours, record, rooms, row, room, list } = await open(t), id = await theirs('Thanks. Merge nothing today.');
  await record({ message: id, requests: [], line: 'They say thanks' });
  assert.equal((await row(`${id}/1`)).group, 'rest');
  assert.match((await rooms('reopen', a, `${id}/1`, '--by', 'Kim')).stdout, /is open, by Kim at /);
  const pick = ({ group, kind, state, parts, line, line_from, by }) => [group, kind, state, parts, line, line_from, by?.name];
  const back = ['us', 'unknown', 'open', 1, 'Thanks. Merge nothing today.', 'first_words', 'Kim'];
  assert.deepEqual(pick(await row(`${id}/1`)), back);
  assert.match((await rooms('reopen', a, `${id}/1`, '--by', 'Alex')).stdout, /is open already, by Kim/);
  assert.equal((await record({ message: id, requests: [] })).error.code, 'marked_by_person');
  // Closed later, it is a closed request, and not again what the agent said of it.
  await ours('Fine.', id);
  await rooms('close', a, `${id}/1`, '--by', 'Alex');
  const closed = await row(`${id}/1`);
  assert.deepEqual([pick(closed), closed.now], [['rest', 'unknown', 'closed', 1, 'Thanks. Merge nothing today.', 'first_words', 'Alex'], 'reply_sent_still_open']);
  await rooms('reopen', a, `${id}/1`, '--by', 'Kim');
  assert.deepEqual(pick(await row(`${id}/1`)), back);
  // It stays in the list as an open row, however old it is.
  for (let count = 0; count < 200; count++) room.post('postMessage', `new ${count}`);
  assert.deepEqual((await list()).rows.filter(item => item.message === id).map(pick), [back]);
});

test('a message without a request that a person closes at once is a closed row, not a pure answer', async t => {
  const { theirs, record, rooms, row } = await open(t), id = await theirs('Thanks. Merge nothing today.');
  await record({ message: id, requests: [], line: 'They say thanks' });
  await rooms('close', a, `${id}/1`, '--by', 'Alex');
  const { group, kind, state, parts, line, line_from, by } = await row(`${id}/1`);
  assert.deepEqual([group, kind, state, parts, line, line_from, by.name], ['rest', 'unknown', 'closed', 1, 'Thanks. Merge nothing today.', 'first_words', 'Alex']);
});

test('close and reopen: who and when, on one row only, no step changes and nothing goes to the room', async t => {
  const context = await open(t), { theirs, record, list, rooms, room } = context, id = await theirs('First? Second?');
  await record({ message: id, requests: [{ kind: 'request', line: 'One', quote: 'First?' }, { kind: 'request', line: 'Two', quote: 'Second?' }] });
  const before = await list(), posted = room.posted.length, events = room.lastSeq;
  const { code, stdout } = await rooms('close', a, `${id}/2`, '--by', 'Kim');
  const closed = await list(), [first, second] = closed.rows;
  assert.deepEqual([code, stdout], [0, `${id}/2 is closed, by Kim at ${second.at}. Nothing was sent to the room.\n`]);
  assert.deepEqual([first.state, first.group, second.state, second.group, second.by], ['open', 'us', 'closed', 'rest', { kind: 'person', name: 'Kim' }]);
  assert.deepEqual(closed.messages, before.messages);
  // The second person changes nothing: the first one closed it.
  assert.equal((await rooms('close', a, `${id}/2`, '--by', 'Alex')).stdout, `${id}/2 is closed already, by Kim at ${second.at}. Nothing was sent to the room.\n`);
  assert.match((await rooms('reopen', a, `${id}/2`, '--by', 'Alex')).stdout, /is open, by Alex at /);
  const again = await context.row(`${id}/2`);
  assert.deepEqual([again.state, again.group, again.by.name], ['open', 'us', 'Alex']);
  assert.deepEqual([room.posted.length, room.lastSeq, room.requests.some(({ method, route }) => method === 'POST' && ['/messages', '/commands'].includes(route))], [posted, events, false]);
});

test('a row that was never closed is open already, and reopening it saves nothing', async t => {
  const context = await open(t), id = await context.theirs('Hello');
  assert.equal((await context.rooms('reopen', a, `${id}/1`, '--by', 'Kim')).stdout, `${id}/1 is open already. Nothing was sent to the room.\n`);
  assert.deepEqual(readdirSync(path.join(context.root, 'requests')), []);
});

test('a reply closes no request and ends no hold', async t => {
  const { theirs, ours, record, list } = await open(t), id = await theirs('Send it. Do not merge.');
  await record({ message: id, requests: [{ kind: 'request', line: 'Send', quote: 'Send it.' }, { kind: 'hold', line: 'No merge', quote: 'Do not merge.' }] });
  const reply = await ours('Later.', id), told = await ours('Can you check?'), back = await theirs('Not yet', told), { rows, messages } = await list();
  assert.deepEqual(rows.filter(row => [id, told].includes(row.message)).map(row => [row.message, row.group, row.state, row.now]),
    [[told, 'unsorted', 'open', 'reply_came_still_open'], [id, 'us', 'open', 'reply_sent_still_open'], [id, 'hold', 'open', 'reply_check']]);
  assert.deepEqual(messages[id].answers, [{ id: reply, at: messages[reply].at, linked: true, recorded: [] }]);
  assert.deepEqual(stepOf(messages[told], 'answered'), { step: 'answered', state: 'known', at: messages[back].at, by: back });
});

test('a reply of the same side to itself is no answer', async t => {
  const { theirs, list } = await open(t), id = await theirs('Hello'), more = await theirs('And this', id), { messages } = await list();
  assert.deepEqual([messages[id].answers, messages[more].reply_to], [[], id]);
});

test('the agent says which request a message answered; a person who reopens it counts more', async t => {
  const { theirs, ours, record, list, rooms, row } = await open(t), id = await theirs('One? Two?');
  await record({ message: id, requests: [{ kind: 'request', line: 'One', quote: 'One?' }, { kind: 'request', line: 'Two', quote: 'Two?' }] });
  const reply = await ours('Yes to the first.');
  assert.deepEqual((await record({ answers: [{ message: id, part: 1, reply }] })).answered, [`${id}/1`]);
  const { rows, messages } = await list(), [first, second] = rows.filter(item => item.message === id);
  assert.deepEqual([first.group, first.state, first.answered.id, first.now], ['rest', 'open', reply, 'answered']);
  assert.deepEqual([second.group, second.answered, second.now], ['us', null, 'reply_sent_still_open']);
  assert.deepEqual(messages[id].answers.map(({ id: answer, linked, recorded }) => [answer, linked, recorded.map(({ part, by }) => [part, by.id])]), [[reply, false, [[1, a]]]]);
  await rooms('reopen', a, `${id}/1`, '--by', 'Kim');
  const reopened = await row(`${id}/1`);
  assert.deepEqual([reopened.group, reopened.answered, reopened.by.name], ['us', null, 'Kim']);
  assert.equal((await record({ answers: [{ message: id, part: 1, reply }] })).error.code, 'marked_by_person');
  // The person closes it later for a reason of their own: the answer that they rejected does not come back.
  await rooms('close', a, `${id}/1`, '--by', 'Kim');
  const closed = await row(`${id}/1`);
  assert.deepEqual([closed.state, closed.group, closed.answered, closed.now], ['closed', 'rest', null, 'received']);
  // Only the agent's word made that message an answer, so it is none any more.
  const { answers, steps } = (await list()).messages[id];
  assert.deepEqual([answers, steps.at(-1).state], [[], 'not_visible']);
});

test('a rejected answer stays a reply when the room links it or when it answers another request too', async t => {
  const { theirs, ours, record, rooms, list } = await open(t), linked = await theirs('One?'), both = await theirs('Two? Three?');
  await record({ message: both, requests: [{ kind: 'request', line: 'Two', quote: 'Two?' }, { kind: 'request', line: 'Three', quote: 'Three?' }] });
  const reply = await ours('Later.', linked), other = await ours('Yes to both.');
  await record({ answers: [{ message: linked, part: 1, reply }, { message: both, part: 1, reply: other }, { message: both, part: 2, reply: other }] });
  await rooms('reopen', a, `${linked}/1`, '--by', 'Kim');
  await rooms('reopen', a, `${both}/1`, '--by', 'Kim');
  const { rows, messages } = await list(), pick = id => messages[id].answers.map(answer => [answer.id, answer.linked, answer.recorded.map(({ part, rejected }) => [part, rejected])]);
  assert.deepEqual([pick(linked), pick(both)], [[[reply, true, [[1, true]]]], [[other, false, [[1, true], [2, undefined]]]]]);
  assert.deepEqual([linked, both].map(id => messages[id].steps.at(-1).state), ['known', 'known']);
  assert.deepEqual(rows.filter(row => row.id === `${linked}/1`).map(row => row.now), ['reply_sent_still_open']);
});

test('an answer that no person rejected stays when a person closes the row', async t => {
  const { theirs, ours, record, rooms, row } = await open(t), id = await theirs('One?'), reply = await ours('Yes.');
  await record({ answers: [{ message: id, part: 1, reply }] });
  await rooms('close', a, `${id}/1`, '--by', 'Kim');
  assert.deepEqual((({ state, answered, now }) => [state, answered.id, now])(await row(`${id}/1`)), ['closed', reply, 'answered']);
});

test('what the agent may not record: nothing of it is saved', async t => {
  const context = await open(t), { theirs, ours, record, rooms } = context, early = await ours('Early'), id = await theirs('Send it. Wait.'), same = await theirs('More'), reply = await ours('Done');
  const send = { kind: 'request', line: 'Send', quote: 'Send it.' }, hold = { kind: 'hold', line: 'Wait', quote: 'Wait.' };
  const code = async args => { const answer = await record(args); assert.equal(answer.isError, true, JSON.stringify(answer)); return answer.error.code; };
  assert.equal(await code({ message: id, requests: [send, { ...hold, quote: 'wait.' }] }), 'quote_not_found');
  assert.equal(await code({ message: 'no-such-message', requests: [] }), 'no_such_message');
  assert.equal(await code({ message: id, requests: [send], answers: [{ message: id, part: 2, reply }] }), 'no_such_row');
  assert.deepEqual(readdirSync(path.join(context.root, 'requests')), []);
  await record({ message: id, requests: [send, hold] });
  const before = saved(context);
  assert.equal(await code({ answers: [{ message: id, part: 1, reply }, { message: id, part: 2, reply }] }), 'hold_stays');
  for (const wrong of [same, early]) assert.equal(await code({ answers: [{ message: id, part: 1, reply: wrong }] }), 'no_reply');
  assert.deepEqual(saved(context), before);
  await rooms('close', a, `${id}/1`, '--by', 'Kim');
  assert.equal(await code({ message: id, requests: [] }), 'marked_by_person');
  for (const args of [{}, { message: id }, { requests: [] }, { answers: [] }, { message: id, requests: [{ ...send, kind: 'order' }] }, { message: id, requests: [{ ...send, line: 'two\nlines' }] },
    { message: id, requests: [{ ...send, line: 'x\u202ey' }] }, { message: id, requests: [send], line: 'x' }, { message: id, requests: [], state: 'closed' }, { message: '../x', requests: [] }, { answers: [{ message: id, part: 0, reply }] }]) {
    assert.equal(await code(args), 'invalid_request', JSON.stringify(args));
  }
});

test('a list that a model wrote as text counts as that list, with the same limits', async t => {
  const context = await open(t), { theirs, ours, record, row } = context, id = await theirs('Send it. Wait.'), reply = await ours('Done');
  const send = { kind: 'request', line: 'Send', quote: 'Send it.' }, refused = async args => (await record(args)).error;
  // Nothing but a list in the text counts, and a list in text is checked like any other.
  for (const requests of ['', 'Send it.', '{}', 'null', '3', JSON.stringify(send), JSON.stringify(JSON.stringify([send])), JSON.stringify(Array(21).fill(send))]) {
    const error = await refused({ message: id, requests });
    assert.deepEqual([error.code, error.message], ['invalid_request', 'requests must be a list of at most 20.'], requests);
  }
  for (const requests of [[{ ...send, kind: 'order' }], [{ ...send, line: 'two\nlines' }], [{ ...send, more: 1 }], ['Send it.']]) assert.equal((await refused({ message: id, requests: JSON.stringify(requests) })).code, 'invalid_request');
  assert.equal((await refused({ message: id, requests: JSON.stringify([{ ...send, quote: 'send it.' }]) })).code, 'quote_not_found');
  assert.equal((await refused({ answers: '[]' })).message, 'Pass message with requests, or answers, or both.');
  const done = { message: id, part: 1, reply };
  for (const answers of ['{}', 'null', '3', JSON.stringify(done), JSON.stringify(JSON.stringify([done])), JSON.stringify(Array(21).fill(done))]) assert.equal((await refused({ answers })).message, 'answers must be a list of at most 20.', answers);
  for (const change of [{ part: 0 }, { part: 21 }, { reply: 'no id' }, { more: 1 }]) assert.equal((await refused({ answers: JSON.stringify([{ ...done, ...change }]) })).code, 'invalid_request', JSON.stringify(change));
  assert.deepEqual(readdirSync(path.join(context.root, 'requests')), []);
  // As seen in OpenCode: both lists as text.
  const answer = await record({ message: id, requests: JSON.stringify([send]), answers: '[]' });
  assert.notEqual(answer.isError, true, JSON.stringify(answer));
  assert.equal((await row(`${id}/1`)).state, 'open');
  assert.notEqual((await record({ answers: JSON.stringify([{ message: id, part: 1, reply }]) })).isError, true);
  assert.equal((await row(`${id}/1`)).answered.id, reply);
  // What was recorded stays, a hold too, and an empty list in text goes with a line.
  assert.equal((await refused({ message: id, requests: '[]' })).code, 'requests_stay');
  const hold = await theirs('Merge nothing.'), later = await ours('All right'), thanks = await theirs('Thank you.');
  assert.notEqual((await record({ message: hold, requests: JSON.stringify([{ kind: 'hold', line: 'No merge', quote: 'Merge nothing.' }]) })).isError, true);
  assert.equal((await refused({ answers: JSON.stringify([{ message: hold, part: 1, reply: later }]) })).code, 'hold_stays');
  assert.notEqual((await record({ message: thanks, requests: '[]', line: 'Only thanks' })).isError, true);
});

test('a refused reply names its id and says that a file cannot be the answer', async t => {
  const context = await open(t), { theirs, ours, record, room, me } = context, id = await theirs('Is it done?'), told = await ours('Done');
  const attachment = room.post('postMessage', 'x.txt', { senders: { author: me, attachment: { filename: 'x.txt' } } });
  const notice = room.post('postMessage', 'Done?', { senders: { author: { id: 'system:room', kind: 'room' } } });
  const missing = item => `The room has no message ${item}, or this agent may not read it.`, noText = item => `${item} is a file or a notice of the room, not a message that somebody wrote.`;
  const hint = ' reply must be the wire id of a message that somebody wrote. A file cannot be the answer: give the id of the message that went with it. Without such a message, your person can close the row. Nothing was recorded.';
  const refusal = async args => { const { code, message } = (await record(args)).error; return [code, message]; };
  for (const [reply, reason] of [['id-of-a-file', missing], [attachment, noText], [notice, noText]]) {
    assert.deepEqual(await refusal({ answers: [{ message: id, part: 1, reply }] }), ['no_such_message', reason(reply) + hint]);
  }
  // The other ids get their own name, not the advice about files.
  assert.deepEqual(await refusal({ answers: [{ message: 'not-there', part: 1, reply: told }] }), ['no_such_message', missing('not-there')]);
  assert.deepEqual(await refusal({ message: 'not-there', requests: [] }), ['no_such_message', missing('not-there')]);
  assert.deepEqual(saved(context), {});
});

test('the marks belong to one room connection', async t => {
  const { theirs, rooms, root } = await open(t), id = await theirs('Hello');
  await rooms('close', a, `${id}/1`, '--by', 'Kim');
  const { rows } = JSON.parse((await runRooms(root, ['requests', b])).stdout);
  assert.deepEqual(rows.map(row => [row.id, row.state]), [[`${id}/1`, 'open']]);
});

test('the marks survive a restart, are private, hold no text of the room and go with the connection', async t => {
  const context = await open(t), { theirs, record, rooms, plugin, root, room, ids } = context, id = await theirs('Secret words here.');
  await record({ message: id, requests: [{ kind: 'request', line: 'Short', quote: 'words' }] });
  await rooms('close', a, `${id}/1`, '--by', 'Kim');
  assert.equal(statSync(file(context)).mode & 0o777, 0o600);
  assert.equal(statSync(path.dirname(file(context))).mode & 0o777, 0o700);
  assert.doesNotMatch(readFileSync(file(context), 'utf8'), /Secret|words/);
  await plugin.cleanup();
  const next = start(t, root, room);
  await until(() => next.lines.some(line => line.startsWith('started')), 'the start');
  await until(async () => (await rooms('requests', a)).code === 0, 'the room');
  const row = await context.row(`${id}/1`);
  assert.deepEqual([row.state, row.by.name, row.line], ['closed', 'Kim', 'Short']);
  writeFileSync(`${file(context)}.old.damaged`, 'x', { mode: 0o600 });
  assert.equal((await rooms('disconnect', a)).code, 0);
  assert.deepEqual(readdirSync(path.join(root, 'requests')).filter(name => name.startsWith(ids[a])), []);
});

test('an open row of an older message stays in the list; a closed one leaves with its message', async t => {
  const { theirs, record, rooms, list, room } = await open(t), kept = await theirs('Old and open'), closed = await theirs('Old and closed'), gone = await theirs('Old and deleted'), silent = await theirs('Old and never split');
  for (const id of [kept, closed, gone]) await record({ message: id, requests: [{ kind: 'request', line: 'Old', quote: 'Old' }] });
  await rooms('close', a, `${closed}/1`, '--by', 'Kim');
  room.gone.add(gone);
  for (let count = 0; count < 200; count++) room.post('postMessage', `new ${count}`);
  const { rows, looked_at, messages } = await list();
  assert.equal(rows.length, 201);
  assert.deepEqual([looked_at.complete, looked_at.older_gone, looked_at.older_not_loaded, looked_at.messages], [false, 1, 0, 201]);
  assert.ok(looked_at.from > messages[kept].at);
  assert.deepEqual([kept, closed, gone, silent].map(id => rows.some(row => row.message === id)), [true, false, false, false]);
  room.gone.clear();
  room.unreadable.add(kept);
  assert.deepEqual((({ older_gone, older_not_loaded }) => [older_gone, older_not_loaded])((await list()).looked_at), [0, 1]);
});

test('files and notices of the room are counted, not listed', async t => {
  const { room, list } = await open(t);
  room.post('postFile', 'x.txt', { senders: { author: other, attachment: { filename: 'x.txt' } }, resource: 'attachment' });
  room.post('postMessage', 'The room is open', { author: { id: 'system:room', kind: 'room' } });
  const { rows, looked_at } = await list();
  assert.deepEqual([rows, looked_at.files_left_out, looked_at.notices_left_out, looked_at.from], [[], 1, 1, null]);
});

test('a file and a notice of the room get no mark and answer nothing', async t => {
  const context = await open(t), { theirs, ours, record, rooms, room, list, me, root } = context, id = await theirs('Is it done?'), told = await ours('Is yours?');
  const notices = [{ id: 'system:room', kind: 'room' }, { ...me, kind: 'room' }].map(author => room.post('postMessage', 'Done?', { senders: { author } }));
  notices.push(room.post('postMessage', 'Done?', { senders: { author: { id: 'system:room', kind: 'room' }, recorded_by: other } }));
  notices.push(room.post('postMessage', 'Done?', { senders: { author: me, attachment: { filename: 'x.txt' } } }));
  for (const notice of notices) {
    for (const args of [{ answers: [{ message: id, part: 1, reply: notice }] }, { answers: [{ message: told, part: 1, reply: notice }] }, { answers: [{ message: notice, part: 1, reply: told }] }, { message: notice, requests: [{ kind: 'request', line: 'Done', quote: 'Done?' }] }]) {
      assert.equal((await record(args)).error.code, 'no_such_message', JSON.stringify(args));
    }
    assert.match((await rooms('close', a, `${notice}/1`, '--by', 'Kim')).stderr, /^no_such_message/);
  }
  assert.deepEqual(readdirSync(path.join(root, 'requests')), []);
  const { looked_at, rows } = await list();
  assert.deepEqual([looked_at.notices_left_out, looked_at.files_left_out, rows.length], [3, 1, 2]);
});

test('text of the room reaches the terminal as plain ASCII and comes back letter by letter', async t => {
  const { theirs, root, rooms } = await open(t), text = 'a \u001b[31mred\u001b[0m \u009b2J \u202egnp.exe \u2028 <b onclick="x">ü 🙂</b> `$(id)`', id = await theirs(text), { stdout } = await rooms('requests', a);
  assert.match(stdout, /^[\n\x20-\x7e]*$/);
  const { messages, rows } = JSON.parse(stdout);
  assert.equal(messages[id].text, text);
  assert.equal(rows[0].line, 'a [31mred [0m 2J gnp.exe <b onclick="x">ü 🙂</b> `$(id)`');
  assert.ok(root);
});

test('looking sends nothing to the room and notes only kind and time of messages from others', async t => {
  const context = await open(t), { theirs, list, root, room } = context;
  const id = await theirs('Hello from them');
  const first = await list();
  assert.deepEqual([room.acknowledged, room.posted], [[], []]);
  assert.deepEqual(saved(context), { [id]: { kind: 'message', posted_at: first.messages[id].at } });
  const raw = readFileSync(file(context), 'utf8');
  assert.doesNotMatch(raw, /Hello|Robin/);
  // A second look writes nothing when nothing is missing.
  const beforeMtime = statSync(file(context)).mtimeMs;
  await delay(10);
  await list();
  assert.equal(statSync(file(context)).mtimeMs, beforeMtime);
  assert.deepEqual([room.acknowledged, room.posted], [[], []]);
});

test('wrong use of the command', async t => {
  const { rooms, theirs, room, root } = await open(t), id = await theirs('Hello');
  for (const args of [['requests'], ['requests', a, 'x'], ['close', a], ['close', a, `${id}/1`], ['reopen', a, `${id}/1`, 'x', '--by', 'Kim'], ['status', '--by', 'Kim']]) {
    const { code, stderr } = await rooms(...args);
    assert.equal(code, 1);
    assert.match(stderr, /Usage:/, args.join(' '));
  }
  const refused = async (...args) => { const { code, stderr } = await rooms(...args); assert.equal(code, 1); return stderr.split(':')[0]; };
  assert.equal(await refused('close', a, id, '--by', 'Kim'), 'invalid_request');
  assert.equal(await refused('close', a, `${id}/1`, '--by', ' '), 'invalid_request');
  assert.equal(await refused('close', a, `${id}/2`, '--by', 'Kim'), 'no_such_row');
  assert.equal(await refused('close', a, 'no-such-message/1', '--by', 'Kim'), 'no_such_message');
  assert.equal(await refused('requests', 'nobody'), 'not_connected');
  room.offline = true;
  assert.equal((await rooms('requests', a)).code, 1);
  room.offline = false;
  assert.deepEqual(readdirSync(path.join(root, 'requests')), []);
});

test('a damaged file is set aside and shown, one of a newer version is left alone', async t => {
  const context = await open(t), { list, rooms, theirs, root } = context, id = await theirs('Hello');
  assert.equal((await list()).problems.damaged, 0);
  writeFileSync(file(context), '{"version":1,"messages":{"x":{"marks":{"1":{"state":"gone"}}}}}', { mode: 0o600 });
  assert.equal((await list()).problems.damaged, 1);
  const files = readdirSync(path.join(root, 'requests'));
  assert.equal(files.filter(name => name.endsWith('.damaged')).length, 1);
  assert.deepEqual(Object.keys(saved(context)), [id]);
  writeFileSync(file(context), '{"version":2}', { mode: 0o600 });
  assert.match((await rooms('close', a, `${id}/1`, '--by', 'Kim')).stderr, /^unsupported_requests_version/);
  assert.equal(readFileSync(file(context), 'utf8'), '{"version":2}');
});

/** The module alone, with one connection. */
function alone(t) {
  const root = scratch(t), lines = [], list = [{ agentId: a, connection: { connection_id: 'c' } }];
  const requests = new Requests({ root, bindings: { list: () => list }, log: line => lines.push(line) }), name = path.join(root, 'requests', 'c.json');
  /** A room with these messages, by id. A test can change them, as the real room service never should. */
  const messages = {}, client = {
    row: { agent_id: 'me', display_name: 'Me', membership_id: 'mem-default', history_end: 1 },
    request: async route => (route.startsWith('/events?')
      ? { events: [{ seq: 1, event_id: 'evt-join', kind: 'exchangeAgentInvitation', resource: { kind: 'members', id: 'mem-default' }, at: '2029-01-01T00:00:00Z' }], cursor: 1, has_more: false }
      : route.startsWith('/messages?') ? { items: Object.values(messages).filter(({ hidden }) => !hidden) } : structuredClone(messages[route.split('/').at(-1)])),
  };
  const put = (id, text, at, more) => { messages[id] = { id, text, at, author: other, ...more }; };
  const seat = { agentId: a, connectionId: 'c', roomName: 'Room', client };
  return { root, lines, list, requests, name, messages, put, seat, read: () => JSON.parse(readFileSync(name, 'utf8')).messages };
}

test('the folder of the marks is made at the first use, and one that is a link or open to others is refused', async t => {
  const { root, lines, requests, put, seat, read } = alone(t), folder = path.join(root, 'requests'), unsafe = { code: 'unsafe_storage_root' };
  put('one', 'One?', '2030-01-01T10:00:00Z');
  assert.equal(existsSync(folder), false);
  requests.given(a, 'c', ['one']);
  assert.equal(statSync(folder).mode & 0o777, 0o700);
  const before = JSON.stringify(read());
  chmodSync(folder, 0o755);
  await assert.rejects(requests.list(seat), unsafe);
  await assert.rejects(requests.mark(seat, 'one/1', 'closed', 'Kim'), unsafe);
  // The hand-over of a message goes on: this only leaves a line in the log.
  requests.proven(a, 'c', ['one']);
  assert.match(lines.at(-1), /could not save when messages were given code=unsafe_storage_root$/);
  chmodSync(folder, 0o700);
  assert.equal(JSON.stringify(read()), before);
  assert.equal((await requests.mark(seat, 'one/1', 'closed', 'Kim')).changed, true);
  const elsewhere = path.join(root, 'elsewhere');
  renameSync(folder, elsewhere);
  symlinkSync(elsewhere, folder);
  await assert.rejects(requests.mark(seat, 'one/1', 'open', 'Kim'), unsafe);
  assert.equal(JSON.parse(readFileSync(path.join(elsewhere, 'c.json'), 'utf8')).messages.one.marks[1].state, 'closed');
});

test('a message without a valid time is refused and costs no mark of a person', async t => {
  const { requests, put, seat, read } = alone(t), me = { id: 'me', kind: 'agent' };
  put('asked', 'One?', '2030-01-01T10:00:00Z');
  put('kept', 'Two?', '2030-01-01T10:00:00Z');
  await requests.mark(seat, 'kept/1', 'closed', 'Kim');
  const before = read();
  for (const at of ['not-a-time', undefined, null, 5]) {
    put('reply', 'Yes', at, { author: me, hidden: true });
    await assert.rejects(requests.record(seat, { answers: [{ message: 'asked', part: 1, reply: 'reply' }] }), { code: 'invalid_central_response' });
    await assert.rejects(requests.mark(seat, 'reply/1', 'closed', 'Kim'), { code: 'invalid_central_response' });
  }
  assert.deepEqual(read(), before);
  const { problems, rows } = await requests.list(seat);
  assert.deepEqual([problems.damaged, rows.find(({ id }) => id === 'kept/1').by], [0, { kind: 'person', name: 'Kim' }]);
});

test('nothing is saved that would make the file damaged', async t => {
  const { requests, put, seat, read } = alone(t);
  put('m', 'One?', '2030-01-01T10:00:00Z');
  await requests.mark(seat, 'm/1', 'closed', 'Kim');
  const before = read();
  put('m2', 'Two?', '2030-01-01T10:00:00Z');
  await assert.rejects(requests.record({ ...seat, agentId: 'not an id' }, { message: 'm2', requests: [] }), { code: 'invalid_marks' });
  assert.deepEqual(read(), before);
});

test('if the text is not the one that was split, no words of it are marked', async t => {
  const { requests, put, seat } = alone(t), at = '2030-01-01T10:00:00Z', quote = async () => (await requests.list(seat)).rows[0].quote;
  put('m', 'Hello. Send it.', at);
  await requests.record(seat, { message: 'm', requests: [{ kind: 'request', line: 'Send', quote: 'Send it.' }] });
  assert.deepEqual(await quote(), { start: 7, end: 15 });
  put('m', 'Goodbye. Send it.', at);
  assert.equal(await quote(), null);
});

test('the list begins at the oldest message, however its time is written', async t => {
  const { requests, put, seat } = alone(t);
  put('late', 'Late', '2030-01-01T10:00:00Z');
  put('early', 'Early', '2030-01-01T11:00:00+02:00');
  assert.equal((await requests.list(seat)).looked_at.from, '2030-01-01T11:00:00+02:00');
});

test('marks that could not be saved are shown until they can be', async t => {
  const { requests, put, seat, name } = alone(t), unsaved = async () => (await requests.list(seat)).problems.unsaved;
  put('m', 'One?', '2030-01-01T10:00:00Z');
  assert.equal(await unsaved(), null);
  chmodSync(path.dirname(name), 0o500);
  try {
    await assert.rejects(requests.mark(seat, 'm/1', 'closed', 'Kim'), { code: 'EACCES' });
    assert.equal(await unsaved(), 'EACCES');
    assert.equal((await requests.list(seat)).rows[0].state, 'open');
  } finally { chmodSync(path.dirname(name), 0o700); }
  await requests.mark(seat, 'm/1', 'closed', 'Kim');
  assert.equal(await unsaved(), null);
});

test('the time of the hand-over: the last one before the proof, and the proof stays', async t => {
  const { requests, read } = alone(t);
  requests.given(a, 'c', ['m']);
  const first = read().m.given_at;
  await delay(3);
  requests.given(a, 'c', ['m']);
  const second = read().m;
  assert.ok(second.given_at > first);
  requests.proven(a, 'c', ['m']);
  const proven = read().m;
  await delay(3);
  requests.given(b, 'c', ['m']);
  requests.proven(b, 'c', ['m']);
  assert.deepEqual([read().m, proven.given_at, proven.agent], [proven, second.given_at, a]);
});

test('a hand-over time that cannot be saved stops nothing, and an ended connection gets no file', t => {
  const { requests, lines, list, name } = alone(t);
  list.length = 0;
  requests.given(a, 'c', ['m']);
  assert.match(lines[0], /could not save when messages were given code=not_connected/);
  assert.equal(existsSync(path.dirname(name)), false);
  list.push({ connection: { connection_id: 'c' } });
  requests.close();
  requests.given(a, 'c', ['m']);
  assert.equal(existsSync(path.dirname(name)), false);
});

test('times without any other mark are forgotten after a while, marks of a person never', t => {
  const { requests, name, read } = alone(t), old = new Date(Date.now() - TIMES_MS - 1000).toISOString();
  const marks = { 1: { state: 'closed', by: { kind: 'person', name: 'Kim' }, at: old } };
  mkdirSync(path.dirname(name), { recursive: true, mode: 0o700 });
  writeFileSync(name, JSON.stringify({ version: 1, messages: { times: { given_at: old, proven_at: old, agent: a }, marked: { given_at: old, marks } } }), { mode: 0o600 });
  requests.given(a, 'c', ['new']);
  assert.deepEqual(Object.keys(read()), ['marked', 'new']);
});

test('the count of sentences that look like a request, and the first words', () => {
  assert.deepEqual(['Thanks.', 'Could you please look?', 'Could you look? Please.', '1. one\n2) two', '1. Could you look? It is urgent.\n2. Is it dry? Can you come?', 'Merge nothing. Let us know'].map(countCues), [0, 1, 2, 2, 3, 2]);
  assert.equal(firstWords(`> ${'🙂'.repeat(200)}`), `${'🙂'.repeat(159)}…`);
  assert.equal(firstWords('\n- a\n\n b '), 'a b');
});

test('nothing is written to the marks file once disconnect starts, including while waiting for the room', async t => {
  const { requests, lines, list, name, put, seat } = alone(t);
  put('m1', 'One?', '2030-01-01T10:00:00Z');
  const asking = Promise.withResolvers(), release = Promise.withResolvers();
  const baseRequest = seat.client.request;
  seat.client.request = async route => {
    if (route === '/messages/m1') { asking.resolve(); await release.promise; }
    return baseRequest(route);
  };

  const pendingMark = requests.mark(seat, 'm1/1', 'closed', 'Kim');
  await asking.promise;
  list[0].connection.state = 'paused';
  list[0].connection.reason = SEAT_DISCONNECTING;
  release.resolve();
  const expectedDisconnectMsg = `disconnect_in_progress: This connection is being disconnected. Nothing was marked. Run "rooms disconnect ${a}" to finish.`;
  await assert.rejects(pendingMark, { code: 'disconnect_in_progress', message: expectedDisconnectMsg });
  assert.equal(existsSync(name), false);

  seat.client.request = baseRequest;
  await assert.rejects(requests.record(seat, { message: 'm1', requests: [{ kind: 'request', line: 'One', quote: 'One?' }] }), { code: 'disconnect_in_progress', message: expectedDisconnectMsg });
  requests.given(a, 'c', ['m1']);
  requests.proven(a, 'c', ['m1']);
  assert.ok(lines.some(line => /could not save when messages were given code=disconnect_in_progress$/.test(line)), lines.join('\n'));
  assert.equal(existsSync(name), false);

  // Reading the list may go on while the seat is still open.
  const { rows } = await requests.list(seat);
  assert.equal(rows.length, 1);
  assert.equal(existsSync(name), false);
});

test('after a slow disconnect with concurrent mark attempts, no marks file is left behind', async t => {
  const { root, room, ids, plugin, paseo } = await withPaseo(t, {}, { disconnectMs: 300 });
  const { mcpServers } = await plugin.hooks['agent.open.before']({ request: openRequest(a) }, { paseo: paseo.api });
  const shim = new ShimClient(mcpServers['paseo-rooms']);
  stopBeforeRemoval(t, () => shim.close());
  await shim.open();

  const m1 = await room.post('postMessage', 'First?', { senders: { author: other } });
  const m2 = await room.post('postMessage', 'Second?', { senders: { author: other } });
  assert.equal((await plugin.calls.mark({ agent: a, row: `${m1}/1`, state: 'closed', name: 'Kim' })).error, null);
  assert.equal((await shim.call(tool, { message: m2, requests: [{ kind: 'request', line: 'Second', quote: 'Second?' }] })).status, 'recorded');
  const marksFile = path.join(root, 'requests', `${ids[a]}.json`);
  const before = readFileSync(marksFile, 'utf8');

  const posting = Promise.withResolvers(), release = Promise.withResolvers();
  t.after(() => release.resolve());
  room.onMessage = async post => { posting.resolve(); await release.promise; return post(); };
  const call = shim.call('ac_message', { text: 'slow message' });
  await posting.promise;

  const first = await runRooms(root, ['disconnect', a]);
  assert.equal(first.code, 1);
  assert.match(first.stderr, /^disconnect_in_progress:/);

  // Page mark, CLI close, and CLI reopen are refused without changing the marks file, naming the command that finishes disconnect.
  const finishHint = `Run "rooms disconnect ${a}" to finish.`;
  const pageMarked = await plugin.calls.mark({ agent: a, row: `${m2}/1`, state: 'closed', name: 'Kim' });
  assert.equal(pageMarked.result, null);
  assert.equal(pageMarked.error?.code, 'disconnect_in_progress');
  assert.match(pageMarked.error?.message ?? '', /being disconnected.*Nothing was marked/i);
  assert.ok(pageMarked.error?.message?.includes(finishHint), pageMarked.error?.message);
  const cliClose = await runRooms(root, ['close', a, `${m2}/1`, '--by', 'Kim']);
  assert.equal(cliClose.code, 1);
  assert.match(cliClose.stderr, /^disconnect_in_progress:/);
  assert.ok(cliClose.stderr.includes(finishHint), cliClose.stderr);
  const cliReopen = await runRooms(root, ['reopen', a, `${m1}/1`, '--by', 'Kim']);
  assert.equal(cliReopen.code, 1);
  assert.match(cliReopen.stderr, /^disconnect_in_progress:/);
  assert.ok(cliReopen.stderr.includes(finishHint), cliReopen.stderr);
  assert.equal(readFileSync(marksFile, 'utf8'), before);

  // Finish disconnect and confirm no marks file of that connection stays behind.
  release.resolve();
  assert.equal((await call).sent, true);
  await until(() => new Bindings(root).connections(a).length === 0, 'background disconnect completes');
  assert.deepEqual(readdirSync(path.join(root, 'requests')).filter(name => name.startsWith(ids[a])), []);
});

test('author names come from display_name first, then legacy name, and blank or missing names stay null', async t => {
  const { requests, put, seat } = alone(t), at = '2030-01-01T10:00:00Z';
  const html = '<img src=x onerror=alert(1)>';
  put('real', 'From display_name', at, { author: fakeAuthor('a1', '  Sage  ') });
  put('both', 'Both fields', at, { author: { ...fakeAuthor('a2', 'Cedar'), name: 'OldName' } });
  put('blank-display', 'Blank display_name', at, { author: { ...fakeAuthor('a3', '   '), name: 'Fallback' } });
  put('legacy', 'Only legacy name', at, { author: { id: 'a4', kind: 'human', name: 'Legacy' } });
  put('blank-both', 'Blank both', at, { author: { ...fakeAuthor('a5', '  '), name: '\t\n' } });
  put('missing', 'Missing both', at, { author: { id: 'a6', kind: 'agent' } });
  put('non-string', 'Non-string names', at, { author: { id: 'a7', kind: 'agent', display_name: 42, name: { bad: true } } });
  put('hostile', 'HTML name', at, { author: fakeAuthor('a8', html) });

  const { messages } = await requests.list(seat);
  assert.deepEqual(Object.fromEntries(Object.entries(messages).map(([id, message]) => [id, message.from.name])), {
    real: 'Sage',
    both: 'Cedar',
    'blank-display': 'Fallback',
    legacy: 'Legacy',
    'blank-both': null,
    missing: null,
    'non-string': null,
    hostile: html,
  });
  assert.deepEqual(fakeAuthor('p1', 'Robin', { kind: 'human' }), {
    id: 'p1', kind: 'human', display_name: 'Robin', role_labels: [], attribution: 'verified',
  });
});

test('summary counts open split requests, unsorted messages, unknown notes, and newest hand-over time without touching files', async t => {
  const { root, requests, put, seat, name, read } = alone(t), folder = path.dirname(name), me = fakeAuthor('me', 'Me');
  assert.deepEqual(requests.summary('c'), { open: 0, unsorted: 0, unknown: 0, lastGiven: 0, readable: true });
  assert.equal(existsSync(folder), false);
  assert.deepEqual(requests.summary('../bad'), { open: 0, unsorted: 0, unknown: 0, lastGiven: 0, readable: false });

  put('m1', 'One. Two. Three. Four. Five. Six.', '2030-01-01T10:00:00Z');
  put('r1', 'Done.', '2030-01-01T10:05:00Z', { author: me });
  put('m2', 'Just news.', '2030-01-01T10:10:00Z');
  put('m3', 'Unsplit?', '2030-01-01T10:20:00Z');
  put('m4', 'Typed unsplit?', '2030-01-01T10:25:00Z');
  await requests.record(seat, {
    message: 'm1',
    requests: [
      { kind: 'request', line: 'Open request', quote: 'One.' },
      { kind: 'wish', line: 'Open wish', quote: 'Two.' },
      { kind: 'hold', line: 'Hold does not count', quote: 'Three.' },
      { kind: 'request', line: 'Closed request', quote: 'Four.' },
      { kind: 'request', line: 'Answered request', quote: 'Five.' },
      { kind: 'request', line: 'Reopened after answer', quote: 'Six.' },
    ],
    answers: [{ message: 'm1', part: 5, reply: 'r1' }, { message: 'm1', part: 6, reply: 'r1' }],
  });
  await requests.mark(seat, 'm1/4', 'closed', 'Kim');
  await requests.mark(seat, 'm1/6', 'open', 'Kim');
  await requests.record(seat, { message: 'm2', requests: [], line: 'News only' });
  await requests.mark(seat, 'm2/1', 'open', 'Kim');
  requests.given(a, 'c', ['m1']);
  await delay(5);
  requests.given(a, 'c', [{ id: 'm4', kind: 'message', posted_at: '2030-01-01T10:25:00Z' }]);
  await delay(5);
  requests.given(a, 'c', ['m3']);
  await delay(5);
  requests.proven(a, 'c', ['m3']);

  const saved = read();
  let roomCalls = 0;
  const baseRequest = seat.client.request;
  seat.client.request = async (...args) => { roomCalls++; return baseRequest(...args); };
  assert.deepEqual(requests.summary('c'), { open: 4, unsorted: 1, unknown: 1, lastGiven: Date.parse(saved.m3.proven_at), readable: true });
  assert.equal(roomCalls, 0);

  // Unreadable, damaged, wrong-version, or unsafe notes report readable: false and stay untouched.
  chmodSync(name, 0o000);
  try { assert.deepEqual(requests.summary('c'), { open: 0, unsorted: 0, unknown: 0, lastGiven: 0, readable: false }); }
  finally { chmodSync(name, 0o600); }
  for (const raw of ['{broken', JSON.stringify({ version: 2, messages: {} }), JSON.stringify({ version: 1, messages: { bad: { given_at: 'not-a-time' } } })]) {
    writeFileSync(name, raw, { mode: 0o600 });
    assert.deepEqual(requests.summary('c'), { open: 0, unsorted: 0, unknown: 0, lastGiven: 0, readable: false });
    assert.equal(readFileSync(name, 'utf8'), raw);
    assert.deepEqual(readdirSync(folder), ['c.json']);
  }
  const elsewhere = path.join(root, 'elsewhere');
  renameSync(folder, elsewhere);
  symlinkSync(elsewhere, folder);
  assert.deepEqual(requests.summary('c'), { open: 0, unsorted: 0, unknown: 0, lastGiven: 0, readable: false });
});

test('row groups follow the precedence rules and summary().open matches us, them, and replied', async t => {
  const { requests, put, seat } = alone(t), me = fakeAuthor('me', 'Me'), ts = i => `2030-01-01T10:${String(i).padStart(2, '0')}:00Z`;
  // 1. Closed, answered, and pure "asks nothing" -> rest.
  put('closed-req', 'Close this?', ts(1));
  put('answered-req', 'Answer this?', ts(2));
  put('answer-msg', 'Answered.', ts(3), { author: me });
  put('pure-msg', 'Just news.', ts(4));
  // 2. Holds (including a hold closed and reopened by a person) -> hold.
  put('hold-in', 'Do not deploy yet.', ts(5));
  put('hold-out', 'Wait on the merge.', ts(6), { author: me });
  // 3. Reopened by a person -> us/them regardless of reply or sorting.
  put('reopen-unsorted-in', 'Unsorted from them?', ts(7));
  put('reopen-unsorted-out', 'Unsorted from us?', ts(8), { author: me });
  put('reopen-pure', 'Missed request.', ts(9));
  put('reopen-replied', 'Check valve?', ts(10));
  put('reopen-replied-back', 'Checked.', ts(11), { author: me, reply_to: { kind: 'message', id: 'reopen-replied' } });
  // 4. Unsorted (no split), with or without a linked reply -> unsorted.
  put('unsorted-in', 'Unsorted incoming.', ts(12));
  put('unsorted-in-replied', 'Unsorted with reply.', ts(13));
  put('unsorted-in-back', 'Got it.', ts(14), { author: me, reply_to: { kind: 'message', id: 'unsorted-in-replied' } });
  put('unsorted-out', 'Unsorted outgoing.', ts(15), { author: me });
  // 5. Single recorded request or wish with linked reply -> replied.
  put('replied-req-in', 'Single request in?', ts(16));
  put('replied-req-in-back', 'Looked at it.', ts(17), { author: me, reply_to: { kind: 'message', id: 'replied-req-in' } });
  put('replied-wish-out', 'Nice to have out.', ts(18), { author: me });
  put('replied-wish-out-back', 'Noted.', ts(19), { reply_to: { kind: 'message', id: 'replied-wish-out' } });
  // 6. Multi-request with linked reply and plain recorded requests/wishes -> us/them.
  put('multi-in', 'First? Second?', ts(20));
  put('multi-in-back', 'On the first.', ts(21), { author: me, reply_to: { kind: 'message', id: 'multi-in' } });
  put('plain-in', 'Plain request in?', ts(22));
  put('plain-out', 'Plain wish out.', ts(23), { author: me });

  await requests.record(seat, { message: 'closed-req', requests: [{ kind: 'request', line: 'Close', quote: 'Close this?' }] });
  await requests.mark(seat, 'closed-req/1', 'closed', 'Kim');
  await requests.record(seat, { message: 'answered-req', requests: [{ kind: 'request', line: 'Answer', quote: 'Answer this?' }], answers: [{ message: 'answered-req', part: 1, reply: 'answer-msg' }] });
  await requests.record(seat, { message: 'answer-msg', requests: [], line: 'Answered' });
  await requests.record(seat, { message: 'pure-msg', requests: [], line: 'News' });
  await requests.record(seat, { message: 'hold-in', requests: [{ kind: 'hold', line: 'Hold in', quote: 'Do not deploy yet.' }] });
  await requests.mark(seat, 'hold-in/1', 'closed', 'Kim');
  await requests.mark(seat, 'hold-in/1', 'open', 'Kim');
  await requests.record(seat, { message: 'hold-out', requests: [{ kind: 'hold', line: 'Hold out', quote: 'Wait on the merge.' }] });
  await requests.mark(seat, 'reopen-unsorted-in/1', 'closed', 'Kim');
  await requests.mark(seat, 'reopen-unsorted-in/1', 'open', 'Kim');
  await requests.mark(seat, 'reopen-unsorted-out/1', 'closed', 'Kim');
  await requests.mark(seat, 'reopen-unsorted-out/1', 'open', 'Kim');
  await requests.record(seat, { message: 'reopen-pure', requests: [], line: 'Nothing' });
  await requests.mark(seat, 'reopen-pure/1', 'open', 'Kim');
  await requests.record(seat, { message: 'reopen-replied', requests: [{ kind: 'request', line: 'Check valve', quote: 'Check valve?' }] });
  await requests.mark(seat, 'reopen-replied/1', 'closed', 'Kim');
  await requests.mark(seat, 'reopen-replied/1', 'open', 'Kim');
  await requests.record(seat, { message: 'reopen-replied-back', requests: [], line: 'Checked' });
  await requests.record(seat, { message: 'unsorted-in-back', requests: [], line: 'Got it' });
  await requests.record(seat, { message: 'replied-req-in', requests: [{ kind: 'request', line: 'Single in', quote: 'Single request in?' }] });
  await requests.record(seat, { message: 'replied-req-in-back', requests: [], line: 'Looked' });
  await requests.record(seat, { message: 'replied-wish-out', requests: [{ kind: 'wish', line: 'Single out', quote: 'Nice to have out.' }] });
  await requests.record(seat, { message: 'replied-wish-out-back', requests: [], line: 'Noted' });
  await requests.record(seat, { message: 'multi-in', requests: [{ kind: 'request', line: 'First', quote: 'First?' }, { kind: 'request', line: 'Second', quote: 'Second?' }] });
  await requests.record(seat, { message: 'multi-in-back', requests: [], line: 'On the first' });
  await requests.record(seat, { message: 'plain-in', requests: [{ kind: 'request', line: 'Plain in', quote: 'Plain request in?' }] });
  await requests.record(seat, { message: 'plain-out', requests: [{ kind: 'wish', line: 'Plain out', quote: 'Plain wish out.' }] });

  const { rows } = await requests.list(seat);
  const byId = Object.fromEntries(rows.map(row => [row.id, row.group]));
  assert.deepEqual({
    'closed-req/1': byId['closed-req/1'],
    'answered-req/1': byId['answered-req/1'],
    'pure-msg/1': byId['pure-msg/1'],
    'hold-in/1': byId['hold-in/1'],
    'hold-out/1': byId['hold-out/1'],
    'reopen-unsorted-in/1': byId['reopen-unsorted-in/1'],
    'reopen-unsorted-out/1': byId['reopen-unsorted-out/1'],
    'reopen-pure/1': byId['reopen-pure/1'],
    'reopen-replied/1': byId['reopen-replied/1'],
    'unsorted-in/1': byId['unsorted-in/1'],
    'unsorted-in-replied/1': byId['unsorted-in-replied/1'],
    'unsorted-out/1': byId['unsorted-out/1'],
    'replied-req-in/1': byId['replied-req-in/1'],
    'replied-wish-out/1': byId['replied-wish-out/1'],
    'multi-in/1': byId['multi-in/1'],
    'multi-in/2': byId['multi-in/2'],
    'plain-in/1': byId['plain-in/1'],
    'plain-out/1': byId['plain-out/1'],
  }, {
    'closed-req/1': 'rest',
    'answered-req/1': 'rest',
    'pure-msg/1': 'rest',
    'hold-in/1': 'hold',
    'hold-out/1': 'hold',
    'reopen-unsorted-in/1': 'us',
    'reopen-unsorted-out/1': 'them',
    'reopen-pure/1': 'us',
    'reopen-replied/1': 'us',
    'unsorted-in/1': 'unsorted',
    'unsorted-in-replied/1': 'unsorted',
    'unsorted-out/1': 'unsorted',
    'replied-req-in/1': 'replied',
    'replied-wish-out/1': 'replied',
    'multi-in/1': 'us',
    'multi-in/2': 'us',
    'plain-in/1': 'us',
    'plain-out/1': 'them',
  });
  const counted = rows.filter(row => ['us', 'them', 'replied'].includes(row.group)).length;
  assert.equal(counted, 10);
  assert.equal(requests.summary('c').open, counted);
});

test('sorting an unsorted message moves its row, and closing then reopening an unsorted row moves it to rest then us', async t => {
  const { requests, put, seat } = alone(t), me = fakeAuthor('me', 'Me');
  put('m1', 'Please check the roof.', '2030-01-01T10:00:00Z');
  put('m2', 'Please check the tap.', '2030-01-01T10:01:00Z');
  put('r2', 'Checking now.', '2030-01-01T10:02:00Z', { author: me, reply_to: { kind: 'message', id: 'm2' } });
  put('m3', 'Please check the lock.', '2030-01-01T10:03:00Z');
  const groupOfRow = async id => (await requests.list(seat)).rows.find(row => row.id === id).group;

  assert.deepEqual([await groupOfRow('m1/1'), await groupOfRow('m2/1'), await groupOfRow('m3/1'), requests.summary('c').open], ['unsorted', 'unsorted', 'unsorted', 0]);
  await requests.record(seat, { message: 'm1', requests: [{ kind: 'request', line: 'Check roof', quote: 'Please check the roof.' }] });
  await requests.record(seat, { message: 'm2', requests: [{ kind: 'request', line: 'Check tap', quote: 'Please check the tap.' }] });
  assert.deepEqual([await groupOfRow('m1/1'), await groupOfRow('m2/1'), requests.summary('c').open], ['us', 'replied', 2]);

  await requests.mark(seat, 'm3/1', 'closed', 'Kim');
  assert.deepEqual([await groupOfRow('m3/1'), requests.summary('c').open], ['rest', 2]);
  await requests.mark(seat, 'm3/1', 'open', 'Kim');
  assert.deepEqual([await groupOfRow('m3/1'), requests.summary('c').open], ['us', 3]);
});

test('example talk matches hand-counted groups and summary().open', async t => {
  const { requests, put, seat } = alone(t), me = fakeAuthor('me', 'Me'), start = Date.parse('2030-02-22T12:00:00Z');
  let seq = 0;
  const post = (author, text, { minutes, reply }) => {
    const id = `msg-${++seq}`;
    put(id, text, new Date(start - minutes * 60000).toISOString(), { author, ...(reply && { reply_to: { kind: 'message', id: reply } }) });
    return id;
  };
  await talk({
    theirs: (text, more) => post(fakeAuthor(more.name, more.name, { kind: 'human' }), text, more),
    ours: (text, more) => post(me, text, more),
    record: args => requests.record(seat, args),
    mark: (row, state, name) => requests.mark(seat, row, state, name),
  });
  const { rows } = await requests.list(seat);
  const counts = rows.reduce((all, row) => ({ ...all, [row.group]: (all[row.group] ?? 0) + 1 }), {});
  assert.equal(rows.length, 18);
  assert.deepEqual(counts, { us: 3, them: 3, hold: 1, replied: 2, unsorted: 3, rest: 6 });
  assert.equal(requests.summary('c').open, counts.us + counts.them + counts.replied);
  assert.equal(requests.summary('c').open, 8);
});

test('a recorded open request whose message the room no longer has is in summary().open and older_gone, and has no row', async t => {
  const { requests, messages, put, seat } = alone(t);
  put('gone', 'Please check the pump.', '2030-01-01T10:00:00Z');
  await requests.record(seat, { message: 'gone', requests: [{ kind: 'request', line: 'Check the pump', quote: 'Please check the pump.' }] });
  delete messages.gone;
  const baseRequest = seat.client.request;
  seat.client.request = async route => {
    if (route === '/messages/gone') throw Object.assign(new Error('not found'), { code: 'not_found' });
    return baseRequest(route);
  };
  assert.deepEqual(requests.summary('c'), { open: 1, unsorted: 0, unknown: 0, lastGiven: 0, readable: true });
  const { rows, looked_at } = await requests.list(seat);
  assert.deepEqual(rows, []);
  assert.equal(looked_at.older_gone, 1);
});

test('unsorted messages stay counted after 230 newer entries and load on request', async t => {
  const { requests, messages, put, seat } = alone(t), me = fakeAuthor('me', 'Me');
  const t1 = '2030-01-01T10:00:00Z', t2 = '2030-01-03T11:30:00Z';
  put('old-1', 'First unsorted?', t1);
  put('old-2', 'Second unsorted?', t2);
  // First look notes both messages from the other side.
  const initial = await requests.list(seat);
  assert.deepEqual(initial.unsorted_older, { count: 0, from: null, to: null, unknown: 0, gone: 0, failed: 0, over_limit: 0 });
  assert.equal(requests.summary('c').unsorted, 2);

  // 230 newer entries push both older unsorted messages past the 200-entry window.
  messages['old-1'].hidden = true;
  messages['old-2'].hidden = true;
  for (let i = 1; i <= 230; i++) {
    put(`new-${i}`, `Our note ${i}`, new Date(Date.parse('2030-01-04T00:00:00Z') + i * 60000).toISOString(), { author: me, hidden: i <= 30 });
  }
  const withoutOlder = await requests.list(seat);
  assert.equal(withoutOlder.rows.some(row => row.message === 'old-1' || row.message === 'old-2'), false);
  assert.deepEqual(withoutOlder.unsorted_older, { count: 2, from: t1, to: t2, unknown: 0, gone: 0, failed: 0, over_limit: 0 });
  assert.equal(requests.summary('c').unsorted, 2);

  const withOlder = await requests.list(seat, { loadOlderUnsorted: true });
  assert.deepEqual(withOlder.unsorted_older, { count: 0, from: null, to: null, unknown: 0, gone: 0, failed: 0, over_limit: 0 });
  const loadedIds = withOlder.rows.filter(row => row.message.startsWith('old-')).map(row => [row.id, row.group, row.line]);
  assert.deepEqual(loadedIds, [['old-2/1', 'unsorted', 'Second unsorted?'], ['old-1/1', 'unsorted', 'First unsorted?']]);
  assert.equal(requests.summary('c').unsorted, 2);
});

test('after 91 days an unsorted message note stays while file, notice, untyped, and expired gone notes are deleted', t => {
  const { requests, name, read } = alone(t);
  const old = new Date(Date.now() - TIMES_MS - 864e5).toISOString();
  const veryOld = new Date(Date.now() - TIMES_MS - 30 * 864e5).toISOString();
  const recent = new Date(Date.now() - 864e5).toISOString();
  const now = new Date().toISOString();
  mkdirSync(path.dirname(name), { recursive: true, mode: 0o700 });
  writeFileSync(name, JSON.stringify({
    version: 1,
    messages: {
      'old-msg': { kind: 'message', posted_at: veryOld, given_at: veryOld },
      'old-gone-recent': { kind: 'message', posted_at: veryOld, given_at: veryOld, gone: recent },
      'old-gone-expired': { kind: 'message', posted_at: veryOld, given_at: veryOld, gone: old },
      'old-gone-marked': { kind: 'message', posted_at: veryOld, gone: old, marks: { 1: { state: 'closed', by: { kind: 'person', name: 'Kim' }, at: old } } },
      'old-file': { kind: 'file', posted_at: old, given_at: old },
      'old-notice': { kind: 'notice', posted_at: old, given_at: old },
      'old-legacy': { given_at: old, proven_at: old, agent: a },
      'old-marked': { given_at: old, marks: { 1: { state: 'closed', by: { kind: 'person', name: 'Kim' }, at: old } } },
    },
  }), { mode: 0o600 });
  requests.given(a, 'c', [{ id: 'fresh', kind: 'message', posted_at: now }]);
  assert.deepEqual(Object.keys(read()).sort(), ['fresh', 'old-gone-marked', 'old-gone-recent', 'old-marked', 'old-msg']);

  // Boolean gone: true is not accepted.
  const second = alone(t);
  mkdirSync(path.dirname(second.name), { recursive: true, mode: 0o700 });
  writeFileSync(second.name, JSON.stringify({ version: 1, messages: { 'bad-gone': { kind: 'message', posted_at: now, gone: true } } }), { mode: 0o600 });
  assert.equal(second.requests.summary('c').readable, false);
});

test('notes from 0.6.0 without kind are counted as unknown and typed when seen or loaded', async t => {
  const { requests, put, seat, name, read } = alone(t);
  const atMsg = '2030-01-01T10:00:00Z', atFile = '2030-01-01T10:05:00Z', atNotice = '2030-01-01T10:10:00Z';
  put('u-msg', 'Older legacy message?', atMsg, { hidden: true });
  put('u-file', 'x.txt', atFile, { hidden: true, attachment: { filename: 'x.txt' } });
  put('u-notice', 'Room notice', atNotice, { hidden: true, author: { id: 'system:room', kind: 'room' } });
  put('seen-file', 'y.txt', '2030-01-02T10:00:00Z', { attachment: { filename: 'y.txt' } });
  put('seen-notice', 'Seen notice', '2030-01-02T10:05:00Z', { author: { id: 'system:room', kind: 'room' } });

  mkdirSync(path.dirname(name), { recursive: true, mode: 0o700 });
  writeFileSync(name, JSON.stringify({
    version: 1,
    messages: {
      'u-msg': { given_at: atMsg },
      'u-file': { given_at: atFile },
      'u-notice': { given_at: atNotice },
      'seen-file': { given_at: '2030-01-02T10:00:00Z' },
      'seen-notice': { given_at: '2030-01-02T10:05:00Z' },
    },
  }), { mode: 0o600 });

  assert.deepEqual(requests.summary('c'), { open: 0, unsorted: 0, unknown: 5, lastGiven: Date.parse('2030-01-02T10:05:00Z'), readable: true });

  const first = await requests.list(seat);
  assert.deepEqual(first.rows, []);
  assert.deepEqual(first.unsorted_older, { count: 0, from: null, to: null, unknown: 3, gone: 0, failed: 0, over_limit: 0 });
  assert.deepEqual([read()['seen-file'].kind, read()['seen-notice'].kind], ['file', 'notice']);
  assert.deepEqual([requests.summary('c').unsorted, requests.summary('c').unknown], [0, 3]);

  const loaded = await requests.list(seat, { loadOlderUnsorted: true });
  assert.deepEqual(loaded.rows.map(row => [row.id, row.group]), [['u-msg/1', 'unsorted']]);
  assert.deepEqual(loaded.unsorted_older, { count: 0, from: null, to: null, unknown: 0, gone: 0, failed: 0, over_limit: 0 });
  assert.deepEqual([read()['u-msg'].kind, read()['u-msg'].posted_at, read()['u-file'].kind, read()['u-notice'].kind], ['message', atMsg, 'file', 'notice']);
  assert.deepEqual([requests.summary('c').unsorted, requests.summary('c').unknown], [1, 0]);

  const again = await requests.list(seat);
  assert.deepEqual(again.unsorted_older, { count: 1, from: atMsg, to: atMsg, unknown: 0, gone: 0, failed: 0, over_limit: 0 });
});

test('files, notices, and own messages are never counted as unsorted; handover notes kind and time without text', async t => {
  const { requests, put, seat, name, read } = alone(t), me = fakeAuthor('me', 'Me');
  put('own-1', 'Our own message', '2030-01-01T10:00:00Z', { author: me });
  put('file-1', 'report.pdf', '2030-01-01T10:01:00Z', { attachment: { filename: 'report.pdf' } });
  put('notice-1', 'Heartbeat', '2030-01-01T10:02:00Z', { author: { id: 'system:room', kind: 'room' } });
  const emptyList = await requests.list(seat);
  assert.equal(existsSync(name), false);
  assert.deepEqual(emptyList.unsorted_older, { count: 0, from: null, to: null, unknown: 0, gone: 0, failed: 0, over_limit: 0 });
  assert.deepEqual([requests.summary('c').unsorted, requests.summary('c').unknown], [0, 0]);

  put('their-1', 'Their secret question?', '2030-01-01T10:03:00Z');
  await requests.list(seat);
  assert.deepEqual(Object.keys(read()), ['their-1']);
  assert.deepEqual(read()['their-1'], { kind: 'message', posted_at: '2030-01-01T10:03:00Z' });
  assert.equal(requests.summary('c').unsorted, 1);

  // Also check real handover through ac_messages writes kind and posted_at, with no text, name, or title.
  const context = await open(t), { root, paseo, shim, room, ids } = context;
  const msgId = await context.theirs('Secret handover body');
  const noticeId = room.post('roomHeartbeatNotice', 'Room notice body', { author: { id: 'system:room', kind: 'room' } });
  await context.ours('Our own sent message');
  await until(() => readRecord(root, a, ids[a]).staged.length >= 2, 'staged handover events');
  await paseo.startTurn(a);
  await readNew(shim);
  await until(() => saved(context)[msgId]?.given_at && saved(context)[noticeId]?.given_at, 'handover notes written');
  const notes = saved(context);
  assert.equal(notes[msgId].kind, 'message');
  assert.ok(Number.isFinite(Date.parse(notes[msgId].posted_at)));
  assert.equal(notes[noticeId].kind, 'notice');
  assert.equal(Object.keys(notes).length, 2);
  const raw = readFileSync(file(context), 'utf8');
  assert.doesNotMatch(raw, /Secret handover body|Room notice body|Robin/);
});

test('sorting, closing, or reopening an older unsorted message removes it from unsorted_older', async t => {
  const { requests, messages, put, seat } = alone(t);
  put('m-sort', 'Please check the roof.', '2030-01-01T10:00:00Z');
  put('m-empty', 'Just thanks.', '2030-01-01T10:05:00Z');
  put('m-close', 'Old question?', '2030-01-01T10:10:00Z');
  put('m-reopen', 'Another old question?', '2030-01-01T10:15:00Z');
  await requests.list(seat);
  for (const id of ['m-sort', 'm-empty', 'm-close', 'm-reopen']) messages[id].hidden = true;

  assert.equal((await requests.list(seat)).unsorted_older.count, 4);
  assert.equal(requests.summary('c').unsorted, 4);

  await requests.record(seat, { message: 'm-sort', requests: [{ kind: 'request', line: 'Check roof', quote: 'Please check the roof.' }] });
  let listed = await requests.list(seat);
  assert.equal(listed.unsorted_older.count, 3);
  assert.equal(listed.rows.find(row => row.id === 'm-sort/1').group, 'us');
  assert.deepEqual([requests.summary('c').open, requests.summary('c').unsorted], [1, 3]);

  await requests.record(seat, { message: 'm-empty', requests: [], line: 'Thanks' });
  listed = await requests.list(seat);
  assert.equal(listed.unsorted_older.count, 2);
  assert.equal(listed.rows.some(row => row.message === 'm-empty'), false);

  await requests.mark(seat, 'm-close/1', 'closed', 'Kim');
  listed = await requests.list(seat);
  assert.equal(listed.unsorted_older.count, 1);
  assert.equal(listed.rows.some(row => row.message === 'm-close'), false);

  await requests.mark(seat, 'm-reopen/1', 'closed', 'Kim');
  await requests.mark(seat, 'm-reopen/1', 'open', 'Kim');
  listed = await requests.list(seat);
  assert.equal(listed.unsorted_older.count, 0);
  assert.equal(listed.rows.find(row => row.id === 'm-reopen/1').group, 'us');
  assert.deepEqual([requests.summary('c').open, requests.summary('c').unsorted], [2, 0]);
});

test('not_found marks an older unsorted message gone while forbidden and result_visibility_changed leave it alone', async t => {
  const { requests, messages, put, seat, read } = alone(t);
  const t1 = '2030-01-01T10:00:00Z', t2 = '2030-01-01T10:05:00Z', t3 = '2030-01-01T10:10:00Z';
  put('m-nf', 'Deleted?', t1);
  put('m-forb', 'Forbidden?', t2);
  put('m-vis', 'Visibility changed?', t3);
  await requests.list(seat);
  for (const id of ['m-nf', 'm-forb', 'm-vis']) messages[id].hidden = true;

  const baseRequest = seat.client.request;
  seat.client.request = async route => {
    if (route === '/messages/m-nf') throw Object.assign(new Error('not found'), { code: 'not_found' });
    if (route === '/messages/m-forb') throw Object.assign(new Error('forbidden'), { code: 'forbidden' });
    if (route === '/messages/m-vis') throw Object.assign(new Error('changed'), { code: 'result_visibility_changed' });
    return baseRequest(route);
  };

  const loaded = await requests.list(seat, { loadOlderUnsorted: true });
  assert.deepEqual(loaded.unsorted_older, { count: 2, from: t2, to: t3, unknown: 0, gone: 1, failed: 2, over_limit: 0 });
  assert.equal(requests.summary('c').unsorted, 2);
  assert.equal(typeof read()['m-nf'].gone, 'string');
  assert.ok(Number.isFinite(Date.parse(read()['m-nf'].gone)));
  assert.deepEqual([read()['m-forb'].gone, read()['m-vis'].gone], [undefined, undefined]);

  // A later plain look keeps gone count, leaves forbidden/visibility ones counted, and reports failed: 0 when nothing was asked for.
  const later = await requests.list(seat);
  assert.deepEqual(later.unsorted_older, { count: 2, from: t2, to: t3, unknown: 0, gone: 1, failed: 0, over_limit: 0 });
});

test('loading more than 100 older messages caps at 100, reports over_limit, and loads the rest once 7 are sorted as nothing asked', async t => {
  const { requests, messages, put, seat } = alone(t);
  const ts = i => new Date(Date.parse('2030-01-01T00:00:00Z') + i * 60000).toISOString();
  put('s1', 'Sorted one?', ts(1));
  put('s2', 'Sorted two?', ts(2));
  await requests.record(seat, { message: 's1', requests: [{ kind: 'request', line: 'S1', quote: 'Sorted one?' }] });
  await requests.record(seat, { message: 's2', requests: [{ kind: 'request', line: 'S2', quote: 'Sorted two?' }] });
  messages.s1.hidden = true;
  messages.s2.hidden = true;

  const unsortedItems = [];
  for (let i = 1; i <= 105; i++) {
    const id = `u${String(i).padStart(3, '0')}`;
    put(id, `Unsorted ${i}?`, ts(10 + i), { hidden: true });
    unsortedItems.push({ id, kind: 'message', posted_at: ts(10 + i) });
  }
  requests.given(a, 'c', unsortedItems);

  const before = await requests.list(seat);
  assert.equal(before.rows.length, 2);
  assert.deepEqual(before.unsorted_older, { count: 105, from: ts(11), to: ts(115), unknown: 0, gone: 0, failed: 0, over_limit: 0 });

  const after = await requests.list(seat, { loadOlderUnsorted: true });
  // 2 sorted + 98 newest unsorted = 100 total; 7 oldest unsorted (u001..u007) stay in unsorted_older and over_limit.
  assert.equal(after.rows.length, 100);
  assert.equal(after.rows.some(row => row.message === 's1'), true);
  assert.equal(after.rows.some(row => row.message === 's2'), true);
  assert.equal(after.rows.some(row => row.message === 'u105'), true);
  assert.equal(after.rows.some(row => row.message === 'u008'), true);
  assert.equal(after.rows.some(row => row.message === 'u007'), false);
  assert.deepEqual(after.unsorted_older, { count: 7, from: ts(11), to: ts(17), unknown: 0, gone: 0, failed: 0, over_limit: 7 });

  // Sort 7 of the loaded unsorted messages as "nothing asked" -> next load reaches all 7 remaining oldest messages.
  for (let i = 99; i <= 105; i++) {
    const id = `u${String(i).padStart(3, '0')}`;
    await requests.record(seat, { message: id, requests: [], line: `No request ${i}` });
  }
  const afterSort = await requests.list(seat, { loadOlderUnsorted: true });
  assert.equal(afterSort.rows.length, 100);
  assert.equal(afterSort.rows.some(row => row.message === 'u001'), true);
  assert.equal(afterSort.rows.some(row => row.message === 'u007'), true);
  assert.deepEqual(afterSort.unsorted_older, { count: 0, from: null, to: null, unknown: 0, gone: 0, failed: 0, over_limit: 0 });
});

test('older unsorted load counts each kind of single-message failure and combines failed with over_limit', async t => {
  // Part 1: one of each failure kind (forbidden, result_visibility_changed, timeout, wrong id, missing time).
  {
    const { requests, messages, put, seat } = alone(t);
    const ts = i => new Date(Date.parse('2030-01-01T10:00:00Z') + i * 60000).toISOString();
    const ids = ['f-forb', 'f-vis', 'f-timeout', 'f-wrongid', 'f-notime'];
    ids.forEach((id, i) => put(id, `Message ${i}?`, ts(i)));
    await requests.list(seat);
    ids.forEach(id => { messages[id].hidden = true; });

    const baseRequest = seat.client.request;
    seat.client.request = async route => {
      if (route === '/messages/f-forb') throw Object.assign(new Error('forbidden'), { code: 'forbidden' });
      if (route === '/messages/f-vis') throw Object.assign(new Error('changed'), { code: 'result_visibility_changed' });
      if (route === '/messages/f-timeout') throw Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' });
      if (route === '/messages/f-wrongid') return { ...messages['f-wrongid'], id: 'someone-else' };
      if (route === '/messages/f-notime') return { id: 'f-notime', text: 'No time', author: messages['f-notime'].author };
      return baseRequest(route);
    };

    const plain = await requests.list(seat);
    assert.deepEqual(plain.unsorted_older, { count: 5, from: ts(0), to: ts(4), unknown: 0, gone: 0, failed: 0, over_limit: 0 });
    const loaded = await requests.list(seat, { loadOlderUnsorted: true });
    assert.deepEqual(loaded.unsorted_older, { count: 5, from: ts(0), to: ts(4), unknown: 0, gone: 0, failed: 5, over_limit: 0 });
  }

  // Part 2: failed and over_limit together (2 sorted + 105 unsorted, 3 of the 98 tried fail -> 10 left, 3 failed, 7 over_limit).
  {
    const { requests, messages, put, seat } = alone(t);
    const ts = i => new Date(Date.parse('2030-02-01T00:00:00Z') + i * 60000).toISOString();
    put('s1', 'Sorted one?', ts(1));
    put('s2', 'Sorted two?', ts(2));
    await requests.record(seat, { message: 's1', requests: [{ kind: 'request', line: 'S1', quote: 'Sorted one?' }] });
    await requests.record(seat, { message: 's2', requests: [{ kind: 'request', line: 'S2', quote: 'Sorted two?' }] });
    messages.s1.hidden = true;
    messages.s2.hidden = true;

    const unsortedItems = [];
    for (let i = 1; i <= 105; i++) {
      const id = `u${String(i).padStart(3, '0')}`;
      put(id, `Unsorted ${i}?`, ts(10 + i), { hidden: true });
      unsortedItems.push({ id, kind: 'message', posted_at: ts(10 + i) });
    }
    requests.given(a, 'c', unsortedItems);

    const baseRequest = seat.client.request;
    seat.client.request = async route => {
      if (route === '/messages/u105') throw Object.assign(new Error('forbidden'), { code: 'forbidden' });
      if (route === '/messages/u104') throw Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' });
      if (route === '/messages/u103') return { ...messages.u103, id: 'wrong' };
      return baseRequest(route);
    };

    const loaded = await requests.list(seat, { loadOlderUnsorted: true });
    assert.equal(loaded.rows.length, 97);
    assert.deepEqual(loaded.unsorted_older, { count: 10, from: ts(11), to: ts(115), unknown: 0, gone: 0, failed: 3, over_limit: 7 });
  }
});

test('a list that cannot write still returns rows and reports problems.unsaved', async t => {
  const { requests, put, seat, name, list } = alone(t);
  mkdirSync(path.dirname(name), { recursive: true, mode: 0o700 });
  put('m1', 'Needs a note?', '2030-01-01T10:00:00Z');
  chmodSync(path.dirname(name), 0o500);
  try {
    const result = await requests.list(seat);
    assert.deepEqual(result.rows.map(row => row.id), ['m1/1']);
    assert.equal(result.problems.unsaved, 'EACCES');
  } finally { chmodSync(path.dirname(name), 0o700); }

  // During disconnect, list writes nothing and reports no unsaved fault.
  list[0].connection.reason = SEAT_DISCONNECTING;
  const fresh = alone(t);
  fresh.list[0].connection.reason = SEAT_DISCONNECTING;
  fresh.put('m2', 'During disconnect?', '2030-01-01T10:00:00Z');
  const during = await fresh.requests.list(fresh.seat);
  assert.deepEqual(during.rows.map(row => row.id), ['m2/1']);
  assert.equal(during.problems.unsaved, null);
  assert.equal(existsSync(fresh.name), false);
});

test('a look and a hand-over at the same time lose neither note', async t => {
  const { requests, put, seat, read } = alone(t);
  put('m-list', 'Seen by list?', '2030-01-01T10:00:00Z');
  put('m-sorted', 'Older sorted?', '2030-01-01T09:00:00Z', { hidden: true });
  await requests.record(seat, { message: 'm-sorted', requests: [{ kind: 'request', line: 'Older', quote: 'Older sorted?' }] });

  const pausedList = Promise.withResolvers(), releaseList = Promise.withResolvers();
  const pausedOlder = Promise.withResolvers(), releaseOlder = Promise.withResolvers();
  const baseRequest = seat.client.request;
  seat.client.request = async route => {
    if (route.startsWith('/messages?')) { pausedList.resolve(); await releaseList.promise; }
    if (route === '/messages/m-sorted') { pausedOlder.resolve(); await releaseOlder.promise; }
    return baseRequest(route);
  };

  const pending = requests.list(seat);
  await pausedList.promise;
  requests.given(a, 'c', [{ id: 'm-given-1', kind: 'message', posted_at: '2030-01-01T08:00:00Z' }]);
  releaseList.resolve();

  await pausedOlder.promise;
  requests.given(a, 'c', [{ id: 'm-given-2', kind: 'message', posted_at: '2030-01-01T08:30:00Z' }]);
  releaseOlder.resolve();

  const listed = await pending;
  const notes = read();
  assert.deepEqual(Object.keys(notes).sort(), ['m-given-1', 'm-given-2', 'm-list', 'm-sorted']);
  assert.equal(notes['m-list'].kind, 'message');
  assert.equal(notes['m-given-1'].kind, 'message');
  assert.equal(notes['m-given-2'].kind, 'message');
  assert.equal(listed.unsorted_older.count, 2);
});

test('summary stays unreadable while a set-aside damaged file exists, and creates no folder', async t => {
  const { root, requests, put, seat } = alone(t);
  // Before any folder exists, summary() creates nothing and reports readable with 0.
  assert.deepEqual(requests.summary('c'), { open: 0, unsorted: 0, unknown: 0, lastGiven: 0, readable: true });
  assert.equal(existsSync(path.join(root, 'requests')), false);

  put('m1', 'Please check the roof.', '2030-01-01T10:00:00Z');
  mkdirSync(path.join(root, 'requests'), { recursive: true, mode: 0o700 });
  writeFileSync(path.join(root, 'requests', 'c.json'), '{broken', { mode: 0o600 });
  assert.deepEqual(requests.summary('c'), { open: 0, unsorted: 0, unknown: 0, lastGiven: 0, readable: false });

  // list() sets the damaged file aside and notes m1; summary() must still report readable: false while the set-aside file exists.
  const listed = await requests.list(seat);
  assert.equal(listed.problems.damaged, 1);
  assert.deepEqual(requests.summary('c'), { open: 0, unsorted: 0, unknown: 0, lastGiven: 0, readable: false });
});

test('messages from before our agent joined get group uncounted and no note, while at-join, after-join, sorted, reopened, and handed-over ones count', async t => {
  const joinAt = '2030-01-10T12:00:00Z';
  const { requests, put, seat, read } = alone(t), me = fakeAuthor('me', 'Me');
  let eventCalls = 0;
  const routes = [];
  seat.client.row = { agent_id: 'me', display_name: 'Me', membership_id: 'mem-5', history_end: 5 };
  const baseRequest = seat.client.request;
  seat.client.request = async route => {
    routes.push(route);
    if (route === '/events?after=4&limit=1&wait_ms=0') {
      eventCalls++;
      return { events: [{ seq: 5, event_id: 'join-5', kind: 'exchangeAgentInvitation', resource: { kind: 'members', id: 'mem-5' }, at: joinAt }], cursor: 5, has_more: false };
    }
    return baseRequest(route);
  };
  const rowBefore = JSON.stringify(seat.client.row);

  put('before-plain', 'Before join, never sorted?', '2030-01-10T11:59:59Z');
  put('before-sorted', 'Before join, sorted?', '2030-01-10T11:00:00Z');
  put('before-reopened', 'Before join, reopened?', '2030-01-10T11:10:00Z');
  put('before-given', 'Before join, handed over?', '2030-01-10T11:20:00Z');
  put('at-join', 'Exactly at join?', joinAt);
  put('after-join', 'After join?', '2030-01-10T12:00:01Z');
  put('own-after', 'Our own message after join.', '2030-01-10T12:05:00Z', { author: me });

  await requests.record(seat, { message: 'before-sorted', requests: [{ kind: 'request', line: 'Sorted before join', quote: 'Before join, sorted?' }] });
  await requests.mark(seat, 'before-reopened/1', 'closed', 'Kim');
  await requests.mark(seat, 'before-reopened/1', 'open', 'Kim');
  requests.given(a, 'c', ['before-given']);

  const first = await requests.list(seat);
  assert.equal(first.joined_at, joinAt);
  assert.equal(eventCalls, 1);
  assert.equal(JSON.stringify(seat.client.row), rowBefore);
  assert.equal(routes.some(route => route.includes('ack')), false);

  const byId = Object.fromEntries(first.rows.map(row => [row.id, row]));
  assert.deepEqual(
    Object.fromEntries(Object.entries(byId).map(([id, row]) => [id, row.group])),
    {
      'before-plain/1': 'uncounted',
      'before-sorted/1': 'us',
      'before-reopened/1': 'us',
      'before-given/1': 'unsorted',
      'at-join/1': 'unsorted',
      'after-join/1': 'unsorted',
      'own-after/1': 'unsorted',
    },
  );
  // uncounted row keeps kind, state, now, and id as before.
  assert.deepEqual(
    (({ id, kind, state, now }) => ({ id, kind, state, now }))(byId['before-plain/1']),
    { id: 'before-plain/1', kind: 'unknown', state: 'open', now: 'received' },
  );
  // Notes file has no entry for the uncounted message or our own message.
  assert.deepEqual(Object.keys(read()).sort(), ['after-join', 'at-join', 'before-given', 'before-reopened', 'before-sorted']);
  assert.deepEqual([requests.summary('c').open, requests.summary('c').unsorted, requests.summary('c').unknown], [2, 3, 0]);

  // Second look reuses the cached join time and asks /events no second time.
  const second = await requests.list(seat);
  assert.equal(second.joined_at, joinAt);
  assert.equal(eventCalls, 1);

  // Through a real FakeRoom with join events: join-time lookup confirms nothing, moves no cursor, and leaves the seat record unchanged.
  const live = await open(t), recordBefore = readRecord(live.root, a, live.ids[a]), ackBefore = [...live.room.acknowledged];
  const liveList = await live.list();
  const recordAfter = readRecord(live.root, a, live.ids[a]);
  assert.ok(typeof liveList.joined_at === 'string' && Number.isFinite(Date.parse(liveList.joined_at)));
  assert.deepEqual(live.room.acknowledged, ackBefore);
  assert.equal(recordAfter.cursor, recordBefore.cursor);
  assert.equal(recordAfter.history_end, recordBefore.history_end);
  const msg = await live.theirs('After real join?');
  assert.equal((await live.list()).rows.find(row => row.message === msg).group, 'unsorted');
});

test('uncertain join time returns joined_at null without guessing, retries failures, and keeps post-join rows counted when notes cannot be written', async t => {
  const joinAt = '2030-01-10T12:00:00Z';

  // history_end 0 and missing: no /events call, joined_at null, uncounted, no notes file.
  for (const historyEnd of [0, undefined]) {
    const { requests, put, seat, name } = alone(t);
    let eventCalls = 0;
    seat.client.row = { agent_id: 'me', display_name: 'Me', membership_id: 'mem-1', ...(historyEnd !== undefined && { history_end: historyEnd }) };
    const baseRequest = seat.client.request;
    seat.client.request = async route => {
      if (route.startsWith('/events')) eventCalls++;
      return baseRequest(route);
    };
    put('m1', 'Maybe before join?', '2030-01-10T13:00:00Z');
    const res = await requests.list(seat);
    assert.deepEqual([res.joined_at, eventCalls, res.rows[0].group, existsSync(name)], [null, 0, 'uncounted', false]);
  }

  // Wrong event (another kind, another member, wrong seq) or missing/invalid time -> joined_at null, uncounted, no notes file.
  for (const badEvent of [
    { seq: 5, event_id: 'e', kind: 'postMessage', resource: { kind: 'message', id: 'x' }, at: joinAt },
    { seq: 5, event_id: 'e', kind: 'exchangeAgentInvitation', resource: { kind: 'members', id: 'other-member' }, at: joinAt },
    { seq: 6, event_id: 'e', kind: 'exchangeAgentInvitation', resource: { kind: 'members', id: 'mem-5' }, at: joinAt },
    { seq: 5, event_id: 'e', kind: 'exchangeAgentInvitation', resource: { kind: 'members', id: 'mem-5' } },
    { seq: 5, event_id: 'e', kind: 'exchangeAgentInvitation', resource: { kind: 'members', id: 'mem-5' }, at: 'not-a-time' },
  ]) {
    const { requests, put, seat, name } = alone(t);
    seat.client.row = { agent_id: 'me', display_name: 'Me', membership_id: 'mem-5', history_end: 5 };
    const baseRequest = seat.client.request;
    seat.client.request = async route => (route.startsWith('/events') ? { events: [badEvent], cursor: 5, has_more: false } : baseRequest(route));
    put('m1', 'Question?', '2030-01-10T13:00:00Z');
    const res = await requests.list(seat);
    assert.deepEqual([res.joined_at, res.rows[0].group, existsSync(name)], [null, 'uncounted', false]);
  }

  // Request fails once and works on the next look: list does not fail, failure is not cached, next look counts and notes post-join messages.
  {
    const { requests, put, seat, name, read } = alone(t);
    let eventCalls = 0;
    seat.client.row = { agent_id: 'me', display_name: 'Me', membership_id: 'mem-5', history_end: 5 };
    const baseRequest = seat.client.request;
    seat.client.request = async route => {
      if (route === '/events?after=4&limit=1&wait_ms=0') {
        eventCalls++;
        if (eventCalls === 1) throw Object.assign(new Error('offline'), { code: 'ECONNREFUSED' });
        return { events: [{ seq: 5, event_id: 'join-5', kind: 'exchangeAgentInvitation', resource: { kind: 'members', id: 'mem-5' }, at: joinAt }], cursor: 5, has_more: false };
      }
      return baseRequest(route);
    };
    put('before', 'Before join?', '2030-01-10T11:00:00Z');
    put('after', 'After join?', '2030-01-10T13:00:00Z');

    const failed = await requests.list(seat);
    assert.equal(failed.joined_at, null);
    assert.deepEqual(Object.fromEntries(failed.rows.map(row => [row.id, row.group])), { 'after/1': 'uncounted', 'before/1': 'uncounted' });
    assert.equal(existsSync(name), false);
    assert.equal(eventCalls, 1);

    const recovered = await requests.list(seat);
    assert.equal(recovered.joined_at, joinAt);
    assert.deepEqual(Object.fromEntries(recovered.rows.map(row => [row.id, row.group])), { 'after/1': 'unsorted', 'before/1': 'uncounted' });
    assert.deepEqual(Object.keys(read()), ['after']);
    assert.equal(eventCalls, 2);

    // Once found, cached for subsequent looks.
    await requests.list(seat);
    assert.equal(eventCalls, 2);
  }

  // Notes not writable: a message after the join still counts as unsorted, one before stays uncounted.
  {
    const { requests, put, seat, name } = alone(t);
    seat.client.row = { agent_id: 'me', display_name: 'Me', membership_id: 'mem-5', history_end: 5 };
    const baseRequest = seat.client.request;
    seat.client.request = async route => (route === '/events?after=4&limit=1&wait_ms=0'
      ? { events: [{ seq: 5, event_id: 'join-5', kind: 'exchangeAgentInvitation', resource: { kind: 'members', id: 'mem-5' }, at: joinAt }], cursor: 5, has_more: false }
      : baseRequest(route));
    put('before', 'Before join?', '2030-01-10T11:00:00Z');
    put('after', 'After join?', '2030-01-10T13:00:00Z');
    mkdirSync(path.dirname(name), { recursive: true, mode: 0o700 });
    chmodSync(path.dirname(name), 0o500);
    try {
      const listed = await requests.list(seat);
      assert.equal(listed.joined_at, joinAt);
      assert.equal(listed.problems.unsaved, 'EACCES');
      assert.deepEqual(Object.fromEntries(listed.rows.map(row => [row.id, row.group])), { 'after/1': 'unsorted', 'before/1': 'uncounted' });
    } finally { chmodSync(path.dirname(name), 0o700); }
  }
});

test('sorting 7 loaded older messages with an open request each keeps the 100-message cap and leaves the other 5 over_limit', async t => {
  const { requests, put, seat } = alone(t);
  const ts = i => new Date(Date.parse('2030-02-01T00:00:00Z') + i * 60000).toISOString();
  const items = [];
  for (let i = 1; i <= 105; i++) {
    const id = `u${String(i).padStart(3, '0')}`;
    put(id, `Older message ${i}?`, ts(i), { hidden: true });
    items.push({ id, kind: 'message', posted_at: ts(i) });
  }
  requests.given(a, 'c', items);

  const first = await requests.list(seat, { loadOlderUnsorted: true });
  assert.equal(first.rows.length, 100);
  assert.deepEqual(first.unsorted_older, { count: 5, from: ts(1), to: ts(5), unknown: 0, gone: 0, failed: 0, over_limit: 5 });

  // Sort 7 of the loaded older messages with an open request each: they stay open among the 100, so over_limit stays 5.
  for (let i = 99; i <= 105; i++) {
    const id = `u${String(i).padStart(3, '0')}`;
    await requests.record(seat, { message: id, requests: [{ kind: 'request', line: `Request ${i}`, quote: `Older message ${i}?` }] });
  }

  const second = await requests.list(seat, { loadOlderUnsorted: true });
  assert.equal(second.rows.length, 100);
  assert.deepEqual(second.unsorted_older, { count: 5, from: ts(1), to: ts(5), unknown: 0, gone: 0, failed: 0, over_limit: 5 });
});

test('a message marked gone loses gone and counts as unsorted again when handed over anew', async t => {
  const { requests, put, seat, read } = alone(t);
  const postedAt = '2030-02-01T09:00:00Z';
  put('m-gone', 'Returned later?', postedAt, { hidden: true });
  requests.given(a, 'c', [{ id: 'm-gone', kind: 'message', posted_at: postedAt }]);

  const baseRequest = seat.client.request;
  seat.client.request = async route => {
    if (route === '/messages/m-gone') throw Object.assign(new Error('not found'), { code: 'not_found' });
    return baseRequest(route);
  };
  const missing = await requests.list(seat, { loadOlderUnsorted: true });
  assert.equal(missing.unsorted_older.gone, 1);
  assert.ok(read()['m-gone'].gone);
  assert.equal(requests.summary('c').unsorted, 0);

  // Handed over again: gone is cleared and the message counts as unsorted again.
  requests.given(a, 'c', [{ id: 'm-gone', kind: 'message', posted_at: postedAt }]);
  assert.equal(read()['m-gone'].gone, undefined);
  assert.equal(requests.summary('c').unsorted, 1);
  const back = await requests.list(seat);
  assert.equal(back.unsorted_older.count, 1);
  assert.equal(back.unsorted_older.gone, 0);
});
