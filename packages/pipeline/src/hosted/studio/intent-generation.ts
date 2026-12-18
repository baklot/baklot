import type { ArtifactRef } from "../../../../core/src/studio/common.ts";
import { validateConstraints } from "../../../../core/src/studio/documents/constraints.ts";
import { validateDirections } from "../../../../core/src/studio/documents/directions.ts";
import { validatePremise } from "../../../../core/src/studio/documents/premise.ts";
import { validateShotContract } from "../../../../core/src/studio/documents/shot-contract.ts";
import { validateCast } from "../../../../core/src/studio/documents/cast.ts";
import { hostedActionPath, StateConflict, type Action, type StateTransaction } from "../production-state.ts";
import { hostedOperationPath, type ProviderOperation } from "../operation-state.ts";
import { StateValueIntegrityError } from "../state-values.ts";
import { animaticGreenlightBudgetId } from "./animatic-greenlight.ts";
import { readStudioArtifact } from "./artifact-store.ts";
import { deriveStudioBoard } from "./board.ts";
import { studioDigest, type StudioBindingState, type StudioMediaActionPayload, type StudioRuntime, type StudioStudyAuthorization } from "./contract.ts";
import { loadStudioBindingState } from "./controller.ts";
import { outstandingStudioActions, type StudioAddress } from "./controller-core.ts";
import { studioArtifactCurrency, studioArtifactInputDigest } from "./graph.ts";
import { blockingStudioActions, enqueueStudioMediaJob, studioMediaJobIdentity, studioShotStudyWorkDigest, type StudioMediaEnqueueOptions, type StudioMediaJobInput } from "./media-jobs.ts";
import { StudioAdmissionHeld } from "./admission.ts";
import { studioProductionMusicDraft, studioProductionSpeechDraft, studioProductionVoiceLines } from "./production-audio.ts";
import { STUDIO_GATE_RELEASE } from "./release-data.ts";
import { studioPocStudyCurrent, studioPocStudyInputs } from "./poc-study-currency.ts";
import { sentFeedback } from "./study-feedback.ts";
import { studioPictureDesign, studioPictureDesignPrompt } from "./shot-design-render.ts";
import { readStageBinding, readStageCalls, readStageCallsHead, readStudioShotAcceptanceForCall, stageCallState, type StudioNoteSend } from "./stage-calls.ts";
import { loadStudioStageRegistry } from "./stage-registry.ts";

export type StudioStudyStage = "storyboard" | "proof-of-concept";
export type StudioStudyProgress =
  | { readonly kind: "waiting"; readonly reason: string }
  | { readonly kind: "queued"; readonly actionId: string; readonly boardRevision: number | null }
  | { readonly kind: "complete"; readonly boardRevision: number | null };

/** One study a stage still needs, with the identity its enqueue will carry. Computed without writing anything. */
export interface StudioStudyJobPlan {
  readonly input: StudioMediaJobInput;
  readonly logicalStepId: string;
  readonly inputDigest: string;
  /** Stable quote identity for a storyboard job; unrelated to its eventual action or call-head identity. */
  readonly workDigest?: string;
}
export type StudioStudyPlan =
  | { readonly kind: "waiting"; readonly reason: string }
  | { readonly kind: "complete" }
  | { readonly kind: "jobs"; readonly jobs: readonly StudioStudyJobPlan[] };
/** Read-only pricing plan. Its work digest omits action IDs and call authorization. */
export type StudioProspectiveStudyPlan =
  | { readonly kind: "waiting"; readonly reason: string }
  | { readonly kind: "complete" }
  | { readonly kind: "jobs"; readonly jobs: readonly { readonly input: StudioMediaJobInput; readonly workDigest: string }[] };

type StudyInputs = { readonly kind: "waiting"; readonly reason: string } | { readonly kind: "complete" }
  | { readonly kind: "jobs"; readonly jobs: readonly { readonly input: StudioMediaJobInput; readonly workDigest?: string }[] };

const SKETCH = "Rough pencil or marker storyboard sketch, a visual study rather than a finished plate. Do not render text, lettering, captions, labels, numbers or watermarks.";

