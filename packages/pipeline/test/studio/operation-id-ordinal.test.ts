import { describe, expect, test } from "bun:test";
import { fundBudget } from "./funding.ts";
import { BudgetRepository } from "../../src/hosted/budget-state.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import {
  OperationRepository,
  currentHostedOperationId,
  emptyActionOperationIndex,
  expectedHostedOperationId,
  hostedActionOperationIndexPath,
  hostedOperationAdmissionPath,
  hostedOperationId,
  hostedOperationPath,
  nextStudioAdmissionOrdinal,
  operationInputDigest,
  type OperationAdmission,
  type OperationAuthority,
  type ProviderOperation,
} from "../../src/hosted/operation-state.ts";
import { ProductionRepository, type Json, type Lease, type StateDatabase } from "../../src/hosted/production-state.ts";
import { STUDIO_ADMISSION, STUDIO_STATE_FORMAT } from "../../src/hosted/studio/kind.ts";

/** Phase C3 slice R3: every site that recomputes an operation id reads the admission ordinal through these helpers. */
const ACCOUNT = "account";
const STEP = "shot/1/attempt/1";
const STUDIO: Json = { hostedAdmission: STUDIO_ADMISSION, stateFormat: STUDIO_STATE_FORMAT, policyVersion: 1, engine: null };
const BINDING_A = operationInputDigest(["start", "end"]);
const BINDING_B = operationInputDigest(["end", "start"]);

/** Outbox-v2 operation ids (ordinal 0, the two-element form), computed from the unmodified code before R3 edited any site. */
const OUTBOX_PINS: readonly (readonly [string, string, string])[] = [
  ["outbox-prod-1", "shot/SH01/generate", "operation-db98a0014520d144548c85cdd603270f3a15c530ce4533d54aef9b7ecd5d2ccc"],
  ["outbox-prod-1", "gate/intent/plan", "operation-6942cd2eabf5650d5e53d9b2cb8017308db451fba80e93fa896429d6f9d22dee"],
  ["ж映画-1", "шаг/2", "operation-0434392d3b5b5254b03c127c704516265b51d3dcea7d9ff00b11244f62c59633"],
  ["film", "shot/1/attempt/1", "operation-809d78a788e6c36347410ead351adb3197e21552d6bcb6daf43198df383e3388"],
];

type PrepareHook = (db: StateDatabase, input: { productionId: string; operationId: string }) => Promise<void>;

interface Harness {
  db: MemoryStateDatabase;
  budget: BudgetRepository;
  productions: ProductionRepository;
  operations: OperationRepository;
}

async function harness(prepare?: PrepareHook): Promise<Harness> {
  const db = new MemoryStateDatabase();
  const budget = new BudgetRepository(db, ACCOUNT);
  const authority: OperationAuthority = {
    prepare: async (input) => {
      await prepare?.(db, input);
      return null;
    },
    quote: async () => ({ provider: "provider", model: "model", credentialRevision: 1, requestDigest: "request", quoteDigest: "tariff", maximumMicros: 60 }),
    dispatch: async () => { },
    cost: async (_tx, _operation, evidence, kind) => {
      if (evidence !== "verified") throw new Error("untrusted evidence");
      return kind === "not_submitted"
        ? { basis: "proven_not_submitted", micros: 0, evidenceDigest: evidence }
        : { basis: "provider_billed", micros: 40, evidenceDigest: evidence };
    },
  };
  const clock = () => 1000;
  const productions = new ProductionRepository(db, ACCOUNT, { maxClockSkewMs: 0, clock });
  const operations = new OperationRepository(db, ACCOUNT, { maxClockSkewMs: 0, clock, authority });
  return { db, budget, productions, operations };
}

async function enqueueAction(h: Harness, productionId: string, expectedRevision: number, state: Json, actionId: string): Promise<{ lease: Lease; expectedRevision: number }> {
  const spendBudgetId = state === STUDIO ? await fundBudget(h.db, { accountId: ACCOUNT, productionId }) : undefined;
  await h.productions.enqueue({ productionId, expectedRevision, nextStatus: "active", nextState: state, action: { id: actionId, kind: "generate", paid: false, payload: spendBudgetId === undefined ? null : { operationClass: "shot-still" }, ...(spendBudgetId === undefined ? {} : { spendBudgetId }) } });
  await h.db.transaction(async (tx) => {
    const path = hostedActionOperationIndexPath(ACCOUNT, actionId);
    if (!(await tx.get(path))) tx.create(path, emptyActionOperationIndex(productionId, actionId));
  });
  const lease = await h.productions.claim(productionId, actionId, expectedRevision + 1, "worker", `claim-${actionId}`, 1000);
  if (!lease) throw new Error("claim failed");
  return { lease, expectedRevision: expectedRevision + 1 };
}

