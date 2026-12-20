import '@fontsource/inter/400.css';
import '@fontsource/inter/500.css';
import '@fontsource/inter/600.css';
import '@fontsource/space-grotesk/500.css';
import '@fontsource/space-grotesk/600.css';
import '@fontsource/space-grotesk/700.css';
import './styles.css';
import GenWorker from './worker.ts?worker&inline';
import { DEFAULTS, PRESETS, clone, mergeSettings, type Settings } from './settings.ts';
import { PANO_SAMPLE_URL, SAMPLES, hdrImage, imageDataUrl, isHdrFile, loadFile, loadHdr, panoShaped, processImage, sampleCanvas, toImageData } from './image.ts';
import { decodeHdr, type Hdr } from './hdr.ts';
import { getFile, putFile } from './filestore.ts';
import { BLOCKS, CATEGORIES, NAMES, availableIn, blockById, enabledBlocks, swatch, type Block } from './palette/palette.ts';
import { renderControl, section, esc, type Ctl, type Rendered } from './ui/controls.ts';
import { Viewer, type CamMode } from './view/scene.ts';
import type { GenRequest, GenResult } from './core/generate.ts';
import { VERSIONS, versionById, hasPlaceTemplate, singularFolders } from './export/versions.ts';
import { DENSE_LIMIT, afterBuild, boxSize, exportDatapack, exportLitematic, exportMaterials, exportMcfunction, exportSchem, exportStructure, placeOffset, relCoords, safeName, tpLine, type Build, type ExportOptions, type TpOptions } from './export/formats.ts';
import { ANIM_DEFAULTS, ANIM_ORDERS, ANIM_STYLES, animSupported, distanceLabel, planAnimation, type AnimSettings } from './export/animate.ts';
import { copyText, saveFile } from './download.ts';
import { checkFolder, localInfo, pickFolder, saveToFolder, shortPath, type LocalInfo } from './folder.ts';
import { canPickDir, chooseDir, dirName, dirReady, loadDir, writeToDir } from './dirsave.ts';
import { parseFacing } from './facing.ts';
import { pastedBlock, pastedFeet } from './core/camera.ts';
import { loadTextures, type TexturePack } from './textures.ts';
import { SITE } from './config.ts';
import { canRecord, recordReveal } from './record.ts';

// ---------- state ----------
const STORE = 'perspective-art.settings.v1';
const STORE_IMG = 'perspective-art.upload.v1';
function parseStored(v: string | null): unknown {
  try { return JSON.parse(v || 'null'); } catch { return null; }
}
const store = {
  get(k: string) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k: string, v: string) { try { localStorage.setItem(k, v); } catch { /* storage full or blocked */ } },
  del(k: string) { try { localStorage.removeItem(k); } catch { /* ignore */ } },
};
let s: Settings = mergeSettings(parseStored(store.get(STORE)));
const undoStack: string[] = [];
const redoStack: string[] = [];
let pendingUndo: string | null = null;
let upload: ImageData | null = null;
let uploadHdr: Hdr | null = null; // an uploaded .hdr: tone-mapped into a picture with the exposure settings
let sampleHdr: Hdr | null = null; // the 360° sample, loaded when first picked
let sampleHdrLoading = false;
let source: ImageData | null = null; // the picture before clean-up
let picture: ImageData | null = null; // after clean-up: what is sent to the generator
let pictureCanvas: HTMLCanvasElement | null = null;
let result: GenResult | null = null;
let resultBlocks: Block[] = [];
let texPack: TexturePack | null = null;
let firstBuild = true;
let lastPano = false; // switching between a 360° build and a flat one: show the whole new build
const ui = { ghost: false, mode: 'orbit' as CamMode, cardOpen: true };

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const toastEl = $('toast');
let toastT = 0;
function toast(msg: string, ms = 2600) {
  toastEl.textContent = msg;
  // An open dialog (Export) sits in the browser's top layer, above everything else on the page. Showing the toast as
  // a popover again puts it in the top layer after the dialog, so it is seen over it.
  if (typeof toastEl.showPopover === 'function') {
    toastEl.classList.remove('show');
    if (toastEl.matches(':popover-open')) toastEl.hidePopover();
    toastEl.showPopover();
    void toastEl.offsetWidth; // start the fade-in from the hidden state
  }
  toastEl.classList.add('show');
  clearTimeout(toastT);
  toastT = window.setTimeout(() => toastEl.classList.remove('show'), ms);
}

const getPath = (p: string): unknown => p.split('.').reduce<unknown>((o, k) => (o as Record<string, unknown>)?.[k], s);
function setPath(p: string, v: unknown) {
  const ks = p.split('.');
  let o = s as unknown as Record<string, unknown>;
  for (const k of ks.slice(0, -1)) o = o[k] as Record<string, unknown>;
  o[ks[ks.length - 1]] = v;
}

function snapshot() { return JSON.stringify(s); }
function commitUndo(before: string) {
  if (before === snapshot()) return;
  undoStack.push(before);
  if (undoStack.length > 80) undoStack.shift();
  redoStack.length = 0;
  updateUndoButtons();
}
function updateUndoButtons() {
  $<HTMLButtonElement>('undo').disabled = !undoStack.length;
  $<HTMLButtonElement>('redo').disabled = !redoStack.length;
}
function restore(json: string) {
  const imgBefore = JSON.stringify(s.image);
  s = mergeSettings(JSON.parse(json));
  refreshAll();
  if (JSON.stringify(s.image) !== imgBefore) preparePicture();
  else schedule();
}

/** Every settings change goes through here. */
function change(mutate: () => void, final = true, opts: { picture?: boolean } = {}) {
  if (pendingUndo === null) pendingUndo = snapshot();
  mutate();
  if (final) { commitUndo(pendingUndo); pendingUndo = null; }
  store.set(STORE, snapshot());
  refreshAll();
  if (opts.picture) preparePicture(); else schedule();
}

// ---------- picture ----------
function preparePicture() {
  if (s.image.sample === 'upload' && uploadHdr) source = hdrImage(uploadHdr, s.image);
  else if (s.image.sample === 'upload' && upload) source = upload;
  else if (s.image.sample === 'pano') {
    if (!sampleHdr) { void loadPanoSample(); return; }
    source = hdrImage(sampleHdr, s.image);
  } else {
    if (s.image.sample === 'upload') s.image.sample = 'balloon';
    source = toImageData(sampleCanvas(s.image.sample, s.image));
  }
  picture = processImage(source, s.image);
  pictureCanvas = document.createElement('canvas');
  pictureCanvas.width = picture.width;
  pictureCanvas.height = picture.height;
  pictureCanvas.getContext('2d')!.putImageData(picture, 0, 0);
  const url = imageDataUrl(picture, 360);
  const thumb = document.querySelector<HTMLImageElement>('#pic-thumb img');
  if (thumb) thumb.src = url;
  $<HTMLImageElement>('ghost').src = url;
  schedule(true);
}

async function loadPanoSample() {
  if (sampleHdrLoading) return;
  sampleHdrLoading = true;
  setStatus('Loading the 360° panorama…', 0.05);
  try {
    const res = await fetch(PANO_SAMPLE_URL);
    if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
    sampleHdr = decodeHdr(new Uint8Array(await res.arrayBuffer()));
  } catch (err) {
    setStatus('Could not load the panorama: ' + (err as Error).message, 1, true);
    s.image.sample = 'balloon';
    s.image.pano = false;
    refreshAll();
  }
  sampleHdrLoading = false;
  preparePicture();
}

/** Whether the uploaded picture is shaped like a 360° panorama. */
function uploadIsPano() {
  const w = uploadHdr?.w ?? upload?.width ?? 0, h = uploadHdr?.h ?? upload?.height ?? 1;
  return panoShaped(w, h);
}

async function useFile(file: File) {
  const hdr = await isHdrFile(file).catch(() => false);
  if (!hdr && !file.type.startsWith('image/')) { toast('That is not a picture. Use a PNG, JPG, WebP, GIF or .hdr.'); return; }
  try {
    const before = snapshot();
    if (hdr) setStatus('Reading the .hdr picture…', 0.05);
    // let the status show before the main thread is busy decoding
    await new Promise(r => setTimeout(r, 30));
    if (hdr) { uploadHdr = await loadHdr(file); upload = null; } else { upload = await loadFile(file); uploadHdr = null; }
    s.image.sample = 'upload';
    s.image.pano = uploadIsPano();
    // a photo without transparency: start by keeping everything
    let transparent = false;
    if (upload) for (let i = 3; i < upload.data.length; i += 4 * 7) if (upload.data[i] < 250) { transparent = true; break; }
    if (!transparent && s.image.bg === 'alpha') s.image.bg = 'none';
    else if (transparent && s.image.bg === 'none') s.image.bg = 'alpha';
    commitUndo(before);
    store.set(STORE, snapshot());
    // the file itself goes to IndexedDB (big files fit there); a small copy in localStorage is the fallback
    const kept = await putFile('upload', file);
    if (upload) { try { store.set(STORE_IMG, imageDataUrl(upload, 512)); } catch { /* too big to remember */ } } else store.del(STORE_IMG);
    refreshAll();
    preparePicture();
    toast(s.image.pano
      ? `Loaded as a 360° panorama: the art goes all the way round the spot.${hdr ? ' Set its brightness under Exposure.' : ''}${kept ? '' : ' It is not kept after a reload.'}`
      : transparent ? 'Picture loaded. Its transparent parts stay empty.' : 'Picture loaded. Try "Remove a colour" to drop its background.', 5200);
  } catch (err) {
    setStatus('Could not read that picture: ' + (err as Error).message, 1, true);
    toast('Could not read that picture.');
  }
}

async function restoreUpload() {
  const file = await getFile('upload');
  if (file) {
    try {
      if (await isHdrFile(file)) { uploadHdr = await loadHdr(file); upload = null; } else { upload = await loadFile(file); uploadHdr = null; }
      return;
    } catch { /* fall back to the small copy */ }
  }
  const url = store.get(STORE_IMG);
  if (!url) return;
  try {
    const blob = await (await fetch(url)).blob();
    upload = await loadFile(blob);
  } catch { upload = null; }
}

// ---------- generation ----------
let worker: Worker | null = null;
let busy = false;
let reqId = 0;
let timer = 0;
function schedule(now = false) {
  clearTimeout(timer);
  timer = window.setTimeout(run, now ? 0 : 160);
}
function startWorker() {
  worker = new GenWorker();
  worker.onmessage = (e: MessageEvent) => {
    const m = e.data;
    if (m.id !== reqId && m.res?.id !== reqId) return;
    if (m.type === 'progress') setStatus(m.stage, m.pct);
    else if (m.type === 'result') { busy = false; onResult(m.res as GenResult); }
    else if (m.type === 'error') { busy = false; setStatus('Something went wrong: ' + String(m.message).split('\n')[0], 1, true); console.error(m.message); }
  };
  worker.onerror = e => { busy = false; setStatus('The generator stopped: ' + e.message, 1, true); };
}
function run() {
  if (!picture) return;
  if (busy && worker) { worker.terminate(); worker = null; }
  if (!worker) startWorker();
  const blocks = currentBlocks();
  resultBlocksPending = blocks;
  const req: GenRequest = {
    id: ++reqId,
    img: { data: new Uint8ClampedArray(picture.data), w: picture.width, h: picture.height },
    settings: clone(s),
    blocks: blocks.map(b => ({ rgb: b.rgb, noise: b.noise })),
  };
  busy = true;
  setStatus('Building…', 0.01);
  worker!.postMessage(req, [req.img.data.buffer]);
}
let resultBlocksPending: Block[] = [];

