// A wake whose turn failed before the agent did anything, for example at a usage limit. It told the agent nothing, so it
// comes again. Paseo tells only that a turn failed. That the agent did nothing is read from the timeline, and in every
// doubt the turn counts as one that the agent had.

const MINUTE = 60 * 1000;
/**
 * The pauses before each further try, and their end. A short fault is over after the first ones. A limit that lasts
 * hours gets a try every two hours, so that its end is noticed soon enough. The last try is almost 26 hours after the first,
 * so a limit per day has ended once by then. Each try adds a message to the agent's chat, so there are no more than these 17,
 * which with the first makes 18 wakes.
 */
export const REFUSED_PAUSES_MS = [1, 5, 15, 30, 60, ...Array(12).fill(120)].map(minutes => minutes * MINUTE);

/**
 * After how many refused wakes in a row it is a fault, while the tries go on. The third comes about six minutes after the first,
 * so a short disturbance is over by then, and the next try is a quarter of an hour away. Until then only `rooms status` says it.
 */
export const REFUSED_FAULT = 3;

/**
 * How long after a failure it counts. A daemon that is being stopped can end the app of an agent first, which looks like
 * a failed turn. The plugin is stopped soon after, and that turn then counts as one that the agent had.
 */
export const REFUSED_SURE_MS = 3000;

/**
 * An app may answer a person's stop with an error, and an app that somebody ended can do nothing else. Paseo passes both
 * on as a failed turn. The numbers are the exit codes after SIGINT, SIGKILL and SIGTERM.
 */
const STOPPED = /abort|cancel|interrupt|terminat|\bstop(?:ped)?\b|\bkill(?:ed)?\b|\bSIG(?:INT|TERM|KILL|HUP|QUIT)\b|\bexited with code (?:130|137|143)\b|-32800/i;
/**
 * Whether Paseo's end of a turn may be a refusal. Without the id of the turn its content cannot be checked, and a
 * failure that says nothing may be a stop too.
 */
export function mayBeRefused(turnId, outcome) {
  if (outcome?.kind !== 'failed' || typeof turnId !== 'string' || turnId === '') return false;
  const reason = `${outcome.error?.message ?? ''} ${outcome.error?.code ?? ''}`;
  return reason.trim() !== '' && !STOPPED.test(reason);
}

/** What shows that the model worked in a turn, however the turn ended. */
const WORK = ['assistant_message', 'tool_call'];
export const didWork = (entries, turnId) => entries.some(entry => entry?.turnId === turnId && WORK.includes(entry.item?.type));

/** What a turn can hold without the agent having answered, used a tool or planned anything. */
const NOTHING_DONE = ['user_message', 'reasoning', 'error', 'compaction'];
/** Whether this turn held the wake, and the agent did nothing in it. Paseo's own entry about the error has no turn id. */
export function wasRefused(entries, turnId, isWake) {
  const items = entries.filter(entry => entry?.turnId === turnId).map(({ item }) => item);
  return items.some(item => item?.type === 'user_message' && isWake(item)) && items.every(item => NOTHING_DONE.includes(item?.type));
}
