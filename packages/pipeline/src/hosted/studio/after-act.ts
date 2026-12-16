import type { CreativeStation } from "../../../../core/src/studio/common.ts";
import { validateReviewSource } from "../../../../core/src/studio/review-media.ts";
import { hostedActionPath, hostedProductionPath, StateConflict, type Action, type Production, type StateDatabase, type StateTransaction } from "../production-state.ts";
import { studioRecordingsThrough } from "./audio/recording-gate.ts";
import { studioArtifactPointerPath, studioDigest, type StudioGenerationAuthority, type StudioRuntime } from "./contract.ts";
import { fenceStudioWorkDatabase, type StudioAddress } from "./controller-core.ts";
import { StudioRendererWaiting } from "./renderer-wait.ts";
import { requestAgentWorkDispatch } from "./agent-dispatch.ts";
import { assembleAgentContext, studioAgentStageScope } from "./agent-context.ts";
import { readAgentWork, readAgentWorkIndex } from "./agent-records.ts";
import { loadStudioAgentTasks } from "./agent-instructions.ts";
import { advanceAgentGateWork, advanceAgentWork, closeProductionAgentWork } from "./agent-work.ts";
import type { StudioAgentReviewSourcePort } from "./agent-ports.ts";
import { readStudioArtifact } from "./artifact-store.ts";
import { productionMedium, readStudioCommission, studioCommissionPath } from "./commission-store.ts";
import { requestStudioReviewMedia, studioReviewCopyHandoff } from "./review-media.ts";
import { finalizeStudioShotAcceptance, loadStageBindingSource, readStagePinsFence, readStageSourceFence, stageBindingFrom, studioShotCallExecutorMatches } from "./stage-calls.ts";
import { readStudioShotAcceptance, readStudioShotAcceptanceReadFence, studioShotAcceptanceDigest } from "./shot-acceptance.ts";
import { readAgentExecutor } from "./agent-executor.ts";
import { effectiveStageDefinition, loadStudioStageRegistry } from "./stage-registry.ts";
import { studioStageModuleFor } from "./stages/modules.ts";
import { STUDIO_GENERATE_ACTION_KIND, STUDIO_INTERPRET_ACTION_KIND, STUDIO_MEDIA_ACTION_KIND } from "./kind.ts";
import { isStudioLibrary, STUDIO_LIBRARY_PRODUCTION_ID } from "./library.ts";
import { recoverFinishedStudioAssetGeneration } from "./asset-generation-request.ts";
import { advanceStudio } from "./loop.ts";
import { isStudioState } from "./kind.ts";
import { isImportedState } from "./imported-kind.ts";
import { STUDIO_GATE_RELEASE } from "./release-data.ts";
import { studioLoopOptionsOf } from "./hold-writer-cutover.ts";
import { assertStudioWorkActive, readStudioReviewedRelease, readStudioWorkFence, studioResumeShotAcceptanceMatches, StudioWorkStopped, type StudioReviewedResumeAct, type StudioResumeShotAcceptance } from "./resume-hold.ts";
import { StudioProductionWaiting } from "./held-gates.ts";
import type { StudioProductionAct } from "./production-ports.ts";
import type { StudioAct } from "./act.ts";


/** A retained continuation can derive only work named by this exact release. */
export interface StudioReplayScope {
  readonly release: StudioReviewedResumeAct;
  readonly source:
  | { readonly kind: "journal"; readonly key: string; readonly tokenId: string; readonly shotAcceptance?: StudioResumeShotAcceptance }
  | { readonly kind: "after_work"; readonly actionId: string; readonly tokenId: string };
}
/** A scoped pass handed off reviewed effects but left new effects for owner review. */
export class StudioFollowOnHeld extends StateConflict {
  constructor() {
    super("follow-on requires owner review");
    this.name = "StudioFollowOnHeld";
  }
}


