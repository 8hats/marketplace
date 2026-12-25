// Incident files, contract v1: contract/incident-contract-v1.md. Checks and reads them, writes nothing.
import { lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { userInfo } from 'node:os';
import path from 'node:path';
import { failure } from './failure.mjs';

export const ROOT_OVERRIDE = 'INCIDENTS_ROOT_FOR_TESTS';
export const NOT_RECEIVING = 'not-receiving', HANDOVER_FAILED = 'handover-failed', REMOTE_DELIVERY = 'remote-delivery', RECEIVING_STOPPED = 'room-receiving-stopped';
/** A health file is fresh for this many of its own intervals. */
export const FRESH_INTERVALS = 3;
/** Readers skip a larger file. */
export const MAX_BYTES = 1024 * 1024;
const MAX_LEVELS = 64;

// The account database, not HOME: two programs of one account must find the same folder.
function accountHome() {
  let home;
  try { home = userInfo().homedir; } catch { /* no entry: an error below, because HOME could name another folder */ }
  if (!home) throw failure('no_account_home', 'The account database names no home folder, so the incident folder is not known.');
  return home;
}

/** The folder that a path leads to: links are followed in its longest part that exists. Throws if that cannot be told. */
export function destination(filename) {
  const missing = [];
  for (let at = filename; ; at = path.dirname(at)) {
    try { lstatSync(at); } catch (error) {
      if (!['ENOENT', 'ENOTDIR'].includes(error.code)) throw error;
      missing.unshift(path.basename(at));
      continue;
    }
    return path.join(realpathSync(at), ...missing); // a link that leads nowhere throws here
  }
}

/** `home` is a parameter for tests of this function only. */
export function incidentsRoot({ env = process.env, home = accountHome() } = {}) {
  const real = path.join(home, '.local', 'state', 'incidents', 'v1'), override = env[ROOT_OVERRIDE];
  if (override === undefined) return real;
  const chosen = path.resolve(override); // also without a slash at the end, which would hide a link that leads nowhere
  let way = ''; // from the real root to the chosen one
  try { if (path.isAbsolute(override)) way = path.relative(destination(real), destination(chosen)); } catch { /* not known where it leads */ }
  if (!(way === '..' || way.startsWith(`..${path.sep}`) || path.isAbsolute(way))) throw failure('unsafe_incidents_root', `${ROOT_OVERRIDE} must be an absolute path outside the real incident folder.`);
  return chosen;
}
export const healthFile = (root, producer, instance) => path.join(root, 'producers', producer, instance, 'health.json');
export const recordFile = (root, producer, instance, id) => path.join(root, 'producers', producer, instance, 'records', `${id}.json`);

// Each check takes (value, place, errors), returns false for `invalid`, and may add errors of its own.
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const matches = pattern => value => typeof value === 'string' && pattern.test(value);
const whole = (from, to) => value => Number.isInteger(value) && value >= from && value <= to;
const oneOf = (...values) => value => values.includes(value);
const orNull = check => (value, ...rest) => value === null || check(value, ...rest);
const any = () => true;
const word = matches(/^[a-z][a-z0-9-]{0,63}$/);
const fileName = matches(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/);
export const isInstance = fileName;
const seat = matches(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/);
const text = value => typeof value === 'string' && !/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(value) && value !== '' && [...value].length <= 200;
const time = value => {
  if (typeof value !== 'string' || !/^20\d\d-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{3})?Z$/.test(value)) return false;
  const at = new Date(value);
  // Date turns 30 February into 2 March. Such a day is not a time.
  return !Number.isNaN(at.getTime()) && at.toISOString().slice(0, 19) === value.slice(0, 19);
};
const object = fields => (value, place, errors) => {
  if (!isObject(value)) return false;
  for (const [name, check] of Object.entries(fields)) {
    const at = place ? `${place}.${name}` : name;
    if (!Object.hasOwn(value, name)) errors.push(`${at}: missing`);
    else if (!check(value[name], at, errors)) errors.push(`${at}: invalid`);
  }
  return true;
};
const list = (check, { least = 0, key = null } = {}) => (value, place, errors) => {
  if (!Array.isArray(value) || value.length < least) return false;
  const seen = new Set();
  value.forEach((item, index) => {
    const at = `${place}[${index}]`, before = errors.length;
    if (!check(item, at, errors)) errors.push(`${at}: invalid`);
    if (errors.length > before) return;
    const name = key ? item[key] : item;
    if (seen.has(name)) errors.push(`${key ? `${at}.${key}` : at}: duplicate`);
    seen.add(name);
  });
  return true;
};
const cardFields = (value, place, errors) => {
  if (!isObject(value) || !Object.keys(value).every(matches(/^[a-z][a-z0-9_]{0,63}$/))) return false;
  for (const [name, item] of Object.entries(value)) {
    if (item !== null && typeof item !== 'boolean' && !whole(-Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER)(item) && !text(item)) errors.push(`${place}.${name}: invalid`);
  }
  return true;
};

