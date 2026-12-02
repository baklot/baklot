import { randomUUID } from "node:crypto";
import { serializeOtio } from "../../../../../assembly/src/otio/index.ts";
import { withArtifactScope } from "../../../../../core/src/gcs-store.ts";
import type { ArtifactRef, CreativeStation } from "../../../../../core/src/studio/common.ts";
import { validateMix, type Mix } from "../../../../../core/src/studio/documents/mix.ts";
import { validatePictureTreatment, type PictureTreatment } from "../../../../../core/src/studio/documents/picture-treatment.ts";
import { validateTitles, type Titles } from "../../../../../core/src/studio/documents/titles.ts";
import type { StudioEditorialRender } from "../../../../../core/src/studio/editorial-render.ts";
import type { StudioProgramPlan } from "../../../../../core/src/studio/program-render.ts";
import type { StudioReviewSource } from "../../../../../core/src/studio/review-media.ts";
import { StateConflict } from "../../production-state.ts";
import { loadJsonValue } from "../../state-values.ts";
import { readStudioArtifact } from "../artifact-store.ts";
import { readStageAgentState } from "../agent-records.ts";
import { studioArtifactPointerPath, studioDigest, studioFinalProgramArtifact, studioProductionScope, type StudioArtifactSnapshot, type StudioRuntime } from "../contract.ts";
import { productionMedium } from "../commission-store.ts";
import { readStudioProductionView } from "../controller.ts";
import { StudioControllerRefused, type StudioAddress } from "../controller-core.ts";
import { graphStateOf } from "../evaluation.ts";
import { StudioProductionWaiting } from "../held-gates.ts";
import { studioArtifactCurrency, studioArtifactInputDigest } from "../graph.ts";
import { lockStudioProduce, resolveStudioUnits, studioProduceLockCurrent } from "../lock.ts";
import type { StudioMediaLaunch } from "../media-ports.ts";
import { STUDIO_GATE_RELEASE } from "../release-data.ts";
import { assertStudioWorkActive } from "../resume-hold.ts";
import { requestStudioReviewMedia, runStudioReviewMedia } from "../review-media.ts";
import { readStageBinding, readStageCalls, readStageCallsHead, readStageSourceFence, stageCallState, StudioStageCallRefused } from "../stage-calls.ts";
import { loadStudioStageRegistry, studioStageNotApplicable } from "../stage-registry.ts";
import { recordFinishingTechnique } from "../techniques/finishing-run.ts";
import { writeStudioCaptions } from "./captions.ts";
import { cutModelOfVersion, expandResolvedPassages, type StudioCutModel } from "./cut-model.ts";
import { readMediaFacts } from "./facts.ts";
import { studioRecordingLineage } from "../audio/lineage.ts";
import { canMakeFinal, colorReelModel, editorialStageScope, finishingInputStages, finishingLock, finishingStatusPath } from "./finishing-candidates.ts";
import { editorialPlanFacts } from "./timing.ts";
import { cutPlan, pausesPlan, reelPlan } from "./plans.ts";
import { FinishingPlanRefused, finishedPlan, gradedPlan, mixPlan, titledPlan } from "./plans-finishing.ts";
import { finishingReviewSource } from "./review-sources-finishing.ts";
import { editorialRenderFor, requestEditorialRender } from "./renders.ts";
import { programOtio } from "./timeline-file.ts";

interface Requested { readonly stageId: string; readonly renderId: string; readonly started: boolean }
type Input = StudioProgramPlan["inputs"][number];
const ref = ({ artifactId, revision, digest }: StudioArtifactSnapshot): ArtifactRef => ({ artifactId, revision, digest });


