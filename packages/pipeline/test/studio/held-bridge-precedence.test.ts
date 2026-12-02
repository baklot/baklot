import { describe, expect, test } from "bun:test";
import type { ProductionPlanV3 } from "../../../core/src/production-plan-v3.ts";
import { INTENT_UNIT, studioDigest, studioMissingJoinUnits, studioProduceRefs, type StudioArtifactSnapshot } from "../../src/hosted/studio/contract.ts";
import { checkEditorialCandidate } from "../../src/hosted/studio/editorial/candidate-check.ts";
import { studioCutJoinsOf } from "../../src/hosted/studio/editorial/cut-joins.ts";
import { canMakeEditorial, editorialAgentContext } from "../../src/hosted/studio/editorial/cut-sheet.ts";
import { studioJoinsOf } from "../../src/hosted/studio/joins/joins.ts";
import { STUDIO_STARTER } from "../../src/hosted/studio/starter.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { readStudioProductionView } from "../../src/hosted/studio/controller.ts";
import { lockStudioIntent } from "../../src/hosted/studio/lock.ts";
import { ADDRESS, OPTIONS, lockIntent, runGate, writeDocument } from "./fixtures/produce-flow.ts";
import { BRIDGE_ID, seedJoinsProduction } from "./fixtures/joins-world.ts";
import { editorialFixture } from "./fixtures/editorial-engine.ts";

const pair = "SH001~SH002";
const bridge = { schemaVersion: 1, id: pair, from: "SH001", to: "SH002", intent: "Bridge the shots.",
  method: "generated_bridge", frames: 12, audioRelation: "none", prompt: "Bridge the shots." } as const;
const match = { schemaVersion: 1, id: pair, from: "SH001", to: "SH002", intent: "Match the shapes.",
  method: "match", frames: 0, audioRelation: "none", correspondence: "graphic" } as const;
const intent = { schemaVersion: 1, id: pair, from: "SH001", to: "SH002", intent: "Dissolve between the shots.",
  method: "dissolve", frames: 6, audioRelation: "none" } as const;
const plan = {
  fps: 30, resolution: { width: 1920, height: 1080 },
  shots: ["SH001", "SH002", "SH003"].map((id) => ({ id, sceneId: "scene", targetFrames: 60, handleFrames: 12 })),
  narration: [{ id: "L2", text: "Narration", placement: { shotId: "SH002", offsetFrames: 0 } }],
  passages: [], transitions: [bridge],
} as unknown as ProductionPlanV3;
const snapshot = (artifactId: string, type: string, content: unknown) => ({
  artifactId, type, revision: 1, digest: studioDigest(content), content, inputDigest: null,
}) as StudioArtifactSnapshot;
const script = STUDIO_STARTER.documents.find((doc) => doc.artifactId === "script")!.content;
const { timeline, sound } = editorialFixture();
const takes = new Map(timeline.items.map((item) => {
  if (item.kind !== "take") throw new Error("expected a take");
  return [item.shotId, item.take] as const;
}));
const voice = new Map([["L2", sound.placements.L2!.artifact]]);
const music = [sound.placements.M1!.artifact];
const media = { takes, voice, music, sounds: [] };
const facts = new Map([...takes.values(), ...voice.values(), ...music].map((ref) => [ref.digest, {
  frames: ref.artifactId.startsWith("score-take/") ? 180 : ref.artifactId.startsWith("voice-take/") ? 30 : 60,
  rate: 30, durationSeconds: 6,
}] as const));
const work = { stageId: "cut", kind: "make", bases: [], noteIds: [], notesStageId: null } as never;
const runtime = { db: {} } as never;
const address = { accountId: "account", productionId: "production" };

function world(contract: typeof bridge | typeof match, working: typeof intent | null) {
  const artifacts = new Map<string, StudioArtifactSnapshot>();
  artifacts.set(`transition/${pair}`, snapshot(`transition/${pair}`, "transition", contract));
  artifacts.set("script", snapshot("script", "script", script));
  if (working !== null) artifacts.set(`transition-intent/${pair}`, snapshot(`transition-intent/${pair}`, "transition-intent", working));
  const state = { plan: { ok: true as const, plan: { ...plan, transitions: [contract] } }, artifacts };
  const artifact = async (_db: unknown, input: { artifactId: string; revision?: number }) => {
    const found = artifacts.get(input.artifactId);
    return found && found.revision === input.revision ? { revision: { revision: found.revision, digest: found.digest }, content: found.content } : null;
  };
  return { state, artifact };
}

function candidate(picture: unknown) {
  return { work, base: [], documents: [{ artifactId: "timeline", content: picture }, { artifactId: "sound-edit", content: sound }], answers: [] } as never;
}
function ports(w: { state: unknown; artifact: unknown }) {
  return { production: async () => ({ state: w.state }), media: () => media, facts: async () => facts,
    artifact: w.artifact, notes: async () => [], transitions: async () => true } as never;
}
const inputs = (state: unknown) => ({ inputs: async () => ({ state, media, facts, timing: { ok: true, shots: [], lines: [], frames: 180 } }) }) as never;

