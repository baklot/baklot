import { describe, expect, test } from "bun:test";
import { Firestore } from "@google-cloud/firestore";
import { accountBudgetPath, BudgetRepository, reservationPath } from "../src/hosted/budget-state.ts";
import type { Budget } from "../src/hosted/budget-state.ts";
import { FirestoreStateDatabase } from "../src/hosted/firestore-state.ts";
import { MemoryStateDatabase } from "../src/hosted/memory-state.ts";
import { ProductionRepository } from "../src/hosted/production-state.ts";
import type { StateDatabase } from "../src/hosted/production-state.ts";

function cases(name: string, database: () => StateDatabase): void {
  describe(name, () => {
    test("concurrent productions cannot reserve beyond account cap", async () => {
      const db = database();
      const budget = new BudgetRepository(db, "account");
      const repo = new ProductionRepository(db, "account", { maxClockSkewMs: 0, reservePaid: budget.reservationAuthority(async () => 60) });
      await budget.createAccountBudget(100);
      await repo.create("one", null); await repo.create("two", null);
      await budget.createProductionBudget("one", 100); await budget.createProductionBudget("two", 100);
      const request = (id: string) => ({ productionId: id, expectedRevision: 0, nextStatus: "active" as const, nextState: null, action: { id, kind: "generate", paid: true, payload: null } });
      const outcomes = await Promise.allSettled([repo.enqueue(request("one")), repo.enqueue(request("two"))]);
      expect(outcomes.filter((x) => x.status === "fulfilled")).toHaveLength(1);
      expect((await budget.getAccountBudget())?.reservedMicros).toBe(60);
      const winner = outcomes[0]?.status === "fulfilled" ? "one" : "two";
      const loser = winner === "one" ? "two" : "one";
      expect((await budget.getReservation(winner))?.status).toBe("reserved");
      expect(await budget.getReservation(loser)).toBeNull();
      expect((await repo.getProduction(loser))?.revision).toBe(0);
    });
    test("production cap and missing policy fail closed", async () => {
      const db = database(); const budget = new BudgetRepository(db, "account");
      const repo = new ProductionRepository(db, "account", { maxClockSkewMs: 0, reservePaid: budget.reservationAuthority(async () => 60) });
      await budget.createAccountBudget(1000); await repo.create("film", null);
      const request = { productionId: "film", expectedRevision: 0, nextStatus: "active" as const, nextState: null, action: { id: "one", kind: "generate", paid: true, payload: null } };
      await expect(repo.enqueue(request)).rejects.toThrow("budget");
      await budget.createProductionBudget("film", 50);
      await expect(repo.enqueue(request)).rejects.toThrow("cap exceeded");
      expect((await budget.getAccountBudget())?.reservedMicros).toBe(0);
      expect(await repo.getAction("one")).toBeNull();
    });
    test("uncertain liabilities survive cancellation and recreation; settlement is idempotent", async () => {
      const db = database(); let budget = new BudgetRepository(db, "account");
      const repo = new ProductionRepository(db, "account", { maxClockSkewMs: 0, reservePaid: budget.reservationAuthority(async () => 80) });
      await budget.createAccountBudget(100); await repo.create("film", null); await budget.createProductionBudget("film", 100);
      const request = { productionId: "film", expectedRevision: 0, nextStatus: "active" as const, nextState: null, action: { id: "one", kind: "generate", paid: true, payload: null } };
      await repo.enqueue(request); await repo.enqueue(request);
      await repo.cancel("film", 1);
      budget = new BudgetRepository(db, "account");
      expect((await budget.getAccountBudget())?.reservedMicros).toBe(80);
      expect((await budget.getReservation("one"))?.status).toBe("reserved");
      await budget.account("one", { basis: "provider_billed", micros: 65, evidenceDigest: "provider:final:123" });
      await budget.account("one", { basis: "provider_billed", micros: 65, evidenceDigest: "provider:final:123" });
      await expect(budget.account("one", { basis: "provider_billed", micros: 64, evidenceDigest: "provider:final:123" })).rejects.toThrow("billed accounting conflict");
      expect(await budget.getAccountBudget()).toEqual({ limitMicros: 100, reservedMicros: 0, spentMicros: 65, breached: false, revision: 2 });
    });
    test("provider overage marks both budgets breached and stops future admission", async () => {
      const db = database(); const budget = new BudgetRepository(db, "account");
      const repo = new ProductionRepository(db, "account", { maxClockSkewMs: 0, reservePaid: budget.reservationAuthority(async () => 20) });
      await budget.createAccountBudget(1000); await repo.create("film", null); await budget.createProductionBudget("film", 1000);
      const request = { productionId: "film", expectedRevision: 0, nextStatus: "active" as const, nextState: null, action: { id: "one", kind: "generate", paid: true, payload: null } };
      await repo.enqueue(request);
      await budget.account("one", { basis: "provider_billed", micros: 21, evidenceDigest: "provider:final:overage" });
      expect((await budget.getAccountBudget())?.breached).toBe(true);
      expect((await budget.getProductionBudget("film"))?.breached).toBe(true);
      await expect(repo.enqueue({ ...request, expectedRevision: 1, action: { ...request.action, id: "two" } })).rejects.toThrow("budget breached");
    });
    test("settings revision CAS serializes against reservations and settlements", async () => {
      const db = database(); const budget = new BudgetRepository(db, "account");
      const repo = new ProductionRepository(db, "account", { maxClockSkewMs: 0, reservePaid: budget.reservationAuthority(async () => 60) });
      await budget.createAccountBudget(1000); await repo.create("film", null); await budget.createProductionBudget("film", 1000);
      const path = accountBudgetPath("account");
      const updateLimit = (expected: number) => db.transaction(async (tx) => {
        const current = await tx.get<Budget>(path);
        if (!current || (current.revision ?? 0) !== expected) throw new Error("stale settings revision");
        tx.set(path, { ...current, limitMicros: 900, revision: expected + 1 });
      });
      const request = { productionId: "film", expectedRevision: 0, nextStatus: "active" as const, nextState: null, action: { id: "one", kind: "generate", paid: true, payload: null } };
      const [reserved, updated] = await Promise.allSettled([repo.enqueue(request), updateLimit(0)]);
      expect(reserved.status).toBe("fulfilled");
      const first = await budget.getAccountBudget();
      expect(first?.reservedMicros).toBe(60);
      expect(first?.revision).toBe(updated.status === "fulfilled" ? 2 : 1);
      await expect(updateLimit(0)).rejects.toThrow("stale settings revision");
      const priorRevision = first!.revision!;
      const [settled, concurrentUpdate] = await Promise.allSettled([budget.account("one", { basis: "provider_billed", micros: 61, evidenceDigest: "verified-overage" }), updateLimit(priorRevision)]);
      expect(settled.status).toBe("fulfilled");
      const after = await budget.getAccountBudget();
      expect(after?.revision).toBe(priorRevision + (concurrentUpdate.status === "fulfilled" ? 2 : 1));
      expect(after?.breached).toBe(true);
      expect((await budget.getProductionBudget("film"))?.revision).toBe(2);
      await budget.account("one", { basis: "provider_billed", micros: 61, evidenceDigest: "verified-overage" });
      expect((await budget.getAccountBudget())?.revision).toBe(after?.revision);
      await expect(updateLimit(priorRevision)).rejects.toThrow("stale settings revision");
    });
    test("legacy revision starts at zero and revision overflow aborts admission", async () => {
      const db = database(); const budget = new BudgetRepository(db, "account");
      const repo = new ProductionRepository(db, "account", { maxClockSkewMs: 0, reservePaid: budget.reservationAuthority(async () => 10) });
      await budget.createAccountBudget(100); await repo.create("film", null); await budget.createProductionBudget("film", 100);
      const path = accountBudgetPath("account");
      await db.transaction(async (tx) => { tx.set(path, { limitMicros: 100, reservedMicros: 0, spentMicros: 0, breached: false }); });
      const request = { productionId: "film", expectedRevision: 0, nextStatus: "active" as const, nextState: null, action: { id: "one", kind: "generate", paid: true, payload: null } };
      await repo.enqueue(request);
      expect((await budget.getAccountBudget())?.revision).toBe(1);
      await db.transaction(async (tx) => {
        const current = await tx.get<Budget>(path);
        if (!current) throw new Error("missing budget");
        tx.set(path, { ...current, revision: Number.MAX_SAFE_INTEGER });
      });
      await expect(budget.account("one", { basis: "provider_billed", micros: 5, evidenceDigest: "verified" })).rejects.toThrow("overflow");
      expect((await budget.getAccountBudget())?.reservedMicros).toBe(10);
      expect((await budget.getProductionBudget("film"))?.revision).toBe(1);
      expect((await budget.getReservation("one"))?.status).toBe("reserved");
    });
    test("provisional metered accounting releases reservation, leaves actualMicros null, and late bill applies delta", async () => {
      const db = database(); const budget = new BudgetRepository(db, "account");
      const repo = new ProductionRepository(db, "account", { maxClockSkewMs: 0, reservePaid: budget.reservationAuthority(async () => 50) });
      await budget.createAccountBudget(200); await repo.create("film", null); await budget.createProductionBudget("film", 200);
      const request = { productionId: "film", expectedRevision: 0, nextStatus: "active" as const, nextState: null, action: { id: "one", kind: "generate", paid: true, payload: null } };
      await repo.enqueue(request);

      // Initial provisional accounting (metered_list_price)
      const provisional = await budget.account("one", { basis: "metered_list_price", micros: 40, evidenceDigest: "sha256:usage-1" });
      expect(provisional.status).toBe("settled");
      expect(provisional.actualMicros).toBeNull();
      expect(provisional.settlementEvidence).toBe("sha256:usage-1");
      expect(provisional.accounting).toEqual({ schema: 1, basis: "metered_list_price", provisionalMicros: 40 });

      const acctBudget = await budget.getAccountBudget();
      expect(acctBudget?.spentMicros).toBe(40);
      expect(acctBudget?.reservedMicros).toBe(0);
      expect(acctBudget?.breached).toBe(false);
      expect(acctBudget?.revision).toBe(2);

      // Idempotent replay of identical metered observation
      const replayed = await budget.account("one", { basis: "metered_list_price", micros: 40, evidenceDigest: "sha256:usage-1" });
      expect(replayed).toEqual(provisional);
      expect((await budget.getAccountBudget())?.revision).toBe(2);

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

      const billedAcct = await budget.getAccountBudget();
      expect(billedAcct?.spentMicros).toBe(48);
      expect(billedAcct?.reservedMicros).toBe(0);
      expect(billedAcct?.revision).toBe(3);

      // Idempotent replay of billed
      const replayedBilled = await budget.account("one", { basis: "provider_billed", micros: 48, evidenceDigest: "sha256:bill-1" });
      expect(replayedBilled).toEqual(billed);
      expect((await budget.getAccountBudget())?.revision).toBe(3);

      // Metered observation matching priorMetered is a no-op
      const priorMeteredReplay = await budget.account("one", { basis: "metered_list_price", micros: 40, evidenceDigest: "sha256:usage-1" });
      expect(priorMeteredReplay).toEqual(billed);
      expect((await budget.getAccountBudget())?.revision).toBe(3);

      // Conflicting bill rejected
      await expect(budget.account("one", { basis: "provider_billed", micros: 49, evidenceDigest: "sha256:bill-2" })).rejects.toThrow("billed accounting conflict");
    });
    test("downward late bill restores capacity but preserves sticky breach", async () => {
      const db = database(); const budget = new BudgetRepository(db, "account");
      const repo = new ProductionRepository(db, "account", { maxClockSkewMs: 0, reservePaid: budget.reservationAuthority(async () => 50) });
      await budget.createAccountBudget(100); await repo.create("film", null); await budget.createProductionBudget("film", 100);
      const request = { productionId: "film", expectedRevision: 0, nextStatus: "active" as const, nextState: null, action: { id: "one", kind: "generate", paid: true, payload: null } };
      await repo.enqueue(request);

      // Provisional causes breach because 60 > 50 (reservation ceiling)
      await budget.account("one", { basis: "metered_list_price", micros: 60, evidenceDigest: "sha256:usage-over" });
      expect((await budget.getAccountBudget())?.breached).toBe(true);
      expect((await budget.getAccountBudget())?.spentMicros).toBe(60);

      // Late bill adjusts downward to 30 (30 <= 50, within limit)
      const billed = await budget.account("one", { basis: "provider_billed", micros: 30, evidenceDigest: "sha256:bill-down" });
      expect(billed.actualMicros).toBe(30);
      const acct = await budget.getAccountBudget();
      expect(acct?.spentMicros).toBe(30);
      // Sticky breach remains true!
      expect(acct?.breached).toBe(true);
    });
    test("mutation targeting legacy unclassified record throws accounting_legacy_unclassified", async () => {
      const db = database(); const budget = new BudgetRepository(db, "account");
      const path = reservationPath("account", "legacy-res");
      await budget.createAccountBudget(100);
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
      await budget.createAccountBudget(100); await repo.create("film", null); await budget.createProductionBudget("film", 100);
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
      await budget.createAccountBudget(200); await repo.create("film", null); await budget.createProductionBudget("film", 200);
      const request = { productionId: "film", expectedRevision: 0, nextStatus: "active" as const, nextState: null, action: { id: "one", kind: "generate", paid: true, payload: null } };
      await repo.enqueue(request);

      // Provisional debit of 80
      await budget.account("one", { basis: "metered_list_price", micros: 80, evidenceDigest: "ev-1" });

      // Tamper with account budget so spentMicros is artificially lowered below 80
      await db.transaction(async (tx) => {
        const acct = await tx.get<Budget>(accountBudgetPath("account"));
        tx.set(accountBudgetPath("account"), { ...acct!, spentMicros: 40 });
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
