import { describe, expect, test } from "bun:test";
import type { StudioGateRelease } from "../../../core/src/studio/gate-release.ts";
import type { Json, StateDatabase } from "../../src/hosted/production-state.ts";
import { AUDIO_UNIT, CUT_UNIT, shotUnit, studioDigest, type StudioArtifactSnapshot, type StudioBindingState, type StudioUnitRef } from "../../src/hosted/studio/contract.ts";
import { assertStudioArtifactDerivable, enqueueStudioGateAction, openStudioCutReview, readStudioWorkflow } from "../../src/hosted/studio/controller.ts";
import { enqueueStudioGeneration } from "../../src/hosted/studio/generation.ts";
import { STUDIO_DEPENDENCY_GRAPH } from "../../src/hosted/studio/dependency-graph.ts";
import { studioArtifactCurrency } from "../../src/hosted/studio/graph.ts";
import { readStudioArtifact, writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { lockStudioProduce, resolveStudioUnits } from "../../src/hosted/studio/lock.ts";
import { StudioControllerRefused, type StudioAddress } from "../../src/hosted/studio/controller-core.ts";
import { F3_SHOT_IDS, f3Timeline } from "./fixtures/produce-production.ts";
import {
  ADDRESS,
  OPTIONS,
  FLOW_TAKE_FRAMES,
  SYSTEM,
  clock,
  committedFixture,
  generate,
  judgeStillGate,
  lockIntent,
  opening,
  ownMedia,
  passAllShots,
  passAssembly,
  passAudio,
  passCutLock,
  refusalOf,
  requireGenerated,
  reviewStills,
  runGate,
  runtimeOf,
  seedWorld,
  stateOf,
  takeRefs,
  viewOf,
  writeCut,
  writeDocument,
  type Runtime,
} from "./fixtures/produce-flow.ts";
import { grantTestSpend, withSpendGrant } from "../../../core/src/spend-authority.ts";
import type { Spend } from "./fixtures/produce-flow.ts";

/** A still send needs a spend grant. The grant is made here, in the test file, never in the shared fixture (paid-endpoints rule f). */
const spend: Spend = (run) => withSpendGrant(grantTestSpend(), run);

/**
 * The cut lock, the finishing and the masters of DISPATCH slice S10 (section 7, C4): fixture F3 through the real functions.
 * The cut lock's instrument is checkEditValidity over the timeline and sound edit; its human approval is a cut review.
 * No network, no spend.
 */

const GENERATED = ["SH02", "SH03", "SH04"] as const;
const MASTER_ID = "master/16x9";
const FINISHING: readonly { readonly artifactId: string; readonly type: "master-spec" | "mix" | "titles" | "captions" | "picture-treatment" }[] = [
  { artifactId: "master-spec/16x9", type: "master-spec" },
  { artifactId: "mix", type: "mix" },
  { artifactId: "titles", type: "titles" },
  { artifactId: "captions", type: "captions" },
  { artifactId: "picture-treatment", type: "picture-treatment" },
];
/** The four shot units and the audio unit: the units the cut depends on (03 section 1.2). */
const CUT_UPSTREAM: readonly StudioUnitRef[] = [...F3_SHOT_IDS.map((shotId) => shotUnit(shotId)), AUDIO_UNIT];

/**
 * Every take exists. Every produce unit's gates run except the named one's, and the units whose gates all ran are resolved,
 * so the named unit is the only one not passed. The take of each shot is made whether or not the shot passes, so the
 * timeline can be written and cut_lock is judged on its unit dependency alone.
 */
async function passAllExcept(db: StateDatabase, runtime: Runtime, release: StudioGateRelease, skip: StudioUnitRef): Promise<void> {
  for (const shotId of F3_SHOT_IDS) await requireGenerated(db, runtime, shotId, "shot-still");
  for (const shotId of F3_SHOT_IDS) await judgeStillGate(db, runtime, release, shotId);
  await reviewStills(db, release, F3_SHOT_IDS, Object.fromEntries(F3_SHOT_IDS.map((shotId) => [shotId, "approve" as const])));
  for (const shotId of F3_SHOT_IDS) {
    await requireGenerated(db, runtime, shotId, "take");
    if (shotUnit(shotId).id === skip.id) continue;
    await runGate(db, release, shotUnit(shotId), "technical", "instrument");
    await runGate(db, release, shotUnit(shotId), "review", "agent");
  }
  if (skip.id !== AUDIO_UNIT.id) {
    await runGate(db, release, AUDIO_UNIT, "technical", "instrument");
    await runGate(db, release, AUDIO_UNIT, "review", "agent");
  }
  await resolveStudioUnits(db, ADDRESS, { ...OPTIONS, release });
}

/** One gate of the cut unit, from the view: its status and its reason. */
async function cutGate(db: StateDatabase, release: StudioGateRelease, gate: string) {
  const view = await viewOf(db, release);
  const cut = view.graph!.stations.find((station) => station.id === "produce")!.units.find((unit) => unit.id === CUT_UNIT.id)!;
  return cut.gates.find((item) => item.id === gate)!;
}

/** The status of one gate of the cut unit, from the view. */
async function cutGateStatus(db: StateDatabase, release: StudioGateRelease, gate: string): Promise<string> {
  return (await cutGate(db, release, gate)).status;
}

/** Writes the current master of MASTER_ID as a transform revision over the given input digest. */
async function writeMaster(db: StateDatabase, address: StudioAddress, inputDigest: string): Promise<void> {
  const digest = studioDigest({ master: MASTER_ID, inputDigest });
  await ownMedia(db, digest, "video/mp4");
  const current = await readStudioArtifact(db, { ...address, artifactId: MASTER_ID });
  await writeStudioArtifact(
    db,
    { lineage: { from: "no_recording_content" }, ...address, artifactId: MASTER_ID, type: "master", baseRevision: current?.revision.revision ?? null, content: null, digest, author: SYSTEM, origin: "transform", inputs: [], inputDigest, summary: "The 16:9 master from the cut" },
    { clock },
  );
}

/** Writes the five finishing documents the master is derived from, each from its committed mirror-valid fixture. */
async function writeFinishing(db: StateDatabase): Promise<void> {
  for (const doc of FINISHING) await writeDocument(db, doc.artifactId, doc.type, committedFixture(doc.type) as Json, `The ${doc.artifactId} finishing document`);
}

describe("finishing does not start before the cut lock", () => {
  test("generation reads the same confirmed intent standing as the workflow", async () => {
    const { db, release } = await seedWorld();
    await lockIntent(db, release);
    const callId = release.instruments["animatic-render-otio"]!.armed!.document!.confirmation.callId;
    const path = `studioChecks/animatic-render-otio~document/calls/${Buffer.from(callId).toString("base64url")}`;
    const call = await db.get<Record<string, unknown>>(path);
    if (call === null) throw new Error("fixture confirmation is missing");
    await db.transaction(async (tx) => { tx.set(path, { ...call, call: "send_back" }); });
    const workflow = await readStudioWorkflow(db, ADDRESS, { release });
    const intent = workflow.graph!.stations.find((station) => station.id === "intent")!.units.find((unit) => unit.id === "intent")!;
    expect(intent.gates.find((gate) => gate.id === "animatic")?.status).toBe("held");
    expect(intent.status).toBe("held");
    await expect(enqueueStudioGeneration(db, ADDRESS, { shotId: "SH02", artifact: "shot-still" }, { ...OPTIONS, release })).rejects.toThrow("intent has not passed");
    await db.transaction(async (tx) => { tx.set(path, call); });
    expect((await enqueueStudioGeneration(db, ADDRESS, { shotId: "SH02", artifact: "shot-still" }, { ...OPTIONS, release })).actionId).toBeTruthy();
  });

  test("assembly is pending and refused, and a master's input digest is unavailable, before the cut lock has passed", async () => {
    const { db, release } = await seedWorld();
    await lockIntent(db, release);
    await passAllShots(db, runtimeOf(release, spend), release);
    await passAudio(db, release);

    expect(await cutGateStatus(db, release, "assembly")).toBe("pending");
    const refusal = await refusalOf(enqueueStudioGateAction(db, ADDRESS, { unit: CUT_UNIT, gate: "assembly", authority: "instrument" }, { ...OPTIONS, release }));
    expect(refusal.reasons).toContain("assembly waits for cut_lock to pass: cut_lock is pending");

    const state = await stateOf(db, release);
    expect(() => assertStudioArtifactDerivable(state, MASTER_ID)).toThrow(StudioControllerRefused);
  });

  // Gap: 02 section 5.2 says a finishing step before cut lock is `pending: upstream_not_passed`. The engine reads the assembly
  // gate's view reason as "Gate has not run": evaluation.ts sets a unit's `waiting` only for cut_lock. Smallest engine change:
  // when cut_lock is not passed, evaluateStudio sets waiting.assembly to "upstream_not_passed: cut_lock is <status>".
  test("assembly's view reason reads upstream_not_passed: cut_lock is pending, not 'Gate has not run' (02 section 5.2)", async () => {
    const { db, release } = await seedWorld();
    await lockIntent(db, release);
    await passAllShots(db, runtimeOf(release, spend), release);
    await passAudio(db, release);
    const assembly = await cutGate(db, release, "assembly");
    expect(assembly.status).toBe("pending");
    expect(assembly.reason).toBe("upstream_not_passed: cut_lock is pending");
  });
});

describe("the cut depends on all five units", () => {
  for (const unit of CUT_UPSTREAM) {
    test(`with ${unit.id} not passed, cut_lock is pending on upstream_not_passed naming ${unit.id} alone, and the enqueue and the cut review are refused naming it`, async () => {
      const { db, release } = await seedWorld();
      await lockIntent(db, release);
      await passAllExcept(db, runtimeOf(release, spend), release, unit);
      await writeCut(db, await takeRefs(db, GENERATED));

      const gate = await cutGate(db, release, "cut_lock");
      expect(gate.status).toBe("pending");
      expect(gate.reason.startsWith("upstream_not_passed: ")).toBe(true);
      expect(gate.reason).toContain(`${unit.id} is `);
      for (const other of CUT_UPSTREAM) if (other.id !== unit.id) expect(gate.reason).not.toContain(`${other.id} is `);

      const enqueue = await refusalOf(enqueueStudioGateAction(db, ADDRESS, { unit: CUT_UNIT, gate: "cut_lock", authority: "instrument" }, { ...OPTIONS, release }));
      expect(enqueue.reasons.some((reason) => reason.includes(`${unit.id} is `))).toBe(true);

      const review = await refusalOf(openStudioCutReview(db, ADDRESS, opening(release), { clock }));
      expect(review.reasons.some((reason) => reason.includes(`${unit.id} is `))).toBe(true);
    });

    test(`with ${unit.id} not passed, the produce lock is refused and names ${unit.id}`, async () => {
      const { db, release } = await seedWorld();
      await lockIntent(db, release);
      await passAllExcept(db, runtimeOf(release, spend), release, unit);
      await writeCut(db, await takeRefs(db, GENERATED));

      const lock = await refusalOf(lockStudioProduce(db, ADDRESS, { ...OPTIONS, release }));
      expect(lock.reasons.some((reason) => reason.startsWith(`${unit.id} is `))).toBe(true);
    });
  }
});

describe("the masters: derivable only after the cut lock, written as transform revisions", () => {
  test("the locked edit still guards a master when none of the five new graph inputs is present", async () => {
    const { db, release } = await seedWorld();
    await lockIntent(db, release);
    await passAllShots(db, runtimeOf(release, spend), release);
    await passAudio(db, release);
    const takes = await takeRefs(db, GENERATED);
    await writeCut(db, takes);
    const inputs = ["finished-cut", "program-mix", "master-spec", "captions", "script"] as const;
    expect(STUDIO_DEPENDENCY_GRAPH().artifactTypes.master.inputs.map((input) => input.selector))
      .toEqual(["edit-decision@locked", ...inputs]);
    const withoutNewInputs = (state: StudioBindingState): StudioBindingState => ({
      ...state,
      artifacts: new Map([...state.artifacts].filter(([, artifact]) => !inputs.some((type) => artifact.type === type))),
    });
    const before = withoutNewInputs(await stateOf(db, release));
    for (const type of inputs) expect([...before.artifacts.values()].some((artifact) => artifact.type === type)).toBe(false);
    expect(() => assertStudioArtifactDerivable(before, MASTER_ID)).toThrow(StudioControllerRefused);

    await passCutLock(db, release, takes);
    const locked = withoutNewInputs(await stateOf(db, release));
    const inputDigest = assertStudioArtifactDerivable(locked, MASTER_ID);
    const master: StudioArtifactSnapshot = { artifactId: MASTER_ID, type: "master", revision: 1, digest: studioDigest("master bytes"), content: null, inputDigest };
    const withMaster = (state: StudioBindingState): StudioBindingState => ({ ...state, artifacts: new Map([...state.artifacts, [MASTER_ID, master]]) });
    expect(studioArtifactCurrency(withMaster(locked), MASTER_ID).current).toBe(true);

    const recut = f3Timeline(takes) as { items: Record<string, Json>[] };
    recut.items[0]!["digest"] = studioDigest({ recut: "SH01" });
    await writeDocument(db, "timeline", "timeline", recut as unknown as Json, "The F3 timeline, recut");
    const changed = withMaster(withoutNewInputs(await stateOf(db, release)));
    expect(() => assertStudioArtifactDerivable(changed, MASTER_ID)).toThrow(StudioControllerRefused);
    expect(studioArtifactCurrency(changed, MASTER_ID).current).toBe(false);
  });

  test("before the cut lock a master is not derivable; after it, with the five finishing documents written, master/16x9 is derivable and written as a transform revision", async () => {
    const { db, release } = await seedWorld();
    await lockIntent(db, release);
    await passAllShots(db, runtimeOf(release, spend), release);
    await passAudio(db, release);
    const takes = await takeRefs(db, GENERATED);
    await writeCut(db, takes);
    expect(await cutGateStatus(db, release, "cut_lock")).not.toBe("passed");
    const stateBeforeCut = await stateOf(db, release);
    expect(() => assertStudioArtifactDerivable(stateBeforeCut, MASTER_ID)).toThrow(StudioControllerRefused);

    await passCutLock(db, release, takes);
    await writeFinishing(db);
    await passAssembly(db, release);

    const renderedState = await stateOf(db, release);
    for (const [artifactId, sources] of [
      ["cut-proxy", ["edit-decision"]],
      ["program-mix", ["edit-decision", "mix"]],
      ["finished-cut", ["edit-decision", "picture-treatment", "titles", "program-mix"]],
    ] as const) {
      const render = await readStudioArtifact(db, { ...ADDRESS, artifactId });
      expect(render?.revision.origin).toBe("transform");
      expect(render?.revision.inputs).toEqual(sources.map((source) => {
        const item = renderedState.artifacts.get(source)!;
        return { artifactId: source, revision: item.revision, digest: item.digest };
      }));
      expect(studioArtifactCurrency(renderedState, artifactId).current).toBe(true);
    }

    const inputDigest = assertStudioArtifactDerivable(await stateOf(db, release), MASTER_ID);
    await writeMaster(db, ADDRESS, inputDigest);
    const master = await readStudioArtifact(db, { ...ADDRESS, artifactId: MASTER_ID });
    expect(master!.revision.origin).toBe("transform");
    expect(master!.revision.inputDigest).toBe(inputDigest);
  });

  test("a timeline change after the cut lock voids the cut lock, the master and assembly", async () => {
    const { db, release } = await seedWorld();
    await lockIntent(db, release);
    await passAllShots(db, runtimeOf(release, spend), release);
    await passAudio(db, release);
    const takes = await takeRefs(db, GENERATED);
    await writeCut(db, takes);
    await passCutLock(db, release, takes);
    await writeFinishing(db);
    await passAssembly(db, release);
    await writeMaster(db, ADDRESS, assertStudioArtifactDerivable(await stateOf(db, release), MASTER_ID));
    expect(await cutGateStatus(db, release, "cut_lock")).toBe("passed");

    const recut = f3Timeline(takes, FLOW_TAKE_FRAMES) as { items: Record<string, Json>[] };
    recut.items[0]!["digest"] = studioDigest({ recut: "SH01" });
    await writeDocument(db, "timeline", "timeline", recut as unknown as Json, "The F3 timeline, recut");

    expect(await cutGateStatus(db, release, "cut_lock")).toBe("stale");
    const view = await readStudioWorkflow(db, ADDRESS, { release });
    expect(view.currency.find((entry) => entry.artifactId === MASTER_ID)?.current).toBe(false);
    const assembly = await refusalOf(enqueueStudioGateAction(db, ADDRESS, { unit: CUT_UNIT, gate: "assembly", authority: "instrument" }, { ...OPTIONS, release }));
    expect(assembly.reasons.some((reason) => reason.startsWith("assembly waits for cut_lock to pass"))).toBe(true);
  });
});
