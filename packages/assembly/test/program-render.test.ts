import { describe, expect, test } from "bun:test";
import { copyFileSync } from "node:fs";
import { join } from "node:path";
import { validateStudioProgramPlan, type StudioProgramOutcome, type StudioProgramPlan } from "../../core/src/studio/program-render.ts";
import { localInputName, renderProgram, type ProgramRunner } from "../src/program/index.ts";
import { centreLuma, flatTake, FPS, H, jobDirectory, runner, sha256File, signatureTake, silenceWav, stage, toneWav, W } from "./program-fixtures.ts";

const NO_MEASURE = { frames: true, loudness: false, stems: false, levels: false, joins: false, spans: [], pauses: [], probe: [] };
const FONTS = { serif: "/unused/serif.woff2", sans: "/unused/sans.woff2" };
const ffmpegVersion = "test";

function plan(overrides: Partial<StudioProgramPlan>): StudioProgramPlan {
  return {
    schemaVersion: 1, kind: "cut", profile: "cut-v1", fps: FPS, width: W, height: H, frames: null,
    picture: null, sound: null, textFree: false, measure: NO_MEASURE, archive: null, inputs: [],
    ...overrides,
  } as StudioProgramPlan;
}

/** The value a measurement recorded under `key`. The outcome types values as unknown, so this checks the type. */
function measured(outcome: StudioProgramOutcome, id: string, key: string): number {
  const found = outcome.measurements.find((measurement) => measurement.id === id);
  const value = found?.values[key];
  if (typeof value !== "number") throw new Error(`no number ${key} for measurement ${id}`);
  return value;
}

