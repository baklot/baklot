import { afterAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryGcsStorageDriver } from "../../../packages/core/src/gcs-driver.ts";
import { writeStudioArtifact } from "../../../packages/pipeline/src/hosted/studio/artifact-store.ts";
import { openStudioTakeRound } from "../../../packages/pipeline/src/hosted/studio/controller.ts";
import { createStudioMediaStore } from "../../../packages/pipeline/src/hosted/studio/media-store.ts";
import { hostedProductionPath, type StateDatabase } from "../../../packages/pipeline/src/hosted/production-state.ts";
import { studioDigest, studioReviewConsumedPath } from "../../../packages/pipeline/src/hosted/studio/contract.ts";
import { studioWebAuthnChallenge } from "../../../packages/pipeline/src/hosted/studio/greenlight.ts";
import { escalationDecision } from "../../../packages/pipeline/src/hosted/studio/production-handlers.ts";
import { readStudioReviewChallenge } from "../../../packages/pipeline/src/hosted/studio/review.ts";
import { STUDIO_STAGE_NOTE_HEAD_FORMAT } from "../../../packages/pipeline/src/hosted/studio/kind.ts";
import { studioStageNotePath, studioStageNotesHeadPath } from "../../../packages/pipeline/src/hosted/studio/stage-calls.ts";
import type { StudioStageView } from "../web/api.ts";
import { STUDIO_STAGE_MODULES } from "../../../packages/pipeline/src/hosted/studio/stages/index.ts";
import { STUDIO_TITLE_FORMAT, studioTitlePath } from "../../../packages/pipeline/src/hosted/studio/title.ts";
import { ACCOUNT, ADDRESS, OPTIONS, clock, opening, person } from "../../../packages/pipeline/test/studio/fixtures/produce-flow.ts";
import { DEPS, acceptStage, acceptedWorld, exhaustedStillWorld, stillRoundOpen, takesMade } from "../../../packages/pipeline/test/studio/fixtures/l-prod-world.ts";
import { studioRuntimeOf } from "../server/app.ts";
import { assertionFor } from "./greenlight-support.ts";
import { send, signIn, textOf } from "./integration-change-support.ts";
import {
  changedBetween, closeMemberWorlds, counterOf, errorOf, ownerConfirmsPrice, prepareCall as prepare, recordCall as record,
  serveMemberWorld as serve, stagePath, storeOf, viewOf, type MemberWorld as World,
} from "./member-support.ts";

/*
 * Slice S0 of the member decision binding: the service refuses a member at the front door, over the real routes with a real passkey
 * step, before a handler writes a consent or the verifier spends a counter. A member is an invited approver or screener who is not
 * the owner. The first world is Shot review in escalation (a still sent back until its tries are used), the one place a member's
 * `choose` would pick a paid model; the second is Sources with its still round open, a round the member may decide.
 */

const PRODUCTION = ADDRESS.productionId;
afterAll(closeMemberWorlds);

/** Shot review in escalation. The studio offers the catalog the fixture world offers, which names the models of other families, so a paid model is on offer. */
async function escalationWorld(): Promise<World> {
  const stuck = await exhaustedStillWorld();
  return serve(stuck.world.db, stuck.world.release, { catalog: stuck.rt.catalog });
}

async function stillRoundWorld(): Promise<World> {
  const base = await acceptedWorld({ ownerAccountId: ACCOUNT });
  await base.db.transaction(async (tx) => {
    tx.create(`studioAccounts/${ACCOUNT}`, { format: "studio-account-v1", email: "owner@example.test" });
    tx.set(studioTitlePath(ACCOUNT, PRODUCTION), { format: STUDIO_TITLE_FORMAT, title: "The still round" });
  });
  await stillRoundOpen(base);
  return serve(base.db, base.release);
}

const dirs: string[] = [];
afterAll(async () => { for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }); });

