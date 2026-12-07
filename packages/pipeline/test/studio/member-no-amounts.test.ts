import { expect, test } from "bun:test";
import type { StudioGateRelease } from "../../../core/src/studio/gate-release.ts";
import type { StudioPolicySnapshot } from "../../../core/src/studio/policy.ts";
import { hostedProductionPath, type Production, type StateDatabase } from "../../src/hosted/production-state.ts";
import { studioAccessOf, studioInvitationPath, studioMemberIndexPath, type StudioAccess } from "../../src/hosted/studio/access.ts";
import { studioPolicyPath, type StudioRuntime } from "../../src/hosted/studio/contract.ts";
import { confirmStudioDecisionPrice } from "../../src/hosted/studio/decision-price.ts";
import { planStudioInvitation, studioInvitationIndexPath, studioInviteeIndexPath } from "../../src/hosted/studio/invitations.ts";
import { readStudioLiveHead, studioLiveRead, withStudioLiveFeed } from "../../src/hosted/studio/live-feed.ts";
import { readScopedStudioStageView } from "../../src/hosted/studio/scope.ts";
import { readStudioStageCallView, readStudioStageView } from "../../src/hosted/studio/stage-view.ts";
import { STUDIO_TITLE_FORMAT, studioTitlePath } from "../../src/hosted/studio/title.ts";
import { DEPS, acceptStage, makeAll, ownedWorld, sourcesCards, stillsHeldWorld } from "./fixtures/l-prod-world.ts";
import { acceptAudioInputs, audioWorld } from "./fixtures/l-prod-audio-world.ts";
import { audioCatalog, setCaps } from "./fixtures/l-prod-audio-spend.ts";
import { ACCOUNT, ADDRESS, APPROVER, clock } from "./fixtures/produce-flow.ts";

const owner = { kind: "person" as const, accountId: ACCOUNT };
const noGrants = async () => [];

/** Prices and their controls belong to the owner, including in nested future fields. */
function expectMemberHasNoAmounts(value: unknown, path = "view"): void {
  if (typeof value === "string") {
    expect({ path, value }).not.toMatchObject({ value: expect.stringMatching(/\$\s*\d|\bat most\b/i) });
  } else if (Array.isArray(value)) {
    value.forEach((item, index) => expectMemberHasNoAmounts(item, `${path}[${index}]`));
  } else if (value !== null && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) {
      expect(["ceilingMicros", "maximumMicros"]).not.toContain(key);
      if (key === "retry") expect(item === null || typeof item !== "object").toBe(true);
      expectMemberHasNoAmounts(item, `${path}.${key}`);
    }
  }
}

async function invite(db: StateDatabase, role: "approver" | "delegate" = "approver"): Promise<StudioAccess> {
  const email = "approver@example.test", invitationId = "inv_member_no_amounts";
  const production = await db.get<Production>(hostedProductionPath(ACCOUNT, ADDRESS.productionId));
  const version = (production?.state as Record<string, unknown> | undefined)?.["policyVersion"];
  if (typeof version !== "number") throw new Error("policy version missing");
  const path = studioPolicyPath(ACCOUNT, ADDRESS.productionId, version);
  const original = await db.get<StudioPolicySnapshot>(path);
  if (original === null) throw new Error("policy missing");
  const policy = { ...original, memberships: original.memberships.filter((grant) => grant.principal.kind !== "person" || grant.principal.accountId !== APPROVER.accountId) };
  const plan = planStudioInvitation({ address: ADDRESS, owner, ownerEmail: "owner@example.test", email, role, accountId: APPROVER.accountId, invitationId, policy, invitations: [], createdAt: new Date(clock()).toISOString() });
  await db.transaction(async (tx) => {
    tx.set(path, { ...policy, memberships: plan.memberships });
    tx.set(studioInvitationPath(ADDRESS, invitationId), plan.invitation);
    tx.set(studioInvitationIndexPath(ADDRESS), { ids: [invitationId] });
    tx.set(studioMemberIndexPath(APPROVER.accountId), { format: "studio-member-v1", productions: [{ ownerAccountId: ACCOUNT, productionId: ADDRESS.productionId, invitationId, role }] });
    tx.set(studioInviteeIndexPath(email), { format: "studio-invitee-v1", entries: [{ ownerAccountId: ACCOUNT, productionId: ADDRESS.productionId, invitationId }] });
    tx.set(`studioAccounts/${APPROVER.accountId}`, { format: "studio-account-v1", email });
  });
  return studioAccessOf(db, { accountId: APPROVER.accountId, email }, ADDRESS.productionId);
}

function options(release: StudioGateRelease) {
  return { reads: { release, agentGrants: [] }, hasPasskey: true, timeZone: "UTC" };
}

function withImages(rt: StudioRuntime): StudioRuntime {
  if (rt.media === undefined) throw new Error("media unavailable");
  return { ...rt, media: { ...rt.media, store: { ...rt.media.store, stat: async (_address, digest) => ({ digest, bytes: 1, mediaType: "image/png", durationSeconds: null }) } } };
}

test("an invited approver sees a held still without the owner's retry price or control", async () => {
  const { world } = await stillsHeldWorld();
  const access = await invite(world.db);
  const rt = withImages(world.rt);
  const ownerCard = (await sourcesCards({ ...world, rt })).get("SH02");
  expect(ownerCard?.retry?.price.line).toMatch(/Try again starts the still: at most \$/);
  const page = await readScopedStudioStageView(rt, access, "sources", options(world.release), noGrants);
  expectMemberHasNoAmounts(page);
  if (page.made.kind !== "table") throw new Error("Sources table missing");
  const block = page.made.blocks.find((item) => item.type === "stills");
  if (block?.type !== "stills") throw new Error("Sources stills missing");
  const card = block.cards.find((item) => item.shotId === "SH02");
  expect(card).toBeDefined();
  expect(card).not.toHaveProperty("retry");
}, 75_000);

