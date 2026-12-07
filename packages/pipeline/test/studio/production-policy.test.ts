import { describe, expect, test } from "bun:test";
import { validateStudioGateRelease, type StudioGateRelease } from "../../../core/src/studio/gate-release.ts";
import { validateStudioPolicySnapshot } from "../../../core/src/studio/policy.ts";
import { readJson } from "../../../core/test/contracts/harness.ts";
import { studioDigest } from "../../src/hosted/studio/contract.ts";
import { STUDIO_GATE_RELEASE } from "../../src/hosted/studio/release-data.ts";
import { STUDIO_PRODUCE_STILL_ATTEMPT_BUDGET, studioProducePolicyGates, studioReviewGateRoute } from "../../src/hosted/studio/production-policy.ts";
import commissionFixture from "../../../../contracts/studio/commission/valid-film-brief.json";
import { studioCommissionPath } from "../../src/hosted/studio/commission-store.ts";
import { studioPolicyPath } from "../../src/hosted/studio/contract.ts";
import { advanceCutGates } from "../../src/hosted/studio/editorial/gates.ts";
import { readStudioPolicy, readStudioProduction } from "../../src/hosted/studio/production.ts";
import { ADDRESS, OWNER, clock, runtimeOver, startedProduction } from "./fixtures/change-harness.ts";
import { upgradeStudioCutPolicy } from "../../src/hosted/studio/production-policy.ts";
import { STUDIO_RESUME_HOLD_FORMAT, studioResumeHoldPath } from "../../src/hosted/studio/resume-hold.ts";
import { f3Policy } from "./fixtures/produce-production.ts";

const validated = validateStudioGateRelease(readJson("contracts/studio/gate-release/valid-synthetic-release.json"));
if (!validated.valid) throw new Error(`synthetic release is invalid: ${JSON.stringify(validated.failures)}`);
/** This test's own produce-assessment arming, so the shared release fixture's arming never decides it. Synthetic values; no call is stored. */
const SYNTHETIC_ARMING: NonNullable<StudioGateRelease["instruments"][string]["armed"]> = {
 cel_animation: {
  confirmation: { callId: "check-call-sha256:3ff9530a10ba65f27d7650c0801c7b53f84feae4fc0e919b70b31ccb0b38f58d", recordDigest: "sha256:6703432177f5ad33c217fc02993e1f940bfe44fe55f8528e12f7d10badb6ed0e" },
  checks: [],
  judge: { model: { provider: "gemini", model: "gemini-3.8-flash" }, identity: "gemini-3-8-flash", instructionsDigest: "sha256:bcc07103262ab70f3fd383131dc327edeb95e6a254caa0f1c4cf01a868726449" },
 },
 photoreal: {
  confirmation: { callId: "check-call-sha256:1ede6016ae4bded83f63062dd50435257ca975ea26d456841de175d9f9d25e5b", recordDigest: "sha256:31ab5857b7d4c9b1c27d5f45a47e0bfb9b8020f3985147130419e60416f07976" },
  checks: [],
  judge: { model: { provider: "gemini", model: "gemini-3.8-flash" }, identity: "gemini-3-8-flash", instructionsDigest: "sha256:957639503505bf33361d19f1175eea17d55a39fa3b3995ee7989b694dd917a13" },
 },
};
const synthetic = validateStudioGateRelease({ ...validated.value, instruments: { ...validated.value.instruments, "produce-assessment": { ...validated.value.instruments["produce-assessment"]!, armed: SYNTHETIC_ARMING } } });
if (!synthetic.valid) throw new Error(`armed synthetic release is invalid: ${JSON.stringify(synthetic.failures)}`);
const BOTH = synthetic.value;

function withArming(armed: NonNullable<StudioGateRelease["instruments"][string]["armed"]> | undefined): StudioGateRelease {
 const entry = BOTH.instruments["produce-assessment"]!;
 const { armed: _old, ...withoutArming } = entry;
 return { ...BOTH, instruments: { ...BOTH.instruments, "produce-assessment": { ...withoutArming, ...(armed === undefined ? {} : { armed }) } } };
}

