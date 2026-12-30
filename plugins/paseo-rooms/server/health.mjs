// The plugin's health file, contract v1: contract/incident-contract-v1.md.
import { lstatSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { codeOf, failure } from './failure.mjs';
import { writeFileAtomically } from './files.mjs';
import { checkHealth, healthFile, incidentsRoot, isInstance, readHealth } from './incidents.mjs';
import { VERSION } from './version.mjs';

export const PRODUCER = 'paseo-rooms';
/** The plugin's key in Paseo's settings: the id in paseo-plugin.json. */
const PLUGIN_ID = 'paseo-rooms';

/** Paseo's home folder, found as Paseo finds it. The daemon sets PASEO_HOME for itself and so for its plugins. */
export function paseoHome(env) {
  return path.resolve((env.PASEO_HOME ?? '~/.paseo').replace(/^~(?=\/|$)/, () => homedir()));
}

export function serverId(home) {
  let id;
  try { id = readFileSync(path.join(home, 'server-id'), 'utf8').trim(); } catch { /* the same error below */ }
  if (!isInstance(id)) throw failure('no_server_id', 'Paseo\'s server-id file is missing or cannot name a folder.');
  return id;
}

/**
 * Whether Paseo still wants this plugin to run. Paseo saves a removal or a disable before it stops the
 * plugin. The file also holds secrets: nothing from it is kept or logged.
 */
function isConfigured(home) {
  let config;
  try { config = JSON.parse(readFileSync(path.join(home, 'config.json'), 'utf8')); } catch { /* the same error below */ }
  if (config === null || typeof config !== 'object' || Array.isArray(config)) throw failure('paseo_settings_unreadable', 'Paseo\'s config.json cannot be read.');
  const entry = config.plugins?.[PLUGIN_ID];
  return config.pluginsEnabled === true && Boolean(entry) && entry.enabled !== false;
}

/** Creates the instance folder, or one in it. A link below the root is refused, because no reader follows one. */
export function prepareFolder(root, instance, ...inside) {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  let folder = root;
  for (const name of ['producers', PRODUCER, instance, ...inside]) {
    folder = path.join(folder, name);
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    if (!lstatSync(folder).isDirectory()) throw failure('unsafe_incidents_folder', `${folder} must be a directory, not a link.`);
  }
}

/**
 * The plugin's tick: evaluates every seat and then writes the health file. A problem with the file is
 * logged and never stops the polling.
 */
export class Health {
  static tickSeconds = 60;
  #timer = null;
  #stopped = false;
  #reported = null;
  /** The health that the process before this one left, or null. Read before the first tick replaces it. */
  previous = null;

  /** @param seats evaluates every seat and returns the contract's list of seats. It gets the state that the file will have. */
  constructor({ env, daemon, seats, startedAt = new Date().toISOString(), log = () => {} }) {
    Object.assign(this, { seats, log, tickSeconds: Health.tickSeconds, startedAt, home: daemon?.daemon_home ?? paseoHome(env), root: null, instance: null });
    try {
      const root = incidentsRoot({ env }), instance = daemon?.server_id ?? serverId(this.home);
      Object.assign(this, { root, instance });
    } catch (error) { log(`writes no health file code=${codeOf(error)}`); return; }
    const { value, errors } = readHealth(this.root, PRODUCER, this.instance);
    if (errors.length > 0) log(`the old health file was not valid: ${errors.join(', ')}`);
    this.previous = value;
  }

  /** Writes the first health file at once and then one after each tick. */
  start() {
    if (this.#stopped || this.instance === null) return;
    if (this.previous) this.log(`no checks from ${this.previous.last_tick} to ${this.startedAt}`);
    this.#tick('active');
    // unref: a tick alone keeps no process alive, so a missing stop shows at once.
    this.#timer = setInterval(() => this.#tick('active'), this.tickSeconds * 1000).unref();
  }

  /**
   * Ends the ticks. If the plugin was removed or disabled, a last one retires the instance, so that
   * nobody is alerted about it. Synchronous, because Paseo ends a stopping process after two seconds.
   */
  stop() {
    if (this.#stopped) return;
    this.#stopped = true;
    clearInterval(this.#timer);
    if (this.instance === null) return;
    let configured;
    try { configured = isConfigured(this.home); }
    catch (error) { this.log(`could not tell whether the plugin was removed code=${codeOf(error)}`); return; }
    if (!configured) this.#tick('retired');
  }

  #tick(state) {
    try {
      const seats = this.seats(state), health = {
        schema: 1, producer: PRODUCER, instance: this.instance, version: VERSION, state,
        started_at: this.startedAt, last_tick: new Date().toISOString(), tick_interval_s: this.tickSeconds, seats,
      };
      // Readers skip a file that breaks the contract, and with it every seat. The old one at least goes stale.
      const errors = checkHealth(health);
      if (errors.length > 0) throw failure('invalid_health', errors.join(', '));
      prepareFolder(this.root, this.instance);
      writeFileAtomically(healthFile(this.root, PRODUCER, this.instance), `${JSON.stringify(health, null, 2)}\n`);
      this.#reported = null;
    } catch (error) {
      const code = codeOf(error);
      if (code !== this.#reported) this.log(`the health file was not written code=${code}${code === 'invalid_health' ? ` ${error.message}` : ''}`);
      this.#reported = code;
    }
  }
}