export async function assertStudioReplayScope(reader: Pick<StateTransaction, "get">, address: StudioAddress, epoch: string | null, scope: StudioReplayScope): Promise<void> {
  const release = await readStudioReviewedRelease(reader, address, epoch);
  if (release === null || studioDigest(release) !== studioDigest(scope.release)) throw new StateConflict("reviewed continuation changed");
  const source = scope.source;
  if (source.kind === "journal") {
    const { readStudioActJournal } = await import("./act-journal-store.ts");
    const entry = (await readStudioActJournal(reader, address))?.entries[source.key];
    if (entry?.tokenId !== source.tokenId) throw new StateConflict("reviewed journal token changed");
    if (source.shotAcceptance !== undefined) {
      const origin = source.shotAcceptance;
      const accepted = await readStudioShotAcceptance(reader, address, origin.candidateId);
      if (!studioResumeShotAcceptanceMatches(release, epoch, origin) || studioDigest(entry.shotAcceptanceOrigin ?? null) !== studioDigest(origin)
        || accepted === null || accepted.state !== "recorded" || accepted.callId !== origin.callId
        || studioShotAcceptanceDigest(accepted) !== origin.acceptanceDigest) throw new StateConflict("reviewed shot acceptance changed");
    } else if (!release.journal.some((item) => item.key === source.key && item.tokenId === source.tokenId)) throw new StateConflict("reviewed journal token changed");
  } else {
    const { readStudioAfterWork } = await import("./work-index.ts");
    const obligation = (await readStudioAfterWork(reader, address))?.obligations[source.actionId];
    if (obligation?.tokenId !== source.tokenId) throw new StateConflict("reviewed after-work token changed");
    const action = await reader.get<Action>(hostedActionPath(address.accountId, source.actionId));
    if (action === null || action.id !== source.actionId || action.productionId !== address.productionId
      || (obligation.fingerprint !== undefined && obligation.fingerprint !== action.fingerprint)) throw new StateConflict("reviewed after-work binding changed");
    if (!release.afterWork.some((item) => item.actionId === source.actionId && item.tokenId === source.tokenId && item.fingerprint === action.fingerprint)) throw new StateConflict("reviewed after-work origin changed");
  }
}
/** Recheck the root token and release in every mutation made by a retained continuation. */
export function fenceStudioReplayDatabase(db: StateDatabase, address: StudioAddress, epoch: string | null, scope: StudioReplayScope): StateDatabase {
  return studioRecordingsThrough<StateDatabase>({
    get: db.get.bind(db),
    listActions: db.listActions.bind(db),
    transaction: <T>(body: (tx: StateTransaction) => Promise<T>) => db.transaction(async (tx) => {
      await assertStudioReplayScope(tx, address, epoch, scope);
      return body(tx);
    }),
  }, db);
}


export const STUDIO_AFTER_ACT_ORDER = ["intent", "study", "agent", "production", "editorial", "delivery"] as const;
type StudioAdvancer = (rt: StudioRuntime, address: StudioAddress, act: StudioAct, expectedEpoch: string | null, scope?: StudioReplayScope, boardAtIntent?: number | null) => Promise<void>;

async function advanceIntent(rt: StudioRuntime, address: StudioAddress, act: StudioAct, expectedEpoch: string | null, scope?: StudioReplayScope): Promise<void> {
  let shotAcceptance: StudioResumeShotAcceptance | undefined;
  if (act.kind === "version" && act.stageId === "shot-plan") {
    const revision = await readStudioArtifact(rt.db, { ...address, artifactId: act.artifactId, revision: act.revision });
    const candidateId = revision?.revision.origin === "agent_proposal" ? revision.revision.proposalId : undefined;
    const accepted = candidateId === undefined ? null : await readStudioShotAcceptance(rt.db, address, candidateId);
    if (accepted?.state === "pending" && accepted.slots?.some((slot) => slot.kind === "gate_instrument")) {
      const { readStudioActJournal } = await import("./act-journal-store.ts");
      const entry = (await readStudioActJournal(rt.db, address))?.entries[studioDigest(act)];
      if (entry === undefined || (entry.authorizedEpoch ?? null) !== accepted.authorizedEpoch) throw new StudioProductionWaiting();
      shotAcceptance = {
        candidateId: accepted.candidateId, callId: accepted.callId, acceptanceDigest: studioShotAcceptanceDigest(accepted),
        journal: { key: entry.key, tokenId: entry.tokenId }
      };
      if (accepted.authorizedEpoch !== expectedEpoch && (scope?.source.kind !== "journal"
        || scope.source.key !== entry.key || scope.source.tokenId !== entry.tokenId
        || !studioResumeShotAcceptanceMatches(scope.release, expectedEpoch, shotAcceptance))) throw new StudioProductionWaiting();
    }
  }
  const holdNewGates = scope === undefined && expectedEpoch !== null;
  const result = await advanceStudio(rt.db, address, { isProven: rt.isProven, catalog: rt.catalog, measure: rt.measure, editJudge: rt.editJudge, clock: rt.clock, release: rt.release ?? STUDIO_GATE_RELEASE(), leaseMs: rt.leaseMs, maxClockSkewMs: rt.maxClockSkewMs, expectedEpoch, ...studioLoopOptionsOf(rt, address), ...(scope === undefined ? {} : { scope }), ...(holdNewGates ? { holdNewGates: true } : {}), ...(shotAcceptance === undefined ? {} : { shotAcceptance }) });
  if ((scope !== undefined || holdNewGates) && result.actions.some((action) => action.step === "held")) throw new StudioFollowOnHeld();
}

