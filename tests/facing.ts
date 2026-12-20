// Checks reading yaw and pitch from text copied in Minecraft (F3+C and friends).
// Usage: node tests/facing.ts
import { parseFacing } from '../src/facing.ts';

const cases: { text: string; strict?: boolean; want: string }[] = [
  { text: '/execute in minecraft:overworld run tp @s -59.83 123.00 -267.51 -55.81 -6.90', want: '{"yaw":-55.81,"pitch":-6.9,"pos":[-59.83,123,-267.51]}' },
  { text: '/execute in minecraft:the_nether run tp @s 10.5 64.00 -3.25 -415.80 90.00', want: '{"yaw":-55.8,"pitch":89,"pos":[10.5,64,-3.25]}' },
  { text: '  /execute in minecraft:overworld run tp @s 0.50 70.00 0.50 180.00 -12.00\n', want: '{"yaw":-180,"pitch":-12,"pos":[0.5,70,0.5]}' },
  { text: '/tp @s ~ ~ ~ 90 -30', want: '{"yaw":90,"pitch":-30}' },
  { text: '/tp @p[name=Alex] ~1 ~ ~-2 270 5', want: '{"yaw":-90,"pitch":5}' },
  { text: '/tp Steve 1 2 3 45 10', want: '{"yaw":45,"pitch":10,"pos":[1,2,3]}' },
  { text: 'tp 100 64 -200 180 0', want: '{"yaw":-180,"pitch":0,"pos":[100,64,-200]}' },
  { text: 'Facing: north-east (Towards negative Z) (-135.2 / 12.7)', want: '{"yaw":-135.2,"pitch":12.7}' },
  { text: '-55.8 -6.9', want: '{"yaw":-55.8,"pitch":-6.9}' },
  { text: '-55.8, -6.9', want: '{"yaw":-55.8,"pitch":-6.9}' },
  { text: '-55.8 -6.9', strict: true, want: 'null' },
  { text: 'hello world', want: 'null' },
  { text: '/tp @s 1 2 3', want: 'null' },
  { text: 'balloon', strict: true, want: 'null' },
];

let failed = 0;
for (const c of cases) {
  const got = JSON.stringify(parseFacing(c.text, c.strict));
  const ok = got === c.want;
  if (!ok) failed++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${JSON.stringify(c.text.trim())}${c.strict ? ' (strict)' : ''} -> ${got}${ok ? '' : `, want ${c.want}`}`);
}
process.exitCode = failed ? 1 : 0;
