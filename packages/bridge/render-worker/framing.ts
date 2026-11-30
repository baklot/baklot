import { createHash } from "node:crypto";
import { open } from "node:fs/promises";
import { Readable, Writable } from "node:stream";
import { ACCEPT_TRAILERS_HEADER } from "../src/http2-trailers.ts";
import { FramedMediaStreamParser, writeFramedMediaStream, type ConstituentFile } from "../src/media-framing.ts";

export const RENDER_METADATA_LIMIT = 16_384;
export const RENDER_OUTCOME_LIMIT = 1024 * 1024;
export const RENDER_FILE_LIMIT = 512 * 1024 * 1024;
export const RENDER_TOTAL_LIMIT = 1024 * 1024 * 1024;
export const RENDER_FILE_COUNT = 16;
/** The request header that carries the render job (base64url JSON), and the response header that answers it with the digest of that value. The server, the client and the canary all read these names here. */
export const RENDER_JOB_HEADER = "x-backlot-render";
export const RENDER_DIGEST_HEADER = "x-backlot-render-request-digest";

/**
 * The one request RenderWorkerClient and the render canary send to POST /render. Both build it here so they cannot drift: the
 * `te: trailers` header is what makes Cloud Run's front end deliver the worker's `x-backlot-status` trailer.
 */
export function renderRequestHeaders(token: string, job: string): Record<string, string> {
  return { ":method": "POST", ":path": "/render", authorization: `Bearer ${token}`, "content-type": "application/octet-stream", [RENDER_JOB_HEADER]: job, ...ACCEPT_TRAILERS_HEADER };
}

export interface RenderFrame {
  readonly digest: string;
  readonly bytes: number;
}

/** Read exactly the declared frame, checking its header before allocating or writing its body. */
export async function readRenderFrame(parser: FramedMediaStreamParser, expected: RenderFrame, path: string): Promise<void> {
  if (!/^sha256:[a-f0-9]{64}$/.test(expected.digest) || !Number.isSafeInteger(expected.bytes) || expected.bytes < 1 || expected.bytes > RENDER_FILE_LIMIT) throw new Error("invalid frame descriptor");
  const length = (await parser.getExactBytes(4)).readUInt32BE();
  if (length !== 71) throw new Error("invalid frame digest length");
  const digest = (await parser.getExactBytes(length)).toString("utf8");
  const bytes = (await parser.getExactBytes(8)).readBigUInt64BE();
  if (digest !== expected.digest || bytes !== BigInt(expected.bytes)) throw new Error("frame does not match its descriptor");
  const hash = createHash("sha256");
  const file = await open(path, "wx", 0o600);
  try {
    let left = expected.bytes;
    while (left > 0) {
      const chunk = await parser.getExactBytes(Math.min(left, 64 * 1024));
      hash.update(chunk);
      await file.writeFile(chunk);
      left -= chunk.length;
    }
  } finally { await file.close(); }
  if (`sha256:${hash.digest("hex")}` !== expected.digest) throw new Error("frame digest mismatch");
}

export async function finishRenderFrames(parser: FramedMediaStreamParser, source: Readable): Promise<void> {
  parser.assertNoTrailingBytes();
  try {
    for await (const chunk of source) if (Buffer.byteLength(chunk as Buffer) !== 0) throw new Error("trailing frame bytes");
  } catch (error) {
    // Bun may report a closed stdin pipe as premature after its exact bytes were read.
    if (source !== process.stdin || !source.closed || !(error instanceof Error) || !("code" in error) || error.code !== "ERR_STREAM_PREMATURE_CLOSE") throw error;
  }
}

export function writeRenderOutcome(outcome: unknown, destination: Writable): void {
  const bytes = Buffer.from(JSON.stringify(outcome));
  if (bytes.length < 1 || bytes.length > RENDER_OUTCOME_LIMIT) throw new Error("invalid render outcome size");
  const length = Buffer.alloc(4);
  length.writeUInt32BE(bytes.length);
  destination.write(length);
  destination.write(bytes);
}

export async function readRenderOutcome(parser: FramedMediaStreamParser): Promise<unknown> {
  const length = (await parser.getExactBytes(4)).readUInt32BE();
  if (length < 1 || length > RENDER_OUTCOME_LIMIT) throw new Error("invalid render outcome size");
  return JSON.parse((await parser.getExactBytes(length)).toString("utf8")) as unknown;
}

export async function writeRenderFiles(files: readonly ConstituentFile[], destination: Writable): Promise<void> {
  if (files.length > RENDER_FILE_COUNT || files.some(file => file.size < 1 || file.size > RENDER_FILE_LIMIT) || files.reduce((total, file) => total + file.size, 0) > RENDER_TOTAL_LIMIT) throw new Error("render outputs exceed their bounds");
  await writeFramedMediaStream(files, destination);
}
