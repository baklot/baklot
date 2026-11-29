import { createHash } from "node:crypto";
import type { StudioPolicySnapshot } from "../../../packages/core/src/studio/policy.ts";
import { hostedActionPath, hostedProductionPath, type Action, type Production, type StateDatabase } from "../../../packages/pipeline/src/hosted/production-state.ts";
import { studioAccessOf, studioInvitationPath, studioMemberIndexPath, type StudioAccess } from "../../../packages/pipeline/src/hosted/studio/access.ts";
import { readStudioCallBudget, studioCallBudgetId } from "../../../packages/pipeline/src/hosted/studio/call-budget.ts";
import { INTENT_UNIT, studioDigest, studioPolicyPath } from "../../../packages/pipeline/src/hosted/studio/contract.ts";
import { openStudioIntentReview } from "../../../packages/pipeline/src/hosted/studio/controller.ts";
import { confirmStudioDecisionPrice, readStudioDecisionPrice } from "../../../packages/pipeline/src/hosted/studio/decision-price.ts";
import { studioPrepareStageDecision, studioRecordStageDecision } from "../../../packages/pipeline/src/hosted/studio/front-door.ts";
import { planStudioInvitation, studioInvitationIndexPath, studioInviteeIndexPath } from "../../../packages/pipeline/src/hosted/studio/invitations.ts";
import { advanceStudioProduction } from "../../../packages/pipeline/src/hosted/studio/production-work.ts";
import { readScopedStudioStageView } from "../../../packages/pipeline/src/hosted/studio/scope.ts";
import { openStudioScreening } from "../../../packages/pipeline/src/hosted/studio/screening.ts";
import { studioStageCallPath } from "../../../packages/pipeline/src/hosted/studio/stage-calls.ts";
import { readStudioStageCallView, studioExactMoney } from "../../../packages/pipeline/src/hosted/studio/stage-view.ts";
import { STUDIO_TITLE_FORMAT, studioTitlePath } from "../../../packages/pipeline/src/hosted/studio/title.ts";
import { ACCOUNT, ADDRESS, APPROVER, CREDENTIAL, OPTIONS, RoutedTransport, SCREENER, clock, decide, opening, runGate, runtimeOf, seedWorld, verifier } from "../../../packages/pipeline/test/studio/fixtures/produce-flow.ts";
import { DEPS, WORK, acceptStage, payloadOf, runAction, spend, studioRuntime, variedStills } from "../../../packages/pipeline/test/studio/fixtures/l-prod-world.ts";

function requireThat(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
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
    tx.set(`studioAccounts/${actor.accountId}`, { format: "studio-account-v1", email });
  });
  return studioAccessOf(db, { accountId: actor.accountId, email }, ADDRESS.productionId);
}

