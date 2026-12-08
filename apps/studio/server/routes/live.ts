import { withArtifactScope } from "../../../../packages/core/src/gcs-store.ts";
import { creativeStationSchema } from "../../../../packages/core/src/studio/common.ts";
import { STUDIO_LIVE_CURSOR, type StudioLiveWireEvent } from "../../../../packages/core/src/studio/live.ts";
import { studioAccessOf, StudioAccessRefused, type StudioAccess } from "../../../../packages/pipeline/src/hosted/studio/access.ts";
import type { StudioAddress } from "../../../../packages/pipeline/src/hosted/studio/controller-core.ts";
import type { StudioRuntime } from "../../../../packages/pipeline/src/hosted/studio/front-door.ts";
import { liveCursorKey, openLiveCursor, sealLiveCursor, type LiveCursorKey } from "../../../../packages/pipeline/src/hosted/studio/live-cursor.ts";
import { readStudioLiveHead, readStudioPresence, studioLiveRead, writeStudioPresence, type StudioLiveSeen, type StudioLiveVisible } from "../../../../packages/pipeline/src/hosted/studio/live-feed.ts";
import { STUDIO_GATE_RELEASE } from "../../../../packages/pipeline/src/hosted/studio/release-data.ts";
import { readScopedStudioFrame } from "../../../../packages/pipeline/src/hosted/studio/scope.ts";
import type { StageId } from "../../../../packages/pipeline/src/hosted/studio/stage-calls.ts";
import { loadStudioStageRegistry } from "../../../../packages/pipeline/src/hosted/studio/stage-registry.ts";
import type { StudioServerDeps } from "../deps.ts";
import { HttpError, logRequestFailure, type StudioContext, type StudioRoute, type StudioRouteModule, type StudioStream } from "../http.ts";
import { listAgentGrants } from "../oauth.ts";
import { loadSession, requireBrowserSession, requireSignedInWrite, sessionCookieName, sessionTokenOf } from "../session.ts";

const PRODUCTION_ID = /^[A-Za-z0-9_-]{1,100}$/;
/** How often the hub for a production reads its feed and presence, and so how late a page learns of a change. */
const TICK_MS = 1000;
/** A comment goes down a quiet stream this often, so nothing between the page and the studio closes it for being idle. */
const KEEP_MS = 25_000;
/** Who may see which stages is read again this often when nothing was written, and before anything that was written is sent. */
const RECHECK_MS = 60_000;
/** A stream ends after this long and the page opens another, so a long-lived one never outlasts a sign-out for long. */
const RENEW_MS = 20 * 60_000;
const RETRY_MS = 5000;
const MAX_STREAMS = 64;
const MAX_STREAMS_PER_ACCOUNT = 8;
/** A client that is more than this far behind in what it was sent is not reading: it is let go and resumes from its last cursor. */
const MAX_BUFFERED_BYTES = 64 * 1024;
/** A client whose queue has not emptied for this long is let go, however little is in it. */
const STALL_MS = 30_000;
/** A stream that was ended is closed from this side if the client has not closed it by then. */
const END_GRACE_MS = 5000;
const ROUTE_NAME = "/api/studio/productions/:id/events";
const STREAM_HEADERS: Readonly<Record<string, string>> = {
  "content-type": "text/event-stream; charset=utf-8",
  "cache-control": "no-store",
  "x-accel-buffering": "no",
};

interface Who {
  readonly accountId: string;
  readonly email: string;
}

export interface StudioLiveRouteOptions {
  /** A test shortens the hub's read. Production keeps one second. */
  readonly tickMs?: number;
  /** A test shortens how long a stream lives. Production keeps twenty minutes. */
  readonly renewMs?: number;
  /** A test lowers how much a client may be behind. Production keeps 64 KiB. */
  readonly maxBufferedBytes?: number;
  /** A test shortens how long a queue may stay non-empty. Production keeps 30 seconds. */
  readonly stallMs?: number;
  /** A test shortens how long an ended stream is given to close. Production keeps 5 seconds. */
  readonly endGraceMs?: number;
  /** A test stands in for the read of which stages a person may see, for the streams it opens and the polls it answers. Production reads them from the person's own frame. */
  readonly visible?: (access: StudioAccess) => Promise<StudioLiveVisible>;
}

/** Whether `token` is still a signed-in session of the person a request was authenticated as. */
async function stillSignedIn(deps: StudioServerDeps, token: string, who: Who): Promise<boolean> {
  const session = await loadSession(deps, token, deps.clock.now());
  return session !== null && session.accountId === who.accountId && session.email === who.email;
}

