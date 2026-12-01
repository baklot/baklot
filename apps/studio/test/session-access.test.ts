import { afterEach, describe, expect, test } from "bun:test";
import { MemoryStateDatabase } from "../../../packages/pipeline/src/hosted/memory-state.ts";
import { hostedProductionPath, type StateDatabase, type StateTransaction } from "../../../packages/pipeline/src/hosted/production-state.ts";
import { studioPolicyPath } from "../../../packages/pipeline/src/hosted/studio/contract.ts";
import { studioRuntimeOf } from "../server/app.ts";
import { readStudioConfig } from "../server/config.ts";
import { createVendorFetchGuard, type StudioServerDeps } from "../server/deps.ts";
import { createCapturedResend, type CapturedResend } from "../server/mail.ts";
import { beginPasskeyEnrollment, completePasskeyEnrollment, relyingPartyOf } from "../server/passkeys.ts";
import { studioInvitationRoutes } from "../server/routes/invitations.ts";
import { csrfTokenFor, FRESH_WINDOW_MS, loadSession, sessionCookieName, sessionPath, PERSON_IDLE_TTL_MS, type StudioSessionRecord } from "../server/session.ts";
import { authorizePath, registeredClient, requestIdOf, withServer } from "./agent-support.ts";
import { MAIL_FROM, MAIL_KEY, recordingDb, sessionSetCookie, tokenOf, type RecordingDb } from "./sign-in-harness.ts";
import { SoftwareAuthenticator } from "./software-authenticator.ts";
import { commissionBody, loopbackRequest, testDeps, type LoopbackResponse } from "./support.ts";

const ORIGIN = "http://localhost:4317";
const OWNER = "owner@example.com";
const INVITEE = "reviewer@example.com";
const START = Date.UTC(2026, 10, 16, 12);
const DAY = 24 * 60 * 60 * 1000;

interface Session {
  readonly cookie: string;
  readonly csrf: string;
  readonly accountId: string;
  readonly token: string;
}

interface World {
  readonly store: RecordingDb;
  readonly deps: StudioServerDeps;
  readonly rt: ReturnType<typeof studioRuntimeOf>;
  readonly resend: CapturedResend;
  advance(ms: number): void;
}

function world(): World {
  const store = recordingDb(new MemoryStateDatabase());
  const resend = createCapturedResend();
  const guard = createVendorFetchGuard([resend.mount]);
  let now = START;
  const config = readStudioConfig({ STUDIO_PUBLIC_ORIGIN: ORIGIN, STUDIO_ACCOUNTS: OWNER });
  const deps = testDeps({ db: store.db, config, clock: { now: () => now }, vendorFetch: guard.fetch, mail: { from: MAIL_FROM, apiKey: MAIL_KEY } });
  return { store, deps, rt: studioRuntimeOf(deps), resend, advance: (ms) => { now += ms; } };
}

async function request(port: number, method: "GET" | "POST", path: string, session?: Pick<Session, "cookie"> & { readonly csrf?: string }, json?: unknown): Promise<LoopbackResponse> {
  const body = json === undefined ? undefined : Buffer.from(JSON.stringify(json));
  return loopbackRequest(port, {
    method, path, headers: {
      "sec-fetch-site": "same-origin",
      ...(method === "POST" ? { origin: ORIGIN } : {}),
      ...(session === undefined ? {} : { cookie: session.cookie, ...(session.csrf === undefined ? {} : { "x-csrf-token": session.csrf }) }),
      ...(body === undefined ? {} : { "content-type": "application/json", "content-length": String(body.length) }),
    }, body,
  });
}

function parsed(res: LoopbackResponse): Record<string, unknown> {
  return JSON.parse(res.body) as Record<string, unknown>;
}

function field(res: LoopbackResponse, name: string): string {
  const value = parsed(res)[name];
  if (typeof value !== "string") throw new Error(`missing ${name} from ${res.status}: ${res.body}`);
  return value;
}

async function eventually(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (condition()) return;
    const turn = Promise.withResolvers<void>();
    setImmediate(turn.resolve);
    await turn.promise;
  }
  throw new Error("expected asynchronous work did not finish");
}

