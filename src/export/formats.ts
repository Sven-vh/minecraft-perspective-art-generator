// Minecraft exports. Every format is set up so the viewer's feet block (local 0,0,0) lands on
// the block the player stands in when pasting / placing / running the function.

import { gzipSync, zipSync, strToU8 } from 'fflate';
import { TAG, comp, int, ints, list, long, longs, short, str, bytes, writeNbt, type Tag } from './nbt.ts';
import { chainRule, cmpVersion, hasPlaceTemplate, packMajor, singularFolders, type McVersion } from './versions.ts';
import { animCommands, animSupported, planAnimation, type AnimSettings } from './animate.ts';
import { feetInBlock, type ViewInput } from '../core/camera.ts';

export interface Build {
  count: number;
  pos: Int32Array; // x, y, z per block, feet block = 0,0,0
  block: Uint16Array; // index into ids
  ids: string[]; // block ids without namespace
}

export interface ExportOptions {
  name: string; // file / structure name: a-z 0-9 _ -
  version: McVersion;
  yaw: number;
  pitch: number;
  fov: number;
  platform: string; // block id under the feet, '' = none
  author: string;
  view?: ViewInput; // the whole viewpoint, for animations
  anim?: AnimSettings; // datapack: build with a block display animation (1.20.2+)
  tp?: TpOptions; // what the datapack / .mcfunction does with the player after building (default: both)
}

export interface TpOptions {
  move: boolean; // put the player on the spot in their block: its middle, or the exact spot pasted from Minecraft
  turn: boolean; // turn the player to the viewing direction
}

export interface ExportFile {
  filename: string;
  data: Uint8Array;
  mime: string;
}

const ns = (id: string) => (id.includes(':') ? id : 'minecraft:' + id);
export const safeName = (s: string) => s.toLowerCase().replace(/[^a-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40) || 'perspective_art';
const fmt = (n: number) => String(+n.toFixed(2));

/** The build plus the optional platform block: bounds, a palette with air first and each block's palette index.
 *  Kept sparse, so a build of any size fits in memory; dense() makes the full box for the formats that need it. */
function toGrid(b: Build, platform: string) {
  const ids = [...b.ids];
  let pos = b.pos, blk = b.block, count = b.count;
  if (platform) {
    let taken = false;
    for (let i = 0; i < count; i++) if (pos[i * 3] === 0 && pos[i * 3 + 1] === -1 && pos[i * 3 + 2] === 0) { taken = true; break; }
    if (!taken) {
      let pi = ids.indexOf(platform);
      if (pi < 0) { pi = ids.length; ids.push(platform); }
      pos = new Int32Array(count * 3 + 3); pos.set(b.pos); pos.set([0, -1, 0], count * 3);
      blk = new Uint16Array(count + 1); blk.set(b.block); blk[count] = pi;
      count++;
    }
  }
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < count; i++) for (let a = 0; a < 3; a++) {
    const v = pos[i * 3 + a];
    if (v < min[a]) min[a] = v;
    if (v > max[a]) max[a] = v;
  }
  if (!count) { min.fill(0); max.fill(0); }
  const size = [max[0] - min[0] + 1, max[1] - min[1] + 1, max[2] - min[2] + 1];
  // palette with air first; only ids that are used
  const used = new Map<number, number>();
  const palette = ['air'];
  const pal = new Uint16Array(count);
  for (let i = 0; i < count; i++) {
    let v = used.get(blk[i]);
    if (v === undefined) { v = palette.length; used.set(blk[i], v); palette.push(ids[blk[i]]); }
    pal[i] = v;
  }
  return { min, size, palette, pal, count, pos, blk, ids };
}
type Grid = ReturnType<typeof toGrid>;

/** Formats that store every cell of the box (air too) refuse boxes above this: the browser would run out of memory. */
export const DENSE_LIMIT = 150_000_000;

