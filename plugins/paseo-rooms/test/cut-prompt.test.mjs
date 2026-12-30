import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import {
  CUT_PROMPT_SENTENCE,
  cutPromptNoticeText,
  DEFAULT_CUT_PROMPT_GAP_MS,
  DEFAULT_CUT_PROMPT_STANDALONE_TIMEOUT_MS,
  DEFAULT_CUT_PROMPT_TIMEOUT_MS,
  DEFAULT_CUT_PROMPT_WAIT_MS,
  withCutPromptNotice,
} from '../server/cut-prompt.mjs';
import { Bindings, MAX_CONNECTIONS_PER_AGENT } from '../server/storage.mjs';
import { Wakes, wakeText } from '../server/wakes.mjs';
import { FakeRoom } from '../test-support/fake-room.mjs';
import { FakePaseo, openRequest, runRooms, start, withPaseo } from '../test-support/plugin.mjs';
import { ShimClient } from '../test-support/shim.mjs';
import { readRecord, saveSeat, scratch, stopBeforeRemoval, until } from '../test-support/storage.mjs';

const a = 'agent-a';
const quiet = () => delay(180);
const bindingsFile = root => path.join(root, 'bindings.json');
const saved = (root, agentId = a, index = 0) => JSON.parse(readFileSync(bindingsFile(root), 'utf8')).agents[agentId].connections[index];
const to = (paseo, agentId = a) => paseo.accepted.filter(item => item.agent === agentId);
async function expectEventually(check, fail, ms = 3500) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (check()) return;
    await delay(15);
  }
  if (!check()) fail();
}
const woken = (paseo, count = 1, agentId = a, ms = 3500) => expectEventually(
  () => to(paseo, agentId).length >= count,
  () => assert.ok(to(paseo, agentId).length >= count, `expected at least ${count} notices for ${agentId}, got ${to(paseo, agentId).length}`),
  ms,
);
const arrived = (root, id, index = 0) => until(
  () => readRecord(root, a, saved(root, a, index).connection_id).staged.some(event => event.resource.id === id),
  'staged message',
);

async function shimFor(t, paseo, agentId = a) {
  const { mcpServers } = await paseo.plugin.hooks['agent.open.before']({ request: openRequest(agentId) }, { paseo: paseo.api });
  const shim = new ShimClient(mcpServers['paseo-rooms']);
  stopBeforeRemoval(t, () => shim.close());
  await shim.open();
  return shim;
}

async function readMessages(t, paseo, root, index = 0) {
  const shim = await shimFor(t, paseo);
  const answer = await shim.call('ac_messages');
  const { messages } = answer;
  const { connection_id } = saved(root, a, index);
  paseo.record(a, answer);
  await until(
    () => !readRecord(root, a, connection_id).staged.some(event => messages.some(message => message.wire_id === event.resource.id)),
    'acknowledgement',
  );
  return answer;
}

function postFile(room, name = 'shared.txt') {
  const id = room.post('shareFile', name, { resource: 'attachment' });
  room.files.push({ id, agent: 'agent-b', name, mime: 'text/plain', bytes: Buffer.from('file-bytes') });
  return id;
}

async function readFiles(t, paseo, root, fileIds, index = 0) {
  const shim = await shimFor(t, paseo);
  const answer = await shim.call('ac_files', { wire_ids: fileIds });
  const { connection_id } = saved(root, a, index);
  await until(
    () => !readRecord(root, a, connection_id).staged.some(event => fileIds.includes(event.resource.id)),
    'file acknowledgement',
  );
  return answer;
}

async function restart(t, { root, room, plugin, paseo }, options) {
  await plugin.cleanup();
  const next = start(t, root, room, options);
  paseo.plugin = next;
  await until(() => next.lines.some(line => line.startsWith('started')), 'restart');
  return next;
}

/**
 * Simulates the exact Paseo 0.22.4 cut-prompt sequence observed in trials/VERDICT-LOST-PROMPT.md:
 * 1. The running wake turn ends as "canceled".
 * 2. Shortly after (default within 10 ms), the person's prompt turn starts, adds its user_message
 *    (plus optional extras), and ends as "failed" leaving status "error" (matching Paseo 0.22.4
 *    agent-manager.js:3984), optionally followed by Paseo's diagnostic no-turnId System Error entry.
 */
async function cutWakeWithPrompt(paseo, agentId, {
  promptText = 'SECRET_PERSON_PROMPT: please deploy now',
  promptOutcome = { kind: 'failed', error: { message: 'ede_diagnostic' } },
  nextStatus = promptOutcome?.kind === 'failed' ? 'error' : 'idle',
  addSystemError = promptOutcome?.kind === 'failed',
  addAssistantAnswer = false,
  addToolCall = false,
  skipTurnStart = false,
  beforePromptStart = null,
  promptMessageId = randomUUID(),
  promptTurnId = randomUUID(),
} = {}) {
  const agent = paseo.agent(agentId);
  const wakeTurnId = agent.turn;
  assert.ok(wakeTurnId, 'expected a running wake turn to cut');
  await paseo.endTurn(agentId, 'idle', { turnId: wakeTurnId, outcome: { kind: 'canceled', reason: 'interrupted' } });
  if (beforePromptStart) await beforePromptStart();
  if (!skipTurnStart) await paseo.startTurn(agentId, promptTurnId);
  else Object.assign(agent, { status: 'running', turn: promptTurnId });
  agent.timeline.push({
    turnId: promptTurnId,
    seqStart: agent.timeline.length + 1,
    item: { type: 'user_message', text: promptText, clientMessageId: promptMessageId, messageId: promptMessageId },
  });
  if (addToolCall) {
    agent.timeline.push({
      turnId: promptTurnId,
      seqStart: agent.timeline.length + 1,
      item: { type: 'tool_call', callId: 'call-1', name: 'Read', status: 'completed', detail: { type: 'plain_text', text: 'ok' } },
    });
  }
  if (addAssistantAnswer) {
    agent.timeline.push({
      turnId: promptTurnId,
      seqStart: agent.timeline.length + 1,
      item: { type: 'assistant_message', messageId: 'msg-1', text: 'I already answered your prompt.' },
    });
  }
  if (addSystemError) {
    // Matches real Paseo 0.22.4 timelines from paired-summary-run2: diagnostic entry has no turnId.
    agent.timeline.push({
      seqStart: agent.timeline.length + 1,
      item: { type: 'assistant_message', text: '[System Error] [ede_diagnostic] result_type=user last_content_type=n/a stop_reason=null' },
    });
  }
  await paseo.endTurn(agentId, nextStatus, { turnId: promptTurnId, outcome: promptOutcome });
  return { wakeTurnId, promptTurnId };
}

/**
 * Direct Wakes harness with configurable connections (supports 1 or 2 rooms, custom save hook, custom clock).
 */
