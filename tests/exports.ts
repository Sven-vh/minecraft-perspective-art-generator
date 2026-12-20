// Round-trip check of the Minecraft exports: decode each file and compare the blocks with the build.
// Usage: node tests/exports.ts
import { gunzipSync, unzipSync, strFromU8 } from 'fflate';
import { PART_CELLS, chunkCount, densePlan, forceTiles, exportDatapack, exportLitematic, exportSchem, exportStructure, exportMcfunction, type Build } from '../src/export/formats.ts';
import { LATEST, VERSIONS, cmpVersion, versionById, versionOptions } from '../src/export/versions.ts';
import { DEFAULTS } from '../src/settings.ts';
import { ANIM_DEFAULTS, planAnimation } from '../src/export/animate.ts';
import { tpLine } from '../src/export/formats.ts';
import { eyeOf, pastedBlock } from '../src/core/camera.ts';
import { parseFacing } from '../src/facing.ts';

// ---- tiny NBT reader ----
type Val = number | bigint | string | Uint8Array | Int32Array | BigInt64Array | Val[] | { [k: string]: Val };
function readNbt(buf: Uint8Array): { name: string; value: Record<string, Val> } {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let p = 0;
  const dec = new TextDecoder();
  const s = () => { const n = dv.getUint16(p); p += 2; const v = dec.decode(buf.subarray(p, p + n)); p += n; return v; };
  const pay = (t: number): Val => {
    switch (t) {
      case 1: return dv.getInt8(p++);
      case 2: { const v = dv.getInt16(p); p += 2; return v; }
      case 3: { const v = dv.getInt32(p); p += 4; return v; }
      case 4: { const v = dv.getBigInt64(p); p += 8; return v; }
      case 5: { const v = dv.getFloat32(p); p += 4; return v; }
      case 6: { const v = dv.getFloat64(p); p += 8; return v; }
      case 7: { const n = dv.getInt32(p); p += 4; const v = buf.slice(p, p + n); p += n; return v; }
      case 8: return s();
      case 9: { const et = buf[p++]; const n = dv.getInt32(p); p += 4; const a: Val[] = []; for (let i = 0; i < n; i++) a.push(pay(et)); return a; }
      case 10: { const o: Record<string, Val> = {}; for (;;) { const tt = buf[p++]; if (!tt) return o; const k = s(); o[k] = pay(tt); } }
      case 11: { const n = dv.getInt32(p); p += 4; const a = new Int32Array(n); for (let i = 0; i < n; i++, p += 4) a[i] = dv.getInt32(p); return a; }
      case 12: { const n = dv.getInt32(p); p += 4; const a = new BigInt64Array(n); for (let i = 0; i < n; i++, p += 8) a[i] = dv.getBigInt64(p); return a; }
    }
    throw new Error('bad tag ' + t);
  };
  if (buf[p++] !== 10) throw new Error('root is not a compound');
  const name = s();
  return { name, value: pay(10) as Record<string, Val> };
}

// ---- a scattered test build: 300 blocks of 5 kinds around the feet ----
const ids = ['white_concrete', 'red_wool', 'oak_planks', 'stone', 'gold_block'];
const want = new Map<string, string>();
const pos: number[] = [], block: number[] = [];
let seed = 42;
const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
while (want.size < 300) {
  const x = Math.floor(rnd() * 41) - 20, y = Math.floor(rnd() * 30) + 2, z = Math.floor(rnd() * 35) + 3;
  const k = `${x},${y},${z}`;
  if (want.has(k)) continue;
  const b = Math.floor(rnd() * ids.length);
  want.set(k, ids[b]);
  pos.push(x, y, z); block.push(b);
}
want.set('0,-1,0', 'polished_andesite'); // platform
const build: Build = { count: block.length, pos: Int32Array.from(pos), block: Uint16Array.from(block), ids };
const opts = { name: 'test_art', version: versionById('1.21.11'), yaw: 12.5, pitch: -25, fov: 70, platform: 'polished_andesite', author: 'test' };

