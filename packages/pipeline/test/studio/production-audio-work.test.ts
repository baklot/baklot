import { describe, expect, test } from "bun:test";
import { type Action } from "../../src/hosted/production-state.ts";
import { readStudioArtifact, writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { loadStudioBindingState } from "../../src/hosted/studio/controller.ts";
import { writeStudioLayerArtifacts } from "../../src/hosted/studio/scope-store.ts";
import { studioAudioScratchOf, studioAudioUnitsOf } from "../../src/hosted/studio/production-audio-read.ts";
import { studioAfterChange } from "../../src/hosted/studio/change.ts";
import { outstandingStudioActions } from "../../src/hosted/studio/controller-core.ts";
import { STUDIO_GATE_ACTION_KIND } from "../../src/hosted/studio/kind.ts";
import { STUDIO_KEPT_CUE, STUDIO_KEPT_LINE } from "../../src/hosted/studio/production-audio-work.ts";
import { advanceStudioProduction } from "../../src/hosted/studio/production-work.ts";
import { studioAudioCallItems } from "../../src/hosted/studio/production-audio-stage.ts";
import { advanceStudioMediaJob } from "../../src/hosted/studio/media-jobs.ts";
import type { StudioMediaRequest } from "../../src/hosted/studio/contract.ts";
import { mediaRuntime, setCaps } from "./fixtures/l-prod-audio-spend.ts";
import { ADDRESS, clock } from "./fixtures/produce-flow.ts";
import { DEPS, WORK, type World } from "./fixtures/l-prod-world.ts";
import {
  NARRATOR_SETTINGS, acceptAnyStage, acceptAudioInputs, audioWorld, bytesOf, finishMediaAction, holdMediaAction, mediaPayloadOf, sendBackAudioStage, writeMedia,
} from "./fixtures/l-prod-audio-world.ts";

/** The operation classes of the jobs a call queued: the seeded score take is stale in this world, so a call may queue the cue while a line is held. */
async function classesOf(world: World, enqueued: readonly string[]): Promise<readonly string[]> {
  return Promise.all(enqueued.map(async (id) => (await mediaPayloadOf(world, id)).operationClass));
}

const step = (world: World) => advanceStudioProduction(world.rt, ADDRESS, WORK, DEPS);

/** One call of the driver, then the media job it queued finished: the way finished work brings the next call. */
async function makeAudioNext(world: World): Promise<{ readonly unit: string; readonly operationClass: string; readonly actionId: string } | null> {
  const stepped = await step(world);
  const actionId = stepped.enqueued[0];
  if (actionId === undefined) return null;
  const payload = await mediaPayloadOf(world, actionId);
  await finishMediaAction(world, actionId);
  return { unit: `${payload.unit.kind}/${payload.unit.id}`, operationClass: payload.operationClass, actionId };
}

describe("P5: narration, music and sound effects", () => {
  test("nothing is made until the stage's inputs are accepted", async () => {
    const world = await audioWorld();
    expect(await step(world)).toEqual({ enqueued: [], opened: [], held: [] });
    expect(await outstandingStudioActions(world.db, ADDRESS)).toEqual([]);
    await acceptAnyStage(world, "dialogue-voice");
    // Narration needs its pages too.
    expect((await step(world)).enqueued).toEqual([]);
    await acceptAnyStage(world, "pages");
    expect((await step(world)).enqueued).toHaveLength(1);
  });

  test("a narration line is one job on the speaker's cast voice, bound to the graph, and the engine is serial", async () => {
    const world = await audioWorld();
    await acceptAudioInputs(world);
    const first = await step(world);
    expect(first.enqueued).toHaveLength(1);
    const payload = await mediaPayloadOf(world, first.enqueued[0]!);
    expect(payload).toMatchObject({
      operationClass: "final-voice", stationId: "voice", unit: { kind: "narration", id: "l1" }, attempt: 2,
      draft: { kind: "speech", text: "The room is bright.", voice: { provider: "elevenLabs", id: "narrator-voice-1" }, languageCode: null, settings: NARRATOR_SETTINGS },
      result: { artifactId: "voice-take/l1/2", type: "voice-take" },
    });
    expect(payload.artifactInputDigest).toMatch(/^sha256:/);
    // While the job is outstanding another call finds it and writes nothing.
    expect(await step(world)).toEqual({ enqueued: [], opened: [], held: [] });
    expect((await outstandingStudioActions(world.db, ADDRESS)).map((action: Action) => action.id)).toEqual([...first.enqueued]);
  });

  test("lines, then cues, then beds, one at a time, each on its own class and station", async () => {
    const world = await audioWorld({ sound: true });
    await acceptAudioInputs(world);
    const made: string[] = [];
    for (let turn = 0; turn < 6; turn += 1) {
      const next = await makeAudioNext(world);
      if (next === null) break;
      made.push(`${next.operationClass}:${next.unit}`);
    }
    expect(made).toEqual(["final-voice:narration/l1", "score:score/cue-1", "sound-effect:sound/s1"]);
    const score = (await readStudioArtifact(world.db, { ...ADDRESS, artifactId: "score-take/1" }))!;
    const bed = (await readStudioArtifact(world.db, { ...ADDRESS, artifactId: "sound/s1/1" }))!;
    expect(score.pointer.type).toBe("score-take");
    expect(bed.pointer.type).toBe("sound");
  });

  test("the music request is the chosen direction at the cue's length, and the bed's is the scene's sound text", async () => {
    const world = await audioWorld({ sound: true });
    await acceptAudioInputs(world);
    await makeAudioNext(world);
    const music = await mediaPayloadOf(world, (await step(world)).enqueued[0]!);
    expect(music.draft).toMatchObject({ kind: "music", instrumental: true, durationSeconds: expect.any(Number), title: expect.stringMatching(/, cue 1$/) });
    expect((music.draft as { brief: string }).brief.length).toBeGreaterThan(0);
    await finishMediaAction(world, (await outstandingStudioActions(world.db, ADDRESS))[0]!.id);
    const bed = await mediaPayloadOf(world, (await step(world)).enqueued[0]!);
    expect(bed.draft).toEqual({ kind: "sound_effect", description: "Rain on the window", durationSeconds: expect.any(Number) });
  });

  test("a speaker with no voice on record holds, and nothing is sent", async () => {
    const world = await audioWorld({ voice: false });
    await acceptAudioInputs(world);
    const stepped = await step(world);
    expect(await classesOf(world, stepped.enqueued)).not.toContain("final-voice");
    expect(stepped.held).toContainEqual({ unit: "line/l1", reason: "rights_missing", detail: "This speaker has no voice on record." });
    expect(await classesOf(world, (await outstandingStudioActions(world.db, ADDRESS)).map((action: Action) => action.id))).not.toContain("final-voice");
  });

  test("the animatic's line is kept at no cost: the same file, a new revision, no job", async () => {
    const world = await audioWorld();
    const scratch = await writeMedia(world, "scratch-narration/l1", "scratch-narration", bytesOf("the animatic's line"));
    await acceptAudioInputs(world);
    const stepped = await step(world);
    expect(await classesOf(world, stepped.enqueued)).not.toContain("final-voice");
    expect(stepped.opened).toContain("kept:line/l1");
    const kept = (await readStudioArtifact(world.db, { ...ADDRESS, artifactId: "voice-take/l1/2" }))!;
    expect(kept.pointer.digest).toBe(scratch.digest);
    expect(kept.revision).toMatchObject({ origin: "transform", summary: STUDIO_KEPT_LINE, inputs: [{ artifactId: "scratch-narration/l1", revision: scratch.revision, digest: scratch.digest }] });
    // Kept means paid for once: the repeated call makes nothing for the line, and no action was ever written for it.
    expect((await step(world)).enqueued).not.toContainEqual(expect.stringContaining("voice"));
    const outstanding = await outstandingStudioActions(world.db, ADDRESS);
    expect(outstanding.every((action: Action) => (action.payload as { operationClass?: string }).operationClass !== "final-voice")).toBe(true);
  });

  test("the price and driver keep a generated scratch line only with the cast model", async () => {
    for (const model of ["eleven_v4", "eleven_multilingual_v2"]) {
      const world = await audioWorld({ voiceModel: model });
      await writeMedia(world, "scratch-narration/l1", "scratch-narration", bytesOf("generated by v4"), true);
      const items = await studioAudioCallItems({ rt: world.rt, address: ADDRESS, reads: { release: world.release, agentGrants: [] } }, "dialogue-voice", "accept");
      const canKeep = model === "eleven_v4";
      expect(items.some((item) => item.subject === "line/l1")).toBe(!canKeep);
      await acceptAudioInputs(world);
      const next = await step(world);
      expect(next.opened.includes("kept:line/l1")).toBe(canKeep);
      expect((await classesOf(world, next.enqueued)).includes("final-voice")).toBe(!canKeep);
    }
  });

  test("only the exact scratch revision counts for a voice inherited from a project", async () => {
    const world = await audioWorld();
    const { db, release } = world;
    const author = { kind: "person" as const, accountId: ADDRESS.accountId };
    const cast = await readStudioArtifact(db, { ...ADDRESS, artifactId: "cast" });
    await writeStudioArtifact(db, {
      lineage: { from: "human_input" }, ...ADDRESS, artifactId: "cast", type: "cast", baseRevision: cast!.pointer.revision,
      author, origin: "human_edit", summary: "Use the project cast", content: { schemaVersion: 1, members: [] },
    }, { clock });
    const narrator = { role: "narrator", id: "narrator", name: "Reader", provider: "elevenLabs", voiceId: "narrator-voice-1", model: "eleven_v4" };
    await writeStudioLayerArtifacts(db, ADDRESS.accountId, [{
      lineage: { from: "human_input" }, layer: { kind: "project", projectId: "own" }, artifactId: "cast", type: "cast",
      baseRevision: null, author, origin: "human_edit", summary: "Project voice", content: { schemaVersion: 1, members: [narrator] },
    }], { clock });
    const id = "scratch-narration/l1";
    const recorded = await writeMedia(world, id, "scratch-narration", bytesOf("the narrator"), true);
    const state = await loadStudioBindingState(db, ADDRESS, release);
    const listed = studioAudioUnitsOf(state, "voice");
    if (listed.kind !== "ready") throw new Error(listed.reason);
    const line = listed.units[0]!;
    expect(line.voicePin).toEqual({ provider: narrator.provider, model: narrator.model });
    const keep = (view: typeof state) => studioAudioScratchOf(view, line, listed.units);
    expect(keep(state)).toMatchObject(recorded);
    expect(keep(studioAfterChange(state, []))).toMatchObject(recorded);
    const original = state.artifacts.get(id)!;
    for (const update of [{ revision: original.revision + 1 }, { digest: `sha256:${"9".repeat(64)}` }]) {
      expect(keep(studioAfterChange(state, [{ ...original, ...update }]))).toBeNull();
    }
  });

  test("a generated scratch take does not add binding metadata to a cast without a model", async () => {
    const world = await audioWorld();
    await writeMedia(world, "scratch-narration/l1", "scratch-narration", bytesOf("original take"), true);
    const state = await loadStudioBindingState(world.db, ADDRESS, world.release);
    expect(state).not.toHaveProperty("scratchGenerators");
    await acceptAudioInputs(world);
    expect((await step(world)).opened).toContain("kept:line/l1");
  });

  test("a kept line that a person sends back is recorded again, never kept again", async () => {
    const world = await audioWorld();
    await writeMedia(world, "scratch-narration/l1", "scratch-narration", bytesOf("the animatic's line"));
    await acceptAudioInputs(world);
    const first = await step(world);
    expect(first.opened).toContain("kept:line/l1");
    // The cue the same call queued is finished so the engine is free.
    for (const id of first.enqueued) await finishMediaAction(world, id);
    await sendBackAudioStage(world, "voice", [{ kind: "time", ms: 0, sourceCueId: "l1" }], "Warmer.");
    const again = await step(world);
    expect(again.opened).not.toContain("kept:line/l1");
    const payload = await mediaPayloadOf(world, again.enqueued[0]!);
    expect(payload).toMatchObject({ operationClass: "final-voice", result: { artifactId: "voice-take/l1/3" } });
    expect(await readStudioArtifact(world.db, { ...ADDRESS, artifactId: "voice-take/l1/3" })).toBeNull();
  });

  test("the animatic's music is kept when the program is one cue", async () => {
    // The sound text moves the plan, which makes the seeded score take stale, so the cue is due.
    const world = await audioWorld({ sound: true });
    const scratch = await writeMedia(world, "temp-score", "temp-score", bytesOf("the animatic's music"));
    await acceptAudioInputs(world);
    await acceptAnyStage(world, "screening");
    const stepped = await step(world);
    // The line is made first (no scratch for it), so the cue is kept once the line is done.
    expect(stepped.enqueued).toHaveLength(1);
    await finishMediaAction(world, stepped.enqueued[0]!);
    const next = await step(world);
    expect(next.opened).toContain("kept:cue/1");
    const kept = (await readStudioArtifact(world.db, { ...ADDRESS, artifactId: "score-take/1" }))!;
    expect(kept.pointer.digest).toBe(scratch.digest);
    expect(kept.revision.summary).toBe(STUDIO_KEPT_CUE);
  });

  test("a job that ended held is not made again by the next call, and a later Send back makes it again", async () => {
    const world = await audioWorld();
    await acceptAudioInputs(world);
    const first = await step(world);
    await holdMediaAction(world, first.enqueued[0]!, "spend_refused", "The key's cap is reached.");
    const again = await step(world);
    expect(await classesOf(world, again.enqueued)).not.toContain("final-voice");
    expect(again.held).toContainEqual({ unit: "line/l1", reason: "not_started", detail: "Held: The key's cap is reached." });
    // The cue the call queued instead is finished; the line stays as it ended.
    for (const id of again.enqueued) await finishMediaAction(world, id);
    expect(await classesOf(world, (await step(world)).enqueued)).not.toContain("final-voice");
    await sendBackAudioStage(world, "voice", [{ kind: "time", ms: 0, sourceCueId: "l1" }], "Slower.");
    const retried = await step(world);
    expect(retried.enqueued).toEqual(first.enqueued);
    expect(await mediaPayloadOf(world, retried.enqueued[0]!)).toMatchObject({ attempt: 2, result: { artifactId: "voice-take/l1/2" } });
  });

  test("a newer Send back replans an unsent sound hold without consuming the attempt", async () => {
    const world = await audioWorld({ sound: true });
    await setCaps(world, { "final-voice": 5_000_000, score: 5_000_000, "sound-effect": 5_000_000 });
    await acceptAudioInputs(world);
    let actionId: string | undefined;
    for (let turn = 0; turn < 10; turn++) {
      const id = (await step(world)).enqueued[0];
      if (!id) break;
      if ((await mediaPayloadOf(world, id)).operationClass === "sound-effect") { actionId = id; break; }
      await finishMediaAction(world, id);
    }
    if (!actionId) throw new Error("no sound action was queued");
    const original = await mediaPayloadOf(world, actionId);
    await holdMediaAction(world, actionId, "spend_refused", "The call price is exhausted.");
    await sendBackAudioStage(world, "sound", [null], "Make the rain quieter.");
    expect((await step(world)).enqueued).toEqual([actionId]);
    const replanned = await mediaPayloadOf(world, actionId);
    expect(replanned.attempt).toBe(original.attempt);
    expect(replanned.inputDigest).not.toBe(original.inputDigest);
    expect(replanned.draft).toMatchObject({ kind: "sound_effect", description: expect.stringContaining("Make the rain quieter.") });
    const sent: StudioMediaRequest[] = [];
    const base = mediaRuntime(world);
    const runtime = {
      ...base, transport: {
        prepare: base.transport.prepare.bind(base.transport),
        async send(prepared: Parameters<typeof base.transport.send>[0]) { sent.push(prepared.handle as StudioMediaRequest); return { providerJobId: "fake-sound", pending: true as const }; },
      }
    };
    expect((await advanceStudioMediaJob(world.db, ADDRESS, actionId, runtime)).kind).toBe("sent");
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ kind: "sound_effect", description: expect.stringContaining("Make the rain quieter.") });
  });

  test("a held submission whose outcome is unknown is never made again, even by a Send back", async () => {
    const world = await audioWorld();
    await acceptAudioInputs(world);
    const first = await step(world);
    await holdMediaAction(world, first.enqueued[0]!, "submission_unknown", "The provider may have received this request.");
    await sendBackAudioStage(world, "voice", [{ kind: "time", ms: 0, sourceCueId: "l1" }], "Slower.");
    const stepped = await step(world);
    expect(await classesOf(world, stepped.enqueued)).not.toContain("final-voice");
    expect(stepped.held).toContainEqual({ unit: "line/l1", reason: "not_started", detail: "Held: The provider may have received this request." });
  });

  test("a Send back pinned to a line makes that line again as a new take, and Accept ends the ask", async () => {
    const world = await audioWorld();
    await acceptAudioInputs(world);
    await makeAudioNext(world);
    const before = (await readStudioArtifact(world.db, { ...ADDRESS, artifactId: "voice-take/l1/2" }))!;
    await sendBackAudioStage(world, "voice", [{ kind: "time", ms: 400, sourceCueId: "l1" }], "Warmer.");
    const redo = await step(world);
    const payload = await mediaPayloadOf(world, redo.enqueued[0]!);
    expect(payload).toMatchObject({ operationClass: "final-voice", unit: { id: "l1" }, result: { artifactId: "voice-take/l1/3" } });
    await finishMediaAction(world, redo.enqueued[0]!);
    expect((await readStudioArtifact(world.db, { ...ADDRESS, artifactId: "voice-take/l1/2" }))!.pointer.digest).toBe(before.pointer.digest);
    // The new take answers the ask: nothing more is made for it.
    expect((await step(world)).enqueued.filter((id) => id.includes("voice"))).toEqual([]);
  });

  test("a note pinned to nothing asks for every unit of the stage, and the words steer music and sound", async () => {
    const world = await audioWorld({ sound: true });
    await acceptAudioInputs(world);
    for (let turn = 0; turn < 4; turn += 1) if (await makeAudioNext(world) === null) break;
    await sendBackAudioStage(world, "score", [null], "Brighter strings.");
    const redo = await step(world);
    const payload = await mediaPayloadOf(world, redo.enqueued[0]!);
    expect(payload).toMatchObject({ operationClass: "score", result: { artifactId: "score-take/1" }, attempt: 3 });
    expect((payload.draft as { brief: string }).brief.endsWith("\nChange: Brighter strings.")).toBe(true);
  });

  test("the audio checks run once the takes are settled, not once for each take", async () => {
    const world = await audioWorld({ sound: true });
    await acceptAudioInputs(world);
    let audioChecks = 0;
    const counting: NonNullable<typeof DEPS.runGates> = async (rt, address, epoch) => {
      for (const action of await outstandingStudioActions(rt.db, address)) {
        const payload = action.kind === STUDIO_GATE_ACTION_KIND ? action.payload : null;
        if (payload !== null && typeof payload === "object" && !Array.isArray(payload) && payload["unitId"] === "audio") audioChecks += 1;
      }
      await DEPS.runGates!(rt, address, epoch);
    };
    for (let turn = 0; turn < 10; turn += 1) {
      const stepped = await advanceStudioProduction(world.rt, ADDRESS, WORK, { ...DEPS, runGates: counting });
      const actionId = stepped.enqueued[0];
      if (actionId !== undefined) await finishMediaAction(world, actionId);
      else if (stepped.opened.length === 0) break;
    }
    expect(audioChecks).toBe(1);
  });
});
