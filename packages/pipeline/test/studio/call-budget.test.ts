import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { productionBudgetPath, type Budget } from "../../src/hosted/budget-state.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { emptyActionOperationIndex, hostedActionOperationIndexPath, hostedOperationAdmissionPath, OperationRepository } from "../../src/hosted/operation-state.ts";
import { hostedOperationPath } from "../../src/hosted/operation-paths.ts";
import { hostedActionPath, hostedProductionPath, ProductionRepository, type Action, type Lease, type Production } from "../../src/hosted/production-state.ts";
import { newStudioCallBudget, newStudioEditorialMakeConfirmation, prepareStudioCallBudgetCharge, readStudioCallBudget, STUDIO_CALL_BUDGET_FORMAT, StudioCallBudgetExceeded, studioCallBudgetId, studioCallBudgetPath, studioActionBudgetId, studioDecisionBudgetId, studioOperationBudgetId } from "../../src/hosted/studio/call-budget.ts";
import { studioReviewDecisionPath } from "../../src/hosted/studio/contract.ts";
import { ADDRESS, clock, startedProduction } from "./fixtures/change-harness.ts";
import workFixture from "../../../../contracts/studio/agent-work/valid-queued.json";
import { studioAgentWorkRecordSchema } from "../../../core/src/studio/agent-work.ts";
import { agentExecutorPath, agentWorkPath } from "../../src/hosted/studio/agent-records.ts";
import { STUDIO_GATE_ACTION_FORMAT, STUDIO_GATE_ACTION_KIND } from "../../src/hosted/studio/kind.ts";
import { fundedCallBudget } from "./funding.ts";
import { studioHostedAgentStepOf, studioShotReadTaskDigest } from "../../src/hosted/studio/call-budget.ts";
import { studioArtifactPointerPath, studioArtifactRevisionPath, studioDigest } from "../../src/hosted/studio/contract.ts";
import { studioAgentWorkId } from "../../src/hosted/studio/agent-work-id.ts";
import { STUDIO_SHOT_ACCEPTANCE_FORMAT, studioShotAcceptancePath, studioShotAcceptanceReadFencePath, studioShotAcceptanceSchema } from "../../src/hosted/studio/shot-acceptance.ts";
import { STUDIO_AGENT_WORK_ACTION_FORMAT, STUDIO_AGENT_WORK_ACTION_KIND, STUDIO_MEDIA_ACTION_FORMAT, STUDIO_MEDIA_ACTION_KIND } from "../../src/hosted/studio/kind.ts";
import { assertStudioGateInstrumentAuthority, assertStudioGateInstrumentDebit, studioShotInstrumentStep } from "../../src/hosted/studio/call-budget.ts";
import { studioShotAcceptanceDigest } from "../../src/hosted/studio/shot-acceptance.ts";
import { studioActJournalPath } from "../../src/hosted/studio/act-journal-store.ts";
import { STUDIO_RESUME_HOLD_FORMAT, studioResumeActPath, studioResumeBalancePath, studioResumeHoldPath } from "../../src/hosted/studio/resume-hold.ts";

const NOW = clock();
const budgetId = studioCallBudgetId("stage_call", "call_one");

