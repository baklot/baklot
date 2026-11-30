import { describe, expect, test } from "bun:test";
import { checkEditorialCandidate } from "../../src/hosted/studio/editorial/candidate-check.ts";
import { editorialAgentContext } from "../../src/hosted/studio/editorial/cut-sheet.ts";
import { CUT_UNIT, studioDigest, studioPassageResolve, type StudioBindingState } from "../../src/hosted/studio/contract.ts";
import { studioArtifactCurrency, studioArtifactInputDigest, studioDecisionBinding, studioGateBinding } from "../../src/hosted/studio/graph.ts";
import { STUDIO_STARTER } from "../../src/hosted/studio/starter.ts";
import { loadStudioStageRegistry } from "../../src/hosted/studio/stage-registry.ts";
import { editorialFixture } from "./fixtures/editorial-engine.ts";
import { releaseForTests } from "./fixtures/change-harness.ts";
import type { Json } from "../../src/hosted/production-state.ts";

const address = { accountId: "account", productionId: "production" };
const runtime = { db: {} } as never;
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
const plan = {
  fps: 30, resolution: { width: 1920, height: 1080 },
  shots: ["SH001", "SH002", "SH003"].map((id) => ({ id, sceneId: "scene", targetFrames: 60 })),
  narration: [{ id: "L2", text: "Narration", placement: { shotId: "SH002", offsetFrames: 0 } }],
  passages: [], transitions: [],
};
const fade = { schemaVersion: 1, id: "SH001~SH002", from: "SH001", to: "SH002", intent: "Fade to the next shot.",
  method: "effect", frames: 6, audioRelation: "none", effect: { kind: "fade_black", parameters: {} } } as const;
const script = STUDIO_STARTER.documents.find((doc) => doc.artifactId === "script")!.content;
const snapshot = (content: unknown, revision = 1) => ({ artifactId: "transition-intent/SH001~SH002", type: "transition-intent", revision,
  digest: studioDigest(content), content, inputDigest: null });
function world(content: unknown = fade, revision = 1) {
  const intent = snapshot(content, revision);
  const state = { plan: { ok: true, plan }, artifacts: new Map([
    [intent.artifactId, intent], ["script", { artifactId: "script", type: "script", revision: 1, digest: studioDigest(script), content: script, inputDigest: null }],
  ]) };
  const reads: { artifactId: string; revision?: number }[] = [];
  const artifact = async (_db: unknown, input: { artifactId: string; revision?: number }) => {
    reads.push(input);
    if (input.artifactId !== intent.artifactId || input.revision !== intent.revision) return null;
    return { revision: { revision: intent.revision, digest: intent.digest }, content: intent.content };
  };
  return { intent, state, reads, artifact };
}
const work = { stageId: "cut", kind: "make", noteIds: [], notesStageId: null } as never;
const candidate = (picture: unknown) => ({ work, base: [], documents: [
  { artifactId: "timeline", content: picture }, { artifactId: "sound-edit", content: sound },
], answers: [] }) as never;
function ports(w: { state: unknown; artifact: unknown }) {
  return { production: async () => ({ state: w.state }), media: () => media, facts: async () => facts, artifact: w.artifact, notes: async () => [] } as never;
}

