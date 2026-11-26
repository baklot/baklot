import { createHash } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { BudgetRepository, legacyAccountBudgetPath, productionBudgetPath, reservationPath, stationBudgetPath, type Budget, type Reservation } from "../../src/hosted/budget-state.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { appendOperationLedgerEntry, ledgerAmounts, type OperationLedgerLayer } from "../../src/hosted/operation-ledger.ts";
import { hostedOperationPath, hostedOperationId, operationInputDigest, operationTransportDigest, OperationRepository, reviewEstimateConsentDigest, verifyPendingMediaResultInTransaction, verifyPendingReviewResultInTransaction, type MediaEstimateConsent, type OperationAuthority, type OperationTransport, type ProviderOperation, type ReviewEstimateConsent } from "../../src/hosted/operation-state.ts";
import { hostedAccountKey, hostedActionPath, type Action, type Json, type Lease, type StateDatabase, type StateTransaction } from "../../src/hosted/production-state.ts";
import { STUDIO_LIBRARY_PRODUCTION_ID } from "../../src/hosted/studio/library.ts";
import { readStudioLedger } from "../../src/hosted/studio/provider-views.ts";
import { operationClassSettingsPath } from "../../src/hosted/operation-class-settings.ts";
import { emptyActionOperationIndex, hostedActionOperationIndexPath, prepareActionOperationMembership } from "../../src/hosted/operation-index.ts";
import { prepareStudioAssetGenerationRequestInTransaction, studioAssetGenerationSlotPath, type StudioAssetGenerationRequest, type StudioAssetGenerationRequestInput } from "../../src/hosted/studio/asset-generation-request.ts";
import { readStudioAssetFee, studioAssetFeePath, verifyStudioAssetFeeDeclineInTransaction, type StudioAssetFee, type StudioAssetFeeQuote } from "../../src/hosted/studio/asset-fee-record.ts";
import { prepareStudioAssetFeeApprovalInTransaction, prepareStudioAssetFeeDeclineInTransaction, prepareStudioAssetFeeQuoteInTransaction, prepareStudioFeeReservationInTransaction, verifyStudioAssetFeeHistoryInTransaction, verifyStudioFeeWriteOffInTransaction } from "../../src/hosted/studio/asset-fees.ts";
import { STUDIO_MEDIA_ACTION_FORMAT, STUDIO_MEDIA_ACTION_KIND } from "../../src/hosted/studio/kind.ts";
import { ensureStudioLibrary } from "../../src/hosted/studio/library.ts";
import { recordSourceGrant } from "./fixtures/source-grant.ts";
import { ownerActChallengePath, ownerActConsumedPath, ownerActId, ownerActPath } from "../../src/hosted/studio/owner-act-paths.ts";

const ACCOUNT = "fee-owner";
const LIBRARY = STUDIO_LIBRARY_PRODUCTION_ID;
const ACTION = "asset-action";
const pending = { schema: 1, basis: "pending" } as const;

function feeReservation(id: string, maximumMicros: number): Reservation {
 return { actionId: id, productionId: LIBRARY, maximumMicros, status: "reserved", actualMicros: null, settlementEvidence: null, accounting: pending, feeApproval: { actionId: ACTION, revision: 1 } };
}

function operation(id: string, productionId: string, maximumMicros: number): ProviderOperation {
 return { id, productionId, parentActionId: ACTION, logicalStepId: id, inputBindingDigest: "binding", provider: "provider", model: "model", credentialRevision: 1, requestDigest: "request", quoteDigest: "quote", maximumMicros, state: "unknown", dispatchNonce: "nonce", providerJobId: null, acknowledgementDigest: null, resultDigest: null, costEvidenceDigest: null, actualMicros: null, accounting: pending };
}

/** Refuses any budget access while allowing the accounting transaction's reservation reads and writes. */
function withoutBudgetAccess(db: StateDatabase): StateDatabase {
 const allowed = (path: string) => {
  if (path.endsWith("/accounting/budget") || path.includes("/stationBudgets/")) throw new Error(`unexpected budget access: ${path}`);
 };
 return {
  get: (path) => { allowed(path); return db.get(path); },
  listActions: (accountKey, productionId) => db.listActions(accountKey, productionId),
  transaction: (body) => db.transaction((tx) => body({
   get: <T>(path: string) => { allowed(path); return tx.get<T>(path); },
   create: (path, value) => { allowed(path); tx.create(path, value); },
   set: (path, value) => { allowed(path); tx.set(path, value); },
   delete: (path) => { allowed(path); tx.delete(path); },
  })),
 };
}

