import { createHash } from "node:crypto";
import { hostedAccountKey, StateConflict, type StateTransaction } from "../production-state.ts";
import { assertStateMutationBudget } from "../state-values.ts";

type StudioAddress = { readonly accountId: string; readonly productionId: string };

export interface StudioOpenWorkEntry extends StudioAddress {
 readonly sinceMs: number;
 readonly revision: number;
 /** Consecutive idle sweep passes of this production. Absent is zero, and any write to the entry starts the count again. */
 readonly idlePasses?: number;
}
export interface StudioOpenWorkIndex {
 readonly format: "studio-open-work-v1";
 readonly entries: Readonly<Record<string, StudioOpenWorkEntry>>;
}
export const STUDIO_OPEN_WORK_INDEX_PATH = "studioOpenWork/index";
/** After this many consecutive idle passes, an active study request no longer keeps its production in discovery. */
export const STUDIO_OPEN_WORK_IDLE_PASSES = 3;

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
  if (!entry || typeof entry.accountId !== "string" || typeof entry.productionId !== "string" || key !== studioOpenWorkKey(entry) || !Number.isSafeInteger(entry.sinceMs) || entry.sinceMs < 0 || !Number.isSafeInteger(entry.revision) || entry.revision < 1 || (entry.idlePasses !== undefined && (!Number.isSafeInteger(entry.idlePasses) || entry.idlePasses < 0))) throw new StateConflict("invalid open work entry");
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
  // The count is not carried over: a rewritten entry starts a new idle streak.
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

/**
 * One sweep pass's idle count for a production's discovery entry. An idle pass extends the streak up to the bound, and any other
 * pass resets it. Returns the count the pass leaves, or undefined when the entry moved since the pass read it: that write owns the
 * count, so this pass writes nothing.
 */
export async function prepareStudioOpenWorkPass(tx: StateTransaction, address: StudioAddress, pass: { readonly observedRevision: number; readonly idle: boolean }): Promise<(() => void) & { readonly documents: readonly unknown[]; readonly idlePasses: number | undefined }> {
 const key = studioOpenWorkKey(address);
 const index = checkedStudioOpenWorkIndex(await tx.get<StudioOpenWorkIndex>(STUDIO_OPEN_WORK_INDEX_PATH));
 const previous = index.entries[key];
 if (previous === undefined || previous.revision !== pass.observedRevision) return Object.assign(() => { }, { documents: [] as readonly unknown[], idlePasses: undefined });
 const streak = previous.idlePasses ?? 0;
 const idlePasses = pass.idle ? Math.min(streak + 1, STUDIO_OPEN_WORK_IDLE_PASSES) : 0;
 if (idlePasses === streak) return Object.assign(() => { }, { documents: [] as readonly unknown[], idlePasses: streak });
 const revision = previous.revision + 1;
 if (!Number.isSafeInteger(revision)) throw new StateConflict("open work revision overflow");
 const entry: StudioOpenWorkEntry = { accountId: previous.accountId, productionId: previous.productionId, sinceMs: previous.sinceMs, revision, ...(idlePasses === 0 ? {} : { idlePasses }) };
 const next: StudioOpenWorkIndex = { format: "studio-open-work-v1", entries: { ...index.entries, [key]: entry } };
 const revisionDocument = { revision };
 assertStateMutationBudget([next, entry, revisionDocument]);
 return Object.assign(() => {
  tx.set(STUDIO_OPEN_WORK_INDEX_PATH, next);
  tx.set(studioOpenWorkMemberPath(key, "entries"), entry);
  tx.set(studioOpenWorkMemberPath(key, "revisions"), revisionDocument);
 }, { documents: [next, entry, revisionDocument] as readonly unknown[], idlePasses });
}

/** Read the discovery index before writes; the returned closure performs only writes. */
export async function prepareStudioOpenWork(tx: StateTransaction, address: StudioAddress, nowMs: number = Date.now()): Promise<(() => void) & { readonly documents: readonly unknown[] }> {
 return prepareStudioOpenWorkBatch(tx, [address], nowMs);
}

export async function markStudioOpenWork(tx: StateTransaction, address: StudioAddress, nowMs: number = Date.now()): Promise<void> {
 const write = await prepareStudioOpenWork(tx, address, nowMs);
 write();
}
