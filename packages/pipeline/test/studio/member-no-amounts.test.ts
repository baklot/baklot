import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultClassRoutingRecords } from "../../../core/src/default-class-routing.ts";
import { MemoryGcsStorageDriver } from "../../../core/src/gcs-driver.ts";
import { MODEL_CAPABILITIES, type CatalogEntry } from "../../../core/src/provider-catalog-entry.ts";
import type { StudioGateRelease } from "../../../core/src/studio/gate-release.ts";
import type { StudioPolicySnapshot } from "../../../core/src/studio/policy.ts";
import { hostedCredentialDocumentId } from "../../src/hosted/credential-identity.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { operationClassSettingsPath } from "../../src/hosted/operation-class-settings.ts";
import { hostedProductionPath, type Production, type StateDatabase } from "../../src/hosted/production-state.ts";
import type { ProviderCatalog } from "../../src/hosted/provider-catalog.ts";
import { studioAccessOf, studioInvitationPath, studioMemberIndexPath, type StudioAccess } from "../../src/hosted/studio/access.ts";
import { writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { ensureStudioIndexEntry } from "../../src/hosted/studio/commission.ts";
import { INTENT_UNIT, studioPolicyPath, type StudioRuntime } from "../../src/hosted/studio/contract.ts";
import { recompileStudioPlan, startStudioIntent } from "../../src/hosted/studio/controller.ts";
import { confirmStudioDecisionPrice } from "../../src/hosted/studio/decision-price.ts";
import { studioStageCall } from "../../src/hosted/studio/front-door.ts";
import { planStudioInvitation, studioInvitationIndexPath, studioInviteeIndexPath } from "../../src/hosted/studio/invitations.ts";
import { readStudioLiveHead, studioLiveRead, withStudioLiveFeed } from "../../src/hosted/studio/live-feed.ts";
import { createStudioMediaStore } from "../../src/hosted/studio/media-store.ts";
import { commissionStudioProduction } from "../../src/hosted/studio/production.ts";
import { placeStudioProduction } from "../../src/hosted/studio/projects.ts";
import { readScopedStudioStageView } from "../../src/hosted/studio/scope.ts";
import { readStudioStageCallView, readStudioStageView } from "../../src/hosted/studio/stage-view.ts";
import { STUDIO_CHANGE_SEND_READINESS_FORMAT, studioChangeSendReadinessPath } from "../../src/hosted/studio/change-send-index.ts";
import { STUDIO_TITLE_FORMAT, studioTitlePath } from "../../src/hosted/studio/title.ts";
import { runtimeOver } from "./fixtures/change-harness.ts";
import { withSimulatedHoldWriterCutover } from "./fixtures/hold-cutover-simulation.ts";
import { DEPS, acceptStage, makeAll, ownedWorld, sourcesCards, stillsHeldWorld } from "./fixtures/l-prod-world.ts";
import { acceptAudioInputs, audioWorld } from "./fixtures/l-prod-audio-world.ts";
import { audioCatalog, setCaps } from "./fixtures/l-prod-audio-spend.ts";
import { ACCOUNT, ADDRESS, APPROVER, clock, runGate } from "./fixtures/produce-flow.ts";
import { f3Documents, f3Policy, f3Release } from "./fixtures/produce-production.ts";
import { readStudioCallBudget, studioCallBudgetPath } from "../../src/hosted/studio/call-budget.ts";
import { readStudioLipSyncNeeds } from "../../src/hosted/studio/production-lipsync.ts";
import { readStudioProductionRead } from "../../src/hosted/studio/production-read.ts";
import { advanceStudioProduction } from "../../src/hosted/studio/production-work.ts";
import { recordStudioRights } from "../../src/hosted/studio/rights-ledger.ts";
import { HERO, SPOKEN_LINE, recordHeroVoice, sourcesDecision, speakingWorld, speechVerified } from "./fixtures/l-prod-lipsync-world.ts";

const owner = { kind: "person" as const, accountId: ACCOUNT };
const noGrants = async () => [];
const dirs: string[] = [];
afterEach(async () => { for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }); });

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

