import { afterEach, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { accountPath, digestOf, type StudioAccountRecord } from "../server/identity.ts";
import { csrfTokenFor, FRESH_WINDOW_MS, loadSession, openSession, PERSON_HARD_TTL_MS, PERSON_IDLE_TTL_MS, renewSession, sessionPath, type StudioSessionRecord } from "../server/session.ts";
import { fieldsOf, HTTPS_ORIGIN, jsonOf, LISTED, latestCode, requestCode, sessionSetCookie, startHarness, tokenOf, verifyCode, type SignInHarness } from "./sign-in-harness.ts";
import type { LoopbackResponse } from "./support.ts";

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
    const h = await harness();
    const token = await signIn(h);
    const cookie = `${PLAIN}=${token}`;
    const before = await loadSession(h.deps, token, h.clock.now());
    if (before === null) throw new Error("the session is missing");
    const path = accountPath(before.accountId);
    const account = await h.deps.db.get<StudioAccountRecord>(path);
    if (account === null) throw new Error("the account is missing");
    await h.deps.db.transaction(async (tx) => { tx.set(path, { ...account, email: "updated@example.com" }); });
    expect((await loadSession(h.deps, token, h.clock.now()))?.email).toBe("updated@example.com");
    const current = await h.request({ method: "GET", path: "/auth/session", headers: { cookie } });
    expect(fieldsOf(jsonOf(current))["email"]).toBe("updated@example.com");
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

function boot(h: SignInHarness, token: string) {
  return h.request({ method: "GET", path: "/auth/session", headers: { cookie: `${PLAIN}=${token}` } });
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
    const h = await harness();
    const token = await h.deps.db.transaction(async (tx) => openSession(tx, { accountId: "acct_operator", email: "proof@example.test", origin: "operator", now: h.clock.now(), fresh: false }));
    const before = await recordOf(h, token);
    expect(before.expiresAt - before.createdAt).toBe(12 * HOUR);
    const written = writesTo(h, token);
    h.clock.advance(6 * HOUR);
    expect(await renewSession(h.deps, token, h.clock.now())).toBeNull();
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
    expect(await renewSession(h.deps, token, h.clock.now())).toBeNull();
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
