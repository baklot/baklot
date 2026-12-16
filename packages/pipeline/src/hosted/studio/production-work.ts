/**
 * The production driver (L-PROD P2, reconcile K19). After every act and every finished piece of work it reads the
 * production once, decides what is due, and does the one thing that is due next: lock intent, check a still or a take,
 * make a still or a take, or open a round for a person.
 *
 * Rules the driver keeps (04 section 4.2):
 * - Nothing is written when nothing is due, so a repeated or concurrent call is harmless.
 * - It never starts paid work no person's act covers. A still starts only once the stage's inputs are accepted (the
 *   screening is one of them), a take only from a still a person approved, a repair or another take only inside the
 *   attempts of its context, and a pinned model only from a decision with a passkey.
 * - The engine is serial: it stops at the first step that writes an outbox action. The next finished action brings the next
 *   call, so each step is made after the one before it has settled.
 * - A step that cannot proceed writes nothing and says why.
 *
 * Imported by the server that installs the port and by tests. The front door reaches it only through `rt.production`, so
 * the engine that admits and sends stays off the front door's import closure.
 */
import type { StatusReasonCode } from "../../../../core/src/studio/common.ts";
import { validateStudioSourceLedger } from "../../../../core/src/studio/source-ledger.ts";
import { hostedProductionPath, StateConflict, type Action } from "../production-state.ts";
import { studioAgentInputAccepted, studioAgentRequiredInputs, studioAgentStageScope } from "./agent-context.ts";
import { readStudioEscalationApplied } from "./applied-escalations.ts";
import { studioRepairSteering } from "./check-words.ts";
import { applyStudioEscalationOutcome, StudioEscalationInFlight, StudioEscalationRefused, studioEscalationConsentAuthority } from "./escalation.ts";
import { readStudioCommission } from "./commission-store.ts";
import { AUDIO_UNIT, shotUnit, studioDigest, studioProduceRefs, studioSubjectKey, INTENT_UNIT, type StudioGenerationAuthority, type StudioRunValue, type StudioRuntime, type StudioUnitRef } from "./contract.ts";
import { enqueueStudioGateAction, unitViewOf } from "./controller.ts";
import { outstandingStudioActions, studioSerializingAmong, StudioControllerRefused, type StudioAddress } from "./controller-core.ts";
import { enqueueStudioGeneration } from "./generation.ts";
import { studioApprovedShotStudy } from "./graph.ts";
import { lockStudioIntent, resolveStudioUnits } from "./lock.ts";
import { advanceStudio, gateAuthorized } from "./loop.ts";
import { studioLoopOptionsOf } from "./hold-writer-cutover.ts";
import type { StudioProductionAct, StudioProductionBlocker, StudioProductionPort, StudioProductionStepResult } from "./production-ports.ts";
import { parseStudioGateActionPayload } from "./held-gates.ts";
import { STUDIO_GATE_ACTION_KIND, STUDIO_GENERATE_ACTION_KIND, STUDIO_MEDIA_ACTION_KIND } from "./kind.ts";
import { coverageKey, studioActCoverage, studioActUsedOnStep, studioAttemptHeld, studioPersonsAct, studioRetryNamesHold } from "./production-authority.ts";
import { studioShotStepBudget } from "./production-price.ts";
import { studioShotWork } from "./production-starts.ts";
import { candidateAwaitsReview, readStudioProductionRead, stillRejectedByRound, type StudioProductionRead, type StudioProductionShotRead } from "./production-read.ts";
import { studioStillRoundStage, studioTakeRoundStage } from "./production-rounds.ts";
import { buildStudioSourceLedger, renderStudioReel, requestStudioReelReviewMedia, StudioReelUnavailable, type StudioReelStage } from "./reels.ts";
import { stepStudioAudio } from "./production-audio-work.ts";
import { claimStudioLoopRequest, publishStudioLoop, readStudioLoopAnswer, recordStudioLoopAnswer, releaseStudioLoopClaim, STUDIO_LOOP_ANSWER_FORMAT, STUDIO_LOOP_GUARANTEE } from "./production-loop.ts";
import { STUDIO_AUDIO_STAGES, studioAudioUnitsOf, type StudioAudioStage } from "./production-audio-read.ts";
import { readStudioLipSyncNeeds, stepStudioLipSync } from "./production-lipsync.ts";
import { readStudioRequestedUnits, readStudioTakeAsks, studioAudioReviseUnits, studioSteeringLines, type StudioRevisedUnit } from "./production-revise.ts";
import { makeStudioTransformTake, type StudioEscalationTransform } from "./production-transforms.ts";
import { extractStudioPassageStill, passageStillSource, STUDIO_PASSAGE_STILL_WAITS, type StudioPassageStillMade, type StudioPassageStillSource } from "./joins/passage-stills.ts";
import { STUDIO_GATE_RELEASE } from "./release-data.ts";
import { readStudioWorkFence, StudioWorkStopped } from "./resume-hold.ts";
import { isStaleRoundRead, openStudioRound, roundReadOf, StudioRoundRefused } from "./rounds.ts";
import { studioCurrentVersion, type StudioReviewState } from "./review.ts";
import { loadStageBindingSource, readStageCalls, stageBindingFrom } from "./stage-calls.ts";
import { effectiveStageDefinition, loadStudioStageRegistry } from "./stage-registry.ts";
import type { StudioReads } from "./views.ts";
import { studioActionAdmitted } from "./work-index.ts";

/** What the process may replace. Nothing here widens what the driver may start. */
export interface StudioProductionDeps {
  /** The most steps one call may take before it yields. The next act or finished action continues. */
  readonly maxSteps?: number;
  /**
   * Runs the free instrument actions the driver has just enqueued. The default is the studio loop, which runs every
   * outstanding instrument action of the production. A test that has no registered check for a gate stands in here.
   */
  readonly runGates?: (rt: StudioRuntime, address: StudioAddress, epoch: string | null) => Promise<void>;
  /** Makes the take of a held still or licensed footage. The default runs the tool commands through the render port. */
  readonly transform?: StudioEscalationTransform;
  /** What makes a stage's reel, its review copy and the source ledger. The default runs the render commands in this process. */
  readonly reels?: StudioProductionReels;
  /** Cuts the still of a later segment of a stitched passage from the previous segment's accepted take. The default runs the declared worker command. */
  readonly passageStill?: (rt: StudioRuntime, address: StudioAddress, shotId: string, expectedEpoch: string | null) => Promise<StudioPassageStillMade>;
}

/** The three things step 8 asks of the render worker, apart so a test can stand in for the worker. */
export interface StudioProductionReels {
  /** Renders the stage's reel when its inputs moved. `current` says a reel that holds the current media already exists. */
  readonly render: (rt: StudioRuntime, address: StudioAddress, stage: StudioReelStage, epoch: string | null) => Promise<{ readonly kind: "made" | "current" }>;
  /** Queues the stage's review copy. `started` is false when it was queued before. */
  readonly review: (rt: StudioRuntime, address: StudioAddress, stage: StudioReelStage, epoch: string | null, reviewStage?: StudioReelStage | "shot-review") => Promise<{ readonly started: boolean }>;
  readonly ledger: (rt: StudioRuntime, address: StudioAddress, epoch: string | null) => Promise<void>;
}

