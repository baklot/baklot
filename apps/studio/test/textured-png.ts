import { deflateSync } from "node:zlib";

/**
 * A deterministic PNG whose picture is blocks of unrelated colours. A smooth gradient has almost no energy in its higher
 * frequencies, so its perceptual hash is made of numerical noise and a single compression pass changes half its bits; a
 * photograph does not behave like that, and neither does this. Two seeds give two pictures that differ everywhere. Test-only:
 * the proof's fakes use it as the still a model "made", and as the picture a fake take starts on.
 */

const SIGNATURE = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a);
const BLOCK = 16;

const CRC_TABLE = ((): Uint32Array => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (const byte of bytes) c = (CRC_TABLE[(c ^ byte) & 0xff] ?? 0) ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

/** One block's colour: three well separated channel values from an integer mix of the seed and the block's place. */
function blockColour(seed: number, bx: number, by: number): [number, number, number] {
  let h = (Math.imul(seed + 1, 0x9e3779b1) ^ Math.imul(bx + 7, 0x85ebca6b) ^ Math.imul(by + 13, 0xc2b2ae35)) >>> 0;
  const next = (): number => {
    h = (Math.imul(h ^ (h >>> 15), 0x2c1b3c6d) + 0x297a2d39) >>> 0;
    return 30 + (h % 190);
  };
  return [next(), next(), next()];
}

/** The luma-bearing pixel at (x, y), 0 to 255 per channel. */
export function texturedPixel(seed: number, x: number, y: number): [number, number, number] {
  return blockColour(seed, Math.floor(x / BLOCK), Math.floor(y / BLOCK));
}

/** An 8-bit RGB PNG of blocks, no interlace, filter type 0 on every row. */
export function texturedPng(width: number, height: number, seed: number): Uint8Array {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) throw new RangeError(`invalid PNG size ${width}x${height}`);
  const rowBytes = 1 + width * 3;
  const raw = new Uint8Array(rowBytes * height);
  for (let y = 0; y < height; y++) {
    raw[y * rowBytes] = 0;
    for (let x = 0; x < width; x++) {
      const [r, g, b] = texturedPixel(seed, x, y);
      const at = y * rowBytes + 1 + x * 3;
      raw[at] = r;
      raw[at + 1] = g;
      raw[at + 2] = b;
    }
  }
  const header = new Uint8Array(13);
  const view = new DataView(header.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  header[8] = 8;
  header[9] = 2;
  const parts = [SIGNATURE, chunk("IHDR", header), chunk("IDAT", deflateSync(raw)), chunk("IEND", new Uint8Array(0))];
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}
