// Reads block textures from the user's own Minecraft .jar or a resource pack .zip, in the browser.
// Nothing is uploaded; only the block textures the palette needs are unpacked.
import { unzipSync } from 'fflate';
import { linearToSrgb, toLinear } from './color.ts';

export interface TexturePack {
  name: string;
  images: ImageData[]; // one per layer, all the same size
  layer: Map<string, number>; // texture name -> layer
  avg: Map<string, number[]>; // texture name -> average sRGB colour
}

export async function loadTextures(file: File, names: string[]): Promise<TexturePack> {
  const buf = new Uint8Array(await file.arrayBuffer());
  const prefix = 'assets/minecraft/textures/block/';
  const want = new Set(names.map(n => `${prefix}${n}.png`));
  const files = unzipSync(buf, { filter: f => want.has(f.name) });
  const entries = Object.entries(files);
  const decoded: [string, ImageBitmap][] = [];
  for (const [path, bytes] of entries) {
    try {
      decoded.push([path.slice(prefix.length, -4), await createImageBitmap(new Blob([bytes as BlobPart], { type: 'image/png' }))]);
    } catch { /* skip broken files */ }
  }
  // one common size: the most common texture width, at most 64
  const widths = new Map<number, number>();
  for (const [, b] of decoded) widths.set(b.width, (widths.get(b.width) || 0) + 1);
  const size = Math.min(64, [...widths.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || 16);
  const c = document.createElement('canvas');
  c.width = c.height = size;
  const g = c.getContext('2d', { willReadFrequently: true })!;
  g.imageSmoothingEnabled = false;
  const pack: TexturePack = { name: file.name, images: [], layer: new Map(), avg: new Map() };
  for (const [name, bmp] of decoded) {
    g.clearRect(0, 0, size, size);
    // animated textures are vertical strips: use the first frame
    g.drawImage(bmp, 0, 0, bmp.width, bmp.width, 0, 0, size, size);
    bmp.close();
    const img = g.getImageData(0, 0, size, size);
    let r = 0, gg = 0, b = 0, n = 0;
    for (let i = 0; i < img.data.length; i += 4) {
      const a = img.data[i + 3] / 255;
      if (!a) continue;
      r += toLinear(img.data[i]) * a; gg += toLinear(img.data[i + 1]) * a; b += toLinear(img.data[i + 2]) * a; n += a;
      img.data[i + 3] = 255;
    }
    if (n) pack.avg.set(name, [r, gg, b].map(v => Math.round(linearToSrgb(v / n) * 255)));
    pack.layer.set(name, pack.images.length);
    pack.images.push(img);
  }
  return pack;
}
