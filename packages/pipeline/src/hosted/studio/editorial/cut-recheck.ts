import { randomUUID } from "node:crypto";
import { hostedActionId } from "../../controller.ts";
import { hostedActionPath, hostedProductionPath, ProductionRepository, StateConflict, type Action, type Lease, type Production, type StateDatabase, type StateTransaction } from "../../production-state.ts";
import { CUT_UNIT, studioDigest, type StudioGateActionPayload, type StudioRuntime } from "../contract.ts";
import { enqueueStudioGateAction, readStudioProductionView, StudioControllerRefused } from "../controller.ts";
import { outstandingStudioActions, sameStudioCommitFence, studioCommitFence, type StudioAddress, type StudioCommitFence } from "../controller-core.ts";
import { studioInstrumentCost } from "../control-standing.ts";
import { studioArtifactCurrency, studioEvidenceNodes } from "../graph.ts";
import { studioLoopOptionsOf } from "../hold-writer-cutover.ts";
import { STUDIO_INSTRUMENTS, studioInstrumentOnStage } from "../instruments/index.ts";
import { STUDIO_GATE_ACTION_FORMAT, STUDIO_GATE_ACTION_KIND } from "../kind.ts";
import { runStudioGate, StudioDrainRefused } from "../loop.ts";
import { STUDIO_GATE_RELEASE } from "../release-data.ts";
import { studioStageRequiresRenderedGateInputs } from "../rendered-gate-inputs.ts";
import { assertStudioWorkActive, readStudioWorkFence, studioReleaseScope, StudioWorkStopped } from "../resume-hold.ts";
import { loadStudioStageRegistry } from "../stage-registry.ts";
import { editorialRenderFor } from "./renders.ts";

export const STUDIO_CUT_RECHECK_STAGES = ["continuity", "cut-review"] as const;
export type StudioCutRecheckStage = (typeof STUDIO_CUT_RECHECK_STAGES)[number];
export type StudioCutRecheckReason = "not_active" | "not_resumed" | "no_policy" | "not_ready" | "current" | "no_prior_check" | "changed";
export interface StudioCutRecheckOffer { readonly state: "offered" | "busy"; readonly digest: string; readonly line: string }
export interface StudioCutRecheckBody { readonly viewDigest: string; readonly recheckDigest: string }
export interface StudioCutRecheckAnswer { readonly productionId: string; readonly stageId: StudioCutRecheckStage; readonly actionId: string; readonly result: "pass" | "fail" | "env_blocked" }
export type StudioCutRecheckRefusalCode = "not_found" | "not_offered" | "busy" | "view_changed";
export type StudioCutRecheckState =
  | { readonly state: "none"; readonly reason: StudioCutRecheckReason }
  | {
    readonly state: "offered" | "busy"; readonly digest: string; readonly epoch: string; readonly actionId: string;
    readonly bindingDigest: string; readonly priorEvidenceId: string; readonly pendingActionId: string | null;
    readonly productionRevision: number; readonly commit: StudioCommitFence
  };

export const STUDIO_CUT_RECHECK_OWNER = "studio-cut-recheck";
export class StudioCutRecheckRefused extends Error {
  constructor(readonly code: StudioCutRecheckRefusalCode, readonly reason?: StudioCutRecheckReason) { super(code); }
}

