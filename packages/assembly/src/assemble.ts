import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { bundle } from "@remotion/bundler";
import { renderMedia, selectComposition } from "@remotion/renderer";
import type { ArtifactDigest, ShotId } from "../../core/src/domain.ts";
import {
  findSpeechConflicts,
  resolveNativeSpeechWindow,
  type NativeSpeech,
  type SpeechSpan,
} from "../../core/src/speech.ts";
import type {
  Assembler,
  AssemblyOutcome,
  AssemblyRequest,
  LoudnessExpectation,
  ArtifactStore,
} from "../../core/src/ports.ts";
import { applyFilmLook, type FilmLookOptions } from "./film-look.ts";
import {
  COMPOSITION_ID,
} from "./remotion/Root.tsx";
import { bedCadenceRegions } from "./remotion/cadence.ts";
import {
  buildCompositionProps,
  getRemotionRootPath,
  pinSeed,
} from "./remotion/project.ts";
import type {
  AmbientBedSpec,
  FilmCompositionProps,
  RemotionCaptionSpec,
  SoundEffectSpec,
} from "./remotion/types.ts";
import type { Timeline, TimelineNarrationPlacement, TimelineShotPlacement } from "./timeline.ts";

/** File extension Remotion's ffmpeg and the browser both recognise for a staged medium. */
function stagedExtension(mediaType: string, fallback: string): string {
  switch (mediaType) {
    case "audio/mpeg":
      return "mp3";
    case "audio/wav":
    case "audio/x-wav":
    case "audio/wave":
      return "wav";
    case "audio/flac":
      return "flac";
    case "audio/mp4":
    case "audio/aac":
      return "m4a";
    case "video/mp4":
      return "mp4";
    default:
      return fallback;
  }
}

/**
 * Probe actual video frame count using ffprobe.
 * Fails if ffprobe exits non-zero or outputs invalid packet/frame counts.
 */
export async function probeFrameCount(filePath: string): Promise<number> {
  const proc = Bun.spawn(
    [
      "ffprobe",
      "-v",
      "error",
      "-select_streams",
      "v:0",
      "-count_packets",
      "-show_entries",
      "stream=nb_read_packets",
      "-of",
      "csv=p=0",
      filePath,
    ],
    {
      stdout: "pipe",
      stderr: "pipe",
    },
  );

  const stdout = await new Response(proc.stdout).text();
  const stderr = await new Response(proc.stderr).text();
  const exitCode = await proc.exited;

  if (exitCode !== 0) {
    throw new Error(`ffprobe failed with exit code ${exitCode}: ${stderr}`);
  }

  const frames = parseInt(stdout.trim(), 10);
  if (!Number.isFinite(frames) || frames < 0) {
    throw new Error(`Invalid ffprobe frame count output: "${stdout.trim()}"`);
  }
  return frames;
}

/**
 * Probe audio duration in seconds using ffprobe.
 */
export async function probeAudioDurationSeconds(filePath: string): Promise<number> {
  const proc = Bun.spawn(
    [
      "ffprobe",
      "-v",
      "error",
      "-show_entries",
      "format=duration",
      "-of",
      "csv=p=0",
      filePath,
    ],
    {
      stdout: "pipe",
      stderr: "pipe",
    },
  );

  const stdout = await new Response(proc.stdout).text();
  const stderr = await new Response(proc.stderr).text();
  const exitCode = await proc.exited;

  if (exitCode !== 0) {
    throw new Error(`ffprobe failed to probe audio duration: ${stderr}`);
  }

  const sec = parseFloat(stdout.trim());
  if (!Number.isFinite(sec) || sec < 0) {
    return 0;
  }
  return sec;
}

/**
 * Chunk descriptor designed so AWS Lambda or local runners can execute in bounded slices.
 */
export interface RenderChunk {
  readonly chunkIndex: number;
  readonly totalChunks: number;
  readonly startFrame: number;
  readonly endFrame: number;
  readonly frameCount: number;
  readonly outputFilePath: string;
}

export interface ChunkRenderContext {
  readonly serveUrl: string;
  readonly compositionId: string;
  readonly inputProps: FilmCompositionProps;
  readonly fps: number;
  readonly width: number;
  readonly height: number;
  readonly codec: "h264";
}

export interface ChunkRenderer {
  renderChunk(chunk: RenderChunk, context: ChunkRenderContext): Promise<void>;
}

