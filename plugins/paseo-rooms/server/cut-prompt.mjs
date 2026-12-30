/**
 * Detects the exact Paseo cut-prompt course (our wake's turn ended "canceled", the very next turn started
 * within 1000 ms on one monotonic clock, held no wake of Rooms, ended "failed", and had no answer and no
 * tool call of the agent), verifies it from Paseo's timeline by turn id within a bounded timeout, and
 * coordinates at-most-once delivery per failed turn (attached to the next notice, or sent as a short
 * standalone notice when no other notice follows).
 * Kept in memory only: nothing is written to storage.
 */

export const CUT_PROMPT_SENTENCE = 'The turn before this notice ended with an error before you could answer; your person did not stop it. If their last message has no answer yet, answer it now.';

/**
 * Default timeout for reading Paseo's timeline before attaching the sentence to a wake or reminder.
 * Local Paseo IPC normally responds in a few ms; 200 ms leaves headroom for a busy host while ensuring
 * a stalled timeline read never noticeably delays a wake or reminder.
 */
export const DEFAULT_CUT_PROMPT_TIMEOUT_MS = 200;

/**
 * Default timeout for the standalone cut-prompt notice, which delays no wake or reminder.
 * Combined with one repeat, this tolerates brief IPC hiccups without waiting indefinitely.
 */
export const DEFAULT_CUT_PROMPT_STANDALONE_TIMEOUT_MS = 2000;

/**
 * Maximum monotonic gap between the end of our canceled wake turn and the start of the failed prompt turn.
 * In all 15 measured losses the prompt turn started at most 10 ms after the canceled wake turn ended;
 * 1000 ms leaves generous headroom for host jitter while excluding a person who stops a turn and writes later.
 */
export const DEFAULT_CUT_PROMPT_GAP_MS = 1000;

/**
 * Hard bound on retrying a standalone cut-prompt notice while the agent is transiently busy,
 * awaiting permission, or has queued messages.
 */
export const DEFAULT_CUT_PROMPT_WAIT_MS = 5 * 60 * 1000;

/** Initial standalone timeline read plus one repeat when Paseo's timeline is slow or unreadable. */
export const MAX_STANDALONE_TIMELINE_ATTEMPTS = 2;

const MAX_REMEMBERED_IDS = 64;
const ROOMS_PREFIX = '[Paseo Rooms]';
const BUSY_STATUSES = ['running', 'initializing'];

/** Appends the cut-prompt sentence as a separate paragraph, standing apart from the automatic-notice sentence. */
export function withCutPromptNotice(text) {
  return `${text}\n\n${CUT_PROMPT_SENTENCE}`;
}

/** Short standalone notice when the look after a cut prompt sends no other notice. */
export function cutPromptNoticeText() {
  return `${ROOMS_PREFIX} This is an automatic notice; it does not report any unread room messages.\n\n${CUT_PROMPT_SENTENCE}`;
}

function remember(set, id) {
  if (typeof id !== 'string' || id.length === 0) return;
  if (set.has(id)) { set.delete(id); set.add(id); return; }
  set.add(id);
  while (set.size > MAX_REMEMBERED_IDS) set.delete(set.values().next().value);
}

/** Whether a timeline `user_message` entry holds one of our known wake ids. */
function isOurWakeItem(item, wakeIds) {
  if (!item || item.type !== 'user_message') return false;
  for (const id of wakeIds) {
    if (item.clientMessageId === id || item.messageId === id || (typeof item.text === 'string' && item.text.includes(id))) return true;
  }
  return false;
}

/** Whether a timeline `user_message` entry holds any wake or notice of Rooms. */
function isRoomsNoticeItem(item, wakeIds) {
  if (!item || item.type !== 'user_message') return false;
  if (isOurWakeItem(item, wakeIds)) return true;
  return typeof item.text === 'string' && item.text.trimStart().startsWith(ROOMS_PREFIX);
}

/**
 * Verifies a candidate `{ canceledTurnId, failedTurnId }` pair against Paseo timeline tail entries by turn id.
 * Entries without a `turnId` (such as Paseo's diagnostic `[System Error]` entry after a failed turn) do not
 * count as a turn or as part of `failedTurnId`, while any later `user_message` after `failedTurnId` still
 * proves a newer prompt arrived.
 */
