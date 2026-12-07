import { expect, test } from "bun:test";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { hostedProductionPath } from "../../src/hosted/production-state.ts";
import type { StudioRuntime } from "../../src/hosted/studio/contract.ts";
import { runTechnique, type StudioTechniqueRunJob } from "../../src/hosted/studio/technique-runner.ts";

const address = { accountId: "test-account", productionId: "test-production" };
const digest = `sha256:${"1".repeat(64)}`;

test("runs the supplied implementation registry and refuses an unregistered selection", async () => {
 const db = new MemoryStateDatabase();
 await db.transaction(async (tx) => tx.create(hostedProductionPath(address.accountId, address.productionId), {
  id: address.productionId, revision: 1, status: "active", state: { hostedAdmission: "studio-v1" }, updatedAtMs: 0,
 }));
 let runs = 0;
 const implementation = { module: "checks/techniques/synthetic.ts", export: "run", digest, run: async () => {
  runs++;
  return { tools: [], models: [], measurements: [], outputs: [] };
 } };
 const technique = { id: "synthetic", kind: "tools_only", stages: ["cut"], guarantees: [], steps: [],
  implementation: { module: implementation.module, export: implementation.export, asks: ["time-cut-to-narration"] } };
 const job = {
  stage: "cut", ask: { kind: "time-cut-to-narration" }, commercial: false, expectedEpoch: null,
  registry: { techniques: [technique], guarantees: { guarantees: {} }, roles: [], tools: { byId: {} }, digest },
  availability: { toolAvailable: () => true, modelPrice: async () => ({ kind: "unavailable", missing: "none" }) },
  controls: { isRegistered: () => false, isArmed: () => false }, implementations: { synthetic: implementation },
 } as unknown as StudioTechniqueRunJob;
 const runtime = { db, clock: () => Date.UTC(2026, 0, 1) } as unknown as StudioRuntime;
 const result = await runTechnique(runtime, address, job);
 expect(result.kind).toBe("recorded");
 expect(runs).toBe(1);
 await expect(runTechnique(runtime, address, { ...job, implementations: {} })).rejects.toThrow("technique implementation not registered: synthetic");
 expect(runs).toBe(1);
});
