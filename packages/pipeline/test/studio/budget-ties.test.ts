import { describe, expect, test } from "bun:test";
import { hostedActionPath, type Action } from "../../src/hosted/production-state.ts";
import { newStudioCallBudget, readStudioFiniteCallBudgetId, studioCallBudgetId, studioCallBudgetPath } from "../../src/hosted/studio/call-budget.ts";
import { studioReviewDecisionPath } from "../../src/hosted/studio/contract.ts";
import { readStudioProductionView } from "../../src/hosted/studio/controller.ts";
import { outstandingStudioActions } from "../../src/hosted/studio/controller-core.ts";
import { studioAudioConfirmedBudget, studioNewestFiniteBudget } from "../../src/hosted/studio/production-audio-read.ts";
import { STUDIO_AUDIO_NO_PRICE, stepStudioAudio } from "../../src/hosted/studio/production-audio-work.ts";
import { STUDIO_LIPSYNC_NO_PRICE, stepStudioLipSync } from "../../src/hosted/studio/production-lipsync.ts";
import { readStudioProductionRead } from "../../src/hosted/studio/production-read.ts";
import { recordStudioRights } from "../../src/hosted/studio/rights-ledger.ts";
import { studioStageCallPath } from "../../src/hosted/studio/stage-calls.ts";
import { ACCOUNT, ADDRESS, clock } from "./fixtures/produce-flow.ts";
import { DEPS, acceptedWorld, sendBackStage, takesMade } from "./fixtures/l-prod-world.ts";
import { fundedCallBudget } from "./funding.ts";
import { acceptAnyStage, audioWorld, bytesOf, writeMedia } from "./fixtures/l-prod-audio-world.ts";

const instant = clock() + 1_000;
const at = (offset: number) => new Date(instant + offset).toISOString();

async function lipSyncFixture(options: { stage?: "takes" | "shot-review"; sourceOffset?: number; callOffset?: number; duplicate?: boolean; unpricedSource?: boolean } = {}) {
  const world = await acceptedWorld();
  await takesMade(world, DEPS);
  await writeMedia(world, "voice-take/l1/2", "voice-take", bytesOf("the line's voice"), true);
  const state = (await readStudioProductionView(world.db, ADDRESS, world.release)).state;
  const take = state.artifacts.get("take/SH02/1")!;
  const voice = state.artifacts.get("voice-take/l1/2")!;
  const view = await readStudioProductionView(world.db, ADDRESS, world.release);
  const approval = view.review.versions.flatMap((version) => version.decisions).find((decision) =>
    decision.stage === "still" && decision.decision === "approve" && decision.subject.kind === "shot" && decision.subject.shotId === "SH02");
  if (approval === undefined) throw new Error("fixture has no Sources approval for SH02");
  const sourceBudget = fundedCallBudget(ADDRESS, studioCallBudgetId("decision", approval.challengeId), 50_000_000);
  const callId = options.stage === undefined ? null : await sendBackStage(world.db, options.stage, ["SH02"], world.release);
  const callPath = options.stage === undefined || callId === null ? null : studioStageCallPath(ADDRESS, options.stage, callId);
  const call = callPath === null ? null : await world.db.get<Record<string, unknown>>(callPath);
  if (callPath !== null && call === null) throw new Error("fixture has no Takes send back");
  await world.db.transaction(async (tx) => {
    tx.set(studioReviewDecisionPath(ACCOUNT, ADDRESS.productionId, approval.id), { ...approval, createdAt: at(options.sourceOffset ?? 0) });
    tx.set(sourceBudget.path, options.unpricedSource ? { ...sourceBudget.value, ceilingMicros: null } : sourceBudget.value);
    if (callPath !== null && call !== null) tx.set(callPath, { ...call, createdAt: at(options.callOffset ?? 0) });
  });
  await recordStudioRights(world.db, ACCOUNT, { kind: "production", productionId: ADDRESS.productionId }, {
    schemaVersion: 1, useId: "narrator-grant", kind: "voice", subject: "narrator", scope: "production", evidenceDigest: `sha256:${"e".repeat(64)}`,
    terms: { commercialUse: "allowed" }, recordedBy: { kind: "person", accountId: ACCOUNT }, recordedAt: new Date(clock() - 1_000).toISOString(), status: "active", withdrawnAt: null, withdrawnBy: null, cites: null,
  });
  const media = { store: { async stat(_address: unknown, digest: string) { return { digest, bytes: 4096, mediaType: digest === take.digest ? "video/mp4" : "audio/wav", durationSeconds: 5 }; } } };
  const rt = { ...world.rt, lipSyncSpeechVerified: true as const, media: media as never };
  const actualRead = await readStudioProductionRead(rt, ADDRESS, { release: world.release, agentGrants: [] });
  const read = options.duplicate ? { ...actualRead, view: { ...actualRead.view, review: { ...actualRead.view.review, versions: actualRead.view.review.versions.map((version) => {
    const decision = version.decisions.find((item) => item.id === approval.id);
    return decision === undefined ? version : { ...version, decisions: [...version.decisions, decision] };
  }) } } } : actualRead;
  const needs = new Map([["SH02", { kind: "due" as const, take, voice, lineId: "l1", speakerId: "narrator" }]]);
  const held: [string, string, string][] = [];
  const step = () => stepStudioLipSync({ rt, address: ADDRESS, read, epoch: null, hold: (unit, reason, detail) => held.push([unit, reason, detail]) }, needs);
  return { world, step, held, sourceBudgetId: sourceBudget.value.budgetId, callBudgetId: callId === null ? null : studioCallBudgetId("stage_call", callId) };
}

