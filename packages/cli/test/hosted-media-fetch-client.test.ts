import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import type { connect } from "node:http2";
import { Readable } from "node:stream";
import { createHostedMediaDownloader } from "../src/hosted-media-fetch-client.ts";

type Reply = { bytes?: Buffer; chunks?: readonly Buffer[]; type?: string; status?: number; digest?: string; length?: string | null; beforeHeaders?: "close" | "error" };
const hash = (bytes: Uint8Array) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

function harness(reply: Reply, options: { maxBytes?: number; assertLeaseActive?: () => void; token?: string } = {}) {
 const bytes = reply.bytes ?? Buffer.from("media");
 const calls: { audience?: string; headers?: Record<string, unknown>; body?: string; closed: boolean; reads: number } = { closed: false, reads: 0 };
 const session = new EventEmitter() as EventEmitter & {
  request: (headers: Record<string, unknown>) => Readable & { end: (body: string) => void; close: () => void };
  close: () => void;
  destroy: () => void;
 };
 session.request = headers => {
  calls.headers = headers;
  const chunks = reply.chunks ?? [bytes]; let index = 0;
  const request = new Readable({
   read() { calls.reads++; this.push(chunks[index++] ?? null); },
  }) as Readable & { end: (body: string) => void; close: () => void };
  request.end = body => {
   calls.body = body;
   queueMicrotask(() => {
    if (reply.beforeHeaders === "close") { request.emit("close"); return; }
    if (reply.beforeHeaders === "error") { request.emit("error", new Error("request failed")); return; }
    request.emit("response", {
     ":status": reply.status ?? 200, "content-type": reply.type ?? "image/png", "x-backlot-digest": reply.digest ?? hash(bytes),
     ...(reply.length === null ? {} : { "content-length": reply.length ?? String(bytes.length) }),
    });
   });
  };
  request.close = () => { calls.closed = true; };
  return request;
 };
 session.close = () => { calls.closed = true; };
 session.destroy = () => { calls.closed = true; };
 const downloader = createHostedMediaDownloader({
  serviceUrl: "https://broker.example.com/", maxBytes: options.maxBytes ?? 1024, timeoutMs: 1000,
  assertLeaseActive: options.assertLeaseActive ?? (() => { }),
 }, {
  getIdToken: async audience => { calls.audience = audience; return options.token ?? "test-token"; },
  connect: (() => session) as unknown as typeof connect,
 });
 return { downloader, calls };
}

function fetchHarness(reply: Reply, maxBytes = 1024) {
 const bytes = reply.bytes ?? Buffer.from("media");
 const calls = { reads: 0, cancelled: false };
 const downloader = createHostedMediaDownloader({
  serviceUrl: "https://broker.example.com/", maxBytes, timeoutMs: 1000, assertLeaseActive: () => { },
 }, {
  getIdToken: async () => "fake-token",
  fetch: async () => {
   const chunks = reply.chunks ?? [bytes]; let index = 0;
   const body = new ReadableStream<Uint8Array>({
    pull(controller) {
     calls.reads++;
     const next = chunks[index++];
     if (next === undefined) controller.close();
     else controller.enqueue(next);
    },
    cancel() { calls.cancelled = true; },
   }, { highWaterMark: 0 });
   const headers = new Headers({
    "content-type": reply.type ?? "image/png", "x-backlot-digest": reply.digest ?? hash(bytes),
   });
   if (reply.length !== null) headers.set("content-length", reply.length ?? String(bytes.length));
   return new Response(body, { status: reply.status ?? 200, headers });
  },
 });
 return { downloader, calls };
}

