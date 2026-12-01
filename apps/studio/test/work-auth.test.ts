import { describe, expect, test } from "bun:test";
import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { MemoryStateDatabase } from "../../../packages/pipeline/src/hosted/memory-state.ts";
import { hostedProductionPath, type Production } from "../../../packages/pipeline/src/hosted/production-state.ts";
import { readStudioOpenWork } from "../../../packages/pipeline/src/hosted/studio/work-index.ts";
import { markStudioOpenWork } from "../../../packages/pipeline/src/hosted/studio/open-work-index.ts";
import { readStudioConfig } from "../server/config.ts";
import type { StudioRouteModule } from "../server/http.ts";
import { createStudioServer } from "../server/app.ts";
import { STUDIO_WORK_SWEEP_PATH, studioWorkRoutes, type StudioWorkMount } from "../server/routes/work.ts";
import { GOOGLE_OIDC_CERTS_URL, googleSweeperKeys, verifySweeperToken } from "../server/work-auth.ts";
import { closeServer, listenLoopback, loopbackRequest, testDeps } from "./support.ts";

const NOW = 1_800_000_000_000;
const AUDIENCE = "https://studio.example/__work/sweep";
const EMAIL = "studio-sweeper@example.iam.gserviceaccount.com";
const KEY = generateKeyPairSync("rsa", { modulusLength: 2048 });
const OTHER_KEY = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = { ...KEY.publicKey.export({ format: "jwk" }), kid: "key-1", alg: "RS256", use: "sig" };

function token(payload: Record<string, unknown> = {}, header: Record<string, unknown> = {}, key: KeyObject = KEY.privateKey): string {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const encodedHeader = encode({ alg: "RS256", kid: "key-1", typ: "JWT", ...header });
  const encodedPayload = encode({
    iss: "https://accounts.google.com", aud: AUDIENCE, email: EMAIL, email_verified: true,
    exp: NOW / 1000 + 300, iat: NOW / 1000 - 10, ...payload,
  });
  const data = `${encodedHeader}.${encodedPayload}`;
  return `${data}.${sign("RSA-SHA256", Buffer.from(data), key).toString("base64url")}`;
}

const sweepSummary = {
  productions: 1, steps: 1, settled: 0, released: 0, orphansRemoved: 0, noticesEnded: 0,
  refresh: { state: "unavailable", refreshed: 0, failed: 0 },
} as const;

