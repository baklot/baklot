import type { ArtifactDigest, ShotId } from "../../../core/src/domain.ts";
import { resolveNativeSpeechWindow, type NativeSpeech } from "../../../core/src/speech.ts";
import type { LoudnessExpectation } from "../../../core/src/ports.ts";
import type { RemotionCaptionSpec, RemotionGraphicSpec } from "../remotion/types.ts";
import type {
  Timeline,
  TimelineNarrationPlacement,
  TimelineShotPlacement,
  TimelineTransitionPlacement,
  TransitionKind,
} from "../timeline.ts";
import {
  createTimeRange,
  type BacklotClipMetadata,
  type BacklotClipRole,
  type BacklotMetadata,
  type BacklotReferenceMetadata,
  type LinearDeliveryLoudness,
  type MediaReferenceDescriptor,
  type OtioClip,
  type OtioExternalReference,
  type OtioGap,
  type OtioMarker,
  type OtioStack,
  type OtioTimeline,
  type OtioTrack,
  type OtioTrackChild,
  type OtioTransition,
  type ResolvedAssembly,
  type ResolvedAssemblyBed,
  type ResolvedAssemblyEffect,
  type ResolvedAssemblyMusic,
  type ResolvedAssemblyNarration,
  type ResolvedAssemblyShot,
  type ResolvedMediaDescriptor,
} from "./schema.ts";

/**
 * Absolute tolerance for RationalTime rescale.
 * `value * productionFps / rate` must land within this distance of an integer.
 * Anything further is subframe geometry and is refused rather than rounded.
 */
export const OTIO_FRAME_TOLERANCE = 1e-6;

const ACTIVE_KEY = "DEFAULT_MEDIA";
const CANONICAL_TARGET = /^media\/([0-9a-f]{64})\.(mp4|mp3|wav|flac|m4a|json|png|jpg)$/;
const DIGEST_TEXT = /^sha256:([0-9a-f]{64})$/;

const MEDIA_EXTENSIONS: Readonly<Record<string, string>> = {
  "audio/mpeg": "mp3",
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "audio/wave": "wav",
  "audio/flac": "flac",
  "audio/mp4": "m4a",
  "audio/aac": "m4a",
  "video/mp4": "mp4",
  "application/json": "json",
  "image/png": "png",
  "image/jpeg": "jpg",
};

const EXTENSION_MIME: Readonly<Record<string, string>> = {
  mp4: "video/mp4",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  flac: "audio/flac",
  m4a: "audio/mp4",
  json: "application/json",
  png: "image/png",
  jpg: "image/jpeg",
};

const CLIP_ROLES: readonly BacklotClipRole[] = [
  "shot",
  "composition",
  "narration",
  "music",
  "bed",
  "effect",
  "native_speech",
];

export class OtioUnsupportedError extends Error {
  readonly documentPath: string;
  readonly reason: string;

  constructor(documentPath: string, reason: string) {
    super(`OTIO_UNSUPPORTED ${documentPath}: ${reason}`);
    this.name = "OtioUnsupportedError";
    this.documentPath = documentPath;
    this.reason = reason;
  }
}

