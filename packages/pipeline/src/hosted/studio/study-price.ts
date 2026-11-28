import { assertStudioWorkActive } from "./resume-hold.ts";
import { newStudioCallBudget, readStudioCallBudget, studioCallBudgetId, studioDecisionBudgetId } from "./call-budget.ts";
import type { StudioAddress, StudioReader } from "./controller-core.ts";
import type { StudioPerson, StudioRuntime } from "./contract.ts";
import { assertStudioPriceFence, studioPriceFence } from "./price-fence.ts";
import { StudioStageCallRefused } from "./stage-calls.ts";
import { studioCallStartsDetailed } from "./starts.ts";
import { readStudioStudyRequest, type StudioStudyRequest, type StudioStudyStage } from "./study-request.ts";

/**
 * A study whose call or rejection recorded no price waits for one (see `study-work.ts`): the stage's page shows it held, and
 * Make again on that row prices it. The price is what the stage's start would be confirmed at now, recorded under the budget the
 * waiting request already names, so the study, its review and everything after draw on the amount the owner is shown.
 */

/** The waiting request of a study stage, with the budget it will draw on, or null when it is not waiting for a price. */
export async function studioStudyAwaitingPrice(reader: StudioReader, address: StudioAddress, stageId: string): Promise<{ readonly request: StudioStudyRequest; readonly budgetId: string } | null> {
  if (stageId !== "storyboard" && stageId !== "proof-of-concept") return null;
  const request = await readStudioStudyRequest(reader, address, stageId as StudioStudyStage);
  if (request === null || request.state !== "active") return null;
  const [kind, ...rest] = request.trigger.split(":");
  const id = rest.join(":");
  const budgetId = kind === "call" ? studioCallBudgetId("stage_call", id) : await studioDecisionBudgetId(reader, address, id);
  if (budgetId === null || await readStudioCallBudget(reader, address, budgetId) !== null) return null;
  return { request, budgetId };
}

/** The line a held row shows while its study waits for a price. */
export const STUDIO_STUDY_PRICE_LINE = "The study waits for a confirmed price. Set the spending limit and the study's cap, then press Make again to confirm the price shown for it.";

/**
 * The owner's priced retry. Records the budget the waiting study draws on at the amount its start would be confirmed at now and
 * runs the study pass. Returns false when no study waits for a price (the caller goes on to ordinary Make again).
 */
export async function confirmStudioStudyPrice(rt: StudioRuntime, address: StudioAddress, input: { readonly person: StudioPerson; readonly stageId: string; readonly expectedEpoch?: string | null }): Promise<boolean> {
  if (input.person.kind !== "person" || input.person.accountId !== address.accountId) throw new StudioStageCallRefused("not_found", "studio production not found");
  const fence = await assertStudioWorkActive(rt.db, address, input.expectedEpoch);
  const waiting = await studioStudyAwaitingPrice(rt.db, address, input.stageId);
  if (waiting === null) return false;
  const priceFence = await studioPriceFence(rt.db, address);
  // A rejection's study is priced as the storyboard's rejection; a call's, as its stage's accept.
  const callStage = waiting.request.callStageId;
  const detail = await studioCallStartsDetailed(rt, address, callStage ?? "storyboard");
  const ceiling = callStage === undefined ? detail?.ceilings.sendBack : detail?.ceilings.accept;
  if (ceiling === undefined || ceiling === null) {
    throw new StudioStageCallRefused("not_eligible", "The study cannot be priced yet. Set the spending limit and the study's cap first.");
  }
  const budget = newStudioCallBudget(address, waiting.budgetId, ceiling === "unbounded" ? null : ceiling);
  await rt.db.transaction(async (tx) => {
    await assertStudioWorkActive(tx, address, fence.epoch);
    await assertStudioPriceFence(tx, address, priceFence);
    const request = await readStudioStudyRequest(tx, address, waiting.request.stageId);
    if (request === null || request.trigger !== waiting.request.trigger) throw new StudioStageCallRefused("view_changed", "the study changed while its price was being read");
    if (await readStudioCallBudget(tx, address, waiting.budgetId) === null) tx.create(budget.path, budget.value);
  });
  // Loaded here: the study engine reaches generation, which the front door (this module is on its closure through the stage view) must not import.
  const { advanceStudioStudyPass } = await import("./study-work.ts");
  await advanceStudioStudyPass(rt, address, fence.epoch);
  return true;
}
