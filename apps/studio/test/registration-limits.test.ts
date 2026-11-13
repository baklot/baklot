import { describe, expect, test } from "bun:test";
import { MemoryStateDatabase } from "../../../packages/pipeline/src/hosted/memory-state.ts";
import { REGISTRATION_LIMITS, registerClient } from "../server/oauth.ts";
import { oauthRoutes } from "../server/routes/oauth.ts";
import { ACCOUNT, authorizePath, CLIENT_REDIRECT, connectAgent, fieldOf, form, LOOPBACK_REDIRECT, parse, register, registeredClient, signIn, verifierOf, withServer } from "./agent-support.ts";
import { manualClock, pathsWithPrefix } from "./browser-acts.ts";
import { loopbackRequest, testDeps } from "./support.ts";

/**
 * SR1-SERVER-001. Public registration stays open, and its writes are bounded: a client address registers a fixed number
 * of clients an hour, the deployment holds a fixed number of unexpired registrations, and an expired registration is unknown.
 */

const START = 1_700_000_000_000;
const DAY_MS = 24 * 60 * 60 * 1000;
const BODY = { client_name: "Quota agent", redirect_uris: [CLIENT_REDIRECT] };
const CLIENTS = "studioAgentClients/";

describe("dynamic registration limits (SR1-SERVER-001)", () => {
  test("one client address registers its hourly allowance; the next is refused with no write, and another address is unaffected", async () => {
    const db = new MemoryStateDatabase();
    const clock = manualClock(START);
    const deps = testDeps({ db, clock });
    for (let i = 0; i < REGISTRATION_LIMITS.perClientAddressPerHour; i++) {
      await registerClient(deps, BODY, "203.0.113.7");
    }
    expect(pathsWithPrefix(db, CLIENTS)).toHaveLength(REGISTRATION_LIMITS.perClientAddressPerHour);

    await expect(registerClient(deps, BODY, "203.0.113.7")).rejects.toMatchObject({ status: 429, code: "rate_limited" });
    expect(pathsWithPrefix(db, CLIENTS)).toHaveLength(REGISTRATION_LIMITS.perClientAddressPerHour);

    await registerClient(deps, BODY, "203.0.113.8");
    expect(pathsWithPrefix(db, CLIENTS)).toHaveLength(REGISTRATION_LIMITS.perClientAddressPerHour + 1);

    clock.set(START + REGISTRATION_LIMITS.perClientAddressWindowMs);
    await registerClient(deps, BODY, "203.0.113.7");
    expect(pathsWithPrefix(db, CLIENTS)).toHaveLength(REGISTRATION_LIMITS.perClientAddressPerHour + 2);
  });

  test("the public route answers 429 to the client address past its allowance", async () => {
    const db = new MemoryStateDatabase();
    const deps = testDeps({ db, clock: manualClock(START) });
    await withServer(deps, [oauthRoutes], async (port) => {
      for (let i = 0; i < REGISTRATION_LIMITS.perClientAddressPerHour; i++) {
        expect((await register(port, [CLIENT_REDIRECT, LOOPBACK_REDIRECT])).status).toBe(201);
      }
      const refused = await register(port, [CLIENT_REDIRECT, LOOPBACK_REDIRECT]);
      expect(refused.status).toBe(429);
      expect(JSON.parse(refused.body)).toEqual({ error: "rate_limited" });
    });
    expect(pathsWithPrefix(db, CLIENTS)).toHaveLength(REGISTRATION_LIMITS.perClientAddressPerHour);
  });

  test("the deployment holds at most liveUnusedRegistrations unexpired registrations, and frees them as they expire", async () => {
    const db = new MemoryStateDatabase();
    const clock = manualClock(START);
    const deps = testDeps({ db, clock });
    const addresses = REGISTRATION_LIMITS.liveUnusedRegistrations / REGISTRATION_LIMITS.perClientAddressPerHour;
    for (let address = 0; address < addresses; address++) {
      for (let i = 0; i < REGISTRATION_LIMITS.perClientAddressPerHour; i++) {
        await registerClient(deps, BODY, `198.51.100.${address}`);
      }
    }
    expect(pathsWithPrefix(db, CLIENTS)).toHaveLength(REGISTRATION_LIMITS.liveUnusedRegistrations);

    await expect(registerClient(deps, BODY, "192.0.2.200")).rejects.toMatchObject({ status: 429, code: "rate_limited" });
    expect(pathsWithPrefix(db, CLIENTS)).toHaveLength(REGISTRATION_LIMITS.liveUnusedRegistrations);

    clock.set(START + 2 * REGISTRATION_LIMITS.unusedRegistrationLifetimeMs);
    await registerClient(deps, BODY, "192.0.2.200");
    expect(pathsWithPrefix(db, CLIENTS)).toHaveLength(REGISTRATION_LIMITS.liveUnusedRegistrations + 1);
  });

  test("an expired registration is unknown: it cannot start a new authorization", async () => {
    const clock = manualClock(START);
    const deps = testDeps({ clock });
    await withServer(deps, [oauthRoutes], async (port) => {
      const session = await signIn(deps, ACCOUNT);
      const clientId = await registeredClient(port);
      const verifier = verifierOf();
      const before = await loopbackRequest(port, { method: "GET", path: authorizePath(clientId, verifier), headers: { cookie: session.cookie } });
      expect(before.status).toBe(302);

      clock.set(START + REGISTRATION_LIMITS.unusedRegistrationLifetimeMs + DAY_MS);
      const after = await loopbackRequest(port, { method: "GET", path: authorizePath(clientId, verifier), headers: { cookie: session.cookie } });
      expect(after.status).toBe(400);
      expect(JSON.parse(after.body)).toEqual({ error: "invalid_client" });
    });
  });

  test("the deployment quota lasts as long as the registrations it counts: full at span minus one, free at span plus one (N1)", async () => {
    const db = new MemoryStateDatabase();
    const clock = manualClock(START);
    const deps = testDeps({ db, clock });
    const span = REGISTRATION_LIMITS.unusedRegistrationLifetimeMs;
    const addresses = REGISTRATION_LIMITS.liveUnusedRegistrations / REGISTRATION_LIMITS.perClientAddressPerHour;
    for (let address = 0; address < addresses; address++) {
      for (let i = 0; i < REGISTRATION_LIMITS.perClientAddressPerHour; i++) {
        await registerClient(deps, BODY, `198.51.100.${address}`);
      }
    }
    clock.set(START + span - 1);
    await expect(registerClient(deps, BODY, "192.0.2.200")).rejects.toMatchObject({ status: 429, code: "rate_limited" });
    expect(pathsWithPrefix(db, CLIENTS)).toHaveLength(REGISTRATION_LIMITS.liveUnusedRegistrations);

    clock.set(START + span + 1);
    await registerClient(deps, BODY, "192.0.2.200");
    expect(pathsWithPrefix(db, CLIENTS)).toHaveLength(REGISTRATION_LIMITS.liveUnusedRegistrations + 1);
  });

  test("IPv6 clients are limited per /64: addresses in one subnet share the hourly allowance, another subnet is unaffected (N1)", async () => {
    const db = new MemoryStateDatabase();
    const deps = testDeps({ db, clock: manualClock(START) });
    for (let i = 0; i < REGISTRATION_LIMITS.perClientAddressPerHour; i++) {
      await registerClient(deps, BODY, `2001:db8:0:1::${(i + 1).toString(16)}`);
    }
    await expect(registerClient(deps, BODY, "2001:db8:0:1:ffff:ffff:ffff:ffff")).rejects.toMatchObject({ status: 429, code: "rate_limited" });
    expect(pathsWithPrefix(db, CLIENTS)).toHaveLength(REGISTRATION_LIMITS.perClientAddressPerHour);
    await registerClient(deps, BODY, "2001:db8:0:2::1");
    expect(pathsWithPrefix(db, CLIENTS)).toHaveLength(REGISTRATION_LIMITS.perClientAddressPerHour + 1);
  });

  test("a refresh is refused once the client's registration has expired, as an authorization is (N3)", async () => {
    const clock = manualClock(START);
    const deps = testDeps({ clock });
    await withServer(deps, [oauthRoutes], async (port) => {
      const session = await signIn(deps, ACCOUNT);
      const clientId = await registeredClient(port);
      const tokens = await connectAgent(port, deps, session, clientId, verifierOf());
      clock.set(START + DAY_MS);
      const rotated = await loopbackRequest(port, { method: "POST", path: "/oauth/token", headers: { "content-type": "application/x-www-form-urlencoded" }, body: form({ grant_type: "refresh_token", refresh_token: tokens.refresh, client_id: clientId }) });
      expect(rotated.status).toBe(200);
      const next = fieldOf(parse(rotated), "refresh_token");

      // The rotated refresh token was issued a day in and lasts 30 days, so it is live until day 31. The client's registration
      // expires at day 30. One millisecond past that, only the registration has expired, so only the client check can refuse.
      clock.set(START + REGISTRATION_LIMITS.unusedRegistrationLifetimeMs + 1);
      const expired = await loopbackRequest(port, { method: "POST", path: "/oauth/token", headers: { "content-type": "application/x-www-form-urlencoded" }, body: form({ grant_type: "refresh_token", refresh_token: next, client_id: clientId }) });
      expect(expired.status).toBe(400);
      expect(parse(expired)).toEqual({ error: "invalid_client" });
    });
  });
});
