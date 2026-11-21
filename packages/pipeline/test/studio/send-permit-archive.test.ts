import { describe, expect, test } from "bun:test";
import { once } from "node:events";
import { createServer, request as httpRequest, type IncomingMessage } from "node:http";
import { TEST_READINESS } from "../../../../apps/studio/proof/archive-readiness-fixture.ts";
import { startStudioCloudRunJob } from "../../../bridge/src/cloud-run-job.ts";
import { productionBudgetPath } from "../../src/hosted/budget-state.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { hostedProductionPath, type StateDatabase, type StateTransaction } from "../../src/hosted/production-state.ts";
import { studioChangeSendIndexPath, studioChangeSendReadinessPath } from "../../src/hosted/studio/change-send-index.ts";
import { studioChangeSendPath, studioDigest, type StudioRuntime } from "../../src/hosted/studio/contract.ts";
import { archiveStudioProduction, restoreStudioProduction } from "../../src/hosted/studio/production-archive.ts";
import { STUDIO_PRODUCTION_INDEX_FORMAT, studioIndexPath } from "../../src/hosted/studio/production-index.ts";
import { studioArchivedPath } from "../../src/hosted/studio/production-listing.ts";
import { readStudioResumeHold, readStudioWorkFence, studioResumeHoldPath } from "../../src/hosted/studio/resume-hold.ts";
import { armStudioSendPermit, studioSendPermitsBlockArchive, studioSendPermitsPath, type StudioBoundedSendPermit, type StudioSendKind } from "../../src/hosted/studio/send-permit.ts";
import { withSimulatedHoldWriterCutover, wrapSimulatedMemoryDatabase } from "./fixtures/hold-cutover-simulation.ts";
import { runtimeWithFixedReadiness } from "./fixtures/readiness-port.ts";

const ACCOUNT = "permit-owner";
const ADDRESS = { accountId: ACCOUNT, productionId: "permit-film" };
const OWNER = { kind: "person" as const, accountId: ACCOUNT };
const BASE = Date.UTC(2026, 10, 18, 12);
const SKEW = 1_000;
const JOB = "projects/backlot-studio/locations/us-central1/jobs/studio-work";
const MARKER = studioChangeSendPath(ACCOUNT, ADDRESS.productionId, "req_old");
const OLD_MARKER = { format: "studio-change-request-sent-v1", state: "sending", claimId: "old", expiresAtMs: BASE - 60_000 };

function observe(db: StateDatabase): { db: StateDatabase; writes: string[]; reads: string[] } {
  const writes: string[] = [], reads: string[] = [];
  return {
    writes, reads, db: wrapSimulatedMemoryDatabase(db, {
      get: <T>(path: string) => db.get<T>(path),
      listActions: (accountKey, productionId) => db.listActions(accountKey, productionId),
      transaction: <T>(body: (tx: StateTransaction) => Promise<T>) => db.transaction((tx) => body({
        get: <V>(path: string) => { reads.push(path); return tx.get<V>(path); },
        create: (path, value) => { writes.push(path); tx.create(path, value); },
        set: (path, value) => { writes.push(path); tx.set(path, value); },
        delete: (path) => { writes.push(path); tx.delete(path); },
      })),
    })
  };
}

function runtime(db: StateDatabase, clock: () => number): StudioRuntime {
  return withSimulatedHoldWriterCutover(runtimeWithFixedReadiness({ db, clock, leaseMs: 60_000, maxClockSkewMs: SKEW, isProven: () => false, interpreter: null }));
}

