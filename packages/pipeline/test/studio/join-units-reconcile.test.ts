import { describe, expect, test } from "bun:test";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { readStudioArtifact, writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { loadStudioBindingState, readStudioProductionView, unitViewOf } from "../../src/hosted/studio/controller.ts";
import { studioDigest, studioMissingJoinUnits } from "../../src/hosted/studio/contract.ts";
import { upgradeStudioCutPolicy } from "../../src/hosted/studio/production-policy.ts";
import { BRIDGE_ID, joinsDocuments, joinsWorld, seedJoinsProduction } from "./fixtures/joins-world.ts";
import { ADDRESS, FLOW_TAKE_FRAMES, OWNER, clock, lockIntent } from "./fixtures/produce-flow.ts";
import { f3Documents, seedF3 } from "./fixtures/produce-production.ts";

/**
 * An existing run and a plan that has since named a passage and a generated bridge (L-IJ 3.3). The policy upgrade adds the gate records of
 * the join units, not the units: the run keeps the units it was locked with. The cut must hold on each join unit it lacks, and the intent
 * lock must be the thing that adds it.
 */
describe("a run that lacks the join units its plan now names", () => {
  test("lists the passage and the bridge the run does not hold, and nothing once it holds them", async () => {
    const db = new MemoryStateDatabase();
    await seedJoinsProduction(db);
    const state = await loadStudioBindingState(db, ADDRESS);
    const shots = ["shot/SH01", "shot/SH02", "shot/SH03", "shot/SH04", "audio", "cut"];
    expect(studioMissingJoinUnits(state, shots)).toEqual(["passage/P1", `bridge/${BRIDGE_ID}`]);
    expect(studioMissingJoinUnits(state, [...shots, "passage/P1"])).toEqual([`bridge/${BRIDGE_ID}`]);
    expect(studioMissingJoinUnits(state, [...shots, "passage/P1", `bridge/${BRIDGE_ID}`])).toEqual([]);
  });

  test("the cut holds, naming each missing join unit, until the intent lock adds it; a run that holds them names none", async () => {
    // The older run: locked over a plan of shots alone, its policy upgraded afterwards, then the plan names a passage and a bridge.
    const db = new MemoryStateDatabase();
    const seeded = await seedF3(db, {
      clock,
      custom: { address: ADDRESS, documents: f3Documents({ generatedTakeFrames: FLOW_TAKE_FRAMES }), shotIds: ["SH01", "SH02", "SH03", "SH04"], cueIds: ["l1"], mediaDigest: async () => null },
    });
    await upgradeStudioCutPolicy(db, ADDRESS, null, clock);
    await lockIntent(db, seeded.release);
    const before = await readStudioProductionView(db, ADDRESS, seeded.release);
    expect(before.run?.run.stations.find((station) => station.slug === "produce")?.units.map((unit) => unit.id).filter((id) => id.startsWith("passage/") || id.startsWith("bridge/"))).toEqual([]);
    for (const doc of joinsDocuments()) {
      const current = await readStudioArtifact(db, { ...ADDRESS, artifactId: doc.artifactId });
      if (current !== null && current.pointer.digest === studioDigest(doc.content)) continue;
      await writeStudioArtifact(db, { lineage: { from: "human_input" }, ...ADDRESS, artifactId: doc.artifactId, type: doc.type, baseRevision: current?.revision.revision ?? null, content: doc.content, author: OWNER, origin: "human_edit", summary: "the plan names its joins" }, { clock });
    }
    const upgraded = await readStudioProductionView(db, ADDRESS, seeded.release);
    expect(upgraded.state.plan.ok && upgraded.state.plan.plan.passages.map((passage) => passage.id)).toEqual(["P1"]);
    const lockGate = unitViewOf(upgraded.evaluation!.graph, "cut")?.gates.find((gate) => gate.id === "cut_lock");
    expect(lockGate?.status).not.toBe("passed");
    expect(lockGate?.reason).toContain("passage/P1 has no unit in the run");
    expect(lockGate?.reason).toContain(`bridge/${BRIDGE_ID} has no unit in the run`);

    // A run that was locked over the same plan holds the units, and the cut names no missing unit.
    const whole = await joinsWorld();
    const view = await readStudioProductionView(whole.db, ADDRESS, whole.release);
    expect(unitViewOf(view.evaluation!.graph, "cut")?.gates.find((gate) => gate.id === "cut_lock")?.reason ?? "").not.toContain("has no unit in the run");
  }, 120_000);
});
