import { describe, expect, test } from "bun:test";
import { otioToAssembly, serializeOtio } from "../../../assembly/src/otio/index.ts";
import { validateStudioProgramPlan } from "../../../core/src/studio/program-render.ts";
import { cutModelOf } from "../../src/hosted/studio/editorial/cut-model.ts";
import { cutPlan, pausesPlan, probePlan } from "../../src/hosted/studio/editorial/plans.ts";
import { programOtio } from "../../src/hosted/studio/editorial/timeline-file.ts";

const digest = (digit: string) => `sha256:${digit.repeat(64)}`;
const take = { artifactId: "take/SH1/1", revision: 1, digest: digest("a") };
const voice = { artifactId: "voice-take/L1/1", revision: 1, digest: digest("b") };
const bed = { artifactId: "sound/room/1", revision: 1, digest: digest("c") };
const inputs = [
  { digest: take.digest, mediaType: "video/mp4", bytes: 100 },
  { digest: voice.digest, mediaType: "audio/mp4", bytes: 20 },
  { digest: bed.digest, mediaType: "audio/mp4", bytes: 20 },
];
const timeline = { schemaVersion: 1 as const, fps: 30, items: [{ kind: "take" as const, shotId: "SH1", take, inFrame: 3, outFrame: 63 }], transitions: [] };
const sound = { schemaVersion: 2 as const, duckRampFrames: 6, intentionalSilences: [], placements: {
  line: { kind: "voice" as const, artifact: voice, anchor: { shotId: "SH1", offsetFrames: 5 }, sourceInFrame: 0, durationInFrames: 30, volume: 1, duckTo: 0.3, fadeInFrames: 0, fadeOutFrames: 0 },
  room: { kind: "bed" as const, artifact: bed, anchor: { shotId: "SH1", offsetFrames: 0 }, sourceInFrame: 0, durationInFrames: 60, volume: 0.4, fadeInFrames: 2, fadeOutFrames: 2, loop: false },
} };

describe("editorial plan and timeline", () => {
  test("probe and pause plans name their inputs once and pauses retain probe facts", () => {
    const probe = probePlan({ fps: 30, inputs: [inputs[1]!, inputs[1]!] });
    const pauses = pausesPlan({ fps: 30, inputs: [inputs[1]!] });
    expect(validateStudioProgramPlan(probe).valid).toBe(true);
    expect(validateStudioProgramPlan(pauses).valid).toBe(true);
    expect(probe.measure.probe).toEqual([voice.digest]);
    expect(pauses.measure.probe).toEqual([voice.digest]);
    expect(pauses.measure.pauses).toEqual([voice.digest]);
  });

  test("a cut plan and its OTIO preserve source ranges, placement timing, fades and media names", () => {
    const model = cutModelOf(timeline, sound, new Map(), null);
    const plan = cutPlan({ model, width: 320, height: 180, inputs, duckRampFrames: 6 });
    expect(validateStudioProgramPlan(plan).valid).toBe(true);
    expect(plan.picture?.items[0]).toMatchObject({ input: take.digest, inFrame: 3, outFrame: 63 });
    expect(plan.sound && "placements" in plan.sound && plan.sound.placements.find((item) => item.id === "line")).toMatchObject({ startFrame: 5, duckTo: 0.3 });
    const otio = programOtio(model, new Map(inputs.map((item) => [item.digest, item.mediaType])), { productionId: "production", width: 320, height: 180, seed: digest("d") });
    const assembly = otioToAssembly(JSON.parse(serializeOtio(otio)));
    expect(assembly.shots[0]).toMatchObject({ shotId: "SH1", inFrame: 3, durationInFrames: 60 });
    expect(assembly.narration[0]).toMatchObject({ cueId: "L1", startFrame: 5, durationFrames: 30 });
    expect(assembly.ambientBeds?.[0]).toMatchObject({ id: "room", fadeInFrames: 2, fadeOutFrames: 2 });
    expect(serializeOtio(otio)).toContain(`media/${"a".repeat(64)}.mp4`);
  });
});