/** Cells of the box (x + z*sx + y*sx*sz, Sponge order) holding palette indices; 0 = air. */
function dense(g: Grid, format: string) {
  const [sx, sy, sz] = g.size;
  const vol = sx * sy * sz;
  if (vol > DENSE_LIMIT) throw new Error(`${format} stores every block of the box, air too: ${sx} × ${sy} × ${sz} is ${Math.round(vol / 1e6)} million, the limit is ${DENSE_LIMIT / 1e6} million. Use the datapack or .nbt, or a smaller build.`);
  const cells = g.palette.length <= 256 ? new Uint8Array(vol) : new Uint16Array(vol);
  for (let i = 0; i < g.count; i++) {
    const x = g.pos[i * 3] - g.min[0], y = g.pos[i * 3 + 1] - g.min[1], z = g.pos[i * 3 + 2] - g.min[2];
    cells[x + z * sx + y * sx * sz] = g.pal[i];
  }
  return cells;
}

/** Size of the exported box (with the platform block), for the dense-format check. */
export function boxSize(b: Build, platform: string) {
  return toGrid(b, platform).size;
}

// ---------- WorldEdit / FAWE: Sponge schematic v2 ----------
export function exportSchem(b: Build, o: ExportOptions): ExportFile {
  const g = toGrid(b, o.platform);
  const cells = dense(g, 'A .schem');
  // one varint per cell: a single byte below 128, two bytes up to 16383
  let varints: Uint8Array;
  if (g.palette.length <= 128) varints = cells instanceof Uint8Array ? cells : Uint8Array.from(cells);
  else {
    let n = cells.length;
    for (let i = 0; i < cells.length; i++) if (cells[i] >= 128) n++;
    varints = new Uint8Array(n);
    for (let i = 0, j = 0; i < cells.length; i++) {
      const v = cells[i];
      if (v >= 128) { varints[j++] = (v & 127) | 128; varints[j++] = v >>> 7; } else varints[j++] = v;
    }
  }
  const pal: Record<string, Tag> = {};
  g.palette.forEach((id, i) => { pal[ns(id)] = int(i); });
  const root = comp({
    Version: int(2),
    DataVersion: int(o.version.dataVersion),
    Width: short(g.size[0]),
    Height: short(g.size[1]),
    Length: short(g.size[2]),
    Offset: ints(g.min),
    Metadata: comp({
      Name: str(o.name),
      Author: str(o.author),
      Date: long(Date.now()),
      // WorldEdit pastes local block (x,y,z) at player + WEOffset + (x,y,z)
      WEOffsetX: int(g.min[0]),
      WEOffsetY: int(g.min[1]),
      WEOffsetZ: int(g.min[2]),
    }),
    PaletteMax: int(g.palette.length),
    Palette: comp(pal),
    BlockData: bytes(varints),
    BlockEntities: list(TAG.compound, []),
  });
  return { filename: `${o.name}.schem`, data: gzipSync(writeNbt('Schematic', root)), mime: 'application/octet-stream' };
}

// ---------- Litematica ----------
export function exportLitematic(b: Build, o: ExportOptions): ExportFile {
  const g = toGrid(b, o.platform);
  const cells = dense(g, 'A .litematic');
  const [sx, sy, sz] = g.size;
  const vol = sx * sy * sz;
  const bits = Math.max(2, 32 - Math.clz32(g.palette.length - 1));
  const nLongs = Math.ceil((vol * bits) / 64);
  const words = new Uint32Array(nLongs * 2);
  // Litematica order: (y*sizeZ + z)*sizeX + x, the same as Sponge's x + z*sx + y*sx*sz
  for (let i = 0; i < vol; i++) {
    const v = cells[i];
    if (!v) continue;
    const bit = i * bits;
    const w = Math.floor(bit / 32), off = bit % 32;
    words[w] |= v << off;
    if (off + bits > 32) words[w + 1] |= v >>> (32 - off);
  }
  const now = Date.now();
  const root = comp({
    MinecraftDataVersion: int(o.version.dataVersion),
    Version: int(cmpVersion(o.version.id, '1.17') >= 0 ? 6 : 5),
    SubVersion: int(1),
    Metadata: comp({
      Name: str(o.name),
      Author: str(o.author),
      Description: str('Perspective art: stand on the marked spot and face the way the /tp command turns you.'),
      RegionCount: int(1),
      TotalVolume: int(vol),
      TotalBlocks: int(g.count),
      TimeCreated: long(now),
      TimeModified: long(now),
      EnclosingSize: comp({ x: int(sx), y: int(sy), z: int(sz) }),
    }),
    Regions: comp({
      [o.name]: comp({
        // the placement origin is the player's block; the region's min corner lands at origin + Position
        Position: comp({ x: int(g.min[0]), y: int(g.min[1]), z: int(g.min[2]) }),
        Size: comp({ x: int(sx), y: int(sy), z: int(sz) }),
        BlockStatePalette: list(TAG.compound, g.palette.map(id => comp({ Name: str(ns(id)) }))),
        BlockStates: longs(words),
        TileEntities: list(TAG.compound, []),
        Entities: list(TAG.compound, []),
        PendingBlockTicks: list(TAG.compound, []),
        PendingFluidTicks: list(TAG.compound, []),
      }),
    }),
  });
  return { filename: `${o.name}.litematic`, data: gzipSync(writeNbt('', root)), mime: 'application/octet-stream' };
}

