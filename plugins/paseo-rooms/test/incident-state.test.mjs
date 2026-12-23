// Table tests of the rules for delivery problems. The numbers in the test names group them:
// 2.3 normal or a problem, 2.5 one problem is one incident, 5.1 a room where the waker died.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkRecord } from '../server/incidents.mjs';
import { awakeSince, feedTimes, LIMITS, nextRecord, remoteView } from '../server/incident-state.mjs';

const MIN = 60000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const T = Date.parse('2026-12-16T08:00:00Z');
// The service's clock is 7 minutes ahead. Nothing may depend on the two clocks being equal.
const AHEAD = 7 * MIN, service = at => at + AHEAD;
const at = minutes => T + minutes * MIN, iso = ms => new Date(ms).toISOString();
const OVERDUE = 'remote.acknowledgement_overdue', REMOVED = 'remote.seat_removed', REPLACED = 'remote.seat_replaced';

/** One watched target over time. The world is plain data that a test changes between two ticks. */
class Watch {
  constructor(kind, world) { Object.assign(this, { kind, world, now: T, record: null, ids: 0, written: 0, awake_since: T - HOUR, feed_times: null }); }
  feed(name, extra) {
    const down = this.world.down?.[name]; // silent, failed, lost (its subscription ended) or losing (it ends again on every tick)
    this.feeds ??= {};
    const feed = this.feeds[name] ??= { good_at: null, failed_at: null, lost_at: null };
    if (!down) this.feeds[name] = { ...extra(), good_at: this.now, failed_at: feed.failed_at, lost_at: feed.lost_at, service_time: service(this.now) };
    else if (down === 'failed') feed.failed_at = this.now;
    else if (down === 'lost') feed.lost_at = feed.lost_at > feed.good_at ? feed.lost_at : this.now;
    else if (down === 'losing') feed.lost_at = this.now;
    return this.feeds[name];
  }
  facts() {
    const { world, now } = this, common = { kind: this.kind, target: world.target ?? 'seat-x', labels: { room: 'Room', seat: 'Seat' }, awake_since: this.awake_since, retired: world.retired ?? false };
    if (this.kind === 'not-receiving') return { ...common, expected: world.expected ?? true, polling: { ...this.feed('polling', () => ({})), stopped: world.stopped ?? false, inbox_full: world.inbox_full ?? false } };
    if (this.kind === 'handover-failed') return { ...common, handover: { ...this.feed('handover', () => ({})), faults: world.faults ?? [], handed_over: world.handed_over ?? [], unobtainable: world.unobtainable ?? [] } };
    const rows = () => (world.messages ?? []).filter(row => now - row.sent < (world.window ?? 7 * DAY) && row.sent <= now)
      .map(row => ({ id: row.id, sent_at: service(row.sent), offered: row.offered ?? false, acknowledged: row.acknowledged ?? false, replied: row.replied ?? false }));
    return {
      ...common, tracked: world.tracked ?? true, seat_status: world.status ? { at: now, conflict: false, ...world.status } : null,
      roster: this.feed('roster', () => ({ state: world.seat ?? 'active', replacement: world.replacement ?? null })),
      presence: this.feed('presence', () => ({ last_request_at: world.requested === undefined ? service(now) - MIN : world.requested === null ? null : service(world.requested), grace_over: world.grace_over ?? false })),
      receipts: (world.access ?? 'per_message') === 'per_message' ? { access: 'per_message', ...this.feed('receipts', () => ({ messages: rows() })) , messages: this.feeds.receipts.messages ?? [] }
        : { access: world.access, good_at: null, failed_at: null, lost_at: null, service_time: null, messages: (world.messages ?? []).map(({ id, replied = false }) => ({ id, replied })) },
    };
  }
  tick(now) {
    this.now = now;
    const facts = this.facts(), previous = this.record;
    this.feed_times = facts.feed_times = feedTimes(this.feed_times, facts, now);
    this.view = this.kind === 'remote-delivery' ? remoteView(facts, now) : null;
    const next = nextRecord({ previous, facts: structuredClone(facts), now, id: `inc-${this.ids + 1}`, producer: 'paseo-rooms', instance: 'srv-1' });
    if (next !== previous) {
      this.written += 1;
      assert.deepEqual(checkRecord(next), [], 'every record follows the contract');
      assert.equal(next.revision, previous?.id === next.id ? previous.revision + 1 : 1);
      assert.equal(next.updated_at, iso(now));
      if (next.state !== 'open') assert.deepEqual(next.evidence.messages, [], 'a closed record keeps no message ids');
      if (previous?.id !== next.id) this.ids += 1;
    }
    this.record = next;
    return next;
  }
  /** One tick a minute from the last one up to and including `minute`. */
  until(minute) { for (let next = this.now + MIN; next <= at(minute); next += MIN) this.tick(next); return this.record; }
  /** A new process: only the saved file survives. */
  restart() { this.record = JSON.parse(JSON.stringify(this.record)); this.feeds = {}; this.feed_times = this.record?.state === 'open' ? this.record.evidence.feeds : null; this.awake_since = this.now + MIN; return this; }
}
const remote = world => { const watch = new Watch('remote-delivery', world); watch.tick(T); return watch; };
const receiving = (world = {}) => { const watch = new Watch('not-receiving', world); watch.tick(T); return watch; };
const sent = (...ids) => ids.map(id => ({ id, sent: T }));
const codes = record => record.causes.map(cause => cause.code);
const current = record => record.causes.filter(cause => cause.current).map(cause => cause.code);
const alert = record => [record.alert.eligible_at && (Date.parse(record.alert.eligible_at) - T) / MIN, record.alert.hold_reason];
/** The first minute at which the record closed, ticking on from now. */
function closesAt(watch, limit = 60) {
  for (let step = 0; step < limit; step += 1) { watch.tick(watch.now + MIN); if (watch.record.state !== 'open') return (watch.now - T) / MIN; }
  return null;
}