/** The takes reel's review copy, finished as the render worker leaves it: the artifact, its record and state, and the index. Returns the digests a person views. */
async function finishTakesCopy(db: StateDatabase): Promise<readonly string[]> {
  const dir = await mkdtemp(join(tmpdir(), "member-refusals-"));
  dirs.push(dir);
  const store = createStudioMediaStore({ db, bucket: "member-refusals", driver: new MemoryGcsStorageDriver(), cacheDir: dir, probe: async () => ({ durationSeconds: 1 }) });
  const reel = await store.put({ ...ADDRESS, unitId: "fixture", operation: "reel" }, Buffer.from("takes reel"), "video/mp4");
  const revision = await writeStudioArtifact(db, { lineage: { from: "no_recording_content" }, ...ADDRESS, artifactId: "reel/takes", type: "takes-reel", baseRevision: null, content: null, digest: reel.digest, author: { kind: "system", component: "studio-reel" }, origin: "transform", summary: "Takes reel", inputs: [], inputDigest: studioDigest([]) }, { clock });
  const sourceDigest = studioDigest({ fixture: "take review source" });
  const id = `rm_${createHash("sha256").update(`review-h264-v2\n${sourceDigest}`).digest("hex").slice(0, 40)}`;
  const timeline = studioDigest("take timeline");
  const video = studioDigest("take video");
  const root = hostedProductionPath(ACCOUNT, PRODUCTION);
  await db.transaction(async (tx) => {
    tx.create(`${root}/reviewMedia/${id}`, { schemaVersion: 1, id, productionId: PRODUCTION, stageId: "takes", version: revision.revision, sourceDigest, profile: "review-h264-v2", requestedAt: new Date(clock()).toISOString(), requestedBy: null });
    tx.create(`${root}/reviewMedia/${id}/state/current`, {
      schemaVersion: 1, state: "finished", attempt: 1, runner: null, leaseUntil: null, updatedAt: new Date(clock()).toISOString(), failure: null,
      outputs: {
        rate: 30, frames: 30, timeline: { digest: timeline, bytes: 100 },
        proxies: [{ key: "DEFAULT_MEDIA", digest: video, bytes: 100, mediaType: "video/mp4", frames: 30, width: 320, height: 180, audio: true, keyframeInterval: 15, bFrames: 0, moovFirst: true }],
        windows: [], tool: { name: "ffmpeg", version: "fixture" }, preview: null, strip: null,
      },
    });
    tx.create(`${root}/reviewMediaIndex/takes/versions/${String(revision.revision).padStart(20, "0")}`, { schemaVersion: 1, id });
  });
  return [timeline, video].sort();
}

/** Every take made and Takes accepted, the takes reel's review copy finished, and one take round open over all four shots for the owner and the approver. */
async function takeRoundWorld(): Promise<World> {
  const base = await acceptedWorld({ ownerAccountId: ACCOUNT });
  await base.db.transaction(async (tx) => {
    tx.create(`studioAccounts/${ACCOUNT}`, { format: "studio-account-v1", email: "owner@example.test" });
    tx.set(studioTitlePath(ACCOUNT, PRODUCTION), { format: STUDIO_TITLE_FORMAT, title: "The take round" });
  });
  await takesMade(base, DEPS);
  await acceptStage(base.db, "takes", base.release);
  return serve(base.db, base.release, {
    seed: async (memberId) => {
      const viewingDigests = await finishTakesCopy(base.db);
      await openStudioTakeRound(base.db, ADDRESS, { ...opening(base.release), eligibleReviewersByRole: { owner: [person(ACCOUNT)], approver: [person(memberId)] }, viewingDigests, shotIds: ["SH01", "SH02", "SH03", "SH04"] }, OPTIONS);
    },
  });
}

/** The ceiling the page carries on a choice, in micro-USD. The view type omits it; the served choice has it, null for a free one. */
function ceilingOf(choice: object): number | null {
  const ceiling: unknown = Reflect.get(choice, "maximumMicros");
  return typeof ceiling === "number" ? ceiling : null;
}

