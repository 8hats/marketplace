// A program may keep the texts of the room tools in one place for all its chats, as Antigravity does. Then a chat reads
// the texts of the chat that was opened last. So the texts name no agent, and a command of another agent does nothing.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs, { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { test } from 'node:test';
import { FakeRoom } from '../test-support/fake-room.mjs';
import { shimSettings, start } from '../test-support/plugin.mjs';
import { ShimClient } from '../test-support/shim.mjs';
import { saveSeat, scratch, shimSource, stopBeforeRemoval, until } from '../test-support/storage.mjs';

const providers = ['antigravity', 'claude', 'opencode', 'codex'];
const quoted = text => `'${text.replaceAll("'", "'\\''")}'`;

/** One service with a room for each agent. The invitation or the credential of a request says which room it is for. */
function twoRooms() {
  const rooms = { 'agent-a': new FakeRoom(), 'agent-b': new FakeRoom() }, all = Object.values(rooms);
  const fetchFn = (url, init) => (all.find(room => room.accepts(String(init.headers.authorization ?? '').replace('Bearer ', ''))) ?? all[0]).fetchFn(url, init);
  return { rooms, service: { origin: all[0].origin, fetchFn } };
}

/** Two agents of one storage, each with an open shim and its own room, and a file for each to send and to save. */
async function twoAgents(t, provider = 'antigravity') {
  const root = scratch(t), work = path.dirname(root), share = path.join(work, 'share'), { rooms, service } = twoRooms();
  for (const [agentId, room] of Object.entries(rooms)) await saveSeat({ root, room, agentId });
  mkdirSync(share, { mode: 0o700 });
  const launch = () => start(t, root, service, { env: { AC_COWORK_SHARE_DIR: share } }), plugin = launch(), agents = {};
  const report = path.join(share, 'report.txt');
  writeFileSync(report, 'report');
  for (const [agentId, room] of Object.entries(rooms)) {
    const settings = await shimSettings(plugin, agentId, { provider }), shim = new ShimClient(settings);
    stopBeforeRemoval(t, () => shim.close());
    const { instructions } = await shim.open();
    await until(() => room.requests.some(request => request.waitMs > 0), `the seat of ${agentId}`);
    const id = `00000000-0000-4000-8000-00000000000${agentId === 'agent-a' ? 1 : 2}`;
    room.files.push({ id, agent: 'person', name: 'plan.txt', mime: 'text/plain', bytes: Buffer.from(`plan of ${agentId}`) });
    agents[agentId] = { agentId, room, settings, shim, instructions, tools: await shim.tools(), file: id };
  }
  return { root, work, report, plugin, launch, a: agents['agent-a'], b: agents['agent-b'] };
}
/** Runs a command line as the shell of an agent does. `agentId` is what Paseo puts there. */
const shell = (line, cwd, agentId) => new Promise(resolve => {
  execFile('/bin/sh', ['-c', line], { cwd, env: agentId === undefined ? {} : { PASEO_AGENT_ID: agentId } }, (error, stdout, stderr) => resolve({ code: error ? error.code : 0, stdout, stderr, ...JSON.parse(stdout || '{}') }));
});
const commandOf = ({ settings }, ...args) => [settings.command, ...settings.args, ...args].map(quoted).join(' ');
const commandIn = ({ error }) => /:\n((?:ELECTRON_RUN_AS_NODE=1 )?'.+)$/s.exec(error.message)[1];
/** The files that agents uploaded. */
const uploaded = ({ room }) => room.files.filter(file => file.agent !== 'person').map(file => [file.agent, file.name]);
const uploads = ({ room }) => room.requests.filter(request => request.route === '/files' && request.method === 'POST').length;

test('the command of another agent sends no file, reads none and shows no command', async t => {
  const { work, report, a, b } = await twoAgents(t);
  for (const args of [[report], [path.join(work, 'absent')], []]) {
    const refused = await shell(commandOf(b, 'send', ...args), work, 'agent-a');
    assert.deepEqual([refused.code, refused.error?.code], [1, 'other_agent'], args.join());
    assert.match(refused.error.message, /nothing was sent or saved.*ac_send_file.*ac_files/);
    assert.doesNotMatch(refused.stdout, /grant\.json|shims\/|agent-b/, 'nothing about the other agent');
  }
  assert.deepEqual([uploads(a), uploads(b)], [0, 0]);
});

test('the command of another agent saves no file', async t => {
  const { work, a, b } = await twoAgents(t), before = readdirSync(work).sort(), asked = () => [a, b].map(({ room }) => room.requests.filter(request => request.route.startsWith('/files/')).length);
  for (const file of [a.file, b.file]) {
    const refused = await shell(commandOf(b, 'save', file, path.join(work, 'saved.txt')), work, 'agent-a');
    assert.deepEqual([refused.code, refused.error?.code], [1, 'other_agent']);
  }
  assert.deepEqual(readdirSync(work).sort(), before);
  assert.deepEqual(asked(), [0, 0], 'the room is not even asked');
});

test('the own command goes on working, and so does one in a shell that names no agent', async t => {
  const { work, report, a, b } = await twoAgents(t);
  for (const [index, agentId] of ['agent-a', undefined, ''].entries()) {
    const target = path.join(work, `saved-${index}.txt`);
    assert.equal((await shell(commandOf(a, 'send', report), work, agentId)).sent, true, String(agentId));
    assert.equal((await shell(commandOf(a, 'save', a.file, target), work, agentId)).saved, true, String(agentId));
    assert.equal(readFileSync(target, 'utf8'), 'plan of agent-a');
  }
  assert.deepEqual([uploaded(a), uploaded(b)], [Array(3).fill(['agent-a', 'report.txt']), []]);
});

test('the texts that an app may keep are the same for every agent and every provider, and hold no command of an agent', async t => {
  const texts = [];
  for (const provider of providers) {
    const { root, a, b } = await twoAgents(t, provider);
    for (const { instructions, tools, settings } of [a, b]) {
      const text = JSON.stringify({ instructions, tools });
      for (const part of ['grant.json', settings.args[0], settings.args[1], path.join(root, 'shims')]) assert.ok(!text.includes(part), `${provider}: ${part}`);
      // Each storage of this test has its own share folder.
      texts.push(text.replaceAll(path.dirname(root), ''));
    }
  }
  assert.equal(new Set(texts).size, 1);
});

test('every agent gets its own command from the answer to its own call, and that call sends nothing', async t => {
  for (const provider of providers) {
    await t.test(provider, async t => {
      const { work, report, a, b } = await twoAgents(t, provider);
      for (const own of [a, b]) {
        const asked = own.room.requests.filter(request => request.waitMs === undefined).length;
        const answer = await own.shim.call('ac_send_file', { path: report });
        assert.equal(answer.error.code, 'path_not_supported');
        assert.equal(own.room.requests.filter(request => request.waitMs === undefined).length, asked, 'the room is not asked');
        assert.equal(uploads(own), 0);
        assert.equal((await shell(commandIn(answer), work, own.agentId)).sent, true);
        const target = `saved-${own.agentId}.txt`, { save_command } = await own.shim.call('ac_files', { open_wire_id: own.file });
        assert.equal((await shell(save_command.replace('NEW_FILE', target), work, own.agentId)).saved, true);
        assert.equal(readFileSync(path.join(work, target), 'utf8'), `plan of ${own.agentId}`);
      }
      assert.deepEqual([uploaded(a), uploaded(b)], [[['agent-a', 'report.txt']], [['agent-b', 'report.txt']]]);
    });
  }
});

test('a file of the history is saved with the command from the answer about the history', async t => {
  const { work, a } = await twoAgents(t);
  for (const more of [{}, { order: 'newest' }]) {
    const { save_command } = await a.shim.call('ac_read', { kind: 'history', ...more }), target = `saved-${more.order}.txt`;
    assert.equal((await shell(save_command.replace('WIRE_ID', a.file).replace('NEW_FILE', target), work, 'agent-a')).saved, true);
    assert.equal(readFileSync(path.join(work, target), 'utf8'), 'plan of agent-a');
  }
});

test('an answer of ac_files has the own command also when no file is new, and with it an older file is saved', async t => {
  const { work, a, b } = await twoAgents(t);
  for (const own of [a, b]) {
    const answer = await own.shim.call('ac_files'), target = `saved-${own.agentId}.txt`;
    assert.deepEqual(answer.incoming, []);
    assert.equal((await shell(answer.save_command.replace('WIRE_ID', own.file).replace('NEW_FILE', target), work, own.agentId)).saved, true);
    assert.equal(readFileSync(path.join(work, target), 'utf8'), `plan of ${own.agentId}`);
  }
  assert.match(a.tools.find(tool => tool.name === 'ac_files').description, /older file.*ac_read with kind "history".*id/, 'where the id of such a file is');
});

/**
 * Two agents that still have commands from before an update without guards. `update` starts the plugin of now, with
 * `faults` in the place of functions of node:fs while it starts.
 */
async function beforeUpdate(t) {
  const agents = await twoAgents(t), { plugin, launch, a, b } = agents, directory = path.dirname(a.settings.args[0]);
  // The program of 0.7.0 does not compare the agents. This stands for it: it sends for whomever the grant names.
  const source = `${shimSource.replaceAll('PASEO_AGENT_ID', 'NOT_COMPARED')}// Earlier version\n`;
  const old = path.join(directory, `shim-${createHash('sha256').update(source).digest('hex')}.mjs`);
  writeFileSync(old, source, { mode: 0o600 });
  await plugin.cleanup();
  for (const { room } of [a, b]) room.requests.length = 0;
  const update = async (faults = {}) => {
    const restore = () => { t.mock.restoreAll(); syncBuiltinESMExports(); };
    t.after(restore);
    for (const [name, fault] of Object.entries(faults)) t.mock.method(fs, name, fault(fs[name]));
    syncBuiltinESMExports();
    let started;
    try { started = launch(); } finally { restore(); }
    for (const { room } of [a, b]) await until(() => room.requests.some(request => request.waitMs > 0), 'the seat');
    return started;
  };
  const earlier = agent => ({ settings: { ...agent.settings, args: [old, agent.settings.args[1]] } });
  return { ...agents, directory, source, old, update, earlier };
}
const failing = (code, fails) => original => (...args) => { if (fails(...args)) throw Object.assign(new Error(code), { code }); return original(...args); };

test('after an update without guards, a command from before it runs the current program: the own one works, another agent’s does nothing', async t => {
  const { work, report, a, b, directory, old, update, earlier } = await beforeUpdate(t), outside = path.join(directory, 'shim-other.mjs');
  writeFileSync(outside, 'other');
  await update();
  assert.equal((await shell(commandOf(earlier(b), 'send', report), work, 'agent-a')).error?.code, 'other_agent');
  assert.equal((await shell(commandOf(earlier(a), 'send', report), work, 'agent-a')).sent, true);
  assert.deepEqual([uploaded(a), uploaded(b)], [[['agent-a', 'report.txt']], []]);
  assert.ok(existsSync(old));
  assert.equal(readFileSync(outside, 'utf8'), 'other', 'only the plugin’s own programs are replaced');
});

test('an old program that cannot be replaced is deleted, so its commands do not run unchecked', async t => {
  const { work, report, a, b, directory, old, update, earlier } = await beforeUpdate(t);
  const plugin = await update({ openSync: failing('ENOSPC', file => String(file).startsWith(`${old}.`)) });
  assert.equal(existsSync(old), false);
  assert.deepEqual(readdirSync(directory).filter(name => name.endsWith('.tmp')), []);
  assert.equal((await shell(commandOf(earlier(b), 'send', report), work, 'agent-a')).code, 1);
  assert.deepEqual([uploads(a), uploads(b)], [0, 0]);
  assert.equal((await shell(commandOf(a, 'send', report), work, 'agent-a')).sent, true, 'the current command works');
  assert.deepEqual(plugin.lines.filter(line => line.includes('old shim')), []);
});

test('an old program that can be neither replaced nor deleted is named in the log and does not stop the plugin', async t => {
  const { work, report, a, source, old, update } = await beforeUpdate(t);
  const plugin = await update({ openSync: failing('ENOSPC', file => String(file).startsWith(`${old}.`)), rmSync: failing('EACCES', file => file === old) });
  assert.equal(readFileSync(old, 'utf8'), source);
  assert.deepEqual(plugin.lines.filter(line => line.includes('old shim')), ['could not renew an old shim code=ENOSPC']);
  assert.equal((await shell(commandOf(a, 'send', report), work, 'agent-a')).sent, true);
});

test('an old program that vanishes during the start is not made anew', async t => {
  const { directory, old, update } = await beforeUpdate(t);
  let listed = 0;
  const plugin = await update({ readdirSync: original => (folder, options) => {
    const entries = original(folder, options);
    if (folder === directory && options?.withFileTypes && entries.some(entry => entry.name === path.basename(old))) { listed += 1; fs.unlinkSync(old); }
    return entries;
  } });
  assert.equal(listed, 1);
  assert.equal(existsSync(old), false);
  assert.deepEqual(plugin.lines.filter(line => line.includes('old shim')), []);
});

test('the start does not read the current program again to replace the old ones', async t => {
  const { a, old, update } = await beforeUpdate(t), [current] = a.settings.args;
  let reads = 0;
  await update({ readFileSync: failing('EIO', file => file === current && (reads += 1) > 1) });
  assert.equal(readFileSync(old, 'utf8'), shimSource);
});
