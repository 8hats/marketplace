import assert from 'node:assert/strict';
import { test } from 'node:test';
import { crc32, deflateSync } from 'node:zlib';
import { createOpeningPictureJudge, lightShareOfPng } from '../test-support/png-light.mjs';

function chunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])) >>> 0, 0);
  return Buffer.concat([len, typeBuf, data, crc]);
}

/** Builds a valid 8-bit RGB or RGBA PNG buffer from an array of [r, g, b] or [r, g, b, a] pixels. */
function makePng(width, height, pixels, { colorType = 2, filter = 0 } = {}) {
  const bpp = colorType === 6 ? 4 : 3;
  assert.equal(pixels.length, width * height);
  const stride = width * bpp;
  const raw = Buffer.alloc(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    const row = y * (stride + 1);
    raw[row] = filter;
    for (let x = 0; x < width; x++) {
      const px = pixels[y * width + x];
      const off = row + 1 + x * bpp;
      for (let c = 0; c < bpp; c++) {
        const cur = px[c];
        const left = x > 0 ? pixels[y * width + x - 1][c] : 0;
        const up = y > 0 ? pixels[(y - 1) * width + x][c] : 0;
        if (filter === 0) raw[off + c] = cur;
        else if (filter === 1) raw[off + c] = (cur - left) & 0xff;
        else if (filter === 2) raw[off + c] = (cur - up) & 0xff;
        else throw new Error(`unsupported test filter ${filter}`);
      }
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = colorType;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const solid = (width, height, rgb, opts) => makePng(width, height, Array.from({ length: width * height }, () => rgb), opts);

test('lightShareOfPng measures all-light, all-dark, and half-light PNGs across filters and alpha', () => {
  const allLight = solid(4, 4, [255, 255, 255]);
  const allDark = solid(4, 4, [16, 19, 25]);
  const halfPixels = [
    ...Array.from({ length: 8 }, () => [250, 250, 250]),
    ...Array.from({ length: 8 }, () => [16, 19, 25]),
  ];
  const halfNone = makePng(4, 4, halfPixels, { filter: 0 });
  const halfSub = makePng(4, 4, halfPixels, { filter: 1 });
  const halfUp = makePng(4, 4, halfPixels, { filter: 2 });
  const halfRgba = makePng(4, 4, halfPixels.map(([r, g, b]) => [r, g, b, 255]), { colorType: 6, filter: 1 });

  assert.equal(lightShareOfPng(allLight), 1);
  assert.equal(lightShareOfPng(allDark), 0);
  assert.equal(lightShareOfPng(halfNone), 0.5);
  assert.equal(lightShareOfPng(halfSub), 0.5);
  assert.equal(lightShareOfPng(halfUp), 0.5);
  assert.equal(lightShareOfPng(halfRgba), 0.5);
});

test('lightShareOfPng throws on broken, truncated, or corrupted files and never counts them as dark', () => {
  const valid = solid(2, 2, [16, 19, 25]);
  const badCrc = Buffer.from(valid);
  badCrc[badCrc.length - 1] ^= 0xff;
  const truncated = valid.subarray(0, valid.length - 10);

  for (const broken of [Buffer.alloc(0), Buffer.from('not a png'), truncated, badCrc, Buffer.concat([valid, Buffer.from([0])])]) {
    assert.throws(() => lightShareOfPng(broken));
  }
});

test('createOpeningPictureJudge skips only leading >=99.9% blank tabs in address openings and counts everything after', () => {
  const white = solid(10, 10, [255, 255, 255]);
  const dark = solid(10, 10, [16, 19, 25]);
  const half = makePng(10, 10, [
    ...Array.from({ length: 50 }, () => [255, 255, 255]),
    ...Array.from({ length: 50 }, () => [16, 19, 25]),
  ]);

  // Address opening: leading 100% light blank tab skipped; later dark and later 100% light BOTH count.
  const addr = createOpeningPictureJudge({ how: 'address' });
  assert.equal(addr.add(white, { number: 1, elapsedMs: 20 }).skipped, true);
  assert.equal(addr.add(dark, { number: 2, elapsedMs: 300 }).skipped, false);
  assert.equal(addr.add(white, { number: 3, elapsedMs: 600 }).skipped, false);
  const addrSum = addr.summary();
  assert.deepEqual([addrSum.blankSkipped, addrSum.judged, addrSum.highestLightPercent], [1, 2, 100]);
  assert.equal(addrSum.problems.length, 1);
  assert.match(addr.problemLines('dark 1440 address')[0], /#3 at 600ms was 100\.0% light/);

  // Address opening where first picture is 50% light (<99.9%): NOT skipped, immediately flagged.
  const addrHalf = createOpeningPictureJudge({ how: 'address' });
  assert.equal(addrHalf.add(half, { number: 1, elapsedMs: 15 }).skipped, false);
  assert.deepEqual([addrHalf.summary().blankSkipped, addrHalf.summary().judged, addrHalf.summary().highestLightPercent], [0, 1, 50]);
  assert.equal(addrHalf.summary().problems.length, 1);

  // Click opening: nothing is ever left out, even a 100% light first picture.
  const click = createOpeningPictureJudge({ how: 'click' });
  assert.equal(click.add(white, { number: 1, elapsedMs: 10 }).skipped, false);
  assert.equal(click.add(dark, { number: 2, elapsedMs: 200 }).skipped, false);
  const clickSum = click.summary();
  assert.deepEqual([clickSum.blankSkipped, clickSum.judged, clickSum.highestLightPercent], [0, 2, 100]);
  assert.equal(clickSum.problems.length, 1);
  assert.match(click.problemLines('dark 1440 click')[0], /#1 at 10ms was 100\.0% light/);
});
