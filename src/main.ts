import '@fontsource/inter/400.css';
import '@fontsource/inter/500.css';
import '@fontsource/inter/600.css';
import '@fontsource/space-grotesk/500.css';
import '@fontsource/space-grotesk/600.css';
import '@fontsource/space-grotesk/700.css';
import './styles.css';
import GenWorker from './worker.ts?worker&inline';
import { DEFAULTS, DEFAULT_CATS, PRESETS, clone, mergeSettings, type Settings } from './settings.ts';
import { PANO_SAMPLE_URL, PANO_THUMB_URL, SAMPLES, hdrImage, imageDataUrl, isHdrFile, loadFile, loadHdr, panoShaped, processImage, sampleCanvas, toImageData } from './image.ts';
import { decodeHdr, type Hdr } from './hdr.ts';
import { getFile, putFile } from './filestore.ts';
import { BLOCKS, CATEGORIES, NAMES, availableIn, blockById, enabledBlocks, swatch, type Block } from './palette/palette.ts';
import { renderControl, section, more, helpPair, esc, type Ctl, type Rendered } from './ui/controls.ts';
import { Viewer, type CamMode } from './view/scene.ts';
import type { GenRequest, GenResult } from './core/generate.ts';
import { LATEST, versionById, versionOptions, hasPlaceTemplate, singularFolders } from './export/versions.ts';
import { MAX_PARTS, PART_CELLS, afterBuild, densePlan, exportDatapack, exportLitematic, exportMaterials, exportMcfunction, exportSchem, exportStructure, placeOffset, relCoords, safeName, tpLine, type Build, type ExportFile, type ExportOptions, type Progress, type TpOptions } from './export/formats.ts';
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
// The version used to default to 1.21.11; now the default follows the newest release. Move the old default over once.
if (!store.get('perspective-art.latest.v1')) {
  if (s.blocks.version === '1.21.11' && store.get(STORE)) {
    s.blocks.version = LATEST;
    store.set(STORE, JSON.stringify(s));
  }
  store.set('perspective-art.latest.v1', '1');
}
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
  $<HTMLImageElement>('ghost').src = imageDataUrl(picture, 360);
  // the "Yours" tile shows your picture once it was used
  const up = uploadHdr ?? upload;
  if (s.image.sample === 'upload' && up && up !== uploadThumbOf) {
    uploadThumbOf = up;
    uploadThumb = imageDataUrl(source, 128);
    refreshAll();
  }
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
      : transparent ? 'Picture loaded. Its transparent parts stay empty.' : 'Picture loaded. Try Background, "Remove colour" to drop its background.', 5200);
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
  updateDoneSummary();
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
/** The controls of one part of the column, refreshed together. The guide's controls are made again on every step. */
interface Scope { rendered: Rendered[]; extra: (() => void)[] }
const editorScope: Scope = { rendered: [], extra: [] };
let guideScope: Scope = { rendered: [], extra: [] };
const binder = {
  get: getPath,
  set: (p: string, v: unknown, final: boolean) => change(() => setPath(p, v), final, { picture: p.startsWith('image.') }),
};
function add(body: HTMLElement, c: Ctl, sc: Scope = editorScope) {
  const r = renderControl(c, binder);
  sc.rendered.push(r);
  body.appendChild(r.el);
  return r;
}
function refreshAll() {
  for (const sc of [editorScope, guideScope]) {
    sc.rendered.forEach(r => r.refresh());
    sc.extra.forEach(f => f());
  }
  updateUndoButtons();
}

const compass = (yaw: number) => {
  const n = ((yaw % 360) + 540) % 360 - 180;
  const dirs: [number, string][] = [[0, 'south'], [45, 'south-west'], [90, 'west'], [135, 'north-west'], [180, 'north'], [-180, 'north'], [-135, 'north-east'], [-90, 'east'], [-45, 'south-east']];
  return dirs.reduce((a, b) => (Math.abs(b[0] - n) < Math.abs(a[0] - n) ? b : a))[1];
};
const lookWords = (p: number) => (p < 0 ? `${-p}° up` : p > 0 ? `${p}° down` : 'level');
const mode = () => s.layout.mode;
const sky = () => !['floor', 'room'].includes(mode());
const div = (cls: string, html = '') => {
  const d = document.createElement('div');
  d.className = cls;
  d.innerHTML = html;
  return d;
};
const ICONS = {
  upload: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 15V4M7.5 8.5L12 4l4.5 4.5M4 14v5a1 1 0 001 1h14a1 1 0 001-1v-5"/></svg>',
  check: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>',
  next: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M6 4l4 4-4 4"/></svg>',
  play: '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M6 4l10 6-10 6z"/></svg>',
  guide: '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M4 5h3M4 10h3M4 15h3M10 5h6M10 10h6M10 15h6"/></svg>',
};

// ---------- direction and spot from Minecraft (F3+C) ----------
const xyz = (v: readonly number[]) => v.map(n => +n.toFixed(2)).join(' ');
/** Where the viewer stands, in words, once a position was pasted ('' before that). */
function spotText(): string {
  const feet = pastedFeet(s.view), blk = pastedBlock(s.view);
  if (!feet || !blk) return '';
  return s.view.snap
    ? `Spot: the middle of block ${blk.join(' ')}, where you pressed F3+C.`
    : `Spot: exactly ${xyz(feet)}, where you pressed F3+C.`;
}
/** The spot in world coordinates, for an absolute /tp: null until F3+C was pasted. */
function spotInWorld(): number[] | null {
  const feet = pastedFeet(s.view), blk = pastedBlock(s.view);
  if (!feet || !blk) return null;
  return s.view.snap ? [blk[0] + 0.5, blk[1], blk[2] + 0.5] : feet;
}
const F3_HELP = 'In Minecraft, stand where people should look from and face where the art should go. Press F3+C: that copies a /tp command with your position and direction. Paste it here, or press Ctrl+V anywhere on this page.';
const SNAP_HELP = 'On: the art is made for the middle of the block you stood in, so the spot is easy to find again. Off: for exactly where you stood, to a hundredth of a block.';
let f3Error = '';
/** Sets yaw, pitch and the spot from pasted text. `strict`: only a tp command or the F3 "Facing" line counts. Returns what was set, in words. */
function applyFacing(text: string, strict: boolean): string | null {
  const f = parseFacing(text, strict);
  if (!f) {
    f3Error = !strict && text.trim() ? 'Nothing found in that. Paste the whole line that F3+C copies.' : '';
    refreshF3();
    return null;
  }
  f3Error = '';
  change(() => {
    s.view.yaw = f.yaw; s.view.pitch = f.pitch;
    if (f.pos) s.view.at = f.pos.map(n => Math.round(n * 100) / 100);
  });
  let msg = `Facing ${compass(f.yaw)} (${f.yaw}°), looking ${lookWords(f.pitch)}.`;
  if (!sky() && f.pitch < 10) msg += ' Floor and room styles need you to look down: pick another style, or look down before F3+C.';
  return msg;
}
function f3Status(inp: HTMLInputElement): { text: string; ok: boolean } {
  if (f3Error && inp.value.trim()) return { text: f3Error, ok: false };
  const blk = pastedBlock(s.view), feet = pastedFeet(s.view);
  const where = blk ? (s.view.snap ? `block ${blk.join(' ')}` : `exactly ${xyz(feet!)}`) : '';
  if (inp.value.trim() && parseFacing(inp.value)) {
    const down = !sky() && s.view.pitch < 10 ? ' Floor and room styles need you to look down.' : '';
    return { text: `Facing ${compass(s.view.yaw)}, looking ${lookWords(s.view.pitch)}${where ? `, from ${where}` : ''}.${down}`, ok: !down };
  }
  if (blk) return { text: `Spot from F3+C: ${where}.`, ok: true };
  return { text: '', ok: true };
}
function paintF3(box: Element) {
  const inp = box.querySelector<HTMLInputElement>('.f3c-in')!;
  const st = f3Status(inp);
  const out = box.querySelector<HTMLElement>('.f3c-status')!;
  out.textContent = st.text;
  out.classList.toggle('bad', !st.ok);
  box.querySelector<HTMLElement>('.f3c-out')!.hidden = !st.text;
  box.querySelector<HTMLElement>('.f3c-forget')!.hidden = !pastedBlock(s.view);
}
function refreshF3() { document.querySelectorAll('.f3').forEach(paintF3); }
let f3Count = 0;
/** The box to paste F3+C into, with what it found. */
function f3Box(sc: Scope, label: boolean): HTMLElement {
  const id = 'f3c-' + ++f3Count;
  const h = helpPair(F3_HELP, 'pasting from Minecraft');
  const box = div('ctl f3', (label ? `<div class="ctl-head"><span class="ctl-lbl"><label for="${id}">Paste your direction from Minecraft</label>${h.button}</span></div>` : '')
    + `<input type="text" class="f3c-in" id="${id}" placeholder="Paste F3+C here (Ctrl+V)" spellcheck="false" autocomplete="off"${label ? '' : ' aria-label="Paste what F3+C copied"'}>
    <div class="f3c-out" hidden><p class="f3c-status"></p><button type="button" class="link-btn f3c-forget" title="Forget the pasted position: build it wherever you stand">Forget</button></div>${label ? h.text : ''}`);
  const inp = box.querySelector<HTMLInputElement>('input')!;
  inp.addEventListener('input', () => { applyFacing(inp.value, false); refreshF3(); });
  box.querySelector('.f3c-forget')!.addEventListener('click', () => { inp.value = ''; f3Error = ''; change(() => { s.view.at = []; }); });
  sc.extra.push(() => {
    // forget the pasted line once the direction is changed some other way (slider, undo, preset)
    const f = parseFacing(inp.value);
    if (inp.value && document.activeElement !== inp && (!f || f.yaw !== s.view.yaw || f.pitch !== s.view.pitch)) inp.value = '';
    paintF3(box);
  });
  return box;
}