async function acceptedInput(rt: StudioRuntime, address: StudioAddress, stageId: "shot-plan" | "directions", assumedCallId: string | null = null): Promise<StudioStudyAuthorization | null> {
  const stage = loadStudioStageRegistry().byId[stageId];
  const head = await readStageCallsHead(rt.db, address, stageId);
  const { binding, source } = await readStageBinding(rt.db, address, stage, rt.release ?? STUDIO_GATE_RELEASE());
  const call = stageCallState(await readStageCalls(rt.db, address, stageId, head), binding.digest);
  // A pricing preview assumes the acceptance the owner is about to make; nothing else reads it.
  if (assumedCallId !== null) return { stageId, callId: assumedCallId, bindingDigest: binding.digest, callsHeadDigest: studioDigest(head), source };
  if (call?.call !== "accept" || studioDigest(await readStageCallsHead(rt.db, address, stageId)) !== studioDigest(head)) return null;
  return { stageId, callId: call.id, bindingDigest: binding.digest, callsHeadDigest: studioDigest(head), source };
}

async function generatedFor(rt: StudioRuntime, address: StudioAddress, artifactId: string, unitId: string): Promise<boolean> {
  const artifact = await readStudioArtifact(rt.db, { ...address, artifactId });
  if (artifact?.revision.operationId === undefined) return false;
  const operation = await rt.db.get<ProviderOperation>(hostedOperationPath(address.accountId, artifact.revision.operationId));
  if (operation === null || operation.productionId !== address.productionId) return false;
  const action = await rt.db.get<Action>(hostedActionPath(address.accountId, operation.parentActionId));
  const payload = action?.payload as unknown as StudioMediaActionPayload | undefined;
  const result = action?.result;
  return action?.productionId === address.productionId && action.status === "succeeded" && payload?.unit.id === unitId &&
    result !== null && typeof result === "object" && !Array.isArray(result) && result.outcome === "result" &&
    result.artifactId === artifactId && result.revision === artifact.revision.revision && result.digest === artifact.revision.digest;
}

function prompt(parts: readonly (string | undefined)[], feedback: readonly string[]): string | null {
  const value = [SKETCH, ...parts.filter((part): part is string => part !== undefined && part.length > 0), ...feedback.map((body) => `Revision note: ${body}`)].join("\n");
  return value.length <= 2500 ? value : null;
}

/**
 * What a pricing preview assumes about the call the owner is about to make: the acceptance of `accepts` under `callId`, and
 * the notes the call sends. The planner then names the studies that call would start, by the rules it uses to start them.
 */
export interface StudioStudyAssumption {
  readonly callId: string;
  readonly accepts: "shot-plan" | "directions" | null;
  readonly sends: readonly StudioNoteSend[];
}

/**
 * Name every study the stage still needs, in plan order, without enqueuing or writing. A storyboard names one job per
 * shot that needs a study; a proof of concept names at most one. The caller decides what to enqueue and when.
 */
