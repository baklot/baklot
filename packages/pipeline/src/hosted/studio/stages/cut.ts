import type { CreativeStation } from "../../../../../core/src/studio/common.ts";
import { STUDIO_AGENT_ROLES } from "../../../../../core/src/studio/agent-roles.ts";
import { readStageAgentState, readAgentWork } from "../agent-records.ts";
import { readStudioArtifact } from "../artifact-store.ts";
import type { StudioRuntime } from "../contract.ts";
import type { StudioAddress } from "../controller-core.ts";
import { UNKNOWN_MAKER } from "../production-stage-support.ts";
import { studioPlayerMade, type StudioReviewRuntime } from "../review-media.ts";
import { readStageNotes } from "../stage-calls.ts";
import { readStudioTechniqueRun } from "../technique-runner.ts";
import { studioNothingMade, type StudioBlock, type StudioStageMade } from "../stage-view.ts";
import { checkEditorialCandidate } from "../editorial/candidate-check.ts";
import { editorialAgentContext, canMakeEditorial } from "../editorial/cut-sheet.ts";
import { cutModelOfCandidate, cutModelOfVersion } from "../editorial/cut-model.ts";
import { editorialMeasurements } from "../editorial/measurements.ts";
import { editorialRenderFor } from "../editorial/renders.ts";
import { withEditorialRender } from "../editorial/render-state.ts";
import { soundNoteMeasurementRender, soundNoteSpan } from "../editorial/sound-notes.ts";
import { cutReviewSource } from "../editorial/review-sources.ts";
import { answeredLine } from "../editorial/words.ts";
import type { StudioStageContext, StudioStageModule } from "./generic.ts";


/** Reconstructs the source from the same render and immutable documents that the job recorded. */
export async function editorialReviewSource(rt: StudioRuntime, address: StudioAddress, version: number, stageId: CreativeStation) {
  const current = await readStudioArtifact(rt.db, { ...address, artifactId: "edit-decision" });
  const candidateStage = stageId === "sound-edit" ? "sound-edit" : "cut";
  const candidate = (await readStageAgentState(rt.db, address, candidateStage)).candidate;
  const pending = version === (current?.revision.revision ?? 0) + 1 && candidate?.state === "current";
  const model = pending ? await cutModelOfCandidate(rt, address, candidateStage) : await cutModelOfVersion(rt.db, address, version);
  if (!model) return null;
  const render = pending && candidate ? await editorialRenderFor(rt.db, address, candidateStage, candidate.candidateId)
    : await editorialRenderFor(rt.db, address, "cut", version);
  const program = render?.state === "finished" ? render.outcome?.outputs.find((output) => output.name === "program") : null;
  if (!program) return null;
  const audio = stageId === "sound-edit" && model.medium === "picture" ? render?.outcome?.outputs.find((output) => output.name === "audio" && output.mediaType === "audio/mp4") : null;
  return cutReviewSource(model, { productionId: address.productionId, digest: program.digest, mediaType: program.mediaType, ...(audio ? { audio: audio.digest } : {}) }, stageId, version);
}

