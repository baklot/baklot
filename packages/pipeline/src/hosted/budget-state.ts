import { hostedAccountKey, hostedProductionPath, StateConflict } from "./production-state.ts";
import type { Action, PaidReservation, Production, StateDatabase, StateTransaction } from "./production-state.ts";
import type { ProviderOperation } from "./operation-state.ts";
import {
 applyAccountingBudgetChange,
 computeAccountingTransition,
 validateAccountedOperation,
 validateOperationAccounting,
 type OperationAccounting,
 type VerifiedAccountingObservation,
} from "./operation-accounting.ts";
export type { OperationAccounting, VerifiedAccountingObservation };
/** All amounts are integer micro-USD. Budgets are lifetime totals until a
 * separately authorized budget policy changes them; no balance is process-local. */
export interface Budget {
 limitMicros: number;
 reservedMicros: number;
 spentMicros: number;
 breached: boolean;
 /** Missing on legacy budgets; interpreted as revision zero. */
 revision?: number;
}
/** The budget an owner act addresses: the account cap, one production's cap, or one station's cap. */
export type BudgetTarget = { kind: "account" } | { kind: "production"; productionId: string } | { kind: "station"; productionId: string; stationId: string };
export interface Reservation {
 actionId: string;
 productionId: string;
 maximumMicros: number;
 status: "reserved" | "settled";
 actualMicros: number | null;
 settlementEvidence: string | null;
 accounting?: OperationAccounting;
 /** Checks are account-scoped and have no production budget. Absent on all older reservations. */
 accountOnly?: true;
 stationId?: string;
}
/** The resolver must use trusted pricing/configuration and must not trust a
 * model-provided amount. Its reads use tx and occur before any tx writes. */
export type MaximumCost = (tx: StateTransaction, input: { production: Production; action: Action }) => Promise<number>;

export function accountBudgetPath(accountId: string): string {
 return `hostedAccounts/${hostedAccountKey(accountId)}/accounting/budget`;
}
export function productionBudgetPath(accountId: string, productionId: string): string {
 return `${hostedProductionPath(accountId, productionId)}/accounting/budget`;
}
export function stationBudgetPath(accountId: string, productionId: string, stationId: string): string {
 return `${hostedProductionPath(accountId, productionId)}/stationBudgets/${checkedStationId(stationId)}`;
}
export function reservationPath(accountId: string, actionId: string): string {
 if (!actionId || Buffer.byteLength(actionId, "utf8") > 500) throw new Error("invalid action id");
 return `hostedAccounts/${hostedAccountKey(accountId)}/reservations/${Buffer.from(actionId, "utf8").toString("base64url")}`;
}
const stationIdPattern = /^[a-z][a-z0-9-]{0,63}$/;
function checkedStationId(stationId: string): string {
 if (!stationIdPattern.test(stationId)) throw new Error("invalid station id");
 return stationId;
}
function money(value: number): boolean { return Number.isSafeInteger(value) && value >= 0; }
function validBudget(budget: Budget | null): asserts budget is Budget {
 if (!budget || !money(budget.limitMicros) || !money(budget.reservedMicros) || !money(budget.spentMicros) || (budget.revision !== undefined && !money(budget.revision)) || typeof budget.breached !== "boolean" || !Number.isSafeInteger(budget.reservedMicros + budget.spentMicros)) throw new StateConflict("missing or invalid budget");
}
function checkedBudget(budget: Budget | null): Budget {
 validBudget(budget);
 return budget;
}
function add(a: number, b: number): number {
 const result = a + b;
 if (!money(result)) throw new StateConflict("budget amount overflow");
 return result;
}