// ---------- vanilla structure ----------
function structureNbt(b: Build, o: ExportOptions, air = false) {
  const g = toGrid(b, o.platform);
  const palette = air ? ['air'] : g.palette.slice(1);
  const blocks: Tag[] = [];
  for (let i = 0; i < g.count; i++) {
    const x = g.pos[i * 3] - g.min[0], y = g.pos[i * 3 + 1] - g.min[1], z = g.pos[i * 3 + 2] - g.min[2];
    const state = air ? 0 : g.pal[i] - 1;
    blocks.push(comp({ pos: list(TAG.int, [int(x), int(y), int(z)]), state: int(state) }));
  }
  const root = comp({
    DataVersion: int(o.version.dataVersion),
    size: list(TAG.int, g.size.map(v => int(v))),
    palette: list(TAG.compound, palette.map(id => comp({ Name: str(ns(id)) }))),
    blocks: list(TAG.compound, blocks),
    entities: list(TAG.compound, []),
  });
  return { data: gzipSync(writeNbt('', root)), min: g.min, size: g.size };
}

export function exportStructure(b: Build, o: ExportOptions): ExportFile {
  return { filename: `${o.name}.nbt`, data: structureNbt(b, o).data, mime: 'application/octet-stream' };
}

/** Relative coordinates for a command: ~ for zero. */
export const relCoords = (v: readonly number[]) => v.map(n => (n ? `~${n}` : '~')).join(' ');

/** Offset to type after /place template, run from the viewing spot. */
export function placeOffset(b: Build, platform: string) {
  const g = toGrid(b, platform);
  return g.min;
}

// ---------- commands ----------
/** setblock / fill commands relative to the player's block, merging runs along X. */
export function commandLines(b: Build, platform: string, air = false): string[] {
  const g = toGrid(b, platform);
  const P = g.pos;
  const order = Array.from({ length: g.count }, (_, i) => i);
  order.sort((i, j) => P[i * 3 + 1] - P[j * 3 + 1] || P[i * 3 + 2] - P[j * 3 + 2] || P[i * 3] - P[j * 3]);
  const r = (n: number) => (n ? `~${n}` : '~');
  const lines: string[] = [];
  for (let k = 0; k < order.length;) {
    const i = order[k];
    const [X, Y, Z] = [P[i * 3], P[i * 3 + 1], P[i * 3 + 2]];
    let e = k;
    while (e + 1 < order.length) {
      const j = order[e + 1];
      if (P[j * 3 + 1] !== Y || P[j * 3 + 2] !== Z || P[j * 3] !== X + (e + 1 - k) || g.pal[j] !== g.pal[i]) break;
      e++;
    }
    const id = ns(air ? 'air' : g.palette[g.pal[i]]);
    lines.push(e > k ? `fill ${r(X)} ${r(Y)} ${r(Z)} ${r(X + e - k)} ${r(Y)} ${r(Z)} ${id}` : `setblock ${r(X)} ${r(Y)} ${r(Z)} ${id}`);
    k = e + 1;
  }
  return lines;
}

/** The /tp that puts the player on the spot in their block (its middle, feet on its floor, or the exact spot pasted
 *  from Minecraft) and/or turns them to face the art. */
