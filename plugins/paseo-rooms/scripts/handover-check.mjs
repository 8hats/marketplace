// Proves on a real, throwaway Paseo daemon that a message which the agent has read is forgotten only after
// a completed turn shows it, and comes again after a cancelled turn, a lost text or a killed process.
// The agent runs a stand-in provider without a model or a login (`test-support/acp-agent.mjs`). Usage:
//   PASEO_BIN=/path/to/paseo node scripts/handover-check.mjs [evidence.json]
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { ThrowawayDaemon } from '../test-support/daemon.mjs';
import { FakeRoom } from '../test-support/fake-room.mjs';
import { checkRecovery, isReminder, notices } from '../test-support/handover-check.mjs';
import { leases, readRecord, until } from '../test-support/storage.mjs';

const daemon = new ThrowawayDaemon(), { work, root, paseo } = daemon;
const room = new FakeRoom({ pollMs: 200 });
const evidence = { started: new Date().toISOString(), work, steps: [] };
const step = entry => { evidence.steps.push({ at: new Date().toISOString(), ...entry }); console.log(JSON.stringify(evidence.steps.at(-1))); };

const eventsFile = path.join(work, 'events.jsonl');
// The provider may still be appending the last line. Parse only records ending in a newline.
const events = () => (existsSync(eventsFile) ? readFileSync(eventsFile, 'utf8').split('\n').slice(0, -1).filter(Boolean).map(line => JSON.parse(line)) : []);
const of = name => events().filter(item => item.event === name);
const release = name => writeFileSync(path.join(work, `release-${name}`), '');
const pluginLog = () => paseo('plugin', 'logs', 'paseo-rooms');
const started = async () => (await pluginLog().catch(() => '')).split('started, saved seats:').length - 1;
const bindings = path.join(root, 'bindings.json');
const connectionId = () => JSON.parse(readFileSync(bindings, 'utf8')).agents[agentId].connections[0].connection_id;
const listed = () => {
  const file = path.join(root, 'handover', `${connectionId()}.json`);
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')).messages : [];
};
const ids = () => listed().map(item => item.id);
const agent = async () => JSON.parse(await paseo('ls', '--json', '--all')).find(item => item.id === agentId);
const idle = () => until(async () => (await agent())?.status === 'idle', 'the agent to be idle', 30000);
const cleared = what => until(() => ids().length === 0, `the cleared list: ${what}`, 30000);
/** From here on neither the room nor the connector would give the message again. */
const confirmed = id => until(() => room.acknowledged.some(item => item.message === id) && !readRecord(root, agentId, connectionId()).staged.some(event => event.resource.id === id), 'the confirmation', 30000);
/** Longer than the check of an ended turn, for what must not happen. */
const quiet = () => delay(3000);
const short = texts => texts?.map(text => (text?.length > 60 ? `${text.slice(0, 20)}… (${text.length})` : text));

async function rooms(args, link) {
  const child = spawn(process.execPath, [path.join(root, 'runtime', 'rooms.mjs'), ...args], { env: daemon.env }), out = [];
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => out.push(chunk));
  child.stdin.end(link ? `${link}\n` : '');
  const [code] = await once(child, 'close');
  return { code, text: Buffer.concat(out).toString().trim() };
}
/** Starts a turn that reads when `go` is called and then works until `release(name)`. */
async function turn(action, name) {
  await paseo('send', agentId, '--no-wait', `${action} ${name}`);
  await until(() => of('turn started').some(item => item.text === `${action} ${name}`), `the turn "${name}"`, 30000);
  return async () => {
    const before = of('read').length;
    writeFileSync(path.join(work, `read-${name}`), '');
    return until(() => of('read')[before], 'the answer', 30000);
  };
}
/** Posts during a turn, so that the agent reads it in that turn. Its queued wake may start before it can be withdrawn. */
async function arrive(...texts) {
  const posted = texts.map(text => room.post('postMessage', text)), since = room.requests.length;
  await until(() => room.requests.slice(since).some(item => item.route === '/events' && item.after === room.lastSeq), 'the poll', 30000);
  return posted;
}

