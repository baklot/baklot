import { expect, test } from "bun:test";
import type { StudioCheckJudge, StudioGateRelease } from "../../../core/src/studio/gate-release.ts";
import { bridgeUnit, passageUnit, studioDigest } from "../../src/hosted/studio/contract.ts";
import { loadStudioCheckCalls, studioSubjectMedia } from "../../src/hosted/studio/control-standing.ts";
import { studioCheckCallPath } from "../../src/hosted/studio/control-sets.ts";
import { STUDIO_DEPENDENCY_GRAPH, type StudioEvidenceNode } from "../../src/hosted/studio/dependency-graph.ts";
import { loadStudioBindingState, readStudioProductionView, type StudioProductionView } from "../../src/hosted/studio/controller.ts";
import { hostedActionId } from "../../src/hosted/controller.ts";
import { advanceStudio } from "../../src/hosted/studio/loop.ts";
import { fixtureCheckRun } from "./fixtures/check-run.ts";
import { driveJoinsToPassage, joinsReviewMedia, joinsWorld, prepareJoinsReviewReel, seedJoinsProduction, waitForJoinsReviewReel } from "./fixtures/joins-world.ts";
import { ADDRESS } from "./fixtures/produce-flow.ts";
import { resolveStudioUnits } from "../../src/hosted/studio/lock.ts";
import { readStudioStageCallView, readStudioStageView } from "../../src/hosted/studio/stage-view.ts";
import type { World } from "./fixtures/l-prod-world.ts";
import { readStageBinding, readStageCalls, recordStageCall, stageCallState, studioStageBindingOf, studioStageCallPath, studioStageCallsHeadPath, withdrawStageNote } from "../../src/hosted/studio/stage-calls.ts";
import { studioPinStageNote, studioStageCall } from "../../src/hosted/studio/front-door.ts";
import { readStudioJoinHumanAuthority, studioJoinHumanAuthority, studioJoinReviewMarkers, studioJoinReelMarker } from "../../src/hosted/studio/joins/gate-actions.ts";
import { loadStudioStageRegistry } from "../../src/hosted/studio/stage-registry.ts";
import { STUDIO_TITLE_FORMAT, studioTitlePath } from "../../src/hosted/studio/title.ts";
import { readStudioArtifact, writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { withArtifactScope } from "../../../core/src/gcs-store.ts";
import { studioReviewMediaFor } from "../../src/hosted/studio/review-media.ts";
import type { StudioMediaLaunch } from "../../src/hosted/studio/media-ports.ts";
import { hostedActionPath, hostedProductionPath } from "../../src/hosted/production-state.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { STUDIO_STAGE_CALL_HEAD_FORMAT } from "../../src/hosted/studio/kind.ts";
import type { StateDatabase } from "../../src/hosted/production-state.ts";
import type { EngineGate } from "../../../core/src/studio/common.ts";
import type { StudioRuntime, StudioUnitRef } from "../../src/hosted/studio/contract.ts";
import { AUDIO_UNIT, CUT_UNIT, shotUnit } from "../../src/hosted/studio/contract.ts";
import { readCutLockCalls } from "../../src/hosted/studio/stages/cut-review.ts";
import { F3_GENERATED_SHOT_IDS } from "./fixtures/produce-production.ts";
import { runGate } from "./fixtures/produce-flow.ts";
import { hostedArtifactPath, hostedArtifactProductionGrantPath } from "../../src/hosted/artifact-grants.ts";
import { studioArtifactInputDigest } from "../../src/hosted/studio/graph.ts";
import { lockIntent } from "./fixtures/produce-flow.ts";
import { joinsWorldOver } from "./fixtures/joins-world.ts";
import { APPROVER, FLOW_TAKE_FRAMES, decide, opening, ownMedia, writeDocument } from "./fixtures/produce-flow.ts";
import { f3SoundEdit } from "./fixtures/produce-production.ts";
import { rederiveStudioEditDecision } from "../../src/hosted/studio/edit-decision.ts";
import { openStudioCutReview } from "../../src/hosted/studio/controller.ts";
import { studioPassageResolve } from "../../src/hosted/studio/contract.ts";
import type { Json } from "../../src/hosted/production-state.ts";
import { readStageCallsHead } from "../../src/hosted/studio/stage-calls.ts";

const nodes = STUDIO_DEPENDENCY_GRAPH().evidence as readonly StudioEvidenceNode[];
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
  const media = joinsReviewMedia(world);
  try {
    const prepared = await prepareJoinsReviewReel(world, media);
    const reel = await readStudioArtifact(world.db, { ...ADDRESS, artifactId: "reel/takes" });
    for (const shot of ["SH03", "SH04"]) {
      const accepted = view.state.qualified?.get("accepted")?.get(`shot/${shot}`);
      if (!accepted || !("digest" in accepted)) throw new Error(`${shot} has no accepted take`);
      expect(reel?.revision.inputs).toContainEqual(expect.objectContaining({ artifactId: accepted.artifactId, digest: accepted.digest }));
    }
    await waitForJoinsReviewReel(world, prepared.version);
    await withArtifactScope({ untilMs: Date.now() + 60_000 }, async () => {
      const shown = await readStudioStageView(prepared.rt, ADDRESS, person, "bridges", options);
      expect(JSON.stringify(shown.made)).toContain("The join needs your review.");
      expect(shown.made).toMatchObject({ kind: "player", player: { stageId: "takes", state: "ready" } });
      expect(shown.call).toMatchObject({ kind: "decide", accept: { enabled: true } });
      const callView = await readStudioStageCallView(prepared.rt, ADDRESS, person, "bridges", options);
      expect(callView.binding.evidence).toEqual(expect.arrayContaining([expect.objectContaining({ id: "transitions-takes-reel" })]));
      const copy = await studioReviewMediaFor(world.db, ADDRESS, "takes", prepared.version);
      if (copy === null) throw new Error("the ready review copy disappeared");
      const statePath = `${hostedProductionPath(ADDRESS.accountId, ADDRESS.productionId)}/reviewMedia/${copy.record.id}/state/current`;
      await world.db.transaction(async (tx) => { tx.set(statePath, { ...copy.state, state: "queued", outputs: null }); });
      try {
        await expect(recordStageCall(prepared.rt, ADDRESS, {
          person, call: "accept", clientViewDigest: callView.viewDigest, view: callView,
        })).rejects.toMatchObject({ code: "not_ready" });
        expect(await readStageCalls(world.db, ADDRESS, "bridges")).toEqual([]);
      } finally {
        await world.db.transaction(async (tx) => { tx.set(statePath, copy.state); });
      }
      await expect(studioStageCall(prepared.rt, ADDRESS, {
        person, stageId: "bridges", call: "accept", viewDigest: shown.viewDigest,
      }, options)).resolves.toMatchObject({ callId: expect.any(String) });
    });
  } finally {
    await media.store.dispose?.();
  }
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
  await writeStudioArtifact(world.db, { lineage: { from: "human_input" },
    ...ADDRESS, artifactId: "passage/P1", type: "passage", baseRevision: document.revision.revision,
    content: document.content, author: { kind: "person", accountId: ADDRESS.accountId }, origin: "human_edit", summary: "A new passage revision"
  }, { clock: world.rt.clock! });
  view = await readStudioProductionView(world.db, ADDRESS, world.release);
  passage = view.evaluation!.graph.stations.flatMap((station) => station.units).find((unit) => unit.id === "passage/P1")!;
  expect(passage.gates.find((gate) => gate.id === "review")?.status).not.toBe("passed");
  expect(view.evaluation!.units.find((unit) => unit.unit.id === "cut")?.waiting.cut_lock).toContain("passage/P1");
});

