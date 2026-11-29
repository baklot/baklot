import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildToolCommand } from "../../bridge/src/tool-command.ts";
import type { ArtifactDigest } from "../../core/src/domain.ts";
import type { StudioProgramPlan } from "../../core/src/studio/program-render.ts";
import { createTimeRange, mediaRelativePath, serializeOtio, verifyTimelineArchive, type OtioTimeline } from "../src/otio/index.ts";
import { renderProgram } from "../src/program/index.ts";
import { titlesGraph } from "../src/program/picture.ts";
import { centreLuma, flatTake, FPS, H, jobDirectory, registry, runner, stage, toneWav, W } from "./program-fixtures.ts";

const fonts = { serif: fileURLToPath(new URL("../../identity/assets/fonts/source-serif-4-latin-opsz-normal.woff2", import.meta.url)), sans: fileURLToPath(new URL("../../identity/assets/fonts/atkinson-hyperlegible-next-latin-wght-normal.woff2", import.meta.url)) };
const measure = { frames: true, loudness: false, stems: false, levels: false, joins: false, spans: [], pauses: [], probe: [] };
const noGrade = { colorbalance: { shadows: { r: 0, g: 0, b: 0 }, midtones: { r: 0, g: 0, b: 0 }, highlights: { r: 0, g: 0, b: 0 } }, eq: { contrast: 1, brightness: 0.05, saturation: 1, gamma: 1 } };
const filterListing = Bun.spawnSync(["ffmpeg", "-hide_banner", "-filters"], { stdout: "pipe", stderr: "pipe" });
const hasDrawtext = filterListing.exitCode === 0 && /^\s*[A-Z.]{2,3}\s+drawtext\b/m.test(filterListing.stdout.toString("utf8"));
if (!hasDrawtext) console.warn("Skipping the real title-render test: this machine's ffmpeg has no drawtext filter.");

