import { describe, expect, test } from "bun:test";
import { MemoryStateDatabase } from "../../../packages/pipeline/src/hosted/memory-state.ts";
import { readStudioConfig } from "../server/config.ts";
import { passkeySignatureChecks } from "../server/passkey-sign-in.ts";
import { json, withServer } from "./agent-support.ts";
import { loopbackRequest, testDeps } from "./support.ts";

const ORIGIN = "http://localhost:4317";
const START = 1_800_000_000_000;

describe("shared authentication ingress", () => {
  test("two listeners share one rolling budget before any of the four auth operations", async () => {
    const db = new MemoryStateDatabase();
    let now = START;
    const config = readStudioConfig({ STUDIO_PUBLIC_ORIGIN: ORIGIN, STUDIO_AUTH_GLOBAL_LIMIT: "2", STUDIO_AUTH_GLOBAL_WINDOW_MS: "60000" });
    const deps = testDeps({ db, config, clock: { now: () => now } });
    await withServer(deps, [], async (first) => withServer(deps, [], async (second) => {
      const send = (port: number, path: string, body: unknown = {}) => loopbackRequest(port, {
        method: "POST", path, headers: { origin: ORIGIN, "content-type": "application/json" }, body: json(body),
      });
      expect((await send(first, "/auth/code", { email: "first@example.test" })).status).toBe(202);
      now += 30_000;
      expect((await send(second, "/auth/passkey/options")).status).toBe(200);
      const before = db.exportDocuments();
      const signatures = passkeySignatureChecks();
      for (const path of ["/auth/code", "/auth/verify", "/auth/passkey/options", "/auth/passkey/verify"]) {
        const refused = await send(first, path, { email: "another@example.test", code: "00000000" });
        expect(refused.status).toBe(429);
        expect(refused.headers["retry-after"]).toBe("30");
      }
      expect(db.exportDocuments()).toEqual(before);
      expect(passkeySignatureChecks()).toBe(signatures);
      now += 30_000;
      expect((await send(second, "/auth/code", { email: "next@example.test" })).status).toBe(202);
      const stillLimited = await send(first, "/auth/passkey/options");
      expect(stillLimited.status).toBe(429);
      expect(stillLimited.headers["retry-after"]).toBe("30");
      now += 30_000;
      expect((await send(first, "/auth/passkey/options")).status).toBe(200);
    }));
  });

  test("strict start traffic cannot spend the separate verification budget", async () => {
    const db = new MemoryStateDatabase();
    let now = START;
    const config = readStudioConfig({ STUDIO_PUBLIC_ORIGIN: ORIGIN, STUDIO_AUTH_GLOBAL_LIMIT: "4", STUDIO_AUTH_GLOBAL_WINDOW_MS: "60000" });
    const deps = testDeps({ db, databaseUid: "11111111-1111-4111-8111-111111111111", config, clock: { now: () => now } });
    await withServer(deps, [], async (first) => withServer(deps, [], async (second) => {
      const send = (port: number, path: string) => loopbackRequest(port, { method: "POST", path, headers: { origin: ORIGIN, "content-type": "application/json" }, body: json({}) });
      expect((await send(first, "/auth/passkey/options")).status).toBe(200);
      expect((await send(second, "/auth/passkey/options")).status).toBe(200);
      expect((await send(first, "/auth/passkey/options")).status).toBe(429);
      expect((await send(first, "/auth/verify")).status).toBe(400);
      expect((await send(second, "/auth/passkey/verify")).status).toBe(400);
      expect((await send(first, "/auth/verify")).status).toBe(429);
      now += 60_000;
      expect((await send(second, "/auth/passkey/options")).status).toBe(200);
      expect((await send(second, "/auth/verify")).status).toBe(400);
    }));
  });

  test("the deployment supplies both bounded budget settings or neither", () => {
    const base = { STUDIO_PUBLIC_ORIGIN: ORIGIN };
    expect(readStudioConfig(base).authIngress).toBeUndefined();
    expect(() => readStudioConfig({ ...base, STUDIO_AUTH_GLOBAL_LIMIT: "2" })).toThrow("STUDIO_AUTH_GLOBAL_LIMIT");
    expect(() => readStudioConfig({ ...base, STUDIO_AUTH_GLOBAL_LIMIT: "0", STUDIO_AUTH_GLOBAL_WINDOW_MS: "60000" })).toThrow("ingress budget");
    expect(() => readStudioConfig({ ...base, STUDIO_AUTH_GLOBAL_LIMIT: "10001", STUDIO_AUTH_GLOBAL_WINDOW_MS: "60000" })).toThrow("ingress budget");
    expect(() => readStudioConfig({ ...base, STUDIO_AUTH_GLOBAL_LIMIT: "2", STUDIO_AUTH_GLOBAL_WINDOW_MS: "bad" })).toThrow("STUDIO_AUTH_GLOBAL_LIMIT");
  });
});