/** Request only the current source named by a real pending read, fenced inside the index write. */
async function requestCurrentCopy(rt: StudioRuntime, address: StudioAddress, input: Parameters<StudioAgentReviewSourcePort>[2], expectedEpoch: string | null): Promise<void> {
  const media = rt.media;
  if (media === undefined || input.subject.kind !== "revision") throw new StateConflict("review copy handoff unavailable");
  await assertStudioWorkActive(rt.db, address, expectedEpoch);
  const subject = input.subject;
  const [loaded, commission, commissionRaw, pins] = await Promise.all([
    loadStageBindingSource(rt.db, address, rt.release), readStudioCommission(rt.db, address),
    rt.db.get(studioCommissionPath(address)), readStagePinsFence(rt.db, address, input.stageId),
  ]);
  const scope = studioAgentStageScope(loaded, (await loaded.productionView()).state, commission);
  const stage = effectiveStageDefinition(loadStudioStageRegistry(), input.stageId, scope).definition;
  const binding = await stageBindingFrom(rt.db, address, loaded, stage, scope);
  const authorize = async (tx: StateTransaction): Promise<void> => {
    await assertStudioWorkActive(tx, address, expectedEpoch);
    const [current, currentCommission, currentPins] = await Promise.all([
      readStageSourceFence(tx, address, loaded.source.series?.id ?? null), tx.get(studioCommissionPath(address)),
      readStagePinsFence(tx, address, input.stageId),
    ]);
    if (studioDigest(current) !== studioDigest(loaded.source) || studioDigest(currentCommission) !== studioDigest(commissionRaw) ||
      studioDigest(currentPins) !== studioDigest(pins)) {
      throw new StateConflict("view_changed");
    }
  };
  const primary = binding.artifacts.find((item) => item.artifactId === stage.artifacts.primary);
  if (!primary) throw new StateConflict("review copy source unavailable");
  const boundSubject = binding.artifacts.find((item) => item.artifactId === subject.artifactId);
  if ((input.version !== null && primary.revision > input.version) ||
    (boundSubject !== undefined && boundSubject.revision > subject.revision)) {
    // Only a newer, consistently read binding proves this request is obsolete.
    await rt.db.transaction(authorize);
    return;
  }
  if ((input.version !== null && input.version !== primary.revision) || !boundSubject ||
    boundSubject.revision !== subject.revision || boundSubject.digest !== subject.digest) {
    throw new StateConflict("review copy source unavailable");
  }
  const hook = studioStageModuleFor(input.stageId, scope.medium).reviewSource;
  if (hook === undefined) throw new StateConflict("review copy source unavailable");
  const source = await hook(rt, address, primary.revision, input.stageId);
  const checked = validateReviewSource(source);
  if (!checked.valid || checked.value.productionId !== address.productionId || checked.value.stageId !== input.stageId ||
    checked.value.version !== primary.revision || !(checked.value.programs.some((item) => "digest" in item && item.digest === primary.digest) ||
      checked.value.tracks.some((track) => track.items.some((item) => item.source?.artifactId === primary.artifactId && item.source.revision === primary.revision && item.source.digest === primary.digest)))) throw new StateConflict("review copy source unavailable");
  if (subject.artifactId !== primary.artifactId) {
    const matching = checked.value.tracks.flatMap((track) => track.items).filter((item) => item.source?.artifactId === subject.artifactId &&
      item.source.revision === subject.revision && item.source.digest === subject.digest);
    const revision = await readStudioArtifact(rt.db, { ...address, artifactId: primary.artifactId, revision: primary.revision });
    if (matching.length !== 1 || revision?.revision.digest !== primary.digest ||
      revision.revision.inputs?.some((ref) => ref.artifactId === subject.artifactId && ref.revision === subject.revision && ref.digest === subject.digest) !== true) throw new StateConflict("review copy source moved");
  }
  const requested = await requestStudioReviewMedia({ ...rt, media }, address, checked.value, null, authorize, expectedEpoch);
  await rt.db.transaction(async (tx) => {
    await authorize(tx);
    if (!await studioReviewCopyHandoff(tx, address, checked.value, requested.id)) {
      throw new StateConflict("review copy handoff is not recoverable");
    }
  });
}

