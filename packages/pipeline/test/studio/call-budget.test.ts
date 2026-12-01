import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { productionBudgetPath, type Budget } from "../../src/hosted/budget-state.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { emptyActionOperationIndex, hostedActionOperationIndexPath, OperationRepository } from "../../src/hosted/operation-state.ts";
import { hostedActionPath, hostedProductionPath, type Action, type Lease, type Production } from "../../src/hosted/production-state.ts";
import { newStudioCallBudget, newStudioEditorialMakeConfirmation, prepareStudioCallBudgetCharge, readStudioCallBudget, STUDIO_CALL_BUDGET_FORMAT, StudioCallBudgetExceeded, studioCallBudgetId, studioCallBudgetPath, studioActionBudgetId, studioDecisionBudgetId, studioOperationBudgetId } from "../../src/hosted/studio/call-budget.ts";
import { studioReviewDecisionPath } from "../../src/hosted/studio/contract.ts";
import { ADDRESS, clock, startedProduction } from "./fixtures/change-harness.ts";
import workFixture from "../../../../contracts/studio/agent-work/valid-queued.json";
import { studioAgentWorkRecordSchema } from "../../../core/src/studio/agent-work.ts";
import { agentExecutorPath, agentWorkPath } from "../../src/hosted/studio/agent-records.ts";
import { STUDIO_GATE_ACTION_FORMAT, STUDIO_GATE_ACTION_KIND } from "../../src/hosted/studio/kind.ts";
import { fundedCallBudget } from "./funding.ts";

const NOW = clock();
const budgetId = studioCallBudgetId("stage_call", "call_one");

/** A started production with room to spend, one running media action drawing on `call_one`'s budget, and a repository that quotes 60_000 micro-USD per operation. */
async function world(ceilingMicros: number | null, spendBudgetId: string | null = budgetId, operationClass: "shot-still" | "agent-authoring" | "temp-score" = "shot-still"): Promise<{ readonly db: MemoryStateDatabase; readonly operations: OperationRepository; readonly lease: Lease; readonly revision: number }> {
  const db = await startedProduction();
  await db.transaction(async (tx) => {
    tx.set(productionBudgetPath(ADDRESS.accountId, ADDRESS.productionId), { limitMicros: 10_000_000, spentMicros: 0, reservedMicros: 0, breached: false } satisfies Budget);
    if (ceilingMicros !== null) { const budget = fundedCallBudget(ADDRESS, budgetId, ceilingMicros); tx.create(budget.path, budget.value); }
  });
  const production = (await db.get<Production>(hostedProductionPath(ADDRESS.accountId, ADDRESS.productionId)))!;
  const actionId = "action-budget";
  const lease: Lease = { actionId, productionId: ADDRESS.productionId, owner: "worker", claimId: "claim", epoch: 1, expiresAtMs: NOW + 100_000 };
  const action: Action = {
    id: actionId, productionId: ADDRESS.productionId, kind: "studio.media", paid: false, payload: { operationClass }, fingerprint: "fixture", status: "running", epoch: 1,
    owner: lease.owner, claimId: lease.claimId, expiresAtMs: lease.expiresAtMs, createdAtMs: NOW, updatedAtMs: NOW, result: null, ...(spendBudgetId === null ? {} : { spendBudgetId }),
  };
  await db.transaction(async (tx) => {
    tx.create(hostedActionPath(ADDRESS.accountId, actionId), action);
    tx.create(hostedActionOperationIndexPath(ADDRESS.accountId, actionId), emptyActionOperationIndex(ADDRESS.productionId, actionId));
  });
  const operations = new OperationRepository(db, ADDRESS.accountId, {
    clock: () => NOW, maxClockSkewMs: 0, authority: {
      quote: async () => ({ provider: operationClass === "temp-score" ? "kie" : "fal", model: operationClass === "temp-score" ? "suno/v6" : "fal-ai/flux/dev", ...(operationClass === "temp-score" ? { endpointId: "kie.music" } : {}), credentialRevision: 1, requestDigest: "request", quoteDigest: "quote", maximumMicros: 60_000, stationId: "sources", operationClass }),
      dispatch: async () => { }, cost: async (_tx, _operation, evidence, kind) => kind === "not_submitted"
        ? { basis: "proven_not_submitted", micros: 0, evidenceDigest: evidence }
        : { basis: "provider_billed", micros: 40_000, evidenceDigest: evidence },
    },
  });
  return { db, operations, lease, revision: production.revision };
}

