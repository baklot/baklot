import { OPERATION_CLASSES, type OperationClass } from "../../../../core/src/operation-classes.ts";
import { categoryOfClass, PROVIDER_CATEGORIES, PROVIDER_RECORDS, type StudioCategoryId } from "../../../../core/src/provider-records.ts";
import { accountBudgetPath, stationBudgetPath, type Budget } from "../budget-state.ts";
import { hostedProductionPath, StateConflict, type Production, type StateDatabase } from "../production-state.ts";
import type { StudioAddress } from "./controller-core.ts";
import { STUDIO_CHECKS_PRODUCTION_ID, STUDIO_LIBRARY_PRODUCTION_ID } from "./library.ts";
import { readStudioLedger, type LedgerReadout, type LedgerRow } from "./provider-views.ts";
import { loadStudioStageRegistry } from "./stage-registry.ts";
import { readStudioProductionSpend, studioMoney, type StageId, type StageLink, type StudioSpendView } from "./stage-view.ts";

export interface StudioSpendAmounts {
 readonly spentMicros: number;
 readonly reservedMicros: number;
 readonly spent: string;
 readonly reserved: string;
}
export interface StudioStageSpendRow extends StudioSpendAmounts {
 readonly stage: StageLink | null;
 readonly label: string;
}
export interface StudioCategorySpendRow extends StudioSpendAmounts {
 readonly category: StudioCategoryId | null;
 readonly label: string;
}
export interface StudioSpendPage {
 readonly productionId: string;
 readonly headline: StudioSpendView;
 readonly accountBudgetMicros: number | null;
 readonly amounts: { readonly spent: string; readonly reserved: string; readonly budget: string; readonly left: string; readonly accountBudget: string };
 readonly keys: readonly { readonly provider: string; readonly providerName: string; readonly jobs: readonly string[] }[];
 readonly keysLine: string;
 readonly byStage: readonly StudioStageSpendRow[];
 readonly byStageRoundingNote: string | null;
 readonly byCategory: readonly StudioCategorySpendRow[];
 readonly byCategoryRoundingNote: string | null;
 readonly toSettle: readonly { readonly operationId: string; readonly what: string; readonly providerName: string; readonly reservedMicros: number; readonly reserved: string; readonly why: "submission_unknown"; readonly whyLine: string }[];
 readonly note: string | null;
 readonly empty: string | null;
}
export interface StudioSpendTotals {
 readonly spentMicros: number;
 readonly reservedMicros: number;
 readonly spent: string;
 readonly reserved: string;
 readonly productions: readonly ({ readonly productionId: string } & StudioSpendAmounts)[];
 readonly byCategory: readonly StudioCategorySpendRow[];
 readonly byCategoryRoundingNote: string | null;
 readonly note: string | null;
 readonly line: string;
}

const EARLIER_WORK = "Earlier work is counted in the total and is not listed here yet.";
const ROUNDING_NOTE = "Rows are rounded to four decimal places and may not add up to the total exactly.";

type Figures = { spentMicros: number; reservedMicros: number };

function figures(spentMicros: number, reservedMicros: number): StudioSpendAmounts {
 if (![spentMicros, reservedMicros].every((value) => Number.isSafeInteger(value) && value >= 0)) throw new StateConflict("invalid spend amount");
 return { spentMicros, reservedMicros, spent: studioMoney(spentMicros), reserved: studioMoney(reservedMicros) };
}
function add(left: Figures, right: Figures): Figures {
 const spentMicros = left.spentMicros + right.spentMicros;
 const reservedMicros = left.reservedMicros + right.reservedMicros;
 if (!Number.isSafeInteger(spentMicros) || !Number.isSafeInteger(reservedMicros)) throw new StateConflict("spend amount overflow");
 return { spentMicros, reservedMicros };
}
function sum(rows: readonly Figures[]): Figures {
 return rows.reduce(add, { spentMicros: 0, reservedMicros: 0 });
}
function difference(headline: Figures, listed: Figures): Figures {
 const spentMicros = headline.spentMicros - listed.spentMicros;
 const reservedMicros = headline.reservedMicros - listed.reservedMicros;
 if (spentMicros < 0 || reservedMicros < 0) throw new StateConflict("spend breakdown exceeds production total");
 return { spentMicros, reservedMicros };
}
function nonzero(value: Figures): boolean {
 return value.spentMicros !== 0 || value.reservedMicros !== 0;
}

