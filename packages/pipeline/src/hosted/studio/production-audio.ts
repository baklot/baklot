import type { ProductionPlanV3 } from "../../../../core/src/production-plan-v3.ts";
import type { ModelRef } from "../../../../core/src/provider-vocabulary.ts";
import { castVoicePin, type Cast } from "../../../../core/src/studio/documents/cast.ts";
import { atlasRequestShape } from "../../../../core/src/atlas-request-shape.ts";
import { elevenLabsRequestShape } from "../../../../core/src/elevenlabs-request-shape.ts";
import { validateScript } from "../../../../core/src/studio/documents/script.ts";
import type { StudioBindingState } from "./contract.ts";
import type { Json } from "../production-state.ts";

/** A line is identified by its authored id, not its position in an audio track. */
export interface StudioProductionVoiceLine {
 readonly id: string;
 readonly speakerId: string;
 readonly text: string;
 readonly languageCode: string | null;
 readonly shotId: string;
 /** Null when the plan has no timed placement for the line. */
 readonly startFrame: number | null;
}

export interface StudioProductionMusicCue {
 readonly number: number;
 readonly startFrame: number;
 readonly endFrame: number;
 readonly durationSeconds: number;
}

/** Supplied by the animatic timing reader; frame positions bind to this exact animatic revision. */
export interface StudioAnimaticHoldTiming {
 readonly animatic: { readonly artifactId: string; readonly revision: number; readonly digest: string };
 readonly framesByHoldId: Readonly<Record<string, number>>;
}

/**
 * The animatic's hold positions, for the music cues the policy breaks at a hold: a script hold follows its line, so it begins where the
 * animatic measured that line to end. The positions are those of the current animatic revision, which the timing names, and null when
 * there is no current animatic evidence or no script to name the holds.
 */
export function studioAnimaticHoldTiming(state: StudioBindingState): StudioAnimaticHoldTiming | null {
 const animatic = state.artifacts.get("animatic");
 const evidence = animatic?.animatic;
 const content = state.artifacts.get("script")?.content;
 if (animatic === undefined || evidence === undefined || content === undefined || content === null) return null;
 const script = validateScript(content);
 if (!script.valid) return null;
 const frames: Record<string, number> = {};
 for (const line of script.value.lines) {
  if (line.hold === undefined) continue;
  const measured = evidence.measurement.lines.find((entry) => entry.lineId === line.id);
  if (measured !== undefined) frames[line.hold.id] = measured.endFrame;
 }
 return { animatic: { artifactId: "animatic", revision: animatic.revision, digest: animatic.digest }, framesByHoldId: frames };
}

export type StudioProductionScorePlan =
 | { readonly kind: "ready"; readonly cues: readonly StudioProductionMusicCue[] }
 | { readonly kind: "held"; readonly reason: "waits for the animatic's timing" };

export interface StudioProductionSoundBed {
 readonly sceneId: string;
 readonly startFrame: number;
 readonly endFrame: number;
 readonly description: string;
 readonly durationSeconds: number;
}

type SpeechDraft = {
 readonly kind: "speech";
 readonly text: string;
 readonly voice: { readonly provider: "elevenLabs" | "atlasCloud"; readonly id: string };
 readonly languageCode: string | null;
 readonly settings: Json | null;
};

type VoiceDraftResult =
 | { readonly kind: "ready"; readonly draft: SpeechDraft; readonly pin?: ModelRef }
 | { readonly kind: "held"; readonly reason: "rights_missing" | "route_unavailable"; readonly detail: string };

interface ShotSpan {
 readonly shot: ProductionPlanV3["shots"][number];
 readonly start: number;
 readonly end: number;
}

function spansOf(plan: ProductionPlanV3): readonly ShotSpan[] {
 let frame = 0;
 return plan.shots.map((shot) => {
  const start = frame;
  frame += shot.targetFrames;
  if (!Number.isSafeInteger(frame)) throw new Error("production duration exceeds safe frame precision");
  return { shot, start, end: frame };
 });
}

