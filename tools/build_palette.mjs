// Curates tools/palette_raw.json (made by extract_palette.py from a Minecraft jar)
// into src/palette/blocks.json: the blocks the app may use, with per-face colours.
// Usage: node tools/build_palette.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const raw = JSON.parse(fs.readFileSync(path.join(here, 'palette_raw.json'), 'utf8'));

// Blocks that must never be used: technical, falling, silverfish, decaying, growing, functional.
const EXCLUDE = [
  /command_block$/, /^structure_block$/, /^jigsaw$/, /^test_/, // technical
  /_concrete_powder$/, /^(sand|red_sand|gravel)$/, /^suspicious_/, // fall down
  /^infested_/, // silverfish
  /^(brain|bubble|fire|horn|tube)_coral_block$/, // die out of water
  /^budding_amethyst$/, // grows buds
  /^(dispenser|dropper|observer|piston|sticky_piston|furnace|blast_furnace|smoker|crafter|barrel|beehive|bee_nest|loom|cartography_table|fletching_table|smithing_table|crafting_table|jukebox|note_block|respawn_anchor|sculk_catalyst|creaking_heart|lodestone|carved_pumpkin|jack_o_lantern|tnt)$/,
  /copper_bulb$/, // redstone-lit states
];
// Unwaxed copper oxidizes over time: only the waxed copies (same look) are used.
const OXIDIZES = /^(?!waxed_)(?:(exposed|weathered|oxidized)_)?(copper_block|copper|cut_copper|chiseled_copper|copper_grate)$/;

// First official release for blocks that were in earlier jars behind experiments.
const SINCE_OVERRIDE = [
  [/bamboo_(block|planks|mosaic)$/, '1.20'],
  [/cherry_/, '1.20'],
  [/^(chiseled_tuff|tuff_bricks|polished_tuff|chiseled_tuff_bricks)$/, '1.21'],
  [/chiseled_copper$|copper_grate$/, '1.21'],
];

const CATS = [
  ['concrete', 'Concrete', /_concrete$/],
  ['wool', 'Wool', /_wool$/],
  ['glazed', 'Glazed terracotta', /_glazed_terracotta$/],
  ['terracotta', 'Terracotta', /terracotta$/],
  ['planks', 'Planks', /_planks$|^bamboo_mosaic$/],
  ['wood', 'Logs & wood', /_log$|_wood$|_stem$|_hyphae$|^stripped_|^bamboo_block$/],
  ['ores', 'Ores', /_ore$/],
  ['creative', 'Creative only', /^(bedrock|reinforced_deepslate)$/],
  ['minerals', 'Mineral blocks', /^(gold|iron|diamond|emerald|lapis|redstone|coal|netherite|amethyst)_block$|^raw_\w+_block$/],
  ['copper', 'Copper (waxed)', /copper/],
  ['light', 'Light sources', /^(glowstone|sea_lantern|shroomlight|magma_block|crying_obsidian)$|_froglight$/],
  ['deepslate', 'Deepslate & tuff', /deepslate|tuff|^calcite$|^dripstone_block$|^smooth_basalt$/],
  ['nether', 'Nether', /nether|blackstone|basalt|^soul_|_wart_block$|_nylium$|^crimson|^warped/],
  ['end', 'End & quartz', /end_stone|purpur|quartz/],
  ['ocean', 'Ocean', /prismarine|coral/],
  ['nature', 'Nature', /^(dirt|coarse_dirt|rooted_dirt|mud|clay|podzol|mycelium|moss_block|pale_moss_block|snow_block|packed_ice|blue_ice|melon|pumpkin|hay_block|dried_kelp_block|bone_block|honeycomb_block|sponge|wet_sponge|sculk|resin_block|muddy_mangrove_roots)$/],
  ['stone', 'Stone & bricks', /./],
];

const FACE_ORDER = ['up', 'down', 'north', 'south', 'east', 'west'];
const title = id => id.replace(/^waxed_/, '').split('_').map(w => w[0].toUpperCase() + w.slice(1)).join(' ');

const blocks = [];
const dropped = [];
for (const [id, b] of Object.entries(raw.blocks)) {
  const tex = FACE_ORDER.map(f => b.faces[f]);
  const stats = tex.map(t => raw.textures[t]);
  if (EXCLUDE.some(r => r.test(id)) || OXIDIZES.test(id)) { dropped.push(id); continue; }
  if (stats.some(s => s.opaque < 0.999)) { dropped.push(id + ' (see-through)'); continue; }
  let since = b.since;
  for (const [re, v] of SINCE_OVERRIDE) if (re.test(id)) since = v;
  const cat = CATS.find(([, , re]) => re.test(id))[0];
  blocks.push({
    id,
    name: title(id),
    cat,
    since,
    // per face: up, down, north, south, east, west
    rgb: stats.map(s => s.rgb),
    tex,
    noise: Math.max(...stats.map(s => s.noise)),
    animated: stats.some(s => s.animated) || undefined,
  });
}
const catOrder = CATS.map(c => c[0]);
blocks.sort((a, b) => catOrder.indexOf(a.cat) - catOrder.indexOf(b.cat) || a.id.localeCompare(b.id));
const out = {
  source: `Average texture colours from Minecraft ${raw.source} (numbers only, no textures)`,
  categories: CATS.map(([key, label]) => ({ key, label })),
  blocks,
};
fs.writeFileSync(path.join(here, '..', 'src', 'palette', 'blocks.json'), JSON.stringify(out));
const counts = {};
for (const b of blocks) counts[b.cat] = (counts[b.cat] || 0) + 1;
console.log('kept', blocks.length, counts);
console.log('dropped', dropped.length);