const HEALTH = object({
  schema: any, producer: word, instance: fileName, version: text, state: oneOf('active', 'retired'), started_at: time, last_tick: time, tick_interval_s: whole(1, 86400),
  seats: list(object({
    seat, expected: value => typeof value === 'boolean', reason: oneOf('watched', 'paused', 'agent_archived', 'not_selected'), last_successful_poll: orNull(time),
  }), { key: 'seat' }),
});
const RECORD = object({
  schema: any, id: fileName, producer: word, instance: fileName, target: matches(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}(\/handover)?$/), kind: word,
  scope: oneOf('local', 'remote'), causes: list(object({ code: matches(/^(local|remote)\.[a-z][a-z0-9_]{0,63}$/), current: value => typeof value === 'boolean' }), { least: 1, key: 'code' }),
  opened_at: time, updated_at: time, revision: whole(1, Number.MAX_SAFE_INTEGER), state: oneOf('open', 'recovered', 'outcome_unknown', 'tracking_changed'),
  alert: object({ eligible_at: orNull(time), hold_reason: orNull(oneOf('clearing', 'asleep', 'access_changed')), group: orNull(matches(/^not_receiving:[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/)) }),
  seats: orNull(list(seat, { least: 1 })), card: object({ template: word, fields: cardFields }),
});
const STATUS = object({ schema: any, written_at: time, fresh_until: time, line: text });

const PLUGIN = 'paseo-rooms', HOST_CHECK = 'host-check';
const count = whole(0, Number.MAX_SAFE_INTEGER), names = { room: orNull(text), seat: orNull(text) };
// `card` has the fields of the template with the same name as the kind.
const KINDS = {
  [NOT_RECEIVING]: { producer: PLUGIN, scope: 'local', target: seat, group: record => `not_receiving:${record.instance}`, card: { ...names, since: time } },
  [RECEIVING_STOPPED]: { producer: HOST_CHECK, scope: 'local', target: fileName, group: record => `not_receiving:${record.target}`, seats: true,
    card: { since: time, seats: (value, { seats }) => whole(1, Number.MAX_SAFE_INTEGER)(value) && (seats === null || value === seats.length) } },
  [HANDOVER_FAILED]: { producer: PLUGIN, scope: 'local', target: target => target.endsWith('/handover'), card: { ...names, since: time, messages: count } },
  [REMOTE_DELIVERY]: { producer: PLUGIN, scope: 'remote', target: seat, card: { ...names, since: time, messages: orNull(count) } },
};
const kindOf = name => (Object.hasOwn(KINDS, name) ? KINDS[name] : null);

// The rules between fields run only when every field is right alone, so they can rely on the fields.
function check(value, fields, rules = () => {}) {
  if (!isObject(value)) return ['(top): invalid'];
  if (!Object.hasOwn(value, 'schema')) return ['schema: missing'];
  if (value.schema !== 1) return ['schema: unsupported'];
  const errors = [];
  fields(value, '', errors);
  if (errors.length === 0) rules(value, (wrong, error) => { if (wrong) errors.push(error); });
  return errors;
}

/** Each check returns a list of `<place>: <code>`. An empty list means that the file is valid. */
export const checkStatus = value => check(value, STATUS);
export const checkHealth = value => check(value, HEALTH, (health, report) => {
  const isHost = health.producer === HOST_CHECK;
  report(isHost && health.instance !== 'host', 'instance: producer_mismatch');
  report(isHost && health.seats.length > 0, 'seats: producer_mismatch');
  health.seats.forEach((item, index) => report(item.expected !== (item.reason === 'watched'), `seats[${index}].reason: expected_mismatch`));
});
export const checkRecord = value => check(value, RECORD, (record, report) => {
  const { producer, scope, causes, alert, state, seats, card } = record, open = state === 'open';
  const kind = kindOf(record.kind) ?? { producer, scope, target: any }, ended = ['clearing', 'access_changed'].includes(alert.hold_reason);
  causes.forEach(({ code }, index) => report(!code.startsWith(`${scope}.`), `causes[${index}].code: mixed_scope`));
  causes.forEach(({ current }, index) => {
    report(current && !open, `causes[${index}].current: not_open`);
    report(current && open && ended, `causes[${index}].current: held`);
  });
  report(open && !ended && !causes.some(cause => cause.current), 'alert.hold_reason: no_current_cause');
  report(producer !== kind.producer, 'producer: kind_mismatch');
  report(producer === HOST_CHECK && record.instance !== 'host', 'instance: producer_mismatch');
  report(scope !== kind.scope, 'scope: kind_mismatch');
  report(!kind.target(record.target), 'target: kind_mismatch');
  report(alert.group !== (kind.group?.(record) ?? null), 'alert.group: kind_mismatch');
  report((seats !== null) !== (kind.seats ?? false), 'seats: kind_mismatch');
  report(!open && alert.eligible_at !== null, 'alert.eligible_at: not_open');
  report(!open && ['clearing', 'asleep'].includes(alert.hold_reason), 'alert.hold_reason: not_open');
  report(open && alert.hold_reason !== null && alert.eligible_at !== null, 'alert.eligible_at: held');
  const template = kindOf(card.template);
  report(template !== null && card.template !== record.kind, 'card.template: kind_mismatch');
  if (template === null || card.template !== record.kind) return;
  for (const [name, fits] of Object.entries(template.card)) report(!fits(card.fields[name], record), `card.fields.${name}: template_mismatch`);
});

