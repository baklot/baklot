import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { bundle } from "@remotion/bundler";
import { renderMedia, selectComposition } from "@remotion/renderer";
import type { ArtifactDigest, ShotId } from "../../core/src/domain.ts";
import { findSpeechConflicts, type SpeechConflict, type SpeechSpan } from "../../core/src/speech.ts";
import type {
  Assembler,
  AssemblyOutcome,
  AssemblyRequest,
  LoudnessExpectation,
  ArtifactStore,
} from "../../core/src/ports.ts";
import {
  COMPOSITION_ID,
} from "./remotion/Root.tsx";
import {
  buildCompositionProps,
  getRemotionRootPath,
  pinSeed,
} from "./remotion/project.ts";
import type {
  FilmCompositionProps,
  RemotionCaptionSpec,
} from "./remotion/types.ts";
import type { Timeline, TimelineShotPlacement } from "./timeline.ts";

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
    });

    await renderMedia({
      composition: comp,
      serveUrl: context.serveUrl,
      codec: context.codec,
      outputLocation: chunk.outputFilePath,
      inputProps: context.inputProps as unknown as Record<string, unknown>,
      frameRange: [chunk.startFrame, chunk.endFrame],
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

  const filter = [
    "acompressor=threshold=-28dB:ratio=8:attack=5:release=100:makeup=4",
    `dynaudnorm=f=300:g=11:p=0.95:m=6`,
    `loudnorm=I=${want.targetLufs}:LRA=${want.maxLoudnessRangeLu}:TP=${want.maxTruePeakDbfs}`,
  ].join(",");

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

async function hasAudioStream(filePath: string): Promise<boolean> {
  const proc = Bun.spawn(
    ["ffprobe", "-v", "error", "-select_streams", "a", "-show_entries", "stream=index", "-of", "csv=p=0", filePath],
    { stdout: "pipe", stderr: "pipe" },
  );
  const out = await new Response(proc.stdout).text();
  await proc.exited;
  return out.trim().length > 0;
}

async function measureIntegratedLoudness(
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

    // -------------------------------------------------------------------------
    // Step 1b: Validate nativeSpeech and Check Talk-Over Conflicts
    // -------------------------------------------------------------------------
    // Must run BEFORE staging, bundling, or rendering. Any conflict returns
    // talk_over immediately and renders nothing.
    for (const shot of req.shots) {
      if (shot.nativeSpeech) {
        if (
          shot.nativeSpeech.volume !== undefined &&
          (!Number.isFinite(shot.nativeSpeech.volume) || shot.nativeSpeech.volume < 0)
        ) {
          throw new Error(
            `Invalid nativeSpeech volume for shot '${shot.shotId}': volume must be non-negative, got ${shot.nativeSpeech.volume}`,
          );
        }
        const fromFrame = shot.nativeSpeech.fromFrame ?? shot.inFrame;
        const toFrame = shot.nativeSpeech.toFrame ?? shot.outFrame;
        if (
          !Number.isFinite(fromFrame) ||
          !Number.isFinite(toFrame) ||
          fromFrame < shot.inFrame ||
          toFrame > shot.outFrame ||
          fromFrame >= toFrame
        ) {
          throw new Error(
            `Invalid nativeSpeech window for shot '${shot.shotId}': fromFrame ${fromFrame} and toFrame ${toFrame} must lie within [${shot.inFrame}, ${shot.outFrame}] with fromFrame < toFrame`,
          );
        }
      }
    }

    const shotStartMap = new Map<ShotId, number>();
    const shotBoundaries: number[] = [];
    if (this.options.timeline) {
      for (let i = 0; i < this.options.timeline.shots.length; i++) {
        const s = this.options.timeline.shots[i]!;
        shotStartMap.set(s.shotId, s.timelineStartFrame);
        if (i > 0) {
          shotBoundaries.push(s.timelineStartFrame);
        }
      }
    } else {
      let runningStart = 0;
      for (let i = 0; i < req.shots.length; i++) {
        const s = req.shots[i]!;
        shotStartMap.set(s.shotId, runningStart);
        if (i > 0) {
          shotBoundaries.push(runningStart);
        }
        runningStart += Math.max(1, s.outFrame - s.inFrame);
      }
    }

    const speechSpans: SpeechSpan[] = [];
    for (const shot of req.shots) {
      if (shot.nativeSpeech) {
        const shotStart = shotStartMap.get(shot.shotId) ?? 0;
        const fromFrame = shot.nativeSpeech.fromFrame ?? shot.inFrame;
        const toFrame = shot.nativeSpeech.toFrame ?? shot.outFrame;
        const nativeStart = shotStart + (fromFrame - shot.inFrame);
        const nativeEnd = shotStart + (toFrame - shot.inFrame);
        speechSpans.push({
          id: `shot:${shot.shotId}`,
          speakerId: shot.nativeSpeech.speakerId,
          source: "native",
          startFrame: nativeStart,
          endFrame: nativeEnd,
          text: shot.nativeSpeech.text,
        });
      }
    }

    for (let i = 0; i < req.narration.length; i++) {
      const n = req.narration[i]!;
      const cueId = n.cueId ?? `cue_${i}`;
      let startFrame: number;
      if (this.options.timeline) {
        const tlCue =
          this.options.timeline.narration.find((c) => c.cueId === cueId) ??
          this.options.timeline.narration[i];
        startFrame = tlCue ? tlCue.startFrame : n.startFrame;
      } else {
        startFrame = n.startFrame;
      }

      const stored = await this.store.get(n.digest);
      if (!stored) {
        throw new Error(`Unexpected missing artifact for narration ${n.digest}`);
      }
      const sec = await probeAudioDurationSeconds(stored.path);
      const durationFrames = Math.max(1, Math.round(sec * req.fps));
      const endFrame = startFrame + durationFrames;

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
      for (let i = 0; i < req.narration.length; i++) {
        const n = req.narration[i]!;
        const stored = await this.store.get(n.digest);
        if (stored) {
          const safeName = `narration_${i}_${n.digest.replace(/[^a-zA-Z0-9]/g, "_")}.mp3`;
          const destPath = path.join(publicDir, safeName);
          await fs.copyFile(stored.path, destPath);
          narrationMediaMap[`cue_${i}`] = safeName;
        }
      }

      // Stage music
      let musicMediaSrc: string | null = null;
      if (req.music) {
        const stored = await this.store.get(req.music);
        if (stored) {
          musicMediaSrc = `music_${req.music.replace(/[^a-zA-Z0-9]/g, "_")}.mp3`;
          await fs.copyFile(stored.path, path.join(publicDir, musicMediaSrc));
        }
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
            const reqShot = req.shots.find((s) => s.shotId === sp.shotId);
            if (reqShot?.nativeSpeech && !sp.nativeSpeech) {
              return {
                ...sp,
                nativeSpeech: {
                  speakerId: reqShot.nativeSpeech.speakerId,
                  text: reqShot.nativeSpeech.text,
                  fromFrame: reqShot.nativeSpeech.fromFrame ?? sp.inFrame,
                  toFrame: reqShot.nativeSpeech.toFrame ?? sp.outFrame,
                  volume: reqShot.nativeSpeech.volume,
                },
              };
            }
            return sp;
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
            ...(shot.nativeSpeech
              ? {
                  nativeSpeech: {
                    speakerId: shot.nativeSpeech.speakerId,
                    text: shot.nativeSpeech.text,
                    fromFrame: shot.nativeSpeech.fromFrame ?? shot.inFrame,
                    toFrame: shot.nativeSpeech.toFrame ?? shot.outFrame,
                    volume: shot.nativeSpeech.volume,
                  },
                }
              : {}),
          });
          runningStart += duration;
        }

        const narrationPlacements = [];
        for (let i = 0; i < req.narration.length; i++) {
          const n = req.narration[i]!;
          const cueKey = `cue_${i}`;
          const stagedFile = narrationMediaMap[cueKey];
          let durationFrames = 30;
          if (stagedFile) {
            const sec = await probeAudioDurationSeconds(path.join(publicDir, stagedFile));
            durationFrames = Math.max(1, Math.round(sec * req.fps));
          }
          narrationPlacements.push({
            cueId: cueKey,
            digest: n.digest,
            startFrame: n.startFrame,
            durationInFrames: durationFrames,
            endFrame: n.startFrame + durationFrames,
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
        captions,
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

      // -----------------------------------------------------------------------
      // Step 6b: Conform Delivery Mix
      // -----------------------------------------------------------------------
      let deliveryPath = finalOutputPath;
      if (this.options.deliveryLoudness) {
        deliveryPath = await conformDeliveryLoudness(
          finalOutputPath,
          path.join(outputDir, "final-conformed.mp4"),
          this.options.deliveryLoudness,
        );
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
      };
    } finally {
      // Clean up scratch files
      await fs.rm(sessionDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}
