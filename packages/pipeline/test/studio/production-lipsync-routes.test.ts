import { describe, expect, test } from "bun:test";
import { hostedActionPath, type Action, type StateDatabase, type StateTransaction } from "../../src/hosted/production-state.ts";
import { readStudioCallBudget } from "../../src/hosted/studio/call-budget.ts";
import { readStudioProductionView } from "../../src/hosted/studio/controller.ts";
import { STUDIO_LIPSYNC_UNAVAILABLE, readStudioMediaStep, studioDecisionPriceActs } from "../../src/hosted/studio/production-audio-read.ts";
import { readStudioLipSyncNeeds, stepStudioLipSync } from "../../src/hosted/studio/production-lipsync.ts";
import { readStudioProductionRead } from "../../src/hosted/studio/production-read.ts";
import { recordStudioRights } from "../../src/hosted/studio/rights-ledger.ts";
import { studioCallStartPlans, studioCallStartsDetailed } from "../../src/hosted/studio/starts.ts";
import { readStudioStageView, type StudioBlock } from "../../src/hosted/studio/stage-view.ts";
import { queueMakeAgain } from "../../src/hosted/studio/agent-work.ts";
import { advanceStudioProduction } from "../../src/hosted/studio/production-work.ts";
import { studioCallBudgetPath } from "../../src/hosted/studio/call-budget.ts";
import { deliverStudioJournalAct } from "../../src/hosted/studio/act-journal.ts";
import { readStudioActJournal, studioActJournalPath } from "../../src/hosted/studio/act-journal-store.ts";
import { nudgeStudioWork, type StudioWorkRuntime } from "../../src/hosted/studio/work-index.ts";
import { studioRouteFor } from "../../../core/src/provider-endpoints.ts";
import { operationInputDigest } from "../../src/hosted/operation-state.ts";
import { loadProviderCatalog } from "../../src/hosted/provider-catalog.ts";
import { advanceStudioMediaJob, type StudioMediaRuntime } from "../../src/hosted/studio/media-jobs.ts";
import type { StudioMediaRequest } from "../../src/hosted/studio/contract.ts";
import type { Json } from "../../src/hosted/production-state.ts";
import { mediaRuntime } from "./fixtures/l-prod-audio-spend.ts";
import { ACCOUNT, ADDRESS, clock } from "./fixtures/produce-flow.ts";
import { DEPS, makeAll } from "./fixtures/l-prod-world.ts";
import { mediaPayloadOf } from "./fixtures/l-prod-audio-world.ts";
import { CAP, HERO, SPOKEN_LINE, VOICE_BYTES, noteSources, recordHeroVoice, sourcesDecision, speakingWorld, speechVerified } from "./fixtures/l-prod-lipsync-world.ts";

const lipSyncs = (operations: readonly { readonly operationClass: string }[]) => operations.filter((item) => item.operationClass === "lip-sync");

