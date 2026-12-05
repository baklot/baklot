import { validateScript } from "../../../../../core/src/studio/documents/script.ts";
import { validateSoundEdit } from "../../../../../core/src/studio/documents/sound-edit.ts";
import { validateTimeline } from "../../../../../core/src/studio/documents/timeline.ts";
import type { StudioAgentWorkRecord } from "../../../../../core/src/studio/agent-work.ts";
import type { Json } from "../../production-state.ts";
import { studioAnchorWords } from "../anchors.ts";
import { loadAgentBaseDocuments } from "../agent-context.ts";
import { readStudioArtifact } from "../artifact-store.ts";
import type { StudioBindingState, StudioRuntime } from "../contract.ts";
import type { StudioEditorialMediaFacts } from "../../../../../core/src/studio/editorial-render.ts";
import type { StudioAudioConsentScope } from "../audio/consent.ts";
import { studioConsentCovered } from "../audio/consent-fence.ts";
import { studioContentLineage } from "../audio/lineage.ts";
import { readStudioTranscripts } from "../audio/transcripts.ts";
import { readStudioProductionView } from "../controller.ts";
import type { StudioAddress } from "../controller-core.ts";
import { omitHeldBridgeRequests } from "../joins/reader-scope.ts";
import { studioJoinLines } from "../joins/joins.ts";
import { studioJoinRepairs } from "../joins/applicability.ts";
import { readStageNotes } from "../stage-calls.ts";
import type { StudioLineLink } from "../stage-view.ts";
import { cutModelOf } from "./cut-model.ts";
import { editorialJoinIntents, editorialPin } from "./candidate-check.ts";
import { studioCutJoinsOf, studioExpectedLineAnchors } from "./cut-joins.ts";
import { readMediaFacts } from "./facts.ts";
import { studioMeasurementFailureLine } from "./render-state.ts";
import { studioAudioCutRecordings, studioAudioCutRelations, studioAudioFirstCut } from "./audio-cut.ts";
import { acceptedEditorialMedia, editorialPlanFacts, firstCutMediaComplete, mediaFrames, studioTimingSheet } from "./timing.ts";

import { recordTimingSheet } from "./timing-run.ts";
async function cutInputs(rt: StudioRuntime, address: StudioAddress) {
  const { state } = await readStudioProductionView(rt.db, address, rt.release ?? null);
  const media = acceptedEditorialMedia(state);
  const digests = [...media.takes.values(), ...media.voice.values(), ...media.music, ...media.sounds.map((item) => item.ref)].map((item) => item.digest);
  const facts = await readMediaFacts(rt.db, address, digests);
  // A sound-only cut has nothing to time to narration: its recordings keep the length they were made with.
  return { state, media, facts, timing: state.medium === "audio" ? ({ ok: true, fps: editorialPlanFacts(state)?.fps ?? 30, frames: 0, shots: [], lines: [] } as const) : studioTimingSheet(state, facts) };
}

