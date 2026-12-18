import { describe, expect, test } from "bun:test";
import type { ProductionPlanV3 } from "../../../core/src/production-plan-v3.ts";
import { hostedActionPath, type Action } from "../../src/hosted/production-state.ts";
import type { StudioArtifactSnapshot } from "../../src/hosted/studio/contract.ts";
import type { StudioReader } from "../../src/hosted/studio/controller-core.ts";
import { studioMediaStep } from "../../src/hosted/studio/media-step.ts";
import { studioProductionSteered } from "../../src/hosted/studio/production-audio.ts";
import { readStudioAudioOwed, studioAudioAnchorUnit, studioAudioFrontStep, studioAudioUnitsOf, type StudioAudioUnit } from "../../src/hosted/studio/production-audio-read.ts";
import { studioAudioCallItems } from "../../src/hosted/studio/production-audio-stage.ts";
import { readStudioLipSyncNeeds, stepStudioLipSync, type StudioLipSyncNeed } from "../../src/hosted/studio/production-lipsync.ts";
import { readStudioProductionRead } from "../../src/hosted/studio/production-read.ts";
import { readStudioTakeAsks, studioAudioReviseUnits, studioPictureReviseShot, studioProductionRevise, studioSteeringLines } from "../../src/hosted/studio/production-revise.ts";
import { readStudioProductionView } from "../../src/hosted/studio/controller.ts";
import { studioStageCallPath } from "../../src/hosted/studio/stage-calls.ts";
import { ACCOUNT, ADDRESS, clock } from "./fixtures/produce-flow.ts";
import { DEPS, WORK, acceptedWorld, sendBackStage, takesMade } from "./fixtures/l-prod-world.ts";
import { acceptAudioInputs, audioWorld, bytesOf, finishMediaAction, mediaPayloadOf, sendBackAudioStage, writeMedia } from "./fixtures/l-prod-audio-world.ts";
import { stepStudioAudio } from "../../src/hosted/studio/production-audio-work.ts";
import { advanceStudioProduction } from "../../src/hosted/studio/production-work.ts";

const plan = { fps: 24, shots: [{ id: "A", sceneId: "s1" }, { id: "B", sceneId: "s2" }] } as unknown as ProductionPlanV3;
const unit = (patch: Partial<StudioAudioUnit>): StudioAudioUnit => ({
  stage: "voice", key: "line/l1", label: "Line 1", operationClass: "final-voice", mediaUnit: { kind: "narration", id: "l1" }, take: null, current: false,
  nextArtifactId: "voice-take/l1/1", nextAttempt: 1, startFrame: null, endFrame: null, text: "Hi.", speakerId: "narrator", shotId: "A", seconds: null, ...patch,
});

describe("where a note on a stage points", () => {
  const lines = [unit({ key: "line/l1", startFrame: 0 }), unit({ key: "line/l2", startFrame: 48 })];
  const cues = [unit({ stage: "score", key: "cue/1", startFrame: 0, endFrame: 240 }), unit({ stage: "score", key: "cue/2", startFrame: 240, endFrame: 480 })];
  const beds = [unit({ stage: "sound", key: "scene/s2", startFrame: 100, endFrame: 200, shotId: null })];

  test("a note names a line by its cue id, or by the last line that has started at its time", () => {
    expect(studioAudioAnchorUnit({ kind: "time", ms: 0, sourceCueId: "l2" }, lines, plan)).toBe("line/l2");
    expect(studioAudioAnchorUnit({ kind: "time", ms: 3000 }, lines, plan)).toBe("line/l2");
    expect(studioAudioAnchorUnit({ kind: "time", ms: 500 }, lines, plan)).toBe("line/l1");
  });

  test("a note names the cue or bed whose frames hold its time, and a scene by one of its shots", () => {
    expect(studioAudioAnchorUnit({ kind: "frame", frame: 300 }, cues, plan)).toBe("cue/2");
    expect(studioAudioAnchorUnit({ kind: "time", ms: 1000 }, cues, plan)).toBe("cue/1");
    expect(studioAudioAnchorUnit({ kind: "time", ms: 0, sourceShotId: "B" }, beds, plan)).toBe("scene/s2");
  });

  test("a note pinned to nothing, or to a time before every line, names nothing", () => {
    expect(studioAudioAnchorUnit(null, lines, plan)).toBeNull();
    expect(studioAudioAnchorUnit({ kind: "time", ms: 0 }, [unit({ startFrame: 48 })], plan)).toBeNull();
  });
});

