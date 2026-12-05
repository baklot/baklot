import { defaultClassRoutingRecords } from "../../../packages/core/src/default-class-routing.ts";
import { withArtifactScope } from "../../../packages/core/src/gcs-store.ts";
import { studioRouteFor } from "../../../packages/core/src/provider-endpoints.ts";
import { MemoryStateDatabase } from "../../../packages/pipeline/src/hosted/memory-state.ts";
import { operationClassSettingsPath } from "../../../packages/pipeline/src/hosted/operation-class-settings.ts";
import { operationInputDigest } from "../../../packages/pipeline/src/hosted/operation-state.ts";
import { loadProviderCatalog } from "../../../packages/pipeline/src/hosted/provider-catalog.ts";
import { hostedAccountKey, ProductionRepository, type Json } from "../../../packages/pipeline/src/hosted/production-state.ts";
import { setAgentExecutor } from "../../../packages/pipeline/src/hosted/studio/agent-executor.ts";
import { writeStudioArtifact } from "../../../packages/pipeline/src/hosted/studio/artifact-store.ts";
import { readStudioCallBudget, studioCallBudgetId, studioStudyBudgetId } from "../../../packages/pipeline/src/hosted/studio/call-budget.ts";
import { studioChangeSendReadinessPath, STUDIO_CHANGE_SEND_READINESS_FORMAT } from "../../../packages/pipeline/src/hosted/studio/change-send-index.ts";
import { ensureStudioIndexEntry, ensureStudioTitle } from "../../../packages/pipeline/src/hosted/studio/commission.ts";
import { INTENT_UNIT, type StudioMediaRequest, type StudioMediaTransport, type StudioQuoteSource } from "../../../packages/pipeline/src/hosted/studio/contract.ts";
import { finishStudioGateAction, recompileStudioPlan, startStudioIntent } from "../../../packages/pipeline/src/hosted/studio/controller.ts";
import { outstandingStudioActions } from "../../../packages/pipeline/src/hosted/studio/controller-core.ts";
import { studioStageCall } from "../../../packages/pipeline/src/hosted/studio/front-door.ts";
import { advanceStudioMediaJob } from "../../../packages/pipeline/src/hosted/studio/media-jobs.ts";
import { commissionStudioProduction } from "../../../packages/pipeline/src/hosted/studio/production.ts";
import { placeStudioProduction } from "../../../packages/pipeline/src/hosted/studio/projects.ts";
import { readStudioStageCallView, studioExactMoney, type StudioStageView } from "../../../packages/pipeline/src/hosted/studio/stage-view.ts";
import { readStudioStudyRequest } from "../../../packages/pipeline/src/hosted/studio/study-request.ts";
import { advanceStudioStudyPass } from "../../../packages/pipeline/src/hosted/studio/study-work.ts";
import { ACCOUNT, ADDRESS, clock, runGate } from "../../../packages/pipeline/test/studio/fixtures/produce-flow.ts";
import { f3Documents, f3Policy, f3Release } from "../../../packages/pipeline/test/studio/fixtures/produce-production.ts";
import { syntheticPng } from "../../../packages/providers/test/wire-fakes/png.ts";
import { studioRuntimeOf } from "../server/app.ts";
import { writeIdentity } from "../server/identity.ts";
import { startStudioLocalStack } from "../server/local-stack.ts";
import { studioMediaRuntimeOf } from "../server/runtime.ts";
import { openBrowserSession } from "./browser.ts";
import type { LaneStack } from "./lanes.ts";
import { addVirtualPasskey } from "./review-helpers.ts";
import type { StudyNetwork } from "./study-network.ts";
import { stageJson } from "./stages.ts";

