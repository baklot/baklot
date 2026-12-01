import { describe, expect, test } from "bun:test";
import { OPERATION_CLASSES, type OperationClass } from "../../../core/src/operation-classes.ts";
import { productionBudgetPath, reservationPath, type Budget } from "../../src/hosted/budget-state.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { readOperationLedger } from "../../src/hosted/operation-ledger.ts";
import { emptyActionOperationIndex, hostedActionOperationIndexPath, hostedOperationId, hostedOperationPath, OperationRepository } from "../../src/hosted/operation-state.ts";
import { hostedActionPath, ProductionRepository, type Action, type Lease } from "../../src/hosted/production-state.ts";
import { admitStudioRequest, StudioAdmissionHeld, type StudioAdmitInput } from "../../src/hosted/studio/admission.ts";
import { prepareStudioCallBudgetCharge, readStudioCallBudget, STUDIO_CALL_BUDGET_FORMAT, StudioCallBudgetExceeded, StudioConfirmedPriceRequired, studioCallBudgetId, studioCallBudgetPath, studioSpendNeedsConfirmedPrice } from "../../src/hosted/studio/call-budget.ts";
import { STUDIO_ADMISSION, STUDIO_STATE_FORMAT } from "../../src/hosted/studio/kind.ts";
import { studioLibraryAddress } from "../../src/hosted/studio/library.ts";
import { loadStudioStageRegistry } from "../../src/hosted/studio/stage-registry.ts";
import { noteStates, readStageBinding, readStageCalls, readStageCallsHead, readStageNotes, readStageNotesHead, readStageNoteSends, recordStageCall, stageCallFence, stageCallState, stageViewDigest } from "../../src/hosted/studio/stage-calls.ts";
import { ADDRESS, OWNER, clock, runtimeOver, startedProduction } from "./fixtures/change-harness.ts";
import { operationClassSettingsPath } from "../../src/hosted/operation-class-settings.ts";
import { operationInputDigest, operationTransportDigest } from "../../src/hosted/operation-state.ts";
import { prepareStudioAssetGenerationRequestInTransaction, type StudioAssetGenerationRequestInput } from "../../src/hosted/studio/asset-generation-request.ts";
import { prepareStudioAssetFeeApprovalInTransaction, prepareStudioAssetFeeQuoteInTransaction } from "../../src/hosted/studio/asset-fees.ts";
import { ownerActChallengePath, ownerActConsumedPath, ownerActId, ownerActPath } from "../../src/hosted/studio/owner-act-paths.ts";
import { ensureStudioLibrary } from "../../src/hosted/studio/library.ts";
import { STUDIO_MEDIA_ACTION_FORMAT, STUDIO_MEDIA_ACTION_KIND } from "../../src/hosted/studio/kind.ts";
import { recordSourceGrant } from "./fixtures/source-grant.ts";
import { fundedCallBudget } from "./funding.ts";

const NOW = 1_000;
const ACCOUNT = "spend-rule";
const address = { accountId: ACCOUNT, productionId: "film" };
const actionId = "make";
const budgetId = studioCallBudgetId("decision", "owner-confirmed");
const quoteMicros = 60;
const mediaClasses = (Object.keys(OPERATION_CLASSES) as OperationClass[]).filter((name) => OPERATION_CLASSES[name].spendClass !== "analysis");
type Price = "none" | "legacy-null" | "exhausted" | "partial" | "funded";