let agentId;
try {
  evidence.paseo = await daemon.prepare(room, {
    agents: { providers: { 'stand-in': { extends: 'acp', label: 'Stand-in', command: [process.execPath, path.join(daemon.plugin, 'test-support', 'acp-agent.mjs'), work] } } } });
  await paseo('daemon', 'start');
  await paseo('plugin', 'install', daemon.plugin);
  await until(async () => await started() > 0, 'the plugin', 30000);
  release('start');
  ({ agentId } = JSON.parse(await paseo('run', '--provider', 'stand-in', '--no-wait', '--json', 'hold start')));
  await until(() => of('turn finished').length > 0, 'the first turn', 30000);
  await idle();
  const connected = await rooms(['connect', agentId, '--name', 'reader'], room.invite());
  assert.equal(connected.code, 0, connected.text);
  step({ step: 'prepared', paseo: evidence.paseo, port: daemon.port });

  // Completed, while the next turn starts at once: the second message's wake waits in the queue.
  let read = await turn('read', 'normal');
  const [first] = await arrive('first');
  let answer = await read();
  assert.deepEqual([answer.texts, answer.repeats], [['first'], 0]);
  await confirmed(first);
  assert.deepEqual(ids(), [first], 'listed while the turn runs');
  room.post('postMessage', 'second');
  await until(() => JSON.parse(readFileSync(bindings, 'utf8')).agents[agentId].connections[0].announced_seq === room.lastSeq, 'the queued wake', 30000);
  await quiet();
  release('normal');
  await until(() => of('read').length === 2, 'the wake', 30000);
  assert.deepEqual([of('read')[1].texts, of('read')[1].repeats], [['second'], 0]);
  await cleared('two turns in a row');
  await idle();
  step({ step: 'a completed turn, and the next one right after it', read: of('read').map(item => item.texts), listed: 0 });

  // The longest message that the connector sends, and more than one answer holds.
  const long = [1, 2, 3, 4, 5, 6].map(number => `${number} ${'ж'.repeat(7998)}`);
  const before = of('read').length;
  for (const text of long) room.post('postMessage', text);
  await until(() => of('read').slice(before).flatMap(item => item.texts).length >= 6, 'the long messages', 30000);
  await cleared('long messages');
  await idle();
  const answers = of('read').slice(before);
  assert.deepEqual(answers.flatMap(item => item.texts), long);
  assert.ok(answers.every(item => item.repeats === 0));
  step({ step: 'six messages of 8,000 characters', answers: answers.map(item => ({ texts: short(item.texts), remaining: item.remaining })), listed: 0 });

  // The queued notice can still start a turn if withdrawal was too late. Otherwise a reminder does it.
  const recovered = async (what, text, before, more = {}) => {
    const sinceLoss = () => events().slice(before);
    await until(() => sinceLoss().some(item => item.event === 'read'), `the repeated read: ${what}`, 60000);
    await cleared(what);
    await idle();
    await quiet();
    const recovery = checkRecovery(sinceLoss(), text, what);
    assert.deepEqual(ids(), [], `${what}: still clear after quiet time`);
    step({ step: what, ...more, ...recovery, listedAfter: 0 });
  };
  // Without a notice the next turn repeats it.
  const again = async (what, id, text, more = {}) => {
    assert.deepEqual(ids(), [id], `${what}: still listed`);
    read = await turn('read', `after-${what}`);
    answer = await read();
    assert.deepEqual([answer.texts, answer.repeats], [[text], 1], what);
    release(`after-${what}`);
    await cleared(what);
    await idle();
    step({ step: what, ...more, repeated: answer.texts, listedAfter: 0 });
  };
  const lost = async (what, action = 'read') => {
    read = await turn(action, what);
    const [id] = await arrive(`lost: ${what}`);
    assert.deepEqual((await read()).texts, [`lost: ${what}`]);
    await confirmed(id);
    return id;
  };

  let id = await lost('cancelled'), seen = events().length;
  assert.deepEqual(ids(), [id], 'listed while the turn runs');
  await paseo('stop', agentId);
  await recovered('cancelled', 'lost: cancelled', seen);

  await lost('no-text', 'lose');
  seen = events().length;
  release('no-text');
  await recovered('no-text', 'lost: no-text', seen);

  // Killed during the turn. The turn then completes, and the next process sees its end.
  id = await lost('plugin-killed');
  let pid = leases(root, [agentId])[agentId], starts = await started();
  process.kill(pid, 'SIGKILL');
  await until(() => { try { process.kill(pid, 0); return false; } catch { return true; } }, 'the killed plugin');
  assert.deepEqual(ids(), [id], 'the list outlives the process');
  await paseo('plugin', 'reload', 'paseo-rooms');
  await until(async () => await started() > starts, 'the next plugin', 30000);
  release('plugin-killed');
  await cleared('a turn that outlived the plugin');
  await idle();
  step({ step: 'plugin killed during the turn', killed: pid, listedAfterTheTurn: 0 });

  // Killed, and the turn ends while no plugin runs, so nobody sees its end.
  id = await lost('end-not-seen');
  pid = leases(root, [agentId])[agentId];
  process.kill(pid, 'SIGKILL');
  await until(() => { try { process.kill(pid, 0); return false; } catch { return true; } }, 'the killed plugin');
  await paseo('plugin', 'disable', 'paseo-rooms');
  release('end-not-seen');
  await idle();
  starts = await started();
  assert.deepEqual(ids(), [id], 'the list outlives the turn');
  seen = events().length;
  await paseo('plugin', 'enable', 'paseo-rooms');
  await until(async () => await started() > starts, 'the next plugin', 30000);
  await recovered('end-not-seen', 'lost: end-not-seen', seen, { killed: pid });

  // The whole daemon is killed during the turn.
  id = await lost('daemon-killed');
  const supervisor = JSON.parse(readFileSync(path.join(daemon.home, 'paseo.pid'), 'utf8')).pid;
  const family = [supervisor];
  const table = execFileSync('ps', ['-eo', 'pid=,ppid='], { encoding: 'utf8' }).trim().split('\n').map(line => line.trim().split(/\s+/).map(Number));
  for (const parent of family) for (const [child, ppid] of table) if (ppid === parent) family.push(child);
  assert.ok(family.includes(leases(root, [agentId])[agentId]), 'the plugin belongs to this daemon');
  for (const member of family) try { process.kill(member, 'SIGKILL'); } catch { /* Ended with its parent. */ }
  assert.deepEqual(ids(), [id], 'the list outlives the daemon');
  seen = events().length;
  await paseo('daemon', 'start');
  await until(async () => await started() > 0, 'the plugin after the daemon start', 60000);
  await recovered('daemon-killed', 'lost: daemon-killed', seen, { killed: family.length });

  // Gone before it was read: told once, kept, and given when it can be read again.
  const beforeGone = events().length;
  read = await turn('read', 'gone');
  const hidden = room.post('postMessage', 'hidden for a while');
  room.gone.add(hidden);
  await until(() => room.requests.findLast(item => item.route === '/events')?.after === room.lastSeq, 'the poll', 30000);
  answer = await read();
  assert.deepEqual(answer.texts, [null]);
  release('gone');
  await idle();
  await quiet();
  assert.equal(notices(events().slice(beforeGone)).length, 0, 'no notice for what nobody can read');
  assert.deepEqual(listed().map(item => [item.id, item.unavailable]), [[hidden, 'not_found']]);
  const { text: status } = await rooms(['status', agentId]);
  assert.match(status, /content not received: 1/);
  room.gone.delete(hidden);
  await again('gone', hidden, 'hidden for a while', { status });

  evidence.log = (await pluginLog()).split('\n');
  evidence.reminderSeen = events().some(isReminder);
  evidence.result = 'pass';
} catch (error) {
  evidence.result = 'fail';
  evidence.error = String(error?.stack ?? error);
  evidence.events = events();
  evidence.reminderSeen = evidence.events.some(isReminder);
  try { evidence.listed = listed(); } catch { /* Not connected yet. */ }
  evidence.log = await pluginLog().catch(() => null);
  process.exitCode = 1;
} finally {
  evidence.cleanup = await daemon.remove();
  room.close();
  evidence.finished = new Date().toISOString();
  if (process.argv[2]) writeFileSync(process.argv[2], `${JSON.stringify(evidence, null, 2)}\n`);
  console.log(JSON.stringify({ result: evidence.result, reminderSeen: evidence.reminderSeen, error: evidence.error, cleanup: evidence.cleanup }, null, 2));
}
