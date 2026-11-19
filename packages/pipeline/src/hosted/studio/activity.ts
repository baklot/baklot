import { StateConflict, type StateDatabase } from "../production-state.ts";
import { loadProviderCatalog } from "../provider-catalog.ts";
import type { StudioAddress } from "./controller-core.ts";
import { STUDIO_CHECKS_PRODUCTION_ID, STUDIO_LIBRARY_PRODUCTION_ID } from "./library.ts";
import { readStudioLedger } from "./provider-views.ts";
import { studioProviderName, studioRunWhat, withStudioSpendRead } from "./spend.ts";
import { readStudioProductionSpend, studioDayMonth, studioMoney } from "./stage-view.ts";

export interface StudioActivityRun {
 readonly what: string;
 readonly who: string;
 readonly atMs: number | null;
 readonly cost: string | null;
}
export interface StudioActivitySource {
 readonly id: string;
 read(db: StateDatabase, address: StudioAddress): Promise<readonly StudioActivityRun[]>;
}
export interface StudioActivityView {
 readonly runs: readonly { readonly what: string; readonly who: string; readonly when: string; readonly cost: string }[];
 readonly note: string | null;
 readonly empty: string | null;
}

export const STUDIO_ACTIVITY_SOURCES: readonly StudioActivitySource[] = [{
 id: "operations",
 async read(db, address) {
  const ledger = await readStudioLedger(db, address);
  const catalog = ledger.rows.length === 0 ? null : loadProviderCatalog();
  return ledger.rows.map((row) => {
   let cost: string | null = null;
   if (row.basis === "pending") {
    cost = `${studioMoney(row.reservedMicros)} reserved${row.state === "unknown" ? ", may have reached the provider" : ""}`;
   } else if (row.basis === "provisional") {
    cost = `${studioMoney(row.spentMicros)}, from the listed rate`;
   } else if (row.basis === "write_off") {
    cost = `${studioMoney(row.spentMicros)}, settled at the amount reserved`;
  } else if (row.basis === "unverified") {
   cost = "Written off without confirmation. The full reserved amount was charged.";
   } else if (row.basis === "actual") {
    cost = studioMoney(row.spentMicros);
   }
   const name = catalog?.entry(row.provider, row.model)?.name ?? "Not recorded";
   return { what: studioRunWhat(row), who: `${name} on ${studioProviderName(row.provider)}`, atMs: row.createdAtMs, cost };
  });
 },
}];

/** Formats dates on the server; sources without a recorded date or cost state that explicitly. */
export function formatStudioActivityRuns(runs: readonly StudioActivityRun[], options: { readonly timeZone?: string; readonly now?: number } = {}): StudioActivityView["runs"] {
 let timeZone = options.timeZone || "UTC";
 try { new Intl.DateTimeFormat("en-GB", { timeZone }); } catch { timeZone = "UTC"; }
 const year = new Intl.DateTimeFormat("en-GB", { year: "numeric", timeZone });
 const currentYear = year.format(new Date(options.now ?? Date.now()));
 return [...runs].sort((a, b) => (b.atMs ?? -1) - (a.atMs ?? -1)).map(({ what, who, atMs, cost }) => {
  const date = atMs === null ? null : new Date(atMs);
  const when = date === null || !Number.isFinite(date.getTime()) ? "Not recorded"
   : `${studioDayMonth(date.toISOString(), timeZone)}${year.format(date) === currentYear ? "" : ` ${year.format(date)}`}`;
  return { what, who, when, cost: cost ?? "Not recorded" };
 });
}

/** Activity and its completeness note are read from the same transaction as the production total. */
export async function studioActivity(db: StateDatabase, address: StudioAddress, options: { readonly timeZone?: string; readonly now?: number } = {}): Promise<StudioActivityView> {
 if (address.productionId === STUDIO_LIBRARY_PRODUCTION_ID || address.productionId === STUDIO_CHECKS_PRODUCTION_ID) {
  throw new StateConflict("activity requires a production address");
 }
 return withStudioSpendRead(db, async (snapshot) => {
  const [headline, ledger, sources] = await Promise.all([
   readStudioProductionSpend(snapshot, address), readStudioLedger(snapshot, address),
   Promise.all(STUDIO_ACTIVITY_SOURCES.map((source) => source.read(snapshot, address))),
  ]);
  let spent = 0, reserved = 0;
  for (const row of ledger.rows) {
   spent += row.spentMicros;
   reserved += row.reservedMicros;
   if (!Number.isSafeInteger(spent) || !Number.isSafeInteger(reserved)) throw new StateConflict("activity spend amount overflow");
  }
  if (spent > headline.spentMicros || reserved > headline.reservedMicros) throw new StateConflict("activity exceeds production total");
  const runs = formatStudioActivityRuns(sources.flat(), options);
  const incomplete = spent < headline.spentMicros || reserved < headline.reservedMicros;
  return {
   runs,
   note: incomplete ? "Earlier work is counted in the total and is not listed here yet." : null,
   empty: runs.length === 0 && !incomplete ? "Nothing has run yet." : null,
  };
 });
}