/** The first model choice of Shot review's escalation, which must be enabled and carry a bounded price ceiling: a paid way on. A page that offers none fails the test; it never falls back to a free choice. */
function paidChoice(view: StudioStageView): string {
  if (view.call.kind !== "decide" || view.call.choices == null) throw new Error("Shot review offers no escalation choices");
  const choice = view.call.choices.find((item) => item.enabled && item.id.startsWith("model:") && (ceilingOf(item) ?? 0) > 0);
  if (choice === undefined) throw new Error(`no enabled model choice with a bounded ceiling is offered: ${JSON.stringify(view.call.choices.map((item) => [item.id, item.enabled, ceilingOf(item)]))}`);
  return choice.id;
}

test("a member's choose is refused and writes no consent and no challenge", async () => {
  const world = await escalationWorld();
  const ownerView = await viewOf(world, world.owner, "shot-review");
  const choice = paidChoice(ownerView);
  const memberView = await viewOf(world, world.member, "shot-review");
  const before = storeOf(world.db);
  expect(memberView.call).toMatchObject({ kind: "waiting", line: "The owner chooses how this shot goes on." });
  expect(JSON.stringify(memberView.call)).not.toContain(choice);
  for (const call of ["accept", "send_back"]) {
    const reply = await prepare(world, world.member, "shot-review", { viewDigest: memberView.viewDigest, call });
    expect(reply.status, reply.body).toBe(409);
    expect(JSON.parse(reply.body)).toEqual({ error: "not_open" });
  }
  const refused = await prepare(world, world.member, "shot-review", { viewDigest: memberView.viewDigest, call: "choose", choice });
  expect(refused.status).toBe(403);
  expect(errorOf(refused)).toBe("not_eligible");
  expect(changedBetween(before, storeOf(world.db))).toEqual([]);
}, 300_000);

test("a member's escalation challenge, seeded through the engine, is refused at record and spends no counter", async () => {
  const world = await escalationWorld();
  const choice = paidChoice(await viewOf(world, world.owner, "shot-review"));
  // The runtime the server is built over, so the challenge the engine prepares is the one the server's own record would otherwise accept.
  const rt = studioRuntimeOf(world.stack.deps);
  const reads = { release: world.release, agentGrants: [] };
  const memberPerson = person(world.member.accountId);
  const shown = await escalationDecision.view(rt, ADDRESS, memberPerson, reads);
  // The engine prepares what the front door no longer will: the member's own escalation challenge, its consent written.
  const prepared = await escalationDecision.prepare(rt, ADDRESS, { person: memberPerson, viewDigest: shown.viewDigest, call: "accept", reason: null, choice });
  const challenge = await readStudioReviewChallenge(world.db, ADDRESS, prepared.challengeId);
  expect(challenge?.challenge.stage).toBe("escalation");
  expect(challenge?.challenge.outcome).toBeDefined();
  const counter = await counterOf(world, world.member, world.memberAuth);
  const before = storeOf(world.db);
  const refused = await record(world, world.member, "shot-review", prepared.challengeId, assertionFor(world.stack, world.memberAuth, studioWebAuthnChallenge(prepared.challenge)));
  expect(refused.status).toBe(403);
  expect(errorOf(refused)).toBe("not_eligible");
  expect(await counterOf(world, world.member, world.memberAuth)).toBe(counter);
  expect(changedBetween(before, storeOf(world.db))).toEqual([]);
}, 300_000);