test("an approver sees Accept confirmed independently of Send back", async () => {
  const world = await ownedWorld();
  const access = await invite(world.db);
  await acceptStage(world.db, "references");
  await acceptStage(world.db, "shot-plan");
  await makeAll(world, DEPS);
  const opts = options(world.release);
  const rt = withImages(world.rt);
  const shown = await readStudioStageCallView(rt, ADDRESS, owner, "sources", opts);
  if (shown.startsDigest === undefined) throw new Error("decision has no price");
  await confirmStudioDecisionPrice(rt, ADDRESS, { person: owner, stageId: "sources", call: "accept", choice: null, viewDigest: shown.viewDigest, startsDigest: shown.startsDigest, options: opts });
  const page = await readScopedStudioStageView(rt, access, "sources", opts, noGrants);
  expect(page.call).toMatchObject({
    kind: "decide", accept: { enabled: true },
    note: "Accept: the owner has confirmed the price. Send back: the owner must confirm the price first.",
  });
  expectMemberHasNoAmounts(page);
}, 75_000);

test("a member is told to refetch when the owner confirms a Sources decision price", async () => {
  const world = await ownedWorld();
  const access = await invite(world.db);
  await acceptStage(world.db, "references");
  await acceptStage(world.db, "shot-plan");
  await makeAll(world, DEPS);
  const opts = options(world.release);
  const initialRt = withImages(world.rt);
  const initialOwner = await readStudioStageCallView(initialRt, ADDRESS, owner, "sources", opts);
  if (initialOwner.startsDigest === undefined) throw new Error("decision has no price");
  await confirmStudioDecisionPrice(initialRt, ADDRESS, { person: owner, stageId: "sources", call: "send_back", choice: null, viewDigest: initialOwner.viewDigest, startsDigest: initialOwner.startsDigest, options: opts });
  const live = withStudioLiveFeed(world.db, { clock });
  const rt = withImages({ ...world.rt, db: live });
  const before = await readScopedStudioStageView(rt, access, "sources", opts, noGrants);
  expect(before.call).toMatchObject({ kind: "decide", note: "Accept: the owner must confirm the price first. Send back: the owner has confirmed the price." });
  const cursor = (await readStudioLiveHead(world.db, ADDRESS)).seq;
  const ownerView = await readStudioStageCallView(rt, ADDRESS, owner, "sources", opts);
  if (ownerView.startsDigest === undefined) throw new Error("decision has no price");
  await confirmStudioDecisionPrice(rt, ADDRESS, { person: owner, stageId: "sources", call: "accept", choice: null, viewDigest: ownerView.viewDigest, startsDigest: ownerView.startsDigest, options: opts });
  await live.flushLive();
  const events = studioLiveRead(await readStudioLiveHead(world.db, ADDRESS), cursor, new Set(["sources"]));
  expect(events.events).toHaveLength(1);
  expect(events.events[0]).toMatchObject({ stages: ["sources"], kinds: ["work"] });
  expectMemberHasNoAmounts(events);
  const ownerAfter = await readStudioStageView(rt, ADDRESS, owner, "sources", opts);
  expect(ownerAfter.call).toMatchObject({ kind: "decide", priceConfirmation: { accept: { state: "confirmed" }, sendBack: { state: "confirmed" } } });
  const after = await readScopedStudioStageView(rt, access, "sources", opts, noGrants);
  expect(after.call).toMatchObject({ kind: "decide", note: "The owner has confirmed the price." });
  expect(after.viewDigest).not.toBe(before.viewDigest);
  expectMemberHasNoAmounts(after);
}, 75_000);



for (const stage of ["voice", "score", "sound"] as const) test(`an invited delegate never receives a held ${stage} Make again price`, async () => {
  const base = await audioWorld({ sound: true, decisionBudgets: false });
  const world = { ...base, rt: { ...base.rt, catalog: audioCatalog().entries } };
  await setCaps(world, { "final-voice": 5_000_000, score: 5_000_000, "sound-effect": 5_000_000 });
  await acceptAudioInputs(world, { confirmed: false });
  await world.db.transaction(async (tx) => {
    const policy = await tx.get<StudioPolicySnapshot>(studioPolicyPath(ACCOUNT, ADDRESS.productionId, 1));
    if (!policy) throw new Error("fixture policy missing");
    tx.set(studioPolicyPath(ACCOUNT, ADDRESS.productionId, 1), { ...policy, memberships: policy.memberships.map((grant) => grant.scope === "account" && grant.role === "owner" ? { ...grant, principal: owner } : grant) });
    tx.set(studioTitlePath(ACCOUNT, ADDRESS.productionId), { format: STUDIO_TITLE_FORMAT, title: "Held narration" });
    tx.set(`studioAccounts/${ACCOUNT}`, { format: "studio-account-v1", email: "owner@example.test" });
  });
  const access = await invite(world.db, "delegate");
  const opts = options(world.release);
  const ownerView = await readStudioStageView(world.rt, ADDRESS, owner, stage, opts);
  expect(ownerView.status.line).toMatch(/Make again starts.*at most \$/);
  const member = await readScopedStudioStageView(world.rt, access, stage, opts, noGrants);
  expectMemberHasNoAmounts(member);
}, 75_000);

