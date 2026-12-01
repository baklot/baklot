import { describe, expect, test } from "bun:test";
import type { ProductionPlanShotV3 } from "../../../core/src/production-plan-v3.ts";
import type { StudioArtifactSnapshot, StudioBindingState } from "../../src/hosted/studio/contract.ts";
import { readStudioProductionView } from "../../src/hosted/studio/controller.ts";
import { graphStateOf } from "../../src/hosted/studio/evaluation.ts";
import { studioCandidate } from "../../src/hosted/studio/evaluation.ts";
import { studioArtifactInputDigest } from "../../src/hosted/studio/graph.ts";
import { studioLipSyncSpeakingShots } from "../../src/hosted/studio/production-audio-read.ts";
import { STUDIO_LIPSYNC_NO_PRICE, STUDIO_LIPSYNC_UNMEASURED, STUDIO_LIPSYNC_WAITS_FOR_CHECKS, readStudioLipSyncNeeds, stepStudioLipSync } from "../../src/hosted/studio/production-lipsync.ts";
import { studioLipSyncInputDigest } from "../../src/hosted/studio/production-lipsync-binding.ts";
import { readStudioProductionRead, type StudioProductionRead } from "../../src/hosted/studio/production-read.ts";
import { studioTakeRoundReady } from "../../src/hosted/studio/production-work.ts";
import { hostedActionPath, type Action } from "../../src/hosted/production-state.ts";
import { studioCallBudgetId, studioCallBudgetPath } from "../../src/hosted/studio/call-budget.ts";
import { studioLipSyncCallItems } from "../../src/hosted/studio/production-audio-stage.ts";
import { studioDecisionPriceActs } from "../../src/hosted/studio/production-audio-read.ts";
import { STUDIO_STAGE_NOTE_HEAD_FORMAT } from "../../src/hosted/studio/kind.ts";
import { studioStageNotePath, studioStageNotesHeadPath } from "../../src/hosted/studio/stage-calls.ts";
import { studioDigest } from "../../src/hosted/studio/contract.ts";
import { ledgerRights } from "../../src/hosted/studio/production-rights.ts";
import { recordStudioRights } from "../../src/hosted/studio/rights-ledger.ts";
import { ACCOUNT, ADDRESS, clock } from "./fixtures/produce-flow.ts";
import { DEPS, acceptedWorld, sendBackStage, takesMade, type World } from "./fixtures/l-prod-world.ts";
import { audioWorld, bytesOf, mediaPayloadOf, writeMedia } from "./fixtures/l-prod-audio-world.ts";
import { fundedCallBudget } from "./funding.ts";

const ref = (snapshot: StudioArtifactSnapshot) => ({ artifactId: snapshot.artifactId, revision: snapshot.revision, digest: snapshot.digest });

async function stateOf(world: World): Promise<StudioBindingState> {
  return (await readStudioProductionView(world.db, ADDRESS, world.release)).state;
}

/** F3 with its takes made, and a take of SH02 that a lip sync made: recorded as the make records it, over the graph and both files. */
async function lipSynced() {
  const world = await acceptedWorld();
  await takesMade(world, DEPS);
  const before = await stateOf(world);
  const source = before.artifacts.get("take/SH02/1")!;
  const voice = before.artifacts.get("voice-take/l1/1")!;
  const graph = studioArtifactInputDigest(graphStateOf(before), "take/SH02/2");
  if (!graph.ok) throw new Error(graph.reasons.join("; "));
  const joined = [ref(source), ref(voice)];
  await writeMedia(world, "take/SH02/2", "take", bytesOf("the take, with the line's voice"), false, studioLipSyncInputDigest(graph.digest, joined), joined);
  return { world, source, voice, graph: graph.digest, joined };
}

