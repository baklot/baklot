import { createHash } from "node:crypto";
import { BROADCAST_DELIVERY_LOUDNESS } from "../../../../core/src/ports.ts";
import type { ArtifactRef } from "../../../../core/src/studio/common.ts";
import type { StudioProgramOutcome, StudioProgramPlan } from "../../../../core/src/studio/program-render.ts";
import type { StudioReviewSource } from "../../../../core/src/studio/review-media.ts";
import { mediaRelativePath, serializeOtio } from "../../../../assembly/src/otio/convert.ts";
import { createTimeRange, type OtioClip, type OtioGap, type OtioTimeline, type OtioTrack, type OtioTrackChild } from "../../../../assembly/src/otio/schema.ts";
import { studioRenderableJoin, type StudioTransitionEffectKind } from "../../../../core/src/studio/joins.ts";
import { joinOffsets, otioJoinTransition } from "./joins/otio-join.ts";
import type { StudioAnimaticMeasurement } from "./animatic-measurement.ts";
import type { StudioAnimaticEvidenceRecord } from "./animatic-record.ts";

/**
 * The animatic is a sketch film: one picture per shot held for the plan's frames, the scratch narration at the plan's
 * placements and a temporary score under it. This module builds what the editorial renderer needs to make it (the
 * program plan and the OTIO timeline that names the same files) and turns the renderer's outcome into the measurement the
 * `animatic-render-otio` gate judges. It touches no store: the sources arrive as stored files with their digests.
 */

/** The temporary score sits twelve decibels under narration at unity (L-AUTH 8.1). */
export const STUDIO_ANIMATIC_SCORE_DB = -12;
const SCORE_VOLUME = Math.round(10 ** (STUDIO_ANIMATIC_SCORE_DB / 20) * 1000) / 1000;
/** The animatic is rendered at this many lines, in the plan's aspect. */
export const STUDIO_ANIMATIC_LINES = 540;

export interface StudioAnimaticFile {
  readonly digest: string;
  readonly bytes: number;
  readonly mediaType: string;
}
/** One shot's picture, a video of its study held for the shot's frames. */
export interface StudioAnimaticShot {
  readonly shotId: string;
  readonly frames: number;
  readonly clip: StudioAnimaticFile;
}
/** One narration line: its scratch audio, where the plan places it, and how many frames the audio holds. */
export interface StudioAnimaticLine {
  readonly lineId: string;
  readonly startFrame: number;
  readonly frames: number;
  readonly audio: StudioAnimaticFile;
  readonly speakerId: string;
  readonly text: string;
}
/** The join between two neighbouring shots as the plan's working transition says it (L-IJ 3.1); a pair with none is a cut. */
export interface StudioAnimaticJoin {
  readonly method: "cut" | "dissolve" | "effect";
  readonly effect?: StudioTransitionEffectKind | undefined;
  readonly frames: number;
}
export interface StudioAnimaticSources {
  readonly productionId: string;
  readonly plan: { readonly revision: number; readonly digest: string; readonly fps: number; readonly width: number; readonly height: number };
  readonly shots: readonly StudioAnimaticShot[];
  /** One join per adjacent pair of shots. Absent: every pair is a cut. */
  readonly joins?: readonly StudioAnimaticJoin[] | undefined;
  readonly lines: readonly StudioAnimaticLine[];
  readonly score: StudioAnimaticFile | null;
}

export class StudioAnimaticRefused extends Error {
  constructor(readonly code: "invalid_sources", message: string) {
    super(message);
    this.name = "StudioAnimaticRefused";
  }
}
function refuse(message: string): never { throw new StudioAnimaticRefused("invalid_sources", message); }

/** The frame size: 540 lines high in the plan's aspect, both sides even, as the renderer requires. */
export function studioAnimaticFrameSize(aspect: "16:9" | "9:16" | "1:1" | "4:3"): { readonly width: number; readonly height: number } {
  const [w, h] = aspect.split(":").map(Number) as [number, number];
  const side = (value: number): number => Math.max(16, Math.round(value / 2) * 2);
  return aspect === "9:16" ? { width: STUDIO_ANIMATIC_LINES, height: side(STUDIO_ANIMATIC_LINES * h / w) } : { width: side(STUDIO_ANIMATIC_LINES * w / h), height: STUDIO_ANIMATIC_LINES };
}

