import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http2";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileSystemArtifactStore } from "../../core/src/store.ts";
import type { GcsSendBoundary } from "../../core/src/gcs-driver.ts";
import type { ArtifactDigest } from "../../core/src/domain.ts";
import { IsolatedMediaClient } from "../src/isolated-media.ts";
import type { ReviewMediaOutcome } from "../src/inspection/review-media.ts";
import { isServerHttp2Stream } from "../inspection-worker/server.ts";

describe("review decoder send fence", () => {
 test("derive, transcription and output probe reauthorize after delayed IAM before HTTP/2", async () => {
  const dir = await mkdtemp(join(tmpdir(), "review-wire-hold-")), server = createServer();
  let requests = 0;
  server.on("stream", (stream) => {
   if (!isServerHttp2Stream(stream)) throw new Error("Not an HTTP/2 server stream");
   requests++;
   stream.on("error", () => { });
   stream.respond({ ":status": 400, "content-type": "text/plain" });
   stream.end("fixture refusal");
  });
  try {
   server.listen(0, "127.0.0.1");
   await once(server, "listening");
   const address = server.address();
   if (!address || typeof address === "string") throw new Error("missing loopback port");
   const store = new FileSystemArtifactStore(dir), source = await store.put(Buffer.from("source"), "audio/mpeg");
   const invoke = (kind: string, client: IsolatedMediaClient, boundary: GcsSendBoundary) => {
    if (kind === "derive") return client.reviewMedia({ sourceDigest: source.digest, programMediaType: "audio/mpeg", rate: 25, windows: [] }, store, boundary);
    if (kind === "transcribe") return client.transcribe({ sourceDigest: source.digest, mediaType: "audio/mpeg", measuredSourceDurationMs: 1000 }, store, boundary);
    return client.probeMedia({ path: source.path }, "audio/mpeg", boundary);
   };
   for (const kind of ["derive", "transcribe", "probe"]) {
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    let active = true;
    const client = new IsolatedMediaClient(store, { decoderServiceUrl: `http://127.0.0.1:${address.port}`, getAuthToken: async () => { entered.resolve(); await release.promise; return "fixture"; } });
    const boundary: GcsSendBoundary = { authorize: async () => { if (!active) throw new Error("claim lost"); }, signal: () => new AbortController().signal };
    const before = requests, old = invoke(kind, client, boundary);
    await entered.promise; active = false; release.resolve();
    await expect(old).rejects.toThrow("claim lost");
    expect(requests).toBe(before);
    active = true;
    await expect(invoke(kind, client, boundary)).rejects.toThrow();
    expect(requests).toBe(before + 1);
   }
  } finally { server.close(); await rm(dir, { recursive: true, force: true }); }
 });

 test("a successful response closes one wire before completing its one-shot permit", async () => {
  const dir = await mkdtemp(join(tmpdir(), "review-wire-success-")), server = createServer();
  try {
   const store = new FileSystemArtifactStore(dir), source = await store.put(Buffer.from("source"), "audio/mpeg");
   const payload = Buffer.from("encoded audio"), outputDigest = `sha256:${createHash("sha256").update(payload).digest("hex")}` as ArtifactDigest;
   const outcome: ReviewMediaOutcome = {
    kind: "review-media", sourceDigest: source.digest,
    probe: { frames: 25, rate: 25, width: null, height: null, audio: true, durationSeconds: 1 },
    sound: { durationUs: 1_000_000, loudness: { integratedLufs: -23.5, loudnessRangeLu: 2.1, truePeakDbtp: -6.2 } },
    copy: { digest: outputDigest, bytes: payload.length, mediaType: "audio/mp4", frames: 25, keyframeInterval: null, bFrames: 0, moovFirst: true },
    windows: [], preview: null, strip: null, tool: { name: "ffmpeg", version: "test" },
   };
   const json = Buffer.from(JSON.stringify(outcome)), prefix = Buffer.alloc(4), name = Buffer.from(outputDigest), file = Buffer.alloc(4 + name.length + 8);
   prefix.writeUInt32BE(json.length); file.writeUInt32BE(name.length); name.copy(file, 4); file.writeBigUInt64BE(BigInt(payload.length), 4 + name.length);
   let requests = 0, authorizations = 0, signals = 0, completed = 0;
   server.on("stream", (stream) => {
    if (!isServerHttp2Stream(stream)) throw new Error("Not an HTTP/2 server stream");
    requests++; stream.on("error", () => { }); stream.on("data", () => { });
    stream.on("end", () => { stream.respond({ ":status": 200, "content-type": "application/octet-stream" }); stream.end(Buffer.concat([prefix, json, file, payload])); });
   });
   server.listen(0, "127.0.0.1"); await once(server, "listening");
   const address = server.address(); if (!address || typeof address === "string") throw new Error("missing loopback port");
   const client = new IsolatedMediaClient(store, { decoderServiceUrl: `http://127.0.0.1:${address.port}`, getAuthToken: async () => "fixture" });
   const boundary: GcsSendBoundary = {
    async authorize() { authorizations++; },
    signal() { if (++signals !== 1) throw new Error("permit reused"); return new AbortController().signal; },
    async complete() { completed++; },
   };
   expect(await client.reviewMedia({ sourceDigest: source.digest, programMediaType: "audio/mpeg", rate: 25, windows: [] }, store, boundary)).toEqual(outcome);
   expect([requests, authorizations, signals, completed]).toEqual([1, 2, 1, 1]);
   expect(await store.verify(outputDigest)).toBe(true);
  } finally { server.close(); await rm(dir, { recursive: true, force: true }); }
 });

 test("a lost review claim cancels the live HTTP/2 stream before persisting outputs", async () => {
  const dir = await mkdtemp(join(tmpdir(), "review-wire-cancel-")), server = createServer();
  const opened = Promise.withResolvers<void>(), closed = Promise.withResolvers<void>(), controller = new AbortController();
  let requests = 0, completed = 0;
  server.on("stream", (stream) => {
   requests++; opened.resolve();
   stream.on("error", () => { });
   stream.on("data", () => { });
   stream.on("close", () => closed.resolve());
  });
  try {
   server.listen(0, "127.0.0.1"); await once(server, "listening");
   const address = server.address();
   if (!address || typeof address === "string") throw new Error("missing loopback port");
   const store = new FileSystemArtifactStore(dir), source = await store.put(Buffer.alloc(2 * 1024 * 1024, 7), "audio/mpeg");
   let writes = 0;
   const output = { get: store.get.bind(store), verify: store.verify.bind(store), async put(...args: Parameters<typeof store.put>) { writes++; return store.put(...args); } };
   const client = new IsolatedMediaClient(store, { decoderServiceUrl: `http://127.0.0.1:${address.port}`, getAuthToken: async () => "fixture" });
   const call = client.reviewMedia({ sourceDigest: source.digest, programMediaType: "audio/mpeg", rate: 25, windows: [] }, output, { authorize: async () => { }, signal: () => controller.signal, complete: async () => { completed++; } });
   await opened.promise; controller.abort();
   await expect(call).rejects.toThrow();
   await closed.promise;
   expect(requests).toBe(1);
   expect(writes).toBe(0);
   expect(completed).toBe(0);
  } finally { server.close(); await rm(dir, { recursive: true, force: true }); }
 });
});
