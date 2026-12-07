import { describe, expect, test } from "bun:test";
import { oxenRequestShape, oxenResolutionOf } from "../src/oxen-request-shape.ts";

describe("Oxen studio request shape", () => {
  const offer = { model: "fake-video", operationClass: "shot-video" };
  const facts = [{ id: "fake-video", minSeconds: 3, maxSeconds: 30, resolutions: ["720p", "1080p"], seedParameter: false }];
  const draft = { operationClass: "shot-video", provider: "kie", model: "another-model", startFrame: { digest: "approved" }, frames: 120, fps: 24, height: 720 };
  test("uses the offer rather than a different candidate on the request", () => {
    expect(oxenRequestShape(offer, draft, facts)).toEqual({ usable: true });
    expect(oxenRequestShape({ ...offer, model: "unavailable" }, draft, facts)).toEqual({ usable: false, reason: "videoModel" });
  });
  test("refuses absent stills, fractional or out-of-range durations and unsupported resolutions", () => {
    expect(oxenRequestShape(offer, { ...draft, startFrame: null }, facts)).toEqual({ usable: false, reason: "startFrame" });
    expect(oxenRequestShape(offer, { ...draft, frames: 121 }, facts)).toEqual({ usable: false, reason: "durationSeconds" });
    expect(oxenRequestShape(offer, { ...draft, frames: 48 }, facts)).toEqual({ usable: false, reason: "durationSeconds" });
    expect(oxenRequestShape(offer, { ...draft, height: 480 }, facts)).toEqual({ usable: false, reason: "resolution" });
    const extra = { ...draft, endFrame: "unplaced" };
    expect(oxenRequestShape(offer, extra, facts)).toEqual({ usable: false, reason: "extraFields" });
    expect(oxenResolutionOf(offer.model, 1440, facts)).toBe("2k");
  });
  test("does not offer other media kinds or an unrelated class", () => {
    expect(oxenRequestShape({ ...offer, operationClass: "shot-still" }, { kind: "image", operationClass: "shot-still" }, facts)).toEqual({ usable: false, reason: "operationClass" });
    expect(oxenRequestShape(offer, { ...draft, kind: "video_edit" }, facts)).toEqual({ usable: false, reason: "requestKind" });
  });
});
