// All user-tunable settings, their defaults and the layout presets.

export type LayoutMode = 'shards' | 'dust' | 'layers' | 'wave' | 'relief' | 'floor' | 'room' | 'flat';
export type PieceShape = 'voronoi' | 'grid' | 'color';

export interface Settings {
  image: {
    sample: string; // sample key, 'upload' or 'text'
    text: string;
    textColor: string;
    textOutline: string;
    bg: 'alpha' | 'key' | 'none';
    keyColor: string;
    keyTolerance: number; // 0..100
    alphaCut: number; // 0..1
    brightness: number; // -1..1
    contrast: number; // -1..1
    saturation: number; // -1..1
    pano: boolean; // a 360° panorama (equirectangular, 2:1): the art goes all the way round the viewer
    exposure: number; // .hdr pictures: stops above the automatic exposure
    tonemap: 'filmic' | 'soft' | 'clip'; // .hdr pictures: how bright light is brought into range
  };
  view: {
    yaw: number; // Minecraft yaw: 0 = south (+Z), 90 = west, -90 = east, 180 = north
    pitch: number; // Minecraft pitch: negative looks up
    fov: number; // Minecraft FOV setting (vertical degrees)
    size: number; // image height as part of the screen height, 0.1..1
    offsetX: number; // image centre offset, in screen heights
    offsetY: number;
    eye: 'stand' | 'sneak';
    at: number[]; // feet position pasted from Minecraft (F3+C), [] when there is none
    snap: boolean; // round that position to the nearest block: stand in the middle of the block
  };
  layout: {
    mode: LayoutMode;
    near: number;
    far: number;
    bias: number; // -1 near .. 1 far
    seed: number;
    pieces: number; // pieces across the image height
    shape: PieceShape;
    tilt: number; // 0..1
    levels: number; // depth planes for 'layers'
    noiseScale: number; // waves across the image
    invert: boolean; // relief: dark is near
    detail: number; // 0..1 keep detailed parts far away
    extrude: number; // extra blocks behind the surface, along the line of sight
    floorY: number; // floor/room: block layer that is painted, relative to the feet
    roomWidth: number;
    roomDepth: number;
    ceiling: number; // 360° room: underside of the ceiling, blocks above the feet
    alignWalls: boolean;
  };
  blocks: {
    version: string;
    cats: Record<string, boolean>;
    off: string[]; // block ids switched off by hand
    shading: boolean; // compensate Minecraft's face shading
    calm: number; // 0..1 prefer blocks with calm textures
  };
  cleanup: {
    keepHidden: boolean;
    trim: number; // 0..1 remove blocks that mostly stick out past the picture's edge
    // renamed from clipBelow/clipY (on by default) so stored settings start without a ground
    ground: boolean; // stop at the ground: nothing below groundY
    groundY: number; // top of the ground relative to the feet (0 = level with the feet)
    platform: string; // block id under the feet, '' for none
  };
  quality: 'draft' | 'normal' | 'high';
}

export const DEFAULT_CATS: Record<string, boolean> = {
  concrete: true, wool: true, terracotta: true, glazed: false, planks: true, wood: true, ores: false,
  creative: false, minerals: true, copper: true, light: true, deepslate: true, nether: true, end: true,
  ocean: true, nature: true, stone: true,
};

export const DEFAULTS: Settings = {
  image: {
    sample: 'balloon', text: 'HELLO', textColor: '#ffd23f', textOutline: '#1b1b1f', bg: 'alpha', keyColor: '#ffffff',
    keyTolerance: 12, alphaCut: 0.5, brightness: 0, contrast: 0, saturation: 0, pano: false, exposure: 0, tonemap: 'filmic',
  },
  view: { yaw: 0, pitch: -25, fov: 70, size: 0.7, offsetX: 0, offsetY: 0, eye: 'stand', at: [], snap: true },
  layout: {
    mode: 'dust', near: 10, far: 60, bias: 0.3, seed: 7, pieces: 26, shape: 'voronoi', tilt: 0.35, levels: 5, // the Dust cloud preset
    noiseScale: 2.5, invert: false, detail: 0.5, extrude: 0, floorY: -1, roomWidth: 24, roomDepth: 28, ceiling: 14, alignWalls: true,
  },
  blocks: { version: '1.21.11', cats: { ...DEFAULT_CATS }, off: [], shading: true, calm: 0.25 },
  cleanup: { keepHidden: false, trim: 0.5, ground: false, groundY: 0, platform: 'gold_block' },
  quality: 'normal',
};

