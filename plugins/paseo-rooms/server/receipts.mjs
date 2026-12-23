import { AsyncLocalStorage } from 'node:async_hooks';

// The connector confirms messages to the room as soon as it has read them, before the agent has them.
// An answer that is then lost would take the messages with it. So the confirmation is held back until
// the shim has passed the answer on. Until then the events stay in the connector's saved inbox, and
// the next `ac_messages` returns them, also after a restart.

const current = new AsyncLocalStorage();

/** True for requests that a running tool call makes, not for the polling beside it. */
export const inToolCall = () => current.getStore()?.running === true;

/**
 * Runs a tool. Resolves with its result, the events to confirm once the agent has it, and the ids of the
 * commands whose whole result it is, if they only read. The connector may fail after it has handed over the
 * events. The agent then gets an error instead of the messages, so there is nothing to confirm.
 */
export async function runTool(name, run) {
  const call = { running: true, held: name === 'ac_messages' ? [] : null, reads: [] };
  try {
    const result = await current.run(call, run);
    return { result, events: result.isError ? [] : call.held ?? [], reads: result.isError ? [] : call.reads };
  } finally { call.running = false; }
}

/** Adds `client.confirm(events)` and makes `runTool` able to hold a confirmation back. */
export function confirmOnReceipt(client) {
  const acknowledge = client.acknowledge.bind(client), pruneHeartbeats = client.pruneHeartbeats.bind(client);
  client.acknowledge = async events => {
    const held = current.getStore()?.held;
    if (held) held.push(...events); else await acknowledge(events);
  };
  // This one drops outdated heartbeats, which the agent never sees. `ac_messages` needs the answer more than once: the
  // room is asked only the first time.
  client.pruneHeartbeats = session => {
    const call = current.getStore(), prune = () => current.exit(() => pruneHeartbeats(session));
    return call?.held ? call.pruned ??= prune() : prune();
  };

  const received = new Set();
  client.confirm = async (events = []) => {
    for (const event of events) received.add(event.event_id);
    const open = (client.row?.staged ?? []).filter(event => received.has(event.event_id));
    // The room accepts at most 100 in one request.
    for (let offset = 0; offset < open.length; offset += 100) await acknowledge(open.slice(offset, offset + 100));
    received.clear();
  };
}

/**
 * The room writes an event for each command of the agent, also when it only read something. Adds
 * `client.confirmReads(ids)` for the commands whose result the agent has got as the tool's answer: their events are
 * confirmed, also those that come later, and do not count as unread. All others stay until `ac_messages` returns
 * them: after a lost answer, a result that was not ready, or a restart before the event came, and what a command
 * changed. `client.isRead(event)` tells of an event whether its confirmation is only on the way, and
 * `client.flushReads()` repeats the ones that failed and resolves after this attempt.
 * Call this before `confirmOnReceipt`: these confirmations have nothing to do with what a tool call holds back.
 */
export function confirmReads(client) {
  const wake = client.wake.bind(client), acknowledge = client.acknowledge.bind(client), mutation = client.mutation.bind(client);
  const received = new Set();
  client.mutation = async (route, options) => {
    const value = await mutation(route, options);
    // The room says `committed` for a change and `pending` while the result is not there.
    if (route === '/commands' && value?.result?.status === 'ok') current.getStore()?.reads.push(value.command_id);
    return value;
  };
  let confirmed = Promise.resolve();
  const confirm = async () => {
    const open = (client.row?.staged ?? []).filter(event => event.resource.kind === 'command' && received.has(event.resource.id));
    // The room accepts at most 100 in one request.
    for (let offset = 0; offset < open.length; offset += 100) {
      const events = open.slice(offset, offset + 100);
      await acknowledge(events);
      for (const event of events) received.delete(event.resource.id);
    }
  };
  // One after another, and not as a part of the tool call that may be running. What fails is repeated with the next.
  const start = () => { confirmed = current.exit(() => confirmed.then(confirm).catch(() => {})); return confirmed; };
  client.flushReads = start;
  client.isRead = event => event.resource.kind === 'command' && received.has(event.resource.id);
  client.confirmReads = ids => {
    for (const id of ids) received.add(id);
    if (ids.length > 0) start();
  };
  client.wake = event => {
    if (received.has(event.resource?.id)) start();
    wake(event);
  };
}
