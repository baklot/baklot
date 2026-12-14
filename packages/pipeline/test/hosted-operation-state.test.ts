import { describe, expect, test } from "bun:test";
import { Firestore } from "@google-cloud/firestore";
import { BudgetRepository, reservationPath } from "../src/hosted/budget-state.ts";
import { FirestoreStateDatabase } from "../src/hosted/firestore-state.ts";
import { MemoryStateDatabase } from "../src/hosted/memory-state.ts";
import { emptyActionOperationIndex, hostedActionOperationIndexPath, OperationRepository, operationInputDigest, operationTransportDigest, prepareActionOperationMembership, readActionOperationIndexInTransaction, verifyPreparedActionOperationMembershipInTransaction } from "../src/hosted/operation-state.ts";
import type { OperationAuthority, VerifiedAccountingObservation } from "../src/hosted/operation-state.ts";
import { ProductionRepository } from "../src/hosted/production-state.ts";
import type { StateDatabase } from "../src/hosted/production-state.ts";
import { STUDIO_RESUME_HOLD_FORMAT, studioResumeHoldPath } from "../src/hosted/studio/resume-hold.ts";
import { fundBudget } from "./studio/funding.ts";

function cases(name: string, database: () => StateDatabase): void {
 describe(name, () => {
  async function setup(productionLimit = 100) {
   const db = database(); const budget = new BudgetRepository(db, "account");
   let now = 1000; let dispatchAllowed = true; let actual = 40; let quotes = 0;
   let reviewBinding = operationInputDigest(["start", "end"]);
   let customCost: ((evidence: string, kind: "result" | "not_submitted") => VerifiedAccountingObservation) | null = null;
   const authority: OperationAuthority = {
    quote: async (_tx, context) => {
     if (context.action.kind === "model_review" && context.inputBindingDigest !== reviewBinding) throw new Error("review binding stale");
     quotes++; return { provider: "provider", model: "model", credentialRevision: 1, requestDigest: "request", quoteDigest: "tariff", maximumMicros: 60 };
    },
    dispatch: async (_tx, context) => {
     if (!dispatchAllowed) throw new Error("authority revoked");
     if (context.action.kind === "model_review" && context.operation.inputBindingDigest !== reviewBinding) throw new Error("review binding stale");
    },
    cost: async (_tx, _operation, evidence, kind) => {
     if (customCost) return customCost(evidence, kind);
     if (evidence !== "verified") throw new Error("untrusted evidence");
     return kind === "not_submitted"
      ? { basis: "proven_not_submitted", micros: 0, evidenceDigest: evidence }
      : { basis: "provider_billed", micros: actual, evidenceDigest: evidence };
    },
   };
   const productions = new ProductionRepository(db, "account", { maxClockSkewMs: 0, clock: () => now });
   const operations = new OperationRepository(db, "account", { maxClockSkewMs: 0, clock: () => now, authority });
   async function create(id: string, kind = "generate", status: "active" | "awaiting_review" = "active") {
    await productions.create(id, null); await budget.createProductionBudget(id, productionLimit);
    await productions.enqueue({ productionId: id, expectedRevision: 0, nextStatus: status, nextState: null, action: { id: `action-${id}`, kind, paid: false, payload: null } });
    await db.transaction(async (tx) => { const path = hostedActionOperationIndexPath("account", `action-${id}`); if (!await tx.get(path)) tx.create(path, emptyActionOperationIndex(id, `action-${id}`)); });
    const lease = await productions.claim(id, `action-${id}`, 1, "worker", `claim-${id}`, 1000);
    if (!lease) throw new Error("claim failed");
    return { productionId: id, expectedRevision: 1, lease, logicalStepId: "shot/1/attempt/1", inputBindingDigest: operationInputDigest(["start", "end"]) };
   }
   return { db, budget, productions, operations, create, setNow: (n: number) => { now = n; }, revoke: () => { dispatchAllowed = false; }, setReviewBinding: (value: string) => { reviewBinding = value; }, setActual: (n: number) => { actual = n; }, setCost: (fn: (evidence: string, kind: "result" | "not_submitted") => VerifiedAccountingObservation) => { customCost = fn; }, quotes: () => quotes };
  }
  test("an archive between operation preflight and admission refuses the reservation", async () => {
   const db = database(), budget = new BudgetRepository(db, "account");
   const productions = new ProductionRepository(db, "account", { maxClockSkewMs: 0, clock: () => 1_000 });
   const address = { accountId: "account", productionId: "film" };
   const state = { hostedAdmission: "studio-v1", stateFormat: "studio-state-v1" };
   await productions.create("film", state);
   await budget.createProductionBudget("film", 100);
   await productions.enqueue({ productionId: "film", expectedRevision: 0, nextStatus: "active", nextState: state, action: { id: "action", kind: "generate", paid: false, payload: null } });
   await db.transaction(async (tx) => { tx.create(hostedActionOperationIndexPath("account", "action"), emptyActionOperationIndex("film", "action")); });
   const lease = await productions.claim("film", "action", 1, "worker", "claim", 1_000, null);
   if (!lease) throw new Error("missing claim");
   const hold = { format: STUDIO_RESUME_HOLD_FORMAT, holdId: "33333333-3333-4333-8333-333333333333", archivedAt: "2026-11-20T00:00:00.000Z", archivedBy: { kind: "person", accountId: "account" }, source: { kind: "legacy_archive_entry" }, state: "held" };
   let injected = false, quotes = 0;
   const authority: OperationAuthority = {
    prepare: async () => {
     injected = true;
     await db.transaction(async (tx) => { tx.set(studioResumeHoldPath(address), hold); });
     return null;
    },
    quote: async () => { quotes++; return { provider: "provider", model: "model", credentialRevision: 1, requestDigest: "request", quoteDigest: "tariff", maximumMicros: 60 }; },
    dispatch: async () => {},
    cost: async () => ({ basis: "proven_not_submitted", micros: 0, evidenceDigest: "verified" }),
   };
   const operations = new OperationRepository(db, "account", { maxClockSkewMs: 0, clock: () => 1_000, authority });
   const request = { productionId: "film", expectedRevision: 1, lease, logicalStepId: "shot", inputBindingDigest: "input" };
   const before = await budget.getProductionBudget("film");
   await expect(operations.beginOperation(request)).rejects.toThrow("production_paused");
   expect(injected).toBe(true);
   expect(quotes).toBe(0);
   expect(await budget.getProductionBudget("film")).toEqual(before);
   expect((await productions.getAction("action"))?.status).toBe("running");
  });

  test("paused or stale operation permits neither consume nor alter automatic recovery, while explicit reconciliation remains possible", async () => {
   const db = database(), budget = new BudgetRepository(db, "account");
   const productions = new ProductionRepository(db, "account", { maxClockSkewMs: 0, clock: () => 1_000 });
   const address = { accountId: "account", productionId: "film" };
   const state = { hostedAdmission: "studio-v1", stateFormat: "studio-state-v1" };
   await productions.create("film", state);
   await budget.createProductionBudget("film", 100);
   const spendBudgetId = await fundBudget(db, address);
   await productions.enqueue({ productionId: "film", expectedRevision: 0, nextStatus: "active", nextState: state, action: { id: "action", kind: "generate", paid: false, payload: { operationClass: "shot-still" }, spendBudgetId } });
   await db.transaction(async (tx) => { tx.create(hostedActionOperationIndexPath("account", "action"), emptyActionOperationIndex("film", "action")); });
   const lease = await productions.claim("film", "action", 1, "worker", "claim", 1_000, null);
   if (!lease) throw new Error("missing claim");
   const transport = { endpointId: "provider.model", url: "https://provider.invalid/request", method: "POST", bodyDigest: "body" };
   const authority: OperationAuthority = {
    quote: async () => ({ provider: "provider", model: "model", credentialRevision: 1, requestDigest: "request", quoteDigest: "tariff", maximumMicros: 60, transportDigest: operationTransportDigest(transport) }),
    dispatch: async () => {},
    cost: async (_tx, _operation, evidence) => ({ basis: "proven_not_submitted", micros: 0, evidenceDigest: evidence }),
   };
   const operations = new OperationRepository(db, "account", { maxClockSkewMs: 0, clock: () => 1_000, authority });
   const request = { productionId: "film", expectedRevision: 1, lease, logicalStepId: "shot", inputBindingDigest: "input" };
   const { operation } = await operations.beginOperation(request);
   const permit = await operations.authorizeDispatch({ ...request, operationId: operation.id });
   const person = { kind: "person" as const, accountId: "account" };
   const hold = { format: STUDIO_RESUME_HOLD_FORMAT, holdId: "44444444-4444-4444-8444-444444444444", archivedAt: "2026-11-20T00:00:00.000Z", archivedBy: person, source: { kind: "legacy_archive_entry" as const }, state: "held" as const };
   await db.transaction(async (tx) => { tx.set(studioResumeHoldPath(address), hold); });
   const before = { operation: await operations.getOperation(operation.id), budget: await budget.getProductionBudget("film") };
   await expect(operations.consumeDispatch({ ...request, permit, transport })).rejects.toThrow("production_paused");
   await expect(operations.markUnknown(permit)).rejects.toThrow("production_paused");
   await expect(operations.recordAcknowledgement(permit, "job", "ack")).rejects.toThrow("production_paused");
   await expect(operations.cancelReservedOperation(operation.id, { unconsumedDispatch: true })).rejects.toThrow("production_paused");
   expect({ operation: await operations.getOperation(operation.id), budget: await budget.getProductionBudget("film") }).toEqual(before);
   await db.transaction(async (tx) => {
    tx.set(studioResumeHoldPath(address), { ...hold, state: "released", release: { previewDigest: `sha256:${"c".repeat(64)}`, at: "2026-11-20T00:00:01.000Z", by: person }, wake: "pending" });
   });
   await expect(operations.consumeDispatch({ ...request, permit, transport })).rejects.toThrow("work_epoch_changed");
   await expect(operations.markUnknown(permit)).rejects.toThrow("work_epoch_changed");
   expect({ operation: await operations.getOperation(operation.id), budget: await budget.getProductionBudget("film") }).toEqual(before);
   await operations.reconcileOperation(permit, "verified");
   expect((await operations.getOperation(operation.id))?.state).toBe("not_submitted");
   expect((await budget.getProductionBudget("film"))?.reservedMicros).toBe(0);
  });
  test("awaiting review permits only bound model-review operations", async () => {
   const s = await setup(1000);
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
   expect((await s.budget.getProductionBudget("review"))?.reservedMicros).toBe(60);
   expect((await s.budget.getProductionBudget("review2"))?.reservedMicros).toBe(60);
  });
  test("concurrent admissions serialize only within a production", async () => {
   const s = await setup(); const a = await s.create("one"), b = await s.create("two");
   const result = await Promise.allSettled([s.operations.beginOperation(a), s.operations.beginOperation(b)]);
   expect(result.filter((r) => r.status === "fulfilled")).toHaveLength(2);
   expect((await s.budget.getProductionBudget("one"))?.reservedMicros).toBe(60);
   expect((await s.budget.getProductionBudget("two"))?.reservedMicros).toBe(60);
   const t = await setup(100); const c = await t.create("film");
   const pair = await Promise.allSettled([t.operations.beginOperation(c), t.operations.beginOperation({ ...c, logicalStepId: "shot/2" })]);
   expect(pair.filter((r) => r.status === "fulfilled")).toHaveLength(1);
   expect((await t.budget.getProductionBudget("film"))?.reservedMicros).toBe(60);
  });
  test("concurrent admissions append distinct operations to the parent index exactly once", async () => {
   const s = await setup(1000); const request = await s.create("film");
   const [a, b, retry] = await Promise.all([s.operations.beginOperation(request), s.operations.beginOperation({ ...request, logicalStepId: "shot/2" }), s.operations.beginOperation(request)]);
   const prepared = await prepareActionOperationMembership(s.db, "account", "film", request.lease.actionId);
   expect(prepared.head.productionId).toBe("film"); expect(prepared.head.actionId).toBe(request.lease.actionId);
   expect(a.operation.id).toBe(retry.operation.id);
   expect(prepared.operationIds).toHaveLength(2);
   expect(new Set(prepared.operationIds)).toEqual(new Set([a.operation.id, b.operation.id]));
   expect((await s.budget.getProductionBudget("film"))?.reservedMicros).toBe(120);
  });
  test("resume inspection requires current authenticated membership and preserves ambiguous state", async () => {
   const s = await setup(); const request = await s.create("film");
   await expect(s.db.transaction((tx) => readActionOperationIndexInTransaction(tx, "account", "film", "missing"))).rejects.toThrow("index missing");
   const admitted = await s.operations.beginOperation(request);
   const prepared = await prepareActionOperationMembership(s.db, "account", "film", request.lease.actionId);
   await s.db.transaction((tx) => verifyPreparedActionOperationMembershipInTransaction(tx, "account", prepared));
   await expect(s.db.transaction((tx) => verifyPreparedActionOperationMembershipInTransaction(tx, "account", { ...prepared, operationIds: [] }))).rejects.toThrow("not prepared");
   await expect(s.db.transaction((tx) => verifyPreparedActionOperationMembershipInTransaction(tx, "other", prepared))).rejects.toThrow("not prepared");
   const permit = await s.operations.authorizeDispatch({ ...request, operationId: admitted.operation.id });
   await expect(s.db.transaction((tx) => verifyPreparedActionOperationMembershipInTransaction(tx, "account", prepared))).rejects.toThrow("stale");
   let head = await s.db.transaction((tx) => readActionOperationIndexInTransaction(tx, "account", "film", request.lease.actionId));
   expect(head.stateCounts.dispatching).toBe(1);
   await s.operations.markUnknown(permit);
   head = await s.db.transaction((tx) => readActionOperationIndexInTransaction(tx, "account", "film", request.lease.actionId));
   expect(head.stateCounts.unknown).toBe(1); expect(head.stateCounts.dispatching).toBe(0);
  });
  test("repeated step freezes routing and reserves once; ordered inputs matter", async () => {
   const s = await setup(); const request = await s.create("film");
   const [a, b] = await Promise.all([s.operations.beginOperation(request), s.operations.beginOperation(request)]);
   expect(a.operation.id).toBe(b.operation.id); expect(s.quotes()).toBeGreaterThanOrEqual(1);
   expect((await s.budget.getProductionBudget("film"))?.reservedMicros).toBe(60);
   expect(operationInputDigest(["start", "end"])).not.toBe(operationInputDigest(["end", "start"]));
   await expect(s.operations.beginOperation({ ...request, inputBindingDigest: operationInputDigest(["end", "start"]) })).rejects.toThrow("binding conflict");
   const before = s.quotes(); await s.operations.beginOperation(request); expect(s.quotes()).toBe(before);
  });
  test("authority prepares outside the transaction and rechecks its snapshot inside", async () => {
   const db = database(), budget = new BudgetRepository(db, "account");
   const productions = new ProductionRepository(db, "account", { maxClockSkewMs: 0 });
   await productions.create("film", null); await budget.createProductionBudget("film", 100);
   await productions.enqueue({ productionId: "film", expectedRevision: 0, nextStatus: "active", nextState: null, action: { id: "action", kind: "generate", paid: false, payload: null } });
   await db.transaction(async (tx) => { const path = hostedActionOperationIndexPath("account", "action"); if (!await tx.get(path)) tx.create(path, emptyActionOperationIndex("film", "action")); tx.create("preparation/test", { revision: 1 }); });
   const lease = await productions.claim("film", "action", 1, "worker", "claim", 10_000); if (!lease) throw new Error("missing lease");
   let preparations = 0;
   const authority: OperationAuthority = {
    prepare: async () => { preparations++; return db.get("preparation/test"); },
    quote: async (tx, context) => { expect(context.preparedAuthority).toEqual(await tx.get("preparation/test")); return { provider: "kie.video", model: "model", credentialRevision: 1, requestDigest: "request", quoteDigest: "quote", maximumMicros: 10 }; },
    dispatch: async (tx, context) => { expect(context.preparedAuthority).toEqual(await tx.get("preparation/test")); },
    cost: async () => ({ basis: "proven_not_submitted", micros: 0, evidenceDigest: "none" }),
   };
   const operations = new OperationRepository(db, "account", { maxClockSkewMs: 0, authority });
   const request = { productionId: "film", expectedRevision: 1, lease, logicalStepId: "shot", inputBindingDigest: "input" };
   const op = await operations.beginOperation(request);
   await operations.authorizeDispatch({ ...request, operationId: op.operation.id });
   expect(preparations).toBe(2);
  });
  test("dispatch is single-use, lease fenced and rechecks authority", async () => {
   const s = await setup(1000); const request = await s.create("film");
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
   const s = await setup(1000); const request = await s.create("film");
   const op = await s.operations.beginOperation(request); const permit = await s.operations.authorizeDispatch({ ...request, operationId: op.operation.id });
   await s.operations.markUnknown(permit); expect((await s.operations.beginOperation(request)).disposition).toBe("held");
   expect((await s.budget.getProductionBudget("film"))?.reservedMicros).toBe(60);
   await expect(s.operations.recordAcknowledgement({ ...permit, nonce: "wrong" }, "job", "ack")).rejects.toThrow("nonce");
   await s.operations.recordAcknowledgement(permit, "job", "ack"); await s.operations.recordAcknowledgement(permit, "job", "ack");
   const resumed = await s.operations.beginOperation(request); expect(resumed.disposition).toBe("poll"); expect(resumed.operation.providerJobId).toBe("job");
   await expect(s.operations.recordAcknowledgement(permit, "another", "ack")).rejects.toThrow("conflict");
  });
  test("unsaved result accounting requires a guard and replays without an artifact", async () => {
   const s = await setup(); const request = await s.create("film");
   const op = await s.operations.beginOperation(request);
   const permit = await s.operations.authorizeDispatch({ ...request, operationId: op.operation.id });
   await s.operations.recordAcknowledgement(permit, "job", "ack");
   const before = await s.operations.getOperation(op.operation.id);
   const budgetBefore = await s.budget.getProductionBudget("film");
   await expect(s.operations.accountUnsavedResult(permit, "verified")).rejects.toThrow("requires guard");
   await expect(s.operations.accountUnsavedResult(permit, "verified", { guard: async () => { throw new Error("guard rejected"); } })).rejects.toThrow("guard rejected");
   expect(await s.operations.getOperation(op.operation.id)).toEqual(before);
   expect(await s.budget.getProductionBudget("film")).toEqual(budgetBefore);
   await s.operations.accountUnsavedResult(permit, "verified", { guard: async () => { } });
   const settled = await s.operations.getOperation(op.operation.id);
   expect(settled?.state).toBe("settled");
   expect(settled?.resultDigest).toBeNull();
   expect(settled?.actualMicros).toBe(40);
   const settledBudget = await s.budget.getProductionBudget("film");
   const index = await s.db.transaction((tx) => readActionOperationIndexInTransaction(tx, "account", "film", request.lease.actionId));
   await s.operations.accountUnsavedResult(permit, "verified");
   expect(await s.operations.getOperation(op.operation.id)).toEqual(settled);
   expect(await s.budget.getProductionBudget("film")).toEqual(settledBudget);
   expect((await s.db.transaction((tx) => readActionOperationIndexInTransaction(tx, "account", "film", request.lease.actionId))).revision).toBe(index.revision);
   s.setCost((evidence) => ({ basis: "provider_billed", micros: 50, evidenceDigest: evidence }));
   await expect(s.operations.accountUnsavedResult(permit, "different", { guard: async () => { } })).rejects.toThrow();
   expect(await s.operations.getOperation(op.operation.id)).toEqual(settled);
   expect(await s.budget.getProductionBudget("film")).toEqual(settledBudget);
  });
  test("unsaved accounting refuses other states, saved results, and terminal write-offs", async () => {
   const s = await setup(1000);
   for (const state of ["dispatching", "unknown", "result_ready", "saved_settled", "owner_unverified", "owner_write_off"] as const) {
    const request = await s.create(state); const op = await s.operations.beginOperation(request);
    const permit = await s.operations.authorizeDispatch({ ...request, operationId: op.operation.id });
    if (state === "unknown") await s.operations.markUnknown(permit);
    if (state === "result_ready") await s.operations.recordResultPendingCost(permit, "saved");
    if (state === "saved_settled") await s.operations.recordResultAndAccount(permit, "saved", "verified");
    if (state === "owner_unverified" || state === "owner_write_off") {
     await s.operations.recordAcknowledgement(permit, "job", "ack");
     await s.operations.writeOffOperation({ operationId: op.operation.id, evidenceDigest: "owner", states: ["acknowledged"], basis: state });
    }
    const before = await s.operations.getOperation(op.operation.id);
    const budgetBefore = await s.budget.getProductionBudget(state);
    await expect(s.operations.accountUnsavedResult(permit, "verified", { guard: async () => { } })).rejects.toThrow();
    expect(await s.operations.getOperation(op.operation.id)).toEqual(before);
    expect(await s.budget.getProductionBudget(state)).toEqual(budgetBefore);
   }
  });
  test("unknown cost retains reservation, settlement is atomic and idempotent", async () => {
   const s = await setup(); const request = await s.create("film"); const op = await s.operations.beginOperation(request);
   const permit = await s.operations.authorizeDispatch({ ...request, operationId: op.operation.id });
   await s.operations.recordResultPendingCost(permit, "cas-result");
   expect((await s.operations.beginOperation(request)).disposition).toBe("held");
   await expect(s.operations.recordResultAndAccount(permit, "cas-result", "untrusted")).rejects.toThrow("untrusted");
   expect((await s.budget.getProductionBudget("film"))?.reservedMicros).toBe(60);
   await s.operations.recordResultAndAccount(permit, "cas-result", "verified");
   const settledHead = await s.db.transaction((tx) => readActionOperationIndexInTransaction(tx, "account", "film", request.lease.actionId));
   expect(settledHead.stateCounts.settled).toBe(1); expect(settledHead.stateCounts.result_ready).toBe(0);
   await s.operations.recordResultAndAccount(permit, "cas-result", "verified");
   expect((await s.db.transaction((tx) => readActionOperationIndexInTransaction(tx, "account", "film", request.lease.actionId))).revision).toBe(settledHead.revision);
   await expect(s.operations.recordResultAndAccount(permit, "different", "verified")).rejects.toThrow("conflict");
   expect(await s.budget.getProductionBudget("film")).toEqual({ limitMicros: 100, reservedMicros: 0, spentMicros: 40, breached: false, revision: 2 });
   expect((await s.operations.beginOperation(request)).disposition).toBe("reuse");
  });
  test("cancellation blocks dispatch but late observations can settle without advancing production", async () => {
   const s = await setup(1000); const request = await s.create("film");
   const first = await s.operations.beginOperation(request); const pending = await s.operations.beginOperation({ ...request, logicalStepId: "other" });
   const permit = await s.operations.authorizeDispatch({ ...request, operationId: first.operation.id });
   await s.productions.cancel("film", 1);
   await expect(s.operations.authorizeDispatch({ ...request, operationId: pending.operation.id })).rejects.toThrow("production");
   await s.operations.recordAcknowledgement(permit, "job", "ack"); await s.operations.recordResultAndAccount(permit, "result", "verified");
   expect((await s.productions.getProduction("film"))?.status).toBe("cancelled");
   expect((await s.productions.getProduction("film"))?.revision).toBe(2);
   expect((await s.budget.getProductionBudget("film"))?.reservedMicros).toBe(60);
  });
  test("cancelling an undispatched reservation releases it without racing a permit", async () => {
   const s = await setup(); const request = await s.create("film");
   const op = await s.operations.beginOperation(request);
   await s.operations.cancelReservedOperation(op.operation.id); await s.operations.cancelReservedOperation(op.operation.id);
   expect((await s.budget.getProductionBudget("film"))?.reservedMicros).toBe(0);
   await expect(s.operations.authorizeDispatch({ ...request, operationId: op.operation.id })).rejects.toThrow("not dispatchable");
  });
  test("evidence-backed non-submission releases exactly once; overage breaches the production cap", async () => {
   const s = await setup(1000); const request = await s.create("film");
   const op = await s.operations.beginOperation(request); const permit = await s.operations.authorizeDispatch({ ...request, operationId: op.operation.id });
   await s.operations.markUnknown(permit);
   await expect(s.operations.reconcileOperation(permit, "untrusted")).rejects.toThrow("untrusted");
   await s.operations.reconcileOperation(permit, "verified"); await s.operations.reconcileOperation(permit, "verified");
   expect((await s.budget.getProductionBudget("film"))?.reservedMicros).toBe(0);
   expect((await s.operations.beginOperation(request)).disposition).toBe("held");
   const other = await s.operations.beginOperation({ ...request, logicalStepId: "second" });
   const permit2 = await s.operations.authorizeDispatch({ ...request, operationId: other.operation.id });
   s.setActual(61); await s.operations.recordResultAndAccount(permit2, "result", "verified");
   expect((await s.budget.getProductionBudget("film"))?.breached).toBe(true);
   await expect(s.operations.beginOperation({ ...request, logicalStepId: "third" })).rejects.toThrow("budget breached");
  });
  test("provisional metered operation consumes budget with actualMicros null and transitions to billed with delta", async () => {
   const s = await setup(1000);
   const request = await s.create("film");
   const op = await s.operations.beginOperation(request);
   const permit = await s.operations.authorizeDispatch({ ...request, operationId: op.operation.id });

   // 1. Metered list price settlement
   s.setCost((evidence) => ({ basis: "metered_list_price", micros: 35, evidenceDigest: evidence }));
   await s.operations.recordResultAndAccount(permit, "result-1", "sha256:metered-evidence");
   const settledOp = await s.operations.getOperation(op.operation.id);
   expect(settledOp?.state).toBe("settled");
   expect(settledOp?.actualMicros).toBeNull();
   expect(settledOp?.costEvidenceDigest).toBe("sha256:metered-evidence");
   expect(settledOp?.accounting).toEqual({
    schema: 1,
    basis: "metered_list_price",
    provisionalMicros: 35,
   });

   const reservation = await s.budget.getReservation(op.operation.id);
   expect(reservation?.status).toBe("settled");
   expect(reservation?.actualMicros).toBeNull();
   expect(reservation?.settlementEvidence).toBe("sha256:metered-evidence");
   expect(reservation?.accounting).toEqual({
    schema: 1,
    basis: "metered_list_price",
    provisionalMicros: 35,
   });

   const acctBudget = await s.budget.getProductionBudget("film");
   expect(acctBudget?.spentMicros).toBe(35);
   expect(acctBudget?.reservedMicros).toBe(0);
   const indexRev1 = (await s.db.transaction((tx) => readActionOperationIndexInTransaction(tx, "account", "film", request.lease.actionId))).revision;

   // 2. Idempotent replay: changes no counter, no reservation, no index revision
   await s.operations.recordResultAndAccount(permit, "result-1", "sha256:metered-evidence");
   expect((await s.budget.getProductionBudget("film"))?.spentMicros).toBe(35);
   expect((await s.db.transaction((tx) => readActionOperationIndexInTransaction(tx, "account", "film", request.lease.actionId))).revision).toBe(indexRev1);

   // 3. Late bill replaces debit once: delta (B - M = 45 - 35 = 10)
   s.setCost((evidence) => ({ basis: "provider_billed", micros: 45, evidenceDigest: evidence }));
   await s.operations.recordResultAndAccount(permit, "result-1", "sha256:late-bill");

   const billedOp = await s.operations.getOperation(op.operation.id);
   expect(billedOp?.state).toBe("settled");
   expect(billedOp?.actualMicros).toBe(45);
   expect(billedOp?.costEvidenceDigest).toBe("sha256:late-bill");
   expect(billedOp?.accounting).toEqual({
    schema: 1,
    basis: "provider_billed",
    priorMetered: { micros: 35, evidenceDigest: "sha256:metered-evidence" },
   });

   const billedRes = await s.budget.getReservation(op.operation.id);
   expect(billedRes?.actualMicros).toBe(45);
   expect(billedRes?.settlementEvidence).toBe("sha256:late-bill");
   expect(billedRes?.accounting).toEqual(billedOp?.accounting);

   const billedAcct = await s.budget.getProductionBudget("film");
   expect(billedAcct?.spentMicros).toBe(45);
   // Index revision did not change on metered -> billed transition
   expect((await s.db.transaction((tx) => readActionOperationIndexInTransaction(tx, "account", "film", request.lease.actionId))).revision).toBe(indexRev1);

   // 4. Conflicting bill rejected
   s.setCost((evidence) => ({ basis: "provider_billed", micros: 50, evidenceDigest: evidence }));
   await expect(s.operations.recordResultAndAccount(permit, "result-1", "sha256:conflict-bill")).rejects.toThrow("billed accounting conflict");
  });
  test("recordResultAndAccount rejects when reservation does not match operation identity or basis mirror", async () => {
   const s = await setup(1000);
   const request = await s.create("film");
   const op = await s.operations.beginOperation(request);
   const permit = await s.operations.authorizeDispatch({ ...request, operationId: op.operation.id });

   // Tamper with reservation to have mismatched basis
   await s.db.transaction(async (tx) => {
    const path = reservationPath("account", op.operation.id);
    const res = await tx.get<{ actionId: string; productionId: string; maximumMicros: number; status: string; actualMicros: number | null; settlementEvidence: string | null; accounting?: unknown }>(path);
    tx.set(path, { ...res!, accounting: { schema: 1, basis: "provider_billed", priorMetered: null } });
   });

   s.setCost((evidence) => ({ basis: "metered_list_price", micros: 35, evidenceDigest: evidence }));
   await expect(
    s.operations.recordResultAndAccount(permit, "result-1", "sha256:metered-evidence"),
   ).rejects.toThrow();
  });
 });
}
cases("operation memory adapter", () => new MemoryStateDatabase());
if (process.env.FIRESTORE_EMULATOR_HOST && process.env.BACKLOT_TEST_FIRESTORE_EMULATOR === "1") {
 cases("operation Firestore emulator", () => new FirestoreStateDatabase(new Firestore({ projectId: `backlot-${crypto.randomUUID().slice(0, 8)}` })));
}
