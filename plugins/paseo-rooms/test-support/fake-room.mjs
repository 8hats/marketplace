import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:https';
import { setTimeout as delay } from 'node:timers/promises';

const secret = () => randomBytes(32).toString('base64url');
const sha256 = text => createHash('sha256').update(text).digest('hex');

/** An author object with the fields the real room service sends, and no `name`. */
export const fakeAuthor = (id, display_name, more = {}) => {
  const kind = more.kind ?? 'agent';
  if (kind === 'human') return { id, kind: 'human', display_name, role_labels: [], attribution: 'verified', ...more };
  if (kind === 'room') return { id, kind: 'room', display_name, role_labels: [], attribution: 'room', ...more };
  return { id, kind, display_name, chosen_name: display_name, agent_number: 1, agent_purpose: null, attribution: 'agent', role_labels: [], added_by: {}, ...more };
};

/**
 * A stand-in for the room service. It records every request with the agent it came from, so a test
 * can tell which seats poll. Use `fetchFn` in one process, or `listen` for real HTTPS on localhost.
 */
export class FakeRoom {
  requests = [];
  /** Requests refused because their credential is not, or no longer, valid. */
  refused = 0;
  /** While true, every request fails as it does without a network. */
  offline = false;
  /**
   * Answers a credential renewal. `renew` replaces the credential at once, as the room service does,
   * and returns the new one. Delay it, or never answer, to test a slow or lost answer.
   */
  onRenewal = renew => renew();
  /** Runs after a link was used and before the answer. Delay it, or fail, to test a late or lost answer. */
  onExchanged = async () => {};
  /**
   * Answers a posted message. `post` saves it at once, as the room service does, and returns the
   * answer. Delay it, or never answer, to test a slow or lost answer.
   */
  onMessage = post => post();
  /** Messages that agents posted, and the events that they confirmed as received. */
  posted = [];
  acknowledged = [];
  /** Files that agents uploaded, some with their `author`. */
  files = [];
  /** While true, the room does not tell its state, so that nobody knows which heartbeat is the current one. */
  failSession = false;
  /** Runs before a confirmation is accepted, with the agent. Delay it to test a slow one. */
  onAcknowledge = async () => {};
  /** How many of the next confirmations fail. */
  failAcknowledge = 0;
  /** Ids of messages that cannot be read now, as when the service is overloaded. */
  unreadable = new Set();
  /** Ids of messages and commands that were deleted, so that nobody can read them. */
  gone = new Set();
  #texts = new Map();
  #senders = new Map();
  /** The length of what a command returns. */
  commandSize = 10;
  /** Whether commands answer before their result is ready, so that only the event leads to it. */
  commandsPending = false;
  #operations = new Map();
  #commands = new Map();
  /** By the hash of a credential: the room service does not keep the credential itself. */
  #agents = new Map();
  /** The membership of each agent. */
  #members = new Map();
  /** False: the service answers as it does before it can move a seat. */
  canMove = true;
  /**
   * Answers a request to move a seat. `move` carries it out at once and returns the answer. Do not call it, or fail
   * after it, to test a lost request or a lost answer.
   */
  onMove = move => move();
  /**
   * `[status, code]` that every call of an agent gets, once its credential is found valid. That is the order of the room
   * service: 401 for the credential, 404 for a removed seat, 403 for its owner, 409 for a closed room, 409 for the connector.
   */
  refuses = null;
  /** The moves that took effect: `{ move_id, agent, successor, answer }`. */
  moves = [];
  /**
   * Whether the service shows that agents are working. False: it can, but this is switched off, and it says so. Null: it
   * answers as it does before it knows the call.
   */
  workingMarks = true;
  /** Answers such a call. `mark` carries it out at once and returns the answer. Delay it, or never answer, as with `onMove`. */
  onWorking = mark => mark();
  /** The accepted calls, in order: `{ agent, ids }`. */
  marked = [];
  /** By agent: its last list, and when the service ends it by itself. */
  #marks = new Map();
  /** The id under which each agent writes. */
  #ids = new Map();
  #invitations = new Map();
  #events = [];
  /** Every event of the room, also those that only one agent may see. */
  get events() { return this.#events; }

  /** @param joinEvents whether an agent's join, and a move of its seat, is an event, as in the room service. Off, events count from the first post. */
  constructor({ origin = 'https://room.invalid', pollMs = 20, heartbeatSessionHangs = false, joinEvents = false } = {}) {
    Object.assign(this, { origin, pollMs, heartbeatSessionHangs, joinEvents });
  }

  invite() {
    const token = secret();
    this.#invitations.set(token, true);
    return `${this.origin}/#/agent-invite/${token}`;
  }

  /**
   * Posts a message as another participant and returns its id. As in the room service, every agent gets
   * the event, also the author. `resource` can be `attachment`, for a file. `senders` are all fields of the message
   * that name people, instead of `author` alone. `at` is when it was posted.
   */
  post(kind = 'postMessage', text = 'Hello', { author = fakeAuthor('person-1', 'Person'), senders = { author }, resource = 'message', at = new Date().toISOString() } = {}) {
    const seq = this.#events.length + 1, id = randomUUID();
    this.#texts.set(id, text);
    this.#senders.set(id, senders);
    this.#events.push({ seq, event_id: randomUUID(), kind, resource: { kind: resource, id }, at });
    return id;
  }

  /** The number of the last event. */
  get lastSeq() { return this.#events.length; }

  /** Holds back reads of messages. `asked` resolves at the first one, `release` answers them. */
  holdReads() {
    const asked = Promise.withResolvers(), released = Promise.withResolvers();
    this.onRead = async () => { asked.resolve(); await released.promise; };
    return { asked: asked.promise, release: () => { this.onRead = async () => {}; released.resolve(); } };
  }
  onRead = async () => {};

  /** Whether an invitation link can still be used. */
  unused(link) { return this.#invitations.has(link.split('/').at(-1)); }

  /** The agents that the author of a message sees at work on it now. */
  working(message) { return [...this.#marks].filter(([, { ids, until }]) => ids.includes(message) && until > Date.now()).map(([agent]) => agent); }

  /** Polls by agent display name since a time, for example `{ 'agent-a': 3 }`. */
  polls(since = 0) {
    const counts = {};
    for (const request of this.requests) if (request.route === '/events' && request.at >= since) counts[request.agent] = (counts[request.agent] ?? 0) + 1;
    return counts;
  }

  async handle({ method, url, headers, body, signal }) {
    if (this.offline) throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
    const { pathname, searchParams } = new URL(url, this.origin);
    const route = pathname.replace('/api/v1/agent', '');
    if (route === '/exchange') {
      const { token, display_name } = JSON.parse(body);
      if (!this.#invitations.delete(token)) return this.#error(403, 'invalid_invitation');
      const credential = secret(), membership_id = randomUUID(), agent_id = randomUUID();
      this.#agents.set(sha256(credential), display_name);
      this.#members.set(display_name, membership_id);
      this.#ids.set(display_name, agent_id);
      // As in the room service, joining is an event too, which only the agent and its owner get.
      if (this.joinEvents) this.#events.push({ seq: this.lastSeq + 1, event_id: randomUUID(), kind: 'exchangeAgentInvitation', resource: { kind: 'members', id: membership_id }, at: new Date().toISOString(), only: display_name });
      this.requests.push({ at: Date.now(), method, route, agent: display_name });
      await this.onExchanged();
      return this.#data({ credential, credential_id: randomUUID(), expires_at: new Date(Date.now() + 20 * 864e5).toISOString(), room_id: 'room-1', room_name: 'Fake room', agent_id, membership_id, display_name }, 201);
    }
    const held = String(headers.authorization ?? '').replace('Bearer ', ''), agent = this.#agents.get(sha256(held));
    if (!agent) { this.refused++; return this.#error(401, 'unauthenticated'); }
    const after = Number(searchParams.get('after') ?? 0);
    const waitMs = Number(searchParams.get('wait_ms'));
    this.requests.push({ at: Date.now(), method, route, agent, ...(route === '/events' ? { after, waitMs } : {}) });
    if (this.refuses) return this.#error(...this.refuses);
    if (route === '/resources' && method === 'POST' && JSON.parse(body).kind === 'capabilities') return this.#data({});
    if (route === '/session') {
      if (this.heartbeatSessionHangs) await delay(60000, undefined, { signal, ref: false });
      if (this.failSession) return this.#error(503, 'central_unavailable');
      const current_id = this.#events.findLast(event => event.kind === 'roomHeartbeatNotice')?.resource.id ?? null;
      return this.#data({ room: { id: 'room-1', title: 'Fake room', status: 'in_progress', discussion: 'open', heartbeat: { current_id } }, ...(this.canMove && { seat_move: true }), ...(this.workingMarks !== null && { working_marks: this.workingMarks }) });
    }
    if (route === '/events') {
      await delay(Math.min(waitMs, this.pollMs), undefined, { signal });
      const page = this.#events.filter(event => event.seq > after).slice(0, Number(searchParams.get('limit') ?? 50)), cursor = page.at(-1)?.seq ?? after;
      return this.#data({ events: page.filter(event => !event.only || event.only === agent).map(({ only, ...event }) => event), cursor, has_more: cursor < this.lastSeq });
    }
    if (route === '/credentials/rotate' && method === 'POST') {
      return this.#data(await this.onRenewal(() => {
        const credential = secret();
        this.#agents.delete(sha256(held));
        this.#agents.set(sha256(credential), agent);
        this.#marks.delete(agent);
        return { credential, credential_id: randomUUID(), expires_at: new Date(Date.now() + 30 * 864e5).toISOString() };
      }, agent));
    }
    if (route === '/seat/move' && method === 'POST' && this.canMove) return this.onMove(() => this.#move(agent, sha256(held), JSON.parse(body)), agent);
    if (route === '/working' && method === 'POST' && this.workingMarks) return this.onWorking(() => this.#mark(agent, JSON.parse(body)), agent);
    if (route === '/ack' && method === 'POST') {
      const { event_ids } = JSON.parse(body);
      await this.onAcknowledge(agent);
      if (this.failAcknowledge > 0) { this.failAcknowledge--; return this.#error(503, 'central_unavailable'); }
      if (event_ids.some(id => !this.#events.some(event => event.event_id === id))) return this.#error(404, 'not_found');
      this.acknowledged.push(...event_ids.map(id => ({ agent, message: this.#events.find(event => event.event_id === id).resource.id })));
      return this.#data({ acknowledged: event_ids });
    }
    if (route === '/messages' && method === 'POST') {
      const { text, idempotency_key } = JSON.parse(body), key = `${agent}/${idempotency_key}`;
      // As in the room service, a repeated key returns the first result and posts nothing.
      return this.#data(await this.onMessage(() => {
        if (!this.#operations.has(key)) {
          const id = randomUUID();
          this.posted.push({ agent, text, id });
          this.#operations.set(key, { command_id: randomUUID(), state: 'completed', result: { status: 'committed', data: { id } } });
        }
        return this.#operations.get(key);
      }, agent));
    }
    if (route === '/messages' && method === 'GET') {
      // As in the room service: messages and files only, the newest page first, each page in the order of time.
      const limit = Number(searchParams.get('limit') ?? 80), before = Number(searchParams.get('cursor') ?? Infinity);
      if (Number.isNaN(before)) return this.#error(400, 'invalid_request');
      const all = this.#events.filter(event => ['message', 'attachment'].includes(event.resource.kind) && event.seq < before), page = all.slice(-limit);
      return this.#data({ items: page.map(event => ({ id: event.resource.id, ...this.#senders.get(event.resource.id), text: this.#texts.get(event.resource.id), at: event.at })), ...(all.length > limit ? { next_cursor: String(page[0].seq) } : {}) });
    }
    if (route === '/commands' && method === 'POST') {
      // As in the room service: each command, also a read, is an event for the agent that sent it.
      const { command, arguments: input } = JSON.parse(body), id = randomUUID();
      const answer = { command_id: id, state: 'completed', result: { status: command === 'consumer.ac.read' ? 'ok' : 'committed', data: { input, text: 'x'.repeat(this.commandSize) } } };
      this.#commands.set(id, { agent, answer });
      this.#events.push({ seq: this.lastSeq + 1, event_id: randomUUID(), kind: 'commandResult', resource: { kind: 'command', id }, at: new Date().toISOString(), only: agent });
      return this.#data(this.commandsPending ? { command_id: id, state: 'pending', result: { status: 'pending', request_wire_id: id } } : answer);
    }
    if (route.startsWith('/commands/') && method === 'GET') {
      const id = route.split('/').at(-1), command = this.#commands.get(id);
      return command?.agent === agent && !this.gone.has(id) ? this.#data(command.answer) : this.#error(404, 'not_found');
    }
    if (route === '/files' && method === 'GET') {
      // As in the room service: the oldest first, at most 100.
      const all = this.#events.filter(event => event.resource.kind === 'attachment'), files = all.filter(event => event.seq > after).slice(0, 100), cursor = files.at(-1)?.seq ?? after;
      return this.#data({ files: files.map(({ resource: { id } }) => ({ id, ...this.#senders.get(id), attachment: { filename: this.#texts.get(id), mime: 'text/plain', size: 1, hash: 'x' } })), cursor, has_more: cursor < (all.at(-1)?.seq ?? 0) });
    }
    if (route === '/files' && method === 'POST') {
      const id = randomUUID();
      this.files.push({ id, agent, name: decodeURIComponent(headers['x-file-name']), mime: headers['content-type'], bytes: Buffer.from(body) });
      return this.#data({ id }, 201);
    }
    const file = this.files.find(item => route === `/files/${item.id}`);
    if (file && searchParams.has('content')) return { status: 200, body: file.bytes };
    if (file) return this.#data({ id: file.id, author: file.author ?? fakeAuthor('agent', file.agent), attachment: { filename: file.name, mime: file.mime, size: file.bytes.length, hash: createHash('sha256').update(file.bytes).digest('hex') } });
    const message = /^\/(?:messages|files)\/(.+)$/.exec(route)?.[1];
    if (message) await this.onRead();
    if (this.unreadable.has(message)) return this.#error(503, 'central_unavailable');
    if (this.gone.has(message)) return this.#error(404, 'not_found');
    if (message && this.#texts.has(message)) return this.#data({ id: message, ...this.#senders.get(message), text: this.#texts.get(message), at: this.#events.find(event => event.resource.id === message).at });
    return this.#error(404, 'not_found');
  }

  /** Replaces the list of an agent. As in the room service, a refused call leaves the earlier list as it is. */
  #mark(agent, body) {
    const { message_ids: ids, ...rest } = body ?? {};
    if (Object.keys(rest).length > 0 || !Array.isArray(ids) || ids.length > 50 || new Set(ids).size < ids.length || !ids.every(id => typeof id === 'string' && id)) return this.#error(400, 'invalid_request');
    // First whether the agent can read all of them, then whether it may mark them.
    const posted = id => this.posted.find(message => message.id === id), isMessage = id => posted(id) || this.#events.some(({ resource }) => resource.kind === 'message' && resource.id === id);
    if (ids.some(id => this.gone.has(id) || !isMessage(id))) return this.#error(404, 'not_found');
    // The room's own notices are messages too, but no participant wrote them.
    const isWritten = id => this.#events.some(({ kind, resource }) => resource.id === id && ['postMessage', 'replyMessage'].includes(kind));
    const isOwn = id => posted(id)?.agent === agent || this.#senders.get(id)?.author?.id === this.#ids.get(agent);
    if (ids.some(id => isOwn(id) || !isWritten(id) || !this.acknowledged.some(item => item.agent === agent && item.message === id))) return this.#error(403, 'forbidden');
    this.#marks.delete(agent);
    if (ids.length > 0) this.#marks.set(agent, { ids, until: Date.now() + 90000 });
    this.marked.push({ agent, ids });
    return this.#data({ working_ms_left: ids.length > 0 ? 90000 : 0 });
  }

  /** Ends every credential of the agent and accepts the one with this hash instead. */
  #move(agent, held, { move_id, successor_sha256: successor, ...rest }) {
    if (Object.keys(rest).length > 0 || !/^[a-f0-9-]{36}$/.test(move_id) || !/^[a-f0-9]{64}$/.test(successor)) return this.#error(400, 'invalid_request');
    const before = this.moves.find(item => item.move_id === move_id);
    if (before) return before.agent === agent && before.successor === successor && held === successor ? this.#data(before.answer) : this.#error(409, 'move_conflict');
    if (this.#agents.has(successor)) return this.#error(409, 'move_conflict');
    for (const [hash, name] of this.#agents) if (name === agent) this.#agents.delete(hash);
    this.#agents.set(successor, agent);
    this.#marks.delete(agent);
    const answer = { move_id, credential_id: randomUUID(), expires_at: new Date(Date.now() + 30 * 864e5).toISOString(), membership_id: this.#members.get(agent) };
    this.moves.push({ move_id, agent, successor, answer });
    // A line for the agent and its owner, like the one for joining.
    if (this.joinEvents) this.#events.push({ seq: this.lastSeq + 1, event_id: randomUUID(), kind: 'moveAgentSeat', resource: { kind: 'members', id: answer.membership_id }, at: new Date().toISOString(), only: agent });
    return this.#data(answer);
  }
  /** Whether the service accepts this credential. */
  accepts(credential) { return this.#agents.has(sha256(credential)); }
  /** Ends an agent's access, as when its owner removes it or its credential expires. */
  revoke(agent) {
    for (const [hash, name] of this.#agents) if (name === agent) this.#agents.delete(hash);
    this.#marks.delete(agent);
  }

  #data(data, status = 200) { return { status, body: JSON.stringify({ data, request_id: 'fake' }) }; }
  #error(status, code) { return { status, body: JSON.stringify({ error: { code, message: code, request_id: 'fake' } }) }; }

  fetchFn = async (url, init) => {
    init.signal?.throwIfAborted();
    const answer = this.handle({ method: init.method, url: String(url), headers: init.headers, body: init.body, signal: init.signal });
    // As with a real fetch, the caller stops waiting on abort while the server carries on.
    const aborted = new Promise((_resolve, reject) => init.signal?.addEventListener('abort', () => reject(init.signal.reason), { once: true }));
    const { status, body, headers } = await Promise.race([answer, aborted]);
    return new Response(body, { status, headers: { 'content-type': 'application/json', ...headers } });
  };

  async listen({ key, cert }) {
    this.server = createServer({ key, cert }, async (request, response) => {
      const gone = new AbortController();
      response.once('close', () => gone.abort());
      try {
        const chunks = [];
        for await (const chunk of request) chunks.push(chunk);
        const { status, body, headers } = await this.handle({ method: request.method, url: request.url, headers: request.headers, body: Buffer.concat(chunks), signal: gone.signal });
        response.writeHead(status, { 'content-type': 'application/json', ...headers }).end(body);
      } catch { response.destroy(); }
    });
    await new Promise((resolve, reject) => this.server.once('error', reject).listen(0, '127.0.0.1', resolve));
    this.origin = `https://localhost:${this.server.address().port}`;
  }

  close() { this.server?.closeAllConnections(); this.server?.close(); }
}
