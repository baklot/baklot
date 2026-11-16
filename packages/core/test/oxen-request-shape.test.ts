import { describe, expect, test } from "bun:test";
import { oxenRequestShape, oxenResolutionOf } from "../src/oxen-request-shape.ts";

describe("Oxen studio request shape", () => {
  const offer = { model: "kling-video-v4-0-image-to-video", operationClass: "shot-video" };
  const draft = { operationClass: "shot-video", provider: "kie", model: "another-model", startFrame: { digest: "approved" }, frames: 120, fps: 24, height: 720 };
  test("uses the offer rather than a different candidate on the request", () => {
    expect(oxenRequestShape(offer, draft)).toEqual({ usable: true });
    expect(oxenRequestShape({ ...offer, model: "unavailable" }, draft)).toEqual({ usable: false, reason: "videoModel" });
  });
  test("refuses absent stills, fractional or out-of-range durations and unsupported resolutions", () => {
    expect(oxenRequestShape(offer, { ...draft, startFrame: null })).toEqual({ usable: false, reason: "startFrame" });
    expect(oxenRequestShape(offer, { ...draft, frames: 121 })).toEqual({ usable: false, reason: "durationSeconds" });
    expect(oxenRequestShape(offer, { ...draft, frames: 48 })).toEqual({ usable: false, reason: "durationSeconds" });
    expect(oxenRequestShape(offer, { ...draft, height: 480 })).toEqual({ usable: false, reason: "resolution" });
    const extra = { ...draft, endFrame: "unplaced" };
    expect(oxenRequestShape(offer, extra)).toEqual({ usable: false, reason: "extraFields" });
    expect(oxenResolutionOf(offer.model, 1440)).toBe("2k");
  });
  test("does not offer other media kinds or an unrelated class", () => {
    expect(oxenRequestShape({ ...offer, operationClass: "shot-still" }, { kind: "image", operationClass: "shot-still" })).toEqual({ usable: false, reason: "operationClass" });
    expect(oxenRequestShape(offer, { ...draft, kind: "video_edit" })).toEqual({ usable: false, reason: "requestKind" });
  });
});
