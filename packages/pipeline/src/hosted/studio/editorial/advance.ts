import { createHash, randomUUID } from "node:crypto";
import { serializeOtio } from "../../../../../assembly/src/otio/index.ts";
import { withArtifactScope } from "../../../../../core/src/gcs-store.ts";
import type { ArtifactRef, CreativeStation } from "../../../../../core/src/studio/common.ts";
import { validateScript } from "../../../../../core/src/studio/documents/script.ts";
import { validateSoundEdit } from "../../../../../core/src/studio/documents/sound-edit.ts";
import { validateTimeline } from "../../../../../core/src/studio/documents/timeline.ts";
import type { StudioEditorialRender } from "../../../../../core/src/studio/editorial-render.ts";
import type { StudioProgramPlan } from "../../../../../core/src/studio/program-render.ts";
import { StateConflict } from "../../production-state.ts";
import { loadJsonValue } from "../../state-values.ts";
import { readStudioAgentCandidate } from "../agent-candidates.ts";
import { readAgentWork, readStageAgentState } from "../agent-records.ts";
import { readStudioArtifact } from "../artifact-store.ts";
import { studioDigest, studioProductionScope, type StudioArtifactSnapshot, type StudioBindingState, type StudioRuntime } from "../contract.ts";
import { readStudioProductionView } from "../controller.ts";
import type { StudioAddress } from "../controller-core.ts";
import { rederiveStudioEditDecision } from "../edit-decision.ts";
import { graphStateOf } from "../evaluation.ts";
import { studioArtifactCurrency, studioArtifactInputDigest } from "../graph.ts";
import type { StudioMediaLaunch } from "../media-ports.ts";
import { STUDIO_GATE_RELEASE } from "../release-data.ts";
import { upgradeStudioCutPolicy } from "../production-policy.ts";
import { assertStudioWorkActive, StudioWorkStopped } from "../resume-hold.ts";
import { requestStudioReviewMedia, runStudioReviewMedia } from "../review-media.ts";
import { loadStudioStageRegistry } from "../stage-registry.ts";
import { recordAcceptedEditorialCalls } from "./candidate-acceptance.ts";
import { cutModelOf, cutModelOfVersion, expandResolvedPassages, type StudioCutModel } from "./cut-model.ts";
import { readMediaFacts } from "./facts.ts";
import { advanceFinalLock, advanceFinishing, completeFinishingRender } from "./finishing-advance.ts";
import { advanceCutGates } from "./gates.ts";
import { cutPlan, probePlan, type ProgramInputs } from "./plans.ts";
import { requestEditorialRender } from "./renders.ts";
import { cutReviewSource } from "./review-sources.ts";
import { programOtio } from "./timeline-file.ts";
import { advanceSoundNoteMeasurements } from "./sound-notes.ts";
import { acceptedEditorialMedia, firstCutMediaComplete, takesAccepted } from "./timing.ts";

interface Requested { readonly stageId: string; readonly renderId: string; readonly started: boolean }
export interface EditorialAdvanceOptions { readonly expectedEpoch?: string | null; readonly stageId?: CreativeStation; readonly retryFailed?: boolean }

function ref(item: StudioArtifactSnapshot): ArtifactRef {
  return { artifactId: item.artifactId, revision: item.revision, digest: item.digest };
}

function currentMedia(state: StudioBindingState): ArtifactRef[] {
  const media = acceptedEditorialMedia(state);
  return [...media.takes.values(), ...media.voice.values(), ...media.music, ...media.sounds.map((item) => item.ref)]
    .sort((a, b) => a.artifactId.localeCompare(b.artifactId));
}

async function sourceInputs(rt: StudioRuntime, address: StudioAddress, refs: readonly ArtifactRef[]): Promise<ProgramInputs | null> {
  if (!rt.media) return null;
  const inputs = new Map<string, ProgramInputs[number]>();
  for (const source of refs) {
    if (inputs.has(source.digest)) continue;
    const item = await rt.media.store.stat(address, source.digest);
    if (item === null) return null;
    inputs.set(source.digest, { digest: item.digest, mediaType: item.mediaType, bytes: item.bytes });
  }
  return [...inputs.values()];
}

