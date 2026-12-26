// Proves on a real, throwaway Paseo daemon that the page "Room requests" works in the Paseo app: a release bundle is
// installed, a stand-in agent gets an invented conversation through its wakes and splits it with its tool, and a person
// closes and reopens rows in the daemon's own web app, in a headless Firefox. Nothing may reach the room by that.
// Then the way back: the plugin is removed, an older one runs on the same storage, and the new one comes back with
// everything that was closed. Usage:
//   PASEO_BIN=/path/to/paseo [PREVIOUS_PLUGIN=/folder/of/an/older/plugin] node scripts/requests-check.mjs [folder for pictures and evidence.json]
// The Git tree must be clean. PASEO_ROOMS_RELEASE_ALLOW_DIRTY=1 builds from a tree with changes (a test build).
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { ThrowawayDaemon } from '../test-support/daemon.mjs';
import { talk } from '../test-support/example-talk.mjs';
import { FakeRoom } from '../test-support/fake-room.mjs';
import { Firefox } from '../test-support/firefox.mjs';
import { readRecord, until } from '../test-support/storage.mjs';

const daemon = new ThrowawayDaemon(), { work, root, paseo } = daemon, room = new FakeRoom({ pollMs: 300 });
const out = process.argv[2] && path.resolve(process.argv[2]), previous = process.env.PREVIOUS_PLUGIN;
if (out) mkdirSync(out, { recursive: true });
const evidence = { started: new Date().toISOString(), work, steps: [] };
const step = entry => { evidence.steps.push({ at: new Date().toISOString(), ...entry }); console.log(JSON.stringify(evidence.steps.at(-1))); };
const here = file => fileURLToPath(new URL(file, import.meta.url));

const eventsFile = path.join(work, 'events.jsonl');
// The provider may still be appending the last line. Parse only records ending in a newline.
const events = () => (existsSync(eventsFile) ? readFileSync(eventsFile, 'utf8').split('\n').slice(0, -1).filter(Boolean).map(line => JSON.parse(line)) : []);
const pluginLog = () => paseo('plugin', 'logs', 'paseo-rooms').catch(() => '');
const isRunning = async () => JSON.parse(await paseo('plugin', 'ls', '--json')).find(item => item.id === 'paseo-rooms')?.status === 'running';
const idle = id => until(async () => JSON.parse(await paseo('ls', '--json', '--all')).find(agent => agent.id === id)?.status === 'idle', 'the agent to be idle', 60000);

async function rooms(args, link) {
  const child = spawn(process.execPath, [path.join(root, 'runtime', 'rooms.mjs'), ...args], { env: daemon.env }), parts = [];
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => parts.push(chunk));
  child.stdin.end(link ? `${link}\n` : '');
  const [code] = await once(child, 'close');
  return { code, text: Buffer.concat(parts).toString().trim() };
}