// ---------- shared pieces of the column ----------
const sampleThumbs: Record<string, string> = { pano: PANO_THUMB_URL };
function makeSampleThumbs() {
  for (const x of SAMPLES) {
    if (x.key === 'text' || x.key === 'pano') continue;
    const c = document.createElement('canvas');
    c.width = c.height = 128;
    const g = c.getContext('2d')!;
    g.imageSmoothingQuality = 'high';
    g.drawImage(sampleCanvas(x.key, s.image), 0, 0, 128, 128);
    sampleThumbs[x.key] = c.toDataURL('image/png');
  }
}
let uploadThumb = '';
let uploadThumbOf: unknown = null;

function pickSample(k: string) {
  if (k === 'upload' && !upload && !uploadHdr) { $<HTMLInputElement>('file').click(); return; }
  change(() => {
    s.image.sample = k;
    if (k !== 'upload') s.image.bg = k === 'pano' ? 'none' : 'alpha';
    s.image.pano = k === 'pano' || (k === 'upload' && uploadIsPano());
  }, true, { picture: true });
}
/** The samples and your own picture as tiles with a thumbnail. */
function pictureTiles(sc: Scope): HTMLElement {
  const tiles = [...SAMPLES.map(x => ({ k: x.key, label: x.key === 'pano' ? '360°' : x.label, title: x.label })), { k: 'upload', label: 'Yours', title: 'Your own picture' }];
  const grid = div('tiles', tiles.map(t => `<button type="button" class="tile${t.k === 'upload' ? ' up' : ''}" data-k="${t.k}" title="${esc(t.title)}" aria-label="${esc(t.title)}">`
    + `<span class="tile-img${t.k === 'pano' ? ' wide' : ''}">${t.k === 'text' ? '<span class="tile-text" aria-hidden="true">Aa</span>' : t.k === 'upload' ? `<img alt="" hidden>${ICONS.upload}` : `<img alt="" src="${sampleThumbs[t.k] || ''}">`}</span>`
    + `<span class="tile-lbl">${esc(t.label)}</span></button>`).join(''));
  grid.setAttribute('role', 'group');
  grid.setAttribute('aria-label', 'Picture');
  grid.addEventListener('click', e => {
    const b = (e.target as HTMLElement).closest<HTMLButtonElement>('.tile');
    if (b) pickSample(b.dataset.k!);
  });
  const up = grid.querySelector<HTMLElement>('.tile.up')!;
  sc.extra.push(() => {
    grid.querySelectorAll<HTMLButtonElement>('.tile').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.k === s.image.sample)));
    const img = up.querySelector('img')!;
    if (uploadThumb && img.getAttribute('src') !== uploadThumb) img.src = uploadThumb;
    img.hidden = !uploadThumb;
    up.querySelector('svg')!.toggleAttribute('hidden', !!uploadThumb);
  });
  return grid;
}
const PICTURE_HELP = 'PNG with a transparent background works best: see-through parts get no blocks. For a 360° panorama, use an .hdr or a picture twice as wide as tall. Your picture stays on your computer.';
function uploadRow(): HTMLElement {
  const h = helpPair(PICTURE_HELP, 'a good picture');
  const el = div('upload-row', `<button type="button" class="drop">${ICONS.upload}<span>Choose a picture<small>or drop or paste one anywhere</small></span></button>${h.button}${h.text}`);
  el.querySelector('.drop')!.addEventListener('click', () => $<HTMLInputElement>('file').click());
  return el;
}
function textControls(body: HTMLElement, sc: Scope) {
  add(body, { k: 'text', path: 'image.text', label: 'Text', placeholder: 'Type a word', show: () => s.image.sample === 'text' }, sc);
  const colors = div('color-row');
  body.appendChild(colors);
  add(colors, { k: 'color', path: 'image.textColor', label: 'Letters', show: () => s.image.sample === 'text' }, sc);
  add(colors, { k: 'color', path: 'image.textOutline', label: 'Outline', show: () => s.image.sample === 'text' }, sc);
}
const BG_HELP = 'Transparent: see-through parts of the picture get no blocks. Remove colour: also drop one colour, like a white background. Keep all: every pixel gets a block, the background too.';
function backgroundControls(body: HTMLElement, sc: Scope, show: () => boolean = () => true) {
  add(body, { k: 'seg', path: 'image.bg', label: 'Background', options: [['alpha', 'Transparent'], ['key', 'Remove colour'], ['none', 'Keep all']], help: BG_HELP, show }, sc);
  const keyRow = div('key-row');
  body.appendChild(keyRow);
  add(keyRow, { k: 'color', path: 'image.keyColor', label: 'Colour', show: () => show() && s.image.bg === 'key' }, sc);
  add(keyRow, { k: 'range', path: 'image.keyTolerance', label: 'Tolerance', min: 1, max: 60, step: 1, lo: 0, hi: 100, unit: '%', help: 'How close a colour must be to the one picked to be removed too.', show: () => show() && s.image.bg === 'key' }, sc);
}

const PRESET_ICONS: Record<string, string> = {
  shards: '<path d="M4 22l6-12 5 8zM16 8l8-3 2 9zM20 22l6-5 6 6zM30 9l6 2-3 6z"/>',
  dust: '<rect x="5" y="8" width="3" height="3"/><rect x="13" y="16" width="5" height="5"/><rect x="24" y="6" width="4" height="4"/><rect x="31" y="18" width="3" height="3"/><rect x="20" y="22" width="2" height="2"/><rect x="9" y="22" width="2" height="2"/>',
  layers: '<path d="M6 8h28M6 15h28M6 22h28"/>',
  wave: '<path d="M3 16c5-8 9-8 14 0s9 8 14 0 6-6 6-6"/>',
  relief: '<path d="M3 24l8-10 6 6 7-12 6 8 6-4v12z"/>',
  floor: '<path d="M2 26l9-12h18l9 12z"/><path d="M14 20l6-4 6 4"/>',
  room: '<path d="M8 4v18l-6 6M32 4v18l6 6M8 22h24"/>',
  flat: '<rect x="8" y="6" width="24" height="18"/>',
};
/** The style presets. `cards`: two columns with a line about each (the guide); otherwise four small buttons and one line about the picked one. */
function presetGrid(sc: Scope, cards: boolean): HTMLElement {
  const box = div('preset-box');
  const grid = div(cards ? 'presets cards' : 'presets', PRESETS.map(p => `<button type="button" class="preset" data-k="${p.key}"${cards ? '' : ` title="${esc(p.hint)}"`}><svg viewBox="0 0 40 30" aria-hidden="true">${PRESET_ICONS[p.key]}</svg><span class="preset-txt"><b>${esc(p.label)}</b>${cards ? `<small>${esc(p.hint)}</small>` : ''}</span></button>`).join(''));
  box.appendChild(grid);
  const hint = cards ? null : box.appendChild(Object.assign(document.createElement('p'), { className: 'preset-hint' }));
  grid.addEventListener('click', e => {
    const b = (e.target as HTMLElement).closest<HTMLButtonElement>('.preset');
    const p = PRESETS.find(x => x.key === b?.dataset.k);
    if (p && !b!.disabled) change(() => p.apply(s.layout, s.view));
  });
  sc.extra.push(() => {
    grid.querySelectorAll<HTMLButtonElement>('.preset').forEach(b => {
      b.setAttribute('aria-pressed', String(b.dataset.k === s.layout.mode));
      // a floor only fills the lower half of a 360° picture
      b.disabled = s.image.pano && b.dataset.k === 'floor' && s.layout.mode !== 'floor';
    });
    if (!hint) return;
    const pr = PRESETS.find(x => x.key === s.layout.mode);
    hint.textContent = !s.image.pano ? pr?.hint ?? ''
      : s.layout.mode === 'room' ? 'A closed room all round you: the panorama on its walls, floor and ceiling'
        : s.layout.mode === 'flat' ? 'The panorama on the walls of a big cube around you, all at one distance'
          : s.layout.mode === 'floor' ? 'Only the lower half of a 360° picture reaches the floor: pick another style'
            : pr?.hint ?? '';
  });
  return box;
}

