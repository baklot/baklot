import { describe, expect, test } from "bun:test";
import { changedAt, checkEditorialCandidate, compareCutVersions } from "../../src/hosted/studio/editorial/candidate-check.ts";
import { cutModelOf } from "../../src/hosted/studio/editorial/cut-model.ts";
import { studioDigest } from "../../src/hosted/studio/contract.ts";
import { editorialFixture } from "./fixtures/editorial-engine.ts";

const shotPin = { kind: "timeline", start: 60, duration: 60, rate: 30, track: "V1", trackLabel: "Picture", item: "SH002", itemLabel: "SH002" } as const;
const voicePin = { kind: "timeline", start: 60, duration: 30, rate: 30, track: "A1", trackLabel: "Narration", item: "L2", itemLabel: "Line 2" } as const;

describe("editorial note pins", () => {
  test("a trim of SH003 cannot answer a note on SH002; a trim of SH002 can", () => {
    const { timeline, sound, model } = editorialFixture();
    const elsewhere = structuredClone(timeline);
    const third = elsewhere.items[2]!;
    if (third.kind !== "take") throw new Error("fixture is not a take");
    third.outFrame--;
    expect(changedAt(model, cutModelOf(elsewhere, sound, new Map(), null), shotPin)).toEqual({ changed: false, what: [] });
    const there = structuredClone(timeline);
    const second = there.items[1]!;
    if (second.kind !== "take") throw new Error("fixture is not a take");
    second.outFrame--;
    const result = changedAt(model, cutModelOf(there, sound, new Map(), null), shotPin);
    expect(result.changed).toBe(true);
    expect(result.what).toContain("SH002");
  });
  test("a score adjustment cannot answer a pinned narration note", () => {
    const { timeline, sound, model } = editorialFixture();
    const scoreOnly = structuredClone(sound);
    scoreOnly.placements.M1!.volume = 0.25;
    expect(changedAt(model, cutModelOf(timeline, scoreOnly, new Map(), null), voicePin).changed).toBe(false);
    const voice = structuredClone(sound);
    voice.placements.L2!.volume = 0.75;
    expect(changedAt(model, cutModelOf(timeline, voice, new Map(), null), voicePin).changed).toBe(true);
  });
  test("removing a pinned shot counts, and an unpinned note binds both whole documents", () => {
    const { timeline, sound, model } = editorialFixture();
    const revised = structuredClone(timeline);
    revised.items.splice(1, 1);
    revised.transitions = [{ from: "SH001", to: "SH003", method: "cut", frames: 0, audioRelation: "none" }];
    const revisedSound = structuredClone(sound);
    delete revisedSound.placements.L2;
    const next = cutModelOf(revised, revisedSound, new Map(), null);
    expect(changedAt(model, next, shotPin).changed).toBe(true);
    expect(changedAt(model, model, null).changed).toBe(false);
    expect(changedAt(model, next, null).changed).toBe(true);
  });
  test("comparison counts clips independently of unchanged neighbours", () => {
    const { timeline, sound, model } = editorialFixture();
    const revised = structuredClone(timeline);
    const second = revised.items[1]!;
    if (second.kind !== "take") throw new Error("fixture is not a take");
    second.outFrame--;
    expect(compareCutVersions(model, cutModelOf(revised, sound, new Map(), null), [shotPin])).toEqual({ picture: 1, sound: 0, passagePicture: 1, passageSound: 0 });
  });
  test("candidate checks enforce accepted sources, frame bounds, joins, anchors and note answers", async () => {
    const { timeline, sound } = editorialFixture();
    const takes = new Map(timeline.items.map((item) => {
      if (item.kind !== "take") throw new Error("fixture is not a take");
      return [item.shotId, item.take] as const;
    }));
    const voice = new Map([["L2", sound.placements.L2!.artifact]]);
    const music = [sound.placements.M1!.artifact];
    const facts = new Map([...takes.values(), ...voice.values(), ...music].map((ref) =>
      [ref.digest, { frames: ref.artifactId.startsWith("score-take/") ? 180 : ref.artifactId.startsWith("voice-take/") ? 30 : 60, rate: 30, durationSeconds: 6 }] as const));
    const notes = [{ note: { id: "note_shot", anchor: shotPin } }];
    const ports = {
      production: async () => ({ state: { plan: { ok: true, plan: { fps: 30, shots: [{ id: "SH001" }, { id: "SH002" }, { id: "SH003" }], narration: [{ id: "L2", placement: { shotId: "SH002", offsetFrames: 0 } }] } }, artifacts: new Map() } }),
      media: () => ({ takes, voice, music, sounds: [] }),
      facts: async () => facts,
      artifact: async () => null,
      notes: async () => notes,
    } as never;
    const rt = { db: {} } as never;
    const address = { accountId: "account", productionId: "production" };
    const base = [
      { artifactId: "timeline", revision: 1, digest: studioDigest(timeline), content: timeline },
      { artifactId: "sound-edit", revision: 1, digest: studioDigest(sound), content: sound },
    ];
    const run = (picture = timeline, audio = sound, revise = false, answers: { noteId: string; body: string }[] = []) =>
      checkEditorialCandidate(rt, address, { work: { stageId: "cut", kind: revise ? "revise" : "make", noteIds: revise ? ["note_shot"] : [], notesStageId: revise ? "cut-review" : null },
        base: revise ? base : [], documents: [{ artifactId: "timeline", content: picture }, { artifactId: "sound-edit", content: audio }], answers } as never, ports);
    expect(await run()).toEqual([]);
    const wrongTake = structuredClone(timeline);
    if (wrongTake.items[0]!.kind !== "take") throw new Error("fixture");
    wrongTake.items[0]!.take.revision++;
    expect(await run(wrongTake)).toContain("take_not_accepted");
    const short = structuredClone(timeline);
    if (short.items[2]!.kind !== "take") throw new Error("fixture");
    short.items[2]!.outFrame++;
    expect(await run(short)).toContain("short_source");
    expect(await run({ ...timeline, fps: 24 })).toContain("wrong_rate");
    const dissolve = structuredClone(timeline);
    dissolve.transitions[0] = { ...dissolve.transitions[0]!, method: "dissolve", frames: 61 };
    expect(await run(dissolve)).toContain("handle_deficit");
    const effect = structuredClone(timeline);
    effect.transitions[0] = { ...effect.transitions[0]!, method: "effect", frames: 0 };
    expect(await run(effect)).toContain("unsupported_join");
    const orphan = structuredClone(sound);
    orphan.placements.L2!.anchor.shotId = "SH999";
    expect(await run(timeline, orphan)).toContain("anchor_missing");
    const wrongSound = structuredClone(sound);
    wrongSound.placements.L2!.artifact.revision++;
    expect(await run(timeline, wrongSound)).toContain("sound_not_accepted");
    const offShot = structuredClone(sound);
    offShot.placements.L2!.anchor.offsetFrames = 1;
    expect(await run(timeline, offShot)).toContain("line_off_shot");
    const overlap = structuredClone(sound);
    overlap.placements.L3 = { ...overlap.placements.L2!, anchor: { shotId: "SH001", offsetFrames: 50 } };
    expect(await run(timeline, overlap)).toContain("talk_over");
    const missing = { ...timeline, items: timeline.items.slice(0, 2), transitions: timeline.transitions.slice(0, 1) };
    expect(await run(missing)).toContain("shot_missing");
    expect(await run(timeline, sound, true)).toContain("nothing_changed");
    expect(await run(short, sound, true, [{ noteId: "note_shot", body: "Changed." }])).toContain("unchanged_at_note:note_shot");
    expect(await run(timeline, sound, true, [{ noteId: "note_unknown", body: "Changed." }])).toContain("unknown_note");
  });
});