describe("P5: with speech verification, a Sources decision prices the lip syncs of the shots it approves, through the front door", () => {
  test("an Accept prices a lip sync for the speaking shot, and the budget the decision records is the amount the page printed", async () => {
    const world = speechVerified(await speakingWorld());
    const plans = await studioCallStartPlans(world.rt, ADDRESS, "sources");
    expect(lipSyncs(plans.accept.operations)).toHaveLength(1);
    const { view, challengeId } = await sourcesDecision(world, "accept");
    expect(view.startsCeilings?.accept as number).toBeGreaterThanOrEqual(CAP);
    const recorded = await readStudioCallBudget(world.db, ADDRESS, `decision:${challengeId}`);
    expect(recorded?.ceilingMicros).toBe((view.startsCeilings?.accept ?? null) as number | null);
    const acts = studioDecisionPriceActs((await readStudioProductionView(world.db, ADDRESS, world.release)).review, "still", "SH02");
    expect(acts.map((act) => act.budgetId)).toEqual([`decision:${challengeId}`]);
  }, 120_000);

  test("a mixed Send back approves the unnoted shots in its round: the same vector is priced, and the approved speaking shot's lip sync draws on that decision's budget", async () => {
    const world = speechVerified(await speakingWorld());
    await noteSources(world, "SH01");
    const plans = await studioCallStartPlans(world.rt, ADDRESS, "sources");
    // SH02 is approved by the vector this Send back records (SH01 is rejected), so its lip sync is in the price; an Accept with an open note starts nothing.
    expect(lipSyncs(plans.sendBack.operations)).toHaveLength(1);
    expect(plans.accept.operations).toEqual([]);
    const { view, challengeId } = await sourcesDecision(world, "send_back");
    const budget = await readStudioCallBudget(world.db, ADDRESS, `decision:${challengeId}`);
    expect(budget?.ceilingMicros).toBe((view.startsCeilings?.sendBack ?? null) as number | null);
    const review = (await readStudioProductionView(world.db, ADDRESS, world.release)).review;
    expect(studioDecisionPriceActs(review, "still", "SH02").map((act) => act.budgetId)).toEqual([`decision:${challengeId}`]);
    // The rejected shot is no approval, so no price of this decision pays for its lip sync.
    expect(studioDecisionPriceActs(review, "still", "SH01")).toEqual([]);
    // The take of the approved shot is made, the voice is recorded, and the lip sync the driver then queues is charged to this decision.
    await makeAll(world, DEPS);
    await recordHeroVoice(world);
    await recordStudioRights(world.db, ACCOUNT, { kind: "production", productionId: ADDRESS.productionId }, {
      schemaVersion: 1, useId: "hero-voice-grant", kind: "voice", subject: HERO, scope: "production", evidenceDigest: `sha256:${"e".repeat(64)}`, terms: { commercialUse: "allowed" },
      recordedBy: { kind: "person", accountId: ACCOUNT }, recordedAt: new Date(clock() - 1000).toISOString(), status: "active", withdrawnAt: null, withdrawnBy: null, cites: null,
    });
    const read = await readStudioProductionRead(world.rt, ADDRESS, { release: world.release, agentGrants: [] });
    const take = read.view.state.artifacts.get("take/SH02/1");
    const voice = read.view.state.artifacts.get(`voice-take/${SPOKEN_LINE}/1`);
    expect(take).toBeDefined();
    expect(voice).toBeDefined();
    const media = { store: { async stat(_address: unknown, digest: string) { return { digest, bytes: 4096, mediaType: digest === take!.digest ? "video/mp4" : "audio/wav", durationSeconds: 5 }; } } };
    const held: [string, string, string][] = [];
    const queued = await stepStudioLipSync(
      { rt: { ...world.rt, media: media as never }, address: ADDRESS, read, epoch: null, hold: (unit, reason, detail) => held.push([unit, reason, detail]) },
      new Map([["SH02", { kind: "due" as const, take: take!, voice: voice!, lineId: SPOKEN_LINE, speakerId: HERO }]]),
    );
    expect(held).toEqual([]);
    expect((await world.db.get<Action>(hostedActionPath(ACCOUNT, queued!)))?.spendBudgetId).toBe(`decision:${challengeId}`);
    const payload = await mediaPayloadOf(world, queued!);
    expect(payload).toMatchObject({ operationClass: "lip-sync", voiceRights: { speakerId: HERO, lineId: SPOKEN_LINE, shotId: "SH02" } });
    // Spec C1: the class requires a price without a payload opt-in.
    expect(payload).not.toHaveProperty("requiresConfirmedPrice");
  }, 120_000);
});

async function rightsAndVoice(world: Awaited<ReturnType<typeof speakingWorld>>) {
  await recordHeroVoice(world);
  await recordStudioRights(world.db, ACCOUNT, { kind: "production", productionId: ADDRESS.productionId }, {
    schemaVersion: 1, useId: "hero-voice-grant", kind: "voice", subject: HERO, scope: "production", evidenceDigest: `sha256:${"e".repeat(64)}`, terms: { commercialUse: "allowed" },
    recordedBy: { kind: "person", accountId: ACCOUNT }, recordedAt: new Date(clock() - 1000).toISOString(), status: "active", withdrawnAt: null, withdrawnBy: null, cites: null,
  });
}

