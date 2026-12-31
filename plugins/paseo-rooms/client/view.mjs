// Turns the answer of the plugin into the words of the page. The page only places them. Everything here is plain text:
// what comes from the room stays a string and is never put together with HTML.

/** The largest text for one message to the page. Paseo takes 4 MB, and a character can need several bytes. */
const PART = 500_000;

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const two = number => String(number).padStart(2, '0');
const clock = at => { const time = new Date(at); return `${two(time.getUTCHours())}:${two(time.getUTCMinutes())}`; };
const day = at => { const time = new Date(at); return `${time.getUTCDate()} ${MONTHS[time.getUTCMonth()]}`; };
const isSameDay = (one, other) => new Date(one).toISOString().slice(0, 10) === new Date(other).toISOString().slice(0, 10);
/** Short, with the year only where it is not the year of the list. */
const year = at => new Date(at).getUTCFullYear();
const shortDateWithYear = at => `${day(at).replace(/^(\d+ \w{3}).*/, '$1')} ${year(at)}`;
const shortDate = (at, now) => `${day(at).replace(/^(\d+ \w{3}).*/, '$1')}${year(at) === year(now) ? '' : ` ${year(at)}`}`;
const short = (at, now) => `${shortDate(at, now)} ${clock(at)}`;
const exact = (at, now) => `${isSameDay(at, now) ? '' : `${day(at)} ${year(at) === year(now) ? '' : `${year(at)} `}`}${clock(at)}:${two(new Date(at).getUTCSeconds())} UTC`;
const count = (number, one, many = `${one}s`) => `${number.toLocaleString('en-US')} ${number === 1 ? one : many}`;
const joinList = items => (items.length <= 1 ? (items[0] ?? '') : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`);
const brief = id => id.slice(0, 8);
/** The page shows the short id and gives the full one on a click. */
const idOf = id => ({ short: brief(id), full: id });
/** Age of `at` against `now` in the steps minutes, hours, and (from 2 days on) days. Null if missing, invalid, or in the future. */
function elapsedOf(at, now) {
  if (!at || !now) return null;
  const atMs = Date.parse(at), nowMs = Date.parse(now);
  if (!Number.isFinite(atMs) || !Number.isFinite(nowMs)) return null;
  const minutes = Math.floor((nowMs - atMs) / 6e4), hours = Math.floor(minutes / 60), days = Math.floor(hours / 24);
  // The clocks of the room and of this computer can differ.
  if (minutes < 0) return null;
  return hours < 1 ? { short: `${minutes} min`, long: count(minutes, 'minute') }
    : days < 2 ? { short: `${hours} h`, long: count(hours, 'hour') }
    : { short: `${days} d`, long: count(days, 'day') };
}
/** How long ago the message of a row was posted. */
function ageOf({ group }, at, now) {
  const elapsed = elapsedOf(at, now);
  if (!elapsed) return null;
  return { text: elapsed.short, title: `Posted ${elapsed.long} ago${group === 'rest' ? '' : group === 'unsorted' ? ' and not sorted yet' : ' and still open'}` };
}

const HINTS = {
  close: 'Takes this request off the list. Nothing is sent to the room.',
  unsorted: 'Takes this message off the list. Our agent can then no longer sort it. Nothing is sent to the room.',
  hold: 'Takes this hold off the list. Nothing is sent to the room.',
  reopen: 'Puts this request back on the open list. Nothing is sent to the room.',
};
const STEPS = {
  received: ['Received', 'Does not prove our agent has opened or read the text.'],
  with_our_agent: ['With our agent', 'Does not prove the model understood it or finished acting.'],
  being_worked_on: ['Being worked on', 'Does not prove the turn is about this message only.'],
  in_the_room: ['In the room', 'Does not prove anything about the recipient.'],
  picked_up_by_our_program: ['Picked up by our program', 'Does not prove that our agent has got the text.'],
  picked_up_by_their_program: ['Picked up by their program', 'Does not prove the text arrived, that their agent saw it, or that the turn survived.'],
  with_their_agent: ['With their agent', 'Does not prove the model understood it.'],
  answered: ['Answered', 'Does not prove the reply is complete or answers every request in this message.'],
};
const REASONS = {
  not_recorded: '(no hand-over was noted)', not_built: '(this tool cannot see it yet)',
  needs_room_service: '(only the room service could tell)', no_reply_known: '(no reply is linked or noted)',
};

/** Whether a colour is dark, so that the page fits the theme of the app and not that of the system. */
export function isDark(colour) {
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})(?:[0-9a-f]{2})?$/i.exec(colour ?? '')?.[1];
  const parts = hex ? (hex.length === 3 ? [...hex].map(digit => digit + digit) : hex.match(/../g)).map(pair => parseInt(pair, 16)) : (colour ?? '').match(/[\d.]+/g)?.slice(0, 3).map(Number);
  return parts?.length === 3 ? 0.299 * parts[0] + 0.587 * parts[1] + 0.114 * parts[2] < 128 : false;
}

/** Sets the opening theme before styles or body are parsed, so dark mode never paints light first. */
export function openingPage(html, dark) {
  return `<script>document.documentElement.dataset.theme = "${dark ? 'dark' : 'light'}"</script>\n${html}`;
}

/** At most this many automatic reloads per opened page after Paseo drops the frame with a navigation error. */
export const FRAME_RELOAD_LIMIT = 3;

/** Shown in the app's own text after FRAME_RELOAD_LIMIT reloads in vain. */
export const FRAME_GIVE_UP_MESSAGE = 'This page could not be opened. Close it and open Room requests again.';

/**
 * Decides what to do when HtmlFrame reports an error.
 * Only `type === "navigation"` counts; every other error type changes nothing.
 * Allows at most FRAME_RELOAD_LIMIT reloads for one opened page; after that it gives up and never reloads a fourth time.
 */
export function decideFrameError(errorType, reloadsSoFar) {
  const type = typeof errorType === 'string' ? errorType : errorType?.type;
  const count = Number.isInteger(reloadsSoFar) && reloadsSoFar > 0 ? reloadsSoFar : 0;
  if (type !== 'navigation') return { action: 'nothing', reloads: count };
  if (count < FRAME_RELOAD_LIMIT) return { action: 'reload', reloads: count + 1 };
  return { action: 'give_up', reloads: count };
}

// Paseo's frame can be white for a moment before the page in it is drawn, so the screen lays a plain cover over it.
/** How long the cover of one frame stays at most, in ms, when its page never says that it is drawn. */
export const FRAME_COVER_MS = 3000;

/** The page's second message. Its "ready" comes before the first drawing, so it cannot take the cover away. */
export const isDrawn = message => message?.type === 'drawn';

/**
 * The newest frame, by its reload number, whose cover is gone (-1 before any), after the cover of `forReload` is taken away.
 * A late word of an earlier frame therefore leaves the cover of the present one where it is.
 */
export const uncovered = (newest, forReload) => Math.max(newest, forReload);

/** Whether the present frame has its cover. There is none beside the sentence shown on giving up. */
export const isCovered = ({ reloads, givenUp }, newest) => !givenUp && newest < reloads;

/** Starts the time of one cover. Returns what stops it, for a new frame and for leaving the screen. */
export function coverTimer(timeUp) {
  const timer = setTimeout(timeUp, FRAME_COVER_MS);
  return () => clearTimeout(timer);
}

/** One message of the whole view can be too long for Paseo, so it goes in parts. */
export function partsOf(view) {
  const text = JSON.stringify(view), total = Math.ceil(text.length / PART);
  return Array.from({ length: total }, (_none, index) => ({ type: 'view', index, total, text: text.slice(index * PART, (index + 1) * PART) }));
}

function stepOf({ step, state, at, reason, at_is, by, given_at, proven_at }, now) {
  // Of our own agent it could be known which chat works on it.
  const [known, caveat] = STEPS[step] ?? [step, ''], name = reason === 'not_built' ? `${known} (which chat)` : known;
  if (state !== 'known') {
    if (given_at) return { name, caveat, tone: 'grey', when: 'not visible yet', proof: `(given ${exact(given_at, now)}, not yet shown by a completed turn)` };
    return { name, caveat, tone: 'grey', when: 'not visible yet', proof: REASONS[reason] ?? '' };
  }
  const proof = at_is === 'posted' ? '(time of posting, no receipt time kept)' : at_is === 'latest' ? '(when it was given to our agent, so picked up before)' : proven_at ? `(shown by a turn that ended ${exact(proven_at, now)})` : by ? `(reply ${brief(by)})` : '';
  return { name, caveat, tone: 'lit', when: `${at_is === 'posted' ? 'posted ' : at_is === 'latest' ? 'at the latest ' : proven_at ? 'given ' : ''}${exact(at, now)}`, proof };
}

const firstLine = text => { const line = text.split('\n').find(item => item.trim() !== '')?.trim() ?? ''; return line.length > 160 ? `${line.slice(0, 159)}…` : line; };

/** A message that answers, as far as it is known here. */
function replyOf({ id, at }, asked, messages, now) {
  const reply = messages[id], isIn = asked.direction === 'out';
  return { id: idOf(id), isIn, sender: isIn ? reply?.from.name?.trim() || 'Them' : 'Us', time: short(at, now), first: reply ? firstLine(reply.text) : '(this message is not in the list)' };
}

function rowOf(row, messages, now) {
  const message = messages[row.message], isIn = message.direction === 'in', isClosed = row.state === 'closed', isPure = row.kind === 'none', isHold = row.kind === 'hold', isUnsorted = row.group === 'unsorted';
  const isAnswered = Boolean(row.answered), hasReply = /^reply_/.test(row.now);
  // A folded row says something only when something is not as usual.
  const replied = isIn ? 'We replied' : 'Reply came';
  const current = isClosed || isPure ? ''
    : hasReply ? (isHold ? `${replied}, please check` : replied)
    : row.now === 'answered' ? 'Answered'
    : isIn && row.now === 'picked_up_by_our_program' ? 'Not yet shown to be with our agent'
    : isIn && row.now === 'received' ? 'No hand-over noted'
    : '';
  const tone = isClosed || isPure ? '' : row.now === 'answered' ? 'answered' : hasReply ? 'partial' : '';
  const reopen = { label: 'Reopen', state: 'open', hint: HINTS.reopen }, close = isHold ? { label: 'No longer applies', state: 'closed', hint: HINTS.hold } : { label: 'Close', state: 'closed', hint: isUnsorted ? HINTS.unsorted : HINTS.close };
  // The agent may have noted an answer that is none, or missed a request, so both can be put back at once.
  const actions = isClosed || isPure ? [reopen] : isAnswered ? [reopen, close] : [close];

  const isReopened = !isPure && !isAnswered && !isHold && !isUnsorted && Boolean(row.by);
  const status = isClosed ? { lead: 'Closed by ', name: row.by.name ?? row.by.id, rest: ` at ${exact(row.at, now)} (local only — nothing was sent to the room)`, hint: '' }
    : { lead: isPure ? `Pure answer (no request to ${isIn ? 'us' : 'them'}). ` : isAnswered ? 'Answered in the room. ' : isHold ? 'Standing hold (in force until ended). ' : isUnsorted ? 'Not sorted yet. ' : isReopened ? 'Reopened by ' : 'Open request. ',
      name: isReopened ? row.by.name ?? row.by.id : '', rest: isReopened ? ` at ${exact(row.at, now)}. ` : '',
      hint: `${row.until ? `Until: ${row.until}. ` : ''}${actions[0].hint}` };

  const replies = isAnswered ? [message.answers.find(({ id }) => id === row.answered.id) ?? row.answered] : message.answers;
  const label = isAnswered ? 'Answered by' : isPure ? 'Replies' : isClosed ? replied : isHold ? (isIn ? 'We replied, please check' : 'Their answers came, please check') : `${replied} (this request is still open)`;

  const isSorted = message.split !== null, found = message.split?.requests ?? 0;
  const note = isPure ? 'Pure answer — 0 requests found in this message.' : !isSorted ? 'Nobody has sorted this message yet, so it is one row.' : found === 0 ? 'Our agent found no request here. A person has reopened or closed it, and that counts.'
    : !row.quote ? 'The text is not the one that was sorted, so nothing is highlighted.' : row.parts > 1 ? `This row is request ${row.part} of ${row.parts} (highlighted above).` : 'Highlighted in the original above.';
  return {
    id: row.id, message: row.message, messageId: idOf(row.message), isIn, sender: isIn ? message.from.name?.trim() || '' : 'Us', time: short(message.at, now), exactTime: message.at, readableTime: `${day(message.at)} ${year(message.at)}, ${clock(message.at)}:${two(new Date(message.at).getUTCSeconds())} UTC`, age: ageOf(row, message.at, now),
    part: row.parts > 1 ? `${row.part} of ${row.parts}` : '', line: row.line, isHold, isClosed, isUnsorted, closed: isClosed ? { by: row.by.name ?? row.by.id, at: short(row.at, now) } : null,
    current, tone, actions, hasRowAction: row.group !== 'rest' || isClosed, status,
    replies: replies.length > 0 ? { label, isPartial: hasReply && !isClosed, items: replies.map(reply => replyOf(reply, message, messages, now)) } : null,
    source: row.line_from === 'agent' ? 'Agent summary' : 'First line (not sorted)', quote: row.quote, note,
    found: isSorted ? String(found) : 'not sorted yet', cues: message.cues > found ? `${count(message.cues, 'place')} in the text may ask for something — check` : '',
  };
}

const STATES = {
  reconnecting: 'Our room connection is interrupted. It is being tried again.', opening: 'Our room connection is just being opened.',
  backpressure: 'Too many unread messages wait for our agent, so new ones arrive only after it has read some.', paused: 'Our room connection is paused.',
  agent_archived: 'Our room connection is paused, because the agent is archived.', agent_deleted: 'Our room connection is paused, because Paseo no longer has the agent.',
  moving: 'Our room connection is being moved to another agent.', left_by_agent: 'Our agent has left the room.',
};
const FAULTS = {
  'local.polling_stopped': 'Our room connection stopped checking for new messages.', 'local.seat_stopped': 'Our room connection has stopped.',
  'local.inbox_full': 'The inbox of our agent is full, so nothing new arrives until it reads.',
};

const notRenewed = (end, now) => (end && Date.parse(end) <= Date.parse(now) ? `Our room connection was not renewed and ended on ${short(end, now)} UTC. It needs a new invitation.`
  : `Our room connection could not be renewed${end ? ` and ends on ${short(end, now)} UTC` : ' and will end'}. The plugin keeps trying, but ask for a new invitation now.`) + ' "rooms status" in a terminal says what to do.';

const refusedOf = ({ count, next_at: next, no_try: noTry } = {}, now) => `The model or app of our agent refused ${count > 1 ? `the last ${count} wakes in a row` : count === 1 ? 'the last wake' : 'its last wakes'}${noTry === 'list_damaged' ? '' : ', so its room messages still wait'}. `
  + `${noTry === 'list_damaged' ? 'A list of given messages was damaged, so it is not known which of them still wait. No try comes for them, only for new messages.'
    : noTry ? 'No try comes before the list of given messages can be read again.' : !next ? 'The plugin tries again when the connection is active.' : Date.parse(next) <= Date.parse(now) ? 'The next try is due now.' : `The next try comes on ${short(next, now)} UTC.`} The agent's chat shows the reason, for example a usage limit.`;

const disconnectingOf = ({ agent_id: id, disconnect_error: problem }) =>
  `Our room connection is being disconnected${problem ? ` (${problem})` : ''}. Run "rooms disconnect ${id}" to finish.`;

// Kept equal to `tools` in server/rooms-command.mjs.txt (checked by test/page.test.mjs).
const TOOLS = {
  without_tools: 'It has been reopened, but its room tools could not be prepared. "paseo plugin logs paseo-rooms" shows why.',
  turn_end: 'It is working now and is not interrupted. It gets its room tools when the turn ends.',
  awaiting_permission: 'It waits for a permission and is not interrupted. It gets its room tools after its next turn without one.',
  initializing: 'It is starting; it gets its room tools after its first turn.',
  background_work: 'It has work running in the background, which is not interrupted. It gets its room tools after its first turn without such work, or when that work has ended and a room message waits for it.',
  next_open: 'It gets its room tools when Paseo next opens it, or at the latest after its next turn.',
  reopen_failed: 'Paseo could not reopen it. It is tried again when its next turn ends. To get its room tools now, run "paseo agent reload <agent>".',
  launcher_unavailable: 'Its room tools cannot start now, so opening it again does not help. First repair what "rooms status" names in its last line. The agent then gets them when Paseo next opens it, or at the latest after its next turn.',
  agent_gone: 'Paseo no longer has this agent. To end the connection, run "rooms disconnect" for it.',
  disconnected: 'It was disconnected again meanwhile.',
};
const STATUS_LAST_LINE = 'First repair what "rooms status" names in its last line.';

function toolsOf(code, launcher, agentId) {
  if (!code || code === 'ready' || code === 'opened') return null;
  const text = TOOLS[code];
  if (!text) return `Our agent does not have its room tools yet (${code}).`;
  if (code === 'launcher_unavailable' && launcher) {
    const end = /[.!?]$/.test(launcher) ? '' : '.';
    return `Our agent does not have its room tools yet. ${text.replace(STATUS_LAST_LINE, () => `First repair this: ${launcher}${end}`)}`;
  }
  const body = agentId ? text.replace('<agent>', () => agentId) : text;
  return `Our agent does not have its room tools yet. ${body}`;
}

const PAGE_GUARD_NOTICE = 'Extra protection (guards) is off. Rooms works without it, and there is nothing you need to do. If you want it one day, run "rooms protect" in a terminal: it checks first and tells you what is missing.';

function notReadFault(connection, now) {
  if (!connection) return null;
  const codes = connection.faults ?? [], problems = connection.handover ?? {};
  if (!codes.includes('local.wake_failed') && !(problems.unread > 0)) return null;
  const notRead = connection.not_read;
  const files = notRead ? Math.max(0, Number(notRead.files) || 0) : 0;
  const messages = notRead ? Math.max(0, Number(notRead.messages) || 0) : Math.max(0, Number(problems.unread) || 0);
  const commands = notRead ? Math.max(0, Number(notRead.commands) || 0) : 0;
  const total = files + messages + commands;
  if (total === 0) {
    if (problems.damaged?.lists > 0 || problems.unsaved) return null;
    return 'It is not certain that our agent has read everything that was given to it.';
  }
  const parts = [
    files > 0 && count(files, 'file'),
    messages > 0 && count(messages, 'message'),
    commands > 0 && count(commands, 'result of a room command', 'results of room commands'),
  ].filter(Boolean);
  const oldestAt = notRead?.oldest_at ?? null;
  const elapsed = oldestAt ? elapsedOf(oldestAt, now) : null;
  const age = elapsed ? `; ${total === 1 ? 'it' : 'the oldest'} is ${elapsed.long} old (${short(oldestAt, now)} UTC)` : '';
  return `It is not certain that our agent has read ${joinList(parts)}${age}.`;
}

/** Everything that is wrong now and changes how far the list can be trusted. */
function faultsOf({ connections, agent, list, error, launcher_error: launcherError }, failed) {
  const connection = connections.find(item => item.agent_id === agent), problems = connection?.handover ?? {};
  const launcher = launcherError?.trim() || null;
  // There may be no list, and with it no time of one. What is past must still not read as to come.
  const now = list?.as_of ?? new Date().toISOString();
  const faultLines = (connection?.faults ?? []).flatMap(code => {
    if (code === 'local.wake_failed') return [];
    if (code === 'local.body_missing') return problems.unavailable?.length > 0 ? [] : ['The room did not give the content of a message or file.'];
    if (code === 'local.wake_refused') return [refusedOf(connection.refused, now)];
    if (code === 'local.renewal_overdue') return [notRenewed(connection.expires_at, now)];
    return [FAULTS[code] ?? `The room connection reports ${code}.`];
  });
  return [
    // What was wrong before may still be.
    failed && `Paseo does not answer, so ${list ? 'this list may be old' : 'there is no list now'}.`,
    // The connection's own words say more than the list that could not be loaded because of it.
    connection && connection.state !== 'running' && (connection.state === 'disconnecting' ? disconnectingOf(connection) : connection.move ? STATES.moving : STATES[connection.state] ?? `Our room connection does not work (${connection.state}).`),
    connection && toolsOf(connection.tools, launcher, connection.agent_id),
    launcher && connection?.tools !== 'launcher_unavailable' && launcher,
    ...faultLines,
    error && (error.code !== 'seat_not_open' || !connection || connection.state === 'running') && `The list could not be loaded: ${error.message}`,
    notReadFault(connection, now),
    problems.unavailable?.length > 0 && `The room did not give the content of ${count(problems.unavailable.length, 'message')}.`,
    problems.damaged?.lists > 0 && `The notes about messages given to our agent were damaged (${count(problems.damaged.messages, 'message')}).`,
    problems.unsaved && `Messages are held back, because it cannot be saved which ones our agent got (${problems.unsaved}).`,
    list?.problems.damaged > 0 && 'A file with what was closed here was damaged and set aside, so closed requests may be open again.',
    list?.problems.unsaved && `The last change of this list could not be saved (${list.problems.unsaved}).`,
    list?.looked_at.older_not_loaded > 0 && `${count(list.looked_at.older_not_loaded, 'older message')} with an open request could not be loaded, so the list is not complete.`,
  ].filter(Boolean);
}

function coverage({ looked_at: seen, joined_at: joinedAt, rows = [] }) {
  const uncounted = rows.filter(row => row.group === 'uncounted').length;
  const left = [seen.files_left_out > 0 && count(seen.files_left_out, 'file'), seen.notices_left_out > 0 && count(seen.notices_left_out, 'notice of the room', 'notices of the room')].filter(Boolean);
  return [`The list holds ${count(seen.messages, 'text message')}${seen.from ? `, from ${day(seen.from)} ${clock(seen.from)} UTC on` : ''}.`,
    joinedAt && uncounted > 0 && (uncounted === 1
      ? `1 of them is from before our agent joined on ${shortDateWithYear(joinedAt)} and nobody has sorted it. It is not counted and not shown.`
      : `${uncounted.toLocaleString('en-US')} of them are from before our agent joined on ${shortDateWithYear(joinedAt)} and nobody has sorted them. They are not counted and not shown.`),
    !seen.complete && 'Older messages are here only if somebody sorted or marked them and something in them is still open.',
    left.length > 0 && `Not listed: ${left.join(' and ')}.`, seen.older_gone > 0 && `${count(seen.older_gone, 'older message is', 'older messages are')} no longer in the room.`,
    'Requests, remarks and reviews that the room service itself keeps are not listed.'].filter(Boolean).join(' ');
}

function uncountedNoticeOf(list) {
  if (!list || list.joined_at) return '';
  const uncounted = (list.rows ?? []).filter(row => row.group === 'uncounted').length;
  if (uncounted === 0) return '';
  return uncounted === 1
    ? 'It is not certain when our agent joined this room. 1 message that it was not given may be from before that. It is not counted and not shown.'
    : `It is not certain when our agent joined this room. ${uncounted.toLocaleString('en-US')} messages that it was not given may be from before that. They are not counted and not shown.`;
}

const GROUPS = [
  { id: 'us', title: 'Waiting for us', empty: 'No recorded request waits for us.', folded: false, hideWhenEmpty: false },
  { id: 'them', title: 'Waiting for them', empty: 'No recorded request waits for them.', folded: false, hideWhenEmpty: false },
  { id: 'hold', title: 'Keep in mind', empty: 'No standing holds right now.', folded: false, hideWhenEmpty: false },
  { id: 'replied', title: 'Replied, not noted as the answer', empty: 'No replied requests waiting to be noted.', folded: true, hideWhenEmpty: true },
  { id: 'unsorted', title: 'Messages not sorted yet', empty: 'No unsorted messages.', folded: true, hideWhenEmpty: true },
  { id: 'rest', title: 'Answered or closed', empty: 'No answered or closed requests.', folded: true, hideWhenEmpty: false },
];

/** The yellow line above the list when unsorted messages from the other side are present. */
function unsortedBar(rows, messages, unsortedOlder, now) {
  const fromThem = rows.filter(row => row.group === 'unsorted' && messages[row.message]?.direction === 'in');
  const olderCount = unsortedOlder?.count ?? 0, total = fromThem.length + olderCount;
  if (total === 0) return null;
  const dates = [...fromThem.map(row => messages[row.message].at), ...(olderCount > 0 && unsortedOlder?.from ? [unsortedOlder.from] : [])].filter(Boolean).sort((a, b) => Date.parse(a) - Date.parse(b));
  const date = dates[0] ? shortDate(dates[0], now) : null;
  const text = total === 1
    ? (date ? `1 message from the other side is not sorted yet, from ${date}. There may be a request in it.` : '1 message from the other side is not sorted yet. There may be a request in it.')
    : (date ? `${count(total, 'message')} from the other side are not sorted yet, the oldest from ${date}. There may be more requests in them.` : `${count(total, 'message')} from the other side are not sorted yet. There may be more requests in them.`);
  return { badge: 'Not sorted yet', text, action: 'Show them' };
}

function olderNote(unsortedOlder, now) {
  const olderCount = unsortedOlder?.count ?? 0, unknown = unsortedOlder?.unknown ?? 0, gone = unsortedOlder?.gone ?? 0;
  const failed = unsortedOlder?.failed ?? 0, overLimit = unsortedOlder?.over_limit ?? 0;
  if (olderCount === 0 && unknown === 0 && gone === 0 && failed === 0 && overLimit === 0) return null;
  const lines = [];
  if (olderCount === 1) {
    lines.push(unsortedOlder.from ? `1 more from them, from ${shortDate(unsortedOlder.from, now)}, is counted but not loaded.` : '1 more from them is counted but not loaded.');
  } else if (olderCount > 1) {
    lines.push(unsortedOlder.from && unsortedOlder.to
      ? `${olderCount.toLocaleString('en-US')} more from them, ${shortDate(unsortedOlder.from, now)} to ${shortDate(unsortedOlder.to, now)}, are counted but not loaded.`
      : `${olderCount.toLocaleString('en-US')} more from them are counted but not loaded.`);
  }
  if (unknown > 0) {
    lines.push(unknown === 1 ? '1 older entry was noted by an earlier version. It may be a message.' : `${unknown.toLocaleString('en-US')} older entries were noted by an earlier version. Some may be messages.`);
  }
  if (gone > 0) {
    lines.push(gone === 1 ? '1 older message is no longer in the room.' : `${gone.toLocaleString('en-US')} older messages are no longer in the room.`);
  }
  if (failed > 0) {
    lines.push(failed === 1 ? '1 of them could not be loaded.' : `${failed.toLocaleString('en-US')} of them could not be loaded.`);
  }
  if (overLimit > 0) {
    lines.push(`The page loads at most 100 older messages. The other ${overLimit.toLocaleString('en-US')} can be loaded when some of these are answered or closed, or found to ask nothing.`);
  }
  const loadable = olderCount + unknown;
  return { lines, canLoad: loadable > 0 && overLimit < loadable, action: 'Load them' };
}

function groupNote(id, groupRows, messages, hasList, olderCount = 0) {
  if (id === 'replied') return 'not counted as waiting';
  if (id !== 'unsorted' || !hasList) return '';
  const inRows = groupRows.filter(row => messages[row.message]?.direction === 'in').length, fromThem = inRows + olderCount, fromUs = groupRows.length - inRows;
  return [fromThem > 0 && `${fromThem.toLocaleString('en-US')} from them`, fromUs > 0 && `${fromUs.toLocaleString('en-US')} from us`].filter(Boolean).join(' · ');
}

function choicesOf(connections) {
  const entries = connections.map(item => {
    const named = item.room_agent_name?.trim() || null;
    const baseName = named ?? `agent ${brief(item.agent_id)}`;
    return { item, named, baseName, shortId: brief(item.agent_id) };
  });
  const byRoomName = new Map(), byShort = new Map();
  for (const { item, baseName, shortId } of entries) {
    const pair = JSON.stringify([item.room_name, baseName]), triple = JSON.stringify([item.room_name, baseName, shortId]);
    byRoomName.set(pair, (byRoomName.get(pair) ?? 0) + 1);
    byShort.set(triple, (byShort.get(triple) ?? 0) + 1);
  }
  return entries.map(({ item, named, baseName, shortId }) => {
    const pair = JSON.stringify([item.room_name, baseName]), triple = JSON.stringify([item.room_name, baseName, shortId]);
    const name = byRoomName.get(pair) > 1
      ? byShort.get(triple) > 1
        ? (named ? `${named} (${item.agent_id})` : `agent ${item.agent_id}`)
        : `${baseName} (${shortId})`
      : baseName;
    const suffix = typeof item.open_requests === 'number'
      ? (item.open_requests === 0 ? 'no open requests' : count(item.open_requests, 'open request'))
      : null;
    const unsortedSuffix = typeof item.unsorted_messages === 'number' && item.unsorted_messages > 0
      ? (typeof item.unknown_notes === 'number' && item.unknown_notes > 0
        ? `${item.unsorted_messages.toLocaleString('en-US')} or more not sorted`
        : `${item.unsorted_messages.toLocaleString('en-US')} not sorted`)
      : null;
    return { agent: item.agent_id, label: [item.room_name, name, suffix, unsortedSuffix].filter(Boolean).join(' · ') };
  });
}

/**
 * @param answer what the plugin's call `requests.read` gave last, or null before the first answer.
 * @param failed whether the last call failed. An older answer then stays on the page.
 */
export function viewOf(answer, { dark = false, failed = false } = {}) {
  const { connections = [], agent = null, list = null, error = null, launcher_error: launcherError = null, guard_notice: guardNotice = null } = answer ?? {}, now = list?.as_of;
  const shown = connections.find(item => item.agent_id === agent), rows = list?.rows ?? [], messages = list?.messages ?? {};
  const unsortedOlder = list?.unsorted_older ?? null;
  // The person who closed something last is probably the one at the page now. They can change the name.
  const lastPerson = rows.filter(row => row.by?.kind === 'person').sort((a, b) => Date.parse(b.at) - Date.parse(a.at))[0]?.by.name ?? '';
  const faults = answer || failed ? faultsOf({ connections, agent, list, error, launcher_error: launcherError }, failed) : [];
  const isNone = Boolean(answer) && !error && connections.length === 0;
  const groups = GROUPS.flatMap(({ id, title, empty, folded, hideWhenEmpty }) => {
    const groupRows = rows.filter(row => row.group === id);
    const older = list && id === 'unsorted' ? olderNote(unsortedOlder, now) : null;
    const olderCount = list && id === 'unsorted' ? (unsortedOlder?.count ?? 0) : 0;
    if (list && hideWhenEmpty && groupRows.length === 0 && !older) return [];
    return [{ id, title, folded, note: groupNote(id, groupRows, messages, Boolean(list), olderCount), empty: list ? empty : 'Not known now.', count: list ? String(groupRows.length + olderCount) : '?', ...(older ? { older } : {}), rows: groupRows.map(row => rowOf(row, messages, now)) }];
  });
  return {
    dark, agent, room: list?.room.name ?? shown?.room_name ?? '', choices: choicesOf(connections),
    asOf: now ? `As of ${day(now)} ${new Date(now).getUTCFullYear()}, ${clock(now)} UTC` : '',
    notice: isNone ? 'No agent on this computer is connected to a room.' : list || faults.length > 0 ? '' : 'Loading…',
    fault: list || faults.length > 0 ? { isHealthy: faults.length === 0, badge: faults.length === 0 ? 'No faults' : faults.length === 1 ? 'Fault' : `${faults.length} faults`, text: faults.join(' ') || 'Room connection is healthy. Any real connection problem stays pinned here.' } : null,
    unsorted: list ? unsortedBar(rows, messages, unsortedOlder, now) : null,
    uncountedNotice: uncountedNoticeOf(list),
    guardNotice: guardNotice?.trim() ? PAGE_GUARD_NOTICE : '',
    // Without a list nobody knows whether something waits, so the page must not say that nothing does.
    groups,
    messages: Object.fromEntries(Object.values(messages).map(message => [message.id, {
      steps: message.steps.map(step => stepOf(step, now)), replyTo: message.reply_to ? idOf(message.reply_to) : null, isAnswered: message.answers.length > 0,
      size: `${count(message.text.length, 'char')} (${count(message.text.split('\n').length, 'line')})`, text: message.text,
    }])),
    coverage: list ? coverage(list) : '', person: lastPerson,
  };
}
