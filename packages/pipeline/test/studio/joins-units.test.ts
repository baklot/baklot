import { describe, expect, test } from "bun:test";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { hostedAccountKey, type Action } from "../../src/hosted/production-state.ts";
import { readStudioWorkflow, readStudioProductionView, loadStudioBindingState } from "../../src/hosted/studio/controller.ts";
import { StudioControllerRefused } from "../../src/hosted/studio/controller-core.ts";
import { bridgeUnit, passageUnit, studioDigest, studioProduceRefs, type StudioBindingState } from "../../src/hosted/studio/contract.ts";
import { liveResolveOutputs } from "../../src/hosted/studio/evaluation.ts";
import { bridgeGenerationRequest, makeStudioBridge, STUDIO_BRIDGE_HELD_LINE } from "../../src/hosted/studio/joins/bridges.ts";
import { passageStillSource } from "../../src/hosted/studio/joins/passage-stills.ts";
import { joinAtFrame, studioJoinHow, studioJoinLine, studioJoinsOf, studioPassageLine } from "../../src/hosted/studio/joins/joins.ts";
import { readStudioPolicy } from "../../src/hosted/studio/production.ts";
import { STUDIO_GATE_RELEASE } from "../../src/hosted/studio/release-data.ts";
import { studioUnitOf } from "../../src/hosted/studio/contract.ts";
import { studioGenerationRequest, studioStepInputs } from "../../src/hosted/studio/admission.ts";
import { enqueueStudioGeneration } from "../../src/hosted/studio/generation.ts";
import { ADDRESS, RoutedTransport, clock, lockIntent, runtimeOf } from "./fixtures/produce-flow.ts";
import { spend } from "./fixtures/l-prod-spend-setup.ts";
import { DEPS, acceptStage, makeAll, studioRuntime, variedStills, type World } from "./fixtures/l-prod-world.ts";
import { BRIDGE_ID, BRIDGE_PROMPT, seedJoinsProduction } from "./fixtures/joins-world.ts";

/**
 * W5-PASSAGES: passage and bridge units (L-IJ 3.3), the held generated bridge (3.5) and the words of a join (3.1). Built on fixture
 * F3 with a generated bridge and a stitched passage added (fixtures/joins-world.ts). No network, no spend.
 */

async function lockedWorld(): Promise<World> {
  const db = new MemoryStateDatabase();
  const release = await seedJoinsProduction(db);
  await lockIntent(db, release);
  return { db, release, rt: studioRuntime(db, release), runtime: runtimeOf(release, spend, new RoutedTransport(spend, variedStills())) };
}

const PRODUCE_UNITS = ["shot/SH01", "shot/SH02", "shot/SH03", "shot/SH04", "passage/P1", `bridge/${BRIDGE_ID}`, "audio", "cut"];

