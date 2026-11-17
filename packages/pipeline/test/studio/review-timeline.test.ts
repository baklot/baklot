import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { readTimeline } from "../../../../apps/studio/web/player/otio.ts";
import { validateReviewSource } from "../../../core/src/studio/review-media.ts";
import { buildStudioReviewTimeline, studioReviewTargetUrl } from "../../src/hosted/studio/review-timeline.ts";

const SOURCE_DIGEST = `sha256:${"f".repeat(64)}`;
const COPY = `sha256:${"b".repeat(64)}`;
const WINDOW = `sha256:${"c".repeat(64)}`;
const ORIGINAL = `sha256:${"d".repeat(64)}`;
const time = (value: number) => ({ OTIO_SCHEMA: "RationalTime.1", rate: 30, value });
const range = (start: number, duration: number) => ({ OTIO_SCHEMA: "TimeRange.1", start_time: time(start), duration: time(duration) });
const proxy = { key: "DEFAULT_MEDIA", digest: COPY, mediaType: "video/mp4", bytes: 1000, frames: 180, keyframeInterval: 15 };
const window = { at: 60, before: "SH001", after: "SH002", label: "SH001 to SH002", start: 0, duration: 120, digest: WINDOW };

function fixture(name: "cut" | "grade") {
  const raw: unknown = JSON.parse(readFileSync(new URL(`../../../../contracts/studio/review-media/valid-source-${name}.json`, import.meta.url), "utf8"));
  const checked = validateReviewSource(raw);
  if (!checked.valid) throw new Error("Review fixture is invalid");
  return checked.value;
}

