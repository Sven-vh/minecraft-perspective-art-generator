// Turns a picture into blocks that line up from one viewpoint.
// Pure computation: runs in a Web Worker (and in Node for tests).
//
// 1. Sample the picture on a screen-space grid that covers it as seen from the eye.
// 2. Pick a depth for every grid pixel (depends on the layout mode), and put a block where that
//    pixel's sight line reaches that depth. Every picture pixel then hits a block by construction.
// 3. Rasterise all blocks from the eye (CPU z-buffer of block faces) to learn which block, and
//    which face of it, is seen at every pixel.
// 4. Trim blocks that mostly stick out past the picture, refill holes further away, drop hidden blocks.
// 5. Give every block the palette block whose (shaded) faces best match the pixels it covers.

import { FACE_SHADE, linToOklab, linearToSrgb, toLinear, srgbToLinear } from '../color.ts';
import { makeCamera, type Cam, type V3 } from './camera.ts';
import type { Settings } from '../settings.ts';

export interface GenBlock {
  rgb: number[][]; // per face: up, down, north, south, east, west
  noise: number;
}

export interface GenRequest {
  id: number;
  img: { data: Uint8ClampedArray; w: number; h: number };
  settings: Settings;
  blocks: GenBlock[];
  /** A camera to use instead of the one from the view settings (the faces of a 360° picture). */
  cam?: Cam;
  /** Part of a 360° picture: depth patterns follow the direction, so they continue across the cube faces. */
  pano?: boolean;
  /** Varies the random choices (per cube face) without changing the seed of smooth patterns such as waves. */
  salt?: number;
  /** The face-shading exposure to match colours for, instead of this view's own (one value for all cube faces). */
  exposure?: number;
}

export interface GenStats {
  blocks: number;
  coverage: number; // share of picture pixels that show a block
  deltaE: number; // mean OKLab distance x100 between picture and in-game view
  spill: number; // block pixels outside the picture, relative to the picture
  ms: number;
  tallFar: number; // picture height in blocks at the far distance
  tallNear: number;
  exposure: number; // average Minecraft face brightness seen from the spot
  gridW: number;
  gridH: number;
  faces?: number; // a 360° picture: built from this many cube faces of gridW x gridH
}

export interface GenResult {
  id: number;
  count: number;
  pos: Int32Array; // x, y, z per block, relative to the feet block
  block: Uint16Array; // index into the request's block list
  rw: number;
  rh: number;
  render: Uint8ClampedArray; // in-game view from the spot (RGBA, transparent = sky)
  target: Uint8ClampedArray; // the picture on the same grid
  imgRect: [number, number, number, number];
  stats: GenStats;
  min: V3;
  max: V3;
  /** top of the ground: blocks below it are buried, only a top face level with it shows (-1e9 = no ground) */
  ground: number;
  error?: string;
}

export type Progress = (stage: string, pct: number) => void;

