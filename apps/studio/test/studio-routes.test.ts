import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { createStudioServer } from "../server/app.ts";
import type { StudioContext } from "../server/http.ts";
import { clientOf } from "../server/routes/auth.ts";
import { oauthRoutes } from "../server/routes/oauth.ts";
import {
  browser,
  jsonOf,
  HTTPS_ORIGIN,
  LISTED,
  latestCode,
  OTHER_LISTED,
  requestCode,
  sessionSetCookie,
  startHarness,
  tokenOf,
  verifyCode,
  type HarnessRequest,
  type SignInHarness,
} from "./sign-in-harness.ts";
import { closeServer, listenLoopback, loopbackRequest, type LoopbackResponse } from "./support.ts";

/**
 * The studio routes of M1 (Phase D): the four table routes, the session they need, the account they read from the
 * session, the CSRF and Origin checks, and the refusals. Each test runs the production table over a recording store.
 */

const TITLE = "Summer card";
let open: SignInHarness[] = [];

afterEach(async () => {
  for (const h of open) await h.close();
  open = [];
});

async function harness(): Promise<SignInHarness> {
  const h = await startHarness({ accounts: [LISTED, OTHER_LISTED] });
  open.push(h);
  return h;
}

/** A string field of a JSON reply. A reply without it fails the test here, so no field is trusted unchecked. */
function textOf(res: LoopbackResponse, field: string): string {
  const body = jsonOf(res);
  const value: unknown = typeof body === "object" && body !== null ? Reflect.get(body, field) : undefined;
  if (typeof value !== "string") throw new Error(`the reply has no ${field}: ${res.status}`);
  return value;
}

interface Session {
  readonly cookie: string;
  /** The CSRF token the browser holds, read from GET /auth/session as the client does. */
  readonly csrf: string;
  readonly accountId: string;
}

/** Signs an address in with the captured code, then reads the session the way the browser does. */
async function signIn(h: SignInHarness, email: string): Promise<Session> {
  await requestCode(h, email);
  const verified = await verifyCode(h, email, latestCode(h));
  const setCookie = sessionSetCookie(verified);
  if (setCookie === undefined) throw new Error(`sign-in failed: ${verified.status}`);
  const cookie = `baklot-studio=${tokenOf(setCookie)}`;
  const current = await h.request({ method: "GET", path: "/auth/session", headers: { cookie } });
  return { cookie, csrf: textOf(current, "csrfToken"), accountId: textOf(current, "accountId") };
}

interface Call {
  readonly method: HarnessRequest["method"];
  readonly path: string;
  readonly session?: Session;
  /** Sends the session's CSRF token in x-csrf-token. */
  readonly csrf?: boolean;
  readonly headers?: Readonly<Record<string, string>>;
  readonly json?: unknown;
}

function call(h: SignInHarness, input: Call): Promise<LoopbackResponse> {
  const headers: Record<string, string> = { origin: h.origin, ...input.headers };
  if (input.session !== undefined) headers["cookie"] = input.session.cookie;
  if (input.csrf === true && input.session !== undefined) headers["x-csrf-token"] = input.session.csrf;
  return h.request({ method: input.method, path: input.path, headers, ...(input.json === undefined ? {} : { json: input.json }) });
}

function createBody(title: string, createToken: string) {
  return { from: "brief", title, createToken, form: "film", medium: "picture", story: "factual essay", ask: `Make a film about ${title}.`, choice: { client: { projectId: "own" }, part: null } };
}

function create(h: SignInHarness, session: Session, title: string, createToken: string): Promise<LoopbackResponse> {
  return call(h, { method: "POST", path: "/api/studio/productions", session, csrf: true, json: createBody(title, createToken) });
}

function home(h: SignInHarness, session: Session): Promise<LoopbackResponse> {
  return call(h, { method: "GET", path: "/api/studio/home", session });
}

