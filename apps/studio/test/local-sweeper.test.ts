import { describe, expect, test } from "bun:test";
import { MemoryStateDatabase } from "../../../packages/pipeline/src/hosted/memory-state.ts";
import type { StateDatabase } from "../../../packages/pipeline/src/hosted/production-state.ts";
import { buildStudioDeployGeneration, STUDIO_DEPLOY_GENERATION_PATH } from "../../../packages/pipeline/src/hosted/studio/hold-writer-cutover.ts";
import { initialStudioOwnerRoster, STUDIO_OWNER_ROSTER_PATH } from "../../../packages/pipeline/src/hosted/studio/person-admission-state.ts";
import { createStudioServer } from "../server/app.ts";
import { createVendorFetchGuard } from "../server/deps.ts";
import { startStudioLocalStack } from "../server/local-stack.ts";
import { createLocalSweeper } from "../server/local-sweeper.ts";
import { studioWorkMountOver } from "../server/runtime.ts";
import { STUDIO_WORK_SWEEP_PATH, studioWorkRoutes } from "../server/routes/work.ts";
import { configureSignInDispatch, enqueueSignIn, SIGN_IN_DISPATCH_PATH, SIGN_IN_SWEEP_HEALTH_PATH } from "../server/sign-in-outbox.ts";
import { testBundleDirectory } from "./bundle.ts";
import { closeServer, listenLoopback, loopbackRequest } from "./support.ts";

