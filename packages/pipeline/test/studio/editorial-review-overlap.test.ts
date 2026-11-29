import { describe, expect, test } from "bun:test";
import { validateReviewSource } from "../../../core/src/studio/review-media.ts";
import { studioDigest } from "../../src/hosted/studio/contract.ts";
import { changedAt } from "../../src/hosted/studio/editorial/candidate-check.ts";
import { cutModelOf } from "../../src/hosted/studio/editorial/cut-model.ts";
import { cutReviewSource } from "../../src/hosted/studio/editorial/review-sources.ts";
import { editorialFixture } from "./fixtures/editorial-engine.ts";

describe("overlapping review audio", () => {
  test("score and bed overlaps use overflow lanes without truncating or dropping a placement", () => {
    const { timeline, sound } = editorialFixture();
    const ref = (id: string) => ({ artifactId: id, revision: 1, digest: studioDigest(id) });
    sound.placements.M2 = { kind: "score", artifact: ref("score-take/2"), anchor: { shotId: "SH001", offsetFrames: 10 }, sourceInFrame: 0, durationInFrames: 80, volume: 0.5, fadeInFrames: 0, fadeOutFrames: 0 };
    sound.placements.B1 = { kind: "bed", artifact: ref("sound/scene/1"), anchor: { shotId: "SH001", offsetFrames: 0 }, sourceInFrame: 0, durationInFrames: 100, volume: 1, fadeInFrames: 0, fadeOutFrames: 0, loop: false };
    sound.placements.B2 = { kind: "bed", artifact: ref("sound/scene/2"), anchor: { shotId: "SH001", offsetFrames: 20 }, sourceInFrame: 0, durationInFrames: 100, volume: 1, fadeInFrames: 0, fadeOutFrames: 0, loop: false };
    const model = cutModelOf(timeline, sound, new Map(), null);
    const source = cutReviewSource(model, { productionId: "test", digest: studioDigest("render") }, "cut", 1);
    expect(validateReviewSource(source).valid).toBe(true);
    expect(source.tracks.filter((track) => track.id.startsWith("A2")).map((track) => [track.id, track.label])).toEqual([["A2", "Music"], ["A2.2", "Music (2)"]]);
    expect(source.tracks.filter((track) => track.id.startsWith("A3")).map((track) => [track.id, track.label])).toEqual([["A3", "Sound bed"], ["A3.2", "Sound bed (2)"]]);
    const all = source.tracks.flatMap((track) => track.items);
    expect(all.find((item) => item.id === "M2")?.duration).toBe(80);
    expect(all.find((item) => item.id === "B1")?.duration).toBe(100);
    expect(all.find((item) => item.id === "B2")?.duration).toBe(100);
    const anchor = { kind: "timeline", start: 10, duration: 80, rate: 30, track: "A2.2", trackLabel: "Music (2)", item: "M2", itemLabel: "Music 2" } as const;
    const edited = structuredClone(sound);
    edited.placements.M2!.volume = 0.3;
    expect(changedAt(model, cutModelOf(timeline, edited, new Map(), null), anchor).changed).toBe(true);
    edited.placements.M2!.volume = 0.5;
    edited.placements.M1!.volume = 0.3;
    expect(changedAt(model, cutModelOf(timeline, edited, new Map(), null), anchor).changed).toBe(false);
  });
});