function createDirectWakes(t, {
  connections = [
    { connection_id: 'conn-1', room_id: 'r1', room_name: 'Room One', state: 'active', announced_seq: 0, wakes: 0 },
    { connection_id: 'conn-2', room_id: 'r2', room_name: 'Room Two', state: 'active', announced_seq: 0, wakes: 0 },
  ],
  unreadsByConn = {},
  onUpdate = null,
  wakeOptions = {},
} = {}) {
  const conns = new Map(connections.map(c => [c.connection_id, { ...c }]));
  const staged = Object.fromEntries(connections.map(c => [c.connection_id, [...(unreadsByConn[c.connection_id] ?? [])]]));
  const authors = new Map([
    ['m1', { id: 'person-1', name: 'Alice' }],
    ['m2', { id: 'person-2', name: 'Bob' }],
  ]);
  const bindings = {
    list: () => [...conns.values()].map(connection => ({ agentId: a, connection: structuredClone(connection) })),
    connections: agentId => (agentId === a ? [...conns.values()].map(c => structuredClone(c)) : []),
    update: (agentId, connectionId, change) => {
      if (onUpdate) onUpdate(agentId, connectionId, change);
      const current = conns.get(connectionId);
      Object.assign(current, change);
      for (const key of Object.keys(change)) if (change[key] === undefined) delete current[key];
    },
    withdrawals: () => [],
    finishWithdrawal: () => {},
  };
  const handover = {
    number: () => {},
    isChecked: async () => true,
    repeating: () => [],
  };
  const makeSeat = connectionId => ({
    agentId: a,
    connectionId,
    ready: Promise.resolve(),
    calls: null,
    client: {
      row: { agent_id: 'self-agent', get staged() { return staged[connectionId]; } },
      request: async route => ({ author: authors.get(route.split('/').at(-1)) ?? { id: 'person-1', name: 'Person' } }),
    },
  });
  const seatsList = connections.map(c => makeSeat(c.connection_id));
  const seats = { list: () => seatsList, open: () => seatsList[0], close: async () => {} };

  const logs = [];
  const wakes = new Wakes({ bindings, handover, settleMs: 20, retryMs: [20, 40], log: line => logs.push(line), ...wakeOptions });
  t.after(() => wakes.stop());
  const pluginShim = {
    hooks: {
      'agent.turn.before': ({ agent, turnId }, { paseo }) => { wakes.use(paseo); wakes.turnStarted(agent.id, turnId); },
      'agent.turn.after': ({ agent, turnId, outcome }, { paseo }) => { wakes.use(paseo); wakes.turnEnded(agent.id, turnId, outcome); },
      'agent.open.before': ({ request }) => request,
    },
  };
  const paseo = new FakePaseo(pluginShim, { [a]: {} });
  wakes.start(seats);
  wakes.use(paseo.api);
  return { wakes, paseo, conns, staged, logs };
}

// --- Core behavior & Condition 1 ---

test('CP-01: exact course adds the cut-prompt sentence once to the reminder and keeps normal notices byte-for-byte identical', async t => {
  const { root, room, paseo } = await withPaseo(t);
  room.post('postMessage', 'SECRET_ROOM_BODY_1');
  await woken(paseo, 1);

  // Without the cut-prompt course, the wake text is byte-for-byte unchanged.
  const expectedNormalWake = wakeText('Fake room', [{ kind: 'message', author: { id: 'person-1', name: 'Person' } }]);
  assert.equal(to(paseo)[0].text, expectedNormalWake);

  await cutWakeWithPrompt(paseo, a, { promptText: 'SECRET_PERSON_PROMPT_1' });
  assert.equal(paseo.agent(a).status, 'error', 'real Paseo 0.22.4 leaves status "error" after a failed turn');
  await woken(paseo, 2);

  const reminder = to(paseo)[1].text;
  const expectedBaseReminder = wakeText('Fake room', [], [{ kind: 'message', author: { id: 'person-1', name: 'Person' } }]);
  assert.equal(reminder, withCutPromptNotice(expectedBaseReminder));
  assert.ok(reminder.includes(CUT_PROMPT_SENTENCE));
  assert.ok(reminder.includes('If their last message has no answer yet'));
  // Stands apart from the automatic-notice sentence on its own paragraph.
  assert.ok(reminder.includes(`only because of this notice.\n\n${CUT_PROMPT_SENTENCE}`));
  // Never leaks prompt text or room message text.
  assert.ok(!reminder.includes('SECRET_PERSON_PROMPT_1'));
  assert.ok(!reminder.includes('SECRET_ROOM_BODY_1'));

  // Finish the reminder turn and trigger another normal wake/reminder cycle: sentence must NOT repeat.
  await paseo.endTurn(a);
  await until(() => saved(root).failed_seq === 1, 'failed_seq');
  room.post('postMessage', 'second normal message');
  await woken(paseo, 3);
  assert.ok(!to(paseo)[2].text.includes(CUT_PROMPT_SENTENCE));
  await paseo.endTurn(a);
  await woken(paseo, 4);
  const normalReminder = to(paseo)[3].text;
  assert.equal(normalReminder, wakeText('Fake room', [], [{ kind: 'message', author: { id: 'person-1', name: 'Person' } }]));
  assert.ok(!normalReminder.includes(CUT_PROMPT_SENTENCE));
});

test('CP-02: exact course adds the cut-prompt sentence once to a wake with news', async t => {
  const { root, room, paseo } = await withPaseo(t);
  room.post('postMessage', 'first message');
  await woken(paseo, 1);
  // A new message arrives while the wake turn is running, then the wake is cut by a failed prompt.
  await arrived(root, room.post('postMessage', 'brand new room message'));
  await cutWakeWithPrompt(paseo, a);
  await woken(paseo, 2);

  const notice = to(paseo)[1].text;
  assert.match(notice, /1 new message from "Person"/);
  assert.ok(notice.includes(`only because of this notice.\n\n${CUT_PROMPT_SENTENCE}`));
  await quiet();
  assert.equal(to(paseo).length, 2, 'no extra notice');
});

test('CP-03: person stops their turn on purpose (canceled, not failed) gives no sentence and no standalone notice', async t => {
  const { root, room, paseo } = await withPaseo(t);
  room.post('postMessage', 'msg 1');
  await woken(paseo, 1);

  // Wake canceled, then person's prompt turn ALSO ends as canceled (person stopped it).
  await cutWakeWithPrompt(paseo, a, { promptOutcome: { kind: 'canceled', reason: 'user' } });
  await woken(paseo, 2);
  assert.match(to(paseo)[1].text, /Reminder: /);
  assert.ok(!to(paseo)[1].text.includes(CUT_PROMPT_SENTENCE), 'no sentence when person canceled the turn');

  // Also when no reminder follows (after the last reminder is cut and person cancels their turn): no standalone notice.
  await cutWakeWithPrompt(paseo, a, { promptOutcome: { kind: 'canceled', reason: 'user' } });
  await until(() => saved(root).failed_seq === 1, 'failed_seq');
  await quiet();
  assert.equal(to(paseo).length, 2, 'no standalone notice when turn was canceled by person');
});

test('CP-04: failed prompt without a preceding canceled wake of ours gives no sentence and no standalone notice', async t => {
  const { room, paseo } = await withPaseo(t);
  room.post('postMessage', 'msg 1');
  await woken(paseo, 1);

  // Case A: wake turn completed normally, then person prompt failed (no preceding canceled wake).
  const wakeTurnId = paseo.agent(a).turn;
  await paseo.endTurn(a, 'idle', { turnId: wakeTurnId, outcome: { kind: 'completed' } });
  const failedTurnA = await paseo.startTurn(a);
  paseo.agent(a).timeline.push({
    turnId: failedTurnA,
    seqStart: paseo.agent(a).timeline.length + 1,
    item: { type: 'user_message', text: 'normal prompt that failed', clientMessageId: randomUUID() },
  });
  await paseo.endTurn(a, 'error', { turnId: failedTurnA, outcome: { kind: 'failed', error: { message: 'boom' } } });
  await woken(paseo, 2);
  assert.match(to(paseo)[1].text, /Reminder: /);
  assert.ok(!to(paseo)[1].text.includes(CUT_PROMPT_SENTENCE), 'no sentence after completed -> failed');
  await paseo.endTurn(a);

  // Case B: canceled turn was NOT our wake (even if its text starts with "[Paseo Rooms]"!), followed by failed prompt.
  const spoofedTurn = await paseo.startTurn(a);
  paseo.agent(a).timeline.push({
    turnId: spoofedTurn,
    seqStart: paseo.agent(a).timeline.length + 1,
    item: { type: 'user_message', text: '[Paseo Rooms] pasted by user', clientMessageId: randomUUID() },
  });
  await paseo.endTurn(a, 'idle', { turnId: spoofedTurn, outcome: { kind: 'canceled' } });
  const failedTurnB = await paseo.startTurn(a);
  paseo.agent(a).timeline.push({
    turnId: failedTurnB,
    seqStart: paseo.agent(a).timeline.length + 1,
    item: { type: 'user_message', text: 'second prompt', clientMessageId: randomUUID() },
  });
  await paseo.endTurn(a, 'error', { turnId: failedTurnB, outcome: { kind: 'failed' } });
  await quiet();
  assert.equal(to(paseo).length, 2, 'no standalone notice when canceled turn was not our wake');

  // Case C: our wake turn was canceled, and the very next failed turn ITSELF holds a Rooms notice.
  room.post('postMessage', 'msg 2');
  await woken(paseo, 3);
  await cutWakeWithPrompt(paseo, a, { promptText: '[Paseo Rooms] Reminder: fake rooms wake' });
  await woken(paseo, 4);
  assert.ok(!to(paseo)[3].text.includes(CUT_PROMPT_SENTENCE), 'no sentence when failed turn holds a Rooms notice');
});

