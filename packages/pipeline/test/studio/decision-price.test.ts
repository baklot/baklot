import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import type { StudioPolicySnapshot } from "../../../core/src/studio/policy.ts";
import { operationClassSettingsPath } from "../../src/hosted/operation-class-settings.ts";
import { hostedActionPath, hostedProductionPath, type Action, type Production, type StateDatabase, type StateTransaction } from "../../src/hosted/production-state.ts";
import { loadProviderCatalog } from "../../src/hosted/provider-catalog.ts";
import { studioAccessOf, studioInvitationPath, studioMemberIndexPath, type StudioAccess } from "../../src/hosted/studio/access.ts";
import { setAgentExecutor } from "../../src/hosted/studio/agent-executor.ts";
import { readStudioCallBudget, studioCallBudgetId } from "../../src/hosted/studio/call-budget.ts";
import { INTENT_UNIT, studioDigest, studioPolicyPath, studioReviewConsumedPath } from "../../src/hosted/studio/contract.ts";
import { openStudioIntentReview, openStudioStillRound } from "../../src/hosted/studio/controller.ts";
import { confirmStudioDecisionPrice, readStudioDecisionPrice, studioDecisionPricePath } from "../../src/hosted/studio/decision-price.ts";
import { studioEscalationChoices, studioEscalationConsentPath } from "../../src/hosted/studio/escalation.ts";
import { studioPinStageNote, studioPrepareStageDecision, studioRecordStageDecision } from "../../src/hosted/studio/front-door.ts";
import { planStudioInvitation, studioInvitationIndexPath, studioInviteeIndexPath } from "../../src/hosted/studio/invitations.ts";
import { studioPriceFencePath } from "../../src/hosted/studio/price-fence.ts";
import { advanceStudioProduction } from "../../src/hosted/studio/production-work.ts";
import { readScopedStudioStageView } from "../../src/hosted/studio/scope.ts";
import { openStudioScreening } from "../../src/hosted/studio/screening.ts";
import { readStudioStageCallView, readStudioStageView } from "../../src/hosted/studio/stage-view.ts";
import { studioCallStartsDetailed } from "../../src/hosted/studio/starts.ts";
import { STUDIO_TITLE_FORMAT, studioTitlePath } from "../../src/hosted/studio/title.ts";
import { ACCOUNT, ADDRESS, APPROVER, CREDENTIAL, OPTIONS, RoutedTransport, SCREENER, clock, decide, latestVersion, opening, runGate, runtimeOf, seedWorld, verifier } from "./fixtures/produce-flow.ts";
import { DEPS, WORK, acceptStage, makeAll, ownedWorld, payloadOf, runAction, spend, studioRuntime, variedStills, type World } from "./fixtures/l-prod-world.ts";
import { F3_SHOT_IDS } from "./fixtures/produce-production.ts";

const owner = { kind: "person" as const, accountId: ACCOUNT };
const ownerEmail = "owner@example.test";
const noGrants = async () => [];

/** Attach a real invitation to one of F3's existing reviewers. */
async function inviteReviewer(db: StateDatabase, role: "approver" | "screener"): Promise<StudioAccess> {
  const actor = role === "approver" ? APPROVER : SCREENER;
  const memberEmail = `${role}@example.test`;
  const invitationId = `inv_decision_price_${role}`;
  const production = await db.get<Production>(hostedProductionPath(ACCOUNT, ADDRESS.productionId));
  const version = (production?.state as Record<string, unknown> | undefined)?.["policyVersion"];
  if (typeof version !== "number") throw new Error("policy version missing");
  const path = studioPolicyPath(ACCOUNT, ADDRESS.productionId, version);
  const original = await db.get<StudioPolicySnapshot>(path);
  if (original === null) throw new Error("policy missing");
  const policy = { ...original, memberships: original.memberships.filter((grant) => grant.principal.kind !== "person" || grant.principal.accountId !== actor.accountId) };
  const plan = planStudioInvitation({ address: ADDRESS, owner, ownerEmail, email: memberEmail, role, accountId: actor.accountId, invitationId, policy, invitations: [], createdAt: new Date(clock()).toISOString() });
  await db.transaction(async (tx) => {
    tx.set(path, { ...policy, memberships: plan.memberships });
    tx.set(studioInvitationPath(ADDRESS, invitationId), plan.invitation);
    tx.set(studioInvitationIndexPath(ADDRESS), { ids: [invitationId] });
    tx.set(studioMemberIndexPath(actor.accountId), { format: "studio-member-v1", productions: [{ ownerAccountId: ACCOUNT, productionId: ADDRESS.productionId, invitationId, role }] });
    tx.set(studioInviteeIndexPath(memberEmail), { format: "studio-invitee-v1", entries: [{ ownerAccountId: ACCOUNT, productionId: ADDRESS.productionId, invitationId }] });
    tx.set(`studioAccounts/${actor.accountId}`, { format: "studio-account-v1", email: memberEmail });
  });
  return studioAccessOf(db, { accountId: actor.accountId, email: memberEmail }, ADDRESS.productionId);
}

