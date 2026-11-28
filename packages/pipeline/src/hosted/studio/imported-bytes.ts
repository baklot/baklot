/**
 * What an imported file's bytes are, and the bytes the studio keeps and serves for it.
 *
 * A record's kind and media type come from the earlier engine's registry or sidecar labels, which the importer cannot vouch for, and the media
 * route serves the stored body as it is. So an image is never served as it was exported. It is rewritten, without decoding, to a canonical
 * minimal container that holds only what draws the picture: everything else a container can carry (metadata segments, text and profile
 * chunks, comments, unknown chunks, anything after the end marker) is dropped, because an opaque payload inside a container is as much
 * "other bytes" as one appended to it. A file that is not a well-formed container of its type, or is animated, is held by name and never
 * stored. Recordings and JSON are checked by their start; they are held from playback anyway (imported-recordings.ts).
 */
/**
 * How an import's files become records, including the form images are kept in. It is part of every import's source digest, so a change of projection
 * is a new import of the same files: replaying an earlier import from unchanged files refreshes it once, then it is unchanged. Bump it when it changes.
 */
export const IMPORT_PROJECTION_VERSION = "3";

const ascii = (bytes: Uint8Array, from: number, to: number): string => String.fromCharCode(...bytes.subarray(from, to));
const u32be = (bytes: Uint8Array, at: number): number => ((bytes[at]! << 24) | (bytes[at + 1]! << 16) | (bytes[at + 2]! << 8) | bytes[at + 3]!) >>> 0;
const u32le = (bytes: Uint8Array, at: number): number => (bytes[at]! | (bytes[at + 1]! << 8) | (bytes[at + 2]! << 16) | (bytes[at + 3]! << 24)) >>> 0;
const le32 = (value: number): number[] => [value & 255, (value >>> 8) & 255, (value >>> 16) & 255, (value >>> 24) & 255];

function concat(parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) { out.set(part, at); at += part.length; }
  return out;
}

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

const PNG_KEPT: ReadonlySet<string> = new Set(["IHDR", "PLTE", "tRNS", "IDAT", "IEND"]);

/** A PNG reduced to IHDR, PLTE, tRNS, IDAT and IEND, each copied whole with its CRC. Null unless every chunk's CRC is right and the body ends at IEND. */
function canonicalPng(bytes: Uint8Array): Uint8Array | null {
  if (bytes.length < 8 + 12 + 13 + 12 || !([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].every((byte, at) => bytes[at] === byte))) return null;
  const kept: Uint8Array[] = [bytes.subarray(0, 8)];
  let at = 8;
  let first = true;
  let data = false;
  while (at + 12 <= bytes.length) {
    const length = u32be(bytes, at);
    const type = ascii(bytes, at + 4, at + 8);
    const end = at + 12 + length;
    if (length > 0x7fffffff || end > bytes.length) return null;
    if (first && (type !== "IHDR" || length !== 13)) return null;
    first = false;
    if (crc32(bytes, at + 4, at + 8 + length) !== u32be(bytes, at + 8 + length)) return null;
    // A chunk whose first letter is capital is critical: one this check does not know cannot be dropped, so the file is held.
    if (!PNG_KEPT.has(type) && type.charCodeAt(0) >= 0x41 && type.charCodeAt(0) <= 0x5a) return null;
    if (PNG_KEPT.has(type)) kept.push(bytes.subarray(at, end));
    if (type === "IDAT") data = true;
    if (type === "IEND") return length === 0 && end === bytes.length && data ? concat(kept) : null;
    at = end;
  }
  return null;
}

