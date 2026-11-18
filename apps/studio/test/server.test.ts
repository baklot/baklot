import { describe, expect, spyOn, test } from "bun:test";
import { request } from "node:http";
import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { connect } from "node:net";
import type { StateDatabase, StateTransaction } from "../../../packages/pipeline/src/hosted/production-state.ts";
import { MemoryStateDatabase } from "../../../packages/pipeline/src/hosted/memory-state.ts";
import { createStudioServer } from "../server/app.ts";
import { EgressRefused, createVendorFetchGuard } from "../server/deps.ts";
import { compileRoutes, dispatchRequest, HttpError, JSON_BODY_LIMIT, MCP_BODY_LIMIT, type SetCookieOptions, type StudioRouteModule } from "../server/http.ts";
import { closeServer, listenLoopback, loopbackRequest, testDeps } from "./support.ts";

const CSP = "default-src 'self'; frame-ancestors 'none'; base-uri 'none'";
const DIGEST = "ab12".repeat(16);

function countingDb(inner: StateDatabase): { db: StateDatabase; transactions(): number } {
  let count = 0;
  const db: StateDatabase = {
    transaction: <T>(body: (tx: StateTransaction) => Promise<T>) => {
      count++;
      return inner.transaction(body);
    },
    get: <T>(path: string) => inner.get<T>(path),
    listActions: (accountKey, productionId) => inner.listActions(accountKey, productionId),
  };
  return { db, transactions: () => count };
}

function probes(counter: { invoked: number }): StudioRouteModule {
  return [
    {
      method: "POST",
      path: "/test/body",
      handle: (ctx) => {
        counter.invoked++;
        ctx.json(200, { bytes: ctx.body.length });
      },
    },
    {
      method: "POST",
      path: "/test/mcp",
      bodyLimit: MCP_BODY_LIMIT,
      handle: (ctx) => ctx.json(200, { bytes: ctx.body.length }),
    },
    { method: "GET", path: "/test/bodyless", handle: (ctx) => ctx.json(200, { bytes: ctx.body.length }) },
    { method: "GET", path: "/test/throw", handle: () => { throw new Error("boom: internal detail"); } },
    {
      method: "GET",
      path: "/test/cookie",
      handle: (ctx) => {
        ctx.setCookie("__Host-baklot-studio", "abc123", { httpOnly: true, secure: true });
        ctx.json(200, { ok: true });
      },
    },
    {
      method: "GET",
      path: "/test/cookie-raw",
      handle: (ctx) => ctx.send(200, { "set-cookie": "sid=abc; Path=/" }, ""),
    },
    {
      method: "GET",
      path: "/test/cookie-unsafe",
      handle: (ctx) => {
        const unsafe = { httpOnly: false, secure: false } as unknown as SetCookieOptions;
        ctx.setCookie("sid", "abc", unsafe);
        ctx.json(200, { ok: true });
      },
    },
    { method: "GET", path: "/test/silent", handle: () => undefined },
    { method: "GET", path: "/test/refuse", handle: () => { throw new HttpError(403, "origin_refused"); } },
    {
      method: "GET",
      path: "/test/throw-private",
      handle: () => { throw Object.assign(new Error(`refused studioEmailCodes/${DIGEST} for person@example.com`), { code: 3 }); },
    },
  ];
}

const STREAMED_BODY_SIZE = 1024 * 1024;
const STREAMED_BODY_CHUNK = Buffer.alloc(32 * 1024, 97);

type StreamingResponse = { status: number; body: string; connection: string | undefined; startedWhileWriting: boolean };

