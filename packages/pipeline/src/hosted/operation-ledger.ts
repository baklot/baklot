import { studioProjectIdSchema } from "../../../core/src/studio/asset-ref.ts";
import type { Reservation } from "./budget-state.ts";
import { validateOperationAccounting } from "./operation-accounting.ts";
import { hostedProductionPath, StateConflict, type StateDatabase, type StateTransaction } from "./production-state.ts";

/** A project attribution for new work, or a legacy client/series layer retained in history. */
export interface OperationLedgerLayer {
 readonly kind: "project" | "client" | "series";
 readonly id: string;
}

function validLayer(layer: unknown): layer is OperationLedgerLayer {
 if (typeof layer !== "object" || layer === null || Array.isArray(layer)) return false;
 const value = layer as Record<string, unknown>;
 if (value.kind === "project") return Object.keys(value).every((key) => key === "kind" || key === "id") && studioProjectIdSchema.safeParse(value.id).success;
 return (value.kind === "client" || value.kind === "series") && typeof value.id === "string" && /^[A-Za-z0-9][A-Za-z0-9._~-]{0,199}$/.test(value.id);
}

export interface OperationLedgerEntry {
 readonly operationId: string;
 readonly actionId: string;
 readonly operationClass: string;
 readonly stationId: string | null;
 readonly createdAtMs: number;
 /** Absent on older entries; null on production work. */
 readonly scope?: OperationLedgerLayer | null;
}

export interface OperationLedgerHead {
 readonly format: "studio-operation-ledger-v1";
 readonly count: number;
 readonly pageSize: 500;
}

export interface OperationLedgerPage {
 readonly format: "studio-operation-ledger-page-v1";
 readonly page: number;
 readonly entries: readonly OperationLedgerEntry[];
}

const PAGE_SIZE = 500;
export function operationLedgerHeadPath(accountId: string, productionId: string): string {
 return `${hostedProductionPath(accountId, productionId)}/operationLedger/head`;
}
export function operationLedgerPagePath(accountId: string, productionId: string, page: number): string {
 if (!Number.isSafeInteger(page) || page < 0) throw new StateConflict("invalid ledger page");
 return `${hostedProductionPath(accountId, productionId)}/operationLedger/page-${page}`;
}
function memberPath(accountId: string, productionId: string, operationId: string): string {
 return `${operationLedgerHeadPath(accountId, productionId)}/members/${Buffer.from(operationId).toString("base64url")}`;
}
function validEntry(entry: OperationLedgerEntry): boolean {
 return !!entry && typeof entry.operationId === "string" && entry.operationId.length > 0 && Buffer.byteLength(entry.operationId) <= 500 &&
  typeof entry.actionId === "string" && entry.actionId.length > 0 && typeof entry.operationClass === "string" && entry.operationClass.length > 0 &&
  (entry.stationId === null || (typeof entry.stationId === "string" && entry.stationId.length > 0)) &&
  Number.isSafeInteger(entry.createdAtMs) && entry.createdAtMs >= 0 &&
  (entry.scope === undefined || entry.scope === null || validLayer(entry.scope));
}
function validHead(head: OperationLedgerHead): boolean {
 return head.format === "studio-operation-ledger-v1" && head.pageSize === PAGE_SIZE && Number.isSafeInteger(head.count) && head.count >= 0;
}
function validPage(page: OperationLedgerPage | null, index: number, minimum: number): page is OperationLedgerPage {
 return page !== null && page.format === "studio-operation-ledger-page-v1" && page.page === index && Array.isArray(page.entries) &&
  page.entries.length >= minimum && page.entries.length <= PAGE_SIZE && page.entries.every(validEntry);
}