export async function readStudioCutRecheck(rt: StudioRuntime, address: StudioAddress, ports: { readonly render?: typeof editorialRenderFor } = {}): Promise<StudioCutRecheckState> {
  const work = await readStudioWorkFence(rt.db, address);
  if (work.state !== "active") return { state: "none", reason: "not_active" };
  if (work.epoch === null) return { state: "none", reason: "not_resumed" };
  const release = rt.release ?? STUDIO_GATE_RELEASE();
  const view = await readStudioProductionView(rt.db, address, release);
  if (!view.state.policy.gates.some((gate) => gate.unitKind === "cut" && gate.gate === "cut_lock" && gate.authorities.includes("instrument"))) return { state: "none", reason: "no_policy" };
  const unit = view.evaluation?.units.find((entry) => entry.unit.id === CUT_UNIT.id);
  const binding = unit?.instrumentBindings.cut_lock?.free;
  if (!binding) return { state: "none", reason: "not_ready" };
  const decision = view.state.artifacts.get("edit-decision");
  if (!decision || !studioArtifactCurrency(view.state, "edit-decision").current
    || (studioStageRequiresRenderedGateInputs("cut") && !studioArtifactCurrency(view.state, "cut-proxy").current)
    || unit?.waiting.cut_lock !== undefined) return { state: "none", reason: "not_ready" };
  const render = await (ports.render ?? editorialRenderFor)(rt.db, address, "cut", decision.revision);
  if (render?.state !== "finished" || !render.outcome?.outputs.some((output) => output.name === "program")
    || !render.inputs.some((input) => input.artifactId === "edit-decision" && input.revision === decision.revision && input.digest === decision.digest)) return { state: "none", reason: "not_ready" };
  const evidence = (view.run?.evidence ?? []).filter((item) => item.unitId === CUT_UNIT.id && item.gate === "cut_lock" && item.authority === "instrument" && item.cost === "free");
  const bindingDigest = studioDigest(binding);
  if (evidence.some((item) => studioDigest(item.binding) === bindingDigest)) return { state: "none", reason: "current" };
  const prior = evidence.findLast((item) => item.instrumentAvailable && (item.result === "pass" || item.result === "fail"));
  if (!prior) return { state: "none", reason: "no_prior_check" };
  const keys = ["artifactDigest", "inputDigest", "rubricDigest", "configDigest", "controlDigest"] as const;
  if (keys.some((key) => prior.binding[key] !== binding[key]) || prior.binding.implementationDigest === binding.implementationDigest) return { state: "none", reason: "changed" };
  const actionId = hostedActionId(address.productionId, `gate/${CUT_UNIT.id}/cut_lock/instrument`, bindingDigest);
  const actions = await outstandingStudioActions(rt.db, address);
  const same = actions.find((action) => action.id === actionId);
  const blockers = actions.some((action) => {
    if (action.id === actionId) return false;
    const payload = action.payload as unknown as StudioGateActionPayload;
    return !(action.status === "pending" && !action.paid && action.kind === STUDIO_GATE_ACTION_KIND && payload?.format === STUDIO_GATE_ACTION_FORMAT && payload.authority === "agent");
  });
  const live = same?.status === "running" && same.expiresAtMs !== null && same.expiresAtMs > (rt.clock ?? Date.now)() - rt.maxClockSkewMs;
  const busy = blockers || (same !== undefined && (live || studioReleaseScope(same, work.epoch) !== null));
  return { state: busy ? "busy" : "offered", digest: studioDigest({ format: "studio-cut-recheck-v1", epoch: work.epoch, prior: prior.evidenceId, binding: bindingDigest }), epoch: work.epoch, actionId, bindingDigest, priorEvidenceId: prior.evidenceId, pendingActionId: same?.id ?? null, productionRevision: view.production.revision, commit: await studioCommitFence(rt.db, address) };
}

export async function readStudioCutRecheckOffer(rt: StudioRuntime, address: StudioAddress, stageId: StudioCutRecheckStage): Promise<StudioCutRecheckOffer | null> {
  const state = await readStudioCutRecheck(rt, address);
  if (state.state === "none") return null;
  const release = rt.release ?? STUDIO_GATE_RELEASE();
  const view = await readStudioProductionView(rt.db, address, release);
  const stage = loadStudioStageRegistry().byId[stageId];
  if (!studioEvidenceNodes(view.state).some((node) => node.unitKind === "cut" && node.gate === "cut_lock" && node.authority === "instrument" && studioInstrumentOnStage(stage, node) && studioInstrumentCost({ node, state: view.state, unit: CUT_UNIT, release, registry: STUDIO_INSTRUMENTS() }) === "free")) return null;
  return { state: state.state, digest: state.digest, line: state.state === "busy" ? "Other work on this production must finish before the cut can be checked again." : "Studio updated the check for this cut. You can run it again at no charge." };
}