const RENDER_IN_PROCESS: StudioProductionReels = {
  render: async (rt, address, stage, epoch) => ({ kind: (await renderStudioReel(rt, address, stage, epoch)).kind }),
  review: async (rt, address, stage, epoch, reviewStage) => ({ started: (await requestStudioReelReviewMedia(rt, address, stage, epoch, undefined, reviewStage)).started }),
  ledger: async (rt, address, epoch) => { await buildStudioSourceLedger(rt, address, epoch); },
};

const MAX_STEPS = 32;

type Held = StudioProductionStepResult["held"][number];
type Mutable<T> = { -readonly [K in keyof T]: T[K] };
type Result = Mutable<{ enqueued: string[]; opened: string[]; held: Held[]; waiting?: true }>;

interface Context {
  readonly rt: StudioRuntime;
  readonly address: StudioAddress;
  readonly act: StudioProductionAct;
  readonly deps: StudioProductionDeps;
  readonly reads: StudioReads;
  readonly epoch: string | null;
  readonly result: Result;
  /** What the act covers, read once for the read it was asked about. */
  coverage?: { readonly read: StudioProductionRead; readonly covered: Promise<ReadonlySet<string>> };
}

/** The most free checks one delivery runs through before it hands the production back to the next act or the sweep. */
const MAX_CONTINUATIONS = 64;

/**
 * The port a server installs on its runtime. A call that ran a free check ends there (K19: one outbox write each), and a finished
 * check is finished work: nothing else brings the next call in this process, so the port delivers it under the same act, one call at
 * a time. The act that authorizes a retry is carried, so a check that comes first never strands the call a person made. A call that
 * could not look at the production (`waiting`) says so, and the server keeps the act it was delivered for.
 */
export function createStudioProductionPort(deps: StudioProductionDeps = {}): StudioProductionPort {
  return {
    afterAct: async (rt, address, act) => {
      let step = await advanceStudioProduction(rt, address, act, deps);
      const total: Result = { enqueued: [...step.enqueued], opened: [...step.opened], held: [...step.held] };
      for (let continuation = 0; continuation < MAX_CONTINUATIONS && step.enqueued.length === 0 && step.opened.at(-1)?.startsWith("gate:") === true; continuation += 1) {
        step = await advanceStudioProduction(rt, address, act, deps);
        total.enqueued.push(...step.enqueued);
        total.opened.push(...step.opened);
        for (const item of step.held) if (!total.held.some((seen) => seen.unit === item.unit && seen.reason === item.reason && seen.detail === item.detail)) total.held.push(item);
      }
      return step.waiting === true ? { ...total, waiting: true } : total;
    },
    blocker: (rt, address) => studioProductionBlocker(rt, address),
  };
}

function hold(ctx: Context, unit: string, reason: StatusReasonCode, detail: string): void {
  if (!ctx.result.held.some((item) => item.unit === unit && item.reason === reason && item.detail === detail)) ctx.result.held.push({ unit, reason, detail });
}

function leaseOptions(ctx: Context) {
  return { release: ctx.reads.release, clock: ctx.rt.clock ?? Date.now, maxClockSkewMs: ctx.rt.maxClockSkewMs, expectedEpoch: ctx.epoch };
}

const hasArtifact = (entry: StudioProductionShotRead["approvedStill"]): boolean => entry !== null && "artifactId" in entry;

/** The newest attempt of a shot's still or take, or null. */
function lastAttempt(run: StudioRunValue, unitId: string, kind: "still" | "take") {
  return (run.attempts ?? []).filter((item) => item.unitId === unitId && item.kind === kind).at(-1) ?? null;
}

/** The `<shot>:<still|take>` keys the act the call carries covers, read once for the read of the production it was asked about. */
function coveredBy(ctx: Context, read: StudioProductionRead, authority: StudioGenerationAuthority): Promise<ReadonlySet<string>> {
  if (ctx.coverage?.read !== read) ctx.coverage = { read, covered: studioActCoverage(ctx.rt.db, ctx.address, read.view.review, authority) };
  return ctx.coverage.covered;
}

/**
 * A step that ended held or unsent is retried only by an act whose call or decision names this shot and this kind of spend
 * (production-authority.ts). Finished work, an agent request, and a call that starts no such spend cover nothing: nothing
 * established consent for the retry.
 */
async function retryBlocked(ctx: Context, read: StudioProductionRead, shotId: string, kind: "still" | "take"): Promise<boolean> {
  const last = lastAttempt(read.view.run!, shotUnit(shotId).id, kind);
  if (last === null || !studioAttemptHeld(last)) return false;
  const authority = authorityOf(ctx.act);
  // A Try again covers the hold the person saw, under the inputs the person saw. An act covers one try of a step, however often it is
  // delivered (the journal delivers at least once) and however many attempts a newer act made since: any attempt of this step that ran
  // under it has used it, and only a new act covers the next try. A new call has a new id, a new Try again a new hold or new inputs.
  const inputDigest = read.shots.find((item) => item.shot.id === shotId)?.attempts?.[kind].inputDigest ?? null;
  if (!studioRetryNamesHold(authority, read.view.run!, shotId, kind, inputDigest)) return true;
  if (studioActUsedOnStep(read.view.run!, shotId, kind, authority)) return true;
  return !(await coveredBy(ctx, read, authority)).has(coverageKey(shotId, kind));
}

/** The act the driver ran under, as the generation it queues records it. Finished work goes on under the act its generation ran under. */
function authorityOf(act: StudioProductionAct): StudioGenerationAuthority {
  switch (act.kind) {
    case "stage_call": return { kind: "stage_call", stageId: act.stageId, callId: act.callId };
    case "decision": return { kind: "decision", stageId: act.stageId, decisionIds: [...act.decisionIds] };
    case "retry": return { kind: "retry", stageId: act.stageId, retryId: act.retryId };
    case "agent_request": return { kind: "agent_request", stageId: act.stageId, candidateId: act.candidateId };
    case "work_finished": return act.covering ?? { kind: "work_finished" };
  }
}

/**
 * The authority a generation of this shot's still or take is queued under. A Try again is the owner's call on one step, and its record names
 * the shot and the kind: it is recorded on that step, repairs of it included, and on nothing else. What the call goes on to make beyond
 * it (another shot's first try, the take a retried still leads to) is the production's own work, queued as finished work, never under an
 * id the person pressed for another step. Any other act is carried as it was.
 */
async function authorityFor(ctx: Context, read: StudioProductionRead, shotId: string, kind: "still" | "take"): Promise<StudioGenerationAuthority> {
  const authority = authorityOf(ctx.act);
  if (authority.kind !== "retry") return authority;
  return (await coveredBy(ctx, read, authority)).has(coverageKey(shotId, kind)) ? authority : { kind: "work_finished" };
}

/** The instrument groups of one gate that have no evidence on their live binding. Judged groups spend, so they are left out. */
function missingFreeGroup(read: StudioProductionRead, unitId: string, gate: string): boolean {
  const view = read.view;
  const binding = view.evaluation?.units.find((item) => item.unit.id === unitId)?.instrumentBindings[gate]?.free;
  if (binding === undefined || view.run === null) return false;
  const key = studioDigest(binding);
  return !view.run.evidence.some((item) => item.unitId === unitId && item.gate === gate && item.authority === "instrument" && (item.cost ?? "free") === "free" && studioDigest(item.binding) === key);
}

