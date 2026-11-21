import { describe, expect, test } from "bun:test";
import { once } from "node:events";
import { createServer, type RequestListener } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CloudGcsStorageDriver, GcsPreconditionError, type GcsSendBoundary } from "../src/gcs-driver.ts";
import { DETERMINISTIC_FETCH_GUARD_KEY, DETERMINISTIC_FETCH_GUARD_SYMBOL } from "../src/spend-authority.ts";

async function withGcsServer(handler: RequestListener, run: (origin: string) => Promise<void>): Promise<void> {
 const server = createServer(handler);
 server.listen(0, "127.0.0.1");
 await once(server, "listening");
 const address = server.address();
 if (address === null || typeof address === "string") throw new Error("missing loopback listener");
 try { await run(`http://127.0.0.1:${address.port}`); }
 finally {
  const closed = once(server, "close");
  server.close();
  server.closeAllConnections();
  await closed;
 }
}

describe("bounded GCS writes", () => {
 test("the deterministic guard stops native non-loopback sends before credential lookup", async () => {
  const previousKey = Reflect.get(globalThis, DETERMINISTIC_FETCH_GUARD_KEY);
  const previousSymbol = Reflect.get(globalThis, DETERMINISTIC_FETCH_GUARD_SYMBOL);
  Reflect.set(globalThis, DETERMINISTIC_FETCH_GUARD_KEY, true);
  Reflect.set(globalThis, DETERMINISTIC_FETCH_GUARD_SYMBOL, true);
  let credentials = 0;
  try {
   const driver = new CloudGcsStorageDriver(undefined, {
    getAccessToken: async () => { credentials++; throw new Error("unexpected credential lookup"); },
   });
   await expect(driver.guardedDelete("bucket", "staging", { precondition: { ifGenerationMatch: 42 } }, {
    authorize: async () => { throw new Error("unexpected authorization"); },
    signal: () => { throw new Error("unexpected signal"); },
   })).rejects.toThrow("Network access prohibited in deterministic test suite");
   expect(credentials).toBe(0);
  } finally {
   if (previousKey === undefined) Reflect.deleteProperty(globalThis, DETERMINISTIC_FETCH_GUARD_KEY);
   else Reflect.set(globalThis, DETERMINISTIC_FETCH_GUARD_KEY, previousKey);
   if (previousSymbol === undefined) Reflect.deleteProperty(globalThis, DETERMINISTIC_FETCH_GUARD_SYMBOL);
   else Reflect.set(globalThis, DETERMINISTIC_FETCH_GUARD_SYMBOL, previousSymbol);
  }
 });

 test("a hold during credential lookup and expiry during authorization make no request", async () => {
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  let active = true, now = 10, requests = 0, completed = 0, delay = true;
  await withGcsServer((request, response) => {
   requests++;
   request.resume();
   request.on("end", () => response.end('{"generation":"4"}'));
  }, async (origin) => {
   const driver = new CloudGcsStorageDriver(undefined, {
    origin, getAccessToken: async () => { if (delay) { entered.resolve(); await release.promise; } return "fixture"; },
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
   await withGcsServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
     const url = new URL(request.url!, "http://127.0.0.1");
     requests.push({ method: request.method!, url, body: Buffer.concat(chunks).toString() });
     if (request.method !== "DELETE") response.end('{"generation":"17"}');
     else if (url.searchParams.get("ifGenerationMatch") === "18") { response.statusCode = 412; response.end("generation changed"); }
     else { response.statusCode = 204; response.end(); }
    });
   }, async (origin) => {
    const driver = new CloudGcsStorageDriver(undefined, { origin, getAccessToken: async () => "fixture" });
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
    expect(completed).toBe(3);
   });
  } finally { await rm(dir, { recursive: true, force: true }); }
 });

 test("a cutoff aborts the actual in-flight request", async () => {
  const entered = Promise.withResolvers<void>(), controller = new AbortController();
  let requests = 0, completed = 0;
  await withGcsServer((request) => {
   requests++;
   request.resume();
   entered.resolve();
  }, async (origin) => {
   const driver = new CloudGcsStorageDriver(undefined, { origin, getAccessToken: async () => "fixture" });
   const send = driver.guardedDelete("bucket", "staging", { precondition: { ifGenerationMatch: 42 } }, { authorize: async () => { }, signal: () => controller.signal, complete: async () => { completed++; } });
   await entered.promise; controller.abort();
   await expect(send).rejects.toThrow();
   expect(requests).toBe(1);
   expect(completed).toBe(0);
  });
 });

 test("an early upload 412 stops the producer and drains the response before completing the permit", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gcs-early-412-"));
  const responseStarted = Promise.withResolvers<void>(), release = Promise.withResolvers<void>(), socketClosed = Promise.withResolvers<void>();
  const events: string[] = [];
  let requests = 0, received = 0, contentLength = 0, requestComplete = true;
  try {
   const file = join(dir, "large-source");
   await writeFile(file, Buffer.alloc(16 * 1024 * 1024, 0x61));
   await withGcsServer((request, response) => {
    requests++;
    contentLength = Number(request.headers["content-length"]);
    request.once("close", () => { requestComplete = request.complete; socketClosed.resolve(); });
    request.once("data", (chunk: Buffer) => {
     received += chunk.length;
     request.pause();
     response.writeHead(412, { "content-type": "text/plain" });
     response.on("finish", () => events.push("response-finished"));
     response.write("precondition ");
     responseStarted.resolve();
     void release.promise.then(() => response.end("failed"));
    });
   }, async (origin) => {
    const driver = new CloudGcsStorageDriver(undefined, {
     origin, getAccessToken: async () => "fixture", observeSocket: (socket) => { socket.once("close", () => events.push("transport-closed")); },
    });
    let completed = 0;
    const send = driver.guardedUploadFile("bucket", "review-staging/source", file, {
     contentType: "application/json", precondition: { ifGenerationMatch: 0 },
    }, {
     authorize: async () => { }, signal: () => new AbortController().signal,
     complete: async () => { completed++; events.push("permit-completed"); },
    });
    const result = send.then(() => null, (error: unknown) => error);
    try {
     await Promise.race([responseStarted.promise, result.then((error) => { throw error ?? new Error("upload ended before its response"); })]);
     expect(completed).toBe(0);
     release.resolve();
     expect(await result).toBeInstanceOf(GcsPreconditionError);
     await socketClosed.promise;
     expect(events).toEqual(["response-finished", "transport-closed", "permit-completed"]);
     expect(completed).toBe(1);
     expect(requests).toBe(1);
     expect(received).toBeGreaterThan(0);
     expect(received).toBeLessThan(contentLength);
     expect(requestComplete).toBe(false);
    } finally { release.resolve(); await result; }
   });
  } finally { await rm(dir, { recursive: true, force: true }); }
 });

 test("a delete 412 keeps its permit until the response body closes", async () => {
  const responseStarted = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const events: string[] = [];
  let requests = 0, completed = 0;
  await withGcsServer((request, response) => {
   requests++;
   request.resume();
   response.writeHead(412, { "content-type": "text/plain" });
   response.on("finish", () => events.push("response-finished"));
   response.write("precondition ");
   responseStarted.resolve();
   void release.promise.then(() => response.end("failed"));
  }, async (origin) => {
   const driver = new CloudGcsStorageDriver(undefined, {
    origin, getAccessToken: async () => "fixture", observeSocket: (socket) => { socket.once("close", () => events.push("transport-closed")); },
   });
   const send = driver.guardedDelete("bucket", "review-staging/source", { precondition: { ifGenerationMatch: 17 } }, {
    authorize: async () => { }, signal: () => new AbortController().signal,
    complete: async () => { completed++; events.push("permit-completed"); },
   });
   const result = send.then(() => null, (error: unknown) => error);
   try {
    await Promise.race([responseStarted.promise, result.then((error) => { throw error ?? new Error("delete ended before its response"); })]);
    expect(completed).toBe(0);
    release.resolve();
    expect(await result).toBeInstanceOf(GcsPreconditionError);
    expect(events).toEqual(["response-finished", "transport-closed", "permit-completed"]);
    expect(completed).toBe(1);
    expect(requests).toBe(1);
   } finally { release.resolve(); await result; }
  });
 });

 test("an aborted 412 response retains the permit", async () => {
  const responseStarted = Promise.withResolvers<void>(), controller = new AbortController();
  let requests = 0, completed = 0;
  await withGcsServer((request, response) => {
   requests++;
   request.resume();
   response.writeHead(412, { "content-length": "100" });
   response.write("unfinished");
   responseStarted.resolve();
  }, async (origin) => {
   const driver = new CloudGcsStorageDriver(undefined, { origin, getAccessToken: async () => "fixture" });
   const send = driver.guardedDelete("bucket", "review-staging/source", { precondition: { ifGenerationMatch: 17 } }, {
    authorize: async () => { }, signal: () => controller.signal, complete: async () => { completed++; },
   });
   const result = send.then(() => null, (error: unknown) => error);
   await Promise.race([responseStarted.promise, result.then((error) => { throw error ?? new Error("delete ended before abort"); })]);
   controller.abort();
   expect(await result).toBeInstanceOf(Error);
   expect(completed).toBe(0);
   expect(requests).toBe(1);
  });
 });

 for (const failure of ["lost-response", "truncated-412"] as const) {
  test(`${failure} retains the permit and never retries`, async () => {
   let requests = 0, completed = 0;
   await withGcsServer((request, response) => {
    requests++;
    request.resume();
    if (failure === "lost-response") request.socket.destroy();
    else {
     response.writeHead(412, { "content-length": "100" });
     response.write("partial", () => request.socket.destroy());
    }
   }, async (origin) => {
    const driver = new CloudGcsStorageDriver(undefined, { origin, getAccessToken: async () => "fixture" });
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
