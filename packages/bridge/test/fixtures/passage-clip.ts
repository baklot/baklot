import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * The clip the passage still is cut from: ffmpeg's own lavfi `color` source, 64 by 36 at 24 frames a second, 20 frames, whose luma
 * rises 12 steps a frame (frame n is flat grey 12 * n). Every frame is a different grey, so the frame a still was cut from is read
 * back off the still itself. No file is committed: this expression is the record, and it makes the same pictures for any ffmpeg.
 */
export const PASSAGE_CLIP = { width: 64, height: 36, fps: 24, frames: 20, step: 12 } as const;

export const passageClipArgv = (output: string): string[] => [
  "ffmpeg", "-nostdin", "-v", "error", "-y", "-f", "lavfi", "-i", `color=c=black:s=${PASSAGE_CLIP.width}x${PASSAGE_CLIP.height}:r=${PASSAGE_CLIP.fps}`,
  "-vf", `format=yuv420p,geq=lum='clip(${PASSAGE_CLIP.step}*N,0,255)':cb=128:cr=128`, "-frames:v", String(PASSAGE_CLIP.frames),
  "-c:v", "libx264", "-preset", "veryfast", "-crf", "12", "-pix_fmt", "yuv420p", "-movflags", "+faststart", "-an", output,
];

/** The clip's bytes, made by ffmpeg in a scratch directory that is removed again. */
export function passageClip(): Buffer {
  const directory = mkdtempSync(join(tmpdir(), "passage-clip-"));
  try {
    const result = Bun.spawnSync(passageClipArgv(join(directory, "take.mp4")), { stdout: "pipe", stderr: "pipe" });
    if (result.exitCode !== 0) throw new Error(`ffmpeg could not make the passage clip: ${result.stderr.toString().slice(-400)}`);
    return readFileSync(join(directory, "take.mp4"));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

/**
 * The clip that follows `passageClip` in a stitched passage: the segment after starts on the last frame of the one before, so its first
 * frame is flat grey 12 * (frames - 1) and it keeps rising from there (clamped at white). Joined to `passageClip` it has no visible cut.
 */
export function passageFollowClip(): Buffer {
  const directory = mkdtempSync(join(tmpdir(), "passage-follow-"));
  try {
    const start = PASSAGE_CLIP.step * (PASSAGE_CLIP.frames - 1);
    const argv = passageClipArgv(join(directory, "take.mp4"));
    const filter = argv.indexOf("-vf") + 1;
    argv[filter] = `format=yuv420p,geq=lum='clip(${start}+${PASSAGE_CLIP.step}*N,0,255)':cb=128:cr=128`;
    const result = Bun.spawnSync(argv, { stdout: "pipe", stderr: "pipe" });
    if (result.exitCode !== 0) throw new Error(`ffmpeg could not make the follow clip: ${result.stderr.toString().slice(-400)}`);
    return readFileSync(join(directory, "take.mp4"));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

/** The grey of the one frame a still holds: its luma, read back by scaling the picture to a single pixel. */
export function stillLuma(path: string): number {
  const result = Bun.spawnSync(["ffmpeg", "-nostdin", "-v", "error", "-i", path, "-vf", "scale=1:1:flags=area,format=gray", "-frames:v", "1", "-f", "rawvideo", "-"], { stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0 || result.stdout.length !== 1) throw new Error(`ffmpeg could not read the still: ${result.stderr.toString().slice(-400)}`);
  return result.stdout[0]!;
}
