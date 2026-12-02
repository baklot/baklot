import type { SoundEdit } from "../../../../../core/src/studio/documents/sound-edit.ts";
import { validateSoundEdit } from "../../../../../core/src/studio/documents/sound-edit.ts";
import type { Timeline } from "../../../../../core/src/studio/documents/timeline.ts";
import { validateTimeline } from "../../../../../core/src/studio/documents/timeline.ts";
import type { Script } from "../../../../../core/src/studio/documents/script.ts";
import { validateScript } from "../../../../../core/src/studio/documents/script.ts";
import type { StudioEditorialMediaFacts } from "../../../../../core/src/studio/editorial-render.ts";
import { productionPlanV3Schema, type ProductionPlanV3 } from "../../../../../core/src/production-plan-v3.ts";
import type { StateDatabase } from "../../production-state.ts";
import { readStudioArtifact } from "../artifact-store.ts";
import { loadJsonValue } from "../../state-values.ts";
import { readStageAgentState } from "../agent-records.ts";
import { studioProductionScope, type StudioBindingState, type StudioRuntime } from "../contract.ts";
import type { StudioAddress } from "../controller-core.ts";
import { expandPassageTimeline, itemStarts } from "../edit-decision.ts";
import { productionMedium } from "../commission-store.ts";
import { readMediaFacts } from "./facts.ts";

/** Speakers attached to authored voice lines, without re-resolving their timing. */
export function cutVoiceSpeakers(plan: ProductionPlanV3 | null): ReadonlyMap<string, string> {
  const speakers = new Map<string, string>();
  if (plan === null) return speakers;
  for (const cue of plan.narration) if (cue.speakerId) speakers.set(cue.id, cue.speakerId);
  for (const shot of plan.shots) {
    const audio = shot.performance?.audio;
    if (audio && "dialogue" in audio) for (const line of audio.dialogue) speakers.set(line.id, line.speakerId);
  }
  return speakers;
}

export type StudioCutTrack = "V1" | "A1" | "A2" | "A3" | "A4";
export interface StudioCutSource {
  readonly artifactId: string;
  readonly revision: number;
  readonly digest: string;
  readonly inFrame: number;
  readonly outFrame: number;
}
export interface StudioCutItem {
  readonly track: StudioCutTrack;
  readonly id: string;
  readonly label: string;
  readonly description: string | null;
  readonly start: number;
  readonly duration: number;
  readonly source: StudioCutSource | null;
  readonly shotId: string | null;
  readonly cueId: string | null;
  readonly placement: SoundEdit["placements"][string] | null;
}
export interface StudioCutModel {
  /** A sound-only cut has no picture track: its timeline items give the spans, and the sound edit places the voices. */
  readonly medium: "picture" | "audio";
  readonly fps: number;
  readonly frames: number;
  readonly items: readonly StudioCutItem[];
  readonly joins: readonly { readonly at: number; readonly from: string; readonly to: string; readonly method: string; readonly frames: number; readonly effect?: string }[];
  readonly silences: SoundEdit["intentionalSilences"];
  readonly timeline: Timeline;
  readonly soundEdit: SoundEdit;
}

/** Clip a sound span to the program, retaining its source trim. */
export function clipCutSound(rawStart: number, durationInFrames: number, frames: number): { start: number; duration: number; trim: number } | null {
  const start = Math.max(0, rawStart);
  const trim = start - rawStart;
  const duration = Math.min(durationInFrames - trim, frames - start);
  return duration <= 0 ? null : { start, duration, trim };
}

