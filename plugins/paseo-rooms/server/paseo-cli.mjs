import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readdirSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { cabinetNode, cabinetPaseo, trustedProgram } from './programs.mjs';
import { failure } from './failure.mjs';
import { writeFileAtomically } from './files.mjs';

/** Also the temporary name that a crash while the file was written leaves. */
const prompts = /^wake-.*\.txt(\..*\.tmp)?$/;
/** Ends the command by itself after this time, also if the plugin that started it was killed. */
const limit = ms => `data:text/javascript,setTimeout(()=>process.kill(process.pid,'SIGKILL'),${Number(ms)}).unref()`;

/** The command that came with the daemon, found as the daemon finds it. Paseo may name another one. */
function findCommand(env, entry, timeoutMs) {
  if (env.PASEO_CLI?.trim()) return [path.resolve(env.PASEO_CLI.trim())];
  // Not checked with Electron, so there only the wait of `doubtMs` covers a command that goes on.
  const options = process.versions.electron ? [] : ['--import', limit(timeoutMs)];
  try { return [process.execPath, ...options, createRequire(entry).resolve('@getpaseo/cli/bin/paseo')]; } catch { return null; }
}

/** The code in the CLI's JSON answer to a failed command. Its message may contain names and is dropped. */
function codeIn(stderr) {
  try { return /^[A-Z][A-Z_]{0,63}$/.exec(JSON.parse(stderr).error.code)?.[0]; } catch { return undefined; }
}

/**
 * The Paseo CLI, for the time before the first hook gives the plugin Paseo's API. It reads an agent's
 * state and history without opening the agent, and sends messages. It cannot give a message an id.
 *
 * Other users can read the arguments of a process, so these hold only options, paths and the agent's id.
 * The text goes through a private file. Nothing that the CLI prints reaches a log or an error.
 */
export class PaseoCli {
  #stopping = new AbortController();

  /** @param entry a file of the daemon's own installation. Paseo runs each plugin from one. */
  static find({ root, env = process.env, entry = process.argv[1], timeoutMs = 30000, cabinet = false, log = () => {} }) {
    if (cabinet) {
      if (!env.PASEO_HOME) return null;
      const script = cabinetPaseo(env.PASEO_CLI);
      if (!script) {
        log('paseo_cli_not_found: no safe system Paseo CLI was found. Wakes need the Paseo API.');
        return null;
      }
      const command = [cabinetNode(), '--import', limit(timeoutMs), script];
      return new PaseoCli({ root, env: { ...env, PATH: '/dev/null' }, command, timeoutMs, cabinet });
    }
    const command = findCommand(env, entry, timeoutMs);
    // Without a home the CLI would choose a daemon by itself, perhaps another one.
    return command && env.PASEO_HOME ? new PaseoCli({ root, env, command, timeoutMs }) : null;
  }

  /**
   * `doubtMs`: how long after its start a command may still deliver. Paseo's CLI needs up to 15 seconds to
   * find the daemon and 15 to connect, so this is enough also for a command that has no limit of its own.
   */
  constructor({ root, env, command, timeoutMs, cabinet = false }) {
    Object.assign(this, { command, cabinet, timeoutMs, doubtMs: timeoutMs + 15000, home: path.resolve(env.PASEO_HOME), directory: path.join(root, 'runtime') });
    // Not the daemon's whole environment: it can hold secrets, and PASEO_AGENT_ID would name a sender.
    this.env = { PATH: env.PATH, HOME: env.HOME, PASEO_HOME: this.home, ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}) };
    for (const name of readdirSync(this.directory).filter(name => prompts.test(name))) rmSync(path.join(this.directory, name), { force: true });
  }

  /** Ends a command in progress. Whether its message arrived is then unknown. */
  stop() { this.#stopping.abort(); }

  /** A part of what Paseo's API offers for an agent. */
  agent(id) {
    return {
      refresh: async () => {
        let found;
        try { found = await this.#run('inspect', '--json', '--home', this.home, id); }
        catch (error) { if (error.code === 'AGENT_NOT_FOUND') return null; throw error; }
        if (typeof found.Status !== 'string') throw failure('paseo_cli_failed', 'The Paseo CLI gave no state of the agent.');
        return { agent: { status: found.Status, archivedAt: found.ArchivedAt ?? null, pendingPermissions: found.PendingPermissions ?? [] } };
      },
      /** Only for a session opened by an orphan send. Unlike inspect, ls includes background work. */
      reloadIfIdle: async outdated => {
        const agents = await this.#run('ls', '--all', '--json', '--home', this.home);
        const current = agents.find(agent => agent.id === id);
        if (current?.status !== 'idle' || current.archivedAt || current.backgroundWork?.count || outdated()) return false;
        await this.#run('agent', 'reload', id, '--json', '--home', this.home);
        return true;
      },
      /** Whether the agent was given a message with this id, or with this id in its text. */
      received: async messageId => {
        const { items } = await this.#run('logs', '--json', '--filter', 'user_message', '--home', this.home, id);
        if (!Array.isArray(items)) throw failure('paseo_cli_failed', 'The Paseo CLI gave no history of the agent.');
        return items.some(item => item.clientMessageId === messageId || item.messageId === messageId || item.text?.includes(messageId));
      },
      /** Returns once Paseo has accepted the message. Paseo takes each call for a new message. */
      send: async text => {
        const prompt = path.join(this.directory, `wake-${randomUUID()}.txt`);
        try {
          writeFileAtomically(prompt, text);
          await this.#run('send', '--no-wait', '--json', '--behavior', 'queue', '--prompt-file', prompt, '--home', this.home, id);
        } finally { rmSync(prompt, { force: true }); }
      },
    };
  }

  #run(...args) {
    const [command, ...first] = this.command;
    if (this.cabinet && (!trustedProgram(command, true) || !cabinetPaseo(first.at(-1)))) {
      throw failure('paseo_cli_not_found', 'The system Paseo CLI or Node is no longer safe to run.');
    }
    return new Promise((resolve, reject) => {
      const options = { env: this.env, cwd: this.directory, timeout: this.timeoutMs, killSignal: 'SIGKILL', maxBuffer: 64 * 1024 * 1024, windowsHide: true, signal: this.#stopping.signal };
      execFile(command, [...first, ...args], options, (error, stdout, stderr) => {
        let answer = null;
        if (!error) try { answer = JSON.parse(stdout); } catch { /* reported below */ }
        if (answer !== null) resolve(answer);
        else reject(failure((error && codeIn(stderr)) ?? 'paseo_cli_failed', 'The Paseo CLI did not do what it was asked.'));
      });
    });
  }
}