async function sourceInputs(rt: StudioRuntime, address: StudioAddress, model: StudioCutModel): Promise<{ readonly inputs: Input[]; readonly refs: ArtifactRef[] } | null> {
  if (!rt.media) return null;
  const refs = new Map<string, ArtifactRef>();
  for (const item of model.items) if (item.source) {
    const old = refs.get(item.source.artifactId);
    if (old && (old.digest !== item.source.digest || old.revision !== item.source.revision)) throw new StateConflict("conflicting cut media references");
    refs.set(item.source.artifactId, { artifactId: item.source.artifactId, revision: item.source.revision, digest: item.source.digest });
  }
  const inputs = new Map<string, Input>();
  for (const source of refs.values()) {
    if (inputs.has(source.digest)) continue;
    const media = await rt.media.store.stat(address, source.digest);
    if (!media) return null;
    inputs.set(source.digest, { digest: media.digest, bytes: media.bytes, mediaType: media.mediaType });
  }
  return { inputs: [...inputs.values()], refs: [...refs.values()] };
}

async function candidateContent(rt: StudioRuntime, address: StudioAddress, stageId: "picture" | "mix" | "titles-captions", artifactId: string): Promise<{ readonly id: string; readonly content: unknown; readonly ref: ArtifactRef } | null> {
  const { candidate } = await readStageAgentState(rt.db, address, stageId);
  if (!candidate || candidate.state !== "current" || candidate.kind !== "made") return null;
  const doc = candidate.documents.find((item) => item.artifactId === artifactId);
  if (!doc) return null;
  const current = await readStudioArtifact(rt.db, { ...address, artifactId });
  if ((current?.revision.revision ?? null) !== (doc.base?.revision ?? null) || (current?.revision.digest ?? null) !== (doc.base?.digest ?? null)) return null;
  return { id: candidate.candidateId, content: await loadJsonValue(rt.db, studioProductionScope(address.accountId, address.productionId), doc.content),
    ref: { artifactId, revision: (doc.base?.revision ?? 0) + 1, digest: doc.content.digest } };
}
function noteSupersededFinalAcceptance(callId: string, reason: "newer_call" | "finished_cut" | "edit_decision"): void {
  try { console.info(JSON.stringify({ event: "studio_final_checks_acceptance_superseded", callId, reason })); } catch { /* Logging must not prevent replay. */ }
}


