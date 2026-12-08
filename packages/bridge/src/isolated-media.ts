import { createHash } from "node:crypto";
import { once } from "node:events";
import { createReadStream } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { connect, constants, type ClientHttp2Session, type ClientHttp2Stream } from "node:http2";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Transform, Readable as NodeReadable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { GoogleAuth } from "google-auth-library";
import {
 FramedMediaStreamParser,
 readFramedMediaStream,
 writeFramedMediaStream,
 type ConstituentFile,
} from "./media-framing.ts";
import { ACCEPT_TRAILERS_HEADER } from "./http2-trailers.ts";
import { ASSEMBLY_METADATA_LIMIT, DECODER_TIMEOUT_MS, REVIEW_MEDIA_TIMEOUT_MS, TRANSCRIBE_TIMEOUT_MS } from "./sandbox-launch.ts";
import { ReviewMediaError, type ReviewMediaFailureCode, type ReviewMediaOutcome, type ReviewMediaRequest } from "./inspection/review-media.ts";
import { MasterError } from "./inspection/master.ts";
import type { MasterFailureCode, MasterOutcome, MasterRequest } from "./inspection/master-contract.ts";
import { runIsolatedListeningRough } from "./listening-client.ts";
import type { ListeningRoughOutcome, ListeningRoughRequest } from "./inspection/listening-rough-types.ts";
import { readTranscriptionResponse, TRANSCRIBE_MAX_RESPONSE_BYTES, validMeasuredSourceDuration, validTranscribeRequest, TranscribeError, type MeasuredTranscribeRequest, type TranscribeOutcome, type Transcription } from "./inspection/transcribe.ts";
import { MEDIA_PROBE_TIMEOUT_MS, REVIEW_MAX_FRAMES, REVIEW_MAX_WINDOWS, REVIEW_MAX_WINDOW_FRAMES, reviewKeyframeInterval } from "./review-profile.ts";
import { studioReviewPartsDigest } from "../../core/src/studio/review-media.ts";
import { MEASURE_FORMAT, MEASURE_MAX_ENVELOPE_BYTES, measureEnvelopeSchema, measureOutcomeSchema, unaccountedChecks, type MeasureFile, type MeasureOutcome } from "../../pipeline/src/hosted/studio/instruments/media/wire.ts";
import { skipAllowed } from "../../pipeline/src/hosted/studio/instruments/media/measure-skips.ts";
import { loadStudioPack } from "../../pipeline/src/hosted/studio/pack/load.ts";
export type { ReviewImage, ReviewSound, ReviewMediaFailureCode, ReviewMediaOutcome, ReviewMediaRequest, ReviewMediaResult } from "./inspection/review-media.ts";
export { ReviewMediaError } from "./inspection/review-media.ts";
export type { MasterFacts, MasterFailureCode, MasterLoudness, MasterOutcome, MasterRequest } from "./inspection/master-contract.ts";
export { MasterError } from "./inspection/master.ts";
export type { MeasuredTranscribeRequest, TranscribeOutcome, TranscribeRequest, Transcription, TranscribedWord } from "./inspection/transcribe.ts";
export { TranscribeError, TRANSCRIBE_MAX_WAV_BYTES } from "./inspection/transcribe.ts";
import type { ArtifactDigest, ShotId } from "../../core/src/domain.ts";
import type { GcsSendBoundary } from "../../core/src/gcs-driver.ts";
import type {
 ArtifactStore,
 Assembler,
 AssemblyOutcome,
 AssemblyRequest,
 LoudnessMeasurement,
 TechnicalExpectation,
 TechnicalGate,
 TechnicalReport,
} from "../../core/src/ports.ts";
import type { SpeechSpan } from "../../core/src/speech.ts";

const MAX_SOURCE_BYTES = 2 * 1024 * 1024 * 1024;
const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
const MAX_REVIEW_RESPONSE_BYTES = 2 * 1024 * 1024 * 1024;
const DIGEST_REGEX = /^sha256:[0-9a-f]{64}$/;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_TOTAL_IMAGES_BYTES = 64 * 1024 * 1024;
const MAX_TIMELINE_METADATA_BYTES = 1024 * 1024;

export interface ContactSheetItemInput {
 readonly digest: ArtifactDigest;
 readonly shotId: string;
 readonly sceneId: string;
 readonly ordinal: number;
}

export interface ContactSheetResult {
 readonly pngDigest: ArtifactDigest;
 readonly indexDigest: ArtifactDigest;
 readonly index: readonly object[];
}

export interface PackageInspectionResult {
 readonly ok: boolean;
 readonly packageDigest: ArtifactDigest;
 readonly expectedCutDigest: ArtifactDigest;
 readonly actualCutDigest?: ArtifactDigest;
 readonly entries: readonly string[];
 readonly failures: readonly string[];
 readonly manifest?: Record<string, unknown>;
}
export type ShotDeterministicGate = string;
export interface ShotGateMeasurement {
 readonly sourceDigest: ArtifactDigest;
 readonly controlDigest: string;
 readonly evidence: readonly { gate: ShotDeterministicGate; bytes: string; digest: string }[];
 readonly reviewStrip: { readonly digest: ArtifactDigest; readonly frames: readonly number[]; readonly columns: number; readonly rows: number; readonly cellWidth: number; readonly cellHeight: number };
 readonly controlResults: readonly { gate: ShotDeterministicGate; controlId: string; clipDigest: string; expected: "pass" | "fail"; report: Record<string, unknown> }[];
 readonly technical: TechnicalReport;
 readonly [gate: string]: unknown;
}
export interface TimelineExpectedOutcome {
 readonly kind: "rendered";
 readonly digest: ArtifactDigest;
 readonly frames: number;
 readonly speech: readonly SpeechSpan[];
 readonly shotBoundaries: readonly number[];
 readonly cadence: { readonly establishFrames: number; readonly resolveFrames: number };
 readonly composite?: ArtifactDigest | undefined;
 readonly timelineBundle: { readonly contentDigest: ArtifactDigest; readonly archiveDigest: ArtifactDigest };
}
export interface TimelineInspectionRequest {
 readonly archiveDigest: ArtifactDigest;
 readonly contentDigest: ArtifactDigest;
 readonly expectedSourceDigests: readonly ArtifactDigest[];
 readonly expectedRequest: AssemblyRequest;
 readonly expectedOutcome: TimelineExpectedOutcome;
 readonly narrationMeasurements: readonly { cueId: string; digest: ArtifactDigest; durationSeconds: number; frames: number }[];
 readonly effectMeasurements: readonly { id: string; digest: ArtifactDigest; durationSeconds: number; frames: number }[];
 readonly bedMeasurements: readonly { id: string; digest: ArtifactDigest; durationSeconds: number; frames: number }[];
 readonly scoreMeasurement: { digest: ArtifactDigest; durationSeconds: number; frames: number } | null;
}

export interface IsolatedMediaClientOptions {
 readonly decoderServiceUrl?: string;
 readonly assemblerServiceUrl?: string;
 readonly getAuthToken?: (audience: string) => Promise<string>;
 readonly dialSession?: (origin: string) => ClientHttp2Session;
 /** Optional local isolated runner override for testing or offline sandbox */
 readonly localRunner?: (operation: string, metadata: object, sourceBytes: Buffer) => Promise<Buffer>;
 /** Optional isolated assembler runner override */
 readonly assembleRunner?: (req: AssemblyRequest, store: ArtifactStore) => Promise<AssemblyOutcome>;
}

export interface IsolatedMediaPort {
 reviewMedia(req: ReviewMediaRequest & { readonly sourceDigest: ArtifactDigest }, out: ArtifactStore, boundary?: GcsSendBoundary): Promise<ReviewMediaOutcome>;
 master(req: MasterRequest & { readonly sourceDigest: ArtifactDigest }, out: ArtifactStore, boundary?: GcsSendBoundary): Promise<MasterOutcome>;
 listeningRough?(req: ListeningRoughRequest, out: ArtifactStore, boundary?: GcsSendBoundary): Promise<ListeningRoughOutcome>;
 transcribe(req: MeasuredTranscribeRequest & { readonly sourceDigest: ArtifactDigest }, out: ArtifactStore, boundary?: GcsSendBoundary): Promise<{ readonly outcome: TranscribeOutcome; readonly transcription: Transcription }>;
 probeMedia(source: { readonly path: string }, mediaType: string, boundary?: GcsSendBoundary): Promise<{ readonly durationSeconds: number }>;
 technicalGate(store: ArtifactStore): TechnicalGate;
 shotGates(req: { readonly sourceDigest: ArtifactDigest; readonly controlDigest: string; readonly medium: string; readonly expectation: TechnicalExpectation }): Promise<ShotGateMeasurement>;
 inspectTimelineArchive(req: TimelineInspectionRequest): Promise<{ readonly archiveDigest: ArtifactDigest; readonly contentDigest: ArtifactDigest; readonly verified: true }>;
 probeAudio(digest: ArtifactDigest): Promise<number>;
 imageToVideo(req: {
  readonly sourceDigest: ArtifactDigest;
  readonly frames: number;
  readonly fps: number;
  readonly width: number;
  readonly height: number;
 }): Promise<ArtifactDigest>;
 contactSheet(req: {
  readonly items: readonly ContactSheetItemInput[];
  readonly columns?: number;
 }): Promise<ContactSheetResult>;
 assembler(store: ArtifactStore): Assembler;
 inspectPackage(req: {
  readonly packageDigest: ArtifactDigest;
  readonly expectedCutDigest: ArtifactDigest;
  readonly productionId: string;
  readonly planDigest: string;
  readonly fps: number;
  readonly frames: number;
  readonly width: number;
  readonly height: number;
  readonly aspectRatio: string;
 }): Promise<PackageInspectionResult>;
}

/** One studio measure request: the operation, the files it reads by digest and what the instrument measures them against. */
export interface IsolatedMeasureRequest {
 readonly operation: string;
 readonly files: readonly MeasureFile[];
 /** The documents the expectation was read from, shown behind Details. */
 readonly documents: readonly string[];
 readonly input: unknown;
 readonly checks: readonly string[];
}

/** What a process that measures studio media needs of its inspection client. */
export interface IsolatedMeasurePort {
 measure(req: IsolatedMeasureRequest, boundary?: GcsSendBoundary): Promise<MeasureOutcome>;
}

export type IsolatedMeasureErrorCode = "invalid_request" | "source_missing" | "source_unreadable" | "invalid_outcome";

/** A measure request this client refused, or an answer it could not accept. A decoder that did not answer throws as the other operations do. */
export class IsolatedMeasureError extends Error {
 constructor(readonly code: IsolatedMeasureErrorCode, message: string) {
  super(message);
  this.name = "IsolatedMeasureError";
 }
}