/** Narration is followed by shot dialogue in plan order, with no repeated output for a repeated line. */
export function studioProductionVoiceLines(plan: ProductionPlanV3): readonly StudioProductionVoiceLine[] {
 const spans = spansOf(plan);
 const starts = new Map(spans.map(({ shot, start }) => [shot.id, start] as const));
 const lines: StudioProductionVoiceLine[] = [];
 const seen = new Map<string, StudioProductionVoiceLine>();
 const append = (line: StudioProductionVoiceLine) => {
  const prior = seen.get(line.id);
  if (prior !== undefined) {
   if (prior.speakerId !== line.speakerId || prior.text !== line.text || prior.languageCode !== line.languageCode) {
    throw new Error(`line ${line.id} has conflicting speech`);
   }
   return;
  }
  seen.set(line.id, line);
  lines.push(line);
 };
 for (const cue of plan.narration) {
  const start = starts.get(cue.placement.shotId);
  const shot = spans.find((item) => item.shot.id === cue.placement.shotId);
  if (start === undefined || shot === undefined || cue.placement.offsetFrames >= shot.shot.targetFrames) {
   throw new Error(`line ${cue.id} has an invalid shot placement`);
  }
  append({ id: cue.id, speakerId: cue.speakerId, text: cue.text, languageCode: null, shotId: cue.placement.shotId, startFrame: start + cue.placement.offsetFrames });
 }
 for (const { shot } of spans) {
  if (!("dialogue" in shot.performance.audio)) continue;
  for (const line of shot.performance.audio.dialogue) append({
   id: line.id, speakerId: line.speakerId, text: line.text, languageCode: line.language, shotId: shot.id, startFrame: null,
  });
 }
 return lines;
}

/** One line the plan voices, as the voice check reads it: whether it is narration (a voice take is required of it) and its words. */
export interface StudioProductionVoiceRead {
 readonly id: string;
 readonly narrated: boolean;
 readonly text: string;
 /** Who says it: the voice check compares each take with this speaker's cast voice, so a change of speaker moves the binding. */
 readonly speakerId: string;
}

/**
 * What the voice check reads of a plan: each line the plan voices, narration first, with its words and whether it is narration.
 * The audio technical gate binds exactly this (production-plan#voice-lines), so a change the check can see moves the binding. It
 * throws as studioProductionVoiceLines does, for a line with an invalid placement or two speeches under one id.
 */
export function studioProductionVoiceReads(plan: ProductionPlanV3): readonly StudioProductionVoiceRead[] {
 const narration = new Set(plan.narration.map((cue) => cue.id));
 return studioProductionVoiceLines(plan).map((line) => ({ id: line.id, narrated: narration.has(line.id), text: line.text, speakerId: line.speakerId }));
}

/** A cast voice must explicitly name both its provider and voice id; this function makes no rights decision. */
export function studioProductionSpeechDraft(line: StudioProductionVoiceLine, cast: Cast): VoiceDraftResult {
 const member = cast.members.find((item) => item.id === line.speakerId);
 const voice = member?.role === "narrator"
  ? { provider: member.provider, id: member.voiceId, settings: member.settings ?? null }
  : member?.role === "character" && member.voice !== undefined
   ? { provider: member.voice.provider, id: member.voice.voiceId, settings: member.voice.settings }
   : null;
 if (voice === null || !voice.provider || !voice.id) return { kind: "held", reason: "rights_missing", detail: "This speaker has no voice on record." };
 if (voice.provider !== "elevenLabs" && voice.provider !== "atlasCloud") return { kind: "held", reason: "route_unavailable", detail: "This speaker's voice provider has no speech route." };
 const pin = castVoicePin(member);
 return {
  kind: "ready", ...(pin === null ? {} : { pin }),
  draft: { kind: "speech", text: line.text, voice: { provider: voice.provider, id: voice.id }, languageCode: line.languageCode, settings: voice.settings as Json | null },
 };
}

/**
 * The cast voice's settings the speech route would refuse, named. A setting the route does not take (or takes with a value it does not)
 * holds the line at admission with nothing sent, so the page names it before a Send back asks for the line again.
 */
