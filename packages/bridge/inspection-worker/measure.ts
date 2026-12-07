import { createHash } from "node:crypto";
import { mkdtemp, open, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { Readable } from "node:stream";
import {
 MEASURE_MAX_ENVELOPE_BYTES, MEASURE_MEDIA_TYPES, measureEnvelopeSchema, unaccountedChecks, type MeasureEnvelope, type MeasureOutcome,
} from "../../pipeline/src/hosted/studio/instruments/media/wire.ts";
import { skipAllowed } from "../../pipeline/src/hosted/studio/instruments/media/measure-skips.ts";
import { loadStudioToolRegistry } from "../../pipeline/src/hosted/studio/tools.ts";
import { runToolCommand, type StudioCommandInput } from "../src/tool-command.ts";
import { MeasureRefusal, type MeasureContext, type MeasureLocalFile, type MeasureTool, type MeasureToolResult } from "./measure-kit.ts";
import { loadStudioPack } from "../../pipeline/src/hosted/studio/pack/load.ts";

/**
 * The studio measure operation: one request, one or more digest-bound files, one instrument's expectation, and the checks
 * that instrument reports. The worker verifies every file against its digest before an operation sees a byte, runs the
 * operation inside the decoder sandbox, and returns each check already classified with the facts it measured. It never
 * decides whether a check decides a gate; the loop marks that. The framing and both shapes are in the pipeline's
 * instruments/media/wire.ts.
 */

const TOOL_DEADLINE_MS = 540_000;


/** Validates the envelope's shape and bounds. Throws on a malformed request. */
export function parseMeasureEnvelope(value: unknown): MeasureEnvelope {
 const parsed = measureEnvelopeSchema.safeParse(value);
 if (!parsed.success) throw new Error(`invalid measure envelope: ${parsed.error.issues.map((issue) => `${issue.path.join(".") || "request"}: ${issue.message}`).join("; ")}`);
 return parsed.data;
}

/** Exact reads over a stream that can hand back more bytes than asked for. */
class FixedReader {
 private readonly iterator: AsyncIterator<Buffer | Uint8Array>;
 private pending: Buffer = Buffer.alloc(0);

 constructor(input: Readable) {
  this.iterator = input[Symbol.asyncIterator]() as AsyncIterator<Buffer | Uint8Array>;
 }

 async copy(length: number, sink: (chunk: Buffer) => Promise<void> | void): Promise<void> {
  let remaining = length;
  while (remaining > 0) {
   if (this.pending.length === 0) {
    const next = await this.iterator.next();
    if (next.done) throw new Error("truncated measure request");
    this.pending = Buffer.from(next.value);
   }
   const count = Math.min(remaining, this.pending.length);
   await sink(this.pending.subarray(0, count));
   this.pending = this.pending.subarray(count);
   remaining -= count;
  }
 }

 async exact(length: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  await this.copy(length, (chunk) => { chunks.push(Buffer.from(chunk)); });
  return Buffer.concat(chunks, length);
 }

 async assertEnd(): Promise<void> {
  if (this.pending.length > 0) throw new Error("trailing bytes after the measure request");
  const next = await this.iterator.next();
  if (!next.done && Buffer.from(next.value).length > 0) throw new Error("trailing bytes after the measure request");
 }
}

/** Reads the envelope, then each file to `directory`, refusing the request at the first file that is not its digest. */
export async function readMeasureRequest(input: Readable, directory: string): Promise<{ readonly envelope: MeasureEnvelope; readonly files: readonly MeasureLocalFile[] }> {
 const reader = new FixedReader(input);
 const size = (await reader.exact(4)).readUInt32BE(0);
 if (size < 2 || size > MEASURE_MAX_ENVELOPE_BYTES) throw new Error("invalid measure envelope size");
 let value: unknown;
 try { value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(await reader.exact(size))); }
 catch { throw new Error("invalid measure envelope JSON"); }
 const envelope = parseMeasureEnvelope(value);
 const files: MeasureLocalFile[] = [];
 for (const [index, file] of envelope.files.entries()) {
  const name = `f${index}.${MEASURE_MEDIA_TYPES[file.mediaType]}`;
  const path = join(directory, name);
  const handle = await open(path, "wx", 0o600);
  const hash = createHash("sha256");
  try {
   await reader.copy(file.bytes, async (chunk) => {
    hash.update(chunk);
    await handle.write(chunk);
   });
  } finally {
   await handle.close();
  }
  if (`sha256:${hash.digest("hex")}` !== file.digest) throw new Error(`measure file ${file.role} does not match its digest`);
  files.push({ ...file, path, name });
 }
 await reader.assertEnd();
 return { envelope, files };
}

