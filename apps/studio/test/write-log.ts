import type { StateDatabase, StateTransaction } from "../../../packages/pipeline/src/hosted/production-state.ts";
import { isStudioLiveRecord, studioLiveHeadPath, studioLiveTouchOf } from "../../../packages/pipeline/src/hosted/studio/live-feed.ts";
import type { StudioAddress } from "../../../packages/pipeline/src/hosted/studio/controller-core.ts";

export interface CommittedWrite {
  readonly op: "create" | "set" | "delete";
  readonly path: string;
  readonly value?: unknown;
}

export interface LoggedTransaction {
  /** What the caller's tag named when the transaction ran: a transaction started under a job's call chain carries that job's tag. */
  readonly tag: string | null;
  readonly writes: readonly CommittedWrite[];
}

export interface WriteLog {
  /** Every transaction that committed, in order. A body the store ran again counts once: its last run. */
  transactions(): readonly LoggedTransaction[];
}

/**
 * Records what each committed transaction of `db` wrote, with the tag `tagOf` gives while it runs. The database is patched in place,
 * so it stays the instance it was (a store a stack tests with `instanceof`). Put it under the live feed: the feed's own writes are
 * recorded too, under the tag of the job whose write they follow.
 */
export function logCommittedWrites<T extends StateDatabase>(db: T, tagOf: () => string | null = () => null): { readonly db: T; readonly log: WriteLog } {
  const committed: LoggedTransaction[] = [];
  const original = db.transaction.bind(db);
  Object.defineProperty(db, "transaction", {
    configurable: true,
    value: async <R>(body: (tx: StateTransaction) => Promise<R>): Promise<R> => {
      const tag = tagOf();
      let writes: CommittedWrite[] = [];
      const attempt = async (tx: StateTransaction): Promise<R> => {
        writes = [];
        return body({
          get: <V>(path: string) => tx.get<V>(path),
          create: <V>(path: string, value: V): void => { tx.create(path, value); writes.push({ op: "create", path, value }); },
          set: <V>(path: string, value: V): void => { tx.set(path, value); writes.push({ op: "set", path, value }); },
          delete: (path: string): void => { tx.delete(path); writes.push({ op: "delete", path }); },
        });
      };
      Object.defineProperty(attempt, "name", { value: body.name, configurable: true });
      const result = await original(attempt);
      if (writes.length > 0) committed.push({ tag, writes });
      return result;
    },
  });
  return { db, log: { transactions: () => committed } };
}

/** The signature of a feed entry: who is told, and of what. Order inside it does not matter. */
export function liveSignature(entry: { readonly stages: unknown; readonly kinds: readonly string[] }): string {
  return JSON.stringify([entry.stages, [...entry.kinds].sort()]);
}

/**
 * The feed entries a committed transaction must leave, from what it wrote: one per group of kinds that changed the same stages.
 * A path the feed does not tell anyone about leaves none.
 */
export function expectedLiveEntries(writes: readonly CommittedWrite[], address: StudioAddress): readonly string[] {
  const groups = new Map<string, { readonly stages: unknown; readonly kinds: Set<string> }>();
  for (const write of writes) {
    if (isStudioLiveRecord(write.path)) continue;
    const touch = studioLiveTouchOf(write.path, write.value);
    if (touch === null || touch.production.accountId !== address.accountId || touch.production.productionId !== address.productionId) continue;
    const key = JSON.stringify(touch.stages);
    const group = groups.get(key) ?? { stages: touch.stages, kinds: new Set<string>() };
    group.kinds.add(touch.kind);
    groups.set(key, group);
  }
  return [...groups.values()].map((group) => liveSignature({ stages: group.stages, kinds: [...group.kinds] }));
}

/**
 * What the feed owes the pages for the transactions of the log, set against the entries the feed's own writes appended, counted per
 * signature. With a tag, only the transactions that ran under that tag are owed, and only the entries written by feed writes that ran
 * under it count: a write of another job cannot stand in for one of this job's. Returns the entries still missing, empty when every
 * write reached the feed.
 */
export function missingLiveEntries(log: WriteLog, address: StudioAddress, tag?: string): readonly string[] {
  const head = studioLiveHeadPath(address);
  const held = new Map<string, number>();
  let seq = 0;
  for (const transaction of log.transactions()) {
    const written = transaction.writes.find((write) => write.path === head && write.op !== "delete")?.value as { readonly seq: number; readonly events: readonly { readonly seq: number; readonly stages: unknown; readonly kinds: readonly string[] }[] } | undefined;
    if (written === undefined) continue;
    if (tag === undefined || transaction.tag === tag) {
      for (const event of written.events) if (event.seq > seq) held.set(liveSignature(event), (held.get(liveSignature(event)) ?? 0) + 1);
    }
    seq = Math.max(seq, written.seq);
  }
  const missing: string[] = [];
  for (const transaction of log.transactions()) {
    if (tag !== undefined && transaction.tag !== tag) continue;
    for (const signature of expectedLiveEntries(transaction.writes, address)) {
      const left = held.get(signature) ?? 0;
      if (left > 0) held.set(signature, left - 1);
      else missing.push(signature);
    }
  }
  return missing;
}

/** The writes of the log that the predicate names, one per transaction that made one. */
export function writesNamed(log: WriteLog, named: (write: CommittedWrite) => boolean, tag?: string): readonly CommittedWrite[] {
  return log.transactions().filter((transaction) => (tag === undefined || transaction.tag === tag) && transaction.writes.some(named)).map((transaction) => transaction.writes.find(named)!);
}
