import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWireFake, installGlobalFetch, verifyRecordings, type FakeRequest, type WireRoute } from "./kit.ts";

/** Phase E contract F: the wire-fake kit. */

const HOST = "api.example.test";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

describe("wire fake kit", () => {
  test("routes by method, host and path", async () => {
    const routes: WireRoute[] = [
      { id: "list", method: "GET", host: HOST, path: "/v1/items", handle: () => json({ items: [] }) },
      { id: "create", method: "POST", host: HOST, path: "/v1/items", handle: () => json({ created: true }, 201) },
      { id: "one", method: "GET", host: HOST, path: /^\/v1\/items\/\d+$/, handle: (request) => json({ path: request.url.pathname }) },
    ];
    const fake = createWireFake(routes);

    expect(await (await fake.fetch(`https://${HOST}/v1/items`)).json()).toEqual({ items: [] });
    expect((await fake.fetch(`https://${HOST}/v1/items`, { method: "POST" })).status).toBe(201);
    expect(await (await fake.fetch(`https://${HOST}/v1/items/42`)).json()).toEqual({ path: "/v1/items/42" });
    await expect(fake.fetch("https://other.example.test/v1/items")).rejects.toThrow("unrouted fake request GET https://other.example.test/v1/items");
    await expect(fake.fetch(`https://${HOST}/v1/items`, { method: "DELETE" })).rejects.toThrow("unrouted fake request DELETE");
    expect(fake.requests.map((recorded) => `${recorded.method} ${recorded.url}`)).toEqual([
      `GET https://${HOST}/v1/items`,
      `POST https://${HOST}/v1/items`,
      `GET https://${HOST}/v1/items/42`,
    ]);
  });

  test("redacts authorization, x-api-key and xi-api-key", async () => {
    let seen: Readonly<Record<string, string>> = {};
    const fake = createWireFake([
      {
        id: "secure",
        method: "POST",
        host: HOST,
        path: "/secure",
        handle: (request: FakeRequest) => {
          seen = request.headers;
          return json({ ok: true });
        },
      },
    ]);

    await fake.fetch(`https://${HOST}/secure`, {
      method: "POST",
      headers: { Authorization: "Bearer sk-live-token", "X-Api-Key": "key-token", "xi-api-key": "xi-token", "Idempotency-Key": "job-1" },
      body: JSON.stringify({ prompt: "a plate" }),
    });

    expect(seen["authorization"]).toBe("Bearer sk-live-token");
    const [recorded] = fake.requests;
    expect(recorded?.headers["authorization"]).toBe("<redacted>");
    expect(recorded?.headers["x-api-key"]).toBe("<redacted>");
    expect(recorded?.headers["xi-api-key"]).toBe("<redacted>");
    expect(recorded?.headers["idempotency-key"]).toBe("job-1");
    expect(recorded?.json).toEqual({ prompt: "a plate" });
    expect(recorded?.bodySha256).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(JSON.stringify(fake.requests)).not.toContain("live-token");
  });

  test("applies faults in order, and network_after_accept keeps the side effect", async () => {
    const created: string[] = [];
    const fake = createWireFake([
      {
        id: "create",
        method: "POST",
        host: HOST,
        path: "/jobs",
        handle: () => {
          created.push(`t${created.length + 1}`);
          return json({ taskId: created[created.length - 1] });
        },
      },
    ]);
    fake.inject(
      "create",
      { kind: "network_before_accept" },
      { kind: "network_after_accept" },
      { kind: "malformed_body" },
      { kind: "status", status: 503, body: { code: 503 } },
    );
    const call = () => fake.fetch(`https://${HOST}/jobs`, { method: "POST", body: "{}" });

    const beforeAccept = call();
    await expect(beforeAccept).rejects.toThrow("fetch failed");
    expect(created).toHaveLength(0);

    await expect(call()).rejects.toThrow("fetch failed");
    expect(created).toHaveLength(1);

    const malformed = await call();
    expect(created).toHaveLength(2);
    expect(malformed.status).toBe(200);
    expect(await malformed.text()).toBe('{"code": 200, "data": {');

    const status = await call();
    expect(status.status).toBe(503);
    expect(await status.json()).toEqual({ code: 503 });
    expect(created).toHaveLength(2);

    const normal = await call();
    expect(await normal.json()).toEqual({ taskId: "t3" });
    expect(created).toEqual(["t1", "t2", "t3"]);
    expect(fake.requests).toHaveLength(5);
  });

  test("installGlobalFetch restores the deterministic guard", async () => {
    expect(Reflect.get(globalThis, Symbol.for("backlot.deterministic-fetch-guard"))).toBe(true);
    const guard = globalThis.fetch;

    const restore = installGlobalFetch(async () => new Response("served by the fake"));
    expect(globalThis.fetch).not.toBe(guard);
    expect(await (await globalThis.fetch(`https://${HOST}/x`)).text()).toBe("served by the fake");

    restore();
    expect(globalThis.fetch).toBe(guard);
    expect(() => globalThis.fetch(`https://${HOST}/x`)).toThrow("Network access prohibited in deterministic test suite");
  });

  test("verifyRecordings reports a value that differs at its pointer", () => {
    const dir = mkdtempSync(join(tmpdir(), "wire-kit-"));
    try {
      const path = join(dir, "vendor.recordings.json");
      const source = { path: "contracts/operation-classes.json", pointer: "/schemaVersion" };
      writeFileSync(
        path,
        JSON.stringify({
          schemaVersion: 1,
          vendor: "test",
          values: [
            { id: "same", value: 1, class: "index", source },
            { id: "differs", value: 2, class: "index", source },
            { id: "absent", value: 1, class: "index", source: { path: source.path, pointer: "/nowhere" } },
          ],
          unproven: [],
        }),
      );
      expect(verifyRecordings(path)).toEqual([
        { id: "same", ok: true, actual: 1 },
        { id: "differs", ok: false, actual: 1 },
        { id: "absent", ok: false, actual: undefined },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("recordings follow entry identities through reordering and reject missing or ambiguous entries", () => {
    const dir = mkdtempSync(join(tmpdir(), "wire-identity-"));
    try {
      const sourcePath = join(dir, "source.json");
      const recordingPath = join(dir, "vendor.recordings.json");
      const entry = { provider: "openai", model: "one", price: 12 };
      const other = { provider: "openai", model: "two", price: 99 };
      const source = { path: sourcePath, select: [{ array: "/entries", match: { provider: "openai", model: "one" } }], pointer: "/price" };
      writeFileSync(recordingPath, JSON.stringify({ schemaVersion: 1, vendor: "test", values: [{ id: "recorded-price", value: 12, class: "index", source }], unproven: [] }));
      writeFileSync(sourcePath, JSON.stringify({ entries: [entry, other] }));
      expect(verifyRecordings(recordingPath)).toEqual([{ id: "recorded-price", ok: true, actual: 12 }]);
      writeFileSync(sourcePath, JSON.stringify({ entries: [other, entry] }));
      expect(verifyRecordings(recordingPath)).toEqual([{ id: "recorded-price", ok: true, actual: 12 }]);
      writeFileSync(sourcePath, JSON.stringify({ entries: [other] }));
      expect(() => verifyRecordings(recordingPath)).toThrow("recorded-price: selector /entries matched 0 entries");
      writeFileSync(sourcePath, JSON.stringify({ entries: [entry, entry] }));
      expect(() => verifyRecordings(recordingPath)).toThrow("recorded-price: selector /entries matched 2 entries");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("recording pointers cannot select an array position", () => {
    const dir = mkdtempSync(join(tmpdir(), "wire-position-"));
    try {
      const sourcePath = join(dir, "source.json");
      const recordingPath = join(dir, "vendor.recordings.json");
      writeFileSync(sourcePath, JSON.stringify({ entries: [{ model: "first" }] }));
      writeFileSync(recordingPath, JSON.stringify({ schemaVersion: 1, vendor: "test", values: [{ id: "positioned-model", value: "first", class: "index", source: { path: sourcePath, pointer: "/entries/0/model" } }], unproven: [] }));
      expect(() => verifyRecordings(recordingPath)).toThrow("positioned-model: positional array access is forbidden");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("wire fake kit: guards", () => {
  test("a route id cannot be registered twice, and faults cannot target an unknown route", () => {
    const route: WireRoute = { id: "only", method: "GET", host: HOST, path: "/", handle: () => json({}) };
    expect(() => createWireFake([route, route])).toThrow("duplicate wire route only");
    expect(() => createWireFake([route]).inject("missing", { kind: "malformed_body" })).toThrow("unknown wire route missing");
  });
});