export function tpLine(o: Pick<ExportOptions, 'yaw' | 'pitch' | 'view'>, tp: TpOptions = { move: true, turn: true }): string | null {
  const rot = ` ${fmt(o.yaw)} ${fmt(o.pitch)}`;
  const at = (o.view ? feetInBlock(o.view) : [0.5, 0, 0.5]).map(n => (n ? `~${fmt(n)}` : '~')).join(' ');
  if (tp.move) return `execute align xyz run tp @s ${at}${tp.turn ? rot : ''}`;
  return tp.turn ? `tp @s ~ ~ ~${rot}` : null;
}

/** What the build does with the player afterwards, for comments and messages: "then puts you ... ". */
export function afterBuild(tp: TpOptions = { move: true, turn: true }) {
  return tp.move && tp.turn ? 'then puts you on the spot facing it' : tp.move ? 'then puts you on the spot' : tp.turn ? 'then turns you to face it' : '';
}

export function exportMcfunction(b: Build, o: ExportOptions): ExportFile {
  const lines = commandLines(b, o.platform);
  const tp = tpLine(o, o.tp);
  const text = [
    `# ${o.name}: perspective art, ${lines.length} commands.`,
    `# Run it while standing on the viewing spot. Commands are relative to your block.`,
    ...lines,
    ...(tp ? [o.tp && !o.tp.move ? '# Face the picture:' : '# Stand on the spot facing the picture:', tp] : []),
    '',
  ].join('\n');
  return { filename: `${o.name}.mcfunction`, data: strToU8(text), mime: 'text/plain' };
}

// ---------- datapack ----------
const rel = (n: number) => (n ? `~${n}` : '~');

/** Areas (relative "x1 z1 x2 z2") for /forceload that cover the structure plus the one block past its far corner,
 *  which /place template also checks. Each spans at most 16 x 16 chunks, the most one /forceload accepts. */
export function forceTiles(min: readonly number[], size: readonly number[]) {
  const T = 240; // 240 blocks never span more than 16 chunks
  const out: string[] = [];
  const x1 = min[0] + size[0], z1 = min[2] + size[2];
  for (let x = min[0]; x <= x1; x += T) for (let z = min[2]; z <= z1; z += T) {
    out.push(`${rel(x)} ${rel(z)} ${rel(Math.min(x + T - 1, x1))} ${rel(Math.min(z + T - 1, z1))}`);
  }
  return out;
}

/** Chunks under the structure, at most (it depends on where in its chunk the spot is). */
export const chunkCount = (size: readonly number[]) => (Math.floor(size[0] / 16) + 2) * (Math.floor(size[2] / 16) + 2);