export interface Preset {
  key: LayoutMode;
  label: string;
  hint: string;
  apply: (l: Settings['layout'], v: Settings['view']) => void;
}

/** Sky layouts float in front of the viewer: if the view points down at the ground, tip it up. */
const sky = (v: Settings['view']) => { if (v.pitch > -8) { v.pitch = -25; v.size = 0.7; v.offsetY = 0; } };

// Dust cloud first: it is the default style (DEFAULTS.layout), so the first one is the one selected
export const PRESETS: Preset[] = [
  {
    key: 'dust', label: 'Dust cloud', hint: 'Every block at its own depth: a loose cloud',
    apply: (l, v) => { Object.assign(l, { mode: 'dust', near: 10, far: 60, bias: 0.3 }); sky(v); },
  },
  {
    key: 'shards', label: 'Shattered', hint: 'Pieces of the picture float at different depths',
    apply: (l, v) => { Object.assign(l, { mode: 'shards', near: 14, far: 96, pieces: 26, shape: 'voronoi', tilt: 0.35, bias: 0.15 }); sky(v); },
  },
  {
    key: 'layers', label: 'Layers', hint: 'Pieces sit on a few flat layers',
    apply: (l, v) => { Object.assign(l, { mode: 'layers', near: 14, far: 64, pieces: 18, shape: 'color', levels: 4, tilt: 0 }); sky(v); },
  },
  {
    key: 'wave', label: 'Wave', hint: 'One smooth, rippling surface',
    apply: (l, v) => { Object.assign(l, { mode: 'wave', near: 16, far: 60, noiseScale: 2.5 }); sky(v); },
  },
  {
    key: 'relief', label: 'Relief', hint: 'Bright parts come closer, dark parts stay back',
    apply: (l, v) => { Object.assign(l, { mode: 'relief', near: 24, far: 56, invert: false }); sky(v); },
  },
  {
    key: 'floor', label: 'Floor', hint: 'Painted on the ground, like 3D street art. You look down at it',
    apply: (l, v) => { Object.assign(l, { mode: 'floor', near: 4, far: 110, floorY: -12 }); v.pitch = 36; v.size = 0.72; v.offsetY = 0; },
  },
  {
    key: 'room', label: 'Room corner', hint: 'Spread over a floor and two walls, seen from the doorway',
    apply: (l, v) => { Object.assign(l, { mode: 'room', near: 2.5, far: 120, floorY: -3, roomWidth: 26, roomDepth: 30, alignWalls: true }); v.pitch = 12; v.size = 0.85; v.offsetY = 0; },
  },
  {
    key: 'flat', label: 'Billboard', hint: 'A flat picture at one distance, for comparison',
    apply: (l, v) => { Object.assign(l, { mode: 'flat', far: 50 }); sky(v); },
  },
];
export const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v));

/** Merge stored settings over the defaults, so new fields get default values. */
export function mergeSettings(stored: unknown): Settings {
  const out = clone(DEFAULTS);
  if (!stored || typeof stored !== 'object') return out;
  const s = stored as Record<string, Record<string, unknown>>;
  for (const group of Object.keys(out) as (keyof Settings)[]) {
    const g = out[group];
    if (typeof g !== 'object') {
      if (typeof s[group] === typeof g) (out as unknown as Record<string, unknown>)[group] = s[group];
      continue;
    }
    const sg = s[group];
    if (!sg || typeof sg !== 'object') continue;
    for (const k of Object.keys(g)) {
      const dv = (g as Record<string, unknown>)[k];
      const sv = sg[k];
      if (sv === undefined || sv === null) continue;
      if (Array.isArray(dv) ? Array.isArray(sv) : typeof sv === typeof dv) {
        (g as Record<string, unknown>)[k] = typeof dv === 'object' && !Array.isArray(dv) ? { ...(dv as object), ...(sv as object) } : sv;
      }
    }
  }
  return out;
}