test("a member who names a challenge that is not theirs is answered as for an id that does not exist", async () => {
  const world = await escalationWorld();
  const ownerView = await viewOf(world, world.owner, "shot-review");
  const prepared = await prepare(world, world.owner, "shot-review", { viewDigest: ownerView.viewDigest, call: "choose", choice: paidChoice(ownerView) });
  expect(prepared.status).toBe(200);
  const { challengeId, webAuthnChallenge } = JSON.parse(prepared.body) as { challengeId: string; webAuthnChallenge: string };
  const owners = await readStudioReviewChallenge(world.db, ADDRESS, challengeId);
  expect(owners?.challenge.stage).toBe("escalation");
  const memberCounter = await counterOf(world, world.member, world.memberAuth);
  const ownerCounter = await counterOf(world, world.owner, world.ownerAuth);
  const before = storeOf(world.db);
  const assertion = assertionFor(world.stack, world.memberAuth, webAuthnChallenge);
  const foreign = await record(world, world.member, "shot-review", challengeId, assertion);
  const missing = await record(world, world.member, "shot-review", `challenge-${"0".repeat(64)}`, assertion);
  expect([foreign.status, foreign.body]).toEqual([404, JSON.stringify({ error: "not_found" })]);
  expect([missing.status, missing.body]).toEqual([foreign.status, foreign.body]);
  expect(await counterOf(world, world.member, world.memberAuth)).toBe(memberCounter);
  expect(await counterOf(world, world.owner, world.ownerAuth)).toBe(ownerCounter);
  expect(await world.db.get(studioReviewConsumedPath(ACCOUNT, PRODUCTION, challengeId))).toBeNull();
  expect(changedBetween(before, storeOf(world.db))).toEqual([]);
}, 300_000);

test("a member's prepare and record on a handler outside the allowlist are refused before the handler runs", async () => {
  const world = await stillRoundWorld();
  const modules: Record<string, unknown> = STUDIO_STAGE_MODULES;
  const previous = modules["release"];
  const calls: string[] = [];
  // Release has no decision handler on this revision. A stub stands in for the one a later revision adds, so the member path meets a handler id outside the allowlist.
  const stub = {
    id: "release",
    view: async () => { calls.push("view"); return { ready: true, why: null, viewDigest: studioDigest({ stub: true }), current: null }; },
    prepare: async () => { calls.push("prepare"); throw new Error("the stub handler must not run"); },
    prepared: async () => { calls.push("prepared"); return null; },
    record: async () => { calls.push("record"); throw new Error("the stub handler must not run"); },
  };
  modules["release"] = { ...(previous as object), decision: stub };
  try {
    const before = storeOf(world.db);
    const refused = await prepare(world, world.member, "release", { viewDigest: studioDigest({ stub: true }), call: "accept" });
    expect(refused.status).toBe(403);
    expect(errorOf(refused)).toBe("not_eligible");
    expect(calls).toEqual([]);
    expect(changedBetween(before, storeOf(world.db))).toEqual([]);
    // A challenge that names no record still reaches the allowlist first: the handler is the owner's whatever the challenge says.
    const recorded = await record(world, world.member, "release", `challenge-${"0".repeat(64)}`, assertionFor(world.stack, world.memberAuth, studioDigest({ stub: true })));
    expect(recorded.status).toBe(403);
    expect(errorOf(recorded)).toBe("not_eligible");
    expect(calls).toEqual([]);
    expect(changedBetween(before, storeOf(world.db))).toEqual([]);
  } finally {
    modules["release"] = previous;
  }
}, 300_000);

test("control: the owner's choose still prepares and records", async () => {
  const world = await escalationWorld();
  const view = await viewOf(world, world.owner, "shot-review");
  const prepared = await prepare(world, world.owner, "shot-review", { viewDigest: view.viewDigest, call: "choose", choice: paidChoice(view) });
  expect(prepared.status).toBe(200);
  const { challengeId, webAuthnChallenge } = JSON.parse(prepared.body) as { challengeId: string; webAuthnChallenge: string };
  const recorded = await record(world, world.owner, "shot-review", challengeId, assertionFor(world.stack, world.ownerAuth, webAuthnChallenge));
  expect(recorded.status).toBe(200);
  expect(JSON.parse(recorded.body).decisionIds).toHaveLength(1);
}, 300_000);

test("an open member review still needs a note for Send back and an owner price for paid work", async () => {
  const world = await stillRoundWorld();
  const view = await viewOf(world, world.member, "sources");
  expect(view.call).toMatchObject({ kind: "decide", accept: { enabled: true }, sendBack: { enabled: true } });
  const before = storeOf(world.db);
  for (const [call, status, error] of [["send_back", 400, "note_required"], ["accept", 409, "price_unconfirmed"]] as const) {
    const reply = await prepare(world, world.member, "sources", { viewDigest: view.viewDigest, call });
    expect(reply.status, reply.body).toBe(status);
    expect(errorOf(reply)).toBe(error);
  }
  expect(changedBetween(before, storeOf(world.db))).toEqual([]);
}, 300_000);

