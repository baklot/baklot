import type { StateDatabase, StateTransaction } from "../../../packages/pipeline/src/hosted/production-state.ts";
import { isStudioLiveRecord, readStudioLiveHead, studioLiveTouchOf } from "../../../packages/pipeline/src/hosted/studio/live-feed.ts";
import type { StudioAddress } from "../../../packages/pipeline/src/hosted/studio/controller-core.ts";

export interface CommittedWrite {
  readonly op: "create" | "set" | "delete";
  readonly path: string;
  readonly value?: unknown;
}

export interface WriteLog {
  /** Every transaction that committed, in order, with what it wrote. A body the store ran again counts once: its last run. */
  transactions(): readonly (readonly CommittedWrite[])[];
}

/**
 * Records what each committed transaction of `db` wrote. The database is patched in place, so it stays the instance it was (a
 * store a stack tests with `instanceof`). Put it under the live feed: the feed's own writes are recorded too, and a reader
 * leaves them out with `isStudioLiveRecord`.
 */
export function logCommittedWrites<T extends StateDatabase>(db: T): { readonly db: T; readonly log: WriteLog } {
  const committed: (readonly CommittedWrite[])[] = [];
  const original = db.transaction.bind(db);
  Object.defineProperty(db, "transaction", {
    configurable: true,
    value: async <R>(body: (tx: StateTransaction) => Promise<R>): Promise<R> => {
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
      if (writes.length > 0) committed.push(writes);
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

/** The transactions of the log from `from` on that wrote a record the predicate names. */
export function writtenSince(log: WriteLog, from: number, named: (write: CommittedWrite) => boolean): readonly (readonly CommittedWrite[])[] {
  return log.transactions().slice(from).filter((writes) => writes.some(named));
}

/**
 * What the feed owes the pages for the transactions from `from` on, against what it holds after `afterSeq`: each expected entry,
 * counted, must be there. Returns the entries still missing, empty when every write reached the feed.
 */
export async function missingLiveEntries(db: StateDatabase, address: StudioAddress, log: WriteLog, from: number, afterSeq: number): Promise<readonly string[]> {
  const head = await readStudioLiveHead(db, address);
  const held = new Map<string, number>();
  for (const event of head.events) if (event.seq > afterSeq) held.set(liveSignature(event), (held.get(liveSignature(event)) ?? 0) + 1);
  const missing: string[] = [];
  for (const writes of log.transactions().slice(from)) {
    for (const signature of expectedLiveEntries(writes, address)) {
      const left = held.get(signature) ?? 0;
      if (left > 0) held.set(signature, left - 1);
      else missing.push(signature);
    }
  }
  return missing;
}
