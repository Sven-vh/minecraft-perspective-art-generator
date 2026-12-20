// Minimal NBT writer (Java edition, big-endian). Build a tag tree with the helpers, then writeNbt().

export type Tag =
  | { t: 1; v: number } // byte
  | { t: 2; v: number } // short
  | { t: 3; v: number } // int
  | { t: 4; hi: number; lo: number } // long as two 32-bit halves
  | { t: 6; v: number } // double
  | { t: 7; v: Uint8Array } // byte array
  | { t: 8; v: string } // string
  | { t: 9; of: number; v: Tag[] } // list
  | { t: 10; v: Record<string, Tag> } // compound
  | { t: 11; v: ArrayLike<number> } // int array
  | { t: 12; words: Uint32Array } // long array as little-endian 32-bit words (lo, hi, lo, hi ...)
  | { t: 7 | 12; later: number }; // byte or long array of this length whose data is streamed in afterwards: see writeNbtAround

export const byte = (v: number): Tag => ({ t: 1, v });
export const short = (v: number): Tag => ({ t: 2, v });
export const int = (v: number): Tag => ({ t: 3, v });
export const long = (v: number): Tag => ({ t: 4, hi: Math.floor(v / 4294967296), lo: v >>> 0 });
export const double = (v: number): Tag => ({ t: 6, v });
export const bytes = (v: Uint8Array): Tag => ({ t: 7, v });
export const str = (v: string): Tag => ({ t: 8, v });
export const list = (of: number, v: Tag[]): Tag => ({ t: 9, of, v });
export const comp = (v: Record<string, Tag>): Tag => ({ t: 10, v });
export const ints = (v: ArrayLike<number>): Tag => ({ t: 11, v });
export const longs = (words: Uint32Array): Tag => ({ t: 12, words });
/** A byte (7) or long (12) array that writeNbtAround leaves out, to stream a big one without holding it whole. */
export const later = (t: 7 | 12, length: number): Tag => ({ t, later: length });
export const TAG = { byte: 1, short: 2, int: 3, long: 4, double: 6, string: 8, list: 9, compound: 10 } as const;

const enc = new TextEncoder();

class Out {
  buf = new Uint8Array(1 << 16);
  dv = new DataView(this.buf.buffer);
  n = 0;
  cut = -1; // where a later() array's data goes
  need(k: number) {
    if (this.n + k <= this.buf.length) return;
    let size = this.buf.length * 2;
    while (size < this.n + k) size *= 2;
    const b = new Uint8Array(size);
    b.set(this.buf.subarray(0, this.n));
    this.buf = b;
    this.dv = new DataView(b.buffer);
  }
  u8(v: number) { this.need(1); this.buf[this.n++] = v & 255; }
  i16(v: number) { this.need(2); this.dv.setInt16(this.n, v > 32767 ? v - 65536 : v); this.n += 2; }
  i32(v: number) { this.need(4); this.dv.setInt32(this.n, v | 0); this.n += 4; }
  u32(v: number) { this.need(4); this.dv.setUint32(this.n, v >>> 0); this.n += 4; }
  f64(v: number) { this.need(8); this.dv.setFloat64(this.n, v); this.n += 8; }
  raw(b: Uint8Array) { this.need(b.length); this.buf.set(b, this.n); this.n += b.length; }
  s(v: string) { const b = enc.encode(v); this.need(2 + b.length); this.dv.setUint16(this.n, b.length); this.n += 2; this.raw(b); }
}

function payload(o: Out, tag: Tag) {
  if ('later' in tag) { o.i32(tag.later); o.cut = o.n; return; }
  switch (tag.t) {
    case 1: o.u8(tag.v); break;
    case 2: o.i16(tag.v); break;
    case 3: o.i32(tag.v); break;
    case 4: o.i32(tag.hi); o.u32(tag.lo); break;
    case 6: o.f64(tag.v); break;
    case 7: o.i32(tag.v.length); o.raw(tag.v); break;
    case 8: o.s(tag.v); break;
    case 9:
      o.u8(tag.of);
      o.i32(tag.v.length);
      for (const it of tag.v) payload(o, it);
      break;
    case 10:
      for (const [k, v] of Object.entries(tag.v)) { o.u8(v.t); o.s(k); payload(o, v); }
      o.u8(0);
      break;
    case 11:
      o.i32(tag.v.length);
      for (let i = 0; i < tag.v.length; i++) o.i32(tag.v[i]);
      break;
    case 12: {
      const n = tag.words.length >> 1;
      o.i32(n);
      o.need(n * 8);
      for (let i = 0; i < n; i++) { o.dv.setUint32(o.n, tag.words[i * 2 + 1]); o.dv.setUint32(o.n + 4, tag.words[i * 2]); o.n += 8; }
      break;
    }
  }
}

/** Writes a named root compound (uncompressed). */
export function writeNbt(rootName: string, root: Tag): Uint8Array {
  const o = new Out();
  o.u8(10);
  o.s(rootName);
  payload(o, root);
  return o.buf.slice(0, o.n);
}

/** Writes a named root compound that holds one later() array: the bytes before that array's data and after it.
 *  Before + the array's data + after is the whole file. */
export function writeNbtAround(rootName: string, root: Tag): [Uint8Array, Uint8Array] {
  const o = new Out();
  o.u8(10);
  o.s(rootName);
  payload(o, root);
  if (o.cut < 0) throw new Error('writeNbtAround: no later() array in the tree');
  return [o.buf.slice(0, o.cut), o.buf.slice(o.cut, o.n)];
}
