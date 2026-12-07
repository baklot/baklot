import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { deflateSync } from "node:zlib";

/**
 * Pictures for the library's upload checks. PNGs use real chunks and checksums, and JPEG and WebP are
 * generated from synthetic pixels using ffmpeg. The framed WebP contains an invalid bitstream.
 */
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = CRC_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

export const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** One PNG chunk: length, name, data and the checksum of the name and data. `crc` replaces the checksum to damage it. */
export function pngChunk(type: string, data: Uint8Array, crc?: number): Buffer {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, "latin1");
  out.set(data, 8);
  out.writeUInt32BE(crc ?? crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

export function pngHeader(width: number, height: number, options: { readonly depth?: number; readonly colour?: number; readonly interlace?: number } = {}): Buffer {
  const data = Buffer.alloc(13);
  data.writeUInt32BE(width, 0);
  data.writeUInt32BE(height, 4);
  data[8] = options.depth ?? 8;
  data[9] = options.colour ?? 2;
  data[12] = options.interlace ?? 0;
  return pngChunk("IHDR", data);
}

/** The scanlines of an RGB, 8-bit, non-interlaced picture: a filter byte of 0 and then the pixels of each row. */
export function pngRows(width: number, height: number): Buffer {
  const rows = Buffer.alloc(height * (1 + width * 3));
  for (let y = 0; y < height; y++) for (let x = 0; x < width * 3; x++) rows[y * (1 + width * 3) + 1 + x] = (x * 7 + y * 13) & 0xff;
  return rows;
}

/** A clean RGB PNG. `extra` chunks go between the header and the pixels; `rows` replaces the scanlines to break them. */
export function validPng(width = 4, height = 3, options: { readonly extra?: readonly Buffer[]; readonly rows?: Buffer } = {}): Buffer {
  return Buffer.concat([
    PNG_SIGNATURE, pngHeader(width, height), ...(options.extra ?? []),
    pngChunk("IDAT", deflateSync(options.rows ?? pngRows(width, height))), pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

/** A WebP in its RIFF container with a lossless image chunk whose bitstream after the header is not an image. */
export function framedWebp(options: { readonly width?: number; readonly height?: number } = {}): Buffer {
  const width = options.width ?? 4, height = options.height ?? 3;
  const header = Buffer.alloc(5);
  header[0] = 0x2f;
  header[1] = (width - 1) & 0xff;
  header[2] = (((width - 1) >> 8) & 0x3f) | (((height - 1) & 0x03) << 6);
  header[3] = ((height - 1) >> 2) & 0xff;
  header[4] = ((height - 1) >> 10) & 0x0f;
  const chunk = (name: string, data: Buffer): Buffer => {
    const out = Buffer.alloc(8 + data.length + (data.length & 1));
    out.write(name, 0, "latin1");
    out.writeUInt32LE(data.length, 4);
    out.set(data, 8);
    return out;
  };
  const body = Buffer.concat([Buffer.from("WEBP"), chunk("VP8L", Buffer.concat([header, Buffer.from([0x10, 0x07, 0x10, 0x11])]))]);
  const size = Buffer.alloc(4);
  size.writeUInt32LE(body.length, 0);
  return Buffer.concat([Buffer.from("RIFF"), size, body]);
}

const here = (path: string): URL => new URL(path, import.meta.url);
function syntheticRaster(format: "mjpeg" | "libwebp"): Buffer {
  const result = spawnSync("ffmpeg", ["-v", "error", "-f", "image2pipe", "-i", "pipe:0", "-frames:v", "1", "-c:v", format, "-f", "image2pipe", "pipe:1"], { input: validPng(16, 16) });
  if (result.status !== 0) throw new Error(`ffmpeg could not generate ${format}: ${result.stderr.toString()}`);
  return result.stdout;
}
export const realJpeg = (): Buffer => syntheticRaster("mjpeg");
export const realWebp = (): Buffer => syntheticRaster("libwebp");
/** The wordmark the library lane uploads, a real PNG with a pHYs chunk. */
export const realWordmark = (): Buffer => readFileSync(here("../../../../identity/email/wordmark-dark@2x.png"));
/** An 8 by 8 PNG of two frames (acTL, fcTL, fdAT), as ffmpeg writes an animated PNG. */
export const ANIMATED_PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAACXBIWXMAAAABAAAAAQBPJcTWAAAACGFjVEwAAAACAAAAAPONk3AAAAAaZmNUTAAAAAAAAAAIAAAACAAAAAAAAAAAAAEABQAA+RL9XwAAAEZJREFUeJydjsENwDAMAjkpg2W0dLN2MmL8qPrJp/fAWNgSSLKEW/HrhxpjSk20XYK6y/IBGDrwI6gCelgZk6ozdaXnffzYNcAYG5LFY04AAAAaZmNUTAAAAAEAAAAIAAAAAgAAAAAAAAAGAAEABQAAZr5fpwAAAClmZEFUAAAAAnicY/xvzMBwgMGXh2ELQzHD2R4GB4bNXxh8GHpZGHAAABouB5GeuxnBAAAAAElFTkSuQmCC", "base64");
/** An 8 by 8 WebP of two frames (VP8X with an animation flag, ANIM and two ANMF chunks), as ImageMagick writes one. */
export const ANIMATED_WEBP = Buffer.from("UklGRsAAAABXRUJQVlA4WAoAAAACAAAABwAABwAAQU5JTQYAAAD/////AABBTk1GSAAAAAAAAAAAAAcAAAcAAMgAAAJWUDggMAAAANABAJ0BKggACAACADQloAJ0ugH4AAOwAP7wxAv/ILlhdcjX/yA/5Af8gP/48gAAAEFOTUZEAAAAAAAAAAAABwAABwAAyAAAAFZQOCAsAAAAlAEAnQEqCAAIAAAANCWgAnS6AAOYAP75k2//kB//kB//kB//ID/iF3sgMAA=", "base64");

/** The chunk types of a PNG, in order, so a test can say what a written file holds. */
export function pngChunkTypes(png: Uint8Array): string[] {
  const types: string[] = [];
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  for (let at = 8; at + 8 <= png.length; at += 12 + view.getUint32(at)) types.push(String.fromCharCode(...png.subarray(at + 4, at + 8)));
  return types;
}

export const SVG_BODY = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"><script>alert(1)</script></svg>');
