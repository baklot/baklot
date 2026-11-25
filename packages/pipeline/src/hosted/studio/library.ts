import { hostedProductionPath, StateConflict, type Production, type StateDatabase, type StateTransaction } from "../production-state.ts";
import type { StudioAddress } from "./controller-core.ts";

export const STUDIO_LIBRARY_PRODUCTION_ID = "studio-library";
export const STUDIO_CHECKS_PRODUCTION_ID = "studio-checks";

export function studioLibraryAddress(accountId: string): StudioAddress {
 return { accountId, productionId: STUDIO_LIBRARY_PRODUCTION_ID };
}
export function studioChecksAddress(accountId: string): StudioAddress {
 return { accountId, productionId: STUDIO_CHECKS_PRODUCTION_ID };
}
export function isStudioLibrary(production: Production | null): boolean {
 const state = production?.state;
 return production?.id === STUDIO_LIBRARY_PRODUCTION_ID && typeof state === "object" && state !== null && !Array.isArray(state) && state["format"] === "studio-library-v1";
}
export function isStudioChecks(production: Production | null): boolean {
 const state = production?.state;
 return production?.id === STUDIO_CHECKS_PRODUCTION_ID && typeof state === "object" && state !== null && !Array.isArray(state) && state["format"] === "studio-checks-v1";
}

/** The caller must have read and fenced the absent reserved address before the transaction's first write. */
export function createStudioLibraryInTransaction(tx: Pick<StateTransaction, "create">, accountId: string, now: number): void {
 const address = studioLibraryAddress(accountId);
 tx.create(hostedProductionPath(accountId, address.productionId), {
  id: address.productionId, revision: 0, status: "active", state: { format: "studio-library-v1" }, updatedAtMs: now,
 } satisfies Production);
}
async function ensureAddress(db: StateDatabase, address: StudioAddress, format: "studio-library-v1" | "studio-checks-v1", guard?: (tx: StateTransaction) => Promise<void>): Promise<void> {
 const path = hostedProductionPath(address.accountId, address.productionId);
 await db.transaction(async (tx) => {
  const current = await tx.get<Production>(path);
  // The guard reads, so it runs before the first write, whether or not the address needs creating.
  if (guard !== undefined) await guard(tx);
  if (current !== null) {
   if (format === "studio-library-v1" ? !isStudioLibrary(current) : !isStudioChecks(current)) throw new StateConflict("reserved studio address is occupied");
   return;
  }
  if (format === "studio-library-v1") createStudioLibraryInTransaction(tx, address.accountId, Date.now());
  else tx.create(path, { id: address.productionId, revision: 0, status: "active", state: { format }, updatedAtMs: Date.now() } satisfies Production);
 });
}
/** Creates the account's library when it has none. A guard, when given, runs in the same transaction and refuses the creation by throwing. */
export function ensureStudioLibrary(db: StateDatabase, accountId: string, guard?: (tx: StateTransaction) => Promise<void>): Promise<void> {
 return ensureAddress(db, studioLibraryAddress(accountId), "studio-library-v1", guard);
}
export function ensureStudioChecks(db: StateDatabase, accountId: string): Promise<void> {
 return ensureAddress(db, studioChecksAddress(accountId), "studio-checks-v1");
}