describe("accepted editorial joins", () => {
  test("the cut sheet supplies the exact accepted transition revision and digest", async () => {
    const w = world();
    const result = await editorialAgentContext(runtime, address, work, {
      inputs: async () => ({ state: w.state, media, facts, timing: { ok: true, shots: [], lines: [], frames: 180 } }),
      bases: async () => [], artifact: w.artifact, recordTiming: async () => {},
    } as never);
    expect(result?.kind).toBe("cut-sheet");
    if (!result?.value || typeof result.value !== "object" || Array.isArray(result.value)) throw new Error("expected cut sheet");
    expect(result.value.joins).toEqual([{ ref: { artifactId: w.intent.artifactId, revision: 1, digest: w.intent.digest }, document: fade }]);
    expect(result.value.rules).toEqual({ lineOnShot: true, answers: "Answer only a note whose pin you changed.",
      joins: "Keep the listed joins. Revise Transitions before changing one. A match is a cut; a generated bridge is held." });
    expect(w.reads).toContainEqual(expect.objectContaining({ artifactId: w.intent.artifactId, revision: 1 }));
  });

  test("an intent whose pinned revision or digest cannot be read is not silently dropped", async () => {
    const w = world();
    const bad = { ...w, artifact: async (_db: unknown, input: { artifactId: string; revision?: number }) => {
      const found = await w.artifact(_db, input);
      return found === null ? null : { ...found, revision: { ...found.revision, digest: studioDigest("wrong revision") } };
    } };
    await expect(checkEditorialCandidate(runtime, address, candidate(timeline), ports(bad))).rejects.toThrow("accepted Transitions intent");
    await expect(editorialAgentContext(runtime, address, work, {
      inputs: async () => ({ state: bad.state, media, facts, timing: { ok: true, shots: [], lines: [], frames: 180 } }),
      bases: async () => [], artifact: bad.artifact, recordTiming: async () => {},
    } as never)).rejects.toThrow("accepted Transitions intent");
  });

  test("the candidate must keep every accepted join until the intent is revised", async () => {
    const w = world();
    const refusal = await checkEditorialCandidate(runtime, address, candidate(timeline), ports(w));
    expect(refusal.join(" ")).toContain("SH001 to SH002");
    expect(refusal.join(" ")).toContain("Transitions");
    const matching = structuredClone(timeline);
    matching.transitions[0] = { from: fade.from, to: fade.to, method: fade.method, frames: fade.frames,
      audioRelation: fade.audioRelation, effect: structuredClone(fade.effect) };
    expect(await checkEditorialCandidate(runtime, address, candidate(matching), ports(w))).toEqual([]);
    for (const changed of [
      { ...matching.transitions[0]!, frames: 5 },
      { ...matching.transitions[0]!, audioRelation: "continuous_bed" },
      { ...matching.transitions[0]!, effect: { kind: "fade_white", parameters: {} } },
    ]) {
      const wrong = structuredClone(matching);
      wrong.transitions[0] = changed as typeof wrong.transitions[number];
      expect((await checkEditorialCandidate(runtime, address, candidate(wrong), ports(w))).join(" ")).toContain("SH001 to SH002");
    }
    const reordered = structuredClone(timeline);
    reordered.items = [reordered.items[1]!, reordered.items[0]!, reordered.items[2]!];
    reordered.transitions = [{ from: "SH002", to: "SH001", method: "cut", frames: 0, audioRelation: "none" },
      { from: "SH001", to: "SH003", method: "cut", frames: 0, audioRelation: "none" }];
    expect((await checkEditorialCandidate(runtime, address, candidate(reordered), ports(w))).join(" ")).toContain("SH001 to SH002");
    const revised = { schemaVersion: 1, id: fade.id, from: fade.from, to: fade.to, intent: "Cut directly.", method: "cut", frames: 0, audioRelation: "none" };
    expect(await checkEditorialCandidate(runtime, address, candidate(timeline), ports(world(revised, 2)))).toEqual([]);
  });

  test("a join to a resolved passage uses the boundary segment", async () => {
    const w = world();
    const passagePlan = { ...plan, passages: [{ id: "P1", segments: ["SH002", "SH003"] }] };
    const passage = { artifactId: "passage/P1", type: "passage", revision: 1, digest: studioDigest("passage"), content: null, inputDigest: null };
    const qualified = new Map([["accepted", new Map([...takes].map(([id, ref]) => [`shot/${id}`, ref]))]]);
    const state = { ...w.state, plan: { ok: true, plan: passagePlan }, artifacts: new Map([...w.state.artifacts, [passage.artifactId, passage]]), qualified };
    const resolved = studioPassageResolve(state as never, "P1");
    if (!resolved) throw new Error("passage did not resolve");
    const picture = { ...timeline, items: [timeline.items[0]!, { kind: "passage", passageId: "P1", digest: resolved.digest, durationInFrames: 120 }],
      transitions: [{ from: "SH001", to: "P1", method: "cut", frames: 0, audioRelation: "none" }] };
    const passagePorts = { production: async () => ({ state, evaluation: { graph: { stations: [{ units: [{ id: "passage/P1", status: "passed", gates: [] }] }] } } }),
      media: () => media, facts: async () => facts, artifact: w.artifact, notes: async () => [] } as never;
    expect((await checkEditorialCandidate(runtime, address, candidate(picture), passagePorts)).join(" ")).toContain("SH001 to SH002");
    picture.transitions[0] = { from: "SH001", to: "P1", method: "effect", frames: 6, audioRelation: "none", effect: fade.effect } as typeof picture.transitions[number];
    expect(await checkEditorialCandidate(runtime, address, candidate(picture), passagePorts)).toEqual([]);
  });

  test("contract joins replace working intents and a held bridge cannot become a cut", async () => {
    const w = world();
    const match = { schemaVersion: 1, id: fade.id, from: fade.from, to: fade.to, intent: "Match their shapes.",
      method: "match", frames: 0, correspondence: "graphic", audioRelation: "none" };
    const contractWorld = (document: object) => {
      const ref = { artifactId: `transition/${fade.id}`, revision: 3, digest: studioDigest(document) };
      const state = { ...w.state, plan: { ok: true, plan: { ...plan, transitions: [document] } },
        artifacts: new Map([...w.state.artifacts, [ref.artifactId, { ...ref, type: "transition", content: document, inputDigest: null }]]) };
      const artifact = async (db: unknown, input: { artifactId: string; revision?: number }) => input.artifactId === ref.artifactId && input.revision === ref.revision
        ? { revision: ref, content: document } : w.artifact(db, input);
      return { state, artifact, ref };
    };
    const current = contractWorld(match);
    const sheet = await editorialAgentContext(runtime, address, work, {
      inputs: async () => ({ state: current.state, media, facts, timing: { ok: true, shots: [], lines: [], frames: 180 } }),
      bases: async () => [], artifact: current.artifact, recordTiming: async () => {},
    } as never);
    if (!sheet?.value || typeof sheet.value !== "object" || Array.isArray(sheet.value)) throw new Error("expected cut sheet");
    expect(sheet.value.joins).toEqual([{ ref: current.ref, document: match }]);
    expect(await checkEditorialCandidate(runtime, address, candidate(timeline), ports(current))).toEqual([]);
    const wrong = structuredClone(timeline);
    wrong.transitions[0] = { from: fade.from, to: fade.to, method: "dissolve", frames: 6, audioRelation: "none" };
    expect((await checkEditorialCandidate(runtime, address, candidate(wrong), ports(current))).join(" ")).toContain("SH001 to SH002");
    const bridge = contractWorld({ schemaVersion: 1, id: fade.id, from: fade.from, to: fade.to, intent: "Join the shots.",
      method: "generated_bridge", frames: 12, audioRelation: "none", prompt: "Join the shots." });
    const heldSheet = await editorialAgentContext(runtime, address, work, {
      inputs: async () => ({ state: bridge.state, media, facts, timing: { ok: true, shots: [], lines: [], frames: 180 } }),
      bases: async () => [], artifact: bridge.artifact, recordTiming: async () => {},
    } as never);
    if (!heldSheet?.value || typeof heldSheet.value !== "object" || Array.isArray(heldSheet.value)) throw new Error("expected cut sheet");
    expect(heldSheet.value.joins).toEqual([{ ref: bridge.ref, document: {
      schemaVersion: 1, id: fade.id, from: fade.from, to: fade.to, method: "generated_bridge", frames: 12, audioRelation: "none", status: "held",
    } }]);
    expect((await checkEditorialCandidate(runtime, address, candidate(timeline), ports(bridge))).join(" ")).toContain("SH001 to SH002");
  });

  test("the cut gate and timeline become stale when Transitions changes", () => {
    expect(loadStudioStageRegistry().byId.cut.inputs).toContain("bridges");
    const w = world();
    const policy = { gates: [{ station: "produce", unitKind: "cut", gate: "cut_lock", rubricDigest: studioDigest("rubric"), configDigest: studioDigest("config") }] };
    const before = { ...w.state, shotContracts: new Map(), policy, release: releaseForTests(), qualified: new Map([["accepted", new Map()]]) } as unknown as StudioBindingState;
    const digest = studioArtifactInputDigest(before, "timeline");
    if (!digest.ok) throw new Error(digest.reasons.join("; "));
    const timelineSnapshot = { artifactId: "timeline", type: "timeline" as const, revision: 1, digest: studioDigest(timeline), content: timeline as unknown as Json, inputDigest: digest.digest };
    const state = { ...before, artifacts: new Map<string, typeof w.intent | typeof timelineSnapshot>([...w.state.artifacts, ["timeline", timelineSnapshot]]) } as unknown as StudioBindingState;
    const first = studioGateBinding(state, CUT_UNIT, "cut_lock");
    if (!first.ok) throw new Error(first.reasons.join("; "));
    const decision = studioDecisionBinding(state, "cut", { kind: "production" });
    if (!decision.ok) throw new Error(decision.reasons.join("; "));
    expect(studioArtifactCurrency(state, "timeline").current).toBe(true);
    const later = world({ ...fade, frames: 8 }, 2);
    const after = { ...state, artifacts: new Map<string, typeof w.intent | typeof timelineSnapshot>([...w.state.artifacts, ["timeline", timelineSnapshot], [later.intent.artifactId, later.intent]]) } as unknown as StudioBindingState;
    const second = studioGateBinding(after, CUT_UNIT, "cut_lock");
    if (!second.ok) throw new Error(second.reasons.join("; "));
    const updatedDecision = studioDecisionBinding(after, "cut", { kind: "production" });
    if (!updatedDecision.ok) throw new Error(updatedDecision.reasons.join("; "));
    expect(updatedDecision.binding.inputDigest).not.toBe(decision.binding.inputDigest);
    expect(second.binding.inputDigest).not.toBe(first.binding.inputDigest);
    expect(studioArtifactCurrency(after, "timeline").current).toBe(false);
  });
});