export async function editorialMade(ctx: StudioStageContext): Promise<StudioStageMade> {
  const current = ctx.binding.artifacts.get("edit-decision");
  const own = ctx.definition.id === "sound-edit" ? "sound-edit" : "cut";
  const agent = await readStageAgentState(ctx.rt.db, ctx.address, own);
  const pending = (ctx.definition.id === "cut" || ctx.definition.id === "sound-edit") && agent.candidate?.state === "current";
  if ((!current && !pending) || !ctx.rt.media) return studioNothingMade();
  const version = (current?.revision ?? 0) + (pending ? 1 : 0);
  const previous = pending ? current?.revision : version > 1 ? version - 1 : undefined;
  const versions = previous ? [previous, version] : [version];
  const playerStage = ctx.definition.id === "continuity" ? "cut" : ctx.definition.id === "sound-edit" && !pending ? "cut" : ctx.definition.id;
  const focus = ctx.definition.id === "sound-edit" ? "sound" : ctx.definition.id === "cut-review" ? "review" : "picture";
  const makerCandidate = agent.candidate && (pending || agent.candidate.state === "accepted"
    && agent.candidate.documents.every((document) => ctx.binding.artifacts.get(document.artifactId)?.digest === document.content.digest)) ? agent.candidate : null;
  const madeBy = makerCandidate ? { maker: { kind: "agent" as const, role: makerCandidate.role, label: STUDIO_AGENT_ROLES[makerCandidate.role].label,
    executor: makerCandidate.executor.kind, model: makerCandidate.executor.model, client: makerCandidate.executor.clientId }, at: makerCandidate.createdAt } : ctx.madeBy ?? UNKNOWN_MAKER;
  const player = await studioPlayerMade(ctx.rt as StudioReviewRuntime, ctx.address, {
    stageId: playerStage, madeBy, title: "The cut", focus, versions,
    ...(focus === "sound" ? { emphasize: ["A1", "A2", "A3", "A4"] } : {}),
  });
  const blocks: StudioBlock[] = [];
  const model = pending ? await cutModelOfCandidate(ctx.rt, ctx.address, own) : await cutModelOfVersion(ctx.rt.db, ctx.address, version);
  if (ctx.definition.id === "cut" && model) {
    blocks.push({ type: "read", text: `${model.items.filter((item) => item.track === "V1").length} picture clips and ${model.items.filter((item) => item.track !== "V1").length} sound clips.` });
  }
  if (ctx.definition.id === "cut" && makerCandidate?.role === "editor") {
    const timing = await readStudioTechniqueRun(ctx.rt.db, ctx.address, `run_${makerCandidate.workId.slice(5, 37)}`);
    if (timing?.techniqueId === "time-cut-to-narration") blocks.push({ type: "read", text: "Made by Editor agent, with Time the cut to the narration." });
  }
  if (pending && agent.candidate) {
    const work = await readAgentWork(ctx.rt.db, ctx.address, agent.candidate.workId);
    if (work?.notesStageId) {
      if (work.notesStageId !== ctx.definition.id) {
        const label = work.notesStageId === "cut-review" ? "Cut review" : work.notesStageId === "continuity" ? "Continuity" : "Sound edit";
        blocks.push({ type: "read", text: `This version answers your notes on ${label}.`, links: [{ text: label, path: `/studio/${encodeURIComponent(ctx.address.productionId)}/${encodeURIComponent(work.notesStageId)}` }] });
      }
      blocks.push({ type: "read", text: answeredLine(agent.candidate.answers.length, work.noteIds.length) });
    }
  }
  if (ctx.definition.id === "cut-review" && agent.candidate?.state === "current") {
    blocks.push({ type: "read", text: `Version ${(current?.revision ?? 0) + 1} is waiting for you at First cut.`, links: [{ text: "First cut", path: `/studio/${encodeURIComponent(ctx.address.productionId)}/cut` }] });
  }
  if (ctx.definition.id === "cut-review" && !pending) {
    const notes = await readStageNotes(ctx.rt.db, ctx.address, "cut-review");
    const answered = notes.filter((entry) => entry.answer?.version === version);
    if (answered.length) blocks.push({ type: "read", text: answeredLine(answered.length, notes.filter((entry) => entry.answer?.version === version || entry.answer === null && entry.withdrawal === null).length) });
  }
  let render = pending && agent.candidate
    ? await editorialRenderFor(ctx.rt.db, ctx.address, own, agent.candidate.candidateId)
    : await editorialRenderFor(ctx.rt.db, ctx.address, "cut", version);
  if ((ctx.definition.id === "sound-edit" || ctx.definition.id === "cut-review") && version > 1 && model && render?.state === "finished") {
    if (ctx.binding.medium === "audio") {
      // The consent fence depends on the stage registry; loading it here avoids a registry initialization cycle.
      const { studioConsentCovered } = await import("../audio/consent-fence.ts");
      const previous = await readStudioArtifact(ctx.rt.db, { ...ctx.address, artifactId: "edit-decision", revision: version - 1 });
      if (previous === null || !(await studioConsentCovered(ctx.rt, ctx.address, {
        refs: [{ artifactId: "edit-decision", revision: previous.revision.revision, digest: previous.revision.digest }], digests: [],
      }))) return withEditorialRender({ ...player, blocks }, render);
    }
    const currentRender = render;
    const previous = await cutModelOfVersion(ctx.rt.db, ctx.address, version - 1);
    const prior = await editorialRenderFor(ctx.rt.db, ctx.address, "cut", version - 1);
    if (previous && prior?.state === "finished") {
      for (const { note, answer, withdrawal } of await readStageNotes(ctx.rt.db, ctx.address, ctx.definition.id)) {
        if (withdrawal || answer?.version !== version) continue;
        const span = soundNoteSpan(note.anchor, previous, model);
        if (!span) continue;
        const measurements = await Promise.all([prior, currentRender].map((item) => soundNoteMeasurementRender(ctx.rt.db, ctx.address, item, note.id, span)));
        const failed = measurements.find((item) => item?.state === "failed");
        if (failed) { render = failed; break; }
      }
    }
  }
  return withEditorialRender({ ...player, blocks }, render);
}

export const stage: StudioStageModule = {
  requiresRenderedGateInputs: true,
  makesFromMediaFacts: true,
  made: editorialMade, reviewSource: editorialReviewSource, reviewSourceStateOnly: true, reviewSourceDeferred: true,
  measurements: editorialMeasurements, agentContext: editorialAgentContext, checkCandidate: checkEditorialCandidate,
  candidateRecorded: async (rt, address, { expectedEpoch }) => {
    // Render generation must stay outside the facade's static import closure.
    const { advanceEditorial } = await import("../editorial/advance.ts");
    await advanceEditorial(rt, address, { expectedEpoch });
  },
  canMake: (rt, address) => canMakeEditorial(rt, address),
};
