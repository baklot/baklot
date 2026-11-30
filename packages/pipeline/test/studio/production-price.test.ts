import { describe, expect, test } from "bun:test";
import { hostedActionPath, type Action } from "../../src/hosted/production-state.ts";
import { loadProviderCatalog } from "../../src/hosted/provider-catalog.ts";
import { newStudioCallBudget, readStudioCallBudget, studioCallBudgetId, studioCallBudgetPath, STUDIO_CONFIRMED_PRICE_REQUIRED } from "../../src/hosted/studio/call-budget.ts";
import { shotUnit, type StudioRuntime } from "../../src/hosted/studio/contract.ts";
import { openStudioStillRound, readStudioLiveReviewBindings } from "../../src/hosted/studio/controller.ts";
import { loadStudioRun, outstandingStudioActions, readStudioHead } from "../../src/hosted/studio/controller-core.ts";
import { studioEscalationChoices, studioEscalationConsentMaximum } from "../../src/hosted/studio/escalation.ts";
import { studioPrepareStageDecision, studioRecordStageDecision } from "../../src/hosted/studio/front-door.ts";
import { studioActPaths, studioAttemptHeld } from "../../src/hosted/studio/production-authority.ts";
import { studioRetryHeldPrice, studioShotStepBudget } from "../../src/hosted/studio/production-price.ts";
import { readStudioProductionRead } from "../../src/hosted/studio/production-read.ts";
import { studioRetryHeldStep } from "../../src/hosted/studio/production-retry.ts";
import { loadStudioReviewState, prepareStudioDecision, recordStudioDecision } from "../../src/hosted/studio/review.ts";
import { StudioStageCallRefused } from "../../src/hosted/studio/stage-calls.ts";
import { readStudioStageCallView, studioExactMoney } from "../../src/hosted/studio/stage-view.ts";
import { F3_SHOT_IDS } from "./fixtures/produce-production.ts";
import { ACCOUNT, ADDRESS, CREDENTIAL, OPTIONS, clock, generate, latestVersion, opening, runGate, verifier, type PersonPrincipal } from "./fixtures/produce-flow.ts";
import { DEPS, acceptStage, driveStudioProduction, failTechnical, makeAll, ownedWorld, payloadOf, runAction, sendBackStage, served, setOperationCaps, sourcesCards, type World } from "./fixtures/l-prod-world.ts";
import { fundBudget } from "./funding.ts";

type OwnerWorld = World & { readonly owner: PersonPrincipal };
const readsOf = (world: World) => ({ release: world.release, agentGrants: [] });
const optionsOf = (world: World) => ({ reads: readsOf(world), hasPasskey: true, timeZone: "UTC" });
const readOf = (world: World) => readStudioProductionRead(world.rt, ADDRESS, readsOf(world));
const stillRequests = (world: World) => world.runtime.routed.stills.fal.requests.length + world.runtime.routed.stills.atlas.requests.length;

/** Screening is later than the references acceptance, which lets its decision fund the first stills. */
async function screenedWorld(): Promise<OwnerWorld> {
  const world = await ownedWorld();
  const review = await loadStudioReviewState(world.db, ADDRESS);
  const screening = review.versions.flatMap((version) => version.decisions).find((decision) => decision.stage === "screening" && decision.decision === "approve");
  if (screening === undefined) throw new Error("fixture has no screening approval");
  await fundBudget(world.db, ADDRESS, screening.challengeId);
  await acceptStage(world.db, "references", undefined, ADDRESS, world.owner, { unpriced: true });
  await acceptStage(world.db, "shot-plan");
  const path = studioActPaths.call(ADDRESS, "references", "call_references");
  const reference = await world.db.get<Record<string, unknown>>(path);
  if (reference === null) throw new Error("fixture has no references acceptance");
  await world.db.transaction(async (tx) => { tx.set(path, { ...reference, createdAt: new Date(Date.parse(screening.createdAt) - 1).toISOString() }); });
  return world;
}