test("a changed takes reel withdraws the old passage review authority", async () => {
  const world = await joinsWorld();
  await driveJoinsToPassage(world, undefined, undefined, true);
  await world.db.transaction(async (tx) => {
    tx.set(`studioAccounts/${ADDRESS.accountId}`, { format: "studio-account-v1", email: "owner@example.test" });
    tx.set(studioTitlePath(ADDRESS.accountId, ADDRESS.productionId), { format: STUDIO_TITLE_FORMAT, title: "Joins" });
  });
  const person = { kind: "person" as const, accountId: ADDRESS.accountId };
  const options = { reads: { release: world.release, agentGrants: [] }, hasPasskey: true, timeZone: "UTC" };
  const media = joinsReviewMedia(world);
  try {
    const prepared = await prepareJoinsReviewReel(world, media);
    await waitForJoinsReviewReel(world, prepared.version);
    await withArtifactScope({ untilMs: Date.now() + 60_000 }, async () => {
      const stage = await readStudioStageCallView(prepared.rt, ADDRESS, person, "bridges", options);
      await studioStageCall(prepared.rt, ADDRESS, { person, stageId: "bridges", call: "accept", viewDigest: stage.viewDigest }, options);
    });
    let view = await readStudioProductionView(world.db, ADDRESS, world.release);
    let passage = view.evaluation!.graph.stations.flatMap((station) => station.units).find((unit) => unit.id === "passage/P1")!;
    expect(passage.gates.find((gate) => gate.id === "review")?.status).toBe("passed");
    const reel = await readStudioArtifact(world.db, { ...ADDRESS, artifactId: "reel/takes" });
    if (!reel?.revision.inputs || !reel.revision.inputDigest) throw new Error("takes reel inputs missing");
    await writeStudioArtifact(world.db, { lineage: { from: "human_input" }, ...ADDRESS, artifactId: "reel/takes", type: "takes-reel", baseRevision: reel.revision.revision,
      content: null, digest: reel.revision.digest, inputs: reel.revision.inputs, inputDigest: reel.revision.inputDigest,
      author: person, origin: "human_edit", summary: "A new reel revision" }, { clock: world.rt.clock! });
    const binding = (await readStageBinding(world.db, ADDRESS, loadStudioStageRegistry().byId.bridges, world.release)).binding;
    expect(stageCallState(await readStageCalls(world.db, ADDRESS, "bridges"), binding.digest)).toBeNull();
    view = await readStudioProductionView(world.db, ADDRESS, world.release);
    passage = view.evaluation!.graph.stations.flatMap((station) => station.units).find((unit) => unit.id === "passage/P1")!;
    expect(passage.gates.find((gate) => gate.id === "review")?.status).not.toBe("passed");
  } finally {
    await media.store.dispose?.();
  }
});