test("an open note on an unseen timeline blocks both member calls until the owner withdraws it", async () => {
  const world = await stillRoundWorld();
  const { db, address, member, owner } = world;
  const id = "note_hidden_v1";
  const body = "Owner note on the earlier timeline";
  await db.transaction(async (tx) => {
    tx.create(studioStageNotePath(address, "sources", id), {
      schemaVersion: 1, id, productionId: address.productionId, stageId: "sources",
      madeOn: { version: 1, bindingDigest: studioDigest("previous version") },
      anchor: { kind: "timeline", start: 12, duration: 2, rate: 24, track: "V1", trackLabel: "Video", item: "shot", itemLabel: "Opening" },
      author: person(owner.accountId), body, createdAt: new Date(clock()).toISOString(),
    });
    tx.create(studioStageNotesHeadPath(address, "sources"), {
      format: STUDIO_STAGE_NOTE_HEAD_FORMAT, productionId: address.productionId, stageId: "sources",
      notes: [{ id, answer: false, withdrawal: false }],
    });
  });
  const view = await viewOf(world, member, "sources");
  expect(view.call.kind).toBe("waiting");
  expect(JSON.stringify(view)).not.toContain(id);
  expect(JSON.stringify(view)).not.toContain(body);
  const before = storeOf(db);
  for (const call of ["accept", "send_back"]) {
    const reply = await prepare(world, member, "sources", { call, viewDigest: view.viewDigest });
    expect(reply.status, reply.body).toBe(409);
    expect(JSON.parse(reply.body)).toEqual({ error: "not_open" });
  }
  expect(changedBetween(before, storeOf(db))).toEqual([]);
  const withdrawn = await send(world.stack, "POST", stagePath(world, "sources", `/notes/${id}/withdraw`), { ...owner, json: {} });
  expect(withdrawn.status, withdrawn.body).toBe(200);
  expect((await viewOf(world, member, "sources")).call.kind).toBe("decide");
}, 300_000);

async function inviteAnotherReviewer(world: World) {
  const invited = await send(world.stack, "POST", `/api/studio/productions/${world.address.productionId}/invitations`, {
    ...world.owner, json: { email: "another@example.test", role: "delegate" },
  });
  expect(invited.status, invited.body).toBe(200);
  return textOf(invited, "invitationId");
}

async function withdraw(world: World, invitationId: string) {
  const reply = await send(world.stack, "POST", `/api/studio/productions/${world.address.productionId}/invitations/${invitationId}/withdraw`, { ...world.owner, json: {} });
  expect(reply.status, reply.body).toBe(200);
}

test("a member can still pin a note after another invitation, but the note changes the review", async () => {
  const world = await stillRoundWorld();
  const view = await viewOf(world, world.member, "sources");
  await inviteAnotherReviewer(world);
  const pinned = await send(world.stack, "POST", stagePath(world, "sources", "/notes"), {
    ...world.member, json: { viewDigest: view.viewDigest, body: "Check this still." },
  });
  expect(pinned.status, pinned.body).toBe(200);
  const current = await viewOf(world, world.member, "sources");
  expect(current.notes).toContainEqual(expect.objectContaining({ id: JSON.parse(pinned.body).noteId, body: "Check this still." }));
  const before = storeOf(world.db);
  const refused = await prepare(world, world.member, "sources", { viewDigest: view.viewDigest, call: "accept" });
  expect(refused.status, refused.body).toBe(409);
  expect(errorOf(refused)).toBe("view_changed");
  expect(changedBetween(before, storeOf(world.db))).toEqual([]);
}, 300_000);

