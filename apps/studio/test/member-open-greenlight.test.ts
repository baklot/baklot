import { afterAll, expect, test } from "bun:test";
import { studioAccessOf, studioInvitationWithdrawalPath } from "../../../packages/pipeline/src/hosted/studio/access.ts";
import { ensureStudioIndexEntry, ensureStudioTitle } from "../../../packages/pipeline/src/hosted/studio/commission.ts";
import { audioRecordingFixture, AUDIO_CLOCK, AUDIO_NOW } from "../../../packages/pipeline/test/studio/fixtures/audio-recording.ts";
import { gateReleaseFor } from "../../../packages/pipeline/test/studio/fixtures/synthetic-production.ts";
import { readStudioArtifact } from "../../../packages/pipeline/src/hosted/studio/artifact-store.ts";
import { studioArtifactPointerPath, studioHeadPath, studioReviewHeadPath, studioReviewVersionPath, studioReviewVersionStatePath } from "../../../packages/pipeline/src/hosted/studio/contract.ts";
import { recompileStudioPlan, startStudioIntent } from "../../../packages/pipeline/src/hosted/studio/controller.ts";
import { hostedProductionPath } from "../../../packages/pipeline/src/hosted/production-state.ts";
import { openStudioGreenlightForMember } from "../../../packages/pipeline/src/hosted/studio/greenlight.ts";
import { STUDIO_OPEN_WORK_INDEX_PATH, studioOpenWorkKey, studioOpenWorkMemberPath } from "../../../packages/pipeline/src/hosted/studio/open-work-index.ts";
import { studioReviewNoticePath, studioReviewNoticePendingPath } from "../../../packages/pipeline/src/hosted/studio/review-notice-record.ts";
import { loadStudioReviewState } from "../../../packages/pipeline/src/hosted/studio/review.ts";
import { studioResumeHoldPath } from "../../../packages/pipeline/src/hosted/studio/resume-hold.ts";
import { readStageSourceFence } from "../../../packages/pipeline/src/hosted/studio/stage-calls.ts";
import type { Json, Production, StateDatabase, StateTransaction } from "../../../packages/pipeline/src/hosted/production-state.ts";
import { assertionFor } from "./greenlight-support.ts";
import { greenlightClock, greenlightReadyWorld } from "./greenlight-ready-world.ts";
import { addGeneratedRevision } from "./ledger-support.ts";
import { changedBetween, closeMemberWorlds, prepareCall, recordCall, serveMemberWorld, stagePath, storeOf, viewOf } from "./member-support.ts";
import { send } from "./integration-change-support.ts";

afterAll(closeMemberWorlds);

async function world(role: "approver" | "screener" | "delegate" = "approver") {
  const ready = await greenlightReadyWorld();
  return serveMemberWorld(ready.db, ready.release, { address: ready.address, now: greenlightClock, role });
}

function permittedOpenPaths(address: { accountId: string; productionId: string }, version: number) {
  const { accountId, productionId } = address;
  const key = studioOpenWorkKey(address);
  return [studioReviewHeadPath(accountId, productionId), studioReviewVersionPath(accountId, productionId, version),
  studioReviewVersionStatePath(accountId, productionId, version), studioReviewNoticePath(address, version),
  studioReviewNoticePendingPath(address), `${hostedProductionPath(accountId, productionId)}/live/head`, STUDIO_OPEN_WORK_INDEX_PATH,
  studioOpenWorkMemberPath(key, "entries"), studioOpenWorkMemberPath(key, "revisions")].sort();
}