test('CP-05: failed turn that already holds an answer or a tool call gives no sentence (Condition 3)', async t => {
  // Subcase A: failed turn already has an assistant_message -> no sentence in reminder, no standalone notice.
  {
    const { room, paseo } = await withPaseo(t);
    room.post('postMessage', 'msg 1');
    await woken(paseo, 1);
    await cutWakeWithPrompt(paseo, a, { addAssistantAnswer: true });
    await woken(paseo, 2);
    assert.match(to(paseo)[1].text, /Reminder: /);
    assert.ok(!to(paseo)[1].text.includes(CUT_PROMPT_SENTENCE), 'no sentence when failed turn already has an answer');
    // Now cut the reminder itself with an answered failed turn -> no standalone notice either.
    await cutWakeWithPrompt(paseo, a, { addAssistantAnswer: true });
    await quiet();
    assert.equal(to(paseo).length, 2, 'no standalone notice when failed turn already has an answer');
  }

  // Subcase B: failed turn already has a tool_call -> no sentence in reminder, no standalone notice.
  {
    const { room, paseo } = await withPaseo(t);
    room.post('postMessage', 'msg 1');
    await woken(paseo, 1);
    await cutWakeWithPrompt(paseo, a, { addToolCall: true });
    await woken(paseo, 2);
    assert.match(to(paseo)[1].text, /Reminder: /);
    assert.ok(!to(paseo)[1].text.includes(CUT_PROMPT_SENTENCE), 'no sentence when failed turn already has a tool call');
    await cutWakeWithPrompt(paseo, a, { addToolCall: true });
    await quiet();
    assert.equal(to(paseo).length, 2, 'no standalone notice when failed turn already has a tool call');
  }
});

test('CP-06: timeline unreadable or slow sends the wake/reminder without the sentence and without hanging', async t => {
  // Subcase A: timeline read throws -> reminder still goes out without sentence and without leaking error text.
  {
    const { room, plugin, paseo } = await withPaseo(t);
    room.post('postMessage', 'msg 1');
    await woken(paseo, 1);
    paseo.onTimeline = async () => { throw new Error('SECRET_TIMELINE_ERROR'); };
    await cutWakeWithPrompt(paseo, a);
    await woken(paseo, 2);
    assert.match(to(paseo)[1].text, /Reminder: /);
    assert.ok(!to(paseo)[1].text.includes(CUT_PROMPT_SENTENCE));
    assert.ok(!plugin.lines.join('\n').includes('SECRET_TIMELINE_ERROR'));
  }

  // Subcase B: timeline read is slow -> bounded by cutPromptTimeoutMs, notice arrives promptly without sentence.
  {
    const { room, paseo } = await withPaseo(t, {}, { wakeOptions: { settleMs: 20, cutPromptTimeoutMs: 60 } });
    assert.equal(DEFAULT_CUT_PROMPT_TIMEOUT_MS, 200);
    room.post('postMessage', 'msg 1');
    await woken(paseo, 1);
    paseo.onTimeline = async () => { await delay(600); };
    const startedAt = Date.now();
    await cutWakeWithPrompt(paseo, a);
    await woken(paseo, 2);
    const elapsed = Date.now() - startedAt;
    assert.match(to(paseo)[1].text, /Reminder: /);
    assert.ok(!to(paseo)[1].text.includes(CUT_PROMPT_SENTENCE));
    assert.ok(elapsed < 450, `expected reminder without waiting for slow timeline, took ${elapsed}ms`);
  }
});

test('CP-07: newer turn after failed turn suppresses the sentence in both reminder and standalone notice', async t => {
  // Subcase A: person writes again and that newer turn completes before the reminder runs.
  {
    const { room, paseo } = await withPaseo(t, {}, { wakeOptions: { settleMs: 60 } });
    room.post('postMessage', 'msg 1');
    await woken(paseo, 1);
    await cutWakeWithPrompt(paseo, a);
    const newerTurn = await paseo.startTurn(a);
    paseo.agent(a).timeline.push({
      turnId: newerTurn,
      seqStart: paseo.agent(a).timeline.length + 1,
      item: { type: 'user_message', text: 'follow-up from person', clientMessageId: randomUUID() },
    });
    paseo.chat(a, 1, newerTurn);
    await paseo.endTurn(a, 'idle', { turnId: newerTurn, outcome: { kind: 'completed' } });
    await woken(paseo, 2);
    assert.match(to(paseo)[1].text, /Reminder: /);
    assert.ok(!to(paseo)[1].text.includes(CUT_PROMPT_SENTENCE), 'no sentence once a newer turn ran');
  }

  // Subcase B: newer turn already appears in the timeline (even without a turn hook) before standalone check runs.
  {
    const { root, room, paseo } = await withPaseo(t, {}, { wakeOptions: { settleMs: 40 } });
    const fileId = postFile(room, 'file-1.txt');
    await woken(paseo, 1);
    await readFiles(t, paseo, root, [fileId]);
    await cutWakeWithPrompt(paseo, a);
    paseo.agent(a).timeline.push({
      turnId: 'newer-turn-in-timeline',
      seqStart: paseo.agent(a).timeline.length + 1,
      item: { type: 'user_message', text: 'person wrote again', clientMessageId: randomUUID() },
    });
    await quiet();
    assert.equal(to(paseo).length, 1, 'no standalone notice when timeline already has a newer turn');
  }
});

// --- Condition 2: prompt must not stay silent when no notice comes any more ---

