// The viewpoint camera, in Minecraft conventions.
// World axes: +X east, +Y up, +Z south. The viewer's feet are in block (0,0,0),
// standing at the centre of that block: feet (0.5, 0, 0.5).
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
    E: [0.5, EYE_HEIGHT[v.eye], 0.5],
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
  return `/execute align xyz run tp @s ~0.5 ~ ~0.5 ${yaw} ${pitch}`;
}
