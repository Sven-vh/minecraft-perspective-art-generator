// Build animations with block display entities: every block starts in a "start pose" (a display transformation) and
// glides into place with interpolation_duration / start_interpolation. Shared by the datapack export and the preview,
// so the preview moves exactly like Minecraft: translation and scale linear, rotation slerp, both towards identity.
import { EYE_HEIGHT, makeCamera, type ViewInput } from '../core/camera.ts';
import { cmpVersion, type McVersion } from './versions.ts';

export type AnimStyle = 'unfold' | 'flyin' | 'drop' | 'grow';
export type AnimOrder = 'near' | 'far' | 'sweep' | 'centre' | 'random';

export interface AnimSettings {
  on: boolean;
  style: AnimStyle;
  duration: number; // seconds each block takes
  spread: number; // seconds between the first and the last block starting
  order: AnimOrder;
  dist: { unfold: number; flyin: number; drop: number }; // picture distance from the eye / fly-in radius / drop height
  spin: boolean; // fly in / drop / grow: blocks also turn
}

export const ANIM_DEFAULTS: AnimSettings = { on: false, style: 'unfold', duration: 2.5, spread: 3, order: 'near', dist: { unfold: 4, flyin: 24, drop: 30 }, spin: true };

export const ANIM_STYLES: [AnimStyle, string, string][] = [
  ['unfold', 'Unfold', 'Starts as a small flat picture right in front of the spot and unfolds into the scattered build. From the spot the picture never changes.'],
  ['flyin', 'Fly in', 'Blocks fly in from all around and lock into place.'],
  ['drop', 'Drop', 'Blocks fall from the sky into place.'],
  ['grow', 'Grow', 'Blocks grow from nothing.'],
];
export const ANIM_ORDERS: [AnimOrder, string][] = [
  ['near', 'Nearest first'], ['far', 'Farthest first'], ['sweep', 'Left to right'], ['centre', 'From the centre'], ['random', 'Random'],
];
export const distanceLabel = (s: AnimStyle) =>
  s === 'unfold' ? ['Flat picture distance', 'blocks'] : s === 'flyin' ? ['Fly in from', 'blocks away'] : s === 'drop' ? ['Drop height', 'blocks'] : null;

/** Block displays exist since 1.19.4; start_interpolation as a delay in ticks since 1.20.2. */
export const animSupported = (v: McVersion) => cmpVersion(v.id, '1.20.2') >= 0;

export interface AnimPlan {
  count: number;
  t: Float32Array; // start translation per block (3)
  k: Float32Array; // start scale per block
  q: Float32Array; // start left_rotation per block (x, y, z, w)
  delay: Uint16Array; // ticks after the start until the block moves
  dur: number; // ticks each block takes
  total: number; // ticks until the last block is in place
}

function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const rotate = (q: number[], v: number[]) => {
  // v + 2 * cross(q.xyz, cross(q.xyz, v) + w v)
  const [x, y, z, w] = q;
  const cx = y * v[2] - z * v[1] + w * v[0], cy = z * v[0] - x * v[2] + w * v[1], cz = x * v[1] - y * v[0] + w * v[2];
  return [v[0] + 2 * (y * cz - z * cy), v[1] + 2 * (z * cx - x * cz), v[2] + 2 * (x * cy - y * cx)];
};

