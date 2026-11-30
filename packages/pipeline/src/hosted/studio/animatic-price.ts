import type { StudioCeilingItem, StudioPricedItem } from "./ceiling-types.ts";
import { animaticGreenlightChallengeId } from "./animatic-greenlight.ts";
import { newStudioCallBudget, readStudioFiniteCallBudgetId, studioAnimaticBudgetId, studioCallBudgetId } from "./call-budget.ts";
import { studioDigest, type StudioPerson, type StudioRuntime } from "./contract.ts";
import { loadStudioBindingState } from "./controller.ts";
import type { StudioAddress } from "./controller-core.ts";
import { assertStudioPriceFence, studioPriceFence } from "./price-fence.ts";
import { STUDIO_GATE_RELEASE } from "./release-data.ts";
import { assertStudioWorkActive } from "./resume-hold.ts";
import { StudioStageCallRefused } from "./stage-calls.ts";
import { readStudioProductionSpend, studioExactMoney, type StudioLineLink } from "./stage-view.ts";
import { studioStageStartsDetailed, type StudioCallStartWork } from "./starts.ts";

/**
 * The animatic's scratch narration and temporary score are bought under the board's greenlight, at the price the greenlight was
 * confirmed with. A greenlight recorded with no finite price (no limit or cap yet, a call whose most was not known) buys nothing: the
 * sources hold with no request sent, the Animatic stage shows the price they would be bought at, and the owner's Make again records it
 * as `animatic:<greenlightChallengeId>`, only when the press names the digest of what the row showed.
 */

/** The line a held row shows while the sources wait for a price that cannot be shown yet. */
export const STUDIO_ANIMATIC_PRICE_LINE = "The animatic's sources wait for a confirmed price. Set the spending limit and the narration and score caps, then press Make again to confirm the price shown for them.";

export interface StudioAnimaticAwaitingPrice {
  readonly challengeId: string;
  /** The budget the owner's Make again writes. */
  readonly budgetId: string;
  /** The sources the greenlight would buy, as the planner names them. */
  readonly jobs: readonly { readonly logicalStepId: string; readonly inputDigest: string; readonly subject?: string; readonly stationId: StudioCeilingItem["stageId"]; readonly operationClass: StudioCeilingItem["operationClass"] }[];
}

/**
 * The standing greenlight whose sources wait for a price: a picture production's greenlight stands, a source is still needed, and neither
 * the greenlight's own price nor the owner's re-price is finite. Null otherwise.
 */
export async function studioAnimaticAwaitingPrice(rt: StudioRuntime, address: StudioAddress): Promise<StudioAnimaticAwaitingPrice | null> {
  if (rt.media === undefined || rt.editorial === undefined) return null;
  const release = rt.release ?? STUDIO_GATE_RELEASE;
  const state = await loadStudioBindingState(rt.db, address, release);
  if (state.medium === "audio") return null;
  const challengeId = await animaticGreenlightChallengeId(rt.db, address, release);
  if (challengeId === null) return null;
  const budgetId = studioAnimaticBudgetId(challengeId);
  if (await readStudioFiniteCallBudgetId(rt.db, address, budgetId) !== null || await readStudioFiniteCallBudgetId(rt.db, address, studioCallBudgetId("decision", challengeId)) !== null) return null;
  // Loaded here: the planner reaches the media engine, which the front door (this module is on its closure through the stage view) must not import.
  const { planStudioAnimaticSources } = await import("./intent-generation.ts");
  const plan = await planStudioAnimaticSources(rt, address, { pricing: true });
  if (plan.kind !== "jobs") return null;
  return {
    challengeId, budgetId,
    jobs: plan.jobs.map((job) => {
      if (job.input.stationId === null) throw new Error("a source job names no station");
      return { logicalStepId: job.logicalStepId, inputDigest: job.inputDigest, subject: job.input.result.artifactId, stationId: job.input.stationId, operationClass: job.input.operationClass };
    }),
  };
}