function modelRefs(model: StudioCutModel): ArtifactRef[] {
  const refs = new Map<string, ArtifactRef>();
  for (const item of model.items) if (item.source !== null) {
    const { artifactId, revision, digest } = item.source;
    const old = refs.get(artifactId);
    if (old && (old.revision !== revision || old.digest !== digest)) throw new StateConflict("cut names conflicting media revisions");
    refs.set(artifactId, { artifactId, revision, digest });
  }
  return [...refs.values()];
}

async function modelOfCandidate(rt: StudioRuntime, address: StudioAddress, state: StudioBindingState, candidateId: string): Promise<StudioCutModel | null> {
  const candidate = await readStudioAgentCandidate(rt.db, address, candidateId);
  if (!candidate || candidate.state !== "current" || candidate.kind !== "made") return null;
  const head = await readStageAgentState(rt.db, address, candidate.stageId);
  if (head.candidate?.candidateId !== candidateId) return null;
  const content = new Map<string, unknown>();
  for (const doc of candidate.documents) {
    const current = state.artifacts.get(doc.artifactId);
    if ((current?.revision ?? null) !== (doc.base?.revision ?? null) || (current?.digest ?? null) !== (doc.base?.digest ?? null)) return null;
    content.set(doc.artifactId, await loadJsonValue(rt.db, studioProductionScope(address.accountId, address.productionId), doc.content));
  }
  const timeline = validateTimeline(content.get("timeline") ?? state.artifacts.get("timeline")?.content);
  const sound = validateSoundEdit(content.get("sound-edit") ?? state.artifacts.get("sound-edit")?.content);
  const scriptData = state.artifacts.get("script")?.content;
  const script = scriptData === undefined || scriptData === null ? null : validateScript(scriptData);
  if (!timeline.valid || !sound.valid || (script !== null && !script.valid)) return null;
  const digests = [...timeline.value.items.map((item) => item.kind === "take" ? item.take.digest : item.digest), ...Object.values(sound.value.placements).map((item) => item.artifact.digest)];
  const facts = await readMediaFacts(rt.db, address, digests);
  return cutModelOf(timeline.value, sound.value, facts, script?.valid ? script.value : null, state.plan.ok ? state.plan.plan : null);
}

async function decisionSummary(rt: StudioRuntime, address: StudioAddress, state: StudioBindingState): Promise<string> {
  const previous = state.artifacts.get("edit-decision");
  if (!previous) return "The first full cut.";
  const documents = await Promise.all(["timeline", "sound-edit"].map((artifactId) => readStudioArtifact(rt.db, { ...address, artifactId })));
  for (const document of documents) {
    const proposalId = document?.revision.proposalId;
    if (!proposalId) continue;
    const candidate = await readStudioAgentCandidate(rt.db, address, proposalId);
    if (!candidate) continue;
    const work = await readAgentWork(rt.db, address, candidate.workId);
    if (work?.kind === "revise" && work.noteIds.length > 0) return work.notesStageId === "sound-edit"
      ? `Your notes on the sound of version ${previous.revision} answered.` : `Your notes on version ${previous.revision} answered.`;
    if (work?.startedBy.kind === "make_again") {
      const registry = loadStudioStageRegistry();
      return `Made again from the new ${registry.byId[work.startedBy.stageId].label}.`;
    }
  }
  return `Made again from the new ${documents[0]?.revision.revision !== undefined ? "Takes" : "Sound edit"}.`;
}

