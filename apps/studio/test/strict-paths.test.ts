import { describe, expect, test } from "bun:test";
import { generateKeyPairSync, randomBytes, type KeyObject } from "node:crypto";
import { studioDecisionPricePath } from "../../../packages/pipeline/src/hosted/studio/decision-price.ts";
import { operatorPasskeyOf, operatorProofRequest } from "../proof/operator-client.ts";
import { type OperatorPasskey } from "../server/operator-proof.ts";
import { loadSession } from "../server/session.ts";
import type { StudioLocalStack } from "../server/local-stack.ts";
import { ACCOUNT, connectAgent, fieldOf, form, json, member, parse, registeredClient, signIn as signInDeps, verifierOf, withServer } from "./agent-support.ts";
import { enrollPasskey, LISTED, LITERAL_TEXT, readyProduction, requestChange, send, setLimits, signIn as signInStack, startChangeStack, textOf, type Session } from "./integration-change-support.ts";
import type { SoftwareAuthenticator } from "./software-authenticator.ts";
import { StrictMemoryStateDatabase } from "./strict-state.ts";
import { loopbackRequest, testDeps, type LoopbackResponse } from "./support.ts";

/**
 * SR1-SERVER-005. Every studio route and engine path runs over a store that applies the Firestore SDK's document-path rule
 * (an even number of non-empty components). The memory store alone accepts any path, so this suite is what proves the
 * deployed adapter will accept each path the server reads or writes. A path the strict store refuses surfaces as a 500 or
 * as the SDK's message in a reply, and both fail these tests.
 */

const TOKEN_FORM = "application/x-www-form-urlencoded";
const MCP_PROTOCOL = "2025-11-25";
const PROOF_EMAIL = "proof@example.test";
const SDK_MESSAGE = "even number of components";
const operatorKey = generateKeyPairSync("ed25519");
const PROOF = { accountEmail: PROOF_EMAIL, operatorPublicKeyPem: operatorKey.publicKey.export({ type: "spki", format: "pem" }) as string };

function operatorPasskey(): OperatorPasskey {
  const pair = generateKeyPairSync("ec", { namedCurve: "P-256" });
  return operatorPasskeyOf({ credentialId: randomBytes(32).toString("base64url"), publicKey: pair.publicKey as KeyObject });
}

async function issueProofSession(port: number, passkey: OperatorPasskey, now: number): Promise<LoopbackResponse> {
  const request = operatorProofRequest({ privateKey: operatorKey.privateKey, passkey, timestamp: now, origin: "http://localhost:4317" });
  return loopbackRequest(port, { method: "POST", path: request.path, headers: request.headers, body: Buffer.from(request.body, "utf8") });
}

async function removeKey(stack: StudioLocalStack, session: Session, auth: SoftwareAuthenticator, provider: "openai" | "gemini"): Promise<LoopbackResponse> {
  const begun = await send(stack, "POST", "/account/keys/remove/options", { ...session, json: { provider } });
  expect(begun.status).toBe(200);
  const stepId = textOf(begun, "stepId");
  const webAuthnChallenge = textOf(begun, "webAuthnChallenge");
  const response = auth.assert({ challenge: webAuthnChallenge, rpId: stack.deps.config.relyingPartyId, origin: stack.origin });
  return send(stack, "POST", "/account/keys/remove", { ...session, json: { stepId, provider, response } });
}

function refreshRequest(port: number, clientId: string, refreshToken: string): Promise<LoopbackResponse> {
  return loopbackRequest(port, {
    method: "POST",
    path: "/oauth/token",
    headers: { "content-type": TOKEN_FORM },
    body: form({ grant_type: "refresh_token", refresh_token: refreshToken, client_id: clientId }),
  });
}

/** The grant id of the first connected agent in an agents-list reply. A reply without one fails the test. */
function firstGrantId(reply: unknown): string {
  const list: unknown = member(reply, "agents");
  if (!Array.isArray(list)) throw new Error("the agents reply has no list");
  return fieldOf(list[0], "grantId");
}

