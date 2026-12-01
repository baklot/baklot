import { describe, expect, test } from "bun:test";
import type { ProductionPlanV3 } from "../../../core/src/production-plan-v3.ts";
import { validateStoredTransition } from "../../../core/src/studio/documents/transition.ts";
import { validateStoredTransitionIntent } from "../../../core/src/studio/documents/transition-intent.ts";
import { studioCutJoinOf, studioCutJoinsOf, studioExpectedLineAnchors } from "../../src/hosted/studio/editorial/cut-joins.ts";
import { studioDigest, type StudioBindingState } from "../../src/hosted/studio/contract.ts";

const base = { schemaVersion: 1, id: "A~B", from: "A", to: "B", intent: "Join.", audioRelation: "none" };
const plan = { fps: 30, shots: [{ id: "A" }, { id: "B" }], transitions: [], passages: [], narration: [
  { id: "before", placement: { shotId: "A", offsetFrames: 10 } },
  { id: "after", placement: { shotId: "B", offsetFrames: 2 } },
] } as unknown as ProductionPlanV3;

function intent(value: Record<string, unknown>) {
  const checked = validateStoredTransitionIntent({ ...base, method: "cut", frames: 0, ...value });
  if (!checked.valid) throw new Error("invalid intent fixture");
  return { kind: "intent" as const, from: "A", to: "B", document: checked.value };
}
function contract(value: Record<string, unknown>) {
  const checked = validateStoredTransition({ ...base, ...value });
  if (!checked.valid) throw new Error("invalid contract fixture");
  return { kind: "contract" as const, from: "A", to: "B", document: checked.value };
}

describe("cut join projection", () => {
  test("a legacy match normalizes to zero frames; a generated bridge is held", () => {
    const match = studioCutJoinOf(contract({ method: "match", correspondence: "graphic", frames: 6 }));
    expect(match).toMatchObject({ state: "ready", picture: { method: "cut", frames: 0 } });
    const bridge = studioCutJoinOf(contract({ method: "generated_bridge", frames: 6, prompt: "Request." }));
    expect(bridge).toMatchObject({ state: "held", picture: null });
  });
  test("a contract J or L without a length uses the plan anchors; an intent still needs repair", () => {
    for (const relation of ["j_cut", "l_cut"]) {
      const join = studioCutJoinOf(contract({ method: "match", correspondence: "graphic", frames: 6, audioRelation: relation }));
      expect(join).toMatchObject({ state: "ready", picture: { method: "cut", frames: 0 }, audioRelation: "none", overlapFrames: 0 });
      expect(studioExpectedLineAnchors(plan, [join]).get("after")).toEqual({ shotId: "B", offsetFrames: 2 });
      expect(studioCutJoinOf(intent({ audioRelation: relation }))).toMatchObject({ state: "repair", picture: null });
      expect(studioCutJoinOf(contract({ method: "generated_bridge", frames: 6, audioRelation: relation }))).toMatchObject({ state: "held" });
    }
  });
  test("legacy malformed picture or missing overlap is a repair, not a cut", () => {
    expect(studioCutJoinOf(intent({ frames: 4 }))).toMatchObject({ state: "repair", picture: null });
    expect(studioCutJoinOf(intent({ method: "effect", frames: 6, effect: { kind: "fade_black", parameters: { x: 1 } } }))).toMatchObject({ state: "repair", picture: null });
    expect(studioCutJoinOf(intent({ audioRelation: "j_cut" }))).toMatchObject({ state: "repair", picture: null });
    expect(studioCutJoinOf(intent({ method: "dissolve", frames: 6 }))).toMatchObject({ state: "ready", picture: { method: "dissolve", frames: 6 } });
  });
  test("only passage boundaries reach the cut; J and L anchors retain the outgoing line", () => {
    const document = intent({ audioRelation: "j_cut", audioOverlapFrames: 6 }).document;
    const artifactId = "transition-intent/A~B";
    const state = { medium: "picture", plan: { ok: true, plan }, artifacts: new Map([[artifactId, {
      artifactId, type: "transition-intent", revision: 1, digest: studioDigest(document), content: document, inputDigest: null,
    }]]) } as unknown as StudioBindingState;
    const joins = studioCutJoinsOf(state, new Map());
    expect(joins).toHaveLength(1);
    expect(studioCutJoinsOf(state, new Map([["passage", ["A", "B"]]]))).toEqual([]);
    const anchors = studioExpectedLineAnchors(plan, joins);
    expect(anchors.get("before")).toEqual({ shotId: "A", offsetFrames: 10 });
    expect(anchors.get("after")).toEqual({ shotId: "B", offsetFrames: -6 });
    const lCut = studioCutJoinOf(intent({ audioRelation: "l_cut", audioOverlapFrames: 6 }));
    expect(studioExpectedLineAnchors(plan, [lCut]).get("after")).toEqual({ shotId: "B", offsetFrames: 6 });
    const later = { ...plan, narration: plan.narration.map((cue) => cue.id === "after" ? { ...cue, placement: { ...cue.placement, offsetFrames: 9 } } : cue) };
    expect(studioExpectedLineAnchors(later, [lCut]).get("after")).toEqual({ shotId: "B", offsetFrames: 9 });
  });
});
