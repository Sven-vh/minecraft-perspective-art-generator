// Pictures: the built-in samples (drawn here, so nothing is copied from elsewhere),
// uploads, text, and the clean-up (background removal and colour adjustments).
import type { Settings } from './settings.ts';
import { hexToRgb } from './color.ts';
import { decodeHdr, isHdr, toneMap, type Hdr } from './hdr.ts';

export const MAX_SIDE = 768;
/** 360° panoramas keep more pixels: they are cut into six faces of up to 1024 x 1024. */
export const PANO_MAX = 4096;
/** Twice as wide as tall: an equirectangular 360° panorama. */
export const panoShaped = (w: number, h: number) => Math.abs(w / h - 2) < 0.08;

export const SAMPLES: { key: string; label: string }[] = [
  { key: 'balloon', label: 'Balloon' },
  { key: 'heart', label: 'Heart' },
  { key: 'planet', label: 'Planet' },
  { key: 'koi', label: 'Koi' },
  { key: 'text', label: 'Text' },
  { key: 'pano', label: '360° panorama' },
];

/** The 360° sample panorama (an .hdr in public/samples), loaded when first picked. */
export const PANO_SAMPLE_URL = 'samples/panorama.hdr';
export const PANO_THUMB_URL = 'samples/panorama-thumb.jpg';

function canvas(w: number, h: number) {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  return [c, c.getContext('2d', { willReadFrequently: true })!] as const;
}

function drawBalloon(g: CanvasRenderingContext2D) {
  const cx = 256, cy = 200, rx = 158, ry = 176;
  // envelope shape: a circle-ish top narrowing to a neck
  const envelope = new Path2D();
  envelope.moveTo(cx - 52, 392);
  envelope.bezierCurveTo(cx - 150, 320, cx - rx, 250, cx - rx, cy);
  envelope.bezierCurveTo(cx - rx, cy - 110, cx - 92, cy - ry, cx, cy - ry);
  envelope.bezierCurveTo(cx + 92, cy - ry, cx + rx, cy - 110, cx + rx, cy);
  envelope.bezierCurveTo(cx + rx, 250, cx + 150, 320, cx + 52, 392);
  envelope.closePath();
  g.save();
  g.clip(envelope);
  const colors = ['#e63946', '#f7f3e9', '#ffb703', '#f7f3e9', '#e63946', '#219ebc', '#e63946', '#f7f3e9', '#ffb703'];
  const n = colors.length;
  for (let i = 0; i < n; i++) {
    // stripes follow the curve: each is a lens between two ellipse meridians
    const a0 = -1 + (2 * i) / n, a1 = -1 + (2 * (i + 1)) / n;
    g.beginPath();
    g.moveTo(cx, cy - ry);
    g.bezierCurveTo(cx + a0 * rx * 1.5, cy - ry * 0.6, cx + a0 * rx * 1.45, cy + 120, cx + a0 * 52, 400);
    g.lineTo(cx + a1 * 52, 400);
    g.bezierCurveTo(cx + a1 * rx * 1.45, cy + 120, cx + a1 * rx * 1.5, cy - ry * 0.6, cx, cy - ry);
    g.fillStyle = colors[i];
    g.fill();
  }
  // light from the upper left
  const sh = g.createRadialGradient(cx - 70, cy - 90, 20, cx, cy, 260);
  sh.addColorStop(0, 'rgba(255,255,255,0.35)');
  sh.addColorStop(0.5, 'rgba(255,255,255,0)');
  sh.addColorStop(1, 'rgba(20,10,40,0.35)');
  g.fillStyle = sh;
  g.fillRect(0, 0, 512, 512);
  g.restore();
  g.lineWidth = 6;
  g.strokeStyle = '#3d2b1f';
  g.stroke(envelope);
  // ropes and basket
  g.lineWidth = 5;
  g.beginPath();
  g.moveTo(cx - 50, 394); g.lineTo(cx - 34, 440);
  g.moveTo(cx + 50, 394); g.lineTo(cx + 34, 440);
  g.moveTo(cx - 16, 398); g.lineTo(cx - 12, 440);
  g.moveTo(cx + 16, 398); g.lineTo(cx + 12, 440);
  g.stroke();
  g.fillStyle = '#9c6644';
  g.fillRect(cx - 44, 438, 88, 52);
  g.fillStyle = '#7f5539';
  for (let x = cx - 44; x < cx + 44; x += 16) g.fillRect(x, 438, 6, 52);
  g.fillStyle = '#5e3c26';
  g.fillRect(cx - 50, 432, 100, 12);
}

