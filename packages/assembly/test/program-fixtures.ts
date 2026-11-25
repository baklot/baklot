import { createHash } from "node:crypto";
import { copyFileSync, mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadStudioToolRegistry } from "../../pipeline/src/hosted/studio/tools.ts";
import { runToolCommand } from "../../bridge/src/tool-command.ts";
import { localInputName, type ProgramRunner } from "../src/program/index.ts";

export const W = 320, H = 180, FPS = 30;

/** One private job directory per test, created with mode 0700 as the worker creates its own. */
export function jobDirectory(): string {
  return mkdtempSync(join(tmpdir(), "l-edit-program-"));
}

export function ffmpeg(args: readonly string[]): void {
  const run = Bun.spawnSync(["ffmpeg", "-nostdin", "-y", "-v", "error", ...args], { stdout: "pipe", stderr: "pipe" });
  if (run.exitCode !== 0) throw new Error(`ffmpeg ${args.join(" ")} exited ${run.exitCode}: ${run.stderr.toString()}`);
}

export function sha256File(path: string): string {
  return `sha256:${createHash("sha256").update(readFileSync(path)).digest("hex")}`;
}

/** A take whose every frame n has luma `base + step * (n mod period)`: the frame number is readable from the picture. */
export function signatureTake(path: string, seconds: number, base: number, step: number, period: number): void {
  ffmpeg([
    "-f", "lavfi", "-i", `color=c=black:s=${W}x${H}:r=${FPS}:d=${seconds}`,
    "-vf", `geq=lum='${base}+${step}*mod(N\\,${period})':cb=128:cr=128,format=yuv420p`,
    "-c:v", "libx264", "-crf", "12", "-pix_fmt", "yuv420p", path,
  ]);
}

/** A take of one constant luma: the dissolve tests compare a blend against its two ends. */
export function flatTake(path: string, seconds: number, luma: number): void {
  ffmpeg([
    "-f", "lavfi", "-i", `color=c=black:s=${W}x${H}:r=${FPS}:d=${seconds}`,
    "-vf", `geq=lum='${luma}':cb=128:cr=128,format=yuv420p`,
    "-c:v", "libx264", "-crf", "12", "-pix_fmt", "yuv420p", path,
  ]);
}

/** A sound: a sine tone at `hz` and `db` below full scale, `seconds` long, as 48 kHz stereo WAV. */
export function toneWav(path: string, seconds: number, hz: number, db: number): void {
  ffmpeg([
    "-f", "lavfi", "-i", `sine=frequency=${hz}:sample_rate=48000:duration=${seconds}`,
    "-af", `volume=${db}dB`, "-ac", "2", "-ar", "48000", "-c:a", "pcm_s16le", path,
  ]);
}

export function silenceWav(path: string, seconds: number): void {
  ffmpeg(["-f", "lavfi", "-i", `anullsrc=channel_layout=stereo:sample_rate=48000:duration=${seconds}`, "-c:a", "pcm_s16le", path]);
}

/** Places a file in the job directory under its digest's local name, and describes it as the plan's input. */
export function stage(dir: string, path: string, mediaType: string): { readonly digest: string; readonly mediaType: string; readonly bytes: number } {
  const digest = sha256File(path);
  const bytes = statSync(path).size;
  copyFileSync(path, join(dir, localInputName(digest)));
  return { digest, mediaType, bytes };
}

/** The renderer's runner in tests: every process goes through the declared-command path the worker uses. */
export const registry = loadStudioToolRegistry();
export const runner: ProgramRunner = (tool, id, params, workspace) => runToolCommand(registry, tool, id, params, workspace);

/** Decodes the picture to 8-bit luma and returns the mean of the centre block of each requested frame. */
export function centreLuma(path: string, frames: readonly number[]): number[] {
  const decoded = Bun.spawnSync(["ffmpeg", "-nostdin", "-v", "error", "-i", path, "-f", "rawvideo", "-pix_fmt", "gray", "-"], { stdout: "pipe", stderr: "pipe" });
  if (decoded.exitCode !== 0) throw new Error(`decode failed: ${decoded.stderr.toString()}`);
  const luma = decoded.stdout;
  const size = W * H;
  return frames.map((frame) => {
    let total = 0, count = 0;
    for (let y = 72; y < 108; y++) {
      for (let x = 128; x < 192; x++) {
        total += luma[frame * size + y * W + x]!;
        count++;
      }
    }
    return total / count;
  });
}

/** The whole picture's luma bytes for each frame: used where a frame's full content is compared. */
export function frameCount(path: string): number {
  const decoded = Bun.spawnSync(["ffmpeg", "-nostdin", "-v", "error", "-i", path, "-f", "rawvideo", "-pix_fmt", "gray", "-"], { stdout: "pipe", stderr: "pipe" });
  return decoded.stdout.length / (W * H);
}
