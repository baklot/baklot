import { expect, test } from "bun:test";
import "../../src/hosted/studio/stages/index.ts";
import { buildStudioBindingState } from "../../src/hosted/studio/binding-state.ts";
import { DELIVER_UNIT, studioDigest, studioReviewConsumedPath, studioReviewChallengePath } from "../../src/hosted/studio/contract.ts";
import { studioDecisionBinding, studioGateBinding } from "../../src/hosted/studio/graph.ts";
import { HUMAN_CURRENCY_KEYS } from "../../src/hosted/studio/human-currency.ts";
import { releaseDecision, studioReleaseReadiness } from "../../src/hosted/studio/delivery/release.ts";
import { ensureStudioTitle } from "../../src/hosted/studio/commission.ts";
import { studioRuntime } from "./fixtures/l-prod-world.ts";
import { ADDRESS, seedWorld } from "./fixtures/produce-flow.ts";
import { f1Policy } from "./fixtures/synthetic-production.ts";
import { STUDIO_GATE_RELEASE } from "../../src/hosted/studio/release-data.ts";
import { testPasskeyVerifier } from "./fixtures/greenlight-passkey.ts";

test("release module can be imported before the stage registry", () => {
 const module = new URL("../../src/hosted/studio/delivery/release.ts", import.meta.url).pathname;
 const result = Bun.spawnSync([process.execPath, "-e", `await import(${JSON.stringify(module)})`], { stdout: "pipe", stderr: "pipe" });
 expect({ exitCode: result.exitCode, stderr: result.stderr.toString() }).toEqual({ exitCode: 0, stderr: "" });
});

test("a consumed release challenge is refused before readiness is rechecked", async () => {
 const { db, release } = await seedWorld();
 const challengeId = "consumed-release";
 await db.transaction(async (tx) => {
  tx.set(studioReviewChallengePath(ADDRESS.accountId, ADDRESS.productionId, challengeId), { challenge: { decision: "approve" } });
  tx.set(studioReviewConsumedPath(ADDRESS.accountId, ADDRESS.productionId, challengeId), { consumed: true });
 });
 const rt = studioRuntime(db, release);
 await expect(releaseDecision.record(rt, ADDRESS, {
  person: { kind: "person", accountId: ADDRESS.accountId }, challengeId, response: {},
 }, { verifier: testPasskeyVerifier })).rejects.toMatchObject({ code: "challenge_consumed", message: "the challenge was already consumed" });
}, 120_000);

test("package decision and package gate have distinct human currency", () => {
 const artifacts = [
  { artifactId: "delivery-manifest", type: "delivery-manifest" as const, revision: 1, digest: studioDigest("manifest"), content: null, inputDigest: null },
  { artifactId: "master/16x9", type: "master" as const, revision: 1, digest: studioDigest("master"), content: null, inputDigest: null },
  { artifactId: "master-spec/16x9", type: "master-spec" as const, revision: 1, digest: studioDigest("spec"), content: null, inputDigest: null },
  { artifactId: "edit-decision", type: "edit-decision" as const, revision: 1, digest: studioDigest("edit"), content: null, inputDigest: null },
 ];
 const base = buildStudioBindingState({ productionId: "f1", artifacts, policy: f1Policy(), release: STUDIO_GATE_RELEASE });
 const state = { ...base, qualified: new Map([["locked" as const, new Map([["cut", { artifactId: "edit-decision", digest: studioDigest("edit") }]])]]) };
 const gate = studioGateBinding(state, DELIVER_UNIT, "package", "human");
 const decision = studioDecisionBinding(state, "package", { kind: "production" });
 expect(gate.ok).toBe(true);
 expect(decision.ok).toBe(true);
 if (!gate.ok || !decision.ok) throw new Error(JSON.stringify({ gate, decision }));
 expect(HUMAN_CURRENCY_KEYS.filter((key) => gate.binding[key] !== decision.binding[key])).toContain("artifactDigest");
 expect(HUMAN_CURRENCY_KEYS.filter((key) => gate.binding[key] !== decision.binding[key])).toContain("inputDigest");
});

test("release waits for the unmet prerequisites", async () => {
 const { db, release } = await seedWorld();
 await ensureStudioTitle(db, ADDRESS, "Release fixture");
 const readiness = await studioReleaseReadiness(studioRuntime(db, release), ADDRESS, { kind: "person", accountId: ADDRESS.accountId }, { release, agentGrants: [] });
 expect(readiness.ready).toBe(false);
 expect(readiness.why).toBe("Release waits for picture lock, the mix, the final checks, the handoff and the master format.");
}, 120_000);

for (const missing of ["placement", "package check"] as const) {
 test(`release refuses a missing ${missing}`, async () => {
  const base = new URL("../../src/hosted/studio/", import.meta.url).href;
  // Isolate Bun's module mocks; release must load after its dependencies are replaced.
  const script = `
   import { mock } from "bun:test";
   const base = ${JSON.stringify(base)};
   const frame = await import(base + "stage-view.ts");
   const projects = await import(base + "projects.ts");
   const rights = await import(base + "production-rights.ts");
   const controller = await import(base + "controller.ts");
   const registry = await import(base + "stage-registry.ts");
   await import(base + "stages/index.ts");
   const ids = Object.keys(registry.loadStudioStageRegistry().byId);
   mock.module(base + "stage-view.ts", () => ({ ...frame, readStudioProductionFrame: async () => ({
    phases: [{ stages: ids.map((id) => ({ id, stamp: "passed" })) }]
   }) }));
   mock.module(base + "production-rights.ts", () => ({ ...rights, readStudioRightsHold: async () => null }));
   let placed = true;
   mock.module(base + "projects.ts", () => ({ ...projects, readStudioPlacement: async () => placed ? {} : null }));
   const binding = { test: "current" };
   let passed = true;
   mock.module(base + "controller.ts", () => ({ ...controller, readStudioProductionView: async () => ({
    evaluation: { units: [{ unit: { id: "deliver" }, instrumentBindings: {}, bindings: { package: binding }, authorityBindings: {} }] },
    run: { evidence: passed ? [{ unitId: "deliver", gate: "package", authority: "instrument", binding, result: "pass" }] : [] }
   }) }));
   const { DELIVER_UNIT } = await import(base + "contract.ts");
   if (DELIVER_UNIT.id !== "deliver") throw new Error("fixture delivery unit mismatch");
   const { studioReleaseReadiness } = await import(base + "delivery/release.ts");
   const read = () => studioReleaseReadiness({ db: {} }, {}, {}, { release: {}, agentGrants: [] });
   const baseline = await read();
   if (!baseline.ready) throw new Error("ready baseline: " + JSON.stringify(baseline));
   ${missing === "placement" ? "placed = false;" : "passed = false;"}
   const result = await read();
   if (result.ready || !result.why?.includes(${JSON.stringify(missing === "placement" ? "being moved into its project" : "package check")})) {
    throw new Error("missing ${missing} accepted: " + JSON.stringify(result));
   }
  `;
  const child = Bun.spawn([process.execPath, "-e", script], { stdout: "pipe", stderr: "pipe" });
  const [exitCode, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
 }, 120_000);
}