/** Enabled blocks, with colours from loaded textures when a pack is loaded. */
function currentBlocks(): Block[] {
  const list = enabledBlocks(s);
  if (!texPack) return list;
  return list.map(b => ({ ...b, rgb: b.tex.map((t, f) => texPack!.avg.get(t) ?? b.rgb[f]) }));
}

function setStatus(text: string, pct: number, error = false) {
  const st = $('status');
  st.classList.toggle('idle', pct >= 1);
  st.classList.toggle('error', error);
  $('status-text').textContent = text;
  $('bar').style.width = `${Math.round(pct * 100)}%`;
}

function onResult(r: GenResult) {
  result = r;
  resultBlocks = resultBlocksPending;
  if (r.error) {
    setStatus(r.error, 1, true);
  } else {
    const st = r.stats;
    setStatus(`${st.blocks.toLocaleString()} blocks in ${Math.max(1, Math.round(st.ms))} ms`, 1);
  }
  viewer.setBuild({
    count: r.count,
    pos: r.pos,
    block: r.block,
    colors: resultBlocks.map(b => b.rgb),
    layers: texPack ? resultBlocks.map(b => b.tex.map(t => texPack!.layer.get(t) ?? -1)) : undefined,
  });
  // the grid shows the ground; without one it lies under the lowest block (and under the marker below your feet)
  const gridY = r.ground > -1e8 ? r.ground : r.count ? Math.min(-1, r.min[1]) : -1;
  viewer.setViewpoint(s.view, picture ? picture.width / picture.height : 1, s.layout.far, gridY, pictureCanvas, false, r.ground, s.image.pano);
  const pano = !!r.stats.faces;
  $('compare').classList.toggle('pano', pano);
  applyTheme();
  if (r.count && (firstBuild || (pano !== lastPano && viewer.mode === 'orbit'))) { viewer.frameAll(); firstBuild = false; }
  else if (viewer.mode === 'spot') viewer.setMode('spot', false);
  if (r.count) lastPano = pano;
  drawCompare(r);
  renderStats(r);
  markUsedBlocks(r);
  positionOverlay();
  if (exportDlg.open) renderExport();
}

function drawCompare(r: GenResult) {
  const put = (id: string, data: Uint8ClampedArray) => {
    const c = $<HTMLCanvasElement>(id);
    c.width = r.rw;
    c.height = r.rh;
    c.getContext('2d')!.putImageData(new ImageData(new Uint8ClampedArray(data), r.rw, r.rh), 0, 0);
  };
  put('cmp-target', r.target);
  put('cmp-render', r.render);
}

function renderStats(r: GenResult) {
  const st = r.stats;
  const size = r.count ? r.max.map((v, i) => v - r.min[i] + 1) : [0, 0, 0];
  const match = st.deltaE < 6 ? 'Close' : st.deltaE < 11 ? 'Good' : st.deltaE < 17 ? 'Fair' : 'Rough';
  const items: [string, string, string?][] = [
    ['Blocks', r.count.toLocaleString()],
    ['Size (W×H×D)', size.join('×')],
    ['Kinds of block', String(new Set(r.block).size)],
    ['Picture covered', `${(st.coverage * 100).toFixed(1)}%`],
    ['Colour match', match, `Average colour difference ${st.deltaE.toFixed(1)} (OKLab ×100, lower is better)`],
    st.faces
      ? ['Blocks round', `${Math.round(Math.PI * st.tallFar)}`, `At the far distance the panorama is about ${Math.round(Math.PI * st.tallFar)} blocks round. It is built as ${st.faces} faces of ${st.gridW} × ${st.gridH} sight lines.`]
      : ['Detail', `${Math.round(st.tallFar)} blocks tall`, `The picture is about ${Math.round(st.tallFar)} blocks tall at the far distance and ${Math.round(st.tallNear)} at the near one`],
  ];
  $('cmp-sum').textContent = r.count ? `${r.count.toLocaleString()} blocks · ${match.toLowerCase()} colour match` : '';
  $('stats').innerHTML = items.map(([k, v, t]) => `<div${t ? ` title="${esc(t)}"` : ''}><dt>${esc(k)}</dt><dd>${esc(v)}</dd></div>`).join('');
  const warn: string[] = [];
  if (r.count && st.coverage < 0.95) {
    warn.push(s.layout.mode === 'floor' || s.layout.mode === 'room'
      ? `${Math.round((1 - st.coverage) * 100)}% of the picture misses the floor and walls. Look further down, or raise Far.`
      : s.cleanup.ground
        ? `${Math.round((1 - st.coverage) * 100)}% of the picture is missing: it would land on the ground right at your feet. Is the ground further down where you stand (a tower, a cliff, flying)? Set how far under Clean-up, Ground, or switch the ground off. Otherwise look up a little or make the picture smaller.`
        : s.image.pano ? `${Math.round((1 - st.coverage) * 100)}% of the panorama is missing. Try a larger Far distance.`
        : `${Math.round((1 - st.coverage) * 100)}% of the picture is missing. Look up a little or make the picture smaller.`);
  }
  if (r.count && sky() && s.cleanup.ground && st.coverage >= 0.95) {
    let painted = 0;
    for (let i = 0; i < r.count; i++) if (r.pos[i * 3 + 1] < r.ground) painted++;
    if (painted > r.count * 0.15) warn.push(`You look down at the ground, so ${Math.round((painted / r.count) * 100)}% of the blocks are laid into it, level with the surface, to finish the picture. Close to your feet that is coarse. Is the ground further down where you stand (a tower, a cliff, flying)? Set how far under Clean-up, Ground, for more detail.`);
  }
  if (r.count && s.blocks.shading && st.exposure < 0.68) {
    const yawR = s.view.yaw * Math.PI / 180;
    const face = s.view.pitch < -20 ? 'undersides' : Math.abs(Math.sin(yawR)) > 0.7 ? 'east and west sides' : 'sides';
    warn.push(`From here you mostly see the ${face} of blocks, which Minecraft draws darker: in game the picture looks about ${Math.round(st.exposure * 100)}% as bright. Colours are matched for that. A view closer to level is brighter.`);
  }
  if (r.count > 60000) warn.push(`This is a big build (${r.count.toLocaleString()} blocks). Exports work, but pasting takes a while.`);
  const w = $('warn');
  w.hidden = !warn.length;
  w.textContent = warn.join(' ');
}

// ---------- viewer ----------
const viewer = new Viewer($('viewport'));
viewer.onModeChange = m => {
  // arriving at the spot means standing exactly on it
  if (m === 'spot' && ui.mode !== 'spot') setAside(0);
  if (m === 'spot' && ui.mode !== 'spot' && s.image.pano) toast('360°: drag to look around.', 2600);
  ui.mode = m;
  refreshViewbar();
  // the card would cover the picture: tuck it away while looking from the spot
  setCompareOpen(m === 'spot' ? false : ui.cardOpen, false);
};
function setCompareOpen(open: boolean, remember = true) {
  if (remember) ui.cardOpen = open;
  $('compare').classList.toggle('min', !open);
  $('cmp-body').hidden = !open;
  const b = $('cmp-toggle');
  b.setAttribute('aria-expanded', String(open));
  b.setAttribute('aria-label', open ? 'Hide the comparison' : 'Show the comparison');
}
$('cmp-toggle').addEventListener('click', () => setCompareOpen($('cmp-body').hidden !== false));
viewer.onResize = () => positionOverlay();
viewer.onRender = () => { if (viewer.mode === 'spot') positionOverlay(); };

function applyTheme() {
  // fog and grid follow the sky colours of the current theme
  const probe = document.createElement('div');
  probe.style.color = 'var(--sky-bot)';
  document.body.appendChild(probe);
  const sky = getComputedStyle(probe).color;
  probe.style.color = 'var(--grid)';
  const grid = getComputedStyle(probe).color;
  probe.remove();
  viewer.setFog(rgbStringToHex(sky));
  viewer.setGridColor(rgbStringToHex(grid));
}
function rgbStringToHex(c: string) {
  const m = c.match(/\d+(\.\d+)?/g);
  if (!m) return '#cfe5ff';
  return '#' + m.slice(0, 3).map(v => Math.round(+v).toString(16).padStart(2, '0')).join('');
}
new MutationObserver(applyTheme).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', applyTheme);

function positionOverlay() {
  const ghost = $<HTMLImageElement>('ghost');
  const frame = $('mcframe');
  const spot = viewer.mode === 'spot';
  ghost.hidden = !(spot && ui.ghost && !s.image.pano);
  const ghostSwitch = $('ghost-on').closest<HTMLElement>('label');
  if (ghostSwitch) ghostSwitch.hidden = s.image.pano;
  // the outline of the game window means nothing for a 360° picture: it fits whichever way you look
  frame.hidden = !spot || s.image.pano;
  if (!spot) return;
  const r = viewer.pictureRect();
  if (r) Object.assign(ghost.style, { left: r.x + 'px', top: r.y + 'px', width: r.w + 'px', height: r.h + 'px' });
  const f = viewer.screenRect();
  Object.assign(frame.style, { left: f.x + 'px', top: f.y + 'px', width: f.w + 'px', height: f.h + 'px' });
}

function refreshViewbar() {
  document.querySelectorAll<HTMLButtonElement>('.cam-seg button').forEach(b => b.setAttribute('aria-checked', String(b.dataset.mode === ui.mode)));
  $('spot-tools').hidden = ui.mode !== 'spot';
  $('flyhelp').hidden = ui.mode !== 'fly';
  positionOverlay();
}

document.querySelectorAll<HTMLButtonElement>('.cam-seg button').forEach(b =>
  b.addEventListener('click', () => viewer.setMode(b.dataset.mode as CamMode)));
$('reveal').addEventListener('click', () => viewer.reveal());
function setAside(v: number) {
  viewer.stepAside = v;
  $<HTMLInputElement>('aside').value = String(v);
  $('aside-o').textContent = String(v);
  viewer.markDirty();
}
$<HTMLInputElement>('aside').addEventListener('input', e => setAside(+(e.target as HTMLInputElement).value));

