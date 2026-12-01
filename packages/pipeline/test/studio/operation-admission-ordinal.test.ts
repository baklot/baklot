import { describe, expect, test } from "bun:test";
import { fundBudget } from "./funding.ts";
import { createHash } from "node:crypto";
import { BudgetRepository, reservationPath } from "../../src/hosted/budget-state.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import {
  OperationRepository,
  emptyActionOperationIndex,
  hostedActionOperationIndexPath,
  hostedOperationAdmissionPath,
  hostedOperationId,
  hostedOperationPath,
  operationInputDigest,
  type OperationAdmission,
  type OperationAuthority,
  type ProviderOperation,
} from "../../src/hosted/operation-state.ts";
import {
  ProductionRepository,
  hostedAccountKey,
  hostedProductionPath,
  type Json,
  type Lease,
  type Production,
  type StateDatabase,
} from "../../src/hosted/production-state.ts";
import { STUDIO_ADMISSION, STUDIO_STATE_FORMAT } from "../../src/hosted/studio/kind.ts";

/** Phase C1 slice S4: the studio-v1 admission ordinal, and the outbox-v2 operation id it must not change. */
const ACCOUNT = "account";
const STEP = "shot/1/attempt/1";
const STUDIO: Json = { hostedAdmission: STUDIO_ADMISSION, stateFormat: STUDIO_STATE_FORMAT, policyVersion: 1, engine: null };
const BINDING_A = operationInputDigest(["start", "end"]);
const BINDING_B = operationInputDigest(["end", "start"]);
const BINDING_C = operationInputDigest(["middle"]);

/** Ids computed from the unmodified code, before S4 edited `operation-state.ts`. */
const PINNED: readonly (readonly [string, string, string])[] = [
  ["film", "shot/1/attempt/1", "operation-809d78a788e6c36347410ead351adb3197e21552d6bcb6daf43198df383e3388"],
  ["film", "shot", "operation-dc05440e3d65627e7024f6334da6a239fa763b25cc6b9055317716165d9d16c4"],
  ["ж映画", "шаг/1", "operation-83e25b7709ab5d8be585d6d3305421356ea1f785bc6351c015415b658ac67df0"],
  ["a", "b", "operation-0473ef2dc0d324ab659d3580c1134e9d812035905c4781fdd6d529b0c6860e13"],
  ["production-α", "step 🎬", "operation-a01cf0d23b90e569e59d5825829f01597b8bdd4ebac269f7a7dc0e01df493735"],
];

function sha256Json(value: Json[]): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

type PrepareHook = (db: StateDatabase, input: { productionId: string; operationId: string }) => Promise<void>;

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
interface Harness {
  db: MemoryStateDatabase;
  budget: BudgetRepository;
  productions: ProductionRepository;
  operations: OperationRepository;
}

/** Enqueue and claim one action. The returned revision is what a begin on this lease must expect. */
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

/** Open a production with its budget and its first action. */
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

describe("hostedOperationId", () => {
  test("ordinal 0 is the unmodified two-element digest, pinned for several pairs", () => {
    for (const [productionId, logicalStepId, pinned] of PINNED) {
      expect(hostedOperationId(productionId, logicalStepId, 0)).toBe(pinned);
      expect(pinned).toBe(`operation-${sha256Json([productionId, logicalStepId])}`);
    }
  });

  test("ordinal n of at least 1 is a three-element digest distinct from ordinal 0; any other ordinal throws", () => {
    expect(hostedOperationId("film", STEP, 1)).toBe(`operation-${sha256Json(["film", STEP, 1])}`);
    expect(hostedOperationId("film", STEP, 2)).not.toBe(hostedOperationId("film", STEP, 1));
    expect(hostedOperationId("film", STEP, 1)).not.toBe(hostedOperationId("film", STEP, 0));
    for (const ordinal of [-1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1, "1" as unknown as number]) {
      expect(() => hostedOperationId("film", STEP, ordinal)).toThrow("invalid admission ordinal");
    }
  });

  test("the admission path is the base64url input digest under the account", () => {
    const key = Buffer.from(operationInputDigest(["film", STEP])).toString("base64url");
    expect(hostedOperationAdmissionPath(ACCOUNT, "film", STEP)).toBe(`hostedAccounts/${hostedAccountKey(ACCOUNT)}/operationAdmissions/${key}`);
  });
});

