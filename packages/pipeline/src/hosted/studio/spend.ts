import { OPERATION_CLASSES, owningStation, type OperationClass } from "../../../../core/src/operation-classes.ts";
import { categoryOfClass, PROVIDER_CATEGORIES, PROVIDER_RECORDS, type StudioCategoryId } from "../../../../core/src/provider-records.ts";
import { productionBudgetPath, stationBudgetPath, type Budget } from "../budget-state.ts";
import { readOperationLedger, type OperationLedgerLayer } from "../operation-ledger.ts";
import { hostedActionPath, hostedProductionPath, StateConflict, type Action, type Production, type StateDatabase } from "../production-state.ts";
import { verifyPublishedJsonValueByDigest, type StateScope, type StateValueKind } from "../state-values.ts";
import { savedInterpretationWriteOffEvidence } from "./change-quote.ts";
import type { StudioAddress } from "./controller-core.ts";
import { STUDIO_CHECKS_PRODUCTION_ID, STUDIO_LIBRARY_PRODUCTION_ID, studioLibraryAddress } from "./library.ts";
import { readStudioLedger, type LedgerReadout, type LedgerRow } from "./provider-views.ts";
import { readStudioSettlementHold, STUDIO_SETTLEMENT_HOLD_LINES, verifyStudioProviderFailureInTransaction, type StudioProviderFailureSnapshot } from "./settlement.ts";
import { oxenWriteOffHeldBack, unverifiedWriteOffHold } from "./unverified-write-off.ts";
import { loadStudioStageRegistry } from "./stage-registry.ts";
import { readStudioProductionSpend, studioMoney, studioStageFigures, type StageId, type StageLink, type StudioSpendView } from "./stage-view.ts";
import { parseStudioIndex, studioIndexPath } from "./production-index.ts";
import type { StatusReasonCode } from "../../../../core/src/studio/common.ts";
import { loadProviderCatalog } from "../provider-catalog.ts";
import { capIn } from "./admission.ts";
import { studioClassReadiness } from "./class-readiness.ts";
import type { StudioRuntime } from "./contract.ts";
import { readStudioPolicy } from "./production.ts";
import { isStudioState } from "./kind.ts";

export interface StudioCeilingItem {
 readonly stageId: StageId;
 readonly operationClass: OperationClass;
 readonly quantity: number;
 readonly attempts: number;
}
export type StudioCostCeiling =
 | { readonly kind: "priced"; readonly maximumMicros: number; readonly withinLimits: boolean }
 | { readonly kind: "connected" }
 | { readonly kind: "held"; readonly reason: StatusReasonCode };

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
 readonly amounts: { readonly spent: string; readonly reserved: string; readonly budget: string; readonly left: string };
 readonly keys: readonly { readonly provider: string; readonly providerName: string; readonly jobs: readonly string[] }[];
 readonly keysLine: string;
 readonly keysLabel: string;
 readonly byStage: readonly StudioStageSpendRow[];
 readonly byStageRoundingNote: string | null;
 readonly byCategory: readonly StudioCategorySpendRow[];
 readonly byCategoryRoundingNote: string | null;
 readonly toSettle: readonly { readonly operationId: string; readonly what: string; readonly providerName: string; readonly reservedMicros: number; readonly reserved: string; readonly why: "submission_unknown" | "provider_failed" | "unverified" | "answer_saved" | "unreported" | "billing_pending" | "unrated"; readonly whyLine: string }[];
 readonly note: string | null;
 readonly empty: string | null;
}
export interface StudioSpendTotals {
 readonly spentMicros: number;
 readonly reservedMicros: number;
 readonly spent: string;
 readonly reserved: string;
 readonly productions: readonly ({ readonly productionId: string } & StudioSpendAmounts)[];
 readonly library: StudioSpendAmounts;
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

/** Reads use one serializable transaction; the verifier checks an immutable manifest without exposing writes. */
export function withStudioSpendRead<T>(db: StateDatabase, read: (snapshot: StateDatabase, verify: (scope: StateScope, kind: StateValueKind, digest: string) => Promise<void>) => Promise<T>): Promise<T> {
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
  }, async (scope, kind, digest) => { await verifyPublishedJsonValueByDigest(tx, scope, kind, digest); });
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
 return studioStageFigures(rows, stageId, budget);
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

