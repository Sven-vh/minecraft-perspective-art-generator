// The viewpoint camera, in Minecraft conventions.
// World axes: +X east, +Y up, +Z south. The viewer's feet are in block (0,0,0): in its middle, feet (0.5, 0, 0.5),
// unless the spot pasted from Minecraft (F3+C) is used exactly (see feetInBlock).
// Yaw 0 looks south (+Z), 90 west (-X), -90 east (+X), 180 north (-Z). Negative pitch looks up.

export type V3 = [number, number, number];

/** The game window the art is made for. */
export const SCREEN_ASPECT = 16 / 9;

export const EYE_HEIGHT = { stand: 1.62, sneak: 1.27 } as const;

export interface ViewInput {
  yaw: number;
  pitch: number;
  fov: number;
  size: number;
  offsetX: number;
  offsetY: number;
  eye: 'stand' | 'sneak';
  at?: number[]; // feet position in the world, pasted from Minecraft (F3+C); empty when there is none
  snap?: boolean; // round that position to the nearest block (its middle), default true
}

/** The feet position pasted from Minecraft, if there is one. */
export const pastedFeet = (v: Pick<ViewInput, 'at'>): V3 | null =>
  v.at && v.at.length === 3 && v.at.every(Number.isFinite) ? [v.at[0], v.at[1], v.at[2]] : null;

/** The block the pasted feet are in (world coordinates), or null. */
export const pastedBlock = (v: Pick<ViewInput, 'at'>): V3 | null => {
  const p = pastedFeet(v);
  return p ? [Math.floor(p[0]), Math.floor(p[1]), Math.floor(p[2])] : null;
};

/** Where the feet stand inside their block, 0..1 each way: the middle on its floor, or exactly the pasted spot
 *  when it is not rounded to the nearest block. */
export function feetInBlock(v: Pick<ViewInput, 'at' | 'snap'>): V3 {
  const p = pastedFeet(v);
  if (!p || v.snap !== false) return [0.5, 0, 0.5];
  return p.map(n => Math.round((n - Math.floor(n)) * 100) / 100) as V3;
}

/** The eye, relative to the feet block's corner. */
export function eyeOf(v: Pick<ViewInput, 'at' | 'snap' | 'eye'>): V3 {
  const f = feetInBlock(v);
  return [f[0], f[1] + EYE_HEIGHT[v.eye], f[2]];
}

export interface Cam {
  E: V3; // eye
  f: V3; // forward
  r: V3; // right
  u: V3; // up
  t: number; // tan(fov/2)
  Ht: number; // picture height on the plane one unit ahead (tangent units)
  Wt: number; // picture width
  cx0: number; // picture centre (tangent units)
  cy0: number;
}

const DEG = Math.PI / 180;

export function forwardOf(yawDeg: number, pitchDeg: number): V3 {
  const y = yawDeg * DEG;
  const p = Math.max(-89.9, Math.min(89.9, pitchDeg)) * DEG;
  return [-Math.sin(y) * Math.cos(p), -Math.sin(p), Math.cos(y) * Math.cos(p)];
}

export function makeCamera(v: ViewInput, imgAspect: number): Cam {
  const f = forwardOf(v.yaw, v.pitch);
  // right = f x up
  let r: V3 = [-f[2], 0, f[0]];
  const rl = Math.hypot(r[0], r[2]) || 1;
  r = [r[0] / rl, 0, r[2] / rl];
  // up = r x f
  const u: V3 = [r[1] * f[2] - r[2] * f[1], r[2] * f[0] - r[0] * f[2], r[0] * f[1] - r[1] * f[0]];
  const t = Math.tan((v.fov / 2) * DEG);
  // size is a share of the screen height, or of its width for a picture wider than the 16:9 game window
  const Ht = 2 * t * v.size * Math.min(1, SCREEN_ASPECT / Math.max(imgAspect, 1e-3));
  return {
    E: eyeOf(v),
    f, r, u, t, Ht,
    Wt: Ht * imgAspect,
    cx0: v.offsetX * 2 * t,
    cy0: v.offsetY * 2 * t,
  };
}

/** Point at view depth z (distance along the forward axis) on the ray through tangent coords (sx, sy). */
export function pointAt(c: Cam, sx: number, sy: number, z: number): V3 {
  return [
    c.E[0] + z * (c.f[0] + sx * c.r[0] + sy * c.u[0]),
    c.E[1] + z * (c.f[1] + sx * c.r[1] + sy * c.u[1]),
    c.E[2] + z * (c.f[2] + sx * c.r[2] + sy * c.u[2]),
  ];
}

/** Minecraft command to stand on the spot (run where the feet block is), facing the right way. */
export function tpCommand(v: ViewInput): string {
  const yaw = +v.yaw.toFixed(2);
  const pitch = +v.pitch.toFixed(2);
  const rel = (n: number) => (n ? `~${+n.toFixed(2)}` : '~');
  return `/execute align xyz run tp @s ${feetInBlock(v).map(rel).join(' ')} ${yaw} ${pitch}`;
}
