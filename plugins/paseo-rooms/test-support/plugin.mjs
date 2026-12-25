import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { healthFile, ROOT_OVERRIDE } from '../server/incidents.mjs';
import { createPlugin } from '../server/plugin.mjs';
import { bind, bindingFile } from './cabinet-records.mjs';
import { FakeRoom } from './fake-room.mjs';
import { commandSource, connectorSource, saveSeat, shimSource, scratch, stopBeforeRemoval, until } from './storage.mjs';

export const agents = ['agent-a', 'agent-b', 'agent-c'];

/** Paseo's home folder and the incident folder of a test, next to its storage. Never the real ones. */
export const SERVER_ID = 'srv_Test0fake-_1';
export const paseoHome = root => path.join(path.dirname(root), 'paseo-home');
export const incidents = root => path.join(path.dirname(root), 'incidents');
export const pluginHealthFile = root => healthFile(incidents(root), 'paseo-rooms', SERVER_ID);
export const readHealth = root => JSON.parse(readFileSync(pluginHealthFile(root), 'utf8'));
/** Writes Paseo's settings as Paseo does, before it stops a plugin. `entry` undefined: the plugin was removed. */
export function configurePaseo(root, entry, settings = {}) {
  mkdirSync(paseoHome(root), { recursive: true });
  writeFileSync(path.join(paseoHome(root), 'config.json'), JSON.stringify({ version: 1, pluginsEnabled: true, plugins: { 'paseo-rooms': entry }, ...settings }));
}

/** Runs the plugin as Paseo does: call it, keep the cleanup function. */
export function start(t, root, room, { cabinet, cabinetHome = path.dirname(root), autoBind = true, openMs, settleMs = 10, patienceMs, wakeOptions, moveOptions, ...options } = {}) {
  const lines = [], events = [], exits = [], hooks = {}, calls = {};
  if (!existsSync(paseoHome(root))) {
    configurePaseo(root, { source: 'directory', path: '/plugin', enabled: true });
    writeFileSync(path.join(paseoHome(root), 'server-id'), `${SERVER_ID}\n`);
  }
  const share = path.join(path.dirname(root), 'share');
  if (cabinet && autoBind && !existsSync(bindingFile(root))) {
    bind(cabinetHome, { version: 1, daemon_home: paseoHome(root), server_id: SERVER_ID, storage: root, share_folder: share });
  }
  const contribute = createPlugin({
    cabinet, cabinetHome, connectorSource, shimSource, commandSource, pageCalls: { read: { name: 'read' }, mark: { name: 'mark' } },
    // A share folder that does not exist, never the one in the real home folder.
    env: { AC_COWORK_URL: room.origin, AC_COWORK_SHARE_DIR: share, PASEO_ROOMS_HOME: root, PASEO_HOME: paseoHome(root), [ROOT_OVERRIDE]: incidents(root), ...options.env }, log: line => lines.push(line), exit: code => exits.push(code),
    seatOptions: { fetchFn: room.fetchFn, retryMs: [10, 20], onEvent: event => { events.push(event); }, ...options },
    callOptions: openMs ? { openMs } : {}, roomsOptions: { settleMs, ...(patienceMs && { patienceMs }) },
    moveOptions: { retryMs: [20, 50], ...moveOptions },
    wakeOptions: { settleMs: 20, retryMs: [20, 50], ...wakeOptions },
  });
  const cleanup = contribute({ addHook: (name, handler) => { hooks[name] = handler; }, handle: ({ name }, handler) => { calls[name] = async input => JSON.parse((await handler(input)).json); } });
  stopBeforeRemoval(t, cleanup);
  return { cleanup, lines, events, exits, hooks, calls };
}

/**
 * Paseo's side of the plugin, reduced to what it uses. As in Paseo, a reload interrupts a running turn,
 * unarchives the agent and opens it again through the plugin's hook. `background` is null for an agent
 * whose provider reported no list of background work; asking for the list then fails.
 *
 * Messages follow Paseo 0.21.4: a message sent to a running agent waits in its queue, a message to
 * another agent opens and unarchives it and starts a turn, an id that was used before sends nothing,
 * and the same id with another text is refused. Archiving clears the queue. It outlives the plugin: set
 * `plugin` to the next one after a restart.
 *
 * A test that looks at turns starts them with `startTurn` and adds what the agent read with `record`. Pages of
 * the timeline follow Paseo too: `limit` counts entries, and a page goes back to the start of its oldest turn.
 */
