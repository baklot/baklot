import type { ArtifactRef } from "../../../../../core/src/studio/common.ts";
import { validateRecordingSet } from "../../../../../core/src/studio/documents/recording-set.ts";
import { validateScript } from "../../../../../core/src/studio/documents/script.ts";
import type { StudioEditorialMediaFacts } from "../../../../../core/src/studio/editorial-render.ts";
import type { StudioArtifactSnapshot, StudioBindingState } from "../contract.ts";
import { graphStateOf } from "../evaluation.ts";
import { studioArtifactCurrency } from "../graph.ts";
export type StudioTimingSheet =
  | { readonly ok: true; readonly fps: number; readonly frames: number; readonly shots: readonly { readonly shotId: string; readonly start: number; readonly frames: number }[]; readonly lines: readonly { readonly lineId: string; readonly start: number; readonly frames: number }[] }
  | { readonly ok: false; readonly reason: "media_missing" | "handle_deficit"; readonly detail: string };

export function arrangeEditorialTiming(input: {
  readonly fps: number;
  readonly shots: readonly { readonly id: string; readonly availableFrames: number }[];
  readonly lines: readonly { readonly id: string; readonly shotId: string; readonly offsetFrames: number; readonly frames: number; readonly holdFrames: number }[];
}): StudioTimingSheet {
  const fail = (reason: "media_missing" | "handle_deficit", detail: string): StudioTimingSheet => ({ ok: false, reason, detail });
  const lines: { lineId: string; start: number; frames: number }[] = [];
  const anchors = new Map<string, number>();
  let end = 0;
  for (const cue of input.lines) {
    const start = end + cue.holdFrames;
    lines.push({ lineId: cue.id, start, frames: cue.frames });
    if (!anchors.has(cue.shotId)) anchors.set(cue.shotId, start - cue.offsetFrames);
    end = start + cue.frames;
  }
  if (input.shots.length === 0 || lines.length === 0) return fail("media_missing", "The plan needs shots and narration.");
  const starts = new Array<number>(input.shots.length);
  const fixed = input.shots.flatMap((shot, index) => anchors.has(shot.id) ? [{ index, frame: anchors.get(shot.id)! }] : []);
  if (fixed.length === 0 || fixed[0]!.frame < 0 || fixed[0]!.index === 0 && fixed[0]!.frame !== 0) return fail("handle_deficit", "The first shot cannot start at its line.");
  const boundaries = [{ index: 0, frame: 0 }, ...fixed.filter((entry) => entry.index !== 0), { index: input.shots.length, frame: end }];
  for (let i = 0; i + 1 < boundaries.length; i++) {
    const left = boundaries[i]!, right = boundaries[i + 1]!;
    const count = right.index - left.index, span = right.frame - left.frame;
    if (count <= 0 || span < count) return fail("handle_deficit", "The narration leaves an impossible shot window.");
    for (let step = 0; step < count; step++) starts[left.index + step] = left.frame + Math.floor(span * step / count);
  }
  const shots: { shotId: string; start: number; frames: number }[] = [];
  for (let i = 0; i < input.shots.length; i++) {
    const shot = input.shots[i]!, start = starts[i]!, frames = (starts[i + 1] ?? end) - start;
    if (frames <= 0 || shot.availableFrames < frames) return fail("handle_deficit", `The accepted take for ${shot.id} is shorter than its window.`);
    shots.push({ shotId: shot.id, start, frames });
  }
  return { ok: true, fps: input.fps, frames: end, shots, lines };
}

/** The rate a sound-only cut is edited at: its timeline has no picture to set one, and frames only index its spans. */
export { STUDIO_AUDIO_CUT_FPS } from "../audio/relations.ts";
import { STUDIO_AUDIO_CUT_FPS } from "../audio/relations.ts";

/** The frame geometry the editorial path cuts to. A sound-only production has a rate and no picture size. */
export interface EditorialPlanFacts {
  readonly medium: "picture" | "audio";
  readonly fps: number;
  readonly width: number | null;
  readonly height: number | null;
}
/** Null while the production's plan does not compile. */
export function editorialPlanFacts(state: StudioBindingState): EditorialPlanFacts | null {
  if (state.medium === "audio") return state.audioPlan?.ok ? { medium: "audio", fps: STUDIO_AUDIO_CUT_FPS, width: null, height: null } : null;
  return state.plan.ok ? { medium: "picture", fps: state.plan.plan.fps, width: state.plan.plan.resolution.width, height: state.plan.plan.resolution.height } : null;
}

export interface EditorialMedia {
  readonly takes: ReadonlyMap<string, ArtifactRef>;
  /** Narration by cue id; in a sound-only production, each recording's current file by recording id. */
  readonly voice: ReadonlyMap<string, ArtifactRef>;
  readonly music: readonly ArtifactRef[];
  readonly sounds: readonly { readonly ref: ArtifactRef; readonly shotId: string | null; readonly kind: "bed" | "effect" }[];
}
const ref = (item: StudioArtifactSnapshot): ArtifactRef => ({ artifactId: item.artifactId, revision: item.revision, digest: item.digest });