function parseTechnicalReport(
 raw: unknown,
 expectedDigest: ArtifactDigest,
 expectation?: TechnicalExpectation
): TechnicalReport {
 if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
  throw new Error("Invalid technical report from isolated decoder: root must be an object");
 }

 const obj = raw as Record<string, unknown>;
 if (obj.digest !== expectedDigest) {
  throw new Error(`Technical report digest mismatch: expected ${expectedDigest}, received ${obj.digest}`);
 }
 if (typeof obj.ok !== "boolean") {
  throw new Error("Technical report 'ok' field must be a boolean");
 }
 if (!Array.isArray(obj.failures)) {
  throw new Error("Technical report 'failures' field must be an array");
 }

 const durationFrames =
  typeof obj.durationFrames === "number" && Number.isSafeInteger(obj.durationFrames)
   ? obj.durationFrames
   : null;
 const fps = typeof obj.fps === "number" && Number.isFinite(obj.fps) ? obj.fps : null;
 const width = typeof obj.width === "number" && Number.isSafeInteger(obj.width) ? obj.width : null;
 const height = typeof obj.height === "number" && Number.isSafeInteger(obj.height) ? obj.height : null;
 const hasAudio = typeof obj.hasAudio === "boolean" ? obj.hasAudio : false;
 const meanLuma = typeof obj.meanLuma === "number" && Number.isFinite(obj.meanLuma) ? obj.meanLuma : null;

 let loudness: LoudnessMeasurement | null = null;
 if (obj.loudness && typeof obj.loudness === "object" && !Array.isArray(obj.loudness)) {
  const l = obj.loudness as Record<string, unknown>;
  if (
   typeof l.integratedLufs === "number" &&
   typeof l.loudnessRangeLu === "number" &&
   typeof l.truePeakDbfs === "number"
  ) {
   loudness = {
    integratedLufs: l.integratedLufs,
    loudnessRangeLu: l.loudnessRangeLu,
    truePeakDbfs: l.truePeakDbfs,
   };
  }
 }

 const failures = obj.failures.map((f) => String(f).slice(0, 512));
 let ok = obj.ok;

 // Client-side verification against requested expectation:
 // Never accept ok:true with null measurements or metric mismatches.
 if (expectation) {
  if (durationFrames === null) {
   ok = false;
   failures.push("Missing durationFrames measurement in technical report");
  } else if (durationFrames !== expectation.frames) {
   ok = false;
   failures.push(`Measured durationFrames ${durationFrames} does not match expected ${expectation.frames}`);
  }

  if (fps === null) {
   ok = false;
   failures.push("Missing fps measurement in technical report");
  } else if (fps !== expectation.fps) {
   ok = false;
   failures.push(`Measured fps ${fps} does not match expected ${expectation.fps}`);
  }

  if (width === null) {
   ok = false;
   failures.push("Missing width measurement in technical report");
  } else if (width !== expectation.width) {
   ok = false;
   failures.push(`Measured width ${width} does not match expected ${expectation.width}`);
  }

  if (height === null) {
   ok = false;
   failures.push("Missing height measurement in technical report");
  } else if (height !== expectation.height) {
   ok = false;
   failures.push(`Measured height ${height} does not match expected ${expectation.height}`);
  }

  if (expectation.requireAudio && !hasAudio) {
   ok = false;
   failures.push("Audio is required by expectation but hasAudio is false");
  }

  if (!expectation.allowDark && (meanLuma === null || meanLuma <= 0.001)) {
   ok = false;
   failures.push("Black frame detected or missing meanLuma when allowDark is false");
  }

  if (expectation.loudness) {
   if (!loudness) {
    ok = false;
    failures.push("Loudness expectation declared but report carries no loudness measurement");
   } else {
    if (Math.abs(loudness.integratedLufs - expectation.loudness.targetLufs) > expectation.loudness.toleranceLu) {
     ok = false;
     failures.push(
      `Integrated loudness ${loudness.integratedLufs} LUFS outside target ${expectation.loudness.targetLufs} +/- ${expectation.loudness.toleranceLu} LU`
     );
    }
    if (loudness.loudnessRangeLu > expectation.loudness.maxLoudnessRangeLu) {
     ok = false;
     failures.push(
      `Loudness range ${loudness.loudnessRangeLu} LU exceeds maximum ${expectation.loudness.maxLoudnessRangeLu} LU`
     );
    }
    if (loudness.truePeakDbfs > expectation.loudness.maxTruePeakDbfs) {
     ok = false;
     failures.push(
      `True peak ${loudness.truePeakDbfs} dBFS exceeds ceiling ${expectation.loudness.maxTruePeakDbfs} dBFS`
     );
    }
   }
  }
 }

 if (failures.length > 0) {
  ok = false;
 }
 return {
  digest: expectedDigest,
  ok,
  durationFrames,
  fps,
  width,
  height,
  hasAudio,
  meanLuma,
  loudness,
  failures,
 };
}
function canonicalMeasurement(value: unknown): string {
 if (value === null || typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
 if (typeof value === "number" && Number.isFinite(value)) return JSON.stringify(value);
 if (Array.isArray(value)) return `[${value.map(canonicalMeasurement).join(",")}]`;
 if (value && typeof value === "object") {
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map(key => `${JSON.stringify(key)}:${canonicalMeasurement(record[key])}`).join(",")}}`;
 }
 throw new Error("Invalid isolated measurement JSON");
}

function measurementRecord(value: unknown): value is Record<string, unknown> {
 return !!value && typeof value === "object" && !Array.isArray(value);
}

function positiveInteger(value: unknown, max: number): value is number {
 return typeof value === "number" && Number.isSafeInteger(value) && value >= 1 && value <= max;
}
function reviewFile(value: unknown): value is Record<string, unknown> & { digest: string; bytes: number } {
 return measurementRecord(value) && typeof value.digest === "string" && DIGEST_REGEX.test(value.digest) && positiveInteger(value.bytes, MAX_REVIEW_RESPONSE_BYTES);
}
function reviewImage(value: unknown): boolean {
 return reviewFile(value) && value.bytes <= 2 * 1024 * 1024 && value.mediaType === "image/jpeg" && positiveInteger(value.width, 1536) && positiveInteger(value.height, 1536);
}
function reviewFailure(value: unknown, sourceDigest: string, kind: string): void {
 if (!measurementRecord(value) || value.kind !== kind) return;
 const codes: readonly ReviewMediaFailureCode[] = ["invalid_source", "source_missing", "source_unreadable", "too_long", "worker_unavailable"];
 if (value.sourceDigest !== sourceDigest || typeof value.code !== "string" || !codes.includes(value.code as ReviewMediaFailureCode)) throw new Error("Invalid isolated media failure");
 if (value.detail !== undefined && (typeof value.detail !== "string" || value.detail.length > 1000)) throw new Error("Invalid isolated media failure detail");
 throw new ReviewMediaError(value.code as ReviewMediaFailureCode, "The isolated media operation failed", value.detail);
}
function masterLoudness(value: unknown): boolean {
 return measurementRecord(value) && ["integratedLufs", "loudnessRangeLu", "truePeakDbfs"].every(key => typeof value[key] === "number" && Number.isFinite(value[key])) && (value.loudnessRangeLu as number) >= 0;
}
function masterFacts(value: unknown): boolean {
 if (!measurementRecord(value) || !masterLoudness(value) || typeof value.container !== "string" || !value.container || typeof value.audioCodec !== "string" || !value.audioCodec || !positiveInteger(value.sampleRate, 192000) || !positiveInteger(value.channels, 8)) return false;
 return (value.videoCodec === null || typeof value.videoCodec === "string") &&
  ["width", "height", "fps", "frames", "sampleCount"].every(key => value[key] === null || positiveInteger(value[key], key === "frames" ? 216000 : Number.MAX_SAFE_INTEGER));
}
function parseMasterOutcome(value: unknown, request: MasterRequest): MasterOutcome {
 if (measurementRecord(value) && value.kind === "master-error") {
  const codes: readonly MasterFailureCode[] = ["cannot_upscale", "aspect_differs", "rate_differs", "true_peak", "loudness", "loudness_range", "frames_differ", "format_differs", "source_unreadable", "too_long", "worker_unavailable"];
  if (value.sourceDigest !== request.sourceDigest || typeof value.code !== "string" || !codes.includes(value.code as MasterFailureCode) || typeof value.detail !== "string" || value.detail.length > 1000) throw new Error("Invalid master failure");
  throw new MasterError(value.code as MasterFailureCode, value.detail);
 }
 if (!measurementRecord(value) || value.kind !== "master" || typeof value.gainDb !== "number" || !Number.isFinite(value.gainDb) ||
  !reviewFile(value.output) || !masterFacts(value.output.facts) || !masterLoudness(value.output.loudness) ||
  !masterFacts(value.probe) || !masterLoudness(value.loudness) || !measurementRecord(value.commands) ||
  !measurementRecord(value.tool) || value.tool.name !== "ffmpeg" || typeof value.tool.version !== "string" || !value.tool.version || value.tool.version.length > 200) throw new Error("Invalid master outcome");
 const commands = value.commands;
 if (!["encode", "probe", "loudness"].every(key => typeof commands[key] === "string" && commands[key].length > 0 && commands[key].length <= 8192)) throw new Error("Invalid master commands");
 return value as unknown as MasterOutcome;
}

function parseReviewOutcome(value: unknown, request: ReviewMediaRequest): ReviewMediaOutcome {
 reviewFailure(value, request.sourceDigest, "review-media-error");
 if (!measurementRecord(value) || value.kind !== "review-media" || value.sourceDigest !== request.sourceDigest ||
  !measurementRecord(value.probe) || !reviewFile(value.copy) || !Array.isArray(value.windows) || !measurementRecord(value.tool)) throw new Error("Invalid review media outcome");
 const probe = value.probe, copy = value.copy, picture = request.programMediaType === "video/mp4";
 if (!positiveInteger(probe.frames, REVIEW_MAX_FRAMES) || !positiveInteger(probe.rate, 120) ||
  (request.rate !== null && probe.rate !== request.rate) || typeof probe.audio !== "boolean" ||
  typeof probe.durationSeconds !== "number" || !Number.isFinite(probe.durationSeconds) || probe.durationSeconds <= 0 ||
  copy.mediaType !== (picture ? "video/mp4" : "audio/mp4") || copy.frames !== probe.frames ||
  copy.keyframeInterval !== (picture ? reviewKeyframeInterval(probe.rate) : null) || copy.bFrames !== 0 || copy.moovFirst !== true ||
  value.tool.name !== "ffmpeg" || typeof value.tool.version !== "string" || !value.tool.version || value.tool.version.length > 200) {
  throw new Error("Invalid review media facts");
 }
 if (!probe.audio) {
  if (value.sound !== null) throw new Error("Invalid review sound facts");
 } else {
  const sound = value.sound;
  if (!measurementRecord(sound) || Object.keys(sound).length !== 2 || !positiveInteger(sound.durationUs, Number.MAX_SAFE_INTEGER)) throw new Error("Invalid review sound facts");
  if (picture) {
   if (sound.loudness !== null) throw new Error("Invalid review picture loudness");
  } else {
   const loudness = sound.loudness;
   if (sound.durationUs !== Math.round(probe.durationSeconds * 1_000_000) || !measurementRecord(loudness) || Object.keys(loudness).length !== 3 ||
    (loudness.integratedLufs !== null && (typeof loudness.integratedLufs !== "number" || !Number.isFinite(loudness.integratedLufs) || loudness.integratedLufs <= -70)) ||
    typeof loudness.loudnessRangeLu !== "number" || !Number.isFinite(loudness.loudnessRangeLu) || loudness.loudnessRangeLu < 0 ||
    (loudness.truePeakDbtp !== null && (typeof loudness.truePeakDbtp !== "number" || !Number.isFinite(loudness.truePeakDbtp)))) {
    throw new Error("Invalid review loudness facts");
   }
  }
 }
 if (picture) {
  if (!positiveInteger(probe.width, 1280) || !positiveInteger(probe.height, 8192) || value.windows.length !== request.windows.length ||
   !reviewImage(value.preview) || !reviewImage(value.strip) || !measurementRecord(value.strip) || !Array.isArray(value.strip.frames) ||
   value.strip.frames.length < 1 || value.strip.frames.length > 24) throw new Error("Invalid review picture outputs");
  let previous = -1, minStep = Infinity, maxStep = 0;
  for (const frame of value.strip.frames) {
   if (!Number.isSafeInteger(frame) || frame <= previous || frame >= probe.frames) throw new Error("Invalid review strip frame");
   if (previous >= 0) { const step = frame - previous; minStep = Math.min(minStep, step); maxStep = Math.max(maxStep, step); }
   previous = frame;
  }
  if (maxStep && maxStep - minStep > 1) throw new Error("Uneven review strip frames");
 } else if (probe.width !== null || probe.height !== null || !probe.audio || value.preview !== null || value.strip !== null) {
  throw new Error("Invalid review sound outputs");
 }
 if (value.windows.length !== request.windows.length) throw new Error("Review windows are incomplete");
 for (let index = 0; index < value.windows.length; index++) {
  const window: unknown = value.windows[index], expected = request.windows[index]!;
  if (!reviewFile(window) || window.start !== expected.start || expected.start >= probe.frames ||
   window.duration !== Math.min(expected.duration, probe.frames - expected.start)) throw new Error("Review window does not match its request");
 }
 return value as unknown as ReviewMediaOutcome;
}

export function isolatedStudioMediaProbe(client: IsolatedMediaPort): (source: { readonly path: string }, mediaType: string, boundary?: GcsSendBoundary) => Promise<{ readonly durationSeconds: number }> {
 return (source, mediaType, boundary) => client.probeMedia(source, mediaType, boundary);
}
const pngCrcTable = Uint32Array.from({ length: 256 }, (_, index) => {
 let crc = index;
 for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (-(crc & 1) & 0xedb88320);
 return crc >>> 0;
});
/** Validate the complete bounded PNG envelope without decoding image pixels. */
function validateStripPng(bytes: Buffer, width: number, height: number): void {
 if (bytes.length < 45 || bytes.length > MAX_IMAGE_BYTES || !bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) throw new Error("Invalid shot strip PNG");
 let cursor = 8, chunks = 0, idatBytes = 0, ended = false, idatEnded = false;
 while (cursor < bytes.length) {
  if (cursor + 12 > bytes.length) throw new Error("Truncated shot strip PNG");
  const length = bytes.readUInt32BE(cursor), end = cursor + 12 + length;
  if (end > bytes.length) throw new Error("Truncated shot strip PNG");
  const type = bytes.toString("latin1", cursor + 4, cursor + 8);
  if (!["IHDR", "IDAT", "IEND"].includes(type)) throw new Error("Unexpected shot strip PNG chunk");
  let crc = 0xffffffff;
  for (let i = cursor + 4; i < cursor + 8 + length; i++) crc = (crc >>> 8) ^ pngCrcTable[(crc ^ bytes[i]!) & 0xff]!;
  if (((crc ^ 0xffffffff) >>> 0) !== bytes.readUInt32BE(cursor + 8 + length)) throw new Error("Shot strip PNG CRC mismatch");
  if (chunks === 0) {
   if (type !== "IHDR" || length !== 13 || bytes.readUInt32BE(cursor + 8) !== width || bytes.readUInt32BE(cursor + 12) !== height || bytes[cursor + 16] !== 8 || bytes[cursor + 17] !== 2 || bytes[cursor + 18] !== 0 || bytes[cursor + 19] !== 0 || bytes[cursor + 20] !== 0) throw new Error("Shot strip PNG geometry mismatch");
  } else if (type === "IHDR") throw new Error("Duplicate shot strip PNG header");
  if (type === "IDAT") { if (idatEnded) throw new Error("Invalid shot strip PNG data order"); idatBytes += length; }
  else if (idatBytes) idatEnded = true;
  if (type === "IEND") { if (length !== 0 || idatBytes < 1 || end !== bytes.length) throw new Error("Invalid shot strip PNG end"); ended = true; }
  cursor = end; chunks++;
  if (ended) break;
 }
 if (!ended) throw new Error("Shot strip PNG missing end");
}
/** Frame semantic metadata separately from streamed archive bytes. */
export function frameTimelineInspection(metadata: object, source: Readable): { stream: Readable; metadataBytes: number } {
 const bytes = Buffer.from(JSON.stringify(metadata), "utf8");
 if (bytes.length < 1 || bytes.length > MAX_TIMELINE_METADATA_BYTES) throw new Error("Timeline metadata exceeds maximum size");
 const prefix = Buffer.alloc(4); prefix.writeUInt32BE(bytes.length);
 return { metadataBytes: bytes.length, stream: Readable.from((async function*() { yield prefix; yield bytes; for await (const chunk of source) yield chunk; })()) };
}

async function closeDecoderWire(session: ClientHttp2Session, stream: ClientHttp2Stream): Promise<void> {
 if (!stream.closed && !stream.destroyed) {
  const closed = once(stream, "close");
  stream.close();
  await closed;
 }
 session.destroy();
}

/**
 * Destroys a source stream that will not be read. Its file may still be opening, and a destroyed stream reports a failed open as an
 * 'error' event, which with no listener is an uncaught exception in whatever request or test is running when the open fails (the
 * file was removed in the meantime). The listener is for that failure only: a stream nobody reads has nothing left to report.
 */
export function discardSource(stream: Readable): void {
 stream.on("error", () => { });
 stream.destroy();
}


export class TimelineInspectionUnavailableError extends Error {
 constructor() {
  super("Timeline archive inspection is unavailable in the linked pack");
  this.name = "TimelineInspectionUnavailableError";
 }
}
export class IsolatedMediaClient implements IsolatedMediaPort, IsolatedMeasurePort {
 private readonly audience?: string;
 private readonly tokenProvider: (audience: string) => Promise<string>;
 private readonly dial: (origin: string) => ClientHttp2Session;

 constructor(
  private readonly store: ArtifactStore,
  private readonly options: IsolatedMediaClientOptions = {}
 ) {
  if (options.decoderServiceUrl) {
   const url = new URL(options.decoderServiceUrl);
   this.audience = url.origin;
  }

  this.tokenProvider =
   options.getAuthToken ??
   (async (aud: string) => {
    const client = await new GoogleAuth().getIdTokenClient(aud);
    const token = await client.idTokenProvider.fetchIdToken(aud);
    return token;
   });

  this.dial = options.dialSession ?? ((origin: string) => connect(origin));
 }

 private async callDecoderStream(
  operation: string,
  metadata: object,
  sourceStream: Readable,
  sourceLength: number,
  timeoutMs = DECODER_TIMEOUT_MS,
  boundary?: GcsSendBoundary,
 ): Promise<unknown> {
  if (this.options.localRunner) {
   const chunks: Buffer[] = [];
   for await (const chunk of sourceStream) {
    chunks.push(Buffer.from(chunk));
   }
   await boundary?.authorize();
   const signal = boundary?.signal();
   signal?.throwIfAborted();
   const raw = await this.options.localRunner(operation, metadata, Buffer.concat(chunks));
   signal?.throwIfAborted();
   const parsed: unknown = JSON.parse(raw.toString("utf8"));
   await boundary?.complete?.();
   return parsed;
  }

  if (!this.options.decoderServiceUrl || !this.audience) {
   discardSource(sourceStream);
   throw new Error("Isolated decoder service URL is not configured; unprivileged media processing is unavailable");
  }

  let token: string;
  try { token = await this.tokenProvider(this.audience); } catch (error) { discardSource(sourceStream); throw error; }
  if (!token || /[\r\n]/.test(token)) {
   discardSource(sourceStream);
   throw new Error("Decoder IAM token issuance failed");
  }

  const isTimeline = operation === "inspect_timeline_archive";
  let framed: ReturnType<typeof frameTimelineInspection> | null;
  let metaStr: string;
  try {
   framed = isTimeline ? frameTimelineInspection(metadata, sourceStream) : null;
   metaStr = framed ? "timeline-v1" : Buffer.from(JSON.stringify(metadata)).toString("base64url");
   if (!framed && metaStr.length > 4096) throw new Error("Decoder request metadata exceeds maximum size");
  } catch (error) { discardSource(sourceStream); throw error; }
  let signal: AbortSignal | undefined;
  try {
   await boundary?.authorize();
   signal = boundary?.signal();
   signal?.throwIfAborted();
  } catch (error) { framed?.stream.destroy(); discardSource(sourceStream); throw error; }


  const session = this.dial(this.audience);
  session.on("error", () => { });

  const stream = session.request({
   ":method": "POST",
   ":path": "/inspect",
   authorization: `Bearer ${token}`,
   "content-type": "application/octet-stream",
   "content-length": String(sourceLength + (framed ? framed.metadataBytes + 4 : 0)),
   "x-backlot-inspection": metaStr,
  });
  const abort = () => { sourceStream.destroy(); stream.close(constants.NGHTTP2_CANCEL); session.destroy(); };
  signal?.addEventListener("abort", abort, { once: true });
  if (signal?.aborted) abort();

  let statusCode = 0;
  stream.on("response", (headers) => {
   statusCode = Number(headers[":status"]);
  });

  const timer = setTimeout(() => {
   stream.close(constants.NGHTTP2_CANCEL);
   session.destroy();
  }, timeoutMs);

  let totalSize = 0;
  const meter = new Transform({
   transform(chunk: Buffer, _encoding, callback) {
    totalSize += chunk.length;
    if (totalSize > MAX_RESPONSE_BYTES) return callback(new Error("Decoder response exceeds maximum allowed limit"));
    callback(null, chunk);
   },
  });
  // Attach the response consumer before upload, so a fast refusal cannot be lost.
  const transfer = pipeline(stream, meter);
  transfer.catch(() => { });
  const responseBody = (async (): Promise<Buffer> => {
   const chunks: Buffer[] = [];
   for await (const chunk of meter) chunks.push(Buffer.from(chunk));
   return Buffer.concat(chunks);
  })();
  responseBody.catch(() => { });
  const upload = pipeline(framed?.stream ?? sourceStream, stream);
  upload.catch(() => { });

  try {
   const responseBuf = await responseBody;
   if (statusCode !== 200) {
    throw new Error(`Decoder request failed (${statusCode}): ${responseBuf.toString("utf8").slice(0, 1024)}`);
   }
   const parsed: unknown = JSON.parse(responseBuf.toString("utf8"));
   // A probe refusal is authoritative even if the worker stopped reading the upload.
   if (operation === "probe_media" && measurementRecord(parsed) && parsed.kind === "media-probe-error") return parsed;
   await Promise.all([transfer, upload]);
   if (boundary) await closeDecoderWire(session, stream);
   signal?.throwIfAborted();
   await boundary?.complete?.();
   return parsed;
  } finally {
   clearTimeout(timer);
   signal?.removeEventListener("abort", abort);
   sourceStream.destroy();
   stream.close();
   session.close();
  }
 }

 async probeMedia(source: { readonly path: string }, mediaType: string, boundary?: GcsSendBoundary): Promise<{ readonly durationSeconds: number }> {
  const info = await stat(source.path).catch(() => null);
  if (!info?.isFile() || info.size < 1 || info.size > MAX_SOURCE_BYTES) throw new ReviewMediaError("source_unreadable", "Media source is missing or has an invalid size");
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(source.path)) hash.update(chunk as Buffer);
  const sourceDigest = `sha256:${hash.digest("hex")}`;
  const raw = await this.callDecoderStream("probe_media", { operation: "probe_media", sourceDigest, mediaType }, createReadStream(source.path), info.size, MEDIA_PROBE_TIMEOUT_MS, boundary);
  reviewFailure(raw, sourceDigest, "media-probe-error");
  if (!measurementRecord(raw) || raw.kind !== "media-probe" || raw.sourceDigest !== sourceDigest ||
   typeof raw.durationSeconds !== "number" || !Number.isFinite(raw.durationSeconds) || raw.durationSeconds <= 0) throw new Error("Invalid isolated media duration");
  return { durationSeconds: raw.durationSeconds };
 }

 /**
  * Measures digest-bound files with one registered worker operation (studio measure, wire.ts). Every file is read from this
  * client's store by its digest and verified before the request is framed, and the worker verifies each again against the
  * envelope. The production's grant over each digest is the caller's to check first, as it is for every other read here.
  * The answer must account for every check that was asked for, once each, as a result or an explicit skip, and never carry a
  * model read: a worker runs none. A gate folds only the rows it is given, so an answer that leaves a requested check out
  * would let it pass unmeasured; the whole answer is refused instead.
  */
 async measure(request: IsolatedMeasureRequest, boundary?: GcsSendBoundary): Promise<MeasureOutcome> {
  const envelope = measureEnvelopeSchema.safeParse({ format: MEASURE_FORMAT, operation: request.operation, files: request.files, documents: request.documents, input: request.input, checks: request.checks });
  if (!envelope.success) throw new IsolatedMeasureError("invalid_request", `Invalid measure request: ${envelope.error.issues.map((issue) => `${issue.path.join(".") || "request"}: ${issue.message}`).join("; ")}`);
  const json = Buffer.from(JSON.stringify(envelope.data), "utf8");
  if (json.length < 2 || json.length > MEASURE_MAX_ENVELOPE_BYTES) throw new IsolatedMeasureError("invalid_request", "The measure envelope exceeds its limit");
  const staged: { readonly path: string }[] = [];
  let total = 0;
  await boundary?.authorize();
  for (const file of envelope.data.files) {
   const item = await this.store.get(file.digest as ArtifactDigest).catch(() => { throw new IsolatedMeasureError("source_unreadable", `The file for ${file.role} could not be read`); });
   if (!item) throw new IsolatedMeasureError("source_missing", `The file for ${file.role} is missing`);
   const info = await stat(item.path).catch(() => null);
   if (!info?.isFile() || info.size !== file.bytes || item.bytes !== file.bytes || item.digest !== file.digest) throw new IsolatedMeasureError("source_unreadable", `The file for ${file.role} is not the declared size and digest`);
   if (!await this.store.verify(file.digest as ArtifactDigest).catch(() => false)) throw new IsolatedMeasureError("source_unreadable", `The file for ${file.role} does not match its digest`);
   total += file.bytes;
   staged.push({ path: item.path });
  }
  if (total > MAX_SOURCE_BYTES) throw new IsolatedMeasureError("invalid_request", "The measured files exceed the media limit");
  const prefix = Buffer.alloc(4);
  prefix.writeUInt32BE(json.length);
  const stream = Readable.from((async function*() {
   yield prefix;
   yield json;
   for (const file of staged) yield* createReadStream(file.path);
  })());
  const raw = await this.callDecoderStream("measure", { operation: "measure" }, stream, 4 + json.length + total, DECODER_TIMEOUT_MS, boundary);
  const outcome = measureOutcomeSchema.safeParse(raw);
  if (!outcome.success) throw new IsolatedMeasureError("invalid_outcome", "The isolated decoder answered a measure request with an invalid outcome");
  if (outcome.data.operation !== request.operation) throw new IsolatedMeasureError("invalid_outcome", "The isolated decoder answered another operation");
  if (outcome.data.kind === "measure") {
   const problem = unaccountedChecks(request.checks, outcome.data, (check, reason) => skipAllowed(request.operation, request.input, check, reason));
   if (problem !== null) throw new IsolatedMeasureError("invalid_outcome", `The isolated decoder did not answer exactly the checks that were asked for: ${problem}`);
  }
  return outcome.data;
 }

 async master(request: MasterRequest & { readonly sourceDigest: ArtifactDigest }, out: ArtifactStore, boundary?: GcsSendBoundary): Promise<MasterOutcome> {
  if (!request || typeof request.sourceDigest !== "string" || !DIGEST_REGEX.test(request.sourceDigest) || !request.master) throw new MasterError("source_unreadable", "Invalid master request");
  const item = await this.store.get(request.sourceDigest).catch(() => { throw new MasterError("worker_unavailable", "Review source could not be read"); });
  if (!item) throw new MasterError("source_unreadable", "Review source is missing");
  const info = await stat(item.path).catch(() => null);
  if (info?.isFile() && info.size > MAX_SOURCE_BYTES) throw new MasterError("too_long", "Review source exceeds the media limit");
  if (!info?.isFile() || info.size < 1 || info.size !== item.bytes) throw new MasterError("worker_unavailable", "Review source has an invalid size");
  const verified = item.digest === request.sourceDigest && await this.store.verify(request.sourceDigest).catch(() => false);
  if (!verified) throw new MasterError("worker_unavailable", "Review source could not be verified");
  const metadata = { operation: "master", ...request };
  const workDir = await mkdtemp(join(tmpdir(), "backlot-review-client-"));
  let session: ClientHttp2Session | undefined;
  let wireStream: ClientHttp2Stream | undefined;
  let wireSource: Readable | undefined;
  let timer: NodeJS.Timeout | undefined;
  let signal: AbortSignal | undefined;
  let abort: (() => void) | undefined;
  try {
   let source: Readable;
   let transfer: Promise<void> | undefined;
   let upload: Promise<void> | undefined;
   if (this.options.localRunner) {
    const chunks: Buffer[] = [];
    for await (const chunk of createReadStream(item.path)) chunks.push(Buffer.from(chunk));
    await boundary?.authorize();
    signal = boundary?.signal();
    signal?.throwIfAborted();
    const raw = await this.options.localRunner("master", metadata, Buffer.concat(chunks));
    if (raw.length > MAX_REVIEW_RESPONSE_BYTES) throw new Error("Review response exceeds its limit");
    source = Readable.from([raw]);
   } else {
    if (!this.options.decoderServiceUrl || !this.audience) throw new MasterError("worker_unavailable", "Isolated decoder service is not configured");
    const token = await this.tokenProvider(this.audience);
    if (!token || /[\r\n]/.test(token)) throw new MasterError("worker_unavailable", "Decoder IAM token issuance failed");
    wireSource = createReadStream(item.path);
    const framed = frameTimelineInspection(metadata, wireSource);
    await boundary?.authorize();
    signal = boundary?.signal();
    signal?.throwIfAborted();
    session = this.dial(this.audience);
    session.on("error", () => { });
    const stream = session.request({
     ":method": "POST", ":path": "/inspect", authorization: `Bearer ${token}`, "content-type": "application/octet-stream",
     "content-length": String(info.size + framed.metadataBytes + 4), "x-backlot-inspection": "master-v1",
    });
    wireStream = stream;
    abort = () => { wireSource?.destroy(); framed.stream.destroy(); stream.close(constants.NGHTTP2_CANCEL); session?.destroy(); };
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    const response = Promise.withResolvers<{ status: number; contentType: string }>();
    let received = false;
    stream.once("response", headers => {
     received = true;
     response.resolve({ status: Number(headers[":status"]), contentType: String(headers["content-type"] ?? "") });
    });
    stream.once("error", error => response.reject(error));
    stream.once("aborted", () => response.reject(new Error("Review response aborted")));
    stream.once("close", () => { if (!received) response.reject(new Error("Review response closed before headers")); });
    timer = setTimeout(() => { stream.close(constants.NGHTTP2_CANCEL); session?.destroy(); }, REVIEW_MEDIA_TIMEOUT_MS);
    let total = 0;
    const meter = new Transform({
     transform(chunk: Buffer, _encoding, callback) {
      total += chunk.length;
      if (total > MAX_REVIEW_RESPONSE_BYTES) return callback(new Error("Review response exceeds its limit"));
      callback(null, chunk);
     },
    });
    // Begin receiving before the upload or response headers can complete.
    transfer = pipeline(stream, meter);
    transfer.catch(() => { });
    source = meter;
    upload = pipeline(framed.stream, stream);
    upload.catch(() => { });
    const headers = await response.promise;
    if (headers.status !== 200 || !headers.contentType.startsWith("application/octet-stream")) throw new MasterError("worker_unavailable", `Decoder request failed (${headers.status})`);
   }
   const parser = new FramedMediaStreamParser(source);
   const length = (await parser.getExactBytes(4)).readUInt32BE(0);
   if (length < 1 || length > 1024 * 1024) throw new Error("Invalid review outcome length");
   const outcome = parseMasterOutcome(JSON.parse((await parser.getExactBytes(length)).toString("utf8")), request);
   const outputs = [{ digest: outcome.output.digest, bytes: outcome.output.bytes, mediaType: request.master.kind === "picture" ? "video/mp4" : request.master.container === "m4a" ? "audio/mp4" : request.master.container === "mp3" ? "audio/mpeg" : "audio/wav" }];
   const staged: Array<{ digest: ArtifactDigest; bytes: number; mediaType: string; path: string }> = [];
   for (const [index, expected] of outputs.entries()) {
    const outputDir = join(workDir, String(index));
    await mkdir(outputDir);
    const received = await parser.readFiles(outputDir, 1);
    const path = received.get(expected.digest);
    if (!path || (await stat(path)).size !== expected.bytes) throw new Error("Review frame does not match the outcome");
    staged.push({ digest: expected.digest as ArtifactDigest, bytes: expected.bytes, mediaType: expected.mediaType, path });
   }
   parser.assertNoTrailingBytes();
   for await (const chunk of source) if (Buffer.from(chunk).length) throw new Error("Unexpected trailing review data");
   if (transfer) await transfer;
   if (upload) await upload;
   signal?.throwIfAborted();
   if (boundary && wireStream && session) await closeDecoderWire(session, wireStream);
   signal?.throwIfAborted();
   await boundary?.complete?.();
   for (const file of staged) {
    boundary?.workSignal?.throwIfAborted();
    const saved = await out.put(file.path, file.mediaType);
    boundary?.workSignal?.throwIfAborted();
    if (saved.digest !== file.digest || saved.bytes !== file.bytes || !await out.verify(file.digest)) throw new Error("Review media persistence verification failed");
   }
   return outcome;
  } finally {
   clearTimeout(timer);
   if (abort) signal?.removeEventListener("abort", abort);
   wireSource?.destroy();
   session?.destroy();
   await rm(workDir, { recursive: true, force: true });
  }
 }


 async listeningRough(request: ListeningRoughRequest, out: ArtifactStore, boundary?: GcsSendBoundary): Promise<ListeningRoughOutcome> {
  return runIsolatedListeningRough({ store: this.store, audience: this.audience, token: this.tokenProvider, dial: this.dial, localRunner: this.options.localRunner }, request, out, boundary);
 }

 async reviewMedia(request: ReviewMediaRequest & { readonly sourceDigest: ArtifactDigest }, out: ArtifactStore, boundary?: GcsSendBoundary): Promise<ReviewMediaOutcome> {
  if (!request || typeof request.sourceDigest !== "string" || !DIGEST_REGEX.test(request.sourceDigest) || !Array.isArray(request.windows) || request.windows.length > REVIEW_MAX_WINDOWS ||
   request.windows.some(window => !window || !Number.isSafeInteger(window.start) || window.start < 0 || !positiveInteger(window.duration, REVIEW_MAX_WINDOW_FRAMES)) ||
   (request.rate !== null && !positiveInteger(request.rate, 120)) ||
   !["video/mp4", "audio/mp4", "audio/mpeg", "audio/wav", "audio/x-wav", "audio/flac", "audio/x-flac"].includes(request.programMediaType)) {
   throw new ReviewMediaError("invalid_source", "Invalid review media request");
  }
  const parts = request.parts;
  if (parts !== undefined && (!Array.isArray(parts) || parts.length < 2 || parts.length > 500 || request.programMediaType !== "audio/mp4" ||
   parts.some(part => !part || !DIGEST_REGEX.test(part.digest) || !["audio/mp4", "audio/mpeg", "audio/wav", "audio/x-wav", "audio/flac", "audio/x-flac"].includes(part.mediaType)) ||
   studioReviewPartsDigest(parts) !== request.sourceDigest)) throw new ReviewMediaError("invalid_source", "Invalid sound parts");
  const requested = parts === undefined ? [{ digest: request.sourceDigest, mediaType: request.programMediaType }] : [...new Map(parts.map(part => [part.digest, part])).values()];
  const items: { digest: string; bytes: number; path: string }[] = [];
  let sourceBytes = 0;
  await boundary?.authorize();
  for (const part of requested) {
   const item = await this.store.get(part.digest as ArtifactDigest).catch(() => { throw new ReviewMediaError("worker_unavailable", "Review source could not be read"); });
   if (!item) throw new ReviewMediaError("source_missing", "Review source is missing");
   const info = await stat(item.path).catch(() => null);
   if (info?.isFile() && (sourceBytes += info.size) > MAX_SOURCE_BYTES) throw new ReviewMediaError("too_long", "Review source exceeds the media limit");
   if (!info?.isFile() || info.size < 1 || info.size !== item.bytes) throw new ReviewMediaError("worker_unavailable", "Review source has an invalid size");
   if (parts !== undefined && item.mediaType !== part.mediaType) throw new ReviewMediaError("invalid_source", "Sound part media type does not match its source");
   if (item.digest !== part.digest || !await this.store.verify(item.digest).catch(() => false)) throw new ReviewMediaError("worker_unavailable", "Review source could not be verified");
   items.push(item);
  }
  const metadata = { operation: "review_media", sourceDigest: request.sourceDigest, programMediaType: request.programMediaType, rate: request.rate, windows: request.windows, ...(parts === undefined ? {} : { parts }) };
  const inputStream = () => parts === undefined ? createReadStream(items[0]!.path) : Readable.from((async function*() {
   for (const item of items) {
    const digest = Buffer.from(item.digest), header = Buffer.alloc(4 + digest.length + 8);
    header.writeUInt32BE(digest.length); digest.copy(header, 4); header.writeBigUInt64BE(BigInt(item.bytes), 4 + digest.length);
    yield header;
    for await (const chunk of createReadStream(item.path)) yield chunk;
   }
  })());
  const inputBytes = sourceBytes + (parts === undefined ? 0 : items.reduce((sum, item) => sum + Buffer.byteLength(item.digest) + 12, 0));
  if (inputBytes > MAX_SOURCE_BYTES) throw new ReviewMediaError("too_long", "Review source exceeds the media limit");
  const workDir = await mkdtemp(join(tmpdir(), "backlot-review-client-"));
  let session: ClientHttp2Session | undefined;
  let wireStream: ClientHttp2Stream | undefined;
  let wireSource: Readable | undefined;
  let timer: NodeJS.Timeout | undefined;
  let signal: AbortSignal | undefined;
  let abort: (() => void) | undefined;
  try {
   let source: Readable;
   let transfer: Promise<void> | undefined;
   let upload: Promise<void> | undefined;
   if (this.options.localRunner) {
    const chunks: Buffer[] = [];
    for await (const chunk of inputStream()) chunks.push(Buffer.from(chunk));
    await boundary?.authorize();
    signal = boundary?.signal();
    signal?.throwIfAborted();
    const raw = await this.options.localRunner("review_media", metadata, Buffer.concat(chunks));
    if (raw.length > MAX_REVIEW_RESPONSE_BYTES) throw new Error("Review response exceeds its limit");
    source = Readable.from([raw]);
   } else {
    if (!this.options.decoderServiceUrl || !this.audience) throw new ReviewMediaError("worker_unavailable", "Isolated decoder service is not configured");
    const token = await this.tokenProvider(this.audience);
    if (!token || /[\r\n]/.test(token)) throw new ReviewMediaError("worker_unavailable", "Decoder IAM token issuance failed");
    wireSource = inputStream();
    const framed = frameTimelineInspection(metadata, wireSource);
    await boundary?.authorize();
    signal = boundary?.signal();
    signal?.throwIfAborted();
    session = this.dial(this.audience);
    session.on("error", () => { });
    const stream = session.request({
     ":method": "POST", ":path": "/inspect", authorization: `Bearer ${token}`, "content-type": "application/octet-stream",
     "content-length": String(inputBytes + framed.metadataBytes + 4), "x-backlot-inspection": "review-media-v1",
    });
    wireStream = stream;
    abort = () => { wireSource?.destroy(); framed.stream.destroy(); stream.close(constants.NGHTTP2_CANCEL); session?.destroy(); };
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    const response = Promise.withResolvers<{ status: number; contentType: string }>();
    let received = false;
    stream.once("response", headers => {
     received = true;
     response.resolve({ status: Number(headers[":status"]), contentType: String(headers["content-type"] ?? "") });
    });
    stream.once("error", error => response.reject(error));
    stream.once("aborted", () => response.reject(new Error("Review response aborted")));
    stream.once("close", () => { if (!received) response.reject(new Error("Review response closed before headers")); });
    timer = setTimeout(() => { stream.close(constants.NGHTTP2_CANCEL); session?.destroy(); }, REVIEW_MEDIA_TIMEOUT_MS);
    let total = 0;
    const meter = new Transform({
     transform(chunk: Buffer, _encoding, callback) {
      total += chunk.length;
      if (total > MAX_REVIEW_RESPONSE_BYTES) return callback(new Error("Review response exceeds its limit"));
      callback(null, chunk);
     },
    });
    // Begin receiving before the upload or response headers can complete.
    transfer = pipeline(stream, meter);
    transfer.catch(() => { });
    source = meter;
    upload = pipeline(framed.stream, stream);
    upload.catch(() => { });
    const headers = await response.promise;
    if (headers.status !== 200 || !headers.contentType.startsWith("application/octet-stream")) throw new ReviewMediaError("worker_unavailable", `Decoder request failed (${headers.status})`);
   }
   const parser = new FramedMediaStreamParser(source);
   const length = (await parser.getExactBytes(4)).readUInt32BE(0);
   if (length < 1 || length > 1024 * 1024) throw new Error("Invalid review outcome length");
   const outcome = parseReviewOutcome(JSON.parse((await parser.getExactBytes(length)).toString("utf8")), request);
   const outputs = [
    { digest: outcome.copy.digest, bytes: outcome.copy.bytes, mediaType: outcome.copy.mediaType },
    ...outcome.windows.map(window => ({ digest: window.digest, bytes: window.bytes, mediaType: outcome.copy.mediaType })),
    ...(outcome.preview ? [outcome.preview] : []),
    ...(outcome.strip ? [outcome.strip] : []),
   ];
   const staged: Array<{ digest: ArtifactDigest; bytes: number; mediaType: string; path: string }> = [];
   for (const [index, expected] of outputs.entries()) {
    const outputDir = join(workDir, String(index));
    await mkdir(outputDir);
    const received = await parser.readFiles(outputDir, 1);
    const path = received.get(expected.digest);
    if (!path || (await stat(path)).size !== expected.bytes) throw new Error("Review frame does not match the outcome");
    staged.push({ digest: expected.digest as ArtifactDigest, bytes: expected.bytes, mediaType: expected.mediaType, path });
   }
   parser.assertNoTrailingBytes();
   for await (const chunk of source) if (Buffer.from(chunk).length) throw new Error("Unexpected trailing review data");
   if (transfer) await transfer;
   if (upload) await upload;
   signal?.throwIfAborted();
   if (boundary && wireStream && session) await closeDecoderWire(session, wireStream);
   signal?.throwIfAborted();
   await boundary?.complete?.();
   for (const file of staged) {
    boundary?.workSignal?.throwIfAborted();
    const saved = await out.put(file.path, file.mediaType);
    boundary?.workSignal?.throwIfAborted();
    if (saved.digest !== file.digest || saved.bytes !== file.bytes || !await out.verify(file.digest)) throw new Error("Review media persistence verification failed");
   }
   return outcome;
  } finally {
   clearTimeout(timer);
   if (abort) signal?.removeEventListener("abort", abort);
   wireSource?.destroy();
   session?.destroy();
   await rm(workDir, { recursive: true, force: true });
  }
 }

 async transcribe(request: MeasuredTranscribeRequest & { readonly sourceDigest: ArtifactDigest }, out: ArtifactStore, boundary?: GcsSendBoundary): Promise<{ readonly outcome: TranscribeOutcome; readonly transcription: Transcription }> {
  if (!request || !validMeasuredSourceDuration(request.measuredSourceDurationMs)) throw new TranscribeError("duration_unavailable", "Measured source duration is unavailable");
  if (!validTranscribeRequest(request)) throw new TranscribeError("invalid_source", "Invalid transcription request");
  await boundary?.authorize();
  const item = await this.store.get(request.sourceDigest).catch(() => { throw new TranscribeError("worker_unavailable", "Transcription source could not be read"); });
  if (!item) throw new TranscribeError("worker_unavailable", "Transcription source is unavailable");
  const info = await stat(item.path).catch(() => null);
  if (info?.isFile() && info.size > MAX_SOURCE_BYTES) throw new TranscribeError("too_long", "Transcription source exceeds the media limit");
  if (!info?.isFile() || info.size < 1 || info.size !== item.bytes) throw new TranscribeError("worker_unavailable", "Transcription source has an invalid size");
  const verified = item.digest === request.sourceDigest && await this.store.verify(request.sourceDigest).catch(() => false);
  if (!verified) throw new TranscribeError("worker_unavailable", "Transcription source is unavailable");
  const metadata = { operation: "transcribe", sourceDigest: request.sourceDigest, mediaType: request.mediaType };
  let session: ClientHttp2Session | undefined;
  let wireStream: ClientHttp2Stream | undefined;
  let wireSource: Readable | undefined;
  let timer: NodeJS.Timeout | undefined;
  let signal: AbortSignal | undefined;
  let abort: (() => void) | undefined;
  try {
   let source: Readable;
   let transfer: Promise<void> | undefined;
   let upload: Promise<void> | undefined;
   if (this.options.localRunner) {
    const chunks: Buffer[] = [];
    for await (const chunk of createReadStream(item.path)) chunks.push(Buffer.from(chunk));
    await boundary?.authorize();
    signal = boundary?.signal();
    signal?.throwIfAborted();
    const raw = await this.options.localRunner("transcribe", metadata, Buffer.concat(chunks));
    if (raw.length > TRANSCRIBE_MAX_RESPONSE_BYTES) throw new Error("Transcription response exceeds its limit");
    source = Readable.from([raw]);
   } else {
    if (!this.options.decoderServiceUrl || !this.audience) throw new TranscribeError("worker_unavailable", "Isolated decoder service is not configured");
    const token = await this.tokenProvider(this.audience);
    if (!token || /[\r\n]/.test(token)) throw new TranscribeError("worker_unavailable", "Decoder IAM token issuance failed");
    const encoded = Buffer.from(JSON.stringify(metadata), "utf8").toString("base64url");
    await boundary?.authorize();
    signal = boundary?.signal();
    signal?.throwIfAborted();
    session = this.dial(this.audience);
    session.on("error", () => { });
    const stream = session.request({
     ":method": "POST", ":path": "/inspect", authorization: `Bearer ${token}`, "content-type": "application/octet-stream",
     "content-length": String(info.size), "x-backlot-inspection": encoded,
    });
    wireStream = stream;
    abort = () => { wireSource?.destroy(); stream.close(constants.NGHTTP2_CANCEL); session?.destroy(); };
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    const response = Promise.withResolvers<{ status: number; contentType: string }>();
    let received = false;
    stream.once("response", headers => {
     received = true;
     response.resolve({ status: Number(headers[":status"]), contentType: String(headers["content-type"] ?? "") });
    });
    stream.once("error", error => response.reject(error));
    stream.once("aborted", () => response.reject(new Error("Transcription response aborted")));
    stream.once("close", () => { if (!received) response.reject(new Error("Transcription response closed before headers")); });
    timer = setTimeout(() => { stream.close(constants.NGHTTP2_CANCEL); session?.destroy(); }, TRANSCRIBE_TIMEOUT_MS);
    let total = 0;
    const meter = new Transform({
     transform(chunk: Buffer, _encoding, callback) {
      total += chunk.length;
      if (total > TRANSCRIBE_MAX_RESPONSE_BYTES) return callback(new Error("Transcription response exceeds its limit"));
      callback(null, chunk);
     },
    });
    transfer = pipeline(stream, meter);
    transfer.catch(() => { });
    wireSource = createReadStream(item.path);
    upload = pipeline(wireSource, stream);
    upload.catch(() => { });
    const headers = await response.promise;
    if (headers.status !== 200 || !headers.contentType.startsWith("application/octet-stream")) throw new TranscribeError("worker_unavailable", `Decoder request failed (${headers.status})`);
    source = meter;
   }
   const result = await readTranscriptionResponse(source, request.sourceDigest, request.measuredSourceDurationMs);
   if (transfer) await transfer;
   if (upload) await upload;
   signal?.throwIfAborted();
   if (boundary && wireStream && session) await closeDecoderWire(session, wireStream);
   signal?.throwIfAborted();
   await boundary?.complete?.();
   boundary?.workSignal?.throwIfAborted();
   const saved = await out.put(result.bytes, "application/json");
   boundary?.workSignal?.throwIfAborted();
   if (saved.digest !== result.outcome.transcript.digest || saved.bytes !== result.outcome.transcript.bytes || !await out.verify(saved.digest)) throw new Error("Transcription persistence verification failed");
   return { outcome: result.outcome, transcription: result.transcription };
  } finally {
   clearTimeout(timer);
   if (abort) signal?.removeEventListener("abort", abort);
   wireSource?.destroy();
   session?.destroy();
  }
 }

 technicalGate(store: ArtifactStore): TechnicalGate {
  return {
   inspect: async (digest: ArtifactDigest, expectation: TechnicalExpectation): Promise<TechnicalReport> => {
    const item = await store.get(digest);
    if (!item) {
     return {
      digest,
      ok: false,
      durationFrames: null,
      fps: null,
      width: null,
      height: null,
      hasAudio: false,
      meanLuma: null,
      loudness: null,
      failures: [`Artifact ${digest} not found in store`],
     };
    }

    const fileInfo = await stat(item.path).catch(() => null);
    if (!fileInfo || !fileInfo.isFile() || fileInfo.size === 0 || fileInfo.size > MAX_SOURCE_BYTES) {
     return {
      digest,
      ok: false,
      durationFrames: null,
      fps: null,
      width: null,
      height: null,
      hasAudio: false,
      meanLuma: null,
      loudness: null,
      failures: [`Artifact ${digest} invalid size or not a file: ${fileInfo?.size}`],
     };
    }

    const sourceStream = createReadStream(item.path);
    const raw = await this.callDecoderStream(
     "technical_gate",
     {
      operation: "technical_gate",
      sourceDigest: digest,
      expectation,
     },
     sourceStream,
     fileInfo.size
    );

    return parseTechnicalReport(raw, digest, expectation);
   },
  };
 }

 async shotGates(req: { readonly sourceDigest: ArtifactDigest; readonly controlDigest: string; readonly medium: string; readonly expectation: TechnicalExpectation }): Promise<ShotGateMeasurement> {
  if (!DIGEST_REGEX.test(req.sourceDigest) || !DIGEST_REGEX.test(req.controlDigest) || !/^[a-z][a-z0-9_-]{0,63}$/.test(req.medium)) throw new Error("Invalid shot gate binding");
  const item = await this.store.get(req.sourceDigest);
  if (!item || item.digest !== req.sourceDigest || !await this.store.verify(req.sourceDigest)) throw new Error("Shot source unavailable");
  const info = await stat(item.path).catch(() => null);
  if (!info?.isFile() || info.size < 1 || info.size > MAX_SOURCE_BYTES || info.size !== item.bytes) throw new Error("Shot source invalid size");
  const raw = await this.callDecoderStream("shot_gates", { operation: "shot_gates", sourceDigest: req.sourceDigest, controlDigest: req.controlDigest, medium: req.medium, expectation: req.expectation }, createReadStream(item.path), info.size);
  if (!measurementRecord(raw) || raw.sourceDigest !== req.sourceDigest || raw.controlDigest !== req.controlDigest ||
   canonicalMeasurement(raw.expectation) !== canonicalMeasurement(JSON.parse(JSON.stringify(req.expectation))) ||
   !Array.isArray(raw.controlResults) || !Array.isArray(raw.evidence)) throw new Error("Shot gate response binding mismatch");
  const gates = ["technical", "motion_presence", "shot_continuity", "camera_stability"] as const;
  const controls: ShotGateMeasurement["controlResults"][number][] = [];
  const seenControls = new Set<string>();
  for (const control of raw.controlResults) {
   if (!measurementRecord(control) || !gates.some(gate => gate === control.gate) || typeof control.controlId !== "string" || !control.controlId || typeof control.clipDigest !== "string" || !DIGEST_REGEX.test(control.clipDigest) || (control.expected !== "pass" && control.expected !== "fail") || !measurementRecord(control.report) || typeof control.report.ok !== "boolean" || control.report.ok !== (control.expected === "pass")) throw new Error("Invalid shot control result");
   const key = `${control.gate}\0${control.controlId}`;
   if (seenControls.has(key)) throw new Error("Duplicate shot control result");
   seenControls.add(key);
   controls.push({ gate: control.gate as ShotGateMeasurement["controlResults"][number]["gate"], controlId: control.controlId, clipDigest: control.clipDigest, expected: control.expected, report: control.report });
  }
  for (const gate of gates) if (!controls.some(item => item.gate === gate && item.expected === "pass") || !controls.some(item => item.gate === gate && item.expected === "fail")) throw new Error("Shot control coverage unavailable");
  const reports: Record<string, unknown> = { technical: raw.technical, motion_presence: raw.motion_presence, shot_continuity: raw.shot_continuity, camera_stability: raw.camera_stability };
  for (const gate of gates) if (!measurementRecord(reports[gate]) || typeof reports[gate].ok !== "boolean" || !Array.isArray(reports[gate].failures)) throw new Error("Invalid shot measurement report");
  const evidence: ShotGateMeasurement["evidence"][number][] = [];
  const seen = new Set<string>();
  for (const entry of raw.evidence) {
   if (!measurementRecord(entry) || !gates.some(gate => gate === entry.gate) || typeof entry.bytes !== "string" || typeof entry.digest !== "string" || !DIGEST_REGEX.test(entry.digest) || `sha256:${createHash("sha256").update(entry.bytes).digest("hex")}` !== entry.digest || seen.has(entry.gate as string)) throw new Error("Invalid shot measurement evidence");
   const gate = entry.gate as ShotDeterministicGate;
   let decoded: unknown;
   try { decoded = JSON.parse(entry.bytes); } catch { throw new Error("Invalid shot measurement evidence JSON"); }
   const expected = { gate, sourceDigest: req.sourceDigest, controlDigest: req.controlDigest, medium: req.medium, expectation: JSON.parse(JSON.stringify(req.expectation)), report: reports[gate], controls: controls.filter(item => item.gate === gate) };
   if (canonicalMeasurement(decoded) !== entry.bytes || canonicalMeasurement(decoded) !== canonicalMeasurement(expected)) throw new Error("Shot measurement evidence binding mismatch");
   seen.add(gate); evidence.push({ gate, bytes: entry.bytes, digest: entry.digest });
  }
  if (seen.size !== gates.length) throw new Error("Shot measurement evidence incomplete");
  const technical = parseTechnicalReport(raw.technical, req.sourceDigest, req.expectation), strip = raw.reviewStrip;
  if (!measurementRecord(strip) || strip.sourceDigest !== req.sourceDigest || strip.contentType !== "image/png" || typeof strip.digest !== "string" || !DIGEST_REGEX.test(strip.digest) || typeof strip.bytes !== "string" || strip.bytes.length > Math.ceil(MAX_IMAGE_BYTES / 3) * 4 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(strip.bytes) || !Array.isArray(strip.frames) || !technical.durationFrames || technical.durationFrames < 1 || technical.durationFrames > 1_000_000 || !technical.width || technical.width < 1 || technical.width > 8192 || !technical.height || technical.height < 1 || technical.height > 8192) throw new Error("Invalid shot review strip");
  const last = technical.durationFrames - 1, count = Math.floor(last / 5) + 1 + (last % 5 === 0 ? 0 : 1);
  const columns = 8, cellWidth = 160, rows = Math.ceil(count / columns), cellHeight = Math.round(cellWidth * technical.height / technical.width) + 18;
  if (cellHeight < 19 || cellHeight > 530 || columns * cellWidth * rows * cellHeight > 16_000_000 || strip.columns !== columns || strip.rows !== rows || strip.cellWidth !== cellWidth || strip.cellHeight !== cellHeight) throw new Error("Shot review strip geometry mismatch");
  const frames: number[] = [];
  for (let frame = 0; frame < technical.durationFrames; frame += 5) frames.push(frame);
  if (frames[frames.length - 1] !== last) frames.push(last);
  if (canonicalMeasurement(strip.frames) !== canonicalMeasurement(frames)) throw new Error("Shot review strip frame mismatch");
  const png = Buffer.from(strip.bytes, "base64");
  if (png.toString("base64") !== strip.bytes || `sha256:${createHash("sha256").update(png).digest("hex")}` !== strip.digest) throw new Error("Shot review strip digest mismatch");
  validateStripPng(png, columns * cellWidth, rows * cellHeight);
  const persisted = await this.store.put(png, "image/png");
  if (persisted.digest !== strip.digest || persisted.bytes !== png.length || persisted.mediaType !== "image/png" || !await this.store.verify(persisted.digest)) throw new Error("Shot review strip persistence failed");
  return { sourceDigest: req.sourceDigest, controlDigest: req.controlDigest, evidence, controlResults: controls, technical, reviewStrip: { digest: persisted.digest, frames, columns, rows, cellWidth, cellHeight }, motion_presence: raw.motion_presence as Record<string, unknown>, shot_continuity: raw.shot_continuity as Record<string, unknown>, camera_stability: raw.camera_stability as Record<string, unknown> };
 }


 async inspectTimelineArchive(req: TimelineInspectionRequest): Promise<{ readonly archiveDigest: ArtifactDigest; readonly contentDigest: ArtifactDigest; readonly verified: true }> {
  if (typeof loadStudioPack().code.decoder.inspect_timeline_archive !== "function") throw new TimelineInspectionUnavailableError();
  if (!DIGEST_REGEX.test(req.archiveDigest) || !DIGEST_REGEX.test(req.contentDigest) || !Array.isArray(req.expectedSourceDigests) || !req.expectedSourceDigests.length || req.expectedSourceDigests.some(value => !DIGEST_REGEX.test(value)) || new Set(req.expectedSourceDigests).size !== req.expectedSourceDigests.length || req.expectedSourceDigests.some((value, index) => index > 0 && req.expectedSourceDigests[index - 1]! >= value)) throw new Error("Invalid timeline archive binding");
  if (!req.expectedRequest || !Array.isArray(req.expectedRequest.shots) || !Array.isArray(req.expectedRequest.narration) || req.expectedRequest.shots.some(shot => shot.renderKind === "composed") || !req.expectedOutcome || req.expectedOutcome.timelineBundle?.archiveDigest !== req.archiveDigest || req.expectedOutcome.timelineBundle.contentDigest !== req.contentDigest) throw new Error("Invalid timeline request binding");
  const sources = [...new Set([...req.expectedRequest.shots.filter(shot => shot.renderKind !== "composed").map(shot => shot.digest), ...req.expectedRequest.narration.map(cue => cue.digest), ...(req.expectedRequest.music ? [req.expectedRequest.music] : []), ...(req.expectedRequest.captionsDigest ? [req.expectedRequest.captionsDigest] : []), ...(req.expectedRequest.ambientBeds ?? []).map(bed => bed.digest), ...(req.expectedRequest.soundEffects ?? []).map(effect => effect.digest)])].sort();
  if (canonicalMeasurement(sources) !== canonicalMeasurement(req.expectedSourceDigests)) throw new Error("Timeline source set does not match request");
  const item = await this.store.get(req.archiveDigest);
  if (!item || item.digest !== req.archiveDigest || !await this.store.verify(req.archiveDigest)) throw new Error("Timeline archive unavailable");
  const info = await stat(item.path).catch(() => null);
  if (!info?.isFile() || info.size < 1 || info.size > MAX_SOURCE_BYTES || info.size !== item.bytes) throw new Error("Invalid timeline archive size");
  const expectedRequest = JSON.parse(JSON.stringify(req.expectedRequest)), expectedOutcome = JSON.parse(JSON.stringify(req.expectedOutcome));
  const requestDigest = `sha256:${createHash("sha256").update(canonicalMeasurement(expectedRequest)).digest("hex")}`, outcomeDigest = `sha256:${createHash("sha256").update(canonicalMeasurement(expectedOutcome)).digest("hex")}`;
  const measurements = { narrationMeasurements: req.narrationMeasurements, effectMeasurements: req.effectMeasurements, bedMeasurements: req.bedMeasurements, scoreMeasurement: req.scoreMeasurement };
  const measurementDigest = `sha256:${createHash("sha256").update(canonicalMeasurement(measurements)).digest("hex")}`;
  const raw = await this.callDecoderStream("inspect_timeline_archive", { operation: "inspect_timeline_archive", sourceDigest: req.archiveDigest, contentDigest: req.contentDigest, expectedSourceDigests: req.expectedSourceDigests, expectedRequest, expectedOutcome, ...measurements }, createReadStream(item.path), info.size);
  if (!measurementRecord(raw) || Object.keys(raw).some(key => !["sourceDigest", "archiveDigest", "contentDigest", "verified", "expectedSourceDigests", "requestDigest", "outcomeDigest", "measurementDigest"].includes(key)) || raw.sourceDigest !== req.archiveDigest || raw.archiveDigest !== req.archiveDigest || raw.contentDigest !== req.contentDigest || raw.verified !== true || raw.requestDigest !== requestDigest || raw.outcomeDigest !== outcomeDigest || raw.measurementDigest !== measurementDigest || canonicalMeasurement(raw.expectedSourceDigests) !== canonicalMeasurement(req.expectedSourceDigests)) throw new Error("Timeline archive verification binding mismatch");
  return { archiveDigest: req.archiveDigest, contentDigest: req.contentDigest, verified: true };
 }

 async probeAudio(digest: ArtifactDigest): Promise<number> {
  const item = await this.store.get(digest);
  if (!item) throw new Error(`Audio artifact ${digest} not found in store`);

  const fileInfo = await stat(item.path).catch(() => null);
  if (!fileInfo || !fileInfo.isFile() || fileInfo.size === 0 || fileInfo.size > MAX_SOURCE_BYTES) {
   throw new Error(`Audio artifact ${digest} invalid size`);
  }

  const sourceStream = createReadStream(item.path);
  const raw = (await this.callDecoderStream(
   "probe_audio",
   {
    operation: "probe_audio",
    sourceDigest: digest,
   },
   sourceStream,
   fileInfo.size
  )) as Record<string, unknown>;

  if (!raw || typeof raw !== "object") {
   throw new Error("Invalid probe_audio response from isolated decoder");
  }
  if (raw.sourceDigest !== digest) {
   throw new Error(`probe_audio source digest mismatch: expected ${digest}, received ${raw.sourceDigest}`);
  }
  if (typeof raw.durationSeconds !== "number" || !Number.isFinite(raw.durationSeconds) || raw.durationSeconds < 0) {
   throw new Error("probe_audio durationSeconds must be a non-negative finite number");
  }

  return raw.durationSeconds;
 }

 async imageToVideo(req: {
  readonly sourceDigest: ArtifactDigest;
  readonly frames: number;
  readonly fps: number;
  readonly width: number;
  readonly height: number;
 }): Promise<ArtifactDigest> {
  const item = await this.store.get(req.sourceDigest);
  if (!item) throw new Error(`Image artifact ${req.sourceDigest} not found in store`);

  const fileInfo = await stat(item.path).catch(() => null);
  if (!fileInfo || !fileInfo.isFile() || fileInfo.size === 0 || fileInfo.size > 256 * 1024 * 1024) {
   throw new Error(`Image artifact ${req.sourceDigest} invalid size`);
  }

  const sourceStream = createReadStream(item.path);
  const raw = (await this.callDecoderStream(
   "image_to_video",
   {
    operation: "image_to_video",
    sourceDigest: req.sourceDigest,
    fps: req.fps,
    width: req.width,
    height: req.height,
    targetFrames: req.frames,
   },
   sourceStream,
   fileInfo.size
  )) as Record<string, unknown>;

  if (!raw || typeof raw !== "object") {
   throw new Error("Invalid image_to_video response from isolated decoder");
  }
  if (raw.sourceDigest !== req.sourceDigest) {
   throw new Error(`image_to_video source digest mismatch`);
  }
  if (typeof raw.digest !== "string" || !DIGEST_REGEX.test(raw.digest)) {
   throw new Error("image_to_video returned invalid output digest");
  }
  if (typeof raw.bytes !== "string" || raw.bytes.length > 256 * 1024 * 1024) {
   throw new Error("image_to_video returned invalid or excessively large bytes payload");
  }

  const outBytes = Buffer.from(raw.bytes, "base64");
  const verifiedDigest = `sha256:${createHash("sha256").update(outBytes).digest("hex")}` as ArtifactDigest;
  if (verifiedDigest !== raw.digest) {
   throw new Error("Returned animatic video digest does not match actual bytes");
  }

  const stored = await this.store.put(outBytes, typeof raw.contentType === "string" ? raw.contentType : "video/mp4");
  if (stored.digest !== verifiedDigest) {
   throw new Error("Stored artifact digest mismatch");
  }

  return stored.digest;
 }

 async contactSheet(req: {
  readonly items: readonly ContactSheetItemInput[];
  readonly columns?: number;
 }): Promise<ContactSheetResult> {
  if (!Array.isArray(req.items) || req.items.length === 0) {
   throw new Error("contactSheet requires non-empty items array");
  }
  if (req.items.length > 120) {
   throw new Error(`contactSheet exceeds maximum items limit (120): received ${req.items.length}`);
  }

  let totalBytes = 0;
  for (const item of req.items) {
   const stored = await this.store.get(item.digest);
   if (!stored) throw new Error(`Contact sheet image ${item.digest} not found in store`);
   const fileInfo = await stat(stored.path).catch(() => null);
   if (!fileInfo || !fileInfo.isFile() || fileInfo.size === 0 || fileInfo.size > MAX_IMAGE_BYTES) {
    throw new Error(`Contact sheet image ${item.digest} has invalid size: ${fileInfo?.size}`);
   }
   totalBytes += fileInfo.size;
   if (totalBytes > MAX_TOTAL_IMAGES_BYTES) {
    throw new Error(`Contact sheet aggregate images size exceeds limit of ${MAX_TOTAL_IMAGES_BYTES} bytes`);
   }
  }

  const images: Array<{ digest: string; bytesBase64: string }> = [];
  for (const item of req.items) {
   const stored = (await this.store.get(item.digest))!;
   const bytes = await readFile(stored.path);
   const actualDigest = `sha256:${createHash("sha256").update(bytes).digest("hex")}` as ArtifactDigest;
   if (actualDigest !== item.digest) {
    throw new Error(`Contact sheet image ${item.digest} digest mismatch`);
   }
   images.push({
    digest: item.digest,
    bytesBase64: bytes.toString("base64"),
   });
  }

  const payload = Buffer.from(JSON.stringify({ images }), "utf8");
  const payloadDigest = `sha256:${createHash("sha256").update(payload).digest("hex")}` as ArtifactDigest;
  const sourceStream = NodeReadable.from([payload]);

  const raw = (await this.callDecoderStream(
   "contact_sheet",
   {
    operation: "contact_sheet",
    sourceDigest: payloadDigest,
    items: req.items,
    ...(req.columns ? { columns: req.columns } : {}),
   },
   sourceStream,
   payload.length
  )) as Record<string, unknown>;

  if (!raw || typeof raw !== "object") {
   throw new Error("Invalid contact_sheet response from isolated decoder");
  }
  if (raw.sourceDigest !== payloadDigest) {
   throw new Error(`contact_sheet source digest mismatch`);
  }
  if (typeof raw.digest !== "string" || !DIGEST_REGEX.test(raw.digest)) {
   throw new Error("contact_sheet returned invalid output digest");
  }
  if (typeof raw.bytes !== "string" || raw.bytes.length > 64 * 1024 * 1024) {
   throw new Error("contact_sheet returned invalid or excessively large bytes payload");
  }
  if (!Array.isArray(raw.index) || raw.index.length !== req.items.length) {
   throw new Error("contact_sheet returned index length mismatch");
  }

  // Verify every index entry matches input digest, shotId, sceneId, and ordinal in exact order
  const validatedIndex: Array<{
   digest: ArtifactDigest;
   shotId: string;
   sceneId: string;
   ordinal: number;
   tileIndex: number;
  }> = [];

  for (let i = 0; i < req.items.length; i++) {
   const inputItem = req.items[i]!;
   const entry = raw.index[i] as Record<string, unknown> | null;
   if (!entry || typeof entry !== "object") {
    throw new Error(`contact_sheet index entry ${i} is not an object`);
   }
   if (entry.digest !== inputItem.digest) {
    throw new Error(`contact_sheet index entry ${i} digest mismatch: expected ${inputItem.digest}, received ${entry.digest}`);
   }
   const expectedShotId = inputItem.shotId.replace(/[^a-zA-Z0-9_\-\.\:\/ ]/g, "_").trim().slice(0, 64);
   const expectedSceneId = inputItem.sceneId.replace(/[^a-zA-Z0-9_\-\.\:\/ ]/g, "_").trim().slice(0, 64);
   if (entry.shotId !== expectedShotId) {
    throw new Error(`contact_sheet index entry ${i} shotId mismatch: expected ${expectedShotId}, received ${entry.shotId}`);
   }
   if (entry.sceneId !== expectedSceneId) {
    throw new Error(`contact_sheet index entry ${i} sceneId mismatch: expected ${expectedSceneId}, received ${entry.sceneId}`);
   }
   if (entry.ordinal !== inputItem.ordinal) {
    throw new Error(`contact_sheet index entry ${i} ordinal mismatch: expected ${inputItem.ordinal}, received ${entry.ordinal}`);
   }
   if (entry.tileIndex !== i) {
    throw new Error(`contact_sheet index entry ${i} tileIndex mismatch: expected ${i}, received ${entry.tileIndex}`);
   }
   validatedIndex.push({
    digest: inputItem.digest,
    shotId: inputItem.shotId,
    sceneId: inputItem.sceneId,
    ordinal: inputItem.ordinal,
    tileIndex: i,
   });
  }

  const outPngBytes = Buffer.from(raw.bytes, "base64");
  const verifiedPngDigest = `sha256:${createHash("sha256").update(outPngBytes).digest("hex")}` as ArtifactDigest;
  if (verifiedPngDigest !== raw.digest) {
   throw new Error("Returned contact sheet PNG digest does not match actual bytes");
  }

  const storedPng = await this.store.put(outPngBytes, "image/png");
  const indexJsonBytes = Buffer.from(JSON.stringify(validatedIndex), "utf8");
  const storedIndex = await this.store.put(indexJsonBytes, "application/json");

  return {
   pngDigest: storedPng.digest,
   indexDigest: storedIndex.digest,
   index: validatedIndex,
  };
 }

 async inspectPackage(req: {
  readonly packageDigest: ArtifactDigest;
  readonly expectedCutDigest: ArtifactDigest;
  readonly productionId: string;
  readonly planDigest: string;
  readonly fps: number;
  readonly frames: number;
  readonly width: number;
  readonly height: number;
  readonly aspectRatio: string;
 }): Promise<PackageInspectionResult> {
  if (!DIGEST_REGEX.test(req.packageDigest) || !DIGEST_REGEX.test(req.expectedCutDigest) || !DIGEST_REGEX.test(req.planDigest) || !req.productionId || Buffer.byteLength(req.productionId) > 500 || !Number.isFinite(req.fps) || req.fps <= 0 || req.fps > 240 || !Number.isSafeInteger(req.frames) || req.frames < 1 || !Number.isSafeInteger(req.width) || req.width < 1 || req.width > 8192 || !Number.isSafeInteger(req.height) || req.height < 1 || req.height > 8192 || !/^\d{1,4}:\d{1,4}$/.test(req.aspectRatio)) throw new Error("Invalid package inspection binding");
  const item = await this.store.get(req.packageDigest);
  if (!item || item.digest !== req.packageDigest || !await this.store.verify(req.packageDigest)) throw new Error("Package artifact unavailable");
  const info = await stat(item.path).catch(() => null);
  if (!info?.isFile() || info.size < 1 || info.size > MAX_SOURCE_BYTES || info.size !== item.bytes) throw new Error("Package artifact invalid size");
  const packageExpectation = { productionId: req.productionId, planDigest: req.planDigest, expectedCutDigest: req.expectedCutDigest, fps: req.fps, frames: req.frames, width: req.width, height: req.height, aspectRatio: req.aspectRatio };
  const raw = await this.callDecoderStream("inspect_package", { operation: "inspect_package", sourceDigest: req.packageDigest, packageExpectation }, createReadStream(item.path), info.size);
  if (!measurementRecord(raw) || raw.kind !== "delivery-archive-structure-v1" || raw.archiveStructureValid !== true || raw.requiresIndependentTechnicalMeasurement !== true || raw.packageDigest !== req.packageDigest || raw.expectedCutDigest !== req.expectedCutDigest || raw.actualCutDigest !== req.expectedCutDigest || !Array.isArray(raw.entries) || raw.entries.length !== 2 || raw.entries[0] !== "film.mp4" || raw.entries[1] !== "manifest.json") throw new Error("Package inspection binding mismatch");
  const manifest = raw.manifest;
  const report = measurementRecord(manifest) ? manifest.technicalReport : undefined;
  if (!measurementRecord(manifest) || !measurementRecord(report) || manifest.productionId !== req.productionId || manifest.planDigest !== req.planDigest || manifest.assemblyDigest !== req.expectedCutDigest || manifest.fps !== req.fps || manifest.frames !== req.frames || manifest.aspectRatio !== req.aspectRatio || manifest.approval !== "separate-native-review" || report.digest !== req.expectedCutDigest || report.ok !== true || report.width !== req.width || report.height !== req.height || report.durationFrames !== req.frames || report.fps !== req.fps || report.hasAudio !== true) throw new Error("Package inspection ownership mismatch");
  return { ok: true, packageDigest: req.packageDigest, expectedCutDigest: req.expectedCutDigest, actualCutDigest: req.expectedCutDigest, entries: ["film.mp4", "manifest.json"], failures: [] };
 }

 assembler(store: ArtifactStore): Assembler {
  return {
   id: "isolated-remotion-assembler",
   assemble: async (req: AssemblyRequest): Promise<AssemblyOutcome> => {
    if (this.options.assembleRunner) {
     return await this.options.assembleRunner(req, store);
    }

    const endpoint = this.options.assemblerServiceUrl ?? process.env.BACKLOT_ASSEMBLER_SERVICE_URL;
    if (!endpoint) {
     throw new Error(
      "In-process Remotion assembly is strictly refused: BACKLOT_ASSEMBLER_SERVICE_URL or assembleRunner required to execute assembly outside privileged worker"
     );
    }

    const url = new URL(endpoint);
    const audience = url.origin;
    const token = await this.tokenProvider(audience);
    if (!token || /[\r\n]/.test(token)) {
     throw new Error("Assembler IAM token issuance failed");
    }

    // Collect and pre-verify all constituent artifacts from store
    // Pre-verify constituent shots and accurately map real ShotIds for incomplete outcome
    const missingShots: ShotId[] = [];
    for (const shot of req.shots) {
     if (shot.renderKind === "composed") continue;
     const item = await store.get(shot.digest);
     if (!item) {
      missingShots.push(shot.shotId);
      continue;
     }
     const fileStat = await stat(item.path).catch(() => null);
     if (!fileStat || !fileStat.isFile()) {
      missingShots.push(shot.shotId);
     }
    }
    if (missingShots.length > 0) {
     return {
      kind: "incomplete",
      missing: missingShots,
      stale: [],
     };
    }

    // Pre-verify non-shot constituents and throw explicit errors naming missing media digests
    const nonShotDigests: Array<{ role: string; digest: ArtifactDigest }> = [];
    for (const n of req.narration) {
     nonShotDigests.push({ role: "narration", digest: n.digest });
    }
    if (req.music) {
     nonShotDigests.push({ role: "music", digest: req.music });
    }
    if (req.captionsDigest) {
     nonShotDigests.push({ role: "captions", digest: req.captionsDigest });
    }
    for (const b of req.ambientBeds ?? []) {
     nonShotDigests.push({ role: `ambientBed:${b.id}`, digest: b.digest });
    }
    for (const e of req.soundEffects ?? []) {
     nonShotDigests.push({ role: `soundEffect:${e.id}`, digest: e.digest });
    }

    for (const nonShot of nonShotDigests) {
     const item = await store.get(nonShot.digest);
     if (!item) {
      throw new Error(`Assembly constituent ${nonShot.role} artifact ${nonShot.digest} is missing from store`);
     }
     const fileStat = await stat(item.path).catch(() => null);
     if (!fileStat || !fileStat.isFile()) {
      throw new Error(`Assembly constituent ${nonShot.role} artifact ${nonShot.digest} is not a readable file`);
     }
    }

    // Collect unique constituent files for streaming
    const allDigests = Array.from(
     new Set([
      ...req.shots.filter((s) => s.renderKind !== "composed").map((s) => s.digest),
      ...nonShotDigests.map((ns) => ns.digest),
     ])
    );

    const constituentFiles: Array<ConstituentFile & { mediaType: string }> = [];
    for (const d of allDigests) {
     const item = await store.get(d);
     if (!item) throw new Error(`Assembly constituent ${d} disappeared`);
     const fileStat = await stat(item.path);
     if (!fileStat.isFile() || fileStat.size !== item.bytes || !await store.verify(d)) throw new Error(`Assembly constituent ${d} failed verification`);
     constituentFiles.push({ digest: d, path: item.path, size: fileStat.size, mediaType: item.mediaType });
    }
    const metaHeader = Buffer.from(
     JSON.stringify({
      request: req,
      constituentCount: constituentFiles.length,
      constituents: constituentFiles.map(({ digest, size, mediaType }) => ({ digest, size, mediaType })),
     })
    ).toString("base64url");
    if (metaHeader.length > ASSEMBLY_METADATA_LIMIT || !/^[A-Za-z0-9_-]+$/.test(metaHeader)) {
     throw new Error("Assembly request metadata exceeds the service header limit");
    }
    const session = this.dial(audience);
    session.on("error", () => { });
    const stream = session.request({
     ":method": "POST",
     ":path": "/assemble",
     authorization: `Bearer ${token}`,
     "content-type": "application/octet-stream",
     "x-backlot-assembly": metaHeader,
     ...ACCEPT_TRAILERS_HEADER,
    });
    let statusCode = 0;
    stream.on("response", (headers) => {
     statusCode = Number(headers[":status"]);
    });

    const timer = setTimeout(() => {
     stream.close(constants.NGHTTP2_CANCEL);
     session.destroy();
    }, 1_800_000);

    const workDir = await mkdtemp(join(tmpdir(), "backlot-client-assembly-"));
    const parser = new FramedMediaStreamParser(stream);
    const { promise: streamEndedCleanly, resolve: resolveStreamEnd, reject: rejectStreamEnd } = Promise.withResolvers<void>();
    streamEndedCleanly.catch(() => { });
    let cleanTrailersReceived = false;
    let trailingBytesDetected = false;
    stream.on("trailers", (trailers) => {
     if (trailers["x-backlot-status"] === "ok") {
      cleanTrailersReceived = true;
     }
    });
    stream.on("end", () => resolveStreamEnd());
    stream.on("error", (err) => rejectStreamEnd(err));
    stream.on("aborted", () => rejectStreamEnd(new Error("Assembly stream aborted by server")));
    stream.on("frameError", (_type, code) => rejectStreamEnd(new Error(`Assembly stream frame error: ${code}`)));
    stream.on("close", () => {
     if (stream.rstCode && stream.rstCode !== 0) {
      rejectStreamEnd(new Error(`Assembly stream reset with error code: ${stream.rstCode}`));
     } else if (!stream.readableEnded) {
      rejectStreamEnd(new Error("Assembly stream closed prematurely without clean end"));
     } else {
      resolveStreamEnd();
     }
    });
    try {
     // Stream framed constituents to remote assembler and parse framed response
     const [, outcome] = await Promise.all([
      writeFramedMediaStream(constituentFiles, stream).then(() => stream.end()),
      (async (): Promise<AssemblyOutcome> => {
       const resOutcome = await parser.readOutcome();
       return resOutcome;
      })(),
     ]);

     if (statusCode !== 200 && statusCode !== 0) {
      throw new Error(`Remote assembler HTTP error (${statusCode})`);
     }

     if (outcome.kind !== "rendered") {
      parser.assertNoTrailingBytes();
      stream.on("data", (chunk: Buffer) => { if (chunk.length) trailingBytesDetected = true; });
      stream.resume();
      await streamEndedCleanly;
      if (!cleanTrailersReceived || trailingBytesDetected) {
       throw new Error("Assembly stream reset or closed without verified completion");
      }
      return outcome;
     }

     // Read back the rendered video and timeline archive
     const expectedOutputs = outcome.timelineBundle?.archiveDigest ? 2 : 1;
     const outputMap = await parser.readFiles(workDir, expectedOutputs);
     parser.assertNoTrailingBytes();
     stream.on("data", (chunk: Buffer) => { if (chunk.length) trailingBytesDetected = true; });
     stream.resume();
     await streamEndedCleanly;
     if (!cleanTrailersReceived || trailingBytesDetected) {
      throw new Error("Assembly stream reset or closed without verified completion");
     }
     const cutPath = outputMap.get(outcome.digest);
     if (!cutPath) {
      throw new Error(`Missing rendered cut artifact in assembler response: expected ${outcome.digest}`);
     }
     const cutStored = await store.put(cutPath, "video/mp4");
     if (cutStored.digest !== outcome.digest || !await store.verify(outcome.digest)) throw new Error("Rendered cut persistence verification failed");

     // Verify and persist timeline archive if animatic
     if (outcome.timelineBundle?.archiveDigest) {
      const archPath = outputMap.get(outcome.timelineBundle.archiveDigest);
      if (!archPath) {
       throw new Error(`Missing timeline archive in assembler response: expected ${outcome.timelineBundle.archiveDigest}`);
      }
      const archiveStored = await store.put(archPath, "application/zip");
      if (archiveStored.digest !== outcome.timelineBundle.archiveDigest || !await store.verify(outcome.timelineBundle.archiveDigest)) throw new Error("Timeline archive persistence verification failed");
     }

     return outcome;
    } finally {
     clearTimeout(timer);
     stream.close();
     session.close();
     await rm(workDir, { recursive: true, force: true });
    }
   },
  };
 }
}
