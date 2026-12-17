import { randomUUID } from "node:crypto";
import { hostedActionId } from "../../controller.ts";
import { hostedAccountKey, hostedActionPath, hostedProductionPath, ProductionRepository, StateConflict, type Action, type Lease, type Production, type StateDatabase, type StateTransaction } from "../../production-state.ts";
import { assertStudioConsentFence, prepareStudioConsentFence, StudioConsentFenceMoved, StudioConsentHeld, type StudioConsentFence } from "../audio/consent-fence.ts";
import { studioRecordingsThrough } from "../audio/recording-gate.ts";
import { CUT_UNIT, studioDigest, type StudioRuntime } from "../contract.ts";
import { enqueueStudioGateAction, readStudioProductionView, StudioControllerRefused } from "../controller.ts";
import { assertStudioLease, outstandingStudioActions, readStudioHead, readStudioPlanPointer, sameStudioCommitFence, studioCommitFence, type StudioAddress } from "../controller-core.ts";
import { studioInstrumentCost } from "../control-standing.ts";
import { studioArtifactCurrency, studioEvidenceNodes } from "../graph.ts";
import { studioLoopOptionsOf } from "../hold-writer-cutover.ts";
import { STUDIO_INSTRUMENTS, studioInstrumentOnStage } from "../instruments/index.ts";
import { parseStudioGateActionPayload } from "../held-gates.ts";
import { STUDIO_GATE_ACTION_KIND } from "../kind.ts";
import { runStudioGate, StudioDrainRefused } from "../loop.ts";
import { STUDIO_GATE_RELEASE } from "../release-data.ts";
import { studioStageRequiresRenderedGateInputs } from "../rendered-gate-inputs.ts";
import { StudioSendCutoff, withStudioSendCutoff } from "../send-cutoff.ts";
import type { StudioMeasurePort } from "../instruments/media/port.ts";
import type { StudioPointer } from "../../../../../core/src/studio/revision.ts";
import { assertStudioWorkActive, readStudioReviewedRelease, readStudioWorkFence, studioReleaseScope, StudioWorkStopped } from "../resume-hold.ts";
import { loadStudioStageRegistry } from "../stage-registry.ts";
import { editorialRenderFor } from "./renders.ts";

export type StudioCutRecheckStage = "continuity" | "cut-review";
export function isStudioCutRecheckStage(stage: string): stage is StudioCutRecheckStage {
  return stage === "continuity" || stage === "cut-review";
}
export type StudioCutRecheckReason = "not_active" | "not_resumed" | "no_policy" | "not_ready" | "current" | "no_prior_check" | "changed";
export interface StudioCutRecheckOffer { readonly state: "offered" | "busy"; readonly digest: string; readonly line: string }
export interface StudioCutRecheckBody { readonly viewDigest: string; readonly recheckDigest: string }
export interface StudioCutRecheckAnswer { readonly productionId: string; readonly stageId: StudioCutRecheckStage; readonly actionId: string; readonly result: "pass" | "fail" | "env_blocked" }
export type StudioCutRecheckRefusalCode = "not_found" | "not_offered" | "busy" | "view_changed";
export type StudioCutRecheckState =
  | { readonly state: "none"; readonly reason: StudioCutRecheckReason }
  | {
    readonly state: "offered" | "busy"; readonly digest: string; readonly epoch: string; readonly actionId: string;
    readonly bindingDigest: string; readonly pendingActionId: string | null;
  };

const STUDIO_CUT_RECHECK_OWNER = "studio-cut-recheck";
export class StudioCutRecheckRefused extends Error {
  constructor(readonly code: StudioCutRecheckRefusalCode, readonly reason?: StudioCutRecheckReason) { super(code); }
}

// The controller lets a free instrument run beside a pending, unpaid agent read.
function blocksRecheck(action: Action, actionId: string): boolean {
  if (action.id === actionId) return false;
  return action.status !== "pending" || action.paid || action.kind !== STUDIO_GATE_ACTION_KIND
    || parseStudioGateActionPayload(action.payload)?.authority !== "agent";
}