/** Resolve the same current numbered media used by the production reels, with take acceptance from the graph. */
export function acceptedEditorialMedia(state: StudioBindingState): EditorialMedia {
  const takes = new Map<string, ArtifactRef>();
  const voice = new Map<string, ArtifactRef>();
  const music: ArtifactRef[] = [];
  const sounds: { ref: ArtifactRef; shotId: string | null; kind: "bed" | "effect" }[] = [];
  if (state.medium === "audio") {
    // Every voice in a sound-only production is a recording: the current file of each planned recording, nothing narrated.
    const set = validateRecordingSet(state.artifacts.get("recording-set")?.content ?? null);
    if (set.valid) for (const item of set.value.items) {
      const file = item.file === null ? undefined : state.artifacts.get(item.file.artifactId);
      if (item.file !== null && file !== undefined && file.revision === item.file.revision && file.digest === item.file.digest) voice.set(item.recordingId, ref(file));
    }
    return { takes, voice, music, sounds };
  }
  if (!state.plan.ok) return { takes, voice, music, sounds };
  for (const shot of state.plan.plan.shots) {
    const accepted = state.qualified?.get("accepted")?.get(`shot/${shot.id}`);
    if (!accepted || !("artifactId" in accepted)) continue;
    const item = state.artifacts.get(accepted.artifactId);
    if (item && item.digest === accepted.digest) takes.set(shot.id, ref(item));
  }
  const newest = new Map<string, { n: number; item: StudioArtifactSnapshot }>();
  for (const item of state.artifacts.values()) {
    const match = /^(voice-take\/[^/]+|sound\/[^/]+)\/([1-9][0-9]*)$/.exec(item.artifactId);
    if (match) {
      const n = Number(match[2]);
      const previous = newest.get(match[1]!);
      if (Number.isSafeInteger(n) && (!previous || n > previous.n)) newest.set(match[1]!, { n, item });
    } else if (/^score-take\/[1-9][0-9]*$/.test(item.artifactId) && studioArtifactCurrency(graphStateOf(state), item.artifactId).current) music.push(ref(item));
  }
  for (const [key, { item }] of newest) {
    if (!studioArtifactCurrency(graphStateOf(state), item.artifactId).current) continue;
    if (key.startsWith("voice-take/")) voice.set(key.slice("voice-take/".length), ref(item));
    else {
      const sceneId = key.slice("sound/".length);
      const shotId = state.plan.plan.shots.find((shot) => shot.id === sceneId)?.id ?? null;
      sounds.push({ ref: ref(item), shotId, kind: "bed" });
    }
  }
  music.sort((a, b) => Number(a.artifactId.split("/").at(-1)) - Number(b.artifactId.split("/").at(-1)));
  sounds.sort((a, b) => a.ref.artifactId.localeCompare(b.ref.artifactId));
  return { takes, voice, music, sounds };
}

/** A reel can be measured as soon as every plan shot has its current accepted take. */
export function takesAccepted(state: StudioBindingState): boolean {
  if (state.medium === "audio") return false;
  if (!state.plan.ok || state.plan.plan.shots.length === 0) return false;
  const takes = acceptedEditorialMedia(state).takes;
  return state.plan.plan.shots.every((shot) => takes.has(shot.id));
}

/** First cut additionally requires the current voice take for every narration cue. */
export function firstCutMediaComplete(state: StudioBindingState): boolean {
  if (state.medium === "audio") {
    const recordings = state.audioPlan?.ok ? state.audioPlan.plan.recordings : [];
    const media = acceptedEditorialMedia(state);
    return recordings.length > 0 && recordings.every((recording) => media.voice.has(recording.id));
  }
  if (!state.plan.ok || state.plan.plan.shots.length === 0) return false;
  const media = acceptedEditorialMedia(state);
  return state.plan.plan.shots.every((shot) => media.takes.has(shot.id))
    && state.plan.plan.narration.every((cue) => media.voice.has(cue.id));
}


/** Audio facts report seconds rather than video frames; convert only at the plan's frame rate. */
export function mediaFrames(fact: StudioEditorialMediaFacts | undefined, fps: number): number | null {
  if (!fact) return null;
  const frames = fact.frames !== null && fact.rate !== null && fact.rate > 0
    ? Math.floor(fact.frames * fps / fact.rate) : Math.round(fact.durationSeconds * fps);
  return Number.isSafeInteger(frames) && frames > 0 ? frames : null;
}


export function studioTimingSheet(state: StudioBindingState, facts: ReadonlyMap<string, StudioEditorialMediaFacts>): StudioTimingSheet {
  if (!state.plan.ok) return { ok: false, reason: "media_missing", detail: "The production plan is not ready." };
  const plan = state.plan.plan;
  const scriptDoc = state.artifacts.get("script");
  const script = scriptDoc?.content == null ? null : validateScript(scriptDoc.content);
  if (!script?.valid) return { ok: false, reason: "media_missing", detail: "The script is not ready." };
  const media = acceptedEditorialMedia(state);
  const holds = new Map(script.value.lines.map((line) => [line.id, line.hold?.frames ?? 0]));
  const lines: { id: string; shotId: string; offsetFrames: number; frames: number; holdFrames: number }[] = [];
  for (const cue of plan.narration) {
    const voice = media.voice.get(cue.id);
    const frames = voice ? mediaFrames(facts.get(voice.digest), plan.fps) : null;
    if (frames === null) return { ok: false, reason: "media_missing", detail: `The voice for ${cue.id} has not been measured.` };
    lines.push({ id: cue.id, shotId: cue.placement.shotId, offsetFrames: cue.placement.offsetFrames, frames, holdFrames: holds.get(cue.id) ?? 0 });
  }
  const shots: { id: string; availableFrames: number }[] = [];
  for (const shot of plan.shots) {
    const take = media.takes.get(shot.id);
    const available = take ? mediaFrames(facts.get(take.digest), plan.fps) : null;
    if (available === null) return { ok: false, reason: "media_missing", detail: `The accepted take for ${shot.id} has not been measured.` };
    shots.push({ id: shot.id, availableFrames: available });
  }
  return arrangeEditorialTiming({ fps: plan.fps, shots, lines });
}
