import { createHash } from "node:crypto";
import { describe, expect, test } from "bun:test";
import type { ArtifactDigest } from "../../../core/src/domain.ts";
import type { ArtifactStore, StoredArtifact } from "../../../core/src/ports.ts";
import type { Principal } from "../../../core/src/studio/common.ts";
import { accountBudgetPath, BudgetRepository, productionBudgetPath, reservationPath, stationBudgetPath, type Budget, type BudgetTarget, type Reservation } from "../../src/hosted/budget-state.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { appendOperationLedgerEntry } from "../../src/hosted/operation-ledger.ts";
import { captureProviderPollEvidence } from "../../src/hosted/provider-poll-evidence.ts";
import { prepareOperationIndexAppend, readActionOperationIndexInTransaction, type ActionOperationIndex, type IndexedOperationState } from "../../src/hosted/operation-index.ts";
import { operationClassSettingsPath } from "../../src/hosted/operation-class-settings.ts";
import { emptyActionOperationIndex, hostedActionOperationIndexPath, hostedOperationId, hostedOperationPath, OperationRepository, type DispatchPermit, type ProviderOperation, type TrustedQuote } from "../../src/hosted/operation-state.ts";
import { hostedActionPath, hostedProductionPath, ProductionRepository, type Action, type ActionStatus, type Json, type Lease, type StateDatabase, type StateTransaction } from "../../src/hosted/production-state.ts";
import type { StudioAccountAuthority, StudioAssertionVerifier } from "../../src/hosted/studio/contract.ts";
import { prepareStudioProviderFailure, readStudioPollResponse, readStudioUnknownFailureResponse, recordStudioPollEvidence, recordStudioProviderFailure, settleStudioOperation, studioPollEvidencePointerPath, studioProviderFailurePath, studioProviderFailureSnapshotDigest, type StudioProviderFailureRecord, type StudioSettlementOptions } from "../../src/hosted/studio/settlement.ts";
import { studioQuoteDigest } from "../../src/hosted/studio/quotes.ts";
import type { StudioMediaStore } from "../../src/hosted/studio/media-store.ts";
import { studioSpendPage } from "../../src/hosted/studio/spend.ts";
import { STUDIO_ADMISSION, STUDIO_STATE_FORMAT } from "../../src/hosted/studio/kind.ts";
import {
  ownerActConsumedPath,
  ownerActChallengePath,
  ownerActId,
  ownerActPath,
  personAccountAuthority,
  prepareOwnerAct,
  recordOwnerAct,
  StudioOwnerActRefused,
} from "../../src/hosted/studio/owner-acts.ts";
import { STUDIO_CHALLENGE_LIFETIME_MS } from "../../src/hosted/studio/review.ts";
import { ensureStudioLibrary } from "../../src/hosted/studio/library.ts";

const ACCOUNT = "account";
const OWNER: Principal = { kind: "person", accountId: ACCOUNT };
const PRODUCTION: BudgetTarget = { kind: "production", productionId: "film" };
const SHOT_1: BudgetTarget = { kind: "station", productionId: "film", stationId: "shot-1" };
const SHOT_2: BudgetTarget = { kind: "station", productionId: "film", stationId: "shot-2" };
const SHOT_3: BudgetTarget = { kind: "station", productionId: "film", stationId: "shot-3" };
const ACCOUNT_TARGET: BudgetTarget = { kind: "account" };

const verifier: StudioAssertionVerifier = {
  async verify({ response }) {
    if (response !== "passkey-ok") throw new Error("the assertion does not verify");
    return { credentialId: "owner-passkey-1" };
  },
};

const notOwner: StudioAccountAuthority = { isAccountOwner: async () => false };

interface Fixture {
  db: MemoryStateDatabase;
  budget: BudgetRepository;
  operations: OperationRepository;
  binding: { productionId: string; expectedRevision: number; lease: Lease };
  clock: { now: number };
}

/** An account with a production, an account budget of 1000, a production budget of 1000 and a station budget of 500. */
async function fixture(studio: boolean, maximumMicros = 60, stationBudget = true): Promise<Fixture> {
  const db = new MemoryStateDatabase();
  const budget = new BudgetRepository(db, ACCOUNT);
  const productions = new ProductionRepository(db, ACCOUNT, { maxClockSkewMs: 0 });
  const state: Json | null = studio ? { hostedAdmission: STUDIO_ADMISSION, stateFormat: STUDIO_STATE_FORMAT, policyVersion: 1, engine: null } : null;
  const base: TrustedQuote = {
    provider: "atlas.video",
    model: "kwaivgi/kling-v3.0-pro/image-to-video",
    credentialRevision: 1,
    requestDigest: "request",
    quoteDigest: "quote",
    maximumMicros,
    ...(studio ? { stationId: "shot-1" } : {}),
  };
  const operations = new OperationRepository(db, ACCOUNT, {
    maxClockSkewMs: 0,
    authority: {
      quote: async () => base,
      dispatch: async () => { },
      cost: async () => ({ basis: "proven_not_submitted", micros: 0, evidenceDigest: "none" }),
    },
  });
  await budget.createAccountBudget(1000);
  await productions.create("film", state);
  await budget.createProductionBudget("film", 1000);
  if (stationBudget) await budget.createStationBudget("film", "shot-1", 500);
  await productions.enqueue({ productionId: "film", expectedRevision: 0, nextStatus: "active", nextState: state, action: { id: "action", kind: "generate", paid: false, payload: null } });
  await db.transaction(async (tx) => {
    const path = hostedActionOperationIndexPath(ACCOUNT, "action");
    if (!(await tx.get(path))) tx.create(path, emptyActionOperationIndex("film", "action"));
  });
  const lease = await productions.claim("film", "action", 1, "worker", "claim", 60_000);
  if (!lease) throw new Error("missing lease");
  return { db, budget, operations, binding: { productionId: "film", expectedRevision: 1, lease }, clock: { now: 1_000_000 } };
}

/** Admits one operation and authorises its dispatch, leaving it dispatching. */
async function dispatching(s: Fixture, logicalStepId: string): Promise<{ id: string; permit: DispatchPermit }> {
  const { operation } = await s.operations.beginOperation({ ...s.binding, logicalStepId, inputBindingDigest: `binding-${logicalStepId}` });
  const permit = await s.operations.authorizeDispatch({ ...s.binding, operationId: operation.id });
  return { id: operation.id, permit };
}

async function unknown(s: Fixture, logicalStepId = "shot"): Promise<string> {
  const { id, permit } = await dispatching(s, logicalStepId);
  await s.operations.markUnknown(permit);
  // dispatchedUnresolved finishes the dispatching action as failed (generation.ts), so the owner writes off after it finishes.
  await setActionStatus(s, "failed");
  return id;
}

async function budgetsOf(s: Fixture): Promise<(Budget | null)[]> {
  return [await s.budget.getAccountBudget(), await s.budget.getProductionBudget("film"), await s.budget.getStationBudget("film", "shot-1")];
}

async function snapshot(s: Fixture, operationId: string): Promise<unknown> {
  return { budgets: await budgetsOf(s), operation: await s.operations.getOperation(operationId) };
}

function ownerOptions(s: Fixture, authority: StudioAccountAuthority = personAccountAuthority) {
  return { authority, clock: () => s.clock.now };
}

function recordOptions(s: Fixture, authority: StudioAccountAuthority = personAccountAuthority) {
  return { ...ownerOptions(s, authority), verifier };
}

/** The refusal code of a rejected owner act. Any other failure is rethrown, and a success fails the test. */
async function refusal(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof StudioOwnerActRefused) return error.code;
    throw error;
  }
  throw new Error("expected the owner act to refuse");
}

async function breach(s: Fixture, target: BudgetTarget, spent: number): Promise<void> {
  const path = target.kind === "account" ? accountBudgetPath(ACCOUNT) : target.kind === "production" ? productionBudgetPath(ACCOUNT, target.productionId) : stationBudgetPath(ACCOUNT, target.productionId, target.stationId);
  await s.db.transaction(async (tx) => {
    const current = await tx.get<Budget>(path);
    if (!current) throw new Error("missing budget");
    tx.set(path, { ...current, spentMicros: spent, breached: true });
  });
}

async function writeOff(s: Fixture, operationId: string) {
  const prepared = await prepareOwnerAct(s.db, ACCOUNT, { actor: OWNER, act: { kind: "write_off", operationId } }, ownerOptions(s));
  return recordOwnerAct(s.db, ACCOUNT, { challengeId: prepared.challengeId, actor: OWNER, response: "passkey-ok" }, recordOptions(s));
}

async function clearBreach(s: Fixture, target: BudgetTarget, limitMicros: number) {
  const prepared = await prepareOwnerAct(s.db, ACCOUNT, { actor: OWNER, act: { kind: "clear_breach", target, limitMicros, evidence: { kind: "budget_figures" } } }, ownerOptions(s));
  return recordOwnerAct(s.db, ACCOUNT, { challengeId: prepared.challengeId, actor: OWNER, response: "passkey-ok" }, recordOptions(s));
}

async function prepareSetLimit(s: Fixture, targets: { target: BudgetTarget; limitMicros: number }[]) {
  return prepareOwnerAct(s.db, ACCOUNT, { actor: OWNER, act: { kind: "set_limit", targets } }, ownerOptions(s));
}

async function recordFor(s: Fixture, challengeId: string) {
  return recordOwnerAct(s.db, ACCOUNT, { challengeId, actor: OWNER, response: "passkey-ok" }, recordOptions(s));
}

function beginNext(s: Fixture, logicalStepId: string) {
  return s.operations.beginOperation({ ...s.binding, logicalStepId, inputBindingDigest: `binding-${logicalStepId}` });
}

describe("owner acts: batch write-off", () => {
  test("invalid counts and duplicate ids are refused before any state or money read", async () => {
    let reads = 0;
    const db: StateDatabase = {
      get: async () => { reads++; throw new Error("unexpected read"); },
      transaction: async () => { reads++; throw new Error("unexpected transaction"); },
      listActions: async () => { reads++; throw new Error("unexpected list"); },
    };
    for (const operationIds of [[], ["same", "same"], Array.from({ length: 51 }, (_, n) => `id-${n}`)]) {
      expect(await refusal(prepareOwnerAct(db, ACCOUNT, { actor: OWNER, act: { kind: "write_off_many", operationIds } }, { authority: personAccountAuthority }))).toBe("invalid_payload");
    }
    expect(reads).toBe(0);
  });

  test("a failed member rolls back the whole batch; a valid batch updates shared budgets and its action index once", async () => {
    const s = await fixture(true);
    const first = await dispatching(s, "batch-1");
    const second = await dispatching(s, "batch-2");
    await s.operations.markUnknown(first.permit);
    await s.operations.markUnknown(second.permit);
    await setActionStatus(s, "failed");
    const prepared = await prepareOwnerAct(s.db, ACCOUNT, { actor: OWNER, act: { kind: "write_off_many", operationIds: [first.id, second.id] } }, ownerOptions(s));
    const path = reservationPath(ACCOUNT, second.id);
    const reservation = (await s.db.get<Reservation>(path))!;
    await s.db.transaction(async (tx) => { tx.set(path, { ...reservation, status: "settled" }); });
    const before = await budgetsOf(s);
    await expect(recordFor(s, prepared.challengeId)).rejects.toThrow();
    expect(await budgetsOf(s)).toEqual(before);
    expect((await s.operations.getOperation(first.id))?.state).toBe("unknown");
    expect((await s.operations.getOperation(second.id))?.state).toBe("unknown");
    expect(await s.db.get(ownerActConsumedPath(ACCOUNT, prepared.challengeId))).toBeNull();
    await s.db.transaction(async (tx) => { tx.set(path, reservation); });
    await recordFor(s, prepared.challengeId);
    expect((await s.operations.getOperation(first.id))?.actualMicros).toBe(60);
    expect((await s.operations.getOperation(second.id))?.actualMicros).toBe(60);
    for (const budget of await budgetsOf(s)) expect(budget).toMatchObject({ spentMicros: 120, reservedMicros: 0 });
    expect((await s.db.get<ActionOperationIndex>(hostedActionOperationIndexPath(ACCOUNT, "action")))?.stateCounts).toMatchObject({ unknown: 0, settled: 2 });
  });
});