test('CP-08: Condition 2 & Point 1 — status "error" and "closed", and messages/files read or taken back meanwhile gives one standalone notice without changing saved numbers', async t => {
  // Subcase A: file read meanwhile (ac_files with wire_ids clears staged; handover does not hold files -> no reminder -> standalone notice on status "error").
  {
    const { root, room, paseo } = await withPaseo(t);
    const fileId = postFile(room, 'shared.txt');
    await woken(paseo, 1);
    await readFiles(t, paseo, root, [fileId]);
    const before = saved(root);
    await cutWakeWithPrompt(paseo, a);
    assert.equal(paseo.agent(a).status, 'error');
    await woken(paseo, 2);
    await quiet();

    assert.equal(to(paseo).length, 2);
    const standalone = to(paseo)[1];
    assert.equal(standalone.text, cutPromptNoticeText());
    assert.match(standalone.text, /^\[Paseo Rooms\] This is an automatic notice; it does not report any unread room messages\./);
    assert.ok(standalone.text.includes(CUT_PROMPT_SENTENCE));
    assert.ok(standalone.text.includes('If their last message has no answer yet'));
    assert.equal(standalone.behavior, 'queue');
    assert.ok(standalone.id && standalone.id !== to(paseo)[0].id);

    const after = saved(root);
    assert.equal(after.announced_seq, before.announced_seq);
    assert.equal(after.reminded_seq ?? 0, before.reminded_seq ?? 0);
    assert.equal(after.failed_seq ?? 0, before.failed_seq ?? 0);
    assert.equal(after.wakes, before.wakes, 'standalone notice must not increment wakes');
    assert.equal(after.wake, null);
  }

  // Subcase B: non-archived agent in status "closed" after failed turn -> same view as reminder: opens and receives standalone notice once.
  {
    const { root, room, paseo } = await withPaseo(t);
    const fileId = postFile(room, 'shared.txt');
    await woken(paseo, 1);
    await readFiles(t, paseo, root, [fileId]);
    await cutWakeWithPrompt(paseo, a, { nextStatus: 'closed' });
    assert.equal(paseo.agent(a).status, 'closed');
    assert.equal(paseo.agent(a).archivedAt, null);
    await woken(paseo, 2);
    await quiet();

    assert.equal(to(paseo).length, 2);
    assert.equal(to(paseo)[1].text, cutPromptNoticeText());
  }

  // Subcase C: message already read in an earlier completed turn while wake was already dispatching (cannot withdraw),
  // then that wake's turn is cut off by a failed prompt -> nothing unread or unproven -> standalone notice once.
  {
    const { root, room, paseo } = await withPaseo(t, { status: 'running' });
    room.post('postMessage', 'already read in completed turn');
    await woken(paseo, 1);
    paseo.agent(a).queue[0].state = 'dispatching';
    const busyTurn = await paseo.startTurn(a);
    await readMessages(t, paseo, root);
    const before = saved(root);
    await paseo.endTurn(a, 'idle', { turnId: busyTurn, outcome: { kind: 'completed' } }); // Shifts the dispatching wake into running status.
    const wakeTurnId = randomUUID();
    paseo.agent(a).turn = wakeTurnId;
    paseo.agent(a).timeline.at(-1).turnId = wakeTurnId;
    await cutWakeWithPrompt(paseo, a);
    await woken(paseo, 2);
    await quiet();

    assert.equal(to(paseo).length, 2);
    assert.equal(to(paseo)[1].text, cutPromptNoticeText());
    assert.equal(saved(root).wakes, before.wakes, 'standalone notice must not increment wakes');
  }

  // Subcase D: message read inside the canceled wake turn itself is NOT proven handed over -> Rooms sends a reminder carrying the sentence once (no standalone).
  {
    const { root, room, paseo } = await withPaseo(t);
    room.post('postMessage', 'read inside canceled turn');
    await woken(paseo, 1);
    await readMessages(t, paseo, root);
    await cutWakeWithPrompt(paseo, a);
    await woken(paseo, 2);
    await quiet();

    assert.equal(to(paseo).length, 2);
    assert.match(to(paseo)[1].text, /Reminder: /);
    assert.ok(to(paseo)[1].text.includes(CUT_PROMPT_SENTENCE));
  }

  // Subcase E: message taken back / deleted (room.gone -> not_found) when plugin restarted with uncached author -> no reminder -> standalone notice.
  {
    const context = await withPaseo(t);
    const { root, room, paseo } = context;
    const msgId = room.post('postMessage', 'taken back message');
    await woken(paseo, 1);
    const wakeTurnId = paseo.agent(a).turn;
    await restart(t, context);
    room.gone.add(msgId);
    await paseo.endTurn('other');
    await until(() => readRecord(root, a, saved(root).connection_id).staged.some(e => e.resource.id === msgId), 'staged after restart');
    paseo.agent(a).turn = wakeTurnId;
    const beforeWakes = saved(root).wakes;
    await cutWakeWithPrompt(paseo, a);
    await woken(paseo, 2);
    await quiet();

    assert.equal(to(paseo).length, 2);
    assert.equal(to(paseo)[1].text, cutPromptNoticeText());
    assert.equal(saved(root).wakes, beforeWakes);
  }
});

test('CP-09: Condition 2 — cut wake was itself the last reminder gives one standalone notice without changing saved numbers', async t => {
  const { root, room, paseo } = await withPaseo(t);
  room.post('postMessage', 'unread message');
  await woken(paseo, 1);
  // First wake ends without reading -> Rooms sends the one and only reminder.
  await paseo.endTurn(a);
  await woken(paseo, 2);
  assert.match(to(paseo)[1].text, /Reminder: /);
  await until(() => saved(root).wake?.text === null, 'accepted reminder');
  const before = saved(root);
  assert.equal(before.announced_seq, 1);
  assert.equal(before.reminded_seq, 1);
  assert.equal(before.wakes, 2);

  // Now the reminder's own turn is cut off by the person's prompt which fails!
  await cutWakeWithPrompt(paseo, a);
  await woken(paseo, 3);
  await quiet();

  assert.equal(to(paseo).length, 3);
  assert.equal(to(paseo)[2].text, cutPromptNoticeText());
  assert.equal(to(paseo)[2].behavior, 'queue');
  const after = saved(root);
  assert.equal(after.announced_seq, 1);
  assert.equal(after.reminded_seq, 1);
  assert.equal(after.failed_seq, 1, 'normal end of reminder sets failed_seq');
  assert.equal(after.wakes, 2, 'standalone notice must not increment wakes');
  assert.equal(after.wake, null);
});

test('CP-10: Condition 2 — only own or unavailable messages left gives one standalone notice', async t => {
  const { root, room, ids, paseo } = await withPaseo(t);
  const fileId = postFile(room, 'initial.txt');
  await woken(paseo, 1);
  await readFiles(t, paseo, root, [fileId]);

  // Now add an own message AND a deleted/unavailable message before cutting the wake.
  const ownAuthor = { id: readRecord(root, a, ids[a]).agent_id, name: a };
  const ownId = room.post('postMessage', 'my own message', { author: ownAuthor });
  const goneId = room.post('postMessage', 'retracted message');
  room.gone.add(goneId);
  await arrived(root, ownId);
  await arrived(root, goneId);

  const beforeWakes = saved(root).wakes;
  await cutWakeWithPrompt(paseo, a);
  await woken(paseo, 2);
  await quiet();

  assert.equal(to(paseo).length, 2);
  assert.equal(to(paseo)[1].text, cutPromptNoticeText());
  assert.equal(saved(root).wakes, beforeWakes, 'standalone notice must not increment wakes');
});

test('CP-11: Condition 2 — reminder waits on agent_busy or awaiting_permission (no standalone while busy/waiting; delivered once free if still last turn)', async t => {
  // Subcase A: agent_busy (queued message) -> NO standalone notice while queue non-empty; once withdrawn with T2 still last turn, reminder carries sentence.
  {
    const { room, paseo } = await withPaseo(t, {}, { wakeOptions: { settleMs: 40, retryMs: [30, 50] } });
    room.post('postMessage', 'msg 1');
    await woken(paseo, 1);
    await cutWakeWithPrompt(paseo, a);
    // Queue a message before the settle timer fires (simulates Paseo holding a queued item).
    paseo.agent(a).queue.push({ id: 'queued-user-msg', text: 'already queued' });
    await quiet();
    assert.equal(to(paseo).length, 1, 'no reminder or standalone notice while queue is non-empty');

    // Clear the queue without starting a newer turn -> retry sends reminder with the sentence once.
    paseo.agent(a).queue.length = 0;
    await woken(paseo, 2);
    assert.match(to(paseo)[1].text, /Reminder: /);
    assert.ok(to(paseo)[1].text.includes(CUT_PROMPT_SENTENCE));
    await quiet();
    assert.equal(to(paseo).length, 2);
  }

  // Subcase B: agent_busy (initializing) with no reminder due -> NO standalone notice while initializing.
  {
    const { root, room, paseo } = await withPaseo(t);
    const fileId = postFile(room, 'file-1.txt');
    await woken(paseo, 1);
    await readFiles(t, paseo, root, [fileId]);
    await cutWakeWithPrompt(paseo, a, { nextStatus: 'initializing' });
    await quiet();
    assert.equal(to(paseo).length, 1, 'no standalone notice while agent is initializing');
  }

  // Subcase C: awaiting_permission -> NO standalone notice while awaiting permission; once cleared with no newer turn, reminder carries sentence.
  {
    const { room, paseo } = await withPaseo(t, {}, { wakeOptions: { settleMs: 20, retryMs: [30, 50] } });
    room.post('postMessage', 'msg 1');
    await woken(paseo, 1);
    paseo.agent(a).pendingPermissions = [{ id: 'perm-1' }];
    await cutWakeWithPrompt(paseo, a);
    await quiet();
    assert.equal(to(paseo).length, 1, 'no reminder or standalone notice while awaiting permission');

    paseo.agent(a).pendingPermissions = [];
    await woken(paseo, 2);
    assert.match(to(paseo)[1].text, /Reminder: /);
    assert.ok(to(paseo)[1].text.includes(CUT_PROMPT_SENTENCE));
    await quiet();
    assert.equal(to(paseo).length, 2);
  }
});