describe("units of a plan with a passage and a generated bridge", () => {
  test("studioProduceRefs lists shots, passages, bridges, audio and cut, and a unit id parses back to its unit", async () => {
    const db = new MemoryStateDatabase();
    await seedJoinsProduction(db);
    const state = await loadStudioBindingState(db, ADDRESS, null);
    if (!state.plan.ok) throw new Error(JSON.stringify(state.plan.failures));
    expect(studioProduceRefs(state).map((ref) => ref.id)).toEqual(PRODUCE_UNITS);
    expect(studioUnitOf("passage/P1")).toEqual(passageUnit("P1"));
    expect(studioUnitOf(`bridge/${BRIDGE_ID}`)).toEqual(bridgeUnit("SH02", "SH03"));
  });

  test("the intent lock gives the passage technical and review gates and the bridge its continuity and review gates, and the cut waits for both", async () => {
    const world = await lockedWorld();
    const view = await readStudioWorkflow(world.db, ADDRESS, { release: world.release });
    const produce = view.graph!.stations.find((station) => station.id === "produce")!;
    expect(produce.units.map((unit) => unit.id)).toEqual(PRODUCE_UNITS);
    expect(produce.units.find((unit) => unit.id === "passage/P1")!.gates.map((gate) => gate.id)).toEqual(["technical", "review"]);
    expect(produce.units.find((unit) => unit.id === `bridge/${BRIDGE_ID}`)!.gates.map((gate) => gate.id)).toEqual(["bridge_continuity", "review"]);
    const production = await readStudioProductionView(world.db, ADDRESS, world.release);
    const cut = production.evaluation!.units.find((unit) => unit.unit.id === "cut")!;
    expect(cut.waiting["cut_lock"]).toContain("passage/P1 is pending");
    expect(cut.waiting["cut_lock"]).toContain(`bridge/${BRIDGE_ID} is pending`);
  });

  test("a picture production's policy carries the join gate records, and an older snapshot gets them added", async () => {
    const db = new MemoryStateDatabase();
    await seedJoinsProduction(db);
    const policy = await readStudioPolicy(db, ADDRESS);
    const records = policy.gates.filter((gate) => gate.unitKind === "passage" || gate.unitKind === "bridge").map((gate) => [gate.unitKind, gate.gate, gate.authorities.join("+")]);
    expect(records).toEqual([["passage", "technical", "instrument"], ["passage", "review", "agent+human"], ["bridge", "bridge_continuity", "instrument"], ["bridge", "review", "agent+human"]]);
  });

  test("a passage resolves to its document and the accepted take of each segment, and to nothing until each segment has one", async () => {
    const db = new MemoryStateDatabase();
    await seedJoinsProduction(db);
    const state = await loadStudioBindingState(db, ADDRESS, null);
    expect(liveResolveOutputs(passageUnit("P1"), state)).toBeNull();
    const take = (shotId: string) => ({ artifactId: `take/${shotId}/1`, digest: studioDigest({ take: shotId }) });
    const accepted = new Map([["shot/SH03", take("SH03")], ["shot/SH04", take("SH04")]]);
    const resolved = { ...state, qualified: new Map([["approved", new Map()], ["accepted", accepted], ["locked", new Map()]]) } as unknown as StudioBindingState;
    const passage = state.artifacts.get("passage/P1")!;
    expect(liveResolveOutputs(passageUnit("P1"), resolved)).toEqual([studioDigest({
      passage: { artifactId: "passage/P1", revision: passage.revision, digest: passage.digest },
      takes: [take("SH03"), take("SH04")],
    })]);
    const half = { ...resolved, qualified: new Map([["approved", new Map()], ["accepted", new Map([["shot/SH03", take("SH03")]])], ["locked", new Map()]]) } as unknown as StudioBindingState;
    expect(liveResolveOutputs(passageUnit("P1"), half)).toBeNull();
    expect(liveResolveOutputs(bridgeUnit("SH02", "SH03"), resolved)).toBeNull();
  });
});

