import { setAgentExecutor } from "../../src/hosted/studio/agent-executor.ts";
import { studioCallStartsDetailed } from "../../src/hosted/studio/starts.ts";
import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type { StudioPolicySnapshot } from "../../../core/src/studio/policy.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { hostedProductionPath, ProductionRepository, type Json, type Production, type StateDatabase, type StateTransaction } from "../../src/hosted/production-state.ts";
import { StudioAccessRefused, studioAccessOf, studioInvitationPath, studioInvitationWithdrawalPath, studioMemberIndexPath } from "../../src/hosted/studio/access.ts";
import { readStudioArtifact, writeStudioArtifact, type StudioArtifactWrite } from "../../src/hosted/studio/artifact-store.ts";
import { ensureStudioIndexEntry, ensureStudioTitle } from "../../src/hosted/studio/commission.ts";
import { INTENT_UNIT, studioDigest, studioPolicyPath, studioReviewHeadPath } from "../../src/hosted/studio/contract.ts";
import { enqueueStudioGateAction, finishStudioGateAction, recompileStudioPlan, startStudioIntent } from "../../src/hosted/studio/controller.ts";
import { fenceStudioWorkDatabase } from "../../src/hosted/studio/controller-core.ts";
import { confirmStudioDecisionPrice, studioDecisionPricePath } from "../../src/hosted/studio/decision-price.ts";
import { readStudioStageCallView } from "../../src/hosted/studio/stage-view.ts";
import { studioPinStageNote, studioPrepareStageDecision } from "../../src/hosted/studio/front-door.ts";
import { memberFencedDatabase } from "../../src/hosted/studio/member-fence.ts";
import { prepareStudioGreenlight, readStudioGreenlightView } from "../../src/hosted/studio/greenlight.ts";
import { inviteToStudioProduction, planStudioInvitation, studioInvitationIndexPath, studioInviteeIndexPath, withdrawStudioInvitation } from "../../src/hosted/studio/invitations.ts";
import { identityPath } from "../../../../apps/studio/server/identity.ts";
import { loadStudioReviewState, openStudioReviewVersion, prepareStudioDecision } from "../../src/hosted/studio/review.ts";
import { readStudioWorkFence, studioResumeHoldPath } from "../../src/hosted/studio/resume-hold.ts";
import { readScopedStudioStageView } from "../../src/hosted/studio/scope.ts";
import { seedStudioStarter } from "../../src/hosted/studio/starter.ts";
import { addGeneratedRevision } from "../../../../apps/studio/test/ledger-support.ts";
import { acceptStage } from "./fixtures/l-prod-world.ts";
import { runtimeWithFixedReadiness } from "./fixtures/readiness-port.ts";
import { gateReleaseFor } from "./fixtures/synthetic-production.ts";
import { hostedActionPath, type Action } from "../../src/hosted/production-state.ts";
import { STUDIO_GATE_ACTION_KIND } from "../../src/hosted/studio/kind.ts";
import { armStudioActionAfterWork, readStudioAfterWork } from "../../src/hosted/studio/work-index.ts";

const NOW = Date.UTC(2026, 10, 23, 12);
const clock = () => NOW;
const accountId = "epoch-pinned-owner";
const address = { accountId, productionId: "epoch-pinned-film" };
const owner = { kind: "person" as const, accountId };
const OWNER_EMAIL = "epoch-pinned-owner@example.com";
const MEMBER_ACCOUNT = "epoch-pinned-member";
const MEMBER_EMAIL = "epoch-pinned-member@example.com";
const INVITATION = "inv_epoch_pinned_member";
const noGrants = async () => [];

/** A studio production with its starter, compiled plan and index entry. Its work fence has no hold history: epoch null. */
async function studioWorld(): Promise<MemoryStateDatabase> {
  const db = new MemoryStateDatabase();
  await seedStudioStarter(db, address, owner, { clock });
  await ensureStudioTitle(db, address, "Epoch pinned writes");
  await ensureStudioIndexEntry(db, accountId, address.productionId, new Date(NOW).toISOString());
  const compiled = await recompileStudioPlan(db, address, { clock });
  if (compiled.failures.length > 0 || compiled.pointer === null) throw new Error(JSON.stringify(compiled.failures));
  return db;
}

