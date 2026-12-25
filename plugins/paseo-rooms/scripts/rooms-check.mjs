// Proves on a real, throwaway Paseo daemon that `rooms connect` lets a busy agent finish its turn and
// then gives it room tools, and that the invitation link is in no log, no file and no process list.
// Then a connection moves to another agent with its unread messages, and its credentials are in no other file.
// The agents run a stand-in provider without a model or a login (`test-support/acp-agent.mjs`). Usage:
//   PASEO_BIN=/path/to/paseo node scripts/rooms-check.mjs [evidence.json]
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { ThrowawayDaemon } from '../test-support/daemon.mjs';
import { FakeRoom } from '../test-support/fake-room.mjs';
import { filesWith } from '../test-support/files-with.mjs';
import { leases, readRecord, until } from '../test-support/storage.mjs';

const daemon = new ThrowawayDaemon(), { work, root, paseo } = daemon;
const room = new FakeRoom({ pollMs: 300 });
const evidence = { started: new Date().toISOString(), work, steps: [] };
const step = entry => { evidence.steps.push({ at: new Date().toISOString(), ...entry }); console.log(JSON.stringify(evidence.steps.at(-1))); };

const eventsFile = path.join(work, 'events.jsonl');
// The provider may still be appending the last line. Parse only records ending in a newline.
const events = () => (existsSync(eventsFile) ? readFileSync(eventsFile, 'utf8').split('\n').slice(0, -1).filter(Boolean).map(line => JSON.parse(line)) : []);
const turn = (name, text) => events().find(item => item.event === name && item.text === text);
const release = name => writeFileSync(path.join(work, `release-${name}`), '');
const statusOf = async id => JSON.parse(await paseo('ls', '--json', '--all')).find(agent => agent.id === id)?.status;
const pluginLog = () => paseo('plugin', 'logs', 'paseo-rooms');

/** Starts an agent with a first prompt and returns its id and its provider session. */
async function startAgent(prompt) {
  const { agentId } = JSON.parse(await paseo('run', '--provider', 'stand-in', '--no-wait', '--json', prompt));
  return { id: agentId, ...await until(() => turn('turn started', prompt), `the turn "${prompt}"`, 30000) };
}

// Every secret that was ever used as a link, and what the watch over /proc saw.
const links = [], seen = { rounds: 0, command: 0, link: [] };
const decoy = 'decoy-link-that-the-checks-must-find';
/** Reads the arguments and the environment of every process that this user can read. */
function look() {
  seen.rounds++;
  for (const pid of readdirSync('/proc')) {
    if (!/^\d+$/.test(pid) || Number(pid) === process.pid) continue;
    let text = '';
    for (const file of ['cmdline', 'environ']) try { text += readFileSync(`/proc/${pid}/${file}`, 'latin1'); } catch { /* It ended, or belongs to another user. */ }
    if (text.includes(`${root}/runtime/rooms.mjs`)) seen.command++;
    if (links.some(link => text.includes(link))) seen.link.push(pid);
    if (text.includes(decoy)) seen.decoy = true;
  }
}
/** Runs the `rooms` command as the owner does, and watches the process list until it ends. */
async function rooms(args, link) {
  const child = spawn(process.execPath, [path.join(root, 'runtime', 'rooms.mjs'), ...args], { env: daemon.env }), out = [], ended = once(child, 'close');
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => out.push(chunk));
  child.stdin.end(link ? `${link}\n` : '');
  while (child.exitCode === null) { look(); await delay(2); }
  await ended;
  return { code: child.exitCode, text: Buffer.concat(out).toString().trim() };
}
async function connect(agent, ...more) {
  const link = room.invite();
  links.push(link.split('/').at(-1));
  return { link, ...await rooms(['connect', agent, ...more], link) };
}

