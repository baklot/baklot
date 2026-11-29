import type { StageNoteAnchor } from "../../../../../core/src/studio/stage-note.ts";
import type { StudioEditorialRender } from "../../../../../core/src/studio/editorial-render.ts";
import type { StudioProgramPlan } from "../../../../../core/src/studio/program-render.ts";
import type { StateDatabase } from "../../production-state.ts";
import { readAgentWork, readStageAgentState } from "../agent-records.ts";
import { readStudioArtifact } from "../artifact-store.ts";
import { studioDigest, type StudioRuntime } from "../contract.ts";
import type { StudioAddress } from "../controller-core.ts";
import { readStageNotes } from "../stage-calls.ts";
import { editorialPin } from "./candidate-check.ts";
import { cutModelOfCandidate, cutModelOfVersion, type StudioCutModel } from "./cut-model.ts";
import { editorialRenderFor, requestEditorialRender } from "./renders.ts";

export interface SoundNoteSpan { readonly startFrame: number; readonly durationInFrames: number; readonly fps: number }

/** Both programs are measured over the same surviving portion of the original audio pin. */
export function soundNoteSpan(anchor: StageNoteAnchor | null, before: StudioCutModel, after: StudioCutModel): SoundNoteSpan | null {
  if (anchor?.kind !== "timeline" || !anchor.track?.startsWith("A") || before.fps !== after.fps || anchor.rate !== before.fps) return null;
  const pin = editorialPin(before, anchor);
  const startFrame = Math.max(0, pin.start);
  const end = Math.min(pin.start + pin.duration, before.frames, after.frames);
  if (end <= startFrame) return null;
  return { startFrame, durationInFrames: end - startFrame, fps: before.fps };
}

/** A measurement has its own subject key; it never changes the ordinary cut or candidate index. */
export function soundNoteMeasurementKey(programDigest: string, noteId: string, span: SoundNoteSpan): string {
  return `astats_${studioDigest([programDigest, noteId, span]).slice(7, 39)}`;
}

export async function soundNoteMeasurementRender(db: StateDatabase, address: StudioAddress, render: StudioEditorialRender, noteId: string, span: SoundNoteSpan): Promise<StudioEditorialRender | null> {
  const program = render.outcome?.outputs.find((output) => output.name === "program");
  if (!program) return null;
  const measured = await editorialRenderFor(db, address, "sound-edit", soundNoteMeasurementKey(program.digest, noteId, span));
  return measured?.kind === "probe" ? measured : null;
}

export async function soundNoteMeasurement(db: StateDatabase, address: StudioAddress, render: StudioEditorialRender, noteId: string, span: SoundNoteSpan) {
  const program = render.outcome?.outputs.find((output) => output.name === "program");
  if (!program) return null;
  const measured = await soundNoteMeasurementRender(db, address, render, noteId, span);
  if (measured?.state !== "finished" || measured.outcome?.status !== "ok") return null;
  return measured.outcome.measurements.find((item) => item.id === noteId && item.input === program.digest && item.command === "l-edit-astats") ?? null;
}

/** Queue a standalone astats job against existing rendered bytes, without re-rendering or replacing the cut. */
export async function requestSoundNoteMeasurement(rt: StudioRuntime, address: StudioAddress, render: StudioEditorialRender, noteId: string, span: SoundNoteSpan, expectedEpoch: string | null, retryFailed = false) {
  if (!rt.media || !rt.editorial || render.state !== "finished" || render.outcome?.status !== "ok") return null;
  const program = render.outcome.outputs.find((output) => output.name === "program");
  if (!program) return null;
  const stored = await rt.media.store.stat(address, program.digest);
  if (!stored || stored.bytes !== program.bytes || stored.mediaType !== program.mediaType) return null;
  const input = { digest: program.digest, bytes: program.bytes, mediaType: program.mediaType };
  const plan: StudioProgramPlan = { schemaVersion: 1, kind: "probe", profile: "probe-v1", fps: span.fps, width: null, height: null, frames: null,
    picture: null, sound: null, textFree: false, archive: null, inputs: [input],
    measure: { frames: false, loudness: false, stems: false, levels: false, joins: false, probe: [], pauses: [],
      spans: [{ id: noteId, of: program.digest, startFrame: span.startFrame, durationInFrames: span.durationInFrames }] } };
  return requestEditorialRender({ ...rt, media: rt.media, editorial: rt.editorial }, address, {
    kind: "probe", subject: { stageId: "sound-edit", version: null, candidateId: soundNoteMeasurementKey(program.digest, noteId, span) },
    plan, inputs: render.inputs, writes: null, timeline: null,
  }, { expectedEpoch, retryFailed });
}

