import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import candidateFixture from "../../../contracts/studio/agent-candidate/valid-made.json";
import { ACCOUNT, ADDRESS, opening, person } from "../../../packages/pipeline/test/studio/fixtures/produce-flow.ts";
import { agentCandidateHeadPath, agentCandidatePath } from "../../../packages/pipeline/src/hosted/studio/agent-records.ts";
import { openStudioTakeRound } from "../../../packages/pipeline/src/hosted/studio/controller.ts";
import { studioWebAuthnChallenge } from "../../../packages/pipeline/src/hosted/studio/greenlight.ts";
import { STUDIO_TITLE_FORMAT, studioTitlePath } from "../../../packages/pipeline/src/hosted/studio/title.ts";
import { acceptedWorld } from "../../../packages/pipeline/test/studio/fixtures/l-prod-world.ts";
import { spend } from "../../../packages/pipeline/test/studio/fixtures/l-prod-spend-setup.ts";
import { closeMemberWorlds, changedBetween, counterOf, errorOf, fetchCurrentPlayerMedia, prepareCall, recordCall, serveMemberWorld, storeOf, viewOf, type MemberWorld } from "./member-support.ts";
import { loadStudioReviewState, prepareStudioDecision, readStudioReviewChallenge } from "../../../packages/pipeline/src/hosted/studio/review.ts";
import { assertionFor } from "./greenlight-support.ts";
import { studioDigest, studioReviewHeadPath, studioReviewVersionPath, studioReviewVersionStatePath } from "../../../packages/pipeline/src/hosted/studio/contract.ts";
import { hostedProductionPath } from "../../../packages/pipeline/src/hosted/production-state.ts";
import { STUDIO_OPEN_WORK_INDEX_PATH, studioOpenWorkKey, studioOpenWorkMemberPath } from "../../../packages/pipeline/src/hosted/studio/open-work-index.ts";
import { studioReviewNoticePath } from "../../../packages/pipeline/src/hosted/studio/review-notice-record.ts";
import { studioResumeHoldPath } from "../../../packages/pipeline/src/hosted/studio/resume-hold.ts";
import { studioAccessOf, studioInvitationWithdrawalPath } from "../../../packages/pipeline/src/hosted/studio/access.ts";
import { openStudioCutReviewForMember } from "../../../packages/pipeline/src/hosted/studio/stages/cut-review.ts";
import type { StateDatabase, StateTransaction } from "../../../packages/pipeline/src/hosted/production-state.ts";
import { cutReviewInputs, finishCutReview } from "./cut-review-ready-world.ts";

afterAll(closeMemberWorlds);

async function readyWorld() {
  const fixture = await cutReviewInputs();
  await fixture.db.transaction(async (tx) => {
    tx.set(`studioAccounts/${ACCOUNT}`, { format: "studio-account-v1", email: "owner@example.test" });
    tx.set(studioTitlePath(ACCOUNT, ADDRESS.productionId), { format: STUDIO_TITLE_FORMAT, title: "Cut review" });
  });
  const world = await serveMemberWorld(fixture.db, fixture.release, { address: fixture.address });
  await finishCutReview(world);
  return world;
}

describe("first cut visit", () => {
  let world: MemberWorld;

  // The first world also builds the client bundle. Keep that setup outside the
  // HTTP deadline and scope its test grant here, before the preload's beforeEach.
  beforeAll(async () => {
    world = await spend(readyWorld);
  }, 120_000);

  test("a ready cut opens for the invited approver", () => checkFirstVisit(world), 75000);
});