type RecheckRead = { readonly state: StudioCutRecheckState; readonly consentMoved?: true; readonly admission?: {
  readonly plan: StudioPointer; readonly headDigest: string; readonly renderDigest: string;
  readonly productionRevision: number; readonly decisionRevision: number; readonly consent: StudioConsentFence; readonly media: boolean;
} };

// A released hold alone is insufficient: gateAuthorized also requires the matching reviewed Resume act.
async function hasReviewedResume(reader: Pick<StateTransaction, "get">, address: StudioAddress, epoch: string): Promise<boolean> {
  try {
    return await readStudioReviewedRelease(reader, address, epoch) !== null;
  } catch (error) {
    if (error instanceof StudioWorkStopped || !(error instanceof StateConflict)) throw error;
    return false;
  }
}

/** Read the same subject used for the offer and retain its admission fences for a request. */
async function readCutRecheck(rt: StudioRuntime, address: StudioAddress, stageId: StudioCutRecheckStage): Promise<RecheckRead> {
  const work = await readStudioWorkFence(rt.db, address);
  if (work.state !== "active") return { state: { state: "none", reason: "not_active" } };
  if (work.epoch === null) return { state: { state: "none", reason: "not_resumed" } };
  const release = rt.release ?? STUDIO_GATE_RELEASE();
  const view = await readStudioProductionView(rt.db, address, release);
  if (view.production.status === "completed" || view.production.status === "cancelled") return { state: { state: "none", reason: "not_active" } };
  if (!view.state.policy.gates.some((gate) => gate.unitKind === "cut" && gate.gate === "cut_lock" && gate.authorities.includes("instrument"))) return { state: { state: "none", reason: "no_policy" } };
  const [head, plan] = await Promise.all([readStudioHead(rt.db, address), readStudioPlanPointer(rt.db, address)]);
  if (!head || !plan || head.planRevision !== plan.revision || head.planDigest !== plan.digest) return { state: { state: "none", reason: "not_ready" } };
  const unit = view.evaluation?.units.find((entry) => entry.unit.id === CUT_UNIT.id);
  const binding = unit?.instrumentBindings.cut_lock?.free;
  if (!binding) return { state: { state: "none", reason: "not_ready" } };
  const decision = view.state.artifacts.get("edit-decision");
  if (!decision || !studioArtifactCurrency(view.state, "edit-decision").current
    || (studioStageRequiresRenderedGateInputs("cut") && !studioArtifactCurrency(view.state, "cut-proxy").current)
    || unit?.waiting.cut_lock !== undefined) return { state: { state: "none", reason: "not_ready" } };
  const stage = loadStudioStageRegistry().byId[stageId];
  const registry = STUDIO_INSTRUMENTS();
  const free = studioEvidenceNodes(view.state).filter((node) => node.unitKind === "cut" && node.gate === "cut_lock"
    && node.authority === "instrument"
    && studioInstrumentCost({ node, state: view.state, unit: CUT_UNIT, release, registry }) === "free");
  if (!free.some((node) => studioInstrumentOnStage(stage, node))) return { state: { state: "none", reason: "not_ready" } };
  const render = await editorialRenderFor(rt.db, address, "cut", decision.revision);
  const program = render?.outcome?.outputs.find((output) => output.name === "program");
  if (render?.state !== "finished" || !program || program.digest !== view.state.artifacts.get("cut-proxy")?.digest
    || !render.inputs.some((input) => input.artifactId === "edit-decision" && input.revision === decision.revision && input.digest === decision.digest)) return { state: { state: "none", reason: "not_ready" } };
  const consent = await prepareStudioConsentFence(rt, address, { refs: [decision], digests: [program.digest] });
  try {
    await rt.db.transaction((tx) => assertStudioConsentFence(tx, address, new Date((rt.clock ?? Date.now)()).toISOString(), consent));
  } catch (error) {
    if (error instanceof StudioConsentHeld) return { state: { state: "none", reason: "not_ready" } };
    if (error instanceof StudioConsentFenceMoved) return { state: { state: "none", reason: "not_ready" }, consentMoved: true };
    throw error;
  }
  const evidence = (view.run?.evidence ?? []).filter((item) => item.unitId === CUT_UNIT.id && item.gate === "cut_lock" && item.authority === "instrument" && item.cost === "free");
  const bindingDigest = studioDigest(binding);
  if (evidence.some((item) => studioDigest(item.binding) === bindingDigest)) return { state: { state: "none", reason: "current" } };
  const prior = evidence.findLast((item) => item.decides !== false && item.instrumentAvailable && (item.result === "pass" || item.result === "fail"));
  if (!prior) return { state: { state: "none", reason: "no_prior_check" } };
  const keys = ["artifactDigest", "inputDigest", "rubricDigest", "configDigest", "controlDigest"] as const;
  if (keys.some((key) => prior.binding[key] !== binding[key]) || prior.binding.implementationDigest === binding.implementationDigest) return { state: { state: "none", reason: "changed" } };
  if (!await hasReviewedResume(rt.db, address, work.epoch)) return { state: { state: "none", reason: "not_ready" } };
  const actionId = hostedActionId(address.productionId, `gate/${CUT_UNIT.id}/cut_lock/instrument`, bindingDigest);
  const actions = await outstandingStudioActions(rt.db, address);
  const same = actions.find((action) => action.id === actionId);
  const blockers = actions.some((action) => blocksRecheck(action, actionId));
  const live = same?.status === "running" && same.expiresAtMs !== null && same.expiresAtMs > (rt.clock ?? Date.now)() - rt.maxClockSkewMs;
  const busy = blockers || (same !== undefined && (live || studioReleaseScope(same, work.epoch) !== null));
  const digest = studioDigest({ format: "studio-cut-recheck-v1", epoch: work.epoch, prior: prior.evidenceId, binding: bindingDigest });
  return {
    state: { state: busy ? "busy" : "offered", digest, epoch: work.epoch, actionId, bindingDigest, pendingActionId: same?.id ?? null },
    admission: { plan, headDigest: studioDigest(head), renderDigest: studioDigest(render), productionRevision: view.production.revision, decisionRevision: decision.revision, consent,
      media: free.some((node) => registry[node.instrument]?.kind === "media") },
  };
}

