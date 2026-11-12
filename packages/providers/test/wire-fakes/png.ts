import { deflateSync } from "node:zlib";

/**
 * A synthetic PNG for tests. Media never enters Git, so a test that needs an image makes one at run time. The output is
 * 8-bit RGB with no interlace and filter type 0 on every row, which decodePngRgb (gates/src/review/label-png.ts) reads.
 *
 * "gradient" varies the red across the width, the green down the height and the blue along the diagonal, so its pixels
 * have variance. "blank" is one white colour, so it has none.
 */

const SIGNATURE = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a);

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

function pixel(x: number, y: number, width: number, height: number, fill: "gradient" | "blank"): [number, number, number] {
 if (fill === "blank") return [255, 255, 255];
 const span = (value: number, limit: number): number => Math.floor((value * 255) / Math.max(1, limit));
 return [span(x, width - 1), span(y, height - 1), span(x + y, width + height - 2)];
}

/** An RGB PNG of the given size. Throws RangeError unless both sides are positive integers. */
export function syntheticPng(width: number, height: number, fill: "gradient" | "blank" = "gradient"): Uint8Array {
 if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) throw new RangeError(`invalid PNG size ${width}x${height}`);
 const rowBytes = 1 + width * 3;
 const raw = new Uint8Array(rowBytes * height);
 for (let y = 0; y < height; y++) {
  raw[y * rowBytes] = 0;
  for (let x = 0; x < width; x++) {
   const [r, g, b] = pixel(x, y, width, height, fill);
   const at = y * rowBytes + 1 + x * 3;
   raw[at] = r;
   raw[at + 1] = g;
   raw[at + 2] = b;
  }
 }
 const header = new Uint8Array(13);
 const headerView = new DataView(header.buffer);
 headerView.setUint32(0, width);
 headerView.setUint32(4, height);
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