let failed = 0;
const check = (label: string, got: Map<string, string>) => {
  let bad = 0;
  for (const [k, v] of want) if (got.get(k) !== v) bad++;
  const extra = [...got.keys()].filter(k => !want.has(k)).length;
  const ok = !bad && !extra;
  if (!ok) failed++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}: ${got.size} blocks, ${bad} wrong/missing, ${extra} extra`);
};
const strip = (id: string) => id.replace('minecraft:', '');

// Sponge v2: block (x,y,z) of the box lands at player + WEOffset + (x,y,z)
function readSchem(file: Uint8Array) {
  const f = readNbt(gunzipSync(file));
  const r = f.value;
  const m = r.Metadata as Record<string, number>;
  const W = r.Width as number, H = r.Height as number, L = r.Length as number;
  const pal = Object.fromEntries(Object.entries(r.Palette as Record<string, number>).map(([k, v]) => [v, strip(k)]));
  const data = r.BlockData as Uint8Array;
  const got = new Map<string, string>();
  let i = 0, idx = 0;
  while (i < data.length) {
    let v = 0, sh = 0, b;
    do { b = data[i++]; v |= (b & 127) << sh; sh += 7; } while (b & 128);
    if (pal[v] !== 'air') {
      const x = idx % W, z = Math.floor(idx / W) % L, y = Math.floor(idx / (W * L));
      got.set(`${x + m.WEOffsetX},${y + m.WEOffsetY},${z + m.WEOffsetZ}`, pal[v]);
    }
    idx++;
  }
  return { f, r, W, H, L, cells: idx, got, pal: Object.keys(pal).length };
}
{
  const { f, r, W, H, L, cells, got } = readSchem((await exportSchem(build, opts)).data);
  console.log(`     schem root "${f.name}", v${r.Version}, DataVersion ${r.DataVersion}, ${W}x${H}x${L}, cells ${cells} of ${W * H * L}`);
  if (f.name !== 'Schematic' || cells !== W * H * L) failed++;
  check('WorldEdit .schem', got);
}

// Litematica: region min corner lands at player + Position
function readLitematic(file: Uint8Array) {
  const r = readNbt(gunzipSync(file)).value;
  const reg = Object.values(r.Regions as Record<string, Record<string, Val>>)[0];
  const P = reg.Position as Record<string, number>, S = reg.Size as Record<string, number>;
  const pal = (reg.BlockStatePalette as Record<string, string>[]).map(e => strip(e.Name));
  const longsArr = reg.BlockStates as BigInt64Array;
  const bits = Math.max(2, 32 - Math.clz32(pal.length - 1));
  const mask = (1 << bits) - 1;
  // the long array as little-endian 32-bit words: the bit stream, low bits first
  const words = new Uint32Array(longsArr.length * 2 + 1);
  for (let k = 0; k < longsArr.length; k++) {
    words[k * 2] = Number(BigInt.asUintN(32, longsArr[k]));
    words[k * 2 + 1] = Number(BigInt.asUintN(32, longsArr[k] >> 32n));
  }
  const got = new Map<string, string>();
  const vol = S.x * S.y * S.z;
  for (let i = 0; i < vol; i++) {
    const bit = i * bits, w = Math.floor(bit / 32), off = bit % 32;
    let v = words[w] >>> off;
    if (off + bits > 32) v |= words[w + 1] << (32 - off);
    const id = pal[v & mask];
    if (id !== 'air') {
      const x = i % S.x, z = Math.floor(i / S.x) % S.z, y = Math.floor(i / (S.x * S.z));
      got.set(`${x + P.x},${y + P.y},${z + P.z}`, id);
    }
  }
  return { r, pal, bits, longs: longsArr.length, vol, got };
}
{
  const { r, pal, bits, longs, vol, got } = readLitematic((await exportLitematic(build, opts)).data);
  console.log(`     litematic v${r.Version}.${r.SubVersion}, data ${r.MinecraftDataVersion}, palette ${pal.length} (${bits} bits), longs ${longs}`);
  if (pal[0] !== 'air' || longs !== Math.ceil((vol * bits) / 64)) failed++;
  check('Litematica .litematic', got);
}

// Streamed a layer at a time: a box of 9 million cells in 3 pieces, 300 kinds of block (two-byte varints, 9 bits)
{
  const many = Array.from({ length: 300 }, (_, k) => `test_block_${k}`);
  const exp = new Map<string, string>();
  const p: number[] = [], bl: number[] = [];
  for (const [x, y, z] of [[-866, 0, 0], [866, 2, 1730], [0, 1, 865]]) { exp.set(`${x},${y},${z}`, many[0]); p.push(x, y, z); bl.push(0); }
  while (exp.size < 6000) {
    const x = Math.floor(rnd() * 1733) - 866, y = Math.floor(rnd() * 3), z = Math.floor(rnd() * 1731), k = `${x},${y},${z}`;
    if (exp.has(k)) continue;
    const b = Math.floor(rnd() * many.length);
    exp.set(k, many[b]); p.push(x, y, z); bl.push(b);
  }
  const wide: Build = { count: bl.length, pos: Int32Array.from(p), block: Uint16Array.from(bl), ids: many };
  const o = { ...opts, platform: '' };
  const same = (got: Map<string, string>) => got.size === exp.size && [...exp].every(([k, v]) => got.get(k) === v);
  const sc = readSchem((await exportSchem(wide, o)).data);
  const li = readLitematic((await exportLitematic(wide, o)).data);
  const ok = same(sc.got) && same(li.got) && sc.cells === 1733 * 3 * 1731 && li.bits === 9;
  if (!ok) failed++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} Streamed ${sc.W}x${sc.H}x${sc.L} box, ${sc.pal} kinds: .schem ${sc.got.size} blocks, .litematic ${li.got.size} blocks (${li.bits} bits), want ${exp.size}`);
}