async function world(operationClass: OperationClass, price: Price) {
 const db = new MemoryStateDatabase();
 await new ProductionRepository(db, ACCOUNT, { clock: () => NOW, maxClockSkewMs: 0 }).create(address.productionId, { hostedAdmission: STUDIO_ADMISSION, stateFormat: STUDIO_STATE_FORMAT, policyVersion: 1, engine: null });
 const lease: Lease = { actionId, productionId: address.productionId, owner: "worker", claimId: "claim", epoch: 1, expiresAtMs: NOW + 100_000 };
 const action: Action = { id: actionId, productionId: address.productionId, kind: "studio.media", paid: false, payload: { operationClass }, fingerprint: "fixture", status: "running", epoch: 1, owner: lease.owner, claimId: lease.claimId, expiresAtMs: lease.expiresAtMs, createdAtMs: NOW, updatedAtMs: NOW, result: null, ...(price === "none" ? {} : { spendBudgetId: budgetId }) };
 await db.transaction(async (tx) => {
  tx.set(productionBudgetPath(ACCOUNT, address.productionId), { limitMicros: 10_000, spentMicros: 0, reservedMicros: 0, breached: false } satisfies Budget);
  tx.create(hostedActionPath(ACCOUNT, actionId), action);
  tx.create(hostedActionOperationIndexPath(ACCOUNT, actionId), emptyActionOperationIndex(address.productionId, actionId));
  if (price === "legacy-null") tx.create(studioCallBudgetPath(address, budgetId), { format: STUDIO_CALL_BUDGET_FORMAT, budgetId, ceilingMicros: null, committedMicros: 0 });
  if (price === "exhausted" || price === "partial" || price === "funded") {
   const value = fundedCallBudget(address, budgetId, price === "funded" ? 100 : 60);
   tx.create(value.path, { ...value.value, committedMicros: price === "exhausted" ? 60 : price === "partial" ? 1 : 0 });
  }
 });
 const operations = new OperationRepository(db, ACCOUNT, { clock: () => NOW, maxClockSkewMs: 0, authority: {
  quote: async () => ({ provider: "fal", model: "fixture", credentialRevision: 1, requestDigest: "request", quoteDigest: "quote", maximumMicros: quoteMicros, operationClass }),
  dispatch: async () => {}, cost: async () => ({ basis: "proven_not_submitted", micros: 0, evidenceDigest: "none" }),
 } });
 const step = `step-${operationClass}`;
 const operationId = hostedOperationId(address.productionId, step, 0);
 const begin = () => operations.beginOperation({ productionId: address.productionId, expectedRevision: 0, lease, logicalStepId: step, inputBindingDigest: `binding-${step}` });
 return { db, operations, action, operationId, begin };
}

async function assertNothingReserved(w: { readonly db: MemoryStateDatabase; readonly operationId: string }) {
 expect(await w.db.get(hostedOperationPath(ACCOUNT, w.operationId))).toBeNull();
 expect(await w.db.get(reservationPath(ACCOUNT, w.operationId))).toBeNull();
 expect(await readOperationLedger(w.db, ACCOUNT, address.productionId)).toEqual([]);
 expect((await w.db.get<Budget>(productionBudgetPath(ACCOUNT, address.productionId)))?.reservedMicros).toBe(0);
}

// The missing-price branch runs before provider selection; an empty ready selection lets this test isolate that branch.
async function admission(w: { readonly db: MemoryStateDatabase }, operationClass: OperationClass) {
 const input = {
  db: w.db, address, actionId, operationClass, payload: {},
  facts: { stationId: null },
  plan: { status: "ready", draft: { input: { requirements: { capabilities: [] }, maxOperationMicroUsd: 100, rule: { permitted: [], mode: "cheapest_eligible", fallback: false, estimates: false }, candidates: [], catalog: { kind: "consulted", entries: [] } } } },
  fence: { artifacts: "fixture", reviewSequence: null }, logicalStepId: `step-${operationClass}`, expectedOrdinal: 0,
  requestShape: null, requestFor: () => ({}), prepare: async () => { throw new Error("unexpected prepare"); }, quote: async () => null, clock: () => NOW,
 } as unknown as StudioAdmitInput<unknown, unknown>;
 return admitStudioRequest(input);
}