/** A started production with room to spend, one running media action drawing on `call_one`'s budget, and a repository that quotes 60_000 micro-USD per operation. */
async function world(ceilingMicros: number | null, spendBudgetId: string | null = budgetId, operationClass: "shot-still" | "agent-authoring" | "temp-score" | "model-review" = "shot-still"): Promise<{ readonly db: MemoryStateDatabase; readonly operations: OperationRepository; readonly lease: Lease; readonly revision: number }> {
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

/** A real operation reservation for the exact revision promoted by a Shot list acceptance. */
async function shotReadWorld() {
  const w = await world(null, null, "model-review");
  const candidateId = `cand_${"a".repeat(32)}`;
  const callId = `call_${studioDigest({ stageId: "shot-plan", candidateId }).slice(7, 39)}`;
  const owner = { kind: "person" as const, accountId: ADDRESS.accountId };
  const ref = { artifactId: "shot-contract/SH01", revision: 1, digest: studioDigest("approved shot") };
  const subject = { kind: "revision" as const, ...ref };
  const inputBindingDigest = studioDigest({ subject, role: "continuity" });
  const workId = studioAgentWorkId(ADDRESS.productionId, "shot-plan", "read", "continuity", inputBindingDigest, 1);
  const at = new Date(NOW).toISOString();
  const work = studioAgentWorkRecordSchema.parse({
    ...workFixture, productionId: ADDRESS.productionId, workId, stageId: "shot-plan", role: "continuity", kind: "read",
    startedBy: { kind: "stage_call", stageId: "shot-plan", id: callId, at, person: owner },
    subject, bases: [ref], from: null, noteIds: [], notesStageId: null, inputBindingDigest, attempt: 1,
    state: "running", executor: "studio", lease: { owner: w.lease.owner, claimId: w.lease.claimId, epoch: 1, expiresAtMs: NOW + 100_000 },
  });
  const slot = { kind: "revision_read" as const, stageId: "shot-plan" as const, operationClass: "model-review" as const,
    subject: ref, role: "continuity" as const, taskDigest: studioShotReadTaskDigest("shot-plan"), attemptLimit: 2, maximumMicros: 120_000 };
  const item = { stageId: "shot-plan" as const, operationClass: "model-review" as const, subject: ref.artifactId,
    quantity: 1, attempts: 2, state: "priced" as const, maximumMicros: 120_000 };
  const accepted = studioShotAcceptanceSchema.parse({
    format: STUDIO_SHOT_ACCEPTANCE_FORMAT, state: "recorded", productionId: ADDRESS.productionId, candidateId, callId, owner,
    authorizedEpoch: null, acceptedAt: at, shotRefs: [ref], studies: [], studiesReady: true,
    offerDigest: studioDigest("offer"), forecastDigest: studioDigest("forecast"), quoteDigest: studioDigest("quote"),
    startsDigest: studioDigest("starts"), ceilingMicros: 120_000, items: [item], slots: [slot],
    executor: { choice: "studio", revision: 1 }, readSlotsComplete: true,
  });
  const confirmed = newStudioCallBudget(ADDRESS, studioCallBudgetId("stage_call", callId), 120_000, [item]);
  const action = await w.db.get<Action>(hostedActionPath(ADDRESS.accountId, w.lease.actionId));
  if (action === null) throw new Error("test action missing");
  await w.db.transaction(async (tx) => {
    tx.set(agentExecutorPath(ADDRESS.accountId), { schemaVersion: 1, revision: 1, executor: "studio", setAt: at, setBy: owner });
    tx.set(studioShotAcceptancePath(ADDRESS, candidateId), accepted);
    tx.set(studioShotAcceptanceReadFencePath(ADDRESS), { format: "studio-shot-acceptance-read-fence-v1", candidateId });
    tx.create(confirmed.path, confirmed.value);
    tx.set(studioArtifactPointerPath(ADDRESS.accountId, ADDRESS.productionId, ref.artifactId),
      { schemaVersion: 1, artifactId: ref.artifactId, type: "shot-contract", revision: ref.revision, digest: ref.digest });
    tx.set(studioArtifactRevisionPath(ADDRESS.accountId, ADDRESS.productionId, ref.artifactId, ref.revision), {
      ...ref, type: "shot-contract", parentRevision: null, baseDigest: null, schemaVersion: 1, createdAt: at,
      author: owner, origin: "agent_proposal", proposalId: candidateId, summary: "Accepted shot",
    });
    tx.set(agentWorkPath(ADDRESS, work.workId), work);
    tx.set(hostedActionPath(ADDRESS.accountId, action.id), { ...action, kind: STUDIO_AGENT_WORK_ACTION_KIND, studioWorkId: work.workId,
      payload: { format: STUDIO_AGENT_WORK_ACTION_FORMAT, workId: work.workId, logicalStepId: studioHostedAgentStepOf(work, 1), operationClass: "model-review", stationId: "shot-plan" } });
  });
  return { ...w, accepted, confirmed, work };
}

/** A current Board study with its real revision-to-operation-to-producing-action budget provenance. */
async function boardReadWorld(origin: "acceptance" | "board-decision", forgedBudget?: string, forgedActionBudget = false) {
  const w = await shotReadWorld();
  const artifactId = "board-study/SH01";
  const workDigest = studioDigest("quoted study work");
  const producerWorkDigest = origin === "acceptance" ? workDigest : studioDigest("replacement study work");
  const ref = { artifactId, revision: 1, digest: studioDigest("study image") };
  const subject = { kind: "revision" as const, ...ref };
  const inputBindingDigest = studioDigest({ subject, role: "art-director" });
  const workId = studioAgentWorkId(ADDRESS.productionId, "storyboard", "read", "art-director", inputBindingDigest, 1);
  const acceptedBudget = w.confirmed.value.budgetId;
  const decisionBudget = studioCallBudgetId("decision", "board-rejection");
  const producerBudget = origin === "acceptance" ? acceptedBudget : decisionBudget;
  const owner = w.accepted.owner;
  const at = w.accepted.acceptedAt;
  const work = studioAgentWorkRecordSchema.parse({
    ...w.work, workId, stageId: "storyboard", role: "art-director", subject, bases: [ref], inputBindingDigest,
    budgetId: forgedBudget ?? producerBudget,
  });
  const slot = { kind: "study_read" as const, stageId: "storyboard" as const, operationClass: "model-review" as const,
    artifactId, workDigest, role: "art-director" as const, taskDigest: studioShotReadTaskDigest("storyboard"), attemptLimit: 2, maximumMicros: 120_000 };
  const item = { stageId: "storyboard" as const, operationClass: "model-review" as const, subject: artifactId,
    quantity: 1, attempts: 2, state: "priced" as const, maximumMicros: 120_000 };
  const accepted = studioShotAcceptanceSchema.parse({ ...w.accepted, studies: [{ artifactId, workDigest }],
    slots: [...w.accepted.slots!, slot], items: [...w.accepted.items, item], ceilingMicros: 240_000 });
  const confirmed = newStudioCallBudget(ADDRESS, acceptedBudget, 240_000, accepted.items);
  const replacementItem = { stageId: "storyboard" as const, operationClass: "board-study" as const, subject: artifactId,
    quantity: 1, attempts: 1, state: "priced" as const, maximumMicros: 60_000 };
  const replacementBudget = newStudioCallBudget(ADDRESS, decisionBudget, 120_000, [replacementItem]);
  const producerId = "board-study-producer";
  const operationId = `operation-${"b".repeat(64)}`;
  const action = (await w.db.get<Action>(hostedActionPath(ADDRESS.accountId, w.lease.actionId)))!;
  await w.db.transaction(async (tx) => {
    tx.set(studioShotAcceptancePath(ADDRESS, accepted.candidateId), accepted);
    tx.set(confirmed.path, confirmed.value);
    tx.set(replacementBudget.path, { ...replacementBudget.value, stageId: "storyboard", decisionKind: "send_back",
      confirmedBy: owner.accountId, confirmedAt: at, boardStudies: [{ artifactId, workDigest: producerWorkDigest }] });
    tx.set(studioArtifactPointerPath(ADDRESS.accountId, ADDRESS.productionId, artifactId),
      { schemaVersion: 1, artifactId, type: "board-study", revision: ref.revision, digest: ref.digest });
    tx.set(studioArtifactRevisionPath(ADDRESS.accountId, ADDRESS.productionId, artifactId, ref.revision), {
      ...ref, type: "board-study", parentRevision: null, baseDigest: null, schemaVersion: 1, createdAt: at,
      author: { kind: "system", component: "studio.render" }, origin: "generation", operationId,
      inputDigest: studioDigest("study input"), generator: { provider: "fal", model: "fal-ai/flux/dev",
        parametersDigest: studioDigest("parameters"), promptDigest: studioDigest("prompt"), catalogRevision: studioDigest("catalog") },
      summary: "Study",
    });
    tx.set(hostedOperationPath(ADDRESS.accountId, operationId),
      { id: operationId, productionId: ADDRESS.productionId, parentActionId: producerId, operationClass: "board-study" });
    tx.set(hostedActionPath(ADDRESS.accountId, producerId), {
      ...action, id: producerId, kind: STUDIO_MEDIA_ACTION_KIND, status: "succeeded", spendBudgetId: producerBudget,
      payload: { format: STUDIO_MEDIA_ACTION_FORMAT, result: { artifactId },
        studyAuthorization: { stageId: "shot-plan", callId: accepted.callId, shotStudy: { candidateId: accepted.candidateId, workDigest },
          request: { budgetId: producerBudget, workDigest: producerWorkDigest } } },
      result: { outcome: "result", artifactId, revision: ref.revision, digest: ref.digest, operationId },
    });
    tx.set(agentWorkPath(ADDRESS, work.workId), work);
    tx.set(hostedActionPath(ADDRESS.accountId, action.id), { ...action, studioWorkId: work.workId,
      ...(forgedActionBudget ? { spendBudgetId: forgedBudget } : {}),
      payload: { format: STUDIO_AGENT_WORK_ACTION_FORMAT, workId: work.workId, logicalStepId: studioHostedAgentStepOf(work, 1), operationClass: "model-review", stationId: "storyboard" } });
  });
  return { ...w, accepted, confirmed, work, decisionBudget, operationId };
}

test("a study made under the Shot list reserves its own confirmed read slot", async () => {
  const w = await boardReadWorld("acceptance");
  await begin(w, studioHostedAgentStepOf(w.work, 1));
  expect(await readStudioCallBudget(w.db, ADDRESS, w.confirmed.value.budgetId)).toMatchObject({
    committedMicros: 60_000, shotSlotCharges: [{ committedMicros: 60_000 }],
  });
});

test("a forged read budget cannot divert a study made under the Shot list", async () => {
  for (const forged of ["unpriced", studioCallBudgetId("decision", "board-rejection")] as const) {
    for (const forgedActionBudget of [false, true]) {
      const w = await boardReadWorld("acceptance", forged, forgedActionBudget);
      let sends = 0;
      const reserveAndSend = async () => {
        const begun = await begin(w, studioHostedAgentStepOf(w.work, 1));
        await w.operations.authorizeDispatch({ productionId: ADDRESS.productionId, expectedRevision: w.revision, lease: w.lease, operationId: begun.operation.id });
        sends += 1;
      };
      await expect(reserveAndSend()).rejects.toThrow("does not authorize this read");
      expect(sends).toBe(0);
      expect(await w.db.get<Budget>(productionBudgetPath(ADDRESS.accountId, ADDRESS.productionId))).toMatchObject({ reservedMicros: 0, spentMicros: 0 });
      expect((await readStudioCallBudget(w.db, ADDRESS, w.confirmed.value.budgetId))?.committedMicros).toBe(0);
      expect((await readStudioCallBudget(w.db, ADDRESS, w.decisionBudget))?.committedMicros).toBe(0);
    }
  }
});

test("a replacement study actually made under a separate Board rejection draws on that decision", async () => {
  const w = await boardReadWorld("board-decision");
  await begin(w, studioHostedAgentStepOf(w.work, 1));
  expect((await readStudioCallBudget(w.db, ADDRESS, w.confirmed.value.budgetId))?.committedMicros).toBe(0);
  expect((await readStudioCallBudget(w.db, ADDRESS, w.decisionBudget))?.committedMicros).toBe(60_000);
});

test("a separate Board budget without matching producer provenance cannot bypass Shot list authority", async () => {
  const w = await boardReadWorld("board-decision");
  await w.db.transaction(async (tx) => {
    const path = hostedOperationPath(ADDRESS.accountId, w.operationId);
    const operation = await tx.get<Record<string, unknown>>(path);
    tx.set(path, { ...operation, parentActionId: "missing-producer" });
  });
  await expect(begin(w, studioHostedAgentStepOf(w.work, 1))).rejects.toThrow("does not authorize this read");
  expect((await w.db.get<Budget>(productionBudgetPath(ADDRESS.accountId, ADDRESS.productionId)))?.reservedMicros).toBe(0);
});

test("accepted revision reads reserve only their immutable slot and two admitted attempts", async () => {
  const w = await shotReadWorld();
  const bad = studioHostedAgentStepOf(w.work, 3);
  await expect(begin(w, bad)).rejects.toThrow("does not authorize this read");
  expect((await w.db.get<Budget>(productionBudgetPath(ADDRESS.accountId, ADDRESS.productionId)))?.reservedMicros).toBe(0);
  const first = await begin(w, studioHostedAgentStepOf(w.work, 1));
  expect(await readStudioCallBudget(w.db, ADDRESS, w.confirmed.value.budgetId)).toMatchObject({
    committedMicros: 60_000, shotSlotCharges: [{ committedMicros: 60_000, admissions: [{ step: studioHostedAgentStepOf(w.work, 1), operationId: first.operation.id }] }],
  });
  const permit = await w.operations.authorizeDispatch({ productionId: ADDRESS.productionId, expectedRevision: w.revision, lease: w.lease, operationId: first.operation.id });
  await w.operations.recordAcknowledgement(permit, "first-job", "ack");
  await w.operations.recordResultAndAccount(permit, "result", "verified-cost");
  const second = await begin(w, studioHostedAgentStepOf(w.work, 2));
  expect(await readStudioCallBudget(w.db, ADDRESS, w.confirmed.value.budgetId)).toMatchObject({
    committedMicros: 120_000, shotSlotCharges: [{ committedMicros: 120_000, admissions: [
      { step: studioHostedAgentStepOf(w.work, 1), operationId: first.operation.id },
      { step: studioHostedAgentStepOf(w.work, 2), operationId: second.operation.id },
    ] }],
  });
  expect(await w.db.get<Budget>(productionBudgetPath(ADDRESS.accountId, ADDRESS.productionId))).toMatchObject({ reservedMicros: 60_000, spentMicros: 40_000 });
});

test("missing, forged, moved and unpriced accepted read authority refuses before reservation", async () => {
  for (const failure of ["missing-slot", "forged-budget", "moved-subject", "missing-budget"] as const) {
    const w = await shotReadWorld();
    await w.db.transaction(async (tx) => {
      if (failure === "missing-slot") tx.set(studioShotAcceptancePath(ADDRESS, w.accepted.candidateId), { ...w.accepted, slots: [] });
      if (failure === "missing-budget") tx.delete(w.confirmed.path);
      if (failure === "forged-budget") {
        const path = hostedActionPath(ADDRESS.accountId, w.lease.actionId);
        const action = await tx.get<Action>(path);
        tx.set(path, { ...action!, spendBudgetId: "stage_call:unrelated" });
      }
      if (failure === "moved-subject") {
        const ref = w.accepted.shotRefs[0]!;
        tx.set(studioArtifactPointerPath(ADDRESS.accountId, ADDRESS.productionId, ref.artifactId),
          { schemaVersion: 1, artifactId: ref.artifactId, type: "shot-contract", revision: 2, digest: studioDigest("moved") });
      }
    });
    await expect(begin(w, studioHostedAgentStepOf(w.work, 1))).rejects.toThrow("Shot list");
    expect((await w.db.get<Budget>(productionBudgetPath(ADDRESS.accountId, ADDRESS.productionId)))?.reservedMicros).toBe(0);
  }
});

test("a proven-unsent read can be readmitted once without increasing the confirmed ceiling", async () => {
  const w = await shotReadWorld();
  const step = studioHostedAgentStepOf(w.work, 1);
  const first = await begin(w, step);
  await w.operations.cancelReservedOperation(first.operation.id);
  const racers = await Promise.allSettled([begin(w, step), begin(w, step)]);
  const admitted = racers.flatMap((result) => result.status === "fulfilled" ? [result.value.operation] : []);
  expect(admitted.length).toBeGreaterThan(0);
  expect(new Set(admitted.map((item) => item.id)).size).toBe(1);
  expect(admitted[0]!.id).not.toBe(first.operation.id);
  const confirmed = await readStudioCallBudget(w.db, ADDRESS, w.confirmed.value.budgetId);
  expect(confirmed).toMatchObject({ ceilingMicros: 120_000, committedMicros: 120_000,
    shotSlotCharges: [{ committedMicros: 120_000, admissions: [
      { step, operationId: first.operation.id }, { step, operationId: admitted[0]!.id },
    ] }] });
  await w.operations.cancelReservedOperation(admitted[0]!.id);
  await expect(begin(w, step)).rejects.toBeInstanceOf(StudioCallBudgetExceeded);
  expect(await w.db.get<Budget>(productionBudgetPath(ADDRESS.accountId, ADDRESS.productionId))).toMatchObject({ reservedMicros: 0, spentMicros: 0 });
  expect((await readStudioCallBudget(w.db, ADDRESS, w.confirmed.value.budgetId))?.committedMicros).toBe(120_000);
});

test("an unknown or acknowledged read cannot authorize another model attempt", async () => {
  for (const status of ["unknown", "acknowledged"] as const) {
    const w = await shotReadWorld();
    const first = await begin(w, studioHostedAgentStepOf(w.work, 1));
    const permit = await w.operations.authorizeDispatch({ productionId: ADDRESS.productionId, expectedRevision: w.revision, lease: w.lease, operationId: first.operation.id });
    if (status === "unknown") await w.operations.markUnknown(permit);
    else await w.operations.recordAcknowledgement(permit, "submitted-job", "ack");
    const replay = await begin(w, studioHostedAgentStepOf(w.work, 1));
    expect(replay.disposition).toBe(status === "unknown" ? "held" : "poll");
    expect(replay.operation.id).toBe(first.operation.id);
    await expect(begin(w, studioHostedAgentStepOf(w.work, 2))).rejects.toThrow("has not settled");
    expect((await readStudioCallBudget(w.db, ADDRESS, w.confirmed.value.budgetId))?.committedMicros).toBe(60_000);
    expect((await w.db.get<Budget>(productionBudgetPath(ADDRESS.accountId, ADDRESS.productionId)))?.reservedMicros).toBe(60_000);
  }
});

test("obsolete Shot list provenance refuses reads and pre-call gates even after its active fence moves", async () => {
  for (const fence of ["obsolete", "missing", "newer"] as const) {
    for (const subjectKind of ["revision", "gate"] as const) {
      const w = await shotReadWorld();
      const ref = w.accepted.shotRefs[0]!;
      const binding = { input: "gate-input" };
      const subject = subjectKind === "gate" ? { kind: "gate" as const, actionId: w.lease.actionId } : { kind: "revision" as const, ...ref };
      const stageId = subjectKind === "gate" ? "script-review" as const : "shot-plan" as const;
      const role = subjectKind === "gate" ? "story-editor" as const : "continuity" as const;
      const inputBindingDigest = subjectKind === "gate" ? studioDigest({ actionId: w.lease.actionId, binding }) : studioDigest({ subject, role });
      const workId = studioAgentWorkId(ADDRESS.productionId, stageId, "read", role, inputBindingDigest, 1);
      const work = studioAgentWorkRecordSchema.parse({ ...w.work, workId, stageId, role, subject, inputBindingDigest, budgetId: "unpriced",
        startedBy: { kind: "version", stageId: "shot-plan", id: `${ref.artifactId}/${ref.revision}`, at: w.accepted.acceptedAt, person: w.accepted.owner } });
      await w.db.transaction(async (tx) => {
        const path = hostedActionPath(ADDRESS.accountId, w.lease.actionId);
        const action = await tx.get<Action>(path);
        if (action === null) throw new Error("test action missing");
        tx.set(studioShotAcceptancePath(ADDRESS, w.accepted.candidateId), { ...w.accepted, state: "obsolete" });
        if (fence === "missing") tx.delete(studioShotAcceptanceReadFencePath(ADDRESS));
        if (fence === "newer") {
          const candidateId = `cand_${"b".repeat(32)}`;
          const callId = `call_${studioDigest({ stageId: "shot-plan", candidateId }).slice(7, 39)}`;
          const newer = studioShotAcceptanceSchema.parse({ ...w.accepted, candidateId, callId, state: "pending",
            shotRefs: [], studies: [], items: [], slots: [], ceilingMicros: 0 });
          tx.set(studioShotAcceptancePath(ADDRESS, candidateId), newer);
          tx.set(studioShotAcceptanceReadFencePath(ADDRESS), { format: "studio-shot-acceptance-read-fence-v1", candidateId });
        }
        tx.set(agentWorkPath(ADDRESS, work.workId), work);
        tx.set(path, { ...action, studioWorkId: work.workId,
          kind: subjectKind === "gate" ? STUDIO_GATE_ACTION_KIND : STUDIO_AGENT_WORK_ACTION_KIND,
          payload: subjectKind === "gate"
            ? { format: STUDIO_GATE_ACTION_FORMAT, authority: "agent", gate: "plan", unitId: "intent", binding }
            : { format: STUDIO_AGENT_WORK_ACTION_FORMAT, workId: work.workId, logicalStepId: studioHostedAgentStepOf(work, 1), operationClass: "model-review", stationId: stageId } });
      });
      let sends = 0;
      const reserveAndSend = async () => {
        const started = await begin(w, studioHostedAgentStepOf(work, 1));
        await w.operations.authorizeDispatch({ productionId: ADDRESS.productionId, expectedRevision: w.revision, lease: w.lease, operationId: started.operation.id });
        sends += 1;
      };
      await expect(reserveAndSend()).rejects.toThrow("does not authorize this read");
      expect(sends).toBe(0);
      expect(await w.db.get<Budget>(productionBudgetPath(ADDRESS.accountId, ADDRESS.productionId))).toMatchObject({ reservedMicros: 0, spentMicros: 0 });
      expect((await readStudioCallBudget(w.db, ADDRESS, w.confirmed.value.budgetId))?.committedMicros).toBe(0);
    }
  }
});

test("an unrelated human revision keeps its legacy standing-limit read after an earlier acceptance became obsolete", async () => {
  const w = await shotReadWorld();
  const prior = w.accepted.shotRefs[0]!;
  const ref = { artifactId: prior.artifactId, revision: prior.revision + 1, digest: studioDigest("independent human revision") };
  const subject = { kind: "revision" as const, ...ref };
  const inputBindingDigest = studioDigest({ subject, role: "continuity" });
  const workId = studioAgentWorkId(ADDRESS.productionId, "shot-plan", "read", "continuity", inputBindingDigest, 1);
  const work = studioAgentWorkRecordSchema.parse({ ...w.work, workId, subject, bases: [ref], inputBindingDigest,
    startedBy: { kind: "version", stageId: "shot-plan", id: `${ref.artifactId}/${ref.revision}`, at: w.accepted.acceptedAt, person: w.accepted.owner } });
  await w.db.transaction(async (tx) => {
    const path = hostedActionPath(ADDRESS.accountId, w.lease.actionId);
    const action = await tx.get<Action>(path);
    if (action === null) throw new Error("test action missing");
    tx.set(studioShotAcceptancePath(ADDRESS, w.accepted.candidateId), { ...w.accepted, state: "obsolete" });
    tx.set(studioArtifactPointerPath(ADDRESS.accountId, ADDRESS.productionId, ref.artifactId),
      { schemaVersion: 1, artifactId: ref.artifactId, type: "shot-contract", revision: ref.revision, digest: ref.digest });
    tx.set(studioArtifactRevisionPath(ADDRESS.accountId, ADDRESS.productionId, ref.artifactId, ref.revision), {
      ...ref, type: "shot-contract", parentRevision: prior.revision, baseDigest: prior.digest, schemaVersion: 1,
      createdAt: w.accepted.acceptedAt, author: w.accepted.owner, origin: "human_edit", summary: "Independent revision",
    });
    tx.set(agentWorkPath(ADDRESS, work.workId), work);
    tx.set(path, { ...action, studioWorkId: work.workId,
      payload: { format: STUDIO_AGENT_WORK_ACTION_FORMAT, workId: work.workId, logicalStepId: studioHostedAgentStepOf(work, 1), operationClass: "model-review", stationId: "shot-plan" } });
  });
  const started = await begin(w, studioHostedAgentStepOf(work, 1));
  await w.operations.authorizeDispatch({ productionId: ADDRESS.productionId, expectedRevision: w.revision, lease: w.lease, operationId: started.operation.id });
  expect((await w.db.get<Budget>(productionBudgetPath(ADDRESS.accountId, ADDRESS.productionId)))?.reservedMicros).toBe(60_000);
  expect((await readStudioCallBudget(w.db, ADDRESS, w.confirmed.value.budgetId))?.committedMicros).toBe(0);
});

test("a gate retry keeps its initial Shot list origin, while an unrelated legacy retry remains allowed", async () => {
  for (const source of ["obsolete-candidate", "human"] as const) {
    const w = await shotReadWorld();
    const prior = w.accepted.shotRefs[0]!;
    const ref = source === "human" ? { ...prior, revision: 2, digest: studioDigest("independent human revision") } : prior;
    const subject = { kind: "gate" as const, actionId: w.lease.actionId };
    const binding = { input: "gate-input" };
    const inputBindingDigest = studioDigest({ actionId: w.lease.actionId, binding });
    const initial = studioAgentWorkRecordSchema.parse({ ...w.work, workId: studioAgentWorkId(ADDRESS.productionId, "script-review", "read", "story-editor", inputBindingDigest, 1), stageId: "script-review", role: "story-editor",
      subject, inputBindingDigest, state: "superseded", executor: null, lease: null,
      startedBy: { kind: "version", stageId: "shot-plan", id: `${ref.artifactId}/${ref.revision}`, at: w.accepted.acceptedAt, person: w.accepted.owner } });
    const retry = studioAgentWorkRecordSchema.parse({ ...initial, workId: studioAgentWorkId(ADDRESS.productionId, "script-review", "read", "story-editor", inputBindingDigest, 2), attempt: 2, state: "running", executor: "studio", lease: w.work.lease,
      startedBy: { kind: "make_again", stageId: "script-review", id: "again_test", at: w.accepted.acceptedAt, person: w.accepted.owner } });
    await w.db.transaction(async (tx) => {
      const path = hostedActionPath(ADDRESS.accountId, w.lease.actionId);
      const action = await tx.get<Action>(path);
      if (action === null) throw new Error("test action missing");
      tx.set(studioShotAcceptancePath(ADDRESS, w.accepted.candidateId), { ...w.accepted, state: "obsolete" });
      tx.delete(studioShotAcceptanceReadFencePath(ADDRESS));
      if (source === "human") {
        tx.set(studioArtifactRevisionPath(ADDRESS.accountId, ADDRESS.productionId, ref.artifactId, ref.revision), {
          ...ref, type: "shot-contract", parentRevision: prior.revision, baseDigest: prior.digest, schemaVersion: 1,
          createdAt: w.accepted.acceptedAt, author: w.accepted.owner, origin: "human_edit", summary: "Independent revision",
        });
      }
      tx.set(agentWorkPath(ADDRESS, initial.workId), initial);
      tx.set(agentWorkPath(ADDRESS, retry.workId), retry);
      tx.set(path, { ...action, kind: STUDIO_GATE_ACTION_KIND, studioWorkId: retry.workId,
        payload: { format: STUDIO_GATE_ACTION_FORMAT, authority: "agent", gate: "plan", unitId: "intent", binding } });
    });
    let sends = 0;
    const reserveAndSend = async () => {
      const started = await begin(w, studioHostedAgentStepOf(retry, 1));
      await w.operations.authorizeDispatch({ productionId: ADDRESS.productionId, expectedRevision: w.revision, lease: w.lease, operationId: started.operation.id });
      sends += 1;
    };
    if (source === "obsolete-candidate") {
      await expect(reserveAndSend()).rejects.toThrow("does not authorize this read");
      expect(sends).toBe(0);
      expect((await w.db.get<Budget>(productionBudgetPath(ADDRESS.accountId, ADDRESS.productionId)))?.reservedMicros).toBe(0);
    } else {
      await reserveAndSend();
      expect(sends).toBe(1);
      expect((await w.db.get<Budget>(productionBudgetPath(ADDRESS.accountId, ADDRESS.productionId)))?.reservedMicros).toBe(60_000);
    }
  }
});

test("a version-origin read of a recorded Shot list uses its accepted slot", async () => {
  const w = await shotReadWorld();
  const ref = w.accepted.shotRefs[0]!;
  const work = studioAgentWorkRecordSchema.parse({ ...w.work,
    startedBy: { kind: "version", stageId: "shot-plan", id: `${ref.artifactId}/${ref.revision}`, at: w.accepted.acceptedAt, person: w.accepted.owner } });
  await w.db.transaction(async (tx) => tx.set(agentWorkPath(ADDRESS, work.workId), work));
  await begin(w, studioHostedAgentStepOf(work, 1));
  expect(await readStudioCallBudget(w.db, ADDRESS, w.confirmed.value.budgetId)).toMatchObject({
    committedMicros: 60_000, shotSlotCharges: [{ committedMicros: 60_000 }],
  });
});

test("an obsolete study is refused from its producer provenance after the active acceptance disappears", async () => {
  const w = await boardReadWorld("acceptance", "unpriced", true);
  const work = studioAgentWorkRecordSchema.parse({ ...w.work,
    startedBy: { kind: "commission", stageId: "brief", id: ADDRESS.productionId, at: w.accepted.acceptedAt, person: w.accepted.owner } });
  await w.db.transaction(async (tx) => {
    tx.set(studioShotAcceptancePath(ADDRESS, w.accepted.candidateId), { ...w.accepted, state: "obsolete" });
    tx.delete(studioShotAcceptanceReadFencePath(ADDRESS));
    tx.set(agentWorkPath(ADDRESS, work.workId), work);
  });
  let sends = 0;
  const reserveAndSend = async () => {
    const started = await begin(w, studioHostedAgentStepOf(work, 1));
    await w.operations.authorizeDispatch({ productionId: ADDRESS.productionId, expectedRevision: w.revision, lease: w.lease, operationId: started.operation.id });
    sends += 1;
  };
  await expect(reserveAndSend()).rejects.toThrow("does not authorize this read");
  expect(sends).toBe(0);
  expect((await w.db.get<Budget>(productionBudgetPath(ADDRESS.accountId, ADDRESS.productionId)))?.reservedMicros).toBe(0);
});

test("accepted judged slots bind the original version and permit only two proven-unsent admissions", async () => {
  const w = await shotReadWorld();
  const binding = { subject: "one" };
  const evidence = { stationId: "shot-plan", instrument: "judge", medium: "image" as const, operation: "inspect",
    checks: ["composition", "continuity"] as [string, ...string[]], armingDigest: studioDigest("arming"), identityDigest: studioDigest("subject-1"), requestDigest: studioDigest("request") };
  const slot = { kind: "gate_instrument" as const, stageId: "shot-plan" as const, operationClass: "gate-instrument" as const,
    unitId: "intent", unitKind: "intent" as const, gate: "plan" as const, instrument: evidence.instrument, medium: evidence.medium,
    operation: evidence.operation, checks: evidence.checks, bindingDigest: studioDigest(binding), armingDigest: evidence.armingDigest,
    identityDigest: evidence.identityDigest, requestDigest: evidence.requestDigest, preCall: true as const,
    attemptLimit: 2 as const, maxAdmissionMicros: 60_000, maximumMicros: 120_000 };
  const item = { stageId: "shot-plan" as const, operationClass: "gate-instrument" as const, subject: "subject-1", quantity: 1, attempts: 2, state: "priced" as const, maximumMicros: 120_000 };
  const earlier = { artifactId: "shot-contract/SH00", revision: 1, digest: studioDigest("unchanged earlier shot") };
  const accepted = studioShotAcceptanceSchema.parse({ ...w.accepted, state: "pending", shotRefs: [earlier, ...w.accepted.shotRefs], slots: [slot], items: [item] });
  const act = { kind: "version" as const, stageId: "shot-plan", artifactId: accepted.shotRefs[1]!.artifactId, revision: accepted.shotRefs[1]!.revision };
  const key = studioDigest(act), tokenId = "8c955201-97fa-4d95-94e7-b41fa10c7479";
  const origin = { candidateId: accepted.candidateId, callId: accepted.callId, acceptanceDigest: studioShotAcceptanceDigest(accepted), journal: { key, tokenId } };
  const action = (await w.db.get<Action>(hostedActionPath(ADDRESS.accountId, w.lease.actionId)))!;
  const { studioWorkId: _agentWorkId, ...gateAction } = action;
  const payload = { format: STUDIO_GATE_ACTION_FORMAT, unitId: "intent", unitKind: "intent", gate: "plan", authority: "instrument", cost: "judged", binding, planRevision: 1, planDigest: studioDigest("plan"), shotAcceptance: origin };
  const confirmed = newStudioCallBudget(ADDRESS, studioCallBudgetId("stage_call", accepted.callId), 120_000, [item]);
  await w.db.transaction(async (tx) => {
    tx.set(studioShotAcceptancePath(ADDRESS, accepted.candidateId), accepted);
    tx.set(studioActJournalPath(ADDRESS), { format: "studio-act-journal-v1", entries: { [key]: { key, tokenId, act, dueAtMs: NOW, failures: 0, authorizedEpoch: null } } });
    tx.set(studioArtifactPointerPath(ADDRESS.accountId, ADDRESS.productionId, "production-plan"), { revision: 1, digest: payload.planDigest });
    tx.set(confirmed.path, confirmed.value);
    tx.set(hostedActionPath(ADDRESS.accountId, action.id), { ...gateAction, kind: STUDIO_GATE_ACTION_KIND, spendBudgetId: confirmed.value.budgetId, payload });
  });
  const match = await assertStudioGateInstrumentAuthority(w.db, ADDRESS, action.id, w.lease, evidence);
  expect(match?.slot).toEqual(slot);
  for (const wrong of [
    { ...evidence, stationId: "storyboard" }, { ...evidence, identityDigest: studioDigest("other revision") },
    { ...evidence, requestDigest: studioDigest("other request") }, { ...evidence, checks: [...evidence.checks].reverse() },
    { ...evidence, armingDigest: studioDigest("other judge") },
  ]) await expect(assertStudioGateInstrumentAuthority(w.db, ADDRESS, action.id, w.lease, wrong)).rejects.toThrow();
  const actionPath = hostedActionPath(ADDRESS.accountId, action.id);
  const saved = (await w.db.get<Action>(actionPath))!;
  for (const changed of [
    { ...payload, binding: { subject: "different" } },
    { ...payload, shotAcceptance: { ...origin, journal: { key, tokenId: "ced4d344-7e8b-40dc-8974-c9fe49eb12e1" } } },
    { ...payload, planDigest: studioDigest("other plan") },
  ]) {
    await w.db.transaction(async (tx) => tx.set(actionPath, { ...saved, payload: changed }));
    await expect(assertStudioGateInstrumentAuthority(w.db, ADDRESS, action.id, w.lease, evidence)).rejects.toThrow();
  }
  await w.db.transaction(async (tx) => tx.set(actionPath, saved));
  const holdId = "77777777-7777-4777-8777-777777777777", at = new Date(NOW).toISOString(), previewDigest = studioDigest("release");
  const release = { format: "studio-resume-act-v2", act: "resume", holdId, previewDigest, at, by: accepted.owner,
    approvedHeadroomMicros: 120_000, instrumentGates: [], journal: [{ key, tokenId }], afterWork: [], rendererWaits: [], agentWork: [], shotAcceptances: [origin] };
  const producer = new ProductionRepository(w.db, ADDRESS.accountId, { clock: () => NOW, maxClockSkewMs: 0 });
  await w.db.transaction(async (tx) => {
    tx.set(studioResumeHoldPath(ADDRESS), { format: STUDIO_RESUME_HOLD_FORMAT, holdId, archivedAt: at, archivedBy: accepted.owner,
      source: { kind: "pause_act", id: "pause" }, state: "released", wake: "done", release: { previewDigest, at, by: accepted.owner } });
    tx.set(studioResumeActPath(ADDRESS, holdId), release);
    tx.set(studioResumeBalancePath(ADDRESS, holdId), { format: "studio-resume-balance-v1", holdId, approvedHeadroomMicros: 120_000, spentMicros: 0, reservedMicros: 0 });
    tx.set(actionPath, { ...saved, status: "pending", owner: null, claimId: null, expiresAtMs: null, authorizedEpoch: null });
  });
  const resumedLease = await producer.claim(ADDRESS.productionId, action.id, w.revision, "resume-worker", "resume-claim", 100_000, holdId);
  if (resumedLease === null) throw new Error("reviewed gate was not claimable");
  expect((await assertStudioGateInstrumentAuthority(w.db, ADDRESS, action.id, resumedLease, evidence))?.slot).toEqual(slot);
  const wrongToken = "ced4d344-7e8b-40dc-8974-c9fe49eb12e1";
  await w.db.transaction(async (tx) => tx.set(studioResumeActPath(ADDRESS, holdId), {
    ...release, journal: [{ key, tokenId: wrongToken }], shotAcceptances: [{ ...origin, journal: { key, tokenId: wrongToken } }],
  }));
  await expect(producer.claim(ADDRESS.productionId, action.id, w.revision, "resume-worker", "resume-claim", 100_000, holdId)).rejects.toThrow("not released");
  await expect(assertStudioGateInstrumentAuthority(w.db, ADDRESS, action.id, resumedLease, evidence)).rejects.toThrow("not released");
  await w.db.transaction(async (tx) => tx.set(studioResumeActPath(ADDRESS, holdId), release));
  const resumedStep = studioShotInstrumentStep(action.id, slot);
  const operations = new OperationRepository(w.db, ADDRESS.accountId, { clock: () => NOW, maxClockSkewMs: 0, authority: {
    quote: async () => ({ provider: "fal", model: "judge", credentialRevision: 1, requestDigest: "same-request", quoteDigest: "quote",
      maximumMicros: 10_000, stationId: "shot-plan", operationClass: "gate-instrument", shotInstrument: evidence }),
    dispatch: async () => {}, cost: async (_tx, _operation, digest) => ({ basis: "proven_not_submitted", micros: 0, evidenceDigest: digest }),
  } });
  const resumed = await operations.beginOperation({ productionId: ADDRESS.productionId, expectedRevision: w.revision, lease: resumedLease, logicalStepId: resumedStep, inputBindingDigest: "same-request" });
  expect(resumed.operation.releaseHoldId).toBe(holdId);
  expect(await w.db.get(studioResumeBalancePath(ADDRESS, holdId))).toMatchObject({ reservedMicros: 10_000, approvedHeadroomMicros: 120_000 });
  const freshActionId = "fresh-reviewed-gate";
  const freshLease = { ...resumedLease, actionId: freshActionId, owner: "fresh-worker", claimId: "fresh-claim" };
  await w.db.transaction(async (tx) => {
    tx.set(confirmed.path, confirmed.value);
    tx.set(studioResumeBalancePath(ADDRESS, holdId), { format: "studio-resume-balance-v1", holdId, approvedHeadroomMicros: 120_000, spentMicros: 0, reservedMicros: 0 });
    tx.set(hostedActionPath(ADDRESS.accountId, freshActionId), { ...saved, id: freshActionId, authorizedEpoch: holdId, workEpoch: holdId,
      owner: freshLease.owner, claimId: freshLease.claimId, epoch: freshLease.epoch, expiresAtMs: freshLease.expiresAtMs });
    tx.set(hostedActionOperationIndexPath(ADDRESS.accountId, freshActionId), emptyActionOperationIndex(ADDRESS.productionId, freshActionId));
  });
  const freshStep = studioShotInstrumentStep(freshActionId, slot);
  const fresh = await operations.beginOperation({ productionId: ADDRESS.productionId, expectedRevision: w.revision, lease: freshLease, logicalStepId: freshStep, inputBindingDigest: "same-request" });
  expect(fresh.operation.releaseHoldId).toBe(holdId);
  expect(await w.db.get(studioResumeBalancePath(ADDRESS, holdId))).toMatchObject({ reservedMicros: 10_000 });
  await w.db.transaction(async (tx) => {
    tx.delete(studioResumeHoldPath(ADDRESS));
    tx.delete(studioResumeActPath(ADDRESS, holdId));
    tx.set(actionPath, saved);
    tx.delete(studioResumeBalancePath(ADDRESS, holdId));
    tx.delete(hostedOperationPath(ADDRESS.accountId, resumed.operation.id));
    tx.delete(hostedOperationAdmissionPath(ADDRESS.accountId, ADDRESS.productionId, resumedStep));
    tx.delete(hostedActionPath(ADDRESS.accountId, freshActionId));
    tx.delete(hostedActionOperationIndexPath(ADDRESS.accountId, freshActionId));
    tx.delete(hostedOperationPath(ADDRESS.accountId, fresh.operation.id));
    tx.delete(hostedOperationAdmissionPath(ADDRESS.accountId, ADDRESS.productionId, freshStep));
    tx.set(hostedActionOperationIndexPath(ADDRESS.accountId, action.id), emptyActionOperationIndex(ADDRESS.productionId, action.id));
    tx.set(confirmed.path, confirmed.value);
  });
  if (match === null) throw new Error("accepted slot missing");
  const step = studioShotInstrumentStep(action.id, slot), operationId = `operation-${"1".repeat(64)}`;
  const persistedAction = (await w.db.get<Action>(hostedActionPath(ADDRESS.accountId, action.id)))!;
  const reserve = (id: string, amount: number) => w.db.transaction(async (tx) =>
    (await prepareStudioCallBudgetCharge(tx, ADDRESS, persistedAction, amount, "gate-instrument", step, id, "same-request", match))());
  await expect(reserve(operationId, 60_001)).rejects.toThrow();
  const results = await Promise.allSettled([reserve(operationId, 50_000), reserve(`operation-${"2".repeat(64)}`, 50_000)]);
  expect(results.map((result) => result.status)).toEqual(["fulfilled", "rejected"]);
  const operation = { id: operationId, parentActionId: action.id, logicalStepId: step, operationClass: "gate-instrument" as const, maximumMicros: 50_000, stationId: "shot-plan" };
  await assertStudioGateInstrumentDebit(w.db, ADDRESS, match, operation);
  await expect(reserve(`operation-${"2".repeat(64)}`, 60_000)).rejects.toThrow("earlier Shot list");
  for (const state of ["unknown", "acknowledged", "settled"]) {
    await w.db.transaction(async (tx) => tx.set(hostedOperationPath(ADDRESS.accountId, operationId), {
      ...operation, productionId: ADDRESS.productionId, inputBindingDigest: "same-request", state, actualMicros: 0, accounting: { basis: "pending" },
    }));
    await expect(reserve(`operation-${"2".repeat(64)}`, 1)).rejects.toThrow("not proven unsent");
  }
  await w.db.transaction(async (tx) => tx.set(hostedOperationPath(ADDRESS.accountId, operationId), {
    ...operation, productionId: ADDRESS.productionId, inputBindingDigest: "same-request", state: "not_submitted", actualMicros: 0, accounting: { basis: "proven_not_submitted" },
  }));
  await expect(reserve(`operation-${"2".repeat(64)}`, 50_001)).rejects.toThrow("not proven unsent");
  await reserve(`operation-${"2".repeat(64)}`, 50_000);
  await expect(reserve(`operation-${"3".repeat(64)}`, 1)).rejects.toThrow();
  expect((await readStudioCallBudget(w.db, ADDRESS, confirmed.value.budgetId))?.committedMicros).toBe(100_000);
});