describe("fee-approved reservation accounting", () => {
 test("the ordinary reserve path refuses library work even if a budget document exists", async () => {
  const db = new MemoryStateDatabase(), guarded = withoutBudgetAccess(db), budget = new BudgetRepository(guarded, ACCOUNT);
  const path = productionBudgetPath(ACCOUNT, LIBRARY);
  const legacyBudget: Budget = { limitMicros: 1000, reservedMicros: 0, spentMicros: 0, breached: false, revision: 0 };
  await db.transaction(async (tx) => { tx.create(path, legacyBudget); });
  await expect(guarded.transaction((tx) => budget.reserveInTransaction(tx, LIBRARY, "operation", 60))).rejects.toThrow("shared-library work requires fee approval");
  expect(await db.get(path)).toEqual(legacyBudget);
  expect(await budget.getReservation("operation")).toBeNull();
 });

 test("a fee-only billed settlement and its replay touch only the reservation", async () => {
  const db = new MemoryStateDatabase();
  await db.transaction(async (tx) => { tx.create(reservationPath(ACCOUNT, "fee"), feeReservation("fee", 60)); });
  const budget = new BudgetRepository(withoutBudgetAccess(db), ACCOUNT);
  const observation = { basis: "provider_billed", micros: 40, evidenceDigest: "bill" } as const;
  const settled = await budget.account("fee", observation);
  expect(await budget.account("fee", observation)).toEqual(settled);
  expect(settled).toMatchObject({ status: "settled", actualMicros: 40, feeApproval: { actionId: ACTION, revision: 1 } });
  expect(ledgerAmounts(settled)).toEqual({ spentMicros: 40, reservedMicros: 0 });
  expect(await db.get(legacyAccountBudgetPath(ACCOUNT))).toBeNull();
  expect(await db.get(productionBudgetPath(ACCOUNT, LIBRARY))).toBeNull();
 });

 test("fee settlement still fences operation identity and accounting basis", async () => {
  const db = new MemoryStateDatabase(), guarded = withoutBudgetAccess(db), budget = new BudgetRepository(guarded, ACCOUNT);
  const reserved = feeReservation("fee", 60);
  await db.transaction(async (tx) => { tx.create(reservationPath(ACCOUNT, "fee"), reserved); });
  const original = operation("fee", LIBRARY, 60);
  const observation = { basis: "provider_billed", micros: 40, evidenceDigest: "bill" } as const;
  for (const changed of [
   { ...original, id: "other" },
   { ...original, productionId: "other" },
   { ...original, maximumMicros: 61 },
   { ...original, parentActionId: "another-action" },
   { ...original, accounting: { schema: 1, basis: "provider_billed", priorMetered: null } as const },
  ]) {
   await expect(guarded.transaction((tx) => budget.accountInTransaction(tx, "fee", observation, changed))).rejects.toThrow();
   expect(await budget.getReservation("fee")).toEqual(reserved);
  }
  await guarded.transaction((tx) => budget.accountInTransaction(tx, "fee", observation, original));
  expect(await budget.getReservation("fee")).toMatchObject({ status: "settled", actualMicros: 40 });
 });

 test("a late overrun is recorded once on the fee reservation, without a budget or a promised invoice cap", async () => {
  const db = new MemoryStateDatabase();
  await db.transaction(async (tx) => { tx.create(reservationPath(ACCOUNT, "fee"), feeReservation("fee", 60)); });
  const budget = new BudgetRepository(withoutBudgetAccess(db), ACCOUNT);
  const metered = await budget.account("fee", { basis: "metered_list_price", micros: 30, evidenceDigest: "usage" });
  expect(metered.actualMicros).toBeNull();
  expect(ledgerAmounts(metered)).toEqual({ spentMicros: 30, reservedMicros: 0 });
  const bill = { basis: "provider_billed", micros: 70, evidenceDigest: "bill-overrun" } as const;
  const settled = await budget.account("fee", bill);
  expect(await budget.account("fee", bill)).toEqual(settled);
  expect(settled).toMatchObject({ status: "settled", actualMicros: 70, maximumMicros: 60, accounting: { basis: "provider_billed", priorMetered: { micros: 30, evidenceDigest: "usage" } } });
  expect(ledgerAmounts(settled)).toEqual({ spentMicros: 70, reservedMicros: 0 });
  await db.transaction(async (tx) => {
   const append = await appendOperationLedgerEntry(tx, ACCOUNT, LIBRARY, { operationId: "fee", actionId: ACTION, operationClass: "still-edit", stationId: null, createdAtMs: 1 });
   tx.create(hostedOperationPath(ACCOUNT, "fee"), { ...operation("fee", LIBRARY, 60), state: "settled", actualMicros: 70, costEvidenceDigest: "bill-overrun", accounting: settled.accounting });
   append.commit();
  });
  const ledger = await readStudioLedger(withoutBudgetAccess(db), { accountId: ACCOUNT, productionId: LIBRARY });
  expect(ledger.rows).toHaveLength(1);
  expect(ledger.rows[0]).toMatchObject({ maximumMicros: 60, spentMicros: 70, reservedMicros: 0, overrun: true });
  expect(await db.get(legacyAccountBudgetPath(ACCOUNT))).toBeNull();
  expect(await db.get(productionBudgetPath(ACCOUNT, LIBRARY))).toBeNull();
 });

 test("a fee-only write-off does not read or write any budget", async () => {
  const db = new MemoryStateDatabase(), guarded = withoutBudgetAccess(db), budget = new BudgetRepository(guarded, ACCOUNT);
  await db.transaction(async (tx) => { tx.create(reservationPath(ACCOUNT, "fee"), feeReservation("fee", 60)); });
  const items = [{ operation: operation("fee", LIBRARY, 60), evidenceDigest: "fee-writeoff" }];
  await expect(guarded.transaction((tx) => budget.prepareOwnerWriteOffManyInTransaction(tx, [{ ...items[0]!, operation: { ...items[0]!.operation, parentActionId: "other" } }]))).rejects.toThrow("reservation does not match operation identity");
  expect(await budget.getReservation("fee")).toEqual(feeReservation("fee", 60));
  await guarded.transaction(async (tx) => { const prepared = await budget.prepareOwnerWriteOffManyInTransaction(tx, items); prepared.commit(); });
  expect(await budget.getReservation("fee")).toMatchObject({ status: "settled", actualMicros: 60, accounting: { basis: "owner_write_off" } });
  await expect(guarded.transaction((tx) => budget.prepareOwnerWriteOffManyInTransaction(tx, items))).rejects.toThrow();
  expect(await db.get(legacyAccountBudgetPath(ACCOUNT))).toBeNull();
  expect(await db.get(productionBudgetPath(ACCOUNT, LIBRARY))).toBeNull();
 });

 test("a mixed write-off changes the legacy and production budgets only for their own holds", async () => {
  const db = new MemoryStateDatabase(), budget = new BudgetRepository(db, ACCOUNT);
  const accountPath = legacyAccountBudgetPath(ACCOUNT), filmPath = productionBudgetPath(ACCOUNT, "film"), stationPath = stationBudgetPath(ACCOUNT, "film", "takes");
  await db.transaction(async (tx) => {
   tx.create(accountPath, { limitMicros: 500, reservedMicros: 60, spentMicros: 0, breached: false, revision: 1 });
   tx.create(filmPath, { limitMicros: 500, reservedMicros: 100, spentMicros: 0, breached: false, revision: 2 });
   tx.create(stationPath, { limitMicros: 500, reservedMicros: 60, spentMicros: 0, breached: false, revision: 1 });
   tx.create(reservationPath(ACCOUNT, "old"), { actionId: "old", productionId: "film", maximumMicros: 60, stationId: "takes", status: "reserved", actualMicros: null, settlementEvidence: null, accounting: pending });
   tx.create(reservationPath(ACCOUNT, "new"), { actionId: "new", productionId: "film", maximumMicros: 40, status: "reserved", actualMicros: null, settlementEvidence: null, accounting: pending, productionOnly: true });
   tx.create(reservationPath(ACCOUNT, "fee"), feeReservation("fee", 30));
  });
  const items = [operation("old", "film", 60), operation("new", "film", 40), operation("fee", LIBRARY, 30)].map((op) => ({ operation: op, evidenceDigest: `${op.id}-writeoff` }));
  await db.transaction(async (tx) => { const prepared = await budget.prepareOwnerWriteOffManyInTransaction(tx, items); prepared.commit(); });
  expect(await db.get(accountPath)).toMatchObject({ reservedMicros: 0, spentMicros: 60, revision: 2 });
  expect(await db.get(filmPath)).toMatchObject({ reservedMicros: 0, spentMicros: 100, revision: 4 });
  expect(await db.get(stationPath)).toMatchObject({ reservedMicros: 0, spentMicros: 60, revision: 2 });
  expect(await budget.getReservation("fee")).toMatchObject({ status: "settled", actualMicros: 30, accounting: { basis: "owner_write_off" } });
  expect(await db.get(productionBudgetPath(ACCOUNT, LIBRARY))).toBeNull();
  await expect(db.transaction((tx) => budget.prepareOwnerWriteOffManyInTransaction(tx, items))).rejects.toThrow();
  expect(await db.get(accountPath)).toMatchObject({ reservedMicros: 0, spentMicros: 60, revision: 2 });
 });

 test("malformed, ambiguous and non-library fee classifications refuse without touching budgets", async () => {
  const db = new MemoryStateDatabase(), budget = new BudgetRepository(withoutBudgetAccess(db), ACCOUNT);
  const valid = feeReservation("bad", 60);
  const variants: unknown[] = [
   42, [],
   { ...valid, feeApproval: null }, { ...valid, feeApproval: false }, { ...valid, feeApproval: undefined },
   { ...valid, feeApproval: { actionId: ACTION, revision: 0 } },
   { ...valid, feeApproval: { actionId: " ", revision: 1 } },
   { ...valid, feeApproval: { actionId: ACTION, revision: 1.5 } },
   { ...valid, feeApproval: { actionId: ACTION, revision: 1, extra: true } },
   { ...valid, productionOnly: true }, { ...valid, productionOnly: false }, { ...valid, productionOnly: undefined },
   { actionId: "bad", productionId: LIBRARY, maximumMicros: 60, status: "reserved", actualMicros: null, settlementEvidence: null, accounting: pending, productionOnly: true },
   { ...valid, productionId: "film" }, { ...valid, stationId: "takes" },
  ];
  for (const value of variants) {
   await db.transaction(async (tx) => { tx.set(reservationPath(ACCOUNT, "bad"), value); });
   await expect(budget.account("bad", { basis: "provider_billed", micros: 40, evidenceDigest: "bill" })).rejects.toThrow("invalid reservation budget classification");
   await expect(withoutBudgetAccess(db).transaction((tx) => budget.prepareOwnerWriteOffManyInTransaction(tx, [{ operation: operation("bad", LIBRARY, 60), evidenceDigest: "writeoff" }]))).rejects.toThrow("invalid reservation budget classification");
   expect(await db.get(reservationPath(ACCOUNT, "bad"))).toEqual(value);
  }
 });
});