describe("scheduler OIDC work route", () => {
  test("the configured production route authenticates before sweeping the server's database", async () => {
    const db = new MemoryStateDatabase();
    const address = { accountId: "account", productionId: "production-one" };
    const production: Production = {
      id: address.productionId, revision: 0, status: "active", state: {}, updatedAtMs: NOW,
    };
    await db.transaction(async (tx) => {
      await markStudioOpenWork(tx, address, NOW);
      tx.create(hostedProductionPath(address.accountId, address.productionId), production);
    });

    let keyRequests = 0;
    const config = readStudioConfig({ STUDIO_PUBLIC_ORIGIN: "https://studio.example" });
    const providerIo = {
      content: {
        async put() { throw new Error("unexpected artifact write"); },
        async get() { throw new Error("unexpected artifact read"); },
        async verify() { throw new Error("unexpected artifact verification"); },
      },
      async sign() { throw new Error("unexpected provider signing"); },
      async fetch() { throw new Error("unexpected provider fetch"); },
    };
    const deps = testDeps({
      config, db, providerIo, sweeperEmail: EMAIL, clock: { now: () => NOW },
      vendorFetch: async (url) => {
        expect(String(url)).toBe(GOOGLE_OIDC_CERTS_URL);
        keyRequests++;
        return Response.json({ keys: [jwk] }, { headers: { "cache-control": "max-age=120" } });
      },
    });
    const server = createStudioServer(deps);
    const absent = createStudioServer(testDeps({ config, db, clock: { now: () => NOW } }));
    const port = await listenLoopback(server);
    const absentPort = await listenLoopback(absent);
    try {
      const unconfigured = await loopbackRequest(absentPort, {
        method: "POST", path: STUDIO_WORK_SWEEP_PATH, headers: { authorization: `Bearer ${token()}` },
      });
      const unknown = await loopbackRequest(absentPort, {
        method: "POST", path: "/__work/not-a-route", headers: { authorization: `Bearer ${token()}` },
      });
      expect([unconfigured.status, unconfigured.body]).toEqual([404, '{"error":"not_found"}']);
      expect([unconfigured.status, unconfigured.body]).toEqual([unknown.status, unknown.body]);

      for (const authorization of ["Basic abc", `Bearer ${token({}, {}, OTHER_KEY.privateKey)}`, `Bearer ${token({ aud: "https://attacker.example/__work/sweep" })}`]) {
        const refused = await loopbackRequest(port, { method: "POST", path: STUDIO_WORK_SWEEP_PATH, headers: { authorization } });
        expect([refused.status, refused.body]).toEqual([401, '{"error":"unauthenticated"}']);
      }
      const missing = await loopbackRequest(port, { method: "POST", path: STUDIO_WORK_SWEEP_PATH });
      expect([missing.status, missing.body]).toEqual([401, '{"error":"unauthenticated"}']);
      const browser = await loopbackRequest(port, {
        method: "GET", path: "/api/studio/new", headers: { authorization: `Bearer ${token()}` },
      });
      expect([browser.status, browser.body]).toEqual([401, '{"error":"bearer_refused"}']);
      expect(await readStudioOpenWork(db)).toHaveLength(1);

      const valid = await loopbackRequest(port, {
        method: "POST", path: STUDIO_WORK_SWEEP_PATH, headers: { authorization: `Bearer ${token()}` },
      });
      expect(valid.status).toBe(200);
      expect(JSON.parse(valid.body)).toMatchObject({
        productions: 1, steps: 0, settled: 0,
        refresh: { state: "unavailable", refreshed: 0, failed: 0 },
      });
      expect(await readStudioOpenWork(db)).toEqual([]);
      expect(keyRequests).toBe(1);
    } finally {
      await closeServer(server);
      await closeServer(absent);
    }
  });

  test("authorization permission belongs only to the matched route, not its path or prefix", async () => {
    let handlerCalls = 0;
    const handler: StudioRouteModule[number]["handle"] = (ctx) => {
      handlerCalls++;
      ctx.json(200, { unexpected: true });
    };
    const siblings: StudioRouteModule = [
      { method: "GET", path: STUDIO_WORK_SWEEP_PATH, handle: handler },
      { method: "POST", path: "/__work/neighbor", handle: handler },
    ];
    const replacement: StudioRouteModule = [{ method: "POST", path: STUDIO_WORK_SWEEP_PATH, handle: handler }];
    const deps = testDeps({ sweeperEmail: EMAIL });
    const server = createStudioServer(deps, [siblings]);
    const replaced = createStudioServer(deps, [replacement]);
    const port = await listenLoopback(server);
    const replacedPort = await listenLoopback(replaced);
    try {
      for (const input of [
        { port, method: "GET", path: STUDIO_WORK_SWEEP_PATH },
        { port, method: "POST", path: "/__work/neighbor" },
        { port: replacedPort, method: "POST", path: STUDIO_WORK_SWEEP_PATH },
      ]) {
        const response = await loopbackRequest(input.port, {
          method: input.method, path: input.path, headers: { authorization: "Bearer should-be-refused" },
        });
        expect([response.status, response.body]).toEqual([403, '{"error":"bearer_refused"}']);
      }
      const wrongMethod = await loopbackRequest(port, {
        method: "PUT", path: STUDIO_WORK_SWEEP_PATH, headers: { authorization: "Bearer should-be-refused" },
      });
      expect([wrongMethod.status, wrongMethod.body]).toEqual([405, '{"error":"method_not_allowed"}']);
      const unknown = await loopbackRequest(port, {
        method: "POST", path: "/__work/sweep/other", headers: { authorization: "Bearer should-be-refused" },
      });
      expect([unknown.status, unknown.body]).toEqual([404, '{"error":"not_found"}']);
      expect(handlerCalls).toBe(0);
    } finally {
      await closeServer(server);
      await closeServer(replaced);
    }
  });

  test("valid signed tokens run the sweep, and unconfigured routes remain absent", async () => {
    let calls = 0;
    const mount: StudioWorkMount = {
      audience: AUDIENCE, email: EMAIL, clock: () => NOW,
      keys: { key: async (kid) => kid === "key-1" ? KEY.publicKey : null },
      sweep: async () => { calls++; return sweepSummary; },
    };
    const server = createStudioServer(testDeps(), [studioWorkRoutes(mount)]);
    const absent = createStudioServer(testDeps(), [studioWorkRoutes(null)]);
    const port = await listenLoopback(server);
    const absentPort = await listenLoopback(absent);
    try {
      const valid = await loopbackRequest(port, { method: "POST", path: STUDIO_WORK_SWEEP_PATH, headers: { authorization: `Bearer ${token()}` } });
      expect(valid.status).toBe(200);
      expect(JSON.parse(valid.body)).toEqual(sweepSummary);
      expect(calls).toBe(1);
      const missing = await loopbackRequest(absentPort, { method: "POST", path: STUDIO_WORK_SWEEP_PATH, headers: { authorization: `Bearer ${token()}` } });
      const unknown = await loopbackRequest(absentPort, { method: "POST", path: "/__work/unknown", headers: { authorization: `Bearer ${token()}` } });
      expect([missing.status, missing.body]).toEqual([unknown.status, unknown.body]);
      expect(missing.status).toBe(404);
    } finally {
      await closeServer(server);
      await closeServer(absent);
    }
  });

  test("every invalid bearer returns only unauthenticated and never starts work", async () => {
    let calls = 0;
    const mount: StudioWorkMount = {
      audience: AUDIENCE, email: EMAIL, clock: () => NOW,
      keys: { key: async (kid) => kid === "key-1" ? KEY.publicKey : null },
      sweep: async () => { calls++; return sweepSummary; },
    };
    const server = createStudioServer(testDeps(), [studioWorkRoutes(mount)]);
    const port = await listenLoopback(server);
    try {
      const bad = [
        token({ aud: "https://other.example/__work/sweep" }),
        token({ aud: [AUDIENCE] }),
        token({ email: "other@example.com" }),
        token({ iss: "https://attacker.example" }),
        token({ email_verified: false }), token({ email_verified: undefined }), token({ email_verified: "true" }),
        token({ exp: NOW / 1000 - 60 }), token({ exp: undefined }), token({ exp: "9999999999" }),
        token({ iat: NOW / 1000 + 60 }), token({ iat: undefined }), token({ iat: "0" }),
        token({}, {}, OTHER_KEY.privateKey), token({}, { alg: "none" }), token({}, { alg: "HS256" }),
        token({}, { kid: "unknown" }), "not.a.jwt", "a.b.c.d", "x".repeat(8193),
      ];
      for (const value of bad) {
        const response = await loopbackRequest(port, { method: "POST", path: STUDIO_WORK_SWEEP_PATH, headers: { authorization: `Bearer ${value}` } });
        expect(response.status).toBe(401);
        expect(response.body).toBe('{"error":"unauthenticated"}');
      }
      for (const authorization of [undefined, "Basic abc", "Bearer", "Bearer ", "Bearer one two"]) {
        const headers = authorization === undefined ? {} : { authorization };
        const response = await loopbackRequest(port, { method: "POST", path: STUDIO_WORK_SWEEP_PATH, headers });
        expect(response.status).toBe(401);
        expect(response.body).toBe('{"error":"unauthenticated"}');
      }
      expect(calls).toBe(0);
    } finally {
      await closeServer(server);
    }
  });

  test("both Google issuers and the documented skew boundaries are enforced", async () => {
    const options = { audience: AUDIENCE, email: EMAIL, now: NOW, keys: { key: async () => KEY.publicKey } };
    expect(await verifySweeperToken(token({ iss: "accounts.google.com", exp: NOW / 1000 - 59, iat: NOW / 1000 + 59 }), options)).toBe(true);
    expect(await verifySweeperToken(token({ exp: NOW / 1000 - 60 }), options)).toBe(false);
    expect(await verifySweeperToken(token({ iat: NOW / 1000 + 60 }), options)).toBe(false);
  });
});