test('2.3: what each set of facts is called', () => {
  const now = T + HOUR, good = { good_at: now - 1000, failed_at: null, lost_at: null, service_time: service(now - 1000) };
  const view = ({ row = {}, presence = {}, roster = {}, receipts = {}, tracked = true } = {}) => remoteView({
    tracked, roster: { ...good, state: 'active', replacement: null, ...roster }, presence: { ...good, last_request_at: good.service_time, grace_over: false, ...presence },
    receipts: { ...good, access: 'per_message', messages: [{ id: 'm', sent_at: good.service_time - MIN, offered: false, acknowledged: false, replied: false, ...row }], ...receipts },
  }, now);
  const ago = ms => good.service_time - ms;
  const table = [
    ['acknowledged without a linked reply', view({ row: { acknowledged: true } }), { state: 'acknowledged', replied: false, count: 0 }],
    ['a linked reply is no acknowledgement', view({ row: { replied: true } }), { state: 'sent', replied: true, count: 1 }],
    ['request just under 10 minutes ago', view({ presence: { last_request_at: ago(10 * MIN - 1) } }), { presence: 'recent' }],
    ['request exactly 10 minutes ago', view({ presence: { last_request_at: ago(10 * MIN) } }), { presence: 'offline', count: 1 }],
    ['never seen', view({ presence: { last_request_at: null } }), { presence: 'never_seen', count: 1 }],
    ['never seen after the grace period', view({ presence: { last_request_at: null, grace_over: true } }), { presence: 'never_seen_offline' }],
    ['no offer, just under 10 minutes', view({ row: { sent_at: ago(10 * MIN - 1) } }), { state: 'sent' }],
    ['no offer at 10 minutes', view({ row: { sent_at: ago(10 * MIN) } }), { state: 'no_offer' }],
    ['offered at 10 minutes', view({ row: { sent_at: ago(10 * MIN), offered: true } }), { state: 'offered', count: 1 }],
    ['possibly replaced', view({ roster: { replacement: 'seat-y' } }), { seat: 'maybe_replaced', count: 1 }],
    ['removed: no count', view({ roster: { state: 'removed' } }), { seat: 'removed', count: undefined }],
    ['receipts withheld: no count, replies stay', view({ receipts: { access: 'withheld' }, row: { replied: true } }), { receipts: 'withheld', state: null, replied: true, count: undefined, presence: 'recent' }],
    ['receipts not supported', view({ receipts: { access: 'unsupported' } }), { receipts: 'unsupported', state: null, count: undefined }],
    ['a failed request is unknown, not withheld', view({ receipts: { access: null, good_at: null, messages: [] } }), { receipts: 'unknown', count: undefined }],
    ['nobody selected', view({ tracked: false }), { selected: false, seat: undefined }],
  ];
  for (const [name, seen, expected] of table) {
    const flat = { ...seen, state: seen.messages?.[0]?.state, replied: seen.messages?.[0]?.replied, count: seen.waiting?.count };
    for (const [key, value] of Object.entries(expected)) assert.equal(flat[key], value, `${name}: ${key}`);
  }
});

test('2.3: each feed turns unknown on its own after 3 minutes, or at once when its subscription ends', () => {
  for (const name of ['roster', 'presence', 'receipts']) {
    for (const [down, minutes] of [['silent', 3], ['failed', 3], ['lost', 1]]) {
      const watch = remote({ messages: sent('a') }), code = view => ({ roster: view.seat, presence: view.presence, receipts: view.receipts }[name]);
      watch.until(1);
      watch.world.down = { [name]: down };
      for (let minute = 2; minute <= 6; minute += 1) {
        watch.until(minute);
        assert.equal(code(watch.view) === 'unknown', minute >= 1 + minutes, `${name} ${down} at ${minute}`);
        const others = { roster: watch.view.seat, presence: watch.view.presence, receipts: watch.view.receipts };
        delete others[name];
        assert.ok(!Object.values(others).includes('unknown'), `${name} ${down}: the others stay known`);
      }
    }
  }
  const facts = new Watch('remote-delivery', {}).facts(), good = T;
  assert.equal(remoteView(facts, good + LIMITS.feed - 1).presence, 'recent');
  assert.equal(remoteView(facts, good + LIMITS.feed).presence, 'unknown');
});

test('2.3: messages that never cause an alert by themselves', () => {
  for (const [name, world] of Object.entries({
    'acknowledged without a reply': { messages: [{ id: 'a', sent: T, acknowledged: true }] },
    'offline without messages': { requested: T - DAY },
    'never seen without messages': { requested: null, grace_over: true },
    'possible replacement without messages': { replacement: 'seat-y' },
    'receipts withheld': { access: 'withheld', messages: sent('a') },
    'receipts not supported': { access: 'unsupported', messages: sent('a') },
  })) {
    const watch = remote(world);
    watch.until(120);
    assert.equal(watch.record, null, name);
  }
  const watch = remote({ messages: sent('a') });
  watch.until(29);
  assert.equal(watch.view.messages[0].state, 'no_offer');
  assert.equal(watch.record, null, 'no offer recorded is no extra alert');
});

test('2.3 and 5.1 rows 1 and 2: overdue at 30 minutes, whatever the presence', () => {
  for (const [name, world, presence] of [
    ['row 1: requests continue', {}, 'recent'],
    ['row 2: no further request', { requested: T - 1 }, 'offline'],
    ['row 2: never a request', { requested: null, grace_over: true }, 'never_seen_offline'],
  ]) {
    const watch = remote({ ...world, messages: sent('a', 'b', 'c') });
    assert.deepEqual(watch.view.waiting, { count: 3, oldest_sent_at: T }, 'the count shows on the first refresh');
    assert.equal(watch.until(29), null, name);
    const record = watch.until(30);
    assert.equal(watch.view.presence, presence, name);
    assert.deepEqual([record.state, record.scope, record.kind, codes(record), alert(record), record.alert.group], ['open', 'remote', 'remote-delivery', [OVERDUE], [30, null], null]);
    assert.deepEqual(record.card.fields, { room: 'Room', seat: 'Seat', since: iso(T), messages: 3 });
  }
  const offline = remote({ requested: T - 5 * MIN, messages: sent('a') });
  assert.equal(offline.until(4) ?? offline.view.presence, 'recent');
  assert.equal(offline.until(5) ?? offline.view.presence, 'offline', 'presence has its own clock');
});

