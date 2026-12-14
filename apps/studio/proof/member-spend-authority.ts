import { createHash } from "node:crypto";
import type { Page } from "playwright";
import { withArtifactScope } from "../../../packages/core/src/gcs-store.ts";
import type { StudioPolicySnapshot } from "../../../packages/core/src/studio/policy.ts";
import { hostedProductionPath, type Production, type StateDatabase } from "../../../packages/pipeline/src/hosted/production-state.ts";
import { studioAccessOf, studioInvitationPath, studioMemberIndexPath, type StudioAccess } from "../../../packages/pipeline/src/hosted/studio/access.ts";
import { readStudioCallBudget, studioCallBudgetId } from "../../../packages/pipeline/src/hosted/studio/call-budget.ts";
import { INTENT_UNIT, studioDigest, studioPolicyPath } from "../../../packages/pipeline/src/hosted/studio/contract.ts";
import { openStudioIntentReview, readStudioWorkflow } from "../../../packages/pipeline/src/hosted/studio/controller.ts";
import { outstandingStudioActions } from "../../../packages/pipeline/src/hosted/studio/controller-core.ts";
import { readStudioDecisionPrice } from "../../../packages/pipeline/src/hosted/studio/decision-price.ts";
import { studioPrepareStageDecision } from "../../../packages/pipeline/src/hosted/studio/front-door.ts";
import { planStudioInvitation, studioInvitationIndexPath, studioInviteeIndexPath } from "../../../packages/pipeline/src/hosted/studio/invitations.ts";
import { upgradeStudioCutPolicy } from "../../../packages/pipeline/src/hosted/studio/production-policy.ts";
import { advanceStudioProduction } from "../../../packages/pipeline/src/hosted/studio/production-work.ts";
import { readScopedStudioStageView } from "../../../packages/pipeline/src/hosted/studio/scope.ts";
import { openStudioScreening } from "../../../packages/pipeline/src/hosted/studio/screening.ts";
import { studioStageCallPath } from "../../../packages/pipeline/src/hosted/studio/stage-calls.ts";
import { readStudioStageCallView, studioExactMoney, type StudioStageView } from "../../../packages/pipeline/src/hosted/studio/stage-view.ts";
import { STUDIO_TITLE_FORMAT, studioTitlePath } from "../../../packages/pipeline/src/hosted/studio/title.ts";
import { ACCOUNT, ADDRESS, APPROVER, OPTIONS, RoutedTransport, SCREENER, clock, decide, opening, runGate, runtimeOf, seedWorld } from "../../../packages/pipeline/test/studio/fixtures/produce-flow.ts";
import { DEPS, WORK, acceptStage, payloadOf, runAction, spend, studioRuntime, variedStills } from "../../../packages/pipeline/test/studio/fixtures/l-prod-world.ts";
import { F3_SHOT_IDS } from "../../../packages/pipeline/test/studio/fixtures/produce-production.ts";
import { writeIdentity } from "../server/identity.ts";
import { startStudioLocalStack, type StudioLocalStack } from "../server/local-stack.ts";
import { assertPasskey, openBrowserSession } from "./browser.ts";
import type { LaneStack } from "./lanes.ts";
import { addVirtualPasskey } from "./review-helpers.ts";
import { stageJson } from "./stages.ts";