async function planStudioStudyInputs(rt: StudioRuntime, address: StudioAddress, stageId: StudioStudyStage, options: { readonly preview?: true; readonly assume?: StudioStudyAssumption; readonly prospectiveState?: StudioBindingState } = {}): Promise<StudyInputs> {
  if (rt.media === undefined) return { kind: "waiting", reason: "The media store is unavailable." };
  const assumedAcceptance = (id: "shot-plan" | "directions"): string | null => options.assume?.accepts === id ? options.assume.callId : null;
  const acceptanceStage = stageId === "storyboard" ? "shot-plan" : "directions";
  const initialAcceptance = await acceptedInput(rt, address, acceptanceStage, assumedAcceptance(acceptanceStage));
  if (initialAcceptance === null) return { kind: "waiting", reason: "The preceding stage has not been accepted." };
  const startedBy = { stageId: initialAcceptance.stageId, callId: initialAcceptance.callId };
  const confirmedShots = stageId === "storyboard" && options.assume === undefined
    ? await readStudioShotAcceptanceForCall(rt.db, address, initialAcceptance.callId) : null;
  // A pricing preview prices the studies whenever they can run, so work that is only waiting its turn is still counted.
  if (options.assume === undefined) {
    const outstanding = await outstandingStudioActions(rt.db, address);
    if ((await blockingStudioActions(rt.db, address, outstanding, undefined, options.preview === true)).length > 0) return { kind: "waiting", reason: "Another action is running." };
  }
  if (options.prospectiveState !== undefined && (stageId !== "storyboard" || options.assume?.accepts !== "shot-plan" || options.prospectiveState.productionId !== address.productionId)) throw new StateConflict("invalid prospective shot study state");
  const state = options.prospectiveState ?? await loadStudioBindingState(rt.db, address, rt.release ?? null);
  const rawConstraints = state.artifacts.get("constraints");
  const checkedConstraints = rawConstraints?.content == null ? null : validateConstraints(rawConstraints.content);
  if (checkedConstraints !== null && !checkedConstraints.valid) throw new StateValueIntegrityError("the constraints do not match their document schema");
  if (!checkedConstraints?.valid) return { kind: "waiting", reason: "Picture constraints are unavailable." };
  const constraints = checkedConstraints.value;
  const picture = constraints.timebase;
  if (picture.kind !== "picture") return { kind: "waiting", reason: "Picture constraints are unavailable." };
  const prohibited = constraints.prohibitions.filter((item) => item.kind !== "generated_imagery").map((item) => item.detail);
  if (stageId === "storyboard") {
    if (!state.plan.ok) return { kind: "waiting", reason: "The shot plan is unavailable." };
    const jobs: { input: StudioMediaJobInput; workDigest: string }[] = [];
    for (const shot of state.plan.plan.shots) {
      if (state.plan.plan.prohibitions.some((item) => item.kind === "generated_imagery" && (item.scope === "production" || item.shotId === shot.id))) continue;
      const artifactId = `board-study/${shot.id}`;
      const source = state.artifacts.get(`shot-contract/${shot.id}`);
      const checked = source?.content == null ? null : validateShotContract(source.content);
      if (!checked?.valid) throw new StateValueIntegrityError(`the shot contract ${shot.id} is unavailable or invalid`);
      const binding = studioArtifactInputDigest(state, artifactId);
      if (!binding.ok) return { kind: "waiting", reason: binding.reasons.join("; ") };
      const feedback = await sentFeedback(rt, address, stageId, shot.id, options.assume?.sends);
      const unitId = `study-${studioDigest({ artifactId, binding: binding.digest, feedback: feedback?.id ?? null, callId: startedBy.callId }).slice(7, 47)}`;
      const current = state.artifacts.get(artifactId);
      const retired = current !== undefined && state.artifacts.get("board")?.boardIndex?.retiredStudies.some((item) =>
        item.study.artifactId === artifactId && item.study.revision === current.revision && item.study.digest === current.digest) === true;
      if (current !== undefined && !retired && studioArtifactCurrency(state, artifactId).current && (feedback === null || await generatedFor(rt, address, artifactId, unitId))) continue;
      const contract = checked.value;
      const baseText = prompt([
        `Shot: ${contract.prompt}`, `Purpose: ${contract.narrativePurpose}`,
        contract.grammarRequest?.shotType === undefined ? undefined : `Shot type: ${contract.grammarRequest.shotType.replace(/_/g, " ")}`,
        contract.subjectAction === undefined ? undefined : `Action: ${contract.subjectAction}`,
        contract.cameraMotion === undefined ? undefined : `Camera: ${contract.cameraMotion}`,
        contract.requiredVisible.length === 0 ? undefined : `Must show: ${contract.requiredVisible.join("; ")}`,
        ...prohibited.map((detail) => `Prohibition: ${detail}`),
        ...contract.prohibitions.map((item) => `Prohibition: ${item.detail}`),
      ], feedback?.bodies ?? []);
      const design = studioPictureDesign(state, shot.id, "board-study");
      if (!design.ok) return { kind: "waiting", reason: design.reason };
      const text = baseText === null ? null : studioPictureDesignPrompt(baseText, design.elements);
      if (text === null || text.length > 2500) return { kind: "waiting", reason: "The study request exceeds the provider prompt limit." };
      const studyAuthorization = await acceptedInput(rt, address, acceptanceStage, assumedAcceptance(acceptanceStage));
      if (studyAuthorization?.callId !== startedBy.callId) return { kind: "waiting", reason: "The preceding stage has changed." };
      const input: StudioMediaJobInput = {
        operationClass: "board-study", unit: { kind: "storyboard", id: unitId }, stationId: "storyboard", scope: null,
        draft: { kind: "image", prompt: text, steering: [], width: picture.resolution.width, height: picture.resolution.height, aspect: picture.aspect },
        technique: null, pin: null, attempt: (current?.revision ?? 0) + 1,
        studyAuthorization,
        result: { artifactId, type: "board-study", summary: `Storyboard study for ${shot.id}`, inputs: [] },
      };
      const workDigest = studioShotStudyWorkDigest({
        artifactId, graphInputDigest: binding.digest, draft: input.draft,
        technique: input.technique, pin: input.pin, requiredCapabilities: input.requiredCapabilities ?? [],
        feedbackId: feedback?.contentDigest ?? null, replaces: current === undefined ? null : { revision: current.revision, digest: current.digest },
      });
      const confirmed = confirmedShots?.studies.find((item) => item.artifactId === artifactId);
      const authorized = confirmed === undefined ? input : { ...input, studyAuthorization: { ...studyAuthorization, shotStudy: { candidateId: confirmedShots!.candidateId, workDigest: confirmed.workDigest } } };
      jobs.push({ input: authorized, workDigest });
    }
    return jobs.length === 0 ? { kind: "complete" } : { kind: "jobs", jobs };
  }
  if (constraints.prohibitions.some((item) => item.kind === "generated_imagery")) return { kind: "waiting", reason: "Generated imagery is prohibited." };
  const directions = state.artifacts.get("directions");
  const premise = state.artifacts.get("premise");
  const checkedDirections = directions?.content == null ? null : validateDirections(directions.content);
  const checkedPremise = premise?.content == null ? null : validatePremise(premise.content);
  if (!checkedDirections?.valid || !checkedPremise?.valid || checkedDirections.value.chosen === undefined || !directions || !premise || !rawConstraints) return { kind: "waiting", reason: "A chosen direction and premise are needed." };
  const chosen = checkedDirections.value.alternatives[checkedDirections.value.chosen];
  if (!chosen) throw new StateValueIntegrityError("the chosen direction is unavailable");
  const inputs = studioPocStudyInputs(state.artifacts);
  if (inputs === null) return { kind: "waiting", reason: "A chosen direction and premise are needed." };
  const studies = [...state.artifacts.values()].filter((item) => /^poc-study\/[1-9][0-9]*$/.test(item.artifactId)).sort((a, b) => Number(b.artifactId.split("/")[1]) - Number(a.artifactId.split("/")[1]));
  const latest = studies[0];
  const feedback = await sentFeedback(rt, address, stageId, null, options.assume?.sends);
  const unitId = `study-${studioDigest({ inputs, feedback: feedback?.id ?? null, callId: startedBy.callId }).slice(7, 47)}`;
  if (latest !== undefined) {
    const revision = await readStudioArtifact(rt.db, { ...address, artifactId: latest.artifactId });
    if (studioPocStudyCurrent(revision?.revision.inputs ?? [], inputs) && (feedback === null || await generatedFor(rt, address, latest.artifactId, unitId))) return { kind: "complete" };
  }
  const text = prompt([chosen.text, checkedPremise.value.statement, ...prohibited.map((detail) => `Prohibition: ${detail}`)], feedback?.bodies ?? []);
  if (text === null) return { kind: "waiting", reason: "The study request exceeds the provider prompt limit." };
  const next = latest === undefined ? 1 : Number(latest.artifactId.split("/")[1]) + 1;
  if (!Number.isSafeInteger(next)) throw new StateConflict("study number exceeds the supported range");
  const studyAuthorization = await acceptedInput(rt, address, acceptanceStage, assumedAcceptance(acceptanceStage));
  if (studyAuthorization?.callId !== startedBy.callId) return { kind: "waiting", reason: "The preceding stage has changed." };
  const input: StudioMediaJobInput = {
    operationClass: "poc-study", unit: { kind: "proof-of-concept", id: unitId }, stationId: "proof-of-concept", scope: null,
    draft: { kind: "image", prompt: text, steering: [], width: picture.resolution.width, height: picture.resolution.height, aspect: picture.aspect },
    technique: null, pin: null, attempt: next,
    studyAuthorization,
    result: { artifactId: `poc-study/${next}`, type: "poc-study", summary: `Proof of concept study ${next}`, inputs },
  };
  return { kind: "jobs", jobs: [{ input }] };
}

