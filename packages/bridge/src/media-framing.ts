import { createHash } from "node:crypto";
import { once } from "node:events";
import { createReadStream, createWriteStream } from "node:fs";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { AssemblyOutcome } from "../../core/src/ports.ts";
import { isRecord } from "./validation.ts";

const MAX_FILE_BYTES = 2 * 1024 * 1024 * 1024;
const MAX_TOTAL_BYTES = 4 * 1024 * 1024 * 1024;
const MAX_FILES = 256;
const DIGEST = /^sha256:[0-9a-f]{64}$/;

function isAssemblyOutcome(value: unknown): value is AssemblyOutcome {
 if (!isRecord(value)) return false;
 const integer = (n: unknown) => Number.isSafeInteger(n) && Number(n) >= 0;
 const digest = (v: unknown) => typeof v === "string" && DIGEST.test(v);
 if (value.kind === "incomplete") return Array.isArray(value.missing) && value.missing.every(v => typeof v === "string") && Array.isArray(value.stale) && value.stale.every(v => typeof v === "string");
 if (value.kind === "talk_over") return Array.isArray(value.conflicts) && value.conflicts.every(v => isRecord(v) && typeof v.first === "string" && typeof v.second === "string" && integer(v.startFrame) && integer(v.endFrame) && integer(v.overlapFrames));
 if (value.kind !== "rendered" || !digest(value.digest) || !integer(value.frames) || value.frames === 0 || !Array.isArray(value.speech) || !Array.isArray(value.shotBoundaries) || !value.shotBoundaries.every(integer) || !isRecord(value.cadence) || !integer(value.cadence.establishFrames) || !integer(value.cadence.resolveFrames)) return false;
 if (!value.speech.every(v => isRecord(v) && typeof v.id === "string" && (typeof v.speakerId === "string" || v.speakerId === null) && (v.source === "cue" || v.source === "native") && integer(v.startFrame) && integer(v.endFrame) && (v.text === undefined || typeof v.text === "string"))) return false;
 if (value.composite !== undefined && !digest(value.composite)) return false;
 if (value.timelineBundle !== undefined && (!isRecord(value.timelineBundle) || !digest(value.timelineBundle.contentDigest) || !digest(value.timelineBundle.archiveDigest) || typeof value.timelineBundle.directory !== "string")) return false;
 return true;
}

export interface ConstituentFile {
 readonly digest: string;
 readonly path: string;
 readonly size: number;
}

/**
 * Frame a series of constituent files onto a writable stream:
 * [4-byte uint32BE: digest length]
 * [digest UTF-8 bytes]
 * [8-byte uint64BE: payload length]
 * [payload bytes...]
 */
export async function writeFramedMediaStream(
 files: readonly ConstituentFile[],
 destination: Writable
): Promise<void> {
 if (files.length > MAX_FILES) throw new Error("Too many framed files");
 let total = 0;
 for (const file of files) {
  if (!DIGEST.test(file.digest) || !Number.isSafeInteger(file.size) || file.size < 1 || file.size > MAX_FILE_BYTES || (total += file.size) > MAX_TOTAL_BYTES) throw new Error("Invalid framed file");
  const digestBuf = Buffer.from(file.digest, "utf8");
  const header = Buffer.alloc(4 + digestBuf.length + 8);
  header.writeUInt32BE(digestBuf.length, 0);
  digestBuf.copy(header, 4);
  header.writeBigUInt64BE(BigInt(file.size), 4 + digestBuf.length);
  if (!destination.write(header)) await once(destination, "drain");

  const source = createReadStream(file.path);
  await pipeline(source, destination, { end: false });
 }
}

export function writeFramedOutcome(outcome: AssemblyOutcome, destination: Writable): void {
 const jsonBuf = Buffer.from(JSON.stringify(outcome), "utf8");
 const lenBuf = Buffer.alloc(4);
 lenBuf.writeUInt32BE(jsonBuf.length, 0);
 destination.write(lenBuf);
 destination.write(jsonBuf);
}

export class FramedMediaStreamParser {
 private buffer: Buffer = Buffer.alloc(0);

 constructor(private readonly source: Readable) { }

 private isSourceTerminated(): boolean {
  return this.source.closed || this.source.destroyed || this.source.readableEnded;
 }

 assertNoTrailingBytes(): void {
  if (this.buffer.length > 0) {
   throw new Error(`Unexpected trailing bytes in framed stream buffer: ${this.buffer.length} bytes`);
  }
  const extra = this.source.read() as Buffer | null;
  if (extra !== null && extra.length > 0) {
   throw new Error(`Unexpected trailing bytes on framed stream: ${extra.length} bytes`);
  }
 }