/** Whether every input stage of one stage is accepted under its current binding, as an agent read is claimed. */
async function inputsAccepted(ctx: Context, read: StudioProductionRead, stageId: "sources" | "takes" | "shot-review" | StudioAudioStage): Promise<boolean> {
  const { rt, address } = ctx;
  const intent = read.view.evaluation === null ? undefined : unitViewOf(read.view.evaluation.graph, INTENT_UNIT.id);
  try {
    const registry = loadStudioStageRegistry();
    const source = await loadStageBindingSource(rt.db, address, ctx.reads.release);
    const [view, commission] = await Promise.all([source.productionView(), readStudioCommission(rt.db, address)]);
    const scope = studioAgentStageScope(source, view.state, commission);
    const stage = effectiveStageDefinition(registry, stageId, scope).definition;
    for (const id of studioAgentRequiredInputs(stage)) {
      const input = effectiveStageDefinition(registry, id, scope);
      if (input.notApplicable !== null) continue;
      // The screening is decided on the intent gate's binding, so its acceptance is that gate having passed.
      if (input.definition.decision?.gate === "screening") {
        if (intent?.gates.find((gate) => gate.id === "screening")?.status !== "passed") return false;
        continue;
      }
      const binding = await stageBindingFrom(rt.db, address, source, input.definition, scope);
      const calls = await readStageCalls(rt.db, address, id);
      if (!studioAgentInputAccepted(input.definition, binding, calls, view)) return false;
    }
    return true;
  } catch (error) {
    if (error instanceof StateConflict || error instanceof StudioControllerRefused) return false;
    throw error;
  }
}

/** The still is in a round that has no decision on it yet. */
function stillInOpenRound(review: StudioReviewState, shotId: string, stillDigest: string): boolean {
  const record = studioCurrentVersion(review, "still", { kind: "shot", shotId });
  if (record === null) return false;
  const judged = record.version.round?.items.some((item) => item.shotId === shotId && "stillDigest" in item && item.stillDigest === stillDigest) ?? false;
  return judged && !record.decisions.some((decision) => decision.subject.kind === "shot" && decision.subject.shotId === shotId);
}

/** The note a person sent this take back with, or null while no round of takes holds a reject on it. */
function takeRejectNote(review: StudioReviewState, shotId: string, takeDigest: string): string | null {
  for (const record of review.versions) {
    if (record.version.stage !== "take") continue;
    if (!(record.version.round?.items.some((item) => item.shotId === shotId && "takeDigest" in item && item.takeDigest === takeDigest) ?? false)) continue;
    const reject = record.decisions.find((decision) => decision.decision === "reject" && decision.subject.kind === "shot" && decision.subject.shotId === shotId);
    if (reject !== undefined) return reject.reason ?? null;
  }
  return null;
}

/** The take is in a round that has no decision on it yet. */
function takeInOpenRound(review: StudioReviewState, shotId: string, takeDigest: string): boolean {
  const record = studioCurrentVersion(review, "take", { kind: "shot", shotId });
  if (record === null) return false;
  const judged = record.version.round?.items.some((item) => item.shotId === shotId && "takeDigest" in item && item.takeDigest === takeDigest) ?? false;
  return judged && !record.decisions.some((decision) => decision.subject.kind === "shot" && decision.subject.shotId === shotId);
}

async function runGates(ctx: Context): Promise<void> {
  if (ctx.deps.runGates !== undefined) return ctx.deps.runGates(ctx.rt, ctx.address, ctx.epoch);
  const { rt } = ctx;
  await advanceStudio(rt.db, ctx.address, {
    isProven: rt.isProven, catalog: rt.catalog, measure: rt.measure, clock: rt.clock, release: ctx.reads.release,
    leaseMs: rt.leaseMs, maxClockSkewMs: rt.maxClockSkewMs, expectedEpoch: ctx.epoch, ...studioLoopOptionsOf(rt, ctx.address),
  });
}

/** Step 1: lock intent once every intent gate has passed, and resolve the produce units whose gates have all passed. */
async function stepLock(ctx: Context, read: StudioProductionRead): Promise<boolean> {
  const { view, plan } = read;
  const audio = view.state.medium === "audio" && view.state.audioPlan?.ok === true;
  if (view.run === null || view.evaluation === null || (plan === null && !audio)) return false;
  const graph = view.evaluation.graph;
  const intent = unitViewOf(graph, INTENT_UNIT.id);
  const gatesPassed = intent !== undefined && intent.gates.length > 0 && intent.gates.every((gate) => gate.status === "passed");
  if (gatesPassed) {
    const locked = graph.stations.find((station) => station.id === "intent")?.status === "passed" && intent.status === "passed"
      && (!audio || view.run.run.stations.find((station) => station.slug === "intent")?.status === "locked");
    const have = new Set((view.run.run.stations.find((station) => station.slug === "produce")?.units ?? []).map((unit) => unit.id));
    const wanted = audio ? ["audio", "cut"] : studioProduceRefs(view.state).filter((ref) => ref.kind === "shot" || ref.kind === "passage" || ref.kind === "bridge").map((ref) => ref.id);
    const joined = (id: string): boolean => id.startsWith("shot/") || id.startsWith("passage/") || id.startsWith("bridge/");
    const reconciled = wanted.every((id) => have.has(id)) && [...have].every((id) => audio ? wanted.includes(id) : !joined(id) || wanted.includes(id));
    if (!locked || !reconciled) {
      try {
        await lockStudioIntent(ctx.rt.db, ctx.address, { ...leaseOptions(ctx) });
        return true;
      } catch (error) {
        if (!(error instanceof StudioControllerRefused)) throw error;
        hold(ctx, "intent", "not_started", error.message);
        return false;
      }
    }
  }
  if (audio) {
    // A sound-only production's one unit to resolve is its audio unit, once its checks have passed on the recordings.
    const judged = unitViewOf(graph, AUDIO_UNIT.id);
    if (judged === undefined || judged.gates.length === 0 || judged.gates.some((gate) => gate.status !== "passed") || judged.status === "passed") return false;
    return (await resolveStudioUnits(ctx.rt.db, ctx.address, { ...leaseOptions(ctx) })).units.length > 0;
  }
  if (plan === null) return false;
  // A passage or a bridge resolves as a shot does, once every one of its gates has passed on the current binding.
  const resolvable = studioProduceRefs(view.state).some((ref) => {
    if (ref.kind !== "shot" && ref.kind !== "passage" && ref.kind !== "bridge") return false;
    const judged = unitViewOf(graph, ref.id);
    return judged !== undefined && judged.gates.length > 0 && judged.gates.every((gate) => gate.status === "passed") && judged.status !== "passed";
  });
  if (!resolvable) return false;
  const resolved = await resolveStudioUnits(ctx.rt.db, ctx.address, { ...leaseOptions(ctx) });
  return resolved.units.length > 0;
}

/**
 * Step 2: apply each escalation decision a person recorded and nobody applied yet. A model choice pins the shot's route and
 * opens a fresh budget; nothing is sent here. Only the current decision of a shot is applied, and the ceiling its passkey
 * answered is the one the choice may spend.
 */
