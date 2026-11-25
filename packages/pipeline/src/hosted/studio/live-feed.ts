import { createHash } from "node:crypto";
import {
  STUDIO_LIVE_KINDS, STUDIO_LIVE_RING, STUDIO_PRESENCE_LIMIT, STUDIO_PRESENCE_MS,
  validateStudioLiveHead, validateStudioPresence,
  type StudioLiveEvent, type StudioLiveHead, type StudioLiveKind, type StudioLivePositions, type StudioPresence,
} from "../../../../core/src/studio/live.ts";
import { hostedProductionPath, type StateDatabase, type StateTransaction } from "../production-state.ts";
import type { StudioAddress } from "./controller-core.ts";
import type { StageId } from "./stage-calls.ts";
import { loadStudioStageRegistry } from "./stage-registry.ts";

export type { StudioLiveEvent, StudioLiveKind };

/**
 * The change log a production keeps for the pages open on it (L-K 4.2). Every write a studio process makes to a
 * production's records leaves entries in a ring of the last 100 at `<production>/live/head`; a page reads the ring
 * to learn that something it shows may have changed, never what changed. Nothing here is read by the engine or enters a
 * digest, and an entry carries no record content, only the stages and kinds of what was written.
 *
 * The log's numbers belong to the production, not to the people who read it. A person is told only the entries that concern
 * a stage they may see, and is given cursors of their own (live-cursor.ts), so a write they may not see changes nothing they
 * are sent. To make that hold past the ring, the head also records, for every stage and for entries that name them all, the
 * newest entry that has left the ring: a person's view of the log is whole after a position exactly when no entry that
 * concerns them left the ring later than it.
 */
export interface StudioLiveDatabase extends StateDatabase {
  /** The database the feed was put around. */
  readonly inner: StateDatabase;
  /** Resolves when every change the feed scheduled has been written, or given up on. */
  flushLive(): Promise<void>;
}

type Reader = Pick<StateTransaction, "get">;

const WRAPPED = new WeakSet<object>();

/** The database under a live feed, or `db` itself when it has none. A check on the kind of store reads it through this. */
export function studioLiveInner(db: StateDatabase): StateDatabase {
  return WRAPPED.has(db) ? (db as StudioLiveDatabase).inner : db;
}

export function studioLiveHeadPath(address: StudioAddress): string {
  return `${hostedProductionPath(address.accountId, address.productionId)}/live/head`;
}

/** Who is on a production's stages. One small record per production, outside its state. */
export function studioPresencePath(address: StudioAddress): string {
  return `studioPresence/${createHash("sha256").update(`${address.accountId}\n${address.productionId}`).digest("hex")}`;
}

const PRODUCTION_PATH = /^hostedAccounts\/([A-Za-z0-9_-]+)\/productions\/([A-Za-z0-9_-]+)(?:\/(.+))?$/;

function decodeKey(key: string): string | null {
  const text = Buffer.from(key, "base64url").toString("utf8");
  return Buffer.from(text, "utf8").toString("base64url") === key ? text : null;
}

function patternMatches(pattern: string, artifactId: string): boolean {
  const pieces = pattern.split("/");
  const value = artifactId.split("/");
  return pieces.length === value.length && pieces.every((part, index) => part === "*" || part === value[index]);
}

function isStage(value: string): value is StageId {
  return Object.hasOwn(loadStudioStageRegistry().byId, value);
}

export interface StudioLiveTouch {
  readonly production: StudioAddress;
  readonly stages: "all" | readonly StageId[];
  readonly kind: StudioLiveKind;
}

/**
 * What a write to `path` changes for the pages open on its production, or null when it changes none: a path outside a
 * production, the feed's own, and the production's internal bookkeeping (the act journal and the other scheduling records under
 * `studioWork/` that no page reads; `studioWork/resumeHold`, which a page shows as paused, is not among them). A path the
 * table does not know touches every stage, so an unforeseen record still prompts a page to read again.
 */
