import type { Action, StateDatabase, StateTransaction } from "../production-state.ts";
import { canonicalStateJson } from "../state-values.ts";
import { studioGrantedMediaFrom } from "./media-store.ts";
import type { StudioMediaStore, StudioStoredMedia } from "./media-ports.ts";
import { StudioStageCallRefused } from "./stage-calls.ts";
import type { StudioAddress } from "./controller-core.ts";
import { studioDigest, type StudioRuntime } from "./contract.ts";

export interface StudioMediaRead {
 readonly address: StudioAddress;
 readonly digest: string;
 readonly facts: string;
}

export interface StudioActionQuery {
 readonly accountKey: string;
 readonly productionId: string | null;
 readonly facts: string;
}

export interface StudioMediaPresence {
 readonly present: boolean;
 readonly defined: boolean;
}

export interface StudioReadFence {
 readonly reads: ReadonlyMap<string, string>;
 readonly actionQueries: readonly StudioActionQuery[];
 readonly mediaReads: readonly StudioMediaRead[];
 readonly mediaPresence: StudioMediaPresence | null;
 readonly consistent: boolean;
 readonly unpinned: boolean;
}

export interface StudioReadRecorder {
 readonly db: StateDatabase;
 fence(): StudioReadFence;
 recordMedia(address: StudioAddress, digest: string, value: StudioStoredMedia | null): void;
 recordMediaPresence(value: StudioMediaPresence): void;
 markUnpinned(): void;
}

/** Records every mutable document read while constructing a release admission. */
export function recordStudioReads(db: StateDatabase, _address: StudioAddress): StudioReadRecorder {
 const reads = new Map<string, string>();
 const actionQueries = new Map<string, StudioActionQuery>();
 const mediaReads = new Map<string, StudioMediaRead>();
 let mediaPresence: StudioMediaPresence | null = null;
 let unpinned = false;
 let consistent = true;
 const record = (path: string, value: unknown) => {
  if (path.includes("/revisions/") || path.includes("/stateValues/")) return;
  const encoded = canonicalStateJson(value);
  const previous = reads.get(path);
  if (previous === undefined) reads.set(path, encoded);
  else if (previous !== encoded) consistent = false;
 };
 const recorded: StateDatabase = {
  async get<T>(path: string): Promise<T | null> {
   const value = await db.get<T>(path);
   record(path, value);
   return value;
  },
  transaction: (body) => db.transaction((tx) => body({
   ...tx,
   async get<T>(path: string): Promise<T | null> {
    const value = await tx.get<T>(path);
    record(path, value);
    return value;
   },
  })),
  async listActions(accountKey, productionId) {
   const actions = await db.listActions(accountKey, productionId);
   const key = canonicalStateJson({ accountKey, productionId: productionId ?? null });
   const facts = actionListDigest(actions);
   const previous = actionQueries.get(key);
   if (previous === undefined) actionQueries.set(key, { accountKey, productionId: productionId ?? null, facts });
   else if (previous.facts !== facts) consistent = false;
   for (const action of actions) record(`hostedAccounts/${accountKey}/actions/${Buffer.from(action.id, "utf8").toString("base64url")}`, action);
   return actions;
  },
 };
 return {
  db: recorded,
  fence: () => ({ reads: new Map(reads), actionQueries: [...actionQueries.values()], mediaReads: [...mediaReads.values()], mediaPresence, consistent, unpinned }),
  recordMedia(address, digest, value) {
   const key = canonicalStateJson({ address, digest });
   const facts = studioDigest(value);
   const previous = mediaReads.get(key);
   if (previous === undefined) mediaReads.set(key, { address: { ...address }, digest, facts });
   else if (previous.facts !== facts) consistent = false;
  },
  recordMediaPresence(value) {
   if (mediaPresence === null) mediaPresence = value;
   else if (mediaPresence.present !== value.present || mediaPresence.defined !== value.defined) consistent = false;
  },
  markUnpinned() { unpinned = true; },
 };
}