/** Build picture and sound spans from the same timeline semantics used by edit-decision. */
export function cutModelOf(
  timeline: Timeline,
  soundEdit: SoundEdit,
  _facts: ReadonlyMap<string, StudioEditorialMediaFacts>,
  script: Script | null,
  plan: ProductionPlanV3 | null = null,
  medium: "picture" | "audio" = "picture",
): StudioCutModel {
  const starts = itemStarts(timeline);
  // A sound placement may anchor to a segment of a placed passage: it starts where the passage's targets put that segment.
  const insidePassage = new Map<string, number>();
  for (const item of timeline.items) {
    const planned = item.kind === "passage" ? plan?.passages.find((passage) => passage.id === item.passageId) : undefined;
    let at = planned === undefined ? 0 : starts.get(item.kind === "passage" ? item.passageId : "")!;
    for (const segment of planned?.segments ?? []) {
      insidePassage.set(segment, at);
      at += plan!.shots.find((shot) => shot.id === segment)?.targetFrames ?? 0;
    }
  }
  const descriptions = new Map((plan?.shots ?? []).map((shot) => [shot.id, shot.subjectAction ?? shot.narrativePurpose]));
  const idOf = (item: Timeline["items"][number]): string => item.kind === "passage" ? item.passageId : item.shotId;
  const spanOf = (item: Timeline["items"][number]): number => item.kind === "take" ? item.outFrame - item.inFrame : item.durationInFrames;
  const picture: StudioCutItem[] = medium === "audio" ? [] : timeline.items.map((item) => {
    const id = item.kind === "passage" ? item.passageId : item.shotId;
    const inFrame = item.kind === "take" ? item.inFrame : 0;
    const outFrame = item.kind === "take" ? item.outFrame : item.durationInFrames;
    return {
      track: "V1", id, label: id, description: descriptions.get(id) ?? null, start: starts.get(id)!, duration: outFrame - inFrame,
      source: item.kind === "take" ? { ...item.take, inFrame, outFrame } : null,
      shotId: item.kind === "passage" ? null : item.shotId, cueId: null, placement: null,
    };
  });
  const last = picture[picture.length - 1];
  const frames = medium === "audio" ? timeline.items.reduce((end, item) => Math.max(end, starts.get(idOf(item))! + spanOf(item)), 0)
    : last === undefined ? 0 : last.start + last.duration;
  const lines = new Map((script?.lines ?? []).map((line, index) => [line.id, { ...line, number: index + 1 }]));
  const counters = { score: 0, bed: 0, effect: 0 };
  const sound: StudioCutItem[] = [];
  for (const [id, placement] of Object.entries(soundEdit.placements)) {
    const shotStart = starts.get(placement.anchor.shotId) ?? insidePassage.get(placement.anchor.shotId);
    if (shotStart === undefined) throw new Error(`placement ${id} anchors to an absent shot`);
    const span = clipCutSound(shotStart + placement.anchor.offsetFrames, placement.durationInFrames, frames);
    if (span === null) continue;
    const { start, duration, trim } = span;
    const cueId = placement.kind === "voice" ? placement.artifact.artifactId.split("/")[1] ?? id : null;
    const line = cueId === null ? undefined : lines.get(cueId);
    let label: string;
    if (placement.kind === "voice") label = line ? `Line ${line.number}` : id;
    else {
      counters[placement.kind]++;
      const prefix = placement.kind === "score" ? "Music" : placement.kind === "bed" ? "Bed" : "Effect";
      label = `${prefix} ${counters[placement.kind]}`;
    }
    const track = { voice: "A1", score: "A2", bed: "A3", effect: "A4" }[placement.kind] as StudioCutTrack;
    sound.push({
      track, id, label, description: line?.text ?? null, start, duration,
      source: { ...placement.artifact, inFrame: placement.sourceInFrame + trim, outFrame: placement.sourceInFrame + trim + duration },
      shotId: placement.anchor.shotId, cueId, placement,
    });
  }
  const joins = timeline.transitions.map((join) => ({
    at: starts.get(join.to)!, from: join.from, to: join.to, method: join.method, frames: join.frames,
    ...(join.effect === undefined ? {} : { effect: join.effect.kind }),
  }));
  return { medium, fps: timeline.fps, frames, items: [...picture, ...sound], joins, silences: soundEdit.intentionalSilences, timeline, soundEdit };
}

/** Read the exact document revisions bound by an edit decision, never today's pointers. */
export async function cutModelOfVersion(db: StateDatabase, address: StudioAddress, version: number): Promise<StudioCutModel | null> {
  const decision = await readStudioArtifact(db, { ...address, artifactId: "edit-decision", revision: version });
  if (decision === null) return null;
  const inputs = decision.revision.inputs ?? [];
  const timelineRef = inputs.find((ref) => ref.artifactId === "timeline");
  const soundRef = inputs.find((ref) => ref.artifactId === "sound-edit");
  if (!timelineRef || !soundRef) throw new Error("edit decision is missing its document inputs");
  const [timelineRecord, soundRecord, scriptRecord, planRecord] = await Promise.all([
    readStudioArtifact(db, { ...address, artifactId: timelineRef.artifactId, revision: timelineRef.revision }),
    readStudioArtifact(db, { ...address, artifactId: soundRef.artifactId, revision: soundRef.revision }),
    readStudioArtifact(db, { ...address, artifactId: "script" }),
    readStudioArtifact(db, { ...address, artifactId: "production-plan" }),
  ]);
  if (!timelineRecord || !soundRecord || timelineRecord.revision.digest !== timelineRef.digest || soundRecord.revision.digest !== soundRef.digest) {
    throw new Error("edit decision inputs are missing or do not match their recorded digests");
  }
  const timeline = validateTimeline(timelineRecord.content);
  const sound = validateSoundEdit(soundRecord.content);
  const script = scriptRecord ? validateScript(scriptRecord.content) : null;
  const plan = productionPlanV3Schema.safeParse(planRecord?.content);
  if (!timeline.valid || !sound.valid || (script !== null && !script.valid)) throw new Error("edit decision input document is invalid");
  const digests = [
    ...timeline.value.items.map((item) => item.kind === "take" ? item.take.digest : item.digest),
    ...Object.values(sound.value.placements).map((placement) => placement.artifact.digest),
  ];
  const facts = await readMediaFacts(db, address, digests);
  return cutModelOf(timeline.value, sound.value, facts, script?.valid ? script.value : null, plan.success ? plan.data : null, await productionMedium(db, address));
}

