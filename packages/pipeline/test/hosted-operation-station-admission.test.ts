import { describe, expect, test } from "bun:test";
import { legacyAccountBudgetPath, BudgetRepository, productionBudgetPath, reservationPath, stationBudgetPath } from "../src/hosted/budget-state.ts";
import { MemoryStateDatabase } from "../src/hosted/memory-state.ts";
import {
  OperationRepository,
  emptyActionOperationIndex,
  hostedActionOperationIndexPath,
  hostedOperationAdmissionPath,
  hostedOperationId,
  hostedOperationPath,
  type OperationAdmission,
  type OperationAuthority,
  type ProviderOperation,
} from "../src/hosted/operation-state.ts";
import { ProductionRepository, type Json, type Lease, type StateDatabase } from "../src/hosted/production-state.ts";
import { STUDIO_ADMISSION, STUDIO_STATE_FORMAT } from "../src/hosted/studio/kind.ts";
import { fundedCallBudget } from "./studio/funding.ts";
import { studioCallBudgetId } from "../src/hosted/studio/call-budget.ts";

/** Phase E slice E4b: a quote that names a station draws on that station's budget in the transaction that writes the operation. */
const ACCOUNT = "account";
const FILM = "film";
const ACTION = "action-1";
const STEP = "shot/1/attempt/1";
const STATION = "station-a";
const STUDIO: Json = { hostedAdmission: STUDIO_ADMISSION, stateFormat: STUDIO_STATE_FORMAT, policyVersion: 1, engine: null };

/** The no-station operation and ledger documents, with the current reservation classification. */
const BINDING = "8dfe5d6c4c05c2de1bde85a64db1c8b6d0202eff9ce76bcd8048738095d454fb";
const OPERATION = "operation-809d78a788e6c36347410ead351adb3197e21552d6bcb6daf43198df383e3388";
const OPERATION_DOC: ProviderOperation = {
  provider: "provider", model: "model", credentialRevision: 1, requestDigest: "request", quoteDigest: "tariff", maximumMicros: 60,
  id: OPERATION, productionId: FILM, parentActionId: ACTION, logicalStepId: STEP, inputBindingDigest: BINDING,
  indexOrdinal: 0, state: "reserved", dispatchNonce: null, providerJobId: null, acknowledgementDigest: null, resultDigest: null,
  costEvidenceDigest: null, actualMicros: null, createdAtMs: 1000, accounting: { schema: 1, basis: "pending" },
};
const RESERVATION_DOC = {
  actionId: OPERATION, productionId: FILM, maximumMicros: 60, status: "reserved", actualMicros: null, settlementEvidence: null,
  accounting: { schema: 1, basis: "pending" }, productionOnly: true,
};
const BUDGET_DOC = { limitMicros: 10000, reservedMicros: 60, spentMicros: 0, breached: false, revision: 1 };
const INDEX_DOC = {
  format: "operation-index-v1", productionId: FILM, actionId: ACTION, revision: 1, count: 1,
  membershipDigest: "9c304c008bdfad735ecccbe653660325d99e4853aa25893a9ce983f5a7eef456",
  stateCounts: { reserved: 1, dispatching: 0, acknowledged: 0, result_ready: 0, settled: 0, unknown: 0, not_submitted: 0 },
};
const ADMISSION_DOC = { format: "operation-admission-v1", productionId: FILM, logicalStepId: STEP, ordinal: 0, operationId: OPERATION };

interface Harness {
  db: StateDatabase;
  transactions: () => number;
  budget: BudgetRepository;
  productions: ProductionRepository;
  operations: OperationRepository;
}

interface Run { lease: Lease; expectedRevision: number }

/** The authority quotes the same 60 micros as before. It names a station only when given, so a no-station quote has no stationId key. */
function harness(stationId?: string): Harness {
  const inner = new MemoryStateDatabase();
  let transactions = 0;
  const db: StateDatabase = {
    transaction: (body) => { transactions += 1; return inner.transaction(body); },
    get: (path) => inner.get(path),
    listActions: (accountKey, productionId) => inner.listActions(accountKey, productionId),
  };
  const authority: OperationAuthority = {
    quote: async () => ({ provider: "provider", model: "model", credentialRevision: 1, requestDigest: "request", quoteDigest: "tariff", maximumMicros: 60, ...(stationId === undefined ? {} : { stationId }) }),
    dispatch: async () => { },
    cost: async () => { throw new Error("unused"); },
  };
  const clock = () => 1000;
  return {
    db,
    transactions: () => transactions,
    budget: new BudgetRepository(db, ACCOUNT),
    productions: new ProductionRepository(db, ACCOUNT, { maxClockSkewMs: 0, clock }),
    operations: new OperationRepository(db, ACCOUNT, { maxClockSkewMs: 0, clock, authority }),
  };
}