const readTexts = (blocks: readonly StudioBlock[]) => blocks.filter((block) => block.type === "read").map((block) => (block as { text: string }).text);

describe("P1: while nothing can check the speech of a synced take, lip sync is held before anything is spent, and the pages say so", () => {
  test("no Sources call prices a lip sync, and the recorded decision budget leaves it out", async () => {
    const world = await speakingWorld();
    const plans = await studioCallStartPlans(world.rt, ADDRESS, "sources");
    expect(lipSyncs(plans.accept.operations)).toEqual([]);
    const open = await studioCallStartPlans(speechVerified(world).rt, ADDRESS, "sources");
    expect(lipSyncs(open.accept.operations)).toHaveLength(1);
    // Spend-authority spec C3: Sources prices its takes even while lip sync is unavailable.
    const expected = (await studioCallStartsDetailed(world.rt, ADDRESS, "sources"))?.ceilings.accept;
    expect(typeof expected).toBe("number");
    expect(expected as number).toBeGreaterThan(0);
    const { view, challengeId } = await sourcesDecision(world, "accept");
    const recorded = await readStudioCallBudget(world.db, ADDRESS, `decision:${challengeId}`);
    expect(view.startsCeilings?.accept).toBe(expected as number);
    expect(recorded?.ceilingMicros).toBe(expected as number);
  }, 120_000);

  test("the driver enqueues no lip sync and reserves nothing, even for a due need, and holds the shot with the plain reason", async () => {
    const world = await speakingWorld();
    await sourcesDecision(world, "accept");
    await makeAll(world, DEPS);
    await rightsAndVoice(world);
    const read = await readStudioProductionRead(world.rt, ADDRESS, { release: world.release, agentGrants: [] });
    const take = read.view.state.artifacts.get("take/SH02/1");
    const voice = read.view.state.artifacts.get(`voice-take/${SPOKEN_LINE}/1`);
    const media = { store: { async stat(_address: unknown, digest: string) { return { digest, bytes: 4096, mediaType: digest === take!.digest ? "video/mp4" : "audio/wav", durationSeconds: 5 }; } } };
    const held: [string, string, string][] = [];
    const queued = await stepStudioLipSync(
      { rt: { ...world.rt, media: media as never }, address: ADDRESS, read, epoch: null, hold: (unit, reason, detail) => held.push([unit, reason, detail]) },
      new Map([["SH02", { kind: "due" as const, take: take!, voice: voice!, lineId: SPOKEN_LINE, speakerId: HERO }]]),
    );
    expect(queued).toBeNull();
    expect(held).toEqual([["shot/SH02", "not_started", STUDIO_LIPSYNC_UNAVAILABLE]]);
    // Nothing was enqueued for the synced attempt: its action does not exist, so nothing was reserved either.
    expect(await readStudioMediaStep(world.db, ADDRESS, { unit: { kind: "lip-sync", id: "SH02" }, operationClass: "lip-sync", attempt: 2 })).toEqual({ kind: "none" });
    // The needs the driver reads say the same for a take that passed its checks.
    expect([...(await readStudioLipSyncNeeds(world.rt, ADDRESS, read)).values()].filter((need) => need.kind === "due")).toEqual([]);
  }, 120_000);

  test("Takes and Shot review show the exact reason for each speaking shot, and only for it", async () => {
    const world = await speakingWorld();
    await sourcesDecision(world, "accept");
    await makeAll(world, DEPS);
    await recordHeroVoice(world);
    const takes = await readStudioStageView(world.rt, ADDRESS, world.owner, "takes", world.options);
    const line = `SH02: ${STUDIO_LIPSYNC_UNAVAILABLE}`;
    expect(STUDIO_LIPSYNC_UNAVAILABLE).toBe("Lip sync is not available yet: nothing here can check that the picture matches the speech, so this shot is held rather than paid for.");
    expect("blocks" in takes.made ? readTexts(takes.made.blocks) : []).toContain(line);
    const review = await readStudioStageView(world.rt, ADDRESS, world.owner, "shot-review", world.options);
    expect("blocks" in review.made ? readTexts(review.made.blocks) : []).toContain(line);
    const shots = ("blocks" in review.made ? review.made.blocks : []).flatMap((block) => (block.type === "shot-details" ? block.shots : []));
    expect(shots.find((shot) => shot.shotId === "SH02")?.checks).toContain(STUDIO_LIPSYNC_UNAVAILABLE);
    expect(shots.find((shot) => shot.shotId === "SH01")?.checks ?? []).not.toContain(STUDIO_LIPSYNC_UNAVAILABLE);
    // With speech verification there is nothing to say.
    const open = await readStudioStageView(speechVerified(world).rt, ADDRESS, world.owner, "takes", world.options);
    expect("blocks" in open.made ? readTexts(open.made.blocks) : []).not.toContain(line);
  }, 120_000);
});