/** Provisional owner copy for an acknowledged held route with no verified failure. Jason reviews it in the PR. */
const UNVERIFIED_SETTLE_LINE = "The provider has this job but did not confirm how it ended. You can write it off at the full reserved amount.";
async function pageFrom(db: StateDatabase, address: StudioAddress, failures: ReadonlyMap<string, StudioProviderFailureSnapshot>, unverifiable: ReadonlySet<string>, failuresChecked: boolean, nowMs: number | null): Promise<StudioSpendPage> {
 const [headline, ledger] = await Promise.all([
  readStudioProductionSpend(db, address), readStudioLedger(db, address),
 ]);
 difference(headline, sum(ledger.rows));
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
 const eligible = ledger.rows.filter((row) => row.reservedMicros > 0 && (row.actionStatus === "succeeded" || row.actionStatus === "failed" || (row.state === "acknowledged" && failures.has(row.operationId))));
 const toSettle: StudioSpendPage["toSettle"][number][] = [];
 for (const row of eligible) {
  const operation = ledger.operations.get(row.operationId)?.op;
  const savedAnswer = operation === undefined ? null : await savedInterpretationWriteOffEvidence(db, address.accountId, operation);
  if (row.state === "acknowledged" && savedAnswer === null && (!failuresChecked || unverifiable.has(row.operationId))) continue;
  const hold = row.state === "unknown" ? null : await readStudioSettlementHold(db, address.accountId, row.operationId);
 // Unknown Oxen rows wait the same six hours: with the Oxen target repo set, the reconcile adopts a job by transport digest, then polls it.
 
 const parent = operation === undefined || (row.state !== "unknown" && row.state !== "acknowledged") ? null : await db.get<Action>(hostedActionPath(address.accountId, operation.parentActionId));
 if (row.state === "unknown" && (parent === null || (operation !== undefined && oxenWriteOffHeldBack(operation, parent.updatedAtMs, nowMs)))) continue;
  let why: StudioSpendPage["toSettle"][number]["why"] | null = row.state === "unknown" ? "submission_unknown" : hold?.reason ?? null;
  const failure = row.state === "acknowledged" ? failures.get(row.operationId) : undefined;
  if (savedAnswer !== null) {
   why = "answer_saved";
  } else if (failure !== undefined) {
   if (failure.accountId !== address.accountId || failure.productionId !== address.productionId || failure.operationId !== row.operationId) continue;
   try { await verifyStudioProviderFailureInTransaction(db, failure); why = "provider_failed"; }
   catch (error) { if (!(error instanceof StateConflict)) throw error; continue; }
  } else if (row.state === "acknowledged") {
  if (operation !== undefined && unverifiedWriteOffHold(operation, parent, nowMs) !== null) why = "unverified";
  }
  if (why === null) continue;
  toSettle.push({
   operationId: row.operationId, what: studioRunWhat(row), providerName: studioProviderName(row.provider),
   reservedMicros: row.reservedMicros, reserved: studioMoney(row.reservedMicros), why,
   whyLine: why === "submission_unknown" ? "It may have reached the provider; nothing came back." :
    why === "unverified" ? UNVERIFIED_SETTLE_LINE :
    why === "answer_saved" ? "The answer was saved, but the cost is not settled. Settling it records the reserved amount as spent." :
    why === "provider_failed" ? `The provider reported this job ${failure?.status === "cancelled" ? "was cancelled" : "failed"}. Settling it records the reserved amount as spent.` : STUDIO_SETTLEMENT_HOLD_LINES[why],
  });
 }
 return {
  productionId: address.productionId, headline,
  amounts: {
   spent: studioMoney(headline.spentMicros), reserved: studioMoney(headline.reservedMicros),
   budget: headline.budgetMicros === null ? "Not set" : studioMoney(headline.budgetMicros),
   left: headline.leftMicros === null ? "Not set" : studioMoney(headline.leftMicros),
  },
  keys, keysLine, keysLabel: keys.length === 1 ? "Key this production uses" : "Keys this production uses", byStage, byCategory: byCategory.rows, toSettle,
  byStageRoundingNote: roundingNote(byStage, headline), byCategoryRoundingNote: roundingNote(byCategory.rows, headline),
  note: nonzero(earlier) || byCategory.missing ? EARLIER_WORK : null,
  empty: nonzero(headline) ? null : "Nothing spent yet.",
 };
}

