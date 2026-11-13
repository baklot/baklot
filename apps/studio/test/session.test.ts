import { afterEach, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { digestOf } from "../server/identity.ts";
import { csrfTokenFor, FRESH_WINDOW_MS, SESSION_TTL_MS, sessionPath } from "../server/session.ts";
import { fieldsOf, HTTPS_ORIGIN, jsonOf, LISTED, latestCode, requestCode, sessionSetCookie, startHarness, tokenOf, verifyCode, type SignInHarness } from "./sign-in-harness.ts";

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
    expect(fieldsOf(jsonOf(live))["fresh"]).toBe(true);

    h.clock.advance(FRESH_WINDOW_MS);
    const stale = await h.request({ method: "GET", path: "/auth/session", headers: { cookie } });
    expect(fieldsOf(jsonOf(stale))["fresh"]).toBe(false);

    h.clock.advance(SESSION_TTL_MS - FRESH_WINDOW_MS - 1);
    expect((await h.request({ method: "GET", path: "/auth/session", headers: { cookie } })).status).toBe(200);
    h.clock.advance(1);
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
