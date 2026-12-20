// Shrinks a Radiance .hdr panorama, for the built-in sample, and writes a tone-mapped PNG preview next to it.
// Usage: node tools/shrink-hdr.ts <in.hdr> <out.hdr> [maxWidth=2048]
import fs from 'node:fs';
import { zlibSync } from 'fflate';
import { decodeHdr, toneMap, type Hdr } from '../src/hdr.ts';

const [src, dst, maxW = '2048'] = process.argv.slice(2);
const t0 = performance.now();
const hdr = decodeHdr(new Uint8Array(fs.readFileSync(src)), +maxW);
console.log(`decoded ${src}: ${hdr.w} x ${hdr.h}, log-average ${hdr.logAvg.toFixed(4)}, ${Math.round(performance.now() - t0)} ms`);

/** Radiance file with run-length encoded scanlines. */
function encodeHdr(h: Hdr) {
  const parts: number[] = [];
  const head = `#?RADIANCE\nFORMAT=32-bit_rle_rgbe\n\n-Y ${h.h} +X ${h.w}\n`;
  for (const ch of head) parts.push(ch.charCodeAt(0));
  for (let y = 0; y < h.h; y++) {
    parts.push(2, 2, h.w >> 8, h.w & 255);
    for (let c = 0; c < 4; c++) {
      const v = (x: number) => h.rgbe[(y * h.w + x) * 4 + c];
      let x = 0;
      while (x < h.w) {
        // a run of 3 or more: (128 + n, value); otherwise literals until the next run
        let run = 1;
        while (x + run < h.w && run < 127 && v(x + run) === v(x)) run++;
        if (run >= 3) { parts.push(128 + run, v(x)); x += run; continue; }
        const start = x;
        while (x < h.w && x - start < 128) {
          let r = 1;
          while (x + r < h.w && r < 3 && v(x + r) === v(x)) r++;
          if (r >= 3) break;
          x++;
        }
        parts.push(x - start);
        for (let i = start; i < x; i++) parts.push(v(i));
      }
    }
  }
  return Uint8Array.from(parts);
}

function png(w: number, h: number, rgba: Uint8ClampedArray) {
  const raw = new Uint8Array((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) raw.set(rgba.subarray(y * w * 4, (y + 1) * w * 4), y * (w * 4 + 1) + 1);
  const crcT = new Uint32Array(256).map((_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c; });
  const chunk = (type: string, data: Uint8Array) => {
    const b = new Uint8Array(12 + data.length), dv = new DataView(b.buffer);
    dv.setUint32(0, data.length);
    for (let i = 0; i < 4; i++) b[4 + i] = type.charCodeAt(i);
    b.set(data, 8);
    let c = 0xffffffff;
    for (let i = 4; i < 8 + data.length; i++) c = crcT[(c ^ b[i]) & 255] ^ (c >>> 8);
    dv.setUint32(8 + data.length, (c ^ 0xffffffff) >>> 0);
    return b;
  };
  const ihdr = new Uint8Array(13), dv = new DataView(ihdr.buffer);
  dv.setUint32(0, w); dv.setUint32(4, h); ihdr.set([8, 6, 0, 0, 0], 8);
  const parts = [Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlibSync(raw)), chunk('IEND', new Uint8Array(0))];
  return Buffer.concat(parts);
}

const bytes = encodeHdr(hdr);
fs.writeFileSync(dst, bytes);
const back = decodeHdr(bytes, 1e9);
let diff = 0;
for (let i = 0; i < back.rgbe.length; i++) if (back.rgbe[i] !== hdr.rgbe[i]) diff++;
console.log(`wrote ${dst}: ${(bytes.length / 1e6).toFixed(1)} MB, read back ${back.w} x ${back.h}, ${diff} bytes differ`);
const prev = dst.replace(/\.hdr$/, '-preview.png');
fs.writeFileSync(prev, png(hdr.w, hdr.h, toneMap(hdr, 0, 'filmic')));
console.log(`preview ${prev}`);
