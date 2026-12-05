import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { deliveryConformFilter } from "../assemble.ts";
import { validateStudioProgramPlan, type StudioProgramOutcome, type StudioProgramPlan } from "../../../core/src/studio/program-render.ts";
import { createProgramTimelineArchive } from "./archive.ts";
import { joinGraph, pieceGraph, titlesGraph, type JoinGraphKind, type PictureFilter, type TitleSpec } from "./picture.ts";
import { linearGainGraph, soundMixGraph, type SoundKind, type SoundMixInput, type SoundPlacement } from "./sound.ts";
import { joinFrames, parseAstatsPeak, parseEbur128, parseProbe, parseScdet, parseSignalstats, parseSilences, summarizeJoins, type ProbeFacts } from "./measure.ts";
import { gopFor, PROGRAM_PICTURE_PROFILES, timescaleFor, type PictureEncode } from "./profiles.ts";

/**
 * The editorial renderer (L-EDIT 5.4). It works in a private job directory where the caller has placed each input
 * under `localInputName(digest)`. Every process is a declared command, run through `run`: `runToolCommand` in the
 * worker and in the local stack. Each input's bytes are verified against its digest before any command reads it.
 */

export interface ProgramFonts { readonly serif: string; readonly sans: string }

export interface ProgramWorkspace {
  readonly directory: string;
  readonly resolveInput: (name: string) => Promise<{ readonly path: string; readonly digest: string; readonly mediaType?: string } | null>;
  readonly deadlineMs?: number;
}

export interface ProgramRunResult {
  readonly stdout: Buffer;
  readonly stderr: Buffer;
  readonly exitCode: number;
  readonly argv: readonly string[];
}

export type ProgramRunner = (
  tool: "ffmpeg" | "ffprobe",
  commandId: string,
  params: Readonly<Record<string, string | number>>,
  workspace: ProgramWorkspace,
) => Promise<ProgramRunResult>;

export interface RenderOptions {
  readonly directory: string;
  readonly fonts: ProgramFonts;
  readonly run: ProgramRunner;
  /** The version of the ffmpeg the commands run, recorded in the outcome. */
  readonly ffmpegVersion: string;
}

export interface RenderedFile {
  readonly name: "program" | "preview" | "audio" | "text-free" | "archive";
  readonly path: string;
  readonly digest: string;
  readonly bytes: number;
  readonly mediaType: string;
}

export interface ProgramRender {
  readonly outcome: StudioProgramOutcome;
  readonly files: readonly RenderedFile[];
}

type Reason = NonNullable<StudioProgramOutcome["reason"]>;
type Measurement = StudioProgramOutcome["measurements"][number];
type Run = (tool: "ffmpeg" | "ffprobe", id: string, params: Readonly<Record<string, string | number>>) => Promise<ProgramRunResult>;
type Register = (name: string, mediaType: string) => Promise<void>;
type WriteText = (name: string, text: string) => Promise<void>;

class Refusal extends Error {
  constructor(readonly reason: Reason, detail: string) {
    super(detail);
  }
}

/** The local name an input takes in the job directory: its digest's hex, so no caller text becomes a file name. */
export function localInputName(digest: string): string {
  if (!/^sha256:[0-9a-f]{64}$/.test(digest)) throw new Refusal("invalid_plan", "an input digest is not sha256");
  return `in-${digest.slice("sha256:".length)}`;
}

async function hashFile(path: string): Promise<{ readonly digest: string; readonly bytes: number }> {
  const hash = createHash("sha256");
  let bytes = 0;
  for await (const chunk of createReadStream(path)) {
    hash.update(chunk as Buffer);
    bytes += (chunk as Buffer).length;
  }
  return { digest: `sha256:${hash.digest("hex")}`, bytes };
}

function excerpt(bytes: Buffer): string {
  return bytes.toString("utf8").replace(/[\x00-\x1f\x7f]/g, " ").slice(-300).trim();
}

const seconds = (frames: number, fps: number): string => (frames / fps).toFixed(6);

function refused(reason: Reason, detail: string, started: number, options: RenderOptions): ProgramRender {
  return {
    outcome: {
      schemaVersion: 1, status: "refused", reason, detail: detail.slice(0, 500),
      outputs: [], facts: null, measurements: [], probes: [], silences: [],
      tool: { name: "ffmpeg", version: options.ffmpegVersion }, wallMs: Date.now() - started,
    },
    files: [],
  };
}