test('5.1 row 3: the old seat is tracked', () => {
  const watch = remote({ requested: T - HOUR, replacement: 'seat-y', messages: [{ id: 'a', sent: at(2) }] });
  assert.equal(watch.until(1), null);
  let record = watch.until(2);
  assert.equal(watch.view.seat, 'maybe_replaced');
  assert.deepEqual([codes(record), alert(record)], [[REPLACED], [2, null]], 'due on detection');
  record = watch.until(32);
  assert.deepEqual([codes(record), alert(record)], [[REPLACED, OVERDUE], [2, null]], 'one record');

  const removed = remote({ seat: 'removed', messages: sent('a') });
  assert.deepEqual([codes(removed.record), alert(removed.record), removed.view.waiting], [[REMOVED], [0, null], null]);
  assert.equal(removed.record.card.fields.messages, null, 'no inferred count');
  assert.deepEqual(codes(removed.until(40)), [REMOVED], 'and no overdue message');
  // Nobody can ask about a removed membership, so its other feeds may end without a further cause.
  removed.world.down = { presence: 'lost', receipts: 'lost' };
  assert.deepEqual(codes(removed.until(90)), [REMOVED]);
});

test('5.1 rows 4 and 5: one membership with two keys, and nobody selected', () => {
  // Another client of the same membership keeps it online. A refused key is no accepted request.
  const watch = remote({ messages: sent('a', 'b', 'c') });
  assert.equal(watch.until(29), null);
  assert.deepEqual([alert(watch.until(30)), watch.view.presence], [[30, null], 'recent']);
  const none = remote({ tracked: false, messages: sent('a') });
  assert.equal(none.until(90), null);
  assert.deepEqual(none.view, { selected: false });
});

test('5.1 repeat: a second client acknowledges one of three messages', () => {
  const watch = remote({ messages: sent('a', 'b', 'c') });
  watch.until(5);
  watch.world.messages[0].acknowledged = true;
  watch.until(30);
  assert.deepEqual([watch.view.waiting.count, watch.record.card.fields.messages], [2, 2]);
  watch.world.messages[1].acknowledged = true;
  watch.until(31);
  assert.deepEqual([watch.record.card.fields.messages, alert(watch.record)], [1, [30, null]], 'the last one keeps the record open');
});

test('each wait is judged alone, with the oldest first', () => {
  const watch = remote({ messages: [{ id: 'a', sent: T }, { id: 'b', sent: at(20) }, { id: 'c', sent: at(20) }] });
  watch.until(30);
  assert.deepEqual([watch.view.waiting, watch.record.card.fields.messages, alert(watch.record)], [{ count: 3, oldest_sent_at: T }, 1, [30, null]]);
  watch.world.messages[0].acknowledged = true;
  assert.deepEqual(alert(watch.until(31)), [null, 'clearing']);
  const { id } = watch.record;
  assert.deepEqual([alert(watch.until(50)), watch.record.id === id, watch.record.card.fields.messages], [[50, null], false, 2], 'the first record closed at 41, and b and c opened another');
});

test('S5(b): a fresh seat status moves only the alert of waiting messages', () => {
  const table = [
    ['working', { value: 'working' }, [120, null]],
    ['asleep', { value: 'asleep' }, [null, 'asleep']],
    ['needs its person', { value: 'needs_person' }, [30, null]],
    ['contradictory', { value: 'asleep', conflict: true }, [30, null]],
    ['no report', null, [30, null]],
  ];
  for (const [name, status, expected] of table) {
    const watch = remote({ messages: sent('a'), status });
    assert.equal(watch.until(29), null, name);
    const record = watch.until(30);
    assert.deepEqual([record.state, alert(record)], ['open', expected], `${name}: the record opens at 30 minutes all the same`);
  }
  // Fresh means less than 120 seconds old.
  for (const [age, expected] of [[119999, [null, 'asleep']], [120000, [30, null]]]) {
    assert.deepEqual(alert(remoteAt30({ value: 'asleep', at: at(30) - age })), expected);
  }
  function remoteAt30(status) { const watch = remote({ messages: sent('a') }); watch.until(29); watch.world.status = status; return watch.until(30); }

  const watch = remote({ messages: sent('a'), status: { value: 'asleep' } });
  watch.until(45);
  watch.world.status = null;
  assert.deepEqual(alert(watch.until(46)), [30, null], 'the original wait counts again');
  watch.world.status = { value: 'working' };
  assert.deepEqual(alert(watch.until(47)), [120, null]);
  watch.world.status = { value: 'asleep' };
  watch.world.seat = 'removed';
  assert.deepEqual(alert(watch.until(48)), [48, null], 'a status delays no other cause');
});

test('S5(b): a handling claim or a refusal changes nothing', () => {
  const plain = remote({ messages: sent('a') }), claimed = remote({ messages: sent('a') });
  const facts = claimed.facts.bind(claimed);
  claimed.facts = () => ({ ...facts(), handling: { a: 'claimed' }, refusal: { at: claimed.now } });
  assert.deepEqual(claimed.until(30), plain.until(30));
});

