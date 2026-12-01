import { describe, expect, test } from "bun:test";
import { BudgetRepository, productionBudgetPath, type Budget } from "../../src/hosted/budget-state.ts";
import { hostedActionPath, type Action } from "../../src/hosted/production-state.ts";
import { hostedCredentialDocumentId } from "../../src/hosted/credential-identity.ts";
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
import { readStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { STUDIO_STAGE_NOTE_HEAD_FORMAT } from "../../src/hosted/studio/kind.ts";
import { studioStageNotePath, studioStageNotesHeadPath } from "../../src/hosted/studio/stage-calls.ts";
import { readStudioStageCallView, readStudioStageView, studioExactMoney } from "../../src/hosted/studio/stage-view.ts";
import { F3_SHOT_IDS } from "./fixtures/produce-production.ts";
import { ACCOUNT, ADDRESS, CREDENTIAL, OPTIONS, clock, generate, latestVersion, opening, runGate, verifier, type PersonPrincipal } from "./fixtures/produce-flow.ts";
import { DEPS, acceptStage, driveStudioProduction, failTechnical, makeAll, ownedWorld, payloadOf, runAction, sendBackStage, served, setOperationCaps, sourcesCards, type World } from "./fixtures/l-prod-world.ts";
import { fundBudget, fundedCallBudget } from "./funding.ts";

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
test("region send back confirms only the still and take classes the driver sends", async () => {
  const world = await stillRoundWorld();
  const read = await readOf(world);
  const notes = await Promise.all(["SH01", "SH02"].map(async (shotId) => {
    const artifact = await readStudioArtifact(world.db, { ...ADDRESS, artifactId: `shot-still/${shotId}/1` });
    if (artifact === null) throw new Error(`missing ${shotId} still`);
    return {
      schemaVersion: 1, id: `note_region_${shotId}`, productionId: ADDRESS.productionId, stageId: "sources",
      madeOn: { version: 1, bindingDigest: read.view.head!.planDigest },
      anchor: { kind: "region", frame: 0, x: 0.1, y: 0.1, width: 0.4, height: 0.4, artifact: { artifactId: artifact.pointer.artifactId, revision: artifact.pointer.revision, digest: artifact.pointer.digest } },
      author: world.owner, body: `Change part of ${shotId}.`, createdAt: new Date(clock()).toISOString(),
    };
  }));
  await world.db.transaction(async (tx) => {
    for (const note of notes) tx.set(studioStageNotePath(ADDRESS, "sources", note.id), note);
    tx.set(studioStageNotesHeadPath(ADDRESS, "sources"), { format: STUDIO_STAGE_NOTE_HEAD_FORMAT, productionId: ADDRESS.productionId, stageId: "sources", notes: notes.map(({ id }) => ({ id, answer: false, withdrawal: false })) });
  });
  const options = optionsOf(world);
  const view = await readStudioStageCallView(world.rt, ADDRESS, world.owner, "sources", options);
  const shown = view.startsCeilings?.sendBack;
  if (typeof shown !== "number") throw new Error("Sources did not show a finite send-back price");
  const prepared = await studioPrepareStageDecision(world.rt, ADDRESS, { person: world.owner, stageId: "sources", call: "send_back", viewDigest: view.viewDigest, ...(view.startsDigest === undefined ? {} : { startsDigest: view.startsDigest }) }, options);
  await studioRecordStageDecision(world.rt, ADDRESS, { person: world.owner, stageId: "sources", challengeId: prepared.challengeId, response: { challengeId: prepared.challengeId, credentialId: CREDENTIAL } }, { verifier });
  const budgetId = studioCallBudgetId("decision", prepared.challengeId);
  const budget = await readStudioCallBudget(world.db, ADDRESS, budgetId);
  expect(budget?.ceilingMicros).toBe(shown);
  const pictureItems = budget!.items!.filter((item) => item.operationClass === "shot-still" || item.operationClass === "shot-video" || item.operationClass === "still-edit");
  expect(pictureItems.map(({ subject, operationClass }) => [subject, operationClass]).sort()).toEqual([["SH02", "shot-still"], ["SH03", "shot-video"], ["SH04", "shot-video"]]);
  const sent = new Set<string>();
  const local = new Set<string>();
  for (let turn = 0; turn < 8 && (!sent.has("SH02:shot-still") || !local.has("SH01")); turn += 1) {
    const next = await nextAction(world);
    if (next.payload.operationClass === null) local.add(next.payload.shotId);
    else sent.add(`${next.payload.shotId}:${next.payload.operationClass}`);
    expect((await runAction(world.db, world.runtime, next.id)).outcome.outcome).toBe("result");
  }
  expect(local.has("SH01")).toBe(true);
  expect(sent.has("SH02:shot-still")).toBe(true);
  expect([...sent].sort()).toEqual(pictureItems.map(({ subject, operationClass }) => `${subject}:${operationClass}`).sort());
});
test("a held local still retries from its card without a cap, budget, or provider send", async () => {
  const world = await screenedWorld();
  await setOperationCaps(world.db, {}, 2);
  const first = await nextAction(world);
  expect(first.payload).toMatchObject({ shotId: "SH01", artifact: "shot-still", mode: "transform", operationClass: null });
  expect(first.action?.spendBudgetId).toBeUndefined();
  expect((await runAction(world.db, { ...world.runtime, renderer: undefined }, first.id)).outcome).toMatchObject({ outcome: "held", reason: "renderer_unavailable" });
  const before = await readOf(world);
  expect(before.shots.find(({ shot }) => shot.id === "SH01")!.attempts!.still.used).toBe(0);
  const retry = (await sourcesCards(world)).get("SH01")!.retry!;
  expect(retry.price.kind).toBe("free");
  const sends = stillRequests(world) + world.runtime.routed.takes.sent.length;
  await studioRetryHeldStep(served(world), ADDRESS, { person: world.owner, stageId: "sources", shotId: "SH01", retryId: retry.retryId });
  expect(await readStudioCallBudget(world.db, ADDRESS, studioCallBudgetId("retry", retry.retryId))).toBeNull();
  const [action] = await outstandingStudioActions(world.db, ADDRESS);
  expect(action).toBeDefined();
  expect(action!.spendBudgetId).toBeUndefined();
  expect(await payloadOf(world.db, action!.id)).toMatchObject({ shotId: "SH01", artifact: "shot-still", mode: "transform", operationClass: null, authority: { kind: "retry", retryId: retry.retryId } });
  expect((await runAction(world.db, world.runtime, action!.id)).outcome).toMatchObject({ outcome: "result", operationId: null });
  expect(stillRequests(world) + world.runtime.routed.takes.sent.length).toBe(sends);
});

test("a held local take retries from Sources without a cap, budget, or provider send", async () => {
  const world = await stillRoundWorld();
  await approveSources(world);
  await setOperationCaps(world.db, {}, 2);
  const first = await nextAction(world);
  expect(first.payload).toMatchObject({ shotId: "SH01", artifact: "take", mode: "transform", operationClass: null });
  expect(first.action?.spendBudgetId).toBeUndefined();
  expect((await runAction(world.db, { ...world.runtime, renderer: undefined }, first.id)).outcome).toMatchObject({ outcome: "held", reason: "renderer_unavailable" });
  const before = await readOf(world);
  expect(before.shots.find(({ shot }) => shot.id === "SH01")!.attempts!.take.used).toBe(0);
  const retry = (await sourcesCards(world)).get("SH01")!.retry!;
  expect(retry).toMatchObject({ stageId: "takes", price: { kind: "free" } });
  const takes = await readStudioStageView(world.rt, ADDRESS, world.owner, "takes", optionsOf(world));
  const blocks = takes.made.kind === "table" || takes.made.kind === "player" ? takes.made.blocks : [];
  expect(blocks).toContainEqual(expect.objectContaining({ type: "stills", cards: [expect.objectContaining({ shotId: "SH01", retry })] }));
  const sends = stillRequests(world) + world.runtime.routed.takes.sent.length;
  await studioRetryHeldStep(served(world), ADDRESS, { person: world.owner, stageId: "takes", shotId: "SH01", retryId: retry.retryId });
  expect(await readStudioCallBudget(world.db, ADDRESS, studioCallBudgetId("retry", retry.retryId))).toBeNull();
  const [action] = await outstandingStudioActions(world.db, ADDRESS);
  expect(action!.spendBudgetId).toBeUndefined();
  expect(await payloadOf(world.db, action!.id)).toMatchObject({ shotId: "SH01", artifact: "take", mode: "transform", operationClass: null, authority: { kind: "retry", retryId: retry.retryId } });
  expect((await runAction(world.db, world.runtime, action!.id)).outcome).toMatchObject({ outcome: "result", operationId: null });
  expect(stillRequests(world) + world.runtime.routed.takes.sent.length).toBe(sends);
});

async function confirmAndRunHeldTake(world: OwnerWorld) {
  const read = await readOf(world);
  expect(read.shots.find(({ shot }) => shot.id === "SH02")!.attempts!.take.used).toBe(0);
  const retry = (await sourcesCards(world)).get("SH02")!.retry!;
  if (retry.price.kind !== "priced") throw new Error(`no retry price: ${retry.price.line}`);
  const takeView = await readStudioStageView(world.rt, ADDRESS, world.owner, "takes", optionsOf(world));
  const blocks = takeView.made.kind === "table" || takeView.made.kind === "player" ? takeView.made.blocks : [];
  expect(blocks).toContainEqual(expect.objectContaining({ type: "stills", cards: expect.arrayContaining([expect.objectContaining({ shotId: "SH02", retry })]) }));
  const sentBefore = world.runtime.routed.takes.sent.length;
  const rt = { ...served(world), clock: () => clock() + 10 };
  await studioRetryHeldStep(rt, ADDRESS, { person: world.owner, stageId: "takes", shotId: "SH02", retryId: retry.retryId, priceDigest: retry.price.digest });
  const budgetId = studioCallBudgetId("retry", retry.retryId);
  const budget = await readStudioCallBudget(world.db, ADDRESS, budgetId);
  expect(budget?.allowance).toEqual([{ operationClass: "shot-video", operations: 2, used: 0 }]);
  const [action] = await outstandingStudioActions(world.db, ADDRESS);
  expect(action?.spendBudgetId).toBe(budgetId);
  expect(await payloadOf(world.db, action!.id)).toMatchObject({ shotId: "SH02", operationClass: "shot-video", authority: { kind: "retry", retryId: retry.retryId } });
  expect((await runAction(world.db, world.runtime, action!.id)).outcome.outcome).toBe("result");
  expect(world.runtime.routed.takes.sent).toHaveLength(sentBefore + 1);
}

test("a class absent from a finite allowance holds without spending a try and the owner reprices it", async () => {
  const world = await stillRoundWorld();
  const { budgetId, shown } = await approveSources(world);
  const restricted = newStudioCallBudget(ADDRESS, budgetId, shown, [{ stageId: "sources", operationClass: "shot-still", subject: "SH02", quantity: 1, attempts: 1, state: "priced", maximumMicros: 1_000_000 }]);
  await world.db.transaction(async (tx) => tx.set(restricted.path, restricted.value));
  expect((await runAction(world.db, world.runtime, (await nextAction(world)).id)).outcome.outcome).toBe("result");
  const held = await nextAction(world);
  expect(held.payload.shotId).toBe("SH02");
  expect(held.action?.spendBudgetId).toBe(budgetId);
  const sentBefore = world.runtime.routed.takes.sent.length;
  expect((await runAction(world.db, world.runtime, held.id)).outcome).toMatchObject({ outcome: "held", reason: "spend_refused", detail: STUDIO_CONFIRMED_PRICE_REQUIRED });
  expect(world.runtime.routed.takes.sent).toHaveLength(sentBefore);
  expect((await readStudioCallBudget(world.db, ADDRESS, budgetId))?.committedMicros).toBe(0);
  await confirmAndRunHeldTake(world);
});

test.each(["allowance", "budget"] as const)("a reservation losing its %s after admission records a held take the owner can reprice", async (lost) => {
  const world = await stillRoundWorld();
  const { budgetId } = await approveSources(world);
  expect((await runAction(world.db, world.runtime, (await nextAction(world)).id)).outcome.outcome).toBe("result");
  const action = await nextAction(world);
  expect(action.payload.shotId).toBe("SH02");
  let changed = false;
  const runtime = { ...world.runtime, quotes: { quote: async (input: Parameters<typeof world.runtime.quotes.quote>[0]) => {
    const quote = await world.runtime.quotes.quote(input);
    if (!changed) {
      changed = true;
      const path = studioCallBudgetPath(ADDRESS, budgetId);
      const budget = (await readStudioCallBudget(world.db, ADDRESS, budgetId))!;
      await world.db.transaction(async (tx) => { if (lost === "budget") tx.delete(path); else tx.set(path, { ...budget, allowance: [] }); });
    }
    return quote;
  } } };
  const before = world.runtime.routed.takes.sent.length;
  expect((await runAction(world.db, runtime, action.id)).outcome).toMatchObject({ outcome: "held", reason: "spend_refused" });
  expect(changed).toBe(true);
  expect(world.runtime.routed.takes.sent).toHaveLength(before);
  await confirmAndRunHeldTake(world);
});

test("ambiguous simultaneous acts hold a take until the owner confirms a new retry", async () => {
  const world = await stillRoundWorld();
  await approveSources(world);
  const callId = await sendBackStage(world.db, "takes", ["SH02"], world.release, { unpriced: true });
  const path = studioActPaths.call(ADDRESS, "takes", callId);
  const call = (await world.db.get<Record<string, unknown>>(path))!;
  await world.db.transaction(async (tx) => tx.set(path, { ...call, createdAt: new Date(clock()).toISOString() }));
  expect(await studioShotStepBudget(world.rt, ADDRESS, await readOf(world), "SH02", "take")).toBeNull();
  expect((await runAction(world.db, world.runtime, (await nextAction(world)).id)).outcome.outcome).toBe("result");
  const held = await nextAction(world);
  expect(held.payload.shotId).toBe("SH02");
  expect(held.action?.spendBudgetId).toBeUndefined();
  const sentBefore = world.runtime.routed.takes.sent.length;
  expect((await runAction(world.db, world.runtime, held.id)).outcome).toMatchObject({ outcome: "held", reason: "spend_refused" });
  expect(world.runtime.routed.takes.sent).toHaveLength(sentBefore);
  await confirmAndRunHeldTake(world);
});

test("a missing provider key holds a take without a try; restoring it reveals a priced retry", async () => {
  const world = await stillRoundWorld();
  await approveSources(world);
  const paths = ["kie", "oxen", "atlasCloud"].map((provider) => `providerCredentials/${hostedCredentialDocumentId(ACCOUNT, provider)}`);
  const credentials = await Promise.all(paths.map((path) => world.db.get(path)));
  if (credentials.some((credential) => credential === null)) throw new Error("fixture credential missing");
  await world.db.transaction(async (tx) => { for (const path of paths) tx.delete(path); });
  expect((await runAction(world.db, world.runtime, (await nextAction(world)).id)).outcome.outcome).toBe("result");
  const held = await nextAction(world);
  expect(held.payload.shotId).toBe("SH02");
  const sentBefore = world.runtime.routed.takes.sent.length;
  expect((await runAction(world.db, world.runtime, held.id)).outcome.outcome).toBe("held");
  expect(world.runtime.routed.takes.sent).toHaveLength(sentBefore);
  const missingKey = (await sourcesCards(world)).get("SH02")!.retry!.price;
  expect(missingKey.kind).toBe("held");
  expect(missingKey.line).toMatch(/key/i);
  await world.db.transaction(async (tx) => { for (const [index, path] of paths.entries()) tx.set(path, credentials[index]); });
  await confirmAndRunHeldTake(world);
});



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
    expect((await readOf(world)).shots.find(({ shot }) => shot.id === "SH03")!.attempts!.take.used).toBe(0);
    const retry = (await sourcesCards(world)).get("SH03")!.retry!;
    if (retry.price.kind !== "priced") throw new Error("the held take has no retry price");
    const rt = { ...served(world, deps), clock: () => clock() + 10 };
    await studioRetryHeldStep(rt, ADDRESS, { person: world.owner, stageId: "takes", shotId: "SH03", retryId: retry.retryId, priceDigest: retry.price.digest });
    const [action] = await outstandingStudioActions(world.db, ADDRESS);
    expect(action?.spendBudgetId).toBe(studioCallBudgetId("retry", retry.retryId));
    expect(await payloadOf(world.db, action!.id)).toMatchObject({ shotId: "SH03", operationClass: "shot-video" });
    expect((await runAction(world.db, world.runtime, action!.id)).outcome.outcome).toBe("result");
    expect(world.runtime.routed.takes.sent).toHaveLength(count + 1);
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
    const newer = fundedCallBudget(ADDRESS, newerId, 1_000_000);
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

  test("settling another reservation invalidates the displayed retry ceiling", async () => {
    const world = await unpricedTake();
    const budgetPath = productionBudgetPath(ACCOUNT, ADDRESS.productionId);
    const budget = (await world.db.get<Budget>(budgetPath))!;
    await world.db.transaction(async (tx) => { tx.set(budgetPath, { ...budget, spentMicros: budget.limitMicros - 2_000, reservedMicros: 0 }); });
    const accounting = new BudgetRepository(world.db, ACCOUNT);
    await world.db.transaction((tx) => accounting.reserveInTransaction(tx, ADDRESS.productionId, "separate-retry-reservation", 1_000));
    const shown = (await sourcesCards(world)).get("SH02")!.retry!;
    if (shown.price.kind !== "priced") throw new Error("retry price missing");
    const before = await studioRetryHeldPrice(world.rt, ADDRESS, await readOf(world), "SH02", "take", shown.retryId);
    if (before.kind !== "priced") throw new Error("retry is not priced");
    expect(before.ceilingMicros).toBe(2_000);
    await accounting.account("separate-retry-reservation", { basis: "provider_billed", micros: 1_000, evidenceDigest: "separate-bill" });
    const after = await studioRetryHeldPrice(world.rt, ADDRESS, await readOf(world), "SH02", "take", shown.retryId);
    expect(after).toMatchObject({ kind: "priced", ceilingMicros: 1_000 });
    await expect(studioRetryHeldStep(served(world), ADDRESS, { person: world.owner, stageId: "takes", shotId: "SH02", retryId: shown.retryId, priceDigest: shown.price.digest })).rejects.toMatchObject({ code: "price_changed" });
    expect(await world.db.get(studioActPaths.retry(ADDRESS, shown.retryId))).toBeNull();
    expect(await readStudioCallBudget(world.db, ADDRESS, studioCallBudgetId("retry", shown.retryId))).toBeNull();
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
  const rt: StudioRuntime = { ...world.rt, catalog, clock: () => clock() + 3 };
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
  const next = await nextAction({ ...world, rt });
  expect(next.payload).toMatchObject({ shotId: "SH03", artifact: "shot-still", operationClass: "shot-still" });
  expect(next.action?.spendBudgetId).toBe(studioCallBudgetId("decision", prepared.challengeId));
  const count = stillRequests(world);
  expect((await runAction(world.db, world.runtime, next.id)).outcome.outcome).toBe("result");
  expect(stillRequests(world)).toBeGreaterThan(count);
  expect((await readStudioCallBudget(world.db, ADDRESS, studioCallBudgetId("decision", prepared.challengeId)))!.committedMicros).toBeGreaterThan(0);
});