/** Renders one plan. Returns the outcome and the files to store; the caller verifies and stores them. */
export async function renderProgram(input: StudioProgramPlan, options: RenderOptions): Promise<ProgramRender> {
  const started = Date.now();
  const checked = validateStudioProgramPlan(input);
  if (!checked.valid) return refused("invalid_plan", `the plan is not valid: ${JSON.stringify(checked.failures).slice(0, 300)}`, started, options);
  const plan = checked.value;
  const registry = new Map<string, { readonly path: string; readonly digest: string; readonly mediaType: string }>();
  const workspace: ProgramWorkspace = { directory: options.directory, resolveInput: async (name) => registry.get(name) ?? null };
  const directory = options.directory;
  const measurements: Measurement[] = [];
  let gradeStep = 0;
  const run: Run = async (tool, id, params) => {
    const result = await options.run(tool, id, params, workspace);
    if (result.exitCode !== 0) {
      const message = excerpt(result.stderr);
      throw new Refusal(/timed out/.test(message) ? "timeout" : "render_failed", `${id} exited ${result.exitCode}: ${message}`);
    }
    if (plan.kind === "graded" && id === "l-edit-picture-piece" && typeof params.input === "string") {
      const source = registry.get(params.input);
      if (!source) throw new Refusal("input_mismatch", "the graded picture source is missing");
      measurements.push({ id: `technique-grade-${++gradeStep}`,
        command: id, argv: [...result.argv], input: source.digest, values: { output: String(params.output) } });
    }
    if (plan.kind === "mix" && id === "l-edit-sound-mix" && (params.output === "sound.wav" || params.output === "sound-pass.wav")
      && plan.sound !== null && !("program" in plan.sound)) {
      const score = plan.sound.placements.find((item) => item.kind === "score");
      if (score) measurements.push({ id: `technique-music-${params.output === "sound.wav" ? "final" : "pass"}`,
        command: id, argv: [...result.argv], input: score.input, values: { output: String(params.output) } });
    }
    return result;
  };
  const register: Register = async (name, mediaType) => {
    registry.set(name, { path: join(directory, name), digest: (await hashFile(join(directory, name))).digest, mediaType });
  };
  const writeText: WriteText = async (name, text) => {
    await writeFile(join(directory, name), text, "utf8");
    await register(name, "text/plain");
  };
  const nameOf = (digest: string): string => {
    const name = localInputName(digest);
    if (!registry.has(name)) throw new Refusal("invalid_plan", "a named digest is not an input of the plan");
    return name;
  };
  const files: RenderedFile[] = [];
  try {
    for (const item of plan.inputs) {
      const name = localInputName(item.digest);
      const path = join(directory, name);
      const size = await stat(path).catch(() => null);
      if (size === null || size.size !== item.bytes) throw new Refusal("input_mismatch", `input ${item.digest} is missing or has the wrong size`);
      if ((await hashFile(path)).digest !== item.digest) throw new Refusal("input_mismatch", `input ${item.digest} does not match its digest`);
      registry.set(name, { path, digest: item.digest, mediaType: item.mediaType });
    }
    if ((plan.picture?.titles.length ?? 0) > 0) {
      const filters = await run("ffmpeg", "l-edit-filters", {});
      if (!/^\s*[A-Z.]{2,3}\s+drawtext\b/m.test(filters.stdout.toString("utf8"))) {
        throw new Refusal("render_failed", "this machine's ffmpeg has no drawtext filter");
      }
    }
    const probes: StudioProgramOutcome["probes"][number][] = [];
    for (const digest of plan.measure.probe) {
      const measured = await run("ffprobe", "l-edit-probe", { input: nameOf(digest) });
      const facts = parseProbe(measured.stdout.toString("utf8"));
      probes.push({ digest, frames: facts.frames, rate: facts.rate, durationSeconds: facts.durationSeconds, width: facts.width, height: facts.height, audio: facts.audio });
      measurements.push({ id: "probe", command: "l-edit-probe", argv: [...measured.argv], input: digest, values: { ...facts } });
    }
    const silences: StudioProgramOutcome["silences"][number][] = [];
    for (const digest of plan.measure.pauses) {
      const result = await run("ffmpeg", "l-edit-silencedetect", { input: nameOf(digest) });
      silences.push({ digest, spans: parseSilences(result.stderr.toString("utf8")).map((span) => ({ start: span.start, end: span.end })) });
    }
    let picture: { readonly joined: string; readonly titled: string | null; readonly frames: number } | null = null;
    if (plan.picture !== null) {
      if (plan.width === null || plan.height === null) throw new Refusal("invalid_plan", "a picture needs its frame size");
      const encode = PROGRAM_PICTURE_PROFILES[plan.profile === "finished-v1" ? "finished-v1" : "cut-v1"];
      picture = await buildPicture(plan, { width: plan.width, height: plan.height, encode }, { run, register, writeText, nameOf, fonts: options.fonts });
    }
    const soundFile = plan.sound === null ? null : await buildSound(plan, { run, register, writeText, nameOf });
    const bitrate = plan.profile === "finished-v1" ? "320k" : "256k";
    const outputs: { readonly name: RenderedFile["name"]; readonly file: string; readonly mediaType: string }[] = [];
    if (soundFile !== null && (plan.kind === "cut" || plan.kind === "mix" || plan.kind === "finished")) {
      await run("ffmpeg", "l-edit-audio-copy", { input: soundFile, bitrate, output: "audio.m4a" });
      await register("audio.m4a", "audio/mp4");
      outputs.push({ name: "audio", file: "audio.m4a", mediaType: "audio/mp4" });
    }
    const shown = picture === null ? null : picture.titled ?? picture.joined;
    if (plan.kind === "mix") {
      if (soundFile === null) throw new Refusal("invalid_plan", "a mix needs its sound");
      outputs.push({ name: "program", file: soundFile, mediaType: "audio/wav" });
      if (shown !== null) {
        await mux("preview.mp4", shown, soundFile, bitrate, run, register);
        outputs.push({ name: "preview", file: "preview.mp4", mediaType: "video/mp4" });
      }
    } else if (shown === null && plan.kind === "cut" && soundFile !== null) {
      // A sound-only cut has no picture to carry its sound: the mixed WAV is the program.
      outputs.push({ name: "program", file: soundFile, mediaType: "audio/wav" });
    } else if (shown !== null) {
      if (soundFile !== null) {
        await mux("program.mp4", shown, soundFile, bitrate, run, register);
        outputs.push({ name: "program", file: "program.mp4", mediaType: "video/mp4" });
      } else {
        outputs.push({ name: "program", file: shown, mediaType: "video/mp4" });
      }
      if (plan.textFree) {
        const untitled = picture!.joined;
        if (soundFile !== null) {
          await mux("text-free.mp4", untitled, soundFile, bitrate, run, register);
          outputs.push({ name: "text-free", file: "text-free.mp4", mediaType: "video/mp4" });
        } else {
          outputs.push({ name: "text-free", file: untitled, mediaType: "video/mp4" });
        }
      }
    }
    let facts: StudioProgramOutcome["facts"] = null;
    const program = outputs.find((output) => output.name === "program");
    if (program !== undefined) {
      const measured = await run("ffprobe", "l-edit-probe", { input: program.file });
      const probe = parseProbe(measured.stdout.toString("utf8"));
      const frames = probe.frames ?? Math.round(probe.durationSeconds * plan.fps);
      if (plan.frames !== null && frames !== plan.frames) {
        throw new Refusal(frames < plan.frames ? "short_source" : "render_failed", `the program has ${frames} frames, not ${plan.frames}`);
      }
      facts = {
        frames, fps: probe.rate ?? plan.fps, width: probe.width, height: probe.height,
        videoCodec: probe.videoCodec, audioCodec: probe.audioCodec, sampleRate: probe.sampleRate, channels: probe.channels,
      };
      if (plan.measure.frames) measurements.push({ id: "frames", command: "l-edit-probe", argv: [...measured.argv],
        input: (await hashFile(join(directory, program.file))).digest, values: { ...facts } });
    }
    if (plan.measure.loudness && soundFile !== null) {
      const result = await run("ffmpeg", "l-edit-ebur128", { input: soundFile });
      const values = parseEbur128(result.stderr.toString("utf8"));
      if (values === null) throw new Refusal("render_failed", "the loudness summary was not printed");
      measurements.push({ id: "loudness", command: "l-edit-ebur128", argv: [...result.argv], input: (await hashFile(join(directory, soundFile))).digest, values: { ...values } });
    }
    if (plan.measure.levels && picture !== null) {
      const result = await run("ffmpeg", "l-edit-signalstats", { input: picture.joined });
      const values = parseSignalstats(result.stderr.toString("utf8"));
      if (values === null) throw new Refusal("render_failed", "the levels were not printed");
      measurements.push({ id: "levels", command: "l-edit-signalstats", argv: [...result.argv], input: (await hashFile(join(directory, picture.joined))).digest, values: { ...values } });
    }
    if (plan.measure.joins && picture !== null) {
      const result = await run("ffmpeg", "l-edit-scdet", { input: picture.joined });
      const scores = parseScdet(result.stdout.toString("utf8"), picture.frames);
      if (scores === null) throw new Refusal("render_failed", `the scene scores do not hold one score per frame of the joined picture, ${picture.frames} frames`);
      const summary = summarizeJoins(scores, joinFrames(plan.picture ?? { items: [], joins: [] }));
      if (summary === null) throw new Refusal("render_failed", "the scene scores do not cover every join");
      measurements.push({ id: "joins", command: "l-edit-scdet", argv: [...result.argv], input: (await hashFile(join(directory, picture.joined))).digest, values: summary });
    }
    for (const span of plan.measure.spans) {
      const source = span.of === "program" ? soundFile ?? program?.file ?? null : nameOf(span.of);
      if (source === null) throw new Refusal("invalid_plan", `span ${span.id} has no sound to measure`);
      const result = await run("ffmpeg", "l-edit-astats", {
        start: seconds(span.startFrame, plan.fps), duration: seconds(span.durationInFrames, plan.fps), input: source,
      });
      const peak = parseAstatsPeak(result.stderr.toString("utf8"));
      measurements.push({ id: span.id, command: "l-edit-astats", argv: [...result.argv], input: (await hashFile(join(directory, source))).digest, values: { peakDb: peak === Number.NEGATIVE_INFINITY ? "-inf" : peak } });
    }
    if (plan.measure.stems && plan.sound !== null && !("program" in plan.sound)) {
      await measureStems(plan, { run, register, writeText, nameOf }, directory, measurements);
    }
    if (plan.archive !== null) {
      if (plan.kind !== "finished") throw new Refusal("invalid_plan", "only a finished render creates a timeline archive");
      await createProgramTimelineArchive({
        timeline: await readFile(join(directory, nameOf(plan.archive.timeline)), "utf8"), timelineDigest: plan.archive.timeline,
        media: plan.inputs.filter((item) => item.digest !== plan.archive!.timeline).map((item) => ({
          digest: item.digest, path: join(directory, nameOf(item.digest)),
        })),
        output: join(directory, "finished.otioz"),
      });
      outputs.push({ name: "archive", file: "finished.otioz", mediaType: "application/zip" });
    }
    for (const output of outputs) {
      const measured = await hashFile(join(directory, output.file));
      files.push({ name: output.name, path: join(directory, output.file), digest: measured.digest, bytes: measured.bytes, mediaType: output.mediaType });
    }
    return {
      outcome: {
        schemaVersion: 1, status: "ok", reason: null, detail: "",
        outputs: files.map((file) => ({ name: file.name, digest: file.digest, bytes: file.bytes, mediaType: file.mediaType })),
        facts, measurements, probes, silences,
        tool: { name: "ffmpeg", version: options.ffmpegVersion }, wallMs: Date.now() - started,
      },
      files,
    };
  } catch (error) {
    if (error instanceof Refusal) return refused(error.reason, error.message, started, options);
    return {
      outcome: {
        schemaVersion: 1, status: "failed", reason: "render_failed", detail: (error instanceof Error ? error.message : String(error)).slice(0, 500),
        outputs: [], facts: null, measurements: [], probes: [], silences: [],
        tool: { name: "ffmpeg", version: options.ffmpegVersion }, wallMs: Date.now() - started,
      },
      files: [],
    };
  }
}