/** Compare the actual displayed decimal values, not the underlying unrounded micro-dollars. */
function roundingNote(rows: readonly StudioSpendAmounts[], headline: Figures): string | null {
 if (rows.length <= 1) return null;
 const displayedMicros = (text: string): bigint => {
  const match = /^\$(\d+)\.(\d{2}|\d{4})$/.exec(text);
  if (match === null) throw new StateConflict("invalid formatted money");
  return BigInt(match[1]!) * 1_000_000n + BigInt(match[2]!.padEnd(6, "0"));
 };
 const differs = (column: "spent" | "reserved", total: string): boolean => {
  const values = rows.map((row) => row[column]);
  if (values.includes("under $0.0001")) {
   const nonzero = values.filter((value) => value !== "$0.00");
   return !(nonzero.length === 1 && nonzero[0] === "under $0.0001" && total === "under $0.0001");
  }
  const expected = displayedMicros(total);
  let actual = 0n;
  for (const value of values) {
   actual += displayedMicros(value);
  }
  return actual !== expected;
 };
 return differs("spent", studioMoney(headline.spentMicros)) || differs("reserved", studioMoney(headline.reservedMicros)) ? ROUNDING_NOTE : null;
}
function productionAddress(address: StudioAddress): void {
 if (address.productionId === STUDIO_LIBRARY_PRODUCTION_ID || address.productionId === STUDIO_CHECKS_PRODUCTION_ID) {
  throw new StateConflict("spend page requires a production address");
 }
}
function checkedBudget(budget: Budget | null): Budget | null {
 if (budget !== null && ![budget.limitMicros, budget.spentMicros, budget.reservedMicros].every((value) => Number.isSafeInteger(value) && value >= 0)) {
  throw new StateConflict("invalid budget");
 }
 return budget;
}

/** All reads through the returned database belong to the same serializable transaction. */
export function withStudioSpendRead<T>(db: StateDatabase, read: (snapshot: StateDatabase) => Promise<T>): Promise<T> {
 return db.transaction((tx) => {
  const reads = new Map<string, Promise<unknown>>();
  return read({
   get: <V>(path: string): Promise<V | null> => {
    let value = reads.get(path);
    if (value === undefined) {
     value = tx.get<V>(path);
     reads.set(path, value);
    }
    return value as Promise<V | null>;
   },
   transaction: async () => { throw new StateConflict("nested transaction in spend read"); },
   listActions: async () => { throw new StateConflict("action listing is unavailable in a spend snapshot"); },
  });
 });
}

export function studioSpendClass(operationClass: string): OperationClass | null {
 return Object.hasOwn(OPERATION_CLASSES, operationClass) ? operationClass as OperationClass : null;
}
export function studioRunWhat(row: LedgerRow): string {
 const operationClass = studioSpendClass(row.operationClass);
 const stage = row.stationId === null ? undefined : loadStudioStageRegistry().byId[row.stationId as StageId];
 return `${operationClass === null ? "Not recorded" : OPERATION_CLASSES[operationClass].job} · ${stage?.label ?? "Not recorded"}`;
}
export function studioProviderName(provider: string): string {
 return PROVIDER_RECORDS[provider]?.name ?? "Not recorded";
}