// Structure + datapack: placed at ~min from the aligned feet block
{
  const zip = unzipSync(exportDatapack(build, opts).data);
  const mc = JSON.parse(strFromU8(zip['pack.mcmeta']));
  const fn = strFromU8(zip['data/perspective/function/test_art_load.mcfunction']);
  const at = fn.match(/place template perspective:test_art ~(-?\d*) ~(-?\d*) ~(-?\d*)/)!;
  const off = [Number(at[1]), Number(at[2]), Number(at[3])];
  const st = readNbt(gunzipSync(zip['data/perspective/structure/test_art.nbt'])).value;
  const pal = (st.palette as Record<string, string>[]).map(e => strip(e.Name));
  const got = new Map<string, string>();
  for (const b of st.blocks as Record<string, Val>[]) {
    const p = b.pos as number[];
    got.set(`${p[0] + off[0]},${p[1] + off[1]},${p[2] + off[2]}`, pal[b.state as number]);
  }
  console.log(`     datapack files: ${Object.keys(zip).length}, pack ${JSON.stringify(mc.pack)}`);
  console.log(`     function: ${fn.split('\n')[2]}`);
  check('Datapack structure', got);
  const plain = readNbt(gunzipSync(exportStructure(build, opts).data)).value;
  if ((plain.blocks as unknown[]).length !== want.size) { failed++; console.log('FAIL plain .nbt block count'); }
}

// mcfunction: relative setblock/fill commands
{
  const text = strFromU8(exportMcfunction(build, opts).data);
  const got = new Map<string, string>();
  const num = (s: string) => (s === '~' ? 0 : Number(s.slice(1)));
  for (const line of text.split('\n')) {
    let m = line.match(/^setblock (\S+) (\S+) (\S+) (\S+)$/);
    if (m) { got.set(`${num(m[1])},${num(m[2])},${num(m[3])}`, strip(m[4])); continue; }
    m = line.match(/^fill (\S+) (\S+) (\S+) (\S+) \S+ \S+ (\S+)$/);
    if (m) for (let x = num(m[1]); x <= num(m[4]); x++) got.set(`${x},${num(m[2])},${num(m[3])}`, strip(m[5]));
  }
  check('Commands .mcfunction', got);
}