test("first Storyboard visit opens only its review and notice, exposes the script and records the member's decision", async () => {
  const w = await world();
  const script = await readStudioArtifact(w.db, { ...w.address, artifactId: "script" });
  expect(script).not.toBeNull();
  const before = storeOf(w.db);
  const view = await viewOf(w, w.member, "storyboard");
  expect(view.call.kind, JSON.stringify(view.call)).toBe("decide");
  expect(view.inputs).not.toBe("every");
  if (view.inputs === "every") throw new Error("unexpected inputs");
  expect(view.inputs.map((item) => item.id)).toContain("pages");
  const versions = (await loadStudioReviewState(w.db, w.address)).versions;
  expect(versions).toHaveLength(1);
  const version = versions[0]!.version;
  expect(Object.values(version.eligibleReviewersByRole).flat().some((p) => p.kind === "person" && p.accountId === w.member.accountId)).toBe(true);
  expect(version.workingDocumentsShown).toContainEqual(expect.objectContaining({ artifactId: "script", revision: script!.pointer.revision }));
  expect(changedBetween(before, storeOf(w.db))).toEqual(permittedOpenPaths(w.address, version.version));
  const pages = await send(w.stack, "GET", stagePath(w, "pages"), { cookie: w.member.cookie });
  expect(pages.status, pages.body).toBe(200);
  const after = storeOf(w.db);
  await viewOf(w, w.member, "storyboard");
  expect(changedBetween(after, storeOf(w.db))).toEqual([]);
  const ownerView = await viewOf(w, w.owner, "storyboard");
  expect(ownerView.call.kind).toBe("decide");
  if (ownerView.call.kind !== "decide") throw new Error("owner has no decision");
  expect(ownerView.call.starts).toBeNull();
  expect(ownerView.call.priceConfirmation?.accept).toBeNull();
  const current = await viewOf(w, w.member, "storyboard");
  const prepared = await prepareCall(w, w.member, "storyboard", { viewDigest: current.viewDigest, call: "accept" });
  expect(prepared.status, prepared.body).toBe(200);
  const { challengeId, webAuthnChallenge } = JSON.parse(prepared.body);
  const recorded = await recordCall(w, w.member, "storyboard", challengeId, assertionFor(w.stack, w.memberAuth, webAuthnChallenge));
  expect(recorded.status, recorded.body).toBe(200);
  expect(JSON.parse(recorded.body).decisionIds.length).toBeGreaterThan(0);
});

test("concurrent first visits open exactly one version", async () => {
  const w = await world();
  const before = storeOf(w.db);
  await Promise.all([viewOf(w, w.member, "storyboard"), viewOf(w, w.member, "storyboard")]);
  const versions = (await loadStudioReviewState(w.db, w.address)).versions;
  expect(versions).toHaveLength(1);
  expect(changedBetween(before, storeOf(w.db))).toEqual(permittedOpenPaths(w.address, versions[0]!.version.version));
});

test("a visit that already checked for reuse cannot replace the board another visit just opened", async () => {
  const w = await world();
  const access = await studioAccessOf(w.db, { accountId: w.member.accountId, email: "approver@example.test" }, w.address.productionId);
  const head = studioReviewHeadPath(w.address.accountId, w.address.productionId);
  const hold = studioResumeHoldPath(w.address);
  const before = storeOf(w.db);
  let sawEmpty = false;
  let opened = false;
  const delayed: StateDatabase = {
    listActions: w.db.listActions.bind(w.db),
    transaction: w.db.transaction.bind(w.db),
    async get<V>(path: string) {
      // Interleave at the opening work fence, after reuse but before the opening transaction.
      if (path === hold && sawEmpty && !opened) {
        opened = true;
        await viewOf(w, w.member, "storyboard");
      }
      const value = await w.db.get<V>(path);
      if (path === head && value === null) sawEmpty = true;
      return value;
    },
  };
  await expect(openStudioGreenlightForMember(delayed, w.address, { access, release: w.release }, { clock: greenlightClock }))
    .rejects.toThrow("the greenlight changed before the review opened");
  expect(opened).toBe(true);
  const { versions } = await loadStudioReviewState(w.db, w.address);
  expect(versions).toHaveLength(1);
  expect(changedBetween(before, storeOf(w.db))).toEqual(permittedOpenPaths(w.address, versions[0]!.version.version));
});

