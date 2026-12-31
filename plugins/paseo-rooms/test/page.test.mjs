// The page of the owner: what the plugin tells it, the words it shows, and what the page file may not contain.
// How it looks and how it behaves in a browser is checked by scripts/page-check.mjs.
import assert from 'node:assert/strict';
import fs, { chmodSync, lstatSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import vm from 'node:vm';
import { Rooms } from '../server/rooms.mjs';
import { Bindings, SEAT_DISCONNECTING } from '../server/storage.mjs';
import * as choice from '../client/choice.mjs';
const { askedAgent, clearChosen, isChosen, keepPicked, markChosen, paramsOf, remember } = choice;
import { coverTimer, decideFrameError, FRAME_COVER_MS, FRAME_GIVE_UP_MESSAGE, FRAME_RELOAD_LIMIT, isCovered, isDark, isDrawn, openingPage, partsOf, uncovered, viewOf } from '../client/view.mjs';
import { fakeAuthor } from '../test-support/fake-room.mjs';
import { agents, allPoll, FakePaseo, openRequest, runRooms, setup, start, withPaseo } from '../test-support/plugin.mjs';
import { ShimClient } from '../test-support/shim.mjs';
import { readRecord, stopBeforeRemoval, until } from '../test-support/storage.mjs';

const [a, b, c] = agents;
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
  const id = await room.post('postMessage', 'Could you look?', { senders: { author: fakeAuthor('person-1', 'Robin', { kind: 'human' }) } });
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
  assert.deepEqual([shut.closed, shut.note, shut.source], [{ by: 'Kim', at: '2 Jan 10:00' }, back.note, 'First line (not sorted)']);

  assert.deepEqual(rowOf({ row: { state: 'closed', by: person, at, group: 'rest' } }).closed, { by: 'Kim', at: '2 Jan 10:00' });
  assert.deepEqual(rowOf({ row: { state: 'closed', by: person, at: '2030-01-01T09:05:00.000Z', group: 'rest' } }).closed, { by: 'Kim', at: '1 Jan 09:05' });
  assert.equal(rowOf({ row: { part: 2, parts: 3 } }).part, '2 of 3');
  assert.equal(rowOf().part, '');
  // A reply closes nothing, and a closed row shows no second word beside its closed tag.
  const openReplied = rowOf({ row: { now: 'reply_sent_still_open' }, message: { answers: [answer] } });
  assert.equal(openReplied.current, 'We replied');
  assert.match(openReplied.replies.label, /still open/);
  assert.equal(rowOf({ row: { now: 'reply_sent_still_open', state: 'closed', by: person, at, group: 'rest' }, message: { answers: [answer] } }).current, '');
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
    assert.deepEqual(view.groups.map(group => [group.count, group.empty]), Array(6).fill(['?', 'Not known now.']));
    assert.equal(view.unsorted, null);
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
    [{ connection: { handover: { unread: 2 } } }, 'It is not certain that our agent has read 2 messages.'], [{ list: { problems: { damaged: 1, unsaved: null } } }, /damaged/], [{ list: { problems: { damaged: 0, unsaved: 'ENOSPC' } } }, /could not be saved/],
    [{ list: { looked_at: { messages: 1, from: at, complete: false, files_left_out: 0, notices_left_out: 0, older_gone: 0, older_not_loaded: 1 } } }, /not complete/]];
  for (const [change, expected] of faults) {
    const fault = faultOf(change);
    assert.deepEqual([fault.isHealthy, fault.badge], [false, 'Fault'], String(expected));
    if (typeof expected === 'string') assert.equal(fault.text, expected);
    else assert.match(fault.text, expected);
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

test('openingPage puts only dark or light in front of the page, before its styles', () => {
  const page = readFileSync(new URL('../client/page.html.txt', import.meta.url), 'utf8');
  const darkPage = openingPage(page, true);
  const lightPage = openingPage(page, false);
  assert.equal(darkPage, `<script>document.documentElement.dataset.theme = "dark"</script>\n${page}`);
  assert.equal(lightPage, `<script>document.documentElement.dataset.theme = "light"</script>\n${page}`);
  assert.ok(darkPage.indexOf('<script>') < darkPage.indexOf('<style>'));
  assert.ok(lightPage.indexOf('<script>') < lightPage.indexOf('<style>'));

  // Only the two fixed words can enter; strings from a room or colour never pass through.
  for (const raw of ['dark"</script><img src=x>', '#101319', 'room name']) {
    const built = openingPage('<style></style>', raw);
    assert.equal(built, '<script>document.documentElement.dataset.theme = "dark"</script>\n<style></style>');
    assert.ok(!built.includes(raw));
  }
  for (const raw of ['', 0, null, undefined]) {
    assert.equal(openingPage('<style></style>', raw), '<script>document.documentElement.dataset.theme = "light"</script>\n<style></style>');
  }

  // Running the prepended script sets document.documentElement.dataset.theme to the chosen word.
  for (const [dark, expected] of [[true, 'dark'], [false, 'light']]) {
    const match = /^<script>([^<]+)<\/script>\n/.exec(openingPage(page, dark));
    assert.ok(match);
    const document = { documentElement: { dataset: {} } };
    vm.runInNewContext(match[1], { document });
    assert.equal(document.documentElement.dataset.theme, expected);
  }
});

test('each frame has its own cover, which its page or its time takes away', t => {
  assert.equal(FRAME_COVER_MS, 3000);
  assert.deepEqual([{ type: 'drawn' }, { type: 'ready' }, { type: 'mark' }, 'drawn', null, undefined].map(isDrawn), [true, false, false, false, false, false]);

  const first = { reloads: 0, givenUp: false }, second = { reloads: 1, givenUp: false };
  assert.equal(isCovered(first, -1), true, 'from the first drawing of the screen');
  assert.equal(isCovered(first, uncovered(-1, 0)), false);
  assert.equal(isCovered(second, uncovered(-1, 0)), true, 'a reload has its own cover');
  assert.equal(isCovered(second, uncovered(uncovered(-1, 0), 0)), true, 'a late word of the earlier frame');
  assert.equal(isCovered(second, uncovered(-1, 1)), false);
  assert.equal(uncovered(uncovered(-1, 1), 0), 1, 'an earlier frame brings no cover back');
  assert.equal(isCovered({ reloads: 3, givenUp: true }, -1), false, 'no cover beside the give-up sentence');

  t.mock.timers.enable({ apis: ['setTimeout'] });
  let timesUp = 0;
  coverTimer(() => timesUp++);
  t.mock.timers.tick(FRAME_COVER_MS - 1);
  assert.equal(timesUp, 0);
  t.mock.timers.tick(1);
  assert.equal(timesUp, 1);
  const stop = coverTimer(() => timesUp++);
  stop();
  t.mock.timers.tick(FRAME_COVER_MS);
  assert.equal(timesUp, 1, 'a timer that was stopped on leaving');
});

test('the page says "ready" at once and, once, "drawn" after two animation frames', () => {
  const page = readFileSync(new URL('../client/page.html.txt', import.meta.url), 'utf8');
  const [, script] = /<script>\n([\s\S]*)<\/script>\s*$/.exec(page);
  const said = [], frames = [], element = { addEventListener() {} };
  vm.runInNewContext(script, {
    window: { parent: { postMessage: message => said.push(message.type) }, addEventListener() {} },
    document: { getElementById: () => element },
    requestAnimationFrame: callback => frames.push(callback),
  });
  assert.deepEqual([said, frames.length], [['ready'], 1]);
  frames.shift()();
  assert.deepEqual([said, frames.length], [['ready'], 1], 'one frame comes before the first drawing');
  frames.shift()();
  assert.deepEqual([said, frames.length], [['ready', 'drawn'], 0]);
});

test('the screen lays the cover over the frame and takes clicks past it', () => {
  const code = readFileSync(new URL('../client/screen.tsx', import.meta.url), 'utf8').replace(/^\s*\/\/.*$/gm, '');
  const [cover] = /<View testID="rooms-frame-cover"[^>]*\/>/.exec(code) ?? [''];
  assert.match(cover, /pointerEvents="none"/);
  assert.match(cover, /\baria-hidden\b/);
  assert.match(code, /<HtmlFrame\b[^>]*\bonMessage=\{onFrameMessage\}[^>]*\/>\s*\{covered \? <View testID="rooms-frame-cover"/, 'the cover lies over the frame');
  assert.match(code, /backgroundColor: theme\.colors\.surface0 \}\), \[theme\.colors\.surface0\]\);\s*const giveUpStyle/);
  assert.match(code, /const covered = isCovered\(frameState, bare\);/);
  assert.match(code, /useEffect\(\(\) => covered \? coverTimer\([^;]*uncovered\(newest, frameState\.reloads\)[^;]*: undefined, \[covered, frameState\.reloads\]\);/);
  assert.match(code, /if \(isDrawn\(message\)\) setBare\(newest => uncovered\(newest, shownReload\)\);/);
});