describe("outbox-v2 productions (state null) keep the current path", () => {
  test("begin, cancel, begin is held with the same id; settled then a different binding conflicts", async () => {
    const h = await harness();
    const run = await open(h, "film", null, "action-1");
    const first = await h.operations.beginOperation(request("film", run, STEP, BINDING_A));
    expect(first.disposition).toBe("send");
    expect(first.operation.id).toBe(PINNED[0]![2]);
    expect("admissionOrdinal" in first.operation).toBe(false);
    await h.operations.cancelReservedOperation(first.operation.id);
    const again = await h.operations.beginOperation(request("film", run, STEP, BINDING_A));
    expect(again).toMatchObject({ disposition: "held", operation: { id: first.operation.id, state: "not_submitted" } });

    await h.operations.beginOperation(request("film", run, "shot/2", BINDING_A));
    await settle(h, run, hostedOperationId("film", "shot/2", 0), BINDING_A);
    await expect(h.operations.beginOperation(request("film", run, "shot/2", BINDING_B))).rejects.toThrow("binding conflict");
  });

  test("writes no admission record and no admissionOrdinal field", async () => {
    const h = await harness();
    const run = await open(h, "film", null, "action-1");
    const admitted = await h.operations.beginOperation(request("film", run, STEP, BINDING_A));
    expect(await h.db.get(hostedOperationAdmissionPath(ACCOUNT, "film", STEP))).toBeNull();
    expect(await h.db.get(hostedOperationPath(ACCOUNT, admitted.operation.id))).not.toHaveProperty("admissionOrdinal");
  });
});

