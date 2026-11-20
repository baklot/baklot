import { describe, expect, test } from "bun:test";
import { Firestore } from "@google-cloud/firestore";
import { legacyAccountBudgetPath, BudgetRepository, productionBudgetPath, reservationPath, stationBudgetPath, validateReservationBudgetKind } from "../src/hosted/budget-state.ts";
import type { Budget, Reservation } from "../src/hosted/budget-state.ts";
import { FirestoreStateDatabase } from "../src/hosted/firestore-state.ts";
import { MemoryStateDatabase } from "../src/hosted/memory-state.ts";
import { ProductionRepository } from "../src/hosted/production-state.ts";
import type { ProviderOperation } from "../src/hosted/operation-state.ts";
import type { StateDatabase, StateTransaction } from "../src/hosted/production-state.ts";
import { STUDIO_ARCHIVED_FORMAT, studioArchivedPath } from "../src/hosted/studio/production-listing.ts";

function cases(name: string, database: () => StateDatabase): void {
  describe(name, () => {
    test("archive refuses a new production reservation while settlement and special ledgers remain available", async () => {
      const db = database();
      const budget = new BudgetRepository(db, "account");
      const repo = new ProductionRepository(db, "account", { maxClockSkewMs: 0 });
      await repo.create("film", { hostedAdmission: "studio-v1", stateFormat: "studio-state-v1" });
      await repo.create("studio-library", { format: "studio-library-v1" });
      await repo.create("studio-checks", { format: "studio-checks-v1" });
      for (const id of ["film", "studio-library", "studio-checks"]) await budget.createProductionBudget(id, 500);
      await db.transaction((tx) => budget.reserveInTransaction(tx, "film", "previous", 60));
      await db.transaction(async (tx) => {
        tx.set(studioArchivedPath("account"), { format: STUDIO_ARCHIVED_FORMAT, productions: [{
          productionId: "film", archivedAt: "2026-11-18T00:00:00.000Z", archivedBy: { kind: "person", accountId: "account" },
        }] });
      });
      const before = await budget.getProductionBudget("film");
      await expect(db.transaction((tx) => budget.reserveInTransaction(tx, "film", "blocked", 10))).rejects.toThrow("production archived");
      expect(await budget.getProductionBudget("film")).toEqual(before);
      expect(await budget.getReservation("blocked")).toBeNull();
      await budget.account("previous", { basis: "provider_billed", micros: 40, evidenceDigest: "bill" });
      expect(await budget.getProductionBudget("film")).toMatchObject({ spentMicros: 40, reservedMicros: 0 });
      const unarchivedRead = (tx: StateTransaction): StateTransaction => ({
        get: <T>(path: string) => {
          if (path === studioArchivedPath("account")) throw new Error("special ledger read production archive");
          return tx.get<T>(path);
        },
        create: tx.create.bind(tx), set: tx.set.bind(tx), delete: tx.delete.bind(tx),
      });
      await db.transaction((tx) => budget.reserveInTransaction(unarchivedRead(tx), "studio-checks", "reservation-studio-checks", 10));
      expect((await budget.getProductionBudget("studio-checks"))?.reservedMicros).toBe(10);
      // Shared-library work needs fee approval before any reservation, so it never reaches the archive check.
      await expect(db.transaction((tx) => budget.reserveInTransaction(unarchivedRead(tx), "studio-library", "reservation-studio-library", 10))).rejects.toThrow("shared-library work requires fee approval");
      expect((await budget.getProductionBudget("studio-library"))?.reservedMicros).toBe(0);
      await db.transaction(async (tx) => {
        tx.set(studioArchivedPath("account"), { format: STUDIO_ARCHIVED_FORMAT, productions: [] });
      });
      await db.transaction((tx) => budget.reserveInTransaction(tx, "film", "restored", 10));
      expect((await budget.getProductionBudget("film"))?.reservedMicros).toBe(10);
    });
    test("concurrent productions reserve independently without an account budget", async () => {
      const db = database();
      const budget = new BudgetRepository(db, "account");
      const repo = new ProductionRepository(db, "account", { maxClockSkewMs: 0, reservePaid: budget.reservationAuthority(async () => 60) });
      await repo.create("one", null); await repo.create("two", null);
      await budget.createProductionBudget("one", 100); await budget.createProductionBudget("two", 100);
      const request = (id: string) => ({ productionId: id, expectedRevision: 0, nextStatus: "active" as const, nextState: null, action: { id, kind: "generate", paid: true, payload: null } });
      const outcomes = await Promise.allSettled([repo.enqueue(request("one")), repo.enqueue(request("two"))]);
      expect(outcomes.filter((x) => x.status === "fulfilled")).toHaveLength(2);
      for (const id of ["one", "two"]) {
        expect((await budget.getProductionBudget(id))?.reservedMicros).toBe(60);
        expect(await budget.getReservation(id)).toMatchObject({ status: "reserved", productionOnly: true });
      }
      expect(await db.get(legacyAccountBudgetPath("account"))).toBeNull();
    });
    test("new reservation and settlement do not read or write the legacy account record", async () => {
      const db = database(); const budget = new BudgetRepository(db, "account");
      const repo = new ProductionRepository(db, "account", { maxClockSkewMs: 0 });
      await repo.create("film", null); await budget.createProductionBudget("film", 100);
      const forbidden = legacyAccountBudgetPath("account");
      const guard = (tx: StateTransaction): StateTransaction => ({
        get: <T>(path: string) => { if (path === forbidden) throw new Error("legacy read"); return tx.get<T>(path); },
        create: (path, value) => { if (path === forbidden) throw new Error("legacy create"); tx.create(path, value); },
        set: (path, value) => { if (path === forbidden) throw new Error("legacy write"); tx.set(path, value); },
        delete: (path) => { if (path === forbidden) throw new Error("legacy delete"); tx.delete(path); },
      });
      await db.transaction((tx) => budget.reserveInTransaction(guard(tx), "film", "new", 60));
      await db.transaction((tx) => budget.accountInTransaction(guard(tx), "new", { basis: "provider_billed", micros: 40, evidenceDigest: "bill" }));
      expect(await budget.getProductionBudget("film")).toMatchObject({ spentMicros: 40, reservedMicros: 0 });
    });
    test("spent plus simultaneous reservations is enforced on one production", async () => {
      const db = database(); const budget = new BudgetRepository(db, "account");
      const repo = new ProductionRepository(db, "account", { maxClockSkewMs: 0 });
      for (const [id, limit, expected] of [["tight", 100, 1], ["ample", 110, 2]] as const) {
        await repo.create(id, null);
        await budget.createProductionBudget(id, limit);
        const path = productionBudgetPath("account", id);
        await db.transaction(async (tx) => {
          const current = await tx.get<Budget>(path);
          tx.set(path, { ...current!, spentMicros: 30 });
        });
        const outcomes = await Promise.allSettled(["a", "b"].map((suffix) =>
          db.transaction((tx) => budget.reserveInTransaction(tx, id, `${id}-${suffix}`, 40))));
        expect(outcomes.filter((result) => result.status === "fulfilled")).toHaveLength(expected);
        expect(await budget.getProductionBudget(id)).toMatchObject({ spentMicros: 30, reservedMicros: expected * 40 });
      }
      expect(await db.get(legacyAccountBudgetPath("account"))).toBeNull();
    });
    test("legacy holds settle all original budgets once, while new holds never change the legacy budget", async () => {
      const db = database(); const budget = new BudgetRepository(db, "account");
      const accountPath = legacyAccountBudgetPath("account");
      const filmPath = productionBudgetPath("account", "film");
      const stationPath = stationBudgetPath("account", "film", "sources");
      const held = { limitMicros: 500, reservedMicros: 60, spentMicros: 0, breached: false, revision: 1 };
      await db.transaction(async (tx) => {
        tx.create(accountPath, held); tx.create(filmPath, held); tx.create(stationPath, held);
        tx.create(reservationPath("account", "legacy"), { actionId: "legacy", productionId: "film", stationId: "sources", maximumMicros: 60, status: "reserved", actualMicros: null, settlementEvidence: null, accounting: { schema: 1, basis: "pending" } });
      });
      const bill = { basis: "provider_billed", micros: 40, evidenceDigest: "legacy-bill" } as const;
      await budget.account("legacy", bill); await budget.account("legacy", bill);
      const settled = { ...held, reservedMicros: 0, spentMicros: 40, revision: 2 };
      for (const path of [accountPath, filmPath, stationPath]) expect(await db.get(path)).toEqual(settled);
      await db.transaction((tx) => budget.reserveInTransaction(tx, "film", "new", 60, { stationId: "sources" }));
      await budget.account("new", { basis: "provider_billed", micros: 40, evidenceDigest: "new-bill" });
      expect(await db.get(accountPath)).toEqual(settled);
      expect(await db.get(filmPath)).toMatchObject({ reservedMicros: 0, spentMicros: 80 });
      expect(await db.get(stationPath)).toMatchObject({ reservedMicros: 0, spentMicros: 80 });
      await db.transaction(async (tx) => { tx.delete(accountPath); });
      await db.transaction((tx) => budget.reserveInTransaction(tx, "film", "no-account", 60));
      await budget.account("no-account", { basis: "provider_billed", micros: 40, evidenceDigest: "no-account-bill" });
      expect(await db.get(accountPath)).toBeNull();
      expect(await db.get(filmPath)).toMatchObject({ reservedMicros: 0, spentMicros: 120 });
    });
    test("a mixed legacy and production-only write-off releases the legacy hold exactly once", async () => {
      const db = database(); const budget = new BudgetRepository(db, "account");
      const accountPath = legacyAccountBudgetPath("account"), filmPath = productionBudgetPath("account", "film");
      const held = { limitMicros: 500, reservedMicros: 60, spentMicros: 0, breached: false, revision: 1 };
      const pending = { schema: 1, basis: "pending" } as const;
      await db.transaction(async (tx) => {
        tx.create(accountPath, held); tx.create(filmPath, held);
        tx.create(reservationPath("account", "legacy"), { actionId: "legacy", productionId: "film", maximumMicros: 60, status: "reserved", actualMicros: null, settlementEvidence: null, accounting: pending });
      });
      await db.transaction((tx) => budget.reserveInTransaction(tx, "film", "new", 60));
      const operation = (id: string): ProviderOperation => ({
        id, productionId: "film", parentActionId: "parent", logicalStepId: id, inputBindingDigest: "binding",
        provider: "provider", model: "model", credentialRevision: 1, requestDigest: "request", quoteDigest: "quote", maximumMicros: 60,
        state: "unknown", dispatchNonce: "nonce", providerJobId: null, acknowledgementDigest: null, resultDigest: null,
        costEvidenceDigest: null, actualMicros: null, accounting: pending,
      });
      const items = ["legacy", "new"].map((id) => ({ operation: operation(id), evidenceDigest: `${id}-writeoff` }));
      await db.transaction(async (tx) => { const prepared = await budget.prepareOwnerWriteOffManyInTransaction(tx, items); prepared.commit(); });
      expect(await db.get(accountPath)).toEqual({ ...held, reservedMicros: 0, spentMicros: 60, revision: 2 });
      expect(await db.get(filmPath)).toEqual({ ...held, reservedMicros: 0, spentMicros: 120, revision: 4 });
      await expect(db.transaction((tx) => budget.prepareOwnerWriteOffManyInTransaction(tx, items))).rejects.toThrow();
      expect(await db.get(accountPath)).toEqual({ ...held, reservedMicros: 0, spentMicros: 60, revision: 2 });
    });
    test("malformed production-only classifications cannot authorize settlement or write-off", async () => {
      const db = database(); const budget = new BudgetRepository(db, "account");
      const path = productionBudgetPath("account", "film"), accountPath = legacyAccountBudgetPath("account");
      const held = { limitMicros: 500, reservedMicros: 60, spentMicros: 0, breached: false, revision: 1 };
      const pending = { schema: 1, basis: "pending" } as const;
      await db.transaction(async (tx) => { tx.create(path, held); tx.create(accountPath, held); });
      const operation: ProviderOperation = { id: "bad", productionId: "film", parentActionId: "parent", logicalStepId: "bad", inputBindingDigest: "binding", provider: "provider", model: "model", credentialRevision: 1, requestDigest: "request", quoteDigest: "quote", maximumMicros: 60, state: "unknown", dispatchNonce: "nonce", providerJobId: null, acknowledgementDigest: null, resultDigest: null, costEvidenceDigest: null, actualMicros: null, accounting: pending };
      expect(() => validateReservationBudgetKind({ productionOnly: undefined } as unknown as Reservation)).toThrow("invalid reservation budget classification");
      for (const invalid of [false, null, 0, "true"]) {
        await db.transaction(async (tx) => { tx.set(reservationPath("account", "bad"), { actionId: "bad", productionId: "film", maximumMicros: 60, status: "reserved", actualMicros: null, settlementEvidence: null, accounting: pending, productionOnly: invalid }); });
        await expect(budget.account("bad", { basis: "provider_billed", micros: 40, evidenceDigest: "bill" })).rejects.toThrow("invalid reservation budget classification");
        await expect(db.transaction((tx) => budget.prepareOwnerWriteOffManyInTransaction(tx, [{ operation, evidenceDigest: "writeoff" }]))).rejects.toThrow("invalid reservation budget classification");
        expect(await db.get(path)).toEqual(held);
        expect(await db.get(accountPath)).toEqual(held);
      }
    });
    test("production cap and missing policy fail closed", async () => {
      const db = database(); const budget = new BudgetRepository(db, "account");
      const repo = new ProductionRepository(db, "account", { maxClockSkewMs: 0, reservePaid: budget.reservationAuthority(async () => 60) });
      await repo.create("film", null);
      const request = { productionId: "film", expectedRevision: 0, nextStatus: "active" as const, nextState: null, action: { id: "one", kind: "generate", paid: true, payload: null } };
      await expect(repo.enqueue(request)).rejects.toThrow("missing or invalid budget");
      await budget.createProductionBudget("film", 0);
      await expect(repo.enqueue(request)).rejects.toThrow("budget cap exceeded");
      expect((await budget.getProductionBudget("film"))?.reservedMicros).toBe(0);
      expect(await repo.getAction("one")).toBeNull();
    });
    test("uncertain liabilities survive cancellation and recreation; settlement is idempotent", async () => {
      const db = database(); let budget = new BudgetRepository(db, "account");
      const repo = new ProductionRepository(db, "account", { maxClockSkewMs: 0, reservePaid: budget.reservationAuthority(async () => 80) });
      await repo.create("film", null); await budget.createProductionBudget("film", 100);
      const request = { productionId: "film", expectedRevision: 0, nextStatus: "active" as const, nextState: null, action: { id: "one", kind: "generate", paid: true, payload: null } };
      await repo.enqueue(request); await repo.enqueue(request);
      await repo.cancel("film", 1);
      budget = new BudgetRepository(db, "account");
      expect((await budget.getProductionBudget("film"))?.reservedMicros).toBe(80);
      expect((await budget.getReservation("one"))?.status).toBe("reserved");
      await budget.account("one", { basis: "provider_billed", micros: 65, evidenceDigest: "provider:final:123" });
      await budget.account("one", { basis: "provider_billed", micros: 65, evidenceDigest: "provider:final:123" });
      await expect(budget.account("one", { basis: "provider_billed", micros: 64, evidenceDigest: "provider:final:123" })).rejects.toThrow("billed accounting conflict");
      expect(await budget.getProductionBudget("film")).toEqual({ limitMicros: 100, reservedMicros: 0, spentMicros: 65, breached: false, revision: 2 });
    });
    test("provider overage breaches the production budget and stops future admission", async () => {
      const db = database(); const budget = new BudgetRepository(db, "account");
      const repo = new ProductionRepository(db, "account", { maxClockSkewMs: 0, reservePaid: budget.reservationAuthority(async () => 20) });
      await repo.create("film", null); await budget.createProductionBudget("film", 1000);
      const request = { productionId: "film", expectedRevision: 0, nextStatus: "active" as const, nextState: null, action: { id: "one", kind: "generate", paid: true, payload: null } };
      await repo.enqueue(request);
      await budget.account("one", { basis: "provider_billed", micros: 21, evidenceDigest: "provider:final:overage" });
      expect(await db.get(legacyAccountBudgetPath("account"))).toBeNull();
      expect((await budget.getProductionBudget("film"))?.breached).toBe(true);
      await expect(repo.enqueue({ ...request, expectedRevision: 1, action: { ...request.action, id: "two" } })).rejects.toThrow("budget breached");
    });
    test("settings revision CAS serializes against reservations and settlements", async () => {
      const db = database(); const budget = new BudgetRepository(db, "account");
      const repo = new ProductionRepository(db, "account", { maxClockSkewMs: 0, reservePaid: budget.reservationAuthority(async () => 60) });
      await repo.create("film", null); await budget.createProductionBudget("film", 1000);
      const path = productionBudgetPath("account", "film");
      const updateLimit = (expected: number) => db.transaction(async (tx) => {
        const current = await tx.get<Budget>(path);
        if (!current || (current.revision ?? 0) !== expected) throw new Error("stale settings revision");
        tx.set(path, { ...current, limitMicros: 900, revision: expected + 1 });
      });
      const request = { productionId: "film", expectedRevision: 0, nextStatus: "active" as const, nextState: null, action: { id: "one", kind: "generate", paid: true, payload: null } };
      const [reserved, updated] = await Promise.allSettled([repo.enqueue(request), updateLimit(0)]);
      expect(reserved.status).toBe("fulfilled");
      const first = await budget.getProductionBudget("film");
      expect(first?.reservedMicros).toBe(60);
      expect(first?.revision).toBe(updated.status === "fulfilled" ? 2 : 1);
      await expect(updateLimit(0)).rejects.toThrow("stale settings revision");
      const priorRevision = first!.revision!;
      const [settled, concurrentUpdate] = await Promise.allSettled([budget.account("one", { basis: "provider_billed", micros: 61, evidenceDigest: "verified-overage" }), updateLimit(priorRevision)]);
      expect(settled.status).toBe("fulfilled");
      const after = await budget.getProductionBudget("film");
      expect(after?.revision).toBe(priorRevision + (concurrentUpdate.status === "fulfilled" ? 2 : 1));
      expect(after?.breached).toBe(true);
      expect((await budget.getProductionBudget("film"))?.revision).toBe(after?.revision);
      await budget.account("one", { basis: "provider_billed", micros: 61, evidenceDigest: "verified-overage" });
      expect((await budget.getProductionBudget("film"))?.revision).toBe(after?.revision);
      await expect(updateLimit(priorRevision)).rejects.toThrow("stale settings revision");
    });
    test("legacy revision starts at zero and revision overflow aborts admission", async () => {
      const db = database(); const budget = new BudgetRepository(db, "account");
      const repo = new ProductionRepository(db, "account", { maxClockSkewMs: 0, reservePaid: budget.reservationAuthority(async () => 10) });
      await repo.create("film", null); await budget.createProductionBudget("film", 100);
      const path = productionBudgetPath("account", "film");
      await db.transaction(async (tx) => { tx.set(path, { limitMicros: 100, reservedMicros: 0, spentMicros: 0, breached: false }); });
      const request = { productionId: "film", expectedRevision: 0, nextStatus: "active" as const, nextState: null, action: { id: "one", kind: "generate", paid: true, payload: null } };
      await repo.enqueue(request);
      expect((await budget.getProductionBudget("film"))?.revision).toBe(1);
      await db.transaction(async (tx) => {
        const current = await tx.get<Budget>(path);
        if (!current) throw new Error("missing budget");
        tx.set(path, { ...current, revision: Number.MAX_SAFE_INTEGER });
      });
      await expect(budget.account("one", { basis: "provider_billed", micros: 5, evidenceDigest: "verified" })).rejects.toThrow("overflow");
      expect((await budget.getProductionBudget("film"))?.reservedMicros).toBe(10);
      expect((await budget.getProductionBudget("film"))?.revision).toBe(Number.MAX_SAFE_INTEGER);
      expect((await budget.getReservation("one"))?.status).toBe("reserved");
    });
    test("provisional metered accounting releases reservation, leaves actualMicros null, and late bill applies delta", async () => {
      const db = database(); const budget = new BudgetRepository(db, "account");
      const repo = new ProductionRepository(db, "account", { maxClockSkewMs: 0, reservePaid: budget.reservationAuthority(async () => 50) });
      await repo.create("film", null); await budget.createProductionBudget("film", 200);
      const request = { productionId: "film", expectedRevision: 0, nextStatus: "active" as const, nextState: null, action: { id: "one", kind: "generate", paid: true, payload: null } };
      await repo.enqueue(request);

      // Initial provisional accounting (metered_list_price)
      const provisional = await budget.account("one", { basis: "metered_list_price", micros: 40, evidenceDigest: "sha256:usage-1" });
      expect(provisional.status).toBe("settled");
      expect(provisional.actualMicros).toBeNull();
      expect(provisional.settlementEvidence).toBe("sha256:usage-1");
      expect(provisional.accounting).toEqual({ schema: 1, basis: "metered_list_price", provisionalMicros: 40 });

      const acctBudget = await budget.getProductionBudget("film");
      expect(acctBudget?.spentMicros).toBe(40);
      expect(acctBudget?.reservedMicros).toBe(0);
      expect(acctBudget?.breached).toBe(false);
      expect(acctBudget?.revision).toBe(2);

      // Idempotent replay of identical metered observation
      const replayed = await budget.account("one", { basis: "metered_list_price", micros: 40, evidenceDigest: "sha256:usage-1" });
      expect(replayed).toEqual(provisional);
      expect((await budget.getProductionBudget("film"))?.revision).toBe(2);

      // Conflicting metered observation
      await expect(budget.account("one", { basis: "metered_list_price", micros: 45, evidenceDigest: "sha256:usage-1" })).rejects.toThrow("metered accounting conflict");

      // Late bill replaces debit with delta (B - M = 48 - 40 = 8)
      const billed = await budget.account("one", { basis: "provider_billed", micros: 48, evidenceDigest: "sha256:bill-1" });
      expect(billed.status).toBe("settled");
      expect(billed.actualMicros).toBe(48);
      expect(billed.settlementEvidence).toBe("sha256:bill-1");
      expect(billed.accounting).toEqual({
        schema: 1,
        basis: "provider_billed",
        priorMetered: { micros: 40, evidenceDigest: "sha256:usage-1" },
      });

      const billedAcct = await budget.getProductionBudget("film");
      expect(billedAcct?.spentMicros).toBe(48);
      expect(billedAcct?.reservedMicros).toBe(0);
      expect(billedAcct?.revision).toBe(3);

      // Idempotent replay of billed
      const replayedBilled = await budget.account("one", { basis: "provider_billed", micros: 48, evidenceDigest: "sha256:bill-1" });
      expect(replayedBilled).toEqual(billed);
      expect((await budget.getProductionBudget("film"))?.revision).toBe(3);

      // Metered observation matching priorMetered is a no-op
      const priorMeteredReplay = await budget.account("one", { basis: "metered_list_price", micros: 40, evidenceDigest: "sha256:usage-1" });
      expect(priorMeteredReplay).toEqual(billed);
      expect((await budget.getProductionBudget("film"))?.revision).toBe(3);

      // Conflicting bill rejected
      await expect(budget.account("one", { basis: "provider_billed", micros: 49, evidenceDigest: "sha256:bill-2" })).rejects.toThrow("billed accounting conflict");
    });
    test("downward late bill restores capacity but preserves sticky breach", async () => {
      const db = database(); const budget = new BudgetRepository(db, "account");
      const repo = new ProductionRepository(db, "account", { maxClockSkewMs: 0, reservePaid: budget.reservationAuthority(async () => 50) });
      await repo.create("film", null); await budget.createProductionBudget("film", 100);
      const request = { productionId: "film", expectedRevision: 0, nextStatus: "active" as const, nextState: null, action: { id: "one", kind: "generate", paid: true, payload: null } };
      await repo.enqueue(request);

      // Provisional causes breach because 60 > 50 (reservation ceiling)
      await budget.account("one", { basis: "metered_list_price", micros: 60, evidenceDigest: "sha256:usage-over" });
      expect((await budget.getProductionBudget("film"))?.breached).toBe(true);
      expect((await budget.getProductionBudget("film"))?.spentMicros).toBe(60);

      // Late bill adjusts downward to 30 (30 <= 50, within limit)
      const billed = await budget.account("one", { basis: "provider_billed", micros: 30, evidenceDigest: "sha256:bill-down" });
      expect(billed.actualMicros).toBe(30);
      const acct = await budget.getProductionBudget("film");
      expect(acct?.spentMicros).toBe(30);
      // Sticky breach remains true!
      expect(acct?.breached).toBe(true);
    });
    test("mutation targeting legacy unclassified record throws accounting_legacy_unclassified", async () => {
      const db = database(); const budget = new BudgetRepository(db, "account");
      const path = reservationPath("account", "legacy-res");
      const repo = new ProductionRepository(db, "account", { maxClockSkewMs: 0 });
      await repo.create("film", null);
      await budget.createProductionBudget("film", 100);
      await db.transaction(async (tx) => {
        tx.create(path, {
          actionId: "legacy-res",
          productionId: "film",
          maximumMicros: 50,
          status: "reserved",
          actualMicros: null,
          settlementEvidence: null,
          // accounting undefined (legacy)
        });
      });
      await expect(budget.account("legacy-res", { basis: "metered_list_price", micros: 40, evidenceDigest: "sha256:usage" })).rejects.toThrow("accounting_legacy_unclassified");
    });
    test("accountInTransaction validates operation/reservation identity and basis mirror", async () => {
      const db = database(); const budget = new BudgetRepository(db, "account");
      const repo = new ProductionRepository(db, "account", { maxClockSkewMs: 0, reservePaid: budget.reservationAuthority(async () => 50) });
      await repo.create("film", null); await budget.createProductionBudget("film", 100);
      const request = { productionId: "film", expectedRevision: 0, nextStatus: "active" as const, nextState: null, action: { id: "one", kind: "generate", paid: true, payload: null } };
      await repo.enqueue(request);

      // Mismatched operation id
      await expect(
        db.transaction((tx) =>
          budget.accountInTransaction(
            tx,
            "one",
            { basis: "metered_list_price", micros: 30, evidenceDigest: "ev" },
            { id: "wrong-id", productionId: "film", maximumMicros: 50, state: "reserved", actualMicros: null, costEvidenceDigest: null, accounting: { schema: 1, basis: "pending" } },
          ),
        ),
      ).rejects.toThrow("reservation does not match operation identity");

      // Mismatched accounting basis between operation and reservation
      await expect(
        db.transaction((tx) =>
          budget.accountInTransaction(
            tx,
            "one",
            { basis: "metered_list_price", micros: 30, evidenceDigest: "ev" },
            { id: "one", productionId: "film", maximumMicros: 50, state: "settled", actualMicros: 40, costEvidenceDigest: "ev", accounting: { schema: 1, basis: "provider_billed", priorMetered: null } },
          ),
        ),
      ).rejects.toThrow();
    });
    test("late bill in budget repository requires spentMicros to cover provisional M", async () => {
      const db = database(); const budget = new BudgetRepository(db, "account");
      const repo = new ProductionRepository(db, "account", { maxClockSkewMs: 0, reservePaid: budget.reservationAuthority(async () => 100) });
      await repo.create("film", null); await budget.createProductionBudget("film", 200);
      const request = { productionId: "film", expectedRevision: 0, nextStatus: "active" as const, nextState: null, action: { id: "one", kind: "generate", paid: true, payload: null } };
      await repo.enqueue(request);

      // Provisional debit of 80
      await budget.account("one", { basis: "metered_list_price", micros: 80, evidenceDigest: "ev-1" });

      // Tamper with the production budget so spentMicros is artificially lowered below 80.
      await db.transaction(async (tx) => {
        const acct = await tx.get<Budget>(productionBudgetPath("account", "film"));
        tx.set(productionBudgetPath("account", "film"), { ...acct!, spentMicros: 40 });
      });

      // Late bill arrives (70 micros): delta is -10. Even though 40 covers 10, it does NOT cover 80!
      await expect(
        budget.account("one", { basis: "provider_billed", micros: 70, evidenceDigest: "ev-bill" }),
      ).rejects.toThrow("budget used does not cover provisional debit");
    });
  });
}
cases("budget memory adapter", () => new MemoryStateDatabase());
if (process.env.FIRESTORE_EMULATOR_HOST && process.env.BACKLOT_TEST_FIRESTORE_EMULATOR === "1") {
  cases("budget Firestore emulator", () => new FirestoreStateDatabase(new Firestore({ projectId: `backlot-${crypto.randomUUID().slice(0, 8)}` })));
}