test("a whole passage needs no nonexistent measurement row for its person's review", async () => {
  const db = new MemoryStateDatabase();
  const release = await seedJoinsProduction(db, ADDRESS.accountId, ADDRESS, "human");
  const original = await readStudioProductionView(db, ADDRESS, release);
  if (!original.state.plan.ok) throw new Error("fixture plan is missing");
  const wf = { artifactDigest: studioDigest("artifact"), inputDigest: studioDigest("input"), rubricDigest: studioDigest("rubric"),
    configDigest: studioDigest("config"), controlDigest: studioDigest("control"), implementationDigest: studioDigest("implementation") };
  const qualified = new Map(original.state.qualified);
  qualified.set("accepted", new Map([["shot/SH03", { artifactId: "take/SH03/1", digest: studioDigest("take") }]]));
  const plan = { ...original.state.plan, plan: { ...original.state.plan.plan, passages: original.state.plan.plan.passages.map((passage) =>
    passage.id === "P1" ? { ...passage, construction: "whole" as const, segments: ["SH03"] } : passage) } };
  const item = { station: "produce", unitId: "passage/P1", gate: "technical", authority: "instrument", cost: "free",
    evidenceId: "evidence_whole", binding: wf, result: "pass", instrumentAvailable: true };
  const unit = { unit: passageUnit("P1"), bindings: { technical: wf, review: wf },
    instrumentBindings: { technical: { free: wf } }, authorityBindings: { review: { human: wf } } };
  const graph = { stations: [{ units: [{ id: "passage/P1", gates: [{ id: "technical", status: "passed" }, { id: "review", status: "held" }] }] }] };
  const view = { ...original, state: { ...original.state, qualified, plan }, run: { evidence: [item] },
    evaluation: { units: [unit], graph } } as unknown as StudioProductionView;
  const marker = studioJoinReviewMarkers(view)[0]!;
  const reel = studioJoinReelMarker(view.state);
  const binding = studioStageBindingOf([], [marker, reel]);
  const call = { schemaVersion: 1 as const, id: "call_whole", productionId: ADDRESS.productionId, stageId: "bridges" as const,
    call: "accept" as const, binding, version: null, noteIds: [], actor: { kind: "person" as const, accountId: ADDRESS.accountId }, createdAt: "2026-11-12T09:00:00.000Z" };
  expect(studioJoinHumanAuthority(view, call, ADDRESS.accountId).evidence).toHaveLength(view.human.evidence.length + 1);
  const absent = { ...view, run: { ...view.run!, evidence: [] } };
  expect(studioJoinHumanAuthority(absent, call, ADDRESS.accountId).evidence).toEqual(view.human.evidence);
  const unarmed = { ...view, evaluation: { ...view.evaluation!, graph: { ...view.evaluation!.graph,
    stations: [{ ...view.evaluation!.graph.stations[0]!, units: [{ ...view.evaluation!.graph.stations[0]!.units[0]!,
      gates: [{ id: "technical", status: "held" }, { id: "review", status: "held" }] }] }] } } } as unknown as StudioProductionView;
  expect(studioJoinHumanAuthority(unarmed, call, ADDRESS.accountId).evidence).toEqual(view.human.evidence);
});

test("an unrelated working join makes an accepted passage review stale", async () => {
  const db = new MemoryStateDatabase();
  const release = await seedJoinsProduction(db, ADDRESS.accountId, ADDRESS, "human");
  const original = await readStudioProductionView(db, ADDRESS, release);
  const wf = { artifactDigest: studioDigest("artifact"), inputDigest: studioDigest("input"), rubricDigest: studioDigest("rubric"),
    configDigest: studioDigest("config"), controlDigest: studioDigest("control"), implementationDigest: studioDigest("implementation") };
  const accepted = new Map(["SH03", "SH04"].map((shot) => [`shot/${shot}`, { artifactId: `take/${shot}/1`, digest: studioDigest(shot) }] as const));
  const qualified = new Map(original.state.qualified);
  qualified.set("accepted", accepted);
  const item = { station: "produce", unitId: "passage/P1", gate: "technical", authority: "instrument", cost: "free",
    evidenceId: "evidence_passage", binding: wf, result: "pass", instrumentAvailable: true };
  const passage = { unit: passageUnit("P1"), bindings: { technical: wf, review: wf },
    instrumentBindings: { technical: { free: wf } }, authorityBindings: { review: { human: wf } } };
  const graph = { stations: [{ units: [{ id: "passage/P1", gates: [{ id: "technical", status: "passed" }, { id: "review", status: "held" }] }] }] };
  const view = { ...original, state: { ...original.state, qualified }, run: { evidence: [item] },
    evaluation: { units: [passage], graph } } as unknown as StudioProductionView;
  const check = { instrument: "passage-join-instruments", check: "continuity", result: "pass" };
  const actionId = hostedActionId(ADDRESS.productionId, "gate/passage/P1/technical/instrument", studioDigest(wf));
  await db.transaction(async (tx) => tx.set(hostedActionPath(ADDRESS.accountId, actionId), {
    id: actionId, productionId: ADDRESS.productionId, status: "succeeded", result: { evidenceId: item.evidenceId, result: "pass", checks: [check] }
  }));
  const base = (await readStageBinding(db, ADDRESS, loadStudioStageRegistry().byId.bridges, release)).binding;
  const marker = studioJoinReviewMarkers(view)[0]!;
  const reel = studioJoinReelMarker(view.state);
  const binding = studioStageBindingOf(base.artifacts, [...base.evidence, marker, reel,
    { id: `${item.evidenceId}/${check.instrument}/${check.check}/${studioDigest({ check })}`, inputDigest: wf.inputDigest }]);
  const call = { schemaVersion: 1, id: "call_passage", productionId: ADDRESS.productionId, stageId: "bridges",
    call: "accept", binding, version: null, noteIds: [], actor: { kind: "person", accountId: ADDRESS.accountId }, createdAt: "2026-11-12T09:00:00.000Z" };
  await db.transaction(async (tx) => {
    tx.set(studioStageCallPath(ADDRESS, "bridges", call.id), call);
    tx.set(studioStageCallsHeadPath(ADDRESS, "bridges"), { format: STUDIO_STAGE_CALL_HEAD_FORMAT, productionId: ADDRESS.productionId, stageId: "bridges", callIds: [call.id] });
  });
  expect((await readStudioJoinHumanAuthority(db, ADDRESS, view)).evidence).toHaveLength(view.human.evidence.length + 1);
  await writeStudioArtifact(db, { lineage: { from: "human_input" }, ...ADDRESS, artifactId: "transition-intent/SH01~SH02", type: "transition-intent", baseRevision: null,
    content: { schemaVersion: 1, id: "SH01~SH02", from: "SH01", to: "SH02", intent: "Cut.", method: "cut", frames: 0, audioRelation: "none" },
    author: { kind: "person", accountId: ADDRESS.accountId }, origin: "human_edit", summary: "A separate join" }, { clock: () => Date.UTC(2026, 10, 12, 9) });
  const changedState = await loadStudioBindingState(db, ADDRESS, release);
  const changed = { ...view, state: { ...changedState, qualified } };
  const changedBase = (await readStageBinding(db, ADDRESS, loadStudioStageRegistry().byId.bridges, release)).binding;
  expect(changedBase.artifacts).not.toEqual(base.artifacts);
  expect(studioJoinReviewMarkers(changed)[0]).toEqual(marker);
  expect(studioJoinReelMarker(changed.state)).toEqual(reel);
  expect((await readStudioJoinHumanAuthority(db, ADDRESS, changed)).evidence).toEqual(changed.human.evidence);
});