export async function canMakeEditorial(rt: StudioRuntime, address: StudioAddress, ports: { readonly inputs?: typeof cutInputs } = {}): Promise<{ readonly ok: true } | { readonly ok: false; readonly line: string; readonly links: readonly StudioLineLink[]; readonly renderRetry?: true }> {
  const { state, media, facts, timing } = await (ports.inputs ?? cutInputs)(rt, address);
  const held = studioCutJoinsOf(state, new Map()).find((join) => join.state === "held");
  if (held !== undefined) return { ok: false, line: `${held.from} to ${held.to}: the generated bridge is held. On Transitions, write a note asking for a cut or dissolve and Send back. (join_held:${held.id})`, links: [] };
  const repair = studioJoinRepairs(state)[0];
  if (repair !== undefined) return { ok: false, line: `${repair.words} (join_needs_repair:${repair.joinId})`, links: [] };
  const refs = [...media.takes.values(), ...media.voice.values(), ...media.music, ...media.sounds.map((item) => item.ref)];
  const soundOnly = state.medium === "audio";
  const missing = soundOnly ? !firstCutMediaComplete(state) || refs.some((ref) => !facts.has(ref.digest))
    : !state.plan.ok || state.plan.plan.shots.some((shot) => !media.takes.has(shot.id))
    || state.plan.plan.narration.some((cue) => !media.voice.has(cue.id)) || refs.some((ref) => !facts.has(ref.digest));
  if (missing || !timing.ok && timing.reason === "media_missing") {
    const { editorialRenderFor } = await import("./renders.ts");
    const probe = await editorialRenderFor(rt.db, address, "takes", state.artifacts.get("edit-decision")?.revision ?? 1);
    const current = new Map(refs.map((ref) => [ref.artifactId, ref]));
    const probeCurrent = probe?.kind === "probe" && probe.inputs.every((ref) => {
      const live = current.get(ref.artifactId);
      return live?.revision === ref.revision && live.digest === ref.digest;
    }) && refs.filter((ref) => !facts.has(ref.digest)).every((ref) => probe.inputs.some((input) => input.digest === ref.digest));
    if (probeCurrent && probe.state === "failed") {
      return { ok: false, line: studioMeasurementFailureLine(probe.failure?.code ?? "render_failed"), links: [], renderRetry: true };
    }
    if (rt.media) {
      const needed = refs.filter((ref) => !facts.has(ref.digest));
      const sources = await Promise.all(needed.map((ref) => rt.media!.store.stat(address, ref.digest)));
      if (sources.some((source) => source === null)) {
        return { ok: false, line: studioMeasurementFailureLine("source_missing"), links: [], renderRetry: true };
      }
    }
    return { ok: false, line: soundOnly ? "Measuring the recordings first." : "Measuring the takes, the narration and the music first.", links: [] };
  }
  if (!timing.ok) return { ok: false, line: "A transition needs more footage than the shots either side have.", links: [] };
  return { ok: true };
}