/** An armed in-memory F3 world. The checks, review copy and WebAuthn verifier are fixtures, not the shipped HTTP release. */
export async function proveMemberSpendAuthority(): Promise<readonly string[]> {
  const { db, release } = await seedWorld({ ownerAccountId: ACCOUNT });
  await db.transaction(async (tx) => {
    tx.set(`studioAccounts/${ACCOUNT}`, { format: "studio-account-v1", email: "owner@example.test" });
    tx.set(studioTitlePath(ACCOUNT, ADDRESS.productionId), { format: STUDIO_TITLE_FORMAT, title: "Screening price" });
  });
  const screener = await inviteReviewer(db, "screener");
  const approver = await inviteReviewer(db, "approver");
  const sourceBytes = Buffer.from(JSON.stringify({ schemaVersion: 1, productionId: ADDRESS.productionId, stageId: "animatic", version: 1, label: "Version 1", title: "The animatic", rate: 30, frames: 90, programs: [{ key: "DEFAULT_MEDIA", digest: studioDigest("program"), mediaType: "video/mp4" }], tracks: [], markers: [], joins: null }));
  const sourceDigest = `sha256:${createHash("sha256").update(sourceBytes).digest("hex")}`;
  const base = studioRuntime(db, release);
  const media = base.media!;
  const rt = { ...base, media: { ...media, store: { ...media.store,
    stat: async (_address: unknown, digest: string) => digest === sourceDigest
      ? { digest, bytes: sourceBytes.length, mediaType: "application/json", durationSeconds: null }
      : { digest, bytes: 1, mediaType: "image/png", durationSeconds: null },
    readRange: async (_address: unknown, digest: string, range: { start: number; end: number }) => digest === sourceDigest ? sourceBytes.subarray(range.start, range.end + 1) : null,
  } } };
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
  const confirm = async (stageId: "screening" | "sources") => {
    const view = await readStudioStageCallView(rt, ADDRESS, owner, stageId, options);
    requireThat(view.startsDigest !== undefined && typeof view.startsCeilings?.accept === "number", `${stageId} has no visible finite price`);
    const price = await confirmStudioDecisionPrice(rt, ADDRESS, { person: owner, stageId, call: "accept", choice: null, viewDigest: view.viewDigest, startsDigest: view.startsDigest, options });
    requireThat(price.ceilingMicros === view.startsCeilings.accept, `${stageId} price differed from its page`);
    return price.ceilingMicros;
  };
  const before = requests();
  const refused = await prepare(screener, "screening").then(() => null, (error: unknown) => error);
  requireThat(refused instanceof Error && "code" in refused && refused.code === "price_unconfirmed" && requests() === before, `screening refusal: ${String(refused)}`);
  const screeningCeiling = await confirm("screening");
  const screened = await prepare(screener, "screening");
  const result = await studioRecordStageDecision(rt, ADDRESS, { person: SCREENER, stageId: "screening", challengeId: screened.challengeId, response: { challengeId: screened.challengeId, credentialId: CREDENTIAL }, access: screener }, { verifier });
  const budgetId = studioCallBudgetId("decision", screened.challengeId);
  requireThat(result.decisionIds.length > 0 && await readStudioDecisionPrice(db, ADDRESS, "screening", "accept") === null, "screening did not consume its price");
  for (let turn = 0; turn < 24; turn++) {
    const stepped = await advanceStudioProduction(rt, ADDRESS, turn === 0 ? { kind: "decision", stageId: "screening", decisionIds: result.decisionIds } : WORK, DEPS);
    for (const actionId of stepped.enqueued) {
      const action = await db.get<Action>(hostedActionPath(ACCOUNT, actionId));
      const payload = await payloadOf(db, actionId);
      if (payload.artifact === "shot-still" && payload.shotId !== "SH01") requireThat(action?.spendBudgetId === budgetId, `still ${payload.shotId} did not name ${budgetId}`);
      const completed = await runAction(db, runtime, actionId);
      requireThat(completed.outcome.outcome === "result", `still ended ${JSON.stringify(completed.outcome)}`);
    }
    if (stepped.enqueued.length === 0 && !stepped.opened.some((entry) => entry.startsWith("gate:"))) break;
  }
  const sent = requests() - before;
  const budget = await readStudioCallBudget(db, ADDRESS, budgetId);
  requireThat(sent > 0 && budget?.ceilingMicros === screeningCeiling && budget.committedMicros > 0 && budget.committedMicros <= screeningCeiling, `screening did not fund stills: ${JSON.stringify({ sent, budget })}`);
  const denied = await prepare(approver, "sources").then(() => null, (error: unknown) => error);
  requireThat(denied instanceof Error && "code" in denied && denied.code === "price_unconfirmed", `Sources refusal: ${String(denied)}`);
  const sourcesCeiling = await confirm("sources");
  const accepted = await prepare(approver, "sources");
  const sourcesResult = await studioRecordStageDecision(rt, ADDRESS, { person: APPROVER, stageId: "sources", challengeId: accepted.challengeId, response: { challengeId: accepted.challengeId, credentialId: CREDENTIAL }, access: approver }, { verifier });
  const sourcesBudget = await readStudioCallBudget(db, ADDRESS, studioCallBudgetId("decision", accepted.challengeId));
  const again = await prepare(approver, "sources").then(() => null, (error: unknown) => error);
  requireThat(sourcesResult.decisionIds.length > 0 && sourcesBudget?.ceilingMicros === sourcesCeiling && await readStudioDecisionPrice(db, ADDRESS, "sources", "accept") === null && again instanceof Error, "Sources did not consume exactly one owner price");
  return [
    `screening: the screener was refused (price_unconfirmed) with 0 still requests; the owner confirmed ${studioExactMoney(screeningCeiling)}; the screener approved with a fixture assertion; ${sent} stills reserved ${studioExactMoney(budget.committedMicros)} of ${studioExactMoney(screeningCeiling)} under ${budgetId}`,
    "screening proof: engine calls on an armed F3 fixture, with a fixture verifier and review copy; no HTTP 409 or browser passkey was exercised because the shipped local screening checks are unarmed",
    `an approver's Sources call was refused until the owner confirmed ${studioExactMoney(sourcesCeiling)}; that confirmation funded one decision`,
    "Sources proof: engine calls on the same armed F3 fixture, with the fixture verifier; no HTTP route was exercised",
  ];
}
