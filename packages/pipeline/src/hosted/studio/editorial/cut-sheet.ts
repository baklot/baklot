import { validateScript } from "../../../../../core/src/studio/documents/script.ts";
import { validateSoundEdit } from "../../../../../core/src/studio/documents/sound-edit.ts";
import { validateTimeline } from "../../../../../core/src/studio/documents/timeline.ts";
import type { StudioAgentWorkRecord } from "../../../../../core/src/studio/agent-work.ts";
import type { Json } from "../../production-state.ts";
import { studioAnchorWords } from "../anchors.ts";
import { loadAgentBaseDocuments } from "../agent-context.ts";
import { readStudioArtifact } from "../artifact-store.ts";
import type { StudioRuntime } from "../contract.ts";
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
import { acceptedEditorialMedia, mediaFrames, studioTimingSheet } from "./timing.ts";

import { recordTimingSheet } from "./timing-run.ts";
async function cutInputs(rt: StudioRuntime, address: StudioAddress) {
  const { state } = await readStudioProductionView(rt.db, address, rt.release ?? null);
  const media = acceptedEditorialMedia(state);
  const digests = [...media.takes.values(), ...media.voice.values(), ...media.music, ...media.sounds.map((item) => item.ref)].map((item) => item.digest);
  const facts = await readMediaFacts(rt.db, address, digests);
  return { state, media, facts, timing: studioTimingSheet(state, facts) };
}

export async function canMakeEditorial(rt: StudioRuntime, address: StudioAddress, ports: { readonly inputs?: typeof cutInputs } = {}): Promise<{ readonly ok: true } | { readonly ok: false; readonly line: string; readonly links: readonly StudioLineLink[]; readonly renderRetry?: true }> {
  const { state, media, facts, timing } = await (ports.inputs ?? cutInputs)(rt, address);
  const held = studioCutJoinsOf(state, new Map()).find((join) => join.state === "held");
  if (held !== undefined) return { ok: false, line: `${held.from} to ${held.to}: the generated bridge is held. On Transitions, write a note asking for a cut or dissolve and Send back. (join_held:${held.id})`, links: [] };
  const repair = studioJoinRepairs(state)[0];
  if (repair !== undefined) return { ok: false, line: `${repair.words} (join_needs_repair:${repair.joinId})`, links: [] };
  const refs = [...media.takes.values(), ...media.voice.values(), ...media.music, ...media.sounds.map((item) => item.ref)];
  const missing = !state.plan.ok || state.plan.plan.shots.some((shot) => !media.takes.has(shot.id))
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
    return { ok: false, line: "Measuring the takes, the narration and the music first.", links: [] };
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
} = {}): Promise<{ readonly kind: string; readonly value: Json } | null> {
  const { state, media, facts, timing } = await (ports.inputs ?? cutInputs)(rt, address);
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
  return { kind: "cut-sheet", value: JSON.parse(JSON.stringify(payload)) as Json };
}