type SourcesWorld = World & { readonly access: StudioAccess; readonly options: { readonly reads: { readonly release: World["release"]; readonly agentGrants: readonly never[] }; readonly hasPasskey: true; readonly timeZone: "UTC" } };

/** An actual still round, with earlier setup work funded separately from the decision being tested. */
async function sourcesWorld(): Promise<SourcesWorld> {
  const world = await ownedWorld();
  const access = await inviteReviewer(world.db, "approver");
  await acceptStage(world.db, "references");
  await acceptStage(world.db, "shot-plan");
  const made = await makeAll(world, DEPS);
  expect(made.filter((item) => item.artifact === "shot-still")).toHaveLength(4);
  const media = world.rt.media!;
  const rt = { ...world.rt, media: { ...media, store: { ...media.store, stat: async (_address: unknown, digest: string) => ({ digest, bytes: 1, mediaType: "image/png", durationSeconds: null }) } } };
  return { ...world, rt, access, options: { reads: { release: world.release, agentGrants: [] }, hasPasskey: true, timeZone: "UTC" } };
}

async function memberView(world: SourcesWorld) {
  return readScopedStudioStageView(world.rt, world.access, "sources", world.options, noGrants);
}
async function ownerView(world: SourcesWorld) {
  return readStudioStageCallView(world.rt, ADDRESS, owner, "sources", world.options);
}
async function confirm(world: SourcesWorld, call: "accept" | "send_back" = "accept") {
  const view = await ownerView(world);
  if (view.startsDigest === undefined) throw new Error("the decision has no starts digest");
  return confirmStudioDecisionPrice(world.rt, ADDRESS, { person: owner, stageId: "sources", call, choice: null, viewDigest: view.viewDigest, startsDigest: view.startsDigest, options: world.options });
}
async function prepare(world: SourcesWorld, call: "accept" | "send_back" = "accept") {
  const view = await memberView(world);
  return studioPrepareStageDecision(world.rt, ADDRESS, { person: APPROVER, stageId: "sources", call, viewDigest: view.viewDigest, access: world.access, ownerAgentGrants: noGrants }, world.options);
}
async function record(world: SourcesWorld, challengeId: string) {
  return studioRecordStageDecision(world.rt, ADDRESS, { person: APPROVER, stageId: "sources", challengeId, response: { challengeId, credentialId: CREDENTIAL }, access: world.access }, { verifier });
}

function observed(db: StateDatabase): { db: StateDatabase; writes: string[] } {
  const writes: string[] = [];
  return {
    writes, db: {
      get: db.get.bind(db), listActions: db.listActions.bind(db),
      transaction: <T>(body: (tx: StateTransaction) => Promise<T>) => db.transaction((tx) => body({
        get: tx.get.bind(tx), create: (path, value) => { writes.push(path); tx.create(path, value); },
        set: (path, value) => { writes.push(path); tx.set(path, value); }, delete: (path) => { writes.push(path); tx.delete(path); },
      })),
    }
  };
}