// quick choices of block groups
const COLOUR_CATS = ['concrete', 'wool', 'terracotta'];
const BLOCK_SETS: [string, string][] = [['default', 'Recommended'], ['colour', 'Colour only'], ['all', 'All']];
function blockSetOf(): string {
  const same = (want: (k: string) => boolean) => CATEGORIES.every(c => !!s.blocks.cats[c.key] === want(c.key));
  if (same(k => !!DEFAULT_CATS[k])) return 'default';
  if (same(k => COLOUR_CATS.includes(k))) return 'colour';
  if (same(k => k !== 'creative')) return 'all';
  return 'custom';
}
function blockSetControl(sc: Scope): HTMLElement {
  const h = helpPair('Recommended: survival blocks with even colours. Colour only: concrete, wool and terracotta, the easiest to collect. All: also ores, glazed terracotta and other busy blocks.', 'the block choice');
  const row = div('ctl ctl-seg', `<div class="ctl-head"><span class="ctl-lbl"><span class="lbl">Blocks to use</span>${h.button}</span><span class="ctl-val"></span></div>
    <div class="seg" role="radiogroup" aria-label="Blocks to use">${BLOCK_SETS.map(([k, l]) => `<button type="button" role="radio" data-v="${k}">${esc(l)}</button>`).join('')}</div>${h.text}`);
  row.querySelectorAll<HTMLButtonElement>('[data-v]').forEach(b => b.addEventListener('click', () => change(() => {
    const k = b.dataset.v;
    if (k === 'default') { s.blocks.cats = { ...DEFAULT_CATS }; s.blocks.off = []; }
    else CATEGORIES.forEach(c => (s.blocks.cats[c.key] = k === 'colour' ? COLOUR_CATS.includes(c.key) : c.key !== 'creative'));
  })));
  sc.extra.push(() => {
    const k = blockSetOf();
    row.querySelectorAll<HTMLButtonElement>('[data-v]').forEach(b => b.setAttribute('aria-checked', String(b.dataset.v === k)));
    const n = enabledBlocks(s).length;
    row.querySelector('.ctl-val')!.textContent = k === 'custom' ? `your own mix, ${n} blocks` : `${n} blocks`;
  });
  return row;
}

// the settings both the guide and the editor show
const YAW: Ctl = { k: 'range', path: 'view.yaw', label: 'Facing', min: -180, max: 180, step: 1, wrap: true, fmt: v => `${v}° ${compass(v)}`, help: "The direction you look in, as Minecraft's yaw (F3 shows it as Facing). South and north show the brighter sides of blocks, east and west the darker ones." };
const PITCH: Ctl = { k: 'range', path: 'view.pitch', label: 'Looking', min: -89, max: 89, step: 1, lo: -89, hi: 89, fmt: v => lookWords(v), help: "Up or down, as Minecraft's pitch: negative is up." };
const SIZE: Ctl = { k: 'range', path: 'view.size', label: 'Picture size', min: 0.15, max: 1, step: 0.01, lo: 0.02, hi: 10, scale: 100, fmt: v => `${Math.round(v * 100)}% of the screen`, help: 'How much of the game window the picture fills: of its height, or of its width when the picture is wider than 16:9. Bigger means more blocks.', show: () => !s.image.pano };
const FOV: Ctl = { k: 'range', path: 'view.fov', label: 'Minecraft FOV', min: 30, max: 110, step: 1, int: true, lo: 5, hi: 170, fmt: v => (v === 70 ? '70 (Normal)' : v === 110 ? '110 (Quake Pro)' : String(v)), help: 'Use the same FOV in Minecraft (Options, FOV), and set FOV Effects to 0% so sprinting or flying does not change it.', show: () => !s.image.pano };
const VERSION: Ctl = { k: 'select', path: 'blocks.version', label: 'Minecraft version', options: versionOptions(), help: 'Blocks that are newer than your version are left out, and the files are made for this version. Latest follows the newest release.' };
const SNAP: Ctl = { k: 'toggle', path: 'view.snap', label: 'Round to the nearest block', help: SNAP_HELP, show: () => s.view.at.length > 0 };
const PANO_TOGGLE: Ctl = { k: 'toggle', path: 'image.pano', label: '360° panorama', help: 'For a picture that goes all the way round (equirectangular, twice as wide as tall): the art surrounds the spot and lines up whichever way you look.' };
const PANO_NOTE = '360°: the picture surrounds you and lines up whichever way you look. Facing sets where its middle is.';
const SPOT_HELP = "Where the player stands and looks. From there, and only from there, the blocks line up into the picture. Directions use Minecraft's yaw and pitch.";