export function matchesCutPromptTimeline(entries, { canceledTurnId, failedTurnId }, wakeIds) {
  if (!Array.isArray(entries) || !canceledTurnId || !failedTurnId || canceledTurnId === failedTurnId) return false;
  const turnIds = [];
  const byTurn = new Map();
  let lastFailedIndex = -1;
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index];
    const turnId = entry?.turnId;
    if (typeof turnId !== 'string' || turnId.length === 0) continue;
    if (!byTurn.has(turnId)) {
      turnIds.push(turnId);
      byTurn.set(turnId, []);
    }
    byTurn.get(turnId).push(entry.item);
    if (turnId === failedTurnId) lastFailedIndex = index;
  }
  if (turnIds.length < 2) return false;
  if (turnIds.at(-1) !== failedTurnId) return false;
  if (turnIds.at(-2) !== canceledTurnId) return false;
  // Guard against any newer user message appended without a turnId after the failed turn.
  for (let index = lastFailedIndex + 1; index < entries.length; index++) {
    if (entries[index]?.item?.type === 'user_message') return false;
  }

  const canceledItems = byTurn.get(canceledTurnId);
  const failedItems = byTurn.get(failedTurnId);
  if (!canceledItems.some(item => isOurWakeItem(item, wakeIds))) return false;

  const failedUserMessages = failedItems.filter(item => item?.type === 'user_message');
  if (failedUserMessages.length === 0) return false;
  if (failedUserMessages.some(item => isRoomsNoticeItem(item, wakeIds))) return false;
  if (failedItems.some(item => item?.type === 'assistant_message' || item?.type === 'tool_call')) return false;
  return true;
}

/** Runs `fn()` with a hard timeout; never throws and never leaks an unhandled rejection after timing out. */
export async function withinTimeout(ms, fn) {
  let timer;
  let timedOut = false;
  const work = Promise.resolve().then(fn);
  work.catch(() => {});
  const timeout = new Promise(resolve => {
    timer = setTimeout(() => { timedOut = true; resolve({ ok: false, timedOut: true }); }, ms);
    timer.unref();
  });
  try {
    const result = await Promise.race([
      work.then(value => ({ ok: true, value }), () => ({ ok: false, timedOut: false })),
      timeout,
    ]);
    return timedOut ? { ok: false, timedOut: true } : result;
  } finally {
    clearTimeout(timer);
  }
}

/** Per-agent in-memory tracker for the cut-prompt course. */
export class CutPromptTracker {
  #agents = new Map();
  #maxGapMs;
  #maxWaitMs;
  #now;

  constructor({ maxGapMs = DEFAULT_CUT_PROMPT_GAP_MS, maxWaitMs = DEFAULT_CUT_PROMPT_WAIT_MS, now = () => performance.now() } = {}) {
    this.#maxGapMs = maxGapMs;
    this.#maxWaitMs = maxWaitMs;
    this.#now = now;
  }