function drawHeart(g: CanvasRenderingContext2D) {
  const p = new Path2D();
  p.moveTo(256, 470);
  p.bezierCurveTo(120, 380, 28, 290, 40, 180);
  p.bezierCurveTo(50, 80, 170, 40, 256, 140);
  p.bezierCurveTo(342, 40, 462, 80, 472, 180);
  p.bezierCurveTo(484, 290, 392, 380, 256, 470);
  const gr = g.createLinearGradient(80, 60, 420, 460);
  gr.addColorStop(0, '#ff6b81');
  gr.addColorStop(1, '#c9184a');
  g.fillStyle = gr;
  g.fill(p);
  g.lineWidth = 10;
  g.strokeStyle = '#590d22';
  g.stroke(p);
  g.fillStyle = 'rgba(255,255,255,0.85)';
  g.beginPath();
  g.ellipse(150, 150, 46, 26, -0.6, 0, Math.PI * 2);
  g.fill();
}

function drawPlanet(g: CanvasRenderingContext2D) {
  const cx = 256, cy = 256;
  const ring = (front: boolean) => {
    g.save();
    g.translate(cx, cy);
    g.rotate(-0.38);
    g.beginPath();
    g.ellipse(0, 0, 236, 62, 0, front ? 0 : Math.PI, front ? Math.PI : Math.PI * 2);
    g.lineWidth = 30;
    g.strokeStyle = '#8ecae6';
    g.stroke();
    g.lineWidth = 10;
    g.strokeStyle = '#023047';
    g.beginPath();
    g.ellipse(0, 0, 236, 62, 0, front ? 0 : Math.PI, front ? Math.PI : Math.PI * 2);
    g.stroke();
    g.restore();
  };
  ring(false);
  const body = g.createRadialGradient(cx - 50, cy - 60, 20, cx, cy, 150);
  body.addColorStop(0, '#ffd166');
  body.addColorStop(0.6, '#f4a261');
  body.addColorStop(1, '#b5541c');
  g.fillStyle = body;
  g.beginPath();
  g.arc(cx, cy, 140, 0, Math.PI * 2);
  g.fill();
  g.save();
  g.beginPath();
  g.arc(cx, cy, 140, 0, Math.PI * 2);
  g.clip();
  g.fillStyle = 'rgba(181,84,28,0.55)';
  for (const [y, h] of [[190, 20], [236, 14], [290, 26], [338, 12]]) g.fillRect(0, y, 512, h);
  g.restore();
  ring(true);
}

function drawKoi(g: CanvasRenderingContext2D) {
  g.save();
  g.translate(256, 256);
  g.rotate(-0.5);
  // tail
  g.fillStyle = '#ff7f11';
  g.beginPath();
  g.moveTo(150, 0);
  g.quadraticCurveTo(230, -90, 250, -70);
  g.quadraticCurveTo(210, 0, 250, 70);
  g.quadraticCurveTo(230, 90, 150, 0);
  g.fill();
  // body
  const body = new Path2D();
  body.moveTo(-200, 0);
  body.bezierCurveTo(-170, -95, 60, -110, 160, 0);
  body.bezierCurveTo(60, 110, -170, 95, -200, 0);
  g.fillStyle = '#fffaf0';
  g.fill(body);
  g.save();
  g.clip(body);
  g.fillStyle = '#ff5400';
  for (const [x, y, r] of [[-90, -30, 55], [30, 20, 60], [110, -20, 40], [-150, 30, 30]]) {
    g.beginPath();
    g.ellipse(x, y, r, r * 0.75, 0.4, 0, Math.PI * 2);
    g.fill();
  }
  g.restore();
  g.lineWidth = 7;
  g.strokeStyle = '#3a1f0f';
  g.stroke(body);
  // fins and eye
  g.fillStyle = '#ffb380';
  g.beginPath(); g.ellipse(-60, 85, 46, 18, 0.7, 0, Math.PI * 2); g.fill();
  g.beginPath(); g.ellipse(-60, -85, 46, 18, -0.7, 0, Math.PI * 2); g.fill();
  g.fillStyle = '#1b1b1f';
  g.beginPath(); g.arc(-160, -18, 10, 0, Math.PI * 2); g.fill();
  g.restore();
}

function drawText(text: string, color: string, outline: string) {
  const t = (text || ' ').slice(0, 40);
  const lines = t.split(/\\n|\n/).slice(0, 3);
  const font = '900 160px "Space Grotesk", "Arial Black", Impact, sans-serif';
  const [, m] = canvas(4, 4);
  m.font = font;
  const w = Math.max(...lines.map(l => m.measureText(l).width), 10) + 60;
  const h = lines.length * 170 + 40;
  const [c, g] = canvas(Math.ceil(w), h);
  g.font = font;
  g.textBaseline = 'middle';
  g.textAlign = 'center';
  g.lineJoin = 'round';
  lines.forEach((l, i) => {
    const y = 20 + 85 + i * 170;
    g.lineWidth = 22;
    g.strokeStyle = outline;
    g.strokeText(l, w / 2, y);
    g.fillStyle = color;
    g.fillText(l, w / 2, y);
  });
  return c;
}