function buildEditor(root: HTMLElement) {
  const sc = editorScope;
  const top = div('side-top', `<h2>All settings</h2><button type="button" class="small-btn" data-go="guide">${ICONS.guide}Guided setup</button>`);
  top.querySelector('button')!.addEventListener('click', () => showGuide(0));
  root.appendChild(top);

  // Picture
  {
    const { el, body } = section('Picture', true, 'The picture the blocks show. ' + PICTURE_HELP);
    body.append(pictureTiles(sc), uploadRow());
    textControls(body, sc);
    const hdrNow = () => (s.image.sample === 'upload' && !!uploadHdr) || s.image.sample === 'pano';
    add(body, { ...PANO_TOGGLE, show: () => s.image.sample === 'upload' || s.image.sample === 'pano' }, sc);
    add(body, { k: 'range', path: 'image.exposure', label: 'Exposure', min: -5, max: 5, step: 0.1, lo: -30, hi: 30, fmt: v => (v === 0 ? 'automatic' : `${v > 0 ? '+' : ''}${v} stops`), help: 'An .hdr picture holds more light than a screen shows: this picks how bright it comes out.', show: hdrNow }, sc);
    add(body, { k: 'seg', path: 'image.tonemap', label: 'Bright parts', options: [['filmic', 'Filmic'], ['soft', 'Soft'], ['clip', 'Cut off']], help: 'How light that is brighter than white is brought into range.', show: hdrNow }, sc);
    backgroundControls(body, sc);
    const m = more(body, 'Adjust the picture');
    add(m, { k: 'range', path: 'image.alphaCut', label: 'Edge cut-off', min: 0.05, max: 0.95, step: 0.05, lo: 0.01, hi: 1, scale: 100, fmt: v => `${Math.round(v * 100)}% solid`, help: 'How solid a pixel at the edge must be to get a block.', show: () => s.image.bg !== 'none' }, sc);
    const signed = (v: number) => (v > 0 ? '+' : '') + Math.round(v * 100);
    add(m, { k: 'range', path: 'image.brightness', label: 'Brightness', min: -1, max: 1, step: 0.05, lo: -1, hi: 1, scale: 100, fmt: signed }, sc);
    add(m, { k: 'range', path: 'image.contrast', label: 'Contrast', min: -0.8, max: 1, step: 0.05, lo: -0.95, hi: 3, scale: 100, fmt: signed }, sc);
    add(m, { k: 'range', path: 'image.saturation', label: 'Saturation', min: -1, max: 1.5, step: 0.05, lo: -1, hi: 5, scale: 100, fmt: signed }, sc);
    root.appendChild(el);
  }

  // Direction: where the player stands and looks
  {
    const { el, body } = section('Direction', true, SPOT_HELP);
    body.appendChild(f3Box(sc, true));
    add(body, SNAP, sc);
    const panoNote = Object.assign(document.createElement('p'), { className: 'note', textContent: PANO_NOTE });
    body.appendChild(panoNote);
    sc.extra.push(() => { panoNote.hidden = !s.image.pano; });
    add(body, YAW, sc);
    add(body, PITCH, sc);
    add(body, SIZE, sc);
    add(body, FOV, sc);
    const m = more(body);
    const shift = (v: number) => (v === 0 ? 'centred' : `${Math.round(v * 100)}%`);
    add(m, { k: 'range', path: 'view.offsetX', label: 'Move picture sideways', min: -0.6, max: 0.6, step: 0.01, lo: -10, hi: 10, scale: 100, fmt: shift, help: 'Moves the picture away from the middle of the screen, in screen heights.', show: () => !s.image.pano }, sc);
    add(m, { k: 'range', path: 'view.offsetY', label: 'Move picture up or down', min: -0.5, max: 0.5, step: 0.01, lo: -10, hi: 10, scale: 100, fmt: shift, show: () => !s.image.pano }, sc);
    add(m, { k: 'seg', path: 'view.eye', label: 'Viewer', options: [['stand', 'Standing'], ['sneak', 'Sneaking']], help: 'Sneaking puts your eyes lower (1.27 instead of 1.62 blocks above your feet). Pick the one you will look with.' }, sc);
    root.appendChild(el);
  }

  // Style
  {
    const { el, body } = section('Style', true, 'How the blocks are spread out between the near and the far distance. From the spot every style shows the picture; from anywhere else each looks different.');
    body.appendChild(presetGrid(sc, false));
    const dist = (v: number) => `${v} blocks`;
    add(body, { k: 'range', path: 'layout.near', label: 'Near distance', min: 3, max: 150, step: 1, lo: 2.5, fmt: dist, help: 'The closest blocks. Close blocks look big, so they show less detail.', show: () => mode() !== 'flat' }, sc);
    add(body, { k: 'range', path: 'layout.far', label: 'Far distance', min: 8, max: 250, step: 1, lo: 4, fmt: dist, help: 'The furthest blocks. Further away means more blocks and more detail.' }, sc);
    add(body, { k: 'range', path: 'layout.pieces', label: 'Pieces', min: 2, max: 90, step: 1, int: true, lo: 1, hi: 2000, fmt: v => `${v} across`, help: 'How finely the picture is cut up: pieces across its height.', show: () => ['shards', 'layers'].includes(mode()) }, sc);
    add(body, { k: 'seg', path: 'layout.shape', label: 'Piece shape', options: [['voronoi', 'Shards'], ['grid', 'Squares'], ['color', 'By colour']], show: () => ['shards', 'layers'].includes(mode()) }, sc);
    add(body, { k: 'range', path: 'layout.levels', label: 'Layers', min: 2, max: 12, step: 1, int: true, lo: 2, hi: 500, show: () => mode() === 'layers' }, sc);
    add(body, { k: 'range', path: 'layout.noiseScale', label: 'Waves', min: 0.5, max: 8, step: 0.1, lo: 0.1, hi: 200, fmt: v => v.toFixed(1), help: 'How many waves go across the picture.', show: () => mode() === 'wave' }, sc);
    add(body, { k: 'toggle', path: 'layout.invert', label: 'Dark parts come closer', show: () => mode() === 'relief' }, sc);
    add(body, { k: 'range', path: 'layout.floorY', label: 'Floor level', min: -64, max: -1, step: 1, int: true, hi: -1, scale: -1, fmt: v => `${-v} below your feet`, help: 'Stand high above the floor for a long, stretched painting.', show: () => !sky() }, sc);
    add(body, { k: 'range', path: 'layout.roomDepth', label: 'Back wall', min: 6, max: 120, step: 1, lo: 2, fmt: dist, show: () => mode() === 'room' && !s.image.pano }, sc);
    add(body, { k: 'range', path: 'layout.roomDepth', label: 'Room length', min: 6, max: 120, step: 1, lo: 4, fmt: dist, help: 'Front to back wall, with you in the middle.', show: () => mode() === 'room' && s.image.pano }, sc);
    add(body, { k: 'range', path: 'layout.roomWidth', label: 'Room width', min: 4, max: 120, step: 1, lo: 2, fmt: dist, show: () => mode() === 'room' }, sc);
    add(body, { k: 'range', path: 'layout.ceiling', label: 'Ceiling', min: 3, max: 64, step: 1, int: true, lo: 3, fmt: v => `${v} above your feet`, show: () => mode() === 'room' && s.image.pano }, sc);
    add(body, { k: 'toggle', path: 'layout.alignWalls', label: 'Walls follow the block grid', help: 'Keeps the walls straight along Minecraft\'s grid instead of square to your view.', show: () => mode() === 'room' }, sc);
    const m = more(body);
    add(m, { k: 'range', path: 'layout.bias', label: 'Depth spread', min: -1, max: 1, step: 0.05, lo: -1, hi: 1, scale: 100, fmt: v => (v < -0.1 ? 'mostly near' : v > 0.1 ? 'mostly far' : 'even'), help: 'Whether more blocks end up near you or far away.', show: () => ['shards', 'dust', 'layers'].includes(mode()) }, sc);
    add(m, { k: 'range', path: 'layout.tilt', label: 'Tilt pieces', min: 0, max: 1, step: 0.05, lo: 0, hi: 1, scale: 65, fmt: v => `${Math.round(v * 65)}° at most`, show: () => mode() === 'shards' }, sc);
    add(m, { k: 'range', path: 'layout.detail', label: 'Protect detail', min: 0, max: 1, step: 0.05, lo: 0, hi: 1, scale: 100, fmt: v => `${Math.round(v * 100)}%`, help: 'Keeps busy parts of the picture far away, where blocks are small. Only flat colour areas come close.', show: () => ['shards', 'dust', 'layers', 'wave'].includes(mode()) }, sc);
    add(m, { k: 'range', path: 'layout.extrude', label: 'Thickness', min: 0, max: 30, step: 1, int: true, lo: 0, hi: 256, fmt: v => (v ? `${v} blocks behind` : 'off'), help: 'Stretches every block back along the line of sight: spikes that point at the viewer.' }, sc);
    const seedRow = div('seed-row');
    m.appendChild(seedRow);
    const seedless = () => ['relief', 'flat', 'floor', 'room'].includes(mode());
    add(seedRow, { k: 'range', path: 'layout.seed', label: 'Variation', min: 1, max: 999, step: 1, int: true, lo: 1, hi: 999999, help: 'Another number shuffles where the blocks go, with the same settings.', show: () => !seedless() }, sc);
    const dice = document.createElement('button');
    dice.type = 'button';
    dice.className = 'icon-btn';
    dice.title = 'Shuffle';
    dice.setAttribute('aria-label', 'Shuffle the variation');
    dice.innerHTML = '<svg viewBox="0 0 20 20"><rect x="3" y="3" width="14" height="14" rx="3"/><circle cx="7" cy="7" r="1" fill="currentColor"/><circle cx="13" cy="13" r="1" fill="currentColor"/><circle cx="10" cy="10" r="1" fill="currentColor"/></svg>';
    dice.addEventListener('click', () => change(() => { s.layout.seed = 1 + Math.floor(Math.random() * 999); }));
    seedRow.appendChild(dice);
    sc.extra.push(() => { dice.hidden = seedless(); });
    root.appendChild(el);
  }

  // Blocks
  {
    const { el, body } = section('Blocks', true, 'Which blocks the picture may be made of. Each spot of the picture gets the block whose colour matches best.');
    add(body, VERSION, sc);
    body.appendChild(blockSetControl(sc));
    const th = helpPair('Pick your Minecraft .jar (in .minecraft/versions/<version>) or a resource pack .zip: the preview then shows real textures, and colours are matched to them. The file stays on your computer.', 'real textures');
    const tex = div('tex-row', `<div class="row-btns"><button type="button" class="small-btn" id="tex-load">Show real textures…</button><button type="button" class="small-btn" id="tex-clear" hidden>Plain colours</button>${th.button}</div>${th.text}<p class="texinfo" id="tex-info" hidden></p>`);
    body.appendChild(tex);
    tex.querySelector('#tex-load')!.addEventListener('click', () => $<HTMLInputElement>('texfile').click());
    tex.querySelector('#tex-clear')!.addEventListener('click', () => { texPack = null; viewer.setTextures(null); updateTexInfo(); schedule(true); });
    const m = more(body, 'Pick block groups and single blocks');
    const cats = div('cats');
    m.appendChild(cats);
    const renderCats = () => {
      cats.innerHTML = CATEGORIES.map(c => {
        const n = BLOCKS.filter(b => b.cat === c.key && availableIn(b, s.blocks.version)).length;
        return n ? `<button type="button" class="chip" data-k="${c.key}" aria-pressed="${!!s.blocks.cats[c.key]}">${esc(c.label)}<small>${n}</small></button>` : '';
      }).join('');
    };
    cats.addEventListener('click', e => {
      const k = (e.target as HTMLElement).closest<HTMLButtonElement>('.chip')?.dataset.k;
      if (k) change(() => { s.blocks.cats[k] = !s.blocks.cats[k]; });
    });
    const sub2 = Object.assign(document.createElement('p'), { className: 'sub' });
    m.appendChild(sub2);
    const gridEl = div('blockgrid');
    gridEl.setAttribute('aria-label', 'Blocks: click to switch one off or on');
    m.appendChild(gridEl);
    const renderGrid = () => {
      const list = BLOCKS.filter(b => s.blocks.cats[b.cat] && availableIn(b, s.blocks.version));
      const off = new Set(s.blocks.off);
      sub2.textContent = `${list.filter(b => !off.has(b.id)).length} blocks in use. Click one to leave it out.`;
      gridEl.innerHTML = list.map(b => `<button type="button" data-id="${b.id}" title="${esc(b.name)}" aria-label="${esc(b.name)}" aria-pressed="${!off.has(b.id)}" style="background:${swatch(b)}"></button>`).join('');
      if (result) markUsedBlocks(result);
    };
    gridEl.addEventListener('click', e => {
      const id = (e.target as HTMLElement).closest<HTMLButtonElement>('button')?.dataset.id;
      if (!id) return;
      change(() => { s.blocks.off = s.blocks.off.includes(id) ? s.blocks.off.filter(x => x !== id) : [...s.blocks.off, id]; });
    });
    sc.extra.push(renderCats, renderGrid);
    add(m, { k: 'toggle', path: 'blocks.shading', label: "Match Minecraft's shading", help: 'Minecraft draws the sides of blocks darker than their tops. Colours are matched for that. Turn it off if you play with shaders.' }, sc);
    add(m, { k: 'range', path: 'blocks.calm', label: 'Prefer calm textures', min: 0, max: 1, step: 0.05, lo: 0, hi: 1, scale: 100, fmt: v => `${Math.round(v * 100)}%`, help: 'Favours smooth blocks such as concrete over speckled ores and logs.' }, sc);
    root.appendChild(el);
  }

  // Clean-up
  {
    const { el, body } = section('Clean-up and quality', false, 'Finishing touches. The defaults are fine for most pictures.');
    add(body, { k: 'range', path: 'cleanup.trim', label: 'Trim the outline', min: 0, max: 1, step: 0.05, lo: 0, hi: 1, scale: 100, fmt: v => (v ? `${Math.round(v * 100)}%` : 'off'), help: 'Removes blocks that mostly stick out past the picture\'s edge, and fills the gap further back.' }, sc);
    add(body, { k: 'toggle', path: 'cleanup.ground', label: 'Stop at the ground', help: 'Off: the art goes wherever the sight lines go, also below your feet. On: nothing goes under the ground; where you look down at it, the picture is laid into it.', show: sky }, sc);
    add(body, { k: 'range', path: 'cleanup.groundY', label: 'Ground', min: -64, max: 0, step: 1, int: true, hi: 0, scale: -1, fmt: v => (v === 0 ? 'at your feet' : `${-v} below your feet`), help: 'Standing on a tower or a pole? Set how far down the ground is.', show: () => sky() && s.cleanup.ground }, sc);
    add(body, { k: 'select', path: 'cleanup.platform', label: 'Mark the spot with', options: PLATFORMS.map(([id, l]) => [id, id ? `${l} under your feet` : l]), help: 'A block under your feet on the viewing spot, so you can find it again.' }, sc);
    add(body, { k: 'toggle', path: 'cleanup.keepHidden', label: 'Keep hidden blocks', help: 'Blocks that are covered from the spot are normally left out. Keeping them makes it look fuller from the side.' }, sc);
    add(body, { k: 'seg', path: 'quality', label: 'Precision', options: [['draft', 'Fast'], ['normal', 'Normal'], ['high', 'Fine']], help: 'Fine checks more sight lines: a little better, and slower to build.' }, sc);
    root.appendChild(el);
  }

  const f = document.createElement('footer');
  f.className = 'side-foot';
  f.innerHTML = `<p>Made by <a href="${SITE.authorUrl}" target="_blank" rel="noopener">${SITE.author}</a></p>
    <p class="disclaimer">NOT AN OFFICIAL MINECRAFT PRODUCT. NOT APPROVED BY OR ASSOCIATED WITH MOJANG OR MICROSOFT.</p>`;
  root.appendChild(f);
}
const PLATFORMS: [string, string][] = [['gold_block', 'Gold block'], ['sea_lantern', 'Sea lantern'], ['polished_andesite', 'Polished andesite'], ['glass', 'Glass'], ['barrier', 'Barrier (invisible)'], ['', 'Nothing']];

