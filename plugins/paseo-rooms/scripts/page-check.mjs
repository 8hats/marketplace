// Shows the page "Room requests" in a real, headless Firefox, in a sandbox like that of Paseo, with an invented room and
// the real plugin behind it. It looks at it in four widths, light and dark, and presses its buttons. Usage:
//   node scripts/page-check.mjs [folder for pictures]
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { partsOf, viewOf } from '../client/view.mjs';
import { talk } from '../test-support/example-talk.mjs';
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
  const me = { id: readRecord(root, a, connections[a]).agent_id, name: a, kind: 'agent' }, start = Date.now();
  const post = (author, text, { minutes, reply }) => room.post('postMessage', text, { at: new Date(start - minutes * 60000).toISOString(), senders: { author, ...(reply && { reply_to: { kind: 'message', id: reply } }) } });
  const ids = await talk({
    theirs: (text, more) => post({ id: more.name, name: more.name, kind: 'human' }, text, more), ours: (text, more) => post(me, text, more),
    record: async args => { const answer = await shim.call('room_requests_record', args); assert.equal(answer.status, 'recorded', JSON.stringify(answer)); },
    mark: async (row, state, name) => assert.equal((await plugin.calls.mark({ agent: a, row, state, name })).error, null),
  });
  await paseo.startTurn(a);
  await until(() => readRecord(root, a, connections[a]).staged.length > 0, 'the messages');
  await shim.call('ac_messages');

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

  await refresh();
  assert.deepEqual(await counts(), { 'Waiting for us': '5=5', 'Waiting for them': '3=3', 'Keep in mind': '1=1', 'Answered or closed': '5=5' });
  step('every row stands in its group, and the counts are right');

  assert.equal(await ask(`document.querySelectorAll('img, script[src], link, iframe').length`), 0);
  await ask(`document.getElementById('expand-all').click()`);
  await delay(300);
  const texts = await ask(`Object.fromEntries([...document.querySelectorAll('.msg-card')].map(card => [card.dataset.row, card.querySelector('.original-text').textContent]))`);
  for (const row of seen.list.rows) assert.equal(texts[row.id], seen.list.messages[row.message].text, row.id);
  assert.equal(Object.keys(texts).length, 14);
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
    else assert.deepEqual(await ask(`[...document.querySelectorAll('.group[open], section.group')].flatMap(group => [...group.querySelectorAll('.msg-summary')]).filter(item => { const box = name => item.querySelector(name)?.getBoundingClientRect(), middle = one => (one.top + one.bottom) / 2, line = middle(box('.row-time')), text = box('.line-text'); return ['.arrow', '.sender', '.row-age', '.part-tag'].some(name => box(name) && Math.abs(middle(box(name)) - line) > 6) || text.top < line + 6 || box('.steps-inline').top < text.bottom; }).map(item => item.closest('[data-row]').dataset.row)`), [], `${theme} ${width}: rows that do not wrap cleanly`);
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

  assert.deepEqual(await ask(`[...new Set([...document.querySelectorAll('.step-dots')].map(item => item.children.length))]`), [5]);
  step('five steps at every row, on both sides');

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
  await firefox.click(`${roof} summary`, page);
  await delay(200);
  await ask(`document.querySelector('${roof} .original-text').scrollTop = 77`);
  const input = await press(`${first} .close-btn`);
  assert.deepEqual(input, { agent: a, row: `${ids.pump}/1`, state: 'closed', name: 'Kim' });
  assert.deepEqual(await counts(), { 'Waiting for us': '4=4', 'Waiting for them': '3=3', 'Keep in mind': '1=1', 'Answered or closed': '6=6' });
  assert.match(await ask(`document.querySelector('${first} .closed-tag').textContent`), /^Closed · Kim \d+ [A-Z][a-z]{2} \d\d:\d\d$/);
  assert.deepEqual(await ask(`[document.querySelector('${roof} .msg-details').open, document.querySelector('${roof} .original-text').scrollTop]`), [true, 77]);
  step('Close moves one request away with who and when; an opened original stays where it was');

  const dots = id => ask(`[...document.querySelectorAll('${card(id)} summary .step-dot')].map(dot => dot.className + dot.title)`);
  assert.deepEqual(await dots(`${ids.pump}/1`), await dots(`${ids.pump}/2`));
  step('closing changed no step of the message');

  await ask(`document.querySelector('.group-rest').open = true`);
  await press(`${first} .close-btn`);
  assert.equal((await counts())['Waiting for us'], '5=5');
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

  await refresh(answer => ({ ...answer, list: null, error: { code: 'seat_not_open', message: 'Not open.' }, connections: answer.connections.map(item => ({ ...item, state: 'reconnecting' })) }));
  assert.deepEqual(await counts(), { 'Waiting for us': '0=?', 'Waiting for them': '0=?', 'Keep in mind': '0=?', 'Answered or closed': '0=?' });
  assert.equal(await ask(`document.querySelector('.group-us .empty-hint').textContent`), 'Not known now.');
  assert.match(await ask(`document.getElementById('fault').textContent`), /connection is interrupted/);
  if (pictures) { await ask(`scrollTo(0, 0)`); await firefox.picture(path.join(pictures, 'page-1280-light-no-connection.png')); }
  step('without a connection the page says so and does not claim that nothing waits');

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
