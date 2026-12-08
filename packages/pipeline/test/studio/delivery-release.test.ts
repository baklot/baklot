import { expect, test } from "bun:test";
import "../../src/hosted/studio/stages/index.ts";
import { studioReviewConsumedPath, studioReviewChallengePath } from "../../src/hosted/studio/contract.ts";
import { releaseDecision, studioReleaseReadiness } from "../../src/hosted/studio/delivery/release.ts";
import { ensureStudioTitle } from "../../src/hosted/studio/commission.ts";
import { studioRuntime } from "./fixtures/l-prod-world.ts";
import { ADDRESS, seedWorld } from "./fixtures/produce-flow.ts";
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


test("release waits for the unmet prerequisites", async () => {
 const { db, release } = await seedWorld();
 await ensureStudioTitle(db, ADDRESS, "Release fixture");
 const readiness = await studioReleaseReadiness(studioRuntime(db, release), ADDRESS, { kind: "person", accountId: ADDRESS.accountId }, { release, agentGrants: [] });
 expect(readiness.ready).toBe(false);
 expect(readiness.why).toBe("Release waits for picture lock, the mix, the final checks, the handoff and the master format.");
}, 120_000);

test("release refuses a missing placement", async () => {
 const base = new URL("../../src/hosted/studio/", import.meta.url).href;
 // Isolate Bun's module mocks; release must load after its dependencies are replaced.
 const script = `
   import { mock } from "bun:test";
   const base = ${JSON.stringify(base)};
   const frame = await import(base + "stage-view.ts");
   const projects = await import(base + "projects.ts");
   const rights = await import(base + "production-rights.ts");
   const registry = await import(base + "stage-registry.ts");
   const controller = await import(base + "controller.ts");
   const packageStanding = await import(base + "delivery/package-standing.ts");
   await import(base + "stages/index.ts");
   const ids = Object.keys(registry.loadStudioStageRegistry().byId);
   mock.module(base + "stage-view.ts", () => ({ ...frame, readStudioProductionFrame: async () => ({
    phases: [{ stages: ids.map((id) => ({ id, stamp: "passed" })) }]
   }) }));
   mock.module(base + "production-rights.ts", () => ({ ...rights, readStudioRightsHold: async () => null }));
   let placed = true, passing = true;
   mock.module(base + "projects.ts", () => ({ ...projects, readStudioPlacement: async () => placed ? {} : null }));
   mock.module(base + "controller.ts", () => ({ ...controller, readStudioProductionView: async () => ({}) }));
   mock.module(base + "delivery/package-standing.ts", () => ({ ...packageStanding, studioPackageCheckWithStanding: () => passing }));
   const { studioReleaseReadiness } = await import(base + "delivery/release.ts");
   const read = () => studioReleaseReadiness({ db: { get: async () => null } }, { accountId: "test", productionId: "test" }, {}, { release: {}, agentGrants: [] });
   const baseline = await read();
   if (!baseline.ready) throw new Error("ready baseline: " + JSON.stringify(baseline));
   placed = false;
   const result = await read();
   if (result.ready || !result.why?.includes("being moved into its project")) {
    throw new Error("missing placement accepted: " + JSON.stringify(result));
   }
   placed = true;
   passing = false;
   const unchecked = await read();
   if (unchecked.ready || unchecked.why !== "Release waits for the package check.") {
    throw new Error("missing package check accepted: " + JSON.stringify(unchecked));
   }
  `;
 const child = Bun.spawn([process.execPath, "-e", script], { stdout: "pipe", stderr: "pipe" });
 const [exitCode, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
 expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
}, 120_000);

