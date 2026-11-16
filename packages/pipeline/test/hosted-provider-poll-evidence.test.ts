import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileSystemArtifactStore } from "../../core/src/store.ts";
import { MemoryStateDatabase } from "../src/hosted/memory-state.ts";
import { BudgetRepository } from "../src/hosted/budget-state.ts";
import { hostedAccountKey, ProductionRepository } from "../src/hosted/production-state.ts";
import { emptyActionOperationIndex, hostedActionOperationIndexPath, OperationRepository } from "../src/hosted/operation-state.ts";
import { captureProviderPollEvidence } from "../src/hosted/provider-poll-evidence.ts";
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
   const operations = new OperationRepository(db, accountId, { maxClockSkewMs: 0, authority: { quote: async () => ({ provider: "fal", model: "fal-ai/flux-pro/kontext", operationClass: "still-edit", endpointId: "fal.queue", credentialRevision: 1, requestDigest: "request", quoteDigest: "quote", maximumMicros: 50 }), dispatch: async () => {}, cost: async () => ({ basis: "proven_not_submitted", micros: 0, evidenceDigest: "none" }) } });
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
});
