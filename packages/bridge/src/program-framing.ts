import { createHash } from "node:crypto";
import { open } from "node:fs/promises";
import type { Readable, Writable } from "node:stream";
import { validateStudioProgramOutcome, type StudioProgramOutcome } from "../../core/src/studio/program-render.ts";
import type { FramedMediaStreamParser } from "./media-framing.ts";
import { ASSEMBLY_METADATA_LIMIT, ASSEMBLY_TIMEOUT_MS } from "./sandbox-launch.ts";

/**
 * The wire of POST /program (L-EDIT 5.5), shared by the worker, its child program.ts, the client and the local runner.
 *
 * A frame is a uint32 BE digest length (71), the digest `sha256:<64 hex>`, a uint64 BE size, then the bytes. The request
 * body is the plan frame (digest = planDigest, bytes = the canonical plan JSON), then one frame per input. The response is
 * the outcome (a uint32 BE length, then its JSON), then one frame per output in outcome order. A refusal is an outcome
 * with no output frames.
 */
export const PROGRAM_INPUT_COUNT = 256;
export const PROGRAM_INPUT_BYTES = 4 * 1024 * 1024 * 1024;
export const PROGRAM_FILE_BYTES = 2 * 1024 * 1024 * 1024;
export const PROGRAM_PLAN_BYTES = 8 * 1024 * 1024;
export const PROGRAM_OUTCOME_BYTES = 8 * 1024 * 1024;
export const PROGRAM_RESPONSE_BYTES = 2 * 1024 * 1024 * 1024;
/** The render budget of one request. It ends 60 seconds before the request limit, so the child can report its own timeout. */
export const PROGRAM_RENDER_MS = ASSEMBLY_TIMEOUT_MS - 60_000;

const DIGEST_LABEL_BYTES = 71;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const JOB_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const COPY_CHUNK_BYTES = 64 * 1024;

export type ProgramReason = NonNullable<StudioProgramOutcome["reason"]>;

export interface ProgramHeader {
  readonly jobId: string;
  readonly planDigest: string;
  readonly inputCount: number;
}

export interface FrameHead {
  readonly digest: string;
  readonly bytes: number;
}

export function sha256Digest(bytes: Uint8Array): string {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (typeof value !== "object" || value === null) return value;
  const sorted = Object.entries(value).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  return Object.fromEntries(sorted.map(([key, item]) => [key, sortKeys(item)]));
}

/** The plan's canonical JSON: object keys sorted at every depth, `undefined` fields omitted. planDigest is sha256 of these bytes. */
export function programPlanBytes(plan: unknown): Buffer {
  return Buffer.from(JSON.stringify(sortKeys(plan)), "utf8");
}

/** The registry's ffmpeg version, the one an outcome records. */
export function ffmpegVersionOf(registry: { readonly byId: Readonly<Record<string, { readonly version: string }>> }): string {
  const version = registry.byId.ffmpeg?.version;
  if (!version) throw new Error("the tool registry has no ffmpeg version");
  return version;
}

export function encodeProgramHeader(header: ProgramHeader): string {
  return Buffer.from(JSON.stringify({ jobId: header.jobId, planDigest: header.planDigest, inputCount: header.inputCount }), "utf8").toString("base64url");
}