/**
 * Open the production with its budgets and one claimed action. A station budget is added by the test after this. A studio production's media
 * (a quote naming no class counts as media) is admitted only under a finite price an owner confirmed (spend authority C1), so its action names
 * one: the ledger documents this test pins are the same either way.
 */
async function open(h: Harness, state: Json | null): Promise<Run> {
  await h.productions.create(FILM, state);
  await h.budget.createProductionBudget(FILM, 10_000);
  const funded = state === null ? null : fundedCallBudget({ accountId: ACCOUNT, productionId: FILM }, studioCallBudgetId("decision", "owner-confirmed"), 10_000);
  if (funded !== null) await h.db.transaction(async (tx) => { tx.set(funded.path, funded.value); });
  await h.productions.enqueue({ productionId: FILM, expectedRevision: 0, nextStatus: "active", nextState: state, action: { id: ACTION, kind: "generate", paid: false, payload: funded === null ? null : { operationClass: "shot-still" }, ...(funded === null ? {} : { spendBudgetId: funded.value.budgetId }) } });
  await h.db.transaction(async (tx) => { tx.create(hostedActionOperationIndexPath(ACCOUNT, ACTION), emptyActionOperationIndex(FILM, ACTION)); });
  const lease = await h.productions.claim(FILM, ACTION, 1, "worker", "claim-action-1", 1000);
  if (!lease) throw new Error("claim failed");
  return { lease, expectedRevision: 1 };
}

function beginStep(h: Harness, run: Run) {
  return h.operations.beginOperation({ productionId: FILM, expectedRevision: run.expectedRevision, lease: run.lease, logicalStepId: STEP, inputBindingDigest: BINDING });
}

/** Every document a begin writes, read back from the store. */
async function written(h: Harness, operationId: string, stationId: string | null = null) {
  return {
    operation: await h.db.get(hostedOperationPath(ACCOUNT, operationId)),
    reservation: await h.db.get(reservationPath(ACCOUNT, operationId)),
    accountBudget: await h.db.get(legacyAccountBudgetPath(ACCOUNT)),
    productionBudget: await h.db.get(productionBudgetPath(ACCOUNT, FILM)),
    stationBudget: stationId === null ? null : await h.db.get(stationBudgetPath(ACCOUNT, FILM, stationId)),
    index: await h.db.get(hostedActionOperationIndexPath(ACCOUNT, ACTION)),
    admission: await h.db.get(hostedOperationAdmissionPath(ACCOUNT, FILM, STEP)),
  };
}

describe("a quote with no station writes a production-only reservation", () => {
  test("outbox-v2 production: operation, reservation, budgets and index are the captured documents, with no stationId anywhere", async () => {
    const h = harness();
    const run = await open(h, null);
    const { disposition, operation } = await beginStep(h, run);
    expect(disposition).toBe("send");
    expect(operation).toStrictEqual(OPERATION_DOC);
    expect(await written(h, OPERATION)).toStrictEqual({
      operation: OPERATION_DOC,
      reservation: RESERVATION_DOC,
      accountBudget: null,
      productionBudget: BUDGET_DOC,
      stationBudget: null,
      index: INDEX_DOC,
      admission: null,
    });
  });

  test("studio-v1 production: the same documents plus the captured admission record and admissionOrdinal 0", async () => {
    const h = harness();
    const run = await open(h, STUDIO);
    const { operation } = await beginStep(h, run);
    expect(operation).toStrictEqual({ ...OPERATION_DOC, operationClass: "shot-still", admissionOrdinal: 0, workEpoch: null });
    expect(await written(h, OPERATION)).toStrictEqual({
      operation: { ...OPERATION_DOC, operationClass: "shot-still", admissionOrdinal: 0, workEpoch: null },
      reservation: RESERVATION_DOC,
      accountBudget: null,
      productionBudget: BUDGET_DOC,
      stationBudget: null,
      index: INDEX_DOC,
      admission: ADMISSION_DOC,
    });
  });
});