// ---------- guided setup ----------
// New visitors get the settings a few at a time; the editor has all of them. Skipping is always one click away.
const UI_STORE = 'perspective-art.ui.v1';
const uiPref: { guide: number | 'done' } = { guide: 0 };
{
  const u = parseStored(store.get(UI_STORE)) as Partial<typeof uiPref> | null;
  if (u && (u.guide === 'done' || (typeof u.guide === 'number' && u.guide >= 0))) uiPref.guide = u.guide;
}
const saveUiPref = () => store.set(UI_STORE, JSON.stringify(uiPref));
interface Step { label: string; title: string; lead: string; build(body: HTMLElement, sc: Scope): void }
const STEPS: Step[] = [
  {
    label: 'Picture', title: 'Pick a picture', lead: 'The blocks will show this picture. Start with a sample, or use your own.',
    build(body, sc) {
      body.append(pictureTiles(sc), uploadRow());
      textControls(body, sc);
      add(body, { ...PANO_TOGGLE, show: () => s.image.sample === 'upload' }, sc);
      backgroundControls(body, sc, () => s.image.sample === 'upload' && !s.image.pano);
    },
  },
  {
    label: 'Direction', title: 'Which way will you look?', lead: 'The picture only lines up from one place, looking one way. The easiest way is to copy both from Minecraft:',
    build(body, sc) {
      body.appendChild(div('', `<ol class="howto">
        <li>In Minecraft, stand where people should look from, and face where the art should go.</li>
        <li>Press <kbd>F3</kbd> + <kbd>C</kbd>. That copies where you are and where you look.</li>
        <li>Click the box below and press <kbd>Ctrl</kbd> + <kbd>V</kbd>.</li></ol>`).firstElementChild!);
      body.appendChild(f3Box(sc, false));
      add(body, SNAP, sc);
      const panoNote = Object.assign(document.createElement('p'), { className: 'note', textContent: PANO_NOTE });
      body.appendChild(panoNote);
      sc.extra.push(() => { panoNote.hidden = !s.image.pano; });
      const m = more(body, 'No Minecraft at hand? Set it by hand');
      m.appendChild(Object.assign(document.createElement('p'), { className: 'note', textContent: 'Or skip this step: then you build it wherever you stand, and the datapack turns you to face it.' }));
      add(m, YAW, sc);
      add(m, PITCH, sc);
    },
  },
  {
    label: 'Style', title: 'Choose a style', lead: 'From the spot every style shows your picture. They differ in how it looks from everywhere else: watch the preview.',
    build(body, sc) {
      body.appendChild(presetGrid(sc, true));
      add(body, SIZE, sc);
    },
  },
  {
    label: 'Game', title: 'Match your game', lead: 'So every block exists in your version, and the picture fits your screen.',
    build(body, sc) {
      add(body, VERSION, sc);
      add(body, FOV, sc);
      body.appendChild(blockSetControl(sc));
    },
  },
];
let guideStep = 0;
function showGuide(step: number) {
  guideStep = Math.max(0, Math.min(STEPS.length, step));
  const done = guideStep === STEPS.length;
  uiPref.guide = done ? 'done' : guideStep; // reaching the end counts as done: the next visit opens the editor
  saveUiPref();
  $('editor').hidden = true;
  const g = $('guide');
  g.hidden = false;
  guideScope = { rendered: [], extra: [] };
  const next = done ? '' : `<button type="button" class="primary" data-go="next">${guideStep === STEPS.length - 1 ? 'Finish' : `Next: ${STEPS[guideStep + 1].label}`}${ICONS.next}</button>`;
  g.innerHTML = `<div class="guide-top">
      <div class="guide-row"><span class="guide-count">${done ? 'All set' : `Step ${guideStep + 1} of ${STEPS.length}`}</span><button type="button" class="link-btn" data-go="editor">Skip to the editor${ICONS.next}</button></div>
      <ol class="steps" aria-label="Steps">${STEPS.map((st, i) => `<li><button type="button" data-step="${i}" class="${i < guideStep ? 'past' : ''}"${i === guideStep ? ' aria-current="step"' : ''}><span class="bar"></span>${esc(st.label)}</button></li>`).join('')}</ol>
    </div>
    <div class="guide-body"></div>
    <div class="guide-foot">${guideStep > 0 ? '<button type="button" class="ghost-btn" data-go="back">Back</button>' : '<span></span>'}${next}</div>`;
  const body = g.querySelector<HTMLElement>('.guide-body')!;
  if (done) buildFinish(body);
  else {
    const st = STEPS[guideStep];
    body.innerHTML = `<header class="guide-head"><h2 class="guide-title">${esc(st.title)}</h2><p class="guide-lead">${esc(st.lead)}</p></header>`;
    st.build(body, guideScope);
  }
  refreshAll();
  toTopOfSide();
}
function showEditor() {
  uiPref.guide = 'done';
  saveUiPref();
  const g = $('guide');
  g.hidden = true;
  g.innerHTML = '';
  guideScope = { rendered: [], extra: [] };
  $('editor').hidden = false;
  refreshAll();
  toTopOfSide();
}
/** After a step change: the top of the column in view. */
function toTopOfSide() {
  const side = $('side');
  if (!narrow.matches) { side.scrollTop = 0; return; }
  // phones: the page scrolls, under the header and the preview that stay on top
  const y = side.getBoundingClientRect().top + window.scrollY - $('stage').offsetHeight - 56;
  if (window.scrollY > y) window.scrollTo({ top: y });
}
function buildFinish(body: HTMLElement) {
  body.classList.add('done');
  body.innerHTML = `<div class="done-mark">${ICONS.check}</div>
    <h2 class="guide-title">Your art is ready</h2>
    <p class="guide-lead" id="done-sum"></p>
    <div class="done-try"><button type="button" class="pill" data-a="spot">Look from the spot</button><button type="button" class="pill" data-a="reveal">${ICONS.play}Play the reveal</button></div>
    <button type="button" class="primary big" data-a="export">Export to Minecraft</button>
    <button type="button" class="ghost-btn big" data-a="editor">Fine-tune in the editor</button>
    <p class="note">The editor has every setting, with a ? next to each one that explains it.</p>`;
  body.addEventListener('click', e => {
    const a = (e.target as HTMLElement).closest<HTMLButtonElement>('[data-a]')?.dataset.a;
    if (a === 'spot') viewer.setMode('spot');
    else if (a === 'reveal') viewer.reveal();
    else if (a === 'export') openExport();
    else if (a === 'editor') showEditor();
  });
  updateDoneSummary();
}
function updateDoneSummary() {
  const el = document.getElementById('done-sum');
  if (!el) return;
  if (!result?.count) { el.textContent = 'Building…'; return; }
  const size = result.max.map((v, i) => v - result!.min[i] + 1).join(' × ');
  el.textContent = `${result.count.toLocaleString()} blocks, ${size} large. Look at it from the spot: there the blocks line up into your picture.`;
}
$('guide').addEventListener('click', e => {
  const b = (e.target as HTMLElement).closest<HTMLButtonElement>('[data-go],[data-step]');
  if (!b) return;
  if (b.dataset.step) showGuide(+b.dataset.step);
  else if (b.dataset.go === 'next') showGuide(guideStep + 1);
  else if (b.dataset.go === 'back') showGuide(guideStep - 1);
  else if (b.dataset.go === 'editor') showEditor();
});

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
  info.hidden = !texPack;
  if (texPack) info.textContent = `Showing ${texPack.layer.size} textures from ${texPack.name}. Colours are matched to them.`;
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

// the format picked in the export window, remembered
const EXPORT_STORE = 'perspective-art.export.v1';
type Fmt = 'datapack' | 'schem' | 'litematic' | 'nbt' | 'mcfunction';
const FORMATS: { k: Fmt; name: string; tag: string }[] = [
  { k: 'datapack', name: 'Datapack', tag: 'No mods needed' },
  { k: 'schem', name: 'WorldEdit', tag: '.schem file' },
  { k: 'litematic', name: 'Litematica', tag: 'Build it by hand' },
  { k: 'nbt', name: 'Structure', tag: 'Vanilla .nbt file' },
  { k: 'mcfunction', name: 'Commands', tag: '.mcfunction file' },
];
let fmt: Fmt = 'datapack';
{
  const f = parseStored(store.get(EXPORT_STORE)) as { fmt?: string } | null;
  if (f && FORMATS.some(x => x.k === f.fmt)) fmt = f.fmt as Fmt;
}
let exOptsOpen = false;
const fileName = (f: Fmt, name: string, parts = 1) => (f === 'datapack' || parts > 1 ? `${name}-${f}.zip` : `${name}.${f}`);
/** How .schem / .litematic would cut this build into files; worked out once per result and platform block. */
let planMemo: { r: unknown; platform: string; plan: ReturnType<typeof densePlan> } | null = null;
function densePlanNow(platform: string) {
  if (!planMemo || planMemo.r !== result || planMemo.platform !== platform) planMemo = { r: result, platform, plan: densePlan(buildData(), platform) };
  return planMemo.plan;
}

