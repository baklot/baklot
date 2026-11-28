/** Smallest well-formed images of each kind the studio keeps, built here so a test can append, cut or corrupt them. */

const CRC = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();
const crc32 = (bytes: Uint8Array): number => {
  let c = 0xffffffff;
  for (const byte of bytes) c = CRC[(c ^ byte) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
const text = (value: string): number[] => [...new TextEncoder().encode(value)];
const be32 = (value: number): number[] => [(value >>> 24) & 255, (value >>> 16) & 255, (value >>> 8) & 255, value & 255];
const le32 = (value: number): number[] => [value & 255, (value >>> 8) & 255, (value >>> 16) & 255, (value >>> 24) & 255];

function pngChunk(type: string, data: number[]): number[] {
  const body = new Uint8Array([...text(type), ...data]);
  return [...be32(data.length), ...body, ...be32(crc32(body))];
}

/** A 1x1 grey PNG. */
export function pngBytes(): Uint8Array {
  const header = [...be32(1), ...be32(1), 8, 0, 0, 0, 0];
  // One scanline: filter 0 and a grey pixel, in a stored (uncompressed) zlib stream.
  const raw = [0, 128];
  const zlib = [0x78, 0x01, 1, raw.length, 0, ~raw.length & 255, 0xff, ...raw, 0, 0, 0, 0];
  return new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...pngChunk("IHDR", header), ...pngChunk("IDAT", zlib), ...pngChunk("IEND", [])]);
}

/** A JPEG with one frame header and one scan: marker structure only, which is all the studio's check reads. */
export function jpegBytes(): Uint8Array {
  const app0 = [0xff, 0xe0, 0, 16, ...text("JFIF"), 0, 1, 1, 0, 0, 1, 0, 1, 0, 0];
  const sof = [0xff, 0xc0, 0, 11, 8, 0, 1, 0, 1, 1, 1, 0x11, 0];
  const sos = [0xff, 0xda, 0, 8, 1, 1, 0, 0, 63, 0];
  return new Uint8Array([0xff, 0xd8, ...app0, ...sof, ...sos, 0x12, 0xff, 0x00, 0x34, 0xff, 0xd9]);
}

/** A lossless WebP with one VP8L chunk. */
export function webpBytes(): Uint8Array {
  const chunk = [...text("VP8L"), ...le32(6), 0x2f, 0, 0, 0, 0, 0];
  return new Uint8Array([...text("RIFF"), ...le32(4 + chunk.length), ...text("WEBP"), ...chunk]);
}

/** An MP4 header and a WAV header, with a few bytes after: the recordings an image label can hide. */
export const mp4Bytes = (): Uint8Array => new Uint8Array([0, 0, 0, 24, ...text("ftypisom"), 0, 0, 2, 0, ...text("isomiso2"), ...text("a recording")]);
export const wavBytes = (): Uint8Array => new Uint8Array([...text("RIFF"), ...le32(30), ...text("WAVE"), ...text("fmt "), ...text("a recording")]);

export const withTrailing = (image: Uint8Array, trailing: Uint8Array): Uint8Array => new Uint8Array([...image, ...trailing]);

/** A PNG with an extra chunk of `type` and `data` before IEND (a tEXt, iCCP or unknown chunk that can carry any bytes). */
export function pngWithChunk(type: string, data: Uint8Array): Uint8Array {
  const plain = pngBytes();
  const iend = plain.length - 12;
  return new Uint8Array([...plain.slice(0, iend), ...pngChunk(type, [...data]), ...plain.slice(iend)]);
}

/** A JPEG with an extra segment `marker` (0xE1 APP1, 0xFE comment, ...) carrying `data` right after SOI. */
export function jpegWithSegment(marker: number, data: Uint8Array): Uint8Array {
  const plain = jpegBytes();
  const length = data.length + 2;
  return new Uint8Array([0xff, 0xd8, 0xff, marker, (length >> 8) & 255, length & 255, ...data, ...plain.slice(2)]);
}

/** A JPEG whose scan has restart markers, each optionally preceded by fill bytes (0xFF 0xFF ...), which T.81 B.1.1.2 allows before any marker. */
export function jpegWithRestarts(fill: number): Uint8Array {
  const sof = [0xff, 0xc0, 0, 11, 8, 0, 1, 0, 1, 1, 1, 0x11, 0];
  const sos = [0xff, 0xda, 0, 8, 1, 1, 0, 0, 63, 0];
  const fills = new Array<number>(fill).fill(0xff);
  return new Uint8Array([0xff, 0xd8, ...sof, ...sos, 0x12, 0xff, 0x00, ...fills, 0xff, 0xd0, 0x34, ...fills, 0xff, 0xd1, 0x56, ...fills, 0xff, 0xd9]);
}

/** A WebP with a VP8X header (flags `flags`), a lossless image and an extra chunk `type` carrying `data`. */
export function webpWithChunk(type: string, data: Uint8Array, flags = 0x08): Uint8Array {
  const vp8x = [...text("VP8X"), ...le32(10), flags, 0, 0, 0, 0, 0, 0, 0, 0, 0];
  const image = [...text("VP8L"), ...le32(6), 0x2f, 0, 0, 0, 0, 0];
  const extra = [...text(type), ...le32(data.length), ...data, ...(data.length % 2 === 1 ? [0] : [])];
  const body = [...vp8x, ...image, ...extra];
  return new Uint8Array([...text("RIFF"), ...le32(4 + body.length), ...text("WEBP"), ...body]);
}

/** An animated WebP: a VP8X with the animation flag and an ANIM chunk. */
export const webpAnimated = (): Uint8Array => webpWithChunk("ANIM", new Uint8Array([0, 0, 0, 0, 0, 0]), 0x02);