/** The headline, stage budgets and lasting ledger are one transaction's view. */
export async function studioSpendPage(db: StateDatabase, address: StudioAddress, options: { readonly providerFailure?: (address: StudioAddress, operationId: string) => Promise<StudioProviderFailureSnapshot | null>; readonly now?: number } = {}): Promise<StudioSpendPage> {
 productionAddress(address);
 const failures = new Map<string, StudioProviderFailureSnapshot>();
 const unverifiable = new Set<string>();
 if (options.providerFailure !== undefined) {
  const ledger = await readStudioLedger(db, address);
  for (const row of ledger.rows) {
   if (row.state !== "acknowledged" || row.reservedMicros <= 0) continue;
   try {
    const failure = await options.providerFailure(address, row.operationId);
    if (failure !== null) failures.set(row.operationId, failure);
   } catch (error) {
    if (!(error instanceof StateConflict)) throw error;
    unverifiable.add(row.operationId);
   }
  }
 }
 return withStudioSpendRead(db, (snapshot) => pageFrom(snapshot, address, failures, unverifiable, options.providerFailure !== undefined, options.now ?? null));
}

async function libraryRowsFrom(db: StateDatabase, accountId: string, layers: readonly OperationLedgerLayer[]): Promise<readonly LedgerRow[]> {
 const unique = [...new Map(layers.map((layer) => [JSON.stringify([layer.kind, layer.id]), layer])).values()];
 const [ledger, groups] = await Promise.all([
  readStudioLedger(db, studioLibraryAddress(accountId)),
  Promise.all(unique.map((layer) => readOperationLedger(db, accountId, STUDIO_LIBRARY_PRODUCTION_ID, { layer }))),
 ]);
 const ids = new Set(groups.flat().map((entry) => entry.operationId));
 return ledger.rows.filter((row) => ids.has(row.operationId));
}

export function readStudioSharedLibrarySpend(db: StateDatabase, accountId: string, layers: readonly OperationLedgerLayer[]): Promise<{ spentMicros: number; reservedMicros: number }> {
 return withStudioSpendRead(db, async (snapshot) => sum(await libraryRowsFrom(snapshot, accountId, layers)));
}


export interface StudioAccountSpend {
 readonly monthMicros: number;
 readonly reservedMicros: number;
 readonly spentMicros: number;
 readonly amounts: { readonly month: string; readonly reserved: string; readonly spent: string };
 readonly note: string | null;
 readonly byProvider: readonly { readonly provider: string; readonly monthMicros: number; readonly reservedMicros: number; readonly month: string; readonly reserved: string }[];
}

/** Monthly spend is settled spend on work admitted in the person's calendar month. Earlier undated work stays in the total. */
export function studioAccountSpend(db: StateDatabase, accountId: string, now: number, timeZone = "UTC"): Promise<StudioAccountSpend> {
 let formatter: Intl.DateTimeFormat;
 try {
  formatter = new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric", month: "2-digit" });
 } catch {
  formatter = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", year: "numeric", month: "2-digit" });
 }
 const month = formatter.format(new Date(now));
 return withStudioSpendRead(db, async (snapshot) => {
  const storedIndex = await snapshot.get<unknown>(studioIndexPath(accountId));
  const index = storedIndex === null ? [] : parseStudioIndex(storedIndex);
  const productionIds = index.map((entry) => entry.productionId)
   .filter((id) => id !== STUDIO_LIBRARY_PRODUCTION_ID && id !== STUDIO_CHECKS_PRODUCTION_ID);
  const { rows, total } = await spendTotalsFrom(snapshot, accountId, { productionIds, allLibrary: true, includeChecks: true });
  const providers = new Map<string, { provider: string; monthMicros: number; reservedMicros: number }>();
  let monthMicros = 0;
  for (const row of rows) {
   const group = providers.get(row.provider) ?? { provider: row.provider, monthMicros: 0, reservedMicros: 0 };
   const inMonth = row.createdAtMs !== null && formatter.format(new Date(row.createdAtMs)) === month;
   if (inMonth) { monthMicros += row.spentMicros; group.monthMicros += row.spentMicros; }
   group.reservedMicros += row.reservedMicros;
   providers.set(row.provider, group);
  }
  const missing = difference(total, sum(rows));
  return {
   monthMicros, reservedMicros: total.reservedMicros, spentMicros: total.spentMicros,
   amounts: { month: studioMoney(monthMicros), reserved: studioMoney(total.reservedMicros), spent: studioMoney(total.spentMicros) },
   note: nonzero(missing) ? EARLIER_WORK : null, byProvider: [...providers.values()].map((row) => ({ ...row, month: studioMoney(row.monthMicros), reserved: studioMoney(row.reservedMicros) }))
  };
 });
}