/** An unverified media signal is obsolete only if the same binding now names a newer version. */
async function mediaSignalSuperseded(rt: StudioRuntime, address: StudioAddress, act: Extract<StudioAct, { kind: "media_ready" }>, expectedEpoch: string | null): Promise<boolean> {
  const [loaded, commission, commissionRaw, pins] = await Promise.all([
    loadStageBindingSource(rt.db, address, rt.release), readStudioCommission(rt.db, address),
    rt.db.get(studioCommissionPath(address)), readStagePinsFence(rt.db, address, act.stageId),
  ]);
  const scope = studioAgentStageScope(loaded, (await loaded.productionView()).state, commission);
  const stage = effectiveStageDefinition(loadStudioStageRegistry(), act.stageId, scope).definition;
  const binding = await stageBindingFrom(rt.db, address, loaded, stage, scope);
  const current = binding.artifacts.find((item) => item.artifactId === stage.artifacts.primary);
  if (!current || current.revision <= act.version) return false;
  await rt.db.transaction(async (tx) => {
    await assertStudioWorkActive(tx, address, expectedEpoch);
    const [source, liveCommission, currentPins] = await Promise.all([
      readStageSourceFence(tx, address, loaded.source.series?.id ?? null), tx.get(studioCommissionPath(address)),
      readStagePinsFence(tx, address, act.stageId),
    ]);
    if (studioDigest(source) !== studioDigest(loaded.source) || studioDigest(liveCommission) !== studioDigest(commissionRaw) ||
      studioDigest(currentPins) !== studioDigest(pins)) {
      throw new StateConflict("view_changed");
    }
  });
  return true;
}

async function advanceAgents(rt: StudioRuntime, address: StudioAddress, act: StudioAct, expectedEpoch: string | null, scope?: StudioReplayScope): Promise<void> {
  if (act.kind === "proposal_accepted" || act.kind === "plan_assessed" || act.kind === "action_finished" || act.kind === "retry") return;
  const accepted = await readStudioShotAcceptanceReadFence(rt.db, address);
  if (accepted !== null && accepted.state !== "obsolete" && accepted.readSlotsComplete !== true) throw new StudioProductionWaiting();
  const tasks = loadStudioAgentTasks();
  const taskFor = (stageId: CreativeStation) => tasks[stageId];
  const source = rt.agentReviewSource;
  let signalVerified = act.kind !== "media_ready";
  let mediaReviewRequired = false;
  const reviewSource: StudioAgentReviewSourcePort | undefined = source === undefined ? undefined : async (runtime, target, input) => {
    await assertStudioWorkActive(runtime.db, target, expectedEpoch);
    const answer = await source(runtime, target, input);
    await assertStudioWorkActive(runtime.db, target, expectedEpoch);
    if (act.kind === "media_ready" && input.stageId === act.stageId && answer.kind === "ready" && answer.version === act.version) signalVerified = true;
    if (scope === undefined && answer.kind === "waiting" && signalVerified) {
      if (expectedEpoch === null) {
        if (studioStageModuleFor(input.stageId, await productionMedium(runtime.db, target)).reviewSourceDeferred !== true) await requestCurrentCopy(runtime, target, input, expectedEpoch);
      } else mediaReviewRequired = true;
    }
    if (answer.kind === "failed") throw new StateConflict("review copy failed");
    return answer;
  };
  const ports = reviewSource === undefined ? {} : { reviewSource };
  const work = await advanceAgentWork(rt, address, act, taskFor, ports, expectedEpoch, scope);
  const gates = await advanceAgentGateWork(rt, address, act, taskFor, ports, expectedEpoch, scope);
  const needsReview = (scope !== undefined || expectedEpoch !== null) && (work.incomplete === "review" || gates.incomplete === "review" || mediaReviewRequired);
  if ((work.incomplete !== undefined && work.incomplete !== "review") || (gates.incomplete !== undefined && gates.incomplete !== "review")
    || work.capacity !== undefined || gates.capacity !== undefined || (!needsReview && (work.incomplete !== undefined || gates.incomplete !== undefined))) {
    throw new StateConflict("agent continuation is not fully handed off");
  }
  if (act.kind === "media_ready") {
    const dispositions = [work.mediaDisposition, gates.mediaDisposition];
    if (!needsReview && dispositions.some((disposition) => disposition === undefined || disposition === "unverified") &&
      !await mediaSignalSuperseded(rt, address, act, expectedEpoch)) {
      throw new StateConflict("review media event is not confirmed");
    }
  }
  if (scope === undefined && act.kind !== "media_ready" && signalVerified && reviewSource !== undefined && rt.media !== undefined) {
    const index = await readAgentWorkIndex(rt.db, address);
    const reads = await Promise.all(index.open.filter((entry) => entry.kind === "read" && (entry.state === "queued" || entry.state === "held"))
      .map((entry) => readAgentWork(rt.db, address, entry.workId)));
    for (const read of reads) {
      if (read?.subject?.kind !== "gate") continue;
      await assembleAgentContext(rt, address, read, { reviewSource }, { expectedEpoch });
    }
  }
  for (const result of [work, gates]) {
    if ((result.workIds.length > 0 && result.durablyQueued !== true) ||
      (result.dispatch && result.workIds.length === 0 && result.existingPinned !== true)) {
      throw new StateConflict("agent continuation lacks a durable queue owner");
    }
  }
  if ((work.dispatch && work.workIds.length > 0 && work.durablyQueued === true) ||
    (gates.dispatch && gates.workIds.length > 0 && gates.durablyQueued === true)) {
    // The pinned queue owns recovery even if this process or the launch response is lost.
    void requestAgentWorkDispatch(rt, address, expectedEpoch);
  }
  if (needsReview || (expectedEpoch !== null && mediaReviewRequired)) throw new StudioFollowOnHeld();
}