/** Stills are fixture setup here; the driver under test starts only with the Sources decision and its takes. */
async function stillRoundWorld(): Promise<OwnerWorld> {
  const world = await screenedWorld();
  const composite = await nextAction(world);
  expect(composite.payload.shotId).toBe("SH01");
  expect((await runAction(world.db, world.runtime, composite.id)).outcome.outcome).toBe("result");
  await runGate(world.db, world.release, shotUnit("SH01"), "still", "instrument");
  for (const shotId of F3_SHOT_IDS.slice(1)) {
    expect((await generate(world.db, world.runtime, shotId, "shot-still")).finished.outcome.outcome).toBe("result");
    await runGate(world.db, world.release, shotUnit(shotId), "still", "instrument");
  }
  await openStudioStillRound(world.db, ADDRESS, { ...opening(world.release, world.owner), shotIds: [...F3_SHOT_IDS] }, OPTIONS);
  return world;
}

/** An owner's actual Sources call: the budget comes from the price on the page, not a test-written record. */
async function approveSources(world: OwnerWorld) {
  const options = optionsOf(world);
  const view = await readStudioStageCallView(world.rt, ADDRESS, world.owner, "sources", options);
  const shown = view.startsCeilings?.accept;
  if (typeof shown !== "number") throw new Error(`Sources did not show a finite price: ${String(shown)}`);
  const prepared = await studioPrepareStageDecision(world.rt, ADDRESS, { person: world.owner, stageId: "sources", call: "accept", viewDigest: view.viewDigest, ...(view.startsDigest === undefined ? {} : { startsDigest: view.startsDigest }) }, options);
  await studioRecordStageDecision(world.rt, ADDRESS, { person: world.owner, stageId: "sources", challengeId: prepared.challengeId, response: { challengeId: prepared.challengeId, credentialId: CREDENTIAL } }, { verifier });
  const budgetId = studioCallBudgetId("decision", prepared.challengeId);
  expect(await readStudioCallBudget(world.db, ADDRESS, budgetId)).toMatchObject({ ceilingMicros: shown, committedMicros: 0 });
  return { budgetId, shown };
}

/** A real vector decision with a finite owner-price fixture, timestamped after screening. */
async function rejectStill(world: OwnerWorld, firstRound: boolean): Promise<string> {
  const decisionClock = () => clock() + (firstRound ? 1 : 2);
  const vector = (firstRound ? F3_SHOT_IDS : ["SH03"]).map((shotId) => shotId === "SH03"
    ? { shotId, decision: "reject" as const, reason: "The light is wrong." }
    : { shotId, decision: "approve" as const });
  const prepared = await prepareStudioDecision(world.db, ADDRESS, { actor: world.owner, version: await latestVersion(world.db), vector }, { clock: decisionClock });
  const live = await readStudioLiveReviewBindings(world.db, ADDRESS, world.release, prepared.challengeId);
  await recordStudioDecision(world.db, ADDRESS, { challengeId: prepared.challengeId, actor: world.owner, response: { challengeId: prepared.challengeId, credentialId: CREDENTIAL } }, { verifier, clock: decisionClock, live });
  const review = await loadStudioReviewState(world.db, ADDRESS);
  const decision = review.versions.flatMap((version) => version.decisions).filter((entry) => entry.stage === "still" && entry.subject.kind === "shot" && entry.subject.shotId === "SH03" && entry.decision === "reject").at(-1);
  if (decision === undefined) throw new Error("no SH03 rejection");
  return fundBudget(world.db, ADDRESS, decision.challengeId);
}

async function nextAction(world: World, deps = DEPS) {
  const next = await driveStudioProduction(world, deps);
  const id = next.enqueued[0];
  if (id === undefined) throw new Error(`no generation was queued: ${JSON.stringify(next)}`);
  return { id, payload: await payloadOf(world.db, id), action: await world.db.get<Action>(hostedActionPath(ACCOUNT, id)) };
}

