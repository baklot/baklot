import { createHash } from "node:crypto";
import { readOperationLedger } from "../operation-ledger.ts";
import { hostedOperationPath, type ProviderOperation } from "../operation-state.ts";
import { hostedAccountKey, StateConflict, type StateDatabase, type StateTransaction } from "../production-state.ts";
import { assertStateMutationBudget } from "../state-values.ts";
import type { StudioAddress } from "./controller-core.ts";

export interface StudioOpenWorkEntry extends StudioAddress {
 readonly sinceMs: number;
 readonly revision: number;
}

export interface StudioOpenWorkIndex {
 readonly format: "studio-open-work-v1";
 readonly entries: Readonly<Record<string, StudioOpenWorkEntry>>;
}

const INDEX_PATH = "studioOpenWork/index";
const OPEN_STATES: Readonly<Partial<Record<ProviderOperation["state"], true>>> = { reserved: true, dispatching: true, acknowledged: true, result_ready: true, unknown: true };

function workKey(address: StudioAddress): string {
 if (!address.productionId || Buffer.byteLength(address.productionId, "utf8") > 500) throw new StateConflict("invalid open work production");
 return `${hostedAccountKey(address.accountId)}:${address.productionId}`;
}

function memberPath(key: string, collection: "entries" | "revisions"): string {
 return `${INDEX_PATH}/${collection}/${createHash("sha256").update(key).digest("hex")}`;
}

function checkedIndex(value: StudioOpenWorkIndex | null): StudioOpenWorkIndex {
 if (value === null) return { format: "studio-open-work-v1", entries: {} };
 if (value.format !== "studio-open-work-v1" || typeof value.entries !== "object" || value.entries === null || Array.isArray(value.entries)) throw new StateConflict("invalid open work index");
 for (const [key, entry] of Object.entries(value.entries)) {
  if (!entry || typeof entry.accountId !== "string" || typeof entry.productionId !== "string" || key !== workKey(entry) || !Number.isSafeInteger(entry.sinceMs) || entry.sinceMs < 0 || !Number.isSafeInteger(entry.revision) || entry.revision < 1) throw new StateConflict("invalid open work entry");
 }
 return value;
}

/** Called before any other write in the enqueue transaction. */
export async function markStudioOpenWork(tx: StateTransaction, address: StudioAddress, nowMs: number = Date.now()): Promise<void> {
 if (!Number.isSafeInteger(nowMs) || nowMs < 0) throw new StateConflict("invalid open work time");
 const key = workKey(address);
 const stored = await tx.get<StudioOpenWorkIndex>(INDEX_PATH);
 const previousRevision = await tx.get<{ revision: number }>(memberPath(key, "revisions"));
 const index = checkedIndex(stored);
 const previous = index.entries[key];
 if (previousRevision !== null && (!Number.isSafeInteger(previousRevision.revision) || previousRevision.revision < 1)) throw new StateConflict("invalid open work revision");
 const revision = Math.max(previous?.revision ?? 0, previousRevision?.revision ?? 0) + 1;
 if (!Number.isSafeInteger(revision)) throw new StateConflict("open work revision overflow");
 const entry: StudioOpenWorkEntry = { ...address, sinceMs: previous?.sinceMs ?? nowMs, revision };
 const next: StudioOpenWorkIndex = { format: "studio-open-work-v1", entries: { ...index.entries, [key]: entry } };
 assertStateMutationBudget([next, entry]);
 if (stored === null) tx.create(INDEX_PATH, next); else tx.set(INDEX_PATH, next);
 tx.set(memberPath(key, "entries"), entry);
 tx.set(memberPath(key, "revisions"), { revision });
}

/** The index is a discovery hint; every sweep checks the underlying actions and operations. */
export async function readStudioOpenWork(db: StateDatabase): Promise<readonly StudioOpenWorkEntry[]> {
 return Object.values(checkedIndex(await db.get<StudioOpenWorkIndex>(INDEX_PATH)).entries);
}

/** Remove only the unchanged entry after an outside-transaction check of all outstanding work. */
export async function clearStudioOpenWork(db: StateDatabase, address: StudioAddress): Promise<boolean> {
 const key = workKey(address);
 const before = checkedIndex(await db.get<StudioOpenWorkIndex>(INDEX_PATH)).entries[key];
 if (before === undefined) return false;
 if ((await db.listActions(hostedAccountKey(address.accountId), address.productionId)).some((action) => action.status === "pending" || action.status === "running")) return false;
 const ledger = await readOperationLedger(db, address.accountId, address.productionId);
 for (const item of ledger) {
  const operation = await db.get<ProviderOperation>(hostedOperationPath(address.accountId, item.operationId));
  if (operation === null || operation.productionId !== address.productionId) throw new StateConflict("open work ledger names a missing operation");
  if (OPEN_STATES[operation.state]) return false;
 }
 return db.transaction(async (tx) => {
  const stored = await tx.get<StudioOpenWorkIndex>(INDEX_PATH);
  const index = checkedIndex(stored);
  const current = index.entries[key];
  if (current === undefined || current.revision !== before.revision) return false;
  const entries = { ...index.entries };
  delete entries[key];
  if (Object.keys(entries).length === 0) tx.delete(INDEX_PATH);
  else tx.set(INDEX_PATH, { format: "studio-open-work-v1", entries } satisfies StudioOpenWorkIndex);
  tx.delete(memberPath(key, "entries"));
  return true;
 });
}