/** The agent step for a stage-level act, for the study engine's advisory reads. It shares the after-act guards. */
export async function advanceStudioStageReads(rt: StudioRuntime, address: StudioAddress, act: StudioAct, expectedEpoch: string | null, scope?: StudioReplayScope): Promise<void> {
  await advanceAgents(rt, address, act, expectedEpoch, scope);
}

/** Start the direct study requests of this epoch, or advance a released pass. Dynamic on purpose: a static import of the engine would put generation on the front-door closure, an exception to the static-import rule. */
async function advanceStudies(rt: StudioRuntime, address: StudioAddress, act: StudioAct, expectedEpoch: string | null, scope?: StudioReplayScope, boardAtIntent?: number | null): Promise<void> {
  if (rt.media === undefined) return;
  const { advanceStudioStudyPass } = await import("./study-work.ts");
  const pass = await advanceStudioStudyPass(rt, address, expectedEpoch, scope, boardAtIntent);
  if (pass.boardChanged) await advanceIntent(rt, address, act, expectedEpoch, scope);
  // The animatic follows the greenlight and each source or copy that finishes. A reviewed pass starts nothing new. Dynamic like the engine above: the maker reaches generation.
  if (scope === undefined) await (await import("./animatic-continuation.ts")).advanceStudioAnimaticAfterAct(rt, address, expectedEpoch);
  // The listening maker also reaches generation and must stay outside the front-door static import closure.
  if (scope === undefined) await (await import("./audio/continuation.ts")).advanceStudioListeningRoughAfterAct(rt, address, act, expectedEpoch);
  // Raised after the board-changed intent advance, so one request's held reads cannot skip the others.
  if (pass.held) throw new StudioFollowOnHeld();
}

/**
 * The authority a finished generation ran under, when it was a person's act: its completion goes on under that act. Anything else a
 * payload carries (finished work, an agent request, an authority that does not read as written) covers nothing.
 */
function coveringOf(payload: unknown): StudioGenerationAuthority | null {
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) return null;
  const authority = (payload as { readonly authority?: unknown }).authority;
  if (authority === null || typeof authority !== "object" || Array.isArray(authority)) return null;
  const item = authority as Record<string, unknown>;
  const text = (value: unknown): value is string => typeof value === "string" && value.length > 0;
  if (item["kind"] === "stage_call" && text(item["stageId"]) && text(item["callId"])) return { kind: "stage_call", stageId: item["stageId"], callId: item["callId"] };
  if (item["kind"] === "retry" && text(item["stageId"]) && text(item["retryId"])) return { kind: "retry", stageId: item["stageId"], retryId: item["retryId"] };
  const ids = item["decisionIds"];
  if (item["kind"] === "decision" && text(item["stageId"]) && Array.isArray(ids) && ids.length > 0 && ids.every(text)) return { kind: "decision", stageId: item["stageId"], decisionIds: ids };
  return null;
}

