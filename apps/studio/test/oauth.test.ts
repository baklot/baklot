import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import type { StudioServerDeps } from "../server/deps.ts";
import { oauthRoutes } from "../server/routes/oauth.ts";
import { AgentAccessLost, assertAgentAccessCurrent, revokeAgentGrant, tokenPath, verifyAccessToken, type AgentAccess, type AgentGrantRecord } from "../server/oauth.ts";
import { digestOf } from "../server/identity.ts";
import {
  ACCOUNT,
  CLIENT_REDIRECT,
  LOOPBACK_REDIRECT,
  OTHER_ACCOUNT,
  authorizePath,
  connectAgent,
  countingDeps,
  fieldOf,
  member,
  form,
  json,
  parse,
  register,
  registeredClient,
  requestIdOf,
  signIn,
  verifierOf,
  withServer,
  type SignedIn,
} from "./agent-support.ts";
import { loopbackRequest, type LoopbackResponse } from "./support.ts";

const TOKEN_FORM = "application/x-www-form-urlencoded";

describe("agent OAuth surface (L88)", () => {
  test("dynamic registration accepts an https or loopback redirect and refuses others", async () => {
    const { deps } = countingDeps();
    await withServer(deps, [oauthRoutes], async (port) => {
      const accepted = [CLIENT_REDIRECT, LOOPBACK_REDIRECT, "http://localhost:8080/cb", "http://[::1]:9000/cb"];
      for (const uri of accepted) {
        const response = await register(port, [uri]);
        expect(response.status).toBe(201);
      }
      const refused = [
        "http://agent.example.test/callback",
        "http://localhost.evil.test/cb",
        "http://0.0.0.0/cb",
        "javascript:alert(1)",
        "claude://callback",
        "ftp://127.0.0.1/cb",
        "https://agent.example.test/cb#fragment",
        "not a url",
      ];
      for (const uri of refused) {
        const response = await register(port, [uri]);
        expect(response.status).toBe(400);
        expect(parse(response)).toEqual({ error: "invalid_redirect_uri" });
      }
      // One bad URI among good ones refuses the whole registration.
      const mixed = await register(port, [CLIENT_REDIRECT, "http://agent.example.test/cb"]);
      expect(mixed.status).toBe(400);
    });
  });

  test("authorize without a session redirects to sign-in and issues nothing", async () => {
    const { deps, transactions } = countingDeps();
    await withServer(deps, [oauthRoutes], async (port) => {
      const clientId = await registeredClient(port);
      const before = transactions();
      const response = await loopbackRequest(port, { method: "GET", path: authorizePath(clientId, verifierOf()) });
      expect(response.status).toBe(302);
      const location = response.headers.location ?? "";
      expect(location.startsWith(`${deps.config.publicOrigin}/signin?next=`)).toBe(true);
      expect(location).not.toContain("request=");
      expect(location).not.toContain("code=");
      // No pending consent, no code, no grant: the store was never written.
      expect(transactions()).toBe(before);
    });
  });

  test("an unknown client or an unregistered redirect is a plain error, never a redirect", async () => {
    const { deps } = countingDeps();
    await withServer(deps, [oauthRoutes], async (port) => {
      const session = await signIn(deps, ACCOUNT);
      const clientId = await registeredClient(port);
      const unknown = await loopbackRequest(port, {
        method: "GET",
        path: authorizePath("studio-agent-00000000000000000000000000000000", verifierOf()),
        headers: { cookie: session.cookie },
      });
      expect(unknown.status).toBe(400);
      expect(unknown.headers.location).toBeUndefined();
      const unregistered = await loopbackRequest(port, {
        method: "GET",
        path: authorizePath(clientId, verifierOf(), { redirect_uri: "https://elsewhere.example.test/cb" }),
        headers: { cookie: session.cookie },
      });
      expect(unregistered.status).toBe(400);
      expect(parse(unregistered)).toEqual({ error: "invalid_redirect_uri" });
    });
  });

  test("consent without the CSRF token is refused", async () => {
    const { deps } = countingDeps();
    await withServer(deps, [oauthRoutes], async (port) => {
      const session = await signIn(deps, ACCOUNT);
      const clientId = await registeredClient(port);
      const authorize = await loopbackRequest(port, { method: "GET", path: authorizePath(clientId, verifierOf()), headers: { cookie: session.cookie } });
      expect(authorize.status).toBe(302);
      const path = `/oauth/consent/${requestIdOf(authorize.headers.location)}`;
      const body = json({ decision: "allow" });
      const origin = deps.config.publicOrigin;

      const noToken = await loopbackRequest(port, { method: "POST", path, headers: { cookie: session.cookie, origin, "content-type": "application/json" }, body });
      expect(noToken.status).toBe(403);
      expect(parse(noToken)).toEqual({ error: "csrf_refused" });

      const wrongToken = await loopbackRequest(port, {
        method: "POST",
        path,
        headers: { cookie: session.cookie, origin, "x-csrf-token": "0".repeat(64), "content-type": "application/json" },
        body,
      });
      expect(wrongToken.status).toBe(403);

      const wrongOrigin = await loopbackRequest(port, {
        method: "POST",
        path,
        headers: { cookie: session.cookie, origin: "https://evil.example.test", "x-csrf-token": session.csrf, "content-type": "application/json" },
        body,
      });
      expect(wrongOrigin.status).toBe(403);
      expect(parse(wrongOrigin)).toEqual({ error: "origin_refused" });

      const signedOut = await loopbackRequest(port, { method: "POST", path, headers: { origin, "content-type": "application/json" }, body });
      expect(signedOut.status).toBe(401);

      // The refused attempts consumed nothing: the same consent still completes with the right token.
      const allowed = await loopbackRequest(port, {
        method: "POST",
        path,
        headers: { cookie: session.cookie, origin, "x-csrf-token": session.csrf, "content-type": "application/json" },
        body,
      });
      expect(allowed.status).toBe(200);
      expect(fieldOf(parse(allowed), "redirect")).toContain(CLIENT_REDIRECT);
    });
  });

  test("consent shows distinct local expiry times and keeps UTC fallback and expiry enforcement", async () => {
    const firstNow = Date.parse("2026-11-12T23:55:00.000Z");
    let now = firstNow;
    const { deps } = countingDeps({ clock: { now: () => now } });
    await withServer(deps, [oauthRoutes], async (port) => {
      const session = await signIn(deps, ACCOUNT);
      const clientId = await registeredClient(port);
      const authorize = async () => {
        const result = await loopbackRequest(port, { method: "GET", path: authorizePath(clientId, verifierOf()), headers: { cookie: session.cookie } });
        expect(result.status).toBe(302);
        return `/oauth/consent/${requestIdOf(result.headers.location)}`;
      };
      const read = async (path: string, query: string) => {
        const result = await loopbackRequest(port, { method: "GET", path: `${path}${query}`, headers: { cookie: session.cookie } });
        expect(result.status).toBe(200);
        return parse(result);
      };
      const first = await authorize();
      const pacific = await read(first, "?tz=America%2FLos_Angeles");
      const tokyo = await read(first, "?tz=Asia%2FTokyo");
      const invalid = await read(first, "?tz=Invalid%2FZone");
      const absent = await read(first, "");
      expect(member(pacific, "expiry")).toBe("This request ends 12 November 2026, 16:05 GMT-8.");
      expect(member(tokyo, "expiry")).toBe("This request ends 13 November 2026, 09:05 GMT+9.");
      expect(member(invalid, "expiry")).toBe("This request ends 13 November 2026, 00:05 UTC.");
      expect(member(absent, "expiry")).toBe("This request ends 13 November 2026, 00:05 UTC.");
      expect([pacific, tokyo, invalid, absent].map((view) => member(view, "expiresAt"))).toEqual(Array(4).fill(firstNow + 600_000));

      now += 120_000;
      const second = await authorize();
      const secondPacific = await read(second, "?tz=America%2FLos_Angeles");
      const secondTokyo = await read(second, "?tz=Asia%2FTokyo");
      expect(member(secondPacific, "expiry")).toBe("This request ends 12 November 2026, 16:07 GMT-8.");
      expect(member(secondTokyo, "expiry")).toBe("This request ends 13 November 2026, 09:07 GMT+9.");
      expect(member(secondPacific, "expiresAt")).toBe(firstNow + 720_000);

      now = firstNow + 600_000;
      const expired = await loopbackRequest(port, { method: "GET", path: first, headers: { cookie: session.cookie } });
      expect(expired.status).toBe(410);
      expect(parse(expired)).toEqual({ error: "expired" });
      expect(member(await read(second, ""), "expiresAt")).toBe(firstNow + 720_000);
    });
  });

  test("a consent is only the signed-in account's: another account's request is not found", async () => {
    const { deps } = countingDeps();
    await withServer(deps, [oauthRoutes], async (port) => {
      const owner = await signIn(deps, ACCOUNT);
      const other = await signIn(deps, OTHER_ACCOUNT);
      const clientId = await registeredClient(port);
      const authorize = await loopbackRequest(port, { method: "GET", path: authorizePath(clientId, verifierOf()), headers: { cookie: owner.cookie } });
      const path = `/oauth/consent/${requestIdOf(authorize.headers.location)}`;
      const read = await loopbackRequest(port, { method: "GET", path, headers: { cookie: other.cookie } });
      expect(read.status).toBe(404);
      const write = await loopbackRequest(port, {
        method: "POST",
        path,
        headers: { cookie: other.cookie, origin: deps.config.publicOrigin, "x-csrf-token": other.csrf, "content-type": "application/json" },
        body: json({ decision: "allow" }),
      });
      expect(write.status).toBe(404);
    });
  });

  test("a code exchange without S256 PKCE, with a wrong verifier, or a second time is refused", async () => {
    const { deps } = countingDeps();
    await withServer(deps, [oauthRoutes], async (port) => {
      const session = await signIn(deps, ACCOUNT);
      const clientId = await registeredClient(port);

      // `plain` is refused at authorize: the redirect carries invalid_request and no consent request is opened.
      const plainAuthorize = await loopbackRequest(port, {
        method: "GET",
        path: authorizePath(clientId, verifierOf(), { code_challenge_method: "plain" }),
        headers: { cookie: session.cookie },
      });
      expect(plainAuthorize.status).toBe(302);
      expect(new URL(plainAuthorize.headers.location ?? "").searchParams.get("error")).toBe("invalid_request");
      expect(plainAuthorize.headers.location).not.toContain("connect-agent");

      // No verifier: refused as a bad request.
      const verifier = verifierOf();
      const unused = await issueCode(port, deps, session, clientId, verifier);
      const withoutVerifier = await loopbackRequest(port, {
        method: "POST",
        path: "/oauth/token",
        headers: { "content-type": TOKEN_FORM },
        body: form({ grant_type: "authorization_code", code: unused, client_id: clientId, redirect_uri: CLIENT_REDIRECT }),
      });
      expect(withoutVerifier.status).toBe(400);
      expect(parse(withoutVerifier)).toEqual({ error: "invalid_request" });

      // A wrong verifier is refused, and it spends the code: the right verifier then fails too.
      const wrong = await exchange(port, clientId, unused, verifierOf());
      expect(wrong.status).toBe(400);
      expect(parse(wrong)).toEqual({ error: "invalid_grant" });
      const afterWrong = await exchange(port, clientId, unused, verifier);
      expect(afterWrong.status).toBe(400);
      expect(parse(afterWrong)).toEqual({ error: "invalid_grant" });

      // A second presentation of a good code is refused.
      const good = verifierOf();
      const goodCode = await issueCode(port, deps, session, clientId, good);
      expect((await exchange(port, clientId, goodCode, good)).status).toBe(200);
      const second = await exchange(port, clientId, goodCode, good);
      expect(second.status).toBe(400);
      expect(parse(second)).toEqual({ error: "invalid_grant" });
    });
  });

  test("tokens are stored only as hashes; a refresh rotates and the old refresh token is refused", async () => {
    const { deps } = countingDeps();
    await withServer(deps, [oauthRoutes], async (port) => {
      const session = await signIn(deps, ACCOUNT);
      const clientId = await registeredClient(port);
      const tokens = await connectAgent(port, deps, session, clientId, verifierOf());

      // Each record is keyed by the digest and holds no token text.
      expect(await deps.db.get(tokenPath(tokens.access))).not.toBeNull();
      expect(JSON.stringify(await deps.db.get(tokenPath(tokens.access)))).not.toContain(tokens.access);
      expect(await deps.db.get(`studioAgentTokens/${tokens.access}`)).toBeNull();
      expect(await deps.db.get(tokenPath(tokens.refresh))).not.toBeNull();
      expect(JSON.stringify(await deps.db.get(tokenPath(tokens.refresh)))).not.toContain(tokens.refresh);
      expect(tokens.access).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(createHash("sha256").update(tokens.access).digest("hex")).toMatch(/^[0-9a-f]{64}$/);

      const rotated = await refresh(port, clientId, tokens.refresh);
      expect(rotated.status).toBe(200);
      const next = fieldOf(parse(rotated), "refresh_token");
      expect(next).not.toBe(tokens.refresh);
      expect(fieldOf(parse(rotated), "access_token")).not.toBe(tokens.access);

      const reused = await refresh(port, clientId, tokens.refresh);
      expect(reused.status).toBe(400);
      expect(parse(reused)).toEqual({ error: "invalid_grant" });

      // The reuse revoked the grant, so the replacement pair dies with it (SR1-SERVER-002).
      const replacement = await refresh(port, clientId, next);
      expect(replacement.status).toBe(400);
      expect(parse(replacement)).toEqual({ error: "invalid_grant" });
      expect(await verifyAccessToken(deps, fieldOf(parse(rotated), "access_token"))).toBeNull();
      expect(await verifyAccessToken(deps, tokens.access)).toBeNull();
    });
  });

  test("a reused rotated refresh token revokes the grant before invalid_grant (SR1-SERVER-002)", async () => {
    const { deps } = countingDeps();
    await withServer(deps, [oauthRoutes], async (port) => {
      const session = await signIn(deps, ACCOUNT);
      const clientId = await registeredClient(port);
      const legitimate = await connectAgent(port, deps, session, clientId, verifierOf());

      // The attacker copies R0 and rotates it first, so it holds A1/R1.
      const stolen = await refresh(port, clientId, legitimate.refresh);
      expect(stolen.status).toBe(200);
      const attackerAccess = fieldOf(parse(stolen), "access_token");
      const attackerRefresh = fieldOf(parse(stolen), "refresh_token");

      // The legitimate client then presents R0: refused, and the family it spawned dies with it.
      const replay = await refresh(port, clientId, legitimate.refresh);
      expect(replay.status).toBe(400);
      expect(parse(replay)).toEqual({ error: "invalid_grant" });
      expect((await refresh(port, clientId, attackerRefresh)).status).toBe(400);
      expect(await verifyAccessToken(deps, attackerAccess)).toBeNull();
      expect(await verifyAccessToken(deps, legitimate.access)).toBeNull();
    });
  });

  test("the transactional access check rejects changed identities, refresh tokens, scope changes and expiry", async () => {
    let now = Date.UTC(2026, 10, 19);
    const { deps } = countingDeps({ clock: { now: () => now } });
    await withServer(deps, [oauthRoutes], async (port) => {
      const session = await signIn(deps, ACCOUNT);
      const clientId = await registeredClient(port);
      const tokens = await connectAgent(port, deps, session, clientId, verifierOf());
      const agent = await verifyAccessToken(deps, tokens.access);
      if (agent === null) throw new Error("missing live agent");
      const check = (access: AgentAccess = agent) => deps.db.transaction((tx) => assertAgentAccessCurrent(tx, access, now));
      await expect(check()).resolves.toBeUndefined();
      for (const access of [
        { ...agent, accountId: OTHER_ACCOUNT },
        { ...agent, clientId: "another-client" },
        { ...agent, grantId: "another-grant" },
        { ...agent, scope: "another-scope" },
        { ...agent, expiresAt: agent.expiresAt + 1 },
        { ...agent, token: tokens.refresh },
      ]) {
        await expect(check(access)).rejects.toBeInstanceOf(AgentAccessLost);
      }
      const path = `studioAgentGrants/${agent.grantId}`;
      const grant = await deps.db.get<AgentGrantRecord>(path);
      if (grant === null) throw new Error("missing grant record");
      for (const changed of [
        { ...grant, accountId: OTHER_ACCOUNT },
        { ...grant, clientId: "another-client" },
        { ...grant, grantId: "another-grant" },
        { ...grant, scope: "another-scope" },
      ]) {
        await deps.db.transaction(async (tx) => tx.set(path, changed));
        await expect(check()).rejects.toBeInstanceOf(AgentAccessLost);
        await deps.db.transaction(async (tx) => tx.set(path, grant));
      }
      await expect(check()).resolves.toBeUndefined();
      now = agent.expiresAt;
      await expect(check()).rejects.toBeInstanceOf(AgentAccessLost);
    });
  });

  test("both grant revocation paths invalidate a previously authenticated agent inside a transaction", async () => {
    const { deps } = countingDeps();
    await withServer(deps, [oauthRoutes], async (port) => {
      const session = await signIn(deps, ACCOUNT);
      const clientId = await registeredClient(port);
      const directTokens = await connectAgent(port, deps, session, clientId, verifierOf());
      const direct = await verifyAccessToken(deps, directTokens.access);
      if (direct === null) throw new Error("missing direct grant");
      const check = (agent: AgentAccess) => deps.db.transaction((tx) => assertAgentAccessCurrent(tx, agent, deps.clock.now()));
      await expect(check(direct)).resolves.toBeUndefined();
      expect(await revokeAgentGrant(deps, ACCOUNT, direct.grantId)).toBe("revoked");
      await expect(check(direct)).rejects.toBeInstanceOf(AgentAccessLost);

      const endpointTokens = await connectAgent(port, deps, session, clientId, verifierOf());
      const endpoint = await verifyAccessToken(deps, endpointTokens.access);
      if (endpoint === null) throw new Error("missing endpoint grant");
      await expect(check(endpoint)).resolves.toBeUndefined();
      const response = await loopbackRequest(port, {
        method: "POST", path: "/oauth/revoke", headers: { "content-type": TOKEN_FORM },
        body: form({ token: endpointTokens.access, client_id: clientId }),
      });
      expect(response.status).toBe(200);
      await expect(check(endpoint)).rejects.toBeInstanceOf(AgentAccessLost);
    });
  });

  test("a connected agent appears in its owner's list, and not in another account's", async () => {
    const { deps } = countingDeps();
    await withServer(deps, [oauthRoutes], async (port) => {
      const session = await signIn(deps, ACCOUNT);
      const clientId = await registeredClient(port);
      await connectAgent(port, deps, session, clientId, verifierOf());
      const list = await loopbackRequest(port, { method: "GET", path: "/api/studio/account/agents", headers: { cookie: session.cookie } });
      expect(list.status).toBe(200);
      const agents = member(parse(list), "agents");
      expect(Array.isArray(agents) ? agents.length : -1).toBe(1);
      const other = await signIn(deps, OTHER_ACCOUNT);
      const otherList = await loopbackRequest(port, { method: "GET", path: "/api/studio/account/agents", headers: { cookie: other.cookie } });
      expect(member(parse(otherList), "agents")).toEqual([]);
    });
  });

  test("discovery names the protected resource, the S256 method and the one scope", async () => {
    const { deps } = countingDeps();
    await withServer(deps, [oauthRoutes], async (port) => {
      const resource = parse(await loopbackRequest(port, { method: "GET", path: "/.well-known/oauth-protected-resource" }));
      expect(member(resource, "scopes_supported")).toEqual(["studio:work"]);
      expect(fieldOf(resource, "resource")).toBe(`${deps.config.publicOrigin}/mcp`);
      const server = parse(await loopbackRequest(port, { method: "GET", path: "/.well-known/oauth-authorization-server" }));
      expect(member(server, "code_challenge_methods_supported")).toEqual(["S256"]);
      expect(member(server, "scopes_supported")).toEqual(["studio:work"]);
    });
  });

  test("legacy scope cannot be newly authorized and an old code exchange reports its stored scope", async () => {
    const { deps } = countingDeps();
    await withServer(deps, [oauthRoutes], async (port) => {
      const session = await signIn(deps, ACCOUNT);
      const clientId = await registeredClient(port);
      const verifier = verifierOf();
      const refusal = await loopbackRequest(port, {
        method: "GET", path: authorizePath(clientId, verifier, { scope: "studio:assess" }), headers: { cookie: session.cookie },
      });
      expect(refusal.status).toBe(302);
      expect(new URL(refusal.headers.location ?? "").searchParams.get("error")).toBe("invalid_scope");

      // A code already issued before the scope cutover still exchanges for its original scope.
      const code = await issueCode(port, deps, session, clientId, verifier);
      await deps.db.transaction(async (tx) => {
        const path = `studioAgentCodes/${digestOf(code)}`;
        const record = await tx.get<{ readonly scope: string }>(path);
        if (record === null) throw new Error("missing code");
        tx.set(path, { ...record, scope: "studio:assess" });
      });
      const exchanged = await exchange(port, clientId, code, verifier);
      expect(exchanged.status).toBe(200);
      expect(fieldOf(parse(exchanged), "scope")).toBe("studio:assess");
      const access = await verifyAccessToken(deps, fieldOf(parse(exchanged), "access_token"));
      expect(access?.scope).toBe("studio:assess");
    });
  });

  test("refresh retains the stored legacy scope and cannot upgrade it", async () => {
    const { deps } = countingDeps();
    await withServer(deps, [oauthRoutes], async (port) => {
      const session = await signIn(deps, ACCOUNT);
      const clientId = await registeredClient(port);
      const tokens = await connectAgent(port, deps, session, clientId, verifierOf());
      const access = await verifyAccessToken(deps, tokens.access);
      if (access === null) throw new Error("missing grant");
      await deps.db.transaction(async (tx) => {
        const path = `studioAgentGrants/${access.grantId}`;
        const grant = await tx.get<AgentGrantRecord>(path);
        if (grant === null) throw new Error("missing grant");
        tx.set(path, { ...grant, scope: "studio:assess" });
      });
      const widened = await loopbackRequest(port, {
        method: "POST", path: "/oauth/token", headers: { "content-type": TOKEN_FORM },
        body: form({ grant_type: "refresh_token", refresh_token: tokens.refresh, client_id: clientId, scope: "studio:work" }),
      });
      expect(widened.status).toBe(400);
      expect(parse(widened)).toEqual({ error: "invalid_scope" });
      const rotated = await refresh(port, clientId, tokens.refresh);
      expect(rotated.status).toBe(200);
      expect(fieldOf(parse(rotated), "scope")).toBe("studio:assess");
      expect((await verifyAccessToken(deps, fieldOf(parse(rotated), "access_token")))?.scope).toBe("studio:assess");
    });
  });
});

