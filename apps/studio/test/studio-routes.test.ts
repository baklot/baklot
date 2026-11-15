import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { createStudioServer } from "../server/app.ts";
import type { StudioContext } from "../server/http.ts";
import { clientOf } from "../server/routes/auth.ts";
import { oauthRoutes } from "../server/routes/oauth.ts";
import {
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

function create(h: SignInHarness, session: Session, title: string, createToken: string): Promise<LoopbackResponse> {
  return call(h, { method: "POST", path: "/api/studio/productions", session, csrf: true, json: { title, createToken } });
}

function home(h: SignInHarness, session: Session): Promise<LoopbackResponse> {
  return call(h, { method: "GET", path: "/api/studio/home", session });
}

describe("the studio routes need a session", () => {
  test("home, new, pages and create answer 401 without a session, and an unsigned create writes nothing", async () => {
    const h = await harness();
    const before = h.store.transactions();

    for (const path of ["/api/studio/home", "/api/studio/new", "/api/studio/productions/studio-unknown/pages"]) {
      const res = await call(h, { method: "GET", path });
      expect(res.status).toBe(401);
      expect(jsonOf(res)).toEqual({ error: "unauthenticated" });
    }

    const unsigned = await call(h, {
      method: "POST",
      path: "/api/studio/productions",
      headers: { "x-csrf-token": "0".repeat(64) },
      json: { title: TITLE, createToken: "unsigned" },
    });
    expect(unsigned.status).toBe(401);
    expect(jsonOf(unsigned)).toEqual({ error: "unauthenticated" });
    expect(h.store.transactions()).toBe(before);
  });
});

describe("a production is created from the starter and read back", () => {
  test("a create writes the starter; home lists it and pages reads it back", async () => {
    const h = await harness();
    const owner = await signIn(h, LISTED);

    const created = await create(h, owner, TITLE, "summer-1");
    expect(created.status).toBe(200);
    const productionId = textOf(created, "productionId");
    expect(productionId).toMatch(/^studio-[a-z2-7]{26}$/);

    expect(jsonOf(await home(h, owner))).toEqual({ items: [expect.objectContaining({ productionId })] });

    const pages = await call(h, { method: "GET", path: `/api/studio/productions/${productionId}/pages`, session: owner });
    expect(pages.status).toBe(200);
    expect(jsonOf(pages)).toMatchObject({ productionId, title: TITLE });

    const starter = await call(h, { method: "GET", path: "/api/studio/new", session: owner });
    expect(starter.status).toBe(200);
  });

  test("a replayed create with the same token names the same production and lists it once", async () => {
    const h = await harness();
    const owner = await signIn(h, LISTED);
    const first = textOf(await create(h, owner, TITLE, "replay-1"), "productionId");
    const second = textOf(await create(h, owner, TITLE, "replay-1"), "productionId");
    expect(second).toBe(first);
    expect(jsonOf(await home(h, owner))).toEqual({ items: [expect.objectContaining({ productionId: first })] });
  });

  test("a production id outside the id shape answers 404 before any read", async () => {
    const h = await harness();
    const owner = await signIn(h, LISTED);
    const res = await call(h, { method: "GET", path: "/api/studio/productions/a%2Fb/pages", session: owner });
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

    const miss = await call(h, { method: "GET", path: `/api/studio/productions/${productionId}/pages`, session: stranger });
    expect(miss.status).toBe(404);
    expect(jsonOf(miss)).toEqual({ error: "not_found" });

    // Negative control: the account in the request must not open the owner's production (L69, the account is the session's).
    const named = await call(h, {
      method: "GET",
      path: `/api/studio/productions/${productionId}/pages?accountId=${encodeURIComponent(owner.accountId)}`,
      session: stranger,
    });
    expect(named.status).toBe(404);

    expect(jsonOf(await home(h, stranger))).toEqual({ items: [] });
    const own = await call(h, { method: "GET", path: `/api/studio/productions/${productionId}/pages`, session: owner });
    expect(own.status).toBe(200);
  });
});

describe("state-changing requests are checked before anything is written", () => {
  test("a create without the CSRF token, with a wrong one, or from a foreign Origin is refused 403 and writes nothing", async () => {
    const h = await harness();
    const owner = await signIn(h, LISTED);
    const transactions = h.store.transactions();
    const writes = h.store.writes().length;

    const withoutToken = await call(h, { method: "POST", path: "/api/studio/productions", session: owner, json: { title: TITLE, createToken: "no-csrf" } });
    expect(withoutToken.status).toBe(403);
    expect(jsonOf(withoutToken)).toEqual({ error: "csrf_refused" });

    const wrongToken = await call(h, {
      method: "POST",
      path: "/api/studio/productions",
      session: owner,
      headers: { "x-csrf-token": "0".repeat(64) },
      json: { title: TITLE, createToken: "wrong-csrf" },
    });
    expect(wrongToken.status).toBe(403);
    expect(jsonOf(wrongToken)).toEqual({ error: "csrf_refused" });

    const foreign = await call(h, {
      method: "POST",
      path: "/api/studio/productions",
      session: owner,
      headers: { origin: "https://evil.example", "x-csrf-token": owner.csrf },
      json: { title: TITLE, createToken: "foreign-origin" },
    });
    expect(foreign.status).toBe(403);
    expect(jsonOf(foreign)).toEqual({ error: "origin_refused" });

    expect(h.store.transactions()).toBe(transactions);
    expect(h.store.writes()).toHaveLength(writes);
    expect(jsonOf(await home(h, owner))).toEqual({ items: [] });
  });

  test("a create whose body is not an object of two strings, or whose title is blank, is refused before any write", async () => {
    const h = await harness();
    const owner = await signIn(h, LISTED);
    const transactions = h.store.transactions();

    const bodies: Array<{ readonly json: unknown; readonly status: number; readonly error: string }> = [
      { json: [], status: 400, error: "invalid_body" },
      { json: { title: 5, createToken: "number-title" }, status: 400, error: "invalid_body" },
      { json: { title: TITLE }, status: 400, error: "invalid_body" },
      { json: { title: "   ", createToken: "blank-title" }, status: 400, error: "invalid_input" },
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

describe("trusted proxy client addresses", () => {
  const ranges = ["35.191.0.0/16", "34.36.0.10/32"];

  test("trusted proxy hops preserve each client's sign-in limit despite forged earlier entries", async () => {
    const h = await startHarness({ origin: HTTPS_ORIGIN, accounts: [], trustedProxies: ranges });
    open.push(h);
    for (let send = 0; send < 10; send++) {
      expect((await requestCode(h, `visitor${send}@example.com`, `forged-${send}, 198.51.100.9, 35.191.4.4, 34.36.0.10`)).status).toBe(202);
    }
    expect((await requestCode(h, "visitor10@example.com", "forged-10, 198.51.100.9, 35.191.4.4, 34.36.0.10")).status).toBe(429);
    expect((await requestCode(h, "visitor11@example.com", "198.51.100.10, 35.191.4.4, 34.36.0.10")).status).toBe(202);
  });

  test("without trusted ranges clients behind the same last hop share a sign-in limit", async () => {
    const h = await startHarness({ origin: HTTPS_ORIGIN, accounts: [] });
    open.push(h);
    for (let send = 0; send < 10; send++) {
      expect((await requestCode(h, `visitor${send}@example.com`, `forged-${send}, 198.51.100.9, 35.191.4.4, 34.36.0.10`)).status).toBe(202);
    }
    expect((await requestCode(h, "visitor10@example.com", "forged-10, 198.51.100.9, 35.191.4.4, 34.36.0.10")).status).toBe(429);
    expect((await requestCode(h, "visitor11@example.com", "198.51.100.10, 35.191.4.4, 34.36.0.10")).status).toBe(429);
  });

  test("an entirely trusted chain still uses its leftmost address as the client", async () => {
    const h = await startHarness({ origin: HTTPS_ORIGIN, accounts: [], trustedProxies: ranges });
    open.push(h);
    for (let send = 0; send < 10; send++) {
      expect((await requestCode(h, `visitor${send}@example.com`, "35.191.4.1, 35.191.4.2")).status).toBe(202);
    }
    expect((await requestCode(h, "visitor10@example.com", "35.191.4.1, 35.191.4.2")).status).toBe(429);
    expect((await requestCode(h, "visitor11@example.com", "35.191.4.3, 35.191.4.2")).status).toBe(202);
  });

  test("an empty final entry falls back to the socket with and without trusted proxies", async () => {
    const lines: string[] = [];
    const log = spyOn(console, "log").mockImplementation((line: unknown) => lines.push(String(line)));
    try {
      for (const trustedProxies of [[], ranges]) {
        const h = await startHarness({ origin: HTTPS_ORIGIN, accounts: [], trustedProxies });
        open.push(h);
        expect((await requestCode(h, "invalid", "198.51.100.9, ")).status).toBe(400);
      }
      expect(lines).toHaveLength(2);
      for (const line of lines) {
        expect(JSON.parse(line)).toEqual({
          severity: "INFO",
          event: "client_address",
          route: "/auth/code",
          forwarded: 2,
          tail: ["198.51.100.9", "invalid"],
          fahClientIp: null,
          socket: "127.0.0.1",
          client: "127.0.0.1",
          skipped: 0,
        });
      }
    } finally {
      log.mockRestore();
    }
  });

  test("the walk stops at empty and untrusted hops and handles IPv6 and mapped IPv4 proxies", async () => {
    const h = await startHarness({ origin: HTTPS_ORIGIN, accounts: [], trustedProxies: [...ranges, "2001:db8::/32"] });
    open.push(h);
    const cases = [
      { chain: "198.51.100.9, , 35.191.4.4", client: "127.0.0.1", skipped: 1 },
      { chain: "forged, 198.51.100.9, 203.0.113.17, 35.191.4.4", client: "203.0.113.17", skipped: 1 },
      { chain: "forged, not-an-ip, 35.191.4.4", client: "invalid", skipped: 1 },
      { chain: "198.51.100.13, 2001:db8::9", client: "198.51.100.13", skipped: 1 },
      { chain: "198.51.100.14, ::ffff:35.191.4.4", client: "198.51.100.14", skipped: 1 },
    ];
    const lines: string[] = [];
    const log = spyOn(console, "log").mockImplementation((line: unknown) => lines.push(String(line)));
    try {
      for (const entry of cases) expect((await requestCode(h, "invalid", entry.chain)).status).toBe(400);
      expect((await h.request({ method: "POST", path: "/auth/code", headers: { origin: h.origin }, json: { email: "invalid" } })).status).toBe(400);
      expect(lines).toHaveLength(cases.length + 1);
      for (let index = 0; index < cases.length; index++) {
        expect(JSON.parse(lines[index]!)).toEqual(expect.objectContaining({ client: cases[index]!.client, skipped: cases[index]!.skipped }));
      }
      expect(JSON.parse(lines.at(-1)!)).toEqual({
        severity: "INFO",
        event: "client_address",
        route: "/auth/code",
        forwarded: 0,
        tail: [],
        fahClientIp: null,
        socket: "127.0.0.1",
        client: "127.0.0.1",
        skipped: 0,
      });
    } finally {
      log.mockRestore();
    }
  });

  test("each counted https request logs only the bounded client address fields, while http logs none", async () => {
    const https = await startHarness({ origin: HTTPS_ORIGIN, accounts: [], trustedProxies: ranges });
    const http = await startHarness({ accounts: [] });
    open.push(https, http);
    const oauth = createStudioServer(https.deps, [oauthRoutes]);
    const port = await listenLoopback(oauth);
    const lines: string[] = [];
    const log = spyOn(console, "log").mockImplementation((line: unknown) => lines.push(String(line)));
    try {
      const ipv6Entry = "2001:db8::123";
      const fahAddress = "203.0.113.55";
      const forwarded = `ignored, ${ipv6Entry}, 198.51.100.9, 35.191.4.4, 34.36.0.10`;
      const headers = { origin: https.origin, "x-forwarded-for": forwarded, "x-fah-client-ip": fahAddress, cookie: "session-secret" };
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
      for (const [index, route] of ["/auth/code", "/auth/verify", "/oauth/register"].entries()) {
        expect(JSON.parse(lines[index]!)).toEqual({
          severity: "INFO",
          event: "client_address",
          route,
          forwarded: 5,
          tail: [ipv6Entry, "198.51.100.9", "35.191.4.4", "34.36.0.10"],
          fahClientIp: fahAddress,
          socket: "127.0.0.1",
          client: "198.51.100.9",
          skipped: 2,
        });
        for (const secret of ["private@example.com", "code-secret", "session-secret", "oauth-private-payload", "query-secret"]) {
          expect(lines[index]).not.toContain(secret);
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

  test("secret-shaped forwarded and App Hosting header values never enter the address log", async () => {
    const h = await startHarness({ origin: HTTPS_ORIGIN, accounts: [], trustedProxies: ranges });
    open.push(h);
    const secret = "private@example.com session-secret code-secret";
    const lines: string[] = [];
    const log = spyOn(console, "log").mockImplementation((line: unknown) => lines.push(String(line)));
    try {
      const headers = {
        origin: h.origin,
        "x-forwarded-for": `${secret}, 198.51.100.9, 35.191.4.4, 34.36.0.10`,
        "x-fah-client-ip": "cookie=session-secret",
      };
      expect((await h.request({ method: "POST", path: "/auth/code", headers, json: { email: "invalid" } })).status).toBe(400);
      expect((await h.request({
        method: "POST",
        path: "/auth/code",
        headers: { ...headers, "x-forwarded-for": `203.0.113.7, ${secret}` },
        json: { email: "invalid" },
      })).status).toBe(400);
      expect(lines).toHaveLength(2);
      expect(JSON.parse(lines[0]!)).toEqual(expect.objectContaining({
        tail: ["invalid", "198.51.100.9", "35.191.4.4", "34.36.0.10"],
        fahClientIp: "invalid",
        client: "198.51.100.9",
        skipped: 2,
      }));
      expect(JSON.parse(lines[1]!)).toEqual(expect.objectContaining({
        tail: ["203.0.113.7", "invalid"],
        fahClientIp: "invalid",
        client: "invalid",
        skipped: 0,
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
      expect(JSON.parse(lines[0]!)).toEqual(expect.objectContaining({ socket: null, client: "direct" }));
      expect(JSON.parse(lines[1]!)).toEqual(expect.objectContaining({ socket: "invalid", client: "invalid" }));
      expect(JSON.parse(lines[2]!)).toEqual(expect.objectContaining({ socket: null, client: "invalid", tail: ["invalid"] }));
      expect(lines.join("\n")).not.toContain("socket-secret");
    } finally {
      log.mockRestore();
    }
  });
});
