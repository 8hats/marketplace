import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { FakeRoom } from '../test-support/fake-room.mjs';
import { allPoll, FakePaseo, runRooms, setup, shimSettings, start } from '../test-support/plugin.mjs';
import { loseAnswer, ShimClient } from '../test-support/shim.mjs';
import { readRecord, scratch, stopBeforeRemoval, until } from '../test-support/storage.mjs';

const origin = 'https://app.agentscoworking.com';

function hideNode(t) {
  const original = fs.lstatSync;
  const paths = new Set([process.execPath, '/usr/bin/node', '/usr/local/bin/node']);
  const stat = t.mock.method(fs, 'lstatSync', (file, options) => paths.has(file) ? undefined : original(file, options));
  return () => stat.mock.restore();
}

test('without an interpreter a saved message waits for tools, then wakes closed and idle agents after repair', async t => {
  const { root, room, ids } = await setup(t, { origin, cabinetStorage: true });
  const repair = hideNode(t);
  const first = start(t, root, room, { cabinet: true });
  const paseo = new FakePaseo(first, { 'agent-a': { status: 'closed' }, 'agent-b': {}, 'agent-c': {}, other: {} });
  await allPoll(room, ['agent-a', 'agent-b']);
  await paseo.endTurn('other');
  const message = room.post('postMessage', 'waiting for tools');
  const agents = ['agent-a', 'agent-b'];
  await until(() => agents.every(id => readRecord(root, id, ids[id]).staged.some(event => event.resource.id === message)), 'saved message');
  await delay(200);
  assert.deepEqual(paseo.sends, []);
  const bindings = JSON.parse(fs.readFileSync(root + '/bindings.json', 'utf8'));
  for (const id of agents) assert.equal(bindings.agents[id].connections[0].announced_seq, 0);
  await first.cleanup();
  repair();
  paseo.plugin = start(t, root, room, { cabinet: true });
  await allPoll(room, agents);
  await paseo.endTurn('other');
  await until(() => agents.every(id => paseo.accepted.some(item => item.agent === id)), 'wake after repair');
  for (const id of agents) assert.equal(paseo.accepted.filter(item => item.agent === id).length, 1);
});

test('without an interpreter an open shim sends no file, says what to repair, and sends it after the repair', async t => {
  const { root, room } = await setup(t, { origin, cabinetStorage: true }), agents = ['agent-a', 'agent-b'];
  const file = text => ({ filename: 'x.txt', data_base64: Buffer.from(text).toString('base64') });
  const first = start(t, root, room, { cabinet: true });
  await allPoll(room, agents);
  const settings = await shimSettings(first, 'agent-a'), shim = new ShimClient(settings);
  stopBeforeRemoval(t, () => shim.close());
  await shim.open();
  const before = { name: 'ac_send_file', arguments: file('before') }, sent = await loseAnswer(settings, before, { shim: path.basename(settings.args[0]) });
  assert.equal(sent.error, undefined);
  await first.cleanup();
  const repair = hideNode(t), since = Date.now(), second = start(t, root, room, { cabinet: true });
  await allPoll(room, agents, since);
  room.requests.length = 0;
  const { error } = await shim.call('ac_send_file', file('example'));
  assert.equal(error?.code, 'launcher_unavailable');
  const { result } = await loseAnswer({ args: [root + '/runtime/owner.json'] }, { op: 'rooms', command: 'status' });
  assert.match(result.launcher_error, /^node_not_found/);
  assert.ok(error.message.includes(result.launcher_error), error.message);
  assert.match(error.message, /^The file was not sent.* reload the plugin, and then send the file again\. Do not have this agent opened again before that/);
  assert.equal(await shimSettings(second, 'agent-a'), undefined, 'opened again, the agent has no room tools');
  assert.equal((await loseAnswer(settings, { name: 'ac_send_file', arguments: file('example') }, { shim: null })).error?.code, 'launcher_unavailable');
  assert.deepEqual(await loseAnswer(settings, before), sent, 'a file that was sent before is not refused');
  assert.equal(room.requests.some(item => item.route === '/files'), false);
  assert.equal(room.files.length, 1);
  assert.equal((await shim.call('ac_message', { text: 'Still sent' })).sent, true);
  await second.cleanup();
  repair();
  start(t, root, room, { cabinet: true });
  assert.equal((await shim.call('ac_send_file', file('example'))).isError, undefined);
  assert.equal(room.files.length, 2);
});