export class FakePaseo {
  reloaded = [];
  interrupted = [];
  /** Every accepted message: `{ agent, id, text, behavior }`. A repeated one is not here, but in `sends`. */
  accepted = [];
  /** Every call of `send`, also a repeated or a failed one. */
  sends = [];
  /** Agents that the plugin asked about, and messages that it withdrew from a queue. */
  refreshed = [];
  withdrawn = [];
  /** Runs before a message is accepted, and after. Fail or delay it to test a lost request or answer. */
  onSend = async () => {};
  onSent = async () => {};
  /** How often the plugin read a timeline, and what runs before an answer. Fail or delay it. */
  timelineReads = 0;
  onTimeline = async () => {};
  #agents = new Map();

  constructor(plugin, agents) {
    this.plugin = plugin;
    for (const [id, agent] of Object.entries(agents)) this.#agents.set(id, { id, status: 'idle', archivedAt: null, capabilities: { supportsMcpServers: true }, background: null, mcpServers: {}, queue: [], history: [], turn: null, timeline: [], ...agent });
  }
  agent(id) { return this.#agents.get(id); }
  /** Paseo has no hook for this. */
  remove(id) { this.#agents.delete(id); }
  put(agent) { this.#agents.set(agent.id, agent); }
  api = { agents: { ref: name => {
    const find = () => [...this.#agents.values()].find(agent => agent.id.startsWith(name));
    return {
      refresh: async () => { const agent = find(); this.refreshed.push(name); return agent ? { agent: structuredClone({ ...agent, backgroundWork: agent.background ? { count: agent.background.length } : undefined }) } : null; },
      timeline: { refetch: async ({ limit, cursor }) => {
        const { timeline } = find();
        this.timelineReads++;
        await this.onTimeline(name);
        const before = cursor ? timeline.filter(entry => entry.seqStart < cursor.seq) : timeline;
        let start = Math.max(0, before.length - limit);
        while (start > 0 && before[start - 1].turnId === before[start].turnId) start--;
        return { entries: structuredClone(before.slice(start)), hasOlder: start > 0, startCursor: before.length > 0 ? { epoch: 'epoch', seq: before[start].seqStart } : null };
      } },
      backgroundWork: { list: async () => { if (!find().background) throw new Error('Background work inventory is unavailable'); return find().background; } },
      reload: async () => {
        const agent = find();
        if (agent.status === 'running') this.interrupted.push(agent.id);
        await this.open(agent.id);
        this.reloaded.push(agent.id);
      },
      queue: {
        list: async () => ({ held: false, items: find().queue.map(item => ({ state: 'queued', ...item })) }),
        // As in Paseo, a message whose turn is just starting cannot be withdrawn.
        withdraw: async messageId => {
          const { queue } = find(), index = queue.findIndex(item => item.id === messageId);
          if (index < 0) return { withdrawn: false, reason: 'not_found' };
          if (queue[index].state === 'dispatching') return { withdrawn: false, reason: 'already_dispatching' };
          this.withdrawn.push(messageId);
          return { withdrawn: true, item: queue.splice(index, 1)[0] };
        },
      },
      send: async (text, { messageId, activeTurnBehavior }) => {
        const agent = find(), item = { agent: agent.id, id: messageId, text, behavior: activeTurnBehavior };
        this.sends.push(item);
        await this.onSend(item);
        const before = this.accepted.find(old => old.id === messageId);
        if (before && before.text !== text) throw Object.assign(new Error('conflict'), { code: 'agent_request_key_conflict' });
        if (!before) await this.#accept(agent, item);
        await this.onSent(item);
      },
    };
  } } };
  /**
   * The Paseo CLI, as `server/paseo-cli.mjs` offers it. As in Paseo 0.21.4, it cannot give a message an id,
   * so Paseo takes every send for a new message, and reading opens no agent. `onCli` runs before each request.
   */
  onCli = async () => {};
  cliSends = [];
  cli = { doubtMs: 300, stop: () => {}, agent: id => ({
    refresh: async () => { await this.onCli('refresh', id); const agent = this.agent(id); return agent ? { agent: { status: agent.status, archivedAt: agent.archivedAt, pendingPermissions: agent.pendingPermissions ?? [] } } : null; },
    reloadIfIdle: async outdated => {
      await this.onCli('reload', id);
      const agent = this.agent(id);
      if (agent.status !== 'idle' || agent.archivedAt || agent.background?.length || outdated()) return false;
      await this.api.agents.ref(id).reload();
      return true;
    },
    received: async messageId => { await this.onCli('received', id); return this.agent(id).history.some(item => item.id === messageId || item.text.includes(messageId)); },
    send: async text => {
      this.cliSends.push({ agent: id, text });
      await this.onCli('send', id);
      await this.#accept(this.agent(id), { agent: id, id: randomUUID(), text, behavior: 'queue', cli: true });
      await this.onCli('sent', id);
    },
  }) };
  async #accept(agent, item) {
    this.accepted.push(item);
    if (agent.status === 'closed' || agent.archivedAt) await this.open(agent.id);
    if (agent.status === 'running') agent.queue.push({ id: item.id, text: item.text });
    else {
      const turnId = randomUUID();
      Object.assign(agent, { status: 'running', turn: turnId });
      this.#told(agent, item);
      await this.plugin.hooks['agent.turn.before']?.({ agent: { id: agent.id }, turnId }, { paseo: this.api });
    }
  }
  /** The agent's history shows a message once its turn has started. */
  #told(agent, item) {
    agent.history.push(item);
    agent.timeline.push({ turnId: agent.turn ?? 'turn', seqStart: agent.timeline.length + 1, item: { type: 'user_message', text: item.text, clientMessageId: item.id } });
  }
  async open(id) {
    const { mcpServers } = await this.plugin.hooks['agent.open.before']({ request: openRequest(id) }, { paseo: this.api });
    Object.assign(this.agent(id), { status: 'idle', archivedAt: null, mcpServers });
  }
  async archive(id) {
    Object.assign(this.agent(id), { archivedAt: new Date().toISOString(), status: 'closed', queue: [] });
    await this.plugin.hooks['agent.archive.after']?.({ agent: { id }, archivedAt: this.agent(id).archivedAt }, { paseo: this.api });
  }
  async endTurn(id, next = 'idle', { turnId = this.agent(id).turn ?? 'turn', outcome = { kind: 'completed' } } = {}) {
    // The next message in the queue starts the next turn at once.
    const item = this.agent(id).queue.shift();
    this.agent(id).status = item ? 'running' : next;
    this.agent(id).turn = null;
    if (item) this.#told(this.agent(id), item);
    await this.plugin.hooks['agent.turn.after']({ agent: { id }, turnId, outcome }, { paseo: this.api });
  }
  async startTurn(id, turnId = randomUUID()) {
    Object.assign(this.agent(id), { status: 'running', turn: turnId });
    await this.plugin.hooks['agent.turn.before']?.({ agent: { id }, turnId }, { paseo: this.api });
    return turnId;
  }
  /** Adds an answer of a room tool to the agent's timeline, as Paseo does for a provider that reports its calls. */
  record(id, answer, { turnId = this.agent(id).turn ?? 'turn', tool = 'ac_messages', server = 'paseo-rooms', status = 'completed', detail } = {}) {
    const { timeline } = this.agent(id);
    timeline.push({ turnId, seqStart: timeline.length + 1, item: { type: 'tool_call', name: tool, mcp: { server, tool }, status, detail: detail ?? { type: 'plain_text', label: tool, text: JSON.stringify(answer) } } });
  }
  /** Adds entries that have nothing to do with the room. */
  chat(id, count = 1, turnId = this.agent(id).turn) {
    const { timeline } = this.agent(id);
    for (let index = 0; index < count; index++) timeline.push({ turnId, seqStart: timeline.length + 1, item: { type: 'assistant_message', text: 'working' } });
  }
}

/** A connected agent, `agent-a`, and a plugin that can ask Paseo about it. */
export async function withPaseo(t, agent = {}, options) {
  const { root, room, ids } = await setup(t), plugin = start(t, root, room, options);
  const paseo = new FakePaseo(plugin, { 'agent-a': agent, 'agent-b': {}, 'agent-c': {}, other: {} });
  await allPoll(room, agents);
  await paseo.endTurn('other');
  return { root, room, ids, plugin, paseo };
}

/** Runs the `rooms` command that the plugin installed, as the owner does in a terminal. */
export function runRooms(root, args, input = '') {
  return new Promise(resolve => {
    const child = execFile(process.execPath, [path.join(root, 'runtime', 'rooms.mjs'), ...args], { env: {} }, (error, stdout, stderr) => resolve({ code: error ? error.code : 0, stdout, stderr }));
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}
/** The second poll shows that the first was answered. The look for the join does not wait for events and is no poll. */
export const allPoll = (room, names, since = Date.now()) => until(() => names.every(name => room.requests.filter(request => request.agent === name && request.waitMs > 0 && request.at >= since).length >= 2), `polls from ${names}`);

export async function setup(t, options) {
  const root = scratch(t, options?.cabinetStorage), room = new FakeRoom(options), ids = {};
  for (const agentId of agents) ids[agentId] = await saveSeat({ root, room, agentId });
  return { root, room, ids };
}

/** What Paseo asks the plugin when it opens an agent, reduced to the fields that the plugin reads. */
export const openRequest = (agentId, change = {}) => ({ agentId, purpose: 'interactive', reason: 'create', capabilities: { mcpServers: true }, env: {}, tools: [], mcpServers: {}, ...change });
/** The MCP settings that an agent gets when it opens. */
export const shimSettings = async (plugin, agentId, change) => (await plugin.hooks['agent.open.before']({ request: openRequest(agentId, change) })).mcpServers['paseo-rooms'];