/** A current Final checks acceptance attempts the real produce lock even without a render worker. */
export async function advanceFinalLock(rt: StudioRuntime, address: StudioAddress, options: { readonly expectedEpoch?: string | null | undefined; readonly expectedCallId?: string } = {}): Promise<void> {
  const epoch = (await assertStudioWorkActive(rt.db, address, options.expectedEpoch)).epoch;
  const calls = await readStageCallsHead(rt.db, address, "qc");
  if (!calls || calls.callIds.length === 0) {
    if (options.expectedCallId !== undefined) throw new StateConflict("the reviewed final checks call is missing");
    return;
  }
  const recorded = await readStageCalls(rt.db, address, "qc", calls);
  const medium = await productionMedium(rt.db, address);
  if (options.expectedCallId !== undefined) {
    const original = recorded.find((call) => call.id === options.expectedCallId);
    if (!original) throw new StateConflict("the reviewed final checks call is missing");
    if (original.call !== "accept") return;
    if (stageCallState(recorded, original.binding.digest)?.id !== original.id) {
      noteSupersededFinalAcceptance(original.id, "newer_call");
      return;
    }
    // The accepted render and its edit input are immutable; a newer revision proves supersession even when @locked is unavailable.
    const finished = original.binding.artifacts.find((item) => item.artifactId === studioFinalProgramArtifact(medium));
    if (!finished) throw new StudioProductionWaiting();
    const reviewed = await readStudioArtifact(rt.db, { ...address, artifactId: finished.artifactId, revision: finished.revision });
    if (!reviewed || reviewed.revision.digest !== finished.digest) throw new StateConflict("the reviewed finished cut is unavailable");
    if (reviewed.pointer.revision !== finished.revision || reviewed.pointer.digest !== finished.digest) {
      noteSupersededFinalAcceptance(original.id, "finished_cut");
      return;
    }
    const edit = reviewed.revision.inputs?.find((item) => item.artifactId === "edit-decision");
    if (!edit) throw new StudioProductionWaiting();
    const currentEdit = await readStudioArtifact(rt.db, { ...address, artifactId: "edit-decision" });
    if (!currentEdit) throw new StudioProductionWaiting();
    if (currentEdit.revision.revision !== edit.revision || currentEdit.revision.digest !== edit.digest) {
      noteSupersededFinalAcceptance(original.id, "edit_decision");
      return;
    }
  }
  const { view, decision } = await finishingLock(rt, address);
  if (!decision) {
    if (options.expectedCallId !== undefined) throw new StudioProductionWaiting();
    return;
  }
  if (await studioProduceLockCurrent(rt.db, address, view)) return;
  const binding = await readStageBinding(rt.db, address, loadStudioStageRegistry().byId.qc, rt.release ?? STUDIO_GATE_RELEASE);
  const accepted = stageCallState(recorded, binding.binding.digest);
  if (accepted?.call !== "accept" || (options.expectedCallId !== undefined && accepted.id !== options.expectedCallId)) return;
  if (!(await canMakeFinal(rt, address)).ok) {
    if (options.expectedCallId !== undefined) throw new StudioProductionWaiting();
    return;
  }
  const source = await readStageSourceFence(rt.db, address);
  try {
    const lockOptions = { release: rt.release ?? STUDIO_GATE_RELEASE, maxClockSkewMs: rt.maxClockSkewMs, expectedEpoch: epoch, ...(rt.clock ? { clock: rt.clock } : {}) };
    await resolveStudioUnits(rt.db, address, lockOptions);
    const refreshed = await readStageBinding(rt.db, address, loadStudioStageRegistry().byId.qc, lockOptions.release).catch((error: unknown) => {
      if (error instanceof StudioStageCallRefused && error.code === "view_changed") throw new StateConflict("the final checks binding moved");
      throw error;
    });
    if (studioDigest(refreshed.binding) !== studioDigest(binding.binding)) throw new StateConflict("the final checks binding moved");
    if (studioDigest(await readStageCallsHead(rt.db, address, "qc")) !== studioDigest(calls)) throw new StateConflict("the final checks call moved");
    // Each stage Final checks reads is fenced where the lock commits: a call sent back after this point refuses the lock.
    const inputs = await Promise.all((await finishingInputStages(rt, address, view.state)).map(async (stage) => ({
      stageId: stage.id, binding: await readStageBinding(rt.db, address, stage, lockOptions.release), callsHead: await readStageCallsHead(rt.db, address, stage.id),
    })));
    await lockStudioProduce(rt.db, address, { ...lockOptions, finalAcceptance: { binding: refreshed, callsHead: calls, inputs } });
    await rt.db.transaction(async (tx) => {
      await assertStudioWorkActive(tx, address, epoch);
      const existing = await tx.get(finishingStatusPath(address));
      if (existing !== null) tx.delete(finishingStatusPath(address));
    });
  } catch (error) {
    if (!(error instanceof StudioControllerRefused)) throw error;
    const reason = error.reasons[0] ?? error.message;
    await rt.db.transaction(async (tx) => {
      await assertStudioWorkActive(tx, address, epoch);
      const [pointer, currentSource, currentCalls] = await Promise.all([
        tx.get<{ readonly digest: string }>(studioArtifactPointerPath(address.accountId, address.productionId, "edit-decision")),
        readStageSourceFence(tx, address), readStageCallsHead(tx, address, "qc"),
      ]);
      if (pointer?.digest !== decision.digest || studioDigest(source) !== studioDigest(currentSource) || studioDigest(calls) !== studioDigest(currentCalls)) throw new StateConflict("the finishing call moved");
      tx.set(finishingStatusPath(address), { format: "studio-finishing-status-v1", editDigest: decision.digest, sourceDigest: studioDigest(source), callsDigest: studioDigest(calls), reason });
    });
    if (options.expectedCallId !== undefined) throw new StudioProductionWaiting();
  }
}

