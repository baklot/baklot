import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { createServer, request, type IncomingHttpHeaders, type Server } from "node:http";
import { MemoryStateDatabase } from "../../../packages/pipeline/src/hosted/memory-state.ts";
import { hostedProductionPath, type Production } from "../../../packages/pipeline/src/hosted/production-state.ts";
import { bumpStudioLive } from "../../../packages/pipeline/src/hosted/studio/live-feed.ts";
import { writeImportedProduction, type ImportedProductionInput, type ImportedRecordInput } from "../../../packages/pipeline/src/hosted/studio/imported.ts";
import { seedStarterFixture } from "../../../packages/pipeline/test/studio/fixtures/starter-production.ts";
import { createStudioRequestListener, studioRuntimeOf } from "../server/app.ts";
import { readStudioConfig } from "../server/config.ts";
import { createVendorFetchGuard } from "../server/deps.ts";
import { createCapturedResend } from "../server/mail.ts";
import { csrfTokenFor, sessionCookieName } from "../server/session.ts";
import { MAIL_FROM, MAIL_KEY, sessionSetCookie, tokenOf } from "./sign-in-harness.ts";
import { closeServer, listenLoopback, loopbackRequest, testDeps } from "./support.ts";

const origin = "http://localhost:4317";
/** One turn of the event loop. A test waits for what it is told, and where nothing tells it, for the next turn. */
const turn = (): Promise<void> => {
  const { promise, resolve } = Promise.withResolvers<void>();
  setImmediate(resolve);
  return promise;
};

interface Frame {
  readonly event: string;
  readonly id: string | null;
  readonly data: Record<string, unknown>;
}

interface Session {
  readonly cookie: string;
  readonly csrf: string;
  readonly accountId: string;
}

interface Stream {
  readonly status: number;
  readonly headers: IncomingHttpHeaders;
  readonly frames: Frame[];
  close(): void;
  waitFor(match: (frame: Frame) => boolean, timeoutMs?: number): Promise<Frame>;
}

function frameOf(block: string): Frame | null {
  let event = "";
  let id: string | null = null;
  const data: string[] = [];
  for (const line of block.split("\n")) {
    if (line.startsWith("event: ")) event = line.slice(7);
    else if (line.startsWith("id: ")) id = line.slice(4);
    else if (line.startsWith("data: ")) data.push(line.slice(6));
  }
  return event === "" ? null : { event, id, data: JSON.parse(data.join("\n")) as Record<string, unknown> };
}

/** A server-sent stream read as the browser reads it. The deterministic suite replaces fetch, so this speaks node:http. */
async function openEvents(port: number, path: string, session: Session, extra: Record<string, string> = {}): Promise<Stream> {
  const frames: Frame[] = [];
  const { promise, resolve } = Promise.withResolvers<{ status: number; headers: IncomingHttpHeaders }>();
  let buffer = "";
  const waiters = new Set<() => void>();
  const req = request({ host: "127.0.0.1", port, path, method: "GET", agent: false, headers: { cookie: session.cookie, accept: "text/event-stream", ...extra } }, (res) => {
    resolve({ status: res.statusCode ?? 0, headers: res.headers });
    res.setEncoding("utf8");
    res.on("data", (chunk: string) => {
      buffer += chunk;
      for (let at = buffer.indexOf("\n\n"); at >= 0; at = buffer.indexOf("\n\n")) {
        const frame = frameOf(buffer.slice(0, at));
        buffer = buffer.slice(at + 2);
        if (frame !== null) frames.push(frame);
        for (const wake of [...waiters]) wake();
      }
    });
    res.on("error", () => undefined);
  });
  req.on("error", () => undefined);
  req.end();
  const { status, headers } = await promise;
  return {
    status, headers, frames, close: () => req.destroy(),
    async waitFor(match, timeoutMs = 10_000) {
      // The hub reads the feed on a real interval, so a frame arrives on the platform clock: the wait is for the frame, and the timer is only its deadline.
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const found = frames.find(match);
        if (found !== undefined) return found;
        if (Date.now() >= deadline) throw new Error(`no such frame in ${JSON.stringify(frames)}`);
        const { promise, resolve } = Promise.withResolvers<void>();
        waiters.add(resolve);
        const timer = setTimeout(resolve, Math.max(1, deadline - Date.now()));
        await promise;
        clearTimeout(timer);
        waiters.delete(resolve);
      }
    },
  };
}