describe("a generated bridge stays held", () => {
  test("makeStudioBridge answers held before anything is queued, reserved or sent, whether or not the composite check decides", async () => {
    const world = await lockedWorld();
    const actions = async () => (await world.db.listActions(hostedAccountKey(ADDRESS.accountId), ADDRESS.productionId)).length;
    const before = await actions();
    const base = STUDIO_GATE_RELEASE().instruments["bridge-continuity-composite"]!;
    const withControls = { ...world.release, instruments: { ...world.release.instruments, "bridge-continuity-composite": { ...base, implementationDigest: base.implementationDigest ?? studioDigest({ armed: "the bridge" }), controls: { photoreal: studioDigest({ set: "photoreal" }), cel_animation: studioDigest({ set: "cel" }) } } } };
    const withoutControls = { ...world.release, instruments: { ...world.release.instruments, "bridge-continuity-composite": { ...base, controls: {} } } };
    const transition = { from: "SH02", to: "SH03", frames: 12, prompt: BRIDGE_PROMPT };
    expect(await makeStudioBridge(world.db, ADDRESS, transition, { release: withoutControls })).toEqual({ held: "unarmed", line: STUDIO_BRIDGE_HELD_LINE });
    expect(await makeStudioBridge(world.db, ADDRESS, transition, { release: withControls })).toEqual({ held: "no_route", line: STUDIO_BRIDGE_HELD_LINE });
    expect(await actions()).toBe(before);
  });

  test("a bridge request is made from the frames on both sides and a prompt, and refused without any of them", () => {
    const transition = { from: "SH02", to: "SH03", frames: 12, prompt: BRIDGE_PROMPT };
    const start = { artifactId: "take/SH02/1", digest: studioDigest("start") };
    const end = { artifactId: "take/SH03/1", digest: studioDigest("end") };
    expect(bridgeGenerationRequest(transition, { start, end })).toMatchObject({ operationClass: "shot-video", target: { kind: "bridge-take", from: "SH02", to: "SH03" }, requiredCapabilities: ["startFrame", "endFrame"] });
    expect(() => bridgeGenerationRequest(transition, { start })).toThrow(StudioControllerRefused);
    expect(() => bridgeGenerationRequest(transition, { end })).toThrow(StudioControllerRefused);
    expect(() => bridgeGenerationRequest({ ...transition, prompt: "  " }, { start, end })).toThrow(StudioControllerRefused);
  });

  test("admission refuses a generation that carries an end frame while the check is unarmed", async () => {
    const world = await lockedWorld();
    const refused = await enqueueStudioGeneration(world.db, ADDRESS, { shotId: "SH02", artifact: "take", endFrame: { artifactId: "take/SH03/1", digest: studioDigest("end") } } as never, { release: world.release, clock }).then(() => null, (error: unknown) => error);
    expect(refused).toBeInstanceOf(StudioControllerRefused);
    expect((refused as StudioControllerRefused).reasons).toContain("unarmed");
  });

  test("each layer refuses an end frame by itself: the request builder and the admission of a stored step (the enqueue copy is covered above)", async () => {
    const world = await lockedWorld();
    const state = await loadStudioBindingState(world.db, ADDRESS, world.release);
    const end = { artifactId: "take/SH03/1", digest: studioDigest("end") };
    const refusal = (run: () => unknown) => { try { run(); return null; } catch (error) { return error; } };
    const built = refusal(() => studioGenerationRequest({ state, shotId: "SH02", operationClass: "shot-still", model: { provider: "fal", model: "m" }, startFrame: null, steering: [], endFrame: end }));
    expect(built).toBeInstanceOf(StudioControllerRefused);
    expect((built as StudioControllerRefused).reasons).toContain("unarmed");
    const stored = refusal(() => studioStepInputs({} as never, { unitId: "shot/SH02", shotId: "SH02", artifact: "shot-still", operationClass: "shot-still", endFrame: { artifactId: "take/SH03/1", revision: 1, digest: studioDigest("end") } } as never));
    expect(stored).toBeInstanceOf(StudioControllerRefused);
    expect((stored as StudioControllerRefused).reasons).toContain("unarmed");
  });

  test("the driver makes the stills of the shots it can, queues and sends nothing for the bridge, and leaves the bridge unit unpassed", async () => {
    const world = await lockedWorld();
    // A stitched segment's still waits for the take before it, so SH04's still is not made yet: the driver makes what is due and stops.
    await acceptStage(world.db, "references");
    await acceptStage(world.db, "shot-plan");
    const made = await makeAll(world, DEPS);
    expect(made.map((payload) => `${payload.artifact}:${payload.shotId}`)).toEqual(["shot-still:SH01", "shot-still:SH02", "shot-still:SH03"]);
    expect(made.every((payload) => payload.unitId.startsWith("shot/") && payload.endFrame == null)).toBe(true);
    const actions = await world.db.listActions(hostedAccountKey(ADDRESS.accountId), ADDRESS.productionId);
    expect(actions.filter((action: Action) => JSON.stringify(action.payload).includes("bridge/"))).toEqual([]);
    expect(world.runtime.routed.takes.sent).toEqual([]);
    const view = await readStudioWorkflow(world.db, ADDRESS, { release: world.release });
    const bridge = view.graph!.stations.find((station) => station.id === "produce")!.units.find((unit) => unit.id === `bridge/${BRIDGE_ID}`)!;
    expect(bridge.status).not.toBe("passed");
    expect(bridge.gates.find((gate) => gate.id === "bridge_continuity")!.status).not.toBe("passed");
  });
});

