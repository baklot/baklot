import { describe, expect, test } from "bun:test";
import { Firestore } from "@google-cloud/firestore";
import { FirestoreStateDatabase } from "../src/hosted/firestore-state.ts";
import { MemoryStateDatabase } from "../src/hosted/memory-state.ts";
import { hostedActionPath, ProductionRepository } from "../src/hosted/production-state.ts";
import type { PaidReservation, StateDatabase } from "../src/hosted/production-state.ts";
import { STUDIO_ARCHIVED_FORMAT, studioArchivedPath } from "../src/hosted/studio/production-listing.ts";
import { STUDIO_RESUME_HOLD_FORMAT, studioResumeHoldPath } from "../src/hosted/studio/resume-hold.ts";

const reservePaid: PaidReservation = async (tx, { accountKey, action }) => {
  tx.create(`hostedAccounts/${accountKey}/reservations/${Buffer.from(action.id).toString("base64url")}`, { action: action.id, maximum: 100 });
};

function behavior(name: string, database: () => StateDatabase): void {
  describe(name, () => {
    test("Studio archive fences enqueue and both pending and expired claims without requiring the completion index", async () => {
      const db = database();
      const repo = new ProductionRepository(db, "archive-account", { maxClockSkewMs: 0, clock: () => 1_000 });
      const state = { hostedAdmission: "studio-v1", stateFormat: "studio-state-v1" };
      await repo.create("film", state);
      const request = { productionId: "film", expectedRevision: 0, nextStatus: "active" as const, nextState: state, action: { id: "gate", kind: "studio.gate", paid: false, payload: null } };
      await repo.enqueue(request);
      const claim = await repo.claim("film", "gate", 1, "worker", "before-archive", 100);
      expect(claim).not.toBeNull();
      await repo.release("film", 1, claim!);
      await db.transaction(async (tx) => {
        tx.set(studioArchivedPath("archive-account"), { format: STUDIO_ARCHIVED_FORMAT, productions: [{
          productionId: "film", archivedAt: "2026-11-18T00:00:00.000Z", archivedBy: { kind: "person", accountId: "archive-account" },
        }] });
      });
      const pending = await repo.getAction("gate");
      expect(await repo.claim("film", "gate", 1, "worker", "after-archive", 100)).toBeNull();
      expect(await repo.getAction("gate")).toEqual(pending);
      await expect(repo.enqueue({ ...request, expectedRevision: 1, action: { ...request.action, id: "new-gate" } })).rejects.toThrow("production archived");
      expect(await repo.getAction("new-gate")).toBeNull();
      expect((await repo.enqueue(request)).action.id).toBe("gate");
      await expect(repo.enqueue({ ...request, expectedWorkEpoch: null })).rejects.toThrow("production archived");
      expect(await repo.getAction("gate")).toEqual(pending);
      await db.transaction(async (tx) => {
        const path = hostedActionPath("archive-account", "gate");
        const action = await tx.get<NonNullable<typeof pending>>(path);
        if (action === null) throw new Error("missing action");
        tx.set(path, {
          ...action, status: "running", owner: "old", claimId: "expired", expiresAtMs: 100,
        });
      });
      const expired = await repo.getAction("gate");
      expect(await repo.claim("film", "gate", 1, "worker", "replacement", 100)).toBeNull();
      expect(await repo.getAction("gate")).toEqual(expired);
      await db.transaction(async (tx) => { tx.set(studioArchivedPath("archive-account"), { format: STUDIO_ARCHIVED_FORMAT, productions: [] }); });
      expect(await repo.claim("film", "gate", 1, "worker", "restored", 100)).not.toBeNull();
    });
    test("paused and superseded Studio epochs cannot claim, renew, release or finish an action", async () => {
      const db = database();
      const accountId = "held-actions";
      const address = { accountId, productionId: "film" };
      const repo = new ProductionRepository(db, accountId, { maxClockSkewMs: 0, clock: () => 1_000 });
      const state = { hostedAdmission: "studio-v1", stateFormat: "studio-state-v1" };
      await repo.create(address.productionId, state);
      const first = { productionId: "film", expectedRevision: 0, nextStatus: "active" as const, nextState: state, action: { id: "first", kind: "studio.test", paid: false, payload: null } };
      await repo.enqueue(first);
      await repo.enqueue({ ...first, expectedRevision: 1, action: { ...first.action, id: "second" } });
      const legacyLease = await repo.claim("film", "first", 2, "worker", "first-claim", 100, null);
      if (!legacyLease) throw new Error("claim missing");
      expect(legacyLease.workEpoch).toBeNull();
      const holdId = "11111111-1111-4111-8111-111111111111";
      const person = { kind: "person" as const, accountId };
      const hold = { format: STUDIO_RESUME_HOLD_FORMAT, holdId, archivedAt: "2026-11-20T00:00:00.000Z", archivedBy: person, source: { kind: "legacy_archive_entry" as const }, state: "held" as const };
      await db.transaction(async (tx) => { tx.set(studioResumeHoldPath(address), hold); });
      const before = { production: await repo.getProduction("film"), first: await repo.getAction("first"), second: await repo.getAction("second") };
      expect(await repo.claim("film", "second", 2, "worker", "blocked", 100, null)).toBeNull();
      expect(await repo.recoverable("film")).toEqual([]);
      await expect(repo.enqueue(first)).rejects.toThrow("production_paused");
      await expect(repo.enqueue({ ...first, expectedRevision: 2, action: { ...first.action, id: "third" } })).rejects.toThrow("production_paused");
      await expect(repo.renew("film", 2, legacyLease, 100)).rejects.toThrow("production_paused");
      await expect(repo.release("film", 2, legacyLease)).rejects.toThrow("production_paused");
      await expect(repo.finish({ productionId: "film", expectedRevision: 2, lease: legacyLease, outcome: "succeeded", result: null, nextStatus: "active", nextState: state })).rejects.toThrow("production_paused");
      await expect(repo.cancel("film", 2)).rejects.toThrow("production_paused");
      expect({ production: await repo.getProduction("film"), first: await repo.getAction("first"), second: await repo.getAction("second") }).toEqual(before);
      expect(await repo.getAction("third")).toBeNull();

      await db.transaction(async (tx) => {
        tx.set(studioResumeHoldPath(address), { ...hold, state: "released", release: { previewDigest: `sha256:${"a".repeat(64)}`, at: "2026-11-20T00:00:01.000Z", by: person }, wake: "pending" });
      });
      await expect(repo.release("film", 2, legacyLease)).rejects.toThrow("work_epoch_changed");
      await expect(repo.finish({ productionId: "film", expectedRevision: 2, lease: legacyLease, outcome: "succeeded", result: null, nextStatus: "active", nextState: state })).rejects.toThrow("work_epoch_changed");
      expect(await repo.claim("film", "second", 2, "worker", "stale", 100, null)).toBeNull();
      const current = await repo.claim("film", "second", 2, "worker", "current", 100, holdId);
      expect(current?.workEpoch).toBe(holdId);
      expect((await repo.getAction("second"))?.workEpoch).toBe(holdId);
    });
    test("non-Studio scheduling never consults the Studio archive", async () => {
      const base = database();
      const db: StateDatabase = {
        get: base.get.bind(base), listActions: base.listActions.bind(base),
        transaction: (body) => base.transaction((tx) => body({
          get: <T>(path: string) => {
            if (path === studioArchivedPath("ordinary-account")) throw new Error("unexpected archive read");
            return tx.get<T>(path);
          },
          create: tx.create.bind(tx), set: tx.set.bind(tx), delete: tx.delete.bind(tx),
        })),
      };
      const repo = new ProductionRepository(db, "ordinary-account", { maxClockSkewMs: 0, clock: () => 1_000 });
      await repo.create("film", { ordinary: true });
      await repo.enqueue({ productionId: "film", expectedRevision: 0, nextStatus: "active", nextState: { ordinary: true }, action: { id: "render", kind: "render", paid: false, payload: null } });
      expect(await repo.claim("film", "render", 1, "worker", "claim", 100)).not.toBeNull();
    });
    test("deletes commit atomically, roll back on failure, and accept missing documents", async () => {
      const db = database();
      await db.transaction(async (tx) => { tx.create("delete-tests/existing", { revision: 1 }); });
      await expect(db.transaction(async (tx) => {
        tx.delete("delete-tests/existing");
        throw new Error("abort delete");
      })).rejects.toThrow("abort delete");
      expect(await db.get("delete-tests/existing")).toEqual({ revision: 1 });
      await db.transaction(async (tx) => {
        expect(await tx.get("delete-tests/existing")).toEqual({ revision: 1 });
        tx.delete("delete-tests/existing");
        tx.delete("delete-tests/missing");
      });
      expect(await db.get("delete-tests/existing")).toBeNull();
      expect(await db.get("delete-tests/missing")).toBeNull();
    });
    test("a read after delete is refused and the transaction rolls back", async () => {
      const db = database();
      const path = "delete-tests/read-after-delete";
      await db.transaction(async (tx) => { tx.set(path, { revision: 1 }); });
      await expect(db.transaction(async (tx) => {
        tx.delete(path);
        await tx.get(path);
      })).rejects.toThrow("read");
      expect(await db.get(path)).toEqual({ revision: 1 });
    });


    test("a concurrent replacement is not lost to a delete of the version read earlier", async () => {
      const db = database();
      const path = "delete-tests/race";
      await db.transaction(async (tx) => { tx.set(path, { revision: 1 }); });
      const read = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      const deletion = db.transaction(async (tx) => {
        const value = await tx.get<{ revision: number }>(path);
        if (value?.revision !== 1) return;
        read.resolve();
        await resume.promise;
        tx.delete(path);
      });
      await read.promise;
      const replacement = db.transaction(async (tx) => { tx.set(path, { revision: 2 }); });
      resume.resolve();
      await Promise.all([deletion, replacement]);
      expect(await db.get(path)).toEqual({ revision: 2 });
    });

    test("duplicate dispatch and concurrent claims have one owner", async () => {
      const db = database(); let now = 10_000;
      const a = new ProductionRepository(db, "account", { maxClockSkewMs: 10, clock: () => now });
      const b = new ProductionRepository(db, "account", { maxClockSkewMs: 10, clock: () => now });
      await a.create("film", { stage: "script" });
      const request = { productionId: "film", expectedRevision: 0, nextStatus: "active" as const, nextState: { stage: "render" }, action: { id: "render-1", kind: "render", paid: false, payload: { seed: 1 } } };
      const [one, two] = await Promise.all([a.enqueue(request), b.enqueue(request)]);
      expect(one.action.id).toBe(two.action.id);
      expect((await a.getProduction("film"))?.revision).toBe(1);
      await expect(a.enqueue({ ...request, action: { ...request.action, payload: { seed: 2 } } })).rejects.toThrow("action id reused");
      const claims = await Promise.all([a.claim("film", "render-1", 1, "one", "claim-1", 100), b.claim("film", "render-1", 1, "two", "claim-2", 100)]);
      expect(claims.filter(Boolean)).toHaveLength(1);
      const first = claims.find((v) => v !== null)!;
      expect(await a.claim("film", "render-1", 1, first.owner, first.claimId, 100)).toEqual(first);
      now = 10_111;
      const second = await b.claim("film", "render-1", 1, "replacement", "claim-3", 100);
      expect(second?.epoch).toBe(first.epoch + 1);
      await expect(a.finish({ productionId: "film", expectedRevision: 1, lease: first, outcome: "succeeded", result: null, nextStatus: "active", nextState: null })).rejects.toThrow("stale or expired lease");
      const result = await b.finish({ productionId: "film", expectedRevision: 1, lease: second!, outcome: "succeeded", result: { artifact: "sha256:abc" }, nextStatus: "completed", nextState: { done: true } });
      expect(result.production.revision).toBe(2);
      expect(result.action.status).toBe("succeeded");
    });

    test("a finish fence runs before any write or next-action reservation, while unguarded finish is unchanged", async () => {
      const db = database();
      let reservations = 0;
      const repo = new ProductionRepository(db, "finish-fence", { maxClockSkewMs: 0, clock: () => 10_000, reservePaid: async (tx, input) => { reservations++; await reservePaid(tx, input); } });
      await repo.create("film", null);
      await repo.enqueue({ productionId: "film", expectedRevision: 0, nextStatus: "active", nextState: null, action: { id: "one", kind: "generate", paid: false, payload: null } });
      const lease = await repo.claim("film", "one", 1, "worker", "claim", 100);
      if (lease === null) throw new Error("claim missing");
      const production = await repo.getProduction("film"), action = await repo.getAction("one");
      const request = { productionId: "film", expectedRevision: 1, lease, outcome: "succeeded" as const, result: null, nextStatus: "active" as const, nextState: null, nextAction: { id: "two", kind: "generate", paid: true, payload: null } };
      await expect(repo.finish({ ...request, async guard(tx, current, currentProduction) {
        expect(current.id).toBe("one");
        expect(currentProduction.id).toBe("film");
        expect(await tx.get("finish-fence/marker")).toBeNull();
        throw new Error("fence refused");
      } })).rejects.toThrow("fence refused");
      expect(await repo.getProduction("film")).toEqual(production);
      expect(await repo.getAction("one")).toEqual(action);
      expect(await repo.getAction("two")).toBeNull();
      expect(reservations).toBe(0);
      await repo.finish(request);
      expect((await repo.getAction("one"))?.status).toBe("succeeded");
      expect((await repo.getAction("two"))?.status).toBe("pending");
      expect(reservations).toBe(1);
    });

    test("paid enqueue fails closed and reservation rolls back with a failure", async () => {
      const db = database();
      const request = { productionId: "film", expectedRevision: 0, nextStatus: "active" as const, nextState: null, action: { id: "paid", kind: "generate", paid: true, payload: null } };
      const noAuthority = new ProductionRepository(db, "budget-account", { maxClockSkewMs: 0 });
      await noAuthority.create("film", null);
      await expect(noAuthority.enqueue(request)).rejects.toThrow("reservation authority not configured");
      expect((await noAuthority.getProduction("film"))?.revision).toBe(0);
      expect(await noAuthority.getAction("paid")).toBeNull();
      const denied = new ProductionRepository(db, "budget-account", {
        maxClockSkewMs: 0, reservePaid: async (tx, input) => {
          await reservePaid(tx, input);
          throw new Error("budget denied");
        }
      });
      await expect(denied.enqueue(request)).rejects.toThrow("budget denied");
      const allowed = new ProductionRepository(db, "budget-account", { maxClockSkewMs: 0, reservePaid });
      await allowed.enqueue(request);
      await allowed.enqueue(request);
      expect((await allowed.getProduction("film"))?.revision).toBe(1);
    });

    test("cancellation fences claims and later scheduling, including paid work", async () => {
      const db = database();
      const repo = new ProductionRepository(db, "cancel-account", { maxClockSkewMs: 0, clock: () => 1_000, reservePaid });
      await repo.create("film", null);
      await repo.enqueue({ productionId: "film", expectedRevision: 0, nextStatus: "active", nextState: null, action: { id: "one", kind: "generate", paid: true, payload: null } });
      const lease = await repo.claim("film", "one", 1, "worker", "claim", 100);
      await repo.cancel("film", 1);
      await expect(repo.finish({ productionId: "film", expectedRevision: 2, lease: lease!, outcome: "succeeded", result: null, nextStatus: "active", nextState: null })).rejects.toThrow("terminal");
      await expect(repo.enqueue({ productionId: "film", expectedRevision: 2, nextStatus: "active", nextState: null, action: { id: "two", kind: "generate", paid: true, payload: null } })).rejects.toThrow("terminal");
      await expect(repo.claim("film", "one", 2, "other", "another", 100)).rejects.toThrow("terminal");
      expect(await repo.recoverable()).toEqual([]);
    });

    test("recreated clients find pending and expired work, without resubmitting uncertain paid actions", async () => {
      const db = database(); let now = 5_000;
      const repo = new ProductionRepository(db, "recovery-account", { maxClockSkewMs: 20, clock: () => now, reservePaid });
      await repo.create("film", null);
      await repo.enqueue({ productionId: "film", expectedRevision: 0, nextStatus: "active", nextState: null, action: { id: "paid", kind: "generate", paid: true, payload: null } });
      await repo.claim("film", "paid", 1, "worker", "first", 100);
      now = 5_121;
      const recreated = new ProductionRepository(db, "recovery-account", { maxClockSkewMs: 20, clock: () => now });
      const recoveredAll = await recreated.recoverable();
      expect(recoveredAll.map((a) => a.id)).toEqual(["paid"]);
      const recoveredProduction = await recreated.recoverable("film");
      expect(recoveredProduction.map((a) => a.id)).toEqual(["paid"]);
      expect(await recreated.recoverable("other-film")).toEqual([]);
      expect(recoveredProduction[0]?.status).toBe("running");
      expect(await recreated.claim("film", "paid", 1, "new-worker", "second", 100)).toBeNull();
      expect(await new ProductionRepository(db, "other-account", { maxClockSkewMs: 20 }).getProduction("film")).toBeNull();
    });

    test("revision conflicts and clock-skew guard reject stale writers", async () => {
      const db = database(); let now = 1_000;
      const repo = new ProductionRepository(db, "fence-account", { maxClockSkewMs: 10, clock: () => now });
      await repo.create("film", null);
      const action = { id: "one", kind: "job", paid: false, payload: null };
      await repo.enqueue({ productionId: "film", expectedRevision: 0, nextStatus: "active", nextState: null, action });
      await expect(repo.enqueue({ productionId: "film", expectedRevision: 0, nextStatus: "active", nextState: null, action: { ...action, id: "two" } })).rejects.toThrow("revision conflict");
      const lease = (await repo.claim("film", "one", 1, "worker", "one", 100))!;
      now = 1_090;
      await expect(repo.finish({ productionId: "film", expectedRevision: 1, lease, outcome: "succeeded", result: null, nextStatus: "active", nextState: null })).rejects.toThrow("stale or expired lease");
      expect(await repo.claim("film", "one", 1, "other", "two", 100)).toBeNull();
      now = 1_111;
      const replacement = (await repo.claim("film", "one", 1, "other", "two", 100))!;
      expect(replacement.epoch).toBe(2);
      const nextAction = { id: "next", kind: "edit", paid: false, payload: null };
      await expect(repo.finish({ productionId: "film", expectedRevision: 1, lease, outcome: "succeeded", result: null, nextStatus: "active", nextState: null, nextAction })).rejects.toThrow("stale or expired lease");
      expect(await repo.getAction("next")).toBeNull();
      const finished = await repo.finish({ productionId: "film", expectedRevision: 1, lease: replacement, outcome: "succeeded", result: null, nextStatus: "active", nextState: null, nextAction });
      expect(finished.nextAction?.status).toBe("pending");
      expect((await repo.getAction("next"))?.id).toBe("next");
    });

    test("renewal fences racing heartbeats and stale completion, release permits safe unpaid reclaim", async () => {
      const db = database(); let now = 1_000;
      const repo = new ProductionRepository(db, "renew-account", { maxClockSkewMs: 10, clock: () => now });
      await repo.create("film", null);
      await repo.enqueue({ productionId: "film", expectedRevision: 0, nextStatus: "active", nextState: null, action: { id: "job", kind: "edit", paid: false, payload: null } });
      const lease = (await repo.claim("film", "job", 1, "worker", "claim", 100))!;
      now += 20;
      const renewals = await Promise.allSettled([repo.renew("film", 1, lease, 100), repo.renew("film", 1, lease, 100)]);
      expect(renewals.filter((result) => result.status === "fulfilled")).toHaveLength(1);
      const renewed = renewals.find((result) => result.status === "fulfilled");
      if (!renewed || renewed.status !== "fulfilled") throw new Error("renewal did not succeed");
      await expect(repo.release("film", 1, lease)).rejects.toThrow("stale or expired lease");
      await expect(repo.finish({ productionId: "film", expectedRevision: 1, lease, outcome: "succeeded", result: null, nextStatus: "active", nextState: null })).rejects.toThrow("stale or expired lease");
      expect((await repo.release("film", 1, renewed.value)).status).toBe("pending");
      const restored = new ProductionRepository(db, "renew-account", { maxClockSkewMs: 10, clock: () => now });
      expect((await restored.recoverable()).map((a) => a.id)).toEqual(["job"]);
      expect((await restored.claim("film", "job", 1, "next", "claim-2", 100))?.epoch).toBe(lease.epoch + 1);
    });

    test("paid suspension remains reserved for reconciliation; expiry and cancellation prevent lease updates", async () => {
      const db = database(); let now = 2_000;
      const repo = new ProductionRepository(db, "suspend-account", { maxClockSkewMs: 10, clock: () => now, reservePaid });
      await repo.create("film", null);
      await repo.enqueue({ productionId: "film", expectedRevision: 0, nextStatus: "active", nextState: null, action: { id: "paid", kind: "generate", paid: true, payload: null } });
      const lease = (await repo.claim("film", "paid", 1, "worker", "claim", 100))!;
      expect((await repo.release("film", 1, lease)).status).toBe("running");
      now += 11;
      const restored = new ProductionRepository(db, "suspend-account", { maxClockSkewMs: 10, clock: () => now });
      expect((await restored.recoverable()).map((a) => a.id)).toEqual(["paid"]);
      expect(await restored.claim("film", "paid", 1, "other", "other", 100)).toBeNull();
      await expect(restored.renew("film", 1, lease, 100)).rejects.toThrow("stale or expired lease");

      await repo.create("second", null);
      await repo.enqueue({ productionId: "second", expectedRevision: 0, nextStatus: "active", nextState: null, action: { id: "unpaid", kind: "edit", paid: false, payload: null } });
      const expiring = (await repo.claim("second", "unpaid", 1, "worker", "claim", 100))!;
      now += 90;
      await expect(repo.renew("second", 1, expiring, 100)).rejects.toThrow("stale or expired lease");
      await expect(repo.release("second", 1, expiring)).rejects.toThrow("stale or expired lease");
      await repo.cancel("second", 1);
      await expect(repo.release("second", 2, expiring)).rejects.toThrow("terminal");
    });
  });
}
behavior("hosted production state memory adapter", () => new MemoryStateDatabase());