const db = new MemoryStateDatabase();
const config = readStudioConfig({ STUDIO_PUBLIC_ORIGIN: origin, STUDIO_ACCOUNTS: "owner@example.com,other-owner@example.com" });
const mail = createCapturedResend();
const deps = testDeps({ db, config, vendorFetch: createVendorFetchGuard([{ host: "api.resend.com", fetch: mail.mount.fetch }]).fetch, mail: { from: MAIL_FROM, apiKey: MAIL_KEY } });
let server: Server;
let port = 0;
let owner: Session, approver: Session, screener: Session, stranger: Session;
let productionId = "";
let approverInvitation = "";
const streams: Stream[] = [];

async function call(method: "GET" | "POST", path: string, session?: Session, value?: unknown, headers: Record<string, string> = {}) {
  const body = value === undefined ? undefined : Buffer.from(JSON.stringify(value));
  return loopbackRequest(port, {
    method, path, body, headers: {
      ...(method === "POST" ? { origin } : {}),
      ...(session === undefined ? {} : { cookie: session.cookie, "x-csrf-token": session.csrf }),
      ...(body === undefined ? {} : { "content-type": "application/json", "content-length": String(body.length) }),
      ...headers,
    },
  });
}
const json = (response: { body: string }): Record<string, unknown> => JSON.parse(response.body) as Record<string, unknown>;

async function login(email: string): Promise<Session> {
  expect((await call("POST", "/auth/code", undefined, { email })).status).toBe(202);
  let code: string | undefined;
  for (let attempt = 0; attempt < 200 && code === undefined; attempt++) {
    code = mail.messages().filter((item) => item.to === email && item.subject === "Your Baklot Studio sign-in code").at(-1)?.text.match(/\b\d{8}\b/)?.[0];
    if (code === undefined) await turn();
  }
  if (code === undefined) throw new Error("sign-in code missing");
  const response = await call("POST", "/auth/verify", undefined, { email, code });
  expect(response.status).toBe(200);
  const cookie = sessionSetCookie(response);
  if (cookie === undefined) throw new Error("session cookie missing");
  const token = tokenOf(cookie);
  return { cookie: `${sessionCookieName(config)}=${token}`, csrf: csrfTokenFor(token), accountId: json(response)["accountId"] as string };
}

const events = (id = productionId): string => `/api/studio/productions/${id}/events`;
const changes = (after: number | string, id = productionId): string => `/api/studio/productions/${id}/changes?after=${after}`;
const presence = (id = productionId): string => `/api/studio/productions/${id}/presence`;
const openRaw = async (path: string, session: Session, extra: Record<string, string> = {}): Promise<Stream> => {
  const stream = await openEvents(port, path, session, extra);
  streams.push(stream);
  return stream;
};
/** Opens a stream once the server has given back the places of the streams a test closed: that takes the server a few turns. */
const open = async (path: string, session: Session, extra: Record<string, string> = {}): Promise<Stream> => {
  for (let attempt = 0; attempt < 500; attempt++) {
    const stream = await openRaw(path, session, extra);
    if (stream.status !== 503) return stream;
    stream.close();
    await turn();
  }
  throw new Error("the server never gave back a stream");
};