async function checkFirstVisit(world: MemberWorld) {
  const owner = await viewOf(world, world.owner, "cut-review");
  if (owner.call.kind !== "decide") throw new Error(`owner cut not ready: ${JSON.stringify(owner.call)}`);
  expect(owner.call.starts?.accept ?? null).toBeNull();
  expect(owner.call.priceConfirmation?.accept).toBeNull();
  const beforeOpen = storeOf(world.db);
  const [view, concurrent] = await Promise.all([
    viewOf(world, world.member, "cut-review"),
    viewOf(world, world.member, "cut-review"),
  ]);
  expect(view.call.kind).toBe("decide");
  expect(concurrent.call.kind).toBe("decide");
  const writes = changedBetween(beforeOpen, storeOf(world.db));
  const versions = (await loadStudioReviewState(world.db, world.address)).versions.filter((v) => v.version.stage === "cut");
  expect(versions).toHaveLength(1);
  const version = versions[0]!.version;
  expect(Object.values(version.eligibleReviewersByRole).flat().some((p) => p.kind === "person" && p.accountId === world.member.accountId)).toBe(true);
  const { accountId, productionId } = world.address;
  const key = studioOpenWorkKey(world.address);
  expect(writes).toEqual([
    studioReviewHeadPath(accountId, productionId), studioReviewVersionPath(accountId, productionId, version.version),
    studioReviewVersionStatePath(accountId, productionId, version.version), studioReviewNoticePath(world.address, version.version),
    `${hostedProductionPath(accountId, productionId)}/live/head`,
    STUDIO_OPEN_WORK_INDEX_PATH, studioOpenWorkMemberPath(key, "entries"), studioOpenWorkMemberPath(key, "revisions"),
  ].sort());
  expect(await fetchCurrentPlayerMedia(world, world.member, view)).toEqual([...version.viewingDigests].sort());
  const before = storeOf(world.db);
  await viewOf(world, world.member, "cut-review");
  expect(changedBetween(before, storeOf(world.db))).toEqual([]);
  const prepared = await prepareCall(world, world.member, "cut-review", { viewDigest: view.viewDigest, call: "accept" });
  expect(prepared.status, prepared.body).toBe(200);
  const { challengeId, webAuthnChallenge } = JSON.parse(prepared.body);
  const challenge = await readStudioReviewChallenge(world.db, world.address, challengeId);
  expect(challenge?.challenge.stage).toBe("cut");
  const recorded = await recordCall(world, world.member, "cut-review", challengeId, assertionFor(world.stack, world.memberAuth, webAuthnChallenge));
  expect(recorded.status, recorded.body).toBe(200);
  expect(JSON.parse(recorded.body).decisionIds.length).toBeGreaterThan(0);
}

test("a ready Cut review refuses the same member's signed take challenge before verification", async () => {
  const w = await readyWorld();
  const { db, address, member, memberAuth } = w;
  const actor = person(member.accountId);
  const clock = () => w.stack.deps.clock.now();
  const take = await openStudioTakeRound(db, address, {
    ...opening(w.release), eligibleReviewersByRole: { owner: [person(address.accountId)], approver: [actor] }, shotIds: ["SH02"],
  }, { clock });
  const prepared = await prepareStudioDecision(db, address, {
    actor, version: take.version, vector: [{ shotId: "SH02", decision: "approve" }],
  }, { clock });
  expect(prepared.challenge.stage).toBe("take");
  const response = assertionFor(w.stack, memberAuth, studioWebAuthnChallenge(prepared.challenge));
  expect((await viewOf(w, member, "cut-review")).call.kind).toBe("decide");
  const before = storeOf(db);
  const counter = await counterOf(w, member, memberAuth);
  const refused = await recordCall(w, member, "cut-review", prepared.challengeId, response);
  expect(refused.status, refused.body).toBe(404);
  expect(errorOf(refused)).toBe("not_found");
  expect(await counterOf(w, member, memberAuth)).toBe(counter);
  expect(changedBetween(before, storeOf(db))).toEqual([]);
}, 75000);

for (const change of ["resume", "cut", "sound-edit"] as const) {
  test(`a ${change} change during readiness prevents a stale Cut review opening`, async () => {
    const w = await readyWorld();
    const { db, address } = w;
    const access = await studioAccessOf(db, { accountId: w.member.accountId, email: "approver@example.test" }, address.productionId);
    const stage = change === "resume" ? "cut" : change;
    const head = agentCandidateHeadPath(address, stage);
    let changed = false;
    let afterChange: Map<string, string> | undefined;
    const delayed: StateDatabase = {
      listActions: db.listActions.bind(db),
      transaction: db.transaction.bind(db),
      async get<V>(path: string) {
        const value = await db.get<V>(path);
        if (path !== head || changed) return value;
        changed = true;
        if (change === "resume") {
          const holdId = "047e5e6b-60ab-45cb-a9fb-c643b700c78b";
          const actor = person(address.accountId);
          const at = new Date(w.stack.deps.clock.now()).toISOString();
          const hold = { format: "studio-resume-hold-v1", holdId, archivedAt: at, archivedBy: actor, source: { kind: "pause_act", id: "pause-control" } };
          await db.transaction(async (tx) => tx.set(studioResumeHoldPath(address), { ...hold, state: "held" }));
          await db.transaction(async (tx) => tx.set(studioResumeHoldPath(address), {
            ...hold, state: "released", release: { previewDigest: studioDigest({ preview: holdId }), at, by: actor }, wake: "done",
          }));
        } else {
          const candidate = {
            ...candidateFixture, productionId: address.productionId, stageId: stage,
            role: stage === "cut" ? "editor" : "sound-reviewer",
            documents: (stage === "cut" ? ["timeline", "sound-edit"] : ["sound-edit"]).map((artifactId) => ({ ...candidateFixture.documents[0]!, artifactId })),
          };
          await db.transaction(async (tx) => {
            tx.set(agentCandidatePath(address, candidate.candidateId), candidate);
            tx.set(head, { schemaVersion: 1, format: "studio-agent-candidate-head-v1", candidateId: candidate.candidateId });
          });
        }
        afterChange = storeOf(db);
        return value;
      },
    };
    const rt = { ...w.stack.composition().runtime, db: delayed };
    const opening = openStudioCutReviewForMember(rt, address, access, w.release);
    if (change === "resume") await expect(opening).rejects.toThrow("work_epoch_changed");
    else await expect(opening).rejects.toMatchObject({ code: "not_ready" });
    expect(changed).toBe(true);
    expect(changedBetween(afterChange!, storeOf(db))).toEqual([]);
    expect((await loadStudioReviewState(db, address)).versions.some(({ version }) => version.stage === "cut")).toBe(false);
  }, 75000);
}