async function stageSpendFrom(db: StateDatabase, address: StudioAddress, stageId: StageId, rows: readonly LedgerRow[]): Promise<Figures & { limitMicros: number | null }> {
 const budget = checkedBudget(await db.get<Budget>(stationBudgetPath(address.accountId, address.productionId, stageId)));
 const listed = sum(rows.filter((row) => row.stationId === stageId));
 return {
  spentMicros: Math.max(listed.spentMicros, budget?.spentMicros ?? 0),
  reservedMicros: Math.max(listed.reservedMicros, budget?.reservedMicros ?? 0),
  limitMicros: budget?.limitMicros ?? null,
 };
}

/** A stage without its own limit still includes its operations. */
export async function studioStageSpend(db: StateDatabase, address: StudioAddress, stageId: StageId): Promise<{ spentMicros: number; reservedMicros: number; limitMicros: number | null }> {
 productionAddress(address);
 return withStudioSpendRead(db, async (snapshot) => stageSpendFrom(snapshot, address, stageId, (await readStudioLedger(snapshot, address)).rows));
}

function categoryRows(rows: readonly LedgerRow[], headline: Figures): { rows: StudioCategorySpendRow[]; missing: boolean } {
 const amounts = new Map<StudioCategoryId, Figures>();
 for (const row of rows) {
  const operationClass = studioSpendClass(row.operationClass);
  if (operationClass === null) continue;
  const category = categoryOfClass(operationClass);
  amounts.set(category, add(amounts.get(category) ?? { spentMicros: 0, reservedMicros: 0 }, row));
 }
 const result: StudioCategorySpendRow[] = PROVIDER_CATEGORIES.flatMap(({ id, label }) => {
  const amount = amounts.get(id);
  return amount === undefined || !nonzero(amount) ? [] : [{ category: id, label, ...figures(amount.spentMicros, amount.reservedMicros) }];
 });
 const earlier = difference(headline, sum(result));
 if (nonzero(earlier)) result.push({ category: null, label: "Earlier work", ...figures(earlier.spentMicros, earlier.reservedMicros) });
 return { rows: result, missing: nonzero(earlier) };
}

async function pageFrom(db: StateDatabase, address: StudioAddress): Promise<StudioSpendPage> {
 const [headline, ledger, account] = await Promise.all([
  readStudioProductionSpend(db, address), readStudioLedger(db, address), db.get<Budget>(accountBudgetPath(address.accountId)),
 ]);
 difference(headline, sum(ledger.rows));
 const accountBudget = checkedBudget(account);
 const stages = await Promise.all(loadStudioStageRegistry().inPhaseOrder.map(async ({ id, label }) => ({
  stage: { id, label }, label, ...(await stageSpendFrom(db, address, id, ledger.rows)),
 })));
 const byStage: StudioStageSpendRow[] = stages.filter(nonzero).map(({ stage, label, spentMicros, reservedMicros }) => ({ stage, label, ...figures(spentMicros, reservedMicros) }));
 const earlier = difference(headline, sum(byStage));
 if (nonzero(earlier)) byStage.push({ stage: null, label: "Earlier work", ...figures(earlier.spentMicros, earlier.reservedMicros) });
 const byCategory = categoryRows(ledger.rows, headline);
 const groups = new Map<string, Set<string>>();
 for (const row of ledger.rows) {
  const operationClass = studioSpendClass(row.operationClass);
  if (operationClass === null) continue;
  const jobs = groups.get(row.provider) ?? new Set<string>();
  jobs.add(OPERATION_CLASSES[operationClass].job.toLowerCase());
  groups.set(row.provider, jobs);
 }
 const keys = [...groups].map(([provider, jobs]) => ({ provider, providerName: studioProviderName(provider), jobs: [...jobs] }));
 const keysLine = keys.length === 0 ? "None yet" : keys.map(({ providerName, jobs }) => {
  const last = jobs.at(-1)!;
  const joined = jobs.length === 1 ? last : `${jobs.slice(0, -1).join(", ")} and ${last}`;
  return `${providerName}: ${joined}`;
 }).join("; ");
 const accountBudgetMicros = accountBudget !== null && accountBudget.limitMicros > 0 ? accountBudget.limitMicros : null;
 const toSettle = ledger.rows.filter((row) => row.state === "unknown" && row.reservedMicros > 0 && (row.actionStatus === "succeeded" || row.actionStatus === "failed"))
  .map((row) => ({ operationId: row.operationId, what: studioRunWhat(row), providerName: studioProviderName(row.provider), reservedMicros: row.reservedMicros,
   reserved: studioMoney(row.reservedMicros), why: "submission_unknown" as const, whyLine: "It may have reached the provider; nothing came back." }));
 return {
  productionId: address.productionId, headline, accountBudgetMicros,
  amounts: { spent: studioMoney(headline.spentMicros), reserved: studioMoney(headline.reservedMicros),
   budget: headline.budgetMicros === null ? "Not set" : studioMoney(headline.budgetMicros),
   left: headline.leftMicros === null ? "Not set" : studioMoney(headline.leftMicros),
   accountBudget: accountBudgetMicros === null ? "Not set" : studioMoney(accountBudgetMicros) },
  keys, keysLine, byStage, byCategory: byCategory.rows, toSettle,
  byStageRoundingNote: roundingNote(byStage, headline), byCategoryRoundingNote: roundingNote(byCategory.rows, headline),
  note: nonzero(earlier) || byCategory.missing ? EARLIER_WORK : null,
  empty: nonzero(headline) ? null : "Nothing spent yet.",
 };
}