describe("owner acts: write-off", () => {
  test("writing off an unknown take operation settles owner_write_off at its maximum, releases the reservation, raises spent by the maximum on all three budgets, and the next SH02 enqueue succeeds", async () => {
    const s = await fixture(true);
    const id = await unknown(s, "shot");
    expect((await s.budget.getStationBudget("film", "shot-1"))?.reservedMicros).toBe(60);
    await writeOff(s, id);
    const operation = await s.operations.getOperation(id);
    expect(operation?.state).toBe("settled");
    expect(operation?.actualMicros).toBe(60);
    expect(operation?.accounting).toEqual({ schema: 1, basis: "owner_write_off" });
    for (const budget of await budgetsOf(s)) {
      expect(budget?.spentMicros).toBe(60);
      expect(budget?.reservedMicros).toBe(0);
      expect(budget?.breached).toBe(false);
    }
    // The lease still names this action; a fresh claim would be the real route to the next enqueue, and the fixture keeps this one.
    await setActionStatus(s, "running");
    const next = await beginNext(s, "shot-2");
    expect(next.operation.state).toBe("reserved");
    expect((await s.budget.getStationBudget("film", "shot-1"))?.reservedMicros).toBe(60);
  });

  test("an agent principal writes nothing: its prepare refuses as not_owner", async () => {
    const s = await fixture(true);
    const id = await unknown(s);
    const before = await snapshot(s, id);
    const agent: Principal = { kind: "agent", clientId: "client", onBehalfOf: ACCOUNT };
    expect(await refusal(prepareOwnerAct(s.db, ACCOUNT, { actor: agent, act: { kind: "write_off", operationId: id } }, ownerOptions(s)))).toBe("not_owner");
    expect(await snapshot(s, id)).toEqual(before);
  });

  test("a person who is not the account owner writes nothing: a production-scoped owner holds no account authority", async () => {
    const s = await fixture(true);
    const id = await unknown(s);
    const before = await snapshot(s, id);
    const prepared = await prepareOwnerAct(s.db, ACCOUNT, { actor: OWNER, act: { kind: "write_off", operationId: id } }, ownerOptions(s));
    expect(await refusal(recordOwnerAct(s.db, ACCOUNT, { challengeId: prepared.challengeId, actor: OWNER, response: "passkey-ok" }, recordOptions(s, notOwner)))).toBe("not_owner");
    expect(await snapshot(s, id)).toEqual(before);
    expect(await refusal(prepareOwnerAct(s.db, ACCOUNT, { actor: OWNER, act: { kind: "write_off", operationId: id } }, ownerOptions(s, notOwner)))).toBe("not_owner");
  });

  test("a second use of a challenge writes nothing: it refuses as consumed", async () => {
    const s = await fixture(true);
    const id = await unknown(s);
    const prepared = await prepareOwnerAct(s.db, ACCOUNT, { actor: OWNER, act: { kind: "write_off", operationId: id } }, ownerOptions(s));
    await recordFor(s, prepared.challengeId);
    const after = await snapshot(s, id);
    expect(await refusal(recordFor(s, prepared.challengeId))).toBe("consumed");
    expect(await snapshot(s, id)).toEqual(after);
  });

  test("an expired challenge writes nothing: it refuses as expired", async () => {
    const s = await fixture(true);
    const id = await unknown(s);
    const before = await snapshot(s, id);
    const prepared = await prepareOwnerAct(s.db, ACCOUNT, { actor: OWNER, act: { kind: "write_off", operationId: id } }, ownerOptions(s));
    s.clock.now += STUDIO_CHALLENGE_LIFETIME_MS;
    expect(await refusal(recordFor(s, prepared.challengeId))).toBe("expired");
    expect(await snapshot(s, id)).toEqual(before);
  });

  test("a rejected response writes nothing, and the challenge is still usable with a good response", async () => {
    const s = await fixture(true);
    const id = await unknown(s);
    const before = await snapshot(s, id);
    const prepared = await prepareOwnerAct(s.db, ACCOUNT, { actor: OWNER, act: { kind: "write_off", operationId: id } }, ownerOptions(s));
    expect(await refusal(recordOwnerAct(s.db, ACCOUNT, { challengeId: prepared.challengeId, actor: OWNER, response: "forged" }, recordOptions(s)))).toBe("verifier_refused");
    expect(await snapshot(s, id)).toEqual(before);
    expect(await s.db.get(ownerActConsumedPath(ACCOUNT, prepared.challengeId))).toBeNull();
    await recordFor(s, prepared.challengeId);
    expect((await s.operations.getOperation(id))?.state).toBe("settled");
  });

  test("an operation acknowledged after the challenge was prepared writes nothing: it refuses as moved", async () => {
    const s = await fixture(true);
    const { id, permit } = await dispatching(s, "shot");
    await s.operations.markUnknown(permit);
    await setActionStatus(s, "failed");
    const prepared = await prepareOwnerAct(s.db, ACCOUNT, { actor: OWNER, act: { kind: "write_off", operationId: id } }, ownerOptions(s));
    await s.operations.recordAcknowledgement(permit, "job-1", "ack");
    const before = await snapshot(s, id);
    expect((await s.operations.getOperation(id))?.state).toBe("acknowledged");
    expect(await refusal(recordFor(s, prepared.challengeId))).toBe("moved");
    expect(await snapshot(s, id)).toEqual(before);
  });

  test("an outbox-v2 operation cannot be written off", async () => {
    const s = await fixture(false);
    const id = await unknown(s);
    expect(await refusal(prepareOwnerAct(s.db, ACCOUNT, { actor: OWNER, act: { kind: "write_off", operationId: id } }, ownerOptions(s)))).toBe("invalid_payload");
    expect((await s.operations.getOperation(id))?.state).toBe("unknown");
  });

  test("acknowledged operations without failure evidence and result-ready operations without holds have no owner exit", async () => {
    for (const operationState of ["acknowledged", "result_ready"] as const) {
      for (const kind of ["write_off", "write_off_many"] as const) {
        const s = await fixture(true);
        const { id, permit } = await dispatching(s, `no-evidence-${operationState}-${kind}`);
        await s.operations.recordAcknowledgement(permit, "oxen-job", "acknowledgement");
        if (operationState === "result_ready") await s.operations.recordResultPendingCost(permit, "result");
        await setActionStatus(s, "failed");
        const act = kind === "write_off"
          ? { kind, operationId: id }
          : { kind, productionId: "film", operationIds: [id] };
        expect(await refusal(prepareOwnerAct(s.db, ACCOUNT, { actor: OWNER, act }, ownerOptions(s)))).toBe("invalid_payload");
        expect((await s.operations.getOperation(id))?.state).toBe(operationState);
        for (const budget of await budgetsOf(s)) expect(budget).toMatchObject({ spentMicros: 0, reservedMicros: 60 });
      }
    }
  });

  test("a missing parent is not a terminal parent and cannot authorize owner settlement", async () => {
    const s = await fixture(true);
    const id = await unknown(s, "missing-parent");
    await s.db.transaction(async (tx) => { tx.delete(hostedActionPath(ACCOUNT, "action")); });
    expect(await refusal(prepareOwnerAct(s.db, ACCOUNT, { actor: OWNER, act: { kind: "write_off", operationId: id } }, ownerOptions(s)))).toBe("invalid_payload");
    expect((await s.operations.getOperation(id))?.state).toBe("unknown");
    expect(await s.budget.getAccountBudget()).toMatchObject({ spentMicros: 0, reservedMicros: 60 });
  });
});

describe("owner acts: clear breach", () => {
  test("clearing a breached take budget with a limit below spent plus reserved is refused; clearing it with a covering limit admits the next reservation only when the account and production budgets are clear too", async () => {
    const s = await fixture(true);
    await breach(s, PRODUCTION, 1100);
    await breach(s, ACCOUNT_TARGET, 1100);
    expect(await refusal(prepareOwnerAct(s.db, ACCOUNT, { actor: OWNER, act: { kind: "clear_breach", target: PRODUCTION, limitMicros: 1000, evidence: { kind: "budget_figures" } } }, ownerOptions(s)))).toBe("invalid_payload");

    await clearBreach(s, PRODUCTION, 1200);
    expect(await s.budget.getProductionBudget("film")).toMatchObject({ breached: false, limitMicros: 1200, revision: 1 });
    await expect(beginNext(s, "shot-2")).rejects.toThrow("budget breached");

    await clearBreach(s, ACCOUNT_TARGET, 1200);
    expect(await s.budget.getAccountBudget()).toMatchObject({ breached: false, limitMicros: 1200, revision: 1 });
    const next = await beginNext(s, "shot-2");
    expect(next.operation.state).toBe("reserved");
  });

  test("clear_breach without evidence refuses: figures within the limit, and an overrun that names no settled operation", async () => {
    const s = await fixture(true);
    const id = await unknown(s);
    await breach(s, ACCOUNT_TARGET, 900);
    expect(await refusal(prepareOwnerAct(s.db, ACCOUNT, { actor: OWNER, act: { kind: "clear_breach", target: ACCOUNT_TARGET, limitMicros: 1000, evidence: { kind: "budget_figures" } } }, ownerOptions(s)))).toBe("invalid_payload");
    expect(await refusal(prepareOwnerAct(s.db, ACCOUNT, { actor: OWNER, act: { kind: "clear_breach", target: ACCOUNT_TARGET, limitMicros: 1000, evidence: { kind: "settled_overrun", operationIds: [id] } } }, ownerOptions(s)))).toBe("invalid_payload");
    expect((await s.budget.getAccountBudget())?.breached).toBe(true);
  });
});