/** Scoped to authenticated server account identity. */
export class BudgetRepository {
 private readonly accountKey: string;
 constructor(private readonly db: StateDatabase, private readonly accountId: string) {
  this.accountKey = hostedAccountKey(accountId);
 }
 async createAccountBudget(limitMicros: number): Promise<void> {
  if (!money(limitMicros)) throw new Error("invalid budget limit");
  const path = accountBudgetPath(this.accountId);
  await this.db.transaction(async (tx) => {
   if (await tx.get<Budget>(path)) throw new StateConflict("account budget already exists");
   tx.create(path, { limitMicros, reservedMicros: 0, spentMicros: 0, breached: false, revision: 0 } satisfies Budget);
  });
 }
 async createProductionBudget(productionId: string, limitMicros: number): Promise<void> {
  if (!money(limitMicros)) throw new Error("invalid budget limit");
  const path = productionBudgetPath(this.accountId, productionId);
  const productionPath = hostedProductionPath(this.accountId, productionId);
  await this.db.transaction(async (tx) => {
   const production = await tx.get<Production>(productionPath);
   const current = await tx.get<Budget>(path);
   if (!production) throw new StateConflict("production not found");
   if (current) throw new StateConflict("production budget already exists");
   tx.create(path, { limitMicros, reservedMicros: 0, spentMicros: 0, breached: false, revision: 0 } satisfies Budget);
  });
 }
 async createStationBudget(productionId: string, stationId: string, limitMicros: number): Promise<void> {
  if (!money(limitMicros)) throw new Error("invalid budget limit");
  const path = stationBudgetPath(this.accountId, productionId, stationId);
  const productionPath = hostedProductionPath(this.accountId, productionId);
  await this.db.transaction(async (tx) => {
   const production = await tx.get<Production>(productionPath);
   const current = await tx.get<Budget>(path);
   if (!production) throw new StateConflict("production not found");
   if (current) throw new StateConflict("station budget already exists");
   tx.create(path, { limitMicros, reservedMicros: 0, spentMicros: 0, breached: false, revision: 0 } satisfies Budget);
  });
 }
 getAccountBudget(): Promise<Budget | null> { return this.db.get(accountBudgetPath(this.accountId)); }
 getProductionBudget(productionId: string): Promise<Budget | null> { return this.db.get(productionBudgetPath(this.accountId, productionId)); }
 getStationBudget(productionId: string, stationId: string): Promise<Budget | null> { return this.db.get(stationBudgetPath(this.accountId, productionId, stationId)); }
 getReservation(actionId: string): Promise<Reservation | null> { return this.db.get(reservationPath(this.accountId, actionId)); }

 /** Reserve against both caps in the caller's transaction. Call only after all
  * other transaction reads, including trusted price and authority reads. */
 async reserveInTransaction(tx: StateTransaction, productionId: string, reservationId: string, maximumMicros: number, scope?: { stationId: string; optional?: true }): Promise<Reservation> {
  return this.reserve(tx, productionId, reservationId, maximumMicros, scope, false);
 }

 /** Checks work has no production or stage budget. */
 async reserveAccountInTransaction(tx: StateTransaction, productionId: string, reservationId: string, maximumMicros: number): Promise<Reservation> {
  return this.reserve(tx, productionId, reservationId, maximumMicros, undefined, true);
 }