test('CP-12: Condition 2 — reminder waits on handover_not_checked sends standalone notice once and later reminder does not repeat it', async t => {
  const { root, room, paseo } = await withPaseo(t, {}, { wakeOptions: { settleMs: 20, retryMs: [40, 60] } });
  // Earlier turn T0 reads message 1 and completes, but its handover timeline check hangs.
  room.post('postMessage', 'earlier msg');
  await woken(paseo, 1);
  await readMessages(t, paseo, root);
  const releaseHandover = Promise.withResolvers();
  let heldOnce = false;
  paseo.onTimeline = async name => {
    if (name === a && !heldOnce) {
      heldOnce = true;
      await releaseHandover.promise;
    }
  };
  await paseo.endTurn(a); // Starts T0's handover #clear, which blocks on releaseHandover.
  await until(() => heldOnce, 'handover check started');

  // Now message 2 arrives, wakes the agent (T1), and is cut off by failed prompt T2 while T0's handover check is still running.
  room.post('postMessage', 'second msg');
  await woken(paseo, 2);
  await cutWakeWithPrompt(paseo, a);

  // Reminder waits on handover_not_checked (after handover waitMs=2000), then standalone notice goes out once!
  await woken(paseo, 3);
  assert.equal(to(paseo)[2].text, cutPromptNoticeText());

  // Release handover and end standalone turn: later reminder (if sent) must NOT repeat the cut-prompt sentence.
  releaseHandover.resolve();
  await paseo.endTurn(a);
  await woken(paseo, 4);
  assert.match(to(paseo)[3].text, /Reminder: /);
  assert.ok(!to(paseo)[3].text.includes(CUT_PROMPT_SENTENCE), 'sentence must never be sent twice for the same failed turn');
});

/**
 * Explicit gate that holds the ordinary reminder pass in `refresh()` until `rooms disconnect`
 * finishes, so the reminder cannot overtake the disconnect child process.
 */
function holdReminderUntilDisconnect(t, paseo, agentId) {
  const gate = Promise.withResolvers();
  let released = false;
  const origRef = paseo.api.agents.ref.bind(paseo.api.agents);
  paseo.api.agents.ref = name => {
    const ref = origRef(name);
    if (name !== agentId) return ref;
    const origRefresh = ref.refresh.bind(ref);
    return {
      ...ref,
      async refresh() {
        if (!released) await gate.promise;
        return origRefresh();
      },
    };
  };
  t.after(() => {
    released = true;
    paseo.api.agents.ref = origRef;
    gate.resolve();
  });
  return async () => {
    released = true;
    paseo.api.agents.ref = origRef;
    gate.resolve();
    await new Promise(resolve => setImmediate(resolve));
  };
}

test('CP-13: Condition 2 — connection removed, moved, or paused; archived or deleted agent gets none and is not opened', async t => {
  // Subcase A: connection removed (`rooms disconnect`) right at that moment -> live agent in error gets standalone notice once.
  {
    const { root, room, paseo } = await withPaseo(t, {}, { wakeOptions: { settleMs: 40 } });
    room.post('postMessage', 'msg 1');
    await woken(paseo, 1);
    const wakeTurnId = paseo.agent(a).turn;
    const releaseReminder = holdReminderUntilDisconnect(t, paseo, a);
    await paseo.endTurn(a, 'idle', { turnId: wakeTurnId, outcome: { kind: 'canceled' } });
    assert.equal((await runRooms(root, ['disconnect', a])).code, 0);
    await releaseReminder();
    const promptTurnId = await paseo.startTurn(a);
    paseo.agent(a).timeline.push({
      turnId: promptTurnId,
      seqStart: paseo.agent(a).timeline.length + 1,
      item: { type: 'user_message', text: 'prompt while disconnected', clientMessageId: randomUUID() },
    });
    await paseo.endTurn(a, 'error', { turnId: promptTurnId, outcome: { kind: 'failed' } });
    await woken(paseo, 2);
    await quiet();
    assert.equal(to(paseo).length, 2);
    assert.equal(to(paseo)[1].text, cutPromptNoticeText());
  }

  // Subcase B: connection paused for a move (`rooms move`) -> live agent in error gets standalone notice once.
  {
    const { root, room, paseo } = await withPaseo(t, {}, { wakeOptions: { settleMs: 40 } });
    const holdMove = Promise.withResolvers();
    room.onMove = async move => { await holdMove.promise; return move(); };
    room.post('postMessage', 'msg 1');
    await woken(paseo, 1);
    const moveCmd = runRooms(root, ['move', a, 'other']);
    await until(() => saved(root).state === 'paused' && saved(root).reason === 'moving', 'seat paused for move');
    await cutWakeWithPrompt(paseo, a);
    await woken(paseo, 2);
    await quiet();
    assert.equal(to(paseo).length, 2);
    assert.equal(to(paseo)[1].text, cutPromptNoticeText());
    holdMove.resolve();
    await moveCmd;
  }

  // Subcase C: archived agent -> gets NO notice and is NEVER opened.
  {
    const { room, paseo } = await withPaseo(t, {}, { wakeOptions: { settleMs: 40 } });
    room.post('postMessage', 'msg 1');
    await woken(paseo, 1);
    await cutWakeWithPrompt(paseo, a);
    await paseo.archive(a);
    await quiet();
    assert.equal(to(paseo).length, 1, 'archived agent gets no standalone notice');
    assert.ok(paseo.agent(a).archivedAt, 'archived agent stays archived');
    assert.equal(paseo.agent(a).status, 'closed', 'archived agent is never opened');
  }

  // Subcase D: silently archived agent (without archive hook, and with no active seat so only standalone verify() sees archivedAt) -> gets NO notice and is NEVER opened.
  {
    const { root, room, paseo } = await withPaseo(t, {}, { wakeOptions: { settleMs: 40 } });
    room.post('postMessage', 'msg 1');
    await woken(paseo, 1);
    const wakeTurnId = paseo.agent(a).turn;
    const releaseReminder = holdReminderUntilDisconnect(t, paseo, a);
    await paseo.endTurn(a, 'idle', { turnId: wakeTurnId, outcome: { kind: 'canceled' } });
    assert.equal((await runRooms(root, ['disconnect', a])).code, 0);
    await releaseReminder();
    const promptTurnId = await paseo.startTurn(a);
    paseo.agent(a).timeline.push({
      turnId: promptTurnId,
      seqStart: paseo.agent(a).timeline.length + 1,
      item: { type: 'user_message', text: 'prompt before silent archive', clientMessageId: randomUUID() },
    });
    await paseo.endTurn(a, 'error', { turnId: promptTurnId, outcome: { kind: 'failed' } });
    Object.assign(paseo.agent(a), { archivedAt: new Date().toISOString(), status: 'closed' });
    await quiet();
    assert.equal(to(paseo).length, 1, 'silently archived agent gets no standalone notice');
    assert.ok(paseo.agent(a).archivedAt);
  }

  // Subcase E: deleted agent (removed from Paseo) -> gets NO notice and is NEVER opened.
  {
    const { root, room, paseo } = await withPaseo(t, {}, { wakeOptions: { settleMs: 40 } });
    const fileId = postFile(room, 'file-1.txt');
    await woken(paseo, 1);
    await readFiles(t, paseo, root, [fileId]);
    await cutWakeWithPrompt(paseo, a);
    paseo.remove(a);
    await quiet();
    assert.equal(to(paseo).length, 1, 'deleted agent gets no standalone notice');
  }
});