describe("media price authority by operation class", () => {
 for (const operationClass of mediaClasses) {
  for (const price of ["none", "legacy-null", "exhausted"] as const) {
   test(`${operationClass}: admission holds ${price} and writes no money records`, async () => {
    const w = await world(operationClass, price);
    const error = await admission(w, operationClass).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(StudioAdmissionHeld);
    expect((error as StudioAdmissionHeld).reason).toBe("spend_refused");
    await assertNothingReserved(w);
   });
  }
  test(`${operationClass}: a finite price too small for the quote refuses reservation`, async () => {
   const w = await world(operationClass, "partial");
   await expect(w.begin()).rejects.toBeInstanceOf(StudioCallBudgetExceeded);
   await assertNothingReserved(w);
   expect((await readStudioCallBudget(w.db, address, budgetId))?.committedMicros).toBe(1);
  });
  test(`${operationClass}: a finite price with room records the quoted maximum`, async () => {
   const w = await world(operationClass, "funded");
   const { operation, disposition } = await w.begin();
   expect(disposition).toBe("send");
   expect(operation.maximumMicros).toBe(quoteMicros);
   expect((await readStudioCallBudget(w.db, address, budgetId))?.committedMicros).toBe(quoteMicros);
   expect(await w.db.get(reservationPath(ACCOUNT, operation.id))).toMatchObject({ maximumMicros: quoteMicros });
   expect(await readOperationLedger(w.db, ACCOUNT, address.productionId)).toHaveLength(1);
  });
 }
});

test("a direct media begin without price is refused inside the reservation transaction", async () => {
 const w = await world("shot-still", "none");
 await expect(w.begin()).rejects.toBeInstanceOf(StudioConfirmedPriceRequired);
 await assertNothingReserved(w);
});

test("analysis can reserve without a call price, but an unknown class needs one", async () => {
 const w = await world("agent-authoring", "none");
 expect(studioSpendNeedsConfirmedPrice(address, "agent-authoring")).toBe(false);
 expect(studioSpendNeedsConfirmedPrice(address, undefined)).toBe(true);
 expect((await w.begin()).disposition).toBe("send");
 expect(await w.db.get(reservationPath(ACCOUNT, w.operationId))).toMatchObject({ maximumMicros: quoteMicros });
});

test("the shared library uses its fee instead of a call budget", async () => {
 const db = new MemoryStateDatabase(), library = studioLibraryAddress(ACCOUNT);
 expect(studioSpendNeedsConfirmedPrice(library, "still-edit")).toBe(false);
 expect(studioSpendNeedsConfirmedPrice(address, "still-edit")).toBe(true);
 await expect(db.transaction(async (tx) => { const commit = await prepareStudioCallBudgetCharge(tx, library, {}, quoteMicros, "still-edit"); commit(); })).resolves.toBeUndefined();
});

async function briefView(db: MemoryStateDatabase) {
 const stage = loadStudioStageRegistry().byId.brief;
 const { binding, source } = await readStageBinding(db, ADDRESS, stage);
 const callsHead = await readStageCallsHead(db, ADDRESS, stage.id), notesHead = await readStageNotesHead(db, ADDRESS, stage.id);
 const calls = await readStageCalls(db, ADDRESS, stage.id, callsHead), records = await readStageNotes(db, ADDRESS, stage.id, notesHead);
 const notes = noteStates(records, await readStageNoteSends(db, ADDRESS, stage.id, calls));
 const current = stageCallState(calls, binding.digest);
 const status = current === null ? { stamp: "waiting_human", word: "Waiting for you" } : current.call === "accept" ? { stamp: "passed", word: "Accepted" } : { stamp: "held", word: "Sent back" };
 return { stageId: stage.id, decisionStage: false, waiting: current === null, version: binding.artifacts.find((item) => item.artifactId === "brief")?.revision ?? null, binding, viewDigest: stageViewDigest({ binding, status, notes, current, decisionViewDigest: null }), fence: stageCallFence(binding, callsHead, notesHead, source) };
}

