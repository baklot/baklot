import { withArtifactScope } from "../../../../packages/core/src/gcs-store.ts";
import { creativeStationSchema } from "../../../../packages/core/src/studio/common.ts";
import type { StudioLiveEvent, StudioLiveHead } from "../../../../packages/core/src/studio/live.ts";
import { studioAccessOf, StudioAccessRefused, type StudioAccess } from "../../../../packages/pipeline/src/hosted/studio/access.ts";
import type { StudioAddress } from "../../../../packages/pipeline/src/hosted/studio/controller-core.ts";
import type { StudioRuntime } from "../../../../packages/pipeline/src/hosted/studio/front-door.ts";
import { readStudioLiveHead, readStudioPresence, studioLiveChangesFrom, writeStudioPresence } from "../../../../packages/pipeline/src/hosted/studio/live-feed.ts";
import { STUDIO_GATE_RELEASE } from "../../../../packages/pipeline/src/hosted/studio/release-data.ts";
import { readScopedStudioFrame } from "../../../../packages/pipeline/src/hosted/studio/scope.ts";
import type { StageId } from "../../../../packages/pipeline/src/hosted/studio/stage-calls.ts";
import { HttpError, logRequestFailure, type StudioContext, type StudioRoute, type StudioRouteModule, type StudioStream } from "../http.ts";
import { listAgentGrants } from "../oauth.ts";
import { requireBrowserSession, requireSignedInWrite } from "../session.ts";

const PRODUCTION_ID = /^[A-Za-z0-9_-]{1,100}$/;
/** How often the hub for a production reads its feed and presence, and so how late a page learns of a change. */
const TICK_MS = 1000;
/** A comment goes down a quiet stream this often, so nothing between the page and the studio closes it for being idle. */
const KEEP_MS = 25_000;
/** Who may see which stages is read again this often, and at once when the team changed. */
const RECHECK_MS = 60_000;
/** A stream ends after this long and the page opens another, so a long-lived one never outlasts a sign-out for long. */
const RENEW_MS = 20 * 60_000;
const RETRY_MS = 5000;
const MAX_STREAMS = 64;
const MAX_STREAMS_PER_ACCOUNT = 8;
const ROUTE_NAME = "/api/studio/productions/:id/events";
const STREAM_HEADERS: Readonly<Record<string, string>> = {
  "content-type": "text/event-stream; charset=utf-8",
  "cache-control": "no-store",
  "x-accel-buffering": "no",
};

/** The stages a person may see: every stage, or the ones their role and the work shared with them reach. */
type Visible = ReadonlySet<StageId> | "all";

interface Who {
  readonly accountId: string;
  readonly email: string;
}