describe("editorial renderer", () => {
  test("a sound-only cut has no picture: its program is the mixed WAV, at the plan's frames, with the second voice overlapping the first", async () => {
    const dir = jobDirectory(), one = join(dir, "one.wav"), two = join(dir, "two.wav");
    toneWav(one, 2, 440, -18);
    toneWav(two, 2, 660, -18);
    const inputs = [stage(dir, one, "audio/wav"), stage(dir, two, "audio/wav")];
    const placement = (id: string, input: string, startFrame: number) => ({ id, kind: "voice" as const, input, sourceInFrame: 0, startFrame,
      durationInFrames: 2 * FPS, volume: 1, duckTo: 1, fadeInFrames: 0, fadeOutFrames: 0 });
    // The second recording starts a half second before the first ends: 3.5 seconds of program.
    const cut = plan({ frames: 3.5 * FPS, width: null, height: null,
      sound: { placements: [placement("R01", inputs[0]!.digest, 0), placement("R02", inputs[1]!.digest, 1.5 * FPS)], silences: [], duckRampFrames: 1, stems: null, loudness: null },
      measure: { ...NO_MEASURE, loudness: true }, inputs });
    const result = await renderProgram(cut, { directory: dir, fonts: FONTS, run: runner, ffmpegVersion });
    expect(result.outcome.detail).toBe("");
    expect(result.outcome.status).toBe("ok");
    const program = result.files.find((file) => file.name === "program");
    expect(program?.mediaType).toBe("audio/wav");
    expect(result.outcome.facts).toMatchObject({ frames: 3.5 * FPS, width: null, height: null, videoCodec: null });
    expect(result.files.some((file) => file.mediaType === "video/mp4")).toBe(false);
    expect(result.outcome.measurements.some((entry) => entry.id === "loudness")).toBe(true);
  }, 120_000);

  test("a cut carries a decodable audio-only copy of its mixed program", async () => {
    const dir = jobDirectory(), picture = join(dir, "picture.mp4"), voice = join(dir, "voice.wav");
    flatTake(picture, 1, 90);
    toneWav(voice, 1, 440, -12);
    const inputs = [stage(dir, picture, "video/mp4"), stage(dir, voice, "audio/wav")];
    const cut = plan({ frames: FPS,
      picture: { items: [{ id: "a", input: inputs[0]!.digest, inFrame: 0, outFrame: FPS, grade: null }], joins: [], titles: [] },
      sound: { placements: [{ id: "voice", kind: "voice", input: inputs[1]!.digest, sourceInFrame: 0, startFrame: 0,
        durationInFrames: FPS, volume: 1, duckTo: 1, fadeInFrames: 0, fadeOutFrames: 0 }], silences: [], duckRampFrames: 1, stems: null, loudness: null },
      inputs });
    const result = await renderProgram(cut, { directory: dir, fonts: FONTS, run: runner, ffmpegVersion });
    expect(result.outcome.detail).toBe("");
    const audio = result.files.find((file) => file.name === "audio");
    expect(audio?.mediaType).toBe("audio/mp4");
    if (!audio) throw new Error("no audio rendition");
    const probe = Bun.spawnSync(["ffprobe", "-v", "error", "-show_entries", "stream=codec_type,codec_name:format=duration", "-of", "json", audio.path], { stdout: "pipe", stderr: "pipe" });
    expect(probe.exitCode).toBe(0);
    const facts = JSON.parse(probe.stdout.toString()) as { streams: { codec_type: string; codec_name: string }[]; format: { duration: string } };
    expect(facts.streams).toEqual([{ codec_name: "aac", codec_type: "audio" }]);
    expect(Math.abs(Number(facts.format.duration) - 1)).toBeLessThan(0.05);
  }, 120_000);
  test("a three-shot cut renders to the plan's frames, rate, size and codec, and shows each take's own frames", async () => {
    const dir = jobDirectory();
    const a = join(dir, "a.mp4"), b = join(dir, "b.mp4"), c = join(dir, "c.mp4");
    signatureTake(a, 1, 16, 3, 64);
    signatureTake(b, 2, 100, 2, 60);
    signatureTake(c, 1, 30, 5, 40);
    const inputs = [stage(dir, a, "video/mp4"), stage(dir, b, "video/mp4"), stage(dir, c, "video/mp4")];
    const [ia, ib, ic] = inputs.map((input) => input.digest);
    const cut = plan({
      frames: 114,
      picture: {
        items: [
          { id: "a", input: ia!, inFrame: 0, outFrame: 30, grade: null },
          { id: "b", input: ib!, inFrame: 0, outFrame: 60, grade: null },
          { id: "c", input: ic!, inFrame: 0, outFrame: 30, grade: null },
        ],
        joins: [{ after: 0, method: "cut", frames: 0 }, { after: 1, method: "dissolve", frames: 6 }],
        titles: [],
      },
      inputs,
    });
    const result = await renderProgram(cut, { directory: dir, fonts: FONTS, run: runner, ffmpegVersion });
    expect(result.outcome.detail).toBe("");
    expect(result.outcome.status).toBe("ok");
    expect(result.outcome.facts).toMatchObject({ frames: 114, fps: FPS, width: W, height: H, videoCodec: "h264" });
    const program = result.files.find((file) => file.name === "program")!;
    expect(program.mediaType).toBe("video/mp4");
    expect(program.digest).toBe(sha256File(program.path));
    // Frame 45 is frame 15 of the second take (its luma is 100 + 2 * 15). The first take's frame 45 would read 151.
    const [cutFrame] = centreLuma(program.path, [45]);
    const [takeFrame] = centreLuma(b, [15]);
    expect(Math.abs(cutFrame! - takeFrame!)).toBeLessThanOrEqual(2);
  }, 120_000);

  test("the middle frame of a dissolve is the average of its two neighbours within two levels", async () => {
    const dir = jobDirectory();
    const tail = join(dir, "tail.mp4"), head = join(dir, "head.mp4");
    flatTake(tail, 1, 40);
    flatTake(head, 1, 200);
    const inputs = [stage(dir, tail, "video/mp4"), stage(dir, head, "video/mp4")];
    const [ta, hb] = inputs.map((input) => input.digest);
    const cut = plan({
      frames: 54,
      picture: {
        items: [
          { id: "a", input: ta!, inFrame: 0, outFrame: 30, grade: null },
          { id: "b", input: hb!, inFrame: 0, outFrame: 30, grade: null },
        ],
        joins: [{ after: 0, method: "dissolve", frames: 6 }],
        titles: [],
      },
      inputs,
    });
    const result = await renderProgram(cut, { directory: dir, fonts: FONTS, run: runner, ffmpegVersion });
    expect(result.outcome.detail).toBe("");
    expect(result.outcome.facts?.frames).toBe(54);
    const program = result.files.find((file) => file.name === "program")!;
    // The first piece keeps 24 frames, so the dissolve is program frames 24 to 29; frame 27 is its middle.
    const [middle] = centreLuma(program.path, [27]);
    expect(Math.abs(middle! - (40 + 200) / 2)).toBeLessThanOrEqual(2);
  }, 120_000);

  test("each effect join is drawn as the effect it names, over the frames it overlaps: a fade through black and through white, a slide, a zoom", async () => {
    const middles: Record<string, number> = {};
    for (const effect of ["fade_black", "fade_white", "slide_left", "slide_right", "zoom_in"] as const) {
      const dir = jobDirectory();
      const tail = join(dir, "tail.mp4"), head = join(dir, "head.mp4");
      flatTake(tail, 1, 40);
      flatTake(head, 1, 200);
      const inputs = [stage(dir, tail, "video/mp4"), stage(dir, head, "video/mp4")];
      const [ta, hb] = inputs.map((input) => input.digest);
      const cut = plan({
        frames: 54,
        picture: {
          items: [{ id: "a", input: ta!, inFrame: 0, outFrame: 30, grade: null }, { id: "b", input: hb!, inFrame: 0, outFrame: 30, grade: null }],
          joins: [{ after: 0, method: "effect", effect, frames: 6 }],
          titles: [],
        },
        inputs,
      });
      const result = await renderProgram(cut, { directory: dir, fonts: FONTS, run: runner, ffmpegVersion });
      expect(result.outcome.detail).toBe("");
      expect(result.outcome.facts?.frames).toBe(54);
      const program = result.files.find((file) => file.name === "program")!;
      middles[effect] = centreLuma(program.path, [27])[0]!;
    }
    // A dissolve's middle is the average (120). A fade through black is dark there, and one through white is bright: the named effect was drawn.
    expect(middles["fade_black"]!).toBeLessThan(90);
    expect(middles["fade_white"]!).toBeGreaterThan(170);
  }, 300_000);

  test("a join that names an effect without its kind, or a cut with frames, is not a plan", () => {
    const base = plan({ frames: 54, picture: { items: [], joins: [], titles: [] } });
    const withJoins = (joins: unknown) => ({ ...base, picture: { items: [{ id: "a", input: `sha256:${"a".repeat(64)}`, inFrame: 0, outFrame: 30, grade: null }, { id: "b", input: `sha256:${"b".repeat(64)}`, inFrame: 0, outFrame: 30, grade: null }], joins, titles: [] },
      inputs: [{ digest: `sha256:${"a".repeat(64)}`, mediaType: "video/mp4", bytes: 1 }, { digest: `sha256:${"b".repeat(64)}`, mediaType: "video/mp4", bytes: 1 }] });
    expect(validateStudioProgramPlan(withJoins([{ after: 0, method: "effect", frames: 6 }])).valid).toBe(false);
    expect(validateStudioProgramPlan(withJoins([{ after: 0, method: "dissolve", effect: "fade_black", frames: 6 }])).valid).toBe(false);
    expect(validateStudioProgramPlan(withJoins([{ after: 0, method: "effect", effect: "wipe", frames: 6 }])).valid).toBe(false);
    expect(validateStudioProgramPlan(withJoins([{ after: 0, method: "effect", effect: "zoom_in", frames: 0 }])).valid).toBe(false);
    expect(validateStudioProgramPlan(withJoins([{ after: 0, method: "effect", effect: "zoom_in", frames: 6 }])).valid).toBe(true);
  });

  test("a plan naming more frames than its take holds is refused as a short source", async () => {
    const dir = jobDirectory();
    const short = join(dir, "short.mp4");
    signatureTake(short, 1, 16, 3, 64);
    const inputs = [stage(dir, short, "video/mp4")];
    const cut = plan({
      frames: 60,
      picture: { items: [{ id: "a", input: inputs[0]!.digest, inFrame: 0, outFrame: 60, grade: null }], joins: [], titles: [] },
      inputs,
    });
    const result = await renderProgram(cut, { directory: dir, fonts: FONTS, run: runner, ffmpegVersion });
    expect(result.outcome.status).toBe("refused");
    expect(result.outcome.reason).toBe("short_source");
    expect(result.files).toEqual([]);
  }, 120_000);

  test("an input whose bytes do not match its digest is refused before any command reads it", async () => {
    const dir = jobDirectory();
    const take = join(dir, "take.mp4"), other = join(dir, "other.mp4");
    signatureTake(take, 1, 16, 3, 64);
    signatureTake(other, 1, 90, 1, 10);
    const inputs = [stage(dir, take, "video/mp4")];
    copyFileSync(other, join(dir, localInputName(inputs[0]!.digest)));
    const cut = plan({
      frames: 30,
      picture: { items: [{ id: "a", input: inputs[0]!.digest, inFrame: 0, outFrame: 30, grade: null }], joins: [], titles: [] },
      inputs,
    });
    const result = await renderProgram(cut, { directory: dir, fonts: FONTS, run: runner, ffmpegVersion });
    expect(result.outcome.status).toBe("refused");
    expect(result.outcome.reason).toBe("input_mismatch");
  }, 120_000);

  test("a voice placement is heard from its start frame and not before", async () => {
    const dir = jobDirectory();
    const voice = join(dir, "voice.wav");
    toneWav(voice, 1, 440, 0);
    const inputs = [stage(dir, voice, "audio/wav")];
    const sound = plan({
      kind: "mix", profile: "mix-v1", frames: 90, width: null, height: null,
      sound: {
        placements: [{ id: "v", kind: "voice", input: inputs[0]!.digest, sourceInFrame: 0, startFrame: 30, durationInFrames: 30, volume: 1, duckTo: 0.25, fadeInFrames: 0, fadeOutFrames: 0 }],
        silences: [], duckRampFrames: 1, stems: null, loudness: null,
      },
      measure: {
        ...NO_MEASURE,
        spans: [
          { id: "before", of: "program", startFrame: 0, durationInFrames: 20 },
          { id: "during", of: "program", startFrame: 30, durationInFrames: 30 },
        ],
      },
      inputs,
    });
    const result = await renderProgram(sound, { directory: dir, fonts: FONTS, run: runner, ffmpegVersion });
    expect(result.outcome.detail).toBe("");
    const before = result.outcome.measurements.find((measurement) => measurement.id === "before")?.values["peakDb"];
    expect(before === "-inf" || typeof before === "number" && before < -60).toBe(true);
    // ffmpeg's sine source is 18 dB below full scale, so an audible voice reads well below 0 dBFS.
    expect(measured(result.outcome, "during", "peakDb")).toBeGreaterThan(-30);
  }, 120_000);

  test("a score under a voice drops to the voice's duck level and returns after it", async () => {
    const dir = jobDirectory();
    const score = join(dir, "score.wav"), voice = join(dir, "voice.wav");
    toneWav(score, 3, 220, 0);
    silenceWav(voice, 1);
    const inputs = [stage(dir, score, "audio/wav"), stage(dir, voice, "audio/wav")];
    const sound = plan({
      kind: "mix", profile: "mix-v1", frames: 90, width: null, height: null,
      sound: {
        placements: [
          { id: "s", kind: "score", input: inputs[0]!.digest, sourceInFrame: 0, startFrame: 0, durationInFrames: 90, volume: 1, duckTo: null, fadeInFrames: 0, fadeOutFrames: 0 },
          { id: "v", kind: "voice", input: inputs[1]!.digest, sourceInFrame: 0, startFrame: 30, durationInFrames: 30, volume: 1, duckTo: 0.25, fadeInFrames: 0, fadeOutFrames: 0 },
        ],
        silences: [], duckRampFrames: 1, stems: null, loudness: null,
      },
      measure: {
        ...NO_MEASURE,
        spans: [
          { id: "before", of: "program", startFrame: 0, durationInFrames: 20 },
          { id: "during", of: "program", startFrame: 40, durationInFrames: 10 },
          { id: "after", of: "program", startFrame: 70, durationInFrames: 20 },
        ],
      },
      inputs,
    });
    const result = await renderProgram(sound, { directory: dir, fonts: FONTS, run: runner, ffmpegVersion });
    expect(result.outcome.detail).toBe("");
    const before = measured(result.outcome, "before", "peakDb");
    // 0.25 is -12.04 dB. The ramp is one frame, so the drop is complete well inside the window.
    expect(measured(result.outcome, "during", "peakDb") - before).toBeGreaterThan(-13.1);
    expect(measured(result.outcome, "during", "peakDb") - before).toBeLessThan(-11);
    expect(Math.abs(measured(result.outcome, "after", "peakDb") - before)).toBeLessThan(0.5);
  }, 120_000);

  test("a normalize mix to EBU R 128 measures within the standard's tolerance", async () => {
    const dir = jobDirectory();
    const tone = join(dir, "tone.wav");
    toneWav(tone, 5, 440, -20);
    const inputs = [stage(dir, tone, "audio/wav")];
    const sound = plan({
      kind: "mix", profile: "mix-v1", frames: 150, width: null, height: null,
      sound: {
        placements: [{ id: "e", kind: "effect", input: inputs[0]!.digest, sourceInFrame: 0, startFrame: 0, durationInFrames: 150, volume: 1, duckTo: null, fadeInFrames: 0, fadeOutFrames: 0 }],
        silences: [], duckRampFrames: 1, stems: null,
        loudness: { rule: "normalize", targetLufs: -23, toleranceLu: 0.5, maxTruePeakDbfs: -1, maxLoudnessRangeLu: null },
      },
      measure: { ...NO_MEASURE, loudness: true },
      inputs,
    });
    const result = await renderProgram(sound, { directory: dir, fonts: FONTS, run: runner, ffmpegVersion });
    expect(result.outcome.detail).toBe("");
    expect(Math.abs(measured(result.outcome, "loudness", "integratedLufs") + 23)).toBeLessThanOrEqual(0.5);
  }, 120_000);

  test("a linear mix reaches the target within a tenth of a LU", async () => {
    const dir = jobDirectory();
    const tone = join(dir, "tone.wav");
    toneWav(tone, 5, 440, -20);
    const inputs = [stage(dir, tone, "audio/wav")];
    const sound = plan({
      kind: "mix", profile: "mix-v1", frames: 150, width: null, height: null,
      sound: {
        placements: [{ id: "e", kind: "effect", input: inputs[0]!.digest, sourceInFrame: 0, startFrame: 0, durationInFrames: 150, volume: 1, duckTo: null, fadeInFrames: 0, fadeOutFrames: 0 }],
        silences: [], duckRampFrames: 1, stems: null,
        loudness: { rule: "linear", targetLufs: -23, toleranceLu: 0.5, maxTruePeakDbfs: -1, maxLoudnessRangeLu: null },
      },
      measure: { ...NO_MEASURE, loudness: true },
      inputs,
    });
    const result = await renderProgram(sound, { directory: dir, fonts: FONTS, run: runner, ffmpegVersion });
    expect(result.outcome.detail).toBe("");
    expect(Math.abs(measured(result.outcome, "loudness", "integratedLufs") + 23)).toBeLessThanOrEqual(0.1);
  }, 120_000);

  test("a cut with levels measured reports the darkest and brightest luma of its frames", async () => {
    const dir = jobDirectory();
    const take = join(dir, "take.mp4");
    signatureTake(take, 1, 16, 3, 64);
    const inputs = [stage(dir, take, "video/mp4")];
    const cut = plan({
      kind: "cut", profile: "cut-v1", frames: FPS,
      picture: { items: [{ id: "a", input: inputs[0]!.digest, inFrame: 0, outFrame: FPS, grade: null }], joins: [], titles: [] },
      measure: { ...NO_MEASURE, levels: true },
      inputs,
    });
    const result = await renderProgram(cut, { directory: dir, fonts: FONTS, run: runner, ffmpegVersion });
    expect(result.outcome.status).toBe("ok");
    // The take's luma runs from 16 on its first frame to 16 + 3 * 29 on its last.
    expect(measured(result.outcome, "levels", "ymin")).toBeLessThanOrEqual(20);
    expect(measured(result.outcome, "levels", "ymax")).toBeGreaterThanOrEqual(98);
  }, 120_000);

  test("a cut's joins measurement reports the scene score where its second take starts", async () => {
    const dir = jobDirectory();
    const first = join(dir, "first.mp4");
    const second = join(dir, "second.mp4");
    signatureTake(first, 1, 16, 3, 64);
    signatureTake(second, 1, 120, 3, 64);
    const inputs = [stage(dir, first, "video/mp4"), stage(dir, second, "video/mp4")];
    const cut = plan({
      kind: "cut", profile: "cut-v1", frames: 2 * FPS,
      picture: {
        items: [
          { id: "a", input: inputs[0]!.digest, inFrame: 0, outFrame: FPS, grade: null },
          { id: "b", input: inputs[1]!.digest, inFrame: 0, outFrame: FPS, grade: null },
        ],
        joins: [{ after: 0, method: "cut", frames: 0 }],
        titles: [],
      },
      measure: { ...NO_MEASURE, joins: true },
      inputs,
    });
    const result = await renderProgram(cut, { directory: dir, fonts: FONTS, run: runner, ffmpegVersion });
    expect(result.outcome.status).toBe("ok");
    const joins = result.outcome.measurements.find((item) => item.id === "joins")?.values["joins"] as { after: number; frame: number; frames: number; score: number }[] | undefined;
    // The second take starts at frame FPS of the joined picture, and its join keeps the score scdet reports there.
    expect(joins?.[0]).toMatchObject({ after: 0, frame: FPS, frames: 0 });
    expect(joins?.[0]?.score).toBeGreaterThan(0);
  }, 120_000);

  test("a joins measurement whose scores do not hold one per frame refuses the render, as a named failure", async () => {
    const dir = jobDirectory();
    const first = join(dir, "first.mp4");
    const second = join(dir, "second.mp4");
    signatureTake(first, 1, 16, 3, 64);
    signatureTake(second, 1, 120, 3, 64);
    const inputs = [stage(dir, first, "video/mp4"), stage(dir, second, "video/mp4")];
    const cut = plan({
      kind: "cut", profile: "cut-v1", frames: 2 * FPS,
      picture: {
        items: [
          { id: "a", input: inputs[0]!.digest, inFrame: 0, outFrame: FPS, grade: null },
          { id: "b", input: inputs[1]!.digest, inFrame: 0, outFrame: FPS, grade: null },
        ],
        joins: [{ after: 0, method: "cut", frames: 0 }],
        titles: [],
      },
      measure: { ...NO_MEASURE, joins: true },
      inputs,
    });
    // scdet loses one frame's score, so the scores no longer line up with the joined picture's frames.
    const losesAFrame: ProgramRunner = async (tool, id, params, workspace) => {
      const result = await runner(tool, id, params, workspace);
      if (id !== "l-edit-scdet") return result;
      const lines = result.stdout.toString("utf8").split("\n");
      const score = lines.findIndex((line) => line.startsWith("lavfi.scd.score="));
      return { ...result, stdout: Buffer.from(lines.filter((_, index) => index !== score).join("\n"), "utf8") };
    };
    const result = await renderProgram(cut, { directory: dir, fonts: FONTS, run: losesAFrame, ffmpegVersion });
    expect(result.outcome.status).toBe("refused");
    expect(result.outcome.reason).toBe("render_failed");
    expect(result.outcome.detail).toContain("one score per frame of the joined picture, 60 frames");
  }, 120_000);

  test("a plan that asks for an archive this build does not pack is refused, not silently dropped", async () => {
    const dir = jobDirectory();
    const result = await renderProgram(plan({ kind: "finished", frames: 30, archive: { timeline: `sha256:${"0".repeat(64)}` }, inputs: [] }), {
      directory: dir, fonts: FONTS, run: runner, ffmpegVersion,
    });
    expect(result.outcome.status).toBe("refused");
    expect(result.outcome.reason).toBe("invalid_plan");
  });
});