beforeAll(async () => {
  const listener = createStudioRequestListener(deps);
  server = createServer(listener);
  port = await listenLoopback(server);
  owner = await login("owner@example.com");
  stranger = await login("other-owner@example.com");
  // The member checks read the starter episode's stages, so the production is the starter, seeded into the same store.
  productionId = await seedStarterFixture(studioRuntimeOf(testDeps({ db })), owner.accountId, "Live feed", "live-feed-test");
  const invitations = `/api/studio/productions/${productionId}/invitations`;
  const invited = await call("POST", invitations, owner, { email: "approver@example.com", role: "approver" });
  expect(invited.status).toBe(200);
  approverInvitation = json(invited)["invitationId"] as string;
  expect((await call("POST", invitations, owner, { email: "screener@example.com", role: "screener" })).status).toBe(200);
  approver = await login("approver@example.com");
  screener = await login("screener@example.com");
});

afterAll(async () => {
  for (const stream of streams) stream.close();
  await closeServer(server);
});

afterEach(() => {
  for (const stream of streams.splice(0)) stream.close();
});

const ownerAddress = () => ({ accountId: owner.accountId, productionId });
const readsOf = (frames: readonly Frame[], stage: string): Frame[] => frames.filter((frame) => frame.event === "change" && JSON.stringify(frame.data["stages"]) === JSON.stringify([stage]));

describe("the live routes refuse before they tell anything", () => {
  test("no session, a bearer, a stranger, a bad cursor and a bad id", async () => {
    for (const path of [events(), changes(0)]) {
      const response = await call("GET", path);
      expect([response.status, json(response)]).toEqual([401, { error: "unauthenticated" }]);
      const bearer = await call("GET", path, undefined, undefined, { authorization: "Bearer not-a-grant" });
      expect([bearer.status, json(bearer)]).toEqual([401, { error: "bearer_refused" }]);
      const other = await call("GET", path, stranger);
      expect([other.status, json(other)]).toEqual([404, { error: "not_found" }]);
    }
    expect((await call("POST", presence())).status).toBe(401);
    const strangerPresence = await call("POST", presence(), stranger, { stageId: null });
    expect([strangerPresence.status, json(strangerPresence)]).toEqual([404, { error: "not_found" }]);
    for (const path of [events(productionId) + "?after=-1", events() + "?after=abc", events() + "?after=1.5", changes("01"), changes("")]) {
      const response = await call("GET", path, owner);
      expect([path, response.status, json(response)]).toEqual([path, 400, { error: "invalid_cursor" }]);
    }
    expect((await call("GET", events(), owner, undefined, { "last-event-id": "x" })).status).toBe(400);
    expect((await call("GET", events("not.an.id"), owner)).status).toBe(404);
  });
});