  #agent(agentId) {
    let state = this.#agents.get(agentId);
    if (!state) {
      state = { knownWakeIds: new Set(), notifiedTurnIds: new Set(), lastStarted: null, lastEnded: null, pending: null, timer: null, sending: false };
      this.#agents.set(agentId, state);
    }
    return state;
  }

  /** Records a wake id belonging to this plugin for `agentId` (never a standalone cut-prompt notice). */
  recordWake(agentId, id) {
    remember(this.#agent(agentId).knownWakeIds, id);
  }

  /**
   * Records the start of a turn on the monotonic clock. Any earlier pending failed turn is no longer
   * the last turn once a different turn starts.
   */
  turnStarted(agentId, turnId) {
    const state = this.#agent(agentId);
    const id = typeof turnId === 'string' && turnId.length > 0 ? turnId : null;
    if (id) state.lastStarted = { turnId: id, startedAt: this.#now() };
    if (state.pending && id !== state.pending.failedTurnId) this.clearPending(agentId);
  }

  /**
   * Records the end of a turn on the same monotonic clock.
   * Requires a seen start of the failed turn within `maxGapMs` of the canceled turn's end.
   * @returns the new pending entry if the exact `canceled -> failed` sequence just ended, else `null`.
   */
  turnEnded(agentId, turnId, outcome) {
    const state = this.#agent(agentId);
    const endedAt = this.#now();
    const kind = outcome?.kind ?? null;
    const id = typeof turnId === 'string' && turnId.length > 0 ? turnId : null;
    const previous = state.lastEnded;
    const startedAt = id && state.lastStarted?.turnId === id ? state.lastStarted.startedAt : null;
    if (id && state.lastStarted?.turnId === id) state.lastStarted = null;
    state.lastEnded = id && kind ? { turnId: id, kind, endedAt } : null;

    // Any later turn ending supersedes any previous pending failed turn.
    this.clearPending(agentId);

    if (kind !== 'failed' || !id || previous?.kind !== 'canceled' || !previous.turnId || previous.turnId === id) return null;
    if (state.notifiedTurnIds.has(id)) return null;
    if (startedAt === null || !Number.isFinite(previous.endedAt)) return null;
    const gapMs = startedAt - previous.endedAt;
    if (gapMs < 0 || gapMs > this.#maxGapMs) return null;

    state.pending = {
      canceledTurnId: previous.turnId,
      failedTurnId: id,
      deadlineAt: endedAt + this.#maxWaitMs,
      retryPause: 0,
      timelineFailures: 0,
    };
    return state.pending;
  }

  pending(agentId) {
    return this.#agents.get(agentId)?.pending ?? null;
  }

  remainingWaitMs(pending) {
    return pending ? pending.deadlineAt - this.#now() : 0;
  }

  hasNotified(agentId, failedTurnId) {
    return Boolean(this.#agents.get(agentId)?.notifiedTurnIds.has(failedTurnId));
  }

  /** Synchronously claims `failedTurnId` so at most one notice ever carries the sentence for that turn. */
  claim(agentId, failedTurnId) {
    const state = this.#agents.get(agentId);
    if (!state || state.pending?.failedTurnId !== failedTurnId || state.notifiedTurnIds.has(failedTurnId)) return null;
    const claimed = state.pending;
    remember(state.notifiedTurnIds, failedTurnId);
    this.clearPending(agentId);
    return claimed;
  }

  /**
   * Releases a claim ONLY when it is certain that no send was attempted (for example, saving bindings failed
   * or the pass became outdated before `agent.send` was called). Never called once `agent.send` has started.
   */
  unclaim(agentId, claimed) {
    if (!claimed) return false;
    const state = this.#agents.get(agentId);
    if (!state) return false;
    state.notifiedTurnIds.delete(claimed.failedTurnId);
    if (state.pending || state.lastEnded?.turnId !== claimed.failedTurnId) return false;
    if (state.lastStarted && state.lastStarted.turnId !== claimed.failedTurnId) return false;
    state.pending = { ...claimed };
    return true;
  }

  clearPending(agentId) {
    const state = this.#agents.get(agentId);
    if (!state) return;
    state.pending = null;
    if (state.timer) { clearTimeout(state.timer); state.timer = null; }
  }

  /** Agent archived or deleted: never send a standalone notice and never open it. */
  dropAgent(agentId) {
    const state = this.#agents.get(agentId);
    if (!state) return;
    this.clearPending(agentId);
    state.lastStarted = null;
    state.lastEnded = null;
  }

  wakeIdsFor(agentId, extraIds = []) {
    const ids = new Set(this.#agents.get(agentId)?.knownWakeIds ?? []);
    for (const id of extraIds) if (typeof id === 'string' && id.length > 0) ids.add(id);
    return ids;
  }

  /**
   * Verifies `pending` against Paseo's live state and timeline by turn id, bounded by one `timeoutMs` budget.
   * Uses the same readiness view as a reminder: not running/initializing, no open permission, queue empty,
   * not archived or deleted (allowing `idle`, `error`, and non-archived `closed`).
   * @returns {'match' | 'no_match' | 'busy' | 'queue_busy' | 'dropped' | 'unavailable'}
   */
  async verify(agentId, agent, pending, extraWakeIds, timeoutMs, { checkIdle = false, checkQueue = false } = {}) {
    if (!pending) return 'no_match';
    const wakeIds = this.wakeIdsFor(agentId, extraWakeIds);
    const result = await withinTimeout(timeoutMs, async () => {
      if (checkIdle) {
        const found = (await agent.refresh())?.agent;
        if (!found || found.archivedAt) return 'dropped';
        if (BUSY_STATUSES.includes(found.status) || found.pendingPermissions?.length > 0) return 'busy';
      }
      if (checkQueue) {
        const queue = await agent.queue.list();
        if (queue?.items?.length > 0) return 'queue_busy';
      }
      const timeline = await agent.timeline.refetch({ limit: 50, wholeTurns: true, direction: 'tail' });
      return matchesCutPromptTimeline(timeline?.entries, pending, wakeIds) ? 'match' : 'no_match';
    });
    if (!result.ok) return 'unavailable';
    return result.value;
  }

  scheduleFallback(agentId, delayMs, onFire) {
    const state = this.#agent(agentId);
    if (state.timer) clearTimeout(state.timer);
    state.timer = setTimeout(() => {
      state.timer = null;
      onFire();
    }, Math.max(0, delayMs));
    state.timer.unref();
  }

  hasFallbackTimer(agentId) {
    return Boolean(this.#agents.get(agentId)?.timer);
  }

  isSending(agentId) {
    return Boolean(this.#agents.get(agentId)?.sending);
  }

  setSending(agentId, value) {
    const state = this.#agents.get(agentId);
    if (state) state.sending = value;
  }

  stop() {
    for (const state of this.#agents.values()) {
      if (state.timer) { clearTimeout(state.timer); state.timer = null; }
    }
  }
}