/** A code sign-in, the way a person makes one: the address is sent a code and the code is redeemed. */
async function signedIn(w: World, port: number, email: string): Promise<Session> {
  const sent = w.resend.messages().length;
  expect((await request(port, "POST", "/auth/code", undefined, { email })).status).toBe(202);
  await eventually(() => w.resend.messages().length > sent);
  const code = w.resend.messages().filter((mail) => mail.to === email).at(-1)?.text.match(/\b\d{8}\b/)?.[0];
  if (code === undefined) throw new Error(`no code for ${email}`);
  const res = await request(port, "POST", "/auth/verify", undefined, { email, code });
  expect(res.status).toBe(200);
  const cookie = sessionSetCookie(res);
  if (cookie === undefined) throw new Error("no session cookie");
  const token = tokenOf(cookie);
  return { cookie: `${sessionCookieName(w.deps.config)}=${token}`, csrf: csrfTokenFor(token), accountId: field(res, "accountId"), token };
}

async function production(port: number, owner: Session, token: string): Promise<string> {
  const res = await request(port, "POST", "/api/studio/productions", owner, commissionBody("Access test", token));
  expect(res.status).toBe(200);
  return field(res, "productionId");
}

const invitationsPath = (id: string) => `/api/studio/productions/${id}/invitations`;
const withdrawPath = (id: string, invitation: string) => `${invitationsPath(id)}/${invitation}/withdraw`;

async function invite(port: number, owner: Session, id: string, email = INVITEE): Promise<LoopbackResponse> {
  return request(port, "POST", invitationsPath(id), owner, { email, role: "approver" });
}

function boot(port: number, session: Pick<Session, "cookie">): Promise<LoopbackResponse> {
  return request(port, "GET", "/auth/session", session);
}

async function recordOf(w: World, session: Session): Promise<unknown> {
  return w.deps.db.get(sessionPath(session.token));
}

function writeCount(w: World): number {
  return w.store.writes().length;
}

/** Counts every read a request makes, to see what a session decision costs. */
function countingDb(inner: StateDatabase): { readonly db: StateDatabase; reads(): number } {
  let reads = 0;
  const db: StateDatabase = {
    get: async <T>(path: string) => { reads++; return inner.get<T>(path); },
    listActions: inner.listActions.bind(inner),
    transaction: <T>(body: (tx: StateTransaction) => Promise<T>) => inner.transaction((tx) => body({ ...tx, get: async <V>(path: string) => { reads++; return tx.get<V>(path); } })),
  };
  return { db, reads: () => reads };
}

async function withdraw(port: number, owner: Session, id: string, invitationId: string): Promise<void> {
  expect((await request(port, "POST", withdrawPath(id, invitationId), owner, {})).status).toBe(200);
}