/** Start poses and delays for every block. Positions are block corners relative to the feet block. */
export function planAnimation(pos: Int32Array, count: number, view: ViewInput, a: AnimSettings, seed = 7): AnimPlan {
  const cam = makeCamera(view, 1);
  const E = [0.5, EYE_HEIGHT[view.eye], 0.5];
  const rnd = rng(seed);
  const t = new Float32Array(count * 3), k = new Float32Array(count).fill(1), q = new Float32Array(count * 4), rank = new Float32Array(count);
  const dur = Math.max(1, Math.round(a.duration * 20));
  const spread = Math.max(0, Math.min(200, Math.round(a.spread * 20)));
  const sxs = new Float32Array(count), sys = new Float32Array(count);
  let mx = 0, my = 0;
  for (let i = 0; i < count; i++) {
    const P = [pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2]];
    const rel = [P[0] + 0.5 - E[0], P[1] + 0.5 - E[1], P[2] + 0.5 - E[2]];
    const d = Math.max(0.5, rel[0] * cam.f[0] + rel[1] * cam.f[1] + rel[2] * cam.f[2]);
    sxs[i] = (rel[0] * cam.r[0] + rel[1] * cam.r[1] + rel[2] * cam.r[2]) / d;
    sys[i] = (rel[0] * cam.u[0] + rel[1] * cam.u[1] + rel[2] * cam.u[2]) / d;
    mx += sxs[i] / count; my += sys[i] / count;
    q[i * 4 + 3] = 1;
    const r1 = rnd(), r2 = rnd(), r3 = rnd(), r4 = rnd();
    rank[i] = a.order === 'near' ? d : a.order === 'far' ? -d : a.order === 'sweep' ? sxs[i] : a.order === 'random' ? r4 : 0;
    // random turn: axis on the sphere, up to ~200 degrees
    const spin = (amount: number) => {
      const z = 2 * r1 - 1, ph = 2 * Math.PI * r2, rr = Math.sqrt(1 - z * z);
      const ang = amount * (0.4 + 0.6 * r3), s = Math.sin(ang / 2);
      return [rr * Math.cos(ph) * s, rr * Math.sin(ph) * s, z * s, Math.cos(ang / 2)];
    };
    let T = [0, 0, 0], K = 1, Q = [0, 0, 0, 1];
    if (a.style === 'unfold') {
      // scale the block about the eye onto a plane `distance` ahead: it covers the same part of the picture
      if (d > a.dist.unfold) {
        K = a.dist.unfold / d;
        T = [(K - 1) * (P[0] - E[0]), (K - 1) * (P[1] - E[1]), (K - 1) * (P[2] - E[2])];
      }
    } else if (a.style === 'flyin') {
      // from a random direction in the upper half, so nothing comes up through the ground
      const up = rnd(), ph = 2 * Math.PI * rnd(), rr = Math.sqrt(1 - up * up), m = a.dist.flyin * (0.5 + 0.5 * rnd());
      T = [rr * Math.cos(ph) * m, up * m, rr * Math.sin(ph) * m];
      if (a.spin) Q = spin(Math.PI * 1.1);
    } else if (a.style === 'drop') {
      T = [0, a.dist.drop * (0.8 + 0.4 * rnd()), 0];
      if (a.spin) Q = spin(Math.PI * 0.6);
    } else {
      K = 0.01;
      if (a.spin) Q = spin(Math.PI);
    }
    // turn and shrink about the block's centre, not its corner
    if (a.style !== 'unfold') {
      const rc = rotate(Q, [0.5 * K, 0.5 * K, 0.5 * K]);
      T = [T[0] + 0.5 - rc[0], T[1] + 0.5 - rc[1], T[2] + 0.5 - rc[2]];
    }
    t.set(T, i * 3);
    k[i] = K;
    q.set(Q, i * 4);
  }
  if (a.order === 'centre') for (let i = 0; i < count; i++) rank[i] = Math.hypot(sxs[i] - mx, sys[i] - my);
  let lo = Infinity, hi = -Infinity;
  for (let i = 0; i < count; i++) { lo = Math.min(lo, rank[i]); hi = Math.max(hi, rank[i]); }
  const delay = new Uint16Array(count);
  for (let i = 0; i < count; i++) delay[i] = hi > lo ? Math.round(((rank[i] - lo) / (hi - lo)) * spread) : 0;
  return { count, t, k, q, delay, dur, total: spread + dur };
}

// ---------- datapack functions ----------
const f = (n: number) => `${+n.toFixed(4)}f`;
const IDENTITY = 'transformation:{left_rotation:[0f,0f,0f,1f],right_rotation:[0f,0f,0f,1f],translation:[0f,0f,0f],scale:[1f,1f,1f]}';

export interface AnimFunctions {
  start: string[]; // run aligned on the feet block: summons the displays
  go: string[]; // scheduled 2 ticks later: sets every group moving
  doneAfter: number; // ticks after `go` when the real blocks replace the displays
}

/** The summon and merge commands. `tag` names this build's entities. */
export function animCommands(plan: AnimPlan, pos: Int32Array, ids: string[], block: Uint16Array, tag: string): AnimFunctions {
  const start: string[] = [];
  const groups = new Set<number>();
  for (let i = 0; i < plan.count; i++) {
    const d = plan.delay[i];
    groups.add(d);
    const T = plan.t.subarray(i * 3, i * 3 + 3), Q = plan.q.subarray(i * 4, i * 4 + 4), K = plan.k[i];
    const r = (n: number) => (n ? `~${n}` : '~');
    // view_range 1 is 64 blocks: far blocks need more, or they stay hidden until they turn into real blocks
    const vr = Math.max(4, Math.ceil(Math.hypot(pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2]) / 64) + 1);
    start.push(
      `summon block_display ${r(pos[i * 3])} ${r(pos[i * 3 + 1])} ${r(pos[i * 3 + 2])} {block_state:{Name:"minecraft:${ids[block[i]]}"},Tags:["${tag}","${tag}.${d}"],view_range:${vr}f,interpolation_duration:${plan.dur},` +
        `transformation:{left_rotation:[${[...Q].map(f).join(',')}],right_rotation:[0f,0f,0f,1f],translation:[${[...T].map(f).join(',')}],scale:[${f(K)},${f(K)},${f(K)}]}}`,
    );
  }
  const go = [...groups].sort((a, b) => a - b).map(d =>
    `execute as @e[type=block_display,tag=${tag}.${d}] run data merge entity @s {start_interpolation:${d},interpolation_duration:${plan.dur},${IDENTITY}}`);
  return { start, go, doneAfter: plan.total + 2 };
}