describe("hosted media fetch client", () => {
 test("accepts exactly the explicitly allowed GLB type and calls only the configured broker", async () => {
  const bytes = Buffer.from("bounded-glb");
  const { downloader, calls } = harness({ bytes, chunks: [bytes.subarray(0, 3), bytes.subarray(3)], type: "model/gltf-binary" });
  const result = await downloader("studio.fal", "https://v3.fal.media/result.glb", ["model/gltf-binary"]);
  expect(Buffer.from(result.bytes)).toEqual(bytes); expect(result.mediaType).toBe("model/gltf-binary");
  expect(calls.audience).toBe("https://broker.example.com");
  expect(calls.headers?.[":path"]).toBe("/fetch"); expect(calls.headers?.authorization).toBe("Bearer test-token");
  expect(JSON.parse(calls.body!)).toEqual({ provider: "studio.fal", types: ["model/gltf-binary"], url: "https://v3.fal.media/result.glb" });
  expect(calls.closed).toBe(true);
 });

 test("sends exactly the allowed types it was given, and the legacy body without them", async () => {
  const { downloader, calls } = harness({ type: "image/webp" });
  await downloader("studio.fal", "https://v3.fal.media/a", ["image/png", "image/webp"]);
  expect(JSON.parse(calls.body!)).toEqual({ provider: "studio.fal", types: ["image/png", "image/webp"], url: "https://v3.fal.media/a" });
  const legacy = harness({ type: "image/png" });
  await legacy.downloader("fal.flux", "https://v3.fal.media/a");
  expect(JSON.parse(legacy.calls.body!)).toEqual({ provider: "fal.flux", url: "https://v3.fal.media/a" });
 });

 test("rejects a returned type outside the exact route list and leaves the legacy default unchanged", async () => {
  await expect(harness({ type: "model/gltf-binary" }).downloader("studio.fal", "https://v3.fal.media/a", ["image/png"])).rejects.toThrow("response invalid");
  await expect(harness({ type: "model/gltf-binary" }).downloader("fal.flux", "https://v3.fal.media/a")).rejects.toThrow("response invalid");
  for (const type of ["image/png", "audio/mpeg", "video/mp4", "application/octet-stream"]) {
   const result = await harness({ type }).downloader("fal.flux", "https://v3.fal.media/a");
   expect(result.mediaType).toBe(type);
  }
  await expect(harness({ type: "application/zip" }).downloader("fal.flux", "https://v3.fal.media/a")).rejects.toThrow("response invalid");
 });

 test("rejects digest, length, empty body, status and upper bound mismatches", async () => {
  for (const reply of [
   { digest: `sha256:${"0".repeat(64)}` }, { digest: "bad" }, { length: "100" },
   { length: "-1" }, { bytes: Buffer.alloc(0) }, { status: 400 },
  ]) await expect(harness(reply).downloader("fal.flux", "https://v3.fal.media/a")).rejects.toThrow("response invalid");
  await expect(harness({ bytes: Buffer.alloc(9) }, { maxBytes: 8 }).downloader("fal.flux", "https://v3.fal.media/a")).rejects.toThrow("exceeds limit");
 });

 test("rejects an invalid type list or token before connecting and rechecks the lease after the response", async () => {
  for (const types of [[], ["image/*"], ["Image/PNG"], ["image/png", "image/png"]]) {
   const { downloader, calls } = harness({});
   await expect(downloader("fal.flux", "https://v3.fal.media/a", types)).rejects.toThrow("Invalid media fetch types");
   expect(calls.body).toBeUndefined();
  }
  const unauthorized = harness({}, { token: "bad\ntoken" });
  await expect(unauthorized.downloader("fal.flux", "https://v3.fal.media/a")).rejects.toThrow("authentication failed");
  expect(unauthorized.calls.body).toBeUndefined();
  let checks = 0;
  const expired = harness({}, { assertLeaseActive: () => { if (++checks === 3) throw new Error("lease lost"); } });
  await expect(expired.downloader("fal.flux", "https://v3.fal.media/a")).rejects.toThrow("lease lost");
  expect(expired.calls.closed).toBe(true);
 });

 test("uses only an injected guarded fetch and token, with no startup request or redirect fallback", async () => {
  const calls: { url: string; init: RequestInit | undefined }[] = [];
  let tokens = 0;
  const download = createHostedMediaDownloader({ serviceUrl: "https://broker.example.com/", maxBytes: 8, timeoutMs: 1000, assertLeaseActive: () => { } }, {
   getIdToken: async audience => { expect(audience).toBe("https://broker.example.com"); tokens++; return "fake-token"; },
   fetch: async (input, init) => {
    calls.push({ url: String(input), init });
    return new Response("bytes", { headers: { "content-type": "model/gltf-binary", "content-length": "5", "x-backlot-digest": hash(Buffer.from("bytes")) } });
   },
  });
  expect(tokens).toBe(0); expect(calls).toHaveLength(0);
  expect(() => createHostedMediaDownloader({ serviceUrl: "https://broker.example.com/", maxBytes: 8, timeoutMs: 1000, assertLeaseActive: () => { } }, { getIdToken: async () => "fake-token" } as never)).toThrow("Invalid media fetch transport");
  const result = await download("studio.fal", "https://v3.fal.media/file", ["model/gltf-binary"]);
  expect(Buffer.from(result.bytes).toString()).toBe("bytes");
  expect(calls).toHaveLength(1); expect(calls[0]?.url).toBe("https://broker.example.com/fetch");
  expect(calls[0]?.init?.redirect).toBe("error"); expect(new Headers(calls[0]?.init?.headers).get("authorization")).toBe("Bearer fake-token");
  const refused = createHostedMediaDownloader({ serviceUrl: "https://broker.example.com/", maxBytes: 8, timeoutMs: 1000, assertLeaseActive: () => { } }, {
   getIdToken: async () => "fake-token", fetch: async () => { throw new Error("guard refused"); },
  });
  await expect(refused("studio.fal", "https://v3.fal.media/file", ["model/gltf-binary"])).rejects.toThrow("guard refused");
 });

 test("enforces digest, response limit and exact type through guarded fetch", async () => {
  for (const [type, digest, maxBytes, error] of [
   ["model/gltf-binary", `sha256:${"0".repeat(64)}`, 16, "response invalid"],
   ["image/png", hash(Buffer.from("bytes")), 16, "response invalid"],
   ["model/gltf-binary", hash(Buffer.from("bytes")), 4, "exceeds limit"],
  ] as const) {
   const download = createHostedMediaDownloader({ serviceUrl: "https://broker.example.com/", maxBytes, timeoutMs: 1000, assertLeaseActive: () => { } }, {
    getIdToken: async () => "fake-token",
    fetch: async () => new Response("bytes", { headers: { "content-type": type, "content-length": "5", "x-backlot-digest": digest } }),
   });
   await expect(download("studio.fal", "https://v3.fal.media/file", ["model/gltf-binary"])).rejects.toThrow(error);
  }
 });

 test("requires a bounded content length before reading on both broker transports", async () => {
  for (const transport of ["http2", "fetch"] as const) {
   const make = (reply: Reply, maxBytes = 8) => transport === "http2" ? harness(reply, { maxBytes }) : fetchHarness(reply, maxBytes);
   for (const length of [null, "", "0", "-1", "1.5", "9007199254740992"] as const) {
    const { downloader, calls } = make({ length });
    await expect(downloader("fal.flux", "https://v3.fal.media/a")).rejects.toThrow("response invalid");
    expect(calls.reads).toBe(0);
   }
   const oversized = make({ length: "9" });
   await expect(oversized.downloader("fal.flux", "https://v3.fal.media/a")).rejects.toThrow("exceeds limit");
   expect(oversized.calls.reads).toBe(0);
   const bytes = Buffer.from("abcdef");
   const chunks = [bytes.subarray(0, 3), bytes.subarray(3)];
   const exact = make({ bytes, chunks, length: "6" }, 6);
   const result = await exact.downloader("fal.flux", "https://v3.fal.media/a");
   expect(Buffer.from(result.bytes)).toEqual(bytes);
   expect(exact.calls.reads).toBeGreaterThan(0);
   for (const length of ["4", "8"]) {
    const mismatch = make({ bytes, chunks, length });
    await expect(mismatch.downloader("fal.flux", "https://v3.fal.media/a")).rejects.toThrow("response invalid");
    expect(mismatch.calls.reads).toBeGreaterThan(0);
   }
  }
 });

 test("rejects HTTP/2 close and error before response headers without reading", async () => {
  for (const beforeHeaders of ["close", "error"] as const) {
   const { downloader, calls } = harness({ beforeHeaders });
   await expect(downloader("fal.flux", "https://v3.fal.media/a")).rejects.toThrow(beforeHeaders === "close" ? "response invalid" : "request failed");
   expect(calls.reads).toBe(0); expect(calls.closed).toBe(true);
  }
 });
});