const begin = (w: Awaited<ReturnType<typeof world>>, step: string) =>
  w.operations.beginOperation({ productionId: ADDRESS.productionId, expectedRevision: w.revision, lease: w.lease, logicalStepId: step, inputBindingDigest: `binding-${step}` });

test("an operation counts its reservation against the price confirmed for the call that started it, and the one that would pass it is refused before anything is reserved", async () => {
  const w = await world(100_000);
  await begin(w, "first");
  expect(await readStudioCallBudget(w.db, ADDRESS, budgetId)).toMatchObject({ format: STUDIO_CALL_BUDGET_FORMAT, budgetId, ceilingMicros: 100_000, committedMicros: 60_000 });
  const reservedBefore = (await w.db.get<Budget>(productionBudgetPath(ADDRESS.accountId, ADDRESS.productionId)))!.reservedMicros;
  await expect(begin(w, "second")).rejects.toBeInstanceOf(StudioCallBudgetExceeded);
  await expect(begin(w, "second")).rejects.toThrow("The price confirmed for this call has no room for this work: up to $0.06 needed, $0.04 left of $0.10. Confirm a new price to continue.");
  // Nothing was reserved, and the total did not move.
  expect((await w.db.get<Budget>(productionBudgetPath(ADDRESS.accountId, ADDRESS.productionId)))!.reservedMicros).toBe(reservedBefore);
  expect((await readStudioCallBudget(w.db, ADDRESS, budgetId))?.committedMicros).toBe(60_000);
});

test("media with an absent, unnamed, or legacy null price is refused; unpriced analysis remains allowed", async () => {
  // Spec C1 and 4.5: legacy null and absent prices authorize no media, unlike analysis.
  const unnamed = await world(100_000, null);
  await expect(begin(unnamed, "first")).rejects.toThrow("This make needs a confirmed price");
  expect((await readStudioCallBudget(unnamed.db, ADDRESS, budgetId))?.committedMicros).toBe(0);
  const unrecorded = await world(null);
  await expect(begin(unrecorded, "first")).rejects.toThrow("This make needs a confirmed price");
  expect(await readStudioCallBudget(unrecorded.db, ADDRESS, budgetId)).toBeNull();
  await unrecorded.db.transaction(async (tx) => tx.set(studioCallBudgetPath(ADDRESS, budgetId), { format: STUDIO_CALL_BUDGET_FORMAT, budgetId, ceilingMicros: null, committedMicros: 0 }));
  await expect(begin(unrecorded, "second")).rejects.toThrow("This make needs a confirmed price");
  expect((await readStudioCallBudget(unrecorded.db, ADDRESS, budgetId))?.committedMicros).toBe(0);
  await unrecorded.db.transaction(async (tx) => { (await prepareStudioCallBudgetCharge(tx, ADDRESS, {}, 60_000, "agent-authoring"))(); });
});

test("every legacy budget without an itemized allowance refuses new media while analysis remains allowed", async () => {
  const w = await world(100_000);
  for (const kind of ["stage_call", "decision", "animatic", "study", "retry"] as const) {
    const id = studioCallBudgetId(kind, "legacy");
    const legacy = newStudioCallBudget(ADDRESS, id, 100_000);
    await w.db.transaction(async (tx) => { tx.set(legacy.path, legacy.value); });
    for (const operationClass of ["scratch-narration", "temp-score", "final-voice", "sound-effect", "shot-still"] as const) {
      await expect(w.db.transaction(async (tx) => { (await prepareStudioCallBudgetCharge(tx, ADDRESS, { spendBudgetId: id }, 100, operationClass))(); })).rejects.toBeInstanceOf(StudioCallBudgetExceeded);
    }
    await w.db.transaction(async (tx) => { (await prepareStudioCallBudgetCharge(tx, ADDRESS, { spendBudgetId: id }, 100, "model-review"))(); });
    expect((await readStudioCallBudget(w.db, ADDRESS, id))?.committedMicros).toBe(100);
  }
});

