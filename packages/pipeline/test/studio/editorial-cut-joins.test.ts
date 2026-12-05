import { describe, expect, test } from "bun:test";
import { checkEditValidity } from "../../../assembly/src/edit-validity.ts";
import { checkEditorialCandidate } from "../../src/hosted/studio/editorial/candidate-check.ts";
import { cutModelOf } from "../../src/hosted/studio/editorial/cut-model.ts";
import { canMakeEditorial, editorialAgentContext } from "../../src/hosted/studio/editorial/cut-sheet.ts";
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
const work = { stageId: "cut", kind: "make", bases: [], noteIds: [], notesStageId: null } as never;
const candidate = (picture: unknown, audio: unknown = sound) => ({ work, base: [], documents: [
  { artifactId: "timeline", content: picture }, { artifactId: "sound-edit", content: audio },
], answers: [] }) as never;
function ports(w: { state: unknown; artifact: unknown }) {
  return { production: async () => ({ state: w.state }), media: () => media, facts: async () => facts, artifact: w.artifact, notes: async () => [], transitions: async () => true } as never;
}

describe("accepted editorial joins", () => {
  test("a J-cut needs the actual incoming line six frames before the picture", async () => {
    const intent = { schemaVersion: 1, id: fade.id, from: fade.from, to: fade.to, intent: "Carry the voice.",
      method: "cut", frames: 0, audioRelation: "j_cut", audioOverlapFrames: 6 };
    const w = world(intent);
    const picture = structuredClone(timeline);
    picture.transitions[0] = { from: fade.from, to: fade.to, method: "cut", frames: 0, audioRelation: "j_cut" };
    const honest = structuredClone(sound);
    honest.placements.L2!.anchor.offsetFrames = -6;
    expect(await checkEditorialCandidate(runtime, address, candidate(picture, honest), ports(w))).toEqual([]);
    const validity = { plan: { fps: 30, shots: plan.shots.map((shot) => ({ id: shot.id, targetFrames: 60, handleFrames: 0 })) },
      timeline: picture, soundEdit: honest, accepted: takes, armed: true };
    expect(checkEditValidity(validity).status).toBe("pass");
    const overlapping = structuredClone(honest);
    overlapping.placements.L1 = { ...honest.placements.L2!, artifact: { ...honest.placements.L2!.artifact, artifactId: "voice-take/L1/1" },
      anchor: { shotId: "SH001", offsetFrames: 50 }, durationInFrames: 10 };
    const conflict = checkEditValidity({ ...validity, soundEdit: overlapping });
    expect(conflict.status).toBe("fail");
    if (conflict.status === "fail") expect(conflict.failures).toContainEqual(expect.objectContaining({ kind: "talk_over" }));
    const labelOnly = await checkEditorialCandidate(runtime, address, candidate(picture), ports(w));
    expect(labelOnly).toContain("line_off_shot");
    expect(labelOnly).toContain("join_sound:SH001~SH002:j_cut_missing");
    const missing = structuredClone(honest);
    delete missing.placements.L2;
    expect(await checkEditorialCandidate(runtime, address, candidate(picture, missing), ports(w))).toContain("join_sound_unplaced:SH001~SH002");
    const unaccepted = { production: async () => ({ state: w.state }), media: () => media, facts: async () => facts,
      artifact: w.artifact, notes: async () => [], transitions: async () => false } as never;
    expect(await checkEditorialCandidate(runtime, address, candidate(picture, honest), unaccepted)).toContain("transitions_not_accepted");
    const legacy = world({ schemaVersion: 1, id: intent.id, from: intent.from, to: intent.to, intent: "Carry the voice.",
      method: "cut", frames: 0, audioRelation: "j_cut" });
    const inputs = (state: unknown) => ({ inputs: async () => ({ state, media, facts, timing: { ok: true, shots: [], lines: [], frames: 180 } }) }) as never;
    expect(await canMakeEditorial(runtime, address, inputs(legacy.state))).toMatchObject({ ok: false, line: expect.stringContaining("join_needs_repair:SH001~SH002") });
    expect(await checkEditorialCandidate(runtime, address, candidate(picture), ports(legacy))).toContain("join_needs_repair:SH001~SH002");
    expect(await canMakeEditorial(runtime, address, inputs(w.state))).toEqual({ ok: true });
    const sheet = await editorialAgentContext(runtime, address, work, {
      inputs: async () => ({ state: w.state, media, facts, timing: { ok: true, shots: [], lines: [], frames: 180 } }),
      bases: async () => [], artifact: w.artifact, recordTiming: async () => {},
    } as never);
    if (!sheet?.value || typeof sheet.value !== "object" || Array.isArray(sheet.value)) throw new Error("expected cut sheet");
    expect(sheet.value.joins).toEqual([expect.objectContaining({ cut: expect.objectContaining({ audioRelation: "j_cut", overlapFrames: 6,
      picture: { method: "cut", frames: 0 } }), expectedAnchors: [{ lineId: "L2", shotId: "SH002", offsetFrames: -6 }] })]);
    const straight = world({ schemaVersion: 1, id: intent.id, from: intent.from, to: intent.to, intent: "Cut.",
      method: "cut", frames: 0, audioRelation: "none" });
    expect(await checkEditorialCandidate(runtime, address, candidate(timeline), ports(straight))).toEqual([]);
  });

  test("a J-cut is measured from the clipped program start", async () => {
    const intent = {
      schemaVersion: 1, id: fade.id, from: fade.from, to: fade.to, intent: "Carry the voice.",
      method: "cut", frames: 0, audioRelation: "j_cut", audioOverlapFrames: 8
    };
    const w = world(intent);
    const picture = structuredClone(timeline);
    if (picture.items[0]?.kind !== "take") throw new Error("take fixture");
    picture.items[0].outFrame = 4;
    picture.transitions[0] = { from: fade.from, to: fade.to, method: "cut", frames: 0, audioRelation: "j_cut" };
    const audio = structuredClone(sound);
    audio.placements.L2!.anchor.offsetFrames = -8;
    const rendered = cutModelOf(picture, audio, new Map(), null).items.find((item) => item.id === "L2");
    expect(rendered).toMatchObject({ start: 0, duration: 26, source: { inFrame: 4, outFrame: 30 } });
    expect(await checkEditorialCandidate(runtime, address, candidate(picture, audio), ports(w)))
      .toContain("join_sound:SH001~SH002:j_cut_missing");

    audio.placements.L2!.durationInFrames = 4;
    expect(cutModelOf(picture, audio, new Map(), null).items.find((item) => item.id === "L2")).toBeUndefined();
    expect(await checkEditorialCandidate(runtime, address, candidate(picture, audio), ports(w)))
      .toContain("join_sound_unplaced:SH001~SH002");
  });

  test("a one-frame J-cut needs its line to start a frame before the picture: an exact frame passes, a line on or after the cut is refused", async () => {
    const intent = {
      schemaVersion: 1, id: fade.id, from: fade.from, to: fade.to, intent: "Carry the voice.",
      method: "cut", frames: 0, audioRelation: "j_cut", audioOverlapFrames: 1
    };
    const w = world(intent);
    const picture = structuredClone(timeline);
    picture.transitions[0] = { from: fade.from, to: fade.to, method: "cut", frames: 0, audioRelation: "j_cut" };
    const audio = structuredClone(sound);
    audio.placements.L2!.anchor.offsetFrames = -1;
    expect(await checkEditorialCandidate(runtime, address, candidate(picture, audio), ports(w))).toEqual([]);
    audio.placements.L2!.anchor.offsetFrames = 0;
    expect(await checkEditorialCandidate(runtime, address, candidate(picture, audio), ports(w)))
      .toContain("join_sound:SH001~SH002:j_cut_missing");
    audio.placements.L2!.anchor.offsetFrames = 1;
    expect(await checkEditorialCandidate(runtime, address, candidate(picture, audio), ports(w)))
      .toContain("join_sound:SH001~SH002:j_cut_missing");
  });

  test("an L-cut carries the last of two outgoing lines beyond the cut", async () => {
    const intent = {
      schemaVersion: 1, id: fade.id, from: fade.from, to: fade.to, intent: "Carry the voice.",
      method: "cut", frames: 0, audioRelation: "l_cut", audioOverlapFrames: 6
    };
    const w = world(intent);
    const picture = structuredClone(timeline);
    picture.transitions[0] = { from: fade.from, to: fade.to, method: "cut", frames: 0, audioRelation: "l_cut" };
    const audio = structuredClone(sound);
    audio.placements.L2!.anchor.offsetFrames = 6;
    audio.placements.L1 = {
      ...audio.placements.L2!, artifact: { artifactId: "voice-take/L1/1", revision: 1, digest: studioDigest("L1") },
      anchor: { shotId: "SH001", offsetFrames: 10 }, durationInFrames: 10
    };
    audio.placements.L3 = {
      ...audio.placements.L2!, artifact: { artifactId: "voice-take/L3/1", revision: 1, digest: studioDigest("L3") },
      anchor: { shotId: "SH001", offsetFrames: 45 }, durationInFrames: 21
    };
    const outgoingPlan = {
      ...plan, narration: [
        { id: "L3", text: "Last outgoing", placement: { shotId: "SH001", offsetFrames: 45 } },
        { id: "L1", text: "First outgoing", placement: { shotId: "SH001", offsetFrames: 10 } },
        ...plan.narration,
      ]
    };
    const state = { ...w.state, plan: { ok: true, plan: outgoingPlan } };
    const moreVoice = new Map([...voice, ["L1", audio.placements.L1.artifact], ["L3", audio.placements.L3.artifact]]);
    const moreFacts = new Map<string, { frames: number; rate: number; durationSeconds: number }>(facts);
    moreFacts.set(audio.placements.L1.artifact.digest, { frames: 10, rate: 30, durationSeconds: 1 });
    moreFacts.set(audio.placements.L3.artifact.digest, { frames: 21, rate: 30, durationSeconds: 1 });
    const candidatePorts = {
      production: async () => ({ state }), media: () => ({ ...media, voice: moreVoice }),
      facts: async () => moreFacts, artifact: w.artifact, notes: async () => [], transitions: async () => true
    } as never;
    expect(await checkEditorialCandidate(runtime, address, candidate(picture, audio), candidatePorts)).toEqual([]);
    const labelOnly = structuredClone(audio);
    labelOnly.placements.L3!.durationInFrames = 15;
    const findings = await checkEditorialCandidate(runtime, address, candidate(picture, labelOnly), candidatePorts);
    expect(findings).not.toContain("line_off_shot");
    expect(findings).toContain("join_sound:SH001~SH002:l_cut_missing");

    const shortened = structuredClone(picture);
    shortened.items.pop();
    shortened.transitions.pop();
    if (shortened.items[1]?.kind !== "take") throw new Error("take fixture");
    shortened.items[1].outFrame = 1;
    const shortState = { ...w.state, plan: { ok: true, plan: { ...outgoingPlan, shots: outgoingPlan.shots.slice(0, 2) } } };
    const shortPorts = {
      production: async () => ({ state: shortState }), media: () => ({ ...media, voice: moreVoice }),
      facts: async () => moreFacts, artifact: w.artifact, notes: async () => [], transitions: async () => true
    } as never;
    expect(cutModelOf(shortened, audio, new Map(), null).items.find((item) => item.id === "L3"))
      .toMatchObject({ start: 45, duration: 16 });
    expect(await checkEditorialCandidate(runtime, address, candidate(shortened, audio), shortPorts))
      .toContain("join_sound:SH001~SH002:l_cut_missing");
  });

  test("a one-frame L-cut needs its last outgoing line to run one frame past the cut: an exact frame passes, a line that ends on or before the cut is refused", async () => {
    const intent = {
      schemaVersion: 1, id: fade.id, from: fade.from, to: fade.to, intent: "Carry the voice.",
      method: "cut", frames: 0, audioRelation: "l_cut", audioOverlapFrames: 1
    };
    const w = world(intent);
    const picture = structuredClone(timeline);
    picture.transitions[0] = { from: fade.from, to: fade.to, method: "cut", frames: 0, audioRelation: "l_cut" };
    const audio = structuredClone(sound);
    audio.placements.L2!.anchor.offsetFrames = 1;
    audio.placements.L3 = {
      ...audio.placements.L2!, artifact: { artifactId: "voice-take/L3/1", revision: 1, digest: studioDigest("L3") },
      anchor: { shotId: "SH001", offsetFrames: 45 }, durationInFrames: 16
    };
    const outgoingPlan = { ...plan, narration: [
      { id: "L3", text: "Last outgoing", placement: { shotId: "SH001", offsetFrames: 45 } }, ...plan.narration,
    ] };
    const moreVoice = new Map([...voice, ["L3", audio.placements.L3.artifact]]);
    const moreFacts = new Map<string, { frames: number; rate: number; durationSeconds: number }>(facts);
    moreFacts.set(audio.placements.L3.artifact.digest, { frames: 21, rate: 30, durationSeconds: 1 });
    const check = (durationInFrames: number) => {
      const placed = structuredClone(audio);
      placed.placements.L3!.durationInFrames = durationInFrames;
      return checkEditorialCandidate(runtime, address, candidate(picture, placed), {
        production: async () => ({ state: { ...w.state, plan: { ok: true, plan: outgoingPlan } } }), media: () => ({ ...media, voice: moreVoice }),
        facts: async () => moreFacts, artifact: w.artifact, notes: async () => [], transitions: async () => true,
      } as never);
    };
    expect(await check(16)).toEqual([]);
    expect(await check(15)).toContain("join_sound:SH001~SH002:l_cut_missing");
    expect(await check(14)).toContain("join_sound:SH001~SH002:l_cut_missing");
  });

  test("an extended outgoing trim does not create talk-over in an honest J-cut", async () => {
    const intent = { schemaVersion: 1, id: fade.id, from: fade.from, to: fade.to, intent: "Carry the voice.",
      method: "cut", frames: 0, audioRelation: "j_cut", audioOverlapFrames: 6 };
    const w = world(intent);
    const picture = structuredClone(timeline);
    if (picture.items[0]?.kind !== "take") throw new Error("take fixture");
    picture.items[0].outFrame = 70;
    picture.transitions[0] = { from: fade.from, to: fade.to, method: "cut", frames: 0, audioRelation: "j_cut" };
    const audio = structuredClone(sound);
    audio.placements.L2!.anchor.offsetFrames = -6;
    audio.placements.L1 = { ...audio.placements.L2!, artifact: { artifactId: "voice-take/L1/1", revision: 1, digest: studioDigest("L1") },
      anchor: { shotId: "SH001", offsetFrames: 50 }, durationInFrames: 10 };
    const longerFacts = new Map<string, { frames: number; rate: number; durationSeconds: number }>(facts);
    longerFacts.set(picture.items[0].take.digest, { frames: 70, rate: 30, durationSeconds: 3 });
    longerFacts.set(audio.placements.L1.artifact.digest, { frames: 10, rate: 30, durationSeconds: 1 });
    const moreVoice = new Map([...voice, ["L1", audio.placements.L1.artifact]]);
    const extendedPlan = { ...plan, narration: [
      { id: "L1", text: "Outgoing", placement: { shotId: "SH001", offsetFrames: 50 } }, ...plan.narration,
    ] };
    const extended = { ...w.state, plan: { ok: true, plan: extendedPlan } };
    const candidatePorts = { production: async () => ({ state: extended }), media: () => ({ ...media, voice: moreVoice }),
      facts: async () => longerFacts, artifact: w.artifact, notes: async () => [], transitions: async () => true } as never;
    expect(await checkEditorialCandidate(runtime, address, candidate(picture, audio), candidatePorts)).toEqual([]);
    const validity = checkEditValidity({ plan: { fps: 30, shots: plan.shots.map((shot) => ({ id: shot.id, targetFrames: 60, handleFrames: 0 })) },
      timeline: picture, soundEdit: audio, accepted: takes, armed: true });
    expect(validity).toMatchObject({ status: "pass" });
  });

  test("a legacy match with frames is a zero-frame cut, while a bridge holds", async () => {
    const w = world();
    const contract = (method: "match" | "generated_bridge") => {
      const document = { schemaVersion: 1, id: fade.id, from: fade.from, to: fade.to, intent: "Join.", method,
        frames: 6, audioRelation: "none", ...(method === "match" ? { correspondence: "graphic" } : { prompt: "Join." }) };
      const id = `transition/${fade.id}`, ref = { artifactId: id, revision: 1, digest: studioDigest(document) };
      const artifacts = new Map([...w.state.artifacts, [id, { ...ref, type: "transition", content: document, inputDigest: null }]]);
      if (method === "generated_bridge") artifacts.delete(w.intent.artifactId);
      return { state: { ...w.state, plan: { ok: true, plan: { ...plan, transitions: [document] } },
        artifacts },
        artifact: async (_db: unknown, input: { artifactId: string; revision?: number }) => input.artifactId === id ? { revision: ref, content: document } : null };
    };
    const match = contract("match");
    expect(await checkEditorialCandidate(runtime, address, candidate(timeline), ports(match))).toEqual([]);
    const wrong = structuredClone(timeline);
    wrong.transitions[0] = { ...wrong.transitions[0]!, method: "dissolve", frames: 6 };
    expect(await checkEditorialCandidate(runtime, address, candidate(wrong), ports(match))).toContain("join_differs:SH001~SH002");
    expect(await checkEditorialCandidate(runtime, address, candidate(timeline), ports(contract("generated_bridge")))).toContain("join_held:SH001~SH002");
    const bridge = contract("generated_bridge");
    const inputs = (state: unknown) => ({ inputs: async () => ({ state, media, facts, timing: { ok: true, shots: [], lines: [], frames: 180 } }) }) as never;
    expect(await canMakeEditorial(runtime, address, inputs(bridge.state))).toEqual({ ok: false,
      line: "SH001 to SH002: the generated bridge is held. On Transitions, write a note asking for a cut or dissolve and Send back. (join_held:SH001~SH002)", links: [] });
    const unplaced = { schemaVersion: 1, id: fade.id, from: fade.from, to: fade.to, intent: "Join.", method: "generated_bridge",
      frames: 6, audioRelation: "l_cut", audioOverlapFrames: 6, prompt: "Join." };
    const ref = { artifactId: `transition/${fade.id}`, revision: 1, digest: studioDigest(unplaced) };
    const unplacedBridge = { ...bridge.state, plan: { ok: true, plan: { ...plan, transitions: [unplaced] } },
      artifacts: new Map([...bridge.state.artifacts, [ref.artifactId, { ...ref, type: "transition", content: unplaced, inputDigest: null }]]) };
    expect(await canMakeEditorial(runtime, address, inputs(unplacedBridge))).toEqual({ ok: false,
      line: "SH001 to SH002: the generated bridge is held. On Transitions, write a note asking for a cut or dissolve and Send back. (join_held:SH001~SH002)", links: [] });
    expect(await canMakeEditorial(runtime, address, inputs(match.state))).toEqual({ ok: true });
  });

  test("the cut sheet supplies the exact accepted transition revision and digest", async () => {
    const w = world();
    const result = await editorialAgentContext(runtime, address, work, {
      inputs: async () => ({ state: w.state, media, facts, timing: { ok: true, shots: [], lines: [], frames: 180 } }),
      bases: async () => [], artifact: w.artifact, recordTiming: async () => {},
    } as never);
    expect(result?.kind).toBe("cut-sheet");
    if (!result?.value || typeof result.value !== "object" || Array.isArray(result.value)) throw new Error("expected cut sheet");
    expect(result.value.joins).toEqual([{ ref: { artifactId: w.intent.artifactId, revision: 1, digest: w.intent.digest }, document: fade,
      cut: { id: fade.id, from: fade.from, to: fade.to, state: "ready", picture: { method: "effect", effect: "fade_black", frames: 6 },
        effectParameters: {}, audioRelation: "none", overlapFrames: null },
      expectedAnchors: [{ lineId: "L2", shotId: "SH002", offsetFrames: 0 }] }]);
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
    expect(refusal).toContain("join_differs:SH001~SH002");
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
      expect(await checkEditorialCandidate(runtime, address, candidate(wrong), ports(w))).toContain("join_differs:SH001~SH002");
    }
    const reordered = structuredClone(timeline);
    reordered.items = [reordered.items[1]!, reordered.items[0]!, reordered.items[2]!];
    reordered.transitions = [{ from: "SH002", to: "SH001", method: "cut", frames: 0, audioRelation: "none" },
      { from: "SH001", to: "SH003", method: "cut", frames: 0, audioRelation: "none" }];
    expect(await checkEditorialCandidate(runtime, address, candidate(reordered), ports(w))).toContain("join_missing:SH001~SH002");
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
      media: () => media, facts: async () => facts, artifact: w.artifact, notes: async () => [], transitions: async () => true } as never;
    expect(await checkEditorialCandidate(runtime, address, candidate(picture), passagePorts)).toContain("join_differs:SH001~SH002");
    picture.transitions[0] = { from: "SH001", to: "P1", method: "effect", frames: 6, audioRelation: "none", effect: fade.effect } as typeof picture.transitions[number];
    expect(await checkEditorialCandidate(runtime, address, candidate(picture), passagePorts)).toEqual([]);
  });

  test("a match replaces a working intent and an unreplaced bridge cannot become a cut", async () => {
    const w = world();
    const match = { schemaVersion: 1, id: fade.id, from: fade.from, to: fade.to, intent: "Match their shapes.",
      method: "match", frames: 0, correspondence: "graphic", audioRelation: "none" };
    const contractWorld = (document: object, includeIntent = true) => {
      const ref = { artifactId: `transition/${fade.id}`, revision: 3, digest: studioDigest(document) };
      const state = { ...w.state, plan: { ok: true, plan: { ...plan, transitions: [document] } },
        artifacts: new Map([...w.state.artifacts, [ref.artifactId, { ...ref, type: "transition", content: document, inputDigest: null }]]) };
      if (!includeIntent) state.artifacts.delete(w.intent.artifactId);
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
    expect(sheet.value.joins).toEqual([expect.objectContaining({ ref: current.ref, document: match,
      cut: expect.objectContaining({ state: "ready", picture: { method: "cut", frames: 0 } }) })]);
    expect(await checkEditorialCandidate(runtime, address, candidate(timeline), ports(current))).toEqual([]);
    for (const relation of ["j_cut", "l_cut"]) {
      const legacy = contractWorld({ ...match, frames: 6, audioRelation: relation });
      const inputs = { inputs: async () => ({ state: legacy.state, media, facts, timing: { ok: true, shots: [], lines: [], frames: 180 } }) } as never;
      expect(await canMakeEditorial(runtime, address, inputs)).toEqual({ ok: true });
      expect(await checkEditorialCandidate(runtime, address, candidate(timeline), ports(legacy))).toEqual([]);
    }
    const wrong = structuredClone(timeline);
    wrong.transitions[0] = { from: fade.from, to: fade.to, method: "dissolve", frames: 6, audioRelation: "none" };
    expect(await checkEditorialCandidate(runtime, address, candidate(wrong), ports(current))).toContain("join_differs:SH001~SH002");
    const bridge = contractWorld({ schemaVersion: 1, id: fade.id, from: fade.from, to: fade.to, intent: "Join the shots.",
      method: "generated_bridge", frames: 12, audioRelation: "none", prompt: "Join the shots." }, false);
    const heldSheet = await editorialAgentContext(runtime, address, work, {
      inputs: async () => ({ state: bridge.state, media, facts, timing: { ok: true, shots: [], lines: [], frames: 180 } }),
      bases: async () => [], artifact: bridge.artifact, recordTiming: async () => {},
    } as never);
    if (!heldSheet?.value || typeof heldSheet.value !== "object" || Array.isArray(heldSheet.value)) throw new Error("expected cut sheet");
    expect(heldSheet.value.joins).toEqual([expect.objectContaining({ ref: bridge.ref, document: {
      schemaVersion: 1, id: fade.id, from: fade.from, to: fade.to, method: "generated_bridge", frames: 12, audioRelation: "none", status: "held",
    }, cut: expect.objectContaining({ state: "held", picture: null }) })]);
    expect(await checkEditorialCandidate(runtime, address, candidate(timeline), ports(bridge))).toContain("join_held:SH001~SH002");
  });

  test("the timeline becomes stale when Transitions changes, without moving the cut lock binding", () => {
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
    expect(updatedDecision.binding.inputDigest).toBe(decision.binding.inputDigest);
    expect(second.binding.inputDigest).toBe(first.binding.inputDigest);
    expect(studioArtifactCurrency(after, "timeline").current).toBe(false);
  });
});