async function accessOf(rt: StudioRuntime, ctx: StudioContext, who: Who): Promise<StudioAccess> {
  const productionId = ctx.params["id"] ?? "";
  if (!PRODUCTION_ID.test(productionId)) throw new HttpError(404, "not_found");
  try {
    return await studioAccessOf(rt.db, who, productionId);
  } catch (error) {
    if (error instanceof StudioAccessRefused) throw new HttpError(404, "not_found");
    throw error;
  }
}

/**
 * The stages a person's own reads show: what the production's frame lists for them. A feed that cut an event to this set
 * tells them nothing the frame would not, and a stage outside it is never named to them, in an event or in who is on it.
 * The owner is `"all"`: every stage, and the entries that are the owner's alone. A delegate sees every stage but is not the
 * owner, so they are given the set of every stage: an entry for the owner alone (a price fence, a call budget, an invitation)
 * is not told to them, and it never moves their cursor.
 */
async function visibleOf(rt: StudioRuntime, access: StudioAccess, scoped: <T>(read: () => Promise<T>) => Promise<T>): Promise<StudioLiveVisible> {
  if (access.viewer.kind === "owner") return "all";
  if (access.viewer.role === "delegate") return new Set<StageId>(loadStudioStageRegistry().inPhaseOrder.map((stage) => stage.id));
  const grants = (accountId: string) => listAgentGrants({ db: rt.db }, accountId);
  const options = { reads: { release: rt.release ?? STUDIO_GATE_RELEASE(), agentGrants: await grants(access.address.accountId) }, hasPasskey: true, timeZone: "" };
  const frame = await scoped(() => readScopedStudioFrame(rt, access, options, grants));
  return new Set(frame.phases.flatMap((phase) => phase.stages.map((stage) => stage.id)));
}

const inRequest = <T>(read: () => Promise<T>): Promise<T> => read();
/** A stream outlives the request scope the dispatcher holds, so each of its reads opens a scope of its own. */
const inStream = <T>(read: () => Promise<T>): Promise<T> => withArtifactScope({ untilMs: Date.now() + 60_000 }, read);

async function emailOf(rt: StudioRuntime, accountId: string): Promise<string | null> {
  const record = await rt.db.get<{ readonly format?: unknown; readonly email?: unknown }>(`studioAccounts/${accountId}`);
  return record?.format === "studio-account-v1" && typeof record.email === "string" ? record.email : null;
}

interface Named {
  readonly name: string;
  readonly stageId: StageId | null;
}

/**
 * Who else is on the production's stages. The owner sees each other person by email address. A member sees the owner by
 * email address and every other person as `Another reviewer`. Nobody sees themselves, and a stage outside a member's own is
 * left unsaid.
 */
async function namesOf(rt: StudioRuntime, access: StudioAccess, self: string, visible: StudioLiveVisible,
  viewers: readonly { readonly accountId: string; readonly stageId: StageId | null }[]): Promise<readonly Named[]> {
  const named: Named[] = [];
  for (const viewer of viewers) {
    if (viewer.accountId === self) continue;
    const name = access.viewer.kind === "owner" ? await emailOf(rt, viewer.accountId)
      : viewer.accountId === access.address.accountId ? access.ownerEmail : "Another reviewer";
    if (name === null) continue;
    named.push({ name, stageId: viewer.stageId !== null && (visible === "all" || visible.has(viewer.stageId)) ? viewer.stageId : null });
  }
  return named;
}