// Datapack chunk loading: /place template needs every chunk under the structure (and the block past its far corner)
// loaded, so the function force-loads them, retries the placing, then releases the same areas.
{
  const zip = unzipSync(exportDatapack(build, opts).data);
  const fn = (n: string) => strFromU8(zip[`data/perspective/function/${n}.mcfunction`] || new Uint8Array());
  const main = fn('test_art'), load = fn('test_art_load'), built = fn('test_art_built');
  const adds = [...main.matchAll(/^execute align xyz run forceload add (.+)$/gm)].map(m => m[1]);
  const removes = [...built.matchAll(/^execute at @e\[type=marker,tag=pa_test_art,limit=1\] run forceload remove (.+)$/gm)].map(m => m[1]);
  let bad = '';
  if (!adds.length || adds.join('|') !== removes.join('|')) bad += ' add/remove differ';
  if (!/execute at @e\[type=marker,tag=pa_test_art,limit=1\] store success score #ok pa\.test_art run place template perspective:test_art ~/.test(load)) bad += ' load';
  if (!load.includes('schedule function perspective:test_art_load 5t') || !load.includes('run function perspective:test_art_built')) bad += ' retry';
  if (main.indexOf('summon marker') > main.indexOf('forceload add') || !main.trim().endsWith('function perspective:test_art_load')) bad += ' order';
  if (!fn('test_art_clear').includes('function perspective:test_art_clear_load') || !fn('test_art_clear_load').includes('place template perspective:test_art_clear ')) bad += ' clear';
  if (!fn('test_art_failed').includes('forceload remove')) bad += ' failed';
  console.log(`${bad ? 'FAIL' : 'ok  '} Datapack chunk loading: ${adds.length} forceload area(s), retried every 5 ticks${bad}`);
  if (bad) failed++;
}

// forceload areas for huge builds: every area within the 256-chunk limit wherever the spot is in its chunk, and
// together they cover the box plus one block
{
  let bad = '';
  const r = (s: string) => (s === '~' ? 0 : Number(s.slice(1)));
  for (const [min, size] of [[[-10, -86, -452], [426, 308, 453]], [[-3000, -5, -20], [6001, 300, 4100]], [[0, 0, 0], [1, 1, 1]]] as const) {
    const tiles = forceTiles(min, size).map(s => s.split(' ').map(r));
    for (const off of [0, 7, 15]) for (const [x1, z1, x2, z2] of tiles) {
      const cx = Math.floor((x2 + off) / 16) - Math.floor((x1 + off) / 16) + 1, cz = Math.floor((z2 + off) / 16) - Math.floor((z1 + off) / 16) + 1;
      if (cx * cz > 256) bad += ` ${cx}x${cz} chunks`;
    }
    for (const [x, z] of [[min[0], min[2]], [min[0] + size[0], min[2] + size[2]], [min[0] + size[0], min[2]], [min[0] + (size[0] >> 1), min[2] + (size[2] >> 1)]]) {
      if (!tiles.some(([x1, z1, x2, z2]) => x >= x1 && x <= x2 && z >= z1 && z <= z2)) bad += ` ${x},${z} not covered`;
    }
    if (chunkCount(size) < Math.ceil(size[0] / 16) * Math.ceil(size[2] / 16)) bad += ' chunk count';
  }
  console.log(`${bad ? 'FAIL' : 'ok  '} forceload areas stay within 16x16 chunks and cover the box${bad}`);
  if (bad) failed++;
}

// After building: teleport to the spot and/or turn, or neither. The _view function always does both.
{
  const cases: [boolean, boolean, string | null][] = [
    [true, true, 'execute align xyz run tp @s ~0.5 ~ ~0.5 12.5 -25'],
    [true, false, 'execute align xyz run tp @s ~0.5 ~ ~0.5'],
    [false, true, 'tp @s ~ ~ ~ 12.5 -25'],
    [false, false, null],
  ];
  let bad = '';
  for (const [move, turn, line] of cases) {
    const o = { ...opts, tp: { move, turn } };
    const mcf = strFromU8(exportMcfunction(build, o).data).split('\n');
    const zip = unzipSync(exportDatapack(build, o).data);
    const main = strFromU8(zip['data/perspective/function/test_art.mcfunction']).split('\n');
    const view = strFromU8(zip['data/perspective/function/test_art_view.mcfunction']);
    const tps = (ls: string[]) => ls.filter(l => /(^| run )tp @s/.test(l));
    for (const [what, ls] of [['mcfunction', mcf], ['datapack', main]] as const) {
      const got = tps(ls);
      if (line ? got.length !== 1 || got[0] !== line : got.length) bad += ` ${what} move=${move} turn=${turn}: ${JSON.stringify(got)}`;
    }
    if (!view.includes('execute align xyz run tp @s ~0.5 ~ ~0.5 12.5 -25')) bad += ' view';
  }
  console.log(`${bad ? 'FAIL' : 'ok  '} After building: teleport and turn on and off${bad}`);
  if (bad) failed++;
}

// A build far bigger than one file's box: the sparse formats store it whole, .schem and .litematic go out as parts
// with tight boxes around their own blocks, which line up from the same spot.
{
  const exp = new Map<string, string>([['0,-1,0', 'polished_andesite']]);
  const p: number[] = [], bl: number[] = [];
  for (const [cx, cy, cz] of [[0, 0, 5], [2400, 300, -2600], [-900, -60, 40], [1500, 100, 900]]) {
    for (let n = 0; n < 150; n++) {
      const x = cx + Math.floor(rnd() * 40), y = cy + Math.floor(rnd() * 20), z = cz + Math.floor(rnd() * 40), k = `${x},${y},${z}`;
      if (exp.has(k)) continue;
      const b = Math.floor(rnd() * ids.length);
      exp.set(k, ids[b]); p.push(x, y, z); bl.push(b);
    }
  }
  exp.set('-300,50,-1200', 'red_wool'); p.push(-300, 50, -1200); bl.push(1); // on its own, so it is a setblock
  const big: Build = { count: bl.length, pos: Int32Array.from(p), block: Uint16Array.from(bl), ids };
  const plan = densePlan(big, opts.platform);
  let bad = '';
  try {
    const zip = unzipSync(exportDatapack(big, opts).data);
    const st = readNbt(gunzipSync(zip['data/perspective/structure/test_art.nbt'])).value;
    if ((st.blocks as unknown[]).length !== exp.size) bad += ' datapack blocks';
    const mcf = strFromU8(exportMcfunction(big, opts).data);
    if (!mcf.includes('setblock ~-300 ~50 ~-1200 minecraft:red_wool')) bad += ' mcfunction';
  } catch (e) { bad += ' sparse threw: ' + (e as Error).message; }
  for (const [ext, f, read] of [['schem', exportSchem, readSchem], ['litematic', exportLitematic, readLitematic]] as const) {
    let ticks = 0;
    const file = await f(big, opts, () => { ticks++; });
    const zip = unzipSync(file.data);
    const names = Object.keys(zip).filter(n => n.endsWith('.' + ext)).sort((a, b) => parseInt(a.slice(9)) - parseInt(b.slice(9)));
    const got = new Map<string, string>();
    let biggest = 0;
    for (const n of names) {
      const part = read(zip[n]);
      for (const [k, v] of part.got) { if (got.has(k)) bad += ` ${ext} ${k} twice`; got.set(k, v); }
      biggest = Math.max(biggest, 'cells' in part ? part.cells : part.vol);
    }
    const howto = strFromU8(zip['how-to-paste.txt'] || new Uint8Array());
    if (file.filename !== `test_art-${ext}.zip` || file.parts?.length !== names.length || names.length !== plan.parts) bad += ` ${ext} files ${file.filename} ${names.length}/${file.parts?.length}/${plan.parts}`;
    if (names[0] !== `test_art-1.${ext}` || !howto.includes(`test_art-${names.length}`)) bad += ` ${ext} names ${names[0]}`;
    if (biggest > PART_CELLS) bad += ` ${ext} part of ${biggest} cells`;
    if (got.size !== exp.size || [...exp].some(([k, v]) => got.get(k) !== v)) bad += ` ${ext} ${got.size} of ${exp.size} blocks`;
    if (ext === 'schem') console.log(`     ${plan.box.join('x')} box (${Math.round(plan.cells / 1e6)} million cells) in ${names.length} parts of ${Math.round(plan.partCells / 1e6)} million cells together, ${ticks} progress calls`);
  }
  console.log(`${bad ? 'FAIL' : 'ok  '} Huge build: datapack and commands whole, .schem/.litematic in parts that add up to the build${bad}`);
  if (bad) failed++;
}

// Animated datapack: block displays, then the real blocks.
{
  const view = { yaw: 12.5, pitch: -25, fov: 70, size: 0.7, offsetX: 0, offsetY: 0, eye: 'stand' as const };
  const anim = { ...ANIM_DEFAULTS, on: true };
  const zip = unzipSync(exportDatapack(build, { ...opts, view, anim }).data);
  const fn = (n: string) => strFromU8(zip[`data/perspective/function/${n}.mcfunction`] || new Uint8Array());
  const main = fn('test_art_start'), spawn = fn('test_art_spawn'), go = fn('test_art_go'), done = fn('test_art_done');
  const summons = spawn.split('\n').filter(l => l.startsWith('summon block_display'));
  const merges = go.split('\n').filter(l => l.includes('data merge'));
  const sched = go.match(/schedule function perspective:test_art_done (\d+)t/);
  const plan = planAnimation(build.pos, build.count, view, anim);
  let bad = '';
  if (summons.length !== build.count) bad += ` ${summons.length} summons`;
  if (!main.includes('schedule function perspective:test_art_go 2t') || !main.includes('function perspective:test_art_spawn')) bad += ' main';
  if (!done.includes('place template perspective:test_art') || !done.includes('kill @e[type=block_display,tag=pa_test_art]') || !done.includes('forceload remove')) bad += ' done';
  if (!fn('test_art_load').includes('place template perspective:test_art_clear ') || !fn('test_art_load').includes('run function perspective:test_art_start')) bad += ' load';
  if (!sched || +sched[1] !== plan.total + 2) bad += ' done-delay';
  if (merges.length !== new Set(plan.delay).size) bad += ' groups';
  for (const l of summons) {
    let depth = 0;
    for (const ch of l.replace(/"[^"]*"/g, '')) { if ('{['.includes(ch)) depth++; if ('}]'.includes(ch)) depth--; }
    if (depth) { bad += ' unbalanced'; break; }
  }
  // Unfold: every start pose is the block scaled about the eye, so it covers the same part of the picture
  const E = [0.5, 1.62, 0.5];
  let worst = 0;
  for (let i = 0; i < build.count; i++) {
    const P = [build.pos[i * 3], build.pos[i * 3 + 1], build.pos[i * 3 + 2]];
    for (const c of [[0, 0, 0], [1, 1, 1], [1, 0, 1]]) {
      const end = P.map((v, a) => v + c[a] - E[a]);
      const start = P.map((v, a) => v + plan.t[i * 3 + a] + plan.k[i] * c[a] - E[a]);
      const cr = [end[1] * start[2] - end[2] * start[1], end[2] * start[0] - end[0] * start[2], end[0] * start[1] - end[1] * start[0]];
      worst = Math.max(worst, Math.hypot(...cr) / (Math.hypot(...end) * Math.hypot(...start)));
    }
  }
  if (worst > 1e-5) bad += ` off the sight line (${worst})`;
  // the other styles: blocks end where they belong (identity) and start somewhere else
  for (const style of ['flyin', 'drop', 'grow'] as const) {
    const p = planAnimation(build.pos, build.count, view, { ...anim, style });
    if (![...p.t].some(v => Math.abs(v) > 0.4) && style !== 'grow') bad += ` ${style} does not move`;
    if (style === 'grow' && Math.max(...p.k) > 0.02) bad += ' grow does not start small';
  }
  if (!bad) console.log(`ok   Animated datapack: ${summons.length} displays, ${merges.length} groups, done after ${sched?.[1]} ticks, unfold stays on the sight lines (max ${worst.toExponential(1)})`);
  else { failed++; console.log(`FAIL Animated datapack:${bad}`); }
}

// F3+C at an off-centre spot: by default the spot is the middle of that block; without rounding, the exact position.
{
  let bad = '';
  const f = parseFacing('/execute in minecraft:overworld run tp @s -1378.07 120.00 2491.93 136.88 -1.65');
  if (!f?.pos || f.pos.join(' ') !== '-1378.07 120 2491.93') bad += ` parse ${JSON.stringify(f)}`;
  const view = { yaw: 136.88, pitch: -1.65, fov: 70, size: 0.7, offsetX: 0, offsetY: 0, eye: 'stand' as const, at: f?.pos ?? [] };
  const line = (snap: boolean) => tpLine({ yaw: view.yaw, pitch: view.pitch, view: { ...view, snap } });
  if (line(true) !== 'execute align xyz run tp @s ~0.5 ~ ~0.5 136.88 -1.65') bad += ` rounded: ${line(true)}`;
  if (line(false) !== 'execute align xyz run tp @s ~0.93 ~ ~0.93 136.88 -1.65') bad += ` exact: ${line(false)}`;
  if (pastedBlock(view)?.join(' ') !== '-1379 120 2491') bad += ` block ${pastedBlock(view)}`;
  const e = eyeOf({ ...view, snap: false });
  if ([0.93, 1.62, 0.93].some((v, i) => Math.abs(e[i] - v) > 1e-9)) bad += ` eye ${e}`;
  const zip = unzipSync(exportDatapack(build, { ...opts, view: { ...view, snap: false } }).data);
  const fnFile = Object.keys(zip).find(k => /\/function\/test_art_view\.mcfunction$/.test(k))!;
  if (!strFromU8(zip[fnFile]).includes('execute align xyz run tp @s ~0.93 ~ ~0.93 12.5 -25')) bad += ' _view function';
  console.log(`${bad ? 'FAIL' : 'ok  '} F3+C off-centre spot: rounded to the middle of block -1379 120 2491, or exactly ~0.93 ~ ~0.93${bad}`);
  if (bad) failed++;
}

// The version picker starts on the newest release: VERSIONS is newest first and the default follows it
{
  let bad = '';
  for (let i = 1; i < VERSIONS.length; i++) if (cmpVersion(VERSIONS[i - 1].id, VERSIONS[i].id) <= 0) bad += ` ${VERSIONS[i - 1].id} before ${VERSIONS[i].id}`;
  if (DEFAULTS.blocks.version !== LATEST || versionById(LATEST) !== VERSIONS[0]) bad += ` default ${DEFAULTS.blocks.version}`;
  if (versionOptions()[0][0] !== LATEST || versionOptions().length !== VERSIONS.length + 1) bad += ' options';
  if (versionById('no such version') !== VERSIONS[0]) bad += ' unknown id';
  // what palette.ts availableIn does with the setting (it reads blocks.json, which Node can't import here)
  const has = (since: string, setting: string) => cmpVersion(since, versionById(setting).id) <= 0;
  if (!has('1.20', LATEST) || has('1.20', '1.19.4') || !has(VERSIONS[0].id, LATEST)) bad += ' availableIn';
  console.log(`${bad ? 'FAIL' : 'ok  '} Version picker: default "${LATEST}" is ${versionById(LATEST).label}, ${VERSIONS.length} versions newest first${bad}`);
  if (bad) failed++;
}

process.exitCode = failed ? 1 : 0;