/** Queue work on the live epoch. A second pass reuses the same render identities and does not restart young jobs. */
export async function advanceEditorial(rt: StudioRuntime, address: StudioAddress, options: EditorialAdvanceOptions = {}): Promise<{ readonly renderIds: string[]; readonly started: boolean }> {
  const trace = (point: string) => { if (process.env["STUDIO_PASSAGES_TRACE"] === "1") console.error(`PASSAGES: advanceEditorial ${address.productionId} ${point}`); };
  trace("enter");
  if (!rt.editorial || !rt.media) {
    await advanceFinalLock(rt, address, options.expectedEpoch === undefined ? {} : { expectedEpoch: options.expectedEpoch });
    return { renderIds: [], started: false };
  }
  const epoch = (await assertStudioWorkActive(rt.db, address, options.expectedEpoch)).epoch;
  await upgradeStudioCutPolicy(rt.db, address, epoch, rt.clock);
  trace("policy");
  const requestRt = { ...rt, media: rt.media, editorial: rt.editorial };
  const renders: Requested[] = [];
  let view = await readStudioProductionView(rt.db, address, rt.release ?? STUDIO_GATE_RELEASE);
  trace("view");
  let state = view.state;
  if (!state.plan.ok) return { renderIds: [], started: false };
  const inputRefs = currentMedia(state);
  const facts = await readMediaFacts(rt.db, address, inputRefs.map((item) => item.digest));
  trace("facts");
  const missing = inputRefs.filter((item) => !facts.has(item.digest));
  const wantsInputProbe = options.stageId === undefined || ["cut", "continuity", "sound-edit", "cut-review"].includes(options.stageId);
  const fullInputsReady = firstCutMediaComplete(state);
  if (missing.length > 0 && fullInputsReady && wantsInputProbe) {
    const inputs = await sourceInputs(rt, address, missing);
    if (inputs) {
      const result = await requestEditorialRender(requestRt, address, {
        kind: "probe", subject: { stageId: "takes", version: state.artifacts.get("edit-decision")?.revision ?? 1, candidateId: null },
        plan: probePlan({ fps: state.plan.plan.fps, inputs }), inputs: missing, writes: null, timeline: null
      },
        { expectedEpoch: epoch, retryFailed: options.retryFailed === true });
      if (result.state !== "finished" || result.started) renders.push({ stageId: "cut", renderId: result.renderId, started: result.started });
    }
  }
  if (!state.artifacts.has("edit-decision") && takesAccepted(state)
    && (options.stageId === "picture" || options.stageId === undefined && !fullInputsReady)) {
    const takes = [...acceptedEditorialMedia(state).takes.values()].filter((item) => !facts.has(item.digest))
      .sort((a, b) => a.artifactId.localeCompare(b.artifactId));
    if (takes.length) {
      const inputs = await sourceInputs(rt, address, takes);
      if (inputs) {
        const result = await requestEditorialRender(requestRt, address, {
          kind: "probe", subject: { stageId: "picture", version: null, candidateId: "take-probe" },
          plan: probePlan({ fps: state.plan.plan.fps, inputs }), inputs: takes, writes: null, timeline: null
        },
          { expectedEpoch: epoch, retryFailed: options.retryFailed === true });
        if (result.state !== "finished" || result.started) renders.push({ stageId: "picture", renderId: result.renderId, started: result.started });
      }
    }
  }
  trace("probe");
  const timeline = state.artifacts.get("timeline"), sound = state.artifacts.get("sound-edit");
  if (timeline && sound && studioArtifactCurrency(graphStateOf(state), "timeline").current && studioArtifactCurrency(graphStateOf(state), "sound-edit").current) {
    await rederiveStudioEditDecision(rt.db, address, { expectedEpoch: epoch, release: rt.release ?? STUDIO_GATE_RELEASE, ...(rt.clock ? { clock: rt.clock } : {}), summary: await decisionSummary(rt, address, state) });
    view = await readStudioProductionView(rt.db, address, rt.release ?? STUDIO_GATE_RELEASE);
    state = view.state;
    await recordAcceptedEditorialCalls(rt, address, epoch);
  }
  trace("edit-decision");
  if (!state.plan.ok) return { renderIds: [], started: false };
  const decision = state.artifacts.get("edit-decision");
  const plan = state.plan.plan;
  async function request(authored: StudioCutModel, stageId: "cut" | "sound-edit", subject: { readonly version: number | null; readonly candidateId: string | null }, candidateRefs: readonly ArtifactRef[] = []): Promise<void> {
    // A resolved passage is drawn from the accepted takes of its segments; one that has not resolved has no picture and is refused below.
    const model = expandResolvedPassages(authored, state);
    if (model.items.some((item) => item.track === "V1" && item.source === null)) return;
    const sources = modelRefs(model);
    if (sources.some((source) => {
      const live = state.artifacts.get(source.artifactId);
      return !live || live.revision !== source.revision || live.digest !== source.digest;
    })) return;
    const media = await sourceInputs(rt, address, sources);
    if (!media) return;
    const program = cutPlan({ model, width: plan.resolution.width, height: plan.resolution.height, inputs: media, duckRampFrames: model.soundEdit.duckRampFrames });
    let writes: StudioEditorialRender["writes"] = null;
    let documentRefs: readonly ArtifactRef[] = candidateRefs;
    if (subject.version !== null) {
      if (!decision || decision.revision !== subject.version) return;
      const binding = studioArtifactInputDigest(graphStateOf(state), "cut-proxy");
      if (!binding.ok) return;
      const persisted = await readStudioArtifact(rt.db, { ...address, artifactId: "edit-decision", revision: decision.revision });
      if (!persisted || persisted.revision.digest !== decision.digest) return;
      documentRefs = [ref(decision), ...(persisted.revision.inputs ?? [])];
      writes = { artifactId: "cut-proxy", inputs: [ref(decision)], inputDigest: binding.digest };
    }
    const types = new Map(media.map((item) => [item.digest, item.mediaType]));
    const timelineData = new TextEncoder().encode(serializeOtio(programOtio(model, types, { productionId: address.productionId, width: plan.resolution.width, height: plan.resolution.height, seed: studioDigest(model.timeline) })));
    const timelineDigest = `sha256:${createHash("sha256").update(timelineData).digest("hex")}`;
    if (!await rt.media!.store.stat(address, timelineDigest)) {
      const owner = { ...address, unitId: "cut", operation: `timeline-${studioDigest(program).slice(7, 39)}` };
      const saved = await withArtifactScope({ untilMs: Date.now() + rt.leaseMs }, () => rt.media!.store.put(owner, timelineData, "application/json", async (tx) => { await assertStudioWorkActive(tx, address, epoch); }, undefined, epoch));
      if (saved.digest !== timelineDigest) throw new StateConflict("the timeline changed while it was stored");
    }
    const result = await requestEditorialRender(requestRt, address, {
      kind: "cut", subject: { stageId, ...subject }, plan: program,
      inputs: [...documentRefs, ...sources], writes, timeline: { digest: timelineDigest }
    }, { expectedEpoch: epoch, retryFailed: options.retryFailed === true });
    if (result.state !== "finished" || result.started) renders.push({ stageId, renderId: result.renderId, started: result.started });
  }
  const wantsCut = options.stageId === undefined || ["cut", "continuity", "sound-edit", "cut-review", "picture"].includes(options.stageId);
  if (wantsCut && decision && studioArtifactCurrency(graphStateOf(state), "edit-decision").current) {
    const model = await cutModelOfVersion(rt.db, address, decision.revision);
    if (model) await request(model, "cut", { version: decision.revision, candidateId: null });
  }
  for (const stageId of ["cut", "sound-edit"] as const) {
    if (options.stageId !== undefined && options.stageId !== stageId) continue;
    const { candidate } = await readStageAgentState(rt.db, address, stageId);
    if (candidate?.state !== "current") continue;
    const model = await modelOfCandidate(rt, address, state, candidate.candidateId);
    if (model) await request(model, stageId, { version: null, candidateId: candidate.candidateId },
      candidate.documents.map((doc) => ({ artifactId: doc.artifactId, revision: (doc.base?.revision ?? 0) + 1, digest: doc.content.digest })));
  }
  trace("candidates");
  if (wantsCut && options.stageId !== "picture" && decision && studioArtifactCurrency(graphStateOf(state), "cut-proxy").current) {
    await advanceCutGates(rt, address, { expectedEpoch: epoch });
  }
  trace("cut-gates");
  if (decision) renders.push(...await advanceSoundNoteMeasurements(rt, address, decision.revision, epoch, options.stageId, options.retryFailed === true));
  trace("sound-notes");
  const finishing = await advanceFinishing(rt, address, { expectedEpoch: epoch, ...(options.stageId === undefined ? {} : { stageId: options.stageId }), retryFailed: options.retryFailed === true });
  renders.push(...finishing.renders);
  trace("finishing");
  const visible = options.stageId === undefined ? renders : renders.filter((item) => item.stageId === options.stageId || (item.stageId === "cut" && ["continuity", "sound-edit", "cut-review", "picture"].includes(options.stageId!)));
  return { renderIds: [...new Set(visible.map((item) => item.renderId))], started: visible.some((item) => item.started) };
}

