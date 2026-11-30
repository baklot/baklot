import { expect, test } from "bun:test";
import type { StudioCheckJudge, StudioGateRelease } from "../../../core/src/studio/gate-release.ts";
import { bridgeUnit, passageUnit, studioDigest } from "../../src/hosted/studio/contract.ts";
import { loadStudioCheckCalls, studioSubjectMedia } from "../../src/hosted/studio/control-standing.ts";
import { studioCheckCallPath } from "../../src/hosted/studio/control-sets.ts";
import { STUDIO_DEPENDENCY_GRAPH, type StudioEvidenceNode } from "../../src/hosted/studio/dependency-graph.ts";
import { readStudioProductionView } from "../../src/hosted/studio/controller.ts";
import { advanceStudio } from "../../src/hosted/studio/loop.ts";
import { fixtureCheckRun } from "./fixtures/check-run.ts";
import { driveJoinsToPassage, joinsReviewMedia, joinsWorld, prepareJoinsReviewReel, waitForJoinsReviewReel } from "./fixtures/joins-world.ts";
import { ADDRESS } from "./fixtures/produce-flow.ts";
import { resolveStudioUnits } from "../../src/hosted/studio/lock.ts";
import { readStudioStageCallView, readStudioStageView } from "../../src/hosted/studio/stage-view.ts";
import { readStageBinding, readStageCalls, recordStageCall, stageCallState } from "../../src/hosted/studio/stage-calls.ts";
import { studioPinStageNote, studioStageCall } from "../../src/hosted/studio/front-door.ts";
import { loadStudioStageRegistry } from "../../src/hosted/studio/stage-registry.ts";
import { STUDIO_TITLE_FORMAT, studioTitlePath } from "../../src/hosted/studio/title.ts";
import { readStudioArtifact, writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { withArtifactScope } from "../../../core/src/gcs-store.ts";
import { studioReviewMediaFor } from "../../src/hosted/studio/review-media.ts";
import type { StudioMediaLaunch } from "../../src/hosted/studio/media-ports.ts";
import { hostedProductionPath } from "../../src/hosted/production-state.ts";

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
  await writeStudioArtifact(world.db, {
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
    await writeStudioArtifact(world.db, { ...ADDRESS, artifactId: "reel/takes", type: "takes-reel", baseRevision: reel.revision.revision,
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
