// Minecraft exports. Every format is set up so the viewer's feet block (local 0,0,0) lands on
// the block the player stands in when pasting / placing / running the function.

import { Gzip, gzipSync, zipSync, strToU8 } from 'fflate';
import { TAG, comp, int, ints, later, list, long, short, str, writeNbt, writeNbtAround, type Tag } from './nbt.ts';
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
  parts?: ExportFile[]; // a build in parts: data is a zip of these (plus a how-to), to save one by one into a folder
}

const ns = (id: string) => (id.includes(':') ? id : 'minecraft:' + id);
export const safeName = (s: string) => s.toLowerCase().replace(/[^a-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40) || 'perspective_art';
const fmt = (n: number) => String(+n.toFixed(2));

/** The build plus the optional platform block: bounds, a palette with air first and each block's palette index.
 *  Kept sparse, so a build of any size fits in memory; the dense formats stream the full box from it. */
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
// ---------- formats that store the whole box: .schem and .litematic ----------
// They hold every cell of the build's box, air too, and WorldEdit and Litematica load all of it into memory.
// A box bigger than PART_CELLS goes out as several parts, each with a tight box around its own blocks and
// the same origin (the player's block), so they line up when pasted one after the other from the same spot.

/** Most cells in one .schem or .litematic file. */
export const PART_CELLS = 150_000_000;
/** Most parts for one build; past this the datapack is the way (it stores only the blocks). */
export const MAX_PARTS = 40;

/** What a dense format needs: blocks with palette indices (0 = air) and the box around them. */
interface Cells { min: number[]; size: number[]; palette: string[]; pal: Uint16Array; pos: Int32Array; count: number }
interface Piece { idx: Uint32Array; min: number[]; size: number[] }
const volume = (size: readonly number[]) => size[0] * size[1] * size[2];

/** Cuts the blocks into pieces whose tight boxes hold at most `limit` cells (see bestCut). A piece that fits is
 *  still cut when that saves more than half a part of air. A cut always leaves blocks on both sides, so it ends.
 *  Bottom pieces first. */
function cutBox(g: Cells, limit: number): Piece[] {
  const all = new Uint32Array(g.count);
  for (let i = 0; i < g.count; i++) all[i] = i;
  const out: Piece[] = [], todo = [all];
  while (todo.length) {
    const idx = todo.pop()!;
    const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
    for (let k = 0; k < idx.length; k++) for (let a = 0; a < 3; a++) {
      const v = g.pos[idx[k] * 3 + a];
      if (v < min[a]) min[a] = v;
      if (v > max[a]) max[a] = v;
    }
    const size = [0, 1, 2].map(a => max[a] - min[a] + 1);
    if (idx.length < 2) { out.push({ idx, min, size }); continue; }
    let [a, at, cost] = bestCut(g.pos, idx, min, size, limit);
    if (volume(size) <= limit && !(cost < volume(size) + limit / 2)) { out.push({ idx, min, size }); continue; }
    let nLow = 0;
    for (let k = 0; k < idx.length; k++) if (g.pos[idx[k] * 3 + a] <= at) nLow++;
    if (!nLow || nLow === idx.length) { // the middle of the longest side always splits
      a = size[0] >= size[1] && size[0] >= size[2] ? 0 : size[1] >= size[2] ? 1 : 2;
      at = Math.floor((min[a] + max[a]) / 2);
      nLow = 0;
      for (let k = 0; k < idx.length; k++) if (g.pos[idx[k] * 3 + a] <= at) nLow++;
    }
    const low = new Uint32Array(nLow), high = new Uint32Array(idx.length - nLow);
    for (let k = 0, l = 0, h = 0; k < idx.length; k++) {
      if (g.pos[idx[k] * 3 + a] <= at) low[l++] = idx[k]; else high[h++] = idx[k];
    }
    todo.push(high, low);
  }
  return out.sort((p, q) => p.min[1] - q.min[1] || p.min[2] - q.min[2] || p.min[0] - q.min[0]);
}

/** Where to cut a piece: of 31 planes across each side, the one that leaves the least to write, counting the cells
 *  of both halves' tight boxes plus half a part of cells for each file the halves will need. Fewer files and
 *  less air than always halving: a 5 billion cell dust cloud went from 32 parts to 19.
 *  Returns the axis, the last position on the low side and that cost (Infinity: no plane has blocks on both sides). */
function bestCut(pos: Int32Array, idx: Uint32Array, min: number[], size: number[], limit: number): [number, number, number] {
  const B = 32;
  let best = Infinity, axis = 0, at = min[0];
  const lo = new Float64Array(B * 3), hi = new Float64Array(B * 3);
  const left = new Float64Array(B * 6), right = new Float64Array(B * 6); // bounds of bins below s / from s up
  for (let a = 0; a < 3; a++) {
    if (size[a] < 2) continue;
    lo.fill(Infinity); hi.fill(-Infinity);
    for (let k = 0; k < idx.length; k++) {
      const i = idx[k] * 3, b = Math.min(B - 1, Math.floor(((pos[i + a] - min[a]) * B) / size[a]));
      for (let c = 0; c < 3; c++) {
        const v = pos[i + c];
        if (v < lo[b * 3 + c]) lo[b * 3 + c] = v;
        if (v > hi[b * 3 + c]) hi[b * 3 + c] = v;
      }
    }
    for (let c = 0; c < 3; c++) {
      left[c] = Infinity; left[3 + c] = -Infinity;
      for (let s = 1; s < B; s++) {
        left[s * 6 + c] = Math.min(left[(s - 1) * 6 + c], lo[(s - 1) * 3 + c]);
        left[s * 6 + 3 + c] = Math.max(left[(s - 1) * 6 + 3 + c], hi[(s - 1) * 3 + c]);
      }
      right[(B - 1) * 6 + c] = lo[(B - 1) * 3 + c]; right[(B - 1) * 6 + 3 + c] = hi[(B - 1) * 3 + c];
      for (let s = B - 2; s >= 0; s--) {
        right[s * 6 + c] = Math.min(right[(s + 1) * 6 + c], lo[s * 3 + c]);
        right[s * 6 + 3 + c] = Math.max(right[(s + 1) * 6 + 3 + c], hi[s * 3 + c]);
      }
    }
    const vol = (t: Float64Array, s: number) => (t[s * 6 + 3] - t[s * 6] + 1) * (t[s * 6 + 4] - t[s * 6 + 1] + 1) * (t[s * 6 + 5] - t[s * 6 + 2] + 1);
    for (let s = 1; s < B; s++) {
      if (left[s * 6] === Infinity || right[s * 6] === Infinity) continue; // nothing on one side
      const vl = vol(left, s), vr = vol(right, s);
      const cost = vl + vr + (limit / 2) * (Math.ceil(vl / limit) + Math.ceil(vr / limit));
      if (cost < best) { best = cost; axis = a; at = min[a] + Math.ceil((s * size[a]) / B) - 1; }
    }
  }
  return [axis, at, best];
}

/** One piece as its own Cells, with a palette of only its blocks. */
function pieceCells(g: Cells, p: Piece): Cells {
  const n = p.idx.length, pos = new Int32Array(n * 3), pal = new Uint16Array(n);
  const used = new Map<number, number>(), palette = ['air'];
  for (let k = 0; k < n; k++) {
    const i = p.idx[k];
    pos[k * 3] = g.pos[i * 3]; pos[k * 3 + 1] = g.pos[i * 3 + 1]; pos[k * 3 + 2] = g.pos[i * 3 + 2];
    let v = used.get(g.pal[i]);
    if (v === undefined) { v = palette.length; used.set(g.pal[i], v); palette.push(g.palette[g.pal[i]]); }
    pal[k] = v;
  }
  return { min: p.min, size: p.size, palette, pal, pos, count: n };
}

/** How a dense format would save this build: its whole box, and the parts it is cut into. */
export function densePlan(b: Build, platform: string) {
  const g = toGrid(b, platform);
  const cells = volume(g.size);
  const pieces = cells > PART_CELLS ? cutBox(g, PART_CELLS) : [{ min: g.min, size: g.size }];
  return { box: g.size, cells, parts: pieces.length, partCells: pieces.reduce((n, p) => n + volume(p.size), 0) };
}

/** Called now and then while a big file is made; awaited, so the page can update in between. */
export type Progress = (done: number, total: number) => void | Promise<void>;

/** The cells of the box in Sponge and Litematica order (x fastest, then z, then y), a few layers at a time.
 *  The same buffer is handed out each time: use it before asking for the next. */
function* cellLayers(g: Cells): Generator<Uint8Array | Uint16Array> {
  const [sx, sy, sz] = g.size, layer = sx * sz;
  // the blocks sorted by layer (counting sort on y)
  const start = new Uint32Array(sy + 1);
  for (let i = 0; i < g.count; i++) start[g.pos[i * 3 + 1] - g.min[1] + 1]++;
  for (let y = 0; y < sy; y++) start[y + 1] += start[y];
  const order = new Uint32Array(g.count), at = start.slice(0, sy);
  for (let i = 0; i < g.count; i++) order[at[g.pos[i * 3 + 1] - g.min[1]]++] = i;
  const per = Math.max(1, Math.floor((1 << 22) / layer)); // about 4 million cells at a time
  const buf = g.palette.length <= 256 ? new Uint8Array(Math.min(sy, per) * layer) : new Uint16Array(Math.min(sy, per) * layer);
  for (let y0 = 0; y0 < sy; y0 += per) {
    const y1 = Math.min(sy, y0 + per);
    const out = buf.subarray(0, (y1 - y0) * layer);
    out.fill(0);
    for (let k = start[y0]; k < start[y1]; k++) {
      const i = order[k];
      out[(g.pos[i * 3] - g.min[0]) + (g.pos[i * 3 + 2] - g.min[2]) * sx + (g.pos[i * 3 + 1] - g.min[1] - y0) * layer] = g.pal[i];
    }
    yield out;
  }
}

/** Sponge BlockData: one varint per cell, a single byte below 128, two bytes up to 16383. */
function* varintLayers(g: Cells): Generator<Uint8Array> {
  let buf = new Uint8Array(0);
  for (const c of cellLayers(g)) {
    if (g.palette.length <= 128) { yield c as Uint8Array; continue; }
    let n = c.length;
    for (let i = 0; i < c.length; i++) if (c[i] >= 128) n++;
    if (buf.length < n) buf = new Uint8Array(n);
    for (let i = 0, j = 0; i < c.length; i++) {
      const v = c[i];
      if (v >= 128) { buf[j++] = (v & 127) | 128; buf[j++] = v >>> 7; } else buf[j++] = v;
    }
    yield buf.subarray(0, n);
  }
}

/** Litematica BlockStates: cell i at bits i*bits.. of the long array, low bits first, a value may span two longs.
 *  Written as big-endian longs; a long the layers leave half filled is carried into the next layers. */
function* packedLayers(g: Cells, bits: number): Generator<Uint8Array> {
  const vol = volume(g.size);
  let base = 0, carryLo = 0, carryHi = 0, words = new Uint32Array(0), bytes = new Uint8Array(0);
  for (const c of cellLayers(g)) {
    const end = base + c.length, first = Math.floor((base * bits) / 64);
    const last = end === vol ? Math.ceil((end * bits) / 64) : Math.floor((end * bits) / 64); // longs that are done
    const span = Math.ceil((end * bits) / 64) - first;
    if (words.length < span * 2) words = new Uint32Array(span * 2); else words.fill(0, 0, span * 2);
    words[0] = carryLo; words[1] = carryHi;
    for (let j = 0; j < c.length; j++) {
      const v = c[j];
      if (!v) continue;
      const bit = (base + j) * bits - first * 64;
      const w = bit >>> 5, off = bit & 31;
      words[w] |= v << off;
      if (off + bits > 32) words[w + 1] |= v >>> (32 - off);
    }
    const done = last - first;
    if (bytes.length < done * 8) bytes = new Uint8Array(done * 8);
    const dv = new DataView(bytes.buffer);
    for (let k = 0; k < done; k++) { dv.setUint32(k * 8, words[k * 2 + 1]); dv.setUint32(k * 8 + 4, words[k * 2]); }
    carryLo = done < span ? words[done * 2] : 0;
    carryHi = done < span ? words[done * 2 + 1] : 0;
    base = end;
    yield bytes.subarray(0, done * 8);
  }
}

/** Gzips head + body + tail without holding the uncompressed file whole. */
async function gzipStream(head: Uint8Array, body: Iterable<Uint8Array>, tail: Uint8Array, tick: () => void | Promise<void>) {
  const out: Uint8Array[] = [];
  const gz = new Gzip({ level: 1 }, d => { out.push(d); });
  gz.push(head);
  for (const chunk of body) { gz.push(chunk); await tick(); }
  gz.push(tail, true);
  const data = new Uint8Array(out.reduce((n, d) => n + d.length, 0));
  let p = 0;
  for (const d of out) { data.set(d, p); p += d.length; }
  return data;
}

function schemFile(g: Cells, o: ExportOptions, name: string, tick: () => void | Promise<void>) {
  const pal: Record<string, Tag> = {};
  g.palette.forEach((id, i) => { pal[ns(id)] = int(i); });
  let len = volume(g.size);
  if (g.palette.length > 128) for (let i = 0; i < g.count; i++) if (g.pal[i] >= 128) len++;
  const root = comp({
    Version: int(2),
    DataVersion: int(o.version.dataVersion),
    Width: short(g.size[0]),
    Height: short(g.size[1]),
    Length: short(g.size[2]),
    Offset: ints(g.min),
    Metadata: comp({
      Name: str(name),
      Author: str(o.author),
      Date: long(Date.now()),
      // WorldEdit pastes local block (x,y,z) at player + WEOffset + (x,y,z)
      WEOffsetX: int(g.min[0]),
      WEOffsetY: int(g.min[1]),
      WEOffsetZ: int(g.min[2]),
    }),
    PaletteMax: int(g.palette.length),
    Palette: comp(pal),
    BlockEntities: list(TAG.compound, []),
    BlockData: later(7, len),
  });
  const [head, tail] = writeNbtAround('Schematic', root);
  return gzipStream(head, varintLayers(g), tail, tick);
}

function litematicFile(g: Cells, o: ExportOptions, name: string, region: string, tick: () => void | Promise<void>) {
  const [sx, sy, sz] = g.size, vol = volume(g.size);
  const bits = Math.max(2, 32 - Math.clz32(g.palette.length - 1));
  const now = Date.now();
  const root = comp({
    MinecraftDataVersion: int(o.version.dataVersion),
    Version: int(cmpVersion(o.version.id, '1.17') >= 0 ? 6 : 5),
    SubVersion: int(1),
    Metadata: comp({
      Name: str(name),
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
      [region]: comp({
        // the placement origin is the player's block; the region's min corner lands at origin + Position
        Position: comp({ x: int(g.min[0]), y: int(g.min[1]), z: int(g.min[2]) }),
        Size: comp({ x: int(sx), y: int(sy), z: int(sz) }),
        BlockStatePalette: list(TAG.compound, g.palette.map(id => comp({ Name: str(ns(id)) }))),
        TileEntities: list(TAG.compound, []),
        Entities: list(TAG.compound, []),
        PendingBlockTicks: list(TAG.compound, []),
        PendingFluidTicks: list(TAG.compound, []),
        BlockStates: later(12, Math.ceil((vol * bits) / 64)),
      }),
    }),
  });
  const [head, tail] = writeNbtAround('', root);
  return gzipStream(head, packedLayers(g, bits), tail, tick);
}

/** One file, or for a big box its parts (name-1, name-2 ...) zipped together with a short how-to. */
async function denseExport(b: Build, o: ExportOptions, ext: 'schem' | 'litematic', progress?: Progress): Promise<ExportFile> {
  const g = toGrid(b, o.platform);
  const pieces = volume(g.size) > PART_CELLS ? cutBox(g, PART_CELLS) : null;
  if (pieces && pieces.length > MAX_PARTS) {
    throw new Error(`it would take ${pieces.length} files (one holds ${PART_CELLS / 1e6} million blocks of its box, air too). Use the datapack, or a smaller build.`);
  }
  const total = pieces ? pieces.reduce((n, p) => n + volume(p.size), 0) : volume(g.size);
  let done = 0;
  const make = async (c: Cells, name: string, region: string) => {
    let seen = 0;
    const layer = c.size[0] * c.size[2];
    const tick = async () => {
      seen = Math.min(volume(c.size), seen + Math.max(1, Math.floor((1 << 22) / layer)) * layer);
      if (progress) await progress(done + seen, total);
    };
    const data = await (ext === 'schem' ? schemFile(c, o, name, tick) : litematicFile(c, o, name, region, tick));
    done += volume(c.size);
    return data;
  };
  const mime = 'application/octet-stream';
  if (!pieces) return { filename: `${o.name}.${ext}`, data: await make(g, o.name, o.name), mime };
  const parts: ExportFile[] = [];
  for (let k = 0; k < pieces.length; k++) {
    const name = `${o.name}-${k + 1}`;
    parts.push({ filename: `${name}.${ext}`, data: await make(pieceCells(g, pieces[k]), name, name), mime });
  }
  const files: Record<string, Uint8Array | [Uint8Array, { level: 0 }]> = {};
  for (const p of parts) files[p.filename] = [p.data, { level: 0 }]; // gzipped already
  files['how-to-paste.txt'] = strToU8(partsHowTo(o.name, ext, parts.length).join('\r\n') + '\r\n');
  return { filename: `${o.name}-${ext}.zip`, data: zipSync(files), mime: 'application/zip', parts };
}

/** The steps for a build in parts, for the text file in the zip. */
export function partsHowTo(name: string, ext: 'schem' | 'litematic', n: number): string[] {
  const list = Array.from({ length: n }, (_, k) => `${name}-${k + 1}`);
  if (ext === 'schem') {
    return [
      `Perspective art in ${n} parts: a .schem file holds at most ${PART_CELLS / 1e6} million blocks of its box, air too.`,
      'Put the .schem files in config/worldedit/schematics (mod) or plugins/WorldEdit/schematics (server).',
      'Stand in the block you look from and run these, without moving in between:',
      '',
      ...list.flatMap(p => [`//schem load ${p}`, '//paste -a']),
    ];
  }
  return [
    `Perspective art in ${n} parts: a .litematic file holds at most ${PART_CELLS / 1e6} million blocks of its box, air too.`,
    'Put the .litematic files in .minecraft/schematics.',
    'Stand in the block you look from and load every part (M, Load Schematics, pick it, Load Schematic), without moving in between:',
    '',
    ...list.map(p => `${p}.litematic`),
  ];
}

// ---------- WorldEdit / FAWE: Sponge schematic v2 ----------
export function exportSchem(b: Build, o: ExportOptions, progress?: Progress): Promise<ExportFile> {
  return denseExport(b, o, 'schem', progress);
}

// ---------- Litematica ----------
export function exportLitematic(b: Build, o: ExportOptions, progress?: Progress): Promise<ExportFile> {
  return denseExport(b, o, 'litematic', progress);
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