export interface StudioAnimaticBuild {
  readonly frames: number;
  /** The plan the editorial renderer runs, of kind `cut`. */
  readonly program: StudioProgramPlan;
  /** The OTIO timeline file. Its digest is the animatic revision's digest. */
  readonly timeline: { readonly text: string; readonly bytes: Uint8Array; readonly digest: string };
  /** Every file the timeline names, by the path it names it with. */
  readonly files: Readonly<Record<string, StudioAnimaticFile>>;
  /** The measured spans, by the id the renderer reports them under. */
  readonly lines: readonly { readonly spanId: string; readonly lineId: string; readonly startFrame: number; readonly endFrame: number }[];
}

const sha256 = (bytes: Uint8Array): string => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
const lineSpan = (index: number): string => `line-${index}`;
const END_LAST = "end-last";
const END_PAST = "end-past";

function checkFile(file: StudioAnimaticFile, what: string, kind: "video" | "audio"): void {
  if (!/^sha256:[a-f0-9]{64}$/.test(file.digest) || !Number.isSafeInteger(file.bytes) || file.bytes < 1 || !file.mediaType.startsWith(`${kind}/`)) {
    refuse(`${what} is not a stored ${kind} file`);
  }
}

/**
 * The frames the clip of a shot must hold for the joins on either side of it: the shot's own frames, plus the later half of the join before
 * it (frames after the cut) and the earlier half of the join after it (frames before the cut). A cut adds none.
 */
export function studioAnimaticClipFrames(shotFrames: number, joinBeforeFrames: number, joinAfterFrames: number): number {
  return shotFrames + joinOffsets(joinBeforeFrames).inOffset + joinOffsets(joinAfterFrames).outOffset;
}

/**
 * The program plan and the timeline for one animatic. Both are built from the same sources, so the file the gate reads and
 * the picture the renderer makes cannot name different media.
 */