describe("what a person is told is what they may see", () => {
  test("the owner and a permitted member receive the change as it is written, and the poll returns the same entry", async () => {
    const ownerStream = await open(events(), owner);
    const memberStream = await open(events(), approver);
    for (const stream of [ownerStream, memberStream]) {
      expect(stream.status).toBe(200);
      expect(stream.headers["content-type"]).toBe("text/event-stream; charset=utf-8");
      expect(stream.headers["cache-control"]).toBe("no-store");
      expect(stream.headers["x-accel-buffering"]).toBe("no");
    }
    const ready = await memberStream.waitFor((frame) => frame.event === "ready");
    const start = ready.data["seq"] as number;
    expect((await ownerStream.waitFor((frame) => frame.event === "ready")).data["seq"]).toBe(start);

    const invited = await call("POST", `/api/studio/productions/${productionId}/invitations`, owner, { email: "late@example.com", role: "delegate" });
    expect(invited.status).toBe(200);
    const team = (frame: Frame) => frame.event === "change" && (frame.data["kinds"] as string[]).includes("team");
    const toMember = await memberStream.waitFor(team);
    const toOwner = await ownerStream.waitFor(team);
    expect(toMember.data).toEqual(toOwner.data);
    expect(toMember.data["stages"]).toBe("all");
    expect(toMember.id).toBe(String(toMember.data["seq"]));
    expect(toMember.data["seq"] as number).toBeGreaterThan(start);

    const polled = json(await call("GET", changes(start), approver));
    expect(polled["reset"]).toBe(false);
    expect(polled["events"] as unknown[]).toContainEqual(toMember.data);
    expect(polled["seq"] as number).toBeGreaterThanOrEqual(toMember.data["seq"] as number);
  });

  test("a stage the member cannot see is never named to them, in a change or in a poll, and the owner is told of it", async () => {
    const memberStream = await open(events(), approver);
    const ownerStream = await open(events(), owner);
    const ready = await memberStream.waitFor((frame) => frame.event === "ready");
    const start = ready.data["seq"] as number;
    await bumpStudioLive(db, ownerAddress(), { stages: ["brief"], kinds: ["note"] }, { clock: () => Date.now() });
    await bumpStudioLive(db, ownerAddress(), { stages: ["storyboard", "brief"], kinds: ["artifact"] }, { clock: () => Date.now() });
    const cut = await memberStream.waitFor((frame) => frame.event === "change" && (frame.data["kinds"] as string[]).includes("artifact"));
    expect(cut.data["stages"]).toEqual(["storyboard"]);
    await ownerStream.waitFor((frame) => frame.event === "change" && JSON.stringify(frame.data["stages"]) === JSON.stringify(["brief", "storyboard"]));
    expect(readsOf(ownerStream.frames, "brief").length).toBe(1);
    expect(readsOf(memberStream.frames, "brief")).toEqual([]);
    expect(JSON.stringify(memberStream.frames)).not.toContain("brief");
    const asMember = json(await call("GET", changes(start), approver))["events"] as { stages: unknown }[];
    const asOwner = json(await call("GET", changes(start), owner))["events"] as { stages: unknown }[];
    expect(JSON.stringify(asMember)).not.toContain("brief");
    expect(asOwner.map((entry) => JSON.stringify(entry.stages))).toContain(JSON.stringify(["brief"]));
    expect(asMember.map((entry) => JSON.stringify(entry.stages))).toContain(JSON.stringify(["storyboard"]));
  });

  test("a cursor the ring no longer holds gets a reset on the stream and on the poll", async () => {
    const stream = await open(events() + "?after=999999", owner);
    const ready = await stream.waitFor((frame) => frame.event === "ready");
    const reset = await stream.waitFor((frame) => frame.event === "reset");
    expect(reset.data["seq"]).toBe(ready.data["seq"]);
    const polled = json(await call("GET", changes(999999), owner));
    expect([polled["reset"], polled["events"]]).toEqual([true, []]);
  });
});

describe("who is on which stage", () => {
  test("the owner sees each person by email, a member sees the owner by email and everyone else as another reviewer, and nobody sees themselves", async () => {
    const ownerStream = await open(events(), owner);
    const approverStream = await open(events(), approver);
    await ownerStream.waitFor((frame) => frame.event === "ready");
    await approverStream.waitFor((frame) => frame.event === "ready");
    for (const body of [{ stageId: "brief" }, { stageId: "not-a-stage" }, { stageId: "storyboard", extra: 1 }, {}, { stageId: 3 }]) {
      const refused = await call("POST", presence(), approver, body);
      expect([JSON.stringify(body), refused.status, json(refused)]).toEqual([JSON.stringify(body), 400, { error: "invalid_body" }]);
    }
    expect((await call("POST", presence(), approver, { stageId: "storyboard" })).status).toBe(200);
    const seen = await ownerStream.waitFor((frame) => frame.event === "presence");
    expect(seen.data).toEqual({ viewers: [{ name: "approver@example.com", stageId: "storyboard" }] });

    expect((await call("POST", presence(), owner, { stageId: "storyboard" })).status).toBe(200);
    expect((await call("POST", presence(), screener, { stageId: null })).status).toBe(200);
    const shown = await approverStream.waitFor((frame) => frame.event === "presence" && (frame.data["viewers"] as unknown[]).length === 2);
    expect(shown.data).toEqual({ viewers: [{ name: "owner@example.com", stageId: "storyboard" }, { name: "Another reviewer", stageId: null }] });
    const all = await ownerStream.waitFor((frame) => frame.event === "presence" && (frame.data["viewers"] as unknown[]).length === 2);
    expect((all.data["viewers"] as { name: string }[]).map((viewer) => viewer.name).sort()).toEqual(["approver@example.com", "screener@example.com"]);

    const asApprover = json(await call("GET", changes(0), approver))["presence"] as { name: string }[];
    expect(asApprover.map((viewer) => viewer.name).sort()).toEqual(["Another reviewer", "owner@example.com"]);
    const asOwner = json(await call("GET", changes(0), owner))["presence"] as { name: string }[];
    expect(asOwner.map((viewer) => viewer.name).sort()).toEqual(["approver@example.com", "screener@example.com"]);
    // A member on a stage the other member cannot see is on the production, and no stage is named.
    const asScreener = json(await call("GET", changes(0), screener))["presence"] as { name: string; stageId: string | null }[];
    expect(asScreener.find((viewer) => viewer.name === "owner@example.com")?.stageId).toBeNull();
    expect(asScreener.find((viewer) => viewer.name === "Another reviewer")?.stageId).toBeNull();
  });
});