interface PictureContext {
  readonly run: Run;
  readonly register: Register;
  readonly writeText: WriteText;
  readonly nameOf: (digest: string) => string;
  readonly fonts: ProgramFonts;
}

type PictureJoin = NonNullable<StudioProgramPlan["picture"]>["joins"][number];

/** How a join draws: a dissolve, a named effect, or null for a cut. Dissolves and effects overlap their neighbours alike. */
const joinKindOf = (between: PictureJoin | null): JoinGraphKind | null =>
  between === null || between.method === "cut" ? null : between.method === "dissolve" ? "dissolve" : (between.effect ?? null);
const dissolvedFrames = (between: PictureJoin | null): number => joinKindOf(between) === null ? 0 : between!.frames;

/**
 * Cuts every item, makes each dissolve from the handles of its neighbours, joins the pieces in order with the concat
 * demuxer, and draws the titles. A dissolve of F frames takes F frames from each side of the join, so the joined picture
 * holds the items' frames less F for each dissolve. Every piece's frame count is checked, and so is the joined total.
 */
async function buildPicture(
  plan: StudioProgramPlan,
  frame: { readonly width: number; readonly height: number; readonly encode: PictureEncode },
  context: PictureContext,
): Promise<{ readonly joined: string; readonly titled: string | null; readonly frames: number }> {
  const { run, register, writeText, nameOf, fonts } = context;
  const picture = plan.picture!;
  const fps = plan.fps;
  const encode = { preset: frame.encode.preset, crf: frame.encode.crf, gop: gopFor(fps), timescale: timescaleFor(fps) };
  const piece = async (name: string, source: string, startFrame: number, frames: number, grade: PictureFilter | null): Promise<void> => {
    if (frames < 1) throw new Refusal("short_source", `${name} would hold no frames`);
    await writeText(`${name}.graph`, pieceGraph({ width: frame.width, height: frame.height, fps, grade }));
    await run("ffmpeg", "l-edit-picture-piece", {
      start: seconds(startFrame, fps), input: nameOf(source), frames, graph: `${name}.graph`, output: name, ...encode,
    });
    await register(name, "video/mp4");
    const held = (await probeOf(run, name)).frames ?? 0;
    if (held !== frames) throw new Refusal("short_source", `${name} holds ${held} frames, not ${frames}`);
  };
  const order: string[] = [];
  for (const [index, item] of picture.items.entries()) {
    const head = dissolvedFrames(picture.joins[index - 1] ?? null);
    const tail = dissolvedFrames(picture.joins[index] ?? null);
    const name = `piece-${index}.mp4`;
    await piece(name, item.input, item.inFrame + head, item.outFrame - item.inFrame - head - tail, item.grade);
    order.push(name);
    if (tail === 0) continue;
    const next = picture.items[index + 1]!;
    const tailName = `tail-${index}.mp4`, headName = `head-${index + 1}.mp4`, dissolveName = `dissolve-${index}.mp4`;
    await piece(tailName, item.input, item.outFrame - tail, tail, item.grade);
    await piece(headName, next.input, next.inFrame, tail, next.grade);
    await writeText(`${dissolveName}.graph`, joinGraph({ frames: tail, fps, kind: joinKindOf(picture.joins[index]!)! }));
    await run("ffmpeg", "l-edit-picture-dissolve", { a: tailName, b: headName, graph: `${dissolveName}.graph`, output: dissolveName, ...encode });
    await register(dissolveName, "video/mp4");
    const held = (await probeOf(run, dissolveName)).frames ?? 0;
    if (held !== tail) throw new Refusal("short_source", `${dissolveName} holds ${held} frames, not ${tail}`);
    order.push(dissolveName);
  }
  await writeText("picture.list", `${order.map((name) => `file '${name}'`).join("\n")}\n`);
  await run("ffmpeg", "l-edit-picture-join", { list: "picture.list", output: "picture-joined.mp4" });
  await register("picture-joined.mp4", "video/mp4");
  const expected = picture.items.reduce((sum, item) => sum + item.outFrame - item.inFrame, 0) -
    picture.joins.reduce((sum, between) => sum + dissolvedFrames(between), 0);
  const joinedFrames = (await probeOf(run, "picture-joined.mp4")).frames ?? 0;
  if (joinedFrames !== expected) throw new Refusal("render_failed", `the joined picture holds ${joinedFrames} frames, not ${expected}`);
  if (picture.titles.length === 0) return { joined: "picture-joined.mp4", titled: null, frames: joinedFrames };
  const specs: readonly TitleSpec[] = picture.titles;
  const textfiles = specs.map((_, index) => `title-${index}.txt`);
  for (const [index, title] of specs.entries()) await writeText(textfiles[index]!, title.text);
  await writeText("titles.graph", titlesGraph({ titles: specs, fonts, textfiles }));
  await run("ffmpeg", "l-edit-picture-titles", {
    input: "picture-joined.mp4", graph: "titles.graph", output: "picture-titled.mp4",
    preset: encode.preset, crf: encode.crf, gop: encode.gop,
  });
  await register("picture-titled.mp4", "video/mp4");
  return { joined: "picture-joined.mp4", titled: "picture-titled.mp4", frames: joinedFrames };
}

