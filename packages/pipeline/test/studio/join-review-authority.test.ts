import { expect, test } from "bun:test";
import type { StudioCheckJudge, StudioGateRelease } from "../../../core/src/studio/gate-release.ts";
import { bridgeUnit, passageUnit, studioDigest } from "../../src/hosted/studio/contract.ts";
import { loadStudioCheckCalls, studioSubjectMedia } from "../../src/hosted/studio/control-standing.ts";
import { studioCheckCallPath } from "../../src/hosted/studio/control-sets.ts";
import { STUDIO_DEPENDENCY_GRAPH, type StudioEvidenceNode } from "../../src/hosted/studio/dependency-graph.ts";
import { readStudioProductionView } from "../../src/hosted/studio/controller.ts";
import { advanceStudio } from "../../src/hosted/studio/loop.ts";
import { fixtureCheckRun } from "./fixtures/check-run.ts";
import { driveJoinsToPassage, joinsWorld } from "./fixtures/joins-world.ts";
import { ADDRESS } from "./fixtures/produce-flow.ts";
import { resolveStudioUnits } from "../../src/hosted/studio/lock.ts";
import { readStudioStageCallView, readStudioStageView } from "../../src/hosted/studio/stage-view.ts";
import { recordStageCall } from "../../src/hosted/studio/stage-calls.ts";
import { STUDIO_TITLE_FORMAT, studioTitlePath } from "../../src/hosted/studio/title.ts";
import { readStudioArtifact, writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";

const nodes = STUDIO_DEPENDENCY_GRAPH.evidence as readonly StudioEvidenceNode[];
const joinNode = (kind: "passage" | "bridge") => nodes.find((node) => node.instrument === "join-review-agent" && node.unitKind === kind)!;

function armedRelease(base: StudioGateRelease) {
  const instrument = "join-review-agent", medium = "photoreal" as const, checks = ["read"];
  const judge: StudioCheckJudge = { model: { provider: "openai", model: "fixture" }, identity: null, instructionsDigest: studioDigest("instructions") };
  const manifestDigest = studioDigest({ instrument, medium });
  const runId = "check-run-join", callId = "check-call-join";
  const run = fixtureCheckRun(instrument, medium, manifestDigest, runId, checks, judge);
  const runDigest = run.head.runDigest;
  const recordDigest = studioDigest({ schema: "studio-check-confirmation-v1", instrument, medium, manifestDigest, runId, runDigest, checks, judge });
  const call = { format: "studio-check-call-v1", callId, call: "accept", instrument, medium, manifestDigest, runId, runDigest, checks, judge, recordDigest };
  const release: StudioGateRelease = {
    ...base, instruments: {
      ...base.instruments, [instrument]: {
        implementationDigest: studioDigest("implementation"), controls: { [medium]: manifestDigest },
        armed: { [medium]: { confirmation: { callId, recordDigest }, checks, judge } },
      }
    }
  };
  return { release, call, path: studioCheckCallPath(instrument, medium, callId), writes: run.withCall(callId) };
}


test("join review resolves passage and bridge media from every neighboring shot", async () => {
  const world = await joinsWorld();
  const { state } = await readStudioProductionView(world.db, ADDRESS, world.release);
  expect(studioSubjectMedia({ state, unit: passageUnit("P1"), node: joinNode("passage") })).toEqual(["photoreal"]);
  expect(studioSubjectMedia({ state, unit: bridgeUnit("SH02", "SH03"), node: joinNode("bridge") })).toEqual(["photoreal"]);
  expect(studioSubjectMedia({ state, unit: bridgeUnit("missing", "SH03"), node: joinNode("bridge") })).toBeNull();
  if (!state.plan.ok) throw new Error("fixture plan unavailable");
  const mixed = {
    ...state, plan: {
      ...state.plan, plan: {
        ...state.plan.plan, shots: state.plan.plan.shots.map((shot) =>
          shot.id === "SH04" ? { ...shot, measures: { ...shot.measures!, medium: "cel_animation" as const } } : shot)
      }
    }
  };
  expect(studioSubjectMedia({ state: mixed, unit: passageUnit("P1"), node: joinNode("passage") })).toEqual(["photoreal", "cel_animation"]);
});

test("confirmed photoreal join review queues after the measuring pass; unarmed does not", async () => {
  const world = await joinsWorld();
  await driveJoinsToPassage(world, undefined, undefined, true);
  const unarmed = await advanceStudio(world.db, ADDRESS, world.rt);
  expect(unarmed.actions.some((action) => action.gate === "review" && action.authority === "agent")).toBe(false);
  const armed = armedRelease(world.release);
  const unconfirmed = await advanceStudio(world.db, ADDRESS, { ...world.rt, release: armed.release });
  expect(unconfirmed.actions.some((action) => action.gate === "review" && action.authority === "agent")).toBe(false);
  await world.db.transaction(async (tx) => { tx.set(armed.path, armed.call); for (const item of armed.writes) tx.set(item.path, item.value); });
  expect((await loadStudioCheckCalls(world.db, armed.release)).size).toBeGreaterThan(0);
  const advanced = await advanceStudio(world.db, ADDRESS, { ...world.rt, release: armed.release });
  expect(advanced.actions.some((action) => action.gate === "review" && action.authority === "agent" && action.step === "enqueued")).toBe(true);
});

test("unarmed passage holds the cut until a current Transitions call", async () => {
  const world = await joinsWorld();
  await driveJoinsToPassage(world, undefined, undefined, true);
  let view = await readStudioProductionView(world.db, ADDRESS, world.release);
  let passage = view.evaluation!.graph.stations.flatMap((station) => station.units).find((unit) => unit.id === "passage/P1")!;
  expect(passage.gates.find((gate) => gate.id === "technical")?.status).toBe("passed");
  expect(passage.gates.find((gate) => gate.id === "review")?.status).not.toBe("passed");
  expect(passage.status).not.toBe("passed");
  expect(view.evaluation!.units.find((unit) => unit.unit.id === "cut")?.waiting.cut_lock).toContain("passage/P1");
  expect((await resolveStudioUnits(world.db, ADDRESS, { ...world.rt, release: world.release })).units).not.toContain("passage/P1");
  const rt = world.rt;
  await world.db.transaction(async (tx) => {
    tx.set(`studioAccounts/${ADDRESS.accountId}`, { format: "studio-account-v1", email: "owner@example.test" });
    tx.set(studioTitlePath(ADDRESS.accountId, ADDRESS.productionId), { format: STUDIO_TITLE_FORMAT, title: "Joins" });
  });
  const person = { kind: "person" as const, accountId: ADDRESS.accountId };
  const options = { reads: { release: world.release, agentGrants: [] }, hasPasskey: true, timeZone: "UTC" };
  const shown = await readStudioStageView(rt, ADDRESS, person, "bridges", options);
  expect(JSON.stringify(shown)).toContain("needs your review");
  expect(JSON.stringify(shown)).toContain("reel is not ready");
  const callView = await readStudioStageCallView(rt, ADDRESS, person, "bridges", options);
  await recordStageCall(rt, ADDRESS, { person, call: "accept", clientViewDigest: callView.viewDigest, view: callView });
  view = await readStudioProductionView(world.db, ADDRESS, world.release);
  passage = view.evaluation!.graph.stations.flatMap((station) => station.units).find((unit) => unit.id === "passage/P1")!;
  expect(passage.gates.find((gate) => gate.id === "review")?.status).toBe("passed");
  const bridge = view.evaluation!.graph.stations.flatMap((station) => station.units).find((unit) => unit.id === "bridge/SH02~SH03")!;
  expect(bridge.gates.find((gate) => gate.id === "bridge_continuity")?.status).toBe("held");
  expect(bridge.status).not.toBe("passed");
  expect((await resolveStudioUnits(world.db, ADDRESS, { ...world.rt, release: world.release })).units).toContain("passage/P1");
  view = await readStudioProductionView(world.db, ADDRESS, world.release);
  expect(view.evaluation!.units.find((unit) => unit.unit.id === "cut")?.waiting.cut_lock ?? "").not.toContain("passage/P1");
  const document = await readStudioArtifact(world.db, { ...ADDRESS, artifactId: "passage/P1" });
  if (document === null || document.content === null) throw new Error("missing fixture passage");
  await writeStudioArtifact(world.db, {
    ...ADDRESS, artifactId: "passage/P1", type: "passage", baseRevision: document.revision.revision,
    content: document.content, author: { kind: "person", accountId: ADDRESS.accountId }, origin: "human_edit", summary: "A new passage revision"
  }, { clock: world.rt.clock! });
  view = await readStudioProductionView(world.db, ADDRESS, world.release);
  passage = view.evaluation!.graph.stations.flatMap((station) => station.units).find((unit) => unit.id === "passage/P1")!;
  expect(passage.gates.find((gate) => gate.id === "review")?.status).not.toBe("passed");
  expect(view.evaluation!.units.find((unit) => unit.unit.id === "cut")?.waiting.cut_lock).toContain("passage/P1");
});
