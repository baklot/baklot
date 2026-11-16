import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import type { ArtifactRef } from "../../../core/src/studio/common.ts";
import { validateReviewSource, type StudioReviewSource } from "../../../core/src/studio/review-media.ts";
import type { StageNoteAnchor } from "../../../core/src/studio/stage-note.ts";
import type { Json } from "../../src/hosted/production-state.ts";
import { studioAnchorPointsAt, studioAnchorShot, studioAnchorWords, validateStudioAnchor, type StudioAnchorTargets } from "../../src/hosted/studio/anchors.ts";
import { studioArtifactPointerPath, studioDigest } from "../../src/hosted/studio/contract.ts";
import type { StudioStageBinding } from "../../src/hosted/studio/stage-calls.ts";

const address = { accountId: "owner", productionId: "studio-example" };
const script: Json = { lines: [{ text: "The first line of the script." }, { text: "A second line." }] };
const document: ArtifactRef = { artifactId: "script", revision: 2, digest: studioDigest(script) };
const image: ArtifactRef = { artifactId: "shot-still/SH001/v1", revision: 1, digest: studioDigest("still one") };
const other: ArtifactRef = { artifactId: "board-study/SH002", revision: 3, digest: studioDigest("still two") };
const binding: StudioStageBinding = { artifacts: [image, other, document], evidence: [], digest: studioDigest("binding") };
const records = new Map([document, image, other].map((ref) => [studioArtifactPointerPath(address.accountId, address.productionId, ref.artifactId), { revision: ref.revision, digest: ref.digest }]));
const reader = { async get<T>(path: string): Promise<T | null> { return (records.get(path) ?? null) as T | null; } };
const checked = validateReviewSource(JSON.parse(readFileSync(new URL("../../../../contracts/studio/review-media/valid-source-cut.json", import.meta.url), "utf8")));
if (!checked.valid) throw new Error("invalid review source fixture");
const source: StudioReviewSource = { ...checked.value, tracks: checked.value.tracks.map((track) => ({ ...track, items: track.items.map((item) => item.id === "SH001"
  ? { ...item, source: { artifactId: "take/SH001", revision: 1, digest: studioDigest("take"), start: 10, duration: 60 } } : item) })) };
const targets: StudioAnchorTargets = { stageId: "animatic", version: 2, source, images: [{ ref: image, objectId: "SH001" }, { ref: other, objectId: "SH002" }], documents: [{ ref: document, content: script }] };
const words = { lineText: (artifactId: string, revision: number, path: string) => artifactId === "script" && revision === 2 && path === "/lines/0/text" ? "The first line of the script." : null };
const line = { kind: "line", artifactId: "script", path: "/lines/0/text", revision: 2, range: { from: 4, to: 14 } } as const;
const moment = { kind: "timeline", start: 45, duration: 1, rate: 30, track: null, trackLabel: null, item: null, itemLabel: null } as const;
const shot = { kind: "timeline", start: 0, duration: 60, rate: 30, track: "V1", trackLabel: "Picture", item: "SH001", itemLabel: "SH001" } as const;
const track = { kind: "timeline", start: 0, duration: 180, rate: 30, track: "A1", trackLabel: "Narration", item: null, itemLabel: null } as const;
const region = { kind: "region", frame: 0, x: 0.1, y: 0.2, width: 0.3, height: 0.4, artifact: image } as const;

async function validate(anchor: StageNoteAnchor | null, target = targets) {
  return validateStudioAnchor(reader, address, binding, anchor, target);
}