describe("a working join replaces only a held contract bridge", () => {
  test("the working intent takes precedence over the bridge and is not listed as replaced", () => {
    const w = world(bridge, intent);
    const result = studioJoinsOf(w.state.plan.plan, w.state.artifacts);
    expect(result.joins).toEqual([{ kind: "intent", from: "SH001", to: "SH002", document: intent }]);
    expect(result.replaced).toEqual([]);
    expect(studioCutJoinsOf(w.state as never, new Map())).toMatchObject([{ state: "ready", picture: { method: "dissolve", frames: 6 } }]);
  });

  test("the bridge remains held when no intent exists", async () => {
    const w = world(bridge, null);
    expect(studioJoinsOf(w.state.plan.plan, w.state.artifacts).joins).toEqual([{ kind: "contract", from: "SH001", to: "SH002", document: bridge }]);
    expect(studioCutJoinsOf(w.state as never, new Map())).toMatchObject([{ state: "held", picture: null }]);
    expect(await canMakeEditorial(runtime, address, inputs(w.state))).toMatchObject({ ok: false, line: expect.stringContaining(`join_held:${pair}`) });
    expect(await checkEditorialCandidate(runtime, address, candidate(timeline), ports(w))).toContain(`join_held:${pair}`);
  });

  test("a match contract keeps precedence over the working intent", () => {
    const w = world(match, intent);
    const result = studioJoinsOf(w.state.plan.plan, w.state.artifacts);
    expect(result.joins).toEqual([{ kind: "contract", from: "SH001", to: "SH002", document: match }]);
    expect(result.replaced).toEqual([intent]);
  });

  test("the matching intent removes the held bridge from produce and its cut prerequisites", () => {
    const withIntent = world(bridge, intent);
    const withoutIntent = world(bridge, null);
    expect(studioProduceRefs(withIntent.state as never).map((unit) => unit.id)).not.toContain(`bridge/${pair}`);
    expect(studioMissingJoinUnits(withIntent.state as never, [])).toEqual([]);
    expect(studioProduceRefs(withoutIntent.state as never).map((unit) => unit.id)).toContain(`bridge/${pair}`);
    expect(studioMissingJoinUnits(withoutIntent.state as never, [])).toEqual([`bridge/${pair}`]);
  });

  test("a stored intent for another pair cannot override or suppress this bridge", () => {
    const w = world(bridge, null);
    const other = { ...intent, id: "SH002~SH003", from: "SH002", to: "SH003" };
    w.state.artifacts.set(`transition-intent/${pair}`, snapshot(`transition-intent/${pair}`, "transition-intent", other));
    expect(studioJoinsOf(w.state.plan.plan, w.state.artifacts).joins[0]).toMatchObject({ kind: "contract", document: bridge });
    expect(studioProduceRefs(w.state as never).map((unit) => unit.id)).toContain(`bridge/${pair}`);
  });

  test("an intent inside a passage or on a nonadjacent pair does not suppress a bridge unit", () => {
    const w = world(bridge, intent);
    const inPassage = { ...w.state, plan: { ok: true as const, plan: {
      ...w.state.plan.plan, passages: [{ segments: ["SH001", "SH002"] }],
    } } };
    const nonadjacent = { ...w.state, plan: { ok: true as const, plan: {
      ...w.state.plan.plan, shots: [plan.shots[0]!, plan.shots[2]!, plan.shots[1]!],
    } } };
    for (const state of [inPassage, nonadjacent]) {
      expect(studioProduceRefs(state as never).map((unit) => unit.id)).toContain(`bridge/${pair}`);
    }
  });

  test("relocking after a working intent removes the bridge from the real cut dependency graph", async () => {
    const db = new MemoryStateDatabase();
    const release = await seedJoinsProduction(db);
    await lockIntent(db, release);
    const before = await readStudioProductionView(db, ADDRESS, release);
    const cutBefore = before.evaluation!.units.find((unit) => unit.unit.id === "cut")!;
    expect(cutBefore.waiting["cut_lock"]).toContain(`bridge/${BRIDGE_ID} is pending`);
    await writeDocument(db, `transition-intent/${BRIDGE_ID}`, "transition-intent", {
      schemaVersion: 1, id: BRIDGE_ID, from: "SH02", to: "SH03", intent: "Cut between the shots.",
      method: "cut", frames: 0, audioRelation: "none",
    }, "Use a cut instead of the held bridge");
    await runGate(db, release, INTENT_UNIT, "animatic", "instrument");
    await lockStudioIntent(db, ADDRESS, { ...OPTIONS, release });
    const after = await readStudioProductionView(db, ADDRESS, release);
    expect(after.run!.run.stations.find((station) => station.slug === "produce")!.units.map((unit) => unit.id)).not.toContain(`bridge/${BRIDGE_ID}`);
    const cutAfter = after.evaluation!.units.find((unit) => unit.unit.id === "cut")!;
    expect(cutAfter.waiting["cut_lock"] ?? "").not.toContain(`bridge/${BRIDGE_ID}`);
  });

  test("a candidate following the intent and its cut sheet are accepted", async () => {
    const w = world(bridge, intent);
    const picture = structuredClone(timeline);
    picture.transitions[0] = { from: "SH001", to: "SH002", method: "dissolve", frames: 6, audioRelation: "none" };
    expect(await canMakeEditorial(runtime, address, inputs(w.state))).toEqual({ ok: true });
    expect(await checkEditorialCandidate(runtime, address, candidate(picture), ports(w))).toEqual([]);
    const sheet = await editorialAgentContext(runtime, address, work, {
      inputs: async () => ({ state: w.state, media, facts, timing: { ok: true, shots: [], lines: [], frames: 180 } }),
      bases: async () => [], artifact: w.artifact, recordTiming: async () => {},
    } as never);
    if (!sheet?.value || typeof sheet.value !== "object" || Array.isArray(sheet.value)) throw new Error("expected cut sheet");
    expect(sheet.value.joins).toEqual([expect.objectContaining({ ref: expect.objectContaining({ artifactId: `transition-intent/${pair}` }),
      document: intent, cut: expect.objectContaining({ state: "ready", picture: { method: "dissolve", frames: 6 } }) })]);
  });
});