describe("the studio routes need a session", () => {
  test("home, new, production and create answer 401 without a session, and an unsigned create writes nothing", async () => {
    const h = await harness();
    const before = h.store.transactions();

    for (const path of ["/api/studio/home", "/api/studio/new", "/api/studio/productions/studio-unknown"]) {
      const res = await call(h, { method: "GET", path });
      expect(res.status).toBe(401);
      expect(jsonOf(res)).toEqual({ error: "unauthenticated" });
    }

    const unsigned = await call(h, {
      method: "POST",
      path: "/api/studio/productions",
      headers: { "x-csrf-token": "0".repeat(64) },
      json: createBody(TITLE, "unsigned"),
    });
    expect(unsigned.status).toBe(401);
    expect(jsonOf(unsigned)).toEqual({ error: "unauthenticated" });
    expect(h.store.transactions()).toBe(before);
  });
});

describe("a production is created from a commission and read back", () => {
  test("a create writes the commission; home lists it and the production frame reads it back", async () => {
    const h = await harness();
    const owner = await signIn(h, LISTED);

    const created = await create(h, owner, TITLE, "summer-1");
    expect(created.status).toBe(200);
    const productionId = textOf(created, "productionId");
    expect(productionId).toMatch(/^studio-[a-z2-7]{26}$/);

    expect(jsonOf(await home(h, owner))).toMatchObject({ items: [expect.objectContaining({ productionId })], canCreate: true });

    const frame = await call(h, { method: "GET", path: `/api/studio/productions/${productionId}`, session: owner });
    expect(frame.status).toBe(200);
    expect(jsonOf(frame)).toMatchObject({ productionId, title: TITLE });

    const choices = await call(h, { method: "GET", path: "/api/studio/new", session: owner });
    expect(choices.status).toBe(200);
    expect(jsonOf(choices)).toMatchObject({ clients: [{ projectId: "own", title: "Your own work" }] });
  });

  test("a replayed create with the same token names the same production and lists it once", async () => {
    const h = await harness();
    const owner = await signIn(h, LISTED);
    const first = textOf(await create(h, owner, TITLE, "replay-1"), "productionId");
    const second = textOf(await create(h, owner, TITLE, "replay-1"), "productionId");
    expect(second).toBe(first);
    expect(jsonOf(await home(h, owner))).toMatchObject({ items: [expect.objectContaining({ productionId: first })], canCreate: true });
  });

  test("a production id outside the id shape answers 404 before any read", async () => {
    const h = await harness();
    const owner = await signIn(h, LISTED);
    const res = await call(h, { method: "GET", path: "/api/studio/productions/a%2Fb", session: owner });
    expect(res.status).toBe(404);
    expect(jsonOf(res)).toEqual({ error: "not_found" });
  });
});

describe("the account comes from the session only", () => {
  test("a production of another account answers 404 and is not listed for that account, even when the request names the owner", async () => {
    const h = await harness();
    const owner = await signIn(h, LISTED);
    const stranger = await signIn(h, OTHER_LISTED);
    expect(stranger.accountId).not.toBe(owner.accountId);
    const productionId = textOf(await create(h, owner, TITLE, "owned-1"), "productionId");

    const miss = await call(h, { method: "GET", path: `/api/studio/productions/${productionId}`, session: stranger });
    expect(miss.status).toBe(404);
    expect(jsonOf(miss)).toEqual({ error: "not_found" });

    // Negative control: the account in the request must not open the owner's production (L69, the account is the session's).
    const named = await call(h, {
      method: "GET",
      path: `/api/studio/productions/${productionId}?accountId=${encodeURIComponent(owner.accountId)}`,
      session: stranger,
    });
    expect(named.status).toBe(404);

    expect(jsonOf(await home(h, stranger))).toMatchObject({ items: [], canCreate: true, archived: 0, grouping: { showClients: false, unplaced: [], sharedWithYou: [] } });
    const own = await call(h, { method: "GET", path: `/api/studio/productions/${productionId}`, session: owner });
    expect(own.status).toBe(200);
  });
});