/** The dispatch planner retains its existing job identities and reads the persisted binding state. */
export async function planStudioStudies(rt: StudioRuntime, address: StudioAddress, stageId: StudioStudyStage, options: { readonly preview?: true; readonly assume?: StudioStudyAssumption } = {}): Promise<StudioStudyPlan> {
  const plan = await planStudioStudyInputs(rt, address, stageId, options);
  if (plan.kind !== "jobs") return plan;
  return { kind: "jobs", jobs: await Promise.all(plan.jobs.map(async (job) => ({ ...job, ...await studioMediaJobIdentity(rt.db, address, job.input) }))) };
}

/** Quote a validated candidate overlay using the same study enumeration as dispatch, without publishing or starting work. */
export async function planProspectiveShotStudies(rt: StudioRuntime, address: StudioAddress, state: StudioBindingState, callId: string): Promise<StudioProspectiveStudyPlan> {
  const plan = await planStudioStudyInputs(rt, address, "storyboard", { prospectiveState: state, assume: { callId, accepts: "shot-plan", sends: [] } });
  if (plan.kind !== "jobs") return plan;
  return {
    kind: "jobs", jobs: plan.jobs.map(({ input, workDigest }) => {
      if (!workDigest) throw new StateConflict("storyboard study has no quote identity");
      return { input, workDigest };
    })
  };
}

