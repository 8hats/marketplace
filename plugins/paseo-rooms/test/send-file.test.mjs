import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import fs, { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { test } from 'node:test';
import { fakeCodex } from '../test-support/codex.mjs';
import { allPoll, setup, shimSettings, start } from '../test-support/plugin.mjs';
import { ShimClient } from '../test-support/shim.mjs';
import { stopBeforeRemoval } from '../test-support/storage.mjs';

const MiB = 1024 * 1024;

/**
 * An open shim, started by a stand-in for Codex, and a folder that the agent's sandbox allows beside
 * one that it forbids.
 */
async function running(t, { provider = 'codex', env, ...options } = {}) {
  const { root, room } = await setup(t), plugin = start(t, root, room);
  const work = path.dirname(root), allowed = path.join(work, 'allowed'), forbidden = path.join(work, 'forbidden');
  for (const directory of [allowed, forbidden]) mkdirSync(directory);
  const secret = path.join(forbidden, 'secret.txt'), report = path.join(allowed, 'report.txt');
  writeFileSync(secret, 'secret');
  writeFileSync(report, 'report');
  const codex = fakeCodex(work, allowed, options), settings = await shimSettings(plugin, 'agent-a', { provider });
  const shim = new ShimClient({ ...settings, ...codex.start(settings) }, env);
  stopBeforeRemoval(t, () => shim.close());
  const opened = await shim.open();
  await allPoll(room, ['agent-a']);
  const send = (args, meta = codex.meta) => shim.call('ac_send_file', args, meta);
  return { root, room, plugin, settings, shim, opened, work, allowed, secret, report, codex, send };
}

/** Records every path that this process, which runs the plugin, opens or reads from now on. */
function watchOpens(t) {
  const opened = [];
  for (const [api, names] of [[fs, ['open', 'openSync', 'readFile', 'readFileSync', 'createReadStream']], [fs.promises, ['open', 'readFile']]]) {
    for (const name of names) {
      const original = api[name];
      t.mock.method(api, name, function (file, ...rest) { opened.push(String(file)); return original.call(this, file, ...rest); });
    }
  }
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  return opened;
}

test('a path that the sandbox of the agent forbids fails, and the plugin never opens it', async t => {
  const { room, shim, secret, report, codex, send } = await running(t);
  const opened = watchOpens(t);
  const answer = await send({ path: secret });
  assert.equal(answer.isError, true);
  assert.equal(answer.error.code, 'file_not_readable');
  assert.equal(room.files.length, 0);
  assert.equal(codex.calls().length, 1);
  // The file that is allowed arrives, also without the plugin opening it.
  assert.equal((await send({ path: report })).isError, undefined);
  assert.deepEqual(room.files.map(({ agent, name, bytes }) => [agent, name, String(bytes)]), [['agent-a', 'report.txt', 'report']]);
  assert.equal((await shim.call('ac_message', { text: 'x' })).sent, true);
  assert.ok(opened.length > 0, 'the watch works');
  assert.deepEqual(opened.filter(file => [secret, report].includes(file)), []);
});

test('the shim asks the provider for its sandbox, and refuses a path when it gets none', async t => {
  const { room, shim, opened, report, codex } = await running(t);
  assert.deepEqual(opened.capabilities.experimental, { 'codex/sandbox-state-meta': {} });
  const { 'codex/sandbox-state-meta': state, 'codex/sandbox-launcher': launcher } = codex.meta;
  for (const meta of [undefined, null, {}, { 'codex/sandbox-state-meta': state }, { 'codex/sandbox-launcher': launcher }, { 'codex/sandbox-state-meta': state, 'codex/sandbox-launcher': { codexExecutable: 'codex' } }]) {
    assert.equal((await shim.call('ac_send_file', { path: report }, meta)).error.code, 'path_not_supported');
  }
  assert.equal(codex.calls().length, 0);
  assert.equal(room.files.length, 0);
});

test('a sandbox that does not start means no file, not a read without it', async t => {
  const { room, report, codex, send } = await running(t, { broken: true });
  assert.equal((await send({ path: report })).error.code, 'sandbox_unavailable');
  assert.equal(codex.calls().length, 1);
  assert.equal(room.files.length, 0);
});

test('only the program that started the shim is run as the sandbox', async t => {
  const { room, work, report, codex, send } = await running(t);
  const script = path.join(work, 'script'), ran = path.join(work, 'ran'), link = path.join(work, 'link');
  writeFileSync(script, `#!/bin/sh\ntouch '${ran}'\n`, { mode: 0o700 });
  const through = codexExecutable => send({ path: report }, { ...codex.meta, 'codex/sandbox-launcher': { codexExecutable } });
  for (const executable of [script, process.execPath, '/nonexistent/codex']) assert.equal((await through(executable)).error.code, 'sandbox_unavailable', executable);
  assert.ok(!existsSync(ran));
  assert.equal(codex.calls().length, 0);
  assert.equal(room.files.length, 0);
  // Another name of the same program is the same program.
  symlinkSync(codex.executable, link);
  assert.equal((await through(link)).isError, undefined);
});

test('a sandbox is believed only for an agent that the plugin knows to run on Codex', async t => {
  for (const provider of ['claude', 'codex-like', undefined]) {
    await t.test(String(provider), async t => {
      // Not `undefined` here, which would mean the default.
      const { room, report, codex, send } = await running(t, { provider: provider ?? null });
      assert.equal((await send({ path: report })).error.code, 'path_not_supported');
      assert.equal(codex.calls().length, 0);
      assert.equal(room.files.length, 0);
    });
  }
});

test('the provider of an agent is recorded anew when it changes, with the same token and settings', async t => {
  const { root, room } = await setup(t), plugin = start(t, root, room);
  const open = async provider => { const settings = await shimSettings(plugin, 'agent-a', { provider }); return { settings, grant: JSON.parse(readFileSync(settings.args.at(-1), 'utf8')) }; };
  const codex = await open('codex'), claude = await open('claude');
  assert.deepEqual([codex.grant.provider, claude.grant.provider], ['codex', 'claude']);
  assert.equal(claude.grant.token, codex.grant.token);
  assert.deepEqual(claude.settings, codex.settings);
});

test('the sandbox gets only PATH from the environment of the shim, and what Electron needs', async t => {
  const { report, codex, send } = await running(t, { env: { PATH: '/usr/bin:/bin', SECRET_TOKEN: 'x', HOME: '/nonexistent' } });
  assert.equal((await send({ path: report })).isError, undefined);
  assert.deepEqual(codex.calls()[0].env, { PATH: '/usr/bin:/bin' });
  await t.test('in Electron', async t => {
    const { report, codex, send } = await running(t, { env: { PATH: '/usr/bin:/bin', SECRET_TOKEN: 'x', ELECTRON_RUN_AS_NODE: '1' } });
    assert.equal((await send({ path: report })).isError, undefined);
    assert.deepEqual(codex.calls()[0].env, { PATH: '/usr/bin:/bin', ELECTRON_RUN_AS_NODE: '1' });
  });
});

test('the name, the type and the bytes arrive as they are', async t => {
  const { room, allowed, send } = await running(t);
  const file = path.join(allowed, '--odd "nämé".bin'), bytes = randomBytes(2 * MiB), empty = path.join(allowed, 'empty');
  writeFileSync(file, bytes);
  writeFileSync(empty, '');
  for (const args of [{ path: file }, { path: file, filename: 'other.png', mime: 'image/png' }, { path: empty }]) assert.equal((await send(args)).isError, undefined);
  assert.deepEqual(room.files.map(({ name, mime }) => [name, mime]), [['--odd "nämé".bin', 'application/octet-stream'], ['other.png', 'image/png'], ['empty', 'application/octet-stream']]);
  assert.ok(room.files[0].bytes.equals(bytes));
  assert.equal(room.files[2].bytes.length, 0);
});

test('what is not a file of at most 2 MiB with a full path is refused with a reason', async t => {
  const { room, allowed, report, codex, send } = await running(t);
  const large = path.join(allowed, 'large'), pipe = path.join(allowed, 'pipe');
  writeFileSync(large, Buffer.alloc(2 * MiB + 1));
  execFileSync('mkfifo', [pipe]);
  assert.equal((await send({ path: large })).error.code, 'file_too_large');
  for (const file of [allowed, pipe]) assert.equal((await send({ path: file })).error.code, 'not_a_file');
  const absent = await send({ path: path.join(allowed, 'absent') });
  assert.equal(absent.error.code, 'file_not_readable');
  assert.match(absent.error.message, /ENOENT/);
  const before = codex.calls().length;
  for (const value of ['report.txt', '', 7, null, `${report}\0`]) assert.equal((await send({ path: value })).error.code, 'invalid_path');
  assert.equal((await send({ path: report, data_base64: 'eA==' })).error.code, 'invalid_request');
  assert.equal(codex.calls().length, before);
  assert.equal(room.files.length, 0);
});

test('bytes given by the agent still pass without a sandbox', async t => {
  const { room, send } = await running(t);
  assert.equal((await send({ data_base64: 'eA==', filename: 'x.txt' }, null)).isError, undefined);
  assert.deepEqual(room.files.map(({ name, bytes }) => [name, String(bytes)]), [['x.txt', 'x']]);
});

// The command that an agent runs in its own shell.

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
/** Runs a command line as an agent's shell does. The plugin is in this process, so this must not block it. */
const shell = (line, cwd) => new Promise(resolve => {
  execFile('/bin/sh', ['-c', line], { cwd, env: {} }, (error, stdout, stderr) => resolve({ code: error ? error.code : 0, stderr, ...JSON.parse(stdout || '{}') }));
});
/** Runs the shim with arguments of the agent. */
const act = ({ settings, work }, ...args) => shell([settings.command, ...settings.args, ...args].map(text => `'${text.replaceAll("'", "'\\''")}'`).join(' '), work);
const commandIn = text => /: ((?:ELECTRON_RUN_AS_NODE=1 )?'.+?) \. If you have no shell/s.exec(text)[1];

test('for every provider, the refusal of a path holds the command that sends the file, and the answer about the file the one that saves it', async t => {
  for (const provider of ['claude', 'antigravity', 'opencode', 'codex']) {
    await t.test(provider, async t => {
      const { room, shim, allowed, work } = await running(t, { provider });
      const file = path.join(allowed, `it's "nämé" $HOME\n.bin`), bytes = randomBytes(2 * MiB);
      writeFileSync(file, bytes);
      // Without the sandbox state, also Codex is a provider that tells nothing.
      const refused = await shim.call('ac_send_file', { path: file, mime: "it's/x" });
      assert.equal(refused.error.code, 'path_not_supported');
      assert.equal(room.files.length, 0);
      const sent = await shell(commandIn(refused.error.message), work);
      assert.deepEqual([sent.code, sent.sent, sent.size, sent.sha256, sent.stderr], [0, true, bytes.length, sha256(bytes), '']);
      assert.deepEqual(room.files.map(({ agent, name, mime }) => [agent, name, mime]), [['agent-a', path.basename(file), "it's/x"]]);
      assert.ok(room.files[0].bytes.equals(bytes));

      const answer = await shim.call('ac_files', { open_wire_id: room.files[0].id });
      assert.equal(Object.keys(answer)[0], 'save_command', 'before the content, which a provider may cut');
      assert.ok(Buffer.from(answer.data_base64, 'base64').equals(bytes), 'an agent without a shell still gets the content');
      const saved = await shell(answer.save_command.replace('NEW_FILE', 'saved.bin'), work);
      assert.deepEqual([saved.code, saved.saved, saved.path, saved.sha256, saved.filename], [0, true, path.join(work, 'saved.bin'), sha256(bytes), path.basename(file)]);
      assert.ok(readFileSync(path.join(work, 'saved.bin')).equals(bytes));
    });
  }
});

test('an agent learns the commands before it needs them, and they name no secret', async t => {
  const { room, shim, opened, settings } = await running(t, { provider: 'claude' });
  const tools = await shim.tools(), describe = name => tools.find(tool => tool.name === name).description;
  for (const text of [opened.instructions, describe('ac_send_file')]) assert.match(text, /grant\.json' send FILE/);
  for (const text of [opened.instructions, describe('ac_files')]) assert.match(text, /grant\.json' save WIRE_ID NEW_FILE/);
  // Codex shows its model no more than this of the instructions, and Claude Code changes angle brackets.
  for (const word of ['ac_messages', 'read the description of ac_send_file or ac_files.', 'read ac_conversation_structure first.']) assert.ok(opened.instructions.slice(0, 240).includes(word), word);
  assert.doesNotMatch(opened.instructions, /[<>]/);
  assert.doesNotMatch(describe('ac_message'), /grant/);
  assert.doesNotMatch(JSON.stringify([opened, tools]), new RegExp(JSON.parse(readFileSync(settings.args.at(-1), 'utf8')).token));
  // A list of files has the command too, but not an empty one.
  assert.equal((await shim.call('ac_files')).save_command, undefined);
  room.post('postFile', 'report.pdf', { resource: 'attachment' });
  await allPoll(room, ['agent-a']);
  assert.match((await shim.call('ac_files')).save_command, /save WIRE_ID NEW_FILE$/);
  // A relative path is no reason to try again with a full one.
  assert.match(commandIn((await shim.call('ac_send_file', { path: 'report.txt' })).error.message), /send 'report\.txt'$/);
});

test('in the desktop app the command runs Electron as Node', async t => {
  const { settings, work } = await running(t, { provider: 'claude' }), preload = path.join(work, 'electron.cjs');
  writeFileSync(preload, "Object.defineProperty(process, 'versions', { value: { ...process.versions, electron: '1' } });");
  const answer = await shell(`'${settings.command}' --require '${preload}' ${settings.args.map(text => `'${text}'`).join(' ')} send`, work);
  assert.match(answer.error.message, /^Usage: ELECTRON_RUN_AS_NODE=1 '/);
});

test('a command whose line does not arrive sends nothing twice', async t => {
  const context = await running(t, { provider: 'claude' }), { room, settings, report } = context;
  const lost = spawn(settings.command, [...settings.args, 'send', report], { stdio: ['ignore', 'pipe', 'pipe'] });
  lost.stdout.destroy();
  assert.deepEqual(await once(lost, 'close'), [1, null]);
  assert.equal(room.files.length, 1);
  const again = await act(context, 'send', report);
  assert.equal(again.sent, true);
  assert.match(again.answer.saved_answer, /did not reach you/);
  assert.equal(room.files.length, 1);
  // That line arrived, so the next one is a new call.
  assert.equal((await act(context, 'send', report)).answer.saved_answer, undefined);
  assert.equal(room.files.length, 2);
});

test('an empty file and one of exactly 2 MiB arrive whole', async t => {
  const context = await running(t, { provider: 'claude' }), { room, allowed, work } = context;
  for (const size of [0, 2 * MiB]) {
    const file = path.join(allowed, `size-${size}`), target = path.join(work, `saved-${size}`), bytes = randomBytes(size);
    writeFileSync(file, bytes);
    assert.equal((await act(context, 'send', file)).size, size);
    assert.equal((await act(context, 'save', room.files.at(-1).id, target)).sha256, sha256(bytes));
    assert.ok(readFileSync(target).equals(bytes));
  }
});

test('the command reads the file itself: the plugin opens no path, and what the agent may not read is not sent', async t => {
  const context = await running(t, { provider: 'claude' }), { room, work, report, secret } = context, link = path.join(work, 'link'), opened = watchOpens(t);
  chmodSync(secret, 0);
  symlinkSync(secret, link);
  for (const file of [secret, link]) {
    const refused = await act(context, 'send', file);
    assert.deepEqual([refused.code, refused.error.code], [1, 'file_not_readable']);
    assert.match(refused.error.message, /EACCES.*Nothing was sent/);
  }
  assert.equal(room.files.length, 0);
  assert.equal((await act(context, 'send', report)).sent, true);
  const target = path.join(work, 'saved');
  assert.equal((await act(context, 'save', room.files[0].id, target)).saved, true);
  assert.ok(opened.length > 0, 'the watch works');
  assert.deepEqual(opened.filter(file => [secret, link, report, target].includes(file)), []);
});

test('an agent whose sandbox closes the way to the plugin is told at once what to do instead', async t => {
  for (const [provider, instead] of [['claude', /call ac_send_file with data_base64/], ['codex', /Call ac_send_file with the full path/]]) {
    await t.test(provider, async t => {
      const context = await running(t, { provider }), { root, room, work, report } = context, socket = path.join(root, 'plugin.sock');
      // The system answers here as it does for a sandbox: the socket is there, but not for this program.
      chmodSync(socket, 0);
      const since = Date.now(), sent = await act(context, 'send', report), saved = await act(context, 'save', 'x', 'new');
      assert.ok(Date.now() - since < 20000, 'it does not wait for the plugin, which takes 30 seconds');
      for (const answer of [sent, saved]) {
        assert.deepEqual([answer.code, answer.error.code], [1, 'sandbox_blocks_plugin']);
        assert.match(answer.error.message, /nothing was sent or saved.*tell the owner/);
      }
      assert.match(sent.error.message, instead);
      assert.match(saved.error.message, /ac_files and open_wire_id/);
      assert.equal(room.files.length, 0);
      assert.ok(!existsSync(path.join(work, 'new')));
      chmodSync(socket, 0o600);
      const grant = context.settings.args.at(-1);
      chmodSync(grant, 0);
      assert.match((await act(context, 'send', report)).error.message, /If you are Codex, call ac_send_file with the full path of the file\. If that is refused and the file is small, call ac_send_file with data_base64/);
      chmodSync(grant, 0o600);
      renameSync(grant, path.join(work, 'grant'));
      assert.equal((await act(context, 'send', report)).error.code, 'unknown_agent');
      writeFileSync(grant, '{}');
      assert.match((await act(context, 'send', report)).error.message, /\(damaged\)/);
    });
  }
});

test('the command refuses what is not a file of at most 2 MiB, and wrong arguments', async t => {
  const context = await running(t, { provider: 'claude' }), { room, allowed, report } = context;
  const large = path.join(allowed, 'large'), pipe = path.join(allowed, 'pipe');
  writeFileSync(large, Buffer.alloc(2 * MiB + 1));
  execFileSync('mkfifo', [pipe]);
  for (const [code, ...args] of [
    ['file_too_large', 'send', large], ['not_a_file', 'send', allowed], ['not_a_file', 'send', pipe], ['file_not_readable', 'send', path.join(allowed, 'absent')],
    ['usage', 'send'], ['usage', 'send', report, 'no json'], ['usage', 'send', report, 'null'], ['usage', 'send', report, '{}', 'more'], ['usage', 'save', 'x'], ['usage', 'toString', 'x'],
    ['invalid_request', 'send', report, '{"path":"/etc/hostname"}'], ['invalid_request', 'send', report, '{"data_base64":"eA=="}'],
  ]) assert.deepEqual(await act(context, ...args).then(answer => [answer.code, answer.error.code]), [1, code], args.join(' '));
  assert.equal(room.files.length, 0);
  // What the room tools refuse arrives as it is.
  assert.equal((await act(context, 'send', report, '{"unknown":1}')).ok, false);
  assert.equal(room.files.length, 0);
});

test('saving replaces no file, follows no link and leaves nothing behind when it fails', async t => {
  const context = await running(t, { provider: 'claude' }), { room, work, report } = context, own = path.join(work, 'own'), link = path.join(work, 'link'), absent = path.join(work, 'absent');
  assert.equal((await act(context, 'send', report)).sent, true);
  const [{ id }] = room.files, closed = path.join(work, 'closed');
  writeFileSync(own, 'mine');
  symlinkSync(absent, link);
  mkdirSync(closed, { mode: 0o500 });
  const before = readdirSync(work).sort();
  for (const [file, code] of [[own, 'file_exists'], [link, 'file_exists'], [path.join(absent, 'x'), 'file_not_written'], [path.join(closed, 'x'), 'file_not_written']]) {
    assert.equal((await act(context, 'save', id, file)).error.code, code, file);
  }
  assert.equal((await act(context, 'save', '00000000-0000-4000-8000-000000000000', path.join(work, 'x'))).error.code, 'not_found');
  assert.equal(readFileSync(own, 'utf8'), 'mine');
  assert.deepEqual(readdirSync(work).sort(), before);
});

test('a file that cannot be written whole never gets its name', async t => {
  const context = await running(t, { provider: 'claude' }), { room, work, settings, report } = context, target = path.join(work, 'target');
  assert.equal((await act(context, 'send', report)).sent, true);
  const save = script => {
    const preload = path.join(work, 'fault.cjs');
    writeFileSync(preload, `const fs = require('node:fs'), { writeFileSync, linkSync } = fs; ${script} require('node:module').syncBuiltinESMExports();`);
    return shell(`'${settings.command}' --require '${preload}' ${settings.args.map(text => `'${text}'`).join(' ')} save ${room.files[0].id} '${target}'`, work);
  };
  const half = "writeFileSync(file, bytes.subarray(0, 3), options);";
  const full = await save(`fs.writeFileSync = (file, bytes, options) => { ${half} throw Object.assign(new Error('full'), { code: 'ENOSPC' }); };`);
  assert.equal(full.error.code, 'file_not_written');
  assert.deepEqual(readdirSync(work).filter(name => name === 'target' || name.endsWith('.part')), []);
  await save(`fs.writeFileSync = (file, bytes, options) => { ${half} process.kill(process.pid, 'SIGKILL'); };`);
  assert.equal(existsSync(target), false, 'killed in the middle');
  // Also on a file system without links, and there too it replaces nothing.
  const unlinked = "fs.linkSync = () => { throw Object.assign(new Error('no links'), { code: 'EPERM' }); };";
  assert.equal((await save(unlinked)).saved, true);
  assert.equal(readFileSync(target, 'utf8'), 'report');
  assert.equal((await save(unlinked)).error.code, 'file_exists');
});

test('the command waits for a plugin that restarts', async t => {
  const context = await running(t, { provider: 'claude' }), { root, room, plugin, report } = context;
  await plugin.cleanup();
  const sending = act(context, 'send', report);
  await new Promise(resolve => setTimeout(resolve, 300));
  start(t, root, room);
  assert.equal((await sending).sent, true);
  assert.equal(room.files.length, 1);
});
