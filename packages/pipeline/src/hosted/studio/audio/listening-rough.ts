import type { ProductionPlanAudioV1 } from "../../../../../core/src/production-plan-audio-v1.ts";
import { randomBytes } from "node:crypto";
import type { StudioAgentWorkRecord } from "../../../../../core/src/studio/agent-work.ts";
import type { ArtifactRef } from "../../../../../core/src/studio/common.ts";
import type { StudioPointer } from "../../../../../core/src/studio/revision.ts";
import { validateAudioRelation } from "../../../../../core/src/studio/documents/audio-relation.ts";
import { castVoicePin, validateCast } from "../../../../../core/src/studio/documents/cast.ts";
import { validateDirections } from "../../../../../core/src/studio/documents/directions.ts";
import { validateVoiceDirection } from "../../../../../core/src/studio/documents/voice-direction.ts";
import { mediaRelativePath } from "../../../../../assembly/src/otio/convert.ts";
import { listeningRoughRequestDigest } from "../../../../../bridge/src/inspection/listening-rough.ts";
import type { ListeningRoughRequest } from "../../../../../bridge/src/inspection/listening-rough-types.ts";
import { REVIEW_MEDIA_TIMEOUT_MS } from "../../../../../bridge/src/sandbox-launch.ts";
import { StateConflict, type Json, type StateTransaction } from "../../production-state.ts";
import { STUDIO_LOUDNESS_STANDARDS, type StudioLoudnessStandard } from "../../../../../core/src/studio/loudness-standards.ts";
import type { StudioReviewSource } from "../../../../../core/src/studio/review-media.ts";
import { parseStudioAnimaticEvidence, studioAnimaticEvidencePath, type StudioAnimaticEvidenceRecord } from "../animatic-record.ts";
import { animaticSpendStillAuthorized } from "../animatic-greenlight.ts";
import { readStudioArtifact, writeStudioArtifact } from "../artifact-store.ts";
import { studioArtifactPointerPath, studioDigest, type StudioBindingState, type StudioListeningRoughAuthorization, type StudioRuntime } from "../contract.ts";
import { readStudioCallBudget } from "../call-budget.ts";
import { loadStudioBindingState } from "../controller.ts";
import { sameStudioCommitFence, studioCommitFence, type StudioAddress, type StudioReader } from "../controller-core.ts";
import { studioArtifactCurrency, studioArtifactInputDigest } from "../graph.ts";
import { enqueueStudioMediaJob, STUDIO_MUSIC_MAX_SECONDS, STUDIO_MUSIC_MIN_SECONDS, type StudioMediaJobInput } from "../media-jobs.ts";
import { requestStudioReviewMedia } from "../review-media.ts";
import { loadStudioReviewState, studioCurrentVersion } from "../review.ts";
import { assertStudioWorkActive, readStudioWorkFence } from "../resume-hold.ts";
import { readStageCallsHead } from "../stage-calls.ts";
import { readStudioListeningRoughAcceptance } from "./authorization.ts";
export { readStudioListeningRoughAcceptance } from "./authorization.ts";
import { STUDIO_GATE_RELEASE } from "../release-data.ts";
import { readStudioListeningAcceptance, type StudioListeningAcceptance } from "./acceptance-order.ts";
import { armStudioSendPermit } from "../send-permit.ts";
import { captureStudioAudioConsent, studioAudioReviewConsent } from "./consent.ts";
import { studioAudioLinesOf, studioAudioPlanOf, studioAudioRecordingsInOrder, studioAudioSpeakersOf } from "./plan.ts";

export class StudioListeningRoughRefused extends Error {
  constructor(readonly code: "unknown_mix_target" | "invalid_relations" | "invalid_sources", message: string) {
    super(message);
    this.name = "StudioListeningRoughRefused";
  }
}

/** A delivery target must be an explicitly named standard, never an assumed broadcast target. */
export function listeningRoughLoudness(plan: ProductionPlanAudioV1): StudioLoudnessStandard {
  for (const deliverable of plan.deliverables) {
    const found = STUDIO_LOUDNESS_STANDARDS.standards.find((standard) => standard.id === deliverable.output.mixTarget);
    if (found) return found;
  }
  const targets = plan.deliverables.map((deliverable) => deliverable.output.mixTarget);
  throw new StudioListeningRoughRefused("unknown_mix_target", targets.length ? `Unknown sound mix target: ${targets.join(", ")}.` : "No sound mix target is named.");
}