test("paused cut visits leave the review unchanged", async () => {
  const world = await readyWorld();
  await world.db.transaction(async (tx) => tx.set(studioResumeHoldPath(world.address), {
    format: "studio-resume-hold-v1", holdId: "047e5e6b-60ab-45cb-a9fb-c643b700c78b",
    archivedAt: new Date(world.stack.deps.clock.now()).toISOString(),
    archivedBy: { kind: "person", accountId: world.address.accountId }, source: { kind: "pause_act", id: "pause-control" }, state: "held",
  }));
  const before = storeOf(world.db);
  await viewOf(world, world.member, "cut-review");
  expect(changedBetween(before, storeOf(world.db))).toEqual([]);
  expect((await loadStudioReviewState(world.db, world.address)).versions.filter((v) => v.version.stage === "cut")).toHaveLength(0);
}, 75000);

test("revocation after access resolution refuses a cut opening", async () => {
  const world = await readyWorld();
  const access = await studioAccessOf(world.db, { accountId: world.member.accountId, email: "approver@example.test" }, world.address.productionId);
  if (access.authorization.kind !== "member") throw new Error("not a member");
  const withdrawal = studioInvitationWithdrawalPath(world.address, access.authorization.invitationId);
  let revoked = false;
  const db: StateDatabase = {
    get: world.db.get.bind(world.db), listActions: world.db.listActions.bind(world.db),
    transaction: async <T>(body: (tx: StateTransaction) => Promise<T>) => {
      let checked = false;
      const result = await world.db.transaction((tx) => body({
        ...tx, get: <V>(path: string) => { if (path === withdrawal) checked = true; return tx.get<V>(path); },
        create: tx.create.bind(tx), set: tx.set.bind(tx), delete: tx.delete.bind(tx),
      }));
      if (checked && !revoked) {
        revoked = true;
        await world.db.transaction(async (tx) => tx.set(withdrawal, { by: { kind: "person", accountId: world.address.accountId }, at: new Date(world.stack.deps.clock.now()).toISOString() }));
      }
      return result;
    },
  };
  const rt = { ...world.stack.composition().runtime, db };
  await expect(openStudioCutReviewForMember(rt, world.address, access, world.release)).rejects.toMatchObject({ name: "StudioAccessRefused" });
  expect(revoked).toBe(true);
  expect((await loadStudioReviewState(world.db, world.address)).versions.filter((v) => v.version.stage === "cut")).toHaveLength(0);
}, 75000);

test("an approver visiting an unready cut does not open a review", async () => {
  const base = await acceptedWorld({ ownerAccountId: ACCOUNT });
  await base.db.transaction(async (tx) => {
    tx.set(`studioAccounts/${ACCOUNT}`, { format: "studio-account-v1", email: "owner@example.test" });
    tx.set(studioTitlePath(ACCOUNT, ADDRESS.productionId), { format: STUDIO_TITLE_FORMAT, title: "Cut review" });
  });
  const world = await serveMemberWorld(base.db, base.release, { address: ADDRESS });
  const before = storeOf(world.db);
  const view = await viewOf(world, world.member, "cut-review");
  expect(view.call.kind).not.toBe("decide");
  expect(changedBetween(before, storeOf(world.db))).toEqual([]);
});