describe("owner acts: set limit", () => {
  test("a late stage budget adopts provisional debits and follows both upward and downward invoice replacement", async () => {
    const s = await fixture(true, 100, false);
    const first = await dispatching(s, "provisional-up");
    const second = await dispatching(s, "provisional-down");
    const accounting = new OperationRepository(s.db, ACCOUNT, {
      maxClockSkewMs: 0,
      authority: {
        quote: async () => { throw new Error("unused"); },
        dispatch: async () => { throw new Error("unused"); },
        cost: async (_tx, _operation, digest) => digest === "metered"
          ? { basis: "metered_list_price", micros: 30, evidenceDigest: digest }
          : { basis: "operator_invoice", micros: digest === "invoice-up" ? 90 : 10, evidenceDigest: digest },
      },
    });
    await accounting.recordResultAndAccount(first.permit, "result-a", "metered");
    await accounting.recordResultAndAccount(second.permit, "result-b", "metered");
    const prepared = await prepareSetLimit(s, [{ target: SHOT_1, limitMicros: 80 }]);
    await recordFor(s, prepared.challengeId);
    expect((await s.budget.getReservation(first.id))?.stationId).toBe("shot-1");
    expect((await s.budget.getReservation(second.id))?.stationId).toBe("shot-1");
    await accounting.recordResultAndAccount(first.permit, "result-a", "invoice-up");
    expect(await s.budget.getStationBudget("film", "shot-1")).toMatchObject({ spentMicros: 120, reservedMicros: 0, breached: true });
    await accounting.recordResultAndAccount(second.permit, "result-b", "invoice-down");
    expect(await s.budget.getStationBudget("film", "shot-1")).toMatchObject({ spentMicros: 100, reservedMicros: 0, breached: true });
    expect(await s.budget.getProductionBudget("film")).toMatchObject({ spentMicros: 100 });
    expect(await s.budget.getAccountBudget()).toMatchObject({ spentMicros: 100 });
  });
  test("more than 400 mutable reservations across two new stages refuse the entire act", async () => {
    const s = await fixture(true, 60, false);
    for (let n = 0; n < 401; n++) {
      const id = `prior-${n}`;
      const stationId = n < 201 ? "shot-1" : "shot-2";
      await s.db.transaction(async (tx) => {
        const append = await appendOperationLedgerEntry(tx, ACCOUNT, "film", { operationId: id, actionId: "old-action", operationClass: "shot-still", stationId, createdAtMs: n });
        tx.create(reservationPath(ACCOUNT, id), { actionId: id, productionId: "film", maximumMicros: 1, status: "settled", actualMicros: null, settlementEvidence: `evidence-${n}`, accounting: { schema: 1, basis: "metered_list_price", provisionalMicros: 1 } });
        append.commit();
      });
    }
    const act = prepareSetLimit(s, [{ target: SHOT_1, limitMicros: 1000 }, { target: SHOT_2, limitMicros: 1000 }]);
    await expect(act).rejects.toMatchObject({ code: "too_many_runs", message: "too many runs are in progress on this stage to add a budget now" });
    expect(await s.budget.getStationBudget("film", "shot-1")).toBeNull();
    expect(await s.budget.getStationBudget("film", "shot-2")).toBeNull();
    expect((await s.budget.getReservation("prior-0"))?.stationId).toBeUndefined();
  });
  test("400 mutable reservations are adopted while final settled debits need no reservation write", async () => {
    const s = await fixture(true, 60, false);
    for (let n = 0; n < 401; n++) {
      const id = `bounded-${n}`;
      const accounting = n < 200 ? { schema: 1, basis: "pending" } : n < 400 ? { schema: 1, basis: "metered_list_price", provisionalMicros: 1 } : { schema: 1, basis: "provider_billed", priorMetered: null };
      const reservation = { actionId: id, productionId: "film", maximumMicros: 1, status: n < 200 ? "reserved" : "settled", actualMicros: n === 400 ? 1 : null, settlementEvidence: n < 200 ? null : `evidence-${n}`, accounting };
      await s.db.transaction(async (tx) => {
        const append = await appendOperationLedgerEntry(tx, ACCOUNT, "film", { operationId: id, actionId: "old-action", operationClass: "shot-still", stationId: "shot-1", createdAtMs: n });
        tx.create(reservationPath(ACCOUNT, id), reservation);
        append.commit();
      });
    }
    const prepared = await prepareSetLimit(s, [{ target: SHOT_1, limitMicros: 1000 }]);
    await recordFor(s, prepared.challengeId);
    expect(await s.budget.getStationBudget("film", "shot-1")).toMatchObject({ spentMicros: 201, reservedMicros: 200 });
    expect((await s.budget.getReservation("bounded-0"))?.stationId).toBe("shot-1");
    expect((await s.budget.getReservation("bounded-200"))?.stationId).toBe("shot-1");
    expect((await s.budget.getReservation("bounded-400"))?.stationId).toBeUndefined();
  });
  test("a missing production budget adopts ledger spend and reservations before a later invoice", async () => {
    const s = await fixture(true, 100, false);
    const first = await dispatching(s, "production-provisional");
    const second = await dispatching(s, "production-open");
    const accounting = new OperationRepository(s.db, ACCOUNT, {
      maxClockSkewMs: 0,
      authority: {
        quote: async () => { throw new Error("unused"); },
        dispatch: async () => { throw new Error("unused"); },
        cost: async (_tx, _operation, digest) => digest === "metered"
          ? { basis: "metered_list_price", micros: 30, evidenceDigest: digest }
          : { basis: "operator_invoice", micros: 90, evidenceDigest: digest },
      },
    });
    await accounting.recordResultAndAccount(first.permit, "result-a", "metered");
    await s.db.transaction(async (tx) => { tx.delete(productionBudgetPath(ACCOUNT, "film")); });
    await expect(prepareSetLimit(s, [{ target: PRODUCTION, limitMicros: 129 }])).rejects.toMatchObject({ code: "below_committed", message: "the limit is below spent plus reserved" });
    const prepared = await prepareSetLimit(s, [{ target: PRODUCTION, limitMicros: 130 }]);
    await recordFor(s, prepared.challengeId);
    expect(await s.budget.getProductionBudget("film")).toMatchObject({ spentMicros: 30, reservedMicros: 100 });
    await accounting.recordResultAndAccount(first.permit, "result-a", "invoice");
    expect(await s.budget.getProductionBudget("film")).toMatchObject({ spentMicros: 90, reservedMicros: 100, breached: true });
    await accounting.recordResultAndAccount(second.permit, "result-b", "invoice");
    expect(await s.budget.getProductionBudget("film")).toMatchObject({ spentMicros: 180, reservedMicros: 0, breached: true });
  });

  test("a missing shared-library budget adopts scoped ledger spend and reservations", async () => {
    const db = new MemoryStateDatabase();
    const budget = new BudgetRepository(db, ACCOUNT);
    await ensureStudioLibrary(db, ACCOUNT);
    await budget.createAccountBudget(1000);
    await budget.createProductionBudget("studio-library", 1000);
    const lease: Lease = { actionId: "library-action", productionId: "studio-library", owner: "worker", claimId: "claim", epoch: 1, expiresAtMs: 10_000 };
    await db.transaction(async (tx) => {
      tx.create(hostedActionPath(ACCOUNT, lease.actionId), { id: lease.actionId, productionId: lease.productionId, kind: "studio.media", paid: false, payload: { operationClass: "shot-still" }, fingerprint: "library", status: "running", epoch: 1, owner: lease.owner, claimId: lease.claimId, expiresAtMs: lease.expiresAtMs, createdAtMs: 1000, updatedAtMs: 1000, result: null });
      tx.create(hostedActionOperationIndexPath(ACCOUNT, lease.actionId), emptyActionOperationIndex(lease.productionId, lease.actionId));
    });
    const operations = new OperationRepository(db, ACCOUNT, {
      clock: () => 1000, maxClockSkewMs: 0, authority: {
        quote: async () => ({ provider: "fal", model: "model", credentialRevision: 1, requestDigest: "request", quoteDigest: "quote", maximumMicros: 100, operationClass: "shot-still", scope: { kind: "client", id: "client-1" } }),
        dispatch: async () => { },
        cost: async (_tx, _operation, digest) => digest === "metered"
          ? { basis: "metered_list_price", micros: 30, evidenceDigest: digest }
          : { basis: "operator_invoice", micros: 90, evidenceDigest: digest },
      }
    });
    const request = { productionId: lease.productionId, expectedRevision: 0, lease };
    const first = await operations.beginOperation({ ...request, logicalStepId: "library-first", inputBindingDigest: "first" });
    const second = await operations.beginOperation({ ...request, logicalStepId: "library-second", inputBindingDigest: "second" });
    const firstPermit = await operations.authorizeDispatch({ ...request, operationId: first.operation.id });
    const secondPermit = await operations.authorizeDispatch({ ...request, operationId: second.operation.id });
    await operations.recordResultAndAccount(firstPermit, "result-a", "metered");
    await db.transaction(async (tx) => { tx.delete(productionBudgetPath(ACCOUNT, "studio-library")); });
    const target: BudgetTarget = { kind: "production", productionId: "studio-library" };
    await expect(prepareOwnerAct(db, ACCOUNT, { actor: OWNER, act: { kind: "set_limit", targets: [{ target, limitMicros: 129 }] } }, { authority: personAccountAuthority, clock: () => 1000 })).rejects.toMatchObject({ code: "invalid_payload" });
    const prepared = await prepareOwnerAct(db, ACCOUNT, { actor: OWNER, act: { kind: "set_limit", targets: [{ target, limitMicros: 130 }] } }, { authority: personAccountAuthority, clock: () => 1000 });
    await recordOwnerAct(db, ACCOUNT, { actor: OWNER, challengeId: prepared.challengeId, response: "passkey-ok" }, { authority: personAccountAuthority, clock: () => 1000, verifier });
    expect(await budget.getProductionBudget("studio-library")).toMatchObject({ spentMicros: 30, reservedMicros: 100 });
    await operations.recordResultAndAccount(firstPermit, "result-a", "invoice");
    await operations.recordResultAndAccount(secondPermit, "result-b", "invoice");
    expect(await budget.getProductionBudget("studio-library")).toMatchObject({ spentMicros: 180, reservedMicros: 0, breached: true });
  });
  test("account, production and library budgets must exist before those scopes can reserve money", async () => {
    const s = await fixture(true, 60, false);
    await s.db.transaction(async (tx) => { tx.delete(productionBudgetPath(ACCOUNT, "film")); });
    await expect(s.db.transaction((tx) => s.budget.reserveInTransaction(tx, "film", "without-production", 1))).rejects.toThrow("missing or invalid budget");
    await expect(s.db.transaction((tx) => s.budget.reserveInTransaction(tx, "studio-library", "without-library", 1))).rejects.toThrow("missing or invalid budget");
    expect(await s.budget.getReservation("without-production")).toBeNull();
    expect(await s.budget.getReservation("without-library")).toBeNull();
    await s.db.transaction(async (tx) => { tx.delete(accountBudgetPath(ACCOUNT)); });
    await expect(s.db.transaction((tx) => s.budget.reserveAccountInTransaction(tx, "studio-checks", "without-account", 1))).rejects.toThrow("missing or invalid budget");
    expect(await s.budget.getReservation("without-account")).toBeNull();
  });
  test("set_limit on the shot-video cap moves it with revision + 1", async () => {
    const s = await fixture(true);
    const first = await prepareOwnerAct(s.db, ACCOUNT, { actor: OWNER, act: { kind: "set_limit", operationClass: "shot-video", maxOperationMicroUsd: 500 } }, ownerOptions(s));
    await recordFor(s, first.challengeId);
    expect(await s.db.get(operationClassSettingsPath(ACCOUNT))).toEqual({ schemaVersion: 1, revision: 1, classes: { "shot-video": { maxOperationMicroUsd: 500 } } });

    const second = await prepareOwnerAct(s.db, ACCOUNT, { actor: OWNER, act: { kind: "set_limit", operationClass: "shot-video", maxOperationMicroUsd: 700 } }, ownerOptions(s));
    await recordFor(s, second.challengeId);
    expect(await s.db.get(operationClassSettingsPath(ACCOUNT))).toEqual({ schemaVersion: 1, revision: 2, classes: { "shot-video": { maxOperationMicroUsd: 700 } } });
  });

  test("one act with four targets applies all four or none, and a target whose state moved after prepare refuses the act", async () => {
    const s = await fixture(true);
    await s.budget.createStationBudget("film", "shot-2", 500);
    const targets = [
      { target: ACCOUNT_TARGET, limitMicros: 1100 },
      { target: PRODUCTION, limitMicros: 1100 },
      { target: SHOT_1, limitMicros: 600 },
      { target: SHOT_2, limitMicros: 700 },
    ];
    const prepared = await prepareSetLimit(s, targets);
    await s.db.transaction(async (tx) => {
      await s.budget.setLimitInTransaction(tx, SHOT_2, { revision: 0, limitMicros: 800 });
    });
    expect(await refusal(recordFor(s, prepared.challengeId))).toBe("moved");
    expect(await s.budget.getAccountBudget()).toMatchObject({ limitMicros: 1000, revision: 0 });
    expect(await s.budget.getProductionBudget("film")).toMatchObject({ limitMicros: 1000, revision: 0 });
    expect(await s.budget.getStationBudget("film", "shot-1")).toMatchObject({ limitMicros: 500, revision: 0 });
    expect(await s.budget.getStationBudget("film", "shot-2")).toMatchObject({ limitMicros: 800, revision: 1 });

    const fresh = await prepareSetLimit(s, targets);
    await recordFor(s, fresh.challengeId);
    expect(await s.budget.getAccountBudget()).toMatchObject({ limitMicros: 1100, revision: 1 });
    expect(await s.budget.getProductionBudget("film")).toMatchObject({ limitMicros: 1100, revision: 1 });
    expect(await s.budget.getStationBudget("film", "shot-1")).toMatchObject({ limitMicros: 600, revision: 1 });
    expect(await s.budget.getStationBudget("film", "shot-2")).toMatchObject({ limitMicros: 700, revision: 2 });
  });

  test("set_limit on a missing budget creates it at revision 1", async () => {
    const s = await fixture(true);
    expect(await s.budget.getStationBudget("film", "shot-3")).toBeNull();
    const prepared = await prepareSetLimit(s, [{ target: SHOT_3, limitMicros: 300 }]);
    await recordFor(s, prepared.challengeId);
    expect(await s.budget.getStationBudget("film", "shot-3")).toEqual({ limitMicros: 300, reservedMicros: 0, spentMicros: 0, breached: false, revision: 1 });
  });

  test("set_limit refuses an empty target list, a repeated target, and a limit below spent plus reserved", async () => {
    const s = await fixture(true);
    await unknown(s);
    expect(await refusal(prepareSetLimit(s, []))).toBe("invalid_payload");
    expect(await refusal(prepareSetLimit(s, [{ target: SHOT_1, limitMicros: 600 }, { target: SHOT_1, limitMicros: 700 }]))).toBe("invalid_payload");
    expect(await refusal(prepareSetLimit(s, [{ target: SHOT_1, limitMicros: 50 }]))).toBe("below_committed");
  });

  test("an act that names a production which does not exist is refused as not_found and writes nothing", async () => {
    const s = await fixture(true);
    const missing: BudgetTarget = { kind: "station", productionId: "absent", stationId: "shot-1" };
    expect(await refusal(prepareSetLimit(s, [{ target: missing, limitMicros: 100 }]))).toBe("not_found");
    expect(await s.budget.getProductionBudget("absent")).toBeNull();
  });
});