describe("pending result fee reservations", () => {
 test("media accepts an exact fee reservation without any budget, but rejects a different action", async () => {
  const db = new MemoryStateDatabase(), id = `operation-${"a".repeat(64)}`, outputDigest = `sha256:${"d".repeat(64)}`;
  const consent: MediaEstimateConsent = { version: 1, accountId: ACCOUNT, productionId: LIBRARY, actionId: ACTION, operation: "score", capability: "music", settingsRevision: 1, settingsDigest: "settings", credentialRevision: 1, provider: "kie.music", model: "model", requestDigest: "request", transportDigest: "wire", maximumMicros: 60, allowEstimatedQuotes: true, estimateDigest: "quote" };
  const op: ProviderOperation = { ...operation(id, LIBRARY, 60), logicalStepId: "score", inputBindingDigest: "request", provider: consent.provider, model: consent.model, requestDigest: consent.requestDigest, transportDigest: consent.transportDigest, quoteDigest: consent.estimateDigest, quoteKind: "estimate", estimateConsent: consent, state: "result_ready", dispatchConsumed: true, providerJobId: "job", resultDigest: outputDigest };
  await db.transaction(async (tx) => { tx.create(hostedOperationPath(ACCOUNT, id), op); tx.create(reservationPath(ACCOUNT, id), feeReservation(id, 60)); });
  const input = { accountId: ACCOUNT, productionId: LIBRARY, actionId: ACTION, unitType: "score", operationId: id, outputDigest };
  await withoutBudgetAccess(db).transaction((tx) => verifyPendingMediaResultInTransaction(tx, input));
  await db.transaction(async (tx) => { tx.set(reservationPath(ACCOUNT, id), { ...feeReservation(id, 60), feeApproval: { actionId: "other", revision: 1 } }); });
  await expect(withoutBudgetAccess(db).transaction((tx) => verifyPendingMediaResultInTransaction(tx, input))).rejects.toThrow("pending media reservation unavailable");
 });

 test("review pending-result verification also uses the fee reservation rather than a production budget", async () => {
  const db = new MemoryStateDatabase(), id = `operation-${"b".repeat(64)}`, subtype = "plan-assessment";
  const body = '{"outcome":"pass"}';
  const receipt = Buffer.from(JSON.stringify({ id: "response-1", model: "model", status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: body }] }] })).toString("base64");
  const response = { body, receipt, providerJobId: "response-1" };
  const resultDigest = `sha256:${createHash("sha256").update(JSON.stringify(response)).digest("hex")}`;
  const consent: ReviewEstimateConsent = { version: 1, accountId: ACCOUNT, productionId: LIBRARY, actionId: ACTION, operation: "model_review", subtype, settingsRevision: 1, settingsDigest: "settings", credentialRevision: 1, provider: "openai.responses", model: "model", requestDigest: "request", transportDigest: "wire", maximumMicros: 60, allowEstimatedQuotes: true, pricingEvidenceDigest: "price", countEvidenceDigest: "count", modelFactsDigest: "facts" };
  const op: ProviderOperation = { ...operation(id, LIBRARY, 60), logicalStepId: "review", inputBindingDigest: "request", provider: consent.provider, model: consent.model, requestDigest: consent.requestDigest, transportDigest: consent.transportDigest, quoteDigest: reviewEstimateConsentDigest(consent), quoteKind: "estimate", estimateConsent: consent, state: "result_ready", dispatchConsumed: true, providerJobId: "response-1", resultDigest };
  const responsePath = `hostedAccounts/${hostedAccountKey(ACCOUNT)}/reviewResponses/${Buffer.from(id).toString("base64url")}`;
  await db.transaction(async (tx) => { tx.create(hostedOperationPath(ACCOUNT, id), op); tx.create(reservationPath(ACCOUNT, id), feeReservation(id, 60)); tx.create(responsePath, { operationId: id, nonce: "nonce", digest: resultDigest, response }); });
  const input = { accountId: ACCOUNT, productionId: LIBRARY, actionId: ACTION, subtype, operationId: id, resultDigest, requestDigest: "request" };
  await withoutBudgetAccess(db).transaction((tx: StateTransaction) => verifyPendingReviewResultInTransaction(tx, input));
  await db.transaction(async (tx) => { tx.set(reservationPath(ACCOUNT, id), { ...feeReservation(id, 60), feeApproval: { actionId: "other", revision: 1 } }); });
  await expect(withoutBudgetAccess(db).transaction((tx) => verifyPendingReviewResultInTransaction(tx, input))).rejects.toThrow("pending review reservation unavailable");
 });
});

const FEE_NOW = 1_000_000;
const FEE_OWNER = { kind: "person", accountId: ACCOUNT } as const;

interface FeeHarness {
 readonly db: MemoryStateDatabase;
 readonly request: StudioAssetGenerationRequest;
 readonly quote: StudioAssetFeeQuote;
 readonly transport: OperationTransport;
 readonly operations: OperationRepository;
 readonly lease: Lease;
 readonly operationId: string;
 setQuote(value: StudioAssetFeeQuote): void;
 setScope(value: OperationLedgerLayer): void;
 setCostBasis(value: "provider_billed" | "metered_list_price"): void;
 dispatchChecks(): number;
}