export type StudioListeningRoughProgress =
  | { readonly kind: "queued"; readonly actionId: string }
  | { readonly kind: "recorded"; readonly revision: number }
  | { readonly kind: "held"; readonly detail: string };

/** The music provider makes a bounded temporary score; the renderer loops it to the end of the rough. */
export function listeningRoughScoreSeconds(plan: ProductionPlanAudioV1): number {
  const seconds = Math.ceil(plan.recordings.reduce((sum, recording) => sum + recording.targetSamples, 0) / plan.sampleRate);
  return Math.min(STUDIO_MUSIC_MAX_SECONDS, Math.max(STUDIO_MUSIC_MIN_SECONDS, seconds));
}

function directionPauseSamples(value: string | undefined, rate: number): number {
  const match = value?.match(/(?:^|[^\d.])(\d+(?:\.\d+)?)\s*(?:seconds?|secs?|s)\b/i);
  const seconds = match ? Number(match[1]) : 0.5;
  if (!Number.isFinite(seconds) || seconds < 0 || seconds > 60) throw new StudioListeningRoughRefused("invalid_sources", "The voice pause is outside the supported range.");
  return Math.round(seconds * rate);
}
function plannedListeningRoughLines(state: StudioBindingState) {
  const plan = studioAudioPlanOf(state);
  const voice = validateVoiceDirection(state.artifacts.get("voice-direction")?.content);
  if (state.medium !== "audio" || !plan || !state.audioPlan?.ok || !voice.valid) throw new StudioListeningRoughRefused("invalid_sources", "The sound production plan or voice direction is unavailable.");
  const lineIds = new Set(plan.lines.map((line) => line.id));
  return studioAudioRecordingsInOrder(plan).map((recording) => {
    const placeholderId = `${recording.id}-place`;
    if (lineIds.has(placeholderId)) throw new StudioListeningRoughRefused("invalid_sources", `The placeholder ${placeholderId} conflicts with a script line.`);
    const names = studioAudioSpeakersOf(plan, recording).map((speaker) => speaker.name).join(", ");
    const minutes = Math.max(1, Math.round(recording.targetSamples / plan.sampleRate / 60));
    return {
      recording, lines: [
        ...studioAudioLinesOf(plan, recording.id).map((line) => {
          const direction = voice.value.lines.find((entry) => entry.lineId === line.id);
          if (!direction) throw new StudioListeningRoughRefused("invalid_sources", `Voice direction for ${line.id} is missing.`);
          return { id: line.id, text: line.text, pauseSamples: directionPauseSamples(direction.pauses, plan.sampleRate), placeholder: false };
        }),
        { id: placeholderId, text: `Here ${names} speak, for about ${minutes} minutes.`, pauseSamples: Math.round(plan.sampleRate * 0.5), placeholder: true },
      ]
    };
  });
}
function plannedListeningRoughRelations(state: StudioBindingState, plan: ProductionPlanAudioV1): ListeningRoughRequest["relations"][number][] {
  const ordered = studioAudioRecordingsInOrder(plan);
  const relations: ListeningRoughRequest["relations"][number][] = [];
  for (let index = 1; index < ordered.length; index++) {
    const from = ordered[index - 1]!, to = ordered[index]!;
    const artifact = state.artifacts.get(`audio-relation/${from.id}~${to.id}`);
    const relation = validateAudioRelation(artifact?.content);
    if (!artifact || !relation.valid || relation.value.from !== from.id || relation.value.to !== to.id) throw new StudioListeningRoughRefused("invalid_relations", `The relation from ${from.id} to ${to.id} is unavailable.`);
    relations.push({ from: from.id, to: to.id, relation: relation.value.relation, overlapSamples: relation.value.overlapSamples ?? 0 });
  }
  return relations;
}


export interface StudioListeningRoughSource {
  readonly artifactId: string;
  readonly operationClass: "scratch-narration" | "temp-score";
  readonly stationId: "screening";
  readonly durationSeconds: number | null;
  readonly text: string | null;
  readonly inputDigest: string;
}