describe("the words of a join", () => {
  test("a cut, a dissolve, an effect, a match and a held bridge read as the specification says, and a shortfall names the shot", async () => {
    const db = new MemoryStateDatabase();
    await seedJoinsProduction(db);
    const state = await loadStudioBindingState(db, ADDRESS, null);
    if (!state.plan.ok) throw new Error("the plan does not compile");
    const plan = state.plan.plan;
    const { joins } = studioJoinsOf(plan, state.artifacts);
    expect(joins.map((join) => `${join.kind}:${join.from}~${join.to}`)).toEqual([`contract:${BRIDGE_ID}`]);
    expect(studioJoinLine(joins[0]!, plan)).toBe(`SH02 to SH03: generated bridge over 12 frames, held. Carry the light across the change of room.`);
    expect(studioJoinHow(joins[0]!, plan, true)).toBe("generated bridge over 12 frames");
    expect(studioPassageLine(plan.passages[0]!)).toBe("P1: SH03, then SH04, made shot by shot, each starting on the last frame of the one before. One unbroken push through the warm room.");
    const thin = { ...plan, shots: plan.shots.map((shot) => shot.id === "SH02" ? { ...shot, handleFrames: 10 } : shot) };
    expect(studioJoinHow(joins[0]!, thin)).toContain("(SH02 has 10 frames to spare; this needs 12)");
    const intent = { kind: "intent" as const, from: "SH01", to: "SH02", document: { schemaVersion: 1 as const, id: "SH01~SH02", from: "SH01", to: "SH02", intent: "A new place.", method: "effect" as const, frames: 8, audioRelation: "j_cut" as const, audioOverlapFrames: 6, effect: { kind: "fade_black" as const, parameters: {} } } };
    expect(studioJoinHow(intent, plan)).toBe("fade through black over 8 frames, sound starts 6 frames before the picture (SH01 has 0 frames to spare; this needs 8)");
    expect(studioJoinHow({ ...intent, document: { ...intent.document, method: "dissolve" as const, audioRelation: "l_cut" as const, effect: undefined } }, plan)).toBe("dissolve over 8 frames, sound carries 6 frames past the cut (SH01 has 0 frames to spare; this needs 8)");
    expect(studioJoinHow({ ...intent, document: { ...intent.document, method: "cut" as const, frames: 0, audioRelation: "none" as const, effect: undefined } }, plan)).toBe("cut");
  });
});

describe("where a stitched segment's still comes from, and which join a frame belongs to", () => {
  test("a later segment starts on the previous segment's accepted take, and waits while there is none", async () => {
    const db = new MemoryStateDatabase();
    await seedJoinsProduction(db);
    const state = await loadStudioBindingState(db, ADDRESS, null);
    expect(passageStillSource(state, "SH03")).toBeNull();
    expect(passageStillSource(state, "SH01")).toBeNull();
    expect(passageStillSource(state, "SH04")).toEqual({ unavailable: "SH03 has no accepted take for SH04 to start on" });
    const take = { artifactId: "take/SH03/1", digest: studioDigest({ take: "SH03" }) };
    const accepted = { ...state, qualified: new Map([["approved", new Map()], ["accepted", new Map([["shot/SH03", take]])], ["locked", new Map()]]) } as unknown as StudioBindingState;
    expect(passageStillSource(accepted, "SH04")).toEqual({ kind: "previous_take", fromShotId: "SH03", take });
  });

  test("a note on a frame belongs to the nearest join whose window holds it, and to none outside every window", () => {
    const joins = [{ at: 48, id: "a" }, { at: 96, id: "b" }, { at: 104, id: "c" }];
    expect(joinAtFrame(joins, 50, 6)?.id).toBe("a");
    expect(joinAtFrame(joins, 100, 6)?.id).toBe("b");
    expect(joinAtFrame(joins, 101, 6)?.id).toBe("c");
    expect(joinAtFrame(joins, 70, 6)).toBeNull();
    expect(joinAtFrame([], 10, 6)).toBeNull();
  });
});
