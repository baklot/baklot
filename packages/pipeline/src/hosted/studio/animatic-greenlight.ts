import type { StudioGateRelease } from "../../../../core/src/studio/gate-release.ts";
import { z } from "zod";
import { hostedProductionPath, StateConflict, type StateDatabase, type StateTransaction } from "../production-state.ts";
import { INTENT_UNIT, type StudioBindingState } from "./contract.ts";
import { loadStudioBindingState } from "./controller.ts";
import { readStudioCallBudget, studioAnimaticBudgetId, studioCallBudgetId, studioDecisionBudgetId } from "./call-budget.ts";
import type { StudioAddress } from "./controller-core.ts";
import { studioGateBinding } from "./graph.ts";
import { STUDIO_GATE_RELEASE } from "./release-data.ts";
import { readStudioWorkFence } from "./resume-hold.ts";
import { loadStudioReviewState, studioCurrentVersion } from "./review.ts";
import { HUMAN_CURRENCY_KEYS } from "./human-currency.ts";

/** A paid animatic source was refused because the board's greenlight does not stand. Nothing was queued, reserved or sent. */
export class StudioGreenlightGone extends Error {
  constructor() {
    super("the greenlight no longer stands");
    this.name = "StudioGreenlightGone";
  }
}

/**
 * The detail of the hold a paid animatic source ends in when the greenlight does not stand where it is admitted or dispatched. It
 * marks a hold that was only about the greenlight: nothing was sent, and nothing stays reserved. A source held this way is queued
 * again, as the next attempt of its step, when it is asked for under a standing greenlight; a source held for any other reason,
 * or sent, is not.
 */
export const STUDIO_GREENLIGHT_HELD_DETAIL = "The greenlight no longer stands. Nothing was sent, and nothing stays reserved.";

/**
 * Whether the greenlight stands on this state: the current review version of the greenlight's stage (the board for picture, the
 * plan for a sound-only production) is bound to the greenlight the state computes now, so a board or a plan that changed since
 * voids it even before a new version opens, and the latest decision on that version is an approval, so a plan sent back since
 * does not stand. The state is the caller's; the review records are read now.
 */
export async function animaticSpendStillAuthorized(db: StateDatabase, address: StudioAddress, state: StudioBindingState): Promise<boolean> {
  return await animaticGreenlightDecisionId(db, address, state) !== null;
}

/** The decision that is the board's standing greenlight, or null when none stands (see `animaticSpendStillAuthorized`). The price confirmed for that decision is what the animatic's sources count against. */
export async function animaticGreenlightDecisionId(db: StateDatabase, address: StudioAddress, state: StudioBindingState): Promise<string | null> {
  const live = studioGateBinding(state, INTENT_UNIT, "greenlight");
  if (!live.ok) return null;
  const board = studioCurrentVersion(await loadStudioReviewState(db, address), (state.medium ?? "picture") === "audio" ? "plan" : "board", { kind: "production" });
  if (board === null || !HUMAN_CURRENCY_KEYS.every((key) => board.version.binding[key] === live.binding[key])) return null;
  let latest: (typeof board.decisions)[number] | undefined;
  for (const decision of board.decisions) if (decision.decision !== undefined && (latest === undefined || decision.committedSequence > latest.committedSequence)) latest = decision;
  return latest?.decision === "approve" ? latest.id : null;
}

/**
 * The gate a paid animatic source passes where it is queued and again where it is admitted: the greenlight stands on the
 * state and the review records read now. The caller reads the studio commit fence first and compares it where it commits
 * (the enqueue's transaction, the reservation), so a decision or an artifact committed after that read moves the fence and
 * refuses the commit, and one committed before it is seen here. Throws `StudioGreenlightGone` when the greenlight does not stand.
 */
export async function assertAnimaticSpendStillAuthorized(db: StateDatabase, address: StudioAddress, release: StudioGateRelease | null): Promise<void> {
  const state = await loadStudioBindingState(db, address, release ?? STUDIO_GATE_RELEASE());
  if (!await animaticSpendStillAuthorized(db, address, state)) throw new StudioGreenlightGone();
}