describe("streams are bounded and end when access does", () => {
  test("a person has at most eight streams, and a ninth is refused before anything is written", async () => {
    const eight: Stream[] = [];
    for (let index = 0; index < 8; index++) eight.push(await openRaw(events(), screener));
    for (const stream of eight) expect(stream.status).toBe(200);
    const ninth = await call("GET", events(), screener);
    expect([ninth.status, json(ninth)]).toEqual([503, { error: "stream_busy" }]);
    // A closed stream gives its place back.
    eight[0]!.close();
    expect((await open(events(), screener)).status).toBe(200);
  });

  test("a withdrawn member's stream ends with access, and the next read is refused", async () => {
    const stream = await open(events(), approver);
    await stream.waitFor((frame) => frame.event === "ready");
    const withdrawn = await call("POST", `/api/studio/productions/${productionId}/invitations/${approverInvitation}/withdraw`, owner, {});
    expect(withdrawn.status).toBe(200);
    const end = await stream.waitFor((frame) => frame.event === "end", 15_000);
    expect(end.data).toEqual({ reason: "access" });
    const refused = await call("GET", changes(0), approver);
    expect([refused.status, json(refused)]).toEqual([404, { error: "not_found" }]);
  });
});

describe("an imported production is the owner's to read alone (08 row 9)", () => {
  test("a member of it is refused every live route, its owner may read the feed, and no change reaches it", async () => {
    expect((await call("GET", changes(0), screener)).status).toBe(200);
    await db.transaction(async (tx) => {
      const path = hostedProductionPath(owner.accountId, productionId);
      const stored = await tx.get<Production>(path);
      if (stored === null) throw new Error("the production is missing");
      // Only the kind changes: the policy version, the invitations and the grant stay, so what refuses the member is the kind.
      tx.set(path, { ...stored, state: { ...(stored.state as Record<string, unknown>), hostedAdmission: "imported-v1", stateFormat: "imported-state-v1" } });
    });
    for (const path of [events(), changes(0), `/api/studio/productions/${productionId}`]) {
      const refused = await call("GET", path, screener);
      expect([path, refused.status, json(refused)]).toEqual([path, 404, { error: "not_found" }]);
    }
    const refusedPresence = await call("POST", presence(), screener, { stageId: null });
    expect([refusedPresence.status, json(refusedPresence)]).toEqual([404, { error: "not_found" }]);
    expect((await call("GET", changes(0), owner)).status).toBe(200);
    const stream = await open(events(), owner);
    expect(stream.status).toBe(200);
    await stream.waitFor((frame) => frame.event === "ready");
    const change = await call("POST", `/api/studio/productions/${productionId}/changes`, owner, {});
    expect([change.status, json(change)]).toEqual([409, { error: "read_only" }]);
  });
});

