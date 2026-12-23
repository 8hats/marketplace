// `ac_messages` can start at a point that the agent names: after the last message that it has seen, or at a time.
// The connector knows no such point, but it selects unread events by id. So the later ones are named to it. The
// older ones are neither confirmed nor changed: they stay unread, and a call without a starting point returns them.
import { failure } from './failure.mjs';

/** The most ids that the connector accepts in one call. */
const MAX_IDS = 100;
const ISO_TIME = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2}))?$/;
const UNAVAILABLE = ['not_found', 'forbidden', 'result_visibility_changed'];

/** The tool as agents see it: with the two arguments, which the connector does not have. */
export function withStart(tool) {
  if (tool.name !== 'ac_messages') return tool;
  return {
    ...tool,
    description: `${tool.description} To start later than the oldest unread one, pass after_wire_id or since. What is older then stays unread, and "skipped" counts it.`,
    inputSchema: { ...tool.inputSchema, properties: { ...tool.inputSchema.properties,
      after_wire_id: { type: 'string', minLength: 1, maxLength: 128, description: 'The wire_id of the last message that you have seen. Returns only unread messages after it, the oldest first.' },
      since: { type: 'string', description: 'An ISO 8601 time with a time zone, for example 2026-12-23T08:00:00Z. Returns only unread messages from this time on, the oldest first.' },
    } },
  };
}

/** Refuses a wrong starting point before anything is read. */
export function checkStart({ wire_ids, after_wire_id, since }) {
  if ([wire_ids, after_wire_id, since].filter(value => value !== undefined).length > 1) throw failure('invalid_request', 'Pass only one of wire_ids, after_wire_id and since.');
  if (after_wire_id !== undefined && (typeof after_wire_id !== 'string' || after_wire_id === '' || after_wire_id.length > 128)) throw failure('invalid_request', 'after_wire_id must be the wire_id of a message.');
  if (since !== undefined && !(typeof since === 'string' && ISO_TIME.test(since) && Number.isFinite(Date.parse(since)))) throw failure('invalid_request', 'since must be an ISO 8601 time with a time zone, for example 2026-12-23T08:00:00Z.');
}

/**
 * Tells of an event `{ id, seq, at }` whether it comes after the starting point: undefined if its time is needed and
 * missing. Returns null without a starting point.
 * @param given the messages that the agent was given without proof, as `{ id, seq }`.
 */
export async function startOf(client, { after_wire_id: id, since }, given) {
  const isFrom = (event, time) => (event.at === undefined ? undefined : Date.parse(event.at) >= time);
  if (since !== undefined) return event => isFrom(event, Date.parse(since));
  if (id === undefined) return null;
  if (!client.row) throw failure('not_connected', 'This agent has no open room connection.');
  const seq = client.row.staged.find(event => [event.resource.id, event.event_id].includes(id))?.seq ?? given.find(item => item.id === id)?.seq;
  if (seq !== undefined) return event => event.seq > seq;
  // The agent has it for good, so only the room still knows it, and tells its time but not its number. The room
  // writes a message before its event, so every later event has this time or a later one.
  let message;
  try { message = await client.request(`/messages/${encodeURIComponent(id)}`); }
  catch (error) {
    if (!UNAVAILABLE.includes(error.code)) throw error;
    throw failure('unknown_message', 'The room has no message with this after_wire_id that you can read. Nothing was returned or changed. Check the id, or pass since.');
  }
  const at = Date.parse(message.at);
  if (!Number.isFinite(at)) throw failure('invalid_central_response', 'The room did not tell the time of this message. Pass since.');
  return event => (event.id === id ? false : isFrom(event, at));
}

/** The connector's answer with only the events after the starting point. `skipped` counts the older ones. */
export async function readAfter(client, handler, { after_wire_id, since, ...args }, isAfter) {
  const staged = client.row?.staged ?? [], later = staged.filter(event => isAfter({ id: event.resource.id, seq: event.seq, at: event.at }) !== false);
  const ids = later.filter(event => event.resource.kind !== 'attachment').slice(0, MAX_IDS).map(event => event.event_id);
  // Without a later one: an id that no event has, for the connector's own empty answer.
  const result = await handler({ ...args, wire_ids: ids.length > 0 ? ids : ['none'] }, {});
  if (result.isError) return result;
  // Counted now: the connector may have dropped outdated notices meanwhile, and what it returns stays in the list until
  // the agent has it.
  const older = (client.row?.staged ?? []).filter(event => isAfter({ id: event.resource.id, seq: event.seq, at: event.at }) === false).length;
  const { remaining = 0 } = result.structuredContent, skipped = Math.min(older, remaining);
  return { ...result, structuredContent: { ...result.structuredContent, remaining: remaining - skipped, skipped } };
}