describe("owner acts: record identity", () => {
  test("a committed act records its actor, credential, challenge and consumption", async () => {
    const s = await fixture(true);
    const id = await unknown(s);
    const prepared = await prepareOwnerAct(s.db, ACCOUNT, { actor: OWNER, act: { kind: "write_off", operationId: id } }, ownerOptions(s));
    const record = await recordFor(s, prepared.challengeId);
    expect(record).toMatchObject({ format: "owner-act-v1", kind: "write_off", actor: OWNER, credentialId: "owner-passkey-1", challengeId: prepared.challengeId });
    expect(await s.db.get(ownerActPath(ACCOUNT, ownerActId(prepared.challengeId)))).toEqual(JSON.parse(JSON.stringify(record)));
    expect(await s.db.get(ownerActConsumedPath(ACCOUNT, prepared.challengeId))).toEqual({ consumedAt: 1_000_000, credentialId: "owner-passkey-1", actId: ownerActId(prepared.challengeId) });
  });
});

/** Sets the status of the generation action the owner-act fixture admitted its operations under. */
async function setActionStatus(s: Fixture, status: ActionStatus): Promise<void> {
  await s.db.transaction(async (tx) => {
    const action = await tx.get<Action>(hostedActionPath(ACCOUNT, "action"));
    if (action === null) throw new Error("missing action");
    tx.set(hostedActionPath(ACCOUNT, "action"), { ...action, status });
  });
}

describe("owner acts: write-off while the generation action is outstanding", () => {
  test("an acknowledged operation whose generation action is pending or running is refused at prepare and writes nothing", async () => {
    const s = await fixture(true);
    const { id, permit } = await dispatching(s, "shot");
    await s.operations.recordAcknowledgement(permit, "job-1", "ack");
    const before = await snapshot(s, id);
    expect(await refusal(prepareOwnerAct(s.db, ACCOUNT, { actor: OWNER, act: { kind: "write_off", operationId: id } }, ownerOptions(s)))).toBe("invalid_payload");
    expect(await snapshot(s, id)).toEqual(before);

    await setActionStatus(s, "pending");
    expect(await refusal(prepareOwnerAct(s.db, ACCOUNT, { actor: OWNER, act: { kind: "write_off", operationId: id } }, ownerOptions(s)))).toBe("invalid_payload");
    expect(await snapshot(s, id)).toEqual(before);
    expect((await s.operations.getOperation(id))?.state).toBe("acknowledged");
  });

  test("an acknowledged operation whose parent failed cannot be written off without provider-failure evidence", async () => {
    const s = await fixture(true);
    const { id, permit } = await dispatching(s, "shot");
    await s.operations.recordAcknowledgement(permit, "job-1", "ack");
    await setActionStatus(s, "failed");
    expect(await refusal(prepareOwnerAct(s.db, ACCOUNT, { actor: OWNER, act: { kind: "write_off", operationId: id } }, ownerOptions(s)))).toBe("invalid_payload");
    expect((await s.operations.getOperation(id))?.state).toBe("acknowledged");
    for (const budget of await budgetsOf(s)) expect(budget).toMatchObject({ spentMicros: 0, reservedMicros: 60 });
  });

  test("an action that moves back to pending after the challenge was prepared writes nothing: the record refuses as moved", async () => {
    const s = await fixture(true);
    const { id, permit } = await dispatching(s, "shot");
    await s.operations.markUnknown(permit);
    await setActionStatus(s, "failed");
    const prepared = await prepareOwnerAct(s.db, ACCOUNT, { actor: OWNER, act: { kind: "write_off", operationId: id } }, ownerOptions(s));
    await setActionStatus(s, "pending");
    const before = await snapshot(s, id);
    expect(await refusal(recordFor(s, prepared.challengeId))).toBe("moved");
    expect(await snapshot(s, id)).toEqual(before);
    expect(await s.db.get(ownerActConsumedPath(ACCOUNT, prepared.challengeId))).toBeNull();
  });
});

const METERED_ACCOUNT = "metered-account";
const METERED_PRODUCTION = "metered-production";
const METERED_STATION = "takes";
const METERED_OWNER: Principal = { kind: "person", accountId: METERED_ACCOUNT };
const METERED_CLOCK = Date.UTC(2026, 10, 12, 9, 0, 0);
const METERED_NONCE = "dispatch-nonce-1";
const METERED_ADDRESS = { accountId: METERED_ACCOUNT, productionId: METERED_PRODUCTION };
const ATLAS_MODEL = "kwaivgi/kling-v3.0-pro/image-to-video";
const TAKE_BYTES = new TextEncoder().encode("studio-take-bytes-for-overrun");

class MeteredArtifacts implements ArtifactStore {
  private readonly blobs = new Map<string, Uint8Array>();

