// One list of checks for every provider that Rooms is made for, each with two chats under one account in one plugin.
// The core does not ask which provider it is, so the list is the same. Where a provider was seen to behave in its own way,
// `Chats` does so too, and says where in this repository that stands. What only one provider can do is in its own tests.
//
// Proved for all three elsewhere, so not repeated here:
// - the texts of the tools are the same for all agents and name none: other-agent.test.mjs, "the texts that an app may keep …";
// - a file goes through the command byte by byte: send-file.test.mjs, "for every provider, the refusal of a path …";
// - Codex shows its model only the beginning of the instructions: send-file.test.mjs, "an agent learns where to get its commands …".
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fakeCodex } from '../test-support/codex.mjs';
import { fakeAuthor, FakeRoom } from '../test-support/fake-room.mjs';
import { from as a, other, people, saved, to as b } from '../test-support/moves.mjs';
import { FakePaseo, openRequest, runRooms, start } from '../test-support/plugin.mjs';
import { ShimClient } from '../test-support/shim.mjs';
import { leases, readRecord, scratch, stopBeforeRemoval, until } from '../test-support/storage.mjs';

const providers = ['claude', 'codex', 'antigravity'];
const c = '44444444-2222-4333-8444-555555555555';
const connection = (root, id) => saved(root).agents[id]?.connections[0];
/** Longer than a wake or the check of a turn needs, for what must not happen. */
const quiet = () => delay(250);

/** The program that starts the shims of all Codex chats. It is a copy of Node, so one is enough for this file. */
let codexFolder;
const codex = () => (codex.made ??= fakeCodex(codexFolder = mkdtempSync('/var/tmp/paseo-rooms-test-'), codexFolder));
after(() => { if (codexFolder) rmSync(codexFolder, { recursive: true, force: true }); });

/**
 * How Paseo shows what a room tool returned. handover.mjs says that providers nest it differently, but nothing in this repository
 * says which provider does it how. So no shape is given to a provider here: each one runs with both that are known, one per chat.
 */
const shapes = {
  /** As `FakePaseo.record` does it. */
  [a]: answer => ({ type: 'plain_text', label: 'ac_messages', text: JSON.stringify(answer) }),
  /** As `acp-agent.mjs` gives it to Paseo, there without a model. */
  [b]: answer => ({ content: [{ type: 'content', content: { type: 'text', text: JSON.stringify(answer) } }] }),
};

