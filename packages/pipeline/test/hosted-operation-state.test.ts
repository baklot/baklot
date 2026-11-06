import { describe, expect, test } from "bun:test";
import { Firestore } from "@google-cloud/firestore";
import { BudgetRepository } from "../src/hosted/budget-state.ts";
import { FirestoreStateDatabase } from "../src/hosted/firestore-state.ts";
import { MemoryStateDatabase } from "../src/hosted/memory-state.ts";
import { OperationRepository, operationInputDigest } from "../src/hosted/operation-state.ts";
import type { OperationAuthority } from "../src/hosted/operation-state.ts";
import { ProductionRepository } from "../src/hosted/production-state.ts";
import type { StateDatabase } from "../src/hosted/production-state.ts";

function cases(name: string, database: () => StateDatabase): void {
 describe(name, () => {
  async function setup(accountLimit = 100, productionLimit = 100) {
   const db = database(); const budget = new BudgetRepository(db, "account");
   let now = 1000; let dispatchAllowed = true; let actual = 40; let quotes = 0;
   let reviewBinding = operationInputDigest(["start", "end"]);
   const authority: OperationAuthority = {
    quote: async (_tx, context) => {
     if (context.action.kind === "model_review" && context.inputBindingDigest !== reviewBinding) throw new Error("review binding stale");
     quotes++; return { provider: "provider", model: "model", credentialRevision: 1, requestDigest: "request", quoteDigest: "tariff", maximumMicros: 60 };
    },
    dispatch: async (_tx, context) => {
     if (!dispatchAllowed) throw new Error("authority revoked");
     if (context.action.kind === "model_review" && context.operation.inputBindingDigest !== reviewBinding) throw new Error("review binding stale");
    },
    cost: async (_tx, _operation, evidence, kind) => { if (evidence !== "verified") throw new Error("untrusted evidence"); return kind === "not_submitted" ? 0 : actual; },
   };
   const productions = new ProductionRepository(db, "account", { maxClockSkewMs: 0, clock: () => now });
   const operations = new OperationRepository(db, "account", { maxClockSkewMs: 0, clock: () => now, authority });
   await budget.createAccountBudget(accountLimit);
   async function create(id: string, kind = "generate", status: "active" | "awaiting_review" = "active") {
    await productions.create(id, null); await budget.createProductionBudget(id, productionLimit);
    await productions.enqueue({ productionId: id, expectedRevision: 0, nextStatus: status, nextState: null, action: { id: `action-${id}`, kind, paid: false, payload: null } });
    const lease = await productions.claim(id, `action-${id}`, 1, "worker", `claim-${id}`, 1000);
    if (!lease) throw new Error("claim failed");
    return { productionId: id, expectedRevision: 1, lease, logicalStepId: "shot/1/attempt/1", inputBindingDigest: operationInputDigest(["start", "end"]) };
   }
   return { db, budget, productions, operations, create, setNow: (n: number) => { now = n; }, revoke: () => { dispatchAllowed = false; }, setReviewBinding: (value: string) => { reviewBinding = value; }, setActual: (n: number) => { actual = n; }, quotes: () => quotes };
  }
  test("awaiting review permits only bound model-review operations", async () => {
   const s = await setup(1000, 1000);
   const generation = await s.create("generation", "generate", "awaiting_review");
   const humanReview = await s.create("human", "review", "awaiting_review");
   const wrongStage = await s.create("wrong-stage", "model_review", "active");
   await expect(s.operations.beginOperation(generation)).rejects.toThrow("status conflict");
   await expect(s.operations.beginOperation(humanReview)).rejects.toThrow("status conflict");
   await expect(s.operations.beginOperation(wrongStage)).rejects.toThrow("status conflict");
   const review = await s.create("review", "model_review", "awaiting_review");
   await expect(s.operations.beginOperation({ ...review, inputBindingDigest: "wrong" })).rejects.toThrow("review binding stale");
   const admitted = await s.operations.beginOperation(review);
   expect(admitted.disposition).toBe("send");
   const review2 = await s.create("review2", "model_review", "awaiting_review");
   const admitted2 = await s.operations.beginOperation(review2);
   const permit = await s.operations.authorizeDispatch({ ...review2, operationId: admitted2.operation.id });
   await s.operations.recordAcknowledgement(permit, "review-job", "ack");
   expect((await s.operations.beginOperation(review2)).disposition).toBe("poll");
   s.setReviewBinding("changed");
   await expect(s.operations.beginOperation(review)).rejects.toThrow("review binding stale");
   await expect(s.operations.authorizeDispatch({ ...review, operationId: admitted.operation.id })).rejects.toThrow("review binding stale");
   await expect(s.operations.beginOperation(review2)).rejects.toThrow("review binding stale");
   expect((await s.budget.getAccountBudget())?.reservedMicros).toBe(120);
  });
  test("concurrent admissions serialize account and production caps", async () => {
   const s = await setup(); const a = await s.create("one"), b = await s.create("two");
   const result = await Promise.allSettled([s.operations.beginOperation(a), s.operations.beginOperation(b)]);
   expect(result.filter((r) => r.status === "fulfilled")).toHaveLength(1);
   expect((await s.budget.getAccountBudget())?.reservedMicros).toBe(60);
   const t = await setup(1000, 100); const c = await t.create("film");
   const pair = await Promise.allSettled([t.operations.beginOperation(c), t.operations.beginOperation({ ...c, logicalStepId: "shot/2" })]);
   expect(pair.filter((r) => r.status === "fulfilled")).toHaveLength(1);
   expect((await t.budget.getProductionBudget("film"))?.reservedMicros).toBe(60);
  });
  test("repeated step freezes routing and reserves once; ordered inputs matter", async () => {
   const s = await setup(); const request = await s.create("film");
   const [a, b] = await Promise.all([s.operations.beginOperation(request), s.operations.beginOperation(request)]);
   expect(a.operation.id).toBe(b.operation.id); expect(s.quotes()).toBeGreaterThanOrEqual(1);
   expect((await s.budget.getAccountBudget())?.reservedMicros).toBe(60);
   expect(operationInputDigest(["start", "end"])).not.toBe(operationInputDigest(["end", "start"]));
   await expect(s.operations.beginOperation({ ...request, inputBindingDigest: operationInputDigest(["end", "start"]) })).rejects.toThrow("binding conflict");
   const before = s.quotes(); await s.operations.beginOperation(request); expect(s.quotes()).toBe(before);
  });
  test("dispatch is single-use, lease fenced and rechecks authority", async () => {
   const s = await setup(1000, 1000); const request = await s.create("film");
   const first = await s.operations.beginOperation(request);
   s.revoke(); await expect(s.operations.authorizeDispatch({ ...request, operationId: first.operation.id })).rejects.toThrow("revoked");
   expect((await s.operations.getOperation(first.operation.id))?.state).toBe("reserved");
   const t = await setup(); const r = await t.create("film"); const op = await t.operations.beginOperation(r);
   await expect(t.operations.authorizeDispatch({ ...r, operationId: op.operation.id, lease: { ...r.lease, epoch: r.lease.epoch + 1 } })).rejects.toThrow("lease");
   const permits = await Promise.allSettled([t.operations.authorizeDispatch({ ...r, operationId: op.operation.id }), t.operations.authorizeDispatch({ ...r, operationId: op.operation.id })]);
   expect(permits.filter((p) => p.status === "fulfilled")).toHaveLength(1);
   expect((await t.operations.beginOperation(r)).disposition).toBe("held");
  });
  test("acknowledgement resumes polling, and lost response remains held", async () => {
   const s = await setup(1000, 1000); const request = await s.create("film");
   const op = await s.operations.beginOperation(request); const permit = await s.operations.authorizeDispatch({ ...request, operationId: op.operation.id });
   await s.operations.markUnknown(permit); expect((await s.operations.beginOperation(request)).disposition).toBe("held");
   expect((await s.budget.getAccountBudget())?.reservedMicros).toBe(60);
   await expect(s.operations.recordAcknowledgement({ ...permit, nonce: "wrong" }, "job", "ack")).rejects.toThrow("nonce");
   await s.operations.recordAcknowledgement(permit, "job", "ack"); await s.operations.recordAcknowledgement(permit, "job", "ack");
   const resumed = await s.operations.beginOperation(request); expect(resumed.disposition).toBe("poll"); expect(resumed.operation.providerJobId).toBe("job");
   await expect(s.operations.recordAcknowledgement(permit, "another", "ack")).rejects.toThrow("conflict");
  });
  test("unknown cost retains reservation, settlement is atomic and idempotent", async () => {
   const s = await setup(); const request = await s.create("film"); const op = await s.operations.beginOperation(request);
   const permit = await s.operations.authorizeDispatch({ ...request, operationId: op.operation.id });
   await s.operations.recordResultPendingCost(permit, "cas-result");
   expect((await s.operations.beginOperation(request)).disposition).toBe("held");
   await expect(s.operations.recordResultAndSettle(permit, "cas-result", "untrusted")).rejects.toThrow("untrusted");
   expect((await s.budget.getAccountBudget())?.reservedMicros).toBe(60);
   await s.operations.recordResultAndSettle(permit, "cas-result", "verified");
   await s.operations.recordResultAndSettle(permit, "cas-result", "verified");
   await expect(s.operations.recordResultAndSettle(permit, "different", "verified")).rejects.toThrow("conflict");
   expect(await s.budget.getAccountBudget()).toEqual({ limitMicros: 100, reservedMicros: 0, spentMicros: 40, breached: false, revision: 2 });
   expect((await s.operations.beginOperation(request)).disposition).toBe("reuse");
  });
  test("cancellation blocks dispatch but late observations can settle without advancing production", async () => {
   const s = await setup(1000, 1000); const request = await s.create("film");
   const first = await s.operations.beginOperation(request); const pending = await s.operations.beginOperation({ ...request, logicalStepId: "other" });
   const permit = await s.operations.authorizeDispatch({ ...request, operationId: first.operation.id });
   await s.productions.cancel("film", 1);
   await expect(s.operations.authorizeDispatch({ ...request, operationId: pending.operation.id })).rejects.toThrow("production");
   await s.operations.recordAcknowledgement(permit, "job", "ack"); await s.operations.recordResultAndSettle(permit, "result", "verified");
   expect((await s.productions.getProduction("film"))?.status).toBe("cancelled");
   expect((await s.productions.getProduction("film"))?.revision).toBe(2);
   expect((await s.budget.getAccountBudget())?.reservedMicros).toBe(60);
  });
  test("cancelling an undispatched reservation releases it without racing a permit", async () => {
   const s = await setup(); const request = await s.create("film");
   const op = await s.operations.beginOperation(request);
   await s.operations.cancelReservedOperation(op.operation.id); await s.operations.cancelReservedOperation(op.operation.id);
   expect((await s.budget.getAccountBudget())?.reservedMicros).toBe(0);
   await expect(s.operations.authorizeDispatch({ ...request, operationId: op.operation.id })).rejects.toThrow("not dispatchable");
  });
  test("evidence-backed non-submission releases exactly once; overage breaches both caps", async () => {
   const s = await setup(1000, 1000); const request = await s.create("film");
   const op = await s.operations.beginOperation(request); const permit = await s.operations.authorizeDispatch({ ...request, operationId: op.operation.id });
   await s.operations.markUnknown(permit);
   await expect(s.operations.reconcileOperation(permit, "untrusted")).rejects.toThrow("untrusted");
   await s.operations.reconcileOperation(permit, "verified"); await s.operations.reconcileOperation(permit, "verified");
   expect((await s.budget.getAccountBudget())?.reservedMicros).toBe(0);
   expect((await s.operations.beginOperation(request)).disposition).toBe("held");
   const other = await s.operations.beginOperation({ ...request, logicalStepId: "second" });
   const permit2 = await s.operations.authorizeDispatch({ ...request, operationId: other.operation.id });
   s.setActual(61); await s.operations.recordResultAndSettle(permit2, "result", "verified");
   expect((await s.budget.getAccountBudget())?.breached).toBe(true); expect((await s.budget.getProductionBudget("film"))?.breached).toBe(true);
   await expect(s.operations.beginOperation({ ...request, logicalStepId: "third" })).rejects.toThrow("budget breached");
  });
 });
}
cases("operation memory adapter", () => new MemoryStateDatabase());
if (process.env.FIRESTORE_EMULATOR_HOST && process.env.BACKLOT_TEST_FIRESTORE_EMULATOR === "1") {
 cases("operation Firestore emulator", () => new FirestoreStateDatabase(new Firestore({ projectId: `backlot-${crypto.randomUUID().slice(0, 8)}` })));
}