/** Prepare the reads before any transaction write. Commit after the caller's other reads have finished. */
export async function appendOperationLedgerEntry(tx: StateTransaction, accountId: string, productionId: string, entry: OperationLedgerEntry): Promise<{ readonly appended: boolean; commit(): void }> {
 if (!validEntry(entry)) throw new StateConflict("invalid operation ledger entry");
 const headPath = operationLedgerHeadPath(accountId, productionId);
 const head = await tx.get<OperationLedgerHead>(headPath);
 const member = await tx.get<OperationLedgerEntry>(memberPath(accountId, productionId, entry.operationId));
 if (head !== null && !validHead(head)) throw new StateConflict("invalid operation ledger head");
 if (member !== null) {
  if (head === null || head.count === 0) throw new StateConflict("operation ledger head missing for member");
  if (member.operationId !== entry.operationId || member.actionId !== entry.actionId || member.operationClass !== entry.operationClass || member.stationId !== entry.stationId || member.createdAtMs !== entry.createdAtMs || member.scope?.kind !== entry.scope?.kind || member.scope?.id !== entry.scope?.id) throw new StateConflict("operation ledger membership conflict");
  return { appended: false, commit() {} };
 }
 const count = head?.count ?? 0;
 if (!Number.isSafeInteger(count + 1)) throw new StateConflict("operation ledger overflow");
 const index = Math.floor(count / PAGE_SIZE);
 const previousIndex = count === 0 ? null : Math.floor((count - 1) / PAGE_SIZE);
 const previous = previousIndex === null ? null : await tx.get<OperationLedgerPage>(operationLedgerPagePath(accountId, productionId, previousIndex));
 if (previousIndex !== null && (!validPage(previous, previousIndex, ((count - 1) % PAGE_SIZE) + 1) || previous.entries.length !== ((count - 1) % PAGE_SIZE) + 1)) throw new StateConflict("operation ledger page missing or invalid");
 const target = index === previousIndex ? previous : await tx.get<OperationLedgerPage>(operationLedgerPagePath(accountId, productionId, index));
 if (index !== previousIndex && target !== null) throw new StateConflict("operation ledger page already exists");
 const page: OperationLedgerPage = { format: "studio-operation-ledger-page-v1", page: index, entries: [...(target?.entries ?? []), entry] };
 const nextHead: OperationLedgerHead = { format: "studio-operation-ledger-v1", count: count + 1, pageSize: PAGE_SIZE };
 return { appended: true, commit() {
  if (head === null) tx.create(headPath, nextHead); else tx.set(headPath, nextHead);
  const pagePath = operationLedgerPagePath(accountId, productionId, index);
  if (target === null) tx.create(pagePath, page); else tx.set(pagePath, page);
  tx.create(memberPath(accountId, productionId, entry.operationId), entry);
 } };
}

/** Read the immutable prefix named by the head; a concurrent append may lengthen its final page. */
export async function readOperationLedger(db: Pick<StateDatabase, "get">, accountId: string, productionId: string, options: { readonly layer?: OperationLedgerLayer } = {}): Promise<readonly OperationLedgerEntry[]> {
 if (options.layer !== undefined && !validLayer(options.layer)) throw new StateConflict("invalid operation ledger layer");
 const head = await db.get<OperationLedgerHead>(operationLedgerHeadPath(accountId, productionId));
 if (head === null) return [];
 if (!validHead(head)) throw new StateConflict("invalid operation ledger head");
 const entries: OperationLedgerEntry[] = [];
 for (let page = 0; page * PAGE_SIZE < head.count; page++) {
  const needed = Math.min(PAGE_SIZE, head.count - page * PAGE_SIZE);
  const value = await db.get<OperationLedgerPage>(operationLedgerPagePath(accountId, productionId, page));
  if (!validPage(value, page, needed)) throw new StateConflict("operation ledger page missing or invalid");
  entries.push(...value.entries.slice(0, needed));
 }
 if (new Set(entries.map((entry) => entry.operationId)).size !== entries.length) throw new StateConflict("duplicate operation ledger entry");
 return options.layer === undefined ? entries : entries.filter((entry) => entry.scope?.kind === options.layer?.kind && entry.scope?.id === options.layer?.id);
}

/** The debit and reservation counted by budget accounting, including legacy classified-by-status records. */
export function ledgerAmounts(reservation: Reservation): { spentMicros: number; reservedMicros: number } {
 if (!reservation || !Number.isSafeInteger(reservation.maximumMicros) || reservation.maximumMicros <= 0) throw new StateConflict("invalid reservation");
 if (reservation.accounting !== undefined) validateOperationAccounting(reservation.accounting);
 if (reservation.status === "reserved") {
  if (reservation.actualMicros !== null || (reservation.accounting !== undefined && reservation.accounting.basis !== "pending")) throw new StateConflict("invalid reserved accounting");
  return { spentMicros: 0, reservedMicros: reservation.maximumMicros };
 }
 if (reservation.status !== "settled") throw new StateConflict("invalid reservation status");
 const amount = reservation.accounting?.basis === "metered_list_price" ? reservation.accounting.provisionalMicros : reservation.actualMicros;
 if (amount === null || !Number.isSafeInteger(amount) || amount < 0 || reservation.accounting?.basis === "pending") throw new StateConflict("invalid settled accounting");
 if (reservation.accounting?.basis === "metered_list_price" && reservation.actualMicros !== null) throw new StateConflict("invalid provisional accounting");
 if (reservation.accounting?.basis === "proven_not_submitted" && amount !== 0) throw new StateConflict("invalid non-submission accounting");
 if ((reservation.accounting?.basis === "owner_write_off" || reservation.accounting?.basis === "owner_unverified") && amount !== reservation.maximumMicros) throw new StateConflict("invalid write-off accounting");
 return { spentMicros: amount, reservedMicros: 0 };
}
