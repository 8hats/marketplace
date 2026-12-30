import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import path from 'node:path';
import { healthFile, ROOT_OVERRIDE } from '../server/incidents.mjs';
import { createPlugin } from '../server/plugin.mjs';
import { cabinetPrograms } from '../server/programs.mjs';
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

/** Whether `root` is missing (with no symlink on the way) or an empty real directory. */
function isEmptyRealStorage(root) {
  const info = lstatSync(root, { throwIfNoEntry: false });
  if (!info) {
    let part = path.parse(root).root;
    for (const name of root.slice(part.length).split(path.sep).filter(Boolean)) {
      part = path.join(part, name);
      const step = lstatSync(part, { throwIfNoEntry: false });
      if (!step) return true;
      if (!step.isDirectory()) return false;
    }
    return true;
  }
  return info.isDirectory() && readdirSync(root).length === 0;
}

/** Creates a private throwaway Paseo installation under the account home for tests that do not test CLI refusal. */
export function fakePaseoBase(t, baseDir) {
  const ownsBase = !baseDir;
  const base = baseDir ?? mkdtempSync(path.join(userInfo().homedir, 'paseo-rooms-paseo-'));
  const entry = path.join(base, 'node_modules/@getpaseo/server/dist/server/server/plugins/plugin-process.js');
  const cli = path.join(base, 'node_modules/@getpaseo/cli/bin/paseo');
  for (const file of [entry, cli]) {
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file, '#!/usr/bin/env node\n', { mode: 0o700 });
  }
  const chmodTree = target => {
    for (let cur = target; cur.startsWith(base); cur = path.dirname(cur)) {
      chmodSync(cur, 0o700);
      if (cur === base) break;
    }
  };
  chmodTree(entry);
  chmodTree(cli);
  if (ownsBase) t.after(() => rmSync(base, { recursive: true, force: true }));
  return { entry, execPath: '/usr/bin/node', electron: false, cli, base };
}

/** Why the guards refuse the Node that runs these tests, or undefined. Looked up before a test hides or changes a file. */
const nodeRefusal = (({ interpreter, reason }) => interpreter ? undefined : reason)(cabinetPrograms());

const withAnyNode = new WeakSet();
/** For a test of the guards whose result does not depend on the Node: it also runs with one that the guards refuse. */
export const anyNode = t => { withAnyNode.add(t); };

/**
 * With its guards on, the plugin gives its own Node to other programs, and only a Node that nobody but root can change.
 * Run by another one, such as a Node in the home folder, a test of the guards would fail later for a reason that names no Node.
 */
export function needAllowedNode(lines) {
  if (!nodeRefusal || !lines.some(line => line.startsWith(`node_not_found: ${process.execPath}: `))) return;
  throw new Error(`This test needs a Node that only root can change, such as /usr/bin/node. It runs with ${process.execPath}, which the plugin refuses while its guards are on. `
    + `Run the tests again with such a Node, for example: PATH=/usr/bin:$PATH npm test. The plugin's reason: ${nodeRefusal}`);
}

/** Runs the plugin as Paseo does: call it, keep the cleanup function. */
export function start(t, root, room, { cabinet, fresh = false, cabinetHome = path.dirname(root), autoBind = true, openMs, settleMs = 10, patienceMs, disconnectMs, callOptions, wakeOptions, moveOptions, workerOptions, tieOptions, programOptions, workingOptions, ...options } = {}) {
  const lines = [], events = [], exits = [], hooks = {}, calls = {};
  if (!options.env?.PASEO_HOME && !existsSync(paseoHome(root))) {
    configurePaseo(root, { source: 'directory', path: '/plugin', enabled: true });
    writeFileSync(path.join(paseoHome(root), 'server-id'), `${SERVER_ID}\n`);
  }
  const share = path.join(path.dirname(root), 'share');
  if (cabinet && autoBind && !existsSync(bindingFile(root))) {
    bind(cabinetHome, { version: 1, daemon_home: paseoHome(root), server_id: SERVER_ID, storage: root, share_folder: share });
  } else if (!cabinet && !fresh && isEmptyRealStorage(root)) {
    // Ordinary tests run untied as after 0.5.0 unless `fresh: true` leaves storage empty for R2 tests.
    mkdirSync(root, { recursive: true, mode: 0o700 });
    writeFileSync(path.join(root, 'bindings.json'), '{"version":1,"agents":{}}\n', { mode: 0o600 });
  }
  const resolvedProgramOptions = programOptions !== undefined ? programOptions : (!cabinet ? fakePaseoBase(t) : {});
  const contribute = createPlugin({
    cabinetHome, connectorSource, shimSource, commandSource, pageCalls: { read: { name: 'read' }, mark: { name: 'mark' } },
    // A share folder that does not exist, never the one in the real home folder.
    env: { AC_COWORK_URL: room.origin, AC_COWORK_SHARE_DIR: share, PASEO_ROOMS_HOME: root, PASEO_HOME: paseoHome(root), [ROOT_OVERRIDE]: incidents(root), ...options.env }, log: line => lines.push(line), exit: code => exits.push(code),
    seatOptions: { fetchFn: room.fetchFn, retryMs: [10, 20], onEvent: event => { events.push(event); }, ...options },
    callOptions: { ...(openMs && { openMs }), ...callOptions }, roomsOptions: { settleMs, ...(patienceMs && { patienceMs }), ...(disconnectMs !== undefined && { disconnectMs }), ...options.roomsOptions },
    moveOptions: { retryMs: [20, 50], ...moveOptions },
    wakeOptions: { settleMs: 20, retryMs: [20, 50], ...wakeOptions },
    workerOptions,
    tieOptions,
    programOptions: resolvedProgramOptions,
    workingOptions,
  });
  const cleanup = contribute({ addHook: (name, handler) => { hooks[name] = handler; }, handle: ({ name }, handler) => { calls[name] = async input => JSON.parse((await handler(input)).json); } });
  stopBeforeRemoval(t, cleanup);
  if (!withAnyNode.has(t)) needAllowedNode(lines);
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
  const { root, room, ids } = await setup(t, options?.roomOptions), plugin = start(t, root, room, options);
  const paseo = new FakePaseo(plugin, { 'agent-a': agent, 'agent-b': {}, 'agent-c': {}, other: {} });
  await allPoll(room, agents);
  await paseo.endTurn('other');
  return { root, room, ids, plugin, paseo };
}

/** Runs the `rooms` command that the plugin installed, as the owner does in a terminal. */
export function runRooms(root, args, input = '') {
  return new Promise(resolve => {
    const child = execFile(process.execPath, [path.join(root, 'runtime', 'rooms.mjs'), ...args], { env: {}, timeout: 15000, killSignal: 'SIGKILL' }, (error, stdout, stderr) => resolve({ code: error ? error.code : 0, stdout, stderr }));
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
