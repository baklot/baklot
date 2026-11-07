import { createHash } from "node:crypto";
import { resolveNativeSpeechWindow, type SpeechSpan } from "../../core/src/speech.ts";
import type { AssemblyOutcome, AssemblyRequest } from "../../core/src/ports.ts";
import type { ResolvedAssembly } from "../../assembly/src/otio/schema.ts";
import { bedCadenceRegions } from "../../assembly/src/remotion/cadence.ts";

export interface NarrationMeasurement { readonly cueId: string; readonly digest: string; readonly durationSeconds: number; readonly frames: number }
export interface AudioMeasurement { readonly id: string; readonly digest: string; readonly durationSeconds: number; readonly frames: number }
export interface ScoreMeasurement { readonly digest: string; readonly durationSeconds: number; readonly frames: number }
export type ExpectedRenderedOutcome = Omit<Extract<AssemblyOutcome, { kind: "rendered" }>, "timelineBundle"> & { readonly timelineBundle: { readonly contentDigest: string; readonly archiveDigest: string } };

function canonical(value: unknown): string {
 if (value === null || typeof value !== "object") { const json = JSON.stringify(value); if (json === undefined) throw new Error("Non-JSON binding"); return json; }
 if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
 const object = value as Record<string, unknown>;
 return `{${Object.keys(object).sort().map(key => `${JSON.stringify(key)}:${canonical(object[key])}`).join(",")}}`;
}
function equal(actual: unknown, expected: unknown, label: string): void {
 if (canonical(actual) !== canonical(expected)) throw new Error(`Timeline ${label} mismatch`);
}
const contentDigest = (value: unknown) => `sha256:${createHash("sha256").update(canonical(value)).digest("hex")}`;
const optional = (value: unknown) => value === undefined ? null : value;

/** Compares parsed OTIO against controller-derived request and validated outcome.
 * Narration durations must come from independent source-byte measurement. */