/** Material shown to the editor and sound reviewer, including the base passage each note names. */
export async function editorialAgentContext(rt: StudioRuntime, address: StudioAddress, work: StudioAgentWorkRecord, ports: {
  readonly inputs?: typeof cutInputs;
  readonly bases?: typeof loadAgentBaseDocuments;
  readonly artifact?: typeof readStudioArtifact;
  readonly recordTiming?: typeof recordTimingSheet;
} = {}): Promise<{ readonly kind: string; readonly value: Json; readonly lineage: StudioAudioConsentScope } | null> {
  const { state, media, facts, timing } = await (ports.inputs ?? cutInputs)(rt, address);
  if (state.medium === "audio") return audioCutSheet(rt, address, work, state, facts);
  if (!state.plan.ok || !timing.ok) return null;
  if (work.stageId === "cut" && (work.kind === "make" || work.kind === "revise")) await (ports.recordTiming ?? recordTimingSheet)(rt, address, work, timing, facts);
  const plan = state.plan.plan;
  const scriptDoc = state.artifacts.get("script");
  const script = scriptDoc?.content == null ? null : validateScript(scriptDoc.content);
  if (!script?.valid) return null;
  const scriptLines = new Map(script.value.lines.map((line, index) => [line.id, { line, number: index + 1 }]));
  const bases = await (ports.bases ?? loadAgentBaseDocuments)(rt, address, work);
  const [currentTimeline, currentSound] = await Promise.all([
    (ports.artifact ?? readStudioArtifact)(rt.db, { ...address, artifactId: "timeline" }), (ports.artifact ?? readStudioArtifact)(rt.db, { ...address, artifactId: "sound-edit" }),
  ]);
  const timeline = validateTimeline(bases.find((item) => item.artifactId === "timeline")?.content ?? currentTimeline?.content);
  const sound = validateSoundEdit(bases.find((item) => item.artifactId === "sound-edit")?.content ?? currentSound?.content);
  const model = timeline.valid && sound.valid ? cutModelOf(timeline.value, sound.value, facts, script.value) : null;
  const decision = state.artifacts.get("edit-decision");
  const notes = work.notesStageId === null ? [] : (await readStageNotes(rt.db, address, work.notesStageId)).filter((entry) => work.noteIds.includes(entry.note.id));
  const cutJoins = studioCutJoinsOf(state, new Map());
  const anchors = studioExpectedLineAnchors(plan, cutJoins);
  const listedJoins = await editorialJoinIntents(rt, address, state, ports.artifact);
  const payload = {
    fps: plan.fps, width: plan.resolution.width, height: plan.resolution.height,
    shots: plan.shots.map((shot) => ({ shotId: shot.id, sceneId: shot.sceneId, subject: shot.subjectAction ?? shot.narrativePurpose,
      targetFrames: shot.targetFrames, lineIds: plan.narration.filter((cue) => cue.placement.shotId === shot.id).map((cue) => cue.id),
      take: { ...media.takes.get(shot.id)!, frames: mediaFrames(facts.get(media.takes.get(shot.id)!.digest), plan.fps) } })),
    lines: plan.narration.map((cue) => ({ lineId: cue.id, number: scriptLines.get(cue.id)?.number ?? 0, text: cue.text,
      holdFrames: scriptLines.get(cue.id)?.line.hold?.frames ?? 0, placement: cue.placement, expectedAnchor: anchors.get(cue.id),
      voice: { ...media.voice.get(cue.id)!, frames: mediaFrames(facts.get(media.voice.get(cue.id)!.digest), plan.fps) } })),
    music: media.music.map((item) => ({ ...item, frames: mediaFrames(facts.get(item.digest), plan.fps) })),
    sounds: media.sounds.map((item) => ({ ...item.ref, frames: mediaFrames(facts.get(item.ref.digest), plan.fps), shotId: item.shotId })),
    joins: omitHeldBridgeRequests(listedJoins.map((entry) => {
      const join = cutJoins.find((item) => item.id === entry.document.id);
      if (join === undefined) throw new Error(`Join ${entry.document.id} is unavailable for the cut.`);
      const { before, after } = studioJoinLines(plan, join.from, join.to);
      return { ...entry, cut: join, expectedAnchors: [before, after].flatMap((cue) => cue === null ? [] : [{ lineId: cue.id, ...anchors.get(cue.id)! }]) };
    })),
    timing: { shots: timing.shots, lines: timing.lines.map(({ lineId, start }) => ({ lineId, start })) },
    base: model === null ? null : { version: decision?.revision ?? 0, items: model.items.map(({ track, id, label, start, duration, source }) => ({ track, id, label, start, duration, source })) },
    notes: notes.map(({ note }) => {
      const pin = model === null ? null : editorialPin(model, note.anchor);
      return { noteId: note.id, stageId: note.stageId, body: note.body, words: studioAnchorWords(note.anchor, { lineText: () => null }),
        track: pin?.track ?? null, items: pin?.items.map((item) => item.id) ?? [], start: pin?.start ?? 0, duration: pin?.duration ?? timing.frames };
    }),
    rules: { lineOnShot: true, answers: "Answer only a note whose pin you changed.",
      joins: "Keep the listed joins. Revise Transitions before changing one. A match is a cut; a generated bridge is held." },
  };
  return { kind: "cut-sheet", value: JSON.parse(JSON.stringify(payload)) as Json,
    lineage: { refs: [...work.bases, ...media.takes.values(), ...media.voice.values(), ...media.music, ...media.sounds.map((item) => item.ref)], digests: [] } };
}

