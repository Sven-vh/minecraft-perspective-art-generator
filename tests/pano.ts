// 360° pictures: the sample .hdr panorama through every layout. Checks coverage, that no two blocks share a place,
// and that the seams between cube faces look like the rest of the picture.
// Usage: node tests/pano.ts [pngDir]   (pngDir: also write the stitched in-game panoramas there)
import fs from 'node:fs';
import { zlibSync } from 'fflate';
import { decodeHdr, toneMap } from '../src/hdr.ts';
import { generatePano, faceCams, dirToUv } from '../src/core/pano.ts';
import { DEFAULTS, PRESETS, clone } from '../src/settings.ts';

const outDir = process.argv[2];
const pal = JSON.parse(fs.readFileSync(new URL('../src/palette/blocks.json', import.meta.url), 'utf8'));
const blocks = pal.blocks.filter((b: { cat: string }) => ['concrete', 'wool', 'terracotta', 'planks', 'stone', 'nature', 'ocean'].includes(b.cat));
const hdr = decodeHdr(new Uint8Array(fs.readFileSync(new URL('../public/samples/panorama.hdr', import.meta.url))), 4096);
const img = { data: new Uint8ClampedArray(toneMap(hdr, 0, 'filmic')), w: hdr.w, h: hdr.h };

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
  return Buffer.concat([Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlibSync(raw)), chunk('IEND', new Uint8Array(0))]);
}

let failed = 0;
// the face cameras and the panorama mapping agree: each face's middle is the panorama point in that direction
{
  const cams = faceCams(30, 'stand');
  const want: [number, number][] = [[0.5, 0.5], [0.75, 0.5], [0, 0.5], [0.25, 0.5], [-1, 0], [-1, 1]];
  let bad = '';
  cams.forEach((c, k) => {
    const [u, v] = dirToUv(c.f, 30);
    if (want[k][0] >= 0 && Math.min(Math.abs(u - want[k][0]), Math.abs(u - want[k][0] - 1), Math.abs(u - want[k][0] + 1)) > 1e-9) bad += ` face ${k} u=${u}`;
    if (Math.abs(v - want[k][1]) > 1e-9) bad += ` face ${k} v=${v}`;
    // right-handed screens: r x u points back at the viewer (-f)
    const r = c.r, u2 = c.u, f = c.f;
    const cr = [r[1] * u2[2] - r[2] * u2[1], r[2] * u2[0] - r[0] * u2[2], r[0] * u2[1] - r[1] * u2[0]];
    if (Math.abs(cr[0] + f[0]) + Math.abs(cr[1] + f[1]) + Math.abs(cr[2] + f[2]) > 1e-9) bad += ` face ${k} handedness`;
  });
  console.log(`${bad ? 'FAIL' : 'ok  '} cube face cameras line up with the panorama${bad}`);
  if (bad) failed++;
}

for (const preset of PRESETS.filter(p => p.key !== 'floor')) {
  const s = clone(DEFAULTS);
  preset.apply(s.layout, s.view);
  s.image.pano = true;
  s.view.yaw = 30;
  const r = generatePano({ id: 1, img, settings: s, blocks });
  const keys = new Set<string>();
  for (let i = 0; i < r.count; i++) keys.add(`${r.pos[i * 3]},${r.pos[i * 3 + 1]},${r.pos[i * 3 + 2]}`);
  // colour difference between the stitched in-game view and the panorama, near the cube edges and elsewhere
  const W = r.rw, H = r.rh;
  const cams = faceCams(s.view.yaw, 'stand');
  let seamD = 0, seamN = 0, restD = 0, restN = 0, holes = 0;
  for (let j = 0; j < H; j++) for (let i = 0; i < W; i++) {
    const yw = (s.view.yaw + ((i + 0.5) / W - 0.5) * 360) * Math.PI / 180, pt = ((j + 0.5) / H - 0.5) * Math.PI;
    const d = [-Math.sin(yw) * Math.cos(pt), -Math.sin(pt), Math.cos(yw) * Math.cos(pt)];
    const dots = cams.map(c => d[0] * c.f[0] + d[1] * c.f[1] + d[2] * c.f[2]).sort((a, b) => b - a);
    const seam = dots[0] - dots[1] < 0.02;
    const o = (j * W + i) * 4;
    if (!r.render[o + 3]) { holes++; continue; }
    const e = Math.abs(r.render[o] - r.target[o]) + Math.abs(r.render[o + 1] - r.target[o + 1]) + Math.abs(r.render[o + 2] - r.target[o + 2]);
    if (seam) { seamD += e; seamN++; } else { restD += e; restN++; }
  }
  const seamE = seamD / seamN, restE = restD / restN;
  const sky = preset.key !== 'room';
  const ok = !r.error && r.count > 0 && keys.size === r.count && (!sky || r.stats.coverage > 0.97) && seamE < restE * 1.6 + 6;
  if (!ok) failed++;
  const size = r.max.map((v, i) => v - r.min[i] + 1).join('x');
  console.log(`${ok ? 'ok  ' : 'FAIL'} 360 ${preset.key.padEnd(7)} blocks ${String(r.count).padStart(7)}  coverage ${(r.stats.coverage * 100).toFixed(1)}%  dE ${r.stats.deltaE.toFixed(1)}  holes ${(holes / (W * H) * 100).toFixed(2)}%  seam/rest error ${seamE.toFixed(1)}/${restE.toFixed(1)}  size ${size}  ${Math.round(r.stats.ms)} ms${r.error ? '  ' + r.error : ''}${keys.size !== r.count ? '  DUPLICATES' : ''}`);
  if (outDir) {
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(`${outDir}/pano-${preset.key}.png`, png(W, H, r.render));
    if (preset.key === 'shards') fs.writeFileSync(`${outDir}/pano-target.png`, png(W, H, r.target));
  }
}
process.exitCode = failed ? 1 : 0;
