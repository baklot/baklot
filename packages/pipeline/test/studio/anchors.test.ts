import { fixedAgentReadiness } from "./fixtures/readiness-port.ts";
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { readTimeline } from "../../../../apps/studio/web/player/otio.ts";
import type { ArtifactRef } from "../../../core/src/studio/common.ts";
import { studioAnchorLabel, studioReviewItemDuration } from "../../../core/src/studio/review-anchor.ts";
import { validateReviewSource, type StudioReviewSource } from "../../../core/src/studio/review-media.ts";
import type { StageNoteAnchor } from "../../../core/src/studio/stage-note.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import type { Json } from "../../src/hosted/production-state.ts";
import { studioAnchorPointsAt, studioAnchorShot, studioAnchorWords, validateStudioAnchor, type StudioAnchorTargets } from "../../src/hosted/studio/anchors.ts";
import { studioArtifactPointerPath, studioDigest } from "../../src/hosted/studio/contract.ts";
import { seedStarterFixture } from "./fixtures/starter-production.ts";
import { STUDIO_GATE_RELEASE } from "../../src/hosted/studio/release-data.ts";
import { buildStudioReviewTimeline } from "../../src/hosted/studio/review-timeline.ts";
import { pinStageNote, readStageNotes, type StudioStageBinding } from "../../src/hosted/studio/stage-calls.ts";
import { readStudioStageCallView } from "../../src/hosted/studio/stage-view.ts";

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
const source: StudioReviewSource = {
  ...checked.value, tracks: checked.value.tracks.map((track) => ({
    ...track, items: track.items.map((item) => item.id === "SH001"
      ? { ...item, source: { artifactId: "take/SH001", revision: 1, digest: studioDigest("take"), start: 10, duration: 60 } } : item)
  }))
};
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