export function buildStudioAnimatic(sources: StudioAnimaticSources): StudioAnimaticBuild {
  const { fps, width, height } = sources.plan;
  if (sources.shots.length === 0) refuse("the animatic has no shots");
  const joinsOf = sources.joins ?? sources.shots.slice(1).map((): StudioAnimaticJoin => ({ method: "cut", frames: 0 }));
  if (joinsOf.length !== sources.shots.length - 1) refuse("the animatic needs one join between each two shots");
  const drawnJoins = joinsOf.map((join, index) => {
    const drawn = studioRenderableJoin({ method: join.method, frames: join.frames, effect: join.effect === undefined ? undefined : { kind: join.effect } });
    if (drawn === null) refuse(`the join after shot ${sources.shots[index]!.shotId} cannot be drawn`);
    return drawn;
  });
  const seenShots = new Set<string>();
  let frames = 0;
  for (const shot of sources.shots) {
    if (seenShots.has(shot.shotId) || !Number.isSafeInteger(shot.frames) || shot.frames < 1) refuse(`shot ${shot.shotId} has no frames or appears twice`);
    seenShots.add(shot.shotId);
    checkFile(shot.clip, `the picture of shot ${shot.shotId}`, "video");
    frames += shot.frames;
  }
  // A dissolve or an effect overlaps the two shots it joins, centred on the cut, so the program keeps the plan's own length and the plan's
  // own narration frames: each shot's clip holds its frames plus the half of each join that lands on it (the half before the cut on the
  // shot that ends, the other half on the shot that begins), and the placed picture keeps the shot's frames.
  const heldFrames = sources.shots.map((shot, index) => studioAnimaticClipFrames(shot.frames, index === 0 ? 0 : drawnJoins[index - 1]!.frames, drawnJoins[index]?.frames ?? 0));
  sources.shots.forEach((shot, index) => {
    const behind = index === 0 ? 0 : joinOffsets(drawnJoins[index - 1]!.frames).outOffset, ahead = drawnJoins[index] === undefined ? 0 : joinOffsets(drawnJoins[index]!.frames).inOffset;
    if (behind + ahead >= shot.frames) refuse(`shot ${shot.shotId} has ${shot.frames} frames, too few for the joins on either side of it`);
  });
  if (frames > 216000) refuse("the animatic is longer than the renderer holds");
  const lines = [...sources.lines].sort((a, b) => a.startFrame - b.startFrame);
  const placed: { readonly line: StudioAnimaticLine; readonly frames: number }[] = [];
  let cursor = 0;
  for (const line of lines) {
    checkFile(line.audio, `the narration of ${line.lineId}`, "audio");
    if (!Number.isSafeInteger(line.startFrame) || line.startFrame < 0 || line.startFrame >= frames || !Number.isSafeInteger(line.frames) || line.frames < 1) {
      refuse(`narration line ${line.lineId} is not placed inside the animatic`);
    }
    if (line.startFrame < cursor) refuse(`narration line ${line.lineId} overlaps the line before it`);
    const held = Math.min(line.frames, frames - line.startFrame);
    placed.push({ line, frames: held });
    cursor = line.startFrame + held;
  }
  if (new Set(lines.map((line) => line.lineId)).size !== lines.length) refuse("a narration line appears twice");
  if (sources.score !== null) checkFile(sources.score, "the temporary score", "audio");
  if (placed.length === 0 && sources.score === null) refuse("the animatic has neither narration nor a score");

  const files = new Map<string, StudioAnimaticFile>();
  const named = (file: StudioAnimaticFile): string => {
    const path = mediaRelativePath(file.digest as never, file.mediaType);
    files.set(path, file);
    return path;
  };
  const reference = (file: StudioAnimaticFile, length: number) => ({
    DEFAULT_MEDIA: {
      OTIO_SCHEMA: "ExternalReference.1" as const, name: "", available_range: createTimeRange(0, length, fps), available_image_bounds: null,
      target_url: named(file), metadata: { backlot: { schemaVersion: 1, mediaType: file.mediaType } },
    },
  });

  const picture: OtioTrackChild[] = [];
  sources.shots.forEach((shot, index) => {
    const incoming = index === 0 ? null : drawnJoins[index - 1]!, outgoing = drawnJoins[index] ?? null;
    // The clip holds `heldFrames[index]`; the placed picture is the shot's own frames, after the half of the join before it.
    const inOffset = incoming === null || incoming.method === "cut" ? 0 : joinOffsets(incoming.frames).inOffset;
    picture.push({
      OTIO_SCHEMA: "Clip.2", name: shot.shotId, source_range: createTimeRange(inOffset, shot.frames, fps),
      metadata: { backlot: { schemaVersion: 1, role: "shot", shotId: shot.shotId } },
      media_references: reference(shot.clip, heldFrames[index]!), active_media_reference_key: "DEFAULT_MEDIA",
    });
    if (outgoing !== null && outgoing.method !== "cut") picture.push(otioJoinTransition(outgoing, fps));
  });
  const narration: (OtioClip | OtioGap)[] = [];
  cursor = 0;
  for (const { line, frames: held } of placed) {
    if (line.startFrame > cursor) narration.push({ OTIO_SCHEMA: "Gap.1", name: "", source_range: createTimeRange(0, line.startFrame - cursor, fps) });
    narration.push({
      OTIO_SCHEMA: "Clip.2", name: line.lineId, source_range: createTimeRange(0, held, fps),
      metadata: { backlot: { schemaVersion: 1, role: "narration", cueId: line.lineId, speakerId: line.speakerId, text: line.text, volume: 1 } },
      media_references: reference(line.audio, line.frames), active_media_reference_key: "DEFAULT_MEDIA",
    });
    cursor = line.startFrame + held;
  }
  const tracks: OtioTrack[] = [{ OTIO_SCHEMA: "Track.1", name: "Picture", kind: "Video", source_range: null, children: picture }];
  if (narration.length > 0) tracks.push({ OTIO_SCHEMA: "Track.1", name: "Narration", kind: "Audio", source_range: null, children: narration });
  if (sources.score !== null) {
    tracks.push({
      OTIO_SCHEMA: "Track.1", name: "Temporary score", kind: "Audio", source_range: null,
      children: [{
        OTIO_SCHEMA: "Clip.2", name: "temp-score", source_range: createTimeRange(0, frames, fps),
        metadata: { backlot: { schemaVersion: 1, role: "music", volume: SCORE_VOLUME } },
        media_references: reference(sources.score, frames), active_media_reference_key: "DEFAULT_MEDIA",
      }],
    });
  }
  const { targetLufs, toleranceLu, maxTruePeakDbfs } = BROADCAST_DELIVERY_LOUDNESS;
  const timeline: OtioTimeline = {
    OTIO_SCHEMA: "Timeline.1", name: "Animatic", global_start_time: null,
    metadata: { backlot: { schemaVersion: 1, productionId: sources.productionId, width, height, fps, seed: sources.plan.digest, linearDeliveryLoudness: { targetLufs, toleranceLu, maxTruePeakDbfs } } },
    tracks: { OTIO_SCHEMA: "Stack.1", name: "", metadata: {}, source_range: createTimeRange(0, frames, fps), children: tracks },
  };
  const text = serializeOtio(timeline);
  const bytes = new TextEncoder().encode(text);

  const inputs = new Map<string, StudioAnimaticFile>();
  for (const file of [...sources.shots.map((shot) => shot.clip), ...placed.map(({ line }) => line.audio), ...(sources.score === null ? [] : [sources.score])]) inputs.set(file.digest, file);
  const spans = placed.map(({ line, frames: held }, index) => ({ spanId: lineSpan(index), lineId: line.lineId, startFrame: line.startFrame, endFrame: line.startFrame + held }));
  const program: StudioProgramPlan = {
    schemaVersion: 1, kind: "cut", profile: "cut-v1", fps, width, height, frames,
    picture: {
      items: sources.shots.map((shot, index) => ({ id: `shot-${index}`, input: shot.clip.digest, inFrame: 0, outFrame: heldFrames[index]!, grade: null })),
      joins: drawnJoins.map((join, after) => join.method === "effect" ? { after, method: "effect" as const, effect: join.effect, frames: join.frames } : { after, method: join.method, frames: join.frames }),
      titles: [],
    },
    sound: {
      placements: [
        ...placed.map(({ line, frames: held }, index) => ({
          id: lineSpan(index), kind: "voice" as const, input: line.audio.digest, sourceInFrame: 0, startFrame: line.startFrame, durationInFrames: held,
          volume: 1, duckTo: 1, fadeInFrames: 0, fadeOutFrames: 0,
        })),
        ...(sources.score === null ? [] : [{
          id: "score", kind: "score" as const, input: sources.score.digest, sourceInFrame: 0, startFrame: 0, durationInFrames: frames,
          volume: SCORE_VOLUME, duckTo: null, fadeInFrames: 0, fadeOutFrames: 0,
        }]),
      ],
      silences: [], duckRampFrames: 6, stems: null,
      loudness: { rule: "linear", targetLufs, toleranceLu, maxTruePeakDbfs, maxLoudnessRangeLu: null },
    },
    textFree: false,
    measure: {
      frames: true, loudness: true, stems: false, levels: false, joins: false, pauses: [], probe: [],
      spans: [
        ...placed.map(({ line, frames: held }, index) => ({ id: lineSpan(index), of: line.audio.digest, startFrame: 0, durationInFrames: held })),
        { id: END_LAST, of: "program" as const, startFrame: frames - 1, durationInFrames: 1 },
        { id: END_PAST, of: "program" as const, startFrame: frames, durationInFrames: 1 },
      ],
    },
    archive: null,
    inputs: [...inputs.values()].map((file) => ({ digest: file.digest, mediaType: file.mediaType, bytes: file.bytes })),
  };
  return { frames, program, timeline: { text, bytes, digest: sha256(bytes) }, files: Object.fromEntries(files), lines: spans };
}