test("Transitions explains that an unmade passage waits for accepted takes", async () => {
  const world = await joinsWorld();
  await world.db.transaction(async (tx) => {
    tx.set(`studioAccounts/${ADDRESS.accountId}`, { format: "studio-account-v1", email: "owner@example.test" });
    tx.set(studioTitlePath(ADDRESS.accountId, ADDRESS.productionId), { format: STUDIO_TITLE_FORMAT, title: "Joins" });
  });
  const person = { kind: "person" as const, accountId: ADDRESS.accountId };
  const options = { reads: { release: world.release, agentGrants: [] }, hasPasskey: true, timeZone: "UTC" };
  const shown = await readStudioStageView(world.rt, ADDRESS, person, "bridges", options);
  expect(JSON.stringify(shown.made)).toContain("A passage waits for its accepted takes before its join can be reviewed.");
  expect(shown.call.kind === "decide" && shown.call.accept.enabled).toBe(false);
  await expect(studioStageCall(world.rt, ADDRESS, {
    person, stageId: "bridges", call: "accept", viewDigest: shown.viewDigest,
  }, options)).rejects.toMatchObject({ code: "not_waiting" });
  expect(await readStageCalls(world.db, ADDRESS, "bridges")).toEqual([]);
});

test("Transitions refuses an unarmed join review until the takes reel plays", async () => {
  const world = await joinsWorld();
  await driveJoinsToPassage(world, undefined, undefined, true);
  await world.db.transaction(async (tx) => {
    tx.set(`studioAccounts/${ADDRESS.accountId}`, { format: "studio-account-v1", email: "owner@example.test" });
    tx.set(studioTitlePath(ADDRESS.accountId, ADDRESS.productionId), { format: STUDIO_TITLE_FORMAT, title: "Joins" });
  });
  const person = { kind: "person" as const, accountId: ADDRESS.accountId };
  const options = { reads: { release: world.release, agentGrants: [] }, hasPasskey: true, timeZone: "UTC" };
  const shown = await readStudioStageView(world.rt, ADDRESS, person, "bridges", options);
  expect(JSON.stringify(shown.made)).toContain("The takes reel is not ready to play.");
  expect(JSON.stringify(shown.made)).toContain("Wait for the accepted takes before reviewing the join.");
  expect(shown.call.kind === "decide" && shown.call.accept.enabled).toBe(false);
  expect(shown.call.kind === "decide" && shown.call.sendBack.enabled).toBe(true);
  await expect(studioStageCall(world.rt, ADDRESS, {
    person, stageId: "bridges", call: "accept", viewDigest: shown.viewDigest,
  }, options)).rejects.toMatchObject({ code: "not_ready" });
  const { media: _media, ...noMedia } = world.rt;
  const unavailable = await readStudioStageView(noMedia, ADDRESS, person, "bridges", options);
  expect(unavailable.call.kind === "decide" && unavailable.call.accept.enabled).toBe(false);
  await expect(studioStageCall(noMedia, ADDRESS, {
    person, stageId: "bridges", call: "accept", viewDigest: unavailable.viewDigest,
  }, options)).rejects.toMatchObject({ code: "not_ready" });
  const media = joinsReviewMedia(world);
  try {
    const queuedMedia = { ...media, jobs: { async start(target: StudioMediaLaunch) { await target.authorize(); return true; } } };
    const prepared = await prepareJoinsReviewReel(world, queuedMedia);
    expect((await studioReviewMediaFor(world.db, ADDRESS, "takes", prepared.version))?.state.state).toBe("queued");
    await withArtifactScope({ untilMs: Date.now() + 60_000 }, async () => {
      const waiting = await readStudioStageView(prepared.rt, ADDRESS, person, "bridges", options);
      expect(waiting.call.kind === "decide" && waiting.call.accept.enabled).toBe(false);
      await expect(studioStageCall(prepared.rt, ADDRESS, {
        person, stageId: "bridges", call: "accept", viewDigest: waiting.viewDigest,
      }, options)).rejects.toMatchObject({ code: "not_ready" });
    });
  } finally {
    await media.store.dispose?.();
  }
  expect(await readStageCalls(world.db, ADDRESS, "bridges")).toEqual([]);
  const repair = await readStudioStageView(world.rt, ADDRESS, person, "bridges", options);
  await studioPinStageNote(world.rt, ADDRESS, { person, stageId: "bridges", viewDigest: repair.viewDigest, body: "SH02~SH03: explain the hand-off.", expectedEpoch: null }, options);
  const pending = await readStudioStageCallView(world.rt, ADDRESS, person, "bridges", options);
  if (pending.startsDigest === undefined) throw new Error("Transitions revision has no price digest");
  await expect(studioStageCall(world.rt, ADDRESS, { person, stageId: "bridges", call: "send_back", viewDigest: pending.viewDigest, startsDigest: pending.startsDigest }, options))
    .resolves.toMatchObject({ callId: expect.any(String) });
});