describe("studio review timeline", () => {
  test("builds the cut fixture in the mock's OTIO shape and the shipped player reads it", () => {
    const source = fixture("cut");
    const ref = {
      OTIO_SCHEMA: "ExternalReference.1", name: "", metadata: { backlot: { digest: COPY, bytes: 1000, mediaType: "video/mp4", frames: 180, rate: 30, keyframeInterval: 15 } },
      target_url: `media/${"b".repeat(64)}.mp4`, available_range: range(0, 180), available_image_bounds: null,
    };
    const clip = (id: string, label: string, start: number, duration: number) => ({
      OTIO_SCHEMA: "Clip.2", name: label, metadata: { backlot: { item: { id, label } } }, source_range: range(start, duration),
      effects: [], markers: [], enabled: true, media_references: { DEFAULT_MEDIA: ref }, active_media_reference_key: "DEFAULT_MEDIA",
    });
    const track = (id: string, kind: string, label: string, children: unknown[]) => ({
      OTIO_SCHEMA: "Track.1", name: id, kind, metadata: { backlot: { label } }, source_range: null, effects: [], markers: [], enabled: true, children,
    });
    const expected = {
      OTIO_SCHEMA: "Timeline.1", name: "The cut", global_start_time: null,
      metadata: { backlot: { production: "studio-example", stage: "animatic", version: 2, label: "Version 2", sourceDigest: SOURCE_DIGEST, profile: "review-h264-v1" } },
      tracks: {
        OTIO_SCHEMA: "Stack.1", name: "", source_range: range(0, 180), effects: [], enabled: true,
        markers: [
          { OTIO_SCHEMA: "Marker.2", name: "line-1", metadata: { backlot: { kind: "line", label: "Line 1" } }, marked_range: range(0, 60), color: "YELLOW", comment: "A line" },
          { OTIO_SCHEMA: "Marker.2", name: "caption-1", metadata: { backlot: { kind: "caption", label: "Caption 1" } }, marked_range: range(60, 60), color: "GREEN", comment: "A caption" },
        ],
        metadata: { backlot: { windows: [{ at: 60, before: "SH001", after: "SH002", label: "SH001 to SH002", start: 0, duration: 120, target_url: `media/${"c".repeat(64)}.mp4` }] } },
        children: [
          track("V1", "Video", "Picture", [clip("SH001", "SH001", 0, 60), clip("SH002", "SH002", 60, 120)]),
          track("A1", "Audio", "Narration", [clip("line-1", "Line 1", 0, 180)]),
          track("A2", "Audio", "Music", [clip("music-1", "Music 1", 0, 180)]),
          track("A3", "Audio", "Sound bed", [clip("bed-1", "Bed 1", 0, 180)]),
        ],
      },
    };
    const timeline = buildStudioReviewTimeline({ source, sourceDigest: SOURCE_DIGEST, frames: 180, rate: 30, proxies: [proxy], windows: [window] });
    expect(timeline as unknown).toEqual(expected);
    const model = readTimeline(timeline);
    expect(model.rate).toBe(30);
    expect(model.duration).toBe(180);
    expect(model.tracks.map((item) => [item.id, item.label, item.items.map((part) => [part.item, part.start, part.end])])).toEqual([
      ["V1", "Picture", [["SH001", 0, 60], ["SH002", 60, 180]]],
      ["A1", "Narration", [["line-1", 0, 180]]], ["A2", "Music", [["music-1", 0, 180]]], ["A3", "Sound bed", [["bed-1", 0, 180]]],
    ]);
    expect(model.lines.map((item) => [item.label, item.comment, item.start, item.end])).toEqual([["Line 1", "A line", 0, 60]]);
    expect(model.captions.map((item) => [item.label, item.comment, item.start, item.end])).toEqual([["Caption 1", "A caption", 60, 120]]);
    expect(model.windows).toEqual([{ at: 60, before: "SH001", after: "SH002", label: "SH001 to SH002", start: 0, duration: 120, targetUrl: `media/${"c".repeat(64)}.mp4` }]);
    const first = model.tracks[0]!.items[0]!;
    if (first.kind !== "clip") throw new Error("Expected a clip");
    expect(first.refs[0]!.facts).toEqual({ digest: COPY, bytes: 1000, mediaType: "video/mp4", frames: 180, rate: 30, keyframeInterval: 15 });
  });

  test("preserves gaps, source ranges, grade references and the measured unknown length", () => {
    const original = fixture("grade");
    const item = original.tracks[0]!.items[0]!;
    const source = { ...original, tracks: [{ ...original.tracks[0]!, items: [{ ...item, start: 20, duration: 40, description: "A first view", source: { artifactId: "take", revision: 1, digest: ORIGINAL, start: 9, duration: 40 } }, { ...item, id: "last", label: "Last", start: 100, duration: 30 }] }] };
    const asCut = { ...proxy, key: "AS_CUT", digest: `sha256:${"a".repeat(64)}` };
    const grade = { ...proxy, key: "GRADED" };
    const timeline = buildStudioReviewTimeline({ source, sourceDigest: SOURCE_DIGEST, frames: 180, rate: 30, proxies: [asCut, grade], windows: [], originalMediaTypes: { [ORIGINAL]: "audio/mpeg" } });
    const model = readTimeline(timeline);
    expect(model.duration).toBe(180);
    expect(model.tracks[0]!.items.map((clip) => [clip.item, clip.start, clip.end])).toEqual([["SH001", 20, 60], ["last", 100, 130]]);
    const first = model.tracks[0]!.items[0]!;
    if (first.kind !== "clip") throw new Error("Expected a clip");
    expect(first.original).toEqual({ track: "V1", targetUrl: `media/${"d".repeat(64)}.mp3`, range: { start: 9, duration: 40 } });
    expect(first.key).toBe("GRADED");
    expect(first.refs.map((ref) => [ref.key, ref.targetUrl])).toEqual([["AS_CUT", `media/${"a".repeat(64)}.mp4`], ["GRADED", `media/${"b".repeat(64)}.mp4`]]);
    const unknown = { ...fixture("cut"), frames: null, markers: [], tracks: [{ ...fixture("cut").tracks[0]!, items: [{ ...fixture("cut").tracks[0]!.items[0]!, duration: 1 }] }] };
    const measured = readTimeline(buildStudioReviewTimeline({ source: unknown, sourceDigest: SOURCE_DIGEST, frames: 180, rate: 30, proxies: [proxy], windows: [] }));
    expect(measured.tracks[0]!.items.map((part) => [part.start, part.end])).toEqual([[0, 180]]);
    expect(studioReviewTargetUrl(COPY, "audio/mp4")).toBe(`media/${"b".repeat(64)}.m4a`);
  });
});