// ---------- record the reveal as a video ----------
let recording = false;
$('rec').addEventListener('click', async () => {
  if (recording || !result?.count) return;
  if (!canRecord()) { toast('This browser cannot record video. Try Chrome, Edge or Firefox.', 4200); return; }
  recording = true;
  const btn = $<HTMLButtonElement>('rec');
  btn.classList.add('recording');
  setStatus('Recording the reveal…', 0.5);
  try {
    const clip = await recordReveal(viewer.renderer.domElement, () => viewer.reveal(), paintSky);
    const out = await saveFile(`${safeName(exportName())}-reveal.${clip.ext}`, clip.blob, clip.blob.type);
    toast(out.ok ? 'Video saved.' : out.message || 'Could not save the video.', 5200);
  } catch (err) {
    toast('Could not record: ' + (err as Error).message, 5200);
  }
  setStatus(`${result!.count.toLocaleString()} blocks`, 1);
  btn.classList.remove('recording');
  recording = false;
});
$<HTMLInputElement>('sway').addEventListener('change', e => { viewer.sway = (e.target as HTMLInputElement).checked; viewer.markDirty(); });
$<HTMLInputElement>('ghost-on').addEventListener('change', e => { ui.ghost = (e.target as HTMLInputElement).checked; positionOverlay(); });
/** The sky gradient the viewer shows behind its transparent canvas. */
function paintSky(g: CanvasRenderingContext2D, w: number, h: number) {
  const gr = g.createLinearGradient(0, 0, 0, h);
  gr.addColorStop(0, cssColor('--sky-top'));
  gr.addColorStop(0.78, cssColor('--sky-bot'));
  g.fillStyle = gr;
  g.fillRect(0, 0, w, h);
}
$('shot').addEventListener('click', async () => {
  // put the sky behind the transparent canvas
  const shot = await viewer.screenshot();
  const bmp = await createImageBitmap(shot);
  const c = document.createElement('canvas');
  c.width = bmp.width; c.height = bmp.height;
  const g = c.getContext('2d')!;
  paintSky(g, c.width, c.height);
  g.drawImage(bmp, 0, 0);
  c.toBlob(async b => {
    if (!b) return;
    const out = await saveFile(`${safeName(exportName())}-${ui.mode}.png`, b, 'image/png');
    toast(out.ok ? 'Screenshot saved.' : out.message || 'Could not save.');
  }, 'image/png');
});
function cssColor(v: string) {
  const probe = document.createElement('div');
  probe.style.color = `var(${v})`;
  document.body.appendChild(probe);
  const c = getComputedStyle(probe).color;
  probe.remove();
  return rgbStringToHex(c);
}

// ---------- settings column ----------
const rendered: Rendered[] = [];
const binder = {
  get: getPath,
  set: (p: string, v: unknown, final: boolean) => change(() => setPath(p, v), final, { picture: p.startsWith('image.') }),
};
function add(body: HTMLElement, c: Ctl) {
  const r = renderControl(c, binder);
  rendered.push(r);
  body.appendChild(r.el);
  return r;
}
const extraRefresh: (() => void)[] = [];
function refreshAll() {
  rendered.forEach(r => r.refresh());
  extraRefresh.forEach(f => f());
  updateUndoButtons();
}

const compass = (yaw: number) => {
  const n = ((yaw % 360) + 540) % 360 - 180;
  const dirs: [number, string][] = [[0, 'south'], [45, 'south-west'], [90, 'west'], [135, 'north-west'], [180, 'north'], [-180, 'north'], [-135, 'north-east'], [-90, 'east'], [-45, 'south-east']];
  return dirs.reduce((a, b) => (Math.abs(b[0] - n) < Math.abs(a[0] - n) ? b : a))[1];
};
const mode = () => s.layout.mode;
const sky = () => !['floor', 'room'].includes(mode());

// ---------- direction and spot from Minecraft (F3+C) ----------
const xyz = (v: readonly number[]) => v.map(n => +n.toFixed(2)).join(' ');
/** Where the viewer stands, in words, once a position was pasted. */
function spotText(): string {
  const feet = pastedFeet(s.view), blk = pastedBlock(s.view);
  if (!feet || !blk) return 'When you paste F3+C, the art is made for the middle of the block you stood in. Switch this off to make it for exactly where you stood.';
  return s.view.snap
    ? `Spot: the middle of block ${blk.join(' ')}, the block you pressed F3+C in (you stood at ${xyz(feet)}).`
    : `Spot: exactly ${xyz(feet)}, where you pressed F3+C. No need to stand in the middle of a block.`;
}
/** The spot in world coordinates, for an absolute /tp: null until F3+C was pasted. */
function spotInWorld(): number[] | null {
  const feet = pastedFeet(s.view), blk = pastedBlock(s.view);
  if (!feet || !blk) return null;
  return s.view.snap ? [blk[0] + 0.5, blk[1], blk[2] + 0.5] : feet;
}
const F3_HINT = 'In Minecraft, stand where the viewer should stand, look where they should look and press F3+C. Paste it here, or press Ctrl+V anywhere on the page.';
/** Sets yaw and pitch from pasted text. `strict`: only a tp command or the F3 "Facing" line counts. */
function applyFacing(text: string, strict: boolean): boolean {
  const f = parseFacing(text, strict);
  const hint = document.getElementById('f3c-hint');
  if (!f) {
    if (hint && !strict) hint.textContent = text.trim() ? 'No direction found. Paste the whole line that F3+C copies.' : F3_HINT;
    return false;
  }
  change(() => {
    s.view.yaw = f.yaw; s.view.pitch = f.pitch;
    if (f.pos) s.view.at = f.pos.map(n => Math.round(n * 100) / 100);
  });
  const look = f.pitch < 0 ? `${-f.pitch}° up` : f.pitch > 0 ? `${f.pitch}° down` : 'level';
  let msg = `Facing ${f.yaw}° (${compass(f.yaw)}), looking ${look}.`; // the spot is under the toggle below, kept current
  if (!sky() && f.pitch < 10) msg += ' Floor and room layouts need you to look down: pick another layout or look down before F3+C.';
  if (hint) hint.textContent = msg;
  return true;
}

