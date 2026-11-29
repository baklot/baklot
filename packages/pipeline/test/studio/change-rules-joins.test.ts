import { describe, expect, test } from "bun:test";
import type { ArtifactType } from "../../../core/src/studio/common.ts";
import type { Json } from "../../src/hosted/production-state.ts";
import { loadStudioChangeReads, validateStudioChangeDocument } from "../../src/hosted/studio/change.ts";
import type { StudioChangeReads } from "../../src/hosted/studio/change-rules/types.ts";
import { ADDRESS, startedProduction } from "./fixtures/change-harness.ts";

const reads: StudioChangeReads = { commission: null, brief: null, medium: null, beatIds: new Set(), scriptLineIds: new Set(), referenceIds: new Set(), shotCanonKeys: new Set(), shotOrder: ["A", "B", "C"] };
const check = (type: ArtifactType, after: Json, facts = reads) => validateStudioChangeDocument(type, { before: null, after, operations: [], origin: "agent_proposal", reads: facts });
const join = (from: string, to: string) => ({ schemaVersion: 1, id: `${from}~${to}`, from, to, intent: "Carry the thought", frames: 1, audioRelation: "none" });
const passage = (segments: string[]) => ({ schemaVersion: 1, id: "P", intent: "Continue", segments, construction: "stitched", continuity: { subjects: [], geography: "Room", lighting: "Day", cameraPath: "Still", audioBed: "Room tone" } });

describe("join change rules", () => {
 test("loads the production's shot order for rule checks", async () => {
  const facts = await loadStudioChangeReads(await startedProduction(), ADDRESS);
  expect(facts.shotOrder).not.toBeNull();
  expect(facts.shotOrder!.length).toBeGreaterThan(0);
  expect(facts.shotOrder![0]).toBeTruthy();
 });
 for (const type of ["transition", "transition-intent"] as const) {
  test(`${type} requires neighbours in forward plan order`, () => {
   const method = type === "transition" ? { method: "match", correspondence: "graphic" } : { method: "cut", frames: 0 };
   expect(check(type, { ...join("A", "B"), ...method })).toBeNull();
   for (const [from, to] of [["A", "C"], ["B", "A"], ["X", "A"]]) {
    const result = check(type, { ...join(from!, to!), ...method });
    expect(result?.code).toBe("out_of_scope");
    expect(result?.detail).toContain("bridges");
   }
   expect(check(type, { ...join("A", "B"), ...method }, { ...reads, shotOrder: null })?.code).toBe("unsupported");
  });
 }
 test("match correspondence is required by the mirror", () => {
  expect(check("transition", { ...join("A", "B"), method: "match" })?.code).toBe("unsupported");
  expect(check("transition", { ...join("A", "B"), method: "match", correspondence: "graphic" })).toBeNull();
 });
 test("a generated bridge needs a prompt", () => {
  // The mirror refuses it first (a generated bridge carries its prompt), before the rule reads the plan.
  expect(check("transition", { ...join("A", "B"), method: "generated_bridge" })?.code).toBe("unsupported");
  expect(check("transition", { ...join("A", "B"), method: "generated_bridge", prompt: "Move between shots" })).toBeNull();
 });
 test("stitched segments follow plan order", () => {
  expect(check("passage", passage(["A", "B", "C"]))).toBeNull();
  const result = check("passage", passage(["A", "C"]));
  expect(result?.code).toBe("out_of_scope");
  expect(result?.detail).toContain("bridges");
  expect(check("passage", passage(["A", "B"]), { ...reads, shotOrder: null })?.code).toBe("unsupported");
 });
 test("effects require a kind and positive frames", () => {
  const effect = { ...join("A", "B"), method: "effect", effect: { kind: "fade_black", parameters: {} } };
  expect(check("transition-intent", effect)).toBeNull();
  expect(check("transition-intent", { ...effect, frames: 0 })?.code).toBe("unsupported");
  expect(check("transition-intent", { ...effect, effect: { parameters: {} } })?.code).toBe("unsupported");
 });
});
