import type { CreativeStation } from "../../../../../core/src/studio/common.ts";
import type { Captions } from "../../../../../core/src/studio/documents/captions.ts";
import { validateCaptions } from "../../../../../core/src/studio/documents/captions.ts";
import type { StudioReviewSource } from "../../../../../core/src/studio/review-media.ts";
import { readStageAgentState } from "../agent-records.ts";
import { readStudioArtifact } from "../artifact-store.ts";
import { productionMedium } from "../commission-store.ts";
import type { StudioRuntime } from "../contract.ts";
import type { StudioAddress } from "../controller-core.ts";
import { readStudioProductionView } from "../controller.ts";
import { STUDIO_GATE_RELEASE } from "../release-data.ts";
import { colorReelModel } from "./finishing-candidates.ts";
import { cutModelOfVersion, type StudioCutModel } from "./cut-model.ts";
import { STUDIO_REVIEW_CAPTIONS_TRACK } from "../review-timeline.ts";
import { editorialRenderFor } from "./renders.ts";
import { cutReviewSource } from "./review-sources.ts";

type Program = { readonly productionId: string; readonly digest: string; readonly mediaType?: string; readonly audio?: string };

export function gradeReviewSource(model: StudioCutModel, render: Program & { readonly asCut: string }, stageId: CreativeStation, version: number): StudioReviewSource {
  return { ...cutReviewSource(model, render, stageId, version), programs: [
    { key: "AS_CUT", digest: render.asCut, mediaType: "video/mp4" },
    { key: "GRADED", digest: render.digest, mediaType: "video/mp4" },
  ] };
}
export function mixReviewSource(model: StudioCutModel, render: Program, stageId: CreativeStation, version: number): StudioReviewSource {
  return cutReviewSource(model, render, stageId, version);
}
export function titledReviewSource(model: StudioCutModel, render: Program, stageId: CreativeStation, version: number, captions?: Captions | null): StudioReviewSource {
  const base = cutReviewSource(model, render, stageId, version);
  const markers: StudioReviewSource["markers"] = [...base.markers, ...(captions?.cues ?? []).map((cue, index) => ({
    kind: "caption" as const, id: cue.cueId, label: `Caption ${index + 1}`, text: cue.text,
    start: cue.fromFrame, duration: cue.toFrame - cue.fromFrame,
  }))];
  return { ...base, markers };
}
export function finishedReviewSource(model: StudioCutModel, render: Program, stageId: CreativeStation, version: number, captions?: Captions | null): StudioReviewSource {
  return { ...titledReviewSource(model, render, stageId, version, captions), title: "The finished film" };
}

/**
 * The review source of a sound-only production's Final checks: the exact program-mix revision the call binds. That revision
 * is the mixed WAV itself, and it names the edit decision it was made from, so there is no finished-cut render to look for.
 */
async function programMixReviewSource(rt: StudioRuntime, address: StudioAddress, version: number): Promise<StudioReviewSource | null> {
  const mix = await readStudioArtifact(rt.db, { ...address, artifactId: "program-mix", revision: version });
  const editRef = mix?.revision.inputs?.find((item) => item.artifactId === "edit-decision");
  if (!mix || !editRef || !rt.media) return null;
  const stored = await rt.media.store.stat(address, mix.revision.digest);
  if (!stored || stored.mediaType !== "audio/wav") return null;
  const model = await cutModelOfVersion(rt.db, address, editRef.revision);
  if (!model || model.medium !== "audio") return null;
  // The captions that are live are not necessarily the ones this edit was captioned with: a targeted Mix can finish before captions are made
  // again. Only captions derived from this edit revision, from transcripts of recordings this program was mixed from, mark this copy.
  const captionArtifact = await readStudioArtifact(rt.db, { ...address, artifactId: "captions" });
  const derived = captionArtifact?.revision.inputs ?? [];
  const mixed = mix.revision.inputs ?? [];
  const bound = captionArtifact !== null
    && derived.some((item) => item.artifactId === "edit-decision" && item.revision === editRef.revision && item.digest === editRef.digest)
    && derived.filter((item) => item.artifactId.startsWith("transcript/")).every((item) => mixed.some((input) => input.artifactId === `recording/${item.artifactId.slice("transcript/".length)}`));
  const parsed = bound && captionArtifact ? validateCaptions(captionArtifact.content) : null;
  const source = { ...finishedReviewSource(model, { productionId: address.productionId, digest: mix.revision.digest, mediaType: "audio/wav" }, "qc", version, parsed?.valid ? parsed.value : null), title: "The final program" };
  // The words on the copy are made from the transcripts of the recordings: the exact captions revision is part of what the copy is bound to, so that
  // a review copy, its OTIO and its consent hold all name the captions they carry, not whatever the live pointer says later.
  if (!(parsed?.valid && captionArtifact)) return source;
  const span = Math.max(1, source.frames ?? 1);
  return { ...source, tracks: [...source.tracks, { id: STUDIO_REVIEW_CAPTIONS_TRACK, kind: "Audio" as const, label: "Captions", items: [{
    id: "captions", label: "Captions", description: null, start: 0, duration: span,
    source: { artifactId: "captions", revision: captionArtifact.revision.revision, digest: captionArtifact.revision.digest, start: 0, duration: span },
  }] }] };
}