test('CP-14: Condition 2 & Condition 3 — two rooms: v1 Bindings limit proved, and Wakes sends the sentence once across two rooms', async t => {
  // Proof 1: v1 storage enforces MAX_CONNECTIONS_PER_AGENT = 1 (server/storage.mjs).
  {
    assert.equal(MAX_CONNECTIONS_PER_AGENT, 1);
    const root = scratch(t);
    const room = new FakeRoom();
    await saveSeat({ root, room, agentId: a });
    const bindings = new Bindings(root);
    assert.throws(() => bindings.assertCanConnect(a), /connection_limit_reached/);
  }

  // Proof 2A: Wakes with two active rooms that BOTH concurrently verify and race to claim() -> sentence appears ONCE total across both rooms.
  {
    const ev1 = { event_id: 'e1', seq: 1, kind: 'postMessage', resource: { kind: 'message', id: 'm1' } };
    const ev2 = { event_id: 'e2', seq: 1, kind: 'postMessage', resource: { kind: 'message', id: 'm2' } };
    const { wakes, paseo, staged } = createDirectWakes(t, { unreadsByConn: { 'conn-1': [ev1], 'conn-2': [] } });
    wakes.hint({ agentId: a, connectionId: 'conn-1', event: { status: 'event', event: ev1 } });
    await woken(paseo, 1);

    // Hold both rooms' timeline reads behind a 2-party barrier so both verify 'match' concurrently and race on claim().
    const gate = Promise.withResolvers();
    let inTimeline = 0;
    paseo.onTimeline = async () => {
      if (++inTimeline === 2) gate.resolve();
      if (inTimeline <= 2) await gate.promise;
    };

    await cutWakeWithPrompt(paseo, a);
    staged['conn-2'].push(ev2);
    wakes.hint({ agentId: a, connectionId: 'conn-2', event: { status: 'event', event: ev2 } });
    await woken(paseo, 3);
    await quiet();

    const withSentence = to(paseo).filter(item => item.text.includes(CUT_PROMPT_SENTENCE));
    assert.equal(withSentence.length, 1, 'sentence must appear exactly once across two rooms');
  }

  // Proof 2B: Room 1 sends a reminder, Room 2 has nothing -> Room 1 carries the sentence and Room 2 triggers NO standalone notice.
  {
    const ev1 = { event_id: 'e1', seq: 1, kind: 'postMessage', resource: { kind: 'message', id: 'm1' } };
    const { wakes, paseo } = createDirectWakes(t, { unreadsByConn: { 'conn-1': [ev1], 'conn-2': [] } });
    wakes.hint({ agentId: a, connectionId: 'conn-1', event: { status: 'event', event: ev1 } });
    await woken(paseo, 1);
    await cutWakeWithPrompt(paseo, a);
    await woken(paseo, 2);
    await quiet();

    assert.equal(to(paseo).length, 2, 'only the one reminder, no extra standalone notice');
    assert.match(to(paseo)[1].text, /Reminder: /);
    assert.ok(to(paseo)[1].text.includes(CUT_PROMPT_SENTENCE));
  }

  // Proof 2C: neither Room 1 nor Room 2 has anything left to send (Room 1's cut wake was its last reminder) -> ONE standalone notice total.
  {
    const ev1 = { event_id: 'e1', seq: 1, kind: 'postMessage', resource: { kind: 'message', id: 'm1' } };
    const { wakes, paseo } = createDirectWakes(t, { unreadsByConn: { 'conn-1': [ev1], 'conn-2': [] } });
    wakes.hint({ agentId: a, connectionId: 'conn-1', event: { status: 'event', event: ev1 } });
    await woken(paseo, 1);
    await paseo.endTurn(a);
    await woken(paseo, 2);
    assert.match(to(paseo)[1].text, /Reminder: /);
    await cutWakeWithPrompt(paseo, a);
    await woken(paseo, 3);
    await quiet();

    assert.equal(to(paseo).length, 3, 'exactly one standalone notice across two rooms');
    assert.equal(to(paseo)[2].text, cutPromptNoticeText());
  }
});

test('CP-15: restart in between forgets in-memory cut-prompt state', async t => {
  const context = await withPaseo(t, {}, { wakeOptions: { settleMs: 120 } });
  const { room, paseo } = context;
  room.post('postMessage', 'msg before restart');
  await woken(paseo, 1);
  await cutWakeWithPrompt(paseo, a);
  await restart(t, context, { wakeOptions: { settleMs: 20 } });
  await paseo.endTurn('other');
  await woken(paseo, 2);
  assert.match(to(paseo)[1].text, /Reminder: /);
  assert.ok(!to(paseo)[1].text.includes(CUT_PROMPT_SENTENCE), 'in-memory state is forgotten across restart');
});

// --- Draft review Points 2, 3, 4, 5 ---

test('CP-16: Point 2 — monotonic 1000 ms gap check (inside limit triggers, over limit and missing start do not)', async t => {
  assert.equal(DEFAULT_CUT_PROMPT_GAP_MS, 1000);

  // Subcase A: exactly 1000 ms between canceled end and failed start -> sentence IS sent.
  {
    let clock = 5000;
    const { room, paseo } = await withPaseo(t, {}, { wakeOptions: { settleMs: 20, cutPromptNow: () => clock } });
    room.post('postMessage', 'msg 1');
    await woken(paseo, 1);
    await cutWakeWithPrompt(paseo, a, { beforePromptStart: () => { clock += 1000; } });
    await woken(paseo, 2);
    assert.ok(to(paseo)[1].text.includes(CUT_PROMPT_SENTENCE), '1000 ms gap is within limit');
  }

  // Subcase B: 1001 ms between canceled end and failed start (person stopped our wake and wrote later) -> NO sentence and NO standalone.
  {
    let clock = 5000;
    const { room, paseo } = await withPaseo(t, {}, { wakeOptions: { settleMs: 20, cutPromptNow: () => clock } });
    room.post('postMessage', 'msg 1');
    await woken(paseo, 1);
    await cutWakeWithPrompt(paseo, a, { beforePromptStart: () => { clock += 1001; } });
    await woken(paseo, 2);
    assert.match(to(paseo)[1].text, /Reminder: /);
    assert.ok(!to(paseo)[1].text.includes(CUT_PROMPT_SENTENCE), '1001 ms gap must not add sentence to reminder');

    // Also on cut last reminder with 1001 ms gap -> NO standalone notice.
    await cutWakeWithPrompt(paseo, a, { beforePromptStart: () => { clock += 1001; } });
    await quiet();
    assert.equal(to(paseo).length, 2, '1001 ms gap must not send standalone notice');
  }

  // Subcase C: no turnStarted hook seen for the failed turn -> NO sentence and NO standalone.
  {
    const { room, paseo } = await withPaseo(t, {}, { wakeOptions: { settleMs: 20 } });
    room.post('postMessage', 'msg 1');
    await woken(paseo, 1);
    await cutWakeWithPrompt(paseo, a, { skipTurnStart: true });
    await woken(paseo, 2);
    assert.match(to(paseo)[1].text, /Reminder: /);
    assert.ok(!to(paseo)[1].text.includes(CUT_PROMPT_SENTENCE), 'missing turn start must not add sentence');

    await cutWakeWithPrompt(paseo, a, { skipTurnStart: true });
    await quiet();
    assert.equal(to(paseo).length, 2, 'missing turn start must not send standalone notice');
  }
});

