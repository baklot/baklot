import { hostedAccountKey, hostedProductionPath, StateConflict } from "./production-state.ts";
import type { Action, PaidReservation, Production, StateDatabase, StateTransaction } from "./production-state.ts";
import type { ProviderOperation } from "./operation-state.ts";
import { isStudioState } from "./studio/kind.ts";
import { assertStudioWorkActive, readStudioResumeAct, readStudioResumeBalance, readStudioReviewedRelease, studioResumeBalancePath, StudioWorkStopped, type StudioResumeBalance } from "./studio/resume-hold.ts";
import { STUDIO_LIBRARY_PRODUCTION_ID } from "./studio/library.ts";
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
/** The budget an owner act addresses: one production's cap or one station's cap. */
export type BudgetTarget = { kind: "production"; productionId: string } | { kind: "station"; productionId: string; stationId: string };
export interface Reservation {
 actionId: string;
 productionId: string;
 maximumMicros: number;
 status: "reserved" | "settled";
 actualMicros: number | null;
 settlementEvidence: string | null;
 accounting?: OperationAccounting;
 /** Absent on legacy reservations, which also hold funds in the legacy account budget. */
 productionOnly?: true;
 /** Freeform asset work is bounded by this action's owner approval and holds no budget. */
 feeApproval?: { readonly actionId: string; readonly revision: number };
 /** Immutable identity of the reviewed release whose ceiling funded this operation. */
 releaseHoldId?: string;
 stationId?: string;
}
/** The resolver must use trusted pricing/configuration and must not trust a
 * model-provided amount. Its reads use tx and occur before any tx writes. */
export type MaximumCost = (tx: StateTransaction, input: { production: Production; action: Action }) => Promise<number>;

