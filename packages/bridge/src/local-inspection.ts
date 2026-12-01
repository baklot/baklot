import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ArtifactStore } from "../../core/src/ports.ts";
import { frameTimelineInspection, IsolatedMediaClient, isolatedStudioMediaProbe } from "./isolated-media.ts";
import { DECODER_TIMEOUT_MS, REVIEW_MEDIA_TIMEOUT_MS } from "./sandbox-launch.ts";
import { MEDIA_PROBE_TIMEOUT_MS } from "./review-profile.ts";

const DECODER = join(import.meta.dir, "../inspection-worker/decode.ts");
const MAX_RESPONSE = Math.ceil((16 * 1024 * 1024) / 3) * 4 + 65536;
const MAX_REVIEW_RESPONSE = 2 * 1024 * 1024 * 1024;

export interface LocalInspectionRunnerOptions {
 readonly timeoutMs?: number;
 readonly spawnChild?: typeof spawn;
}

/** Unsandboxed host runner for local stacks and tests only. */
export function localInspectionRunner(options: LocalInspectionRunnerOptions = {}): (operation: string, metadata: object, bytes: Buffer) => Promise<Buffer> {
 if (process.env.NODE_ENV === "production") throw new Error("Local inspection is unavailable in production");
 return async (operation, metadata, bytes) => {
  if (process.env.NODE_ENV === "production") throw new Error("Local inspection is unavailable in production");
  if (!("operation" in metadata) || metadata.operation !== operation) throw new Error("Decoder operation does not match metadata");
  const framed = (operation === "review_media" && "parts" in metadata) || operation === "listening_rough"
   ? frameTimelineInspection(metadata, Readable.from([bytes])) : null;
  const encoded = framed ? operation === "listening_rough" ? "listening-rough-v1" : "review-media-v1" : Buffer.from(JSON.stringify(metadata), "utf8").toString("base64url");
  if (!framed && encoded.length > 16384) throw new Error("Decoder request metadata exceeds its limit");
  const limit = operation === "review_media" || operation === "listening_rough" || operation === "master" ? MAX_REVIEW_RESPONSE : MAX_RESPONSE;
  const operationTimeout = operation === "review_media" || operation === "listening_rough" || operation === "master" ? REVIEW_MEDIA_TIMEOUT_MS : operation === "probe_media" ? MEDIA_PROBE_TIMEOUT_MS : DECODER_TIMEOUT_MS;
  const timeout = options.timeoutMs ?? operationTimeout;
  if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > operationTimeout) throw new Error("Invalid local decoder timeout");
  const spool = await mkdtemp(join(tmpdir(), "backlot-local-inspection-"));
  try {
   const child = (options.spawnChild ?? spawn)(process.execPath, ["run", DECODER, encoded, ...(operation === "transcribe" || operation === "measure" ? ["--local-models"] : [])], {
    stdio: ["pipe", "pipe", "pipe"], detached: true,
    env: { ...process.env, TMPDIR: spool, ...(options.spawnChild === undefined ? {} : { BACKLOT_REVIEW_LOCAL_TOOLS: "1" }) },
   });
   const chunks: Buffer[] = [], errors: Buffer[] = [];
   let total = 0, errorSize = 0;
   let failure: Error | undefined;
   const terminate = () => {
    if (!child.pid) return;
    try { process.kill(-child.pid, "SIGKILL"); }
    catch (error) {
     if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) failure ??= error instanceof Error ? error : new Error(String(error));
    }
   };
   const timer = setTimeout(() => { failure = new Error("Local decoder timed out"); terminate(); }, timeout);
   child.stdout.on("data", (chunk: Buffer) => {
    total += chunk.length;
    if (total > limit) { failure = new Error("Local decoder output exceeds its limit"); terminate(); }
    else chunks.push(chunk);
   });
   child.stderr.on("data", (chunk: Buffer) => {
    errorSize += chunk.length;
    if (errorSize <= 65536) errors.push(chunk);
   });
   const result = Promise.withResolvers<number | null>();
   result.promise.catch(() => { });
   child.once("error", result.reject);
   child.once("close", code => result.resolve(code));
   try {
    const [, code] = await Promise.all([pipeline(framed?.stream ?? Readable.from([bytes]), child.stdin), result.promise]);
    if (failure) throw failure;
    if (code !== 0) throw new Error(`Local decoder failed: ${Buffer.concat(errors).toString("utf8").slice(-1000)}`);
    return Buffer.concat(chunks);
   } catch (error) {
    throw failure ?? error;
   } finally {
    clearTimeout(timer);
    terminate();
    await result.promise.catch(() => { });
   }
  } finally {
   await rm(spool, { recursive: true, force: true });
  }
 };
}

export function localStudioMediaProbe(store: ArtifactStore): (source: { readonly path: string }, mediaType: string) => Promise<{ readonly durationSeconds: number }> {
 return isolatedStudioMediaProbe(new IsolatedMediaClient(store, { localRunner: localInspectionRunner() }));
}