const JPEG_KEPT_SEGMENTS: ReadonlySet<number> = new Set([0xdb, 0xc4, 0xdd, 0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);

/**
 * A JPEG reduced to SOI, DQT, SOF, DHT, DRI, SOS with its entropy-coded scan (restart markers included) and EOI. Fill bytes (0xFF before a marker)
 * are legal before any marker and are consumed, then dropped. Null unless the body is SOI, well-formed segments and scans, and EOI as its last bytes.
 */
function canonicalJpeg(bytes: Uint8Array): Uint8Array | null {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  const out: number[] = [0xff, 0xd8];
  let at = 2;
  let frames = 0;
  let scans = 0;
  while (at < bytes.length) {
    if (bytes[at] !== 0xff) return null;
    while (bytes[at + 1] === 0xff) at += 1;
    const marker = bytes[at + 1];
    if (marker === undefined) return null;
    if (marker === 0xd9) return frames > 0 && scans > 0 && at + 2 === bytes.length ? new Uint8Array([...out, 0xff, 0xd9]) : null;
    if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) return null;
    if (at + 4 > bytes.length) return null;
    const length = (bytes[at + 2]! << 8) | bytes[at + 3]!;
    if (length < 2 || at + 2 + length > bytes.length) return null;
    const segmentEnd = at + 2 + length;
    if (JPEG_KEPT_SEGMENTS.has(marker)) {
      if (marker !== 0xc4 && marker !== 0xdb && marker !== 0xdd) {
        frames += 1;
        // A frame's height of 0 is defined by a DNL segment after the first scan, and DNL is not kept: a file that needs it is held, not drawn differently.
        if (length < 8 || ((bytes[at + 5]! << 8) | bytes[at + 6]!) === 0) return null;
      }
      for (let copy = at; copy < segmentEnd; copy += 1) out.push(bytes[copy]!);
    } else if (marker === 0xda) {
      scans += 1;
      for (let copy = at; copy < segmentEnd; copy += 1) out.push(bytes[copy]!);
    }
    at = segmentEnd;
    if (marker === 0xda) {
      // Entropy-coded data: stuffed 0xFF00 stays, 0xFF fill is dropped, a restart marker stays, any other marker ends the scan.
      for (;;) {
        if (at >= bytes.length) return null;
        if (bytes[at] !== 0xff) { out.push(bytes[at]!); at += 1; continue; }
        let next = at + 1;
        while (bytes[next] === 0xff) next += 1;
        const following = bytes[next];
        if (following === undefined) return null;
        if (following === 0x00) { out.push(0xff, 0x00); at = next + 1; continue; }
        if (following >= 0xd0 && following <= 0xd7) { out.push(0xff, following); at = next + 1; continue; }
        at = next - 1;
        break;
      }
    }
  }
  return null;
}

/** A WebP reduced to its still image chunks (VP8, VP8L, VP8X with its metadata flags cleared, ALPH), with the RIFF size rewritten. Animated files are held. */
function canonicalWebp(bytes: Uint8Array): Uint8Array | null {
  if (bytes.length < 20 || ascii(bytes, 0, 4) !== "RIFF" || ascii(bytes, 8, 12) !== "WEBP" || u32le(bytes, 4) !== bytes.length - 8) return null;
  const chunks: Uint8Array[] = [];
  let at = 12;
  let first = true;
  let image = false;
  while (at + 8 <= bytes.length) {
    const type = ascii(bytes, at, at + 4);
    const length = u32le(bytes, at + 4);
    const end = at + 8 + length + (length % 2);
    if (end > bytes.length) return null;
    if (first && type !== "VP8 " && type !== "VP8L" && type !== "VP8X") return null;
    first = false;
    if (type === "ANIM" || type === "ANMF") return null;
    if (type === "VP8X") {
      if (length !== 10 || (bytes[at + 8]! & 0x02) !== 0) return null;
      const header = bytes.slice(at, end);
      header[8] = header[8]! & ~(0x20 | 0x08 | 0x04);
      chunks.push(header);
    } else if (type === "VP8 " || type === "VP8L") { chunks.push(bytes.subarray(at, end)); image = true; }
    else if (type === "ALPH") chunks.push(bytes.subarray(at, end));
    at = end;
  }
  if (!image || at !== bytes.length) return null;
  const body = concat(chunks);
  return concat([new Uint8Array([0x52, 0x49, 0x46, 0x46, ...le32(4 + body.length), 0x57, 0x45, 0x42, 0x50]), body]);
}

/** The canonical bytes of an image the studio keeps (png, jpeg or webp), or null when the body is not a well-formed, still image of that type. */
export function canonicalImage(mediaType: string, bytes: Uint8Array): Uint8Array | null {
  switch (mediaType) {
    case "image/png": return canonicalPng(bytes);
    case "image/jpeg": return canonicalJpeg(bytes);
    case "image/webp": return canonicalWebp(bytes);
    default: return null;
  }
}

/** Whether `bytes` are, exactly, what the studio keeps for `mediaType`: an image already in canonical form, or a recording or JSON by its start. */
export function bytesMatchMediaType(mediaType: string, bytes: Uint8Array): boolean {
  switch (mediaType) {
    case "image/png":
    case "image/jpeg":
    case "image/webp": {
      const canonical = canonicalImage(mediaType, bytes);
      return canonical !== null && canonical.length === bytes.length && canonical.every((byte, at) => byte === bytes[at]);
    }
    case "audio/wav": return bytes.length >= 12 && ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 12) === "WAVE";
    case "audio/mpeg": return ascii(bytes, 0, 3) === "ID3" || (bytes[0] === 0xff && ((bytes[1] ?? 0) & 0xe0) === 0xe0);
    case "audio/mp4":
    case "video/mp4": return bytes.length >= 12 && ascii(bytes, 4, 8) === "ftyp";
    case "application/json":
      try { JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); return true; } catch { return false; }
    default: return false;
  }
}
