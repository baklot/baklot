import { describe, expect, test } from "bun:test";
import workFixture from "../../../../contracts/studio/agent-work/valid-queued.json";
import { studioAgentWorkRecordSchema } from "../../../core/src/studio/agent-work.ts";
import type { CreativeStation } from "../../../core/src/studio/common.ts";
import { hostedActionPath, hostedProductionPath, ProductionRepository, type Action, type Production } from "../../src/hosted/production-state.ts";
import { loadStudioAgentTasks } from "../../src/hosted/studio/agent-instructions.ts";
import { agentWorkIndexPath, agentWorkOpenPath, agentWorkPath, emptyAgentWorkIndex, emptyAgentWorkOpen, readAgentWork, readAgentWorkIndex, readAgentWorkOpen } from "../../src/hosted/studio/agent-records.ts";
import { AGENT_ASSISTANT_LEASE_MS, claimAgentWork, holdAgentWork, queueMakeAgain, workTaskEnabled } from "../../src/hosted/studio/agent-work.ts";
import { studioCommissionPath, type StudioCommissionRecord } from "../../src/hosted/studio/commission-store.ts";
import { INTENT_UNIT, studioDigest } from "../../src/hosted/studio/contract.ts";
import { enqueueStudioGateAction, finishStudioGateAction, loadStudioBindingState, startStudioIntent } from "../../src/hosted/studio/controller.ts";
import { studioGateBinding } from "../../src/hosted/studio/graph.ts";
import { STUDIO_COMMISSION_FORMAT } from "../../src/hosted/studio/kind.ts";
import { STUDIO_GATE_RELEASE } from "../../src/hosted/studio/release-data.ts";
import { readStudioStageCallView } from "../../src/hosted/studio/stage-view.ts";
import { STUDIO_TITLE_FORMAT, studioTitlePath } from "../../src/hosted/studio/title.ts";
import { ADDRESS, CLOCK_MS, OWNER, clock, countingWrites, runtimeOver, startedProduction } from "./fixtures/change-harness.ts";

const taskFor = (stage: CreativeStation) => stage === "script-review" ? loadStudioAgentTasks()[stage] : null;
const viewOptions = { reads: { release: STUDIO_GATE_RELEASE, agentGrants: [] }, hasPasskey: true, timeZone: "UTC" };

async function pendingGate() {
  const db = await startedProduction();
  const commission: StudioCommissionRecord = {
    format: STUDIO_COMMISSION_FORMAT,
    commission: { schemaVersion: 1, productionId: ADDRESS.productionId, title: "A short film", form: "film", medium: "picture", story: "scripted fiction", container: "standalone", ask: "Make a film", createdAt: new Date(clock()).toISOString(), createdBy: OWNER },
  };
  await db.transaction(async (tx) => {
    tx.set(studioCommissionPath(ADDRESS), commission);
    tx.set(studioTitlePath(ADDRESS.accountId, ADDRESS.productionId), { format: STUDIO_TITLE_FORMAT, title: commission.commission.title });
  });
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

async function queuedGate() {
  const { db, gate } = await pendingGate();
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
