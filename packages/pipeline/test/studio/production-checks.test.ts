import { describe, expect, test } from "bun:test";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { hostedActionPath } from "../../src/hosted/production-state.ts";
import type { WorkflowBinding, WorkflowEvidence } from "../../src/hosted/workflow-graph.ts";
import { studioDigest, type StudioRuntime } from "../../src/hosted/studio/contract.ts";
import type { StudioProductionView } from "../../src/hosted/studio/controller.ts";
import { readStudioProductionChecks } from "../../src/hosted/studio/production-checks.ts";
import { studioRepairSteering } from "../../src/hosted/studio/check-words.ts";
import { STUDIO_GATE_ACTION_FORMAT, STUDIO_GATE_ACTION_KIND } from "../../src/hosted/studio/kind.ts";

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
function action(id: string, checks: unknown[], advisory = false) {
 return { id, productionId: address.productionId, kind: STUDIO_GATE_ACTION_KIND, status: "succeeded",
  payload: { format: STUDIO_GATE_ACTION_FORMAT, unitId: "shot/SH01", gate: "technical", authority: "instrument", cost: "free", binding },
  result: { result: "fail", evidenceId: id, ...(advisory ? { decides: false } : {}), checks },
 };
}


describe("production shot checks", () => {
 test("reads only the latest current evidence and retains advisory status", async () => {
  const db = new MemoryStateDatabase();
  await db.transaction(async (tx) => {
   tx.create(hostedActionPath(address.accountId, "old"), action("old", [{ instrument: "container-facts-ffprobe", check: "size", result: "pass", reasons: [] }]));
   tx.create(hostedActionPath(address.accountId, "new"), action("new", [{ instrument: "container-facts-ffprobe", check: "size", result: "fail", reasons: ["wrong_size"] }], true));
  });
  const rt = { db } as unknown as StudioRuntime;
  const result = await readStudioProductionChecks(rt, address, view([evidence("old"), evidence("stale", false), evidence("new")]));
  expect(result.get("shot/SH01")).toEqual([{ gate: "technical", evidenceId: "new", check: { instrument: "container-facts-ffprobe", check: "size", result: "fail", reasons: ["wrong_size"], decides: false } }]);
 });
 test("passes a current measured deciding failure into the repair wording", async () => {
  const db = new MemoryStateDatabase();
  await db.transaction(async (tx) => {
   tx.create(hostedActionPath(address.accountId, "measured"), action("measured", [{
    instrument: "container-facts-ffprobe", check: "size", result: "fail", reasons: ["wrong_size"],
    measured: { command: ["ffprobe"], input: ["take/SH01/1"], sha256: digest, values: { w: 1024, h: 576, W: 1920, H: 1080 },
     ran: "2026-11-12T00:00:00.000Z", tool: "ffprobe", toolVersion: "1", read: null },
   }]));
  });
  const result = await readStudioProductionChecks({ db } as unknown as StudioRuntime, address, view([evidence("measured")]));
  expect(studioRepairSteering((result.get("shot/SH01") ?? []).map((item) => item.check))).toEqual([
   "Size: It is 1024 by 576; the plan asks for 1920 by 1080.",
  ]);
 });

 test("refuses an action whose saved binding differs from the run's evidence", async () => {
  const db = new MemoryStateDatabase();
  const forged = action("forged", [{ instrument: "container-facts-ffprobe", check: "size", result: "fail", reasons: ["wrong_size"] }]);
  await db.transaction(async (tx) => { tx.create(hostedActionPath(address.accountId, "forged"), { ...forged, payload: { ...forged.payload, binding: { ...binding, inputDigest: studioDigest({ other: true }) } } }); });
  await expect(readStudioProductionChecks({ db } as unknown as StudioRuntime, address, view([evidence("forged")]))).rejects.toThrow("disagrees with its action outcome");
 });

 test("refuses an invalid current check instead of showing it as a result", async () => {
  const db = new MemoryStateDatabase();
  await db.transaction(async (tx) => { tx.create(hostedActionPath(address.accountId, "bad"), action("bad", [{ instrument: "container-facts-ffprobe", result: "pass" }])); });
  await expect(readStudioProductionChecks({ db } as unknown as StudioRuntime, address, view([evidence("bad")]))).rejects.toThrow("invalid check");
 });
});
