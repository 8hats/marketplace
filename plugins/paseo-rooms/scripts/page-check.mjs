// Shows the page "Room requests" in a real, headless Firefox, in a sandbox like that of Paseo, with an invented room and
// the real plugin behind it. It looks at it in four widths, light and dark, and presses its buttons. Usage:
//   node scripts/page-check.mjs [folder for pictures]
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { partsOf, viewOf } from '../client/view.mjs';
import { talk } from '../test-support/example-talk.mjs';
import { fakeAuthor } from '../test-support/fake-room.mjs';
import { Firefox } from '../test-support/firefox.mjs';
import { agents, openRequest, withPaseo } from '../test-support/plugin.mjs';
import { ShimClient } from '../test-support/shim.mjs';
import { readRecord, stopBeforeRemoval, until } from '../test-support/storage.mjs';

const pictures = process.argv[2] && path.resolve(process.argv[2]), [a] = agents, step = text => console.log(`ok  ${text}`);
if (pictures) mkdirSync(pictures, { recursive: true });
const cleanups = [], t = { after: stop => cleanups.push(stop) };
let firefox;

/** Runs in the page: every visible text whose contrast to what lies behind it is below 4.5 (WCAG AA). */
function tooFaint() {
  const parse = colour => { const [r, g, b, a = 1] = colour.match(/[\d.]+/g).map(Number); return [r, g, b, a]; };
  const over = ([r, g, b, a], [r2, g2, b2]) => [r * a + r2 * (1 - a), g * a + g2 * (1 - a), b * a + b2 * (1 - a), 1];
  const light = colour => { const [r, g, b] = colour.slice(0, 3).map(value => { const part = value / 255; return part <= 0.04045 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
  const found = {};
  for (const element of document.querySelectorAll('body *')) {
    const own = [...element.childNodes].filter(node => node.nodeType === 3 && node.data.trim()).map(node => node.data.trim()).join(' ');
    if (!own || ['STYLE', 'SCRIPT', 'OPTION'].includes(element.tagName) || !element.checkVisibility({ visibilityProperty: true })) continue;
    const chain = []; let fade = 1;
    for (let item = element; item; item = item.parentElement) { const style = getComputedStyle(item); chain.unshift(parse(style.backgroundColor)); if (!item.disabled) fade *= Number(style.opacity); }
    const behind = chain.reduce((below, colour) => over(colour, below), [255, 255, 255, 1]), colour = parse(getComputedStyle(element).color);
    const [one, other] = [light(over([colour[0], colour[1], colour[2], colour[3] * fade], behind)), light(behind)].sort((x, y) => y - x);
    const ratio = (one + 0.05) / (other + 0.05);
    if (ratio < 4.5) found[`${element.className || element.tagName}: ${own.slice(0, 40)}`] = Number(ratio.toFixed(2));
  }
  return found;
}

try {
  const { root, room, ids: connections, plugin, paseo } = await withPaseo(t);
  const { mcpServers } = await plugin.hooks['agent.open.before']({ request: openRequest(a) }, { paseo: paseo.api }), shim = new ShimClient(mcpServers['paseo-rooms']);
  stopBeforeRemoval(t, () => shim.close());
  await shim.open();
  const me = fakeAuthor(readRecord(root, a, connections[a]).agent_id, a), start = Date.now();
  const post = (author, text, { minutes, reply }) => room.post('postMessage', text, { at: new Date(start - minutes * 60000).toISOString(), senders: { author, ...(reply && { reply_to: { kind: 'message', id: reply } }) } });
  const ids = await talk({
    theirs: (text, more) => post(fakeAuthor(more.name, more.name, { kind: 'human' }), text, more), ours: (text, more) => post(me, text, more),
    record: async args => { const answer = await shim.call('room_requests_record', args); assert.equal(answer.status, 'recorded', JSON.stringify(answer)); },
    mark: async (row, state, name) => assert.equal((await plugin.calls.mark({ agent: a, row, state, name })).error, null),
  });
  await paseo.startTurn(a);
  await until(() => readRecord(root, a, connections[a]).staged.length > 0, 'the messages');
  // The file of the connection shows the messages a moment before the plugin can give them, so one call may come too early.
  await until(async () => {
    await shim.call('ac_messages');
    const { list } = await plugin.calls.read({ agent: a });
    return [ids.roof, ids.hostile].every(id => list.rows.some(row => row.message === id && row.group === 'unsorted'));
  }, 'the notes of the handed-over messages', 15000);

  firefox = await Firefox.start();
  const html = readFileSync(new URL('../client/page.html.txt', import.meta.url), 'utf8');
  const policy = `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'"><meta name="viewport" content="width=device-width, initial-scale=1">`;
  await firefox.open('data:text/html,<!doctype html><title>frame</title><style>html,body,iframe{margin:0;border:0;width:100%25;height:100%25;display:block}body{overflow:hidden}</style><iframe sandbox="allow-scripts"></iframe>');
  await firefox.run(`(() => { window.said = []; addEventListener('message', event => said.push(event.data)); document.querySelector('iframe').srcdoc = ${JSON.stringify(policy + html)}; })()`);
  await until(async () => (await firefox.run('said')).some(message => message.type === 'ready'), 'the page', 15000);
  const [{ context: page }] = await firefox.frames();
  const ask = expression => firefox.run(expression, page), send = message => firefox.run(`document.querySelector('iframe').contentWindow.postMessage(${JSON.stringify(message)}, '*')`);
  let dark = false, seen = null;
  const refresh = async (change = answer => answer, more = {}) => { seen = change(await plugin.calls.read({ agent: a })); for (const part of partsOf(viewOf(seen, { dark, ...more }))) await send(part); await delay(150); };
  /** What screen.tsx does with a press. */
  const press = async (selector, error) => {
    const before = (await firefox.run('said')).length;
    await firefox.click(selector, page);
    await until(async () => (await firefox.run('said')).length > before, `the press of ${selector}`);
    const { type, ...input } = (await firefox.run('said')).at(-1);
    assert.deepEqual([type, input.agent], ['mark', a]);
    const answer = error ? { error: { message: error } } : await plugin.calls.mark(input);
    await refresh();
    await send({ type: 'marked', agent: a, row: input.row, error: answer.error?.message ?? null });
    return input;
  };
  const counts = () => ask(`Object.fromEntries([...document.querySelectorAll('.group')].map(group => [group.getAttribute('aria-label'), group.querySelectorAll('.msg-card').length + '=' + group.querySelector('.group-count').textContent]))`);
  const card = id => `[data-row="${id}"]`;

  const expectedCounts = { 'Waiting for us': '3=3', 'Waiting for them': '3=3', 'Keep in mind': '1=1', 'Replied, not noted as the answer': '2=2', 'Messages not sorted yet': '3=3', 'Answered or closed': '6=6' };
  const unknownCounts = { 'Waiting for us': '0=?', 'Waiting for them': '0=?', 'Keep in mind': '0=?', 'Replied, not noted as the answer': '0=?', 'Messages not sorted yet': '0=?', 'Answered or closed': '0=?' };

  await refresh();
  assert.deepEqual(await counts(), expectedCounts);
  assert.equal(await ask(`document.getElementById('unsorted-bar').hidden`), false);
  assert.equal(await ask(`document.getElementById('unsorted-badge').textContent`), 'Not sorted yet');
  assert.match(await ask(`document.getElementById('unsorted-text').textContent`), /^2 messages from the other side are not sorted yet, the oldest from \d+ [A-Z][a-z]{2}(?: \d{4})?\. There may be more requests in them\.$/);
  assert.equal(await ask(`document.querySelector('.group-replied .group-note').textContent`), 'not counted as waiting');
  assert.equal(await ask(`document.querySelector('.group-unsorted .group-note').textContent`), '2 from them · 1 from us');
  assert.deepEqual(await ask(`[...document.querySelectorAll('.group-folded')].map(group => [group.getAttribute('aria-label'), group.open])`), [
    ['Replied, not noted as the answer', false], ['Messages not sorted yet', false], ['Answered or closed', false],
  ]);
  await firefox.click('#unsorted-show', page);
  await delay(150);
  assert.equal(await ask(`document.querySelector('.group-unsorted').open`), true);
  assert.ok(await ask(`(() => { const box = document.querySelector('.group-unsorted').getBoundingClientRect(); return box.bottom > 0 && box.top < innerHeight; })()`), 'Show them brings Messages not sorted yet into sight');
  assert.equal(await ask(`getComputedStyle(document.querySelector('.group-unsorted .msg-card')).borderTopStyle`), 'dashed');
  await ask(`document.querySelector('.group-unsorted').open = false`);
  await ask(`scrollTo(0, 0)`);
  step('every row stands in its group, the counts and notes are right, and Show them opens Messages not sorted yet');

  assert.equal(await ask(`document.querySelectorAll('img, script[src], link, iframe').length`), 0);
  await ask(`document.getElementById('expand-all').click()`);
  await delay(300);
  const texts = await ask(`Object.fromEntries([...document.querySelectorAll('.msg-card')].map(card => [card.dataset.row, card.querySelector('.original-text').textContent]))`);
  for (const row of seen.list.rows) assert.equal(texts[row.id], seen.list.messages[row.message].text, row.id);
  assert.equal(Object.keys(texts).length, 18);
  const quotes = await ask(`Object.fromEntries([...document.querySelectorAll('.req-hl')].map(mark => [mark.closest('[data-row]').dataset.row, mark.textContent]))`);
  assert.equal(quotes[`${ids.pump}/2`], 'Which of the two pumps do you want to keep?');
  assert.ok(!(await ask(`document.title`)).includes('owned') && !(await ask(`document.querySelectorAll('img').length`)));
  step('every original is word for word, HTML in a message stays text, and the words of a request are marked');

  /** Nothing sideways, no button over a text, every text readable, one line or a clean wrap, one place for the buttons. */
  const checkLayout = async (theme, width, isOpen) => {
    const { wide, heights, cut } = await ask(`({ wide: document.documentElement.scrollWidth - document.documentElement.clientWidth, heights: [...document.querySelectorAll('.msg-summary')].map(item => item.offsetHeight),
      cut: [...document.querySelectorAll('.row-action')].filter(action => { const one = action.getBoundingClientRect(), all = [...action.parentElement.querySelectorAll('.msg-summary > *')].map(item => item.getBoundingClientRect()); return all.some(box => box.width > 0 && box.right > one.left && box.left < one.right && box.bottom > one.top && box.top < one.bottom); }).length })`);
    assert.ok(wide <= 0, `${theme} ${width}: ${wide} px too wide, originals ${isOpen ? 'open' : 'folded'}`);
    assert.equal(cut, 0, `${theme} ${width}: a button covers something`);
    assert.deepEqual(await ask(`(${tooFaint})()`), {}, `${theme} ${width}: texts that are hard to read`);
    if (width >= 960) assert.ok(Math.max(...heights) <= 44, `${theme} ${width}: a row of ${Math.max(...heights)} px`);
    // On a phone the first line holds who, when, how old and which part; the text and the step get lines of their own.
    else assert.deepEqual(await ask(`[...document.querySelectorAll('.group[open], section.group')].flatMap(group => [...group.querySelectorAll('.msg-summary')]).filter(item => { const box = name => item.querySelector(name)?.getBoundingClientRect(), middle = one => (one.top + one.bottom) / 2, line = middle(box('.row-time')), text = box('.line-text'); return ['.arrow', '.sender', '.row-age', '.part-tag'].some(name => box(name) && Math.abs(middle(box(name)) - line) > 6) || text.top < line + 6 || (box('.steps-inline') && box('.steps-inline').top < text.bottom); }).map(item => item.closest('[data-row]').dataset.row)`), [], `${theme} ${width}: rows that do not wrap cleanly`);
    // One place for the buttons: at the folded row, or in the bar of the opened one.
    assert.deepEqual(await ask(`[...document.querySelectorAll('.msg-card')].filter(card => { const shown = name => [...card.querySelectorAll(name)].filter(button => button.checkVisibility()).length; return card.querySelector('details').open ? shown('.close-btn') > 0 || shown('.orig-close-bar .inner-close-btn') < 1 : shown('.inner-close-btn') > 0; }).map(card => card.dataset.row)`), [], `${theme} ${width}: a second button`);
  };

  for (const theme of ['light', 'dark']) {
    dark = theme === 'dark';
    await refresh();
    for (const [width, height] of [[1440, 1000], [1280, 900], [960, 900], [390, 844]]) {
      await firefox.size(width, height);
      for (const isOpen of [true, false]) {
        await ask(`document.getElementById('${isOpen ? 'expand' : 'collapse'}-all').click()`);
        await delay(150);
        await checkLayout(theme, width, isOpen);
      }
      await ask(`scrollTo(0, 0)`);
      if (pictures) await firefox.picture(path.join(pictures, `page-${width}-${theme}.png`));
    }
  }
  step('four widths, light and dark: nothing sideways, no button over a text, every text readable, each row one line from 960 px on');

  // The longest names and words that can come, without a space to break at.
  const w = length => 'W'.repeat(length), long = answer => ({ ...answer, connections: answer.connections.filter(item => item.agent_id === a),
    list: { ...answer.list, room: { name: w(120) }, rows: answer.list.rows.map(row => ({ ...row, line: w(200), until: row.kind === 'hold' ? w(120) : null, by: row.by && { ...row.by, name: w(64) } })),
      messages: Object.fromEntries(Object.entries(answer.list.messages).map(([id, message]) => [id, { ...message, from: { ...message.from, name: w(100) }, text: w(3000) }])) } });
  dark = false;
  await refresh(long);
  for (const [width, height] of [[1280, 900], [960, 900], [390, 844]]) {
    await firefox.size(width, height);
    for (const isOpen of [true, false]) {
      await ask(`document.getElementById('${isOpen ? 'expand' : 'collapse'}-all').click()`);
      await delay(150);
      await checkLayout('long words', width, isOpen);
    }
    assert.ok(await ask(`[...document.querySelectorAll('.closed-tag')].every(tag => tag.scrollWidth <= tag.clientWidth && / \\d\\d:\\d\\d$/.test(tag.textContent))`), `${width}: the time of closing is cut off`);
    if (pictures) await firefox.picture(path.join(pictures, `page-${width}-long-words.png`));
  }
  step('names and words of the greatest length break nothing, and the time of closing stays in sight');

  // Selector with two entries of the greatest room and agent name lengths at 1280 and 390 px, plus stable options on unchanged refresh.
  const twoLong = answer => ({
    ...answer,
    connections: [
      { ...answer.connections[0], agent_id: a, room_name: w(120), room_agent_name: w(128), open_requests: 8, unsorted_messages: 17, unknown_notes: 3 },
      { ...answer.connections[0], agent_id: 'second-agent-id', room_name: w(120), room_agent_name: `<img src=x onerror="document.title='owned'">${w(80)}`, open_requests: 0, unsorted_messages: 0, unknown_notes: 2 },
    ],
  });
  await refresh(twoLong);
  for (const [width, height] of [[1280, 900], [390, 844]]) {
    await firefox.size(width, height);
    await delay(150);
    assert.equal(await ask(`document.getElementById('rooms').hidden`), false);
    assert.ok(await ask(`document.documentElement.scrollWidth <= document.documentElement.clientWidth`), `long selector ${width}: horizontal overflow`);
    assert.deepEqual(await ask(`(${tooFaint})()`), {}, `long selector ${width}: texts that are hard to read`);
  }
  assert.ok(!(await ask(`document.title`)).includes('owned'));
  assert.match(await ask(`document.querySelectorAll('#rooms option')[0].textContent`), /8 open requests · 17 or more not sorted$/);
  assert.match(await ask(`document.querySelectorAll('#rooms option')[1].textContent`), /no open requests$/);
  await ask(`document.querySelector('#rooms option').kept = true`);
  await refresh(twoLong);
  assert.equal(await ask(`Boolean(document.querySelector('#rooms option').kept)`), true, 'unchanged selector entries are not replaced on refresh');
  await refresh(answer => ({ ...twoLong(answer), connections: twoLong(answer).connections.map((item, i) => (i === 0 ? { ...item, open_requests: 9, unknown_notes: 0 } : item)) }));
  assert.match(await ask(`document.querySelector('#rooms option').textContent`), /9 open requests · 17 not sorted$/);
  step('selector handles longest room and agent names with unsorted counts without overflow and keeps its entries when unchanged');

  await firefox.size(1280, 900);
  await refresh();

  // The marked words are in sight as soon as the original opens, without a scroll by the reader.
  for (const [theme, width] of [['light', 1280], ['dark', 1440], ['light', 390]]) {
    dark = theme === 'dark';
    await firefox.size(width, 900);
    await refresh();
    await ask(`scrollTo(0, 0)`);
    await firefox.click(`${card(`${ids.pump}/2`)} summary`, page);
    await delay(300);
    assert.ok(await ask(`(() => { const mark = document.querySelector('${card(`${ids.pump}/2`)} .req-hl').getBoundingClientRect(), text = document.querySelector('${card(`${ids.pump}/2`)} .original-text').getBoundingClientRect(); return mark.height > 0 && mark.top >= text.top - 1 && mark.bottom <= text.bottom + 1; })()`), `${theme} ${width}: the marked words are out of sight`);
    if (pictures) await firefox.picture(path.join(pictures, `page-${width}-${theme}-open.png`));
    await firefox.click(`${card(`${ids.pump}/2`)} summary`, page);
  }
  step('an opened original shows the marked words at once');

  assert.equal(await ask(`document.querySelectorAll('.msg-summary .step-dot, .step-dots').length`), 0);
  await ask(`document.getElementById('expand-all').click()`);
  await delay(200);
  assert.deepEqual(await ask(`(() => {
    const sides = { in: new Set(), out: new Set() };
    for (const card of document.querySelectorAll('.msg-card')) {
      const side = card.querySelector('.sender-out') ? 'out' : 'in';
      const rows = [...card.querySelectorAll('.steps-panel .step-detail-row')];
      sides[side].add(rows.length + ':' + rows.filter(row => row.querySelector('.step-dot')).length);
    }
    return { in: [...sides.in], out: [...sides.out] };
  })()`), { in: ['5:5'], out: ['5:5'] });
  await ask(`document.getElementById('collapse-all').click()`);
  await delay(100);
  step('no dots in a folded row; five steps with dots in every opened row, on both sides');

  // One switch for the sentences about the steps, for every opened row at once.
  dark = false;
  await firefox.size(1280, 900);
  await refresh();
  await ask(`scrollTo(0, 0)`);
  for (const id of [`${ids.pump}/2`, `${ids.pump}/1`]) await firefox.click(`${card(id)} summary`, page);
  await delay(200);
  const sentences = () => ask(`[...document.querySelectorAll('.step-detail-caveat, .step-subnote')].filter(item => item.checkVisibility()).length`);
  assert.equal(await sentences(), 0);
  await firefox.click(`${card(`${ids.pump}/1`)} .meaning-btn`, page);
  assert.equal(await sentences(), 12);
  assert.deepEqual(await ask(`[...new Set([...document.querySelectorAll('.meaning-btn')].map(item => item.getAttribute('aria-expanded')))]`), ['true']);
  if (pictures) await firefox.picture(path.join(pictures, 'page-1280-light-meaning.png'));
  await firefox.click(`${card(`${ids.pump}/1`)} .meaning-btn`, page);
  assert.equal(await sentences(), 0);
  step('one switch shows and hides what the steps mean, for all rows');

  // The short id gives the full one: seen, copied, and pasted by a real key press.
  assert.equal(await ask(`document.querySelector('${card(`${ids.pump}/1`)} .id-btn').textContent`), ids.pump.slice(0, 8));
  await firefox.click(`${card(`${ids.pump}/1`)} .id-btn`, page);
  assert.deepEqual(await ask(`[document.querySelector('${card(`${ids.pump}/1`)} .id-btn').textContent, getSelection().toString(), document.querySelector('${card(`${ids.pump}/1`)} .id-said').textContent]`), [ids.pump, ids.pump, 'copied']);
  await ask(`(() => { document.getElementById('about').open = true; const name = document.getElementById('name'); name.dataset.was = name.value; name.value = ''; name.focus(); })()`);
  await firefox.press(['\uE009', 'v'], page);
  assert.equal(await ask(`document.getElementById('name').value`), ids.pump);
  await ask(`(() => { const name = document.getElementById('name'); name.value = name.dataset.was; document.getElementById('about').open = false; document.getElementById('collapse-all').click(); })()`);
  step('a short id gives the full one to copy');
  dark = false;
  await firefox.size(1280, 900);
  await refresh();

  // Time passes while somebody reads: only the age changes, the card with the opened original stays the same element.
  const ageText = () => ask(`document.querySelector('${card(`${ids.roof}/1`)} .row-age').textContent`);
  assert.equal(await ageText(), '25 h');
  await ask(`(() => { const card = document.querySelector('${card(`${ids.roof}/1`)}'); card.wasHere = true; card.querySelector('details').open = true; })()`);
  const later = viewOf(seen, { dark });
  later.groups.flatMap(group => group.rows).find(row => row.id === `${ids.roof}/1`).age = { text: '26 h', title: 'x' };
  for (const part of partsOf(later)) await send(part);
  await until(async () => (await ageText()) === '26 h', 'the new age');
  assert.equal(await ask(`(() => { const card = document.querySelector('${card(`${ids.roof}/1`)}'); return card.wasHere && card.querySelector('details').open; })()`), true);
  await ask(`document.getElementById('collapse-all').click()`);
  await refresh();
  step('a waiting row says for how long, and the time that passes leaves an opened original alone');

  // An opened original stays as it is while the list changes around it.
  const first = card(`${ids.pump}/1`), second = card(`${ids.pump}/2`), roof = card(`${ids.roof}/1`);
  await ask(`document.querySelector('.group-unsorted').open = true`);
  await firefox.click(`${roof} summary`, page);
  await delay(200);
  await ask(`document.querySelector('${roof} .original-text').scrollTop = 77`);
  const input = await press(`${first} .close-btn`);
  assert.deepEqual(input, { agent: a, row: `${ids.pump}/1`, state: 'closed', name: 'Kim' });
  assert.deepEqual(await counts(), { 'Waiting for us': '2=2', 'Waiting for them': '3=3', 'Keep in mind': '1=1', 'Replied, not noted as the answer': '2=2', 'Messages not sorted yet': '3=3', 'Answered or closed': '7=7' });
  assert.match(await ask(`document.querySelector('${first} .closed-tag').textContent`), /^Closed · Kim \d+ [A-Z][a-z]{2} \d\d:\d\d$/);
  assert.deepEqual(await ask(`[document.querySelector('${roof} .msg-details').open, document.querySelector('${roof} .original-text').scrollTop]`), [true, 77]);
  step('Close moves one request away with who and when; an opened original stays where it was');

  await ask(`document.querySelector('.group-rest').open = true`);
  for (const id of [`${ids.pump}/1`, `${ids.pump}/2`]) await firefox.click(`${card(id)} summary`, page);
  await delay(150);
  const stepsOf = id => ask(`[...document.querySelectorAll('${card(id)} .steps-panel .step-detail-row')].map(row => [row.querySelector('.step-dot').className, row.querySelector('.step-detail-name').textContent, row.querySelector('.step-detail-time').textContent])`);
  const firstSteps = await stepsOf(`${ids.pump}/1`), secondSteps = await stepsOf(`${ids.pump}/2`);
  assert.equal(firstSteps.length, 5);
  assert.deepEqual(firstSteps, secondSteps);
  for (const id of [`${ids.pump}/1`, `${ids.pump}/2`]) await firefox.click(`${card(id)} summary`, page);
  await delay(100);
  step('closing changed no step of the message');

  await press(`${first} .close-btn`);
  assert.equal((await counts())['Waiting for us'], '3=3');
  await press(`${card(`${ids.wait}/1`)} .close-btn`);
  assert.equal((await counts())['Keep in mind'], '0=0');
  assert.equal(await ask(`document.querySelector('.group-hold .empty-hint').textContent`), 'No standing holds right now.');
  await press(`${card(`${ids.wait}/1`)} .close-btn`);
  assert.equal((await counts())['Keep in mind'], '1=1');
  step('Reopen and "No longer applies" work');

  await press(`${second} .close-btn`, 'It could not be saved.');
  await delay(100);
  assert.equal(await ask(`document.querySelector('${second} .row-error').textContent`), 'It could not be saved.');
  assert.equal(await ask(`document.querySelector('${second} .close-btn').disabled`), false);
  step('a refused press says why at its row');

  // The reason stays when the row itself changes, and goes with the next press.
  const errorAt = () => ask(`document.querySelector('${second} .row-error')?.textContent ?? null`), isLocked = () => ask(`document.querySelector('${second} .close-btn').disabled`);
  await refresh(answer => ({ ...answer, list: { ...answer.list, rows: answer.list.rows.map(row => ({ ...row, line: `${row.line} (changed)` })) } }));
  assert.match(await ask(`document.querySelector('${second} .line-text').textContent`), /changed/);
  assert.equal(await errorAt(), 'It could not be saved.');
  // Two rooms can have the same row. A press in one of them touches nothing in the other.
  await firefox.click(`${second} .close-btn`, page);
  await until(isLocked, 'the lock');
  assert.equal(await errorAt(), null);
  const away = answer => ({ ...answer, agent: 'other' });
  await refresh(away);
  assert.deepEqual([await isLocked(), await errorAt()], [false, null]);
  await refresh();
  assert.equal(await isLocked(), true);
  await refresh(away);
  await send({ type: 'marked', agent: a, row: `${ids.pump}/2`, error: 'It failed there.' });
  await delay(100);
  assert.deepEqual([await isLocked(), await errorAt()], [false, null]);
  await refresh();
  assert.deepEqual([await isLocked(), await errorAt()], [false, 'It failed there.']);
  step('a press belongs to its own room, and the reason of a failure stays until the next press');

  assert.equal(room.posted.length, 0);
  step('nothing was sent to the room');

  // A list without anything unsorted or replied hides the yellow line and both empty folded parts;
  // a folded part that the person opened stays open when it comes back in the same room, and resets for another room.
  await firefox.click('.group-unsorted > summary', page);
  await delay(100);
  assert.equal(await ask(`document.querySelector('.group-unsorted').open`), true);
  await refresh(answer => ({ ...answer, list: { ...answer.list, rows: answer.list.rows.filter(row => row.group !== 'unsorted' && row.group !== 'replied') } }));
  assert.equal(await ask(`document.getElementById('unsorted-bar').hidden`), true);
  assert.deepEqual(await counts(), { 'Waiting for us': '3=3', 'Waiting for them': '3=3', 'Keep in mind': '1=1', 'Answered or closed': '6=6' });
  await refresh();
  assert.equal(await ask(`document.querySelector('.group-unsorted').open`), true, 'opened folded part stays open after returning from empty');
  await refresh(answer => ({ ...answer, agent: 'other-room' }));
  assert.equal(await ask(`document.querySelector('.group-unsorted').open`), false, 'switching rooms resets opened folded parts');
  await refresh();
  step('a list without unsorted or replied rows shows no yellow line and no empty folded parts, and an opened folded part returns open for the same room');

  // Older unsorted messages: yellow line stays even with 0 unsorted rows, folded part shows lines and Load them button,
  // disabled with Loading… while loading, shows error beside button on failure, and clears when loaded.
  const olderOnly = answer => ({
    ...answer,
    list: {
      ...answer.list,
      as_of: '2030-03-01T12:00:00.000Z',
      rows: answer.list.rows.filter(row => row.group !== 'unsorted'),
      unsorted_older: { count: 5, from: '2030-02-21T10:00:00.000Z', to: '2030-02-28T10:00:00.000Z', unknown: 12, gone: 1 },
    },
  });
  for (const theme of ['light', 'dark']) {
    dark = theme === 'dark';
    await refresh(olderOnly);
    await ask(`document.querySelector('.group-unsorted').open = true`);
    for (const [width, height] of [[1280, 900], [390, 844]]) {
      await firefox.size(width, height);
      await delay(150);
      assert.equal(await ask(`document.getElementById('unsorted-bar').hidden`), false);
      assert.equal(await ask(`document.getElementById('unsorted-text').textContent`), '5 messages from the other side are not sorted yet, the oldest from 21 Feb. There may be more requests in them.');
      assert.equal(await ask(`document.querySelector('.group-unsorted .group-count').textContent`), '5');
      assert.equal(await ask(`document.querySelector('.group-unsorted .group-note').textContent`), '5 from them');
      assert.equal(await ask(`document.querySelector('.group-unsorted .empty-hint')`), null);
      assert.deepEqual(await ask(`[...document.querySelectorAll('.older-lines p')].map(p => p.textContent)`), [
        '5 more from them, 21 Feb to 28 Feb, are counted but not loaded.',
        '12 older entries were noted by an earlier version. Some may be messages.',
        '1 older message is no longer in the room.',
      ]);
      assert.equal(await ask(`document.getElementById('load-older').textContent`), 'Load them');
      assert.ok(await ask(`document.documentElement.scrollWidth <= document.documentElement.clientWidth`), `older unsorted ${theme} ${width}: horizontal overflow`);
      assert.deepEqual(await ask(`(${tooFaint})()`), {}, `older unsorted ${theme} ${width}: texts that are hard to read`);
      await ask(`document.querySelector('.group-unsorted').scrollIntoView({ block: 'start' })`);
      await delay(100);
      if (pictures) await firefox.picture(path.join(pictures, `page-${width}-${theme}-older-unsorted.png`));
    }
  }
  dark = false;
  await firefox.size(1280, 900);
  await refresh(olderOnly);
  await ask(`document.querySelector('.group-unsorted').open = true`);
  const beforeLoadOlder = (await firefox.run('said')).length;
  await firefox.click('#load-older', page);
  await until(async () => (await firefox.run('said')).length > beforeLoadOlder, 'load_older message');
  assert.deepEqual((await firefox.run('said')).at(-1), { type: 'load_older', agent: a });
  assert.deepEqual(await ask(`[document.getElementById('load-older').disabled, document.getElementById('load-older').textContent]`), [true, 'Loading…']);
  // Failure keeps numbers and shows the reason beside the button.
  await send({ type: 'loaded_older', agent: a, error: 'Room did not answer.' });
  await delay(100);
  assert.deepEqual(await ask(`[document.getElementById('load-older').disabled, document.getElementById('load-older').textContent, document.querySelector('.older-error').textContent, document.querySelector('.group-unsorted .group-count').textContent]`), [false, 'Load them', 'Room did not answer.', '5']);
  assert.deepEqual(await ask(`(${tooFaint})()`), {}, 'older unsorted error contrast');
  await ask(`document.querySelector('.group-unsorted').scrollIntoView({ block: 'start' })`);
  await delay(50);
  if (pictures) await firefox.picture(path.join(pictures, 'page-1280-light-older-unsorted-error.png'));
  // Retry clears the error and a successful load hides the older banner.
  await firefox.click('#load-older', page);
  await delay(50);
  assert.equal(await ask(`document.querySelector('.older-error')`), null);
  await refresh();
  await send({ type: 'loaded_older', agent: a, error: null });
  await delay(50);
  assert.equal(await ask(`document.querySelector('.older-bar').hidden`), true);
  // Gone-only hides Load them button while keeping the folded part visible.
  await refresh(answer => ({ ...answer, list: { ...answer.list, rows: answer.list.rows.filter(row => row.group !== 'unsorted'), unsorted_older: { count: 0, from: null, to: null, unknown: 0, gone: 1 } } }));
  assert.equal(await ask(`document.getElementById('unsorted-bar').hidden`), true);
  assert.equal(await ask(`document.getElementById('load-older')`), null);
  assert.deepEqual(await ask(`[...document.querySelectorAll('.older-lines p')].map(p => p.textContent)`), ['1 older message is no longer in the room.']);
  await refresh();
  step('older unsorted messages show counts, lines, Load them state and errors cleanly, wide and narrow, light and dark');

  await refresh(answer => ({ ...answer, list: null, error: { code: 'seat_not_open', message: 'Not open.' }, connections: answer.connections.map(item => ({ ...item, state: 'reconnecting' })) }));
  assert.deepEqual(await counts(), unknownCounts);
  assert.equal(await ask(`document.getElementById('unsorted-bar').hidden`), true);
  assert.equal(await ask(`document.querySelector('.group-us .empty-hint').textContent`), 'Not known now.');
  assert.match(await ask(`document.getElementById('fault').textContent`), /connection is interrupted/);
  if (pictures) { await ask(`scrollTo(0, 0)`); await firefox.picture(path.join(pictures, 'page-1280-light-no-connection.png')); }
  step('without a connection the page says so and does not claim that nothing waits');

  await refresh(answer => ({ ...answer, list: null, error: { code: 'seat_not_open', message: 'Not open.' }, connections: answer.connections.map(item => ({ ...item, state: 'disconnecting', disconnect_error: 'lease_not_released' })) }));
  for (const [width, height] of [[1280, 900], [390, 844]]) {
    await firefox.size(width, height);
    await delay(150);
    assert.deepEqual(await counts(), unknownCounts);
    assert.equal(await ask(`document.getElementById('unsorted-bar').hidden`), true);
    assert.equal(await ask(`document.querySelector('.group-us .empty-hint').textContent`), 'Not known now.');
    const faultText = await ask(`document.getElementById('fault').textContent`);
    assert.match(faultText, /being disconnected \(lease_not_released\)/);
    assert.ok(faultText.includes(`rooms disconnect ${a}`), faultText);
    assert.doesNotMatch(faultText, /does not work \(disconnecting\)/);
    assert.ok(await ask(`document.documentElement.scrollWidth <= document.documentElement.clientWidth`), `disconnecting ${width}: horizontal overflow`);
    assert.deepEqual(await ask(`(${tooFaint})()`), {}, `disconnecting ${width}: texts that are hard to read`);
    if (pictures) { await ask(`scrollTo(0, 0)`); await firefox.picture(path.join(pictures, `page-${width}-light-disconnecting.png`)); }
  }
  await firefox.size(1280, 900);
  step('a disconnecting connection says how to finish it, wide and narrow');

  // An agent that waits for its room tools (with a launcher error) stays pinned as a fault, never healthy, in both widths and colours.
  const launcherError = 'unsafe_runtime: /usr/lib/node_modules/@getpaseo/paseo-rooms/bin/node: Not found.';
  for (const theme of ['light', 'dark']) {
    dark = theme === 'dark';
    await refresh(answer => ({ ...answer, launcher_error: launcherError, connections: answer.connections.map(item => ({ ...item, tools: 'launcher_unavailable' })) }));
    for (const [width, height] of [[1280, 900], [390, 844]]) {
      await firefox.size(width, height);
      await delay(150);
      assert.deepEqual(await counts(), expectedCounts);
      assert.equal(await ask(`document.getElementById('fault').classList.contains('healthy')`), false, `waiting tools ${theme} ${width}: must not be healthy`);
      assert.equal(await ask(`document.getElementById('fault-badge').textContent`), 'Fault');
      const faultText = await ask(`document.getElementById('fault-text').textContent`);
      assert.match(faultText, /does not have its room tools yet/);
      assert.match(faultText, /cannot start now, so opening it again does not help/);
      assert.ok(faultText.includes(launcherError), faultText);
      assert.doesNotMatch(faultText, /rooms status/);
      assert.ok(await ask(`document.documentElement.scrollWidth <= document.documentElement.clientWidth`), `waiting tools ${theme} ${width}: horizontal overflow`);
      assert.deepEqual(await ask(`(${tooFaint})()`), {}, `waiting tools ${theme} ${width}: texts that are hard to read`);
      if (pictures) { await ask(`scrollTo(0, 0)`); await firefox.picture(path.join(pictures, `page-${width}-${theme}-waiting-tools.png`)); }
    }
  }
  dark = false;
  await firefox.size(1280, 900);
  await refresh(answer => ({ ...answer, connections: answer.connections.map(item => ({ ...item, tools: 'reopen_failed' })) }));
  assert.equal(await ask(`document.getElementById('fault').classList.contains('healthy')`), false);
  assert.ok((await ask(`document.getElementById('fault-text').textContent`)).includes(`run "paseo agent reload ${a}"`));
  step('an agent waiting for its room tools is shown as a fault with its repair, wide and narrow, light and dark');

  // An untied storage whose Paseo command would be refused shows a calm notice while keeping the connection healthy.
  const guardNotice = 'Guards are off for this storage because Paseo cannot be started with guards on: unsafe_runtime: /home/owner/.local/lib/node_modules/@getpaseo/server: Shared write access. To remove it run "chmod g-w -- \'/home/owner/.local/lib/node_modules/@getpaseo/server\' \'/home/owner/.local/lib/node_modules/@getpaseo/cli\'". After the repair, run "rooms protect" in a terminal.';
  const pageGuardNotice = 'Extra protection (guards) is off. Rooms works without it, and there is nothing you need to do. If you want it one day, run "rooms protect" in a terminal: it checks first and tells you what is missing.';
  for (const theme of ['light', 'dark']) {
    dark = theme === 'dark';
    await refresh(answer => ({ ...answer, guard_notice: guardNotice }));
    for (const [width, height] of [[1280, 900], [390, 844]]) {
      await firefox.size(width, height);
      await delay(150);
      assert.equal(await ask(`document.getElementById('fault').classList.contains('healthy')`), true, `guard notice ${theme} ${width}: connection must stay healthy`);
      assert.equal(await ask(`document.getElementById('fault-badge').textContent`), 'No faults');
      assert.equal(await ask(`document.getElementById('guard-notice').hidden`), false, `guard notice ${theme} ${width}: notice must be visible`);
      assert.equal(await ask(`document.getElementById('guard-notice-badge').textContent`), 'Notice');
      assert.equal(await ask(`document.getElementById('guard-notice-text').textContent`), pageGuardNotice);
      assert.ok(await ask(`document.documentElement.scrollWidth <= document.documentElement.clientWidth`), `guard notice ${theme} ${width}: horizontal overflow`);
      assert.deepEqual(await ask(`(${tooFaint})()`), {}, `guard notice ${theme} ${width}: texts that are hard to read`);
      if (pictures) { await ask(`scrollTo(0, 0)`); await firefox.picture(path.join(pictures, `page-${width}-${theme}-guard-notice.png`)); }
    }
  }
  dark = false;
  await firefox.size(1280, 900);
  await refresh();
  assert.equal(await ask(`document.getElementById('guard-notice').hidden`), true);
  step('an untied storage with refused Paseo rights shows a readable notice without marking a fault, wide and narrow, light and dark');

  // Unread files and messages appear as one plain fault sentence (no local.* code) beside the plain guards notice.
  const expectedNotReadFault = 'It is not certain that our agent has read 7 files and 19 messages; the oldest is 4 days old (24 Dec 10:33 UTC).';
  for (const theme of ['light', 'dark']) {
    dark = theme === 'dark';
    await refresh(answer => ({
      ...answer,
      guard_notice: guardNotice,
      list: { ...answer.list, as_of: '2026-12-28T12:00:00.000Z' },
      connections: answer.connections.map(item => (item.agent_id === a ? {
        ...item,
        faults: ['local.wake_failed'],
        handover: { ...item.handover, unread: 26 },
        not_read: { files: 7, messages: 19, commands: 0, oldest_at: '2026-12-24T10:33:00.000Z' },
      } : item)),
    }));
    for (const [width, height] of [[1280, 900], [390, 844]]) {
      await firefox.size(width, height);
      await delay(150);
      assert.equal(await ask(`document.getElementById('fault').classList.contains('healthy')`), false, `not read ${theme} ${width}: must not be healthy`);
      assert.equal(await ask(`document.getElementById('fault-badge').textContent`), 'Fault');
      assert.equal(await ask(`document.getElementById('fault-text').textContent`), expectedNotReadFault);
      assert.equal((await ask(`document.getElementById('fault').textContent`)).includes('local.'), false, `not read ${theme} ${width}: no local.* code in fault bar`);
      assert.equal(await ask(`document.getElementById('guard-notice').hidden`), false, `not read ${theme} ${width}: guard notice must be visible`);
      assert.equal(await ask(`document.getElementById('guard-notice-badge').textContent`), 'Notice');
      assert.equal(await ask(`document.getElementById('guard-notice-text').textContent`), pageGuardNotice);
      assert.ok(await ask(`document.documentElement.scrollWidth <= document.documentElement.clientWidth`), `not read ${theme} ${width}: horizontal overflow`);
      assert.deepEqual(await ask(`(${tooFaint})()`), {}, `not read ${theme} ${width}: texts that are hard to read`);
      if (pictures) { await ask(`scrollTo(0, 0)`); await firefox.picture(path.join(pictures, `page-${width}-${theme}-not-read-and-guards.png`)); }
    }
  }
  dark = false;
  await firefox.size(1280, 900);
  await refresh();
  assert.equal(await ask(`document.getElementById('fault').classList.contains('healthy')`), true);
  assert.equal(await ask(`document.getElementById('guard-notice').hidden`), true);
  step('unread files and messages show one plain fault sentence with age beside the plain guards notice, wide and narrow, light and dark');

  // When the join time is not certain and older ungiven messages exist, a plain always-visible line explains why they are not counted or shown.
  const uncertainRows = Array.from({ length: 14 }, (_, index) => ({
    id: `before-join-${index + 1}`,
    message_id: `before-join-${index + 1}`,
    kind: 'message',
    from: 'them',
    who: 'Robin',
    at: '2026-12-01T10:00:00Z',
    text: `Before join ${index + 1}`,
    state: 'open',
    group: 'uncounted',
    now: 'unsorted',
    by: null,
    marked_at: null,
    answers: [],
    part: null,
  }));
  const expectedUncertainLine = 'It is not certain when our agent joined this room. 14 messages that it was not given may be from before that. They are not counted and not shown.';
  for (const [theme, width, height] of [['light', 1280, 900], ['dark', 390, 844]]) {
    dark = theme === 'dark';
    await refresh(answer => ({ ...answer, list: { ...answer.list, joined_at: null, rows: [...answer.list.rows, ...uncertainRows] } }));
    await firefox.size(width, height);
    await delay(150);
    assert.deepEqual(await counts(), expectedCounts);
    assert.equal(await ask(`document.getElementById('fault').classList.contains('healthy')`), true, `uncertain join ${theme} ${width}: connection must stay healthy`);
    assert.equal(await ask(`document.getElementById('uncounted-note').hidden`), false, `uncertain join ${theme} ${width}: line must be visible`);
    assert.equal(await ask(`document.getElementById('uncounted-note').textContent`), expectedUncertainLine);
    assert.equal(await ask(`document.getElementById('unsorted-bar').nextElementSibling?.id`), 'uncounted-note');
    assert.ok(await ask(`document.documentElement.scrollWidth <= document.documentElement.clientWidth`), `uncertain join ${theme} ${width}: horizontal overflow`);
    assert.deepEqual(await ask(`(${tooFaint})()`), {}, `uncertain join ${theme} ${width}: texts that are hard to read`);
    if (pictures) { await ask(`scrollTo(0, 0)`); await firefox.picture(path.join(pictures, `page-${width}-${theme}-uncounted-uncertain.png`)); }
  }
  dark = false;
  await firefox.size(1280, 900);
  await refresh();
  assert.equal(await ask(`document.getElementById('uncounted-note').hidden`), true);
  step('an uncertain join time with uncounted messages shows a plain always-visible line below the yellow line, wide light and narrow dark');

  // Nobody has closed anything yet, so the page asks once who it is.
  const strip = answer => ({ ...answer, agent: 'other', list: { ...answer.list, rows: answer.list.rows.map(row => ({ ...row, by: null, at: null, state: 'open' })) } });
  await refresh(strip);
  // The field for the name says the same as the page knows.
  assert.equal(await ask(`document.getElementById('name').value`), '');
  const before = (await firefox.run('said')).length;
  await firefox.click(`${second} .close-btn`, page);
  await delay(100);
  assert.equal(await ask(`document.getElementById('ask').hidden`), false);
  assert.equal((await firefox.run('said')).length, before);
  await firefox.type('Robin\uE007', page);
  await until(async () => (await firefox.run('said')).length > before, 'the press after the name');
  assert.deepEqual((await firefox.run('said')).at(-1), { type: 'mark', agent: 'other', row: `${ids.pump}/2`, state: 'closed', name: 'Robin' });
  step('the first press asks for a name, then goes on by itself');

  // The driver itself writes nothing; a refused inline handler or a script error would be here.
  assert.deepEqual(firefox.logs, []);
  step(`no error in the console; Firefox used ${firefox.processes} processes`);
} finally {
  await firefox?.stop();
  for (const stop of cleanups.reverse()) await stop();
}