async function stepOutcomes(ctx: Context, read: StudioProductionRead): Promise<boolean> {
  let applied = false;
  const head = read.view.review.head;
  for (const record of read.view.review.versions) {
    for (const decision of record.decisions) {
      if (decision.stage !== "escalation" || decision.subject.kind !== "shot" || decision.outcome === undefined) continue;
      if (head?.current[studioSubjectKey("escalation", decision.subject)] !== decision.version) continue;
      if (await readStudioEscalationApplied(ctx.rt.db, ctx.address, decision.id) !== null) continue;
      try {
        await applyStudioEscalationOutcome(ctx.rt, ctx.address, decision.id, { reads: ctx.reads, assertApprovedChoice: studioEscalationConsentAuthority(ctx.address), transform: ctx.deps.transform ?? makeStudioTransformTake }, ctx.epoch);
        ctx.result.opened.push(`applied:${decision.id}`);
        applied = true;
      } catch (error) {
        // Another call is making this decision's take: the work it finishes brings the next call.
        if (error instanceof StudioEscalationInFlight) continue;
        if (error instanceof StudioEscalationRefused || error instanceof StateConflict) {
          hold(ctx, shotUnit(decision.subject.shotId).id, "decision_required", error.message);
          continue;
        }
        throw error;
      }
    }
  }
  return applied;
}

/** Step 3: enqueue and run each check a shot's current still or take has not had on its live binding. */
async function stepGates(ctx: Context, read: StudioProductionRead): Promise<boolean> {
  for (const item of read.shots) {
    const unit: StudioUnitRef = shotUnit(item.shot.id);
    const targets: readonly ("still" | "technical")[] = [
      ...(item.still.ok && item.still.current && !hasArtifact(item.approvedStill) ? ["still" as const] : []),
      ...(item.take.ok && item.take.current ? ["technical" as const] : []),
    ];
    for (const gate of targets) {
      if (!missingFreeGroup(read, unit.id, gate)) continue;
      try {
        await enqueueStudioGateAction(ctx.rt.db, ctx.address, { unit, gate, authority: "instrument", cost: "free" }, leaseOptions(ctx));
      } catch (error) {
        if (!(error instanceof StudioControllerRefused)) throw error;
        hold(ctx, unit.id, "binding_unavailable", error.message);
        continue;
      }
      ctx.result.opened.push(`gate:${unit.id}/${gate}`);
      await runGates(ctx);
      return true;
    }
  }
  return false;
}

/**
 * The steering of the next take of this shot, or null when none is due. The first take of an approved still has none. A
 * deciding technical failure buys one repair steered by what was measured, and a person's reject of this take buys the next
 * one steered by their note. An editorial failure never buys a take.
 */
function nextTake(ctx: Context, read: StudioProductionRead, item: StudioProductionShotRead, ask?: StudioRevisedUnit): { readonly steering: readonly string[] } | null {
  const unit = shotUnit(item.shot.id).id;
  if (!hasArtifact(item.approvedStill) || hasArtifact(item.acceptedTake) || item.attempts === null) return null;
  if (item.attempts.escalation.required) {
    // A held still or licensed footage a person chose is a take like any other: it waits for its checks and its round, and asks nothing more of them.
    if (item.transform?.state === "in_flight") return null;
    // Used tries stop more generation, not the review of a take that passed: it waits for its round.
    if (candidateAwaitsReview(read.view.review, item, "take")) return null;
    hold(ctx, unit, "decision_required", "Its tries are used. The call is on Shot review.");
    return null;
  }
  if (item.attempts.take.exhausted) return null;
  if (!item.take.ok || !item.take.current) return { steering: [] };
  if (item.gates.technical === "failed") {
    try {
      const steering = studioRepairSteering(item.checks.filter((entry) => entry.gate === "technical").map((entry) => entry.check));
      return steering.length === 0 ? null : { steering };
    } catch (error) {
      // A failure with no measured words never becomes an instruction: the take is left for a person.
      hold(ctx, unit, "decision_required", error instanceof Error ? error.message : "The failed check has no repair wording.");
      return null;
    }
  }
  const note = takeRejectNote(read.view.review, item.shot.id, item.take.digest);
  if (note !== null) return { steering: [note] };
  // A request that needs a loop is answered by the loop, not by another generation.
  if (ask?.requirements.includes(STUDIO_LOOP_GUARANTEE) === true) return null;
  return ask === undefined ? null : { steering: studioSteeringLines(ask.steering) };
}

/**
 * Step 4b: a loop of a take a request asked for. The loop is free to make, so it is made on the act that carries that request (the
 * `agent_request` act of its own candidate) and on no other: a finished piece of work, a person's call or another request wakes the
 * driver without asking this one again, so a loop whose seam jumps is answered once, held for a person, and not measured again.
 */
async function stepLoops(ctx: Context, read: StudioProductionRead): Promise<boolean> {
  if (ctx.act.kind !== "agent_request" || ctx.rt.tools === undefined || ctx.rt.media === undefined) return false;
  const asks = await readStudioTakeAsks(ctx.rt, ctx.address, read);
  for (const [shotId, ask] of asks) {
    if (!ask.requirements.includes(STUDIO_LOOP_GUARANTEE) || ask.candidateId !== ctx.act.candidateId) continue;
    const item = read.shots.find((entry) => entry.shot.id === shotId);
    const source = item?.take.ok === true ? read.view.state.artifacts.get(item.take.artifactId) : undefined;
    // The request's loop of this take was answered once: the answer stands, and the request is not rendered and measured again.
    const answered = source === undefined ? null : await readStudioLoopAnswer(ctx.rt.db, ctx.address, ask.candidateId, shotId, source.digest);
    if (answered !== null && answered.outcome !== "claimed") {
      if (answered.outcome === "refused") hold(ctx, shotUnit(shotId).id, "decision_required", answered.line);
      continue;
    }
    if (source === undefined) continue;
    const key = { format: STUDIO_LOOP_ANSWER_FORMAT, candidateId: ask.candidateId, shotId, take: { artifactId: source.artifactId, revision: source.revision, digest: source.digest } } as const;
    // Claimed under the work fence, with a lease, before anything is rendered: a second worker handed the same request finds a live claim and
    // renders nothing, and one that finds an expired claim (its worker exited or lost its epoch) takes it over.
    const owner = await claimStudioLoopRequest(ctx.rt, ctx.address, ctx.epoch, key);
    if (owner === null) continue;
    let made: Awaited<ReturnType<typeof publishStudioLoop>>;
    try {
      made = await publishStudioLoop(ctx.rt, ctx.address, read, shotId, ctx.epoch, { key, owner });
    } catch (error) {
      await releaseStudioLoopClaim(ctx.rt, ctx.address, ctx.epoch, key, owner);
      throw error;
    }
    // A claim taken over by another delivery is that delivery's to answer: this worker published nothing and records nothing.
    if (made.kind === "lost") continue;
    await recordStudioLoopAnswer(ctx.rt, ctx.address, ctx.epoch, key, owner, { outcome: made.kind === "published" ? "published" : "refused", line: made.kind === "published" ? made.artifactId : made.line });
    if (made.kind === "refused") {
      hold(ctx, shotUnit(shotId).id, "decision_required", made.line);
      continue;
    }
    ctx.result.opened.push(`loop:${shotId}`);
    return true;
  }
  return false;
}