function streamingRequest(port: number, method: string, path: string, headers: Readonly<Record<string, string>> = {}): Promise<StreamingResponse> {
  const { promise, resolve, reject } = Promise.withResolvers<StreamingResponse>();
  let written = 0;
  let finishedWriting = false;
  let response: StreamingResponse | undefined;
  let responseStatus: number | undefined;
  let responseStartedAt = 0;
  let settled = false;
  let sawHeaders = false;
  let waitingForHeaders = false;
  const req = request({
    host: "127.0.0.1",
    port,
    method,
    path,
    headers: { "content-length": String(STREAMED_BODY_SIZE), connection: "keep-alive", ...headers },
    agent: false,
  }, (res) => {
    const startedWhileWriting = written < STREAMED_BODY_SIZE;
    responseStatus = res.statusCode;
    responseStartedAt = written;
    sawHeaders = true;
    if (waitingForHeaders) {
      waitingForHeaders = false;
      setImmediate(writeNext);
    }
    const chunks: Buffer[] = [];
    res.on("data", (chunk: Buffer) => chunks.push(chunk));
    res.on("error", fail);
    res.on("aborted", () => fail(new Error(`response aborted after starting at ${responseStartedAt} bytes`), false));
    res.on("end", () => {
      response = { status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8"), connection: res.headers.connection, startedWhileWriting };
      complete();
    });
  });
  // A real socket deadline detects a stalled connection without relying on the test runner's global timeout.
  const timer = setTimeout(() => fail(new Error(`request timed out after writing ${written} bytes`)), 5_000);
  function fail(error: Error, destroy = true): void {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    if (destroy && !req.destroyed) req.destroy();
    reject(error);
  }
  function complete(): void {
    if (settled || !finishedWriting || response === undefined) return;
    settled = true;
    clearTimeout(timer);
    resolve(response);
  }
  req.on("error", fail);
  req.on("close", () => {
    if (!settled && !finishedWriting) fail(new Error(`request closed before finish after writing ${written} bytes; response ${responseStatus ?? "none"} started at ${responseStartedAt} bytes`), false);
  });
  req.on("finish", () => {
    finishedWriting = true;
    complete();
  });
  function writeNext(): void {
    if (settled) return;
    if (written === STREAMED_BODY_SIZE) {
      req.end();
      return;
    }
    if (!sawHeaders && written >= 128 * 1024) {
      waitingForHeaders = true;
      return;
    }
    const ready = req.write(STREAMED_BODY_CHUNK);
    written += STREAMED_BODY_CHUNK.length;
    // Hold part of the body until the response starts, then finish the real socket write.
    if (ready) setImmediate(writeNext);
    else req.once("drain", () => setImmediate(writeNext));
  }
  writeNext();
  return promise;
}

type UnfinishedResponse = { wire: string; sent: number; elapsed: number };

function unfinishedRequest(port: number, keepWriting: boolean): Promise<UnfinishedResponse> {
  const { promise, resolve, reject } = Promise.withResolvers<UnfinishedResponse>();
  const started = performance.now();
  const chunk = Buffer.concat([Buffer.from(`${STREAMED_BODY_CHUNK.length.toString(16)}\r\n`), STREAMED_BODY_CHUNK, Buffer.from("\r\n")]);
  const socket = connect({ host: "127.0.0.1", port });
  const response: Buffer[] = [];
  let sent = 0;
  let closed = false;
  let writeError: Error | undefined;
  // This socket deadline detects a missing server cutoff; fake timers cannot exercise the network clock.
  const timer = setTimeout(() => {
    socket.destroy();
    reject(new Error(`unfinished request did not close; sent ${sent} bytes; error ${writeError ?? "none"}`));
  }, 8_000);
  socket.on("connect", () => {
    socket.write("POST /no/such/route HTTP/1.1\r\nHost: localhost\r\nTransfer-Encoding: chunked\r\nConnection: keep-alive\r\n\r\n");
    writeNext();
  });
  socket.on("data", (data: Buffer) => response.push(data));
  socket.on("error", (error) => { writeError = error; });
  socket.on("close", () => {
    closed = true;
    clearTimeout(timer);
    resolve({ wire: Buffer.concat(response).toString("utf8"), sent, elapsed: performance.now() - started });
  });
  function writeNext(): void {
    if (closed || sent >= 16 * 1024 * 1024) return;
    const ready = socket.write(chunk);
    sent += STREAMED_BODY_CHUNK.length;
    if (!keepWriting) return;
    if (ready) setImmediate(writeNext);
    else socket.once("drain", () => setImmediate(writeNext));
  }
  return promise;
}

describe("studio HTTP server", () => {
  test("early answers survive a streaming one-megabyte body", async () => {
    const server = createStudioServer(testDeps());
    let finishedBeforeBodyEnd = 0;
    let finishedBeforeBodyComplete = 0;
    server.prependListener("request", (req, res) => {
      let ended = false;
      req.once("end", () => { ended = true; });
      res.once("finish", () => {
        if (!ended) finishedBeforeBodyEnd++;
        if (!req.complete) finishedBeforeBodyComplete++;
      });
    });
    const port = await listenLoopback(server);
    const scenarios = [
      { method: "POST", path: "/no/such/route", status: 404, error: "not_found" },
      { method: "POST", path: "/api/studio/productions", status: 413, error: "payload_too_large" },
      { method: "GET", path: "/api/studio/home", status: 401, error: "unauthenticated" },
    ] as const;
    const failures: string[] = [];
    try {
      for (const scenario of scenarios) {
        let passed = 0;
        let startedWhileWriting = 0;
        let firstFailure = "";
        const beforeEnd = finishedBeforeBodyEnd;
        const beforeComplete = finishedBeforeBodyComplete;
        for (let run = 0; run < 200; run++) {
          try {
            const response = await streamingRequest(port, scenario.method, scenario.path);
            if (response.startedWhileWriting) startedWhileWriting++;
            if (response.status !== scenario.status || response.body !== JSON.stringify({ error: scenario.error }) || response.connection !== "close" || !response.startedWhileWriting) {
              throw new Error(`unexpected response ${JSON.stringify(response)}`);
            }
            passed++;
          } catch (error) {
            if (firstFailure === "") firstFailure = String(error);
          }
        }
        const undrained = finishedBeforeBodyEnd - beforeEnd;
        const incomplete = finishedBeforeBodyComplete - beforeComplete;
        console.log(`${scenario.status} ${scenario.method} ${scenario.path}: ${passed}/200 passed, ${startedWhileWriting}/200 responses started while writing, ${undrained}/200 responses finished before body end, ${incomplete}/200 before the complete body arrived; first failure: ${firstFailure || "none"}`);
        if (passed !== 200 || undrained !== 0) failures.push(`${scenario.status}: ${200 - passed}/200 client failures, ${undrained}/200 undrained: ${firstFailure}`);
      }
      expect(failures).toEqual([]);
    } finally {
      await closeServer(server);
    }
  });

  test("other early answers keep their status while discarding the request", async () => {
    const server = createStudioServer(testDeps(), [probes({ invoked: 0 })]);
    const port = await listenLoopback(server);
    const scenarios = [
      { method: "POST", path: "/health", status: 405, body: { error: "method_not_allowed" } },
      { method: "POST", path: "/auth/code", status: 403, body: { error: "bearer_refused" }, headers: { authorization: "Bearer refused" } },
      { method: "POST", path: "/api/studio/productions", status: 401, body: { error: "bearer_refused" }, headers: { authorization: "Bearer refused" } },
      { method: "GET", path: "/test/refuse", status: 403, body: { error: "origin_refused" } },
      { method: "GET", path: "/test/throw", status: 500, body: { error: "internal_error" } },
      { method: "GET", path: "/health", status: 200, body: { status: "ok" } },
      { method: "GET", path: "/test/bodyless", status: 200, body: { bytes: 0 } },
    ] as const;
    try {
      for (const scenario of scenarios) {
        const response = await streamingRequest(port, scenario.method, scenario.path, "headers" in scenario ? scenario.headers : {});
        expect(response).toEqual({
          status: scenario.status,
          body: JSON.stringify(scenario.body),
          connection: "close",
          startedWhileWriting: true,
        });
      }
    } finally {
      await closeServer(server);
    }
  });

  test("unfinished bodies are cut off by the discard byte and time limits", async () => {
    const server = createStudioServer(testDeps());
    let received = 0;
    let ended = false;
    server.on("request", (req) => {
      req.on("data", (chunk: Buffer) => { received += chunk.length; });
      req.once("end", () => { ended = true; });
    });
    const port = await listenLoopback(server);
    try {
      const fast = await unfinishedRequest(port, true);
      const fastReceived = received;
      expect(fast.wire).toMatch(/^HTTP\/1\.1 404/);
      expect(fast.wire.toLowerCase()).toContain("connection: close");
      expect(fast.wire).toContain('{"error":"not_found"}');
      expect(fastReceived).toBeGreaterThan(2 * 1024 * 1024);
      expect(fastReceived).toBeLessThan(3 * 1024 * 1024);
      expect(fast.sent).toBeLessThan(16 * 1024 * 1024);
      expect(ended).toBe(false);

      received = 0;
      const slow = await unfinishedRequest(port, false);
      expect(slow.wire).toMatch(/^HTTP\/1\.1 404/);
      expect(slow.wire.toLowerCase()).toContain("connection: close");
      expect(slow.wire).toContain('{"error":"not_found"}');
      expect(received).toBe(STREAMED_BODY_CHUNK.length);
      expect(slow.elapsed).toBeGreaterThanOrEqual(1_000);
      expect(slow.elapsed).toBeLessThan(8_000);
      expect(ended).toBe(false);
      console.log(`discard cutoff: ${fastReceived} bytes for the fast body; ${Math.round(slow.elapsed)} ms for the stalled body`);
    } finally {
      await closeServer(server);
    }
  });

  test("an unknown path answers 404 JSON and writes nothing", async () => {
    const counter = { invoked: 0 };
    const store = countingDb(new MemoryStateDatabase());
    const server = createStudioServer(testDeps({ db: store.db }), [probes(counter)]);
    const port = await listenLoopback(server);
    try {
      const get = await loopbackRequest(port, { method: "GET", path: "/no/such/route" });
      expect(get.status).toBe(404);
      expect(get.headers["content-type"]).toContain("application/json");
      expect(JSON.parse(get.body)).toEqual({ error: "not_found" });
      const post = await loopbackRequest(port, { method: "POST", path: "/no/such/route", body: Buffer.alloc(1024 * 1024, 97) });
      expect(post.status).toBe(404);
      expect(store.transactions()).toBe(0);
      expect(counter.invoked).toBe(0);
    } finally {
      await closeServer(server);
    }
  });

  test("a body over 64 KiB is refused 413", async () => {
    const counter = { invoked: 0 };
    const server = createStudioServer(testDeps(), [probes(counter)]);
    const port = await listenLoopback(server);
    try {
      const exact = await loopbackRequest(port, { method: "POST", path: "/test/body", body: Buffer.alloc(JSON_BODY_LIMIT, 97) });
      expect(exact.status).toBe(200);
      expect(JSON.parse(exact.body)).toEqual({ bytes: JSON_BODY_LIMIT });

      const over = await loopbackRequest(port, { method: "POST", path: "/test/body", body: Buffer.alloc(JSON_BODY_LIMIT + 1, 97) });
      expect(over.status).toBe(413);
      expect(JSON.parse(over.body)).toEqual({ error: "payload_too_large" });
      expect(counter.invoked).toBe(1);

      const mcp = await loopbackRequest(port, { method: "POST", path: "/test/mcp", body: Buffer.alloc(100 * 1024, 97) });
      expect(mcp.status).toBe(200);
    } finally {
      await closeServer(server);
    }
  });

  test("every response carries the CSP of L73", async () => {
    const counter = { invoked: 0 };
    const server = createStudioServer(testDeps(), [probes(counter)]);
    const port = await listenLoopback(server);
    try {
      const responses = [
        await loopbackRequest(port, { method: "GET", path: "/health" }),
        await loopbackRequest(port, { method: "GET", path: "/no/such/route" }),
        await loopbackRequest(port, { method: "POST", path: "/health", body: Buffer.alloc(1) }),
        await loopbackRequest(port, { method: "POST", path: "/test/body", body: Buffer.alloc(JSON_BODY_LIMIT + 1, 97) }),
        await loopbackRequest(port, { method: "GET", path: "/test/throw" }),
        await loopbackRequest(port, { method: "GET", path: "/test/cookie" }),
      ];
      expect(responses.map((response) => response.status)).toEqual([200, 404, 405, 413, 500, 200]);
      for (const response of responses) expect(response.headers["content-security-policy"]).toBe(CSP);
    } finally {
      await closeServer(server);
    }
  });

  test("no route sets a cookie without HttpOnly", async () => {
    const counter = { invoked: 0 };
    const server = createStudioServer(testDeps(), [probes(counter)]);
    const port = await listenLoopback(server);
    try {
      const safe = await loopbackRequest(port, { method: "GET", path: "/test/cookie" });
      expect(safe.status).toBe(200);
      const cookie = String(safe.headers["set-cookie"]);
      expect(cookie).toContain("__Host-baklot-studio=abc123");
      expect(cookie).toContain("HttpOnly");
      expect(cookie).toContain("SameSite=Lax");
      expect(cookie).toContain("Secure");

      const raw = await loopbackRequest(port, { method: "GET", path: "/test/cookie-raw" });
      expect(raw.status).toBe(500);
      expect(raw.headers["set-cookie"]).toBeUndefined();

      const unsafe = await loopbackRequest(port, { method: "GET", path: "/test/cookie-unsafe" });
      expect(unsafe.status).toBe(500);
      expect(unsafe.headers["set-cookie"]).toBeUndefined();
    } finally {
      await closeServer(server);
    }
  });

  test("a failing route answers 500 without leaking its error", async () => {
    const counter = { invoked: 0 };
    const server = createStudioServer(testDeps(), [probes(counter)]);
    const port = await listenLoopback(server);
    try {
      const response = await loopbackRequest(port, { method: "GET", path: "/test/throw" });
      expect(response.status).toBe(500);
      expect(JSON.parse(response.body)).toEqual({ error: "internal_error" });
      expect(response.body).not.toContain("boom");
      const silent = await loopbackRequest(port, { method: "GET", path: "/test/silent" });
      expect(silent.status).toBe(500);
    } finally {
      await closeServer(server);
    }
  });

  test("a failing route leaves one log line naming the route and the error, with no address and no whole digest", async () => {
    const counter = { invoked: 0 };
    const lines: string[] = [];
    const log = spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      lines.push(args.map(String).join(" "));
    });
    const server = createStudioServer(testDeps(), [probes(counter)]);
    const port = await listenLoopback(server);
    try {
      for (const path of ["/test/throw", "/test/silent", "/test/refuse", "/test/throw-private"]) await loopbackRequest(port, { method: "GET", path });
    } finally {
      await closeServer(server);
      log.mockRestore();
    }
    const failures = lines
      .filter((line) => line.startsWith("{"))
      .map((line): unknown => JSON.parse(line))
      .filter((entry) => typeof entry === "object" && entry !== null && Reflect.get(entry, "event") === "request_failed");
    expect(failures).toEqual([
      { severity: "ERROR", event: "request_failed", method: "GET", route: "/test/throw", name: "Error", message: "boom: internal detail" },
      { severity: "ERROR", event: "request_failed", method: "GET", route: "/test/silent", name: "Error", message: "the route returned without a response" },
      { severity: "ERROR", event: "request_failed", method: "GET", route: "/test/throw-private", name: "Error", code: "3", message: `refused studioEmailCodes/${DIGEST.slice(0, 16)}… for [address]` },
    ]);
  });

  test("the server's fetch guard refuses a non-loopback URL and lets an in-process wire fake answer", async () => {
    let networkCalls = 0;
    const network = async (): Promise<Response> => {
      networkCalls++;
      return new Response("network");
    };
    const guard = createVendorFetchGuard([{ host: "api.vendor.test", fetch: async () => new Response("from the wire fake") }], network);

    await expect(guard.fetch("https://api.example.com/v1/models")).rejects.toBeInstanceOf(EgressRefused);
    expect(networkCalls).toBe(0);
    expect(guard.refused()).toBe(1);

    const answered = await guard.fetch("https://api.vendor.test/v1/responses");
    expect(await answered.text()).toBe("from the wire fake");
    expect(networkCalls).toBe(0);
    expect(guard.served()).toBe(1);

    const loopback = await guard.fetch("http://127.0.0.1:1/probe");
    expect(await loopback.text()).toBe("network");
    expect(networkCalls).toBe(1);

    expect(() => createVendorFetchGuard([{ host: "localhost", fetch: async () => new Response("") }])).toThrow("loopback");
  });
});

