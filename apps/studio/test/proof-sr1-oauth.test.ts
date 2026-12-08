import { describe, expect, test } from "bun:test";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { MemoryStateDatabase } from "../../../packages/pipeline/src/hosted/memory-state.ts";
import { connectProofAgent, openProofMcp, revokeProofAgent, type FetchLike } from "../proof/agent.ts";
import { consentOverJsonRoute } from "../proof/consent.ts";
import { operatorPasskeyOf, operatorProofRequest } from "./operator-signing.ts";
import { readStudioConfig } from "../server/config.ts";
import type { StudioServerDeps } from "../server/deps.ts";
import { digestOf } from "../server/identity.ts";
import { tokenPath, type AgentGrantRecord } from "../server/oauth.ts";
import { operatorSigningMessage } from "../server/operator-proof.ts";
import { csrfTokenFor, sessionPath, type StudioSessionRecord } from "../server/session.ts";
import { authorizePath, CLIENT_REDIRECT, connectAgent, fieldOf, form, json, loopbackFetch, parse, registeredClient, requestIdOf, sessionChannel, verifierOf, withServer, type SignedIn } from "./agent-support.ts";
import { manualClock } from "./browser-acts.ts";
import { loopbackRequest, testDeps } from "./support.ts";

/**
 * SR1-PROOF-OAUTH. A grant approved from an operator (proof) session is bound to that session: a new mint, a sign-out, the
 * session's end and turning the proof off each end it, at the token endpoint and at /mcp, and the runner revokes the grant it
 * made. Each case is the review's exploit: an agent connected from the proof session and used after the kill switch.
 */

const START = 1_700_000_000_000;
const ORIGIN = "http://localhost:4317";
const PROOF_EMAIL = "proof@example.test";
const signing = generateKeyPairSync("ed25519");
const PROOF = { accountEmail: PROOF_EMAIL, operatorPublicKeyPem: signing.publicKey.export({ type: "spki", format: "pem" }) as string };

function depsOver(db: MemoryStateDatabase, clock: { now(): number }, proof: boolean): StudioServerDeps {
  return testDeps({ db, config: readStudioConfig({ STUDIO_PUBLIC_ORIGIN: ORIGIN, STUDIO_ACCOUNTS: "" }), clock, ...(proof ? { proof: PROOF } : {}) });
}

async function mint(port: number, deps: StudioServerDeps): Promise<SignedIn> {
  const credential = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const signed = operatorProofRequest({
    ...(deps.databaseUid === undefined ? {} : { databaseUid: deps.databaseUid }),
    privateKey: signing.privateKey, timestamp: deps.clock.now(), origin: deps.config.publicOrigin,
    passkey: operatorPasskeyOf({ credentialId: randomBytes(32).toString("base64url"), publicKey: credential.publicKey }),
  });
  const issued = await loopbackRequest(port, { method: signed.method, path: signed.path, headers: signed.headers, body: Buffer.from(signed.body) });
  expect({ status: issued.status, body: issued.status === 200 ? "" : issued.body }).toEqual({ status: 200, body: "" });
  const { cookieName, cookieValue } = JSON.parse(issued.body) as { cookieName: string; cookieValue: string };
  return { token: cookieValue, cookie: `${cookieName}=${cookieValue}`, csrf: csrfTokenFor(cookieValue) };
}

