import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ArtifactStore } from "../../core/src/ports.ts";
import { FileSystemArtifactStore } from "../../core/src/store.ts";
import { MemoryStateDatabase } from "../src/hosted/memory-state.ts";
import { BudgetRepository } from "../src/hosted/budget-state.ts";
import { hostedAccountKey, hostedActionPath, ProductionRepository, type Action, type StateDatabase, type StateTransaction } from "../src/hosted/production-state.ts";
import { emptyActionOperationIndex, hostedActionOperationIndexPath, OperationRepository } from "../src/hosted/operation-state.ts";
import { captureProviderPollEvidence } from "../src/hosted/provider-poll-evidence.ts";
import { hostedArtifactPath, hostedArtifactProductionGrantPath } from "../src/hosted/artifact-registry-v2.ts";
import { assertStudioLease } from "../src/hosted/studio/controller-core.ts";
import { studioPollEvidencePointerPath } from "../src/hosted/studio/settlement.ts";

describe("private provider poll evidence", () => {
 test("binds exact bytes to the acknowledged account, operation, nonce, credential and job", async () => {
  const dir = await mkdtemp(join(tmpdir(), "backlot-poll-evidence-"));
  try {
   const db = new MemoryStateDatabase(), accountId = "account", budget = new BudgetRepository(db, accountId);
   const productions = new ProductionRepository(db, accountId, { maxClockSkewMs: 0 });
   await budget.createAccountBudget(100); await productions.create("film", null); await budget.createProductionBudget("film", 100);
   await productions.enqueue({ productionId: "film", expectedRevision: 0, nextStatus: "active", nextState: null, action: { id: "action", kind: "shot-generation", paid: false, payload: null } });
   await db.transaction(async (tx) => { const path = hostedActionOperationIndexPath(accountId, "action"); if (!await tx.get(path)) tx.create(path, emptyActionOperationIndex("film", "action")); });
   const lease = await productions.claim("film", "action", 1, "worker", "claim", 60_000); if (!lease) throw new Error("claim failed");
   const operations = new OperationRepository(db, accountId, { maxClockSkewMs: 0, authority: { quote: async () => ({ provider: "kie.video", model: "model", credentialRevision: 1, requestDigest: "request", quoteDigest: "quote", maximumMicros: 50 }), dispatch: async () => { }, cost: async () => ({ basis: "proven_not_submitted", micros: 0, evidenceDigest: "none" }) } });
   const begun = await operations.beginOperation({ productionId: "film", expectedRevision: 1, lease, logicalStepId: "shot", inputBindingDigest: "binding" });
   const permit = await operations.authorizeDispatch({ operationId: begun.operation.id, productionId: "film", expectedRevision: 1, lease });
   await operations.recordAcknowledgement(permit, "job", "ack");
   const operation = await operations.getOperation(begun.operation.id); if (!operation) throw new Error("operation missing");
   const store = new FileSystemArtifactStore(dir), bytes = new TextEncoder().encode('{"data":{"taskId":"job","creditsConsumed":12}}');
   const args = { db, store, accountId, operation, providerJobId: "job", httpStatus: 200, responseBytes: bytes };
   const first = await captureProviderPollEvidence(args);
   expect(await captureProviderPollEvidence(args)).toBe(first);
   await expect(captureProviderPollEvidence({ ...args, providerJobId: "other" })).rejects.toThrow("invalid provider poll evidence");
   await expect(captureProviderPollEvidence({ ...args, operation: { ...operation, credentialRevision: 2 } })).rejects.toThrow("operation changed");
   expect((await budget.getAccountBudget())?.reservedMicros).toBe(50);
  } finally { await rm(dir, { recursive: true, force: true }); }
 });

 test("fal queue evidence is bound to the recorded route, provider, class and acknowledged job", async () => {
  const dir = await mkdtemp(join(tmpdir(), "backlot-fal-evidence-"));
  try {
   const db = new MemoryStateDatabase(), accountId = "account", budget = new BudgetRepository(db, accountId);
   const productions = new ProductionRepository(db, accountId, { maxClockSkewMs: 0 });
   await budget.createAccountBudget(100); await productions.create("film", null); await budget.createProductionBudget("film", 100);
   await productions.enqueue({ productionId: "film", expectedRevision: 0, nextStatus: "active", nextState: null, action: { id: "action", kind: "shot-generation", paid: false, payload: null } });
   await db.transaction(async (tx) => { const path = hostedActionOperationIndexPath(accountId, "action"); if (!await tx.get(path)) tx.create(path, emptyActionOperationIndex("film", "action")); });
   const lease = await productions.claim("film", "action", 1, "worker", "claim", 60_000);
   if (!lease) throw new Error("claim failed");
   const operations = new OperationRepository(db, accountId, { maxClockSkewMs: 0, authority: { quote: async () => ({ provider: "fal", model: "fal-ai/flux-pro/kontext", operationClass: "still-edit", endpointId: "fal.queue", credentialRevision: 1, requestDigest: "request", quoteDigest: "quote", maximumMicros: 50 }), dispatch: async () => { }, cost: async () => ({ basis: "proven_not_submitted", micros: 0, evidenceDigest: "none" }) } });
   const begun = await operations.beginOperation({ productionId: "film", expectedRevision: 1, lease, logicalStepId: "edit", inputBindingDigest: "binding" });
   const permit = await operations.authorizeDispatch({ operationId: begun.operation.id, productionId: "film", expectedRevision: 1, lease });
   await operations.recordAcknowledgement(permit, "job", "ack");
   const operation = await operations.getOperation(begun.operation.id);
   if (!operation) throw new Error("operation missing");
   const store = new FileSystemArtifactStore(dir), responseBytes = new TextEncoder().encode('{"images":[{"url":"https://v3.fal.media/image/one.png"}]}');
   const args = { db, store, accountId, operation, providerJobId: "job", httpStatus: 200, responseBytes };
   const digest = await captureProviderPollEvidence(args);
   expect(await captureProviderPollEvidence(args)).toBe(digest);
   expect(await db.get(studioPollEvidencePointerPath(accountId, operation.id))).toMatchObject({ operationId: operation.id, pollEvidenceDigest: digest });
   expect(await db.get(`hostedAccounts/${hostedAccountKey(accountId)}/providerPollEvidence/${digest.slice(7)}`)).toMatchObject({ operationId: operation.id, provider: "fal", providerJobId: "job", endpointId: "fal.queue", httpStatus: 200 });
   await expect(captureProviderPollEvidence({ ...args, operation: { ...operation, provider: "atlasCloud" } })).rejects.toThrow("invalid provider poll evidence");
   await expect(captureProviderPollEvidence({ ...args, operation: { ...operation, operationClass: "shot-video" } })).rejects.toThrow("invalid provider poll evidence");
   await expect(captureProviderPollEvidence({ ...args, operation: { ...operation, operationClass: "model-3d" } })).rejects.toThrow("operation changed");
   await expect(captureProviderPollEvidence({ ...args, operation: { ...operation, endpointId: "fal.queue.other" } })).rejects.toThrow("invalid provider poll evidence");
   await expect(captureProviderPollEvidence({ ...args, operation: { ...operation, endpointId: "atlas.image" } })).rejects.toThrow("operation changed");
   await expect(captureProviderPollEvidence({ ...args, providerJobId: "other" })).rejects.toThrow("invalid provider poll evidence");
   await expect(captureProviderPollEvidence({ ...args, responseBytes: new Uint8Array() })).rejects.toThrow("invalid provider poll evidence");
   expect((await budget.getAccountBudget())?.reservedMicros).toBe(50);
  } finally { await rm(dir, { recursive: true, force: true }); }
 });

 for (const movedAt of ["grant", "pointer"] as const) {
  test(`claim replacement before poll evidence ${movedAt} refuses publication with the old expiry still valid`, async () => {
   const dir = await mkdtemp(join(tmpdir(), "backlot-poll-claim-"));
   try {
    const now = Date.UTC(2026, 10, 17), db = new MemoryStateDatabase(), accountId = "account";
    const budget = new BudgetRepository(db, accountId);
    const productions = new ProductionRepository(db, accountId, { maxClockSkewMs: 0, clock: () => now });
    await budget.createAccountBudget(100); await productions.create("film", null); await budget.createProductionBudget("film", 100);
    await productions.enqueue({ productionId: "film", expectedRevision: 0, nextStatus: "active", nextState: null, action: { id: "action", kind: "studio.media", paid: false, payload: null } });
    await db.transaction(async (tx) => { const path = hostedActionOperationIndexPath(accountId, "action"); tx.create(path, emptyActionOperationIndex("film", "action")); });
    const lease = await productions.claim("film", "action", 1, "worker", "claim", 60_000);
    if (lease === null) throw new Error("claim failed");
    const operations = new OperationRepository(db, accountId, { clock: () => now, maxClockSkewMs: 0, authority: { quote: async () => ({ provider: "fal", model: "fal-ai/flux-pro/kontext", operationClass: "still-edit", endpointId: "fal.queue", credentialRevision: 1, requestDigest: "request", quoteDigest: "quote", maximumMicros: 50 }), dispatch: async () => { }, cost: async () => ({ basis: "proven_not_submitted", micros: 0, evidenceDigest: "none" }) } });
    const begun = await operations.beginOperation({ productionId: "film", expectedRevision: 1, lease, logicalStepId: "edit", inputBindingDigest: "binding" });
    const permit = await operations.authorizeDispatch({ operationId: begun.operation.id, productionId: "film", expectedRevision: 1, lease });
    await operations.recordAcknowledgement(permit, "job", "ack");
    const operation = await operations.getOperation(begun.operation.id);
    if (operation === null) throw new Error("operation missing");
    const base = new FileSystemArtifactStore(dir), entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
    const store: ArtifactStore = {
     async put(input, mediaType) {
      const saved = await base.put(input, mediaType);
      if (movedAt === "grant") { entered.resolve(); await resume.promise; }
      return saved;
     },
     get: (digest) => base.get(digest), verify: (digest) => base.verify(digest),
    };
    const replaceClaim = () => db.transaction(async (tx) => {
     const path = hostedActionPath(accountId, "action");
     const action = await tx.get<Action>(path);
     if (action === null) throw new Error("action missing");
     tx.set(path, { ...action, claimId: "replacement", epoch: action.epoch + 1 });
    });
    let replaceAfterGrant = movedAt === "pointer";
    const guardedDb: StateDatabase = {
     get: (path) => db.get(path), listActions: (key, id) => db.listActions(key, id),
     async transaction(body) {
      const result = await db.transaction(body);
      if (replaceAfterGrant) { replaceAfterGrant = false; await replaceClaim(); }
      return result;
     },
    };
    const responseBytes = new TextEncoder().encode('{"result":"private"}');
    const digest = `sha256:${createHash("sha256").update(responseBytes).digest("hex")}`;
    const guard = async (tx: StateTransaction) => assertStudioLease(await tx.get<Action>(hostedActionPath(accountId, "action")), lease, "film", now, 0);
    const pending = captureProviderPollEvidence({ db: guardedDb, store, accountId, operation, providerJobId: "job", httpStatus: 200, responseBytes, guard, assertLeaseActive: () => { if (lease.expiresAtMs <= now) throw new Error("expired"); } });
    if (movedAt === "grant") { await entered.promise; await replaceClaim(); resume.resolve(); }
    await expect(pending).rejects.toThrow(/lease/);
    expect(lease.expiresAtMs).toBeGreaterThan(now);
    expect(await db.get(studioPollEvidencePointerPath(accountId, operation.id))).toBeNull();
    if (movedAt === "grant") {
     expect(await db.get(hostedArtifactPath(accountId, digest))).toBeNull();
     expect(await db.get(hostedArtifactProductionGrantPath(accountId, digest, "film"))).toBeNull();
    } else {
     expect(await db.get(hostedArtifactProductionGrantPath(accountId, digest, "film"))).not.toBeNull();
    }
    expect((await budget.getAccountBudget())?.reservedMicros).toBe(50);
   } finally { await rm(dir, { recursive: true, force: true }); }
  });
 }
});