 private async reserve(tx: StateTransaction, productionId: string, reservationId: string, maximumMicros: number, scope: { stationId: string; optional?: true } | undefined, accountOnly: boolean): Promise<Reservation> {
  const stationPath = scope === undefined ? null : stationBudgetPath(this.accountId, productionId, scope.stationId);
  const accountPath = accountBudgetPath(this.accountId);
  const productionPath = productionBudgetPath(this.accountId, productionId);
  const path = reservationPath(this.accountId, reservationId);
  const account = await tx.get<Budget>(accountPath);
  const film = accountOnly ? null : await tx.get<Budget>(productionPath);
  const existing = await tx.get<Reservation>(path);
  const stationRead = stationPath === null ? null : await tx.get<Budget>(stationPath);
  validBudget(account);
  if (!accountOnly) validBudget(film);
  const station = stationPath === null || (stationRead === null && scope?.optional === true) ? null : { path: stationPath, budget: checkedBudget(stationRead) };
  if (!money(maximumMicros) || maximumMicros === 0) throw new StateConflict("invalid maximum cost");
  if (existing) throw new StateConflict("reservation already exists");
  if (account.breached || film?.breached) throw new StateConflict("budget breached");
  if (station !== null && station.budget.breached) throw new StateConflict("station budget breached");
  const accountReserved = add(account.reservedMicros, maximumMicros);
  const productionReserved = film === null ? 0 : add(film.reservedMicros, maximumMicros);
  const stationReserved = station === null ? 0 : add(station.budget.reservedMicros, maximumMicros);
  if (add(account.spentMicros, accountReserved) > account.limitMicros || (film !== null && add(film.spentMicros, productionReserved) > film.limitMicros)) throw new StateConflict("budget cap exceeded");
  if (station !== null && add(station.budget.spentMicros, stationReserved) > station.budget.limitMicros) throw new StateConflict("station budget cap exceeded");
  const reservation: Reservation = { actionId: reservationId, productionId, maximumMicros, status: "reserved", actualMicros: null, settlementEvidence: null, accounting: { schema: 1, basis: "pending" } };
  if (station !== null && scope !== undefined) reservation.stationId = scope.stationId;
  if (accountOnly) reservation.accountOnly = true;
  tx.set(accountPath, { ...account, reservedMicros: accountReserved, revision: add(account.revision ?? 0, 1) });
  if (film !== null) tx.set(productionPath, { ...film, reservedMicros: productionReserved, revision: add(film.revision ?? 0, 1) });
  if (station !== null) tx.set(station.path, { ...station.budget, reservedMicros: stationReserved, revision: add(station.budget.revision ?? 0, 1) });
  tx.create(path, reservation);
  return reservation;
 }

 /** Legacy action-level reservation. Hosted child operations must use unpaid
  * parent actions and reserve each provider request instead. */
 reservationAuthority(maximumCost: MaximumCost): PaidReservation {
  return async (tx, { accountKey, production, action }) => {
   if (accountKey !== this.accountKey || action.productionId !== production.id) throw new StateConflict("reservation scope mismatch");
   const maximumMicros = await maximumCost(tx, { production, action });
   await this.reserveInTransaction(tx, production.id, action.id, maximumMicros);
  };
 }