describe("P5: a lip sync's take is current while the files it joined are", () => {
  test("a take recorded under the graph and both files reads current, and the shot's candidate is that take", async () => {
    const { world } = await lipSynced();
    const state = await stateOf(world);
    expect(state.artifacts.get("take/SH02/2")?.joined).toHaveLength(2);
    expect(studioCandidate(state, "take", "SH02")).toMatchObject({ ok: true, artifactId: "take/SH02/2", current: true });
  });

  test("a newer voice take of the line, or a replaced source take, makes it out of date", async () => {
    const newer = await lipSynced();
    await writeMedia(newer.world, "voice-take/l1/2", "voice-take", bytesOf("a newer voice"));
    expect(studioCandidate(await stateOf(newer.world), "take", "SH02")).toMatchObject({ current: false, reasons: expect.arrayContaining(["a newer voice take of this line exists"]) });
    const replaced = await lipSynced();
    await writeMedia(replaced.world, "voice-take/l1/1", "voice-take", bytesOf("the same line, recorded again"));
    expect(studioCandidate(await stateOf(replaced.world), "take", "SH02")).toMatchObject({ current: false });
  });
});

/** The line is spoken by SH02 on a generated take: the shot list conditions the performance on the voice take's own file. */
function spoken(shot: ProductionPlanShotV3, voiceDigest: string): ProductionPlanShotV3 {
  return {
    ...shot, narrationCueId: "l1",
    performance: {
      source: { kind: "generated" as const }, characters: { kind: "present" as const, ids: ["narrator"] },
      audio: { mode: "audio_conditioned_performance" as const, sceneIntent: "The narrator speaks.", dialogue: [], subject: { kind: "fictional" as const, characterId: "narrator" }, inputAudioDigest: voiceDigest, qualificationDigest: `sha256:${"3".repeat(64)}` },
    },
  } as unknown as ProductionPlanShotV3;
}

/** A read of F3's audio with SH02 as a speaking shot whose current take is the given one. */
/** An open note on a stage pinned to a shot's picture, which no call has recorded. */
async function world_note(world: World, stageId: "takes" | "shot-review", shotId: string): Promise<void> {
  const head = await world.db.get<{ readonly notes: readonly { readonly id: string; readonly answer: boolean; readonly withdrawal: boolean }[] }>(studioStageNotesHeadPath(ADDRESS, stageId));
  const id = `note_${stageId}_pending_${shotId}`;
  await world.db.transaction(async (tx) => {
    tx.set(studioStageNotePath(ADDRESS, stageId, id), { schemaVersion: 1, id, productionId: ADDRESS.productionId, stageId, madeOn: { version: 1, bindingDigest: studioDigest({ pending: shotId }) }, anchor: { kind: "object", objectId: shotId, digest: studioDigest({ picture: shotId }) }, author: { kind: "person", accountId: ACCOUNT }, body: "Again.", createdAt: new Date(clock()).toISOString() });
    tx.set(studioStageNotesHeadPath(ADDRESS, stageId), { format: STUDIO_STAGE_NOTE_HEAD_FORMAT, productionId: ADDRESS.productionId, stageId, notes: [...(head?.notes ?? []), { id, answer: false, withdrawal: false }] });
  });
}

async function readOf(options: { readonly joined: boolean; readonly named: "voice" | "other"; readonly checked: boolean }) {
  const world = await audioWorld();
  // The line's voice take, current: the seeded one is out of date after the cast changed.
  await writeMedia(world, "voice-take/l1/2", "voice-take", bytesOf("the line's voice"), true);
  const state = await stateOf(world);
  if (!state.plan.ok) throw new Error("no plan");
  const voice = state.artifacts.get("voice-take/l1/2")!;
  const take = { artifactId: "take/SH02/1", type: "take", revision: 1, digest: `sha256:${"7".repeat(64)}`, content: null, inputDigest: null, ...(options.joined ? { joined: [ref(voice)] } : {}) } as unknown as StudioArtifactSnapshot;
  const shot = state.plan.plan.shots.find((item) => item.id === "SH02")!;
  const read = {
    view: {
      state: { ...state, artifacts: new Map(state.artifacts).set("take/SH02/1", take) },
      evaluation: { graph: { stations: [{ units: [{ id: "audio", gates: [{ id: "technical", status: options.checked ? "passed" : "pending" }] }] }] } },
    },
    shots: [{ shot: spoken(shot, options.named === "voice" ? voice.digest : `sha256:${"9".repeat(64)}`), take: { ok: true, current: true, artifactId: "take/SH02/1" }, gates: { technical: "passed" } }],
  } as unknown as StudioProductionRead;
  return { world, read, voice };
}