describe("a session is honoured, and renewed, only while its account is admitted now", () => {
  test("removing the owner from the list ends an existing session and stops its renewal", async () => {
    const w = world();
    await withServer(w.deps, [studioInvitationRoutes(w.rt)], async (port) => {
      const owner = await signedIn(w, port, OWNER);
      w.advance(2 * DAY);
      const renewed = await boot(port, owner);
      expect(renewed.status).toBe(200);
      expect(sessionSetCookie(renewed)).toBeDefined();

      // The address leaves the owner list (STUDIO_ACCOUNTS): the session on it is not honoured on the next request.
      const owners: string[] = w.deps.config.accounts as string[];
      owners.splice(owners.indexOf(OWNER), 1);
      w.advance(2 * DAY);
      const writes = writeCount(w);
      const ended = await boot(port, owner);
      expect(ended.status).toBe(401);
      expect(parsed(ended)).toEqual({ error: "unauthenticated" });
      expect(sessionSetCookie(ended)).toBeUndefined();
      // The loss is definite, so it is written once as the session's tombstone; nothing was extended.
      expect(await recordOf(w, owner)).toEqual({ format: "studio-session-v1", revokedAt: w.deps.clock.now() });
      expect(writeCount(w)).toBe(writes + 1);
      for (const path of ["/api/studio/home", "/api/studio/account/agents"]) expect((await request(port, "GET", path, owner)).status).toBe(401);
      expect(await loadSession(w.deps, owner.token, w.deps.clock.now())).toBeNull();
      expect(writeCount(w)).toBe(writes + 1);
      // Listing the address again does not bring the old cookie back.
      owners.push(OWNER);
      expect(await loadSession(w.deps, owner.token, w.deps.clock.now())).toBeNull();
    });
  });

  test("withdrawing a member's last invitation ends their session; another live invitation keeps it", async () => {
    const w = world();
    await withServer(w.deps, [studioInvitationRoutes(w.rt)], async (port) => {
      const owner = await signedIn(w, port, OWNER);
      const first = await production(port, owner, "first");
      const second = await production(port, owner, "second");
      const firstInvitation = field(await invite(port, owner, first), "invitationId");
      const secondInvitation = field(await invite(port, owner, second), "invitationId");
      const member = await signedIn(w, port, INVITEE);
      expect(parsed(await boot(port, member))).toMatchObject({ standing: "member" });

      // One of two invitations withdrawn: the other still admits them, and renewal goes on.
      await withdraw(port, owner, first, firstInvitation);
      w.advance(2 * DAY);
      const stillIn = await boot(port, member);
      expect(stillIn.status).toBe(200);
      expect(parsed(stillIn)).toMatchObject({ standing: "member", email: INVITEE });
      expect(sessionSetCookie(stillIn)).toBeDefined();

      // The last one withdrawn: the session ends on the next request and is not renewed.
      // The owner's own sign-in is stale by now (a withdrawal is durable access, so it needs a fresh one): sign in again first.
      await withdraw(port, await signedIn(w, port, OWNER), second, secondInvitation);
      w.advance(2 * DAY);
      const writes = writeCount(w);
      const ended = await boot(port, member);
      expect(ended.status).toBe(401);
      expect(sessionSetCookie(ended)).toBeUndefined();
      // The loss is definite, so it is written once as the session's tombstone: nothing was extended, and the invitation coming back does not revive it.
      expect(await recordOf(w, member)).toEqual({ format: "studio-session-v1", revokedAt: w.deps.clock.now() });
      expect(writeCount(w)).toBe(writes + 1);
      expect(await loadSession(w.deps, member.token, w.deps.clock.now())).toBeNull();
      expect(writeCount(w)).toBe(writes + 1);
    });
  });

  test("what the decision costs: an owner reads the session, the account and the identity, a member reads their invitation again", async () => {
    const w = world();
    await withServer(w.deps, [studioInvitationRoutes(w.rt)], async (port) => {
      const owner = await signedIn(w, port, OWNER);
      const id = await production(port, owner, "cost");
      expect((await invite(port, owner, id)).status).toBe(200);
      const member = await signedIn(w, port, INVITEE);
      const counted = countingDb(w.deps.db);
      const deps = { ...w.deps, db: counted.db };
      expect(await loadSession(deps, owner.token, w.deps.clock.now())).not.toBeNull();
      const ownerReads = counted.reads();
      expect(await loadSession(deps, member.token, w.deps.clock.now())).not.toBeNull();
      const memberReads = counted.reads() - ownerReads;
      console.log(`session decision reads: owner ${ownerReads}, member with one invitation ${memberReads}`);
      // An owner: the session, the account and the address's identity (the round trip; the owner list is configuration). A member: those three, then the invitee index, the invitation, and its access.
      expect(ownerReads).toBe(3);
      expect(memberReads).toBeGreaterThan(ownerReads);
      expect(memberReads).toBeLessThanOrEqual(20);
    });
  });
});

