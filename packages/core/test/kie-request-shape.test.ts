import { describe, expect, test } from "bun:test";
import { KIE_REQUEST_SHAPES, kieRequestShape, type KieRequestShapeDraft } from "../src/kie-request-shape.ts";

const edit = (durationSeconds: number | null, area: unknown = null): KieRequestShapeDraft => ({ kind: "video_edit", base: { durationSeconds }, area });
const lip = (durationSeconds: number | null): KieRequestShapeDraft => ({ kind: "lip_sync", audio: { durationSeconds } });
const music = (durationSeconds: number): KieRequestShapeDraft => ({ kind: "music", durationSeconds });

describe("KIE request shape", () => {
  test("pins each sourced model, request kind, wire field, class and bound", () => {
    expect(KIE_REQUEST_SHAPES).toEqual({
      "kling-3.0/video": { kind: "shot_video", operationClasses: ["shot-video"], inputField: "image_urls", minSeconds: 3, maxSeconds: 15, aspectRatios: ["16:9", "9:16", "1:1"], maxPromptChars: 2500 },
      "happyhorse/video-edit": { kind: "video_edit", operationClasses: ["shot-edit"], inputField: "video_url", minSeconds: 3, maxSeconds: 60 },
      "wan/2-7-videoedit": { kind: "video_edit", operationClasses: ["shot-edit"], inputField: "video_url", minSeconds: 2, maxSeconds: 10 },
      "google/gemini-omni-flash-1-2": { kind: "video_edit", operationClasses: ["shot-edit"], inputField: "video_list", minSeconds: 0, maxSeconds: 15 },
      "volcengine/video-to-video-lip-sync": { kind: "lip_sync", operationClasses: ["lip-sync"], mode: "lite", minSecondsExclusive: 1, maxSeconds: 240 },
      "suno/v6": { kind: "music", operationClasses: ["temp-score", "score"], musicModel: "V6", minSeconds: 10, maxSeconds: 240 },
      "suno/v6_mini": { kind: "music", operationClasses: ["temp-score", "score"], musicModel: "V6_MINI", minSeconds: 10, maxSeconds: 240 },
      "suno/v6_wild": { kind: "music", operationClasses: ["temp-score", "score"], musicModel: "V6_WILD", minSeconds: 10, maxSeconds: 240 },
    });
  });

  test("Kling shot-video shape matches the start-frame transport", () => {
    const offer = { model: "kling-3.0/video" };
    const draft = { operationClass: "shot-video", startFrame: { digest: "frame" }, frames: 72, fps: 24, aspect: "16:9", prompt: "A moving shot", steering: [] as string[] };
    const expected = { usable: true, kind: "shot_video", inputField: "image_urls" } as const;
    expect(kieRequestShape(offer, draft)).toEqual(expected);
    const alternateRoute = { ...draft, provider: "fal", model: "other-model" };
    expect(kieRequestShape(offer, alternateRoute)).toEqual(expected);
    const extraReference = { ...draft, endFrame: { digest: "second-frame" } };
    expect(kieRequestShape(offer, extraReference)).toEqual({ usable: false, reason: "extraFields" });
    expect(kieRequestShape(offer, { ...draft, frames: 360, aspect: "9:16" })).toEqual(expected);
    expect(kieRequestShape(offer, { ...draft, aspect: "1:1" })).toEqual(expected);
    expect(kieRequestShape(offer, { ...draft, startFrame: null })).toEqual({ usable: false, reason: "startFrame" });
    expect(kieRequestShape(offer, { ...draft, startFrame: undefined })).toEqual({ usable: false, reason: "startFrame" });
    for (const frames of [48, 73, 384, Number.NaN]) {
      expect(kieRequestShape(offer, { ...draft, frames })).toEqual({ usable: false, reason: "durationSeconds" });
    }
    expect(kieRequestShape(offer, { ...draft, fps: null })).toEqual({ usable: false, reason: "durationSeconds" });
    expect(kieRequestShape(offer, { ...draft, aspect: "4:3" })).toEqual({ usable: false, reason: "aspectRatio" });
    expect(kieRequestShape(offer, { ...draft, prompt: "x".repeat(2500) })).toEqual(expected);
    expect(kieRequestShape(offer, { ...draft, prompt: "x".repeat(2501) })).toEqual({ usable: false, reason: "promptChars" });
    expect(kieRequestShape(offer, { ...draft, prompt: "x".repeat(2490), steering: ["x"] })).toEqual(expected);
    expect(kieRequestShape(offer, { ...draft, prompt: "x".repeat(2491), steering: ["x"] })).toEqual({ usable: false, reason: "promptChars" });
    expect(kieRequestShape({ model: "wan/2-7-image-to-video" }, draft)).toEqual({ usable: false, reason: "videoInput" });
    expect(kieRequestShape({ ...offer, operationClass: "shot-edit" }, draft)).toEqual({ usable: false, reason: "operationClass" });
    expect(kieRequestShape(offer, { ...draft, operationClass: "image" })).toEqual({ usable: false, reason: "operationClass" });
  });

  for (const [model, field, min, max] of [
    ["happyhorse/video-edit", "video_url", 3, 60],
    ["wan/2-7-videoedit", "video_url", 2, 10],
    ["google/gemini-omni-flash-1-2", "video_list", 0, 15],
  ] as const) test(`${model} admits exactly its video field and duration bounds`, () => {
    const offer = { model, operationClass: "shot-edit" };
    const expected = { usable: true, kind: "video_edit", inputField: field } as const;
    expect(kieRequestShape(offer, edit(null))).toEqual(expected);
    expect(kieRequestShape(offer, edit(min))).toEqual(expected);
    expect(kieRequestShape(offer, edit(max))).toEqual(expected);
    expect(kieRequestShape(offer, edit(min - 0.01))).toEqual({ usable: false, reason: "durationSeconds" });
    expect(kieRequestShape(offer, edit(max + 0.01))).toEqual({ usable: false, reason: "durationSeconds" });
    expect(kieRequestShape(offer, edit(5, { x: 0, y: 0, width: 1, height: 1 }))).toEqual({ usable: false, reason: "editArea" });
    expect(kieRequestShape({ model, operationClass: "score" }, edit(5))).toEqual({ usable: false, reason: "operationClass" });
    expect(kieRequestShape({ model }, edit(5))).toEqual(expected);
  });

  test("lip sync requires its documented model and a lite-compatible audio duration", () => {
    const offer = { model: "volcengine/video-to-video-lip-sync", operationClass: "lip-sync" };
    const expected = { usable: true, kind: "lip_sync", mode: "lite" } as const;
    expect(kieRequestShape(offer, lip(null))).toEqual(expected);
    expect(kieRequestShape(offer, lip(1.01))).toEqual(expected);
    expect(kieRequestShape(offer, lip(240))).toEqual(expected);
    expect(kieRequestShape(offer, lip(1))).toEqual({ usable: false, reason: "durationSeconds" });
    expect(kieRequestShape(offer, lip(240.01))).toEqual({ usable: false, reason: "durationSeconds" });
    expect(kieRequestShape(offer, { kind: "lip_sync" })).toEqual({ usable: false, reason: "durationSeconds" });
    expect(kieRequestShape({ model: "not-a-model" }, lip(10))).toEqual({ usable: false, reason: "lipSyncModel" });
    expect(kieRequestShape({ ...offer, operationClass: "shot-edit" }, lip(10))).toEqual({ usable: false, reason: "operationClass" });
  });

  for (const [model, wire] of [["suno/v6", "V6"], ["suno/v6_mini", "V6_MINI"], ["suno/v6_wild", "V6_WILD"]] as const) test(`${model} admits the studio music bounds for both score classes`, () => {
    const expected = { usable: true, kind: "music", musicModel: wire } as const;
    for (const operationClass of ["score", "temp-score"]) {
      const offer = { model, operationClass };
      expect(kieRequestShape(offer, music(10))).toEqual(expected);
      expect(kieRequestShape(offer, music(240))).toEqual(expected);
      for (const invalid of [9.99, 240.01, Number.NaN, Infinity]) expect(kieRequestShape(offer, music(invalid))).toEqual({ usable: false, reason: "durationSeconds" });
    }
    expect(kieRequestShape({ model, operationClass: "lip-sync" }, music(20))).toEqual({ usable: false, reason: "operationClass" });
  });

  test("unrecognized models, classes and draft kinds are not usable", () => {
    expect(kieRequestShape({ model: "__proto__" }, edit(5))).toEqual({ usable: false, reason: "videoInput" });
    expect(kieRequestShape({ model: "suno/v5" }, music(20))).toEqual({ usable: false, reason: "musicModel" });
    expect(kieRequestShape({ model: "happyhorse/video-edit", operationClass: "unknown" }, edit(5))).toEqual({ usable: false, reason: "operationClass" });
    for (const kind of ["image", "image_edit", "mesh", "speech", "sound_effect", "shot_video", "unknown"]) {
      expect(kieRequestShape({ model: "suno/v6" }, { kind })).toEqual({ usable: false, reason: "requestKind" });
    }
  });
});
