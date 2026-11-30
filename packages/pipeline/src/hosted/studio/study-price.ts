import { assertStudioWorkActive } from "./resume-hold.ts";
import { newStudioCallBudget, readStudioFiniteCallBudgetId, studioCallBudgetId, studioDecisionBudgetId, studioStudyBudgetId } from "./call-budget.ts";
import type { StudioAddress, StudioReader } from "./controller-core.ts";
import { studioDigest, type StudioPerson, type StudioRuntime } from "./contract.ts";
import { assertStudioPriceFence, studioPriceFence } from "./price-fence.ts";
import { studioExactMoney, type StudioLineLink } from "./stage-view.ts";
import { StudioStageCallRefused } from "./stage-calls.ts";
import { studioCallStartsDetailed } from "./starts.ts";
import type { StudioPricedItem } from "./ceiling-types.ts";
import { readStudioStudyRequest, type StudioStudyRequest, type StudioStudyStage } from "./study-request.ts";

/**
 * A study whose call or rejection recorded no finite price waits for one (see `study-work.ts`): the stage's page shows it held, and
 * Make again on that row prices it. The price is what the stage's start would be confirmed at now, shown on the row, and recorded under
 * `study:<stageId>:<trigger>` only when the press names the digest of what the row showed, so the study, its review and everything
 * after draw on the amount the owner was shown. A call whose most could not be known recorded no price at all.
 */

/**
 * The confirmed price a study request's work counts against, when one with a finite ceiling exists: the owner's re-price of the held
 * study (`study:<stageId>:<trigger>`), else the price its call or rejection was recorded at (`call:<id>` or `decision:<id>`). A record
 * with no ceiling is no price, so nothing is ever drawn on it.
 */
export async function studyBudgetOption(reader: StudioReader, address: StudioAddress, stageId: string, trigger: string): Promise<{ readonly spendBudgetId?: string }> {
  const [kind, ...rest] = trigger.split(":");
  const id = rest.join(":");
  const own = await readStudioFiniteCallBudgetId(reader, address, studioStudyBudgetId(stageId, trigger));
  if (own !== null) return { spendBudgetId: own };
  const budgetId = kind === "call" ? studioCallBudgetId("stage_call", id) : await studioDecisionBudgetId(reader, address, id);
  const finite = budgetId === null ? null : await readStudioFiniteCallBudgetId(reader, address, budgetId);
  return finite === null ? {} : { spendBudgetId: finite };
}

/** The waiting request of a study stage, with the budget the owner's Make again would write, or null when it is not waiting for a price. */
export async function studioStudyAwaitingPrice(reader: StudioReader, address: StudioAddress, stageId: string): Promise<{ readonly request: StudioStudyRequest; readonly budgetId: string } | null> {
  if (stageId !== "storyboard" && stageId !== "proof-of-concept") return null;
  const request = await readStudioStudyRequest(reader, address, stageId as StudioStudyStage);
  if (request === null || request.state !== "active") return null;
  if ((await studyBudgetOption(reader, address, request.stageId, request.trigger)).spendBudgetId !== undefined) return null;
  return { request, budgetId: studioStudyBudgetId(request.stageId, request.trigger) };
}

/** The line a held row shows while its study waits for a price that cannot be shown yet (no limit, no cap, a call whose most is not known). */
export const STUDIO_STUDY_PRICE_LINE = "The study waits for a confirmed price. Set the spending limit and the study's cap, then press Make again to confirm the price shown for it.";

/** What a held study row shows and what its Make again binds: the amount, the line, and the digest of what the line was about. */
export interface StudioStudyHeldPrice {
  /** Null when no finite price can be shown: Make again is not eligible. */
  readonly ceilingMicros: number | null;
  readonly line: string;
  readonly links: readonly StudioLineLink[];
  /** The digest the press names. Null with no price. */
  readonly digest: string | null;
  readonly items: readonly StudioPricedItem[];
}

/** The price a held study would be confirmed at now: its call's accept, or for the storyboard's rejection its send back. */
export async function studioStudyHeldPrice(rt: StudioRuntime, address: StudioAddress, request: StudioStudyRequest): Promise<StudioStudyHeldPrice> {
  const callStage = request.callStageId;
  const [detail, priceFence] = await Promise.all([studioCallStartsDetailed(rt, address, callStage ?? "storyboard"), studioPriceFence(rt.db, address)]);
  const which = callStage === undefined ? "sendBack" : "accept";
  const ceiling = detail?.ceilings[which] ?? null;
  if (typeof ceiling !== "number") return { ceilingMicros: null, line: STUDIO_STUDY_PRICE_LINE, links: [{ text: "Spending limits", path: "/account/limits" }], digest: null, items: [] };
  return {
    ceilingMicros: ceiling,
    line: `Make again starts the studies: at most ${studioExactMoney(ceiling)} on your keys.`,
    links: [],
    items: detail?.pricedWork?.[which].items ?? [],
    digest: studioDigest({ stageId: request.stageId, call: "study", trigger: request.trigger, fence: priceFence, what: detail?.whatDigest?.[which] ?? null }),
  };
}

/**
 * The owner's priced retry. Records the budget the waiting study draws on at the amount its row showed, only when the press names that
 * row's digest, and runs the study pass. Returns false when no study waits for a price (the caller goes on to ordinary Make again).
 */
export async function confirmStudioStudyPrice(rt: StudioRuntime, address: StudioAddress, input: { readonly person: StudioPerson; readonly stageId: string; readonly priceDigest?: string | undefined; readonly expectedEpoch?: string | null }): Promise<boolean> {
  if (input.person.kind !== "person" || input.person.accountId !== address.accountId) throw new StudioStageCallRefused("not_found", "studio production not found");
  const fence = await assertStudioWorkActive(rt.db, address, input.expectedEpoch);
  const waiting = await studioStudyAwaitingPrice(rt.db, address, input.stageId);
  if (waiting === null) return false;
  const priceFence = await studioPriceFence(rt.db, address);
  const price = await studioStudyHeldPrice(rt, address, waiting.request);
  if (price.ceilingMicros === null || price.digest === null) {
    throw new StudioStageCallRefused("not_eligible", "The study cannot be priced yet. Set the spending limit and the study's cap first.");
  }
  if (input.priceDigest !== price.digest) throw new StudioStageCallRefused("price_changed", "the price changed since this page showed it");
  const budget = newStudioCallBudget(address, waiting.budgetId, price.ceilingMicros, price.items);
  await rt.db.transaction(async (tx) => {
    await assertStudioWorkActive(tx, address, fence.epoch);
    await assertStudioPriceFence(tx, address, priceFence);
    const request = await readStudioStudyRequest(tx, address, waiting.request.stageId);
    if (request === null || request.trigger !== waiting.request.trigger) throw new StudioStageCallRefused("view_changed", "the study changed while its price was being read");
    if (await readStudioFiniteCallBudgetId(tx, address, waiting.budgetId) === null) tx.set(budget.path, budget.value);
  });
  // Loaded here: the study engine reaches generation, which the front door (this module is on its closure through the stage view) must not import.
  const { advanceStudioStudyPass } = await import("./study-work.ts");
  await advanceStudioStudyPass(rt, address, fence.epoch);
  return true;
}
