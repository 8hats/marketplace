// `ac_messages` can start at a point that the agent names: after the last message that it has seen, or at a time.
// The connector knows no such point, but it selects unread events by id. So the later ones are named to it. The
// older ones are neither confirmed nor changed: they stay unread, and a call without a starting point returns them.
import { failure } from './failure.mjs';

/** The most ids that the connector accepts in one call. */
const MAX_IDS = 100;
/** How many the connector reads without a limit. */
const DEFAULT_IDS = 50;
/** The most results of commands in one call. The connector reads them all before the answer is cut, and each can be large. */
const MAX_RESULTS = 10;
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

/**
 * The connector's answer with the news of the room first. The connector gives the oldest event first, and the room
 * writes one for each command of the agent, with all that it returned. So a message could wait behind many of these.
 * Here they come only when no news is left. With a starting point, only the events after it: `skipped` counts the
 * older ones.
 */
export async function readUnread(client, handler, { after_wire_id, since, ...args }, isAfter) {
  const isOlder = event => isAfter?.({ id: event.resource.id, seq: event.seq, at: event.at }) === false;
  // The connector passes over what it cannot give now, also when it is named. So that is not named: it would take the
  // place of what can be given.
  const isCurrent = await client.pruneHeartbeats(), now = Date.now();
  const canGive = event => event.resource.kind !== 'attachment' && !client.isRead(event) && (isCurrent || event.kind !== 'roomHeartbeatNotice') && !(event.retry_after > now);
  const waiting = (client.row?.staged ?? []).filter(event => canGive(event) && !isOlder(event));
  const isResult = event => event.resource.kind === 'command', news = waiting.filter(event => !isResult(event)), results = waiting.filter(isResult);
  // Without an event: an id that none has, for the connector's own empty answer.
  const readUpTo = (events, most) => handler({ ...args, wire_ids: events.length > 0 ? events.slice(0, most).map(event => event.event_id) : ['none'] }, {});
  const deferred = [];
  let answer = null;
  /** Reads the first of the events, and returns how many it asked for. */
  const read = async (events, most) => {
    for (let count = Math.min(most, events.length, args.limit ?? DEFAULT_IDS); ; count = Math.floor(count / 2)) {
      answer = await readUpTo(events, count);
      // The connector fails above 3 MB, before it has confirmed anything. So fewer can be read instead.
      if (count > 1 && answer.isError && answer.structuredContent.error?.code === 'response_too_large') continue;
      deferred.push(...answer.structuredContent.deferred_event_ids ?? []);
      return count;
    }
  };
  const isEmpty = () => !answer || (!answer.isError && answer.structuredContent.messages.length === 0);
  // The oldest news may be there but not readable now. Then newer ones come first, and the results only if none can be read.
  for (let tried = 0, most = Math.min(news.length, MAX_IDS); tried < most && isEmpty();) tried += await read(news.slice(tried), most - tried);
  if (isEmpty() && (results.length > 0 || !answer)) await read(results, MAX_RESULTS);
  if (!answer.isError && deferred.length > 0) answer.structuredContent.deferred_event_ids = deferred;
  if (answer.isError) return answer;
  // Results that the agent has already, and whose confirmation is on the way, are not left for it.
  answer.structuredContent.remaining = Math.max(0, answer.structuredContent.remaining - (client.row?.staged ?? []).filter(client.isRead).length);
  if (!isAfter) return answer;
  // Counted now: the connector may have dropped outdated notices meanwhile, and what it returns stays in the list until
  // the agent has it.
  const older = (client.row?.staged ?? []).filter(event => isOlder(event) && !client.isRead(event)).length, { remaining = 0 } = answer.structuredContent, skipped = Math.min(older, remaining);
  return { ...answer, structuredContent: { ...answer.structuredContent, remaining: remaining - skipped, skipped } };
}