export function studioLiveTouchOf(path: string): StudioLiveTouch | null {
  const match = PRODUCTION_PATH.exec(path);
  if (match === null) return null;
  const accountId = decodeKey(match[1]!);
  const productionId = decodeKey(match[2]!);
  if (accountId === null || productionId === null) return null;
  const production = { accountId, productionId };
  const [head = "", second = ""] = (match[3] ?? "").split("/");
  const registry = loadStudioStageRegistry();
  const named = (kind: StudioLiveKind): StudioLiveTouch => ({ production, stages: isStage(second) ? [second] : "all", kind });
  switch (head) {
    case "live": return null;
    case "studioWork": return second === "resumeHold" ? { production, stages: "all", kind: "work" } : null;
    case "artifacts": {
      const artifactId = decodeKey(second);
      const stages = artifactId === null ? [] : registry.inPhaseOrder
        .filter((stage) => stage.artifacts.primary === artifactId || stage.artifacts.patterns.some((pattern) => patternMatches(pattern, artifactId)))
        .map((stage) => stage.id);
      return { production, stages: stages.length === 0 ? "all" : stages, kind: "artifact" };
    }
    case "artifactIndex": {
      const stages = registry.inPhaseOrder.filter((stage) => stage.artifacts.patterns.some((pattern) => pattern.split("/")[0] === second)).map((stage) => stage.id);
      return { production, stages: stages.length === 0 ? "all" : stages, kind: "artifact" };
    }
    case "stageCalls": return named("call");
    case "stageNotes": return named("note");
    // Records whose path names the stage they belong to.
    case "studyRequests":
    case "agentCandidateHeads":
    case "agentReadHeads": return named("work");
    case "policy": return { production, stages: "all", kind: "team" };
    case "imported": return { production, stages: "all", kind: "import" };
    default: return { production, stages: "all", kind: "work" };
  }
}

function emptyHead(): StudioLiveHead {
  return { schemaVersion: 1, format: "studio-live-head-v1", seq: 0, evicted: { all: 0, stages: {} }, events: [] };
}

/** The ring, or an empty one for a production nothing has written to. A ring that is not valid is an error, never an empty one. */
export async function readStudioLiveHead(reader: Reader, address: StudioAddress): Promise<StudioLiveHead> {
  const value = await reader.get<unknown>(studioLiveHeadPath(address));
  if (value === null) return emptyHead();
  const result = validateStudioLiveHead(value);
  if (!result.valid) throw new Error("the live head is invalid");
  return result.value;
}

function timestampOf(ms: number): string {
  return new Date(ms).toISOString();
}

export interface StudioLiveClock {
  readonly clock: () => number;
}

/** One kind of change, or several, to the same stages. An empty list of stages means every stage. */
export interface StudioLiveChange {
  readonly stages: "all" | readonly StageId[];
  readonly kinds: readonly StudioLiveKind[];
}

function evictedAfter(positions: StudioLivePositions, dropped: readonly StudioLiveEvent[]): StudioLivePositions {
  let all = positions.all;
  const stages: Partial<Record<StageId, number>> = { ...positions.stages };
  for (const event of dropped) {
    if (event.stages === "all") all = Math.max(all, event.seq);
    else for (const stage of event.stages) stages[stage] = Math.max(stages[stage] ?? 0, event.seq);
  }
  return { all, stages };
}

/**
 * Appends one entry for each change, in one transaction, to the ring. Kinds that changed different stages are different
 * entries: an entry is shown to a person with only the stages they may see, so it may carry only kinds that all of those
 * stages changed. A lane whose records live outside the production's path calls this after its write.
 */
export async function bumpStudioLive(db: StateDatabase, address: StudioAddress,
  input: StudioLiveChange | readonly StudioLiveChange[], options: StudioLiveClock): Promise<void> {
  const changes: readonly StudioLiveChange[] = Array.isArray(input) ? input : [input as StudioLiveChange];
  const order = loadStudioStageRegistry().inPhaseOrder.map((stage) => stage.id);
  const entries = changes.map((change) => {
    const kinds = STUDIO_LIVE_KINDS.filter((kind) => change.kinds.includes(kind));
    if (kinds.length === 0) throw new Error("a live change names at least one kind");
    const stages = change.stages === "all" || change.stages.length === 0 ? "all" as const : order.filter((id) => change.stages.includes(id));
    return { stages, kinds };
  });
  if (entries.length === 0) return;
  const path = studioLiveHeadPath(address);
  await db.transaction(async (tx) => {
    const head = await readStudioLiveHead(tx, address);
    const at = timestampOf(options.clock());
    let seq = head.seq;
    const added = entries.map((entry): StudioLiveEvent => ({ seq: ++seq, at, stages: entry.stages, kinds: entry.kinds }));
    const all = [...head.events, ...added];
    const dropped = all.slice(0, Math.max(0, all.length - STUDIO_LIVE_RING));
    const next: StudioLiveHead = { schemaVersion: 1, format: "studio-live-head-v1", seq, evicted: evictedAfter(head.evicted, dropped), events: all.slice(dropped.length) };
    tx.set(path, next);
  });
}

/** The stages a person may see, or every stage. */
export type StudioLiveVisible = "all" | ReadonlySet<StageId>;

function concerns(event: StudioLiveEvent, visible: StudioLiveVisible): boolean {
  return visible === "all" || event.stages === "all" || event.stages.some((stage) => visible.has(stage));
}

