import { createReadStream } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { constants, type ClientHttp2Session, type ClientHttp2Stream } from "node:http2";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ArtifactDigest } from "../../core/src/domain.ts";
import type { GcsSendBoundary } from "../../core/src/gcs-driver.ts";
import type { ArtifactStore } from "../../core/src/ports.ts";
import { studioListeningCueSheetSchema } from "../../pipeline/src/hosted/studio/animatic-record.ts";
import { listeningRoughRequestDigest } from "./inspection/listening-rough.ts";
import type { ListeningRoughOutcome, ListeningRoughRequest } from "./inspection/listening-rough-types.ts";
import { ReviewMediaError } from "./inspection/review-media.ts";
import { FramedMediaStreamParser } from "./media-framing.ts";
import { REVIEW_MEDIA_TIMEOUT_MS } from "./sandbox-launch.ts";

const LIMIT = 2 * 1024 * 1024 * 1024;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const file = (value: unknown, mediaType: string): boolean => object(value) && typeof value.digest === "string" && DIGEST.test(value.digest) && Number.isSafeInteger(value.bytes) && Number(value.bytes) > 0 && Number(value.bytes) <= LIMIT && value.mediaType === mediaType;

export interface ListeningTransport {
 readonly store: ArtifactStore;
 readonly audience: string | undefined;
 readonly token: (audience: string) => Promise<string>;
 readonly dial: (audience: string) => ClientHttp2Session;
 readonly localRunner: ((operation: string, metadata: object, sourceBytes: Buffer) => Promise<Buffer>) | undefined;
}