test("a price-held lip sync is confirmed on Takes and queues only the named join", async () => {
  const world = speechVerified(await speakingWorld());
  const { challengeId } = await sourcesDecision(world, "accept");
  await makeAll(world, DEPS);
  await rightsAndVoice(world);
  const originalBudget = await readStudioCallBudget(world.db, ADDRESS, `decision:${challengeId}`);
  if (!originalBudget) throw new Error("the Sources budget is missing");
  await world.db.transaction(async (tx) => tx.set(studioCallBudgetPath(ADDRESS, `decision:${challengeId}`), { ...originalBudget, allowance: [] }));
  let read = await readStudioProductionRead(world.rt, ADDRESS, { release: world.release, agentGrants: [] });
  let needs = await readStudioLipSyncNeeds(world.rt, ADDRESS, read);
  for (let turn = 0; turn < 6 && needs.get("SH02")?.kind !== "due"; turn++) {
    await advanceStudioProduction(world.rt, ADDRESS, { kind: "work_finished" }, DEPS);
    read = await readStudioProductionRead(world.rt, ADDRESS, { release: world.release, agentGrants: [] });
    needs = await readStudioLipSyncNeeds(world.rt, ADDRESS, read);
  }
  if (needs.get("SH02")?.kind !== "due") throw new Error(`lip sync is not due: ${JSON.stringify([...needs])}`);
  const take = read.view.state.artifacts.get("take/SH02/1")!;
  const voice = read.view.state.artifacts.get(`voice-take/${SPOKEN_LINE}/1`)!;
  const media = { store: { async stat(_address: unknown, digest: string) { return { digest, bytes: 4096, mediaType: digest === take.digest ? "video/mp4" : "audio/wav", durationSeconds: 5 }; } } };
  const rt = { ...world.rt, media: media as never };
  expect(String((await world.runtime.artifacts.put(VOICE_BYTES, "audio/wav")).digest)).toBe(voice.digest);
  const sent: StudioMediaRequest[] = [];
  const runtime: StudioMediaRuntime = {
    ...mediaRuntime(world), catalog: loadProviderCatalog, artifacts: world.runtime.artifacts,
    transport: {
      async prepare(request) {
        if (!("kind" in request)) throw new Error("unexpected shot request");
        const route = studioRouteFor(request.provider, request.operationClass);
        if (!route) throw new Error("missing lip sync route");
        return { operationClass: request.operationClass, transport: { endpointId: route.endpointId, url: "https://vendor.test.invalid/lip", method: "POST", bodyDigest: operationInputDigest(request as unknown as Json) }, handle: request };
      },
      async send(prepared) { sent.push(prepared.handle as StudioMediaRequest); return { providerJobId: "fake-lip-sync", pending: true }; },
    },
    quotes: { async quote({ candidate }) { return { ...candidate, accountId: ACCOUNT, ref: `${candidate.provider}/${candidate.model}`, maximumMicroUsd: 100, source: "provider_facts", current: true }; } },
  };
  const held: [string, string, string][] = [];
  const heldId = await stepStudioLipSync({ rt, address: ADDRESS, read, epoch: null, hold: (unit, reason, detail) => held.push([unit, reason, detail]) }, needs);
  if (!heldId) throw new Error(`lip sync did not queue: ${JSON.stringify(held)}`);
  expect((await advanceStudioMediaJob(world.db, ADDRESS, heldId, runtime)).kind).toBe("held");
  expect(sent).toEqual([]);
  // The setup's decisions were exercised already; the sweep below owns only the new price act.
  await world.db.transaction(async (tx) => tx.delete(studioActJournalPath(ADDRESS)));
  const page = await readStudioStageView(rt, ADDRESS, world.owner, "takes", world.options);
  expect(page.status.stamp).toBe("held");
  if (page.call.kind !== "waiting" || !page.call.priceDigest) throw new Error(`no lip sync price: ${JSON.stringify(page.call)}`);
  expect(page.call.line).toContain("at most $");
  let crashed = false;
  const crashDb: StateDatabase = {
    get: world.db.get.bind(world.db), listActions: world.db.listActions.bind(world.db),
    async transaction<T>(body: (tx: StateTransaction) => Promise<T>): Promise<T> {
      const result = await world.db.transaction(body);
      if (!crashed && await readStudioActJournal(world.db, ADDRESS) !== null) { crashed = true; throw new Error("simulated crash after commit"); }
      return result;
    },
  };
  await expect(queueMakeAgain({ ...rt, db: crashDb }, ADDRESS, { person: world.owner, stageId: "takes", viewDigest: page.viewDigest, options: world.options, priceDigest: page.call.priceDigest }, null)).rejects.toThrow("simulated crash after commit");
  const acts = Object.values((await readStudioActJournal(world.db, ADDRESS))?.entries ?? {});
  expect(acts).toHaveLength(1);
  const act = acts[0]!.act;
  if (act.kind !== "retry" || act.stageId !== "takes") throw new Error("the committed lip sync wake is missing");
  expect(await readStudioCallBudget(world.db, ADDRESS, `retry:${act.retryId}`)).toMatchObject({
    ceilingMicros: CAP, allowance: [{ operationClass: "lip-sync", operations: 1, used: 0 }],
  });
  expect((await world.db.get<Action>(hostedActionPath(ACCOUNT, heldId)))?.status).toBe("succeeded");
  const ids: string[] = [];
  const sweep: StudioWorkRuntime = {
    db: world.db, clock, maxClockSkewMs: 0, workerId: "lip-sweep", leaseMs: 60_000, releaseKey: "test",
    async deliverJournalAct(address, token, epoch) { return deliverStudioJournalAct(rt, address, token, epoch); },
    async stepMedia(address, id) { ids.push(id); return (await advanceStudioMediaJob(world.db, address, id, runtime)).kind; },
    async stepGeneration() { return "nothing"; }, async afterWork() { return "delivered"; },
    async reconcileUnknown() { return "held"; }, async settle() { return 0; }, async productions() { return []; }, log() {},
  };
  await nudgeStudioWork(sweep, ADDRESS, { budgetMs: 60_000 });
  await nudgeStudioWork(sweep, ADDRESS, { budgetMs: 60_000 });
  if (!ids[0]) throw new Error(`lip sync did not run: ${JSON.stringify(await readStudioActJournal(world.db, ADDRESS))}`);
  const actionId = ids[0];
  expect(actionId).toBe(heldId);
  const action = await world.db.get<Action>(hostedActionPath(ACCOUNT, actionId));
  expect(action?.spendBudgetId).toMatch(/^retry:/);
  expect(await mediaPayloadOf(world, actionId)).toMatchObject({ operationClass: "lip-sync", unit: { id: "SH02" }, attempt: 2 });
  expect(sent.map((request) => request.operationClass)).toEqual(["lip-sync"]);
  expect((await readStudioCallBudget(world.db, ADDRESS, action!.spendBudgetId!))?.committedMicros).toBe(100);
}, 120_000);