/** Check the same stage, release and subject for both the offer and the owner's request. */
export async function readStudioCutRecheck(rt: StudioRuntime, address: StudioAddress, stageId: StudioCutRecheckStage = "cut-review"): Promise<StudioCutRecheckState> {
  return (await readCutRecheck(rt, address, stageId)).state;
}

export async function readStudioCutRecheckOffer(rt: StudioRuntime, address: StudioAddress, stageId: StudioCutRecheckStage): Promise<StudioCutRecheckOffer | null> {
  const state = await readStudioCutRecheck(rt, address, stageId);
  if (state.state === "none") return null;
  return { state: state.state, digest: state.digest, line: state.state === "busy" ? "Other work on this production must finish before the cut can be checked again." : "Studio updated the check for this cut. You can run it again at no charge." };
}

/** Carry the admitted read through the inspection port, including its last send boundary. */
function cutRecheckMeasure(port: StudioMeasurePort, db: StateDatabase, clock: () => number, held: (reader: Pick<StateTransaction, "get">) => Promise<void>): { port: StudioMeasurePort; stopped: () => unknown } {
  let stop: unknown;
  const admit = async (reader: Pick<StateTransaction, "get">) => {
    try { await held(reader); }
    catch (error) { stop ??= error; throw new StudioSendCutoff(); }
  };
  return {
    stopped: () => stop,
    port: {
      ...port,
      async measure(request) {
        if (stop !== undefined) throw new StudioSendCutoff();
        if (request.judge !== null) {
          stop = new StudioCutRecheckRefused("not_offered", "not_ready");
          throw new StudioSendCutoff();
        }
        await db.transaction(admit);
        return withStudioSendCutoff({ untilMs: Number.POSITIVE_INFINITY, clock, admit }, () => port.measure(request));
      },
    },
  };
}

