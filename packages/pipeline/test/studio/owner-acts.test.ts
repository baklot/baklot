import { describe, expect, test } from "bun:test";
import type { Principal } from "../../../core/src/studio/common.ts";
import { accountBudgetPath, BudgetRepository, productionBudgetPath, stationBudgetPath, type Budget, type BudgetTarget } from "../../src/hosted/budget-state.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { operationClassSettingsPath } from "../../src/hosted/operation-class-settings.ts";
import { emptyActionOperationIndex, hostedActionOperationIndexPath, OperationRepository, type DispatchPermit, type TrustedQuote } from "../../src/hosted/operation-state.ts";
import { ProductionRepository, type Json, type Lease } from "../../src/hosted/production-state.ts";
import type { StudioAccountAuthority, StudioAssertionVerifier } from "../../src/hosted/studio/contract.ts";
import { STUDIO_ADMISSION, STUDIO_STATE_FORMAT } from "../../src/hosted/studio/kind.ts";
import {
  ownerActConsumedPath,
  ownerActId,
  ownerActPath,
  personAccountAuthority,
  prepareOwnerAct,
  recordOwnerAct,
  StudioOwnerActRefused,
} from "../../src/hosted/studio/owner-acts.ts";
import { STUDIO_CHALLENGE_LIFETIME_MS } from "../../src/hosted/studio/review.ts";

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
async function fixture(studio: boolean, maximumMicros = 60): Promise<Fixture> {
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
  await budget.createStationBudget("film", "shot-1", 500);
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
    expect(await refusal(prepareSetLimit(s, [{ target: SHOT_1, limitMicros: 50 }]))).toBe("invalid_payload");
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