let firefox, release;
try {
  // 1. The bundle as an operator gets it, installed in a daemon that serves the web app.
  release = mkdtempSync('/var/tmp/paseo-rooms-release-');
  const built = JSON.parse(execFileSync(process.execPath, [here('package-release.mjs'), '--out', release, ...(process.env.PASEO_ROOMS_RELEASE_ALLOW_DIRTY === '1' ? ['--allow-dirty'] : [])], { encoding: 'utf8' }));
  evidence.paseo = await daemon.prepare(room, {
    features: { dictation: { enabled: false }, voiceMode: { enabled: false }, webUi: { enabled: true } },
    agents: { providers: { 'stand-in': { extends: 'acp', label: 'Stand-in', command: [process.execPath, here('../test-support/acp-agent.mjs'), work] } } } });
  await paseo('daemon', 'start');
  await paseo('plugin', 'install', built.bundle);
  await until(isRunning, 'the running plugin', 60000);
  await until(() => existsSync(path.join(root, 'plugin.sock')), 'the rooms command', 30000);
  step({ step: 'bundle installed', paseo: evidence.paseo, commit: built.git_commit, dirty: built.git_dirty });

  // 2. An agent in the room gets the conversation through its wakes, and splits it.
  writeFileSync(path.join(work, 'release-start'), '');
  const { agentId: agent } = JSON.parse(await paseo('run', '--provider', 'stand-in', '--no-wait', '--json', 'hold start'));
  await until(() => events().some(item => item.event === 'turn finished' && item.text === 'hold start'), 'the first turn', 30000);
  await idle(agent);
  const connected = await rooms(['connect', agent, '--name', 'Greenhouse helper'], room.invite());
  assert.equal(connected.code, 0, connected.text);
  const { connection_id: connection } = JSON.parse(readFileSync(path.join(root, 'bindings.json'), 'utf8')).agents[agent].connections[0];
  const list = async () => { const { code, text } = await rooms(['requests', agent]); assert.equal(code, 0, text); return JSON.parse(text); };
  const rowOf = async id => (await list()).rows.find(row => row.id === id);
  const me = { id: readRecord(root, agent, connection).agent_id, name: 'Greenhouse helper', kind: 'agent' }, start = Date.now();
  const post = (author, text, { minutes, reply }) => room.post('postMessage', text, { at: new Date(start - minutes * 60000).toISOString(), senders: { author, ...(reply && { reply_to: { kind: 'message', id: reply } }) } });
  const withAgent = message => message.steps.find(item => item.step === 'with_our_agent');
  /** Every message of the others has reached the agent, and Paseo has shown the plugin a completed turn with it. */
  const allGiven = () => until(async () => Object.values((await list()).messages).every(message => message.direction === 'out' || withAgent(message).state === 'known'), 'every message with the agent', 120000);
  let records = 0;
  const ids = await talk({
    theirs: (text, more) => post({ id: more.name, name: more.name, kind: 'human' }, text, more), ours: (text, more) => post(me, text, more),
    record: async args => {
      if (records === 0) { await allGiven(); await idle(agent); }
      const name = `r${++records}`;
      writeFileSync(path.join(work, `record-${name}.json`), JSON.stringify(args));
      await paseo('send', agent, `record ${name}`);
      const { answer } = await until(() => events().find(item => item.event === 'recorded' && item.name === name), 'the split', 30000);
      assert.equal(answer?.status, 'recorded', JSON.stringify(answer));
    },
    mark: async (row, state, name) => { const { code, text } = await rooms([state === 'closed' ? 'close' : 'reopen', agent, row, '--by', name]); assert.equal(code, 0, text); },
  });
  const full = await list();
  assert.equal(full.rows.length, 14);
  assert.deepEqual(full.rows.filter(row => row.message === ids.pump).map(row => [row.part, row.parts]), [[1, 3], [2, 3], [3, 3]]);
  step({ step: 'conversation split by the agent', rows: full.rows.length, wakes: events().filter(item => item.event === 'turn started' && item.text.includes('[Paseo Rooms]')).length, withOurAgent: withAgent(full.messages[ids.pump]) });

  // 3. The page in the app, opened from the side bar as a person does it.
  const app = `http://127.0.0.1:${daemon.port}`, posted = room.posted.length;
  firefox = await Firefox.start();
  const setTheme = async theme => { await firefox.run(`(() => { localStorage.setItem('@paseo:onboarding', JSON.stringify({ completedAt: new Date().toISOString() })); const key = '@paseo:app-settings', old = JSON.parse(localStorage.getItem(key) ?? '{}'); localStorage.setItem(key, JSON.stringify({ ...old, theme: ${JSON.stringify(theme)} })); })()`); };
  await firefox.size(1440, 1000);
  // An image has the app's storage without starting the app. Paseo sends robots.txt as a download, so the tab would stay blank.
  await firefox.open(`${app}/favicon.ico`);
  await setTheme('light');
  await firefox.open(app);
  // Before Paseo runs the page of a plugin, it asks the person once on each device. Until then nothing of the page is there.
  const allow = '[data-testid="plugin-execution-approval-allow"]', isAsked = () => firefox.run(`Boolean(document.querySelector(${JSON.stringify(allow)}))`);
  const hasItem = () => firefox.run(`(() => { const item = [...document.querySelectorAll('*')].find(element => element.childElementCount === 0 && element.textContent === 'Room requests'); item?.setAttribute('data-check', 'item'); return Boolean(item); })()`);
  await firefox.until(isAsked, 'the question whether the plugin may run in the app', 60000);
  await delay(1000); // The window slides in.
  if (out) await firefox.picture(path.join(out, 'app-first-question.png'));
  assert.equal(await hasItem(), false, 'no item before the person allows it');
  await firefox.click(allow);
  await firefox.until(async () => !await isAsked(), 'the question to close', 10000);
  await firefox.until(hasItem, 'the item in the side bar', 60000);
  await firefox.click('[data-check="item"]');
  /** The frame of the page, once it shows the list. */
  const findPage = (rows = 14) => firefox.until(async () => {
    for (const { context } of await firefox.frames()) if (await firefox.run(`document.querySelectorAll('.msg-card').length === ${rows}`, context).catch(() => false)) return context;
    return null;
  }, 'the page with its rows', 60000);
  let page = await findPage();
  const ask = expression => firefox.run(expression, page), address = await firefox.run('location.pathname');
  const groups = () => ask(`Object.fromEntries([...document.querySelectorAll('.group')].map(group => [group.getAttribute('aria-label'), group.querySelector('.group-count').textContent]))`);
  assert.deepEqual(await groups(), { 'Waiting for us': '5', 'Waiting for them': '3', 'Keep in mind': '1', 'Answered or closed': '5' });
  step({ step: 'page opened from the side bar', address: address.replace(/\/h\/[^/]+/, '/h/<server>'), groups: await groups(), fault: await ask(`document.getElementById('fault').textContent.trim()`) });

  const looks = [];
  for (const theme of ['light', 'dark']) {
    await setTheme(theme);
    await firefox.open(`${app}${address}`);
    for (const [width, height] of [[1440, 1000], [1280, 900], [390, 844]]) {
      await firefox.size(width, height);
      await delay(500);
      page = await findPage();
      const look = await ask(`({ theme: document.documentElement.dataset.theme, width: innerWidth, wide: document.documentElement.scrollWidth - document.documentElement.clientWidth, tallest: Math.max(...[...document.querySelectorAll('.msg-summary')].map(item => item.offsetHeight)) })`);
      looks.push({ window: width, ...look });
      if (out) await firefox.picture(path.join(out, `app-${width}-${theme}.png`));
      assert.ok(look.wide <= 0, JSON.stringify(look));
      assert.equal(look.theme, theme, JSON.stringify(look));
      if (width >= 1280) assert.ok(look.tallest <= 44, JSON.stringify(look));
    }
  }
  step({ step: 'light and dark, three widths', looks });

  // 4. Close, reopen and "No longer applies" with real clicks. The `rooms` command sees the same, and the page sees the command.
  await setTheme('light');
  await firefox.size(1440, 1000);
  await firefox.open(`${app}${address}`);
  page = await findPage();
  const card = id => `[data-row="${id}"]`, first = `${ids.pump}/1`, hold = `${ids.wait}/1`, inGroup = id => ask(`document.querySelector('${card(id)}').closest('.group').getAttribute('aria-label')`);
  const stepsBefore = JSON.stringify((await list()).messages[ids.pump].steps);
  await firefox.click(`${card(`${ids.pump}/2`)} summary`, page);
  await firefox.click(`${card(first)} .close-btn`, page);
  const closed = await until(async () => { const row = await rowOf(first); return row.state === 'closed' && row; }, 'the closed row', 20000);
  assert.deepEqual(closed.by, { kind: 'person', name: 'Kim' });
  await firefox.until(async () => await inGroup(first) === 'Answered or closed', 'the row to move', 20000);
  assert.equal(JSON.stringify((await list()).messages[ids.pump].steps), stepsBefore, 'closing changes no step');
  assert.equal((await rowOf(`${ids.pump}/2`)).state, 'open');
  assert.equal(await ask(`document.querySelector('${card(`${ids.pump}/2`)} .msg-details').open`), true, 'an opened original stays open');
  await firefox.click(`${card(hold)} .close-btn`, page);
  await firefox.until(async () => (await rowOf(hold)).state === 'closed' && await inGroup(hold) === 'Answered or closed', 'the ended hold', 20000);
  if (out) await firefox.picture(path.join(out, 'app-1440-light-closed.png'));
  const at = Date.now();
  assert.equal((await rooms(['reopen', agent, first, '--by', 'Kim'])).code, 0);
  await firefox.until(async () => await inGroup(first) === 'Waiting for us', 'the page to see the command by itself', 60000);
  step({ step: 'closed and reopened', closedBy: closed.by, closedAt: closed.at, pageSawTheCommandAfterMs: Date.now() - at, postedToTheRoom: room.posted.length - posted });
  assert.equal(room.posted.length, posted, 'nothing was sent to the room');
  const log = await pluginLog();
  for (const word of ['greenhouse', 'watering', 'ladder', 'Kim', 'owned']) assert.ok(!log.includes(word), `"${word}" is in the log`);
  evidence.console = firefox.logs.slice(0, 40);
  await firefox.stop();
  firefox = null;

  // 5. The way back. What was closed is in one file, which an older plugin leaves alone.
  if (previous) {
    const file = path.join(root, 'requests', `${connection}.json`), hash = () => createHash('sha256').update(readFileSync(file)).digest('hex'), marks = async () => (await list()).rows.map(({ id, state, by, at: when, group }) => [id, state, by, when, group]);
    const swap = async folder => {
      await paseo('plugin', 'disable', 'paseo-rooms');
      await paseo('plugin', 'remove', 'paseo-rooms');
      const since = Date.now();
      await paseo('plugin', 'install', folder);
      await until(isRunning, 'the running plugin', 60000);
      await until(async () => (await rooms(['status', agent])).code === 0 && Object.values(room.polls(since)).some(polls => polls >= 2), 'the saved seat to poll', 60000);
    };
    const gets = async text => { room.post('postMessage', text, { senders: { author: { id: 'Fern', name: 'Fern', kind: 'human' } } }); await until(() => events().some(item => item.event === 'read' && item.texts?.includes(text)), `the agent to read "${text}"`, 90000); await idle(agent); };
    const before = await marks(), kept = hash();
    await swap(path.resolve(previous));
    await gets('A message while the older plugin runs');
    assert.notEqual((await rooms(['requests', agent])).code, 0, 'the older plugin does not know the list');
    assert.equal(hash(), kept, 'the older plugin changes nothing in the list');
    step({ step: 'back to the older plugin', status: (await rooms(['status', agent])).text, agentStillGetsMessages: true, listUntouched: true });
    await swap(built.bundle);
    assert.deepEqual((await marks()).filter(([id]) => before.some(([old]) => old === id)), before, 'the list is as before');
    await gets('A message after the new plugin came back');
    step({ step: 'forward again', rows: before.length, closedRowsKept: before.filter(([, state]) => state === 'closed').length });
  }
  evidence.result = 'pass';
} catch (error) {
  evidence.result = 'fail';
  evidence.error = String(error?.stack ?? error);
  if (firefox && out) await firefox.picture(path.join(out, 'failure.png')).catch(() => {});
  if (firefox) Object.assign(evidence, { page: await firefox.run('({ address: location.href, text: document.body.innerText.slice(0, 3000) })').catch(String), frames: (await firefox.frames().catch(() => [])).length, console: firefox.logs.slice(0, 40), firefox: { closed: firefox.closed ?? null, last: firefox.last, stderr: firefox.stderr } });
  evidence.events = events().slice(-30);
  evidence.log = await pluginLog();
  process.exitCode = 1;
} finally {
  await firefox?.stop().catch(() => {});
  const cleanup = await daemon.remove();
  room.close();
  if (release) rmSync(release, { recursive: true, force: true });
  if (cleanup.portOpen || cleanup.folderExists) { evidence.result = 'fail'; process.exitCode = 1; }
  Object.assign(evidence, cleanup, { finished: new Date().toISOString() });
  if (out) writeFileSync(path.join(out, 'evidence.json'), `${JSON.stringify(evidence, null, 2)}\n`);
  console.log(JSON.stringify({ result: evidence.result, error: evidence.error, ...cleanup, steps: evidence.steps.map(item => item.step) }, null, 2));
}