describe("state-changing requests are checked before anything is written", () => {
  test("a create without the CSRF token, with a wrong one, or from a foreign Origin is refused 403 and writes nothing", async () => {
    const h = await harness();
    const owner = await signIn(h, LISTED);
    const transactions = h.store.transactions();
    const writes = h.store.writes().length;

    const withoutToken = await call(h, { method: "POST", path: "/api/studio/productions", session: owner, json: createBody(TITLE, "no-csrf") });
    expect(withoutToken.status).toBe(403);
    expect(jsonOf(withoutToken)).toEqual({ error: "csrf_refused" });

    const wrongToken = await call(h, {
      method: "POST",
      path: "/api/studio/productions",
      session: owner,
      headers: { "x-csrf-token": "0".repeat(64) },
      json: createBody(TITLE, "wrong-csrf"),
    });
    expect(wrongToken.status).toBe(403);
    expect(jsonOf(wrongToken)).toEqual({ error: "csrf_refused" });

    const foreign = await call(h, {
      method: "POST",
      path: "/api/studio/productions",
      session: owner,
      headers: { origin: "https://evil.example", "x-csrf-token": owner.csrf },
      json: createBody(TITLE, "foreign-origin"),
    });
    expect(foreign.status).toBe(403);
    expect(jsonOf(foreign)).toEqual({ error: "origin_refused" });

    expect(h.store.transactions()).toBe(transactions);
    expect(h.store.writes()).toHaveLength(writes);
    expect(jsonOf(await home(h, owner))).toMatchObject({ items: [], canCreate: true, archived: 0, grouping: { showClients: false, unplaced: [], sharedWithYou: [] } });
  });

  test("a create whose body is not an object of two strings, or whose title is blank, is refused before any write", async () => {
    const h = await harness();
    const owner = await signIn(h, LISTED);
    const transactions = h.store.transactions();

    const bodies: Array<{ readonly json: unknown; readonly status: number; readonly error: string }> = [
      { json: [], status: 400, error: "invalid_body" },
      { json: { title: 5, createToken: "number-title" }, status: 400, error: "invalid_body" },
      { json: { title: TITLE }, status: 400, error: "invalid_body" },
      { json: createBody("   ", "blank-title"), status: 400, error: "invalid_input" },
      { json: { title: TITLE, createToken: "title-only" }, status: 400, error: "invalid_body" },
    ];
    for (const body of bodies) {
      const res = await call(h, { method: "POST", path: "/api/studio/productions", session: owner, csrf: true, json: body.json });
      expect(res.status).toBe(body.status);
      expect(jsonOf(res)).toEqual({ error: body.error });
    }
    expect(h.store.transactions()).toBe(transactions);
  });
});

describe("the client a rate limit counts", () => {
  test("behind the https origin the last X-Forwarded-For entry is the client, and an earlier entry opens no new one", async () => {
    const h = await startHarness({ origin: HTTPS_ORIGIN, accounts: [] });
    open.push(h);
    for (let send = 0; send < 10; send++) {
      expect((await requestCode(h, `visitor${send}@example.com`, `forged-${send}, 198.51.100.9`)).status).toBe(202);
    }
    expect((await requestCode(h, "visitor10@example.com", "forged-10, 198.51.100.9")).status).toBe(429);
    expect((await requestCode(h, "visitor11@example.com", "198.51.100.10")).status).toBe(202);
  });
});

