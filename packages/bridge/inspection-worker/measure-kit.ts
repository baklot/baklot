import { createHash } from "node:crypto";
import type { StudioInstrumentMeasured } from "../../pipeline/src/hosted/studio/contract.ts";
import type { MeasureContext, MeasureSkip, MeasureToolResult } from "../../pipeline/src/hosted/studio/instruments/media/port.ts";
import type { MeasureFile } from "../../pipeline/src/hosted/studio/instruments/media/wire.ts";
export type { MeasureLocalFile, MeasureToolResult, MeasureTool, MeasureContext, MeasureSkip, MeasureOperation } from "../../pipeline/src/hosted/studio/instruments/media/port.ts";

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


export const skippedCheck = (check: string, reason: string): MeasureSkip => ({ check, skipped: reason });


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
