// Block palette: which blocks may be used for a given version and the user's choices.
import data from './blocks.json';
import { cmpVersion, versionById } from '../export/versions.ts';
import type { Settings } from '../settings.ts';

export interface Block {
  id: string;
  name: string;
  cat: string;
  since: string;
  rgb: number[][]; // up, down, north, south, east, west
  tex: string[];
  noise: number;
  animated?: boolean;
}

export const BLOCKS: Block[] = (data as { blocks: Block[] }).blocks;
export const CATEGORIES: { key: string; label: string }[] = (data as { categories: { key: string; label: string }[] }).categories;
export const PALETTE_SOURCE: string = (data as { source: string }).source;
export const blockById = new Map(BLOCKS.map(b => [b.id, b]));
export const NAMES: Record<string, string> = Object.fromEntries(BLOCKS.map(b => [b.id, b.name]));

export const availableIn = (b: Block, version: string) => cmpVersion(b.since, versionById(version).id) <= 0;

export function enabledBlocks(s: Settings): Block[] {
  const off = new Set(s.blocks.off);
  return BLOCKS.filter(b => s.blocks.cats[b.cat] && !off.has(b.id) && availableIn(b, s.blocks.version));
}

/** Average side colour as CSS, for swatches. */
export const swatch = (b: Block) => `rgb(${b.rgb[2].join(',')})`;