/** Step 4: the next take of a shot whose still a person approved, one action at a time. */
async function stepTakes(ctx: Context, read: StudioProductionRead): Promise<boolean> {
  // A Send back on Takes or Shot review asks a new take of each shot a note is pinned to, steered by the note.
  const asks = await readStudioTakeAsks(ctx.rt, ctx.address, read);
  if (!read.shots.some((item) => nextTake(ctx, read, item, asks.get(item.shot.id)) !== null)) return false;
  if (!await inputsAccepted(ctx, read, "takes")) return false;
  for (const item of read.shots) {
    const next = nextTake(ctx, read, item, asks.get(item.shot.id));
    if (next === null || await retryBlocked(ctx, read, item.shot.id, "take")) continue;
    if (await enqueue(ctx, read, item.shot.id, "take", next.steering)) return true;
  }
  return false;
}

/** Whether a still of this shot is due. A still that failed a deciding check is made again at once, without waiting for a person to send it back. */
function stillDue(ctx: Context, read: StudioProductionRead, item: StudioProductionShotRead): boolean {
  const unit = shotUnit(item.shot.id).id;
  if (hasArtifact(item.approvedStill) || item.attempts === null) return false;
  if (item.attempts.escalation.required && item.attempts.escalation.stage === "still") {
    // Used tries stop more generation. A still that passed its checks still waits for its round.
    if (!candidateAwaitsReview(read.view.review, item, "still")) hold(ctx, unit, "decision_required", "Its tries are used. The call is on Shot review.");
    return false;
  }
  if (item.attempts.still.exhausted) return false;
  if (!item.still.ok || !item.still.current) return true;
  return item.gates.still === "failed" || stillRejectedByRound(read.view.review, item.shot.id, item.still.digest);
}

/** The measured words a still that failed its check is made again with. A failure that measured nothing is made again without any. */
function stillRepairSteering(item: StudioProductionShotRead): readonly string[] {
  if (item.gates.still !== "failed" || !item.still.ok || !item.still.current) return [];
  try {
    return studioRepairSteering(item.checks.filter((entry) => entry.gate === "still").map((entry) => entry.check));
  } catch {
    return [];
  }
}

/** Step 5: a still for each shot that has none a person approved, one action at a time, in plan order. */
async function stepStills(ctx: Context, read: StudioProductionRead): Promise<boolean> {
  if (!read.shots.some((item) => stillDue(ctx, read, item))) return false;
  if (!await inputsAccepted(ctx, read, "sources")) return false;
  for (const item of read.shots) {
    if (!stillDue(ctx, read, item) || await retryBlocked(ctx, read, item.shot.id, "still")) continue;
    const study = studioApprovedShotStudy(read.view, item.shot.id);
    if (!study.ok) {
      hold(ctx, shotUnit(item.shot.id).id, "not_started", `This shot needs its approved board study (${study.reason}).`);
      continue;
    }
    // A later segment of a stitched passage starts on the last frame of the segment before it: that frame is cut, not generated, and costs nothing.
    const source = passageStillSource(read.view.state, item.shot.id);
    if (source !== null) {
      if (await cutPassageStill(ctx, item.shot.id, source)) return true;
      continue;
    }
    if (await enqueue(ctx, read, item.shot.id, "shot-still", stillRepairSteering(item))) return true;
  }
  return false;
}

/** Cuts a stitched segment's still from the previous accepted take. A still that waits, or that was already cut from this take, says so and writes nothing. */
async function cutPassageStill(ctx: Context, shotId: string, source: StudioPassageStillSource): Promise<boolean> {
  const unit = shotUnit(shotId).id;
  if ("unavailable" in source) {
    hold(ctx, unit, "not_started", STUDIO_PASSAGE_STILL_WAITS);
    return false;
  }
  try {
    const made = await (ctx.deps.passageStill ?? extractStudioPassageStill)(ctx.rt, ctx.address, shotId, ctx.epoch);
    if (made.kind === "current") {
      // The still is that frame already: a person who does not want it changes the take it comes from, and a new accepted take makes a new still.
      hold(ctx, unit, "decision_required", `${shotId} starts on the last frame of the accepted take of ${source.fromShotId}. Change that take to change this still.`);
      return false;
    }
    ctx.result.opened.push(`passage-still:${shotId}`);
    return true;
  } catch (error) {
    if (error instanceof StateConflict || error instanceof StudioControllerRefused) {
      hold(ctx, unit, "not_started", error.message);
      return false;
    }
    throw error;
  }
}

/** Enqueues one generation under the authority that covers its step. A shot whose enqueue the engine refuses is left for a later act and the next shot is tried. */
async function enqueue(ctx: Context, read: StudioProductionRead, shotId: string, artifact: "shot-still" | "take", steering: readonly string[] = []): Promise<boolean> {
  try {
    const kind = artifact === "take" ? "take" : "still";
    const authority = await authorityFor(ctx, read, shotId, kind);
    const shot = read.shots.find((item) => item.shot.id === shotId)?.shot;
    // Only generated work needs a price. Admission records the hold when no finite budget covers it.
    const spendBudgetId = shot !== undefined && studioShotWork(shot, kind).mode === "transform"
      ? null : await studioShotStepBudget(ctx.rt, ctx.address, read, shotId, kind);
    const enqueued = await enqueueStudioGeneration(ctx.rt.db, ctx.address, { shotId, artifact, ...(steering.length === 0 ? {} : { steering }), authority, ...(spendBudgetId === null ? {} : { spendBudgetId }) }, { release: ctx.reads.release, ...(ctx.rt.clock === undefined ? {} : { clock: ctx.rt.clock }) });
    ctx.result.enqueued.push(enqueued.actionId);
    return true;
  } catch (error) {
    if (error instanceof StudioControllerRefused) {
      hold(ctx, shotUnit(shotId).id, "not_started", error.message);
      return false;
    }
    throw error;
  }
}

/**
 * The shots a round of stills may judge now, and how many shots it still waits on. A still that passed its checks and that nobody
 * judged is ready, even on its last try: used tries stop more generation, not its review. A shot whose tries are used with nothing
 * to review, one whose last attempt was held, and one whose still failed a deciding check (it is made again, or waits on a person)
 * are not waited on: none of them holds the others back.
 */
export function stillRoundShots(read: StudioProductionRead): { readonly ready: readonly string[]; readonly pending: number } {
  const ready: string[] = [];
  let pending = 0;
  for (const item of read.shots) {
    if (hasArtifact(item.approvedStill) || item.attempts === null) continue;
    const unit = shotUnit(item.shot.id).id;
    const escalated = item.attempts.escalation.required && item.attempts.escalation.stage === "still" && !candidateAwaitsReview(read.view.review, item, "still");
    const held = lastAttempt(read.view.run!, unit, "still")?.outcome === "held";
    const failedCheck = item.still.ok && item.still.current && item.gates.still === "failed";
    if (escalated || held || failedCheck) continue;
    if (item.still.ok && item.still.current && stillInOpenRound(read.view.review, item.shot.id, item.still.digest)) continue;
    if (item.still.ok && item.still.current && item.gates.still === "waiting_human" && !stillRejectedByRound(read.view.review, item.shot.id, item.still.digest)) ready.push(item.shot.id);
    else if (!awaitsPreviousSegment(read, item.shot.id)) pending++;
  }
  return { ready, pending };
}

