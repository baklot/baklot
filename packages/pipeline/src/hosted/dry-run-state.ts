import { decodeFirestoreDocument, encodeFirestoreDocument } from "./firestore-codec.ts";
import type { Action, StateDatabase, StateTransaction } from "./production-state.ts";
import { assertOutsideStateTransaction } from "./state-transaction-guard.ts";

/** A sequential, copy-on-read rehearsal. Each document is pinned on first read, not to a cross-document snapshot. */
export class DryRunStateDatabase implements StateDatabase {
 private readonly values = new Map<string, unknown>();
 private readonly written = new Set<string>();
 constructor(private readonly base: StateDatabase) { }

 async get<T>(path: string): Promise<T | null> {
  assertOutsideStateTransaction();
  if (!this.values.has(path)) this.values.set(path, await this.base.get(path));
  return structuredClone(this.values.get(path)) as T | null;
 }

 async transaction<T>(body: (tx: StateTransaction) => Promise<T>): Promise<T> {
  assertOutsideStateTransaction();
  const committed = await this.base.transaction(async (baseTx) => {
   const reads = new Map<string, unknown>();
   const staged = new Map<string, { value: unknown; create: boolean; remove: boolean }>();
   let wrote = false;
   const read = async <V>(path: string): Promise<V | null> => {
    if (wrote) throw new Error("Firestore transactions require all reads before writes");
    if (this.values.has(path)) return structuredClone(this.values.get(path)) as V | null;
    if (!reads.has(path)) reads.set(path, await baseTx.get(path));
    return structuredClone(reads.get(path)) as V | null;
   };
   const tx: StateTransaction = {
    get: read,
    create: (path, value) => {
     if (staged.has(path) || (this.values.has(path) && this.values.get(path) !== null) || (reads.has(path) && reads.get(path) !== null)) throw new Error("document already exists");
     const checked = decodeFirestoreDocument(encodeFirestoreDocument(value));
     wrote = true;
     staged.set(path, { value: checked, create: true, remove: false });
    },
    set: (path, value) => {
     const checked = decodeFirestoreDocument(encodeFirestoreDocument(value));
     const create = staged.get(path)?.create ?? false;
     wrote = true;
     staged.set(path, { value: checked, create, remove: false });
    },
    delete: (path) => {
     const create = staged.get(path)?.create ?? false;
     wrote = true;
     staged.set(path, { value: null, create, remove: true });
    },
   };
   const result = await body(tx);
   for (const [path, item] of staged) {
    if (!item.create || this.values.has(path) || reads.has(path)) continue;
    const existing = await baseTx.get(path);
    reads.set(path, existing);
    if (existing !== null) throw new Error("document already exists");
   }
   return { result, reads: [...reads], staged: [...staged] };
  });
  for (const [path, value] of committed.reads) if (!this.values.has(path)) this.values.set(path, structuredClone(value));
  for (const [path, item] of committed.staged) { this.values.set(path, item.remove ? null : structuredClone(item.value)); this.written.add(path); }
  return committed.result;
 }

 async listActions(accountKey: string, productionId?: string): Promise<Action[]> {
  assertOutsideStateTransaction();
  if ([...this.written].some((path) => /^hostedAccounts\/[^/]+\/actions\//.test(path))) throw new Error("dry-run action listing cannot merge staged actions");
  return this.base.listActions(accountKey, productionId);
 }
}