describe("owner prices for member decisions", () => {
  test("Sources refuses an approver before confirmation without writing a challenge; confirmation is spent by one decision", async () => {
    const world = await sourcesWorld();
    const detail = await studioCallStartsDetailed(world.rt, ADDRESS, "sources");
    expect(detail?.startsPaidWork.accept).toBe(true);
    expect(typeof detail?.ceilings.accept).toBe("number");
    const trace = observed(world.db);
    await expect(prepare({ ...world, rt: { ...world.rt, db: trace.db } })).rejects.toMatchObject({ code: "price_unconfirmed" });
    expect(trace.writes.filter((path) => path.includes("/reviewChallenges/"))).toEqual([]);
    expect(await readStudioDecisionPrice(world.db, ADDRESS, "sources", "accept")).toBeNull();

    const confirmed = await confirm(world);
    const prepared = await prepare(world);
    const result = await record(world, prepared.challengeId);
    expect(result.decisionIds.length).toBeGreaterThan(0);
    expect(await readStudioCallBudget(world.db, ADDRESS, studioCallBudgetId("decision", prepared.challengeId))).toMatchObject({ ceilingMicros: confirmed.ceilingMicros });
    expect(await readStudioDecisionPrice(world.db, ADDRESS, "sources", "accept")).toBeNull();
    await openStudioStillRound(world.db, ADDRESS, { ...opening(world.release, owner), shotIds: ["SH02"] }, OPTIONS);
    expect((await studioCallStartsDetailed(world.rt, ADDRESS, "sources"))?.startsPaidWork.accept).toBe(true);
    await expect(prepare(world)).rejects.toMatchObject({ code: "price_unconfirmed" });
  });

  test("a missing owner record at recording is refused rather than treated as confirmed", async () => {
    const world = await sourcesWorld();
    await confirm(world);
    const challenge = await prepare(world);
    await world.db.transaction(async (tx) => { tx.delete(studioDecisionPricePath(ADDRESS, "sources", "accept")); });
    await expect(prepare(world)).rejects.toMatchObject({ code: "price_unconfirmed" });
    await expect(record(world, challenge.challengeId)).rejects.toMatchObject({ code: "price_unconfirmed" });
    expect(await readStudioCallBudget(world.db, ADDRESS, studioCallBudgetId("decision", challenge.challengeId))).toBeNull();
    expect(await world.db.get(studioReviewConsumedPath(ACCOUNT, ADDRESS.productionId, challenge.challengeId))).toBeNull();
  });

  test("a challenge prepared before confirmation cannot acquire authority retroactively", async () => {
    const world = await sourcesWorld();
    await confirm(world);
    const challenge = await prepare(world);
    const path = studioPriceFencePath(ADDRESS, challenge.challengeId);
    const stored = await world.db.get<Record<string, unknown>>(path);
    if (stored === null) throw new Error("prepared price missing");
    const { consumes: _oldBinding, ...legacy } = stored;
    await world.db.transaction(async (tx) => { tx.set(path, legacy); tx.delete(studioDecisionPricePath(ADDRESS, "sources", "accept")); });
    await confirm(world);
    await expect(record(world, challenge.challengeId)).rejects.toMatchObject({ code: "price_unconfirmed" });
    expect(await readStudioCallBudget(world.db, ADDRESS, studioCallBudgetId("decision", challenge.challengeId))).toBeNull();
    expect(await readStudioDecisionPrice(world.db, ADDRESS, "sources", "accept")).not.toBeNull();
  });

  test.each([0, 1])("one confirmation cannot record two already-prepared decisions, order %i", async (first) => {
    const world = await sourcesWorld();
    await confirm(world);
    const later = { ...world, rt: { ...world.rt, clock: () => clock() + 1 } };
    const challenges = [{ challenge: await prepare(world), world }, { challenge: await prepare(later), world: later }];
    expect(challenges[0]!.challenge.challengeId).not.toBe(challenges[1]!.challenge.challengeId);
    const winner = challenges[first]!;
    const loser = challenges[1 - first]!;
    expect((await record(winner.world, winner.challenge.challengeId)).decisionIds.length).toBeGreaterThan(0);
    await expect(record(loser.world, loser.challenge.challengeId)).rejects.toMatchObject({ code: "view_changed" });
    expect(await readStudioDecisionPrice(world.db, ADDRESS, "sources", "accept")).toBeNull();
    expect(await readStudioCallBudget(world.db, ADDRESS, studioCallBudgetId("decision", winner.challenge.challengeId))).not.toBeNull();
    expect(await readStudioCallBudget(world.db, ADDRESS, studioCallBudgetId("decision", loser.challenge.challengeId))).toBeNull();
  });

  test("the member sees no amounts while the owner sees needed and confirmed states", async () => {
    const world = await sourcesWorld();
    const ownerBefore = await readStudioStageView(world.rt, ADDRESS, owner, "sources", world.options);
    expect(ownerBefore.call).toMatchObject({ kind: "decide", priceConfirmation: { accept: { state: "needed" } } });
    expect(JSON.stringify(ownerBefore)).toMatch(/\$\d/);
    const before = await memberView(world);
    expect(JSON.stringify(before)).not.toMatch(/\$\s*\d|ceilingMicros/);
    await confirm(world);
    const ownerAfter = await readStudioStageView(world.rt, ADDRESS, owner, "sources", world.options);
    expect(ownerAfter.call).toMatchObject({ kind: "decide", priceConfirmation: { accept: { state: "confirmed" } } });
    expect(JSON.stringify(await memberView(world))).not.toMatch(/\$\s*\d|ceilingMicros/);
  });

  test("an owner cannot confirm an unbounded decision", async () => {
    const { db, release } = await seedWorld({ ownerAccountId: ACCOUNT });
    await db.transaction(async (tx) => {
      tx.set(`studioAccounts/${ACCOUNT}`, { format: "studio-account-v1", email: ownerEmail });
      tx.set(studioTitlePath(ACCOUNT, ADDRESS.productionId), { format: STUDIO_TITLE_FORMAT, title: "Unbounded decision" });
    });
    const rt = studioRuntime(db, release);
    await setAgentExecutor(rt, ADDRESS, { person: owner, executor: "studio", expectedRevision: 0 });
    const detail = await studioCallStartsDetailed(rt, ADDRESS, "sources");
    expect(detail?.ceilings.accept).toBe("unbounded");
    const options = { reads: { release, agentGrants: [] }, hasPasskey: true, timeZone: "UTC" };
    const view = await readStudioStageCallView(rt, ADDRESS, owner, "sources", options);
    await expect(confirmStudioDecisionPrice(rt, ADDRESS, { person: owner, stageId: "sources", call: "accept", choice: null, viewDigest: view.viewDigest, startsDigest: view.startsDigest ?? "", options })).rejects.toMatchObject({ code: "not_eligible" });
    expect(await readStudioDecisionPrice(db, ADDRESS, "sources", "accept")).toBeNull();
  });

  test("a moved cap invalidates the old price and a held price cannot be confirmed", async () => {
    const world = await sourcesWorld();
    const confirmed = await confirm(world);
    const shown = await memberView(world);
    const prepared = await prepare(world);
    await world.db.transaction(async (tx) => { tx.set(operationClassSettingsPath(ACCOUNT), { schemaVersion: 1, revision: 2, classes: { "shot-still": { maxOperationMicroUsd: 1_000_000 }, "shot-video": { maxOperationMicroUsd: 10_000 } } }); });
    const trace = observed(world.db);
    await expect(studioPrepareStageDecision({ ...world.rt, db: trace.db }, ADDRESS, {
      person: APPROVER, stageId: "sources", call: "accept", viewDigest: shown.viewDigest, access: world.access, ownerAgentGrants: noGrants,
    }, world.options)).rejects.toMatchObject({ code: "view_changed" });
    expect(trace.writes).toEqual([]);
    expect((await memberView(world)).call).toMatchObject({ note: "The owner must confirm the price first." });
    await expect(record(world, prepared.challengeId)).rejects.toMatchObject({ code: "price_changed" });
    expect(await readStudioCallBudget(world.db, ADDRESS, studioCallBudgetId("decision", prepared.challengeId))).toBeNull();
    await world.db.transaction(async (tx) => { tx.set(operationClassSettingsPath(ACCOUNT), { schemaVersion: 1, revision: 3, classes: { "shot-still": { maxOperationMicroUsd: 1_000_000 } } }); });
    await expect(confirm(world)).rejects.toMatchObject({ code: "not_eligible" });
    expect(await readStudioDecisionPrice(world.db, ADDRESS, "sources", "accept")).toMatchObject({ ceilingMicros: confirmed.ceilingMicros });
  });

  test("replacing a confirmed ceiling requires a fresh member page even when both prices say confirmed", async () => {
    const world = await sourcesWorld();
    const initial = await confirm(world);
    const shown = await memberView(world);
    await world.db.transaction(async (tx) => {
      tx.set(operationClassSettingsPath(ACCOUNT), {
        schemaVersion: 1, revision: 2, classes: {
          "shot-still": { maxOperationMicroUsd: 1_000_000 }, "shot-video": { maxOperationMicroUsd: 10_000 },
        }
      });
    });
    const replacement = await confirm(world);
    expect(replacement.ceilingMicros).not.toBe(initial.ceilingMicros);
    const fresh = await memberView(world);
    expect(fresh).toEqual({ ...shown, viewDigest: fresh.viewDigest });
    const trace = observed(world.db);
    await expect(studioPrepareStageDecision({ ...world.rt, db: trace.db }, ADDRESS, {
      person: APPROVER, stageId: "sources", call: "accept", viewDigest: shown.viewDigest, access: world.access, ownerAgentGrants: noGrants,
    }, world.options)).rejects.toMatchObject({ code: "view_changed" });
    expect(trace.writes).toEqual([]);
    const prepared = await prepare(world);
    await record(world, prepared.challengeId);
    expect(await readStudioCallBudget(world.db, ADDRESS, studioCallBudgetId("decision", prepared.challengeId)))
      .toMatchObject({ ceilingMicros: replacement.ceilingMicros });
  });

  test("a newly pinned shot changes what Send back starts, invalidating the owner's earlier confirmation", async () => {
    const world = await sourcesWorld();
    const pin = async (shotId: string) => {
      const view = await readStudioStageView(world.rt, ADDRESS, owner, "sources", world.options);
      const block = view.made.kind === "table" ? view.made.blocks.find((item) => item.type === "stills") : undefined;
      const still = block?.type === "stills" ? block.cards.find((card) => card.shotId === shotId)?.still : null;
      if (still === null || still === undefined) throw new Error(`the ${shotId} still is not visible`);
      return studioPinStageNote(world.rt, ADDRESS, {
        person: owner, stageId: "sources", viewDigest: view.viewDigest, body: `Revise ${shotId}.`,
        anchor: { kind: "object", objectId: shotId, digest: still.digest }, expectedEpoch: null,
      }, world.options);
    };
    await pin("SH02");
    await expect(prepare(world, "send_back")).rejects.toMatchObject({ code: "price_unconfirmed" });
    await confirm(world, "send_back");
    const old = await readStudioDecisionPrice(world.db, ADDRESS, "sources", "send_back");
    expect(old).not.toBeNull();
    await pin("SH03");
    const current = await studioCallStartsDetailed(world.rt, ADDRESS, "sources");
    expect(current?.whatDigest?.sendBack).not.toBe(old?.whatDigest);
    await expect(prepare(world, "send_back")).rejects.toMatchObject({ code: "price_unconfirmed" });
  });

  test("a second note on the same shot requires a new Send back confirmation", async () => {
    const world = await sourcesWorld();
    const ownerPage = await readStudioStageView(world.rt, ADDRESS, owner, "sources", world.options);
    const block = ownerPage.made.kind === "table" ? ownerPage.made.blocks.find((item) => item.type === "stills") : undefined;
    const still = block?.type === "stills" ? block.cards.find((card) => card.shotId === "SH02")?.still : null;
    if (!still) throw new Error("SH02 still missing");
    const anchor = { kind: "object" as const, objectId: "SH02", digest: still.digest };
    await studioPinStageNote(world.rt, ADDRESS, { person: owner, stageId: "sources", viewDigest: ownerPage.viewDigest, body: "Change the light.", anchor, expectedEpoch: null }, world.options);
    await confirm(world, "send_back");
    const old = await readStudioDecisionPrice(world.db, ADDRESS, "sources", "send_back");
    const member = await memberView(world);
    await studioPinStageNote(world.rt, ADDRESS, { person: APPROVER, stageId: "sources", viewDigest: member.viewDigest, body: "Change the expression too.", anchor, expectedEpoch: null, access: world.access, ownerAgentGrants: noGrants }, world.options);
    const refreshed = await readStudioStageView(world.rt, ADDRESS, owner, "sources", world.options);
    expect(refreshed.call).toMatchObject({ kind: "decide", priceConfirmation: { sendBack: { state: "needed" } } });
    expect((await studioCallStartsDetailed(world.rt, ADDRESS, "sources"))?.whatDigest?.sendBack).not.toBe(old?.whatDigest);
    await expect(prepare(world, "send_back")).rejects.toMatchObject({ code: "price_unconfirmed" });
  });

  test("a screener records only after confirmation and the stills use that decision budget", async () => {
    const { db, release } = await seedWorld({ ownerAccountId: ACCOUNT });
    await db.transaction(async (tx) => {
      tx.set(`studioAccounts/${ACCOUNT}`, { format: "studio-account-v1", email: ownerEmail });
      tx.set(studioTitlePath(ACCOUNT, ADDRESS.productionId), { format: STUDIO_TITLE_FORMAT, title: "Screening price" });
    });
    const access = await inviteReviewer(db, "screener");
    const sourceBytes = Buffer.from(JSON.stringify({
      schemaVersion: 1, productionId: ADDRESS.productionId, stageId: "animatic", version: 1, label: "Version 1", title: "The animatic", rate: 30, frames: 90,
      programs: [{ key: "DEFAULT_MEDIA", digest: studioDigest("program"), mediaType: "video/mp4" }], tracks: [], markers: [], joins: null,
    }));
    const sourceDigest = `sha256:${createHash("sha256").update(sourceBytes).digest("hex")}`;
    const base = studioRuntime(db, release);
    const media = base.media!;
    const rt = {
      ...base, media: {
        ...media, store: {
          ...media.store,
          stat: async (_address: unknown, digest: string) => digest === sourceDigest ? { digest, bytes: sourceBytes.length, mediaType: "application/json", durationSeconds: null } : null,
          readRange: async (_address: unknown, digest: string, range: { start: number; end: number }) => digest === sourceDigest ? sourceBytes.subarray(range.start, range.end + 1) : null,
        }
      }
    };
    const options = { reads: { release, agentGrants: [] }, hasPasskey: true, timeZone: "UTC" };
    for (const [gate, authority] of [["plan", "instrument"], ["plan", "agent"], ["board", "instrument"], ["animatic", "instrument"], ["greenlight", "instrument"]] as const) {
      await runGate(db, release, INTENT_UNIT, gate, authority);
    }
    const board = await openStudioIntentReview(db, ADDRESS, "board", opening(release, owner), OPTIONS);
    await decide(db, release, APPROVER, board.version, { decision: { value: "approve" } });
    await runGate(db, release, INTENT_UNIT, "screening", "instrument");
    await acceptStage(db, "references");
    const id = `rm_${createHash("sha256").update(`review-h264-v1\n${sourceDigest}`).digest("hex").slice(0, 40)}`;
    const root = `${hostedProductionPath(ACCOUNT, ADDRESS.productionId)}/reviewMedia/${id}`;
    const at = new Date(clock()).toISOString();
    await db.transaction(async (tx) => {
      tx.set(`${hostedProductionPath(ACCOUNT, ADDRESS.productionId)}/reviewMediaIndex/animatic/versions/${String(1).padStart(20, "0")}`, { schemaVersion: 1, id });
      tx.set(root, { schemaVersion: 1, id, productionId: ADDRESS.productionId, stageId: "animatic", version: 1, sourceDigest, profile: "review-h264-v1", requestedAt: at, requestedBy: owner });
      tx.set(`${root}/state/current`, {
        schemaVersion: 1, state: "finished", attempt: 1, runner: null, leaseUntil: null, updatedAt: at, failure: null,
        outputs: { rate: 30, frames: 90, timeline: { digest: studioDigest("timeline"), bytes: 100 }, proxies: [{ key: "DEFAULT_MEDIA", digest: studioDigest("copy"), mediaType: "video/mp4", bytes: 100, frames: 90, width: 320, height: 180, audio: true, keyframeInterval: 15, bFrames: 0, moovFirst: true }], windows: [], tool: { name: "ffmpeg", version: "fixture" }, preview: null, strip: null },
      });
    });
    await openStudioScreening(rt, ADDRESS);
    const decideScreening = async () => {
      const shown = await readScopedStudioStageView(rt, access, "screening", options, noGrants);
      return studioPrepareStageDecision(rt, ADDRESS, { person: SCREENER, stageId: "screening", call: "accept", viewDigest: shown.viewDigest, access, ownerAgentGrants: noGrants }, options);
    };
    expect((await studioCallStartsDetailed(rt, ADDRESS, "screening"))?.startsPaidWork.accept).toBe(true);
    await expect(decideScreening()).rejects.toMatchObject({ code: "price_unconfirmed" });
    const view = await readStudioStageCallView(rt, ADDRESS, owner, "screening", options);
    if (view.startsDigest === undefined) throw new Error("screening has no starts digest");
    const confirmed = await confirmStudioDecisionPrice(rt, ADDRESS, { person: owner, stageId: "screening", call: "accept", choice: null, viewDigest: view.viewDigest, startsDigest: view.startsDigest, options });
    const prepared = await decideScreening();
    const result = await studioRecordStageDecision(rt, ADDRESS, { person: SCREENER, stageId: "screening", challengeId: prepared.challengeId, response: { challengeId: prepared.challengeId, credentialId: CREDENTIAL }, access }, { verifier });
    const budgetId = studioCallBudgetId("decision", prepared.challengeId);
    expect(await readStudioCallBudget(db, ADDRESS, budgetId)).toMatchObject({ ceilingMicros: confirmed.ceilingMicros });
    const runtime = runtimeOf(release, spend, new RoutedTransport(spend, variedStills()));
    let found = false;
    for (let turn = 0; turn < 12 && !found; turn += 1) {
      const stepped = await advanceStudioProduction(rt, ADDRESS, turn === 0 ? { kind: "decision", stageId: "screening", decisionIds: result.decisionIds } : WORK, DEPS);
      for (const id of stepped.enqueued) {
        const action = await db.get<Action>(hostedActionPath(ACCOUNT, id));
        const payload = await payloadOf(db, id);
        if (payload.shotId === "SH02") { expect(action?.spendBudgetId).toBe(budgetId); found = true; }
        expect((await runAction(db, runtime, id)).outcome.outcome).toBe("result");
      }
    }
    expect(found).toBe(true);
  });

  test("an escalation choose records the chosen option's signed maximum, not the send-back price", async () => {
    const world = await sourcesWorld();
    await decide(world.db, world.release, APPROVER, await latestVersion(world.db), { vector: F3_SHOT_IDS.map((shotId) => shotId === "SH03" ? { shotId, decision: "reject" as const, reason: "The hand is wrong." } : { shotId, decision: "approve" as const }) });
    await makeAll(world, DEPS);
    await decide(world.db, world.release, APPROVER, await latestVersion(world.db), { vector: [{ shotId: "SH03", decision: "reject", reason: "The light is wrong." }] });
    const identity = (id: string) => ({ value: { id, name: id }, source: { kind: "price_index" as const, observedAt: "2026-11-11" } });
    const rt = { ...world.rt, catalog: loadProviderCatalog().entries.map((entry) => ({ ...entry, identity: "value" in entry.identity ? entry.identity : identity(`${entry.provider}:${entry.model}`) })) };
    const view = await readStudioStageCallView(rt, ADDRESS, owner, "shot-review", world.options);
    const offered = await studioEscalationChoices(rt, ADDRESS, "SH03", world.options.reads);
    const model = offered.find((choice) => choice.id.startsWith("model:atlasCloud/") && choice.enabled && choice.maximumMicros !== null);
    if (model === undefined || model.maximumMicros === null) throw new Error("a priced escalation option is not offered");
    expect(view.startsCeilings?.sendBack ?? null).not.toBe(model.maximumMicros);
    const prepared = await studioPrepareStageDecision(rt, ADDRESS, { person: owner, stageId: "shot-review", call: "choose", choice: model.id, viewDigest: view.viewDigest }, world.options);
    expect(await world.db.get(studioEscalationConsentPath(ADDRESS, prepared.challengeId))).toMatchObject({ maximumMicros: model.maximumMicros });
    await studioRecordStageDecision(rt, ADDRESS, { person: owner, stageId: "shot-review", challengeId: prepared.challengeId, response: { challengeId: prepared.challengeId, credentialId: CREDENTIAL } }, { verifier });
    expect(await readStudioCallBudget(world.db, ADDRESS, studioCallBudgetId("decision", prepared.challengeId))).toMatchObject({ ceilingMicros: model.maximumMicros });
  });
});