/**
 * Whether a shot is a later segment of a stitched passage whose previous segment has no accepted take yet. Its still is the last frame of
 * that take, so it cannot be made first, and the round of the stills that can be made is not held back for it: it gets its own round
 * once its predecessor's take is accepted (L-IJ 3.3). Without this the passage's first still could never be approved.
 */
function awaitsPreviousSegment(read: StudioProductionRead, shotId: string): boolean {
  for (const artifact of read.view.state.artifacts.values()) {
    if (artifact.type !== "passage" || artifact.content === null || typeof artifact.content !== "object" || Array.isArray(artifact.content)) continue;
    const { construction, segments } = artifact.content;
    if (construction !== "stitched" || !Array.isArray(segments)) continue;
    const at = segments.indexOf(shotId);
    if (at < 1) continue;
    const previous = read.shots.find((item) => item.shot.id === segments[at - 1]);
    if (previous === undefined || !hasArtifact(previous.acceptedTake)) return true;
  }
  return false;
}

/** Step 6: one round of stills, opened when every shot without an approved still has a checked one or cannot go on. */
async function stepRounds(ctx: Context, read: StudioProductionRead): Promise<boolean | "stale"> {
  const { ready, pending } = stillRoundShots(read);
  if (ready.length === 0 || pending > 0) return false;
  const round = studioStillRoundStage(ready);
  try {
    // The prerequisite read loads the production's bindings in two source reads: a competing commit between them is as stale as one inside the opener.
    if (!await inputsAccepted(ctx, read, "sources")) return false;
    await openStudioRound(ctx.rt, ctx.address, round, { from: roundReadOf(read.view.review) });
  } catch (error) {
    // The round moved or was decided since this read. The pass ends with nothing opened or held: the steps after this one would
    // act on the same stale read, and the next pass decides again from a fresh one.
    if (isStaleRoundRead(error)) return "stale";
    if (error instanceof StudioRoundRefused || error instanceof StudioControllerRefused) {
      hold(ctx, "sources", "not_started", error.message);
      return false;
    }
    throw error;
  }
  ctx.result.opened.push(`still:${ready.join(",")}`);
  return true;
}

/**
 * The shots a round of takes may judge now: each take passed its technical checks, nobody accepted it or sent it back, and no round
 * holds it. A take on the last try is among them: used tries stop more generation, not the review of a take that passed.
 */
export function takeRoundShots(read: StudioProductionRead): readonly string[] {
  const ready: string[] = [];
  for (const item of read.shots) {
    if (!hasArtifact(item.approvedStill) || hasArtifact(item.acceptedTake) || item.attempts === null) continue;
    if (!item.take.ok || !item.take.current || item.gates.technical !== "passed") continue;
    if (takeInOpenRound(read.view.review, item.shot.id, item.take.digest) || takeRejectNote(read.view.review, item.shot.id, item.take.digest) !== null) continue;
    // A review gate that asks only a person has not run until one decides, so it reads pending until the round is open.
    if (item.gates.review === "pending" || item.gates.review === "waiting_human") ready.push(item.shot.id);
  }
  return ready;
}

/** The shots a round may open for: those with no lip sync need of any kind, since a need is a voice not joined, not named, or not measured. */
export function studioTakeRoundReady(shotIds: readonly string[], needs: ReadonlyMap<string, unknown>): readonly string[] {
  return shotIds.filter((shotId) => !needs.has(shotId));
}

/** Step 7: one round of takes, opened for every take that passed its technical checks and waits for a person, once Takes is accepted. */
async function stepTakeRound(ctx: Context, read: StudioProductionRead): Promise<boolean | "stale"> {
  // A take whose person speaks a line the studio recorded is judged after its lip sync, which makes the take a person sees.
  const needs = await readStudioLipSyncNeeds(ctx.rt, ctx.address, read);
  // A shot with any lip sync need is not judged: a voice file the shot list does not name, a voice not yet joined, and a joined take whose speech nobody has measured all wait.
  const ready = studioTakeRoundReady(takeRoundShots(read), needs);
  if (ready.length === 0) return false;
  const round = studioTakeRoundStage(ready);
  try {
    if (!await inputsAccepted(ctx, read, "shot-review")) return false;
    await openStudioRound(ctx.rt, ctx.address, round, { from: roundReadOf(read.view.review) });
  } catch (error) {
    if (isStaleRoundRead(error)) return "stale";
    if (error instanceof StudioRoundRefused || error instanceof StudioControllerRefused) {
      hold(ctx, "shot-review", "not_started", error.message);
      return false;
    }
    throw error;
  }
  ctx.result.opened.push(`take:${ready.join(",")}`);
  return true;
}

/** The artifacts a ledger lists and the artifacts the production holds as media, by id, revision and digest. */
function sameMedia(listed: readonly { readonly artifactId: string; readonly revision: number; readonly digest: string }[], held: readonly { readonly artifactId: string; readonly revision: number; readonly digest: string }[]): boolean {
  const key = (item: { readonly artifactId: string; readonly revision: number; readonly digest: string }) => `${item.artifactId}@${item.revision}:${item.digest}`;
  const left = new Set(listed.map(key));
  return left.size === listed.length && left.size === held.length && held.every((item) => left.has(key(item)));
}

/**
 * Step 8: the takes reel and the source ledger, when the media they show moved. Rendering takes minutes and needs the render
 * worker, so only finished work does it, in a process that holds the worker's tools: a person's call never waits on a render.
 * The review copy a round of takes needs is queued with the reel, and a reel that already holds the current takes costs a read.
 */
async function stepReels(ctx: Context, read: StudioProductionRead): Promise<boolean> {
  const { rt, address } = ctx;
  if (ctx.act.kind !== "work_finished" || rt.tools === undefined || rt.media === undefined) return false;
  const reels = ctx.deps.reels ?? RENDER_IN_PROCESS;
  const shown: readonly StudioReelStage[] = ["takes", ...STUDIO_AUDIO_STAGES.filter((stage) => audioUnitsMade(read, stage))];
  for (const stage of shown) {
    if (stage === "takes" && !read.shots.some((item) => item.take.ok && item.take.current)) continue;
    try {
      const made = await reels.render(rt, address, stage, ctx.epoch);
      const review = await reels.review(rt, address, stage, ctx.epoch);
      const shotReview = stage === "takes" ? await reels.review(rt, address, stage, ctx.epoch, "shot-review") : null;
      if (made.kind === "made") ctx.result.opened.push(`reel:${stage}`);
      if (made.kind === "made" || review.started || shotReview?.started) return true;
    } catch (error) {
      if (!(error instanceof StudioReelUnavailable || error instanceof StateConflict)) throw error;
      hold(ctx, stage, "not_started", error.message);
      return false;
    }
  }
  try {
    const media = [...read.view.state.artifacts.values()].filter((item) => item.content === null);
    if (media.length === 0) return false;
    const stored = await rt.db.get<unknown>(`${hostedProductionPath(address.accountId, address.productionId)}/sourceLedger/current`);
    const ledger = stored === null ? null : validateStudioSourceLedger(stored);
    if (ledger !== null && ledger.valid && sameMedia(ledger.value.files, media)) return false;
    await reels.ledger(rt, address, ctx.epoch);
    ctx.result.opened.push("ledger");
    return true;
  } catch (error) {
    if (error instanceof StudioReelUnavailable || error instanceof StateConflict) {
      hold(ctx, "takes", "not_started", error.message);
      return false;
    }
    throw error;
  }
}

