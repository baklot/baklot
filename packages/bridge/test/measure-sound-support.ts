import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MEASURE_FORMAT, measureOutcomeSchema, type MeasureOutcome } from "../../pipeline/src/hosted/studio/instruments/media/wire.ts";
import { localInspectionRunner } from "../src/local-inspection.ts";

/** What the sound measurement tests share: bytes made by ffmpeg, and a request sent to the worker the way a local stack sends one. */

export const digestOf = (bytes: Uint8Array): string => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

/** Runs a tool and returns its stdout, failing loudly: a fixture that did not build must not become a silent pass. */
export function tool(executable: string, args: readonly string[]): Buffer {
 const result = spawnSync(executable, [...args], { maxBuffer: 256 * 1024 * 1024 });
 if (result.error || result.status !== 0) throw new Error(`${executable} ${args.join(" ")} failed: ${result.error?.message ?? result.stderr.toString("utf8")}`);
 return result.stdout;
}

/**
 * One FLAC made by ffmpeg from a lavfi graph (or a file, as `file:<path>`), as bytes: mono, 16 kHz, 16-bit unless told
 * otherwise. It is written to a file, never a pipe: a pipe cannot be seeked back to record the length, and a file whose
 * length is unknown is not one a sound measurement can read.
 */
export function flac(graph: string, options: { readonly seconds?: number; readonly filter?: string; readonly rate?: number } = {}): Buffer {
 const input = graph.startsWith("file:") ? ["-i", graph.slice(5)] : ["-f", "lavfi", "-i", graph];
 const directory = mkdtempSync(join(tmpdir(), "measure-sound-flac-"));
 try {
  const out = join(directory, "out.flac");
  tool("ffmpeg", [
   "-nostdin", "-v", "error", "-y", ...input,
   ...(options.seconds === undefined ? [] : ["-t", String(options.seconds)]),
   ...(options.filter === undefined ? [] : ["-af", options.filter]),
   "-ar", String(options.rate ?? 16000), "-ac", "1", "-c:a", "flac", out,
  ]);
  return readFileSync(out);
 } finally {
  rmSync(directory, { recursive: true, force: true });
 }
}

export interface RequestFile {
 readonly role: string;
 readonly bytes: Uint8Array;
 readonly mediaType: string;
 readonly label?: string;
}

export interface MeasureRequestOptions {
 readonly operation: string;
 readonly files: readonly RequestFile[];
 readonly input: unknown;
 readonly checks: readonly string[];
 readonly documents?: readonly string[];
 /** Environment for the decoder process, for example a HOME that holds the speech models. */
 readonly env?: Readonly<Record<string, string>>;
}

/** The framing wire.ts describes: a four byte length, the envelope's JSON, then each file's bytes in order. */
export function frameRequest(options: MeasureRequestOptions): Buffer {
 const envelope = Buffer.from(JSON.stringify({
  format: MEASURE_FORMAT, operation: options.operation,
  files: options.files.map((file) => ({ role: file.role, digest: digestOf(file.bytes), bytes: file.bytes.length, mediaType: file.mediaType, label: file.label ?? `${file.role} fixture` })),
  documents: options.documents ?? [], input: options.input, checks: options.checks,
 }));
 const head = Buffer.alloc(4);
 head.writeUInt32BE(envelope.length);
 return Buffer.concat([head, envelope, ...options.files.map((file) => Buffer.from(file.bytes))]);
}

/** Sends one measure request to the real decoder through localInspectionRunner and returns its answer, already checked against the wire schema. */
export async function measureOnHost(options: MeasureRequestOptions): Promise<MeasureOutcome> {
 const previous = { ...process.env };
 try {
  Object.assign(process.env, options.env ?? {});
  const answer = await localInspectionRunner()("measure", { operation: "measure" }, frameRequest(options));
  return measureOutcomeSchema.parse(JSON.parse(answer.toString("utf8")));
 } finally {
  for (const key of Object.keys(options.env ?? {})) {
   if (previous[key] === undefined) delete process.env[key];
   else process.env[key] = previous[key];
  }
 }
}

/** One check of a measured answer. */
export type MeasuredAnswer = Extract<MeasureOutcome, { kind: "measure" }>["checks"][number];

/** A measured answer's checks by id. */
export type MeasuredChecks = Readonly<Record<string, MeasuredAnswer>>;

/** The checks of a measured answer by id, failing when the worker answered unavailable. */
export function checksOf(outcome: MeasureOutcome): MeasuredChecks {
 if (outcome.kind !== "measure") throw new Error(`the worker answered ${outcome.kind}: ${outcome.reason}`);
 return Object.fromEntries(outcome.checks.map((item) => [item.check, item]));
}