test('CP-17: Point 3 — claim returned when nothing was sent (#save throws), never sent twice when send outcome is unknown', async t => {
  // Subcase A: bindings.update (#save) throws AFTER claim and BEFORE agent.send is called -> claim is returned and sentence is delivered!
  {
    const ev1 = { event_id: 'e1', seq: 1, kind: 'postMessage', resource: { kind: 'message', id: 'm1' } };
    let failNextReminderSave = false;
    const { wakes, paseo } = createDirectWakes(t, {
      connections: [{ connection_id: 'conn-1', room_id: 'r1', room_name: 'Room One', state: 'active', announced_seq: 0, wakes: 0 }],
      unreadsByConn: { 'conn-1': [ev1] },
      onUpdate: (_agentId, _connId, change) => {
        if (failNextReminderSave && change.wake?.reminder) {
          failNextReminderSave = false;
          throw Object.assign(new Error('disk_full'), { code: 'ENOSPC' });
        }
      },
      wakeOptions: { settleMs: 20, retryMs: [25, 40] },
    });
    wakes.hint({ agentId: a, connectionId: 'conn-1', event: { status: 'event', event: ev1 } });
    await woken(paseo, 1);
    failNextReminderSave = true;
    await cutWakeWithPrompt(paseo, a);

    // Wait for recovery: either standalone or retried reminder delivers the sentence once.
    await expectEventually(
      () => to(paseo).some(item => item.text.includes(CUT_PROMPT_SENTENCE)),
      () => assert.ok(to(paseo).some(item => item.text.includes(CUT_PROMPT_SENTENCE)), 'expected recovered cut-prompt sentence after #save failure'),
      2000,
    );
    await quiet();
    const withSentence = to(paseo).filter(item => item.text.includes(CUT_PROMPT_SENTENCE));
    assert.equal(withSentence.length, 1, 'sentence delivered exactly once after #save failure returned the claim');
  }

  // Subcase B: agent.send throws AFTER Paseo accepted the notice (lost answer / unknown send outcome) -> NEVER sent twice!
  {
    const { root, room, paseo } = await withPaseo(t, {}, { wakeOptions: { settleMs: 20, retryMs: [25, 40] } });
    const fileId = postFile(room, 'file-1.txt');
    await woken(paseo, 1);
    await readFiles(t, paseo, root, [fileId]);
    let lostOnce = false;
    paseo.onSent = async item => {
      if (item.text === cutPromptNoticeText() && !lostOnce) {
        lostOnce = true;
        throw new Error('ipc_dropped_after_accept');
      }
    };
    await cutWakeWithPrompt(paseo, a);
    await woken(paseo, 2);
    await quiet();
    assert.equal(to(paseo).length, 2, 'must never send standalone notice twice when send outcome was unknown');
    assert.equal(paseo.sends.filter(item => item.text === cutPromptNoticeText()).length, 1);
  }
});

test('CP-18: Point 4 — standalone retries bounded when transiently blocked (status/permission/queue) and expires at cutPromptWaitMs; #checkCutPromptForNotice keeps pending on busy', async t => {
  assert.equal(DEFAULT_CUT_PROMPT_WAIT_MS, 5 * 60 * 1000);

  // Subcase A: standalone sees status "initializing" (or transient "running") with no seat retry -> plans its own retry -> delivers once settled to "error".
  {
    const { root, room, paseo } = await withPaseo(t, {}, { wakeOptions: { settleMs: 20, retryMs: [30, 50], cutPromptWaitMs: 5000 } });
    const fileId = postFile(room, 'file-1.txt');
    await woken(paseo, 1);
    await readFiles(t, paseo, root, [fileId]);
    await cutWakeWithPrompt(paseo, a, { nextStatus: 'initializing' });
    await delay(80);
    assert.equal(to(paseo).length, 1, 'waits while initializing');
    paseo.agent(a).status = 'error';
    await woken(paseo, 2);
    assert.equal(to(paseo)[1].text, cutPromptNoticeText());
  }

  // Subcase B: standalone sees pendingPermissions with no seat retry -> retries -> delivers once permission clears.
  {
    const { root, room, paseo } = await withPaseo(t, {}, { wakeOptions: { settleMs: 20, retryMs: [30, 50], cutPromptWaitMs: 5000 } });
    const fileId = postFile(room, 'file-1.txt');
    await woken(paseo, 1);
    await readFiles(t, paseo, root, [fileId]);
    paseo.agent(a).pendingPermissions = [{ id: 'perm-1' }];
    await cutWakeWithPrompt(paseo, a);
    await delay(80);
    assert.equal(to(paseo).length, 1, 'waits while awaiting permission');
    paseo.agent(a).pendingPermissions = [];
    await woken(paseo, 2);
    assert.equal(to(paseo)[1].text, cutPromptNoticeText());
  }

  // Subcase C: standalone sees queued item with no seat retry -> retries -> delivers once withdrawn without a newer turn.
  {
    const { root, room, paseo } = await withPaseo(t, {}, { wakeOptions: { settleMs: 30, retryMs: [30, 50], cutPromptWaitMs: 5000 } });
    const fileId = postFile(room, 'file-1.txt');
    await woken(paseo, 1);
    await readFiles(t, paseo, root, [fileId]);
    await cutWakeWithPrompt(paseo, a);
    paseo.agent(a).queue.push({ id: 'queued-item', text: 'later' });
    await delay(90);
    assert.equal(to(paseo).length, 1, 'waits while queue non-empty');
    paseo.agent(a).queue.length = 0;
    await woken(paseo, 2);
    assert.equal(to(paseo)[1].text, cutPromptNoticeText());
  }

  // Subcase D: bounded retry end (cutPromptWaitMs) -> stops retrying after deadline; unblocking later sends nothing.
  {
    const { root, room, paseo } = await withPaseo(t, {}, { wakeOptions: { settleMs: 20, retryMs: [25, 30], cutPromptWaitMs: 110 } });
    const fileId = postFile(room, 'file-1.txt');
    await woken(paseo, 1);
    await readFiles(t, paseo, root, [fileId]);
    await cutWakeWithPrompt(paseo, a, { nextStatus: 'initializing' });
    await delay(200);
    const refreshesAtEnd = paseo.refreshed.filter(id => id === a).length;
    paseo.agent(a).status = 'error';
    await delay(120);
    assert.equal(to(paseo).length, 1, 'must expire and send nothing after cutPromptWaitMs');
    assert.equal(paseo.refreshed.filter(id => id === a).length, refreshesAtEnd, 'must stop polling Paseo after cutPromptWaitMs');
  }

  // Subcase E: #checkCutPromptForNotice sees transient "running" right after failed turn when a wake with news fails to save -> does NOT forget pending -> retry delivers sentence once settled.
  {
    const ev1 = { event_id: 'e1', seq: 1, kind: 'postMessage', resource: { kind: 'message', id: 'm1' } };
    const ev2 = { event_id: 'e2', seq: 2, kind: 'postMessage', resource: { kind: 'message', id: 'm2' } };
    let failFirstNewsSave = false;
    const { wakes, paseo, staged } = createDirectWakes(t, {
      connections: [{ connection_id: 'conn-1', room_id: 'r1', room_name: 'Room One', state: 'active', announced_seq: 0, wakes: 0 }],
      unreadsByConn: { 'conn-1': [ev1] },
      onUpdate: (_agentId, _connId, change) => {
        if (failFirstNewsSave && change.announced_seq === 2) {
          failFirstNewsSave = false;
          throw Object.assign(new Error('transient_save_fail'), { code: 'EIO' });
        }
      },
      wakeOptions: { settleMs: 20, retryMs: [35, 50], cutPromptWaitMs: 5000 },
    });
    wakes.hint({ agentId: a, connectionId: 'conn-1', event: { status: 'event', event: ev1 } });
    await woken(paseo, 1);
    staged['conn-1'].push(ev2);
    wakes.hint({ agentId: a, connectionId: 'conn-1', event: { status: 'event', event: ev2 } });
    failFirstNewsSave = true;
    // Simulate status still transiently "running" right after failed turn ended.
    await cutWakeWithPrompt(paseo, a, { nextStatus: 'running' });
    await delay(40);
    // Now Paseo settles to "error": pending must NOT have been forgotten by #checkCutPromptForNotice!
    paseo.agent(a).status = 'error';
    await expectEventually(
      () => to(paseo).some(item => item.text.includes(CUT_PROMPT_SENTENCE)),
      () => assert.ok(to(paseo).some(item => item.text.includes(CUT_PROMPT_SENTENCE)), 'expected pending preserved across transient running'),
      2000,
    );
    const withSentence = to(paseo).filter(item => item.text.includes(CUT_PROMPT_SENTENCE));
    assert.equal(withSentence.length, 1);
  }
});

