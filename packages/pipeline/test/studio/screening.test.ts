import { fixedAgentReadiness } from "./fixtures/readiness-port.ts";
import { createHash } from "node:crypto";
import { describe, expect, test } from "bun:test";
import type { Principal } from "../../../core/src/studio/common.ts";
import type { StageNoteAnchor } from "../../../core/src/studio/stage-note.ts";
import { hostedArtifactPath, hostedArtifactProductionGrantPath } from "../../src/hosted/artifact-grants.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { hostedProductionPath, type StateDatabase } from "../../src/hosted/production-state.ts";
import { studioAccessOf } from "../../src/hosted/studio/access.ts";
import { readStudioArtifact, writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { studioDigest, studioPolicyPath, studioReviewConsumedPath, type StudioAssertionVerifier, type StudioPerson, type StudioRuntime } from "../../src/hosted/studio/contract.ts";
import { loadStudioBindingState, openStudioIntentReview } from "../../src/hosted/studio/controller.ts";
import { studioArtifactInputDigest } from "../../src/hosted/studio/graph.ts";
import { inviteToStudioProduction } from "../../src/hosted/studio/invitations.ts";
import { writeIdentity } from "../../../../apps/studio/server/identity.ts";
import { STUDIO_STAGE_NOTE_HEAD_FORMAT } from "../../src/hosted/studio/kind.ts";
import type { StudioMediaRuntime } from "../../src/hosted/studio/media-ports.ts";
import { readStudioPolicy } from "../../src/hosted/studio/production.ts";
import { loadStudioReviewState, type StudioDecisionWritePreparation } from "../../src/hosted/studio/review.ts";
import { openStudioScreening, SCREENING_ROUND } from "../../src/hosted/studio/screening.ts";
import { studioRoundRosterChanged } from "../../src/hosted/studio/rounds.ts";
import { assertStudioMemberDecisionCurrent, readScopedStudioStageView } from "../../src/hosted/studio/scope.ts";
import { loadStudioStageRegistry } from "../../src/hosted/studio/stage-registry.ts";
import { studioStageNotePath, studioStageNotesHeadPath, type StudioStageNotesHead } from "../../src/hosted/studio/stage-calls.ts";
import { STUDIO_STAGE_MODULES } from "../../src/hosted/studio/stages/index.ts";
import { STUDIO_TITLE_FORMAT, studioTitlePath } from "../../src/hosted/studio/title.ts";
import type { StudioReads } from "../../src/hosted/studio/views.ts";
import { F3_ACCOUNT_ID, F3_PRODUCTION_ID, seedF3 } from "./fixtures/produce-production.ts";
import { decide } from "./fixtures/produce-flow.ts";

const ADDRESS = { accountId: F3_ACCOUNT_ID, productionId: F3_PRODUCTION_ID };
const NOW = Date.UTC(2026, 10, 12, 9);
const AT = new Date(NOW).toISOString();
const clock = () => NOW;
const OWNER: StudioPerson = { kind: "person", accountId: F3_ACCOUNT_ID };
const APPROVER: StudioPerson = { kind: "person", accountId: "screening-approver" };
const SCREENER: StudioPerson = { kind: "person", accountId: "screening-screener" };
const DELEGATE: StudioPerson = { kind: "person", accountId: "screening-delegate" };
const SYSTEM: Principal = { kind: "system", component: "screening-fixture" };
const CREDENTIAL = "screening-credential";
const WORDS = "A screener makes this call: someone who did not make the film. Invite one to watch it straight through.";

interface Fixture {
  readonly db: MemoryStateDatabase;
  readonly rt: StudioRuntime & { readonly media: StudioMediaRuntime };
  readonly reads: StudioReads;
}

/** F3 with an owner, an approver, an invited screener and a delegate, and a review service that keeps no media. */
async function fixture(): Promise<Fixture> {
  const db = new MemoryStateDatabase();
  const { release } = await seedF3(db, { clock });
  const policy = await readStudioPolicy(db, ADDRESS);
  const owner = { schemaVersion: 1 as const, scope: "account" as const, scopeId: ADDRESS.accountId, principal: OWNER, role: "owner" as const, grantedBy: SYSTEM, grantedAt: AT };
  const members = [
    { person: APPROVER, role: "approver" as const, email: "approver@example.test", id: "inv_approver" },
    { person: SCREENER, role: "screener" as const, email: "screener@example.test", id: "inv_screener" },
    { person: DELEGATE, role: "delegate" as const, email: "delegate@example.test", id: "inv_delegate" },
  ];
  await db.transaction(async (tx) => {
    tx.set(studioPolicyPath(ADDRESS.accountId, ADDRESS.productionId, policy.version), {
      ...policy, memberships: [owner, ...members.map(({ person, role }) => ({
        schemaVersion: 1, scope: "production", scopeId: ADDRESS.productionId, principal: person, role, grantedBy: OWNER, grantedAt: AT,
      }))],
    });
    tx.create(`studioAccounts/${OWNER.accountId}`, { format: "studio-account-v1", email: "owner@example.test" });
    for (const member of members) {
      tx.create(`studioAccounts/${member.person.accountId}`, { format: "studio-account-v1", email: member.email });
      tx.create(`studioMembers/${member.person.accountId}`, { format: "studio-member-v1", productions: [{ ownerAccountId: ADDRESS.accountId, productionId: ADDRESS.productionId, invitationId: member.id, role: member.role }] });
      tx.create(`${hostedProductionPath(ADDRESS.accountId, ADDRESS.productionId)}/invitations/${member.id}`, {
        schemaVersion: 1, id: member.id, productionId: ADDRESS.productionId, email: member.email, role: member.role,
        accountId: member.person.accountId, invitedBy: OWNER, createdAt: AT,
      });
    }
  });
  const rt: StudioRuntime & { media: StudioMediaRuntime } = {
    db, clock, release, leaseMs: 60000, maxClockSkewMs: 1000, isProven: () => false, agentReadiness: fixedAgentReadiness(), interpreter: null,
    media: {
      store: {
        async put() { throw new Error("the screening fixture stores no media"); },
        async putLayer() { throw new Error("the screening fixture stores no layer media"); },
        async statLayer() { throw new Error("the screening fixture stores no layer media"); },
        async readRangeLayer() { throw new Error("the screening fixture stores no layer media"); },
        async stat() { throw new Error("the screening fixture stores no media"); },
        async readRange() { throw new Error("the screening fixture stores no media"); },
        artifactStore() { throw new Error("the screening fixture opens no media stores"); },
      },
      tool: null,
      jobs: { async start() { throw new Error("the screening fixture starts no media jobs"); } },
      async notify() { },
    },
  };
  return { db, rt, reads: { release, agentGrants: [] } };
}

/** The finished review copy of one version of the animatic, as the review worker leaves it. */
async function finishedCopy(f: Fixture, version = 1, replacement = false): Promise<void> {
  const sourceDigest = studioDigest(`source animatic ${version}${replacement ? " replacement" : ""}`);
  const id = `rm_${createHash("sha256").update(`review-h264-v1\n${sourceDigest}`).digest("hex").slice(0, 40)}`;
  const root = `${hostedProductionPath(ADDRESS.accountId, ADDRESS.productionId)}/reviewMedia/${id}`;
  await f.db.transaction(async (tx) => {
    tx.set(`${hostedProductionPath(ADDRESS.accountId, ADDRESS.productionId)}/reviewMediaIndex/animatic/versions/${String(version).padStart(20, "0")}`, { schemaVersion: 1, id });
    tx.set(root, { schemaVersion: 1, id, productionId: ADDRESS.productionId, stageId: "animatic", version, sourceDigest, profile: "review-h264-v1", requestedAt: AT, requestedBy: OWNER });
    tx.set(`${root}/state/current`, {
      schemaVersion: 1, state: "finished", attempt: 1, runner: null, leaseUntil: null, updatedAt: AT, failure: null,
      outputs: {
        rate: 30, frames: 90, timeline: { digest: studioDigest("timeline"), bytes: 100 },
        proxies: [{ key: "DEFAULT_MEDIA", digest: studioDigest("copy"), mediaType: "video/mp4", bytes: 100, frames: 90, width: 320, height: 180, audio: true, keyframeInterval: 15, bFrames: 0, moovFirst: true }],
        windows: [], tool: { name: "ffmpeg", version: "fixture" }, preview: null, strip: null,
      },
    });
  });
}

/** A new revision of the animatic, as a render of a changed plan would leave it. */
async function reviseAnimatic(f: Fixture): Promise<void> {
  const existing = await readStudioArtifact(f.db, { ...ADDRESS, artifactId: "animatic" });
  const revision = (existing?.revision.revision ?? 0) + 1;
  const digest = studioDigest({ artifactId: "animatic", revision, fixture: "screening" });
  await f.db.transaction(async (tx) => {
    tx.create(hostedArtifactPath(ADDRESS.accountId, digest), { digest, mediaType: "video/mp4", bytes: 100, verifiedAtMs: NOW });
    tx.create(hostedArtifactProductionGrantPath(ADDRESS.accountId, digest, ADDRESS.productionId), { digest, productionId: ADDRESS.productionId });
  });
  const state = await loadStudioBindingState(f.db, ADDRESS, f.rt.release!);
  const input = studioArtifactInputDigest(state, "animatic");
  if (!input.ok) throw new Error(input.reasons.join(", "));
  await writeStudioArtifact(f.db, {
    lineage: { from: "no_recording_content" },
    ...ADDRESS, artifactId: "animatic", type: "animatic", baseRevision: existing?.revision.revision ?? null, content: null, digest,
    inputDigest: input.digest, inputs: [], author: SYSTEM, origin: "transform", summary: "An animatic of the changed plan.",
  }, { clock });
}

async function pinnedNote(db: StateDatabase, id: string, body: string, author: StudioPerson): Promise<void> {
  const anchor: StageNoteAnchor = { kind: "object", objectId: "SH01", digest: studioDigest("SH01") };
  await db.transaction(async (tx) => {
    const path = studioStageNotesHeadPath(ADDRESS, "screening");
    const head = await tx.get<StudioStageNotesHead>(path);
    tx.create(studioStageNotePath(ADDRESS, "screening", id), {
      schemaVersion: 1, id, productionId: ADDRESS.productionId, stageId: "screening",
      madeOn: { version: null, bindingDigest: studioDigest("note binding") }, anchor, author, body, createdAt: new Date(NOW - 1).toISOString(),
    });
    tx.set(path, {
      format: STUDIO_STAGE_NOTE_HEAD_FORMAT, productionId: ADDRESS.productionId, stageId: "screening",
      notes: [...(head?.notes ?? []), { id, answer: false, withdrawal: false }],
    });
  });
}

function verifier(): { readonly verifier: StudioAssertionVerifier; readonly calls: () => number } {
  let count = 0;
  return {
    calls: () => count,
    verifier: {
      async verify({ challenge, response }) {
        count++;
        if (typeof challenge !== "object" || challenge === null || Array.isArray(challenge) || typeof response !== "object" || response === null || Array.isArray(response) || response.challengeId !== challenge.id) throw new Error("wrong challenge");
        return { credentialId: CREDENTIAL };
      },
    },
  };
}

const handler = () => {
  const decision = STUDIO_STAGE_MODULES.screening.decision;
  if (decision === undefined) throw new Error("the screening stage has no decision handler");
  return decision;
};

/** The animatic's review copy is finished and the screening is open for its version. */
async function opened(): Promise<Fixture> {
  const f = await fixture();
  await finishedCopy(f);
  await openStudioScreening(f.rt, ADDRESS);
  return f;
}

/** The people a production names and the records that let them in, as the invitation page leaves them. */
async function invite(f: Fixture, person: StudioPerson, role: "approver" | "screener", id: string): Promise<void> {
  const policy = await readStudioPolicy(f.db, ADDRESS);
  const later = new Date(NOW + 1000).toISOString();
  const email = `${person.accountId}@example.test`;
  await f.db.transaction(async (tx) => {
    tx.set(studioPolicyPath(ADDRESS.accountId, ADDRESS.productionId, policy.version), {
      ...policy, memberships: [...policy.memberships, { schemaVersion: 1, scope: "production", scopeId: ADDRESS.productionId, principal: person, role, grantedBy: OWNER, grantedAt: later }],
    });
    tx.set(`studioAccounts/${person.accountId}`, { format: "studio-account-v1", email });
    tx.set(`studioMembers/${person.accountId}`, { format: "studio-member-v1", productions: [{ ownerAccountId: ADDRESS.accountId, productionId: ADDRESS.productionId, invitationId: id, role }] });
    tx.create(`${hostedProductionPath(ADDRESS.accountId, ADDRESS.productionId)}/invitations/${id}`, {
      schemaVersion: 1, id, productionId: ADDRESS.productionId, email, role, accountId: person.accountId, invitedBy: OWNER, createdAt: later,
    });
  });
}

/** The approver's grant is revoked, as a withdrawn invitation leaves it. */
async function withdrawApprover(f: Fixture): Promise<void> {
  const policy = await readStudioPolicy(f.db, ADDRESS);
  await f.db.transaction(async (tx) => {
    tx.set(studioPolicyPath(ADDRESS.accountId, ADDRESS.productionId, policy.version), {
      ...policy, memberships: policy.memberships.map((membership) => membership.principal.kind === "person" && membership.principal.accountId === APPROVER.accountId ? { ...membership, revokedAt: AT } : membership),
    });
  });
}

describe("the screening decision", () => {
  test("is the registered handler of a stage that has no maker, and nothing opens before the review copy is finished", async () => {
    const definition = loadStudioStageRegistry().byId.screening;
    expect(definition.maker).toEqual({ kind: "none" });
    expect(definition.decision).toMatchObject({ humanStage: "screening", gate: "screening", handler: "screening" });
    expect(definition.decision?.handler).toBe("screening");
    expect(handler().id).toBe("screening");
    const f = await fixture();
    await expect(openStudioScreening(f.rt, ADDRESS)).rejects.toMatchObject({ code: "not_ready" });
    expect((await loadStudioReviewState(f.db, ADDRESS)).versions).toEqual([]);
    const view = await handler().view(f.rt, ADDRESS, SCREENER, f.reads);
    expect(view).toMatchObject({ ready: false, why: "The review copy is still being prepared." });
  });

  test("refuses the owner, an approver and a delegate as screener, and lets the invited screener call it", async () => {
    const f = await opened();
    const owner = await handler().view(f.rt, ADDRESS, OWNER, f.reads);
    expect(owner).toMatchObject({ ready: false, why: WORDS, invite: null });
    expect(await handler().view(f.rt, ADDRESS, APPROVER, f.reads)).toMatchObject({ ready: false, why: "You are not asked to make this call." });
    expect(await handler().view(f.rt, ADDRESS, DELEGATE, f.reads)).toMatchObject({ ready: false, why: "You are not asked to make this call." });
    for (const person of [OWNER, APPROVER, DELEGATE]) {
      const view = await handler().view(f.rt, ADDRESS, person, f.reads);
      await expect(handler().prepare(f.rt, ADDRESS, { person, viewDigest: view.viewDigest, call: "accept", reason: null })).rejects.toMatchObject({ code: "not_found" });
    }
    expect(await handler().view(f.rt, ADDRESS, SCREENER, f.reads)).toMatchObject({ ready: true, why: null, current: null });
    expect((await loadStudioReviewState(f.db, ADDRESS)).versions.flatMap((item) => item.decisions)).toEqual([]);
  });

  test("a screener cannot open the screening by asking: it opens when the animatic's copy is finished", async () => {
    const f = await fixture();
    await finishedCopy(f);
    const view = await handler().view(f.rt, ADDRESS, SCREENER, f.reads);
    expect(view).toMatchObject({ ready: false, why: "Nothing is open for your call here yet." });
    await expect(handler().prepare(f.rt, ADDRESS, { person: SCREENER, viewDigest: view.viewDigest, call: "accept", reason: null })).rejects.toMatchObject({ code: "not_ready" });
    expect((await loadStudioReviewState(f.db, ADDRESS)).versions).toEqual([]);
    await openStudioScreening(f.rt, ADDRESS);
    expect(await handler().view(f.rt, ADDRESS, SCREENER, f.reads)).toMatchObject({ ready: true });
  });

  test("a prepared call is no longer reported once its challenge has expired, or for a challenge that does not exist", async () => {
    const f = await opened();
    const view = await handler().view(f.rt, ADDRESS, SCREENER, f.reads);
    const prepared = await handler().prepare(f.rt, ADDRESS, { person: SCREENER, viewDigest: view.viewDigest, call: "accept", reason: null });
    expect(await handler().prepared(f.rt, ADDRESS, prepared.challengeId)).toEqual({ call: "accept" });
    expect(await handler().prepared({ ...f.rt, clock: () => NOW + 24 * 60 * 60 * 1000 }, ADDRESS, prepared.challengeId)).toBeNull();
    expect(await handler().prepared(f.rt, ADDRESS, "missing")).toBeNull();
  });

  test("an invited screener accepts with a passkey, once, and the owner sees the call", async () => {
    const f = await opened();
    const view = await handler().view(f.rt, ADDRESS, SCREENER, f.reads);
    const prepared = await handler().prepare(f.rt, ADDRESS, { person: SCREENER, viewDigest: view.viewDigest, call: "accept", reason: null });
    expect(await handler().prepared(f.rt, ADDRESS, prepared.challengeId)).toEqual({ call: "accept" });
    const proof = verifier();
    const input = { person: SCREENER, challengeId: prepared.challengeId, response: { challengeId: prepared.challengeId } };
    const result = await handler().record(f.rt, ADDRESS, input, { verifier: proof.verifier });
    expect(result.decisionIds).toHaveLength(1);
    expect(proof.calls()).toBe(1);
    expect(await handler().prepared(f.rt, ADDRESS, prepared.challengeId)).toBeNull();
    await expect(handler().record(f.rt, ADDRESS, input, { verifier: proof.verifier })).rejects.toMatchObject({ code: "challenge_consumed" });
    const version = (await loadStudioReviewState(f.db, ADDRESS)).versions.find((item) => item.version.stage === "screening")!;
    expect(version.decisions.map((item) => [item.actor.accountId, item.decision, item.eligibilityAtDecision.role])).toEqual([[SCREENER.accountId, "approve", "screener"]]);
    expect(await handler().view(f.rt, ADDRESS, OWNER, f.reads)).toMatchObject({ ready: false, current: { outcome: "accepted", by: "a person", at: AT } });
    expect(await handler().view(f.rt, ADDRESS, SCREENER, f.reads)).toMatchObject({ current: { outcome: "accepted", by: "you", at: AT } });
  });

  test("a send back needs a pinned note and records a reject that carries it", async () => {
    const f = await opened();
    const view = await handler().view(f.rt, ADDRESS, SCREENER, f.reads);
    await expect(handler().prepare(f.rt, ADDRESS, { person: SCREENER, viewDigest: view.viewDigest, call: "send_back", reason: null })).rejects.toMatchObject({ code: "note_required" });
    await pinnedNote(f.db, "note_pace", "The second beat drags.", SCREENER);
    const noted = await handler().view(f.rt, ADDRESS, SCREENER, f.reads);
    const prepared = await handler().prepare(f.rt, ADDRESS, { person: SCREENER, viewDigest: noted.viewDigest, call: "send_back", reason: null });
    expect(await handler().prepared(f.rt, ADDRESS, prepared.challengeId)).toEqual({ call: "send_back" });
    await handler().record(f.rt, ADDRESS, { person: SCREENER, challengeId: prepared.challengeId, response: { challengeId: prepared.challengeId } }, { verifier: verifier().verifier });
    const version = (await loadStudioReviewState(f.db, ADDRESS)).versions.find((item) => item.version.stage === "screening")!;
    expect(version.decisions.map((item) => [item.decision, item.reason])).toEqual([["reject", "The second beat drags."]]);
    expect(await handler().view(f.rt, ADDRESS, OWNER, f.reads)).toMatchObject({ current: { outcome: "sent_back" } });
  });

  test("refuses a view and a prepared call after the animatic moves, and spends nothing", async () => {
    const f = await opened();
    const view = await handler().view(f.rt, ADDRESS, SCREENER, f.reads);
    const prepared = await handler().prepare(f.rt, ADDRESS, { person: SCREENER, viewDigest: view.viewDigest, call: "accept", reason: null });
    await reviseAnimatic(f);
    const moved = await handler().view(f.rt, ADDRESS, SCREENER, f.reads);
    expect(moved.viewDigest).not.toBe(view.viewDigest);
    expect(moved).toMatchObject({ ready: false, why: "The review copy is still being prepared." });
    await expect(handler().prepare(f.rt, ADDRESS, { person: SCREENER, viewDigest: view.viewDigest, call: "accept", reason: null })).rejects.toMatchObject({ code: "view_changed" });
    const proof = verifier();
    await expect(handler().record(f.rt, ADDRESS, { person: SCREENER, challengeId: prepared.challengeId, response: { challengeId: prepared.challengeId } }, { verifier: proof.verifier })).rejects.toMatchObject({ code: "view_changed" });
    expect(await f.db.get(studioReviewConsumedPath(ADDRESS.accountId, ADDRESS.productionId, prepared.challengeId))).toBeNull();
    expect(await handler().prepared(f.rt, ADDRESS, prepared.challengeId)).toEqual({ call: "accept" });
    expect((await loadStudioReviewState(f.db, ADDRESS)).versions.flatMap((item) => item.decisions)).toEqual([]);
    await finishedCopy(f, 2);
    const reopened = await openStudioScreening(f.rt, ADDRESS);
    expect(reopened.version).toBeGreaterThan(1);
    expect(await handler().view(f.rt, ADDRESS, SCREENER, f.reads)).toMatchObject({ ready: true });
  });

  test("an owner who has no screener sees the invitation link; an approver does not", async () => {
    const f = await fixture();
    const policy = await readStudioPolicy(f.db, ADDRESS);
    await f.db.transaction(async (tx) => {
      tx.set(studioPolicyPath(ADDRESS.accountId, ADDRESS.productionId, policy.version), {
        ...policy, memberships: policy.memberships.map((membership) => membership.role === "screener" ? { ...membership, revokedAt: AT } : membership),
      });
    });
    const owner = await handler().view(f.rt, ADDRESS, OWNER, f.reads);
    expect(owner.invite).toEqual({ text: "Invite a screener", path: `/studio/${ADDRESS.productionId}/invite?role=screener` });
    expect(owner.why).toBe(WORDS);
    expect((await handler().view(f.rt, ADDRESS, APPROVER, f.reads)).invite).toBeNull();
  });

  test("a member reaches the screening through the scoped view and the front door's own currency check", async () => {
    const f = await opened();
    await f.db.transaction(async (tx) => { tx.set(studioTitlePath(ADDRESS.accountId, ADDRESS.productionId), { format: STUDIO_TITLE_FORMAT, title: "Screening" }); });
    const { media: _media, ...viewRuntime } = f.rt;
    const access = await studioAccessOf(f.db, { accountId: SCREENER.accountId, email: "screener@example.test" }, ADDRESS.productionId);
    const options = { reads: f.reads, hasPasskey: true, timeZone: "UTC" };
    const ownerAgentGrants = async (): Promise<StudioReads["agentGrants"]> => f.reads.agentGrants;
    const member = await readScopedStudioStageView(viewRuntime, access, "screening", options, ownerAgentGrants);
    expect(member).toMatchObject({ stage: { id: "screening" } });
    const shown = await handler().view(viewRuntime, ADDRESS, SCREENER, f.reads);
    const checked = await assertStudioMemberDecisionCurrent(viewRuntime, access, "screening", member.viewDigest, options, ownerAgentGrants);
    expect(checked.handlerDigest).toBe(shown.viewDigest);
    expect(checked.view.viewDigest).toBe(member.viewDigest);

    const email = "another@example.test";
    await f.db.transaction(async (tx) => writeIdentity(tx, email, "screening-another", NOW));
    await inviteToStudioProduction(f.rt, ADDRESS, { owner: OWNER, email, role: "delegate", mintAccount: async () => "screening-another" });
    const current = await studioAccessOf(f.db, { accountId: SCREENER.accountId, email: "screener@example.test" }, ADDRESS.productionId);
    expect(current.authorization).not.toEqual(access.authorization);
    const refreshed = await assertStudioMemberDecisionCurrent(viewRuntime, current, "screening", member.viewDigest, options, ownerAgentGrants);
    expect(refreshed.view).toEqual(checked.view);
    expect(refreshed.handlerDigest).toBe(shown.viewDigest);
    expect(refreshed.handlerDigest).toBe((await handler().view(viewRuntime, ADDRESS, SCREENER, f.reads)).viewDigest);
    await reviseAnimatic(f);
    await expect(assertStudioMemberDecisionCurrent(viewRuntime, current, "screening", member.viewDigest, options, ownerAgentGrants)).rejects.toMatchObject({ code: "view_changed" });
  });

  test("hands the decisions it records to the front door's write preparation, which delivers the signed call", async () => {
    const f = await opened();
    const view = await handler().view(f.rt, ADDRESS, SCREENER, f.reads);
    const prepared = await handler().prepare(f.rt, ADDRESS, { person: SCREENER, viewDigest: view.viewDigest, call: "accept", reason: null });
    const seen: string[][] = [];
    const prepareWrites: StudioDecisionWritePreparation = async (_reader, decisions) => { seen.push(decisions.map((item) => item.id)); return []; };
    const result = await handler().record(f.rt, ADDRESS, { person: SCREENER, challengeId: prepared.challengeId, response: { challengeId: prepared.challengeId } }, { verifier: verifier().verifier, prepareWrites });
    expect(result.decisionIds).toHaveLength(1);
    expect(seen).toEqual([[...result.decisionIds]]);
  });

  test("an approver who approved, was withdrawn and was invited again as a screener is not one: the version does not name them, and they cannot decide it", async () => {
    const f = await fixture();
    const board = await openStudioIntentReview(f.db, ADDRESS, "board", { release: f.rt.release!, eligibleReviewersByRole: { approver: [APPROVER] }, viewingDigests: [studioDigest({ viewed: "screening-fixture" })], workingDocumentsShown: [] }, { clock });
    await decide(f.db, f.rt.release!, { kind: "person", accountId: APPROVER.accountId }, board.version, { decision: { value: "approve" } });
    await withdrawApprover(f);
    await invite(f, APPROVER, "screener", "inv_approver_again");
    await finishedCopy(f);
    const version = await openStudioScreening(f.rt, ADDRESS);
    expect(version.eligibleReviewersByRole.screener?.map((person) => person.accountId)).toEqual([SCREENER.accountId]);
    const again = await handler().view(f.rt, ADDRESS, APPROVER, f.reads);
    expect(again).toMatchObject({ ready: false, why: "You are not asked to make this call." });
    await expect(handler().prepare(f.rt, ADDRESS, { person: APPROVER, viewDigest: again.viewDigest, call: "accept", reason: null })).rejects.toMatchObject({ code: "not_found" });
    expect(await handler().view(f.rt, ADDRESS, SCREENER, f.reads)).toMatchObject({ ready: true });
  });

  test("a new screener does not change an existing screener's pending decision on the same copy", async () => {
    const f = await opened();
    const shown = await handler().view(f.rt, ADDRESS, SCREENER, f.reads);
    const prepared = await handler().prepare(f.rt, ADDRESS, { person: SCREENER, viewDigest: shown.viewDigest, call: "accept", reason: null });
    await invite(f, { kind: "person", accountId: "another-screener" }, "screener", "inv_another");
    expect(await studioRoundRosterChanged(f.rt, ADDRESS, SCREENING_ROUND, f.reads)).toBe(true);
    const result = await handler().record(f.rt, ADDRESS, { person: SCREENER, challengeId: prepared.challengeId, response: { challengeId: prepared.challengeId } }, { verifier: verifier().verifier });
    expect(result.decisionIds).toHaveLength(1);
  });

  test("a screener invited after the screening opened is not named by it and cannot decide it, until it opens again for both", async () => {
    const f = await opened();
    const late: StudioPerson = { kind: "person", accountId: "screening-late-screener" };
    await invite(f, late, "screener", "inv_late");
    expect(await studioRoundRosterChanged(f.rt, ADDRESS, SCREENING_ROUND, f.reads)).toBe(true);
    const stale = await handler().view(f.rt, ADDRESS, late, f.reads);
    expect(stale).toMatchObject({ ready: false, why: "You are not asked to make this call." });
    await expect(handler().prepare(f.rt, ADDRESS, { person: late, viewDigest: stale.viewDigest, call: "accept", reason: null })).rejects.toMatchObject({ code: "not_found" });
    const reopened = await openStudioScreening(f.rt, ADDRESS);
    expect(reopened.eligibleReviewersByRole.screener?.map((person) => person.accountId).sort()).toEqual([late.accountId, SCREENER.accountId]);
    expect(await studioRoundRosterChanged(f.rt, ADDRESS, SCREENING_ROUND, f.reads)).toBe(false);
    expect(await handler().view(f.rt, ADDRESS, late, f.reads)).toMatchObject({ ready: true });
  });

  test("a screener the version names who then approved the production as an approver, and came back as a screener, cannot decide it", async () => {
    const f = await fixture();
    const traveller: StudioPerson = { kind: "person", accountId: "screening-traveller" };
    await invite(f, traveller, "screener", "inv_traveller_screener");
    await finishedCopy(f);
    const version = await openStudioScreening(f.rt, ADDRESS);
    expect(version.eligibleReviewersByRole.screener?.map((person) => person.accountId).sort()).toEqual([SCREENER.accountId, traveller.accountId].sort());
    const revoke = async () => {
      const policy = await readStudioPolicy(f.db, ADDRESS);
      await f.db.transaction(async (tx) => {
        tx.set(studioPolicyPath(ADDRESS.accountId, ADDRESS.productionId, policy.version), {
          ...policy, memberships: policy.memberships.map((membership) => membership.principal.kind === "person" && membership.principal.accountId === traveller.accountId ? { ...membership, revokedAt: AT } : membership),
        });
      });
    };
    // Withdrawn as a screener, invited as an approver, approves the board, withdrawn again, invited back as a screener.
    await revoke();
    await invite(f, traveller, "approver", "inv_traveller_approver");
    const board = await openStudioIntentReview(f.db, ADDRESS, "board", { release: f.rt.release!, eligibleReviewersByRole: { approver: [traveller] }, viewingDigests: [studioDigest({ viewed: "screening-fixture" })], workingDocumentsShown: [] }, { clock });
    await decide(f.db, f.rt.release!, traveller, board.version, { decision: { value: "approve" } });
    await revoke();
    await invite(f, traveller, "screener", "inv_traveller_again");
    // The opened version still names them, but the live policy no longer does: they are not asked, and the call is refused.
    const view = await handler().view(f.rt, ADDRESS, traveller, f.reads);
    expect(view).toMatchObject({ ready: false, why: "You are not asked to make this call." });
    await expect(handler().prepare(f.rt, ADDRESS, { person: traveller, viewDigest: view.viewDigest, call: "accept", reason: null })).rejects.toMatchObject({ code: "not_found" });
    expect(await handler().view(f.rt, ADDRESS, SCREENER, f.reads)).toMatchObject({ ready: true });
  });
});