export function verifyTimelineSemantics(input: {
 request: AssemblyRequest; outcome: ExpectedRenderedOutcome; assembly: ResolvedAssembly;
 archiveDigest: string; contentDigest: string; narrationMeasurements: readonly NarrationMeasurement[]; effectMeasurements: readonly AudioMeasurement[]; bedMeasurements: readonly AudioMeasurement[]; scoreMeasurement: ScoreMeasurement | null;
}) {
 const { request: req, outcome, assembly: got, narrationMeasurements: measurements, effectMeasurements, bedMeasurements, scoreMeasurement } = input;
 if (!req || !outcome || outcome.kind !== "rendered" || !outcome.timelineBundle || outcome.timelineBundle.archiveDigest !== input.archiveDigest || outcome.timelineBundle.contentDigest !== input.contentDigest) throw new Error("Timeline outcome binding mismatch");
 if (!Array.isArray(req.shots) || req.shots.length === 0 || !Array.isArray(req.narration) || !Array.isArray(measurements) || req.shots.some(shot => shot.renderKind === "composed")) throw new Error("Unsupported or invalid timeline request");
 if (!Number.isFinite(req.fps) || req.fps <= 0 || !Number.isSafeInteger(req.width) || req.width < 1 || !Number.isSafeInteger(req.height) || req.height < 1 || !/^sha256:[a-f0-9]{64}$/.test(outcome.digest)) throw new Error("Invalid timeline output dimensions or digest");
 if (req.captionsDigest || got.captionsDigest || (got.captions && got.captions.length > 0)) throw new Error("Timeline captions require independent content verification");
 if ((req.soundEffects ?? []).some(effect => effect.durationInFrames === undefined)) throw new Error("Timeline effect requires independently verified duration");
 equal([got.productionId, got.width, got.height, got.fps], [req.productionId, req.width, req.height, req.fps], "identity");
 equal(optional(got.graphics), optional(req.graphics), "graphics");
 equal(optional(got.resolveFrames), optional(req.resolveFrames), "resolve frames");
 equal(optional(got.musicResolveFrames), optional(req.musicResolveFrames), "music resolve frames");
 equal(optional(got.provenance), optional(req.provenance), "provenance");
 if (got.filmLook || got.loudness || got.linearDeliveryLoudness || got.persistComposite) throw new Error("Unrequested timeline rendering options");
 if (got.shots.length !== req.shots.length || got.timeline.transitions.length !== 0) throw new Error("Timeline shots or transitions mismatch");
 let start = 0;
 const speech: SpeechSpan[] = [];
 const boundaries: number[] = [];
 for (let i = 0; i < req.shots.length; i++) {
  const shot = req.shots[i]!;
  if (shot.renderKind === "composed") throw new Error("Composed timeline shot requires independent material verification");
  const actual = got.shots[i]!;
  if (actual.renderKind === "composed") throw new Error("Timeline shot role mismatch");
  if (!Number.isSafeInteger(shot.inFrame) || !Number.isSafeInteger(shot.outFrame) || shot.inFrame < 0 || shot.outFrame <= shot.inFrame) throw new Error("Invalid shot trim");
  const duration = shot.outFrame - shot.inFrame;
  equal([actual.shotId, actual.digest, actual.inFrame, actual.outFrame, actual.timelineStartFrame, actual.durationInFrames, actual.incomingDissolveFrames ?? 0, actual.outgoingDissolveFrames ?? 0], [shot.shotId, shot.digest, shot.inFrame, shot.outFrame, start, duration, 0, 0], `shot ${i}`);
  if (i > 0) boundaries.push(start);
  const native = shot.nativeSpeech;
  if (native) {
   const window = resolveNativeSpeechWindow(shot.shotId, native, shot.inFrame, shot.outFrame);
   equal(optional(actual.nativeSpeech), { speakerId: native.speakerId, ...(native.text !== undefined ? { text: native.text } : {}), ...window }, `shot ${i} native speech`);
   speech.push({ id: `shot:${shot.shotId}`, speakerId: native.speakerId, source: "native", startFrame: start + window.fromFrame - shot.inFrame, endFrame: start + window.toFrame - shot.inFrame, ...(native.text !== undefined ? { text: native.text } : {}) });
  } else if (actual.nativeSpeech) throw new Error("Unexpected native speech");
  start += duration;
 }
 equal([got.totalFrames, got.timeline.totalFrames, outcome.frames], [start, start, start], "frame count");
 equal(outcome.shotBoundaries, boundaries, "shot boundaries");
 equal(outcome.cadence, bedCadenceRegions(start, req.musicResolveFrames ?? req.resolveFrames), "cadence");
 if (!Array.isArray(effectMeasurements) || effectMeasurements.length !== (req.soundEffects ?? []).length || !Array.isArray(bedMeasurements) || bedMeasurements.length !== (req.ambientBeds ?? []).length) throw new Error("Audio measurement cardinality mismatch");
 for (let i = 0; i < (req.soundEffects ?? []).length; i++) {
  const effect = req.soundEffects![i]!, measured = effectMeasurements[i]!;
  if (!measured || measured.id !== effect.id || measured.digest !== effect.digest || !Number.isFinite(measured.durationSeconds) || measured.durationSeconds <= 0 || !Number.isSafeInteger(measured.frames) || measured.frames !== Math.ceil(measured.durationSeconds * req.fps) || effect.durationInFrames === undefined || effect.durationInFrames > measured.frames) throw new Error("Effect measurement binding mismatch");
 }
 for (let i = 0; i < (req.ambientBeds ?? []).length; i++) {
  const bed = req.ambientBeds![i]!, measured = bedMeasurements[i]!;
  if (!measured || measured.id !== bed.id || measured.digest !== bed.digest || !Number.isFinite(measured.durationSeconds) || measured.durationSeconds <= 0 || !Number.isSafeInteger(measured.frames) || measured.frames !== Math.floor(measured.durationSeconds * req.fps) || bed.durationInFrames > measured.frames) throw new Error("Bed measurement binding mismatch");
 }
 if (req.music) {
  if (!scoreMeasurement || scoreMeasurement.digest !== req.music || !Number.isFinite(scoreMeasurement.durationSeconds) || scoreMeasurement.durationSeconds <= 0 || !Number.isSafeInteger(scoreMeasurement.frames) || scoreMeasurement.frames !== Math.floor(scoreMeasurement.durationSeconds * req.fps) || scoreMeasurement.frames < start) throw new Error("Score measurement binding mismatch");
 } else if (scoreMeasurement !== null) throw new Error("Unexpected score measurement");
 if (got.narration.length !== req.narration.length || measurements.length !== req.narration.length) throw new Error("Narration cardinality mismatch");
 for (let i = 0; i < req.narration.length; i++) {
  const cue = req.narration[i]!, actual = got.narration[i]!, measured = measurements[i]!, id = cue.cueId ?? `cue_${i}`;
  if (cue.volume !== undefined) throw new Error("Narration volume requires independent verification");
  if (!measured || measured.cueId !== id || measured.digest !== cue.digest || !Number.isFinite(measured.durationSeconds) || measured.durationSeconds <= 0 || !Number.isSafeInteger(measured.frames) || measured.frames !== Math.max(1, Math.round(measured.durationSeconds * req.fps))) throw new Error("Narration measurement binding mismatch");
  equal([actual.cueId, actual.digest, actual.startFrame, actual.durationFrames, actual.endFrame, actual.sourceStartFrame, optional(actual.speakerId), optional(actual.text), optional(actual.duckTo), optional(actual.volume)], [id, cue.digest, cue.startFrame, measured.frames, cue.startFrame + measured.frames, 0, optional(cue.speakerId), optional(cue.text), optional(cue.duckTo), null], `narration ${i}`);
  const end = Math.min(start, actual.endFrame), cueStart = Math.max(0, actual.startFrame);
  if (end > cueStart) speech.push({ id, speakerId: cue.speakerId ?? null, source: "cue", startFrame: cueStart, endFrame: end, ...(cue.text !== undefined ? { text: cue.text } : {}) });
 }
 equal(outcome.speech, speech, "speech");
 if (req.music) {
  if (!got.music) throw new Error("Timeline music missing");
  equal([got.music.digest, got.music.startFrame, got.music.durationInFrames, got.music.sourceStartFrame, optional(got.music.volume), optional(got.music.duckedVolume)], [req.music, 0, start, 0, optional(req.musicVolume), optional(req.musicDuckedVolume)], "music");
 } else if (got.music) throw new Error("Unexpected timeline music");
 for (const bed of req.ambientBeds ?? []) {
  if (!Number.isSafeInteger(bed.startFrame) || !Number.isSafeInteger(bed.durationInFrames) || bed.startFrame < 0 || bed.durationInFrames < 1 || bed.startFrame + bed.durationInFrames > start) throw new Error("Invalid ambient bed placement");
 }
 for (const effect of req.soundEffects ?? []) {
  if (!Number.isSafeInteger(effect.triggerFrame) || effect.triggerFrame < 0 || effect.durationInFrames === undefined || !Number.isSafeInteger(effect.durationInFrames) || effect.durationInFrames < 1 || effect.triggerFrame + effect.durationInFrames > start) throw new Error("Invalid sound effect placement");
 }
 const beds = (req.ambientBeds ?? []).map(bed => ({ ...bed, sourceStartFrame: 0 }));
 equal(got.ambientBeds ?? [], beds, "ambient beds");
 const effects = (req.soundEffects ?? []).map(effect => ({ ...effect, sourceStartFrame: 0 }));
 equal(got.soundEffects ?? [], effects, "sound effects");
 return { requestDigest: contentDigest(req), outcomeDigest: contentDigest(outcome), measurementDigest: contentDigest({ narrationMeasurements: measurements, effectMeasurements, bedMeasurements, scoreMeasurement }) };
}
