import { AsyncLocalStorage } from 'node:async_hooks';

// The connector confirms messages to the room as soon as it has read them, before the agent has them.
// An answer that is then lost would take the messages with it. So the confirmation is held back until
// the shim has passed the answer on. Until then the events stay in the connector's saved inbox, and
// the next `ac_messages` returns them, also after a restart.

const current = new AsyncLocalStorage();

/** True for requests that a running tool call makes, not for the polling beside it. */
export const inToolCall = () => current.getStore()?.running === true;

/**
 * Runs a tool. Resolves with its result and the events to confirm once the agent has it. The connector
 * may fail after it has handed over the events. The agent then gets an error instead of the messages,
 * so there is nothing to confirm.
 */
export async function runTool(name, run) {
  const call = { running: true, held: name === 'ac_messages' ? [] : null };
  try {
    const result = await current.run(call, run);
    return { result, events: result.isError ? [] : call.held ?? [] };
  } finally { call.running = false; }
}

/** Adds `client.confirm(events)` and makes `runTool` able to hold a confirmation back. */
export function confirmOnReceipt(client) {
  const acknowledge = client.acknowledge.bind(client), pruneHeartbeats = client.pruneHeartbeats.bind(client);
  client.acknowledge = async events => {
    const held = current.getStore()?.held;
    if (held) held.push(...events); else await acknowledge(events);
  };
  // This one drops outdated heartbeats, which the agent never sees.
  client.pruneHeartbeats = session => current.exit(() => pruneHeartbeats(session));

  const received = new Set();
  client.confirm = async (events = []) => {
    for (const event of events) received.add(event.event_id);
    const open = (client.row?.staged ?? []).filter(event => received.has(event.event_id));
    // The room accepts at most 100 in one request.
    for (let offset = 0; offset < open.length; offset += 100) await acknowledge(open.slice(offset, offset + 100));
    received.clear();
  };
}
