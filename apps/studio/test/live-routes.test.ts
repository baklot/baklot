import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { createServer, request, type IncomingHttpHeaders, type Server } from "node:http";
import { createHash } from "node:crypto";
import queuedWork from "../../../contracts/studio/agent-work/valid-queued.json";
import { studioAgentWorkIndexSchema, studioAgentWorkRecordSchema } from "../../../packages/core/src/studio/agent-work.ts";
import { agentWorkIndexPath, agentWorkPath, emptyAgentWorkIndex } from "../../../packages/pipeline/src/hosted/studio/agent-records.ts";
import { MemoryStateDatabase } from "../../../packages/pipeline/src/hosted/memory-state.ts";
import { hostedProductionPath, type Production } from "../../../packages/pipeline/src/hosted/production-state.ts";
import { studioInviteeIndexPath } from "../../../packages/pipeline/src/hosted/studio/invitations.ts";
import { writeStudioArtifact } from "../../../packages/pipeline/src/hosted/studio/artifact-store.ts";
import { addStudioRecording } from "../../../packages/pipeline/src/hosted/studio/audio/recordings.ts";
import { bumpStudioLive, studioLiveHeadPath, withStudioLiveFeed, type StudioLiveVisible } from "../../../packages/pipeline/src/hosted/studio/live-feed.ts";
import { writeImportedProduction, type ImportedProductionInput, type ImportedRecordInput } from "../../../packages/pipeline/src/hosted/studio/imported.ts";
import { seedStarterFixture } from "../../../packages/pipeline/test/studio/fixtures/starter-production.ts";
import { audioRecordingFixture, AUDIO_CLOCK } from "../../../packages/pipeline/test/studio/fixtures/audio-recording.ts";
import { createStudioRequestListener, studioRuntimeOf, type StudioRequestListener } from "../server/app.ts";
import { readStudioConfig } from "../server/config.ts";
import { createVendorFetchGuard } from "../server/deps.ts";
import type { StudioContext, StudioStream } from "../server/http.ts";
import { createCapturedResend } from "../server/mail.ts";
import { studioLiveRoutes, type StudioLiveRouteOptions } from "../server/routes/live.ts";
import { csrfTokenFor, sessionCookieName, sessionPath } from "../server/session.ts";
import { signIn, withServer } from "./agent-support.ts";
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
  /** Settles when the server has closed the stream. */
  readonly closed: Promise<void>;
  close(): void;
  waitFor(match: (frame: Frame) => boolean, timeoutMs?: number): Promise<Frame>;
}