test('a required feed that stays unknown is due after 30 minutes', () => {
  for (const [name, code] of [['roster', 'remote.roster_unknown'], ['presence', 'remote.presence_unknown'], ['receipts', 'remote.receipts_unknown']]) {
    for (const [down, due] of [['lost', 31], ['failed', 33]]) { // last good answer at 0: unknown from the loss at 1, or from its expiry at 3
      const watch = remote({});
      watch.world.down = { [name]: down };
      assert.equal(watch.until(due - 1), null, `${name} ${down}`);
      const record = watch.until(due);
      assert.deepEqual([codes(record), alert(record), record.scope], [[code], [due, null], 'remote'], `${name} ${down}`);
    }
  }
  const withheld = remote({ access: 'withheld' });
  withheld.until(60);
  withheld.world.down = { presence: 'lost' };
  assert.deepEqual(codes(withheld.until(91)), ['remote.presence_unknown'], 'the feeds in use are still checked');
  withheld.world.down = {};
  assert.deepEqual(alert(withheld.until(92)), [null, 'clearing'], 'no evidence was lost here');
  assert.deepEqual([closesAt(withheld), withheld.record.state], [102, 'recovered']);
  const never = new Watch('remote-delivery', { down: { receipts: 'failed' } });
  never.awake_since = T;
  never.tick(T);
  assert.equal(never.until(29), null);
  assert.deepEqual(alert(never.until(30)), [30, null], 'no answer since the start');
});

test('2.5 end state recovered: every message acknowledged and 10 minutes of good checks', () => {
  const watch = remote({ messages: sent('a', 'b') });
  watch.until(30);
  watch.world.messages[0].acknowledged = true;
  watch.until(50);
  assert.equal(watch.record.state, 'open', 'b still waits');
  watch.world.messages[1].acknowledged = true;
  assert.deepEqual(alert(watch.until(51)), [null, 'clearing']);
  const { written } = watch;
  assert.equal(watch.until(60).state, 'open');
  assert.equal(watch.written, written, 'nothing is written while nothing changes');
  const record = watch.until(61);
  assert.deepEqual([record.state, alert(record), record.opened_at, record.updated_at], ['recovered', [null, null], iso(at(30)), iso(at(61))]);
  assert.equal(watch.until(200), record, 'the end state is final');
  watch.world.messages.push({ id: 'c', sent: at(200) });
  watch.until(230);
  assert.deepEqual([watch.record.id, watch.record.state, codes(watch.record), alert(watch.record)], ['inc-2', 'open', [OVERDUE], [230, null]], 'a later fault is a new record');
});

test('a reply, a post or presence never clears an overdue message', () => {
  const watch = remote({ messages: sent('a') });
  watch.until(30);
  Object.assign(watch.world.messages[0], { replied: true, offered: true });
  assert.deepEqual([watch.until(300).state, alert(watch.record)], ['open', [30, null]]);
});

test('the clear interval starts again after anything that interrupts it', () => {
  const clearing = () => { const watch = remote({ messages: sent('a') }); watch.until(30); watch.world.messages[0].acknowledged = true; watch.until(36); assert.deepEqual(alert(watch.record), [null, 'clearing']); return watch; };
  assert.equal(closesAt(clearing()), 41, 'without an interruption');
  const table = [
    ['one failed check', watch => { watch.world.down = { presence: 'failed' }; watch.until(37); watch.world.down = {}; }, 48],
    ['a lost subscription', watch => { watch.world.down = { roster: 'lost' }; watch.until(37); watch.world.down = {}; }, 48],
    ['samples that went stale', watch => { watch.world.down = { receipts: 'silent' }; watch.until(40); watch.world.down = {}; }, 51],
    ['a failure between two ticks', watch => { watch.feeds.presence.failed_at = at(36) + 1; }, 47],
    ['a subscription that ended between two ticks', watch => { watch.feeds.roster.lost_at = at(36) + 1; }, 47],
    ['a restart', watch => watch.restart(), 47],
    ['a clock that went back', watch => { watch.now = at(9); watch.awake_since = at(10); }, 20],
    ['sleep', watch => { watch.now = at(90); watch.awake_since = awakeSince({ awake_since: watch.awake_since, last_tick: at(36), tick_interval_s: 60 }, at(90)); watch.tick(at(90)); }, 100],
  ];
  for (const [name, interrupt, expected] of table) {
    const watch = clearing();
    interrupt(watch);
    assert.equal(watch.record.state, 'open', name);
    assert.equal(closesAt(watch), expected, name);
    assert.equal(watch.record.state, 'recovered', name);
  }
});

test('a fault that returns makes the record due again and restarts the interval', () => {
  const watch = remote({ messages: [{ id: 'a', sent: T }, { id: 'b', sent: at(5) }] });
  watch.until(30);
  watch.world.messages[0].acknowledged = true;
  assert.deepEqual(alert(watch.until(34)), [null, 'clearing']);
  assert.deepEqual([alert(watch.until(35)), codes(watch.record), watch.ids], [[35, null], [OVERDUE], 1], 'b is the same fault in the same record');
  watch.world.messages[1].acknowledged = true;
  assert.equal(closesAt(watch), 46);

  const local = receiving({ stopped: true });
  assert.deepEqual(alert(local.record), [0, null]);
  local.world.stopped = false;
  assert.deepEqual(alert(local.until(5)), [null, 'clearing']);
  local.world.stopped = true;
  assert.deepEqual([alert(local.until(6)), local.ids], [[6, null], 1]);
  local.world.stopped = false;
  assert.equal(closesAt(local), 17);
});

test('the last of the 10 minutes needs a real check of every feed', () => {
  const watch = remote({ messages: sent('a') });
  watch.until(30);
  watch.world.messages[0].acknowledged = true;
  watch.until(39);
  watch.world.down = { presence: 'silent' };
  assert.equal(watch.until(41).state, 'open', 'the presence answer is from minute 39');
  watch.world.down = {};
  assert.equal(watch.until(42).state, 'recovered');

  const early = remote({ messages: sent('a') });
  early.until(30);
  early.world.down = { presence: 'silent' };
  early.world.messages[0].acknowledged = true;
  early.until(31);
  early.world.down = {};
  assert.equal(closesAt(early), 41, 'the interval starts at the proof of 31, not at the presence answer of 30');
});

