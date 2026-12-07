import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import * as yauzl from "yauzl";

async function readAt(file: FileHandle, position: number, length: number): Promise<Buffer> {
 const bytes = Buffer.alloc(length);
 let done = 0;
 while (done < length) {
  const result = await file.read(bytes, done, length - done, position + done);
  if (!result.bytesRead) throw new Error("Truncated package structure");
  done += result.bytesRead;
 }
 return bytes;
}

/** Require the local records, central directory and data descriptors to describe
 * one contiguous, unambiguous ZIP. The strict format accepts no comments,
 * extra fields or ZIP64, none of which this bounded package format needs. */
export async function validateZipLayout(path: string, size: number, entries: readonly yauzl.Entry[]): Promise<void> {
 const file = await open(path, "r");
 try {
  if (size < 22) throw new Error("Truncated package directory");
  const end = await readAt(file, size - 22, 22);
  if (end.readUInt32LE(0) !== 0x06054b50 || end.readUInt16LE(4) !== 0 || end.readUInt16LE(6) !== 0 || end.readUInt16LE(8) !== entries.length || end.readUInt16LE(10) !== entries.length || end.readUInt16LE(20) !== 0) throw new Error("Invalid package end record");
  const centralSize = end.readUInt32LE(12), centralStart = end.readUInt32LE(16);
  if (centralStart + centralSize !== size - 22) throw new Error("Invalid package directory extent");
  let centralCursor = centralStart;
  for (const entry of entries) {
   if (centralCursor + 46 > size - 22) throw new Error("Truncated package central directory");
   const record = await readAt(file, centralCursor, 46);
   const nameLength = record.readUInt16LE(28), extraLength = record.readUInt16LE(30), commentLength = record.readUInt16LE(32);
   if (record.readUInt32LE(0) !== 0x02014b50 || record.readUInt16LE(8) !== entry.generalPurposeBitFlag || record.readUInt16LE(10) !== entry.compressionMethod || record.readUInt32LE(16) !== entry.crc32 || record.readUInt32LE(20) !== entry.compressedSize || record.readUInt32LE(24) !== entry.uncompressedSize || extraLength !== 0 || commentLength !== 0 || record.readUInt16LE(34) !== 0 || record.readUInt32LE(38) !== entry.externalFileAttributes || record.readUInt32LE(42) !== entry.relativeOffsetOfLocalHeader || nameLength !== Buffer.byteLength(entry.fileName) || centralCursor + 46 + nameLength > size - 22) throw new Error("Invalid package central record");
   if (!(await readAt(file, centralCursor + 46, nameLength)).equals(Buffer.from(entry.fileName, "utf8"))) throw new Error("Package central filename mismatch");
   centralCursor += 46 + nameLength;
  }
  if (centralCursor !== size - 22) throw new Error("Package central directory has gaps");
  const ranges: Array<{ start: number; end: number }> = [];
  for (const entry of entries) {
   const start = entry.relativeOffsetOfLocalHeader;
   if (!Number.isSafeInteger(start) || start < 0 || start + 30 > centralStart || entry.extraFields.length !== 0 || entry.fileComment) throw new Error("Invalid package local header");
   const header = await readAt(file, start, 30);
   const flags = header.readUInt16LE(6), method = header.readUInt16LE(8), crc = header.readUInt32LE(14), compressed = header.readUInt32LE(18), uncompressed = header.readUInt32LE(22), nameLength = header.readUInt16LE(26), extraLength = header.readUInt16LE(28);
   if (header.readUInt32LE(0) !== 0x04034b50 || flags !== entry.generalPurposeBitFlag || method !== entry.compressionMethod || extraLength !== 0 || nameLength !== Buffer.byteLength(entry.fileName) || start + 30 + nameLength > centralStart) throw new Error("Package local header mismatch");
   const name = await readAt(file, start + 30, nameLength);
   if (!name.equals(Buffer.from(entry.fileName, "utf8"))) throw new Error("Package local filename mismatch");
   const descriptor = (flags & 8) !== 0;
   if (descriptor ? !((crc === 0 || crc === entry.crc32) && (compressed === 0 || compressed === entry.compressedSize) && (uncompressed === 0 || uncompressed === entry.uncompressedSize)) : crc !== entry.crc32 || compressed !== entry.compressedSize || uncompressed !== entry.uncompressedSize) throw new Error("Package local sizes or CRC mismatch");
   const dataEnd = start + 30 + nameLength + entry.compressedSize;
   let recordEnd = dataEnd;
   if (descriptor) {
    if (dataEnd + 12 > centralStart) throw new Error("Truncated package data descriptor");
    const first = await readAt(file, dataEnd, 4), signature = first.readUInt32LE(0) === 0x08074b50;
    const length = signature ? 16 : 12;
    if (dataEnd + length > centralStart) throw new Error("Truncated package data descriptor");
    const data = await readAt(file, dataEnd, length), offset = signature ? 4 : 0;
    if (data.readUInt32LE(offset) !== entry.crc32 || data.readUInt32LE(offset + 4) !== entry.compressedSize || data.readUInt32LE(offset + 8) !== entry.uncompressedSize) throw new Error("Package data descriptor mismatch");
    recordEnd += length;
   }
   if (recordEnd > centralStart) throw new Error("Package entry overlaps central directory");
   ranges.push({ start, end: recordEnd });
  }
  ranges.sort((a, b) => a.start - b.start);
  let cursor = 0;
  for (const range of ranges) { if (range.start !== cursor || range.end <= range.start) throw new Error("Package local entries overlap or contain gaps"); cursor = range.end; }
  if (cursor !== centralStart) throw new Error("Package directory is not contiguous");
 } finally { await file.close(); }
}