/** Install review copies after the job commits its output. Retrying this step reuses the review records. */
export async function completeEditorialRender(rt: StudioRuntime, address: StudioAddress, record: StudioEditorialRender): Promise<void> {
  if (!rt.media || !rt.editorial || record.state !== "finished") return;
  const epoch = (await assertStudioWorkActive(rt.db, address, record.workEpoch)).epoch;
  if (record.kind === "probe" && record.subject.stageId === "takes" && record.outcome?.status === "ok") {
    // Lazy loading avoids the after-act cycle while keeping render work off the front-door static closure.
    const { advanceStudioStageReads } = await import("../after-act.ts");
    await advanceStudioStageReads(rt, address, { kind: "make_ready", stageId: "cut", cause: "media_facts" }, epoch);
  }
  if (record.kind === "cut" && record.outcome !== null) {
    const output = record.outcome.outputs.find((item) => item.name === "program");
    const view = await readStudioProductionView(rt.db, address, rt.release ?? STUDIO_GATE_RELEASE);
    const decision = view.state.artifacts.get("edit-decision");
    let model: StudioCutModel | null;
    let version: number;
    if (record.subject.candidateId !== null) {
      model = await modelOfCandidate(rt, address, view.state, record.subject.candidateId);
      version = (decision?.revision ?? 0) + 1;
    } else {
      version = record.subject.version!;
      const proxy = view.state.artifacts.get("cut-proxy");
      model = decision?.revision === version && proxy?.digest === output?.digest && studioArtifactCurrency(graphStateOf(view.state), "cut-proxy").current
        ? await cutModelOfVersion(rt.db, address, version) : null;
    }
    if (output && model) {
      const stages: CreativeStation[] = record.subject.candidateId === null ? ["cut", "continuity", "sound-edit", "cut-review"] : [record.subject.stageId as CreativeStation];
      const ready: CreativeStation[] = [];
      for (const stageId of stages) {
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
        const audio = stageId === "sound-edit" ? record.outcome.outputs.find((item) => item.name === "audio" && item.mediaType === "audio/mp4") : null;
        const source = cutReviewSource(model, { productionId: address.productionId, digest: output.digest, ...(audio ? { audio: audio.digest } : {}) }, stageId, version);
        const requested = await requestStudioReviewMedia({ ...rt, media }, address, source, null, async (tx) => { await assertStudioWorkActive(tx, address, epoch); }, epoch);
        if (result.failure !== undefined) throw result.failure;
        if (requested.state.state === "finished") ready.push(stageId);
      }
      await advanceCutGates(rt, address, { expectedEpoch: epoch });
      // Lazy loading avoids the after-act cycle while keeping render work off the front-door static closure.
      const { advanceStudioStageReads } = await import("../after-act.ts");
      for (const stageId of ready) {
        try { await advanceStudioStageReads(rt, address, { kind: "media_ready", stageId, version }, epoch); }
        catch (error) {
          if (error instanceof StudioWorkStopped) throw error;
          if (error instanceof StateConflict) throw new StateConflict(`${stageId} review continuation: ${error.message}`);
          throw error;
        }
      }
    }
  }
  if (["reel", "graded", "mix", "titled", "finished"].includes(record.kind)) {
    await completeFinishingRender(rt, address, record);
    await advanceCutGates(rt, address, { expectedEpoch: epoch });
  }
  await advanceEditorial(rt, address, { expectedEpoch: epoch });
}