/** What a held animatic row shows and what its Make again binds. */
export interface StudioAnimaticHeldPrice {
  readonly ceilingMicros: number | null;
  readonly line: string;
  readonly links: readonly StudioLineLink[];
  readonly digest: string | null;
  readonly items: readonly StudioPricedItem[];
}

const NO_WORK: StudioCallStartWork = { stages: [], operations: [], agentCeilings: [], uncapped: [], withheld: [] };

/** The price the sources would be bought at now: each at one try, through the class cap admission enforces, clipped to the production's headroom. */
export async function studioAnimaticHeldPrice(rt: StudioRuntime, address: StudioAddress, waiting: StudioAnimaticAwaitingPrice): Promise<StudioAnimaticHeldPrice> {
  const [spend, priceFence] = await Promise.all([readStudioProductionSpend(rt.db, address), studioPriceFence(rt.db, address)]);
  const operations = waiting.jobs.map((job): StudioCeilingItem => ({ stageId: job.stationId, operationClass: job.operationClass, subject: job.subject ?? job.logicalStepId, quantity: 1, attempts: 1 }));
  const detail = await studioStageStartsDetailed(rt, address, { accept: { ...NO_WORK, operations }, sendBack: NO_WORK }, { budgetMicros: spend.budgetMicros, spentMicros: spend.spentMicros });
  const ceiling = detail?.ceilings.accept ?? null;
  if (typeof ceiling !== "number") return { ceilingMicros: null, line: STUDIO_ANIMATIC_PRICE_LINE, links: [{ text: "Spending limits", path: "/account/limits" }], digest: null, items: [] };
  return {
    ceilingMicros: ceiling,
    line: `Make again starts the animatic's sources: at most ${studioExactMoney(ceiling)} on your keys.`,
    links: [],
    items: detail?.pricedWork?.accept.items ?? [],
    digest: studioDigest({ stageId: "animatic", call: "make_again", challengeId: waiting.challengeId, fence: priceFence, jobs: waiting.jobs.map((job) => [job.logicalStepId, job.inputDigest]), what: detail?.whatDigest?.accept ?? null }),
  };
}

/**
 * The owner's priced retry of a held animatic source. Records `animatic:<greenlightChallengeId>` at the amount the row showed and starts
 * the animatic again. Returns false when no animatic source waits for a price (the caller goes on to ordinary Make again). Refuses a
 * price that is not finite, a press that names another digest than the row's, and a greenlight that no longer stands.
 */
export async function confirmStudioAnimaticPrice(rt: StudioRuntime, address: StudioAddress, input: { readonly person: StudioPerson; readonly stageId: string; readonly priceDigest?: string | undefined; readonly expectedEpoch?: string | null }): Promise<boolean> {
  if (input.stageId !== "animatic") return false;
  if (input.person.kind !== "person" || input.person.accountId !== address.accountId) throw new StudioStageCallRefused("not_found", "studio production not found");
  const fence = await assertStudioWorkActive(rt.db, address, input.expectedEpoch);
  const waiting = await studioAnimaticAwaitingPrice(rt, address);
  if (waiting === null) return false;
  const priceFence = await studioPriceFence(rt.db, address);
  const price = await studioAnimaticHeldPrice(rt, address, waiting);
  if (price.ceilingMicros === null || price.digest === null) throw new StudioStageCallRefused("not_eligible", "The animatic's sources cannot be priced yet. Set the spending limit and the caps first.");
  if (input.priceDigest !== price.digest) throw new StudioStageCallRefused("price_changed", "the price changed since this page showed it");
  const budget = newStudioCallBudget(address, waiting.budgetId, price.ceilingMicros, price.items);
  await rt.db.transaction(async (tx) => {
    await assertStudioWorkActive(tx, address, fence.epoch);
    await assertStudioPriceFence(tx, address, priceFence);
    if (await readStudioFiniteCallBudgetId(tx, address, waiting.budgetId) === null) tx.set(budget.path, budget.value);
  });
  // Loaded here: the continuation reaches the media engine, which the front door must not import.
  const { advanceStudioAnimaticAfterAct } = await import("./animatic-continuation.ts");
  await advanceStudioAnimaticAfterAct(rt, address, fence.epoch);
  return true;
}
