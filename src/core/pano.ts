// 360° pictures. An equirectangular panorama (2:1) wraps all the way round the viewer, so it is cut into the six
// 90° faces of a cube around the eye. Each face is an ordinary picture for the generator, seen through a camera that
// looks along one axis; the six builds are merged into one. Depths along a face's axis agree where two faces meet,
// so planes (Billboard, Room) and brightness depths (Relief) continue across the seams, and Wave uses noise over
// the directions. Piece layouts get a cut along the cube's edges.

import { EYE_HEIGHT, feetInBlock, type Cam, type V3 } from './camera.ts';
import { FACE_SHADE } from '../color.ts';
import { generate, type GenRequest, type GenResult, type Progress } from './generate.ts';

const DEG = Math.PI / 180;
export const FACE_NAMES = ['front', 'right', 'back', 'left', 'up', 'down'];

/** The six face cameras: front (the middle of the panorama, at the view's yaw), right, back, left, up, down.
 *  `feet`: where the feet stand inside their block (see feetInBlock). */
export function faceCams(yawDeg: number, eye: 'stand' | 'sneak', feet: readonly number[] = [0.5, 0, 0.5]): Cam[] {
  const y = yawDeg * DEG;
  const fwd: V3 = [-Math.sin(y), 0, Math.cos(y)];
  const right: V3 = [-Math.cos(y), 0, -Math.sin(y)];
  const up: V3 = [0, 1, 0];
  const neg = (v: V3): V3 => [-v[0], -v[1], -v[2]];
  const E: V3 = [feet[0], feet[1] + EYE_HEIGHT[eye], feet[2]];
  // 90° each way: the picture plane one unit ahead runs from -1 to 1
  const cam = (f: V3, r: V3, u: V3): Cam => ({ E, f, r, u, t: 1, Ht: 2, Wt: 2, cx0: 0, cy0: 0 });
  return [
    cam(fwd, right, up),
    cam(right, neg(fwd), up),
    cam(neg(fwd), neg(right), up),
    cam(neg(right), fwd, up),
    cam(up, right, neg(fwd)), // looking up, the top of the screen points backwards
    cam(neg(up), right, fwd), // looking down, it points forwards
  ];
}

/** Panorama coordinates (0..1) of a direction: u to the right (turning right), v down. */
export function dirToUv(d: readonly number[], yawDeg: number): [number, number] {
  const yaw = Math.atan2(-d[0], d[2]) / DEG;
  const pitch = -Math.asin(Math.max(-1, Math.min(1, d[1] / Math.hypot(d[0], d[1], d[2])))) / DEG;
  const rel = ((((yaw - yawDeg + 180) % 360) + 360) % 360) - 180;
  return [0.5 + rel / 360, 0.5 + pitch / 180];
}

/** One face of the panorama as an S x S picture (bilinear, wrapping round horizontally). */
function faceImage(img: GenRequest['img'], c: Cam, yawDeg: number, S: number): GenRequest['img'] {
  const { data, w, h } = img;
  const out = new Uint8ClampedArray(S * S * 4);
  const d = [0, 0, 0];
  for (let j = 0; j < S; j++) {
    const sy = 1 - (2 * (j + 0.5)) / S;
    for (let i = 0; i < S; i++) {
      const sx = (2 * (i + 0.5)) / S - 1;
      for (let a = 0; a < 3; a++) d[a] = c.f[a] + sx * c.r[a] + sy * c.u[a];
      const [u, v] = dirToUv(d, yawDeg);
      const x = u * w - 0.5, y = Math.max(0, Math.min(h - 1, v * h - 0.5));
      const x0 = Math.floor(x), y0 = Math.floor(y), fx = x - x0, fy = y - y0;
      const xa = ((x0 % w) + w) % w, xb = (xa + 1) % w, ya = y0, yb = Math.min(h - 1, y0 + 1);
      const o = (j * S + i) * 4;
      for (let k = 0; k < 4; k++) {
        const top = data[(ya * w + xa) * 4 + k] * (1 - fx) + data[(ya * w + xb) * 4 + k] * fx;
        const bot = data[(yb * w + xa) * 4 + k] * (1 - fx) + data[(yb * w + xb) * 4 + k] * fx;
        out[o + k] = top * (1 - fy) + bot * fy;
      }
    }
  }
  return { data: out, w: S, h: S };
}