test("an edit after the board checks cannot open a review of the new board or expose the script", async () => {
  const w = await world();
  const access = await studioAccessOf(w.db, { accountId: w.member.accountId, email: "approver@example.test" }, w.address.productionId);
  const source = await readStageSourceFence(w.db, w.address);
  const plan = studioArtifactPointerPath(w.address.accountId, w.address.productionId, "production-plan");
  const head = studioReviewHeadPath(w.address.accountId, w.address.productionId);
  let readHead = false;
  let afterEdit: Map<string, string> | undefined;
  const delayed: StateDatabase = {
    listActions: w.db.listActions.bind(w.db),
    transaction: w.db.transaction.bind(w.db),
    async get<V>(path: string) {
      const value = await w.db.get<V>(path);
      if (path === head) readHead = true;
      if (path === plan && readHead && !afterEdit) {
        await addGeneratedRevision(w.db, { ...w.address, now: greenlightClock() });
        afterEdit = storeOf(w.db);
      }
      return value;
    },
  };
  await expect(openStudioGreenlightForMember(delayed, w.address, { access, release: w.release, source }, { clock: greenlightClock }))
    .rejects.toThrow("the greenlight changed before the review opened");
  expect(afterEdit).toBeDefined();
  expect(changedBetween(afterEdit!, storeOf(w.db))).toEqual([]);
  expect((await loadStudioReviewState(w.db, w.address)).versions).toHaveLength(0);
  const pages = await send(w.stack, "GET", stagePath(w, "pages"), { cookie: w.member.cookie });
  expect(pages.status).toBe(404);
});

for (const role of ["screener", "delegate"] as const) {
  test(`${role} and owner visits open nothing`, async () => {
    const w = await world(role);
    const before = storeOf(w.db);
    await viewOf(w, w.owner, "storyboard");
    const member = await send(w.stack, "GET", stagePath(w, "storyboard"), { cookie: w.member.cookie });
    expect(member.status).toBe(role === "screener" ? 404 : 200);
    expect(changedBetween(before, storeOf(w.db))).toEqual([]);
  });
}

test("an unready Storyboard leaves the review unopened", async () => {
  const ready = await greenlightReadyWorld({ ready: false });
  const w = await serveMemberWorld(ready.db, ready.release, { address: ready.address, now: greenlightClock });
  const before = storeOf(w.db);
  const view = await viewOf(w, w.member, "storyboard");
  expect(view.call.kind).toBe("waiting");
  expect(changedBetween(before, storeOf(w.db))).toEqual([]);
  expect((await loadStudioReviewState(w.db, w.address)).versions).toHaveLength(0);
});

test("missing gate evidence leaves the review unopened", async () => {
  const ready = await greenlightReadyWorld({ gates: false });
  const w = await serveMemberWorld(ready.db, ready.release, { address: ready.address, now: greenlightClock });
  const before = storeOf(w.db);
  const view = await viewOf(w, w.member, "storyboard");
  expect(view.call.kind).toBe("waiting");
  expect(changedBetween(before, storeOf(w.db))).toEqual([]);
  expect((await loadStudioReviewState(w.db, w.address)).versions).toHaveLength(0);
});

test("an owner's open note still blocks a member's acceptance", async () => {
  const w = await world();
  const owner = await viewOf(w, w.owner, "storyboard");
  const note = await send(w.stack, "POST", stagePath(w, "storyboard", "/notes"), {
    ...w.owner, json: { viewDigest: owner.viewDigest, body: "Review the framing." },
  });
  expect(note.status, note.body).toBe(200);
  const member = await viewOf(w, w.member, "storyboard");
  if (member.call.kind !== "decide") throw new Error(`the call is not shown: ${JSON.stringify(member.call)}`);
  expect(member.call.accept.enabled).toBe(false);
  const before = storeOf(w.db);
  const refused = await prepareCall(w, w.member, "storyboard", { viewDigest: member.viewDigest, call: "accept" });
  expect(refused.status).not.toBe(200);
  expect(changedBetween(before, storeOf(w.db))).toEqual([]);
});