test('2.5 trace 1: polling stops with nothing to send', () => {
  const watch = receiving();
  watch.until(5);
  watch.world.down = { polling: 'failed' };
  assert.equal(watch.until(14), null);
  const record = watch.until(15);
  assert.deepEqual([codes(record), record.scope, record.target, alert(record), record.alert.group, record.card.fields.since], [['local.polling_stopped'], 'local', 'seat-x', [15, null], 'not_receiving:srv-1', iso(at(5))]);
  watch.restart();
  assert.deepEqual([watch.until(40).revision, watch.record.opened_at, alert(watch.record)], [1, iso(at(15)), [15, null]], 'emptiness and a restart change nothing');
  watch.world.down = {};
  assert.deepEqual(alert(watch.until(41)), [null, 'clearing']);
  watch.until(45);
  watch.restart();
  assert.equal(closesAt(watch), 56);
  assert.deepEqual([watch.record.state, watch.ids], ['recovered', 1]);
});

test('2.5 trace 2: a feed is interrupted and comes back', () => {
  const watch = remote({});
  watch.world.down = { receipts: 'lost' };
  watch.until(31);
  watch.restart();
  watch.until(50);
  assert.deepEqual([codes(watch.record), alert(watch.record), watch.ids], [['remote.receipts_unknown'], [31, null], 1]);
  watch.world.down = {};
  assert.equal(closesAt(watch), 61);
  assert.equal(watch.record.state, 'recovered');

  const both = remote({ messages: sent('m') });
  both.until(30);
  both.world.down = { receipts: 'lost' };
  both.until(61);
  assert.deepEqual([codes(both.record), alert(both.record)], [[OVERDUE, 'remote.receipts_unknown'], [30, null]]);
  both.world.down = {};
  assert.deepEqual([both.until(120).state, alert(both.record)], ['open', [30, null]], 'the feed is back, but m needs its own acknowledgement');
  both.world.messages[0].acknowledged = true;
  assert.equal(closesAt(both), 131);
  assert.deepEqual([both.record.state, codes(both.record)], ['recovered', [OVERDUE, 'remote.receipts_unknown']], 'every original cause stays named');
});

test('2.5 trace 3: the message leaves the seven days', () => {
  const week = 7 * 24 * 60, near = acknowledged => { // one jump instead of 10,000 ticks, then a restart
    const watch = remote({ messages: sent('m') });
    watch.until(30);
    watch.now = at(week - 30);
    watch.restart().until(week - 20);
    watch.world.messages[0].acknowledged = acknowledged;
    return watch;
  };
  const lost = near(false);
  assert.deepEqual(alert(lost.until(week - 1)), [30, null]);
  lost.restart();
  const record = lost.until(week);
  assert.deepEqual([record.state, alert(record), record.card.fields.messages], ['open', [null, 'clearing'], 0], 'an empty answer is no recovery');
  assert.equal(closesAt(lost), week + 10);
  assert.deepEqual([lost.record.state, lost.record.opened_at, lost.ids], ['outcome_unknown', iso(at(30)), 1]);
  assert.equal(lost.until(week + 1440 + 60).state, 'outcome_unknown', 'nothing new on day eight');

  const confirmed = near(true);
  assert.equal(closesAt(confirmed), week - 9);
  assert.equal(confirmed.record.state, 'recovered');

  const late = near(false);
  late.until(week - 5);
  late.world.messages[0].acknowledged = true;
  assert.deepEqual(alert(late.until(week - 4)), [null, 'clearing']);
  assert.equal(closesAt(late), week + 10, 'the proof left before the 10 minutes were over');
  assert.equal(late.record.state, 'outcome_unknown');

  // Day eight is the first answer after a long absence.
  const absent = remote({ messages: sent('m') });
  absent.until(30);
  absent.now = at(week + 1440);
  absent.restart();
  assert.equal(closesAt(absent), week + 1440 + 11);
  assert.equal(absent.record.state, 'outcome_unknown');
});

test('2.5 trace 4: another seat is watched, and a local fault stays', () => {
  const watch = remote({ messages: sent('m') }), local = receiving({ stopped: true });
  watch.until(40);
  local.until(40);
  watch.world.tracked = false;
  const record = watch.until(41);
  assert.deepEqual([record.state, alert(record), codes(record)], ['tracking_changed', [null, null], [OVERDUE]]);
  assert.equal(watch.until(90), record, 'and no recovery is announced');
  assert.deepEqual([local.until(90).state, alert(local.record)], ['open', [0, null]]);
  const next = remote({ target: 'seat-z', messages: [{ id: 'm', sent: at(0) }] });
  assert.equal(next.until(29), null, 'the new watch needs its own evidence');
});

test('unknown outcome: receipts are no longer shared', () => {
  for (const access of ['withheld', 'unsupported']) {
    const watch = remote({ messages: sent('m-secret', 'n') });
    watch.until(30);
    watch.world.access = access;
    const record = watch.until(31);
    assert.deepEqual([record.state, alert(record), record.card.fields.messages], ['open', [null, 'access_changed'], 0]);
    assert.ok(!JSON.stringify(record).includes('m-secret'), 'no detail that we may no longer see');
    assert.equal(closesAt(watch), 41);
    assert.deepEqual([watch.record.state, alert(watch.record)], ['outcome_unknown', [null, 'access_changed']]);
  }
  const unknown = remote({});
  unknown.world.down = { receipts: 'lost' };
  unknown.until(31);
  unknown.world.access = 'withheld';
  assert.deepEqual(alert(unknown.until(32)), [null, 'access_changed'], 'a feed that will not come back is no fault for ever');
  assert.deepEqual([closesAt(unknown), unknown.record.state], [42, 'outcome_unknown']);

  // Shared again: what waits is a fault again, but the lost evidence stays lost.
  const watch = remote({ messages: sent('m') });
  watch.until(30);
  watch.world.access = 'withheld';
  watch.until(33);
  delete watch.world.access;
  assert.deepEqual(alert(watch.until(34)), [30, null]);
  watch.world.messages[0].acknowledged = true;
  assert.equal(closesAt(watch), 45);
  assert.equal(watch.record.state, 'outcome_unknown');
});

