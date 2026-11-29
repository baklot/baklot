import { describe, expect, test } from "bun:test";
import { validateScript } from "../../../core/src/studio/documents/script.ts";
import type { StudioArtifactSnapshot, StudioBindingState } from "../../src/hosted/studio/contract.ts";
import { readStudioProductionView } from "../../src/hosted/studio/controller.ts";
import { studioAnimaticHoldTiming, studioProductionScorePlan } from "../../src/hosted/studio/production-audio.ts";
import { studioArtifactInputDigest } from "../../src/hosted/studio/graph.ts";
import { studioAudioUnitsOf } from "../../src/hosted/studio/production-audio-read.ts";
import { ADDRESS } from "./fixtures/produce-flow.ts";
import { audioWorld } from "./fixtures/l-prod-audio-world.ts";

/** The real production state, with the music policy breaking at a script hold and the animatic's evidence naming where the line before it ends. */
async function breaking(options: { readonly withAnimatic: boolean }): Promise<{ readonly state: StudioBindingState; readonly lineEnd: number }> {
  const world = await audioWorld();
  const state = (await readStudioProductionView(world.db, ADDRESS, world.release)).state;
  const script = state.artifacts.get("script");
  const parsed = script?.content === undefined || script.content === null ? null : validateScript(script.content);
  if (script === undefined || parsed === null || !parsed.valid) throw new Error("F3 has no valid script");
  const first = parsed.value.lines[0]!;
  const lineEnd = 24;
  const artifacts = new Map(state.artifacts);
  artifacts.set("script", { ...script, content: { ...parsed.value, lines: parsed.value.lines.map((line, index) => index === 0 ? { ...line, hold: { id: "H1", frames: 12, intent: "A beat." } } : line) } } as unknown as StudioArtifactSnapshot);
  if (options.withAnimatic) {
    const evidence = { measurement: { lines: [{ lineId: first.id, startFrame: 0, endFrame: lineEnd, meanVolumeDb: -20 }] } };
    artifacts.set("animatic", { artifactId: "animatic", revision: 3, digest: `sha256:${"d".repeat(64)}`, type: "animatic", content: null, animatic: evidence } as unknown as StudioArtifactSnapshot);
  }
  const policy = { ...state.policy, animaticSound: { ...state.policy.animaticSound, music: { cueBreaks: ["H1"] } } };
  return { state: { ...state, artifacts, policy } as StudioBindingState, lineEnd };
}

describe("P5: music cues authored at script holds are made ready by the animatic's own timing", () => {
  test("the timing names the animatic revision and the frame each hold begins: where the line before it was measured to end", async () => {
    const { state, lineEnd } = await breaking({ withAnimatic: true });
    expect(studioAnimaticHoldTiming(state)).toEqual({ animatic: { artifactId: "animatic", revision: 3, digest: `sha256:${"d".repeat(64)}` }, framesByHoldId: { H1: lineEnd } });
  });

  test("with that timing the cues the policy breaks at are two, split at the hold; without it they wait", async () => {
    const withTiming = await breaking({ withAnimatic: true });
    const listed = studioAudioUnitsOf(withTiming.state, "score");
    if (listed.kind !== "ready") throw new Error(`the score was ${listed.reason}`);
    expect(listed.units.map((unit) => [unit.key, unit.startFrame, unit.endFrame])).toEqual([["cue/1", 0, withTiming.lineEnd], ["cue/2", withTiming.lineEnd, expect.any(Number)]]);
    const without = await breaking({ withAnimatic: false });
    expect(studioAnimaticHoldTiming(without.state)).toBeNull();
    expect(studioAudioUnitsOf(without.state, "score")).toEqual({ kind: "held", reason: "The music waits for the animatic's timing." });
  });

  test("a hold whose line the animatic did not measure keeps the score waiting", async () => {
    const { state } = await breaking({ withAnimatic: true });
    const animatic = state.artifacts.get("animatic")!;
    const stale = { ...animatic, animatic: { measurement: { lines: [{ lineId: "another-line", startFrame: 0, endFrame: 24, meanVolumeDb: -20 }] } } } as unknown as StudioArtifactSnapshot;
    const artifacts = new Map(state.artifacts).set("animatic", stale);
    const patched = { ...state, artifacts } as StudioBindingState;
    expect(studioAudioUnitsOf(patched, "score")).toEqual({ kind: "held", reason: "The music waits for the animatic's timing." });
    if (!state.plan.ok) throw new Error("no plan");
    expect(studioProductionScorePlan(state.plan.plan, state.policy.animaticSound.music, null)).toEqual({ kind: "held", reason: "waits for the animatic's timing" });
  });
});

describe("P5: a music take is bound to the measured span of its cue", () => {
  test("a replacement animatic that moves the hold moves the digest, so the take made for the old span is out of date", async () => {
    const first = await breaking({ withAnimatic: true });
    const animatic = first.state.artifacts.get("animatic")!;
    const line = (animatic.animatic as unknown as { measurement: { lines: { lineId: string; startFrame: number; endFrame: number; meanVolumeDb: number }[] } }).measurement.lines[0]!;
    const artifacts = new Map(first.state.artifacts).set("animatic", { ...animatic, animatic: { measurement: { lines: [{ ...line, endFrame: first.lineEnd + 6 }] } } } as unknown as StudioArtifactSnapshot);
    const moved = { ...first.state, artifacts } as StudioBindingState;
    const before = studioArtifactInputDigest(first.state, "score-take/1");
    const after = studioArtifactInputDigest(moved, "score-take/1");
    if (!before.ok || !after.ok) throw new Error("the cue has no digest");
    expect(after.digest).not.toBe(before.digest);
    // A cue the hold does not touch keeps its span, and so its digest.
    const second = studioArtifactInputDigest(first.state, "score-take/2");
    const secondMoved = studioArtifactInputDigest(moved, "score-take/2");
    if (!second.ok || !secondMoved.ok) throw new Error("no digest");
    expect(secondMoved.digest).not.toBe(second.digest);
  });

  test("a cue that waits for the animatic has no digest to be current under", async () => {
    const { state } = await breaking({ withAnimatic: false });
    expect(studioArtifactInputDigest(state, "score-take/1")).toEqual({ ok: false, reasons: ["the music cue waits for the animatic's timing"] });
  });
});