/**
 * The challenge of the board's standing greenlight decision, whose recorded price (`decision:<challengeId>`) is what the animatic's
 * sources count against, and whose owner re-price (`animatic:<challengeId>`) replaces it. Null when none stands.
 */
export async function animaticGreenlightChallengeId(db: StateDatabase, address: StudioAddress, release: StudioGateRelease | null): Promise<string | null> {
  const id = await animaticGreenlightDecisionId(db, address, await loadStudioBindingState(db, address, release ?? STUDIO_GATE_RELEASE()));
  const budgetId = id === null ? null : await studioDecisionBudgetId(db, address, id);
  return budgetId === null ? null : budgetId.slice("decision:".length);
}
const animaticPriceWakeSchema = z.object({
  format: z.literal("studio-animatic-price-wake-v1"),
  challengeId: z.string().min(1),
  epoch: z.string().uuid().nullable(),
  pending: z.boolean(),
  allocations: z.array(z.object({
    budgetId: z.string().min(1).max(500),
    jobs: z.array(z.object({ actionId: z.string().min(1).max(500), logicalStepId: z.string().min(1).max(500), inputDigest: z.string().min(1).max(100) }).strict()).min(1),
  }).strict()),
}).strict();
export type StudioAnimaticPriceWake = z.infer<typeof animaticPriceWakeSchema>;

export function studioAnimaticPriceWakePath(address: StudioAddress): string {
  return `${hostedProductionPath(address.accountId, address.productionId)}/animaticPrices/current`;
}

export async function readStudioAnimaticPriceWake(reader: Pick<StateTransaction, "get">, address: StudioAddress): Promise<StudioAnimaticPriceWake | null> {
  const value = await reader.get<unknown>(studioAnimaticPriceWakePath(address));
  if (value === null) return null;
  const checked = animaticPriceWakeSchema.safeParse(value);
  if (!checked.success) throw new StateConflict("invalid animatic price wake");
  return checked.data;
}


/**
 * The standing greenlight's price or its re-price only buys new sources in the work epoch that confirmed it.
 * A wake allocation additionally has to name the source. Earlier epochs need a new confirmation unless a reviewed
 * release explicitly names the work; the current Resume manifest does not name unqueued animatic sources.
 */
export async function animaticGreenlightBudgetId(db: StateDatabase, address: StudioAddress, release: StudioGateRelease | null, job?: { readonly logicalStepId: string; readonly inputDigest: string }): Promise<string | undefined> {
  const challengeId = await animaticGreenlightChallengeId(db, address, release);
  if (challengeId === null) return undefined;
  const [fence, wake] = await Promise.all([readStudioWorkFence(db, address), readStudioAnimaticPriceWake(db, address)]);
  const own = studioAnimaticBudgetId(challengeId);
  if (wake?.challengeId === challengeId && wake.epoch === fence.epoch) {
    for (let i = wake.allocations.length - 1; i >= 0; i--) {
      const allocation = wake.allocations[i]!;
      if (job === undefined ? allocation.budgetId !== own : !allocation.jobs.some((item) => item.logicalStepId === job.logicalStepId && item.inputDigest === job.inputDigest)) continue;
      const budget = await readStudioCallBudget(db, address, allocation.budgetId);
      if (budget?.ceilingMicros != null && budget.allowance !== undefined && (budget.authorizedEpoch ?? null) === fence.epoch) return allocation.budgetId;
    }
  }
  // Never rediscover the canonical re-price as an unscoped fallback after its wake ceased to apply.
  if (!wake?.allocations.some((allocation) => allocation.budgetId === own)) {
    const budget = await readStudioCallBudget(db, address, own);
    if (budget?.ceilingMicros != null && budget.allowance !== undefined && (budget.authorizedEpoch ?? null) === fence.epoch) return own;
  }
  const decision = studioCallBudgetId("decision", challengeId);
  const budget = await readStudioCallBudget(db, address, decision);
  return budget?.ceilingMicros != null && budget.allowance !== undefined && (budget.authorizedEpoch ?? null) === fence.epoch ? decision : undefined;
}
