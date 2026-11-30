import { deflateSync } from "node:zlib";

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (const byte of bytes) c = CRC_TABLE[(c ^ byte) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
/** A PNG with the given header and chunks. Every chunk carries its real checksum; the image data is a real, if tiny, zlib stream. */
export function pngWith(options: { readonly colourType?: number; readonly bitDepth?: number; readonly chunks?: readonly string[]; readonly truncateAt?: number; readonly omitIdat?: boolean; readonly padBytes?: number } = {}): Uint8Array {
  const chunk = (type: string, body: Uint8Array) => {
    const out = new Uint8Array(12 + body.length);
    const view = new DataView(out.buffer);
    view.setUint32(0, body.length);
    out.set(Array.from(type, (letter) => letter.charCodeAt(0)), 4);
    out.set(body, 8);
    view.setUint32(8 + body.length, crc32(out.subarray(4, 8 + body.length)));
    return out;
  };
  const header = new Uint8Array(13);
  new DataView(header.buffer).setUint32(0, 100); new DataView(header.buffer).setUint32(4, 60);
  header[8] = options.bitDepth ?? 8; header[9] = options.colourType ?? 2;
  const data = Uint8Array.from(deflateSync(new Uint8Array(1)));
  const parts = [Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a), chunk("IHDR", header), ...(options.chunks ?? []).map((type) => chunk(type, new Uint8Array(type === "iCCP" ? 40 : 4))), ...(options.padBytes === undefined ? [] : [chunk("tEXt", new Uint8Array(options.padBytes))]), ...(options.omitIdat ? [] : [chunk("IDAT", data)]), chunk("IEND", new Uint8Array(0))];
  const bytes = Uint8Array.from(parts.flatMap((part) => [...part]));
  return options.truncateAt === undefined ? bytes : bytes.slice(0, options.truncateAt);
}