/** Request all finishing renders whose source and human prerequisites are current. */
export async function advanceFinishing(rt: StudioRuntime, address: StudioAddress, options: { readonly expectedEpoch?: string | null; readonly stageId?: CreativeStation; readonly retryFailed?: boolean } = {}): Promise<{ readonly renders: readonly Requested[] }> {
  const renders: Requested[] = [];
  if (options.stageId === undefined) await advanceFinalLock(rt, address, { expectedEpoch: options.expectedEpoch });
  if (!rt.media || !rt.editorial) return { renders };
  const epoch = (await assertStudioWorkActive(rt.db, address, options.expectedEpoch)).epoch;
  const reqRt = { ...rt, media: rt.media, editorial: rt.editorial };
  const { view, decision: locked } = await finishingLock(rt, address);
  const state = view.state;
  const geometry = editorialPlanFacts(state);
  if (geometry === null) return { renders };
  const soundOnly = geometry.medium === "audio";
  const registry = loadStudioStageRegistry();
  const scope = await editorialStageScope(rt, address, state);
  const applicable = (id: CreativeStation) => studioStageNotApplicable(registry, id, scope) === null;
  const decision = state.artifacts.get("edit-decision");
  if (!decision) {
    if (!applicable("picture")) return { renders };
    if (options.stageId !== undefined && options.stageId !== "picture") return { renders };
    const model = await colorReelModel(rt, address, state);
    if (!model) return { renders };
    const sources = await sourceInputs(rt, address, model);
    if (!sources) return { renders };
    if (!state.plan.ok) return { renders };
    const plan = state.plan.plan;
    const reel = reelPlan({ model, width: plan.resolution.width, height: plan.resolution.height, inputs: sources.inputs, duckRampFrames: model.soundEdit.duckRampFrames });
    const picture = state.artifacts.get("picture-treatment");
    const grade = validatePictureTreatment(picture?.content);
    const candidate = await candidateContent(rt, address, "picture", "picture-treatment");
    const proposed = validatePictureTreatment(candidate?.content);
    if (!grade.valid && !proposed.valid) return { renders };
    const asCut = await requestEditorialRender(reqRt, address, { kind: "reel", subject: { stageId: "picture", version: null, candidateId: "reel" },
      plan: reel, inputs: sources.refs, writes: null, timeline: null }, { expectedEpoch: epoch, retryFailed: options.retryFailed === true });
    if (asCut.state !== "finished" || asCut.started) renders.push({ stageId: "picture", renderId: asCut.renderId, started: asCut.started });
    const requests: { readonly treatment: PictureTreatment; readonly version: number | null; readonly candidateId: string | null; readonly docs: readonly ArtifactRef[] }[] = [];
    if (grade.valid && picture) requests.push({ treatment: grade.value, version: picture.revision, candidateId: null, docs: [ref(picture)] });
    if (proposed.valid && candidate) requests.push({ treatment: proposed.value, version: null, candidateId: candidate.id, docs: [candidate.ref] });
    for (const item of requests) {
      const result = await requestEditorialRender(reqRt, address, { kind: "graded", subject: { stageId: "picture", version: item.version, candidateId: item.candidateId },
        plan: gradedPlan(reel, item.treatment), inputs: [...sources.refs, ...item.docs], writes: null, timeline: null }, { expectedEpoch: epoch, retryFailed: options.retryFailed === true });
      if (result.state !== "finished" || result.started) renders.push({ stageId: "picture", renderId: result.renderId, started: result.started });
    }
    return { renders };
  }
  const authored = await cutModelOfVersion(rt.db, address, decision.revision);
  if (!authored) return { renders };
  const model = expandResolvedPassages(authored, state);
  if (model.items.some((item) => item.track === "V1" && item.source === null)) return { renders };
  const sources = await sourceInputs(rt, address, model);
  if (!sources) return { renders };
  for (const item of sources.refs) {
    const live = state.artifacts.get(item.artifactId);
    if (!live || live.revision !== item.revision || live.digest !== item.digest) return { renders };
  }
  const base = cutPlan({ model, width: geometry.width, height: geometry.height, inputs: sources.inputs, duckRampFrames: model.soundEdit.duckRampFrames });
  const picture = state.artifacts.get("picture-treatment"), mix = state.artifacts.get("mix"), titles = state.artifacts.get("titles");
  const currentGrade = validatePictureTreatment(picture?.content), currentMix = validateMix(mix?.content), currentTitles = validateTitles(titles?.content);
  const stageWanted = (id: CreativeStation) => applicable(id) && (options.stageId === undefined || options.stageId === id);
  const request = async (stageId: CreativeStation, program: StudioProgramPlan, subject: { readonly version: number | null; readonly candidateId: string | null }, docs: readonly StudioArtifactSnapshot[], writes: StudioEditorialRender["writes"] = null, timeline: StudioEditorialRender["timeline"] = null, proposed: readonly ArtifactRef[] = []) => {
    const result = await requestEditorialRender(reqRt, address, { kind: program.kind, subject: { stageId, ...subject }, plan: program,
      inputs: [...docs.map(ref), ...sources.refs, ...proposed], writes, timeline }, { expectedEpoch: epoch, retryFailed: options.retryFailed === true });
    if (result.state !== "finished" || result.started) renders.push({ stageId, renderId: result.renderId, started: result.started });
  };
  const accepted = async (id: "picture" | "mix" | "titles-captions" | "qc") => {
    const binding = await readStageBinding(rt.db, address, registry.byId[id], rt.release ?? STUDIO_GATE_RELEASE);
    return stageCallState(await readStageCalls(rt.db, address, id), binding.binding.digest)?.call === "accept";
  };
  if (stageWanted("picture")) {
    if (currentGrade.valid && picture) await request("picture", gradedPlan(base, currentGrade.value), { version: picture.revision, candidateId: null }, [decision, picture]);
    const candidate = await candidateContent(rt, address, "picture", "picture-treatment");
    const grade = validatePictureTreatment(candidate?.content);
    if (candidate && grade.valid) await request("picture", gradedPlan(base, grade.value), { version: null, candidateId: candidate.id }, [decision], null, null, [candidate.ref]);
  }
  if (!locked) return { renders };
  if (stageWanted("titles-captions") && soundOnly) {
    // A recording's captions come from its transcript, so there are no pauses to measure first.
    await writeStudioCaptions(rt.db, address, { expectedEpoch: epoch, ...(rt.release ? { release: rt.release } : {}), ...(rt.clock ? { clock: rt.clock } : {}) });
  } else if (stageWanted("titles-captions")) {
    const voices = model.items.filter((item) => item.track === "A1" && item.source !== null);
    const facts = await readMediaFacts(rt.db, address, voices.map((item) => item.source!.digest));
    const waiting = new Set(voices.filter((item) => facts.get(item.source!.digest)?.silences == null).map((item) => item.source!.digest));
    if (waiting.size) {
      const audio = sources.inputs.filter((item) => waiting.has(item.digest));
      const audioRefs = sources.refs.filter((item) => waiting.has(item.digest));
      if (audio.length === waiting.size) {
        const result = await requestEditorialRender(reqRt, address, { kind: "pauses", subject: { stageId: "titles-captions", version: null, candidateId: `pauses_${decision.revision}` },
          plan: pausesPlan({ fps: model.fps, inputs: audio }), inputs: [ref(decision), ...audioRefs], writes: null, timeline: null }, { expectedEpoch: epoch, retryFailed: options.retryFailed === true });
        if (result.state !== "finished" || result.started) renders.push({ stageId: "titles-captions", renderId: result.renderId, started: result.started });
      }
    } else if (voices.length) await writeStudioCaptions(rt.db, address, { expectedEpoch: epoch, ...(rt.release ? { release: rt.release } : {}), ...(rt.clock ? { clock: rt.clock } : {}) });
  }
  const gradeAccepted = applicable("picture") && currentGrade.valid && picture && await accepted("picture") ? currentGrade.value : null;
  if (stageWanted("mix") && state.policy.programLoudness) {
    const renderMix = async (value: Mix, subject: { readonly version: number | null; readonly candidateId: string | null }, proposed: readonly ArtifactRef[] = []) => {
      let program: StudioProgramPlan;
      try { program = mixPlan(base, value, state.policy); } catch (error) { if (error instanceof FinishingPlanRefused && error.code === "no_technique") return; throw error; }
      const binding = studioArtifactInputDigest(graphStateOf(state), "program-mix");
      const writes = subject.version !== null && mix && binding.ok ? { artifactId: "program-mix" as const, inputs: [ref(decision), ref(mix), ...studioRecordingLineage(sources.refs)], inputDigest: binding.digest } : null;
      await request("mix", program, subject, [decision, ...(subject.version !== null && mix ? [mix] : [])], writes, null, proposed);
    };
    if (currentMix.valid && mix && studioArtifactCurrency(graphStateOf(state), "mix").current) await renderMix(currentMix.value, { version: mix.revision, candidateId: null });
    const candidate = await candidateContent(rt, address, "mix", "mix");
    const value = validateMix(candidate?.content);
    if (candidate && value.valid) await renderMix(value.value, { version: null, candidateId: candidate.id }, [candidate.ref]);
  }
  // A sound-only production has no picture to put title cards on: its chapters are a document, never a render.
  if (stageWanted("titles-captions") && !soundOnly) {
    const renderTitles = async (value: Titles, subject: { readonly version: number | null; readonly candidateId: string | null }, proposed: readonly ArtifactRef[] = []) => {
      await request("titles-captions", titledPlan(base, value, gradeAccepted || null), subject, [decision, ...(subject.version !== null && titles ? [titles] : []), ...(gradeAccepted && picture ? [picture] : [])], null, null, proposed);
    };
    if (currentTitles.valid && titles && studioArtifactCurrency(graphStateOf(state), "titles").current) await renderTitles(currentTitles.value, { version: titles.revision, candidateId: null });
    const candidate = await candidateContent(rt, address, "titles-captions", "titles");
    const value = validateTitles(candidate?.content);
    if (candidate && value.valid) await renderTitles(value.value, { version: null, candidateId: candidate.id }, [candidate.ref]);
  }
  // A sound-only production finishes at its program mix: there is no finished render to make.
  if (stageWanted("qc") && !soundOnly && (await canMakeFinal(rt, address, { ignoreRenderFailure: true })).ok && currentGrade.valid && picture && currentMix.valid && mix && currentTitles.valid && titles) {
    const programMix = state.artifacts.get("program-mix");
    const currentFinished = state.artifacts.get("finished-cut");
    if (programMix && studioArtifactCurrency(graphStateOf(state), "program-mix").current && (!currentFinished || !studioArtifactCurrency(graphStateOf(state), "finished-cut").current)) {
      const stored = await rt.media.store.stat(address, programMix.digest);
      const binding = studioArtifactInputDigest(graphStateOf(state), "finished-cut");
      if (stored && binding.ok) {
        const types = new Map(sources.inputs.map((item) => [item.digest, item.mediaType]));
        const text = serializeOtio(programOtio(model, types, { productionId: address.productionId, width: geometry.width, height: geometry.height, seed: studioDigest(model.timeline) }));
        const owner = { ...address, unitId: "cut", operation: `timeline-${studioDigest(model.timeline).slice(7, 39)}` };
        const timeline = await withArtifactScope({ untilMs: Date.now() + rt.leaseMs }, () => rt.media!.store.put(owner, new TextEncoder().encode(text), "application/json", async (tx) => { await assertStudioWorkActive(tx, address, epoch); }, undefined, epoch));
        const output = finishedPlan(base, currentTitles.value, currentGrade.value,
          { digest: stored.digest, bytes: stored.bytes, mediaType: stored.mediaType }, { digest: timeline.digest, bytes: timeline.bytes, mediaType: timeline.mediaType });
        const inputs = [ref(decision), ref(picture), ref(titles), ref(programMix)];
        await request("qc", output, { version: (currentFinished?.revision ?? 0) + 1, candidateId: null }, [decision, picture, titles, programMix],
          { artifactId: "finished-cut", inputs, inputDigest: binding.digest }, { digest: timeline.digest });
      }
    }
  }
  return { renders };
}

