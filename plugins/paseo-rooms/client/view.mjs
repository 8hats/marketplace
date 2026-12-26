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
const short = (at, now) => `${day(at).replace(/^(\d+ \w{3}).*/, '$1')} ${year(at) === year(now) ? '' : `${year(at)} `}${clock(at)}`;
const exact = (at, now) => `${isSameDay(at, now) ? '' : `${day(at)} ${year(at) === year(now) ? '' : `${year(at)} `}`}${clock(at)}:${two(new Date(at).getUTCSeconds())} UTC`;
const count = (number, one, many = `${one}s`) => `${number.toLocaleString('en-US')} ${number === 1 ? one : many}`;
const brief = id => id.slice(0, 8);
/** The page shows the short id and gives the full one on a click. */
const idOf = id => ({ short: brief(id), full: id });
/** How long ago the message of a row was posted. */
function ageOf({ group }, at, now) {
  const minutes = Math.floor((Date.parse(now) - Date.parse(at)) / 6e4), hours = Math.floor(minutes / 60), days = Math.floor(hours / 24);
  // The clocks of the room and of this computer can differ.
  if (minutes < 0) return null;
  const [text, long] = hours < 1 ? [`${minutes} min`, count(minutes, 'minute')] : days < 2 ? [`${hours} h`, count(hours, 'hour')] : [`${days} d`, count(days, 'day')];
  return { text, title: `Posted ${long} ago${group === 'rest' ? '' : ' and still open'}` };
}

const HINTS = {
  close: 'Takes this request off the list. Nothing is sent to the room.',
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
  return { id: idOf(id), isIn, sender: isIn ? reply?.from.name ?? 'Them' : 'Us', time: short(at, now), first: reply ? firstLine(reply.text) : '(this message is not in the list)' };
}