function toolOf(directory: string, files: readonly MeasureLocalFile[]): MeasureTool {
 const inputs = new Map<string, StudioCommandInput>(files.map((file) => [file.name, { path: file.path, digest: file.digest, mediaType: file.mediaType }]));
 const workspace = { directory, resolveInput: async (name: string) => inputs.get(name) ?? null, deadlineMs: TOOL_DEADLINE_MS };
 const run = (async (tool: string, command: string, params: Readonly<Record<string, string | number>>): Promise<MeasureToolResult> => {
  const result = await runToolCommand(loadStudioToolRegistry(), tool, command, params, workspace);
  // The command runner writes paths under the directory's real path, which differs from `directory` where the temporary folder is a symlink (macOS /var); the real path is the longer, so it goes first.
  const roots = [...new Set([await realpath(directory), directory])];
  const line = result.argv.map((part) => roots.reduce((text, root) => text.split(`${root}/`).join(""), part)).join(" ");
  return { ...result, line };
 }) as MeasureTool;
 run.bind = (file) => {
  if (basename(file.path) !== file.name) throw new Error("a bound file is named for its path");
  inputs.set(file.name, { path: file.path, digest: file.digest, mediaType: file.mediaType });
 };
 return run;
}

/** Runs one request already read to `directory`. Operations and context are what the modules of this worker see. */
export async function runMeasure(envelope: MeasureEnvelope, files: readonly MeasureLocalFile[], directory: string, models: "sandbox" | "local" = "sandbox"): Promise<MeasureOutcome> {
 const operations = loadStudioPack().code.inspection;
 const operation = Object.hasOwn(operations, envelope.operation) ? operations[envelope.operation] : undefined;
 if (operation === undefined) return { kind: "measure-unavailable", operation: envelope.operation, reason: `the worker has no ${envelope.operation} operation` };
 const context: MeasureContext = {
  operation: envelope.operation, input: envelope.input, checks: envelope.checks, documents: envelope.documents, files, directory,
  file(role) {
   const found = files.find((file) => file.role === role);
   if (found === undefined) throw new MeasureRefusal(`the request has no ${role} file`);
   return found;
  },
  tool: toolOf(directory, files),
  ranAt: new Date().toISOString(), models,
 };
 try {
  const measured = await operation(context);
  if ("unavailable" in measured) return { kind: "measure-unavailable", operation: envelope.operation, reason: measured.unavailable };
  const outcome = {
   kind: "measure" as const, operation: envelope.operation,
   checks: measured.flatMap((item) => "skipped" in item ? [] : [{ ...item, reasons: [...item.reasons], measured: { ...item.measured, command: [...item.measured.command], input: [...item.measured.input], read: null } }]),
   skipped: measured.flatMap((item) => "skipped" in item ? [{ check: item.check, reason: item.skipped }] : []),
  };
  // An operation that leaves a requested check out has not measured it, and a gate folds only the rows it is given: refuse the answer.
  const problem = unaccountedChecks(envelope.checks, outcome, (check, reason) => skipAllowed(envelope.operation, envelope.input, check, reason));
  if (problem !== null) return { kind: "measure-unavailable", operation: envelope.operation, reason: `the ${envelope.operation} operation did not answer exactly the checks that were asked for: ${problem}` };
  return outcome;
 } catch (error) {
  if (error instanceof MeasureRefusal) return { kind: "measure-unavailable", operation: envelope.operation, reason: error.message };
  throw error;
 }
}

/** The decoder's entry for a measure request: reads the stream into a private directory, measures, and removes the directory. */
export async function measureFromStream(input: Readable, models: "sandbox" | "local" = "sandbox"): Promise<MeasureOutcome> {
 const directory = await mkdtemp(join(tmpdir(), "backlot-measure-"));
 try {
  const { envelope, files } = await readMeasureRequest(input, directory);
  for (const file of files) {
   if ((await stat(file.path)).size !== file.bytes) throw new Error(`measure file ${file.role} does not have its declared size`);
  }
  return await runMeasure(envelope, files, directory, models);
 } finally {
  await rm(directory, { recursive: true, force: true });
 }
}
