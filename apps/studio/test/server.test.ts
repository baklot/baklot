import { describe, expect, spyOn, test } from "bun:test";
import type { StateDatabase, StateTransaction } from "../../../packages/pipeline/src/hosted/production-state.ts";
import { MemoryStateDatabase } from "../../../packages/pipeline/src/hosted/memory-state.ts";
import { createStudioServer } from "../server/app.ts";
import { EgressRefused, createVendorFetchGuard } from "../server/deps.ts";
import { HttpError, JSON_BODY_LIMIT, MCP_BODY_LIMIT, type SetCookieOptions, type StudioRouteModule } from "../server/http.ts";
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

describe("studio HTTP server", () => {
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