/** Finish the review-copy handoff for the render's actual revision or candidate. */
export async function completeFinishingRender(rt: StudioRuntime, address: StudioAddress, record: StudioEditorialRender): Promise<void> {
  if (!rt.media || record.state !== "finished" || !["reel", "graded", "mix", "titled", "finished"].includes(record.kind)) return;
  const epoch = (await assertStudioWorkActive(rt.db, address, record.workEpoch)).epoch;
  if (record.kind === "reel") {
    const primary = await readStudioArtifact(rt.db, { ...address, artifactId: "picture-treatment" });
    const candidate = (await readStageAgentState(rt.db, address, "picture")).candidate;
    const keys: (number | string)[] = [];
    if (primary) keys.push(primary.revision.revision);
    if (candidate?.state === "current") keys.push(candidate.candidateId);
    for (const key of keys) {
      const graded = await editorialRenderFor(rt.db, address, "picture", key);
      if (graded?.state === "finished") await completeFinishingRender(rt, address, graded);
    }
    return;
  }
  await recordFinishingTechnique(rt, address, record);
  const stageId = record.subject.stageId;
  const primary = ({ picture: "picture-treatment", mix: "mix", "titles-captions": "titles", qc: "finished-cut" } as Readonly<Record<string, string>>)[stageId];
  if (!primary) return;
  const view = await readStudioProductionView(rt.db, address, rt.release ?? STUDIO_GATE_RELEASE);
  const version = record.subject.version ?? ((view.state.artifacts.get(primary)?.revision ?? 0) + 1);
  const source = await finishingReviewSource(rt, address, version, stageId);
  if (source) await finishReviewHandoff(rt, address, epoch, stageId, version, source);
  // A sound-only production locks on its program mix, so Final checks plays that exact revision: it has no finished render.
  if (record.writes?.artifactId === "program-mix") {
    const mixed = view.state.artifacts.get("program-mix");
    const made = record.outcome?.outputs.find((item) => item.name === "program");
    if (mixed && made?.digest === mixed.digest) {
      const final = await finishingReviewSource(rt, address, mixed.revision, "qc");
      if (final) await finishReviewHandoff(rt, address, epoch, "qc", mixed.revision, final);
    }
  }
}