function buildSide() {
  const side = $('side');

  // Picture
  {
    const { el, body } = section('Picture');
    const pic = document.createElement('div');
    pic.className = 'pic';
    pic.innerHTML = `<div class="pic-thumb" id="pic-thumb"><img alt="The picture after clean-up"></div>
      <div style="display:grid;gap:8px"><div class="chips" id="samples">${SAMPLES.map(x => `<button type="button" class="chip" data-k="${x.key}">${x.label}</button>`).join('')}<button type="button" class="chip upload" data-k="upload">Your picture</button></div>
      <div class="drop" id="drop" role="button" tabindex="0">Drop, paste or choose a picture. PNG with transparency works best, or a 360° panorama (.hdr, or a JPG twice as wide as tall).</div></div>`;
    body.appendChild(pic);
    const chips = [...pic.querySelectorAll<HTMLButtonElement>('#samples .chip')];
    chips.forEach(c => c.addEventListener('click', () => {
      if (c.dataset.k === 'upload' && !upload) { $<HTMLInputElement>('file').click(); return; }
      change(() => {
        const k = c.dataset.k!;
        s.image.sample = k;
        if (k !== 'upload') s.image.bg = k === 'pano' ? 'none' : 'alpha';
        s.image.pano = k === 'pano' || (k === 'upload' && uploadIsPano());
      }, true, { picture: true });
    }));
    extraRefresh.push(() => chips.forEach(c => c.setAttribute('aria-pressed', String(c.dataset.k === s.image.sample))));
    const drop = pic.querySelector<HTMLElement>('#drop')!;
    drop.addEventListener('click', () => $<HTMLInputElement>('file').click());
    drop.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); $<HTMLInputElement>('file').click(); } });
    add(body, { k: 'text', path: 'image.text', label: 'Text', placeholder: 'Type a word', show: () => s.image.sample === 'text' });
    const colors = document.createElement('div');
    colors.style.cssText = 'display:flex;gap:16px';
    body.appendChild(colors);
    add(colors, { k: 'color', path: 'image.textColor', label: 'Letters', show: () => s.image.sample === 'text' });
    add(colors, { k: 'color', path: 'image.textOutline', label: 'Outline', show: () => s.image.sample === 'text' });
    const hdrNow = () => (s.image.sample === 'upload' && !!uploadHdr) || s.image.sample === 'pano';
    add(body, { k: 'toggle', path: 'image.pano', label: '360° panorama', hint: 'For a picture that goes all the way round (equirectangular, twice as wide as tall): the art surrounds the spot and lines up whichever way you look.', show: () => s.image.sample === 'upload' || s.image.sample === 'pano' });
    add(body, { k: 'range', path: 'image.exposure', label: 'Exposure', min: -5, max: 5, step: 0.1, lo: -30, hi: 30, fmt: v => (v === 0 ? 'automatic' : `${v > 0 ? '+' : ''}${v} stops`), hint: 'An .hdr picture holds more light than a screen shows: this picks how bright it comes out.', show: hdrNow });
    add(body, { k: 'seg', path: 'image.tonemap', label: 'Bright parts', options: [['filmic', 'Filmic'], ['soft', 'Soft'], ['clip', 'Cut off']], hint: 'How light brighter than white is brought into range.', show: hdrNow });
    add(body, { k: 'seg', path: 'image.bg', label: 'Background', options: [['alpha', 'Keep transparency'], ['key', 'Remove a colour'], ['none', 'Keep everything']] });
    const keyRow = document.createElement('div');
    keyRow.style.cssText = 'display:grid;grid-template-columns:auto 1fr;gap:12px;align-items:end';
    body.appendChild(keyRow);
    add(keyRow, { k: 'color', path: 'image.keyColor', label: 'Colour', show: () => s.image.bg === 'key' });
    add(keyRow, { k: 'range', path: 'image.keyTolerance', label: 'Tolerance', min: 1, max: 60, step: 1, lo: 0, hi: 100, unit: '%', show: () => s.image.bg === 'key' });
    add(body, { k: 'range', path: 'image.alphaCut', label: 'Edge cut-off', min: 0.05, max: 0.95, step: 0.05, lo: 0.01, hi: 1, scale: 100, fmt: v => `${Math.round(v * 100)}% opaque`, hint: 'How solid a pixel must be to get a block.', show: () => s.image.bg !== 'none' });
    add(body, { k: 'range', path: 'image.brightness', label: 'Brightness', min: -1, max: 1, step: 0.05, lo: -1, hi: 1, scale: 100, fmt: v => (v > 0 ? '+' : '') + Math.round(v * 100) });
    add(body, { k: 'range', path: 'image.contrast', label: 'Contrast', min: -0.8, max: 1, step: 0.05, lo: -0.95, hi: 3, scale: 100, fmt: v => (v > 0 ? '+' : '') + Math.round(v * 100) });
    add(body, { k: 'range', path: 'image.saturation', label: 'Saturation', min: -1, max: 1.5, step: 0.05, lo: -1, hi: 5, scale: 100, fmt: v => (v > 0 ? '+' : '') + Math.round(v * 100) });
    side.appendChild(el);
  }

  // Viewing spot
  {
    const { el, body } = section('Viewing spot');
    const p = document.createElement('p');
    p.className = 'hint';
    p.style.margin = '0';
    p.textContent = 'Where the viewer stands and looks. Directions use Minecraft\'s yaw and pitch, so the export\'s /tp command matches.';
    body.appendChild(p);
    // paste a facing straight from Minecraft (F3+C)
    const f3 = document.createElement('div');
    f3.className = 'ctl ctl-text';
    f3.innerHTML = `<label for="f3c">Copy your spot and direction from Minecraft</label>
      <input type="text" id="f3c" placeholder="Paste F3+C here: /execute in … tp @s x y z yaw pitch" spellcheck="false" autocomplete="off">
      <p class="hint" id="f3c-hint">${esc(F3_HINT)}</p>`;
    body.appendChild(f3);
    const f3in = f3.querySelector('input')!;
    f3in.addEventListener('input', () => applyFacing(f3in.value, false));
    add(body, { k: 'toggle', path: 'view.snap', label: 'Round to the nearest block' });
    const snapHint = document.createElement('p');
    snapHint.className = 'hint';
    snapHint.style.margin = '-6px 0 0';
    body.appendChild(snapHint);
    extraRefresh.push(() => { snapHint.textContent = spotText(); });
    extraRefresh.push(() => {
      // forget the pasted line once the direction is changed some other way (slider, undo, preset)
      const f = parseFacing(f3in.value);
      if (f3in.value && document.activeElement !== f3in && (!f || f.yaw !== s.view.yaw || f.pitch !== s.view.pitch)) {
        f3in.value = '';
        $('f3c-hint').textContent = F3_HINT;
      }
    });
    const panoNote = document.createElement('p');
    panoNote.className = 'hint';
    panoNote.style.margin = '0';
    panoNote.textContent = '360°: the middle of the panorama faces the yaw below. The picture lines up whichever way you look, so the pitch only sets where the export turns you, and FOV and size do not matter.';
    body.appendChild(panoNote);
    extraRefresh.push(() => { panoNote.hidden = !s.image.pano; });
    add(body, { k: 'range', path: 'view.yaw', label: 'Facing (yaw)', min: -180, max: 180, step: 1, wrap: true, fmt: v => `${v}° ${compass(v)}`, hint: 'Facing south or north shows the brighter block sides (80%), east or west the darker ones (60%).' });
    add(body, { k: 'range', path: 'view.pitch', label: 'Looking (pitch)', min: -89, max: 89, step: 1, lo: -89, hi: 89, fmt: v => `${v}° ${v < 0 ? 'up' : v > 0 ? 'down' : 'level'}` });
    add(body, { k: 'range', path: 'view.fov', label: 'Minecraft FOV', min: 30, max: 110, step: 1, int: true, lo: 5, hi: 170, fmt: v => (v === 70 ? '70 (Normal)' : v === 110 ? '110 (Quake Pro)' : String(v)), hint: 'Use the same FOV in Options, with FOV Effects at 0%.', show: () => !s.image.pano });
    add(body, { k: 'range', path: 'view.size', label: 'Picture size', min: 0.15, max: 1, step: 0.01, lo: 0.02, hi: 10, scale: 100, fmt: v => `${Math.round(v * 100)}% of the screen`, hint: 'Of the height of a 16:9 game window, or of its width when the picture is wider than that.', show: () => !s.image.pano });
    add(body, { k: 'range', path: 'view.offsetX', label: 'Move picture sideways', min: -0.6, max: 0.6, step: 0.01, lo: -10, hi: 10, scale: 100, fmt: v => (v === 0 ? 'centred' : `${Math.round(v * 100)}%`), show: () => !s.image.pano });
    add(body, { k: 'range', path: 'view.offsetY', label: 'Move picture up / down', min: -0.5, max: 0.5, step: 0.01, lo: -10, hi: 10, scale: 100, fmt: v => (v === 0 ? 'centred' : `${Math.round(v * 100)}%`), show: () => !s.image.pano });
    add(body, { k: 'seg', path: 'view.eye', label: 'Viewer', options: [['stand', 'Standing (eye 1.62)'], ['sneak', 'Sneaking (eye 1.27)']] });
    side.appendChild(el);
  }

  // Layout
  {
    const { el, body } = section('Layout');
    const icons: Record<string, string> = {
      shards: '<path d="M4 22l6-12 5 8zM16 8l8-3 2 9zM20 22l6-5 6 6zM30 9l6 2-3 6z"/>',
      dust: '<rect x="5" y="8" width="3" height="3"/><rect x="13" y="16" width="5" height="5"/><rect x="24" y="6" width="4" height="4"/><rect x="31" y="18" width="3" height="3"/><rect x="20" y="22" width="2" height="2"/><rect x="9" y="22" width="2" height="2"/>',
      layers: '<path d="M6 8h28M6 15h28M6 22h28"/>',
      wave: '<path d="M3 16c5-8 9-8 14 0s9 8 14 0 6-6 6-6"/>',
      relief: '<path d="M3 24l8-10 6 6 7-12 6 8 6-4v12z"/>',
      floor: '<path d="M2 26l9-12h18l9 12z"/><path d="M14 20l6-4 6 4"/>',
      room: '<path d="M8 4v18l-6 6M32 4v18l6 6M8 22h24"/>',
      flat: '<rect x="8" y="6" width="24" height="18"/>',
    };
    const grid = document.createElement('div');
    grid.className = 'presets';
    grid.innerHTML = PRESETS.map(p => `<button type="button" class="preset" data-k="${p.key}" title="${esc(p.hint)}"><svg viewBox="0 0 40 30">${icons[p.key]}</svg>${esc(p.label)}</button>`).join('');
    body.appendChild(grid);
    const hint = document.createElement('p');
    hint.className = 'preset-hint';
    body.appendChild(hint);
    grid.querySelectorAll<HTMLButtonElement>('.preset').forEach(b => b.addEventListener('click', () => {
      const p = PRESETS.find(x => x.key === b.dataset.k)!;
      change(() => p.apply(s.layout, s.view));
    }));
    extraRefresh.push(() => {
      grid.querySelectorAll<HTMLButtonElement>('.preset').forEach(b => {
        b.setAttribute('aria-pressed', String(b.dataset.k === s.layout.mode));
        // a floor only fills the lower half of a 360° picture
        b.disabled = s.image.pano && b.dataset.k === 'floor' && s.layout.mode !== 'floor';
      });
      const pr = PRESETS.find(x => x.key === s.layout.mode);
      hint.textContent = !s.image.pano ? pr?.hint ?? ''
        : s.layout.mode === 'room' ? 'A closed room all round you: the panorama on its walls, floor and ceiling'
          : s.layout.mode === 'flat' ? 'The panorama on the walls of a big cube around you, all at one distance'
            : s.layout.mode === 'floor' ? 'Only the lower half of a 360° picture reaches the floor: pick another layout'
              : pr?.hint ?? '';
    });
    const dist = (v: number) => `${v} blocks`;
    add(body, { k: 'range', path: 'layout.near', label: 'Near distance', min: 3, max: 150, step: 1, lo: 2.5, fmt: dist, hint: 'Closest blocks. Close blocks look big, so they show less detail.', show: () => mode() !== 'flat' });
    add(body, { k: 'range', path: 'layout.far', label: mode() === 'flat' ? 'Distance' : 'Far distance', min: 8, max: 250, step: 1, lo: 4, fmt: dist, hint: 'Furthest blocks. Further away means more blocks and more detail.' });
    add(body, { k: 'range', path: 'layout.bias', label: 'Depth spread', min: -1, max: 1, step: 0.05, lo: -1, hi: 1, scale: 100, fmt: v => (v < -0.1 ? 'mostly near' : v > 0.1 ? 'mostly far' : 'even'), show: () => ['shards', 'dust', 'layers'].includes(mode()) });
    add(body, { k: 'range', path: 'layout.pieces', label: 'Pieces', min: 2, max: 90, step: 1, int: true, lo: 1, hi: 2000, fmt: v => `${v} across the height`, hint: 'How finely the picture is cut up.', show: () => ['shards', 'layers'].includes(mode()) });
    add(body, { k: 'seg', path: 'layout.shape', label: 'Piece shape', options: [['voronoi', 'Shards'], ['grid', 'Squares'], ['color', 'By colour']], show: () => ['shards', 'layers'].includes(mode()) });
    add(body, { k: 'range', path: 'layout.tilt', label: 'Tilt pieces', min: 0, max: 1, step: 0.05, lo: 0, hi: 1, scale: 65, fmt: v => `${Math.round(v * 65)}° max`, show: () => mode() === 'shards' });
    add(body, { k: 'range', path: 'layout.levels', label: 'Layers', min: 2, max: 12, step: 1, int: true, lo: 2, hi: 500, show: () => mode() === 'layers' });
    add(body, { k: 'range', path: 'layout.noiseScale', label: 'Waves', min: 0.5, max: 8, step: 0.1, lo: 0.1, hi: 200, fmt: v => v.toFixed(1), show: () => mode() === 'wave' });
    add(body, { k: 'toggle', path: 'layout.invert', label: 'Dark parts come closer', show: () => mode() === 'relief' });
    add(body, { k: 'range', path: 'layout.detail', label: 'Protect detail', min: 0, max: 1, step: 0.05, lo: 0, hi: 1, scale: 100, fmt: v => `${Math.round(v * 100)}%`, hint: 'Keeps busy parts of the picture far away, where blocks are small. Only flat colour areas come close.', show: () => ['shards', 'dust', 'layers', 'wave'].includes(mode()) });
    add(body, { k: 'range', path: 'layout.floorY', label: 'Floor level', min: -64, max: -1, step: 1, int: true, hi: -1, scale: -1, fmt: v => `${-v} below your feet`, hint: 'Stand high above the floor for a long, stretched painting.', show: () => !sky() });
    add(body, { k: 'range', path: 'layout.roomDepth', label: 'Back wall', min: 6, max: 120, step: 1, lo: 2, fmt: dist, show: () => mode() === 'room' && !s.image.pano });
    add(body, { k: 'range', path: 'layout.roomDepth', label: 'Room length', min: 6, max: 120, step: 1, lo: 4, fmt: dist, hint: 'Front to back wall, with you in the middle.', show: () => mode() === 'room' && s.image.pano });
    add(body, { k: 'range', path: 'layout.roomWidth', label: 'Room width', min: 4, max: 120, step: 1, lo: 2, fmt: dist, show: () => mode() === 'room' });
    add(body, { k: 'range', path: 'layout.ceiling', label: 'Ceiling', min: 3, max: 64, step: 1, int: true, lo: 3, fmt: v => `${v} above your feet`, show: () => mode() === 'room' && s.image.pano });
    add(body, { k: 'toggle', path: 'layout.alignWalls', label: 'Walls follow the block grid', show: () => mode() === 'room' });
    add(body, { k: 'range', path: 'layout.extrude', label: 'Thickness', min: 0, max: 30, step: 1, int: true, lo: 0, hi: 256, fmt: v => (v ? `${v} blocks behind` : 'off'), hint: 'Stretches every block back along the line of sight: spikes that point at the viewer.' });
    const seedRow = document.createElement('div');
    seedRow.className = 'seed-row';
    body.appendChild(seedRow);
    add(seedRow, { k: 'range', path: 'layout.seed', label: 'Variation', min: 1, max: 999, step: 1, int: true, lo: 1, hi: 999999, show: () => !['relief', 'flat', 'floor', 'room'].includes(mode()) });
    const dice = document.createElement('button');
    dice.type = 'button';
    dice.className = 'icon-btn';
    dice.title = 'Shuffle';
    dice.setAttribute('aria-label', 'Shuffle the variation');
    dice.innerHTML = '<svg viewBox="0 0 20 20"><rect x="3" y="3" width="14" height="14" rx="3"/><circle cx="7" cy="7" r="1" fill="currentColor"/><circle cx="13" cy="13" r="1" fill="currentColor"/><circle cx="10" cy="10" r="1" fill="currentColor"/></svg>';
    dice.addEventListener('click', () => change(() => { s.layout.seed = 1 + Math.floor(Math.random() * 999); }));
    seedRow.appendChild(dice);
    extraRefresh.push(() => { dice.hidden = ['relief', 'flat', 'floor', 'room'].includes(mode()); });
    side.appendChild(el);
  }

  // Blocks
  {
    const { el, body } = section('Blocks');
    add(body, { k: 'select', path: 'blocks.version', label: 'Minecraft version', options: VERSIONS.map(v => [v.id, v.label]), hint: 'Newer blocks are left out for older versions. The exports use this version too.' });
    const sub = document.createElement('p');
    sub.className = 'sub';
    sub.textContent = 'Block groups';
    body.appendChild(sub);
    const cats = document.createElement('div');
    cats.className = 'cats';
    body.appendChild(cats);
    const renderCats = () => {
      cats.innerHTML = CATEGORIES.map(c => {
        const n = BLOCKS.filter(b => b.cat === c.key && availableIn(b, s.blocks.version)).length;
        return n ? `<button type="button" class="chip" data-k="${c.key}" aria-pressed="${!!s.blocks.cats[c.key]}">${esc(c.label)}<small>${n}</small></button>` : '';
      }).join('');
      cats.querySelectorAll<HTMLButtonElement>('.chip').forEach(b => b.addEventListener('click', () => change(() => { s.blocks.cats[b.dataset.k!] = !s.blocks.cats[b.dataset.k!]; })));
    };
    const tools = document.createElement('div');
    tools.className = 'row-btns';
    tools.innerHTML = `<button type="button" class="small-btn" data-a="all">All groups</button><button type="button" class="small-btn" data-a="colour">Only concrete, wool, terracotta</button><button type="button" class="small-btn" data-a="reset">Default</button>`;
    body.appendChild(tools);
    tools.addEventListener('click', e => {
      const a = (e.target as HTMLElement).closest<HTMLButtonElement>('button')?.dataset.a;
      if (!a) return;
      change(() => {
        if (a === 'all') CATEGORIES.forEach(c => (s.blocks.cats[c.key] = c.key !== 'creative'));
        if (a === 'colour') CATEGORIES.forEach(c => (s.blocks.cats[c.key] = ['concrete', 'wool', 'terracotta'].includes(c.key)));
        if (a === 'reset') { s.blocks.cats = { ...DEFAULTS.blocks.cats }; s.blocks.off = []; }
      });
    });
    const sub2 = document.createElement('p');
    sub2.className = 'sub';
    body.appendChild(sub2);
    const gridEl = document.createElement('div');
    gridEl.className = 'blockgrid';
    gridEl.setAttribute('aria-label', 'Blocks: click to switch one off or on');
    body.appendChild(gridEl);
    const renderGrid = () => {
      const list = BLOCKS.filter(b => s.blocks.cats[b.cat] && availableIn(b, s.blocks.version));
      const off = new Set(s.blocks.off);
      sub2.textContent = `${list.filter(b => !off.has(b.id)).length} blocks in use. Click one to leave it out.`;
      gridEl.innerHTML = list.map(b => `<button type="button" data-id="${b.id}" title="${esc(b.name)}" aria-label="${esc(b.name)}" aria-pressed="${!off.has(b.id)}" style="background:${swatch(b)}"></button>`).join('');
    };
    gridEl.addEventListener('click', e => {
      const id = (e.target as HTMLElement).closest<HTMLButtonElement>('button')?.dataset.id;
      if (!id) return;
      change(() => { s.blocks.off = s.blocks.off.includes(id) ? s.blocks.off.filter(x => x !== id) : [...s.blocks.off, id]; });
    });
    extraRefresh.push(renderCats, renderGrid);
    add(body, { k: 'toggle', path: 'blocks.shading', label: "Match Minecraft's face shading", hint: 'Minecraft draws block sides darker than tops. Turn this off if you play with shaders.' });
    add(body, { k: 'range', path: 'blocks.calm', label: 'Prefer calm textures', min: 0, max: 1, step: 0.05, lo: 0, hi: 1, scale: 100, fmt: v => `${Math.round(v * 100)}%`, hint: 'Favours smooth blocks such as concrete over speckled ores and logs.' });
    const tex = document.createElement('div');
    tex.style.cssText = 'display:grid;gap:6px';
    tex.innerHTML = `<div class="row-btns"><button type="button" class="small-btn" id="tex-load">Load textures from Minecraft…</button><button type="button" class="small-btn" id="tex-clear" hidden>Plain colours</button></div><p class="texinfo" id="tex-info">Pick your Minecraft .jar (in .minecraft/versions) or a resource pack .zip to see real textures. It stays on your computer.</p>`;
    body.appendChild(tex);
    tex.querySelector('#tex-load')!.addEventListener('click', () => $<HTMLInputElement>('texfile').click());
    tex.querySelector('#tex-clear')!.addEventListener('click', () => { texPack = null; viewer.setTextures(null); updateTexInfo(); schedule(true); });
    side.appendChild(el);
  }

  // Clean-up
  {
    const { el, body } = section('Clean-up and quality', false);
    add(body, { k: 'range', path: 'cleanup.trim', label: 'Trim the outline', min: 0, max: 1, step: 0.05, lo: 0, hi: 1, scale: 100, fmt: v => (v ? `${Math.round(v * 100)}%` : 'off'), hint: 'Removes blocks that mostly stick out past the picture\'s edge, and fills the gap further back.' });
    add(body, { k: 'toggle', path: 'cleanup.ground', label: 'Stop at the ground', hint: 'Off: the art goes wherever the sight lines go, also below your feet. On: nothing goes under the ground; where you look down at it, the picture is laid into it.', show: sky });
    add(body, { k: 'range', path: 'cleanup.groundY', label: 'Ground', min: -64, max: 0, step: 1, int: true, hi: 0, scale: -1, fmt: v => (v === 0 ? 'at your feet' : `${-v} below your feet`), hint: 'Standing on a tower or a pole? Set how far down the ground is.', show: () => sky() && s.cleanup.ground });
    add(body, { k: 'select', path: 'cleanup.platform', label: 'Mark the spot with', options: [['gold_block', 'Gold block under your feet'], ['sea_lantern', 'Sea lantern under your feet'], ['polished_andesite', 'Polished andesite under your feet'], ['glass', 'Glass under your feet'], ['barrier', 'Barrier under your feet (invisible)'], ['', 'Nothing']] });
    add(body, { k: 'toggle', path: 'cleanup.keepHidden', label: 'Keep hidden blocks', hint: 'Blocks that are covered from the spot are normally left out. Keeping them makes it look fuller from the side.' });
    add(body, { k: 'seg', path: 'quality', label: 'Precision', options: [['draft', 'Fast'], ['normal', 'Normal'], ['high', 'Fine']] });
    side.appendChild(el);
  }
}

