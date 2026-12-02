import { expect, test } from "bun:test";
import type { StudioReviewSource } from "../../../core/src/studio/review-media.ts";
import { buildStudioReviewTimeline, STUDIO_REVIEW_CAPTIONS_TRACK } from "../../src/hosted/studio/review-timeline.ts";

const digest = (c: string) => `sha256:${c.repeat(64)}`;
const base: StudioReviewSource = {
  schemaVersion: 1, productionId: "p1", stageId: "qc", version: 1, label: "Version 1", title: "The final program", rate: 30, frames: 60,
  programs: [{ key: "DEFAULT_MEDIA", digest: digest("a"), mediaType: "audio/wav" }],
  tracks: [{ id: "A1", kind: "Audio", label: "Voice", items: [{ id: "r1", label: "R1", description: null, start: 0, duration: 60, source: { artifactId: "recording/R01/1", revision: 1, digest: digest("b"), start: 0, duration: 60 } }] }],
  markers: [{ kind: "caption", id: "c1", label: "Caption 1", text: "Hello", start: 0, duration: 30 }], joins: null,
};
const withCaptions: StudioReviewSource = { ...base, tracks: [...base.tracks, { id: STUDIO_REVIEW_CAPTIONS_TRACK, kind: "Audio", label: "Captions", items: [{ id: "captions", label: "Captions", description: null, start: 0, duration: 60, source: { artifactId: "captions", revision: 1, digest: digest("c"), start: 0, duration: 60 } }] }] };
const input = (source: StudioReviewSource) => ({ source, sourceDigest: digest("d"), frames: 60, rate: 30, proxies: [{ key: "DEFAULT_MEDIA", digest: digest("e"), mediaType: "audio/mp4", bytes: 10, frames: 60, keyframeInterval: null }], windows: [] });

test("the captions binding track leaves the review timeline exactly as it was without it", () => {
  expect(buildStudioReviewTimeline(input(withCaptions))).toEqual(buildStudioReviewTimeline(input(base)));
  expect(buildStudioReviewTimeline(input(withCaptions)).tracks.children.map((track) => track.name)).toEqual(["A1"]);
});