export function sampleCanvas(key: string, s: Settings['image']): HTMLCanvasElement {
  if (key === 'text') return drawText(s.text, s.textColor, s.textOutline);
  const [c, g] = canvas(512, 512);
  if (key === 'heart') drawHeart(g);
  else if (key === 'planet') drawPlanet(g);
  else if (key === 'koi') drawKoi(g);
  else drawBalloon(g);
  return c;
}

/** Draws any image source into ImageData with the long side capped. */
export function toImageData(src: CanvasImageSource & { width: number; height: number }, w = src.width, h = src.height, max = MAX_SIDE): ImageData {
  const k = Math.min(1, max / Math.max(w, h));
  const [, g] = canvas(Math.max(1, Math.round(w * k)), Math.max(1, Math.round(h * k)));
  g.imageSmoothingQuality = 'high';
  g.drawImage(src, 0, 0, g.canvas.width, g.canvas.height);
  return g.getImageData(0, 0, g.canvas.width, g.canvas.height);
}

export async function loadFile(file: Blob): Promise<ImageData> {
  const bmp = await createImageBitmap(file);
  const d = toImageData(bmp, bmp.width, bmp.height, panoShaped(bmp.width, bmp.height) ? PANO_MAX : MAX_SIDE);
  bmp.close();
  return d;
}

/** Whether a file is a Radiance .hdr picture (by name or by its first bytes). */
export async function isHdrFile(file: Blob & { name?: string }) {
  if (/\.(hdr|pic|rgbe)$/i.test(file.name || '')) return true;
  return isHdr(new Uint8Array(await file.slice(0, 16).arrayBuffer()));
}

export async function loadHdr(file: Blob): Promise<Hdr> {
  return decodeHdr(new Uint8Array(await file.arrayBuffer()), PANO_MAX);
}

/** An .hdr picture brought into range with the picture's exposure and tone mapping settings. */
export function hdrImage(hdr: Hdr, s: Settings['image']): ImageData {
  return new ImageData(toneMap(hdr, s.exposure, s.tonemap), hdr.w, hdr.h);
}

/** Background removal and colour adjustments. Returns a new ImageData, cropped to the visible part. */
export function processImage(src: ImageData, s: Settings['image']): ImageData {
  const { width: w, height: h } = src;
  const out = new ImageData(w, h);
  const d = src.data, o = out.data;
  const key = hexToRgb(s.keyColor);
  const tol = (s.keyTolerance / 100) * 441;
  const bri = s.brightness * 80, con = 1 + s.contrast, sat = 1 + s.saturation;
  for (let i = 0; i < d.length; i += 4) {
    let r = d[i], g = d[i + 1], b = d[i + 2], a = d[i + 3];
    if (s.bg === 'none') a = 255;
    else if (s.bg === 'key') {
      const dist = Math.hypot(r - key[0], g - key[1], b - key[2]);
      if (dist <= tol) a = 0;
      else if (dist < tol * 1.4) a = Math.min(a, Math.round((255 * (dist - tol)) / (tol * 0.4)));
    }
    r = (r - 128) * con + 128 + bri; g = (g - 128) * con + 128 + bri; b = (b - 128) * con + 128 + bri;
    const l = 0.299 * r + 0.587 * g + 0.114 * b;
    o[i] = l + (r - l) * sat; o[i + 1] = l + (g - l) * sat; o[i + 2] = l + (b - l) * sat; o[i + 3] = a;
  }
  // a panorama's pixels are directions: cropping would turn it
  return s.pano ? out : cropToContent(out);
}

function cropToContent(img: ImageData): ImageData {
  const { width: w, height: h, data } = img;
  let x0 = w, y0 = h, x1 = -1, y1 = -1;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    if (data[(y * w + x) * 4 + 3] > 8) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
  }
  if (x1 < 0) return img;
  const pad = 2;
  x0 = Math.max(0, x0 - pad); y0 = Math.max(0, y0 - pad); x1 = Math.min(w - 1, x1 + pad); y1 = Math.min(h - 1, y1 + pad);
  if (x0 === 0 && y0 === 0 && x1 === w - 1 && y1 === h - 1) return img;
  const cw = x1 - x0 + 1, ch = y1 - y0 + 1;
  const out = new ImageData(cw, ch);
  for (let y = 0; y < ch; y++) out.data.set(data.subarray(((y + y0) * w + x0) * 4, ((y + y0) * w + x1 + 1) * 4), y * cw * 4);
  return out;
}

export function imageDataUrl(img: ImageData, maxSide = 0): string {
  const k = maxSide ? Math.min(1, maxSide / Math.max(img.width, img.height)) : 1;
  const [c, g] = canvas(img.width, img.height);
  g.putImageData(img, 0, 0);
  if (k === 1) return c.toDataURL('image/png');
  const [c2, g2] = canvas(Math.round(img.width * k), Math.round(img.height * k));
  g2.drawImage(c, 0, 0, c2.width, c2.height);
  return c2.toDataURL('image/png');
}
