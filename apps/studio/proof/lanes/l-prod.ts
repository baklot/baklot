/**
 * Lane l-prod: the production path, from the locked intent to the person's call on the takes, run in process on F3 with the
 * vendors as the repository's wire fakes. No request leaves loopback and nothing is paid. Two things are stood in and said so:
 * the picture checks (the measure lane has not merged, so each free check passes, or fails on a measured size where the lane
 * asks it to) and the takes reel's review copy (the render worker's output).
 */
import type { Page } from "playwright";
import type { Action } from "../../../../packages/pipeline/src/hosted/production-state.ts";
import { hostedActionPath } from "../../../../packages/pipeline/src/hosted/production-state.ts";
import { studioCallBudgetId, studioCallBudgetPath, type StudioCallBudget } from "../../../../packages/pipeline/src/hosted/studio/call-budget.ts";
import type { StudioGenerationRequest, StudioPreparedTransport, StudioSendResult } from "../../../../packages/pipeline/src/hosted/studio/contract.ts";
import { outstandingStudioActions } from "../../../../packages/pipeline/src/hosted/studio/controller-core.ts";
import { studioActPaths } from "../../../../packages/pipeline/src/hosted/studio/production-authority.ts";
import { readStudioStageCallView, studioExactMoney, type StudioStageView } from "../../../../packages/pipeline/src/hosted/studio/stage-view.ts";
import { studioPrepareStageDecision, studioRecordStageDecision } from "../../../../packages/pipeline/src/hosted/studio/front-door.ts";
import { ensureStudioIndexEntry, ensureStudioTitle } from "../../../../packages/pipeline/src/hosted/studio/commission.ts";
import { RecordingTakeTransport } from "../../../../packages/pipeline/test/studio/fixtures/produce-flow.ts";
import { driveStudioProduction, sendBackStage } from "../../../../packages/pipeline/test/studio/fixtures/l-prod-world.ts";
import { startStudioLocalStack, type StudioLocalStack } from "../../server/local-stack.ts";
import { writeIdentity } from "../../server/identity.ts";
import { assertPasskey } from "../browser.ts";
import { addVirtualPasskey } from "../review-helpers.ts";
import { stageJson } from "../stages.ts";
import { readStudioArtifact } from "../../../../packages/pipeline/src/hosted/studio/artifact-store.ts";
import { loadStudioBindingState, openStudioTakeRound, readStudioWorkflow } from "../../../../packages/pipeline/src/hosted/studio/controller.ts";
import { enqueueStudioGeneration } from "../../../../packages/pipeline/src/hosted/studio/generation.ts";
import { studioEscalationChoices } from "../../../../packages/pipeline/src/hosted/studio/escalation.ts";
import { escalationDecision } from "../../../../packages/pipeline/src/hosted/studio/production-handlers.ts";
import { readStudioProductionRead } from "../../../../packages/pipeline/src/hosted/studio/production-read.ts";
import { advanceStudioProduction } from "../../../../packages/pipeline/src/hosted/studio/production-work.ts";
import { loadStudioStageRegistry } from "../../../../packages/pipeline/src/hosted/studio/stage-registry.ts";
import type { StudioStageContext } from "../../../../packages/pipeline/src/hosted/studio/stages/generic.ts";
import { STUDIO_STAGE_MODULES } from "../../../../packages/pipeline/src/hosted/studio/stages/index.ts";
import {
  ACCOUNT, ADDRESS, APPROVER, CREDENTIAL, OPTIONS, RoutedTransport, clock, decide, latestVersion, opening, person, refusalOf, runtimeOf, seedWorld, verifier,
} from "../../../../packages/pipeline/test/studio/fixtures/produce-flow.ts";
import { F3_SHOT_IDS } from "../../../../packages/pipeline/test/studio/fixtures/produce-production.ts";
import {
  DEPS, SIZE_LINE, WORK, acceptStage, acceptedWorld, exhaustedStillWorld, failTechnical, makeAll, passIntentGates, payloadOf, runAction, spend, studioRuntime,
  takesMade, variedStills, type World,
} from "../../../../packages/pipeline/test/studio/fixtures/l-prod-world.ts";
import { DESKTOP_VIEWPORT, measureStudioPage, STUDIO_VIEWPORTS } from "../measure.ts";
import type { LaneStack } from "../lanes.ts";