const armed = BOTH.instruments["produce-assessment"]!.armed!;
const confirmed = { cel_animation: armed.cel_animation!.confirmation, photoreal: armed.photoreal!.confirmation };

describe("production policy", () => {
 test("legacy picture snapshots acquire only missing cut policies once when editorial advances", async () => {
  const db = await startedProduction();
  const before = await readStudioPolicy(db, ADDRESS);
  const old = { ...before, gates: before.gates.filter((gate) => gate.unitKind !== "cut") };
  await db.transaction(async (tx) => { tx.set(studioPolicyPath(ADDRESS.accountId, ADDRESS.productionId, old.version), old); });
  await advanceCutGates(runtimeOver(db, null), ADDRESS);
  const upgraded = await readStudioPolicy(db, ADDRESS);
  expect(upgraded.version).toBe(old.version + 1);
  expect(upgraded.gates.slice(0, old.gates.length)).toEqual(old.gates);
  expect(upgraded.gates.slice(old.gates.length)).toEqual(studioProducePolicyGates({ medium: "picture", confirmed: {} }).filter((gate) => gate.unitKind === "cut"));
  const production = await readStudioProduction(db, ADDRESS);
  await advanceCutGates(runtimeOver(db, null), ADDRESS);
  expect(await readStudioPolicy(db, ADDRESS)).toEqual(upgraded);
  expect(await readStudioProduction(db, ADDRESS)).toEqual(production);
 });

 test("legacy upgrade never loosens an existing cut gate, and adds only the missing cut gates, to either medium", async () => {
  for (const medium of ["picture", "audio"] as const) {
   const db = await startedProduction();
   const before = await readStudioPolicy(db, ADDRESS);
   const cut = studioProducePolicyGates({ medium: "picture", confirmed: {} }).find((gate) => gate.gate === "cut_lock")!;
   const strict = { ...cut, authorities: ["human"] as typeof cut.authorities };
   const old = { ...before, gates: [...before.gates.filter((gate) => gate.unitKind !== "cut"), strict] };
   await db.transaction(async (tx) => {
    tx.set(studioPolicyPath(ADDRESS.accountId, ADDRESS.productionId, old.version), old);
    tx.set(studioCommissionPath(ADDRESS), { format: "studio-commission-v1", commission: { ...commissionFixture, productionId: ADDRESS.productionId, medium, createdBy: OWNER, createdAt: new Date(clock()).toISOString() } });
   });
   await advanceCutGates(runtimeOver(db, null), ADDRESS);
   const after = await readStudioPolicy(db, ADDRESS);
   expect(after.version).toBe(old.version + 1);
   // Nothing already there changes: every earlier gate, the strict cut lock included, is kept as it was, and only the cut gate it lacked is appended.
   expect(after.gates.slice(0, old.gates.length)).toEqual(old.gates);
   expect(after.gates.find((gate) => gate.unitKind === "cut" && gate.gate === "cut_lock")).toEqual(strict);
   expect(after.gates.slice(old.gates.length).map((gate) => [gate.unitKind, gate.gate])).toEqual([["cut", "assembly"]]);
   await advanceCutGates(runtimeOver(db, null), ADDRESS);
   expect(await readStudioPolicy(db, ADDRESS)).toEqual(after);
  }
 });

 test("an audio production created before the cut gates existed gets exactly those gates once, through the upgrade step", async () => {
  const db = await startedProduction();
  const before = await readStudioPolicy(db, ADDRESS);
  const old = { ...before, gates: before.gates.filter((gate) => gate.unitKind !== "cut" && gate.unitKind !== "shot") };
  await db.transaction(async (tx) => {
   tx.set(studioPolicyPath(ADDRESS.accountId, ADDRESS.productionId, old.version), old);
   tx.set(studioCommissionPath(ADDRESS), { format: "studio-commission-v1", commission: { ...commissionFixture, productionId: ADDRESS.productionId, medium: "audio", createdBy: OWNER, createdAt: new Date(clock()).toISOString() } });
  });
  await advanceCutGates(runtimeOver(db, null), ADDRESS);
  const upgraded = await readStudioPolicy(db, ADDRESS);
  expect(upgraded.version).toBe(old.version + 1);
  expect(upgraded.gates.slice(0, old.gates.length)).toEqual(old.gates);
  expect(upgraded.gates.slice(old.gates.length)).toEqual(studioProducePolicyGates({ medium: "audio", confirmed: {} }).filter((gate) => gate.unitKind === "cut"));
  expect(upgraded.gates.some((gate) => gate.unitKind === "shot")).toBe(false);
 });
 test("a production created before the package gate existed gets it once, in either medium, through the upgrade step", async () => {
  for (const medium of ["picture", "audio"] as const) {
   const db = await startedProduction();
   const before = await readStudioPolicy(db, ADDRESS);
   const old = { ...before, gates: before.gates.filter((gate) => gate.unitKind !== "deliver") };
   await db.transaction(async (tx) => {
    tx.set(studioPolicyPath(ADDRESS.accountId, ADDRESS.productionId, old.version), old);
    tx.set(studioCommissionPath(ADDRESS), { format: "studio-commission-v1", commission: { ...commissionFixture, productionId: ADDRESS.productionId, medium, createdBy: OWNER, createdAt: new Date(clock()).toISOString() } });
   });
   await advanceCutGates(runtimeOver(db, null), ADDRESS);
   const upgraded = await readStudioPolicy(db, ADDRESS);
   expect(upgraded.version).toBe(old.version + 1);
   expect(upgraded.gates.slice(0, old.gates.length)).toEqual(old.gates);
   expect(upgraded.gates.slice(old.gates.length)).toEqual(studioProducePolicyGates({ medium, confirmed: {} }).filter((gate) => gate.unitKind === "deliver"));
   await advanceCutGates(runtimeOver(db, null), ADDRESS);
   expect(await readStudioPolicy(db, ADDRESS)).toEqual(upgraded);
  }
 });
 test("the policy amendment is fenced inside the write transaction", async () => {
  const db = await startedProduction();
  const before = await readStudioPolicy(db, ADDRESS);
  const old = { ...before, gates: before.gates.filter((gate) => gate.unitKind !== "cut") };
  await db.transaction(async (tx) => {
   tx.set(studioPolicyPath(ADDRESS.accountId, ADDRESS.productionId, old.version), old);
   tx.set(studioResumeHoldPath(ADDRESS), { format: STUDIO_RESUME_HOLD_FORMAT, holdId: "11111111-1111-4111-8111-111111111111", archivedAt: new Date(clock()).toISOString(), archivedBy: OWNER, source: { kind: "legacy_archive_entry" }, state: "held" });
  });
  await expect(upgradeStudioCutPolicy(db, ADDRESS, null, clock)).rejects.toThrow();
  expect(await readStudioPolicy(db, ADDRESS)).toEqual(old);
  expect(await db.get(studioPolicyPath(ADDRESS.accountId, ADDRESS.productionId, old.version + 1))).toBeNull();
 });


 test("unarmed, one-medium and judge-free releases keep the person as the check", () => {
  expect(studioReviewGateRoute(STUDIO_GATE_RELEASE(), {})).toBe("person");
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
  const gates = studioProducePolicyGates({ medium: "picture", release: STUDIO_GATE_RELEASE(), confirmed: {} });
  expect(STUDIO_PRODUCE_STILL_ATTEMPT_BUDGET).toBe(6);
  expect(gates.map(({ unitKind, gate, authorities, humanStage, minimumHumanApprovals }) => ({ unitKind, gate, authorities, humanStage, minimumHumanApprovals }))).toEqual([
   { unitKind: "shot", gate: "still", authorities: ["instrument", "human"], humanStage: "still", minimumHumanApprovals: 1 },
   { unitKind: "shot", gate: "technical", authorities: ["instrument"], humanStage: undefined, minimumHumanApprovals: undefined },
   { unitKind: "shot", gate: "review", authorities: ["human"], humanStage: "take", minimumHumanApprovals: 1 },
   { unitKind: "audio", gate: "technical", authorities: ["instrument"], humanStage: undefined, minimumHumanApprovals: undefined },
   { unitKind: "audio", gate: "review", authorities: ["agent"], humanStage: undefined, minimumHumanApprovals: undefined },
   { unitKind: "passage", gate: "technical", authorities: ["instrument"], humanStage: undefined, minimumHumanApprovals: undefined },
   { unitKind: "passage", gate: "review", authorities: ["agent", "human"], humanStage: "take", minimumHumanApprovals: 1 },
   { unitKind: "bridge", gate: "bridge_continuity", authorities: ["instrument"], humanStage: undefined, minimumHumanApprovals: undefined },
   { unitKind: "bridge", gate: "review", authorities: ["agent", "human"], humanStage: "take", minimumHumanApprovals: 1 },
   { unitKind: "cut", gate: "cut_lock", authorities: ["instrument", "agent", "human"], humanStage: "cut", minimumHumanApprovals: 1 },
   { unitKind: "cut", gate: "assembly", authorities: ["instrument"], humanStage: undefined, minimumHumanApprovals: undefined },
   { unitKind: "deliver", gate: "package", authorities: ["instrument", "human"], humanStage: "package", minimumHumanApprovals: 1 },
  ]);
  for (const gate of gates) {
   expect(gate.station).toBe(gate.unitKind === "deliver" ? "deliver" : "produce");
   expect(gate.instruments).toEqual([]);
   expect(gate.rubricDigest).toBe(studioDigest({ template: "studio-produce-v1", unitKind: gate.unitKind, gate: gate.gate, part: "rubric" }));
   expect(gate.configDigest).toBe(studioDigest({ template: "studio-produce-v1", unitKind: gate.unitKind, gate: gate.gate, part: "config" }));
  }
  const policy = { ...f3Policy(), gates, stillAttemptBudget: STUDIO_PRODUCE_STILL_ATTEMPT_BUDGET };
  expect(validateStudioPolicySnapshot(policy).valid).toBe(true);
 });

 test("audio productions get the audio gates and the cut gates, and no shot gate", () => {
  const gates = studioProducePolicyGates({ medium: "audio", release: STUDIO_GATE_RELEASE(), confirmed: {} });
  // The cut's agent read is picture-only, so a sound-only edit lock is the instrument and the person.
  expect(gates.map(({ unitKind, gate, authorities }) => ({ unitKind, gate, authorities }))).toEqual([
   { unitKind: "audio", gate: "technical", authorities: ["instrument"] },
   { unitKind: "audio", gate: "review", authorities: ["agent"] },
   { unitKind: "cut", gate: "cut_lock", authorities: ["instrument", "human"] },
   { unitKind: "cut", gate: "assembly", authorities: ["instrument"] },
   { unitKind: "deliver", gate: "package", authorities: ["instrument", "human"] },
  ]);
  expect(gates.some((gate) => gate.unitKind === "shot")).toBe(false);
  expect(validateStudioPolicySnapshot({ ...f3Policy(), gates }).valid).toBe(true);
 });

 test("an invalid arming record is refused by name instead of selecting a fallback", () => {
  const invalid = withArming({ cel_animation: { ...armed.cel_animation!, confirmation: undefined } } as unknown as NonNullable<typeof armed>);
  expect(() => studioReviewGateRoute(invalid, {})).toThrow("instruments.produce-assessment.armed.cel_animation.confirmation");
  expect(() => studioProducePolicyGates({ medium: "audio", release: invalid, confirmed: {} })).toThrow("instruments.produce-assessment.armed.cel_animation.confirmation");
 });

 test("with no release there is no confirmed judge: a person reviews, and a confirmation is only read against its release", () => {
  expect(studioReviewGateRoute(undefined, {})).toBe("person");
  const review = studioProducePolicyGates({ medium: "picture", confirmed: {} }).find((gate) => gate.unitKind === "shot" && gate.gate === "review");
  expect(review?.authorities).toEqual(["human"]);
  expect(review?.humanStage).toBe("take");
  expect(() => studioReviewGateRoute(undefined, confirmed)).toThrow("read against the gate release");
 });
});