describe("P5: a take with a voice is not offered for approval until its speech has been measured", () => {
  test("a take that has the voice joined is held until a measurement exists, not treated as finished", async () => {
    const { world, read } = await readOf({ joined: true, named: "voice", checked: true });
    const needs = await readStudioLipSyncNeeds(world.rt, ADDRESS, read);
    expect(needs.get("SH02")).toEqual({ kind: "held", reason: "not_started", detail: STUDIO_LIPSYNC_UNMEASURED });
    expect(studioTakeRoundReady(["SH02"], needs)).toEqual([]);
  });

  test("a voice file the shot list does not name is not offered either, and nor is one whose audio checks have not passed", async () => {
    const other = await readOf({ joined: false, named: "other", checked: true });
    const mismatch = await readStudioLipSyncNeeds(other.world.rt, ADDRESS, other.read);
    expect(mismatch.get("SH02")).toMatchObject({ kind: "held", reason: "decision_required" });
    expect(studioTakeRoundReady(["SH02"], mismatch)).toEqual([]);
    const unchecked = await readOf({ joined: false, named: "voice", checked: false });
    const waiting = await readStudioLipSyncNeeds(unchecked.world.rt, ADDRESS, unchecked.read);
    expect(waiting.get("SH02")).toEqual({ kind: "held", reason: "not_started", detail: STUDIO_LIPSYNC_WAITS_FOR_CHECKS });
    expect(studioTakeRoundReady(["SH02"], waiting)).toEqual([]);
  });

  test("the shots whose person speaks a recorded line are those a lip sync is owed for, whether the take there now was synced or not", async () => {
    const unjoined = await readOf({ joined: false, named: "voice", checked: true });
    expect(studioLipSyncSpeakingShots(unjoined.read)).toEqual(["SH02"]);
    const joined = await readOf({ joined: true, named: "voice", checked: true });
    expect(studioLipSyncSpeakingShots(joined.read)).toEqual(["SH02"]);
  });


  test("a shot that speaks no recorded line is offered as before", async () => {
    const { world, read } = await readOf({ joined: false, named: "voice", checked: true });
    const plain = { ...read, shots: [{ ...read.shots[0]!, shot: { ...read.shots[0]!.shot, performance: { source: { kind: "generated" }, characters: { kind: "absent" }, audio: { mode: "none" } } } }] } as unknown as StudioProductionRead;
    const needs = await readStudioLipSyncNeeds(world.rt, ADDRESS, plain);
    expect(studioTakeRoundReady(["SH02"], needs)).toEqual(["SH02"]);
  });
});