/** What the editor is given for a sound-only cut: each recording with its length and words, each hand-over, and the cut they call for. */
async function audioCutSheet(rt: StudioRuntime, address: StudioAddress, work: StudioAgentWorkRecord, state: StudioBindingState, facts: ReadonlyMap<string, StudioEditorialMediaFacts>): Promise<{ readonly kind: string; readonly value: Json; readonly lineage: StudioAudioConsentScope } | null> {
  const geometry = editorialPlanFacts(state);
  if (geometry === null || !state.audioPlan?.ok) return null;
  const audioPlan = state.audioPlan.plan;
  const recordings = studioAudioCutRecordings(state, facts);
  const relations = studioAudioCutRelations(state);
  const suggested = studioAudioFirstCut(recordings, relations, geometry.fps);
  if (suggested === null) return null;
  const transcripts = await readStudioTranscripts(rt.db, address, rt.clock);
  const bases = await loadAgentBaseDocuments(rt, address, work);
  const [currentTimeline, currentSound] = await Promise.all([
    readStudioArtifact(rt.db, { ...address, artifactId: "timeline" }), readStudioArtifact(rt.db, { ...address, artifactId: "sound-edit" }),
  ]);
  const baseTimeline = bases.find((item) => item.artifactId === "timeline");
  const baseSound = bases.find((item) => item.artifactId === "sound-edit");
  const timelineContent = baseTimeline?.content ?? currentTimeline?.content;
  const soundContent = baseSound?.content ?? currentSound?.content;
  const timeline = validateTimeline(timelineContent);
  const sound = validateSoundEdit(soundContent);
  const currentRefs = [
    ...(baseTimeline || !currentTimeline ? [] : [{ artifactId: "timeline", revision: currentTimeline.revision.revision, digest: currentTimeline.revision.digest }]),
    ...(baseSound || !currentSound ? [] : [{ artifactId: "sound-edit", revision: currentSound.revision.revision, digest: currentSound.revision.digest }]),
  ];
  const baseLineage: StudioAudioConsentScope = { refs: [
    ...work.bases.filter((ref) => ref.artifactId === "timeline" || ref.artifactId === "sound-edit"),
    ...currentRefs,
    ...await studioContentLineage(rt.db, address, "timeline", timelineContent),
    ...await studioContentLineage(rt.db, address, "sound-edit", soundContent),
  ], digests: [] };
  const candidateModel = timeline.valid && sound.valid ? cutModelOf(timeline.value, sound.value, facts, null, null, "audio") : null;
  const model = candidateModel !== null && work.kind === "make" && !await studioConsentCovered(rt, address, baseLineage) ? null : candidateModel;
  const decision = state.artifacts.get("edit-decision");
  const notes = work.notesStageId === null ? [] : (await readStageNotes(rt.db, address, work.notesStageId)).filter((entry) => work.noteIds.includes(entry.note.id));
  const payload = {
    medium: "audio", fps: geometry.fps, sampleRate: audioPlan.sampleRate,
    recordings: recordings.map((item) => {
      const spoken = transcripts.find((entry) => entry.recordingId === item.recordingId);
      return { recordingId: item.recordingId, order: item.order, file: item.file, frames: item.frames,
        speakers: audioPlan.recordings.find((entry) => entry.id === item.recordingId)?.speakerIds ?? [],
        words: spoken !== undefined && "text" in spoken ? spoken.text : null };
    }),
    relations: [...relations.values()],
    suggested,
    base: model === null ? null : { version: decision?.revision ?? 0, items: model.items.map(({ track, id, label, start, duration, source }) => ({ track, id, label, start, duration, source })) },
    notes: notes.map(({ note }) => {
      const pin = model === null ? null : editorialPin(model, note.anchor);
      return { noteId: note.id, stageId: note.stageId, body: note.body, words: studioAnchorWords(note.anchor, { lineText: () => null }),
        track: pin?.track ?? null, items: pin?.items.map((item) => item.id) ?? [], start: pin?.start ?? 0, duration: pin?.duration ?? model?.frames ?? 0 };
    }),
    rules: { recordingsWhole: "Every recording is in the cut once, in plan order, as a passage; its voice is placed at that passage.", overlap: "Voices overlap only across a J-cut or L-cut, for the overlap the hand-over states.", answers: "Answer only a note whose pin you changed." },
  };
  return { kind: "cut-sheet", value: JSON.parse(JSON.stringify(payload)) as Json,
    lineage: { refs: [...recordings.map((item) => item.file), ...(model === null ? [] : baseLineage.refs)], digests: [] } };
}