export function exportDatapack(b: Build, o: ExportOptions): ExportFile {
  const v = o.version;
  const files: Record<string, Uint8Array> = {};
  const desc = `Perspective art: ${o.name}`;
  const pack: Record<string, unknown> = { description: desc };
  if (packMajor(v) >= 15) {
    // loads on 1.20 through 26.x: exact format for 1.20/1.20.1, a range for later versions
    Object.assign(pack, { pack_format: 15, supported_formats: [15, 199], min_format: 15, max_format: 199 });
  } else pack.pack_format = packMajor(v);
  files['pack.mcmeta'] = strToU8(JSON.stringify({ pack }, null, 2));

  const fnDirs = singularFolders(v) ? ['function', 'functions'] : ['functions', 'function'];
  const stDirs = singularFolders(v) ? ['structure', 'structures'] : ['structures', 'structure'];
  const fn: Record<string, string> = {};
  const tp = tpLine(o, o.tp);
  const then = afterBuild(o.tp);
  let howTo: string;
  if (hasPlaceTemplate(v)) {
    // /place template only works when every chunk under the structure is loaded, and inside a function it fails
    // silently. So the chunks are force-loaded first and the placing is retried until they are in (see loader()).
    const s = structureNbt(b, o);
    const clear = structureNbt(b, o, true);
    for (const d of stDirs) {
      files[`data/perspective/${d}/${o.name}.nbt`] = s.data;
      files[`data/perspective/${d}/${o.name}_clear.nbt`] = clear.data;
    }
    const n = o.name;
    const at = relCoords(s.min);
    const tag = `pa_${n}`;
    const obj = `pa.${n}`;
    const marker = `@e[type=marker,tag=${tag},limit=1]`;
    const tiles = forceTiles(s.min, s.size);
    const chunks = chunkCount(s.size);
    const waitS = Math.max(60, Math.ceil(chunks / 15)); // new chunks generate at very roughly 15-50 a second
    const kill = [`kill @e[type=block_display,tag=${tag}]`, `kill @e[type=marker,tag=${tag}]`];
    const stopAll = ['load', 'clear_load', 'go', 'done'].map(f => `schedule clear perspective:${n}_${f}`);
    const release = [...tiles.map(c => `execute at ${marker} run forceload remove ${c}`), `kill @e[type=marker,tag=${tag}]`];
    const begin = (what: string) => [
      ...stopAll,
      ...kill,
      `scoreboard objectives add ${obj} dummy`,
      `scoreboard players set #try ${obj} 0`,
      `execute align xyz run summon marker ~ ~ ~ {Tags:["${tag}"]}`,
      `# keep the chunks under the art (${chunks} at most) loaded until it is ${what}`,
      ...tiles.map(c => `execute align xyz run forceload add ${c}`),
    ];
    // places a template at the spot; on success runs `ok`, else tries again in 5 ticks, for up to waitS seconds
    const loader = (self: string, template: string, ok: string) => [
      `# Places ${template} once every chunk it covers is loaded (/place template refuses otherwise). Tries again every 5 ticks.`,
      `scoreboard players set #ok ${obj} 0`,
      `execute at ${marker} store success score #ok ${obj} run place template perspective:${template} ${at}`,
      `execute if score #ok ${obj} matches 1 run function perspective:${ok}`,
      `execute if score #ok ${obj} matches 0 run scoreboard players add #try ${obj} 1`,
      `execute if score #ok ${obj} matches 0 if score #try ${obj} matches 4 run tellraw @a {"text":"Loading the chunks under ${n}, this can take a moment...","color":"gray"}`,
      `execute if score #ok ${obj} matches 0 if score #try ${obj} matches ..${waitS * 4} run schedule function perspective:${self} 5t`,
      `execute if score #ok ${obj} matches 0 if score #try ${obj} matches ${waitS * 4 + 1}.. run function perspective:${n}_failed`,
    ].join('\n');
    const animated = !!(o.anim?.on && o.view && animSupported(v));
    fn[n] = [
      `# Builds the art around you so that your block is the viewing spot${then ? ', ' + then : ''}.${animated ? ' Animated: block displays glide into place, then turn into real blocks.' : ''}`,
      ...begin('placed'),
      ...(tp ? [tp] : []),
      `function perspective:${n}_load`,
    ].join('\n');
    if (animated) {
      // block displays glide into place, then the real blocks replace them (see animate.ts). Clearing the area
      // first is also the check that its chunks are loaded.
      const a = animCommands(planAnimation(b.pos, b.count, o.view!, o.anim!), b.pos, b.ids, b.block, tag);
      fn[`${n}_load`] = loader(`${n}_load`, `${n}_clear`, `${n}_start`);
      fn[`${n}_start`] = [
        `# The chunks are loaded and the area is clear: spawn the block displays and set them moving.`,
        ...(o.platform ? [`execute at ${marker} run setblock ~ ~-1 ~ minecraft:${o.platform}`] : []),
        `execute at ${marker} run function perspective:${n}_spawn`,
        `schedule function perspective:${n}_go 2t`,
        `tellraw @a [{"text":"Building ${n}... ","color":"green"},{"text":"Watch from the viewing spot (F1 hides the hand). Undo from there: /function perspective:${n}_clear","color":"gray"}]`,
      ].join('\n');
      fn[`${n}_spawn`] = [`# ${b.count} block displays in their start pose.`, ...a.start].join('\n');
      fn[`${n}_go`] = [`# Sets the displays moving, group by group.`, ...a.go, `schedule function perspective:${n}_done ${a.doneAfter}t`].join('\n');
      fn[`${n}_done`] = [
        `# Swaps the displays for real blocks, then lets the chunks unload again.`,
        `execute at ${marker} run place template perspective:${n} ${at}`,
        `kill @e[type=block_display,tag=${tag}]`,
        ...release,
      ].join('\n');
    } else {
      fn[`${n}_load`] = loader(`${n}_load`, n, `${n}_built`);
      fn[`${n}_built`] = [
        `# Placed: let the chunks unload again.`,
        ...release,
        `tellraw @a [{"text":"Built ${n}. ","color":"green"},{"text":"Look from the viewing spot (F1 hides the hand). Undo from there: /function perspective:${n}_clear","color":"gray"}]`,
      ].join('\n');
    }
    fn[`${n}_clear`] = [`# Removes the art again. Run it from the same viewing spot.`, ...begin('cleared'), `function perspective:${n}_clear_load`].join('\n');
    fn[`${n}_clear_load`] = loader(`${n}_clear_load`, `${n}_clear`, `${n}_cleared`);
    fn[`${n}_cleared`] = [`# Cleared: let the chunks unload again.`, ...release, `tellraw @a {"text":"Removed ${n}.","color":"green"}`].join('\n');
    fn[`${n}_failed`] = [
      `# The chunks did not load in time: give up and let them unload again.`,
      `kill @e[type=block_display,tag=${tag}]`,
      ...release,
      `tellraw @a [{"text":"Could not place ${n}: ","color":"red"},{"text":"its chunks did not load within ${waitS} seconds. Run it again from the same spot, or use a shorter far distance.","color":"gray"}]`,
    ].join('\n');
    howTo = `/function perspective:${o.name}`;
  } else {
    // 1.16-1.18: plain setblock/fill functions, split to stay under the per-run command limit
    const lines = commandLines(b, o.platform);
    const parts = Math.max(1, Math.ceil(lines.length / 30000));
    for (let p = 0; p < parts; p++) fn[`${o.name}_${p + 1}`] = lines.slice(p * 30000, (p + 1) * 30000).join('\n');
    fn[o.name] = [...Array(parts)].map((_, p) => `function perspective:${o.name}_${p + 1}`).concat(tp ? [tp] : []).join('\n');
    howTo = `/gamerule ${chainRule(v)} 1000000, then /function perspective:${o.name}`;
  }
  // always both: this one is for getting back into position
  fn[`${o.name}_view`] = `# Stand on the viewing spot facing the art.\n${tpLine(o)}`;
  for (const d of fnDirs) for (const [k, text] of Object.entries(fn)) files[`data/perspective/${d}/${k}.mcfunction`] = strToU8(text + '\n');
  files['README.txt'] = strToU8(
    [
      `${desc}`,
      ``,
      `1. Put this .zip in <world>/datapacks/ (or open the world, then drag it in) and run /reload.`,
      `2. Stand where you want to view the art from (creative or spectator).`,
      `3. Run ${howTo}${then ? ` (it builds the art, ${then})` : ''}`,
      hasPlaceTemplate(v) ? `   It keeps the chunks under the art loaded until it is placed, so it also works past your render distance.` : ``,
      `4. Set FOV to ${o.fov}, FOV Effects to 0% and View Bobbing off, then press F1 to hide the hand.`,
      ``,
      `/function perspective:${o.name}_view puts you on the spot facing it again (run it from the spot's block).`,
      hasPlaceTemplate(v) ? `/function perspective:${o.name}_clear removes it (run it from the same spot).` : ``,
      hasPlaceTemplate(v) ? `To see all of it, set your render distance far enough.` : `Chunks around the art must be loaded: keep it within your render distance.`,
    ].join('\n'),
  );
  return { filename: `${o.name}-datapack.zip`, data: zipSync(files, { level: 6 }), mime: 'application/zip' };
}

// ---------- material list ----------
export function exportMaterials(b: Build, names: Record<string, string>, o: ExportOptions): ExportFile {
  const g = toGrid(b, o.platform);
  const counts = new Map<string, number>();
  for (let i = 0; i < g.count; i++) { const id = g.ids[g.blk[i]]; counts.set(id, (counts.get(id) || 0) + 1); }
  const rows = [...counts.entries()].sort((a, c) => c[1] - a[1]);
  const text = ['block,id,count,stacks,shulker boxes']
    .concat(rows.map(([id, n]) => `"${names[id] || id}",minecraft:${id},${n},${(n / 64).toFixed(1)},${(n / 1728).toFixed(2)}`))
    .join('\n');
  return { filename: `${o.name}-materials.csv`, data: strToU8(text + '\n'), mime: 'text/csv' };
}

