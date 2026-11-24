import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { MEASURE_FORMAT, measureOutcomeSchema, type MeasureOutcome } from "../../pipeline/src/hosted/studio/instruments/media/wire.ts";

/**
 * Sends one measure request to the real inspection decoder, the way the production port frames it: a four byte length, the
 * envelope's JSON, then each file's bytes in the envelope's order. The answer is parsed with the worker's own schema.
 */

const DECODER = resolve(import.meta.dir, "../inspection-worker/decode.ts");

export interface MeasureTestFile {
 readonly role: string;
 readonly bytes: Buffer;
 readonly mediaType: string;
 readonly label?: string;
}

export const digestOf = (bytes: Uint8Array): string => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

export function frameMeasure(operation: string, files: readonly MeasureTestFile[], input: unknown, checks: readonly string[], documents: readonly string[] = []): Buffer {
 const envelope = {
  format: MEASURE_FORMAT, operation, input, checks, documents,
  files: files.map((file) => ({ role: file.role, digest: digestOf(file.bytes), bytes: file.bytes.length, mediaType: file.mediaType, label: file.label ?? file.role })),
 };
 const json = Buffer.from(JSON.stringify(envelope));
 const head = Buffer.alloc(4);
 head.writeUInt32BE(json.length);
 return Buffer.concat([head, json, ...files.map((file) => file.bytes)]);
}

/** The decoder's answer to one request, or the process failure when the request does not reach an operation. */
export function runMeasure(operation: string, files: readonly MeasureTestFile[], input: unknown, checks: readonly string[], documents: readonly string[] = []): MeasureOutcome {
 const metadata = Buffer.from(JSON.stringify({ operation: "measure" })).toString("base64url");
 const result = Bun.spawnSync([process.execPath, "run", DECODER, metadata], { stdin: frameMeasure(operation, files, input, checks, documents), stdout: "pipe", stderr: "pipe" });
 if (result.exitCode !== 0) throw new Error(`the decoder failed: ${result.stderr.toString().slice(-400)}`);
 return measureOutcomeSchema.parse(JSON.parse(result.stdout.toString()));
}

/** One check's result and reasons. */
export type CheckResult = { readonly result: string; readonly reasons: readonly string[] };

/** The answer's checks by id (the four the delivery operations report; a test reads only the ids it asked for). A refusal to measure throws, naming its reason. */
export function resultsOf(outcome: MeasureOutcome): Readonly<Record<"manifest" | "files" | "sizes" | "request", CheckResult>> {
 if (outcome.kind !== "measure") throw new Error(`the worker would not measure: ${outcome.reason}`);
 return Object.fromEntries(outcome.checks.map((check) => [check.check, { result: check.result, reasons: check.reasons }])) as Record<"manifest" | "files" | "sizes" | "request", CheckResult>;
}