/** The runtime the hosted route builds: the stage's reads carry the release, and the runtime carries no release override (apps/studio/server/app.ts). */
function hostedRuntime(rt: StudioRuntime): StudioRuntime {
  const { release: _release, ...hosted } = rt;
  return hosted;
}

function bridgesOptions(release: StudioGateRelease) {
  return { reads: { release, agentGrants: [] }, hasPasskey: true, timeZone: "UTC" };
}

async function namedProduction(db: StateDatabase): Promise<void> {
  await db.transaction(async (tx) => {
    tx.set(`studioAccounts/${ADDRESS.accountId}`, { format: "studio-account-v1", email: "owner@example.test" });
    tx.set(studioTitlePath(ADDRESS.accountId, ADDRESS.productionId), { format: STUDIO_TITLE_FORMAT, title: "Joins" });
  });
}

/** The status of one gate of passage P1 on a view, or undefined when the view holds no such gate. */
function passageGate(view: StudioProductionView, gate: string): string | undefined {
  return view.evaluation?.graph.stations.flatMap((station) => station.units).find((unit) => unit.id === "passage/P1")?.gates.find((item) => item.id === gate)?.status;
}

/** A take the driver did not leave for a shot: written as the F3 review fixture writes one, and only when the shot has no take artifact. */
async function writeMissingTake(db: StateDatabase, release: StudioGateRelease, shotId: string): Promise<void> {
  const artifactId = `take/${shotId}/1`;
  if (await readStudioArtifact(db, { ...ADDRESS, artifactId }) !== null) return;
  const digest = studioDigest({ artifactId });
  await db.transaction(async (tx) => {
    tx.create(hostedArtifactPath(ADDRESS.accountId, digest), { digest, mediaType: "video/mp4", bytes: 4096, verifiedAtMs: Date.now() });
    tx.create(hostedArtifactProductionGrantPath(ADDRESS.accountId, digest, ADDRESS.productionId), { digest, productionId: ADDRESS.productionId });
  });
  const input = studioArtifactInputDigest((await readStudioProductionView(db, ADDRESS, release)).state, artifactId);
  if (!input.ok) throw new Error(input.reasons.join(", "));
  await writeStudioArtifact(db, { lineage: { from: "no_recording_content" },
    ...ADDRESS, artifactId, type: "take", baseRevision: null, content: null, digest, inputDigest: input.digest, inputs: [],
    author: { kind: "system", component: "studio.generate" }, origin: "transform", summary: `Take for ${shotId}`,
  }, { clock: () => Date.UTC(2026, 10, 12, 9) });
}

/** Passes one gate of a unit unless it has already passed on the live view. */
async function passUnlessPassed(db: StateDatabase, release: StudioGateRelease, unit: StudioUnitRef, gate: EngineGate, authority: "instrument" | "agent"): Promise<void> {
  const view = await readStudioProductionView(db, ADDRESS, release);
  const status = view.evaluation?.graph.stations.flatMap((station) => station.units).find((item) => item.id === unit.id)?.gates.find((item) => item.id === gate)?.status;
  if (status !== "passed") await runGate(db, release, unit, gate, authority);
}

/**
 * The cut lock of a joins production. passCutLock writes the F3 timeline, which has no passage item, so this keeps P1 as one item and
 * records the cut proxy the cut binds. The cut lock's instrument pass is a fixture pass: the edit validity of a passage cut is not what
 * this test proves. The cut review is approved by the approver, as the F3 lock does.
 */