// Emulator execution is explicit; the normal suite never touches a live project.
if (process.env.FIRESTORE_EMULATOR_HOST && process.env.BACKLOT_TEST_FIRESTORE_EMULATOR === "1") {
  behavior("hosted production state Firestore emulator", () => {
    const projectId = `backlot-${crypto.randomUUID().slice(0, 8)}`;
    return new FirestoreStateDatabase(new Firestore({ projectId }));
  });
  test("Firestore state survives destroying and recreating clients", async () => {
    const projectId = `backlot-${crypto.randomUUID().slice(0, 8)}`;
    const first = new Firestore({ projectId });
    const repo = new ProductionRepository(new FirestoreStateDatabase(first), "account", { maxClockSkewMs: 0 });
    await repo.create("film", null);
    await repo.enqueue({ productionId: "film", expectedRevision: 0, nextStatus: "active", nextState: null, action: { id: "queued", kind: "render", paid: false, payload: null } });
    await first.terminate();
    const second = new Firestore({ projectId });
    try {
      const restored = new ProductionRepository(new FirestoreStateDatabase(second), "account", { maxClockSkewMs: 0 });
      expect((await restored.recoverable()).map((a) => a.id)).toEqual(["queued"]);
      expect((await restored.getProduction("film"))?.revision).toBe(1);
    } finally { await second.terminate(); }
  });
}