describe("the person's price follows still and take work", () => {
  test("Sources price pays for a take and its repair, but insufficient remaining room holds the next quote", async () => {
    const world = await stillRoundWorld();
    const { budgetId, shown } = await approveSources(world);
    const deps = { runGates: failTechnical("SH02", 1) };
    const paid: number[] = [];
    for (let turn = 0; turn < 6 && paid.length < 2; turn += 1) {
      const next = await nextAction(world, deps);
      if (next.payload.shotId === "SH02") {
        const before = (await readStudioCallBudget(world.db, ADDRESS, budgetId))!.committedMicros;
        expect((await runAction(world.db, world.runtime, next.id)).outcome.outcome).toBe("result");
        expect(next.action?.spendBudgetId).toBe(budgetId);
        const after = (await readStudioCallBudget(world.db, ADDRESS, budgetId))!.committedMicros;
        expect(after - before).toBe(200_000);
        paid.push(after);
      } else {
        expect((await runAction(world.db, world.runtime, next.id)).outcome.outcome).toBe("result");
      }
    }
    expect(paid).toEqual([200_000, 400_000]);
    expect(world.runtime.routed.takes.sent.filter((request) => request.shotId === "SH02")).toHaveLength(2);
    // Stand in for other reservations against this same decision, leaving one micro less than the next quote.
    const budget = await readStudioCallBudget(world.db, ADDRESS, budgetId);
    if (budget === null || shown <= 600_000) throw new Error("the displayed price needs room for the fixture's reservations");
    await world.db.transaction(async (tx) => { tx.set(studioCallBudgetPath(ADDRESS, budgetId), { ...budget, committedMicros: shown - 199_999 }); });
    const next = await nextAction(world, deps);
    expect(next.payload.shotId).toBe("SH03");
    expect(next.action?.spendBudgetId).toBe(budgetId);
    const count = world.runtime.routed.takes.sent.length;
    expect((await runAction(world.db, world.runtime, next.id)).outcome).toMatchObject({ outcome: "held", reason: "spend_refused" });
    expect(world.runtime.routed.takes.sent).toHaveLength(count);
    expect((await readStudioCallBudget(world.db, ADDRESS, budgetId))?.committedMicros).toBe(shown - 199_999);
  });

  test("a screening decision funds the generated first still; a newer unpriced references acceptance does not borrow it", async () => {
    const funded = await screenedWorld();
    const screening = (await loadStudioReviewState(funded.db, ADDRESS)).versions.flatMap((version) => version.decisions).find((decision) => decision.stage === "screening" && decision.decision === "approve")!;
    const budgetId = studioCallBudgetId("decision", screening.challengeId);
    const composite = await nextAction(funded);
    expect(composite.payload.shotId).toBe("SH01");
    expect((await runAction(funded.db, funded.runtime, composite.id)).outcome.outcome).toBe("result");
    const still = await nextAction(funded);
    expect(still.payload.shotId).toBe("SH02");
    expect(still.action?.spendBudgetId).toBe(budgetId);
    const before = stillRequests(funded);
    expect((await runAction(funded.db, funded.runtime, still.id)).outcome.outcome).toBe("result");
    expect(stillRequests(funded)).toBeGreaterThan(before);
    expect((await readStudioCallBudget(funded.db, ADDRESS, budgetId))?.committedMicros).toBeGreaterThan(0);

    const unpriced = await screenedWorld();
    const referencePath = studioActPaths.call(ADDRESS, "references", "call_references");
    const reference = (await unpriced.db.get<Record<string, unknown>>(referencePath))!;
    await unpriced.db.transaction(async (tx) => { tx.set(referencePath, { ...reference, createdAt: new Date(clock() + 1_000).toISOString() }); });
    expect((await runAction(unpriced.db, unpriced.runtime, (await nextAction(unpriced)).id)).outcome.outcome).toBe("result");
    const blocked = await nextAction(unpriced);
    expect(blocked.action?.spendBudgetId).toBeUndefined();
    const count = stillRequests(unpriced);
    expect((await runAction(unpriced.db, unpriced.runtime, blocked.id)).outcome).toMatchObject({ outcome: "held", reason: "spend_refused", detail: STUDIO_CONFIRMED_PRICE_REQUIRED });
    expect(stillRequests(unpriced)).toBe(count);
  });

  test("a rejected still draws on that rejection's budget, not the earlier screening", async () => {
    const world = await stillRoundWorld();
    // A screening and an unpriced references call at the same instant have no provable newest budget.
    const referencePath = studioActPaths.call(ADDRESS, "references", "call_references");
    const reference = (await world.db.get<Record<string, unknown>>(referencePath))!;
    const screening = (await loadStudioReviewState(world.db, ADDRESS)).versions.flatMap((version) => version.decisions).find((decision) => decision.stage === "screening" && decision.decision === "approve")!;
    await world.db.transaction(async (tx) => { tx.set(referencePath, { ...reference, createdAt: screening.createdAt }); });
    expect(await studioShotStepBudget(world.rt, ADDRESS, await readOf(world), "SH03", "still")).toBeNull();
    const budgetId = await rejectStill(world, true);
    for (let turn = 0; turn < 8; turn += 1) {
      const next = await nextAction(world);
      if (next.payload.shotId === "SH03" && next.payload.artifact === "shot-still") {
        expect(next.action?.spendBudgetId).toBe(budgetId);
        const before = (await readStudioCallBudget(world.db, ADDRESS, budgetId))!.committedMicros;
        expect((await runAction(world.db, world.runtime, next.id)).outcome.outcome).toBe("result");
        expect((await readStudioCallBudget(world.db, ADDRESS, budgetId))!.committedMicros).toBeGreaterThan(before);
        return;
      }
      expect((await runAction(world.db, world.runtime, next.id)).outcome.outcome).toBe("result");
    }
    throw new Error("the rejected still was not queued");
  });

  test("older budget never used: ambiguous acts hold and the newer finite act wins", async () => {
    const world = await stillRoundWorld();
    const older = await approveSources(world);
    const read = await readOf(world);
    // Repeating the same decision does not make two different prices.
    const duplicated = { ...read, view: { ...read.view, review: { ...read.view.review, versions: read.view.review.versions.map((version) => ({
      ...version, decisions: [...version.decisions, ...version.decisions.filter((decision) => decision.stage === "still" && decision.subject.kind === "shot" && decision.subject.shotId === "SH02")],
    })) } } };
    expect(await studioShotStepBudget(world.rt, ADDRESS, duplicated, "SH02", "take")).toBe(older.budgetId);
    const callId = await sendBackStage(world.db, "takes", ["SH02"], world.release, { unpriced: true });
    const callPath = studioActPaths.call(ADDRESS, "takes", callId);
    const call = (await world.db.get<Record<string, unknown>>(callPath))!;
    await world.db.transaction(async (tx) => { tx.set(callPath, { ...call, createdAt: new Date(clock()).toISOString() }); });
    // Different budgets at the same instant are ambiguous, even if both are finite.
    const newerId = studioCallBudgetId("stage_call", callId);
    expect(await readStudioCallBudget(world.db, ADDRESS, older.budgetId)).not.toBeNull();
    expect(await studioShotStepBudget(world.rt, ADDRESS, await readOf(world), "SH02", "take")).toBeNull();
    const newer = newStudioCallBudget(ADDRESS, newerId, 1_000_000);
    await world.db.transaction(async (tx) => { tx.set(newer.path, { ...newer.value, ceilingMicros: null }); });
    expect(await studioShotStepBudget(world.rt, ADDRESS, await readOf(world), "SH02", "take")).toBeNull();
    await world.db.transaction(async (tx) => { tx.set(newer.path, newer.value); });
    expect(await studioShotStepBudget(world.rt, ADDRESS, await readOf(world), "SH02", "take")).toBeNull();
    await world.db.transaction(async (tx) => { tx.set(callPath, { ...call, createdAt: new Date(clock() + 1).toISOString() }); });
    expect(await studioShotStepBudget(world.rt, ADDRESS, await readOf(world), "SH02", "take")).toBe(newerId);
  });
});