function rowOf(row, messages, now) {
  const message = messages[row.message], isIn = message.direction === 'in', isClosed = row.state === 'closed', isPure = row.kind === 'none', isHold = row.kind === 'hold';
  const isAnswered = Boolean(row.answered), hasReply = /^reply_/.test(row.now);
  // A closed request is not open, whatever came after the question.
  const replied = isIn ? 'We replied' : 'Reply came';
  const current = !hasReply ? STEPS[row.now]?.[0] ?? row.now : isClosed ? replied : isHold ? `${replied}, please check` : `${replied}, this request is still open`;
  const tone = row.now === 'answered' ? 'answered' : hasReply && !isClosed ? 'partial' : '';
  const reopen = { label: 'Reopen', state: 'open', hint: HINTS.reopen }, close = isHold ? { label: 'No longer applies', state: 'closed', hint: HINTS.hold } : { label: 'Close', state: 'closed', hint: HINTS.close };
  // The agent may have noted an answer that is none, or missed a request, so both can be put back at once.
  const actions = isClosed || isPure ? [reopen] : isAnswered ? [reopen, close] : [close];

  const status = isClosed ? { lead: 'Closed by ', name: row.by.name ?? row.by.id, rest: ` at ${exact(row.at, now)} (local only — nothing was sent to the room)`, hint: '' }
    : { lead: isPure ? `Pure answer (no request to ${isIn ? 'us' : 'them'}). ` : isAnswered ? 'Answered in the room. ' : isHold ? 'Standing hold (in force until ended). ' : row.by ? 'Reopened by ' : 'Open request. ',
      name: !isPure && !isAnswered && !isHold && row.by ? row.by.name ?? row.by.id : '', rest: !isPure && !isAnswered && !isHold && row.by ? ` at ${exact(row.at, now)}. ` : '',
      hint: `${row.until ? `Until: ${row.until}. ` : ''}${actions[0].hint}` };

  const replies = isAnswered ? [message.answers.find(({ id }) => id === row.answered.id) ?? row.answered] : message.answers;
  const label = isAnswered ? 'Answered by' : isPure ? 'Replies' : isClosed ? replied : isHold ? (isIn ? 'We replied, please check' : 'Their answers came, please check') : `${replied} (this request is still open)`;

  const isSplit = message.split !== null, found = message.split?.requests ?? 0;
  const note = isPure ? 'Pure answer — 0 requests found in this message.' : !isSplit ? 'Nobody has split this message yet, so it is one row.' : found === 0 ? 'Our agent found no request here. A person has reopened or closed it, and that counts.'
    : !row.quote ? 'The text is not the one that was split, so nothing is highlighted.' : row.parts > 1 ? `This row is request ${row.part} of ${row.parts} (highlighted above).` : 'Highlighted in the original above.';
  return {
    id: row.id, message: row.message, messageId: idOf(row.message), isIn, sender: isIn ? message.from.name ?? 'Unknown' : 'Us', time: short(message.at, now), exactTime: message.at, readableTime: `${day(message.at)} ${year(message.at)}, ${clock(message.at)}:${two(new Date(message.at).getUTCSeconds())} UTC`, age: ageOf(row, message.at, now),
    part: row.parts > 1 ? `${row.part} of ${row.parts}` : '', line: row.line, isHold, isClosed, closed: isClosed ? { by: row.by.name ?? row.by.id, at: short(row.at, now) } : null,
    current, tone, actions, hasRowAction: row.group !== 'rest' || isClosed, status,
    replies: replies.length > 0 ? { label, isPartial: hasReply && !isClosed, items: replies.map(reply => replyOf(reply, message, messages, now)) } : null,
    source: row.line_from === 'agent' ? 'Agent summary' : 'First line (not split)', quote: row.quote, note,
    found: isSplit ? String(found) : 'not split yet', cues: message.cues > found ? `${count(message.cues, 'place')} in the text may ask for something — check` : '',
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

/** Everything that is wrong now and changes how far the list can be trusted. */
function faultsOf({ connections, agent, list, error }, failed) {
  const connection = connections.find(item => item.agent_id === agent), problems = connection?.handover ?? {};
  return [
    // What was wrong before may still be.
    failed && `Paseo does not answer, so ${list ? 'this list may be old' : 'there is no list now'}.`,
    // The connection's own words say more than the list that could not be loaded because of it.
    connection && connection.state !== 'running' && (connection.move ? STATES.moving : STATES[connection.state] ?? `Our room connection does not work (${connection.state}).`),
    ...(connection?.faults ?? []).map(code => FAULTS[code] ?? `The room connection reports ${code}.`),
    error && (error.code !== 'seat_not_open' || !connection || connection.state === 'running') && `The list could not be loaded: ${error.message}`,
    problems.unread > 0 && `${count(problems.unread, 'message was', 'messages were')} not shown to be read by our agent after a reminder.`,
    problems.unavailable?.length > 0 && `The room did not give the content of ${count(problems.unavailable.length, 'message')}.`,
    problems.damaged?.lists > 0 && `The notes about messages given to our agent were damaged (${count(problems.damaged.messages, 'message')}).`,
    problems.unsaved && `Messages are held back, because it cannot be saved which ones our agent got (${problems.unsaved}).`,
    list?.problems.damaged > 0 && 'A file with what was closed here was damaged and set aside, so closed requests may be open again.',
    list?.problems.unsaved && `The last change of this list could not be saved (${list.problems.unsaved}).`,
    list?.looked_at.older_not_loaded > 0 && `${count(list.looked_at.older_not_loaded, 'older message')} with an open request could not be loaded, so the list is not complete.`,
  ].filter(Boolean);
}

function coverage({ looked_at: seen }) {
  const left = [seen.files_left_out > 0 && count(seen.files_left_out, 'file'), seen.notices_left_out > 0 && count(seen.notices_left_out, 'notice of the room', 'notices of the room')].filter(Boolean);
  return [`The list holds ${count(seen.messages, 'text message')}${seen.from ? `, from ${day(seen.from)} ${clock(seen.from)} UTC on` : ''}.`,
    !seen.complete && 'Older messages are here only if somebody split or marked them and something in them is still open.',
    left.length > 0 && `Not listed: ${left.join(' and ')}.`, seen.older_gone > 0 && `${count(seen.older_gone, 'older message is', 'older messages are')} no longer in the room.`,
    'Requests, remarks and reviews that the room service itself keeps are not listed.'].filter(Boolean).join(' ');
}

const GROUPS = [
  ['us', 'Waiting for us', 'Nothing waiting for us.'], ['them', 'Waiting for them', 'Nothing waiting for them.'],
  ['hold', 'Keep in mind', 'No standing holds right now.'], ['rest', 'Answered or closed', 'No answered or closed requests.'],
];

/**
 * @param answer what the plugin's call `requests.read` gave last, or null before the first answer.
 * @param failed whether the last call failed. An older answer then stays on the page.
 */
export function viewOf(answer, { dark = false, failed = false } = {}) {
  const { connections = [], agent = null, list = null, error = null } = answer ?? {}, now = list?.as_of;
  const shown = connections.find(item => item.agent_id === agent), rows = list?.rows ?? [], messages = list?.messages ?? {};
  // The person who closed something last is probably the one at the page now. They can change the name.
  const lastPerson = rows.filter(row => row.by?.kind === 'person').sort((a, b) => Date.parse(b.at) - Date.parse(a.at))[0]?.by.name ?? '';
  const faults = answer || failed ? faultsOf({ connections, agent, list, error }, failed) : [];
  const isNone = Boolean(answer) && !error && connections.length === 0;
  return {
    dark, agent, room: list?.room.name ?? shown?.room_name ?? '', choices: connections.map(item => ({ agent: item.agent_id, label: `${item.room_name} · agent ${brief(item.agent_id)}` })),
    asOf: now ? `As of ${day(now)} ${new Date(now).getUTCFullYear()}, ${clock(now)} UTC` : '',
    notice: isNone ? 'No agent on this computer is connected to a room.' : list || faults.length > 0 ? '' : 'Loading…',
    fault: list || faults.length > 0 ? { isHealthy: faults.length === 0, badge: faults.length === 0 ? 'No faults' : faults.length === 1 ? 'Fault' : `${faults.length} faults`, text: faults.join(' ') || 'Room connection is healthy. Any real connection problem stays pinned here.' } : null,
    // Without a list nobody knows whether something waits, so the page must not say that nothing does.
    groups: GROUPS.map(([id, title, empty]) => ({ id, title, empty: list ? empty : 'Not known now.', count: list ? String(rows.filter(row => row.group === id).length) : '?', rows: rows.filter(row => row.group === id).map(row => rowOf(row, messages, now)) })),
    messages: Object.fromEntries(Object.values(messages).map(message => [message.id, {
      steps: message.steps.map(step => stepOf(step, now)), replyTo: message.reply_to ? idOf(message.reply_to) : null, isAnswered: message.answers.length > 0,
      size: `${count(message.text.length, 'char')} (${count(message.text.split('\n').length, 'line')})`, text: message.text,
    }])),
    coverage: list ? coverage(list) : '', person: lastPerson,
  };
}
