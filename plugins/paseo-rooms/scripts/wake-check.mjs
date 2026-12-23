// Proves on a real, throwaway Paseo daemon that an agent gets one wake for the events of a busy turn,
// that restarts give no second one, that an archived agent stays archived and its seat stays quiet, and
// that after a restart of the daemon, with no agent opened, a new event wakes closed agents through the CLI.
// The agents run a stand-in provider without a model or a login (`test-support/acp-agent.mjs`). Usage:
//   PASEO_BIN=/path/to/paseo node scripts/wake-check.mjs [evidence.json]
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { ThrowawayDaemon } from '../test-support/daemon.mjs';
import { FakeRoom } from '../test-support/fake-room.mjs';
import { leases, until } from '../test-support/storage.mjs';

const daemon = new ThrowawayDaemon(), { work, root, paseo } = daemon;
const room = new FakeRoom({ pollMs: 200 });
const evidence = { started: new Date().toISOString(), work, steps: [] };
const step = entry => { evidence.steps.push({ at: new Date().toISOString(), ...entry }); console.log(JSON.stringify(evidence.steps.at(-1))); };

const eventsFile = path.join(work, 'events.jsonl');
// The provider may still be appending the last line. Parse only records ending in a newline.
const events = () => (existsSync(eventsFile) ? readFileSync(eventsFile, 'utf8').split('\n').slice(0, -1).filter(Boolean).map(line => JSON.parse(line)) : []);
const of = (agent, name) => events().filter(item => item.sessionId === agent.sessionId && item.event === name);
const wakes = agent => of(agent, 'turn started').filter(item => item.text.includes('[Paseo Rooms]'));
const release = name => writeFileSync(path.join(work, `release-${name}`), '');
const listed = async id => JSON.parse(await paseo('ls', '--json', '--all')).find(agent => agent.id === id);
const idle = agent => until(async () => (await listed(agent.id))?.status === 'idle', 'the agent to be idle', 30000);
const inspect = async id => JSON.parse(await paseo('inspect', id, '--json'));
const pluginLog = () => paseo('plugin', 'logs', 'paseo-rooms');
const file = path.join(root, 'bindings.json');
const saved = agent => JSON.parse(readFileSync(file, 'utf8')).agents[agent.id].connections[0];
const pollsSince = (name, since) => room.polls(since)[name] ?? 0;
/** Longer than everything that could still send a wake: the pause before one and the settling of a turn. */
const quiet = () => delay(4000);

async function rooms(args, link) {
  const child = spawn(process.execPath, [path.join(root, 'runtime', 'rooms.mjs'), ...args], { env: daemon.env }), out = [];
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => out.push(chunk));
  child.stdin.end(link ? `${link}\n` : '');
  const [code] = await once(child, 'close');
  return { code, text: Buffer.concat(out).toString().trim() };
}
/** Starts an agent, waits until it is idle and connects it to the room. */
async function connected(name) {
  release(`start-${name}`);
  const prompt = `hold start-${name}`, { agentId } = JSON.parse(await paseo('run', '--provider', 'stand-in', '--no-wait', '--json', prompt));
  const { sessionId } = await until(() => events().find(item => item.event === 'turn finished' && item.text === prompt), `the turn "${prompt}"`, 30000), agent = { id: agentId, sessionId };
  await idle(agent);
  const answer = await rooms(['connect', agentId, '--name', name], room.invite());
  assert.equal(answer.code, 0, answer.text);
  assert.match(answer.text, /has its room tools/);
  return agent;
}
/** Every process on this computer that belongs to this check, with its arguments. */
const processList = () => readdirSync('/proc').filter(name => /^\d+$/.test(name)).flatMap(name => {
  try {
    const args = readFileSync(`/proc/${name}/cmdline`, 'utf8').replaceAll('\0', ' ');
    return args.includes(work) ? [{ args, parent: Number(readFileSync(`/proc/${name}/stat`, 'utf8').split(') ').at(-1).split(' ')[1]) }] : [];
  } catch { return []; }
});
function watchProcesses() {
  const seen = new Set(), timer = setInterval(() => processList().forEach(item => seen.add(item.args)), 20);
  return { stop: () => { clearInterval(timer); return [...seen]; } };
}
const started = async () => (await pluginLog()).split('started, saved seats:').length - 1;
/** Restarts the plugin. With a change, it edits the saved state while no plugin runs. */
async function restartPlugin(change) {
  const before = await started();
  if (change) {
    await paseo('plugin', 'disable', 'paseo-rooms');
    await until(() => Object.keys(leases(root, [main.id, other.id])).length === 0, 'the stopped plugin', 30000);
    change();
    await paseo('plugin', 'enable', 'paseo-rooms');
  } else await paseo('plugin', 'reload', 'paseo-rooms');
  await until(async () => await started() > before, 'the restarted plugin', 30000);
}
/** A message to the other agent. Its hooks give a restarted plugin Paseo's API. */
const anyHook = async () => { await paseo('send', other.id, `post to run a hook ${Date.now()}`); };