describe("studio-v1 productions admit a new ordinal after a cancelled or settled admission", () => {
  test("cancelled admission advances to ordinal 1; settled admission advances under another binding; same binding reuses", async () => {
    const h = await harness();
    const run = await open(h, "film", STUDIO, "action-1");
    const id0 = hostedOperationId("film", STEP, 0), id1 = hostedOperationId("film", STEP, 1), id2 = hostedOperationId("film", STEP, 2);
    const admissionPath = hostedOperationAdmissionPath(ACCOUNT, "film", STEP);
    const record = async () => h.db.get<OperationAdmission>(admissionPath);

    const first = await h.operations.beginOperation(request("film", run, STEP, BINDING_A));
    expect(first).toMatchObject({ disposition: "send", operation: { id: id0, admissionOrdinal: 0, state: "reserved" } });
    expect(await record()).toEqual({ format: "operation-admission-v1", productionId: "film", logicalStepId: STEP, ordinal: 0, operationId: id0 });

    await h.operations.cancelReservedOperation(id0);
    const second = await h.operations.beginOperation(request("film", run, STEP, BINDING_A));
    expect(second).toMatchObject({ disposition: "send", operation: { id: id1, admissionOrdinal: 1, state: "reserved" } });
    expect(await h.db.get(reservationPath(ACCOUNT, id1))).not.toBeNull();
    expect(await record()).toEqual({ format: "operation-admission-v1", productionId: "film", logicalStepId: STEP, ordinal: 1, operationId: id1 });
    expect((await h.db.get<ProviderOperation>(hostedOperationPath(ACCOUNT, id0)))?.state).toBe("not_submitted");

    expect(await h.operations.beginOperation(request("film", run, STEP, BINDING_A))).toMatchObject({ disposition: "send", operation: { id: id1 } });
    expect((await h.budget.getProductionBudget("film"))?.reservedMicros).toBe(60);

    await settle(h, run, id1, BINDING_A);
    expect((await h.operations.beginOperation(request("film", run, STEP, BINDING_A))).disposition).toBe("reuse");
    expect(await record()).toEqual({ format: "operation-admission-v1", productionId: "film", logicalStepId: STEP, ordinal: 1, operationId: id1 });

    const third = await h.operations.beginOperation(request("film", run, STEP, BINDING_B));
    expect(third).toMatchObject({ disposition: "send", operation: { id: id2, admissionOrdinal: 2, inputBindingDigest: BINDING_B } });
    expect(await record()).toEqual({ format: "operation-admission-v1", productionId: "film", logicalStepId: STEP, ordinal: 2, operationId: id2 });

    const permit = await h.operations.authorizeDispatch({ ...request("film", run, STEP, BINDING_B), operationId: id2 });
    await expect(h.operations.beginOperation(request("film", run, STEP, BINDING_A))).rejects.toThrow("binding conflict");
    expect(await record()).toEqual({ format: "operation-admission-v1", productionId: "film", logicalStepId: STEP, ordinal: 2, operationId: id2 });

    await h.operations.recordResultAndAccount(permit, "result", "verified");
    const run2 = await enqueueAction(h, "film", run.expectedRevision, STUDIO, "action-2");
    await expect(h.operations.beginOperation(request("film", run2, STEP, BINDING_B))).rejects.toThrow("binding conflict");
    const fourth = await h.operations.beginOperation(request("film", run2, STEP, BINDING_C));
    expect(fourth).toMatchObject({ disposition: "send", operation: { id: hostedOperationId("film", STEP, 3), admissionOrdinal: 3, parentActionId: "action-2" } });
    expect((await h.db.get<ProviderOperation>(hostedOperationPath(ACCOUNT, id0)))?.state).toBe("not_submitted");
  });

  test("a record written between prepare and the transaction throws operation admission moved", async () => {
    let written = false;
    const h = await harness(async (db, input) => {
      if (written) return;
      written = true;
      await db.transaction(async (tx) => {
        tx.create(hostedOperationAdmissionPath(ACCOUNT, "film", STEP), { format: "operation-admission-v1", productionId: "film", logicalStepId: STEP, ordinal: 0, operationId: input.operationId });
      });
    });
    const run = await open(h, "film", STUDIO, "action-1");
    await expect(h.operations.beginOperation(request("film", run, STEP, BINDING_A))).rejects.toThrow("operation admission moved");
    expect(await h.db.get(hostedOperationPath(ACCOUNT, hostedOperationId("film", STEP, 0)))).toBeNull();
  });

  test("a production whose kind changes between prepare and the transaction throws operation admission moved", async () => {
    let flipped = false;
    const h = await harness(async (db, input) => {
      if (flipped) return;
      flipped = true;
      await db.transaction(async (tx) => {
        const path = hostedProductionPath(ACCOUNT, input.productionId);
        const production = await tx.get<Production>(path);
        if (production) tx.set(path, { ...production, state: STUDIO });
      });
    });
    const run = await open(h, "film", null, "action-1");
    await expect(h.operations.beginOperation(request("film", run, STEP, BINDING_A))).rejects.toThrow("operation admission moved");
  });

  test("an admission record whose operation is missing fails closed", async () => {
    const h = await harness();
    const run = await open(h, "film", STUDIO, "action-1");
    await h.db.transaction(async (tx) => {
      tx.create(hostedOperationAdmissionPath(ACCOUNT, "film", STEP), { format: "operation-admission-v1", productionId: "film", logicalStepId: STEP, ordinal: 0, operationId: hostedOperationId("film", STEP, 0) });
    });
    await expect(h.operations.beginOperation(request("film", run, STEP, BINDING_A))).rejects.toThrow("operation admission has no operation");
  });

  test("an admission record that names another operation is rejected", async () => {
    const h = await harness();
    const run = await open(h, "film", STUDIO, "action-1");
    await h.db.transaction(async (tx) => {
      tx.create(hostedOperationAdmissionPath(ACCOUNT, "film", STEP), { format: "operation-admission-v1", productionId: "film", logicalStepId: STEP, ordinal: 1, operationId: hostedOperationId("film", STEP, 0) });
    });
    await expect(h.operations.beginOperation(request("film", run, STEP, BINDING_A))).rejects.toThrow("invalid operation admission");
  });
});