function requireThat(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

/** An unbounded Directions call, followed by the real owner's Make again route on the held study. */
export async function proveUnboundedStudy(stack: LaneStack, network: StudyNetwork): Promise<string> {
  const db = new MemoryStateDatabase();
  const release = f3Release();
  const person = { kind: "person" as const, accountId: ACCOUNT };
  const email = "study-unbounded-owner@example.test";
  const catalog = loadProviderCatalog();
  await commissionStudioProduction(db, { ...ADDRESS, budgetLimitMicros: 100_000, policy: f3Policy(person), classRouting: defaultClassRoutingRecords({ productionId: ADDRESS.productionId, catalog: catalog.entries }).records }, { clock });
  await ensureStudioIndexEntry(db, ACCOUNT, ADDRESS.productionId, new Date(clock()).toISOString());
  await placeStudioProduction(db, ADDRESS, person, { client: { projectId: "own" }, part: null }, null, { clock });
  for (const doc of f3Documents()) await writeStudioArtifact(db, { lineage: { from: "human_input" }, ...ADDRESS, artifactId: doc.artifactId, type: doc.type, baseRevision: null, content: doc.content, author: person, origin: "human_edit", summary: "Unbounded study fixture" }, { clock });
  await db.transaction(async (tx) => {
    writeIdentity(tx, email, ACCOUNT, Date.now());
    tx.create(studioChangeSendReadinessPath(ADDRESS), { format: STUDIO_CHANGE_SEND_READINESS_FORMAT, sourceRevision: "a".repeat(40), verifiedAt: new Date(clock()).toISOString(), coverage: { changeSends: true, reviewMedia: true }, evidence: { kind: "post_cutover_create", writerDrain: "study-proof" } });
    tx.set(operationClassSettingsPath(ACCOUNT), { schemaVersion: 1, revision: 1, classes: { "board-study": { maxOperationMicroUsd: 1_000 }, "poc-study": { maxOperationMicroUsd: 1_000 }, "model-review": { maxOperationMicroUsd: 1_000 } } });
  });
  await ensureStudioTitle(db, ADDRESS, "Unbounded study");
  await recompileStudioPlan(db, ADDRESS, { clock });
  await startStudioIntent(db, ADDRESS, { clock });
  await runGate(db, release, INTENT_UNIT, "plan", "instrument");
  const local = await startStudioLocalStack({ db, release, accounts: [email], wireFakes: stack.providers.wireFakes, providerIo: stack.providers.io, pricing: stack.providers.pricing, providerAffiliates: stack.providers.affiliates, testOnlySimulatedHoldWriterCutover: async () => true });
  const browser = await openBrowserSession();
  const received: StudioMediaRequest[] = [];
  let wireAttempts = 0;
  const wire = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    wireAttempts += 1;
    if (request.method !== "POST" || new URL(request.url).pathname !== "/image") return new Response(null, { status: 404 });
    received.push(await request.json() as StudioMediaRequest);
    const png = syntheticPng(320, 180);
    return new Response(new Uint8Array(png.byteLength).fill(0).map((_, index) => png[index]!), { headers: { "content-type": "image/png" } });
  } });
  try {
    const { page } = browser;
    await page.goto(`${local.origin}/signin`, { waitUntil: "load" });
    await page.waitForSelector('main[data-screen="signin"][data-ready="true"]');
    await page.fill("#email", email);
    await page.click('form[data-action="send-code"] button[type="submit"]');
    await page.waitForSelector('form[data-action="sign-in"]:not([hidden])');
    const code = local.resend.messages().filter((message) => message.to === email).at(-1)?.text.match(/\b\d{8}\b/)?.[0];
    requireThat(code !== undefined, "the local owner code was not captured");
    await page.fill("#code", code);
    await page.click('form[data-action="sign-in"] button[type="submit"]');
    await page.waitForURL(/\/account\/passkey(?:\?.*)?$/);
    await addVirtualPasskey(page);
    for (const provider of ["fal", "atlasCloud"]) {
      await page.goto(`${local.origin}/account/providers/${provider}`, { waitUntil: "load" });
      await page.waitForSelector('main[data-screen="provider"][data-ready="true"]');
      const answer = page.waitForResponse((response) => new URL(response.url()).pathname === "/account/keys/save" && response.request().method() === "POST");
      await page.fill(`form[data-action="save-key"][data-provider="${provider}"] input[name="key"]`, `${provider}-fixture-key`);
      await page.click(`form[data-action="save-key"][data-provider="${provider}"] button[type="submit"]`);
      requireThat((await answer).status() === 200, `the ${provider} fixture key was refused`);
    }
    stack.providers.setAddress(ADDRESS);
    const rt = { ...studioRuntimeOf(local.deps), clock, release };
    await setAgentExecutor(rt, ADDRESS, { person, executor: "studio", expectedRevision: 0 });
    await writeStudioArtifact(db, { lineage: { from: "human_input" }, ...ADDRESS, artifactId: "premise", type: "premise", baseRevision: null, content: { schemaVersion: 1, statement: "A room changes as the day passes." }, author: person, origin: "human_edit", summary: "Premise" }, { clock });
    await writeStudioArtifact(db, { lineage: { from: "human_input" }, ...ADDRESS, artifactId: "directions", type: "directions", baseRevision: null, content: { schemaVersion: 1, chosen: "warm", alternatives: { warm: { text: "Warm light across a quiet room." }, cold: { text: "Blue light." } } }, author: person, origin: "human_edit", summary: "Directions" }, { clock });
    const options = { reads: { release, agentGrants: [] }, hasPasskey: false, timeZone: "UTC" };
    const view = await readStudioStageCallView(rt, ADDRESS, person, "directions", options);
    requireThat(view.startsCeilings?.accept === "unbounded", `Directions did not show an unbounded price: ${JSON.stringify(view.startsCeilings)}`);
    const call = await studioStageCall(rt, ADDRESS, { person, stageId: "directions", call: "accept", viewDigest: view.viewDigest, ...(view.startsDigest === undefined ? {} : { startsDigest: view.startsDigest }) }, options);
    requireThat(typeof call.callId === "string", "the unbounded Directions call has no id");
    const request = await readStudioStudyRequest(db, ADDRESS, "proof-of-concept");
    requireThat(request !== null, "Directions did not request the study");
    const budgetId = studioStudyBudgetId("proof-of-concept", request.trigger);
    requireThat(await readStudioCallBudget(db, ADDRESS, studioCallBudgetId("stage_call", call.callId)) === null && await readStudioCallBudget(db, ADDRESS, budgetId) === null, "the unbounded call recorded a price");
    await advanceStudioStudyPass(rt, ADDRESS, null);
    requireThat(received.length === 0 && !(await db.listActions(hostedAccountKey(ACCOUNT), ADDRESS.productionId)).some((action) => action.kind === "studio.media"), "the unpriced study queued or sent media");
    const gate = (await outstandingStudioActions(db, ADDRESS)).find((action) => action.kind === "studio.gate" && action.payload !== null && typeof action.payload === "object" && !Array.isArray(action.payload) && action.payload.authority === "agent");
    requireThat(gate !== undefined, "the deferred plan gate is missing");
    const repository = new ProductionRepository(db, ACCOUNT, { clock, maxClockSkewMs: 0 });
    const production = await repository.getProduction(ADDRESS.productionId);
    requireThat(production !== null, "the study production is missing");
    const lease = await repository.claim(ADDRESS.productionId, gate.id, production.revision, "study-proof", "gate-claim", 60_000);
    requireThat(lease !== null, "the deferred gate could not be claimed");
    await finishStudioGateAction(db, ADDRESS, { lease, expectedRevision: production.revision, outcome: { result: "pass", evidenceId: gate.id, instrumentAvailable: true, detail: "Fixture" } }, { clock, maxClockSkewMs: 0 });
    await setAgentExecutor(rt, ADDRESS, { person, executor: "assistant", expectedRevision: 1 });
    const root = `/api/studio/productions/${encodeURIComponent(ADDRESS.productionId)}`;
    const row = await stageJson<StudioStageView>(page, `${root}/stages/proof-of-concept`);
    requireThat(row.call.kind === "waiting" && row.call.retry && typeof row.call.priceDigest === "string", `the study has no priced Make again: ${JSON.stringify(row.call)}`);
    const shown = row.call.line;
    const pressed = await page.evaluate(async ({ target, data }) => {
      const session = await (await fetch("/auth/session")).json() as { csrfToken: string };
      const response = await fetch(target, { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json", "x-csrf-token": session.csrfToken }, body: JSON.stringify(data) });
      return { status: response.status, body: await response.json() };
    }, { target: `${root}/stages/proof-of-concept/work/again`, data: { viewDigest: row.viewDigest, priceDigest: row.call.priceDigest } });
    requireThat(pressed.status === 200, `Make again was refused: ${JSON.stringify(pressed)}`);
    const price = await readStudioCallBudget(db, ADDRESS, budgetId);
    requireThat(price?.ceilingMicros !== null && price?.ceilingMicros !== undefined && shown.includes(studioExactMoney(price.ceilingMicros)), `the study price differs from its row: ${JSON.stringify({ shown, price })}`);
    const action = (await db.listActions(hostedAccountKey(ACCOUNT), ADDRESS.productionId)).find((item) => item.kind === "studio.media");
    requireThat(action?.spendBudgetId === budgetId, `the study did not name ${budgetId}: ${JSON.stringify(action)}`);
    const transport: StudioMediaTransport = {
      async prepare(mediaRequest) {
        requireThat("kind" in mediaRequest && mediaRequest.kind === "image", "the study fake only accepts images");
        const route = studioRouteFor(mediaRequest.provider, mediaRequest.operationClass);
        requireThat(route !== null, "the study fake has no route");
        return { operationClass: mediaRequest.operationClass, transport: { endpointId: route.endpointId, url: "https://vendor.test.invalid/submit", method: "POST", bodyDigest: operationInputDigest(mediaRequest as unknown as Json) }, handle: mediaRequest };
      },
      async send(prepared) {
        const response = await fetch(`http://127.0.0.1:${wire.port}/image`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(prepared.handle) });
        requireThat(response.ok, "the loopback image fake refused the request");
        return { providerJobId: null, result: { bytes: new Uint8Array(await response.arrayBuffer()), mediaType: "image/png" } };
      },
    };
    const quotes: StudioQuoteSource = { async quote({ accountId, candidate }) { return { ...candidate, accountId, ref: `fake:${candidate.provider}/${candidate.model}`, maximumMicroUsd: 100, source: "provider_facts", current: true }; } };
    const media = studioMediaRuntimeOf(local.deps, rt, ADDRESS, action.id, "unbounded-study-proof");
    const outcome = await advanceStudioMediaJob(db, ADDRESS, action.id, { ...media, transport, quotes, clock: Date.now, withClaimScope: (current, run) => withArtifactScope({ untilMs: current.expiresAtMs - rt.maxClockSkewMs }, run) });
    const charged = await readStudioCallBudget(db, ADDRESS, budgetId);
    requireThat(outcome.kind === "finished" && (received.length as number) === 1 && charged !== null && charged.committedMicros > 0 && charged.committedMicros <= price.ceilingMicros, `the priced study did not finish: ${JSON.stringify({ outcome, charged, requests: received.length })}`);
    requireThat(browser.nonLoopbackRequests().length === 0 && local.vendor.refused() === 0, "the study proof made a non-loopback request");
    return `a call whose most is not known recorded no price; the study waited with 0 image requests; Make again priced it at ${studioExactMoney(price.ceilingMicros)} and it ran under ${budgetId}`;
  } finally {
    wire.stop(true);
    await browser.close();
    await local.close();
    network.record(browser, local, wireAttempts);
  }
}