function playerModel(reviewSource: StudioReviewSource) {
  return readTimeline(buildStudioReviewTimeline({
    source: reviewSource, sourceDigest: studioDigest(reviewSource), frames: 180, rate: 30, proxies: [], windows: [],
  }));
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

  test("a known-length clip uses the player's start and duration even if the displayed range is clipped", async () => {
    const picture = playerModel(source).tracks[0]!, item = picture.items[1]!;
    const pin = {
      kind: "timeline" as const, start: item.start + 5, duration: item.end - item.start - 10, rate: 30,
      track: picture.id, trackLabel: picture.label.slice(0, 200), item: item.item, itemLabel: item.short.slice(0, 200)
    };
    expect([item.start, item.end]).toEqual([60, 180]);
    await expect(validate(pin)).resolves.toEqual(pin);
    await expect(validate({ ...pin, start: item.start - 1 })).rejects.toMatchObject({ code: "invalid_body" });
    await expect(validate({ ...pin, duration: item.end - pin.start + 1 })).rejects.toMatchObject({ code: "invalid_body" });
  });

  test("a source with an unknown duration uses the measured review copy", async () => {
    const unknown = { ...source, frames: null, rate: null, tracks: [], markers: [], joins: null };
    await expect(validate(moment, { ...targets, source: unknown })).rejects.toMatchObject({ code: "invalid_body" });
    expect(await validate(moment, { ...targets, source: unknown, measured: { rate: 30, frames: 180 } })).toEqual(moment);
    await expect(validate({ ...moment, start: 180 }, { ...targets, source: unknown, measured: { rate: 30, frames: 180 } })).rejects.toMatchObject({ code: "invalid_body" });
  });

  test("the timeline, player label helper and validator agree on an unknown item with 201-character labels", async () => {
    const long = "x".repeat(201), first = source.tracks[0]!;
    const unknown: StudioReviewSource = {
      ...source, frames: null, rate: null, markers: [], joins: null,
      tracks: [{ ...first, label: long, items: [{ ...first.items[0]!, label: long, start: 0, duration: 1, source: null }] }]
    };
    const model = playerModel(unknown), picture = model.tracks[0]!, item = picture.items[0]!;
    expect(item.end - item.start).toBe(studioReviewItemDuration(null, 180, 1));
    expect(studioReviewItemDuration(180, 180, 1)).toBe(1);
    const pin = {
      kind: "timeline" as const, start: item.start, duration: item.end - item.start, rate: model.rate,
      track: picture.id, trackLabel: studioAnchorLabel(picture.label), item: item.item, itemLabel: studioAnchorLabel(item.short)
    };
    expect(pin.trackLabel).toBe("x".repeat(200));
    expect(pin.itemLabel).toBe("x".repeat(200));
    await expect(validate(pin, { ...targets, source: unknown, measured: { rate: 30, frames: 180 } })).resolves.toEqual(pin);
    await expect(validate({ ...pin, itemLabel: `${"x".repeat(199)}z` }, { ...targets, source: unknown, measured: { rate: 30, frames: 180 } }))
      .rejects.toMatchObject({ code: "invalid_body" });
  });

  test("regression: an unknown-length shot uses the measured player span", async () => {
    const first = source.tracks[0]!;
    const unknown: StudioReviewSource = {
      ...source, frames: null, rate: null, markers: [], joins: null,
      tracks: [{ ...first, items: [{ ...first.items[0]!, start: 0, duration: 1, source: null }] }]
    };
    expect(validateReviewSource(unknown).valid).toBe(true);
    const model = playerModel(unknown);
    const picture = model.tracks[0]!, item = picture.items[0]!;
    expect([item.start, item.end, model.rate]).toEqual([0, 180, 30]);
    const pin = {
      kind: "timeline" as const, start: item.start, duration: item.end - item.start, rate: model.rate,
      track: picture.id, trackLabel: picture.label.slice(0, 200), item: item.item, itemLabel: item.short.slice(0, 200)
    };
    expect(pin).toEqual({ ...shot, duration: 180 });
    const target = { ...targets, source: unknown, measured: { rate: 30, frames: 180 } };
    await expect(validate(pin, target)).resolves.toEqual(pin);
    await expect(validate({ ...pin, duration: 181 }, target)).rejects.toMatchObject({ code: "invalid_body" });
    await expect(validate({ ...pin, start: 1, duration: 180 }, target)).rejects.toMatchObject({ code: "invalid_body" });
    await expect(validate({ ...pin, rate: 24 }, target)).rejects.toMatchObject({ code: "invalid_body" });
  });

  test("regression: an unknown-length shot accepts a frame near its measured end", async () => {
    const first = source.tracks[0]!;
    const unknown: StudioReviewSource = {
      ...source, frames: null, rate: null, markers: [], joins: null,
      tracks: [{ ...first, items: [{ ...first.items[0]!, start: 0, duration: 1, source: null }] }]
    };
    const target = { ...targets, source: unknown, measured: { rate: 30, frames: 180 } };
    const pin = { kind: "frame" as const, frame: 179, sourceShotId: "SH001" };
    await expect(validate(pin, target)).resolves.toEqual(pin);
    await expect(validate({ ...pin, frame: 180 }, target)).rejects.toMatchObject({ code: "invalid_body" });
    await expect(validate({ ...pin, sourceShotId: "SH999" }, target)).rejects.toMatchObject({ code: "invalid_body" });
  });

  test("regression: an unknown-length shot accepts a time near its measured end", async () => {
    const first = source.tracks[0]!;
    const unknown: StudioReviewSource = {
      ...source, frames: null, rate: null, markers: [], joins: null,
      tracks: [{ ...first, items: [{ ...first.items[0]!, start: 0, duration: 1, source: null }] }]
    };
    const target = { ...targets, source: unknown, measured: { rate: 30, frames: 180 } };
    const pin = { kind: "time" as const, ms: 5900, sourceShotId: "SH001" };
    await expect(validate(pin, target)).resolves.toEqual(pin);
    await expect(validate({ ...pin, ms: 6000 }, target)).rejects.toMatchObject({ code: "invalid_body" });
    await expect(validate({ ...pin, sourceShotId: "SH999" }, target)).rejects.toMatchObject({ code: "invalid_body" });
  });

  test("regression: the player's bounded track label is accepted and a forged label is refused", async () => {
    const long = "x".repeat(201);
    const changed: StudioReviewSource = { ...source, tracks: source.tracks.map((entry) => entry.id === "V1" ? { ...entry, label: long } : entry) };
    const picture = playerModel(changed).tracks[0]!;
    const pin = {
      kind: "timeline" as const, start: 0, duration: 180, rate: 30,
      track: picture.id, trackLabel: picture.label.slice(0, 200), item: null, itemLabel: null
    };
    expect(pin.trackLabel).toBe("x".repeat(200));
    await expect(validate(pin, { ...targets, source: changed })).resolves.toEqual(pin);
    await expect(validate({ ...pin, trackLabel: `${"x".repeat(199)}y` }, { ...targets, source: changed })).rejects.toMatchObject({ code: "invalid_body" });
  });

  test("regression: the player's bounded item label is accepted and a forged label is refused", async () => {
    const long = "y".repeat(201);
    const changed: StudioReviewSource = {
      ...source, tracks: source.tracks.map((entry) => entry.id !== "V1" ? entry :
        { ...entry, items: entry.items.map((item) => item.id === "SH001" ? { ...item, label: long } : item) })
    };
    const picture = playerModel(changed).tracks[0]!, item = picture.items[0]!;
    const pin = {
      kind: "timeline" as const, start: item.start, duration: item.end - item.start, rate: 30,
      track: picture.id, trackLabel: picture.label.slice(0, 200), item: item.item, itemLabel: item.short.slice(0, 200)
    };
    expect(pin.itemLabel).toBe("y".repeat(200));
    await expect(validate(pin, { ...targets, source: changed })).resolves.toEqual(pin);
    await expect(validate({ ...pin, itemLabel: `${"y".repeat(199)}z` }, { ...targets, source: changed })).rejects.toMatchObject({ code: "invalid_body" });
  });

  test("bounded player labels use UTF-16 code units on both the track and item", async () => {
    const label = `${"x".repeat(199)}\u{1D11E}tail`;
    const changed: StudioReviewSource = {
      ...source, tracks: source.tracks.map((entry) => entry.id !== "V1" ? entry :
        { ...entry, label, items: entry.items.map((item) => item.id === "SH001" ? { ...item, label } : item) })
    };
    const picture = playerModel(changed).tracks[0]!, item = picture.items[0]!;
    const pin = {
      kind: "timeline" as const, start: item.start, duration: item.end - item.start, rate: 30,
      track: picture.id, trackLabel: picture.label.slice(0, 200), item: item.item, itemLabel: item.short.slice(0, 200)
    };
    expect(pin.trackLabel.length).toBe(200);
    expect(pin.itemLabel.length).toBe(200);
    await expect(validate(pin, { ...targets, source: changed })).resolves.toEqual(pin);
    await expect(validate({ ...pin, itemLabel: "x".repeat(199) }, { ...targets, source: changed })).rejects.toMatchObject({ code: "invalid_body" });
  });

  test("regression: duplicate item ids resolve in playback order, not source array order", async () => {
    const first = source.tracks[0]!, earlier = first.items[0]!, later = first.items[1]!;
    const changed: StudioReviewSource = {
      ...source, tracks: [
        { ...first, items: [{ ...later, id: earlier.id, label: "Later" }, { ...earlier, label: "Earlier" }] },
        ...source.tracks.slice(1),
      ]
    };
    expect(validateReviewSource(changed).valid).toBe(true);
    const picture = playerModel(changed).tracks[0]!, item = picture.items[0]!;
    expect([item.start, item.short]).toEqual([0, "Earlier"]);
    const pin = {
      kind: "timeline" as const, start: item.start, duration: item.end - item.start, rate: 30,
      track: picture.id, trackLabel: picture.label.slice(0, 200), item: item.item, itemLabel: item.short.slice(0, 200)
    };
    await expect(validate(pin, { ...targets, source: changed })).resolves.toEqual(pin);
    const reordered: StudioReviewSource = {
      ...changed, tracks: [
        { ...changed.tracks[0]!, items: [...changed.tracks[0]!.items].reverse() }, ...changed.tracks.slice(1),
      ]
    };
    expect(studioAnchorPointsAt(pin, changed, reordered)).toBe("same");
    await expect(validate({ ...pin, itemLabel: "Later" }, { ...targets, source: changed })).rejects.toMatchObject({ code: "invalid_body" });
  });

  test("review source ids with spaces and slashes round-trip through the stored note", async () => {
    const db = new MemoryStateDatabase();
    const rt = { db, clock: () => Date.UTC(2026, 10, 16), leaseMs: 30_000, maxClockSkewMs: 1000, isProven: () => false, agentReadiness: fixedAgentReadiness(), interpreter: null };
    const person = { kind: "person" as const, accountId: "source_id_owner" };
    const productionId = await seedStarterFixture(rt, person.accountId, "Source ids", "source-id-regression");
    const production = { accountId: person.accountId, productionId };
    const view = await readStudioStageCallView(rt, production, person, "brief", {
      reads: { release: STUDIO_GATE_RELEASE(), agentGrants: [] }, hasPasskey: false, timeZone: "UTC",
    });
    const first = source.tracks[0]!;
    const changed: StudioReviewSource = {
      ...source, productionId, stageId: "brief", version: view.version!, tracks: [
        { ...first, id: "Picture 1", items: [{ ...first.items[0]!, id: "shot/1" }] },
      ],
    };
    expect(validateReviewSource(changed).valid).toBe(true);
    const model = playerModel(changed), picture = model.tracks[0]!, item = picture.items[0]!;
    const pin = {
      kind: "timeline" as const, start: item.start, duration: item.end - item.start, rate: model.rate,
      track: picture.id, trackLabel: picture.label.slice(0, 200), item: item.item, itemLabel: item.short.slice(0, 200)
    };
    expect(pin.track).toBe("Picture 1");
    expect(pin.item).toBe("shot/1");
    const validation = { stageId: "brief" as const, version: view.version, source: changed, images: [], documents: [] };
    await expect(validateStudioAnchor(db, production, view.binding, pin, validation)).resolves.toEqual(pin);
    await expect(validateStudioAnchor(db, production, view.binding, { ...pin, item: "shot/2" }, validation)).rejects.toMatchObject({ code: "invalid_body" });
    await expect(validateStudioAnchor(db, production, view.binding, { ...pin, track: "Picture 2" }, validation)).rejects.toMatchObject({ code: "invalid_body" });
    const created = await pinStageNote(rt, production, { expectedEpoch: null, person, view, clientViewDigest: view.viewDigest, body: "Change this shot.", anchor: pin, targets: validation });
    expect((await readStageNotes(db, production, "brief")).find((entry) => entry.note.id === created.noteId)?.note.anchor).toEqual(pin);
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
    const edge = { ...region, x: 0.125, y: 0.25, width: 0.875, height: 0.75 };
    await expect(validate(edge)).resolves.toEqual(edge);
    expect(studioAnchorWords(edge, words)).toBe("Part of the still for SH001");
    await expect(validate({ ...edge, width: 0.8751 })).rejects.toMatchObject({ code: "invalid_body" });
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

  test("a document selection uses UTF-16 offsets and server-owned line words", async () => {
    const text = "A\u{1D11E}B";
    const content: Json = { lines: [{ text }] };
    const ref = { ...document, digest: studioDigest(content) };
    const docBinding = { ...binding, artifacts: [ref] };
    const docReader = {
      async get<T>(path: string): Promise<T | null> {
        return (path === studioArtifactPointerPath(address.accountId, address.productionId, ref.artifactId)
          ? { revision: ref.revision, digest: ref.digest } : null) as T | null;
      }
    };
    const pin = { ...line, range: { from: 1, to: 3 } };
    const validation = { ...targets, images: [], documents: [{ ref, content }] };
    await expect(validateStudioAnchor(docReader, address, docBinding, pin, validation)).resolves.toEqual(pin);
    expect(studioAnchorWords(pin, { lineText: () => text })).toBe('Line 1: "\u{1D11E}"');
    await expect(validateStudioAnchor(docReader, address, docBinding, { ...pin, range: { from: 1, to: 5 } }, validation))
      .rejects.toMatchObject({ code: "invalid_body" });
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
