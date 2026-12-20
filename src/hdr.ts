// Radiance .hdr (RGBE) pictures: decoding, shrinking while decoding, and tone mapping to an ordinary picture.
// Big panoramas (7k x 3.6k is common) are box-filtered down while the scanlines are read, so the float data of the
// full picture is never in memory at once. The result is kept as RGBE again: 4 bytes a pixel.

export interface Hdr {
  w: number;
  h: number;
  rgbe: Uint8Array; // r, g, b, shared exponent per pixel, rows top to bottom
  logAvg: number; // log-average luminance, for automatic exposure
}

export type ToneMap = 'filmic' | 'soft' | 'clip';

/** True when the bytes start like a Radiance file. */
export const isHdr = (b: Uint8Array) => b.length > 10 && b[0] === 0x23 && b[1] === 0x3f && (String.fromCharCode(...b.subarray(2, 10)) === 'RADIANCE' || String.fromCharCode(...b.subarray(2, 5)) === 'RGB');

/** Decodes a Radiance file, shrunk by a whole factor so the width is at most maxW. */
export function decodeHdr(buf: Uint8Array, maxW = 4096): Hdr {
  let p = 0;
  const line = () => {
    let s = '';
    while (p < buf.length && buf[p] !== 0x0a) s += String.fromCharCode(buf[p++]);
    p++;
    return s;
  };
  const magic = line();
  if (!magic.startsWith('#?')) throw new Error('not a Radiance .hdr file');
  for (;;) {
    const l = line();
    if (p >= buf.length) throw new Error('the .hdr header never ends');
    if (l === '') break;
    if (l.startsWith('FORMAT=') && !l.includes('32-bit_rle_rgbe')) throw new Error(`unsupported .hdr format (${l.slice(7)})`);
  }
  const res = line().trim().match(/^([-+])Y\s+(\d+)\s+([-+])X\s+(\d+)$/);
  if (!res) throw new Error('unsupported .hdr orientation');
  const H = +res[2], W = +res[4], flipY = res[1] === '+', flipX = res[3] === '-';
  if (!W || !H) throw new Error('empty .hdr picture');

  const k = Math.max(1, Math.ceil(W / maxW));
  const w = Math.floor(W / k), h = Math.floor(H / k);
  const out = new Uint8Array(w * h * 4);
  const acc = new Float32Array(w * 3);
  const row = new Uint8Array(W * 4);
  let logSum = 0;

  const readRow = () => {
    // new run-length encoding: 2, 2, width (big-endian), then each channel on its own
    if (W >= 8 && W < 32768 && buf[p] === 2 && buf[p + 1] === 2 && ((buf[p + 2] << 8) | buf[p + 3]) === W && !(buf[p + 2] & 0x80)) {
      p += 4;
      for (let c = 0; c < 4; c++) {
        let x = 0;
        while (x < W) {
          if (p >= buf.length) throw new Error('the .hdr file is cut short');
          let n = buf[p++];
          if (n > 128) {
            n -= 128;
            const v = buf[p++];
            for (let i = 0; i < n && x < W; i++) row[(x++) * 4 + c] = v;
          } else {
            for (let i = 0; i < n && x < W; i++) row[(x++) * 4 + c] = buf[p++];
          }
        }
      }
      return;
    }
    // flat pixels, with the old (1, 1, 1, count) repeats
    let x = 0, shift = 0;
    while (x < W) {
      if (p + 4 > buf.length) throw new Error('the .hdr file is cut short');
      if (buf[p] === 1 && buf[p + 1] === 1 && buf[p + 2] === 1 && x > 0) {
        const n = buf[p + 3] << shift;
        for (let i = 0; i < n && x < W; i++, x++) row.copyWithin(x * 4, (x - 1) * 4, x * 4);
        shift += 8;
        p += 4;
        continue;
      }
      row.set(buf.subarray(p, p + 4), x * 4);
      p += 4; x++; shift = 0;
    }
  };

  for (let y = 0; y < H; y++) {
    readRow();
    const oy = Math.floor((flipY ? H - 1 - y : y) / k);
    if (oy >= h) continue;
    for (let x = 0; x < w * k; x++) {
      const sx = flipX ? W - 1 - x : x;
      const e = row[sx * 4 + 3];
      if (!e) continue;
      const f = 2 ** (e - 136); // mantissa / 256 * 2^(e - 128)
      const o = Math.floor(x / k) * 3;
      acc[o] += row[sx * 4] * f; acc[o + 1] += row[sx * 4 + 1] * f; acc[o + 2] += row[sx * 4 + 2] * f;
    }
    // the last source row of an output row: write it out
    if ((flipY ? (H - 1 - y) % k === 0 : (y + 1) % k === 0)) {
      const n = 1 / (k * k);
      for (let x = 0; x < w; x++) {
        const r = acc[x * 3] * n, g = acc[x * 3 + 1] * n, b = acc[x * 3 + 2] * n;
        encodeRgbe(r, g, b, out, (oy * w + x) * 4);
        logSum += Math.log(1e-4 + 0.2126 * r + 0.7152 * g + 0.0722 * b);
      }
      acc.fill(0);
    }
  }
  return { w, h, rgbe: out, logAvg: Math.exp(logSum / (w * h)) };
}

export function encodeRgbe(r: number, g: number, b: number, out: Uint8Array, o: number) {
  const m = Math.max(r, g, b);
  if (m < 1e-32) { out[o] = out[o + 1] = out[o + 2] = out[o + 3] = 0; return; }
  const e = Math.ceil(Math.log2(m + 1e-38) + 1e-9);
  const f = 256 / 2 ** e;
  out[o] = Math.min(255, Math.floor(r * f)); out[o + 1] = Math.min(255, Math.floor(g * f)); out[o + 2] = Math.min(255, Math.floor(b * f)); out[o + 3] = e + 128;
}

const aces = (x: number) => Math.max(0, (x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14));
const toSrgb = (v: number) => (v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055);

/** The exposure scale for an exposure setting in stops: 0 puts the picture's log-average at mid grey. */
export const exposureScale = (hdr: Hdr, ev: number) => (0.18 / Math.max(1e-6, hdr.logAvg)) * 2 ** ev;

/** Tone-mapped sRGB pixels (alpha 255). */
export function toneMap(hdr: Hdr, ev: number, op: ToneMap): Uint8ClampedArray<ArrayBuffer> {
  const scale = exposureScale(hdr, ev);
  // a lookup per exponent and mantissa would be faster still; this is ~50 ms for 4k x 2k
  const lut = new Uint8ClampedArray(4096);
  for (let i = 0; i < 4096; i++) lut[i] = Math.round(toSrgb(i / 4095) * 255);
  const curve = op === 'filmic' ? aces : op === 'soft' ? (x: number) => x / (1 + x) : (x: number) => x;
  const n = hdr.w * hdr.h, src = hdr.rgbe, out = new Uint8ClampedArray(n * 4);
  for (let i = 0; i < n; i++) {
    const o = i * 4, e = src[o + 3];
    out[o + 3] = 255;
    if (!e) continue;
    const f = 2 ** (e - 136) * scale;
    for (let c = 0; c < 3; c++) out[o + c] = lut[Math.round(Math.min(1, curve(src[o + c] * f)) * 4095)];
  }
  return out;
}
