import { localInspectionRunner } from "../../../../bridge/src/local-inspection.ts";
import type { StudioMeasurePort, StudioMeasureRequest } from "../../../src/hosted/studio/instruments/media/port.ts";
import { MEASURE_FORMAT, measureOutcomeSchema } from "../../../src/hosted/studio/instruments/media/wire.ts";

/** The bytes of a file a request names by digest, and the media type the worker is told they are. */
export type WorkerFile = { readonly bytes: Uint8Array; readonly mediaType: string };

/**
 * A measure port over the real inspection worker: each request is framed as the studio sends it (a four byte length, the
 * envelope, then each file's bytes), run through the worker's decoder as a local child process, and answered by the
 * worker's own operation. It never runs a model, so a judged request is refused. `requests` keeps what it was asked.
 */
export function workerMeasurePort(read: (digest: string) => WorkerFile): StudioMeasurePort & { readonly requests: StudioMeasureRequest[] } {
 const run = localInspectionRunner();
 const requests: StudioMeasureRequest[] = [];
 return {
  requests,
  async measure(request) {
   requests.push(request);
   if (request.judge !== null) throw new Error("the worker runs no model: a judged request belongs to the model port");
   const files = request.subject.files.map((file) => ({ file, ...read(file.digest) }));
   const envelope = {
    format: MEASURE_FORMAT, operation: request.operation,
    files: files.map(({ file, bytes, mediaType }) => ({ role: file.role, digest: file.digest, bytes: bytes.length, mediaType, label: file.label })),
    documents: [...request.subject.documents], input: request.subject.input, checks: [...request.checks],
   };
   const json = Buffer.from(JSON.stringify(envelope));
   const length = Buffer.alloc(4);
   length.writeUInt32BE(json.length);
   const answer = await run("measure", { operation: "measure" }, Buffer.concat([length, json, ...files.map(({ bytes }) => Buffer.from(bytes))]));
   const outcome = measureOutcomeSchema.parse(JSON.parse(answer.toString("utf8")));
   return outcome.kind === "measure-unavailable" ? { unavailable: outcome.reason } : { checks: outcome.checks };
  },
 };
}