/**
 * Enqueue at most one study: the first one the plan names. A completed study re-enters this function for the next, so
 * a stage never has two studies outstanding. The options carry the epoch and any reviewed release that authorizes it.
 */
export async function makeStudioStudies(rt: StudioRuntime, address: StudioAddress, input: { readonly stageId: StudioStudyStage } & StudioMediaEnqueueOptions): Promise<StudioStudyProgress> {
  if (input.stageId === "storyboard") await deriveStudioBoard(rt, address, input.expectedWorkEpoch ?? null);
  const plan = await planStudioStudies(rt, address, input.stageId);
  if (plan.kind === "waiting") return plan;
  if (plan.kind === "complete") return { kind: "complete", boardRevision: null };
  const first = plan.jobs[0]!;
  const { stageId: _stageId, ...options } = input;
  const queued = await enqueueStudioMediaJob(rt.db, address, first.input, { ...(rt.clock === undefined ? {} : { clock: rt.clock }), ...options });
  return { kind: "queued", actionId: queued.actionId, boardRevision: null };
}

export type StudioAnimaticSourceProgress =
  | { readonly kind: "waiting"; readonly reason: string }
  | { readonly kind: "queued"; readonly actionId: string }
  | { readonly kind: "complete" };

/**
 * Name the scratch narration and the temporary score the animatic still needs, in plan order, without enqueuing or writing
 * (X13: both run on L-PROV's media jobs, at the animatic station). A line or the score is needed when its artifact is
 * absent or no longer matches the script line, voice direction, cast, plan and direction it was made from.
 *
 * The state is loaded once, and every draft and the graph digest it is pinned to are that one snapshot's: an edit that lands
 * after the load cannot give an old draft the new digest. `options.load` is the seam a test counts the loads through.
 */