async function lockJoinsCut(db: StateDatabase, release: StudioGateRelease): Promise<void> {
  const day = () => Date.UTC(2026, 10, 12, 9);
  const state = (await readStudioProductionView(db, ADDRESS, release)).state;
  const passage = studioPassageResolve(state, "P1");
  const take = state.qualified?.get("accepted")?.get(shotUnit("SH02").id);
  if (passage === null || take === undefined || !("digest" in take)) throw new Error("the joins fixture has no passage P1 or accepted SH02 take");
  const timeline: Json = {
    schemaVersion: 1, fps: 24,
    items: [
      { kind: "composite", shotId: "SH01", digest: studioDigest({ f3Composite: "SH01", frames: FLOW_TAKE_FRAMES }), durationInFrames: FLOW_TAKE_FRAMES },
      { kind: "take", shotId: "SH02", take: { artifactId: take.artifactId, revision: 1, digest: take.digest }, inFrame: 0, outFrame: FLOW_TAKE_FRAMES },
      { kind: "passage", passageId: "P1", digest: passage.digest, durationInFrames: passage.segments.length * FLOW_TAKE_FRAMES },
    ],
    transitions: [
      { from: "SH01", to: "SH02", method: "cut", frames: 0, audioRelation: "none" },
      { from: "SH02", to: "P1", method: "cut", frames: 0, audioRelation: "none" },
    ],
  };
  await writeDocument(db, "timeline", "timeline", timeline, "The joins timeline: P1 is one item");
  await writeDocument(db, "sound-edit", "sound-edit", f3SoundEdit(FLOW_TAKE_FRAMES), "The joins sound edit");
  await rederiveStudioEditDecision(db, ADDRESS, { clock: day, release });
  const derived = (await readStudioProductionView(db, ADDRESS, release)).state;
  const decision = derived.artifacts.get("edit-decision");
  if (decision === undefined) throw new Error("the joins cut derived no edit decision");
  const binding = studioArtifactInputDigest(derived, "cut-proxy");
  if (!binding.ok) throw new Error(binding.reasons.join("; "));
  const digest = studioDigest({ fixtureRender: "cut-proxy", inputDigest: binding.digest });
  await ownMedia(db, digest, "video/mp4");
  const current = await readStudioArtifact(db, { ...ADDRESS, artifactId: "cut-proxy" });
  await writeStudioArtifact(db, { lineage: { from: "no_recording_content" },
    ...ADDRESS, artifactId: "cut-proxy", type: "cut-proxy", baseRevision: current?.revision.revision ?? null, content: null, digest,
    author: { kind: "system", component: "studio.generate" }, origin: "transform", inputs: [{ artifactId: "edit-decision", revision: decision.revision, digest: decision.digest }],
    inputDigest: binding.digest, summary: "The joins fixture cut proxy",
  }, { clock: day });
  await runGate(db, release, CUT_UNIT, "cut_lock", "instrument", { result: "pass", instrumentAvailable: true, detail: "joins fixture: the cut follows the accepted joins" });
  const review = await openStudioCutReview(db, ADDRESS, opening(release), { clock: day });
  await decide(db, release, APPROVER, review.version, { decision: { value: "approve" } });
}

/**
 * One media world per file. Building the passage's measuring pass runs real ffmpeg and the real decoder, which takes most of CI's 75 s limit, so
 * the world is built once, at the passage's measuring pass, and every other test restores a copy of that state. The tests that follow the first
 * do not touch media: what they prove is selection and lock projection over stored calls, and the real Send back and its readiness.
 */
let measured: { readonly snapshot: Map<string, unknown>; readonly release: StudioGateRelease } | null = null;

/** The joins production with the held bridge replaced by a cut intent (a held bridge keeps the cut from passing), seeded and intent-locked. */
async function cutIntentWorld(): Promise<World> {
  const db = new MemoryStateDatabase();
  const release = await seedJoinsProduction(db, undefined, ADDRESS, "human");
  await writeStudioArtifact(db, { lineage: { from: "human_input" },
    ...ADDRESS, artifactId: "transition-intent/SH02~SH03", type: "transition-intent", baseRevision: null,
    content: { schemaVersion: 1, id: "SH02~SH03", from: "SH02", to: "SH03", intent: "Cut across the change of room.", method: "cut", frames: 0, audioRelation: "none" },
    author: { kind: "person", accountId: ADDRESS.accountId }, origin: "human_edit", summary: "A cut for the change of room",
  }, { clock: () => Date.UTC(2026, 10, 12, 9) });
  await lockIntent(db, release);
  return joinsWorldOver(db, release, ADDRESS);
}

/** The passage at its measuring pass: built once (with its media), restored from a copy afterwards. */
async function passageWorld(): Promise<World> {
  if (measured === null) {
    const built = await cutIntentWorld();
    await driveJoinsToPassage(built, undefined, undefined, true);
    await namedProduction(built.db);
    measured = { snapshot: structuredClone(Reflect.get(built.db, "documents") as Map<string, unknown>), release: built.release };
    return built;
  }
  const db = new MemoryStateDatabase();
  Reflect.set(db, "documents", structuredClone(measured.snapshot));
  return joinsWorldOver(db, measured.release, ADDRESS);
}

/** A stage call as the front door records one, written straight to the store on the stage's current binding. */
async function seedCall(db: StateDatabase, release: StudioGateRelease, stageId: "bridges" | "cut" | "continuity" | "sound-edit", call: "accept" | "send_back", version: number | null = null) {
  const { binding } = await readStageBinding(db, ADDRESS, loadStudioStageRegistry().byId[stageId], release);
  const head = await readStageCallsHead(db, ADDRESS, stageId);
  const id = `call_seed_${stageId.replace("-", "_")}_${(head?.callIds.length ?? 0) + 1}`;
  const record = {
    schemaVersion: 1, id, productionId: ADDRESS.productionId, stageId, call, binding, version, noteIds: [],
    actor: { kind: "person", accountId: ADDRESS.accountId }, createdAt: "2026-11-12T09:00:00.000Z",
  };
  await db.transaction(async (tx) => {
    tx.set(studioStageCallPath(ADDRESS, stageId, id), record);
    tx.set(studioStageCallsHeadPath(ADDRESS, stageId), { format: STUDIO_STAGE_CALL_HEAD_FORMAT, productionId: ADDRESS.productionId, stageId, callIds: [...(head?.callIds ?? []), id] });
  });
  return record;
}

/** The shots, the audio and the passage's measuring gate passed, then the cut locked: the locked-cut state of a joins production. */
async function lockedPassageCut(world: World): Promise<void> {
  await writeMissingTake(world.db, world.release, "SH02");
  for (const shotId of F3_GENERATED_SHOT_IDS) {
    await passUnlessPassed(world.db, world.release, shotUnit(shotId), "technical", "instrument");
    await passUnlessPassed(world.db, world.release, shotUnit(shotId), "review", "agent");
  }
  await passUnlessPassed(world.db, world.release, AUDIO_UNIT, "technical", "instrument");
  await passUnlessPassed(world.db, world.release, AUDIO_UNIT, "review", "agent");
  await resolveStudioUnits(world.db, ADDRESS, { ...world.rt, release: world.release });
  await lockJoinsCut(world.db, world.release);
}