/** The headline, stage budgets and lasting ledger are one transaction's view. */
export async function studioSpendPage(db: StateDatabase, address: StudioAddress): Promise<StudioSpendPage> {
 productionAddress(address);
 return withStudioSpendRead(db, (snapshot) => pageFrom(snapshot, address));
}

/** Production totals exclude shared and checks addresses, which have separate budgets. */
export function studioSpendTotals(db: StateDatabase, accountId: string, input: { readonly productionIds: readonly string[] }): Promise<StudioSpendTotals> {
 const requestedIds = [...new Set(input.productionIds)];
 return withStudioSpendRead(db, async (snapshot) => {
  const records = await Promise.all(requestedIds.map((id) => snapshot.get<Production>(hostedProductionPath(accountId, id))));
  if (records.some((record, index) => record === null || record.id !== requestedIds[index])) {
   throw new StateConflict("studio production not found");
  }
  const ids = requestedIds.filter((id) => id !== STUDIO_LIBRARY_PRODUCTION_ID && id !== STUDIO_CHECKS_PRODUCTION_ID);
  const results: { productionId: string; headline: StudioSpendView; ledger: LedgerReadout }[] = await Promise.all(ids.map(async (productionId) => {
   const address = { accountId, productionId };
   const [headline, ledger] = await Promise.all([readStudioProductionSpend(snapshot, address), readStudioLedger(snapshot, address)]);
   difference(headline, sum(ledger.rows));
   return { productionId, headline, ledger };
  }));
  const productions = results.map(({ productionId, headline }) => ({ productionId, ...figures(headline.spentMicros, headline.reservedMicros) }));
  const total = sum(productions);
  const categories = categoryRows(results.flatMap(({ ledger }) => ledger.rows), total);
  const line = !nonzero(total) ? "Nothing spent yet."
   : `${studioMoney(total.spentMicros)} spent across ${ids.length} ${ids.length === 1 ? "production" : "productions"}${total.reservedMicros > 0 ? ` · ${studioMoney(total.reservedMicros)} reserved for work in progress` : ""}`;
  return { ...figures(total.spentMicros, total.reservedMicros), productions, byCategory: categories.rows,
   byCategoryRoundingNote: roundingNote(categories.rows, total), note: categories.missing ? EARLIER_WORK : null, line };
 });
}