describe("handing out durable access needs a fresh sign-in", () => {
  test("a stale session cannot invite, withdraw, or allow an agent; it can deny one; a fresh one can", async () => {
    const w = world();
    await withServer(w.deps, [studioInvitationRoutes(w.rt)], async (port) => {
      const owner = await signedIn(w, port, OWNER);
      const id = await production(port, owner, "fresh");
      const invitationId = field(await invite(port, owner, id, "first@example.com"), "invitationId");
      const clientId = await registeredClient(port);
      const verifier = "v".repeat(43);
      const mails = w.resend.messages().length;

      w.advance(FRESH_WINDOW_MS + 1000);
      // The request is opened by the stale session (opening needs no fresh sign-in): only allowing it does.
      const authorize = await loopbackRequest(port, { method: "GET", path: authorizePath(clientId, verifier), headers: { cookie: owner.cookie } });
      const consent = `/oauth/consent/${requestIdOf(authorize.headers.location)}`;
      const stale = await boot(port, owner);
      expect(parsed(stale)).toMatchObject({ fresh: false });
      const before = writeCount(w);
      const refusedInvite = await invite(port, owner, id, "second@example.com");
      const refusedWithdraw = await request(port, "POST", withdrawPath(id, invitationId), owner, {});
      const refusedAllow = await request(port, "POST", consent, owner, { decision: "allow" });
      for (const reply of [refusedInvite, refusedWithdraw, refusedAllow]) {
        expect(reply.status).toBe(403);
        expect(parsed(reply)).toEqual({ error: "fresh_sign_in_required" });
      }
      // Nothing was written, no mail was sent, and the invitation stands.
      expect(writeCount(w)).toBe(before);
      expect(w.resend.messages()).toHaveLength(mails);
      const listed = parsed(await request(port, "GET", invitationsPath(id), owner))["items"] as { withdrawn: boolean }[];
      expect(listed.map((item) => item.withdrawn)).toEqual([false]);

      // A stale session may still refuse an agent.
      const denied = await request(port, "POST", consent, owner, { decision: "deny" });
      expect(denied.status).toBe(200);
      expect(field(denied, "redirect")).toContain("error=access_denied");

      // Signing in again makes the session fresh, and the same requests go through.
      const again = await signedIn(w, port, OWNER);
      expect(parsed(await boot(port, again))).toMatchObject({ fresh: true });
      expect((await invite(port, again, id, "second@example.com")).status).toBe(200);
      expect((await request(port, "POST", withdrawPath(id, invitationId), again, {})).status).toBe(200);
      const clientAgain = await registeredClient(port);
      const second = await loopbackRequest(port, { method: "GET", path: authorizePath(clientAgain, verifier), headers: { cookie: again.cookie } });
      const allowed = await request(port, "POST", `/oauth/consent/${requestIdOf(second.headers.location)}`, again, { decision: "allow" });
      expect(allowed.status).toBe(200);
      expect(field(allowed, "redirect")).toContain("code=");
    });
  });
});