/** What the production driver is told brought the call. */
async function productionActOf(rt: StudioRuntime, address: StudioAddress, act: StudioAct): Promise<StudioProductionAct> {
  switch (act.kind) {
    case "stage_call": return { kind: "stage_call", stageId: act.stageId, callId: act.callId };
    case "decision": return { kind: "decision", stageId: act.stageId, decisionIds: act.decisionIds };
    case "retry": return { kind: "retry", stageId: act.stageId, retryId: act.retryId };
    case "action_finished": {
      // A generation that ran under a person's act goes on under that act when it finishes: one call that covers several held shots
      // retries each in turn, and the first retry never ends the cover of the rest.
      const action = await rt.db.get<Action>(hostedActionPath(address.accountId, act.actionId));
      const covering = action?.kind === STUDIO_GENERATE_ACTION_KIND ? coveringOf(action.payload) : null;
      return covering === null ? { kind: "work_finished" } : { kind: "work_finished", covering };
    }
    default: return { kind: "work_finished" };
  }
}

/**
 * The production step: the driver behind `rt.production` makes what is due after a person's act or finished work. A
 * retained continuation may derive only the work its release names, and the driver's work is never named there, so it
 * does nothing under a scope. The port is installed by the process; a runtime without one starts no production. A call
 * the driver could not look at, because an action it cannot clear is outstanding, keeps its act: the continuation is
 * delivered again, never reported delivered. A commission is delivered once, inline, with nothing to keep, so it never waits.
 */
async function advanceProduction(rt: StudioRuntime, address: StudioAddress, act: StudioAct, _expectedEpoch: string | null, scope?: StudioReplayScope): Promise<void> {
  if (scope !== undefined || rt.production === undefined) return;
  const cause = await productionActOf(rt, address, act);
  // Intent, studies and agent work can yield between the journal check and this handoff.
  if (cause.kind === "stage_call" && cause.stageId === "shot-plan" && !await studioShotCallExecutorMatches(rt.db, address, cause.callId, "follow-on")) {
    throw new StudioProductionWaiting();
  }
  const step = await rt.production.afterAct(rt, address, cause);
  if (step.waiting === true && act.kind !== "commission") throw new StudioProductionWaiting();
}

/** Editorial is loaded lazily to keep render generation off the front-door static import closure. */
async function advanceEditorialStep(rt: StudioRuntime, address: StudioAddress, act: StudioAct, expectedEpoch: string | null, scope?: StudioReplayScope): Promise<void> {
  if (scope !== undefined) {
    if (scope.source.kind !== "journal" || act.kind !== "stage_call" || act.stageId !== "qc") return;
    const { advanceFinalLock } = await import("./editorial/finishing-advance.ts");
    await advanceFinalLock(rt, address, { expectedEpoch, expectedCallId: act.callId });
    return;
  }
  const { advanceEditorial } = await import("./editorial/advance.ts");
  await advanceEditorial(rt, address, { expectedEpoch });
}

/** The acts that can change what delivery may start: a call or decision on a stage, a new revision, finished work or a finished check. */
const DELIVERY_ACTS: ReadonlySet<StudioAct["kind"]> = new Set(["stage_call", "decision", "version", "make_again", "work_finished", "action_finished", "media_ready"]);

/**
 * The delivery step: queues the masters and the package work that are due after this act, and starts their jobs. It writes only
 * queued records. A retained continuation may derive only the work its release names, and delivery work is never named there, so
 * it does nothing under a scope; a runtime with no delivery port starts none. Loaded lazily to keep encoding off the front-door
 * static import closure.
 */
async function advanceDeliveryStep(rt: StudioRuntime, address: StudioAddress, act: StudioAct, expectedEpoch: string | null, scope?: StudioReplayScope): Promise<void> {
  if (scope !== undefined || rt.delivery === undefined || !DELIVERY_ACTS.has(act.kind)) return;
  const { advanceStudioDeliveryWork } = await import("./delivery/work.ts");
  const delivery = act.kind === "stage_call" ? { kind: "stage_call" as const, stageId: act.stageId, id: act.callId }
    : act.kind === "decision" ? { kind: "decision" as const, stageId: act.stageId, ids: act.decisionIds }
      : act.kind === "version" ? { kind: "version" as const, artifactId: act.artifactId, revision: act.revision }
        : { kind: "state" as const, cause: act.kind };
  await advanceStudioDeliveryWork(rt, address, delivery, { expectedEpoch });
}
/** Advance intent before agent work, so gate actions exist before the agent step. */
export const STUDIO_AFTER_ACT_STEPS: readonly { readonly name: (typeof STUDIO_AFTER_ACT_ORDER)[number]; readonly run: StudioAdvancer }[] = [
  { name: "intent", run: advanceIntent },
  { name: "study", run: advanceStudies },
  { name: "agent", run: advanceAgents },
  { name: "production", run: advanceProduction },
  { name: "editorial", run: advanceEditorialStep },
  { name: "delivery", run: advanceDeliveryStep },
];

