import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Server } from "node:http";
import { MemoryStateDatabase } from "../../../packages/pipeline/src/hosted/memory-state.ts";
import { loadStudioTechniqueRegistry } from "../../../packages/pipeline/src/hosted/studio/techniques.ts";
import { studioTechniqueView, studioToolsView, studioToolView } from "../../../packages/pipeline/src/hosted/studio/tool-views.ts";
import { createStudioServer } from "../server/app.ts";
import { accountPath, identityPath, type StudioIdentityRecord } from "../server/identity.ts";
import { openSession } from "../server/session.ts";
import { storedText } from "./browser-acts.ts";
import { closeServer, listenLoopback, loopbackRequest, testDeps } from "./support.ts";

const registry = loadStudioTechniqueRegistry();
let db: MemoryStateDatabase;
let server: Server;
let port: number;
let owner: string;
let other: string;
let missingAccount: string;

beforeEach(async () => {
  db = new MemoryStateDatabase();
  const now = Date.now();
  await db.transaction(async (tx) => {
    tx.create(accountPath("owner"), { format: "studio-account-v1", email: "owner@example.com", createdAt: now });
    tx.create(accountPath("other"), { format: "studio-account-v1", email: "other@example.com", createdAt: now });
    // The address must map back to its account (the one admission rule).
    tx.create<StudioIdentityRecord>(identityPath("owner@example.com"), { format: "studio-identity-v1", accountId: "owner", email: "owner@example.com", createdAt: now });
    tx.create<StudioIdentityRecord>(identityPath("other@example.com"), { format: "studio-identity-v1", accountId: "other", email: "other@example.com", createdAt: now });
    owner = `baklot-studio=${openSession(tx, { accountId: "owner", email: "owner@example.com", origin: "email_code", now, fresh: true })}`;
    other = `baklot-studio=${openSession(tx, { accountId: "other", email: "other@example.com", origin: "email_code", now, fresh: true })}`;
    missingAccount = `baklot-studio=${openSession(tx, { accountId: "missing", email: "missing@example.com", origin: "email_code", now, fresh: true })}`;
  });
  // A person's session is honoured only while its address is admitted: these two are on the owner list.
  const deps = testDeps({ db });
  (deps.config.accounts as string[]).push("owner@example.com", "other@example.com");
  server = createStudioServer(deps);
  port = await listenLoopback(server);
});
afterEach(async () => { if (server) await closeServer(server); });

async function get(path: string, cookie?: string, authorization?: string) {
  const headers: Record<string, string> = {};
  if (cookie) headers.cookie = cookie;
  if (authorization) headers.authorization = authorization;
  const reply = await loopbackRequest(port, { method: "GET", path, headers });
  return { status: reply.status, body: JSON.parse(reply.body) as unknown, headers: reply.headers };
}

describe("tools routes", () => {
  test("GET tools returns the shipped listing to an owner without writing", async () => {
    const before = storedText(db);
    const reply = await get("/api/studio/tools", owner);
    expect(reply.status).toBe(200);
    expect(reply.body).toEqual(studioToolsView(registry));
    expect(reply.headers["cache-control"]).toBe("no-store");
    expect(storedText(db)).toBe(before);
  });

  test("GET tool returns the selected sourced tool and its registered commands", async () => {
    const reply = await get("/api/studio/tools/blender", owner);
    expect(reply.status).toBe(200);
    expect(reply.body).toEqual(studioToolView("blender", { registry }));
    const remotion = await get("/api/studio/tools/remotion", owner);
    expect(remotion.status).toBe(200);
    expect(remotion.body).toMatchObject({ facts: expect.arrayContaining([{ label: "Commercial work", value: "Allowed" }]) });
  });

  test("GET technique returns the server's pending controls and never writes", async () => {
    const before = storedText(db);
    const reply = await get("/api/studio/techniques/stage-real-product", owner);
    expect(reply.status).toBe(200);
    expect(reply.body).toEqual(studioTechniqueView("stage-real-product", { registry }));
    expect(JSON.stringify(reply.body)).toContain("Its controls are not confirmed yet, so a person is the check.");
    expect(storedText(db)).toBe(before);
  });

  test("every route refuses signed-out, orphaned-account and bearer requests uniformly", async () => {
    for (const path of ["/api/studio/tools", "/api/studio/tools/blender", "/api/studio/techniques/stage-real-product", "/api/studio/tools/unknown", "/api/studio/techniques/unknown"]) {
      expect(await get(path)).toMatchObject({ status: 401, body: { error: "unauthenticated" } });
      expect(await get(path, missingAccount)).toMatchObject({ status: 401, body: { error: "unauthenticated" } });
      expect(await get(path, owner, "Bearer fake")).toMatchObject({ status: 401, body: { error: "bearer_refused" } });
    }
  });

  test("unknown and prototype ids are uniformly not found, and no foreign account can be selected", async () => {
    for (const path of ["/api/studio/tools/missing", "/api/studio/tools/__proto__", "/api/studio/techniques/missing", "/api/studio/techniques/constructor"]) {
      expect(await get(path, owner)).toMatchObject({ status: 404, body: { error: "not_found" } });
      expect(await get(path, other)).toMatchObject({ status: 404, body: { error: "not_found" } });
    }
    for (const path of ["/api/studio/tools", "/api/studio/tools/blender", "/api/studio/techniques/stage-real-product"]) {
      const first = await get(`${path}?accountId=other`, owner);
      const second = await get(`${path}?accountId=owner`, other);
      expect(first.status).toBe(200);
      expect(second.status).toBe(200);
      expect(first.body).toEqual(second.body);
      const write = await loopbackRequest(port, { method: "POST", path, headers: { cookie: owner } });
      expect(write.status).toBe(405);
      expect(JSON.parse(write.body)).toEqual({ error: "method_not_allowed" });
    }
  });
});