async function open(h: Harness, productionId: string, state: Json, actionId: string) {
  await h.productions.create(productionId, state);
  await h.budget.createProductionBudget(productionId, 10_000);
  return enqueueAction(h, productionId, 0, state, actionId);
}

function request(productionId: string, run: { lease: Lease; expectedRevision: number }, logicalStepId: string, inputBindingDigest: string) {
  return { productionId, expectedRevision: run.expectedRevision, lease: run.lease, logicalStepId, inputBindingDigest };
}

async function settle(h: Harness, run: { lease: Lease; expectedRevision: number }, id: string, binding: string): Promise<void> {
  const permit = await h.operations.authorizeDispatch({ ...request("film", run, STEP, binding), operationId: id });
  await h.operations.recordResultAndAccount(permit, "result", "verified");
}

describe("expectedHostedOperationId", () => {
  test("an operation with no admission ordinal names the outbox-v2 id, pinned from the unmodified code", () => {
    for (const [productionId, logicalStepId, pinned] of OUTBOX_PINS) {
      expect(expectedHostedOperationId({ productionId, logicalStepId })).toBe(pinned);
      expect(expectedHostedOperationId({ productionId, logicalStepId, admissionOrdinal: 0 })).toBe(pinned);
      expect(hostedOperationId(productionId, logicalStepId, 0)).toBe(pinned);
    }
  });

  test("admission ordinal 2 names the three-element id, distinct from ordinals 0 and 1", () => {
    const id = expectedHostedOperationId({ productionId: "film", logicalStepId: STEP, admissionOrdinal: 2 });
    expect(id).toBe(`operation-${operationInputDigest(["film", STEP, 2])}`);
    expect(id).not.toBe(expectedHostedOperationId({ productionId: "film", logicalStepId: STEP, admissionOrdinal: 1 }));
    expect(id).not.toBe(expectedHostedOperationId({ productionId: "film", logicalStepId: STEP }));
  });

  test("a stored studio operation's expected id is the id it was admitted under", async () => {
    const h = await harness();
    const run = await open(h, "film", STUDIO, "action-1");
    const first = await h.operations.beginOperation(request("film", run, STEP, BINDING_A));
    expect(expectedHostedOperationId(first.operation)).toBe(first.operation.id);
    await h.operations.cancelReservedOperation(first.operation.id);
    const second = await h.operations.beginOperation(request("film", run, STEP, BINDING_A));
    expect(second.operation).toMatchObject({ admissionOrdinal: 1 });
    expect(expectedHostedOperationId(second.operation)).toBe(second.operation.id);
    expect(second.operation.id).toBe(hostedOperationId("film", STEP, 1));
  });
});

describe("currentHostedOperationId", () => {
  test("no admission record names the ordinal-0 id, so an outbox-v2 production is unchanged", async () => {
    const h = await harness();
    for (const [productionId, logicalStepId, pinned] of OUTBOX_PINS) {
      expect(await currentHostedOperationId(h.db, ACCOUNT, productionId, logicalStepId)).toBe(pinned);
    }
  });

  test("an admission record names its operation, which follows each re-admission", async () => {
    const h = await harness();
    const run = await open(h, "film", STUDIO, "action-1");
    const first = await h.operations.beginOperation(request("film", run, STEP, BINDING_A));
    expect(await currentHostedOperationId(h.db, ACCOUNT, "film", STEP)).toBe(first.operation.id);
    await h.operations.cancelReservedOperation(first.operation.id);
    const second = await h.operations.beginOperation(request("film", run, STEP, BINDING_A));
    expect(await currentHostedOperationId(h.db, ACCOUNT, "film", STEP)).toBe(second.operation.id);
    expect(second.operation.id).toBe(hostedOperationId("film", STEP, 1));
  });

  test("an invalid admission record fails closed", async () => {
    const h = await harness();
    await h.db.transaction(async (tx) => {
      tx.create(hostedOperationAdmissionPath(ACCOUNT, "film", STEP), { format: "operation-admission-v1", productionId: "film", logicalStepId: STEP, ordinal: 1, operationId: hostedOperationId("film", STEP, 0) });
    });
    await expect(currentHostedOperationId(h.db, ACCOUNT, "film", STEP)).rejects.toThrow("invalid operation admission");
  });
});

