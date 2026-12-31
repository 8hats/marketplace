// Counts the share of light pixels in an 8-bit PNG using only Node's built-in zlib, and judges
// the series of pictures from a dark opening of "Room requests".
import { crc32, inflateSync } from 'node:zlib';

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

/** Maximum allowed share of light pixels in a counted picture of a dark opening (40 %). */
export const DARK_OPENING_LIGHT_LIMIT = 0.4;

/** Minimum light share for a leading blank-tab picture in an opening by address to be left out (99.9 %). */
export const BLANK_TAB_LIGHT_LIMIT = 0.999;

function bytesPerPixel(colorType) {
  if (colorType === 0) return 1; // grayscale
  if (colorType === 2) return 3; // RGB
  if (colorType === 4) return 2; // grayscale + alpha
  if (colorType === 6) return 4; // RGBA
  throw new Error(`Unsupported PNG colour type: ${colorType}`);
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

/**
 * Decodes an 8-bit non-interlaced PNG buffer and returns the share of light pixels in [0, 1].
 * Uses the same perceived-luminance threshold (>= 128) as `isDark` in `client/view.mjs`.
 * Throws on any corrupt, truncated, or unsupported PNG so a broken picture never counts as dark.
 */
export function lightShareOfPng(input) {
  const buf = Buffer.isBuffer(input) ? input : (input instanceof Uint8Array ? Buffer.from(input.buffer, input.byteOffset, input.byteLength) : null);
  if (!buf || buf.length < 33 || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error('Not a valid PNG file');
  }

  let offset = 8;
  let width = 0, height = 0, bitDepth = 0, colorType = -1;
  let sawIhdr = false, sawIend = false;
  const idat = [];

  while (offset < buf.length) {
    if (offset + 12 > buf.length) throw new Error('Truncated PNG chunk header');
    const length = buf.readUInt32BE(offset);
    const type = buf.toString('ascii', offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > buf.length) throw new Error(`Truncated PNG chunk ${type}`);

    const expectedCrc = buf.readUInt32BE(dataEnd);
    const actualCrc = crc32(buf.subarray(offset + 4, dataEnd)) >>> 0;
    if (actualCrc !== expectedCrc) throw new Error(`Bad CRC in PNG chunk ${type}`);

    const data = buf.subarray(dataStart, dataEnd);
    if (!sawIhdr) {
      if (type !== 'IHDR' || length !== 13) throw new Error('PNG must start with a 13-byte IHDR chunk');
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      const compression = data[10], filterMethod = data[11], interlace = data[12];
      if (width === 0 || height === 0) throw new Error('PNG has zero width or height');
      if (bitDepth !== 8) throw new Error(`Unsupported PNG bit depth: ${bitDepth}`);
      if (compression !== 0 || filterMethod !== 0 || interlace !== 0) {
        throw new Error(`Unsupported PNG header flags: compression=${compression} filter=${filterMethod} interlace=${interlace}`);
      }
      bytesPerPixel(colorType);
      sawIhdr = true;
    } else if (type === 'IHDR') {
      throw new Error('Duplicate IHDR chunk in PNG');
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      if (length !== 0) throw new Error('Invalid IEND chunk length');
      sawIend = true;
      offset = dataEnd + 4;
      break;
    }
    offset = dataEnd + 4;
  }

  if (!sawIhdr || !sawIend || idat.length === 0) throw new Error('Incomplete PNG file');
  if (offset !== buf.length) throw new Error('Trailing bytes after PNG IEND chunk');

  const bpp = bytesPerPixel(colorType);
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * bpp;
  const expectedBytes = height * (stride + 1);
  if (raw.length !== expectedBytes) {
    throw new Error(`Unexpected inflated PNG size: got ${raw.length}, expected ${expectedBytes}`);
  }

  const prev = new Uint8Array(stride);
  const curr = new Uint8Array(stride);
  let light = 0;

  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1);
    const filter = raw[rowStart];
    if (filter > 4) throw new Error(`Invalid PNG filter byte ${filter} on row ${y}`);

    for (let x = 0; x < stride; x++) {
      const f = raw[rowStart + 1 + x];
      const a = x >= bpp ? curr[x - bpp] : 0;
      const b = prev[x];
      const c = x >= bpp ? prev[x - bpp] : 0;
      let val;
      if (filter === 0) val = f;
      else if (filter === 1) val = (f + a) & 0xff;
      else if (filter === 2) val = (f + b) & 0xff;
      else if (filter === 3) val = (f + ((a + b) >> 1)) & 0xff;
      else val = (f + paeth(a, b, c)) & 0xff;
      curr[x] = val;
    }

    for (let x = 0; x < stride; x += bpp) {
      let r, g, b, alpha = 255;
      if (colorType === 0) {
        r = g = b = curr[x];
      } else if (colorType === 2) {
        r = curr[x]; g = curr[x + 1]; b = curr[x + 2];
      } else if (colorType === 4) {
        r = g = b = curr[x]; alpha = curr[x + 1];
      } else {
        r = curr[x]; g = curr[x + 1]; b = curr[x + 2]; alpha = curr[x + 3];
      }
      if (alpha < 255) {
        // Composite over white so transparent pixels never count as dark.
        const inv = 255 - alpha;
        r = (r * alpha + 255 * inv) / 255;
        g = (g * alpha + 255 * inv) / 255;
        b = (b * alpha + 255 * inv) / 255;
      }
      if (0.299 * r + 0.587 * g + 0.114 * b >= 128) light++;
    }
    prev.set(curr);
  }

  return light / (width * height);
}

/**
 * Tracks light-pixel shares across all different pictures of a dark opening.
 * In openings by address (`how === 'address'`), leading pictures with >= 99.9 % light pixels
 * (the blank tab before the app starts) are left out; from the first other picture on, every
 * picture counts. In openings by click, nothing is left out.
 */
export function createOpeningPictureJudge({
  how,
  limit = DARK_OPENING_LIGHT_LIMIT,
  blankLimit = BLANK_TAB_LIGHT_LIMIT,
} = {}) {
  let started = false;
  let blankSkipped = 0;
  let judged = 0;
  let highestLightShare = null;
  const problems = [];

  return {
    add(bytes, { number, elapsedMs }) {
      const share = lightShareOfPng(bytes);
      if (how === 'address' && !started && share >= blankLimit) {
        blankSkipped++;
        return { skipped: true, share, tooLight: false };
      }
      started = true;
      judged++;
      if (highestLightShare === null || share > highestLightShare) highestLightShare = share;
      const tooLight = share > limit;
      if (tooLight) problems.push({ number, elapsedMs, share });
      return { skipped: false, share, tooLight };
    },
    summary() {
      return {
        judged,
        blankSkipped,
        highestLightShare,
        highestLightPercent: highestLightShare === null ? null : Number((highestLightShare * 100).toFixed(2)),
        problems: problems.map(item => ({ ...item })),
      };
    },
    problemLines(label) {
      const pctLimit = Math.round(limit * 100);
      return problems.map(item =>
        `${label}: picture #${item.number} at ${item.elapsedMs}ms was ${(item.share * 100).toFixed(1)}% light (above ${pctLimit}%)`,
      );
    },
  };
}