/** Whether the stage has a current take of at least one of its units, which is what its reel shows. */
function audioUnitsMade(read: StudioProductionRead, stage: StudioAudioStage): boolean {
  const listed = studioAudioUnitsOf(read.view.state, stage);
  return listed.kind === "ready" && listed.units.some((unit) => unit.take !== null && unit.current);
}

/**
 * Step 7: narration, music and sound beds, one at a time, once each stage's inputs are accepted: a take kept from the animatic costs
 * nothing and leaves the engine free; any other make is one media job and ends the call until it finishes.
 */
async function stepAudio(ctx: Context, read: StudioProductionRead): Promise<"progressed" | "action" | null> {
  const made = await stepStudioAudio({
    rt: ctx.rt, address: ctx.address, read, epoch: ctx.epoch,
    accepted: (stage) => inputsAccepted(ctx, read, stage),
    hold: (unit, reason, detail) => hold(ctx, unit, reason, detail),
    requested: async (stage) => {
      const listed = studioAudioUnitsOf(read.view.state, stage);
      if (listed.kind !== "ready") return null;
      const asked = await readStudioRequestedUnits(ctx.rt, ctx.address, stage, (unit) => {
        const named = studioAudioReviseUnits(unit, listed.units);
        return named.ok ? named.keys : null;
      });
      if (asked === null) return null;
      return { units: new Map([...asked].map(([key, value]) => [key, value.steering])), at: Math.max(0, ...[...asked.values()].map((value) => value.at)) };
    },
  });
  if (made.kept.length > 0) {
    ctx.result.opened.push(...made.kept.map((key) => `kept:${key}`));
    return "progressed";
  }
  if (made.enqueued.length > 0) {
    ctx.result.enqueued.push(...made.enqueued);
    return "action";
  }
  return null;
}

/** Step 7b: lip sync for a take that passed its checks, once the line's voice is made. */
async function stepLipSync(ctx: Context, read: StudioProductionRead): Promise<boolean> {
  const needs = await readStudioLipSyncNeeds(ctx.rt, ctx.address, read);
  if (needs.size === 0) return false;
  const queued = await stepStudioLipSync({ rt: ctx.rt, address: ctx.address, read, epoch: ctx.epoch, hold: (unit, reason, detail) => hold(ctx, unit, reason, detail) }, needs);
  if (queued === null) return false;
  ctx.result.enqueued.push(queued);
  return true;
}

/**
 * Step 7c: the audio checks, once nothing more of the audio is due. Each take made moves the checks' binding, so they run when the
 * set of takes is settled and not once for every take.
 */
async function stepAudioGate(ctx: Context, read: StudioProductionRead): Promise<boolean> {
  if (!STUDIO_AUDIO_STAGES.some((stage) => audioUnitsMade(read, stage))) return false;
  if (!missingFreeGroup(read, AUDIO_UNIT.id, "technical")) return false;
  try {
    await enqueueStudioGateAction(ctx.rt.db, ctx.address, { unit: AUDIO_UNIT, gate: "technical", authority: "instrument", cost: "free" }, leaseOptions(ctx));
  } catch (error) {
    // A plan written after the controller bound its head must be planned again before any check can run on it.
    const replan = error instanceof StateConflict && /re-plan required/.test(error.message);
    if (!(error instanceof StudioControllerRefused) && !replan) throw error;
    hold(ctx, AUDIO_UNIT.id, "binding_unavailable", error.message);
    return false;
  }
  ctx.result.opened.push(`gate:${AUDIO_UNIT.id}/technical`);
  await runGates(ctx);
  return true;
}

/**
 * A sound-only production has no takes: its audio unit's checks run once every planned recording is in, on the recordings
 * themselves. Each recording added moves the checks' binding, so they wait for the whole set rather than running for each.
 */
async function stepRecordingGate(ctx: Context, read: StudioProductionRead): Promise<boolean> {
  const state = read.view.state;
  if (state.medium !== "audio" || !state.audioPlan?.ok) return false;
  const held = new Set([...state.artifacts.keys()].filter((id) => /^recording\/[^/]+\/[1-9][0-9]*$/.test(id)).map((id) => id.split("/")[1]!));
  if (!state.audioPlan.plan.recordings.every((recording) => held.has(recording.id))) return false;
  if (!missingFreeGroup(read, AUDIO_UNIT.id, "technical")) return false;
  try {
    await enqueueStudioGateAction(ctx.rt.db, ctx.address, { unit: AUDIO_UNIT, gate: "technical", authority: "instrument", cost: "free" }, leaseOptions(ctx));
  } catch (error) {
    const replan = error instanceof StateConflict && /re-plan required/.test(error.message);
    if (!(error instanceof StudioControllerRefused) && !replan) throw error;
    hold(ctx, AUDIO_UNIT.id, "binding_unavailable", error.message);
    return false;
  }
  ctx.result.opened.push(`gate:${AUDIO_UNIT.id}/technical`);
  await runGates(ctx);
  return true;
}

async function advanceOnce(ctx: Context, read: StudioProductionRead): Promise<"progressed" | "action" | "idle"> {
  if (await stepLock(ctx, read)) return "progressed";
  if (await stepOutcomes(ctx, read)) return "progressed";
  // A check is an outbox action: the call ends once one is written, and the work it finishes brings the next call (K19).
  if (await stepGates(ctx, read)) return "action";
  const before = ctx.result.enqueued.length;
  if (await stepTakes(ctx, read) || await stepStills(ctx, read)) return ctx.result.enqueued.length > before ? "action" : "progressed";
  if (await stepLoops(ctx, read)) return "progressed";
  const rounds = await stepRounds(ctx, read);
  if (rounds === "stale") return "idle";
  if (rounds) return "progressed";
  const audio = await stepAudio(ctx, read);
  if (audio !== null) return audio;
  if (await stepLipSync(ctx, read)) return "action";
  if (await stepAudioGate(ctx, read)) return "action";
  if (await stepReels(ctx, read)) return "progressed";
  const takeRound = await stepTakeRound(ctx, read);
  if (takeRound === "stale") return "idle";
  if (takeRound) return "progressed";
  return "idle";
}

/**
 * The free check this driver wrote for a shot's still or take. It is the one outstanding action whose end wakes nothing: the work it
 * waits on is a check of this production, which this process can run or recover. An agent's read, an intent check and any other
 * action belong to other owners, and the production does not wait for them.
 */