describe("nextStudioAdmissionOrdinal", () => {
  test("is 0 with no record, the same ordinal while the operation is reserved, the next after not_submitted or a settled operation under another binding", async () => {
    const h = await harness();
    const run = await open(h, "film", STUDIO, "action-1");
    const next = (binding: string) => nextStudioAdmissionOrdinal(h.db, ACCOUNT, { productionId: "film", logicalStepId: STEP, inputBindingDigest: binding });

    expect(await next(BINDING_A)).toBe(0);
    const first = await h.operations.beginOperation(request("film", run, STEP, BINDING_A));
    expect(await next(BINDING_A)).toBe(0);
    expect(await next(BINDING_B)).toBe(0);

    await h.operations.cancelReservedOperation(first.operation.id);
    expect(await next(BINDING_A)).toBe(1);

    const second = await h.operations.beginOperation(request("film", run, STEP, BINDING_A));
    expect(second.operation.admissionOrdinal).toBe(1);
    expect(await next(BINDING_A)).toBe(1);
    await settle(h, run, second.operation.id, BINDING_A);
    expect(await next(BINDING_A)).toBe(1);
    expect(await next(BINDING_B)).toBe(2);
  });

  test("predicts the ordinal beginOperation admits after a cancellation", async () => {
    const h = await harness();
    const run = await open(h, "film", STUDIO, "action-1");
    const begun = await h.operations.beginOperation(request("film", run, STEP, BINDING_A));
    expect(begun.operation.admissionOrdinal).toBe(await nextStudioAdmissionOrdinal(h.db, ACCOUNT, { productionId: "film", logicalStepId: STEP, inputBindingDigest: BINDING_A }));
    await h.operations.cancelReservedOperation(begun.operation.id);

    const predicted = await nextStudioAdmissionOrdinal(h.db, ACCOUNT, { productionId: "film", logicalStepId: STEP, inputBindingDigest: BINDING_A });
    const again = await h.operations.beginOperation(request("film", run, STEP, BINDING_A));
    expect(predicted).toBe(1);
    expect(again.operation.admissionOrdinal).toBe(predicted);
  });

  test("an admission record whose operation is missing fails closed", async () => {
    const h = await harness();
    await open(h, "film", STUDIO, "action-1");
    await h.db.transaction(async (tx) => {
      tx.create(hostedOperationAdmissionPath(ACCOUNT, "film", STEP), { format: "operation-admission-v1", productionId: "film", logicalStepId: STEP, ordinal: 0, operationId: hostedOperationId("film", STEP, 0) });
    });
    await expect(nextStudioAdmissionOrdinal(h.db, ACCOUNT, { productionId: "film", logicalStepId: STEP, inputBindingDigest: BINDING_A })).rejects.toThrow("operation admission has no operation");
  });
});

describe("the admission record and the operation agree", () => {
  test("a studio admission record written by beginOperation names the operation it admitted", async () => {
    const h = await harness();
    const run = await open(h, "film", STUDIO, "action-1");
    const begun = await h.operations.beginOperation(request("film", run, STEP, BINDING_A));
    const record = await h.db.get<OperationAdmission>(hostedOperationAdmissionPath(ACCOUNT, "film", STEP));
    expect(record).toEqual({ format: "operation-admission-v1", productionId: "film", logicalStepId: STEP, ordinal: 0, operationId: begun.operation.id });
    expect(await h.db.get<ProviderOperation>(hostedOperationPath(ACCOUNT, begun.operation.id))).toMatchObject({ admissionOrdinal: 0 });
  });

  test("an outbox-v2 production writes no admission record, and its current id is the pinned ordinal-0 id", async () => {
    const h = await harness();
    const run = await open(h, "film", null, "action-1");
    const begun = await h.operations.beginOperation(request("film", run, STEP, BINDING_A));
    expect(await h.db.get(hostedOperationAdmissionPath(ACCOUNT, "film", STEP))).toBeNull();
    expect(await currentHostedOperationId(h.db, ACCOUNT, "film", STEP)).toBe(begun.operation.id);
    expect(begun.operation.id).toBe(OUTBOX_PINS[3]![2]);
  });
});
