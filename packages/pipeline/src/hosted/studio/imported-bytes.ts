/**
 * What an imported file's bytes are, read from the bytes themselves.
 *
 * A record's kind and media type come from the earlier engine's registry or sidecar labels, which the importer cannot vouch for. A file is
 * kept as the type it claims only when its first bytes are that type's signature: an MP4 or a WAV labelled `image/png` is not an image, and is
 * named only (never stored, never served). Types without a signature check here are recordings, which stay held anyway (imported-recordings.ts).
 */

const startsWith = (bytes: Uint8Array, signature: readonly number[], at = 0): boolean => signature.every((byte, offset) => bytes[at + offset] === byte);
const ascii = (bytes: Uint8Array, from: number, to: number): string => String.fromCharCode(...bytes.slice(from, to));

/** Whether `bytes` carry the signature of `mediaType`, for the media types the studio keeps. Unknown types do not match. */
export function bytesMatchMediaType(mediaType: string, bytes: Uint8Array): boolean {
  switch (mediaType) {
    case "image/png": return startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    case "image/jpeg": return startsWith(bytes, [0xff, 0xd8, 0xff]);
    case "image/webp": return bytes.length >= 12 && ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 12) === "WEBP";
    case "audio/wav": return bytes.length >= 12 && ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 12) === "WAVE";
    case "audio/mpeg": return startsWith(bytes, [0x49, 0x44, 0x33]) || (bytes[0] === 0xff && ((bytes[1] ?? 0) & 0xe0) === 0xe0);
    case "audio/mp4":
    case "video/mp4": return bytes.length >= 12 && ascii(bytes, 4, 8) === "ftyp";
    case "application/json":
      try { JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); return true; } catch { return false; }
    default: return false;
  }
}