export async function planStudioAnimaticSources(rt: StudioRuntime, address: StudioAddress, options: { readonly preview?: true; readonly pricing?: true; readonly load?: typeof loadStudioBindingState } = {}): Promise<StudioStudyPlan> {
  if (rt.media === undefined) return { kind: "waiting", reason: "The media store is unavailable." };
  // A pricing preview prices the sources whenever they can run, so work that is only waiting its turn is still counted.
  if (options.pricing !== true) {
    const outstanding = await outstandingStudioActions(rt.db, address);
    if ((await blockingStudioActions(rt.db, address, outstanding, undefined, options.preview === true)).length > 0) return { kind: "waiting", reason: "Another action is running." };
  }
  const state = await (options.load ?? loadStudioBindingState)(rt.db, address, rt.release ?? null);
  if (!state.plan.ok) return { kind: "waiting", reason: "The shot plan is unavailable." };
  const plan = state.plan.plan;
  const castDocument = state.artifacts.get("cast");
  const cast = castDocument?.content == null ? null : validateCast(castDocument.content);
  if (cast === null || !cast.valid) return { kind: "waiting", reason: "The cast is unavailable." };
  const jobs: StudioStudyJobPlan[] = [];
  for (const line of studioProductionVoiceLines(plan)) {
    if (line.startFrame === null) continue;
    const artifactId = `scratch-narration/${line.id}`;
    const current = state.artifacts.get(artifactId);
    if (current !== undefined && studioArtifactCurrency(state, artifactId).current) continue;
    const draft = studioProductionSpeechDraft(line, cast.value);
    if (draft.kind === "held") return { kind: "waiting", reason: draft.detail };
    const binding = studioArtifactInputDigest(state, artifactId);
    if (!binding.ok) return { kind: "waiting", reason: binding.reasons.join("; ") };
    const input: StudioMediaJobInput = {
      operationClass: "scratch-narration", unit: { kind: "narration", id: `line-${studioDigest({ artifactId, binding: binding.digest }).slice(7, 47)}` }, stationId: "animatic", scope: null,
      draft: draft.draft, technique: null, pin: draft.pin ?? null, attempt: (current?.revision ?? 0) + 1, plannedInputDigest: binding.digest,
      result: { artifactId, type: "scratch-narration", summary: `Scratch narration for ${line.id}`, inputs: [] },
    };
    jobs.push({ input, ...(await studioMediaJobIdentity(rt.db, address, input)) });
  }
  const score = state.artifacts.get("temp-score");
  if (score === undefined || !studioArtifactCurrency(state, "temp-score").current) {
    const directions = state.artifacts.get("directions");
    const checked = directions?.content == null ? null : validateDirections(directions.content);
    if (!checked?.valid || checked.value.chosen === undefined) return { kind: "waiting", reason: "The temporary score needs a chosen direction." };
    const chosen = checked.value.alternatives[checked.value.chosen];
    if (!chosen) throw new StateValueIntegrityError("the chosen direction is unavailable");
    const frames = plan.shots.reduce((sum, shot) => sum + shot.targetFrames, 0);
    const seconds = Math.max(5, Math.ceil(frames / plan.fps));
    if (seconds > 240) return { kind: "waiting", reason: "The temporary score is longer than the music route makes." };
    const binding = studioArtifactInputDigest(state, "temp-score");
    if (!binding.ok) return { kind: "waiting", reason: binding.reasons.join("; ") };
    const input: StudioMediaJobInput = {
      operationClass: "temp-score", unit: { kind: "score", id: `score-${studioDigest({ artifactId: "temp-score", binding: binding.digest }).slice(7, 47)}` }, stationId: "animatic", scope: null,
      draft: studioProductionMusicDraft(plan, { number: 1, startFrame: 0, endFrame: frames, durationSeconds: seconds }, chosen.text, null),
      technique: null, pin: null, attempt: (score?.revision ?? 0) + 1, plannedInputDigest: binding.digest,
      result: { artifactId: "temp-score", type: "temp-score", summary: "Temporary score for the animatic", inputs: [] },
    };
    jobs.push({ input, ...(await studioMediaJobIdentity(rt.db, address, input)) });
  }
  return jobs.length === 0 ? { kind: "complete" } : { kind: "jobs", jobs };
}

/**
 * Enqueue the first source the animatic still needs. A finished job re-enters this function for the next, so none are outstanding together.
 * `requireGreenlight` makes the source a purchase under the owner's greenlight: its enqueue is refused, and its admission holds, whenever the
 * board's greenlight does not stand on the state read there. The requirement is not part of the source's identity.
 */
export async function makeStudioAnimaticSources(rt: StudioRuntime, address: StudioAddress, options: StudioMediaEnqueueOptions & { readonly requireGreenlight?: boolean } = {}): Promise<StudioAnimaticSourceProgress> {
  const plan = await planStudioAnimaticSources(rt, address);
  if (plan.kind === "waiting") return plan;
  if (plan.kind === "complete") return { kind: "complete" };
  const { requireGreenlight, ...enqueue } = options;
  const planned = plan.jobs[0]!;
  const job = planned.input;
  const budgetId = requireGreenlight === true && enqueue.spendBudgetId === undefined
    ? await animaticGreenlightBudgetId(rt.db, address, rt.release ?? null, planned) : enqueue.spendBudgetId;
  try {
    const queued = await enqueueStudioMediaJob(rt.db, address, requireGreenlight === true ? { ...job, requiresGreenlight: true } : job, { ...(rt.clock === undefined ? {} : { clock: rt.clock }), ...enqueue, ...(budgetId === undefined ? {} : { spendBudgetId: budgetId }) });
    return { kind: "queued", actionId: queued.actionId };
  } catch (error) {
    // A source no finite price covers is held here, before anything is queued, reserved or sent: the owner prices it with Make again.
    if (error instanceof StudioAdmissionHeld && error.reason === "spend_refused") return { kind: "waiting", reason: error.detail };
    throw error;
  }
}
