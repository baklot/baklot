import { createHash } from "node:crypto";
import { hostedAccountKey, StateConflict, type StateTransaction } from "../production-state.ts";
import { assertStateMutationBudget } from "../state-values.ts";

type StudioAddress = { readonly accountId: string; readonly productionId: string };

export interface StudioOpenWorkEntry extends StudioAddress {
 readonly sinceMs: number;
 readonly revision: number;
}
export interface StudioOpenWorkIndex {
 readonly format: "studio-open-work-v1";
 readonly entries: Readonly<Record<string, StudioOpenWorkEntry>>;
}
export const STUDIO_OPEN_WORK_INDEX_PATH = "studioOpenWork/index";

export function studioOpenWorkKey(address: StudioAddress): string {
 if (!address.productionId || Buffer.byteLength(address.productionId, "utf8") > 500) throw new StateConflict("invalid open work production");
 return `${hostedAccountKey(address.accountId)}:${address.productionId}`;
}
export function studioOpenWorkMemberPath(key: string, collection: "entries" | "revisions"): string {
 return `${STUDIO_OPEN_WORK_INDEX_PATH}/${collection}/${createHash("sha256").update(key).digest("hex")}`;
}
export function checkedStudioOpenWorkIndex(value: StudioOpenWorkIndex | null): StudioOpenWorkIndex {
 if (value === null) return { format: "studio-open-work-v1", entries: {} };
 if (value.format !== "studio-open-work-v1" || typeof value.entries !== "object" || value.entries === null || Array.isArray(value.entries)) throw new StateConflict("invalid open work index");
 for (const [key, entry] of Object.entries(value.entries)) {
  if (!entry || typeof entry.accountId !== "string" || typeof entry.productionId !== "string" || key !== studioOpenWorkKey(entry) || !Number.isSafeInteger(entry.sinceMs) || entry.sinceMs < 0 || !Number.isSafeInteger(entry.revision) || entry.revision < 1) throw new StateConflict("invalid open work entry");
 }
 return value;
}

/** Prepare one merged discovery-index write for all distinct productions. */
export async function prepareStudioOpenWorkBatch(tx: StateTransaction, addresses: readonly StudioAddress[], nowMs: number = Date.now()): Promise<(() => void) & { readonly documents: readonly unknown[] }> {
 if (!Number.isSafeInteger(nowMs) || nowMs < 0) throw new StateConflict("invalid open work time");
 const unique = new Map<string, StudioAddress>();
 for (const address of addresses) unique.set(studioOpenWorkKey(address), { accountId: address.accountId, productionId: address.productionId });
 if (unique.size === 0) return Object.assign(() => { }, { documents: [] as readonly unknown[] });
 const stored = await tx.get<StudioOpenWorkIndex>(STUDIO_OPEN_WORK_INDEX_PATH);
 const index = checkedStudioOpenWorkIndex(stored);
 const items = [...unique.entries()];
 const revisions = await Promise.all(items.map(([key]) => tx.get<{ revision: number }>(studioOpenWorkMemberPath(key, "revisions"))));
 const entries: Record<string, StudioOpenWorkEntry> = { ...index.entries };
 const writes = items.map(([key, address], position) => {
  const previousRevision = revisions[position];
  if (previousRevision !== null && previousRevision !== undefined && (!Number.isSafeInteger(previousRevision.revision) || previousRevision.revision < 1)) throw new StateConflict("invalid open work revision");
  const previous = index.entries[key];
  const revision = Math.max(previous?.revision ?? 0, previousRevision?.revision ?? 0) + 1;
  if (!Number.isSafeInteger(revision)) throw new StateConflict("open work revision overflow");
  const entry: StudioOpenWorkEntry = { ...address, sinceMs: previous?.sinceMs ?? nowMs, revision };
  entries[key] = entry;
  return { key, entry, revision: { revision } };
 });
 const next: StudioOpenWorkIndex = { format: "studio-open-work-v1", entries };
 const documents: readonly unknown[] = [next, ...writes.flatMap(({ entry, revision }) => [entry, revision])];
 assertStateMutationBudget(documents);
 return Object.assign(() => {
  if (stored === null) tx.create(STUDIO_OPEN_WORK_INDEX_PATH, next); else tx.set(STUDIO_OPEN_WORK_INDEX_PATH, next);
  for (const { key, entry, revision } of writes) {
   tx.set(studioOpenWorkMemberPath(key, "entries"), entry);
   tx.set(studioOpenWorkMemberPath(key, "revisions"), revision);
  }
 }, { documents });
}

/** Read the discovery index before writes; the returned closure performs only writes. */
export async function prepareStudioOpenWork(tx: StateTransaction, address: StudioAddress, nowMs: number = Date.now()): Promise<(() => void) & { readonly documents: readonly unknown[] }> {
 return prepareStudioOpenWorkBatch(tx, [address], nowMs);
}

export async function markStudioOpenWork(tx: StateTransaction, address: StudioAddress, nowMs: number = Date.now()): Promise<void> {
 const write = await prepareStudioOpenWork(tx, address, nowMs);
 write();
}