async function probeOf(run: Run, name: string): Promise<ProbeFacts> {
  return parseProbe((await run("ffprobe", "l-edit-probe", { input: name })).stdout.toString("utf8"));
}

interface SoundContext {
  readonly run: Run;
  readonly register: Register;
  readonly writeText: WriteText;
  readonly nameOf: (digest: string) => string;
}

function soundInput(plan: StudioProgramPlan, nameOf: SoundContext["nameOf"]): SoundMixInput {
  const sound = plan.sound;
  if (sound === null || "program" in sound || plan.frames === null) throw new Refusal("invalid_plan", "stem measurement needs placed sound and picture length");
  const placements: SoundPlacement[] = sound.placements.map((placement) => ({
    id: placement.id, kind: placement.kind as SoundKind, file: nameOf(placement.input),
    sourceInFrame: placement.sourceInFrame, startFrame: placement.startFrame, durationInFrames: placement.durationInFrames,
    volume: placement.volume, duckTo: placement.duckTo, fadeInFrames: placement.fadeInFrames,
    fadeOutFrames: placement.fadeOutFrames, loop: placement.loop ?? false,
  }));
  return { placements, silences: sound.silences, duckRampFrames: sound.duckRampFrames, frames: plan.frames, fps: plan.fps, stems: sound.stems };
}