test("an operation already reserved under a legacy budget still settles", async () => {
  const id = studioCallBudgetId("decision", "legacy-reservation");
  const w = await world(200_000, id, "temp-score");
  const funded = fundedCallBudget(ADDRESS, id, 200_000);
  await w.db.transaction(async (tx) => { tx.set(funded.path, funded.value); });
  const first = await begin(w, "legacy-first");
  const request = { productionId: ADDRESS.productionId, expectedRevision: w.revision, lease: w.lease, operationId: first.operation.id };
  const permit = await w.operations.authorizeDispatch(request);
  await w.operations.recordAcknowledgement(permit, "legacy-job", "ack");
  const legacy = await readStudioCallBudget(w.db, ADDRESS, id);
  if (legacy === null) throw new Error("missing reserved budget");
  const { allowance: _allowance, items: _items, ...old } = legacy;
  await w.db.transaction(async (tx) => { tx.set(funded.path, old); });
  await expect(begin(w, "legacy-second")).rejects.toBeInstanceOf(StudioCallBudgetExceeded);
  expect((await begin(w, "legacy-first")).disposition).toBe("poll");
  await w.operations.authorizePoll({ ...request, transport: { endpointId: "kie.music", url: "https://api.kie.ai/api/v1/jobs/recordInfo?taskId=legacy-job", method: "GET", bodyDigest: createHash("sha256").update("").digest("hex") } });
  await w.operations.recordResultAndAccount(permit, "result", "verified-cost");
  expect((await w.operations.getOperation(first.operation.id))?.state).toBe("settled");
  expect(await w.db.get<Budget>(productionBudgetPath(ADDRESS.accountId, ADDRESS.productionId))).toMatchObject({ reservedMicros: 0, spentMicros: 40_000 });
});

test("a legacy queued cut continuity read cannot reserve without a finite confirmed call budget", async () => {
  const w = await world(null, null);
  const work = studioAgentWorkRecordSchema.parse({
    ...workFixture, productionId: ADDRESS.productionId, stageId: "continuity", role: "continuity", kind: "read",
    subject: { kind: "gate", actionId: "action-budget" }, startedBy: { ...workFixture.startedBy, kind: "stage_call", stageId: "cut", id: "call_one" }
  });
  await w.db.transaction(async (tx) => {
    const action = await tx.get<Action>(hostedActionPath(ADDRESS.accountId, "action-budget"));
    tx.set(agentWorkPath(ADDRESS, work.workId), work);
    tx.set(hostedActionPath(ADDRESS.accountId, "action-budget"), { ...action!, kind: STUDIO_GATE_ACTION_KIND, payload: { format: STUDIO_GATE_ACTION_FORMAT, gate: "cut_lock", unitKind: "cut", authority: "agent" } });
  });
  const reserve = () => w.db.transaction(async (tx) => {
    const charge = await prepareStudioCallBudgetCharge(tx, ADDRESS, { studioWorkId: work.workId }, 60000, "model-review");
    charge();
  });
  await expect(reserve()).rejects.toThrow("waits for a confirmed price");
  await w.db.transaction(async (tx) => { tx.set(studioCallBudgetPath(ADDRESS, budgetId), { format: STUDIO_CALL_BUDGET_FORMAT, budgetId, ceilingMicros: null, committedMicros: 0 }); });
  await expect(reserve()).rejects.toThrow("waits for a confirmed price");
  const confirmed = newStudioCallBudget(ADDRESS, budgetId, 100000);
  await w.db.transaction(async (tx) => { tx.set(confirmed.path, confirmed.value); });
  await reserve();
  expect(await readStudioCallBudget(w.db, ADDRESS, budgetId)).toMatchObject({ ceilingMicros: 100000, committedMicros: 60000 });
});