function refuse(documentPath: string, reason: string): never {
  throw new OtioUnsupportedError(documentPath, reason);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function isFrame(value: number): boolean {
  return Number.isInteger(value) && Number.isFinite(value);
}

function requireFrame(value: number, documentPath: string, label: string): number {
  if (!isFrame(value)) refuse(documentPath, `fractional-frame geometry in ${label}`);
  return value;
}

// ============================================================================
// Media paths
// ============================================================================

/**
 * Maps a supported MIME type to its canonical extension.
 * Unknown types fail. Pass `fallback` only when the caller has an explicit
 * non-default extension; encoding never uses a silent MP4 default.
 */
export function mediaExtension(mediaType: string, fallback?: string): string {
  const mapped = MEDIA_EXTENSIONS[mediaType];
  if (mapped) return mapped;
  if (fallback !== undefined) return fallback;
  refuse("media-type", `unsupported media type ${mediaType}`);
}

export function mediaRelativePath(digest: ArtifactDigest, mediaType: string): string {
  const hash = digestHash(digest, "media-path");
  return `media/${hash}.${mediaExtension(mediaType)}`;
}

export function digestFromTargetUrl(targetUrl: string): ArtifactDigest {
  const parsed = parseCanonicalTarget(targetUrl, "target-url");
  return `sha256:${parsed.hash}` as ArtifactDigest;
}

function digestHash(digest: string, documentPath: string): string {
  const match = DIGEST_TEXT.exec(digest);
  if (!match) refuse(documentPath, `malformed digest ${digest}`);
  return match[1]!;
}

interface CanonicalTarget {
  readonly hash: string;
  readonly extension: string;
  readonly digest: ArtifactDigest;
}

function parseCanonicalTarget(targetUrl: string, documentPath: string): CanonicalTarget {
  if (typeof targetUrl !== "string" || targetUrl.length === 0) {
    refuse(documentPath, "missing media target");
  }
  if (
    targetUrl.includes("\\") ||
    targetUrl.includes("%") ||
    targetUrl.includes("?") ||
    targetUrl.includes("#") ||
    targetUrl.includes("://") ||
    targetUrl.startsWith("/") ||
    targetUrl.includes("..") ||
    /[\u0000-\u001f\u007f]/.test(targetUrl)
  ) {
    refuse(documentPath, `unsafe media target ${targetUrl}`);
  }
  const match = CANONICAL_TARGET.exec(targetUrl);
  if (!match) refuse(documentPath, `unsafe media target ${targetUrl}`);
  const hash = match[1]!;
  const extension = match[2]!;
  return { hash, extension, digest: `sha256:${hash}` as ArtifactDigest };
}

function mimeForTarget(
  target: CanonicalTarget,
  declared: string | undefined,
  documentPath: string,
): string {
  if (declared === undefined) return EXTENSION_MIME[target.extension]!;
  if (MEDIA_EXTENSIONS[declared] !== target.extension) {
    refuse(documentPath, `media type ${declared} does not match ${target.extension}`);
  }
  return declared;
}

// ============================================================================
// Time
// ============================================================================

function toFrames(time: unknown, fps: number, documentPath: string, label: string): number {
  if (!isRecord(time) || time.OTIO_SCHEMA !== "RationalTime.1") {
    refuse(documentPath, `${label} is not RationalTime.1`);
  }
  const value = time.value;
  const rate = time.rate;
  if (typeof value !== "number" || typeof rate !== "number" || !Number.isFinite(value) || !Number.isFinite(rate) || rate <= 0) {
    refuse(documentPath, `non-positive RationalTime rate in ${label}`);
  }
  const frames = (value * fps) / rate;
  if (!Number.isFinite(frames)) refuse(documentPath, `fractional-frame geometry in ${label}`);
  const rounded = Math.round(frames);
  if (Math.abs(frames - rounded) > OTIO_FRAME_TOLERANCE) {
    refuse(documentPath, `fractional-frame geometry in ${label} (${frames})`);
  }
  return rounded;
}

function readRange(range: unknown, fps: number, documentPath: string, label: string): { start: number; duration: number } {
  if (!isRecord(range) || range.OTIO_SCHEMA !== "TimeRange.1") {
    refuse(documentPath, `${label} is missing a TimeRange`);
  }
  const start = toFrames(range.start_time, fps, documentPath, `${label} start`);
  const duration = toFrames(range.duration, fps, documentPath, `${label} duration`);
  if (duration <= 0) refuse(documentPath, `${label} duration must be positive`);
  return { start, duration };
}

function splitOffsets(frames: number): { inOffset: number; outOffset: number } {
  const inOffset = Math.floor(frames / 2);
  return { inOffset, outOffset: frames - inOffset };
}

// ============================================================================
// Metadata parsing
// ============================================================================

function documentPathOf(value: Record<string, unknown>): string {
  return typeof value.name === "string" && value.name.length > 0 ? value.name : "content.otio";
}

function readClipMetadata(raw: unknown, documentPath: string): BacklotClipMetadata {
  if (!isRecord(raw)) refuse(documentPath, "missing clip metadata");
  const backlot = raw.backlot;
  if (!isRecord(backlot) || backlot.schemaVersion !== 1) {
    refuse(documentPath, "invalid clip metadata");
  }
  const role = backlot.role;
  if (typeof role !== "string" || !CLIP_ROLES.includes(role as BacklotClipRole)) {
    refuse(documentPath, `unknown clip role ${String(role)}`);
  }
  const generation = backlot.generation;
  if (generation !== undefined && !isRecord(generation)) {
    refuse(documentPath, "generation metadata must be an object");
  }
  return {
    schemaVersion: 1,
    role: role as BacklotClipRole,
    ...optionalString(backlot, "shotId"),
    ...optionalString(backlot, "cueId"),
    ...optionalString(backlot, "id"),
    ...optionalString(backlot, "speakerId"),
    ...optionalString(backlot, "text"),
    ...optionalNumber(backlot, "volume", documentPath),
    ...optionalNumber(backlot, "duckedVolume", documentPath),
    ...optionalNumber(backlot, "duckTo", documentPath),
    ...optionalFrame(backlot, "fadeInFrames", documentPath),
    ...optionalFrame(backlot, "fadeOutFrames", documentPath),
    ...optionalFrame(backlot, "incomingDissolveFrames", documentPath),
    ...optionalFrame(backlot, "outgoingDissolveFrames", documentPath),
    ...optionalFrame(backlot, "tailHandleFrames", documentPath),
    ...optionalString(backlot, "compositionId"),
    ...(backlot.compositionProps !== undefined ? { compositionProps: backlot.compositionProps } : {}),
    ...(generation ? { generation } : {}),
  };
}

function optionalString(source: Record<string, unknown>, key: string): Record<string, string> {
  const value = source[key];
  if (typeof value !== "string" || value.length === 0) return {};
  return { [key]: value };
}

function optionalNumber(
  source: Record<string, unknown>,
  key: string,
  documentPath: string,
): Record<string, number> {
  const value = source[key];
  if (value === undefined) return {};
  if (typeof value !== "number" || !Number.isFinite(value)) {
    refuse(documentPath, `invalid ${key}`);
  }
  return { [key]: value };
}

function optionalFrame(
  source: Record<string, unknown>,
  key: string,
  documentPath: string,
): Record<string, number> {
  const value = source[key];
  if (value === undefined) return {};
  if (typeof value !== "number" || !isFrame(value) || value < 0) {
    refuse(documentPath, `invalid source handles in ${key}`);
  }
  return { [key]: value };
}

function declaredMime(ref: Record<string, unknown>, documentPath: string): string | undefined {
  const metadata = ref.metadata;
  if (metadata === undefined) return undefined;
  if (!isRecord(metadata)) refuse(documentPath, "invalid reference metadata");
  const backlot = metadata.backlot;
  if (backlot === undefined) return undefined;
  if (!isRecord(backlot) || backlot.schemaVersion !== 1 || typeof backlot.mediaType !== "string") {
    refuse(documentPath, "invalid reference metadata");
  }
  return backlot.mediaType;
}

function assertEnabled(item: Record<string, unknown>, documentPath: string, label: string): void {
  if (item.enabled === false) refuse(documentPath, `disabled ${label}`);
}

function assertNoEffects(item: Record<string, unknown>, documentPath: string, label: string): void {
  const effects = item.effects;
  if (effects === undefined) return;
  if (!Array.isArray(effects)) refuse(documentPath, `${label} effects are not an array`);
  if (effects.length > 0) refuse(documentPath, `unsupported effects on ${label}`);
}

function assertNoTrackTrim(item: Record<string, unknown>, documentPath: string): void {
  if (item.source_range != null) refuse(documentPath, "non-null track trim");
}

// ============================================================================
// Extraction
// ============================================================================

/**
 * Every active and alternate reference, validated before dedupe.
 * Identity is the canonical target hash, never a cached generation digest.
 */
export function extractMediaReferences(timeline: OtioTimeline): readonly MediaReferenceDescriptor[] {
  const root = timeline as unknown;
  if (!isRecord(root)) refuse("content.otio", "timeline is not an object");
  const documentPath = documentPathOf(root);
  const tracks = root.tracks;
  if (!isRecord(tracks) || tracks.OTIO_SCHEMA !== "Stack.1") {
    refuse(documentPath, "root tracks are not a Stack.1");
  }
  const found = new Map<string, MediaReferenceDescriptor>();
  const clips = collectClips(tracks, documentPath);
  for (const clip of clips) {
    const metadata = isRecord(clip.metadata) ? readClipMetadata(clip.metadata, documentPath) : undefined;
    if (metadata?.role === "composition") continue;
    const kind = metadata ? roleKind(metadata.role) : undefined;
    const refs = clip.media_references;
    if (!isRecord(refs)) refuse(documentPath, "clip is missing media references");
    for (const ref of Object.values(refs)) {
      addReference(found, ref, kind, metadata, documentPath);
    }
  }
  const backlot = isRecord(root.metadata) ? root.metadata.backlot : undefined;
  if (isRecord(backlot) && typeof backlot.captionsDigest === "string") {
    const hash = digestHash(backlot.captionsDigest, documentPath);
    addDigestPath(found, {
      digest: `sha256:${hash}` as ArtifactDigest,
      targetUrl: `media/${hash}.json`,
      kind: "caption",
      mediaType: "application/json",
    }, documentPath);
  }
  return [...found.values()];
}

function roleKind(role: BacklotClipRole): MediaReferenceDescriptor["kind"] {
  if (role === "native_speech" || role === "composition") return "shot";
  return role;
}

function collectClips(stack: Record<string, unknown>, documentPath: string): Record<string, unknown>[] {
  const children = stack.children;
  if (!Array.isArray(children)) refuse(documentPath, "stack children are missing");
  const clips: Record<string, unknown>[] = [];
  for (const child of children) {
    if (!isRecord(child)) refuse(documentPath, "stack child is not an object");
    if (child.OTIO_SCHEMA === "Stack.1") refuse(documentPath, "nested composition");
    if (child.OTIO_SCHEMA !== "Track.1") refuse(documentPath, "unsupported stack child");
    const trackChildren = child.children;
    if (!Array.isArray(trackChildren)) refuse(documentPath, "track children are missing");
    for (const item of trackChildren) {
      if (!isRecord(item)) refuse(documentPath, "track child is not an object");
      if (item.OTIO_SCHEMA === "Clip.2") clips.push(item);
    }
  }
  return clips;
}

function addReference(
  found: Map<string, MediaReferenceDescriptor>,
  ref: unknown,
  kind: MediaReferenceDescriptor["kind"] | undefined,
  metadata: BacklotClipMetadata | undefined,
  documentPath: string,
): void {
  if (!isRecord(ref) || ref.OTIO_SCHEMA !== "ExternalReference.1") {
    refuse(documentPath, "unsupported reference schema");
  }
  if (typeof ref.target_url !== "string") refuse(documentPath, "missing media target");
  const target = parseCanonicalTarget(ref.target_url, documentPath);
  const mediaType = mimeForTarget(target, declaredMime(ref, documentPath), documentPath);
  addDigestPath(found, {
    digest: target.digest,
    targetUrl: ref.target_url,
    mediaType,
    ...(kind ? { kind } : {}),
    ...(metadata?.shotId ? { shotId: metadata.shotId as ShotId } : {}),
    ...(metadata?.cueId ? { cueId: metadata.cueId } : {}),
    ...(metadata?.id ? { id: metadata.id } : {}),
  }, documentPath);
}

function addDigestPath(
  found: Map<string, MediaReferenceDescriptor>,
  next: MediaReferenceDescriptor,
  documentPath: string,
): void {
  const previous = found.get(next.digest);
  if (!previous) {
    found.set(next.digest, next);
    return;
  }
  if (previous.targetUrl !== next.targetUrl) {
    refuse(documentPath, `duplicate path for digest ${next.digest}`);
  }
}

// ============================================================================
// Encoder
// ============================================================================

interface ShotGeom {
  readonly shot: TimelineShotPlacement;
  readonly resolved: ResolvedAssemblyShot;
  readonly tail: number;
}

interface Pair {
  readonly kind: TransitionKind;
  readonly inOffset: number;
  readonly outOffset: number;
  readonly frames: number;
}

export function assemblyToOtio(assembly: ResolvedAssembly): OtioTimeline {
  const documentPath = `assembly:${assembly.productionId}`;
  assertConsistent(assembly, documentPath);
  const fps = assembly.fps;
  const origin = compositionOrigin(assembly);
  const cutEnd = origin + assembly.totalFrames;
  const videoTracks = encodeVideo(assembly, origin, cutEnd, fps, documentPath);
  const audioTracks = encodeAudio(assembly, origin, fps, documentPath);
  const markers = encodeMarkers(assembly, origin, fps);
  const backlot = encodeRootMetadata(assembly, origin);
  const stack: OtioStack = {
    OTIO_SCHEMA: "Stack.1",
    name: "tracks",
    metadata: {},
    source_range: createTimeRange(origin, assembly.totalFrames, fps),
    effects: [],
    markers,
    enabled: true,
    color: null,
    children: [...videoTracks, ...audioTracks],
  };
  return {
    OTIO_SCHEMA: "Timeline.1",
    name: `backlot_${assembly.productionId}`,
    global_start_time: null,
    metadata: { backlot },
    tracks: stack,
  };
}

function assertConsistent(assembly: ResolvedAssembly, documentPath: string): void {
  if (assembly.loudness && assembly.linearDeliveryLoudness) {
    refuse(documentPath, "loudness modes are mutually exclusive");
  }
  if (!isFrame(assembly.fps) || assembly.fps <= 0) refuse(documentPath, "invalid fps");
  if (assembly.timeline.fps !== assembly.fps) refuse(documentPath, "timeline fps does not match assembly");
  if (!isFrame(assembly.totalFrames) || assembly.totalFrames < 0) {
    refuse(documentPath, "fractional-frame geometry in totalFrames");
  }
  if (assembly.timeline.totalFrames !== assembly.totalFrames) {
    refuse(documentPath, "timeline duration does not match assembly");
  }
  if (assembly.shots.length !== assembly.timeline.shots.length) {
    refuse(documentPath, "resolved shots do not match the timeline");
  }
  assembly.timeline.shots.forEach((shot, index) => {
    const resolved = assembly.shots[index];
    if (!resolved || !shotAgrees(shot, resolved)) {
      refuse(documentPath, `resolved shot ${shot.shotId} does not match the timeline`);
    }
    requireFrame(shot.timelineStartFrame, documentPath, shot.shotId);
    requireFrame(shot.durationInFrames, documentPath, shot.shotId);
    if (shot.durationInFrames <= 0) refuse(documentPath, `invalid source handles for ${shot.shotId}`);
    if (shot.renderKind === "composed") return;
    requireFrame(shot.inFrame, documentPath, shot.shotId);
    requireFrame(shot.outFrame, documentPath, shot.shotId);
    if (shot.inFrame < 0) refuse(documentPath, `invalid source handles for ${shot.shotId}`);
    const tail = shot.outFrame - shot.inFrame - shot.durationInFrames;
    if (!isFrame(tail) || tail < 0) refuse(documentPath, `invalid source handles for ${shot.shotId}`);
  });
  if (assembly.narration.length !== assembly.timeline.narration.length) {
    refuse(documentPath, "resolved narration does not match the timeline");
  }
  assembly.timeline.narration.forEach((cue, index) => {
    const resolved = assembly.narration[index];
    if (!resolved || !narrationAgrees(cue, resolved)) {
      refuse(documentPath, `resolved narration ${cue.cueId} does not match the timeline`);
    }
  });
  assertBedsAgree(assembly, documentPath);
  assertEffectsAgree(assembly, documentPath);
  if (assembly.music) {
    requireFrame(assembly.music.startFrame, documentPath, "music start");
    requireFrame(assembly.music.durationInFrames, documentPath, "music duration");
    requireFrame(assembly.music.sourceStartFrame, documentPath, "music source");
    if (assembly.music.durationInFrames <= 0 || assembly.music.sourceStartFrame < 0) {
      refuse(documentPath, "invalid music window");
    }
  }
  for (const descriptor of assembly.media) {
    const hash = digestHash(descriptor.digest, documentPath);
    const target = parseCanonicalTarget(descriptor.relativePath, documentPath);
    if (target.hash !== hash) refuse(documentPath, `descriptor path does not match ${descriptor.digest}`);
    mimeForTarget(target, descriptor.mediaType, documentPath);
  }
}

function shotAgrees(shot: TimelineShotPlacement, resolved: ResolvedAssemblyShot): boolean {
  if (shot.renderKind === "composed" || resolved.renderKind === "composed") {
    return shot.renderKind === "composed"
      && resolved.renderKind === "composed"
      && shot.shotId === resolved.shotId
      && shot.compositionId === resolved.compositionId
      && JSON.stringify(shot.props) === JSON.stringify(resolved.props)
      && shot.timelineStartFrame === resolved.timelineStartFrame
      && shot.durationInFrames === resolved.durationInFrames
      && (shot.incomingDissolveFrames ?? 0) === (resolved.incomingDissolveFrames ?? 0)
      && (shot.outgoingDissolveFrames ?? 0) === (resolved.outgoingDissolveFrames ?? 0);
  }
  return shot.shotId === resolved.shotId
    && (shot.digest === undefined || shot.digest === resolved.digest)
    && shot.timelineStartFrame === resolved.timelineStartFrame
    && shot.durationInFrames === resolved.durationInFrames
    && shot.inFrame === resolved.inFrame
    && shot.outFrame === resolved.outFrame
    && (shot.incomingDissolveFrames ?? 0) === (resolved.incomingDissolveFrames ?? 0)
    && (shot.outgoingDissolveFrames ?? 0) === (resolved.outgoingDissolveFrames ?? 0)
    && speechEqual(shot.nativeSpeech, resolved.nativeSpeech);
}

function speechEqual(
  left: NativeSpeech & { readonly fromFrame: number; readonly toFrame: number; readonly volume: number } | undefined,
  right: NativeSpeech & { readonly fromFrame: number; readonly toFrame: number; readonly volume: number } | undefined,
): boolean {
  if (!left && !right) return true;
  if (!left || !right) return false;
  return left.speakerId === right.speakerId
    && left.text === right.text
    && left.fromFrame === right.fromFrame
    && left.toFrame === right.toFrame
    && left.volume === right.volume;
}

function narrationAgrees(cue: TimelineNarrationPlacement, resolved: ResolvedAssemblyNarration): boolean {
  return cue.cueId === resolved.cueId
    && (cue.digest === undefined || cue.digest === resolved.digest)
    && cue.startFrame === resolved.startFrame
    && cue.durationInFrames === resolved.durationFrames
    && cue.endFrame === resolved.endFrame
    && resolved.sourceStartFrame === (cue.sourceStartFrame ?? 0)
    && (cue.volume === undefined || cue.volume === resolved.volume)
    && cue.duckTo === resolved.duckTo;
}

function assertBedsAgree(assembly: ResolvedAssembly, documentPath: string): void {
  const resolved = assembly.ambientBeds ?? [];
  const timeline = assembly.timeline.ambientBeds ?? [];
  if (resolved.length === 0 && timeline.length === 0) return;
  if (resolved.length !== timeline.length) refuse(documentPath, "resolved beds do not match the timeline");
  resolved.forEach((bed, index) => {
    const other = timeline[index];
    if (!other || other.id !== bed.id || other.startFrame !== bed.startFrame || other.durationInFrames !== bed.durationInFrames) {
      refuse(documentPath, `resolved bed ${bed.id} does not match the timeline`);
    }
    if ((other.sourceStartFrame ?? 0) !== bed.sourceStartFrame) {
      refuse(documentPath, `resolved bed ${bed.id} source offset does not match the timeline`);
    }
    if (other.volume !== bed.volume || other.fadeInFrames !== bed.fadeInFrames || other.fadeOutFrames !== bed.fadeOutFrames) {
      refuse(documentPath, `resolved bed ${bed.id} envelope does not match the timeline`);
    }
  });
}

function assertEffectsAgree(assembly: ResolvedAssembly, documentPath: string): void {
  const resolved = assembly.soundEffects ?? [];
  const timeline = assembly.timeline.soundEffects ?? [];
  if (resolved.length === 0 && timeline.length === 0) return;
  if (resolved.length !== timeline.length) refuse(documentPath, "resolved effects do not match the timeline");
  resolved.forEach((effect, index) => {
    const other = timeline[index];
    if (!other || other.id !== effect.id || other.triggerFrame !== effect.triggerFrame) {
      refuse(documentPath, `resolved effect ${effect.id} does not match the timeline`);
    }
    if (other.durationInFrames !== effect.durationInFrames) {
      refuse(documentPath, `effect ${effect.id} duration must be measured before encoding`);
    }
    if ((other.sourceStartFrame ?? 0) !== effect.sourceStartFrame || other.volume !== effect.volume) {
      refuse(documentPath, `resolved effect ${effect.id} does not match the timeline`);
    }
  });
}

function compositionOrigin(assembly: ResolvedAssembly): number {
  const starts = [0];
  for (const shot of assembly.timeline.shots) {
    starts.push(shot.timelineStartFrame);
    if (shot.renderKind !== "composed" && shot.nativeSpeech) {
      starts.push(shot.timelineStartFrame + shot.nativeSpeech.fromFrame - shot.inFrame);
    }
  }
  for (const cue of assembly.timeline.narration) starts.push(cue.startFrame);
  for (const bed of assembly.ambientBeds ?? []) starts.push(bed.startFrame);
  for (const effect of assembly.soundEffects ?? []) starts.push(effect.triggerFrame);
  if (assembly.music) starts.push(assembly.music.startFrame);
  for (const caption of assembly.captions ?? []) starts.push(caption.startFrame);
  for (const graphic of assembly.graphics ?? []) starts.push(graphic.startFrame);
  return -Math.min(...starts);
}

function descriptorFor(assembly: ResolvedAssembly, digest: ArtifactDigest, documentPath: string): ResolvedMediaDescriptor {
  const found = assembly.media.find((item) => item.digest === digest);
  if (!found) refuse(documentPath, `missing media descriptor for ${digest}`);
  return found;
}

function externalRef(descriptor: ResolvedMediaDescriptor): OtioExternalReference {
  const metadata: { readonly backlot: BacklotReferenceMetadata } = {
    backlot: { schemaVersion: 1, mediaType: descriptor.mediaType },
  };
  return {
    OTIO_SCHEMA: "ExternalReference.1",
    metadata,
    name: "",
    available_range: null,
    available_image_bounds: null,
    target_url: descriptor.relativePath,
  };
}

function gap(duration: number, fps: number): OtioGap {
  return {
    OTIO_SCHEMA: "Gap.1",
    name: "",
    metadata: {},
    source_range: createTimeRange(0, duration, fps),
    effects: [],
    markers: [],
    enabled: true,
    color: null,
  };
}

function track(name: string, kind: "Video" | "Audio", children: readonly OtioTrackChild[]): OtioTrack {
  return {
    OTIO_SCHEMA: "Track.1",
    name,
    kind,
    metadata: {},
    source_range: null,
    effects: [],
    markers: [],
    enabled: true,
    color: null,
    children,
  };
}

function clipShell(
  name: string,
  metadata: BacklotClipMetadata,
  sourceStart: number,
  duration: number,
  fps: number,
  descriptor: ResolvedMediaDescriptor,
): OtioClip {
  return {
    OTIO_SCHEMA: "Clip.2",
    name,
    metadata: { backlot: metadata },
    source_range: createTimeRange(sourceStart, duration, fps),
    effects: [],
    markers: [],
    enabled: true,
    color: null,
    media_references: { [ACTIVE_KEY]: externalRef(descriptor) },
    active_media_reference_key: ACTIVE_KEY,
  };
}

function compositionClipShell(
  name: string,
  metadata: BacklotClipMetadata,
  duration: number,
  fps: number,
): OtioClip {
  return {
    OTIO_SCHEMA: "Clip.2",
    name,
    metadata: { backlot: metadata },
    source_range: createTimeRange(0, duration, fps),
    effects: [],
    markers: [],
    enabled: true,
    color: null,
    media_references: {},
    active_media_reference_key: "",
  };
}

function pairBetween(
  prev: ShotGeom,
  next: ShotGeom,
  transitions: readonly TimelineTransitionPlacement[],
  documentPath: string,
): Pair | null {
  const frames = prev.shot.outgoingDissolveFrames ?? 0;
  if (frames <= 0 || (next.shot.incomingDissolveFrames ?? 0) !== frames) return null;
  if (next.shot.timelineStartFrame !== prev.shot.timelineEndFrame - frames) return null;
  const matches = transitions.filter((item) =>
    item.fromShotId === prev.shot.shotId && item.toShotId === next.shot.shotId && item.kind !== "cut");
  if (matches.length > 1) refuse(documentPath, "duplicate transition identity");
  const record = matches[0];
  let inOffset: number;
  let outOffset: number;
  if (!record || (record.inOffsetFrames === undefined && record.outOffsetFrames === undefined)) {
    ({ inOffset, outOffset } = splitOffsets(frames));
  } else if (record.inOffsetFrames === undefined || record.outOffsetFrames === undefined) {
    refuse(documentPath, "transition offsets must be supplied together");
  } else {
    inOffset = record.inOffsetFrames;
    outOffset = record.outOffsetFrames;
    if (!isFrame(inOffset) || !isFrame(outOffset) || inOffset < 0 || outOffset < 0 || inOffset + outOffset !== frames) {
      refuse(documentPath, "invalid transition range");
    }
    if (record.frames !== frames || record.startFrame !== next.shot.timelineStartFrame) {
      refuse(documentPath, "transition placement does not match shot overlap");
    }
  }
  if (prev.shot.durationInFrames <= outOffset || next.shot.durationInFrames <= inOffset) return null;
  return { kind: record?.kind ?? "dissolve", inOffset, outOffset, frames };
}

function encodeVideo(
  assembly: ResolvedAssembly,
  origin: number,
  cutEnd: number,
  fps: number,
  documentPath: string,
): OtioTrack[] {
  const geoms = assembly.timeline.shots.map((shot, index) => ({
    shot,
    resolved: assembly.shots[index]!,
    tail: shot.renderKind === "composed" ? 0 : shot.outFrame - shot.inFrame - shot.durationInFrames,
  }));
  const runs: ShotGeom[][] = [];
  let current: ShotGeom[] = [];
  for (const geom of geoms) {
    const prev = current[current.length - 1];
    const serial = !prev || geom.shot.timelineStartFrame >= prev.shot.timelineEndFrame;
    const paired = prev ? pairBetween(prev, geom, assembly.timeline.transitions, documentPath) : null;
    if (!prev || serial || paired) current.push(geom);
    else {
      runs.push(current);
      current = [geom];
    }
  }
  if (current.length > 0) runs.push(current);

  const tracks = runs.map((run, index) => {
    const children: OtioTrackChild[] = [];
    let cursor = 0;
    for (let i = 0; i < run.length; i++) {
      const geom = run[i]!;
      const prev = i > 0 ? run[i - 1] : undefined;
      const next = i + 1 < run.length ? run[i + 1] : undefined;
      const incoming = prev ? pairBetween(prev, geom, assembly.timeline.transitions, documentPath) : null;
      const outgoing = next ? pairBetween(geom, next, assembly.timeline.transitions, documentPath) : null;
      const aPrev = incoming?.inOffset ?? 0;
      const bNext = outgoing?.outOffset ?? 0;
      const bodyDuration = geom.shot.durationInFrames - aPrev - bNext;
      if (bodyDuration <= 0) refuse(documentPath, "invalid transition range");
      const bodyStart = geom.shot.timelineStartFrame + origin + aPrev;
      if (bodyStart < cursor) refuse(documentPath, "video track cursor overlaps a clip body");
      if (bodyStart > cursor) children.push(gap(bodyStart - cursor, fps));
      const isolatedIn = incoming ? undefined : geom.shot.incomingDissolveFrames;
      const isolatedOut = outgoing ? undefined : geom.shot.outgoingDissolveFrames;
      const metadata: BacklotClipMetadata = {
          schemaVersion: 1,
        role: geom.shot.renderKind === "composed" ? "composition" : "shot",
          shotId: geom.shot.shotId,
          ...(isolatedIn ? { incomingDissolveFrames: isolatedIn } : {}),
          ...(isolatedOut ? { outgoingDissolveFrames: isolatedOut } : {}),
          ...(geom.tail > 0 ? { tailHandleFrames: geom.tail } : {}),
      };
      if (geom.shot.renderKind === "composed") {
        if (!geom.shot.compositionId || geom.shot.props === undefined) {
          refuse(documentPath, `missing composition declaration for ${geom.shot.shotId}`);
        }
        children.push(compositionClipShell(
          geom.shot.shotId,
          {
            ...metadata,
            compositionId: geom.shot.compositionId,
            compositionProps: geom.shot.props,
          },
          bodyDuration,
          fps,
        ));
      } else {
        children.push(clipShell(
          geom.shot.shotId,
          {
            ...metadata,
            ...(geom.resolved.renderKind !== "composed" && geom.resolved.metadata
              ? { generation: geom.resolved.metadata }
              : {}),
        },
        geom.shot.inFrame + aPrev,
        bodyDuration,
        fps,
          descriptorFor(assembly, geom.resolved.renderKind !== "composed"
            ? geom.resolved.digest
            : refuse(documentPath, `composition ${geom.shot.shotId} has no media digest`), documentPath),
      ));
      }
      cursor = bodyStart + bodyDuration;
      if (outgoing) {
        const transition: OtioTransition = {
          OTIO_SCHEMA: "Transition.1",
          // A dissolve is the SMPTE dissolve. An effect has no portable meaning (12 section 6): it is a custom transition that names the
          // effect, so an importing tool sees a transition over the same frames and Backlot reads the effect back.
          name: outgoing.kind,
          metadata: outgoing.kind === "dissolve" ? {} : { backlot: { effect: outgoing.kind } },
          transition_type: outgoing.kind === "dissolve" ? "SMPTE_Dissolve" : "Custom_Transition",
          in_offset: { OTIO_SCHEMA: "RationalTime.1", rate: fps, value: outgoing.inOffset },
          out_offset: { OTIO_SCHEMA: "RationalTime.1", rate: fps, value: outgoing.outOffset },
        };
        children.push(transition);
      }
    }
    return { children, end: cursor, name: `V${index + 1}` };
  });

  const maxEnd = tracks.reduce((max, item) => Math.max(max, item.end), 0);
  if (tracks.length === 0) {
    if (cutEnd > 0) tracks.push({ children: [gap(cutEnd, fps)], end: cutEnd, name: "V1" });
  } else if (cutEnd > maxEnd) {
    const shortfall = cutEnd - tracks[0]!.end;
    if (shortfall > 0) tracks[0]!.children.push(gap(shortfall, fps));
  }
  return tracks.map((item) => track(item.name, "Video", item.children));
}

function placementTrack(
  name: string,
  clip: OtioClip,
  stackStart: number,
  fps: number,
  documentPath: string,
): OtioTrack {
  if (!isFrame(stackStart) || stackStart < 0) refuse(documentPath, `negative stack placement for ${name}`);
  const children: OtioTrackChild[] = [];
  if (stackStart > 0) children.push(gap(stackStart, fps));
  children.push(clip);
  return track(name, "Audio", children);
}

function encodeAudio(
  assembly: ResolvedAssembly,
  origin: number,
  fps: number,
  documentPath: string,
): OtioTrack[] {
  const tracks: OtioTrack[] = [];
  for (const cue of assembly.narration) {
    tracks.push(placementTrack(
      cue.cueId,
      clipShell(cue.cueId, {
        schemaVersion: 1,
        role: "narration",
        cueId: cue.cueId,
        ...(cue.speakerId ? { speakerId: cue.speakerId } : {}),
        ...(cue.text !== undefined ? { text: cue.text } : {}),
        ...(cue.volume !== undefined ? { volume: cue.volume } : {}),
        ...(cue.duckTo !== undefined ? { duckTo: cue.duckTo } : {}),
      }, cue.sourceStartFrame, cue.durationFrames, fps, descriptorFor(assembly, cue.digest, documentPath)),
      cue.startFrame + origin,
      fps,
      documentPath,
    ));
  }
  for (let index = 0; index < assembly.timeline.shots.length; index++) {
    const shot = assembly.timeline.shots[index]!;
    const resolved = assembly.shots[index]!;
    if (shot.renderKind === "composed" || !shot.nativeSpeech) continue;
    if (resolved.renderKind === "composed") refuse(documentPath, `invalid media source for ${shot.shotId}`);
    const speech = shot.nativeSpeech;
    const duration = speech.toFrame - speech.fromFrame;
    if (
      duration <= 0
      || !speech.speakerId
      || speech.fromFrame < shot.inFrame
      || speech.toFrame > shot.inFrame + shot.durationInFrames
    ) {
      refuse(documentPath, `invalid native speech window for ${shot.shotId}`);
    }
    tracks.push(placementTrack(
      shot.shotId,
      clipShell(`native_${shot.shotId}`, {
        schemaVersion: 1,
        role: "native_speech",
        shotId: shot.shotId,
        speakerId: speech.speakerId,
        ...(speech.text !== undefined ? { text: speech.text } : {}),
        volume: speech.volume,
      }, speech.fromFrame, duration, fps, descriptorFor(assembly, resolved.digest, documentPath)),
      shot.timelineStartFrame + speech.fromFrame - shot.inFrame + origin,
      fps,
      documentPath,
    ));
  }
  if (assembly.music) {
    tracks.push(placementTrack(
      "music",
      clipShell("music", {
        schemaVersion: 1,
        role: "music",
        ...(assembly.music.volume !== undefined ? { volume: assembly.music.volume } : {}),
        ...(assembly.music.duckedVolume !== undefined ? { duckedVolume: assembly.music.duckedVolume } : {}),
      }, assembly.music.sourceStartFrame, assembly.music.durationInFrames, fps, descriptorFor(assembly, assembly.music.digest, documentPath)),
      assembly.music.startFrame + origin,
      fps,
      documentPath,
    ));
  }
  for (const bed of assembly.ambientBeds ?? []) {
    tracks.push(placementTrack(
      bed.id,
      clipShell(bed.id, {
        schemaVersion: 1,
        role: "bed",
        id: bed.id,
        ...(bed.volume !== undefined ? { volume: bed.volume } : {}),
        ...(bed.fadeInFrames !== undefined ? { fadeInFrames: bed.fadeInFrames } : {}),
        ...(bed.fadeOutFrames !== undefined ? { fadeOutFrames: bed.fadeOutFrames } : {}),
      }, bed.sourceStartFrame, bed.durationInFrames, fps, descriptorFor(assembly, bed.digest, documentPath)),
      bed.startFrame + origin,
      fps,
      documentPath,
    ));
  }
  for (const effect of assembly.soundEffects ?? []) {
    tracks.push(placementTrack(
      effect.id,
      clipShell(effect.id, {
        schemaVersion: 1,
        role: "effect",
        id: effect.id,
        ...(effect.volume !== undefined ? { volume: effect.volume } : {}),
      }, effect.sourceStartFrame, effect.durationInFrames, fps, descriptorFor(assembly, effect.digest, documentPath)),
      effect.triggerFrame + origin,
      fps,
      documentPath,
    ));
  }
  return tracks;
}

function encodeMarkers(assembly: ResolvedAssembly, origin: number, fps: number): OtioMarker[] {
  const markers: OtioMarker[] = [];
  for (const shot of assembly.timeline.shots) {
    markers.push({
      OTIO_SCHEMA: "Marker.2",
      name: shot.shotId,
      color: "BLUE",
      marked_range: createTimeRange(shot.timelineStartFrame + origin, 1, fps),
      comment: `Shot ${shot.shotId}`,
      metadata: {},
    });
  }
  for (const cue of assembly.narration) {
    markers.push({
      OTIO_SCHEMA: "Marker.2",
      name: cue.cueId,
      color: "GREEN",
      marked_range: createTimeRange(cue.startFrame + origin, cue.durationFrames, fps),
      comment: cue.text ?? `Narration ${cue.cueId}`,
      metadata: {},
    });
  }
  return markers;
}

function shiftCaptions(
  captions: readonly RemotionCaptionSpec[] | null | undefined,
  delta: number,
): readonly RemotionCaptionSpec[] | null | undefined {
  if (!captions) return captions;
  return captions.map((caption) => ({
    ...caption,
    startFrame: caption.startFrame + delta,
    endFrame: caption.endFrame + delta,
  }));
}

function shiftGraphics(
  graphics: readonly RemotionGraphicSpec[] | null | undefined,
  delta: number,
): readonly RemotionGraphicSpec[] | null | undefined {
  if (!graphics) return graphics;
  return graphics.map((graphic) => ({ ...graphic, startFrame: graphic.startFrame + delta }));
}

function encodeRootMetadata(assembly: ResolvedAssembly, origin: number): BacklotMetadata {
  return {
    schemaVersion: 1,
    productionId: assembly.productionId,
    width: assembly.width,
    height: assembly.height,
    fps: assembly.fps,
    seed: assembly.seed,
    ...(assembly.resolveFrames !== undefined ? { resolveFrames: assembly.resolveFrames } : {}),
    ...(assembly.musicResolveFrames !== undefined ? { musicResolveFrames: assembly.musicResolveFrames } : {}),
    ...(assembly.persistComposite !== undefined ? { persistComposite: assembly.persistComposite } : {}),
    ...(assembly.filmLook !== undefined ? { filmLook: assembly.filmLook } : {}),
    ...(assembly.loudness !== undefined ? { loudness: assembly.loudness } : {}),
    ...(assembly.linearDeliveryLoudness !== undefined
      ? { linearDeliveryLoudness: assembly.linearDeliveryLoudness }
      : {}),
    ...(assembly.captions !== undefined ? { captions: shiftCaptions(assembly.captions, origin) } : {}),
    ...(assembly.captionsDigest !== undefined ? { captionsDigest: assembly.captionsDigest } : {}),
    ...(assembly.graphics !== undefined ? { graphics: shiftGraphics(assembly.graphics, origin) } : {}),
    ...(assembly.provenance !== undefined ? { provenance: assembly.provenance } : {}),
  };
}

// ============================================================================
// Decoder
// ============================================================================

type DecodedShot =
  | {
    readonly renderKind: "media";
  readonly shotId: ShotId;
  readonly digest: ArtifactDigest;
  readonly timelineStartFrame: number;
  readonly durationInFrames: number;
  readonly inFrame: number;
  readonly outFrame: number;
  readonly incomingDissolveFrames: number;
  readonly outgoingDissolveFrames: number;
    readonly nativeSpeech?: NativeSpeech & { readonly fromFrame: number; readonly toFrame: number; readonly volume: number };
  readonly metadata?: Record<string, unknown> | undefined;
  readonly mediaType: string;
  readonly relativePath: string;
}
  | {
    readonly renderKind: "composed";
    readonly shotId: ShotId;
    readonly compositionId: string;
    readonly props: unknown;
    readonly timelineStartFrame: number;
    readonly durationInFrames: number;
    readonly incomingDissolveFrames: number;
    readonly outgoingDissolveFrames: number;
    readonly digest?: ArtifactDigest | undefined;
  };

interface NativeClip {
  readonly shotId: string;
  readonly timelineStartFrame: number;
  readonly sourceStart: number;
  readonly duration: number;
  readonly digest: ArtifactDigest;
  readonly speakerId?: string | undefined;
  readonly text?: string | undefined;
  readonly volume?: number | undefined;
}

interface AudioClip {
  readonly role: BacklotClipRole;
  readonly metadata: BacklotClipMetadata;
  readonly timelineStartFrame: number;
  readonly sourceStart: number;
  readonly duration: number;
  readonly digest: ArtifactDigest;
  readonly mediaType: string;
  readonly relativePath: string;
}

export function otioToAssembly(timeline: OtioTimeline): ResolvedAssembly {
  const root = timeline as unknown;
  if (!isRecord(root) || root.OTIO_SCHEMA !== "Timeline.1") {
    refuse("content.otio", "expected Timeline.1");
  }
  const documentPath = documentPathOf(root);
  if (Array.isArray(root.markers) && root.markers.length > 0) {
    refuse(documentPath, "timeline markers are unsupported");
  }
  const meta = readRootMetadata(root.metadata, documentPath);
  const fps = meta.fps;
  if (root.global_start_time != null) {
    const globalStart = toFrames(root.global_start_time, fps, documentPath, "global_start_time");
    if (globalStart !== 0) refuse(documentPath, "non-zero global_start_time");
  }
  const stack = root.tracks;
  if (!isRecord(stack) || stack.OTIO_SCHEMA !== "Stack.1") refuse(documentPath, "root tracks are not a Stack.1");
  assertEnabled(stack, documentPath, "stack");
  assertNoEffects(stack, documentPath, "stack");
  const children = stack.children;
  if (!Array.isArray(children)) refuse(documentPath, "stack children are missing");

  const videoTracks: Record<string, unknown>[] = [];
  const audioTracks: Record<string, unknown>[] = [];
  for (const child of children) {
    if (!isRecord(child)) refuse(documentPath, "stack child is not an object");
    if (child.OTIO_SCHEMA === "Stack.1") refuse(documentPath, "nested composition");
    if (child.OTIO_SCHEMA !== "Track.1") refuse(documentPath, "unsupported stack child");
    assertEnabled(child, documentPath, "track");
    assertNoEffects(child, documentPath, "track");
    assertNoTrackTrim(child, documentPath);
    if (child.kind === "Video") videoTracks.push(child);
    else if (child.kind === "Audio") audioTracks.push(child);
    else refuse(documentPath, `unsupported track kind ${String(child.kind)}`);
  }

  const shots: DecodedShot[] = [];
  const transitions: TimelineTransitionPlacement[] = [];
  const references = new Map<string, MediaReferenceDescriptor>();
  for (const video of videoTracks) decodeVideoTrack(video, fps, documentPath, shots, transitions, references);
  const audio = audioTracks.flatMap((item) => decodeAudioTrack(item, fps, documentPath, references));
  const native = applyNativeSpeech(shots, audio, documentPath);
  requireUnique(audio.filter((item) => item.role === "narration").map((item) => item.metadata.cueId ?? ""), documentPath);
  requireUnique(audio.filter((item) => item.role === "bed").map((item) => item.metadata.id ?? ""), documentPath);
  requireUnique(audio.filter((item) => item.role === "effect").map((item) => item.metadata.id ?? ""), documentPath);

  let trimStart = 0;
  let totalFrames: number;
  if (stack.source_range != null) {
    const range = readRange(stack.source_range, fps, documentPath, "root source_range");
    trimStart = range.start;
    totalFrames = range.duration;
  } else {
    totalFrames = Math.max(0, ...[...videoTracks, ...audioTracks].map((item) => trackDuration(item, fps, documentPath)));
  }

  const placedShots = native.map((shot) => shiftShot(shot, trimStart));
  const narration = audio.filter((item) => item.role === "narration").map((item) => shiftNarration(item, trimStart, documentPath));
  const music = shiftMusic(audio.filter((item) => item.role === "music"), trimStart, documentPath);
  const bedClips = audio.filter((item) => item.role === "bed");
  const effectClips = audio.filter((item) => item.role === "effect");
  const beds = bedClips.map((item) => shiftBed(item, trimStart, documentPath));
  const effects = effectClips.map((item) => shiftEffect(item, trimStart, documentPath));
  const captions = shiftCaptions(meta.captions, -trimStart);
  const graphics = shiftGraphics(meta.graphics, -trimStart);
  const media = mediaFromReferences(references, meta.captionsDigest, documentPath);

  const timelineShots: TimelineShotPlacement[] = placedShots.map((shot) => {
    if (shot.renderKind === "composed") {
      return {
        renderKind: "composed",
        shotId: shot.shotId,
        compositionId: shot.compositionId,
        props: shot.props,
        timelineStartFrame: shot.timelineStartFrame,
        timelineEndFrame: shot.timelineStartFrame + shot.durationInFrames,
        durationInFrames: shot.durationInFrames,
        inFrame: 0,
        outFrame: shot.durationInFrames,
        incomingDissolveFrames: shot.incomingDissolveFrames,
        outgoingDissolveFrames: shot.outgoingDissolveFrames,
        ...(shot.digest ? { digest: shot.digest } : {}),
      };
    }
    return {
    shotId: shot.shotId,
    digest: shot.digest,
    timelineStartFrame: shot.timelineStartFrame,
    timelineEndFrame: shot.timelineStartFrame + shot.durationInFrames,
    durationInFrames: shot.durationInFrames,
    inFrame: shot.inFrame,
    outFrame: shot.outFrame,
    incomingDissolveFrames: shot.incomingDissolveFrames,
    outgoingDissolveFrames: shot.outgoingDissolveFrames,
    ...(shot.nativeSpeech ? { nativeSpeech: shot.nativeSpeech } : {}),
    };
  });
  const timelineObj: Timeline = {
    fps,
    totalFrames,
    shots: timelineShots,
    transitions: transitions.map((item) => ({ ...item, startFrame: item.startFrame - trimStart })),
    narration: narration.map((cue) => ({
      cueId: cue.cueId,
      digest: cue.digest,
      startFrame: cue.startFrame,
      durationInFrames: cue.durationFrames,
      endFrame: cue.endFrame,
      sourceStartFrame: cue.sourceStartFrame,
      ...(cue.volume !== undefined ? { volume: cue.volume } : {}),
      ...(cue.duckTo !== undefined ? { duckTo: cue.duckTo } : {}),
    })),
    ...(beds.length > 0 ? {
      ambientBeds: beds.map((bed, index) => ({
        id: bed.id,
        audioSrc: bedClips[index]!.relativePath,
        startFrame: bed.startFrame,
        durationInFrames: bed.durationInFrames,
        sourceStartFrame: bed.sourceStartFrame,
        ...(bed.volume !== undefined ? { volume: bed.volume } : {}),
        ...(bed.fadeInFrames !== undefined ? { fadeInFrames: bed.fadeInFrames } : {}),
        ...(bed.fadeOutFrames !== undefined ? { fadeOutFrames: bed.fadeOutFrames } : {}),
      })),
    } : {}),
    ...(effects.length > 0 ? {
      soundEffects: effects.map((effect, index) => ({
        id: effect.id,
        audioSrc: effectClips[index]!.relativePath,
        triggerFrame: effect.triggerFrame,
        durationInFrames: effect.durationInFrames,
        sourceStartFrame: effect.sourceStartFrame,
        ...(effect.volume !== undefined ? { volume: effect.volume } : {}),
      })),
    } : {}),
  };

  return {
    productionId: meta.productionId,
    width: meta.width,
    height: meta.height,
    fps,
    totalFrames,
    timeline: timelineObj,
    media,
    shots: placedShots,
    narration,
    music,
    ...(beds.length > 0 ? { ambientBeds: beds } : {}),
    ...(effects.length > 0 ? { soundEffects: effects } : {}),
    ...(captions !== undefined ? { captions } : {}),
    ...(meta.captionsDigest !== undefined ? { captionsDigest: meta.captionsDigest } : {}),
    ...(graphics !== undefined ? { graphics } : {}),
    seed: meta.seed,
    ...(meta.resolveFrames !== undefined ? { resolveFrames: meta.resolveFrames } : {}),
    ...(meta.musicResolveFrames !== undefined ? { musicResolveFrames: meta.musicResolveFrames } : {}),
    ...(meta.filmLook !== undefined ? { filmLook: meta.filmLook } : {}),
    ...(meta.loudness !== undefined ? { loudness: meta.loudness } : {}),
    ...(meta.linearDeliveryLoudness !== undefined ? { linearDeliveryLoudness: meta.linearDeliveryLoudness } : {}),
    ...(meta.persistComposite !== undefined ? { persistComposite: meta.persistComposite } : {}),
    ...(meta.provenance !== undefined ? { provenance: meta.provenance } : {}),
  };
}


function readRootMetadata(metadata: unknown, documentPath: string): BacklotMetadata {
  if (!isRecord(metadata) || !isRecord(metadata.backlot)) refuse(documentPath, "missing backlot metadata");
  const raw = metadata.backlot;
  if (raw.schemaVersion !== 1) refuse(documentPath, "unsupported backlot schemaVersion");
  if (typeof raw.productionId !== "string" || raw.productionId.length === 0) {
    refuse(documentPath, "missing productionId");
  }
  if (typeof raw.seed !== "string") refuse(documentPath, "missing seed");
  if (typeof raw.fps !== "number" || !Number.isFinite(raw.fps) || raw.fps <= 0) refuse(documentPath, "invalid fps");
  if (typeof raw.width !== "number" || typeof raw.height !== "number") refuse(documentPath, "missing frame size");
  if (raw.loudness !== undefined && raw.linearDeliveryLoudness !== undefined) {
    refuse(documentPath, "loudness modes are mutually exclusive");
  }
  const loudness = raw.loudness === undefined ? undefined : readLoudness(raw.loudness, documentPath);
  const linear = raw.linearDeliveryLoudness === undefined
    ? undefined
    : readLinearLoudness(raw.linearDeliveryLoudness, documentPath);
  const captions = raw.captions === undefined ? undefined : readCaptions(raw.captions, documentPath);
  const graphics = raw.graphics === undefined ? undefined : readGraphics(raw.graphics, documentPath);
  if (raw.provenance !== undefined && !isRecord(raw.provenance)) refuse(documentPath, "provenance must be an object");
  if (raw.captionsDigest !== undefined && raw.captionsDigest !== null && typeof raw.captionsDigest !== "string") {
    refuse(documentPath, "invalid captions digest");
  }
  return {
    schemaVersion: 1,
    productionId: raw.productionId,
    width: raw.width,
    height: raw.height,
    fps: raw.fps,
    seed: raw.seed,
    ...optionalNumber(raw, "resolveFrames", documentPath),
    ...optionalNumber(raw, "musicResolveFrames", documentPath),
    ...(typeof raw.persistComposite === "boolean" ? { persistComposite: raw.persistComposite } : {}),
    ...(raw.filmLook !== undefined ? { filmLook: raw.filmLook as BacklotMetadata["filmLook"] } : {}),
    ...(loudness ? { loudness } : {}),
    ...(linear ? { linearDeliveryLoudness: linear } : {}),
    ...(captions !== undefined ? { captions } : {}),
    ...(raw.captionsDigest !== undefined ? { captionsDigest: raw.captionsDigest as ArtifactDigest | null } : {}),
    ...(graphics !== undefined ? { graphics } : {}),
    ...(isRecord(raw.provenance) ? { provenance: raw.provenance } : {}),
  };
}

function readLoudness(value: unknown, documentPath: string): LoudnessExpectation {
  if (!isRecord(value)) refuse(documentPath, "invalid loudness");
  for (const key of ["targetLufs", "toleranceLu", "maxLoudnessRangeLu", "maxTruePeakDbfs"] as const) {
    if (typeof value[key] !== "number" || !Number.isFinite(value[key])) refuse(documentPath, "invalid loudness");
  }
  return {
    targetLufs: value.targetLufs as number,
    toleranceLu: value.toleranceLu as number,
    maxLoudnessRangeLu: value.maxLoudnessRangeLu as number,
    maxTruePeakDbfs: value.maxTruePeakDbfs as number,
  };
}

function readLinearLoudness(value: unknown, documentPath: string): LinearDeliveryLoudness {
  if (!isRecord(value)) refuse(documentPath, "invalid linearDeliveryLoudness");
  for (const key of ["targetLufs", "toleranceLu", "maxTruePeakDbfs"] as const) {
    if (typeof value[key] !== "number" || !Number.isFinite(value[key])) {
      refuse(documentPath, "invalid linearDeliveryLoudness");
    }
  }
  return {
    targetLufs: value.targetLufs as number,
    toleranceLu: value.toleranceLu as number,
    maxTruePeakDbfs: value.maxTruePeakDbfs as number,
  };
}

function readCaptions(value: unknown, documentPath: string): readonly RemotionCaptionSpec[] | null {
  if (value === null) return null;
  if (!Array.isArray(value)) refuse(documentPath, "invalid captions");
  return value.map((item) => {
    if (!isRecord(item) || typeof item.text !== "string" || typeof item.startFrame !== "number" || typeof item.endFrame !== "number") {
      refuse(documentPath, "invalid captions");
    }
    return { startFrame: item.startFrame, endFrame: item.endFrame, text: item.text };
  });
}

function readGraphics(value: unknown, documentPath: string): readonly RemotionGraphicSpec[] | null {
  if (value === null) return null;
  if (!Array.isArray(value)) refuse(documentPath, "invalid graphics");
  return value.map((item) => {
    if (!isRecord(item) || typeof item.startFrame !== "number" || typeof item.kind !== "string") {
      refuse(documentPath, "invalid graphics");
    }
    return item as unknown as RemotionGraphicSpec;
  });
}

function childRecords(track: Record<string, unknown>, documentPath: string): Record<string, unknown>[] {
  const children = track.children;
  if (!Array.isArray(children)) refuse(documentPath, "track children are missing");
  return children.map((child) => {
    if (!isRecord(child)) refuse(documentPath, "track child is not an object");
    return child;
  });
}

function decodeVideoTrack(
  trackRecord: Record<string, unknown>,
  fps: number,
  documentPath: string,
  shots: DecodedShot[],
  transitions: TimelineTransitionPlacement[],
  references: Map<string, MediaReferenceDescriptor>,
): void {
  const children = childRecords(trackRecord, documentPath);
  let cursor = 0;
  for (let i = 0; i < children.length; i++) {
    const child = children[i]!;
    assertEnabled(child, documentPath, "video item");
    assertNoEffects(child, documentPath, "video item");
    if (child.OTIO_SCHEMA === "Gap.1") {
      if (child.source_range == null) refuse(documentPath, "null gap source range");
      cursor += readRange(child.source_range, fps, documentPath, "gap").duration;
      continue;
    }
    if (child.OTIO_SCHEMA === "Transition.1") {
      validateTransition(children, i, fps, documentPath);
      continue;
    }
    if (child.OTIO_SCHEMA !== "Clip.2") refuse(documentPath, "unsupported video child");
    const metadata = readClipMetadata(child.metadata, documentPath);
    if ((metadata.role !== "shot" && metadata.role !== "composition") || !metadata.shotId) {
      refuse(documentPath, "missing shot identity");
    }
    if (shots.some((shot) => shot.shotId === metadata.shotId)) refuse(documentPath, `duplicate identity ${metadata.shotId}`);
    const prev = i > 0 ? children[i - 1] : undefined;
    const next = i + 1 < children.length ? children[i + 1] : undefined;
    const incoming = prev?.OTIO_SCHEMA === "Transition.1" ? transitionOffsets(prev, fps, documentPath) : undefined;
    const outgoing = next?.OTIO_SCHEMA === "Transition.1" ? transitionOffsets(next, fps, documentPath) : undefined;
    if (child.source_range == null) refuse(documentPath, "null clip source range");
    const body = readRange(child.source_range, fps, documentPath, "clip");
    const aPrev = incoming?.inOffset ?? 0;
    const bNext = outgoing?.outOffset ?? 0;
    const visibleStart = cursor - aPrev;
    const visibleDuration = body.duration + aPrev + bNext;
    const visibleSource = body.start - aPrev;
    if (visibleDuration <= 0) refuse(documentPath, "invalid source handles");
    if (metadata.role === "composition") {
      if (!metadata.compositionId || metadata.compositionProps === undefined) {
        refuse(documentPath, `missing composition declaration for ${metadata.shotId}`);
      }
      shots.push({
        renderKind: "composed",
        shotId: metadata.shotId as ShotId,
        compositionId: metadata.compositionId,
        props: metadata.compositionProps,
        timelineStartFrame: visibleStart,
        durationInFrames: visibleDuration,
        incomingDissolveFrames: incoming ? incoming.inOffset + incoming.outOffset : metadata.incomingDissolveFrames ?? 0,
        outgoingDissolveFrames: outgoing ? outgoing.inOffset + outgoing.outOffset : metadata.outgoingDissolveFrames ?? 0,
      });
    } else {
      if (visibleSource < 0) refuse(documentPath, "invalid source handles");
    const tail = metadata.tailHandleFrames ?? 0;
    const active = activeTarget(child, documentPath);
    retainClipReferences(child, references, metadata, documentPath);
    const digest = digestFromTargetUrl(active.targetUrl);
    shots.push({
        renderKind: "media",
      shotId: metadata.shotId as ShotId,
      digest,
      timelineStartFrame: visibleStart,
      durationInFrames: visibleDuration,
      inFrame: visibleSource,
      outFrame: visibleSource + visibleDuration + tail,
      incomingDissolveFrames: incoming ? incoming.inOffset + incoming.outOffset : metadata.incomingDissolveFrames ?? 0,
      outgoingDissolveFrames: outgoing ? outgoing.inOffset + outgoing.outOffset : metadata.outgoingDissolveFrames ?? 0,
      ...(metadata.generation ? { metadata: metadata.generation } : {}),
      mediaType: active.mediaType,
      relativePath: active.targetUrl,
    });
    }
    if (outgoing) {
      const nextClip = children[i + 2];
      const toShotId = nextClip && isRecord(nextClip) ? readClipMetadata(nextClip.metadata, documentPath).shotId : undefined;
      if (!toShotId) refuse(documentPath, "invalid transition adjacency");
      transitions.push({
        fromShotId: metadata.shotId as ShotId,
        toShotId: toShotId as ShotId,
        kind: transitionKindOf(next as Record<string, unknown>) ?? "dissolve",
        frames: outgoing.inOffset + outgoing.outOffset,
        startFrame: visibleStart + visibleDuration - (outgoing.inOffset + outgoing.outOffset),
        inOffsetFrames: outgoing.inOffset,
        outOffsetFrames: outgoing.outOffset,
      });
    }
    cursor += body.duration;
  }
}

const EFFECT_KINDS: readonly TransitionKind[] = ["fade_black", "fade_white", "slide_left", "slide_right", "zoom_in"];

/** The kind of an OTIO transition Backlot wrote: the SMPTE dissolve, or a custom transition that names one of the effects it draws. Null for any other. */
function transitionKindOf(transition: Record<string, unknown>): TransitionKind | null {
  if (transition.transition_type === "SMPTE_Dissolve") return "dissolve";
  if (transition.transition_type !== "Custom_Transition" || !isRecord(transition.metadata) || !isRecord(transition.metadata["backlot"])) return null;
  const effect = (transition.metadata["backlot"] as Record<string, unknown>)["effect"];
  return EFFECT_KINDS.find((kind) => kind === effect) ?? null;
}

function validateTransition(
  children: readonly Record<string, unknown>[],
  index: number,
  fps: number,
  documentPath: string,
): void {
  const transition = children[index]!;
  if (transitionKindOf(transition) === null) refuse(documentPath, "unsupported transition");
  const prev = children[index - 1];
  const next = children[index + 1];
  if (!prev || !next || prev.OTIO_SCHEMA !== "Clip.2" || next.OTIO_SCHEMA !== "Clip.2") {
    refuse(documentPath, "invalid transition adjacency");
  }
  const offsets = transitionOffsets(transition, fps, documentPath);
  if (prev.source_range == null || next.source_range == null) refuse(documentPath, "null clip source range");
  const prevBody = readRange(prev.source_range, fps, documentPath, "clip");
  const nextBody = readRange(next.source_range, fps, documentPath, "clip");
  if (offsets.inOffset > prevBody.duration || offsets.outOffset > nextBody.duration) {
    refuse(documentPath, "invalid transition range");
  }
}

function transitionOffsets(
  transition: Record<string, unknown>,
  fps: number,
  documentPath: string,
): { inOffset: number; outOffset: number } {
  const inOffset = toFrames(transition.in_offset, fps, documentPath, "transition in_offset");
  const outOffset = toFrames(transition.out_offset, fps, documentPath, "transition out_offset");
  if (inOffset < 0 || outOffset < 0 || inOffset + outOffset <= 0) refuse(documentPath, "invalid transition range");
  return { inOffset, outOffset };
}

function activeTarget(
  clip: Record<string, unknown>,
  documentPath: string,
): { targetUrl: string; mediaType: string; digest: ArtifactDigest } {
  const key = clip.active_media_reference_key;
  const refs = clip.media_references;
  if (typeof key !== "string" || key.length === 0 || !isRecord(refs) || !isRecord(refs[key])) {
    refuse(documentPath, "missing active media reference");
  }
  const ref = refs[key] as Record<string, unknown>;
  if (ref.OTIO_SCHEMA !== "ExternalReference.1" || typeof ref.target_url !== "string") {
    refuse(documentPath, "unsupported reference schema");
  }
  const target = parseCanonicalTarget(ref.target_url, documentPath);
  return {
    targetUrl: ref.target_url,
    mediaType: mimeForTarget(target, declaredMime(ref, documentPath), documentPath),
    digest: target.digest,
  };
}

function decodeAudioTrack(
  trackRecord: Record<string, unknown>,
  fps: number,
  documentPath: string,
  references: Map<string, MediaReferenceDescriptor>,
): AudioClip[] {
  const children = childRecords(trackRecord, documentPath);
  const clips: AudioClip[] = [];
  let cursor = 0;
  for (const child of children) {
    assertEnabled(child, documentPath, "audio item");
    assertNoEffects(child, documentPath, "audio item");
    if (child.OTIO_SCHEMA === "Transition.1") refuse(documentPath, "audio transitions are unsupported");
    if (child.OTIO_SCHEMA === "Gap.1") {
      if (child.source_range == null) refuse(documentPath, "null gap source range");
      cursor += readRange(child.source_range, fps, documentPath, "gap").duration;
      continue;
    }
    if (child.OTIO_SCHEMA !== "Clip.2") refuse(documentPath, "unsupported audio child");
    if (child.source_range == null) refuse(documentPath, "null clip source range");
    const metadata = readClipMetadata(child.metadata, documentPath);
    if (metadata.role === "shot") refuse(documentPath, "unknown clip role shot on an audio track");
    const body = readRange(child.source_range, fps, documentPath, "clip");
    const active = activeTarget(child, documentPath);
    retainClipReferences(child, references, metadata, documentPath);
    clips.push({
      role: metadata.role,
      metadata,
      timelineStartFrame: cursor,
      sourceStart: body.start,
      duration: body.duration,
      digest: active.digest,
      mediaType: active.mediaType,
      relativePath: active.targetUrl,
    });
    cursor += body.duration;
  }
  return clips;
}

function applyNativeSpeech(
  shots: readonly DecodedShot[],
  audio: readonly AudioClip[],
  documentPath: string,
): Array<DecodedShot | (Extract<DecodedShot, { renderKind: "media" }> & {
  nativeSpeech: NativeSpeech & { readonly fromFrame: number; readonly toFrame: number; readonly volume: number };
})> {
  const native = audio.filter((item) => item.role === "native_speech");
  const seen = new Set<string>();
  const byShot = new Map<string, NativeClip>();
  for (const clip of native) {
    if (!clip.metadata.shotId) refuse(documentPath, "missing native speech identity");
    if (seen.has(clip.metadata.shotId)) refuse(documentPath, "multiple native windows for one shot");
    seen.add(clip.metadata.shotId);
    const shot = shots.find((item) => item.shotId === clip.metadata.shotId);
    if (!shot || shot.renderKind === "composed") refuse(documentPath, "native speech requires a media shot");
    if (clip.digest !== shot.digest) refuse(documentPath, "native speech media does not match its shot");
    const fromFrame = clip.sourceStart;
    const toFrame = clip.sourceStart + clip.duration;
    if (fromFrame < shot.inFrame || toFrame > shot.inFrame + shot.durationInFrames) {
      refuse(documentPath, "invalid source handles");
    }
    const expected = shot.timelineStartFrame + fromFrame - shot.inFrame;
    if (clip.timelineStartFrame !== expected) refuse(documentPath, "detached native speech");
    let window: { fromFrame: number; toFrame: number; volume: number };
    try {
      window = resolveNativeSpeechWindow(shot.shotId, {
        speakerId: clip.metadata.speakerId ?? "",
        ...(clip.metadata.text !== undefined ? { text: clip.metadata.text } : {}),
        fromFrame,
        toFrame,
        ...(clip.metadata.volume !== undefined ? { volume: clip.metadata.volume } : {}),
      }, shot.inFrame, shot.inFrame + shot.durationInFrames);
    } catch (error) {
      refuse(documentPath, error instanceof Error ? error.message : "invalid native speech");
    }
    if (!clip.metadata.speakerId) refuse(documentPath, "missing native speech identity");
    byShot.set(shot.shotId, {
      shotId: shot.shotId,
      timelineStartFrame: clip.timelineStartFrame,
      sourceStart: fromFrame,
      duration: clip.duration,
      digest: clip.digest,
      speakerId: clip.metadata.speakerId,
      text: clip.metadata.text,
      volume: window.volume,
    });
  }
  return shots.map((shot) => {
    const speech = byShot.get(shot.shotId);
    if (!speech || shot.renderKind === "composed") return shot;
    return {
      ...shot,
      nativeSpeech: {
        speakerId: speech.speakerId!,
        ...(speech.text !== undefined ? { text: speech.text } : {}),
        fromFrame: speech.sourceStart,
        toFrame: speech.sourceStart + speech.duration,
        volume: speech.volume!,
      },
    };
  });
}

function shiftShot<T extends DecodedShot>(shot: T, trimStart: number): T {
  return { ...shot, timelineStartFrame: shot.timelineStartFrame - trimStart };
}

function shiftNarration(clip: AudioClip, trimStart: number, documentPath: string): ResolvedAssemblyNarration {
  if (!clip.metadata.cueId) refuse(documentPath, "missing narration identity");
  const startFrame = clip.timelineStartFrame - trimStart;
  return {
    cueId: clip.metadata.cueId,
    digest: clip.digest,
    startFrame,
    durationFrames: clip.duration,
    endFrame: startFrame + clip.duration,
    sourceStartFrame: clip.sourceStart,
    ...(clip.metadata.speakerId ? { speakerId: clip.metadata.speakerId } : {}),
    ...(clip.metadata.text !== undefined ? { text: clip.metadata.text } : {}),
    ...(clip.metadata.volume !== undefined ? { volume: clip.metadata.volume } : {}),
    ...(clip.metadata.duckTo !== undefined ? { duckTo: clip.metadata.duckTo } : {}),
  };
}

function shiftMusic(clips: readonly AudioClip[], trimStart: number, documentPath: string): ResolvedAssemblyMusic | null {
  if (clips.length > 1) refuse(documentPath, "multiple music clips");
  const clip = clips[0];
  if (!clip) return null;
  return {
    digest: clip.digest,
    startFrame: clip.timelineStartFrame - trimStart,
    durationInFrames: clip.duration,
    sourceStartFrame: clip.sourceStart,
    ...(clip.metadata.volume !== undefined ? { volume: clip.metadata.volume } : {}),
    ...(clip.metadata.duckedVolume !== undefined ? { duckedVolume: clip.metadata.duckedVolume } : {}),
  };
}

function shiftBed(clip: AudioClip, trimStart: number, documentPath: string): ResolvedAssemblyBed {
  if (!clip.metadata.id) refuse(documentPath, "missing bed identity");
  return {
    id: clip.metadata.id,
    digest: clip.digest,
    startFrame: clip.timelineStartFrame - trimStart,
    durationInFrames: clip.duration,
    sourceStartFrame: clip.sourceStart,
    ...(clip.metadata.volume !== undefined ? { volume: clip.metadata.volume } : {}),
    ...(clip.metadata.fadeInFrames !== undefined ? { fadeInFrames: clip.metadata.fadeInFrames } : {}),
    ...(clip.metadata.fadeOutFrames !== undefined ? { fadeOutFrames: clip.metadata.fadeOutFrames } : {}),
  };
}

function shiftEffect(clip: AudioClip, trimStart: number, documentPath: string): ResolvedAssemblyEffect {
  if (!clip.metadata.id) refuse(documentPath, "missing effect identity");
  return {
    id: clip.metadata.id,
    digest: clip.digest,
    triggerFrame: clip.timelineStartFrame - trimStart,
    durationInFrames: clip.duration,
    sourceStartFrame: clip.sourceStart,
    ...(clip.metadata.volume !== undefined ? { volume: clip.metadata.volume } : {}),
  };
}

function trackDuration(trackRecord: Record<string, unknown>, fps: number, documentPath: string): number {
  let cursor = 0;
  for (const child of childRecords(trackRecord, documentPath)) {
    if (child.OTIO_SCHEMA === "Transition.1") continue;
    if (child.source_range == null) refuse(documentPath, "null clip source range");
    cursor += readRange(child.source_range, fps, documentPath, "item").duration;
  }
  return cursor;
}

function requireUnique(ids: readonly string[], documentPath: string): void {
  const seen = new Set<string>();
  for (const id of ids) {
    if (id.length === 0) refuse(documentPath, "missing clip identity");
    if (seen.has(id)) refuse(documentPath, `duplicate identity ${id}`);
    seen.add(id);
  }
}

function retainClipReferences(
  clip: Record<string, unknown>,
  found: Map<string, MediaReferenceDescriptor>,
  metadata: BacklotClipMetadata,
  documentPath: string,
): void {
  const refs = clip.media_references;
  if (!isRecord(refs)) refuse(documentPath, "clip is missing media references");
  for (const ref of Object.values(refs)) {
    addReference(found, ref, roleKind(metadata.role), metadata, documentPath);
  }
}

function mediaFromReferences(
  found: Map<string, MediaReferenceDescriptor>,
  captionsDigest: ArtifactDigest | null | undefined,
  documentPath: string,
): ResolvedMediaDescriptor[] {
  if (typeof captionsDigest === "string") {
    const hash = digestHash(captionsDigest, documentPath);
    addDigestPath(found, {
      digest: captionsDigest,
      targetUrl: `media/${hash}.json`,
      mediaType: "application/json",
      kind: "caption",
    }, documentPath);
  }
  return [...found.values()].map((item) => ({
    digest: item.digest,
    mediaType: item.mediaType ?? EXTENSION_MIME[parseCanonicalTarget(item.targetUrl, documentPath).extension]!,
    relativePath: item.targetUrl,
    kind: item.kind ?? "shot",
    ...(item.shotId ? { shotId: item.shotId } : {}),
    ...(item.cueId ? { cueId: item.cueId } : {}),
    ...(item.id ? { id: item.id } : {}),
  }));
}

// ============================================================================
// Serialization
// ============================================================================

export function serializeOtio(input: OtioTimeline | ResolvedAssembly): string {
  const otioDoc = "OTIO_SCHEMA" in input ? input : assemblyToOtio(input);
  return JSON.stringify(otioDoc, null, 2);
}

export function deserializeOtio(json: string): OtioTimeline {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    refuse("content.otio", "invalid JSON");
  }
  if (!isRecord(parsed) || parsed.OTIO_SCHEMA !== "Timeline.1") {
    refuse("content.otio", "expected Timeline.1");
  }
  return parsed as unknown as OtioTimeline;
}

export function parseOtioToAssembly(json: string): ResolvedAssembly {
  return otioToAssembly(deserializeOtio(json));
}

