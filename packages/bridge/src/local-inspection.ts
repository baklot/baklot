import { spawn } from "node:child_process";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ArtifactStore } from "../../core/src/ports.ts";
import { IsolatedMediaClient, isolatedStudioMediaProbe } from "./isolated-media.ts";
import { DECODER_TIMEOUT_MS, REVIEW_MEDIA_TIMEOUT_MS } from "./sandbox-launch.ts";
import { MEDIA_PROBE_TIMEOUT_MS } from "./review-profile.ts";

const DECODER = join(import.meta.dir, "../inspection-worker/decode.ts");
const MAX_RESPONSE = Math.ceil((16 * 1024 * 1024) / 3) * 4 + 65536;
const MAX_REVIEW_RESPONSE = 2 * 1024 * 1024 * 1024;

/** Unsandboxed host runner for local stacks and tests only. */
export function localInspectionRunner(): (operation: string, metadata: object, bytes: Buffer) => Promise<Buffer> {
 if (process.env.NODE_ENV === "production") throw new Error("Local inspection is unavailable in production");
 return async (operation, metadata, bytes) => {
  if (process.env.NODE_ENV === "production") throw new Error("Local inspection is unavailable in production");
  if (!("operation" in metadata) || metadata.operation !== operation) throw new Error("Decoder operation does not match metadata");
  const encoded = Buffer.from(JSON.stringify(metadata), "utf8").toString("base64url");
  if (encoded.length > 16384) throw new Error("Decoder request metadata exceeds its limit");
  const child = spawn(process.execPath, ["run", DECODER, encoded], { stdio: ["pipe", "pipe", "pipe"] });
  const chunks: Buffer[] = [], errors: Buffer[] = [];
  let total = 0, errorSize = 0;
  let failure: Error | undefined;
  const limit = operation === "review_media" ? MAX_REVIEW_RESPONSE : MAX_RESPONSE;
  const timeout = operation === "review_media" ? REVIEW_MEDIA_TIMEOUT_MS : operation === "probe_media" ? MEDIA_PROBE_TIMEOUT_MS : DECODER_TIMEOUT_MS;
  const timer = setTimeout(() => { failure = new Error("Local decoder timed out"); child.kill("SIGKILL"); }, timeout);
  child.stdout.on("data", (chunk: Buffer) => {
   total += chunk.length;
   if (total > limit) { failure = new Error("Local decoder output exceeds its limit"); child.kill("SIGKILL"); }
   else chunks.push(chunk);
  });
  child.stderr.on("data", (chunk: Buffer) => {
   errorSize += chunk.length;
   if (errorSize <= 65536) errors.push(chunk);
  });
  const result = Promise.withResolvers<number | null>();
  child.once("error", result.reject);
  child.once("close", code => result.resolve(code));
  try {
   const [, code] = await Promise.all([pipeline(Readable.from([bytes]), child.stdin), result.promise]);
   if (failure) throw failure;
   if (code !== 0) throw new Error(`Local decoder failed: ${Buffer.concat(errors).toString("utf8").slice(-1000)}`);
   return Buffer.concat(chunks);
  } finally {
   clearTimeout(timer);
   if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
 };
}

export function localStudioMediaProbe(store: ArtifactStore): (source: { readonly path: string }, mediaType: string) => Promise<{ readonly durationSeconds: number }> {
 return isolatedStudioMediaProbe(new IsolatedMediaClient(store, { localRunner: localInspectionRunner() }));
}
