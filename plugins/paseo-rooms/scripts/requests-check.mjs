// Proves on a real, throwaway Paseo daemon that the page "Room requests" works in the Paseo app: a release bundle is
// installed, a stand-in agent gets an invented conversation through its wakes and splits it with its tool, and a person
// closes and reopens rows in the daemon's own web app, in a headless Firefox. Nothing may reach the room by that.
// With a second agent connected, the room that the person chose stays when they leave the page and come back.
// Then the way back: the plugin is removed, an older one runs on the same storage, and the new one comes back with
// everything that was closed. Usage:
//   PASEO_BIN=/path/to/paseo [PREVIOUS_PLUGIN=/folder/of/an/older/plugin] node scripts/requests-check.mjs [folder for pictures and evidence.json]
// The Git tree must be clean. PASEO_ROOMS_RELEASE_ALLOW_DIRTY=1 builds from a tree with changes (a test build).
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { ThrowawayDaemon } from '../test-support/daemon.mjs';
import { talk } from '../test-support/example-talk.mjs';
import { fakeAuthor, FakeRoom } from '../test-support/fake-room.mjs';
import { Firefox } from '../test-support/firefox.mjs';
import { readRecord, until } from '../test-support/storage.mjs';

const daemon = new ThrowawayDaemon(), { work, root, paseo } = daemon, room = new FakeRoom({ pollMs: 300, joinEvents: true });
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
  const me = fakeAuthor(readRecord(root, agent, connection).agent_id, 'Greenhouse helper'), start = Date.now();
  const post = (author, text, { minutes, reply }) => room.post('postMessage', text, { at: new Date(start - minutes * 60000).toISOString(), senders: { author, ...(reply && { reply_to: { kind: 'message', id: reply } }) } });
  const withAgent = message => message.steps.find(item => item.step === 'with_our_agent');
  /** Every message of the others has reached the agent, and Paseo has shown the plugin a completed turn with it. */
  const allGiven = () => until(async () => Object.values((await list()).messages).every(message => message.direction === 'out' || withAgent(message).state === 'known'), 'every message with the agent', 120000);
  let records = 0;
  const ids = await talk({
    theirs: (text, more) => post(fakeAuthor(more.name, more.name, { kind: 'human' }), text, more), ours: (text, more) => post(me, text, more),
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
  assert.equal(full.rows.length, 18);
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
  const findPage = (rows = 18) => firefox.until(async () => {
    for (const { context } of await firefox.frames()) if (await firefox.run(`document.querySelectorAll('.msg-card').length === ${rows}`, context).catch(() => false)) return context;
    return null;
  }, 'the page with its rows', 60000);
  let page = await findPage();
  const ask = expression => firefox.run(expression, page), address = await firefox.run('location.pathname');
  const groups = () => ask(`Object.fromEntries([...document.querySelectorAll('.group')].map(group => [group.getAttribute('aria-label'), group.querySelector('.group-count').textContent]))`);
  assert.deepEqual(await groups(), { 'Waiting for us': '3', 'Waiting for them': '3', 'Keep in mind': '1', 'Replied, not noted as the answer': '2', 'Messages not sorted yet': '3', 'Answered or closed': '6' });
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
  const pageSawTheCommandAfterMs = Date.now() - at;
  // "Show them" opens Messages not sorted yet; closing an unsorted row moves it to Answered or closed, reopening puts it in Waiting for us.
  const unsortedRow = `${ids.hostile}/1`;
  assert.equal(await ask(`document.getElementById('unsorted-bar').hidden`), false);
  assert.equal(await ask(`document.querySelector('.group-unsorted').open`), false);
  await firefox.click('#unsorted-show', page);
  await firefox.until(() => ask(`document.querySelector('.group-unsorted').open`), 'Show them to open Messages not sorted yet', 10000);
  await firefox.click(`${card(unsortedRow)} .close-btn`, page);
  await firefox.until(async () => (await rowOf(unsortedRow)).state === 'closed' && await inGroup(unsortedRow) === 'Answered or closed', 'closing an unsorted row moves it to Answered or closed', 20000);
  await ask(`document.querySelector('.group-rest').open = true`);
  await firefox.click(`${card(unsortedRow)} .close-btn`, page);
  await firefox.until(async () => (await rowOf(unsortedRow)).state === 'open' && await inGroup(unsortedRow) === 'Waiting for us', 'reopening an unsorted row puts it into Waiting for us', 20000);
  step({ step: 'closed and reopened', closedBy: closed.by, closedAt: closed.at, pageSawTheCommandAfterMs, postedToTheRoom: room.posted.length - posted });
  assert.equal(room.posted.length, posted, 'nothing was sent to the room');

  // 5. A second connected agent. The room that the person chose stays when they leave the page and come back by the side bar.
  const { agentId: second } = JSON.parse(await paseo('run', '--provider', 'stand-in', '--no-wait', '--json', 'say hello'));
  await until(() => events().some(item => item.event === 'turn finished' && item.text === 'say hello'), 'the turn of the second agent', 30000);
  await idle(second);
  const wakesBeforeSecond = events().filter(item => item.event === 'turn finished' && item.text.includes('[Paseo Rooms]')).length;
  const joined = await rooms(['connect', second, '--name', 'Orchard helper'], room.invite());
  assert.equal(joined.code, 0, joined.text);
  const { connection_id: secondConnection } = JSON.parse(readFileSync(path.join(root, 'bindings.json'), 'utf8')).agents[second].connections[0];
  await until(() => readRecord(root, second, secondConnection).history_end > 0, 'Orchard helper join event recorded', 30000);
  // Every earlier message was posted before Orchard helper joined, so none of those 14 is counted for it.
  // Post one message after its join so both agents receive it and "… · N not sorted" stays proved in the selector.
  await delay(20);
  const afterJoinText = 'Could you check the side door latch when you have a moment?';
  const afterJoinId = room.post('postMessage', afterJoinText, { at: new Date().toISOString(), senders: { author: fakeAuthor('Robin', 'Robin', { kind: 'human' }) } });
  const listFor = async target => { const { code, text } = await rooms(['requests', target]); assert.equal(code, 0, text); return JSON.parse(text); };
  await until(async () => {
    const [firstList, secondList] = await Promise.all([listFor(agent), listFor(second)]);
    return withAgent(firstList.messages[afterJoinId])?.state === 'known' && withAgent(secondList.messages[afterJoinId])?.state === 'known';
  }, 'both agents to receive the message posted after Orchard helper joined', 60000);
  await idle(agent);
  await idle(second);
  /** The agent whose room the page shows, or null while there is no page with a choice. The app keeps a page that was left, without a width. */
  const shownAgent = async () => {
    for (const { context } of await firefox.frames()) {
      const value = await firefox.run(`(() => { const select = document.getElementById('rooms'); return innerWidth > 0 && select && !select.hidden ? select.value : null; })()`, context).catch(() => null);
      if (value) { page = context; return value; }
    }
    return null;
  };
  /** The same once a list has come: until then the page may still show the room it showed before. */
  const settled = async () => { await firefox.until(shownAgent, 'the page with its choice of rooms', 60000); await delay(1500); return firefox.until(shownAgent, 'the page with its choice of rooms', 60000); };
  const workspaceViews = [];
  const elsewhere = async label => {
    const picked = await firefox.run(`(() => {
      for (const old of document.querySelectorAll('[data-check="workspace"]')) old.removeAttribute('data-check');
      const frame = [...document.querySelectorAll('iframe')].map(el => el.getBoundingClientRect()).find(box => box.width > 0 && box.height > 0) ?? null;
      const matches = [...document.querySelectorAll('*')].filter(element => element.childElementCount === 0 && element.textContent.startsWith('paseo-rooms-daemon-'));
      const candidates = matches.map((element, index) => {
        const box = element.getBoundingClientRect(), style = getComputedStyle(element);
        const cx = Math.round(box.x + box.width / 2), cy = Math.round(box.y + box.height / 2);
        const top = box.width > 0 && box.height > 0 ? document.elementFromPoint(cx, cy) : null;
        const hit = Boolean(top && (top === element || element.contains(top) || top.contains(element) || element.parentElement?.contains(top)));
        const visible = box.width > 0 && box.height > 0 && style.display !== 'none' && style.visibility !== 'hidden' && Number(style.opacity) > 0 && hit;
        const inSidebar = visible && (frame ? box.right <= frame.left + 2 : box.left < 360);
        return { index, tag: element.tagName, x: Math.round(box.x), y: Math.round(box.y), width: Math.round(box.width), height: Math.round(box.height), display: style.display, visibility: style.visibility, opacity: style.opacity, hit, visible, inSidebar };
      });
      const chosen = candidates.filter(item => item.inSidebar).at(-1) ?? null;
      if (chosen) matches[chosen.index].setAttribute('data-check', 'workspace');
      return { chosen, candidates, frameLeft: frame ? Math.round(frame.left) : null };
    })()`);
    workspaceViews.push({ label, chosen: picked.chosen?.index ?? null, count: picked.candidates.length, lastInDom: picked.candidates.at(-1) ?? null, frameLeft: picked.frameLeft, candidates: picked.candidates });
    if (!picked.chosen) throw new Error(`No visible workspace entry in the side bar to leave the page (${label}): ${JSON.stringify(picked.candidates)}`);
    await firefox.click('[data-check="workspace"]');
    await firefox.until(async () => await firefox.run('location.pathname') !== address, 'the app to leave the page', 20000);
  };
  const back = async () => { await firefox.until(hasItem, 'the item in the side bar', 60000); await firefox.click('[data-check="item"]'); await firefox.until(async () => await firefox.run('location.pathname') === address, 'the app to open the page', 20000); return settled(); };
  const byItself = await firefox.until(shownAgent, 'the page to offer two rooms', 60000), stays = [];
  const expectedOptions = ['Fake room · Greenhouse helper · 9 open requests · 2 not sorted', 'Fake room · Orchard helper · no open requests · 1 not sorted'];
  await firefox.until(async () => {
    const labels = await ask(`[...document.querySelectorAll('#rooms option')].map(option => option.textContent)`);
    return labels.length === 2 && labels.every(label => !label.includes('· agent ')) && labels[0].endsWith('2 not sorted') && labels[1].endsWith('1 not sorted');
  }, 'both seats to show their room names and counts in the selector', 60000);
  const selectorLabels = await ask(`[...document.querySelectorAll('#rooms option')].map(option => option.textContent)`);
  assert.deepEqual(selectorLabels, expectedOptions);
  const chooseRoom = async chosen => {
    await ask(`(() => { const select = document.getElementById('rooms'); select.value = ${JSON.stringify(chosen)}; select.dispatchEvent(new Event('change')); })()`);
    // The value of the field alone proves nothing: the page changes it back when the next list comes.
    await firefox.until(async () => (await firefox.run('location.href')).includes(chosen), 'the app to open the chosen room', 20000);
    assert.equal(await settled(), chosen, 'the chosen room is shown');
  };
  const reloadAndOpen = async () => {
    await firefox.open(app);
    return back();
  };
  const choiceFile = path.join(root, 'page-choice.json');

  // Open request in the other room only: agent has 9 open requests, second has 0.
  await chooseRoom(second);
  await until(() => existsSync(choiceFile), 'page-choice.json to be written', 10000);
  assert.deepEqual(JSON.parse(readFileSync(choiceFile, 'utf8')), { version: 1, connection_id: secondConnection });
  const secondCoverage = await ask(`document.getElementById('coverage').textContent`);
  assert.match(secondCoverage, /^The list holds 15 text messages, from [^.]+\. 14 of them are from before our agent joined on \d+ [A-Z][a-z]{2} \d{4} and nobody has sorted them\. They are not counted and not shown\./, secondCoverage);
  assert.equal(await ask(`document.getElementById('uncounted-note').hidden`), true);
  assert.equal(await ask(`document.querySelectorAll('.msg-card').length`), 1, 'uncounted messages from before the join are not drawn');
  await elsewhere('after-choose-second-without-open');
  const sameLoadWithoutOpen = await back();
  stays.push({ chosen: 'second', afterComingBack: sameLoadWithoutOpen === second ? 'second' : 'first' });
  const freshLoadOtherOpen = await reloadAndOpen();
  assert.equal(freshLoadOtherOpen, agent, 'after a new load, the room with open requests wins when the saved room has none');
  assert.deepEqual(JSON.parse(readFileSync(choiceFile, 'utf8')), { version: 1, connection_id: secondConnection }, 'auto-pick never overwrites the saved choice');

  // Rule on its side: give second 1 open request, choose second, leave and come back by the side bar, then load the app anew.
  assert.equal((await rooms(['close', second, `${ids.roof}/1`, '--by', 'Kim'])).code, 0);
  assert.equal((await rooms(['reopen', second, `${ids.roof}/1`, '--by', 'Kim'])).code, 0);
  await chooseRoom(second);
  await firefox.until(async () => {
    const labels = await ask(`[...document.querySelectorAll('#rooms option')].map(option => option.textContent)`);
    return labels.some(label => label.includes('Orchard helper') && label.endsWith('1 open request · 1 not sorted'));
  }, 'Orchard helper selector label to end with "1 open request · 1 not sorted"', 60000);
  await elsewhere('after-reload-and-choose-second-with-open');
  const sameLoadWithOpen = await back();
  stays.push({ chosen: 'second', afterComingBack: sameLoadWithOpen === second ? 'second' : 'first' });
  const freshLoadSavedWins = await reloadAndOpen();
  assert.equal(freshLoadSavedWins, second, 'after a new load, the saved room wins when it has an open request');

  // Choosing the first room updates page-choice.json and stays after leaving and coming back.
  await chooseRoom(agent);
  await until(() => JSON.parse(readFileSync(choiceFile, 'utf8')).connection_id === connection, 'page-choice.json to update to first room', 10000);
  await elsewhere('after-reload-and-choose-first');
  const sameLoadFirst = await back();
  stays.push({ chosen: 'first', afterComingBack: sameLoadFirst === second ? 'second' : 'first' });

  step({
    step: 'the chosen room after leaving the page, coming back, and loading the app anew',
    openedByItself: byItself === second ? 'second' : 'first',
    stays,
    afterNewLoadOtherOpen: freshLoadOtherOpen === second ? 'second' : 'first',
    afterNewLoadSavedHasOpen: freshLoadSavedWins === second ? 'second' : 'first',
    workspaceViews,
  });
  for (const { chosen, afterComingBack } of stays) assert.equal(afterComingBack, chosen, 'the chosen room stays');
  if (out) await firefox.picture(path.join(out, 'app-1440-light-two-rooms.png'));
  assert.equal(room.posted.length, posted, 'choosing a room sends nothing');
  const log = await pluginLog();
  for (const word of ['greenhouse', 'watering', 'ladder', 'Kim', 'owned']) assert.ok(!log.includes(word), `"${word}" is in the log`);
  evidence.console = firefox.logs.slice(0, 40);
  await firefox.stop();
  firefox = null;

  // 6. The way back. An older plugin without the list leaves its file alone; one that knows the list reads and updates it.
  if (previous) {
    const olderDir = path.resolve(previous), olderKnowsList = existsSync(path.join(olderDir, 'server', 'requests.mjs'));
    const file = path.join(root, 'requests', `${connection}.json`), hash = () => createHash('sha256').update(readFileSync(file)).digest('hex');
    const marks = async () => (await list()).rows.map(({ id, state, by, at: when, group }) => [id, state, by, when, group]);
    const rowFacts = ({ id, state, by, at: when, kind, line, line_from, answered }) => ({ id, state, by, at: when, kind, line, line_from, answered });
    const byId = rows => new Map(rows.map(row => [row.id, row]));
    const swap = async folder => {
      await paseo('plugin', 'disable', 'paseo-rooms');
      await paseo('plugin', 'remove', 'paseo-rooms');
      const since = Date.now();
      await paseo('plugin', 'install', folder);
      await until(isRunning, 'the running plugin', 60000);
      await until(async () => (await rooms(['status', agent])).code === 0 && Object.values(room.polls(since)).some(polls => polls >= 2), 'the saved seat to poll', 60000);
    };
    const gets = async text => { room.post('postMessage', text, { senders: { author: fakeAuthor('Fern', 'Fern', { kind: 'human' }) } }); await until(() => events().some(item => item.event === 'read' && item.texts?.includes(text)), `the agent to read "${text}"`, 90000); await idle(agent); };
    const damagedFiles = () => readdirSync(path.join(root, 'requests')).filter(name => name.endsWith('.damaged'));
    const goneId = 'older-gone-note', goneEntry = { kind: 'message', posted_at: '2030-01-01T10:00:00.000Z', gone: new Date().toISOString() };
    if (olderKnowsList) {
      const saved = JSON.parse(readFileSync(file, 'utf8'));
      saved.messages[goneId] = goneEntry;
      writeFileSync(file, `${JSON.stringify(saved)}\n`, { mode: 0o600 });
    }
    const savedBefore = JSON.parse(readFileSync(file, 'utf8')).messages;
    const beforeList = await list(), before = beforeList.rows.map(({ id, state, by, at: when, group }) => [id, state, by, when, group]), kept = hash();
    if (olderKnowsList) {
      assert.equal(beforeList.problems.damaged, 0, 'the new plugin reads notes with kind, posted_at, and gone cleanly');
      assert.equal(beforeList.unsorted_older.gone, 1, 'the new plugin counts the gone note');
    }
    await swap(olderDir);
    await gets('A message while the older plugin runs');
    if (olderKnowsList) {
      const olderList = await list(), olderById = byId(olderList.rows);
      assert.equal(olderList.problems.damaged, 0, 'the older plugin sets no file aside');
      assert.deepEqual(damagedFiles(), [], 'no damaged file under the older plugin');
      const tracked = beforeList.rows.filter(row => row.state === 'closed' || row.by !== null || row.line_from === 'agent');
      for (const row of tracked) assert.deepEqual(rowFacts(olderById.get(row.id)), rowFacts(row), `row ${row.id} matches under the older plugin`);
      const reopenedUnderOlder = `${ids.wait}/1`, closedUnderOlder = `${ids.pump}/2`;
      const reopenedOlderRes = await rooms(['reopen', agent, reopenedUnderOlder, '--by', 'Sam']);
      assert.equal(reopenedOlderRes.code, 0, reopenedOlderRes.text);
      const olderReopened = await rowOf(reopenedUnderOlder);
      assert.equal(olderReopened.state, 'open');
      assert.deepEqual(olderReopened.by, { kind: 'person', name: 'Sam' });
      const closedOlderRes = await rooms(['close', agent, closedUnderOlder, '--by', 'Sam']);
      assert.equal(closedOlderRes.code, 0, closedOlderRes.text);
      const olderClosed = await rowOf(closedUnderOlder);
      assert.equal(olderClosed.state, 'closed');
      assert.deepEqual(olderClosed.by, { kind: 'person', name: 'Sam' });
      assert.deepEqual(damagedFiles(), [], 'no damaged file after marking under the older plugin');
      step({ step: 'back to the older plugin', status: (await rooms(['status', agent])).text, agentStillGetsMessages: true, olderKnowsList: true, trackedRowsMatched: tracked.length, reopenedUnderOlder, closedUnderOlder });
      await swap(built.bundle);
      const afterList = await list(), afterById = byId(afterList.rows);
      assert.equal(afterList.problems.damaged, 0, 'no file was set aside on the way back or forward');
      assert.deepEqual(damagedFiles(), [], 'no damaged file after returning to the new plugin');
      assert.equal(afterList.unsorted_older.gone, 1, 'gone note is still counted after returning to the new plugin');
      const savedAfter = JSON.parse(readFileSync(file, 'utf8')).messages;
      assert.deepEqual(savedAfter[goneId], goneEntry, 'kind, posted_at, and gone survive the older plugin unchanged');
      let preservedKindAndTime = 0;
      for (const [id, entry] of Object.entries(savedBefore)) {
        if (entry.kind !== undefined) { assert.equal(savedAfter[id]?.kind, entry.kind, `kind preserved for ${id}`); preservedKindAndTime++; }
        if (entry.posted_at !== undefined) assert.equal(savedAfter[id]?.posted_at, entry.posted_at, `posted_at preserved for ${id}`);
        if (entry.gone !== undefined) assert.equal(savedAfter[id]?.gone, entry.gone, `gone preserved for ${id}`);
      }
      assert.ok(preservedKindAndTime >= 2, 'at least two notes with kind and posted_at survived');
      for (const [id, state, by, when, group] of before) {
        const row = afterById.get(id);
        assert.ok(row, `row ${id} is still present after the way forward`);
        if (id === reopenedUnderOlder) assert.deepEqual([row.state, row.by, row.at, row.group], ['open', { kind: 'person', name: 'Sam' }, olderReopened.at, 'hold'], 'the row reopened under the older plugin is still open');
        else if (id === closedUnderOlder) assert.deepEqual([row.state, row.by, row.at, row.group], ['closed', { kind: 'person', name: 'Sam' }, olderClosed.at, 'rest'], 'the row closed under the older plugin is still closed');
        else assert.deepEqual([row.state, row.by, row.at, row.group], [state, by, when, group], `row ${id} is as before`);
      }
      await gets('A message after the new plugin came back');
      step({ step: 'forward again', rows: before.length, closedRowsKept: afterList.rows.filter(row => row.state === 'closed').length, reopenedUnderOlderKept: true, closedUnderOlderKept: true, preservedKindAndTime });
    } else {
      assert.notEqual((await rooms(['requests', agent])).code, 0, 'the older plugin does not know the list');
      assert.equal(hash(), kept, 'the older plugin changes nothing in the list');
      step({ step: 'back to the older plugin', status: (await rooms(['status', agent])).text, agentStillGetsMessages: true, olderKnowsList: false, listUntouched: true });
      await swap(built.bundle);
      assert.deepEqual((await marks()).filter(([id]) => before.some(([old]) => old === id)), before, 'the list is as before');
      await gets('A message after the new plugin came back');
      step({ step: 'forward again', rows: before.length, closedRowsKept: before.filter(([, state]) => state === 'closed').length });
    }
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