function actionListDigest(actions: readonly Action[]): string {
 return studioDigest([...actions].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** A runtime read outside the supported recorder cannot authorize a release. */
function unpinned(recorder: StudioReadRecorder): never {
 recorder.markUnpinned();
 throw new StudioStageCallRefused("not_ready", "The studio could not verify a release prerequisite.");
}

/**
 * Record each stat's facts and replay its database lookup. The shipped store's mutable inputs are artifact metadata,
 * the production grant, and, for inherited media, placement and layer grants. Other stores are compared by their own facts.
 */
export function recordStudioMediaStore(recorder: StudioReadRecorder, store: StudioMediaStore): StudioMediaStore {
 const stat: StudioMediaStore["stat"] = async (address, digest) => {
  const actual = await store.stat(address, digest);
  await recorder.db.transaction((tx) => studioGrantedMediaFrom(tx, address, digest, true));
  recorder.recordMedia(address, digest, actual);
  return actual;
 };
 return new Proxy(store, {
  get(_target, property) {
   if (property === "stat") return stat;
   return unpinned(recorder);
  },
  has(target, property) {
   if (property === "stat") return Reflect.has(target, property);
   return unpinned(recorder);
  },
  ownKeys() { return unpinned(recorder); },
  getOwnPropertyDescriptor() { return unpinned(recorder); },
 });
}

/** Allow database reads and media stat; refuse every other runtime port the recorder cannot pin. */
export function recordStudioRuntime(rt: StudioRuntime, recorder: StudioReadRecorder): StudioRuntime {
 const at = (rt.clock ?? Date.now)();
 // StateTransaction cannot re-query an action collection, so a query's membership cannot be fenced atomically.
 const db = new Proxy(recorder.db, {
  get(target, property, receiver) {
   if (property === "get" || property === "transaction") return Reflect.get(target, property, receiver);
   if (property === "listActions") return async () => unpinned(recorder);
   return unpinned(recorder);
  },
  has(target, property) {
   if (property === "get" || property === "transaction" || property === "listActions") return Reflect.has(target, property);
   return unpinned(recorder);
  },
  ownKeys() { return unpinned(recorder); },
  getOwnPropertyDescriptor() { return unpinned(recorder); },
 });
 const originalMedia = rt.media;
 const presence = { present: "media" in rt, defined: originalMedia !== undefined };
 const store = originalMedia === undefined ? undefined : recordStudioMediaStore(recorder, originalMedia.store);
 const media = originalMedia === undefined ? undefined : new Proxy(originalMedia, {
  get(_target, property) {
   if (property === "store") return store;
   return unpinned(recorder);
  },
  has(target, property) {
   if (property === "store") return Reflect.has(target, property);
   return unpinned(recorder);
  },
  ownKeys() { return unpinned(recorder); },
  getOwnPropertyDescriptor() { return unpinned(recorder); },
 });
 return new Proxy(rt, {
  get(_target, property) {
   if (property === "db") return db;
   if (property === "media") { recorder.recordMediaPresence(presence); return media; }
   if (property === "clock") return () => at;
   return unpinned(recorder);
  },
  has(target, property) {
   if (property === "media") { recorder.recordMediaPresence(presence); return presence.present; }
   if (property === "db" || property === "clock") return Reflect.has(target, property);
   return unpinned(recorder);
  },
  ownKeys() { return unpinned(recorder); },
  getOwnPropertyDescriptor() { return unpinned(recorder); },
 });
}

/** Recheck database reads, action queries and external stats before entering the decision transaction. */
export async function studioReadFenceHolds(reader: Pick<StateTransaction, "get">, fence: StudioReadFence,
 options: { readonly database?: Pick<StateDatabase, "listActions">; readonly media?: Pick<StudioMediaStore, "stat">; readonly mediaPresence?: StudioMediaPresence; readonly phase?: "database" | "external" } = {}): Promise<boolean> {
 if (!fence.consistent || fence.unpinned) return false;
 if (options.phase !== "external") {
  const values = await Promise.all([...fence.reads].map(async ([path, expected]) => canonicalStateJson(await reader.get(path)) === expected));
  if (!values.every(Boolean)) return false;
 }
 if (options.phase === "database") return true;
 if (fence.mediaPresence !== null && (options.mediaPresence === undefined
  || options.mediaPresence.present !== fence.mediaPresence.present || options.mediaPresence.defined !== fence.mediaPresence.defined)) return false;
 if (fence.actionQueries.length > 0 && options.database === undefined) return false;
 if (fence.mediaReads.length > 0 && options.media === undefined) return false;
 try {
  for (const query of fence.actionQueries) {
   if (actionListDigest(await options.database!.listActions(query.accountKey, query.productionId ?? undefined)) !== query.facts) return false;
  }
  for (const item of fence.mediaReads) if (studioDigest(await options.media!.stat(item.address, item.digest)) !== item.facts) return false;
  return true;
 } catch {
  return false;
 }
}
