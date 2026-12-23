import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import net from 'node:net';
import { createInterface } from 'node:readline';

/**
 * Runs a shim as an agent's provider does: starts the command from the MCP settings and speaks MCP on
 * its standard input and output. Close it at the end of the test.
 */
export class ShimClient {
  #waiting = new Map();
  #nextId = 1;

  constructor({ command, args, env, cwd }, extraEnv = {}) {
    this.child = spawn(command, args, { cwd, env: { ...env, ...extraEnv }, stdio: ['pipe', 'pipe', 'inherit'] });
    this.child.stdin.on('error', () => {});
    createInterface({ input: this.child.stdout }).on('line', line => {
      const message = JSON.parse(line);
      this.#waiting.get(message.id)?.(message);
      this.#waiting.delete(message.id);
    });
  }

  #write(message) { this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`); }

  /** Sends a request. `id` is available at once, for `cancel`; `answer` is the whole response. */
  send(method, params) {
    const id = this.#nextId++;
    const answer = new Promise(resolve => { this.#waiting.set(id, resolve); });
    this.#write({ id, method, params });
    return { id, answer };
  }
  cancel(id) { this.#write({ method: 'notifications/cancelled', params: { requestId: id } }); }

  async open() {
    const { result } = await this.send('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } }).answer;
    this.#write({ method: 'notifications/initialized' });
    return result;
  }
  async tools() { return (await this.send('tools/list', {}).answer).result.tools; }
  /** Calls a tool and returns its data, with `isError` added for a refusal. `_meta` comes from the provider. */
  async call(name, args = {}, _meta = undefined) {
    const { result } = await this.send('tools/call', { name, arguments: args, _meta }).answer;
    const data = JSON.parse(result.content[0].text);
    return result.isError ? { isError: true, ...data } : data;
  }
  async close(signal) {
    if (this.child.exitCode !== null || this.child.signalCode !== null) return;
    const closed = once(this.child, 'close');
    if (signal) this.child.kill(signal); else this.child.stdin.end();
    await closed;
  }
}

/**
 * Makes one request on the plugin's socket and goes away as soon as the answer arrives, without the
 * confirmation that a shim sends. For the plugin this is a shim that died with the answer.
 */
export function loseAnswer(settings, request, change = {}) {
  const { socket: file, ...grant } = JSON.parse(readFileSync(settings.args.at(-1), 'utf8'));
  return new Promise((resolve, reject) => {
    const chunks = [], socket = net.connect(file, () => socket.write(`${JSON.stringify({ ...grant, id: 'lost', op: 'call', ...request, ...change })}\n`));
    socket.once('error', reject);
    socket.on('data', chunk => { chunks.push(chunk); if (chunk.at(-1) === 10) { socket.destroy(); resolve(JSON.parse(Buffer.concat(chunks))); } });
  });
}