test('a removed or replaced seat is back only with a request of its own after the detection', () => {
  for (const [fault, healthy] of [[{ seat: 'removed' }, { seat: 'active' }], [{ replacement: 'seat-y' }, { replacement: null }]]) {
    const watch = remote({ ...fault, messages: sent('m'), requested: T - MIN });
    watch.until(5);
    Object.assign(watch.world, healthy);
    watch.world.messages[0].acknowledged = true;
    assert.deepEqual(alert(watch.until(8)), [0, null], 'the roster alone is no proof');
    watch.world.requested = at(9);
    assert.deepEqual(alert(watch.until(9)), [null, 'clearing']);
    if (fault.replacement) {
      watch.world.replacement = 'seat-y';
      assert.deepEqual(alert(watch.until(10)), [10, null], 'the suspicion is back');
      watch.world.replacement = null;
      assert.deepEqual(alert(watch.until(11)), [10, null], 'and needs a request after its return');
      watch.world.requested = at(12);
      watch.until(12);
    }
    delete watch.world.requested; // it keeps asking
    assert.equal(closesAt(watch), fault.replacement ? 22 : 19);
    assert.equal(watch.record.state, 'recovered');
  }
});

test('a removed seat that came back but fell silent again is not recovered', () => {
  const watch = remote({ seat: 'removed', requested: at(2) });
  watch.until(14);
  watch.world.seat = 'active';
  assert.deepEqual([alert(watch.until(15)), watch.view.presence], [[0, null], 'offline']);
});

test('not receiving: each local cause, its time and its proof', () => {
  for (const [fault, code] of [['stopped', 'local.seat_stopped'], ['inbox_full', 'local.inbox_full']]) {
    const watch = receiving();
    watch.until(3);
    watch.world[fault] = true;
    watch.world.down = { polling: 'silent' };
    assert.deepEqual([codes(watch.until(4)), alert(watch.record)], [[code], [4, null]], 'due on detection');
    watch.world[fault] = false;
    assert.deepEqual(alert(watch.until(5)), [4, null], 'the last good poll was before the fault');
    watch.world[fault] = true;
    assert.deepEqual(codes(watch.until(13)), [code, 'local.polling_stopped']);
    watch.world[fault] = false;
    assert.deepEqual(alert(watch.until(20)), [4, null], 'without a new poll it is no proof');
    watch.world.down = {};
    assert.deepEqual(alert(watch.until(21)), [null, 'clearing']);
    assert.equal(closesAt(watch), 31);
    assert.equal(watch.record.state, 'recovered');
  }
});

test('not receiving: time that nobody watched is no failure', () => {
  const watch = receiving();
  watch.until(5);
  watch.world.down = { polling: 'failed' };
  watch.awake_since = awakeSince({ awake_since: watch.awake_since, last_tick: at(5), tick_interval_s: 60 }, at(300));
  watch.now = at(299);
  assert.equal(watch.until(309), null);
  assert.deepEqual(alert(watch.until(310)), [310, null], '10 minutes of failed checks after the sleep');
  const since = { awake_since: T, last_tick: at(5), tick_interval_s: 60 };
  assert.deepEqual([at(7), at(7) + 1, at(4)].map(now => awakeSince(since, now)), [T, at(7) + 1, at(4)], 'more than two intervals, or a clock that went back');
});

test('a seat that should no longer receive, or a retired plugin, ends the watch', () => {
  for (const change of [{ expected: false }, { retired: true }]) {
    const watch = receiving({ stopped: true });
    watch.until(5);
    Object.assign(watch.world, change);
    const record = watch.until(6);
    assert.deepEqual([record.state, alert(record)], ['tracking_changed', [null, null]]);
    assert.equal(watch.until(60), record, 'and opens nothing new');
  }
  const paused = receiving({ expected: false, stopped: true });
  assert.equal(paused.until(60), null);
});

test('failed handover: every message needs its own proof, also while the seat is paused', () => {
  const fault = (message, code) => ({ message, code, at: at(2) });
  const open = () => { const watch = new Watch('handover-failed', {}); watch.tick(T); watch.until(1); watch.world.faults = [fault('m', 'local.wake_failed'), fault('n', 'local.wake_failed'), fault('n', 'local.body_missing')]; watch.until(2); return watch; };
  const watch = open();
  assert.deepEqual([codes(watch.record), alert(watch.record), watch.record.target, watch.record.alert.group, watch.record.card.fields.messages],
    [['local.wake_failed', 'local.body_missing'], [2, null], 'seat-x/handover', null, 2]);
  Object.assign(watch.world, { expected: false, faults: [] });
  assert.deepEqual(alert(watch.until(10)), [2, null], 'a fault that is no longer reported is not proof');
  watch.world.handed_over = ['m'];
  assert.deepEqual([alert(watch.until(11)), watch.record.card.fields.messages], [[2, null], 1]);
  watch.restart();
  watch.world.handed_over = ['n'];
  assert.deepEqual(alert(watch.until(12)), [null, 'clearing']);
  assert.equal(closesAt(watch), 22);
  assert.equal(watch.record.state, 'recovered');
  const lost = open();
  Object.assign(lost.world, { faults: [], handed_over: ['m'], unobtainable: ['n'] });
  assert.equal(closesAt(lost), 13);
  assert.equal(lost.record.state, 'outcome_unknown');
});

test('names from outside never make a record invalid', () => {
  const watch = receiving({ stopped: true }), facts = watch.facts();
  facts.feed_times = watch.feed_times;
  facts.labels = { room: `A\nB\u2028${'🙂'.repeat(300)}`, seat: ' \u0007 ', 'Other Name': 'x' };
  const record = nextRecord({ facts, now: T, id: 'inc-9', producer: 'paseo-rooms', instance: 'srv-1' });
  assert.deepEqual(checkRecord(record), []);
  assert.deepEqual(Object.keys(record.card.fields), ['room', 'seat', 'since'], 'and no label adds a field');
  assert.deepEqual([[...record.card.fields.room].slice(0, 5).join(''), [...record.card.fields.room].length, record.card.fields.seat], ['A B 🙂', 200, null]);
});