async function fixture(withCleanup = false): Promise<MemoryStateDatabase> {
  const db = new MemoryStateDatabase();
  await db.transaction(async (tx) => {
    tx.create(hostedProductionPath(ACCOUNT, ADDRESS.productionId), { id: ADDRESS.productionId, revision: 1, status: "active", state: { format: "fixture" }, updatedAtMs: BASE });
    tx.create(studioIndexPath(ACCOUNT), { format: STUDIO_PRODUCTION_INDEX_FORMAT, productions: [{ productionId: ADDRESS.productionId, createdAt: new Date(BASE).toISOString() }] });
    tx.create(productionBudgetPath(ACCOUNT, ADDRESS.productionId), { limitMicros: 1_000_000, spentMicros: 0, reservedMicros: 0, breached: false, revision: 1 });
    tx.create(studioChangeSendReadinessPath(ADDRESS), TEST_READINESS);
    if (withCleanup) {
      tx.create(studioChangeSendIndexPath(ADDRESS), { format: "studio-change-send-index-v1", requestIds: ["req_old"] });
      tx.create(MARKER, OLD_MARKER);
    }
  });
  return db;
}

const loopbackFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
  const url = new URL(input instanceof Request ? input.url : input.toString());
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1") throw new Error("test fetch requires loopback");
  const headers: Record<string, string> = {};
  new Headers(init?.headers).forEach((value, name) => { headers[name] = value; });
  const outgoing = httpRequest(url, { method: init?.method, headers, ...(init?.signal ? { signal: init.signal } : {}) });
  const response = once(outgoing, "response");
  const flushed = once(outgoing, "finish");
  outgoing.end(typeof init?.body === "string" ? init.body : undefined);
  const [[incoming]] = await Promise.all([response, flushed]) as [[IncomingMessage], unknown[]];
  const end = once(incoming, "end");
  incoming.resume();
  await end;
  return new Response(null, { status: incoming.statusCode ?? 500 });
};

