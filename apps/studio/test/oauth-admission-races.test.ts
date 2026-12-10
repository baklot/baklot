import { describe, expect, test } from "bun:test";
import { MemoryStateDatabase } from "../../../packages/pipeline/src/hosted/memory-state.ts";
import type { StateDatabase, StateTransaction } from "../../../packages/pipeline/src/hosted/production-state.ts";
import { initialStudioOwnerRoster, STUDIO_OWNER_ROSTER_PATH } from "../../../packages/pipeline/src/hosted/studio/person-admission-state.ts";
import { digestOf } from "../server/identity.ts";
import { decideConsent, tokenPath, tokenRequest } from "../server/oauth.ts";
import { loadSession, revokeSession } from "../server/session.ts";
import { ACCOUNT, authorizePath, CLIENT_REDIRECT, connectAgent, fieldOf, json, parse, registeredClient, requestIdOf, signIn, verifierOf, withServer } from "./agent-support.ts";
import { manualClock } from "./browser-acts.ts";
import { loopbackRequest, testDeps } from "./support.ts";

const UID = "11111111-1111-4111-8111-111111111111";
const START = 1_700_000_000_000;

class SessionRaceDatabase extends MemoryStateDatabase {
  armed = false;
  readonly entered = Promise.withResolvers<void>();
  readonly release = Promise.withResolvers<void>();
  override async transaction<T>(body: (tx: StateTransaction) => Promise<T>): Promise<T> {
    let sessionRead = false;
    const result = await super.transaction((tx) => body({
      ...tx,
      get: (path) => { if (path.startsWith("studioSessions/")) sessionRead = true; return tx.get(path); },
    }));
    if (this.armed && sessionRead) { this.armed = false; this.entered.resolve(); await this.release.promise; }
    return result;
  }
}

function atRead(db: StateDatabase, path: string, action: () => void): StateDatabase {
  let triggered = false;
  return {
    get: (name) => db.get(name), listActions: (account, production) => db.listActions(account, production),
    transaction: (body) => db.transaction((tx) => body({
      ...tx,
      get: async <T>(name: string) => {
        const value = await tx.get<T>(name);
        if (!triggered && name === path) { triggered = true; action(); }
        return value;
      },
    })),
  };
}

function postConsent(port: number, requestId: string, session: { cookie: string; csrf: string }, decision: string) {
  return loopbackRequest(port, { method: "POST", path: `/oauth/consent/${requestId}`, headers: {
    origin: "http://localhost:4317", cookie: session.cookie, "x-csrf-token": session.csrf, "content-type": "application/json",
  }, body: json({ decision }) });
}

async function pending(port: number, session: { cookie: string }, clientId: string, verifier: string): Promise<string> {
  const response = await loopbackRequest(port, { method: "GET", path: authorizePath(clientId, verifier), headers: { cookie: session.cookie } });
  return requestIdOf(response.headers.location);
}

async function roster(db: MemoryStateDatabase) {
  await db.transaction(async (tx) => { tx.create(STUDIO_OWNER_ROSTER_PATH, initialStudioOwnerRoster([`${ACCOUNT}@example.test`])); });
}

describe("OAuth transaction deadlines and approver", () => {
  test("sign-out after route authentication refuses consent without consuming the request", async () => {
    const db = new SessionRaceDatabase();
    const deps = testDeps({ db, databaseUid: UID });
    const owner = await signIn(deps, ACCOUNT);
    await roster(db);
    await withServer(deps, [], async (port) => {
      const clientId = await registeredClient(port);
      const requestId = await pending(port, owner, clientId, verifierOf());
      db.armed = true;
      const attempted = postConsent(port, requestId, owner, "allow");
      try {
        await Promise.race([db.entered.promise, attempted.then((response) => { throw new Error(`consent missed session barrier: ${response.status}`); })]);
        await revokeSession(deps, owner.token, deps.clock.now());
        db.release.resolve();
        expect((await attempted).status).toBe(403);
        expect((await db.get<{ consumedAt: number | null }>(`studioAgentRequests/${digestOf(requestId)}`))?.consumedAt).toBeNull();
        const next = await signIn(deps, ACCOUNT);
        expect((await postConsent(port, requestId, next, "allow")).status).toBe(200);
      } finally { db.release.resolve(); }
    });
  });

  test("consent refuses a fresh session that expires while the transaction reads it", async () => {
    const db = new MemoryStateDatabase();
    const clock = manualClock(START);
    const deps = testDeps({ db, databaseUid: UID, clock });
    const owner = await signIn(deps, ACCOUNT);
    await roster(db);
    await withServer(deps, [], async (port) => {
      const clientId = await registeredClient(port);
      const requestId = await pending(port, owner, clientId, verifierOf());
      const live = await loadSession(deps, owner.token, clock.now());
      if (live === null) throw new Error("owner session unavailable");
      const hooked = atRead(db, `studioSessions/${digestOf(owner.token)}`, () => clock.set(live.freshUntil));
      await expect(decideConsent({ ...deps, db: hooked }, requestId, ACCOUNT, "allow", undefined, live)).rejects.toMatchObject({ code: "access_denied" });
      expect((await db.get<{ consumedAt: number | null }>(`studioAgentRequests/${digestOf(requestId)}`))?.consumedAt).toBeNull();
    });
  });

  test("exchange and refresh reject credentials expiring during transaction reads", async () => {
    const db = new MemoryStateDatabase();
    const clock = manualClock(START);
    const deps = testDeps({ db, databaseUid: UID, clock });
    const owner = await signIn(deps, ACCOUNT);
    await roster(db);
    await withServer(deps, [], async (port) => {
      const clientId = await registeredClient(port);
      const verifier = verifierOf();
      const requestId = await pending(port, owner, clientId, verifier);
      const approved = await postConsent(port, requestId, owner, "allow");
      const code = new URL(fieldOf(parse(approved), "redirect")).searchParams.get("code");
      if (code === null) throw new Error("authorization code missing");
      const codePath = `studioAgentCodes/${digestOf(code)}`;
      const record = await db.get<{ expiresAt: number; consumedAt: number | null }>(codePath);
      if (record === null) throw new Error("code record missing");
      const codeDb = atRead(db, `studioAccountAgentGrants/${ACCOUNT}`, () => clock.set(record.expiresAt));
      const exchange = new URLSearchParams({ grant_type: "authorization_code", code, client_id: clientId, redirect_uri: CLIENT_REDIRECT, code_verifier: verifier });
      await expect(tokenRequest({ ...deps, db: codeDb }, exchange)).rejects.toMatchObject({ code: "invalid_grant" });
      expect((await db.get<{ consumedAt: number | null }>(codePath))?.consumedAt).toBeNull();

      clock.set(START);
      const issued = await connectAgent(port, deps, owner, clientId, verifierOf());
      const refreshPath = tokenPath(issued.refresh);
      const refresh = await db.get<{ expiresAt: number; rotatedAt: number | null; grantId: string }>(refreshPath);
      if (refresh === null) throw new Error("refresh record missing");
      await db.transaction(async (tx) => { tx.set(refreshPath, { ...refresh, expiresAt: START + 1000 }); });
      const refreshDb = atRead(db, `studioAgentGrants/${refresh.grantId}`, () => clock.set(START + 1000));
      const body = new URLSearchParams({ grant_type: "refresh_token", refresh_token: issued.refresh, client_id: clientId });
      await expect(tokenRequest({ ...deps, db: refreshDb }, body)).rejects.toMatchObject({ code: "invalid_grant" });
      expect((await db.get<{ rotatedAt: number | null }>(refreshPath))?.rotatedAt).toBeNull();
    });
  });
});
