import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serializeOtio } from "../../../assembly/src/otio/convert.ts";
import { verifyTimelineArchive } from "../../../assembly/src/otio/archive.ts";
import { createProgramTimelineArchive } from "../../../assembly/src/program/archive.ts";
import { buildStudioHandoffTimeline, type StudioHandoffInput } from "../../src/hosted/studio/delivery/handoff.ts";

const hash = (bytes: Uint8Array | string) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

test("handoff carries picture, sound and pinned markers in a reproducible one-media archive", async () => {
  const dir = await mkdtemp(join(tmpdir(), "handoff-test-"));
  try {
    const bytes = Buffer.from("master media");
    const digest = hash(bytes);
    const media = join(dir, "master.mp4");
    await writeFile(media, bytes);
    const note = { note: { id: "note_one", stageId: "cut", madeOn: { version: 2 }, body: "Change this", anchor: { kind: "timeline", start: 4, duration: 2, rate: 24 } }, state: "open", answer: null } as StudioHandoffInput["notes"][number];
    const input: StudioHandoffInput = {
      title: "Film", production: "production_1", editDecision: { revision: 1, digest }, master: { deliverableId: "wide", artifactId: "master/wide", revision: 1, digest, mediaType: "video/mp4" }, kind: "picture", rate: 24, duration: 20, items: [
        { start: 0, duration: 10, source: { artifactId: "take/first/1", digest, inFrame: 2, outFrame: 12 } },
        { start: 10, duration: 10, source: { artifactId: "take/second/1", digest, inFrame: 0, outFrame: 10 } },
      ], captions: [{ cueId: "cue", text: "Hello", fromFrame: 2, toFrame: 8 }], chapters: [], notes: [note]
    };
    const timeline = buildStudioHandoffTimeline(input);
    expect(timeline.tracks.children.map((track) => track.name)).toEqual(["V1 Picture", "A1 Sound"]);
    expect(timeline.tracks.children[0]!.children.length).toBe(2);
    expect(timeline.tracks.markers?.map((marker) => marker.color)).toEqual(["GREEN", "RED"]);
    const text = serializeOtio(timeline);
    const archive = join(dir, "first.otioz"), second = join(dir, "second.otioz");
    for (const output of [archive, second]) await createProgramTimelineArchive({ timeline: text, timelineDigest: hash(text), media: [{ digest, path: media }], output });
    const check = await verifyTimelineArchive(archive);
    expect(check.valid).toBe(true);
    expect(check.mediaCount).toBe(1);
    expect(hash(await readFile(archive))).toBe(hash(await readFile(second)));
    await writeFile(second, Buffer.from("corrupted archive"));
    expect((await verifyTimelineArchive(second)).valid).toBe(false);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("sound handoff uses one track and retains notes without a timeline anchor", () => {
  const digest = hash("sound");
  const note = { note: { id: "note_plain", stageId: "qc", madeOn: { version: 3 }, body: "Check the ending", anchor: null }, state: "answered", answer: { body: "Done" } } as StudioHandoffInput["notes"][number];
  const timeline = buildStudioHandoffTimeline({
    title: "Podcast", production: "p", editDecision: { revision: 1, digest },
    master: { deliverableId: "audio", artifactId: "master/audio", revision: 1, digest, mediaType: "audio/mp4" },
    kind: "sound", rate: 48000, duration: 96000, items: [], captions: [],
    chapters: [{ id: "chapter-one", text: "Opening", start: 0, duration: 48000 }], notes: [note]
  });
  expect(timeline.tracks.children.map((track) => track.name)).toEqual(["A1 Sound"]);
  expect(timeline.tracks.markers?.map((marker) => marker.color)).toEqual(["BLUE"]);
  expect(timeline.metadata?.backlot).toMatchObject({
    notes: [
      { id: "note_plain", stage: "qc", version: 3, state: "answered", body: "Check the ending", answer: "Done" },
    ]
  });
});
