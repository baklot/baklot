import { describe, expect, test } from "bun:test";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { hostedActionPath } from "../../src/hosted/production-state.ts";
import type { WorkflowBinding, WorkflowEvidence } from "../../src/hosted/workflow-graph.ts";
import { studioDigest, type StudioRuntime } from "../../src/hosted/studio/contract.ts";
import type { StudioProductionView } from "../../src/hosted/studio/controller.ts";
import { readStudioProductionChecks } from "../../src/hosted/studio/production-checks.ts";

const address = { accountId: "account", productionId: "production" };
const digest = studioDigest({ binding: "current" });
const binding: WorkflowBinding = { artifactDigest: digest, inputDigest: digest, rubricDigest: digest, configDigest: digest, controlDigest: digest, implementationDigest: digest };
function evidence(id: string, current = true): WorkflowEvidence {
 return { station: "produce", unitId: "shot/SH01", gate: "technical", authority: "instrument", evidenceId: id,
  binding: current ? binding : { ...binding, inputDigest: studioDigest({ old: true }) }, instrumentAvailable: true, result: "fail", cost: "free" };
}
function view(records: WorkflowEvidence[]): StudioProductionView {
 return { run: { evidence: records }, evaluation: { units: [{ unit: { id: "shot/SH01", kind: "shot" }, bindings: { technical: binding },
  authorityBindings: {}, instrumentBindings: { technical: { free: binding } } }] } } as unknown as StudioProductionView;
}

describe("production shot checks", () => {
 test("reads only the latest current evidence and retains advisory status", async () => {
  const db = new MemoryStateDatabase();
  await db.transaction(async (tx) => {
   tx.create(hostedActionPath(address.accountId, "old"), { productionId: address.productionId, result: { result: "fail", checks: [{ instrument: "container-facts-ffprobe", check: "size", result: "pass", reasons: [] }] } });
   tx.create(hostedActionPath(address.accountId, "new"), { productionId: address.productionId, result: { result: "fail", decides: false, checks: [{ instrument: "container-facts-ffprobe", check: "size", result: "fail", reasons: ["wrong_size"] }] } });
  });
  const rt = { db } as unknown as StudioRuntime;
  const result = await readStudioProductionChecks(rt, address, view([evidence("old"), evidence("stale", false), evidence("new")]));
  expect(result.get("shot/SH01")).toEqual([{ gate: "technical", evidenceId: "new", check: { instrument: "container-facts-ffprobe", check: "size", result: "fail", reasons: ["wrong_size"], decides: false } }]);
 });
 test("refuses an invalid current check instead of showing it as a result", async () => {
  const db = new MemoryStateDatabase();
  await db.transaction(async (tx) => { tx.create(hostedActionPath(address.accountId, "bad"), { productionId: address.productionId, result: { result: "fail", checks: [{ instrument: "container-facts-ffprobe", result: "pass" }] } }); });
  await expect(readStudioProductionChecks({ db } as unknown as StudioRuntime, address, view([evidence("bad")]))).rejects.toThrow("invalid check");
 });
});