describe("anchored load balancer client addresses", () => {
  const LB = "35.219.200.11";
  const OTHER_LB = "35.219.200.17";
  const ANCHOR = [`${LB}/32`];
  const HOPS = [
    "74.125.212.69", "74.125.212.37", "74.125.212.238", "74.125.212.169", "74.125.212.134",
    "66.102.6.74", "66.102.6.71", "66.102.6.6", "66.102.6.226", "66.102.6.192", "66.102.6.134",
    "64.233.172.68", "64.233.172.205", "192.178.15.200", "192.178.15.1", "192.178.15.229",
  ];
  const CLIENT = "203.0.113.9";

  async function send(h: SignInHarness, email: string, chain: string, witness?: string): Promise<LoopbackResponse> {
    return h.request({
      method: "POST",
      path: "/auth/code",
      headers: browser(h, witness === undefined ? {} : { "x-fah-client-ip": witness }, chain),
      json: { email },
    });
  }

  test("T1: one client keeps its limit as forged entries and hops change", async () => {
    const h = await startHarness({ origin: HTTPS_ORIGIN, accounts: [], trustedProxies: ANCHOR });
    open.push(h);
    for (let i = 0; i < 10; i++) {
      expect((await send(h, `visitor${i}@example.com`, `forged-${i}, 198.51.100.${i}, ${CLIENT}, ${LB}, ${HOPS[i]}`, CLIENT)).status).toBe(202);
    }
    expect((await send(h, "visitor10@example.com", `forged-10, ${CLIENT}, ${LB}, ${HOPS[10]}`, CLIENT)).status).toBe(429);
    expect((await send(h, "visitor11@example.com", `203.0.113.10, ${LB}, ${HOPS[11]}`)).status).toBe(202);
  });

  test("T2: unmatched requests share a limit and cannot reach a forged anchor", async () => {
    const h = await startHarness({ origin: HTTPS_ORIGIN, accounts: [], trustedProxies: ANCHOR });
    open.push(h);
    for (let i = 0; i < 10; i++) {
      expect((await send(h, `visitor${i}@example.com`, `forged-${i}, ${LB}, 203.0.113.${40 + i}, ${OTHER_LB}, ${HOPS[i]}`)).status).toBe(202);
    }
    expect((await send(h, "visitor10@example.com", `forged-10, ${LB}, 203.0.113.50, ${OTHER_LB}, ${HOPS[10]}`)).status).toBe(429);
    expect((await send(h, "visitor11@example.com", `203.0.113.60, ${LB}, ${HOPS[12]}`)).status).toBe(202);
  });

  test("T3: a disagreeing witness can only move requests into the shared limit", async () => {
    const h = await startHarness({ origin: HTTPS_ORIGIN, accounts: [], trustedProxies: ANCHOR });
    open.push(h);
    for (let i = 0; i < 10; i++) {
      expect((await send(h, `visitor${i}@example.com`, `203.0.113.${100 + i}, ${LB}, ${HOPS[i]}`, `192.0.2.${i + 1}`)).status).toBe(202);
    }
    expect((await send(h, "visitor10@example.com", `203.0.113.110, ${LB}, ${HOPS[10]}`, "192.0.2.11")).status).toBe(429);
    expect((await send(h, "visitor11@example.com", `203.0.113.111, ${LB}, ${HOPS[11]}`, "203.0.113.111")).status).toBe(202);
  });

  test("without configured addresses clients behind the same last hop share a limit", async () => {
    const h = await startHarness({ origin: HTTPS_ORIGIN, accounts: [] });
    open.push(h);
    const lines: string[] = [];
    const log = spyOn(console, "log").mockImplementation((line: unknown) => lines.push(String(line)));
    try {
      for (let i = 0; i < 10; i++) {
        expect((await send(h, `visitor${i}@example.com`, `forged-${i}, ${CLIENT}, ${LB}, 74.125.212.69`)).status).toBe(202);
      }
      expect((await send(h, "visitor10@example.com", `forged-10, ${CLIENT}, ${LB}, 74.125.212.69`)).status).toBe(429);
      expect((await send(h, "visitor11@example.com", `203.0.113.10, ${LB}, 74.125.212.69`)).status).toBe(429);
      expect(JSON.parse(lines[0]!)).toEqual(expect.objectContaining({ client: "74.125.212.69", anchored: null }));
    } finally {
      log.mockRestore();
    }
  });

  test("an empty final entry falls back to the socket when no addresses are configured", async () => {
    const h = await startHarness({ origin: HTTPS_ORIGIN, accounts: [], trustedProxies: [] });
    open.push(h);
    const lines: string[] = [];
    const log = spyOn(console, "log").mockImplementation((line: unknown) => lines.push(String(line)));
    try {
      expect((await requestCode(h, "invalid", "198.51.100.9, ")).status).toBe(400);
      expect(lines).toHaveLength(1);
      expect(JSON.parse(lines[0]!)).toEqual({
        severity: "INFO",
        event: "client_address",
        route: "/auth/code",
        forwarded: 2,
        tail: ["198.51.100.9", "invalid"],
        fahClientIp: null,
        socket: "127.0.0.1",
        client: "127.0.0.1",
        anchored: null,
      });
    } finally {
      log.mockRestore();
    }
  });

  const longEntry = "x".repeat(12_000);
  const unanchoredCases: Array<{ name: string; chain: string; witness?: string }> = [
    { name: "disagreeing witness", chain: `${CLIENT}, ${LB}, ${HOPS[0]}`, witness: "192.0.2.1" },
    { name: "empty witness", chain: `${CLIENT}, ${LB}, ${HOPS[0]}`, witness: "" },
    { name: "joined witness", chain: `${CLIENT}, ${LB}, ${HOPS[0]}`, witness: `${CLIENT}, 192.0.2.1` },
    { name: "leftmost anchor without client", chain: `${LB}, ${HOPS[0]}` },
    { name: "anchor only", chain: LB },
    { name: "empty client", chain: `, ${LB}, ${HOPS[0]}` },
    { name: "invalid client", chain: `not-an-ip, ${LB}, ${HOPS[0]}` },
    { name: "client with port", chain: `${CLIENT}:443, ${LB}, ${HOPS[0]}` },
    { name: "no hop", chain: `${CLIENT}, ${LB}` },
    { name: "two hops", chain: `${CLIENT}, ${LB}, ${HOPS[0]}, ${HOPS[1]}` },
    { name: "empty hop", chain: `${CLIENT}, ${LB}, ` },
    { name: "invalid hop", chain: `${CLIENT}, ${LB}, not-an-ip` },
    { name: "other load balancer", chain: `${CLIENT}, ${OTHER_LB}, ${HOPS[0]}` },
    { name: "invalid load balancer", chain: `${CLIENT}, 035.219.200.11, ${HOPS[0]}` },
    { name: "forged earlier anchor", chain: `forged, ${LB}, ${CLIENT}, ${OTHER_LB}, ${HOPS[0]}` },
    { name: "long invalid client", chain: `${longEntry}, ${LB}, ${HOPS[0]}` },
  ];
  for (const entry of unanchoredCases) {
    test(`T4: ${entry.name} uses the shared key`, async () => {
      const h = await startHarness({ origin: HTTPS_ORIGIN, accounts: [], trustedProxies: ANCHOR });
      open.push(h);
      const lines: string[] = [];
      const log = spyOn(console, "log").mockImplementation((line: unknown) => lines.push(String(line)));
      try {
        expect((await send(h, "invalid", entry.chain, entry.witness)).status).toBe(400);
        expect(lines).toHaveLength(1);
        expect(JSON.parse(lines[0]!)).toEqual(expect.objectContaining({ client: "unanchored", anchored: false }));
        expect(Buffer.byteLength(lines[0]!, "utf8")).toBeLessThan(512);
        expect(lines[0]).not.toContain(longEntry);
      } finally {
        log.mockRestore();
      }
    });
  }

  test("T4: an absent forwarded header and a non-string witness use the shared key", async () => {
    const h = await startHarness({ origin: HTTPS_ORIGIN, accounts: [], trustedProxies: ANCHOR });
    open.push(h);
    const lines: string[] = [];
    const log = spyOn(console, "log").mockImplementation((line: unknown) => lines.push(String(line)));
    try {
      expect((await h.request({ method: "POST", path: "/auth/code", headers: { origin: h.origin }, json: { email: "invalid" } })).status).toBe(400);
      expect(lines).toHaveLength(1);
      expect(JSON.parse(lines[0]!)).toEqual({
        severity: "INFO",
        event: "client_address",
        route: "/auth/code",
        forwarded: 0,
        tail: [],
        fahClientIp: null,
        socket: "127.0.0.1",
        client: "unanchored",
        anchored: false,
      });
      const context = { deps: h.deps, headers: { "x-forwarded-for": `${CLIENT}, ${LB}, ${HOPS[0]}`, "x-fah-client-ip": [CLIENT] }, remoteAddress: "127.0.0.1", url: new URL("/auth/code", h.origin) } as unknown as StudioContext;
      expect(clientOf(context)).toBe("unanchored");
      expect(JSON.parse(lines[1]!)).toEqual(expect.objectContaining({ fahClientIp: "invalid", client: "unanchored", anchored: false }));
    } finally {
      log.mockRestore();
    }
  });

  test("T5: valid anchored chains select only the client before the anchor", async () => {
    const h = await startHarness({ origin: HTTPS_ORIGIN, accounts: [], trustedProxies: ANCHOR });
    const ipv6 = await startHarness({ origin: HTTPS_ORIGIN, accounts: [], trustedProxies: ["2001:db8::1/128"] });
    open.push(h, ipv6);
    const cases: Array<{ chain: string; client: string; witness?: string }> = [
      { chain: `${CLIENT}, ${LB}, ${HOPS[0]}`, client: CLIENT },
      { chain: `${CLIENT}, ${LB}, ${HOPS[0]}`, client: CLIENT, witness: CLIENT },
      { chain: `forged, ${LB}, ${CLIENT}, ${LB}, ${HOPS[0]}`, client: CLIENT },
      { chain: `${CLIENT}, ::ffff:${LB}, ${HOPS[0]}`, client: CLIENT },
      { chain: `2001:db8::9, ${LB}, ${HOPS[0]}`, client: "2001:db8::9" },
      { chain: `${LB}, ${LB}, ${HOPS[0]}`, client: LB },
      { chain: `192.0.2.1, 198.51.100.200, ${LB}, 66.102.6.1, ${CLIENT}, ${LB}, ${HOPS[0]}`, client: CLIENT },
      { chain: `192.0.2.101, 198.51.100.101, ${LB}, 66.102.6.1, ${CLIENT}, ${LB}, 64.233.172.36`, client: CLIENT },
    ];
    const lines: string[] = [];
    const log = spyOn(console, "log").mockImplementation((line: unknown) => lines.push(String(line)));
    try {
      for (const entry of cases) expect((await send(h, "invalid", entry.chain, entry.witness)).status).toBe(400);
      expect((await send(ipv6, "invalid", `${CLIENT}, 2001:DB8:0:0:0:0:0:1, ${HOPS[0]}`)).status).toBe(400);
      expect((await send(ipv6, "invalid", `${CLIENT}, 2001:db8::2, ${HOPS[0]}`)).status).toBe(400);
      expect(lines).toHaveLength(cases.length + 2);
      for (const [i, entry] of cases.entries()) {
        expect(JSON.parse(lines[i]!)).toEqual(expect.objectContaining({ client: entry.client, anchored: true }));
      }
      expect(JSON.parse(lines[cases.length]!)).toEqual(expect.objectContaining({ client: CLIENT, anchored: true }));
      expect(JSON.parse(lines[cases.length + 1]!)).toEqual(expect.objectContaining({ client: "unanchored", anchored: false }));
    } finally {
      log.mockRestore();
    }
  });

  test("T6: counted https requests log bounded address fields and http logs none", async () => {
    const https = await startHarness({ origin: HTTPS_ORIGIN, accounts: [], trustedProxies: ANCHOR });
    const http = await startHarness({ accounts: [] });
    open.push(https, http);
    const oauth = createStudioServer(https.deps, [oauthRoutes]);
    const port = await listenLoopback(oauth);
    const lines: string[] = [];
    const log = spyOn(console, "log").mockImplementation((line: unknown) => lines.push(String(line)));
    try {
      const forwarded = `ignored, 198.51.100.7, ${CLIENT}, ${LB}, 74.125.212.69`;
      const headers = browser(https, { "x-fah-client-ip": CLIENT, cookie: "session-secret" }, forwarded);
      expect((await https.request({ method: "POST", path: "/auth/code?query-secret=1", headers, json: { email: "private@example.com" } })).status).toBe(202);
      expect((await https.request({ method: "POST", path: "/auth/verify", headers, json: { email: "private@example.com", code: "code-secret" } })).status).toBe(400);
      const body = Buffer.from(JSON.stringify({ privateField: "oauth-private-payload" }));
      expect((await loopbackRequest(port, {
        method: "POST",
        path: "/oauth/register",
        headers: { ...headers, "content-type": "application/json", "content-length": String(body.length) },
        body,
      })).status).toBe(400);
      expect((await http.request({ method: "POST", path: "/auth/code", headers: { origin: http.origin, "x-forwarded-for": forwarded }, json: { email: "invalid" } })).status).toBe(400);
      expect(lines).toHaveLength(3);
      for (const [i, route] of ["/auth/code", "/auth/verify", "/oauth/register"].entries()) {
        expect(JSON.parse(lines[i]!)).toEqual({
          severity: "INFO",
          event: "client_address",
          route,
          forwarded: 5,
          tail: ["198.51.100.7", CLIENT, LB, "74.125.212.69"],
          fahClientIp: CLIENT,
          socket: "127.0.0.1",
          client: CLIENT,
          anchored: true,
        });
        for (const secret of ["private@example.com", "code-secret", "session-secret", "oauth-private-payload", "query-secret"]) {
          expect(lines[i]).not.toContain(secret);
        }
      }
    } finally {
      log.mockRestore();
      await closeServer(oauth);
    }
  });

  test("a 12000-character selected entry keeps its key but logs a bounded marker", async () => {
    const h = await startHarness({ origin: HTTPS_ORIGIN, accounts: [] });
    open.push(h);
    const value = "x".repeat(12_000);
    const lines: string[] = [];
    const log = spyOn(console, "log").mockImplementation((line: unknown) => lines.push(String(line)));
    try {
      const ctx = { deps: h.deps, headers: { "x-forwarded-for": value }, remoteAddress: "127.0.0.1", url: new URL("/auth/code", h.origin) } as unknown as StudioContext;
      expect(clientOf(ctx)).toBe(value);
      for (let send = 0; send < 10; send++) {
        expect((await requestCode(h, `visitor${send}@example.com`, value)).status).toBe(202);
      }
      expect((await requestCode(h, "visitor10@example.com", value)).status).toBe(429);
      expect((await requestCode(h, "visitor11@example.com", "y".repeat(12_000))).status).toBe(202);
      expect(lines).toHaveLength(13);
      for (const line of lines) {
        expect(Buffer.byteLength(line, "utf8")).toBeLessThan(512);
        expect(JSON.parse(line)).toEqual(expect.objectContaining({ tail: ["invalid"], client: "invalid" }));
        expect(line).not.toContain(value);
      }
    } finally {
      log.mockRestore();
    }
  });

  test("T7: secret-shaped forwarded and witness values never enter the address log", async () => {
    const h = await startHarness({ origin: HTTPS_ORIGIN, accounts: [], trustedProxies: ANCHOR });
    open.push(h);
    const secret = "private@example.com session-secret code-secret";
    const lines: string[] = [];
    const log = spyOn(console, "log").mockImplementation((line: unknown) => lines.push(String(line)));
    try {
      expect((await send(h, "invalid", `${secret}, ${CLIENT}, ${LB}, ${HOPS[0]}`)).status).toBe(400);
      expect((await send(h, "invalid", `203.0.113.7, ${secret}`, "cookie=session-secret")).status).toBe(400);
      expect(lines).toHaveLength(2);
      expect(JSON.parse(lines[0]!)).toEqual(expect.objectContaining({
        tail: ["invalid", CLIENT, LB, HOPS[0]],
        fahClientIp: null,
        client: CLIENT,
        anchored: true,
      }));
      expect(JSON.parse(lines[1]!)).toEqual(expect.objectContaining({
        tail: ["203.0.113.7", "invalid"],
        fahClientIp: "invalid",
        client: "unanchored",
        anchored: false,
      }));
      for (const line of lines) {
        for (const value of ["private@example.com", "session-secret", "code-secret", "cookie="]) expect(line).not.toContain(value);
      }
    } finally {
      log.mockRestore();
    }
  });

  test("socket and direct fallback keys are logged without copying non-address values", async () => {
    const h = await startHarness({ origin: HTTPS_ORIGIN, accounts: [] });
    open.push(h);
    const lines: string[] = [];
    const log = spyOn(console, "log").mockImplementation((line: unknown) => lines.push(String(line)));
    try {
      const base = { deps: h.deps, url: new URL("/auth/code", h.origin) };
      expect(clientOf({ ...base, headers: {}, remoteAddress: undefined } as unknown as StudioContext)).toBe("direct");
      expect(clientOf({ ...base, headers: {}, remoteAddress: "socket-secret" } as unknown as StudioContext)).toBe("socket-secret");
      expect(clientOf({ ...base, headers: { "x-forwarded-for": "direct" }, remoteAddress: undefined } as unknown as StudioContext)).toBe("direct");
      expect(lines).toHaveLength(3);
      expect(JSON.parse(lines[0]!)).toEqual(expect.objectContaining({ socket: null, client: "direct", anchored: null }));
      expect(JSON.parse(lines[1]!)).toEqual(expect.objectContaining({ socket: "invalid", client: "invalid", anchored: null }));
      expect(JSON.parse(lines[2]!)).toEqual(expect.objectContaining({ socket: null, client: "invalid", tail: ["invalid"], anchored: null }));
      expect(lines.join("\n")).not.toContain("socket-secret");
    } finally {
      log.mockRestore();
    }
  });
});
