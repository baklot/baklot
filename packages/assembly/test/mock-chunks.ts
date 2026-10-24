import type { RenderChunk } from "../src/assemble.ts";
import { runFfmpeg } from "./ffmpeg-fixtures.ts";

const SAMPLE_RATE = 48000;

export interface MockChunkOptions {
  readonly fps: number;
  readonly width: number;
  readonly height: number;
  /** A clip looped to fill the chunk. Omit to render a solid color. */
  readonly videoPath?: string | undefined;
  /** Solid color used when `videoPath` is omitted. Defaults to black. */
  readonly color?: string | undefined;
}

/**
 * Writes what a chunk renderer must write, for tests that do not run Remotion:
 * a video-only MPEG-TS of exactly `frameCount` frames and, when the chunk
 * carries audio, a 48 kHz PCM WAV of exactly round(frameCount x 48000 / fps)
 * samples. A copied MP4 is not a valid chunk.
 */
export async function writeMockChunk(chunk: RenderChunk, options: MockChunkOptions): Promise<void> {
  const source = options.videoPath
    ? ["-stream_loop", "-1", "-i", options.videoPath]
    : [
        "-f",
        "lavfi",
        "-i",
        `color=c=${options.color ?? "black"}:size=${options.width}x${options.height}:rate=${options.fps}`,
      ];
  await runFfmpeg([
    ...source,
    "-frames:v",
    String(chunk.frameCount),
    "-an",
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    "-f",
    "mpegts",
    chunk.outputFilePath,
  ]);
  if (chunk.audioOutputFilePath) {
    const samples = Math.round((chunk.frameCount * SAMPLE_RATE) / options.fps);
    await runFfmpeg([
      "-f",
      "lavfi",
      "-i",
      `anullsrc=r=${SAMPLE_RATE}:cl=stereo`,
      "-af",
      `atrim=end_sample=${samples}`,
      "-c:a",
      "pcm_s16le",
      chunk.audioOutputFilePath,
    ]);
  }
}
