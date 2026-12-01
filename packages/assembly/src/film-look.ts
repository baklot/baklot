/**
 * Film look, applied once over a finished cut.
 *
 * A video model either boils grain baked into its frames or smooths it away
 * shot by shot, so a production that wants grain lays it down here, uniformly,
 * after the shots are cut together. The same pass adds a faint gate weave, the
 * slow float of a print riding through a projector gate, so the lettering and
 * the paintings move together the way they would on one strip of film.
 *
 * Grain is fresh, independent noise every frame (nothing slides, so it cannot
 * crawl), clumped slightly with a gaussian, and blended into luma through an
 * overlay so it is strongest in the midtones and fades out toward black and
 * white, as it does on film. The encode is tuned for grain so the encoder's
 * motion compensation does not smear it into blotches that swim (boil).
 */

import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { copyFile, mkdtemp, realpath, rename, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { runToolCommand, stageJobInput } from "../../bridge/src/tool-command.ts";
import { loadStudioToolRegistry } from "../../pipeline/src/hosted/studio/tools.ts";

/** What a declared command reported: its exit code and its output as text. */
export interface CommandRun {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

const decoder = new TextDecoder();

async function sha256(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return `sha256:${hash.digest("hex")}`;
}

/**
 * The private job directory one call to the assembler's declared commands runs in (L-EDIT 4.8, CARRY 150).
 * A file a command reads is staged in the job as its own file under a fixed name and bound to its digest, and the runner checks
 * that digest before any command reads it. A command's output is written in the job and then moved to its
 * destination. It lives here, not in assemble.ts, because assemble.ts imports this module.
 */
export class AssemblyJob {
  private readonly bound = new Map<string, { readonly path: string; readonly digest: string }>();
  private unreadable: string | null = null;

  private constructor(readonly directory: string) { }

  static async open(): Promise<AssemblyJob> {
    return new AssemblyJob(await mkdtemp(join(tmpdir(), "assembly-job-")));
  }

  /**
   * Binds a caller's file under `name`. A file that cannot be read fails the next command with the reason, as a tool
   * reported an unreadable input before the command runner existed.
   */
  async bind(source: string, name: string): Promise<string> {
    try {
      const path = join(this.directory, name);
      const real = await realpath(source);
      // On macOS a hard link here can resolve to the source's path, which the runner refuses as outside the job directory.
      await stageJobInput(real, path);
      this.bound.set(name, { path, digest: await sha256(path) });
    } catch (error) {
      // A missing source fails the way ffprobe and ffmpeg report it, so the text is the same whichever tool would read it.
      this.unreadable ??= (error as NodeJS.ErrnoException).code === "ENOENT" ? `${source}: No such file or directory\n` : error instanceof Error ? error.message : String(error);
    }
    return name;
  }

  /** Runs one declared command on the job's bound files. */
  async run(tool: "ffmpeg" | "ffprobe", id: string, params: Readonly<Record<string, string | number>>): Promise<CommandRun> {
    if (this.unreadable !== null) return { exitCode: 1, stdout: "", stderr: this.unreadable };
    const result = await runToolCommand(loadStudioToolRegistry(), tool, id, params, {
      directory: this.directory,
      resolveInput: async (name) => this.bound.get(name) ?? null,
    });
    return { exitCode: result.exitCode, stdout: decoder.decode(result.stdout), stderr: decoder.decode(result.stderr) };
  }

  /** Moves the command's output to `destination`, replacing it. Nothing moves when the command wrote nothing. */
  async publish(name: string, destination: string): Promise<void> {
    const from = join(this.directory, name);
    if (!(await stat(from).then(() => true, () => false))) return;
    try {
      await rename(from, destination);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
      await copyFile(from, destination);
      await rm(from, { force: true });
    }
  }

  async close(): Promise<void> {
    await rm(this.directory, { recursive: true, force: true });
  }
}

/** The name a job writes its output under: `output` with the destination's extension, so ffmpeg picks the same muxer. */
export function jobOutputName(destination: string): string {
  return `output${extname(destination)}`;
}

export interface FilmLookOptions {
  /** Grain strength on ffmpeg's noise scale (0-100), before the clump blur. */
  readonly grainStrength: number;
  /** Clump size of a grain: gaussian sigma, in pixels, on the noise plate. */
  readonly grainSigma: number;
  /** Fixed seed, so a re-render lays down the same grain. */
  readonly grainSeed: number;
  /** Peak gate weave in pixels. Faint is under one pixel. */
  readonly weavePx: { readonly x: number; readonly y: number };
  /** x264 constant rate factor for the graded picture. */
  readonly crf: number;
}

export interface FilmLookRequest {
  readonly inputPath: string;
  readonly outputPath: string;
  readonly fps: number;
  readonly frames: number;
  readonly width: number;
  readonly height: number;
  readonly look: FilmLookOptions;
}

/**
 * Weave as a sum of three sines with incommensurate periods (in frames), so
 * the float never visibly repeats inside a short. Amplitudes sum to 1 and are
 * scaled by the requested peak.
 */
const WEAVE_X = [
  { amp: 0.55, period: 53, phase: 0.7 },
  { amp: 0.3, period: 23.7, phase: 2.1 },
  { amp: 0.15, period: 7.3, phase: 0 },
] as const;
const WEAVE_Y = [
  { amp: 0.55, period: 61, phase: 1.3 },
  { amp: 0.3, period: 19.1, phase: 0.4 },
  { amp: 0.15, period: 5.9, phase: 1.7 },
] as const;

function weaveExpression(
  terms: readonly { readonly amp: number; readonly period: number; readonly phase: number }[],
  peakPx: number,
): string {
  const sum = terms
    .map((t) => `${(t.amp * peakPx).toFixed(4)}*sin(2*PI*in/${t.period}+${t.phase})`)
    .join("+");
  return `(${sum})`;
}

/**
 * Pads the look's graph reads from and writes to. The defaults are the two
 * inputs of a single ffmpeg run; a proof that chains two copies of the look in
 * one graph names its own, and each copy's working pads are named after its
 * output so they cannot collide.
 */
export interface FilmLookPads {
  /** The cut to grade. */
  readonly input: string;
  /** The flat mid-grey plate the grain grows on. */
  readonly plate: string;
  /** The graded picture. */
  readonly output: string;
}

const FIRST_INPUTS: FilmLookPads = { input: "0:v", plate: "1:v", output: "v" };

/**
 * The ffmpeg filter graph for the look. Input 0 is the cut, input 1 a flat
 * mid-grey plate the grain is grown on, unless `pads` names others. Exposed
 * so a proof can run the exact graph over a grey card and measure the grain
 * it lays down.
 */
export function filmLookFilterGraph(
  req: Omit<FilmLookRequest, "inputPath" | "outputPath">,
  pads: FilmLookPads = FIRST_INPUTS,
): string {
  const { look, fps } = req;
  const dx = weaveExpression(WEAVE_X, look.weavePx.x);
  const dy = weaveExpression(WEAVE_Y, look.weavePx.y);
  // The source window is inset past the largest excursion so the frame edge
  // never shows; the picture is resampled every frame, so its sharpness does
  // not pulse between whole-pixel and half-pixel offsets.
  const mx = Math.ceil(look.weavePx.x) + 2;
  const my = Math.ceil(look.weavePx.y) + 2;
  const weave = [
    `perspective=x0='${mx}+${dx}':y0='${my}+${dy}'`,
    `x1='W-${mx}+${dx}':y1='${my}+${dy}'`,
    `x2='${mx}+${dx}':y2='H-${my}+${dy}'`,
    `x3='W-${mx}+${dx}':y3='H-${my}+${dy}'`,
    "interpolation=cubic:eval=frame",
  ].join(":");
  const woven = `${pads.output}_woven`;
  const grain = `${pads.output}_grain`;
  return [
    // Re-stamp by index: every rendered frame keeps its place, exactly CFR.
    `[${pads.input}]setpts=N/(${fps}*TB),format=yuv420p,${weave}[${woven}]`,
    `[${pads.plate}]noise=c0s=${look.grainStrength}:c0f=t:all_seed=${look.grainSeed},gblur=sigma=${look.grainSigma}:steps=2[${grain}]`,
    `[${woven}][${grain}]blend=c0_mode=overlay:c1_mode=normal:c2_mode=normal,format=yuv420p[${pads.output}]`,
  ].join(";");
}

/** The lavfi source of the grey plate the grain grows on, matching the cut. */
export function grainPlateSource(req: Pick<FilmLookRequest, "fps" | "frames" | "width" | "height">): string {
  const seconds = (req.frames + 2) / req.fps;
  return `color=c=0x808080:s=${req.width}x${req.height}:r=${req.fps}:d=${seconds.toFixed(4)},format=yuv420p`;
}

/** Arguments for the grey plate the grain grows on, matching the cut. */
export function grainPlateInput(req: Pick<FilmLookRequest, "fps" | "frames" | "width" | "height">): string[] {
  return ["-f", "lavfi", "-i", grainPlateSource(req)];
}

/** x264 settings for a grained picture. */
export function grainEncodeArgs(look: FilmLookOptions, fps: number, frames: number): string[] {
  return [
    "-c:v",
    "libx264",
    "-preset",
    "slow",
    "-tune",
    "grain",
    "-crf",
    String(look.crf),
    "-pix_fmt",
    "yuv420p",
    "-profile:v",
    "high",
    "-colorspace",
    "bt709",
    "-color_primaries",
    "bt709",
    "-color_trc",
    "bt709",
    "-fps_mode",
    "cfr",
    "-r",
    String(fps),
    "-frames:v",
    String(frames),
  ];
}

/**
 * Grain and weave the whole cut once. Audio is carried across untouched.
 * Throws on any ffmpeg failure; the caller verifies the frame count.
 */
export async function applyFilmLook(req: FilmLookRequest): Promise<void> {
  const job = await AssemblyJob.open();
  const output = jobOutputName(req.outputPath);
  try {
    const input = await job.bind(req.inputPath, "input");
    const run = await job.run("ffmpeg", "assembly-film-look", {
      input,
      plate: grainPlateSource(req),
      graph: filmLookFilterGraph(req),
      crf: req.look.crf,
      fps: req.fps,
      frames: req.frames,
      output,
    });
    if (run.exitCode !== 0) throw new Error(`film look pass failed: ${run.stderr}`);
  } finally {
    await job.publish(output, req.outputPath);
    await job.close();
  }
}
