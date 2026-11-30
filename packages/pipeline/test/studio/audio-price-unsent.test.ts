import { expect, test } from "bun:test";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { emptyActionOperationIndex, hostedActionOperationIndexPath, hostedOperationId, hostedOperationPath, type ProviderOperation } from "../../src/hosted/operation-state.ts";
import { prepareOperationIndexAppend, prepareOperationIndexTransition, readActionOperationIndexInTransaction } from "../../src/hosted/operation-index.ts";
import type { Action } from "../../src/hosted/production-state.ts";
import { studioPriceHoldIsUnsent } from "../../src/hosted/studio/audio/price-unsent.ts";

const address = { accountId: "audio-unsent", productionId: "audio-production" };
const action: Action = { id: "audio-action", productionId: address.productionId, kind: "studio.media", paid: false, payload: {}, fingerprint: "fixture", status: "succeeded", epoch: 1, owner: null, claimId: null, expiresAtMs: null, createdAtMs: 1, updatedAtMs: 2, result: { outcome: "held", reason: "spend_refused", detail: "No price." } };
const logical = "media/narration/line/final-voice/1";

test("a price hold accepts only an operation history proven not submitted", async () => {
  const db = new MemoryStateDatabase();
  expect(await studioPriceHoldIsUnsent(db, address, action, logical)).toBe(true);
  const id = hostedOperationId(address.productionId, logical, 0);
  const operation: ProviderOperation = {
    id, productionId: address.productionId, parentActionId: action.id, logicalStepId: logical, inputBindingDigest: "request",
    state: "reserved", dispatchNonce: null, dispatchConsumed: false, providerJobId: null, acknowledgementDigest: null,
    resultDigest: null, costEvidenceDigest: null, actualMicros: null, indexOrdinal: 0, admissionOrdinal: 0,
    provider: "elevenLabs", model: "voice", credentialRevision: 1, requestDigest: "request", quoteDigest: "quote", maximumMicros: 10,
  };
  await db.transaction(async (tx) => tx.create(hostedActionOperationIndexPath(address.accountId, action.id), emptyActionOperationIndex(address.productionId, action.id)));
  await db.transaction(async (tx) => {
    const head = await readActionOperationIndexInTransaction(tx, address.accountId, address.productionId, action.id);
    const append = await prepareOperationIndexAppend(tx, address.accountId, head, id);
    append.commit();
    tx.create(hostedOperationPath(address.accountId, id), operation);
  });
  expect(await studioPriceHoldIsUnsent(db, address, action, logical)).toBe(false);
  await db.transaction(async (tx) => {
    const transition = await prepareOperationIndexTransition(tx, address.accountId, operation, "not_submitted");
    transition();
    tx.set(hostedOperationPath(address.accountId, id), { ...operation, state: "not_submitted" });
  });
  expect(await studioPriceHoldIsUnsent(db, address, action, logical)).toBe(true);
  expect(await db.transaction((tx) => studioPriceHoldIsUnsent(tx, address, action, logical))).toBe(true);
  await db.transaction(async (tx) => tx.set(hostedOperationPath(address.accountId, id), { ...operation, state: "not_submitted", dispatchConsumed: true }));
  expect(await studioPriceHoldIsUnsent(db, address, action, logical)).toBe(false);
  await db.transaction(async (tx) => tx.delete(hostedActionOperationIndexPath(address.accountId, action.id)));
  expect(await studioPriceHoldIsUnsent(db, address, action, logical)).toBe(false);
});