/** Sends digest-bound input files and persists nothing until the complete framed reply validates. */
export async function runIsolatedListeningRough(transport: ListeningTransport, request: ListeningRoughRequest, out: ArtifactStore, boundary?: GcsSendBoundary): Promise<ListeningRoughOutcome> {
 const { sourceDigest, ...identity } = request;
 if (!DIGEST.test(sourceDigest) || listeningRoughRequestDigest(identity) !== sourceDigest || !Array.isArray(request.recordings) || request.recordings.length < 1 || request.recordings.length > 200) throw new ReviewMediaError("invalid_source", "Invalid listening rough request");
 const refs = [request.score, ...request.recordings.flatMap((recording: ListeningRoughRequest["recordings"][number]) => recording.lines.map((line) => line.file))];
 if (refs.length < 2 || refs.length > 2001 || refs.some((ref) => !ref || !DIGEST.test(ref.digest))) throw new ReviewMediaError("invalid_source", "Invalid listening rough files");
 const unique = [...new Map(refs.map((ref) => [ref.digest, ref])).values()];
 const inputs: { digest: string; bytes: number; path: string }[] = [];
 let inputBytes = 0;
 await boundary?.authorize();
 for (const ref of unique) {
  const stored = await transport.store.get(ref.digest as ArtifactDigest);
  if (!stored) throw new ReviewMediaError("source_missing", "Listening rough audio is missing");
  const info = await stat(stored.path).catch(() => null);
  if (!info?.isFile() || info.size !== stored.bytes || stored.mediaType !== ref.mediaType || stored.digest !== ref.digest || !await transport.store.verify(stored.digest)) throw new ReviewMediaError("source_unreadable", "Listening rough audio could not be verified");
  inputBytes += stored.bytes + Buffer.byteLength(stored.digest) + 12;
  if (inputBytes > LIMIT) throw new ReviewMediaError("too_long", "Listening rough audio exceeds its limit");
  inputs.push(stored);
 }
 const metadata = { operation: "listening_rough", ...request };
 const input = () => Readable.from((async function*() {
  for (const part of inputs) {
   const digest = Buffer.from(part.digest), header = Buffer.alloc(4 + digest.length + 8);
   header.writeUInt32BE(digest.length); digest.copy(header, 4); header.writeBigUInt64BE(BigInt(part.bytes), 4 + digest.length);
   yield header;
   yield* createReadStream(part.path);
  }
 })());
 const work = await mkdtemp(join(tmpdir(), "backlot-listening-client-"));
 let session: ClientHttp2Session | undefined, stream: ClientHttp2Stream | undefined, wire: Readable | undefined, timer: NodeJS.Timeout | undefined;
 let signal: AbortSignal | undefined, abort: (() => void) | undefined;
 try {
  let source: Readable, transfer: Promise<void> | undefined, upload: Promise<void> | undefined;
  if (transport.localRunner) {
   const chunks: Buffer[] = [];
   for await (const chunk of input()) chunks.push(Buffer.from(chunk));
   await boundary?.authorize(); signal = boundary?.signal(); signal?.throwIfAborted();
   const result = await transport.localRunner("listening_rough", metadata, Buffer.concat(chunks));
   if (result.length > LIMIT) throw new Error("Listening rough response exceeds its limit");
   source = Readable.from([result]);
  } else {
   const audience = transport.audience;
   if (!audience) throw new ReviewMediaError("worker_unavailable", "Isolated decoder service is not configured");
   const token = await transport.token(audience);
   if (!token || /[\r\n]/.test(token)) throw new ReviewMediaError("worker_unavailable", "Decoder IAM token issuance failed");
   const json = Buffer.from(JSON.stringify(metadata)), prefix = Buffer.alloc(4);
   if (json.length > 1024 * 1024) throw new ReviewMediaError("invalid_source", "Listening rough request exceeds its limit");
   prefix.writeUInt32BE(json.length);
   wire = input();
   const sourceWire = wire;
   const framed = Readable.from((async function*() { yield prefix; yield json; yield* sourceWire; })());
   await boundary?.authorize(); signal = boundary?.signal(); signal?.throwIfAborted();
   session = transport.dial(audience); session.on("error", () => {});
   stream = session.request({ ":method": "POST", ":path": "/inspect", authorization: `Bearer ${token}`, "content-type": "application/octet-stream", "content-length": String(inputBytes + json.length + 4), "x-backlot-inspection": "listening-rough-v1" });
   const active = stream, connection = session;
   abort = () => { wire?.destroy(); framed.destroy(); active.close(constants.NGHTTP2_CANCEL); connection.destroy(); };
   signal?.addEventListener("abort", abort, { once: true }); if (signal?.aborted) abort();
   const response = Promise.withResolvers<{ status: number; type: string }>();
   let gotHeaders = false;
   active.once("response", (headers) => { gotHeaders = true; response.resolve({ status: Number(headers[":status"]), type: String(headers["content-type"] ?? "") }); });
   active.once("error", response.reject);
   active.once("aborted", () => response.reject(new Error("Listening rough response aborted")));
   active.once("close", () => { if (!gotHeaders) response.reject(new Error("Listening rough response closed before headers")); });
   timer = setTimeout(() => { active.close(constants.NGHTTP2_CANCEL); connection.destroy(); }, REVIEW_MEDIA_TIMEOUT_MS);
   let bytes = 0;
   const meter = new Transform({ transform(chunk: Buffer, _encoding, callback) { bytes += chunk.length; callback(bytes > LIMIT ? new Error("Listening rough response exceeds its limit") : null, chunk); } });
   transfer = pipeline(active, meter); transfer.catch(() => {}); source = meter;
   upload = pipeline(framed, active); upload.catch(() => {});
   const headers = await response.promise;
   if (headers.status !== 200 || !headers.type.startsWith("application/octet-stream")) throw new ReviewMediaError("worker_unavailable", `Decoder request failed (${headers.status})`);
  }
  const parser = new FramedMediaStreamParser(source), length = (await parser.getExactBytes(4)).readUInt32BE(0);
  if (length < 1 || length > 1024 * 1024) throw new Error("Invalid listening rough outcome length");
  const value: unknown = JSON.parse((await parser.getExactBytes(length)).toString("utf8"));
  if (object(value) && value.kind === "listening-rough-error") {
   const codes = ["invalid_source", "source_missing", "source_unreadable", "too_long", "worker_unavailable"] as const;
   if (value.sourceDigest !== sourceDigest || typeof value.code !== "string" || !codes.includes(value.code as typeof codes[number])) throw new Error("Invalid listening rough refusal");
   throw new ReviewMediaError(value.code as typeof codes[number], "The isolated media operation failed", typeof value.detail === "string" ? value.detail.slice(0, 1000) : undefined);
  }
  if (!object(value) || value.kind !== "listening-rough" || value.sourceDigest !== sourceDigest || !file(value.program, "audio/mp4") || !file(value.voices, "audio/wav") || !file(value.timeline, "application/json") || !file(value.cueSheetFile, "application/json") || !studioListeningCueSheetSchema.safeParse(value.cueSheet).success || !Array.isArray(value.linePeaks) || !object(value.loudness) || typeof value.loudness.integratedLufs !== "number" || !Number.isFinite(value.loudness.integratedLufs) || typeof value.loudness.truePeakDbfs !== "number" || !Number.isFinite(value.loudness.truePeakDbfs) || !object(value.tool) || value.tool.name !== "ffmpeg" || typeof value.tool.version !== "string" || !Array.isArray(value.commands) || value.commands.length === 0) throw new Error("Invalid listening rough outcome");
  if (!Number.isSafeInteger(value.durationSamples) || Number(value.durationSamples) < 1) throw new Error("Invalid listening rough duration");
  const outcome = value as unknown as ListeningRoughOutcome;
  const lines = request.recordings.flatMap((recording: ListeningRoughRequest["recordings"][number]) => recording.lines.map((line) => line.lineId));
  if (outcome.cueSheet.rate !== request.rate || outcome.cueSheet.lines.length !== lines.length || outcome.linePeaks.length !== lines.length || lines.some((id, index) => outcome.cueSheet.lines[index]?.lineId !== id || outcome.linePeaks[index]?.lineId !== id || !Number.isFinite(outcome.linePeaks[index]?.peakDb))) throw new Error("Listening rough lines do not match the request");
  const outputs = [outcome.program, outcome.voices, outcome.timeline, outcome.cueSheetFile];
  const staged: { path: string; digest: ArtifactDigest; bytes: number; mediaType: string }[] = [];
  for (const [index, expected] of outputs.entries()) {
   const directory = join(work, String(index)); await mkdir(directory);
   const received = await parser.readFiles(directory, 1), path = received.get(expected.digest);
   if (!path || (await stat(path)).size !== expected.bytes) throw new Error("Listening rough file does not match the outcome");
   staged.push({ ...expected, digest: expected.digest as ArtifactDigest, path });
  }
  if (JSON.stringify(JSON.parse(await readFile(staged[3]!.path, "utf8"))) !== JSON.stringify(outcome.cueSheet)) throw new Error("Listening rough cue sheet does not match the outcome");
  parser.assertNoTrailingBytes();
  for await (const chunk of source) if (Buffer.from(chunk).length) throw new Error("Unexpected listening rough output");
  if (transfer) await transfer; if (upload) await upload;
  signal?.throwIfAborted();
  if (boundary && stream && session && !stream.closed && !stream.destroyed) stream.close();
  signal?.throwIfAborted(); await boundary?.complete?.();
  for (const part of staged) {
   boundary?.workSignal?.throwIfAborted();
   const saved = await out.put(part.path, part.mediaType);
   if (saved.digest !== part.digest || saved.bytes !== part.bytes || !await out.verify(part.digest)) throw new Error("Listening rough output could not be stored");
  }
  return outcome;
 } finally {
  clearTimeout(timer); if (abort) signal?.removeEventListener("abort", abort); wire?.destroy(); session?.destroy();
  await rm(work, { recursive: true, force: true });
 }
}