/** Read bounded entries without extracting archive paths to disk. */
export async function readZipEntries(
 path: string,
 expectedDigest: string,
 options: { readonly maxArchiveBytes: number; readonly maxEntries: number; readonly maxEntryBytes: number; readonly maxTotalBytes: number; readonly maxExpansionRatio: number; readonly collect: Readonly<Record<string, number>> },
): Promise<readonly { readonly name: string; readonly bytes: number; readonly digest: string; readonly content?: Buffer }[]> {
 const hash = createHash("sha256"); let archiveBytes = 0;
 for await (const chunk of createReadStream(path)) {
  archiveBytes += chunk.length;
  if (archiveBytes > options.maxArchiveBytes) throw new Error("Archive exceeds byte limit");
  hash.update(chunk);
 }
 if (archiveBytes < 1 || `sha256:${hash.digest("hex")}` !== expectedDigest) throw new Error("Archive digest mismatch");
 const archive = await yauzl.openPromise(path, { lazyEntries: true, autoClose: false, strictFileNames: true, validateEntrySizes: true });
 try {
  const entries: yauzl.Entry[] = [], names = new Set<string>(); let total = 0;
  for await (const entry of archive.eachEntry()) {
   const name = entry.fileName, mode = (entry.externalFileAttributes >>> 16) & 0xffff, kind = mode & 0o170000;
   if (entries.length >= options.maxEntries || !name || name.startsWith("/") || name.includes("\\") || name.split("/").some((part) => part === ".." || !part) || names.has(name)) throw new Error("Unsafe or duplicate archive entry");
   if ((kind !== 0 && kind !== 0o100000) || (entry.generalPurposeBitFlag & 0x2041) !== 0 || ![0, 8].includes(entry.compressionMethod)) throw new Error("Unsafe archive entry type");
   if (!Number.isSafeInteger(entry.uncompressedSize) || entry.uncompressedSize < 1 || entry.uncompressedSize > options.maxEntryBytes || !Number.isSafeInteger(entry.compressedSize) || entry.compressedSize < 1 || entry.uncompressedSize > entry.compressedSize * options.maxExpansionRatio) throw new Error("Archive entry exceeds expansion limit");
   total += entry.uncompressedSize;
   if (!Number.isSafeInteger(total) || total > options.maxTotalBytes) throw new Error("Archive total exceeds byte limit");
   names.add(name); entries.push(entry);
  }
  await validateZipLayout(path, archiveBytes, entries);
  const crcTable = Uint32Array.from({ length: 256 }, (_, index) => {
   let crc = index;
   for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (-(crc & 1) & 0xedb88320);
   return crc >>> 0;
  });
  const result: { name: string; bytes: number; digest: string; content?: Buffer }[] = [];
  for (const entry of entries) {
   const stream = await archive.openReadStreamPromise(entry), digest = createHash("sha256"), chunks: Buffer[] = [];
   const collectLimit = Object.hasOwn(options.collect, entry.fileName) ? options.collect[entry.fileName] : undefined;
   let size = 0, crc = 0xffffffff;
   for await (const chunk of stream) {
    const bytes = Buffer.from(chunk); size += bytes.length;
    if (size > entry.uncompressedSize || (collectLimit !== undefined && size > collectLimit)) { stream.destroy(); throw new Error("Archive entry exceeds declared size"); }
    for (const byte of bytes) crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 0xff]!;
    digest.update(bytes); if (collectLimit !== undefined) chunks.push(bytes);
   }
   if (size !== entry.uncompressedSize || ((crc ^ 0xffffffff) >>> 0) !== (entry.crc32 >>> 0)) throw new Error("Archive entry size or CRC mismatch");
   result.push({ name: entry.fileName, bytes: size, digest: `sha256:${digest.digest("hex")}`, ...(collectLimit !== undefined ? { content: Buffer.concat(chunks) } : {}) });
  }
  return result;
 } finally { archive.close(); }
}