/**
 * Local Node/Bun chunk renderer using Remotion.
 */
export class LocalRemotionChunkRenderer implements ChunkRenderer {
  async renderChunk(chunk: RenderChunk, context: ChunkRenderContext): Promise<void> {
    const comp = await selectComposition({
      serveUrl: context.serveUrl,
      id: context.compositionId,
      inputProps: context.inputProps as unknown as Record<string, unknown>,
      timeoutInMilliseconds: 120000,
    });

    await renderMedia({
      composition: comp,
      serveUrl: context.serveUrl,
      codec: context.codec,
      outputLocation: chunk.outputFilePath,
      inputProps: context.inputProps as unknown as Record<string, unknown>,
      frameRange: [chunk.startFrame, chunk.endFrame],
      timeoutInMilliseconds: 120000,
    });

    // Immediate check of this chunk's output
    const actualChunkFrames = await probeFrameCount(chunk.outputFilePath);
    if (actualChunkFrames !== chunk.frameCount) {
      throw new Error(
        `Chunk ${chunk.chunkIndex} short render: expected ${chunk.frameCount} frames, got ${actualChunkFrames} frames`,
      );
    }
  }
}

/**
 * The ffmpeg audio chain every delivered mix goes through. Exported so audio
 * calibration measures populations through exactly this chain.
 */
export function deliveryConformFilter(want: LoudnessExpectation): string {
  return [
    "acompressor=threshold=-28dB:ratio=8:attack=5:release=100:makeup=4",
    `dynaudnorm=f=300:g=11:p=0.95:m=6`,
    `loudnorm=I=${want.targetLufs}:LRA=${want.maxLoudnessRangeLu}:TP=${want.maxTruePeakDbfs}`,
  ].join(",");
}

/**
 * Deterministically conform a cut's mix to a delivery envelope.
 *
 * Returns the original path unchanged when the cut carries no audio: a silent
 * cut has no mix to conform, and inventing one would hide the omission.
 * Throws when the conformed result still misses the envelope, because a
 * delivery that quietly ships off-target is exactly the defect this exists for.
 */
export async function conformDeliveryLoudness(
  inputPath: string,
  outputPath: string,
  want: LoudnessExpectation,
): Promise<string> {
  if (!(await hasAudioStream(inputPath))) return inputPath;

  const filter = deliveryConformFilter(want);

  const proc = Bun.spawn(
    ["ffmpeg", "-y", "-i", inputPath, "-c:v", "copy", "-af", filter, "-c:a", "aac", outputPath],
    { stdout: "pipe", stderr: "pipe" },
  );
  const stderr = await new Response(proc.stderr).text();
  if ((await proc.exited) !== 0) {
    throw new Error(`delivery mix conformance failed: ${stderr}`);
  }

  const measured = await measureIntegratedLoudness(outputPath);
  if (!measured) {
    throw new Error("delivery mix conformance failed: loudness unmeasurable after conform");
  }
  if (Math.abs(measured.integratedLufs - want.targetLufs) > want.toleranceLu) {
    throw new Error(
      `delivery mix conformance failed: ${measured.integratedLufs.toFixed(1)} LUFS is outside ${want.targetLufs} +/- ${want.toleranceLu} LU`,
    );
  }
  return outputPath;
}

/**
 * Conform a cut's mix to a delivery loudness with one static gain and a
 * true-peak ceiling.
 *
 * The dynamic conform above compresses and re-levels the whole mix, which
 * undoes deliberate dynamics: a line that recedes, a bed ducked under a
 * whisper, a score that resolves to silence. This one moves everything by
 * the same amount, so the balance the composition mixed is the balance that
 * ships. Peaks over the ceiling are caught by a limiter running at four times
 * the delivery sample rate, which is what makes it a true-peak ceiling. A
 * static gain cannot change loudness range, so range is the composition's to
 * get right and is reported, not enforced, here.
 *
 * Throws when the result still misses the envelope after correcting the gain
 * and lowering the ceiling, rather than shipping off-target.
 */