test("a deferred maker cannot reserve an inherited or own budget without its own price confirmation", async () => {
  const w = await world(100_000, null);
  const work = studioAgentWorkRecordSchema.parse({
    ...workFixture, productionId: ADDRESS.productionId, stageId: "cut", role: "editor", kind: "make",
    state: "running", executor: "studio", lease: { owner: "studio-work", claimId: "claim", epoch: 1, expiresAtMs: NOW + 100_000 },
    budgetId: `editorial_make:${workFixture.workId}`, startedBy: { ...workFixture.startedBy, kind: "stage_call", stageId: "voice", id: "call_one" }
  });
  const own = newStudioCallBudget(ADDRESS, work.budgetId!, 100_000);
  await w.db.transaction(async (tx) => {
    tx.set(agentWorkPath(ADDRESS, work.workId), work);
    tx.set(agentExecutorPath(ADDRESS.accountId), { schemaVersion: 1, revision: 1, executor: "studio", setAt: new Date(NOW).toISOString(), setBy: { kind: "person", accountId: ADDRESS.accountId } });
    tx.create(own.path, own.value);
  });
  for (const action of [{ studioWorkId: work.workId }, { studioWorkId: work.workId, spendBudgetId: budgetId }]) {
    await expect(w.db.transaction(async (tx) => {
      const charge = await prepareStudioCallBudgetCharge(tx, ADDRESS, action, 60_000, "agent-authoring");
      charge();
    })).rejects.toThrow("confirmed price");
  }
  const confirmation = newStudioEditorialMakeConfirmation(ADDRESS, work, { kind: "person", accountId: ADDRESS.accountId }, null, { choice: "studio", revision: 1 }, 100_000, new Date(NOW).toISOString());
  await w.db.transaction(async (tx) => { tx.create(confirmation.path, { ...confirmation.value, person: { kind: "agent", id: "editor" } }); });
  await expect(w.db.transaction(async (tx) => {
    const charge = await prepareStudioCallBudgetCharge(tx, ADDRESS, { studioWorkId: work.workId }, 60_000, "agent-authoring");
    charge();
  })).rejects.toThrow("confirmed price");
  await w.db.transaction(async (tx) => { tx.set(confirmation.path, { ...confirmation.value, executor: "assistant" }); });
  await expect(w.db.transaction(async (tx) => {
    const charge = await prepareStudioCallBudgetCharge(tx, ADDRESS, { studioWorkId: work.workId }, 60_000, "agent-authoring");
    charge();
  })).rejects.toThrow("confirmed price");
  await w.db.transaction(async (tx) => { tx.set(confirmation.path, confirmation.value); });
  await w.db.transaction(async (tx) => {
    tx.set(agentWorkPath(ADDRESS, work.workId), { ...work, executor: "assistant", lease: { ...work.lease!, owner: "assistant:fixture" } });
  });
  await expect(w.db.transaction(async (tx) => {
    const charge = await prepareStudioCallBudgetCharge(tx, ADDRESS, { studioWorkId: work.workId }, 60_000, "agent-authoring");
    charge();
  })).rejects.toThrow("confirmed price");
  await w.db.transaction(async (tx) => { tx.set(agentWorkPath(ADDRESS, work.workId), work); });
  await expect(w.db.transaction(async (tx) => {
    const charge = await prepareStudioCallBudgetCharge(tx, ADDRESS, { studioWorkId: work.workId, spendBudgetId: budgetId }, 60_000, "agent-authoring");
    charge();
  })).rejects.toThrow("confirmed price");
  await w.db.transaction(async (tx) => {
    const charge = await prepareStudioCallBudgetCharge(tx, ADDRESS, { studioWorkId: work.workId }, 60_000, "agent-authoring");
    charge();
  });
  expect((await readStudioCallBudget(w.db, ADDRESS, own.value.budgetId))?.committedMicros).toBe(60_000);
  expect((await readStudioCallBudget(w.db, ADDRESS, budgetId))?.committedMicros).toBe(0);
  await w.db.transaction(async (tx) => {
    tx.set(agentExecutorPath(ADDRESS.accountId), { schemaVersion: 1, revision: 2, executor: "assistant", setAt: new Date(NOW).toISOString(), setBy: { kind: "person", accountId: ADDRESS.accountId } });
  });
  const reserve = () => w.db.transaction(async (tx) => {
    const charge = await prepareStudioCallBudgetCharge(tx, ADDRESS, { studioWorkId: work.workId }, 1, "agent-authoring");
    charge();
  });
  await expect(reserve()).rejects.toThrow("confirmed price");
  await w.db.transaction(async (tx) => {
    tx.set(agentExecutorPath(ADDRESS.accountId), { schemaVersion: 1, revision: 3, executor: "studio", setAt: new Date(NOW).toISOString(), setBy: { kind: "person", accountId: ADDRESS.accountId } });
  });
  await expect(reserve()).rejects.toThrow("confirmed price");
  const fresh = newStudioEditorialMakeConfirmation(ADDRESS, work, { kind: "person", accountId: ADDRESS.accountId }, null, { choice: "studio", revision: 3 }, 40_000, new Date(NOW).toISOString(), 60_000);
  await w.db.transaction(async (tx) => { tx.set(fresh.path, fresh.value); });
  await reserve();
});