export async function recheckStudioCut(rt: StudioRuntime, address: StudioAddress, input: {
  readonly stageId: StudioCutRecheckStage;
  readonly expectedEpoch: string;
  readonly recheckDigest: string;
  readonly ownerFence: (tx: StateTransaction) => Promise<boolean>;
}): Promise<Pick<StudioCutRecheckAnswer, "actionId" | "result">> {
  await assertStudioWorkActive(rt.db, address, input.expectedEpoch);
  const before = await studioCommitFence(rt.db, address);
  const planBefore = await readStudioPlanPointer(rt.db, address);
  const read = await readCutRecheck(rt, address, input.stageId);
  await assertStudioWorkActive(rt.db, address, input.expectedEpoch);
  if (!sameStudioCommitFence(before, await studioCommitFence(rt.db, address))
    || studioDigest(planBefore) !== studioDigest(await readStudioPlanPointer(rt.db, address)) || read.consentMoved) throw new StudioCutRecheckRefused("view_changed");
  const state = read.state;
  if (state.state === "none") throw new StudioCutRecheckRefused("not_offered", state.reason);
  if (state.state === "busy") throw new StudioCutRecheckRefused("busy");
  if (state.digest !== input.recheckDigest || state.epoch !== input.expectedEpoch) throw new StudioCutRecheckRefused("view_changed");
  const admitted = read.admission;
  if (!admitted || studioDigest(planBefore) !== studioDigest(admitted.plan)) throw new StudioCutRecheckRefused("view_changed");
  const clock = rt.clock ?? Date.now;
  let claim: { lease: Lease; revision: number } | undefined;
  let claimFingerprint: string | undefined;
  let expectedRevision = admitted.productionRevision;
  const admit = async (reader: Pick<StateTransaction, "get">, phase: "enqueue" | "claim" | "run" | "send") => {
    if (phase !== "send" && !await input.ownerFence(reader as StateTransaction)) throw new StudioCutRecheckRefused("not_found");
    if (phase === "enqueue" || phase === "claim") {
      if (!await hasReviewedResume(reader, address, state.epoch)) throw new StudioCutRecheckRefused("not_offered", "not_ready");
    } else {
      await assertStudioWorkActive(reader, address, state.epoch);
    }
    if (!sameStudioCommitFence(before, await studioCommitFence(reader, address))) throw new StudioCutRecheckRefused("view_changed");
    const plan = await readStudioPlanPointer(reader, address);
    if (studioDigest(plan) !== studioDigest(admitted.plan)) throw new StudioCutRecheckRefused("view_changed");
    const head = await readStudioHead(reader, address);
    if (!head || !plan || head.planRevision !== plan.revision || head.planDigest !== plan.digest) throw new StudioCutRecheckRefused("not_offered", "not_ready");
    if (studioDigest(head) !== admitted.headDigest) throw new StudioCutRecheckRefused("view_changed");
    if (studioDigest(await editorialRenderFor(reader, address, "cut", admitted.decisionRevision)) !== admitted.renderDigest) throw new StudioCutRecheckRefused("view_changed");
    try { await assertStudioConsentFence(reader, address, new Date(clock()).toISOString(), admitted.consent); }
    catch (error) {
      if (error instanceof StudioConsentHeld) throw new StudioCutRecheckRefused("not_offered", "not_ready");
      if (error instanceof StudioConsentFenceMoved) throw new StudioCutRecheckRefused("view_changed");
      throw error;
    }
    if (phase === "enqueue" || phase === "claim") {
      const current = await (reader as StateTransaction).queryOutstandingActions?.(hostedAccountKey(address.accountId), address.productionId);
      if (!current || current.some((action) => blocksRecheck(action, state.actionId))) throw new StudioCutRecheckRefused("busy");
      if (phase === "enqueue" && await reader.get<Action>(hostedActionPath(address.accountId, state.actionId))) throw new StudioCutRecheckRefused("busy");
      const production = await reader.get<Production>(hostedProductionPath(address.accountId, address.productionId));
      if (!production || production.revision !== expectedRevision || production.status === "completed" || production.status === "cancelled") throw new StudioCutRecheckRefused("view_changed");
    } else {
      if (!claim) throw new StudioCutRecheckRefused("busy");
      const production = await reader.get<Production>(hostedProductionPath(address.accountId, address.productionId));
      if (!production || production.revision !== claim.revision || production.status === "completed" || production.status === "cancelled") throw new StudioCutRecheckRefused("view_changed");
      const action = await reader.get<Action>(hostedActionPath(address.accountId, claim.lease.actionId));
      try { assertStudioLease(action, claim.lease, address.productionId, clock(), rt.maxClockSkewMs); }
      catch (error) {
        if (error instanceof StateConflict) throw new StudioCutRecheckRefused("busy");
        throw error;
      }
    }
  };
  const claimGuard = async (tx: StateTransaction) => {
    await admit(tx, "claim");
    const action = await tx.get<Action>(hostedActionPath(address.accountId, state.actionId));
    const payload = parseStudioGateActionPayload(action?.payload);
    if (!action || action.id !== state.actionId || action.productionId !== address.productionId || action.kind !== STUDIO_GATE_ACTION_KIND
      || action.paid || studioReleaseScope(action, state.epoch) !== null || payload?.shotAcceptance !== undefined
      || payload?.unitId !== CUT_UNIT.id || payload.gate !== "cut_lock"
      || payload.authority !== "instrument" || payload.cost !== "free" || studioDigest(payload.binding) !== state.bindingDigest) {
      throw new StudioCutRecheckRefused("busy");
    }
    claimFingerprint = action.fingerprint;
  };
  let created: Action | undefined;
  const actionId = state.actionId;
  const withdraw = async (claimEpoch = 0) => {
    const owned = created;
    if (!owned) return;
    await rt.db.transaction(async (tx) => {
      const production = await tx.get<Production>(hostedProductionPath(address.accountId, address.productionId));
      if (!production || production.status === "completed" || production.status === "cancelled") return;
      try { await assertStudioWorkActive(tx, address, state.epoch); } catch (error) { if (error instanceof StudioWorkStopped) return; throw error; }
      const path = hostedActionPath(address.accountId, owned.id);
      const action = await tx.get<Action>(path);
      if (action?.id === owned.id && action.fingerprint === owned.fingerprint && action.epoch === claimEpoch
        && action.productionId === address.productionId && action.kind === STUDIO_GATE_ACTION_KIND
        && action.status === "pending" && !action.paid && action.owner === null && action.claimId === null
        && action.authorizedEpoch === state.epoch && action.releaseHoldId === undefined) tx.delete(path);
    });
  };
  if (state.pendingActionId === null) {
    const db = studioRecordingsThrough<StateDatabase>({
      get: rt.db.get.bind(rt.db), listActions: rt.db.listActions.bind(rt.db),
      transaction: <T>(body: (tx: StateTransaction) => Promise<T>) => rt.db.transaction(async (tx) => {
        await admit(tx, "enqueue");
        return body(tx);
      })
    }, rt.db);
    try {
      const enqueued = await enqueueStudioGateAction(db, address, { unit: CUT_UNIT, gate: "cut_lock", authority: "instrument", cost: "free" }, {
        release: rt.release ?? STUDIO_GATE_RELEASE(), ...(rt.clock === undefined ? {} : { clock: rt.clock }),
        maxClockSkewMs: rt.maxClockSkewMs, expectedEpoch: state.epoch,
      });
      created = enqueued.action;
      expectedRevision = enqueued.production.revision;
      if (created.id !== actionId) { await withdraw(); throw new StudioCutRecheckRefused("view_changed"); }
    } catch (error) {
      if (error instanceof StudioWorkStopped || error instanceof StudioCutRecheckRefused) throw error;
      if (error instanceof StudioControllerRefused || (error instanceof StateConflict && error.message.includes("re-plan required"))) throw new StudioCutRecheckRefused("not_offered", "not_ready");
      if (error instanceof StateConflict) throw new StudioCutRecheckRefused(error.message.includes("outstanding action") || error.message.includes("action is outstanding") ? "busy" : "view_changed");
      throw error;
    }
  }
  const repository = new ProductionRepository(rt.db, address.accountId, { maxClockSkewMs: rt.maxClockSkewMs, ...(rt.clock === undefined ? {} : { clock: rt.clock }) });
  for (let attempt = 0; attempt < 3; attempt++) {
    const production = await rt.db.get<Production>(hostedProductionPath(address.accountId, address.productionId));
    if (!production) break;
    try {
      const leaseMs = rt.leaseMs + (admitted.media ? rt.measure?.deadlineMs ?? 0 : 0);
      const lease = await repository.claim(address.productionId, actionId, production.revision, STUDIO_CUT_RECHECK_OWNER, randomUUID(), leaseMs, state.epoch, claimGuard);
      if (lease) claim = { lease, revision: production.revision };
      break;
    } catch (error) {
      if (error instanceof StateConflict && error.message === "action not found") break;
      if (error instanceof StudioCutRecheckRefused || error instanceof StudioWorkStopped) { await withdraw(); throw error; }
      if (!(error instanceof StateConflict) || error.message !== "production revision conflict") { await withdraw(); throw error; }
      if (!sameStudioCommitFence(before, await studioCommitFence(rt.db, address))) { await withdraw(); throw new StudioCutRecheckRefused("view_changed"); }
    }
  }
  if (!claim) { await withdraw(); throw new StudioCutRecheckRefused("busy"); }
  const { lease, revision } = claim;
  const settle = async () => rt.db.transaction(async (tx) => {
    const production = await tx.get<Production>(hostedProductionPath(address.accountId, address.productionId));
    if (!production || production.status === "completed" || production.status === "cancelled") return;
    try { await assertStudioWorkActive(tx, address, lease.workEpoch ?? null); }
    catch (error) { if (error instanceof StudioWorkStopped) return; throw error; }
    const path = hostedActionPath(address.accountId, actionId);
    const action = await tx.get<Action>(path);
    if (!action || action.productionId !== address.productionId || action.paid || action.fingerprint !== claimFingerprint
      || action.epoch !== lease.epoch || (action.workEpoch ?? null) !== (lease.workEpoch ?? null)) return;
    const ours = action.status === "running" && action.owner === lease.owner && action.claimId === lease.claimId;
    const released = action.status === "pending" && action.owner === null && action.claimId === null;
    if (!ours && !released) return;
    if (created && action.fingerprint === created.fingerprint && action.authorizedEpoch === state.epoch && action.releaseHoldId === undefined) tx.delete(path);
    else tx.set(path, { ...action, status: "pending", owner: null, claimId: null, expiresAtMs: null });
  });
  const measured = rt.measure === undefined ? undefined : cutRecheckMeasure(rt.measure, rt.db, clock, (reader) => admit(reader, "send"));
  const runDb = studioRecordingsThrough<StateDatabase>({
    get: rt.db.get.bind(rt.db), listActions: rt.db.listActions.bind(rt.db),
    transaction: <T>(body: (tx: StateTransaction) => Promise<T>) => rt.db.transaction(async (tx) => { await admit(tx, "run"); return body(tx); }),
  }, rt.db);
  try {
    await rt.db.transaction((tx) => admit(tx, "run"));
    const finished = await runStudioGate(runDb, address, lease, revision, {
      isProven: rt.isProven, catalog: rt.catalog, measure: measured?.port, editJudge: rt.editJudge,
      release: rt.release ?? STUDIO_GATE_RELEASE(), clock: rt.clock, leaseMs: rt.leaseMs,
      maxClockSkewMs: rt.maxClockSkewMs, expectedEpoch: state.epoch, ...studioLoopOptionsOf(rt, address),
    });
    return { actionId, result: finished.evidence.result };
  } catch (error) {
    let reason: unknown = measured?.stopped() ?? error;
    if (!(reason instanceof StudioWorkStopped) && !(reason instanceof StudioCutRecheckRefused) && !(reason instanceof StudioDrainRefused)) {
      try { await rt.db.transaction((tx) => admit(tx, "run")); }
      catch (admissionError) { reason = admissionError; }
    }
    await settle();
    if (reason instanceof StudioDrainRefused) throw new StudioCutRecheckRefused("busy");
    throw reason;
  }
}