const unknown = { unknown: true } as const;
const measured = { kind: "measurement" as const, observedAt: "2026-11-16T00:00:00Z" };
const imageEntry: CatalogEntry = {
  schemaVersion: 1, provider: "fal", model: "fal-ai/flux/dev", name: "Test image", identity: unknown, quoteRate: unknown,
  operationClasses: ["poc-study", "board-study"], capabilities: Object.fromEntries(MODEL_CAPABILITIES.map((key) => [key, { value: true, source: measured }])) as CatalogEntry["capabilities"],
  limits: { durationSeconds: unknown, aspectRatios: unknown, resolutions: unknown, inputBytes: unknown, promptChars: unknown },
  outputHosts: unknown, rate: { requestsPerMinute: unknown, concurrentJobs: unknown }, region: unknown,
  licence: { commercialUse: { value: "allowed", source: measured } }, deprecation: unknown, listPrice: unknown, revision: `sha256:${"2".repeat(64)}`,
};
const imageCatalog: ProviderCatalog = { revision: `sha256:${"3".repeat(64)}`, entries: [imageEntry], entry: (provider, model) => provider === imageEntry.provider && model === imageEntry.model ? imageEntry : undefined, forClass: (operationClass) => imageEntry.operationClasses.includes(operationClass) ? [imageEntry] : [] };