const dot = (a: readonly number[], b: readonly number[]) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

/**
 * How bright Minecraft draws the blocks of a build all round the viewer, on average: looking at a block, each of its
 * faces shows in proportion to the matching component of the direction (tops 100%, sides 80% / 60%, bottoms 50%).
 * Every cube face matches its colours for this one value, so the panorama is evenly bright in game; with each face's
 * own value the sky (block bottoms) would come out darker than the ground (block tops).
 */
export function panoExposure() {
  let sum = 0, wsum = 0;
  for (let j = 0; j < 90; j++) {
    const lat = ((j + 0.5) / 90 - 0.5) * Math.PI, cl = Math.cos(lat);
    for (let i = 0; i < 180; i++) {
      const lon = ((i + 0.5) / 180) * 2 * Math.PI;
      const d = [Math.cos(lon) * cl, Math.sin(lat), Math.sin(lon) * cl];
      const a = [Math.abs(d[0]), Math.abs(d[1]), Math.abs(d[2])];
      // palette faces: 0 up, 1 down, 2 north (-Z), 3 south (+Z), 4 east (+X), 5 west (-X)
      const shade = (a[0] * FACE_SHADE[d[0] > 0 ? 5 : 4] + a[1] * FACE_SHADE[d[1] > 0 ? 1 : 0] + a[2] * FACE_SHADE[d[2] > 0 ? 2 : 3]) / (a[0] + a[1] + a[2]);
      sum += shade * cl; wsum += cl;
    }
  }
  return sum / wsum;
}