test('an interpreter that becomes unsafe while the plugin runs is reported once, in the log and in status, until it is repaired', async t => {
  const { root, room } = await setup(t, { origin, cabinetStorage: true }), agents = ['agent-a', 'agent-b'];
  const plugin = start(t, root, room, { cabinet: true });
  const paseo = new FakePaseo(plugin, { 'agent-a': { status: 'closed' }, 'agent-b': {}, 'agent-c': {}, other: {} });
  const owner = { args: [root + '/runtime/owner.json'] };
  const reason = async () => (await loseAnswer(owner, { op: 'rooms', command: 'status' })).result.launcher_error;
  const reports = () => plugin.lines.filter(line => line.startsWith('wakes wait'));
  await allPoll(room, agents);
  await paseo.endTurn('other');
  // In this test the CLI cannot be identified, which status says from the start.
  const before = await reason();
  const repair = hideNode(t);
  room.post('postMessage', 'while the interpreter is unsafe');
  await until(() => reports().length > 0, 'a line in the log');
  room.post('postMessage', 'another one');
  await delay(200);
  assert.equal(reports().length, 1, 'one line for all agents and messages');
  assert.ok(reports()[0].includes(process.execPath), 'the line names the program');
  assert.match(await reason(), /^unsafe_runtime/);
  assert.ok((await reason()).includes(process.execPath), 'status names the program');
  assert.deepEqual(paseo.sends, []);
  repair();
  assert.equal(await reason(), before);
  assert.equal(plugin.lines.filter(line => line.startsWith('wakes go on')).length, 1);
  await until(() => agents.every(id => paseo.accepted.some(item => item.agent === id)), 'wakes after the repair, without a restart or a new message');
});

test('connect refuses before exchanging a one-use invitation until the launcher is repaired', async t => {
  const root = scratch(t, true), room = new FakeRoom({ origin }), invite = room.invite();
  const repair = hideNode(t);
  const first = start(t, root, room, { cabinet: true });
  const paseo = new FakePaseo(first, { agent: {}, other: {} });
  const ready = async () => {
    await until(() => paseo.plugin.lines.some(line => line.startsWith('started')), 'plugin start');
    await paseo.endTurn('other');
  };
  const connect = () => runRooms(root, ['connect', 'agent'], invite + '\n');
  await ready();
  const refusal = await connect();
  assert.equal(refusal.code, 1);
  assert.match(refusal.stderr, /node_not_found/);
  assert.match(refusal.stderr, /not used/i);
  assert.equal(room.requests.length, 0);
  assert.deepEqual(paseo.reloaded, []);
  await first.cleanup();
  repair();
  paseo.plugin = start(t, root, room, { cabinet: true });
  await ready();
  assert.equal((await connect()).code, 0);
  assert.ok(paseo.agent('agent').mcpServers['paseo-rooms']);
});

test('a CLI folder that becomes unsafe before the first hook is named with its repair, in the log and in status, until it is repaired', async t => {
  const { root, room } = await setup(t, { origin, cabinetStorage: true }), agents = ['agent-a', 'agent-b'];
  const modules = '/usr/lib/node_modules/@getpaseo', folder = modules + '/cli', original = fs.lstatSync, lstat = { mode: 0o755 };
  const argv = process.argv[1];
  process.argv[1] = modules + '/server/dist/server/server/plugins/plugin-process.js';
  t.after(() => { process.argv[1] = argv; });
  // A made-up installation. After the repair the plugin may start its CLI, and that knows only the home folder of this test.
  t.mock.method(fs, 'lstatSync', (file, options) => {
    if (file !== modules && !String(file).startsWith(modules + '/')) return original(file, options);
    if (['.git', 'HEAD', 'objects', 'refs'].includes(path.basename(file))) return undefined;
    const isFile = file === process.argv[1] || file === folder + '/bin/paseo';
    return { uid: 0, gid: 0, mode: file === folder ? lstat.mode : 0o755, isFile: () => isFile, isDirectory: () => !isFile };
  });
  const plugin = start(t, root, room, { cabinet: true });
  const reason = async () => (await loseAnswer({ args: [root + '/runtime/owner.json'] }, { op: 'rooms', command: 'status' })).result.launcher_error;
  const reports = text => plugin.lines.filter(line => line.includes(text));
  await allPoll(room, agents);
  assert.equal(await reason(), undefined);
  lstat.mode = 0o775;
  room.post('postMessage', 'while the folder is unsafe');
  await until(() => reports('Shared write access').length > 0, 'a line in the log');
  room.post('postMessage', 'another one');
  await delay(200);
  assert.equal(reports('Shared write access').length, 1, 'one line for all agents and messages');
  for (const text of [reports('Shared write access')[0], await reason()]) {
    assert.ok(text.includes(`${folder}: Shared write access`), text);
    assert.ok(text.includes(`chmod g-w -- '${folder}'`), text);
  }
  assert.match(await reason(), /not woken .* until this is repaired\. No reload is needed\.$/);
  const { stdout } = await runRooms(root, ['status']);
  assert.ok(stdout.includes(`chmod g-w -- '${folder}'`), stdout);
  lstat.mode = 0o755;
  assert.equal(await reason(), undefined);
  assert.equal(reports('wakes through the Paseo CLI go on').length, 1);
  // With Paseo's API the CLI is not needed any more, so its folder is no reason.
  lstat.mode = 0o775;
  const paseo = new FakePaseo(plugin, { 'agent-a': { status: 'closed' }, 'agent-b': {}, 'agent-c': {}, other: {} });
  await paseo.endTurn('other');
  await until(() => agents.every(id => paseo.accepted.some(item => item.agent === id)), 'wakes through the API');
  assert.equal(await reason(), undefined);
});