 async getExactBytes(needed: number): Promise<Buffer> {
  while (this.buffer.length < needed) {
   const chunk = this.source.read() as Buffer | null;
   if (chunk !== null) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
   } else {
    if (this.isSourceTerminated()) {
     throw new Error("Stream ended prematurely while reading framed media");
    }
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    const onReadable = () => {
     cleanup();
     resolve();
    };
    const onEnd = () => {
     cleanup();
     reject(new Error("Stream ended prematurely while reading framed media"));
    };
    const onError = (err: Error) => {
     cleanup();
     reject(err);
    };
    const onClose = () => {
     cleanup();
     reject(new Error("Stream closed prematurely while reading framed media"));
    };
    const cleanup = () => {
     this.source.off("readable", onReadable);
     this.source.off("end", onEnd);
     this.source.off("error", onError);
     this.source.off("close", onClose);
    };
    this.source.once("readable", onReadable);
    this.source.once("end", onEnd);
    this.source.once("error", onError);
    this.source.once("close", onClose);
    await promise;
   }
  }
  const slice = Buffer.from(this.buffer.subarray(0, needed));
  this.buffer = Buffer.from(this.buffer.subarray(needed));
  return slice;
 }

 async readOutcome(): Promise<AssemblyOutcome> {
  const lenBuf = await this.getExactBytes(4);
  const len = lenBuf.readUInt32BE(0);
  if (len < 1 || len > 1024 * 1024) throw new Error("Invalid outcome payload size");
  const jsonBuf = await this.getExactBytes(len);
  const result: unknown = JSON.parse(jsonBuf.toString("utf8"));
  if (!isAssemblyOutcome(result)) throw new Error("Invalid assembly outcome");
  return result;
 }

 private async pipeExactBytesToFile(needed: bigint, destPath: string, expectedDigest: string): Promise<void> {
  const hash = createHash("sha256");
  const out = createWriteStream(destPath, { mode: 0o600, flags: "wx" });
  let remaining = needed;

  while (remaining > 0n) {
   if (this.buffer.length > 0) {
    const toTake = Number(remaining < BigInt(this.buffer.length) ? remaining : BigInt(this.buffer.length));
    const chunk = Buffer.from(this.buffer.subarray(0, toTake));
    this.buffer = Buffer.from(this.buffer.subarray(toTake));
    hash.update(chunk);
    if (!out.write(chunk)) await once(out, "drain");
    remaining -= BigInt(toTake);
   } else {
    const chunk = this.source.read() as Buffer | null;
    if (chunk !== null) {
     const toTake = Number(remaining < BigInt(chunk.length) ? remaining : BigInt(chunk.length));
     const sub = Buffer.from(chunk.subarray(0, toTake));
     hash.update(sub);
     if (!out.write(sub)) await once(out, "drain");
     remaining -= BigInt(toTake);
     if (toTake < chunk.length) {
      this.buffer = Buffer.from(chunk.subarray(toTake));
     }
    } else {
     if (this.isSourceTerminated()) {
      throw new Error("Stream ended while reading payload bytes");
     }
     const { promise, resolve, reject } = Promise.withResolvers<void>();
     const onReadable = () => {
      cleanup();
      resolve();
     };
     const onEnd = () => {
      cleanup();
      reject(new Error("Stream ended while reading payload bytes"));
     };
     const onError = (err: Error) => {
      cleanup();
      reject(err);
     };
     const onClose = () => {
      cleanup();
      reject(new Error("Stream closed while reading payload bytes"));
     };
     const cleanup = () => {
      this.source.off("readable", onReadable);
      this.source.off("end", onEnd);
      this.source.off("error", onError);
      this.source.off("close", onClose);
     };
     this.source.once("readable", onReadable);
     this.source.once("end", onEnd);
     this.source.once("error", onError);
     this.source.once("close", onClose);
     await promise;
    }
   }
  }

  const { promise, resolve, reject } = Promise.withResolvers<void>();
  out.once("error", reject);
  out.end(() => {
   const computed = `sha256:${hash.digest("hex")}`;
   if (computed !== expectedDigest) reject(new Error(`Framed constituent digest mismatch: expected ${expectedDigest}, computed ${computed}`));
   else resolve();
  });
  await promise;
 }

 async readFiles(targetDir: string, expectedCount: number): Promise<Map<string, string>> {
  if (!Number.isSafeInteger(expectedCount) || expectedCount < 0 || expectedCount > MAX_FILES) throw new Error("Invalid framed file count");
  let total = 0;
  const result = new Map<string, string>();
  for (let i = 0; i < expectedCount; i++) {
   const lenBuf = await this.getExactBytes(4);
   const digestLen = lenBuf.readUInt32BE(0);
   if (digestLen < 1 || digestLen > 256) throw new Error(`Invalid digest length: ${digestLen}`);

   const digestBuf = await this.getExactBytes(digestLen);
   const digest = digestBuf.toString("utf8");
   if (!DIGEST.test(digest) || result.has(digest)) throw new Error("Invalid or duplicate framed digest");

   const sizeBuf = await this.getExactBytes(8);
   const payloadSize = sizeBuf.readBigUInt64BE(0);
   if (payloadSize < 1n || payloadSize > BigInt(MAX_FILE_BYTES) || (total += Number(payloadSize)) > MAX_TOTAL_BYTES) throw new Error("Framed file exceeds limit");

   const filePath = join(targetDir, digest.slice(7));

   await this.pipeExactBytesToFile(payloadSize, filePath, digest);
   result.set(digest, filePath);
  }
  return result;
 }
}

export async function readFramedMediaStream(
 source: Readable,
 targetDir: string,
 expectedCount: number
): Promise<Map<string, string>> {
 const parser = new FramedMediaStreamParser(source);
 return await parser.readFiles(targetDir, expectedCount);
}
