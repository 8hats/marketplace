// The connector starts a new connection at the room's first event, so the whole history would arrive as
// unread messages. What was in the room before the agent joined counts as delivered instead. The agent
// can still read it with `ac_read`.
import { failure } from './failure.mjs';

/** The room writes this event while it accepts the invitation link, so it divides old from new exactly. */
export const isJoin = (event, row) => Boolean(row.membership_id) && Number.isSafeInteger(event?.seq) && event.kind === 'exchangeAgentInvitation' && event.resource?.kind === 'members' && event.resource.id === row.membership_id;

/**
 * Moves a saved connection behind the agent's own join, once: also one whose history an earlier version of the
 * plugin loaded, in part or in full. Call this under the lease and before the connector loads the record. The
 * record changes in one write at the end, so a failure or a stop before it changes nothing, and the next
 * attempt starts over. Without a join in the room nothing tells what is new, and the record stays as it is.
 * @param onHistory gets the number of the join, before the record changes.
 */
export async function skipHistory(client, connectionId, { onHistory, log }) {
  const row = await client.store.load(connectionId), files = [];
  if (row.history_end !== undefined) return;
  let after = 0, join, more = true;
  while (more && !join) {
    let page;
    try { page = await client.request(`/events?after=${after}&limit=100&wait_ms=0`, { origin: row.origin, credential: row.credential }); }
    catch (error) {
      // Revoked, expired, or a room that is gone or closed. The connector meets the same answer, stops for good and
      // reports it.
      if (error.diagnostic?.reason === 'http_auth' || ['not_found', 'invalid_state'].includes(error.code)) return;
      throw error;
    }
    if (!Array.isArray(page?.events) || !Number.isSafeInteger(page.cursor) || typeof page.has_more !== 'boolean' || (page.has_more && page.cursor <= after)) throw failure('invalid_central_response', 'The room answered with something else than events.');
    join = page.events.find(event => isJoin(event, row));
    files.push(...page.events.filter(event => event?.resource?.kind === 'attachment' && !(event.seq > join?.seq)).map(event => event.resource.id));
    more = page.has_more;
    after = page.cursor;
  }
  if (!join) {
    log('found no join event in the room, so its history counts as new');
    return client.store.save({ ...row, history_end: 0 });
  }
  onHistory(join.seq);
  await client.store.save({
    ...row, history_end: join.seq, cursor: Math.max(row.cursor, join.seq), staged: row.staged.filter(event => event.seq > join.seq),
    // `ac_files` lists what is not in here, the oldest first.
    consumed_files: [...new Set([...row.consumed_files, ...files])],
  });
  log('starts after its join, what is older counts as delivered');
}
