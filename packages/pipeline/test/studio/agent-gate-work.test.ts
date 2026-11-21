import { describe, expect, test } from "bun:test";
import workFixture from "../../../../contracts/studio/agent-work/valid-queued.json";
import { studioAgentWorkRecordSchema } from "../../../core/src/studio/agent-work.ts";
import type { CreativeStation } from "../../../core/src/studio/common.ts";
import { hostedActionPath, hostedProductionPath, ProductionRepository, type Action, type Production } from "../../src/hosted/production-state.ts";
import { loadStudioAgentTasks } from "../../src/hosted/studio/agent-instructions.ts";
import { agentWorkIndexPath, agentWorkOpenPath, agentWorkPath, emptyAgentWorkIndex, emptyAgentWorkOpen, readAgentWork, readAgentWorkIndex, readAgentWorkOpen } from "../../src/hosted/studio/agent-records.ts";
import { AGENT_ASSISTANT_LEASE_MS, advanceAgentGateWork, advanceAgentWork, assertAgentWorkFenceInTransaction, claimAgentWork, holdAgentWork, prepareAgentWorkFence, prepareStudioAgentContinuation, prepareStudioAgentGateProvenance, queueMakeAgain, workTaskEnabled } from "../../src/hosted/studio/agent-work.ts";
import { setAgentExecutor } from "../../src/hosted/studio/agent-executor.ts";
import { studioCommissionPath, type StudioCommissionRecord } from "../../src/hosted/studio/commission-store.ts";
import { INTENT_UNIT, studioDigest } from "../../src/hosted/studio/contract.ts";
import { enqueueStudioGateAction, finishStudioGateAction, loadStudioBindingState, recompileStudioPlan, startStudioIntent } from "../../src/hosted/studio/controller.ts";
import { studioGateBinding } from "../../src/hosted/studio/graph.ts";
import { STUDIO_COMMISSION_FORMAT } from "../../src/hosted/studio/kind.ts";
import { STUDIO_GATE_RELEASE } from "../../src/hosted/studio/release-data.ts";
import { readStudioStageCallView } from "../../src/hosted/studio/stage-view.ts";
import { STUDIO_TITLE_FORMAT, studioTitlePath } from "../../src/hosted/studio/title.ts";
import { ADDRESS, CLOCK_MS, OWNER, clock, countingWrites, runtimeOver, startedProduction } from "./fixtures/change-harness.ts";
import type { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { prepareStudioArtifactRevision, prepareStudioArtifactWrite, readStudioArtifact, writePreparedStudioArtifactRevisions } from "../../src/hosted/studio/artifact-store.ts";
import { readStudioLayerArtifact } from "../../src/hosted/studio/scope-store.ts";
import { placeStudioProduction, readStudioPlacement, readStudioProjects, studioProjectsPath } from "../../src/hosted/studio/projects.ts";
import { acceptStudioSharedProposal, proposeStudioSharedChange, readStudioAssetState } from "../../src/hosted/studio/shared-change.ts";
import { commissionStudioProduction } from "../../src/hosted/studio/production.ts";
import { STUDIO_STARTER, studioStarterPolicy } from "../../src/hosted/studio/starter.ts";
import { validateBrief } from "../../../core/src/studio/documents/brief.ts";
import { validateConstraints } from "../../../core/src/studio/documents/constraints.ts";

const taskFor = (stage: CreativeStation) => stage === "script-review" ? loadStudioAgentTasks()[stage] : null;
const viewOptions = { reads: { release: STUDIO_GATE_RELEASE, agentGrants: [] }, hasPasskey: true, timeZone: "UTC" };

async function pendingGate(setup?: (db: MemoryStateDatabase) => Promise<void>) {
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
  const instrument = await enqueueStudioGateAction(db, ADDRESS, { unit: INTENT_UNIT, gate: "plan", authority: "instrument" }, { ...options, release: STUDIO_GATE_RELEASE });
  const repository = new ProductionRepository(db, ADDRESS.accountId, options);
  const lease = await repository.claim(ADDRESS.productionId, instrument.action.id, instrument.production.revision, "test", "plan-instrument", 60_000);
  if (lease === null) throw new Error("instrument claim failed");
  await finishStudioGateAction(db, ADDRESS, { lease, expectedRevision: instrument.production.revision, outcome: { result: "pass", evidenceId: "plan-instrument", instrumentAvailable: true, detail: "Fixture" } }, options);
  const gate = await enqueueStudioGateAction(db, ADDRESS, { unit: INTENT_UNIT, gate: "plan", authority: "agent" }, { ...options, release: STUDIO_GATE_RELEASE });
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
  await acceptStudioSharedProposal(rt, ADDRESS.accountId, OWNER, { asset, proposalId: proposal.proposalId, viewDigest: state.viewDigest });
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
  const prepared = await prepareStudioArtifactWrite(db, { ...ADDRESS, artifactId: "canon", type: "canon", baseRevision: own.pointer.revision, content: { ...shared.content, scope: "production" }, author: OWNER, origin: "human_edit", summary: "Legacy local canon." });
  const projects = await readStudioProjects(db, ADDRESS.accountId);
  await db.transaction(async (tx) => {
    const revision = await prepareStudioArtifactRevision(tx, prepared, new Date(clock()).toISOString());
    writePreparedStudioArtifactRevisions(tx, [revision]);
    tx.set(studioProjectsPath(ADDRESS.accountId), { ...projects, placements: projects.placements.filter((entry) => entry.productionId !== ADDRESS.productionId) });
  });
  expect(await readStudioPlacement(db, ADDRESS)).toBeNull();
}

describe("agent gate work admission", () => {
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

  test("existing gate preview identifies an orphan without inventing an act", async () => {
    const { db, gate } = await pendingGate();
    const observed = countingWrites(db);
    const rt = runtimeOver(observed.db, null);
    const orphan = await prepareStudioAgentContinuation(rt, ADDRESS, null, taskFor);
    expect(orphan.effects.find((effect) => effect.actionId === gate.action.id)).toMatchObject({ state: "orphan", workId: null });
    expect(orphan.gateOrigin).toBe("none");
    expect(await orphan.revalidate(db)).toBe(true);
    expect(observed.writes()).toBe(0);
    const backed = await prepareStudioAgentContinuation(rt, ADDRESS, { kind: "commission" }, taskFor);
    expect(backed.gateOrigin).toBe("valid");
    expect(backed.effects.find((effect) => effect.actionId === gate.action.id)).toMatchObject({ state: "ready", executor: "assistant", operationClass: null });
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
      const binding = studioGateBinding(await loadStudioBindingState(db, ADDRESS, STUDIO_GATE_RELEASE), INTENT_UNIT, "plan", "agent");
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
    const binding = studioGateBinding(await loadStudioBindingState(db, ADDRESS, STUDIO_GATE_RELEASE), INTENT_UNIT, "plan", "agent");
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
    const combined = studioGateBinding(await loadStudioBindingState(db, ADDRESS, STUDIO_GATE_RELEASE), INTENT_UNIT, "plan");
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
