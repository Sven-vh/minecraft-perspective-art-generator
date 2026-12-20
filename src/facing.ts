// Reading a facing direction from text copied in Minecraft.
// F3+C copies:   /execute in minecraft:overworld run tp @s -59.83 123.00 -267.51 -55.81 -6.90
// Also accepted: any /tp or /teleport with x y z yaw pitch, the F3 screen's "Facing: ... (-55.8 / -6.9)",
// or just "yaw pitch".

export interface Facing {
  yaw: number; // -180..180, 0 = south
  pitch: number; // -89..89, negative looks up
  pos?: [number, number, number]; // feet position, when the text had absolute coordinates
}

const NUM = String.raw`-?\d+(?:\.\d+)?`;
const COORD = String.raw`[~^]?(?:-?\d+(?:\.\d+)?)?`;
const TP = new RegExp(String.raw`\b(?:tp|teleport)\s+(?:(?:@[a-z](?:\[[^\]]*\])?|[A-Za-z_]\w{2,15})\s+)?(${COORD})\s+(${COORD})\s+(${COORD})\s+(${NUM})\s+(${NUM})(?!\S)`, 'i');
const F3 = new RegExp(String.raw`\(\s*(${NUM})\s*/\s*(${NUM})\s*\)`);
const PAIR = new RegExp(String.raw`^\s*(${NUM})[\s,/]+(${NUM})\s*$`);

const round = (n: number) => Math.round(n * 100) / 100;
const facing = (yaw: number, pitch: number): Facing => ({
  // Minecraft does not wrap the yaw it copies: -415.8 is the same as -55.8
  yaw: round((((yaw % 360) + 540) % 360) - 180),
  pitch: round(Math.max(-89, Math.min(89, pitch))),
});

/** Finds yaw and pitch in pasted text. `strict` only accepts a tp command or the F3 "Facing" line. */
export function parseFacing(text: string, strict = false): Facing | null {
  const tp = text.match(TP);
  if (tp) {
    const f = facing(+tp[4], +tp[5]);
    const abs = [tp[1], tp[2], tp[3]];
    if (abs.every(c => c && !/[~^]/.test(c))) f.pos = abs.map(Number) as [number, number, number];
    return f;
  }
  const f3 = text.match(F3);
  if (f3) return facing(+f3[1], +f3[2]);
  if (strict) return null;
  const pair = text.match(PAIR);
  return pair ? facing(+pair[1], +pair[2]) : null;
}