test("an unbounded stage call writes no budget; a priced call writes its ceiling", async () => {
 for (const ceiling of ["unbounded", 80] as const) {
  const db = await startedProduction(), view = await briefView(db);
  const { callId } = await recordStageCall(runtimeOver(db, null), ADDRESS, { person: OWNER, call: "accept", clientViewDigest: view.viewDigest, view, ceilingMicros: ceiling });
  const budget = await readStudioCallBudget(db, ADDRESS, studioCallBudgetId("stage_call", callId));
  if (ceiling === "unbounded") expect(budget).toBeNull();
  else expect(budget).toMatchObject({ ceilingMicros: 80, committedMicros: 0 });
 }
});

test("a library make reserves only after its fee is approved, without a call budget", async () => {
 const db = new MemoryStateDatabase(), library = studioLibraryAddress(ACCOUNT), owner = { kind: "person", accountId: ACCOUNT } as const;
 await ensureStudioLibrary(db, ACCOUNT);
 await recordSourceGrant(db, ACCOUNT, `sha256:${"a".repeat(64)}`, 0);
 await db.transaction(async (tx) => {
  tx.create("test-owner/current", { accountId: ACCOUNT, owner: true });
  tx.create(operationClassSettingsPath(ACCOUNT), { schemaVersion: 1, revision: 1, classes: { "still-edit": { maxOperationMicroUsd: 100 } } });
 });
 const input: StudioAssetGenerationRequestInput = {
  actor: owner, createToken: "fee-request", asset: { projectId: "own", type: "cast", key: "host" }, mode: "create", expectedBase: null, baseContent: null,
  content: { character: { role: "character", id: "host", name: "Host", visualIdentity: "A host in a blue coat." }, view: "front",
   draft: { kind: "image_edit", base: { artifactId: "source/reference/1", revision: 1, digest: `sha256:${"a".repeat(64)}`, mediaType: "image/png", durationSeconds: null }, instruction: "Change the light.", area: null },
   pin: null, requiredCapabilities: [], result: { summary: "Character reference", inputs: [] } }, attempt: 1, nowMs: NOW,
 };
 const request = await db.transaction(async (tx) => {
  const prepared = await prepareStudioAssetGenerationRequestInTransaction(tx, ACCOUNT, input, async (reader, accountId, actor) => {
   const standing = await reader.get<{ accountId: string; owner: boolean }>("test-owner/current");
   return standing?.owner === true && standing.accountId === accountId && actor.accountId === accountId;
  });
  const value = prepared.request;
  const payload = { format: STUDIO_MEDIA_ACTION_FORMAT, assetGenerationRequestId: value.requestId, assetRef: value.assetRef, scope: { kind: "project", id: value.assetRef.projectId }, unit: { kind: "asset", id: value.requestId }, stationId: null,
   operationClass: "still-edit", logicalStepId: value.logicalStepId, inputDigest: value.inputDigest, attempt: value.attempt, expectedOrdinal: 0,
   technique: "edit-by-note", draft: value.content.draft, pin: value.content.pin, requiredCapabilities: value.content.requiredCapabilities,
   result: { artifactId: value.resultArtifactId, type: "shot-still", ...value.content.result } };
  const action: Action = { id: value.actionId, productionId: library.productionId, kind: STUDIO_MEDIA_ACTION_KIND, paid: false, payload: payload as unknown as Action["payload"], fingerprint: "fixture", status: "running", epoch: 1, owner: "worker", claimId: "claim", expiresAtMs: NOW + 100_000, createdAtMs: NOW, updatedAtMs: NOW, result: null };
  prepared.commit();
  tx.create(hostedActionPath(ACCOUNT, value.actionId), action);
  tx.create(hostedActionOperationIndexPath(ACCOUNT, value.actionId), emptyActionOperationIndex(library.productionId, value.actionId));
  return value;
 });
 const transport = { endpointId: "fal.queue", url: "https://queue.fal.run/fal-ai/flux-pro/kontext", method: "POST", bodyDigest: "a".repeat(64) };
 const quote = { operationClass: "still-edit" as const, provider: "fal", model: "fal-ai/flux-pro/kontext", endpointId: transport.endpointId, requestDigest: operationInputDigest({ requestId: request.requestId, operation: "fixture" }), transportDigest: operationTransportDigest(transport), maximumMicros: 60, capMicros: 100, quoteSource: "provider_facts" as const, catalogRevision: "catalog", quotedAtMs: NOW };
 const fee = await db.transaction(async (tx) => {
  const prepared = await prepareStudioAssetFeeQuoteInTransaction(tx, ACCOUNT, { requestId: request.requestId, quote, expectedRevision: null });
  prepared.commit();
  return prepared.fee;
 });
 const operations = new OperationRepository(db, ACCOUNT, { clock: () => NOW, maxClockSkewMs: 0, authority: {
  quote: async () => ({ ...quote, credentialRevision: 1, quoteDigest: "trusted-quote", quoteKind: "bounded", scope: { kind: "project", id: request.assetRef.projectId } }),
  dispatch: async () => {}, cost: async () => ({ basis: "provider_billed", micros: 40, evidenceDigest: "evidence" }),
 } });
 const lease: Lease = { actionId: request.actionId, productionId: library.productionId, owner: "worker", claimId: "claim", epoch: 1, expiresAtMs: NOW + 100_000 };
 const begin = () => operations.beginOperation({ productionId: library.productionId, expectedRevision: 0, lease, logicalStepId: request.logicalStepId, inputBindingDigest: quote.requestDigest });
 const operationId = hostedOperationId(library.productionId, request.logicalStepId, 0);
 await expect(begin()).rejects.toThrow();
 expect(await db.get(reservationPath(ACCOUNT, operationId))).toBeNull();
 expect(await readOperationLedger(db, ACCOUNT, library.productionId)).toEqual([]);
 const challengeId = `approve_asset_fee-${fee.revision}`, actId = ownerActId(challengeId);
 await db.transaction(async (tx) => {
  const approval = { actionId: request.actionId, revision: fee.revision, maximumMicros: fee.quote.maximumMicros, actId, atMs: NOW };
  const prepared = await prepareStudioAssetFeeApprovalInTransaction(tx, ACCOUNT, approval);
  const subject = { actionId: approval.actionId, revision: approval.revision, maximumMicros: approval.maximumMicros };
  const boundState = { kind: "asset_fee", identity: fee.identity, revision: fee.revision, quote: fee.quote, approval: fee.approval, declined: fee.declined };
  tx.create(ownerActChallengePath(ACCOUNT, challengeId), { format: "owner-act-challenge-v1", actor: owner, act: { kind: "approve_asset_fee", ...subject }, boundState, createdAt: NOW - 1, expiresAt: NOW + 100_000 });
  tx.create(ownerActPath(ACCOUNT, actId), { format: "owner-act-v1", kind: "approve_asset_fee", actor: owner, credentialId: "test-passkey", challengeId, at: NOW, subject, before: boundState, after: { approval: prepared.fee.approval, declined: prepared.fee.declined }, evidence: null });
  tx.create(ownerActConsumedPath(ACCOUNT, challengeId), { consumedAt: NOW, credentialId: "test-passkey", actId });
  prepared.commit();
 });
 expect(studioSpendNeedsConfirmedPrice(library, "still-edit")).toBe(false);
 const admitted = await begin();
 expect(admitted.disposition).toBe("send");
 expect(await db.get(reservationPath(ACCOUNT, operationId))).toMatchObject({ maximumMicros: 60, feeApproval: { actionId: request.actionId, revision: 1 } });
 expect(await db.get(productionBudgetPath(ACCOUNT, library.productionId))).toBeNull();
});