describe("re-pricing a held take", () => {
  async function unpricedTake() {
    const world = await stillRoundWorld();
    const old = await approveSources(world);
    const callId = await sendBackStage(world.db, "takes", ["SH02"], world.release, { unpriced: true });
    const callPath = studioActPaths.call(ADDRESS, "takes", callId);
    const call = (await world.db.get<Record<string, unknown>>(callPath))!;
    await world.db.transaction(async (tx) => { tx.set(callPath, { ...call, createdAt: new Date(clock() + 1).toISOString() }); });
    const composite = await nextAction(world);
    expect(composite.payload.shotId).toBe("SH01");
    expect((await runAction(world.db, world.runtime, composite.id)).outcome.outcome).toBe("result");
    const held = await nextAction(world);
    expect(held.payload.shotId).toBe("SH02");
    expect(held.action?.spendBudgetId).toBeUndefined();
    const count = world.runtime.routed.takes.sent.length;
    expect((await runAction(world.db, world.runtime, held.id)).outcome).toMatchObject({ outcome: "held", reason: "spend_refused", detail: STUDIO_CONFIRMED_PRICE_REQUIRED });
    expect(world.runtime.routed.takes.sent).toHaveLength(count);
    const run = await loadStudioRun(world.db, ADDRESS, (await readStudioHead(world.db, ADDRESS))!);
    const attempt = (run.attempts ?? []).filter((item) => item.unitId === "shot/SH02" && item.kind === "take").at(-1);
    expect(attempt).toBeDefined();
    expect(studioAttemptHeld(attempt!)).toBe(true);
    expect(attempt).toMatchObject({ outcome: "held", operationId: null });
    expect(await readStudioCallBudget(world.db, ADDRESS, old.budgetId)).not.toBeNull();
    return { ...world, rt: { ...world.rt, clock: () => clock() + 2 } };
  }

  test("the card's price is bound to Try again, a stale price is refused, and only the current press starts a take", async () => {
    const world = await unpricedTake();
    await setOperationCaps(world.db, { "shot-still": 1_000_000, "shot-video": 500_000 }, 2);
    const first = (await sourcesCards(world)).get("SH02")!.retry!;
    expect(first.stageId).toBe("takes");
    expect(first.price.kind).toBe("priced");
    if (first.price.kind !== "priced") throw new Error("no finite retry price");
    const price = await studioRetryHeldPrice(world.rt, ADDRESS, await readOf(world), "SH02", "take", first.retryId);
    expect(price).toMatchObject({ kind: "priced", line: first.price.line, digest: first.price.digest });
    if (price.kind !== "priced") throw new Error("no finite retry price");
    expect(first.price.line).toContain(`at most ${studioExactMoney(price.ceilingMicros)}`);
    await setOperationCaps(world.db, { "shot-still": 1_000_000, "shot-video": 600_000 }, 3);
    const press = (priceDigest: string) => studioRetryHeldStep(served(world), ADDRESS, { person: world.owner, stageId: "takes", shotId: "SH02", retryId: first.retryId, priceDigest });
    const count = world.runtime.routed.takes.sent.length;
    const stale = await press(first.price.digest).then(() => null, (error: unknown) => error);
    expect(stale).toBeInstanceOf(StudioStageCallRefused);
    expect(stale).toMatchObject({ code: "price_changed" });
    expect(await world.db.get(studioActPaths.retry(ADDRESS, first.retryId))).toBeNull();
    expect(world.runtime.routed.takes.sent).toHaveLength(count);
    const current = (await sourcesCards(world)).get("SH02")!.retry!;
    if (current.price.kind !== "priced") throw new Error("updated price is not finite");
    expect(current.price.digest).not.toBe(first.price.digest);
    const currentPrice = await studioRetryHeldPrice(world.rt, ADDRESS, await readOf(world), "SH02", "take", current.retryId);
    if (currentPrice.kind !== "priced") throw new Error("updated price is not finite");
    await press(current.price.digest);
    const budgetId = studioCallBudgetId("retry", first.retryId);
    expect(await readStudioCallBudget(world.db, ADDRESS, budgetId)).toMatchObject({ ceilingMicros: currentPrice.ceilingMicros, committedMicros: 0 });
    // C-C: this retry pays only for the shown shot-video attempts.
    expect(await readStudioCallBudget(world.db, ADDRESS, budgetId)).toMatchObject({
      items: currentPrice.items, allowance: [{ operationClass: "shot-video", operations: currentPrice.items.reduce((sum, item) => sum + item.attempts, 0), used: 0 }],
    });
    const [action] = await outstandingStudioActions(world.db, ADDRESS);
    expect(action?.spendBudgetId).toBe(budgetId);
    expect(await payloadOf(world.db, action!.id)).toMatchObject({ shotId: "SH02", artifact: "take", authority: { kind: "retry", retryId: first.retryId } });
    expect((await runAction(world.db, world.runtime, action!.id)).outcome.outcome).toBe("result");
    expect(world.runtime.routed.takes.sent).toHaveLength(count + 1);
    expect((await readStudioCallBudget(world.db, ADDRESS, budgetId))?.committedMicros).toBe(200_000);
  });

  test("a non-finite retry price is not eligible and records no retry", async () => {
    const world = await unpricedTake();
    await setOperationCaps(world.db, { "shot-still": 1_000_000 }, 2);
    const retry = (await sourcesCards(world)).get("SH02")!.retry!;
    expect(retry.price.kind).toBe("held");
    const count = world.runtime.routed.takes.sent.length;
    await expect(studioRetryHeldStep(served(world), ADDRESS, { person: world.owner, stageId: "takes", shotId: "SH02", retryId: retry.retryId, priceDigest: "stale" })).rejects.toMatchObject({ code: "not_eligible" });
    expect(await world.db.get(studioActPaths.retry(ADDRESS, retry.retryId))).toBeNull();
    expect(await readStudioCallBudget(world.db, ADDRESS, studioCallBudgetId("retry", retry.retryId))).toBeNull();
    expect(world.runtime.routed.takes.sent).toHaveLength(count);
  });
});

