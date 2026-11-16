import { describe, expect, test } from "bun:test";
import { validateStudioGateRelease, type StudioGateRelease } from "../../../core/src/studio/gate-release.ts";
import { validateStudioPolicySnapshot } from "../../../core/src/studio/policy.ts";
import { readJson } from "../../../core/test/contracts/harness.ts";
import { studioDigest } from "../../src/hosted/studio/contract.ts";
import { STUDIO_GATE_RELEASE } from "../../src/hosted/studio/release-data.ts";
import { STUDIO_PRODUCE_STILL_ATTEMPT_BUDGET, studioProducePolicyGates, studioReviewGateRoute } from "../../src/hosted/studio/production-policy.ts";
import { f3Policy } from "./fixtures/produce-production.ts";

const validated = validateStudioGateRelease(readJson("contracts/studio/gate-release/valid-synthetic-release.json"));
if (!validated.valid) throw new Error(`synthetic release is invalid: ${JSON.stringify(validated.failures)}`);
const BOTH = validated.value;

function withArming(armed: NonNullable<StudioGateRelease["instruments"][string]["armed"]> | undefined): StudioGateRelease {
 const entry = BOTH.instruments["produce-assessment"]!;
 const { armed: _old, ...withoutArming } = entry;
 return { ...BOTH, instruments: { ...BOTH.instruments, "produce-assessment": { ...withoutArming, ...(armed === undefined ? {} : { armed }) } } };
}

const armed = BOTH.instruments["produce-assessment"]!.armed!;
const confirmed = { cel_animation: armed.cel_animation!.confirmation, photoreal: armed.photoreal!.confirmation };

describe("production policy", () => {
 test("unarmed, one-medium and judge-free releases keep the person as the check", () => {
  expect(studioReviewGateRoute(STUDIO_GATE_RELEASE, {})).toBe("person");
  expect(studioReviewGateRoute(withArming(undefined), confirmed)).toBe("person");
  expect(studioReviewGateRoute(withArming({ cel_animation: armed.cel_animation! }), confirmed)).toBe("person");
  expect(studioReviewGateRoute(withArming({ photoreal: armed.photoreal! }), confirmed)).toBe("person");
  expect(studioReviewGateRoute(withArming({ cel_animation: armed.cel_animation!, photoreal: { ...armed.photoreal!, judge: null } }), confirmed)).toBe("person");
 });

 test("a release reference without the matching verified stored confirmation never arms a judge", () => {
  expect(studioReviewGateRoute(BOTH, {})).toBe("person");
  expect(studioReviewGateRoute(BOTH, { cel_animation: confirmed.cel_animation })).toBe("person");
  expect(studioReviewGateRoute(BOTH, { ...confirmed, photoreal: confirmed.cel_animation })).toBe("person");
  expect(studioReviewGateRoute(BOTH, { ...confirmed, photoreal: { ...confirmed.photoreal, recordDigest: confirmed.cel_animation.recordDigest } })).toBe("person");
  const review = studioProducePolicyGates({ medium: "picture", release: BOTH, confirmed: {} }).find((gate) => gate.unitKind === "shot" && gate.gate === "review");
  expect(review?.authorities).toEqual(["human"]);
  expect(review?.humanStage).toBe("take");
 });

 test("both picture media need their own confirmed judge for the agent route", () => {
  expect(studioReviewGateRoute(BOTH, confirmed)).toBe("agent");
  const review = studioProducePolicyGates({ medium: "picture", release: BOTH, confirmed }).find((gate) => gate.unitKind === "shot" && gate.gate === "review");
  expect(review?.authorities).toEqual(["agent"]);
  expect(review?.humanStage).toBeUndefined();
 });

 test("picture gates use the default human take round and validate as a policy", () => {
  const gates = studioProducePolicyGates({ medium: "picture", release: STUDIO_GATE_RELEASE, confirmed: {} });
  expect(STUDIO_PRODUCE_STILL_ATTEMPT_BUDGET).toBe(6);
  expect(gates.map(({ unitKind, gate, authorities, humanStage, minimumHumanApprovals }) => ({ unitKind, gate, authorities, humanStage, minimumHumanApprovals }))).toEqual([
   { unitKind: "shot", gate: "still", authorities: ["instrument", "human"], humanStage: "still", minimumHumanApprovals: 1 },
   { unitKind: "shot", gate: "technical", authorities: ["instrument"], humanStage: undefined, minimumHumanApprovals: undefined },
   { unitKind: "shot", gate: "review", authorities: ["human"], humanStage: "take", minimumHumanApprovals: 1 },
   { unitKind: "audio", gate: "technical", authorities: ["instrument"], humanStage: undefined, minimumHumanApprovals: undefined },
   { unitKind: "audio", gate: "review", authorities: ["agent"], humanStage: undefined, minimumHumanApprovals: undefined },
  ]);
  for (const gate of gates) {
   expect(gate.station).toBe("produce");
   expect(gate.instruments).toEqual([]);
   expect(gate.rubricDigest).toBe(studioDigest({ template: "studio-produce-v1", unitKind: gate.unitKind, gate: gate.gate, part: "rubric" }));
   expect(gate.configDigest).toBe(studioDigest({ template: "studio-produce-v1", unitKind: gate.unitKind, gate: gate.gate, part: "config" }));
  }
  const policy = { ...f3Policy(), gates, stillAttemptBudget: STUDIO_PRODUCE_STILL_ATTEMPT_BUDGET };
  expect(validateStudioPolicySnapshot(policy).valid).toBe(true);
 });

 test("audio productions get only the audio gates", () => {
  const gates = studioProducePolicyGates({ medium: "audio", release: STUDIO_GATE_RELEASE, confirmed: {} });
  expect(gates.map(({ unitKind, gate, authorities }) => ({ unitKind, gate, authorities }))).toEqual([
   { unitKind: "audio", gate: "technical", authorities: ["instrument"] },
   { unitKind: "audio", gate: "review", authorities: ["agent"] },
  ]);
  expect(validateStudioPolicySnapshot({ ...f3Policy(), gates }).valid).toBe(true);
 });

 test("an invalid arming record is refused by name instead of selecting a fallback", () => {
  const invalid = withArming({ cel_animation: { ...armed.cel_animation!, confirmation: undefined } } as unknown as NonNullable<typeof armed>);
  expect(() => studioReviewGateRoute(invalid, {})).toThrow("instruments.produce-assessment.armed.cel_animation.confirmation");
  expect(() => studioProducePolicyGates({ medium: "audio", release: invalid, confirmed: {} })).toThrow("instruments.produce-assessment.armed.cel_animation.confirmation");
 });
});
