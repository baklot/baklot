import { readFileSync } from "node:fs";
import { describe, expect, test } from "bun:test";
import { validateStudioPolicySnapshot } from "../../../core/src/studio/policy.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import type { Json } from "../../src/hosted/production-state.ts";
import { writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { buildStudioBindingState } from "../../src/hosted/studio/binding-state.ts";
import { loadStudioBindingState } from "../../src/hosted/studio/controller.ts";
import { CUT_UNIT, studioDigest, type StudioBindingState, type StudioQualifiedEntry, type StudioQualifiedTable, type StudioQualifier } from "../../src/hosted/studio/contract.ts";
import { STUDIO_DEPENDENCY_GRAPH, type StudioDependencyGraph, type StudioInputRef } from "../../src/hosted/studio/dependency-graph.ts";
import { deriveEditDecision } from "../../src/hosted/studio/edit-decision.ts";
import { resolveStudioSelector, studioArtifactInputDigest, studioDecisionBinding, studioGateBinding } from "../../src/hosted/studio/graph.ts";
import { commissionStudioProduction } from "../../src/hosted/studio/production.ts";
import { editorialFixture } from "./fixtures/editorial-engine.ts";
import { placeF1Fixture } from "./fixtures/fixture-placement.ts";
import { confirmedProduceRelease, F1_PRODUCTION_ID, f1Artifacts, f1Documents, f1Policy, f1Release, mediaSnapshot } from "./fixtures/synthetic-production.ts";

// Main's exact graph bytes, not a second copy of the branch's selectors.
const MAIN_GRAPH = JSON.parse(readFileSync(new URL("./fixtures/main-studio-dependency-graph-ac3c6f447.json", import.meta.url), "utf8")) as StudioDependencyGraph;
const HEAD_GRAPH: StudioDependencyGraph = STUDIO_DEPENDENCY_GRAPH();
const ADDRESS = { accountId: "f1-account", productionId: F1_PRODUCTION_ID };
const PERSON = { kind: "person", accountId: "f1-owner" } as const;
const clock = () => Date.UTC(2026, 10, 11, 9);
const authorities = [undefined, "instrument", "agent", "human"] as const;
const qualified: StudioQualifiedTable = new Map<StudioQualifier, ReadonlyMap<string, StudioQualifiedEntry>>([
  ["approved", new Map()], ["accepted", new Map()], ["locked", new Map()],
]);

function cutPolicy() {
  const base = f1Policy();
  const record = (unitKind: "audio" | "cut", gate: string, authorities: string[], extra: Record<string, unknown> = {}) => ({
    station: "produce", unitKind, gate, authorities, instruments: [{ id: `${gate}_checks`, marking: "required" }],
    rubricDigest: studioDigest({ r: `${unitKind}-${gate}` }), configDigest: studioDigest({ c: `${unitKind}-${gate}` }), ...extra,
  });
  const parsed = validateStudioPolicySnapshot({ ...base, gates: [...base.gates,
    record("audio", "technical", ["instrument"]), record("audio", "review", ["agent"]),
    record("cut", "cut_lock", ["instrument", "human"], { humanStage: "cut", minimumHumanApprovals: 1 }),
    record("cut", "assembly", ["instrument"]),
  ] } as never);
  if (!parsed.valid) throw new Error(JSON.stringify(parsed.failures));
  return parsed.value;
}

function inputsOf(state: StudioBindingState) {
  const lock = authorities.map((authority) => {
    const result = studioGateBinding(state, CUT_UNIT, "cut_lock", authority);
    if (!result.ok) throw new Error(result.reasons.join("; "));
    return result.binding.inputDigest;
  });
  const assembly = authorities.map((authority) => {
    const result = studioGateBinding(state, CUT_UNIT, "assembly", authority);
    if (!result.ok) throw new Error(result.reasons.join("; "));
    return result.binding.inputDigest;
  });
  const decision = studioDecisionBinding(state, "cut", { kind: "production" });
  const timeline = studioArtifactInputDigest(state, "timeline");
  if (!decision.ok || !timeline.ok) throw new Error("cut inputs unavailable");
  return { lock, assembly, decision: decision.binding.inputDigest, timeline: timeline.digest };
}

/** The evaluator holds the embedded graph by reference. Swap only the cut nodes' input arrays, then always restore them. */
function inputsOnMain(state: StudioBindingState) {
  const headDecision = HEAD_GRAPH.decisions.find((node) => node.stage === "cut" && node.subject === "production");
  const mainDecision = MAIN_GRAPH.decisions.find((node) => node.stage === "cut" && node.subject === "production");
  const headNodes = HEAD_GRAPH.evidence.filter((node) => node.unitKind === "cut" && node.gate === "cut_lock");
  const mainNodes = MAIN_GRAPH.evidence.filter((node) => node.unitKind === "cut" && node.gate === "cut_lock");
  if (headDecision === undefined || mainDecision === undefined || headNodes.length !== mainNodes.length) throw new Error("cut graph nodes differ");
  const changes: { node: object; previous: readonly StudioInputRef[]; replacement: readonly StudioInputRef[] }[] = [{ node: headDecision, previous: headDecision.inputs, replacement: mainDecision.inputs }];
  for (const node of headNodes) {
    const source = mainNodes.find((item) => item.instrument === node.instrument && item.authority === node.authority);
    if (source === undefined) throw new Error(`main has no cut node for ${node.instrument}`);
    changes.push({ node, previous: node.inputs, replacement: source.inputs });
  }
  try {
    for (const { node, replacement } of changes) Object.assign(node, { inputs: replacement });
    return inputsOf(state);
  } finally {
    for (const { node, previous } of changes) Object.assign(node, { inputs: previous });
  }
}

async function storedFixture() {
  const db = new MemoryStateDatabase();
  await commissionStudioProduction(db, { ...ADDRESS, budgetLimitMicros: 5_000_000, policy: cutPolicy() }, { clock });
  await placeF1Fixture(db, ADDRESS, PERSON, clock);
  for (const doc of f1Documents().filter((item) => item.type !== "passage" && item.type !== "transition")) {
    await writeStudioArtifact(db, { lineage: { from: "human_input" }, ...ADDRESS, artifactId: doc.artifactId, type: doc.type, baseRevision: null, content: doc.content,
      author: PERSON, origin: "human_edit", summary: "Fixture document" }, { clock });
  }
  const series = f1Artifacts().find((artifact) => artifact.type === "series-state")!;
  await writeStudioArtifact(db, { lineage: { from: "human_input" }, ...ADDRESS, artifactId: "series-state", type: "series-state", baseRevision: null,
    content: series.content, author: PERSON, origin: "human_edit", summary: "Fixture series" }, { clock });
  const fixture = editorialFixture();
  const timeline = { ...fixture.timeline, items: fixture.timeline.items.slice(0, 1), transitions: [] };
  const sound = { ...fixture.sound, placements: { M1: fixture.sound.placements.M1! } };
  for (const [artifactId, content] of [["timeline", timeline], ["sound-edit", sound], ["edit-decision", deriveEditDecision(timeline, sound)]] as const) {
    await writeStudioArtifact(db, { lineage: { from: "human_input" }, ...ADDRESS, artifactId, type: artifactId, baseRevision: null, content: content as unknown as Json,
      author: PERSON, origin: "human_edit", summary: "Fixture cut" }, { clock });
  }
  return db;
}

async function storedState(db: MemoryStateDatabase): Promise<StudioBindingState> {
  return { ...await loadStudioBindingState(db, ADDRESS, f1Release()), qualified };
}

describe("cut binding parity against main ac3c6f447", () => {
  test("the join-free F1 fixture retains main's decision and lock bindings", () => {
    const docs = f1Artifacts().filter((item) => item.type !== "passage" && item.type !== "transition");
    const media = [mediaSnapshot("shot-still/f1-s1/1", "shot-still"), mediaSnapshot("take/f1-s1/1", "take"), mediaSnapshot("edit-decision", "edit-decision")];
    const state = { ...buildStudioBindingState({ productionId: "probe", artifacts: [...docs, ...media], policy: cutPolicy(), release: confirmedProduceRelease(f1Release()).release }), qualified };
    const head = inputsOf(state);
    expect(head).toEqual(inputsOnMain(state));
    expect(head.lock).toEqual(Array(4).fill("sha256:97aa13ace8b47e14a75afa9500709e9e8a7471fb80f1b73f886cc08a39e9db3e"));
    expect(head.assembly).toEqual(Array(4).fill("sha256:929bba30229749434b2c3c7cae2c3f4fc3f58d6a5774c809792ec7a1b1ccb4d0"));
    expect(head.decision).toBe("sha256:ae9c8a98fe19b074ce29a108b684988f331d66e0d7350840f541ba0c97a5b6a3");
    expect(head.timeline).toBe("sha256:1d194b4bebdb107a07b2b543eb496229759122429322d59b6eb1efd53b5d8984");
    expect(HEAD_GRAPH.decisions.find((node) => node.stage === "cut")?.voidedBy).toEqual(MAIN_GRAPH.decisions.find((node) => node.stage === "cut")?.voidedBy);
  });

  test("a stored production keeps main's bindings while added and revised joins move only the timeline derive", async () => {
    const db = await storedFixture();
    let state = await storedState(db);
    expect([...state.artifacts.values()].filter((item) => item.type === "transition" || item.type === "transition-intent" || item.type === "passage")).toEqual([]);
    let previous = inputsOf(state);
    expect(previous).toEqual(inputsOnMain(state));
    expect(previous.lock).toEqual(Array(4).fill("sha256:5ba61d9f2d5ee736fd09d517c65f4406fd77092cdf7509ed00984e054777d737"));
    expect(previous.assembly).toEqual(Array(4).fill("sha256:d5bf937d5c87571eb7aa502924b7b6271d91a8d566cc2b2dfb8327bb55345aeb"));
    expect(previous.decision).toBe("sha256:efa4eafb2947d96273daf855babfeadb09d1eb20604bf02890a2eacea7b9b179");
    expect(resolveStudioSelector(state, "transition", {})).toEqual({ selector: "transition", entries: [] });
    const intent = { schemaVersion: 1, id: "f1-s1~f1-s2", from: "f1-s1", to: "f1-s2", intent: "Fade to the next shot.",
      method: "effect", frames: 6, audioRelation: "none", effect: { kind: "fade_black", parameters: {} } };
    const transition = { schemaVersion: 1, id: "f1-s1~f1-s2", from: "f1-s1", to: "f1-s2", intent: "Match the room.",
      method: "match", frames: 12, correspondence: "graphic", audioRelation: "continuous_bed" };
    const writes = [
      { type: "transition-intent" as const, content: intent, revision: null },
      { type: "transition-intent" as const, content: { ...intent, frames: 8 }, revision: 1 },
      { type: "transition" as const, content: transition, revision: null },
      { type: "transition" as const, content: { ...transition, frames: 16 }, revision: 1 },
    ];
    for (const write of writes) {
      await writeStudioArtifact(db, { lineage: { from: "human_input" }, ...ADDRESS, artifactId: `${write.type}/f1-s1~f1-s2`, type: write.type,
        baseRevision: write.revision, content: write.content as Json, author: PERSON, origin: "human_edit", summary: "Revise transition" }, { clock });
      state = await storedState(db);
      const next = inputsOf(state);
      expect(next).toEqual(inputsOnMain(state));
      expect(next.lock).toEqual(previous.lock);
      expect(next.decision).toBe(previous.decision);
      expect(next.timeline).not.toBe(previous.timeline);
      previous = next;
    }
  });
});