/** The one limit for "stale". A tick far in the future shows a changed clock and proves nothing. */
export const isFresh = (health, now) => Math.abs(now - Date.parse(health.last_tick)) <= FRESH_INTERVALS * health.tick_interval_s * 1000;

/** How deep lists and objects are nested in a JSON text. Counted in the text, because parsers have limits of their own. */
function levels(text) {
  let level = 0, most = 0, quoted = false;
  for (const [token] of text.matchAll(/\\.|["[\]{}]/gs)) {
    if (token === '"') quoted = !quoted;
    else if (quoted || token.length > 1) continue;
    else if (token === '[' || token === '{') most = Math.max(most, level += 1);
    else level -= 1;
  }
  return most;
}
function read(filename) {
  const info = lstatSync(filename);
  if (!info.isFile()) return { error: 'not_regular' };
  if (info.size > MAX_BYTES) return { error: 'too_large' };
  const bytes = readFileSync(filename);
  // Keep a byte order mark, so that JSON.parse refuses it as other languages do.
  try {
    const content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    return levels(content) > MAX_LEVELS ? { error: 'not_json' } : { value: JSON.parse(content) };
  } catch { return { error: 'not_json' }; }
}
function entries(directory) {
  try {
    // A linked folder is not followed, like a linked file.
    if (!lstatSync(directory).isDirectory()) return [];
    return readdirSync(directory, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1));
  } catch (error) { if (error.code === 'ENOENT') return []; throw error; }
}
const folders = directory => entries(directory).filter(entry => entry.isDirectory()).map(entry => entry.name);

/** One file of the root: its value, or null with its errors. A file that is absent has none. */
function load(root, parts, checkFile, where) {
  let file;
  // A file may be removed between the listing and the reading.
  try { file = read(path.join(root, ...parts)); } catch (error) { if (error.code === 'ENOENT') return { value: null, errors: [] }; file = { error: 'unreadable' }; }
  const errors = file.error ? [`(file): ${file.error}`] : checkFile(file.value);
  if (errors.length === 0 && Object.entries(where).some(([name, value]) => file.value[name] !== value)) errors.push('(file): wrong_place');
  return { value: errors.length === 0 ? file.value : null, errors };
}
/** The health of one instance as `{ value, errors }`. */
export const readHealth = (root, producer, instance) => load(root, ['producers', producer, instance, 'health.json'], checkHealth, { producer, instance });

/**
 * Every instance under the root, with `health: null` if that file is missing or skipped, and every
 * skipped file with its errors. One bad file never hides the others.
 */
export function readIncidents(root) {
  const instances = [], skipped = [];
  const collect = (parts, checkFile, where) => {
    const { value, errors } = load(root, parts, checkFile, where);
    if (errors.length > 0) skipped.push({ file: parts.join('/'), errors });
    return value;
  };
  for (const producer of folders(path.join(root, 'producers'))) {
    for (const instance of folders(path.join(root, 'producers', producer))) {
      const parts = ['producers', producer, instance], where = { producer, instance };
      const health = collect([...parts, 'health.json'], checkHealth, where);
      const names = entries(path.join(root, ...parts, 'records')).map(entry => entry.name).filter(name => name.endsWith('.json'));
      const records = names.map(name => collect([...parts, 'records', name], checkRecord, { ...where, id: name.slice(0, -5) })).filter(Boolean);
      instances.push({ ...where, health, records });
    }
  }
  return { instances, skipped };
}