type TotalsInput = { readonly productionIds: readonly string[]; readonly libraryScopes?: readonly OperationLedgerLayer[]; readonly allLibrary?: boolean; readonly includeChecks?: boolean };

/** Read each charged production and each requested library/checks ledger from one snapshot. */
async function spendTotalsFrom(snapshot: StateDatabase, accountId: string, input: TotalsInput): Promise<{
 readonly ids: readonly string[];
 readonly results: readonly { productionId: string; headline: StudioSpendView; ledger: LedgerReadout }[];
 readonly libraryRows: readonly LedgerRow[];
 readonly rows: readonly LedgerRow[];
 readonly total: Figures;
}> {
 const requestedIds = [...new Set(input.productionIds)];
 const records = await Promise.all(requestedIds.map((id) => snapshot.get<Production>(hostedProductionPath(accountId, id))));
 if (records.some((record, index) => record === null || record.id !== requestedIds[index])) {
  throw new StateConflict("studio production not found");
 }
 const ids = requestedIds.filter((id) => id !== STUDIO_LIBRARY_PRODUCTION_ID && id !== STUDIO_CHECKS_PRODUCTION_ID);
 const results = await Promise.all(ids.map(async (productionId) => {
  const address = { accountId, productionId };
  const [headline, ledger] = await Promise.all([readStudioProductionSpend(snapshot, address), readStudioLedger(snapshot, address)]);
  difference(headline, sum(ledger.rows));
  return { productionId, headline, ledger };
 }));
 const [libraryRows, checksRows] = await Promise.all([
  input.allLibrary ? readStudioLedger(snapshot, studioLibraryAddress(accountId)).then((ledger) => ledger.rows)
   : libraryRowsFrom(snapshot, accountId, input.libraryScopes ?? []),
  input.includeChecks ? readStudioLedger(snapshot, { accountId, productionId: STUDIO_CHECKS_PRODUCTION_ID }).then((ledger) => ledger.rows) : [],
 ]);
 const rows = [...new Map([...results.flatMap(({ ledger }) => ledger.rows), ...libraryRows, ...checksRows].map((row) => [row.operationId, row])).values()];
 const specialRows = [...new Map([...libraryRows, ...checksRows].map((row) => [row.operationId, row])).values()];
 const total = add(sum(results.map(({ headline }) => headline)), sum(specialRows));
 return { ids, results, libraryRows, rows, total };
}

/** Subtree totals include the supplied productions and distinct library operations in the supplied scopes. */
export function studioSpendTotals(db: StateDatabase, accountId: string, input: { readonly productionIds: readonly string[]; readonly libraryScopes?: readonly OperationLedgerLayer[] }): Promise<StudioSpendTotals> {
 return withStudioSpendRead(db, async (snapshot) => {
  const { ids, results, libraryRows, rows, total } = await spendTotalsFrom(snapshot, accountId, input);
  const productions = results.map(({ productionId, headline }) => ({ productionId, ...figures(headline.spentMicros, headline.reservedMicros) }));
  const libraryAmounts = sum(libraryRows);
  const library = figures(libraryAmounts.spentMicros, libraryAmounts.reservedMicros);
  const categories = categoryRows(rows, total);
  const line = !nonzero(total) ? "Nothing spent yet."
   : `${studioMoney(total.spentMicros)} spent across ${ids.length} ${ids.length === 1 ? "production" : "productions"}${nonzero(libraryAmounts) ? " and the shared library" : ""}${total.reservedMicros > 0 ? ` · ${studioMoney(total.reservedMicros)} reserved for work in progress` : ""}`;
  return {
   ...figures(total.spentMicros, total.reservedMicros), productions, library, byCategory: categories.rows,
   byCategoryRoundingNote: roundingNote(categories.rows, total), note: categories.missing ? EARLIER_WORK : null, line
  };
 });
}

