import { afterEach, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { accountPath, digestOf, identityPath, OPERATOR_PROOF_KIND, writeIdentity, type StudioAccountRecord, type StudioIdentityRecord } from "../server/identity.ts";
import { csrfTokenFor, FRESH_WINDOW_MS, loadRenewedSession, loadSession, openSession, PERSON_HARD_TTL_MS, PERSON_IDLE_TTL_MS, sessionPath, type StudioSessionRecord } from "../server/session.ts";
import { fieldsOf, HTTPS_ORIGIN, jsonOf, LISTED, OTHER_LISTED, PROOF, latestCode, ReadHookDb, requestCode, sessionSetCookie, startHarness, tokenOf, verifyCode, type SignInHarness } from "./sign-in-harness.ts";
import type { LoopbackResponse } from "./support.ts";
import { relyingPartyOf, beginPasskeyEnrollment } from "../server/passkeys.ts";
import { MemoryStateDatabase } from "../../../packages/pipeline/src/hosted/memory-state.ts";
import type { StateDatabase, StateTransaction } from "../../../packages/pipeline/src/hosted/production-state.ts";

const PROOF_ACCOUNT = "acct_PROOFACCOUNTAAAAAAAAAAAAAA";
const CLIENT = "203.0.113.20";
const PLAIN = "baklot-studio";
let open: SignInHarness[] = [];

afterEach(async () => {
  for (const h of open) await h.close();
  open = [];
});

async function harness(origin?: string): Promise<SignInHarness> {
  const h = await startHarness({ accounts: [LISTED], ...(origin === undefined ? {} : { origin }) });
  open.push(h);
  return h;
}

/** Signs in and returns the session token from the Set-Cookie line. */
async function signIn(h: SignInHarness): Promise<string> {
  await requestCode(h, LISTED, CLIENT);
  const res = await verifyCode(h, LISTED, latestCode(h), CLIENT);
  const cookie = sessionSetCookie(res);
  if (cookie === undefined) throw new Error(`no session cookie: ${res.status}`);
  return tokenOf(cookie);
}

function attributesOf(cookie: string): readonly string[] {
  return cookie.split(";").map((part) => part.trim());
}

describe("studio session", () => {
  test("over https the cookie is __Host-baklot-studio, HttpOnly, Secure, SameSite=Lax; over loopback http it drops __Host- and Secure", async () => {
    const secure = await harness(HTTPS_ORIGIN);
    await requestCode(secure, LISTED, CLIENT);
    const over = await verifyCode(secure, LISTED, latestCode(secure), CLIENT);
    const secureCookie = sessionSetCookie(over) ?? "";
    expect(secureCookie.startsWith("__Host-baklot-studio=")).toBe(true);
    expect(attributesOf(secureCookie)).toEqual(expect.arrayContaining(["Path=/", "HttpOnly", "Secure", "SameSite=Lax"]));

    const plain = await harness();
    await requestCode(plain, LISTED, CLIENT);
    const local = await verifyCode(plain, LISTED, latestCode(plain), CLIENT);
    const plainCookie = sessionSetCookie(local) ?? "";
    expect(plainCookie.startsWith(`${PLAIN}=`)).toBe(true);
    expect(plainCookie).not.toContain("__Host-");
    expect(attributesOf(plainCookie)).toEqual(expect.arrayContaining(["Path=/", "HttpOnly", "SameSite=Lax"]));
    expect(attributesOf(plainCookie)).not.toContain("Secure");
  });
  test("the account record supplies the current email to the session", async () => {
    const h = await startHarness({ accounts: [LISTED, OTHER_LISTED] });
    open.push(h);
    const token = await signIn(h);
    const cookie = `${PLAIN}=${token}`;
    const before = await loadSession(h.deps, token, h.clock.now());
    if (before === null) throw new Error("the session is missing");
    const path = accountPath(before.accountId);
    const account = await h.deps.db.get<StudioAccountRecord>(path);
    if (account === null) throw new Error("the account is missing");
    await h.deps.db.transaction(async (tx) => {
      tx.set(path, { ...account, email: OTHER_LISTED });
      tx.set<StudioIdentityRecord>(identityPath(OTHER_LISTED), { format: "studio-identity-v1", accountId: before.accountId, email: OTHER_LISTED, createdAt: h.clock.now() });
    });
    expect((await loadSession(h.deps, token, h.clock.now()))?.email).toBe(OTHER_LISTED);
    const current = await h.request({ method: "GET", path: "/auth/session", headers: { cookie } });
    expect(fieldsOf(jsonOf(current))["email"]).toBe(OTHER_LISTED);
  });

  test("a session whose account is missing is signed out on session and studio routes", async () => {
    const h = await harness();
    const token = await h.deps.db.transaction(async (tx) => openSession(tx, {
      accountId: "acct_missing", email: "missing@example.test", origin: "email_code", now: h.clock.now(), fresh: true,
    }));
    expect(await loadSession(h.deps, token, h.clock.now())).toBeNull();
    const headers = { cookie: `${PLAIN}=${token}` };
    for (const path of ["/auth/session", "/api/studio/home", "/api/studio/productions/studio-missing/stages/brief"]) {
      const reply = await h.request({ method: "GET", path, headers });
      expect(reply.status).toBe(401);
      expect(jsonOf(reply)).toEqual({ error: "unauthenticated" });
    }
    const write = await h.request({
      method: "POST", path: "/api/studio/productions/studio-missing/stages/brief/calls",
      headers: { ...headers, origin: h.origin, "x-csrf-token": csrfTokenFor(token) },
      json: { viewDigest: "sha256:missing", call: "accept" },
    });
    expect(write.status).toBe(401);
    expect(jsonOf(write)).toEqual({ error: "unauthenticated" });
  });


  test("a state-changing request without the CSRF token, with a wrong one, or with a foreign Origin is refused 403 and writes nothing", async () => {
    const h = await harness();
    const token = await signIn(h);
    const cookie = `${PLAIN}=${token}`;
    const csrf = createHmac("sha256", token).update("backlot-studio-csrf-v1").digest("hex");
    expect(csrfTokenFor(token)).toBe(csrf);

    const transactions = h.store.transactions();
    const writes = h.store.writes().length;

    const withoutToken = await h.request({ method: "POST", path: "/auth/sign-out", headers: { origin: h.origin, cookie, "x-forwarded-for": CLIENT } });
    expect(withoutToken.status).toBe(403);
    expect(jsonOf(withoutToken)).toEqual({ error: "csrf_refused" });

    const wrongToken = await h.request({
      method: "POST",
      path: "/auth/sign-out",
      headers: { origin: h.origin, cookie, "x-forwarded-for": CLIENT, "x-csrf-token": "0".repeat(64) },
    });
    expect(wrongToken.status).toBe(403);
    expect(jsonOf(wrongToken)).toEqual({ error: "csrf_refused" });

    const foreignOrigin = await h.request({
      method: "POST",
      path: "/auth/sign-out",
      headers: { origin: "https://evil.example", cookie, "x-forwarded-for": CLIENT, "x-csrf-token": csrf },
    });
    expect(foreignOrigin.status).toBe(403);
    expect(jsonOf(foreignOrigin)).toEqual({ error: "origin_refused" });

    expect(h.store.transactions()).toBe(transactions);
    expect(h.store.writes()).toHaveLength(writes);

    const stillSignedIn = await h.request({ method: "GET", path: "/auth/session", headers: { cookie } });
    expect(stillSignedIn.status).toBe(200);
  });

  test("an expired session is refused, and sign-out deletes its record", async () => {
    const h = await harness();
    const token = await signIn(h);
    const cookie = `${PLAIN}=${token}`;

    const live = await h.request({ method: "GET", path: "/auth/session", headers: { cookie } });
    expect(live.status).toBe(200);
    expect(fieldsOf(jsonOf(live))["email"]).toBe(LISTED);
    expect(fieldsOf(jsonOf(live))["fresh"]).toBe(true);

    h.clock.advance(FRESH_WINDOW_MS);
    const stale = await h.request({ method: "GET", path: "/auth/session", headers: { cookie } });
    expect(fieldsOf(jsonOf(stale))["fresh"]).toBe(false);

    // The studio is not loaded again, so nothing renews the session: it ends 30 days after sign-in, to the millisecond.
    h.clock.advance(PERSON_IDLE_TTL_MS - FRESH_WINDOW_MS - 1);
    expect(await loadSession(h.deps, token, h.clock.now())).not.toBeNull();
    h.clock.advance(1);
    expect(await loadSession(h.deps, token, h.clock.now())).toBeNull();
    const expired = await h.request({ method: "GET", path: "/auth/session", headers: { cookie } });
    expect(expired.status).toBe(401);
    expect(jsonOf(expired)).toEqual({ error: "unauthenticated" });

    const fresh = await harness();
    const signedIn = await signIn(fresh);
    const freshCookie = `${PLAIN}=${signedIn}`;
    const csrf = csrfTokenFor(signedIn);
    const out = await fresh.request({
      method: "POST",
      path: "/auth/sign-out",
      headers: { origin: fresh.origin, cookie: freshCookie, "x-forwarded-for": CLIENT, "x-csrf-token": csrf },
    });
    expect(out.status).toBe(200);
    expect(sessionSetCookie(out)).toContain("Max-Age=0");
    expect((await fresh.request({ method: "GET", path: "/auth/session", headers: { cookie: freshCookie } })).status).toBe(401);

    const record = await fresh.deps.db.get(sessionPath(signedIn));
    const stored = fieldsOf(record);
    expect(stored["accountId"]).toBeUndefined();
    expect(stored["email"]).toBeUndefined();
    expect(stored["revokedAt"]).toBe(fresh.clock.now());
    expect(sessionPath(signedIn)).toBe(`studioSessions/${digestOf(signedIn)}`);
  });
});

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

function writesTo(h: SignInHarness, token: string): number {
  return h.store.writes().filter((write) => write.path === sessionPath(token)).length;
}

function maxAgeOf(res: LoopbackResponse): number | null {
  const cookie = sessionSetCookie(res);
  const match = cookie === undefined ? null : /Max-Age=(\d+)/.exec(cookie);
  return match === null ? null : Number(match[1]);
}

async function recordOf(h: SignInHarness, token: string): Promise<StudioSessionRecord> {
  const record = await h.deps.db.get<StudioSessionRecord>(sessionPath(token));
  if (record === null) throw new Error("the session record is missing");
  return record;
}

const SAME_ORIGIN = { "sec-fetch-site": "same-origin" } as const;

/** The studio's own boot call: a browser marks it same-origin, which is what lets it renew the session. */
function boot(h: SignInHarness, token: string) {
  return h.request({ method: "GET", path: "/auth/session", headers: { cookie: `${PLAIN}=${token}`, ...SAME_ORIGIN } });
}

describe("a session is remembered", () => {
  test("sign-in gives a 30 day cookie and record", async () => {
    const h = await harness();
    await requestCode(h, LISTED, CLIENT);
    const res = await verifyCode(h, LISTED, latestCode(h), CLIENT);
    // Written out, so a change to the constants shows here: 30 days idle, 90 days hard.
    expect(maxAgeOf(res)).toBe(2_592_000);
    expect(PERSON_HARD_TTL_MS).toBe(7_776_000_000);
    const record = await recordOf(h, tokenOf(sessionSetCookie(res) ?? ""));
    expect(record.expiresAt - record.createdAt).toBe(2_592_000_000);
  });

  test("the boot call renews a session at most once a day, and says so in the cookie", async () => {
    const h = await harness();
    const token = await signIn(h);
    const signedInAt = h.clock.now();
    const written = writesTo(h, token);

    h.clock.advance(HOUR);
    const early = await boot(h, token);
    expect(early.status).toBe(200);
    expect(sessionSetCookie(early)).toBeUndefined();
    expect(writesTo(h, token)).toBe(written);

    h.clock.advance(DAY - HOUR - 1);
    expect(sessionSetCookie(await boot(h, token))).toBeUndefined();
    expect(writesTo(h, token)).toBe(written);

    h.clock.advance(1);
    const renewed = await boot(h, token);
    expect(maxAgeOf(renewed)).toBe(PERSON_IDLE_TTL_MS / 1000);
    expect((await recordOf(h, token)).expiresAt).toBe(signedInAt + DAY + PERSON_IDLE_TTL_MS);
    expect(writesTo(h, token)).toBe(written + 1);
    expect(fieldsOf(jsonOf(renewed))["fresh"]).toBe(false);

    h.clock.advance(23 * HOUR);
    expect(sessionSetCookie(await boot(h, token))).toBeUndefined();
    expect(writesTo(h, token)).toBe(written + 1);
  });

  test("a session that is used each month lives past 30 days and ends 90 days after sign-in", async () => {
    const h = await harness();
    const token = await signIn(h);
    const signedInAt = h.clock.now();
    for (const day of [20, 40]) {
      h.clock.advance(20 * DAY);
      expect((await boot(h, token)).status).toBe(200);
      expect((await recordOf(h, token)).expiresAt).toBe(signedInAt + day * DAY + PERSON_IDLE_TTL_MS);
    }
    h.clock.advance(20 * DAY);
    const last = await boot(h, token);
    expect(last.status).toBe(200);
    expect(maxAgeOf(last)).toBe((PERSON_HARD_TTL_MS - 60 * DAY) / 1000);
    expect((await recordOf(h, token)).expiresAt).toBe(signedInAt + PERSON_HARD_TTL_MS);

    h.clock.advance(30 * DAY - 1);
    expect((await boot(h, token)).status).toBe(200);
    expect((await recordOf(h, token)).expiresAt).toBe(signedInAt + PERSON_HARD_TTL_MS);
    h.clock.advance(1);
    expect((await boot(h, token)).status).toBe(401);
  });

  test("an operator session is never renewed", async () => {
    const h = await startHarness({ accounts: [LISTED], proofAccount: PROOF });
    open.push(h);
    await h.deps.db.transaction(async (tx) => { writeIdentity(tx, PROOF, PROOF_ACCOUNT, h.clock.now(), 0, { kind: OPERATOR_PROOF_KIND, email: PROOF }); });
    const token = await h.deps.db.transaction(async (tx) => openSession(tx, { accountId: PROOF_ACCOUNT, email: PROOF, origin: "operator", now: h.clock.now(), fresh: false }));
    const before = await recordOf(h, token);
    expect(before.expiresAt - before.createdAt).toBe(12 * HOUR);
    const written = writesTo(h, token);
    h.clock.advance(6 * HOUR);
    const loaded = await loadRenewedSession(h.deps, token, { renew: true });
    expect(loaded?.session.operatorIssued).toBe(true);
    expect(loaded?.renewal).toBeNull();
    expect(await recordOf(h, token)).toEqual(before);
    expect(writesTo(h, token)).toBe(written);
  });

  test("a signed-out session is not renewed", async () => {
    const h = await harness();
    const token = await signIn(h);
    const out = await h.request({ method: "POST", path: "/auth/sign-out", headers: { origin: h.origin, cookie: `${PLAIN}=${token}`, "x-forwarded-for": CLIENT, "x-csrf-token": csrfTokenFor(token) } });
    expect(out.status).toBe(200);
    const revoked = await recordOf(h, token);
    const written = writesTo(h, token);
    h.clock.advance(2 * DAY);
    expect(await loadRenewedSession(h.deps, token, { renew: true })).toBeNull();
    const reply = await boot(h, token);
    expect(reply.status).toBe(401);
    expect(sessionSetCookie(reply)).toBeUndefined();
    expect(await recordOf(h, token)).toEqual(revoked);
    expect(writesTo(h, token)).toBe(written);
  });

  test("a session opened under the 12 hour rule is renewed on its first load", async () => {
    const h = await harness();
    const first = await signIn(h);
    const opened = await recordOf(h, first);
    const legacy = "ab".repeat(32);
    await h.deps.db.transaction(async (tx) => {
      tx.create<StudioSessionRecord>(sessionPath(legacy), { ...opened, createdAt: h.clock.now(), expiresAt: h.clock.now() + 12 * HOUR });
    });
    const createdAt = h.clock.now();
    h.clock.advance(HOUR);
    const reply = await boot(h, legacy);
    expect(reply.status).toBe(200);
    expect(maxAgeOf(reply)).toBe(PERSON_IDLE_TTL_MS / 1000);
    expect((await recordOf(h, legacy)).expiresAt).toBe(createdAt + HOUR + PERSON_IDLE_TTL_MS);
  });
});

/** A store a test can reach into at the moment a request's transaction starts: before its body runs, or as a retry that runs the body twice. */
class InterceptedDb implements StateDatabase {
  before: (() => Promise<void>) | null = null;
  retryAfterRollback: (() => void) | null = null;
  constructor(readonly inner: MemoryStateDatabase) {}
  get<T>(path: string): Promise<T | null> { return this.inner.get<T>(path); }
  listActions(accountKey: string, productionId?: string) { return this.inner.listActions(accountKey, productionId); }
  async transaction<T>(body: (tx: StateTransaction) => Promise<T>): Promise<T> {
    const before = this.before;
    if (before !== null) { this.before = null; await before(); }
    const retry = this.retryAfterRollback;
    if (retry !== null) {
      this.retryAfterRollback = null;
      // The first attempt runs the whole body and is rolled back, as a Firestore transaction that lost a conflict is; the body then runs again.
      class Conflict extends Error {}
      try { await this.inner.transaction(async (tx) => { await body(tx); throw new Conflict(); }); } catch (error) { if (!(error instanceof Conflict)) throw error; }
      retry();
    }
    return this.inner.transaction(body);
  }
}

async function intercepted(origin: string = HTTPS_ORIGIN): Promise<{ readonly h: SignInHarness; readonly db: InterceptedDb }> {
  const db = new InterceptedDb(new MemoryStateDatabase());
  const h = await startHarness({ origin, accounts: [LISTED], db });
  open.push(h);
  return { h, db };
}

describe("a renewal is one live decision", () => {
  const SECURE = "__Host-baklot-studio";

  test("the sign-in cookie and a renewed cookie both carry the stored expiry and every flag", async () => {
    const h = await harness(HTTPS_ORIGIN);
    await requestCode(h, LISTED, CLIENT);
    const signedIn = await verifyCode(h, LISTED, latestCode(h), CLIENT);
    const first = sessionSetCookie(signedIn) ?? "";
    const token = tokenOf(first);
    const opened = await recordOf(h, token);
    expect(maxAgeOf(signedIn)).toBe((opened.expiresAt - h.clock.now()) / 1000);
    h.clock.advance(2 * DAY + 5);
    const renewed = await h.request({ method: "GET", path: "/auth/session", headers: { cookie: `${SECURE}=${token}`, ...SAME_ORIGIN } });
    const cookie = sessionSetCookie(renewed) ?? "";
    const stored = await recordOf(h, token);
    expect(cookie.startsWith(`${SECURE}=${token}`)).toBe(true);
    for (const flag of ["HttpOnly", "Secure", "SameSite=Lax", "Path=/"]) expect(attributesOf(cookie)).toContain(flag);
    expect(maxAgeOf(renewed)).toBe(Math.ceil((stored.expiresAt - h.clock.now()) / 1000));
    expect(stored.expiresAt).toBe(h.clock.now() + PERSON_IDLE_TTL_MS);
  });

  test("only the boot call renews: any other read of the studio leaves the record, the cookie and the writes alone", async () => {
    const h = await harness(HTTPS_ORIGIN);
    const token = await signIn(h);
    h.clock.advance(3 * DAY);
    const before = await recordOf(h, token);
    const writes = writesTo(h, token);
    const read = await h.request({ method: "GET", path: "/api/studio/home", headers: { cookie: `${SECURE}=${token}` } });
    expect(read.status).toBe(200);
    expect(sessionSetCookie(read)).toBeUndefined();
    expect(await recordOf(h, token)).toEqual(before);
    expect(writesTo(h, token)).toBe(writes);
  });

  test("a renewal never refreshes the fresh window: enrolment is still refused after it", async () => {
    const h = await harness(HTTPS_ORIGIN);
    const token = await signIn(h);
    const opened = await recordOf(h, token);
    h.clock.advance(3 * DAY);
    const renewed = await h.request({ method: "GET", path: "/auth/session", headers: { cookie: `${SECURE}=${token}`, ...SAME_ORIGIN } });
    expect(sessionSetCookie(renewed)).toBeDefined();
    expect(fieldsOf(jsonOf(renewed))["fresh"]).toBe(false);
    const stored = await recordOf(h, token);
    expect(stored.freshUntil).toBe(opened.freshUntil);
    const rp = relyingPartyOf(h.deps.config);
    const session = { accountId: stored.accountId, freshUntil: stored.freshUntil ?? 0, operatorIssued: false };
    await expect(beginPasskeyEnrollment(h.deps.db, rp, session, h.clock)).rejects.toMatchObject({ code: "fresh_sign_in_required" });
  });

  test("a retried renewal reads the clock again: a session that expired between attempts is not extended and answers 401 with no cookie", async () => {
    const { h, db } = await intercepted();
    const token = await signIn(h);
    const opened = await recordOf(h, token);
    h.clock.advance(2 * DAY);
    // The first attempt would renew (and is rolled back); before the second, the clock passes the session's end.
    db.retryAfterRollback = () => h.clock.advance(opened.expiresAt - h.clock.now() + 1);
    // The first attempt, rolled back, had set a new expiry; the stored record must still be the one the sign-in wrote.
    const reply = await h.request({ method: "GET", path: "/auth/session", headers: { cookie: `${SECURE}=${token}`, ...SAME_ORIGIN } });
    expect(reply.status).toBe(401);
    expect(jsonOf(reply)).toEqual({ error: "unauthenticated" });
    expect(sessionSetCookie(reply)).toBeUndefined();
    expect(await recordOf(h, token)).toEqual(opened);
    // The record is the whole proof: the rolled-back first attempt left no write in the store (the recording wrapper above counts a rolled-back attempt's writes, so it cannot).
  });

  test("a sign-out that commits before the renewal transaction wins: 401, no cookie, the tombstone stays", async () => {
    const { h, db } = await intercepted();
    const token = await signIn(h);
    h.clock.advance(2 * DAY);
    db.before = async () => {
      await db.inner.transaction(async (tx) => { tx.set(sessionPath(token), { format: "studio-session-v1", revokedAt: h.clock.now() }); });
    };
    const reply = await h.request({ method: "GET", path: "/auth/session", headers: { cookie: `${SECURE}=${token}`, ...SAME_ORIGIN } });
    expect(reply.status).toBe(401);
    expect(sessionSetCookie(reply)).toBeUndefined();
    expect(fieldsOf(await h.deps.db.get(sessionPath(token)))).toEqual({ format: "studio-session-v1", revokedAt: h.clock.now() });
  });

  test("the hard stop comes from the stored createdAt, not from the request: a renewal near it is cut to it", async () => {
    const h = await harness(HTTPS_ORIGIN);
    const token = await signIn(h);
    const opened = await recordOf(h, token);
    for (let step = 0; step < 4; step++) {
      h.clock.advance(25 * DAY);
      await h.request({ method: "GET", path: "/auth/session", headers: { cookie: `${SECURE}=${token}`, ...SAME_ORIGIN } });
    }
    const stored = await recordOf(h, token);
    expect(h.clock.now() - opened.createdAt).toBe(100 * DAY);
    expect(stored.expiresAt).toBe(opened.createdAt + PERSON_HARD_TTL_MS);
  });

  test("a person's session on a marked (proof) account is not honoured, even where the address is on the owner list", async () => {
    const h = await harness(HTTPS_ORIGIN);
    const token = await signIn(h);
    const before = await loadSession(h.deps, token, h.clock.now());
    if (before === null) throw new Error("the session is missing");
    const account = await h.deps.db.get<StudioAccountRecord>(accountPath(before.accountId));
    if (account === null) throw new Error("the account is missing");
    expect(await loadSession(h.deps, token, h.clock.now())).not.toBeNull();
    await h.deps.db.transaction(async (tx) => { tx.set(accountPath(before.accountId), { ...account, proof: { kind: OPERATOR_PROOF_KIND, email: LISTED } }); });
    expect(await loadSession(h.deps, token, h.clock.now())).toBeNull();
    const reply = await h.request({ method: "GET", path: "/auth/session", headers: { cookie: `${SECURE}=${token}` } });
    expect(reply.status).toBe(401);
    expect(sessionSetCookie(reply)).toBeUndefined();
  });
});

async function mapAddress(h: SignInHarness, email: string, accountId: string): Promise<void> {
  await h.deps.db.transaction(async (tx) => {
    tx.set<StudioIdentityRecord>(identityPath(email), { format: "studio-identity-v1", accountId, email, createdAt: h.clock.now() });
  });
}

/** The stored session document as written: a live record carries accountId and expiresAt, a signed-out one only revokedAt. */
async function rawOf(h: SignInHarness, token: string): Promise<Readonly<Record<string, unknown>>> {
  return fieldsOf(await h.deps.db.get(sessionPath(token)));
}

describe("a session is honoured only while its address is admitted, and losing admission is permanent", () => {
  const OTHER_ACCOUNT = "acct_REMAPPEDAAAAAAAAAAAAAAAAA";

  test("a cookie stops working, and is not renewed, when its address is remapped to another account; restoring the address does not bring it back", async () => {
    const h = await harness();
    const token = await signIn(h);
    const opened = await recordOf(h, token);
    h.clock.advance(2 * DAY);
    await mapAddress(h, LISTED, OTHER_ACCOUNT);
    const refused = await boot(h, token);
    expect(refused.status).toBe(401);
    expect(sessionSetCookie(refused)).toBeUndefined();
    // Nothing was extended: the record is now a tombstone and carries no expiry at all.
    const stored = await rawOf(h, token);
    expect(stored["expiresAt"]).toBeUndefined();
    expect(stored["revokedAt"]).toBe(h.clock.now());
    await mapAddress(h, LISTED, opened.accountId);
    expect(await loadSession(h.deps, token, h.clock.now())).toBeNull();
    expect((await boot(h, token)).status).toBe(401);
  });

  test("the plain session read revokes a session whose address was remapped, so restoring the address does not revive it", async () => {
    const h = await harness();
    const token = await signIn(h);
    const opened = await recordOf(h, token);
    await mapAddress(h, LISTED, OTHER_ACCOUNT);
    expect(await loadSession(h.deps, token, h.clock.now())).toBeNull();
    expect((await rawOf(h, token))["revokedAt"]).toBe(h.clock.now());
    await mapAddress(h, LISTED, opened.accountId);
    expect(await loadSession(h.deps, token, h.clock.now())).toBeNull();
  });

  test("a session whose address becomes the configured proof address is not honoured while its account is still unmarked", async () => {
    const h = await startHarness({ accounts: [LISTED, PROOF], proofAccount: PROOF });
    open.push(h);
    const accountId = "acct_UNMARKEDPERSONAAAAAAAAAAA";
    await h.deps.db.transaction(async (tx) => { writeIdentity(tx, PROOF, accountId, h.clock.now()); });
    const token = await h.deps.db.transaction(async (tx) => openSession(tx, { accountId, email: PROOF, origin: "email_code", now: h.clock.now(), fresh: true }));
    expect(await loadSession(h.deps, token, h.clock.now())).toBeNull();
    h.clock.advance(2 * DAY);
    const reply = await boot(h, token);
    expect(reply.status).toBe(401);
    expect(sessionSetCookie(reply)).toBeUndefined();
  });

  test("a store error during the admission read tombstones nothing", async () => {
    const db = new ReadHookDb();
    const h = await startHarness({ accounts: [LISTED], db });
    open.push(h);
    const token = await signIn(h);
    const opened = await recordOf(h, token);
    h.clock.advance(2 * DAY);
    db.afterRead = (path) => { if (path === identityPath(LISTED)) throw new Error("store unavailable"); };
    await expect(loadSession(h.deps, token, h.clock.now())).rejects.toThrow("store unavailable");
    await expect(loadRenewedSession(h.deps, token, { renew: true })).rejects.toThrow("store unavailable");
    db.afterRead = null;
    expect(await recordOf(h, token)).toEqual(opened);
    expect((await boot(h, token)).status).toBe(200);
  });
});

describe("expiry during one attempt", () => {
  test("a session that expires while the store is read inside one renewal attempt is not extended or honoured", async () => {
    const db = new ReadHookDb();
    const h = await startHarness({ accounts: [LISTED], db });
    open.push(h);
    const token = await signIn(h);
    const opened = await recordOf(h, token);
    h.clock.advance(2 * DAY);
    // The last awaited read of the decision is the address's identity; the clock passes the session's end while it is read.
    db.afterRead = (path) => { if (path === identityPath(LISTED)) h.clock.advance(opened.expiresAt - h.clock.now() + 1); };
    const reply = await boot(h, token);
    expect(reply.status).toBe(401);
    expect(sessionSetCookie(reply)).toBeUndefined();
    db.afterRead = null;
    expect(await recordOf(h, token)).toEqual(opened);
  });
});

describe("a renewal needs a same-origin request", () => {
  test("a cross-site, same-site, top-level or header-less read answers as before and writes nothing, sets no cookie; the same-origin boot renews", async () => {
    const h = await harness();
    const token = await signIn(h);
    h.clock.advance(2 * DAY);
    const before = await recordOf(h, token);
    const written = writesTo(h, token);
    const transactionsWritten = h.store.writes().length;
    for (const fetchSite of [undefined, "cross-site", "same-site", "none", "Same-Origin"]) {
      const headers: Record<string, string> = { cookie: `${PLAIN}=${token}`, ...(fetchSite === undefined ? {} : { "sec-fetch-site": fetchSite }) };
      const reply = await h.request({ method: "GET", path: "/auth/session", headers });
      expect(reply.status).toBe(200);
      expect(fieldsOf(jsonOf(reply))["email"]).toBe(LISTED);
      expect(sessionSetCookie(reply)).toBeUndefined();
    }
    expect(await recordOf(h, token)).toEqual(before);
    expect(writesTo(h, token)).toBe(written);
    expect(h.store.writes()).toHaveLength(transactionsWritten);
    const renewed = await boot(h, token);
    expect(renewed.status).toBe(200);
    expect(maxAgeOf(renewed)).toBe(PERSON_IDLE_TTL_MS / 1000);
    expect(writesTo(h, token)).toBe(written + 1);
  });
});

describe("sign-out", () => {
  function signOutOf(h: SignInHarness, token: string, extra: Readonly<Record<string, string>> = {}) {
    return h.request({ method: "POST", path: "/auth/sign-out", headers: { origin: h.origin, cookie: `${PLAIN}=${token}`, "x-forwarded-for": CLIENT, "x-csrf-token": csrfTokenFor(token), ...extra } });
  }

  test("signing out a session that is no longer live (expired) still tombstones it and clears the cookie", async () => {
    const h = await harness();
    const token = await signIn(h);
    h.clock.advance(PERSON_IDLE_TTL_MS + 1);
    expect(await loadSession(h.deps, token, h.clock.now())).toBeNull();
    const out = await signOutOf(h, token);
    expect(out.status).toBe(200);
    expect(sessionSetCookie(out)).toContain("Max-Age=0");
    expect((await rawOf(h, token))["revokedAt"]).toBe(h.clock.now());
    expect((await rawOf(h, token))["expiresAt"]).toBeUndefined();
  });

  test("signing out a session whose address lost admission, before any request noticed, tombstones it so readmission does not revive it", async () => {
    const h = await harness();
    const token = await signIn(h);
    const opened = await recordOf(h, token);
    await mapAddress(h, LISTED, "acct_REMAPPEDAAAAAAAAAAAAAAAAA");
    expect((await signOutOf(h, token)).status).toBe(200);
    expect((await rawOf(h, token))["revokedAt"]).toBe(h.clock.now());
    await mapAddress(h, LISTED, opened.accountId);
    expect(await loadSession(h.deps, token, h.clock.now())).toBeNull();
  });

  test("signing out an already signed-out token answers 200 and writes nothing more", async () => {
    const h = await harness();
    const token = await signIn(h);
    expect((await signOutOf(h, token)).status).toBe(200);
    const writes = h.store.writes().length;
    h.clock.advance(1000);
    expect((await signOutOf(h, token)).status).toBe(200);
    expect(h.store.writes()).toHaveLength(writes);
  });

  test("signing out a token the store has never seen writes nothing, sets no cookie and answers 401", async () => {
    const h = await harness();
    await signIn(h);
    const unknown = "cd".repeat(32);
    const writes = h.store.writes().length;
    const out = await signOutOf(h, unknown);
    expect(out.status).toBe(401);
    expect(jsonOf(out)).toEqual({ error: "unauthenticated" });
    expect(sessionSetCookie(out)).toBeUndefined();
    expect(h.store.writes()).toHaveLength(writes);
  });

  test("a sign-out needs the exact Origin and the token's own CSRF value, even for a session that is not live", async () => {
    const h = await harness();
    const token = await signIn(h);
    h.clock.advance(PERSON_IDLE_TTL_MS + 1);
    const writes = h.store.writes().length;
    const foreign = await signOutOf(h, token, { origin: "https://evil.example" });
    expect(foreign.status).toBe(403);
    const wrong = await signOutOf(h, token, { "x-csrf-token": "0".repeat(64) });
    expect(wrong.status).toBe(403);
    expect(h.store.writes()).toHaveLength(writes);
  });
});
