/**
 * What an imported file's bytes are, read from the whole body.
 *
 * A record's kind and media type come from the earlier engine's registry or sidecar labels, which the importer cannot vouch for, and the media
 * route serves the stored body as it is. So an image is kept as an image only when its entire body is that image's container, start to end:
 * a valid header and end marker with other bytes appended (a recording, a script) is not an image, and a file that is not is named only, never
 * stored or served. Recordings and JSON are checked by their start; they are held from playback anyway (imported-recordings.ts).
 */

const ascii = (bytes: Uint8Array, from: number, to: number): string => String.fromCharCode(...bytes.subarray(from, to));
const u32be = (bytes: Uint8Array, at: number): number => ((bytes[at]! << 24) | (bytes[at + 1]! << 16) | (bytes[at + 2]! << 8) | bytes[at + 3]!) >>> 0;
const u32le = (bytes: Uint8Array, at: number): number => (bytes[at]! | (bytes[at + 1]! << 8) | (bytes[at + 2]! << 16) | (bytes[at + 3]! << 24)) >>> 0;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array, from: number, to: number): number {
  let c = 0xffffffff;
  for (let at = from; at < to; at += 1) c = CRC_TABLE[(c ^ bytes[at]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** A PNG: the signature, IHDR first, every chunk's CRC right, IEND last, and the body ends exactly after IEND. */
function isWholePng(bytes: Uint8Array): boolean {
  if (bytes.length < 8 + 12 + 13 + 12 || !([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].every((byte, at) => bytes[at] === byte))) return false;
  let at = 8;
  let first = true;
  while (at + 12 <= bytes.length) {
    const length = u32be(bytes, at);
    const type = ascii(bytes, at + 4, at + 8);
    const end = at + 12 + length;
    if (length > 0x7fffffff || end > bytes.length) return false;
    if (first && (type !== "IHDR" || length !== 13)) return false;
    first = false;
    if (crc32(bytes, at + 4, at + 8 + length) !== u32be(bytes, at + 8 + length)) return false;
    if (type === "IEND") return length === 0 && end === bytes.length;
    at = end;
  }
  return false;
}

/** A JPEG: SOI, well-formed marker segments and entropy-coded scans, and EOI as the very last two bytes. */
function isWholeJpeg(bytes: Uint8Array): boolean {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return false;
  let at = 2;
  let scans = 0;
  while (at < bytes.length) {
    if (bytes[at] !== 0xff) return false;
    while (bytes[at + 1] === 0xff) at += 1;
    const marker = bytes[at + 1];
    if (marker === undefined) return false;
    if (marker === 0xd9) return scans > 0 && at + 2 === bytes.length;
    if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) return false;
    if (at + 4 > bytes.length) return false;
    const length = (bytes[at + 2]! << 8) | bytes[at + 3]!;
    if (length < 2 || at + 2 + length > bytes.length) return false;
    at += 2 + length;
    if (marker === 0xda) {
      scans += 1;
      // Entropy-coded data runs to the next marker that is not a stuffed zero or a restart.
      for (;;) {
        if (at >= bytes.length) return false;
        if (bytes[at] === 0xff && bytes[at + 1] !== 0x00 && !(bytes[at + 1]! >= 0xd0 && bytes[at + 1]! <= 0xd7)) break;
        at += 1;
      }
    }
  }
  return false;
}

const WEBP_CHUNKS: ReadonlySet<string> = new Set(["VP8 ", "VP8L", "VP8X", "ALPH", "ANIM", "ANMF", "ICCP", "EXIF", "XMP "]);

/** A WebP: the RIFF size is the body length less 8, and the chunks walk exactly to the end. */
function isWholeWebp(bytes: Uint8Array): boolean {
  if (bytes.length < 20 || ascii(bytes, 0, 4) !== "RIFF" || ascii(bytes, 8, 12) !== "WEBP" || u32le(bytes, 4) !== bytes.length - 8) return false;
  let at = 12;
  let first = true;
  while (at + 8 <= bytes.length) {
    const type = ascii(bytes, at, at + 4);
    const length = u32le(bytes, at + 4);
    const end = at + 8 + length + (length % 2);
    if (!WEBP_CHUNKS.has(type) || end > bytes.length) return false;
    if (first && type !== "VP8 " && type !== "VP8L" && type !== "VP8X") return false;
    first = false;
    at = end;
  }
  return !first && at === bytes.length;
}

/** Whether `bytes` are, whole, the container of `mediaType`, for the media types the studio keeps. Unknown types do not match. */
export function bytesMatchMediaType(mediaType: string, bytes: Uint8Array): boolean {
  switch (mediaType) {
    case "image/png": return isWholePng(bytes);
    case "image/jpeg": return isWholeJpeg(bytes);
    case "image/webp": return isWholeWebp(bytes);
    case "audio/wav": return bytes.length >= 12 && ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 12) === "WAVE";
    case "audio/mpeg": return ascii(bytes, 0, 3) === "ID3" || (bytes[0] === 0xff && ((bytes[1] ?? 0) & 0xe0) === 0xe0);
    case "audio/mp4":
    case "video/mp4": return bytes.length >= 12 && ascii(bytes, 4, 8) === "ftyp";
    case "application/json":
      try { JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); return true; } catch { return false; }
    default: return false;
  }
}