try {
  // The daemon's most talkative log level, so that the search for the link sees all it can write.
  evidence.paseo = await daemon.prepare(room, { log: { level: 'trace' },
    agents: { providers: { 'stand-in': { extends: 'acp', label: 'Stand-in', command: [process.execPath, path.join(daemon.plugin, 'test-support', 'acp-agent.mjs'), work] } } } });
  await paseo('daemon', 'start');
  await paseo('plugin', 'install', daemon.plugin);
  await until(() => existsSync(path.join(root, 'runtime', 'rooms.mjs')), 'the rooms command', 30000);
  await until(async () => (await pluginLog()).includes('started, saved seats: 0'), 'the plugin', 30000);
  step({ step: 'prepared', paseo: evidence.paseo, port: daemon.port });

  // The link stays in use for a while, so the watch sees the command while it holds the link.
  room.onExchanged = () => delay(300);
  const busy = await startAgent('hold busy');
  assert.equal(await statusOf(busy.id), 'running');
  const connected = await connect(busy.id, '--name', 'Busy');
  assert.equal(connected.code, 0, connected.text);
  assert.match(connected.text, /It is working now and is not interrupted/);
  const status = await rooms(['status']);
  assert.match(status.text, /gets its room tools when the turn ends/);
  await delay(2000);
  assert.equal(await statusOf(busy.id), 'running');
  assert.equal(turn('turn finished', 'hold busy'), undefined, 'the turn goes on');
  step({ step: 'a busy agent is connected', connect: connected.text, status: status.text, turnGoesOn: true });

  release('busy');
  const reopened = await until(() => events().find(item => item.event === 'opened' && item.sessionId === busy.sessionId && item.tools['paseo-rooms']), 'the agent with its tools', 30000);
  const finished = turn('turn finished', 'hold busy');
  assert.ok(finished && !finished.cancelled && finished.pid === busy.pid && finished.at <= reopened.at, 'the turn ended by itself, then the agent was reopened');
  assert.ok(reopened.tools['paseo-rooms'].includes('ac_messages'));
  await until(async () => await statusOf(busy.id) === 'idle', 'the agent to be idle', 30000);
  await paseo('send', busy.id, 'post from the busy agent');
  assert.deepEqual(room.posted.map(({ agent, text }) => ({ agent, text })), [{ agent: 'Busy', text: 'from the busy agent' }]);
  assert.equal(events().filter(item => item.event === 'cancel').length, 0);
  step({ step: 'its turn ended, then it had room tools', turnFinishedAt: finished.at, reopenedAt: reopened.at, sameSession: true, cancelled: 0, tools: reopened.tools['paseo-rooms'], posted: room.posted.at(-1).text });

  // Another turn waits behind the running one: that one is not interrupted either.
  const queued = await startAgent('hold first');
  assert.match((await connect(queued.id, '--name', 'Queued')).text, /is not interrupted/);
  await paseo('send', queued.id, '--behavior', 'queue', '--no-wait', 'hold second');
  release('first');
  await until(() => turn('turn started', 'hold second'), 'the queued turn', 30000);
  await delay(2000);
  assert.equal(turn('turn finished', 'hold second'), undefined);
  const between = events().filter(item => item.event === 'opened' && item.sessionId === queued.sessionId && item.tools['paseo-rooms']).length;
  release('second');
  await until(() => events().some(item => item.event === 'opened' && item.sessionId === queued.sessionId && item.tools['paseo-rooms']), 'the second agent with its tools', 30000);
  assert.equal(turn('turn finished', 'hold second').cancelled, false);
  step({ step: 'a queued turn is not interrupted', reopenedBetweenTheTurns: between, cancelled: events().filter(item => item.event === 'cancel').length });

  release('idle');
  const idle = await startAgent('hold idle');
  await until(async () => await statusOf(idle.id) === 'idle', 'the agent to be idle', 30000);
  // By the start of its id, as in `paseo`.
  const ready = await connect(idle.id.slice(0, 8));
  assert.match(ready.text, /has its room tools/);
  await paseo('send', idle.id, 'post from the idle agent');
  assert.equal(room.posted.at(-1).text, 'from the idle agent');
  step({ step: 'an idle agent has room tools at once', connect: ready.text });

  // After a plugin reload no hook has run, so the plugin cannot ask Paseo about agents.
  release('later');
  const later = await startAgent('hold later');
  await until(async () => await statusOf(later.id) === 'idle', 'the agent to be idle', 30000);
  await paseo('plugin', 'reload', 'paseo-rooms');
  await until(async () => (await pluginLog()).includes('started, saved seats: 3'), 'the plugin', 30000);
  const early = await connect(later.id);
  assert.equal(early.code, 1);
  assert.match(early.text, /^paseo_not_ready: /);
  assert.ok(room.unused(early.link), early.text);
  // As the answer says: a message to any agent, then the same link again.
  await paseo('send', idle.id, 'post after a plugin reload');
  const next = await rooms(['connect', later.id], early.link);
  step({ step: 'connect right after a plugin reload', early: early.text, linkStillUsable: true, afterAMessageToAnotherAgent: next.text });
  assert.equal(next.code, 0, next.text);
  assert.match(next.text, /has been reopened and has its room tools/);
  await paseo('send', later.id, 'post with the same link');
  assert.equal(room.posted.at(-1).text, 'with the same link');
  step({ step: 'it has room tools' });

  const wrong = await connect('00000000-0000-4000-8000-000000000000');
  assert.equal(wrong.code, 1);
  assert.ok(room.unused(wrong.link), wrong.text);
  const spent = await rooms(['connect', idle.id], connected.link);
  assert.equal(spent.code, 1);
  step({ step: 'refused', unknownAgent: wrong.text, linkStillUsable: true, connectedAgent: spent.text });

  const gone = await rooms(['disconnect', busy.id]);
  assert.equal(gone.code, 0, gone.text);
  assert.equal(Object.keys(leases(root, [busy.id])).length, 0);
  const posted = room.posted.length;
  await paseo('send', busy.id, 'post after the disconnect');
  assert.equal(room.posted.length, posted);
  step({ step: 'disconnected', disconnect: gone.text, agentsNextCall: events().findLast(item => item.event === 'posted').answer.code, status: (await rooms(['status'])).text });

  // To another agent, from one that is still open and then from one that is archived.
  const connectionOf = agent => JSON.parse(readFileSync(path.join(root, 'bindings.json'), 'utf8')).agents[agent]?.connections[0];
  const credentialOf = agent => readRecord(root, agent, connectionOf(agent).connection_id).credential;
  const startIdle = async name => {
    release(name);
    const agent = await startAgent(`hold ${name}`);
    await until(async () => await statusOf(agent.id) === 'idle', 'the agent to be idle', 30000);
    return agent;
  };
  const second = await startIdle('second-seat'), third = await startIdle('third-seat'), credentials = [credentialOf(idle.id)];
  const toSecond = await rooms(['move', idle.id, second.id]);
  assert.equal(toSecond.code, 0, toSecond.text);
  assert.match(toSecond.text, /has been reopened and has its room tools/);
  assert.equal(connectionOf(idle.id), undefined);
  credentials.push(credentialOf(second.id));
  const beforeMove = room.posted.length, sameName = room.posted.findLast(item => item.text === 'after a plugin reload').agent;
  await paseo('send', idle.id, 'post from the old agent');
  assert.equal(room.posted.length, beforeMove, 'the old agent has no access');
  await paseo('send', second.id, 'post from the new agent');
  assert.deepEqual([room.posted.length, room.posted.at(-1).text, room.posted.at(-1).agent], [beforeMove + 1, 'from the new agent', sameName]);
  step({ step: 'a connection moved to another agent', move: toSecond.text, oldAgentPosts: false, newAgentPosts: true, sameNameInTheRoom: true });

  await paseo('archive', second.id);
  await until(() => connectionOf(second.id).state === 'paused', 'the seat of the archived agent to be paused', 30000);
  room.post('postMessage', 'While its agent was archived');
  const toThird = await rooms(['move', second.id, third.id]);
  assert.equal(toThird.code, 0, toThird.text);
  credentials.push(credentialOf(third.id));
  await until(() => events().some(item => item.event === 'read' && item.sessionId === third.sessionId && item.texts?.includes('While its agent was archived')), 'the third agent to be woken and to read the message', 30000);
  assert.deepEqual(credentials.map(room.accepts, room), [false, false, true]);
  const credentialFiles = credentials.map(credential => filesWith(work, credential)), seats = `${path.relative(work, path.join(root, 'seats'))}${path.sep}`;
  assert.deepEqual(credentialFiles.map(files => files.length), [0, 0, 1], 'only the credential in use is on the disk');
  assert.ok(credentialFiles[2][0].startsWith(seats));
  const written = [await pluginLog(), JSON.stringify(evidence.steps), toThird.text];
  assert.ok(!credentials.some(credential => written.some(text => text.includes(credential))), 'a credential in the plugin log or an answer');
  step({ step: 'the connection of an archived agent moved, and its unread message was read', move: toThird.text, credentialsAccepted: 1, filesWithAnOldCredential: 0, filesWithTheCredentialInUse: 1 });

  // Both searches must find a text that really is there.
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', decoy], { env: daemon.env });
  await once(child, 'spawn');
  await until(() => { look(); return seen.decoy; }, 'the decoy in the process list');
  child.kill();
  await paseo('send', later.id, `post ${decoy}`);
  const decoyFiles = filesWith(work, decoy);
  assert.ok(decoyFiles.includes('paseo-home/daemon.log'), `the decoy in the daemon log, found in ${decoyFiles}`);
  assert.ok(seen.command > 0);
  assert.deepEqual(seen.link, [], 'a link in the process list');
  const linkFiles = links.flatMap(link => filesWith(work, link));
  assert.deepEqual(linkFiles, [], 'a link in a file');
  const printed = [await pluginLog(), JSON.stringify(evidence.steps)];
  assert.ok(!links.some(link => printed.some(text => text.includes(link))), 'a link in the plugin log or an answer');
  step({ step: 'the links are nowhere', links: links.length, processListReads: seen.rounds, readsWithTheCommand: seen.command, processesWithALink: 0, filesWithALink: 0, filesWithTheDecoy: decoyFiles });
  evidence.log = printed[0].split('\n');
  evidence.result = 'pass';
} catch (error) {
  evidence.result = 'fail';
  evidence.error = String(error?.stack ?? error);
  evidence.events = events();
  evidence.log = await pluginLog().catch(() => null);
  process.exitCode = 1;
} finally {
  evidence.cleanup = await daemon.remove();
  room.close();
  evidence.finished = new Date().toISOString();
  if (process.argv[2]) writeFileSync(process.argv[2], `${JSON.stringify(evidence, null, 2)}\n`);
  console.log(JSON.stringify({ result: evidence.result, error: evidence.error, cleanup: evidence.cleanup }, null, 2));
}
