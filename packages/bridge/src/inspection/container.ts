import { open } from "node:fs/promises";

const MAX_METADATA = 16 * 1024 * 1024;
const MAX_BOXES = 100_000;
const CONTAINERS: Record<string, true> = { moov: true, trak: true, mdia: true, minf: true, dinf: true };
const FORBIDDEN: Record<string, true> = { alis: true, rdrf: true, rmra: true, cmov: true, meta: true, iloc: true, iinf: true };

/** Inspect the small metadata tree without reading video payloads. Only
 * self-contained URL data references are supported. This is a format check,
 * not an OS sandbox for an untrusted decoder. */
export async function validateContainer(path: string, fileSize: number): Promise<void> {
 const handle = await open(path, "r");
 try {
  async function readExact(position: number, size: number): Promise<Buffer> {
   const buffer = Buffer.alloc(size);
   const { bytesRead } = await handle.read(buffer, 0, size, position);
   if (bytesRead !== size) throw new Error("Truncated ISO-BMFF metadata");
   return buffer;
  }
  let offset = 0;
  let boxes = 0;
  let foundFtyp = false;
  let foundMoov = false;
  while (offset < fileSize) {
   if (++boxes > MAX_BOXES || fileSize - offset < 8) throw new Error("Invalid ISO-BMFF box layout");
   const header = await readExact(offset, 8);
   let length = header.readUInt32BE(0);
   const type = header.toString("latin1", 4, 8);
   let headerSize = 8;
   if (length === 1) {
    const extended = (await readExact(offset + 8, 8)).readBigUInt64BE();
    if (extended > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("Invalid ISO-BMFF box size");
    length = Number(extended);
    headerSize = 16;
   } else if (length === 0) length = fileSize - offset;
   if (length < headerSize || length > fileSize - offset) throw new Error("Invalid ISO-BMFF box size");
   if (offset === 0) {
    if (type !== "ftyp" || length < 16 || length > 4096 || (length - 16) % 4 !== 0) throw new Error("Unsupported media: expected an ISO-BMFF file starting with ftyp");
    foundFtyp = true;
   }
   if (Object.hasOwn(FORBIDDEN, type)) throw new Error(`Unsupported ISO-BMFF box: ${type}`);
   if (type === "moov") {
    if (foundMoov || length > MAX_METADATA) throw new Error("Invalid or oversized ISO-BMFF metadata");
    foundMoov = true;
    const data = await readExact(offset, length);
    function inspect(start: number, end: number, depth: number): void {
     if (depth > 8) throw new Error("ISO-BMFF nesting limit exceeded");
     let cursor = start;
     while (cursor < end) {
      if (++boxes > MAX_BOXES || end - cursor < 8) throw new Error("Invalid ISO-BMFF metadata box");
      let size = data.readUInt32BE(cursor);
      const name = data.toString("latin1", cursor + 4, cursor + 8);
      let headerBytes = 8;
      if (size === 1) {
       if (end - cursor < 16) throw new Error("Truncated extended ISO-BMFF box");
       const extended = data.readBigUInt64BE(cursor + 8);
       if (extended > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("Invalid ISO-BMFF metadata size");
       size = Number(extended);
       headerBytes = 16;
      } else if (size === 0) size = end - cursor;
      if (size < headerBytes || size > end - cursor) throw new Error("Invalid ISO-BMFF metadata size");
      const boxEnd = cursor + size;
      if (Object.hasOwn(FORBIDDEN, name)) throw new Error(`Unsupported ISO-BMFF box: ${name}`);
      if (Object.hasOwn(CONTAINERS, name)) inspect(cursor + headerBytes, boxEnd, depth + 1);
      if (name === "dref") {
       if (size < headerBytes + 8) throw new Error("Invalid data references");
       const count = data.readUInt32BE(cursor + headerBytes + 4);
       let entry = cursor + headerBytes + 8;
       if (count === 0 || count > MAX_BOXES) throw new Error("Invalid data references");
       for (let i = 0; i < count; i++) {
        if (boxEnd - entry < 12) throw new Error("Invalid data reference entry");
        const entrySize = data.readUInt32BE(entry);
        const entryType = data.toString("latin1", entry + 4, entry + 8);
        const versionFlags = data.readUInt32BE(entry + 8);
        if (entrySize !== 12 || entrySize > boxEnd - entry || entryType !== "url " || versionFlags !== 1) throw new Error("External ISO-BMFF data references are not supported");
        entry += entrySize;
       }
       if (entry !== boxEnd) throw new Error("Invalid data reference entries");
      }
      cursor = boxEnd;
     }
    }
    inspect(headerSize, data.length, 0);
   }
   offset += length;
  }
  if (!foundFtyp || !foundMoov) throw new Error("Missing ISO-BMFF metadata");
 } finally { await handle.close(); }
}