/** Bound all work started by a call against the caps and budget snapshot admission enforces. */
export async function studioClassCeiling(rt: StudioRuntime, address: StudioAddress, items: readonly StudioCeilingItem[]): Promise<StudioCostCeiling> {
 if (items.length === 0 || items.some((item) => !Number.isSafeInteger(item.quantity) || item.quantity <= 0 || !Number.isSafeInteger(item.attempts) || item.attempts <= 0)) throw new StateConflict("invalid ceiling item");
 return withStudioSpendRead(rt.db, async (db): Promise<StudioCostCeiling> => {
  const record = await db.get<Production>(hostedProductionPath(address.accountId, address.productionId));
  if (record === null || record.id !== address.productionId || !isStudioState(record.state)) return { kind: "held", reason: "route_unavailable" };
  const policy = await readStudioPolicy(db, address);
  const commercial = policy.nonCommercial !== true;
  const headroom = (budget: Budget): bigint => {
   const value = BigInt(budget.limitMicros) - BigInt(budget.spentMicros);
   return value > 0n ? value : 0n;
  };
  const room = (budget: Budget): bigint => {
   const value = headroom(budget) - BigInt(budget.reservedMicros);
   return value > 0n ? value : 0n;
  };
  const validate = (budget: Budget | null): Budget | null => {
   if (budget === null) return null;
   checkedBudget(budget);
   if (typeof budget.breached !== "boolean") throw new StateConflict("invalid budget");
   return budget;
  };
  const production = validate(await db.get<Budget>(productionBudgetPath(address.accountId, address.productionId)));
  if (production === null) return { kind: "held", reason: "spend_refused" };
  if (production.breached) return { kind: "held", reason: "budget_breached" };
  if (headroom(production) === 0n) return { kind: "held", reason: "spend_refused" };
  const loaded = loadProviderCatalog();
  const catalog = rt.catalog === undefined ? loaded : {
   revision: loaded.revision, entries: rt.catalog,
   entry: (provider: string, model: string) => rt.catalog!.find((entry) => entry.provider === provider && entry.model === model),
   forClass: (operationClass: OperationClass) => rt.catalog!.filter((entry) => entry.operationClasses.includes(operationClass)),
  };
  const classCaps = new Map<OperationClass, bigint>();
  const stations = new Map<string, { budget: Budget | null; need: bigint }>();
  let total = 0n;
  let unrestricted = 0n;
  for (const item of items) {
   let cap = classCaps.get(item.operationClass);
   if (cap === undefined) {
    const ready = await studioClassReadiness(db, address.accountId, item.operationClass, { commercial, pin: null, catalog, now: (rt.clock ?? Date.now)(), draft: "any" });
    if (ready.kind !== "ready") return { kind: "held", reason: ready.kind === "no_cap" ? "spend_refused" : ready.kind === "needs_key" ? "credential_unavailable" : "route_unavailable" };
    const configured = await capIn(db, address.accountId, item.operationClass);
    if (configured.kind === "unset") return { kind: "held", reason: "spend_refused" };
    cap = BigInt(configured.maxOperationMicroUsd);
    classCaps.set(item.operationClass, cap);
   }
   const stationId = owningStation(item.operationClass, item.stageId);
   let station = stations.get(stationId);
   if (station === undefined) {
    station = { budget: validate(await db.get<Budget>(stationBudgetPath(address.accountId, address.productionId, stationId))), need: 0n };
    stations.set(stationId, station);
   }
   if (station.budget?.breached) return { kind: "held", reason: "budget_breached" };
   if (station.budget !== null && headroom(station.budget) === 0n) return { kind: "held", reason: "spend_refused" };
   const need = cap * BigInt(item.quantity) * BigInt(item.attempts);
   total += need;
   if (station.budget === null) unrestricted += need;
   else station.need += need;
  }
  let stageBound = unrestricted;
  let withinLimits = total <= room(production);
  for (const station of stations.values()) {
   if (station.budget === null) continue;
   const limit = headroom(station.budget);
   stageBound += station.need < limit ? station.need : limit;
   if (station.need > room(station.budget)) withinLimits = false;
  }
  const maximum = headroom(production) < stageBound ? headroom(production) : stageBound;
  return { kind: "priced", maximumMicros: Number(maximum), withinLimits };
 });
}
