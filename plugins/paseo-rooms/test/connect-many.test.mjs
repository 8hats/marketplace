import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs, { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Bindings } from '../server/storage.mjs';
import { FakeRoom } from '../test-support/fake-room.mjs';
import { connected, files, from, killedCopy, next, openShim, people, saved } from '../test-support/moves.mjs';
import { allPoll, pluginHealthFile, runRooms, start } from '../test-support/plugin.mjs';
import { saveSeat, scratch, until } from '../test-support/storage.mjs';

// `rooms connect-many`: one JSON object per line in, one per line out. A link never comes back.

const agentOf = number => `${String(number).padStart(8, '0')}-2222-4333-8444-555555555555`;
const crowd = (count = 9, change = {}) => people({ ...Object.fromEntries(Array.from({ length: count }, (_, index) => [agentOf(index + 1), {}])), ...change });
const begin = (t, { agents = crowd(), ...options } = {}) => connected(t, { agents, ...options });
const rowOf = (room, number, change = {}) => ({ agent: agentOf(number), client_id: `c-${number}`, server_id: 's-1', link: room.invite(), ...change });
const tokenOf = link => link.split('/').at(-1);
const bindingOf = (root, agentId) => saved(root).agents[agentId]?.connections[0];
const parse = text => text.split('\n').filter(Boolean).map(line => JSON.parse(line));
/** Runs the command and checks what holds for every answer: the fields, and that no link is in it. */
async function many(root, rows) {
  const lines = rows.map(row => (typeof row === 'string' ? row : JSON.stringify(row))), { code, stdout, stderr } = await runRooms(root, ['connect-many'], `${lines.join('\n')}\n`), answers = parse(stdout);
  for (const answer of answers) {
    assert.deepEqual(Object.keys(answer), ['line', 'agent', 'client_id', 'server_id', 'result', 'code', 'reason', 'link']);
    assert.ok(['connected', 'skipped', 'refused', 'failed', 'not_begun'].includes(answer.result) && ['used', 'not_used', 'not_known'].includes(answer.link), JSON.stringify(answer));
    assert.ok(typeof answer.reason === 'string' && answer.reason, JSON.stringify(answer));
  }
  for (const token of lines.join('\n').match(/[\w-]{43}/g) ?? []) assert.ok(!(stdout + stderr).includes(token), 'a link came back');
  assert.equal(code, answers.length > 0 && answers.every(({ result }) => ['connected', 'skipped'].includes(result)) ? 0 : 1);
  return { code, answers, stderr, short: answers.map(({ result, code: what, link }) => [result, what, link].join(' ')) };
}