function mcpCall(port: number, token: string, method: string, params: unknown): Promise<LoopbackResponse> {
  return loopbackRequest(port, {
    method: "POST",
    path: "/mcp",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": MCP_PROTOCOL, authorization: `Bearer ${token}` },
    body: json({ jsonrpc: "2.0", id: 1, method, params }),
  });
}

describe("studio document paths on a store that validates them (SR1-SERVER-005)", () => {
  test("decision price records use even Firestore document paths", async () => {
    const address = { accountId: "account", productionId: "production" };
    const db = new StrictMemoryStateDatabase();
    for (const call of ["accept", "send_back", "choose"] as const) {
      const path = studioDecisionPricePath(address, "sources", call);
      expect(path).toEndWith(`/decisionPrices/sources-${call}`);
      await db.transaction(async (tx) => { tx.set(path, { call }); });
      expect(await db.get(path)).toEqual({ call });
      expect(() => db.get(`${path}/extra`)).toThrow("even number of components");
    }
  });

  test("the deployed operator route issues a proof session", async () => {
    const now = Date.now();
    const deps = testDeps({ db: new StrictMemoryStateDatabase(), clock: { now: () => now }, proof: PROOF });
    await withServer(deps, [], async (port) => {
      const issued = await issueProofSession(port, operatorPasskey(), now);
      expect(issued.status).toBe(200);
      const cookieValue = fieldOf(parse(issued), "cookieValue");
      expect(await loadSession(deps, cookieValue, now)).toMatchObject({ operatorIssued: true });
    });
  });

  test("sign-in, passkey enrollment, provider keys, limits, a change request and a key removal", async () => {
    const stack = await startChangeStack({ db: new StrictMemoryStateDatabase(), accounts: [LISTED] });
    try {
      const session = await signInStack(stack, LISTED);
      const auth = await enrollPasskey(stack, session);
      const productionId = await readyProduction(stack, session, auth, "strict-paths-stack");
      expect((await setLimits(stack, session, auth, productionId)).status).toBe(200);
      expect((await send(stack, "GET", "/account/keys", { cookie: session.cookie })).status).toBe(200);
      expect((await send(stack, "GET", `/api/studio/account/limits?productionId=${productionId}`, { cookie: session.cookie })).status).toBe(200);
      const requested = await requestChange(stack, session, productionId, "script", 1, LITERAL_TEXT);
      expect(requested.status).toBe(200);
      expect((await removeKey(stack, session, auth, "openai")).status).toBe(200);
    } finally {
      await stack.close();
    }
  });

  test("OAuth registration, consent, token exchange, refresh, an MCP tool call and an agent revoke", async () => {
    const deps = testDeps({ db: new StrictMemoryStateDatabase() });
    await withServer(deps, [], async (port) => {
      const session = await signInDeps(deps, ACCOUNT);
      const clientId = await registeredClient(port);
      const tokens = await connectAgent(port, deps, session, clientId, verifierOf());
      const rotated = await refreshRequest(port, clientId, tokens.refresh);
      expect(rotated.status).toBe(200);
      const access = fieldOf(parse(rotated), "access_token");
      const listed = await mcpCall(port, access, "tools/list", {});
      expect(listed.status).toBe(200);
      const called = await mcpCall(port, access, "tools/call", { name: "studio_work_list", arguments: { productionId: "prod_0001" } });
      expect(called.status).toBe(200);
      expect(called.body).not.toContain(SDK_MESSAGE);

      const agents = await loopbackRequest(port, { method: "GET", path: "/api/studio/account/agents", headers: { cookie: session.cookie } });
      expect(agents.status).toBe(200);
      const grantId = firstGrantId(parse(agents));
      const revoked = await loopbackRequest(port, {
        method: "POST",
        path: `/account/agents/${grantId}/revoke`,
        headers: { cookie: session.cookie, origin: deps.config.publicOrigin, "x-csrf-token": session.csrf },
      });
      expect(revoked.status).toBe(200);
    });
  });
});
