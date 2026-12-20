// Runs the generator in Node on a synthetic picture for every layout mode and checks the result.
// Usage: npm test
import fs from 'node:fs';
import { generate } from '../src/core/generate.ts';
import { DEFAULTS, PRESETS, clone, type Settings } from '../src/settings.ts';

const pal = JSON.parse(fs.readFileSync(new URL('../src/palette/blocks.json', import.meta.url), 'utf8'));
const blocks = pal.blocks.filter((b: { cat: string }) => ['concrete', 'wool', 'terracotta', 'planks', 'stone'].includes(b.cat));

// 256x256 picture: red disc with a white ring and a blue square, transparent background
const W = 256, H = 256;
const data = new Uint8ClampedArray(W * H * 4);
for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
  const o = (y * W + x) * 4;
  const d = Math.hypot(x - 128, y - 128);
  if (d < 110) {
    const ring = d > 80 && d < 95;
    const sq = Math.abs(x - 128) < 30 && Math.abs(y - 128) < 30;
    const c = sq ? [40, 70, 200] : ring ? [240, 240, 240] : [200, 40, 40];
    data.set([...c, 255], o);
  }
}

let failed = 0;
for (const preset of PRESETS) {
  const s: Settings = clone(DEFAULTS);
  preset.apply(s.layout, s.view);
  const r = generate({ id: 1, img: { data, w: W, h: H }, settings: s, blocks });
  const st = r.stats;
  const ok = !r.error && r.count > 0 && st.coverage > 0.97 && st.deltaE < 20;
  if (!ok) failed++;
  console.log(
    `${ok ? 'ok  ' : 'FAIL'} ${preset.key.padEnd(7)} blocks ${String(r.count).padStart(6)}  coverage ${(st.coverage * 100).toFixed(1)}%  dE ${st.deltaE.toFixed(1)}  spill ${(st.spill * 100).toFixed(1)}%  grid ${st.gridW}x${st.gridH}  size ${r.max.map((v, i) => v - r.min[i] + 1).join('x')}  ${st.ms.toFixed(0)} ms${r.error ? '  ' + r.error : ''}`,
  );
}

// Determinism: the same seed gives the same build.
{
  const a = generate({ id: 1, img: { data, w: W, h: H }, settings: clone(DEFAULTS), blocks });
  const b = generate({ id: 2, img: { data, w: W, h: H }, settings: clone(DEFAULTS), blocks });
  const same = a.count === b.count && a.pos.every((v, i) => v === b.pos[i]);
  console.log(`${same ? 'ok  ' : 'FAIL'} same seed gives the same build`);
  if (!same) failed++;
}

process.exitCode = failed ? 1 : 0;
