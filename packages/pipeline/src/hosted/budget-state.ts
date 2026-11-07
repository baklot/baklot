import { hostedAccountKey, hostedProductionPath, StateConflict } from "./production-state.ts";
import type { Action, PaidReservation, Production, StateDatabase, StateTransaction } from "./production-state.ts";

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
export interface Reservation {
 actionId: string;
 productionId: string;
 maximumMicros: number;
 status: "reserved" | "settled";
 actualMicros: number | null;
 settlementEvidence: string | null;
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
export function reservationPath(accountId: string, actionId: string): string {
 if (!actionId || Buffer.byteLength(actionId, "utf8") > 500) throw new Error("invalid action id");
 return `hostedAccounts/${hostedAccountKey(accountId)}/reservations/${Buffer.from(actionId, "utf8").toString("base64url")}`;
}
function money(value: number): boolean { return Number.isSafeInteger(value) && value >= 0; }
function validBudget(budget: Budget | null): asserts budget is Budget {
 if (!budget || !money(budget.limitMicros) || !money(budget.reservedMicros) || !money(budget.spentMicros) || (budget.revision !== undefined && !money(budget.revision)) || typeof budget.breached !== "boolean" || !Number.isSafeInteger(budget.reservedMicros + budget.spentMicros)) throw new StateConflict("missing or invalid budget");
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
 getAccountBudget(): Promise<Budget | null> { return this.db.get(accountBudgetPath(this.accountId)); }
 getProductionBudget(productionId: string): Promise<Budget | null> { return this.db.get(productionBudgetPath(this.accountId, productionId)); }
 getReservation(actionId: string): Promise<Reservation | null> { return this.db.get(reservationPath(this.accountId, actionId)); }

 /** Reserve against both caps in the caller's transaction. Call only after all
  * other transaction reads, including trusted price and authority reads. */
 async reserveInTransaction(tx: StateTransaction, productionId: string, reservationId: string, maximumMicros: number): Promise<Reservation> {
  const accountPath = accountBudgetPath(this.accountId);
  const productionPath = productionBudgetPath(this.accountId, productionId);
  const path = reservationPath(this.accountId, reservationId);
  const account = await tx.get<Budget>(accountPath);
  const film = await tx.get<Budget>(productionPath);
  const existing = await tx.get<Reservation>(path);
  validBudget(account); validBudget(film);
  if (!money(maximumMicros) || maximumMicros === 0) throw new StateConflict("invalid maximum cost");
  if (existing) throw new StateConflict("reservation already exists");
  if (account.breached || film.breached) throw new StateConflict("budget breached");
  const accountReserved = add(account.reservedMicros, maximumMicros);
  const productionReserved = add(film.reservedMicros, maximumMicros);
  if (add(account.spentMicros, accountReserved) > account.limitMicros || add(film.spentMicros, productionReserved) > film.limitMicros) throw new StateConflict("budget cap exceeded");
  const reservation: Reservation = { actionId: reservationId, productionId, maximumMicros, status: "reserved", actualMicros: null, settlementEvidence: null };
  tx.set(accountPath, { ...account, reservedMicros: accountReserved, revision: add(account.revision ?? 0, 1) });
  tx.set(productionPath, { ...film, reservedMicros: productionReserved, revision: add(film.revision ?? 0, 1) });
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
 async settleInTransaction(tx: StateTransaction, reservationId: string, actualMicros: number, evidence: string): Promise<Reservation> {
  if (!money(actualMicros) || typeof evidence !== "string" || evidence.trim().length === 0) throw new Error("invalid settlement");
  const path = reservationPath(this.accountId, reservationId), accountPath = accountBudgetPath(this.accountId);
  const reservation = await tx.get<Reservation>(path);
  if (!reservation) throw new StateConflict("reservation not found");
  const filmPath = productionBudgetPath(this.accountId, reservation.productionId);
  const account = await tx.get<Budget>(accountPath);
  const film = await tx.get<Budget>(filmPath);
  validBudget(account); validBudget(film);
  if (reservation.status === "settled") {
   if (reservation.actualMicros !== actualMicros || reservation.settlementEvidence !== evidence) throw new StateConflict("settlement conflict");
   return reservation;
  }
  if (reservation.status !== "reserved" || !money(reservation.maximumMicros) || reservation.maximumMicros === 0 || account.reservedMicros < reservation.maximumMicros || film.reservedMicros < reservation.maximumMicros) throw new StateConflict("invalid reservation");
  const accountSpent = add(account.spentMicros, actualMicros), filmSpent = add(film.spentMicros, actualMicros);
  const accountReserved = account.reservedMicros - reservation.maximumMicros, filmReserved = film.reservedMicros - reservation.maximumMicros;
  const breach = actualMicros > reservation.maximumMicros;
  const settled: Reservation = { ...reservation, status: "settled", actualMicros, settlementEvidence: evidence };
  tx.set(accountPath, { ...account, spentMicros: accountSpent, reservedMicros: accountReserved, breached: account.breached || breach || add(accountSpent, accountReserved) > account.limitMicros, revision: add(account.revision ?? 0, 1) });
  tx.set(filmPath, { ...film, spentMicros: filmSpent, reservedMicros: filmReserved, breached: film.breached || breach || add(filmSpent, filmReserved) > film.limitMicros, revision: add(film.revision ?? 0, 1) });
  tx.set(path, settled);
  return settled;
 }
 async settle(actionId: string, actualMicros: number, evidence: string): Promise<Reservation> {
  return this.db.transaction((tx) => this.settleInTransaction(tx, actionId, actualMicros, evidence));
 }
}