/** One server-sent frame. `id` is the cursor the browser sends back as `Last-Event-ID` when it opens the stream again. */
function frame(event: string, data: unknown, id?: string): string {
  return `${id === undefined ? "" : `id: ${id}\n`}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

/**
 * The cursor a request carries. A browser that opens a stream again sends the last cursor it received as `Last-Event-ID`, and
 * the address it was opened with, which can be older: the cursor it received is the one to resume from. A cursor that is not
 * the shape of one is a refusal; one of the right shape that this person's key did not seal is read as a cursor that is
 * ahead of the log, and is a reset.
 */
function cursorOf(ctx: StudioContext, fromHeader: boolean): string | null {
  const header = fromHeader ? ctx.headers["last-event-id"] : undefined;
  const value = typeof header === "string" && header !== "" ? header : ctx.url.searchParams.get("after");
  if (value === null) return null;
  if (!STUDIO_LIVE_CURSOR.test(value)) throw new HttpError(400, "invalid_cursor");
  return value;
}

/** The position a cursor stands for in the log, or one past its end when it is not one that was sealed for this person here. */
function positionOfCursor(key: LiveCursorKey, cursor: string | null, headSeq: number): number | null {
  if (cursor === null) return null;
  return openLiveCursor(key, cursor) ?? headSeq + 1;
}

interface Client {
  readonly who: Who;
  readonly deps: StudioServerDeps;
  /** The session the stream was opened with. A stream is only ever sent anything while it is still signed in. */
  readonly token: string;
  readonly key: LiveCursorKey;
  readonly stream: StudioStream;
  readonly productionId: string;
  readonly openedAt: number;
  access: StudioAccess;
  visible: StudioLiveVisible;
  checkedAt: number;
  /** The log's position this client has been brought up to: entries after it are the ones still to be considered. Never sent. */
  cursor: number;
  presence: string;
  wrote: number;
  /** When the client's queue was first seen not to be empty, until it is seen empty. */
  backlogSince: number | null;
  ended: boolean;
}

interface Hub {
  readonly address: StudioAddress;
  readonly clients: Set<Client>;
  readonly timer: ReturnType<typeof setInterval>;
  running: boolean;
}

/**
 * The live routes (L-K 4.2): a server-sent stream of what changed, the same events as a plain read for a page the stream
 * cannot reach, and who is on which stage. Every route refuses a bearer, needs a signed-in browser session, and answers
 * 404 for a production the person cannot reach. What a person is told is cut to the stages they may see, and every position
 * they are given is a cursor of their own, so a write they may not see changes nothing they are sent.
 */
export function studioLiveRoutes(rt: StudioRuntime, options: StudioLiveRouteOptions = {}): StudioRouteModule {
  const tickMs = options.tickMs ?? TICK_MS;
  const renewMs = options.renewMs ?? RENEW_MS;
  const maxBuffered = options.maxBufferedBytes ?? MAX_BUFFERED_BYTES;
  const stallMs = options.stallMs ?? STALL_MS;
  const endGraceMs = options.endGraceMs ?? END_GRACE_MS;
  const now = (): number => (rt.clock ?? Date.now)();
  const hubs = new Map<string, Hub>();
  const perAccount = new Map<string, number>();
  let open = 0;

  const seal = (client: Pick<Client, "key">, position: number): string => sealLiveCursor(client.key, position);
  const wireOf = (key: LiveCursorKey, event: StudioLiveSeen): StudioLiveWireEvent => ({ ...event, seq: sealLiveCursor(key, event.seq) });

  /** Lets a client go now. What it missed is replayed from its last cursor if it comes back. */
  const drop = (client: Client): void => {
    client.ended = true;
    client.stream.destroy();
  };
  const send = (client: Client, text: string): void => {
    client.wrote = now();
    client.stream.write(text);
    // A client that is not reading is let go once its queue is long, not left to grow with every frame.
    if (client.stream.buffered > maxBuffered) drop(client);
  };
  const finish = (client: Client, reason: "access" | "renew"): void => {
    if (client.ended) return;
    client.ended = true;
    client.stream.write(frame("end", { reason }));
    client.stream.end();
    // A client that has stopped reading never closes the connection: it is closed from here, so it does not hold its place.
    const timer = setTimeout(() => client.stream.destroy(), endGraceMs);
    timer.unref();
    void client.stream.closed.then(() => clearTimeout(timer));
  };
  /** False once a client has been let go for not reading: its queue is too long, or has not emptied for too long. */
  const reading = (client: Client, at: number): boolean => {
    const queued = client.stream.buffered;
    if (queued > maxBuffered) {
      drop(client);
      return false;
    }
    if (queued === 0) {
      client.backlogSince = null;
      return true;
    }
    client.backlogSince ??= at;
    if (at - client.backlogSince >= stallMs) {
      drop(client);
      return false;
    }
    return true;
  };
  /** Whether the session the stream was opened with is still signed in, for the same person. */
  const signedIn = (client: Client): Promise<boolean> => stillSignedIn(client.deps, client.token, client.who);
  const visibleFor = options.visible ?? ((access: StudioAccess) => visibleOf(rt, access, inStream));
  const visibleOnRequest = options.visible ?? ((access: StudioAccess) => visibleOf(rt, access, inRequest));

  /** Brings one client up to the feed: what concerns it after its position, then who is on the stages. */
  async function serve(client: Client, head: Awaited<ReturnType<typeof readStudioLiveHead>>, viewers: Awaited<ReturnType<typeof readStudioPresence>>, at: number): Promise<void> {
    if (client.ended) return;
    if (at - client.openedAt >= renewMs) {
      finish(client, "renew");
      return;
    }
    if (!reading(client, at)) return;
    // What a person may see can change with any write, not only a team one: a review replaced takes a working document out of a
    // member's scope, and a stage is no longer theirs. So it is read again before anything written since is sent, and every minute
    // otherwise, and an entry is never sent to someone for a stage they no longer see.
    if (head.seq > client.cursor || at - client.checkedAt >= RECHECK_MS) {
      try {
        client.access = await studioAccessOf(rt.db, client.who, client.productionId);
        client.visible = await visibleFor(client.access);
        client.checkedAt = at;
      } catch (error) {
        if (!(error instanceof StudioAccessRefused)) throw error;
        finish(client, "access");
        return;
      }
    }
    const read = studioLiveRead(head, client.cursor, client.visible);
    if (client.ended) return;
    const named = JSON.stringify(await namesOf(rt, client.access, client.who.accountId, client.visible, viewers));
    const told = read.reset || read.events.length > 0;
    const presenceChanged = named !== client.presence;
    if (!told && !presenceChanged && at - client.wrote < KEEP_MS) {
      client.cursor = head.seq;
      return;
    }
    // Nothing goes down a stream, a keep-alive comment included, unless the session it was opened with is still signed in.
    if (!(await signedIn(client))) {
      finish(client, "access");
      return;
    }
    if (read.reset) send(client, frame("reset", { seq: seal(client, read.position) }, seal(client, read.position)));
    else for (const event of read.events) send(client, frame("change", wireOf(client.key, event), seal(client, event.seq)));
    client.cursor = head.seq;
    if (presenceChanged) {
      client.presence = named;
      send(client, frame("presence", { viewers: JSON.parse(named) as unknown }));
    }
    if (at - client.wrote >= KEEP_MS) send(client, ": keep\n\n");
  }

  async function tick(hub: Hub): Promise<void> {
    if (hub.running || hub.clients.size === 0) return;
    hub.running = true;
    try {
      const at = now();
      const [head, viewers] = await Promise.all([readStudioLiveHead(rt.db, hub.address), readStudioPresence(rt.db, hub.address, at)]);
      for (const client of [...hub.clients]) {
        try {
          await serve(client, head, viewers, at);
        } catch (error) {
          logRequestFailure("GET", ROUTE_NAME, error);
        }
      }
    } catch (error) {
      logRequestFailure("GET", ROUTE_NAME, error);
    } finally {
      hub.running = false;
    }
  }

  function join(client: Client, address: StudioAddress): Hub {
    const key = JSON.stringify([address.accountId, address.productionId]);
    let hub = hubs.get(key);
    if (hub === undefined) {
      const created: Hub = { address, clients: new Set(), running: false, timer: setInterval(() => void tick(created), tickMs) };
      created.timer.unref();
      hubs.set(key, created);
      hub = created;
    }
    hub.clients.add(client);
    return hub;
  }

  function leave(client: Client, hub: Hub): void {
    hub.clients.delete(client);
    if (hub.clients.size > 0) return;
    clearInterval(hub.timer);
    hubs.delete(JSON.stringify([hub.address.accountId, hub.address.productionId]));
  }

  const routes: readonly StudioRoute[] = [
    {
      method: "GET", path: "/api/studio/productions/:id/events", artifactScope: "self", bearerRefusalStatus: 401,
      handle: async (ctx) => {
        const session = await requireBrowserSession(ctx, { members: true });
        const who: Who = { accountId: session.accountId, email: session.email };
        const token = sessionTokenOf(ctx.headers, sessionCookieName(ctx.deps.config));
        if (token === undefined) throw new HttpError(401, "unauthenticated");
        const access = await inStream(() => accessOf(rt, ctx, who));
        const cursor = cursorOf(ctx, true);
        // The cap is taken before anything is awaited, so a burst of requests cannot slip past it together.
        if (open >= MAX_STREAMS || (perAccount.get(who.accountId) ?? 0) >= MAX_STREAMS_PER_ACCOUNT) throw new HttpError(503, "stream_busy");
        open++;
        perAccount.set(who.accountId, (perAccount.get(who.accountId) ?? 0) + 1);
        let hub: Hub | undefined;
        let client: Client | undefined;
        try {
          // The log is read first, then who the person is and what they may see: a stage can leave their scope, and a note on it be
          // written, between two reads, and what is replayed is then cut to a scope at least as new as the log it came from.
          const head = await readStudioLiveHead(rt.db, access.address);
          const current = await inStream(() => accessOf(rt, ctx, who));
          const visible = await visibleFor(current);
          const key = liveCursorKey(ctx.deps.vaultMaster, current.address.accountId, current.address.productionId, who.accountId);
          if (ctx.signal.aborted) return;
          // Everything above awaited: the session may have been signed out meanwhile. Nothing is opened or sent for one that has,
          // and nothing is awaited between this check and the first frame.
          if (!(await stillSignedIn(ctx.deps, token, who))) throw new HttpError(401, "unauthenticated");
          const from = positionOfCursor(key, cursor, head.seq);
          const read = studioLiveRead(head, from, visible);
          const stream = ctx.stream(200, STREAM_HEADERS);
          const opened = now();
          client = {
            who, deps: ctx.deps, token, key, stream, productionId: current.address.productionId, openedAt: opened, access: current, visible, checkedAt: opened,
            cursor: head.seq, presence: "[]", wrote: opened, backlogSince: null, ended: false,
          };
          // The stream starts at the cursor the page gave it, or at the newest entry that concerns it. `ready` carries that position
          // as its id, so a stream that drops before its first change resumes from it. When the page must read afresh the position
          // is carried by the reset that follows instead: a drop between the two must not lose the reset.
          const start = from === null || read.reset ? read.position : from;
          stream.write(`retry: ${RETRY_MS}\n\n`);
          stream.write(frame("ready", { seq: seal(client, start) }, read.reset ? undefined : seal(client, start)));
          if (read.reset) stream.write(frame("reset", { seq: seal(client, read.position) }, seal(client, read.position)));
          else for (const event of read.events) stream.write(frame("change", wireOf(key, event), seal(client, event.seq)));
          if (stream.buffered > maxBuffered) drop(client);
          hub = join(client, access.address);
          await stream.closed;
        } finally {
          if (hub !== undefined && client !== undefined) leave(client, hub);
          if (client !== undefined) client.ended = true;
          open--;
          const left = (perAccount.get(who.accountId) ?? 1) - 1;
          if (left <= 0) perAccount.delete(who.accountId);
          else perAccount.set(who.accountId, left);
        }
      },
    },
    {
      method: "GET", path: "/api/studio/productions/:id/changes", bearerRefusalStatus: 401,
      handle: async (ctx) => {
        const session = await requireBrowserSession(ctx, { members: true });
        const who: Who = { accountId: session.accountId, email: session.email };
        const token = sessionTokenOf(ctx.headers, sessionCookieName(ctx.deps.config));
        if (token === undefined) throw new HttpError(401, "unauthenticated");
        // Who they are and what they may see are read after the log, so what is sent is cut to a scope at least as new as the entries.
        const early = await accessOf(rt, ctx, who);
        const cursor = cursorOf(ctx, false);
        const [head, viewers] = await Promise.all([readStudioLiveHead(rt.db, early.address), readStudioPresence(rt.db, early.address, now())]);
        const access = await accessOf(rt, ctx, who);
        const visible = await visibleOnRequest(access);
        const key = liveCursorKey(ctx.deps.vaultMaster, access.address.accountId, access.address.productionId, who.accountId);
        const read = studioLiveRead(head, positionOfCursor(key, cursor, head.seq), visible);
        const presence = await namesOf(rt, access, who.accountId, visible, viewers);
        // Everything above awaited: the session may have been signed out meanwhile. Nothing is answered for one that has, and nothing is
        // awaited between this check and the answer.
        if (!(await stillSignedIn(ctx.deps, token, who))) throw new HttpError(401, "unauthenticated");
        ctx.json(200, {
          seq: sealLiveCursor(key, read.position),
          events: read.events.map((event) => wireOf(key, event)),
          reset: read.reset,
          presence,
        });
      },
    },
    {
      method: "POST", path: "/api/studio/productions/:id/presence", bearerRefusalStatus: 401,
      handle: async (ctx) => {
        const session = await requireSignedInWrite(ctx, { members: true });
        const who: Who = { accountId: session.accountId, email: session.email };
        const access = await accessOf(rt, ctx, who);
        const body = ctx.readJson();
        if (typeof body !== "object" || body === null || Array.isArray(body) || Object.keys(body).some((key) => key !== "stageId")) throw new HttpError(400, "invalid_body");
        const raw = (body as Record<string, unknown>)["stageId"];
        let stageId: StageId | null = null;
        if (raw !== null) {
          const parsed = creativeStationSchema.safeParse(raw);
          if (!parsed.success) throw new HttpError(400, "invalid_body");
          stageId = parsed.data;
          const visible = await visibleOf(rt, access, inRequest);
          if (visible !== "all" && !visible.has(stageId)) throw new HttpError(400, "invalid_body");
        }
        await writeStudioPresence(rt.db, access.address, { accountId: who.accountId, stageId }, { clock: now });
        ctx.json(200, { ok: true });
      },
    },
  ];
  return routes;
}