describe("sign in with a passkey applies the admission a code sign-in applies", () => {
  /** A member who has signed in once by code and enrolled a passkey, with the owner's two productions and invitations. */
  async function invitedMember(w: World, port: number) {
    const owner = await signedIn(w, port, OWNER);
    const first = await production(port, owner, "pk-first");
    const second = await production(port, owner, "pk-second");
    const firstInvitation = field(await invite(port, owner, first), "invitationId");
    const secondInvitation = field(await invite(port, owner, second), "invitationId");
    const member = await signedIn(w, port, INVITEE);
    const rp = relyingPartyOf(w.deps.config);
    const auth = new SoftwareAuthenticator();
    const clock = w.deps.clock;
    const enrolling = { accountId: member.accountId, freshUntil: clock.now() + FRESH_WINDOW_MS, operatorIssued: false };
    const begun = await beginPasskeyEnrollment(w.deps.db, rp, enrolling, clock);
    await completePasskeyEnrollment(w.deps.db, rp, enrolling, { challengeId: begun.challengeId, response: auth.register({ challenge: begun.options.challenge, rpId: rp.id, origin: rp.origin }) }, clock);
    const signIn = async (): Promise<LoopbackResponse> => {
      const options = await request(port, "POST", "/auth/passkey/options");
      const challenge = ((parsed(options)["options"] as Record<string, unknown>)["challenge"]) as string;
      return request(port, "POST", "/auth/passkey/verify", undefined, { challenge, response: auth.assert({ challenge, rpId: rp.id, origin: rp.origin, userHandle: member.accountId }) });
    };
    return { owner, first, second, firstInvitation, secondInvitation, member, signIn };
  }

  test("a live invitation signs in; a withdrawn one and a policy-revoked one with its indexes still standing do not", async () => {
    const w = world();
    await withServer(w.deps, [studioInvitationRoutes(w.rt)], async (port) => {
      const m = await invitedMember(w, port);
      const live = await m.signIn();
      expect(live.status).toBe(200);
      expect(parsed(await boot(port, { cookie: `${sessionCookieName(w.deps.config)}=${tokenOf(sessionSetCookie(live) ?? "")}` }))).toMatchObject({ standing: "member", email: INVITEE });

      // Withdrawn: the first invitation goes, the second still admits.
      await withdraw(port, m.owner, m.first, m.firstInvitation);
      expect((await m.signIn()).status).toBe(200);

      // Policy-revoked with the indexes left in place: the grant is read from the current policy, so a stale index admits nobody.
      const production = await w.deps.db.get<{ readonly state: { readonly policyVersion: number } }>(hostedProductionPath(m.owner.accountId, m.second));
      if (production === null) throw new Error("the production is missing");
      const policyPath = studioPolicyPath(m.owner.accountId, m.second, production.state.policyVersion);
      const policy = await w.deps.db.get<{ readonly memberships: readonly Record<string, unknown>[] }>(policyPath);
      if (policy === null) throw new Error("the policy is missing");
      const revokedAt = new Date(w.deps.clock.now()).toISOString();
      await w.deps.db.transaction(async (tx) => {
        tx.set(policyPath, { ...policy, memberships: policy.memberships.map((membership) => (membership["principal"] as Record<string, unknown>)["accountId"] === m.member.accountId ? { ...membership, revokedAt } : membership) });
      });
      const writes = writeCount(w);
      const revoked = await m.signIn();
      expect(revoked.status).toBe(400);
      expect(parsed(revoked)).toEqual({ error: "invalid_passkey" });
      expect(sessionSetCookie(revoked)).toBeUndefined();
      expect(writeCount(w)).toBe(writes);
      // Withdrawn and policy-revoked both: the credential stays, and no grant admits the account.
    });
  });

  test("withdrawing every invitation refuses a passkey that signed in before, and writes nothing", async () => {
    const w = world();
    await withServer(w.deps, [studioInvitationRoutes(w.rt)], async (port) => {
      const m = await invitedMember(w, port);
      expect((await m.signIn()).status).toBe(200);
      await withdraw(port, m.owner, m.first, m.firstInvitation);
      await withdraw(port, m.owner, m.second, m.secondInvitation);
      const writes = writeCount(w);
      const refused = await m.signIn();
      expect(refused.status).toBe(400);
      expect(parsed(refused)).toEqual({ error: "invalid_passkey" });
      expect(sessionSetCookie(refused)).toBeUndefined();
      expect(writeCount(w)).toBe(writes);
    });
  });
});

describe("the access a remembered session keeps", () => {
  test("a stale session still reads, and still makes and spends inside the caps the owner confirmed: only invitations and agent connections need a fresh sign-in", async () => {
    const w = world();
    await withServer(w.deps, [studioInvitationRoutes(w.rt)], async (port) => {
      const owner = await signedIn(w, port, OWNER);
      w.advance(FRESH_WINDOW_MS + 1000);
      expect(parsed(await boot(port, owner))).toMatchObject({ fresh: false });
      // Creating a production is an ordinary write: no fresh sign-in is asked for it.
      const id = await production(port, owner, "stale-create");
      expect((await request(port, "GET", invitationsPath(id), owner)).status).toBe(200);
      expect(PERSON_IDLE_TTL_MS).toBeGreaterThan(FRESH_WINDOW_MS);
      const record = await recordOf(w, owner) as StudioSessionRecord;
      expect(record.freshUntil).toBeLessThan(w.deps.clock.now());
    });
  });
});