test("an invited approver sees an amount-free Storyboard when a study awaits Make again", async () => {
  const db = new MemoryStateDatabase();
  const now = Date.parse("2026-11-16T12:00:00Z"), studyClock = () => now;
  await commissionStudioProduction(db, { ...ADDRESS, budgetLimitMicros: 100_000, policy: f3Policy(owner), classRouting: defaultClassRoutingRecords({ productionId: ADDRESS.productionId, catalog: imageCatalog.entries }).records }, { clock: studyClock });
  await ensureStudioIndexEntry(db, ACCOUNT, ADDRESS.productionId, new Date(now).toISOString());
  await placeStudioProduction(db, ADDRESS, owner, { client: { projectId: "own" }, part: null }, null, { clock: studyClock });
  for (const doc of f3Documents()) await writeStudioArtifact(db, { lineage: { from: "human_input" }, ...ADDRESS, artifactId: doc.artifactId, type: doc.type, baseRevision: null, content: doc.content, author: owner, origin: "human_edit", summary: "Test production" }, { clock: studyClock });
  await db.transaction(async (tx) => {
    tx.create(studioChangeSendReadinessPath(ADDRESS), { format: STUDIO_CHANGE_SEND_READINESS_FORMAT, sourceRevision: "a".repeat(40), verifiedAt: new Date(now).toISOString(), coverage: { changeSends: true, reviewMedia: true }, evidence: { kind: "post_cutover_create", writerDrain: "member-no-amounts" } });
    tx.create(studioTitlePath(ACCOUNT, ADDRESS.productionId), { format: STUDIO_TITLE_FORMAT, title: "Study price" });
    tx.create(operationClassSettingsPath(ACCOUNT), { schemaVersion: 1, revision: 1, classes: {} });
    tx.create(`providerCredentials/${hostedCredentialDocumentId(ACCOUNT, "fal")}`, { schema: 1, revision: 1, state: "active" });
    tx.create(`studioAccounts/${ACCOUNT}`, { format: "studio-account-v1", email: "owner@example.test" });
  });
  await recompileStudioPlan(db, ADDRESS, { clock: studyClock });
  await startStudioIntent(db, ADDRESS, { clock: studyClock });
  const release = f3Release();
  await runGate(db, release, INTENT_UNIT, "plan", "instrument");
  await runGate(db, release, INTENT_UNIT, "plan", "agent");
  const dir = await mkdtemp(join(tmpdir(), "member-study-"));
  dirs.push(dir);
  const store = createStudioMediaStore({ db, bucket: "member-study", driver: new MemoryGcsStorageDriver(), cacheDir: dir, probe: async () => ({ durationSeconds: 1 }) });
  const rt = withSimulatedHoldWriterCutover({ ...runtimeOver(db, null, studyClock), release, catalog: imageCatalog.entries, media: { store, tool: null, jobs: { start: async () => true }, notify: async () => {} } } as StudioRuntime);
  const opts = options(release);
  const view = await readStudioStageCallView(rt, ADDRESS, owner, "shot-plan", opts);
  await studioStageCall(rt, ADDRESS, { person: owner, stageId: "shot-plan", call: "accept", viewDigest: view.viewDigest, ...(view.startsDigest === undefined ? {} : { startsDigest: view.startsDigest }) }, opts);
  await db.transaction(async (tx) => tx.set(operationClassSettingsPath(ACCOUNT), { schemaVersion: 1, revision: 2, classes: { "board-study": { maxOperationMicroUsd: 1_000 }, "poc-study": { maxOperationMicroUsd: 1_000 }, "model-review": { maxOperationMicroUsd: 1_000 } } }));
  const access = await invite(db);
  const ownerView = await readStudioStageView(rt, ADDRESS, owner, "storyboard", opts);
  expect(ownerView.status.line).toMatch(/Make again starts.*at most \$/);
  const member = await readScopedStudioStageView(rt, access, "storyboard", opts, noGrants);
  expect(member.status.line).toBe("The owner can start this step again.");
  expectMemberHasNoAmounts(member);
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

test("an invited delegate never receives the held lip sync price on Takes", async () => {
  const world = speechVerified(await speakingWorld());
  const { challengeId } = await sourcesDecision(world, "accept");
  await makeAll(world, DEPS);
  await recordHeroVoice(world);
  await recordStudioRights(world.db, ACCOUNT, { kind: "production", productionId: ADDRESS.productionId }, {
    schemaVersion: 1, useId: "hero-voice-grant", kind: "voice", subject: HERO, scope: "production",
    evidenceDigest: `sha256:${"e".repeat(64)}`, terms: { commercialUse: "allowed" },
    recordedBy: owner, recordedAt: new Date(clock() - 1000).toISOString(), status: "active", withdrawnAt: null, withdrawnBy: null, cites: null,
  });
  const budget = await readStudioCallBudget(world.db, ADDRESS, `decision:${challengeId}`);
  if (!budget) throw new Error("the Sources budget is missing");
  await world.db.transaction(async (tx) => tx.set(studioCallBudgetPath(ADDRESS, `decision:${challengeId}`), { ...budget, allowance: [] }));
  let read = await readStudioProductionRead(world.rt, ADDRESS, { release: world.release, agentGrants: [] });
  let needs = await readStudioLipSyncNeeds(world.rt, ADDRESS, read);
  for (let turn = 0; turn < 6 && needs.get("SH02")?.kind !== "due"; turn++) {
    await advanceStudioProduction(world.rt, ADDRESS, { kind: "work_finished" }, DEPS);
    read = await readStudioProductionRead(world.rt, ADDRESS, { release: world.release, agentGrants: [] });
    needs = await readStudioLipSyncNeeds(world.rt, ADDRESS, read);
  }
  if (needs.get("SH02")?.kind !== "due") throw new Error("lip sync is not due");
  const take = read.view.state.artifacts.get("take/SH02/1")!;
  const voice = read.view.state.artifacts.get(`voice-take/${SPOKEN_LINE}/1`)!;
  const rt = {
    ...world.rt, media: {
      store: {
        async stat(_address: unknown, digest: string) {
    return { digest, bytes: 4096, mediaType: digest === take.digest ? "video/mp4" : "audio/wav", durationSeconds: 5 };
        }
      }
    } as never
  };
  expect(voice).toBeDefined();
  const ownerView = await readStudioStageView(rt, ADDRESS, owner, "takes", world.options);
  expect(ownerView.status.line).toMatch(/Make again starts.*lip-sync.*at most \$/);
  const access = await invite(world.db, "delegate");
  const member = await readScopedStudioStageView(rt, access, "takes", world.options, noGrants);
  expectMemberHasNoAmounts(member);
}, 75_000);
