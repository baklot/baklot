import { describe, expect, test } from "bun:test";
import { BudgetRepository } from "../../src/hosted/budget-state.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { emptyActionOperationIndex, hostedActionOperationIndexPath, hostedOperationPath, OperationRepository, operationTransportDigest, type OperationAuthority, type OperationTransport, type ProviderOperation, type TrustedQuote } from "../../src/hosted/operation-state.ts";
import { ProductionRepository, StateConflict } from "../../src/hosted/production-state.ts";

/** S7 review: the optional guard and unconsumed-permit option of `cancelReservedOperation`. No network, no spend. */

const ACCOUNT = "guard-account";
const BIG = 1_000_000;
const TRANSPORT: OperationTransport = { endpointId: "guard.endpoint", url: "https://guard.test.invalid/generate", method: "POST", bodyDigest: "sha256:body" };
const QUOTE: TrustedQuote = {
  provider: "guard",
  model: "model",
  credentialRevision: 1,
  requestDigest: "sha256:request",
  quoteDigest: "sha256:quote",
  maximumMicros: 1_000,
  quoteKind: "bounded",
  transportDigest: operationTransportDigest(TRANSPORT),
};
const AUTHORITY: OperationAuthority = {
  quote: async () => QUOTE,
  dispatch: async () => { },
  cost: async () => {
    throw new StateConflict("settlement is not used here");
  },
};

/** A production with one running action and one reserved operation under it. */
async function reserved() {
  const db = new MemoryStateDatabase();
  const clock = () => 1000;
  const productions = new ProductionRepository(db, ACCOUNT, { maxClockSkewMs: 0, clock });
  await productions.create("film", null);
  const budgets = new BudgetRepository(db, ACCOUNT);
  await budgets.createAccountBudget(BIG);
  await budgets.createProductionBudget("film", BIG);
  await productions.enqueue({ productionId: "film", expectedRevision: 0, nextStatus: "active", nextState: null, action: { id: "action-1", kind: "guard.test", paid: false, payload: {} } });
  await db.transaction(async (tx) => {
    tx.create(hostedActionOperationIndexPath(ACCOUNT, "action-1"), emptyActionOperationIndex("film", "action-1"));
  });
  const lease = await productions.claim("film", "action-1", 1, "worker", "claim-1", 60_000);
  if (lease === null) throw new Error("the claim failed");
  const operations = new OperationRepository(db, ACCOUNT, { maxClockSkewMs: 0, clock, authority: AUTHORITY });
  const begun = await operations.beginOperation({ productionId: "film", expectedRevision: 1, lease, logicalStepId: "step/1", inputBindingDigest: "sha256:binding" });
  return { db, budgets, operations, lease, operationId: begun.operation.id };
}

describe("cancelReservedOperation: the guard and the unconsumed-permit option (S7 review)", () => {
  test("a guard that refuses cancels nothing: the operation stays reserved and the reservation stays held", async () => {
    const r = await reserved();
    await expect(
      r.operations.cancelReservedOperation(r.operationId, {
        guard: async () => {
          throw new StateConflict("refused by the guard");
        },
      }),
    ).rejects.toThrow("refused by the guard");
    expect((await r.db.get<ProviderOperation>(hostedOperationPath(ACCOUNT, r.operationId)))!.state).toBe("reserved");
    expect((await r.budgets.getProductionBudget("film"))!.reservedMicros).toBe(QUOTE.maximumMicros);
  });

  test("a dispatch whose permit was never consumed is cancelled only with the unconsumed option", async () => {
    const r = await reserved();
    await r.operations.authorizeDispatch({ operationId: r.operationId, productionId: "film", expectedRevision: 1, lease: r.lease });
    await expect(r.operations.cancelReservedOperation(r.operationId)).rejects.toThrow("already dispatched");
    await r.operations.cancelReservedOperation(r.operationId, { unconsumedDispatch: true });
    expect((await r.db.get<ProviderOperation>(hostedOperationPath(ACCOUNT, r.operationId)))!.state).toBe("not_submitted");
    expect((await r.budgets.getProductionBudget("film"))!.reservedMicros).toBe(0);
  });

  test("a consumed dispatch is never cancelled, even with the unconsumed option", async () => {
    const r = await reserved();
    const permit = await r.operations.authorizeDispatch({ operationId: r.operationId, productionId: "film", expectedRevision: 1, lease: r.lease });
    await r.operations.consumeDispatch({ permit, productionId: "film", expectedRevision: 1, lease: r.lease, transport: TRANSPORT });
    await expect(r.operations.cancelReservedOperation(r.operationId, { unconsumedDispatch: true })).rejects.toThrow("already dispatched");
    expect((await r.db.get<ProviderOperation>(hostedOperationPath(ACCOUNT, r.operationId)))!.state).toBe("dispatching");
  });
});