function drivenGate(action: Action): boolean {
  if (action.kind !== STUDIO_GATE_ACTION_KIND) return false;
  const payload = parseStudioGateActionPayload(action.payload);
  return payload !== null && payload.authority === "instrument" && (payload.cost ?? "free") === "free" && (payload.unitId.startsWith("shot/") || payload.unitId === AUDIO_UNIT.id);
}

/**
 * Whether something will run an outstanding action, by the rules that run it: the loop claims a gate only where `gateAuthorized` allows
 * it (a check a Resume left pending, which the release does not name, is held for a later Resume), and the sweep runs generation or
 * media only where `studioActionAdmitted` admits it. What neither will run stays held: it is neither waited for nor polled. An action
 * these rules cannot classify is not waited for.
 */
async function runnable(rt: StudioRuntime, address: StudioAddress, epoch: string | null, action: Action): Promise<boolean> {
  try {
    return action.kind === STUDIO_GATE_ACTION_KIND
      ? await gateAuthorized(rt.db, address, action, epoch)
      : await studioActionAdmitted(rt.db, address, action, epoch);
  } catch (error) {
    if (error instanceof StateConflict && !(error instanceof StudioWorkStopped)) return false;
    throw error;
  }
}

/**
 * Where the outstanding actions stand for this driver: a free check of its own that the loop will claim (`check`), production work that
 * the sweep will run (`work`), work that neither will run (`retained`: held for a later Resume, a never-run gate a hold left included),
 * and an action of another owner that serializes work (`foreign`: an agent's read, a check of the intent), which the driver stops at and
 * does not wait for. Every action is classified from the one list it is handed: an action that finished after that list was read is
 * still what that list says it was, and is never taken for held work because a second list no longer shows it.
 */
async function standing(rt: StudioRuntime, address: StudioAddress, epoch: string | null, outstanding: readonly Action[]): Promise<{ readonly check: boolean; readonly work: boolean; readonly retained: boolean; readonly foreign: boolean }> {
  let check = false;
  let work = false;
  let retained = false;
  let foreign = false;
  let serializing: ReadonlySet<string> | null = null;
  for (const action of outstanding) {
    const gate = drivenGate(action);
    if (gate || action.kind === STUDIO_GENERATE_ACTION_KIND || action.kind === STUDIO_MEDIA_ACTION_KIND) {
      if (!(await runnable(rt, address, epoch, action))) retained = true;
      else if (gate) check = true;
      else work = true;
      continue;
    }
    // Another owner's action. A never-run gate a hold left does not serialize work and is held for a later Resume; any other one stops the driver.
    serializing ??= new Set((await studioSerializingAmong(rt.db, address, outstanding, epoch)).map((item) => item.id));
    if (serializing.has(action.id)) foreign = true;
    else retained = true;
  }
  return { check, work, retained, foreign };
}

/** What a person is told when work an earlier Resume left held keeps their act from being heard. */
const RETAINED_LINE = "Work left from before your last Resume has not been released, so nothing can start yet. Resume the production to release it, then press Try again.";

/** What a person is told when an action of another owner keeps their act from being heard. */
const BUSY_LINE = "Another step on this production is still being made or checked, so nothing can start yet. Try again once it has finished.";

/**
 * What keeps a person's act from being heard now (the port's `blocker`): the outstanding actions the driver stops at and keeps nothing
 * for. Work an earlier Resume left held, which nothing will run before a later Resume (a continuation kept across that Resume is retained
 * work, which the driver never starts), and an action of another owner, which the driver does not wait for. It is the rule the driver
 * itself applies, so the press is refused with the reason before anything is recorded, and is not acknowledged and dropped.
 */
export async function studioProductionBlocker(rt: StudioRuntime, address: StudioAddress): Promise<StudioProductionBlocker | null> {
  const fence = await readStudioWorkFence(rt.db, address);
  if (fence.state !== "active") return null;
  const { retained, foreign } = await standing(rt, address, fence.epoch, await outstandingStudioActions(rt.db, address));
  if (retained) return { code: "held_for_resume", message: "work an earlier Resume left held is outstanding", line: RETAINED_LINE };
  return foreign ? { code: "busy", message: "an action of another owner is outstanding", line: BUSY_LINE } : null;
}

/**
 * Whether an outstanding action ends this call, and whether the call must be delivered again because of it (`waiting`). A free check
 * of this driver that the loop will claim, and that nothing else will run because its claim lapsed or another invocation started it and
 * stopped, is run here. If it is still outstanding it wakes nothing when it ends, so the call keeps its act and waits. Production work
 * in flight (a generation or a media job) wakes the production when it finishes, so only a call that carries a person's act waits for
 * it: that act is the only record that the person covered a held step. Work a Resume left held, and an action of another owner, is not
 * this call's to wait for: it ends the call without keeping its act, and a person's act that it skipped for either says so.
 */
async function blockedByOutstanding(ctx: Context): Promise<boolean> {
  let outstanding = await outstandingStudioActions(ctx.rt.db, ctx.address);
  let waits = await standing(ctx.rt, ctx.address, ctx.epoch, outstanding);
  if (waits.check) {
    await runGates(ctx);
    outstanding = await outstandingStudioActions(ctx.rt.db, ctx.address);
    waits = await standing(ctx.rt, ctx.address, ctx.epoch, outstanding);
  }
  if (outstanding.length === 0) return false;
  const authority = authorityOf(ctx.act);
  // What this call enqueued itself is its own work in flight, not something it waits for.
  if (ctx.result.enqueued.length === 0 && (waits.check || (authority.kind !== "work_finished" && waits.work))) ctx.result.waiting = true;
  if (ctx.result.enqueued.length === 0 && studioPersonsAct(authority)) {
    if (waits.retained) hold(ctx, "production", "not_started", RETAINED_LINE);
    else if (waits.foreign) hold(ctx, "production", "not_started", BUSY_LINE);
  }
  return true;
}

/**
 * Runs the driver's steps in order until one writes an outbox action or none is due. The `act` says what brought the call:
 * a person's call, decision or Try again, or work that finished. It never widens what may start: only a person's act retries a
 * step that ended held. A call that finds an action it cannot clear outstanding decides nothing and says `waiting`.
 */
export async function advanceStudioProduction(rt: StudioRuntime, address: StudioAddress, act: StudioProductionAct, deps: StudioProductionDeps = {}): Promise<StudioProductionStepResult> {
  const result: Result = { enqueued: [], opened: [], held: [] };
  const fence = await readStudioWorkFence(rt.db, address);
  if (fence.state !== "active") return result;
  const release = rt.release ?? STUDIO_GATE_RELEASE();
  const ctx: Context = { rt, address, act, deps, reads: { release, agentGrants: [] }, epoch: fence.epoch, result };
  for (let step = 0; step < (deps.maxSteps ?? MAX_STEPS); step++) {
    if (await blockedByOutstanding(ctx)) break;
    const read = await readStudioProductionRead(rt, address, ctx.reads);
    if (read.view.head === null || read.view.run === null || read.view.evaluation === null) break;
    if (read.plan === null) {
      if (read.view.state.medium === "audio" && read.view.state.audioPlan?.ok) {
        if (await stepLock(ctx, read)) continue;
        await stepRecordingGate(ctx, read);
      }
      break;
    }
    if (await advanceOnce(ctx, read) !== "progressed") break;
  }
  return result;
}