/** The local stack mounts the sweep route the deployed app serves, behind the same token check. */
describe("the local stack's sweep", () => {
  test("the mounted route answers a sweep, with the release refresh bound", async () => {
    const stack = await startStudioLocalStack({ bundleDir: await testBundleDirectory() });
    try {
      const sweep = await stack.sweep();
      expect(sweep).toMatchObject({ productions: 0, refresh: { state: "complete", refreshed: 0, failed: 0 } });
    } finally {
      await stack.close();
    }
  });

  test("a token signed by another key is refused, as is a request with none", async () => {
    const stack = await startStudioLocalStack({ bundleDir: await testBundleDirectory() });
    try {
      const post = (authorization: string | null) => loopbackRequest(stack.port, { method: "POST", path: STUDIO_WORK_SWEEP_PATH, headers: authorization === null ? {} : { authorization } });
      const stranger = createLocalSweeper();
      expect((await post(`Bearer ${stranger.token(`${stack.deps.config.publicOrigin}${STUDIO_WORK_SWEEP_PATH}`, Date.now())}`)).status).toBe(401);
      expect((await post(null)).status).toBe(401);
      await expect(stack.sweep()).resolves.toBeDefined();
    } finally {
      await stack.close();
    }
  });

  test("a stack started without the scheduler identity mounts no route", async () => {
    const stack = await startStudioLocalStack({ bundleDir: await testBundleDirectory(), sweeper: false });
    try {
      await expect(stack.sweep()).rejects.toThrow("mounts no sweep route");
      expect((await loopbackRequest(stack.port, { method: "POST", path: STUDIO_WORK_SWEEP_PATH })).status).toBe(404);
    } finally {
      await stack.close();
    }
  });

  test("an authenticated sweep delivers a queued sign-in after the listener restarts", async () => {
    const db = new MemoryStateDatabase();
    const uid = "11111111-1111-4111-8111-111111111111";
    const email = "reader@example.test";
    await db.transaction(async (tx) => {
      tx.set(STUDIO_OWNER_ROSTER_PATH, initialStudioOwnerRoster([email]));
    });
    await configureSignInDispatch(db, { databaseUid: uid, accepting: true, maxIdleMs: 120_000, expectedGeneration: null });
    const stack = await startStudioLocalStack({ db, accounts: [email], testOnlyDatabaseUid: uid, bundleDir: await testBundleDirectory() });
    try {
      await stack.sweep();
      const request = (address: string) => loopbackRequest(stack.port, {
        method: "POST", path: "/auth/code", headers: { origin: stack.origin, "content-type": "application/json" },
        body: Buffer.from(JSON.stringify({ email: address })),
      });
      const owner = await request(email);
      const stranger = await request("stranger@example.test");
      expect(owner.status).toBe(202);
      expect(stranger.status).toBe(202);
      expect(JSON.parse(owner.body)).toEqual(JSON.parse(stranger.body));
      expect(stack.resend.messages()).toHaveLength(0);
      await stack.restartListener();
      const refused = await loopbackRequest(stack.port, { method: "POST", path: STUDIO_WORK_SWEEP_PATH });
      expect(refused.status).toBe(401);
      expect(stack.resend.messages()).toHaveLength(0);
      await stack.sweep();
      expect(stack.resend.messages().map((message) => message.to)).toEqual([email]);
      await stack.sweep();
      expect(stack.resend.messages()).toHaveLength(1);
    } finally {
      await stack.close();
    }
  });

  test.each(["throws", "stalls", "stalls transaction"] as const)("a mail store that %s cannot block ordinary mounted work or publish health", async (mode) => {
    const db = new MemoryStateDatabase();
    const uid = "11111111-1111-4111-8111-111111111111";
    const email = "reader@example.test";
    await db.transaction(async (tx) => { tx.set(STUDIO_OWNER_ROSTER_PATH, initialStudioOwnerRoster([email])); });
    await configureSignInDispatch(db, { databaseUid: uid, accepting: true, maxIdleMs: 120_000, expectedGeneration: null });
    const stack = await startStudioLocalStack({ db, accounts: [email], testOnlyDatabaseUid: uid, bundleDir: await testBundleDirectory() });
    let server: ReturnType<typeof createStudioServer> | undefined;
    const blocked = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const finished = Promise.withResolvers<void>();
    try {
      await stack.sweep();
      const health = await db.get(SIGN_IN_SWEEP_HEALTH_PATH);
      expect(await enqueueSignIn(stack.deps, email, "independent-client", Date.now())).toEqual({ kind: "sent" });
      const failing: StateDatabase = {
        get: async <T>(path: string) => {
          if (path === SIGN_IN_DISPATCH_PATH && mode !== "stalls transaction") {
            entered.resolve();
            if (mode === "throws") { finished.resolve(); throw new Error("mail store unavailable"); }
            await blocked.promise;
            const value = await db.get<T>(path);
            finished.resolve();
            return value;
          }
          return db.get<T>(path);
        },
        listActions: (accountKey, productionId) => db.listActions(accountKey, productionId),
        transaction: async (body) => {
          if (mode !== "stalls transaction") return db.transaction(body);
          entered.resolve();
          await blocked.promise;
          try { return await db.transaction(body); } finally { finished.resolve(); }
        },
      };
      const sweeper = createLocalSweeper();
      let sends = 0;
      const vendorFetch = createVendorFetchGuard([sweeper.certs, { host: "api.resend.com", fetch: async () => { sends++; return Response.json({ id: "test" }); } }]).fetch;
      const deps = { ...stack.deps, db: failing, sweeperEmail: sweeper.email, vendorFetch };
      const work = stack.composition().work;
      if (work === null) throw new Error("missing work runtime");
      const mount = studioWorkMountOver(deps, work, undefined, 25);
      server = createStudioServer(deps, [studioWorkRoutes(mount)]);
      const port = await listenLoopback(server);
      const audience = `${deps.config.publicOrigin}${STUDIO_WORK_SWEEP_PATH}`;
      const pending = loopbackRequest(port, { method: "POST", path: STUDIO_WORK_SWEEP_PATH, headers: { authorization: `Bearer ${sweeper.token(audience, Date.now())}` } });
      await Promise.race([entered.promise, pending.then(() => { throw new Error("mail store barrier was not reached"); })]);
      const response = await pending;
      expect(response.status).toBe(200);
      expect(JSON.parse(response.body).refresh.state).toBe("complete");
      blocked.resolve();
      await finished.promise;
      await new Promise((resolve) => setTimeout(resolve, 5));
      expect(await db.get(SIGN_IN_SWEEP_HEALTH_PATH)).toEqual(health);
      expect(sends).toBe(0);
    } finally {
      blocked.resolve();
      if (server !== undefined) await closeServer(server);
      await stack.close();
    }
  });
});

describe("the deploy's release key and the mounted sweep's", () => {
  // Finding 9: the sweep route answers `superseded` as it answers every other state, and the local response guard accepts it, so a lane or a test reads what Cloud Run serves.
  test("a stack the deploy generation no longer names answers the mounted route with a superseded refresh and writes no cursor", async () => {
    const db = new MemoryStateDatabase();
    const revision = "0123456789abcdef0123456789abcdef01234567";
    await db.transaction(async (tx) => tx.set(STUDIO_DEPLOY_GENERATION_PATH, buildStudioDeployGeneration({ deployRunId: "900", attempt: "1", at: "2026-11-30T10:00:00.000Z" })));
    const stack = await startStudioLocalStack({ bundleDir: await testBundleDirectory(), db, sourceRevision: revision, rolloutId: `c${revision.slice(0, 12)}-899-1` });
    try {
      const sweep = await stack.sweep();
      expect(sweep.refresh).toEqual({ state: "superseded", refreshed: 0, failed: 0 });
      // Ordinary work still ran (the staging cursor is its own); the release refresh wrote no cursor and no marker.
      expect([...(db as unknown as { documents: Map<string, unknown> }).documents.keys()].filter((path) => path.includes("eleaseRefresh"))).toEqual([]);
    } finally {
      await stack.close();
    }
  });
});