 /** Call only on authoritative provider evidence of final cost, including a
  * proven zero-cost non-submission. Unknown outcomes must remain reserved. */
 async accountInTransaction(
  tx: StateTransaction,
  reservationId: string,
  observation: VerifiedAccountingObservation,
  expectedOperation?: {
   id: string;
   productionId: string;
   maximumMicros: number;
   state: string;
   actualMicros: number | null;
   costEvidenceDigest: string | null;
   accounting?: OperationAccounting;
  },
 ): Promise<Reservation> {
  const path = reservationPath(this.accountId, reservationId), accountPath = accountBudgetPath(this.accountId);
  const reservation = await tx.get<Reservation>(path);
  if (!reservation) throw new StateConflict("reservation not found");
  if (reservation.accounting === undefined || (expectedOperation && expectedOperation.accounting === undefined)) {
   throw new StateConflict("accounting_legacy_unclassified");
  }
  const filmPath = productionBudgetPath(this.accountId, reservation.productionId);
  const stationPath = reservation.stationId === undefined ? null : stationBudgetPath(this.accountId, reservation.productionId, reservation.stationId);
  if (reservation.accountOnly && stationPath !== null) throw new StateConflict("invalid account-only reservation");
  const account = await tx.get<Budget>(accountPath);
  const film = reservation.accountOnly ? null : await tx.get<Budget>(filmPath);
  const stationRead = stationPath === null ? null : await tx.get<Budget>(stationPath);
  validBudget(account);
  if (!reservation.accountOnly) validBudget(film);
  const station = stationPath === null ? null : { path: stationPath, budget: checkedBudget(stationRead) };
  if (!money(reservation.maximumMicros) || reservation.maximumMicros === 0) throw new StateConflict("invalid reservation");
  if (expectedOperation) {
   if (
    reservation.actionId !== expectedOperation.id ||
    reservation.productionId !== expectedOperation.productionId ||
    reservation.maximumMicros !== expectedOperation.maximumMicros
   ) {
    throw new StateConflict("reservation does not match operation identity");
   }
   if (expectedOperation.accounting === undefined || reservation.accounting === undefined) {
    throw new StateConflict("accounting_legacy_unclassified");
   }
   validateAccountedOperation(expectedOperation, reservation);
  } else {
   if (reservation.accounting === undefined) {
    throw new StateConflict("accounting_legacy_unclassified");
   }
   validateOperationAccounting(reservation.accounting);
  }

  const transition = computeAccountingTransition(
   reservation.accounting,
   reservation.status,
   reservation.actualMicros,
   reservation.settlementEvidence,
   observation,
   reservation.maximumMicros,
  );

  if (transition.isNoop) {
   return reservation;
  }

  const deltaReserved = transition.releaseReservation ? -reservation.maximumMicros : 0;
  if (transition.releaseReservation) {
   if (reservation.status !== "reserved" || account.reservedMicros < reservation.maximumMicros || (film !== null && film.reservedMicros < reservation.maximumMicros) || (station !== null && station.budget.reservedMicros < reservation.maximumMicros)) {
    throw new StateConflict("invalid reservation");
   }
  }

  const nextAccount = applyAccountingBudgetChange(
   account,
   transition.deltaUsed,
   deltaReserved,
   observation.micros,
   reservation.maximumMicros,
   transition.provisionalDebitToCover,
  );
  const nextFilm = film === null ? null : applyAccountingBudgetChange(
   film,
   transition.deltaUsed,
   deltaReserved,
   observation.micros,
   reservation.maximumMicros,
   transition.provisionalDebitToCover,
  );
  const stationNext = station === null ? null : {
   path: station.path,
   budget: applyAccountingBudgetChange(station.budget, transition.deltaUsed, deltaReserved, observation.micros, reservation.maximumMicros, transition.provisionalDebitToCover),
  };
  const updated: Reservation = {
   ...reservation,
   status: "settled",
   actualMicros: transition.nextActualMicros,
   settlementEvidence: transition.nextEvidenceDigest,
   accounting: transition.nextAccounting,
  };

  tx.set(accountPath, nextAccount);
  if (nextFilm !== null) tx.set(filmPath, nextFilm);
  if (stationNext !== null) tx.set(stationNext.path, stationNext.budget);
  tx.set(path, updated);
  return updated;
 }
 /** Prepare all budget updates before writing any of them, including shared budgets. */
 async prepareOwnerWriteOffManyInTransaction(tx: StateTransaction, items: readonly { readonly operation: ProviderOperation; readonly evidenceDigest: string }[]): Promise<{ readonly reservations: readonly Reservation[]; commit(): void }> {
  if (items.length === 0 || new Set(items.map((item) => item.operation.id)).size !== items.length) throw new StateConflict("invalid write-off operations");
  const budgets = new Map<string, Budget>();
  const updates: { path: string; reservation: Reservation }[] = [];
  const readBudget = async (path: string): Promise<Budget> => {
   const existing = budgets.get(path);
   if (existing !== undefined) return existing;
   const value = checkedBudget(await tx.get<Budget>(path));
   budgets.set(path, value);
   return value;
  };
  for (const { operation, evidenceDigest } of items) {
   const path = reservationPath(this.accountId, operation.id);
   const reservation = await tx.get<Reservation>(path);
   if (!reservation || reservation.accounting === undefined || operation.accounting === undefined) throw new StateConflict("accounting_legacy_unclassified");
   if (reservation.actionId !== operation.id || reservation.productionId !== operation.productionId || reservation.maximumMicros !== operation.maximumMicros) throw new StateConflict("reservation does not match operation identity");
   validateAccountedOperation(operation, reservation);
   const observation: VerifiedAccountingObservation = { basis: "owner_write_off", micros: operation.maximumMicros, evidenceDigest };
   const transition = computeAccountingTransition(reservation.accounting, reservation.status, reservation.actualMicros, reservation.settlementEvidence, observation, reservation.maximumMicros);
   if (!transition.releaseReservation || reservation.status !== "reserved") throw new StateConflict("invalid reservation");
   const paths = [accountBudgetPath(this.accountId)];
   if (!reservation.accountOnly) paths.push(productionBudgetPath(this.accountId, reservation.productionId));
   if (reservation.stationId !== undefined) {
    if (reservation.accountOnly) throw new StateConflict("invalid account-only reservation");
    paths.push(stationBudgetPath(this.accountId, reservation.productionId, reservation.stationId));
   }
   for (const budgetPath of paths) {
    const budget = await readBudget(budgetPath);
    if (budget.reservedMicros < reservation.maximumMicros) throw new StateConflict("invalid reservation");
    budgets.set(budgetPath, applyAccountingBudgetChange(budget, transition.deltaUsed, -reservation.maximumMicros, observation.micros, reservation.maximumMicros, transition.provisionalDebitToCover));
   }
   updates.push({ path, reservation: { ...reservation, status: "settled", actualMicros: transition.nextActualMicros, settlementEvidence: transition.nextEvidenceDigest, accounting: transition.nextAccounting } });
  }
  return {
   reservations: updates.map((item) => item.reservation),
   commit() {
    for (const [path, budget] of budgets) tx.set(path, budget);
    for (const item of updates) tx.set(item.path, item.reservation);
   },
  };
 }
 async account(actionId: string, observation: VerifiedAccountingObservation): Promise<Reservation> {
  return this.db.transaction((tx) => this.accountInTransaction(tx, actionId, observation));
 }
 /** Owner act: lift a breach on one budget. Refuses unless the budget is breached, `revision` still matches, and
  * the limit covers spent plus reserved. Sets the limit and advances the revision. */
 async clearBreachInTransaction(tx: StateTransaction, target: BudgetTarget, change: { revision: number; limitMicros: number }): Promise<void> {
  const path = this.budgetPath(target), budget = checkedBudget(await tx.get<Budget>(path));
  if (!budget.breached) throw new StateConflict("budget is not breached");
  if ((budget.revision ?? 0) !== change.revision) throw new StateConflict("budget revision moved");
  if (!money(change.limitMicros) || change.limitMicros < add(budget.spentMicros, budget.reservedMicros)) throw new StateConflict("limit below spent plus reserved");
  tx.set(path, { ...budget, limitMicros: change.limitMicros, breached: false, revision: add(budget.revision ?? 0, 1) } satisfies Budget);
 }
 /** Owner act: change one budget's limit. Refuses a limit below spent plus reserved. Leaves `breached` unchanged. */
 async setLimitInTransaction(tx: StateTransaction, target: BudgetTarget, change: { revision: number; limitMicros: number }): Promise<void> {
  const path = this.budgetPath(target), budget = checkedBudget(await tx.get<Budget>(path));
  if ((budget.revision ?? 0) !== change.revision) throw new StateConflict("budget revision moved");
  if (!money(change.limitMicros) || change.limitMicros < add(budget.spentMicros, budget.reservedMicros)) throw new StateConflict("limit below spent plus reserved");
  tx.set(path, { ...budget, limitMicros: change.limitMicros, revision: add(budget.revision ?? 0, 1) } satisfies Budget);
 }
 private budgetPath(target: BudgetTarget): string {
  if (target.kind === "account") return accountBudgetPath(this.accountId);
  if (target.kind === "production") return productionBudgetPath(this.accountId, target.productionId);
  return stationBudgetPath(this.accountId, target.productionId, target.stationId);
 }
}