/** Authorize and allow for a fresh code under the given verifier. Returns the code. */
async function issueCode(port: number, deps: StudioServerDeps, session: SignedIn, clientId: string, verifier: string): Promise<string> {
  const authorize = await loopbackRequest(port, { method: "GET", path: authorizePath(clientId, verifier), headers: { cookie: session.cookie } });
  const consent = await loopbackRequest(port, {
    method: "POST",
    path: `/oauth/consent/${requestIdOf(authorize.headers.location)}`,
    headers: { cookie: session.cookie, origin: deps.config.publicOrigin, "x-csrf-token": session.csrf, "content-type": "application/json" },
    body: json({ decision: "allow" }),
  });
  const code = new URL(fieldOf(parse(consent), "redirect")).searchParams.get("code");
  if (code === null) throw new Error("no code");
  return code;
}

function exchange(port: number, clientId: string, code: string, verifier: string): Promise<LoopbackResponse> {
  return loopbackRequest(port, {
    method: "POST",
    path: "/oauth/token",
    headers: { "content-type": TOKEN_FORM },
    body: form({ grant_type: "authorization_code", code, client_id: clientId, redirect_uri: CLIENT_REDIRECT, code_verifier: verifier }),
  });
}

function refresh(port: number, clientId: string, token: string): Promise<LoopbackResponse> {
  return loopbackRequest(port, {
    method: "POST",
    path: "/oauth/token",
    headers: { "content-type": TOKEN_FORM },
    body: form({ grant_type: "refresh_token", refresh_token: token, client_id: clientId }),
  });
}