test('the page file loads nothing from elsewhere and never makes HTML of a text', () => {
  const page = readFileSync(new URL('../client/page.html.txt', import.meta.url), 'utf8');
  assert.doesNotMatch(page, /https?:|\/\/[a-z0-9-]+\.[a-z]|url\(|@import|<link|<img|<iframe|\bsrc\s*=/i);
  assert.doesNotMatch(page, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\b|new Function|DOMParser|\bfetch\b|XMLHttpRequest|WebSocket|\son[a-z]+\s*=\s*["']/);
});

test('a disconnecting connection says how to finish it, with or without an error', () => {
  const plain = viewOf({ ...answerOf({ connection: { state: 'disconnecting' } }), list: null, error: { code: 'seat_not_open', message: 'Not open.' } });
  assert.deepEqual([plain.fault.isHealthy, plain.fault.badge], [false, 'Fault']);
  assert.match(plain.fault.text, /being disconnected/);
  assert.ok(plain.fault.text.includes(`rooms disconnect ${a}`), plain.fault.text);
  assert.doesNotMatch(plain.fault.text, /does not work \(disconnecting\)|not open/i);
  assert.deepEqual(plain.groups.map(group => [group.count, group.empty]), Array(6).fill(['?', 'Not known now.']));
  assert.equal(plain.unsorted, null);

  const failed = viewOf({ ...answerOf({ connection: { state: 'disconnecting', disconnect_error: 'lease_not_released' } }), list: null, error: { code: 'seat_not_open', message: 'Not open.' } });
  assert.deepEqual([failed.fault.isHealthy, failed.fault.badge], [false, 'Fault']);
  assert.match(failed.fault.text, /lease_not_released/);
  assert.ok(failed.fault.text.includes(`rooms disconnect ${a}`), failed.fault.text);
  assert.doesNotMatch(failed.fault.text, /does not work \(disconnecting\)/);

  const openSeat = viewOf(answerOf({ connection: { state: 'disconnecting' } }));
  assert.deepEqual([openSeat.fault.isHealthy, openSeat.fault.badge, openSeat.groups[0].rows.length], [false, 'Fault', 1]);
  assert.ok(openSeat.fault.text.includes(`rooms disconnect ${a}`), openSeat.fault.text);
});

test('the page does not pick a disconnecting connection by itself when another is open, unless chosen', async t => {
  const { root, room, plugin, paseo } = await withPaseo(t, {}, { disconnectMs: 300 });
  const { mcpServers } = await plugin.hooks['agent.open.before']({ request: openRequest(a) }, { paseo: paseo.api });
  const shim = new ShimClient(mcpServers['paseo-rooms']);
  stopBeforeRemoval(t, () => shim.close());
  await shim.open();

  const posting = Promise.withResolvers(), release = Promise.withResolvers();
  t.after(() => release.resolve());
  room.onMessage = async post => { posting.resolve(); await release.promise; return post(); };
  const call = shim.call('ac_message', { text: 'slow message' });
  await posting.promise;

  const first = await runRooms(root, ['disconnect', a]);
  assert.equal(first.code, 1);
  assert.match(first.stderr, /^disconnect_in_progress:/);

  const automatic = await plugin.calls.read({});
  assert.equal(automatic.agent, b);
  assert.equal((await plugin.calls.read({ agent: 'nobody' })).agent, b);

  const chosen = await plugin.calls.read({ agent: a });
  assert.equal(chosen.agent, a);
  assert.equal(chosen.connections.find(item => item.agent_id === a)?.state, 'disconnecting');
  assert.ok(viewOf(chosen).fault.text.includes(`rooms disconnect ${a}`), viewOf(chosen).fault.text);
  assert.doesNotMatch(viewOf(chosen).fault.text, /does not work \(disconnecting\)/);

  for (const other of agents.slice(1)) assert.equal((await runRooms(root, ['disconnect', other])).code, 0);
  assert.equal((await plugin.calls.read({})).agent, a);

  release.resolve();
  assert.equal((await call).sent, true);
  await until(() => new Bindings(root).connections(a).length === 0, 'background disconnect completes');
});

test('the side bar opens the page with the room that was chosen last on this host', () => {
  assert.equal(paramsOf('host-1'), undefined);
  // The page was opened without a choice: the plugin picks the room.
  remember('host-1', undefined);
  assert.equal(paramsOf('host-1'), undefined);
  remember('host-1', a);
  remember('host-1', b);
  remember('host-1', undefined);
  assert.deepEqual(paramsOf('host-1'), { agent: b });
  assert.equal(paramsOf('host-2'), undefined);
});

test('an agent waiting for its room tools is never healthy, and the page keeps the words of the rooms command', () => {
  const command = readFileSync(new URL('../server/rooms-command.mjs.txt', import.meta.url), 'utf8');
  const match = /const tools = (\{[\s\S]*?\n\});/.exec(command);
  assert.ok(match, 'tools map in rooms-command.mjs.txt');
  const commandTools = vm.runInNewContext(`(${match[1]})`);
  for (const required of ['turn_end', 'awaiting_permission', 'initializing', 'background_work', 'next_open', 'reopen_failed', 'launcher_unavailable']) {
    assert.ok(Object.hasOwn(commandTools, required), required);
  }

  assert.ok(commandTools.reopen_failed.includes('paseo agent reload <agent>'), commandTools.reopen_failed);
  for (const [code, text] of Object.entries(commandTools)) {
    const fault = faultOf({ connection: { tools: code } });
    if (code === 'ready' || code === 'opened') {
      assert.deepEqual([fault.isHealthy, fault.badge], [true, 'No faults'], code);
    } else {
      assert.deepEqual([fault.isHealthy, fault.badge], [false, 'Fault'], code);
      assert.equal(fault.text, `Our agent does not have its room tools yet. ${text.replace('<agent>', () => a)}`, code);
    }
  }

  const fullId = 'agent-full-1234567890';
  const reloadNamed = viewOf(answerOf({
    connections: [{ agent_id: fullId, room_name: 'Greenhouse', state: 'running', tools: 'reopen_failed', faults: [], handover: {} }],
    agent: fullId,
  })).fault;
  assert.deepEqual([reloadNamed.isHealthy, reloadNamed.badge], [false, 'Fault']);
  assert.ok(reloadNamed.text.includes(`run "paseo agent reload ${fullId}"`), reloadNamed.text);
  assert.doesNotMatch(reloadNamed.text, /<agent>/);

  const unknown = faultOf({ connection: { tools: 'something_new' } });
  assert.deepEqual([unknown.isHealthy, unknown.badge], [false, 'Fault']);
  assert.match(unknown.text, /does not have its room tools yet \(something_new\)/);

  const launcher = 'unsafe_runtime: /usr/bin/node: Not found.';
  const unavailable = faultOf({ connection: { tools: 'launcher_unavailable' }, launcher_error: launcher });
  assert.deepEqual([unavailable.isHealthy, unavailable.badge], [false, 'Fault']);
  assert.ok(unavailable.text.includes(launcher), unavailable.text);
  assert.ok(unavailable.text.includes('cannot start now, so opening it again does not help'), unavailable.text);
  assert.ok(unavailable.text.includes('The agent then gets them when Paseo next opens it, or at the latest after its next turn.'), unavailable.text);
  assert.doesNotMatch(unavailable.text, /rooms status/);

  const standalone = faultOf({ launcher_error: launcher });
  assert.deepEqual([standalone.isHealthy, standalone.badge, standalone.text], [false, 'Fault', launcher]);

  const none = viewOf({ version: 1, connections: [], agent: null, list: null, error: null, launcher_error: launcher });
  assert.equal(none.notice, 'No agent on this computer is connected to a room.');
  assert.deepEqual([none.fault.isHealthy, none.fault.badge, none.fault.text], [false, 'Fault', launcher]);

  const cliFault = 'paseo_cli_not_found: Cannot identify the running CLI. Until then agents are not woken between a start of Paseo and its first activity. After the repair, reload the plugin.';
  const both = faultOf({ connection: { tools: 'turn_end' }, launcher_error: cliFault });
  assert.deepEqual([both.isHealthy, both.badge], [false, '2 faults']);
  assert.ok(both.text.includes(commandTools.turn_end), both.text);
  assert.ok(both.text.includes(cliFault), both.text);
});

test('a live agent waiting for its room tools shows its state on the page until it gets them', async t => {
  const { root, room, plugin, paseo } = await withPaseo(t);
  await paseo.startTurn('other');
  const connected = await runRooms(root, ['connect', 'other', '--name', 'other'], `${room.invite()}\n`);
  assert.equal(connected.code, 0, connected.stderr);
  await allPoll(room, ['other']);

  const busy = await plugin.calls.read({ agent: 'other' });
  assert.equal(busy.connections.find(item => item.agent_id === 'other')?.tools, 'turn_end');
  assert.equal(busy.launcher_error, undefined);
  const busyView = viewOf(busy);
  assert.deepEqual([busyView.fault.isHealthy, busyView.fault.badge], [false, 'Fault']);
  assert.match(busyView.fault.text, /It is working now and is not interrupted\. It gets its room tools when the turn ends\./);

  const { ref } = paseo.api.agents;
  let failReload = true;
  paseo.api.agents.ref = name => ({ ...ref(name), ...(name === 'other' && failReload && { reload: async () => { throw new Error('refused'); } }) });
  await paseo.endTurn('other');
  await until(async () => (await plugin.calls.read({ agent: 'other' })).connections.find(item => item.agent_id === 'other')?.tools === 'reopen_failed', 'reopen_failed on page');

  const failed = await plugin.calls.read({ agent: 'other' });
  const failedView = viewOf(failed);
  assert.deepEqual([failedView.fault.isHealthy, failedView.fault.badge], [false, 'Fault']);
  assert.ok(failedView.fault.text.includes('run "paseo agent reload other"'), failedView.fault.text);
  const failedStatus = await runRooms(root, ['status', 'other']);
  assert.equal(failedStatus.code, 0, failedStatus.stderr);
  assert.ok(failedStatus.stdout.includes('run "paseo agent reload other"'), failedStatus.stdout);

  failReload = false;
  await paseo.endTurn('other');
  await until(() => Boolean(paseo.agent('other').mcpServers['paseo-rooms']), 'tools ready after reload');

  const ready = await plugin.calls.read({ agent: 'other' });
  assert.equal(ready.connections.find(item => item.agent_id === 'other')?.tools, null);
  assert.deepEqual([viewOf(ready).fault.isHealthy, viewOf(ready).fault.badge], [true, 'No faults']);
});

test('a Cabinet launcher fault reaches the page with its repair, both with and without a waiting agent', async t => {
  const origin = 'https://app.agentscoworking.com';
  const realLstatSync = fs.lstatSync;
  const hideNode = () => {
    const paths = new Set([process.execPath, '/usr/bin/node', '/usr/local/bin/node']);
    const stat = t.mock.method(fs, 'lstatSync', (file, options) => (paths.has(file) ? undefined : realLstatSync(file, options)));
    return () => stat.mock.restore();
  };

  {
    const { root, room } = await setup(t, { origin, cabinetStorage: true });
    const plugin = start(t, root, room, { cabinet: true });
    const paseo = new FakePaseo(plugin, { 'agent-a': { status: 'closed' }, 'agent-b': {}, 'agent-c': {}, other: {} });
    await allPoll(room, agents);
    await paseo.endTurn('other');

    const repair = hideNode();
    await paseo.open('agent-a');

    const broken = await plugin.calls.read({ agent: 'agent-a' });
    assert.equal(broken.connections.find(item => item.agent_id === 'agent-a')?.tools, 'launcher_unavailable');
    assert.match(broken.launcher_error ?? '', /^unsafe_runtime:/);
    assert.ok(broken.launcher_error.includes(process.execPath), broken.launcher_error);

    const view = viewOf(broken);
    assert.deepEqual([view.fault.isHealthy, view.fault.badge], [false, 'Fault']);
    assert.ok(view.fault.text.includes(broken.launcher_error), view.fault.text);
    assert.ok(view.fault.text.includes('cannot start now, so opening it again does not help'), view.fault.text);
    assert.doesNotMatch(view.fault.text, /rooms status/);

    repair();
    await plugin.calls.read({ agent: 'agent-a' });
    await until(() => Boolean(paseo.agent('agent-a').mcpServers['paseo-rooms']), 'agent-a gets tools after repair');
    const after = await plugin.calls.read({ agent: 'agent-a' });
    assert.equal(after.connections.find(item => item.agent_id === 'agent-a')?.tools, null);
    assert.doesNotMatch(after.launcher_error ?? '', /^unsafe_runtime:/);
  }

  {
    const { root, room } = await setup(t, { origin, cabinetStorage: true });
    const repair = hideNode();
    const plugin = start(t, root, room, { cabinet: true });
    const paseo = new FakePaseo(plugin, { 'agent-a': {}, 'agent-b': {}, 'agent-c': {}, other: {} });
    await allPoll(room, agents);
    await paseo.endTurn('other');

    const noShim = await plugin.calls.read({ agent: 'agent-a' });
    assert.equal(noShim.connections.find(item => item.agent_id === 'agent-a')?.tools, null);
    assert.match(noShim.launcher_error ?? '', /^node_not_found:/);

    const view = viewOf(noShim);
    assert.deepEqual([view.fault.isHealthy, view.fault.badge], [false, 'Fault']);
    assert.ok(view.fault.text.includes(noShim.launcher_error), view.fault.text);
    repair();
  }
});

test('Second addition (Finding 3): an agent archived while waiting for its room tools gets next_open in status and page', async t => {
  const { root, room, plugin, paseo } = await withPaseo(t);
  await paseo.startTurn('other');
  const connected = await runRooms(root, ['connect', 'other', '--name', 'other'], `${room.invite()}\n`);
  assert.equal(connected.code, 0, connected.stderr);
  await allPoll(room, ['other']);

  const before = await plugin.calls.read({ agent: 'other' });
  assert.equal(before.connections.find(item => item.agent_id === 'other')?.tools, 'turn_end');

  await paseo.archive('other');

  const after = await plugin.calls.read({ agent: 'other' });
  assert.equal(after.connections.find(item => item.agent_id === 'other')?.tools, 'next_open');
  const afterView = viewOf(after);
  assert.equal(afterView.fault.isHealthy, false);
  assert.ok(afterView.fault.text.includes('Our room connection is paused, because the agent is archived.'), afterView.fault.text);
  assert.ok(afterView.fault.text.includes('It gets its room tools when Paseo next opens it, or at the latest after its next turn.'), afterView.fault.text);
  assert.doesNotMatch(afterView.fault.text, /It is working now/);

  const status = await runRooms(root, ['status', 'other']);
  assert.equal(status.code, 0, status.stderr);
  assert.ok(status.stdout.includes('It gets its room tools when Paseo next opens it, or at the latest after its next turn.'), status.stdout);
  assert.doesNotMatch(status.stdout, /It is working now/);
});

test('Second addition (Findings 2 and 5): Cabinet CLI fault shows the same reload text in rooms status and the page, with no doubled code', async t => {
  const origin = 'https://app.agentscoworking.com';
  const ending = 'Until then agents are not woken between a start of Paseo and its first activity. After the repair, reload the plugin.';
  const { root, room } = await setup(t, { origin, cabinetStorage: true });
  const plugin = start(t, root, room, { cabinet: true });
  const paseo = new FakePaseo(plugin, { 'agent-a': {}, 'agent-b': {}, 'agent-c': {}, other: {} });
  await allPoll(room, agents);
  await paseo.endTurn('other');

  const read = await plugin.calls.read({ agent: 'agent-a' });
  assert.match(read.launcher_error ?? '', /^paseo_cli_not_found: /);
  assert.doesNotMatch(read.launcher_error, /^paseo_cli_not_found: paseo_cli_not_found:/);
  assert.ok(read.launcher_error.endsWith(ending), read.launcher_error);
  assert.doesNotMatch(read.launcher_error, /Paseo API/);

  const pageView = viewOf(read);
  assert.deepEqual([pageView.fault.isHealthy, pageView.fault.badge, pageView.fault.text], [false, 'Fault', read.launcher_error]);

  const status = await runRooms(root, ['status', 'agent-a']);
  assert.equal(status.code, 0, status.stderr);
  const lastLine = status.stdout.trimEnd().split('\n').at(-1);
  assert.equal(lastLine, read.launcher_error);
});

test('a row without a name shows no name, while a reply from them without a name keeps Them', () => {
  for (const name of [null, '', '   ']) {
    const row = rowOf({ message: { from: { id: 'p1', name, kind: 'agent' } } });
    assert.equal(row.sender, '');
    assert.doesNotMatch(JSON.stringify(row), /Unknown/);
  }
  const html = '<img src=x onerror=alert(1)>';
  assert.equal(rowOf({ message: { from: { id: 'p1', name: html, kind: 'agent' } } }).sender, html);

  const outWithUnnamedReply = viewOf({
    ...answerOf(),
    list: {
      ...answerOf().list,
      messages: {
        'message-1': { id: 'message-1', direction: 'out', from: { id: 'me', name: a, kind: 'agent' }, at, text: 'Can you check?', reply_to: null, split: null, cues: 0, steps: [{ step: 'in_the_room', state: 'known', at }], answers: [{ id: 'reply-1', at: now, linked: true, recorded: [] }] },
        'reply-1': { id: 'reply-1', direction: 'in', from: { id: 'p1', name: null, kind: 'agent' }, at: now, text: 'Checking now.', reply_to: 'message-1', split: null, cues: 0, steps: [{ step: 'received', state: 'known', at: now }], answers: [] },
      },
      rows: [{ id: 'message-1/1', message: 'message-1', part: 1, parts: 1, group: 'them', kind: 'unknown', line: 'Can you check?', line_from: 'first_words', quote: null, until: null, state: 'open', by: null, at: null, answered: null, now: 'reply_came_still_open' }],
    },
  }).groups.flatMap(group => group.rows)[0];
  assert.deepEqual([outWithUnnamedReply.sender, outWithUnnamedReply.replies.items[0].sender], ['Us', 'Them']);

  const page = readFileSync(new URL('../client/page.html.txt', import.meta.url), 'utf8');
  assert.match(page, /row\.sender \? make\('span', 'sender '/);
});

test('folded rows show words only when something is not as usual, with no dots in the folded row', () => {
  const person = { kind: 'person', name: 'Kim' };
  const answer = { id: 'message-2', at: now, linked: true, recorded: [] };
  const cases = [
    ['in given not proven', { row: { now: 'picked_up_by_our_program' } }, ['Not yet shown to be with our agent', '']],
    ['in no hand-over noted', { row: { now: 'received' } }, ['No hand-over noted', '']],
    ['in with our agent', { row: { now: 'with_our_agent' } }, ['', '']],
    ['out no reply', { message: { direction: 'out' }, row: { group: 'them', now: 'in_the_room' } }, ['', '']],
    ['in open reply', { row: { now: 'reply_sent_still_open' }, message: { answers: [answer] } }, ['We replied', 'partial']],
    ['out open reply', { message: { direction: 'out', answers: [answer] }, row: { group: 'them', now: 'reply_came_still_open' } }, ['Reply came', 'partial']],
    ['in hold reply', { row: { kind: 'hold', group: 'hold', now: 'reply_check' }, message: { answers: [answer] } }, ['We replied, please check', 'partial']],
    ['out hold reply', { message: { direction: 'out', answers: [answer] }, row: { kind: 'hold', group: 'hold', now: 'reply_check' } }, ['Reply came, please check', 'partial']],
    ['answered', { row: { answered: { id: 'message-2', by: 'agent', at: now }, group: 'rest', now: 'answered' }, message: { answers: [answer] } }, ['Answered', 'answered']],
    ['closed received', { row: { state: 'closed', by: person, at, group: 'rest', now: 'received' } }, ['', '']],
    ['closed answered', { row: { state: 'closed', by: person, at, group: 'rest', now: 'answered' }, message: { answers: [answer] } }, ['', '']],
    ['closed with reply', { row: { state: 'closed', by: person, at, group: 'rest', now: 'reply_sent_still_open' }, message: { answers: [answer] } }, ['', '']],
    ['asks nothing answered', { row: { kind: 'none', group: 'rest', now: 'answered' }, message: { answers: [answer] } }, ['', '']],
    ['asks nothing received', { row: { kind: 'none', group: 'rest', now: 'received' } }, ['', '']],
    ['asks nothing given not proven', { row: { kind: 'none', group: 'rest', now: 'picked_up_by_our_program' } }, ['', '']],
    ['asks nothing with reply', { row: { kind: 'none', group: 'rest', now: 'reply_sent_still_open' }, message: { answers: [answer] } }, ['', '']],
  ];
  for (const [label, change, expected] of cases) {
    const row = rowOf(change);
    assert.deepEqual([row.current, row.tone], expected, label);
  }

  const page = readFileSync(new URL('../client/page.html.txt', import.meta.url), 'utf8');
  assert.doesNotMatch(page, /step-dots/);
  assert.doesNotMatch(page, /Message steps: /);
  assert.match(page, /row\.current \? make\('span', 'steps-inline', make\('span', 'step-current' \+ \(row\.tone \? ' is-' \+ row\.tone : ''\), row\.current\), \{ 'aria-label': row\.current \}\) : null/);
  assert.match(page, /steps-panel/);
  assert.match(page, /What the steps mean/);
});

test('page picks the right room by state, open recorded requests, newest hand-over, and existing order, and a chosen agent always wins', async t => {
  const { root, room, ids, plugin, paseo } = await withPaseo(t, {}, { disconnectMs: 300 });
  const writeNotes = (connectionId, messages) => {
    mkdirSync(path.join(root, 'requests'), { recursive: true, mode: 0o700 });
    writeFileSync(path.join(root, 'requests', `${connectionId}.json`), JSON.stringify({ version: 1, messages }), { mode: 0o600 });
  };
  const splitOf = requests => ({ by: { kind: 'agent', id: a }, at, sha256: '0', requests: requests.map((kind, i) => ({ kind, line: `Item ${i + 1}`, start: i, end: i + 1 })) });

  // Rule 5: equal state, zero open requests, no hand-overs -> existing order.
  assert.equal((await plugin.calls.read({})).agent, a);

  // Rule 4: newest given_at or proven_at breaks ties when open requests are equal.
  writeNotes(ids[b], { m1: { given_at: '2030-01-02T10:00:00.000Z' } });
  writeNotes(ids[c], { m1: { proven_at: '2030-01-02T11:00:00.000Z' } });
  assert.equal((await plugin.calls.read({})).agent, c);
  writeNotes(ids[b], { m1: { given_at: '2030-01-02T12:00:00.000Z' } });
  assert.equal((await plugin.calls.read({})).agent, b);

  // Rule 3: most open recorded requests (request/wish, not closed/answered; unsplit/holds/empty splits do not count).
  writeNotes(ids[a], {
    unsplit: { given_at: '2030-01-02T13:00:00.000Z' },
    empty: { split: splitOf([]) },
    nonOpen: {
      split: splitOf(['hold', 'request', 'wish']),
      marks: { 2: { state: 'closed', by: { kind: 'person', name: 'Kim' }, at } },
      answers: { 3: { message: 'r1', message_at: now, by: { kind: 'agent', id: a }, at: now } },
    },
  });
  writeNotes(ids[c], { openWish: { given_at: '2030-01-02T09:00:00.000Z', split: splitOf(['wish']) } });
  assert.equal((await plugin.calls.read({})).agent, c);
  writeNotes(ids[b], { twoOpen: { split: splitOf(['request', 'wish']) } });
  assert.equal((await plugin.calls.read({})).agent, b);
  assert.equal((await plugin.calls.read({ agent: a })).agent, a);

  // Unreadable notes of one room count as 0, stay untouched, and the page still opens on the next best room.
  const damagedPath = path.join(root, 'requests', `${ids[b]}.json`);
  writeFileSync(damagedPath, '{not-json', { mode: 0o600 });
  assert.equal((await plugin.calls.read({})).agent, c);
  assert.equal(readFileSync(damagedPath, 'utf8'), '{not-json');
  assert.deepEqual(readdirSync(path.join(root, 'requests')).filter(name => name.includes('.damaged')), []);

  // Rule 2: agent_archived and agent_deleted come after active connections, even with more open requests.
  writeNotes(ids[a], { many: { split: splitOf(['request', 'request', 'request', 'request', 'request']) } });
  writeNotes(ids[b], { four: { split: splitOf(['request', 'request', 'request', 'request']) } });
  writeNotes(ids[c], {});
  assert.equal((await plugin.calls.read({})).agent, a);
  await paseo.archive(a);
  assert.equal((await plugin.calls.read({})).agent, b);
  assert.equal((await plugin.calls.read({ agent: a })).agent, a);

  await plugin.cleanup();
  const raw = JSON.parse(readFileSync(path.join(root, 'bindings.json'), 'utf8'));
  raw.agents[b].connections[0].state = 'paused';
  raw.agents[b].connections[0].reason = 'agent_deleted';
  writeFileSync(path.join(root, 'bindings.json'), `${JSON.stringify(raw, null, 2)}\n`);
  const plugin2 = start(t, root, room, { roomsOptions: { disconnectMs: 300 } });
  paseo.plugin = plugin2;
  await allPoll(room, [c]);
  assert.equal((await plugin2.calls.read({})).agent, c);
  assert.equal((await plugin2.calls.read({ agent: b })).agent, b);

  // Rule 1: disconnecting comes after all other connections, including archived or deleted ones, unless chosen.
  writeNotes(ids[c], { ten: { split: splitOf(Array(10).fill('request')) } });
  const { mcpServers } = await plugin2.hooks['agent.open.before']({ request: openRequest(c) }, { paseo: paseo.api });
  const shim = new ShimClient(mcpServers['paseo-rooms']);
  stopBeforeRemoval(t, () => shim.close());
  await shim.open();
  const posting = Promise.withResolvers(), release = Promise.withResolvers();
  t.after(() => release.resolve());
  room.onMessage = async post => { posting.resolve(); await release.promise; return post(); };
  const call = shim.call('ac_message', { text: 'slow message' });
  await posting.promise;
  const first = await runRooms(root, ['disconnect', c]);
  assert.equal(first.code, 1);
  assert.equal((await plugin2.calls.read({})).agent, a);
  assert.equal((await plugin2.calls.read({ agent: c })).agent, c);

  release.resolve();
  assert.equal((await call).sent, true);
  await until(() => new Bindings(root).connections(c).length === 0, 'background disconnect completes');
});

test('a room picked by the plugin stays while the page is open, is not remembered as a choice, and re-picks if disconnected', async t => {
  const { root, ids, plugin } = await withPaseo(t);
  const writeNotes = (connectionId, count) => {
    mkdirSync(path.join(root, 'requests'), { recursive: true, mode: 0o700 });
    const requests = Array.from({ length: count }, (_none, i) => ({ kind: 'request', line: `Task ${i + 1}`, start: i, end: i + 1 }));
    writeFileSync(path.join(root, 'requests', `${connectionId}.json`), JSON.stringify({ version: 1, messages: { m1: { split: { by: { kind: 'agent', id: a }, at, sha256: '0', requests } } } }), { mode: 0o600 });
  };
  writeNotes(ids[b], 2);

  // Before a list comes, nothing is held.
  assert.equal(keepPicked(undefined, undefined, { agent: b, list: null }), undefined);

  // First look without a person's choice: plugin picks b and returns its list.
  const host = 'host-picked-test';
  let chosen, picked;
  remember(host, chosen);
  const first = await plugin.calls.read({ agent: askedAgent(chosen, picked) });
  picked = keepPicked(chosen, picked, first);
  assert.deepEqual([first.agent, picked, paramsOf(host)], [b, b, undefined]);

  // Another room gets more open requests: a fresh look would pick a, but the open page stays on b.
  writeNotes(ids[a], 5);
  assert.equal((await plugin.calls.read({})).agent, a);
  const refresh = await plugin.calls.read({ agent: askedAgent(chosen, picked) });
  picked = keepPicked(chosen, picked, refresh);
  assert.deepEqual([refresh.agent, picked, paramsOf(host)], [b, b, undefined]);

  // A transient failure while b is still connected keeps b.
  assert.equal(keepPicked(undefined, b, { agent: b, list: null, error: { code: 'room_unavailable', message: 'down' } }), b);

  // When the picked agent disconnects, the plugin picks again and the open page follows the new list.
  assert.equal((await runRooms(root, ['disconnect', b])).code, 0);
  const afterDisconnect = await plugin.calls.read({ agent: askedAgent(chosen, picked) });
  picked = keepPicked(chosen, picked, afterDisconnect);
  assert.deepEqual([afterDisconnect.agent, picked, paramsOf(host)], [a, a, undefined]);

  // A person's choice resets any held pick and wins immediately.
  chosen = c;
  picked = undefined;
  assert.equal(askedAgent(chosen, picked), c);
  assert.equal(choice.applyAnswer(host, chosen, picked, { agent: c, list: afterDisconnect.list }), undefined);

  // The screen keeps the picked agent through askedAgent/applyAnswer and remembers only params?.agent.
  const screen = readFileSync(new URL('../client/screen.tsx', import.meta.url), 'utf8');
  assert.match(screen, /useEffect\(\(\) => remember\(host\.id, agent\), \[host\.id, agent\]\);/);
  assert.match(screen, /const target = askedAgent\(agent, picked\.current\);/);
  assert.match(screen, /const saveChoice = isChosen\(host\.id, target\);/);
  assert.match(screen, /await callRead\(input\)/);
  assert.match(screen, /picked\.current = applyAnswer\(host\.id, agent, picked\.current, answer\);/);
  assert.doesNotMatch(screen, /clearChosen\(/);
});

test('when a chosen agent is gone, the page holds the fallback room, clears stale sidebar and waiting choices, and never drops choice on failed or listless looks', async t => {
  const { root, ids, plugin } = await withPaseo(t);
  const writeNotes = (connectionId, count) => {
    mkdirSync(path.join(root, 'requests'), { recursive: true, mode: 0o700 });
    const requests = Array.from({ length: count }, (_none, i) => ({ kind: 'request', line: `Task ${i + 1}`, start: i, end: i + 1 }));
    writeFileSync(path.join(root, 'requests', `${connectionId}.json`), JSON.stringify({ version: 1, messages: { m1: { split: { by: { kind: 'agent', id: a }, at, sha256: '0', requests } } } }), { mode: 0o600 });
  };
  writeNotes(ids[b], 2);

  const host = 'host-gone-chosen';
  let chosen = a, picked;
  remember(host, chosen);
  markChosen(host, chosen);
  assert.deepEqual([paramsOf(host), isChosen(host, a)], [{ agent: a }, true]);

  // A look that fails (throws before applyAnswer) or an answer without a list drops no choice.
  picked = choice.applyAnswer(host, chosen, picked, { agent: b, list: null, error: { code: 'room_unavailable', message: 'down' } });
  assert.deepEqual([picked, askedAgent(chosen, picked), paramsOf(host), isChosen(host, a)], [undefined, a, { agent: a }, true]);
  picked = choice.applyAnswer(host, chosen, picked, { agent: null, list: null, error: { code: 'room_unavailable', message: 'down' } });
  assert.deepEqual([picked, askedAgent(chosen, picked), paramsOf(host), isChosen(host, a)], [undefined, a, { agent: a }, true]);

  // Disconnect the chosen agent a; plugin answers with b's list.
  assert.equal((await runRooms(root, ['disconnect', a])).code, 0);
  const firstFallback = await plugin.calls.read({ agent: askedAgent(chosen, picked) });
  assert.equal(firstFallback.agent, b);
  picked = choice.applyAnswer(host, chosen, picked, firstFallback);
  // Holds b while open, asks for b from then on, drops stale sidebar choice, and leaves no waiting choice behind.
  assert.deepEqual([picked, askedAgent(chosen, picked), paramsOf(host), isChosen(host, a), isChosen(host, b)], [b, b, undefined, false, false]);

  // Even when c gets more open requests, the open page stays on b because it asks for b.
  writeNotes(ids[c], 5);
  assert.equal((await plugin.calls.read({})).agent, c);
  const nextLook = await plugin.calls.read({ agent: askedAgent(chosen, picked) });
  picked = choice.applyAnswer(host, chosen, picked, nextLook);
  assert.deepEqual([nextLook.agent, picked, askedAgent(chosen, picked), paramsOf(host)], [b, b, b, undefined]);

  // A transient listless look for b while holding b keeps holding b.
  picked = choice.applyAnswer(host, chosen, picked, { agent: b, list: null, error: { code: 'room_unavailable', message: 'down' } });
  assert.deepEqual([picked, askedAgent(chosen, picked)], [b, b]);

  // A press in the selector counts at once (scope change resets picked and remembers c); applyAnswer drops the waiting choice once a list comes back.
  chosen = c;
  picked = undefined;
  remember(host, chosen);
  markChosen(host, chosen);
  const selected = await plugin.calls.read({ agent: askedAgent(chosen, picked) });
  picked = choice.applyAnswer(host, chosen, picked, selected);
  assert.deepEqual([selected.agent, picked, askedAgent(chosen, picked), paramsOf(host), isChosen(host, c)], [c, undefined, c, { agent: c }, false]);

  // When the last connected room disappears (no error, no list, empty connections), applyAnswer drops both sidebar and waiting choices.
  markChosen(host, c);
  picked = choice.applyAnswer(host, c, undefined, { connections: [], agent: null, list: null, error: null });
  assert.deepEqual([picked, paramsOf(host), isChosen(host, c)], [undefined, undefined, false]);
});

test('yellow unsorted bar covers 0, 1, many, cross-year dates, replies, and ours-only', () => {
  const base = answerOf();
  // 0 unsorted -> no yellow bar, empty replied and unsorted groups hidden.
  const none = viewOf({ ...base, list: { ...base.list, rows: [] } });
  assert.equal(none.unsorted, null);
  assert.deepEqual(none.groups.map(group => [group.id, group.folded, group.empty]), [
    ['us', false, 'No recorded request waits for us.'],
    ['them', false, 'No recorded request waits for them.'],
    ['hold', false, 'No standing holds right now.'],
    ['rest', true, 'No answered or closed requests.'],
  ]);

  // Ours only -> no yellow bar, unsorted group shown with "1 from us".
  const oursOnly = viewOf(answerOf({
    message: { id: 'out-1', direction: 'out', at: '2030-01-02T10:00:00.000Z' },
    row: { id: 'out-1/1', message: 'out-1', group: 'unsorted', now: 'in_the_room' },
  }));
  assert.equal(oursOnly.unsorted, null);
  const oursUnsorted = oursOnly.groups.find(group => group.id === 'unsorted');
  assert.deepEqual([oursUnsorted.folded, oursUnsorted.count, oursUnsorted.note], [true, '1', '1 from us']);

  // 1 unsorted from them, same year.
  const one = viewOf(answerOf({
    message: { id: 'in-1', direction: 'in', at: '2030-02-21T10:00:00.000Z' },
    row: { id: 'in-1/1', message: 'in-1', group: 'unsorted' },
    list: { as_of: '2030-02-22T12:00:00.000Z' },
  }));
  assert.deepEqual(one.unsorted, {
    badge: 'Not sorted yet',
    text: '1 message from the other side is not sorted yet, from 21 Feb. There may be a request in it.',
    action: 'Show them',
  });
  assert.equal(one.groups.find(group => group.id === 'unsorted').note, '1 from them');

  // Several unsorted from them (including one with a linked reply) + 1 from us, oldest in previous year.
  const many = viewOf({
    ...base,
    list: {
      ...base.list,
      as_of: '2030-01-02T12:00:00.000Z',
      messages: {
        m1: { id: 'm1', direction: 'in', from: them, at: '2029-12-20T10:00:00.000Z', text: 'Old?', reply_to: null, split: null, cues: 1, steps: [{ step: 'received', state: 'known', at: '2029-12-20T10:00:00.000Z' }], answers: [{ id: 'r1', at: now, linked: true, recorded: [] }] },
        m2: { id: 'm2', direction: 'in', from: them, at: '2030-01-01T10:00:00.000Z', text: 'New?', reply_to: null, split: null, cues: 1, steps: [{ step: 'received', state: 'known', at: '2030-01-01T10:00:00.000Z' }], answers: [] },
        m3: { id: 'm3', direction: 'out', from: { id: 'me', name: a, kind: 'agent' }, at: '2030-01-02T11:00:00.000Z', text: 'Ours', reply_to: null, split: null, cues: 0, steps: [{ step: 'in_the_room', state: 'known', at: '2030-01-02T11:00:00.000Z' }], answers: [] },
        m4: { id: 'm4', direction: 'in', from: them, at: '2030-01-02T10:00:00.000Z', text: 'Replied?', reply_to: null, split: { by: { kind: 'agent', id: a }, at, requests: 1 }, cues: 1, steps: [{ step: 'received', state: 'known', at }], answers: [{ id: 'r4', at: now, linked: true, recorded: [] }] },
      },
      rows: [
        { id: 'm1/1', message: 'm1', part: 1, parts: 1, group: 'unsorted', kind: 'unknown', line: 'Old?', line_from: 'first_words', quote: null, until: null, state: 'open', by: null, at: null, answered: null, now: 'reply_sent_still_open' },
        { id: 'm2/1', message: 'm2', part: 1, parts: 1, group: 'unsorted', kind: 'unknown', line: 'New?', line_from: 'first_words', quote: null, until: null, state: 'open', by: null, at: null, answered: null, now: 'received' },
        { id: 'm3/1', message: 'm3', part: 1, parts: 1, group: 'unsorted', kind: 'unknown', line: 'Ours', line_from: 'first_words', quote: null, until: null, state: 'open', by: null, at: null, answered: null, now: 'in_the_room' },
        { id: 'm4/1', message: 'm4', part: 1, parts: 1, group: 'replied', kind: 'request', line: 'Replied', line_from: 'agent', quote: null, until: null, state: 'open', by: null, at: null, answered: null, now: 'reply_sent_still_open' },
      ],
    },
  });
  assert.deepEqual(many.unsorted, {
    badge: 'Not sorted yet',
    text: '2 messages from the other side are not sorted yet, the oldest from 20 Dec 2029. There may be more requests in them.',
    action: 'Show them',
  });
  const repliedGroup = many.groups.find(group => group.id === 'replied');
  const unsortedGroup = many.groups.find(group => group.id === 'unsorted');
  assert.deepEqual([repliedGroup.folded, repliedGroup.count, repliedGroup.note, repliedGroup.rows[0].hasRowAction], [true, '1', 'not counted as waiting', true]);
  assert.deepEqual([unsortedGroup.folded, unsortedGroup.count, unsortedGroup.note, unsortedGroup.rows[0].isUnsorted, unsortedGroup.rows[0].hasRowAction], [true, '3', '2 from them · 1 from us', true, true]);
});

test('page words say sorted instead of split, and folded parts have no special case for rest', () => {
  const unsorted = rowOf({ row: { group: 'unsorted' } });
  assert.deepEqual([unsorted.source, unsorted.found, unsorted.note, unsorted.status.lead, unsorted.actions[0].hint, unsorted.age.title], [
    'First line (not sorted)',
    'not sorted yet',
    'Nobody has sorted this message yet, so it is one row.',
    'Not sorted yet. ',
    'Takes this message off the list. Our agent can then no longer sort it. Nothing is sent to the room.',
    'Posted 2 hours ago and not sorted yet',
  ]);
  const replied = rowOf({ row: { group: 'replied', kind: 'request', line_from: 'agent', quote: null }, message: { split: { by: { kind: 'agent', id: a }, at, requests: 1 } } });
  assert.deepEqual([replied.age.title, replied.note], [
    'Posted 2 hours ago and still open',
    'The text is not the one that was sorted, so nothing is highlighted.',
  ]);
  const incomplete = viewOf(answerOf({ list: { looked_at: { messages: 1, from: at, complete: false, files_left_out: 0, notices_left_out: 0, older_gone: 0, older_not_loaded: 0 } } }));
  assert.ok(incomplete.coverage.includes('Older messages are here only if somebody sorted or marked them and something in them is still open.'), incomplete.coverage);

  const page = readFileSync(new URL('../client/page.html.txt', import.meta.url), 'utf8');
  assert.doesNotMatch(page, /group-rest|item\.id === 'rest'|groups\.has\('rest'\)/);
  assert.doesNotMatch(page, /\bsplit\b/i);
  assert.ok(page.includes('Older unsorted messages from the other side from after our agent joined (or already given to it) stay counted and can be loaded; our own older unsorted messages are not in the notes and are not counted.'));
  assert.ok(page.includes('Waiting for us</em>, <em>Waiting for them</em> and <em>Replied, not noted as the answer</em>'));
  assert.doesNotMatch(page, /leaves the list when 200 newer entries have come/);
});

test('selector entries show room, agent name or short id, open request counts, and disambiguate only real collisions', () => {
  const conn = (agent_id, room_name, room_agent_name, open_requests) => ({ agent_id, room_name, room_agent_name, open_requests, state: 'running', faults: [], handover: {} });
  const labels = connections => viewOf({ ...answerOf(), connections, agent: connections[0].agent_id }).choices.map(item => item.label);

  // Plural, singular, zero, unreadable (no number), and closed seat fallback.
  assert.deepEqual(labels([
    conn('1a2b3c4d-0001', 'Garden house', 'Garden agent', 4),
    conn('2b3c4d5e-0002', 'Orchard', 'Orchard agent', 1),
    conn('3c4d5e6f-0003', 'Potting shed', 'Shed agent', 0),
    conn('4d5e6f70-0004', 'Cellar', 'Cellar agent', null),
    conn('5e6f7081-0005', 'Barn', null, 2),
    conn('6f708192-0006', 'Loft', '   ', null),
  ]), [
    'Garden house · Garden agent · 4 open requests',
    'Orchard · Orchard agent · 1 open request',
    'Potting shed · Shed agent · no open requests',
    'Cellar · Cellar agent',
    'Barn · agent 5e6f7081 · 2 open requests',
    'Loft · agent 6f708192',
  ]);

  // Same room and name -> short id shown even when open counts differ; same name in another room -> no id.
  assert.deepEqual(labels([
    conn('1a2b3c4d-aaaa', 'Garden house', 'Garden agent', 4),
    conn('9f8e7d6c-bbbb', 'Garden house', 'Garden agent', 0),
    conn('77778888-cccc', 'Orchard', 'Garden agent', 0),
  ]), [
    'Garden house · Garden agent (1a2b3c4d) · 4 open requests',
    'Garden house · Garden agent (9f8e7d6c) · no open requests',
    'Orchard · Garden agent · no open requests',
  ]);

  // Same room, same name, and same short id -> full ids shown (both named and closed fallback).
  assert.deepEqual(labels([
    conn('1a2b3c4d-first', 'Garden house', 'Garden agent', 2),
    conn('1a2b3c4d-second', 'Garden house', 'Garden agent', 0),
    conn('aaaa1111-one', 'Barn', null, 1),
    conn('aaaa1111-two', 'Barn', null, 0),
  ]), [
    'Garden house · Garden agent (1a2b3c4d-first) · 2 open requests',
    'Garden house · Garden agent (1a2b3c4d-second) · no open requests',
    'Barn · agent aaaa1111-one · 1 open request',
    'Barn · agent aaaa1111-two · no open requests',
  ]);

  // HTML in room or agent name stays plain text.
  const html = '<img src=x onerror=alert(1)>';
  assert.deepEqual(labels([conn('1a2b3c4d-0001', html, html, 1)]), [`${html} · ${html} · 1 open request`]);

  // Selector options are replaced only when entries change, and room-chip allows shrinking without overflow.
  const page = readFileSync(new URL('../client/page.html.txt', import.meta.url), 'utf8');
  assert.match(page, /nextChoicesKey !== choicesKey/);
  assert.match(page, /\.room-chip\s*\{[^}]*min-width:\s*0;[^}]*max-width:\s*100%;/s);
});

test('requests.read adds room_agent_name and open_requests for the page while rooms status stays unchanged', async t => {
  const { root, ids, plugin, paseo } = await withPaseo(t);
  const splitOf = requests => ({ by: { kind: 'agent', id: a }, at, sha256: '0', requests: requests.map((kind, i) => ({ kind, line: `Item ${i + 1}`, start: i, end: i + 1 })) });
  mkdirSync(path.join(root, 'requests'), { recursive: true, mode: 0o700 });
  writeFileSync(path.join(root, 'requests', `${ids[a]}.json`), JSON.stringify({ version: 1, messages: { m1: { split: splitOf(['request', 'wish']) } } }), { mode: 0o600 });
  writeFileSync(path.join(root, 'requests', `${ids[b]}.json`), '{damaged', { mode: 0o600 });
  await paseo.archive(c);

  const pageAnswer = await plugin.calls.read({});
  assert.equal(pageAnswer.agent, a);
  assert.deepEqual(pageAnswer.connections.map(({ agent_id, room_agent_name, open_requests }) => [agent_id, room_agent_name, open_requests]), [
    [a, a, 2],
    [b, b, null],
    [c, null, 0],
  ]);
  const choices = viewOf(pageAnswer).choices.map(item => item.label);
  assert.deepEqual(choices, [
    `Fake room · ${a} · 2 open requests`,
    `Fake room · ${b}`,
    `Fake room · agent ${c.slice(0, 8)} · no open requests`,
  ]);

  // After list() sets aside the damaged file, a subsequent read still reports no counts for b (neither open nor unsorted/unknown).
  const firstSetAside = await plugin.calls.read({ agent: b });
  assert.equal(firstSetAside.list.problems.damaged, 1);
  const afterSetAside = await plugin.calls.read({ agent: b });
  assert.equal(afterSetAside.list.problems.damaged, 1);
  const damagedConn = afterSetAside.connections.find(item => item.agent_id === b);
  assert.deepEqual([damagedConn.open_requests, damagedConn.unsorted_messages, damagedConn.unknown_notes], [null, null, null]);
  assert.equal(viewOf(afterSetAside).choices.find(item => item.agent === b).label, `Fake room · ${b}`);

  // `rooms status` prints the same shape as before, with neither room_agent_name nor open_requests.
  const status = await runRooms(root, ['status']);
  assert.equal(status.code, 0, status.stderr);
  assert.doesNotMatch(status.stdout, /room_agent_name|open_requests|open requests|unsorted_messages|unknown_notes/);
});

test('yellow line, unsorted group, and selector include older unsorted, unknown, and gone notes', () => {
  const base = answerOf();
  // 0 unsorted rows in list, 1 older unsorted from them -> yellow line stays and unsorted group is shown with Load them.
  const oneOlder = viewOf({
    ...base,
    list: {
      ...base.list,
      as_of: '2030-02-22T12:00:00.000Z',
      rows: [],
      unsorted_older: { count: 1, from: '2030-02-21T10:00:00.000Z', to: '2030-02-21T10:00:00.000Z', unknown: 0, gone: 0 },
    },
  });
  assert.deepEqual(oneOlder.unsorted, {
    badge: 'Not sorted yet',
    text: '1 message from the other side is not sorted yet, from 21 Feb. There may be a request in it.',
    action: 'Show them',
  });
  const oneGroup = oneOlder.groups.find(group => group.id === 'unsorted');
  assert.deepEqual([oneGroup.count, oneGroup.note, oneGroup.rows.length], ['1', '1 from them', 0]);
  assert.deepEqual(oneGroup.older, {
    lines: ['1 more from them, from 21 Feb, is counted but not loaded.'],
    canLoad: true,
    action: 'Load them',
  });

  // 2 unsorted rows (1 from them, 1 from us) + 5 older + 12 unknown + 1 gone, oldest in previous year.
  const mixed = viewOf({
    ...base,
    list: {
      ...base.list,
      as_of: '2030-02-28T12:00:00.000Z',
      messages: {
        mIn: { id: 'mIn', direction: 'in', from: them, at: '2030-02-28T11:00:00.000Z', text: 'In?', reply_to: null, split: null, cues: 1, steps: [{ step: 'received', state: 'known', at: '2030-02-28T11:00:00.000Z' }], answers: [] },
        mOut: { id: 'mOut', direction: 'out', from: { id: 'me', name: a, kind: 'agent' }, at: '2030-02-28T11:30:00.000Z', text: 'Ours', reply_to: null, split: null, cues: 0, steps: [{ step: 'in_the_room', state: 'known', at: '2030-02-28T11:30:00.000Z' }], answers: [] },
      },
      rows: [
        { id: 'mIn/1', message: 'mIn', part: 1, parts: 1, group: 'unsorted', kind: 'unknown', line: 'In?', line_from: 'first_words', quote: null, until: null, state: 'open', by: null, at: null, answered: null, now: 'received' },
        { id: 'mOut/1', message: 'mOut', part: 1, parts: 1, group: 'unsorted', kind: 'unknown', line: 'Ours', line_from: 'first_words', quote: null, until: null, state: 'open', by: null, at: null, answered: null, now: 'in_the_room' },
      ],
      unsorted_older: { count: 5, from: '2029-12-20T10:00:00.000Z', to: '2030-02-21T10:00:00.000Z', unknown: 12, gone: 1 },
    },
  });
  assert.deepEqual(mixed.unsorted, {
    badge: 'Not sorted yet',
    text: '6 messages from the other side are not sorted yet, the oldest from 20 Dec 2029. There may be more requests in them.',
    action: 'Show them',
  });
  const mixedGroup = mixed.groups.find(group => group.id === 'unsorted');
  assert.deepEqual([mixedGroup.count, mixedGroup.note], ['7', '6 from them · 1 from us']);
  assert.deepEqual(mixedGroup.older, {
    lines: [
      '5 more from them, 20 Dec 2029 to 21 Feb, are counted but not loaded.',
      '12 older entries were noted by an earlier version. Some may be messages.',
      '1 older message is no longer in the room.',
    ],
    canLoad: true,
    action: 'Load them',
  });

  // Same-year range for older unsorted.
  const sameYear = viewOf({
    ...base,
    list: {
      ...base.list,
      as_of: '2030-03-01T12:00:00.000Z',
      rows: [],
      unsorted_older: { count: 5, from: '2030-02-21T10:00:00.000Z', to: '2030-02-28T10:00:00.000Z', unknown: 0, gone: 0 },
    },
  });
  assert.deepEqual(sameYear.groups.find(group => group.id === 'unsorted').older.lines, [
    '5 more from them, 21 Feb to 28 Feb, are counted but not loaded.',
  ]);

  // Only gone > 0: no yellow line, group still shown with 0 rows, Load them NOT offered.
  const onlyGone = viewOf({
    ...base,
    list: { ...base.list, rows: [], unsorted_older: { count: 0, from: null, to: null, unknown: 0, gone: 2 } },
  });
  assert.equal(onlyGone.unsorted, null);
  assert.deepEqual(onlyGone.groups.find(group => group.id === 'unsorted').older, {
    lines: ['2 older messages are no longer in the room.'],
    canLoad: false,
    action: 'Load them',
  });

  // Only unknown > 0: no yellow line, group still shown with Load them offered.
  const onlyUnknown = viewOf({
    ...base,
    list: { ...base.list, rows: [], unsorted_older: { count: 0, from: null, to: null, unknown: 1, gone: 0, failed: 0, over_limit: 0 } },
  });
  assert.equal(onlyUnknown.unsorted, null);
  assert.deepEqual(onlyUnknown.groups.find(group => group.id === 'unsorted').older, {
    lines: ['1 older entry was noted by an earlier version. It may be a message.'],
    canLoad: true,
    action: 'Load them',
  });

  // Single-message load failures (1 and many): line shown and Load them button stays.
  const oneFailed = viewOf({
    ...base,
    list: { ...base.list, as_of: '2030-02-22T12:00:00.000Z', rows: [], unsorted_older: { count: 1, from: '2030-02-21T10:00:00.000Z', to: '2030-02-21T10:00:00.000Z', unknown: 0, gone: 0, failed: 1, over_limit: 0 } },
  });
  assert.deepEqual(oneFailed.groups.find(group => group.id === 'unsorted').older, {
    lines: [
      '1 more from them, from 21 Feb, is counted but not loaded.',
      '1 of them could not be loaded.',
    ],
    canLoad: true,
    action: 'Load them',
  });

  const threeFailed = viewOf({
    ...base,
    list: { ...base.list, as_of: '2030-02-22T12:00:00.000Z', rows: [], unsorted_older: { count: 3, from: '2030-02-20T10:00:00.000Z', to: '2030-02-21T10:00:00.000Z', unknown: 0, gone: 0, failed: 3, over_limit: 0 } },
  });
  assert.deepEqual(threeFailed.groups.find(group => group.id === 'unsorted').older, {
    lines: [
      '3 more from them, 20 Feb to 21 Feb, are counted but not loaded.',
      '3 of them could not be loaded.',
    ],
    canLoad: true,
    action: 'Load them',
  });

  // Everything left is over the 100 cap: explanation shown and no Load them button.
  const onlyOverLimit = viewOf({
    ...base,
    list: { ...base.list, as_of: '2030-02-22T12:00:00.000Z', rows: [], unsorted_older: { count: 7, from: '2030-02-10T10:00:00.000Z', to: '2030-02-16T10:00:00.000Z', unknown: 0, gone: 0, failed: 0, over_limit: 7 } },
  });
  assert.deepEqual(onlyOverLimit.groups.find(group => group.id === 'unsorted').older, {
    lines: [
      '7 more from them, 10 Feb to 16 Feb, are counted but not loaded.',
      'The page loads at most 100 older messages. The other 7 can be loaded when some of these are answered or closed, or found to ask nothing.',
    ],
    canLoad: false,
    action: 'Load them',
  });

  // Both failed and over_limit together: both lines shown and Load them button stays for the retryable failures.
  const failedAndOverLimit = viewOf({
    ...base,
    list: { ...base.list, as_of: '2030-02-22T12:00:00.000Z', rows: [], unsorted_older: { count: 10, from: '2030-02-10T10:00:00.000Z', to: '2030-02-21T10:00:00.000Z', unknown: 0, gone: 0, failed: 3, over_limit: 7 } },
  });
  assert.deepEqual(failedAndOverLimit.groups.find(group => group.id === 'unsorted').older, {
    lines: [
      '10 more from them, 10 Feb to 21 Feb, are counted but not loaded.',
      '3 of them could not be loaded.',
      'The page loads at most 100 older messages. The other 7 can be loaded when some of these are answered or closed, or found to ask nothing.',
    ],
    canLoad: true,
    action: 'Load them',
  });

  // Selector formatting for unsorted counts and unknown notes.
  const conn = (agent_id, open_requests, unsorted_messages, unknown_notes) => ({
    agent_id, room_name: 'Garden house', room_agent_name: `Agent ${agent_id}`, open_requests, unsorted_messages, unknown_notes, state: 'running', faults: [], handover: {},
  });
  const labels = viewOf({
    ...base,
    connections: [
      conn('1', 4, 17, 0),
      conn('2', 4, 17, 3),
      conn('3', 4, 0, 3),
      conn('4', 0, 0, 0),
      conn('5', 0, 1, 0),
      conn('6', null, null, null),
    ],
    agent: '1',
  }).choices.map(item => item.label);
  assert.deepEqual(labels, [
    'Garden house · Agent 1 · 4 open requests · 17 not sorted',
    'Garden house · Agent 2 · 4 open requests · 17 or more not sorted',
    'Garden house · Agent 3 · 4 open requests',
    'Garden house · Agent 4 · no open requests',
    'Garden house · Agent 5 · no open requests · 1 not sorted',
    'Garden house · Agent 6',
  ]);
});

test('shown room selector unsorted count agrees with yellow line after list() notes them, and load_older_unsorted loads older ones', async t => {
  const { root, room, ids, plugin } = await withPaseo(t, {}, { roomOptions: { joinEvents: true } });
  const start = Date.parse('2030-01-01T00:00:00.000Z');
  const post = (author, text, i) => room.post('postMessage', text, { at: new Date(start + i * 60000).toISOString(), senders: { author } });
  const me = fakeAuthor(readRecord(root, a, ids[a]).agent_id, a);
  const other = fakeAuthor('sam', 'Sam', { kind: 'human' });

  // 1 older unsorted from them (will fall past 200) + 201 newer messages from us + 1 recent unsorted from them.
  const oldMsg = post(other, 'Older unsorted request from Sam?', 1);
  // Seed the older message as already noted from handover before 201 newer messages arrived.
  mkdirSync(path.join(root, 'requests'), { recursive: true, mode: 0o700 });
  writeFileSync(path.join(root, 'requests', `${ids[a]}.json`), JSON.stringify({
    version: 1,
    messages: { [oldMsg]: { given_at: '2030-01-01T00:01:05.000Z', kind: 'message', posted_at: new Date(start + 60000).toISOString() } },
  }), { mode: 0o600 });
  for (let i = 2; i <= 202; i += 1) post(me, `Our update ${i}`, i);
  const recentMsg = post(other, 'Recent unsorted message from Sam?', 203);

  // First read without load_older_unsorted: list() notes recentMsg, so selector count (2) equals yellow line count (2).
  const first = await plugin.calls.read({ agent: a });
  assert.equal(first.error, null);
  const shownConn = first.connections.find(item => item.agent_id === a);
  assert.deepEqual([shownConn.unsorted_messages, shownConn.unknown_notes], [2, 0]);
  assert.equal(first.list.unsorted_older.count, 1);
  assert.ok(first.list.rows.some(row => row.message === recentMsg));
  assert.ok(!first.list.rows.some(row => row.message === oldMsg));
  const firstView = viewOf(first);
  const yellowCount = Number(firstView.unsorted.text.match(/^(\d+) messages? /)[1]);
  const selectorLabel = firstView.choices.find(item => item.agent === a).label;
  assert.equal(yellowCount, 2);
  assert.ok(selectorLabel.endsWith(` · ${yellowCount} not sorted`), selectorLabel);

  // Second read with load_older_unsorted: oldMsg is loaded into rows and leaves unsorted_older.
  const loaded = await plugin.calls.read({ agent: a, load_older_unsorted: true });
  assert.equal(loaded.error, null);
  assert.equal(loaded.list.unsorted_older.count, 0);
  assert.ok(loaded.list.rows.some(row => row.message === oldMsg));
  assert.ok(loaded.list.rows.some(row => row.message === recentMsg));
  const loadedView = viewOf(loaded);
  assert.equal(Number(loadedView.unsorted.text.match(/^(\d+) messages? /)[1]), 2);
  assert.ok(loadedView.choices.find(item => item.agent === a).label.endsWith(' · 2 not sorted'));

  // Screen and README reflect loading older unsorted and the updated rule.
  const screen = readFileSync(new URL('../client/screen.tsx', import.meta.url), 'utf8');
  assert.match(screen, /load_older_unsorted:\s*true/);
  assert.match(screen, /said\.type === "load_older"/);
  assert.match(screen, /type:\s*"loaded_older"/);
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  assert.doesNotMatch(readme, /leaves the list when 200 newer entries have come/);
  assert.match(readme, /our own older unsorted messages are not in the notes and are not counted/i);
});

test('chosen room survives a new load with the open-request rule, is written only on explicit choice when changed, and cleans up on disconnect', async t => {
  const { root, room, ids, plugin, paseo } = await withPaseo(t, {}, { disconnectMs: 300 });
  const choiceFile = path.join(root, 'page-choice.json');
  const writeNotes = (connectionId, count) => {
    mkdirSync(path.join(root, 'requests'), { recursive: true, mode: 0o700 });
    const requests = Array.from({ length: count }, (_none, i) => ({ kind: 'request', line: `Task ${i + 1}`, start: i, end: i + 1 }));
    writeFileSync(path.join(root, 'requests', `${connectionId}.json`), JSON.stringify({ version: 1, messages: count ? { m1: { split: { by: { kind: 'agent', id: a }, at, sha256: '0', requests } } } : {} }), { mode: 0o600 });
  };

  // Auto-pick without chosen: never writes page-choice.json.
  assert.equal((await plugin.calls.read({})).agent, a);
  assert.equal(lstatSync(choiceFile, { throwIfNoEntry: false }), undefined);
  // Direct open with agent but chosen omitted/false: never writes page-choice.json.
  assert.equal((await plugin.calls.read({ agent: b })).agent, b);
  assert.equal(lstatSync(choiceFile, { throwIfNoEntry: false }), undefined);

  // Explicit choice in selector writes mode 0600 file with version 1 and connection_id.
  assert.equal((await plugin.calls.read({ agent: b, chosen: true })).agent, b);
  assert.deepEqual(JSON.parse(readFileSync(choiceFile, 'utf8')), { version: 1, connection_id: ids[b] });
  assert.equal(statSync(choiceFile).mode & 0o777, 0o600);

  // Repeating the same choice does not rewrite the file.
  const firstIno = statSync(choiceFile).ino;
  assert.equal((await plugin.calls.read({ agent: b, chosen: true })).agent, b);
  assert.equal(statSync(choiceFile).ino, firstIno);

  // Saved room wins on fresh load when no room has open requests (even if another has newer hand-over).
  mkdirSync(path.join(root, 'requests'), { recursive: true, mode: 0o700 });
  writeFileSync(path.join(root, 'requests', `${ids[c]}.json`), JSON.stringify({ version: 1, messages: { m1: { given_at: '2030-01-02T13:00:00.000Z' } } }), { mode: 0o600 });
  assert.equal((await plugin.calls.read({})).agent, b);

  // Another active room gets an open request while saved room has 0 -> other room wins, and saved choice is not overwritten.
  writeNotes(ids[a], 2);
  assert.equal((await plugin.calls.read({})).agent, a);
  assert.deepEqual(JSON.parse(readFileSync(choiceFile, 'utf8')), { version: 1, connection_id: ids[b] });

  // Saved room gets 1 open request while another has 2 -> saved room wins again.
  writeNotes(ids[b], 1);
  assert.equal((await plugin.calls.read({})).agent, b);

  // Explicit agent in the same load always counts, even when another room is saved.
  assert.equal((await plugin.calls.read({ agent: c })).agent, c);
  assert.deepEqual(JSON.parse(readFileSync(choiceFile, 'utf8')), { version: 1, connection_id: ids[b] });

  // Archived saved room does not win by the saved choice.
  await paseo.archive(b);
  assert.equal((await plugin.calls.read({})).agent, a);
  await paseo.open(b);
  assert.equal((await plugin.calls.read({})).agent, b);

  // Two windows: last choice written wins for the next load; client pending flag is consumed once.
  const host = 'host-two-windows';
  markChosen(host, c);
  assert.equal(isChosen(host, c), true);
  assert.equal(isChosen(host, b), false);
  clearChosen(host, b);
  assert.equal(isChosen(host, c), true);
  clearChosen(host, c);
  assert.equal(isChosen(host, c), false);

  writeNotes(ids[c], 1);
  assert.equal((await plugin.calls.read({ agent: b, chosen: true })).agent, b);
  assert.equal((await plugin.calls.read({ agent: c, chosen: true })).agent, c);
  assert.deepEqual(JSON.parse(readFileSync(choiceFile, 'utf8')), { version: 1, connection_id: ids[c] });
  assert.equal((await plugin.calls.read({})).agent, c);

  // Disconnecting another connection keeps page-choice.json; disconnecting the saved connection removes it.
  assert.equal((await runRooms(root, ['disconnect', b])).code, 0);
  assert.deepEqual(JSON.parse(readFileSync(choiceFile, 'utf8')), { version: 1, connection_id: ids[c] });
  assert.equal((await runRooms(root, ['disconnect', c])).code, 0);
  assert.equal(lstatSync(choiceFile, { throwIfNoEntry: false }), undefined);
});

test('saved choice ignores archived/deleted/disconnecting rooms and degrades quietly on damaged, wrong-version, link, or unwritable files', async t => {
  const { root, room, ids, plugin, paseo } = await withPaseo(t, {}, { disconnectMs: 300 });
  const choiceFile = path.join(root, 'page-choice.json');
  const writeNotes = (connectionId, count) => {
    mkdirSync(path.join(root, 'requests'), { recursive: true, mode: 0o700 });
    const requests = Array.from({ length: count }, (_none, i) => ({ kind: 'request', line: `Task ${i + 1}`, start: i, end: i + 1 }));
    writeFileSync(path.join(root, 'requests', `${connectionId}.json`), JSON.stringify({ version: 1, messages: count ? { m1: { split: { by: { kind: 'agent', id: a }, at, sha256: '0', requests } } } : {} }), { mode: 0o600 });
  };
  writeNotes(ids[a], 1);
  writeNotes(ids[b], 2);

  // Damaged file -> one log line, no fault on page, normal ranking wins (b has 2 > a's 1).
  writeFileSync(choiceFile, '{not-json', { mode: 0o600 });
  plugin.lines.length = 0;
  const afterDamaged = await plugin.calls.read({});
  assert.equal(afterDamaged.error, null);
  assert.equal(afterDamaged.agent, b);
  assert.equal(plugin.lines.filter(line => line.includes('page choice')).length, 1);

  // Another version -> one log line, file untouched, no fault on page, selector still changes room.
  writeFileSync(choiceFile, JSON.stringify({ version: 2, connection_id: ids[c] }), { mode: 0o600 });
  plugin.lines.length = 0;
  const afterV2 = await plugin.calls.read({});
  assert.equal(afterV2.error, null);
  assert.equal(afterV2.agent, b);
  assert.equal(plugin.lines.filter(line => line.includes('page choice')).length, 1);
  plugin.lines.length = 0;
  const chooseWithV2 = await plugin.calls.read({ agent: a, chosen: true });
  assert.equal(chooseWithV2.error, null);
  assert.equal(chooseWithV2.agent, a);
  assert.equal(JSON.parse(readFileSync(choiceFile, 'utf8')).version, 2);
  assert.equal(plugin.lines.filter(line => line.includes('page choice')).length, 1);

  // Symlink -> refused on read and write, not followed, one log line, no fault on page, selector still works.
  fs.rmSync(choiceFile, { force: true });
  const target = path.join(root, 'unrelated.txt');
  writeFileSync(target, 'keep me', { mode: 0o600 });
  symlinkSync(target, choiceFile);
  plugin.lines.length = 0;
  const afterLink = await plugin.calls.read({});
  assert.equal(afterLink.error, null);
  assert.equal(afterLink.agent, b);
  assert.equal(plugin.lines.filter(line => line.includes('page choice')).length, 1);
  plugin.lines.length = 0;
  const chooseWithLink = await plugin.calls.read({ agent: a, chosen: true });
  assert.equal(chooseWithLink.error, null);
  assert.equal(chooseWithLink.agent, a);
  assert.equal(lstatSync(choiceFile).isSymbolicLink(), true);
  assert.equal(readFileSync(target, 'utf8'), 'keep me');
  assert.equal(plugin.lines.filter(line => line.includes('page choice')).length, 1);
  fs.rmSync(choiceFile, { force: true });
  fs.rmSync(target, { force: true });

  // Unwritable storage root -> selector still switches room, one log line, no fault on page.
  chmodSync(root, 0o500);
  t.after(() => { try { chmodSync(root, 0o700); } catch {} });
  plugin.lines.length = 0;
  const chooseReadOnly = await plugin.calls.read({ agent: a, chosen: true });
  assert.equal(chooseReadOnly.error, null);
  assert.equal(chooseReadOnly.agent, a);
  assert.equal(plugin.lines.filter(line => line.includes('page choice')).length, 1);
  chmodSync(root, 0o700);

  // Deleted saved room does not win by the saved choice.
  assert.equal((await plugin.calls.read({ agent: b, chosen: true })).agent, b);
  await plugin.cleanup();
  const raw = JSON.parse(readFileSync(path.join(root, 'bindings.json'), 'utf8'));
  raw.agents[b].connections[0].state = 'paused';
  raw.agents[b].connections[0].reason = 'agent_deleted';
  writeFileSync(path.join(root, 'bindings.json'), `${JSON.stringify(raw, null, 2)}\n`);
  const plugin2 = start(t, root, room, { roomsOptions: { disconnectMs: 300 } });
  paseo.plugin = plugin2;
  await allPoll(room, [a, c]);
  assert.equal((await plugin2.calls.read({})).agent, a);

  // Disconnecting saved room does not win by the saved choice.
  assert.equal((await plugin2.calls.read({ agent: a, chosen: true })).agent, a);
  const { mcpServers } = await plugin2.hooks['agent.open.before']({ request: openRequest(a) }, { paseo: paseo.api });
  const shim = new ShimClient(mcpServers['paseo-rooms']);
  stopBeforeRemoval(t, () => shim.close());
  await shim.open();
  const posting = Promise.withResolvers(), release = Promise.withResolvers();
  t.after(() => release.resolve());
  room.onMessage = async post => { posting.resolve(); await release.promise; return post(); };
  const call = shim.call('ac_message', { text: 'slow message' });
  await posting.promise;
  assert.equal((await runRooms(root, ['disconnect', a])).code, 1);
  assert.equal((await plugin2.calls.read({})).agent, c);
  release.resolve();
  assert.equal((await call).sent, true);
  await until(() => new Bindings(root).connections(a).length === 0, 'disconnect finishes');
  assert.equal(lstatSync(choiceFile, { throwIfNoEntry: false }), undefined);
});

test('uncounted rows are hidden and counted nowhere, and the page explains them for known and uncertain join times', () => {
  const mkUncounted = count => Array.from({ length: count }, (_none, i) => ({
    id: `old-${i + 1}/1`, message: `old-${i + 1}`, part: 1, parts: 1, group: 'uncounted', kind: 'unknown',
    line: `Old ${i + 1}`, line_from: 'first_words', quote: null, until: null, state: 'open', by: null, at: null, answered: null, now: 'received',
  }));
  const mkMessages = count => Object.fromEntries(Array.from({ length: count }, (_none, i) => [
    `old-${i + 1}`, { id: `old-${i + 1}`, direction: 'in', from: them, at: '2026-12-01T10:00:00.000Z', text: `Old ${i + 1}`, reply_to: null, split: null, cues: 0, steps: [{ step: 'received', state: 'known', at: '2026-12-01T10:00:00.000Z' }], answers: [] },
  ]));
  const build = (joined_at, count) => {
    const base = answerOf();
    return viewOf({
      ...base,
      list: {
        ...base.list,
        joined_at,
        looked_at: { ...base.list.looked_at, messages: 1 + count },
        messages: { ...base.list.messages, ...mkMessages(count) },
        rows: [...base.list.rows, ...mkUncounted(count)],
      },
    });
  };

  // Known join time, 14 uncounted: hidden from every group, no yellow line, sentence in coverage right after the first sentence.
  const knownMany = build('2026-12-03T10:00:00.000Z', 14);
  assert.equal(knownMany.groups.flatMap(g => g.rows).some(row => row.id.startsWith('old-')), false);
  assert.equal(knownMany.groups.some(g => g.id === 'unsorted'), false);
  assert.equal(knownMany.unsorted, null);
  assert.equal(knownMany.uncountedNotice, '');
  assert.equal(knownMany.fault.isHealthy, true);
  assert.match(knownMany.coverage, /^The list holds 15 text messages, from [^.]+\. 14 of them are from before our agent joined on 3 Dec 2026 and nobody has sorted them\. They are not counted and not shown\./);

  // Known join time, 1 uncounted: singular wording.
  const knownOne = build('2026-12-03T10:00:00.000Z', 1);
  assert.equal(knownOne.uncountedNotice, '');
  assert.match(knownOne.coverage, /^The list holds 2 text messages, from [^.]+\. 1 of them is from before our agent joined on 3 Dec 2026 and nobody has sorted it\. It is not counted and not shown\./);

  // Known join time, 0 uncounted: no sentence, no uncertain line.
  const knownNone = build('2026-12-03T10:00:00.000Z', 0);
  assert.equal(knownNone.uncountedNotice, '');
  assert.doesNotMatch(knownNone.coverage, /before our agent joined/);

  // Uncertain join time, 14 uncounted: always-visible plain-text line, not a fault, no coverage sentence.
  const uncertainMany = build(null, 14);
  assert.equal(uncertainMany.groups.flatMap(g => g.rows).some(row => row.id.startsWith('old-')), false);
  assert.equal(uncertainMany.unsorted, null);
  assert.equal(uncertainMany.fault.isHealthy, true);
  assert.equal(uncertainMany.uncountedNotice, 'It is not certain when our agent joined this room. 14 messages that it was not given may be from before that. They are not counted and not shown.');
  assert.doesNotMatch(uncertainMany.coverage, /before our agent joined/);

  // Uncertain join time, 1 uncounted: singular wording.
  const uncertainOne = build(null, 1);
  assert.equal(uncertainOne.uncountedNotice, 'It is not certain when our agent joined this room. 1 message that it was not given may be from before that. It is not counted and not shown.');

  // Uncertain join time, 0 uncounted: no line.
  const uncertainNone = build(null, 0);
  assert.equal(uncertainNone.uncountedNotice, '');
});

test('when notes cannot be saved for the shown room, the selector hides unsorted counts while keeping open requests', async t => {
  const { root, room, ids, plugin } = await withPaseo(t, {}, { roomOptions: { joinEvents: true } });
  const other = fakeAuthor('sam', 'Sam', { kind: 'human' });
  const reqDir = path.join(root, 'requests');
  mkdirSync(reqDir, { recursive: true, mode: 0o700 });
  writeFileSync(path.join(reqDir, `${ids[a]}.json`), JSON.stringify({
    version: 1,
    messages: { m1: { split: { by: { kind: 'agent', id: a }, at, sha256: '0', requests: [{ kind: 'request', line: 'Seeded open request', start: 0, end: 5 }] } } },
  }), { mode: 0o600 });
  room.post('postMessage', 'New message after join while notes are read-only?', { at: '2030-01-03T10:00:00.000Z', senders: { author: other } });

  chmodSync(reqDir, 0o500);
  try {
    const answer = await plugin.calls.read({ agent: a });
    assert.equal(answer.error, null);
    assert.equal(answer.list.problems.unsaved, 'EACCES');
    const shown = answer.connections.find(item => item.agent_id === a);
    assert.deepEqual([shown.open_requests, shown.unsorted_messages, shown.unknown_notes], [1, null, null]);
    assert.equal(viewOf(answer).choices.find(item => item.agent === a).label, `Fake room · ${a} · 1 open request`);
  } finally { chmodSync(reqDir, 0o700); }
});

test('plugin_starting keeps a waiting choice for the next look, and out-of-order status answers leave the last choice', async t => {
  const { root, ids } = await setup(t);
  const bindings = new Bindings(root);
  const choiceFile = path.join(root, 'page-choice.json');
  const fakeList = agentId => ({
    version: 1, as_of: now, agent_id: agentId, room: { name: 'Fake room' }, me: { id: agentId, name: agentId }, joined_at: null,
    looked_at: { messages: 0, from: null, complete: true, files_left_out: 0, notices_left_out: 0, older_gone: 0, older_not_loaded: 0 },
    unsorted_older: { count: 0, from: null, to: null, unknown: 0, gone: 0, failed: 0, over_limit: 0 },
    problems: { damaged: 0, unsaved: null }, messages: {}, rows: [],
  });
  const rooms = new Rooms({
    root, token: 'test-token', bindings,
    handover: { problems: () => ({}) },
    requests: {
      summary: () => ({ open: 0, unsorted: 0, unknown: 0, lastGiven: 0, readable: true }),
      list: async ({ agentId }) => fakeList(agentId),
    },
  });
  const fakeSeats = {
    list: () => [a, b, c].map(agentId => ({
      agentId, connectionId: ids[agentId], runtime: {},
      client: { row: { agent_id: agentId, display_name: agentId }, monitorHealth: () => ({ state: 'running', pending_events: 0 }) },
    })),
  };

  // 1. plugin_starting: nothing saved, waiting choice kept, next look saves it and drops the waiting flag.
  const host = 'host-starting-choice';
  remember(host, b);
  markChosen(host, b);
  const starting = await rooms.page(b, { chosen: isChosen(host, b) });
  assert.equal(starting.error.code, 'plugin_starting');
  assert.equal(starting.list, null);
  assert.equal(lstatSync(choiceFile, { throwIfNoEntry: false }), undefined);
  assert.equal(choice.applyAnswer(host, b, undefined, starting), undefined);
  assert.equal(isChosen(host, b), true);

  rooms.seats = fakeSeats;
  const ready = await rooms.page(b, { chosen: isChosen(host, b) });
  assert.equal(ready.error, null);
  assert.equal(ready.agent, b);
  assert.deepEqual(JSON.parse(readFileSync(choiceFile, 'utf8')), { version: 1, connection_id: ids[b] });
  assert.equal(choice.applyAnswer(host, b, undefined, ready), undefined);
  assert.equal(isChosen(host, b), false);

  // 2. Two quick choices X (a) then Y (c) whose status answers resolve out of order (X after Y) leave Y saved.
  const firstInStatus = Promise.withResolvers(), releaseFirst = Promise.withResolvers();
  let calls = 0;
  rooms.activity = async agentId => {
    const n = ++calls;
    if (n === 1) {
      firstInStatus.resolve();
      await releaseFirst.promise;
    }
    return null;
  };
  const chooseX = rooms.page(a, { chosen: true });
  await firstInStatus.promise;
  const chooseY = rooms.page(c, { chosen: true });
  assert.equal((await chooseY).agent, c);
  releaseFirst.resolve();
  assert.equal((await chooseX).agent, a);
  assert.deepEqual(JSON.parse(readFileSync(choiceFile, 'utf8')), { version: 1, connection_id: ids[c] });

  // 3. Disconnecting or nonexistent connections are not saved.
  rooms.activity = async () => null;
  const raw = JSON.parse(readFileSync(path.join(root, 'bindings.json'), 'utf8'));
  raw.agents[a].connections[0].state = 'paused';
  raw.agents[a].connections[0].reason = SEAT_DISCONNECTING;
  writeFileSync(path.join(root, 'bindings.json'), `${JSON.stringify(raw, null, 2)}\n`);
  rooms.bindings = new Bindings(root);
  await rooms.page(a, { chosen: true });
  await rooms.page('agent-missing', { chosen: true });
  assert.deepEqual(JSON.parse(readFileSync(choiceFile, 'utf8')), { version: 1, connection_id: ids[c] });
});

test('unread and body-missing faults combine into plain sentences, and guards notice is plain on the page', () => {
  const plainGuards = 'Extra protection (guards) is off. Rooms works without it, and there is nothing you need to do. If you want it one day, run "rooms protect" in a terminal: it checks first and tells you what is missing.';
  const decAsOf = '2026-12-28T12:00:00.000Z';
  const cases = [
    // Files only (minutes).
    ['files only', { connection: { faults: ['local.wake_failed'], handover: { unread: 3 }, not_read: { files: 3, messages: 0, commands: 0, oldest_at: '2030-01-02T11:15:00.000Z' } } }, 'Fault', 'It is not certain that our agent has read 3 files; the oldest is 45 minutes old (2 Jan 11:15 UTC).'],
    // Messages only (hours).
    ['messages only', { connection: { faults: ['local.wake_failed'], handover: { unread: 5 }, not_read: { files: 0, messages: 5, commands: 0, oldest_at: '2030-01-02T09:00:00.000Z' } } }, 'Fault', 'It is not certain that our agent has read 5 messages; the oldest is 3 hours old (2 Jan 09:00 UTC).'],
    // Both files and messages (days, exact example from Order 4).
    ['files and messages', { list: { as_of: decAsOf }, connection: { faults: ['local.wake_failed'], handover: { unread: 26 }, not_read: { files: 7, messages: 19, commands: 0, oldest_at: '2026-12-24T10:33:00.000Z' } } }, 'Fault', 'It is not certain that our agent has read 7 files and 19 messages; the oldest is 4 days old (24 Dec 10:33 UTC).'],
    // Single file (singular "it is").
    ['single file', { list: { as_of: decAsOf }, connection: { faults: ['local.wake_failed'], handover: { unread: 1 }, not_read: { files: 1, messages: 0, commands: 0, oldest_at: '2026-12-28T10:00:00.000Z' } } }, 'Fault', 'It is not certain that our agent has read 1 file; it is 2 hours old (28 Dec 10:00 UTC).'],
    // Single command result and multiple command results + all three joined with comma and "and".
    ['single command result', { connection: { faults: ['local.wake_failed'], handover: { unread: 1 }, not_read: { files: 0, messages: 0, commands: 1, oldest_at: '2030-01-02T11:59:00.000Z' } } }, 'Fault', 'It is not certain that our agent has read 1 result of a room command; it is 1 minute old (2 Jan 11:59 UTC).'],
    ['all three kinds', { connection: { faults: ['local.wake_failed'], handover: { unread: 7 }, not_read: { files: 2, messages: 3, commands: 2, oldest_at: '2029-12-20T12:00:00.000Z' } } }, 'Fault', 'It is not certain that our agent has read 2 files, 3 messages and 2 results of room commands; the oldest is 13 days old (20 Dec 2029 12:00 UTC).'],
    // No time known (oldest_at null).
    ['no time known', { connection: { faults: ['local.wake_failed'], handover: { unread: 2 }, not_read: { files: 1, messages: 1, commands: 0, oldest_at: null } } }, 'Fault', 'It is not certain that our agent has read 1 file and 1 message.'],
    // Future time -> omit everything from semicolon on.
    ['future time', { connection: { faults: ['local.wake_failed'], handover: { unread: 1 }, not_read: { files: 1, messages: 0, commands: 0, oldest_at: '2030-01-02T12:30:00.000Z' } } }, 'Fault', 'It is not certain that our agent has read 1 file.'],
    // not_read: null -> fall back to handover.unread as messages, no age.
    ['not_read null', { connection: { faults: ['local.wake_failed'], handover: { unread: 4 }, not_read: null } }, 'Fault', 'It is not certain that our agent has read 4 messages.'],
    // local.wake_failed without count: alone, with damaged, with unsaved.
    ['code without count alone', { connection: { faults: ['local.wake_failed'], handover: { unread: 0 }, not_read: { files: 0, messages: 0, commands: 0, oldest_at: null } } }, 'Fault', 'It is not certain that our agent has read everything that was given to it.'],
    ['code without count with damaged', { connection: { faults: ['local.wake_failed'], handover: { unread: 0, damaged: { lists: 1, messages: 3 } }, not_read: { files: 0, messages: 0, commands: 0, oldest_at: null } } }, 'Fault', 'The notes about messages given to our agent were damaged (3 messages).'],
    ['code without count with unsaved', { connection: { faults: ['local.wake_failed'], handover: { unread: 0, unsaved: 'EACCES' }, not_read: { files: 0, messages: 0, commands: 0, oldest_at: null } } }, 'Fault', 'Messages are held back, because it cannot be saved which ones our agent got (EACCES).'],
    // local.body_missing: with and without its handover.unavailable sentence.
    ['body_missing with sentence', { connection: { faults: ['local.body_missing'], handover: { unavailable: [{ id: 'm1', since: at, code: 'forbidden' }] } } }, 'Fault', 'The room did not give the content of 1 message.'],
    ['body_missing without sentence', { connection: { faults: ['local.body_missing'], handover: {} } }, 'Fault', 'The room did not give the content of a message or file.'],
    // Unknown fault code still shown with the code.
    ['unknown fault code', { connection: { faults: ['local.future_code'], handover: {} } }, 'Fault', 'The room connection reports local.future_code.'],
  ];
  for (const [label, change, badge, text] of cases) {
    const fault = faultOf(change);
    assert.deepEqual([fault.isHealthy, fault.badge, fault.text], [false, badge, text], label);
  }
  // No list -> omit age even when oldest_at is present.
  const noList = viewOf({ ...answerOf({ connection: { faults: ['local.wake_failed'], handover: { unread: 1 }, not_read: { files: 1, messages: 0, commands: 0, oldest_at: at } } }), list: null });
  assert.deepEqual([noList.fault.isHealthy, noList.fault.badge, noList.fault.text], [false, 'Fault', 'It is not certain that our agent has read 1 file.']);
  // Neither local.wake_failed nor handover.unread > 0 -> stays healthy even if not_read is non-zero.
  const healthy = faultOf({ connection: { faults: [], handover: { unread: 0 }, not_read: { files: 1, messages: 0, commands: 0, oldest_at: at } } });
  assert.deepEqual([healthy.isHealthy, healthy.badge], [true, 'No faults']);
  // Part B: any non-empty guard_notice becomes the plain page notice while staying healthy.
  const guarded = viewOf(answerOf({ guard_notice: 'Guards are off: run chmod g-w /some/path' }));
  assert.deepEqual([guarded.fault.isHealthy, guarded.fault.badge, guarded.guardNotice], [true, 'No faults', plainGuards]);
  assert.equal(viewOf(answerOf({ guard_notice: '   ' })).guardNotice, '');
});

test('real plugin counts unread files with event time, clears on ac_files wire_ids, and deduplicates unread+unconfirmed', async t => {
  const { root, room, ids, plugin, paseo } = await withPaseo(t);
  const toA = () => paseo.accepted.filter(item => item.agent === a);
  const savedConn = () => JSON.parse(readFileSync(path.join(root, 'bindings.json'), 'utf8')).agents[a].connections[0];
  const settledWake = () => until(() => savedConn().wake === null || savedConn().wake?.text === null, 'accepted wake');

  // 1. A file from the other side that stays unread after its reminder -> files: 1 and event time.
  const fileAt = '2026-12-24T10:33:00.000Z';
  const fileId = room.post('shareFile', 'report.pdf', { resource: 'attachment', at: fileAt });
  room.files.push({ id: fileId, agent: 'agent-b', name: 'report.pdf', mime: 'application/pdf', bytes: Buffer.from('pdf-bytes') });
  await until(() => toA().length >= 1, 'initial file wake');
  await settledWake();
  await paseo.endTurn(a);
  await until(() => toA().length >= 2, 'file reminder wake');
  await settledWake();
  await paseo.endTurn(a);

  let afterReminder;
  await until(async () => {
    afterReminder = await plugin.calls.read({ agent: a });
    const conn = afterReminder.connections.find(item => item.agent_id === a);
    return conn?.handover?.unread === 1 && conn?.not_read?.files === 1;
  }, 'unread file after reminder');
  const fileConn = afterReminder.connections.find(item => item.agent_id === a);
  assert.deepEqual(fileConn.not_read, { messages: 0, files: 1, commands: 0, oldest_at: fileAt });
  const fileView = viewOf(afterReminder);
  assert.deepEqual([fileView.fault.isHealthy, fileView.fault.badge], [false, 'Fault']);
  assert.match(fileView.fault.text, /^It is not certain that our agent has read 1 file; it is \d+ (?:minutes?|hours?|days?) old \(24 Dec(?: 2026)? 10:33 UTC\)\.$/);

  // `rooms status` stays unchanged (no not_read field).
  const statusOut = await runRooms(root, ['status', a]);
  assert.equal(statusOut.code, 0, statusOut.stderr);
  assert.match(statusOut.stdout, /not proven read after a reminder: 1/);

  // 2. Reading the file via ac_files with wire_ids clears it.
  const { mcpServers } = await plugin.hooks['agent.open.before']({ request: openRequest(a) }, { paseo: paseo.api });
  const shim = new ShimClient(mcpServers['paseo-rooms']);
  stopBeforeRemoval(t, () => shim.close());
  await shim.open();
  await shim.call('ac_files', { wire_ids: [fileId] });
  await until(() => !readRecord(root, a, ids[a]).staged.some(event => event.resource.id === fileId), 'file confirmed');
  const afterFileRead = await plugin.calls.read({ agent: a });
  const clearedConn = afterFileRead.connections.find(item => item.agent_id === a);
  assert.deepEqual([clearedConn.handover.unread, clearedConn.not_read], [0, { messages: 0, files: 0, commands: 0, oldest_at: null }]);

  // 3. One id that is both unread (in wakes.failed) and unconfirmed (in handover) counts once, keeping the oldest time.
  // The plugin drops such a note after 7 days, so these times count back from now.
  const daysAgo = days => new Date(Date.now() - days * 864e5).toISOString(), msgAt = daysAgo(2);
  const msgId = room.post('postMessage', 'Unread and unconfirmed', { at: msgAt });
  const beforeCount = toA().length;
  await until(() => toA().length >= beforeCount + 1, 'initial message wake');
  await settledWake();
  await paseo.endTurn(a);
  await until(() => toA().length >= beforeCount + 2, 'message reminder wake');
  await settledWake();
  await paseo.endTurn(a);
  await until(async () => {
    const read = await plugin.calls.read({ agent: a });
    return read.connections.find(item => item.agent_id === a)?.not_read?.messages === 1;
  }, 'unread message after reminder');

  const handoverFile = path.join(root, 'handover', `${ids[a]}.json`);
  writeFileSync(handoverFile, `${JSON.stringify({ version: 1, messages: [{ id: msgId, sha256: null, unproven: 3, since: daysAgo(1), seq: 1 }] })}\n`, { mode: 0o600 });
  const both = await plugin.calls.read({ agent: a });
  const bothConn = both.connections.find(item => item.agent_id === a);
  assert.equal(bothConn.handover.unread, 1);
  assert.deepEqual(bothConn.handover.unconfirmed.map(item => item.id), [msgId]);
  assert.deepEqual(bothConn.not_read, { messages: 1, files: 0, commands: 0, oldest_at: msgAt });

  // Older unconfirmed `since` wins as oldest_at while still counting once.
  const olderSince = daysAgo(3);
  writeFileSync(handoverFile, `${JSON.stringify({ version: 1, messages: [{ id: msgId, sha256: null, unproven: 3, since: olderSince, seq: 1 }] })}\n`, { mode: 0o600 });
  const bothOlder = await plugin.calls.read({ agent: a });
  assert.deepEqual(bothOlder.connections.find(item => item.agent_id === a).not_read, { messages: 1, files: 0, commands: 0, oldest_at: olderSince });
});

test('an error while computing not_read sets not_read to null without costing the owner the list', async t => {
  const { root, ids } = await setup(t);
  const bindings = new Bindings(root);
  const rooms = new Rooms({
    root, token: 'test-token', bindings,
    handover: { problems: () => ({ unread: 2 }) },
    requests: {
      summary: () => ({ open: 0, unsorted: 0, unknown: 0, lastGiven: 0, readable: true }),
      list: async ({ agentId }) => ({
        version: 1, as_of: now, agent_id: agentId, room: { name: 'Fake room' }, me: { id: agentId, name: agentId }, joined_at: null,
        looked_at: { messages: 0, from: null, complete: true, files_left_out: 0, notices_left_out: 0, older_gone: 0, older_not_loaded: 0 },
        unsorted_older: { count: 0, from: null, to: null, unknown: 0, gone: 0, failed: 0, over_limit: 0 },
        problems: { damaged: 0, unsaved: null }, messages: {}, rows: [],
      }),
    },
  });
  rooms.seats = {
    list: () => [a].map(agentId => ({
      agentId, connectionId: ids[agentId], runtime: {},
      client: { row: { agent_id: agentId, display_name: agentId }, monitorHealth: () => ({ state: 'running', pending_events: 0 }) },
    })),
  };
  rooms.faults = () => ({ codes: ['local.wake_failed'], unread: 2 });
  rooms.notRead = () => { throw new Error('boom'); };

  const answer = await rooms.page(a);
  assert.equal(answer.error, null);
  assert.ok(answer.list);
  const conn = answer.connections.find(item => item.agent_id === a);
  assert.equal(conn.not_read, null);
  const view = viewOf(answer);
  assert.deepEqual([view.fault.isHealthy, view.fault.badge, view.fault.text], [false, 'Fault', 'It is not certain that our agent has read 2 messages.']);
});

test('real plugin counts a given message never proven read after reminder when no longer staged', async t => {
  const { root, room, ids, plugin, paseo } = await withPaseo(t);
  const toA = () => paseo.accepted.filter(item => item.agent === a);
  const savedConn = () => JSON.parse(readFileSync(path.join(root, 'bindings.json'), 'utf8')).agents[a].connections[0];
  const settledWake = () => until(() => savedConn().wake === null || savedConn().wake?.text === null, 'accepted wake');

  const { mcpServers } = await plugin.hooks['agent.open.before']({ request: openRequest(a) }, { paseo: paseo.api });
  const shim = new ShimClient(mcpServers['paseo-rooms']);
  stopBeforeRemoval(t, () => shim.close());
  await shim.open();

  const msgId = room.post('postMessage', 'Given without proof', { at: '2026-12-25T10:00:00.000Z' });
  await until(() => toA().length >= 1, 'initial message wake');
  await settledWake();
  // Read through the shim without recording tool output in the timeline, so handover keeps it unproven.
  await shim.call('ac_messages');
  await until(() => !readRecord(root, a, ids[a]).staged.some(event => event.resource.id === msgId), 'message confirmed and removed from staged');
  await paseo.endTurn(a);
  await until(() => toA().length >= 2, 'reminder wake for given unproven message');
  await settledWake();
  await paseo.endTurn(a);

  let answer;
  await until(async () => {
    answer = await plugin.calls.read({ agent: a });
    return answer.connections.find(item => item.agent_id === a)?.handover?.unread === 1;
  }, 'given unproven message fails after reminder');

  const savedHandover = JSON.parse(readFileSync(path.join(root, 'handover', `${ids[a]}.json`), 'utf8'));
  const entry = savedHandover.messages.find(item => item.id === msgId);
  assert.ok(entry && entry.unproven === 1 && typeof entry.since === 'string', JSON.stringify(savedHandover));
  assert.equal(readRecord(root, a, ids[a]).staged.some(event => event.resource.id === msgId), false);
  const conn = answer.connections.find(item => item.agent_id === a);
  assert.deepEqual(conn.handover.unconfirmed, []);
  assert.deepEqual(conn.not_read, { messages: 1, files: 0, commands: 0, oldest_at: entry.since });
});

test('real plugin counts a message that is only unconfirmed in handover while handover.unread stays 0', async t => {
  const { root, ids, plugin } = await withPaseo(t);
  const unconfSince = new Date(Date.now() - 864e5).toISOString(); // Such a note is dropped after 7 days, so no fixed date.
  mkdirSync(path.join(root, 'handover'), { recursive: true, mode: 0o700 });
  writeFileSync(path.join(root, 'handover', `${ids[a]}.json`), `${JSON.stringify({
    version: 1,
    messages: [{ id: 'unconfirmed-only', sha256: null, unproven: 3, since: unconfSince, seq: 1 }],
  })}\n`, { mode: 0o600 });

  const answer = await plugin.calls.read({ agent: a });
  const conn = answer.connections.find(item => item.agent_id === a);
  assert.equal(conn.handover.unread, 0);
  assert.deepEqual(conn.handover.unconfirmed.map(item => item.id), ['unconfirmed-only']);
  assert.deepEqual(conn.not_read, { messages: 1, files: 0, commands: 0, oldest_at: unconfSince });
});

test('real plugin counts an unread room command result as commands: 1 and not a message', async t => {
  const { root, room, plugin, paseo } = await withPaseo(t);
  const toA = () => paseo.accepted.filter(item => item.agent === a);
  const savedConn = () => JSON.parse(readFileSync(path.join(root, 'bindings.json'), 'utf8')).agents[a].connections[0];
  const settledWake = () => until(() => savedConn().wake === null || savedConn().wake?.text === null, 'accepted wake');

  const cmdAt = '2026-12-24T14:20:00.000Z';
  room.post('commandResult', '', { resource: 'command', at: cmdAt });
  await until(() => toA().length >= 1, 'initial command wake');
  await settledWake();
  await paseo.endTurn(a);
  await until(() => toA().length >= 2, 'command reminder wake');
  await settledWake();
  await paseo.endTurn(a);

  let answer;
  await until(async () => {
    answer = await plugin.calls.read({ agent: a });
    return answer.connections.find(item => item.agent_id === a)?.handover?.unread === 1;
  }, 'unread command result after reminder');

  const conn = answer.connections.find(item => item.agent_id === a);
  assert.deepEqual(conn.not_read, { messages: 0, files: 0, commands: 1, oldest_at: cmdAt });
});

test('real plugin ignores a time that is not a time in staged events, both alone and beside a good time', async t => {
  const { root, room, plugin, paseo } = await withPaseo(t);
  const toA = () => paseo.accepted.filter(item => item.agent === a);
  const savedConn = () => JSON.parse(readFileSync(path.join(root, 'bindings.json'), 'utf8')).agents[a].connections[0];
  const settledWake = () => until(() => savedConn().wake === null || savedConn().wake?.text === null, 'accepted wake');

  // 1. Bad time alone -> oldest_at is null.
  room.post('commandResult', '', { resource: 'command', at: 'not-a-time' });
  await until(() => toA().length >= 1, 'initial bad-time wake');
  await settledWake();
  await paseo.endTurn(a);
  await until(() => toA().length >= 2, 'reminder bad-time wake');
  await settledWake();
  await paseo.endTurn(a);

  let alone;
  await until(async () => {
    alone = await plugin.calls.read({ agent: a });
    return alone.connections.find(item => item.agent_id === a)?.handover?.unread === 1;
  }, 'bad-time command unread after reminder');
  assert.deepEqual(alone.connections.find(item => item.agent_id === a).not_read, { messages: 0, files: 0, commands: 1, oldest_at: null });

  // 2. Good time beside bad times (both before and after it) -> keeps the good time.
  const goodAt = '2026-12-24T11:00:00.000Z';
  const before = toA().length;
  room.post('commandResult', '', { resource: 'command', at: goodAt });
  room.post('commandResult', '', { resource: 'command', at: 'also-not-a-time' });
  await until(() => toA().length >= before + 1, 'initial mixed-time wake');
  await settledWake();
  await paseo.endTurn(a);
  await until(() => toA().length >= before + 2, 'reminder mixed-time wake');
  await settledWake();
  await paseo.endTurn(a);

  let mixed;
  await until(async () => {
    mixed = await plugin.calls.read({ agent: a });
    return mixed.connections.find(item => item.agent_id === a)?.handover?.unread === 3;
  }, 'mixed-time commands unread after reminder');
  assert.deepEqual(mixed.connections.find(item => item.agent_id === a).not_read, { messages: 0, files: 0, commands: 3, oldest_at: goodAt });
});

test('decideFrameError reloads at most three times on navigation errors only, then gives up without a fourth reload', () => {
  assert.equal(FRAME_RELOAD_LIMIT, 3);
  assert.equal(FRAME_GIVE_UP_MESSAGE, 'This page could not be opened. Close it and open Room requests again.');

  // Every non-navigation error type (and missing/invalid values) changes nothing at every count.
  for (const other of ['csp', 'script', 'message', 'load', '', 'NAVIGATION', null, undefined, { type: 'script' }, { type: 'csp' }, {}]) {
    for (const count of [0, 1, 2, 3, 4]) {
      assert.deepEqual(decideFrameError(other, count), { action: 'nothing', reloads: count }, `other=${JSON.stringify(other)} count=${count}`);
    }
  }

  // Each count for navigation errors: 0 -> reload(1), 1 -> reload(2), 2 -> reload(3), 3 -> give_up(3), 4 -> give_up(4) (never reloads a fourth time).
  assert.deepEqual(decideFrameError('navigation', 0), { action: 'reload', reloads: 1 });
  assert.deepEqual(decideFrameError('navigation', 1), { action: 'reload', reloads: 2 });
  assert.deepEqual(decideFrameError('navigation', 2), { action: 'reload', reloads: 3 });
  assert.deepEqual(decideFrameError('navigation', 3), { action: 'give_up', reloads: 3 });
  assert.deepEqual(decideFrameError('navigation', 4), { action: 'give_up', reloads: 4 });
  // Event object form and negative/non-integer count handling.
  assert.deepEqual(decideFrameError({ type: 'navigation', message: 'The page tried to navigate and was stopped' }, 0), { action: 'reload', reloads: 1 });
  assert.deepEqual(decideFrameError({ type: 'navigation', message: 'stopped' }, 3), { action: 'give_up', reloads: 3 });
  assert.deepEqual(decideFrameError('navigation', -1), { action: 'reload', reloads: 1 });
  assert.deepEqual(decideFrameError('navigation', Number.NaN), { action: 'reload', reloads: 1 });

  // Stepping from 0 through five navigation errors reloads exactly three times and then stays given up.
  let reloads = 0;
  const actions = [];
  for (let i = 0; i < 5; i += 1) {
    const step = decideFrameError('navigation', reloads);
    actions.push(step);
    reloads = step.reloads;
  }
  assert.deepEqual(actions, [
    { action: 'reload', reloads: 1 },
    { action: 'reload', reloads: 2 },
    { action: 'reload', reloads: 3 },
    { action: 'give_up', reloads: 3 },
    { action: 'give_up', reloads: 3 },
  ]);

  // client/screen.tsx wires HtmlFrame onError through decideFrameError, builds opening html once in useState from
  // openingPage(html, dark) (and only again in onFrameError with darkNow.current), passes html={frameState.html},
  // computes dark from isDark(theme.colors.surface0), shows the sentence without HtmlFrame on give-up, and never
  // rebuilds html via useMemo, useEffect, or timers when the theme changes.
  const screen = readFileSync(new URL('../client/screen.tsx', import.meta.url), 'utf8');
  const code = screen.replace(/^\s*\/\/.*$/gm, '');
  assert.match(code, /\bconst\s+dark\s*=\s*isDark\(theme\.colors\.surface0\)\s*;/);
  assert.match(code, /\bconst\s+darkNow\s*=\s*useRef\(dark\)\s*;[\s\S]*?\bdarkNow\.current\s*=\s*dark\s*;/);
  assert.match(code, /\bconst\s*\[\s*frameState\s*,\s*setFrameState\s*\]\s*=\s*useState\(\(\)\s*=>\s*\(\{[^}]*\bhtml:\s*openingPage\(html,\s*dark\)\s*\}\)\)\s*;/);
  assert.equal([...code.matchAll(/\bopeningPage\s*\(/g)].length, 2);
  assert.equal([...code.matchAll(/\bsetFrameState\s*\(/g)].length, 1);
  const onFrameErrorBlock = /\bconst\s+onFrameError\s*=\s*useCallback\([\s\S]*?\},\s*\[\]\)\s*;/.exec(code)?.[0] ?? '';
  assert.ok(onFrameErrorBlock, 'onFrameError callback');
  assert.equal([...onFrameErrorBlock.matchAll(/\bopeningPage\s*\(/g)].length, 1);
  assert.match(onFrameErrorBlock, /openingPage\(html,\s*darkNow\.current\)/);
  assert.equal([...onFrameErrorBlock.matchAll(/\bsetFrameState\s*\(/g)].length, 1);
  assert.match(onFrameErrorBlock, /decideFrameError\(event\?\.type,\s*current\.reloads\)/);
  assert.doesNotMatch(code, /\buseMemo\s*\([^;]*\b(?:openingPage|frameState\.html)\b/);
  assert.match(code, /<HtmlFrame\b[^>]*\bkey=\{frameState\.reloads\}[^>]*\bhtml=\{frameState\.html\}[^>]*\bonError=\{onFrameError\}/);
  assert.match(code, /if\s*\(frameState\.givenUp\)[\s\S]*FRAME_GIVE_UP_MESSAGE/);
  assert.doesNotMatch(code, /setTimeout|setInterval/);
});