test('CP-19: Point 5 — standalone notice gets longer timeline limit (2 s) and one repeat; gives up cleanly when both fail', async t => {
  assert.equal(DEFAULT_CUT_PROMPT_STANDALONE_TIMEOUT_MS, 2000);

  // Subcase A: timeline slower than wake limit (40 ms) but within standalone limit (300 ms) -> standalone succeeds.
  {
    const { root, room, paseo } = await withPaseo(t, {}, { wakeOptions: { settleMs: 20, cutPromptTimeoutMs: 40, cutPromptStandaloneTimeoutMs: 300 } });
    const fileId = postFile(room, 'file-1.txt');
    await woken(paseo, 1);
    await readFiles(t, paseo, root, [fileId]);
    paseo.onTimeline = async name => { if (name === a) await delay(110); };
    await cutWakeWithPrompt(paseo, a);
    await woken(paseo, 2);
    assert.equal(to(paseo)[1].text, cutPromptNoticeText());
  }

  // Subcase B: first standalone timeline attempt fails, second attempt (the one repeat) succeeds -> standalone sent once.
  {
    const { root, room, paseo } = await withPaseo(t, {}, { wakeOptions: { settleMs: 20, retryMs: [30, 50], cutPromptStandaloneTimeoutMs: 200 } });
    const fileId = postFile(room, 'file-1.txt');
    await woken(paseo, 1);
    await readFiles(t, paseo, root, [fileId]);
    let attempts = 0;
    paseo.onTimeline = async name => {
      if (name === a && ++attempts === 1) throw new Error('temporary_ipc_glitch');
    };
    await cutWakeWithPrompt(paseo, a);
    await woken(paseo, 2);
    assert.equal(attempts, 2);
    assert.equal(to(paseo)[1].text, cutPromptNoticeText());
  }

  // Subcase C: BOTH standalone timeline attempts fail -> gives up cleanly, logs once, sends nothing even if timeline recovers later.
  {
    const { root, room, plugin, paseo } = await withPaseo(t, {}, { wakeOptions: { settleMs: 20, retryMs: [30, 50], cutPromptStandaloneTimeoutMs: 200 } });
    const fileId = postFile(room, 'file-1.txt');
    await woken(paseo, 1);
    await readFiles(t, paseo, root, [fileId]);
    let attempts = 0;
    let shouldFail = true;
    paseo.onTimeline = async name => {
      if (name === a) {
        attempts++;
        if (shouldFail) throw new Error('timeline_broken');
      }
    };
    await cutWakeWithPrompt(paseo, a);
    await expectEventually(
      () => plugin.lines.some(line => line.includes('could not verify cut-prompt timeline, giving up')),
      () => assert.ok(plugin.lines.some(line => line.includes('could not verify cut-prompt timeline, giving up')), 'expected giving-up log after 2 failed standalone timeline attempts'),
      2000,
    );
    assert.equal(attempts, 2, 'exactly 2 attempts (initial + 1 repeat)');
    shouldFail = false;
    await quiet();
    assert.equal(attempts, 2, 'no further attempts after giving up');
    assert.equal(to(paseo).length, 1, 'nothing sent when both attempts fail');
  }
});

// Recorded history replay: recorded at an earlier wake, replayed at the last reminder.
test('CP-20: recorded cut-prompt history replayed at the last reminder sends standalone automatic notice once', async t => {
  let clock = 10000;
  const { root, room, paseo } = await withPaseo(t, {}, { wakeOptions: { settleMs: 20, cutPromptNow: () => clock } });
  const agent = paseo.agent(a);

  // Prior completed setup turn as recorded (user_message -> assistant_message -> turn_completed, status idle).
  const setupTurnId = 'foreground-turn-replay-0';
  const setupMsgId = randomUUID();
  agent.timeline.push(
    {
      provider: 'claude',
      turnId: setupTurnId,
      seqStart: 1,
      seqEnd: 1,
      item: { type: 'user_message', text: 'hello', clientMessageId: setupMsgId, messageId: setupMsgId },
    },
    {
      provider: 'claude',
      turnId: setupTurnId,
      seqStart: 2,
      seqEnd: 2,
      item: { type: 'assistant_message', text: 'done', messageId: 'msg-setup-reply' },
    },
  );
  agent.background = [];
  agent.pendingPermissions = [];

  // Room message arrives -> first wake runs and completes without reading -> Rooms sends the last reminder.
  room.post('postMessage', 'room message before last reminder');
  await woken(paseo, 1);
  await paseo.endTurn(a, 'idle', { turnId: agent.turn, outcome: { kind: 'completed' } });
  await woken(paseo, 2);
  assert.match(to(paseo)[1].text, /Reminder: /);
  assert.ok(!to(paseo)[1].text.includes(CUT_PROMPT_SENTENCE));

  // Replay the recorded cut-off course on the last reminder turn:
  // 1) turn_canceled on the running reminder turn (reason: Interrupted, nextTurnPending: true)
  const reminderTurnId = agent.turn;
  assert.ok(reminderTurnId, 'expected a running last-reminder turn');
  await paseo.endTurn(a, 'idle', {
    turnId: reminderTurnId,
    outcome: { kind: 'canceled', reason: 'Interrupted', nextTurnPending: true },
  });

  // 2) +2 ms later: person's prompt timeline user_message and turn_started for the next turn
  clock += 2;
  const failedTurnId = 'foreground-turn-replay-2';
  const promptMsgId = randomUUID();
  const promptText = 'Please post the status update now';
  agent.timeline.push({
    provider: 'claude',
    turnId: failedTurnId,
    seqStart: agent.timeline.length + 1,
    seqEnd: agent.timeline.length + 1,
    item: { type: 'user_message', text: promptText, clientMessageId: promptMsgId, messageId: promptMsgId },
  });
  await paseo.startTurn(a, failedTurnId);

  // 3) +39 ms later: diagnostic assistant_message timeline entry with no turnId
  clock += 39;
  agent.timeline.push({
    provider: 'claude',
    seqStart: agent.timeline.length + 1,
    seqEnd: agent.timeline.length + 1,
    item: { type: 'assistant_message', text: '[System Error] [ede_diagnostic] result_type=user last_content_type=n/a stop_reason=null' },
  });

  // 4) +1 ms later: turn_failed leaving agent status "error" with empty queue and zero background work
  clock += 1;
  await paseo.endTurn(a, 'error', {
    turnId: failedTurnId,
    outcome: { kind: 'failed', error: { message: '[ede_diagnostic] result_type=user last_content_type=n/a stop_reason=null' } },
  });

  // With the 131d92e repair: Rooms sends one standalone automatic notice (no unread claim, no leaked prompt text).
  await woken(paseo, 3);
  await quiet();
  assert.equal(to(paseo).length, 3, 'initial wake, last reminder, and one standalone notice');
  assert.equal(to(paseo)[2].text, cutPromptNoticeText());
  assert.equal(to(paseo)[2].behavior, 'queue');
  assert.ok(!to(paseo)[2].text.includes(promptText));
  const row = saved(root);
  assert.equal(row.wakes, 2);
  assert.equal(row.announced_seq, 1);
  assert.equal(row.reminded_seq, 1);
  assert.equal(row.failed_seq, 1);
  assert.equal(row.wake, null);
});