function mcp(port: number, access: string) {
  return loopbackRequest(port, {
    method: "POST", path: "/mcp",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-11-25", authorization: `Bearer ${access}` },
    body: json({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
}

function refresh(port: number, clientId: string, token: string) {
  return loopbackRequest(port, {
    method: "POST", path: "/oauth/token", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: form({ grant_type: "refresh_token", refresh_token: token, client_id: clientId }),
  });
}

function signOut(port: number, session: SignedIn) {
  return loopbackRequest(port, { method: "POST", path: "/auth/sign-out", headers: { cookie: session.cookie, origin: ORIGIN, "x-csrf-token": session.csrf, "content-type": "application/json" }, body: json({}) });
}

async function expectEnded(port: number, tokens: { readonly access: string; readonly refresh: string; readonly clientId: string }): Promise<void> {
  const used = await mcp(port, tokens.access);
  expect({ status: used.status, error: JSON.parse(used.body).error }).toEqual({ status: 401, error: "invalid_token" });
  const refreshed = await refresh(port, tokens.clientId, tokens.refresh);
  expect({ status: refreshed.status, error: JSON.parse(refreshed.body).error }).toEqual({ status: 400, error: "invalid_grant" });
}

describe("an agent connected from the proof session ends with it (SR1-PROOF-OAUTH)", () => {
  test("the legacy signing format stays byte-for-byte stable", () => {
    expect(operatorSigningMessage({ audience: ORIGIN, method: "POST", path: "/proof", timestamp: "1700000000000", nonce: "n", body: Buffer.alloc(0) }))
      .toBe("backlot-studio-operator-v2\nhttp://localhost:4317\nPOST\n/proof\n1700000000000\nn\ne3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
  });

  test("a signed mint cannot cross to a restored database even when the nonce is absent there", async () => {
    const clock = manualClock(START);
    const db = new MemoryStateDatabase();
    const restoredDb = MemoryStateDatabase.fromDocuments(db.exportDocuments());
    const firstUid = "11111111-1111-4111-8111-111111111111";
    const secondUid = "22222222-2222-4222-8222-222222222222";
    const first = { ...depsOver(db, clock, true), databaseUid: firstUid };
    const restored = { ...depsOver(restoredDb, clock, true), databaseUid: secondUid };
    const credential = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const passkey = operatorPasskeyOf({ credentialId: randomBytes(32).toString("base64url"), publicKey: credential.publicKey });
    const nonce = randomBytes(32).toString("base64url");
    const signed = operatorProofRequest({ privateKey: signing.privateKey, timestamp: START, origin: ORIGIN, passkey, nonce, databaseUid: firstUid });
    const send = (port: number, request: typeof signed) => loopbackRequest(port, { method: request.method, path: request.path, headers: request.headers, body: Buffer.from(request.body) });
    await withServer(first, [], async (port) => expect((await send(port, signed)).status).toBe(200));
    await withServer(restored, [], async (port) => {
      expect((await send(port, signed)).status).toBe(401);
      const resigned = operatorProofRequest({ privateKey: signing.privateKey, timestamp: START, origin: ORIGIN, passkey, nonce, databaseUid: secondUid });
      expect((await send(port, resigned)).status).toBe(200);
    });
  });

  test("a proof session and its grant cannot be used from a restored database", async () => {
    const clock = manualClock(START);
    const db = new MemoryStateDatabase();
    const deps = { ...depsOver(db, clock, true), databaseUid: "11111111-1111-4111-8111-111111111111" };
    await withServer(deps, [], async (port) => {
      const operator = await mint(port, deps);
      const tokens = await connectAgent(port, deps, operator, await registeredClient(port), verifierOf());
      expect((await mcp(port, tokens.access)).status).toBe(200);
      const restoredDb = MemoryStateDatabase.fromDocuments(db.exportDocuments());
      const restored = { ...depsOver(restoredDb, clock, true), databaseUid: "22222222-2222-4222-8222-222222222222" };
      await withServer(restored, [], async (restoredPort) => expectEnded(restoredPort, tokens));
      expect((await mcp(port, tokens.access)).status).toBe(200);
    });
  });

  test("the agent works while its session is live, and ends at /mcp and at refresh when the session is signed out", async () => {
    const clock = manualClock(START);
    const deps = depsOver(new MemoryStateDatabase(), clock, true);
    await withServer(deps, [], async (port) => {
      const operator = await mint(port, deps);
      const tokens = await connectAgent(port, deps, operator, await registeredClient(port), verifierOf());
      expect((await mcp(port, tokens.access)).status).toBe(200);
      expect((await signOut(port, operator)).status).toBe(200);
      await expectEnded(port, tokens);
    });
  });

  test("a new mint ends the agents of the session it replaces", async () => {
    const clock = manualClock(START);
    const deps = depsOver(new MemoryStateDatabase(), clock, true);
    await withServer(deps, [], async (port) => {
      const first = await mint(port, deps);
      const tokens = await connectAgent(port, deps, first, await registeredClient(port), verifierOf());
      expect((await mcp(port, tokens.access)).status).toBe(200);
      clock.set(START + 1_000);
      await mint(port, deps);
      await expectEnded(port, tokens);
    });
  });

  test("the end of the session ends its agents, though the access token has most of its hour left", async () => {
    const clock = manualClock(START);
    const deps = depsOver(new MemoryStateDatabase(), clock, true);
    await withServer(deps, [], async (port) => {
      const operator = await mint(port, deps);
      const tokens = await connectAgent(port, deps, operator, await registeredClient(port), verifierOf());
      clock.set(START + 29 * 60_000);
      expect((await mcp(port, tokens.access)).status).toBe(200);
      clock.set(START + 31 * 60_000);
      await expectEnded(port, tokens);
    });
  });

  test("turning the proof off ends every agent it connected: the kill switch reaches the grants", async () => {
    const clock = manualClock(START);
    const db = new MemoryStateDatabase();
    const on = depsOver(db, clock, true);
    const tokens = await withServer(on, [], async (port) => {
      const operator = await mint(port, on);
      const issued = await connectAgent(port, on, operator, await registeredClient(port), verifierOf());
      expect((await mcp(port, issued.access)).status).toBe(200);
      return issued;
    });
    const off = depsOver(db, clock, false);
    await withServer(off, [], async (port) => {
      await expectEnded(port, tokens);
    });
  });

  test("a code approved from the proof session is refused at exchange once the session is gone", async () => {
    const clock = manualClock(START);
    const deps = depsOver(new MemoryStateDatabase(), clock, true);
    await withServer(deps, [], async (port) => {
      const operator = await mint(port, deps);
      const clientId = await registeredClient(port);
      const verifier = verifierOf();
      const authorize = await loopbackRequest(port, { method: "GET", path: authorizePath(clientId, verifier), headers: { cookie: operator.cookie } });
      const consent = await loopbackRequest(port, {
        method: "POST", path: `/oauth/consent/${requestIdOf(authorize.headers.location)}`,
        headers: { cookie: operator.cookie, origin: ORIGIN, "x-csrf-token": operator.csrf, "content-type": "application/json" },
        body: json({ decision: "allow" }),
      });
      const code = new URL(fieldOf(parse(consent), "redirect")).searchParams.get("code");
      expect(code).not.toBeNull();
      expect((await signOut(port, operator)).status).toBe(200);
      const exchanged = await loopbackRequest(port, {
        method: "POST", path: "/oauth/token", headers: { "content-type": "application/x-www-form-urlencoded" },
        body: form({ grant_type: "authorization_code", code: code ?? "", client_id: clientId, redirect_uri: CLIENT_REDIRECT, code_verifier: verifier }),
      });
      expect({ status: exchanged.status, error: JSON.parse(exchanged.body).error }).toEqual({ status: 400, error: "invalid_grant" });
    });
  });

  test("a grant whose parent is not an operator session of its own account is refused, and the same grant is honoured with its real parent", async () => {
    const clock = manualClock(START);
    const db = new MemoryStateDatabase();
    const deps = depsOver(db, clock, true);
    await withServer(deps, [], async (port) => {
      const operator = await mint(port, deps);
      const tokens = await connectAgent(port, deps, operator, await registeredClient(port), verifierOf());
      expect((await mcp(port, tokens.access)).status).toBe(200);
      const issued = await db.get<{ readonly grantId: string }>(tokenPath(tokens.access));
      const grantPath = `studioAgentGrants/${issued?.grantId ?? ""}`;
      const grant = await db.get<AgentGrantRecord>(grantPath);
      if (grant === null) throw new Error("the connected agent has no grant");
      expect(grant.proofSession).toBe(digestOf(operator.token));

      const ordinary = "ef".repeat(32);
      const foreign = "ab".repeat(32);
      await db.transaction(async (tx) => {
        tx.create<StudioSessionRecord>(sessionPath(ordinary), { format: "studio-session-v1", accountId: grant.accountId, email: PROOF_EMAIL, origin: "email_code", createdAt: START, expiresAt: START + 3_600_000 });
        tx.create<StudioSessionRecord>(sessionPath(foreign), { format: "studio-session-v1", accountId: "acct_SOMEONEELSESOMEONEELSE", email: "other@example.test", origin: "operator", createdAt: START, expiresAt: START + 3_600_000 });
      });
      const bindTo = async (parent: string) => {
        await db.transaction(async (tx) => {
          tx.set<AgentGrantRecord>(grantPath, { ...grant, proofSession: parent });
        });
      };
      for (const parent of [ordinary, foreign]) {
        await bindTo(digestOf(parent));
        await expectEnded(port, tokens);
      }
      await bindTo(digestOf(operator.token));
      expect((await mcp(port, tokens.access)).status).toBe(200);
    });
  });
});

describe("the runner ends the grant it made (SR1-PROOF-OAUTH)", () => {
  test("revokeProofAgent revokes the grant and reads the revoked token refused at /mcp, and the refresh token with it", async () => {
    const clock = manualClock(START);
    const deps = depsOver(new MemoryStateDatabase(), clock, true);
    await withServer(deps, [], async (port) => {
      const operator = await mint(port, deps);
      const agent = await connectProofAgent({ origin: ORIGIN, consent: consentOverJsonRoute(sessionChannel(port, operator.cookie), ORIGIN), fetch: loopbackFetch(port) });
      const client = await openProofMcp(agent);
      expect((await client.listTools()).tools.length).toBeGreaterThan(0);
      await client.close();
      await revokeProofAgent(agent);
      expect((await mcp(port, agent.accessToken)).status).toBe(401);
    });
  });

  test("it fails when the studio does not refuse the revoked token, and when the revocation itself is refused", async () => {
    const agent = { clientId: "studio-agent-x", accessToken: "token", origin: ORIGIN };
    const answering = (revoke: number, mcpStatus: number): FetchLike => async (input) => {
      const path = new URL(typeof input === "string" || input instanceof URL ? input.toString() : input.url).pathname;
      return new Response("{}", { status: path === "/oauth/revoke" ? revoke : mcpStatus });
    };
    await expect(revokeProofAgent({ ...agent, fetch: answering(200, 200) })).rejects.toThrow("the revoked token was not refused: /mcp answered 200, not 401");
    await expect(revokeProofAgent({ ...agent, fetch: answering(500, 401) })).rejects.toThrow("the grant revocation answered 500, not 200");
    await revokeProofAgent({ ...agent, fetch: answering(200, 401) });
  });
});