async function audioFixture() {
  const world = await audioWorld({ sound: true });
  await acceptAnyStage(world, "directions");
  const view = await readStudioProductionView(world.db, ADDRESS, world.release);
  const screening = view.review.versions.flatMap((version) => version.decisions).find((decision) =>
    decision.stage === "screening" && decision.decision === "approve" && decision.subject.kind === "production");
  if (screening === undefined) throw new Error("fixture has no screening approval");
  const callId = "call_directions_accept";
  const callPath = studioStageCallPath(ADDRESS, "directions", callId);
  const call = await world.db.get<Record<string, unknown>>(callPath);
  if (call === null) throw new Error("fixture has no Directions acceptance");
  const screeningBudgetId = studioCallBudgetId("decision", screening.challengeId);
  const callBudgetId = studioCallBudgetId("stage_call", callId);
  const setTimes = async (screeningOffset: number, callOffset: number) => world.db.transaction(async (tx) => {
    tx.set(studioReviewDecisionPath(ACCOUNT, ADDRESS.productionId, screening.id), { ...screening, createdAt: at(screeningOffset) });
    tx.set(callPath, { ...call, createdAt: at(callOffset) });
  });
  const held: [string, string, string][] = [];
  const step = async () => {
    const read = await readStudioProductionRead(world.rt, ADDRESS, { release: world.release, agentGrants: [] });
    return stepStudioAudio({ rt: world.rt, address: ADDRESS, read, epoch: null, accepted: async (stage) => stage === "score", hold: (unit, reason, detail) => held.push([unit, reason, detail]) });
  };
  return { world, screeningBudgetId, callBudgetId, setTimes, step, held };
}

