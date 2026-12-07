import { createHash } from "node:crypto";
import type { StudioInstrumentMeasured } from "../../pipeline/src/hosted/studio/contract.ts";
import type { StudioMeasuredCheck } from "../../pipeline/src/hosted/studio/instruments/media/port.ts";
import type { MeasureFile } from "../../pipeline/src/hosted/studio/instruments/media/wire.ts";
import type { StudioCommandResult } from "../src/tool-command.ts";

/**
 * What every studio measure operation shares: the refusal an operation answers with, the context it receives and the Details
 * every measured check carries. The wire format itself is the pipeline's instruments/media/wire.ts, which the process that
 * sends a request and this worker both parse with. The operation modules import this file; the dispatcher in measure.ts
 * imports them.
 */

/** A request the worker cannot measure for a reason the caller can act on, such as a missing file role. It is answered, not thrown. */
export class MeasureRefusal extends Error {
 constructor(message: string) {
  super(message);
  this.name = "MeasureRefusal";
 }
}

/** A file of the request as written to the decoder's private directory. */
export interface MeasureLocalFile extends MeasureFile {
 readonly path: string;
 /** The name the declared tool commands know the file by. */
 readonly name: string;
}

export interface MeasureToolResult extends StudioCommandResult {
 /** The command as one line, with the private directory removed from its paths. */
 readonly line: string;
}

export interface MeasureTool {
 /** Runs one declared tool command over the request's files and any file `bind` added. A non-zero exit is a result, not a throw. */
 (tool: string, command: string, params: Readonly<Record<string, string | number>>): Promise<MeasureToolResult>;
 /** Makes a file the operation derived in the private directory a named input of later commands. */
 bind(file: { readonly name: string; readonly path: string; readonly digest: string; readonly mediaType: string }): void;
}

/** Everything one operation sees. */
export interface MeasureContext {
 readonly operation: string;
 readonly input: unknown;
 readonly checks: readonly string[];
 readonly documents: readonly string[];
 readonly files: readonly MeasureLocalFile[];
 /** The file with this role, or a refusal that names the missing role. */
 file(role: string): MeasureLocalFile;
 readonly directory: string;
 readonly tool: MeasureTool;
 /** The time the request began, as the ISO 8601 UTC string every check of it carries. */
 readonly ranAt: string;
 /** Where the speech recogniser's models are: the worker image's, or the host's cache when a local stack runs the decoder with --local-models. */
 readonly models: "sandbox" | "local";
}

/**
 * A requested check this subject does not have, answered on purpose (see skippedSchema in wire.ts): the words check of a
 * recording that has no transcript. An operation answers every check it was asked for, as a result or as one of these; the
 * dispatcher refuses an operation that leaves one out.
 */
export interface MeasureSkip {
 readonly check: string;
 readonly skipped: string;
}

export const skippedCheck = (check: string, reason: string): MeasureSkip => ({ check, skipped: reason });

/** One operation: each check it was asked for, in the order the request named them, as a result or a skip; or why it cannot measure. */
export type MeasureOperation = (context: MeasureContext) => Promise<readonly (StudioMeasuredCheck | MeasureSkip)[] | { readonly unavailable: string }>;

/** The digest every check of a request carries: the file's own, or the digest of its ordered role and digest pairs. */
export function measureInputDigest(files: readonly Pick<MeasureFile, "role" | "digest">[]): string {
 if (files.length === 1) return files[0]!.digest;
 return `sha256:${createHash("sha256").update(JSON.stringify(files.map((file) => [file.role, file.digest]))).digest("hex")}`;
}

/** What a tool run adds to a check's Details: its commands, the tool and its version. */
export function measuredOf(context: MeasureContext, runs: readonly MeasureToolResult[], values: StudioInstrumentMeasured["values"]): StudioInstrumentMeasured {
 const tools = [...new Set(runs.map((run) => run.tool.id))];
 const versions = [...new Set(runs.map((run) => run.tool.version))];
 return {
  command: runs.map((run) => run.line),
  input: [...context.files.map((file) => file.label), ...context.documents],
  sha256: measureInputDigest(context.files),
  values, ran: context.ranAt,
  tool: tools.join("+") || "none", toolVersion: versions.join("+") || "none",
  read: null,
 };
}