/** The level a span's measurement printed: a number, or null when the command printed none. Silence is `-inf`, which JSON stores as null. */
function peakOf(outcome: StudioProgramOutcome, id: string): { readonly measured: boolean; readonly peak: number | null } {
  const found = outcome.measurements.find((item) => item.id === id);
  if (found === undefined) return { measured: false, peak: null };
  const value = found.values["peakDb"];
  return { measured: true, peak: typeof value === "number" ? value : null };
}

/** The floor for a line the renderer could not hear: far under the gate's audibility line, so it fails there. */
const INAUDIBLE_DB = -120;

/**
 * What the gate judges, taken from the render's outcome. A line is measured on its own scratch audio, because the score
 * plays under it in the mix and would hide a silent line. The renderer's declared span command reports the loudest sample,
 * not the mean, so `meanVolumeDb` carries the line's peak level: a line is audible when its peak is.
 * Picture and sound end together when the last frame of the program has sound and the frame after it has none.
 */
export function studioAnimaticMeasurement(input: {
  readonly build: StudioAnimaticBuild;
  readonly outcome: StudioProgramOutcome;
  readonly animatic: ArtifactRef;
  readonly plan: { readonly revision: number; readonly digest: string; readonly fps: number };
}): StudioAnimaticMeasurement {
  const { build, outcome } = input;
  const program = outcome.outputs.find((output) => output.name === "program");
  if (outcome.status !== "ok" || outcome.facts === null || program === undefined) refuse("the render did not make a program");
  const loudness = outcome.measurements.find((item) => item.id === "loudness");
  const integrated = loudness?.values["integratedLufs"];
  const truePeak = loudness?.values["truePeakDbfs"];
  if (typeof integrated !== "number" || typeof truePeak !== "number") refuse("the render did not measure the loudness");
  const last = peakOf(outcome, END_LAST);
  const past = peakOf(outcome, END_PAST);
  if (!last.measured || !past.measured) refuse("the render did not measure the end of the program");
  const endGapFrames = last.peak === null ? 1 : past.peak !== null && Number.isFinite(past.peak) ? 1 : 0;
  return {
    format: "studio-animatic-measurement-v1",
    animatic: input.animatic,
    plan: { revision: input.plan.revision, digest: input.plan.digest, frames: build.frames, fps: input.plan.fps },
    frames: outcome.facts.frames,
    fps: outcome.facts.fps > 0 ? outcome.facts.fps : input.plan.fps,
    endGapFrames,
    integratedLufs: integrated,
    truePeakDbtp: truePeak,
    lines: build.lines.map((span) => {
      const measured = peakOf(outcome, span.spanId);
      return {
        lineId: span.lineId, startFrame: span.startFrame, endFrame: span.endFrame,
        meanVolumeDb: measured.peak !== null && Number.isFinite(measured.peak) ? measured.peak : INAUDIBLE_DB,
      };
    }),
    bundleDigest: build.timeline.digest,
    commands: outcome.measurements.map((item) => ({ id: item.id, line: item.argv.join(" "), inputs: [item.input], outputSha256: program.digest })),
  };
}