test("an escalation budget is the chosen model's signed maximum, not another price", async () => {
  const world = await stillRoundWorld();
  await rejectStill(world, true);
  await makeAll(world, DEPS);
  await rejectStill(world, false);
  const identity = (id: string) => ({ value: { id, name: id }, source: { kind: "price_index" as const, observedAt: "2026-11-11" } });
  const catalog = loadProviderCatalog().entries.map((entry) => ({ ...entry, identity: "value" in entry.identity ? entry.identity : identity(`${entry.provider}:${entry.model}`) }));
  const rt: StudioRuntime = { ...world.rt, catalog };
  const options = optionsOf(world);
  const offered = await studioEscalationChoices(rt, ADDRESS, "SH03", options.reads);
  const model = offered.find((choice) => choice.id.startsWith("model:atlasCloud/") && choice.enabled);
  if (model === undefined || model.maximumMicros === null) throw new Error("no priced alternate model is offered");
  const view = await readStudioStageCallView(rt, ADDRESS, world.owner, "shot-review", options);
  expect(view.startsCeilings?.sendBack ?? null).not.toBe(model.maximumMicros);
  await expect(studioPrepareStageDecision(rt, ADDRESS, { person: world.owner, stageId: "shot-review", call: "choose", choice: "model:atlasCloud/not-offered", viewDigest: view.viewDigest }, options)).rejects.toMatchObject({ code: "choice_unavailable" });
  const prepared = await studioPrepareStageDecision(rt, ADDRESS, { person: world.owner, stageId: "shot-review", call: "choose", choice: model.id, viewDigest: view.viewDigest }, options);
  const signed = await studioEscalationConsentMaximum(world.db, ADDRESS, prepared.challengeId);
  expect(signed).toBe(model.maximumMicros);
  await studioRecordStageDecision(rt, ADDRESS, { person: world.owner, stageId: "shot-review", challengeId: prepared.challengeId, response: { challengeId: prepared.challengeId, credentialId: CREDENTIAL } }, { verifier });
  expect(await readStudioCallBudget(world.db, ADDRESS, studioCallBudgetId("decision", prepared.challengeId))).toMatchObject({ ceilingMicros: signed, committedMicros: 0 });
});