test.each(["unchanged", "another invitation", "invite during approval", "withdraw another during approval"] as const)("a member's round accept prepares and records with the original page: %s", async (change) => {
  const world = await stillRoundWorld();
  const other = change === "withdraw another during approval" ? await inviteAnotherReviewer(world) : null;
  await ownerConfirmsPrice(world, "sources");
  const view = await viewOf(world, world.member, "sources");
  expect(view.call).toMatchObject({ kind: "decide" });
  if (change === "another invitation") {
    await inviteAnotherReviewer(world);
    expect(await viewOf(world, world.member, "sources")).toEqual(view);
  }
  const prepared = await prepare(world, world.member, "sources", { viewDigest: view.viewDigest, call: "accept" });
  expect(prepared.status).toBe(200);
  const { challengeId, webAuthnChallenge } = JSON.parse(prepared.body) as { challengeId: string; webAuthnChallenge: string };
  if (change === "invite during approval") await inviteAnotherReviewer(world);
  if (other !== null) await withdraw(world, other);
  const recorded = await record(world, world.member, "sources", challengeId, assertionFor(world.stack, world.memberAuth, webAuthnChallenge));
  expect(recorded.status, recorded.body).toBe(200);
  expect(JSON.parse(recorded.body).decisionIds.length).toBeGreaterThan(0);
  expect(await world.db.get(studioReviewConsumedPath(world.address.accountId, world.address.productionId, challengeId))).not.toBeNull();
}, 300_000);

test("a withdrawn invitation cannot finish a round, even after a fresh invitation to the same approver", async () => {
  const world = await stillRoundWorld();
  const { address, stack, db, member, memberAuth, owner } = world;
  const path = `/api/studio/productions/${address.productionId}/invitations`;
  const list = await send(stack, "GET", path, owner);
  expect(list.status, list.body).toBe(200);
  const email = "approver@example.test";
  const grant = JSON.parse(list.body).items.find((item: { email: string }) => item.email === email);
  expect(grant).toMatchObject({ role: "approver", withdrawn: false });
  await ownerConfirmsPrice(world, "sources");
  const view = await viewOf(world, member, "sources");
  const prepared = await prepare(world, member, "sources", { viewDigest: view.viewDigest, call: "accept" });
  expect(prepared.status, prepared.body).toBe(200);
  const challenge = textOf(prepared, "challengeId");
  const reply = assertionFor(stack, memberAuth, textOf(prepared, "webAuthnChallenge"));
  const counter = await counterOf(world, member, memberAuth);
  await withdraw(world, grant.id);
  const removed = await record(world, member, "sources", challenge, reply);
  expect(removed.status, removed.body).toBe(401);
  expect(await db.get(studioReviewConsumedPath(address.accountId, address.productionId, challenge))).toBeNull();
  expect(await counterOf(world, member, memberAuth)).toBe(counter);

  const invited = await send(stack, "POST", path, { ...owner, json: { email, role: "approver" } });
  expect(invited.status, invited.body).toBe(200);
  expect(textOf(invited, "invitationId")).not.toBe(grant.id);
  const fresh = await signIn(stack, email);
  expect(fresh.accountId).toBe(member.accountId);
  expect((await viewOf(world, fresh, "sources")).call.kind).toBe("decide");
  const before = storeOf(db);
  const refused = await record(world, fresh, "sources", challenge, reply);
  expect(refused.status, refused.body).toBe(409);
  expect(errorOf(refused)).toBe("view_changed");
  expect(await counterOf(world, fresh, memberAuth)).toBe(counter);
  expect(changedBetween(before, storeOf(db))).toEqual([]);
}, 300_000);

test("a legacy Takes-only copy cannot prompt for a decision the member cannot play on Shot review", async () => {
  const world = await takeRoundWorld();
  const view = await viewOf(world, world.member, "shot-review");
  expect(view.call.kind).toBe("waiting");
  const before = storeOf(world.db);
  const refused = await prepare(world, world.member, "shot-review", { viewDigest: view.viewDigest, call: "accept" });
  expect(refused.status, refused.body).toBe(409);
  expect(errorOf(refused)).toBe("not_open");
  expect(changedBetween(before, storeOf(world.db))).toEqual([]);
}, 300_000);