describe("stage note anchors", () => {
  test("words are printed for every kind and a line with an unreadable revision falls back", () => {
    expect(studioAnchorWords(null, words)).toBe("Not pinned");
    expect(studioAnchorWords({ kind: "frame", frame: 41 }, words)).toBe("Frame 41");
    expect(studioAnchorWords({ kind: "time", ms: 61000 }, words)).toBe("1:01");
    expect(studioAnchorWords(moment, words)).toBe("00:00:01:15");
    expect(studioAnchorWords(shot, words)).toBe("SH001, picture, 00:00:00:00 to 00:00:01:29");
    expect(studioAnchorWords(track, words)).toBe("Narration track, 00:00:00:00 to 00:00:05:29");
    expect(studioAnchorWords(region, words)).toBe("Part of the still for SH001");
    expect(studioAnchorWords({ ...region, artifact: other }, words)).toBe("Part of the sketch for SH002");
    expect(studioAnchorWords({ ...region, artifact: { ...other, artifactId: "picture/SH002" } }, words)).toBe("Part of the picture");
    expect(studioAnchorWords(line, words)).toBe('Line 1: "first line"');
    expect(studioAnchorWords({ ...line, revision: 1 }, words)).toBe("Line 1");
    expect(studioAnchorWords({ kind: "object", objectId: "SH001", digest: image.digest }, words)).toBe("SH001");
    const long = "x".repeat(61);
    expect(studioAnchorWords({ ...line, range: { from: 0, to: 61 } }, { lineText: () => long })).toBe(`Line 1: "${"x".repeat(57)}..."`);
    expect(studioAnchorShot(region)).toBe("SH001");
  });

  test("timeline, track and item are validated against exact range, ids and server labels", async () => {
    expect(await validate(moment)).toEqual(moment);
    expect(await validate(shot)).toEqual(shot);
    expect(await validate(track)).toEqual(track);
    for (const invalid of [
      { ...moment, start: 180 }, { ...moment, rate: 24 }, { ...moment, duration: 181 },
      { ...shot, item: "SH999" }, { ...shot, itemLabel: "Forged" }, { ...shot, trackLabel: "Forged" },
      { ...shot, start: 59, duration: 2 }, { ...track, track: "A9" },
    ] as StageNoteAnchor[]) await expect(validate(invalid)).rejects.toMatchObject({ code: "invalid_body" });
    await expect(validate(moment, { ...targets, source: { ...source, productionId: "another" } })).rejects.toMatchObject({ code: "invalid_body" });
  });

  test("a source with an unknown duration uses the measured review copy", async () => {
    const unknown = { ...source, frames: null, rate: null, tracks: [], markers: [], joins: null };
    await expect(validate(moment, { ...targets, source: unknown })).rejects.toMatchObject({ code: "invalid_body" });
    expect(await validate(moment, { ...targets, source: unknown, measured: { rate: 30, frames: 180 } })).toEqual(moment);
    await expect(validate({ ...moment, start: 180 }, { ...targets, source: unknown, measured: { rate: 30, frames: 180 } })).rejects.toMatchObject({ code: "invalid_body" });
  });

  test("frame and time name real frames, source shots and cues", async () => {
    const frame = { kind: "frame", frame: 3, sourceShotId: "SH001", sourceFrame: 13 } as const;
    const time = { kind: "time", ms: 100, sourceShotId: "SH001", sourceCueId: "line-1" } as const;
    expect(await validate(frame)).toEqual(frame);
    expect(await validate(time)).toEqual(time);
    for (const invalid of [
      { ...frame, frame: 180 }, { ...frame, sourceFrame: 14 }, { ...frame, sourceShotId: "SH002" },
      { ...time, ms: 6000 }, { ...time, sourceShotId: "SH002" }, { ...time, sourceCueId: "caption-1" },
    ] as StageNoteAnchor[]) await expect(validate(invalid)).rejects.toMatchObject({ code: "invalid_body" });
  });

  test("a region names the shown still, fits in it, and requires its reference when several are shown", async () => {
    expect(await validate(region)).toEqual(region);
    const { artifact: _artifact, ...unqualified } = region;
    await expect(validate(unqualified)).rejects.toMatchObject({ code: "invalid_body" });
    expect(await validate(unqualified, { ...targets, images: [targets.images[0]!] })).toEqual(region);
    for (const invalid of [
      { ...region, x: 0.9 }, { ...region, height: 0.9 }, { ...region, frame: 1 },
      { ...region, artifact: { ...image, digest: studioDigest("elsewhere") } },
    ] as StageNoteAnchor[]) await expect(validate(invalid)).rejects.toMatchObject({ code: "invalid_body" });
    const object = { kind: "object", objectId: "SH001", digest: image.digest } as const;
    expect(await validate(object)).toEqual(object);
    await expect(validate({ ...object, objectId: "SH002" })).rejects.toMatchObject({ code: "invalid_body" });
  });

  test("line anchors are limited to the shown revision and real nonempty text ranges", async () => {
    expect(await validate(line)).toEqual(line);
    for (const invalid of [
      { ...line, revision: 1 }, { ...line, path: "/lines/3/text" }, { ...line, path: "/lines/0/id" },
      { ...line, range: { from: 2, to: 2 } }, { ...line, range: { from: 3, to: 500 } },
    ]) await expect(validate(invalid)).rejects.toMatchObject({ code: "invalid_body" });
    await expect(validate(line, { ...targets, documents: [{ ref: document, content: { lines: [{ text: "changed" }] } }] })).rejects.toMatchObject({ code: "invalid_body" });
    const stale = { ...document, digest: studioDigest("stale") };
    await expect(validate(line, { ...targets, documents: [{ ref: stale, content: script }] })).rejects.toMatchObject({ code: "invalid_body" });
  });

  test("a comparison never silently points a note to moved content", () => {
    const comparison = { ...words, currentRevision: () => 2, currentArtifacts: [document, image] };
    expect(studioAnchorPointsAt(shot, source, source)).toBe("same");
    const moved: StudioReviewSource = { ...source, tracks: source.tracks.map((entry) => ({ ...entry, items: entry.items.map((item) => item.id === "SH001" && item.source !== null ? { ...item, source: { ...item.source, digest: studioDigest("new take") } } : item) })) };
    expect(studioAnchorPointsAt(shot, source, moved)).toBe("changed");
    expect(studioAnchorPointsAt(line, null, null, comparison)).toBe("same");
    expect(studioAnchorPointsAt(line, null, null, { ...comparison, currentRevision: () => 3 })).toBe("changed");
    expect(studioAnchorPointsAt(region, null, null, comparison)).toBe("same");
    expect(studioAnchorPointsAt(region, null, null, { ...comparison, currentArtifacts: [{ ...image, revision: 2 }] })).toBe("same");
    expect(studioAnchorPointsAt(region, null, null, { ...comparison, currentArtifacts: [] })).toBe("changed");
    expect(studioAnchorPointsAt({ kind: "object", objectId: "SH001", digest: image.digest }, null, null, comparison)).toBe("same");
    expect(studioAnchorPointsAt(moment, source, source)).toBeNull();
  });
});
