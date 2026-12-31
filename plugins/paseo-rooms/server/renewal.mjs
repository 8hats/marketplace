import { failure } from './failure.mjs';

// The connector renews a credential in three steps: mark the saved record, ask the server, save the
// new credential. The server revokes the old credential and returns the new one in a single step, and
// returns it only once. If the process dies before the new one is saved, it is lost. After a renewal
// without an answer the connector asks whether the old credential still works, and if so, tries again.

export const isRenewal = url => new URL(url).pathname.endsWith('/credentials/rotate');
/** How long before its end a credential is renewed. Match CentralClient.renewCredential in the pinned connector. */
export const renewalWindowMs = 24 * 60 * 60 * 1000;
// First and longest pause after a failed renewal.
const [firstPauseMs, longestPauseMs] = [1000, 5 * 60 * 1000];

/**
 * Lets a renewal start only right after a successful poll. The renewal then most likely takes one
 * round trip, and a start without a network marks nothing. A seat whose inbox is full does not poll,
 * so it may renew without one; otherwise its credential would expire.
 *
 * The connector tries a failed renewal again, but it forgets the failure after each successful poll. So the
 * growing pause between renewals is kept here. Meanwhile the seat polls as usual.
 */
export function renewOnlyAfterPoll(client) {
  let failures = 0, nextAt = 0;
  // At startup and on reconnect the first successful poll proves reachability. A due credential
  // might expire while an idle room waits for events, so request the current page immediately, or
  // after a failed renewal wait no longer than until the next one.
  const request = client.request.bind(client);
  client.request = (route, options) => {
    if (route.startsWith('/events?') && Date.parse(client.row?.expires_at) - Date.now() <= renewalWindowMs) {
      const untilNext = Math.max(0, nextAt - Date.now());
      route = route.replace(/\bwait_ms=(\d+)/, (_, waitMs) => `wait_ms=${Math.min(waitMs, untilNext)}`);
    }
    return request(route, options);
  };
  const renew = client.renewCredential.bind(client);
  client.renewCredential = async () => {
    if (Date.now() < nextAt || (client.monitorState !== 'backpressure' && (client.monitorState !== 'running' || client.lastSuccessAt === null))) return;
    try {
      await renew();
      [failures, nextAt] = [0, 0];
    } catch (error) {
      // Close to the end of the credential the pauses get shorter again, so that the last chances are used.
      const left = Date.parse(client.row?.expires_at) - Date.now();
      nextAt = Date.now() + Math.max(firstPauseMs, Math.round(Math.min(longestPauseMs, firstPauseMs * 2 ** failures++, left / 2)));
      throw error;
    }
  };
}

/**
 * Restore selects only watched rows. Recheck under the connector's lease in case a disconnect
 * won the race, and keep that same lease through settlement and binding. A normal explicit
 * connect can enable watching again, so only intercept acquisition during restore.
 * @param prepare may change the saved record, before the connector loads it.
 */
export function restoreWatchedSeat(client, connectionId, prepare = async () => {}) {
  const { store } = client;
  const restore = client.restore.bind(client), acquire = store.acquire.bind(store);
  client.restore = async () => {
    store.acquire = async id => {
      await acquire(id);
      try {
        const row = await store.load(id);
        if (row.watch_enabled !== true) throw failure('connection_not_watched', 'Watching is disabled for this connection.');
        if (row.rotation_pending) await settleRenewal(client, row);
        await prepare();
      } catch (error) {
        await store.release(id);
        throw error;
      }
    };
    try { return await restore({ connection_id: connectionId }); }
    finally { store.acquire = acquire; }
  };
}

/**
 * Settles a renewal that an earlier process started and did not confirm, by asking the server whether
 * the saved credential still works. If it does, the renewal did not take effect: remove the mark. If
 * the server refuses it, the new credential is lost and only a new invitation helps. Any other answer
 * proves nothing, so the mark stays and the seat is tried again later. The connector would make the same check, but
 * only once the seat is open. Without the mark it does not repeat it.
 */
async function settleRenewal(client, row) {
  try { await client.request('/session', { origin: row.origin, credential: row.credential }); }
  catch (error) {
    if (error.code !== 'unauthenticated') throw error;
    throw failure('credential_rotation_uncertain', 'The credential was replaced or expired, and no new one was saved.', { final: true });
  }
  await client.store.save({ ...row, rotation_pending: false });
}
