import { createInflate } from "node:zlib";

/**
 * Whole-file checks for the three pictures the library takes. The first bytes of a file only name a format; these walk
 * the entire body as that format, so a signature followed by markup, by a second file or by stray bytes is refused.
 *
 * PNG is checked as far as its pixels: every chunk's length and CRC, the header's own limits, the order the format
 * requires, an IEND that ends the file, and the IDAT stream inflated, without being kept, to exactly the rows the header
 * declares with a legal filter on each. JPEG is walked marker by marker, through every scan, to an EOI that ends the file;
 * WebP is walked chunk by chunk to the end its RIFF size declares. Neither is decoded: the library has no decoder, so the
 * entropy-coded data of a JPEG and the bitstream of a WebP are checked for framing, not for content. A text segment that
 * carries markup (an SVG, an HTML page or a script in a comment or a metadata chunk) is refused in all three.
 */
export type StudioRasterType = "image/png" | "image/jpeg" | "image/webp";
export type StudioRasterCheck = { readonly ok: true; readonly width: number; readonly height: number } | { readonly ok: false; readonly reason: string };

/** The longest side and the most pixels a picture may declare. They bound the work a check does on a file the owner sends. */
export const STUDIO_RASTER_MAX_SIDE = 16_384;
export const STUDIO_RASTER_MAX_PIXELS = 64_000_000;

const refuse = (reason: string): StudioRasterCheck => ({ ok: false, reason });
const accept = (width: number, height: number): StudioRasterCheck => ({ ok: true, width, height });

/** The dimensions a picture declares, or the reason they are not allowed. */
function sizeRefusal(width: number, height: number): string | null {
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1) return "the picture has no size";
  if (width > STUDIO_RASTER_MAX_SIDE || height > STUDIO_RASTER_MAX_SIDE || width * height > STUDIO_RASTER_MAX_PIXELS) return "the picture is larger than the library takes";
  return null;
}

const MARKUP = [/<svg/i, /<html/i, /<script/i, /<iframe/i, /<!doctype/i] as const;