/** An entry as a person who may see `visible` is told it: its stages cut to theirs, or null when none of them is. */
export function cutStudioLiveEvent(event: StudioLiveEvent, visible: StudioLiveVisible): StudioLiveEvent | null {
  if (visible === "all" || event.stages === "all") return event;
  const stages = event.stages.filter((stage) => visible.has(stage));
  return stages.length === 0 ? null : { ...event, stages };
}

function positionOf(positions: StudioLivePositions, visible: StudioLiveVisible): number {
  let position = positions.all;
  if (visible === "all") {
    for (const value of Object.values(positions.stages)) position = Math.max(position, value);
  } else {
    for (const stage of visible) position = Math.max(position, positions.stages[stage] ?? 0);
  }
  return position;
}

/** The position of the newest entry that concerns a person: the one their cursor stands at once they are told everything. */
export function studioLiveLastVisible(head: StudioLiveHead, visible: StudioLiveVisible): number {
  if (visible === "all") return head.seq;
  let last = positionOf(head.evicted, visible);
  for (const event of head.events) if (concerns(event, visible)) last = Math.max(last, event.seq);
  return last;
}

export interface StudioLiveRead {
  /** The entries that concern the person after their cursor, cut to their stages, oldest first. */
  readonly events: readonly StudioLiveEvent[];
  /** Where the person stands after them: the later of their cursor and the newest entry that concerns them. A write they may not see never moves it. */
  readonly position: number;
  /** An entry that concerns them was lost before they were told it, or their cursor is not one the log could have given: read the production afresh. */
  readonly reset: boolean;
}

/**
 * What a person who may see `visible` is told, after `after`. A null cursor is a page that has been told nothing: it stands at the
 * newest entry that concerns it and is sent none. Otherwise the answer depends only on the entries that concern the person: an
 * entry they may not see, however many, moves nothing here, and costs them a reset only if it pushed an entry they had not yet
 * been told out of the ring.
 */
export function studioLiveRead(head: StudioLiveHead, after: number | null, visible: StudioLiveVisible): StudioLiveRead {
  const last = studioLiveLastVisible(head, visible);
  if (after === null) return { events: [], position: last, reset: false };
  if (after > head.seq) return { events: [], position: last, reset: true };
  if (after >= last) return { events: [], position: after, reset: false };
  if (positionOf(head.evicted, visible) > after) return { events: [], position: last, reset: true };
  return {
    events: head.events.filter((event) => event.seq > after).flatMap((event) => cutStudioLiveEvent(event, visible) ?? []),
    position: last, reset: false,
  };
}

export async function readStudioLiveChanges(reader: Reader, address: StudioAddress, after: number | null, visible: StudioLiveVisible): Promise<StudioLiveRead> {
  return studioLiveRead(await readStudioLiveHead(reader, address), after, visible);
}

function presenceOf(value: unknown, address: StudioAddress): StudioPresence {
  const result = validateStudioPresence(value);
  return result.valid ? result.value : { schemaVersion: 1, format: "studio-presence-v1", productionId: address.productionId, viewers: [] };
}

/**
 * Says that `accountId` is on `stageId` (or on the production's front page, null) for the next 75 seconds. Entries that
 * ran out are dropped, and when more than 20 people are on it the ones whose time runs out first are dropped.
 */
export async function writeStudioPresence(db: StateDatabase, address: StudioAddress,
  input: { readonly accountId: string; readonly stageId: StageId | null }, options: StudioLiveClock): Promise<void> {
  const path = studioPresencePath(address);
  await db.transaction(async (tx) => {
    const now = options.clock();
    const present = presenceOf(await tx.get<unknown>(path), address);
    const kept = present.viewers.filter((viewer) => viewer.accountId !== input.accountId && Date.parse(viewer.until) > now);
    const viewers = [...kept, { accountId: input.accountId, stageId: input.stageId, until: timestampOf(now + STUDIO_PRESENCE_MS) }]
      .sort((a, b) => Date.parse(a.until) - Date.parse(b.until))
      .slice(-STUDIO_PRESENCE_LIMIT);
    tx.set(path, { schemaVersion: 1, format: "studio-presence-v1", productionId: address.productionId, viewers } satisfies StudioPresence);
  });
}

/** The people on the production's stages at `now`. A record that is not valid names nobody: presence is never worth a failed page. */
export async function readStudioPresence(reader: Reader, address: StudioAddress, now: number): Promise<readonly { readonly accountId: string; readonly stageId: StageId | null }[]> {
  const present = presenceOf(await reader.get<unknown>(studioPresencePath(address)), address);
  return present.viewers.filter((viewer) => Date.parse(viewer.until) > now).map((viewer) => ({ accountId: viewer.accountId, stageId: viewer.stageId }));
}