describe("what a stage's request may name", () => {
  const units = [unit({ key: "line/l1" }), unit({ key: "line/l2" })];
  test("`audio` is every unit, a key is itself, anything else is refused", () => {
    expect(studioAudioReviseUnits("audio", units)).toEqual({ ok: true, keys: ["line/l1", "line/l2"] });
    expect(studioAudioReviseUnits("line/l2", units)).toEqual({ ok: true, keys: ["line/l2"] });
    expect(studioAudioReviseUnits("line/l9", units)).toEqual({ ok: false, reason: "line/l9 is not something this stage makes." });
    expect(studioAudioReviseUnits("audio", [])).toEqual({ ok: false, reason: "The stage makes nothing yet." });
  });

  test("a picture request names a shot of the production as shot, take or still", () => {
    expect(studioPictureReviseShot("take/SH02", ["SH01", "SH02"])).toEqual({ ok: true, shotId: "SH02" });
    expect(studioPictureReviseShot("shot/SH01", ["SH01"])).toEqual({ ok: true, shotId: "SH01" });
    expect(studioPictureReviseShot("take/SH09", ["SH01"]).ok).toBe(false);
    expect(studioPictureReviseShot("audio", ["SH01"]).ok).toBe(false);
  });

  test("steering keeps its note whole at the end within the bound, and a take's lines are bounded", () => {
    expect(studioProductionSteered("a".repeat(20), "Warmer", 20)).toBe(`${"a".repeat(20 - "\nChange: Warmer".length)}\nChange: Warmer`);
    expect(studioProductionSteered("base", "Warmer", 100)).toBe("base\nChange: Warmer");
    expect(studioProductionSteered("base", "  ", 100)).toBe("base");
    expect(studioProductionSteered("a".repeat(2000), null, 1000)).toHaveLength(1000);
    expect(studioSteeringLines(`${"x".repeat(300)}\n\n second \n${"y\n".repeat(20)}`)).toHaveLength(8);
    expect(studioSteeringLines("one\ntwo")).toEqual(["one", "two"]);
    expect(studioSteeringLines("x".repeat(300))[0]).toHaveLength(200);
  });
});

/** A reader holding only the actions it is given, each at the path the engine would write it. */
function readerOf(actions: ReadonlyMap<string, Pick<Action, "status" | "result" | "updatedAtMs">>, address = ADDRESS): StudioReader {
  const byPath = new Map<string, unknown>();
  for (const [actionId, action] of actions) byPath.set(hostedActionPath(address.accountId, actionId), action);
  return { get: async <T>(path: string) => (byPath.get(path) ?? null) as T | null } as unknown as StudioReader;
}
const actionIdOf = (target: StudioAudioUnit, attempt: number) => studioMediaStep(ADDRESS, { unit: target.mediaUnit, operationClass: target.operationClass, attempt }).actionId;

describe("the first step of a unit that nothing has answered", () => {
  const target = unit({ nextAttempt: 2 });
  const ended = (outcome: object, updatedAtMs: number) => ({ status: "succeeded" as const, result: outcome as never, updatedAtMs });

  test("a step that was never queued is the unit's front; one in flight is waited for", async () => {
    expect(await studioAudioFrontStep(readerOf(new Map()), ADDRESS, target, null)).toEqual({ attempt: 2, step: { kind: "none" } });
    const running = new Map([[actionIdOf(target, 2), { status: "running" as const, result: null, updatedAtMs: 1 }]]);
    expect((await studioAudioFrontStep(readerOf(running), ADDRESS, target, null)).step.kind).toBe("in_flight");
  });

  test("a price hold keeps its attempt after Send back; another retryable hold advances", async () => {
    const held = new Map([[actionIdOf(target, 2), ended({ outcome: "held", reason: "spend_refused", detail: "Cap." }, 1000)]]);
    expect((await studioAudioFrontStep(readerOf(held), ADDRESS, target, null)).step).toMatchObject({ kind: "held", detail: "Cap." });
    expect((await studioAudioFrontStep(readerOf(held), ADDRESS, target, 500)).step.kind).toBe("held");
    expect(await studioAudioFrontStep(readerOf(held), ADDRESS, target, 2000)).toMatchObject({ attempt: 2, step: { kind: "held", reason: "spend_refused", detail: "Cap." } });
    const other = new Map([[actionIdOf(target, 2), ended({ outcome: "held", reason: "credential_unavailable", detail: "Key." }, 1000)]]);
    expect(await studioAudioFrontStep(readerOf(other), ADDRESS, target, 2000)).toEqual({ attempt: 3, step: { kind: "none" } });
  });

  test("a failed step is passed over by a later Send back, and a held submission of unknown outcome never is", async () => {
    const failed = new Map([[actionIdOf(target, 2), ended({ outcome: "failed", reason: "The provider refused.", operationId: null }, 1000)]]);
    expect((await studioAudioFrontStep(readerOf(failed), ADDRESS, target, 2000)).attempt).toBe(3);
    const unknown = new Map([[actionIdOf(target, 2), ended({ outcome: "held", reason: "submission_unknown", detail: "May have been received." }, 1000)]]);
    expect(await studioAudioFrontStep(readerOf(unknown), ADDRESS, target, 2000)).toMatchObject({ attempt: 2, step: { kind: "held", retryable: false } });
  });
});