/** A pause followed by its owner's resume. The released hold keeps its id, so the epoch moves to that id. */
async function pauseAndResume(db: StateDatabase): Promise<void> {
  const holdId = randomUUID();
  const archivedAt = new Date(NOW).toISOString();
  const archivedBy = { kind: "person", accountId };
  const source = { kind: "pause_act", id: "pause-control" };
  await db.transaction(async (tx) => {
    tx.set(studioResumeHoldPath(address), { format: "studio-resume-hold-v1", holdId, archivedAt, archivedBy, source, state: "held" });
  });
  await db.transaction(async (tx) => {
    tx.set(studioResumeHoldPath(address), {
      format: "studio-resume-hold-v1", holdId, archivedAt, archivedBy, source, state: "released",
      release: { previewDigest: studioDigest({ preview: holdId }), at: archivedAt, by: archivedBy }, wake: "done",
    } as Json);
  });
}

/** Counts every write a transaction makes, so a refusal can be shown to have written nothing. */
function countingWrites(db: StateDatabase): { readonly db: StateDatabase; readonly writes: string[] } {
  const writes: string[] = [];
  return {
    writes,
    db: {
      get: <T>(path: string) => db.get<T>(path),
      listActions: (account, production) => db.listActions(account, production),
      transaction: <T>(body: (tx: StateTransaction) => Promise<T>) => db.transaction((tx) => body({
        get: <V>(path: string) => tx.get<V>(path),
        create: (path, value) => { writes.push(path); tx.create(path, value); },
        set: (path, value) => { writes.push(path); tx.set(path, value); },
        delete: (path) => { writes.push(path); tx.delete(path); },
      })),
    },
  };
}

/**
 * A database that revokes the member's invitation right after the `after`-th transaction that checks the member's access
 * has committed. Nothing else is interleaved: the next transaction a prepare opens already sees the withdrawal.
 */
function revokingAfterCheck(db: StateDatabase, after: number): { readonly db: StateDatabase; readonly revoked: () => boolean } {
  const withdrawal = studioInvitationWithdrawalPath(address, INVITATION);
  let checks = 0;
  let revoked = false;
  return {
    revoked: () => revoked,
    db: {
      get: <T>(path: string) => db.get<T>(path),
      listActions: (account, production) => db.listActions(account, production),
      transaction: async <T>(body: (tx: StateTransaction) => Promise<T>) => {
        let checked = false;
        const result = await db.transaction((tx) => body({
          get: <V>(path: string) => { if (path === withdrawal) checked = true; return tx.get<V>(path); },
          create: (path, value) => tx.create(path, value),
          set: (path, value) => tx.set(path, value),
          delete: (path) => tx.delete(path),
        }));
        if (checked && !revoked) {
          checks += 1;
          if (checks === after) {
            revoked = true;
            await db.transaction(async (tx) => { tx.set(withdrawal, { by: owner, at: new Date(NOW).toISOString() }); });
          }
        }
        return result;
      },
    },
  };
}

/**
 * Pauses and resumes the production at the second read of its resume hold. The first read is the epoch read of a greenlight,
 * so the second comes after that read and before the greenlight's review opens. The pause moves the epoch in between.
 */
function pausingAtSecondHoldRead(db: MemoryStateDatabase): { readonly db: StateDatabase; readonly paused: () => boolean } {
  const holdPath = studioResumeHoldPath(address);
  let reads = 0;
  let paused = false;
  return {
    paused: () => paused,
    db: {
      get: async <T>(path: string) => {
        if (path === holdPath) {
          reads += 1;
          if (reads === 2) {
            paused = true;
            await pauseAndResume(db);
          }
        }
        return db.get<T>(path);
      },
      listActions: (account, production) => db.listActions(account, production),
      transaction: <T>(body: (tx: StateTransaction) => Promise<T>) => db.transaction<T>(body),
    },
  };
}

