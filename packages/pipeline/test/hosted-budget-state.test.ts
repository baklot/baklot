import { describe, expect, test } from "bun:test";
import { Firestore } from "@google-cloud/firestore";
import { accountBudgetPath, BudgetRepository } from "../src/hosted/budget-state.ts";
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
      await budget.settle("one", 65, "provider:final:123");
      await budget.settle("one", 65, "provider:final:123");
      await expect(budget.settle("one", 64, "provider:final:123")).rejects.toThrow("settlement conflict");
      expect(await budget.getAccountBudget()).toEqual({ limitMicros: 100, reservedMicros: 0, spentMicros: 65, breached: false, revision: 2 });
    });
    test("provider overage marks both budgets breached and stops future admission", async () => {
      const db = database(); const budget = new BudgetRepository(db, "account");
      const repo = new ProductionRepository(db, "account", { maxClockSkewMs: 0, reservePaid: budget.reservationAuthority(async () => 20) });
      await budget.createAccountBudget(1000); await repo.create("film", null); await budget.createProductionBudget("film", 1000);
      const request = { productionId: "film", expectedRevision: 0, nextStatus: "active" as const, nextState: null, action: { id: "one", kind: "generate", paid: true, payload: null } };
      await repo.enqueue(request);
      await budget.settle("one", 21, "provider:final:overage");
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
      const [settled, concurrentUpdate] = await Promise.allSettled([budget.settle("one", 61, "verified-overage"), updateLimit(priorRevision)]);
      expect(settled.status).toBe("fulfilled");
      const after = await budget.getAccountBudget();
      expect(after?.revision).toBe(priorRevision + (concurrentUpdate.status === "fulfilled" ? 2 : 1));
      expect(after?.breached).toBe(true);
      expect((await budget.getProductionBudget("film"))?.revision).toBe(2);
      await budget.settle("one", 61, "verified-overage");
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
      await expect(budget.settle("one", 5, "verified")).rejects.toThrow("overflow");
      expect((await budget.getAccountBudget())?.reservedMicros).toBe(10);
      expect((await budget.getProductionBudget("film"))?.revision).toBe(1);
      expect((await budget.getReservation("one"))?.status).toBe("reserved");
    });
  });
}
cases("budget memory adapter", () => new MemoryStateDatabase());
if (process.env.FIRESTORE_EMULATOR_HOST && process.env.BACKLOT_TEST_FIRESTORE_EMULATOR === "1") {
  cases("budget Firestore emulator", () => new FirestoreStateDatabase(new Firestore({ projectId: `backlot-${crypto.randomUUID().slice(0, 8)}` })));
}