/** What you see from the spot, on the sky: the picture of the in-game view. */
function viewCanvas(): HTMLCanvasElement {
  const r = result!;
  const c = document.createElement('canvas');
  c.width = r.rw; c.height = r.rh;
  const g = c.getContext('2d')!;
  const gr = g.createLinearGradient(0, 0, 0, c.height);
  gr.addColorStop(0, cssColor('--sky-top')); gr.addColorStop(1, cssColor('--sky-bot'));
  g.fillStyle = gr; g.fillRect(0, 0, c.width, c.height);
  const tmp = document.createElement('canvas');
  tmp.width = c.width; tmp.height = c.height;
  tmp.getContext('2d')!.putImageData(new ImageData(new Uint8ClampedArray(r.render), r.rw, r.rh), 0, 0);
  g.drawImage(tmp, 0, 0);
  return c;
}
let viewThumbOf: GenResult | null = null;
let viewThumbUrl = '';
function viewThumb() {
  if (viewThumbOf !== result) { viewThumbOf = result; viewThumbUrl = viewCanvas().toDataURL('image/jpeg', 0.85); }
  return viewThumbUrl;
}

function renderExport() {
  const body = $('export-body');
  if (!result || !result.count) {
    body.innerHTML = '<p class="ex-empty">Nothing to export yet: the build is empty.</p>';
    return;
  }
  const scroll = body.scrollTop;
  const o = exportOpts();
  const v = o.version;
  const off = placeOffset(buildData(), o.platform);
  const tp = '/' + tpLine(o)!;
  const size = result.max.map((x, i) => x - result!.min[i] + 1).join(' × ');
  const stDir = singularFolders(v) ? 'structure' : 'structures';
  const toFolder = (!!local || canPickDir()) && folder.on;
  const verb = toFolder ? 'Save' : 'Download';
  const dp = fmt === 'datapack';
  const moves = dp || fmt === 'mcfunction';
  const animated = dp && anim.on && animSupported(v) && hasPlaceTemplate(v);
  const then = afterBuild(tpOpts);
  const blk = pastedBlock(s.view), spot = spotInWorld();
  const tpBack = spot ? `/tp @s ${xyz(spot)} ${o.yaw} ${o.pitch}` : tp;
  // Minecraft limits: the world is y -64..319, and you see at most 32 chunks (12 by default)
  const lo = -64 - result.min[1], hi = 319 - result.max[1];
  const tall = result.max[1] - result.min[1] + 1;
  const reach = Math.ceil(Math.max(...[0, 2].flatMap(a => [Math.abs(result!.min[a]), Math.abs(result!.max[a]) + 1])) / 16);
  // .schem and .litematic store their whole box, air too: a big one comes in parts
  const plan = fmt === 'schem' || fmt === 'litematic' ? densePlanNow(o.platform) : null;
  const parts = plan?.parts ?? 1;
  const tooMany = parts > MAX_PARTS;
  const file = fileName(fmt, o.name, parts);
  const partList = `<b>${esc(o.name)}-1</b> to <b>${esc(o.name)}-${parts}</b>`;
  const partsHelp = plan ? helpPair(`A .${fmt} file stores every block of its box, air too, and ${fmt === 'schem' ? 'WorldEdit' : 'Litematica'} loads all of it into memory. This box is ${plan.box.join(' × ')}: ${Math.round(plan.cells / 1e6).toLocaleString()} million blocks, more than one file holds. So it is cut into parts of at most ${PART_CELLS / 1e6} million, each with a tight box around its own blocks (${Math.round(plan.partCells / 1e6).toLocaleString()} million together). The datapack stores only the blocks, so it is quicker for a build this big.`, 'parts') : null;
  const pano = s.image.pano;

  // 3: what to do in Minecraft, for the picked format
  const stand = blk ? `Stand in block <b>${blk.join(' ')}</b>, where you pressed F3+C` : 'Stand in the block you want to look from';
  const look = pano
    ? 'Press <b>F1</b> to hide the hand and look around.'
    : `In Options, set <b>FOV ${o.fov}</b> and FOV Effects to 0%. Press <b>F1</b> to hide the hand${s.view.eye === 'sneak' ? ' and sneak' : ''}, and look.`;
  const goSpot = `Step onto the spot, facing the art:${cmd(tpBack)}`;
  const steps: string[] = [];
  const againLabel = spot ? 'Back to the spot later, from anywhere in that world:' : 'Back to the middle of your block, facing the art:';
  let after = `${againLabel}${cmd(tpBack)}`;
  if (dp) {
    const folderHelp = helpPair('In Minecraft: Singleplayer, pick the world, Edit, Open World Folder. The datapacks folder is in there.', 'the datapacks folder');
    steps.push(`Put <b>${esc(file)}</b> in your world's <b>datapacks</b> folder ${folderHelp.button} and run <code>/reload</code>.${folderHelp.text}`);
    steps.push(`${stand}, in creative or spectator, and run:${cmd(`/function perspective:${o.name}`)}<span class="step-note">It builds the art${animated ? ' with the animation' : ''}${then ? `, ${then}` : ''}.</span>`);
    if (!tpOpts.move || !tpOpts.turn) steps.push(goSpot);
    if (hasPlaceTemplate(v)) after = `Undo it from the same spot with <code>/function perspective:${esc(o.name)}_clear</code>. ` + after;
  } else if (fmt === 'schem' && parts > 1) {
    steps.push(`${toFolder ? 'Put' : `Unzip <b>${esc(file)}</b> and put`} the ${parts} files ${partList} in <b>config/worldedit/schematics</b> (mod) or <b>plugins/WorldEdit/schematics</b> (server).`);
    steps.push(`${stand}. Paste every part without moving in between, starting with:${cmd(`//schem load ${o.name}-1`)}${cmd('//paste -a')}<span class="step-note">Then the same for part 2 up to ${parts}: press <kbd>↑</kbd> in chat to bring a command back and change the number. <code>-a</code> skips air, so the terrain around it stays.</span>`);
    steps.push(goSpot);
  } else if (fmt === 'litematic' && parts > 1) {
    steps.push(`${toFolder ? 'Put' : `Unzip <b>${esc(file)}</b> and put`} the ${parts} files ${partList} in <b>.minecraft/schematics</b>.`);
    steps.push(`${stand}, open Litematica with <kbd>M</kbd>, click <b>Load Schematics</b>, pick part 1 and click <b>Load Schematic</b>. Load the other parts the same way, without moving in between: each is placed lined up with your feet.`);
    steps.push('Build it block by block with the material list and Easy Place, or paste it in creative.');
    steps.push(goSpot);
  } else if (fmt === 'schem') {
    steps.push(`Put <b>${esc(file)}</b> in <b>config/worldedit/schematics</b> (mod) or <b>plugins/WorldEdit/schematics</b> (server).`);
    steps.push(`${stand} and run:${cmd(`//schem load ${o.name}`)}${cmd('//paste -a')}<span class="step-note"><code>-a</code> skips air, so the terrain around it stays.</span>`);
    steps.push(goSpot);
  } else if (fmt === 'litematic') {
    steps.push(`Put <b>${esc(file)}</b> in <b>.minecraft/schematics</b>.`);
    steps.push(`${stand}, open Litematica with <kbd>M</kbd>, click <b>Load Schematics</b>, pick it and click <b>Load Schematic</b>. It is placed lined up with your feet.`);
    steps.push('Build it block by block with the material list and Easy Place, or paste it in creative.');
    steps.push(goSpot);
  } else if (fmt === 'nbt') {
    steps.push(`Put <b>${esc(file)}</b> in <b>&lt;world&gt;/generated/minecraft/${stDir}/</b>.`);
    steps.push(`${stand} and run:${cmd(`/execute align xyz run place template minecraft:${o.name} ${relCoords(off)}`)}${reach > 8 ? `<span class="step-note">Every chunk under it must be loaded: it reaches ${reach} chunks away.</span>` : ''}`);
    steps.push(goSpot);
  } else {
    steps.push(`Put <b>${esc(file)}</b> in the <b>${singularFolders(v) ? 'function' : 'functions'}</b> folder of a datapack of your own. Every line is a <code>setblock</code> or <code>fill</code> relative to the block you run it from.`);
    steps.push(`${stand} and run it with <code>/function</code>.${then ? `<span class="step-note">At the end it ${then.replace(/^then /, '')}.</span>` : ''}${reach > 8 ? `<span class="step-note">Every chunk under it must be loaded: it reaches ${reach} chunks away.</span>` : ''}`);
    if (!tpOpts.move || !tpOpts.turn) steps.push(goSpot);
  }
  steps.push(look);
  if (steps.some(x => x.includes(esc(tpBack)))) after = after.slice(0, after.indexOf(againLabel)).trim();

  // good to know: only what applies to this build
  const notes: string[] = [];
  if (blk && !s.view.snap) notes.push(`It lines up from exactly ${xyz(pastedFeet(s.view)!)}, not from the middle of the block. The /tp takes you there.`);
  if (result.ground < 0 && result.ground > -1e8) notes.push(`<b>Stand ${-result.ground} block${result.ground === -1 ? '' : 's'} above flat ground</b> (on a pillar, or flying) when you place it: the art expects the ground that far below your feet${sky() ? '' : ' and lays its floor into it'}. You can change it in the editor, under ${sky() ? 'Clean-up, Ground' : 'Style, Floor level'}.`);
  if (result.ground < -1e8 && result.min[1] < -1) notes.push(`The art reaches <b>${-result.min[1]} blocks below your feet</b>. Place it where that space is open (high up, at a cliff, over a valley or the sea), or the terrain hides that part.`);
  if (hi < lo) notes.push(`<b>Too tall for a world:</b> the art is ${tall} blocks tall and a world is 384 (y −64 to 319), so part of it is cut off. Use a shorter far distance, a smaller picture or look more level.`);
  else notes.push(`It fits in the world when you stand between <b>y ${lo}</b> and <b>y ${hi}</b>.`);
  if (reach > 12) notes.push(`It reaches <b>${reach} chunks</b> away${reach > 32 ? ', more than the 32 chunks Minecraft can show: the far part stays invisible (a mod like Distant Horizons may show it)' : `: set Render Distance to at least ${reach} to see all of it`}.${dp ? ' The datapack loads those chunks itself while it builds.' : ''}`);
  if (pano && o.platform && o.platform !== 'barrier') notes.push('360°: looking straight down, you see the block under your feet. Mark the spot with a barrier (invisible) under Options to keep the bottom of the panorama clear.');
  if (result.count > 60000) notes.push(`This is a big build (${result.count.toLocaleString()} blocks). It works, but placing it takes a while.`);

  const platLabel = PLATFORMS.find(p => p[0] === o.platform)?.[1] ?? 'Nothing';
  const optSum = [
    o.platform ? `${platLabel.replace(/ \(invisible\)/, '')} under the spot` : 'Spot not marked',
    moves ? (tpOpts.move && tpOpts.turn ? 'takes you to the spot' : tpOpts.move ? 'moves you to the spot' : tpOpts.turn ? 'turns you to the art' : 'leaves you where you are') : '',
    dp && animSupported(v) ? (anim.on ? 'animated' : 'not animated') : '',
  ].filter(Boolean).join(' · ');
  const platHelp = helpPair('A block under your feet on the viewing spot, so you can find the spot again. A barrier is invisible.', 'marking the spot');

  body.innerHTML = `
    <div class="ex-sum">
      <img class="ex-view" src="${viewThumb()}" alt="The art seen from the spot">
      <div class="ex-sum-txt">
        <b>${result.count.toLocaleString()} blocks</b>
        <span>${size} blocks large</span>
        <label class="ex-ver">For Minecraft <select id="ex-ver">${versionOptions().map(([id, l]) => `<option value="${id}"${id === s.blocks.version ? ' selected' : ''}>${esc(l)}</option>`).join('')}</select></label>
      </div>
    </div>
    <section class="ex-step">
      <h3><span class="num">1</span>How do you want to build it?</h3>
      <div class="fmt-pick" role="radiogroup" aria-label="Format">${FORMATS.map(f => `<button type="button" role="radio" class="fmt-opt" data-f="${f.k}" aria-checked="${f.k === fmt}"><b>${f.name}</b><small>${f.tag}</small>${f.k === 'datapack' ? '<span class="tag">Easiest</span>' : ''}</button>`).join('')}</div>
      <p class="fmt-about">${formatAbout(fmt, v)}</p>
    </section>
    <section class="ex-step">
      <h3><span class="num">2</span>Save it</h3>
      <div class="ex-row">
        <label class="ex-name">File name<input type="text" id="ex-name" value="${esc(o.name)}" maxlength="40" spellcheck="false"></label>
        ${saveRowHtml()}
      </div>
      <div class="ex-opts">
        <button type="button" class="more-btn" id="ex-opts-btn" aria-expanded="${exOptsOpen}" aria-controls="ex-opts-body"><span>Options</span><small>${esc(optSum)}</small><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 6l4 4 4-4"/></svg></button>
        <div class="ex-opts-body" id="ex-opts-body"${exOptsOpen ? '' : ' hidden'}>
          <div class="ctl ctl-select"><div class="ctl-head"><span class="ctl-lbl"><label for="ex-plat">Mark the spot with</label>${platHelp.button}</span></div>
            <select id="ex-plat">${PLATFORMS.map(([id, l]) => `<option value="${id}"${id === o.platform ? ' selected' : ''}>${l}</option>`).join('')}</select>${platHelp.text}</div>
          ${moves ? '<div class="ex-tp" id="ex-tp"></div>' : ''}
          ${dp ? '<div class="ex-anim" id="ex-anim"></div>' : ''}
        </div>
      </div>
      ${tooMany ? `<p class="ex-warn">Too big for this format, even in parts: it would take ${parts} files. Use the datapack, or a shorter far distance. ${partsHelp!.button}</p>${partsHelp!.text}`
        : parts > 1 ? `<p class="note ex-parts">Too big for one file, so it comes in <b>${parts} parts</b> that line up from the same spot.${toFolder ? '' : ' They are zipped together.'} ${partsHelp!.button}</p>${partsHelp!.text}` : ''}
      <button type="button" class="primary ex-go" data-x="${fmt}"${tooMany ? ' disabled' : ''}>${verb} ${toFolder && parts > 1 ? `${parts} parts` : esc(file)}</button>
    </section>
    <section class="ex-step">
      <h3><span class="num">3</span>Build it in Minecraft</h3>
      <ol class="howto">${steps.map(x => `<li>${x}</li>`).join('')}</ol>
      ${after ? `<div class="ex-small">${after}</div>` : ''}
    </section>
    ${notes.length ? `<section class="ex-notes"><h3>Good to know</h3><ul>${notes.map(n => `<li>${n}</li>`).join('')}</ul></section>` : ''}
    <div class="ex-foot"><span>Also:</span><button type="button" class="small-btn" data-x="materials">Material list (.csv)</button><button type="button" class="small-btn" data-x="png">Picture of the view (.png)</button></div>
    <p class="disclaimer">Not an official Minecraft product. Not approved by or associated with Mojang or Microsoft.</p>`;
  body.querySelectorAll<HTMLButtonElement>('[data-f]').forEach(b => b.addEventListener('click', () => {
    fmt = b.dataset.f as Fmt;
    store.set(EXPORT_STORE, JSON.stringify({ fmt }));
    renderExport();
  }));
  const nameInp = body.querySelector<HTMLInputElement>('#ex-name')!;
  nameInp.addEventListener('change', () => { exportNameValue = nameInp.value; renderExport(); });
  body.querySelector<HTMLSelectElement>('#ex-ver')!.addEventListener('change', e => change(() => { s.blocks.version = (e.target as HTMLSelectElement).value; }));
  body.querySelector<HTMLSelectElement>('#ex-plat')!.addEventListener('change', e => change(() => { s.cleanup.platform = (e.target as HTMLSelectElement).value; }));
  const optBtn = body.querySelector<HTMLButtonElement>('#ex-opts-btn')!;
  optBtn.addEventListener('click', () => {
    exOptsOpen = !exOptsOpen;
    optBtn.setAttribute('aria-expanded', String(exOptsOpen));
    $('ex-opts-body').hidden = !exOptsOpen;
  });
  if (local) wireSaveRow(body); else wireDirRow(body);
  const tpBox = body.querySelector<HTMLElement>('#ex-tp');
  if (tpBox) renderTpPanel(tpBox, o);
  const animBox = body.querySelector<HTMLElement>('#ex-anim');
  if (animBox) renderAnimPanel(animBox, v);
  body.scrollTop = scroll;
}
function formatAbout(f: Fmt, v: ReturnType<typeof versionById>) {
  if (f === 'datapack') return `Works in plain Minecraft, no mods: one command builds it${hasPlaceTemplate(v) ? '' : ' (with setblock commands in 1.16 to 1.18)'}${animSupported(v) && hasPlaceTemplate(v) ? ', and it can animate the blocks into place' : ''}.`;
  if (f === 'schem') return 'For WorldEdit 7.2 or newer, or FastAsyncWorldEdit, as a mod or on a server.';
  if (f === 'litematic') return 'For the Litematica mod: it shows a see-through copy of the build, so you can place the blocks yourself in survival, or paste it in creative.';
  if (f === 'nbt') return 'A vanilla structure file, placed with /place template. For your own datapacks and tools.';
  return 'Plain setblock and fill commands, to use in your own datapack or command setup.';
}
/** "Save to: Downloads / A folder", with the folder when one is used. */
function saveRowHtml() {
  const seg = `<div class="seg" role="radiogroup" aria-label="Save to">
      <button type="button" role="radio" data-save="off" aria-checked="${!folder.on}">Downloads</button>
      <button type="button" role="radio" data-save="on" aria-checked="${folder.on}">A folder</button>
    </div>`;
  if (local) {
    return `<div class="ex-save"><span class="lbl">Save to</span>${seg}</div>
      <div class="ex-folder"${folder.on ? '' : ' hidden'}>
        <input type="text" id="ex-dir" value="${esc(folder.dir)}" placeholder="${local.canPick ? 'Choose a folder, or paste its path' : 'Paste the folder path'}" spellcheck="false" autocomplete="off" aria-label="Folder">
        ${local.canPick ? '<button type="button" class="ghost-btn" id="ex-pick">Choose…</button>' : ''}
        <p class="note" id="ex-dir-hint">${esc(folderHint())}</p>
      </div>`;
  }
  if (!canPickDir()) return '<p class="note ex-save-note">The file goes to your downloads. Chrome and Edge on a computer can also save straight into a folder.</p>';
  const h = helpPair('Chrome and Edge can\'t open folders inside AppData, where Minecraft keeps .minecraft by default. For a world there, use Downloads, or run the app on your computer with run.bat, which can save anywhere.', 'saving into a folder');
  return `<div class="ex-save"><span class="lbl">Save to</span>${seg}</div>
    <div class="ex-folder"${folder.on ? '' : ' hidden'}>
      <input type="text" id="ex-dir-name" value="${esc(dirName())}" placeholder="No folder chosen yet" readonly aria-label="Folder">
      <button type="button" class="ghost-btn" id="ex-pick-dir">${dirName() ? 'Change…' : 'Choose folder…'}</button>${h.button}
      <p class="note" id="ex-dir-hint">${esc(dirHint())}</p>${h.text}
    </div>`;
}

// ---------- export: what happens to you after building ----------
function renderTpPanel(box: HTMLElement, o: ExportOptions) {
  const binder = {
    get: (p: string) => tpOpts[p as keyof TpOptions],
    set(p: string, val: unknown) {
      tpOpts[p as keyof TpOptions] = !!val;
      store.set(TP_STORE, JSON.stringify(tpOpts));
      renderExport();
    },
  };
  const list: Ctl[] = [
    { k: 'toggle', path: 'move', label: 'Afterwards, teleport me to the spot', help: 'To the middle of the block you ran it from, feet on its floor: exactly where the picture lines up.' },
    { k: 'toggle', path: 'turn', label: 'Afterwards, turn me to the art', help: `Sets your direction to yaw ${o.yaw}, pitch ${o.pitch}.` },
  ];
  for (const c of list) box.appendChild(renderControl(c, binder).el);
}

// ---------- export: save to a folder ----------
// The browser's folder (public site, Chrome/Edge): picked once, remembered, written with permission.
function dirHint() {
  return dirName()
    ? 'Files go straight into this folder. One with the same name is replaced, so after exporting again a /reload is enough.'
    : 'Choose it once, for example a world\'s datapacks folder. The browser remembers it.';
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
  body.querySelectorAll<HTMLButtonElement>('[data-save]').forEach(b => b.addEventListener('click', async () => {
    folder.on = b.dataset.save === 'on';
    saveFolderPref();
    if (folder.on && !dirName()) await pickDir(); // straight away, while the click still counts
    renderExport();
  }));
  body.querySelector('#ex-pick-dir')?.addEventListener('click', () => void pickDir());
}

function folderHint(msg?: string) {
  if (msg) return msg;
  if (!folder.dir) return local?.canPick ? 'Choose the folder the files should go to, for example your world\'s datapacks folder.' : 'Paste the full path of the folder the files should go to.';
  return 'Files go straight into this folder. One with the same name is replaced, so after exporting again a /reload is enough.';
}
function wireSaveRow(body: HTMLElement) {
  const inp = body.querySelector<HTMLInputElement>('#ex-dir');
  const hint = body.querySelector<HTMLElement>('#ex-dir-hint');
  if (!inp || !hint) return;
  const showEnd = () => { inp.scrollLeft = inp.scrollWidth; };
  showEnd();
  const pick = async () => {
    const btn = body.querySelector<HTMLButtonElement>('#ex-pick');
    if (btn) { btn.disabled = true; btn.textContent = 'Choosing…'; }
    hint.textContent = 'The folder window is open. It may be behind the browser.';
    const r = await pickFolder(folder.dir || local?.minecraft || '');
    if (btn) { btn.disabled = false; btn.textContent = 'Choose…'; }
    if (r.path) { folder.dir = r.path; saveFolderPref(); inp.value = r.path; showEnd(); }
    hint.textContent = folderHint(r.error);
  };
  body.querySelectorAll<HTMLButtonElement>('[data-save]').forEach(b => b.addEventListener('click', () => {
    folder.on = b.dataset.save === 'on';
    saveFolderPref();
    renderExport();
    if (folder.on && !folder.dir && local?.canPick) void pick();
  }));
  body.querySelector('#ex-pick')?.addEventListener('click', () => void pick());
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
    box.innerHTML = '<p class="note">Animating the blocks into place needs Minecraft 1.20.2 or newer.</p>';
    return;
  }
  box.innerHTML = `<div class="ex-anim-head"></div><div class="ex-anim-body"></div>
    <div class="ex-anim-foot"${anim.on ? '' : ' hidden'}><button type="button" class="ghost-btn" id="anim-preview">${ICONS.play}Preview it here</button><span class="note" id="anim-info"></span></div>`;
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
  const on = renderControl({ k: 'toggle', path: 'on', label: 'Animate: blocks glide into place', help: 'Each block arrives as a block display (Minecraft 1.20.2 and newer) and turns into a real block when it lands. Only the datapack is animated.' }, binder);
  head.appendChild(on.el);
  if (!anim.on) return;
  const list: Ctl[] = [
    { k: 'seg', path: 'style', label: 'Style', options: ANIM_STYLES.map(([k, l]) => [k, l] as [string, string]), note: () => ANIM_STYLES.find(x => x[0] === anim.style)?.[2] ?? '' },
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
  const info = () => {
    const plan = planAnimation(result!.pos, result!.count, s.view, anim);
    const el = box.querySelector('#anim-info');
    if (el) el.textContent = `${result!.count.toLocaleString()} block displays, ${(plan.total / 20).toFixed(1)} s in all.${result!.count > 6000 ? ' That many can slow the game down.' : ''}`;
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
  try { ok = await exportFile(x, f => { btn.textContent = `Making it… ${Math.floor(f * 100)}%`; }); } catch (err) { toast(`Could not export: ${(err as Error).message}`, 6000); }
  btn.textContent = ok ? 'Saved ✓' : label;
  btn.classList.toggle('saved', ok);
  setTimeout(() => { btn.innerHTML = label; delete btn.dataset.busy; btn.classList.remove('saved'); }, ok ? 2400 : 0);
});

/** Makes one export and saves it, to the chosen folder or as a download. True when it was saved.
 *  A big .schem / .litematic takes a while: it reports how far it is and lets the page update in between. */
async function exportFile(x: string, onProgress?: (fraction: number) => void): Promise<boolean> {
  if (!result?.count) return false;
  const b = buildData(), o = exportOpts();
  let last = performance.now();
  const progress: Progress = async (done, total) => {
    if (performance.now() - last < 80) return;
    onProgress?.(done / total);
    await new Promise(r => setTimeout(r));
    last = performance.now();
  };
  let file: ExportFile | undefined;
  try {
    if (x === 'datapack') file = exportDatapack(b, o);
    else if (x === 'schem') file = await exportSchem(b, o, progress);
    else if (x === 'litematic') file = await exportLitematic(b, o, progress);
    else if (x === 'nbt') file = exportStructure(b, o);
    else if (x === 'mcfunction') file = exportMcfunction(b, o);
    else if (x === 'materials') file = exportMaterials(b, NAMES, o);
  } catch (err) {
    toast(`Could not export: ${(err as Error).message}`, 6000);
    return false;
  }
  if (x === 'png') {
    const blob = await new Promise<Blob | null>(res => viewCanvas().toBlob(res, 'image/png'));
    if (blob) file = { filename: `${o.name}-view.png`, data: new Uint8Array(await blob.arrayBuffer()), mime: 'image/png' };
  }
  if (!file) return false;
  // a build in parts: into a folder each part as its own file, ready to load; as a download, the zip
  const parts = file.parts;
  const what = parts ? `${parts.length} parts (${parts[0].filename} to ${parts[parts.length - 1].filename})` : file.filename;
  if (parts && (browserFolder() || (local && folder.on))) {
    if (local && !folder.dir) { toast('Choose a folder first, or switch to Downloads.', 3600); return false; }
    try {
      let where = dirName();
      for (const f of parts) {
        if (browserFolder()) await writeToDir(f.filename, f.data);
        else {
          const r = await saveToFolder(folder.dir, f.filename, f.data);
          if (r.error || !r.dir) throw new Error(r.error || 'unknown error');
          where = shortPath(r.dir);
        }
      }
      toast(`Saved ${what} in ${where}.`, 6000);
      return true;
    } catch (err) {
      toast(`Could not save in that folder: ${(err as Error).message}`, 6000);
      return false;
    }
  }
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
  if (out.ok) toast(parts ? `Saved ${file.filename}, with ${what}.` : `Saved ${file.filename}.`, parts ? 6000 : 3600);
  else toast(out.message || 'Could not save the file.');
  return out.ok;
}

function openExport() {
  renderExport();
  exportDlg.showModal();
  $('export-body').scrollTop = 0;
}
$('export-open').addEventListener('click', openExport);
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
    document.querySelectorAll<HTMLInputElement>('.f3c-in').forEach(i => { i.value = text.trim(); });
    const msg = applyFacing(text, true);
    toast(`${msg || 'Direction set from Minecraft.'}${pasted.pos ? ' ' + spotText() : ''}`, 5200);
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
  makeSampleThumbs();
  buildEditor($('editor'));
  placeCompare();
  if (uiPref.guide === 'done') showEditor(); else showGuide(uiPref.guide);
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