test('status tells no waiting agent to be opened while the launcher is broken, and its repair gives them their tools', async t => {
  const root = scratch(t, true), room = new FakeRoom({ origin }), plugin = start(t, root, room, { cabinet: true });
  const paseo = new FakePaseo(plugin, { closed: { status: 'closed' }, busy: { status: 'running' }, failing: {}, other: {} });
  await until(() => plugin.lines.some(line => line.startsWith('started')), 'plugin start');
  await paseo.endTurn('other');
  const { ref } = paseo.api.agents;
  let fails = true;
  paseo.api.agents.ref = name => ({ ...ref(name), ...(name === 'failing' && fails && { reload: async () => { throw new Error('refused'); } }) });
  const status = async () => (await runRooms(root, ['status'])).stdout;
  for (const [agent, text] of [['closed', /when Paseo next opens it/], ['busy', /when the turn ends/], ['failing', /run "paseo agent reload failing"/]]) {
    const { stdout, stderr } = await runRooms(root, ['connect', agent], room.invite() + '\n');
    assert.match(stdout, text, stderr);
  }
  const repair = hideNode(t);
  const broken = await status();
  assert.equal(broken.match(/cannot start now, so opening it again does not help/g)?.length, 3, broken);
  assert.doesNotMatch(broken, /when the turn ends|paseo agent reload/);
  assert.match(broken, /unsafe_runtime/);
  fails = false;
  // A reload now would end the session and give no tools.
  await paseo.endTurn('busy');
  await paseo.endTurn('failing');
  await delay(100);
  assert.deepEqual(paseo.reloaded, []);
  assert.equal((await status()).match(/cannot start now/g)?.length, 3);
  repair();
  assert.doesNotMatch(await status(), /cannot start now/);
  await until(() => ['busy', 'failing'].every(id => paseo.agent(id).mcpServers['paseo-rooms']), 'tools after the repair, without another turn');
  assert.equal(paseo.agent('closed').status, 'closed', 'a closed agent stays closed');
});

test('a file named by its path is not sent on to a shell command that does not help without a safe interpreter', async t => {
  const { root, room } = await setup(t, { origin, cabinetStorage: true });
  const first = start(t, root, room, { cabinet: true });
  await allPoll(room, ['agent-a']);
  const settings = await shimSettings(first, 'agent-a'), shim = new ShimClient(settings);
  stopBeforeRemoval(t, () => shim.close());
  await shim.open();
  const send = async () => (await shim.call('ac_send_file', { path: '/tmp/x.txt' })).error;
  assert.match((await send()).message, /Run the command at the end of this answer in your shell.*The command:\n/s);
  const repair = hideNode(t), unsafe = await send();
  assert.equal(unsafe.code, 'path_not_supported');
  assert.doesNotMatch(unsafe.message, /Run the command|The command:/);
  assert.ok(unsafe.message.includes(process.execPath + ': Not found.'), unsafe.message);
  assert.match(unsafe.message, /Ask the owner to repair this.* pass data_base64 and filename/);
  assert.equal((await shim.call('ac_send_file', { filename: 'x.txt', data_base64: 'eA==' })).isError, undefined, 'the way that it names works');
  await first.cleanup();
  const since = Date.now();
  start(t, root, room, { cabinet: true });
  await allPoll(room, ['agent-a'], since);
  const started = await send();
  assert.doesNotMatch(started.message, /Run the command|The command:|data_base64/);
  assert.match(started.message, /reload the plugin, and then send the file again\. Do not have this agent opened again/);
  repair();
});