/** Advance each installed owner in order after the act's record has been written. */
export async function afterStudioAct(rt: StudioRuntime, address: StudioAddress, act: StudioAct, expectedEpoch?: string | null, scope?: StudioReplayScope): Promise<"delivered" | "stopped" | "held"> {
  let epoch: string | null | undefined = expectedEpoch;
  try {
    const fenced = await fenceStudioWorkDatabase(rt.db, address, expectedEpoch);
    epoch = fenced.epoch;
    if (scope !== undefined) {
      await assertStudioReplayScope(fenced.db, address, epoch, scope);
      if (scope.source.kind === "after_work") {
        if (act.kind !== "action_finished" || act.actionId !== scope.source.actionId) throw new StateConflict("reviewed continuation action changed");
      } else if (studioDigest(act) !== scope.source.key) throw new StateConflict("reviewed continuation act changed");
    }
    rt = { ...rt, db: scope === undefined ? fenced.db : fenceStudioReplayDatabase(fenced.db, address, epoch, scope) };
    const production = await rt.db.get<Production>(hostedProductionPath(address.accountId, address.productionId));
    // Step 0 of the turn order (K19): an imported production is read-only. Nothing is advanced, queued or woken for it, whatever the act.
    if (production !== null && (isImportedState(production.state) || (!isStudioState(production.state) && address.productionId !== STUDIO_LIBRARY_PRODUCTION_ID))) {
      await assertStudioWorkActive(rt.db, address, epoch);
      return "delivered";
    }
    if (production !== null && (production.status === "completed" || production.status === "cancelled")) {
      await closeProductionAgentWork(rt, address, { expectedEpoch: epoch });
      await assertStudioWorkActive(rt.db, address, epoch);
      return "delivered";
    }
    if (scope === undefined && act.kind === "retry" && act.stageId === "screening" && act.retryId.startsWith("animatic:listening-")) {
      // This journal entry belongs only to the priced listening sources, not the ordinary production turn.
      const { advanceStudioListeningRoughAfterAct } = await import("./audio/continuation.ts");
      await advanceStudioListeningRoughAfterAct(rt, address, act, epoch);
      await assertStudioWorkActive(rt.db, address, epoch);
      return "delivered";
    }
    if (scope === undefined && act.kind === "retry" && (act.stageId === "voice" || act.stageId === "score" || act.stageId === "sound") && act.retryId.startsWith("audio-price-")) {
      // This wake can run only the audio units in the confirmed budget.
      const { replayStudioAudioPrice } = await import("./audio/held-price.ts");
      await replayStudioAudioPrice(rt, address, act.stageId, act.retryId, epoch);
      await assertStudioWorkActive(rt.db, address, epoch);
      return "delivered";
    }
    if (scope === undefined && act.kind === "retry" && act.stageId === "takes" && act.retryId.startsWith("lip-price-")) {
      // The confirmed lip-sync wake cannot start other production work.
      const { replayStudioLipSyncPrice } = await import("./audio/lipsync-price.ts");
      await replayStudioLipSyncPrice(rt, address, act.retryId, epoch);
      await assertStudioWorkActive(rt.db, address, epoch);
      return "delivered";
    }
    if (act.kind === "action_finished") {
      const action = await rt.db.get<Action>(hostedActionPath(address.accountId, act.actionId));
      if (!action || action.id !== act.actionId || action.productionId !== address.productionId ||
        (action.kind !== STUDIO_MEDIA_ACTION_KIND && action.kind !== STUDIO_GENERATE_ACTION_KIND && action.kind !== STUDIO_INTERPRET_ACTION_KIND) ||
        (action.status !== "succeeded" && action.status !== "failed")) throw new StateConflict("finished action unavailable");
      if (address.productionId === STUDIO_LIBRARY_PRODUCTION_ID) {
        const library = await rt.db.get<Production>(hostedProductionPath(address.accountId, address.productionId));
        if (!isStudioLibrary(library) || action.kind !== STUDIO_MEDIA_ACTION_KIND) throw new StateConflict("finished library action unavailable");
        // Library jobs have no production intent. The sweep still settles their ledger and retains every open liability.
        // A signed decline, and any other finish that kept no result, closes its request and frees its slot once nothing it reserved is open.
        await recoverFinishedStudioAssetGeneration(rt.db, address.accountId, act.actionId, (rt.clock ?? Date.now)());
        await assertStudioWorkActive(rt.db, address, epoch);
        return "delivered";
      }
    }
    // An executor change cannot turn the accepted assistant work into unquoted hosted work.
    if (act.kind === "version" && act.stageId === "shot-plan") {
      const revision = await readStudioArtifact(rt.db, { ...address, artifactId: act.artifactId, revision: act.revision });
      const id = revision?.revision.origin === "agent_proposal" ? revision.revision.proposalId : undefined;
      const shotAcceptance = id === undefined ? null : await readStudioShotAcceptance(rt.db, address, id);
      if (shotAcceptance !== null && shotAcceptance.state !== "obsolete") {
        if (shotAcceptance.slots === undefined || shotAcceptance.executor === undefined
          || studioDigest(await readAgentExecutor(rt.db, address.accountId)) !== studioDigest(shotAcceptance.executor)) throw new StudioProductionWaiting();
      }
    } else if (act.kind === "stage_call" && act.stageId === "shot-plan" && !await studioShotCallExecutorMatches(rt.db, address, act.callId, "follow-on")) {
      throw new StudioProductionWaiting();
    }
    // Editorial candidates start paid follow-ons only from their price-bound stage call, after the edit is derived.
    const candidateVersion = act.kind === "version" && ["cut", "sound-edit", "picture", "mix", "titles-captions"].includes(act.stageId)
      && (await readStudioArtifact(rt.db, { ...address, artifactId: act.artifactId, revision: act.revision }))?.revision.origin === "agent_proposal";
    let held = false;
    let boardAtIntent: number | null | undefined;
    for (const step of STUDIO_AFTER_ACT_STEPS) {
      if (candidateVersion && step.name !== "editorial") continue;
      if (act.kind === "make_ready" && step.name !== "agent" && step.name !== "editorial") continue;
      if (step.name === "agent" && (act.kind === "proposal_accepted" || act.kind === "plan_assessed" || act.kind === "action_finished" || act.kind === "retry")) continue;
      await assertStudioWorkActive(rt.db, address, epoch);
      if (scope !== undefined) await assertStudioReplayScope(rt.db, address, epoch, scope);
      if (step.name === "intent" && scope === undefined && rt.media !== undefined) {
        // A concurrent delivery may publish the board and then lose the race to complete the request.
        const path = studioArtifactPointerPath(address.accountId, address.productionId, "board");
        boardAtIntent = (await rt.db.get<{ revision: number }>(path))?.revision ?? null;
      }
      if (step.name === "study") {
        await finalizeStudioShotAcceptance(rt, address, act, epoch, scope);
        if (scope?.source.kind === "journal" && act.kind === "version" && act.stageId === "shot-plan") {
          const revision = await readStudioArtifact(rt.db, { ...address, artifactId: act.artifactId, revision: act.revision });
          const id = revision?.revision.origin === "agent_proposal" ? revision.revision.proposalId : undefined;
          const accepted = id === undefined ? null : await readStudioShotAcceptance(rt.db, address, id);
          if (accepted !== null && accepted.state !== "pending" && studioResumeShotAcceptanceMatches(scope.release, epoch, {
            candidateId: accepted.candidateId, callId: accepted.callId, acceptanceDigest: studioShotAcceptanceDigest(accepted),
            journal: { key: scope.source.key, tokenId: scope.source.tokenId },
          })) return "delivered";
        }
      }
      try { await step.run(rt, address, act, epoch, scope, boardAtIntent); }
      catch (error) {
        if ((scope !== undefined || epoch !== null) && error instanceof StudioFollowOnHeld) { held = true; continue; }
        if (act.kind !== "action_finished" || !(error instanceof StudioRendererWaiting)) throw error;
      }
    }
    await assertStudioWorkActive(rt.db, address, epoch);
    return held ? "held" : "delivered";
  } catch (error) {
    if (error instanceof StudioWorkStopped) return "stopped";
    const fence = await readStudioWorkFence(rt.db, address);
    if (fence.state !== "active" || (epoch !== undefined && fence.epoch !== epoch)) return "stopped";
    throw error;
  }
}