/** The x-backlot-program header, or null when it is not one. A null header is a malformed request, not a refusal. */
export function decodeProgramHeader(value: unknown): ProgramHeader | null {
  if (typeof value !== "string" || value.length < 1 || value.length > ASSEMBLY_METADATA_LIMIT || !/^[A-Za-z0-9_-]+$/.test(value)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as unknown;
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const jobId: unknown = "jobId" in parsed ? parsed.jobId : undefined;
  const planDigest: unknown = "planDigest" in parsed ? parsed.planDigest : undefined;
  const inputCount: unknown = "inputCount" in parsed ? parsed.inputCount : undefined;
  if (typeof jobId !== "string" || !JOB_ID.test(jobId)) return null;
  if (typeof planDigest !== "string" || !DIGEST.test(planDigest)) return null;
  if (typeof inputCount !== "number" || !Number.isSafeInteger(inputCount) || inputCount < 0) return null;
  return { jobId, planDigest, inputCount };
}

/** The prefix that announces `bytes` bytes under `digest`. */
export function frameHead(digest: string, bytes: number): Buffer {
  const label = Buffer.from(digest, "utf8");
  const head = Buffer.alloc(4 + label.length + 8);
  head.writeUInt32BE(label.length, 0);
  label.copy(head, 4);
  head.writeBigUInt64BE(BigInt(bytes), 4 + label.length);
  return head;
}

/** Reads one frame's prefix. The caller checks it before any of the frame's bytes are read. */
export async function readFrameHead(parser: FramedMediaStreamParser): Promise<FrameHead> {
  const labelLength = (await parser.getExactBytes(4)).readUInt32BE(0);
  if (labelLength !== DIGEST_LABEL_BYTES) throw new Error("a frame does not carry a sha256 digest");
  const digest = (await parser.getExactBytes(labelLength)).toString("utf8");
  if (!DIGEST.test(digest)) throw new Error("a frame carries an invalid digest");
  const bytes = (await parser.getExactBytes(8)).readBigUInt64BE(0);
  if (bytes > BigInt(PROGRAM_FILE_BYTES)) throw new Error("a frame exceeds the file limit");
  return { digest, bytes: Number(bytes) };
}

/** Copies a frame's bytes into a new private file, then checks the digest. The caller removes the file with its directory. */
export async function copyFrameBody(parser: FramedMediaStreamParser, frame: FrameHead, path: string): Promise<void> {
  const hash = createHash("sha256");
  const file = await open(path, "wx", 0o600);
  try {
    let left = frame.bytes;
    while (left > 0) {
      const chunk = await parser.getExactBytes(Math.min(left, COPY_CHUNK_BYTES));
      hash.update(chunk);
      await file.writeFile(chunk);
      left -= chunk.length;
    }
  } finally {
    await file.close();
  }
  if (`sha256:${hash.digest("hex")}` !== frame.digest) throw new Error("a frame's bytes do not match its digest");
}

/** After the last frame the stream ends. Bytes after it make the request malformed. */
export async function finishFrames(parser: FramedMediaStreamParser, source: Readable): Promise<void> {
  parser.assertNoTrailingBytes();
  try {
    for await (const chunk of source) {
      if (Buffer.byteLength(chunk) !== 0) throw new Error("bytes follow the last frame");
    }
  } catch (error) {
    // Bun may report a closed stdin pipe as premature after its exact bytes were read.
    if (source !== process.stdin || !source.closed || !(error instanceof Error) || !("code" in error) || error.code !== "ERR_STREAM_PREMATURE_CLOSE") throw error;
  }
}

/** The outcome frame: a uint32 BE length, then the outcome's JSON. */
export function programOutcomeFrame(outcome: StudioProgramOutcome): Buffer {
  const json = Buffer.from(JSON.stringify(outcome), "utf8");
  if (json.length < 1 || json.length > PROGRAM_OUTCOME_BYTES) throw new Error("a program outcome exceeds its size limit");
  const length = Buffer.alloc(4);
  length.writeUInt32BE(json.length, 0);
  return Buffer.concat([length, json]);
}

export function writeFramedProgramOutcome(outcome: StudioProgramOutcome, destination: Writable): void {
  destination.write(programOutcomeFrame(outcome));
}

export async function readFramedProgramOutcome(parser: FramedMediaStreamParser): Promise<StudioProgramOutcome> {
  const length = (await parser.getExactBytes(4)).readUInt32BE(0);
  if (length < 1 || length > PROGRAM_OUTCOME_BYTES) throw new Error("a program outcome size is outside its limit");
  const checked = validateStudioProgramOutcome(JSON.parse((await parser.getExactBytes(length)).toString("utf8")) as unknown);
  if (!checked.valid) throw new Error("a program outcome does not satisfy its schema");
  return checked.value;
}

/** An outcome for a render that did not run. The version is the registry's, the tool that would have run. */
export function programOutcome(init: {
  readonly status: "refused" | "failed";
  readonly reason: ProgramReason;
  readonly detail: string;
  readonly ffmpegVersion: string;
  readonly wallMs: number;
}): StudioProgramOutcome {
  return {
    schemaVersion: 1, status: init.status, reason: init.reason, detail: init.detail.slice(0, 500),
    outputs: [], facts: null, measurements: [], probes: [], silences: [],
    tool: { name: "ffmpeg", version: init.ffmpegVersion }, wallMs: init.wallMs,
  };
}