describe("the text of an imported record", () => {
  const sha = (character: string): string => character.repeat(64);
  const record = (name: string, stageId: "brief" | "pages", held: boolean): ImportedRecordInput => ({
    name, sha256: sha(held ? "a" : "b"), views: [{ stageId, blocks: [] }], kind: "document", source: `manifests/${name}.json`, recordedAt: "2026-10-02T09:00:00.000Z",
    mediaType: "application/json", bytes: null, size: 20, content: held ? { text: `${name} as it was kept.` } : null, durationSeconds: null,
    summary: `${name} kept from the repository.`, acceptance: null, checks: [], costMicros: null,
  });
  const state: ImportedProductionInput["state"] = {
    hostedAdmission: "imported-v1", stateFormat: "imported-state-v1",
    import: {
      source: { kind: "repository", path: "docs/plans/live-routes", revision: "a".repeat(40) }, sourceDigest: `sha256:${sha("e")}`,
      importedAt: "2026-11-14T10:00:00.000Z", importedBy: { kind: "system", component: "import" }, importId: "imp-live-1", costMicros: null, costs: [],
    },
    form: "film", story: "scripted fiction", medium: "picture", recordedAs: "A pilot",
  };

  interface ListedRecord { readonly name: string; readonly held: boolean; readonly textUrl: string | null }
  interface StageBody { readonly imported?: boolean; readonly made: { readonly blocks: readonly { readonly type: string; readonly records?: readonly ListedRecord[] }[] } }
  /** The shape imported.ts sends for a stage view, read once here from the server's own answer. */
  const stageBody = (response: { readonly body: string }): StageBody => JSON.parse(response.body) as StageBody;
  const recordsOf = (body: StageBody): readonly ListedRecord[] => body.made.blocks.find((block) => block.type === "records")?.records ?? [];

  test("is read by its owner from the stage that lists it, and the page's frame and stage say it is an import", async () => {
    const written = await writeImportedProduction(db, { owner: { kind: "person", accountId: owner.accountId }, title: "Night Desk", state, records: [record("Brief", "brief", true), record("Script", "pages", false)], media: null }, { clock: () => Date.now(), dryRun: false });
    const id = written.productionId;
    const frame = json(await call("GET", `/api/studio/productions/${id}`, owner));
    expect(frame["imported"]).toEqual({ sourceWords: "this repository's record of A pilot", importedAt: "2026-11-14T10:00:00.000Z" });
    const view = stageBody(await call("GET", `/api/studio/productions/${id}/stages/brief`, owner));
    expect(view.imported).toBe(true);
    const listed = recordsOf(view);
    expect(listed.map((item) => [item.name, item.held, item.textUrl !== null])).toEqual([["Brief", true, true]]);
    const url = listed[0]!.textUrl!;
    const read = await call("GET", url, owner);
    expect([read.status, json(read)]).toEqual([200, { name: "Brief", text: "Brief as it was kept." }]);
    // The same record under a stage that does not list it, an id that is not a record's, a stranger and no session all find nothing.
    for (const path of [url.replace("/stages/brief/", "/stages/pages/"), url.replace(/imported\/.*$/, "imported/r-000000000000000000000000"), url.replace(/imported\/.*$/, "imported/not-a-record")]) {
      const refused = await call("GET", path, owner);
      expect([path, refused.status, json(refused)]).toEqual([path, 404, { error: "not_found" }]);
    }
    expect((await call("GET", url, stranger)).status).toBe(404);
    expect((await call("GET", url)).status).toBe(401);
    // A record that was named but not kept lists no text.
    const pages = recordsOf(stageBody(await call("GET", `/api/studio/productions/${id}/stages/pages`, owner)));
    expect(pages.map((item) => [item.held, item.textUrl])).toEqual([[false, null]]);
  });
});
