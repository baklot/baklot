import { describe, expect, test } from "bun:test";
import type { Transcript } from "../../../core/src/studio/documents/transcript.ts";
import { validateSoundEdit } from "../../../core/src/studio/documents/sound-edit.ts";
import { validateTimeline } from "../../../core/src/studio/documents/timeline.ts";
import { deriveStudioAudioCaptions } from "../../src/hosted/studio/editorial/captions.ts";
import { studioAudioFirstCut, type StudioAudioCutRecording, type StudioAudioCutRelation } from "../../src/hosted/studio/editorial/audio-cut.ts";
import { cutModelOf } from "../../src/hosted/studio/editorial/cut-model.ts";
import { cutPlan } from "../../src/hosted/studio/editorial/plans.ts";
import { checkEditValidityInstrument } from "../../src/hosted/studio/instruments/edit-validity.ts";

const digest = (c: string) => `sha256:${c.repeat(64)}`;
const recordings: StudioAudioCutRecording[] = [
  { recordingId: "R01", order: 1, file: { artifactId: "recording/R01/1", revision: 1, digest: digest("a") }, frames: 180 },
  { recordingId: "R02", order: 2, file: { artifactId: "recording/R02/1", revision: 1, digest: digest("b") }, frames: 180 },
];
const relations = new Map<string, StudioAudioCutRelation>([["R01~R02", { from: "R01", to: "R02", relation: "j_cut", overlapFrames: 45, intent: "carry" }]]);
const held = recordings.map((item) => ({ id: item.recordingId, digest: item.file.digest }));

describe("the sound-only cut", () => {
  const cut = studioAudioFirstCut(recordings, relations, 30)!;
  test("places each recording whole as a passage, with a J-cut as an overlap of exactly its frames", () => {
    expect(validateTimeline(cut.timeline).valid && validateSoundEdit(cut.soundEdit).valid).toBe(true);
    expect(cut.timeline.items.map((item) => item.kind)).toEqual(["passage", "passage"]);
    expect(cut.timeline.transitions[0]).toMatchObject({ method: "dissolve", frames: 45, audioRelation: "j_cut" });
    const model = cutModelOf(cut.timeline, cut.soundEdit, new Map(), null, null, "audio");
    expect(model.frames).toBe(315);
    expect(model.items.filter((item) => item.track === "V1")).toEqual([]);
    expect(model.items.map((item) => [item.id, item.start, item.duration])).toEqual([["R01", 0, 180], ["R02", 135, 180]]);
  });
  test("a recording not yet measured gives no cut", () => {
    expect(studioAudioFirstCut([{ ...recordings[0]!, frames: null }], new Map(), 30)).toBeNull();
  });
  test("plans a render with no picture and no frame size, from the placed voices alone", () => {
    const model = cutModelOf(cut.timeline, cut.soundEdit, new Map(), null, null, "audio");
    const plan = cutPlan({ model, width: null, height: null, duckRampFrames: 10, inputs: recordings.map((item) => ({ digest: item.file.digest, mediaType: "audio/wav", bytes: 10 })) });
    expect(plan).toMatchObject({ kind: "cut", picture: null, width: null, height: null, frames: 315 });
    expect(plan.sound && "placements" in plan.sound ? plan.sound.placements.map((item) => item.id) : []).toEqual(["R01", "R02"]);
  });
  const input = (timeline: unknown, soundEdit: unknown, recs = held) => ({ plan: null, timeline, soundEdit, accepted: null, recordings: recs, relations: [...relations.values()] });
  test("edit validity passes the cut and fails a missing recording, a stale file and an unexplained talk-over", () => {
    expect(checkEditValidityInstrument(input(cut.timeline, cut.soundEdit), undefined).result).toBe("pass");
    const missing = { ...cut.timeline, items: cut.timeline.items.slice(0, 1), transitions: [] };
    const gone = { ...cut.soundEdit, placements: { R01: cut.soundEdit.placements.R01 } };
    expect(checkEditValidityInstrument(input(missing, gone), undefined).checks.find((c) => c.check === "placed")?.result).toBe("fail");
    expect(checkEditValidityInstrument(input(cut.timeline, cut.soundEdit, [held[0]!, { id: "R02", digest: digest("c") }]), undefined).checks.find((c) => c.check === "placed")?.result).toBe("fail");
    const straight = { ...cut.timeline, transitions: [{ ...cut.timeline.transitions[0]!, method: "cut" as const, frames: 0, audioRelation: "none" as const }] };
    const talk = { ...cut.soundEdit, placements: { ...cut.soundEdit.placements, R02: { ...cut.soundEdit.placements.R02!, anchor: { shotId: "R02", offsetFrames: -30 } } } };
    expect(checkEditValidityInstrument(input(straight, talk), undefined).checks.find((c) => c.check === "handles" || c.check === "builds")?.result).toBe("fail");
  });
  test("a held recording set holds every check", () => {
    expect(checkEditValidityInstrument({ plan: null, timeline: cut.timeline, soundEdit: cut.soundEdit, accepted: null, recordings: null }, undefined).result).toBe("held");
  });
  test("captions follow the transcript's word times and caption every recording", () => {
    const model = cutModelOf(cut.timeline, cut.soundEdit, new Map(), null, null, "audio");
    const transcript = (id: string, file: StudioAudioCutRecording["file"]): [string, Transcript] => [id, { schemaVersion: 1, recordingId: id, recording: file, text: "Hello there. Second sentence here.",
      words: [{ text: "Hello", startMs: 0, endMs: 400 }, { text: "there.", startMs: 400, endMs: 1200 }, { text: "Second", startMs: 2000, endMs: 2600 }, { text: "sentence", startMs: 2600, endMs: 3200 }, { text: "here.", startMs: 3200, endMs: 4000 }] }];
    const spoken = new Map(recordings.map((item) => transcript(item.recordingId, item.file)));
    const captions = deriveStudioAudioCaptions(model, spoken)!;
    expect(captions.cues.map((cue) => cue.cueId)).toEqual(["R01-1", "R01-2", "R02-1", "R02-2"]);
    expect(captions.cues[0]).toMatchObject({ text: "Hello there.", fromFrame: 0 });
    expect(captions.cues[2]!.fromFrame).toBe(135);
    for (const cue of captions.cues) expect(cue.toFrame).toBeGreaterThan(cue.fromFrame);
    spoken.delete("R02");
    expect(deriveStudioAudioCaptions(model, spoken)).toBeNull();
  });
});
