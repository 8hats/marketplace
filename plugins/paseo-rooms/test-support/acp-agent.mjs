// A stand-in for an agent's provider, for the checks in `scripts`. Paseo starts it as a custom ACP
// provider: `node acp-agent.mjs <folder>`. Like a real one it starts the MCP servers that Paseo gives
// a session. It uses no model and no login. It writes what happens to `<folder>/events.jsonl`.
// Prompts: "hold <name>" works until `<folder>/release-<name>` exists, "post <text>" posts to the room,
// "read <name>" works until `<folder>/read-<name>` exists, reads the room's messages, then goes on like "hold".
// "lose <name>" is like "read", but Paseo is not told what the tool returned.
// "record <name>" calls `room_requests_record` with the JSON in `<folder>/record-<name>.json`.
// The plugin's wake is a prompt too: it reads the room's messages, as the wake says.
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { ShimClient } from './shim.mjs';

const folder = process.argv[2];
let sessionId = null, servers = {}, cancelled = false;
const event = (name, more = {}) => appendFileSync(path.join(folder, 'events.jsonl'), `${JSON.stringify({ at: Date.now(), pid: process.pid, sessionId, event: name, ...more })}\n`);
const write = message => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
const update = value => write({ method: 'session/update', params: { sessionId, update: value } });
const say = text => update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });

async function open(id, mcpServers) {
  sessionId = id;
  servers = {};
  const tools = {};
  // Paseo also passes its own server, over HTTP. It is not needed here.
  for (const { name, command, args, env } of mcpServers.filter(server => server.command)) {
    servers[name] = new ShimClient({ command, args, env: Object.fromEntries(env.map(item => [item.name, item.value])) });
    await servers[name].open();
    tools[name] = (await servers[name].tools()).map(tool => tool.name);
  }
  event('opened', { tools });
}

async function prompt(text) {
  const [, action, value] = /^(\w+) (.*)$/s.exec(text.trim()) ?? [];
  event('turn started', { text });
  cancelled = false;
  const read = async () => {
    // Tells Paseo about the call, as real providers do. Paseo takes the tool's name from `_meta`.
    const call = { toolCallId: randomUUID(), _meta: { tool_name: 'mcp__paseo-rooms__ac_messages' } };
    if (servers['paseo-rooms']) update({ sessionUpdate: 'tool_call', ...call, title: 'ac_messages', kind: 'other', status: 'in_progress', rawInput: {} });
    const answer = await servers['paseo-rooms']?.call('ac_messages');
    if (answer) {
      const content = action === 'lose' ? [] : [{ type: 'content', content: { type: 'text', text: JSON.stringify(answer) } }];
      update({ sessionUpdate: 'tool_call_update', ...call, status: answer.isError ? 'failed' : 'completed', content });
    }
    event('read', { texts: answer?.messages?.map(message => message.text) ?? null, repeats: answer?.messages?.filter(message => message.repeat).length, remaining: answer?.remaining });
    return answer;
  };
  if (action === 'read' || action === 'lose') { while (!cancelled && !existsSync(path.join(folder, `read-${value}`))) await delay(20); await read(); }
  if (['hold', 'read', 'lose'].includes(action)) while (!cancelled && !existsSync(path.join(folder, `release-${value}`))) await delay(20);
  if (action === 'post') {
    const answer = servers['paseo-rooms'] ? await servers['paseo-rooms'].call('ac_message', { text: value }) : { isError: true, code: 'no_room_tools' };
    event('posted', { answer });
  }
  if (action === 'record') event('recorded', { name: value, answer: await servers['paseo-rooms']?.call('room_requests_record', JSON.parse(readFileSync(path.join(folder, `record-${value}.json`), 'utf8'))) });
  // As the answer asks, it calls again while something is left.
  if (text.includes('[Paseo Rooms]')) while ((await read())?.note?.includes('ac_messages again'));
  say(cancelled ? 'interrupted' : `finished ${action ?? 'a wake'}`);
  event('turn finished', { text, cancelled });
  return { stopReason: cancelled ? 'cancelled' : 'end_turn' };
}

const methods = {
  initialize: () => ({ protocolVersion: 1, agentCapabilities: { loadSession: true }, authMethods: [] }),
  'session/new': async ({ mcpServers }) => { const id = randomUUID(); await open(id, mcpServers); return { sessionId: id }; },
  'session/load': async ({ sessionId: id, mcpServers }) => { await open(id, mcpServers); return {}; },
  'session/prompt': ({ prompt: parts }) => prompt(parts.filter(part => part.type === 'text').map(part => part.text).join('')),
  'session/cancel': () => { cancelled = true; event('cancel'); },
};

createInterface({ input: process.stdin }).on('line', async line => {
  const { id, method, params } = JSON.parse(line);
  if (!method) return;
  const run = methods[method];
  try {
    const result = run && await run(params);
    if (id !== undefined) write(run ? { id, result } : { id, error: { code: -32601, message: 'Method not found' } });
  } catch (error) { event('error', { method, message: String(error) }); if (id !== undefined) write({ id, error: { code: -32603, message: String(error) } }); }
}).on('close', async () => { await Promise.all(Object.values(servers).map(server => server.close())); process.exit(0); });