/** List the actual missing or stale paid sources, or refuse when their inputs cannot be bound. */
export function studioListeningRoughSources(state: StudioBindingState): readonly StudioListeningRoughSource[] {
  const plan = studioAudioPlanOf(state);
  const cast = validateCast(state.artifacts.get("cast")?.content);
  const directions = validateDirections(state.artifacts.get("directions")?.content);
  if (!plan || state.medium !== "audio" || !state.audioPlan?.ok || !state.artifacts.has("production-plan") || !state.artifacts.has("script") || !state.artifacts.has("recording-plan") || !cast.valid || !directions.valid || !directions.value.chosen || !directions.value.alternatives[directions.value.chosen]) {
    throw new StudioListeningRoughRefused("invalid_sources", "The recording plan, cast, voice direction or chosen direction is unavailable.");
  }
  const narrator = cast.value.members.find((member) => member.role === "narrator");
  if (!narrator || narrator.role !== "narrator" || (narrator.provider !== "elevenLabs" && narrator.provider !== "atlasCloud")) throw new StudioListeningRoughRefused("invalid_sources", "The narrator's supported voice is unavailable.");
  listeningRoughLoudness(plan);
  plannedListeningRoughRelations(state, plan);
  const sources: StudioListeningRoughSource[] = [];
  const add = (artifactId: string, operationClass: StudioListeningRoughSource["operationClass"], durationSeconds: number | null, text: string | null) => {
    if (state.artifacts.has(artifactId) && studioArtifactCurrency(state, artifactId).current) return;
    const binding = studioArtifactInputDigest(state, artifactId);
    if (!binding.ok) throw new StudioListeningRoughRefused("invalid_sources", binding.reasons.join("; "));
    if (text !== null && (text.length === 0 || text.length > 5000 || !/\S/.test(text))) throw new StudioListeningRoughRefused("invalid_sources", `The narration for ${artifactId} is unavailable.`);
    sources.push({ artifactId, operationClass, stationId: "screening", durationSeconds, text, inputDigest: binding.digest });
  };
  for (const recording of plannedListeningRoughLines(state)) for (const line of recording.lines) add(`scratch-narration/${line.id}`, "scratch-narration", null, line.text);
  add("temp-score", "temp-score", listeningRoughScoreSeconds(plan), null);
  return sources;
}

/** The durable step identity used by both the maker and the price for its pending source. */
export function studioListeningRoughSourceStep(state: StudioBindingState, source: StudioListeningRoughSource): { readonly unit: StudioMediaJobInput["unit"]; readonly operationClass: StudioListeningRoughSource["operationClass"]; readonly attempt: number } {
  const plan = state.artifacts.get("production-plan");
  if (!plan) throw new StudioListeningRoughRefused("invalid_sources", "The sound production plan is unavailable.");
  const planRef = { artifactId: "production-plan", revision: plan.revision, digest: plan.digest };
  const identity: StudioMediaJobInput["unit"] = source.operationClass === "scratch-narration"
    ? { kind: "narration", id: `line-${studioDigest({ artifactId: source.artifactId, binding: source.inputDigest, planRef }).slice(7, 47)}` }
    : { kind: "score", id: `score-${studioDigest({ binding: source.inputDigest, planRef }).slice(7, 47)}` };
  return { unit: identity, operationClass: source.operationClass, attempt: (state.artifacts.get(source.artifactId)?.revision ?? 0) + 1 };
}