let main, other;
try {
  evidence.paseo = await daemon.prepare(room, {
    agents: { providers: { 'stand-in': { extends: 'acp', label: 'Stand-in', command: [process.execPath, path.join(daemon.plugin, 'test-support', 'acp-agent.mjs'), work] } } } });
  await paseo('daemon', 'start');
  await paseo('plugin', 'install', daemon.plugin);
  await until(async () => await started() > 0, 'the plugin', 30000);
  [main, other] = [await connected('main'), await connected('other')];
  step({ step: 'prepared', paseo: evidence.paseo, port: daemon.port });

  // Five events during a busy turn, further apart than the pause that groups events.
  await paseo('send', main.id, '--no-wait', 'hold busy');
  await until(() => of(main, 'turn started').some(item => item.text === 'hold busy'), 'the busy turn', 30000);
  const texts = [1, 2, 3, 4, 5].map(number => `message ${number}`);
  for (const text of texts) { room.post('postMessage', text); await delay(700); }
  await until(() => saved(main).announced_seq === 5 && saved(main).wake?.text === null, 'the wake', 30000);
  const queued = saved(main);
  assert.equal(queued.wakes, 1);
  assert.equal(of(main, 'turn finished').some(item => item.text === 'hold busy'), false, 'the busy turn goes on');
  assert.equal(wakes(main).length, 0, 'the wake waits');
  step({ step: 'five events in a busy turn', wakesSent: queued.wakes, announcedSeq: queued.announced_seq });

  // Restarts while the wake waits: one of the plugin, and one of a plugin that did not see Paseo's answer.
  await restartPlugin();
  await anyHook();
  await quiet();
  assert.deepEqual(saved(main).wake, queued.wake);
  step({ step: 'plugin restarted while the wake waits', sameWake: true, wakesSent: saved(main).wakes });

  release('busy');
  await until(() => of(main, 'read').length > 0, 'the wake\'s turn', 30000);
  await idle(main);
  await quiet();
  assert.equal(wakes(main).length, 1, 'exactly one wake reached the agent');
  assert.deepEqual(of(main, 'read').map(item => item.texts), [texts]);
  assert.deepEqual(of(main, 'cancel'), []);
  const { text } = wakes(main)[0];
  step({ step: 'the busy turn ended', wakeTurns: 1, read: of(main, 'read')[0].texts, cancelled: 0, wake: text });

  // The same message again, after it was delivered: what a process does that ended before Paseo's answer.
  const wake = { id: queued.wake.id, text: text.slice(text.indexOf('[Paseo Rooms]')) };
  await restartPlugin(() => {
    const all = JSON.parse(readFileSync(file, 'utf8'));
    all.agents[main.id].connections[0].wake = wake;
    writeFileSync(file, JSON.stringify(all));
  });
  await anyHook();
  await until(() => saved(main).wake?.text !== wake.text, 'the repeated wake', 30000);
  await quiet();
  assert.equal(wakes(main).length, 1, 'Paseo recognized the repeated wake');
  step({ step: 'the same wake sent again after a restart', wakeTurns: wakes(main).length, conflicts: (await pluginLog()).includes('agent_request_key_conflict') });

  room.post('postMessage', 'to an idle agent');
  await until(() => of(main, 'read').length > 1, 'the second wake', 30000);
  await idle(main);
  assert.equal(wakes(main).length, 2);
  step({ step: 'an idle agent is woken', read: of(main, 'read')[1].texts });

  // Archived: no polling, no lease, no message, also after restarts of the plugin and of the daemon.
  await paseo('archive', main.id);
  await until(() => Object.keys(leases(root, [main.id])).length === 0, 'the released lease', 30000);
  const archivedAt = (await inspect(main.id)).ArchivedAt ?? (await inspect(main.id)).archivedAt, stopped = Date.now() + 100;
  assert.ok(archivedAt, 'the agent is archived');
  await delay(100);
  room.post('postMessage', 'while archived');
  await quiet();
  const after = {};
  const stillArchived = async what => {
    assert.equal(pollsSince('main', stopped), 0, `${what}: the seat does not poll`);
    assert.ok(pollsSince('other', stopped) > 0);
    const now = await inspect(main.id);
    assert.equal(now.ArchivedAt ?? now.archivedAt, archivedAt, `${what}: the agent stays archived`);
    assert.equal(wakes(main).length, 2);
    assert.equal(saved(main).state, 'paused');
    assert.deepEqual(leases(root, [main.id]), {});
    after[what] = { polls: 0, pollsOfTheOther: pollsSince('other', stopped), archivedAt };
  };
  await stillArchived('archived');
  await restartPlugin();
  await anyHook();
  await quiet();
  await stillArchived('plugin restarted');
  await paseo('daemon', 'restart');
  await until(async () => (await pluginLog().catch(() => '')).includes('started, saved seats: 1'), 'the plugin after the daemon restart', 60000);
  await anyHook();
  await quiet();
  await stillArchived('daemon restarted');
  step({ step: 'an archived agent', after, status: (await rooms(['status', main.id])).text });

  // The owner uses the agent again.
  await paseo('send', main.id, 'post back again');
  await until(() => pollsSince('main', stopped) > 1, 'the resumed seat', 30000);
  await until(() => of(main, 'read').some(item => item.texts?.includes('while archived')), 'the wake after the return', 30000);
  await idle(main);
  await quiet();
  assert.equal(wakes(main).length, 3);
  assert.equal(saved(main).wakes, 3);
  step({ step: 'the agent is opened again', state: saved(main).state, polls: true, read: of(main, 'read').at(-1).texts, status: (await rooms(['status', main.id])).text });

  // Connected during a turn, with a message before its end: first reopened for its tools, then woken.
  const { agentId } = JSON.parse(await paseo('run', '--provider', 'stand-in', '--no-wait', '--json', 'hold late')), late = { id: agentId };
  late.sessionId = (await until(() => events().find(item => item.event === 'turn started' && item.text === 'hold late'), 'the turn', 30000)).sessionId;
  assert.match((await rooms(['connect', agentId, '--name', 'late'], room.invite())).text, /when the turn ends/);
  room.post('postMessage', 'before the tools');
  await quiet();
  assert.equal(saved(late).wakes ?? 0, 0);
  release('late');
  await until(() => of(late, 'read').length > 0, 'the wake after the reopening', 30000);
  await idle(late);
  await quiet();
  assert.equal(wakes(late).length, 1);
  assert.ok(of(late, 'read')[0].texts.includes('before the tools'));
  assert.deepEqual(of(late, 'cancel'), []);
  step({ step: 'an agent that had to be reopened for its tools', wakeTurns: 1, read: of(late, 'read')[0].texts, cancelled: 0 });

  // It reads everything in its busy turn, so the wake that already waits is withdrawn.
  const before = { wakes: wakes(late).length, count: saved(late).wakes };
  await paseo('send', late.id, '--no-wait', 'read early');
  await until(() => of(late, 'turn started').some(item => item.text === 'read early'), 'the busy turn', 30000);
  room.post('postMessage', 'read in the busy turn');
  await until(() => saved(late).wakes === before.count + 1 && saved(late).wake?.text === null, 'the wake', 30000);
  const withdrawn = saved(late).wake.id;
  writeFileSync(path.join(work, 'read-early'), '');
  await until(() => saved(late).wake === null, 'the withdrawal', 30000);
  release('early');
  await idle(late);
  await quiet();
  assert.deepEqual(of(late, 'read').at(-1).texts, ['read in the busy turn']);
  assert.equal(wakes(late).length, before.wakes, 'no spare turn');
  assert.equal(saved(late).wakes, before.count);
  assert.ok((await pluginLog()).includes(`no longer needs the wake id=${withdrawn}`));
  step({ step: 'everything was read in the busy turn', spareTurns: 0 });

  // Disconnected while a wake waits.
  await paseo('send', late.id, '--no-wait', 'hold leaving');
  await until(() => of(late, 'turn started').some(item => item.text === 'hold leaving'), 'the busy turn', 30000);
  room.post('postMessage', 'never read');
  await until(() => saved(late).wakes === before.count + 1 && saved(late).wake?.text === null, 'the wake', 30000);
  const { id } = saved(late).wake, gone = await rooms(['disconnect', late.id]);
  assert.equal(gone.code, 0, gone.text);
  await until(async () => (await pluginLog()).includes(`no longer needs the wake id=${id}`), 'the withdrawal', 30000);
  release('leaving');
  await idle(late);
  await quiet();
  assert.equal(wakes(late).length, before.wakes, 'no turn after the disconnect');
  step({ step: 'disconnected while a wake waits', spareTurns: 0 });

  // The daemon restarts and nobody opens an agent, so Paseo calls no hook. A new event still wakes them.
  const statuses = async () => Object.fromEntries(await Promise.all([main, other].map(async ({ id }) => [id, (await inspect(id)).Status])));
  const closed = { [main.id]: 'closed', [other.id]: 'closed' };
  const byCli = async () => (await pluginLog()).split('by the Paseo CLI').length - 1;
  /** Restarts the daemon, with a change of the saved state while it is stopped. No agent is open after it. */
  const restartDaemon = async change => {
    await until(async () => Object.values(await statuses()).every(status => ['idle', 'closed'].includes(status)), 'the end of the turns', 30000);
    await paseo('daemon', 'stop');
    change?.();
    await paseo('daemon', 'start');
    await until(async () => (await pluginLog().catch(() => '')).includes('started, saved seats: 2'), 'the plugin after the daemon restart', 60000);
    const since = Date.now();
    await until(() => pollsSince('main', since) > 1 && pollsSince('other', since) > 1, 'the polls', 30000);
    assert.deepEqual(await statuses(), closed, 'no agent was opened');
    assert.ok(!(await pluginLog()).includes('was sent a wake'));
  };
  await restartDaemon();
  const earlier = { main: wakes(main).length, other: wakes(other).length }, watch = watchProcesses();
  // Paseo also starts short sessions of its own, which are not these agents.
  const opens = () => of(main, 'opened').length + of(other, 'opened').length, opened = opens();
  room.post('postMessage', 'after the daemon restart');
  await until(() => [main, other].every(agent => of(agent, 'read').some(item => item.texts?.includes('after the daemon restart'))), 'the wakes', 60000);
  await idle(main);
  await idle(other);
  await quiet();
  const processes = watch.stop();
  assert.deepEqual([wakes(main).length - earlier.main, wakes(other).length - earlier.other], [1, 1]);
  assert.equal(await byCli(), 1, 'the first wake opens its agent and so brings the API for the second');
  assert.equal(opens(), opened + 2);
  const sent = processes.filter(args => args.includes('--prompt-file'));
  assert.ok(sent.length > 0, 'the process list showed the CLI');
  for (const args of processes) assert.ok(!/\[Paseo Rooms\]|Fake room|\/join\/|after the daemon restart/.test(args), args);
  step({ step: 'the daemon restarted and no agent was opened', before: closed, wakeTurns: { main: 1, other: 1 }, wakesByCli: 1, process: sent[0], log: (await pluginLog()).split('\n').filter(line => line.includes('was sent a wake')) });

  // A wake of the CLI whose answer the last process did not see. The history shows it, and no agent is opened.
  const counts = () => wakes(main).length + wakes(other).length, wakesBefore = counts(), openedBefore = opens();
  const woken = wakes(main).at(-1).text.includes('(notice ') ? main : other, { text: sentText } = wakes(woken).at(-1);
  const byApi = woken === main ? other : main, apiText = wakes(byApi).at(-1).text;
  const apiId = (await pluginLog()).split('\n').find(line => line.includes(`agent=${byApi.id} was sent a wake id=`) && !line.includes('by the Paseo CLI')).match(/ id=([0-9a-f-]{36})/)[1];
  await restartDaemon(() => {
    const all = JSON.parse(readFileSync(file, 'utf8'));
    all.agents[woken.id].connections[0].wake = { id: /\(notice ([0-9a-f-]{36})\)/.exec(sentText)[1], text: sentText.slice(sentText.indexOf('[Paseo Rooms]')), cli: 1 };
    writeFileSync(file, JSON.stringify(all));
  });
  await until(() => saved(woken).wake?.text === null, 'the settled wake', 30000);
  await quiet();
  assert.deepEqual([counts(), opens(), await statuses()], [wakesBefore, openedBefore, closed]);
  step({ step: 'a wake of the CLI without a saved answer, after a restart', spareTurns: 0, opened: 0, text: sentText });

  // The same for a wake of the API. Only the id that Paseo keeps with the message can show that one.
  assert.ok(!apiText.includes(apiId));
  await restartDaemon(() => {
    const all = JSON.parse(readFileSync(file, 'utf8'));
    all.agents[byApi.id].connections[0].wake = { id: apiId, text: apiText.slice(apiText.indexOf('[Paseo Rooms]')) };
    writeFileSync(file, JSON.stringify(all));
  });
  await until(() => saved(byApi).wake?.text === null, 'the settled wake', 30000);
  await quiet();
  assert.deepEqual([counts(), opens(), await statuses()], [wakesBefore, openedBefore, closed]);
  const { items } = JSON.parse(await paseo('logs', '--json', '--filter', 'user_message', byApi.id)), kept = items.find(item => [item.clientMessageId, item.messageId].includes(apiId));
  step({ step: 'a wake of the API without a saved answer, after a restart', spareTurns: 0, opened: 0, keptByPaseo: { clientMessageId: kept?.clientMessageId === apiId, messageId: kept?.messageId === apiId } });

  // The plugin is killed while the CLI sends. The next process must not send the wake a second time.
  room.post('postMessage', 'during a kill');
  const { parent } = await until(() => processList().find(item => item.args.includes('--prompt-file')), 'the CLI', 60000);
  process.kill(parent, 'SIGKILL');
  const unsure = [main, other].find(agent => saved(agent).wake?.cli);
  assert.ok(unsure, 'the wake was saved before it was sent');
  const { id: killedId } = saved(unsure).wake;
  await delay(1500);
  await paseo('plugin', 'reload', 'paseo-rooms');
  // Confirm the session is still open without tools after the restart, while the CLI is in doubt.
  await idle(unsure);
  const orphan = wakes(unsure).find(item => item.text.includes(killedId));
  assert.equal(of(unsure, 'read').find(item => item.at >= orphan.at).texts, null);
  assert.equal(of(unsure, 'opened').at(-1).tools['paseo-rooms'], undefined);
  step({ step: 'idle without room tools after a kill', status: 'idle', read: null });
  // The reminder must let that agent read.
  await until(() => [main, other].every(agent => of(agent, 'read').some(item => item.texts?.includes('during a kill')) && !saved(agent).wake?.text), 'the messages', 150000);
  await idle(main);
  await idle(other);
  await quiet();
  const killed = wakes(unsure).filter(item => item.text.includes(killedId));
  assert.equal(killed.length, 1, 'the agent got the wake once');
  const readInTurn = of(unsure, 'read').find(item => item.at >= killed[0].at).texts, more = readInTurn?.includes('during a kill') ? 0 : 1;
  assert.equal(counts(), wakesBefore + 2 + more, 'one wake for each agent, and one more if that turn read nothing');
  step({ step: 'the plugin was killed while the CLI sent a wake', turnsWithThisWake: 1, readInTurn, moreWakes: more, readAtLast: of(unsure, 'read').at(-1).texts });
  // The daemon may repair a stale session on dispatch. Check that the plugin itself made the
  // tools available before sending, even on a provider that would reuse the open session.
  const log = (await pluginLog()).split('\n').filter(line => line.includes(`agent=${unsure.id} `));
  const sentAgain = log.findIndex(line => line.includes('was sent a wake'));
  const ready = log.findIndex(line => line.includes('has its room tools'));
  step({ step: 'idle recovery before sending', log, toolsBeforeSend: ready >= 0 && ready < sentAgain });
  assert.ok(ready >= 0 && ready < sentAgain, 'room tools must be available before the extra wake is sent');
  evidence.log = (await pluginLog()).split('\n');
  evidence.result = 'pass';
} catch (error) {
  evidence.result = 'fail';
  evidence.error = String(error?.stack ?? error);
  evidence.events = events();
  evidence.bindings = existsSync(file) ? readFileSync(file, 'utf8') : null;
  evidence.log = await pluginLog().catch(() => null);
  process.exitCode = 1;
} finally {
  evidence.cleanup = await daemon.remove();
  room.close();
  evidence.finished = new Date().toISOString();
  if (process.argv[2]) writeFileSync(process.argv[2], `${JSON.stringify(evidence, null, 2)}\n`);
  console.log(JSON.stringify({ result: evidence.result, error: evidence.error, cleanup: evidence.cleanup }, null, 2));
}