export function generatePano(req: GenRequest, progress: Progress = () => {}): GenResult {
  const t0 = performance.now();
  const s = req.settings;
  const yaw = s.view.yaw;
  const cams = faceCams(yaw, s.view.eye, feetInBlock(s.view));
  const S = Math.max(64, Math.min(1024, Math.round(req.img.w / 4)));
  // a face edge is not the picture's edge: nothing to trim there
  const fs = JSON.parse(JSON.stringify(s)) as typeof s;
  fs.cleanup.trim = 0;
  const faces: GenResult[] = [];
  const exposure = panoExposure();
  let firstError = '';
  for (let k = 0; k < 6; k++) {
    const img = faceImage(req.img, cams[k], yaw, S);
    const r = generate({ ...req, img, settings: fs, cam: cams[k], pano: true, salt: k, exposure }, (stage, pct) => progress(`${stage} (${FACE_NAMES[k]})`, (k + pct) / 6.2));
    // a face can be empty (a transparent sky): that is fine, unless every face is
    if (r.error) {
      if (!/empty/.test(r.error)) return { ...r, error: r.error };
      firstError ||= r.error;
    }
    faces.push(r);
  }

  // ---- merge: where two faces put a block in the same place, the face that looks most straight at it wins ----
  progress('Joining the faces', 0.97);
  const E = cams[0].E;
  const owner = (x: number, y: number, z: number) => {
    const d = [x + 0.5 - E[0], y + 0.5 - E[1], z + 0.5 - E[2]];
    let best = 0, bd = -Infinity;
    for (let k = 0; k < 6; k++) { const v = dot(d, cams[k].f); if (v > bd) { bd = v; best = k; } }
    return best;
  };
  const index = new Map<number, number>();
  const px: number[] = [], blk: number[] = [];
  for (let k = 0; k < 6; k++) {
    const r = faces[k];
    for (let i = 0; i < r.count; i++) {
      const x = r.pos[i * 3], y = r.pos[i * 3 + 1], z = r.pos[i * 3 + 2];
      const key = ((x + 8192) * 16384 + (y + 8192)) * 16384 + (z + 8192);
      const at = index.get(key);
      if (at === undefined) { index.set(key, blk.length); px.push(x, y, z); blk.push(r.block[i]); }
      else if (owner(x, y, z) === k) blk[at] = r.block[i];
    }
  }
  const count = blk.length;
  const pos = Int32Array.from(px), block = Uint16Array.from(blk);
  const min: V3 = [Infinity, Infinity, Infinity], max: V3 = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < count; i++) for (let a = 0; a < 3; a++) {
    const v = pos[i * 3 + a];
    if (v < min[a]) min[a] = v;
    if (v > max[a]) max[a] = v;
  }
  if (!count) { min.fill(0); max.fill(0); }

  // ---- the panorama and the in-game view, stitched back from the faces ----
  const inner = faces[0].imgRect[2] - faces[0].imgRect[0];
  const OW = Math.max(512, Math.min(2048, Math.round(inner * 4))), OH = OW / 2;
  const render = new Uint8ClampedArray(OW * OH * 4), target = new Uint8ClampedArray(OW * OH * 4);
  const d = [0, 0, 0];
  for (let j = 0; j < OH; j++) {
    const pitch = ((j + 0.5) / OH - 0.5) * 180 * DEG;
    for (let i = 0; i < OW; i++) {
      const yw = (yaw + ((i + 0.5) / OW - 0.5) * 360) * DEG;
      d[0] = -Math.sin(yw) * Math.cos(pitch); d[1] = -Math.sin(pitch); d[2] = Math.cos(yw) * Math.cos(pitch);
      let k = 0, bd = -Infinity;
      for (let f = 0; f < 6; f++) { const v = dot(d, cams[f].f); if (v > bd) { bd = v; k = f; } }
      const c = cams[k], r = faces[k], R = r.imgRect;
      const sx = dot(d, c.r) / bd, sy = dot(d, c.u) / bd;
      const gx = Math.min(r.rw - 1, Math.max(0, Math.floor(R[0] + ((sx + 1) / 2) * (R[2] - R[0]))));
      const gy = Math.min(r.rh - 1, Math.max(0, Math.floor(R[1] + ((1 - sy) / 2) * (R[3] - R[1]))));
      const so = (gy * r.rw + gx) * 4, o = (j * OW + i) * 4;
      for (let a = 0; a < 4; a++) { render[o + a] = r.render[so + a]; target[o + a] = r.target[so + a]; }
    }
  }

  // ---- stats, weighted by how much of the picture each face holds ----
  let wSum = 0, cov = 0, dE = 0, dW = 0, expo = 0;
  for (const r of faces) {
    let m = 0;
    const R = r.imgRect;
    for (let y = Math.floor(R[1]); y < Math.ceil(R[3]); y++) for (let x = Math.floor(R[0]); x < Math.ceil(R[2]); x++) if (r.target[(y * r.rw + x) * 4 + 3]) m++;
    wSum += m;
    cov += r.stats.coverage * m;
    dE += r.stats.deltaE * r.stats.coverage * m;
    dW += r.stats.coverage * m;
    expo += r.stats.exposure * m;
  }
  if (!count && firstError) return { ...faces[0], error: firstError };
  const st = faces[0].stats;
  return {
    id: req.id, count, pos, block, rw: OW, rh: OH, render, target, imgRect: [0, 0, OW, OH], min, max, ground: faces[0].ground,
    stats: {
      blocks: count,
      coverage: wSum ? cov / wSum : 0,
      deltaE: dW ? dE / dW : 0,
      spill: 0,
      ms: performance.now() - t0,
      tallFar: st.tallFar,
      tallNear: st.tallNear,
      exposure: wSum ? expo / wSum : 1,
      gridW: st.gridW,
      gridH: st.gridH,
      faces: 6,
    },
  };
}
