// Called by build.py. Prints one page to PDF, saves the card it drew, and stops the build if the layout breaks.
const { chromium } = require('playwright');
const fs = require('fs');
(async () => {
  const [src, out, png] = process.argv.slice(2), bad = [];
  const b = await chromium.launch();
  const p = await b.newPage({ viewport: { width: 1440, height: 900 } });
  p.on('pageerror', e => bad.push('script error: ' + e.message));
  p.on('request', r => { if (/^https?:/.test(r.url())) bad.push('the page asks the network for ' + r.url()); });
  await p.goto('file://' + src);
  await p.evaluate(() => document.fonts.ready);
  const card = await p.evaluate(() => window.cardReady);
  if (!card && await p.evaluate(() => Boolean(CARD))) bad.push('the card was not drawn');
  else if (png) fs.writeFileSync(png, Buffer.from(card.split(',')[1], 'base64'));
  for (const w of [320, 390, 768, 1024, 1440]) {
    await p.setViewportSize({ width: w, height: 900 });
    const o = await p.evaluate(() => document.documentElement.scrollWidth);
    if (o > w) bad.push(`the page is ${o}px wide on a ${w}px screen`);
    const clip = await p.evaluate(() => [...document.querySelectorAll('h1,h2,h3,p,b,strong,button,.btn,dd,.num')].filter(e => e.offsetWidth && getComputedStyle(e).display !== 'inline' && e.scrollWidth > e.clientWidth + 3).map(e => e.textContent.slice(0, 40)));
    if (clip.length) bad.push(`text is cut on a ${w}px screen: ${clip.join(' | ')}`);
  }
  if (await p.evaluate(() => [...document.images].filter(i => !i.naturalWidth).length)) bad.push('a picture is missing');
  await p.pdf({ path: out, preferCSSPageSize: true, printBackground: true });
  const pages = (fs.readFileSync(out, 'latin1').match(/\/Type\s*\/Page(?![a-zA-Z])/g) || []).length, short = src.endsWith('short.html'), most = await p.evaluate(() => document.querySelector('.prov') || document.querySelector('.set').textContent.length > 110 ? 3 : 2);
  const notes = await p.evaluate(() => Boolean(document.querySelector('.prov,.gone')));
  // A notice or a missing part may move the print layout by a page, never more.
  if (short ? pages < 1 || pages > most : notes ? pages < 7 || pages > 10 : pages !== 9) bad.push(`the PDF has ${pages} pages, ${short ? 'up to ' + most : notes ? '7 to 10' : 9} expected`);
  await b.close();
  if (bad.length) { console.error(bad.join('\n')); process.exit(1); }
})().catch(e => { console.error(String(e)); process.exit(1); });