/** Measure the actual stem with the same ducking, fades and silences used in the program. */
async function measureStems(plan: StudioProgramPlan, context: SoundContext, directory: string, measurements: Measurement[]): Promise<void> {
  const input = soundInput(plan, context.nameOf);
  for (const kind of ["voice", "score", "bed", "effect"] as const) {
    if (!input.placements.some((item) => item.kind === kind)) continue;
    const name = `stem-${kind}.wav`, graph = `stem-${kind}.graph`;
    await context.writeText(graph, soundMixGraph(input, null, kind));
    await context.run("ffmpeg", "l-edit-sound-mix", { graph, output: name });
    await context.register(name, "audio/wav");
    const measured = await context.run("ffmpeg", "l-edit-ebur128", { input: name });
    const values = parseEbur128(measured.stderr.toString("utf8"));
    if (values === null) throw new Refusal("render_failed", `the ${kind} stem loudness summary was not printed`);
    measurements.push({ id: `stem-${kind}`, command: "l-edit-ebur128", argv: [...measured.argv],
      input: (await hashFile(join(directory, name))).digest, values: { ...values } });
  }
}

/**
 * Mixes the sound to one WAV file: every placement through the graph, then the loudness rule. A program sound is used as
 * it is. A normalize rule uses the delivery chain; a linear rule measures the mix and applies one gain and a ceiling.
 */