describe("the units the production's own plan makes", () => {
  test("Narration has the plan's line with its newest take; a plan that does not compile holds", async () => {
    const world = await audioWorld();
    await acceptAudioInputs(world);
    const state = (await readStudioProductionView(world.db, ADDRESS, world.release)).state;
    const listed = studioAudioUnitsOf(state, "voice");
    if (listed.kind !== "ready") throw new Error("held");
    expect(listed.units.map((item) => [item.key, item.label, item.nextArtifactId])).toEqual([["line/l1", "Line 1", "voice-take/l1/2"]]);
    const take: StudioArtifactSnapshot | null = listed.units[0]!.take;
    expect(take?.artifactId).toBe("voice-take/l1/1");
    expect(studioAudioUnitsOf({ ...state, plan: { ok: false, failures: [] } }, "voice")).toEqual({ kind: "held", reason: "The shot list does not compile." });
  });

  test("a cast model keeps the line in the price despite current scratch and stays on the retake", async () => {
    const pin = { provider: "elevenLabs", model: "eleven_v4" };
    const world = await audioWorld({ voiceModel: pin.model });
    await writeMedia(world, "scratch-narration/l1", "scratch-narration", bytesOf("the animatic's line"));
    const ctx = { rt: world.rt, address: ADDRESS, reads: { release: world.release, agentGrants: [] } };
    expect(await studioAudioCallItems(ctx, "dialogue-voice", "accept")).toEqual([
      { stageId: "voice", operationClass: "final-voice", subject: "line/l1", quantity: 1, attempts: 1 },
    ]);

    await acceptAudioInputs(world);
    const first = await advanceStudioProduction(world.rt, ADDRESS, WORK, DEPS);
    expect(first.opened).not.toContain("kept:line/l1");
    expect(await mediaPayloadOf(world, first.enqueued[0]!)).toMatchObject({ operationClass: "final-voice", pin, result: { artifactId: "voice-take/l1/2" } });
    await finishMediaAction(world, first.enqueued[0]!);

    await sendBackAudioStage(world, "voice", [{ kind: "time", ms: 0, sourceCueId: "l1" }], "Slower.");
    const retake = await advanceStudioProduction(world.rt, ADDRESS, WORK, DEPS);
    expect(await mediaPayloadOf(world, retake.enqueued[0]!)).toMatchObject({ operationClass: "final-voice", pin, result: { artifactId: "voice-take/l1/3" } });
  });

  test("a Send back is read back as the units it asks for, and an Accept after it ends the ask", async () => {
    const world = await audioWorld();
    const state = (await readStudioProductionView(world.db, ADDRESS, world.release)).state;
    const listed = studioAudioUnitsOf(state, "voice");
    if (listed.kind !== "ready" || !state.plan.ok) throw new Error("held");
    expect(await readStudioAudioOwed(world.db, ADDRESS, "voice", listed.units, state.plan.plan)).toBeNull();
    await sendBackAudioStage(world, "voice", [null], "Slower.");
    const owed = await readStudioAudioOwed(world.db, ADDRESS, "voice", listed.units, state.plan.plan);
    expect([...owed!.units]).toEqual([["line/l1", "Slower."]]);
  });
});