/** Queues one missing source per call, then renders and records a fenced sound-only animatic. */
export async function makeStudioListeningRough(
  rt: StudioRuntime,
  address: StudioAddress,
  options: { readonly startedBy: StudioAgentWorkRecord["startedBy"]; readonly expectedEpoch?: string | null; readonly spendBudgetId?: string; readonly expectedStages?: StudioListeningRoughAuthorization["stages"]; readonly expectedAcceptance?: StudioListeningAcceptance | null },
): Promise<StudioListeningRoughProgress> {
  const epoch = options.expectedEpoch === undefined ? (await readStudioWorkFence(rt.db, address)).epoch : options.expectedEpoch;
  await assertStudioWorkActive(rt.db, address, epoch);
  const fence = await studioCommitFence(rt.db, address);
  const state = await loadStudioBindingState(rt.db, address, rt.release ?? STUDIO_GATE_RELEASE());
  const plan = studioAudioPlanOf(state);
  if (state.medium !== "audio" || plan === null || !state.audioPlan?.ok) return { kind: "held", detail: "The sound production plan is unavailable." };
  const standard = listeningRoughLoudness(plan);
  if (rt.media?.tool?.listeningRough === undefined) return { kind: "held", detail: "The listening rough renderer is unavailable." };
  if (!await animaticSpendStillAuthorized(rt.db, address, state)) return { kind: "held", detail: "The recording plan greenlight no longer stands." };
  const assertStartedBy = async (reader: StudioReader) => {
    const review = await loadStudioReviewState(reader, address);
    const current = studioCurrentVersion(review, "plan", { kind: "production" });
    const latest = current?.decisions.filter((decision) => decision.decision !== undefined).reduce<typeof current.decisions[number] | null>(
      (previous, decision) => previous === null || decision.committedSequence > previous.committedSequence ? decision : previous, null,
    );
    const expected = latest?.decision === "approve" ? { kind: "decision", stageId: "shot-plan", id: latest.id, at: latest.createdAt, person: latest.actor } : null;
    if (expected === null || studioDigest(expected) !== studioDigest(options.startedBy)) throw new StateConflict("The recording plan approval changed.");
  };
  await assertStartedBy(rt.db);
  const planArtifact = state.artifacts.get("production-plan"), script = state.artifacts.get("script"), voiceArtifact = state.artifacts.get("voice-direction");
  const castArtifact = state.artifacts.get("cast"), recordingArtifact = state.artifacts.get("recording-plan"), directionArtifact = state.artifacts.get("directions");
  const cast = validateCast(castArtifact?.content), voice = validateVoiceDirection(voiceArtifact?.content), directions = validateDirections(directionArtifact?.content);
  if (!planArtifact || !script || !voiceArtifact || !castArtifact || !recordingArtifact || !directionArtifact || !cast.valid || !voice.valid || !directions.valid || !directions.value.chosen) return { kind: "held", detail: "The recording plan, cast, voice direction or chosen direction is unavailable." };
  const planRef = { artifactId: "production-plan", revision: planArtifact.revision, digest: planArtifact.digest };
  const consentSnapshot = await captureStudioAudioConsent(rt.db, address);
  const authoringRefs = [planRef, ...(await Promise.all([script, voiceArtifact, castArtifact, recordingArtifact, directionArtifact].map(async ({ artifactId, revision }) => {
    const own = await readStudioArtifact(rt.db, { ...address, artifactId, revision });
    return own === null ? null : { artifactId, revision, digest: own.revision.digest };
  }))).filter((ref): ref is ArtifactRef => ref !== null)];
  const chosen = directions.value.alternatives[directions.value.chosen];
  const narrator = cast.value.members.find((member) => member.role === "narrator");
  if (!chosen || !narrator || narrator.role !== "narrator" || (narrator.provider !== "elevenLabs" && narrator.provider !== "atlasCloud")) return { kind: "held", detail: "The narrator's supported voice is unavailable." };
  const acceptedStages = await readStudioListeningRoughAcceptance(rt, address);
  if (acceptedStages === null) return { kind: "held", detail: "The transcript and transitions are not accepted on their current inputs." };
  if (options.expectedStages !== undefined && studioDigest(options.expectedStages) !== studioDigest(acceptedStages)) return { kind: "held", detail: "The transcript or transitions changed before the listening rough could start." };
  const assertAccepted = async (tx: StateTransaction) => {
    await assertStartedBy(tx);
    for (const stage of acceptedStages) if (studioDigest(await readStageCallsHead(tx, address, stage.id)) !== stage.headDigest) throw new StateConflict("A listening rough source is no longer accepted.");
  };
  let relations: ListeningRoughRequest["relations"];
  try { relations = plannedListeningRoughRelations(state, plan); }
  catch (error) {
    if (error instanceof StudioListeningRoughRefused) return { kind: "held", detail: error.message };
    throw error;
  }
  const planned = plannedListeningRoughLines(state);
  const sources = new Map(studioListeningRoughSources(state).map((source) => [source.artifactId, source]));
  // Price discovery imports this maker dynamically; load its recovery helpers after both modules initialize.
  const price = sources.size === 0 ? null : await import("./listening-price.ts");
  const latest = options.expectedAcceptance === undefined ? await readStudioListeningAcceptance(rt.db, address) : options.expectedAcceptance;
  const queue = async (source: StudioListeningRoughSource, job: StudioMediaJobInput): Promise<StudioListeningRoughProgress> => {
    const context = { decisionId: options.startedBy.id, accepted: acceptedStages, latest, epoch, source };
    const recovery = await price?.listeningRecoveryBudget(rt.db, address, context);
    const spendBudgetId = recovery ?? options.spendBudgetId;
    const budget = spendBudgetId === undefined ? null : await readStudioCallBudget(rt.db, address, spendBudgetId);
    if (budget?.ceilingMicros == null || budget.allowance === undefined) {
      return { kind: "held", detail: "The confirmed price for the listening rough is unavailable. Nothing was queued or reserved." };
    }
    const guard = async (tx: StateTransaction) => {
      await assertAccepted(tx);
      if (!(await studioAudioReviewConsent(tx, address, new Date((rt.clock ?? Date.now)()).toISOString(), consentSnapshot, { refs: authoringRefs, digests: [] })).covered) throw new StateConflict("Recording consent is unavailable.");
      if (studioDigest(await readStudioListeningAcceptance(tx, address)) !== studioDigest(latest)) throw new StateConflict("The listening rough acceptance changed before enqueue.");
      const currentBudget = await readStudioCallBudget(tx, address, spendBudgetId!);
      if (currentBudget?.ceilingMicros == null || currentBudget.allowance === undefined || (recovery !== undefined && await price!.listeningRecoveryBudget(tx, address, context) !== recovery)) {
        throw new StateConflict("The confirmed price for the listening rough is unavailable.");
      }
    };
    const queued = await enqueueStudioMediaJob(rt.db, address, job, { ...(rt.clock ? { clock: rt.clock } : {}), ...(rt.release === undefined ? {} : { release: rt.release }), spendBudgetId: spendBudgetId!, expectedWorkEpoch: epoch, guard });
    return { kind: "queued", actionId: queued.actionId };
  };
  for (const recording of planned) for (const line of recording.lines) {
    const artifactId = `scratch-narration/${line.id}`;
    const source = sources.get(artifactId);
    if (!source) continue;
    const job: StudioMediaJobInput = {
      ...studioListeningRoughSourceStep(state, source), stationId: "screening", scope: null,
      draft: { kind: "speech", text: line.text, voice: { provider: narrator.provider, id: narrator.voiceId }, languageCode: null, settings: narrator.model === undefined ? null : (narrator.settings as Json | undefined) ?? null },
      technique: null, pin: castVoicePin(narrator), plannedInputDigest: source.inputDigest, requiresGreenlight: true,
      listeningAuthorization: { greenlightDecisionId: options.startedBy.id, stages: acceptedStages },
      result: { artifactId, type: "scratch-narration", summary: `Scratch narration for ${line.id}`, inputs: [planRef] },
    };
    return queue(source, job);
  }
  const oldScore = state.artifacts.get("temp-score");
  const scoreSource = sources.get("temp-score");
  if (scoreSource) {
    const job: StudioMediaJobInput = {
      ...studioListeningRoughSourceStep(state, scoreSource), stationId: "screening", scope: null,
      draft: { kind: "music", brief: chosen.text.slice(0, 1000), title: `${plan.title}, temporary score`.slice(0, 80), durationSeconds: listeningRoughScoreSeconds(plan), instrumental: true },
      technique: null, pin: null, plannedInputDigest: scoreSource.inputDigest, requiresGreenlight: true,
      listeningAuthorization: { greenlightDecisionId: options.startedBy.id, stages: acceptedStages },
      result: { artifactId: "temp-score", type: "temp-score", summary: "Temporary score for the listening rough", inputs: [planRef] },
    };
    return queue(scoreSource, job);
  }
  if (!oldScore) return { kind: "held", detail: "The temporary score is unavailable." };
  const existing = state.artifacts.get("animatic");
  if (existing?.animatic?.audio && studioArtifactCurrency(state, "animatic").current) {
    await requestStudioReviewMedia(rt as Parameters<typeof requestStudioReviewMedia>[0], address, existing.animatic.audio.reviewSource, null, undefined, epoch);
    return { kind: "recorded", revision: existing.revision };
  }
  const inputDigest = studioArtifactInputDigest(state, "animatic");
  if (!inputDigest.ok) return { kind: "held", detail: inputDigest.reasons.join("; ") };
  const refs: ArtifactRef[] = [];
  const addRef = (id: string) => {
    const artifact = state.artifacts.get(id);
    if (!artifact) throw new StudioListeningRoughRefused("invalid_sources", `${id} is unavailable.`);
    if (!refs.some((ref) => ref.artifactId === id)) refs.push({ artifactId: id, revision: artifact.revision, digest: artifact.digest });
    return artifact;
  };
  for (const id of ["production-plan", "script", "voice-direction", "recording-plan", ...relations.map((relation) => `audio-relation/${relation.from}~${relation.to}`), "temp-score"]) addRef(id);
  const score = await rt.media.store.stat(address, oldScore.digest);
  if (!score || !score.mediaType.startsWith("audio/")) return { kind: "held", detail: "The temporary score is unavailable." };
  const recordings: ListeningRoughRequest["recordings"][number][] = [];
  for (const entry of planned) {
    const lines: ListeningRoughRequest["recordings"][number]["lines"][number][] = [];
    for (const line of entry.lines) {
      const artifact = addRef(`scratch-narration/${line.id}`);
      const media = await rt.media.store.stat(address, artifact.digest);
      if (!media || !media.mediaType.startsWith("audio/") || media.durationSeconds === null || media.durationSeconds <= 0) return { kind: "held", detail: `Scratch narration for ${line.id} is unavailable.` };
      lines.push({ lineId: line.id, text: line.text, file: { digest: media.digest, mediaType: media.mediaType }, pauseSamples: line.pauseSamples, placeholder: line.placeholder });
    }
    recordings.push({ id: entry.recording.id, lines });
  }
  const identity = { productionId: address.productionId, planDigest: state.audioPlan.digest, rate: plan.sampleRate, mixTarget: standard.id, recordings, relations, score: { digest: score.digest, mediaType: score.mediaType } };
  const request: ListeningRoughRequest = { sourceDigest: listeningRoughRequestDigest(identity), ...identity };
  const guard = async (tx: StateTransaction) => {
    await assertStudioWorkActive(tx, address, epoch);
    await assertAccepted(tx);
    const mediaRefs = refs.filter((ref) => ref.artifactId === "temp-score" || ref.artifactId.startsWith("scratch-narration/"));
    if (!(await studioAudioReviewConsent(tx, address, new Date((rt.clock ?? Date.now)()).toISOString(), consentSnapshot, { refs: [...authoringRefs, ...mediaRefs], digests: mediaRefs.map((ref) => ref.digest) })).covered) throw new StateConflict("Recording consent is unavailable.");
    if (!sameStudioCommitFence(fence, await studioCommitFence(tx, address))) throw new StateConflict("The listening rough inputs changed.");
    const pointers = await Promise.all(refs.map((ref) => tx.get<StudioPointer>(studioArtifactPointerPath(address.accountId, address.productionId, ref.artifactId))));
    const moved = pointers.findIndex((pointer, index) => !pointer || pointer.revision !== refs[index]!.revision || pointer.digest !== refs[index]!.digest);
    if (moved !== -1) throw new StateConflict(`The listening rough input ${refs[moved]!.artifactId} changed.`);
  };
  const permit = await armStudioSendPermit(rt, address, { kind: "decoder", subject: request, expectedEpoch: epoch, ttlMs: REVIEW_MEDIA_TIMEOUT_MS + 60_000 + 2 * rt.maxClockSkewMs, guard });
  const runId = `render_${randomBytes(16).toString("hex")}`;
  const outcome = await rt.media.tool.listeningRough({ owner: { ...address, unitId: "animatic", operation: runId, workEpoch: epoch }, request, guard, send: permit });
  const timelineBytes = await rt.media.store.readRange(address, outcome.timeline.digest, { start: 0, end: outcome.timeline.bytes - 1 });
  if (!timelineBytes || timelineBytes.byteLength !== outcome.timeline.bytes) throw new StudioListeningRoughRefused("invalid_sources", "The rendered timeline is unavailable.");
  const timeline = new TextDecoder("utf-8", { fatal: true }).decode(timelineBytes);
  const version = (existing?.revision ?? 0) + 1, rate = 25;
  const frames = Math.max(1, Math.round(outcome.cueSheet.totalSamples * rate / plan.sampleRate));
  const subject = { artifactId: "animatic", revision: version, digest: outcome.timeline.digest };
  const textOf = new Map(planned.flatMap((recording) => recording.lines.map((line) => [line.id, line.text] as const)));
  const reviewSource: StudioReviewSource = {
    schemaVersion: 1, productionId: address.productionId, stageId: "screening", version, label: `Version ${version}`, title: "The listening rough", rate, frames,
    programs: [{ key: "DEFAULT_MEDIA", digest: outcome.program.digest, mediaType: outcome.program.mediaType }],
    tracks: [
      { id: "A1", kind: "Audio", label: "Voices", items: [{ id: "voices", label: "Voices", description: null, start: 0, duration: frames, source: { ...subject, start: 0, duration: frames } }] },
      { id: "A2", kind: "Audio", label: "Music", items: [{ id: "music", label: "Music", description: null, start: 0, duration: frames, source: null }] },
    ],
    markers: outcome.cueSheet.lines.map((line, index) => {
      const start = Math.min(frames - 1, Math.floor(line.startSample * rate / plan.sampleRate));
      const end = Math.max(start + 1, Math.min(frames, Math.ceil(line.endSample * rate / plan.sampleRate)));
      return { kind: "line" as const, id: line.lineId, label: `Line ${index + 1}`, text: [...(textOf.get(line.lineId) ?? line.lineId)].slice(0, 500).join(""), start, duration: end - start };
    }),
    joins: outcome.cueSheet.relations.map((relation) => {
      const seconds = (relation.overlapSamples / plan.sampleRate).toFixed(1);
      const how = relation.relation === "none" ? "straight cut" : relation.relation === "continuous_bed" ? "the music runs under the change"
        : relation.relation === "j_cut" ? `the next voice starts ${seconds} seconds early` : `this voice carries ${seconds} seconds into the next`;
      return { at: Math.min(frames - 1, Math.round(relation.atSample * rate / plan.sampleRate)), before: relation.from, after: relation.to, label: `${relation.from} to ${relation.to}: ${how}` };
    }),
  };
  const peaks = new Map(outcome.linePeaks.map((line) => [line.lineId, line.peakDb]));
  const measurement = {
    format: "studio-animatic-measurement-v1" as const, animatic: subject,
    plan: { revision: planArtifact.revision, digest: state.audioPlan.digest, frames: outcome.cueSheet.totalSamples, fps: plan.sampleRate },
    frames: outcome.cueSheet.totalSamples, fps: plan.sampleRate, endGapFrames: Math.abs(outcome.durationSamples - outcome.cueSheet.totalSamples) <= Math.ceil(plan.sampleRate / 48000) ? 0 : outcome.durationSamples - outcome.cueSheet.totalSamples,
    integratedLufs: outcome.loudness.integratedLufs, truePeakDbtp: outcome.loudness.truePeakDbfs,
    lines: plan.lines.map((line) => {
      const placement = outcome.cueSheet.lines.find((entry) => entry.lineId === line.id);
      const peak = peaks.get(line.id);
      if (!placement || peak === undefined) throw new StudioListeningRoughRefused("invalid_sources", `The rendered line ${line.id} is unavailable.`);
      return { lineId: line.id, startFrame: placement.startSample, endFrame: placement.endSample, meanVolumeDb: peak };
    }),
    bundleDigest: outcome.timeline.digest, commands: outcome.commands,
  };
  const media = {
    [mediaRelativePath(outcome.voices.digest as never, outcome.voices.mediaType)]: outcome.voices,
    [mediaRelativePath(score.digest as never, score.mediaType)]: { digest: score.digest, bytes: score.bytes, mediaType: score.mediaType },
  };
  const evidence: StudioAnimaticEvidenceRecord = parseStudioAnimaticEvidence({
    format: "studio-animatic-evidence-v1", planRevision: planArtifact.revision, measurement, timeline, media,
    audio: { cueSheet: outcome.cueSheet, reviewSource, deliveryDirectionApplied: false, startedBy: options.startedBy },
    render: { renderId: runId, program: outcome.program },
  }, outcome.timeline.digest);
  const written = await writeStudioArtifact(rt.db, {
    ...address, artifactId: "animatic", type: "animatic", baseRevision: existing?.revision ?? null, content: null, digest: outcome.timeline.digest,
    author: { kind: "system", component: "studio-listening-rough" }, origin: "transform", summary: "Listening rough", inputs: refs, inputDigest: inputDigest.digest,
    lineage: { from: "sources", refs },
  }, { ...(rt.clock ? { clock: rt.clock } : {}), expectedEpoch: epoch, guard: async (tx) => { await guard(tx); tx.create(studioAnimaticEvidencePath(address, version), evidence); } });
  await requestStudioReviewMedia(rt as Parameters<typeof requestStudioReviewMedia>[0], address, reviewSource, null, undefined, epoch);
  return { kind: "recorded", revision: written.revision };
}