/** The chats of one account of a provider, as Paseo and the provider run them. */
class Chats extends FakePaseo {
  #shims = new Map();
  #texts = new Map();
  constructor(t, plugin, { provider, root, share }) {
    super(plugin, people({ [c]: {} }));
    Object.assign(this, { provider, root, share });
    stopBeforeRemoval(t, () => Promise.all([...this.#shims.keys()].map(id => this.#end(id))));
  }
  async #end(id) { const shim = this.#shims.get(id); this.#shims.delete(id); await (await shim)?.close(); }
  /** Opened anew, a chat starts its MCP servers anew. */
  async open(id) {
    const { mcpServers } = await this.plugin.hooks['agent.open.before']({ request: openRequest(id, { provider: this.provider }) }, { paseo: this.api });
    Object.assign(this.agent(id), { status: 'idle', archivedAt: null, mcpServers });
    await this.#end(id);
  }
  async #start(id) {
    const settings = this.agent(id).mcpServers['paseo-rooms'];
    // The shim looks at who started it before it uses the sandbox of Codex: README, "Files on disk".
    const shim = new ShimClient(this.provider === 'codex' ? { ...settings, ...codex().start(settings) } : settings);
    const { instructions } = await shim.open(), texts = JSON.stringify({ instructions, tools: await shim.tools() });
    // Antigravity keeps the texts of a server in one folder for all its chats, so the last one opened counts: README, "Files on disk".
    this.#texts.set(this.provider === 'antigravity' ? 'all chats' : id, texts);
    return shim;
  }
  #shim(id) {
    if (!this.#shims.has(id)) this.#shims.set(id, this.#start(id));
    return this.#shims.get(id);
  }
  /** The texts of the room tools that the model of this chat sees. */
  async texts(id) { await this.#shim(id); return this.#texts.get(this.provider === 'antigravity' ? 'all chats' : id); }
  async call(id, tool, args) {
    // Codex adds the sandbox of the agent to each call: README, "Files on disk".
    const meta = this.provider === 'codex' ? { ...codex().meta, 'codex/sandbox-state-meta': { allowed: this.share } } : undefined;
    return (await this.#shim(id)).call(tool, args, meta);
  }
  /** Reads as the model does in a turn. Each text, with a mark for a repeat. `isShown`: Paseo shows the answer in that turn. */
  async read(id, { isShown = true } = {}) {
    const answer = await this.call(id, 'ac_messages');
    if (isShown) this.record(id, answer, { detail: (shapes[id] ?? shapes[a])(answer) });
    const isConfirmed = () => !readRecord(this.root, id, connection(this.root, id).connection_id).staged.some(event => answer.messages.some(message => message.wire_id === event.resource.id));
    if (!answer.isError) await until(isConfirmed, 'the confirmation');
    return answer.isError ? answer.error.code : answer.messages.map(message => `${message.repeat ? 'repeat: ' : ''}${message.text}`);
  }
  /** The model refuses the turn before the agent does anything. The entry without a turn is Paseo's own, as in refused.test.mjs. */
  async refuse(id) {
    const { timeline, turn } = this.agent(id);
    timeline.push({ turnId: null, seqStart: timeline.length + 1, item: { type: 'assistant_message', text: '[System Error] the turn failed' } });
    await this.endTurn(id, 'error', { turnId: turn, outcome: { kind: 'failed', error: { message: 'You have reached your usage limit', code: '429' } } });
  }
  wakes(id) { return this.accepted.filter(item => item.agent === id).map(item => item.text); }
  woken(id, count = 1) { return until(() => this.wakes(id).length >= count, `wake ${count} of ${id}`); }
  /** A command line in the shell of a chat. Paseo sets the agent's id there: README, "Files on disk". */
  shell(id, line) {
    return new Promise(resolve => {
      execFile('/bin/sh', ['-c', line], { cwd: this.share, env: { PASEO_AGENT_ID: id } }, (error, stdout) => resolve({ code: error ? error.code : 0, ...JSON.parse(stdout || '{}') }));
    });
  }
}

/** Two chats, each connected with `rooms connect` to a room of its own at one service. In room a writes Robin, in room b Kim. */
async function twoChats(t, provider, options = {}) {
  const root = scratch(t), share = path.join(path.dirname(root), 'files'), rooms = { [a]: new FakeRoom(), [b]: new FakeRoom() }, all = Object.values(rooms);
  mkdirSync(share, { recursive: true, mode: 0o700 });
  // The link or the credential of a request says which room it is for.
  const isFor = (room, url, { headers, body }) => (String(url).endsWith('/exchange') ? room.unused(`/${JSON.parse(body).token}`) : room.accepts(String(headers.authorization).replace('Bearer ', '')));
  const service = { origin: all[0].origin, fetchFn: (url, init) => (all.find(room => isFor(room, url, init)) ?? all[0]).fetchFn(url, init) };
  const launch = async () => {
    const plugin = start(t, root, service, { env: { AC_COWORK_SHARE_DIR: share }, ...options });
    await until(() => plugin.lines.some(line => line.startsWith('started')), 'the start');
    return plugin;
  };
  const chats = new Chats(t, await launch(), { provider, root, share });
  // A turn of any agent gives the plugin Paseo's API.
  await chats.endTurn(other);
  const answers = [];
  for (const id of [a, b]) answers.push(await runRooms(root, ['connect', id], `${rooms[id].invite()}\n`));
  const post = (id, text) => rooms[id].post('postMessage', text, { author: id === a ? fakeAuthor('person-a', 'Robin') : fakeAuthor('person-b', 'Kim') });
  const reload = async () => {
    await chats.plugin.cleanup();
    chats.plugin = await launch();
    await chats.endTurn(other);
  };
  const listed = id => { const file = path.join(root, 'handover', `${connection(root, id).connection_id}.json`); return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')).messages.length : 0; };
  const arrived = (id, message) => until(() => readRecord(root, id, connection(root, id).connection_id).staged.some(event => event.resource.id === message), 'the message');
  return { root, share, rooms, chats, answers, post, reload, listed, arrived };
}
const commandIn = ({ error }) => /:\n((?:ELECTRON_RUN_AS_NODE=1 )?'.+)$/s.exec(error.message)[1];

const checks = {
  'both chats are connected, each to its own room': async (t, provider) => {
    const { root, rooms, chats, answers } = await twoChats(t, provider);
    assert.deepEqual(answers.map(({ code, stderr }) => [code, stderr]), [[0, ''], [0, '']]);
    assert.deepEqual(Object.keys(saved(root).agents).sort(), [a, b]);
    assert.notEqual(connection(root, a).connection_id, connection(root, b).connection_id);
    for (const id of [a, b]) {
      assert.ok(chats.agent(id).mcpServers['paseo-rooms'], 'it has the room tools');
      assert.equal(JSON.parse(readFileSync(chats.agent(id).mcpServers['paseo-rooms'].args.at(-1), 'utf8')).provider, provider);
      assert.equal((await chats.call(id, 'ac_message', { text: `from ${id}` })).sent, true);
      assert.deepEqual(rooms[id].posted.map(({ text }) => text), [`from ${id}`]);
    }
  },

  'a message wakes only the chat of its room': async (t, provider) => {
    const { chats, post } = await twoChats(t, provider);
    post(a, 'for a');
    await chats.woken(a);
    await quiet();
    assert.deepEqual([chats.wakes(a).length, chats.wakes(b).length], [1, 0]);
    assert.match(chats.wakes(a)[0], /1 new message from "Robin"/);
    post(b, 'for b');
    await chats.woken(b);
    await quiet();
    assert.deepEqual([chats.wakes(a).length, chats.wakes(b).length], [1, 1]);
    assert.match(chats.wakes(b)[0], /1 new message from "Kim"/);
    assert.ok(!chats.accepted.some(({ text }) => /for [ab]/.test(text)), 'a wake never says what was written');
  },

  // While a command runs in the background of an Antigravity agent, its turn stays open: README, "Agents in Antigravity".
  // Claude Code and Codex are only busy here. For the plugin both are the same: a turn that has not ended.
  'a wake waits for the end of a long turn and interrupts nothing, and the other chat gets its own at once': async (t, provider) => {
    const { chats, post } = await twoChats(t, provider);
    await chats.startTurn(a);
    chats.chat(a);
    post(a, 'for a');
    post(b, 'for b');
    await Promise.all([chats.woken(a), chats.woken(b)]);
    assert.equal(chats.agent(a).queue.length, 1, 'it stands in the queue');
    assert.deepEqual(await chats.read(b), ['for b']);
    await chats.endTurn(b);
    await quiet();
    assert.deepEqual([chats.agent(a).queue.length, chats.agent(a).status], [1, 'running']);
    assert.deepEqual([chats.interrupted, chats.accepted.filter(({ behavior }) => behavior !== 'queue')], [[], []]);
    await chats.endTurn(a);
    assert.deepEqual([chats.agent(a).queue.length, chats.agent(a).status], [0, 'running'], 'now it has its turn');
    assert.deepEqual(await chats.read(a), ['for a']);
  },

  'each chat reads its own messages, and its completed turn proves them': async (t, provider) => {
    const { chats, post, listed } = await twoChats(t, provider);
    for (const id of [a, b]) for (const number of [1, 2]) post(id, `${number} for ${id}`);
    await Promise.all([chats.woken(a), chats.woken(b)]);
    for (const id of [a, b]) {
      const texts = await until(async () => { const now = await chats.read(id); return now.length > 0 && now; }, 'the messages');
      while (texts.length < 2) texts.push(...await chats.read(id));
      assert.deepEqual(texts, [`1 for ${id}`, `2 for ${id}`]);
    }
    for (const id of [a, b]) { await chats.endTurn(id); await until(() => listed(id) === 0, 'the proof'); }
    await quiet();
    for (const id of [a, b]) assert.deepEqual([await chats.read(id), chats.wakes(id).filter(text => /Reminder/.test(text))], [[], []]);
  },

  'after a turn that was cut off, the message comes again with the mark, to the same chat only': async (t, provider) => {
    const { chats, post, listed } = await twoChats(t, provider);
    for (const id of [a, b]) { post(id, `for ${id}`); await chats.woken(id); assert.deepEqual(await chats.read(id), [`for ${id}`]); }
    await chats.endTurn(b);
    await until(() => listed(b) === 0, 'the proof of the other chat');
    await chats.endTurn(a, 'idle', { outcome: { kind: 'canceled', reason: 'user' } });
    await chats.woken(a, 2);
    assert.match(chats.wakes(a)[1], /Reminder:/);
    assert.deepEqual(await chats.read(a), [`repeat: for ${a}`]);
    await chats.endTurn(a);
    await until(() => listed(a) === 0, 'the proof');
    await quiet();
    assert.deepEqual([await chats.read(a), await chats.read(b)], [[], []]);
    assert.deepEqual([chats.wakes(a).length, chats.wakes(b).length], [2, 1]);
  },

  'the plugin loaded again in the middle of a turn loses nothing, and a read message comes at most again with the mark': async (t, provider) => {
    const { chats, post, reload, listed, arrived } = await twoChats(t, provider);
    post(a, 'read before');
    await chats.woken(a);
    assert.deepEqual(await chats.read(a), ['read before']);
    await arrived(a, post(a, 'not read before'));
    await arrived(b, post(b, 'for b'));
    await chats.woken(b);
    await reload();
    post(a, 'after');
    const texts = [];
    await until(async () => { texts.push(...await chats.read(a)); return texts.includes('after'); }, 'the last message');
    assert.deepEqual(texts.filter(text => !text.startsWith('repeat: ')), ['not read before', 'after']);
    assert.deepEqual(texts.filter(text => text.startsWith('repeat: ')), ['repeat: read before']);
    assert.deepEqual(await chats.read(b), ['for b'], 'the other chat had not read, so without a mark');
    for (const id of [a, b]) { await chats.endTurn(id); await until(() => listed(id) === 0, 'the proof'); }
    await quiet();
    assert.equal(chats.wakes(b).length, 1, 'no second wake');
    assert.deepEqual(chats.interrupted, []);
  },

  'a wake that the model refused comes again after the pause, and the other chat is not affected': async (t, provider) => {
    const pause = 700, { root, chats, post } = await twoChats(t, provider, { wakeOptions: { refusedPausesMs: [pause, 5000], refusedSureMs: 60 } });
    const at = [];
    chats.onSend = async ({ agent }) => { if (agent === a) at.push(Date.now()); };
    post(a, 'for a');
    await chats.woken(a);
    await chats.refuse(a);
    const refusedAt = Date.now();
    await until(() => connection(root, a).refused?.count === 1, 'the pause');
    post(b, 'for b');
    await chats.woken(b);
    assert.equal(chats.wakes(a).length, 1, 'the wake of the other chat came in the pause');
    assert.equal(connection(root, b).refused, undefined);
    assert.deepEqual(await chats.read(b), ['for b']);
    await chats.endTurn(b);
    await chats.woken(a, 2);
    assert.ok(at[1] - refusedAt >= pause - 5, `after ${at[1] - refusedAt} ms`);
    assert.doesNotMatch(chats.wakes(a)[1], /Reminder/, 'the agent was told nothing yet');
    assert.deepEqual(await chats.read(a), ['for a']);
    await chats.endTurn(a);
    await until(() => connection(root, a).refused === undefined, 'the end of the refusal');
  },

  'a pause before a wake holds for the one chat that has it': async (t, provider) => {
    const { root, chats, post } = await twoChats(t, provider);
    assert.equal((await runRooms(root, ['wake-delay', a, '1'])).code, 0);
    assert.deepEqual([connection(root, a).wake_delay, connection(root, b).wake_delay], [1, undefined]);
    const at = {};
    chats.onSend = async ({ agent }) => { at[agent] ??= Date.now(); };
    post(a, 'for a');
    post(b, 'for b');
    const { at: began } = await until(() => connection(root, a).first_waiting, 'the pause');
    await chats.woken(b);
    assert.deepEqual(chats.wakes(a), [], 'the other chat did not wait for it');
    await chats.woken(a);
    assert.ok(at[a] >= began + 1000, `after ${at[a] - began} ms`);
    assert.ok(at[b] < began + 1000);
    assert.deepEqual([await chats.read(a), await chats.read(b)], [['for a'], ['for b']]);
  },

  'each chat sends and saves a file, and the command of the other chat does nothing': async (t, provider) => {
    const { chats, rooms, share } = await twoChats(t, provider), report = path.join(share, 'report.txt'), commands = {}, uploads = () => [a, b].map(id => rooms[id].files.map(({ name }) => name));
    writeFileSync(report, 'report');
    // Both are open, b last. With Antigravity, a now has the texts of b.
    const texts = [await chats.texts(a), await chats.texts(b)].concat(await chats.texts(a));
    for (const text of texts) for (const id of [a, b]) assert.ok(![id, ...chats.agent(id).mcpServers['paseo-rooms'].args].some(part => text.includes(part)), 'no text leads to a chat');
    for (const id of [a, b]) {
      const answer = await chats.call(id, 'ac_send_file', { path: report });
      // Only Codex tells what its agent may read, so only there the call itself sends: README, "Files on disk".
      if (provider === 'codex') assert.equal(answer.isError, undefined, JSON.stringify(answer));
      else {
        assert.equal(answer.error.code, 'path_not_supported');
        assert.deepEqual(rooms[id].files, []);
        commands[id] = { send: commandIn(answer) };
        assert.equal((await chats.shell(id, commands[id].send)).sent, true);
      }
      assert.deepEqual(rooms[id].files.map(({ name, bytes }) => [name, String(bytes)]), [['report.txt', 'report']]);
      const file = `00000000-0000-4000-8000-00000000000${id === a ? 1 : 2}`, target = path.join(share, `saved-${id}.txt`);
      rooms[id].files.push({ id: file, agent: 'person', name: 'plan.txt', mime: 'text/plain', bytes: Buffer.from(`plan for ${id}`) });
      const { save_command } = await chats.call(id, 'ac_files', { open_wire_id: file }), save = save_command.replace('NEW_FILE', `'${target}'`);
      assert.equal((await chats.shell(id, save)).saved, true);
      assert.equal(readFileSync(target, 'utf8'), `plan for ${id}`);
      commands[id] = { send: save_command.replace(/ save .*$/, ` send '${report}'`), ...commands[id], save: save.replace(target, `${target}-2`) };
    }
    const before = uploads();
    for (const [own, foreign] of [[a, b], [b, a]]) {
      for (const command of Object.values(commands[foreign])) {
        const refused = await chats.shell(own, command);
        assert.deepEqual([refused.code, refused.error?.code], [1, 'other_agent']);
      }
      assert.equal(existsSync(path.join(share, `saved-${foreign}.txt-2`)), false);
    }
    assert.deepEqual(uploads(), before);
    // The same commands work in their own chat, so it was the chat that was refused.
    for (const id of [a, b]) assert.deepEqual([(await chats.shell(id, commands[id].send)).sent, (await chats.shell(id, commands[id].save)).saved], [true, true]);
  },

  'a connection moves to a third chat with what is unread, and the other chat keeps its own': async (t, provider) => {
    const { root, rooms, chats, post, arrived } = await twoChats(t, provider), kept = connection(root, b).connection_id;
    // Both have their tools open before the move, as chats at work.
    assert.deepEqual([await chats.read(a), await chats.read(b)], [[], []]);
    await arrived(a, post(a, 'for whoever sits here'));
    await chats.woken(a);
    const { code, stderr } = await runRooms(root, ['move', a, c]);
    assert.deepEqual([code, stderr], [0, '']);
    assert.deepEqual(Object.keys(saved(root).agents).sort(), [b, c]);
    assert.equal((await chats.call(a, 'ac_messages')).isError, true, 'the old chat has no access');
    await chats.woken(c);
    assert.match(chats.wakes(c)[0], /1 new message from "Robin"/);
    assert.deepEqual(await chats.read(c), ['for whoever sits here']);
    assert.equal(connection(root, b).connection_id, kept);
    assert.deepEqual([rooms[a].moves.length, rooms[b].moves.length, chats.wakes(b)], [1, 0, []]);
    post(b, 'for b');
    await chats.woken(b);
    assert.deepEqual(await chats.read(b), ['for b']);
    assert.equal(chats.wakes(c).length, 1);
  },

  'an archived chat is left alone until it is opened, and the other chat goes on': async (t, provider) => {
    const { root, rooms, chats, post } = await twoChats(t, provider);
    await chats.archive(a);
    await until(() => connection(root, a).state === 'paused', 'the pause');
    assert.equal(connection(root, a).reason, 'agent_archived');
    await until(() => leases(root, [a])[a] === undefined, 'the end of its seat');
    const polls = () => rooms[a].requests.filter(({ route }) => route === '/events').length, before = polls();
    post(a, 'for a');
    post(b, 'for b');
    await chats.woken(b);
    assert.deepEqual(await chats.read(b), ['for b']);
    await quiet();
    assert.deepEqual([polls(), chats.wakes(a), chats.agent(a).status], [before, [], 'closed'], 'no poll, no wake, still archived');
    assert.equal(connection(root, b).state, 'active');
    await chats.open(a);
    await chats.woken(a);
    assert.equal(connection(root, a).state, 'active');
    assert.deepEqual(await chats.read(a), ['for a']);
    assert.equal(chats.wakes(b).length, 1);
  },
};

for (const provider of providers) {
  // They mostly wait, and each has its own rooms, storage and Paseo, so some run side by side.
  describe(provider, { concurrency: 4 }, () => {
    for (const [name, check] of Object.entries(checks)) test(name, t => check(t, provider));
  });
}
