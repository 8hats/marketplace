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
import { FRAME_COVER_MS, FRAME_GIVE_UP_MESSAGE, isDark } from '../client/view.mjs';
import { ThrowawayDaemon } from '../test-support/daemon.mjs';
import { talk } from '../test-support/example-talk.mjs';
import { fakeAuthor, FakeRoom } from '../test-support/fake-room.mjs';
import { Firefox } from '../test-support/firefox.mjs';
import { makeLateReadyPreload } from '../test-support/late-ready.mjs';
import { createOpeningPictureJudge } from '../test-support/png-light.mjs';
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

let firefox, release, step3bOpenings = null;

/** Collects diagnostics for every child frame in the current tab, including the app's own `srcdoc` length. */
async function inspectAllFrames(browser) {
  const bidiFrames = await browser.frames().catch(() => []);
  const appIframes = await browser.run(`(() => [...document.querySelectorAll('iframe')].map((el, index) => {
    const rect = el.getBoundingClientRect();
    const rawSrcdoc = el.hasAttribute('srcdoc') ? el.getAttribute('srcdoc') : (el.srcdoc || null);
    return {
      index,
      title: el.title ?? '',
      testId: el.getAttribute('data-testid'),
      width: Math.round(rect.width),
      height: Math.round(rect.height),
      srcdocLength: rawSrcdoc === null ? null : rawSrcdoc.length,
    };
  }))()`).catch(() => []);
  const details = [];
  for (let index = 0; index < bidiFrames.length; index++) {
    const frame = bidiFrames[index];
    const appIframe = appIframes[index] ?? null;
    const inner = await browser.run(`(() => {
      const root = document.documentElement, body = document.body;
      const recorder = window.__paseoThemeRecorder ?? null;
      const scripts = document.scripts ? document.scripts.length : 0;
      const rows = document.querySelectorAll('.msg-card').length;
      const notice = document.getElementById('notice')?.textContent ?? null;
      const paseoStartRan = Boolean(root && root.dataset && root.dataset.paseoPlatform);
      const ourScriptRan = recorder
        ? recorder.messageListenersAdded > 0
        : (rows > 0 || (notice !== null && notice !== 'Loading…') ? true : (document.getElementById('groups') ? null : false));
      return {
        address: location.href,
        title: document.title,
        readyState: document.readyState,
        width: innerWidth,
        height: innerHeight,
        bodyElements: body ? body.querySelectorAll('*').length : null,
        scripts,
        paseoStartRan,
        paseoPlatform: root?.dataset?.paseoPlatform ?? null,
        ourScriptRan,
        openingTheme: root?.dataset?.theme ?? null,
        rows,
        notes: recorder?.notes ?? [],
        hold: recorder?.hold ?? null,
      };
    })()`, frame.context).catch(error => ({ error: String(error) }));
    details.push({
      context: frame.context,
      address: inner.address ?? frame.url ?? null,
      title: inner.title ?? null,
      readyState: inner.readyState ?? null,
      width: inner.width ?? appIframe?.width ?? null,
      height: inner.height ?? appIframe?.height ?? null,
      bodyElements: inner.bodyElements ?? null,
      paseoStartRan: inner.paseoStartRan ?? null,
      ourScriptRan: inner.ourScriptRan ?? null,
      notes: inner.notes ?? [],
      hold: inner.hold ?? null,
      srcdocLength: appIframe?.srcdocLength ?? null,
      ...(inner.paseoPlatform !== undefined && { paseoPlatform: inner.paseoPlatform }),
      ...(inner.openingTheme !== undefined && { openingTheme: inner.openingTheme }),
      ...(inner.scripts !== undefined && { scripts: inner.scripts }),
      ...(inner.rows !== undefined && { rows: inner.rows }),
      ...(inner.error && { error: inner.error }),
      ...(appIframe && { appIframe }),
    });
  }
  for (let index = bidiFrames.length; index < appIframes.length; index++) {
    const appIframe = appIframes[index];
    details.push({
      context: null,
      address: null,
      title: appIframe.title ?? null,
      readyState: null,
      width: appIframe.width ?? null,
      height: appIframe.height ?? null,
      bodyElements: null,
      paseoStartRan: null,
      ourScriptRan: null,
      notes: [],
      hold: null,
      srcdocLength: appIframe.srcdocLength ?? null,
      appIframe,
    });
  }
  return details;
}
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

  // 3b. Opening theme from the very first animation frame: dark must never paint light first, light must stay light.
  // In Paseo 0.22.4 (HtmlFrame, modules 2281/2287), the frame bootstrap sends `{ __paseoHtmlFrame: { type: 'ready', token } }`
  // OUT to the parent on load and never waits for any message from the app. Holding back messages sent INTO our frame for
  // 700 ms from the first one keeps the opening state visible across animation frames and pictures without disturbing Paseo.
  const THEME_RECORDER = `function () {
    let isFrame = false;
    try { isFrame = window !== window.top; } catch { isFrame = true; }
    if (!isFrame || window.__paseoThemeRecorder || typeof requestAnimationFrame !== 'function') return;
    const HOLD_MS = 700;
    const installedAt = performance.now();
    const readyStateAtInstall = document.readyState;
    const hadBodyAtInstall = Boolean(document.body);
    const scriptsAtInstall = document.scripts?.length ?? 0;
    const notes = [];
    const hold = {
      holdMs: HOLD_MS,
      active: false,
      startedAt: null,
      releasedAt: null,
      heldCount: 0,
      deliveredCount: 0,
    };
    const recorder = {
      installedAt,
      readyStateAtInstall,
      hadBodyAtInstall,
      scriptsAtInstall,
      messageListenersAdded: 0,
      hold,
      notes,
    };
    const queued = [];
    const heldEvents = new WeakSet();
    const wrappedMap = new WeakMap();
    const invokeListener = (listener, ctx, event) => {
      if (typeof listener === 'function') listener.call(ctx, event);
      else if (listener && typeof listener.handleEvent === 'function') listener.handleEvent(event);
    };
    const flushHeld = () => {
      hold.active = false;
      hold.releasedAt = performance.now();
      const items = queued.splice(0);
      for (const item of items) {
        hold.deliveredCount += 1;
        try {
          invokeListener(item.listener, item.ctx, item.event);
        } catch (error) {
          setTimeout(() => { throw error; }, 0);
        }
      }
    };
    const isOurFrame = () => document.title === 'Open in this room' || Boolean(document.getElementById('groups'));
    const isPaseoInternal = data => Boolean(data && typeof data === 'object' && '__paseoHtmlFrame' in data);
    const origAdd = window.addEventListener;
    const origRemove = window.removeEventListener;
    window.addEventListener = function (type, listener, options) {
      if (type !== 'message' || !listener || (typeof listener !== 'function' && typeof listener.handleEvent !== 'function')) {
        return origAdd.call(this, type, listener, options);
      }
      recorder.messageListenersAdded += 1;
      const wrapped = function (event) {
        if (
          hold.releasedAt === null &&
          event &&
          event.source === window.parent &&
          isOurFrame() &&
          !isPaseoInternal(event.data)
        ) {
          if (hold.startedAt === null) {
            hold.startedAt = performance.now();
            hold.active = true;
            setTimeout(flushHeld, HOLD_MS);
          }
          if (!heldEvents.has(event)) {
            heldEvents.add(event);
            hold.heldCount += 1;
          }
          void event.data;
          void event.source;
          queued.push({ ctx: this, listener, event });
          return;
        }
        invokeListener(listener, this, event);
      };
      let list = wrappedMap.get(listener);
      if (!list) { list = []; wrappedMap.set(listener, list); }
      const capture = typeof options === 'boolean' ? options : Boolean(options && options.capture);
      list.push({ capture, wrapped });
      return origAdd.call(this, type, wrapped, options);
    };
    window.removeEventListener = function (type, listener, options) {
      if (type === 'message' && listener) {
        const list = wrappedMap.get(listener);
        if (list) {
          const capture = typeof options === 'boolean' ? options : Boolean(options && options.capture);
          const idx = list.findIndex(entry => entry.capture === capture);
          if (idx !== -1) {
            const [{ wrapped }] = list.splice(idx, 1);
            return origRemove.call(this, type, wrapped, options);
          }
        }
      }
      return origRemove.call(this, type, listener, options);
    };
    let firstAt = null;
    const note = rafTime => {
      const time = performance.now();
      if (firstAt === null) firstAt = time;
      const root = document.documentElement, body = document.body;
      notes.push({
        time,
        rafTime,
        elapsed: Math.round(time - firstAt),
        holding: hold.active,
        theme: root?.dataset?.theme ?? null,
        colorScheme: root ? getComputedStyle(root).colorScheme : null,
        bodyBg: body ? getComputedStyle(body).backgroundColor : null,
        hasBody: Boolean(body),
      });
      if (time - firstAt < 5000 || hold.active) requestAnimationFrame(note);
    };
    window.__paseoThemeRecorder = recorder;
    requestAnimationFrame(note);
  }`;
  const isOpaque = colour => {
    if (!colour || colour === 'transparent') return false;
    const rgba = /^rgba\(\s*[\d.]+\s*,\s*[\d.]+\s*,\s*[\d.]+\s*,\s*([\d.]+)\s*\)$/i.exec(colour.trim());
    if (rgba) return Number(rgba[1]) > 0;
    const slash = /\/\s*([\d.]+)%?\s*\)$/.exec(colour.trim());
    if (slash) return Number(slash[1]) > 0;
    return true;
  };
  const isLightNote = note => (Boolean(note.bodyBg) && isOpaque(note.bodyBg) && !isDark(note.bodyBg)) || note.colorScheme === 'light';
  const isDarkNote = note => (Boolean(note.bodyBg) && isOpaque(note.bodyBg) && isDark(note.bodyBg)) || note.colorScheme === 'dark';
  const measureLight = notes => {
    let lightCount = 0, lightMs = 0;
    for (let i = 0; i < notes.length; i++) {
      if (!isLightNote(notes[i])) continue;
      lightCount++;
      if (i + 1 < notes.length) lightMs += Math.max(0, notes[i + 1].time - notes[i].time);
    }
    return { total: notes.length, lightCount, lightMs: Math.round(lightMs) };
  };
  const inspectPageFrame = async (rows = 18) => {
    for (const { context } of await firefox.frames().catch(() => [])) {
      const state = await firefox.run(
        `innerWidth > 0 && (document.title === 'Open in this room' || Boolean(document.getElementById('groups'))) ? { rows: document.querySelectorAll('.msg-card').length, holding: Boolean(window.__paseoThemeRecorder?.hold?.active) } : null`,
        context,
      ).catch(() => null);
      if (state) return { context, hasRows: state.rows === rows, holding: state.holding };
    }
    return null;
  };
  const findVisiblePage = async (rows = 18) => {
    const state = await inspectPageFrame(rows);
    return state?.hasRows ? state.context : null;
  };
  const hasVisibleMenuButton = () => firefox.run(`(() => {
    for (const old of document.querySelectorAll('[data-check="menu-button"]')) old.removeAttribute('data-check');
    for (const element of document.querySelectorAll('[data-testid="menu-button"]')) {
      const box = element.getBoundingClientRect(), style = getComputedStyle(element);
      if (box.width <= 0 || box.height <= 0) continue;
      if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) <= 0) continue;
      const cx = Math.round(box.x + box.width / 2), cy = Math.round(box.y + box.height / 2);
      if (cx < 0 || cx >= innerWidth || cy < 0 || cy >= innerHeight) continue;
      const top = document.elementFromPoint(cx, cy);
      if (!top || !(top === element || element.contains(top) || top.contains(element) || element.parentElement?.contains(top))) continue;
      element.setAttribute('data-check', 'menu-button');
      return { x: Math.round(box.x), y: Math.round(box.y), width: Math.round(box.width), height: Math.round(box.height) };
    }
    return null;
  })()`);
  const hasVisibleItem = () => firefox.run(`(() => {
    for (const old of document.querySelectorAll('[data-check="item"]')) old.removeAttribute('data-check');
    for (const element of document.querySelectorAll('*')) {
      if (element.childElementCount !== 0 || element.textContent !== 'Room requests') continue;
      const box = element.getBoundingClientRect(), style = getComputedStyle(element);
      if (box.width <= 0 || box.height <= 0) continue;
      if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) <= 0) continue;
      if (box.left < 0 || box.right > innerWidth || box.top < 0 || box.bottom > innerHeight) continue;
      const cx = Math.round(box.x + box.width / 2), cy = Math.round(box.y + box.height / 2);
      const top = document.elementFromPoint(cx, cy);
      if (!top || !(top === element || element.contains(top) || top.contains(element) || element.parentElement?.parentElement?.contains(top))) continue;
      element.setAttribute('data-check', 'item');
      return { x: Math.round(box.x), y: Math.round(box.y), width: Math.round(box.width), height: Math.round(box.height) };
    }
    return null;
  })()`);
  const MAX_PICTURES = 40, EXTRA_AFTER_ROWS = 3, SERIES_TIMEOUT_MS = 20000;
  const preload = await firefox.addPreloadScript(THEME_RECORDER);
  const openings = [], openingProblems = [];
  step3bOpenings = openings;
  try {
    const checkOpening = async ({ theme, width, height, how, takePictures }) => {
      const label = `${theme} ${width} ${how}`;
      await firefox.size(width, height);
      // Leave any previous Room requests frame so we never read notes from an older iframe.
      await firefox.open(`${app}/favicon.ico`);
      await setTheme(theme);
      let openedAt;
      if (how === 'click') {
        await firefox.open(app);
        if (width < 600) {
          await firefox.until(hasVisibleMenuButton, `the side bar button (${label})`, 60000);
          assert.notEqual(await firefox.run('location.pathname'), address, 'must start on another screen before opening the side bar');
          await firefox.click('[data-check="menu-button"]');
          let previousSpot = null;
          await firefox.until(async () => {
            const spot = await hasVisibleItem();
            const settled = Boolean(spot && previousSpot && spot.x === previousSpot.x && spot.y === previousSpot.y);
            previousSpot = spot;
            return settled;
          }, `the item in the opened side bar (${label})`, 60000);
        } else {
          await firefox.until(hasItem, 'the item in the side bar', 60000);
        }
        assert.notEqual(await firefox.run('location.pathname'), address, 'must start on another screen before clicking the side bar item');
        openedAt = Date.now();
        await firefox.click('[data-check="item"]');
      } else {
        openedAt = Date.now();
        await firefox.open(`${app}${address}`, takePictures ? 'none' : 'complete');
      }
      const pictures = [];
      const pictureJudge = theme === 'dark' && takePictures ? createOpeningPictureJudge({ how }) : null;
      let found = null, picturesTaken = 0, differentPictures = 0, picturesKept = 0, picturesWhileHeld = 0, pictureWhileFrameWithoutRows = false, seriesTimedOut = false;
      if (takePictures) {
        const seriesDeadline = openedAt + SERIES_TIMEOUT_MS;
        let previousBytes = null, afterRows = 0, frameWithoutRowsBefore = false, holdingBefore = false;
        while (true) {
          if (Date.now() >= seriesDeadline) {
            seriesTimedOut = true;
            break;
          }
          const elapsedMs = Math.max(0, Date.now() - openedAt);
          const bytes = await firefox.screenshot().catch(() => null);
          if (!bytes) {
            await delay(25);
            continue;
          }
          picturesTaken++;
          if (!previousBytes || !bytes.equals(previousBytes)) {
            previousBytes = bytes;
            differentPictures++;
            if (pictureJudge) pictureJudge.add(bytes, { number: differentPictures, elapsedMs });
            if (picturesKept < MAX_PICTURES) {
              picturesKept++;
              if (out) {
                const file = `open-${theme}-${width}-${how}-${String(picturesKept).padStart(2, '0')}-${elapsedMs}ms.png`;
                writeFileSync(path.join(out, file), bytes);
                pictures.push(file);
              }
            }
          }
          if (found) {
            afterRows++;
            if (afterRows >= EXTRA_AFTER_ROWS) break;
          } else {
            if (frameWithoutRowsBefore) pictureWhileFrameWithoutRows = true;
            const state = await inspectPageFrame();
            if (holdingBefore && state?.holding) picturesWhileHeld++;
            holdingBefore = Boolean(state?.holding);
            if (state?.hasRows) {
              found = state.context;
              frameWithoutRowsBefore = false;
              holdingBefore = false;
            } else {
              frameWithoutRowsBefore = Boolean(state && !state.hasRows);
            }
          }
        }
        if (seriesTimedOut) {
          openingProblems.push(`${label}: picture series ended after ${SERIES_TIMEOUT_MS / 1000} seconds (${found ? `only ${afterRows} of ${EXTRA_AFTER_ROWS} pictures taken after rows` : 'our page with its rows did not appear'})`);
        }
      }
      const pictureLight = pictureJudge ? pictureJudge.summary() : null;
      if (pictureJudge) {
        for (const line of pictureJudge.problemLines(label)) openingProblems.push(line);
        if (pictureLight.judged === 0) openingProblems.push(`${label}: no non-blank opening picture was judged`);
      }
      const pictureLightFields = pictureLight
        ? { picturesJudged: pictureLight.judged, blankPicturesSkipped: pictureLight.blankSkipped, highestLightPercent: pictureLight.highestLightPercent }
        : { picturesJudged: 0, blankPicturesSkipped: 0, highestLightPercent: null };
      if (!found && seriesTimedOut) {
        const frames = await inspectAllFrames(firefox);
        const entry = {
          theme, window: width, how, notes: 0, notesWhileHeld: 0, heldMessages: 0, deliveredHeldMessages: 0, heldMs: null,
          light: 0, lightMs: 0, dark: 0, withoutBody: 0,
          installedBeforePage: false, firstNoteBeforePaint: false, earliestPaint: null, firstNote: null,
          picturesTaken, picturesKept, picturesWhileHeld, pictureWhileHeld: picturesWhileHeld > 0,
          pictureWhileFrameWithoutRows, ...pictureLightFields, seriesTimedOut: true, pictures, frames,
        };
        openings.push(entry);
        console.log(`opening ${label}: picture series timed out after ${SERIES_TIMEOUT_MS / 1000}s, ${picturesTaken} pictures (${picturesKept} kept, whileHeld=${picturesWhileHeld}, frameWithoutRows=${pictureWhileFrameWithoutRows}, maxLight=${pictureLightFields.highestLightPercent}%, skipped=${pictureLightFields.blankPicturesSkipped})`);
        return;
      }
      page = found ?? await firefox.until(findVisiblePage, `the page with its rows (${label})`, 60000);
      // Let at least two animation frames complete in the page frame so the recorder has sampled it even on a fast render.
      await firefox.run('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))', page);
      const { recorder, paints } = await firefox.run(`(() => ({
        recorder: window.__paseoThemeRecorder ?? null,
        paints: typeof performance.getEntriesByType === 'function' ? performance.getEntriesByType('paint').map(entry => ({ name: entry.name, startTime: entry.startTime })) : [],
      }))()`, page);
      const notes = recorder?.notes ?? [];
      const hold = recorder?.hold ?? null;
      const heldMessages = hold?.heldCount ?? 0;
      const deliveredHeldMessages = hold?.deliveredCount ?? 0;
      const heldMs = hold?.startedAt != null && hold?.releasedAt != null ? Math.round(hold.releasedAt - hold.startedAt) : null;
      const notesWhileHeld = notes.filter(note => note.holding).length;
      const { total, lightCount, lightMs } = measureLight(notes);
      const darkCount = notes.filter(note => isDarkNote(note) || note.theme === 'dark').length;
      const withoutBody = notes.filter(note => !note.hasBody).length;
      // How we know the first note did not come later than the page's own first script could have painted:
      // 1) BiDi script.addPreloadScript runs at realm creation before the HTML parser creates <body> or runs any <script>,
      //    checked directly via readyStateAtInstall === 'loading', !hadBodyAtInstall, and scriptsAtInstall === 0.
      //    Because the preload script queues requestAnimationFrame(note) right then, and the browser always runs queued
      //    requestAnimationFrame callbacks before painting a frame, notes[0] runs before any paint after the page's scripts.
      // 2) Whenever Firefox reports Paint Timing entries (first-paint / first-contentful-paint) on the frame, we also
      //    require notes[0].rafTime <= earliestPaint + 2 (2 ms covers timer precision rounding, well under one 16 ms frame).
      const earliestPaint = paints.reduce((min, entry) => (min === null || entry.startTime < min ? entry.startTime : min), null);
      const installedBeforePage = Boolean(recorder && recorder.readyStateAtInstall === 'loading' && !recorder.hadBodyAtInstall && recorder.scriptsAtInstall === 0);
      const firstNoteBeforePaint = notes.length > 0 && (earliestPaint === null || notes[0].rafTime <= earliestPaint + 2);
      const entry = {
        theme, window: width, how, notes: total, notesWhileHeld, heldMessages, deliveredHeldMessages, heldMs,
        light: lightCount, lightMs, dark: darkCount, withoutBody,
        installedBeforePage, firstNoteBeforePaint, earliestPaint, firstNote: notes[0] ?? null,
        picturesTaken, picturesKept, picturesWhileHeld, pictureWhileHeld: picturesWhileHeld > 0,
        pictureWhileFrameWithoutRows, ...pictureLightFields, ...(seriesTimedOut && { seriesTimedOut: true }), pictures,
      };
      openings.push(entry);
      console.log(`opening ${label}: ${total} notes (${notesWhileHeld} while held, held=${heldMessages} for ${heldMs}ms), ${lightCount} light, ${lightMs} ms light, ${picturesTaken} pictures (${picturesKept} kept, whileHeld=${picturesWhileHeld}, frameWithoutRows=${pictureWhileFrameWithoutRows}, maxLight=${pictureLightFields.highestLightPercent}%, skipped=${pictureLightFields.blankPicturesSkipped})`);
      if (total === 0) openingProblems.push(`${label}: no animation-frame notes recorded`);
      else if (!installedBeforePage || !firstNoteBeforePaint) openingProblems.push(`${label}: first note came too late (${JSON.stringify({ readyStateAtInstall: recorder?.readyStateAtInstall, hadBodyAtInstall: recorder?.hadBodyAtInstall, scriptsAtInstall: recorder?.scriptsAtInstall, firstRafTime: notes[0]?.rafTime, earliestPaint })})`);
      if (heldMessages < 1) openingProblems.push(`${label}: no message from the app was held back`);
      if (notesWhileHeld < 5) openingProblems.push(`${label}: only ${notesWhileHeld} notes were taken while messages were held (need at least 5)`);
      if (theme === 'dark' && takePictures && picturesWhileHeld < 1) openingProblems.push(`${label}: no picture was taken while messages were held`);
      if (theme === 'dark') {
        if (lightCount > 0) openingProblems.push(`${label}: ${lightCount} of ${total} notes were light (${lightMs} ms light)`);
        if (!notes.some(note => note.hasBody && isOpaque(note.bodyBg) && isDark(note.bodyBg) && note.colorScheme === 'dark')) {
          openingProblems.push(`${label}: never observed a painted dark frame`);
        }
      } else {
        if (darkCount > 0) openingProblems.push(`${label}: ${darkCount} of ${total} notes were dark`);
        const nonLightBody = notes.filter(note => note.hasBody && !(isOpaque(note.bodyBg) && !isDark(note.bodyBg) && note.colorScheme === 'light'));
        if (nonLightBody.length > 0) openingProblems.push(`${label}: ${nonLightBody.length} notes with body were not light`);
        if (!notes.some(note => note.hasBody)) openingProblems.push(`${label}: never observed a painted light body`);
      }
    };
    await checkOpening({ theme: 'dark', width: 1440, height: 1000, how: 'click', takePictures: true });
    await checkOpening({ theme: 'dark', width: 1440, height: 1000, how: 'address', takePictures: true });
    await checkOpening({ theme: 'dark', width: 390, height: 844, how: 'address', takePictures: true });
    await checkOpening({ theme: 'dark', width: 390, height: 844, how: 'click', takePictures: true });
    await checkOpening({ theme: 'light', width: 390, height: 844, how: 'address', takePictures: false });
  } finally {
    await firefox.removePreloadScript(preload).catch(() => {});
  }
  step({ step: 'opening theme from the first picture', openings });
  step3bOpenings = null;
  assert.deepEqual(openingProblems, [], `opening theme check failed:\n${openingProblems.join('\n')}`);

  // 3c. Late Paseo first message (`{ __paseoHtmlFrame: { type: "ready" } }`, held by 200 ms), light theme, 1440 wide:
  // 1) Late on every load -> readable give-up sentence after exactly 3 reloads, no frame on screen, no 4th reload in 2 s.
  // 2) Late on the first load only -> close and reopen from the side bar, all rows after 1..3 reloads, no sentence,
  //    and the same frame stays through the next reading of the list.
  const LATE_READY_DELAY_MS = 200;
  // Tells a message that was really held from one let through or dropped at once (0 to 1 ms). Not the 50 ms that Paseo
  // 0.22.4 waits after the load of its frame: the hold begins at the message, not at the load, so a right run can measure
  // about that or less. Measured in three runs: 57 57 64 52, 75 86 93 50, 60 64 55 52 ms.
  const HELD_AT_LEAST_MS = 25;
  const latePreload = await firefox.addPreloadScript(makeLateReadyPreload({ delayMs: LATE_READY_DELAY_MS, mode: 'none' }));
  try {
    await firefox.size(1440, 1000);
    await firefox.open(`${app}/favicon.ico`);
    await setTheme('light');
    await firefox.open(app);
    await firefox.until(hasItem, 'late first message (every load): Room requests item in the side bar', 60000);

    // Part 1: late on every load.
    await firefox.run(`window.__lateReady.beginOpening(${JSON.stringify({ delayMs: LATE_READY_DELAY_MS, mode: 'every' })})`);
    await firefox.click('[data-check="item"]');
    try {
      await firefox.until(
        () => firefox.run(`window.__lateReady.findGiveUp(${JSON.stringify(FRAME_GIVE_UP_MESSAGE)})`),
        'late first message (every load): give-up sentence to appear',
        20000,
      );
    } catch (error) {
      // Without the sentence, say what was held: a message of Paseo that is no longer recognised is not a broken repair.
      const snap = await firefox.run(`window.__lateReady.snapshot()`).catch(() => null);
      if (!snap) throw error;
      assert.ok(snap.heldCount >= 1, `late first message (every load): no Paseo ready message was held back (${error.message}; ${JSON.stringify(snap)})`);
      throw new Error(`${error.message} (${JSON.stringify(snap)})`, { cause: error });
    }
    const snapAtGiveUp = await firefox.run(`window.__lateReady.snapshot()`);
    await delay(2000);
    const snapAfter2s = await firefox.run(`window.__lateReady.snapshot()`);
    const readability = await firefox.run(`window.__lateReady.measureGiveUp(${JSON.stringify(FRAME_GIVE_UP_MESSAGE)})`);

    assert.ok(snapAfter2s.heldCount >= 1, 'late first message (every load): no Paseo ready message was held back');
    assert.ok(snapAfter2s.heldDurationsMs.every(ms => ms >= HELD_AT_LEAST_MS), `late first message (every load): expected every message held for at least ${HELD_AT_LEAST_MS} ms, got ${JSON.stringify(snapAfter2s.heldDurationsMs)}`);
    assert.equal(snapAfter2s.heldCount, snapAfter2s.loads.length, `late first message (every load): expected one held message for each load, got ${snapAfter2s.heldCount} held and ${snapAfter2s.loads.length} loads`);
    assert.equal(snapAtGiveUp.reloads, 3, `late first message (every load): expected exactly 3 reloads before giving up, got ${snapAtGiveUp.reloads}`);
    assert.equal(snapAfter2s.reloads, 3, `late first message (every load): expected no fourth reload in the 2 seconds after giving up, got ${snapAfter2s.reloads}`);
    assert.equal(snapAfter2s.activeFrames, 0, `late first message (every load): expected no frame of ours mounted after giving up, got ${snapAfter2s.activeFrames}`);
    assert.equal(snapAfter2s.visibleFrames, 0, `late first message (every load): expected no visible frame on screen after giving up, got ${snapAfter2s.visibleFrames}`);
    assert.equal(readability.found, true, 'late first message (every load): give-up sentence was not found');
    assert.equal(readability.text, FRAME_GIVE_UP_MESSAGE, `late first message (every load): unexpected give-up sentence text (${JSON.stringify(readability.text)})`);
    assert.equal(readability.visible, true, `late first message (every load): give-up sentence is not visible (${JSON.stringify(readability)})`);
    assert.equal(readability.insideWindow, true, `late first message (every load): give-up sentence lies outside the window (${JSON.stringify(readability)})`);
    assert.ok(readability.contrast >= 4.5, `late first message (every load): give-up sentence contrast ${readability.contrast} is below 4.5 (${JSON.stringify(readability)})`);

    // Part 2: late on the first load only -> close and reopen from the side bar.
    const closeBtn = '[data-testid="plugin-surface-close"]';
    await firefox.until(
      () => firefox.run(`Boolean(document.querySelector(${JSON.stringify(closeBtn)}))`),
      'late first message (first load only): close button on the give-up page',
      10000,
    );
    await firefox.click(closeBtn);
    await firefox.until(
      () => firefox.run(`!document.querySelector('[data-testid="plugin-surface-title"]') && !document.querySelector('[data-testid="rooms-frame-give-up"]')`),
      'late first message (first load only): Room requests page to close',
      15000,
    );
    await firefox.until(hasItem, 'late first message (first load only): Room requests item in the side bar after close', 30000);
    await firefox.run(`window.__lateReady.beginOpening(${JSON.stringify({ delayMs: LATE_READY_DELAY_MS, mode: 'first' })})`);
    await firefox.click('[data-check="item"]');

    const recoveredPage = await firefox.until(async () => {
      for (const { context } of await firefox.frames().catch(() => [])) {
        if (await firefox.run(`document.querySelectorAll('.msg-card').length === 18`, context).catch(() => false)) return context;
      }
      return null;
    }, 'late first message (first load only): all 18 rows to appear after reload', 30000);

    const marker = 'late-ready-part2-frame';
    await firefox.run(`(window.__lateReadyFrameMarker = ${JSON.stringify(marker)})`, recoveredPage);
    await delay(500);
    const snapAtRows = await firefox.run(`window.__lateReady.snapshot()`);
    const sentenceAtRows = await firefox.run(`window.__lateReady.findGiveUp(${JSON.stringify(FRAME_GIVE_UP_MESSAGE)})`);
    assert.equal(sentenceAtRows, false, 'late first message (first load only): give-up sentence was shown when rows should have loaded');
    assert.ok(snapAtRows.heldCount >= 1, 'late first message (first load only): no Paseo ready message was held back');
    assert.ok(snapAtRows.heldDurationsMs.every(ms => ms >= HELD_AT_LEAST_MS), `late first message (first load only): expected every message held for at least ${HELD_AT_LEAST_MS} ms, got ${JSON.stringify(snapAtRows.heldDurationsMs)}`);
    assert.ok(snapAtRows.reloads >= 1 && snapAtRows.reloads <= 3, `late first message (first load only): expected 1 to 3 reloads, got ${snapAtRows.reloads}`);
    assert.equal(snapAtRows.activeFrames, 1, `late first message (first load only): expected 1 active frame after recovery, got ${snapAtRows.activeFrames}`);

    const loadsAtRows = snapAtRows.loads.length;
    const viewsAtRows = Math.max(1, snapAtRows.loads.at(-1)?.viewCount ?? 0);

    const snapAfterNextRead = await firefox.until(async () => {
      const snap = await firefox.run(`window.__lateReady.snapshot()`);
      const lastLoad = snap.loads.at(-1);
      if (snap.loads.length > loadsAtRows || lastLoad?.wentAtMs !== null) {
        throw new Error(`late first message (first load only): frame was replaced before the next reading of the list (${JSON.stringify(snap)})`);
      }
      return (lastLoad?.viewCount ?? 0) >= viewsAtRows + 1 ? snap : null;
    }, 'late first message (first load only): next reading of the list on the same frame', 45000);

    const afterNextRead = await firefox.run(
      `({ marker: window.__lateReadyFrameMarker ?? null, rows: document.querySelectorAll('.msg-card').length })`,
      recoveredPage,
    );
    const sentenceAfterNextRead = await firefox.run(`window.__lateReady.findGiveUp(${JSON.stringify(FRAME_GIVE_UP_MESSAGE)})`);
    assert.equal(snapAfterNextRead.loads.length, loadsAtRows, `late first message (first load only): frame load count changed during next reading (${loadsAtRows} -> ${snapAfterNextRead.loads.length})`);
    assert.equal(snapAfterNextRead.activeFrames, 1, `late first message (first load only): expected 1 active frame after next reading, got ${snapAfterNextRead.activeFrames}`);
    assert.equal(afterNextRead.marker, marker, `late first message (first load only): frame marker lost after next reading (${JSON.stringify(afterNextRead)})`);
    assert.equal(afterNextRead.rows, 18, `late first message (first load only): expected 18 rows after next reading, got ${afterNextRead.rows}`);
    assert.equal(sentenceAfterNextRead, false, 'late first message (first load only): give-up sentence appeared after next reading');

    step({
      step: 'page loaded again after a late first message',
      everyLoad: {
        configuredDelayMs: LATE_READY_DELAY_MS,
        heldCount: snapAfter2s.heldCount,
        heldDurationsMs: snapAfter2s.heldDurationsMs,
        heldMessages: snapAfter2s.heldMessages,
        loads: snapAfter2s.loads.length,
        reloads: snapAfter2s.reloads,
        reloadsAtGiveUp: snapAtGiveUp.reloads,
        activeFrames: snapAfter2s.activeFrames,
        visibleFrames: snapAfter2s.visibleFrames,
        readability,
      },
      firstLoadOnly: {
        configuredDelayMs: LATE_READY_DELAY_MS,
        heldCount: snapAfterNextRead.heldCount,
        heldDurationsMs: snapAfterNextRead.heldDurationsMs,
        heldMessages: snapAfterNextRead.heldMessages,
        loads: snapAfterNextRead.loads.length,
        reloads: snapAfterNextRead.reloads,
        viewsAtRows,
        viewsAfterNextRead: snapAfterNextRead.loads.at(-1)?.viewCount ?? null,
        sameFrame: true,
        rows: afterNextRead.rows,
      },
    });
  } finally {
    await firefox.run(`window.__lateReady?.disable?.()`).catch(() => {});
    await firefox.removePreloadScript(latePreload).catch(() => {});
  }

  // 3d. The cover over the frame, light theme, 1440 wide: it goes away when our page says it is drawn; a click passes through
  // it; when that word never comes, it goes away by its time; and there is none beside the give-up sentence.
  const COVER = '[data-testid="rooms-frame-cover"]', COVER_MARGIN_MS = 2000;
  // After the word of the page the screen only has to draw itself once: in two runs the whole time from the coming of the
  // cover to its going, the word included, was 50 and 52 ms. A cover that goes only by its time was there 2963 and 2979 ms.
  // 500 ms leaves a slow computer about ten times what was measured and still tells the two apart.
  const COVER_WORD_MARGIN_MS = 500, COVER_OPENINGS = 3;
  // In the top window, before the app's own listeners: notes when a cover comes and goes and when the page's second message
  // comes, and holds that message back for good when `hold` is set.
  const COVER_RECORDER = `function () {
    let isTop = false;
    try { isTop = window === window.top; } catch {}
    if (!isTop || window.__cover) return;
    const state = window.__cover = { hold: false, held: 0, said: 0, came: 0, cameAt: null, saidAt: null, goneAt: null };
    window.addEventListener('message', event => {
      if (event.data?.type !== 'drawn') return;
      state.said++;
      state.saidAt = Date.now();
      if (state.hold) { state.held++; event.stopImmediatePropagation(); }
    }, true);
    const hasCover = node => node.nodeType === 1 && (node.matches(${JSON.stringify(COVER)}) || Boolean(node.querySelector(${JSON.stringify(COVER)})));
    new MutationObserver(records => {
      for (const { addedNodes, removedNodes } of records) {
        for (const node of addedNodes) if (hasCover(node)) { state.came++; state.cameAt = Date.now(); state.saidAt = null; state.goneAt = null; }
        for (const node of removedNodes) if (hasCover(node)) state.goneAt = Date.now();
      }
    }).observe(document, { childList: true, subtree: true });
  }`;
  const covers = () => firefox.run(`document.querySelectorAll(${JSON.stringify(COVER)}).length`);
  const coverRecord = () => firefox.run('window.__cover');
  const coverGone = (what, timeoutMs) => firefox.until(async () => await covers() === 0, what, timeoutMs);
  const summary = `[data-row="${ids.pump}/2"] summary`, isOpen = `document.querySelector('[data-row="${ids.pump}/2"] .msg-details').open`;
  // A click at a place in the window, as a mouse makes it: whatever lies over the frame gets it first.
  const clickThroughWindow = async context => {
    const inFrame = await firefox.run(`(() => { const element = document.querySelector(${JSON.stringify(summary)}); element.scrollIntoView({ block: 'nearest' }); const box = element.getBoundingClientRect(); return { x: box.x + box.width / 2, y: box.y + box.height / 2 }; })()`, context);
    const frameAt = await firefox.run(`(() => { const box = [...document.querySelectorAll('iframe:not([inert]):not([aria-hidden="true"])')].map(item => item.getBoundingClientRect()).find(item => item.width > 0 && item.height > 0); return { x: box.x, y: box.y }; })()`);
    const spot = { x: Math.round(frameAt.x + inFrame.x), y: Math.round(frameAt.y + inFrame.y) };
    await firefox.send('input.performActions', { context: firefox.tab, actions: [{ type: 'pointer', id: 'mouse', actions: [{ type: 'pointerMove', ...spot }, { type: 'pointerDown', button: 0 }, { type: 'pointerUp', button: 0 }] }] });
  };
  const openFromSideBar = async (hold = false) => {
    await firefox.open(`${app}/favicon.ico`);
    await setTheme('light');
    await firefox.open(app);
    await firefox.until(hasItem, 'cover goes away: Room requests item in the side bar', 60000);
    await firefox.run(`(window.__cover.hold = ${hold})`);
    await firefox.click('[data-check="item"]');
  };
  const coverPreload = await firefox.addPreloadScript(COVER_RECORDER);
  let coverLatePreload = null;
  try {
    await firefox.size(1440, 1000);

    // The page says it is drawn.
    await openFromSideBar();
    let shown = await findPage();
    await coverGone('cover goes away: cover gone after the rows came', FRAME_COVER_MS + COVER_MARGIN_MS);
    // On a slow computer the cover can go by its time before the word comes, so the word is waited for.
    const drawn = await firefox.until(async () => { const record = await coverRecord(); return record.saidAt !== null && record; }, 'cover goes away: the page to say that it is drawn', 30000);
    assert.ok(drawn.came >= 1, 'cover goes away: there was never a cover over the frame');
    for (const time of ['cameAt', 'saidAt', 'goneAt']) assert.equal(typeof drawn[time], 'number', `cover goes away: ${time} was not noted (${JSON.stringify(drawn)})`);
    const wordAfterMs = drawn.saidAt - drawn.cameAt, goneAfterWordMs = drawn.goneAt - drawn.saidAt, drawnAfterMs = drawn.goneAt - drawn.cameAt;
    assert.ok(wordAfterMs < FRAME_COVER_MS - 2 * COVER_WORD_MARGIN_MS, `cover goes away: this computer is too slow to tell what took the cover away: the page said that it is drawn ${wordAfterMs} ms after the cover came, too near or past the limit of ${FRAME_COVER_MS} ms`);
    assert.ok(goneAfterWordMs >= 0, `cover goes away: the cover went before the page said that it is drawn (${JSON.stringify(drawn)})`);
    assert.ok(goneAfterWordMs <= COVER_WORD_MARGIN_MS, `cover goes away: the cover went only by its time, not by the word of the page: ${goneAfterWordMs} ms after the word (${JSON.stringify(drawn)})`);
    assert.ok(drawnAfterMs < FRAME_COVER_MS - COVER_WORD_MARGIN_MS, `cover goes away: the cover went ${drawnAfterMs} ms after it came, too near its limit of ${FRAME_COVER_MS} ms`);
    await clickThroughWindow(shown);
    await firefox.until(() => firefox.run(isOpen, shown), 'cover goes away: a mouse click on a row to work', 5000);

    // Its second message is held back for good. A click counts when it reached the page before the cover went; where the
    // cover had gone first, the computer was too slow and the page is opened again.
    let openings = 0, under = false;
    const tooSlow = [];
    while (!under) {
      assert.ok(openings < COVER_OPENINGS, `cover goes away: this computer is too slow to click under the cover: at each of ${COVER_OPENINGS} openings the cover had gone first (${JSON.stringify(tooSlow)})`);
      openings++;
      await openFromSideBar(true);
      shown = await findPage();
      await firefox.run(`(() => { window.__clickedAt = null; document.addEventListener('click', () => { window.__clickedAt = Date.now(); }, { capture: true, once: true }); })()`, shown);
      // Read in one go, so that the cover cannot go between the questions.
      const seen = await firefox.run(`(() => {
        const cover = document.querySelector(${JSON.stringify(COVER)});
        if (!cover) return null;
        const box = element => { const { left, top, right, bottom, width, height } = element.getBoundingClientRect(); return { left, top, right, bottom, width, height }; };
        const style = getComputedStyle(cover);
        const frame = [...document.querySelectorAll('iframe:not([inert]):not([aria-hidden="true"])')].map(box).find(item => item.width > 0 && item.height > 0) ?? null;
        return { cover: box(cover), frame, background: style.backgroundColor, opacity: style.opacity, visibility: style.visibility, behind: getComputedStyle(cover.parentElement).backgroundColor };
      })()`);
      if (!seen) { tooSlow.push(await coverRecord()); continue; }
      assert.ok(seen.frame && seen.cover.left <= seen.frame.left + 1 && seen.cover.top <= seen.frame.top + 1 && seen.cover.right >= seen.frame.right - 1 && seen.cover.bottom >= seen.frame.bottom - 1,
        `cover goes away: the cover does not cover the frame (${JSON.stringify(seen)})`);
      assert.ok(/^rgb\(\d+, \d+, \d+\)$/.test(seen.background) && seen.opacity === '1' && seen.visibility === 'visible' && seen.background === seen.behind,
        `cover goes away: the cover is not opaque in the colour of the screen behind it (${JSON.stringify(seen)})`);
      await clickThroughWindow(shown);
      // A cover that takes the click keeps it from the page for good, however fast the computer is.
      const clickedAt = await firefox.until(() => firefox.run('window.__clickedAt', shown), 'cover goes away: a click under the cover to reach the page', 2000);
      assert.equal(typeof clickedAt, 'number', 'cover goes away: the time of the click was not noted');
      const record = await coverRecord();
      under = record.goneAt === null || clickedAt < record.goneAt;
      if (!under) tooSlow.push({ clickedAt, ...record });
    }
    await firefox.until(() => firefox.run(isOpen, shown), 'cover goes away: a click under the cover to reach the page', 2000);
    await coverGone('cover goes away: a page that never says it is drawn to become free', FRAME_COVER_MS + COVER_MARGIN_MS);
    const held = await coverRecord();
    assert.ok(held.held >= 1, 'cover goes away: no second message of the page was held back');
    for (const time of ['cameAt', 'goneAt']) assert.equal(typeof held[time], 'number', `cover goes away: ${time} was not noted (${JSON.stringify(held)})`);
    const freeAfterMs = held.goneAt - held.cameAt;
    assert.ok(freeAfterMs <= FRAME_COVER_MS + COVER_MARGIN_MS, `cover goes away: the page became free only after ${freeAfterMs} ms`);
    await clickThroughWindow(shown);
    await firefox.until(async () => !await firefox.run(isOpen, shown), 'cover goes away: a click to work after the time of the cover', 5000);

    // Giving up: every first message of Paseo comes late.
    coverLatePreload = await firefox.addPreloadScript(makeLateReadyPreload({ delayMs: LATE_READY_DELAY_MS, mode: 'none' }));
    await firefox.open(`${app}/favicon.ico`);
    await firefox.open(app);
    await firefox.until(hasItem, 'cover goes away: Room requests item in the side bar before giving up', 60000);
    await firefox.run(`window.__lateReady.beginOpening(${JSON.stringify({ delayMs: LATE_READY_DELAY_MS, mode: 'every' })})`);
    await firefox.click('[data-check="item"]');
    await firefox.until(() => firefox.run(`window.__lateReady.findGiveUp(${JSON.stringify(FRAME_GIVE_UP_MESSAGE)})`), 'cover goes away: give-up sentence to appear', 20000);
    assert.ok((await coverRecord()).came >= 1, 'cover goes away: there was no cover before the give-up sentence');
    assert.equal(await covers(), 0, 'cover goes away: a cover stands beside the give-up sentence');

    step({ step: 'cover goes away', wordAfterMs, goneAfterWordMs, drawnAfterMs, heldBackFreeAfterMs: freeAfterMs, openingsForClickUnderCover: openings, coverLimitMs: FRAME_COVER_MS, wordMarginMs: COVER_WORD_MARGIN_MS });
  } finally {
    await firefox.run(`window.__lateReady?.disable?.()`).catch(() => {});
    if (coverLatePreload) await firefox.removePreloadScript(coverLatePreload).catch(() => {});
    await firefox.removePreloadScript(coverPreload).catch(() => {});
  }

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
  if (firefox) {
    const frames = await inspectAllFrames(firefox).catch(() => []);
    Object.assign(evidence, {
      page: await firefox.run('({ address: location.href, text: document.body.innerText.slice(0, 3000) })').catch(String),
      frames,
      ...(step3bOpenings && { openings: step3bOpenings }),
      console: firefox.logs.slice(0, 40),
      firefox: { closed: firefox.closed ?? null, last: firefox.last, stderr: firefox.stderr },
    });
  }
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