describe("a request on the production", () => {
  test("a request for a unit the stage does not make is refused and wakes nothing; a valid one wakes the driver with it", async () => {
    const world = await audioWorld();
    const acts: unknown[] = [];
    const rt = { ...world.rt, production: { afterAct: async (_rt: unknown, _address: unknown, act: unknown) => { acts.push(act); return { enqueued: [], opened: [], held: [] }; } } };
    const request = (unit: string) => ({ stageId: "voice", candidateId: `cand_${"a".repeat(32)}`, generation: { unit, steeringNote: "Slower.", requirements: [] }, noteIds: [] });
    await expect(studioProductionRevise(rt, ADDRESS, request("line/l9"))).rejects.toThrow("not something this stage makes");
    await expect(studioProductionRevise(rt, ADDRESS, { ...request("line/l1"), stageId: "sources" })).rejects.toThrow("makes nothing from a request");
    // Nothing was sent back yet: an agent has nothing to answer.
    await expect(studioProductionRevise(rt, ADDRESS, request("line/l1"))).rejects.toThrow("Nothing was sent back");
    expect(acts).toEqual([]);
    await sendBackAudioStage(world, "voice", [null], "Slower.");
    await studioProductionRevise(rt, ADDRESS, request("line/l1"));
    expect(acts).toEqual([{ kind: "agent_request", stageId: "voice", candidateId: `cand_${"a".repeat(32)}` }]);
  });

  test("a request cannot widen the Send back: a shot no note names is refused, and the shots a note names are not", async () => {
    const world = await acceptedWorld();
    await takesMade(world, DEPS);
    await sendBackStage(world.db, "takes", ["SH02"], world.release);
    const acts: unknown[] = [];
    const rt = { ...world.rt, production: { afterAct: async (_rt: unknown, _address: unknown, act: unknown) => { acts.push(act); return { enqueued: [], opened: [], held: [] }; } } };
    const request = (unit: string) => ({ stageId: "takes", candidateId: `cand_${"c".repeat(32)}`, generation: { unit, steeringNote: "Closer.", requirements: [] }, noteIds: [] });
    await expect(studioProductionRevise(rt, ADDRESS, request("shot/SH01"))).rejects.toThrow("SH01 was not named by the Send back");
    expect(acts).toEqual([]);
    await studioProductionRevise(rt, ADDRESS, request("shot/SH02"));
    expect(acts).toHaveLength(1);
  });

  test("a late agent reply does not buy a second attempt: the Send back's time decides whether the line was answered", async () => {
    const world = await audioWorld();
    await acceptAudioInputs(world);
    const first = (await stepStudioAudio({ rt: { ...world.rt, media: {} as never }, address: ADDRESS, read: await readStudioProductionRead(world.rt, ADDRESS, { release: world.release, agentGrants: [] }), epoch: null, accepted: async () => true, hold: () => undefined })).enqueued;
    for (const id of first) await finishMediaAction(world, id);
    await sendBackAudioStage(world, "voice", [null], "Warmer.");
    const ctxOf = async (requested: unknown) => ({ rt: { ...world.rt, media: {} as never }, address: ADDRESS, read: await readStudioProductionRead(world.rt, ADDRESS, { release: world.release, agentGrants: [] }), epoch: null, accepted: async () => true, hold: () => undefined, requested: async (stage: string) => stage === "voice" ? requested : null }) as never;
    const voiceJobs = async (ids: readonly string[]) => (await Promise.all(ids.map((id) => mediaPayloadOf(world, id)))).filter((payload) => payload.operationClass === "final-voice");
    const answer = await stepStudioAudio(await ctxOf(null));
    expect(await voiceJobs(answer.enqueued)).toHaveLength(1);
    // The make finishes after the Send back was recorded: that take answers it.
    for (const id of answer.enqueued) await finishMediaAction(world, id, undefined, () => clock() + 60_000);
    // The line has had its attempt for that Send back. The agent's reply, stamped an hour later, asks for nothing more.
    const baseline = (await stepStudioAudio(await ctxOf(null))).enqueued;
    expect(await voiceJobs(baseline)).toEqual([]);
    // Another stage's job the call queued is finished, so nothing outstanding stands in the way of a second make.
    for (const id of baseline) await finishMediaAction(world, id);
    const late = await stepStudioAudio(await ctxOf({ units: new Map([["line/l1", "Warmer still."]]), at: Date.now() + 3_600_000 }));
    expect(await voiceJobs(late.enqueued)).toEqual([]);
  });

  test("the driver makes nothing for a stored request when no Send back names the unit", async () => {
    const world = await audioWorld();
    await acceptAudioInputs(world);
    const stepped = await advanceStudioProduction(world.rt, ADDRESS, WORK, DEPS);
    expect(await mediaPayloadOf(world, stepped.enqueued[0]!)).toMatchObject({ operationClass: "final-voice", pin: null });
    await finishMediaAction(world, stepped.enqueued[0]!);
    const read = await readStudioProductionRead(world.rt, ADDRESS, { release: world.release, agentGrants: [] });
    const asked = { units: new Map([["line/l1", "Warmer."]]), at: Date.now() + 3_600_000 };
    const ctx = { rt: { ...world.rt, media: world.rt.media ?? ({} as never) }, address: ADDRESS, read, epoch: null, accepted: async () => true, hold: () => undefined, requested: async (stage: string) => stage === "voice" ? asked : null };
    const voiceJobs = async (ids: readonly string[]) => (await Promise.all(ids.map((id) => mediaPayloadOf(world, id)))).filter((payload) => payload.operationClass === "final-voice");
    const first = (await stepStudioAudio(ctx)).enqueued;
    expect(await voiceJobs(first)).toEqual([]);
    // Any other stage's job the call queued is finished, so nothing is outstanding when the Send back is pressed.
    for (const id of first) await finishMediaAction(world, id);
    // The same stored request, with a Send back that names the line: made.
    await sendBackAudioStage(world, "voice", [null], "Warmer.");
    const again = await readStudioProductionRead(world.rt, ADDRESS, { release: world.release, agentGrants: [] });
    expect(await voiceJobs((await stepStudioAudio({ ...ctx, read: again })).enqueued)).toHaveLength(1);
  });

  test("a Send back on Takes asks a take of each shot a note is pinned to, and none of the others", async () => {
    const world = await acceptedWorld();
    await takesMade(world, DEPS);
    expect((await readStudioTakeAsks(world.rt, ADDRESS, await readStudioProductionRead(world.rt, ADDRESS, { release: world.release, agentGrants: [] }))).size).toBe(0);
    const callId = await sendBackStage(world.db, "takes", ["SH02"], world.release);
    // The fixed clock puts the call at the instant the takes were made; a person's call comes after the takes it is about.
    await world.db.transaction(async (tx) => {
      const path = studioStageCallPath(ADDRESS, "takes", callId);
      const call = await tx.get<{ readonly createdAt: string }>(path);
      tx.set(path, { ...call, createdAt: new Date(Date.parse(call!.createdAt) + 3_600_000).toISOString() });
    });
    const asks = await readStudioTakeAsks(world.rt, ADDRESS, await readStudioProductionRead(world.rt, ADDRESS, { release: world.release, agentGrants: [] }));
    expect([...asks.keys()]).toEqual(["SH02"]);
    expect(asks.get("SH02")).toMatchObject({ steering: "Change SH02.", requirements: [] });
  });
});

describe("lip sync", () => {
  test("a shot whose person speaks no recorded line needs none", async () => {
    const world = await acceptedWorld();
    expect((await readStudioLipSyncNeeds(world.rt, ADDRESS, await readStudioProductionRead(world.rt, ADDRESS, { release: world.release, agentGrants: [] }))).size).toBe(0);
  });

  test("a held need is said and nothing is queued", async () => {
    const world = await acceptedWorld();
    const read = await readStudioProductionRead(world.rt, ADDRESS, { release: world.release, agentGrants: [] });
    const held: Array<[string, string, string]> = [];
    const needs = new Map<string, StudioLipSyncNeed>([["SH02", { kind: "held", reason: "decision_required", detail: "The shot list names a different voice file than the line's current voice take." }]]);
    const queued = await stepStudioLipSync({ rt: { ...world.rt, lipSyncSpeechVerified: true }, address: ADDRESS, read, epoch: null, hold: (unit, reason, detail) => { held.push([unit, reason, detail]); } }, needs);
    expect(queued).toBeNull();
    expect(held).toEqual([["shot/SH02", "decision_required", "The shot list names a different voice file than the line's current voice take."]]);
    void ACCOUNT;
  });
});