test('a closed agent that is opened while the launcher is unsafe gets its room tools and its message after the repair', async t => {
  const root = scratch(t, true), room = new FakeRoom({ origin }), plugin = start(t, root, room, { cabinet: true });
  const paseo = new FakePaseo(plugin, { agent: { status: 'closed' }, other: {} });
  await until(() => plugin.lines.some(line => line.startsWith('started')), 'plugin start');
  await paseo.endTurn('other');
  const { stdout, stderr } = await runRooms(root, ['connect', 'agent'], room.invite() + '\n');
  assert.match(stdout, /when Paseo next opens it/, stderr);
  // Between the fault and its repair only this opening looks at the launcher: no status, no message and no turn.
  const repair = hideNode(t);
  await paseo.open('agent');
  repair();
  assert.equal(paseo.agent('agent').mcpServers['paseo-rooms'], undefined);
  assert.equal(plugin.lines.filter(line => line.startsWith('wakes wait')).length, 1, 'the log names the fault');
  room.post('postMessage', 'after the repair');
  await until(() => paseo.accepted.some(item => item.agent === 'agent'), 'a wake without a reload by the owner');
  assert.ok(paseo.agent('agent').mcpServers['paseo-rooms'], 'woken with its room tools');
  assert.deepEqual(paseo.reloaded, ['agent']);
  assert.equal(paseo.accepted.length, 1);
});

test('an outdated shim names the repair before it lets the agent be opened again, and never advises another way that is refused', async t => {
  const { root, room } = await setup(t, { origin, cabinetStorage: true }), first = start(t, root, room, { cabinet: true });
  await allPoll(room, ['agent-a']);
  const settings = await shimSettings(first, 'agent-a'), [shimFile, grant] = settings.args;
  const source = fs.readFileSync(shimFile, 'utf8') + '// Earlier version\n';
  const old = path.join(path.dirname(shimFile), `shim-${createHash('sha256').update(source).digest('hex')}.mjs`);
  fs.writeFileSync(old, source, { mode: 0o600 });
  const shim = new ShimClient({ ...settings, args: [old, grant] });
  stopBeforeRemoval(t, () => shim.close());
  await shim.open();
  await first.cleanup();
  const since = Date.now(), second = start(t, root, room, { cabinet: true });
  await allPoll(room, ['agent-a'], since);
  const data = { filename: 'x.txt', data_base64: 'eA==' };
  const byPath = async () => (await shim.call('ac_send_file', { path: '/tmp/x.txt' })).error, asData = async () => (await shim.call('ac_send_file', data)).error;
  const repair = hideNode(t), unsafe = [await byPath(), await asData()];
  assert.deepEqual(unsafe.map(error => error?.code), ['path_not_supported', 'launcher_unavailable']);
  for (const { message } of unsafe) {
    assert.ok(message.includes(process.execPath + ': Not found.'), message);
    assert.match(message, /Ask the owner to repair this.* Do not have this agent opened again before that/);
    assert.doesNotMatch(message, /data_base64|Run the command|The command:|reload the plugin/);
  }
  assert.equal(await shimSettings(second, 'agent-a'), undefined, 'opened now, the agent has no room tools');
  assert.equal((await shim.call('ac_message', { text: 'Still sent' })).sent, true);
  repair();
  const safe = [await byPath(), await asData()];
  assert.deepEqual(safe.map(error => error?.code), ['path_not_supported', 'outdated_shim']);
  for (const { message } of safe) {
    assert.match(message, /Open the agent again/);
    assert.doesNotMatch(message, /data_base64|Run the command|The command:/);
  }
  assert.equal(room.files.length, 0);
  const current = new ShimClient(await shimSettings(second, 'agent-a'));
  stopBeforeRemoval(t, () => current.close());
  await current.open();
  assert.equal((await current.call('ac_send_file', data)).isError, undefined, 'the way that it names works');
});
