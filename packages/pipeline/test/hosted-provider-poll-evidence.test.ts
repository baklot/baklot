import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileSystemArtifactStore } from "../../core/src/store.ts";
import { MemoryStateDatabase } from "../src/hosted/memory-state.ts";
import { BudgetRepository } from "../src/hosted/budget-state.ts";
import { ProductionRepository } from "../src/hosted/production-state.ts";
import { emptyActionOperationIndex, hostedActionOperationIndexPath, OperationRepository } from "../src/hosted/operation-state.ts";
import { captureProviderPollEvidence } from "../src/hosted/provider-poll-evidence.ts";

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
});