/** A real Send back of Transitions: a pinned note, then the priced call, through the hosted route. Returns the note. */
async function sendBackTransitions(world: World, options: ReturnType<typeof bridgesOptions>): Promise<{ readonly noteId: string }> {
  const person = { kind: "person" as const, accountId: ADDRESS.accountId };
  const rt = hostedRuntime(world.rt);
  const bridges = await readStudioStageCallView(rt, ADDRESS, person, "bridges", options);
  const note = await studioPinStageNote(rt, ADDRESS, { person, stageId: "bridges", viewDigest: bridges.viewDigest, body: "SH02~SH03: use a dissolve.", expectedEpoch: null }, options);
  const pending = await readStudioStageCallView(rt, ADDRESS, person, "bridges", options);
  if (pending.startsDigest === undefined) throw new Error("Transitions revision has no price digest");
  await studioStageCall(rt, ADDRESS, { person, stageId: "bridges", call: "send_back", viewDigest: pending.viewDigest, startsDigest: pending.startsDigest }, options);
  expect(stageCallState(await readStageCalls(world.db, ADDRESS, "bridges"), pending.binding.digest)?.call).toBe("send_back");
  return note;
}

test("the hosted route reads the release its call binds, and a fresh Accept of a measured join carries the exact takes player fence: no reel, an earlier view from before the copy finished, or a view without the fence are refused; the fenced fresh view is accepted", async () => {
  const world = await passageWorld();
  const person = { kind: "person" as const, accountId: ADDRESS.accountId };
  const options = bridgesOptions(world.release);
  const hosted = hostedRuntime(world.rt);
  const shown = await readStudioStageView(hosted, ADDRESS, person, "bridges", options);
  expect(JSON.stringify(shown.made)).toContain("The takes reel is not ready to play.");
  expect(shown.call.kind === "decide" && shown.call.accept.enabled).toBe(false);
  await expect(studioStageCall(hosted, ADDRESS, { person, stageId: "bridges", call: "accept", viewDigest: shown.viewDigest }, options))
    .rejects.toMatchObject({ code: "not_ready" });
  expect(await readStageCalls(world.db, ADDRESS, "bridges")).toEqual([]);
  let view = await readStudioProductionView(world.db, ADDRESS, world.release);
  expect(passageGate(view, "review")).not.toBe("passed");
  expect(view.evaluation!.units.find((unit) => unit.unit.id === "cut")?.waiting.cut_lock).toContain("passage/P1");
  const media = joinsReviewMedia(world);
  try {
    const prepared = await prepareJoinsReviewReel(world, media);
    await waitForJoinsReviewReel(world, prepared.version);
    const played = hostedRuntime(prepared.rt);
    const copy = await studioReviewMediaFor(world.db, ADDRESS, "takes", prepared.version);
    if (copy === null) throw new Error("the ready review copy disappeared");
    const statePath = `${hostedProductionPath(ADDRESS.accountId, ADDRESS.productionId)}/reviewMedia/${copy.record.id}/state/current`;
    await withArtifactScope({ untilMs: Date.now() + 60_000 }, async () => {
      // The copy is still being prepared when the owner reads the page: the document and its readiness come from that one read.
      await world.db.transaction(async (tx) => { tx.set(statePath, { ...copy.state, state: "queued", outputs: null }); });
      const early = await readStudioStageCallView(played, ADDRESS, person, "bridges", options);
      expect(early.notReadyLine).toContain("The takes reel is not ready to play.");
      // The copy finishes between that read and the Accept: the Accept made with the earlier view is refused and nothing is recorded.
      await world.db.transaction(async (tx) => { tx.set(statePath, copy.state); });
      await expect(recordStageCall(played, ADDRESS, { person, call: "accept", clientViewDigest: early.viewDigest, view: early })).rejects.toMatchObject({ code: "not_ready" });
      expect(await readStageCalls(world.db, ADDRESS, "bridges")).toEqual([]);
      // A fresh read now shows the ready player, and the server requires its exact fence.
      const ready = await readStudioStageCallView(played, ADDRESS, person, "bridges", options);
      expect(ready.notReadyLine).toBeUndefined();
      expect(ready.playerRequired).toBe("takes");
      expect(ready.reviewMedia).toMatchObject({ stageId: "takes" });
      // The same view with its fence stripped (the digest is unchanged) is refused: when the player is required, an absent fence is a refusal.
      const { reviewMedia: _fence, ...unfenced } = ready;
      await expect(recordStageCall(played, ADDRESS, { person, call: "accept", clientViewDigest: ready.viewDigest, view: unfenced })).rejects.toMatchObject({ code: "not_ready" });
      expect(await readStageCalls(world.db, ADDRESS, "bridges")).toEqual([]);
      const readyShown = await readStudioStageView(played, ADDRESS, person, "bridges", options);
      expect(readyShown.call.kind === "decide" && readyShown.call.accept.enabled).toBe(true);
      await studioStageCall(played, ADDRESS, { person, stageId: "bridges", call: "accept", viewDigest: readyShown.viewDigest }, options);
      expect((await readStageCalls(world.db, ADDRESS, "bridges")).at(-1)).toMatchObject({ call: "accept", stageId: "bridges" });
    });
  } finally {
    await media.store.dispose?.();
  }
  view = await readStudioProductionView(world.db, ADDRESS, world.release);
  expect(passageGate(view, "review")).toBe("passed");
});