test("a budget record that does not validate is refused rather than ignored", async () => {
  const w = await world(100_000);
  await w.db.transaction(async (tx) => { tx.set(studioCallBudgetPath(ADDRESS, budgetId), { format: STUDIO_CALL_BUDGET_FORMAT, budgetId, ceilingMicros: -1, committedMicros: 0 }); });
  await expect(begin(w, "first")).rejects.toThrow("invalid call budget");
});

test("every decision a challenge recorded draws on one budget, named by the challenge", async () => {
  const w = await world(100_000);
  await w.db.transaction(async (tx) => {
    for (const id of ["decision-a", "decision-b"]) tx.create(studioReviewDecisionPath(ADDRESS.accountId, ADDRESS.productionId, id), { id, challengeId: "challenge-1" });
  });
  expect(await studioDecisionBudgetId(w.db, ADDRESS, "decision-a")).toBe("decision:challenge-1");
  expect(await studioDecisionBudgetId(w.db, ADDRESS, "decision-b")).toBe("decision:challenge-1");
  expect(await studioDecisionBudgetId(w.db, ADDRESS, "decision-missing")).toBeNull();
  expect(await studioActionBudgetId(w.db, ADDRESS, { spendBudgetId: "decision:challenge-1" })).toBe("decision:challenge-1");
  expect(await studioActionBudgetId(w.db, ADDRESS, {})).toBeNull();
});

test("a study's review draws on the budget of the action that made the study, through the operation its revision records", async () => {
  const w = await world(100_000);
  const { operation } = await begin(w, "study");
  expect(await studioOperationBudgetId(w.db, ADDRESS, operation.id)).toBe(budgetId);
  // Spec C1: unpriced media is refused, while unpriced analysis has no budget to inherit.
  const unnamed = await world(100_000, null);
  await expect(begin(unnamed, "study")).rejects.toThrow("This make needs a confirmed price");
  const analysis = await world(100_000, null, "agent-authoring");
  const other = await begin(analysis, "analysis");
  expect(await studioOperationBudgetId(analysis.db, ADDRESS, other.operation.id)).toBeNull();
  expect(await studioOperationBudgetId(w.db, ADDRESS, "operation-missing")).toBeNull();
});

for (const stageId of ["cut", "continuity", "sound-edit", "cut-review", "picture", "mix", "titles-captions", "qc"] as const) {
  for (const kind of ["read", "revise", "make"] as const) {
    test(`hosted ${stageId} ${kind} cannot reserve without a finite confirmed call budget`, async () => {
      const w = await world(null, null);
      const work = studioAgentWorkRecordSchema.parse({
        ...workFixture, productionId: ADDRESS.productionId, stageId, role: "editor", kind,
        startedBy: { ...workFixture.startedBy, kind: "stage_call", stageId, id: "call_one" }
      });
      await w.db.transaction(async (tx) => { tx.set(agentWorkPath(ADDRESS, work.workId), work); });
      const reserve = () => w.db.transaction(async (tx) => {
        const charge = await prepareStudioCallBudgetCharge(tx, ADDRESS, { studioWorkId: work.workId }, 60_000, kind === "read" ? "model-review" : "agent-authoring");
        charge();
      });
      await expect(reserve()).rejects.toThrow("confirmed price");
      await w.db.transaction(async (tx) => { tx.set(studioCallBudgetPath(ADDRESS, budgetId), { format: STUDIO_CALL_BUDGET_FORMAT, budgetId, ceilingMicros: null, committedMicros: 0 }); });
      await expect(reserve()).rejects.toThrow("confirmed price");
      const confirmed = newStudioCallBudget(ADDRESS, budgetId, 100_000);
      await w.db.transaction(async (tx) => { tx.set(confirmed.path, confirmed.value); });
      await reserve();
      expect(await readStudioCallBudget(w.db, ADDRESS, budgetId)).toMatchObject({ ceilingMicros: 100_000, committedMicros: 60_000 });
    });
  }
}