async function withJobsApi<T>(run: (origin: string, requests: string[]) => Promise<T>): Promise<T> {
  const requests: string[] = [];
  const server = createServer((request, response) => {
    requests.push(`${request.method} ${request.url}`);
    request.resume();
    response.end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("missing loopback listener");
  try {
    return await run(`http://127.0.0.1:${address.port}`, requests);
  } finally {
    const closed = once(server, "close");
    server.close();
    await closed;
  }
}

function send(origin: string, permit: StudioBoundedSendPermit, getAccessToken = async () => "test-token", authorize = permit.authorize): Promise<void> {
  return startStudioCloudRunJob({
    apiOrigin: origin, taskTimeoutSeconds: 900, getAccessToken, fetch: loopbackFetch,
    sendPermit: { deadlineMs: permit.safeCutoffMs, now: permit.now, authorize },
  }, JOB, ["--account", ACCOUNT, "--production", ADDRESS.productionId]);
}

async function postWithPermit(origin: string, permit: StudioBoundedSendPermit): Promise<void> {
  await permit.authorize();
  const signal = permit.signal();
  const response = await loopbackFetch(`${origin}/v2/${JOB}:run`, { method: "POST", body: "{}", signal });
  if (!response.ok) throw new Error("loopback request refused");
  await response.body?.cancel();
}

async function arm(db: StateDatabase, clock: () => number, kind: StudioSendKind = "count"): Promise<StudioBoundedSendPermit> {
  return armStudioSendPermit({ db, clock, maxClockSkewMs: SKEW }, ADDRESS, {
    kind, subject: { source: "private-source", generation: 42 }, expectedEpoch: null, ttlMs: 10_000,
  });
}

describe("Studio send permits and Archive", () => {
  test("an absent or empty permit index permits archive", async () => {
    for (const emptyIndex of [false, true]) {
      const db = await fixture();
      if (emptyIndex) await db.transaction(async (tx) => { tx.create(studioSendPermitsPath(ADDRESS), { format: "studio-send-permits-v1", entries: {} }); });
      const archive = observe(db);
      expect(await archiveStudioProduction(runtime(archive.db, () => BASE), ADDRESS, OWNER)).toEqual({ changed: true });
      expect(archive.reads).toContain(studioSendPermitsPath(ADDRESS));
      expect(archive.writes).toContain(studioArchivedPath(ACCOUNT));
    }
  });

  test("each armed kind blocks archive before cleanup and remains live after a successful wire send", async () => {
    await withJobsApi(async (origin, requests) => {
      for (const kind of ["count", "files", "gcs", "decoder"] as const) {
        const db = await fixture(true);
        let senderNow = BASE - SKEW;
        const archiverNow = BASE + SKEW;
        const permit = await arm(db, () => senderNow, kind);
        const stored = await db.get<{ format: string; entries: Record<string, unknown> }>(studioSendPermitsPath(ADDRESS));
        expect(stored).toEqual({
          format: "studio-send-permits-v1", entries: {
            [permit.id]: {
              id: permit.id, kind, epoch: null, subjectDigest: studioDigest({ source: "private-source", generation: 42 }), expiresAtMs: permit.expiresAtMs,
            }
          }
        });
        expect(JSON.stringify(stored)).not.toContain("private-source");
        expect(permit.safeCutoffMs).toBe(permit.expiresAtMs - SKEW);
        const archive = observe(db);
        const requestCount = requests.length;
        await expect(archiveStudioProduction(runtime(archive.db, () => archiverNow), ADDRESS, OWNER)).rejects.toMatchObject({ code: "busy" });
        expect(archive.reads).toContain(studioSendPermitsPath(ADDRESS));
        expect(archive.writes).toEqual([]);
        expect(requests).toHaveLength(requestCount);
        expect(await db.get(MARKER)).toEqual(OLD_MARKER);
        await send(origin, permit);
        expect(requests).toHaveLength(requestCount + 1);
        expect(requests[requestCount]).toBe(`POST /v2/${JOB}:run`);
        await expect(archiveStudioProduction(runtime(archive.db, () => archiverNow), ADDRESS, OWNER)).rejects.toMatchObject({ code: "busy" });
        expect(archive.writes).toEqual([]);
        expect(await db.get(studioSendPermitsPath(ADDRESS))).toEqual(stored);
      }
    });
  });

  test("a permit armed after Archive lists actions is read in its commit transaction", async () => {
    await withJobsApi(async (origin, requests) => {
      const db = await fixture(true);
      const armed = Promise.withResolvers<StudioBoundedSendPermit>();
      const interleaved: StateDatabase = wrapSimulatedMemoryDatabase(db, {
        get: <T>(path: string) => db.get<T>(path),
        transaction: <T>(body: (tx: StateTransaction) => Promise<T>) => db.transaction(body),
        listActions: async (accountKey, productionId) => {
          const actions = await db.listActions(accountKey, productionId);
          armed.resolve(await arm(db, () => BASE - SKEW));
          return actions;
        },
      });
      const archive = observe(interleaved);
      await expect(archiveStudioProduction(runtime(archive.db, () => BASE + SKEW), ADDRESS, OWNER)).rejects.toMatchObject({ code: "busy" });
      expect(archive.reads).toContain(studioSendPermitsPath(ADDRESS));
      expect(archive.writes).toEqual([]);
      expect(requests).toEqual([]);
      expect(await db.get(MARKER)).toEqual(OLD_MARKER);
      await send(origin, await armed.promise);
      expect(requests).toEqual([`POST /v2/${JOB}:run`]);
    });
  });

  test("malformed permit documents refuse as not_ready without clearing other work", async () => {
    const id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const good = { id, kind: "count", epoch: null, subjectDigest: `sha256:${"a".repeat(64)}`, expiresAtMs: BASE + 10_000 };
    const malformed: unknown[] = [
      { format: "bad", entries: {} },
      { format: "studio-send-permits-v1", entries: null },
      { format: "studio-send-permits-v1", entries: { [id]: { ...good, expiresAtMs: "later" } } },
      { format: "studio-send-permits-v1", entries: { [id]: { ...good, kind: "unknown" } } },
      { format: "studio-send-permits-v1", entries: { [id]: { ...good, payload: "not allowed" } } },
    ];
    for (const document of malformed) {
      const db = await fixture(true);
      await db.transaction(async (tx) => { tx.create(studioSendPermitsPath(ADDRESS), document); });
      const archive = observe(db);
      await expect(archiveStudioProduction(runtime(archive.db, () => BASE), ADDRESS, OWNER)).rejects.toMatchObject({ code: "not_ready" });
      expect(archive.writes).toEqual([]);
      expect(await db.get(studioSendPermitsPath(ADDRESS))).toEqual(document);
      expect(await db.get(MARKER)).toEqual(OLD_MARKER);
      expect(await db.get(studioArchivedPath(ACCOUNT))).toBeNull();
    }
  });

  test("archive winning before arm refuses the send with no sender writes or POST", async () => {
    await withJobsApi(async (origin, requests) => {
      const db = await fixture();
      expect(await archiveStudioProduction(runtime(db, () => BASE + SKEW), ADDRESS, OWNER)).toEqual({ changed: true });
      const sender = observe(db);
      await expect((async () => {
        const permit = await arm(sender.db, () => BASE - SKEW);
        await send(origin, permit);
      })()).rejects.toThrow();
      expect(sender.writes).toEqual([]);
      expect(await db.get(studioSendPermitsPath(ADDRESS))).toBeNull();
      expect(requests).toEqual([]);
    });
  });

  for (const stalled of ["credentials", "authorization"] as const) {
    test(`a ${stalled} stall across the skew cutoff cannot send after archive`, async () => {
      await withJobsApi(async (origin, requests) => {
        const db = await fixture();
        let senderNow = BASE - SKEW, archiverNow = BASE + SKEW;
        const sender = observe(db), archive = observe(db);
        const permit = await arm(sender.db, () => senderNow);
        sender.writes.length = 0;
        const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
        const request = send(origin, permit, async () => {
          if (stalled === "credentials") { entered.resolve(); await release.promise; }
          return "test-token";
        }, async () => {
          if (stalled === "authorization") { entered.resolve(); await release.promise; }
          await permit.authorize();
        });
        try {
          await Promise.race([entered.promise, request.then(() => { throw new Error("request sent before the stall"); })]);
          await expect(archiveStudioProduction(runtime(archive.db, () => archiverNow), ADDRESS, OWNER)).rejects.toMatchObject({ code: "busy" });
          expect(archive.writes).toEqual([]);
          expect(sender.writes).toEqual([]);
          expect(requests).toEqual([]);
          senderNow = permit.safeCutoffMs;
          archiverNow = permit.expiresAtMs + SKEW;
          expect(await archiveStudioProduction(runtime(archive.db, () => archiverNow), ADDRESS, OWNER)).toEqual({ changed: true });
        } finally {
          release.resolve();
        }
        await expect(request).rejects.toThrow("Cloud Run send permit unavailable");
        expect(sender.writes).toEqual([]);
        expect(requests).toEqual([]);
        expect(await db.get(studioArchivedPath(ACCOUNT))).not.toBeNull();
      });
    });
  }

  test("a changed source guard and the safe cutoff revoke authorization without writes", async () => {
    const db = await fixture();
    const guardPath = `${hostedProductionPath(ACCOUNT, ADDRESS.productionId)}/fixture/current`;
    await db.transaction(async (tx) => { tx.create(guardPath, { version: 1 }); });
    let now = BASE;
    const sender = observe(db);
    const permit = await armStudioSendPermit({ db: sender.db, clock: () => now, maxClockSkewMs: SKEW }, ADDRESS, {
      kind: "gcs", subject: { generation: 1 }, expectedEpoch: null, ttlMs: 10_000,
      guard: async (tx) => { if ((await tx.get<{ version: number }>(guardPath))?.version !== 1) throw new Error("source changed"); },
    });
    const deadlinePermit = await arm(db, () => now);
    await deadlinePermit.authorize();
    sender.writes.length = 0;
    await permit.authorize();
    await db.transaction(async (tx) => { tx.set(guardPath, { version: 2 }); });
    await expect(permit.authorize()).rejects.toThrow("source changed");
    await withJobsApi(async (origin, requests) => {
      await expect(send(origin, permit)).rejects.toThrow("Cloud Run send permit unavailable");
      expect(requests).toEqual([]);
      expect(sender.writes).toEqual([]);
      await db.transaction(async (tx) => { tx.set(guardPath, { version: 1 }); });
      await send(origin, permit);
      expect(requests).toEqual([`POST /v2/${JOB}:run`]);
      now = permit.safeCutoffMs;
      await expect(send(origin, permit)).rejects.toThrow("Cloud Run send permit unavailable");
      expect(requests).toEqual([`POST /v2/${JOB}:run`]);
      expect(sender.writes).toEqual([]);
    });
    expect(() => deadlinePermit.signal()).toThrow("send permit expired");
    expect(await studioSendPermitsBlockArchive(db, ADDRESS, permit.expiresAtMs + SKEW - 1, SKEW)).toBe(true);
    expect(await studioSendPermitsBlockArchive(db, ADDRESS, permit.expiresAtMs + SKEW, SKEW)).toBe(false);
  });

  test("saturation preserves all live permits and rejects a new arm without writes", async () => {
    const db = await fixture();
    let now = BASE;
    const sender = observe(db);
    const permits: StudioBoundedSendPermit[] = [];
    for (let i = 0; i < 32; i++) permits.push(await arm(sender.db, () => now));
    const before = await db.get(studioSendPermitsPath(ADDRESS));
    sender.writes.length = 0;
    await expect(arm(sender.db, () => now)).rejects.toThrow("send permits full");
    expect(sender.writes).toEqual([]);
    expect(await db.get(studioSendPermitsPath(ADDRESS))).toEqual(before);
    now = permits[0]!.expiresAtMs + SKEW;
    const next = await arm(sender.db, () => now);
    const after = await db.get<{ entries: Record<string, unknown> }>(studioSendPermitsPath(ADDRESS));
    expect(Object.keys(after!.entries)).toEqual([next.id]);
  });

  test("completion requires authorization and one signal, and a permit cannot signal twice", async () => {
    await withJobsApi(async (origin, requests) => {
      const db = await fixture();
      const sender = observe(db);
      const permit = await arm(sender.db, () => BASE);
      const original = await db.get(studioSendPermitsPath(ADDRESS));
      sender.writes.length = 0;
      await expect(permit.complete()).rejects.toThrow("send permit has no completed wire request");
      expect(() => permit.signal()).toThrow("send permit must authorize exactly one wire request");
      await permit.authorize();
      await expect(permit.complete()).rejects.toThrow("send permit has no completed wire request");
      const signal = permit.signal();
      expect(signal.aborted).toBe(false);
      expect(() => permit.signal()).toThrow("send permit must authorize exactly one wire request");
      expect(sender.writes).toEqual([]);
      expect(requests).toEqual([]);
      expect(await db.get(studioSendPermitsPath(ADDRESS))).toEqual(original);
      await loopbackFetch(`${origin}/v2/${JOB}:run`, { method: "POST", body: "{}", signal });
      expect(requests).toEqual([`POST /v2/${JOB}:run`]);
      await permit.complete();
      expect(sender.writes).toEqual([studioSendPermitsPath(ADDRESS)]);
      expect(await db.get(studioSendPermitsPath(ADDRESS))).toBeNull();
      sender.writes.length = 0;
      await expect(permit.complete()).rejects.toThrow("send permit has no completed wire request");
      await expect(permit.authorize()).rejects.toThrow("send permit already completed");
      expect(() => permit.signal()).toThrow("send permit must authorize exactly one wire request");
      expect(sender.writes).toEqual([]);
      expect(await archiveStudioProduction(runtime(db, () => BASE), ADDRESS, OWNER)).toEqual({ changed: true });
    });
  });

  test("closed sends reclaim saturated capacity while a lost response remains indexed", async () => {
    const db = await fixture();
    const sender = observe(db);
    const permits: StudioBoundedSendPermit[] = [];
    for (let i = 0; i < 32; i++) permits.push(await arm(sender.db, () => BASE));
    const before = await db.get<{ entries: Record<string, unknown> }>(studioSendPermitsPath(ADDRESS));
    const ambiguous = permits[1]!;
    let lostRequests = 0;
    const lost = createServer((request) => { lostRequests++; request.socket.destroy(); });
    lost.listen(0, "127.0.0.1");
    await once(lost, "listening");
    const lostAddress = lost.address();
    if (lostAddress === null || typeof lostAddress === "string") throw new Error("missing loopback listener");
    try {
      await expect(postWithPermit(`http://127.0.0.1:${lostAddress.port}`, ambiguous)).rejects.toThrow();
      expect(lostRequests).toBe(1);
    } finally {
      const closed = once(lost, "close");
      lost.close();
      await closed;
    }
    sender.writes.length = 0;
    await expect(arm(sender.db, () => BASE)).rejects.toThrow("send permits full");
    expect(sender.writes).toEqual([]);
    expect(await db.get(studioSendPermitsPath(ADDRESS))).toEqual(before);
    await withJobsApi(async (origin, requests) => {
      for (let i = 0; i < 40; i++) {
        const permit = i === 0 ? permits[0]! : await arm(sender.db, () => BASE);
        await postWithPermit(origin, permit);
        await permit.complete();
      }
      expect(requests).toHaveLength(40);
      expect(requests.every((request) => request === `POST /v2/${JOB}:run`)).toBe(true);
    });
    const after = await db.get<{ entries: Record<string, unknown> }>(studioSendPermitsPath(ADDRESS));
    expect(Object.keys(after!.entries).sort()).toEqual(permits.slice(1).map((permit) => permit.id).sort());
    expect(after!.entries[ambiguous.id]).toEqual(before!.entries[ambiguous.id]);
    const archive = observe(db);
    await expect(archiveStudioProduction(runtime(archive.db, () => BASE), ADDRESS, OWNER)).rejects.toMatchObject({ code: "busy" });
    expect(archive.writes).toEqual([]);
  });

  test("completion after a hold or a later active epoch performs no writes", async () => {
    await withJobsApi(async (origin, requests) => {
      const db = await fixture();
      let senderNow = BASE;
      const sender = observe(db);
      const pausedPermit = await arm(sender.db, () => senderNow);
      const stalePermit = await arm(sender.db, () => senderNow);
      await postWithPermit(origin, pausedPermit);
      await postWithPermit(origin, stalePermit);
      expect(requests).toHaveLength(2);
      const retained = await db.get(studioSendPermitsPath(ADDRESS));
      senderNow = pausedPermit.safeCutoffMs;
      const archiverNow = pausedPermit.expiresAtMs + SKEW;
      expect(await archiveStudioProduction(runtime(db, () => archiverNow), ADDRESS, OWNER)).toEqual({ changed: true });
      expect(await restoreStudioProduction(runtime(db, () => archiverNow), ADDRESS, OWNER)).toEqual({ changed: true });
      expect((await readStudioWorkFence(db, ADDRESS)).state).toBe("paused");
      sender.writes.length = 0;
      await pausedPermit.complete();
      expect(sender.writes).toEqual([]);
      expect(await db.get(studioSendPermitsPath(ADDRESS))).toEqual(retained);

      // Represent the released hold in local state to isolate the exact-epoch guard.
      const hold = await readStudioResumeHold(db, ADDRESS);
      if (hold === null || hold.state !== "held") throw new Error("expected restored hold");
      await db.transaction(async (tx) => {
        tx.set(studioResumeHoldPath(ADDRESS), {
          ...hold, state: "released", release: { previewDigest: `sha256:${"a".repeat(64)}`, at: new Date(archiverNow).toISOString(), by: OWNER }, wake: "done",
        });
      });
      expect(await readStudioWorkFence(db, ADDRESS)).toEqual({ state: "active", epoch: hold.holdId });
      expect(hold.holdId).not.toBe(stalePermit.epoch);
      sender.writes.length = 0;
      await stalePermit.complete();
      expect(sender.writes).toEqual([]);
      expect(await db.get(studioSendPermitsPath(ADDRESS))).toEqual(retained);
    });
  });
});
