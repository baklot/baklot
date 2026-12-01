/**
 * Lane l-prod: the production path, from the locked intent to the person's call on the takes, run in process on F3 with the
 * vendors as the repository's wire fakes. No request leaves loopback and nothing is paid. Two things are stood in and said so:
 * the picture checks (the measure lane has not merged, so each free check passes, or fails on a measured size where the lane
 * asks it to) and the takes reel's review copy (the render worker's output).
 */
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
  lines.push(`Sources before the call: Accepting starts ${starts.length} takes, ${seconds} seconds of shot-video at 2 tries each (the page's line waits for the call region's starts)`);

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
  const prepared = await escalationDecision.prepare(stuck.rt, ADDRESS, { person: stuck.owner, viewDigest: shown.viewDigest, call: "accept", reason: null, choice: model.id });
  const recorded = await escalationDecision.record(stuck.rt, ADDRESS, { person: stuck.owner, challengeId: prepared.challengeId, response: { challengeId: prepared.challengeId, credentialId: CREDENTIAL } }, { verifier });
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

  const external = stack.session.nonLoopbackRequests().length + stack.local.vendor.refused();
  requireThat(external === 0, `the lane made ${external} non-loopback requests`);
  lines.push(`network: ${external} non-loopback requests`);
  return lines;
}