function requireThat(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

async function signIn(page: Page, local: StudioLocalStack, email: string, accountId: string): Promise<void> {
  await page.goto(`${local.origin}/signin`, { waitUntil: "load" });
  await page.waitForSelector('main[data-screen="signin"][data-ready="true"]');
  await page.fill("#email", email);
  await page.click('form[data-action="send-code"] button[type="submit"]');
  await page.waitForSelector('form[data-action="sign-in"]:not([hidden])');
  const code = local.resend.messages().filter((message) => message.to === email).at(-1)?.text.match(/\b\d{8}\b/)?.[0];
  requireThat(code !== undefined, `no local sign-in code for ${email}`);
  await page.fill("#code", code);
  await page.click('form[data-action="sign-in"] button[type="submit"]');
  await page.waitForURL(/\/account\/passkey(?:\?.*)?$/);
  const session = await page.evaluate(async () => await (await fetch("/auth/session")).json() as { accountId?: unknown });
  requireThat(session.accountId === accountId, `the local sign-in named ${String(session.accountId)} instead of ${accountId}`);
}

async function post(page: Page, target: string, data: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  return page.evaluate(async ({ target, data }) => {
    const session = await (await fetch("/auth/session")).json() as { csrfToken: string };
    const response = await fetch(target, { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json", "x-csrf-token": session.csrfToken }, body: JSON.stringify(data) });
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  }, { target, data });
}

/** F3's reviewer is granted a real invitation and membership; neither is a simulated access object. */
async function inviteReviewer(db: StateDatabase, role: "approver" | "screener"): Promise<StudioAccess> {
  const actor = role === "approver" ? APPROVER : SCREENER;
  const email = `${role}@example.test`;
  const invitationId = `inv_decision_price_${role}`;
  const production = await db.get<Production>(hostedProductionPath(ACCOUNT, ADDRESS.productionId));
  const version = (production?.state as Record<string, unknown> | undefined)?.["policyVersion"];
  requireThat(typeof version === "number", "fixture policy version missing");
  const path = studioPolicyPath(ACCOUNT, ADDRESS.productionId, version);
  const original = await db.get<StudioPolicySnapshot>(path);
  requireThat(original !== null, "fixture policy missing");
  const policy = { ...original, memberships: original.memberships.filter((grant) => grant.principal.kind !== "person" || grant.principal.accountId !== actor.accountId) };
  const plan = planStudioInvitation({ address: ADDRESS, owner: { kind: "person", accountId: ACCOUNT }, ownerEmail: "owner@example.test", email, role, accountId: actor.accountId, invitationId, policy, invitations: [], createdAt: new Date(clock()).toISOString() });
  await db.transaction(async (tx) => {
    const index = await tx.get<{ readonly ids: readonly string[] }>(studioInvitationIndexPath(ADDRESS));
    tx.set(path, { ...policy, memberships: plan.memberships });
    tx.set(studioInvitationPath(ADDRESS, invitationId), plan.invitation);
    tx.set(studioInvitationIndexPath(ADDRESS), { ids: [...(index?.ids ?? []), invitationId] });
    tx.set(studioMemberIndexPath(actor.accountId), { format: "studio-member-v1", productions: [{ ownerAccountId: ACCOUNT, productionId: ADDRESS.productionId, invitationId, role }] });
    tx.set(studioInviteeIndexPath(email), { format: "studio-invitee-v1", entries: [{ ownerAccountId: ACCOUNT, productionId: ADDRESS.productionId, invitationId }] });
  });
  return studioAccessOf(db, { accountId: actor.accountId, email }, ADDRESS.productionId);
}

/** Armed F3 checks and a fixture review copy; passkeys are verified by the real local server verifier. */
export async function proveMemberSpendAuthority(stack: LaneStack): Promise<readonly string[]> {
  const { db, release } = await seedWorld({ ownerAccountId: ACCOUNT });
  // Finish the fixture's legacy policy upgrade while idle, before the HTTP decision queues a still.
  await upgradeStudioCutPolicy(db, ADDRESS, null, clock);
  await db.transaction(async (tx) => {
    writeIdentity(tx, "owner@example.test", ACCOUNT, Date.now());
    writeIdentity(tx, "screener@example.test", SCREENER.accountId, Date.now());
    writeIdentity(tx, "approver@example.test", APPROVER.accountId, Date.now());
    tx.set(studioTitlePath(ACCOUNT, ADDRESS.productionId), { format: STUDIO_TITLE_FORMAT, title: "Screening price" });
  });
  const screener = await inviteReviewer(db, "screener");
  await inviteReviewer(db, "approver");
  const sourceBytes = Buffer.from(JSON.stringify({ schemaVersion: 1, productionId: ADDRESS.productionId, stageId: "animatic", version: 1, label: "Version 1", title: "The animatic", rate: 30, frames: 90, programs: [{ key: "DEFAULT_MEDIA", digest: studioDigest("program"), mediaType: "video/mp4" }], tracks: [], markers: [], joins: null }));
  const sourceDigest = `sha256:${createHash("sha256").update(sourceBytes).digest("hex")}`;
  const base = studioRuntime(db, release);
  const media = base.media!;
  const rt = {
    ...base, media: {
      ...media, store: {
        ...media.store,
        stat: async (_address: unknown, digest: string) => digest === sourceDigest
          ? { digest, bytes: sourceBytes.length, mediaType: "application/json", durationSeconds: null }
          : { digest, bytes: 1, mediaType: "image/png", durationSeconds: null },
        readRange: async (_address: unknown, digest: string, range: { start: number; end: number }) => digest === sourceDigest ? sourceBytes.subarray(range.start, range.end + 1) : null,
      }
    }
  };
  const options = { reads: { release, agentGrants: [] }, hasPasskey: true, timeZone: "UTC" };
  const noGrants = async () => [];
  const owner = { kind: "person" as const, accountId: ACCOUNT };
  for (const [gate, authority] of [["plan", "instrument"], ["plan", "agent"], ["board", "instrument"], ["animatic", "instrument"], ["greenlight", "instrument"]] as const) {
    await runGate(db, release, INTENT_UNIT, gate, authority);
  }
  const board = await openStudioIntentReview(db, ADDRESS, "board", opening(release, owner), OPTIONS);
  await decide(db, release, APPROVER, board.version, { decision: { value: "approve" } });
  await runGate(db, release, INTENT_UNIT, "screening", "instrument");
  await acceptStage(db, "references");
  const referencePath = studioStageCallPath(ADDRESS, "references", "call_references");
  const reference = await db.get<Record<string, unknown>>(referencePath);
  requireThat(reference !== null, "fixture references acceptance missing");
  await db.transaction(async (tx) => { tx.set(referencePath, { ...reference, createdAt: new Date(clock() - 1000).toISOString() }); });
  const id = `rm_${createHash("sha256").update(`review-h264-v1\n${sourceDigest}`).digest("hex").slice(0, 40)}`;
  const root = `${hostedProductionPath(ACCOUNT, ADDRESS.productionId)}/reviewMedia/${id}`;
  const at = new Date(clock()).toISOString();
  await db.transaction(async (tx) => {
    tx.set(`${hostedProductionPath(ACCOUNT, ADDRESS.productionId)}/reviewMediaIndex/animatic/versions/${String(1).padStart(20, "0")}`, { schemaVersion: 1, id });
    tx.set(root, { schemaVersion: 1, id, productionId: ADDRESS.productionId, stageId: "animatic", version: 1, sourceDigest, profile: "review-h264-v1", requestedAt: at, requestedBy: owner });
    tx.set(`${root}/state/current`, { schemaVersion: 1, state: "finished", attempt: 1, runner: null, leaseUntil: null, updatedAt: at, failure: null, outputs: { rate: 30, frames: 90, timeline: { digest: studioDigest("timeline"), bytes: 100 }, proxies: [{ key: "DEFAULT_MEDIA", digest: studioDigest("copy"), mediaType: "video/mp4", bytes: 100, frames: 90, width: 320, height: 180, audio: true, keyframeInterval: 15, bFrames: 0, moovFirst: true }], windows: [], tool: { name: "ffmpeg", version: "fixture" }, preview: null, strip: null } });
  });
  await openStudioScreening(rt, ADDRESS);
  const fakes = variedStills();
  const runtime = runtimeOf(release, spend, new RoutedTransport(spend, fakes));
  const requests = () => fakes.fal.jobs.length + fakes.atlas.jobs.filter((job) => job.kind === "image").length;
  const prepare = async (access: StudioAccess, stageId: "screening" | "sources") => {
    const shown = await readScopedStudioStageView(rt, access, stageId, options, noGrants);
    return studioPrepareStageDecision(rt, ADDRESS, { person: access.person, stageId, call: "accept", viewDigest: shown.viewDigest, access, ownerAgentGrants: noGrants }, options);
  };
  let localNow = Date.now();
  const local = await startStudioLocalStack({ db, release, accounts: ["owner@example.test", "screener@example.test", "approver@example.test"], wireFakes: stack.providers.wireFakes, providerIo: stack.providers.io, pricing: stack.providers.pricing, providerAffiliates: stack.providers.affiliates, clock: { now: () => localNow } });
  const screenerSession = await openBrowserSession();
  const approverSession = await openBrowserSession();
  const cookies = await stack.session.context.cookies();
  try {
    const store = local.deps.media?.store;
    requireThat(store !== undefined, "the local stack has no media store");
    const stored = await withArtifactScope({ untilMs: Date.now() + 60_000 }, () => store.put({ ...ADDRESS, unitId: "screening-price", operation: "review-source" }, sourceBytes, "application/json"));
    requireThat(stored.digest === sourceDigest, "the local review source digest changed");
    const api = `/api/studio/productions/${encodeURIComponent(ADDRESS.productionId)}`;
    await signIn(screenerSession.page, local, "screener@example.test", SCREENER.accountId);
    await addVirtualPasskey(screenerSession.page);
    const screenView = await stageJson<StudioStageView>(screenerSession.page, `${api}/stages/screening`);
    const httpRefused = await post(screenerSession.page, `${api}/stages/screening/calls/prepare`, { viewDigest: screenView.viewDigest, call: "accept" });
    const before = requests();
    const refused = await prepare(screener, "screening").then(() => null, (error: unknown) => error);
    requireThat(httpRefused.status === 409 && httpRefused.body.error === "price_unconfirmed" && refused instanceof Error && "code" in refused && refused.code === "price_unconfirmed" && before === 0, `screening refusal: ${JSON.stringify(httpRefused)} ${String(refused)}; still requests ${before}`);
    await stack.session.context.clearCookies();
    await signIn(stack.session.page, local, "owner@example.test", ACCOUNT);
    const screening = `${api}/stages/screening`;
    const ownerScreen = await stageJson<StudioStageView>(stack.session.page, screening);
    requireThat(ownerScreen.call.kind === "decide" && typeof ownerScreen.call.startsDigest === "string", `Screening has no owner price: ${JSON.stringify(ownerScreen.call)}`);
    const price = await post(stack.session.page, `${screening}/price`, { viewDigest: ownerScreen.viewDigest, startsDigest: ownerScreen.call.startsDigest, call: "accept" });
    const screeningCeiling = price.body.ceilingMicros;
    const offered = await readStudioStageCallView(rt, ADDRESS, owner, "screening", options);
    requireThat(price.status === 200 && typeof screeningCeiling === "number" && screeningCeiling === offered.startsCeilings?.accept,
      `screening price differed from its page: ${JSON.stringify(price)}`);
    const current = await stageJson<StudioStageView>(screenerSession.page, screening);
    const prepared = await post(screenerSession.page, `${screening}/calls/prepare`, { viewDigest: current.viewDigest, call: "accept" });
    const { challengeId, webAuthnChallenge } = prepared.body;
    requireThat(prepared.status === 200 && typeof challengeId === "string" && typeof webAuthnChallenge === "string",
      `screening prepare failed: ${JSON.stringify(prepared)}`);
    const assertion = await assertPasskey(screenerSession.page, webAuthnChallenge);
    const result = await post(screenerSession.page, `${screening}/calls/record`, { challengeId, response: assertion });
    const decisionIds = result.body.decisionIds;
    requireThat(result.status === 200 && Array.isArray(decisionIds) && decisionIds.length === 1 && typeof decisionIds[0] === "string",
      `screening record failed: ${JSON.stringify(result)}`);
    const budgetId = studioCallBudgetId("decision", challengeId);
    requireThat(await readStudioDecisionPrice(db, ADDRESS, "screening", "accept") === null, "screening did not consume its price");
    const workflow = await readStudioWorkflow(db, ADDRESS, { release });
    const shots = workflow.graph?.stations.find((station) => station.id === "produce")?.units.map((unit) => unit.id) ?? [];
    requireThat(F3_SHOT_IDS.every((id) => shots.includes(`shot/${id}`)), "screening approval did not lock intent for every shot");
    // The HTTP decision itself must have queued the first still. Only drive follow-on work after it finishes.
    for (let turn = 0; turn < 24; turn++) {
      const pending = (await outstandingStudioActions(db, ADDRESS)).filter((action) => action.kind === "studio.generate");
      if (pending.length === 0) {
        requireThat(turn > 0, "the accepted screening queued no still");
        const stepped = await advanceStudioProduction(rt, ADDRESS, WORK, DEPS);
        if (stepped.enqueued.length === 0 && !stepped.opened.some((entry) => entry.startsWith("gate:"))) break;
        continue;
      }
      for (const action of pending) {
        const payload = await payloadOf(db, action.id);
        requireThat(payload.artifact === "shot-still", `unexpected screening output: ${payload.artifact}`);
        if (payload.shotId !== "SH01") requireThat(action.spendBudgetId === budgetId, `still ${payload.shotId} did not name ${budgetId}`);
        const completed = await runAction(db, runtime, action.id);
        requireThat(completed.outcome.outcome === "result", `still ended ${JSON.stringify(completed.outcome)}`);
      }
    }
    const sent = requests() - before;
    const budget = await readStudioCallBudget(db, ADDRESS, budgetId);
    requireThat(sent > 0 && budget?.ceilingMicros === screeningCeiling && budget.committedMicros > 0 && budget.committedMicros <= screeningCeiling, `screening did not fund stills: ${JSON.stringify({ sent, budget })}`);

    await signIn(approverSession.page, local, "approver@example.test", APPROVER.accountId);
    await addVirtualPasskey(approverSession.page);
    const memberView = await stageJson<StudioStageView>(approverSession.page, `${api}/stages/sources`);
    const denied = await post(approverSession.page, `${api}/stages/sources/calls/prepare`, { viewDigest: memberView.viewDigest, call: "accept" });
    requireThat(denied.status === 409 && denied.body.error === "price_unconfirmed", `Sources refusal: ${JSON.stringify(denied)}`);
    const ownerView = await stageJson<StudioStageView>(stack.session.page, `${api}/stages/sources`);
    requireThat(ownerView.call.kind === "decide" && typeof ownerView.call.startsDigest === "string", `Sources has no owner price: ${JSON.stringify(ownerView.call)}`);
    const confirmed = await post(stack.session.page, `${api}/stages/sources/price`, { viewDigest: ownerView.viewDigest, startsDigest: ownerView.call.startsDigest, call: "accept" });
    requireThat(confirmed.status === 200 && typeof confirmed.body.ceilingMicros === "number", `Sources price confirmation failed: ${JSON.stringify(confirmed)}`);
    const sourcesCeiling = confirmed.body.ceilingMicros;
    // Sources' send back remakes takes, which are media too: the page says the owner has confirmed the price only once every call it would start is confirmed.
    const ownerNow = await stageJson<StudioStageView>(stack.session.page, `${api}/stages/sources`);
    if (ownerNow.call.kind === "decide" && ownerNow.call.priceConfirmation?.sendBack?.state === "needed") {
      const sentBack = await post(stack.session.page, `${api}/stages/sources/price`, { viewDigest: ownerNow.viewDigest, startsDigest: ownerNow.call.startsDigest, call: "send_back" });
      requireThat(sentBack.status === 200 && typeof sentBack.body.ceilingMicros === "number", `Sources send back price confirmation failed: ${JSON.stringify(sentBack)}`);
    }
    // The owner's confirmation changes what the member's page says: the member prepares from the refreshed view, not the one read before it.
    const refreshed = await stageJson<StudioStageView>(approverSession.page, `${api}/stages/sources`);
    const ownerAfter = await stageJson<StudioStageView>(stack.session.page, `${api}/stages/sources`);
    requireThat(refreshed.call.kind === "decide" && refreshed.call.note === "The owner has confirmed the price.", `the member's refreshed Sources view did not say the price was confirmed: ${JSON.stringify(refreshed.call)}; the owner's confirmations: ${JSON.stringify(ownerAfter.call.kind === "decide" ? ownerAfter.call.priceConfirmation : null)}`);
    // Prepare from the same view on distinct clock ticks, before either decision is recorded.
    const accepted = await post(approverSession.page, `${api}/stages/sources/calls/prepare`, { viewDigest: refreshed.viewDigest, call: "accept" });
    localNow += 1;
    const second = await post(approverSession.page, `${api}/stages/sources/calls/prepare`, { viewDigest: refreshed.viewDigest, call: "accept" });
    requireThat(accepted.status === 200 && second.status === 200 && typeof accepted.body.challengeId === "string" && typeof accepted.body.webAuthnChallenge === "string" && typeof second.body.challengeId === "string" && typeof second.body.webAuthnChallenge === "string" && accepted.body.challengeId !== second.body.challengeId, `Sources did not prepare two challenges: ${JSON.stringify({ accepted, second })}`);
    const firstAssertion = await assertPasskey(approverSession.page, accepted.body.webAuthnChallenge);
    const recorded = await post(approverSession.page, `${api}/stages/sources/calls/record`, { challengeId: accepted.body.challengeId, response: firstAssertion });
    const secondAssertion = await assertPasskey(approverSession.page, second.body.webAuthnChallenge);
    const rejected = await post(approverSession.page, `${api}/stages/sources/calls/record`, { challengeId: second.body.challengeId, response: secondAssertion });
    const sourcesBudget = await readStudioCallBudget(db, ADDRESS, studioCallBudgetId("decision", accepted.body.challengeId));
    const secondBudget = await readStudioCallBudget(db, ADDRESS, studioCallBudgetId("decision", second.body.challengeId));
    // The second record is refused because the first recorded decision moved the round (view_changed); that it also spent nothing is proven by the consumed owner price and the second challenge having no budget.
    requireThat(recorded.status === 200 && rejected.status === 409 && rejected.body.error === "view_changed" && sourcesBudget?.ceilingMicros === sourcesCeiling && secondBudget === null && await readStudioDecisionPrice(db, ADDRESS, "sources", "accept") === null, `Sources did not consume exactly one owner price: ${JSON.stringify({ recorded, rejected, sourcesBudget, secondBudget })}`);
    requireThat(screenerSession.nonLoopbackRequests().length === 0 && approverSession.nonLoopbackRequests().length === 0 && local.vendor.refused() === 0, "the member price proof made a non-loopback request");
    return [
      `screening: the screener was refused (409 price_unconfirmed) with 0 still requests; the owner confirmed ${studioExactMoney(screeningCeiling)}; the screener approved with a passkey; ${sent} still ${sent === 1 ? "request" : "requests"} reserved ${studioExactMoney(budget.committedMicros)} of ${studioExactMoney(screeningCeiling)} under ${budgetId}`,
      "screening proof: refusal, owner price confirmation and the invited screener's passkey decision used HTTP. The decision locked intent and queued the first still on the armed local fixture with a fixture review copy.",
      `an approver's Sources call was refused until the owner confirmed ${studioExactMoney(sourcesCeiling)}; that confirmation funded one decision`,
      "Sources proof: owner confirmation and two prepared challenges used HTTP; the first recorded, the second was refused, and the confirmation was consumed",
    ];
  } finally {
    await screenerSession.close();
    await approverSession.close();
    await local.close();
    await stack.session.context.clearCookies();
    await stack.session.context.addCookies(cookies);
    // The shared page was signed in to this proof's own stack above: it must not be left on that stack's closed origin, where the next lane's first request would fail.
    await stack.session.page.goto(`${stack.local.origin}/studio/${encodeURIComponent(stack.productionId)}/brief`, { waitUntil: "load" });
  }
}