describe('rooms connect-many', { concurrency: 4 }, () => {
test('each row connects its agent, with its ids, name and pause', async t => {
  const { root, room } = await begin(t), rows = [rowOf(room, 1, { name: 'Robin' }), rowOf(room, 2, { wake_delay_s: 30 }), rowOf(room, 3, { agent: agentOf(3).slice(0, 8), wake_delay_s: 0 })];
  const { answers, stderr } = await many(root, [rows[0], '', '   ', ...rows.slice(1)]);
  assert.equal(stderr, '');
  assert.deepEqual(answers, [[1, rows[0]], [4, rows[1]], [5, rows[2]]].map(([line, { agent, client_id, server_id }]) => ({ line, agent, client_id, server_id, result: 'connected', code: 'ready', reason: 'It has been reopened and has its room tools.', link: 'used' })));
  for (const number of [1, 2, 3]) {
    const { client_id, server_id, wake_delay, state } = bindingOf(root, agentOf(number));
    assert.deepEqual({ client_id, server_id, wake_delay, state }, { client_id: `c-${number}`, server_id: 's-1', wake_delay: number === 2 ? 30 : undefined, state: 'active' });
  }
  assert.ok(rows.every(({ link }) => !room.unused(link)));
  assert.ok(room.requests.some(request => request.agent === 'Robin'));
  assert.ok(room.requests.some(request => request.agent === 'Paseo agent 00000002'));
});

test('an answer comes as soon as its row is done, and the rows go one after the other', async t => {
  const { root, room } = await begin(t), held = Promise.withResolvers(), rows = [1, 2, 3].map(number => rowOf(room, number));
  let exchanges = 0;
  room.onExchanged = async () => { if (++exchanges === 2) await held.promise; };
  const child = spawn(process.execPath, [path.join(root, 'runtime', 'rooms.mjs'), 'connect-many'], { env: {}, stdio: ['pipe', 'pipe', 'inherit'] });
  t.after(() => child.kill('SIGKILL'));
  let out = '';
  child.stdout.on('data', chunk => { out += chunk; });
  child.stdin.end(rows.map(row => JSON.stringify(row)).join('\n'));
  await until(() => exchanges === 2, 'the second link');
  assert.deepEqual(parse(out).map(({ line, result }) => [line, result]), [[1, 'connected']]);
  await delay(200);
  assert.ok(room.unused(rows[2].link));
  held.resolve();
  await new Promise(resolve => { child.on('close', resolve); });
  assert.deepEqual(parse(out).map(({ line, result }) => [line, result]), [[1, 'connected'], [2, 'connected'], [3, 'connected']]);
});

test('a line that breaks a rule is refused with its number and the kind of fault only, and stops no other', async t => {
  const { root, room } = await begin(t), good = rowOf(room, 1), links = [];
  const bad = (change, base = rowOf(room, 2)) => { links.push(base.link); return JSON.stringify({ ...base, ...change }); };
  const without = key => { const row = rowOf(room, 2); links.push(row.link); delete row[key]; return JSON.stringify(row); };
  const link = room.invite(), token = tokenOf(link);
  links.push(link);
  const cases = [
    ['invalid_json', `{"agent":"${agentOf(2)}","link":"${link}"`], ['invalid_json', link], ['invalid_json', `{"link": ${link}}`], ['not_an_object', `["${link}"]`], ['not_an_object', JSON.stringify(link)], ['not_an_object', 'null'], ['not_an_object', '5'],
    ['unknown_field', bad({ invite: link })], ['unknown_field', bad({ [link]: 1 })], ['unknown_field', `{"__proto__":{"agent":"x"},"link":"${link}"}`],
    ...['agent', 'client_id', 'server_id', 'link'].map(key => ['missing_field', without(key)]),
    ['invalid_agent', bad({ agent: link })], ['invalid_agent', bad({ agent: 5 })], ['invalid_agent', bad({ agent: '' })],
    ['invalid_ids', bad({ client_id: link })], ['invalid_ids', bad({ server_id: link })], ['invalid_ids', bad({ client_id: null })], ['invalid_ids', bad({ server_id: 'a'.repeat(65) })], ['invalid_ids', bad({ client_id: '-a' })],
    ['invalid_name', bad({ name: '' })], ['invalid_name', bad({ name: 'a\nb' })], ['invalid_name', bad({ name: null })], ['invalid_name', bad({ name: 'a'.repeat(129) })],
    ['invalid_link', bad({ link: token })], ['invalid_link', bad({ link: 'c-0001' })], ['invalid_link', bad({ link: '' })], ['invalid_link', bad({ link: { link } })], ['invalid_link', bad({ link: `http://room.invalid/#/agent-invite/${token}` })],
    ['invalid_delay', bad({ wake_delay_s: 301 })], ['invalid_delay', bad({ wake_delay_s: -1 })], ['invalid_delay', bad({ wake_delay_s: 1.5 })], ['invalid_delay', bad({ wake_delay_s: '30' })], ['invalid_delay', bad({ wake_delay_s: null })],
    // The bare secret of a link looks like an id. It is known, because the link stands in this line or in another.
    ['link_in_wrong_field', bad({ name: link })], ['link_in_wrong_field', bad({ name: `Robin ${token}` })], ['link_in_wrong_field', bad({ agent: tokenOf(good.link) })],
    ...['https://garden.invalid', 'garden.invalid/Agent-Instructions', 'https%3A%2F%2Fgarden.invalid'].map(name => ['link_in_wrong_field', bad({ name })]),
    ['link_in_wrong_field', bad({ client_id: tokenOf(good.link) })], ['link_in_wrong_field', bad({ server_id: tokenOf(good.link).replace(/^[_-]/, '').slice(0, 30) })],
  ];
  const { answers } = await many(root, [...cases.map(([, line]) => line), good]);
  assert.deepEqual(answers.map(({ line, code }) => [line, code]), [...cases.map(([code], index) => [index + 1, code]), [cases.length + 1, 'ready']]);
  for (const answer of answers.slice(0, -1)) assert.deepEqual([answer.agent, answer.client_id, answer.server_id, answer.result, answer.link], [null, null, null, 'refused', 'not_used']);
  assert.ok(links.every(item => room.unused(item)));
  assert.deepEqual(Object.keys(saved(root).agents).sort(), [agentOf(1), from].sort());
});

test('the secret of a link is found in every field, whatever stands around it, and is neither printed nor sent', async t => {
  const { root, room } = await begin(t), foreign = rowOf(room, 9), secret = tokenOf(foreign.link), encoded = [...secret].map((char, index) => (index % 3 ? char : `%${char.charCodeAt(0).toString(16)}`)).join('');
  const values = [`c-${secret}`, `Bot_${secret}`, `${secret.replace(/^[_-]+/, '')}x`, `a${secret}-_9`, `c.${secret}.d`, `c${secret.slice(0, 20)}`, `c-${secret.slice(-21)}_x`];
  const rows = ['agent', 'client_id', 'server_id', 'name'].flatMap(key => values.map(value => rowOf(room, 2, { [key]: value })))
    .concat([encoded, `50% ${encoded}`, `50%${encoded.replace(/%../g, hex => hex.toUpperCase())}`, encoded.replaceAll('%', '%25'), `%${secret}`].map(name => rowOf(room, 2, { name })))
    // The secret of the row's own link.
    .concat(rowOf(room, 2)).map((row, index, { length }) => (index < length - 1 ? row : { ...row, client_id: `c-${tokenOf(row.link)}` }));
  const { short, answers } = await many(root, [...rows, foreign]);
  assert.deepEqual(short, [...rows.map(() => 'refused link_in_wrong_field not_used'), 'connected ready used']);
  for (const answer of answers.slice(0, -1)) assert.deepEqual([answer.agent, answer.client_id, answer.server_id], [null, null, null]);
  assert.ok(rows.every(({ link }) => room.unused(link)));
  assert.ok(!room.requests.some(({ agent }) => agent?.includes(secret.slice(0, 20))), 'nor did the room get it as a name');
  assert.ok(!JSON.stringify(saved(root)).includes(secret));
});

test('the secrets of all lines count, also of lines that are refused, are no object or have the link elsewhere', async t => {
  const { root, room } = await begin(t), escaped = link => link.replaceAll('/', '\\/'), stray = [
    link => `{"agent":"${agentOf(2)}","link":"${link}"`, link => link, link => `{"link": ${tokenOf(link)}}`, link => `{"link":"${escaped(link)}"`, link => `{"link":"${link.replaceAll('/', '\\u002f')}"`,
    link => `["${link}"]`, link => JSON.stringify(tokenOf(link)), link => JSON.stringify({ url: link }), link => JSON.stringify({ invite: tokenOf(link) }), link => JSON.stringify({ [link]: 1 }), link => JSON.stringify({ a: [{ b: link }] }),
    link => JSON.stringify(rowOf(room, 2, { name: link })), link => JSON.stringify(rowOf(room, 2, { client_id: link })), link => JSON.stringify(rowOf(room, 2, { link: tokenOf(link) })), link => JSON.stringify(rowOf(room, 2, { link, wake_delay_s: 301 })),
    // Of two values with one name, a parser keeps the last.
    link => `{"link":"${link}","link":"${room.invite()}"}`, link => `{"link":"${room.origin}/agent-instructions#invite=${encodeURIComponent(link)}"`,
  ];
  const links = stray.map(() => room.invite()), lines = stray.map((form, index) => form(links[index])), rows = links.flatMap(link => [rowOf(room, 3, { client_id: tokenOf(link).replace(/^[_-]+/, '') }), rowOf(room, 3, { server_id: `s-${tokenOf(link)}` })]);
  const { short, answers } = await many(root, [...rows, ...lines, rowOf(room, 4)]);
  assert.deepEqual(short.slice(0, rows.length), rows.map(() => 'refused link_in_wrong_field not_used'));
  assert.ok(answers.slice(rows.length, -1).every(({ result }) => result === 'refused'));
  assert.equal(short.at(-1), 'connected ready used', 'one bad row stops no other');
  assert.ok([...links, ...rows.map(({ link }) => link)].every(link => room.unused(link)));
});

test('a line that is too long refuses the whole input, because it can hold a link that nobody sees', async t => {
  const { root, room } = await begin(t), first = rowOf(room, 1), long = rowOf(room, 2, { name: 'a'.repeat(17000) }), last = rowOf(room, 3, { client_id: `c-${tokenOf(long.link)}`.slice(0, 64) });
  for (const rows of [[first, long, last], [first, '', long], [long], [first, last, ' '.repeat(16385)]]) {
    const { code, answers, stderr } = await many(root, rows);
    assert.deepEqual([code, answers], [1, []]);
    assert.match(stderr, new RegExp(`^line_too_long: Line ${rows.findIndex(row => row === long || row.length > 16384) + 1} has more than 16384 bytes\\. Nothing was done, and no link was used\\.`));
  }
  assert.ok([first, long, last].every(({ link }) => room.unused(link)));
  assert.deepEqual(Object.keys(saved(root).agents), [from]);
  // The longest that is allowed.
  const row = rowOf(room, 1), padded = JSON.stringify(row).padEnd(16384);
  assert.deepEqual((await many(root, [padded])).short, ['connected ready used']);
});

test('a link in the form for agents gives its secret as the connector reads it, also beside a "%" that stands alone', async t => {
  const { root, room } = await begin(t), form = (link, rest = '', key = 'invite') => `${room.origin}/agent-instructions#${key}=${encodeURIComponent(link)}${rest}`;
  const everyChar = text => [...text].map(char => `%${char.charCodeAt(0).toString(16)}`).join('');
  const forms = [link => form(link), link => form(link, '&name=50%'), link => form(link, '&name=%zz%4'), link => `${room.origin}/agent-instructions#name=5%&invite=${everyChar(link)}`,
    link => form(tokenOf(link), '&name=50%', 'token'), link => `${room.origin}/agent-instructions#name=%&%74oken=${everyChar(tokenOf(link))}`];
  const links = forms.map(() => room.invite()), rows = forms.map((make, index) => rowOf(room, index + 1, { link: make(links[index]) }));
  const wrong = forms.map((make, index) => rowOf(room, 9, { client_id: `c-${tokenOf(links[index])}` })), again = links.map(link => rowOf(room, 9, { link: form(link, '&name=60%') }));
  const { short } = await many(root, [...wrong, ...rows, ...again]);
  assert.deepEqual(short, [...wrong.map(() => 'refused link_in_wrong_field not_used'), ...rows.map(() => 'connected ready used'), ...again.map(() => 'refused link_repeated not_used')]);
});

test('long ids and names without a secret are accepted, also if a broken line has the same id', async t => {
  const { root, room } = await begin(t), long = 'c0'.repeat(32), id = 'x'.repeat(43), rows = [rowOf(room, 1, { client_id: long, server_id: id, name: `100% ${'n'.repeat(60)}` }), rowOf(room, 2, { client_id: long, server_id: long })];
  const lines = [`{"agent":"${agentOf(3)}","client_id":"${long}","server_id" : "${id}","link":"${room.invite()}"`, `{'client_id': '${long}', 'link': '${room.invite()}'}`, ...rows.map(row => JSON.stringify(row))];
  // Not with `many`: it takes every long run of letters for a link.
  const answers = parse((await runRooms(root, ['connect-many'], lines.join('\n'))).stdout);
  assert.deepEqual(answers.map(({ code }) => code), ['invalid_json', 'invalid_json', 'ready', 'ready']);
  assert.deepEqual([answers[2].client_id, answers[2].server_id, answers[3].server_id], [long, id, long]);
});

test('the name and the host in a link, and a long text in an unknown field, are no secret', async t => {
  const { root, room } = await begin(t), name = 'customer-support-department-europe-west-001', host = 'agents-coworking-production-eu-central-0001', note = 'organization-billing-environment-production-01';
  const named = key => `${room.origin}/agent-instructions#${key === 'token' ? `token=${tokenOf(room.invite())}` : `invite=${encodeURIComponent(room.invite())}`}&name=${name}`;
  const rows = [rowOf(room, 1, { link: named('invite'), name }), rowOf(room, 2, { client_id: 'customer-support-department-02' }), rowOf(room, 3, { link: named('token'), client_id: name }), rowOf(room, 4, { note }), rowOf(room, 5, { client_id: 'organization-billing-env', server_id: note }),
    rowOf(room, 6, { server_id: host.slice(0, 30), link: `https://${host}.example.com/#/agent-invite/${tokenOf(room.invite())}` }), rowOf(room, 7, { [note]: 'x', a: [{ b: note, name }] }), rowOf(room, 8, { server_id: host })];
  // Not with `many`: it takes every long run of letters for a link.
  const { stdout } = await runRooms(root, ['connect-many'], rows.map(row => JSON.stringify(row)).join('\n'));
  assert.deepEqual(parse(stdout).map(({ code }) => code), ['ready', 'ready', 'ready', 'unknown_field', 'ready', 'other_server', 'unknown_field', 'ready']);
  assert.ok(room.requests.some(({ agent }) => agent === name));
});

test('a text as long as a secret counts in an unknown field, and any longer one in a link that is not accepted', async t => {
  const { root, room } = await begin(t), own = () => tokenOf(room.invite()), stray = [
    token => ({ note: token }), token => ({ note: `see ${token}.` }), token => ({ note: `%2f${token}` }), token => ({ [token]: 'x' }), token => ({ a: [[token]] }), token => ({ a: { [token]: { b: 1 } } }),
    // None of these is a link that the connector takes, so nobody knows where its secret is.
    ...[token => `${room.origin}/agent-instructions#invite=c-${token}`, token => `${room.origin}/agent-instructions#token=${own()}&x=c-${token}`, token => `${room.origin}/agent-instructions#token=${own()}&name=a&name=c-${token}`,
      token => `${room.origin}/?x=c-${token}#/agent-invite/${own()}`, token => `${room.origin}/c-${token}#/agent-invite/${own()}`, token => `https://c-${token}@${new URL(room.origin).host}/#/agent-invite/${own()}`, token => `http://room.invalid/agent-instructions#token=${own()}&name=c-${token}`,
      token => `c-${token}`, token => ({ a: `c-${token}` }), token => [`c-${token}`]].map(link => token => ({ link: link(token) })),
  ];
  const tokens = stray.map(own), lines = stray.map((form, index) => JSON.stringify({ ...rowOf(room, 2), ...form(tokens[index]) }));
  // Of two values with one name, a parser keeps the last.
  tokens.push(own(), own());
  lines.push(`{"note":"${tokens.at(-2)}","note":""}`, `{"link":"c-${tokens.at(-1)}","link":"${room.invite()}"}`);
  const rows = tokens.map(token => rowOf(room, 3, { client_id: `s.${token}` })), { short, answers } = await many(root, [...rows, ...lines]);
  assert.deepEqual(short.slice(0, rows.length), rows.map(() => 'refused link_in_wrong_field not_used'));
  assert.ok(answers.slice(rows.length).every(({ result }) => result === 'refused'));
});

test('a secret in a name is found however often its characters were encoded', async t => {
  const { root, room } = await begin(t), foreign = rowOf(room, 9), secret = tokenOf(foreign.link), hex = char => char.charCodeAt(0).toString(16), all = text => [...text].map(char => `%${hex(char)}`).join('');
  // Two characters are encoded, so that no 20 stand together: "A" as "%25%34%31", then once more, and as "%%341" and so on.
  const hidden = encode => `${secret.slice(0, 14)}${encode(secret[14])}${secret.slice(15, 29)}${encode(secret[29])}${secret.slice(30)}`;
  const digits = (char, times) => { let text = `%${hex(char)}`; for (; times > 0; times--) text = `%${all(text[1])}${text.slice(2)}`; return text; };
  const values = [hidden(char => `%25${all(hex(char))}`), hidden(char => all(all(char))), hidden(char => all(all(all(char)))).slice(0, 128), ...[1, 2, 5, 20].map(times => hidden(char => digits(char, times)))];
  assert.ok(values.every(value => value.length <= 128 && !value.includes(secret.slice(15, 30))));
  const rows = values.map(name => rowOf(room, 2, { name })), { short } = await many(root, [...rows, foreign]);
  assert.deepEqual(short, [...rows.map(() => 'refused link_in_wrong_field not_used'), 'connected ready used']);
});

test('two agents with the same client_id are both connected', async t => {
  const { root, room } = await begin(t), rows = [rowOf(room, 1, { client_id: 'c-0001' }), rowOf(room, 2, { client_id: 'c-0001' }), rowOf(room, 3, { client_id: 'c-0001', server_id: 's-2' })];
  assert.deepEqual((await many(root, rows)).short, rows.map(() => 'connected ready used'));
  assert.deepEqual([1, 2, 3].map(number => bindingOf(root, agentOf(number)).client_id), rows.map(() => 'c-0001'));
});

test('bytes that are no UTF-8 are a fault of their line only', async t => {
  const { root, room } = await begin(t), line = Buffer.from(`${JSON.stringify(rowOf(room, 1, { name: 'R?bin' }))}\r\n`);
  line[line.indexOf('?')] = 0xff;
  const { stdout } = await runRooms(root, ['connect-many'], Buffer.concat([line, Buffer.from(JSON.stringify(rowOf(room, 2)))]));
  assert.deepEqual(parse(stdout).map(({ code }) => code), ['invalid_json', 'ready']);
});

test('the same input again skips every row and uses no link', async t => {
  const { root, room, paseo } = await begin(t), again = rows => rows.map(row => ({ ...row, link: room.invite() }));
  const rows = [rowOf(room, 1, { name: 'Robin' }), rowOf(room, 2, { wake_delay_s: 30 }), rowOf(room, 3, { agent: agentOf(3).slice(0, 8) })];
  assert.equal((await many(root, rows)).code, 0);
  const before = saved(root);
  for (const list of [rows, again(rows)]) assert.deepEqual((await many(root, list)).short, Array(3).fill('skipped already_connected not_used'));
  // Closed by now, and unknown to a plugin that has just started: a complete id needs no Paseo.
  paseo.agent(agentOf(1)).capabilities = { supportsMcpServers: false };
  const later = again(rows.slice(0, 2));
  assert.equal((await many(root, later)).code, 0);
  assert.ok(later.every(({ link }) => room.unused(link)));
  assert.deepEqual(saved(root), before);
});

test('if only the name or the pause differs, the row is skipped and the answer says that the pause differs', async t => {
  const { root, room } = await begin(t), first = rowOf(room, 1, { name: 'Robin', wake_delay_s: 30 });
  await many(root, [first]);
  const before = saved(root), other = change => ({ ...first, link: room.invite(), ...change }), rows = [other({ name: 'Kim' }), other({ wake_delay_s: 5 }), other({ wake_delay_s: undefined })];
  const { short, answers } = await many(root, rows);
  assert.deepEqual(short, ['skipped already_connected not_used', 'skipped already_connected_other_delay not_used', 'skipped already_connected_other_delay not_used']);
  assert.match(answers[1].reason, /it is 30 s, and this row says 5 s/);
  assert.match(answers[2].reason, /it is 30 s, and this row says 0 s/);
  assert.deepEqual(saved(root), before);
  assert.ok(rows.every(({ link }) => room.unused(link)));
});

test('an agent with another connection is refused before the link is used, with what to do', async t => {
  const { root, room, plugin } = await begin(t);
  await many(root, [1, 2, 3, 4, 5, 6, 7].map(number => rowOf(room, number)));
  await plugin.cleanup();
  const bindings = new Bindings(root), set = (number, change) => bindings.update(agentOf(number), bindings.connections(agentOf(number))[0].connection_id, change);
  set(2, { state: 'paused', reason: 'agent_archived' });
  set(3, { state: 'paused', reason: 'agent_deleted' });
  set(4, { state: 'paused', reason: 'moving', move: { id: '11111111-1111-4111-8111-111111111111', to: agentOf(9) } });
  set(5, { state: 'paused', reason: 'disconnecting' });
  const lease = files(path.join(root, 'seats')).find(file => file.endsWith(`${bindings.connections(agentOf(5))[0].connection_id}.json`));
  writeFileSync(`${lease}.lease`, JSON.stringify({ pid: process.ppid, nonce: 'x' }), { mode: 0o600 });
  room.onMove = () => new Promise(() => {});
  const { plugin: second, paseo } = await next(t, root, room, { agents: crowd(9, { [agentOf(2)]: { status: 'closed', archivedAt: new Date().toISOString() } }) });
  await allPoll(room, ['Paseo agent 00000006', 'Paseo agent 00000007']);
  await paseo.open(agentOf(6));
  await (await openShim(t, paseo, agentOf(6))).call('disconnect_from_room');
  await until(async () => (await runRooms(root, ['status', agentOf(6)])).stdout.includes('the agent left the room'), 'the agent to leave');
  room.revoke('Paseo agent 00000007');
  await until(async () => (await runRooms(root, ['status', agentOf(7)])).stdout.includes('not connected ('), 'the end of the connection');
  const before = saved(root), rows = [
    rowOf(room, 1, { client_id: 'another' }), rowOf(room, 1, { server_id: 'another' }), rowOf(room, 0, { agent: from }),
    ...[2, 3, 4, 5, 6, 7].map(number => rowOf(room, number)),
    // The one that the moved connection is on its way to.
    rowOf(room, 9)];
  const { short, answers } = await many(root, rows);
  assert.deepEqual(short, ['connected_with_other_ids', 'connected_with_other_ids', 'connected_without_ids', 'agent_archived', 'agent_deleted', 'move_in_progress', 'disconnect_in_progress', 'left_by_agent', 'connection_stopped', 'move_in_progress'].map(code => `refused ${code} not_used`));
  for (const { reason } of answers.slice(0, 9)) assert.match(reason, /run "rooms|with "rooms label"|Open the agent again|"rooms status" shows/);
  assert.ok(rows.every(({ link }) => room.unused(link)), 'no link was used');
  assert.deepEqual(saved(root), before);
  await second.cleanup();
});

test('the same agent twice meets the state after its first row, and the same link twice is refused', async t => {
  const { root, room } = await begin(t), first = rowOf(room, 1), repeated = rowOf(room, 2, { link: first.link });
  const otherForm = rowOf(room, 3, { link: `${room.origin}/agent-instructions#token=${tokenOf(first.link)}` });
  const rows = [first, rowOf(room, 1), rowOf(room, 1, { client_id: 'other' }), repeated, otherForm, rowOf(room, 4)], { short, answers } = await many(root, rows);
  assert.deepEqual(short, ['connected ready used', 'skipped already_connected not_used', 'refused connected_with_other_ids not_used', 'refused link_repeated not_used', 'refused link_repeated not_used', 'connected ready used']);
  assert.equal(answers[3].agent, agentOf(2));
  assert.ok(room.unused(rows[1].link) && room.unused(rows[2].link));
  // Also when the first row did not use it.
  const link = room.invite();
  assert.deepEqual((await many(root, [rowOf(room, 1, { link }), rowOf(room, 5, { link })])).short, ['skipped already_connected not_used', 'refused link_repeated not_used']);
  assert.ok(room.unused(link));
});

test('what can be checked without the link is checked before it is used', async t => {
  const closed = { status: 'closed', capabilities: { supportsMcpServers: false } };
  const { root, room, plugin } = await begin(t, { agents: crowd(3, { [agentOf(1)]: { status: 'closed', archivedAt: new Date().toISOString() }, [agentOf(2)]: closed }) });
  const rows = [rowOf(room, 1), rowOf(room, 2), rowOf(room, 77), rowOf(room, 3, { link: `https://elsewhere.invalid/#/agent-invite/${'a'.repeat(43)}` }), rowOf(room, 3, { link: `${room.origin}/nothing` })];
  assert.deepEqual((await many(root, rows)).short, ['refused agent_archived not_used', 'refused tools_not_supported not_used', 'refused agent_not_found not_used', 'refused other_server not_used', 'refused invalid_invitation not_used']);
  chmodSync(root, 0o500);
  const locked = rowOf(room, 3);
  try { assert.match((await many(root, [locked])).short[0], /^refused EACCES not_used$/); } finally { chmodSync(root, 0o700); }
  await plugin.cleanup();
  start(t, root, room);
  const early = rowOf(room, 3);
  await until(async () => (await runRooms(root, ['status'])).code === 0, 'the start');
  assert.deepEqual((await many(root, [early])).short, ['refused paseo_not_ready not_used']);
  assert.ok([...rows.slice(0, 3), locked, early].every(({ link }) => room.unused(link)));
});

test('the pause before a wake is saved together with the connection', async t => {
  const { root, room, paseo } = await begin(t);
  let at = null;
  paseo.onSend = async ({ agent }) => { if (agent === agentOf(1)) at ??= Date.now(); };
  const { answers } = await many(root, [rowOf(room, 1, { wake_delay_s: 2 })]);
  const connectedAt = Date.now();
  room.post('postMessage', 'The tulips are here');
  assert.equal(answers[0].result, 'connected');
  await until(() => at, 'the wake');
  assert.ok(at - connectedAt >= 1900, `after ${at - connectedAt} ms`);
  // In one write: the storage never held the connection without the pause.
  const seen = [];
  const { promise, resolve } = Promise.withResolvers();
  void (async () => { for (let isDone = false; !isDone;) { const item = bindingOf(root, agentOf(2)); if (item) { seen.push(item.wake_delay); isDone = seen.length > 5; } await new Promise(setImmediate); } resolve(); })();
  await many(root, [rowOf(room, 2, { wake_delay_s: 300 })]);
  await promise;
  assert.deepEqual(new Set(seen), new Set([300]));
});

test('if the link fails, the answer says what became of it', async t => {
  const { root, room } = await begin(t), spent = room.invite();
  const link = room.invite();
  assert.equal((await runRooms(root, ['connect', agentOf(1)], spent)).code, 0);
  let count = 0;
  room.onExchanged = async () => { if (++count === 1) throw new TypeError('fetch failed'); if (count === 2) chmodSync(root, 0o500); };
  const rows = [rowOf(room, 2, { link: spent }), rowOf(room, 3), rowOf(room, 4, { link })];
  let answer;
  try { answer = await many(root, rows); } finally { chmodSync(root, 0o700); }
  assert.deepEqual(answer.short, ['failed invalid_invitation not_known', 'failed link_maybe_used not_known', 'failed connection_not_saved used']);
  assert.ok(!room.unused(link));
  assert.deepEqual(Object.keys(saved(root).agents).sort(), [agentOf(1), from].sort());
});

test('if the plugin goes away, the row in flight is not known and the others are not begun; a repeat is safe', async t => {
  const { root, room, plugin } = await begin(t, { stopMs: 20 }), rows = [1, 2, 3, 4].map(number => rowOf(room, number));
  let exchanges = 0;
  const reached = Promise.withResolvers();
  room.onExchanged = async () => { if (++exchanges === 2) { reached.resolve(); await new Promise(() => {}); } };
  const answer = many(root, rows);
  await reached.promise;
  const copy = killedCopy(t, root);
  void plugin.cleanup();
  const { short, answers } = await answer;
  assert.deepEqual(short, ['connected ready used', 'failed no_answer not_known', 'not_begun plugin_not_running not_used', 'not_begun plugin_not_running not_used']);
  assert.equal(answers[2].agent, agentOf(3));
  assert.ok(room.unused(rows[2].link) && room.unused(rows[3].link));
  room.onExchanged = async () => {};
  await next(t, copy, room, { agents: crowd() });
  assert.deepEqual((await many(copy, rows)).short, ['skipped already_connected not_used', 'failed invalid_invitation not_known', 'connected ready used', 'connected ready used']);
  assert.deepEqual((await many(copy, [rows[0], rowOf(room, 2), rows[2], rows[3]])).code, 0);
});

test('without a plugin no row is begun', async t => {
  const { root, room, plugin } = await begin(t), rows = [rowOf(room, 1), rowOf(room, 2)];
  await plugin.cleanup();
  const { short } = await many(root, [rows[0], 'no JSON', rows[1]]);
  assert.deepEqual(short, ['not_begun plugin_not_running not_used', 'refused invalid_json not_used', 'not_begun plugin_not_running not_used']);
  assert.ok(rows.every(({ link }) => room.unused(link)));
});

test('a thousand rows are accepted, more than two thousand are refused before the first', async t => {
  const { root, room } = await begin(t), link = `${room.origin}/#/agent-invite/`, secret = index => String(index).padStart(43, 'x');
  await many(root, [rowOf(room, 1)]);
  const rows = Array.from({ length: 1000 }, (_, index) => JSON.stringify(rowOf(room, 1, { link: link + secret(index) }))).join('\n');
  const done = await runRooms(root, ['connect-many'], rows);
  assert.equal(done.code, 0, done.stderr);
  assert.equal(parse(done.stdout).length, 1000);
  assert.deepEqual(new Set(parse(done.stdout).map(({ code }) => code)), new Set(['already_connected']));
  const first = rowOf(room, 2), over = await runRooms(root, ['connect-many'], `${JSON.stringify(first)}\n${'{}\n'.repeat(2000)}`);
  assert.deepEqual([over.code, over.stdout], [1, '']);
  assert.match(over.stderr, /^too_many_rows: .*no link was used/);
  assert.ok(room.unused(first.link));
});

test('an empty input, an argument and an unreadable input are refused in words', async t => {
  const { root, room } = await begin(t), link = room.invite();
  for (const input of ['', '\n \n']) { const { code, stdout, stderr } = await runRooms(root, ['connect-many'], input); assert.deepEqual([code, stdout, stderr], [1, '', 'No rows were given on standard input.\n']); }
  for (const args of [[link], [`--link=${link}`], ['--name', link], [from, link]]) {
    const { code, stdout, stderr } = await runRooms(root, ['connect-many', ...args]);
    assert.deepEqual([code, stdout], [1, '']);
    assert.match(stderr, /^Usage:/);
    assert.ok(!stderr.includes(tokenOf(link)));
  }
});

test('an error that nobody expected is told without its text', async t => {
  const { root, room, plugin } = await begin(t), link = room.invite(), file = path.join(root, 'runtime', 'owner.json'), owner = JSON.parse(readFileSync(file, 'utf8'));
  await plugin.cleanup();
  writeFileSync(file, JSON.stringify({ ...owner, socket: -1 }));
  const { code, stdout, stderr } = await runRooms(root, ['connect-many'], JSON.stringify(rowOf(room, 1, { link })));
  assert.deepEqual([code, stdout], [1, '']);
  assert.match(stderr, /^An unexpected error ended this command\. [^\n]+\n$/);
});

test('when nobody reads the answers any more, no further link is used', async t => {
  const { root, room } = await begin(t), rows = [1, 2, 3, 4].map(number => rowOf(room, number)), reached = Promise.withResolvers(), held = Promise.withResolvers();
  room.onExchanged = async () => { reached.resolve(); await held.promise; };
  const child = spawn(process.execPath, [path.join(root, 'runtime', 'rooms.mjs'), 'connect-many'], { env: {} });
  t.after(() => child.kill('SIGKILL'));
  let errors = '';
  child.stderr.on('data', chunk => { errors += chunk; });
  child.stdin.end(rows.map(row => JSON.stringify(row)).join('\n'));
  await reached.promise;
  child.stdout.destroy();
  await delay(50);
  held.resolve();
  const code = await new Promise(resolve => { child.on('close', resolve); });
  assert.equal(code, 1);
  assert.ok(rows.every(({ link }) => !errors.includes(tokenOf(link))), errors);
  assert.ok(room.unused(rows[2].link) && room.unused(rows[3].link));
});

test('no link is in the log, the health file or any file, whatever happened to its row', async t => {
  const { root, room, plugin, paseo } = await begin(t), link = room.invite();
  room.onExchanged = async () => { if (room.requests.length % 2) throw new TypeError(`fetch failed ${link}`); };
  const rows = [rowOf(room, 1), rowOf(room, 2), rowOf(room, 3), rowOf(room, 77), rowOf(room, 4, { name: link }), rowOf(room, 5, { client_id: link }), { [link]: link }, link, rowOf(room, 6, { link })];
  await many(root, rows);
  await paseo.endTurn(agentOf(1));
  const secrets = rows.flatMap(row => (row.agent ? [tokenOf(row.link)] : [])).concat(tokenOf(link));
  const holds = text => secrets.filter(secret => text.includes(secret));
  assert.deepEqual(holds(plugin.lines.join('\n')), []);
  assert.deepEqual(holds(readFileSync(pluginHealthFile(root), 'utf8')), []);
  assert.deepEqual(holds(JSON.stringify(await plugin.calls.read({ agent: agentOf(1) }))), []);
  assert.deepEqual(files(path.dirname(root)).filter(file => holds(readFileSync(file, 'utf8')).length > 0), []);
});

test('an agent that got a connection while the row was on its way is compared, not connected twice', async t => {
  const { root, room } = await begin(t), held = Promise.withResolvers(), reached = Promise.withResolvers(), rows = [rowOf(room, 1), rowOf(room, 1)];
  room.onExchanged = async () => { reached.resolve(); await held.promise; };
  const one = many(root, [rows[0]]);
  await reached.promise;
  const two = many(root, [rows[1]]);
  await delay(300);
  held.resolve();
  assert.deepEqual([(await one).short, (await two).short], [['connected ready used'], ['skipped already_connected not_used']]);
  assert.ok(room.unused(rows[1].link));
});
});

// It changes a function of Node for the whole process, so it runs after the others.
test('while the room tools cannot start, no link is used', async t => {
  const root = scratch(t, true), room = new FakeRoom({ origin: 'https://app.agentscoworking.com' });
  await saveSeat({ root, room, agentId: from });
  await next(t, root, room, { cabinet: true, agents: crowd() });
  const row = rowOf(room, 1), original = fs.lstatSync, nodes = new Set([process.execPath, '/usr/bin/node', '/usr/local/bin/node']);
  const stat = t.mock.method(fs, 'lstatSync', (file, how) => (nodes.has(file) ? undefined : original(file, how)));
  const { short } = await many(root, [row]);
  stat.mock.restore();
  assert.match(short[0], /^refused (node_not_found|unsafe_runtime) not_used$/);
  assert.ok(room.unused(row.link));
  assert.equal((await many(root, [row])).code, 0);
});