/** Queue both sides of answered audio notes for the current version or the waiting candidate. */
export async function advanceSoundNoteMeasurements(rt: StudioRuntime, address: StudioAddress, currentVersion: number, expectedEpoch: string | null, onlyStage?: string, retryFailed = false): Promise<readonly { readonly stageId: string; readonly renderId: string; readonly started: boolean }[]> {
  const requested: { stageId: string; renderId: string; started: boolean }[] = [];
  const candidates = await Promise.all((["cut", "sound-edit"] as const).map(async (stageId) => {
    const candidate = (await readStageAgentState(rt.db, address, stageId)).candidate;
    if (!candidate || candidate.state !== "current") return null;
    const work = await readAgentWork(rt.db, address, candidate.workId);
    if (!work || work.state !== "done" || work.resultId !== candidate.candidateId || work.stageId !== stageId) return null;
    for (const doc of candidate.documents) {
      const live = await readStudioArtifact(rt.db, { ...address, artifactId: doc.artifactId });
      if ((live?.pointer.revision ?? null) !== (doc.base?.revision ?? null) || (live?.pointer.digest ?? null) !== (doc.base?.digest ?? null)) return null;
    }
    return { stageId, candidate, work };
  }));
  for (const stageId of ["sound-edit", "cut-review"] as const) {
    if (onlyStage !== undefined && onlyStage !== stageId) continue;
    for (const { note, answer, withdrawal } of await readStageNotes(rt.db, address, stageId)) {
      const version = answer?.version;
      if (withdrawal || version == null || version < 2 || (version !== currentVersion && version !== currentVersion + 1)) continue;
      const prior = await editorialRenderFor(rt.db, address, "cut", version - 1);
      const before = await cutModelOfVersion(rt.db, address, version - 1);
      let current: StudioEditorialRender | null = null;
      let after: StudioCutModel | null = null;
      if (version === currentVersion) {
        current = await editorialRenderFor(rt.db, address, "cut", version);
        after = await cutModelOfVersion(rt.db, address, version);
      } else {
        const pending = candidates.find((entry) => entry?.work.notesStageId === stageId && entry.work.noteIds.includes(note.id));
        if (pending) {
          current = await editorialRenderFor(rt.db, address, pending.stageId, pending.candidate.candidateId);
          if (current?.subject.stageId !== pending.stageId || current.subject.candidateId !== pending.candidate.candidateId) current = null;
          after = await cutModelOfCandidate(rt, address, pending.stageId);
        }
      }
      if (!prior || prior.subject.stageId !== "cut" || prior.subject.version !== version - 1 || !current || !before || !after) continue;
      if (version === currentVersion && (current.subject.stageId !== "cut" || current.subject.version !== version)) continue;
      const span = soundNoteSpan(note.anchor, before, after);
      if (!span) continue;
      for (const render of [prior, current]) {
        const result = await requestSoundNoteMeasurement(rt, address, render, note.id, span, expectedEpoch, retryFailed);
        if (result && (result.state !== "finished" || result.started)) requested.push({ stageId, renderId: result.renderId, started: result.started });
      }
    }
  }
  return requested;
}