describe("beginOperation with a quote that names a station", () => {
  test("beginOperation with a quote that names a station reserves the station budget in the transaction that writes the operation", async () => {
    const h = harness(STATION);
    const run = await open(h, null);
    await h.budget.createStationBudget(FILM, STATION, 1000);
    const before = h.transactions();
    const { disposition, operation } = await beginStep(h, run);
    expect(h.transactions() - before).toBe(1);
    expect(disposition).toBe("send");
    expect(operation).toStrictEqual({ ...OPERATION_DOC, stationId: STATION });
    expect(await written(h, OPERATION, STATION)).toStrictEqual({
      operation: { ...OPERATION_DOC, stationId: STATION },
      reservation: { ...RESERVATION_DOC, stationId: STATION },
      accountBudget: null,
      productionBudget: BUDGET_DOC,
      stationBudget: { limitMicros: 1000, reservedMicros: 60, spentMicros: 0, breached: false, revision: 1 },
      index: INDEX_DOC,
      admission: null,
    });
  });

  test("a refused station reservation leaves no operation, no reservation and no index entry", async () => {
    const h = harness(STATION);
    const run = await open(h, null);
    await h.budget.createStationBudget(FILM, STATION, 50);
    const before = await written(h, OPERATION, STATION);
    expect(before).toMatchObject({ operation: null, reservation: null, stationBudget: { reservedMicros: 0, revision: 0 } });
    await expect(beginStep(h, run)).rejects.toThrow("station budget cap exceeded");
    expect(await written(h, OPERATION, STATION)).toStrictEqual(before);
  });

  test("negative control: the same call with a sufficient station budget writes every document, so the refusal case can see a write", async () => {
    const h = harness(STATION);
    const run = await open(h, null);
    await h.budget.createStationBudget(FILM, STATION, 1000);
    const before = await written(h, OPERATION, STATION);
    await beginStep(h, run);
    const after = await written(h, OPERATION, STATION);
    expect(after.operation).not.toBeNull();
    expect(after.reservation).not.toBeNull();
    expect(after.index).not.toStrictEqual(before.index);
    expect(after.stationBudget).not.toStrictEqual(before.stationBudget);
  });

  test("negative control: a quote naming a station with no budget document is refused, which proves the station read happens", async () => {
    const h = harness(STATION);
    const run = await open(h, null);
    const before = await written(h, OPERATION, STATION);
    await expect(beginStep(h, run)).rejects.toThrow("missing or invalid budget");
    expect(await written(h, OPERATION, STATION)).toStrictEqual(before);
  });

  test("a quote whose station id is malformed is refused by quoteValid before anything is written", async () => {
    const h = harness("Station_A");
    const run = await open(h, null);
    const before = await written(h, OPERATION);
    await expect(beginStep(h, run)).rejects.toThrow("invalid trusted quote");
    expect(await written(h, OPERATION)).toStrictEqual(before);
  });

  test("a studio production admits at ordinal 1 with a station and reserves that station budget", async () => {
    const h = harness(STATION);
    const run = await open(h, STUDIO);
    await h.budget.createStationBudget(FILM, STATION, 1000);

    const first = await beginStep(h, run);
    expect(first.operation).toMatchObject({ id: OPERATION, admissionOrdinal: 0, stationId: STATION, state: "reserved" });
    expect(await h.budget.getStationBudget(FILM, STATION)).toMatchObject({ reservedMicros: 60 });

    await h.operations.cancelReservedOperation(OPERATION);
    expect(await h.budget.getStationBudget(FILM, STATION)).toMatchObject({ reservedMicros: 0 });

    const ordinal1 = hostedOperationId(FILM, STEP, 1);
    const second = await beginStep(h, run);
    expect(second).toMatchObject({ disposition: "send", operation: { id: ordinal1, admissionOrdinal: 1, stationId: STATION, state: "reserved" } });
    expect(await h.db.get(reservationPath(ACCOUNT, ordinal1))).toMatchObject({ actionId: ordinal1, stationId: STATION, maximumMicros: 60 });
    expect(await h.budget.getStationBudget(FILM, STATION)).toMatchObject({ reservedMicros: 60 });
    expect(await h.db.get<OperationAdmission>(hostedOperationAdmissionPath(ACCOUNT, FILM, STEP))).toStrictEqual({ format: "operation-admission-v1", productionId: FILM, logicalStepId: STEP, ordinal: 1, operationId: ordinal1 });
    expect((await h.db.get<ProviderOperation>(hostedOperationPath(ACCOUNT, OPERATION)))?.state).toBe("not_submitted");
  });
});