// ---------- small helpers ----------

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hash2(x: number, y: number, seed: number) {
  let h = Math.imul(x, 374761393) + Math.imul(y, 668265263) + Math.imul(seed, 2246822519);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

function valueNoise(x: number, y: number, seed: number) {
  const xi = Math.floor(x), yi = Math.floor(y);
  const xf = x - xi, yf = y - yi;
  const sx = xf * xf * (3 - 2 * xf), sy = yf * yf * (3 - 2 * yf);
  const a = hash2(xi, yi, seed), b = hash2(xi + 1, yi, seed);
  const c = hash2(xi, yi + 1, seed), d = hash2(xi + 1, yi + 1, seed);
  return a + (b - a) * sx + (c - a) * sy + (a - b - c + d) * sx * sy;
}

function hash3(x: number, y: number, z: number, seed: number) {
  return hash2(x + Math.imul(z, 1103515245), y ^ Math.imul(z, 12345), seed);
}

/** Smooth 3D value noise, for patterns on the sphere of directions. */
function valueNoise3(x: number, y: number, z: number, seed: number) {
  const xi = Math.floor(x), yi = Math.floor(y), zi = Math.floor(z);
  const s = (t: number) => t * t * (3 - 2 * t);
  const fx = s(x - xi), fy = s(y - yi), fz = s(z - zi);
  const l = (a: number, b: number, t: number) => a + (b - a) * t;
  const c = (dx: number, dy: number, dz: number) => hash3(xi + dx, yi + dy, zi + dz, seed);
  return l(
    l(l(c(0, 0, 0), c(1, 0, 0), fx), l(c(0, 1, 0), c(1, 1, 0), fx), fy),
    l(l(c(0, 0, 1), c(1, 0, 1), fx), l(c(0, 1, 1), c(1, 1, 1), fx), fy),
    fz,
  );
}

function fbm3(x: number, y: number, z: number, seed: number) {
  let v = 0, amp = 0.5, sum = 0;
  for (let o = 0; o < 4; o++) {
    v += amp * valueNoise3(x, y, z, seed + o * 101);
    sum += amp;
    x *= 2.03; y *= 2.03; z *= 2.03; amp *= 0.5;
  }
  return v / sum;
}

function fbm(x: number, y: number, seed: number) {
  let v = 0, amp = 0.5, sum = 0;
  for (let o = 0; o < 4; o++) {
    v += amp * valueNoise(x, y, seed + o * 101);
    sum += amp;
    x *= 2.03; y *= 2.03; amp *= 0.5;
  }
  return v / sum;
}

/** 0..1 -> 0..1 skewed toward near (bias < 0) or far (bias > 0). */
function biasCurve(u: number, bias: number) {
  return bias >= 0 ? 1 - (1 - u) ** (1 + bias * 3) : u ** (1 - bias * 3);
}

// Face codes used by the rasteriser: 0 +X, 1 -X, 2 +Y, 3 -Y, 4 +Z, 5 -Z.
// Palette face order: 0 up, 1 down, 2 north(-Z), 3 south(+Z), 4 east(+X), 5 west(-X).
const FACE_TO_PAL = [4, 5, 0, 1, 3, 2];
const QUAD = [
  [1, 3, 7, 5],
  [0, 4, 6, 2],
  [2, 6, 7, 3],
  [0, 1, 5, 4],
  [4, 5, 7, 6],
  [0, 2, 3, 1],
];

const MARGIN = 0.06;

export function generate(req: GenRequest, progress: Progress = () => {}): GenResult {
  const t0 = performance.now();
  const s = req.settings;
  const L = s.layout;
  const { w: imgW, h: imgH, data: img } = req.img;
  const cam = req.cam ?? makeCamera(s.view, imgW / imgH);
  const [E0, E1, E2] = cam.E;
  const [f0, f1, f2] = cam.f;
  const [r0, r1, r2] = cam.r;
  const [u0, u1, u2] = cam.u;
  const near = Math.max(2.5, Math.min(L.near, L.far - 1));
  const far = Math.max(near + 1, L.far);
  const rng = mulberry32(L.seed * 7919 + 17 + (req.salt ?? 0) * 104729);

  // ---------- grid ----------
  const q = s.quality === 'draft' ? 1.7 : s.quality === 'high' ? 3.6 : 2.5;
  const maxRh = s.quality === 'draft' ? 520 : s.quality === 'high' ? 1300 : 860;
  let rhImg = Math.round(q * far * cam.Ht);
  rhImg = Math.max(160, Math.min(maxRh, rhImg));
  const aspect = cam.Wt / cam.Ht;
  const maxPx = s.quality === 'high' ? 3.2e6 : 1.8e6;
  const est = rhImg * rhImg * aspect * (1 + 2 * MARGIN) ** 2;
  if (est > maxPx) rhImg = Math.floor(rhImg * Math.sqrt(maxPx / est));
  const pxPerT = rhImg / cam.Ht;
  const rh = Math.round(rhImg * (1 + 2 * MARGIN));
  const rw = Math.max(16, Math.round(cam.Wt * (1 + 2 * MARGIN) * pxPerT));
  const N = rw * rh;
  const gx0 = cam.cx0 - rw / pxPerT / 2;
  const gy1 = cam.cy0 + rh / pxPerT / 2;
  const imgLeft = (cam.cx0 - cam.Wt / 2 - gx0) * pxPerT;
  const imgTop = (gy1 - (cam.cy0 + cam.Ht / 2)) * pxPerT;
  const imgRect: [number, number, number, number] = [imgLeft, imgTop, imgLeft + cam.Wt * pxPerT, imgTop + cam.Ht * pxPerT];
  const SX = new Float64Array(rw);
  const SY = new Float64Array(rh);
  for (let i = 0; i < rw; i++) SX[i] = gx0 + (i + 0.5) / pxPerT;
  for (let j = 0; j < rh; j++) SY[j] = gy1 - (j + 0.5) / pxPerT;

  // ---------- sample the picture ----------
  progress('Sampling the picture', 0.02);
  const lin = new Float32Array(N * 3);
  const lab = new Float32Array(N * 3);
  const alpha = new Float32Array(N);
  const mask = new Uint8Array(N);
  const target = new Uint8ClampedArray(N * 4);
  const srcPerPx = imgW / (cam.Wt * pxPerT);
  const half = Math.max(0.5, srcPerPx / 2);
  let maskCount = 0;
  for (let j = 0; j < rh; j++) {
    const iyc = ((j + 0.5 - imgTop) / (imgRect[3] - imgTop)) * imgH;
    if (iyc < 0 || iyc >= imgH) continue;
    const ya = Math.max(0, Math.floor(iyc - half + 0.5)), yb = Math.min(imgH - 1, Math.max(ya, Math.ceil(iyc + half - 0.5) - 1));
    for (let i = 0; i < rw; i++) {
      const ixc = ((i + 0.5 - imgLeft) / (imgRect[2] - imgLeft)) * imgW;
      if (ixc < 0 || ixc >= imgW) continue;
      const xa = Math.max(0, Math.floor(ixc - half + 0.5)), xb = Math.min(imgW - 1, Math.max(xa, Math.ceil(ixc + half - 0.5) - 1));
      let sr = 0, sg = 0, sb = 0, sa = 0, n = 0;
      for (let y = ya; y <= yb; y++) {
        let o = (y * imgW + xa) * 4;
        for (let x = xa; x <= xb; x++, o += 4) {
          const a = img[o + 3] / 255;
          sr += toLinear(img[o]) * a; sg += toLinear(img[o + 1]) * a; sb += toLinear(img[o + 2]) * a; sa += a; n++;
        }
      }
      const p = j * rw + i;
      const a = sa / n;
      alpha[p] = a;
      if (sa > 0) {
        lin[p * 3] = sr / sa; lin[p * 3 + 1] = sg / sa; lin[p * 3 + 2] = sb / sa;
      }
      linToOklab(lin[p * 3], lin[p * 3 + 1], lin[p * 3 + 2], lab, p * 3);
      if (a >= s.image.alphaCut) { mask[p] = 1; maskCount++; }
      target[p * 4] = Math.round(linearToSrgb(lin[p * 3]) * 255);
      target[p * 4 + 1] = Math.round(linearToSrgb(lin[p * 3 + 1]) * 255);
      target[p * 4 + 2] = Math.round(linearToSrgb(lin[p * 3 + 2]) * 255);
      target[p * 4 + 3] = mask[p] ? 255 : 0;
    }
  }

  const emptyResult = (error: string): GenResult => ({
    id: req.id, count: 0, pos: new Int32Array(0), block: new Uint16Array(0), rw, rh,
    render: new Uint8ClampedArray(N * 4), target, imgRect,
    stats: { blocks: 0, coverage: 0, deltaE: 0, spill: 0, ms: performance.now() - t0, tallFar: 0, tallNear: 0, exposure: 1, gridW: rw, gridH: rh },
    min: [0, 0, 0], max: [0, 0, 0], ground: -1e9, error,
  });
  if (!req.blocks.length) return emptyResult('No blocks are switched on. Turn on at least one block group.');
  if (!maskCount) return emptyResult('The picture is empty after removing the background.');

  // ---------- detail map: how big a block may look on screen at each pixel ----------
  // zMin[p]: the nearest depth a block may have at pixel p and still show the detail around it.
  const zMin = new Float32Array(N).fill(near);
  const detailModes = L.mode === 'shards' || L.mode === 'layers' || L.mode === 'dust' || L.mode === 'wave';
  if (L.detail > 0 && detailModes) {
    progress('Finding detailed areas', 0.06);
    const W1 = rw + 1;
    const I = [new Float64Array(W1 * (rh + 1)), new Float64Array(W1 * (rh + 1)), new Float64Array(W1 * (rh + 1)), new Float64Array(W1 * (rh + 1))];
    for (let j = 0; j < rh; j++) {
      let a0 = 0, a1 = 0, a2 = 0, a3 = 0;
      for (let i = 0; i < rw; i++) {
        const p = j * rw + i;
        // Background counts as a very different colour, so blocks along the outline stay small.
        const l = mask[p] ? lab[p * 3] : -0.6, a = mask[p] ? lab[p * 3 + 1] : 0, b = mask[p] ? lab[p * 3 + 2] : 0;
        a0 += l; a1 += a; a2 += b; a3 += l * l + a * a + b * b;
        const o = (j + 1) * W1 + i + 1;
        I[0][o] = I[0][o - W1] + a0; I[1][o] = I[1][o - W1] + a1; I[2][o] = I[2][o - W1] + a2; I[3][o] = I[3][o - W1] + a3;
      }
    }
    const box = (k: number, x0: number, y0: number, x1: number, y1: number) =>
      I[k][y1 * W1 + x1] - I[k][y0 * W1 + x1] - I[k][y1 * W1 + x0] + I[k][y0 * W1 + x0];
    const tau2 = 0.05 * 0.05;
    const kMin = Math.max(2, Math.round(q));
    for (let j = 0; j < rh; j++) {
      for (let i = 0; i < rw; i++) {
        const p = j * rw + i;
        if (!mask[p]) continue;
        let F = kMin;
        for (let k = kMin * 2; k <= 256; k *= 2) {
          const h = k >> 1;
          const x0 = Math.max(0, i - h), y0 = Math.max(0, j - h), x1 = Math.min(rw, i + h), y1 = Math.min(rh, j + h);
          const n = (x1 - x0) * (y1 - y0);
          const m0 = box(0, x0, y0, x1, y1) / n, m1 = box(1, x0, y0, x1, y1) / n, m2 = box(2, x0, y0, x1, y1) / n;
          const v = box(3, x0, y0, x1, y1) / n - (m0 * m0 + m1 * m1 + m2 * m2);
          if (v > tau2) break;
          F = k;
        }
        const zd = Math.min(far, Math.max(near, (1.4 * pxPerT) / F));
        zMin[p] = near + L.detail * (zd - near);
      }
    }
  }

  // ---------- voxel store ----------
  let cap = 1 << 15;
  let vx = new Int32Array(cap), vy = new Int32Array(cap), vz = new Int32Array(cap);
  let vsrc = new Int32Array(cap);
  let alive = new Uint8Array(cap), extr = new Uint8Array(cap), keep = new Uint8Array(cap); // keep: ground strips, thinner than a pixel here
  let V = 0;
  const keyOf = (x: number, y: number, z: number) => ((x + 4096) * 8192 + (y + 4096)) * 8192 + (z + 4096);
  const index = new Map<number, number>();
  const floorY = Math.round(L.floorY);
  const usesFloor = L.mode === 'floor' || L.mode === 'room';
  const clipY = s.cleanup.ground ? (usesFloor ? Math.min(s.cleanup.groundY, floorY) : s.cleanup.groundY) : -1e9;
  // the ground surface: floors are laid level with it, and the terrain hides the sides of anything sunk into it
  const ground = usesFloor ? floorY + 1 : s.cleanup.ground ? s.cleanup.groundY : -1e9;
  // Looking down: a sight line that reaches the ground before its block's depth would end under the terrain and be
  // cut off. That part of the picture is painted on the ground instead: a block laid level with the surface, top only.
  const paintGround = !usesFloor && ground > -1e8;
  let groundLayer = false; // set while placing such a painted block, so the top terrain layer is allowed
  const excluded = (x: number, y: number, z: number) => {
    if (y < clipY && !(groundLayer && y === ground - 1)) return true;
    const dx = x + 0.5 - E0, dy = y + 0.5 - E1, dz = z + 0.5 - E2;
    return dx * dx + dy * dy + dz * dz < 4.8;
  };
  function grow() {
    cap *= 2;
    const g = <T extends Int32Array | Uint8Array>(a: T): T => {
      const n = new (a.constructor as { new (n: number): T })(cap);
      n.set(a);
      return n;
    };
    vx = g(vx); vy = g(vy); vz = g(vz); vsrc = g(vsrc); alive = g(alive); extr = g(extr); keep = g(keep);
  }
  /** Adds a block; returns its index, or -1 if excluded / already there. */
  function addVoxel(x: number, y: number, z: number, src: number, isExtr: boolean): number {
    if (excluded(x, y, z)) return -1;
    const k = keyOf(x, y, z);
    if (index.has(k)) return -1;
    if (V === cap) grow();
    vx[V] = x; vy[V] = y; vz[V] = z; vsrc[V] = src; alive[V] = 1; extr[V] = isExtr ? 1 : 0; keep[V] = 0;
    index.set(k, V);
    return V++;
  }
  const placeAt = (p: number, z: number, isExtr = false) => {
    const sx = SX[p % rw], sy = SY[(p / rw) | 0];
    return addVoxel(
      Math.floor(E0 + z * (f0 + sx * r0 + sy * u0)),
      Math.floor(E1 + z * (f1 + sx * r1 + sy * u1)),
      Math.floor(E2 + z * (f2 + sx * r2 + sy * u2)),
      p, isExtr,
    );
  };

  // ---------- rasteriser ----------
  const wBuf = new Float32Array(N);
  const idBuf = new Int32Array(N).fill(-1);
  const faceBuf = new Uint8Array(N);
  const cX = new Float64Array(8), cY = new Float64Array(8), cW = new Float64Array(8);
  function rasterQuad(a: number, b: number, c: number, d: number, face: number, vi: number) {
    const xs = [cX[a], cX[b], cX[c], cX[d]], ys = [cY[a], cY[b], cY[c], cY[d]];
    let minX = Math.min(xs[0], xs[1], xs[2], xs[3]), maxX = Math.max(xs[0], xs[1], xs[2], xs[3]);
    let minY = Math.min(ys[0], ys[1], ys[2], ys[3]), maxY = Math.max(ys[0], ys[1], ys[2], ys[3]);
    const x0 = Math.max(0, Math.floor(minX - 0.5)), x1 = Math.min(rw - 1, Math.ceil(maxX - 0.5));
    const y0 = Math.max(0, Math.floor(minY - 0.5)), y1 = Math.min(rh - 1, Math.ceil(maxY - 0.5));
    if (x0 > x1 || y0 > y1) return;
    const xa = xs[0], ya = ys[0], wa = cW[a];
    const det = (xs[1] - xa) * (ys[2] - ya) - (xs[2] - xa) * (ys[1] - ya);
    if (Math.abs(det) < 1e-9) return;
    const A = ((cW[b] - wa) * (ys[2] - ya) - (cW[c] - wa) * (ys[1] - ya)) / det;
    const B = ((cW[c] - wa) * (xs[1] - xa) - (cW[b] - wa) * (xs[2] - xa)) / det;
    const C = wa - A * xa - B * ya;
    let area = 0;
    for (let k = 0; k < 4; k++) { const n = (k + 1) & 3; area += xs[k] * ys[n] - xs[n] * ys[k]; }
    const sg = area >= 0 ? 1 : -1;
    // edge k: inside when sg * ((x[n]-x[k])*(qy-y[k]) - (y[n]-y[k])*(qx-x[k])) >= 0
    const ex = [0, 0, 0, 0], ey = [0, 0, 0, 0], ec = [0, 0, 0, 0];
    for (let k = 0; k < 4; k++) {
      const n = (k + 1) & 3;
      ex[k] = -sg * (ys[n] - ys[k]);
      ey[k] = sg * (xs[n] - xs[k]);
      ec[k] = -(ex[k] * xs[k] + ey[k] * ys[k]);
    }
    const eps = -1e-7;
    for (let py = y0; py <= y1; py++) {
      const qy = py + 0.5;
      const row = py * rw;
      for (let px = x0; px <= x1; px++) {
        const qx = px + 0.5;
        if (ex[0] * qx + ey[0] * qy + ec[0] < eps || ex[1] * qx + ey[1] * qy + ec[1] < eps ||
            ex[2] * qx + ey[2] * qy + ec[2] < eps || ex[3] * qx + ey[3] * qy + ec[3] < eps) continue;
        const w = A * qx + B * qy + C;
        const o = row + px;
        if (w > wBuf[o]) { wBuf[o] = w; idBuf[o] = vi; faceBuf[o] = face; }
      }
    }
  }
  function raster(vi: number) {
    const x = vx[vi], y = vy[vi], z = vz[vi];
    const mx = x - E0, my = y - E1, mz = z - E2;
    const bx = mx * r0 + my * r1 + mz * r2;
    const by = mx * u0 + my * u1 + mz * u2;
    const bz = mx * f0 + my * f1 + mz * f2;
    for (let k = 0; k < 8; k++) {
      const i = k & 1, j = (k >> 1) & 1, l = (k >> 2) & 1;
      const X = bx + i * r0 + j * r1 + l * r2;
      const Y = by + i * u0 + j * u1 + l * u2;
      const Z = bz + i * f0 + j * f1 + l * f2;
      if (Z < 0.05) return;
      cX[k] = (X / Z - gx0) * pxPerT;
      cY[k] = (gy1 - Y / Z) * pxPerT;
      cW[k] = 1 / Z;
    }
    if (y + 1 <= ground) {
      // buried: only its top can be seen, level with the ground
      if (E1 > y + 1 && y + 1 === ground) rasterQuad(QUAD[2][0], QUAD[2][1], QUAD[2][2], QUAD[2][3], 2, vi);
      return;
    }
    if (E0 > x + 1) rasterQuad(QUAD[0][0], QUAD[0][1], QUAD[0][2], QUAD[0][3], 0, vi);
    else if (E0 < x) rasterQuad(QUAD[1][0], QUAD[1][1], QUAD[1][2], QUAD[1][3], 1, vi);
    if (E1 > y + 1) rasterQuad(QUAD[2][0], QUAD[2][1], QUAD[2][2], QUAD[2][3], 2, vi);
    else if (E1 < y) rasterQuad(QUAD[3][0], QUAD[3][1], QUAD[3][2], QUAD[3][3], 3, vi);
    if (E2 > z + 1) rasterQuad(QUAD[4][0], QUAD[4][1], QUAD[4][2], QUAD[4][3], 4, vi);
    else if (E2 < z) rasterQuad(QUAD[5][0], QUAD[5][1], QUAD[5][2], QUAD[5][3], 5, vi);
  }
  function rasterAll() {
    wBuf.fill(0);
    idBuf.fill(-1);
    for (let v = 0; v < V; v++) if (alive[v]) raster(v);
  }

  // ---------- depth per pixel ----------
  progress('Choosing depths', 0.12);
  const depth = new Float32Array(N).fill(NaN);
  const sampleZ = (lo: number) => {
    const a = Math.max(near, Math.min(far, lo));
    return a + biasCurve(rng(), L.bias) * (far - a);
  };

  if (L.mode === 'shards' || L.mode === 'layers') {
    const cs = Math.max(3, rhImg / Math.max(1, L.pieces));
    const gw = Math.ceil(rw / cs) + 1, gh = Math.ceil(rh / cs) + 1;
    const label = new Int32Array(N).fill(-1);
    // seeds for voronoi pieces
    const seedX = new Float64Array(gw * gh), seedY = new Float64Array(gw * gh);
    for (let gj = 0; gj < gh; gj++) for (let gi = 0; gi < gw; gi++) {
      seedX[gj * gw + gi] = (gi + 0.5 + (rng() - 0.5) * 0.9) * cs;
      seedY[gj * gw + gi] = (gj + 0.5 + (rng() - 0.5) * 0.9) * cs;
    }
    const cellOf = (i: number, j: number) => {
      const gi = Math.floor(i / cs), gj = Math.floor(j / cs);
      if (L.shape === 'grid') return gj * gw + gi;
      let best = -1, bd = Infinity;
      for (let dj = -1; dj <= 1; dj++) for (let di = -1; di <= 1; di++) {
        const a = gi + di, b = gj + dj;
        if (a < 0 || b < 0 || a >= gw || b >= gh) continue;
        const k = b * gw + a;
        const d = (seedX[k] - i - 0.5) ** 2 + (seedY[k] - j - 0.5) ** 2;
        if (d < bd) { bd = d; best = k; }
      }
      return best;
    };
    if (L.shape === 'color') {
      // colour classes: nearest palette colour, via a small cache
      const cls = new Int32Array(N).fill(-1);
      const pl = req.blocks.map(b => { const o = [0, 0, 0]; linToOklab(srgbToLinear(b.rgb[2][0] / 255), srgbToLinear(b.rgb[2][1] / 255), srgbToLinear(b.rgb[2][2] / 255), o); return o; });
      const cache = new Map<number, number>();
      for (let p = 0; p < N; p++) {
        if (!mask[p]) continue;
        const kl = Math.round(lab[p * 3] * 40), ka = Math.round(lab[p * 3 + 1] * 60), kb = Math.round(lab[p * 3 + 2] * 60);
        const key = (kl * 256 + ka + 128) * 256 + kb + 128;
        let c = cache.get(key);
        if (c === undefined) {
          let bd = Infinity; c = 0;
          for (let b = 0; b < pl.length; b++) {
            const d = (pl[b][0] - lab[p * 3]) ** 2 + (pl[b][1] - lab[p * 3 + 1]) ** 2 + (pl[b][2] - lab[p * 3 + 2]) ** 2;
            if (d < bd) { bd = d; c = b; }
          }
          cache.set(key, c);
        }
        cls[p] = c;
      }
      // connected regions of one colour, cut further by the voronoi pieces
      const region = new Int32Array(N).fill(-1);
      let regions = 0;
      const stack: number[] = [];
      for (let p0 = 0; p0 < N; p0++) {
        if (cls[p0] < 0 || region[p0] >= 0) continue;
        const c = cls[p0];
        region[p0] = regions;
        stack.push(p0);
        while (stack.length) {
          const p = stack.pop()!;
          const i = p % rw, j = (p / rw) | 0;
          const nb = [i > 0 ? p - 1 : -1, i < rw - 1 ? p + 1 : -1, j > 0 ? p - rw : -1, j < rh - 1 ? p + rw : -1];
          for (const n of nb) if (n >= 0 && region[n] < 0 && cls[n] === c) { region[n] = regions; stack.push(n); }
        }
        regions++;
      }
      const ids = new Map<number, number>();
      for (let p = 0; p < N; p++) {
        if (region[p] < 0) continue;
        const k = region[p] * (gw * gh) + cellOf(p % rw, (p / rw) | 0);
        let id = ids.get(k);
        if (id === undefined) { id = ids.size; ids.set(k, id); }
        label[p] = id;
      }
    } else {
      for (let p = 0; p < N; p++) if (mask[p]) label[p] = cellOf(p % rw, (p / rw) | 0);
    }
    // per piece: centroid and the nearest allowed depth
    let nl = 0;
    for (let p = 0; p < N; p++) if (label[p] + 1 > nl) nl = label[p] + 1;
    const cxs = new Float64Array(nl), cys = new Float64Array(nl), cnt = new Float64Array(nl), zlo = new Float32Array(nl).fill(near);
    for (let p = 0; p < N; p++) {
      const l = label[p];
      if (l < 0) continue;
      cxs[l] += SX[p % rw]; cys[l] += SY[(p / rw) | 0]; cnt[l]++;
      if (zMin[p] > zlo[l]) zlo[l] = zMin[p];
    }
    const pz = new Float32Array(nl), pn = new Float64Array(nl * 3);
    const levels = Math.max(2, Math.round(L.levels));
    for (let l = 0; l < nl; l++) {
      if (!cnt[l]) continue;
      cxs[l] /= cnt[l]; cys[l] /= cnt[l];
      let z = sampleZ(near);
      if (L.mode === 'layers') {
        const step = (far - near) / (levels - 1);
        z = near + Math.round((z - near) / step) * step;
        while (z < zlo[l] - 1e-6 && z < far) z += step;
        z = Math.min(far, z);
      } else z = Math.max(z, zlo[l]);
      pz[l] = z;
      const tilt = L.mode === 'layers' ? 0 : L.tilt * 1.15 * rng();
      const th = rng() * Math.PI * 2;
      pn[l * 3] = Math.sin(tilt) * Math.cos(th); pn[l * 3 + 1] = Math.sin(tilt) * Math.sin(th); pn[l * 3 + 2] = Math.cos(tilt);
    }
    for (let p = 0; p < N; p++) {
      const l = label[p];
      if (l < 0) continue;
      const nx = pn[l * 3], ny = pn[l * 3 + 1], nz = pn[l * 3 + 2];
      const d = nx * cxs[l] * pz[l] + ny * cys[l] * pz[l] + nz * pz[l];
      let z = d / (nx * SX[p % rw] + ny * SY[(p / rw) | 0] + nz);
      if (!(z > 0)) z = pz[l];
      depth[p] = Math.max(near * 0.6, Math.min(far * 1.25, z));
    }
  } else if (L.mode === 'wave') {
    for (let p = 0; p < N; p++) {
      if (!mask[p]) continue;
      let w: number;
      if (req.pano) {
        // noise over the directions, so the waves run on across the faces of a 360° picture
        const sx = SX[p % rw], sy = SY[(p / rw) | 0];
        const dx = f0 + sx * r0 + sy * u0, dy = f1 + sx * r1 + sy * u1, dz = f2 + sx * r2 + sy * u2;
        const k = (L.noiseScale * 0.8) / Math.hypot(dx, dy, dz);
        w = fbm3(dx * k + 50, dy * k + 50, dz * k + 50, L.seed);
      } else {
        const u = ((SX[p % rw] - cam.cx0) / cam.Ht) * L.noiseScale, v = ((SY[(p / rw) | 0] - cam.cy0) / cam.Ht) * L.noiseScale;
        w = fbm(u + 50, v + 50, L.seed);
      }
      const n = Math.min(1, Math.max(0, (w - 0.5) * 1.8 + 0.5));
      depth[p] = Math.max(near + n * (far - near), zMin[p]);
    }
  } else if (L.mode === 'relief') {
    for (let p = 0; p < N; p++) {
      if (!mask[p]) continue;
      const l = Math.min(1, Math.max(0, lab[p * 3]));
      depth[p] = L.invert ? near + l * (far - near) : far - l * (far - near);
    }
  } else if (L.mode === 'flat') {
    for (let p = 0; p < N; p++) if (mask[p]) depth[p] = far;
  } else if (usesFloor) {
    // Planes of a box around the viewer: floor, back wall, side walls (room only).
    // Each plane: normal n (pointing away from the viewer) and offset d with n.P = d. We want the
    // nearest plane the ray reaches.
    const planes: { n: V3; d: number }[] = [];
    planes.push({ n: [0, -1, 0], d: -(floorY + 1 - 1e-3) });
    if (L.mode === 'room' && req.pano) {
      // all round: a closed box with the viewer inside, walls along the world axes so they are flat in blocks
      const halfW = Math.max(2, L.roomWidth / 2), halfL = Math.max(2, L.roomDepth / 2);
      const along = !L.alignWalls ? null : Math.abs(Math.sin((s.view.yaw * Math.PI) / 180)) > Math.SQRT1_2 ? 'x' : 'z';
      const [hx, hz] = along === 'x' ? [halfL, halfW] : along === 'z' ? [halfW, halfL] : [halfW, halfL];
      planes.push({ n: [1, 0, 0], d: E0 + hx }, { n: [-1, 0, 0], d: -(E0 - hx) }, { n: [0, 0, 1], d: E2 + hz }, { n: [0, 0, -1], d: -(E2 - hz) });
      planes.push({ n: [0, 1, 0], d: Math.max(E1 + 1.5, L.ceiling) + 1e-3 });
    } else if (L.mode === 'room') {
      let hx = f0, hz = f2;
      const hl = Math.hypot(hx, hz) || 1;
      hx /= hl; hz /= hl;
      if (L.alignWalls) {
        if (Math.abs(hx) > Math.abs(hz)) { hx = Math.sign(hx); hz = 0; } else { hz = Math.sign(hz) || 1; hx = 0; }
      }
      const sxn = -hz, szn = hx; // horizontal right
      const back = Math.max(4, L.roomDepth), halfW = Math.max(2, L.roomWidth / 2);
      planes.push({ n: [hx, 0, hz], d: hx * E0 + hz * E2 + back });
      planes.push({ n: [sxn, 0, szn], d: sxn * E0 + szn * E2 + halfW });
      planes.push({ n: [-sxn, 0, -szn], d: -(sxn * E0 + szn * E2) + halfW });
    }
    for (let p = 0; p < N; p++) {
      if (!mask[p]) continue;
      const sx = SX[p % rw], sy = SY[(p / rw) | 0];
      const D: V3 = [f0 + sx * r0 + sy * u0, f1 + sx * r1 + sy * u1, f2 + sx * r2 + sy * u2];
      let best = Infinity;
      for (const pl of planes) {
        const nd = pl.n[0] * D[0] + pl.n[1] * D[1] + pl.n[2] * D[2];
        if (nd <= 1e-9) continue;
        const t = (pl.d - (pl.n[0] * E0 + pl.n[1] * E1 + pl.n[2] * E2)) / nd;
        if (t > 0 && t < best) best = t;
      }
      if (best <= far) depth[p] = best;
    }
  }

  // depth where each sight line dips just under the ground surface (Infinity: it never does)
  const zGround = new Float32Array(N).fill(Infinity);
  if (paintGround) {
    for (let p = 0; p < N; p++) {
      if (!mask[p]) continue;
      const dy = f1 + SX[p % rw] * r1 + SY[(p / rw) | 0] * u1;
      if (dy < -1e-6) zGround[p] = (E1 - (ground - 1e-3)) / -dy;
    }
  }
  /** Places a pixel's block at depth z, or on the ground when z would be under it. Returns the block's index. */
  const placeOrPaint = (p: number, z: number) => {
    if (z < zGround[p] - 0.02) return placeAt(p, z);
    depth[p] = zGround[p];
    groundLayer = true;
    const v = placeAt(p, zGround[p]);
    groundLayer = false;
    return v;
  };

  /**
   * Ground seen at a low angle: one pixel's footprint on the ground is a long strip, and blocks between the rows that
   * pixel centres hit would leave stripes of terrain. Lay the whole strip, from the pixel's top edge to its bottom edge.
   * Kept by the clean-up although they are thinner than a pixel here; edge trimming still applies.
   */
  function paintStrips() {
    if (ground < -1e8) return;
    const half = 0.5 / pxPerT, gy = ground - 1e-3;
    groundLayer = paintGround;
    for (let p = 0; p < N; p++) {
      if (!mask[p] || !(depth[p] > 0)) continue;
      const sx = SX[p % rw], sy = SY[(p / rw) | 0];
      if (Math.abs(E1 + depth[p] * (f1 + sx * r1 + sy * u1) - gy) > 2e-3) continue; // not on the ground
      const ends: number[] = [];
      for (const s2 of [sy - half, sy + half]) {
        const dy = f1 + sx * r1 + s2 * u1;
        const z = dy < -1e-6 ? Math.min(far * 1.4, (E1 - gy) / -dy) : far * 1.4;
        ends.push(E0 + z * (f0 + sx * r0 + s2 * u0), E2 + z * (f2 + sx * r2 + s2 * u2));
      }
      const n = Math.min(48, Math.ceil(Math.hypot(ends[2] - ends[0], ends[3] - ends[1]) / 0.5));
      for (let i = 0; i <= n; i++) {
        const t = n ? i / n : 0;
        const v = addVoxel(Math.floor(ends[0] + t * (ends[2] - ends[0])), ground - 1, Math.floor(ends[1] + t * (ends[3] - ends[1])), p, false);
        if (v >= 0) keep[v] = 1;
      }
    }
    groundLayer = false;
  }

  // ---------- place blocks ----------
  progress('Placing blocks', 0.25);
  if (L.mode === 'dust') {
    const order: number[] = [];
    for (let p = 0; p < N; p++) if (mask[p]) order.push(p);
    for (let k = order.length - 1; k > 0; k--) { const m = Math.floor(rng() * (k + 1)); const t = order[k]; order[k] = order[m]; order[m] = t; }
    let done = 0;
    for (const p of order) {
      if (++done % 20000 === 0) progress('Placing blocks', 0.25 + 0.35 * (done / order.length));
      if (idBuf[p] >= 0) continue;
      for (let attempt = 0; attempt < 6; attempt++) {
        const z = sampleZ(zMin[p]);
        const painted = z >= zGround[p] - 0.02;
        const v = placeOrPaint(p, z);
        if (v >= 0) { if (!painted) depth[p] = z; raster(v); break; }
        if (painted) break;
      }
    }
    paintStrips();
    rasterAll();
  } else {
    for (let p = 0; p < N; p++) {
      if (!(depth[p] > 0)) continue;
      placeOrPaint(p, depth[p]);
    }
    paintStrips();
    progress('Looking from the spot', 0.45);
    rasterAll();
  }

  // ---------- trim edges and fill holes ----------
  const inCnt = new Int32Array(V + 1024);
  let inC = inCnt, outC = new Int32Array(V + 1024);
  const countVisible = () => {
    if (inC.length < V) { inC = new Int32Array(cap); outC = new Int32Array(cap); }
    inC.fill(0, 0, V); outC.fill(0, 0, V);
    for (let p = 0; p < N; p++) {
      const id = idBuf[p];
      if (id < 0) continue;
      if (mask[p]) inC[id]++; else outC[id]++;
    }
  };
  const trimLimit = 1 - s.cleanup.trim * 0.8;
  const pushed = new Float32Array(N);
  for (let it = 0; it < 4; it++) {
    progress('Cleaning up edges and holes', 0.6 + it * 0.05);
    countVisible();
    let removed = 0;
    if (s.cleanup.trim > 0) {
      for (let v = 0; v < V; v++) {
        if (!alive[v] || extr[v] || !outC[v]) continue;
        if (outC[v] / (inC[v] + outC[v]) > trimLimit) { alive[v] = 0; removed++; }
      }
      if (removed) rasterAll();
    }
    let added = 0;
    for (let p = 0; p < N; p++) {
      if (!mask[p] || idBuf[p] >= 0 || !(depth[p] > 0)) continue;
      // push this pixel's block a little further away, where it is smaller on screen
      const z = Math.min(far * 1.4, depth[p] * (1.12 + 0.1 * it) + 0.5);
      if (pushed[p] >= z) continue;
      pushed[p] = z;
      // further along would be under the ground, where the terrain hides it: paint it on the ground (once)
      if (E1 + z * (f1 + SX[p % rw] * r1 + SY[(p / rw) | 0] * u1) < ground) {
        if (!paintGround || depth[p] >= zGround[p]) continue;
        const v = placeOrPaint(p, zGround[p]);
        if (v >= 0) { raster(v); added++; }
        continue;
      }
      depth[p] = z;
      const v = placeAt(p, z);
      if (v >= 0) { raster(v); added++; }
    }
    if (!removed && !added) break;
  }

  // ---------- extrude along the line of sight ----------
  if (L.extrude > 0) {
    const stepPx = Math.max(1, Math.round(q / 2));
    for (let j = 0; j < rh; j += stepPx) for (let i = 0; i < rw; i += stepPx) {
      const p = j * rw + i;
      if (!(depth[p] > 0) || idBuf[p] < 0) continue;
      const sx = SX[i], sy = SY[j];
      const dl = Math.hypot(f0 + sx * r0 + sy * u0, f1 + sx * r1 + sy * u1, f2 + sx * r2 + sy * u2);
      for (let k = 1; k <= L.extrude * 1.25; k++) placeAt(p, depth[p] + (k * 0.8) / dl, true);
    }
    rasterAll();
  }

  countVisible();
  if (!s.cleanup.keepHidden) {
    for (let v = 0; v < V; v++) if (alive[v] && !extr[v] && !keep[v] && inC[v] + outC[v] === 0) alive[v] = 0;
  }

  // ---------- colours ----------
  progress('Matching block colours', 0.8);
  // Minecraft darkens block faces (bottoms 50%, sides 60-80%). Matching absolute colours would trade
  // hue for lightness. Instead treat the average shading as the picture's exposure: every face is
  // matched to the picture scaled by that exposure, so the picture keeps its colours and is evenly darker.
  let shadeSum = 0, shadeN = 0;
  for (let p = 0; p < N; p++) {
    if (idBuf[p] < 0 || !mask[p]) continue;
    shadeSum += FACE_SHADE[FACE_TO_PAL[faceBuf[p]]];
    shadeN++;
  }
  const exposure = !s.blocks.shading ? 1 : req.exposure ?? (shadeN ? shadeSum / shadeN : 1);
  const B = req.blocks.length;
  const palLab = new Float32Array(B * 18);
  const palRgb = new Float32Array(B * 18); // shaded sRGB 0..255 for the in-game render
  for (let b = 0; b < B; b++) {
    for (let f = 0; f < 6; f++) {
      const sh = s.blocks.shading ? FACE_SHADE[f] / exposure : 1;
      const c = req.blocks[b].rgb[f];
      linToOklab(srgbToLinear((c[0] / 255) * sh), srgbToLinear((c[1] / 255) * sh), srgbToLinear((c[2] / 255) * sh), palLab, b * 18 + f * 3);
      for (let k = 0; k < 3; k++) palRgb[b * 18 + f * 3 + k] = c[k] * FACE_SHADE[f];
    }
  }
  const calmK = s.blocks.calm * 0.8;
  const acc = new Float32Array(V * 24); // per palette face: r, g, b, count
  for (let p = 0; p < N; p++) {
    const id = idBuf[p];
    if (id < 0 || !mask[p]) continue;
    const o = id * 24 + FACE_TO_PAL[faceBuf[p]] * 4;
    acc[o] += lin[p * 3]; acc[o + 1] += lin[p * 3 + 1]; acc[o + 2] += lin[p * 3 + 2]; acc[o + 3]++;
  }
  const blockOf = new Int32Array(V).fill(-1);
  const tl = [0, 0, 0];
  const faceLab = new Float32Array(18), faceN = new Float32Array(6);
  const bestFor = (nf: number, faces: number[]) => {
    let best = 0, be = Infinity, total = 0;
    for (let k = 0; k < nf; k++) total += faceN[faces[k]];
    for (let b = 0; b < B; b++) {
      let e = calmK * req.blocks[b].noise * total;
      for (let k = 0; k < nf; k++) {
        const f = faces[k], o = b * 18 + f * 3;
        const dl = palLab[o] - faceLab[f * 3], da = palLab[o + 1] - faceLab[f * 3 + 1], db = palLab[o + 2] - faceLab[f * 3 + 2];
        e += faceN[f] * Math.sqrt(dl * dl + da * da + db * db);
        if (e >= be) break;
      }
      if (e < be) { be = e; best = b; }
    }
    return best;
  };
  const faces: number[] = [];
  for (let v = 0; v < V; v++) {
    if (!alive[v] || extr[v]) continue;
    faces.length = 0;
    for (let f = 0; f < 6; f++) {
      const o = v * 24 + f * 4, n = acc[o + 3];
      if (!n) continue;
      linToOklab(acc[o] / n, acc[o + 1] / n, acc[o + 2] / n, faceLab, f * 3);
      faceN[f] = n;
      faces.push(f);
    }
    if (!faces.length) {
      // only seen outside the picture, or hidden: use the colour of the pixel that made it,
      // on the face that points most toward the eye
      const p = vsrc[v];
      linToOklab(lin[p * 3], lin[p * 3 + 1], lin[p * 3 + 2], tl);
      const dx = E0 - (vx[v] + 0.5), dy = E1 - (vy[v] + 0.5), dz = E2 - (vz[v] + 0.5);
      const ax = Math.abs(dx), ay = Math.abs(dy), az = Math.abs(dz);
      const f = ay >= ax && ay >= az ? (dy > 0 ? 0 : 1) : az >= ax ? (dz > 0 ? 3 : 2) : dx > 0 ? 4 : 5;
      faceLab[f * 3] = tl[0]; faceLab[f * 3 + 1] = tl[1]; faceLab[f * 3 + 2] = tl[2]; faceN[f] = 1;
      faces.push(f);
    }
    blockOf[v] = bestFor(faces.length, faces);
  }
  // extruded blocks take the block seen at their source pixel
  for (let v = 0; v < V; v++) {
    if (!alive[v] || !extr[v]) continue;
    const id = idBuf[vsrc[v]];
    blockOf[v] = id >= 0 && blockOf[id] >= 0 ? blockOf[id] : 0;
  }

  // ---------- in-game view and stats ----------
  progress('Measuring the result', 0.92);
  const render = new Uint8ClampedArray(N * 4);
  let covered = 0, spillPx = 0, dSum = 0, want = 0;
  const rl = [0, 0, 0];
  for (let p = 0; p < N; p++) {
    const id = idBuf[p];
    if (mask[p] && (depth[p] > 0 || L.mode === 'dust')) want++;
    if (id < 0) continue;
    const b = blockOf[id] < 0 ? 0 : blockOf[id];
    const o = b * 18 + FACE_TO_PAL[faceBuf[p]] * 3;
    render[p * 4] = palRgb[o]; render[p * 4 + 1] = palRgb[o + 1]; render[p * 4 + 2] = palRgb[o + 2]; render[p * 4 + 3] = 255;
    if (mask[p]) {
      covered++;
      linToOklab(srgbToLinear(palRgb[o] / 255 / exposure), srgbToLinear(palRgb[o + 1] / 255 / exposure), srgbToLinear(palRgb[o + 2] / 255 / exposure), rl);
      dSum += Math.hypot(rl[0] - lab[p * 3], rl[1] - lab[p * 3 + 1], rl[2] - lab[p * 3 + 2]);
    } else spillPx++;
  }

  let count = 0;
  for (let v = 0; v < V; v++) if (alive[v]) count++;
  const pos = new Int32Array(count * 3);
  const block = new Uint16Array(count);
  const min: V3 = [Infinity, Infinity, Infinity], max: V3 = [-Infinity, -Infinity, -Infinity];
  let k = 0;
  for (let v = 0; v < V; v++) {
    if (!alive[v]) continue;
    pos[k * 3] = vx[v]; pos[k * 3 + 1] = vy[v]; pos[k * 3 + 2] = vz[v];
    block[k] = Math.max(0, blockOf[v]);
    if (vx[v] < min[0]) min[0] = vx[v]; if (vy[v] < min[1]) min[1] = vy[v]; if (vz[v] < min[2]) min[2] = vz[v];
    if (vx[v] > max[0]) max[0] = vx[v]; if (vy[v] > max[1]) max[1] = vy[v]; if (vz[v] > max[2]) max[2] = vz[v];
    k++;
  }
  if (!count) { min.fill(0); max.fill(0); }
  progress('Done', 1);
  return {
    id: req.id, count, pos, block, rw, rh, render, target, imgRect, min, max, ground,
    stats: {
      blocks: count,
      coverage: want ? Math.min(1, covered / want) : 0,
      deltaE: covered ? (dSum / covered) * 100 : 0,
      spill: maskCount ? spillPx / maskCount : 0,
      ms: performance.now() - t0,
      tallFar: cam.Ht * far,
      tallNear: cam.Ht * near,
      exposure,
      gridW: rw,
      gridH: rh,
    },
  };
}