export function studioUnsupportedVoiceSettings(provider: string, settings: unknown, model?: string): readonly string[] {
 if (settings === null || typeof settings !== "object" || Array.isArray(settings)) return [];
 if (provider !== "elevenLabs" && provider !== "atlasCloud") return [];
 const voice = { provider, id: "voice" };
 const offer = { model: model ?? (provider === "elevenLabs" ? "eleven_v4" : "elevenlabs/v3/text-to-speech"), operationClass: "final-voice" };
 const accepts = (values: unknown) => provider === "elevenLabs"
  ? elevenLabsRequestShape(offer, { kind: "speech", voice, settings: values }).usable
  : atlasRequestShape(offer, { kind: "speech", voice, settings: values }).usable;
 // A route that rejects the model even without settings has no setting to correct.
 if (model !== undefined && !accepts(null)) return [];
 return Object.keys(settings).filter((name) => !accepts({ [name]: (settings as Record<string, unknown>)[name] }));
}

/**
 * The measured span of the music cue a `score-take/<n>` is made for, as the policy's cue breaks and the animatic's hold frames place it now:
 * the span the take's input digest names, so a replacement animatic that moves a cue makes the old take out of date. `held` while the breaks
 * wait for the animatic's timing; null for an id that is not a cue of this production.
 */
export function studioScoreCueSpan(state: StudioBindingState, artifactId: string): { readonly startFrame: number; readonly endFrame: number } | "held" | null {
 const number = /^score-take\/([1-9][0-9]*)$/.exec(artifactId)?.[1];
 if (number === undefined || !state.plan.ok) return null;
 try {
  const cues = studioProductionScorePlan(state.plan.plan, state.policy.animaticSound.music, studioAnimaticHoldTiming(state));
  if (cues.kind === "held") return "held";
  const cue = cues.cues.find((item) => item.number === Number(number));
  return cue === undefined ? null : { startFrame: cue.startFrame, endFrame: cue.endFrame };
 } catch {
  return null;
 }
}

/** Authored hold ids require measured positions from the matching animatic; they are not shot ids. */
export function studioProductionScorePlan(plan: ProductionPlanV3, music: unknown, timing: StudioAnimaticHoldTiming | null): StudioProductionScorePlan {
 if (music === null) return { kind: "ready", cues: studioProductionMusicCues(plan, null) };
 if (typeof music !== "object" || Array.isArray(music)) throw new Error("invalid animatic music policy");
 const value = "cueBreaks" in music ? music.cueBreaks : undefined;
 if (value === undefined) return { kind: "ready", cues: studioProductionMusicCues(plan, null) };
 if (!Array.isArray(value) || value.some((id) => typeof id !== "string" || !id)) throw new Error("invalid score cue break ids");
 if (value.length === 0) return { kind: "ready", cues: studioProductionMusicCues(plan, []) };
 if (timing === null) return { kind: "held", reason: "waits for the animatic's timing" };
 const frames: number[] = [];
 for (const id of value) {
  const frame = timing.framesByHoldId[id];
  if (frame === undefined) return { kind: "held", reason: "waits for the animatic's timing" };
  frames.push(frame);
 }
 return { kind: "ready", cues: studioProductionMusicCues(plan, frames) };
}

/**
 * Resolve score intervals in program frames. Explicit breaks are measured animatic hold positions,
 * not hold ids or shot numbers. If no breaks were authored, group scenes without exceeding the
 * provider's 240 second limit, splitting an oversized scene only at shot starts.
 */