describe("equal-instant budget authority", () => {
  for (const stage of ["takes", "shot-review"] as const) {
    test(`${stage}: a Sources approval and older finite send back at the same instant hold lip sync`, async () => {
      const fixture = await lipSyncFixture({ stage });
      expect(fixture.callBudgetId).not.toBe(fixture.sourceBudgetId);
      expect(await readStudioFiniteCallBudgetId(fixture.world.db, ADDRESS, fixture.sourceBudgetId)).toBe(fixture.sourceBudgetId);
      expect(await readStudioFiniteCallBudgetId(fixture.world.db, ADDRESS, fixture.callBudgetId!)).toBe(fixture.callBudgetId);
      expect(await outstandingStudioActions(fixture.world.db, ADDRESS)).toEqual([]);
      expect(await fixture.step()).toBeNull();
      expect(fixture.held).toEqual([["shot/SH02", "spend_refused", STUDIO_LIPSYNC_NO_PRICE]]);
      expect(await outstandingStudioActions(fixture.world.db, ADDRESS)).toEqual([]);
    });
  }

  test("a duplicated Sources approval at one instant still runs lip sync under its one budget", async () => {
    const fixture = await lipSyncFixture({ duplicate: true });
    const actionId = await fixture.step();
    expect(actionId).not.toBeNull();
    expect(fixture.held).toEqual([]);
    expect((await fixture.world.db.get<Action>(hostedActionPath(ACCOUNT, actionId!)))?.spendBudgetId).toBe(fixture.sourceBudgetId);
  });

  test("a Directions acceptance and screening decision at one instant hold the music make", async () => {
    const fixture = await audioFixture();
    await fixture.setTimes(0, 0);
    expect(await readStudioFiniteCallBudgetId(fixture.world.db, ADDRESS, fixture.screeningBudgetId)).toBe(fixture.screeningBudgetId);
    expect(await readStudioFiniteCallBudgetId(fixture.world.db, ADDRESS, fixture.callBudgetId)).toBe(fixture.callBudgetId);
    expect(await outstandingStudioActions(fixture.world.db, ADDRESS)).toEqual([]);
    const result = await fixture.step();
    expect(result.enqueued).toEqual([]);
    expect(fixture.held).toContainEqual(["cue/1", "spend_refused", STUDIO_AUDIO_NO_PRICE]);
    expect(await outstandingStudioActions(fixture.world.db, ADDRESS)).toEqual([]);
  });

  test("a strictly newer finite covering act pays for lip sync, whichever kind it is", async () => {
    for (const [sourceOffset, callOffset, expected] of [[1, 0, "source"], [0, 1, "call"]] as const) {
      const fixture = await lipSyncFixture({ stage: "takes", sourceOffset, callOffset });
      const actionId = await fixture.step();
      expect(actionId).not.toBeNull();
      expect(fixture.held).toEqual([]);
      const expectedBudgetId = expected === "source" ? fixture.sourceBudgetId : fixture.callBudgetId;
      if (expectedBudgetId === null) throw new Error("fixture has no expected budget");
      expect((await fixture.world.db.get<Action>(hostedActionPath(ACCOUNT, actionId!)))?.spendBudgetId).toBe(expectedBudgetId);
    }
  });

  test("a newer unbounded Sources act never borrows an older finite Takes budget", async () => {
    const fixture = await lipSyncFixture({ stage: "takes", sourceOffset: 1, unpricedSource: true });
    expect(await readStudioFiniteCallBudgetId(fixture.world.db, ADDRESS, fixture.callBudgetId!)).toBe(fixture.callBudgetId);
    expect(await fixture.step()).toBeNull();
    expect(fixture.held).toEqual([["shot/SH02", "spend_refused", STUDIO_LIPSYNC_NO_PRICE]]);
    expect(await outstandingStudioActions(fixture.world.db, ADDRESS)).toEqual([]);
  });

  test("a strictly newer screening or input acceptance pays for music, never the older budget", async () => {
    for (const [screeningOffset, callOffset, expected] of [[1, 0, "screening"], [0, 1, "call"]] as const) {
      const fixture = await audioFixture();
      await fixture.setTimes(screeningOffset, callOffset);
      const result = await fixture.step();
      expect(result.enqueued).toHaveLength(1);
      expect(fixture.held).toEqual([]);
      expect((await fixture.world.db.get<Action>(hostedActionPath(ACCOUNT, result.enqueued[0]!)))?.spendBudgetId).toBe(expected === "screening" ? fixture.screeningBudgetId : fixture.callBudgetId);
    }
  });

  test("a newer unbounded screening never borrows an older finite input acceptance", async () => {
    const fixture = await audioFixture();
    await fixture.setTimes(1, 0);
    const budget = newStudioCallBudget(ADDRESS, fixture.screeningBudgetId, 0);
    await fixture.world.db.transaction(async (tx) => { tx.set(budget.path, { ...budget.value, ceilingMicros: null }); });
    const review = (await readStudioProductionView(fixture.world.db, ADDRESS, fixture.world.release)).review;
    expect(await studioAudioConfirmedBudget(fixture.world.db, ADDRESS, "score", null, review)).toBeNull();
    expect((await fixture.step()).enqueued).toEqual([]);
    expect(fixture.held).toContainEqual(["cue/1", "spend_refused", STUDIO_AUDIO_NO_PRICE]);
  });

  test("only different budgets at the newest instant are ambiguous, independent of listing order", async () => {
    const fixture = await audioFixture();
    const first = fixture.screeningBudgetId;
    const second = fixture.callBudgetId;
    const resolve = (acts: readonly { budgetId: string; at: string }[]) => studioNewestFiniteBudget(fixture.world.db, ADDRESS, acts);
    expect(await resolve([{ budgetId: first, at: at(0) }, { budgetId: second, at: at(0) }])).toBeNull();
    expect(await resolve([{ budgetId: second, at: at(0) }, { budgetId: first, at: at(0) }])).toBeNull();
    expect(await resolve([{ budgetId: first, at: at(0) }, { budgetId: first, at: at(0) }])).toBe(first);
    expect(await resolve([{ budgetId: first, at: at(0) }, { budgetId: second, at: at(0) }, { budgetId: first, at: at(1) }])).toBe(first);
    await fixture.world.db.transaction(async (tx) => { tx.delete(studioCallBudgetPath(ADDRESS, first)); });
    expect(await resolve([{ budgetId: second, at: at(0) }, { budgetId: first, at: at(1) }])).toBeNull();
  });
});