export async function conformDeliveryLoudnessLinear(
  inputPath: string,
  outputPath: string,
  want: Pick<LoudnessExpectation, "targetLufs" | "toleranceLu" | "maxTruePeakDbfs">,
): Promise<string> {
  if (!(await hasAudioStream(inputPath))) return inputPath;

  const before = await measureIntegratedLoudness(inputPath);
  if (!before) {
    throw new Error("linear delivery conform failed: mix loudness unmeasurable");
  }

  let gainDb = want.targetLufs - before.integratedLufs;
  // AAC re-encoding overshoots a limited peak slightly, so the limiter sits
  // under the delivery ceiling and steps down if the encode still overshoots.
  let ceilingDb = want.maxTruePeakDbfs - 1;
  let last: { integratedLufs: number; truePeakDbfs: number } | null = null;

  for (let attempt = 0; attempt < 4; attempt++) {
    const ceiling = Math.pow(10, ceilingDb / 20);
    const filter = [
      `volume=${gainDb.toFixed(3)}dB`,
      "aresample=192000",
      `alimiter=limit=${ceiling.toFixed(6)}:attack=1:release=60:level=false:latency=true`,
      "aresample=48000",
    ].join(",");
    const proc = Bun.spawn(
      [
        "ffmpeg", "-y", "-v", "error", "-i", inputPath,
        "-map", "0:v?", "-map", "0:a",
        "-c:v", "copy", "-af", filter,
        "-c:a", "aac", "-b:a", "256k", "-ar", "48000", "-ac", "2",
        "-movflags", "+faststart", outputPath,
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    const stderr = await new Response(proc.stderr).text();
    if ((await proc.exited) !== 0) {
      throw new Error(`linear delivery conform failed: ${stderr}`);
    }
    const after = await measureIntegratedLoudness(outputPath);
    if (!after) {
      throw new Error("linear delivery conform failed: loudness unmeasurable after conform");
    }
    last = after;
    const loudOk = Math.abs(after.integratedLufs - want.targetLufs) <= want.toleranceLu;
    const peakOk = after.truePeakDbfs <= want.maxTruePeakDbfs;
    if (loudOk && peakOk) return outputPath;
    if (!peakOk) ceilingDb -= 0.5;
    if (!loudOk) gainDb += want.targetLufs - after.integratedLufs;
  }

  throw new Error(
    `linear delivery conform failed: ${last?.integratedLufs.toFixed(1)} LUFS, ${last?.truePeakDbfs.toFixed(1)} dBTP against ${want.targetLufs} +/- ${want.toleranceLu} LU, <= ${want.maxTruePeakDbfs} dBTP`,
  );
}

async function hasAudioStream(filePath: string): Promise<boolean> {
  const proc = Bun.spawn(
    ["ffprobe", "-v", "error", "-select_streams", "a", "-show_entries", "stream=index", "-of", "csv=p=0", filePath],
    { stdout: "pipe", stderr: "pipe" },
  );
  const out = await new Response(proc.stdout).text();
  await proc.exited;
  return out.trim().length > 0;
}

export async function measureIntegratedLoudness(
  filePath: string,
): Promise<{ integratedLufs: number; loudnessRangeLu: number; truePeakDbfs: number } | null> {
  const proc = Bun.spawn(
    ["ffmpeg", "-nostats", "-i", filePath, "-filter_complex", "ebur128=peak=true", "-f", "null", "-"],
    { stdout: "pipe", stderr: "pipe" },
  );
  const stderr = await new Response(proc.stderr).text();
  await proc.exited;
  const idx = stderr.lastIndexOf("Integrated loudness:");
  if (idx === -1) return null;
  const tail = stderr.slice(idx);
  const i = /I:\s*(-?[\d.]+)\s*LUFS/.exec(tail);
  const lra = /LRA:\s*(-?[\d.]+)\s*LU/.exec(tail);
  const tp = /Peak:\s*(-?[\d.]+)\s*dBFS/.exec(tail);
  if (!i?.[1] || !lra?.[1] || !tp?.[1]) return null;
  return {
    integratedLufs: Number(i[1]),
    loudnessRangeLu: Number(lra[1]),
    truePeakDbfs: Number(tp[1]),
  };
}

export interface RemotionAssemblerOptions {
  /** Maximum frames per render chunk. Default: 300 (10s at 30fps). */
  readonly maxFramesPerChunk?: number;
  /** Custom chunk renderer (e.g. for testing or future remote slot). */
  readonly chunkRenderer?: ChunkRenderer;
  /** Optional timeline if precomputed with transitions. */
  readonly timeline?: Timeline;
  /** Working scratch directory for Remotion publicDir staging. */
  readonly workDir?: string;
  /**
   * Delivery loudness envelope. When set and the cut carries audio, the
   * assembler conforms the mix deterministically to this envelope and refuses
   * to emit a cut it cannot land inside it. Picture is stream-copied, so no
   * shot is regenerated to fix a mix.
   */
  readonly deliveryLoudness?: LoudnessExpectation | undefined;
  /**
   * Delivery loudness reached by one static gain under a true-peak ceiling
   * instead of compression, keeping the composition's balance, ducking and
   * fades exactly as mixed. Mutually exclusive with `deliveryLoudness`.
   */
  readonly linearDeliveryLoudness?:
    | Pick<LoudnessExpectation, "targetLufs" | "toleranceLu" | "maxTruePeakDbfs">
    | undefined;
  /**
   * Grain and gate weave laid over the whole cut once, after the shots are
   * cut together, so every shot carries the same grain.
   */
  readonly filmLook?: FilmLookOptions | undefined;
  /**
   * Keep the clean composite (before the film look and the conform) in the
   * store and return its digest, so a proof can measure what post changed.
   */
  readonly persistComposite?: boolean | undefined;
}

export class RemotionAssembler implements Assembler {
  readonly id = "remotion-assembler";

  constructor(
    private readonly store: ArtifactStore,
    private readonly options: RemotionAssemblerOptions = {},
  ) {}

  async assemble(req: AssemblyRequest): Promise<AssemblyOutcome> {
    // -------------------------------------------------------------------------
    // Step 1: Strict Constituent Digest Re-verification
    // -------------------------------------------------------------------------
    // The assembler MUST re-verify EVERY constituent digest against the store.
    // An assembler that accepts "the file exists" emits half-stale deliverables.
    const missing: ShotId[] = [];
    const stale: ShotId[] = [];

    for (const shot of req.shots) {
      const stored = await this.store.get(shot.digest);
      if (!stored) {
        missing.push(shot.shotId);
        continue;
      }

      // Recompute the digest from actual bytes on disk
      const isFresh = await this.store.verify(shot.digest);
      if (!isFresh) {
        stale.push(shot.shotId);
      }
    }

    // Refuse immediately naming offending shot IDs
    if (missing.length > 0 || stale.length > 0) {
      return {
        kind: "incomplete",
        missing,
        stale,
      };
    }

    // Also check narration, music, and captions for missing or stale files
    for (const n of req.narration) {
      const stored = await this.store.get(n.digest);
      if (!stored || !(await this.store.verify(n.digest))) {
        // If narration is missing/stale, refuse assembly
        return {
          kind: "incomplete",
          missing: [("narration:" + n.digest) as ShotId],
          stale: [],
        };
      }
    }

    if (req.music) {
      const stored = await this.store.get(req.music);
      if (!stored || !(await this.store.verify(req.music))) {
        return {
          kind: "incomplete",
          missing: [("music:" + req.music) as ShotId],
          stale: [],
        };
      }
    }

    if (req.captionsDigest) {
      const stored = await this.store.get(req.captionsDigest);
      if (!stored || !(await this.store.verify(req.captionsDigest))) {
        return {
          kind: "incomplete",
          missing: [("captions:" + req.captionsDigest) as ShotId],
          stale: [],
        };
      }
    }

    // Beds and effects are constituents too: a stale effect is as wrong as a
    // stale shot, so each is re-verified and named when it fails.
    const audioPlacements = [
      ...(req.ambientBeds ?? []).map((b) => ({ kind: "bed", id: b.id, digest: b.digest })),
      ...(req.soundEffects ?? []).map((e) => ({ kind: "effect", id: e.id, digest: e.digest })),
    ];
    for (const a of audioPlacements) {
      const stored = await this.store.get(a.digest);
      if (!stored || !(await this.store.verify(a.digest))) {
        return {
          kind: "incomplete",
          missing: [`${a.kind}:${a.id}:${a.digest}` as ShotId],
          stale: [],
        };
      }
    }

    // -------------------------------------------------------------------------
    // Step 1b: Validate nativeSpeech and Check Talk-Over Conflicts
    // -------------------------------------------------------------------------
    // Must run BEFORE staging, bundling, or rendering. Any conflict returns
    // talk_over immediately and renders nothing.
    // Every shot's placement as the composition will play it: the explicit
    // timeline when supplied, else back to back. Native windows are resolved
    // against that same trim, so the conflict check and playback cannot drift.
    const placements: {
      shotId: ShotId;
      timelineStartFrame: number;
      inFrame: number;
      outFrame: number;
      durationInFrames: number;
      native?: NativeSpeech | undefined;
    }[] = [];
    if (this.options.timeline) {
      for (const sp of this.options.timeline.shots) {
        const reqShot = req.shots.find((s) => s.shotId === sp.shotId);
        placements.push({
          ...sp,
          durationInFrames: sp.durationInFrames,
          native: sp.nativeSpeech ?? reqShot?.nativeSpeech,
        });
      }
    } else {
      let runningStart = 0;
      for (const shot of req.shots) {
        const durationInFrames = Math.max(1, shot.outFrame - shot.inFrame);
        placements.push({
          ...shot,
          timelineStartFrame: runningStart,
          durationInFrames,
          native: shot.nativeSpeech,
        });
        runningStart += durationInFrames;
      }
    }
    const shotBoundaries = placements.slice(1).map((p) => p.timelineStartFrame);

    const resolvedNative = new Map<ShotId, NonNullable<TimelineShotPlacement["nativeSpeech"]>>();
    const speechSpans: SpeechSpan[] = [];
    for (const p of placements) {
      if (!p.native) continue;
      const window = resolveNativeSpeechWindow(p.shotId, p.native, p.inFrame, p.inFrame + p.durationInFrames);
      resolvedNative.set(p.shotId, { speakerId: p.native.speakerId, text: p.native.text, ...window });
      speechSpans.push({
        id: `shot:${p.shotId}`,
        speakerId: p.native.speakerId,
        source: "native",
        startFrame: p.timelineStartFrame + (window.fromFrame - p.inFrame),
        endFrame: p.timelineStartFrame + (window.toFrame - p.inFrame),
        text: p.native.text,
      });
    }
    for (const shot of req.shots) {
      if (shot.nativeSpeech && !resolvedNative.has(shot.shotId)) {
        throw new Error(`nativeSpeech shot '${shot.shotId}' has no placement on the timeline`);
      }
    }

    interface ResolvedNarrationCue {
      readonly id: string;
      readonly digest: ArtifactDigest;
      readonly startFrame: number;
      readonly durationFrames: number;
      readonly endFrame: number;
      readonly speakerId?: string | undefined;
      readonly text?: string | undefined;
      readonly duckTo?: number | undefined;
    }
    const resolvedCues: ResolvedNarrationCue[] = [];
    const seenRequestCueIds = new Set<string>();

    if (this.options.timeline) {
      const seenTimelineCueIds = new Set<string>();
      for (const tc of this.options.timeline.narration) {
        if (seenTimelineCueIds.has(tc.cueId)) {
          throw new Error(`Duplicate narration cueId '${tc.cueId}' on timeline`);
        }
        seenTimelineCueIds.add(tc.cueId);
      }
    }

    for (let i = 0; i < req.narration.length; i++) {
      const n = req.narration[i]!;
      const cueId = n.cueId ?? `cue_${i}`;
      if (seenRequestCueIds.has(cueId)) {
        throw new Error(`Duplicate narration cueId '${cueId}'`);
      }
      seenRequestCueIds.add(cueId);

      const stored = await this.store.get(n.digest);
      if (!stored) {
        throw new Error(`Unexpected missing artifact for narration ${n.digest}`);
      }
      const sec = await probeAudioDurationSeconds(stored.path);
      const measuredFrames = Math.max(1, Math.round(sec * req.fps));

      let startFrame: number;
      let durationFrames: number;
      if (this.options.timeline) {
        const tlCue = this.options.timeline.narration.find((c) => c.cueId === cueId);
        if (!tlCue) {
          throw new Error(`narration cue '${cueId}' has no placement on the timeline`);
        }
        startFrame = tlCue.startFrame;
        durationFrames = tlCue.durationInFrames;
      } else {
        startFrame = n.startFrame;
        durationFrames = measuredFrames;
      }

      const endFrame = startFrame + durationFrames;
      resolvedCues.push({
        id: cueId,
        digest: n.digest,
        startFrame,
        durationFrames,
        endFrame,
        speakerId: n.speakerId,
        text: n.text,
        duckTo: n.duckTo,
      });

      speechSpans.push({
        id: cueId,
        speakerId: n.speakerId ?? null,
        source: "cue",
        startFrame,
        endFrame,
        text: n.text,
      });
    }

    const conflicts = findSpeechConflicts(speechSpans);
    if (conflicts.length > 0) {
      return {
        kind: "talk_over",
        conflicts,
      };
    }

    // -------------------------------------------------------------------------
    // Step 2: Set up staging directory for Remotion publicDir
    // -------------------------------------------------------------------------
    const baseScratch = this.options.workDir ?? path.join(process.cwd(), "node_modules", ".remotion-staging");
    const sessionDir = path.join(baseScratch, `session-${crypto.randomUUID()}`);
    const publicDir = path.join(sessionDir, "public");
    const outputDir = path.join(sessionDir, "out");

    await fs.mkdir(publicDir, { recursive: true });
    await fs.mkdir(outputDir, { recursive: true });

    try {
      // Stage shot media files into publicDir
      const shotMediaMap: Record<string, string> = {};
      for (const shot of req.shots) {
        const stored = await this.store.get(shot.digest);
        if (!stored) {
          throw new Error(`Unexpected missing artifact for digest ${shot.digest}`);
        }
        const safeName = `shot_${shot.shotId}_${shot.digest.replace(/[^a-zA-Z0-9]/g, "_")}.mp4`;
        const destPath = path.join(publicDir, safeName);
        await fs.copyFile(stored.path, destPath);
        shotMediaMap[shot.shotId] = safeName;
      }

      // Stage narration audio files
      const narrationMediaMap: Record<string, string> = {};
      for (const cue of resolvedCues) {
        const stored = await this.store.get(cue.digest);
        if (stored) {
          const safeId = cue.id.replace(/[^a-zA-Z0-9_-]/g, "_");
          const ext = stagedExtension(stored.mediaType, "mp3");
          const safeName = `narration_${safeId}_${cue.digest.replace(/[^a-zA-Z0-9]/g, "_")}.${ext}`;
          const destPath = path.join(publicDir, safeName);
          await fs.copyFile(stored.path, destPath);
          narrationMediaMap[cue.id] = safeName;
        }
      }

      // Stage music
      let musicMediaSrc: string | null = null;
      if (req.music) {
        const stored = await this.store.get(req.music);
        if (stored) {
          const ext = stagedExtension(stored.mediaType, "mp3");
          musicMediaSrc = `music_${req.music.replace(/[^a-zA-Z0-9]/g, "_")}.${ext}`;
          await fs.copyFile(stored.path, path.join(publicDir, musicMediaSrc));
        }
      }

      // Stage beds and effects
      const stageAudio = async (prefix: string, index: number, digest: ArtifactDigest): Promise<string> => {
        const stored = await this.store.get(digest);
        if (!stored) {
          throw new Error(`Unexpected missing artifact for digest ${digest}`);
        }
        const ext = stagedExtension(stored.mediaType, "wav");
        const safeName = `${prefix}_${index}_${digest.replace(/[^a-zA-Z0-9]/g, "_")}.${ext}`;
        await fs.copyFile(stored.path, path.join(publicDir, safeName));
        return safeName;
      };
      const ambientBeds: AmbientBedSpec[] = [];
      for (const [i, bed] of (req.ambientBeds ?? []).entries()) {
        ambientBeds.push({
          id: bed.id,
          audioSrc: await stageAudio("bed", i, bed.digest),
          startFrame: bed.startFrame,
          durationInFrames: bed.durationInFrames,
          ...(bed.volume !== undefined ? { volume: bed.volume } : {}),
          ...(bed.fadeInFrames !== undefined ? { fadeInFrames: bed.fadeInFrames } : {}),
          ...(bed.fadeOutFrames !== undefined ? { fadeOutFrames: bed.fadeOutFrames } : {}),
        });
      }
      const soundEffects: SoundEffectSpec[] = [];
      for (const [i, sfx] of (req.soundEffects ?? []).entries()) {
        soundEffects.push({
          id: sfx.id,
          audioSrc: await stageAudio("sfx", i, sfx.digest),
          triggerFrame: sfx.triggerFrame,
          ...(sfx.durationInFrames !== undefined ? { durationInFrames: sfx.durationInFrames } : {}),
          ...(sfx.volume !== undefined ? { volume: sfx.volume } : {}),
        });
      }

      // Load captions if present
      let captions: RemotionCaptionSpec[] | null = null;
      if (req.captionsDigest) {
        const stored = await this.store.get(req.captionsDigest);
        if (stored) {
          try {
            const content = await fs.readFile(stored.path, "utf8");
            const parsed = JSON.parse(content);
            if (Array.isArray(parsed)) {
              captions = parsed.map((c) => ({
                startFrame: Number(c.startFrame ?? 0),
                endFrame: Number(c.endFrame ?? 30),
                text: String(c.text ?? ""),
              }));
            }
          } catch {
            // Ignore non-JSON captions for now
          }
        }
      }

      // -----------------------------------------------------------------------
      // Step 3: Compute Timeline and Composition Props
      // -----------------------------------------------------------------------
      let timeline: Timeline;
      if (this.options.timeline) {
        timeline = {
          ...this.options.timeline,
          shots: this.options.timeline.shots.map((sp) => {
            const native = resolvedNative.get(sp.shotId);
            return native ? { ...sp, nativeSpeech: native } : sp;
          }),
        };
      } else {
        // Derive timeline directly from req.shots
        const shotPlacements: TimelineShotPlacement[] = [];
        let runningStart = 0;

        for (const shot of req.shots) {
          const duration = Math.max(1, shot.outFrame - shot.inFrame);
          shotPlacements.push({
            shotId: shot.shotId,
            digest: shot.digest,
            timelineStartFrame: runningStart,
            timelineEndFrame: runningStart + duration,
            durationInFrames: duration,
            inFrame: shot.inFrame,
            outFrame: shot.outFrame,
            incomingDissolveFrames: 0,
            outgoingDissolveFrames: 0,
            ...(resolvedNative.has(shot.shotId) ? { nativeSpeech: resolvedNative.get(shot.shotId) } : {}),
          });
          runningStart += duration;
        }

        const narrationPlacements: TimelineNarrationPlacement[] = [];
        for (const cue of resolvedCues) {
          narrationPlacements.push({
            cueId: cue.id,
            digest: cue.digest,
            startFrame: cue.startFrame,
            durationInFrames: cue.durationFrames,
            endFrame: cue.endFrame,
            ...(cue.duckTo !== undefined ? { duckTo: cue.duckTo } : {}),
          });
        }

        timeline = {
          fps: req.fps,
          totalFrames: runningStart,
          shots: shotPlacements,
          transitions: [],
          narration: narrationPlacements,
        };
      }

      const expectedTotalFrames = timeline.totalFrames;
      if (expectedTotalFrames <= 0) {
        throw new Error("Computed timeline has zero frames to render");
      }

      const compositionProps = buildCompositionProps({
        timeline,
        width: req.width,
        height: req.height,
        shotMediaMap,
        narrationMediaMap,
        musicMediaSrc,
        musicVolume: req.musicVolume,
        musicDuckedVolume: req.musicDuckedVolume,
        captions,
        ...(ambientBeds.length > 0 ? { ambientBeds } : {}),
        ...(soundEffects.length > 0 ? { soundEffects } : {}),
        graphics: req.graphics ?? undefined,
        resolveFrames: req.resolveFrames,
        musicResolveFrames: req.musicResolveFrames,
        seed: pinSeed(req.productionId, "render"),
      });

      // -----------------------------------------------------------------------
      // Step 4: Bundle Remotion Project
      // -----------------------------------------------------------------------
      const bundleLocation = await bundle({
        entryPoint: getRemotionRootPath(),
        publicDir,
      });

      // -----------------------------------------------------------------------
      // Step 5: Chunked Rendering
      // -----------------------------------------------------------------------
      const maxFramesPerChunk = Math.max(30, this.options.maxFramesPerChunk ?? 300);
      const chunkCount = Math.ceil(expectedTotalFrames / maxFramesPerChunk);
      const chunks: RenderChunk[] = [];

      for (let i = 0; i < chunkCount; i++) {
        const startFrame = i * maxFramesPerChunk;
        const endFrame = Math.min(expectedTotalFrames - 1, (i + 1) * maxFramesPerChunk - 1);
        const frameCount = endFrame - startFrame + 1;
        const outputFilePath = path.join(outputDir, `chunk_${String(i).padStart(3, "0")}.mp4`);

        chunks.push({
          chunkIndex: i,
          totalChunks: chunkCount,
          startFrame,
          endFrame,
          frameCount,
          outputFilePath,
        });
      }

      const chunkRenderer = this.options.chunkRenderer ?? new LocalRemotionChunkRenderer();
      const chunkContext: ChunkRenderContext = {
        serveUrl: bundleLocation,
        compositionId: COMPOSITION_ID,
        inputProps: compositionProps,
        fps: req.fps,
        width: req.width,
        height: req.height,
        codec: "h264",
      };

      for (const chunk of chunks) {
        await chunkRenderer.renderChunk(chunk, chunkContext);
      }

      // -----------------------------------------------------------------------
      // Step 6: Concatenate Chunks & Verify with ffprobe
      // -----------------------------------------------------------------------
      const finalOutputPath = path.join(outputDir, "final.mp4");

      if (chunks.length === 1) {
        await fs.copyFile(chunks[0]!.outputFilePath, finalOutputPath);
      } else {
        const concatListPath = path.join(outputDir, "concat_list.txt");
        const listContent = chunks.map((c) => `file '${c.outputFilePath}'`).join("\n") + "\n";
        await fs.writeFile(concatListPath, listContent, "utf8");

        const concatProc = Bun.spawn(
          [
            "ffmpeg",
            "-y",
            "-f",
            "concat",
            "-safe",
            "0",
            "-i",
            concatListPath,
            "-c",
            "copy",
            finalOutputPath,
          ],
          {
            stdout: "pipe",
            stderr: "pipe",
          },
        );

        const concatStderr = await new Response(concatProc.stderr).text();
        const concatExit = await concatProc.exited;
        if (concatExit !== 0) {
          throw new Error(`ffmpeg concat failed: ${concatStderr}`);
        }
      }

      // The clean composite, before any post step, is kept on request so a
      // proof can measure exactly what the film look and the conform changed.
      const composite = this.options.persistComposite
        ? await this.store.put(finalOutputPath, "video/mp4")
        : null;

      // -----------------------------------------------------------------------
      // Step 6b: Film look, once over the whole cut
      // -----------------------------------------------------------------------
      let deliveryPath = finalOutputPath;
      if (this.options.filmLook) {
        const lookPath = path.join(outputDir, "final-look.mp4");
        await applyFilmLook({
          inputPath: finalOutputPath,
          outputPath: lookPath,
          fps: req.fps,
          frames: expectedTotalFrames,
          width: req.width,
          height: req.height,
          look: this.options.filmLook,
        });
        deliveryPath = lookPath;
      }

      // -----------------------------------------------------------------------
      // Step 6c: Conform Delivery Mix
      // -----------------------------------------------------------------------
      if (this.options.deliveryLoudness && this.options.linearDeliveryLoudness) {
        throw new Error("deliveryLoudness and linearDeliveryLoudness are mutually exclusive");
      }
      const conformedPath = path.join(outputDir, "final-conformed.mp4");
      if (this.options.linearDeliveryLoudness) {
        deliveryPath = await conformDeliveryLoudnessLinear(
          deliveryPath,
          conformedPath,
          this.options.linearDeliveryLoudness,
        );
      } else if (this.options.deliveryLoudness) {
        deliveryPath = await conformDeliveryLoudness(deliveryPath, conformedPath, this.options.deliveryLoudness);
      }

      // Exact frame count check with ffprobe
      const actualFrames = await probeFrameCount(deliveryPath);
      if (actualFrames !== expectedTotalFrames) {
        throw new Error(
          `Render output frame count mismatch: expected ${expectedTotalFrames} frames, got ${actualFrames} frames (short by ${expectedTotalFrames - actualFrames})`,
        );
      }

      // -----------------------------------------------------------------------
      // Step 7: Persist Output Artifact to Store
      // -----------------------------------------------------------------------
      const stored = await this.store.put(deliveryPath, "video/mp4");

      return {
        kind: "rendered",
        digest: stored.digest,
        frames: actualFrames,
        speech: speechSpans,
        shotBoundaries,
        cadence: bedCadenceRegions(expectedTotalFrames, req.musicResolveFrames ?? req.resolveFrames),
        ...(composite ? { composite: composite.digest } : {}),
      };
    } finally {
      // Clean up scratch files
      await fs.rm(sessionDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}