function markUsedBlocks(r: GenResult) {
  const used = new Set<string>();
  for (const b of new Set(r.block)) used.add(resultBlocks[b]?.id);
  document.querySelectorAll<HTMLButtonElement>('.blockgrid button').forEach(b => b.classList.toggle('used', used.has(b.dataset.id!)));
}

// ---------- textures ----------
function updateTexInfo() {
  const info = document.getElementById('tex-info');
  const clear = document.getElementById('tex-clear');
  if (!info || !clear) return;
  clear.hidden = !texPack;
  if (texPack) info.textContent = `Showing ${texPack.layer.size} textures from ${texPack.name}. Colours are matched to these textures.`;
}
$<HTMLInputElement>('texfile').addEventListener('change', async e => {
  const f = (e.target as HTMLInputElement).files?.[0];
  (e.target as HTMLInputElement).value = '';
  if (!f) return;
  setStatus('Reading textures…', 0.3);
  try {
    const names = [...new Set(BLOCKS.flatMap(b => b.tex))];
    texPack = await loadTextures(f, names);
    if (!texPack.layer.size) { texPack = null; toast('No block textures found in that file.'); setStatus('No textures found', 1, true); return; }
    viewer.setTextures(texPack.images);
    updateTexInfo();
    toast(`Loaded ${texPack.layer.size} block textures.`);
    schedule(true);
  } catch (err) {
    texPack = null;
    setStatus('Could not read textures: ' + (err as Error).message, 1, true);
  }
});

// ---------- export ----------
const exportDlg = $<HTMLDialogElement>('export');
function exportName() {
  if (s.image.sample === 'text') return s.image.text || 'text';
  if (s.image.sample === 'upload') return 'my_art';
  if (s.image.sample === 'pano') return 'panorama';
  return s.image.sample;
}
let exportNameValue = '';
function buildData(): Build {
  return { count: result!.count, pos: result!.pos, block: result!.block, ids: resultBlocks.map(b => b.id) };
}
function exportOpts(): ExportOptions {
  return {
    name: safeName(exportNameValue || exportName()),
    version: versionById(s.blocks.version),
    yaw: s.view.yaw,
    pitch: s.view.pitch,
    fov: s.view.fov,
    platform: s.cleanup.platform,
    author: 'Perspective Art Generator',
    view: s.view,
    anim,
    tp: { ...tpOpts },
  };
}

// export-only preferences, kept apart from the undoable settings
const FOLDER_STORE = 'perspective-art.folder.v1';
const ANIM_STORE = 'perspective-art.anim.v1';
let local: LocalInfo | null = null;
const folder = { on: false, dir: '' };
{
  const f = parseStored(store.get(FOLDER_STORE)) as Partial<typeof folder> | null;
  if (f && typeof f.on === 'boolean') folder.on = f.on;
  if (f && typeof f.dir === 'string') folder.dir = f.dir;
}
const saveFolderPref = () => store.set(FOLDER_STORE, JSON.stringify(folder));
/** Saving into a folder through the browser (the public site): run.bat's local server is not there. */
const browserFolder = () => !local && folder.on && canPickDir();
const anim: AnimSettings = structuredClone(ANIM_DEFAULTS);
{
  const a = parseStored(store.get(ANIM_STORE)) as Partial<AnimSettings> | null;
  if (a && typeof a === 'object') {
    for (const k of Object.keys(anim) as (keyof AnimSettings)[]) {
      if (k === 'dist') { if (a.dist && typeof a.dist === 'object') Object.assign(anim.dist, a.dist); }
      else if (typeof a[k] === typeof anim[k]) (anim as unknown as Record<string, unknown>)[k] = a[k];
    }
  }
}
const saveAnimPref = () => store.set(ANIM_STORE, JSON.stringify(anim));
// what the datapack and .mcfunction do with you after building
const TP_STORE = 'perspective-art.tp.v1';
const tpOpts: TpOptions = { move: true, turn: true };
{
  const f = parseStored(store.get(TP_STORE)) as Partial<TpOptions> | null;
  if (f && typeof f.move === 'boolean') tpOpts.move = f.move;
  if (f && typeof f.turn === 'boolean') tpOpts.turn = f.turn;
}
const cmd = (text: string) => `<div class="cmd"><code>${esc(text)}</code><button type="button" data-copy="${esc(text)}">Copy</button></div>`;