test("the call the stage shows on the current binding grants the join review, whichever call was written last", async () => {
  const world = await passageWorld();
  const bridges = loadStudioStageRegistry().byId.bridges;
  await seedCall(world.db, world.release, "bridges", "accept");
  const bindingA = (await readStageBinding(world.db, ADDRESS, bridges, world.release)).binding;
  expect(passageGate(await readStudioProductionView(world.db, ADDRESS, world.release), "review")).toBe("passed");
  // A call written later on another binding, as a release that moves the Transitions binding leaves behind. Written last, it must not decide A's review.
  const bindingB = studioStageBindingOf(bindingA.artifacts, [...bindingA.evidence, { id: "release-b/passage-join-instruments", inputDigest: studioDigest("release-b") }]);
  expect(bindingB.digest).not.toBe(bindingA.digest);
  const head = await readStageCallsHead(world.db, ADDRESS, "bridges");
  if (head === null) throw new Error("the Transitions calls head is missing");
  const callB = {
    schemaVersion: 1, id: "call_release_b", productionId: ADDRESS.productionId, stageId: "bridges", call: "accept", binding: bindingB,
    version: null, noteIds: [], actor: { kind: "person", accountId: ADDRESS.accountId }, createdAt: "2026-11-12T09:00:00.000Z",
  };
  await world.db.transaction(async (tx) => {
    tx.set(studioStageCallPath(ADDRESS, "bridges", callB.id), callB);
    tx.set(studioStageCallsHeadPath(ADDRESS, "bridges"), { ...head, callIds: [...head.callIds, callB.id] });
  });
  const calls = await readStageCalls(world.db, ADDRESS, "bridges");
  expect(calls.at(-1)?.binding.digest).toBe(bindingB.digest);
  // Back on A, with unchanged passage evidence and reel: the stage shows A's accept, and the passage review agrees with it.
  expect(stageCallState(calls, bindingA.digest)?.call).toBe("accept");
  expect(passageGate(await readStudioProductionView(world.db, ADDRESS, world.release), "review")).toBe("passed");
});

test("a Send back on a passage whose cut is not locked withdraws its review: nothing resolves from the retained accept", async () => {
  const world = await passageWorld();
  const options = bridgesOptions(world.release);
  await seedCall(world.db, world.release, "bridges", "accept");
  expect(passageGate(await readStudioProductionView(world.db, ADDRESS, world.release), "review")).toBe("passed");
  await sendBackTransitions(world, options);
  const view = await readStudioProductionView(world.db, ADDRESS, world.release);
  expect(passageGate(view, "review")).not.toBe("passed");
  expect(view.evaluation!.units.find((unit) => unit.unit.id === "cut")?.waiting.cut_lock).toContain("passage/P1");
  expect((await resolveStudioUnits(world.db, ADDRESS, { ...world.rt, release: world.release })).units).not.toContain("passage/P1");
});

test("a locked passage cut keeps the exact lock through a Transitions Send back, a new lock waits for the Transitions accept, and a new Accept needs the takes reel", async () => {
  const world = await passageWorld();
  const person = { kind: "person" as const, accountId: ADDRESS.accountId };
  const options = bridgesOptions(world.release);
  await seedCall(world.db, world.release, "bridges", "accept");
  await lockedPassageCut(world);
  const locked = (await readStudioProductionView(world.db, ADDRESS, world.release)).state.qualified?.get("locked")?.get(CUT_UNIT.id);
  expect(locked).toMatchObject({ artifactId: expect.any(String), digest: expect.any(String) });
  // The cut's other inputs are accepted on this edit, so the only thing a new lock can wait for is Transitions.
  const edit = (await readStudioProductionView(world.db, ADDRESS, world.release)).state.artifacts.get("edit-decision");
  if (edit === undefined) throw new Error("the locked cut has no edit decision");
  for (const stageId of ["cut", "continuity", "sound-edit"] as const) await seedCall(world.db, world.release, stageId, "accept", edit.revision);
  await expect(readCutLockCalls(world.rt, ADDRESS)).resolves.toMatchObject({ calls: expect.any(Array) });
  const note = await sendBackTransitions(world, options);
  // The same lock: the same edit decision artifact and digest, before and after the Send back.
  expect((await readStudioProductionView(world.db, ADDRESS, world.release)).state.qualified?.get("locked")?.get(CUT_UNIT.id)).toEqual(locked);
  // A new lock is not granted by the retained accept: it fails for Transitions and for nothing earlier.
  await expect(readCutLockCalls(world.rt, ADDRESS)).rejects.toMatchObject({ code: "not_ready", message: expect.stringContaining("Transitions") });
  // A fresh Accept on the unchanged binding needs the takes reel to have played, as the first did. The lock above did not replay it.
  await withdrawStageNote(hostedRuntime(world.rt), ADDRESS, { person, stageId: "bridges", noteId: note.noteId, expectedEpoch: null });
  const reaccept = await readStudioStageCallView(hostedRuntime(world.rt), ADDRESS, person, "bridges", options);
  expect(reaccept.waiting).toBe(true);
  expect(reaccept.notReadyLine).toContain("The takes reel is not ready to play.");
  await expect(studioStageCall(hostedRuntime(world.rt), ADDRESS, { person, stageId: "bridges", call: "accept", viewDigest: reaccept.viewDigest }, options))
    .rejects.toMatchObject({ code: "not_ready" });
  expect(stageCallState(await readStageCalls(world.db, ADDRESS, "bridges"), reaccept.binding.digest)?.call).toBe("send_back");
  expect((await readStudioProductionView(world.db, ADDRESS, world.release)).state.qualified?.get("locked")?.get(CUT_UNIT.id)).toEqual(locked);
});