/** The cursor a frame names: `ready`, `reset` and every change carry one. */
function seqOf(frame: Frame): string {
  const value = frame.data["seq"];
  if (typeof value !== "string") throw new Error(`the ${frame.event} frame names no cursor`);
  return value;
}
const kindsOf = (frame: Frame): readonly string[] => {
  const value = frame.data["kinds"];
  return Array.isArray(value) ? value.map(String) : [];
};
/** A change as the poll words it. */
const eventOf = (frame: Frame): { readonly seq: string; readonly at: string; readonly stages: string | readonly string[]; readonly kinds: readonly string[] } => {
  const stages = frame.data["stages"];
  return { seq: seqOf(frame), at: String(frame.data["at"]), stages: Array.isArray(stages) ? stages.map(String) : String(stages), kinds: kindsOf(frame) };
};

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
  const closed = Promise.withResolvers<void>();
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
    res.on("close", () => closed.resolve());
  });
  req.on("error", () => undefined);
  req.end();
  const { status, headers } = await promise;
  return {
    status, headers, frames, closed: closed.promise, close: () => req.destroy(),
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
let listener: StudioRequestListener;
let server: Server;
let port = 0;
let owner: Session, approver: Session, screener: Session, stranger: Session;
let productionId = "";
let approverInvitation = "";
let screenerInvitation = "";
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
const changes = (after?: string, id = productionId): string => `/api/studio/productions/${id}/changes${after === undefined ? "" : `?after=${after}`}`;
const presence = (id = productionId): string => `/api/studio/productions/${id}/presence`;
const stagePath = (stageId: string, id = productionId): string => `/api/studio/productions/${id}/stages/${stageId}`;
/** What a person is told by a poll. Its fields are the wire's own, read once here. */
interface Poll {
  readonly seq: string;
  readonly events: readonly { readonly seq: string; readonly at: string; readonly stages: string | readonly string[]; readonly kinds: readonly string[] }[];
  readonly reset: boolean;
  readonly presence: readonly { readonly name: string; readonly stageId: string | null }[];
}
const poll = async (session: Session, after?: string, id = productionId): Promise<Poll> => {
  const response = await call("GET", changes(after, id), session);
  expect(response.status).toBe(200);
  return JSON.parse(response.body) as Poll;
};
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
/** The owner makes a note on a stage, through the route, so the write is the server's own. */
async function ownerNote(stageId: string, body: string): Promise<void> {
  const view = json(await call("GET", stagePath(stageId), owner));
  const pinned = await call("POST", `${stagePath(stageId)}/notes`, owner, { viewDigest: view["viewDigest"], body });
  expect(pinned.status).toBe(200);
  await listener.flushLive();
}

beforeAll(async () => {
  listener = createStudioRequestListener(deps);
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
  const screenerInvited = await call("POST", invitations, owner, { email: "screener@example.com", role: "screener" });
  expect(screenerInvited.status).toBe(200);
  screenerInvitation = json(screenerInvited)["invitationId"] as string;
  approver = await login("approver@example.com");
  screener = await login("screener@example.com");
  await listener.flushLive();
});

afterAll(async () => {
  for (const stream of streams) stream.close();
  await closeServer(server);
});

afterEach(() => {
  for (const stream of streams.splice(0)) stream.close();
});

/** A second signed-in session for the same account, opened the way a sign-in opens one: signing one out leaves the other. */
async function anotherSession(of: Session): Promise<Session> {
  // Every caller is an invited member: a second session must not put the member's address on the owner list.
  const opened = await signIn(deps, of.accountId, { listed: false });
  return { cookie: opened.cookie, csrf: opened.csrf, accountId: of.accountId };
}

const ownerAddress = () => ({ accountId: owner.accountId, productionId });
const bump = (stages: "all" | readonly ("brief" | "storyboard" | "sources")[], kinds: readonly ("artifact" | "call" | "note" | "team" | "work")[]) =>
  bumpStudioLive(db, ownerAddress(), { stages, kinds }, { clock: () => Date.now() });
const FOREIGN = "A".repeat(48);

describe("the live routes refuse before they tell anything", () => {
  test("no session, a bearer, a stranger, a cursor of the wrong shape and a bad id", async () => {
    for (const path of [events(), changes()]) {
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
    for (const path of [events() + "?after=-1", events() + "?after=abc", events() + "?after=12", changes("01"), changes(""), changes("A".repeat(47)), changes(`${"A".repeat(47)}+`)]) {
      const response = await call("GET", path, owner);
      expect([path, response.status, json(response)]).toEqual([path, 400, { error: "invalid_cursor" }]);
    }
    expect((await call("GET", events(), owner, undefined, { "last-event-id": "x" })).status).toBe(400);
    expect((await call("GET", events("not.an.id"), owner)).status).toBe(404);
  });
});

describe("what a person is told is what they may see", () => {
  test("the owner and a permitted member receive the change as it is written, in the same words, and the poll returns the same entry", async () => {
    const before = await poll(approver);
    const ownerStream = await open(events(), owner);
    const memberStream = await open(events(), approver);
    for (const stream of [ownerStream, memberStream]) {
      expect(stream.status).toBe(200);
      expect(stream.headers["content-type"]).toBe("text/event-stream; charset=utf-8");
      expect(stream.headers["cache-control"]).toBe("no-store");
      expect(stream.headers["x-accel-buffering"]).toBe("no");
    }
    // The first frame names the position the stream starts from, and carries it as its id: a stream that drops before its first change resumes there.
    const ready = await memberStream.waitFor((frame) => frame.event === "ready");
    expect(ready.id).toBe(seqOf(ready));
    expect(seqOf(ready)).toBe(before.seq);
    expect((await ownerStream.waitFor((frame) => frame.event === "ready")).id).not.toBeNull();

    const invited = await call("POST", `/api/studio/productions/${productionId}/invitations`, owner, { email: "late@example.com", role: "delegate" });
    expect(invited.status).toBe(200);
    await listener.flushLive();
    const team = (frame: Frame) => frame.event === "change" && kindsOf(frame).includes("team");
    const toMember = await memberStream.waitFor(team);
    const toOwner = await ownerStream.waitFor(team);
    expect(eventOf(toMember).stages).toBe("all");
    expect(toMember.id).toBe(seqOf(toMember));
    // The same entry is two different cursors: one is not the other's to read or compare.
    expect(seqOf(toMember)).not.toBe(seqOf(toOwner));
    expect({ ...eventOf(toMember), seq: "" }).toEqual({ ...eventOf(toOwner), seq: "" });

    const polled = await poll(approver, before.seq);
    expect(polled.reset).toBe(false);
    expect(polled.events).toContainEqual(eventOf(toMember));
    expect(polled.events.length).toBeGreaterThan(0);
    expect(polled.seq).toBe(polled.events[polled.events.length - 1]!.seq);
  });

  test("a note on a stage the member cannot see moves nothing they are sent: not their cursor, not an entry, not a reset, on the poll or the stream", async () => {
    const baseline = await poll(approver);
    const polled = await poll(approver, baseline.seq);
    expect(polled).toEqual({ seq: baseline.seq, events: [], reset: false, presence: [] });
    const memberStream = await open(events(), approver);
    const ownerStream = await open(events(), owner);
    const ready = await memberStream.waitFor((frame) => frame.event === "ready");
    expect(seqOf(ready)).toBe(baseline.seq);
    const ownerBefore = await poll(owner);

    await ownerNote("brief", "A hidden note.");
    const toOwner = await ownerStream.waitFor((frame) => frame.event === "change" && JSON.stringify(eventOf(frame).stages) === JSON.stringify(["brief"]));
    expect(eventOf(toOwner).kinds).toEqual(["note"]);
    // The owner's cursor moved, and so does the owner's poll; the approver's did not.
    expect((await poll(owner)).seq).not.toBe(ownerBefore.seq);
    expect(await poll(approver, baseline.seq)).toEqual(polled);
    expect(await poll(approver)).toEqual(baseline);
    // A stream opened after the note is told the same position: the hidden note is no more in `ready` than it is in the poll.
    const lateStream = await open(events(), approver);
    expect(seqOf(await lateStream.waitFor((frame) => frame.event === "ready"))).toBe(baseline.seq);
    lateStream.close();

    // The next thing they may see arrives as the next entry, with nothing between: the hidden note was already past by then.
    await bump(["storyboard"], ["artifact"]);
    const seen = await memberStream.waitFor((frame) => frame.event === "change");
    expect(eventOf(seen).stages).toEqual(["storyboard"]);
    expect(memberStream.frames.map((frame) => frame.event)).toEqual(["ready", "change"]);
    expect(JSON.stringify(memberStream.frames)).not.toContain("brief");
    const after = await poll(approver, baseline.seq);
    expect(after.events).toEqual([eventOf(seen)]);
    expect(after.seq).toBe(seen.id as string);
  });

  test("a cursor before one visible entry still returns it after two hundred writes the member may not see, on the poll and the stream, with no reset", async () => {
    const baseline = await poll(approver);
    const ownerBaseline = await poll(owner);
    await bump(["storyboard"], ["artifact"]);
    for (let index = 0; index < 200; index++) await bump(["brief"], ["note"]);
    const polled = await poll(approver, baseline.seq);
    expect(polled.reset).toBe(false);
    expect(polled.events.map((entry) => [entry.stages, entry.kinds])).toEqual([[["storyboard"], ["artifact"]]]);
    const stream = await open(`${events()}?after=${encodeURIComponent(baseline.seq)}`, approver);
    const told = await stream.waitFor((frame) => frame.event === "change");
    expect(eventOf(told).stages).toEqual(["storyboard"]);
    expect(stream.frames.map((frame) => frame.event)).toEqual(["ready", "change"]);
    expect(JSON.stringify(stream.frames)).not.toContain("brief");
    // The owner sees every stage: two hundred and one entries concern them, so what they missed is more than the log holds, and they read afresh.
    expect((await poll(owner, ownerBaseline.seq)).reset).toBe(true);
  });

  test("an agent claim on a stage the member cannot see tells the owner and moves nothing the member is sent", async () => {
    const live = withStudioLiveFeed(db, { clock: () => Date.now() });
    const baseline = await poll(approver);
    const ownerStream = await open(events(), owner);
    const memberStream = await open(events(), approver);
    await ownerStream.waitFor((frame) => frame.event === "ready");
    await memberStream.waitFor((frame) => frame.event === "ready");
    // A claim writes a valid work record and its matching open-work index.
    const address = { accountId: owner.accountId, productionId };
    const work = studioAgentWorkRecordSchema.parse({ ...queuedWork, productionId, stageId: "brief", executor: "assistant", state: "running",
      startedBy: { ...queuedWork.startedBy, id: productionId, person: { kind: "person", accountId: owner.accountId } },
      lease: { owner: "fixture", claimId: "claim-fixture", epoch: 1, expiresAtMs: Date.now() + 60_000 } });
    const workPath = agentWorkPath(address, work.workId), indexPath = agentWorkIndexPath(address);
    const previousWork = await db.get(workPath), previousIndex = await db.get(indexPath);
    const index = previousIndex === null ? emptyAgentWorkIndex() : studioAgentWorkIndexSchema.parse(previousIndex);
    const nextIndex = studioAgentWorkIndexSchema.parse({ ...index, open: [...index.open, { workId: work.workId, stageId: work.stageId, kind: work.kind, executor: work.executor, state: work.state }] });
    try {
      await live.transaction(async (tx) => { tx.set(workPath, work); tx.set(indexPath, nextIndex); });
      await live.flushLive();
      const toOwner = await ownerStream.waitFor((frame) => frame.event === "change" && JSON.stringify(eventOf(frame).stages) === JSON.stringify(["brief"]));
      expect(eventOf(toOwner).kinds).toEqual(["work"]);
      expect(await poll(approver, baseline.seq)).toEqual({ seq: baseline.seq, events: [], reset: false, presence: [] });
      expect(await poll(approver)).toEqual(baseline);
      await bump(["storyboard"], ["artifact"]);
      const seen = await memberStream.waitFor((frame) => frame.event === "change");
      expect(eventOf(seen).stages).toEqual(["storyboard"]);
      expect(memberStream.frames.map((frame) => frame.event)).toEqual(["ready", "change"]);
      expect(JSON.stringify(memberStream.frames)).not.toContain("brief");
    } finally {
      await live.transaction(async (tx) => {
        if (previousWork === null) tx.delete(workPath); else tx.set(workPath, previousWork);
        if (previousIndex === null) tx.delete(indexPath); else tx.set(indexPath, previousIndex);
      });
      await live.flushLive();
    }
  });

  test("a call budget is the owner's alone, and a price fence is told to nobody: a delegate is told of neither, and neither moves their cursor, on the poll or the stream", async () => {
    const live = withStudioLiveFeed(db, { clock: () => Date.now() });
    const invited = await call("POST", `/api/studio/productions/${productionId}/invitations`, owner, { email: "pricing-delegate@example.com", role: "delegate" });
    expect(invited.status).toBe(200);
    const delegate = await login("pricing-delegate@example.com");
    await listener.flushLive();
    const baseline = await poll(delegate);
    const ownerBaseline = await poll(owner);
    const ownerStream = await open(events(), owner);
    const delegateStream = await open(events(), delegate);
    await ownerStream.waitFor((frame) => frame.event === "ready");
    expect(seqOf(await delegateStream.waitFor((frame) => frame.event === "ready"))).toBe(baseline.seq);
    // What pricing a call writes (price-fence.ts, call-budget.ts): a fence is a person's private preparation, a budget a record only the owner's page shows.
    const production = hostedProductionPath(owner.accountId, productionId);
    await live.transaction(async (tx) => { tx.set(`${production}/priceFences/${Buffer.from("priceFences-1", "utf8").toString("base64url")}`, { priced: true }); });
    await live.flushLive();
    expect(await poll(owner, ownerBaseline.seq)).toEqual({ seq: ownerBaseline.seq, events: [], reset: false, presence: [] });
    for (const family of ["callBudgets"]) {
      await live.transaction(async (tx) => { tx.set(`${production}/${family}/${Buffer.from(`${family}-1`, "utf8").toString("base64url")}`, { priced: true }); });
      await live.flushLive();
    }
    // The owner is told, in a change of their own; the owner's cursor moved.
    await ownerStream.waitFor((frame) => frame.event === "change");
    expect((await poll(owner)).seq).not.toBe(ownerBaseline.seq);
    // The delegate is told nothing and stands where they stood.
    expect(await poll(delegate, baseline.seq)).toEqual({ seq: baseline.seq, events: [], reset: false, presence: [] });
    expect(await poll(delegate)).toEqual(baseline);
    // The next thing a delegate may see arrives as the next entry, with nothing between.
    await bump(["storyboard"], ["artifact"]);
    const seen = await delegateStream.waitFor((frame) => frame.event === "change");
    expect(eventOf(seen).stages).toEqual(["storyboard"]);
    expect(delegateStream.frames.map((frame) => frame.event)).toEqual(["ready", "change"]);
    // A delegate still sees every stage: a change on the brief reaches them.
    await bump(["brief"], ["note"]);
    const onBrief = await delegateStream.waitFor((frame) => frame.event === "change" && JSON.stringify(eventOf(frame).stages) === JSON.stringify(["brief"]));
    expect(eventOf(onBrief).kinds).toEqual(["note"]);
  });

  test("a stage the member cannot see is never named to them, in a change or in a poll, and the owner is told of it", async () => {
    const baseline = await poll(approver);
    const ownerBefore = await poll(owner);
    const memberStream = await open(events(), approver);
    const ownerStream = await open(events(), owner);
    await memberStream.waitFor((frame) => frame.event === "ready");
    await bump(["brief"], ["note"]);
    await bump(["storyboard", "brief"], ["artifact"]);
    const cut = await memberStream.waitFor((frame) => frame.event === "change" && kindsOf(frame).includes("artifact"));
    expect(eventOf(cut).stages).toEqual(["storyboard"]);
    await ownerStream.waitFor((frame) => frame.event === "change" && kindsOf(frame).includes("artifact"));
    expect(ownerStream.frames.filter((frame) => frame.event === "change" && JSON.stringify(eventOf(frame).stages) === JSON.stringify(["brief"])).length).toBe(1);
    expect(JSON.stringify(memberStream.frames)).not.toContain("brief");
    const asMember = await poll(approver, baseline.seq);
    const asOwner = await poll(owner, ownerBefore.seq);
    expect(JSON.stringify(asMember)).not.toContain("brief");
    expect(asOwner.events.map((entry) => JSON.stringify(entry.stages))).toContain(JSON.stringify(["brief"]));
    expect(asMember.events.map((entry) => entry.stages)).toEqual([["storyboard"]]);
  });

  test("a cursor that was not sealed for this person is a reset, on the stream and on the poll, and nothing is skipped", async () => {
    const stream = await open(`${events()}?after=${FOREIGN}`, owner);
    const reset = await stream.waitFor((frame) => frame.event === "reset");
    const ready = stream.frames.find((frame) => frame.event === "ready")!;
    // A reset carries the cursor to resume from; `ready` carries none, so a drop between the two cannot lose the reset.
    expect(ready.id).toBeNull();
    expect(reset.id).toBe(seqOf(reset));
    const polled = await poll(owner, FOREIGN);
    expect([polled.reset, polled.events]).toEqual([true, []]);
    expect(polled.seq).toBe(seqOf(reset));
    // Another person's cursor is no more theirs than a made-up one.
    const theirs = await poll(approver);
    expect((await poll(screener, theirs.seq)).reset).toBe(true);
  });

  test("a stream resumes from the last cursor the browser received, which wins over the address it was opened with", async () => {
    const start = await poll(approver);
    await bump(["storyboard"], ["artifact"]);
    await bump(["sources"], ["call"]);
    await bump(["storyboard"], ["note"]);
    const told = (await poll(approver, start.seq)).events;
    expect(told.length).toBe(3);
    const [first, second, third] = told.map((event) => event.seq) as [string, string, string];

    // Opened from the start, it is sent all three.
    const fromStart = await open(`${events()}?after=${start.seq}`, approver);
    await fromStart.waitFor((frame) => frame.id === third);
    expect(fromStart.frames.filter((frame) => frame.event === "change").map((frame) => frame.id)).toEqual([first, second, third]);
    expect(fromStart.frames[0]!.id).toBe(start.seq);
    fromStart.close();

    // Reopened by the browser, it carries the address it first had and the cursor it last received: only what came after the cursor is sent.
    const reopened = await open(`${events()}?after=${start.seq}`, approver, { "last-event-id": second });
    await reopened.waitFor((frame) => frame.id === third);
    expect(reopened.frames.map((frame) => [frame.event, frame.id])).toEqual([["ready", second], ["change", third]]);
  });

  test("a stream that drops before its first change resumes from the position `ready` gave it, and skips nothing committed meanwhile", async () => {
    const first = await open(events(), approver);
    const ready = await first.waitFor((frame) => frame.event === "ready");
    expect(ready.id).not.toBeNull();
    first.close();
    await bump(["sources"], ["artifact"]);
    const again = await open(events(), approver, { "last-event-id": ready.id as string });
    const seen = await again.waitFor((frame) => frame.event === "change");
    expect(seen.data["stages"]).toEqual(["sources"]);
    expect(again.frames.map((frame) => frame.event)).toEqual(["ready", "change"]);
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

    const asApprover = (await poll(approver)).presence;
    expect(asApprover.map((viewer) => viewer.name).sort()).toEqual(["Another reviewer", "owner@example.com"]);
    const asOwner = (await poll(owner)).presence;
    expect(asOwner.map((viewer) => viewer.name).sort()).toEqual(["approver@example.com", "screener@example.com"]);
    // A member on a stage the other member cannot see is on the production, and no stage is named.
    const asScreener = (await poll(screener)).presence;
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

  test("a stream whose session signs out in another tab is sent nothing more and ends with access", async () => {
    const reader = await anotherSession(approver);
    const stream = await open(events(), reader);
    await stream.waitFor((frame) => frame.event === "ready");
    expect((await call("POST", "/auth/sign-out", reader, {})).status).toBe(200);
    // Something it could see is written after the sign-out: the stream is told nothing of it.
    await bump(["storyboard"], ["artifact"]);
    const end = await stream.waitFor((frame) => frame.event === "end", 15_000);
    expect(end.data).toEqual({ reason: "access" });
    await stream.closed;
    expect(stream.frames.map((frame) => frame.event)).toEqual(["ready", "end"]);
  });

  /**
   * Signs `reader` out while the log is being read: the route has authenticated the person and read their access, and answers only
   * after. Only the read of the log waits for the sign-out; the sign-out's own reads must not.
   */
  async function signedOutWhileTheLogIsRead<T>(reader: Session, run: () => Promise<T>): Promise<T> {
    const headPath = studioLiveHeadPath(ownerAddress());
    const get = db.get.bind(db);
    const hook: { signedOut: Promise<{ readonly status: number }> | null } = { signedOut: null };
    db.get = (async (path: string) => {
      if (path === headPath && hook.signedOut === null) {
        hook.signedOut = call("POST", "/auth/sign-out", reader, {});
        await hook.signedOut;
      }
      return get(path);
    }) as typeof db.get;
    try {
      const result = await run();
      expect((await hook.signedOut)?.status).toBe(200);
      return result;
    } finally {
      db.get = get;
    }
  }

  test("a session signed out while its stream is being opened is refused and is sent no frame", async () => {
    const reader = await anotherSession(approver);
    const response = await signedOutWhileTheLogIsRead(reader, () => openRaw(events(), reader));
    expect(response.status).toBe(401);
    expect(response.frames).toEqual([]);
  });

  test("a session signed out while its poll is being answered is refused, and is sent no events and no presence", async () => {
    const reader = await anotherSession(approver);
    const baseline = await poll(reader);
    // Something it may see is written after its cursor: the poll would have sent it.
    await bump(["storyboard"], ["artifact"]);
    const response = await signedOutWhileTheLogIsRead(reader, () => call("GET", `${changes()}?after=${encodeURIComponent(baseline.seq)}`, reader));
    expect([response.status, json(response)]).toEqual([401, { error: "unauthenticated" }]);
  });

  test("a stream whose session has expired is sent nothing more and ends with access", async () => {
    const reader = await anotherSession(screener);
    const stream = await open(events(), reader);
    await stream.waitFor((frame) => frame.event === "ready");
    const token = reader.cookie.split("=")[1]!;
    await db.transaction(async (tx) => {
      const record = await tx.get<Record<string, unknown>>(sessionPath(token));
      tx.set(sessionPath(token), { ...record, expiresAt: Date.now() - 1 });
    });
    await bump(["storyboard"], ["artifact"]);
    expect((await stream.waitFor((frame) => frame.event === "end", 15_000)).data).toEqual({ reason: "access" });
    expect(stream.frames.map((frame) => frame.event)).toEqual(["ready", "end"]);
  });

  test("a withdrawn member's stream ends with access, and the next read is refused", async () => {
    const stream = await open(events(), approver);
    await stream.waitFor((frame) => frame.event === "ready");
    const withdrawn = await call("POST", `/api/studio/productions/${productionId}/invitations/${approverInvitation}/withdraw`, owner, {});
    expect(withdrawn.status).toBe(200);
    await listener.flushLive();
    const end = await stream.waitFor((frame) => frame.event === "end", 15_000);
    expect(end.data).toEqual({ reason: "access" });
    const refused = await call("GET", changes(), approver);
    // S-01: the withdrawn member's session is not honoured once the grant is gone.
    expect([refused.status, json(refused)]).toEqual([401, { error: "unauthenticated" }]);
  });
});

/**
 * A stream whose socket takes nothing, which the server's own sockets cannot be made to do at a size a test can write. It is the
 * context a route is given, with a stream a test controls: how much is queued, and whether closing it is up to the server.
 */
describe("streams the test holds: they stop reading, and what their person may see changes", () => {
  class StalledStream implements StudioStream {
    readonly chunks: string[] = [];
    queued = 0;
    ended = false;
    destroyed = false;
    private readonly done = Promise.withResolvers<void>();
    readonly closed = this.done.promise;
    write(chunk: string): boolean {
      this.chunks.push(chunk);
      return this.queued === 0;
    }
    end(): void {
      // A socket that is not being read never finishes closing by itself: only destroying it does.
      this.ended = true;
    }
    destroy(): void {
      this.destroyed = true;
      this.done.resolve();
    }
    get buffered(): number {
      return this.queued;
    }
  }

  /**
   * The events route given contexts a test holds, one route (so one set of counters) for every stream a test opens. The real hub
   * ticks on the platform's clock, so the ticks here are short rather than faked.
   */
  function routeWith(options: StudioLiveRouteOptions) {
    const route = studioLiveRoutes(studioRuntimeOf(deps), { tickMs: 5, ...options }).find((candidate) => candidate.method === "GET" && candidate.path.endsWith("/events"));
    if (route === undefined) throw new Error("no events route");
    return (session: Session, search = "") => {
      const stream = new StalledStream();
      const context = {
        method: "GET", url: new URL(`http://localhost${events()}${search}`), params: { id: productionId }, headers: { cookie: session.cookie },
        signal: new AbortController().signal, remoteAddress: "127.0.0.1", body: Buffer.alloc(0), deps,
        readJson: () => { throw new Error("no body"); }, json: () => undefined, send: () => undefined, setCookie: () => undefined, setSessionCookie: () => undefined,
        stream: () => stream,
      };
      // One cast: the route reads only the fields above, and a test supplies exactly those.
      const ctx = context as unknown as StudioContext;
      return { stream, done: Promise.resolve().then(() => route.handle(ctx)) };
    };
  }
  const streaming = (session: Session, options: StudioLiveRouteOptions, search = "") => routeWith(options)(session, search);
  /** The poll route given a context a test holds, so what it answers is read from the call and not from a socket. */
  function pollWith(options: StudioLiveRouteOptions) {
    const route = studioLiveRoutes(studioRuntimeOf(deps), options).find((candidate) => candidate.method === "GET" && candidate.path.endsWith("/changes"));
    if (route === undefined) throw new Error("no changes route");
    return async (session: Session, search = ""): Promise<{ readonly status: number; readonly body: Record<string, unknown> }> => {
      const held: { answer: { readonly status: number; readonly body: Record<string, unknown> } | null } = { answer: null };
      const context = {
        method: "GET", url: new URL(`http://localhost${changes()}${search}`), params: { id: productionId }, headers: { cookie: session.cookie },
        signal: new AbortController().signal, remoteAddress: "127.0.0.1", body: Buffer.alloc(0), deps,
        readJson: () => { throw new Error("no body"); }, json: (status: number, body: Record<string, unknown>) => { held.answer = { status, body }; },
        send: () => undefined, setCookie: () => undefined, setSessionCookie: () => undefined,
        stream: () => { throw new Error("a poll opens no stream"); },
      };
      await route.handle(context as unknown as StudioContext);
      if (held.answer === null) throw new Error("the poll answered nothing");
      return held.answer;
    };
  }
  const ready = async (stream: StalledStream): Promise<void> => {
    while (!stream.chunks.some((chunk) => chunk.includes("event: ready"))) await turn();
  };

  test("when more is queued for it than it may be behind, and its place is given back", async () => {
    const open = routeWith({ maxBufferedBytes: 1000 });
    const held = Array.from({ length: 8 }, () => open(owner));
    for (const next of held) await ready(next.stream);
    // The eight places are taken.
    await expect(open(owner).done).rejects.toMatchObject({ status: 503, code: "stream_busy" });
    expect(held[0]!.stream.destroyed).toBe(false);
    held[0]!.stream.queued = 5000;
    await held[0]!.done;
    expect(held[0]!.stream.destroyed).toBe(true);
    // The place it held is free again, so it was let go and not only left to sit there.
    const next = open(owner);
    await ready(next.stream);
    for (const each of [...held.slice(1), next]) each.stream.destroy();
    await Promise.all([...held.slice(1), next].map((each) => each.done));
  });

  test("when something has been waiting in its queue for longer than it should", async () => {
    const { stream, done } = streaming(owner, { stallMs: 40 });
    await ready(stream);
    stream.queued = 10;
    await done;
    expect(stream.destroyed).toBe(true);
  });

  test("a stream that is ended is closed from the server if the client does not close it, so renewal does not wait on a stalled socket", async () => {
    const { stream, done } = streaming(owner, { renewMs: 20, endGraceMs: 10 });
    await ready(stream);
    await done;
    expect(stream.chunks.at(-1)).toBe('event: end\ndata: {"reason":"renew"}\n\n');
    expect(stream.ended).toBe(true);
    expect(stream.destroyed).toBe(true);
  });

  /** The stream's reads of who may see which stages are counted, and answer what the test says: a stage leaves a member's scope with no team write. */
  test("what a member may see is read again before anything written since is sent, not only when the team changed", async () => {
    let shown: StudioLiveVisible = new Set(["storyboard", "brief"]);
    let reads = 0;
    // The approver's invitation was withdrawn by an earlier test; the screener is a member whose access stands. The test says what they may see.
    const { stream, done } = streaming(screener, { visible: async () => { reads++; return shown; } });
    const told = (from: number): string => stream.chunks.slice(from).join("");
    const until = async (condition: () => boolean): Promise<void> => {
      for (let turns = 0; !condition(); turns++) {
        if (turns > 20_000) throw new Error("the stream was never told");
        await turn();
      }
    };
    await ready(stream);
    const opened = reads;
    await bump(["brief"], ["note"]);
    await until(() => told(0).includes("event: change"));
    expect(told(0)).toContain('"stages":["brief"]');
    // A review is replaced: the brief is no longer theirs. Nothing about the team is written.
    shown = new Set(["storyboard"]);
    const mark = stream.chunks.length;
    await bump(["brief"], ["note"]);
    await bump(["storyboard"], ["artifact"]);
    await until(() => told(mark).includes('"stages":["storyboard"]'));
    expect(told(mark)).not.toContain("brief");
    expect(reads).toBeGreaterThan(opened);
    stream.destroy();
    await done;
  });

  /**
   * Between the person's access and the log, a review is replaced so the brief is no longer theirs, and a note is written on the
   * brief. What the route sends must be cut to the scope as it stands after the log was read, not to the one before it.
   */
  async function interleaved<T>(shown: { scope: StudioLiveVisible }, run: () => Promise<T>): Promise<T> {
    const headPath = studioLiveHeadPath(ownerAddress());
    const get = db.get.bind(db);
    let done = false;
    db.get = (async (path: string) => {
      if (path === headPath && !done) {
        done = true;
        shown.scope = new Set(["storyboard"]);
        await bump(["brief"], ["note"]);
      }
      return get(path);
    }) as typeof db.get;
    try {
      const result = await run();
      expect(done).toBe(true);
      return result;
    } finally {
      db.get = get;
    }
  }

  test("a stream reads the log before what the member may see, so a stage that left their scope meanwhile is not named in the replay", async () => {
    const shown: { scope: StudioLiveVisible } = { scope: new Set(["storyboard", "brief"]) };
    const seen = pollWith({ visible: async () => shown.scope });
    const cursor = String((await seen(screener)).body["seq"]);
    const { stream, done } = await interleaved(shown, async () => {
      const opened = streaming(screener, { visible: async () => shown.scope }, `?after=${encodeURIComponent(cursor)}`);
      await ready(opened.stream);
      return opened;
    });
    expect(shown.scope).toEqual(new Set(["storyboard"]));
    expect(stream.chunks.join("")).not.toContain("brief");
    stream.destroy();
    await done;
  });

  test("a poll reads the log before what the member may see too", async () => {
    const shown: { scope: StudioLiveVisible } = { scope: new Set(["storyboard", "brief"]) };
    const seen = pollWith({ visible: async () => shown.scope });
    const cursor = String((await seen(screener)).body["seq"]);
    const answered = await interleaved(shown, () => seen(screener, `?after=${encodeURIComponent(cursor)}`));
    expect(answered.status).toBe(200);
    expect(JSON.stringify(answered.body)).not.toContain("brief");
    expect(answered.body["reset"]).toBe(false);
  });
});

describe("an imported production is the owner's to read alone (08 row 9)", () => {
  test("a member of it is refused every live route, its owner may read the feed, and no change reaches it", async () => {
    expect((await poll(screener)).reset).toBe(false);
    expect((await call("GET", changes(), owner)).status).toBe(200);
    await db.transaction(async (tx) => {
      const path = hostedProductionPath(owner.accountId, productionId);
      const stored = await tx.get<Production>(path);
      if (stored === null) throw new Error("the production is missing");
      // The kind changes and the status with it (an import is completed): the policy version, the invitations and the grants stay, so what
      // refuses the member is the kind.
      tx.set(path, { ...stored, status: "completed", state: { ...(stored.state as Record<string, unknown>), hostedAdmission: "imported-v1", stateFormat: "imported-state-v1" } });
    });
    for (const path of [events(), changes(), `/api/studio/productions/${productionId}`]) {
      const refused = await call("GET", path, screener);
      // S-01: a member's only grant opens nothing on an import, so the session is not honoured at all: the same refusal as no session.
      expect([path, refused.status, json(refused)]).toEqual([path, 401, { error: "unauthenticated" }]);
    }
    const refusedPresence = await call("POST", presence(), screener, { stageId: null });
    expect([refusedPresence.status, json(refusedPresence)]).toEqual([401, { error: "unauthenticated" }]);
    expect((await call("GET", changes(), owner)).status).toBe(200);
    const stream = await open(events(), owner);
    expect(stream.status).toBe(200);
    await stream.waitFor((frame) => frame.event === "ready");
    const change = await call("POST", `/api/studio/productions/${productionId}/changes`, owner, {});
    expect([change.status, json(change)]).toEqual([409, { error: "read_only" }]);
    // A grant it already holds can still be withdrawn, so an owner is not left holding one that opens nothing.
    const stale = await call("POST", `/api/studio/productions/${productionId}/invitations/${screenerInvitation}/withdraw`, owner, {});
    expect([stale.status, json(stale)]).toEqual([200, { invitationId: screenerInvitation }]);
  });
});

describe("an imported production over HTTP", () => {
  const sha = (character: string): string => character.repeat(64);
  const record = (name: string, stageId: "brief" | "pages", held: boolean): ImportedRecordInput => ({
    name, sha256: sha(held ? "a" : "b"), views: [{ stageId, blocks: [] }], kind: "document", source: `samples/${name}.json`, recordedAt: "2026-10-02T09:00:00.000Z",
    mediaType: "application/json", bytes: null, size: 20, content: held ? { text: `${name} as it was kept.` } : null, durationSeconds: null,
    summary: `${name} kept from the repository.`, acceptance: null, checks: [], costMicros: null,
  });
  const stateOf = (path: string, digest: string): ImportedProductionInput["state"] => ({
    hostedAdmission: "imported-v1", stateFormat: "imported-state-v1",
    import: {
      source: { kind: "repository", path, revision: "a".repeat(40) }, sourceDigest: `sha256:${sha(digest)}`,
      importedAt: "2026-11-14T10:00:00.000Z", importedBy: { kind: "system", component: "import" }, importId: `imp-${digest}`, costMicros: null, costs: [],
    },
    form: "film", story: "scripted fiction", medium: "picture", recordedAs: "A pilot",
  });
  interface ListedRecord { readonly name: string; readonly held: boolean; readonly textUrl: string | null }
  interface StageBody { readonly imported?: boolean; readonly viewDigest: string; readonly made: { readonly blocks?: readonly { readonly type: string; readonly records?: readonly ListedRecord[] }[] } }
  /** The shape imported.ts sends for a stage view, read once here from the server's own answer. */
  const stageBody = (response: { readonly body: string }): StageBody => JSON.parse(response.body) as StageBody;
  const recordsOf = (body: StageBody): readonly ListedRecord[] => body.made.blocks?.find((block) => block.type === "records")?.records ?? [];
  const importOf = (title: string, path: string, digest: string, records: readonly ImportedRecordInput[]) =>
    writeImportedProduction(db, { owner: { kind: "person", accountId: owner.accountId }, title, state: stateOf(path, digest), records, media: null }, { clock: () => Date.now(), dryRun: false });

  test("is read by its owner from the stage that lists it, and the page's frame and stage say it is an import", async () => {
    const written = await importOf("Night Desk", "docs/plans/live-routes", "e", [record("Brief", "brief", true), record("Script", "pages", false)]);
    const id = written.productionId;
    const frame = json(await call("GET", `/api/studio/productions/${id}`, owner));
    expect(frame["imported"]).toEqual({ sourceWords: "this repository's record of A pilot", importedAt: "2026-11-14T10:00:00.000Z" });
    const view = stageBody(await call("GET", stagePath("brief", id), owner));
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
    const pages = recordsOf(stageBody(await call("GET", stagePath("pages", id), owner)));
    expect(pages.map((item) => [item.held, item.textUrl])).toEqual([[false, null]]);
  });

  test("a saved address for a record's text stops answering once a re-import leaves its stage out", async () => {
    const first = await importOf("Re-import", "docs/plans/live-routes-again", "c", [record("Brief", "brief", true), record("Script", "pages", true)]);
    const id = first.productionId;
    const url = recordsOf(stageBody(await call("GET", stagePath("pages", id), owner)))[0]!.textUrl!;
    expect((await call("GET", url, owner)).status).toBe(200);
    expect((await importOf("Re-import", "docs/plans/live-routes-again", "d", [record("Brief", "brief", true)])).outcome).toBe("updated");
    const gone = await call("GET", url, owner);
    expect([gone.status, json(gone)]).toEqual([404, { error: "not_found" }]);
    expect(recordsOf(stageBody(await call("GET", stagePath("pages", id), owner)))).toEqual([]);
    expect((await call("GET", url.replace("/stages/pages/", "/stages/brief/"), owner)).status).toBe(404);
  });

  test("is refused a review copy before anything about its stage is read, whatever digest is named", async () => {
    const written = await importOf("No review copy", "docs/plans/live-routes-review", "b", [record("Brief", "brief", true)]);
    const id = written.productionId;
    const current = stageBody(await call("GET", stagePath("brief", id), owner)).viewDigest;
    for (const viewDigest of [current, "sha256:stale", "x"]) {
      const refused = await call("POST", `${stagePath("brief", id)}/review-media`, owner, { viewDigest });
      expect([viewDigest, refused.status, json(refused)]).toEqual([viewDigest, 409, { error: "read_only" }]);
    }
    expect((await call("POST", `${stagePath("brief", id)}/review-media`, stranger, { viewDigest: current })).status).toBe(404);
  });

  test("takes no invitation: it is refused before an account is made, a grant written or a message sent", async () => {
    const written = await importOf("No invitations", "docs/plans/live-routes-invite", "a", [record("Brief", "brief", true)]);
    const id = written.productionId;
    const email = "never-invited@example.com";
    const sent = mail.messages().length;
    const refused = await call("POST", `/api/studio/productions/${id}/invitations`, owner, { email, role: "approver" });
    expect([refused.status, json(refused)]).toEqual([409, { error: "read_only" }]);
    await turn();
    expect(mail.messages().length).toBe(sent);
    expect(await db.get(studioInviteeIndexPath(email))).toBeNull();
    const identity = await db.get(`studioIdentities/${createHash("sha256").update(email, "utf8").digest("hex")}`);
    expect(identity).toBeNull();
    const listed = await call("GET", `/api/studio/productions/${id}/invitations`, owner);
    expect([listed.status, json(listed)]).toEqual([200, { items: [] }]);
  });
});

test("live polls and streams send only change metadata after recording consent is withdrawn", async () => {
  const w = await audioRecordingFixture();
  try {
    const live = withStudioLiveFeed(w.db, { clock: AUDIO_CLOCK });
    const deps = testDeps({ db: w.db, clock: { now: AUDIO_CLOCK } });
    const session = { ...(await signIn(deps, w.address.accountId)), accountId: w.address.accountId };
    await w.grant();
    const added = await addStudioRecording(w.rt, w.address, w.input);
    const recording = { artifactId: added.artifactId, revision: added.revision, digest: `sha256:${w.input.hex}` };
    const secret = "Recording-derived transcript words, not a live event";
    const transcript = { schemaVersion: 1 as const, recordingId: "interview", recording, words: [{ text: secret, startMs: 0, endMs: 20 }], text: secret };
    const first = await writeStudioArtifact(live, { lineage: { from: "sources", refs: [recording] },
      ...w.address, artifactId: "transcript/interview/1", type: "transcript", baseRevision: null, content: transcript,
      author: { kind: "system", component: "studio.transcribe" }, origin: "transform", summary: secret,
      inputs: [recording], inputDigest: recording.digest,
    }, { clock: AUDIO_CLOCK });
    await live.flushLive();
    const base = `/api/studio/productions/${w.address.productionId}`;
    await withServer(deps, [studioLiveRoutes(w.rt, { tickMs: 5 })], async (port) => {
      const requestPoll = (after?: string) => loopbackRequest(port, {
        method: "GET", path: `${base}/changes${after === undefined ? "" : `?after=${encodeURIComponent(after)}`}`, headers: { cookie: session.cookie },
      });
      const initial = await requestPoll();
      expect(initial.status).toBe(200);
      const cursor = (JSON.parse(initial.body) as Poll).seq;
      const stream = await openEvents(port, `${base}/events?after=${encodeURIComponent(cursor)}`, session);
      try {
        expect(stream.status).toBe(200);
        const ready = await stream.waitFor((frame) => frame.event === "ready");
        expect(Object.keys(ready.data)).toEqual(["seq"]);
        await w.withdraw();
        await writeStudioArtifact(live, { lineage: { from: "sources", refs: [recording] },
          ...w.address, artifactId: "transcript/interview/1", type: "transcript", baseRevision: first.revision, content: transcript,
          author: { kind: "system", component: "studio.transcribe" }, origin: "transform", summary: secret,
          inputs: [recording], inputDigest: recording.digest,
        }, { clock: AUDIO_CLOCK });
        await live.flushLive();
        const changed = await stream.waitFor((frame) => frame.event === "change" && kindsOf(frame).includes("artifact"));
        expect(Object.keys(changed.data).sort()).toEqual(["at", "kinds", "seq", "stages"]);
        const response = await requestPoll(cursor);
        expect(response.status).toBe(200);
        const polled = JSON.parse(response.body) as Poll;
        expect(polled.events.length).toBeGreaterThan(0);
        for (const event of polled.events) expect(Object.keys(event).sort()).toEqual(["at", "kinds", "seq", "stages"]);
        expect(JSON.stringify(stream.frames)).not.toContain(secret);
        expect(response.body).not.toContain(secret);
      } finally {
        stream.close();
        await stream.closed;
      }
    });
  } finally {
    await w.close();
  }
});