test("an audio Shot plan visit does not open a picture greenlight", async () => {
  const audio = await audioRecordingFixture();
  try {
    await audio.db.transaction(async (tx) => tx.set(`studioAccounts/${audio.address.accountId}`, { format: "studio-account-v1", email: "owner@example.test" }));
    await ensureStudioTitle(audio.db, audio.address, "A recorded conversation");
    await ensureStudioIndexEntry(audio.db, audio.address.accountId, audio.address.productionId, new Date(AUDIO_NOW).toISOString());
    const compiled = await recompileStudioPlan(audio.db, audio.address, { clock: AUDIO_CLOCK });
    if (compiled.failures.length || compiled.pointer === null) throw new Error(JSON.stringify(compiled.failures));
    // The audio fixture seeds a minimal fake run; replace it with the real intent run for the HTTP projection.
    await audio.db.transaction(async (tx) => {
      const path = hostedProductionPath(audio.address.accountId, audio.address.productionId);
      const production = await tx.get<Production>(path);
      if (!production || typeof production.state !== "object" || production.state === null || Array.isArray(production.state)) throw new Error("missing production");
      const state = { ...production.state as Record<string, Json>, engine: null };
      tx.set(path, { ...production, state });
      tx.delete(studioHeadPath(audio.address.accountId, audio.address.productionId));
    });
    await startStudioIntent(audio.db, audio.address, { clock: AUDIO_CLOCK });
    const w = await serveMemberWorld(audio.db, gateReleaseFor(audio.address.productionId), { address: audio.address, now: AUDIO_CLOCK });
    const before = storeOf(w.db);
    await viewOf(w, w.member, "shot-plan");
    expect(changedBetween(before, storeOf(w.db))).toEqual([]);
    expect((await loadStudioReviewState(w.db, w.address)).versions).toHaveLength(0);
  } finally {
    await audio.close();
  }
});

test("a paused production returns its view without opening a review", async () => {
  const w = await world();
  await w.db.transaction(async (tx) => tx.set(studioResumeHoldPath(w.address), {
    format: "studio-resume-hold-v1", holdId: "047e5e6b-60ab-45cb-a9fb-c643b700c78b", archivedAt: new Date(greenlightClock()).toISOString(),
    archivedBy: { kind: "person", accountId: w.address.accountId }, source: { kind: "pause_act", id: "pause-control" }, state: "held",
  }));
  const before = storeOf(w.db);
  await viewOf(w, w.member, "storyboard");
  expect(changedBetween(before, storeOf(w.db))).toEqual([]);
  expect((await loadStudioReviewState(w.db, w.address)).versions).toHaveLength(0);
});

test("withdrawal after the access check prevents opening a version", async () => {
  const w = await world();
  const access = await studioAccessOf(w.db, { accountId: w.member.accountId, email: "approver@example.test" }, w.address.productionId);
  if (access.authorization.kind !== "member") throw new Error("not a member");
  const withdrawal = studioInvitationWithdrawalPath(w.address, access.authorization.invitationId);
  let revoked = false;
  const intercept: StateDatabase = {
    get: w.db.get.bind(w.db), listActions: w.db.listActions.bind(w.db),
    transaction: async <T>(body: (tx: StateTransaction) => Promise<T>) => {
      let checked = false;
      const result = await w.db.transaction((tx) => body({
        ...tx, get: <V>(path: string) => { if (path === withdrawal) checked = true; return tx.get<V>(path); },
        create: tx.create.bind(tx), set: tx.set.bind(tx), delete: tx.delete.bind(tx),
      }));
      if (checked && !revoked) {
        revoked = true;
        await w.db.transaction(async (tx) => tx.set(withdrawal, { by: { kind: "person", accountId: w.address.accountId }, at: new Date(greenlightClock()).toISOString() }));
      }
      return result;
    },
  };
  const before = storeOf(w.db);
  await expect(openStudioGreenlightForMember(intercept, w.address, { access, release: w.release }, { clock: greenlightClock })).rejects.toMatchObject({ name: "StudioAccessRefused" });
  expect(revoked).toBe(true);
  expect(changedBetween(before, storeOf(w.db))).toEqual([withdrawal]);
  expect((await loadStudioReviewState(w.db, w.address)).versions).toHaveLength(0);
});