export const name = "l-prod";

function requireThat(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

/** The stage context the stage view builds for a stage module, from a world. */
async function contextOf(world: World, stageId: "sources" | "takes" | "shot-review"): Promise<StudioStageContext> {
  return {
    rt: world.rt, address: ADDRESS, person: person(ACCOUNT), reads: { release: world.release, agentGrants: [] }, definition: loadStudioStageRegistry().byId[stageId],
    timeZone: "UTC",
    artifacts: [], primary: null, binding: await loadStudioBindingState(world.db, ADDRESS, world.release), placement: null, effective: null, madeBy: null,
  };
}

async function providerOf(world: World, artifactId: string): Promise<string> {
  const generator = (await readStudioArtifact(world.db, { ...ADDRESS, artifactId }))?.revision.generator;
  return generator === undefined ? "the studio's own tools" : generator.provider;
}

async function post(page: Page, path: string, body: unknown): Promise<{ status: number; body: unknown }> {
  return page.evaluate(async ({ target, data }) => {
    const session = await (await fetch("/auth/session")).json() as { csrfToken: string };
    const response = await fetch(target, {
      method: "POST", credentials: "same-origin",
      headers: { "content-type": "application/json", "x-csrf-token": session.csrfToken }, body: JSON.stringify(data),
    });
    return { status: response.status, body: await response.json() };
  }, { target: path, data: body });
}

/** Exercise the owner's price and retry over the real routes, using F3 and an HTTP video fake bound to loopback. */
async function spendProof(stack: LaneStack): Promise<readonly string[]> {
  const email = "l-prod-owner@example.test";
  const received: StudioGenerationRequest[] = [];
  const video = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      if (request.method !== "POST" || new URL(request.url).pathname !== "/takes") return new Response(null, { status: 404 });
      received.push(await request.json() as StudioGenerationRequest);
      return new Response(new Uint8Array(stack.providers.video), { headers: { "content-type": "video/mp4" } });
    },
  });
  class LoopbackTakeTransport extends RecordingTakeTransport {
    override async send(prepared: StudioPreparedTransport): Promise<StudioSendResult> {
      const response = await fetch(`http://127.0.0.1:${video.port}/takes`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(prepared.handle),
      });
      if (!response.ok) throw new Error(`loopback video fake refused: ${response.status}`);
      return { providerJobId: `loopback-take-${received.length}`, result: { bytes: new Uint8Array(await response.arrayBuffer()), mediaType: "video/mp4" } };
    }
  }
  const cookies = await stack.session.context.cookies();
  let local: StudioLocalStack | undefined;
  try {
    const seeded = await acceptedWorld({ ownerAccountId: ACCOUNT });
    const world: World = { ...seeded, runtime: runtimeOf(seeded.release, spend, new RoutedTransport(spend, variedStills(), new LoopbackTakeTransport())) };
    await world.db.transaction(async (tx) => { writeIdentity(tx, email, ACCOUNT, Date.now()); });
    await ensureStudioTitle(world.db, ADDRESS, "Sources price proof");
    await ensureStudioIndexEntry(world.db, ACCOUNT, ADDRESS.productionId, new Date(clock()).toISOString());
    await acceptStage(world.db, "references");
    await acceptStage(world.db, "shot-plan");
    // The fixture's fixed clock puts the two setup acts at the same instant. Make the references acceptance later than screening.
    const referencePath = studioActPaths.call(ADDRESS, "references", "call_references");
    const reference = await world.db.get<Record<string, unknown>>(referencePath);
    requireThat(reference !== null, "the references acceptance is missing");
    await world.db.transaction(async (tx) => { tx.set(referencePath, { ...reference, createdAt: new Date(clock() + 1).toISOString() }); });
    const stills = await makeAll(world, DEPS);
    requireThat(stills.length === F3_SHOT_IDS.length && stills.every((item) => item.artifact === "shot-still"), `HTTP proof did not make its still round: ${JSON.stringify(stills)}`);

    local = await startStudioLocalStack({ db: world.db, accounts: [email], release: world.release });
    const { page } = stack.session;
    await page.goto(`${local.origin}/signin`, { waitUntil: "load" });
    await page.waitForSelector('main[data-screen="signin"][data-ready="true"]');
    await page.fill("#email", email);
    await page.click('form[data-action="send-code"] button[type="submit"]');
    await page.waitForSelector('form[data-action="sign-in"]:not([hidden])');
    let code: string | undefined;
    for (let i = 0; i < 200 && code === undefined; i++) {
      code = local.resend.messages().filter((message) => message.to === email).at(-1)?.text.match(/\b\d{8}\b/)?.[0];
      if (code === undefined) await Bun.sleep(25);
    }
    requireThat(code !== undefined, "the local owner sign-in code was not captured");
    await page.fill("#code", code);
    await page.click('form[data-action="sign-in"] button[type="submit"]');
    await page.waitForURL(/\/account\/passkey(?:\?.*)?$/);
    const credentialId = await addVirtualPasskey(page);

    const root = `/api/studio/productions/${encodeURIComponent(ADDRESS.productionId)}`;
    const shown = await stageJson<StudioStageView>(page, `${root}/stages/sources`);
    requireThat(shown.call.kind === "decide" && shown.call.accept.enabled && shown.call.accept.passkey && shown.call.starts?.accept !== null, `Sources cannot be decided: ${JSON.stringify(shown.call)}`);
    const line = shown.call.starts?.accept?.line ?? "";
    const priced = /^(Accepting starts Takes: at most (\$[\d.]+) on the production owner's keys\.)/.exec(line);
    requireThat(priced !== null, `Sources did not show the take price: ${line}`);
    const prepared = await post(page, `${root}/stages/sources/calls/prepare`, {
      viewDigest: shown.viewDigest, startsDigest: shown.call.startsDigest, call: "accept",
    });
    const challenge = prepared.body as { challengeId?: unknown; webAuthnChallenge?: unknown };
    requireThat(prepared.status === 200 && typeof challenge.challengeId === "string" && typeof challenge.webAuthnChallenge === "string", `Sources prepare failed: ${JSON.stringify(prepared)}`);
    const assertion = await assertPasskey(page, challenge.webAuthnChallenge, "required", credentialId);
    const recorded = await post(page, `${root}/stages/sources/calls/record`, { challengeId: challenge.challengeId, response: assertion });
    requireThat(recorded.status === 200, `Sources record failed: ${JSON.stringify(recorded)}`);
    const decisionId = studioCallBudgetId("decision", challenge.challengeId);
    const budgetPath = studioCallBudgetPath(ADDRESS, decisionId);
    const budget = await world.db.get<StudioCallBudget>(budgetPath);
    requireThat(budget !== null && budget.ceilingMicros !== null && studioExactMoney(budget.ceilingMicros) === priced[2], `Sources price differs from its recorded budget: ${JSON.stringify({ line, budget })}`);
    const amount = studioExactMoney(budget.ceilingMicros);
    const lines = [`Sources over HTTP: the line read "${priced[1]}" and the decision recorded ${decisionId} at ${amount}`];

    const next = async (): Promise<{ id: string; action: Action }> => {
      let pending = (await outstandingStudioActions(world.db, ADDRESS)).find((action) => action.kind === "studio.generate");
      if (pending === undefined) {
        const stepped = await driveStudioProduction(world, DEPS);
        const id = stepped.enqueued[0];
        requireThat(id !== undefined, `the production queued no generation: ${JSON.stringify(stepped)}`);
        pending = await world.db.get<Action>(hostedActionPath(ACCOUNT, id)) ?? undefined;
      }
      requireThat(pending !== undefined, "the generation action is missing");
      return { id: pending.id, action: pending };
    };
    // SH01 is a local composite; SH02 is the first take sent to the loopback video fake.
    const composite = await next();
    requireThat((await payloadOf(world.db, composite.id)).shotId === "SH01", "the composite did not start first");
    requireThat((await runAction(world.db, world.runtime, composite.id)).outcome.outcome === "result", "the composite take did not finish");
    const first = await next();
    requireThat((await payloadOf(world.db, first.id)).shotId === "SH02" && first.action.spendBudgetId === decisionId, `the first paid take did not name ${decisionId}`);
    requireThat((await runAction(world.db, world.runtime, first.id)).outcome.outcome === "result", "the first paid take did not finish");
    const committed = await world.db.get<StudioCallBudget>(budgetPath);
    requireThat(committed !== null && committed.ceilingMicros === budget.ceilingMicros && committed.committedMicros > 0 && committed.committedMicros <= committed.ceilingMicros && received.length > 0,
      `the take did not reserve against the displayed price: ${JSON.stringify({ committed, requests: received.length })}`);
    lines.push(`takes reserved ${studioExactMoney(committed.committedMicros)} of ${amount} under ${decisionId}; video requests sent ${received.length}`);

    // A legacy unpriced Send back is the newest act for SH03; it must not inherit the preceding decision's price.
    await Bun.sleep(5);
    const callId = await sendBackStage(world.db, "takes", ["SH03"], world.release, { unpriced: true });
    const callPath = studioActPaths.call(ADDRESS, "takes", callId);
    const call = await world.db.get<Record<string, unknown>>(callPath);
    requireThat(call !== null, "the unpriced Send back is missing");
    await world.db.transaction(async (tx) => { tx.set(callPath, { ...call, createdAt: new Date().toISOString() }); });
    const blocked = await next();
    requireThat((await payloadOf(world.db, blocked.id)).shotId === "SH03" && blocked.action.spendBudgetId === undefined, "the unpriced take borrowed an older budget");
    const before = received.length;
    const held = await runAction(world.db, world.runtime, blocked.id);
    requireThat(held.outcome.outcome === "held" && held.outcome.reason === "spend_refused" && received.length === before,
      `the unpriced take did not hold before send: ${JSON.stringify(held.outcome)}`);
    const heldView = await stageJson<StudioStageView>(page, `${root}/stages/sources`);
    const block = heldView.made.kind === "table" ? heldView.made.blocks.find((entry) => entry.type === "stills") : undefined;
    requireThat(block?.type === "stills", "Sources did not show its still cards");
    const retry = block.cards.find((card) => card.shotId === "SH03")?.retry;
    requireThat(retry !== null && retry !== undefined && retry.stageId === "takes" && retry.price.kind === "priced", `SH03 has no priced retry: ${JSON.stringify(retry)}`);
    const retryLine = /^Try again starts the take: at most (\$[\d.]+) on your keys\.$/.exec(retry.price.line);
    requireThat(retryLine !== null, `the retry price line differed: ${retry.price.line}`);
    const pressed = await post(page, `${root}/stages/${retry.stageId}/retry`, { shotId: "SH03", retryId: retry.retryId, priceDigest: retry.price.digest });
    requireThat(pressed.status === 200, `Try again failed: ${JSON.stringify(pressed)}`);
    const retryBudgetId = studioCallBudgetId("retry", retry.retryId);
    const retryBudget = await world.db.get<StudioCallBudget>(studioCallBudgetPath(ADDRESS, retryBudgetId));
    requireThat(retryBudget !== null && retryBudget.ceilingMicros !== null && studioExactMoney(retryBudget.ceilingMicros) === retryLine[1], `Try again recorded a different price: ${JSON.stringify(retryBudget)}`);
    const retried = await next();
    const payload = await payloadOf(world.db, retried.id);
    requireThat(payload.shotId === "SH03" && payload.authority?.kind === "retry" && payload.authority.retryId === retry.retryId && retried.action.spendBudgetId === retryBudgetId,
      `the retry action did not name its act and budget: ${JSON.stringify({ payload, action: retried.action })}`);
    requireThat((await runAction(world.db, world.runtime, retried.id)).outcome.outcome === "result" && received.length === before + 1, "the priced retry did not send one take");
    const chargedRetry = await world.db.get<StudioCallBudget>(studioCallBudgetPath(ADDRESS, retryBudgetId));
    requireThat(chargedRetry !== null && chargedRetry.committedMicros > 0 && chargedRetry.ceilingMicros !== null && chargedRetry.committedMicros <= chargedRetry.ceilingMicros, "the retry did not reserve against its price");
    lines.push(`a take with no confirmed price was held (spend_refused) with 0 video requests; Try again read "at most ${retryLine[1]}"; after the press it ran under ${retryBudgetId}`);
    requireThat(local.vendor.refused() === 0 && stack.session.nonLoopbackRequests().length === 0, "the HTTP price proof made a non-loopback request");
    return lines;
  } finally {
    await local?.close();
    video.stop(true);
    await stack.session.context.clearCookies();
    await stack.session.context.addCookies(cookies);
  }
}