export interface StudioLiveRouteOptions {
  /** A test shortens the hub's read. Production keeps one second. */
  readonly tickMs?: number;
  /** A test shortens how long a stream lives. Production keeps twenty minutes. */
  readonly renewMs?: number;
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
 */
async function visibleOf(rt: StudioRuntime, access: StudioAccess, scoped: <T>(read: () => Promise<T>) => Promise<T>): Promise<Visible> {
  if (access.viewer.kind === "owner" || access.viewer.role === "delegate") return "all";
  const grants = (accountId: string) => listAgentGrants({ db: rt.db }, accountId);
  const options = { reads: { release: rt.release ?? STUDIO_GATE_RELEASE, agentGrants: await grants(access.address.accountId) }, hasPasskey: true, timeZone: "" };
  const frame = await scoped(() => readScopedStudioFrame(rt, access, options, grants));
  return new Set(frame.phases.flatMap((phase) => phase.stages.map((stage) => stage.id)));
}

const inRequest = <T>(read: () => Promise<T>): Promise<T> => read();
/** A stream outlives the request scope the dispatcher holds, so each of its reads opens a scope of its own. */
const inStream = <T>(read: () => Promise<T>): Promise<T> => withArtifactScope({ untilMs: Date.now() + 60_000 }, read);

function cutTo(event: StudioLiveEvent, visible: Visible): StudioLiveEvent | null {
  if (visible === "all" || event.stages === "all") return event;
  const stages = event.stages.filter((stage) => visible.has(stage));
  return stages.length === 0 ? null : { ...event, stages };
}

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
async function namesOf(rt: StudioRuntime, access: StudioAccess, self: string, visible: Visible,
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

function frame(event: string, data: unknown, id?: number): string {
  return `${id === undefined ? "" : `id: ${id}\n`}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

/** The cursor a request carries, or null when it carries none. A page that has seen nothing is not sent what happened before it opened. */
function cursorOf(ctx: StudioContext, header: boolean): number | null {
  const text = ctx.url.searchParams.get("after") ?? (header ? ctx.headers["last-event-id"] : undefined);
  if (text === undefined) return null;
  if (typeof text !== "string" || !/^(0|[1-9][0-9]{0,15})$/.test(text)) throw new HttpError(400, "invalid_cursor");
  const value = Number(text);
  if (!Number.isSafeInteger(value)) throw new HttpError(400, "invalid_cursor");
  return value;
}

interface Client {
  readonly who: Who;
  readonly stream: StudioStream;
  readonly productionId: string;
  readonly openedAt: number;
  access: StudioAccess;
  visible: Visible;
  checkedAt: number;
  cursor: number;
  presence: string;
  wrote: number;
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
 * 404 for a production the person cannot reach. What a person is told is cut to the stages they may see.
 */
export function studioLiveRoutes(rt: StudioRuntime, options: StudioLiveRouteOptions = {}): StudioRouteModule {
  const tickMs = options.tickMs ?? TICK_MS;
  const renewMs = options.renewMs ?? RENEW_MS;
  const now = (): number => (rt.clock ?? Date.now)();
  const hubs = new Map<string, Hub>();
  const perAccount = new Map<string, number>();
  let open = 0;

  const send = (client: Client, text: string): void => {
    client.wrote = now();
    client.stream.write(text);
  };
  const finish = (client: Client, reason: "access" | "renew"): void => {
    if (client.ended) return;
    client.ended = true;
    client.stream.write(frame("end", { reason }));
    client.stream.end();
  };

  /** Brings one client up to the feed: the entries after its cursor, then who is on the stages. */
  async function serve(client: Client, head: StudioLiveHead, viewers: Awaited<ReturnType<typeof readStudioPresence>>, at: number): Promise<void> {
    if (client.ended) return;
    if (at - client.openedAt >= renewMs) {
      finish(client, "renew");
      return;
    }
    const changes = studioLiveChangesFrom(head, client.cursor);
    if (changes.events.some((event) => event.kinds.includes("team")) || at - client.checkedAt >= RECHECK_MS) {
      try {
        client.access = await studioAccessOf(rt.db, client.who, client.productionId);
        client.visible = await visibleOf(rt, client.access, inStream);
        client.checkedAt = at;
      } catch (error) {
        if (!(error instanceof StudioAccessRefused)) throw error;
        finish(client, "access");
        return;
      }
    }
    if (client.ended) return;
    if (changes.reset) {
      send(client, frame("reset", { seq: changes.seq }));
      client.cursor = changes.seq;
    } else {
      for (const event of changes.events) {
        client.cursor = event.seq;
        const cut = cutTo(event, client.visible);
        if (cut !== null) send(client, frame("change", cut, cut.seq));
      }
    }
    const named = JSON.stringify(await namesOf(rt, client.access, client.who.accountId, client.visible, viewers));
    if (named !== client.presence) {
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
        const access = await inStream(() => accessOf(rt, ctx, who));
        const after = cursorOf(ctx, true);
        // The cap is taken before anything is awaited, so a burst of requests cannot slip past it together.
        if (open >= MAX_STREAMS || (perAccount.get(who.accountId) ?? 0) >= MAX_STREAMS_PER_ACCOUNT) throw new HttpError(503, "stream_busy");
        open++;
        perAccount.set(who.accountId, (perAccount.get(who.accountId) ?? 0) + 1);
        let hub: Hub | undefined;
        let client: Client | undefined;
        try {
          const visible = await visibleOf(rt, access, inStream);
          const head = await readStudioLiveHead(rt.db, access.address);
          if (ctx.signal.aborted) return;
          const stream = ctx.stream(200, STREAM_HEADERS);
          const opened = now();
          client = {
            who, stream, productionId: access.address.productionId, openedAt: opened, access, visible, checkedAt: opened,
            cursor: head.seq, presence: "[]", wrote: opened, ended: false,
          };
          stream.write(`retry: ${RETRY_MS}\n\n${frame("ready", { seq: head.seq })}`);
          const missed = after === null ? null : studioLiveChangesFrom(head, after);
          if (missed?.reset === true) stream.write(frame("reset", { seq: head.seq }));
          else for (const event of missed?.events ?? []) {
            const cut = cutTo(event, visible);
            if (cut !== null) stream.write(frame("change", cut, cut.seq));
          }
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
        const access = await accessOf(rt, ctx, who);
        const after = cursorOf(ctx, false) ?? 0;
        const visible = await visibleOf(rt, access, inRequest);
        const [head, viewers] = await Promise.all([readStudioLiveHead(rt.db, access.address), readStudioPresence(rt.db, access.address, now())]);
        const changes = studioLiveChangesFrom(head, after);
        ctx.json(200, {
          seq: changes.seq,
          events: changes.events.flatMap((event) => cutTo(event, visible) ?? []),
          reset: changes.reset,
          presence: await namesOf(rt, access, who.accountId, visible, viewers),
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