// Cases that contract 1.0.0 got wrong (probes A to G).
test('a loss after the expiry, or one that repeats, does not put off the alert for an unknown feed', () => {
  for (const [name, code] of [['roster', 'remote.roster_unknown'], ['presence', 'remote.presence_unknown'], ['receipts', 'remote.receipts_unknown']]) {
    const start = () => { const watch = remote({}); watch.until(1); watch.world.down = { [name]: 'silent' }; return watch; };
    const once = start(); // probe A: last answer at 1, so unknown from 4; the subscription ends at 26
    once.until(25);
    once.world.down = { [name]: 'lost' };
    assert.equal(once.until(33), null, name);
    assert.deepEqual([codes(once.until(34)), alert(once.record)], [[code], [34, null]], name);

    const again = start(); // probe B: every 10 minutes a new subscription ends again
    for (let minute = 2; minute <= 33; minute += 1) { if (minute % 10 === 0) again.feeds[name].lost_at = at(minute); again.until(minute); }
    assert.equal(again.record, null, name);
    assert.deepEqual([codes(again.until(34)), alert(again.record)], [[code], [34, null]], name);

    const losing = start(); // the first loss counts, also when only the latest one is reported
    losing.world.down = { [name]: 'losing' };
    assert.equal(losing.until(31), null, name);
    assert.deepEqual(alert(losing.until(32)), [32, null], name);
    assert.deepEqual([alert(losing.until(200)), losing.ids], [[32, null], 1], name);

    const never = new Watch('remote-delivery', { down: { [name]: 'losing' } }); // no answer at all
    never.tick(T);
    assert.equal(never.until(29), null, name);
    assert.deepEqual(alert(never.until(30)), [30, null], name);
  }
});

test('since when a feed is needed and unknown, for one tick alone', () => {
  const polling = (good_at, lost_at) => ({ kind: 'not-receiving', expected: true, polling: { good_at: good_at === null ? null : at(good_at), failed_at: null, lost_at: lost_at === null ? null : at(lost_at) } });
  const times = (saved, feed, now) => {
    const { polling: found } = feedTimes(saved && { polling: { required_since: at(saved[0]), unknown_since: saved[1] === null ? null : at(saved[1]) } }, polling(...feed), at(now));
    return [found.required_since, found.unknown_since].map(time => time && (time - T) / MIN);
  };
  for (const [name, saved, feed, now, expected] of [
    ['known', [1, null], [9, null], 10, [1, null]],
    ['the expiry came before the loss', [1, null], [5, 20], 25, [1, 8]],
    ['the loss came before the expiry', [1, null], [5, 6], 25, [1, 6]],
    ['a loss before the last answer does not count', [1, null], [5, 4], 25, [1, 8]],
    ['a later loss moves nothing', [1, 8], [5, 24], 25, [1, 8]],
    ['an earlier loss that was not seen before moves nothing either', [1, 8], [5, 6], 25, [1, 8]],
    ['no answer yet in this process', [1, null], [null, null], 10, [1, 1]],
    ['no answer at all', null, [null, 9], 10, [10, 10]],
    ['needed only now', null, [2, 4], 10, [10, 4]],
    ['a clock that went back', [50, 60], [40, null], 10, [10, 10]],
  ]) assert.deepEqual(times(saved, feed, now), expected, name);
  assert.deepEqual(feedTimes({ polling: {} }, { ...polling(1, null), expected: false }, at(2)), {}, 'a seat that is not expected needs none');
});

test('an answer between two losses starts the 30 minutes again', () => {
  const watch = remote({ down: {} });
  watch.until(1);
  watch.world.down = { presence: 'lost' };
  watch.until(20);
  Object.assign(watch.feeds.presence, { good_at: at(20) + 1000, service_time: service(at(20) + 1000), lost_at: at(20) + 2000 }); // seen by no tick
  assert.equal(watch.until(50), null);
  assert.deepEqual(codes(watch.until(51)), ['remote.presence_unknown']);
  assert.equal(watch.record.alert.eligible_at, iso(at(50) + 2000));
});

test('since when a feed is unknown survives a restart and a clock that went back', () => {
  const watch = remote({ messages: sent('m') });
  watch.until(30);
  watch.world.down = { receipts: 'lost' };
  watch.until(40);
  assert.deepEqual(watch.record.evidence.feeds, { roster: { required_since: T, unknown_since: null }, presence: { required_since: T, unknown_since: null }, receipts: { required_since: T, unknown_since: at(31) } });
  const { revision } = watch.record;
  watch.restart();
  assert.equal(watch.until(45).revision, revision, 'nothing changed');
  assert.deepEqual(codes(watch.until(70)), [OVERDUE], 'time that nobody watched does not count');
  assert.deepEqual(codes(watch.until(71)), [OVERDUE, 'remote.receipts_unknown']);

  const back = remote({});
  back.until(100);
  back.world.down = { presence: 'failed' };
  back.now = at(9);
  back.awake_since = at(10);
  assert.equal(back.until(39), null);
  assert.deepEqual(alert(back.until(40)), [40, null], 'the last answer seems to be from the future, and proves nothing');
});

test('a feed that is needed only now gets its own 30 minutes', () => {
  const shared = remote({ access: 'withheld' }); // probe C
  shared.until(60);
  shared.world.access = 'per_message';
  shared.world.down = { receipts: 'failed' };
  assert.equal(shared.until(90), null);
  assert.deepEqual([codes(shared.until(91)), alert(shared.record)], [['remote.receipts_unknown'], [91, null]]);

  const removed = remote({});
  removed.until(5);
  removed.world.seat = 'removed';
  removed.world.down = { presence: 'lost', receipts: 'silent' };
  removed.until(60);
  assert.deepEqual(Object.keys(removed.record.evidence.feeds), ['roster']);
  removed.world.seat = 'active';
  assert.deepEqual(codes(removed.until(61)), [REMOVED]);
  removed.restart();
  removed.awake_since = T - HOUR; // only the saved time bounds it now
  assert.deepEqual(codes(removed.until(90)), [REMOVED]);
  assert.deepEqual(codes(removed.until(91)), [REMOVED, 'remote.presence_unknown', 'remote.receipts_unknown']);
  assert.deepEqual(removed.record.evidence.causes['remote.presence_unknown'].eligible_at, at(91));

  const paused = receiving();
  paused.until(5);
  Object.assign(paused.world, { expected: false, down: { polling: 'silent' } });
  paused.until(60);
  paused.world.expected = true;
  assert.equal(paused.until(70), null, 'a seat that is expected again is not at once without polls for an hour');
  assert.deepEqual([codes(paused.until(71)), alert(paused.record)], [['local.polling_stopped'], [71, null]]);
});