export async function recheckStudioCut(rt: StudioRuntime, address: StudioAddress, input: { readonly expectedEpoch: string; readonly recheckDigest: string; readonly ownerFence: (tx: StateTransaction) => Promise<boolean> }): Promise<{ readonly actionId: string; readonly result: "pass" | "fail" | "env_blocked" }> {
  await assertStudioWorkActive(rt.db, address, input.expectedEpoch);
  const before = await studioCommitFence(rt.db, address);
  const state = await readStudioCutRecheck(rt, address);
  if (!sameStudioCommitFence(before, await studioCommitFence(rt.db, address))) throw new StudioCutRecheckRefused("view_changed");
  if (state.state === "none") throw new StudioCutRecheckRefused("not_offered", state.reason);
  if (state.state === "busy") throw new StudioCutRecheckRefused("busy");
  if (state.digest !== input.recheckDigest || state.epoch !== input.expectedEpoch) throw new StudioCutRecheckRefused("view_changed");
  const guard = async (tx: StateTransaction) => {
    if (!await input.ownerFence(tx)) throw new StudioCutRecheckRefused("not_found");
    await assertStudioWorkActive(tx, address, state.epoch);
    if (!sameStudioCommitFence(before, await studioCommitFence(tx, address))) throw new StudioCutRecheckRefused("view_changed");
  };
  const claimGuard = async (tx: StateTransaction) => {
    await guard(tx);
    const action = await tx.get<Action>(hostedActionPath(address.accountId, state.actionId));
    const payload = action?.payload as unknown as StudioGateActionPayload | undefined;
    if (!action || action.productionId !== address.productionId || action.kind !== STUDIO_GATE_ACTION_KIND
      || action.paid || studioReleaseScope(action, state.epoch) !== null
      || payload?.format !== STUDIO_GATE_ACTION_FORMAT || payload.unitId !== CUT_UNIT.id || payload.gate !== "cut_lock"
      || payload.authority !== "instrument" || payload.cost !== "free" || studioDigest(payload.binding) !== state.bindingDigest) {
      throw new StudioCutRecheckRefused("busy");
    }
  };
  let owned = false;
  let actionId = state.actionId;
  const withdraw = async () => {
    if (!owned) return;
    await rt.db.transaction(async (tx) => {
      const production = await tx.get<Production>(hostedProductionPath(address.accountId, address.productionId));
      if (!production || production.status === "completed" || production.status === "cancelled") return;
      try { await assertStudioWorkActive(tx, address, state.epoch); } catch (error) { if (error instanceof StudioWorkStopped) return; throw error; }
      const path = hostedActionPath(address.accountId, actionId);
      const action = await tx.get<Action>(path);
      const payload = action?.payload as unknown as StudioGateActionPayload | undefined;
      if (action?.id === actionId && action.productionId === address.productionId && action.kind === STUDIO_GATE_ACTION_KIND && action.status === "pending" && !action.paid && action.owner === null && action.claimId === null && action.authorizedEpoch === state.epoch && action.releaseHoldId === undefined && payload?.format === STUDIO_GATE_ACTION_FORMAT && payload.binding && studioDigest(payload.binding) === state.bindingDigest) tx.delete(path);
    });
  };
  if (state.pendingActionId === null) {
    const db: StateDatabase = Object.assign(Object.create(rt.db) as StateDatabase, {
      transaction: <T>(body: (tx: StateTransaction) => Promise<T>) => rt.db.transaction(async (tx) => {
        await guard(tx);
        if (await tx.get<Action>(hostedActionPath(address.accountId, state.actionId))) throw new StudioCutRecheckRefused("busy");
        return body(tx);
      })
    });
    try {
      const enqueued = await enqueueStudioGateAction(db, address, { unit: CUT_UNIT, gate: "cut_lock", authority: "instrument", cost: "free" }, { release: rt.release ?? STUDIO_GATE_RELEASE(), ...(rt.clock === undefined ? {} : { clock: rt.clock }), maxClockSkewMs: rt.maxClockSkewMs, expectedEpoch: state.epoch });
      actionId = enqueued.action.id;
      owned = true;
      if (actionId !== state.actionId) { await withdraw(); throw new StudioCutRecheckRefused("view_changed"); }
    } catch (error) {
      if (error instanceof StudioWorkStopped || error instanceof StudioCutRecheckRefused) throw error;
      if (error instanceof StudioControllerRefused || (error instanceof StateConflict && error.message.includes("re-plan required"))) throw new StudioCutRecheckRefused("not_offered", "not_ready");
      if (error instanceof StateConflict) throw new StudioCutRecheckRefused(error.message.includes("outstanding action") || error.message.includes("action is outstanding") ? "busy" : "view_changed");
      throw error;
    }
  }
  const repository = new ProductionRepository(rt.db, address.accountId, { maxClockSkewMs: rt.maxClockSkewMs, ...(rt.clock === undefined ? {} : { clock: rt.clock }) });
  let revision = state.productionRevision;
  let lease: Lease | null = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    const production = await rt.db.get<Production>(hostedProductionPath(address.accountId, address.productionId));
    if (!production) break;
    revision = production.revision;
    try { lease = await repository.claim(address.productionId, actionId, revision, STUDIO_CUT_RECHECK_OWNER, randomUUID(), rt.leaseMs, state.epoch, claimGuard); break; }
    catch (error) {
      if (error instanceof StateConflict && error.message === "action not found") break;
      if (error instanceof StudioCutRecheckRefused || error instanceof StudioWorkStopped) { await withdraw(); throw error; }
      if (!(error instanceof StateConflict) || error.message !== "production revision conflict") throw error;
      if (!sameStudioCommitFence(before, await studioCommitFence(rt.db, address))) { await withdraw(); throw new StudioCutRecheckRefused("view_changed"); }
    }
  }
  if (lease === null) { await withdraw(); throw new StudioCutRecheckRefused("busy"); }
  try {
    const finished = await runStudioGate(rt.db, address, lease, revision, { isProven: rt.isProven, catalog: rt.catalog, measure: rt.measure, editJudge: rt.editJudge, release: rt.release ?? STUDIO_GATE_RELEASE(), clock: rt.clock, leaseMs: rt.leaseMs, maxClockSkewMs: rt.maxClockSkewMs, expectedEpoch: state.epoch, ...studioLoopOptionsOf(rt, address) });
    return { actionId, result: finished.evidence.result };
  } catch (error) {
    if (error instanceof StudioDrainRefused) { await withdraw(); throw new StudioCutRecheckRefused("busy"); }
    throw error;
  }
}
