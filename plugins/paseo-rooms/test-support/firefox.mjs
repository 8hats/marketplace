// Drives a headless Firefox over WebDriver BiDi, for the checks of the page in `scripts`. It needs no npm package.
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';

/** Every process that descends from one. */
function family(pid) {
  const parents = new Map(readdirSync('/proc').filter(name => /^\d+$/.test(name)).flatMap(name => {
    try { return [[Number(name), Number(readFileSync(`/proc/${name}/stat`, 'utf8').split(') ').at(-1).split(' ')[1])]]; } catch { return []; }
  }));
  const isBelow = child => { for (let at = child; at > 1; at = parents.get(at)) if (at === pid) return true; return false; };
  return [...parents.keys()].filter(isBelow);
}

export class Firefox {
  #next = 0;
  #open = new Map();
  /** Why no further answer can come, once the connection has ended. */
  closed;
  /** The beginning of the last message from Firefox, and the end of what it wrote to stderr: they show why a connection ended. */
  last = '';
  stderr = '';
  /** Errors and messages that pages wrote to the console. */
  logs = [];

  static async start(binary = process.env.FIREFOX_BIN ?? '/usr/bin/firefox') {
    const self = new Firefox();
    self.profile = mkdtempSync('/var/tmp/paseo-rooms-firefox-');
    // One process for pages, and nothing that asks the network by itself.
    const settings = { 'dom.ipc.processCount': 1, 'dom.ipc.processCount.webIsolated': 1, 'fission.autostart': false, 'dom.ipc.processPrelaunch.enabled': false, 'layers.gpu-process.enabled': false, 'media.rdd-process.enabled': false,
      'network.process.enabled': false, 'media.utility-process.enabled': false, 'extensions.webextensions.remote': false, 'app.update.enabled': false, 'network.captive-portal-service.enabled': false,
      'network.connectivity-service.enabled': false, 'browser.safebrowsing.malware.enabled': false, 'browser.safebrowsing.phishing.enabled': false, 'toolkit.telemetry.enabled': false, 'datareporting.policy.dataSubmissionEnabled': false,
      'browser.aboutwelcome.enabled': false, 'browser.newtabpage.enabled': false, 'services.settings.server': 'data:,', 'extensions.getAddons.cache.enabled': false };
    writeFileSync(path.join(self.profile, 'user.js'), Object.entries(settings).map(([key, value]) => `user_pref(${JSON.stringify(key)}, ${JSON.stringify(value)});\n`).join(''));
    self.child = spawn(binary, ['--headless', '--no-remote', '--profile', self.profile, '--remote-debugging-port=0', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'], env: { PATH: '/usr/bin:/bin', HOME: self.profile, LANG: 'C.UTF-8', TZ: 'UTC' } });
    self.ended = once(self.child, 'exit');
    const url = await new Promise((resolve, reject) => {
      let text = '';
      const timer = setTimeout(() => reject(new Error(`Firefox did not start: ${text}`)), 60000);
      self.child.stderr.on('data', chunk => { text += chunk; self.stderr = `${self.stderr}${chunk}`.slice(-2000); const found = /WebDriver BiDi listening on (ws:\/\/\S+)/.exec(text); if (found) { clearTimeout(timer); resolve(found[1]); } });
      self.child.once('error', reject);
    });
    self.socket = new WebSocket(`${url}/session`);
    await new Promise((resolve, reject) => { self.socket.onopen = resolve; self.socket.onerror = () => reject(new Error('No connection to Firefox')); });
    self.socket.onerror = ({ message }) => { self.closed ??= `The connection to Firefox failed: ${message}`; };
    self.socket.onclose = ({ code, reason }) => {
      self.closed = `${self.closed ?? 'Firefox closed the connection'} (${code}${reason && ` ${reason}`})`;
      for (const { method, reject } of self.#open.values()) reject(new Error(`${self.closed}, no answer to ${method}`));
      self.#open.clear();
    };
    self.socket.onmessage = ({ data }) => {
      self.last = `${data.length} characters: ${data.slice(0, 300)}`;
      const { id, type, result, error, message, method, params } = JSON.parse(data), waiting = self.#open.get(id);
      if (method === 'log.entryAdded') self.logs.push(`${params.level}: ${params.text}`);
      if (!waiting) return;
      self.#open.delete(id);
      if (type === 'error') waiting.reject(new Error(`${error}: ${message}`)); else waiting.resolve(result);
    };
    await self.send('session.new', { capabilities: {} });
    await self.send('session.subscribe', { events: ['log.entryAdded'] });
    self.tab = (await self.send('browsingContext.getTree', {})).contexts[0].context;
    return self;
  }

  /** Never waits without an end: a closed connection or a minute without an answer is an error that names the method. */
  send(method, params) {
    if (this.closed) return Promise.reject(new Error(`${this.closed}, ${method} not sent`));
    const id = ++this.#next, answer = Promise.withResolvers();
    const timer = setTimeout(() => { this.#open.delete(id); answer.reject(new Error(`Firefox did not answer ${method} within a minute`)); }, 60000);
    this.#open.set(id, { method, ...answer });
    this.socket.send(JSON.stringify({ id, method, params }));
    return answer.promise.finally(() => clearTimeout(timer));
  }
  get processes() { return family(this.child.pid).length; }
  open(url, wait = 'complete') { return this.send('browsingContext.navigate', { context: this.tab, url, wait }); }
  size(width, height) { return this.send('browsingContext.setViewport', { context: this.tab, viewport: { width, height } }); }
  /** Installs a function that Firefox runs in every new page and frame before its own scripts. Returns its id. */
  async addPreloadScript(functionDeclaration) { return (await this.send('script.addPreloadScript', { functionDeclaration })).script; }
  removePreloadScript(script) { return this.send('script.removePreloadScript', { script }); }
  /** The frames inside the tab, from the outside in. */
  async frames() {
    const all = [], walk = items => { for (const item of items ?? []) { all.push(item); walk(item.children); } };
    walk((await this.send('browsingContext.getTree', { root: this.tab })).contexts[0].children);
    return all;
  }
  /** Runs an expression in a page and returns its value. Its value must be JSON. */
  async run(expression, context = this.tab) {
    const { type, result, exceptionDetails } = await this.send('script.evaluate', { expression: `(async () => JSON.stringify(await (${expression})) ?? 'null')()`, target: { context }, awaitPromise: true });
    if (type === 'exception') throw new Error(exceptionDetails.text);
    return JSON.parse(result.value);
  }
  /** Like `until` in storage.mjs, but asks only four times a second: the connection ends after its 4097th answer (seen with Firefox 153). */
  async until(check, what, timeoutMs = 5000) {
    for (const end = Date.now() + timeoutMs; Date.now() < end; await delay(250)) {
      const value = await check();
      if (value) return value;
    }
    throw new Error(`Timed out waiting for ${what}`);
  }
  /** A real click at the middle of an element, as a person does it. */
  async click(selector, context = this.tab) {
    const spot = await this.run(`(() => { const element = document.querySelector(${JSON.stringify(selector)}); element.scrollIntoView({ block: 'center' }); const box = element.getBoundingClientRect(); return { x: Math.round(box.x + box.width / 2), y: Math.round(box.y + box.height / 2) }; })()`, context);
    await this.send('input.performActions', { context, actions: [{ type: 'pointer', id: 'mouse', actions: [{ type: 'pointerMove', ...spot }, { type: 'pointerDown', button: 0 }, { type: 'pointerUp', button: 0 }] }] });
  }
  /** Keys that are held together, such as Control and v. */
  async press(keys, context = this.tab) {
    await this.send('input.performActions', { context, actions: [{ type: 'key', id: 'keys', actions: [...keys.map(value => ({ type: 'keyDown', value })), ...keys.toReversed().map(value => ({ type: 'keyUp', value }))] }] });
  }
  async type(text, context = this.tab) {
    await this.send('input.performActions', { context, actions: [{ type: 'key', id: 'keys', actions: [...text].flatMap(value => [{ type: 'keyDown', value }, { type: 'keyUp', value }]) }] });
  }
  async screenshot() { return Buffer.from((await this.send('browsingContext.captureScreenshot', { context: this.tab, origin: 'viewport' })).data, 'base64'); }
  async picture(file) { writeFileSync(file, await this.screenshot()); }

  async stop() {
    await this.send('browser.close', {}).catch(() => {});
    const timer = setTimeout(() => this.child.kill('SIGKILL'), this.closed ? 0 : 10000);
    await this.ended;
    clearTimeout(timer);
    rmSync(this.profile, { recursive: true, force: true });
  }
}