async function buildSound(plan: StudioProgramPlan, context: SoundContext): Promise<string> {
  const { run, register, writeText, nameOf } = context;
  const sound = plan.sound!;
  if ("program" in sound) return nameOf(sound.program);
  const mix = soundInput(plan, nameOf);
  const mixOnce = async (name: string, graph: string): Promise<void> => {
    await writeText(`${name}.graph`, graph);
    await run("ffmpeg", "l-edit-sound-mix", { graph: `${name}.graph`, output: name });
    await register(name, "audio/wav");
  };
  const loudness = sound.loudness;
  if (loudness === null) {
    await mixOnce("sound.wav", soundMixGraph(mix, null));
    return "sound.wav";
  }
  if (loudness.rule === "normalize") {
    const expectation = {
      targetLufs: loudness.targetLufs, toleranceLu: loudness.toleranceLu, maxTruePeakDbfs: loudness.maxTruePeakDbfs,
      maxLoudnessRangeLu: loudness.maxLoudnessRangeLu ?? 50,
    };
    await mixOnce("sound.wav", soundMixGraph(mix, deliveryConformFilter(expectation)));
    return "sound.wav";
  }
  await mixOnce("sound-pass.wav", soundMixGraph(mix, null));
  const measured = parseEbur128((await run("ffmpeg", "l-edit-ebur128", { input: "sound-pass.wav" })).stderr.toString("utf8"));
  if (measured === null) throw new Refusal("render_failed", "the loudness summary was not printed");
  await mixOnce("sound.wav", linearGainGraph({
    file: "sound-pass.wav", gainDb: loudness.targetLufs - measured.integratedLufs, peakDbfs: loudness.maxTruePeakDbfs,
  }));
  return "sound.wav";
}

async function mux(output: string, picture: string, sound: string, bitrate: string, run: Run, register: Register): Promise<void> {
  await run("ffmpeg", "l-edit-mux", { picture, sound, bitrate, output });
  await register(output, "video/mp4");
}
