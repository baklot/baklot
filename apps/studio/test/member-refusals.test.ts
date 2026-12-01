import { afterAll, expect, test } from "bun:test";
import type { StudioGateRelease } from "../../../packages/core/src/studio/gate-release.ts";
import { MemoryStateDatabase } from "../../../packages/pipeline/src/hosted/memory-state.ts";
import type { StateDatabase } from "../../../packages/pipeline/src/hosted/production-state.ts";
import { studioDigest } from "../../../packages/pipeline/src/hosted/studio/contract.ts";
import { studioWebAuthnChallenge } from "../../../packages/pipeline/src/hosted/studio/greenlight.ts";
import { inviteToStudioProduction } from "../../../packages/pipeline/src/hosted/studio/invitations.ts";
import { escalationDecision } from "../../../packages/pipeline/src/hosted/studio/production-handlers.ts";
import { readStudioReviewChallenge } from "../../../packages/pipeline/src/hosted/studio/review.ts";
import type { StudioStageView } from "../../../packages/pipeline/src/hosted/studio/stage-view.ts";
import { STUDIO_STAGE_MODULES } from "../../../packages/pipeline/src/hosted/studio/stages/index.ts";
import { STUDIO_TITLE_FORMAT, studioTitlePath } from "../../../packages/pipeline/src/hosted/studio/title.ts";
import { ACCOUNT, ADDRESS, person } from "../../../packages/pipeline/test/studio/fixtures/produce-flow.ts";
import { acceptedWorld, exhaustedStillWorld, stillRoundOpen } from "../../../packages/pipeline/test/studio/fixtures/l-prod-world.ts";
import { studioRuntimeOf } from "../server/app.ts";
import { identityPath, mintAccountId, writeIdentity } from "../server/identity.ts";
import { startStudioLocalStack, type StudioLocalStack } from "../server/local-stack.ts";
import { passkeyCredentialPath, passkeySummaryPath } from "../server/passkeys.ts";
import { csrfTokenFor, openSession, sessionCookieName } from "../server/session.ts";
import { testBundleDirectory } from "./bundle.ts";
import { assertionFor } from "./greenlight-support.ts";
import { enrollPasskey, send, type Session } from "./integration-change-support.ts";
import type { SoftwareAuthenticator } from "./software-authenticator.ts";
import type { LoopbackResponse } from "./support.ts";

/*
 * Slice S0 of the member decision binding: the service refuses a member at the front door, over the real routes with a real passkey
 * step, before a handler writes a consent or the verifier spends a counter. A member is an invited approver or screener who is not
 * the owner. The first world is Shot review in escalation (a still sent back until its tries are used), the one place a member's
 * `choose` would pick a paid model; the second is Sources with its still round open, a round the member may decide.
 */

const OWNER_EMAIL = "owner@example.test";
const MEMBER_EMAIL = "approver@example.test";
const PRODUCTION = ADDRESS.productionId;
/** The world's own clock: its records are dated here, so the server reads the same time. */
const NOW = Date.UTC(2026, 10, 12, 9, 0, 0);

interface World {
  readonly stack: StudioLocalStack;
  readonly db: MemoryStateDatabase;
  readonly owner: Session;
  readonly ownerAuth: SoftwareAuthenticator;
  readonly member: Session;
  readonly memberAuth: SoftwareAuthenticator;
  readonly release: StudioGateRelease;
}

const stacks: StudioLocalStack[] = [];
afterAll(async () => { for (const stack of stacks) await stack.close(); });

async function sessionOf(stack: StudioLocalStack, accountId: string, email: string): Promise<Session> {
  let token = "";
  await stack.deps.db.transaction(async (tx) => { token = openSession(tx, { accountId, email, origin: "email_code", now: NOW, fresh: true }); });
  return { cookie: `${sessionCookieName(stack.deps.config)}=${token}`, csrf: csrfTokenFor(token), accountId };
}

