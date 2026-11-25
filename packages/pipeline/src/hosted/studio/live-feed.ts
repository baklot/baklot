import { createHash } from "node:crypto";
import {
  STUDIO_LIVE_KINDS, STUDIO_LIVE_RING, STUDIO_PRESENCE_LIMIT, STUDIO_PRESENCE_MS,
  validateStudioLiveHead, validateStudioPresence,
  type StudioLiveEvent, type StudioLiveHead, type StudioLiveKind, type StudioPresence,
} from "../../../../core/src/studio/live.ts";
import { hostedProductionPath, type StateDatabase, type StateTransaction } from "../production-state.ts";
import type { StudioAddress } from "./controller-core.ts";
import type { StageId } from "./stage-calls.ts";
import { loadStudioStageRegistry } from "./stage-registry.ts";

export type { StudioLiveEvent, StudioLiveKind };

/**
 * The change log a production keeps for the pages open on it (L-K 4.2). Every write a studio process makes to a
 * production's records leaves one entry in a ring of the last 100 at `<production>/live/head`; a page reads the ring
 * to learn that something it shows may have changed, never what changed. Nothing here is read by the engine or enters a
 * digest, and an entry carries no record content, only the stages and kinds of what was written.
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
 * What a write to `path` changes for the pages open on its production, or null when it changes none (a path outside a
 * production, or the feed's own). A path the table does not know touches every stage, so an unforeseen record still
 * prompts a page to read again.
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
  switch (head) {
    case "live": return null;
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
    case "stageCalls": return { production, stages: isStage(second) ? [second] : "all", kind: "call" };
    case "stageNotes": return { production, stages: isStage(second) ? [second] : "all", kind: "note" };
    case "policy": return { production, stages: "all", kind: "team" };
    case "imported": return { production, stages: "all", kind: "import" };
    default: return { production, stages: "all", kind: "work" };
  }
}

function emptyHead(): StudioLiveHead {
  return { schemaVersion: 1, format: "studio-live-head-v1", seq: 0, events: [] };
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

/**
 * Appends one entry to the ring. A lane whose records live outside the production's path calls this after its write.
 * `stages` that is empty means every stage.
 */
export async function bumpStudioLive(db: StateDatabase, address: StudioAddress,
  input: { readonly stages: "all" | readonly StageId[]; readonly kinds: readonly StudioLiveKind[] }, options: StudioLiveClock): Promise<void> {
  const kinds = STUDIO_LIVE_KINDS.filter((kind) => input.kinds.includes(kind));
  if (kinds.length === 0) throw new Error("a live change names at least one kind");
  const stages = input.stages === "all" || input.stages.length === 0
    ? "all" as const
    : loadStudioStageRegistry().inPhaseOrder.map((stage) => stage.id).filter((id) => input.stages.includes(id));
  const path = studioLiveHeadPath(address);
  await db.transaction(async (tx) => {
    const head = await readStudioLiveHead(tx, address);
    const seq = head.seq + 1;
    const event: StudioLiveEvent = { seq, at: timestampOf(options.clock()), stages, kinds };
    const next: StudioLiveHead = { schemaVersion: 1, format: "studio-live-head-v1", seq, events: [...head.events, event].slice(-STUDIO_LIVE_RING) };
    tx.set(path, next);
  });
}

export interface StudioLiveChangesRead {
  readonly seq: number;
  readonly events: readonly StudioLiveEvent[];
  readonly reset: boolean;
}

/**
 * What came after `after`: the entries after it when the ring still holds the one next to it (or when nothing came), and
 * otherwise a reset with no entries, which tells the page to read the production afresh.
 */
export function studioLiveChangesFrom(head: StudioLiveHead, after: number): StudioLiveChangesRead {
  if (after === head.seq) return { seq: head.seq, events: [], reset: false };
  const first = head.events[0];
  if (after < head.seq && first !== undefined && first.seq <= after + 1) {
    return { seq: head.seq, events: head.events.filter((event) => event.seq > after), reset: false };
  }
  return { seq: head.seq, events: [], reset: true };
}

export async function readStudioLiveChanges(reader: Reader, address: StudioAddress, after: number): Promise<StudioLiveChangesRead> {
  return studioLiveChangesFrom(await readStudioLiveHead(reader, address), after);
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
  all: boolean;
  readonly stages: Set<StageId>;
  readonly kinds: Set<StudioLiveKind>;
}

function noteTouch(touched: Map<string, Touched>, path: string): void {
  const touch = studioLiveTouchOf(path);
  if (touch === null) return;
  const key = JSON.stringify([touch.production.accountId, touch.production.productionId]);
  let entry = touched.get(key);
  if (entry === undefined) {
    entry = { address: touch.production, all: false, stages: new Set(), kinds: new Set() };
    touched.set(key, entry);
  }
  if (touch.stages === "all") entry.all = true;
  else for (const stage of touch.stages) entry.stages.add(stage);
  entry.kinds.add(touch.kind);
}

function recording(tx: StateTransaction, touched: Map<string, Touched>): StateTransaction {
  return {
    get: <T>(path: string) => tx.get<T>(path),
    create: <T>(path: string, value: T): void => { tx.create(path, value); noteTouch(touched, path); },
    set: <T>(path: string, value: T): void => { tx.set(path, value); noteTouch(touched, path); },
    delete: (path: string): void => { tx.delete(path); noteTouch(touched, path); },
  };
}

const BUMP_ATTEMPTS = 3;

async function bumpOrGiveUp(db: StateDatabase, entry: Touched, options: StudioLiveClock): Promise<void> {
  const stages = entry.all ? "all" as const : [...entry.stages];
  for (let attempt = 1; attempt <= BUMP_ATTEMPTS; attempt++) {
    try {
      await bumpStudioLive(db, entry.address, { stages, kinds: [...entry.kinds] }, options);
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
 * Puts the feed around `db`. `get` and `listActions` pass through. A transaction that commits schedules one entry per
 * production it wrote to, naming the union of the stages and kinds of the attempt that committed, and does not wait for it:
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