/** Resolve the real output and its cut model, never a not-yet-rendered document as playable media. */
export async function finishingReviewSource(rt: StudioRuntime, address: StudioAddress, version: number, stageId: CreativeStation): Promise<StudioReviewSource | null> {
  if (stageId === "qc" && await productionMedium(rt.db, address) === "audio") return programMixReviewSource(rt, address, version);
  const primaryId = stageId === "picture" ? "picture-treatment" : stageId === "mix" ? "mix" : stageId === "titles-captions" ? "titles" : "finished-cut";
  const [primary, edit, captionArtifact, agent] = await Promise.all([
    readStudioArtifact(rt.db, { ...address, artifactId: primaryId }), readStudioArtifact(rt.db, { ...address, artifactId: "edit-decision" }),
    readStudioArtifact(rt.db, { ...address, artifactId: "captions" }),
    stageId === "qc" ? Promise.resolve(null) : readStageAgentState(rt.db, address, stageId),
  ]);
  const candidate = agent?.candidate;
  const subject = candidate?.state === "current" && version === (primary?.revision.revision ?? 0) + 1 ? candidate.candidateId : version;
  const record = await editorialRenderFor(rt.db, address, stageId, subject);
  if (!record || record.state !== "finished" || !record.outcome || (!edit && stageId !== "picture")) return null;
  const editRef = record.inputs.find((item) => item.artifactId === "edit-decision");
  const editVersion = editRef?.revision ?? edit?.revision.revision ?? 1;
  const model = edit ? await cutModelOfVersion(rt.db, address, editVersion)
    : await colorReelModel(rt, address, (await readStudioProductionView(rt.db, address, rt.release ?? STUDIO_GATE_RELEASE())).state);
  if (!model) return null;
  // A sound-only mix has no preview video: its program is the mixed WAV itself.
  const soundOnly = model.medium === "audio";
  const output = record.outcome.outputs.find((item) => item.name === (stageId === "mix" && !soundOnly ? "preview" : "program"));
  if (!output || output.mediaType !== (soundOnly ? "audio/wav" : "video/mp4")) return null;
  const audio = stageId === "mix" && !soundOnly ? record.outcome.outputs.find((item) => item.name === "audio" && item.mediaType === "audio/mp4") : null;
  const program = { productionId: address.productionId, digest: output.digest, mediaType: output.mediaType, ...(audio ? { audio: audio.digest } : {}) };
  if (stageId === "picture") {
    const cut = edit ? await editorialRenderFor(rt.db, address, "cut", editVersion) : await editorialRenderFor(rt.db, address, "picture", "reel");
    const original = cut?.outcome?.outputs.find((item) => item.name === "program" && item.mediaType === "video/mp4");
    return original ? { ...gradeReviewSource(model, { ...program, asCut: original.digest }, stageId, version), title: edit ? "The cut" : "The takes" } : null;
  }
  if (stageId === "mix") return mixReviewSource(model, program, stageId, version);
  const parsed = captionArtifact ? validateCaptions(captionArtifact.content) : null;
  const captions = parsed?.valid ? parsed.value : null;
  return stageId === "qc" ? finishedReviewSource(model, program, stageId, version, captions) : titledReviewSource(model, program, stageId, version, captions);
}