async function feeWorld(): Promise<FeeHarness> {
 const db = new MemoryStateDatabase();
 await ensureStudioLibrary(db, ACCOUNT);
 await recordSourceGrant(db, ACCOUNT, `sha256:${"a".repeat(64)}`, 0);
 await db.transaction(async (tx) => {
  tx.create("test-owner/current", { accountId: ACCOUNT, owner: true });
  tx.create(operationClassSettingsPath(ACCOUNT), { schemaVersion: 1, revision: 1, classes: { "still-edit": { maxOperationMicroUsd: 100 } } });
 });
 const input: StudioAssetGenerationRequestInput = {
  actor: FEE_OWNER, createToken: "fee-request", asset: { projectId: "own", type: "cast", key: "host" }, mode: "create", expectedBase: null, baseContent: null,
  content: {
   character: { role: "character", id: "host", name: "Host", visualIdentity: "A host in a blue coat." },
   view: "front", draft: { kind: "image_edit", base: { artifactId: "source/reference/1", revision: 1, digest: `sha256:${"a".repeat(64)}`, mediaType: "image/png", durationSeconds: null }, instruction: "Change the light.", area: null },
   pin: null, requiredCapabilities: [], result: { summary: "Character reference", inputs: [] },
  }, attempt: 1, nowMs: FEE_NOW,
 };
 const request = await db.transaction(async (tx) => {
  const prepared = await prepareStudioAssetGenerationRequestInTransaction(tx, ACCOUNT, input, async (reader, accountId, actor) => {
   const standing = await reader.get<{ accountId: string; owner: boolean }>("test-owner/current");
   return standing?.owner === true && standing.accountId === accountId && actor.accountId === accountId;
  });
  const value = prepared.request;
  const payload = {
   format: STUDIO_MEDIA_ACTION_FORMAT, assetGenerationRequestId: value.requestId, assetRef: value.assetRef,
   scope: { kind: "project", id: value.assetRef.projectId }, unit: { kind: "asset", id: value.requestId }, stationId: null,
   operationClass: "still-edit", logicalStepId: value.logicalStepId, inputDigest: value.inputDigest, attempt: value.attempt, expectedOrdinal: 0,
   technique: "edit-by-note", draft: value.content.draft, pin: value.content.pin, requiredCapabilities: value.content.requiredCapabilities,
   result: { artifactId: value.resultArtifactId, type: "shot-still", ...value.content.result },
  };
  const action: Action = { id: value.actionId, productionId: LIBRARY, kind: STUDIO_MEDIA_ACTION_KIND, paid: false, payload: payload as unknown as Json, fingerprint: "fixture", status: "running", epoch: 1, owner: "worker", claimId: "claim", expiresAtMs: FEE_NOW + 100_000, createdAtMs: FEE_NOW, updatedAtMs: FEE_NOW, result: null };
  prepared.commit();
  tx.create(hostedActionPath(ACCOUNT, value.actionId), action);
  tx.create(hostedActionOperationIndexPath(ACCOUNT, value.actionId), emptyActionOperationIndex(LIBRARY, value.actionId));
  return value;
 });
 const transport = { endpointId: "fal.queue", url: "https://queue.fal.run/fal-ai/flux-pro/kontext", method: "POST", bodyDigest: "a".repeat(64) };
 const quote: StudioAssetFeeQuote = { operationClass: "still-edit", provider: "fal", model: "fal-ai/flux-pro/kontext", endpointId: transport.endpointId, requestDigest: operationInputDigest({ requestId: request.requestId, operation: "fixture" }), transportDigest: operationTransportDigest(transport), maximumMicros: 60, capMicros: 100, quoteSource: "provider_facts", catalogRevision: "catalog", quotedAtMs: FEE_NOW };
 let nextQuote = quote, dispatchChecks = 0;
 let nextScope: OperationLedgerLayer = { kind: "project", id: request.assetRef.projectId };
 let costBasis: "provider_billed" | "metered_list_price" = "provider_billed";
 const authority: OperationAuthority = {
  quote: async () => ({ ...nextQuote, credentialRevision: 1, quoteDigest: "trusted-quote", quoteKind: "bounded", scope: nextScope }),
  dispatch: async () => { dispatchChecks++; },
  cost: async (_tx, _operation, evidenceDigest) => ({ basis: costBasis, micros: 40, evidenceDigest }),
 };
 const operations = new OperationRepository(withoutBudgetAccess(db), ACCOUNT, { maxClockSkewMs: 0, clock: () => FEE_NOW, authority });
 const lease: Lease = { actionId: request.actionId, productionId: LIBRARY, owner: "worker", claimId: "claim", epoch: 1, expiresAtMs: FEE_NOW + 100_000 };
 const operationId = hostedOperationId(LIBRARY, request.logicalStepId, 0);
 return { db, request, quote, transport, operations, lease, operationId, setQuote(value: StudioAssetFeeQuote) { nextQuote = value; }, setScope(value: OperationLedgerLayer) { nextScope = value; }, setCostBasis(value: "provider_billed" | "metered_list_price") { costBasis = value; }, dispatchChecks: () => dispatchChecks };
}

async function saveQuote(h: FeeHarness, quote = h.quote, expectedRevision: number | null = null): Promise<StudioAssetFee> {
 const previous = await readStudioAssetFee(h.db, ACCOUNT, h.request.actionId);
 const membership = previous && previous.historyOperationIds.length > 0 ? await prepareActionOperationMembership(h.db, ACCOUNT, LIBRARY, h.request.actionId) : undefined;
 return h.db.transaction(async (tx) => {
  const prepared = await prepareStudioAssetFeeQuoteInTransaction(tx, ACCOUNT, { requestId: h.request.requestId, quote, expectedRevision, ...(membership === undefined ? {} : { membership }) });
  prepared.commit();
  return prepared.fee;
 });
}

/** Writes only test fixtures for the passkey record; S6 exercises the real owner-act writer. */
async function decideFee(h: FeeHarness, fee: StudioAssetFee, kind: "approve_asset_fee" | "decline_asset_fee", receipt = true): Promise<StudioAssetFee> {
 const challengeId = `${kind}-${fee.revision}`, actId = ownerActId(challengeId);
 const membership = fee.historyOperationIds.length > 0 ? await prepareActionOperationMembership(h.db, ACCOUNT, LIBRARY, h.request.actionId) : undefined;
 const input = { actionId: h.request.actionId, revision: fee.revision, maximumMicros: fee.quote.maximumMicros, actId, atMs: FEE_NOW, ...(membership === undefined ? {} : { membership }) };
 return h.db.transaction(async (tx) => {
  const prepared = kind === "approve_asset_fee"
   ? await prepareStudioAssetFeeApprovalInTransaction(tx, ACCOUNT, input)
   : await prepareStudioAssetFeeDeclineInTransaction(tx, ACCOUNT, input);
  if (receipt) {
   const subject = { actionId: input.actionId, revision: input.revision, maximumMicros: input.maximumMicros };
   const act = { kind, ...subject };
   const boundState = { kind: "asset_fee", identity: fee.identity, revision: fee.revision, quote: fee.quote, approval: fee.approval, declined: fee.declined };
   tx.create(ownerActChallengePath(ACCOUNT, challengeId), { format: "owner-act-challenge-v1", actor: FEE_OWNER, act, boundState, createdAt: FEE_NOW - 1, expiresAt: FEE_NOW + 100_000 });
   tx.create(ownerActPath(ACCOUNT, actId), { format: "owner-act-v1", kind, actor: FEE_OWNER, credentialId: "test-passkey", challengeId, at: FEE_NOW, subject, before: boundState, after: { approval: prepared.fee.approval, declined: prepared.fee.declined }, evidence: null });
   tx.create(ownerActConsumedPath(ACCOUNT, challengeId), { consumedAt: FEE_NOW, credentialId: "test-passkey", actId });
  }
  prepared.commit();
  return prepared.fee;
 });
}

function beginFee(h: FeeHarness) {
 return h.operations.beginOperation({ productionId: LIBRARY, expectedRevision: 0, lease: h.lease, logicalStepId: h.request.logicalStepId, inputBindingDigest: h.quote.requestDigest });
}