test('sharing and the watch end in the same tick: the final record names no message', () => {
  const watch = remote({ messages: sent('M-secret') }); // probe D
  watch.until(30);
  assert.ok(JSON.stringify(watch.record).includes('M-secret'));
  Object.assign(watch.world, { access: 'withheld', tracked: false });
  const record = watch.until(31);
  assert.deepEqual([record.state, record.card.fields.messages, record.evidence.messages], ['tracking_changed', 0, []]);
  assert.ok(!JSON.stringify(record).includes('M-secret'));

  const facts = { kind: 'remote-delivery', target: 'seat-x', awake_since: T, feed_times: {}, tracked: false }, open = remote({ messages: sent('M-secret') }).until(30);
  const bare = nextRecord({ previous: open, facts, now: at(31), id: 'inc-2', producer: 'paseo-rooms', instance: 'srv-1' });
  assert.deepEqual([checkRecord(bare), bare.card.fields.messages], [[], 0], 'no facts about receipts: nothing that we may see');
  const still = remote({ messages: sent('m') });
  still.until(30);
  still.world.tracked = false;
  assert.equal(still.until(31).card.fields.messages, 1, 'the count stays if we may still see it');
});

test('a removed seat that made one request and fell silent does not close as recovered', () => {
  for (const [fault, healthy, code] of [[{ seat: 'removed' }, { seat: 'active' }, REMOVED], [{ replacement: 'seat-y' }, { replacement: null }, REPLACED]]) {
    const watch = remote({ ...fault, messages: sent('m') }); // probe E
    watch.until(1);
    watch.world.messages[0].acknowledged = true;
    Object.assign(watch.world, healthy, { requested: at(2) });
    assert.deepEqual([alert(watch.until(2)), current(watch.record)], [[null, 'clearing'], []]);
    watch.until(11);
    assert.deepEqual([alert(watch.until(12)), current(watch.record), watch.view.presence], [[0, null], [code], 'offline']);
    assert.equal(watch.until(30).state, 'open');
    delete watch.world.requested;
    assert.equal(closesAt(watch), 41);
    assert.equal(watch.record.state, 'recovered');
  }
});

test('an unknown feed neither proves that a seat is back nor takes the proof away', () => {
  const unknown = remote({ seat: 'removed' });
  unknown.until(4);
  unknown.world.requested = at(4) + 1000;
  unknown.tick(at(5));
  unknown.world.down = { presence: 'silent' };
  unknown.until(8);
  unknown.world.seat = 'active';
  assert.deepEqual([current(unknown.until(9)), unknown.view.presence], [[REMOVED], 'unknown'], 'the request is known, but not whether it still counts');

  for (const name of ['presence', 'roster']) {
    const watch = remote({ seat: 'removed' });
    watch.until(1);
    watch.world.seat = 'active';
    watch.until(3);
    watch.world.down = { [name]: 'lost' };
    for (let minute = 4; minute <= 20; minute += 1) assert.deepEqual(alert(watch.until(minute)), [null, 'clearing'], name);
    watch.world.down = {};
    assert.deepEqual([closesAt(watch), watch.record.state], [31, 'recovered'], name);
  }
});

test('without messages there is no number of them', () => {
  const watch = remote({ seat: 'removed', access: 'withheld' });
  assert.deepEqual([watch.until(2).card.fields.messages, watch.record.evidence.messages], [null, []]);
});

test('a record says which of its causes count now', () => {
  const watch = receiving({ inbox_full: true });
  watch.until(2);
  watch.world.inbox_full = false;
  assert.deepEqual([current(watch.until(3)), alert(watch.record)], [[], [null, 'clearing']]);
  watch.world.down = { polling: 'failed' };
  watch.until(13);
  assert.deepEqual([codes(watch.record), current(watch.record), alert(watch.record)], [['local.inbox_full', 'local.polling_stopped'], ['local.polling_stopped'], [13, null]]);
  watch.world.expected = false;
  assert.deepEqual([watch.until(14).state, current(watch.record)], ['tracking_changed', []]);

  const lost = remote({ messages: sent('m') });
  lost.until(30);
  lost.world.down = { presence: 'lost' };
  lost.until(61);
  lost.world.access = 'withheld';
  assert.deepEqual([codes(lost.until(62)), current(lost.record)], [[OVERDUE, 'remote.presence_unknown'], ['remote.presence_unknown']], 'lost evidence is no current cause');
});

test('one missed tick does not stop a recovery, two do', () => {
  for (const [next, state] of [[11, 'recovered'], [12, 'open']]) { // probe F
    const watch = receiving({ stopped: true });
    watch.world.stopped = false;
    watch.until(9);
    watch.awake_since = awakeSince({ awake_since: watch.awake_since, last_tick: at(9), tick_interval_s: 60 }, at(next));
    assert.equal(watch.tick(at(next)).state, state);
  }
});

test('a fault that returns while the record is clearing may alert at once', () => {
  const watch = receiving({ stopped: true }); // probe G
  watch.world.stopped = false;
  assert.deepEqual([alert(watch.until(3)), current(watch.record)], [[null, 'clearing'], []]);
  watch.world.stopped = true;
  assert.deepEqual([alert(watch.until(4)), current(watch.record), watch.ids], [[4, null], ['local.seat_stopped'], 1]);
});