/** A studio production whose plan and board gates have passed, so its greenlight has evidence. Its work fence has no hold history. */
async function passedGatesWorld() {
  const db = await studioWorld();
  const release = gateReleaseFor(address.productionId);
  await addGeneratedRevision(db, { ...address, now: NOW });
  await startStudioIntent(db, address, { clock });
  for (const [gate, authority] of [["plan", "instrument"], ["plan", "agent"], ["board", "instrument"]] as const) {
    const queued = await enqueueStudioGateAction(db, address, { unit: INTENT_UNIT, gate, authority }, { clock, maxClockSkewMs: 1000, release });
    const lease = await new ProductionRepository(db, accountId, { maxClockSkewMs: 1000, clock }).claim(address.productionId, queued.action.id, queued.production.revision, "runner", `claim-${queued.action.id}`, 60000);
    if (lease === null) throw new Error("gate fixture could not claim action");
    await finishStudioGateAction(db, address, { lease, expectedRevision: queued.production.revision, outcome: { result: "pass", evidenceId: queued.action.id, instrumentAvailable: true, detail: "control fixture" } }, { clock, maxClockSkewMs: 1000 });
  }
  return { db, release };
}

/** A ready greenlight for an owner, with a member approver invited to it. The member's access and view are read through the real paths. */
async function memberWorld() {
  const { db, release } = await passedGatesWorld();
  await acceptStage(db, "references", release, address, owner);
  await acceptStage(db, "shot-plan", release, address, owner);
  const production = await db.get<Production>(hostedProductionPath(accountId, address.productionId));
  const policyVersion = (production?.state as Record<string, unknown> | undefined)?.["policyVersion"];
  if (typeof policyVersion !== "number") throw new Error("policy version is missing");
  const policyPath = studioPolicyPath(accountId, address.productionId, policyVersion);
  const policy = await db.get<StudioPolicySnapshot>(policyPath);
  if (policy === null) throw new Error("policy is missing");
  const plan = planStudioInvitation({
    address, owner, ownerEmail: OWNER_EMAIL, email: MEMBER_EMAIL, role: "approver", accountId: MEMBER_ACCOUNT,
    policy, invitationId: INVITATION, invitations: [], createdAt: new Date(NOW).toISOString(),
  });
  await db.transaction(async (tx) => {
    tx.set(policyPath, { ...policy, memberships: plan.memberships });
    tx.set(studioInvitationPath(address, INVITATION), plan.invitation);
    tx.set(studioInvitationIndexPath(address), { ids: [INVITATION] });
    tx.set(studioMemberIndexPath(MEMBER_ACCOUNT), {
      format: "studio-member-v1", productions: [{ ownerAccountId: accountId, productionId: address.productionId, invitationId: INVITATION, role: "approver" }],
    });
    tx.set(studioInviteeIndexPath(MEMBER_EMAIL), { format: "studio-invitee-v1", entries: [{ ownerAccountId: accountId, productionId: address.productionId, invitationId: INVITATION }] });
    tx.set(`studioAccounts/${accountId}`, { format: "studio-account-v1", email: OWNER_EMAIL });
    tx.set(`studioAccounts/${MEMBER_ACCOUNT}`, { format: "studio-account-v1", email: MEMBER_EMAIL });
  });
  const options = { reads: { release, agentGrants: [] }, hasPasskey: true, timeZone: "UTC" };
  const rt = { ...runtimeWithFixedReadiness({ db, clock, leaseMs: 60_000, maxClockSkewMs: 1000, isProven: () => false, interpreter: null }), release };
  const greenlight = await readStudioGreenlightView(db, address, release);
  if (!greenlight.ok) throw new Error(`greenlight fixture is not ready: ${JSON.stringify(greenlight.reasons)}`);
  // The owner opens the greenlight version first. The member's prepare then reuses it, so its challenge write is the first write after the revocation.
  await prepareStudioGreenlight(db, address, { actor: owner, release, viewingDigest: greenlight.digest }, { clock });
  const access = await studioAccessOf(db, { accountId: MEMBER_ACCOUNT, email: MEMBER_EMAIL }, address.productionId);
  const view = await readScopedStudioStageView(rt, access, "storyboard", options, noGrants);
  const input = {
    person: { kind: "person" as const, accountId: MEMBER_ACCOUNT }, stageId: "storyboard" as const, call: "accept" as const,
    viewDigest: view.viewDigest, access, ownerAgentGrants: noGrants,
  };
  return { db, rt, options, input };
}

