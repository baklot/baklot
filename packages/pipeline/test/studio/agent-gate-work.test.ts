import { newStudioCallBudget, readStudioCallBudget, studioActionBudgetId, studioCallBudgetId } from "../../src/hosted/studio/call-budget.ts";
import { describe, expect, test } from "bun:test";
import workFixture from "../../../../contracts/studio/agent-work/valid-queued.json";
import { studioAgentWorkRecordSchema } from "../../../core/src/studio/agent-work.ts";
import type { CreativeStation } from "../../../core/src/studio/common.ts";
import { hostedAccountKey, hostedActionPath, hostedProductionPath, ProductionRepository, type Action, type Production, type StateTransaction } from "../../src/hosted/production-state.ts";
import { readOperationLedger } from "../../src/hosted/operation-ledger.ts";
import { emptyActionOperationIndex, hostedActionOperationIndexPath, OperationRepository, type OperationAuthority } from "../../src/hosted/operation-state.ts";
import { readStudioActJournal } from "../../src/hosted/studio/act-journal-store.ts";
import { loadStudioAgentTasks } from "../../src/hosted/studio/agent-instructions.ts";
import { agentWorkIndexPath, agentWorkOpenPath, agentWorkPath, emptyAgentWorkIndex, emptyAgentWorkOpen, readAgentWork, readAgentWorkIndex, readAgentWorkOpen } from "../../src/hosted/studio/agent-records.ts";
import { AGENT_ASSISTANT_LEASE_MS, advanceAgentGateWork, advanceAgentWork, agentWorkFinishedOrigin, assertAgentWorkFenceInTransaction, claimAgentRunner, claimAgentWork, holdAgentWork, prepareAgentWorkFence, prepareStudioAgentContinuation, prepareStudioAgentGateProvenance, prepareStudioApprovalReads, previewStudioCallAgentWork, queueMakeAgain, releaseAgentRunner, workTaskEnabled, type StudioAgentPreviewDeadline } from "../../src/hosted/studio/agent-work.ts";
import { enumerateStudioCallStarts, studioCallStartsDetailed } from "../../src/hosted/studio/starts.ts";
import { listAgentWorkForExecutor, setAgentExecutor } from "../../src/hosted/studio/agent-executor.ts";
import { studioCommissionPath, type StudioCommissionRecord } from "../../src/hosted/studio/commission-store.ts";
import { INTENT_UNIT, studioDigest } from "../../src/hosted/studio/contract.ts";
import { enqueueStudioGateAction, finishStudioGateAction, loadStudioBindingState, recompileStudioPlan, startStudioIntent } from "../../src/hosted/studio/controller.ts";
import { studioGateBinding } from "../../src/hosted/studio/graph.ts";
import { STUDIO_COMMISSION_FORMAT } from "../../src/hosted/studio/kind.ts";
import { STUDIO_GATE_RELEASE } from "../../src/hosted/studio/release-data.ts";
import { readStudioStageCallView } from "../../src/hosted/studio/stage-view.ts";
import { STUDIO_TITLE_FORMAT, studioTitlePath } from "../../src/hosted/studio/title.ts";
import { STUDIO_RESUME_HOLD_FORMAT, readStudioReviewedRelease, studioResumeActPath, studioResumeHoldPath } from "../../src/hosted/studio/resume-hold.ts";
import { STUDIO_PRODUCTION_INDEX_FORMAT, studioIndexPath } from "../../src/hosted/studio/production-index.ts";
import { recordStageCall } from "../../src/hosted/studio/stage-calls.ts";
import { ADDRESS, CLOCK_MS, OWNER, clock, countingWrites, runtimeOver, startedProduction } from "./fixtures/change-harness.ts";
import type { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { prepareStudioArtifactRevision, prepareStudioArtifactWrite, readStudioArtifact, writePreparedStudioArtifactRevisions } from "../../src/hosted/studio/artifact-store.ts";
import { readStudioLayerArtifact } from "../../src/hosted/studio/scope-store.ts";
import { placeStudioProduction, readStudioPlacement, readStudioProjects, studioProjectsPath } from "../../src/hosted/studio/projects.ts";
import { acceptStudioSharedProposal, proposeStudioSharedChange, readStudioAssetState, readStudioSharedCall } from "../../src/hosted/studio/shared-change.ts";
import { commissionStudioProduction } from "../../src/hosted/studio/production.ts";
import { STUDIO_STARTER, studioStarterPolicy } from "../../src/hosted/studio/starter.ts";
import { validateBrief } from "../../../core/src/studio/documents/brief.ts";
import { validateConstraints } from "../../../core/src/studio/documents/constraints.ts";
import { studioAgentWorkId } from "../../src/hosted/studio/agent-work-id.ts";

const taskFor = (stage: CreativeStation) => stage === "script-review" ? loadStudioAgentTasks()[stage] : null;
const viewOptions = { reads: { release: STUDIO_GATE_RELEASE(), agentGrants: [] }, hasPasskey: true, timeZone: "UTC" };

async function installGateRelease(db: MemoryStateDatabase, epoch: string): Promise<void> {
  const at = new Date(CLOCK_MS).toISOString(), previewDigest = studioDigest("gate follow-on release");
  await db.transaction(async (tx) => {
    tx.set(studioResumeHoldPath(ADDRESS), { format: STUDIO_RESUME_HOLD_FORMAT, holdId: epoch, archivedAt: at, archivedBy: OWNER, source: { kind: "legacy_archive_entry" }, state: "released", release: { previewDigest, at, by: OWNER }, wake: "pending" });
    tx.set(studioResumeActPath(ADDRESS, epoch), { format: "studio-resume-act-v2", act: "resume", holdId: epoch, previewDigest, at, by: OWNER, approvedHeadroomMicros: 0, instrumentGates: [], journal: [], afterWork: [], rendererWaits: [], agentWork: [] });
  });
}

async function pendingGate(setup?: (db: MemoryStateDatabase) => Promise<void>, releaseBeforeGate?: string) {
  const db = await startedProduction();
  const brief = validateBrief((await readStudioArtifact(db, { ...ADDRESS, artifactId: "brief" }))?.content);
  const constraints = validateConstraints((await readStudioArtifact(db, { ...ADDRESS, artifactId: "constraints" }))?.content);
  if (!brief.valid || !constraints.valid) throw new Error("starter commission source is invalid");
  if (brief.value.container === "series") throw new Error("a gate fixture must commission one production");
  const commission: StudioCommissionRecord = {
    format: STUDIO_COMMISSION_FORMAT,
    commission: { schemaVersion: 1, productionId: ADDRESS.productionId, title: brief.value.title, form: brief.value.form, medium: constraints.value.timebase.kind, story: brief.value.story, container: brief.value.container, ask: brief.value.purpose, createdAt: new Date(clock()).toISOString(), createdBy: OWNER },
  };
  await db.transaction(async (tx) => {
    tx.set(studioCommissionPath(ADDRESS), commission);
    tx.set(studioTitlePath(ADDRESS.accountId, ADDRESS.productionId), { format: STUDIO_TITLE_FORMAT, title: commission.commission.title });
  });
  if (setup !== undefined) {
    await setup(db);
    await recompileStudioPlan(db, ADDRESS, { clock });
  }
  await startStudioIntent(db, ADDRESS, { clock });
  const options = { clock, maxClockSkewMs: 1000 };
  const instrument = await enqueueStudioGateAction(db, ADDRESS, { unit: INTENT_UNIT, gate: "plan", authority: "instrument" }, { ...options, release: STUDIO_GATE_RELEASE() });
  const repository = new ProductionRepository(db, ADDRESS.accountId, options);
  const lease = await repository.claim(ADDRESS.productionId, instrument.action.id, instrument.production.revision, "test", "plan-instrument", 60_000);
  if (lease === null) throw new Error("instrument claim failed");
  await finishStudioGateAction(db, ADDRESS, { lease, expectedRevision: instrument.production.revision, outcome: { result: "pass", evidenceId: "plan-instrument", instrumentAvailable: true, detail: "Fixture" } }, options);
  if (releaseBeforeGate !== undefined) await installGateRelease(db, releaseBeforeGate);
  const gate = await enqueueStudioGateAction(db, ADDRESS, { unit: INTENT_UNIT, gate: "plan", authority: "agent" }, { ...options, release: STUDIO_GATE_RELEASE() });
  return { db, gate };
}

async function queuedGate(setup?: (db: MemoryStateDatabase) => Promise<void>) {
  const { db, gate } = await pendingGate(setup);
  const work = studioAgentWorkRecordSchema.parse({
    ...workFixture, productionId: ADDRESS.productionId, stageId: "script-review", role: "story-editor", kind: "read",
    startedBy: { kind: "commission", stageId: "script-review", id: ADDRESS.productionId, at: new Date(clock()).toISOString(), person: OWNER },
    subject: { kind: "gate", actionId: gate.action.id }, bases: [], from: null,
    inputBindingDigest: studioDigest({ actionId: gate.action.id, binding: gate.binding }),
  });
  await db.transaction(async (tx) => {
    tx.set(agentWorkPath(ADDRESS, work.workId), work);
    tx.set(agentWorkIndexPath(ADDRESS), { ...emptyAgentWorkIndex(), open: [{ workId: work.workId, stageId: work.stageId, kind: work.kind, executor: work.executor, state: work.state }] });
    tx.set(agentWorkOpenPath(ADDRESS.accountId), { ...emptyAgentWorkOpen(), items: [{ productionId: ADDRESS.productionId, workId: work.workId }] });
  });
  return { db, gate, work };
}

async function heldGateForRetry(executor: "assistant" | "studio") {
  const { db, gate, work } = await queuedGate();
  const rt = runtimeOver(db, null);
  if (executor === "studio") await setAgentExecutor(rt, ADDRESS, { person: OWNER, executor: "studio", expectedRevision: 0 });
  const runner = executor === "studio" ? await claimAgentRunner(rt, ADDRESS) : undefined;
  if (executor === "studio" && !runner) throw new Error("runner claim unavailable");
  const owner = executor === "studio" ? "studio-work" : "assistant:one";
  const claim = await claimAgentWork(rt, ADDRESS, { workId: work.workId, owner, taskFor, ...(runner ? { runner } : {}) });
  if (!claim?.lease) throw new Error("gate work claim unavailable");
  const repository = new ProductionRepository(db, ADDRESS.accountId, { clock, maxClockSkewMs: 1000 });
  const actionLease = await repository.claim(ADDRESS.productionId, gate.action.id, gate.production.revision, claim.lease.owner, claim.lease.claimId, AGENT_ASSISTANT_LEASE_MS);
  if (!actionLease) throw new Error("gate action claim unavailable");
  await repository.release(ADDRESS.productionId, gate.production.revision, actionLease);
  await holdAgentWork(rt, ADDRESS, { workId: work.workId, lease: claim.lease, reason: "spend_refused", detail: "cap", ...(runner ? { runner } : {}) });
  if (runner) await releaseAgentRunner(rt, ADDRESS, runner);
  return { db, rt, gate, work, lease: claim.lease };
}

async function acceptReferenceCopy(db: MemoryStateDatabase, role: "fact-checker" | "story-editor"): Promise<void> {
  const placement = await readStudioPlacement(db, ADDRESS);
  if (!placement?.seriesId) throw new Error("shared references placement unavailable");
  const layer = { kind: "project" as const, projectId: placement.seriesId };
  const current = await readStudioLayerArtifact(db, ADDRESS.accountId, layer, "references");
  const content = current === null ? {
    schemaVersion: 1, scope: "project",
    entries: [{ id: "reference-one", claim: "A source", classification: "external_fact", location: "A test record", revisionOrDigest: "Revision 1", supportingPassage: "A test passage", sourceAccess: "opened", useLimit: "Fixture" }],
  } : current.content;
  if (content === null) throw new Error("shared references content unavailable");
  const asset = { projectId: placement.seriesId, type: "references" as const, key: "references" };
  const rt = runtimeOver(db, null);
  const proposal = await proposeStudioSharedChange(rt, ADDRESS.accountId, {
    asset, maker: { kind: "agent", role, executor: "hosted", model: null, clientId: null }, summary: "Review the recorded references.",
    writes: [{ layer, artifactId: "references", type: "references", baseRevision: current?.pointer.revision ?? null, content }], request: null,
  });
  const state = await readStudioAssetState(db, ADDRESS.accountId, asset);
  await acceptStudioSharedProposal(rt, ADDRESS.accountId, OWNER, { asset, proposalId: proposal.proposalId, viewDigest: state.viewDigest, acceptDigest: (await readStudioSharedCall(rt, ADDRESS.accountId, asset, state))!.acceptDigest });
}

async function placedGateSource(db: MemoryStateDatabase): Promise<void> {
  await acceptReferenceCopy(db, "fact-checker");
}

async function unplacedGateSource(db: MemoryStateDatabase): Promise<void> {
  const placement = await readStudioPlacement(db, ADDRESS);
  if (!placement?.seriesId) throw new Error("starter placement missing");
  const shared = await readStudioLayerArtifact(db, ADDRESS.accountId, { kind: "project", projectId: placement.seriesId }, "canon");
  const own = await readStudioArtifact(db, { ...ADDRESS, artifactId: "canon" });
  if (!shared?.content || typeof shared.content !== "object" || Array.isArray(shared.content) || !own) throw new Error("starter canon missing");
  const prepared = await prepareStudioArtifactWrite(db, { lineage: { from: "human_input" }, ...ADDRESS, artifactId: "canon", type: "canon", baseRevision: own.pointer.revision, content: { ...shared.content, scope: "production" }, author: OWNER, origin: "human_edit", summary: "Legacy local canon." });
  const projects = await readStudioProjects(db, ADDRESS.accountId);
  await db.transaction(async (tx) => {
    const revision = await prepareStudioArtifactRevision(tx, prepared, new Date(clock()).toISOString());
    writePreparedStudioArtifactRevisions(tx, [revision]);
    tx.set(studioProjectsPath(ADDRESS.accountId), { ...projects, placements: projects.placements.filter((entry) => entry.productionId !== ADDRESS.productionId) });
  });
  expect(await readStudioPlacement(db, ADDRESS)).toBeNull();
}

describe("agent gate work admission", () => {
  test("a new owner act cannot sweep up an older gate or authorize its newly derived read", async () => {
    const epoch = "22222222-2222-4222-8222-222222222222";
    for (const mode of ["retained", "fresh"] as const) {
      const { db, gate } = await pendingGate(undefined, mode === "fresh" ? epoch : undefined);
      if (mode === "retained") await installGateRelease(db, epoch);
      const rt = runtimeOver(db, null);
      const view = await readStudioStageCallView(rt, ADDRESS, OWNER, "brief", viewOptions);
      const call = await recordStageCall(rt, ADDRESS, { person: OWNER, call: "accept", clientViewDigest: view.viewDigest, view, expectedEpoch: epoch });
      await db.transaction(async (tx) => tx.set(studioIndexPath(ADDRESS.accountId), {
        format: STUDIO_PRODUCTION_INDEX_FORMAT, productions: [{ productionId: ADDRESS.productionId, createdAt: new Date(CLOCK_MS).toISOString() }],
      }));
      const before = await db.get<Action>(hostedActionPath(ADDRESS.accountId, gate.action.id));
      const observed = countingWrites(db);
      const result = await advanceAgentGateWork(runtimeOver(observed.db, null), ADDRESS, { kind: "stage_call", stageId: "brief", callId: call.callId }, taskFor, {}, epoch);
      if (mode === "retained") {
        expect(result.workIds).toEqual([]);
        expect(observed.writes()).toBe(0);
        expect(await db.get<Action>(hostedActionPath(ADDRESS.accountId, gate.action.id))).toEqual(before);
      } else {
        expect(result).toMatchObject({ workIds: [], dispatch: false, incomplete: "review" });
        const entries = (await readAgentWorkIndex(db, ADDRESS)).open;
        expect(entries).toHaveLength(1);
        const id = entries[0]!.workId;
        expect(await readAgentWork(db, ADDRESS, id)).toMatchObject({
          kind: "read", subject: { kind: "gate", actionId: gate.action.id }, authorizedEpoch: epoch, releaseHoldId: epoch, state: "queued",
        });
        expect((await readStudioReviewedRelease(db, ADDRESS, epoch))?.agentWork.some((item) => item.workId === id)).toBe(false);
        expect((await readAgentWorkOpen(db, ADDRESS.accountId)).items).toContainEqual({ productionId: ADDRESS.productionId, workId: id });
        expect((await listAgentWorkForExecutor(rt, ADDRESS.accountId, "assistant")).map((item) => item.workId)).not.toContain(id);
        expect(await claimAgentWork(rt, ADDRESS, { workId: id, owner: "assistant:one", taskFor, expectedWorkEpoch: epoch })).toBeNull();
        expect(await db.get<Action>(hostedActionPath(ADDRESS.accountId, gate.action.id))).toEqual(before);
      }
    }
  });

  test("a recorded commission queues one gate read and no generic gate make", async () => {
    const { db, gate } = await pendingGate();
    const rt = runtimeOver(db, null);
    expect((await advanceAgentWork(rt, ADDRESS, { kind: "commission" }, taskFor)).workIds).toEqual([]);
    const created = await advanceAgentGateWork(rt, ADDRESS, { kind: "commission" }, taskFor);
    expect(created.workIds).toHaveLength(1);
    expect(await readAgentWork(db, ADDRESS, created.workIds[0]!)).toMatchObject({
      kind: "read", stageId: "script-review", role: "story-editor", attempt: 1, state: "queued",
      subject: { kind: "gate", actionId: gate.action.id }, inputBindingDigest: studioDigest({ actionId: gate.action.id, binding: gate.binding }),
    });
    expect((await advanceAgentGateWork(rt, ADDRESS, { kind: "commission" }, taskFor)).workIds).toEqual([]);
    expect<readonly string[]>((await readAgentWorkIndex(db, ADDRESS)).open.map((work) => work.workId)).toEqual(created.workIds);
  });

  test("approval read preparation atomically links the gate and refuses changed or forged inputs", async () => {
    const holdId = "22222222-2222-4222-8222-222222222222", at = new Date(CLOCK_MS).toISOString();
    for (const mode of ["valid", "valid-studio", "fingerprint", "forged-id", "claimed", "linked", "handoff"] as const) {
      const { db, gate } = await pendingGate();
      const rt = runtimeOver(db, null);
      if (mode === "valid-studio") await setAgentExecutor(rt, ADDRESS, { person: OWNER, executor: "studio", expectedRevision: 0 });
      const effect = (await prepareStudioAgentContinuation(rt, ADDRESS, null, taskFor)).effects.find((item) => item.actionId === gate.action.id);
      if (!effect?.workId || !effect.inputBindingDigest || !effect.executor || !effect.approval) throw new Error("approval projection missing");
      const read = {
        workId: mode === "forged-id" ? `work_${"f".repeat(64)}` : effect.workId,
        actionId: gate.action.id, fingerprint: mode === "fingerprint" ? "changed" : gate.action.fingerprint,
        inputBindingDigest: effect.inputBindingDigest, executor: effect.executor, ...effect.approval,
      };
      const named = { workId: read.workId, inputBindingDigest: read.inputBindingDigest, executor: read.executor };
      const actionPath = hostedActionPath(ADDRESS.accountId, gate.action.id);
      await db.transaction(async (tx) => {
        const action = await tx.get<Action>(actionPath);
        if (!action) throw new Error("gate missing");
        tx.set(studioResumeHoldPath(ADDRESS), { format: STUDIO_RESUME_HOLD_FORMAT, holdId, archivedAt: at, archivedBy: OWNER, source: { kind: "legacy_archive_entry" }, state: "held" });
        if (mode === "claimed") tx.set(actionPath, { ...action, status: "running", owner: "runner", claimId: "claim", expiresAtMs: CLOCK_MS + 60_000 });
        if (mode === "linked") tx.set(actionPath, { ...action, studioWorkId: `work_${"e".repeat(64)}` });
        if (mode === "handoff") tx.set(actionPath, { ...action, studioWorkHandoff: { invalid: true } });
      });
      const index = await readAgentWorkIndex(db, ADDRESS), open = await readAgentWorkOpen(db, ADDRESS.accountId);
      const actionBefore = await db.get<Action>(actionPath), observed = countingWrites(db);
      const prepare = (tx: StateTransaction) => prepareStudioApprovalReads(tx, ADDRESS, {
        reads: [read], agentWork: [named], holdId, at, by: OWNER, executor: mode === "valid-studio" ? { choice: "studio", revision: 1 } : { choice: "assistant", revision: 0 },
        index, open, records: [], nowMs: CLOCK_MS, maxClockSkewMs: 1_000,
      });
      if (mode !== "valid" && mode !== "valid-studio") {
        await expect(observed.db.transaction(prepare)).rejects.toThrow();
        expect(observed.writes()).toBe(0);
        expect(await db.get<Action>(actionPath)).toEqual(actionBefore);
        expect(await readAgentWork(db, ADDRESS, effect.workId)).toBeNull();
        continue;
      }
      const previewDigest = studioDigest("approved read");
      await observed.db.transaction(async (tx) => {
        const prepared = await prepare(tx);
        expect(prepared.documents).toHaveLength(4);
        tx.set(studioResumeHoldPath(ADDRESS), { format: STUDIO_RESUME_HOLD_FORMAT, holdId, archivedAt: at, archivedBy: OWNER, source: { kind: "legacy_archive_entry" }, state: "released", release: { previewDigest, at, by: OWNER }, wake: "pending" });
        tx.create(studioResumeActPath(ADDRESS, holdId), { format: "studio-resume-act-v2", act: "resume", holdId, previewDigest, at, by: OWNER, approvedHeadroomMicros: 0, instrumentGates: [], journal: [], afterWork: [], rendererWaits: [], agentWork: [named], approvalReads: [read] });
        prepared.write();
      });
      const approved = await readAgentWork(db, ADDRESS, effect.workId);
      expect(approved).toMatchObject({ state: "queued", startedBy: { kind: "approval", id: holdId, at, person: OWNER, stageId: read.stageId }, authorizedEpoch: holdId, releaseHoldId: holdId });
      expect(await db.get<Action>(actionPath)).toEqual({ ...actionBefore!, studioWorkId: effect.workId });
      expect((await readAgentWorkIndex(db, ADDRESS)).open.map((item) => item.workId)).toEqual([effect.workId]);
      expect((await readAgentWorkOpen(db, ADDRESS.accountId)).items).toEqual([{ productionId: ADDRESS.productionId, workId: effect.workId }]);
      const attemptId = "d".repeat(32);
      if (mode === "valid-studio") await db.transaction(async (tx) => {
        const current = await readAgentWorkIndex(tx, ADDRESS);
        tx.set(agentWorkIndexPath(ADDRESS), { ...current, launch: { attemptId, epoch: holdId, executorRevision: 1, sendPermit: { expiresAtMs: CLOCK_MS + 30_000 }, state: "starting", at } });
      });
      const runner = mode === "valid-studio" ? await claimAgentRunner(rt, ADDRESS, { attemptId, epoch: holdId }, taskFor) : undefined;
      if (mode === "valid-studio" && !runner) throw new Error("approved read did not launch");
      const claim = await claimAgentWork(rt, ADDRESS, { workId: effect.workId, owner: mode === "valid-studio" ? "studio-work" : "assistant:approval", ...(runner ? { runner } : {}), taskFor, expectedWorkEpoch: holdId });
      if (!claim?.lease) throw new Error("approved read did not claim");
      const production = await db.get<Production>(hostedProductionPath(ADDRESS.accountId, ADDRESS.productionId));
      if (!production) throw new Error("production missing");
      expect(await new ProductionRepository(db, ADDRESS.accountId, { clock, maxClockSkewMs: 1000 }).claim(ADDRESS.productionId, gate.action.id, production.revision, claim.lease.owner, claim.lease.claimId, AGENT_ASSISTANT_LEASE_MS, holdId)).not.toBeNull();
    }
  });

  test("an unlinked gate preview offers an explicit approval-origin read", async () => {
    const { db, gate } = await pendingGate();
    const observed = countingWrites(db);
    const rt = runtimeOver(observed.db, null);
    const orphan = await prepareStudioAgentContinuation(rt, ADDRESS, null, taskFor);
    expect(orphan.effects.find((effect) => effect.actionId === gate.action.id)).toMatchObject({ state: "ready", executor: "assistant", approval: { stageId: "script-review", role: "story-editor" }, inputBindingDigest: studioDigest({ actionId: gate.action.id, binding: gate.binding }) });
    expect(orphan.gateOrigin).toBe("none");
    expect(await orphan.revalidate(db)).toBe(true);
    expect(observed.writes()).toBe(0);
    const backed = await prepareStudioAgentContinuation(rt, ADDRESS, { kind: "commission" }, taskFor);
    expect(backed.gateOrigin).toBe("valid");
    expect(backed.effects.find((effect) => effect.actionId === gate.action.id)).toMatchObject({ state: "ready", executor: "assistant", operationClass: null });
    expect(orphan.effects.find((effect) => effect.actionId === gate.action.id)?.workId).toBe(backed.effects.find((effect) => effect.actionId === gate.action.id)?.workId);
    const mediaOnly = await prepareStudioAgentContinuation(rt, ADDRESS, { kind: "media_ready", stageId: "script-review", version: 1 }, taskFor);
    expect(mediaOnly.gateOrigin).toBe("none");
    expect(mediaOnly.effects.find((effect) => effect.actionId === gate.action.id)).toMatchObject({ state: "orphan", workId: null });
    expect(observed.writes()).toBe(0);
    expect((await advanceAgentGateWork(rt, ADDRESS, { kind: "commission" }, taskFor)).workIds).toHaveLength(1);
    expect(await orphan.revalidate(db)).toBe(false);
  });

  test("gate preview binds executor revision and leaves held work blocked", async () => {
    const { db, gate, work } = await queuedGate();
    const rt = runtimeOver(db, null);
    const observed = countingWrites(db);
    const before = await prepareStudioAgentContinuation(runtimeOver(observed.db, null), ADDRESS, null, taskFor);
    expect(before.effects.find((effect) => effect.actionId === gate.action.id)).toMatchObject({ state: "ready", executor: "assistant", operationClass: null, workId: work.workId });
    expect(observed.writes()).toBe(0);
    await setAgentExecutor(rt, ADDRESS, { person: OWNER, executor: "studio", expectedRevision: 0 });
    expect(await before.revalidate(db)).toBe(false);
    const hosted = await prepareStudioAgentContinuation(runtimeOver(observed.db, null), ADDRESS, null, taskFor);
    expect(hosted.effects.find((effect) => effect.actionId === gate.action.id)).toMatchObject({ state: "ready", executor: "studio", operationClass: "model-review", stationId: "script-review" });
    await setAgentExecutor(rt, ADDRESS, { person: OWNER, executor: "assistant", expectedRevision: 1 });
    const claim = await claimAgentWork(rt, ADDRESS, { workId: work.workId, owner: "assistant:gate", taskFor });
    if (!claim?.lease) throw new Error("gate work was not claimed");
    await holdAgentWork(rt, ADDRESS, { workId: work.workId, lease: claim.lease, reason: "binding_unavailable", detail: "Waiting for the bound source." });
    const blocked = await prepareStudioAgentContinuation(runtimeOver(observed.db, null), ADDRESS, null, taskFor);
    expect(blocked.effects.find((effect) => effect.actionId === gate.action.id)).toMatchObject({ state: "blocked", operationClass: null, workId: work.workId });
    expect(observed.writes()).toBe(0);
  });

  test("media readiness cannot invent a human origin and resumes no hold on a gate that needs no media", async () => {
    const fresh = await pendingGate();
    const event = { kind: "media_ready", stageId: "script-review", version: 1 } as const;
    expect((await advanceAgentGateWork(runtimeOver(fresh.db, null), ADDRESS, event, taskFor)).workIds).toEqual([]);
    // Only a gate whose sources need media can resume on media readiness, and then only with a confirmed review copy.
    const confirmed = async () => ({ kind: "ready" as const, version: 1, reviewMediaId: `rm_${"a".repeat(40)}`, sourceDigest: `sha256:${"b".repeat(64)}` });
    for (const reason of ["binding_unavailable", "submission_unknown"] as const) {
      const { db, work } = await queuedGate();
      const rt = runtimeOver(db, null);
      const claimed = await claimAgentWork(rt, ADDRESS, { workId: work.workId, owner: "assistant:one", taskFor });
      if (!claimed?.lease) throw new Error("gate work was not claimed");
      await holdAgentWork(rt, ADDRESS, { workId: work.workId, lease: claimed.lease, reason, detail: "Waiting for the bound source." });
      expect((await advanceAgentGateWork(rt, ADDRESS, event, taskFor)).workIds).toEqual([]);
      expect((await advanceAgentGateWork(rt, ADDRESS, event, taskFor, { reviewSource: confirmed })).workIds).toEqual([]);
      expect(await readAgentWork(db, ADDRESS, work.workId)).toMatchObject({ state: "held", hold: { reason }, attempt: 1, startedBy: work.startedBy });
    }
  });

  test("legacy generic gate makes release their open-work capacity", async () => {
    const { db, work } = await queuedGate();
    await db.transaction(async (tx) => {
      tx.set(agentWorkPath(ADDRESS, work.workId), { ...work, kind: "make", subject: null });
      tx.set(agentWorkIndexPath(ADDRESS), { ...emptyAgentWorkIndex(), open: [{ workId: work.workId, stageId: work.stageId, kind: "make", executor: null, state: "queued" }] });
    });
    const result = await advanceAgentGateWork(runtimeOver(db, null), ADDRESS, { kind: "commission" }, taskFor);
    expect((await readAgentWork(db, ADDRESS, work.workId))?.state).toBe("superseded");
    expect(result.workIds).toHaveLength(1);
    expect((await readAgentWorkIndex(db, ADDRESS)).open.map((entry) => entry.kind)).toEqual(["read"]);
    expect<readonly string[]>((await readAgentWorkOpen(db, ADDRESS.accountId)).items.map((entry) => entry.workId)).toEqual(result.workIds);
  });
});

describe("gate maker independence at claim and send", () => {
  test("prospective compile skips only the future plan maker and still checks shared source provenance", async () => {
    const { db } = await queuedGate(placedGateSource);
    const observed = countingWrites(db);
    const rt = runtimeOver(observed.db, null);
    const input = { gate: "plan" as const, unit: INTENT_UNIT, stageId: "script-review" as const, role: "story-editor" as const, compiledPlanWillChange: true };
    const before = await prepareStudioAgentGateProvenance(rt, ADDRESS, input);
    expect(before.state).toBe("eligible");
    expect(await before.revalidate(db)).toBe(true);
    expect(observed.writes()).toBe(0);
    await acceptReferenceCopy(db, "story-editor");
    expect(await before.revalidate(db)).toBe(false);
    const after = await prepareStudioAgentGateProvenance(rt, ADDRESS, input);
    expect(after.state).toBe("self");
    expect(observed.writes()).toBe(0);
  });

  test("a shared maker re-accepting identical content stops a claim and a renewal", async () => {
    for (const running of [false, true]) {
      const { db, gate, work } = await queuedGate(placedGateSource);
      const rt = runtimeOver(db, null);
      if (running) expect((await claimAgentWork(rt, ADDRESS, { workId: work.workId, owner: "assistant:one", taskFor }))?.state).toBe("running");
      await acceptReferenceCopy(db, "story-editor");
      const binding = studioGateBinding(await loadStudioBindingState(db, ADDRESS, STUDIO_GATE_RELEASE()), INTENT_UNIT, "plan", "agent");
      expect(binding.ok && binding.binding).toEqual(gate.binding);
      expect(await claimAgentWork(rt, ADDRESS, { workId: work.workId, owner: "assistant:one", taskFor })).toBeNull();
      expect((await readAgentWork(db, ADDRESS, work.workId))?.state).toBe(running ? "running" : "superseded");
      if (running) await expect(prepareAgentWorkFence(rt, ADDRESS, work.workId)).rejects.toThrow("binding_moved");
    }
  });

  test("the existing send fence catches this production's new placement, not another's", async () => {
    for (const changed of [ADDRESS.productionId, "another-production"]) {
      const { db, work } = await queuedGate(unplacedGateSource);
      const rt = runtimeOver(db, null);
      const claimed = await claimAgentWork(rt, ADDRESS, { workId: work.workId, owner: "assistant:one", taskFor });
      if (!claimed?.lease) throw new Error("gate work was not claimed");
      const fence = await prepareAgentWorkFence(rt, ADDRESS, work.workId);
      await expect(db.transaction((tx) => assertAgentWorkFenceInTransaction(tx, rt, ADDRESS, fence, claimed.lease!))).resolves.toBeUndefined();
      const address = { ...ADDRESS, productionId: changed };
      if (changed !== ADDRESS.productionId) await commissionStudioProduction(db, { ...address, budgetLimitMicros: 0, policy: studioStarterPolicy(changed, OWNER, new Date(clock()).toISOString()) }, { clock });
      await placeStudioProduction(db, address, OWNER, { client: { projectId: "own" }, part: { projectId: STUDIO_STARTER.series.seriesId } }, "episodic", { clock });
      const send = db.transaction((tx) => assertAgentWorkFenceInTransaction(tx, rt, ADDRESS, fence, claimed.lease!));
      if (changed === ADDRESS.productionId) await expect(send).rejects.toThrow("binding_moved");
      else await expect(send).resolves.toBeUndefined();
      expect((await readAgentWork(db, ADDRESS, work.workId))?.state).toBe("running");
    }
  });

  test("the existing send fence catches a new shared revision with identical content", async () => {
    const { db, gate, work } = await queuedGate(placedGateSource);
    const rt = runtimeOver(db, null);
    const claimed = await claimAgentWork(rt, ADDRESS, { workId: work.workId, owner: "assistant:one", taskFor });
    if (!claimed?.lease) throw new Error("gate work was not claimed");
    const fence = await prepareAgentWorkFence(rt, ADDRESS, work.workId);
    await expect(db.transaction((tx) => assertAgentWorkFenceInTransaction(tx, rt, ADDRESS, fence, claimed.lease!))).resolves.toBeUndefined();
    await acceptReferenceCopy(db, "fact-checker");
    const binding = studioGateBinding(await loadStudioBindingState(db, ADDRESS, STUDIO_GATE_RELEASE()), INTENT_UNIT, "plan", "agent");
    expect(binding.ok && binding.binding).toEqual(gate.binding);
    await expect(db.transaction((tx) => assertAgentWorkFenceInTransaction(tx, rt, ADDRESS, fence, claimed.lease!))).rejects.toThrow("binding_moved");
  });
});

describe("agent gate work leases", () => {
  test("the script-review gate make enables a read, never a generic make", async () => {
    const { db, gate, work } = await queuedGate();
    expect(workTaskEnabled(taskFor, work)).toBe(true);
    expect(workTaskEnabled(taskFor, { ...work, kind: "make", subject: null })).toBe(false);
    const rt = runtimeOver(db, null);
    const claim = await claimAgentWork(rt, ADDRESS, { workId: work.workId, owner: "assistant:one", taskFor });
    if (!claim?.lease) throw new Error("gate work was not claimed");
    expect(claim.state).toBe("running");
    const actionLease = await new ProductionRepository(db, ADDRESS.accountId, { clock, maxClockSkewMs: rt.maxClockSkewMs }).claim(
      ADDRESS.productionId, gate.action.id, gate.production.revision, claim.lease.owner, claim.lease.claimId, AGENT_ASSISTANT_LEASE_MS,
    );
    expect(actionLease).toMatchObject({ owner: claim.lease.owner, claimId: claim.lease.claimId });
    expect(await claimAgentWork(rt, ADDRESS, { workId: work.workId, owner: "assistant:two", taskFor })).toBeNull();
    expect((await claimAgentWork(rt, ADDRESS, { workId: work.workId, owner: "assistant:one", taskFor }))?.lease).toEqual(claim.lease);
  });

  test("a work claim can renew before taking its pending action", async () => {
    const { db, work } = await queuedGate();
    let now = CLOCK_MS;
    const rt = runtimeOver(db, null, () => now);
    const first = await claimAgentWork(rt, ADDRESS, { workId: work.workId, owner: "assistant:one", taskFor });
    if (!first?.lease) throw new Error("gate work was not claimed");
    now += 2000;
    const second = await claimAgentWork(rt, ADDRESS, { workId: work.workId, owner: "assistant:one", taskFor });
    expect(second?.lease).toMatchObject({ owner: first.lease.owner, claimId: first.lease.claimId, epoch: first.lease.epoch });
    expect(second!.lease!.expiresAtMs).toBe(first.lease.expiresAtMs + 2000);
  });

  test("a foreign live action claim defers queued work without writes; expiry admits it", async () => {
    const { db, gate, work } = await queuedGate();
    let now = CLOCK_MS;
    await new ProductionRepository(db, ADDRESS.accountId, { clock: () => now, maxClockSkewMs: 1000 }).claim(
      ADDRESS.productionId, gate.action.id, gate.production.revision, "studio-agent", "legacy", 60_000,
    );
    const counted = countingWrites(db);
    const rt = runtimeOver(counted.db, null, () => now);
    expect(await claimAgentWork(rt, ADDRESS, { workId: work.workId, owner: "assistant:one", taskFor })).toBeNull();
    expect(counted.writes()).toBe(0);
    expect((await readAgentWork(db, ADDRESS, work.workId))?.state).toBe("queued");
    now += 61_001;
    expect((await claimAgentWork(rt, ADDRESS, { workId: work.workId, owner: "assistant:one", taskFor }))?.state).toBe("running");
  });

  test("renewal refuses a foreign action holder while preserving the live work claim", async () => {
    const { db, gate, work } = await queuedGate();
    const rt = runtimeOver(db, null);
    const claim = await claimAgentWork(rt, ADDRESS, { workId: work.workId, owner: "assistant:one", taskFor });
    await new ProductionRepository(db, ADDRESS.accountId, { clock, maxClockSkewMs: 1000 }).claim(
      ADDRESS.productionId, gate.action.id, gate.production.revision, "studio-agent", "legacy", 60_000,
    );
    const counted = countingWrites(db);
    expect(await claimAgentWork(runtimeOver(counted.db, null), ADDRESS, { workId: work.workId, owner: "assistant:one", taskFor })).toBeNull();
    expect(counted.writes()).toBe(0);
    expect(await readAgentWork(db, ADDRESS, work.workId)).toEqual(claim);
  });

  test("both expired leases can be reclaimed under a new work epoch", async () => {
    const { db, gate, work } = await queuedGate();
    let now = CLOCK_MS;
    const rt = runtimeOver(db, null, () => now);
    const repository = new ProductionRepository(db, ADDRESS.accountId, { clock: () => now, maxClockSkewMs: 1000 });
    const first = await claimAgentWork(rt, ADDRESS, { workId: work.workId, owner: "assistant:one", taskFor });
    if (!first?.lease) throw new Error("gate work was not claimed");
    const actionLease = await repository.claim(ADDRESS.productionId, gate.action.id, gate.production.revision, first.lease.owner, first.lease.claimId, AGENT_ASSISTANT_LEASE_MS);
    if (!actionLease) throw new Error("gate action was not claimed");
    now += AGENT_ASSISTANT_LEASE_MS + 1001;
    const next = await claimAgentWork(rt, ADDRESS, { workId: work.workId, owner: "assistant:two", taskFor });
    if (!next?.lease) throw new Error("expired gate work was not reclaimed");
    expect(next.lease.epoch).toBe(first.lease.epoch + 1);
    expect(await repository.claim(ADDRESS.productionId, gate.action.id, gate.production.revision, next.lease.owner, next.lease.claimId, AGENT_ASSISTANT_LEASE_MS))
      .toMatchObject({ owner: next.lease.owner, claimId: next.lease.claimId, epoch: actionLease.epoch + 1 });
  });

  test("a combined-authority binding supersedes a queued agent read", async () => {
    const { db, gate, work } = await queuedGate();
    const combined = studioGateBinding(await loadStudioBindingState(db, ADDRESS, STUDIO_GATE_RELEASE()), INTENT_UNIT, "plan");
    if (!combined.ok) throw new Error("combined binding unavailable");
    expect(studioDigest(combined.binding)).not.toBe(studioDigest(gate.binding));
    await db.transaction(async (tx) => {
      tx.set(hostedActionPath(ADDRESS.accountId, gate.action.id), { ...gate.action, payload: { ...(gate.action.payload as object), binding: combined.binding } });
    });
    expect(await claimAgentWork(runtimeOver(db, null), ADDRESS, { workId: work.workId, owner: "assistant:one", taskFor })).toBeNull();
    expect((await readAgentWork(db, ADDRESS, work.workId))?.state).toBe("superseded");
    expect((await readAgentWorkIndex(db, ADDRESS)).open).toEqual([]);
    expect((await readAgentWorkOpen(db, ADDRESS.accountId)).items).toEqual([]);
  });

  test("a terminal gate supersedes new claims but does not rewrite a live claimant", async () => {
    for (const running of [false, true]) {
      const { db, gate, work } = await queuedGate();
      const rt = runtimeOver(db, null);
      if (running) await claimAgentWork(rt, ADDRESS, { workId: work.workId, owner: "assistant:one", taskFor });
      await db.transaction(async (tx) => { tx.set(hostedActionPath(ADDRESS.accountId, gate.action.id), { ...gate.action, status: "succeeded" }); });
      const before = await readAgentWork(db, ADDRESS, work.workId);
      expect(await claimAgentWork(rt, ADDRESS, { workId: work.workId, owner: "assistant:one", taskFor })).toBeNull();
      if (running) expect(await readAgentWork(db, ADDRESS, work.workId)).toEqual(before);
      else expect((await readAgentWork(db, ADDRESS, work.workId))?.state).toBe("superseded");
    }
  });

  test("Make again refuses a live or wrongly bound predecessor without writes", async () => {
    for (const defect of ["work-lease", "action-claim", "action-work"] as const) {
      const f = await heldGateForRetry("assistant");
      const actionPath = hostedActionPath(ADDRESS.accountId, f.gate.action.id);
      await f.db.transaction(async (tx) => {
        const previous = await readAgentWork(tx, ADDRESS, f.work.workId);
        const action = await tx.get<Action>(actionPath);
        if (!previous || !action) throw new Error("gate fixture missing");
        if (defect === "work-lease") tx.set(agentWorkPath(ADDRESS, previous.workId), { ...previous, lease: f.lease });
        if (defect === "action-claim") tx.set(actionPath, { ...action, status: "running", owner: f.lease.owner, claimId: f.lease.claimId, expiresAtMs: f.lease.expiresAtMs });
        if (defect === "action-work") tx.set(actionPath, { ...action, studioWorkId: `work_${"f".repeat(64)}` });
      });
      const view = await readStudioStageCallView(f.rt, ADDRESS, OWNER, "script-review", viewOptions);
      const paths = [agentWorkPath(ADDRESS, f.work.workId), agentWorkIndexPath(ADDRESS), agentWorkOpenPath(ADDRESS.accountId), actionPath];
      const before = JSON.stringify(await Promise.all(paths.map((path) => f.db.get(path))));
      const observed = countingWrites(f.db);
      await expect(queueMakeAgain(runtimeOver(observed.db, null), ADDRESS, { person: OWNER, stageId: "script-review", viewDigest: view.viewDigest, options: viewOptions })).rejects.toThrow("gate retry binding or claim changed");
      expect(observed.writes()).toBe(0);
      expect(JSON.stringify(await Promise.all(paths.map((path) => f.db.get(path))))).toBe(before);
    }
  });

  test("Make again on a non-editorial gate read does not inherit the preceding act's budget", async () => {
    const f = await heldGateForRetry("assistant");
    const budgetId = studioCallBudgetId("stage_call", "call_original");
    const budget = newStudioCallBudget(ADDRESS, budgetId, 2);
    await f.db.transaction(async (tx) => {
      const previous = await readAgentWork(tx, ADDRESS, f.work.workId);
      if (!previous) throw new Error("gate fixture missing");
      tx.set(budget.path, budget.value);
      tx.set(agentWorkPath(ADDRESS, previous.workId), { ...previous, budgetId, startedBy: { ...previous.startedBy, kind: "stage_call", id: "call_original" } });
    });
    expect(await studioActionBudgetId(f.db, ADDRESS, { studioWorkId: f.work.workId })).toBe(budgetId);
    const view = await readStudioStageCallView(f.rt, ADDRESS, OWNER, "script-review", viewOptions);
    const retry = await queueMakeAgain(f.rt, ADDRESS, { person: OWNER, stageId: "script-review", viewDigest: view.viewDigest, options: viewOptions });
    if (!retry.workId) throw new Error("retry missing");
    const next = await readAgentWork(f.db, ADDRESS, retry.workId);
    expect(next?.startedBy.kind).toBe("make_again");
    // Spec C6: a non-editorial Make again is a new owner act under the standing limits.
    expect(next?.budgetId).toBeUndefined();
    expect(await studioActionBudgetId(f.db, ADDRESS, { studioWorkId: retry.workId })).toBeNull();
    expect(await readStudioCallBudget(f.db, ADDRESS, budgetId)).toEqual(budget.value);
  });

  test("gate retry claim refuses a forged handoff or a live predecessor", async () => {
    for (const defect of ["marker-work", "previous-subject", "previous-lease", "changed-origin"] as const) {
      const f = await heldGateForRetry("assistant");
      const view = await readStudioStageCallView(f.rt, ADDRESS, OWNER, "script-review", viewOptions);
      const retry = await queueMakeAgain(f.rt, ADDRESS, { person: OWNER, stageId: "script-review", viewDigest: view.viewDigest, options: viewOptions });
      if (!retry.workId) throw new Error("retry missing");
      const actionPath = hostedActionPath(ADDRESS.accountId, f.gate.action.id);
      await f.db.transaction(async (tx) => {
        const previous = await readAgentWork(tx, ADDRESS, f.work.workId);
        const next = await readAgentWork(tx, ADDRESS, retry.workId!);
        const action = await tx.get<Action>(actionPath);
        if (!previous || !next || !action?.studioWorkHandoff) throw new Error("handoff missing");
        if (defect === "marker-work") tx.set(actionPath, { ...action, studioWorkHandoff: { ...action.studioWorkHandoff, workId: `work_${"f".repeat(64)}` } });
        if (defect === "previous-subject") tx.set(agentWorkPath(ADDRESS, previous.workId), { ...previous, subject: { kind: "gate", actionId: "another-action" } });
        if (defect === "previous-lease") tx.set(agentWorkPath(ADDRESS, previous.workId), { ...previous, lease: f.lease });
        if (defect === "changed-origin") tx.set(agentWorkPath(ADDRESS, next.workId), { ...next, startedBy: { ...next.startedBy, kind: "commission" } });
      });
      const paths = [agentWorkPath(ADDRESS, f.work.workId), agentWorkPath(ADDRESS, retry.workId), agentWorkIndexPath(ADDRESS), agentWorkOpenPath(ADDRESS.accountId), actionPath];
      const before = JSON.stringify(await Promise.all(paths.map((path) => f.db.get(path))));
      const observed = countingWrites(f.db);
      expect(await claimAgentWork(runtimeOver(observed.db, null), ADDRESS, { workId: retry.workId, owner: "assistant:one", taskFor })).toBeNull();
      expect(observed.writes()).toBe(0);
      expect(JSON.stringify(await Promise.all(paths.map((path) => f.db.get(path))))).toBe(before);
    }
  });

  test("pre-hold gate retries follow the current executor across switches and switch-backs", async () => {
    for (const mode of ["assistant-to-studio", "studio-to-assistant", "assistant-roundtrip", "studio-roundtrip"] as const) {
      const initial = mode.startsWith("assistant") ? "assistant" : "studio";
      const f = await heldGateForRetry(initial);
      const view = await readStudioStageCallView(f.rt, ADDRESS, OWNER, "script-review", viewOptions);
      const retry = await queueMakeAgain(f.rt, ADDRESS, { person: OWNER, stageId: "script-review", viewDigest: view.viewDigest, options: viewOptions });
      if (!retry.workId) throw new Error("retry missing");
      const actionPath = hostedActionPath(ADDRESS.accountId, f.gate.action.id);
      expect((await f.db.get<Action>(actionPath))?.studioWorkHandoff).toMatchObject({
        workId: retry.workId, previousWorkId: f.work.workId, executor: initial,
        executorRevision: initial === "studio" ? 1 : 0, viewDigest: view.viewDigest, ownerAccountId: ADDRESS.accountId,
      });
      let revision = initial === "studio" ? 1 : 0;
      let selected: "assistant" | "studio" = initial === "studio" ? "assistant" : "studio";
      await setAgentExecutor(f.rt, ADDRESS, { person: OWNER, executor: selected, expectedRevision: revision++ });
      if (mode.endsWith("roundtrip")) {
        selected = initial;
        await setAgentExecutor(f.rt, ADDRESS, { person: OWNER, executor: selected, expectedRevision: revision++ });
      }
      const attemptId = "b".repeat(32);
      if (selected === "studio") await f.db.transaction(async (tx) => {
        const index = await readAgentWorkIndex(tx, ADDRESS);
        tx.set(agentWorkIndexPath(ADDRESS), { ...index, launch: { attemptId, epoch: null, executorRevision: revision, sendPermit: { expiresAtMs: CLOCK_MS + 30_000 }, state: "starting", at: new Date(CLOCK_MS).toISOString() } });
      });
      const paths = [agentWorkPath(ADDRESS, f.work.workId), agentWorkPath(ADDRESS, retry.workId), agentWorkIndexPath(ADDRESS), agentWorkOpenPath(ADDRESS.accountId), actionPath];
      const before = JSON.stringify(await Promise.all(paths.map((path) => f.db.get(path))));
      const observed = countingWrites(f.db), rt = runtimeOver(observed.db, null);
      const otherOwner = selected === "studio" ? "assistant:one" : "studio-work";
      expect(await claimAgentWork(rt, ADDRESS, { workId: retry.workId, owner: otherOwner, taskFor })).toBeNull();
      expect(await claimAgentWork(rt, ADDRESS, { workId: f.work.workId, owner: "assistant:one", taskFor })).toBeNull();
      expect(observed.writes()).toBe(0);
      expect(JSON.stringify(await Promise.all(paths.map((path) => f.db.get(path))))).toBe(before);
      const runner = selected === "studio" ? await claimAgentRunner(rt, ADDRESS, { attemptId, epoch: null }, taskFor) : undefined;
      if (selected === "studio" && !runner) throw new Error("current executor did not launch");
      const claim = await claimAgentWork(rt, ADDRESS, { workId: retry.workId, owner: selected === "studio" ? "studio-work" : "assistant:one", taskFor, ...(runner ? { runner } : {}) });
      if (!claim?.lease) throw new Error("current executor did not claim");
      const production = await f.db.get<Production>(hostedProductionPath(ADDRESS.accountId, ADDRESS.productionId));
      if (!production) throw new Error("production missing");
      expect(await new ProductionRepository(f.db, ADDRESS.accountId, { clock, maxClockSkewMs: 1000 }).claim(
        ADDRESS.productionId, f.gate.action.id, production.revision, claim.lease.owner, claim.lease.claimId, AGENT_ASSISTANT_LEASE_MS,
      )).not.toBeNull();
      expect(await f.db.transaction((tx) => agentWorkFinishedOrigin(tx, rt, ADDRESS, { workId: retry.workId!, lease: claim.lease!, ...(runner ? { runner } : {}) })))
        .toMatchObject({ retained: false, work: { workId: retry.workId } });
    }
  });

  test("a live pre-hold retry retains its claim if the executor choice changes", async () => {
    const f = await heldGateForRetry("assistant");
    const view = await readStudioStageCallView(f.rt, ADDRESS, OWNER, "script-review", viewOptions);
    const retry = await queueMakeAgain(f.rt, ADDRESS, { person: OWNER, stageId: "script-review", viewDigest: view.viewDigest, options: viewOptions });
    if (!retry.workId) throw new Error("retry missing");
    const claim = await claimAgentWork(f.rt, ADDRESS, { workId: retry.workId, owner: "assistant:one", taskFor });
    if (!claim?.lease) throw new Error("retry did not claim");
    await setAgentExecutor(f.rt, ADDRESS, { person: OWNER, executor: "studio", expectedRevision: 0 });
    const observed = countingWrites(f.db), rt = runtimeOver(observed.db, null);
    expect(await claimAgentWork(rt, ADDRESS, { workId: retry.workId, owner: "studio-work", taskFor })).toBeNull();
    expect(observed.writes()).toBe(0);
    const production = await f.db.get<Production>(hostedProductionPath(ADDRESS.accountId, ADDRESS.productionId));
    if (!production) throw new Error("production missing");
    expect(await new ProductionRepository(f.db, ADDRESS.accountId, { clock, maxClockSkewMs: 1000 }).claim(
      ADDRESS.productionId, f.gate.action.id, production.revision, claim.lease.owner, claim.lease.claimId, AGENT_ASSISTANT_LEASE_MS,
    )).not.toBeNull();
    expect(await f.db.transaction((tx) => agentWorkFinishedOrigin(tx, rt, ADDRESS, { workId: retry.workId!, lease: claim.lease! })))
      .toMatchObject({ retained: false, work: { workId: retry.workId } });
  });

  test("released gate retries retain the executor and revision pin across switches", async () => {
    const epoch = "22222222-2222-4222-8222-222222222222";
    for (const mode of ["assistant-to-studio", "studio-to-assistant", "assistant-roundtrip", "studio-roundtrip"] as const) {
      const initial = mode.startsWith("assistant") ? "assistant" : "studio";
      const f = await heldGateForRetry(initial);
      await installGateRelease(f.db, epoch);
      const view = await readStudioStageCallView(f.rt, ADDRESS, OWNER, "script-review", viewOptions);
      const retry = await queueMakeAgain(f.rt, ADDRESS, { person: OWNER, stageId: "script-review", viewDigest: view.viewDigest, options: viewOptions }, epoch);
      if (!retry.workId) throw new Error("retry missing");
      let revision = initial === "studio" ? 1 : 0;
      let selected: "assistant" | "studio" = initial === "studio" ? "assistant" : "studio";
      await setAgentExecutor(f.rt, ADDRESS, { person: OWNER, executor: selected, expectedRevision: revision++ });
      if (mode.endsWith("roundtrip")) {
        selected = initial;
        await setAgentExecutor(f.rt, ADDRESS, { person: OWNER, executor: selected, expectedRevision: revision++ });
      }
      const attemptId = "c".repeat(32);
      if (selected === "studio") await f.db.transaction(async (tx) => {
        const index = await readAgentWorkIndex(tx, ADDRESS);
        tx.set(agentWorkIndexPath(ADDRESS), { ...index, launch: { attemptId, epoch, executorRevision: revision, sendPermit: { expiresAtMs: CLOCK_MS + 30_000 }, state: "starting", at: new Date(CLOCK_MS).toISOString() } });
      });
      const paths = [agentWorkPath(ADDRESS, f.work.workId), agentWorkPath(ADDRESS, retry.workId), agentWorkIndexPath(ADDRESS), agentWorkOpenPath(ADDRESS.accountId), hostedActionPath(ADDRESS.accountId, f.gate.action.id)];
      const before = JSON.stringify(await Promise.all(paths.map((path) => f.db.get(path))));
      const observed = countingWrites(f.db), rt = runtimeOver(observed.db, null);
      if (selected === "studio") expect(await claimAgentRunner(rt, ADDRESS, { attemptId, epoch }, taskFor)).toBeNull();
      else expect(await claimAgentWork(rt, ADDRESS, { workId: retry.workId, owner: "assistant:one", taskFor, expectedWorkEpoch: epoch })).toBeNull();
      expect(await claimAgentWork(rt, ADDRESS, { workId: f.work.workId, owner: "assistant:one", taskFor, expectedWorkEpoch: epoch })).toBeNull();
      expect(observed.writes()).toBe(0);
      expect(JSON.stringify(await Promise.all(paths.map((path) => f.db.get(path))))).toBe(before);
    }
  });

  test("released retries refuse gate claim and finish if the executor changes after work is claimed", async () => {
    const epoch = "22222222-2222-4222-8222-222222222222";
    for (const initial of ["assistant", "studio"] as const) {
      const f = await heldGateForRetry(initial);
      await installGateRelease(f.db, epoch);
      const view = await readStudioStageCallView(f.rt, ADDRESS, OWNER, "script-review", viewOptions);
      const retry = await queueMakeAgain(f.rt, ADDRESS, { person: OWNER, stageId: "script-review", viewDigest: view.viewDigest, options: viewOptions }, epoch);
      if (!retry.workId) throw new Error("retry missing");
      const attemptId = "d".repeat(32);
      if (initial === "studio") await f.db.transaction(async (tx) => {
        const index = await readAgentWorkIndex(tx, ADDRESS);
        tx.set(agentWorkIndexPath(ADDRESS), { ...index, launch: { attemptId, epoch, executorRevision: 1, sendPermit: { expiresAtMs: CLOCK_MS + 30_000 }, state: "starting", at: new Date(CLOCK_MS).toISOString() } });
      });
      const runner = initial === "studio" ? await claimAgentRunner(f.rt, ADDRESS, { attemptId, epoch }, taskFor) : undefined;
      if (initial === "studio" && !runner) throw new Error("runner missing");
      const claim = await claimAgentWork(f.rt, ADDRESS, { workId: retry.workId, owner: initial === "studio" ? "studio-work" : "assistant:one", taskFor, expectedWorkEpoch: epoch, ...(runner ? { runner } : {}) });
      if (!claim?.lease) throw new Error("retry did not claim before switch");
      await setAgentExecutor(f.rt, ADDRESS, { person: OWNER, executor: initial === "studio" ? "assistant" : "studio", expectedRevision: initial === "studio" ? 1 : 0 });
      const actionPath = hostedActionPath(ADDRESS.accountId, f.gate.action.id);
      const paths = [agentWorkPath(ADDRESS, retry.workId), agentWorkIndexPath(ADDRESS), agentWorkOpenPath(ADDRESS.accountId), actionPath];
      const before = JSON.stringify(await Promise.all(paths.map((path) => f.db.get(path))));
      const observed = countingWrites(f.db), rt = runtimeOver(observed.db, null);
      const production = await f.db.get<Production>(hostedProductionPath(ADDRESS.accountId, ADDRESS.productionId));
      if (!production) throw new Error("production missing");
      expect(await new ProductionRepository(observed.db, ADDRESS.accountId, { clock, maxClockSkewMs: 1000 }).claim(
        ADDRESS.productionId, f.gate.action.id, production.revision, claim.lease.owner, claim.lease.claimId, AGENT_ASSISTANT_LEASE_MS, epoch,
      )).toBeNull();
      await expect(observed.db.transaction((tx) => agentWorkFinishedOrigin(tx, rt, ADDRESS, { workId: retry.workId!, lease: claim.lease!, ...(runner ? { runner } : {}) })))
        .rejects.toThrow("gate retry authorization changed");
      expect(observed.writes()).toBe(0);
      expect(JSON.stringify(await Promise.all(paths.map((path) => f.db.get(path))))).toBe(before);
    }
  });

  test("released retry operation admission refuses an executor switch without writes", async () => {
    const epoch = "22222222-2222-4222-8222-222222222222";
    const f = await heldGateForRetry("studio");
    await installGateRelease(f.db, epoch);
    const view = await readStudioStageCallView(f.rt, ADDRESS, OWNER, "script-review", viewOptions);
    const retry = await queueMakeAgain(f.rt, ADDRESS, { person: OWNER, stageId: "script-review", viewDigest: view.viewDigest, options: viewOptions }, epoch);
    if (!retry.workId) throw new Error("retry missing");
    const attemptId = "e".repeat(32);
    await f.db.transaction(async (tx) => {
      const index = await readAgentWorkIndex(tx, ADDRESS);
      tx.set(agentWorkIndexPath(ADDRESS), { ...index, launch: { attemptId, epoch, executorRevision: 1, sendPermit: { expiresAtMs: CLOCK_MS + 30_000 }, state: "starting", at: new Date(CLOCK_MS).toISOString() } });
    });
    const runner = await claimAgentRunner(f.rt, ADDRESS, { attemptId, epoch }, taskFor);
    if (!runner) throw new Error("runner missing");
    const claim = await claimAgentWork(f.rt, ADDRESS, { workId: retry.workId, owner: "studio-work", runner, taskFor, expectedWorkEpoch: epoch });
    if (!claim?.lease) throw new Error("retry claim missing");
    const production = await f.db.get<Production>(hostedProductionPath(ADDRESS.accountId, ADDRESS.productionId));
    if (!production) throw new Error("production missing");
    const actionLease = await new ProductionRepository(f.db, ADDRESS.accountId, { clock, maxClockSkewMs: 1000 }).claim(
      ADDRESS.productionId, f.gate.action.id, production.revision, claim.lease.owner, claim.lease.claimId, AGENT_ASSISTANT_LEASE_MS, epoch,
    );
    if (!actionLease) throw new Error("gate claim missing");
    const indexPath = hostedActionOperationIndexPath(ADDRESS.accountId, f.gate.action.id);
    await f.db.transaction(async (tx) => tx.set(indexPath, emptyActionOperationIndex(ADDRESS.productionId, f.gate.action.id)));
    await setAgentExecutor(f.rt, ADDRESS, { person: OWNER, executor: "assistant", expectedRevision: 1 });
    const paths = [agentWorkPath(ADDRESS, retry.workId), agentWorkIndexPath(ADDRESS), agentWorkOpenPath(ADDRESS.accountId), hostedActionPath(ADDRESS.accountId, f.gate.action.id), indexPath];
    const before = JSON.stringify(await Promise.all(paths.map((path) => f.db.get(path))));
    const beforeLedger = await readOperationLedger(f.db, ADDRESS.accountId, ADDRESS.productionId);
    const observed = countingWrites(f.db);
    const authority: OperationAuthority = {
      async quote() { throw new Error("unexpected quote"); },
      async dispatch() { throw new Error("unexpected dispatch"); },
      async cost() { throw new Error("unexpected cost"); },
    };
    const operations = new OperationRepository(observed.db, ADDRESS.accountId, { clock, maxClockSkewMs: 1000, authority });
    await expect(operations.beginOperation({
      productionId: ADDRESS.productionId, expectedRevision: production.revision, lease: actionLease,
      logicalStepId: "retry-operation", inputBindingDigest: "fixture-input",
    })).rejects.toThrow("agent action release provenance unavailable");
    expect(observed.writes()).toBe(0);
    expect(JSON.stringify(await Promise.all(paths.map((path) => f.db.get(path))))).toBe(before);
    expect(await readOperationLedger(f.db, ADDRESS.accountId, ADDRESS.productionId)).toEqual(beforeLedger);
  });

  test("legacy pre-hold retries without a handoff can claim, claim their gate, and finish", async () => {
    for (const defect of ["none", "different-work", "released-crossing", "released-created", "held"] as const) {
      const f = await heldGateForRetry("assistant");
      const epoch = "22222222-2222-4222-8222-222222222222";
      if (defect === "released-created") await installGateRelease(f.db, epoch);
      const view = await readStudioStageCallView(f.rt, ADDRESS, OWNER, "script-review", viewOptions);
      const retry = await queueMakeAgain(f.rt, ADDRESS, { person: OWNER, stageId: "script-review", viewDigest: view.viewDigest, options: viewOptions }, defect === "released-created" ? epoch : undefined);
      if (!retry.workId) throw new Error("retry missing");
      const actionPath = hostedActionPath(ADDRESS.accountId, f.gate.action.id);
      await f.db.transaction(async (tx) => {
        const action = await tx.get<Action>(actionPath);
        const next = await readAgentWork(tx, ADDRESS, retry.workId!);
        if (!action || !next) throw new Error("retry records missing");
        const { studioWorkHandoff: _handoff, studioWorkId: _workId, ...legacyAction } = action;
        const { authorizedEpoch: _epoch, ...legacyWork } = next;
        tx.set(actionPath, defect === "different-work" ? { ...legacyAction, studioWorkId: `work_${"f".repeat(64)}` } : legacyAction);
        tx.set(agentWorkPath(ADDRESS, next.workId), legacyWork);
      });
      if (defect === "released-crossing" || defect === "held") {
        await installGateRelease(f.db, epoch);
        if (defect === "held") await f.db.transaction(async (tx) => {
          tx.set(studioResumeHoldPath(ADDRESS), { format: STUDIO_RESUME_HOLD_FORMAT, holdId: epoch, archivedAt: new Date(CLOCK_MS).toISOString(), archivedBy: OWNER, source: { kind: "legacy_archive_entry" }, state: "held" });
        });
      }
      const paths = [agentWorkPath(ADDRESS, f.work.workId), agentWorkPath(ADDRESS, retry.workId), agentWorkIndexPath(ADDRESS), agentWorkOpenPath(ADDRESS.accountId), actionPath];
      const before = JSON.stringify(await Promise.all(paths.map((path) => f.db.get(path))));
      const observed = countingWrites(f.db), rt = runtimeOver(observed.db, null);
      const claim = await claimAgentWork(rt, ADDRESS, { workId: retry.workId, owner: "assistant:one", taskFor });
      if (defect !== "none") {
        expect(claim).toBeNull();
        expect(observed.writes()).toBe(0);
        expect(JSON.stringify(await Promise.all(paths.map((path) => f.db.get(path))))).toBe(before);
        continue;
      }
      if (!claim?.lease) throw new Error("legacy retry did not claim");
      const production = await f.db.get<Production>(hostedProductionPath(ADDRESS.accountId, ADDRESS.productionId));
      if (!production) throw new Error("production missing");
      expect(await new ProductionRepository(f.db, ADDRESS.accountId, { clock, maxClockSkewMs: 1000 }).claim(
        ADDRESS.productionId, f.gate.action.id, production.revision, claim.lease.owner, claim.lease.claimId, AGENT_ASSISTANT_LEASE_MS,
      )).not.toBeNull();
      expect(await f.db.transaction((tx) => agentWorkFinishedOrigin(tx, rt, ADDRESS, { workId: retry.workId!, lease: claim.lease! })))
        .toMatchObject({ retained: false, work: { workId: retry.workId } });
    }
  });

  test("a pre-hold legacy retry with a missing gate is superseded rather than stranded", async () => {
    const f = await heldGateForRetry("assistant");
    const view = await readStudioStageCallView(f.rt, ADDRESS, OWNER, "script-review", viewOptions);
    const retry = await queueMakeAgain(f.rt, ADDRESS, { person: OWNER, stageId: "script-review", viewDigest: view.viewDigest, options: viewOptions });
    if (!retry.workId) throw new Error("retry missing");
    await f.db.transaction(async (tx) => tx.delete(hostedActionPath(ADDRESS.accountId, f.gate.action.id)));
    expect(await claimAgentWork(f.rt, ADDRESS, { workId: retry.workId, owner: "assistant:one", taskFor })).toBeNull();
    expect(await readAgentWork(f.db, ADDRESS, retry.workId)).toMatchObject({ state: "superseded", lease: null });
    expect((await readAgentWorkIndex(f.db, ADDRESS)).open).toEqual([]);
    expect((await readAgentWorkOpen(f.db, ADDRESS.accountId)).items).toEqual([]);
  });

  test("owner Make again can hand an earlier-release gate to current-epoch work", async () => {
    const f = await heldGateForRetry("studio");
    const earlier = "11111111-1111-4111-8111-111111111111", current = "22222222-2222-4222-8222-222222222222";
    const at = new Date(CLOCK_MS).toISOString(), previewDigest = studioDigest("later release");
    const actionPath = hostedActionPath(ADDRESS.accountId, f.gate.action.id);
    await f.db.transaction(async (tx) => {
      const previous = await readAgentWork(tx, ADDRESS, f.work.workId);
      const action = await tx.get<Action>(actionPath);
      if (!previous || !action) throw new Error("held gate missing");
      tx.set(agentWorkPath(ADDRESS, previous.workId), { ...previous, authorizedEpoch: earlier, releaseHoldId: earlier });
      tx.set(actionPath, { ...action, authorizedEpoch: earlier, releaseHoldId: earlier, studioWorkId: previous.workId });
      tx.set(studioResumeHoldPath(ADDRESS), { format: STUDIO_RESUME_HOLD_FORMAT, holdId: current, archivedAt: at, archivedBy: OWNER, source: { kind: "legacy_archive_entry" }, state: "released", release: { previewDigest, at, by: OWNER }, wake: "pending" });
      tx.set(studioResumeActPath(ADDRESS, current), { format: "studio-resume-act-v2", act: "resume", holdId: current, previewDigest, at, by: OWNER, approvedHeadroomMicros: 0, instrumentGates: [], journal: [], afterWork: [], rendererWaits: [], agentWork: [] });
    });
    const view = await readStudioStageCallView(f.rt, ADDRESS, OWNER, "script-review", viewOptions);
    const retry = await queueMakeAgain(f.rt, ADDRESS, { person: OWNER, stageId: "script-review", viewDigest: view.viewDigest, options: viewOptions }, current);
    if (!retry.workId) throw new Error("retry missing");
    expect(await readAgentWork(f.db, ADDRESS, f.work.workId)).toMatchObject({ state: "superseded", authorizedEpoch: earlier, releaseHoldId: earlier });
    const next = await readAgentWork(f.db, ADDRESS, retry.workId);
    expect(next).toMatchObject({ state: "queued", authorizedEpoch: current });
    expect(next?.releaseHoldId).toBeUndefined();
    expect(await f.db.get<Action>(actionPath)).toMatchObject({
      authorizedEpoch: earlier, releaseHoldId: earlier, studioWorkId: retry.workId,
      studioWorkHandoff: { previousWorkId: f.work.workId, workId: retry.workId, authorizedEpoch: current, executor: "studio", executorRevision: 1 },
    });
    const attemptId = "c".repeat(32);
    await f.db.transaction(async (tx) => {
      const index = await readAgentWorkIndex(tx, ADDRESS);
      tx.set(agentWorkIndexPath(ADDRESS), { ...index, launch: { attemptId, epoch: current, executorRevision: 1, sendPermit: { expiresAtMs: CLOCK_MS + 30_000 }, state: "starting", at } });
    });
    const runner = await claimAgentRunner(f.rt, ADDRESS, { attemptId, epoch: current }, taskFor);
    if (!runner) throw new Error("owner retry did not launch");
    const claim = await claimAgentWork(f.rt, ADDRESS, { workId: retry.workId, owner: "studio-work", runner, taskFor, expectedWorkEpoch: current });
    if (!claim?.lease) throw new Error("owner retry did not claim");
    const production = await f.db.get<Production>(hostedProductionPath(ADDRESS.accountId, ADDRESS.productionId));
    if (!production) throw new Error("production missing");
    expect(await new ProductionRepository(f.db, ADDRESS.accountId, { clock, maxClockSkewMs: 1000 }).claim(ADDRESS.productionId, f.gate.action.id, production.revision, claim.lease.owner, claim.lease.claimId, AGENT_ASSISTANT_LEASE_MS, current)).not.toBeNull();
  });

  test("pre-hold Make again queues only the requested gate retry without a continuation scan", async () => {
    const f = await heldGateForRetry("assistant");
    const beforeActions = await f.db.listActions(hostedAccountKey(ADDRESS.accountId), ADDRESS.productionId);
    const beforeLedger = await readOperationLedger(f.db, ADDRESS.accountId, ADDRESS.productionId);
    const beforeJournal = await readStudioActJournal(f.db, ADDRESS);
    const view = await readStudioStageCallView(f.rt, ADDRESS, OWNER, "script-review", viewOptions);
    const retry = await queueMakeAgain(f.rt, ADDRESS, { person: OWNER, stageId: "script-review", viewDigest: view.viewDigest, options: viewOptions });
    if (!retry.workId) throw new Error("gate retry missing");
    expect(retry.dispatch).toBe(false);
    const next = await readAgentWork(f.db, ADDRESS, retry.workId);
    expect(next).toMatchObject({
      state: "queued", attempt: f.work.attempt + 1, subject: f.work.subject, inputBindingDigest: f.work.inputBindingDigest,
      authorizedEpoch: null, startedBy: { kind: "make_again", person: OWNER },
    });
    expect(next?.releaseHoldId).toBeUndefined();
    expect((await readAgentWorkIndex(f.db, ADDRESS)).open.map((item) => item.workId)).toEqual([retry.workId]);
    expect((await readAgentWorkOpen(f.db, ADDRESS.accountId)).items).toEqual([{ productionId: ADDRESS.productionId, workId: retry.workId }]);
    expect(await readStudioActJournal(f.db, ADDRESS)).toEqual(beforeJournal);
    expect(await readOperationLedger(f.db, ADDRESS.accountId, ADDRESS.productionId)).toEqual(beforeLedger);
    const afterActions = await f.db.listActions(hostedAccountKey(ADDRESS.accountId), ADDRESS.productionId);
    expect(afterActions.map((action) => action.id).sort()).toEqual(beforeActions.map((action) => action.id).sort());
    expect(afterActions.filter((action) => action.id !== f.gate.action.id)).toEqual(beforeActions.filter((action) => action.id !== f.gate.action.id));
    expect(afterActions.find((action) => action.id === f.gate.action.id)).toMatchObject({
      status: "pending", studioWorkId: retry.workId,
      studioWorkHandoff: { workId: retry.workId, previousWorkId: f.work.workId, authorizedEpoch: null, executor: "assistant" },
    });
  });

  test("Make again retries an unpaid gate read only while its action is outstanding", async () => {
    for (const terminal of [false, true]) {
      const { db, gate, work } = await queuedGate();
      const rt = runtimeOver(db, null);
      const repository = new ProductionRepository(db, ADDRESS.accountId, { clock, maxClockSkewMs: 1000 });
      const claim = await claimAgentWork(rt, ADDRESS, { workId: work.workId, owner: "assistant:one", taskFor });
      if (!claim?.lease) throw new Error("gate work was not claimed");
      const actionLease = await repository.claim(ADDRESS.productionId, gate.action.id, gate.production.revision, claim.lease.owner, claim.lease.claimId, AGENT_ASSISTANT_LEASE_MS);
      if (!actionLease) throw new Error("gate action was not claimed");
      await repository.release(ADDRESS.productionId, gate.production.revision, actionLease);
      await holdAgentWork(rt, ADDRESS, { workId: work.workId, lease: claim.lease, reason: "spend_refused", detail: "The read has no spend available." });
      if (terminal) {
        const path = hostedActionPath(ADDRESS.accountId, gate.action.id);
        const action = (await db.get<Action>(path))!;
        await db.transaction(async (tx) => { tx.set(path, { ...action, status: "succeeded" }); });
      }
      const view = await readStudioStageCallView(rt, ADDRESS, OWNER, "script-review", viewOptions);
      const again = await queueMakeAgain(rt, ADDRESS, { person: OWNER, stageId: "script-review", viewDigest: view.viewDigest, options: viewOptions });
      if (terminal) {
        expect(again).toEqual({ workId: null, dispatch: false, superseded: true });
        expect((await readAgentWorkIndex(db, ADDRESS)).open).toEqual([]);
      } else {
        const next = await readAgentWork(db, ADDRESS, again.workId!);
        expect(next).toMatchObject({ attempt: 2, state: "queued", subject: work.subject, inputBindingDigest: work.inputBindingDigest });
        const nextClaim = await claimAgentWork(rt, ADDRESS, { workId: again.workId!, owner: "assistant:one", taskFor });
        if (!nextClaim?.lease) throw new Error("retry did not claim immediately");
        const production = (await db.get<Production>(hostedProductionPath(ADDRESS.accountId, ADDRESS.productionId)))!;
        expect(await repository.claim(ADDRESS.productionId, gate.action.id, production.revision, nextClaim.lease.owner, nextClaim.lease.claimId, AGENT_ASSISTANT_LEASE_MS))
          .toMatchObject({ owner: nextClaim.lease.owner, claimId: nextClaim.lease.claimId });
      }
    }
  });
});

test("a hosted editorial resume approval records and inherits the confirmed resume ceiling", async () => {
  const holdId = "22222222-2222-4222-8222-222222222222";
  const at = new Date(CLOCK_MS).toISOString();
  const { db, gate } = await pendingGate();
  const rt = runtimeOver(db, null);
  await setAgentExecutor(rt, ADDRESS, { person: OWNER, executor: "studio", expectedRevision: 0 });
  await db.transaction(async (tx) => {
    tx.set(studioResumeHoldPath(ADDRESS), { format: STUDIO_RESUME_HOLD_FORMAT, holdId, archivedAt: at, archivedBy: OWNER, source: { kind: "legacy_archive_entry" }, state: "held" });
  });
  const binding = studioDigest({ actionId: gate.action.id, binding: gate.binding });
  const workId = studioAgentWorkId(ADDRESS.productionId, "continuity", "read", "continuity", binding, 1);
  const read = {
    workId, actionId: gate.action.id, fingerprint: gate.action.fingerprint, inputBindingDigest: binding,
    executor: "studio" as const, stageId: "continuity" as const, role: "continuity" as const
  };
  const named = { workId, inputBindingDigest: binding, executor: "studio" as const };
  const index = await readAgentWorkIndex(db, ADDRESS), open = await readAgentWorkOpen(db, ADDRESS.accountId);
  await db.transaction(async (tx) => {
    const prepared = await prepareStudioApprovalReads(tx, ADDRESS, {
      reads: [read], agentWork: [named], holdId, at, by: OWNER,
      executor: { choice: "studio", revision: 1 }, index, open, records: [], nowMs: CLOCK_MS, maxClockSkewMs: 1_000, confirmedHeadroomMicros: 90_000
    });
    prepared.write();
  });
  const budgetId = studioCallBudgetId("decision", `resume_${holdId}`);
  expect(await readStudioCallBudget(db, ADDRESS, budgetId)).toMatchObject({ ceilingMicros: 90_000, committedMicros: 0 });
  expect(await studioActionBudgetId(db, ADDRESS, { studioWorkId: workId })).toBe(budgetId);
});

test("the quoted agent preview reports gate and work lease deadlines through the starts sink", async () => {
  const { db, gate, work } = await queuedGate();
  let now = CLOCK_MS;
  const rt = runtimeOver(db, null, () => now);
  await setAgentExecutor(rt, ADDRESS, { person: OWNER, executor: "studio", expectedRevision: 0 });
  const actionLease = await new ProductionRepository(db, ADDRESS.accountId, { clock: () => now, maxClockSkewMs: 1000 })
    .claim(ADDRESS.productionId, gate.action.id, gate.production.revision, "worker", "gate", 60_000);
  if (actionLease === null) throw new Error("gate claim failed");
  const workLease = { owner: "worker", claimId: "work", epoch: 1, expiresAtMs: CLOCK_MS + 30_000 };
  const running = studioAgentWorkRecordSchema.parse({ ...work, executor: "studio", state: "running", lease: workLease });
  await db.transaction(async (tx) => {
    tx.set(agentWorkPath(ADDRESS, work.workId), running);
    tx.set(agentWorkIndexPath(ADDRESS), { ...emptyAgentWorkIndex(), open: [{ workId: work.workId, stageId: work.stageId,
      kind: work.kind, executor: "studio", state: "running" }] });
  });
  const hypothetical = { stageId: "brief" as const, call: "accept" as const, person: OWNER, at: new Date(now).toISOString() };
  const preview = await previewStudioCallAgentWork(rt, ADDRESS, hypothetical, taskFor);
  const expected = [workLease.expiresAtMs - 1000, workLease.expiresAtMs + 1000,
    actionLease.expiresAtMs - 1000, actionLease.expiresAtMs + 1000];
  for (const at of expected) expect(preview.deadlines).toContainEqual({ at, passed: false });

  const enumerated: StudioAgentPreviewDeadline[] = [];
  await enumerateStudioCallStarts(rt, ADDRESS, "brief", "accept", taskFor, undefined, (deadline) => enumerated.push(deadline));
  expect(preview.deadlines).toEqual(enumerated);
  const captured: StudioAgentPreviewDeadline[] = [];
  const plain = await studioCallStartsDetailed(rt, ADDRESS, "brief", taskFor);
  const detailed = await studioCallStartsDetailed(rt, ADDRESS, "brief", taskFor, undefined, (deadline) => captured.push(deadline));
  expect(detailed).toEqual(plain);
  for (const at of expected) expect(captured).toContainEqual({ at, passed: false });

  now = workLease.expiresAtMs;
  const later = await previewStudioCallAgentWork(rt, ADDRESS, { ...hypothetical, at: new Date(now).toISOString() }, taskFor);
  expect(later.deadlines).toContainEqual({ at: workLease.expiresAtMs - 1000, passed: true });
  expect(later.deadlines).toContainEqual({ at: workLease.expiresAtMs + 1000, passed: false });
});