describe("HTTP artifact scope lifetime", () => {
  function fakeExchange() {
    const socket = Object.assign(new EventEmitter(), { destroyed: false });
    const req = Object.assign(new EventEmitter(), {
      method: "GET", url: "/scope", headers: {}, socket,
      aborted: false, destroyed: false, complete: true, readableEnded: true,
    });
    const res = Object.assign(new EventEmitter(), {
      req, destroyed: false, writableFinished: false, headersSent: false,
      writeHead(this: { headersSent: boolean }) { this.headersSent = true; },
      end() { },
    });
    return { req, res };
  }

  test("a returned handler retains its scope until the response finishes", async () => {
    const { req, res } = fakeExchange();
    const entered = Promise.withResolvers<void>();
    let done = false;
    const routes = compileRoutes([[{
      method: "GET", path: "/scope",
      handle(ctx) { ctx.send(200, {}, "ok"); entered.resolve(); },
    }]]);
    const dispatch = dispatchRequest(req as unknown as IncomingMessage, res as unknown as ServerResponse, testDeps(), routes).then(() => { done = true; });
    await entered.promise;
    await Promise.resolve();
    expect(done).toBe(false);
    res.writableFinished = true;
    res.emit("finish");
    await dispatch;
    expect(done).toBe(true);
  });

  test("a disconnect does not release the scope while the handler is still working", async () => {
    const { req, res } = fakeExchange();
    const entered = Promise.withResolvers<void>();
    const finishWork = Promise.withResolvers<void>();
    let done = false;
    const routes = compileRoutes([[{
      method: "GET", path: "/scope",
      async handle() { entered.resolve(); await finishWork.promise; },
    }]]);
    const dispatch = dispatchRequest(req as unknown as IncomingMessage, res as unknown as ServerResponse, testDeps(), routes).then(() => { done = true; });
    await entered.promise;
    res.destroyed = true;
    res.emit("close");
    await Promise.resolve();
    expect(done).toBe(false);
    finishWork.resolve();
    await dispatch;
    expect(done).toBe(true);
  });
});