export async function run(stack: LaneStack): Promise<readonly string[]> {
  const lines: string[] = [];

  // A: the still round, the decision, the refusal, the takes and the repair.
  const world = await acceptedWorld();
  await acceptStage(world.db, "references");
  await acceptStage(world.db, "shot-plan");
  const stills = await makeAll(world, DEPS);
  requireThat(stills.length === F3_SHOT_IDS.length && stills.every((payload) => payload.artifact === "shot-still"), "the driver did not make one still to a shot");
  const produce = (await readStudioWorkflow(world.db, ADDRESS, { release: world.release })).graph!.stations.find((station) => station.id === "produce")!;
  const locked = produce.units.map((unit) => unit.id).filter((id) => id.startsWith("shot/"));
  requireThat(F3_SHOT_IDS.every((shotId) => locked.includes(`shot/${shotId}`)), "intent did not lock every shot");
  lines.push(`intent locked: ${locked.join(", ")}`);
  const providers = new Set(await Promise.all(F3_SHOT_IDS.map((shotId) => providerOf(world, `shot-still/${shotId}/1`))));
  lines.push(`${stills.length} stills made on ${[...providers].sort().join(", ")}, each checked (the still checks are stood in until the measure lane merges)`);

  const round = await readStudioProductionRead(world.rt, ADDRESS, { release: world.release, agentGrants: [] });
  requireThat(round.view.review.versions.filter((record) => record.version.stage === "still").length === 1, "one still round was not opened");
  const starts = await STUDIO_STAGE_MODULES.sources.starts!(await contextOf(world, "sources"), "accept", null);
  const seconds = starts.reduce((total, item) => total + item.quantity, 0);
  lines.push(`Sources before the call: Accepting starts ${starts.length} takes, ${seconds} seconds of shot-video at 2 tries each`);

  await decide(world.db, world.release, APPROVER, await latestVersion(world.db), {
    vector: F3_SHOT_IDS.map((shotId) => shotId === "SH03" ? { shotId, decision: "reject" as const, reason: "The light is wrong." } : { shotId, decision: "approve" as const }),
  });
  lines.push("round 1 decided with one passkey: SH01 approved, SH02 approved, SH03 sent back with a note, SH04 approved");

  const refused = await refusalOf(enqueueStudioGeneration(world.db, ADDRESS, { shotId: "SH03", artifact: "take" }, { release: world.release, clock }));
  const sent = world.runtime.routed.takes.sent.length;
  requireThat(sent === 0, `video requests were sent before any approved still: ${sent}`);
  lines.push(`take for SH03 refused before any request: ${refused.reasons.join("; ")}; video requests sent ${sent}`);

  const takes = await makeAll(world, { runGates: failTechnical("SH02", 1) });
  const made = takes.map((payload) => `${payload.artifact}:${payload.shotId}`);
  requireThat(made.includes("shot-still:SH03") && !made.includes("take:SH03"), `the driver made ${made.join(", ")}`);
  const first = takes.find((payload) => payload.artifact === "take" && payload.shotId === "SH01");
  requireThat(first?.startFrame != null, "the first take was not made from an approved still");
  lines.push(`SH03 still 2 made; SH01, SH02 and SH04 kept their approval; SH01 take ${first.attempt} sent with the approved still ${first.startFrame.artifactId} as its start frame`);
  const repair = takes.find((payload) => payload.shotId === "SH02" && payload.attempt === 2);
  requireThat(repair !== undefined && (repair.steering ?? []).join() === SIZE_LINE, "the repair was not steered by the measured size");
  lines.push(`SH02 take 1 failed Size; take 2 steered "${SIZE_LINE}" and passed`);

  // B: a shot that used its tries goes to a person, who pins a model with one passkey; the budget is fresh.
  const stuck = await exhaustedStillWorld();
  const shown = await escalationDecision.view(stuck.rt, ADDRESS, stuck.owner, stuck.reads);
  requireThat(shown.ready === true && shown.choices != null, "Shot review has no escalation to show");
  const model = shown.choices.find((choice) => choice.id.startsWith("model:atlasCloud/") && choice.enabled);
  requireThat(model !== undefined, "no eligible model of another provider is offered");
  const offered = await studioEscalationChoices(stuck.rt, ADDRESS, "SH03", stuck.reads);
  const callView = await readStudioStageCallView(stuck.rt, ADDRESS, stuck.owner, "shot-review", { reads: stuck.reads, hasPasskey: true, timeZone: "UTC" });
  const prepared = await studioPrepareStageDecision(stuck.rt, ADDRESS, { person: stuck.owner, stageId: "shot-review", viewDigest: callView.viewDigest, call: "choose", choice: model.id }, { reads: stuck.reads, hasPasskey: true, timeZone: "UTC" });
  const recorded = await studioRecordStageDecision(stuck.rt, ADDRESS, { person: stuck.owner, stageId: "shot-review", challengeId: prepared.challengeId, response: { challengeId: prepared.challengeId, credentialId: CREDENTIAL } }, { verifier });
  const applied = await advanceStudioProduction(stuck.rt, ADDRESS, { kind: "decision", stageId: "shot-review", decisionIds: recorded.decisionIds }, DEPS);
  requireThat(applied.enqueued.length === 1, "the chosen model was not applied");
  const third = await payloadOf(stuck.world.db, applied.enqueued[0]!);
  await runAction(stuck.world.db, stuck.world.runtime, applied.enqueued[0]!);
  const after = (await readStudioProductionRead(stuck.rt, ADDRESS, stuck.reads)).shots.find((item) => item.shot.id === "SH03")!;
  requireThat(third.shotId === "SH03" && third.artifact === "shot-still" && third.attempt === 3, "the next still was not SH03's third");
  requireThat(after.attempts?.still.used === 1 && after.attempts.still.budget === 2, "the budget is not fresh");
  lines.push(`SH03 used its tries; Shot review offered ${offered.length} choices; chose ${model.label} with one passkey; still ${third.attempt} made on ${await providerOf(stuck.world, "shot-still/SH03/3")}; ${after.attempts.still.used} of ${after.attempts.still.budget} tries used`);

  // C: the take round over every take. Its review copy is the render worker's output, which this lane does not run. So the driver is
  // asked for the round and held on that one thing, the engine opens the round, and the stage handler says the copy is still being
  // prepared: the driver opening the round, and the handler's call on a ready round, are not proven here.
  const { db, release } = await seedWorld({ reviewRoute: "human", ownerAccountId: ACCOUNT });
  await passIntentGates(db, release, person(ACCOUNT));
  await db.transaction(async (tx) => { tx.create(`studioAccounts/${ACCOUNT}`, { format: "studio-account-v1", email: "owner@example.test" }); });
  const round3: World = { db, release, rt: studioRuntime(db, release), runtime: runtimeOf(release, spend, new RoutedTransport(spend, variedStills())) };
  await takesMade(round3, DEPS);
  await acceptStage(round3.db, "takes", round3.release);
  const asked = await advanceStudioProduction(round3.rt, ADDRESS, WORK, DEPS);
  requireThat(asked.enqueued.length === 0 && asked.opened.length === 0 && asked.held.some((item) => item.unit === "shot-review" && item.detail === "The review copy is still being prepared."), `the driver was not held on the review copy: ${JSON.stringify(asked.held)}`);
  lines.push("take round: the driver asked for it once Takes was accepted and was held on one thing, the takes reel's review copy (the render worker's output)");
  await openStudioTakeRound(round3.db, ADDRESS, { ...opening(round3.release), shotIds: [...F3_SHOT_IDS] }, OPTIONS);
  const waiting = await escalationDecision.view(round3.rt, ADDRESS, person(ACCOUNT), { release: round3.release, agentGrants: [] });
  requireThat(waiting.ready === false && waiting.why === "The review copy is still being prepared.", `the stage handler said: ${waiting.why}`);
  await decide(round3.db, round3.release, APPROVER, await latestVersion(round3.db), { vector: F3_SHOT_IDS.map((shotId) => ({ shotId, decision: "approve" as const })) });
  const decided = await readStudioProductionRead(round3.rt, ADDRESS, { release: round3.release, agentGrants: [] });
  const passed = decided.shots.filter((item) => item.gates.review === "passed").length;
  requireThat(passed === F3_SHOT_IDS.length, `${passed} review gates passed`);
  lines.push(`take round: opened and decided at the engine, not through the stage handler (it says "${waiting.why}"); ${F3_SHOT_IDS.length} takes approved with one passkey; ${passed} review gates passed`);

  // D: the production stages' pages in the signed-in browser, on the stack's starter production. Its intent is not locked, so
  // each page shows what a person sees before the stills are made: Sources a card to a shot that waits, the others nothing yet.
  const { page } = stack.session;
  const origin = stack.local.origin;
  for (const stageId of ["sources", "takes", "shot-review"] as const) {
    await page.goto(`${origin}/studio/${encodeURIComponent(stack.productionId)}/${stageId}`, { waitUntil: "load" });
    await page.waitForSelector(`main[data-screen="${stageId}"][data-ready="true"]`);
    const words = await page.evaluate(() => ({
      title: document.querySelector(".stage-head h1")?.textContent?.trim() ?? "",
      made: document.querySelector(".stage-made .made-by")?.textContent?.trim() ?? "",
      round: document.querySelector(".still-round .still-round-line")?.textContent?.trim() ?? null,
      cards: Array.from(document.querySelectorAll(".still-card")).map((card) => `${card.querySelector("h3")?.textContent ?? ""} ${card.querySelector(".shot-state .stamp")?.textContent ?? ""}: ${card.querySelector(".shot-state-line")?.textContent ?? ""}`),
    }));
    for (const viewport of STUDIO_VIEWPORTS) {
      await page.setViewportSize(viewport);
      const measured = await measureStudioPage(page, { keyboard: true });
      requireThat(measured.failures.length === 0, `${stageId} at ${viewport.width}x${viewport.height}: ${measured.failures.join("; ")}`);
    }
    requireThat(words.title !== "" && words.made !== "", `${stageId} drew ${JSON.stringify(words)}`);
    requireThat(stageId !== "sources" || (words.round !== null && words.cards.length > 0), `Sources drew no still round: ${JSON.stringify(words)}`);
    const shown = words.round === null ? `"${words.made}"` : `"${words.round}" ${words.cards.length} ${words.cards.length === 1 ? "card" : "cards"} (${[...new Set(words.cards.map((card) => card.replace(/^\S+ /, "")))].join("; ")})`;
    lines.push(`${words.title} page before the stills: ${shown}; measured at ${STUDIO_VIEWPORTS.length} viewports with the keyboard`);
  }
  await page.setViewportSize(DESKTOP_VIEWPORT);

  lines.push(...await spendProof(stack));

  const external = stack.session.nonLoopbackRequests().length + stack.local.vendor.refused();
  requireThat(external === 0, `the lane made ${external} non-loopback requests`);
  lines.push(`network: ${external} non-loopback requests`);
  return lines;
}
