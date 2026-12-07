import { describe, expect, test } from "bun:test";
import { validateStudioPolicySnapshot } from "../../../core/src/studio/policy.ts";
import { STUDIO_AUDIO_INTENT_GATE_RECORDS } from "../../src/hosted/studio/audio/policy.ts";
import { studioDigest } from "../../src/hosted/studio/contract.ts";
import { studioProducePolicyGates } from "../../src/hosted/studio/production-policy.ts";
import { STUDIO_GATE_RELEASE } from "../../src/hosted/studio/release-data.ts";
import { studioStarterPolicy } from "../../src/hosted/studio/starter.ts";
import { f3Policy } from "./fixtures/produce-production.ts";

describe("sound intent policy", () => {
 test("recording-plan and listening-review calls keep their required authorities", () => {
  const parsed = validateStudioPolicySnapshot({ ...f3Policy(), gates: STUDIO_AUDIO_INTENT_GATE_RECORDS });
  if (!parsed.valid) throw new Error(JSON.stringify(parsed.failures));
  expect(parsed.value.gates.map(({ station, unitKind, gate, authorities, humanStage, minimumHumanApprovals }) =>
   ({ station, unitKind, gate, authorities, humanStage, minimumHumanApprovals }))).toEqual([
    { station: "intent", unitKind: "intent", gate: "plan", authorities: ["instrument", "agent"], humanStage: undefined, minimumHumanApprovals: undefined },
    { station: "intent", unitKind: "intent", gate: "greenlight", authorities: ["human"], humanStage: "plan", minimumHumanApprovals: 1 },
    { station: "intent", unitKind: "intent", gate: "animatic", authorities: ["instrument"], humanStage: undefined, minimumHumanApprovals: undefined },
    { station: "intent", unitKind: "intent", gate: "screening", authorities: ["instrument", "human"], humanStage: "screening", minimumHumanApprovals: 1 },
   ]);
 });

 test("sound intent cannot reuse the picture template's rubric or configuration", () => {
  const picture = studioStarterPolicy("sound-policy", { kind: "person", accountId: "sound-owner" }, "2026-11-16T12:00:00Z");
  for (const gate of STUDIO_AUDIO_INTENT_GATE_RECORDS) {
   const pictureGate = picture.gates.find((record) => record.gate === gate.gate);
   if (pictureGate === undefined) throw new Error(`missing picture comparison for ${gate.gate}`);
   expect(gate.rubricDigest).toBe(studioDigest({ template: "studio-audio-v1", gate: gate.gate, part: "rubric" }));
   expect(gate.configDigest).toBe(studioDigest({ template: "studio-audio-v1", gate: gate.gate, part: "config" }));
   expect(gate.rubricDigest).not.toBe(pictureGate.rubricDigest);
   expect(gate.configDigest).not.toBe(pictureGate.configDigest);
   expect(gate.instruments).toEqual([]);
  }
 });

 test("intent and production suppliers form a shot-free sound policy with the edit lock and the assembly gate", () => {
  const produce = studioProducePolicyGates({ medium: "audio", release: STUDIO_GATE_RELEASE(), confirmed: {} });
  const parsed = validateStudioPolicySnapshot({ ...f3Policy(), gates: [...STUDIO_AUDIO_INTENT_GATE_RECORDS, ...produce] });
  if (!parsed.valid) throw new Error(JSON.stringify(parsed.failures));
  expect(parsed.value.gates.map(({ station, unitKind, gate }) => [station, unitKind, gate])).toEqual([
   ["intent", "intent", "plan"],
   ["intent", "intent", "greenlight"],
   ["intent", "intent", "animatic"],
   ["intent", "intent", "screening"],
   ["produce", "audio", "technical"],
   ["produce", "audio", "review"],
   ["produce", "cut", "cut_lock"],
   ["produce", "cut", "assembly"],
   ["deliver", "deliver", "package"],
  ]);
 });
});