/** The studio over a fixture world's own store, with the owner and one invited approver signed in, each with a passkey. */
async function serve(db: StateDatabase, release: StudioGateRelease): Promise<World> {
  if (!(db instanceof MemoryStateDatabase)) throw new Error("the fixture world is in memory");
  const memberId = mintAccountId();
  await db.transaction(async (tx) => {
    // The fixture made the owner's account. Sign-in finds an account by its address, and a passkey is enrolled on it.
    tx.create(identityPath(OWNER_EMAIL), { format: "studio-identity-v1", accountId: ACCOUNT, email: OWNER_EMAIL, createdAt: NOW });
    tx.create(passkeySummaryPath(ACCOUNT), { format: "studio-passkey-summary-v1", active: 0, complete: true });
    writeIdentity(tx, MEMBER_EMAIL, memberId, NOW);
  });
  await inviteToStudioProduction({ db, clock: () => NOW }, ADDRESS, { owner: person(ACCOUNT), email: MEMBER_EMAIL, role: "approver", mintAccount: async () => memberId });
  const stack = await startStudioLocalStack({ db, accounts: [OWNER_EMAIL], release, clock: { now: () => NOW }, bundleDir: await testBundleDirectory() });
  stacks.push(stack);
  const owner = await sessionOf(stack, ACCOUNT, OWNER_EMAIL);
  const member = await sessionOf(stack, memberId, MEMBER_EMAIL);
  return { stack, db, release, owner, ownerAuth: await enrollPasskey(stack, owner), member, memberAuth: await enrollPasskey(stack, member) };
}

async function escalationWorld(): Promise<World> {
  const stuck = await exhaustedStillWorld();
  return serve(stuck.world.db, stuck.world.release);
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

const stagePath = (stageId: string, tail: string) => `/api/studio/productions/${PRODUCTION}/stages/${stageId}${tail}`;

async function viewOf(world: World, session: Session, stageId: string): Promise<StudioStageView> {
  const reply = await send(world.stack, "GET", stagePath(stageId, ""), { cookie: session.cookie });
  expect(reply.status).toBe(200);
  return JSON.parse(reply.body) as StudioStageView;
}

const prepare = (world: World, session: Session, stageId: string, json: unknown) => send(world.stack, "POST", stagePath(stageId, "/calls/prepare"), { ...session, json });
const record = (world: World, session: Session, stageId: string, challengeId: string, response: unknown) => send(world.stack, "POST", stagePath(stageId, "/calls/record"), { ...session, json: { challengeId, response } });

function errorOf(reply: LoopbackResponse): string {
  const body: unknown = JSON.parse(reply.body);
  if (typeof body !== "object" || body === null || !("error" in body) || typeof body.error !== "string") throw new Error(`no refusal in ${reply.body}`);
  return body.error;
}

/** Every document of the store by path, as a digest. A refused call must leave all of it as it found it: no consent, challenge, decision, journal act, action or counter. */
function storeOf(db: MemoryStateDatabase): Map<string, string> {
  const stored: unknown = Reflect.get(db, "documents");
  if (!(stored instanceof Map)) throw new Error("the memory store keeps no documents map");
  return new Map([...stored].map(([path, value]) => [path, studioDigest(value)]));
}

function changedBetween(before: Map<string, string>, after: Map<string, string>): string[] {
  return [...new Set([...before.keys(), ...after.keys()])].filter((path) => before.get(path) !== after.get(path)).sort();
}

/** The first enabled model choice of Shot review's escalation: the paid way on. */
function paidChoice(view: StudioStageView): string {
  if (view.call.kind !== "decide" || view.call.choices == null) throw new Error("Shot review offers no escalation choices");
  const choice = view.call.choices.find((item) => item.enabled && item.id.startsWith("model:")) ?? view.call.choices.find((item) => item.enabled);
  if (choice === undefined) throw new Error("no escalation choice is enabled");
  return choice.id;
}

async function counterOf(world: World, session: Session, auth: SoftwareAuthenticator): Promise<number> {
  const stored = await world.db.get<{ readonly counter: number }>(passkeyCredentialPath(session.accountId, auth.credentialId));
  if (stored === null) throw new Error("the passkey is not enrolled");
  return stored.counter;
}

test("a member's choose is refused and writes no consent and no challenge", async () => {
  const world = await escalationWorld();
  const ownerView = await viewOf(world, world.owner, "shot-review");
  const choice = paidChoice(ownerView);
  const memberView = await viewOf(world, world.member, "shot-review");
  const before = storeOf(world.db);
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

test("control: a member's round accept still prepares and records", async () => {
  const world = await stillRoundWorld();
  const view = await viewOf(world, world.member, "sources");
  expect(view.call).toMatchObject({ kind: "decide" });
  const prepared = await prepare(world, world.member, "sources", { viewDigest: view.viewDigest, call: "accept" });
  expect(prepared.status).toBe(200);
  const { challengeId, webAuthnChallenge } = JSON.parse(prepared.body) as { challengeId: string; webAuthnChallenge: string };
  const recorded = await record(world, world.member, "sources", challengeId, assertionFor(world.stack, world.memberAuth, webAuthnChallenge));
  expect(recorded.status).toBe(200);
  expect(JSON.parse(recorded.body).decisionIds.length).toBeGreaterThan(0);
}, 300_000);
