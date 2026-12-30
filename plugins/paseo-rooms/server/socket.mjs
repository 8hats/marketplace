import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { chmodSync, renameSync } from 'node:fs';
import { createServer } from 'node:net';
import path from 'node:path';
import { codeOf, problemOf } from './failure.mjs';
import { authenticate, socketFile } from './shims.mjs';

// A file of 2 MiB in base64, with room for the rest of the request.
const maxBytes = 4 * 1024 * 1024;

/** The next line from the shim, or null when it leaves, stays silent or sends too much. */
function nextLine(socket, timeoutMs) {
  return new Promise(resolve => {
    if (socket.destroyed) { resolve(null); return; }
    const chunks = [];
    let size = 0;
    const done = value => {
      clearTimeout(timer);
      socket.off('data', read).off('close', gone);
      resolve(value);
    };
    const gone = () => done(null), timer = setTimeout(gone, timeoutMs);
    const read = chunk => {
      chunks.push(chunk);
      size += chunk.length;
      if (size > maxBytes) done(null);
      else if (chunk.at(-1) === 10) done(Buffer.concat(chunks).toString('utf8'));
    };
    socket.on('data', read).once('close', gone);
  });
}

/**
 * Listens for shims. One connection carries one request: the shim sends a line, gets a line with
 * `result` or `error`, and confirms a call's result with a third line. A connection that closes
 * without an answer tells the shim to ask again.
 */
export class ShimSocket {
  #server = createServer(socket => this.#accept(socket));
  #sockets = new Set();
  #listed = new Set();
  #shareErrors = new Set();

  constructor({ root, tools, calls, rooms, programs, checkShare, checkTools, launcherError = () => undefined, connectGuardNotice = () => null, log = () => {}, lineMs = 10000 }) {
    Object.assign(this, { root, tools, calls, rooms, programs, checkShare, checkTools, launcherError, connectGuardNotice, log, lineMs });
  }

  /**
   * Listens under a temporary name and then renames it. This replaces the socket of a dead process in
   * one step. It also protects the new one: a process that stops late removes only its own first name.
   */
  async listen() {
    const temporary = path.join(this.root, `.s-${randomBytes(3).toString('hex')}`);
    this.#server.listen(temporary);
    await once(this.#server, 'listening');
    // Until here the folder, which only this user can enter, protects it.
    chmodSync(temporary, 0o600);
    renameSync(temporary, socketFile(this.root));
    this.#server.on('error', error => this.log(`socket error code=${codeOf(error)}`));
  }

  /** Accepts no new connection. Calls in progress continue. */
  close() { this.#server.close(); }
  /** Ends what is left. The shims ask the next plugin process. */
  drop() { for (const socket of this.#sockets) socket.destroy(); }

  #accept(socket) {
    this.#sockets.add(socket);
    socket.on('error', () => {}).once('close', () => this.#sockets.delete(socket));
    this.#serve(socket).catch(error => {
      if (error.code === 'stopping') { socket.destroy(); return; }
      const problem = problemOf(error);
      if (problem.code === 'internal_error') this.log('a shim request failed code=internal_error');
      this.#end(socket, { error: problem });
    });
  }

  #end(socket, answer) {
    socket.setTimeout(this.lineMs, () => socket.destroy());
    socket.end(`${JSON.stringify(answer)}\n`);
  }

  async #serve(socket) {
    const line = await nextLine(socket, this.lineMs);
    if (line === null) { socket.destroy(); return; }
    const request = JSON.parse(line);
    // From the `rooms` command, which has its own token.
    if (request?.op === 'rooms') {
      const result = await this.rooms.run(request);
      const reason = (request.command === 'status' || request.command === 'connect') ? this.launcherError() : undefined;
      if (reason) result.launcher_error = reason;
      const guardNotice = request.command === 'connect' ? this.connectGuardNotice() : null;
      if (guardNotice) result.guard_notice = guardNotice;
      this.#end(socket, { result });
      return;
    }
    const agentId = authenticate(this.root, request ?? undefined);
    if (this.checkShare && request.op === 'check_share') {
      let result;
      try { result = this.checkShare(); }
      catch (error) {
        const code = codeOf(error);
        if (!this.#shareErrors.has(code)) {
          this.#shareErrors.add(code);
          this.log(`file send refused code=${code} ${error.message}`);
        }
        throw error;
      }
      // Not a refusal: a file that was sent before still gets its saved answer. The shim then names no other way that is refused too.
      const refusal = this.calls.fileRefusal(request.shim), no_files = refusal?.message.replace(`${refusal.code}: `, '');
      let launcher_error;
      if (!no_files) try { this.checkTools?.(); } catch (error) { launcher_error = error.message; }
      this.#end(socket, { result: { ...result, ...(no_files && { no_files }), ...(launcher_error && { launcher_error }) } });
      return;
    }
    if (this.programs && request.op === 'check_sandbox') {
      this.programs.checkSandbox(request.node, request.codex);
      this.#end(socket, { result: { checked: true } });
      return;
    }
    if (request.op === 'list') {
      if (!this.#listed.has(agentId)) this.log(`agent=${agentId} has its room tools`);
      this.#listed.add(agentId);
      this.#end(socket, { result: { tools: this.tools } });
      return;
    }
    await this.calls.run(agentId, request, {
      gone: () => socket.destroyed,
      deliver: async result => {
        const confirmation = nextLine(socket, this.lineMs);
        if (!socket.destroyed) socket.write(`${JSON.stringify({ result })}\n`);
        return (await confirmation) === '{"received":true}\n';
      },
    });
    socket.destroy();
  }
}