const REVIEW_TEXT = 500;
const clip = (value: string): string => value.length <= REVIEW_TEXT ? value : `${value.slice(0, REVIEW_TEXT - 1)}…`;

/** The review source of one animatic version: the rendered program, the shots as picture items and each line as a marker. */
export function studioAnimaticReviewSource(record: StudioAnimaticEvidenceRecord, input: { readonly productionId: string; readonly version: number }): StudioReviewSource {
  const fps = record.measurement.fps;
  const frames = record.measurement.frames;
  const timeline = JSON.parse(record.timeline) as OtioTimeline;
  const picture: StudioReviewSource["tracks"][number]["items"][number][] = [];
  const sound: StudioReviewSource["tracks"][number]["items"][number][] = [];
  const markers: StudioReviewSource["markers"][number][] = [];
  // Every item names the animatic revision it belongs to: the revision is the timeline file, the program is the video rendered from it, and an agent read of the revision is bound to the timeline, not to the video's digest.
  const subject = { artifactId: "animatic", revision: input.version, digest: record.measurement.bundleDigest };
  for (const track of timeline.tracks.children) {
    if (track.OTIO_SCHEMA !== "Track.1") continue;
    let cursor = 0;
    for (const child of track.children) {
      const range = child.OTIO_SCHEMA === "Transition.1" ? null : child.source_range;
      if (range === null) continue;
      const duration = Math.round(range.duration.value * fps / range.duration.rate);
      if (child.OTIO_SCHEMA === "Clip.2") {
        const metadata = (child.metadata as { backlot?: { role?: string; shotId?: string; cueId?: string; text?: string } } | undefined)?.backlot;
        if (track.kind === "Video" && metadata?.shotId !== undefined) {
          picture.push({ id: clip(metadata.shotId), label: clip(metadata.shotId), description: null, start: cursor, duration, source: { ...subject, start: cursor, duration } });
        } else if (track.kind === "Audio" && metadata?.role === "narration" && metadata.cueId !== undefined && cursor < frames) {
          const held = Math.min(duration, frames - cursor);
          sound.push({ id: clip(metadata.cueId), label: clip(metadata.cueId), description: null, start: cursor, duration: held, source: { ...subject, start: cursor, duration: held } });
          markers.push({ kind: "line", id: clip(metadata.cueId), label: clip(metadata.cueId), text: clip(metadata.text ?? metadata.cueId), start: cursor, duration: held });
        }
      }
      cursor += duration;
    }
  }
  return {
    schemaVersion: 1, productionId: input.productionId, stageId: "animatic", version: input.version,
    label: `Version ${input.version}`, title: "Animatic", rate: fps, frames,
    programs: [{ key: "DEFAULT_MEDIA", digest: record.render.program.digest, mediaType: record.render.program.mediaType }],
    tracks: [
      { id: "V1", kind: "Video", label: "Picture", items: picture },
      ...(sound.length === 0 ? [] : [{ id: "A1", kind: "Audio" as const, label: "Narration", items: sound }]),
    ],
    markers, joins: null,
  };
}
