/**
 * Fixtures that fund media the way an owner's act does: a finite call budget the work counts against. A media operation in a production
 * is admitted only under a finite price an owner confirmed for the act that started it, so a test that is about something else (a
 * generation's lifecycle, a media job's dispatch) names a budget with room, the way a decision or a call would. Tests of the price rule
 * itself use the real enqueue and name their own budgets.
 */
import { newStudioCallBudget, readStudioCallBudget, studioCallBudgetId } from "../../src/hosted/studio/call-budget.ts";
import { OPERATION_CLASSES, type OperationClass } from "../../../core/src/operation-classes.ts";
import type { StudioAddress } from "../../src/hosted/studio/controller-core.ts";
import { enqueueStudioGeneration, type StudioGenerationEnqueued, type StudioGenerationEnqueueOptions, type StudioGenerationTarget } from "../../src/hosted/studio/generation.ts";
import { enqueueStudioMediaJob, type StudioMediaEnqueueOptions, type StudioMediaJobInput } from "../../src/hosted/studio/media-jobs.ts";
import type { StateDatabase } from "../../src/hosted/production-state.ts";

/** More room than any test spends: the budget is a fixture, not the thing under test. */
export const FUNDED_CEILING_MICROS = 1_000_000_000_000;

/** Itemized fixture consent for lifecycle tests, not a stand-in for price tests. */
export function fundedCallBudget(address: StudioAddress, budgetId: string, ceilingMicros: number) {
  return newStudioCallBudget(address, budgetId, ceilingMicros, (Object.keys(OPERATION_CLASSES) as OperationClass[])
    .filter((operationClass) => OPERATION_CLASSES[operationClass].spendClass !== "analysis")
    .map((operationClass) => ({ stageId: "screening" as const, operationClass, subject: null, quantity: 1, attempts: 10_000, state: "priced" as const, maximumMicros: ceilingMicros })));
}

/** Records `decision:<id>` at a finite ceiling with nothing committed, once. Returns the budget id. */
export async function fundBudget(db: StateDatabase, address: StudioAddress, id = "test-funding", ceilingMicros = FUNDED_CEILING_MICROS): Promise<string> {
  const budgetId = studioCallBudgetId("decision", id);
  const budget = fundedCallBudget(address, budgetId, ceilingMicros);
  if (await readStudioCallBudget(db, address, budgetId) === null) await db.transaction(async (tx) => { tx.set(budget.path, budget.value); });
  return budgetId;
}

/** A generation queued under a funded budget, unless the target names its own. */
export async function enqueueFundedGeneration(db: StateDatabase, address: StudioAddress, target: StudioGenerationTarget, options: StudioGenerationEnqueueOptions): Promise<StudioGenerationEnqueued> {
  return enqueueStudioGeneration(db, address, target.spendBudgetId === undefined ? { ...target, spendBudgetId: await fundBudget(db, address) } : target, options);
}

/** A media job queued under a funded budget, unless the options name their own. */
export async function enqueueFundedMediaJob(db: StateDatabase, address: StudioAddress, input: StudioMediaJobInput, options: StudioMediaEnqueueOptions = {}): ReturnType<typeof enqueueStudioMediaJob> {
  return enqueueStudioMediaJob(db, address, input, options.spendBudgetId === undefined ? { ...options, spendBudgetId: await fundBudget(db, address) } : options);
}