interface Touched {
  readonly address: StudioAddress;
  readonly kinds: Map<StudioLiveKind, { all: boolean; readonly stages: Set<StageId> }>;
}

function noteTouch(touched: Map<string, Touched>, path: string): void {
  const touch = studioLiveTouchOf(path);
  if (touch === null) return;
  const key = JSON.stringify([touch.production.accountId, touch.production.productionId]);
  let entry = touched.get(key);
  if (entry === undefined) {
    entry = { address: touch.production, kinds: new Map() };
    touched.set(key, entry);
  }
  let kind = entry.kinds.get(touch.kind);
  if (kind === undefined) {
    kind = { all: false, stages: new Set() };
    entry.kinds.set(touch.kind, kind);
  }
  if (touch.stages === "all") kind.all = true;
  else for (const stage of touch.stages) kind.stages.add(stage);
}

function recording(tx: StateTransaction, touched: Map<string, Touched>): StateTransaction {
  return {
    get: <T>(path: string) => tx.get<T>(path),
    create: <T>(path: string, value: T): void => { tx.create(path, value); noteTouch(touched, path); },
    set: <T>(path: string, value: T): void => { tx.set(path, value); noteTouch(touched, path); },
    delete: (path: string): void => { tx.delete(path); noteTouch(touched, path); },
  };
}

/** What one transaction changed in one production: each kind with its own stages, kinds that changed the same stages together. */
function changesOf(entry: Touched): readonly StudioLiveChange[] {
  const order = loadStudioStageRegistry().inPhaseOrder.map((stage) => stage.id);
  const groups = new Map<string, { readonly stages: "all" | readonly StageId[]; readonly kinds: StudioLiveKind[] }>();
  for (const kind of STUDIO_LIVE_KINDS) {
    const touched = entry.kinds.get(kind);
    if (touched === undefined) continue;
    const stages = touched.all || touched.stages.size === 0 ? "all" as const : order.filter((id) => touched.stages.has(id));
    const key = stages === "all" ? "all" : stages.join(",");
    const group = groups.get(key) ?? { stages, kinds: [] };
    group.kinds.push(kind);
    groups.set(key, group);
  }
  return [...groups.values()];
}

const BUMP_ATTEMPTS = 3;

async function bumpOrGiveUp(db: StateDatabase, entry: Touched, options: StudioLiveClock): Promise<void> {
  const changes = changesOf(entry);
  for (let attempt = 1; attempt <= BUMP_ATTEMPTS; attempt++) {
    try {
      await bumpStudioLive(db, entry.address, changes, options);
      return;
    } catch {
      if (attempt === BUMP_ATTEMPTS) {
        const path = hostedProductionPath(entry.address.accountId, entry.address.productionId);
        console.log(JSON.stringify({ event: "live_bump_failed", production: createHash("sha256").update(path).digest("hex").slice(0, 12) }));
      }
    }
  }
}

/**
 * Puts the feed around `db`. `get` and `listActions` pass through. A transaction that commits schedules entries for each
 * production it wrote to, naming the stages and kinds of the attempt that committed, and does not wait for them:
 * a page learning of a change late costs less than a write that waited. The entries go to the database underneath, so
 * they never record themselves. A database that already has the feed is returned as it is, so a store is wrapped once however
 * many layers are given it. The body a caller passes keeps its name when it reaches the store: a store, or a test that holds
 * one, tells transactions apart by it.
 */
export function withStudioLiveFeed(db: StateDatabase, options: StudioLiveClock): StudioLiveDatabase {
  if (WRAPPED.has(db)) return db as StudioLiveDatabase;
  const pending = new Set<Promise<void>>();
  const wrapped: StudioLiveDatabase = {
    inner: db,
    get: <T>(path: string) => db.get<T>(path),
    listActions: (accountKey, productionId) => db.listActions(accountKey, productionId),
    transaction: async <T>(body: (tx: StateTransaction) => Promise<T>): Promise<T> => {
      let touched = new Map<string, Touched>();
      const attempt = async (tx: StateTransaction): Promise<T> => {
        // The store may run the body again; only the attempt that commits is kept.
        touched = new Map();
        return body(recording(tx, touched));
      };
      Object.defineProperty(attempt, "name", { value: body.name, configurable: true });
      const result = await db.transaction(attempt);
      for (const entry of touched.values()) {
        const run: Promise<void> = bumpOrGiveUp(db, entry, options).finally(() => { pending.delete(run); });
        pending.add(run);
      }
      return result;
    },
    flushLive: async () => {
      while (pending.size > 0) await Promise.all([...pending]);
    },
  };
  WRAPPED.add(wrapped);
  return wrapped;
}
