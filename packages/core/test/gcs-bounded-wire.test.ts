import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CloudGcsStorageDriver, GcsPreconditionError, type GcsSendBoundary } from "../src/gcs-driver.ts";

const loopbackFetch = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
 const url = new URL(input instanceof Request ? input.url : String(input));
 if (url.protocol !== "http:" || url.hostname !== "127.0.0.1") throw new Error("test fetch requires loopback");
 return Bun.fetch(url, { ...init, redirect: "error", proxy: false });
};

async function withGcsServer(handler: (request: Request, stop: () => void) => Response | Promise<Response>, run: (origin: string) => Promise<void>): Promise<void> {
 let stopped = false;
 const server = Bun.serve({
  hostname: "127.0.0.1", port: 0,
  fetch(request, current) { return handler(request, () => { stopped = true; current.stop(true); }); },
 });
 try { await run(server.url.origin); }
 finally { if (!stopped) server.stop(true); }
}

describe("bounded GCS writes", () => {
 test("the loopback adapter refuses non-loopback requests", () => {
  expect(() => loopbackFetch("https://storage.googleapis.com/")).toThrow("test fetch requires loopback");
 });

 test("a hold during credential lookup and expiry during authorization make no request", async () => {
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  let active = true, now = 10, requests = 0, completed = 0, delay = true;
  await withGcsServer(async (request) => {
   requests++;
   await request.arrayBuffer();
   return new Response('{"generation":"4"}');
  }, async (origin) => {
   const driver = new CloudGcsStorageDriver(undefined, {
    origin, fetch: loopbackFetch, getAccessToken: async () => { if (delay) { entered.resolve(); await release.promise; } return "fixture"; },
   });
   const boundary: GcsSendBoundary = {
    async authorize() { if (!active) throw new Error("hold"); },
    signal() { if (now >= 100) throw new Error("cutoff"); return new AbortController().signal; },
    async complete() { completed++; },
   };
   const options = { contentType: "application/json", precondition: { ifGenerationMatch: 0 } };
   const old = driver.guardedUpload("bucket", "source", Buffer.from("{}"), options, boundary);
   await entered.promise;
   active = false; release.resolve();
   await expect(old).rejects.toThrow("hold");
   expect(requests).toBe(0);
   active = true; delay = false;
   const late: GcsSendBoundary = { async authorize() { now = 100; }, signal: boundary.signal };
   await expect(driver.guardedUpload("bucket", "source", Buffer.from("{}"), options, late)).rejects.toThrow("cutoff");
   expect(requests).toBe(0);
   expect(completed).toBe(0);
   now = 10;
   expect(await driver.guardedUpload("bucket", "source", Buffer.from("{}"), options, boundary)).toEqual({ generation: 4 });
   expect(requests).toBe(1);
   expect(completed).toBe(1);
  });
 });

 test("streams create-only metadata and generation-fenced deletes without retrying", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gcs-bounded-wire-"));
  try {
   const file = join(dir, "payload"), payload = Buffer.from("staged media");
   await writeFile(file, payload);
   const requests: { method: string; url: URL; body: string }[] = [];
   let completed = 0;
   await withGcsServer(async (request) => {
    const url = new URL(request.url);
    requests.push({ method: request.method, url, body: await request.text() });
    if (request.method !== "DELETE") return new Response('{"generation":"17"}');
    if (url.searchParams.get("ifGenerationMatch") === "18") return new Response("generation changed", { status: 412 });
    return new Response(null, { status: 204 });
   }, async (origin) => {
    const driver = new CloudGcsStorageDriver(undefined, { origin, fetch: loopbackFetch, getAccessToken: async () => "fixture" });
    const boundary: GcsSendBoundary = { authorize: async () => { }, signal: () => new AbortController().signal, complete: async () => { completed++; } };
    const uploaded = await driver.guardedUploadFile("bucket", "review-staging/a", file, {
     contentType: "video/mp4", metadata: { digest: "sha256:fixture", bytes: String(payload.length) }, precondition: { ifGenerationMatch: 0 },
    }, boundary);
    expect(uploaded.generation).toBe(17);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.url.searchParams.get("ifGenerationMatch")).toBe("0");
    expect(requests[0]!.url.searchParams.get("uploadType")).toBe("multipart");
    expect(requests[0]!.body).toContain("staged media");
    expect(requests[0]!.body).toContain('"digest":"sha256:fixture"');
    expect(await driver.guardedDelete("bucket", "review-staging/a", { precondition: { ifGenerationMatch: 17 } }, boundary)).toBe(true);
    expect(requests).toHaveLength(2);
    expect(requests[1]!.url.searchParams.get("ifGenerationMatch")).toBe("17");
    await expect(driver.guardedDelete("bucket", "review-staging/a", { precondition: { ifGenerationMatch: 18 } }, boundary)).rejects.toBeInstanceOf(GcsPreconditionError);
    expect(requests).toHaveLength(3);
    expect(completed).toBe(2);
   });
  } finally { await rm(dir, { recursive: true, force: true }); }
 });

 test("a cutoff aborts the actual in-flight request", async () => {
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<Response>(), controller = new AbortController();
  let requests = 0, completed = 0;
  await withGcsServer(() => {
   requests++;
   entered.resolve();
   return release.promise;
  }, async (origin) => {
   const driver = new CloudGcsStorageDriver(undefined, { origin, fetch: loopbackFetch, getAccessToken: async () => "fixture" });
   const send = driver.guardedDelete("bucket", "staging", { precondition: { ifGenerationMatch: 42 } }, { authorize: async () => { }, signal: () => controller.signal, complete: async () => { completed++; } });
   try {
    await entered.promise; controller.abort();
    await expect(send).rejects.toThrow();
    expect(requests).toBe(1);
    expect(completed).toBe(0);
   } finally { release.resolve(new Response(null, { status: 204 })); }
  });
 });

 test("an early upload 412 retains the permit when transport closure is unobservable", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gcs-early-412-"));
  const responseHeaders = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const events: string[] = [];
  let requests = 0, received = 0, contentLength = 0;
  try {
   const file = join(dir, "large-source");
   await writeFile(file, Buffer.alloc(16 * 1024 * 1024, 0x61));
   await withGcsServer(async (request) => {
    requests++;
    contentLength = Number(request.headers.get("content-length"));
    const first = await request.body!.getReader().read();
    received = first.value?.byteLength ?? 0;
    const stream = new ReadableStream<Uint8Array>({
     start(controller) {
      controller.enqueue(new TextEncoder().encode("precondition "));
      void release.promise.then(() => {
       try { events.push("response-finished"); controller.enqueue(new TextEncoder().encode("failed")); controller.close(); } catch { }
      });
     },
    });
    return new Response(stream, { status: 412 });
   }, async (origin) => {
    const driver = new CloudGcsStorageDriver(undefined, {
     origin, getAccessToken: async () => "fixture",
     fetch: async (input, init) => { const response = await loopbackFetch(input, init); if (response.status === 412) responseHeaders.resolve(); return response; },
    });
    let completed = 0;
    const send = driver.guardedUploadFile("bucket", "review-staging/source", file, {
     contentType: "application/json", precondition: { ifGenerationMatch: 0 },
    }, {
     authorize: async () => { }, signal: () => AbortSignal.timeout(10_000),
     complete: async () => { completed++; events.push("permit-completed"); },
    });
    const result = send.then(() => null, (error: unknown) => error);
    try {
     await Promise.race([responseHeaders.promise, result.then((error) => { throw error ?? new Error("upload ended before its response"); })]);
     expect(completed).toBe(0);
     release.resolve();
     expect(await result).toBeInstanceOf(GcsPreconditionError);
     expect(events).toEqual(["response-finished"]);
     expect(completed).toBe(0);
     expect(requests).toBe(1);
     expect(received).toBeGreaterThan(0);
     expect(received).toBeLessThan(contentLength);
    } finally { release.resolve(); await result; }
   });
  } finally { await rm(dir, { recursive: true, force: true }); }
 });

 test("an early upload 412 is read to its end before the upload is stopped", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gcs-412-order-"));
  const waiting = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  const events: string[] = [];
  let completed = 0;
  try {
   const file = join(dir, "source");
   await writeFile(file, Buffer.alloc(256 * 1024, 0x61));
   // The fetch contract as Bun implements it: an upload that errors while the response is open terminates the exchange and
   // errors the response body, and a response that finishes cancels what is left of the upload. Stopping the upload while the
   // 412 is still open fails the request here every time, where the real transport only loses that race now and then.
   const transport = async (_input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    if (!(init?.body instanceof ReadableStream)) throw new Error("expected a streamed upload");
    const upload = init.body.getReader();
    await upload.read();
    let open = true, pulls = 0;
    let response!: ReadableStreamDefaultController<Uint8Array>;
    void upload.closed.catch((error: unknown) => {
     if (!open) return;
     events.push("upload-stopped-during-response");
     response.error(error);
    });
    return new Response(new ReadableStream<Uint8Array>({
     start(controller) { response = controller; },
     async pull(controller) {
      if (++pulls === 1) { controller.enqueue(new TextEncoder().encode("precondition ")); return; }
      waiting.resolve();
      await finish.promise;
      try {
       open = false;
       events.push("response-finished");
       controller.enqueue(new TextEncoder().encode("failed"));
       controller.close();
       await upload.cancel();
      } catch { }
     },
    }, { highWaterMark: 0 }), { status: 412 });
   };
   const driver = new CloudGcsStorageDriver(undefined, { origin: "http://127.0.0.1:1", getAccessToken: async () => "fixture", fetch: transport });
   const send = driver.guardedUploadFile("bucket", "review-staging/source", file, {
    contentType: "application/json", precondition: { ifGenerationMatch: 0 },
   }, {
    authorize: async () => { }, signal: () => AbortSignal.timeout(10_000),
    complete: async () => { completed++; events.push("permit-completed"); },
   });
   const result = send.then(() => null, (error: unknown) => error);
   try {
    await Promise.race([waiting.promise, result.then((error) => { throw error ?? new Error("upload ended before its response"); })]);
    // Every step the driver could take to stop the upload is a next-tick or microtask hop. Let them all land first.
    const turn = Promise.withResolvers<void>();
    setImmediate(turn.resolve);
    await turn.promise;
    finish.resolve();
    expect(await result).toBeInstanceOf(GcsPreconditionError);
    expect(events).toEqual(["response-finished"]);
    expect(completed).toBe(0);
   } finally { finish.resolve(); await result; }
  } finally { await rm(dir, { recursive: true, force: true }); }
 });

 test("a delete 412 drains its body and retains the permit when transport closure is unobservable", async () => {
  const responseHeaders = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const events: string[] = [];
  let requests = 0, completed = 0;
  await withGcsServer(() => {
   requests++;
   return new Response(new ReadableStream<Uint8Array>({
    start(controller) {
     controller.enqueue(new TextEncoder().encode("precondition "));
     void release.promise.then(() => {
      try { events.push("response-finished"); controller.enqueue(new TextEncoder().encode("failed")); controller.close(); } catch { }
     });
    },
   }), { status: 412 });
  }, async (origin) => {
   const driver = new CloudGcsStorageDriver(undefined, {
    origin, getAccessToken: async () => "fixture",
    fetch: async (input, init) => { const response = await loopbackFetch(input, init); if (response.status === 412) responseHeaders.resolve(); return response; },
   });
   const send = driver.guardedDelete("bucket", "review-staging/source", { precondition: { ifGenerationMatch: 17 } }, {
    authorize: async () => { }, signal: () => AbortSignal.timeout(10_000),
    complete: async () => { completed++; events.push("permit-completed"); },
   });
   const result = send.then(() => null, (error: unknown) => error);
   try {
    await Promise.race([responseHeaders.promise, result.then((error) => { throw error ?? new Error("delete ended before its response"); })]);
    expect(completed).toBe(0);
    release.resolve();
    expect(await result).toBeInstanceOf(GcsPreconditionError);
    expect(events).toEqual(["response-finished"]);
    expect(completed).toBe(0);
    expect(requests).toBe(1);
   } finally { release.resolve(); await result; }
  });
 });

 test("an aborted 412 response retains the permit", async () => {
  const responseHeaders = Promise.withResolvers<void>(), release = Promise.withResolvers<void>(), controller = new AbortController();
  let requests = 0, completed = 0;
  await withGcsServer(() => {
   requests++;
   return new Response(new ReadableStream<Uint8Array>({
    start(stream) {
     stream.enqueue(new TextEncoder().encode("unfinished"));
     void release.promise.then(() => { try { stream.close(); } catch { } });
    },
   }), { status: 412 });
  }, async (origin) => {
   const driver = new CloudGcsStorageDriver(undefined, {
    origin, getAccessToken: async () => "fixture",
    fetch: async (input, init) => { const response = await loopbackFetch(input, init); if (response.status === 412) responseHeaders.resolve(); return response; },
   });
   const send = driver.guardedDelete("bucket", "review-staging/source", { precondition: { ifGenerationMatch: 17 } }, {
    authorize: async () => { }, signal: () => AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]), complete: async () => { completed++; },
   });
   const result = send.then(() => null, (error: unknown) => error);
   try {
    await Promise.race([responseHeaders.promise, result.then((error) => { throw error ?? new Error("delete ended before abort"); })]);
    controller.abort();
    expect(await result).toBeInstanceOf(Error);
    expect(completed).toBe(0);
    expect(requests).toBe(1);
   } finally { release.resolve(); }
  });
 });

 for (const failure of ["lost-response", "truncated-412"] as const) {
  test(`${failure} retains the permit and never retries`, async () => {
   let requests = 0, completed = 0;
   await withGcsServer((_request, stop) => {
    requests++;
    if (failure === "lost-response") { stop(); return new Response("connection closed"); }
    return new Response(new ReadableStream<Uint8Array>({
     start(controller) { controller.enqueue(new TextEncoder().encode("partial")); },
     pull(controller) { controller.error(new Error("response truncated")); },
    }), { status: 412, headers: { "content-length": "100" } });
   }, async (origin) => {
    const driver = new CloudGcsStorageDriver(undefined, { origin, fetch: loopbackFetch, getAccessToken: async () => "fixture" });
    const result = await driver.guardedDelete("bucket", "review-staging/source", { precondition: { ifGenerationMatch: 17 } }, {
     authorize: async () => { }, signal: () => new AbortController().signal, complete: async () => { completed++; },
    }).then(() => null, (error: unknown) => error);
    expect(result).toBeInstanceOf(Error);
    expect(result).not.toBeInstanceOf(GcsPreconditionError);
    expect(requests).toBe(1);
    expect(completed).toBe(0);
   });
  });
 }
});