describe("P5: a lip sync is held unless a call's confirmed price and the speaker's grant stand behind it", () => {
  /** F3 with its takes made and the line's voice recorded: the take and voice a due lip sync joins, with a media store that holds both. */
  async function due() {
    const world = await acceptedWorld();
    await takesMade(world, DEPS);
    await writeMedia(world, "voice-take/l1/2", "voice-take", bytesOf("the line's voice"), true);
    const state = await stateOf(world);
    const take = state.artifacts.get("take/SH02/1")!;
    const voice = state.artifacts.get("voice-take/l1/2")!;
    const media = { store: { async stat(_address: unknown, digest: string) { return { digest, bytes: 4096, mediaType: digest === take.digest ? "video/mp4" : "audio/wav", durationSeconds: 5 }; } } };
    // These prove the paths behind the hold on lip sync, so the runtime here can check speech; no production runtime can yet.
    const rt = { ...world.rt, lipSyncSpeechVerified: true as const, media: media as never };
    const read = await readStudioProductionRead(rt, ADDRESS, { release: world.release, agentGrants: [] });
    const needs = new Map([["SH02", { kind: "due" as const, take, voice, lineId: "l1", speakerId: "narrator" }]]);
    const held: [string, string, string][] = [];
    const step = () => stepStudioLipSync({ rt, address: ADDRESS, read, epoch: null, hold: (unit, reason, detail) => held.push([unit, reason, detail]) }, needs);
    return { world, step, held };
  }
  const grant = (world: World) => recordStudioRights(world.db, ACCOUNT, { kind: "production", productionId: ADDRESS.productionId }, {
    schemaVersion: 1, useId: "narrator-grant", kind: "voice", subject: "narrator", scope: "production", evidenceDigest: `sha256:${"e".repeat(64)}`, terms: { commercialUse: "allowed" },
    recordedBy: { kind: "person", accountId: ACCOUNT }, recordedAt: new Date(clock() - 1000).toISOString(), status: "active", withdrawnAt: null, withdrawnBy: null, cites: null,
  });

  test("with no confirmed call the make is held with its sentence and nothing is queued", async () => {
    const { world, step, held } = await due();
    const view = await readStudioProductionView(world.db, ADDRESS, world.release);
    const approvals = studioDecisionPriceActs(view.review, "still", "SH02");
    expect(approvals.length).toBeGreaterThan(0);
    await world.db.transaction(async (tx) => {
      for (const approval of approvals) tx.delete(studioCallBudgetPath(ADDRESS, approval.budgetId));
    });
    await grant(world);
    expect(await step()).toBeNull();
    expect(held).toEqual([["shot/SH02", "spend_refused", STUDIO_LIPSYNC_NO_PRICE]]);
  });

  test("with no grant for the speaker's voice it is held even where a price is confirmed", async () => {
    const { world, step, held } = await due();
    await sendBackStage(world.db, "takes", ["SH02"], world.release);
    const budget = fundedCallBudget(ADDRESS, studioCallBudgetId("stage_call", "call_takes_back"), 50_000_000);
    await world.db.transaction(async (tx) => { tx.set(budget.path, budget.value); });
    expect(await step()).toBeNull();
    expect(held).toEqual([["shot/SH02", "rights_missing", expect.stringContaining("No grant for this voice")]]);
  });

  const confirmTakesSendBack = async (world: World, ceiling: number | null) => {
    await sendBackStage(world.db, "takes", ["SH02"], world.release);
    const budget = fundedCallBudget(ADDRESS, studioCallBudgetId("stage_call", "call_takes_back"), ceiling ?? 0);
    await world.db.transaction(async (tx) => { tx.set(budget.path, ceiling === null ? { ...budget.value, ceilingMicros: null } : budget.value); });
  };

  test("a Send back that named the shot and confirmed a finite price pays for it: queued under that call's budget, for the speaker, the line and the shot, and the use is recorded", async () => {
    const { world, step, held } = await due();
    await grant(world);
    await confirmTakesSendBack(world, 50_000_000);
    const actionId = await step();
    expect(held).toEqual([]);
    const action = await world.db.get<Action>(hostedActionPath(ACCOUNT, actionId!));
    expect(action?.spendBudgetId).toBe("stage_call:call_takes_back");
    const payload = await mediaPayloadOf(world, actionId!);
    expect(payload).toMatchObject({ operationClass: "lip-sync", voiceRights: { speakerId: "narrator", commercial: false, lineId: "l1", shotId: "SH02" } });
    // Spend-authority spec C1: the price is required by class, not an opt-in payload flag.
    expect(payload).not.toHaveProperty("requiresConfirmedPrice");
    expect((await ledgerRights(world.db, ADDRESS)).filter((record) => record.cites === "narrator-grant")).toEqual([expect.objectContaining({ kind: "voice", subject: "narrator", scope: "shot", scopeId: "SH02" })]);
  });

  test("a call whose price could not be bounded authorizes nothing: held, not queued", async () => {
    const { world, step, held } = await due();
    await grant(world);
    await confirmTakesSendBack(world, null);
    expect(await step()).toBeNull();
    expect(held).toEqual([["shot/SH02", "spend_refused", STUDIO_LIPSYNC_NO_PRICE]]);
  });

  test("the Sources decision that approved the shot's still pays for the first lip sync, and a later call that did not name the shot is not it", async () => {
    const { world, step, held } = await due();
    await grant(world);
    const view = await readStudioProductionView(world.db, ADDRESS, world.release);
    const approvals = studioDecisionPriceActs(view.review, "still", "SH02");
    expect(approvals.length).toBeGreaterThan(0);
    const wanted = approvals.at(-1)!.budgetId;
    const decisionBudget = fundedCallBudget(ADDRESS, wanted, 40_000_000);
    await world.db.transaction(async (tx) => { tx.set(decisionBudget.path, decisionBudget.value); });
    // A later Send back on Takes, with a finite price, that names another shot only.
    await sendBackStage(world.db, "takes", ["SH01"], world.release);
    const other = fundedCallBudget(ADDRESS, studioCallBudgetId("stage_call", "call_takes_back"), 50_000_000);
    await world.db.transaction(async (tx) => { tx.set(other.path, other.value); });
    const actionId = await step();
    expect(held).toEqual([]);
    expect((await world.db.get<Action>(hostedActionPath(ACCOUNT, actionId!)))?.spendBudgetId).toBe(wanted);
  });

  test("the lip syncs a Send back previews are those of the notes about to be sent, not of a Send back already recorded", async () => {
    const unjoined = await readOf({ joined: false, named: "voice", checked: true });
    const ctx = { rt: unjoined.world.rt, address: ADDRESS, reads: { release: unjoined.world.release, agentGrants: [] } };
    expect(await studioLipSyncCallItems(ctx, "takes", "send_back", unjoined.read)).toEqual([]);
    // An earlier Send back, recorded, names SH01 only.
    await sendBackStage(unjoined.world.db, "takes", ["SH01"], unjoined.world.release);
    expect(await studioLipSyncCallItems(ctx, "takes", "send_back", unjoined.read)).toEqual([]);
    // A note about to be sent, pinned to SH02, which no call has recorded yet.
    await world_note(unjoined.world, "takes", "SH02");
    // Spend authority C-A: each priced item names the shot it starts.
    expect(await studioLipSyncCallItems(ctx, "takes", "send_back", unjoined.read)).toEqual([{ stageId: "takes", operationClass: "lip-sync", subject: "SH02", quantity: 1, attempts: 1 }]);
    // An Accept of Takes starts no lip sync; the Sources decision's own is priced through the front door (production-lipsync-routes.test.ts).
    expect(await studioLipSyncCallItems(ctx, "takes", "accept", unjoined.read)).toEqual([]);
  });

  test("a noted shot whose take was already synced is priced too: its replacement take has no voice joined", async () => {
    const synced = await readOf({ joined: true, named: "voice", checked: true });
    const ctx = { rt: synced.world.rt, address: ADDRESS, reads: { release: synced.world.release, agentGrants: [] } };
    await world_note(synced.world, "takes", "SH02");
    // Spend authority C-A: the priced item names the shot it starts.
    expect(await studioLipSyncCallItems(ctx, "takes", "send_back", synced.read)).toEqual([{ stageId: "takes", operationClass: "lip-sync", subject: "SH02", quantity: 1, attempts: 1 }]);
    expect(await studioLipSyncCallItems(ctx, "shot-review", "send_back", synced.read)).toEqual([]);
  });

});