/** Request the review copy of one stage's source and, once it is ready, let the stage read it. */
async function finishReviewHandoff(rt: StudioRuntime, address: StudioAddress, epoch: string | null, stageId: CreativeStation, version: number, source: StudioReviewSource): Promise<void> {
  if (!rt.media) return;
  const result: { failure?: unknown } = {};
  const jobs = rt.media.tool === null ? rt.media.jobs : {
    start: async (target: StudioMediaLaunch) => {
      try {
        await target.authorize();
        const state = await runStudioReviewMedia(rt as StudioRuntime & { media: NonNullable<StudioRuntime["media"]> }, address, target.id,
          { runner: `editorial-${randomUUID()}`, epoch: target.epoch, launchAttempt: target.attemptId });
        if (state.state !== "finished") throw new StateConflict(`review copy ${state.state}: ${state.failure?.code ?? "not ready"}`);
        return true;
      } catch (error) {
        result.failure = error;
        return false;
      }
    },
  };
  const media = { ...rt.media, jobs };
  const requested = await requestStudioReviewMedia({ ...rt, media }, address, source, null, async (tx) => { await assertStudioWorkActive(tx, address, epoch); }, epoch);
  if (result.failure !== undefined) throw result.failure;
  if (requested.state.state !== "finished") return;
  // This callback reaches the stage registry, which imports this module; defer it until the render has settled.
  const { advanceStudioStageReads } = await import("../after-act.ts");
  await advanceStudioStageReads(rt, address, { kind: "media_ready", stageId, version }, epoch);
}