/** A waiting candidate is read by its immutable content references, with untouched documents from the current cut. */
export async function cutModelOfCandidate(rt: StudioRuntime, address: StudioAddress, stageId: "cut" | "sound-edit"): Promise<StudioCutModel | null> {
  const candidate = (await readStageAgentState(rt.db, address, stageId)).candidate;
  if (!candidate || candidate.state !== "current") return null;
  const scope = studioProductionScope(address.accountId, address.productionId);
  const contents = new Map(await Promise.all(candidate.documents.map(async (document) => [document.artifactId, await loadJsonValue(rt.db, scope, document.content)] as const)));
  const [currentTimeline, currentSound, currentScript, currentPlan] = await Promise.all([
    readStudioArtifact(rt.db, { ...address, artifactId: "timeline" }),
    readStudioArtifact(rt.db, { ...address, artifactId: "sound-edit" }),
    readStudioArtifact(rt.db, { ...address, artifactId: "script" }),
    readStudioArtifact(rt.db, { ...address, artifactId: "production-plan" }),
  ]);
  const timeline = validateTimeline(contents.get("timeline") ?? currentTimeline?.content);
  const sound = validateSoundEdit(contents.get("sound-edit") ?? currentSound?.content);
  const script = currentScript?.content == null ? null : validateScript(currentScript.content);
  const plan = productionPlanV3Schema.safeParse(currentPlan?.content);
  if (!timeline.valid || !sound.valid || script !== null && !script.valid) return null;
  return cutModelOf(timeline.value, sound.value, new Map(), script?.valid ? script.value : null, plan.success ? plan.data : null, await productionMedium(rt.db, address));
}

/**
 * The model the renderers draw: each placed passage that has resolved, and that the timeline names by the digest it resolved to, becomes
 * the accepted take of each of its segments in order (trimmed past the segment's handle), meeting on cuts. A passage that has not
 * resolved stays an item with no source, which the render refuses. The media of a segment is the accepted take, never a digest of the passage.
 */
export function expandResolvedPassages(model: StudioCutModel, state: StudioBindingState): StudioCutModel {
  if (!model.timeline.items.some((item) => item.kind === "passage")) return model;
  // A sound-only timeline places recordings as its passages: the model already draws them, and no plan passage resolves to a take.
  if (state.medium === "audio") return model;
  const timeline = expandPassageTimeline(model.timeline, state);
  if (timeline === null) return model;
  const starts = itemStarts(timeline);
  const originals = new Set(model.timeline.items.flatMap((item) => item.kind === "passage" ? [] : [item.shotId]));
  const picture = new Map(model.items.filter((item) => item.track === "V1" && originals.has(item.id)).map((item) => [item.id, item]));
  const items: StudioCutItem[] = timeline.items.map((item) => {
    const id = item.kind === "passage" ? item.passageId : item.shotId;
    const original = picture.get(id);
    if (original) return original;
    if (item.kind !== "take") throw new Error(`passage segment ${id} has no accepted take`);
    return { track: "V1", id, label: id, description: null, start: starts.get(id)!, duration: item.outFrame - item.inFrame,
      shotId: id, cueId: null, placement: null, source: { ...item.take, inFrame: item.inFrame, outFrame: item.outFrame } };
  });
  const joins = timeline.transitions.map((join) => ({ at: starts.get(join.to)!, from: join.from, to: join.to, method: join.method,
    frames: join.frames, ...(join.effect === undefined ? {} : { effect: join.effect.kind }) }));
  return { ...model, items: [...items, ...model.items.filter((item) => item.track !== "V1")], joins };
}

/** Assign overlapping audio items to stable, non-overlapping lanes without changing their spans. */
export function cutReviewTracks(model: StudioCutModel): { readonly id: string; readonly label: string; readonly kind: "Video" | "Audio"; readonly items: readonly StudioCutItem[] }[] {
  const tracks: readonly { readonly id: StudioCutTrack; readonly label: string; readonly kind: "Video" | "Audio" }[] = [
    { id: "V1", label: "Picture", kind: "Video" }, { id: "A1", label: "Narration", kind: "Audio" },
    { id: "A2", label: "Music", kind: "Audio" }, { id: "A3", label: "Sound bed", kind: "Audio" },
    { id: "A4", label: "Sound effects", kind: "Audio" },
  ];
  const result: { id: string; label: string; kind: "Video" | "Audio"; items: StudioCutItem[] }[] = [];
  for (const track of tracks) {
    const items = model.items.filter((item) => item.track === track.id && item.start < model.frames && item.duration > 0)
      .slice().sort((a, b) => a.start - b.start || a.id.localeCompare(b.id));
    if (!items.length) continue;
    if (track.id === "V1") { result.push({ ...track, items }); continue; }
    const lanes: { cursor: number; items: StudioCutItem[] }[] = [];
    for (const item of items) {
      let lane = lanes.find((part) => part.cursor <= item.start);
      if (!lane) { lane = { cursor: 0, items: [] }; lanes.push(lane); }
      lane.items.push(item);
      lane.cursor = item.start + Math.min(item.duration, model.frames - item.start);
    }
    lanes.forEach((lane, index) => result.push({ ...track, id: index === 0 ? track.id : `${track.id}.${index + 1}`,
      label: index === 0 ? track.label : `${track.label} (${index + 1})`, items: lane.items }));
  }
  return result;
}
