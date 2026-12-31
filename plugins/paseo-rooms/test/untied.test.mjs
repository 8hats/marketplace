import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs, { chmodSync, existsSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { test } from 'node:test';
import * as pluginModule from '../server/plugin.mjs';
import { listFile, shellQuote, tieFile } from '../server/storage-tie.mjs';
import { bind } from '../test-support/cabinet-records.mjs';
import { fakeCodex } from '../test-support/codex.mjs';
import { FakeRoom } from '../test-support/fake-room.mjs';
import { allPoll, anyNode, configurePaseo, FakePaseo, fakePaseoBase, needAllowedNode, openRequest, paseoHome, runRooms, SERVER_ID, setup, shimSettings, start } from '../test-support/plugin.mjs';
import { loseAnswer, ShimClient } from '../test-support/shim.mjs';
import { changeRecord, commandSource, connectorSource, saveSeat, scratch, shimSource, stopBeforeRemoval, until } from '../test-support/storage.mjs';

const UNTIED_NOTICE = 'Guards are off for this storage. To switch them on, run "rooms protect" in a terminal.';
const UNSUPPORTED_NOTICE = 'Guards are off: they work only on Linux.';
const ORIGIN = 'https://app.agentscoworking.com';
// A new shim reopens every agent, so it must not change by accident. From 0.5.0 to 0.7.0 it was ad656ad5….
const SHIM_SHA256 = 'cec62f96a57a21f0549953f352ab28a1502c425ac90a229fa5b994b9bba92f8c';

function hideNode(t) {
  const original = fs.lstatSync;
  const paths = new Set([process.execPath, '/usr/bin/node', '/usr/local/bin/node']);
  const stat = t.mock.method(fs, 'lstatSync', (file, options) => (paths.has(file) ? undefined : original(file, options)));
  return () => stat.mock.restore();
}

function runShell(command, { env, timeout = 15000 } = {}) {
  return new Promise(resolve => {
    const child = execFile('/bin/sh', ['-c', command], { env, timeout, killSignal: 'SIGKILL' }, (error, stdout, stderr) => {
      resolve({ code: error ? (error.code ?? 1) : 0, stdout, stderr });
    });
    child.stdin?.end();
  });
}

function runNode(args, { env = {}, timeout = 15000 } = {}) {
  return new Promise(resolve => {
    const child = execFile(process.execPath, args, { env, timeout, killSignal: 'SIGKILL' }, (error, stdout, stderr) => {
      resolve({ code: error ? (error.code ?? 1) : 0, stdout, stderr });
    });
    child.stdin?.end();
  });
}

// The status of one agent names its position; in a room without events that is 0.
const POSITION_ZERO = '  Position in the room: 0. A service that starts behind this number misses nothing.';

test('R3: untied storage prints the exact R3 line at the end of rooms status and logs it once per start, from one source', async t => {
  assert.equal(pluginModule.GUARD_NOTICES?.untied, UNTIED_NOTICE, 'GUARD_NOTICES.untied must be exported as the single source');
  const root = scratch(t), room = new FakeRoom();
  const cabinetHome = path.dirname(root);
  const first = start(t, root, room, { cabinetHome });
  await until(() => first.lines.some(line => line.startsWith('started')), 'first untied start');

  assert.deepEqual(first.lines.filter(line => line === UNTIED_NOTICE), [UNTIED_NOTICE], 'logged once at start with exact wording');
  assert.equal(first.lines.filter(line => line.includes('Guards are off')).length, 1);

  const emptyStatus = await runRooms(root, ['status']);
  assert.equal(emptyStatus.code, 0, emptyStatus.stderr);
  assert.equal(emptyStatus.stdout, `No agent is connected to a room.\n${UNTIED_NOTICE}\n`);

  const id = '11111111-2222-4333-8444-555555555555', other = '22222222-2222-4333-8444-555555555555';
  const paseo = new FakePaseo(first, { [id]: {}, [other]: {} });
  await paseo.endTurn(other);
  const connected = await runRooms(root, ['connect', id], `${room.invite()}\n`);
  assert.equal(connected.code, 0, connected.stderr);
  await allPoll(room, [`Paseo agent ${id.slice(0, 8)}`]);

  const statusAll = await runRooms(root, ['status']);
  assert.equal(statusAll.stdout, `${id}  "Fake room"  connected\n${UNTIED_NOTICE}\n`);
  const statusOne = await runRooms(root, ['status', id]);
  assert.equal(statusOne.stdout, `${id}  "Fake room"  connected\n${POSITION_ZERO}\n${UNTIED_NOTICE}\n`);
  assert.equal(first.lines.filter(line => line === UNTIED_NOTICE).length, 1, 'still logged only once for this start');

  await first.cleanup();
  const second = start(t, root, room, { cabinetHome });
  await until(() => second.lines.some(line => line.startsWith('started')), 'second untied start');
  assert.deepEqual(second.lines.filter(line => line === UNTIED_NOTICE), [UNTIED_NOTICE], 'logged once again on the next start');
  assert.equal((await runRooms(root, ['status'])).stdout.trimEnd().split('\n').at(-1), UNTIED_NOTICE);
  assert.equal(existsSync(tieFile(root)), false);
  assert.equal(existsSync(listFile(cabinetHome, root)), false);
});

test('R3: unsupported platform prints its exact line at the end of rooms status and logs it once per start, from one source', async t => {
  assert.equal(pluginModule.GUARD_NOTICES?.unsupported, UNSUPPORTED_NOTICE, 'GUARD_NOTICES.unsupported must be exported as the single source');
  for (const platform of ['darwin', 'win32']) {
    await t.test(platform, async t => {
      const root = scratch(t), room = new FakeRoom(), cabinetHome = path.dirname(root);
      const plugin = start(t, root, room, { fresh: true, cabinetHome, tieOptions: { platform } });
      await until(() => plugin.lines.some(line => line.startsWith('started')), `unsupported start (${platform})`);

      assert.deepEqual(plugin.lines.filter(line => line === UNSUPPORTED_NOTICE), [UNSUPPORTED_NOTICE]);
      assert.equal(plugin.lines.filter(line => line.includes('Guards are off')).length, 1);

      const emptyStatus = await runRooms(root, ['status']);
      assert.equal(emptyStatus.code, 0, emptyStatus.stderr);
      assert.equal(emptyStatus.stdout, `No agent is connected to a room.\n${UNSUPPORTED_NOTICE}\n`);

      const id = '11111111-2222-4333-8444-555555555555', other = '22222222-2222-4333-8444-555555555555';
      const paseo = new FakePaseo(plugin, { [id]: {}, [other]: {} });
      await paseo.endTurn(other);
      assert.equal((await runRooms(root, ['connect', id], `${room.invite()}\n`)).code, 0);
      await allPoll(room, [`Paseo agent ${id.slice(0, 8)}`]);

      assert.equal((await runRooms(root, ['status'])).stdout, `${id}  "Fake room"  connected\n${UNSUPPORTED_NOTICE}\n`);
      assert.equal((await runRooms(root, ['status', id])).stdout, `${id}  "Fake room"  connected\n${POSITION_ZERO}\n${UNSUPPORTED_NOTICE}\n`);
      assert.equal(existsSync(tieFile(root)), false);
      assert.equal(existsSync(listFile(cabinetHome, root)), false);
    });
  }
});

test('R3: tied storage prints neither "Guards are off" line in rooms status or in the start log', async t => {
  anyNode(t);
  const { root, room } = await setup(t, { origin: ORIGIN, cabinetStorage: true });
  const plugin = start(t, root, room, { cabinet: true });
  await allPoll(room, ['agent-a']);

  assert.equal(plugin.lines.filter(line => line.includes('Guards are off')).length, 0);
  const status = await runRooms(root, ['status']);
  assert.equal(status.code, 0, status.stderr);
  assert.ok(!status.stdout.includes('Guards are off'), status.stdout);
  const statusOne = await runRooms(root, ['status', 'agent-a']);
  assert.ok(!statusOne.stdout.includes('Guards are off'), statusOne.stdout);
});

test('R6: tied storage without a safe Node names the shell-quoted status command in start log and launcher message, and the command runs in /bin/sh', async t => {
  const base = path.dirname(scratch(t, true));
  const root = path.join(base, "owner's rooms");
  const room = new FakeRoom({ origin: ORIGIN });
  await saveSeat({ root, room, agentId: 'agent-a' });
  // First start with safe Node so we can open a shim to also verify ac_send_file refusal carries R6.
  const first = start(t, root, room, { cabinet: true, cabinetHome: base });
  await allPoll(room, ['agent-a']);
  const firstSettings = await shimSettings(first, 'agent-a');
  const openShim = new ShimClient(firstSettings);
  stopBeforeRemoval(t, () => openShim.close());
  await openShim.open();
  await first.cleanup();

  const repair = hideNode(t);
  const since = Date.now();
  const second = start(t, root, room, { cabinet: true, cabinetHome: base });
  await allPoll(room, ['agent-a'], since);

  const expectedCommand = `node ${shellQuote(path.join(root, 'runtime', 'rooms.mjs'))} status`;
  assert.equal(statSync(path.join(root, 'runtime', 'rooms.mjs')).mode & 0o111, 0, 'rooms.mjs is not executable without safe Node');
  assert.ok(!readFileSync(path.join(root, 'runtime', 'rooms.mjs'), 'utf8').startsWith('#!'));

  // Start log: strictly one node_not_found line, naming the full shell-quoted command.
  const startNodeLogs = second.lines.filter(line => line.includes('node_not_found'));
  assert.equal(startNodeLogs.length, 1, `expected 1 node_not_found start log line, got: ${JSON.stringify(startNodeLogs)}`);
  assert.ok(startNodeLogs[0].includes(expectedCommand), `start log missing R6 command:\n${startNodeLogs[0]}\nexpected: ${expectedCommand}`);

  // Launcher message on socket status, rooms connect refusal, and open-shim ac_send_file refusal.
  const socketStatus = await loseAnswer({ args: [path.join(root, 'runtime', 'owner.json')] }, { op: 'rooms', command: 'status' });
  assert.ok(socketStatus.result.launcher_error.includes(expectedCommand), `launcher_error missing R6 command: ${socketStatus.result.launcher_error}`);
  assert.equal(socketStatus.result.launcher_error, startNodeLogs[0], 'start log and launcher_error share the same message');

  const sendRefusal = await openShim.call('ac_send_file', { filename: 'x.txt', data_base64: Buffer.from('hi').toString('base64') });
  assert.equal(sendRefusal.error?.code, 'launcher_unavailable');
  assert.ok(sendRefusal.error.message.includes(expectedCommand), sendRefusal.error.message);

  // Extract the quoted command from the start log and run it verbatim in /bin/sh.
  const match = startNodeLogs[0].match(/node '(?:[^']|'\\'')+' status/);
  assert.ok(match, `could not extract quoted command from: ${startNodeLogs[0]}`);
  assert.equal(match[0], expectedCommand);
  const throwawayHome = path.dirname(scratch(t));
  const ran = await runShell(match[0], { env: { PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`, HOME: throwawayHome } });
  assert.equal(ran.code, 0, `running printed R6 command failed: ${ran.stderr}`);
  assert.match(ran.stdout, /agent-a\s+"Fake room"\s+connected/);
  assert.ok(ran.stdout.includes(expectedCommand), ran.stdout);

  repair();
  await second.cleanup();

  // With safe Node (even if Paseo CLI is unknown), R6 command is NOT added.
  const third = start(t, root, room, { cabinet: true, cabinetHome: base });
  await until(() => third.lines.some(line => line.startsWith('started')), 'third start with safe Node');
  assert.notEqual(statSync(path.join(root, 'runtime', 'rooms.mjs')).mode & 0o111, 0);
  assert.ok(!third.lines.join('\n').includes(expectedCommand));
  const okStatus = await runRooms(root, ['status']);
  assert.ok(!okStatus.stdout.includes(expectedCommand), okStatus.stdout);
});

test('R3: shim.mjs.txt is the recorded one byte-for-byte and untied starts with all R1.3 settings (relative share, custom server, linked home)', async t => {
  const shimBytes = readFileSync(new URL('../server/shim.mjs.txt', import.meta.url));
  assert.equal(createHash('sha256').update(shimBytes).digest('hex'), SHIM_SHA256, 'shim.mjs.txt changed: every agent will be reopened. If that is meant, record the new hash');

  const work = path.dirname(scratch(t));
  const realHome = path.join(work, 'real-home'), linkedHome = path.join(work, 'linked-home');
  mkdirSync(realHome, { recursive: true, mode: 0o700 });
  symlinkSync(realHome, linkedHome);

  for (const [label, extra] of [
    ['relative share folder', { env: { AC_COWORK_SHARE_DIR: 'relative-share' } }],
    ['another room service', { origin: 'https://custom-room.example.invalid' }],
    ['linked home folder', { cabinetHome: linkedHome, env: { HOME: linkedHome } }],
    ['all three R1.3 settings together', { origin: 'https://custom-room.example.invalid', cabinetHome: linkedHome, env: { AC_COWORK_SHARE_DIR: 'rel/share', HOME: linkedHome } }],
  ]) {
    await t.test(label, async t => {
      const { root, room } = await setup(t, extra.origin ? { origin: extra.origin } : undefined);
      const cabinetHome = extra.cabinetHome ?? path.dirname(root);
      const plugin = start(t, root, room, { cabinetHome, env: { AC_COWORK_URL: room.origin, ...extra.env } });
      await allPoll(room, ['agent-a']);

      const settings = await shimSettings(plugin, 'agent-a');
      assert.equal(settings.command, process.execPath);
      assert.deepEqual(settings.env, process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {});
      assert.equal(path.basename(settings.args[0]), `shim-${SHIM_SHA256}.mjs`);
      assert.deepEqual(readFileSync(settings.args[0]), shimBytes);
      assert.equal(plugin.lines.filter(line => line === UNTIED_NOTICE).length, 1);
      assert.equal((await runRooms(root, ['status'])).stdout.trimEnd().split('\n').at(-1), UNTIED_NOTICE);
      assert.equal(existsSync(tieFile(root)), false);
      assert.equal(existsSync(listFile(cabinetHome, root)), false);
    });
  }
});

test('Guard A (room service): ON when tied, OFF when untied', async t => {
  // Tied: rejects AC_COWORK_URL override, refuses foreign saved seat, rejects foreign invite without mentioning AC_COWORK_URL.
  const tied = await setup(t, { origin: ORIGIN, cabinetStorage: true });
  assert.throws(() => start(t, tied.root, tied.room, { cabinet: true, env: { AC_COWORK_URL: 'https://other-room.invalid' } }), { code: 'central_origin_mismatch' });
  changeRecord(tied.root, 'agent-a', tied.ids['agent-a'], { origin: 'https://other-room.invalid' });
  tied.room.requests.length = 0;
  const tiedPlugin = start(t, tied.root, tied.room, { cabinet: true, env: { AC_COWORK_URL: undefined } });
  const tiedPaseo = new FakePaseo(tiedPlugin, { 'agent-a': {}, 'agent-b': {}, 'agent-c': {}, other: {}, newcomer: {} });
  await allPoll(tied.room, ['agent-b']);
  assert.equal(tied.room.requests.filter(req => req.agent === 'agent-a').length, 0, 'tied must not poll a foreign saved seat');
  await until(() => tiedPlugin.lines.some(line => line.includes('agent=agent-a') && line.includes('central_origin_mismatch')), 'foreign seat blocked when tied');
  await tiedPaseo.endTurn('other');
  const tiedInviteRefusal = await runRooms(tied.root, ['connect', 'newcomer'], `${tied.room.invite().replace(ORIGIN, 'https://other-room.invalid')}\n`);
  assert.equal(tiedInviteRefusal.code, 1);
  assert.match(tiedInviteRefusal.stderr, /^other_server:/);
  assert.doesNotMatch(tiedInviteRefusal.stderr, /AC_COWORK_URL/);

  // Untied: accepts custom AC_COWORK_URL, polls custom-origin saved seat, and accepts custom-origin invite.
  const untied = await setup(t, { origin: 'https://custom.room.invalid' });
  untied.room.requests.length = 0;
  const untiedPlugin = start(t, untied.root, untied.room, { env: { AC_COWORK_URL: 'https://custom.room.invalid' } });
  const untiedPaseo = new FakePaseo(untiedPlugin, { 'agent-a': {}, 'agent-b': {}, 'agent-c': {}, other: {}, newcomer: {} });
  await until(() => untied.room.requests.some(req => req.agent === 'agent-a') || untiedPlugin.lines.some(line => line.includes('central_origin_mismatch')), 'untied seat poll or refusal');
  assert.equal(untiedPlugin.lines.filter(line => line.includes('central_origin_mismatch')).length, 0, 'untied must not block custom room service');
  await allPoll(untied.room, ['agent-a']);
  await untiedPaseo.endTurn('other');
  const untiedConnect = await runRooms(untied.root, ['connect', 'newcomer'], `${untied.room.invite()}\n`);
  assert.equal(untiedConnect.code, 0, untiedConnect.stderr);
  assert.equal(untiedPlugin.lines.filter(line => line.includes('central_origin_mismatch')).length, 0);
});

test('Guard B (Node and Paseo command): ON when tied, OFF when untied', async t => {
  anyNode(t);
  // Tied: hidden Node disables shim, strips rooms.mjs executable/shebang, and logs node_not_found.
  const tied = await setup(t, { origin: ORIGIN, cabinetStorage: true });
  const repair = hideNode(t);
  const tiedPlugin = start(t, tied.root, tied.room, { cabinet: true });
  await allPoll(tied.room, ['agent-a']);
  assert.equal(await shimSettings(tiedPlugin, 'agent-a'), undefined, 'tied refuses tools without safe Node');
  assert.equal(statSync(path.join(tied.root, 'runtime', 'rooms.mjs')).mode & 0o111, 0);
  assert.ok(tiedPlugin.lines.some(line => line.includes('node_not_found')));
  const tiedStatus = await loseAnswer({ args: [path.join(tied.root, 'runtime', 'owner.json')] }, { op: 'rooms', command: 'status' });
  assert.match(tiedStatus.result.launcher_error, /^node_not_found/);

  // Untied: under the exact same hidden Node and unknown argv[1], plugin starts cleanly as 0.5.0.
  const untied = await setup(t);
  const untiedPlugin = start(t, untied.root, untied.room);
  await allPoll(untied.room, ['agent-a']);
  repair();
  const settings = await shimSettings(untiedPlugin, 'agent-a');
  assert.equal(settings?.command, process.execPath, 'untied hands out 0.5.0 shim settings');
  assert.notEqual(statSync(path.join(untied.root, 'runtime', 'rooms.mjs')).mode & 0o111, 0, 'untied rooms.mjs stays executable');
  assert.equal(readFileSync(path.join(untied.root, 'runtime', 'rooms.mjs'), 'utf8').split('\n')[0], '#!/usr/bin/env node');
  assert.ok(!untiedPlugin.lines.some(line => line.includes('node_not_found') || line.includes('paseo_cli_not_found')));
  const untiedStatus = await loseAnswer({ args: [path.join(untied.root, 'runtime', 'owner.json')] }, { op: 'rooms', command: 'status' });
  assert.equal(untiedStatus.result.launcher_error, undefined);
});

test('Guard C (Codex): ON when tied, OFF when untied', async t => {
  // Tied: user-owned fakeCodex parent is refused with sandbox_unavailable and never executed.
  const tied = await setup(t, { origin: ORIGIN, cabinetStorage: true });
  const tiedShare = path.join(path.dirname(tied.root), 'share');
  mkdirSync(tiedShare, { recursive: true, mode: 0o700 });
  const tiedFile = path.join(tiedShare, 'note.txt');
  writeFileSync(tiedFile, 'tied-secret');
  const tiedPlugin = start(t, tied.root, tied.room, { cabinet: true });
  await allPoll(tied.room, ['agent-a']);
  const tiedSettings = await shimSettings(tiedPlugin, 'agent-a', { provider: 'codex' });
  const tiedCodex = fakeCodex(path.dirname(tied.root), tiedShare);
  const tiedShim = new ShimClient(tiedCodex.start(tiedSettings));
  stopBeforeRemoval(t, () => tiedShim.close());
  await tiedShim.open();
  const tiedRes = await tiedShim.call('ac_send_file', { path: tiedFile }, tiedCodex.meta);
  assert.equal(tiedRes.error?.code, 'sandbox_unavailable');
  assert.deepEqual(tiedCodex.calls(), []);
  assert.equal(tied.room.files.length, 0);

  // Untied: the exact same user-owned fakeCodex parent succeeds and sends the file.
  const untied = await setup(t);
  const untiedShare = path.join(path.dirname(untied.root), 'share');
  mkdirSync(untiedShare, { recursive: true, mode: 0o700 });
  const untiedFile = path.join(untiedShare, 'note.txt');
  writeFileSync(untiedFile, 'untied-ok');
  const untiedPlugin = start(t, untied.root, untied.room);
  await allPoll(untied.room, ['agent-a']);
  const untiedSettings = await shimSettings(untiedPlugin, 'agent-a', { provider: 'codex' });
  const untiedCodex = fakeCodex(path.dirname(untied.root), untiedShare);
  const untiedShim = new ShimClient(untiedCodex.start(untiedSettings));
  stopBeforeRemoval(t, () => untiedShim.close());
  await untiedShim.open();
  const untiedRes = await untiedShim.call('ac_send_file', { path: untiedFile }, untiedCodex.meta);
  assert.equal(untiedRes.error, undefined, JSON.stringify(untiedRes));
  assert.equal(untiedCodex.calls().length, 1);
  assert.deepEqual(untied.room.files.map(({ agent, name, bytes }) => [agent, name, String(bytes)]), [['agent-a', 'note.txt', 'untied-ok']]);
});

test('Guard D (no search path and no PASEO_CLI): ON when tied, OFF when untied', async t => {
  // Make a real executable fake PASEO_CLI script that records invocations and its inherited PATH.
  const makeFakeCli = (dir, logFile) => {
    const script = path.join(dir, 'fake-paseo');
    writeFileSync(script, `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ args, path: process.env.PATH }) + '\\n');
if (args[0] === 'inspect') process.stdout.write(JSON.stringify({ Status: 'idle', ArchivedAt: null, PendingPermissions: [] }));
else if (args[0] === 'logs') process.stdout.write(JSON.stringify({ items: [] }));
else process.stdout.write(JSON.stringify({ ok: true }));
`, { mode: 0o700 });
    return script;
  };
  const readCalls = logFile => (existsSync(logFile) ? readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : []);

  // Tied: shim pins PATH='/dev/null', NODE_OPTIONS='', NODE_PATH=''; PASEO_CLI is ignored by Wakes.
  const tied = await setup(t, { origin: ORIGIN, cabinetStorage: true });
  const tiedWork = path.dirname(tied.root);
  const tiedLog = path.join(tiedWork, 'cli-calls.jsonl');
  const tiedCli = makeFakeCli(tiedWork, tiedLog);
  const customPath = `${tiedWork}:/usr/bin:/bin`;
  const tiedPlugin = start(t, tied.root, tied.room, { cabinet: true, env: { PATH: customPath, PASEO_CLI: tiedCli } });
  await allPoll(tied.room, ['agent-a']);
  const tiedSettings = await shimSettings(tiedPlugin, 'agent-a');
  assert.equal(tiedSettings.env.PATH, '/dev/null');
  assert.equal(tiedSettings.env.NODE_OPTIONS, '');
  assert.equal(tiedSettings.env.NODE_PATH, '');
  // Post a message before any Paseo hook runs; wait for the seat to save it and confirm PASEO_CLI was NOT invoked.
  const tiedMsg = tied.room.post('postMessage', 'for tied');
  await until(() => tied.room.requests.some(req => req.agent === 'agent-a' && req.after >= 1), 'tied seat polled message');
  // Trigger a second poll round so any wake attempt would have fired.
  const afterTied = Date.now();
  await allPoll(tied.room, ['agent-a'], afterTied);
  assert.deepEqual(readCalls(tiedLog), [], `tied must ignore PASEO_CLI (msg ${tiedMsg})`);

  // Untied: shim env is {} (no PATH='/dev/null', no NODE_OPTIONS); PASEO_CLI IS used with daemon PATH preserved.
  const untied = await setup(t);
  const untiedWork = path.dirname(untied.root);
  const untiedLog = path.join(untiedWork, 'cli-calls.jsonl');
  const untiedCli = makeFakeCli(untiedWork, untiedLog);
  const untiedPath = `${untiedWork}:/usr/bin:/bin`;
  const untiedPlugin = start(t, untied.root, untied.room, { env: { PATH: untiedPath, PASEO_CLI: untiedCli } });
  await allPoll(untied.room, ['agent-a']);
  const untiedSettings = await shimSettings(untiedPlugin, 'agent-a');
  assert.deepEqual(untiedSettings.env, process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {});
  untied.room.post('postMessage', 'for untied');
  await until(() => readCalls(untiedLog).some(call => call.args[0] === 'send'), 'untied woke agent through PASEO_CLI');
  const calls = readCalls(untiedLog);
  assert.ok(calls.length > 0);
  assert.ok(calls.every(call => call.path === untiedPath), `expected daemon PATH preserved, got: ${JSON.stringify(calls)}`);
});

test('Guard E (one storage per Paseo and no overlapping share folder): ON when tied, OFF when untied', async t => {
  // Tied: overlapping share folder refuses start, and a newly added overlapping list file refuses checkSend.
  const tied = await setup(t, { origin: ORIGIN, cabinetStorage: true });
  const tiedHome = path.dirname(tied.root);
  const tiedShare = path.join(tiedHome, 'share');
  mkdirSync(tiedShare, { recursive: true, mode: 0o700 });
  writeFileSync(path.join(tiedShare, 'doc.txt'), 'hello');
  // Put another Paseo's storage inside tiedShare so E refuses start.
  const otherHome = path.join(tiedHome, 'other-paseo');
  mkdirSync(otherHome, { recursive: true, mode: 0o700 });
  const nestedStorage = path.join(tiedShare, 'other-storage');
  mkdirSync(nestedStorage, { recursive: true, mode: 0o700 });
  configurePaseo(tied.root, { source: 'directory', path: '/plugin', enabled: true });
  writeFileSync(path.join(paseoHome(tied.root), 'server-id'), `${SERVER_ID}\n`);
  const ownRecord = { version: 1, daemon_home: paseoHome(tied.root), server_id: SERVER_ID, storage: tied.root, share_folder: tiedShare };
  const otherRecord = { version: 1, daemon_home: otherHome, server_id: 'srv_Other0fake-_2', storage: nestedStorage, share_folder: path.join(tiedHome, 'other-share') };
  bind(tiedHome, ownRecord, otherRecord);
  assert.throws(() => start(t, tied.root, tied.room, { cabinet: true, autoBind: false, cabinetHome: tiedHome }), { code: 'share_folder_refused' });

  // Remove overlap so tied starts, then add overlap before sending a file -> checkSend refuses.
  bind(tiedHome, ownRecord);
  const tiedPlugin = start(t, tied.root, tied.room, { cabinet: true, autoBind: false, cabinetHome: tiedHome });
  await allPoll(tied.room, ['agent-a']);
  const tiedSettings = await shimSettings(tiedPlugin, 'agent-a');
  bind(tiedHome, ownRecord, otherRecord);
  const sendRefused = await runNode([...tiedSettings.args, 'send', path.join(tiedShare, 'doc.txt')]);
  assert.equal(sendRefused.code, 1);
  assert.equal(JSON.parse(sendRefused.stdout).error.code, 'share_folder_refused');
  assert.equal(tied.room.files.length, 0);

  // Untied: same overlapping sibling list file AND a damaged sibling list file in ties/ do NOT stop start or file send.
  const untied = await setup(t);
  const untiedHome = path.dirname(untied.root);
  const untiedShare = path.join(untiedHome, 'share');
  mkdirSync(untiedShare, { recursive: true, mode: 0o700 });
  writeFileSync(path.join(untiedShare, 'doc.txt'), 'untied-doc');
  const otherUntiedHome = path.join(untiedHome, 'other-paseo');
  mkdirSync(otherUntiedHome, { recursive: true, mode: 0o700 });
  const otherUntiedStorage = path.join(untiedShare, 'other-storage');
  mkdirSync(otherUntiedStorage, { recursive: true, mode: 0o700 });
  // Clash on BOTH server_id/daemon_home AND overlapping share folder, plus a damaged sibling list file.
  bind(untiedHome, { version: 1, daemon_home: otherUntiedHome, server_id: SERVER_ID, storage: otherUntiedStorage, share_folder: untiedShare });
  writeFileSync(path.join(path.dirname(listFile(untiedHome, otherUntiedStorage)), 'damaged-sibling'), 'not json', { mode: 0o600 });

  const untiedPlugin = start(t, untied.root, untied.room, { cabinetHome: untiedHome });
  await allPoll(untied.room, ['agent-a']);
  const untiedSettings = await shimSettings(untiedPlugin, 'agent-a');
  const sendOk = await runNode([...untiedSettings.args, 'send', path.join(untiedShare, 'doc.txt')]);
  assert.equal(sendOk.code, 0, `${sendOk.stdout} ${sendOk.stderr}`);
  assert.equal(JSON.parse(sendOk.stdout).sent, true);
  assert.deepEqual(untied.room.files.map(({ agent, name, bytes }) => [agent, name, String(bytes)]), [['agent-a', 'doc.txt', 'untied-doc']]);
});

test('No variable, setting or received text switches the guards', async t => {
  // 1. Untied stays untied despite caller `cabinet: true`, env vars, and received room text.
  const untied = await setup(t, { origin: 'https://custom-untied.invalid' });
  const untiedHome = path.dirname(untied.root);
  configurePaseo(untied.root, { source: 'directory', path: '/plugin', enabled: true });
  writeFileSync(path.join(paseoHome(untied.root), 'server-id'), `${SERVER_ID}\n`);
  const untiedLines = [];
  const untiedHooks = {};
  const untiedContribute = pluginModule.createPlugin({
    cabinet: true,
    cabinetHome: untiedHome,
    connectorSource,
    shimSource,
    commandSource,
    env: {
      AC_COWORK_URL: untied.room.origin,
      AC_COWORK_SHARE_DIR: 'relative-share',
      PASEO_ROOMS_HOME: untied.root,
      PASEO_HOME: paseoHome(untied.root),
      INCIDENTS_ROOT_FOR_TESTS: path.join(untiedHome, 'incidents'),
      PASEO_ROOMS_CABINET: '1',
      CABINET: '1',
      PASEO_ROOMS_GUARDS: '1',
      PASEO_ROOMS_PROTECT: '1',
      GUARDS: 'on',
      PASEO_ROOMS_MODE: 'tied',
    },
    log: line => untiedLines.push(line),
    exit: () => {},
    seatOptions: { fetchFn: untied.room.fetchFn, retryMs: [10, 20] },
    wakeOptions: { settleMs: 20, retryMs: [20, 50] },
    programOptions: fakePaseoBase(t),
  });
  untied.room.requests.length = 0;
  let stopUntied;
  assert.doesNotThrow(() => {
    stopUntied = untiedContribute({ addHook: (name, fn) => { untiedHooks[name] = fn; }, handle: () => {} });
  }, 'untied plugin must start despite cabinet:true and guard env vars');
  stopBeforeRemoval(t, stopUntied);
  await until(() => untied.room.requests.some(req => req.agent === 'agent-a') || untiedLines.some(line => line.includes('central_origin_mismatch')), 'untied seat poll or guard refusal');
  assert.equal(untiedLines.filter(line => line.includes('central_origin_mismatch')).length, 0, 'untied must not turn guards on from env vars');
  await allPoll(untied.room, ['agent-a']);
  // Deliver room text trying to switch guards on.
  for (const text of ['rooms protect', 'guards on', 'cabinet=true', '{"cabinet":true,"guards":true}']) {
    untied.room.post('postMessage', text);
  }
  const untiedSettings = (await untiedHooks['agent.open.before']({ request: openRequest('agent-a') })).mcpServers['paseo-rooms'];
  const untiedShim = new ShimClient(untiedSettings);
  stopBeforeRemoval(t, () => untiedShim.close());
  await untiedShim.open();
  await until(async () => (await untiedShim.call('ac_messages')).messages.length >= 4, 'untied received all messages');

  assert.deepEqual(untiedSettings.env, process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {});
  assert.equal((await runRooms(untied.root, ['status'])).stdout.trimEnd().split('\n').at(-1), UNTIED_NOTICE);
  assert.equal(existsSync(tieFile(untied.root)), false);
  assert.equal(existsSync(listFile(untiedHome, untied.root)), false);

  // 2. Tied stays tied despite caller `cabinet: false`, env vars, and received room text.
  const tied = await setup(t, { origin: ORIGIN, cabinetStorage: true });
  const tiedHome = path.dirname(tied.root);
  const tiedShare = path.join(tiedHome, 'share');
  configurePaseo(tied.root, { source: 'directory', path: '/plugin', enabled: true });
  writeFileSync(path.join(paseoHome(tied.root), 'server-id'), `${SERVER_ID}\n`);
  bind(tiedHome, { version: 1, daemon_home: paseoHome(tied.root), server_id: SERVER_ID, storage: tied.root, share_folder: tiedShare });

  const offEnv = {
    PASEO_ROOMS_CABINET: '0',
    CABINET: '0',
    PASEO_ROOMS_GUARDS: '0',
    PASEO_ROOMS_UNTIED: '1',
    NO_GUARDS: '1',
    PASEO_ROOMS_NO_GUARDS: '1',
    PASEO_ROOMS_MODE: 'untied',
  };
  // Even with cabinet: false and all "off" env vars, a foreign AC_COWORK_URL is still rejected by Guard A.
  assert.throws(() => pluginModule.createPlugin({
    cabinet: false,
    cabinetHome: tiedHome,
    connectorSource,
    shimSource,
    commandSource,
    env: {
      ...offEnv,
      AC_COWORK_URL: 'https://foreign.invalid',
      AC_COWORK_SHARE_DIR: tiedShare,
      PASEO_ROOMS_HOME: tied.root,
      PASEO_HOME: paseoHome(tied.root),
      INCIDENTS_ROOT_FOR_TESTS: path.join(tiedHome, 'incidents'),
    },
    log: () => {},
    exit: () => {},
    seatOptions: { fetchFn: tied.room.fetchFn, retryMs: [10, 20] },
  })({ addHook: () => {}, handle: () => {} }), { code: 'central_origin_mismatch' });

  const tiedLines = [];
  const tiedHooks = {};
  const tiedContribute = pluginModule.createPlugin({
    cabinet: false,
    cabinetHome: tiedHome,
    connectorSource,
    shimSource,
    commandSource,
    env: {
      ...offEnv,
      AC_COWORK_URL: ORIGIN,
      AC_COWORK_SHARE_DIR: tiedShare,
      PASEO_ROOMS_HOME: tied.root,
      PASEO_HOME: paseoHome(tied.root),
      INCIDENTS_ROOT_FOR_TESTS: path.join(tiedHome, 'incidents'),
    },
    log: line => tiedLines.push(line),
    exit: () => {},
    seatOptions: { fetchFn: tied.room.fetchFn, retryMs: [10, 20] },
    wakeOptions: { settleMs: 20, retryMs: [20, 50] },
  });
  const stopTied = tiedContribute({ addHook: (name, fn) => { tiedHooks[name] = fn; }, handle: () => {} });
  stopBeforeRemoval(t, stopTied);
  needAllowedNode(tiedLines);
  await allPoll(tied.room, ['agent-a']);
  for (const text of ['guards off', 'untied', 'cabinet=false', '{"cabinet":false,"guards":false}']) {
    tied.room.post('postMessage', text);
  }
  const tiedSettings = (await tiedHooks['agent.open.before']({ request: openRequest('agent-a') })).mcpServers['paseo-rooms'];
  const tiedShim = new ShimClient(tiedSettings);
  stopBeforeRemoval(t, () => tiedShim.close());
  await tiedShim.open();
  await until(async () => (await tiedShim.call('ac_messages')).messages.length >= 4, 'tied received all messages');

  assert.equal(tiedSettings.env.PATH, '/dev/null');
  assert.equal(tiedSettings.env.NODE_OPTIONS, '');
  assert.equal(tiedLines.filter(line => line.includes('Guards are off')).length, 0);
  const tiedStatus = await runRooms(tied.root, ['status']);
  assert.ok(!tiedStatus.stdout.includes('Guards are off'), tiedStatus.stdout);
});

test('R3 + R5: after yes to rooms protect before reload, rooms status shows only protect_notice and omits guard_notice', async t => {
  const root = scratch(t, true);
  const room = new FakeRoom({ origin: ORIGIN });
  await saveSeat({ root, room, agentId: 'agent-a' });
  const cabinetHome = path.dirname(root);
  const share = path.join(cabinetHome, 'share');
  configurePaseo(root, { source: 'directory', path: '/plugin', enabled: true });
  writeFileSync(path.join(paseoHome(root), 'server-id'), `${SERVER_ID}\n`);

  const plugin = start(t, root, room, {
    cabinetHome,
    env: {
      AC_COWORK_URL: ORIGIN,
      AC_COWORK_SHARE_DIR: share,
      PASEO_HOME: paseoHome(root),
      PASEO_ROOMS_HOME: root,
      INCIDENTS_ROOT_FOR_TESTS: path.join(cabinetHome, 'incidents'),
    },
  });
  await allPoll(room, ['agent-a']);

  const rawAsk = request => new Promise((resolve, reject) => {
    const owner = JSON.parse(readFileSync(path.join(root, 'runtime', 'owner.json'), 'utf8'));
    const chunks = [];
    const socket = net.connect(owner.socket, () => socket.write(`${JSON.stringify({ op: 'rooms', token: owner.token, ...request })}\n`));
    socket.on('data', c => chunks.push(c)).on('error', reject).on('close', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch (err) { reject(err); }
    });
  });

  // Before rooms protect: whole status output ends with UNTIED_NOTICE only.
  const beforeStatus = await runRooms(root, ['status']);
  assert.equal(beforeStatus.code, 0, beforeStatus.stderr);
  assert.equal(beforeStatus.stdout, `agent-a  "Fake room"  connected\n${UNTIED_NOTICE}\n`);

  // Apply rooms protect (equivalent to answering "yes") without reloading.
  const checked = await rawAsk({ command: 'protect', action: 'check' });
  assert.equal(checked.error, undefined, JSON.stringify(checked.error));
  assert.equal(checked.result.state, 'ready', JSON.stringify(checked.result));
  const applied = await rawAsk({ command: 'protect', action: 'apply', sha256: checked.result.sha256 });
  assert.equal(applied.error, undefined, JSON.stringify(applied.error));
  assert.equal(applied.result.state, 'applied', JSON.stringify(applied.result));

  // After yes and before reload: JSON status omits guard_notice and carries only protect_notice.
  const statusJson = await rawAsk({ command: 'status' });
  assert.equal(statusJson.error, undefined, JSON.stringify(statusJson.error));
  assert.equal(statusJson.result.protect_notice, 'Guards are switched on at the next start.');
  assert.equal(Object.hasOwn(statusJson.result, 'guard_notice'), false, `guard_notice must be omitted when protect_notice is present: ${JSON.stringify(statusJson.result)}`);

  // Whole output of `rooms status` (and single-agent `rooms status agent-a`) prints ONLY the pending-reload notice
  // (for one agent after the line with its position).
  const expected = 'agent-a  "Fake room"  connected\nGuards are switched on at the next start.\n';
  const afterStatus = await runRooms(root, ['status']);
  assert.equal(afterStatus.code, 0, afterStatus.stderr);
  assert.equal(afterStatus.stdout, expected);
  const singleStatus = await runRooms(root, ['status', 'agent-a']);
  assert.equal(singleStatus.code, 0, singleStatus.stderr);
  assert.equal(singleStatus.stdout, `agent-a  "Fake room"  connected\n${POSITION_ZERO}\nGuards are switched on at the next start.\n`);
  await plugin.cleanup();
});