function renderExport() {
  const body = $('export-body');
  if (!result || !result.count) {
    body.innerHTML = '<p>Nothing to export yet: the build is empty.</p>';
    return;
  }
  const o = exportOpts();
  const v = o.version;
  const off = placeOffset(buildData(), o.platform);
  const tp = '/' + tpLine(o)!;
  const size = result.max.map((x, i) => x - result!.min[i] + 1).join(' × ');
  const stDir = singularFolders(v) ? 'structure' : 'structures';
  const toFolder = (!!local || canPickDir()) && folder.on;
  const verb = toFolder ? 'Save' : 'Download';
  const animated = anim.on && animSupported(v) && hasPlaceTemplate(v);
  const then = afterBuild(tpOpts);
  const blk = pastedBlock(s.view), spot = spotInWorld();
  const tpBack = spot ? `/tp @s ${xyz(spot)} ${o.yaw} ${o.pitch}` : tp;
  // Minecraft limits: the world is y -64..319, and you see at most 32 chunks (12 by default)
  const lo = -64 - result.min[1], hi = 319 - result.max[1];
  const tall = result.max[1] - result.min[1] + 1;
  const reach = Math.ceil(Math.max(...[0, 2].flatMap(a => [Math.abs(result!.min[a]), Math.abs(result!.max[a]) + 1])) / 16);
  const box = boxSize(buildData(), o.platform);
  const cells = box[0] * box[1] * box[2];
  const tooDense = cells > DENSE_LIMIT;
  const denseNote = tooDense ? `<p class="ex-warn">Too big for this format: it stores every block of its ${box.join(' × ')} box, air too (${Math.round(cells / 1e6)} million, the limit is ${DENSE_LIMIT / 1e6} million). Use the datapack.</p>` : '';
  const loadNote = reach > 8 ? `<p>Every chunk under it must be loaded (it reaches ${reach} chunks away).</p>` : '';
  const saveRow = local ? `
    <div class="ex-save">
      <div class="ex-save-head"><span class="lbl">Save files to</span>
        <div class="seg" role="radiogroup" aria-label="Save files to">
          <button type="button" role="radio" data-save="off" aria-checked="${!folder.on}">Downloads</button>
          <button type="button" role="radio" data-save="on" aria-checked="${folder.on}">A folder</button>
        </div></div>
      <div class="ex-folder"${folder.on ? '' : ' hidden'}>
        <input type="text" id="ex-dir" value="${esc(folder.dir)}" placeholder="${local.canPick ? 'Choose a folder, or paste its path' : 'Paste the folder path'}" spellcheck="false" autocomplete="off" aria-label="Folder">
        ${local.canPick ? '<button type="button" class="ghost-btn" id="ex-pick">Choose…</button>' : ''}
      </div>
      <p class="hint" id="ex-dir-hint"${folder.on ? '' : ' hidden'}>${esc(folderHint())}</p>
    </div>` : canPickDir() ? `
    <div class="ex-save">
      <div class="ex-save-head"><span class="lbl">Save files to</span>
        <div class="seg" role="radiogroup" aria-label="Save files to">
          <button type="button" role="radio" data-save="off" aria-checked="${!folder.on}">Downloads</button>
          <button type="button" role="radio" data-save="on" aria-checked="${folder.on}">A folder</button>
        </div></div>
      <div class="ex-folder"${folder.on ? '' : ' hidden'}>
        <input type="text" id="ex-dir-name" value="${esc(dirName())}" placeholder="No folder chosen yet" readonly aria-label="Folder">
        <button type="button" class="ghost-btn" id="ex-pick-dir">${dirName() ? 'Change…' : 'Choose folder…'}</button>
      </div>
      <p class="hint" id="ex-dir-hint"${folder.on ? '' : ' hidden'}>${esc(dirHint())}</p>
      <p class="hint"${folder.on ? '' : ' hidden'}>Chrome and Edge can't open folders inside AppData, where Minecraft keeps .minecraft by default. For a world there, use Downloads, or run the app on your computer with run.bat, which can save anywhere.</p>
    </div>` : '<p class="hint" style="margin:0">Saving straight into a folder works in Chrome and Edge on a computer. Here the files go to your downloads.</p>';
  body.innerHTML = `
    <div class="ex-top">
      <label>Name<input type="text" id="ex-name" value="${esc(o.name)}" maxlength="40" spellcheck="false"></label>
      <label>Minecraft version<select id="ex-ver">${VERSIONS.map(x => `<option value="${x.id}"${x.id === v.id ? ' selected' : ''}>${esc(x.label)}</option>`).join('')}</select></label>
      <label>Mark the spot<select id="ex-plat">${[['gold_block', 'Gold block'], ['sea_lantern', 'Sea lantern'], ['polished_andesite', 'Polished andesite'], ['glass', 'Glass'], ['barrier', 'Barrier (invisible)'], ['', 'Nothing']].map(([id, l]) => `<option value="${id}"${id === o.platform ? ' selected' : ''}>${l}</option>`).join('')}</select></label>
    </div>
    <p class="hint" style="margin:-6px 0 0">${result.count.toLocaleString()} blocks, ${size} blocks large. Every format is lined up so that <b>the block you stand in becomes the viewing spot</b>.</p>
    ${blk ? `<p class="ex-note">Build it from where you pressed F3+C: <b>stand in block ${blk.join(' ')}</b> when you run the datapack or paste it.${s.view.snap ? '' : ` The art lines up from exactly ${xyz(pastedFeet(s.view)!)}, and the /tp below takes you there.`}</p>` : ''}
    ${result.ground < 0 && result.ground > -1e8 ? `<p class="ex-note"><b>Stand ${-result.ground} block${result.ground === -1 ? '' : 's'} above flat ground</b> (on a pillar, or flying in creative or spectator) when you place it: the art expects the ground that far below your feet${s.layout.mode === 'floor' || s.layout.mode === 'room' ? ' and lays its floor into it' : ''}. Change this under Layout${s.layout.mode === 'floor' || s.layout.mode === 'room' ? ' (Floor level)' : ' or Clean-up (Ground)'}.</p>` : ''}
    ${result.ground < -1e8 && result.min[1] < -1 ? `<p class="ex-note">The art reaches <b>${-result.min[1]} blocks below your feet</b>. Place it where that space is open (high up, at a cliff edge, over a valley or the sea), or the terrain hides that part.</p>` : ''}
    ${hi < lo
      ? `<p class="ex-note"><b>Too tall for a world:</b> the art is ${tall} blocks tall and a world is 384 (y −64 to 319), so part of it is cut off. Use a shorter far distance, a smaller picture or look more level.</p>`
      : `<p class="hint" style="margin:0">Fits in the world when you stand between <b>y ${lo} and y ${hi}</b>.</p>`}
    ${reach > 12 ? `<p class="ex-note">It reaches <b>${reach} chunks</b> away${reach > 32 ? ', more than the 32 chunks Minecraft can show: the far part stays invisible (a mod like Distant Horizons may show it)' : `: set Render Distance to at least ${reach} to see all of it`}. The datapack loads those chunks itself while it builds.</p>` : ''}
    ${s.image.pano && o.platform && o.platform !== 'barrier' ? `<p class="ex-note">360°: looking straight down you see the block you stand on. <b>Mark the spot</b> with a barrier (invisible) to keep the bottom of the panorama clear.</p>` : ''}
    ${saveRow}
    <section class="ex-tp" id="ex-tp"></section>
    <section class="ex-anim" id="ex-anim"></section>
    <div class="formats">
      <section class="fmt rec">
        <h3>Datapack <small>vanilla, one command</small></h3>
        <p>No mods. ${animated ? '<b>Animated:</b> the blocks glide into place, then turn into real blocks' : hasPlaceTemplate(v) ? 'Builds the art' : 'Builds the art with setblock commands (1.16–1.18)'}${then ? `, ${then}` : ''}.</p>
        <ol>
          <li>Put the .zip in your world's <b>datapacks</b> folder and run <code>/reload</code>.</li>
          <li>Stand on the spot (creative or spectator), then run:</li>
        </ol>
        ${cmd(`/function perspective:${o.name}`)}
        ${hasPlaceTemplate(v) ? `<p>Undo from the same spot: <code>/function perspective:${esc(o.name)}_clear</code></p>` : ''}
        <button type="button" class="primary" data-x="datapack">${verb} datapack</button>
      </section>
      <section class="fmt">
        <h3>WorldEdit <small>.schem</small></h3>
        <p>WorldEdit 7.2+ or FastAsyncWorldEdit.</p>
        <ol>
          <li>Put it in <b>config/worldedit/schematics</b> (mod) or <b>plugins/WorldEdit/schematics</b> (server).</li>
          <li>Stand on the spot and run:</li>
        </ol>
        ${cmd(`//schem load ${o.name}`)}${cmd('//paste -a')}
        <p><code>-a</code> skips air, so the terrain stays.</p>
        ${denseNote}<button type="button" class="ghost-btn" data-x="schem"${tooDense ? ' disabled' : ''}>${verb} .schem</button>
      </section>
      <section class="fmt">
        <h3>Litematica <small>.litematic</small></h3>
        <p>For building by hand in survival, or pasting in creative.</p>
        <ol>
          <li>Put it in <b>.minecraft/schematics</b>.</li>
          <li>Stand on the spot, open Litematica (M), <b>Load Schematics</b>, pick it and press <b>Load Schematic</b>. It is placed lined up at your feet.</li>
          <li>Use the material list and Easy Place, or paste it in creative.</li>
        </ol>
        ${denseNote}<button type="button" class="ghost-btn" data-x="litematic"${tooDense ? ' disabled' : ''}>${verb} .litematic</button>
      </section>
      <section class="fmt">
        <h3>Structure <small>.nbt</small></h3>
        <p>Vanilla structure file, for your own datapacks or tools.</p>
        <ol>
          <li>Put it in <b>&lt;world&gt;/generated/minecraft/${stDir}/</b>.</li>
          <li>Stand on the spot and run:</li>
        </ol>
        ${cmd(`/execute align xyz run place template minecraft:${o.name} ${relCoords(off)}`)}
        ${loadNote}
        <button type="button" class="ghost-btn" data-x="nbt">${verb} .nbt</button>
      </section>
      <section class="fmt">
        <h3>Commands <small>.mcfunction</small></h3>
        <p>Plain <code>setblock</code> and <code>fill</code> lines relative to your block, for your own datapack or command setup${tpOpts.move || tpOpts.turn ? ', with the /tp at the end' : ''}.</p>
        ${loadNote}
        <button type="button" class="ghost-btn" data-x="mcfunction">${verb} commands</button>
      </section>
    </div>
    <div class="tips">
      <h3>Then look from the spot</h3>
      ${cmd(tpBack)}
      <ul>
        <li>${spot ? `This puts you on your spot from F3+C, ${s.view.snap ? `the middle of block ${blk!.join(' ')}` : `exactly ${xyz(spot)}`}, from anywhere in that world,` : 'This puts you in the middle of your block,'} facing the art (yaw ${o.yaw}, pitch ${o.pitch}).</li>
        <li>Options: <b>FOV ${o.fov}</b>, FOV Effects 0%, View Bobbing off. Press <b>F1</b> to hide the hand.</li>
        <li>Stand${s.view.eye === 'sneak' ? ' and sneak' : ', do not sneak'}: the picture is lined up for a ${s.view.eye === 'sneak' ? 'sneaking' : 'standing'} eye height. Spectator mode is the easiest.</li>
        <li>Keep the art within your render distance, so all of it is loaded.</li>
      </ul>
    </div>
    <div class="ex-more">
      <button type="button" class="small-btn" data-x="materials">Material list (.csv)</button>
      <button type="button" class="small-btn" data-x="png">Picture of the in-game view (.png)</button>
    </div>
    <p class="disclaimer">Not an official Minecraft product. Not approved by or associated with Mojang or Microsoft.</p>`;
  const nameInp = body.querySelector<HTMLInputElement>('#ex-name')!;
  nameInp.addEventListener('change', () => { exportNameValue = nameInp.value; renderExport(); });
  body.querySelector<HTMLSelectElement>('#ex-ver')!.addEventListener('change', e => change(() => { s.blocks.version = (e.target as HTMLSelectElement).value; }));
  body.querySelector<HTMLSelectElement>('#ex-plat')!.addEventListener('change', e => change(() => { s.cleanup.platform = (e.target as HTMLSelectElement).value; }));
  if (local) wireSaveRow(body); else wireDirRow(body);
  renderTpPanel(body.querySelector<HTMLElement>('#ex-tp')!, o);
  renderAnimPanel(body.querySelector<HTMLElement>('#ex-anim')!, v);
}

// ---------- export: what happens to you after building ----------
function renderTpPanel(box: HTMLElement, o: ExportOptions) {
  box.innerHTML = `<h3>After building <small>datapack and .mcfunction</small></h3>`;
  const binder = {
    get: (p: string) => tpOpts[p as keyof TpOptions],
    set(p: string, val: unknown) {
      tpOpts[p as keyof TpOptions] = !!val;
      store.set(TP_STORE, JSON.stringify(tpOpts));
      renderExport();
    },
  };
  const list: Ctl[] = [
    { k: 'toggle', path: 'move', label: 'Teleport me to the viewing spot', hint: 'The middle of the block you run it from, feet on its floor: exactly where the picture lines up.' },
    { k: 'toggle', path: 'turn', label: 'Turn me to look at the art', hint: `Sets your direction to yaw ${o.yaw}, pitch ${o.pitch}.` },
  ];
  for (const c of list) box.appendChild(renderControl(c, binder).el);
}

// ---------- export: save to a folder ----------
// The browser's folder (public site, Chrome/Edge): picked once, remembered, written with permission.
function dirHint() {
  return dirName()
    ? 'Every file goes straight into this folder. A file with the same name is replaced, so after exporting again a /reload is enough.'
    : 'Choose the folder once, for example a world\'s datapacks folder. The browser remembers it and asks before it saves there.';
}
function refreshDirRow() {
  const inp = document.getElementById('ex-dir-name') as HTMLInputElement | null;
  if (inp) inp.value = dirName();
  const btn = document.getElementById('ex-pick-dir');
  if (btn) btn.textContent = dirName() ? 'Change…' : 'Choose folder…';
  const hint = document.getElementById('ex-dir-hint');
  if (hint && !local) hint.textContent = dirHint();
}
/** Opens the folder window (from a click). False when cancelled or refused. */
async function pickDir(): Promise<boolean> {
  try {
    const ok = await chooseDir();
    refreshDirRow();
    return ok;
  } catch (err) {
    toast(`Could not use that folder: ${(err as Error).message}`, 5200);
    return false;
  }
}
/** Before saving into the browser's folder (from the click): a folder is picked and may be written. */
async function prepareDir(): Promise<boolean> {
  if (!dirName() && !(await pickDir())) { toast('No folder chosen. Choose one, or switch to Downloads.', 4200); return false; }
  const st = await dirReady().catch(() => 'denied' as const);
  if (st === 'ok') return true;
  toast(`The browser did not allow saving in ${dirName()}. Choose the folder again, or switch to Downloads.`, 5200);
  return false;
}
function wireDirRow(body: HTMLElement) {
  const row = body.querySelector<HTMLElement>('.ex-save');
  if (!row) return;
  row.querySelectorAll<HTMLButtonElement>('[data-save]').forEach(b => b.addEventListener('click', async () => {
    folder.on = b.dataset.save === 'on';
    saveFolderPref();
    if (folder.on && !dirName()) await pickDir(); // straight away, while the click still counts
    renderExport();
  }));
  row.querySelector('#ex-pick-dir')?.addEventListener('click', () => void pickDir());
}

function folderHint(msg?: string) {
  if (msg) return msg;
  if (!folder.dir) return local?.canPick ? 'Choose the folder the files should go to, for example your world\'s datapacks folder.' : 'Paste the full path of the folder the files should go to.';
  return 'Every file goes straight into this folder. A file with the same name is replaced, so after exporting again a /reload is enough.';
}
function wireSaveRow(body: HTMLElement) {
  const row = body.querySelector<HTMLElement>('.ex-save');
  if (!row) return;
  const inp = row.querySelector<HTMLInputElement>('#ex-dir')!;
  const hint = row.querySelector<HTMLElement>('#ex-dir-hint')!;
  const showEnd = () => { inp.scrollLeft = inp.scrollWidth; };
  showEnd();
  const pick = async () => {
    const btn = row.querySelector<HTMLButtonElement>('#ex-pick');
    if (btn) { btn.disabled = true; btn.textContent = 'Choosing…'; }
    hint.textContent = 'The folder window is open. It may be behind the browser.';
    const r = await pickFolder(folder.dir || local?.minecraft || '');
    if (btn) { btn.disabled = false; btn.textContent = 'Choose…'; }
    if (r.path) { folder.dir = r.path; saveFolderPref(); inp.value = r.path; showEnd(); }
    hint.textContent = folderHint(r.error);
  };
  row.querySelectorAll<HTMLButtonElement>('[data-save]').forEach(b => b.addEventListener('click', () => {
    folder.on = b.dataset.save === 'on';
    saveFolderPref();
    renderExport();
    if (folder.on && !folder.dir && local?.canPick) void pick();
  }));
  row.querySelector('#ex-pick')?.addEventListener('click', () => void pick());
  let t = 0;
  inp.addEventListener('input', () => {
    clearTimeout(t);
    t = window.setTimeout(async () => {
      const v = inp.value.trim();
      if (!v) { folder.dir = ''; saveFolderPref(); hint.textContent = folderHint(); return; }
      const r = await checkFolder(v);
      if (r.path) { folder.dir = r.path; saveFolderPref(); }
      hint.textContent = folderHint(r.error);
    }, 400);
  });
  inp.addEventListener('change', async () => {
    const r = inp.value.trim() ? await checkFolder(inp.value) : null;
    if (r?.path) { inp.value = r.path; showEnd(); }
  });
}

// ---------- export: animation ----------
function renderAnimPanel(box: HTMLElement, v: ReturnType<typeof versionById>) {
  if (!animSupported(v)) {
    box.innerHTML = `<h3>Animate the build</h3><p class="hint">Needs Minecraft 1.20.2 or newer (block display entities). Pick a newer version above.</p>`;
    return;
  }
  box.innerHTML = `<div class="ex-anim-head"><h3>Animate the build <small>datapack</small></h3></div>
    <div class="ex-anim-body"></div>
    <div class="ex-anim-foot"${anim.on ? '' : ' hidden'}><button type="button" class="ghost-btn" id="anim-preview">Preview here</button><span class="hint" id="anim-info"></span></div>`;
  const head = box.querySelector<HTMLElement>('.ex-anim-head')!;
  const body = box.querySelector<HTMLElement>('.ex-anim-body')!;
  const getA = (p: string): unknown => p.split('.').reduce<unknown>((o, k) => (o as Record<string, unknown>)?.[k], anim);
  const ctls: Rendered[] = [];
  const binder = {
    get: getA,
    set(p: string, val: unknown, final: boolean) {
      const ks = p.split('.');
      let o = anim as unknown as Record<string, unknown>;
      for (const k of ks.slice(0, -1)) o = o[k] as Record<string, unknown>;
      o[ks[ks.length - 1]] = val;
      saveAnimPref();
      viewer.stopBuildAnimation();
      if (p === 'on') { renderExport(); return; }
      ctls.forEach(c => c.refresh());
      if (final) info();
    },
  };
  const on = renderControl({ k: 'toggle', path: 'on', label: 'Blocks glide into place, then turn into real blocks', hint: anim.on ? undefined : `Each block arrives as a block display (1.20.2+), moved by interpolation. Only the datapack is animated.` }, binder);
  head.appendChild(on.el);
  if (!anim.on) return;
  const list: Ctl[] = [
    { k: 'seg', path: 'style', label: 'Style', options: ANIM_STYLES.map(([k, l]) => [k, l] as [string, string]) },
    { k: 'range', path: 'duration', label: 'Each block takes', min: 0.5, max: 8, step: 0.25, lo: 0.05, hi: 3000, fmt: x => `${x} s` },
    { k: 'range', path: 'spread', label: 'Spread the starts over', min: 0, max: 10, step: 0.25, lo: 0, hi: 3000, fmt: x => (x ? `${x} s` : 'all at once') },
    { k: 'select', path: 'order', label: 'Which blocks go first', options: ANIM_ORDERS.map(([k, l]) => [k, l] as [string, string]), show: () => anim.spread > 0 },
  ];
  for (const st of ['unfold', 'flyin', 'drop'] as const) {
    const [label, unit] = distanceLabel(st)!;
    list.push({ k: 'range', path: `dist.${st}`, label, min: st === 'unfold' ? 1.5 : 4, max: st === 'unfold' ? 20 : 80, step: st === 'unfold' ? 0.5 : 1, lo: st === 'unfold' ? 0.5 : 0, fmt: x => `${x} ${unit}`, show: () => anim.style === st });
  }
  list.push({ k: 'toggle', path: 'spin', label: 'Blocks spin on the way', show: () => anim.style !== 'unfold' });
  for (const c of list) { const r = renderControl(c, binder); ctls.push(r); body.appendChild(r.el); }
  const styleHint = document.createElement('p');
  styleHint.className = 'hint';
  styleHint.style.margin = '0';
  body.insertBefore(styleHint, body.children[1]);
  const info = () => {
    const st = ANIM_STYLES.find(x => x[0] === anim.style)!;
    styleHint.textContent = st[2];
    const plan = planAnimation(result!.pos, result!.count, s.view, anim);
    const el = box.querySelector('#anim-info');
    if (el) el.textContent = `${result!.count.toLocaleString()} block displays, ${(plan.total / 20).toFixed(1)} s in all.${result!.count > 6000 ? ' That many displays can slow the game down.' : ''}`;
  };
  info();
  box.querySelector('#anim-preview')!.addEventListener('click', () => previewAnimation());
}

function previewAnimation() {
  if (!result?.count) return;
  const plan = planAnimation(result.pos, result.count, s.view, anim);
  exportDlg.close();
  const fromSpot = viewer.mode === 'spot' && anim.style === 'unfold';
  toast(fromSpot ? 'Playing. From the spot Unfold keeps the picture still: watch it in Orbit or step aside.' : `Playing the animation (${(plan.total / 20).toFixed(1)} s).`, 4200);
  void viewer.playBuildAnimation(plan);
}

$('export-body').addEventListener('click', async e => {
  const t = e.target as HTMLElement;
  const copy = t.closest<HTMLButtonElement>('[data-copy]');
  if (copy) {
    const ok = await copyText(copy.dataset.copy!);
    copy.textContent = ok ? 'Copied' : 'Select it';
    setTimeout(() => (copy.textContent = 'Copy'), 1500);
    return;
  }
  const btn = t.closest<HTMLButtonElement>('[data-x]');
  const x = btn?.dataset.x;
  if (!btn || !x || !result?.count || btn.disabled || btn.dataset.busy) return;
  // the button itself shows that something happens: "Saving…" while the file is made, then "Saved ✓"
  const label = btn.innerHTML;
  btn.dataset.busy = '1'; // not disabled: that would fade the button
  btn.textContent = 'Saving…';
  if (browserFolder() && !(await prepareDir())) { btn.innerHTML = label; delete btn.dataset.busy; return; }
  await new Promise(r => requestAnimationFrame(() => setTimeout(r))); // let "Saving…" show before the work
  let ok = false;
  try { ok = await exportFile(x); } catch (err) { toast(`Could not export: ${(err as Error).message}`, 6000); }
  btn.textContent = ok ? 'Saved ✓' : label;
  btn.classList.toggle('saved', ok);
  setTimeout(() => { btn.innerHTML = label; delete btn.dataset.busy; btn.classList.remove('saved'); }, ok ? 2400 : 0);
});

/** Makes one export and saves it, to the chosen folder or as a download. True when it was saved. */
async function exportFile(x: string): Promise<boolean> {
  if (!result?.count) return false;
  const b = buildData(), o = exportOpts();
  let file;
  try {
    if (x === 'datapack') file = exportDatapack(b, o);
    else if (x === 'schem') file = exportSchem(b, o);
    else if (x === 'litematic') file = exportLitematic(b, o);
    else if (x === 'nbt') file = exportStructure(b, o);
    else if (x === 'mcfunction') file = exportMcfunction(b, o);
    else if (x === 'materials') file = exportMaterials(b, NAMES, o);
  } catch (err) {
    toast(`Could not export: ${(err as Error).message}`, 6000);
    return false;
  }
  if (x === 'png') {
    const c = document.createElement('canvas');
    c.width = result.rw; c.height = result.rh;
    const g = c.getContext('2d')!;
    const gr = g.createLinearGradient(0, 0, 0, c.height);
    gr.addColorStop(0, cssColor('--sky-top')); gr.addColorStop(1, cssColor('--sky-bot'));
    g.fillStyle = gr; g.fillRect(0, 0, c.width, c.height);
    const tmp = document.createElement('canvas');
    tmp.width = c.width; tmp.height = c.height;
    tmp.getContext('2d')!.putImageData(new ImageData(new Uint8ClampedArray(result.render), result.rw, result.rh), 0, 0);
    g.drawImage(tmp, 0, 0);
    const blob = await new Promise<Blob | null>(res => c.toBlob(res, 'image/png'));
    if (blob) file = { filename: `${o.name}-view.png`, data: new Uint8Array(await blob.arrayBuffer()), mime: 'image/png' };
  }
  if (!file) return false;
  if (browserFolder()) {
    try {
      const r = await writeToDir(file.filename, file.data);
      const reload = x === 'datapack' && /^datapacks$/i.test(dirName()) ? ' Run /reload in Minecraft.' : '';
      toast(`Saved ${file.filename} in ${dirName()}${r.replaced ? ', replacing the old one' : ''}.${reload}`, 6000);
      return true;
    } catch (err) {
      toast(`Could not save in ${dirName()}: ${(err as Error).message}`, 6000);
      return false;
    }
  }
  if (local && folder.on) {
    if (!folder.dir) { toast('Choose a folder first, or switch to Downloads.', 3600); return false; }
    const r = await saveToFolder(folder.dir, file.filename, file.data);
    if (r.error || !r.dir) { toast(`Could not save in that folder: ${r.error || 'unknown error'}`, 5200); return false; }
    const reload = x === 'datapack' && /[\\/]datapacks$/i.test(r.dir) ? ' Run /reload in Minecraft.' : '';
    toast(`Saved ${file.filename} in ${shortPath(r.dir)}${r.replaced ? ', replacing the old one' : ''}.${reload}`, 6000);
    return true;
  }
  const out = await saveFile(file.filename, file.data, file.mime);
  if (out.ok) toast(`Saved ${file.filename}.`, 3600);
  else toast(out.message || 'Could not save the file.');
  return out.ok;
}

$('export-open').addEventListener('click', () => {
  renderExport();
  exportDlg.showModal();
});
exportDlg.addEventListener('click', e => { if (e.target === exportDlg) exportDlg.close(); });

// ---------- global events ----------
$('undo').addEventListener('click', () => { if (undoStack.length) { redoStack.push(snapshot()); restore(undoStack.pop()!); store.set(STORE, snapshot()); } });
$('redo').addEventListener('click', () => { if (redoStack.length) { undoStack.push(snapshot()); restore(redoStack.pop()!); store.set(STORE, snapshot()); } });
$('reset').addEventListener('click', () => {
  const before = snapshot();
  s = clone(DEFAULTS);
  commitUndo(before);
  store.set(STORE, snapshot());
  refreshAll();
  preparePicture();
  toast('Back to the defaults. Undo brings your settings back.');
});
$<HTMLInputElement>('file').addEventListener('change', e => {
  const f = (e.target as HTMLInputElement).files?.[0];
  (e.target as HTMLInputElement).value = '';
  if (f) useFile(f);
});
window.addEventListener('paste', e => {
  const f = [...(e.clipboardData?.files || [])].find(isPicture);
  if (f) { e.preventDefault(); useFile(f); return; }
  // F3+C pasted anywhere outside a text field sets the direction
  if ((e.target as HTMLElement)?.closest?.('input,textarea,select,[contenteditable]')) return;
  const text = e.clipboardData?.getData('text/plain') || '';
  const pasted = parseFacing(text, true);
  if (pasted) {
    e.preventDefault();
    const inp = document.getElementById('f3c') as HTMLInputElement | null;
    if (inp) inp.value = text.trim();
    applyFacing(text, true);
    toast(`${document.getElementById('f3c-hint')?.textContent || 'Direction set from Minecraft.'}${pasted.pos ? ' ' + spotText() : ''}`, 5200);
  }
});
function isPicture(f: File) { return f.type.startsWith('image/') || /\.(hdr|pic|rgbe)$/i.test(f.name); }
let dragDepth = 0;
window.addEventListener('dragenter', e => { if (e.dataTransfer?.types.includes('Files')) { dragDepth++; $('drop-hint').hidden = false; } });
window.addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; $('drop-hint').hidden = true; } });
window.addEventListener('dragover', e => e.preventDefault());
window.addEventListener('drop', e => {
  e.preventDefault();
  dragDepth = 0;
  $('drop-hint').hidden = true;
  const f = [...(e.dataTransfer?.files || [])].find(isPicture);
  if (f) useFile(f);
});
window.addEventListener('keydown', e => {
  const typing = (e.target as HTMLElement)?.closest?.('input[type=text],select,textarea,dialog');
  if ((e.ctrlKey || e.metaKey) && !typing && e.key.toLowerCase() === 'z') { e.preventDefault(); $(e.shiftKey ? 'redo' : 'undo').click(); return; }
  if ((e.ctrlKey || e.metaKey) && !typing && e.key.toLowerCase() === 'y') { e.preventDefault(); $('redo').click(); return; }
  if (typing || e.ctrlKey || e.metaKey || e.altKey || viewer.mode === 'fly' && /^Key[WASDQE]$|^Space$/.test(e.code)) return;
  if (e.key === '1') viewer.setMode('orbit');
  else if (e.key === '2') viewer.setMode('spot');
  else if (e.key === '3') viewer.setMode('fly');
  else if (e.key === 'r' || e.key === 'R') viewer.reveal();
});

function addFooter() {
  const side = $('side');
  const f = document.createElement('footer');
  f.className = 'side-foot';
  f.innerHTML = `<p>Made by <a href="${SITE.authorUrl}" target="_blank" rel="noopener">${SITE.author}</a></p>
    <p class="disclaimer">NOT AN OFFICIAL MINECRAFT PRODUCT. NOT APPROVED BY OR ASSOCIATED WITH MOJANG OR MICROSOFT.</p>`;
  side.appendChild(f);
}

// phones: the comparison card goes below the stage
const narrow = matchMedia('(max-width: 820px)');
function placeCompare() {
  const card = $('compare');
  if (narrow.matches) $('stage').after(card);
  else $('stage').appendChild(card);
}
narrow.addEventListener('change', placeCompare);

// ---------- start ----------
async function start() {
  void localInfo().then(i => { local = i; if (exportDlg.open) renderExport(); });
  void loadDir().then(() => { if (exportDlg.open) renderExport(); });
  buildSide();
  addFooter();
  placeCompare();
  refreshAll();
  refreshViewbar();
  applyTheme();
  if (s.image.sample === 'upload') await restoreUpload();
  // the sample text uses the display font: wait for it so the first build has the right letters
  try { await document.fonts.load('900 40px "Space Grotesk"'); } catch { /* offline: fallback font */ }
  preparePicture();
}
start();

// for the headless test script
(window as unknown as { perspectiveArt: unknown }).perspectiveArt = {
  get result() { return result; },
  get settings() { return s; },
  set(mutate: (s: Settings) => void) { change(() => mutate(s)); },
  viewer,
  blockById,
};