describe("finishing render", () => {
  test("title graphs use fixed fonts, literal text files, placement and exclusive frame bounds", () => {
    const graph = titlesGraph({ titles: [{ text: "Do not expand %{localtime}:,;[]", placement: "center", face: "sans", size: "title", fromFrame: 12, toFrame: 37 }],
      fonts: { serif: "/fonts/serif.woff2", sans: "/fonts/sans.woff2" }, textfiles: ["title-0.txt"] });
    expect(graph).toBe("[0:v]drawtext=fontfile=/fonts/sans.woff2:textfile=title-0.txt:expansion=none:fontsize=h/12:fontcolor=white:borderw=2:bordercolor=black:x=(w-text_w)/2:y=(h-text_h)/2:enable='between(n,12,36)',format=yuv420p[v]");
    expect(graph).not.toContain("%{localtime}");
    const other = titlesGraph({ titles: [{ text: "Credit", placement: "lower-third", face: "serif", size: "credit", fromFrame: 0, toFrame: 1 }],
      fonts: { serif: "/fonts/serif.woff2", sans: "/fonts/sans.woff2" }, textfiles: ["title-0.txt"] });
    expect(other).toContain("fontfile=/fonts/serif.woff2:textfile=title-0.txt:expansion=none:fontsize=h/24");
    expect(other).toContain("y=2*h/3-text_h/2:enable='between(n,0,0)'");
  });
  test("the worker image checks drawtext and copies both fonts and their OFL texts", () => {
    const dockerfile = readFileSync(new URL("../../bridge/assembly-worker.Dockerfile", import.meta.url), "utf8");
    expect(dockerfile).toContain("ffmpeg=7:7.1.5-0+deb13u1");
    expect(dockerfile).toContain("ffmpeg -hide_banner -filters | grep -q ' drawtext '");
    expect(dockerfile).toContain("packages/identity/assets/fonts/*.woff2 packages/identity/assets/fonts/OFL-*.txt /opt/l-edit/fonts/");
  });
  test("a titled render refuses clearly before making picture when ffmpeg lacks drawtext", async () => {
    const dir = jobDirectory(), take = join(dir, "take.mp4");
    flatTake(take, 1, 90);
    const input = stage(dir, take, "video/mp4");
    const plan: StudioProgramPlan = { schemaVersion: 1, kind: "titled", profile: "cut-v1", fps: FPS, width: W, height: H, frames: FPS,
      picture: { items: [{ id: "s1", input: input.digest, inFrame: 0, outFrame: FPS, grade: null }], joins: [],
        titles: [{ id: "title", text: "The title", placement: "center", face: "sans", size: "title", fromFrame: 0, toFrame: FPS }] },
      sound: null, textFree: false, measure, archive: null, inputs: [input] };
    const called: string[] = [];
    const result = await renderProgram(plan, { directory: dir, fonts, ffmpegVersion: "test", run: async (_tool, id) => {
      called.push(id);
      return { stdout: Buffer.from(" .. scale V->V Scale picture\\n"), stderr: Buffer.alloc(0), exitCode: 0, argv: ["ffmpeg", "-hide_banner", "-filters"] };
    } });
    expect(result.outcome).toMatchObject({ status: "refused", reason: "render_failed", detail: "this machine's ffmpeg has no drawtext filter" });
    expect(result.files).toEqual([]);
    expect(called).toEqual(["l-edit-filters"]);
  });
  test("the frame and source measurements retain the resolved declared ffprobe argv and input digests", async () => {
    const dir = jobDirectory(), file = join(dir, "take.mp4");
    flatTake(file, 1, 90);
    const source = stage(dir, file, "video/mp4");
    const plan: StudioProgramPlan = { schemaVersion: 1, kind: "cut", profile: "cut-v1", fps: FPS, width: W, height: H, frames: FPS,
      picture: { items: [{ id: "s1", input: source.digest, inFrame: 0, outFrame: FPS, grade: null }], joins: [], titles: [] },
      sound: null, textFree: false, measure: { ...measure, probe: [source.digest] }, archive: null, inputs: [source] };
    const resolved: (readonly string[])[] = [];
    const result = await renderProgram(plan, { directory: dir, fonts, ffmpegVersion: "test", run: async (tool, id, params, workspace) => {
      if (tool === "ffprobe" && id === "l-edit-probe") resolved.push((await buildToolCommand(registry, tool, id, params, workspace)).argv);
      return runner(tool, id, params, workspace);
    } });
    expect(result.outcome.status).toBe("ok");
    const frames = result.outcome.measurements.find((entry) => entry.id === "frames");
    const probe = result.outcome.measurements.find((entry) => entry.id === "probe");
    const program = result.files.find((file) => file.name === "program");
    if (!frames || !probe || !program) throw new Error("the renderer did not record both ffprobe measurements and the program");
    expect(frames.command).toBe("l-edit-probe");
    expect(probe.command).toBe("l-edit-probe");
    expect(frames.input).toBe(program.digest);
    expect(probe?.input).toBe(source.digest);
    expect(resolved).toContainEqual(frames.argv);
    expect(resolved).toContainEqual(probe.argv);
    expect(frames?.values).toMatchObject({ frames: FPS, fps: FPS, width: W, height: H });
  }, 120_000);
  test("measures each populated stem with the declared sound and loudness commands", async () => {
    const dir = jobDirectory(), voice = join(dir, "voice.wav"), music = join(dir, "score.wav");
    toneWav(voice, 2, 440, -12); toneWav(music, 2, 220, -18);
    const inputs = [stage(dir, voice, "audio/wav"), stage(dir, music, "audio/wav")];
    const plan: StudioProgramPlan = { schemaVersion: 1, kind: "mix", profile: "mix-v1", fps: FPS, width: null, height: null, frames: 2 * FPS,
      picture: null, sound: { placements: [
        { id: "v", kind: "voice", input: inputs[0]!.digest, sourceInFrame: 0, startFrame: 0, durationInFrames: 2 * FPS, volume: 1, duckTo: 0.3, fadeInFrames: 0, fadeOutFrames: 0 },
        { id: "m", kind: "score", input: inputs[1]!.digest, sourceInFrame: 0, startFrame: 0, durationInFrames: 2 * FPS, volume: 1, duckTo: null, fadeInFrames: 0, fadeOutFrames: 0 },
      ], silences: [], duckRampFrames: 1, stems: null, loudness: null }, textFree: false, measure: { ...measure, stems: true }, archive: null, inputs };
    const calls: string[] = [];
    const result = await renderProgram(plan, { directory: dir, fonts, ffmpegVersion: "test", run: async (tool, id, params, workspace) => { calls.push(id); return runner(tool, id, params, workspace); } });
    expect(result.outcome.detail).toBe("");
    expect(result.outcome.status).toBe("ok");
    for (const id of ["stem-voice", "stem-score"]) {
      const stem = result.outcome.measurements.find((item) => item.id === id);
      expect(stem?.command).toBe("l-edit-ebur128");
      expect(typeof stem?.values.integratedLufs).toBe("number");
    }
    expect(calls.filter((id) => id === "l-edit-ebur128")).toHaveLength(2);
    const fitted = result.outcome.measurements.find((item) => item.id === "technique-music-final");
    expect(fitted).toMatchObject({ command: "l-edit-sound-mix", input: inputs[1]!.digest });
    expect(fitted?.argv[0]).toBe("ffmpeg");
  }, 120_000);

  test("each graded picture piece records the command that applied its filter", async () => {
    const dir = jobDirectory(), take = join(dir, "grade.mp4");
    flatTake(take, 1, 90);
    const input = stage(dir, take, "video/mp4");
    const plan: StudioProgramPlan = { schemaVersion: 1, kind: "graded", profile: "cut-v1", fps: FPS, width: W, height: H, frames: FPS,
      picture: { items: [{ id: "s1", input: input.digest, inFrame: 0, outFrame: FPS, grade: noGrade }], joins: [], titles: [] },
      sound: null, textFree: false, measure, archive: null, inputs: [input] };
    const result = await renderProgram(plan, { directory: dir, fonts, ffmpegVersion: "test", run: runner });
    expect(result.outcome.status).toBe("ok");
    const applied = result.outcome.measurements.find((item) => item.id === "technique-grade-1");
    expect(applied).toMatchObject({ command: "l-edit-picture-piece", input: input.digest });
    expect(applied?.argv[0]).toBe("ffmpeg");
  }, 120_000);

  test.skipIf(!hasDrawtext)("grades the picture, sets a title, and emits its text-free twin", async () => {
    const dir = jobDirectory(), take = join(dir, "take.mp4");
    flatTake(take, 1, 90);
    const inputs = [stage(dir, take, "video/mp4")];
    const plan: StudioProgramPlan = { schemaVersion: 1, kind: "finished", profile: "finished-v1", fps: FPS, width: W, height: H, frames: FPS,
      picture: { items: [{ id: "s1", input: inputs[0]!.digest, inFrame: 0, outFrame: FPS, grade: noGrade }], joins: [],
        titles: [
          { id: "title", text: "The title", placement: "center", face: "sans", size: "title", fromFrame: 0, toFrame: FPS / 2 },
          { id: "credit", text: "The credit", placement: "center", face: "serif", size: "title", fromFrame: FPS / 2, toFrame: FPS },
        ] },
      sound: null, textFree: true, measure: { ...measure, levels: true }, archive: null, inputs };
    const result = await renderProgram(plan, { directory: dir, fonts, ffmpegVersion: "test", run: runner });
    expect(result.outcome.detail).toBe("");
    expect(result.files.some((file) => file.name === "program")).toBe(true);
    expect(result.files.some((file) => file.name === "text-free")).toBe(true);
    expect(result.outcome.measurements.some((item) => item.id === "levels")).toBe(true);
    const graded = result.files.find((file) => file.name === "text-free")!;
    const titled = result.files.find((file) => file.name === "program")!;
    const textFrames = centreLuma(titled.path, [0, FPS / 2]);
    const cleanFrames = centreLuma(graded.path, [0, FPS / 2]);
    expect(Math.abs(textFrames[0]! - cleanFrames[0]!)).toBeGreaterThan(1);
    expect(Math.abs(textFrames[1]! - cleanFrames[1]!)).toBeGreaterThan(1);
    expect(centreLuma(graded.path, [0])[0]!).toBeGreaterThan(90);
  }, 120_000);

  test("the finished archive preserves two score clips and every referenced source", async () => {
    const dir = jobDirectory(), take = join(dir, "take.mp4"), first = join(dir, "first.wav"), second = join(dir, "second.wav");
    flatTake(take, 1, 90); toneWav(first, 1, 220, -12); toneWav(second, 1, 330, -12);
    const picture = stage(dir, take, "video/mp4"), a = stage(dir, first, "audio/wav"), b = stage(dir, second, "audio/wav");
    const clip = (id: string, role: "shot" | "music", source: typeof picture, mediaType: string) => ({
      OTIO_SCHEMA: "Clip.2" as const, name: id, source_range: createTimeRange(0, FPS, FPS),
      metadata: { backlot: { schemaVersion: 1, role, ...(role === "shot" ? { shotId: id } : {}) } },
      media_references: { DEFAULT_MEDIA: { OTIO_SCHEMA: "ExternalReference.1" as const,
        target_url: mediaRelativePath(source.digest as ArtifactDigest, mediaType), metadata: { backlot: { schemaVersion: 1, mediaType } } } }, active_media_reference_key: "DEFAULT_MEDIA",
    });
    const timeline: OtioTimeline = { OTIO_SCHEMA: "Timeline.1", name: "The cut", metadata: { backlot: { schemaVersion: 1, productionId: "p1", width: W, height: H, fps: FPS, seed: "fixture" } },
      tracks: { OTIO_SCHEMA: "Stack.1", children: [
        { OTIO_SCHEMA: "Track.1", name: "V1", kind: "Video", children: [clip("s1", "shot", picture, "video/mp4")] },
        { OTIO_SCHEMA: "Track.1", name: "A2", kind: "Audio", children: [clip("m1", "music", a, "audio/wav"), clip("m2", "music", b, "audio/wav")] },
      ] } };
    const path = join(dir, "timeline.otio"); writeFileSync(path, serializeOtio(timeline));
    const timelineInput = stage(dir, path, "application/json");
    const plan: StudioProgramPlan = { schemaVersion: 1, kind: "finished", profile: "finished-v1", fps: FPS, width: W, height: H, frames: FPS,
      picture: { items: [{ id: "s1", input: picture.digest, inFrame: 0, outFrame: FPS, grade: null }], joins: [], titles: [] }, sound: null, textFree: true,
      measure: { ...measure, probe: [a.digest, b.digest] }, archive: { timeline: timelineInput.digest }, inputs: [picture, a, b, timelineInput] };
    const result = await renderProgram(plan, { directory: dir, fonts, ffmpegVersion: "test", run: runner });
    expect(result.outcome.detail).toBe("");
    expect(result.outcome.status).toBe("ok");
    const archive = result.files.find((file) => file.name === "archive");
    expect(archive?.mediaType).toBe("application/zip");
    const verified = await verifyTimelineArchive(archive!.path);
    expect(verified.valid).toBe(true);
    expect(verified.contentDigest === timelineInput.digest).toBe(true);
    expect(verified.mediaCount).toBe(3);
  }, 120_000);
});