/** Whether a metadata segment holds the start of a document the library never takes as a picture. */
function carriesMarkup(bytes: Uint8Array, start: number, end: number): boolean {
  if (end <= start) return false;
  const text = Buffer.from(bytes.buffer, bytes.byteOffset + start, end - start).toString("latin1");
  return MARKUP.some((pattern) => pattern.test(text));
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array, start: number, end: number): number {
  let crc = 0xffffffff;
  for (let index = start; index < end; index++) crc = CRC_TABLE[(crc ^ bytes[index]!) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

const u32be = (bytes: Uint8Array, at: number): number => ((bytes[at]! * 0x1000000) + ((bytes[at + 1]! << 16) | (bytes[at + 2]! << 8) | bytes[at + 3]!)) >>> 0;
const u16be = (bytes: Uint8Array, at: number): number => (bytes[at]! << 8) | bytes[at + 1]!;
const u32le = (bytes: Uint8Array, at: number): number => ((bytes[at + 3]! * 0x1000000) + ((bytes[at + 2]! << 16) | (bytes[at + 1]! << 8) | bytes[at]!)) >>> 0;
const u16le = (bytes: Uint8Array, at: number): number => bytes[at]! | (bytes[at + 1]! << 8);
const u24le = (bytes: Uint8Array, at: number): number => bytes[at]! | (bytes[at + 1]! << 8) | (bytes[at + 2]! << 16);
const ascii = (bytes: Uint8Array, start: number, end: number): string => Buffer.from(bytes.buffer, bytes.byteOffset + start, end - start).toString("latin1");

// ---- PNG -----------------------------------------------------------------------------------------------------------

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
/** The bit depths each colour type allows, and its channels. */
const PNG_COLOUR: Readonly<Record<number, { readonly depths: readonly number[]; readonly channels: number }>> = {
  0: { depths: [1, 2, 4, 8, 16], channels: 1 }, 2: { depths: [8, 16], channels: 3 }, 3: { depths: [1, 2, 4, 8], channels: 1 },
  4: { depths: [8, 16], channels: 2 }, 6: { depths: [8, 16], channels: 4 },
};
/** The Adam7 passes: x offset, y offset, x step, y step. */
const ADAM7: readonly (readonly [number, number, number, number])[] = [[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]];

interface PngHeader { readonly width: number; readonly height: number; readonly depth: number; readonly colour: number; readonly interlaced: boolean }
/** The rows the inflated pixel stream holds: each is a filter byte and `length - 1` bytes of pixels. */
interface RowRun { readonly rows: number; readonly length: number }

function pngRowRuns(header: PngHeader): RowRun[] {
  const bitsPerPixel = PNG_COLOUR[header.colour]!.channels * header.depth;
  const passes: readonly (readonly [number, number, number, number])[] = header.interlaced ? ADAM7 : [[0, 0, 1, 1]];
  const runs: RowRun[] = [];
  for (const [x, y, dx, dy] of passes) {
    const width = Math.ceil((header.width - x) / dx), height = Math.ceil((header.height - y) / dy);
    if (width > 0 && height > 0) runs.push({ rows: height, length: 1 + Math.ceil((width * bitsPerPixel) / 8) });
  }
  return runs;
}

/**
 * Inflates the IDAT stream without keeping it, and decides whether it holds exactly the rows the header declares, each with
 * a filter byte from 0 to 4. The inflater is stopped the moment it passes its declared size, so a stream that expands past
 * it costs no more than the size the header could make legitimate.
 */
function verifyPixelStream(parts: readonly Uint8Array[], runs: readonly RowRun[]): Promise<string | null> {
  const expected = runs.reduce((sum, run) => sum + run.rows * run.length, 0);
  const { promise, resolve } = Promise.withResolvers<string | null>();
  const inflate = createInflate();
  let settled = false, total = 0;
  let run = 0, rowsLeft = runs[0]!.rows, rowLength = runs[0]!.length, filterAt = 0;
  const done = (reason: string | null): void => {
    if (settled) return;
    settled = true;
    inflate.destroy();
    resolve(reason);
  };
  inflate.on("data", (chunk: Buffer) => {
    if (settled) return;
    const start = total;
    total += chunk.length;
    if (total > expected) return done("the picture holds more data than its header declares");
    while (filterAt < total) {
      if (chunk[filterAt - start]! > 4) return done("a row of the picture has a filter the format does not have");
      filterAt += rowLength;
      rowsLeft -= 1;
      if (rowsLeft === 0 && run + 1 < runs.length) {
        run += 1;
        rowsLeft = runs[run]!.rows;
        rowLength = runs[run]!.length;
      }
    }
  });
  inflate.on("error", () => done("the picture data does not decompress"));
  inflate.on("end", () => done(total === expected ? null : "the picture holds less data than its header declares"));
  for (const part of parts) inflate.write(part);
  inflate.end();
  return promise;
}

async function checkPng(bytes: Uint8Array): Promise<StudioRasterCheck> {
  if (bytes.length < 8 || PNG_SIGNATURE.some((value, index) => bytes[index] !== value)) return refuse("the file does not start as a PNG");
  let offset = 8, header: PngHeader | null = null, palette = false, ended = false, idatStarted = false, idatEnded = false;
  const pixels: Uint8Array[] = [];
  while (offset < bytes.length) {
    if (ended) return refuse("data follows the end of the picture");
    if (offset + 12 > bytes.length) return refuse("a chunk is cut short");
    const length = u32be(bytes, offset);
    const dataStart = offset + 8, dataEnd = dataStart + length;
    if (length > 0x7fffffff || dataEnd + 4 > bytes.length) return refuse("a chunk is cut short");
    const type = ascii(bytes, offset + 4, offset + 8);
    if (!/^[A-Za-z]{4}$/.test(type)) return refuse("a chunk has no valid name");
    if (crc32(bytes, offset + 4, dataEnd) !== u32be(bytes, dataEnd)) return refuse(`the ${type} chunk is damaged`);
    if (header === null && type !== "IHDR") return refuse("the picture does not start with its header");
    if (type !== "IDAT" && idatStarted) idatEnded = true;
    switch (type) {
      case "IHDR": {
        if (header !== null || length !== 13) return refuse("the picture header is not valid");
        const [depth, colour, compression, filter, interlace] = [bytes[dataStart + 8]!, bytes[dataStart + 9]!, bytes[dataStart + 10]!, bytes[dataStart + 11]!, bytes[dataStart + 12]!];
        const width = u32be(bytes, dataStart), height = u32be(bytes, dataStart + 4);
        if (PNG_COLOUR[colour]?.depths.includes(depth) !== true || compression !== 0 || filter !== 0 || interlace > 1) return refuse("the picture header is not valid");
        const size = sizeRefusal(width, height);
        if (size !== null) return refuse(size);
        header = { width, height, depth, colour, interlaced: interlace === 1 };
        break;
      }
      case "PLTE":
        if (header === null || palette || idatStarted || length === 0 || length % 3 !== 0 || length / 3 > 2 ** Math.min(header.depth, 8) || header.colour === 0 || header.colour === 4) return refuse("the palette is not valid");
        palette = true;
        break;
      case "IDAT":
        if (header === null || idatEnded || (header.colour === 3 && !palette)) return refuse("the picture data is out of place");
        idatStarted = true;
        pixels.push(bytes.subarray(dataStart, dataEnd));
        break;
      case "IEND":
        if (length !== 0 || !idatStarted) return refuse("the picture does not end as a PNG does");
        ended = true;
        break;
      default:
        // A critical chunk this library does not know cannot be skipped. An ancillary one may be, but not when it carries markup.
        if (type.charCodeAt(0) < 0x61) return refuse(`the ${type} chunk is not one the library takes`);
        if (carriesMarkup(bytes, dataStart, dataEnd)) return refuse("the picture carries markup");
    }
    offset = dataEnd + 4;
  }
  if (!ended || header === null) return refuse("the picture is cut short");
  const decoded = await verifyPixelStream(pixels, pngRowRuns(header));
  return decoded === null ? accept(header.width, header.height) : refuse(decoded);
}

// ---- JPEG ----------------------------------------------------------------------------------------------------------

/** The frame headers of a baseline, extended sequential or progressive Huffman JPEG, the ones a browser and a provider read. */
const JPEG_FRAMES: ReadonlySet<number> = new Set([0xc0, 0xc1, 0xc2]);

function checkJpeg(bytes: Uint8Array): StudioRasterCheck {
  const length = bytes.length;
  if (length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return refuse("the file does not start as a JPEG");
  let at = 2, frame: { readonly width: number; readonly height: number } | null = null, scans = 0;
  for (;;) {
    if (at >= length) return refuse("the picture is cut short");
    if (bytes[at] !== 0xff) return refuse("a segment is out of place");
    while (bytes[at] === 0xff) {
      at += 1;
      if (at >= length) return refuse("the picture is cut short");
    }
    const marker = bytes[at]!;
    at += 1;
    if (marker === 0xd9) {
      if (frame === null || scans === 0) return refuse("the picture has no image data");
      return at === length ? accept(frame.width, frame.height) : refuse("data follows the end of the picture");
    }
    // A marker with no length is only legal inside a scan. A reserved one is never legal.
    if (marker === 0x00 || marker === 0x01 || marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7) || (marker >= 0x02 && marker <= 0xbf) || marker === 0xc8) return refuse("a segment is out of place");
    if (at + 2 > length) return refuse("the picture is cut short");
    const size = u16be(bytes, at);
    if (size < 2 || at + size > length) return refuse("a segment runs past the end of the file");
    const start = at + 2, end = at + size;
    if (JPEG_FRAMES.has(marker)) {
      if (frame !== null || size < 8 || bytes[start] !== 8) return refuse("the frame header is not valid");
      const height = u16be(bytes, start + 1), width = u16be(bytes, start + 3), components = bytes[start + 5]!;
      if (components < 1 || components > 4 || size !== 8 + 3 * components) return refuse("the frame header is not valid");
      const refusal = sizeRefusal(width, height);
      if (refusal !== null) return refuse(refusal);
      frame = { width, height };
    } else if ((marker >= 0xc3 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xcc) || marker === 0xf0) {
      return refuse("the picture uses a coding the library does not take");
    } else if (marker === 0xdd) {
      if (size !== 4) return refuse("a segment is not valid");
    } else if ((marker >= 0xe0 && marker <= 0xef) || marker === 0xfe) {
      if (carriesMarkup(bytes, start, end)) return refuse("the picture carries markup");
    }
    at = end;
    if (marker !== 0xda) continue;
    // A scan: its header, then entropy-coded data up to the next real marker.
    const components = bytes[start]!;
    if (frame === null || components < 1 || components > 4 || size !== 6 + 2 * components) return refuse("the scan header is not valid");
    for (;;) {
      const next = bytes.indexOf(0xff, at);
      if (next < 0 || next + 1 >= length) return refuse("the picture is cut short");
      const code = bytes[next + 1]!;
      if (code === 0x00 || (code >= 0xd0 && code <= 0xd7)) { at = next + 2; continue; }
      if (code === 0xff) { at = next + 1; continue; }
      if (code >= 0x02 && code <= 0xbf) return refuse("the scan holds a code the format does not have");
      at = next;
      break;
    }
    scans += 1;
  }
}

// ---- WebP ----------------------------------------------------------------------------------------------------------

function checkWebp(bytes: Uint8Array): StudioRasterCheck {
  const length = bytes.length;
  if (length < 20 || ascii(bytes, 0, 4) !== "RIFF" || ascii(bytes, 8, 12) !== "WEBP") return refuse("the file does not start as a WebP");
  const declared = u32le(bytes, 4);
  if (declared < 12) return refuse("the file size is not valid");
  if (declared + 8 > length) return refuse("the picture is cut short");
  if (declared + 8 < length) return refuse("data follows the end of the picture");
  let at = 12, width = 0, height = 0, extended = false, animated = false, image = false, frames = 0, first = true;
  while (at < length) {
    if (at + 8 > length) return refuse("a chunk is cut short");
    const name = ascii(bytes, at, at + 4), size = u32le(bytes, at + 4);
    const start = at + 8, end = start + size, padded = end + (size & 1);
    if (padded > length) return refuse("a chunk runs past the end of the file");
    if (first && name !== "VP8 " && name !== "VP8L" && name !== "VP8X") return refuse("the picture does not start with its header");
    switch (name) {
      case "VP8X":
        if (!first || size !== 10) return refuse("the picture header is not valid");
        extended = true;
        animated = (bytes[start]! & 0x02) !== 0;
        width = 1 + u24le(bytes, start + 4);
        height = 1 + u24le(bytes, start + 7);
        break;
      case "VP8 ": {
        if (image || animated || size < 10 || (bytes[start]! & 1) !== 0 || bytes[start + 3] !== 0x9d || bytes[start + 4] !== 0x01 || bytes[start + 5] !== 0x2a) return refuse("the picture data is not valid");
        const [w, h] = [u16le(bytes, start + 6) & 0x3fff, u16le(bytes, start + 8) & 0x3fff];
        if (extended && (w !== width || h !== height)) return refuse("the picture does not match its header");
        [width, height, image] = [w, h, true];
        break;
      }
      case "VP8L": {
        if (image || animated || size < 5 || bytes[start] !== 0x2f) return refuse("the picture data is not valid");
        const w = 1 + (bytes[start + 1]! | ((bytes[start + 2]! & 0x3f) << 8));
        const h = 1 + ((bytes[start + 2]! >> 6) | (bytes[start + 3]! << 2) | ((bytes[start + 4]! & 0x0f) << 10));
        if (extended && (w !== width || h !== height)) return refuse("the picture does not match its header");
        [width, height, image] = [w, h, true];
        break;
      }
      case "ANMF":
        if (!animated || size < 16) return refuse("the picture data is not valid");
        frames += 1;
        break;
      default:
        if (carriesMarkup(bytes, start, end)) return refuse("the picture carries markup");
    }
    first = false;
    at = padded;
  }
  if (!image && !(animated && frames > 0)) return refuse("the picture has no image data");
  const refusal = sizeRefusal(width, height);
  return refusal === null ? accept(width, height) : refuse(refusal);
}

/** Decides whether the whole body is one clean picture of the declared type, within the library's bounds. */
export async function checkStudioRaster(bytes: Uint8Array, type: StudioRasterType): Promise<StudioRasterCheck> {
  switch (type) {
    case "image/png": return checkPng(bytes);
    case "image/jpeg": return checkJpeg(bytes);
    case "image/webp": return checkWebp(bytes);
  }
}