export function legacyAccountBudgetPath(accountId: string): string {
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
/** A malformed or ambiguous classification must never be interpreted as legacy authority. */
export function validateReservationBudgetKind(reservation: Reservation): void {
 if (typeof reservation !== "object" || reservation === null || Array.isArray(reservation)) throw new StateConflict("invalid reservation budget classification");
 if (("productionOnly" in reservation && reservation.productionOnly !== true) ||
  (reservation.productionOnly === true && reservation.productionId === STUDIO_LIBRARY_PRODUCTION_ID)) throw new StateConflict("invalid reservation budget classification");
 if ("feeApproval" in reservation) {
  const approval = reservation.feeApproval;
  if ("productionOnly" in reservation || typeof approval !== "object" || approval === null || Array.isArray(approval) ||
   Object.keys(approval).length !== 2 || typeof approval.actionId !== "string" || !approval.actionId.trim() ||
   Buffer.byteLength(approval.actionId, "utf8") > 500 || !Number.isSafeInteger(approval.revision) || approval.revision < 1 ||
   reservation.productionId !== STUDIO_LIBRARY_PRODUCTION_ID || reservation.stationId !== undefined) {
   throw new StateConflict("invalid reservation budget classification");
  }
 }
 if (reservation.releaseHoldId !== undefined &&
  (typeof reservation.releaseHoldId !== "string" || reservation.productionOnly !== true || reservation.feeApproval !== undefined)) {
  throw new StateConflict("invalid reservation release identity");
 }
}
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

/** Accounting may arrive after a later Archive, so validate the historical immutable act,
 * rather than requiring its hold still to be current. */
async function releaseBalance(tx: StateTransaction, accountId: string, productionId: string, holdId: string): Promise<StudioResumeBalance> {
 const address = { accountId, productionId };
 const act = await readStudioResumeAct(tx, address, holdId);
 const balance = await readStudioResumeBalance(tx, address, holdId);
 if (act?.format !== "studio-resume-act-v2" || balance === null || balance.approvedHeadroomMicros !== act.approvedHeadroomMicros) {
  throw new StateConflict("resume release balance unavailable");
 }
 return balance;
}

function applyReleaseAccounting(balance: StudioResumeBalance, deltaUsed: number, deltaReserved: number, requiredCoverMicros: number | null): StudioResumeBalance {
 if (requiredCoverMicros !== null && balance.spentMicros < requiredCoverMicros) throw new StateConflict("release spent does not cover provisional debit");
 const spentMicros = balance.spentMicros + deltaUsed;
 const reservedMicros = balance.reservedMicros + deltaReserved;
 if (!money(spentMicros) || !money(reservedMicros) || !Number.isSafeInteger(spentMicros + reservedMicros)) throw new StateConflict("invalid resume release accounting");
 return { ...balance, spentMicros, reservedMicros };
}

/** Scoped to authenticated server account identity. */
export class BudgetRepository {
 private readonly accountKey: string;
 constructor(private readonly db: StateDatabase, private readonly accountId: string) {
  this.accountKey = hostedAccountKey(accountId);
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
 getProductionBudget(productionId: string): Promise<Budget | null> { return this.db.get(productionBudgetPath(this.accountId, productionId)); }
 getStationBudget(productionId: string, stationId: string): Promise<Budget | null> { return this.db.get(stationBudgetPath(this.accountId, productionId, stationId)); }
 getReservation(actionId: string): Promise<Reservation | null> { return this.db.get(reservationPath(this.accountId, actionId)); }

 /** Reserve against the production and optional station caps in the caller's transaction. Call only after all
  * other transaction reads, including trusted price and authority reads. */
 async reserveInTransaction(tx: StateTransaction, productionId: string, reservationId: string, maximumMicros: number, scope?: { stationId: string; optional?: true }, expectedWorkEpoch?: string | null, releaseHoldId?: string): Promise<Reservation> {
  if (productionId === STUDIO_LIBRARY_PRODUCTION_ID) throw new StateConflict("shared-library work requires fee approval");
  const stationPath = scope === undefined ? null : stationBudgetPath(this.accountId, productionId, scope.stationId);
  const productionPath = productionBudgetPath(this.accountId, productionId);
  const path = reservationPath(this.accountId, reservationId);
  const production = await tx.get<Production>(hostedProductionPath(this.accountId, productionId));
  if (production !== null && isStudioState(production.state)) {
   try {
    await assertStudioWorkActive(tx, { accountId: this.accountId, productionId }, expectedWorkEpoch);
   } catch (error) {
    if (error instanceof StudioWorkStopped && error.fence.state === "archived") throw new StateConflict("production archived");
    throw error;
   }
  }
  const film = checkedBudget(await tx.get<Budget>(productionPath));
  const existing = await tx.get<Reservation>(path);
  const stationRead = stationPath === null ? null : await tx.get<Budget>(stationPath);
  const address = { accountId: this.accountId, productionId };
  let release: StudioResumeBalance | null = null;
  if (releaseHoldId !== undefined) {
   if (expectedWorkEpoch !== releaseHoldId || !production || !isStudioState(production.state)) throw new StateConflict("invalid reservation release identity");
   const act = await readStudioReviewedRelease(tx, address, expectedWorkEpoch);
   release = await readStudioResumeBalance(tx, address, releaseHoldId);
   if (act === null || release === null || act.holdId !== releaseHoldId || act.approvedHeadroomMicros !== release.approvedHeadroomMicros) throw new StateConflict("resume release balance unavailable");
  }
  const station = stationPath === null || (stationRead === null && scope?.optional === true) ? null : { path: stationPath, budget: checkedBudget(stationRead) };
  if (!money(maximumMicros) || maximumMicros === 0) throw new StateConflict("invalid maximum cost");
  if (existing) throw new StateConflict("reservation already exists");
  if (film.breached) throw new StateConflict("budget breached");
  if (station !== null && station.budget.breached) throw new StateConflict("station budget breached");
  const productionReserved = add(film.reservedMicros, maximumMicros);
  const stationReserved = station === null ? 0 : add(station.budget.reservedMicros, maximumMicros);
  if (add(film.spentMicros, productionReserved) > film.limitMicros) throw new StateConflict("budget cap exceeded");
  if (station !== null && add(station.budget.spentMicros, stationReserved) > station.budget.limitMicros) throw new StateConflict("station budget cap exceeded");
  const releaseReserved = release === null ? 0 : add(release.reservedMicros, maximumMicros);
  if (release !== null && add(release.spentMicros, releaseReserved) > release.approvedHeadroomMicros) throw new StateConflict("resume release cap exceeded");
  const reservation: Reservation = { actionId: reservationId, productionId, maximumMicros, status: "reserved", actualMicros: null, settlementEvidence: null, accounting: { schema: 1, basis: "pending" }, productionOnly: true, ...(releaseHoldId === undefined ? {} : { releaseHoldId }) };
  if (station !== null && scope !== undefined) reservation.stationId = scope.stationId;
  tx.set(productionPath, { ...film, reservedMicros: productionReserved, revision: add(film.revision ?? 0, 1) });
  if (station !== null) tx.set(station.path, { ...station.budget, reservedMicros: stationReserved, revision: add(station.budget.revision ?? 0, 1) });
  if (release !== null && releaseHoldId !== undefined) tx.set(studioResumeBalancePath(address, releaseHoldId), { ...release, reservedMicros: releaseReserved });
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
   parentActionId?: string;
   maximumMicros: number;
   state: string;
   actualMicros: number | null;
   costEvidenceDigest: string | null;
   releaseHoldId?: string;
   accounting?: OperationAccounting;
  },
 ): Promise<Reservation> {
  const path = reservationPath(this.accountId, reservationId);
  const reservation = await tx.get<Reservation>(path);
  if (!reservation) throw new StateConflict("reservation not found");
  validateReservationBudgetKind(reservation);
  if (reservation.accounting === undefined || (expectedOperation && expectedOperation.accounting === undefined)) {
   throw new StateConflict("accounting_legacy_unclassified");
  }
  const feeOnly = reservation.feeApproval !== undefined;
  const filmPath = feeOnly ? null : productionBudgetPath(this.accountId, reservation.productionId);
  const stationPath = reservation.stationId === undefined ? null : stationBudgetPath(this.accountId, reservation.productionId, reservation.stationId);
  const accountPath = feeOnly || reservation.productionOnly === true ? null : legacyAccountBudgetPath(this.accountId);
  const account = accountPath === null ? null : checkedBudget(await tx.get<Budget>(accountPath));
  const film = filmPath === null ? null : checkedBudget(await tx.get<Budget>(filmPath));
  const stationRead = stationPath === null ? null : await tx.get<Budget>(stationPath);
  const release = reservation.releaseHoldId === undefined ? null : await releaseBalance(tx, this.accountId, reservation.productionId, reservation.releaseHoldId);
  const station = stationPath === null ? null : { path: stationPath, budget: checkedBudget(stationRead) };
  if (!money(reservation.maximumMicros) || reservation.maximumMicros === 0) throw new StateConflict("invalid reservation");
  if (expectedOperation) {
   if (
    reservation.actionId !== expectedOperation.id ||
    reservation.productionId !== expectedOperation.productionId ||
    reservation.maximumMicros !== expectedOperation.maximumMicros ||
    reservation.releaseHoldId !== expectedOperation.releaseHoldId ||
    (reservation.feeApproval !== undefined && reservation.feeApproval.actionId !== expectedOperation.parentActionId)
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
   if (reservation.status !== "reserved" || (account !== null && account.reservedMicros < reservation.maximumMicros) || (film !== null && film.reservedMicros < reservation.maximumMicros) || (station !== null && station.budget.reservedMicros < reservation.maximumMicros)) {
    throw new StateConflict("invalid reservation");
   }
  }

  const nextAccount = account === null ? null : applyAccountingBudgetChange(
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
  const nextRelease = release === null ? null : applyReleaseAccounting(release, transition.deltaUsed, deltaReserved, transition.provisionalDebitToCover);
  const updated: Reservation = {
   ...reservation,
   status: "settled",
   actualMicros: transition.nextActualMicros,
   settlementEvidence: transition.nextEvidenceDigest,
   accounting: transition.nextAccounting,
  };

  if (accountPath !== null && nextAccount !== null) tx.set(accountPath, nextAccount);
  if (filmPath !== null && nextFilm !== null) tx.set(filmPath, nextFilm);
  if (nextRelease !== null && reservation.releaseHoldId !== undefined) tx.set(studioResumeBalancePath({ accountId: this.accountId, productionId: reservation.productionId }, reservation.releaseHoldId), nextRelease);
  if (stationNext !== null) tx.set(stationNext.path, stationNext.budget);
  tx.set(path, updated);
  return updated;
 }
 /** Prepare all budget updates before writing any of them, including shared budgets. */
 async prepareOwnerWriteOffManyInTransaction(tx: StateTransaction, items: readonly { readonly operation: ProviderOperation; readonly evidenceDigest: string; readonly basis?: "owner_write_off" | "owner_unverified" | undefined }[]): Promise<{ readonly reservations: readonly Reservation[]; commit(): void }> {
  if (items.length === 0 || new Set(items.map((item) => item.operation.id)).size !== items.length) throw new StateConflict("invalid write-off operations");
  const budgets = new Map<string, Budget>();
  const releases = new Map<string, StudioResumeBalance>();
  const updates: { path: string; reservation: Reservation }[] = [];
  const readBudget = async (path: string): Promise<Budget> => {
   const existing = budgets.get(path);
   if (existing !== undefined) return existing;
   const value = checkedBudget(await tx.get<Budget>(path));
   budgets.set(path, value);
   return value;
  };
  for (const { operation, evidenceDigest, basis = "owner_write_off" } of items) {
   const path = reservationPath(this.accountId, operation.id);
   const reservation = await tx.get<Reservation>(path);
   if (!reservation) throw new StateConflict("accounting_legacy_unclassified");
   validateReservationBudgetKind(reservation);
   if (reservation.accounting === undefined || operation.accounting === undefined) throw new StateConflict("accounting_legacy_unclassified");
   if (reservation.actionId !== operation.id || reservation.productionId !== operation.productionId || reservation.maximumMicros !== operation.maximumMicros ||
    reservation.releaseHoldId !== operation.releaseHoldId ||
    (reservation.feeApproval !== undefined && reservation.feeApproval.actionId !== operation.parentActionId)) throw new StateConflict("reservation does not match operation identity");
   validateAccountedOperation(operation, reservation);
   const observation: VerifiedAccountingObservation = { basis, micros: operation.maximumMicros, evidenceDigest };
   const transition = computeAccountingTransition(reservation.accounting, reservation.status, reservation.actualMicros, reservation.settlementEvidence, observation, reservation.maximumMicros);
   if (!transition.releaseReservation || reservation.status !== "reserved") throw new StateConflict("invalid reservation");
   const paths: string[] = [];
   if (reservation.feeApproval === undefined) {
    paths.push(productionBudgetPath(this.accountId, reservation.productionId));
    if (reservation.productionOnly !== true) paths.push(legacyAccountBudgetPath(this.accountId));
    if (reservation.stationId !== undefined) paths.push(stationBudgetPath(this.accountId, reservation.productionId, reservation.stationId));
   }
   for (const budgetPath of paths) {
    const budget = await readBudget(budgetPath);
    if (budget.reservedMicros < reservation.maximumMicros) throw new StateConflict("invalid reservation");
    budgets.set(budgetPath, applyAccountingBudgetChange(budget, transition.deltaUsed, -reservation.maximumMicros, observation.micros, reservation.maximumMicros, transition.provisionalDebitToCover));
   }
   if (reservation.releaseHoldId !== undefined) {
    const releasePath = studioResumeBalancePath({ accountId: this.accountId, productionId: reservation.productionId }, reservation.releaseHoldId);
    const balance = releases.get(releasePath) ?? await releaseBalance(tx, this.accountId, reservation.productionId, reservation.releaseHoldId);
    releases.set(releasePath, applyReleaseAccounting(balance, transition.deltaUsed, -reservation.maximumMicros, transition.provisionalDebitToCover));
   }
   updates.push({ path, reservation: { ...reservation, status: "settled", actualMicros: transition.nextActualMicros, settlementEvidence: transition.nextEvidenceDigest, accounting: transition.nextAccounting } });
  }
  return {
   reservations: updates.map((item) => item.reservation),
   commit() {
    for (const [path, budget] of budgets) tx.set(path, budget);
    for (const [path, release] of releases) tx.set(path, release);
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
  if (target.kind === "production") return productionBudgetPath(this.accountId, target.productionId);
  return stationBudgetPath(this.accountId, target.productionId, target.stationId);
 }
}
