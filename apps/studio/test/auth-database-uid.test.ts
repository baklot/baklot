import { describe, expect, test } from "bun:test";
import { MemoryStateDatabase } from "../../../packages/pipeline/src/hosted/memory-state.ts";
import { initialStudioOwnerRoster, STUDIO_OWNER_ROSTER_PATH } from "../../../packages/pipeline/src/hosted/studio/person-admission-state.ts";
import { consentView, tokenRequest, verifyAccessToken } from "../server/oauth.ts";
import { oauthRoutes } from "../server/routes/oauth.ts";
import { loadSession } from "../server/session.ts";
import { verifySignInCode } from "../server/sign-in.ts";
import { drainSignInOutbox } from "../server/sign-in-outbox.ts";
import { ACCOUNT, authorizePath, CLIENT_REDIRECT, fieldOf, json, parse, registeredClient, requestIdOf, signIn, verifierOf, withServer } from "./agent-support.ts";
import { browser, enableSignInDispatch, LISTED, latestCode, requestCode, sessionSetCookie, startHarness, tokenOf, verifyCode } from "./sign-in-harness.ts";
import { loopbackRequest, testDeps } from "./support.ts";

const ORIGINAL_UID = "11111111-1111-4111-8111-111111111111";
const RESTORED_UID = "22222222-2222-4222-8222-222222222222";

function copyOf(db: MemoryStateDatabase): MemoryStateDatabase {
  return MemoryStateDatabase.fromDocuments(db.exportDocuments());
}

describe("authentication database UID", () => {
  test("a code and its session work on the original store but not on a restored copy", async () => {
    const db = new MemoryStateDatabase();
    await db.transaction(async (tx) => { tx.create(STUDIO_OWNER_ROSTER_PATH, initialStudioOwnerRoster([LISTED])); });
    const h = await startHarness({ accounts: [LISTED], databaseUid: ORIGINAL_UID, db });
    try {
      await enableSignInDispatch(h);
      expect((await requestCode(h, LISTED)).status).toBe(202);
      await drainSignInOutbox(h.deps);
      const code = latestCode(h);
      const copiedCodeDb = copyOf(db);
      const copiedDeps = { ...h.deps, db: copiedCodeDb, databaseUid: RESTORED_UID };
      expect(await verifySignInCode(copiedDeps, LISTED, code, "198.51.100.1")).toEqual({ kind: "refused" });
      expect([...copiedCodeDb.exportDocuments().keys()].some((path) => path.startsWith("studioSessions/"))).toBe(false);
      const signedIn = await verifyCode(h, LISTED, code);
      expect(signedIn.status).toBe(200);
      const cookie = sessionSetCookie(signedIn);
      if (cookie === undefined) throw new Error("no session cookie");
      const token = tokenOf(cookie);
      expect(await loadSession(h.deps, token, h.clock.now())).not.toBeNull();
      const copiedSessionDb = copyOf(db);
      const before = copiedSessionDb.exportDocuments();
      expect(await loadSession({ ...h.deps, db: copiedSessionDb, databaseUid: RESTORED_UID }, token, h.clock.now())).toBeNull();
      expect(copiedSessionDb.exportDocuments()).toEqual(before);
      expect((await h.request({ method: "GET", path: "/auth/session", headers: browser(h, { cookie: `baklot-studio=${token}` }) })).status).toBe(200);
    } finally {
      await h.close();
    }
  });

  test("consent, authorization code, access and refresh are bound to their original store", async () => {
    const db = new MemoryStateDatabase();
    const deps = testDeps({ db, databaseUid: ORIGINAL_UID });
    const session = await signIn(deps, ACCOUNT);
    await db.transaction(async (tx) => {
      const account = await tx.get<Record<string, unknown>>(`studioAccounts/${ACCOUNT}`);
      if (account === null) throw new Error("fixture account missing");
      tx.create(STUDIO_OWNER_ROSTER_PATH, initialStudioOwnerRoster([`${ACCOUNT}@example.test`]));
      tx.set(`studioAccounts/${ACCOUNT}`, { ...account, admissionGeneration: 1 });
    });
    await withServer(deps, [oauthRoutes], async (port) => {
      const clientId = await registeredClient(port);
      const verifier = verifierOf();
      const authorize = await loopbackRequest(port, { method: "GET", path: authorizePath(clientId, verifier), headers: { cookie: session.cookie } });
      const requestId = requestIdOf(authorize.headers.location);
      const requestCopy = { ...deps, db: copyOf(db), databaseUid: RESTORED_UID };
      await expect(consentView(requestCopy, requestId, ACCOUNT)).rejects.toMatchObject({ code: "not_found" });
      expect((await consentView(deps, requestId, ACCOUNT)).scope).toBe("studio:work");
      const consent = await loopbackRequest(port, {
        method: "POST", path: `/oauth/consent/${requestId}`,
        headers: { cookie: session.cookie, origin: deps.config.publicOrigin, "x-csrf-token": session.csrf, "content-type": "application/json" },
        body: json({ decision: "allow" }),
      });
      expect(consent.status).toBe(200);
      const code = new URL(fieldOf(parse(consent), "redirect")).searchParams.get("code");
      if (code === null) throw new Error("no authorization code");
      const exchange = new URLSearchParams({ grant_type: "authorization_code", code, client_id: clientId, redirect_uri: CLIENT_REDIRECT, code_verifier: verifier });
      const copiedCodeDb = copyOf(db);
      const beforeExchange = copiedCodeDb.exportDocuments();
      await expect(tokenRequest({ ...deps, db: copiedCodeDb, databaseUid: RESTORED_UID }, exchange)).rejects.toMatchObject({ code: "invalid_grant" });
      expect(copiedCodeDb.exportDocuments()).toEqual(beforeExchange);
      const tokens = await tokenRequest(deps, exchange);
      expect(await verifyAccessToken(deps, tokens.access_token)).not.toBeNull();

      const copiedTokenDb = copyOf(db);
      const restored = { ...deps, db: copiedTokenDb, databaseUid: RESTORED_UID };
      const beforeRefresh = copiedTokenDb.exportDocuments();
      expect(await verifyAccessToken(restored, tokens.access_token)).toBeNull();
      const refresh = new URLSearchParams({ grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: clientId });
      await expect(tokenRequest(restored, refresh)).rejects.toMatchObject({ code: "invalid_grant" });
      expect(copiedTokenDb.exportDocuments()).toEqual(beforeRefresh);
      expect((await tokenRequest(deps, refresh)).access_token).not.toBe(tokens.access_token);
    });
  });
});
