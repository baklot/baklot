import { productionBudgetPath, type Budget } from "../budget-state.ts";
import type { StateDatabase } from "../production-state.ts";
import { StudioAdmissionHeld } from "./admission.ts";
import type { StudioChecksBudget, StudioChecksBudgetRefusal } from "./checks-view.ts";
import { STUDIO_CHECKS_PRODUCTION_ID } from "./library.ts";

/** The sentence a judge read shows while the Checks address has no budget. */
export const CHECKS_BUDGET_UNSET = "Checks has no budget set. Set a Checks budget to run a judge read.";
/** The sentence a judge read shows when the Checks budget cannot cover it: spent, breached, or too little left. */
export const CHECKS_BUDGET_SPENT = "The Checks budget is spent. Raise it to run a judge read.";

/** A judge read refused for the Checks budget before anything was sent. `code` names which sentence applies. */
export class StudioChecksBudgetHeld extends StudioAdmissionHeld {
 constructor(readonly code: StudioChecksBudgetRefusal) {
  super("spend_refused", code === "checks_budget_unset" ? CHECKS_BUDGET_UNSET : CHECKS_BUDGET_SPENT);
  this.name = "StudioChecksBudgetHeld";
 }
}

/** Integer micro-USD as dollars: at least two decimals, and up to six when the amount needs them. */
export function dollarsOf(micros: number): string {
 const whole = Math.trunc(micros / 1_000_000);
 const fraction = String(micros % 1_000_000).padStart(6, "0").replace(/0+$/, "").padEnd(2, "0");
 return `$${whole}.${fraction}`;
}

/** What a Checks budget row leaves to spend: its ceiling less spent and reserved, never below zero. */
export function checksBudgetLeft(budget: Budget): number {
 return Math.max(0, budget.limitMicros - budget.spentMicros - budget.reservedMicros);
}

/** The Checks budget row at the checks address, or null while none is set. */
export function readChecksBudget(db: Pick<StateDatabase, "get">, accountId: string): Promise<Budget | null> {
 return db.get<Budget>(productionBudgetPath(accountId, STUDIO_CHECKS_PRODUCTION_ID));
}

/** The refusal a Checks budget gives a judge read, or null while it can spend. `quoteMicros` is the read's quoted cost, when known. */
export function checksBudgetRefusal(budget: Budget | null, quoteMicros?: number): StudioChecksBudgetRefusal | null {
 if (budget === null) return "checks_budget_unset";
 if (budget.breached || checksBudgetLeft(budget) <= 0 || (quoteMicros !== undefined && quoteMicros > checksBudgetLeft(budget))) return "checks_budget_spent";
 return null;
}

/** The budget as the Checks list and set views show it: the ceiling and what it has spent. */
export function checksBudgetView(budget: Budget | null): StudioChecksBudget {
 if (budget === null) return { set: false, limitMicros: null, ceilingLine: CHECKS_BUDGET_UNSET, spentLine: null };
 const used = budget.spentMicros + budget.reservedMicros;
 return { set: true, limitMicros: budget.limitMicros, ceilingLine: `Checks budget: ${dollarsOf(budget.limitMicros)}.`, spentLine: `${dollarsOf(used)} spent, ${dollarsOf(checksBudgetLeft(budget))} left.` };
}

/**
 * A spend hold from admission or the selector at the checks address, read as the Checks budget when the budget is the binding
 * ceiling. `facts` is null for every other address, which leaves the hold as it is.
 */
export function checksSpendHeldAs(error: unknown, facts: { readonly available: number; readonly cap: number | null; readonly breached: boolean } | null): StudioChecksBudgetHeld | null {
 if (facts === null || !(error instanceof StudioAdmissionHeld)) return null;
 if (error.reason === "budget_breached" || facts.breached) return new StudioChecksBudgetHeld("checks_budget_spent");
 // A spend refusal names the operation cap when the cap is the smaller ceiling, and the budget otherwise.
 if (error.reason === "spend_refused" && (facts.cap === null || facts.available <= facts.cap)) return new StudioChecksBudgetHeld("checks_budget_spent");
 return null;
}