describe("Google signing key cache", () => {
  test("uses response max-age, shares concurrent fetches and refreshes after expiry", async () => {
    let now = NOW;
    let calls = 0;
    const keys = googleSweeperKeys({
      clock: () => now, fetch: async (url) => {
        expect(String(url)).toBe(GOOGLE_OIDC_CERTS_URL);
        calls++;
        return Response.json({ keys: [jwk] }, { headers: { "cache-control": "public, max-age=120" } });
      }
    });
    const options = { audience: AUDIENCE, email: EMAIL, now: NOW, keys };
    expect(await Promise.all([verifySweeperToken(token(), options), verifySweeperToken(token(), options)])).toEqual([true, true]);
    expect(calls).toBe(1);
    now += 119_999;
    expect(await keys.key("key-1")).not.toBeNull();
    expect(calls).toBe(1);
    now++;
    expect(await keys.key("key-1")).not.toBeNull();
    expect(calls).toBe(2);
  });

  test("does not cache without max-age and rate-limits unknown kids across their values", async () => {
    let now = NOW;
    let calls = 0;
    const keys = googleSweeperKeys({
      clock: () => now, fetch: async () => {
        calls++;
        return Response.json({ keys: [jwk] });
      }
    });
    expect(await keys.key("key-1")).not.toBeNull();
    expect(await keys.key("key-1")).not.toBeNull();
    expect(calls).toBe(2);
    expect(await keys.key("missing-one")).toBeNull();
    expect(await keys.key("missing-two")).toBeNull();
    expect(calls).toBe(2);
    now += 60_000;
    expect(await keys.key("missing-three")).toBeNull();
    expect(calls).toBe(3);
    expect(await keys.key("missing-four")).toBeNull();
    expect(calls).toBe(3);
  });

  test("accepts a newly rotated key after the unknown-kid refresh interval", async () => {
    let now = NOW;
    let calls = 0;
    const rotated = { ...OTHER_KEY.publicKey.export({ format: "jwk" }), kid: "key-2", alg: "RS256", use: "sig" };
    const keys = googleSweeperKeys({
      clock: () => now, fetch: async () => {
        calls++;
        return Response.json({ keys: calls === 1 ? [jwk] : [jwk, rotated] }, { headers: { "cache-control": "max-age=3600" } });
      }
    });
    expect(await keys.key("key-1")).not.toBeNull();
    expect(await keys.key("key-2")).toBeNull();
    expect(calls).toBe(1);
    now += 60_000;
    const options = { audience: AUDIENCE, email: EMAIL, now: NOW, keys };
    expect(await verifySweeperToken(token({}, { kid: "key-2" }, OTHER_KEY.privateKey), options)).toBe(true);
    expect(calls).toBe(2);
  });

  test("fails closed on an unavailable JWKS response and duplicate kids", async () => {
    const unavailable = googleSweeperKeys({ clock: () => NOW, fetch: async () => new Response("unavailable", { status: 503 }) });
    expect(await unavailable.key("key-1")).toBeNull();
    const duplicate = googleSweeperKeys({ clock: () => NOW, fetch: async () => Response.json({ keys: [jwk, jwk] }, { headers: { "cache-control": "max-age=30" } }) });
    expect(await duplicate.key("key-1")).toBeNull();
  });
});