describe("fee authorization against real request and owner records", () => {
 test("an approval-shaped fee without the consumed owner act cannot reserve", async () => {
  const h = await feeWorld(), fee = await saveQuote(h);
  await decideFee(h, fee, "approve_asset_fee", false);
  await expect(beginFee(h)).rejects.toThrow("asset fee owner decision unavailable");
  expect(await h.operations.getOperation(h.operationId)).toBeNull();
  expect(await h.db.get(reservationPath(ACCOUNT, h.operationId))).toBeNull();
  expect((await readStudioLedger(withoutBudgetAccess(h.db), { accountId: ACCOUNT, productionId: LIBRARY })).rows).toEqual([]);
 });

 test("forged owner acts, challenges or consumptions cannot authorize a fee", async () => {
  for (const change of ["actor", "subject", "consumed", "challenge-actor", "challenge-bound", "act-before", "act-after"] as const) {
   const h = await feeWorld(), fee = await saveQuote(h);
   await decideFee(h, fee, "approve_asset_fee");
   const challengeId = `approve_asset_fee-${fee.revision}`, actId = ownerActId(challengeId);
   await h.db.transaction(async (tx) => {
    const actPath = ownerActPath(ACCOUNT, actId), consumedPath = ownerActConsumedPath(ACCOUNT, challengeId), challengePath = ownerActChallengePath(ACCOUNT, challengeId);
    const act = await tx.get<Record<string, unknown>>(actPath);
    const consumed = await tx.get<Record<string, unknown>>(consumedPath);
    const challenge = await tx.get<Record<string, unknown>>(challengePath);
    if (!act || !consumed || !challenge) throw new Error("owner receipt missing");
    if (change === "actor") tx.set(actPath, { ...act, actor: { kind: "person", accountId: "other" } });
    if (change === "subject") tx.set(actPath, { ...act, subject: { actionId: h.request.actionId, revision: fee.revision, maximumMicros: 1 } });
    if (change === "act-before") tx.set(actPath, { ...act, before: { kind: "asset_fee", revision: fee.revision } });
    if (change === "act-after") tx.set(actPath, { ...act, after: { approval: null, declined: null } });
    if (change === "consumed") tx.set(consumedPath, { ...consumed, credentialId: "different" });
    if (change === "challenge-actor") tx.set(challengePath, { ...challenge, actor: { kind: "person", accountId: "other" } });
    if (change === "challenge-bound") tx.set(challengePath, { ...challenge, boundState: { kind: "asset_fee", identity: fee.identity, revision: fee.revision, quote: { ...fee.quote, model: "other" } } });
   });
   await expect(beginFee(h)).rejects.toThrow("asset fee owner decision unavailable");
   expect(await h.db.get(reservationPath(ACCOUNT, h.operationId))).toBeNull();
  }
 });

 test("a genuine request and consumed owner decision reserve and consume exactly once without budgets", async () => {
  const h = await feeWorld(), fee = await saveQuote(h);
  await decideFee(h, fee, "approve_asset_fee");
  const first = await beginFee(h), replay = await beginFee(h);
  expect(replay.operation.id).toBe(first.operation.id);
  expect(first.disposition).toBe("send");
  expect(await h.db.get(reservationPath(ACCOUNT, first.operation.id))).toMatchObject({ productionId: LIBRARY, maximumMicros: 60, feeApproval: { actionId: h.request.actionId, revision: 1 } });
  expect(await readStudioAssetFee(h.db, ACCOUNT, h.request.actionId)).toMatchObject({ historyOperationIds: [first.operation.id], approval: { operationIds: [first.operation.id] } });
  const permit = await h.operations.authorizeDispatch({ operationId: first.operation.id, productionId: LIBRARY, expectedRevision: 0, lease: h.lease });
  await h.operations.consumeDispatch({ permit, productionId: LIBRARY, expectedRevision: 0, lease: h.lease, transport: h.transport });
  await expect(h.operations.consumeDispatch({ permit, productionId: LIBRARY, expectedRevision: 0, lease: h.lease, transport: h.transport })).rejects.toThrow("dispatch permit unavailable");
  expect((await h.operations.getOperation(first.operation.id))?.dispatchConsumed).toBe(true);
  expect(h.dispatchChecks()).toBe(2);
  expect(await h.db.get(legacyAccountBudgetPath(ACCOUNT))).toBeNull();
  expect(await h.db.get(productionBudgetPath(ACCOUNT, LIBRARY))).toBeNull();
 });

 test("concurrent admissions for the same approved action cannot reserve twice", async () => {
  const h = await feeWorld(), quoted = await saveQuote(h);
  await decideFee(h, quoted, "approve_asset_fee");
  const results = await Promise.allSettled([beginFee(h), beginFee(h)]);
  expect(results.some((result) => result.status === "fulfilled")).toBe(true);
  const successes = results.filter((result) => result.status === "fulfilled");
  expect(successes.every((result) => result.value.operation.id === h.operationId)).toBe(true);
  expect(await h.db.get(reservationPath(ACCOUNT, h.operationId))).toMatchObject({ status: "reserved", maximumMicros: 60 });
  expect(await readStudioAssetFee(h.db, ACCOUNT, h.request.actionId)).toMatchObject({ historyOperationIds: [h.operationId], approval: { operationIds: [h.operationId] } });
  expect((await readStudioLedger(withoutBudgetAccess(h.db), { accountId: ACCOUNT, productionId: LIBRARY })).rows).toHaveLength(1);
 });

 test("an indexed operation missing from its approval cannot be dispatched", async () => {
  const h = await feeWorld(), quoted = await saveQuote(h);
  await decideFee(h, quoted, "approve_asset_fee");
  const admitted = await beginFee(h);
  const valid = await readStudioAssetFee(h.db, ACCOUNT, h.request.actionId);
  expect(valid).toMatchObject({ historyOperationIds: [admitted.operation.id], approval: { operationIds: [admitted.operation.id] } });
  await h.db.transaction(async (tx) => {
   const path = studioAssetFeePath(ACCOUNT, h.request.actionId), fee = await tx.get<StudioAssetFee>(path);
   if (!fee?.approval) throw new Error("fee missing");
   tx.set(path, { ...fee, approval: { ...fee.approval, operationIds: [] } });
  });
  const membership = await prepareActionOperationMembership(h.db, ACCOUNT, LIBRARY, h.request.actionId);
  await expect(h.db.transaction((tx) => verifyStudioAssetFeeHistoryInTransaction(tx, ACCOUNT, { actionId: h.request.actionId, membership }))).rejects.toThrow("asset fee reservation mismatch");
  await expect(h.operations.authorizeDispatch({ operationId: admitted.operation.id, productionId: LIBRARY, expectedRevision: 0, lease: h.lease })).rejects.toThrow("asset fee operation is not approved");
  expect((await h.operations.getOperation(admitted.operation.id))?.state).toBe("reserved");
  expect(await h.db.get(reservationPath(ACCOUNT, admitted.operation.id))).toMatchObject({ status: "reserved", maximumMicros: 60 });
  expect(await h.operations.getOperation(hostedOperationId(LIBRARY, h.request.logicalStepId, 1))).toBeNull();
  expect(await h.db.get(reservationPath(ACCOUNT, hostedOperationId(LIBRARY, h.request.logicalStepId, 1)))).toBeNull();
  expect(h.dispatchChecks()).toBe(0);
 });

 test("omitted indexed history cannot hide an approved unknown liability or trigger a resend", async () => {
  const h = await feeWorld(), quoted = await saveQuote(h);
  await decideFee(h, quoted, "approve_asset_fee");
  h.setQuote({ ...h.quote, maximumMicros: 40 });
  const first = await beginFee(h);
  await h.operations.cancelReservedOperation(first.operation.id, { reason: "catalog_changed" });
  await h.db.transaction(async (tx) => {
   const path = hostedActionPath(ACCOUNT, h.request.actionId), action = await tx.get<Action>(path);
   const payload = action?.payload;
   if (!action || !payload || typeof payload !== "object" || Array.isArray(payload)) throw new Error("media action missing");
   tx.set(path, { ...action, payload: { ...payload, expectedOrdinal: 1 } });
  });
  h.setQuote(h.quote);
  const admitted = await beginFee(h);
  const permit = await h.operations.authorizeDispatch({ operationId: admitted.operation.id, productionId: LIBRARY, expectedRevision: 0, lease: h.lease });
  await h.operations.consumeDispatch({ permit, productionId: LIBRARY, expectedRevision: 0, lease: h.lease, transport: h.transport });
  await h.operations.markUnknown(permit);
  const valid = await readStudioAssetFee(h.db, ACCOUNT, h.request.actionId);
  expect(valid).toMatchObject({ historyOperationIds: [first.operation.id, admitted.operation.id], approval: { operationIds: [first.operation.id, admitted.operation.id] } });
  const membership = await prepareActionOperationMembership(h.db, ACCOUNT, LIBRARY, h.request.actionId);
  await expect(h.db.transaction((tx) => verifyStudioAssetFeeHistoryInTransaction(tx, ACCOUNT, { actionId: h.request.actionId }))).rejects.toThrow("asset fee operation history unavailable");
  await expect(h.db.transaction((tx) => verifyStudioAssetFeeHistoryInTransaction(tx, ACCOUNT, { actionId: h.request.actionId, membership }))).rejects.toThrow("an earlier request may have been submitted");
  await h.db.transaction(async (tx) => {
   const path = studioAssetFeePath(ACCOUNT, h.request.actionId), fee = await tx.get<StudioAssetFee>(path);
   if (!fee?.approval) throw new Error("fee missing");
   tx.set(path, { ...fee, historyOperationIds: [admitted.operation.id], approval: { ...fee.approval, operationIds: [admitted.operation.id] } });
  });
  expect(await readStudioAssetFee(h.db, ACCOUNT, h.request.actionId)).toMatchObject({ approval: { operationIds: [admitted.operation.id] } });
  await expect(h.db.transaction((tx) => verifyStudioAssetFeeHistoryInTransaction(tx, ACCOUNT, { actionId: h.request.actionId, membership }))).rejects.toThrow("asset fee operation history moved");
  expect((await beginFee(h)).disposition).toBe("held");
  expect(await h.operations.getOperation(admitted.operation.id)).toMatchObject({ state: "unknown", dispatchConsumed: true });
  expect(await h.db.get(reservationPath(ACCOUNT, admitted.operation.id))).toMatchObject({ status: "reserved", maximumMicros: 60 });
  const nextId = hostedOperationId(LIBRARY, h.request.logicalStepId, 2);
  expect(await h.operations.getOperation(nextId)).toBeNull();
  expect(await h.db.get(reservationPath(ACCOUNT, nextId))).toBeNull();
  expect((await readStudioLedger(withoutBudgetAccess(h.db), { accountId: ACCOUNT, productionId: LIBRARY })).rows).toHaveLength(2);
  expect(h.dispatchChecks()).toBe(2);
 });

 test("changed priced identity or a higher maximum is refused before reservation", async () => {
  for (const changed of [
   { provider: "other" }, { model: "other" }, { endpointId: "other.endpoint" },
   { requestDigest: "b".repeat(64) }, { transportDigest: "c".repeat(64) },
   { quoteSource: "provider_quote" as const }, { catalogRevision: "other" }, { maximumMicros: 61 },
  ]) {
   const h = await feeWorld(), fee = await saveQuote(h);
   await decideFee(h, fee, "approve_asset_fee");
   h.setQuote({ ...h.quote, ...changed });
   await expect(beginFee(h)).rejects.toThrow("asset fee priced request changed");
   expect(await h.operations.getOperation(h.operationId)).toBeNull();
   expect(await h.db.get(reservationPath(ACCOUNT, h.operationId))).toBeNull();
   expect(h.dispatchChecks()).toBe(0);
  }
 });

 test("a quote cannot attribute an approved asset to another project", async () => {
  const h = await feeWorld(), fee = await saveQuote(h);
  await decideFee(h, fee, "approve_asset_fee");
  h.setScope({ kind: "project", id: "other" });
  await expect(beginFee(h)).rejects.toThrow("asset fee priced request changed");
  expect(await h.db.get(reservationPath(ACCOUNT, h.operationId))).toBeNull();
  expect((await readStudioLedger(withoutBudgetAccess(h.db), { accountId: ACCOUNT, productionId: LIBRARY })).rows).toEqual([]);
 });

 test("a lower quote under the same approved identity is admitted under the existing ceiling", async () => {
  const h = await feeWorld(), fee = await saveQuote(h);
  await decideFee(h, fee, "approve_asset_fee");
  h.setQuote({ ...h.quote, maximumMicros: 40 });
  const admitted = await beginFee(h);
  expect(admitted.operation.maximumMicros).toBe(40);
  expect(await readStudioAssetFee(h.db, ACCOUNT, h.request.actionId)).toMatchObject({ revision: 1, approval: { maximumMicros: 60 } });
 });

 test("a proven non-submission can re-admit once under the same approval and preserves history", async () => {
  const h = await feeWorld(), fee = await saveQuote(h);
  await decideFee(h, fee, "approve_asset_fee");
  h.setQuote({ ...h.quote, maximumMicros: 40 });
  const first = await beginFee(h);
  await h.operations.cancelReservedOperation(first.operation.id, { reason: "catalog_changed" });
  await h.db.transaction(async (tx) => {
   const path = hostedActionPath(ACCOUNT, h.request.actionId), action = await tx.get<Action>(path);
   const payload = action?.payload;
   if (!action || !payload || typeof payload !== "object" || Array.isArray(payload)) throw new Error("media action missing");
   tx.set(path, { ...action, payload: { ...payload, expectedOrdinal: 1 } });
  });
  h.setQuote(h.quote);
  const second = await beginFee(h);
  expect(second.operation.id).toBe(hostedOperationId(LIBRARY, h.request.logicalStepId, 1));
  expect(second.operation.maximumMicros).toBe(60);
  expect(await readStudioAssetFee(h.db, ACCOUNT, h.request.actionId)).toMatchObject({ revision: 1, historyOperationIds: [first.operation.id, second.operation.id], approval: { maximumMicros: 60, operationIds: [first.operation.id, second.operation.id] } });
  expect(await h.db.get(reservationPath(ACCOUNT, first.operation.id))).toMatchObject({ status: "settled", actualMicros: 0 });
  expect(await h.db.get(reservationPath(ACCOUNT, second.operation.id))).toMatchObject({ status: "reserved", maximumMicros: 60 });
 });

 test("a finalized earlier charge reduces the same approval's remaining ceiling", async () => {
  const h = await feeWorld(), fee = await saveQuote(h);
  await decideFee(h, fee, "approve_asset_fee");
  const first = await beginFee(h);
  const permit = await h.operations.authorizeDispatch({ operationId: first.operation.id, productionId: LIBRARY, expectedRevision: 0, lease: h.lease });
  await h.operations.consumeDispatch({ permit, productionId: LIBRARY, expectedRevision: 0, lease: h.lease, transport: h.transport });
  await h.operations.recordResultAndAccount(permit, "result", "verified-bill");
  await h.db.transaction(async (tx) => {
   const path = hostedActionPath(ACCOUNT, h.request.actionId), action = await tx.get<Action>(path);
   const payload = action?.payload;
   if (!action || !payload || typeof payload !== "object" || Array.isArray(payload)) throw new Error("media action missing");
   tx.set(path, { ...action, payload: { ...payload, expectedOrdinal: 1 } });
  });
  const membership = await prepareActionOperationMembership(h.db, ACCOUNT, LIBRARY, h.request.actionId);
  const next = { ...first.operation, id: hostedOperationId(LIBRARY, h.request.logicalStepId, 1), indexOrdinal: 1, admissionOrdinal: 1, maximumMicros: 21 };
  await expect(withoutBudgetAccess(h.db).transaction((tx) => prepareStudioFeeReservationInTransaction(tx, ACCOUNT, { requestId: h.request.requestId, operation: next, membership }))).rejects.toThrow("asset fee ceiling exceeded");
  const reservation = await withoutBudgetAccess(h.db).transaction(async (tx) => (await prepareStudioFeeReservationInTransaction(tx, ACCOUNT, { requestId: h.request.requestId, operation: { ...next, maximumMicros: 20 }, membership })).reservation);
  expect(reservation).toMatchObject({ maximumMicros: 20, feeApproval: { actionId: h.request.actionId, revision: 1 } });
  expect(await h.db.get(reservationPath(ACCOUNT, next.id))).toBeNull();
 });

 test("changing the approved quote in storage cannot reuse its signed challenge", async () => {
  const h = await feeWorld(), fee = await saveQuote(h);
  await decideFee(h, fee, "approve_asset_fee");
  await h.db.transaction(async (tx) => {
   const path = studioAssetFeePath(ACCOUNT, h.request.actionId), stored = await tx.get<StudioAssetFee>(path);
   if (!stored) throw new Error("fee missing");
   tx.set(path, { ...stored, quote: { ...stored.quote, model: "other" } });
  });
  await expect(beginFee(h)).rejects.toThrow("asset fee owner decision unavailable");
  expect(await h.db.get(reservationPath(ACCOUNT, h.operationId))).toBeNull();
 });

 test("an asset request, version or project changed after approval cannot reuse the fee", async () => {
  for (const change of ["request", "version", "project"] as const) {
   const h = await feeWorld(), fee = await saveQuote(h);
   await decideFee(h, fee, "approve_asset_fee");
   await h.db.transaction(async (tx) => {
    const path = studioAssetFeePath(ACCOUNT, h.request.actionId), stored = await tx.get<StudioAssetFee>(path);
    if (!stored) throw new Error("fee missing");
    const identity = change === "request"
     ? { ...stored.identity, requestId: `asset-request-${"f".repeat(64)}` }
     : change === "version"
      ? { ...stored.identity, assetRef: { ...stored.identity.assetRef, version: stored.identity.assetRef.version + 1 } }
      : { ...stored.identity, scope: { kind: "project" as const, id: "other" }, assetRef: { ...stored.identity.assetRef, projectId: "other" } };
    tx.set(path, { ...stored, identity });
   });
   await expect(beginFee(h)).rejects.toThrow("asset fee is not approved");
   expect(await h.db.get(reservationPath(ACCOUNT, h.operationId))).toBeNull();
  }
 });

 test("a reduced per-request cap refuses an otherwise approved quote", async () => {
  const h = await feeWorld(), fee = await saveQuote(h);
  await decideFee(h, fee, "approve_asset_fee");
  await h.db.transaction(async (tx) => { tx.set(operationClassSettingsPath(ACCOUNT), { schemaVersion: 1, revision: 2, classes: { "still-edit": { maxOperationMicroUsd: 50 } } }); });
  await expect(beginFee(h)).rejects.toThrow("operation cap unavailable or changed");
  expect(await h.db.get(reservationPath(ACCOUNT, h.operationId))).toBeNull();
 });

 test("a moved project slot blocks admission even with an approved fee", async () => {
  const h = await feeWorld(), fee = await saveQuote(h);
  await decideFee(h, fee, "approve_asset_fee");
  await h.db.transaction(async (tx) => { tx.delete(studioAssetGenerationSlotPath(ACCOUNT, { kind: "project", projectId: "own" }, "cast")); });
  await expect(beginFee(h)).rejects.toThrow("asset generation slot is unavailable");
  expect(await h.db.get(reservationPath(ACCOUNT, h.operationId))).toBeNull();
 });

 test("a changed action admission ordinal cannot reserve against the old request", async () => {
  const h = await feeWorld(), fee = await saveQuote(h);
  await decideFee(h, fee, "approve_asset_fee");
  await h.db.transaction(async (tx) => {
   const path = hostedActionPath(ACCOUNT, h.request.actionId), action = await tx.get<Action>(path);
   const payload = action?.payload;
   if (!action || !payload || typeof payload !== "object" || Array.isArray(payload)) throw new Error("media action missing");
   tx.set(path, { ...action, payload: { ...payload, expectedOrdinal: 1 } });
  });
  await expect(beginFee(h)).rejects.toThrow("asset fee admission ordinal moved");
  expect(await h.operations.getOperation(h.operationId)).toBeNull();
  expect(await h.db.get(reservationPath(ACCOUNT, h.operationId))).toBeNull();
 });

 test("declining a quote permanently blocks reapproval and requoting for that request", async () => {
  const h = await feeWorld(), quote = await saveQuote(h);
  await decideFee(h, quote, "decline_asset_fee");
  await expect(saveQuote(h, { ...h.quote, quotedAtMs: FEE_NOW + 1 }, quote.revision)).rejects.toThrow("asset fee request moved or declined");
  await expect(beginFee(h)).rejects.toThrow("asset fee is not approved");
  const fee = await readStudioAssetFee(h.db, ACCOUNT, h.request.actionId);
  if (!fee) throw new Error("fee missing");
  await expect(decideFee(h, fee, "approve_asset_fee")).rejects.toThrow("asset fee approval moved");
  expect(await h.operations.getOperation(h.operationId)).toBeNull();
  expect(await h.db.get(reservationPath(ACCOUNT, h.operationId))).toBeNull();
 });

 test("declining a reserved fee blocks replay and authorization without releasing it", async () => {
  const h = await feeWorld(), quoted = await saveQuote(h);
  await decideFee(h, quoted, "approve_asset_fee");
  const admitted = await beginFee(h);
  const before = await readStudioAssetFee(h.db, ACCOUNT, h.request.actionId);
  if (!before) throw new Error("fee missing");
  await decideFee(h, before, "decline_asset_fee");
  await expect(beginFee(h)).rejects.toThrow("asset fee is not approved");
  await expect(h.operations.authorizeDispatch({ operationId: admitted.operation.id, productionId: LIBRARY, expectedRevision: 0, lease: h.lease })).rejects.toThrow("asset fee is not approved");
  expect(await h.db.get(reservationPath(ACCOUNT, admitted.operation.id))).toMatchObject({ status: "reserved", maximumMicros: 60 });
  await h.operations.cancelReservedOperation(admitted.operation.id);
  expect(await h.db.get(reservationPath(ACCOUNT, admitted.operation.id))).toMatchObject({ status: "settled", actualMicros: 0 });
 });

 test("a signed decline before permit consumption blocks the send and retains the hold", async () => {
  const h = await feeWorld(), quoted = await saveQuote(h);
  await decideFee(h, quoted, "approve_asset_fee");
  const admitted = await beginFee(h);
  const permit = await h.operations.authorizeDispatch({ operationId: admitted.operation.id, productionId: LIBRARY, expectedRevision: 0, lease: h.lease });
  const before = await readStudioAssetFee(h.db, ACCOUNT, h.request.actionId);
  if (!before) throw new Error("fee missing");
  await decideFee(h, before, "decline_asset_fee");
  await h.db.transaction((tx) => verifyStudioAssetFeeDeclineInTransaction(tx, ACCOUNT, { actionId: h.request.actionId, requestId: h.request.requestId }));
  await expect(h.operations.consumeDispatch({ permit, productionId: LIBRARY, expectedRevision: 0, lease: h.lease, transport: h.transport })).rejects.toThrow("asset fee is not approved");
  expect((await h.operations.getOperation(admitted.operation.id))?.dispatchConsumed).toBe(false);
  expect(await h.db.get(reservationPath(ACCOUNT, admitted.operation.id))).toMatchObject({ status: "reserved", maximumMicros: 60 });
  expect(h.dispatchChecks()).toBe(1);
  await h.operations.cancelReservedOperation(admitted.operation.id, { unconsumedDispatch: true });
  expect(await h.db.get(reservationPath(ACCOUNT, admitted.operation.id))).toMatchObject({ status: "settled", actualMicros: 0 });
 });

 test("decline and permit consumption serialize so only one can succeed", async () => {
  const h = await feeWorld(), quoted = await saveQuote(h);
  await decideFee(h, quoted, "approve_asset_fee");
  const admitted = await beginFee(h);
  const permit = await h.operations.authorizeDispatch({ operationId: admitted.operation.id, productionId: LIBRARY, expectedRevision: 0, lease: h.lease });
  const before = await readStudioAssetFee(h.db, ACCOUNT, h.request.actionId);
  if (!before) throw new Error("fee missing");
  const results = await Promise.allSettled([
   decideFee(h, before, "decline_asset_fee"),
   h.operations.consumeDispatch({ permit, productionId: LIBRARY, expectedRevision: 0, lease: h.lease, transport: h.transport }),
  ]);
  expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
  const operation = await h.operations.getOperation(admitted.operation.id);
  const fee = await readStudioAssetFee(h.db, ACCOUNT, h.request.actionId);
  expect(operation?.dispatchConsumed === true).toBe(fee?.declined === null);
  expect(await h.db.get(reservationPath(ACCOUNT, admitted.operation.id))).toMatchObject({ status: "reserved", maximumMicros: 60 });
 });

 test("a consumed operation cannot be declined or requoted as if it never sent", async () => {
  const h = await feeWorld(), quoted = await saveQuote(h);
  await decideFee(h, quoted, "approve_asset_fee");
  const admitted = await beginFee(h);
  const permit = await h.operations.authorizeDispatch({ operationId: admitted.operation.id, productionId: LIBRARY, expectedRevision: 0, lease: h.lease });
  await h.operations.consumeDispatch({ permit, productionId: LIBRARY, expectedRevision: 0, lease: h.lease, transport: h.transport });
  const before = await readStudioAssetFee(h.db, ACCOUNT, h.request.actionId);
  if (!before) throw new Error("fee missing");
  await expect(decideFee(h, before, "decline_asset_fee")).rejects.toThrow("an earlier request may have been submitted");
  await expect(saveQuote(h, { ...h.quote, maximumMicros: 70 }, before.revision)).rejects.toThrow("an earlier request may have been submitted");
  expect(await readStudioAssetFee(h.db, ACCOUNT, h.request.actionId)).toEqual(before);
  expect(await h.db.get(reservationPath(ACCOUNT, admitted.operation.id))).toMatchObject({ status: "reserved", maximumMicros: 60 });
 });

 test("a provisional fee debit blocks requoting until the final provider charge is known", async () => {
  const h = await feeWorld(), quoted = await saveQuote(h);
  await decideFee(h, quoted, "approve_asset_fee");
  const admitted = await beginFee(h);
  const permit = await h.operations.authorizeDispatch({ operationId: admitted.operation.id, productionId: LIBRARY, expectedRevision: 0, lease: h.lease });
  await h.operations.consumeDispatch({ permit, productionId: LIBRARY, expectedRevision: 0, lease: h.lease, transport: h.transport });
  h.setCostBasis("metered_list_price");
  await h.operations.recordResultAndAccount(permit, "result", "usage");
  expect(await h.db.get(reservationPath(ACCOUNT, admitted.operation.id))).toMatchObject({ status: "settled", actualMicros: null, accounting: { basis: "metered_list_price", provisionalMicros: 40 } });
  const membership = await prepareActionOperationMembership(h.db, ACCOUNT, LIBRARY, h.request.actionId);
  await expect(h.db.transaction((tx) => verifyStudioAssetFeeHistoryInTransaction(tx, ACCOUNT, { actionId: h.request.actionId, membership }))).rejects.toThrow("an earlier request may have been submitted");
  await expect(saveQuote(h, { ...h.quote, maximumMicros: 70 }, 1)).rejects.toThrow("an earlier request may have been submitted");
 });

 test("fee write-off verification requires the original approval and the complete action membership", async () => {
  const h = await feeWorld(), quoted = await saveQuote(h);
  await decideFee(h, quoted, "approve_asset_fee");
  const admitted = await beginFee(h);
  const permit = await h.operations.authorizeDispatch({ operationId: admitted.operation.id, productionId: LIBRARY, expectedRevision: 0, lease: h.lease });
  await h.operations.consumeDispatch({ permit, productionId: LIBRARY, expectedRevision: 0, lease: h.lease, transport: h.transport });
  await h.operations.markUnknown(permit);
  const operation = await h.operations.getOperation(admitted.operation.id);
  if (!operation) throw new Error("operation missing");
  const membership = await prepareActionOperationMembership(h.db, ACCOUNT, LIBRARY, h.request.actionId);
  await withoutBudgetAccess(h.db).transaction((tx) => verifyStudioFeeWriteOffInTransaction(tx, ACCOUNT, { operationId: operation.id, operation, membership }));
  await expect(withoutBudgetAccess(h.db).transaction((tx) => verifyStudioFeeWriteOffInTransaction(tx, ACCOUNT, { operationId: "another-signed-operation", operation, membership }))).rejects.toThrow("asset fee operation identity mismatch");
  await expect(withoutBudgetAccess(h.db).transaction((tx) => verifyStudioFeeWriteOffInTransaction(tx, ACCOUNT, { operationId: operation.id, operation: { ...operation, parentActionId: "other" }, membership }))).rejects.toThrow();
  await h.db.transaction(async (tx) => { tx.delete(ownerActConsumedPath(ACCOUNT, "approve_asset_fee-1")); });
  await expect(withoutBudgetAccess(h.db).transaction((tx) => verifyStudioFeeWriteOffInTransaction(tx, ACCOUNT, { operationId: operation.id, operation, membership }))).rejects.toThrow("asset fee owner decision unavailable");
  expect(await h.db.get(reservationPath(ACCOUNT, admitted.operation.id))).toMatchObject({ status: "reserved", maximumMicros: 60 });
 });
});
