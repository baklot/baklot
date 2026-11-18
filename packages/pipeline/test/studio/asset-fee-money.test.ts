import { createHash } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { BudgetRepository, legacyAccountBudgetPath, productionBudgetPath, reservationPath, stationBudgetPath, type Budget, type Reservation } from "../../src/hosted/budget-state.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { appendOperationLedgerEntry, ledgerAmounts } from "../../src/hosted/operation-ledger.ts";
import { hostedOperationPath, reviewEstimateConsentDigest, verifyPendingMediaResultInTransaction, verifyPendingReviewResultInTransaction, type MediaEstimateConsent, type ProviderOperation, type ReviewEstimateConsent } from "../../src/hosted/operation-state.ts";
import { hostedAccountKey, type StateDatabase, type StateTransaction } from "../../src/hosted/production-state.ts";
import { STUDIO_LIBRARY_PRODUCTION_ID } from "../../src/hosted/studio/library.ts";
import { readStudioLedger } from "../../src/hosted/studio/provider-views.ts";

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