export function studioProductionMusicCues(plan: ProductionPlanV3, explicitBreakFrames: readonly number[] | null): readonly StudioProductionMusicCue[] {
 const spans = spansOf(plan);
 const end = spans.at(-1)?.end ?? 0;
 if (end === 0 || !Number.isSafeInteger(plan.fps) || plan.fps < 1) throw new Error("the picture plan has no timed shots");
 const limit = 240 * plan.fps;
 const breaks: number[] = [];
 if (explicitBreakFrames !== null) {
  let previous = 0;
  for (const frame of explicitBreakFrames) {
   if (!Number.isSafeInteger(frame) || frame <= previous || frame >= end) throw new Error("score cue breaks must be ordered program frames");
   if (frame - previous > limit) throw new Error("a score cue exceeds 240 seconds");
   breaks.push(frame);
   previous = frame;
  }
  if (end - previous > limit) throw new Error("a score cue exceeds 240 seconds");
 } else {
  let cueStart = 0;
  let sceneStart = 0;
  let sceneId = spans[0]!.shot.sceneId;
  const seenScenes = new Set([sceneId]);
  for (let i = 0; i < spans.length; i++) {
   const span = spans[i]!;
   if (span.shot.sceneId !== sceneId) {
    if (seenScenes.has(span.shot.sceneId)) throw new Error(`scene ${span.shot.sceneId} is not contiguous`);
    if (span.end - cueStart > limit && span.start > cueStart) {
     breaks.push(span.start);
     cueStart = span.start;
    }
    sceneStart = span.start;
    sceneId = span.shot.sceneId;
    seenScenes.add(sceneId);
   }
   if (span.end - cueStart > limit) {
    if (sceneStart > cueStart) {
     breaks.push(sceneStart);
     cueStart = sceneStart;
    }
    if (span.end - cueStart > limit && span.start > cueStart) {
     breaks.push(span.start);
     cueStart = span.start;
    }
    if (span.end - cueStart > limit) throw new Error(`shot ${span.shot.id} exceeds the score duration limit`);
   }
  }
 }
 const edges = [0, ...breaks, end];
 return edges.slice(0, -1).map((startFrame, index) => {
  const endFrame = edges[index + 1]!;
  return { number: index + 1, startFrame, endFrame, durationSeconds: Math.max(5, Math.ceil((endFrame - startFrame) / plan.fps)) };
 });
}

/** A sound bed is made only for a scene with authored sound, in the same order as the picture. */
export function studioProductionSoundBeds(plan: ProductionPlanV3): readonly StudioProductionSoundBed[] {
 const scenes = new Map<string, { start: number; end: number; sounds: string[] }>();
 let last: string | null = null;
 for (const { shot, start, end } of spansOf(plan)) {
  const scene = scenes.get(shot.sceneId);
  if (scene !== undefined && last !== shot.sceneId) throw new Error(`scene ${shot.sceneId} is not contiguous`);
  const current = scene ?? { start, end, sounds: [] };
  current.end = end;
  if (shot.sound?.trim()) current.sounds.push(shot.sound.trim());
  scenes.set(shot.sceneId, current);
  last = shot.sceneId;
 }
 return [...scenes].flatMap(([sceneId, scene]) => scene.sounds.length === 0 ? [] : [{
  sceneId, startFrame: scene.start, endFrame: scene.end, description: scene.sounds.join("; ").slice(0, 450),
  durationSeconds: Math.max(1, Math.min(22, (scene.end - scene.start) / plan.fps)),
 }]);
}

/** The words a person's note adds to a request: kept whole at the end, with what they follow cut to leave room within the bound. */
export function studioProductionSteered(base: string, steering: string | null | undefined, bound: number): string {
 const note = steering?.trim() ?? "";
 if (note === "") return base.slice(0, bound);
 const line = `\nChange: ${note}`.slice(0, bound);
 return `${base.slice(0, Math.max(0, bound - line.length))}${line}`;
}

export function studioProductionMusicDraft(plan: ProductionPlanV3, cue: StudioProductionMusicCue, direction: string, theme: string | null, steering?: string | null) {
 const base = [direction.trim(), ...(theme === null || theme.trim() === "" ? [] : [`Theme: ${theme.trim()}`])].filter(Boolean).join("\n");
 if (!base) throw new Error("a music cue needs a direction");
 return { kind: "music" as const, brief: studioProductionSteered(base, steering, 1000), title: `${plan.title}, cue ${cue.number}`.slice(0, 80), durationSeconds: cue.durationSeconds, instrumental: true as const };
}

export function studioProductionSoundDraft(bed: StudioProductionSoundBed, steering?: string | null) {
 return { kind: "sound_effect" as const, description: studioProductionSteered(bed.description, steering, 450), durationSeconds: bed.durationSeconds };
}