  async put(source: Uint8Array | string, mediaType: string): Promise<StoredArtifact> {
    const bytes = typeof source === "string" ? new TextEncoder().encode(source) : source;
    const digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}` as ArtifactDigest;
    this.blobs.set(digest, bytes);
    return { digest, mediaType, bytes: bytes.byteLength, path: `memory:${digest}` };
  }

  async get(digest: ArtifactDigest): Promise<StoredArtifact | null> {
    const bytes = this.blobs.get(digest);
    return bytes === undefined ? null : { digest, mediaType: "application/octet-stream", bytes: bytes.byteLength, path: `memory:${digest}` };
  }

  async verify(digest: ArtifactDigest): Promise<boolean> {
    const bytes = this.blobs.get(digest);
    return bytes !== undefined && `sha256:${createHash("sha256").update(bytes).digest("hex")}` === digest;
  }

  async read(digest: string): Promise<Uint8Array> {
    const bytes = this.blobs.get(digest);
    if (bytes === undefined) throw new Error(`no bytes for ${digest}`);
    return bytes;
  }
}

/** An Atlas take admitted under a studio production with its account, production and takes budgets of 2 000 000. */
async function meteredWorld(db: StateDatabase): Promise<BudgetRepository> {
  await db.transaction(async (tx) => {
    tx.create(hostedProductionPath(METERED_ACCOUNT, METERED_PRODUCTION), { id: METERED_PRODUCTION, revision: 1, status: "active", state: { hostedAdmission: STUDIO_ADMISSION, stateFormat: STUDIO_STATE_FORMAT }, updatedAtMs: METERED_CLOCK } as unknown as Json);
  });
  const budget = new BudgetRepository(db, METERED_ACCOUNT);
  await budget.createAccountBudget(2_000_000);
  await budget.createProductionBudget(METERED_PRODUCTION, 2_000_000);
  await budget.createStationBudget(METERED_PRODUCTION, METERED_STATION, 2_000_000);
  return budget;
}

function atlasOperation(name: string, maximumMicros: number, state: IndexedOperationState, jobId: string | null): ProviderOperation {
  const id = `operation-${createHash("sha256").update(name).digest("hex")}`;
  return {
    id,
    productionId: METERED_PRODUCTION,
    parentActionId: `action-${id}`,
    logicalStepId: `take/${name}`,
    inputBindingDigest: `sha256:${"b".repeat(64)}`,
    state,
    dispatchNonce: METERED_NONCE,
    providerJobId: jobId,
    acknowledgementDigest: jobId === null ? null : `sha256:${"a".repeat(64)}`,
    resultDigest: null,
    costEvidenceDigest: null,
    actualMicros: null,
    provider: "atlasCloud",
    model: ATLAS_MODEL,
    endpointId: "atlas.video",
    credentialRevision: 1,
    requestDigest: `sha256:${"c".repeat(64)}`,
    quoteDigest: `sha256:${"d".repeat(64)}`,
    quoteKind: "bounded",
    quoteSource: "attested",
    transportDigest: `sha256:${"e".repeat(64)}`,
    maximumMicros,
    dispatchConsumed: true,
    createdAtMs: METERED_CLOCK,
    accounting: { schema: 1, basis: "pending" },
  } as unknown as ProviderOperation;
}

function quotedKieOperation(name: string, maximumMicros: number, state: IndexedOperationState, jobId: string): ProviderOperation {
  const base = atlasOperation(name, maximumMicros, state, jobId);
  const binding = {
    provider: "kie", model: "kling-3.0/video", endpointId: "kie.video", quoteSource: "provider_facts" as const,
    quoteRef: "kie-credit-source", catalogRevision: "bound-catalog", requestDigest: base.requestDigest,
    transportDigest: base.transportDigest!, maximumMicros, scope: null, settlementRate: { kind: "kie-credit" as const, amountMicros: 5000 },
  };
  return { ...base, ...binding, quoteDigest: studioQuoteDigest(binding) };
}

/** Admits an operation as admission does: its reservation under the takes station and its membership in its parent action's index. */
async function admitMetered(db: StateDatabase, budget: BudgetRepository, operation: ProviderOperation): Promise<void> {
  await db.transaction(async (tx) => {
    const current = await tx.get<ActionOperationIndex>(hostedActionOperationIndexPath(METERED_ACCOUNT, operation.parentActionId));
    if (current === null) tx.create(hostedActionOperationIndexPath(METERED_ACCOUNT, operation.parentActionId), emptyActionOperationIndex(METERED_PRODUCTION, operation.parentActionId));
  });
  await db.transaction(async (tx) => {
    const head = await readActionOperationIndexInTransaction(tx, METERED_ACCOUNT, METERED_PRODUCTION, operation.parentActionId);
    const append = await prepareOperationIndexAppend(tx, METERED_ACCOUNT, head, operation.id);
    await budget.reserveInTransaction(tx, METERED_PRODUCTION, operation.id, operation.maximumMicros, { stationId: METERED_STATION });
    tx.create(hostedOperationPath(METERED_ACCOUNT, operation.id), { ...operation, indexOrdinal: append.ordinal });
    append.commit();
  });
  await db.transaction(async (tx) => {
    const head = await readActionOperationIndexInTransaction(tx, METERED_ACCOUNT, METERED_PRODUCTION, operation.parentActionId);
    const stateCounts = { reserved: 0, dispatching: 0, acknowledged: 0, result_ready: 0, settled: 0, unknown: 0, not_submitted: 0 };
    stateCounts[operation.state] = head.count;
    tx.set(hostedActionOperationIndexPath(METERED_ACCOUNT, operation.parentActionId), { ...head, stateCounts });
  });
}

/** One finished parent's acknowledged Oxen operation, with its exact stored poll response. */
async function capturedOxenResponse(status: string, responseJobId = "oxen-job-1") {
  const db = new MemoryStateDatabase();
  const store = new MeteredArtifacts();
  const budget = await meteredWorld(db);
  const base = atlasOperation(`oxen-${status}`, 530_000, "acknowledged", "oxen-job-1");
  const id = hostedOperationId(METERED_PRODUCTION, base.logicalStepId, 0);
  const operation: ProviderOperation = { ...base, id, parentActionId: `action-${id}`, provider: "oxen", endpointId: "oxen.video", model: "kling-video-v4-0-image-to-video", operationClass: "shot-video" };
  await admitMetered(db, budget, operation);
  await db.transaction(async (tx) => {
    tx.create(hostedActionPath(METERED_ACCOUNT, operation.parentActionId), { id: operation.parentActionId, productionId: METERED_PRODUCTION, kind: "studio.generate", paid: false, status: "failed", createdAtMs: METERED_CLOCK } as unknown as Json);
  });
  await db.transaction(async (tx) => {
    (await appendOperationLedgerEntry(tx, METERED_ACCOUNT, METERED_PRODUCTION, { operationId: id, actionId: operation.parentActionId, operationClass: "shot-video", stationId: METERED_STATION, createdAtMs: METERED_CLOCK })).commit();
  });
  const bytes = new TextEncoder().encode(JSON.stringify({ generation_id: responseJobId, status }));
  const pollEvidenceDigest = await captureProviderPollEvidence({ db, store, accountId: METERED_ACCOUNT, operation, providerJobId: operation.providerJobId!, httpStatus: 200, responseBytes: bytes });
  return { db, store, budget, operation, pollEvidenceDigest, bytes };
}

function capturedMedia(store: MeteredArtifacts): Pick<StudioMediaStore, "stat" | "readRange"> {
  return {
    async stat(address, digest) {
      if (address.accountId !== METERED_ACCOUNT || address.productionId !== METERED_PRODUCTION) return null;
      const artifact = await store.get(digest as ArtifactDigest);
      return artifact === null ? null : { digest, bytes: artifact.bytes, mediaType: artifact.mediaType, durationSeconds: null };
    },
    async readRange(address, digest, range) {
      if (address.accountId !== METERED_ACCOUNT || address.productionId !== METERED_PRODUCTION || !await store.verify(digest as ArtifactDigest)) return null;
      const bytes = await store.read(digest);
      return bytes.slice(range.start, range.end + 1);
    },
  };
}

/** Captures the completed KIE poll through the real capture, then records the result pending its cost. */
async function completeMeteredPoll(db: StateDatabase, store: MeteredArtifacts, operation: ProviderOperation, creditsConsumed: number): Promise<void> {
  const response = { code: 200, msg: "success", data: { taskId: operation.providerJobId, state: "success", creditsConsumed } };
  const responseBytes = new TextEncoder().encode(JSON.stringify(response));
  const pollDigest = await captureProviderPollEvidence({ db, store, accountId: METERED_ACCOUNT, operation, providerJobId: operation.providerJobId!, httpStatus: 200, responseBytes });
  await db.transaction((tx) => recordStudioPollEvidence(tx, METERED_ACCOUNT, operation.id, pollDigest));
  const resultDigest = (await store.put(TAKE_BYTES, "video/mp4")).digest;
  const operations = new OperationRepository(db, METERED_ACCOUNT, {
    maxClockSkewMs: 0,
    clock: () => METERED_CLOCK,
    authority: {
      quote: async () => { throw new Error("metered test does not quote"); },
      dispatch: async () => { throw new Error("metered test does not dispatch"); },
      cost: async () => { throw new Error("metered test settles through the studio verifier"); },
    },
  });
  await operations.recordResultPendingCost({ operationId: operation.id, nonce: METERED_NONCE }, resultDigest);
}

function meteredSettlementOptions(store: MeteredArtifacts): StudioSettlementOptions {
  return { store, readBytes: (digest) => store.read(digest), resolveCredential: async () => null, clock: () => METERED_CLOCK };
}

describe("owner acts: clear breach after a metered overrun", () => {
  test("a metered settlement 600 000 over its 530 000 reservation breaches all three budgets; clear_breach naming that operation with covering limits clears them, and the next reservation is admitted", async () => {
    const db = new MemoryStateDatabase();
    const store = new MeteredArtifacts();
    const budget = await meteredWorld(db);
    const op = quotedKieOperation("overrun-take", 530_000, "acknowledged", "kie-task-1");
    await admitMetered(db, budget, op);
    await completeMeteredPoll(db, store, op, 120);
    expect(await settleStudioOperation(db, METERED_ADDRESS, op.id, meteredSettlementOptions(store))).toMatchObject({ status: "settled", basis: "metered_list_price", micros: 600_000 });
    expect(await budget.getAccountBudget()).toMatchObject({ breached: true, spentMicros: 600_000, reservedMicros: 0 });

    const scopes: BudgetTarget[] = [
      { kind: "account" },
      { kind: "production", productionId: METERED_PRODUCTION },
      { kind: "station", productionId: METERED_PRODUCTION, stationId: METERED_STATION },
    ];
    for (const target of scopes) {
      const prepared = await prepareOwnerAct(db, METERED_ACCOUNT, { actor: METERED_OWNER, act: { kind: "clear_breach", target, limitMicros: 2_000_000, evidence: { kind: "settled_overrun", operationIds: [op.id] } } }, { authority: personAccountAuthority, clock: () => METERED_CLOCK });
      await recordOwnerAct(db, METERED_ACCOUNT, { challengeId: prepared.challengeId, actor: METERED_OWNER, response: "passkey-ok" }, { authority: personAccountAuthority, clock: () => METERED_CLOCK, verifier });
    }
    expect(await budget.getAccountBudget()).toMatchObject({ breached: false, limitMicros: 2_000_000 });
    expect(await budget.getProductionBudget(METERED_PRODUCTION)).toMatchObject({ breached: false, limitMicros: 2_000_000 });
    expect(await budget.getStationBudget(METERED_PRODUCTION, METERED_STATION)).toMatchObject({ breached: false, limitMicros: 2_000_000 });

    const next = atlasOperation("next-take", 530_000, "reserved", null);
    await admitMetered(db, budget, next);
    expect(await db.get<Reservation>(reservationPath(METERED_ACCOUNT, next.id))).toMatchObject({ status: "reserved", maximumMicros: 530_000 });
  });

  test("a clear_breach naming an operation that did not settle above its maximum is refused", async () => {
    const db = new MemoryStateDatabase();
    const store = new MeteredArtifacts();
    const budget = await meteredWorld(db);
    const op = quotedKieOperation("under-take", 530_000, "acknowledged", "kie-task-1");
    await admitMetered(db, budget, op);
    await completeMeteredPoll(db, store, op, 95.2);
    expect(await settleStudioOperation(db, METERED_ADDRESS, op.id, meteredSettlementOptions(store))).toMatchObject({ status: "settled", micros: 476_000 });
    await db.transaction(async (tx) => {
      const current = await tx.get<Budget>(accountBudgetPath(METERED_ACCOUNT));
      if (current === null) throw new Error("missing account budget");
      tx.set(accountBudgetPath(METERED_ACCOUNT), { ...current, breached: true });
    });
    const refused = prepareOwnerAct(db, METERED_ACCOUNT, { actor: METERED_OWNER, act: { kind: "clear_breach", target: { kind: "account" }, limitMicros: 2_000_000, evidence: { kind: "settled_overrun", operationIds: [op.id] } } }, { authority: personAccountAuthority, clock: () => METERED_CLOCK });
    expect(await refusal(refused)).toBe("invalid_payload");
  });
});

describe("owner acts: production-scoped settlement and library creation", () => {
  test("a missing library is created only with the passkey act and rolls back when another target moves", async () => {
    const s = await fixture(true);
    const libraryPath = hostedProductionPath(ACCOUNT, "studio-library");
    const targets: { target: BudgetTarget; limitMicros: number }[] = [
      { target: { kind: "production", productionId: "studio-library" }, limitMicros: 700 },
      { target: ACCOUNT_TARGET, limitMicros: 1500 },
    ];
    const prepared = await prepareSetLimit(s, targets);
    expect(await s.db.get(libraryPath)).toBeNull();
    expect(await s.budget.getProductionBudget("studio-library")).toBeNull();
    await expect(recordOwnerAct(s.db, ACCOUNT, { actor: OWNER, challengeId: prepared.challengeId, response: "bad" }, recordOptions(s))).rejects.toMatchObject({ code: "verifier_refused" });
    expect(await s.db.get(libraryPath)).toBeNull();
    await s.db.transaction(async (tx) => {
      await s.budget.setLimitInTransaction(tx, ACCOUNT_TARGET, { revision: 0, limitMicros: 1200 });
    });
    expect(await refusal(recordFor(s, prepared.challengeId))).toBe("moved");
    expect(await s.db.get(libraryPath)).toBeNull();
    expect(await s.budget.getProductionBudget("studio-library")).toBeNull();
    expect(await s.db.get(ownerActConsumedPath(ACCOUNT, prepared.challengeId))).toBeNull();
    const fresh = await prepareSetLimit(s, targets);
    await recordFor(s, fresh.challengeId);
    expect(await s.db.get(libraryPath)).toMatchObject({ id: "studio-library", state: { format: "studio-library-v1" }, updatedAtMs: s.clock.now });
    expect(await s.budget.getProductionBudget("studio-library")).toMatchObject({ limitMicros: 700 });
    expect(await s.budget.getAccountBudget()).toMatchObject({ limitMicros: 1500 });
  });

  test("the reserved library address is fenced against creation, occupation and replacement", async () => {
    const s = await fixture(true);
    const target: BudgetTarget = { kind: "production", productionId: "studio-library" };
    const started = await prepareSetLimit(s, [{ target, limitMicros: 500 }]);
    await ensureStudioLibrary(s.db, ACCOUNT);
    expect(await refusal(recordFor(s, started.challengeId))).toBe("moved");
    expect(await s.budget.getProductionBudget("studio-library")).toBeNull();
    expect(await s.db.get(ownerActConsumedPath(ACCOUNT, started.challengeId))).toBeNull();
    const fresh = await prepareSetLimit(s, [{ target, limitMicros: 500 }]);
    await s.db.transaction(async (tx) => {
      tx.set(hostedProductionPath(ACCOUNT, "studio-library"), { id: "studio-library", revision: 1, status: "active", state: {}, updatedAtMs: 1 });
    });
    expect(await refusal(recordFor(s, fresh.challengeId))).toBe("not_found");
    expect(await refusal(prepareSetLimit(s, [{ target, limitMicros: 500 }]))).toBe("not_found");
    expect(await s.budget.getProductionBudget("studio-library")).toBeNull();
    expect(await s.db.get(ownerActConsumedPath(ACCOUNT, fresh.challengeId))).toBeNull();
  });

  test("scoped batch refuses a foreign operation, a missing parent, an unverified hold and an invalid reservation before challenge", async () => {
    const s = await fixture(true);
    const first = await dispatching(s, "scope-first");
    const second = await dispatching(s, "scope-second");
    await s.operations.markUnknown(first.permit);
    await s.operations.recordResultPendingCost(second.permit, "result");
    await setActionStatus(s, "failed");
    const scoped = (productionId: string, operationIds: readonly string[]) =>
      prepareOwnerAct(s.db, ACCOUNT, { actor: OWNER, act: { kind: "write_off_many", productionId, operationIds } }, ownerOptions(s));
    expect(await refusal(scoped("other-film", [first.id]))).toBe("not_found");
    expect(await refusal(scoped("film", [first.id, second.id]))).toBe("invalid_payload");
    const reservationPathOfFirst = reservationPath(ACCOUNT, first.id);
    const reservation = (await s.db.get<Reservation>(reservationPathOfFirst))!;
    await s.db.transaction(async (tx) => { tx.set(reservationPathOfFirst, { ...reservation, status: "settled" }); });
    expect(await refusal(scoped("film", [first.id]))).toBe("invalid_payload");
    await s.db.transaction(async (tx) => { tx.set(reservationPathOfFirst, reservation); tx.delete(hostedActionPath(ACCOUNT, "action")); });
    expect(await refusal(scoped("film", [first.id]))).toBe("not_found");
    expect((await s.operations.getOperation(first.id))?.state).toBe("unknown");
    expect((await s.operations.getOperation(second.id))?.state).toBe("result_ready");
    expect((await s.budget.getAccountBudget())?.reservedMicros).toBe(120);
  });

  test("a scoped batch binds every reservation and verified hold, then settles all or none", async () => {
    const s = await fixture(true);
    const first = await dispatching(s, "batch-unknown");
    const second = await dispatching(s, "batch-unreported");
    await s.operations.markUnknown(first.permit);
    await s.operations.recordResultPendingCost(second.permit, "result");
    await s.db.transaction(async (tx) => {
      const path = hostedOperationPath(ACCOUNT, second.id);
      const operation = await tx.get<ProviderOperation>(path);
      if (operation === null) throw new Error("missing operation");
      tx.set(path, { ...operation, settlementHold: { reason: "unreported", evidenceDigest: `sha256:${"a".repeat(64)}` } });
    });
    await setActionStatus(s, "succeeded");
    const act = { kind: "write_off_many", productionId: "film", operationIds: [first.id, second.id] };
    const prepared = await prepareOwnerAct(s.db, ACCOUNT, { actor: OWNER, act }, ownerOptions(s));
    const operationPath = hostedOperationPath(ACCOUNT, second.id);
    const held = (await s.db.get<ProviderOperation>(operationPath))!;
    await s.db.transaction(async (tx) => { tx.set(operationPath, { ...held, settlementHold: { reason: "unreported", evidenceDigest: "invalid" } }); });
    expect(await refusal(recordFor(s, prepared.challengeId))).toBe("moved");
    expect(await s.db.get(ownerActConsumedPath(ACCOUNT, prepared.challengeId))).toBeNull();
    await s.db.transaction(async (tx) => { tx.set(operationPath, held); });
    const path = reservationPath(ACCOUNT, second.id);
    const reservation = (await s.db.get<Reservation>(path))!;
    await s.db.transaction(async (tx) => { tx.set(path, { ...reservation, settlementEvidence: "changed" }); });
    expect(await refusal(recordFor(s, prepared.challengeId))).toBe("moved");
    expect(await s.db.get(ownerActConsumedPath(ACCOUNT, prepared.challengeId))).toBeNull();
    expect((await s.operations.getOperation(first.id))?.state).toBe("unknown");
    expect((await s.operations.getOperation(second.id))?.state).toBe("result_ready");
    expect(await s.budget.getAccountBudget()).toMatchObject({ reservedMicros: 120, spentMicros: 0 });
    await s.db.transaction(async (tx) => { tx.set(path, reservation); });
    const failingDb: StateDatabase = {
      get: s.db.get.bind(s.db),
      listActions: s.db.listActions.bind(s.db),
      transaction: <T>(body: (tx: StateTransaction) => Promise<T>) => s.db.transaction((tx) => body({
        get: tx.get.bind(tx),
        create: tx.create.bind(tx),
        set: (key, value) => {
          if (key === hostedOperationPath(ACCOUNT, second.id)) throw new Error("injected transaction abort");
          tx.set(key, value);
        },
        delete: tx.delete.bind(tx),
      })),
    };
    await expect(recordOwnerAct(failingDb, ACCOUNT, { actor: OWNER, challengeId: prepared.challengeId, response: "passkey-ok" }, recordOptions(s))).rejects.toThrow("injected transaction abort");
    expect(await s.budget.getAccountBudget()).toMatchObject({ reservedMicros: 120, spentMicros: 0 });
    expect(await s.budget.getProductionBudget("film")).toMatchObject({ reservedMicros: 120, spentMicros: 0 });
    expect((await s.operations.getOperation(first.id))?.state).toBe("unknown");
    expect(await s.db.get(ownerActConsumedPath(ACCOUNT, prepared.challengeId))).toBeNull();
    await recordFor(s, prepared.challengeId);
    expect((await s.operations.getOperation(first.id))?.state).toBe("settled");
    expect((await s.operations.getOperation(second.id))?.state).toBe("settled");
    expect(await s.budget.getAccountBudget()).toMatchObject({ reservedMicros: 0, spentMicros: 120 });
  });
});

test("the in-transaction owner fence is repeated after passkey verification", async () => {
  const s = await fixture(true);
  const fencePath = "test-owner-standing/current";
  await s.db.transaction(async (tx) => { tx.create(fencePath, { owner: true }); });
  const ownerFence = async (tx: StateTransaction) => (await tx.get<{ owner: boolean }>(fencePath))?.owner === true;
  const prepared = await prepareOwnerAct(s.db, ACCOUNT, {
    actor: OWNER, act: {
      kind: "set_limit", targets: [
        { target: ACCOUNT_TARGET, limitMicros: 1500 },
      ]
    }
  }, { ...ownerOptions(s), ownerFence });
  const revokeDuringVerification: StudioAssertionVerifier = {
    async verify() {
      await s.db.transaction(async (tx) => { tx.set(fencePath, { owner: false }); });
      return { credentialId: "owner-passkey-1" };
    },
  };
  await expect(recordOwnerAct(s.db, ACCOUNT, { actor: OWNER, challengeId: prepared.challengeId, response: "passkey-ok" },
    { ...ownerOptions(s), ownerFence, verifier: revokeDuringVerification })).rejects.toMatchObject({ code: "not_owner" });
  expect(await s.budget.getAccountBudget()).toMatchObject({ limitMicros: 1000, revision: 0 });
  expect(await s.db.get(ownerActConsumedPath(ACCOUNT, prepared.challengeId))).toBeNull();
});

test("a pre-library-fence challenge for an existing library remains usable", async () => {
  const s = await fixture(true);
  await ensureStudioLibrary(s.db, ACCOUNT);
  const target: BudgetTarget = { kind: "production", productionId: "studio-library" };
  const prepared = await prepareSetLimit(s, [{ target, limitMicros: 300 }]);
  if (prepared.challenge.boundState.kind !== "set_limit_entries") throw new Error("unexpected bound state");
  const first = prepared.challenge.boundState.entries[0];
  if (first === undefined || first.kind !== "budget") throw new Error("missing budget state");
  const { library: _library, ...legacy } = first;
  await s.db.transaction(async (tx) => {
    tx.set(ownerActChallengePath(ACCOUNT, prepared.challengeId), {
      ...prepared.challenge, boundState: { kind: "set_limit_entries", entries: [legacy] },
    });
  });
  await recordFor(s, prepared.challengeId);
  expect(await s.budget.getProductionBudget("studio-library")).toMatchObject({ limitMicros: 300 });
});

test("a production target that changes before the assertion refuses the whole limits act", async () => {
  const s = await fixture(true);
  const prepared = await prepareSetLimit(s, [
    { target: ACCOUNT_TARGET, limitMicros: 1500 },
    { target: PRODUCTION, limitMicros: 1500 },
  ]);
  await s.db.transaction(async (tx) => {
    const path = hostedProductionPath(ACCOUNT, "film");
    const production = await tx.get<{ id: string; revision: number; status: string; state: Json; updatedAtMs: number }>(path);
    if (production === null) throw new Error("missing production");
    tx.set(path, { ...production, revision: production.revision + 1 });
  });
  expect(await refusal(recordFor(s, prepared.challengeId))).toBe("moved");
  expect(await s.budget.getAccountBudget()).toMatchObject({ limitMicros: 1000 });
  expect(await s.budget.getProductionBudget("film")).toMatchObject({ limitMicros: 1000 });
  expect(await s.db.get(ownerActConsumedPath(ACCOUNT, prepared.challengeId))).toBeNull();
});

test("studio-only limits refuse a non-studio production inside the prepared act", async () => {
  const s = await fixture(false);
  const attempt = prepareOwnerAct(s.db, ACCOUNT, {
    actor: OWNER, act: {
      kind: "set_limit", studioOnly: true, targets: [{ target: PRODUCTION, limitMicros: 1500 }],
    }
  }, ownerOptions(s));
  expect(await refusal(attempt)).toBe("not_found");
  expect(await s.budget.getProductionBudget("film")).toMatchObject({ limitMicros: 1000 });
});

test("a scoped owner act settles the full fifty-operation batch atomically", async () => {
  const s = await fixture(true, 1);
  const ids: string[] = [];
  for (let index = 0; index < 50; index++) {
    const operation = await dispatching(s, `batch-max-${index}`);
    await s.operations.markUnknown(operation.permit);
    ids.push(operation.id);
  }
  await setActionStatus(s, "failed");
  const prepared = await prepareOwnerAct(s.db, ACCOUNT, {
    actor: OWNER, act: {
      kind: "write_off_many", productionId: "film", operationIds: ids,
    }
  }, ownerOptions(s));
  await recordFor(s, prepared.challengeId);
  expect(await s.budget.getAccountBudget()).toMatchObject({ spentMicros: 50, reservedMicros: 0 });
  expect(await s.budget.getProductionBudget("film")).toMatchObject({ spentMicros: 50, reservedMicros: 0 });
  expect((await s.db.get<ActionOperationIndex>(hostedActionOperationIndexPath(ACCOUNT, "action")))?.stateCounts).toMatchObject({ unknown: 0, settled: 50 });
  for (const id of ids) expect((await s.operations.getOperation(id))?.state).toBe("settled");
});

test("a limits act exceeding the transaction write bound is refused before any target changes", async () => {
  const s = await fixture(true);
  const targets = Array.from({ length: 499 }, (_, index) => ({
    target: { kind: "station" as const, productionId: "film", stationId: `stage-${index}` }, limitMicros: 100,
  }));
  const prepared = prepareOwnerAct(s.db, ACCOUNT, { actor: OWNER, act: { kind: "set_limit", targets } }, ownerOptions(s));
  await expect(prepared).rejects.toMatchObject({ code: "invalid_payload", message: "too many limits to save at once" });
  expect(await s.budget.getAccountBudget()).toMatchObject({ limitMicros: 1000 });
  expect(await s.budget.getStationBudget("film", "stage-0")).toBeNull();
});

test("a captured Oxen poll alone never exposes a settlement offer or authorizes a write-off", async () => {
  for (const status of ["failed", "succeeded"]) {
    const { db, budget, operation } = await capturedOxenResponse(status);
    expect((await studioSpendPage(db, METERED_ADDRESS)).toSettle).toEqual([]);
    const act = { kind: "write_off_many", productionId: METERED_PRODUCTION, operationIds: [operation.id] };
    expect(await refusal(prepareOwnerAct(db, METERED_ACCOUNT, { actor: METERED_OWNER, act }, { authority: personAccountAuthority, clock: () => METERED_CLOCK }))).toBe("invalid_payload");
    expect(await budget.getAccountBudget()).toMatchObject({ spentMicros: 0, reservedMicros: 530_000 });
  }
});

test("a captured failed or cancelled Oxen response can be attested and replayed without another request", async () => {
  for (const status of ["failed", "cancelled"] as const) {
    const { db, store, budget, operation, pollEvidenceDigest } = await capturedOxenResponse(status);
    const media = capturedMedia(store);
    const verified = await readStudioPollResponse(db, media, METERED_ADDRESS, operation);
    if (!verified) throw new Error("missing captured response");
    expect(verified).toMatchObject({ pollEvidenceDigest, status });
    let guards = 0;
    const guard = async () => { guards++; };
    const digest = await recordStudioProviderFailure(db, METERED_ADDRESS, operation, verified, guard);
    expect(await recordStudioProviderFailure(db, METERED_ADDRESS, operation, verified, guard)).toBe(digest);
    expect(guards).toBe(2);
    const snapshot = await prepareStudioProviderFailure(db, media, METERED_ADDRESS, operation.id);
    expect(snapshot).toMatchObject({ failureRecordDigest: digest, pollEvidenceDigest, status, providerJobId: "oxen-job-1" });
    const providerFailure = (address: typeof METERED_ADDRESS, id: string) => prepareStudioProviderFailure(db, media, address, id);
    const line = (await studioSpendPage(db, METERED_ADDRESS, { providerFailure })).toSettle[0]?.whyLine;
    expect(line).toBe(`The provider reported this job ${status === "cancelled" ? "was cancelled" : "failed"}. Settling it records the reserved amount as spent.`);
    expect(await db.get<ProviderOperation>(hostedOperationPath(METERED_ACCOUNT, operation.id))).toMatchObject({ state: "acknowledged", actualMicros: null });
    expect(await budget.getAccountBudget()).toMatchObject({ spentMicros: 0, reservedMicros: 530_000 });
  }
});

test("a succeeded or wrong-job Oxen response cannot be relabeled as a provider failure", async () => {
  for (const [status, job] of [["succeeded", "oxen-job-1"], ["failed", "different-job"]] as const) {
    const { db, store, budget, operation } = await capturedOxenResponse(status, job);
    const media = capturedMedia(store);
    const verified = await readStudioPollResponse(db, media, METERED_ADDRESS, operation);
    if (!verified) throw new Error("missing response");
    expect(verified.status).toBe(status === "succeeded" ? "succeeded" : "unparseable");
    await expect(recordStudioProviderFailure(db, METERED_ADDRESS, operation, verified, async () => { })).rejects.toThrow("invalid provider failure evidence");
    const forged: StudioProviderFailureRecord = {
      format: "studio-provider-failure-v1", accountId: METERED_ACCOUNT, productionId: METERED_PRODUCTION,
      operationId: operation.id, parentActionId: operation.parentActionId, provider: "oxen", endpointId: "oxen.video",
      model: operation.model, operationClass: "shot-video", transportDigest: operation.transportDigest!,
      providerJobId: operation.providerJobId!, dispatchNonce: operation.dispatchNonce!, credentialRevision: operation.credentialRevision,
      pollEvidenceDigest: verified.pollEvidenceDigest, responseDigest: verified.responseDigest, responseBytes: verified.responseBytes,
      status: "failed", recordedAtMs: METERED_CLOCK,
    };
    await db.transaction(async (tx) => { tx.create(studioProviderFailurePath(METERED_ACCOUNT, operation.id), forged); });
    expect(await prepareStudioProviderFailure(db, media, METERED_ADDRESS, operation.id)).toBeNull();
    const providerFailure = (address: typeof METERED_ADDRESS, id: string) => prepareStudioProviderFailure(db, media, address, id);
    expect((await studioSpendPage(db, METERED_ADDRESS, { providerFailure })).toSettle).toEqual([]);
    const act = { kind: "write_off_many", productionId: METERED_PRODUCTION, operationIds: [operation.id] };
    expect(await refusal(prepareOwnerAct(db, METERED_ACCOUNT, { actor: METERED_OWNER, act }, { authority: personAccountAuthority, clock: () => METERED_CLOCK, providerFailure }))).toBe("invalid_payload");
    expect(await budget.getAccountBudget()).toMatchObject({ spentMicros: 0, reservedMicros: 530_000 });
  }
});

test("missing pointers, changed bytes and oversized evidence never authorize a provider failure", async () => {
  const { db, store, budget, operation, bytes } = await capturedOxenResponse("failed");
  const media = capturedMedia(store);
  const pointerPath = studioPollEvidencePointerPath(METERED_ACCOUNT, operation.id);
  const pointer = await db.get(pointerPath);
  if (!pointer) throw new Error("missing pointer");
  await db.transaction(async (tx) => { tx.delete(pointerPath); });
  expect(await readStudioPollResponse(db, media, METERED_ADDRESS, operation)).toBeNull();
  const recaptured = await captureProviderPollEvidence({ db, store, accountId: METERED_ACCOUNT, operation, providerJobId: operation.providerJobId!, httpStatus: 200, responseBytes: bytes });
  const verified = await readStudioPollResponse(db, media, METERED_ADDRESS, operation);
  if (!verified) throw new Error("missing recaptured response");
  expect(verified.pollEvidenceDigest).toBe(recaptured);
  const damaged: Pick<StudioMediaStore, "stat" | "readRange"> = {
    stat: media.stat,
    async readRange(address, digest, range) {
      const original = await media.readRange(address, digest, range);
      if (original === null) return null;
      const copy = original.slice();
      copy[0] = (copy[0] ?? 0) ^ 1;
      return copy;
    },
  };
  await expect(readStudioPollResponse(db, damaged, METERED_ADDRESS, operation)).rejects.toThrow("does not match its digest");
  const oversized: Pick<StudioMediaStore, "stat" | "readRange"> = {
    async stat(address, digest) { const current = await media.stat(address, digest); return current === null ? null : { ...current, bytes: 1_048_577 }; },
    async readRange() { throw new Error("oversized evidence must not be read"); },
  };
  await expect(readStudioPollResponse(db, oversized, METERED_ADDRESS, operation)).rejects.toThrow("too large");
  expect(await readStudioUnknownFailureResponse(media, METERED_ADDRESS, "different-job", verified.responseDigest)).toMatchObject({ status: "unparseable" });
  await recordStudioProviderFailure(db, METERED_ADDRESS, operation, verified, async () => { });
  await expect(prepareStudioProviderFailure(db, damaged, METERED_ADDRESS, operation.id)).rejects.toThrow("does not match its digest");
  expect(await budget.getAccountBudget()).toMatchObject({ spentMicros: 0, reservedMicros: 530_000 });
});

test("a verified acknowledged failure is offered and written off at the reserved amount", async () => {
  for (const kind of ["write_off", "write_off_many"] as const) {
    const { db, store, budget, operation } = await capturedOxenResponse("failed");
    const media = capturedMedia(store);
    const verified = await readStudioPollResponse(db, media, METERED_ADDRESS, operation);
    if (!verified) throw new Error("missing response");
    await recordStudioProviderFailure(db, METERED_ADDRESS, operation, verified, async () => { });
    const providerFailure = (address: typeof METERED_ADDRESS, id: string) => prepareStudioProviderFailure(db, media, address, id);
    const snapshot = await providerFailure(METERED_ADDRESS, operation.id);
    if (!snapshot) throw new Error("missing snapshot");
    const page = await studioSpendPage(db, METERED_ADDRESS, { providerFailure });
    expect(page.headline).toMatchObject({ spentMicros: 0, reservedMicros: 530_000 });
    expect(page.toSettle).toMatchObject([{ operationId: operation.id, why: "provider_failed", reservedMicros: 530_000 }]);
    const act = kind === "write_off" ? { kind, operationId: operation.id } : { kind, productionId: METERED_PRODUCTION, operationIds: [operation.id] };
    const options = { authority: personAccountAuthority, clock: () => METERED_CLOCK, providerFailure };
    const prepared = await prepareOwnerAct(db, METERED_ACCOUNT, { actor: METERED_OWNER, act }, options);
    expect(prepared.challenge.providerFailureDigests?.[operation.id]).toBe(studioProviderFailureSnapshotDigest(snapshot));
    expect(JSON.stringify(prepared.challenge)).not.toContain("generation_id");
    const record = await recordOwnerAct(db, METERED_ACCOUNT, { challengeId: prepared.challengeId, actor: METERED_OWNER, response: "passkey-ok" }, { ...options, verifier });
    expect(JSON.stringify(record.evidence)).toContain(studioProviderFailureSnapshotDigest(snapshot));
    expect(await db.get<Reservation>(reservationPath(METERED_ACCOUNT, operation.id))).toMatchObject({ status: "settled", actualMicros: 530_000, accounting: { basis: "owner_write_off" } });
    expect(await budget.getAccountBudget()).toMatchObject({ spentMicros: 530_000, reservedMicros: 0 });
    expect((await studioSpendPage(db, METERED_ADDRESS, { providerFailure })).toSettle).toEqual([]);
  }
});

test("provider-failure prepare and assertion bind the operation, poll evidence, bytes and parent at commit", async () => {
  for (const changed of ["transport", "class", "job", "nonce", "parent", "parent-id", "production", "reservation", "pointer", "record", "bytes"] as const) {
    const { db, store, budget, operation } = await capturedOxenResponse("failed");
    const source = capturedMedia(store);
    let bytesAvailable = true;
    const media: Pick<StudioMediaStore, "stat" | "readRange"> = {
      stat: source.stat,
      readRange: async (address, digest, range) => bytesAvailable ? source.readRange(address, digest, range) : null,
    };
    const verified = await readStudioPollResponse(db, media, METERED_ADDRESS, operation);
    if (!verified) throw new Error("missing response");
    await recordStudioProviderFailure(db, METERED_ADDRESS, operation, verified, async () => { });
    const providerFailure = (address: typeof METERED_ADDRESS, id: string) => prepareStudioProviderFailure(db, media, address, id);
    const options = { authority: personAccountAuthority, clock: () => METERED_CLOCK, providerFailure };
    const act = { kind: "write_off_many", productionId: METERED_PRODUCTION, operationIds: [operation.id] };
    const prepared = await prepareOwnerAct(db, METERED_ACCOUNT, { actor: METERED_OWNER, act }, options);
    if (changed === "bytes") bytesAvailable = false;
    else await db.transaction(async (tx) => {
      if (changed === "parent") {
        const path = hostedActionPath(METERED_ACCOUNT, operation.parentActionId);
        const action = await tx.get<Action>(path);
        if (!action) throw new Error("missing action");
        tx.set(path, { ...action, status: "running" });
      } else if (changed === "production") {
        const path = hostedProductionPath(METERED_ACCOUNT, METERED_PRODUCTION);
        const production = await tx.get<{ id: string; revision: number; status: string; state: Json; updatedAtMs: number }>(path);
        if (!production) throw new Error("missing production");
        tx.set(path, { ...production, status: "cancelled" });
      } else if (changed === "reservation") {
        const path = reservationPath(METERED_ACCOUNT, operation.id);
        const reservation = await tx.get<Reservation>(path);
        if (!reservation) throw new Error("missing reservation");
        tx.set(path, { ...reservation, settlementEvidence: "changed" });
      } else if (changed === "pointer") {
        tx.delete(studioPollEvidencePointerPath(METERED_ACCOUNT, operation.id));
      } else if (changed === "record") {
        const path = studioProviderFailurePath(METERED_ACCOUNT, operation.id);
        const record = await tx.get<StudioProviderFailureRecord>(path);
        if (!record) throw new Error("missing failure record");
        tx.set(path, { ...record, recordedAtMs: record.recordedAtMs + 1 });
      } else {
        const path = hostedOperationPath(METERED_ACCOUNT, operation.id);
        const current = await tx.get<ProviderOperation>(path);
        if (!current) throw new Error("missing operation");
        const change = changed === "transport" ? { transportDigest: "another-transport" } : changed === "class" ? { operationClass: "shot-edit" as const } :
          changed === "parent-id" ? { parentActionId: "another-parent" } : changed === "job" ? { providerJobId: "different-job" } : { dispatchNonce: "different-nonce" };
        tx.set(path, { ...current, ...change });
      }
    });
    expect(await refusal(recordOwnerAct(db, METERED_ACCOUNT, { challengeId: prepared.challengeId, actor: METERED_OWNER, response: "passkey-ok" }, { ...options, verifier }))).toBe("moved");
    expect(await db.get(ownerActConsumedPath(METERED_ACCOUNT, prepared.challengeId))).toBeNull();
    expect(await budget.getAccountBudget()).toMatchObject({ spentMicros: 0, reservedMicros: 530_000 });
  }
});

test("a terminal production permits a verified failed job even when its parent cannot resume", async () => {
  for (const productionStatus of ["cancelled", "completed"] as const) {
    for (const parentStatus of ["pending", "running"] as const) {
      const { db, store, budget, operation } = await capturedOxenResponse("failed");
      const actionPath = hostedActionPath(METERED_ACCOUNT, operation.parentActionId);
      const productionPath = hostedProductionPath(METERED_ACCOUNT, METERED_PRODUCTION);
      const lease: Lease = { actionId: operation.parentActionId, productionId: METERED_PRODUCTION, owner: "worker", claimId: "claim", epoch: 1, expiresAtMs: METERED_CLOCK + 60_000 };
      await db.transaction(async (tx) => {
        const action = await tx.get<Action>(actionPath);
        const production = await tx.get<{ id: string; revision: number; status: string; state: Json; updatedAtMs: number }>(productionPath);
        if (!action || !production) throw new Error("missing parent");
        tx.set(actionPath, { ...action, status: parentStatus, owner: lease.owner, claimId: lease.claimId, epoch: lease.epoch, expiresAtMs: lease.expiresAtMs });
        tx.set(productionPath, { ...production, status: productionStatus });
      });
      const productions = new ProductionRepository(db, METERED_ACCOUNT, { maxClockSkewMs: 0, clock: () => METERED_CLOCK });
      await expect(productions.claim(METERED_PRODUCTION, operation.parentActionId, 1, "other", "other", 60_000)).rejects.toThrow("production is terminal");
      await expect(productions.renew(METERED_PRODUCTION, 1, lease, 60_000)).rejects.toThrow("production is terminal");
      const media = capturedMedia(store);
      const verified = await readStudioPollResponse(db, media, METERED_ADDRESS, operation);
      if (!verified) throw new Error("missing response");
      await recordStudioProviderFailure(db, METERED_ADDRESS, operation, verified, async () => { });
      const providerFailure = (address: typeof METERED_ADDRESS, id: string) => prepareStudioProviderFailure(db, media, address, id);
      expect(await providerFailure(METERED_ADDRESS, operation.id)).toMatchObject({ parentTerminal: "production_terminal", parentStatus, productionStatus });
      expect((await studioSpendPage(db, METERED_ADDRESS, { providerFailure })).toSettle).toMatchObject([{ operationId: operation.id, why: "provider_failed" }]);
      const options = { authority: personAccountAuthority, clock: () => METERED_CLOCK, providerFailure };
      const act = { kind: "write_off_many", productionId: METERED_PRODUCTION, operationIds: [operation.id] };
      const prepared = await prepareOwnerAct(db, METERED_ACCOUNT, { actor: METERED_OWNER, act }, options);
      await recordOwnerAct(db, METERED_ACCOUNT, { challengeId: prepared.challengeId, actor: METERED_OWNER, response: "passkey-ok" }, { ...options, verifier });
      expect(await budget.getAccountBudget()).toMatchObject({ spentMicros: 530_000, reservedMicros: 0 });
    }
  }
});

test("an owner payload cannot supply a forged provider-failure snapshot or digest", async () => {
  const { db, operation } = await capturedOxenResponse("failed");
  const options = { authority: personAccountAuthority, clock: () => METERED_CLOCK };
  for (const field of [{ providerFailure: { status: "failed" } }, { providerFailureDigests: { [operation.id]: `sha256:${"a".repeat(64)}` } }]) {
    const act = { kind: "write_off_many", productionId: METERED_PRODUCTION, operationIds: [operation.id], ...field };
    expect(await refusal(prepareOwnerAct(db, METERED_ACCOUNT, { actor: METERED_OWNER, act }, options))).toBe("invalid_payload");
  }
  const input = { actor: METERED_OWNER, act: { kind: "write_off_many", productionId: METERED_PRODUCTION, operationIds: [operation.id] }, providerFailureDigests: { [operation.id]: `sha256:${"a".repeat(64)}` } };
  expect(await refusal(prepareOwnerAct(db, METERED_ACCOUNT, input, options))).toBe("invalid_payload");
});

test("failure evidence preparation reads bytes only outside transactions and a lost claim writes no attestation", async () => {
  const { db, store, operation } = await capturedOxenResponse("failed");
  const media = capturedMedia(store);
  const verified = await readStudioPollResponse(db, media, METERED_ADDRESS, operation);
  if (!verified) throw new Error("missing response");
  await expect(recordStudioProviderFailure(db, METERED_ADDRESS, operation, verified, async () => { throw new Error("claim lost"); })).rejects.toThrow("claim lost");
  expect(await db.get(studioProviderFailurePath(METERED_ACCOUNT, operation.id))).toBeNull();
  await recordStudioProviderFailure(db, METERED_ADDRESS, operation, verified, async () => { });
  let inTransaction = false;
  const guardedDb: StateDatabase = {
    get: db.get.bind(db),
    listActions: db.listActions.bind(db),
    transaction: <T>(body: (tx: StateTransaction) => Promise<T>) => db.transaction(async (tx) => {
      if (inTransaction) throw new Error("nested transaction");
      inTransaction = true;
      try { return await body(tx); } finally { inTransaction = false; }
    }),
  };
  const guardedMedia: Pick<StudioMediaStore, "stat" | "readRange"> = {
    async stat(address, digest) {
      if (inTransaction) throw new Error("stat inside transaction");
      return media.stat(address, digest);
    },
    async readRange(address, digest, range) {
      if (inTransaction) throw new Error("range read inside transaction");
      return media.readRange(address, digest, range);
    },
  };
  const providerFailure = (address: typeof METERED_ADDRESS, id: string) => prepareStudioProviderFailure(guardedDb, guardedMedia, address, id);
  const act = { kind: "write_off_many", productionId: METERED_PRODUCTION, operationIds: [operation.id] };
  const options = { authority: personAccountAuthority, clock: () => METERED_CLOCK, providerFailure };
  expect((await studioSpendPage(guardedDb, METERED_ADDRESS, { providerFailure })).toSettle).toMatchObject([{ operationId: operation.id, why: "provider_failed" }]);
  const prepared = await prepareOwnerAct(guardedDb, METERED_ACCOUNT, { actor: METERED_OWNER, act }, options);
  await recordOwnerAct(guardedDb, METERED_ACCOUNT, { challengeId: prepared.challengeId, actor: METERED_OWNER, response: "passkey-ok" }, { ...options, verifier });
});

test("a nonterminal or suspended production with a live parent does not make a failed provider job eligible", async () => {
  for (const status of ["active", "awaiting_review", "suspended"]) {
    const { db, store, budget, operation } = await capturedOxenResponse("failed");
    const actionPath = hostedActionPath(METERED_ACCOUNT, operation.parentActionId);
    const productionPath = hostedProductionPath(METERED_ACCOUNT, METERED_PRODUCTION);
    await db.transaction(async (tx) => {
      const action = await tx.get<Action>(actionPath);
      const production = await tx.get<{ id: string; revision: number; status: string; state: Json; updatedAtMs: number }>(productionPath);
      if (!action || !production) throw new Error("missing parent");
      tx.set(actionPath, { ...action, status: "pending" });
      tx.set(productionPath, { ...production, status });
    });
    const media = capturedMedia(store);
    const verified = await readStudioPollResponse(db, media, METERED_ADDRESS, operation);
    if (!verified) throw new Error("missing response");
    await recordStudioProviderFailure(db, METERED_ADDRESS, operation, verified, async () => { });
    expect(await prepareStudioProviderFailure(db, media, METERED_ADDRESS, operation.id)).toBeNull();
    expect(await budget.getAccountBudget()).toMatchObject({ spentMicros: 0, reservedMicros: 530_000 });
  }
});

test("recording a provider failure refuses a changed job, nonce, transport or operation class", async () => {
  for (const changed of ["job", "nonce", "transport", "class"] as const) {
    const { db, store, budget, operation } = await capturedOxenResponse("failed");
    const verified = await readStudioPollResponse(db, capturedMedia(store), METERED_ADDRESS, operation);
    if (!verified) throw new Error("missing response");
    await db.transaction(async (tx) => {
      const path = hostedOperationPath(METERED_ACCOUNT, operation.id);
      const current = await tx.get<ProviderOperation>(path);
      if (!current) throw new Error("missing operation");
      const update = changed === "job" ? { providerJobId: "different" } : changed === "nonce" ? { dispatchNonce: "different" } :
        changed === "transport" ? { transportDigest: "different" } : { operationClass: "shot-edit" as const };
      tx.set(path, { ...current, ...update });
    });
    await expect(recordStudioProviderFailure(db, METERED_ADDRESS, operation, verified, async () => { })).rejects.toThrow("operation changed");
    expect(await db.get(studioProviderFailurePath(METERED_ACCOUNT, operation.id))).toBeNull();
    expect(await budget.getAccountBudget()).toMatchObject({ spentMicros: 0, reservedMicros: 530_000 });
  }
});

test("a captured non-UTF-8 Oxen body is unparseable and cannot produce a failure attestation", async () => {
  const { db, store, operation } = await capturedOxenResponse("failed");
  await db.transaction(async (tx) => { tx.delete(studioPollEvidencePointerPath(METERED_ACCOUNT, operation.id)); });
  await captureProviderPollEvidence({ db, store, accountId: METERED_ACCOUNT, operation, providerJobId: operation.providerJobId!, httpStatus: 200, responseBytes: new Uint8Array([0xff, 0xfe]) });
  const verified = await readStudioPollResponse(db, capturedMedia(store), METERED_ADDRESS, operation);
  if (!verified) throw new Error("missing poll response");
  expect(verified.status).toBe("unparseable");
  await expect(recordStudioProviderFailure(db, METERED_ADDRESS, operation, verified, async () => { })).rejects.toThrow("invalid provider failure evidence");
  expect(await db.get(studioProviderFailurePath(METERED_ACCOUNT, operation.id))).toBeNull();
});

test("a spend view rebinds the prepared failure before offering settlement", async () => {
  const { db, store, budget, operation } = await capturedOxenResponse("failed");
  const media = capturedMedia(store);
  const verified = await readStudioPollResponse(db, media, METERED_ADDRESS, operation);
  if (!verified) throw new Error("missing response");
  await recordStudioProviderFailure(db, METERED_ADDRESS, operation, verified, async () => { });
  const providerFailure = async (address: typeof METERED_ADDRESS, id: string) => {
    const snapshot = await prepareStudioProviderFailure(db, media, address, id);
    await db.transaction(async (tx) => {
      const path = hostedOperationPath(METERED_ACCOUNT, id);
      const current = await tx.get<ProviderOperation>(path);
      if (!current) throw new Error("missing operation");
      tx.set(path, { ...current, transportDigest: "changed-after-prepare" });
    });
    return snapshot;
  };
  const page = await studioSpendPage(db, METERED_ADDRESS, { providerFailure });
  expect(page.toSettle).toEqual([]);
  expect(page.headline).toMatchObject({ spentMicros: 0, reservedMicros: 530_000 });
  expect(await budget.getAccountBudget()).toMatchObject({ spentMicros: 0, reservedMicros: 530_000 });
});

test("the owner commit rebinds failure records after the last external byte verification", async () => {
  const { db, store, budget, operation } = await capturedOxenResponse("failed");
  const media = capturedMedia(store);
  const verified = await readStudioPollResponse(db, media, METERED_ADDRESS, operation);
  if (!verified) throw new Error("missing response");
  await recordStudioProviderFailure(db, METERED_ADDRESS, operation, verified, async () => { });
  let reads = 0;
  const providerFailure = async (address: typeof METERED_ADDRESS, id: string) => {
    const snapshot = await prepareStudioProviderFailure(db, media, address, id);
    if (++reads === 2) await db.transaction(async (tx) => { tx.delete(studioPollEvidencePointerPath(METERED_ACCOUNT, id)); });
    return snapshot;
  };
  const options = { authority: personAccountAuthority, clock: () => METERED_CLOCK, providerFailure };
  const act = { kind: "write_off_many", productionId: METERED_PRODUCTION, operationIds: [operation.id] };
  const prepared = await prepareOwnerAct(db, METERED_ACCOUNT, { actor: METERED_OWNER, act }, options);
  expect(await refusal(recordOwnerAct(db, METERED_ACCOUNT, { challengeId: prepared.challengeId, actor: METERED_OWNER, response: "passkey-ok" }, { ...options, verifier }))).toBe("moved");
  expect(reads).toBe(2);
  expect(await db.get(ownerActConsumedPath(METERED_ACCOUNT, prepared.challengeId))).toBeNull();
  expect(await budget.getAccountBudget()).toMatchObject({ spentMicros: 0, reservedMicros: 530_000 });
});