describe("epoch-pinned writes", () => {
  test("C1: a write from a caller that began under an earlier epoch is refused after a pause and resume", async () => {
    const db = await studioWorld();
    const callerEpoch = (await readStudioWorkFence(db, address)).epoch;
    expect(callerEpoch).toBeNull();
    await pauseAndResume(db);
    const current = await readStudioWorkFence(db, address);
    expect(current.state).toBe("active");
    expect(current.epoch).not.toBe(callerEpoch);

    const constraints = await readStudioArtifact(db, { ...address, artifactId: "constraints" });
    if (constraints === null || constraints.content === null) throw new Error("starter constraints missing");
    const base = constraints.pointer.revision;
    const write: StudioArtifactWrite = {
      ...address, artifactId: "constraints", type: "constraints", baseRevision: base,
      lineage: { from: "human_input" },
      content: constraints.content, author: owner, origin: "human_edit", summary: "Limits",
    };
    await expect(writeStudioArtifact(db, write, { clock, expectedEpoch: callerEpoch })).rejects.toMatchObject({ name: "StudioWorkStopped" });
    expect((await readStudioArtifact(db, { ...address, artifactId: "constraints" }))?.pointer.revision).toBe(base);

    // The same write under the current epoch is accepted, so the refusal above is the epoch's doing.
    await writeStudioArtifact(db, write, { clock, expectedEpoch: current.epoch });
    expect((await readStudioArtifact(db, { ...address, artifactId: "constraints" }))?.pointer.revision).toBe(base + 1);
  });

  test("C3: a review decision prepared under an earlier epoch writes no challenge after a pause and resume", async () => {
    const db = await studioWorld();
    const production = await db.get<Production>(hostedProductionPath(accountId, address.productionId));
    if (production === null) throw new Error("production is missing");
    const binding = {
      artifactDigest: studioDigest("reviewed artifact"), inputDigest: studioDigest("reviewed input"),
      rubricDigest: studioDigest("reviewed rubric"), configDigest: studioDigest("reviewed config"),
      controlDigest: studioDigest("reviewed control"), implementationDigest: studioDigest("reviewed implementation"),
    };
    const version = await openStudioReviewVersion(db, address, {
      stage: "board", subject: { kind: "production" }, binding, eligibleReviewersByRole: { owner: [owner] },
      viewingDigests: [], workingDocumentsShown: [], openedAtProductionRevision: production.revision,
    }, { clock });
    const callerEpoch = (await readStudioWorkFence(db, address)).epoch;
    await pauseAndResume(db);
    const input = { actor: owner, version: version.version, decision: { value: "approve" as const } };

    const observed = countingWrites(db);
    await expect(prepareStudioDecision(observed.db, address, input, { clock, expectedEpoch: callerEpoch }))
      .rejects.toMatchObject({ name: "StudioWorkStopped" });
    expect(observed.writes).toEqual([]);

    // Under the current epoch the same decision prepares, so the refusal is the epoch's doing.
    const current = await readStudioWorkFence(db, address);
    const prepared = await prepareStudioDecision(db, address, input, { clock, expectedEpoch: current.epoch });
    expect(prepared.challengeId).toStartWith("challenge-");
  });

  test("G1: a greenlight prepared without an epoch opens its review under the epoch it read first; a hold before the open refuses it and writes no review", async () => {
    const { db, release } = await passedGatesWorld();
    const view = await readStudioGreenlightView(db, address, release);
    if (!view.ok) throw new Error(`greenlight fixture is not ready: ${JSON.stringify(view.reasons)}`);
    // The second hold read comes after the greenlight's epoch read and before its review opens.
    const holds = pausingAtSecondHoldRead(db);
    await expect(prepareStudioGreenlight(holds.db, address, { actor: owner, release, viewingDigest: view.digest }, { clock }))
      .rejects.toMatchObject({ name: "StudioWorkStopped" });
    expect(holds.paused()).toBe(true);
    expect((await loadStudioReviewState(db, address)).versions).toEqual([]);

    // Under the current epoch the same greenlight prepares, so the refusal is the epoch's doing.
    const current = await readStudioGreenlightView(db, address, release);
    if (!current.ok) throw new Error(`greenlight is not ready after the hold: ${JSON.stringify(current.reasons)}`);
    const prepared = await prepareStudioGreenlight(db, address, { actor: owner, release, viewingDigest: current.digest }, { clock });
    expect(prepared.challengeId).toStartWith("challenge-");
  });

  test("a replacement invitation cannot prepare from the previous invitation's page", async () => {
    const { db, rt, options, input } = await memberWorld();
    const original = await readScopedStudioStageView(rt, input.access, "storyboard", options, noGrants);
    await db.transaction(async (tx) => {
      tx.create(identityPath(MEMBER_EMAIL), { format: "studio-identity-v1", accountId: MEMBER_ACCOUNT, email: MEMBER_EMAIL, createdAt: NOW });
    });
    await withdrawStudioInvitation(rt, address, { by: owner, invitationId: INVITATION });
    await inviteToStudioProduction({ db, clock: () => NOW + 1 }, address, {
      owner, email: MEMBER_EMAIL, role: "approver", mintAccount: async () => MEMBER_ACCOUNT,
    });
    const access = await studioAccessOf(db, { accountId: MEMBER_ACCOUNT, email: MEMBER_EMAIL }, address.productionId);
    const fresh = await readScopedStudioStageView(rt, access, "storyboard", options, noGrants);
    expect(fresh).toEqual({ ...original, viewDigest: fresh.viewDigest });
    const observed = countingWrites(db);
    await expect(studioPrepareStageDecision({ ...rt, db: observed.db }, address, { ...input, access }, options))
      .rejects.toMatchObject({ code: "view_changed" });
    expect(observed.writes).toEqual([]);
  });

  test("a review uses the instant of a note, not the reader's local date", async () => {
    const { rt, options, input } = await memberWorld();
    const page = await readStudioStageCallView(rt, address, owner, "storyboard", options);
    await studioPinStageNote(rt, address, { person: owner, stageId: "storyboard", viewDigest: page.viewDigest, body: "Check the ending.", expectedEpoch: null }, options);
    const utc = await readScopedStudioStageView(rt, input.access, "storyboard", options, noGrants);
    const localOptions = { ...options, timeZone: "Pacific/Auckland" };
    const local = await readScopedStudioStageView(rt, input.access, "storyboard", localOptions, noGrants);
    expect(local.notes[0]!.when).not.toBe(utc.notes[0]!.when);
    expect(local.viewDigest).toBe(utc.viewDigest);
    // A change of time zone still reaches the price check. This owner hasn't funded Send back.
    await expect(studioPrepareStageDecision(rt, address, { ...input, call: "send_back", viewDigest: utc.viewDigest }, localOptions))
      .rejects.toMatchObject({ code: "price_unconfirmed" });
  });

  test("a member without a passkey cannot prepare either disabled action", async () => {
    const { db, rt, options, input } = await memberWorld();
    const disabled = { ...options, hasPasskey: false };
    const view = await readScopedStudioStageView(rt, input.access, "storyboard", disabled, noGrants);
    expect(view.call).toMatchObject({ kind: "decide", accept: { enabled: false }, sendBack: { enabled: false } });
    const observed = countingWrites(db);
    for (const call of ["accept", "send_back"] as const) {
      await expect(studioPrepareStageDecision({ ...rt, db: observed.db }, address, { ...input, call, viewDigest: view.viewDigest }, disabled))
        .rejects.toMatchObject({ code: "not_open" });
    }
    expect(observed.writes).toEqual([]);
  });

  test.each(["accept", "send_back"] as const)("a note added after the member read stops %s before a challenge is written", async (call) => {
    const { db, rt, options, input } = await memberWorld();
    const addNote = async (body: string) => {
      const view = await readStudioStageCallView(rt, address, owner, "storyboard", options);
      await studioPinStageNote(rt, address, { person: owner, stageId: "storyboard", viewDigest: view.viewDigest, body, expectedEpoch: null }, options);
    };
    if (call === "send_back") await addNote("Shown before the decision.");
    const shown = await readScopedStudioStageView(rt, input.access, "storyboard", options, noGrants);
    const withdrawal = studioInvitationWithdrawalPath(address, INVITATION);
    const head = studioReviewHeadPath(accountId, address.productionId);
    let added = false;
    const observed = countingWrites({
      get: db.get.bind(db), listActions: db.listActions.bind(db),
      transaction: async <T>(body: (tx: StateTransaction) => Promise<T>) => {
        const reads = new Set<string>();
        const result = await db.transaction((tx) => body({
          get: <V>(path: string) => { reads.add(path); return tx.get<V>(path); },
          create: tx.create.bind(tx), set: tx.set.bind(tx), delete: tx.delete.bind(tx),
        }));
        // The final scoped read verifies both membership and the review head.
        if (!added && reads.has(withdrawal) && reads.has(head)) {
          added = true;
          await addNote("Added in the owner's tab.");
        }
        return result;
      },
    });
    await expect(studioPrepareStageDecision({ ...rt, db: observed.db }, address, { ...input, call, viewDigest: shown.viewDigest }, options))
      .rejects.toMatchObject({ code: "view_changed" });
    expect(added).toBe(true);
    expect(observed.writes).toEqual([]);
  });

  test.each(["UTC", "Pacific/Auckland"])("a member can prepare Greenlight in %s from a UTC review", async (timeZone) => {
    const world = await memberWorld();
    const prepared = await studioPrepareStageDecision(world.rt, address, world.input, { ...world.options, timeZone });
    expect(prepared.challengeId).toStartWith("challenge-");
  });

  test("P1: a pause that commits after the challenge is written and before its price is recorded refuses the prepare and leaves no price record under the production", async () => {
    const world = await memberWorld();
    const written: string[] = [];
    let paused = false;
    const wrapped: StateDatabase = {
      get: <T>(path: string) => world.db.get<T>(path),
      listActions: (account, production) => world.db.listActions(account, production),
      transaction: async <T>(body: (tx: StateTransaction) => Promise<T>) => {
        const mine: string[] = [];
        const result = await world.db.transaction((tx) => body({
          get: <V>(path: string) => tx.get<V>(path),
          create: (path, value) => { mine.push(path); tx.create(path, value); },
          set: (path, value) => { mine.push(path); tx.set(path, value); },
          delete: (path) => { mine.push(path); tx.delete(path); },
        }));
        written.push(...mine);
        // The challenge has just committed: the owner's pause (and resume) lands before anything else the prepare writes.
        if (!paused && mine.some((path) => path.includes("/reviewChallenges/") || path.includes("/challenges/"))) { paused = true; await pauseAndResume(world.db); }
        return result;
      },
    };
    const outcome = await studioPrepareStageDecision({ ...world.rt, db: wrapped }, address, world.input, world.options).then(() => "prepared", (error: unknown) => error);
    expect(paused).toBe(true);
    expect(outcome).toMatchObject({ name: "StudioWorkStopped" });
    expect(written.filter((path) => path.includes("/priceFences/"))).toEqual([]);
  });

  test("P2: an approver is refused a greenlight whose only new work is a hosted read of something the owner wrote, which no call price counts", async () => {
    const world = await memberWorld();
    await setAgentExecutor(world.rt, address, { person: owner, executor: "studio", expectedRevision: 0 });
    const detail = await studioCallStartsDetailed(world.rt, address, "storyboard");
    expect(detail?.ceilings.accept ?? null).toBeNull();
    expect(detail?.startsPaidWork.accept).toBe(true);
    const memberView = await readScopedStudioStageView(world.rt, world.input.access, "storyboard", world.options, noGrants);
    const outcome = await studioPrepareStageDecision(world.rt, address, { ...world.input, viewDigest: memberView.viewDigest }, world.options).then(() => "prepared", (error: unknown) => error);
    expect(outcome).toMatchObject({ code: "price_unconfirmed", message: "This decision starts paid work with no price shown. The owner must confirm the price." });
    const ownerView = await readStudioStageCallView(world.rt, address, owner, "storyboard", world.options);
    await expect(confirmStudioDecisionPrice(world.rt, address, {
      person: owner, stageId: "storyboard", call: "accept", choice: null,
      viewDigest: ownerView.viewDigest, startsDigest: ownerView.startsDigest ?? "", options: world.options,
    })).rejects.toMatchObject({ code: "not_eligible" });
    expect(await world.db.get(studioDecisionPricePath(address, "storyboard", "accept"))).toBeNull();
  });

  test("C2: a member revoked after the prepare's access check writes no challenge", async () => {
    const world = await memberWorld();
    // Three committed membership checks come before the challenge write: the member view's, the outside check's and greenlight's own.
    // The revocation lands after the third, so the write is the next thing the member's prepare does.
    const window = revokingAfterCheck(world.db, 3);
    const observed = countingWrites(window.db);
    const outcome = await studioPrepareStageDecision({ ...world.rt, db: observed.db }, address, world.input, world.options)
      .then(() => "prepared", (error: unknown) => error);
    expect(window.revoked()).toBe(true);
    expect(outcome).toBeInstanceOf(StudioAccessRefused);
    expect(observed.writes).toEqual([]);
  });
  test("W1: arming after-work for a caller that began under an earlier epoch is refused after a pause and resume", async () => {
    const db = await studioWorld();
    const rt = { db, clock, leaseMs: 60_000, maxClockSkewMs: 1_000 };
    const base = {
      productionId: address.productionId, kind: STUDIO_GATE_ACTION_KIND, paid: false, payload: {}, status: "succeeded" as const, epoch: 1,
      owner: null, claimId: null, expiresAtMs: null, createdAtMs: NOW, updatedAtMs: NOW, result: null,
    };
    const admitted: Action = { ...base, id: "w1-admitted", fingerprint: "w1-admitted" };
    const refused: Action = { ...base, id: "w1-refused", fingerprint: "w1-refused" };
    await db.transaction(async (tx) => {
      tx.create(hostedActionPath(accountId, admitted.id), admitted);
      tx.create(hostedActionPath(accountId, refused.id), refused);
    });
    const callerEpoch = (await readStudioWorkFence(db, address)).epoch;
    expect(callerEpoch).toBeNull();
    // Before any hold the same caller arms its obligation: the fixture is admitted, so the refusal below is the epoch's doing.
    await armStudioActionAfterWork(rt, address, admitted.id, NOW + 10_000, async () => { }, callerEpoch);
    expect((await readStudioAfterWork(db, address))?.obligations[admitted.id]).toBeDefined();

    await pauseAndResume(db);
    await expect(armStudioActionAfterWork(rt, address, refused.id, NOW + 10_000, async () => { }, callerEpoch))
      .rejects.toMatchObject({ name: "StudioWorkStopped" });
    expect((await readStudioAfterWork(db, address))?.obligations[refused.id]).toBeUndefined();
  });

  describe("memberFencedDatabase", () => {
    test("a current member's transaction body runs", async () => {
      const world = await memberWorld();
      const fenced = await fenceStudioWorkDatabase(world.db, address);
      let ran = false;
      const value = await memberFencedDatabase(fenced.db, world.input.access).transaction(async () => {
        ran = true;
        return 7;
      });
      expect(value).toBe(7);
      expect(ran).toBe(true);
    });

    test("a member revoked before the transaction is refused and its body never runs", async () => {
      const world = await memberWorld();
      await world.db.transaction(async (tx) => {
        tx.set(studioInvitationWithdrawalPath(address, INVITATION), { by: owner, at: new Date(NOW).toISOString() });
      });
      const fenced = await fenceStudioWorkDatabase(world.db, address);
      let ran = false;
      await expect(memberFencedDatabase(fenced.db, world.input.access).transaction(async () => {
        ran = true;
        return 7;
      })).rejects.toBeInstanceOf(StudioAccessRefused);
      expect(ran).toBe(false);
    });

    test("a non-member access is refused and its transaction body never runs", async () => {
      const world = await memberWorld();
      const fenced = await fenceStudioWorkDatabase(world.db, address);
      const ownerView = { ...world.input.access, viewer: { kind: "owner" as const } };
      let ran = false;
      await expect(memberFencedDatabase(fenced.db, ownerView).transaction(async () => {
        ran = true;
        return 7;
      })).rejects.toBeInstanceOf(StudioAccessRefused);
      expect(ran).toBe(false);
    });
  });
});
