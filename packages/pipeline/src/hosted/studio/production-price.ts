/**
 * The price a still or a take of the production is bought under (L-PROD 3.6, spend authority). Every generated still and take names the
 * budget of the newest person's act that covers it, on `action.spendBudgetId`, outside the payload digest so a step's identity does not
 * change. The budget is the amount that act showed its owner, and admission counts every reservation against it. An act with no finite
 * budget covers nothing: the step is held (`spend_refused`) and the owner's Try again, which shows a price and records it, covers it. An
 * older act's budget is never used in place of a newer one: a person who sent a take back at no price has not been shown the price of the
 * earlier act's take.
 *
 * The acts that cover a still: the screening's approval and the newest Accept of the references (the inputs Sources waits for), a Sources
 * decision that rejected the shot, a Try again on the still, a model chosen on an escalation of the still. The acts that cover a take: a
 * Sources decision that approved the shot, a Takes or Shot review Send back whose notes name the shot, a Shot review decision that rejected
 * it, a Try again on the take, a model chosen on an escalation of the take. This mirrors `studioActCoverage` (the acts that cover a held
 * step) and `lipSyncBudgetOf` (the newest of the acts that confirmed a price).
 */
import { readStudioEscalationApplied } from "./applied-escalations.ts";
import { studioCallBudgetId } from "./call-budget.ts";
import { shotUnit, studioDigest, type StudioRuntime } from "./contract.ts";
import type { StudioAddress } from "./controller-core.ts";
import { studioDecisionPriceActs, studioNewestFiniteBudget, type StudioPriceAct } from "./production-audio-read.ts";
import { studioActPaths, studioAttemptHeld, studioRetryId, studioRetryRecordOf } from "./production-authority.ts";
import type { StudioProductionRead } from "./production-read.ts";
import { studioShotVideoSeconds, studioShotWork } from "./production-starts.ts";
import { studioNotedShotsOfCall, type StudioReviseStage } from "./production-revise.ts";
import { readStageCalls } from "./stage-calls.ts";
import { studioItemsCeilingMicros, studioPricedItems } from "./starts.ts";
import { studioPriceFence } from "./price-fence.ts";
import type { StudioPricedItem } from "./ceiling-types.ts";
import { STAGE_REASON_LINES, studioExactMoney } from "./stage-view.ts";

/** One act that covers a step and the budget its record is under: `decision:<challengeId>`, `stage_call:<callId>` or `retry:<retryId>`. */
export type StudioStepAct = StudioPriceAct;

/** Every act that covers this shot's still or take, with the budget each priced it under, in no particular order. */
export async function studioShotStepActs(rt: StudioRuntime, address: StudioAddress, read: StudioProductionRead, shotId: string, kind: "still" | "take"): Promise<readonly StudioStepAct[]> {
  const { db } = rt;
  const review = read.view.review;
  // Acts are listed in the order that causes them (a still follows the screening or the references accept and is judged by a Sources decision; a take follows
  // a Sources approval, is sent back by a Takes or Shot review call, and is judged by a take decision; an escalation and the owner's Try again come last), which
  // only orders acts that share one budget: acts with different budgets at one instant are ambiguous and hold the step (`studioShotStepBudget`).
  const calls: StudioStepAct[] = [];
  if (kind === "still") {
    calls.push(...studioDecisionPriceActs(review, "screening", null));
    const accepts = (await readStageCalls(db, address, "references")).filter((call) => call.call === "accept");
    for (const call of accepts) calls.push({ budgetId: studioCallBudgetId("stage_call", call.id), at: call.createdAt });
  } else {
    const shotIds = read.shots.map((item) => item.shot.id);
    for (const stage of ["takes", "shot-review"] as const satisfies readonly StudioReviseStage[]) {
      for (const call of (await readStageCalls(db, address, stage)).filter((item) => item.call === "send_back")) {
        if ((await studioNotedShotsOfCall(rt, address, stage, call.noteIds, shotIds)).has(shotId)) calls.push({ budgetId: studioCallBudgetId("stage_call", call.id), at: call.createdAt });
      }
    }
  }
  const sourcesDecisions: StudioStepAct[] = [];
  const laterDecisions: StudioStepAct[] = [];
  for (const record of review.versions) {
    for (const decision of record.decisions) {
      if (decision.actor.kind !== "person" || decision.subject.kind !== "shot" || decision.subject.shotId !== shotId) continue;
      const budgetId = studioCallBudgetId("decision", decision.challengeId);
      // Approving a still starts its take and rejecting it asks a new still (the same rule `studioActCoverage` reads).
      if (decision.stage === "still" && (decision.decision === "reject") === (kind === "still")) sourcesDecisions.push({ budgetId, at: decision.createdAt });
      else if (decision.stage === "take" && decision.decision === "reject" && kind === "take") laterDecisions.push({ budgetId, at: decision.createdAt });
      else if (decision.stage === "escalation" && decision.outcome?.kind === "execute_substitution" && "model" in decision.outcome) {
        const applied = await readStudioEscalationApplied(db, address, decision.id);
        if (applied !== null && applied.context === kind) laterDecisions.push({ budgetId, at: decision.createdAt });
      }
    }
  }
  return [...(kind === "still" ? [...calls, ...sourcesDecisions] : [...sourcesDecisions, ...calls]), ...laterDecisions, ...await studioShotRetryActs(rt, address, read, shotId, kind)];
}

/**
 * The Try agains on this step that can be told from its own history: the retry id names the hold the person saw (its time and the tries
 * the run held) and the inputs the step would run under, so each held attempt of the step names the retry that would have covered it.
 */
async function studioShotRetryActs(rt: StudioRuntime, address: StudioAddress, read: StudioProductionRead, shotId: string, kind: "still" | "take"): Promise<readonly StudioStepAct[]> {
  const run = read.view.run;
  const inputDigest = read.shots.find((item) => item.shot.id === shotId)?.attempts?.[kind].inputDigest ?? null;
  if (run === null || inputDigest === null) return [];
  const unitId = shotUnit(shotId).id;
  const stageId = kind === "still" ? "sources" : "takes";
  const acts: StudioStepAct[] = [];
  const tried = (run.attempts ?? []).filter((item) => item.unitId === unitId && item.kind === kind);
  for (const [index, attempt] of tried.entries()) {
    if (!studioAttemptHeld(attempt)) continue;
    const retryId = studioRetryId({ stageId, shotId, kind, heldAt: attempt.at, tries: index + 1, inputDigest });
    const record = studioRetryRecordOf(await rt.db.get<unknown>(studioActPaths.retry(address, retryId)), address, retryId);
    if (record !== null) acts.push({ budgetId: studioCallBudgetId("retry", retryId), at: record.createdAt });
  }
  return acts;
}

/**
 * The newest act covering this shot's still or take, and its budget when that record confirms a finite ceiling. Null holds the step. An
 * older act's budget is never taken in its place. Acts of different kinds carry no shared sequence, so two acts with different budgets at the
 * same instant leave no newest one: the step is held, and the owner's Try again (a newer act) prices it.
 */
export async function studioShotStepBudget(rt: StudioRuntime, address: StudioAddress, read: StudioProductionRead, shotId: string, kind: "still" | "take"): Promise<string | null> {
  const acts = await studioShotStepActs(rt, address, read, shotId, kind);
  return studioNewestFiniteBudget(rt.db, address, acts);
}

/** A retry is either paid at the displayed ceiling, free local work, or waiting for a price. */
export type StudioRetryPrice =
  | { readonly kind: "priced"; readonly line: string; readonly ceilingMicros: number; readonly digest: string; readonly fence: string; readonly items: readonly StudioPricedItem[] }
  | { readonly kind: "free"; readonly line: string }
  | { readonly kind: "held"; readonly line: string };

export const STUDIO_RETRY_HELD_LINE = "No price can be shown for this step yet. Set the spending limit and the cap for its class, then reload.";

/** The paid operations a held step can still start; local transforms have no items. */
export function studioRetryItems(read: StudioProductionRead, shotId: string, kind: "still" | "take") {
  const item = read.shots.find((entry) => entry.shot.id === shotId);
  const context = item?.attempts?.[kind];
  if (item === undefined || context === undefined || context.exhausted) return [];
  const work = studioShotWork(item.shot, kind);
  if (work.operationClass === null) return [];
  return [{
    stageId: kind === "still" ? "sources" as const : "takes" as const,
    operationClass: work.operationClass, subject: shotId,
    quantity: kind === "still" ? 1 : studioShotVideoSeconds(item.shot), attempts: context.budget - context.used,
  }];
}

/** The price of a Try again on a held step, bound to the retry the card names: the owner's press records exactly this amount. */
export async function studioRetryHeldPrice(rt: StudioRuntime, address: StudioAddress, read: StudioProductionRead, shotId: string, kind: "still" | "take", retryId: string): Promise<StudioRetryPrice> {
  const item = read.shots.find((entry) => entry.shot.id === shotId);
  const context = item?.attempts?.[kind];
  if (item === undefined || context === undefined) return { kind: "held", line: STUDIO_RETRY_HELD_LINE };
  if (context.exhausted) return { kind: "held", line: "Its tries are used. The call is on Shot review." };
  if (studioShotWork(item.shot, kind).mode === "transform") return { kind: "free", line: `Try again makes the ${kind} locally. No provider charge.` };
  const items = studioRetryItems(read, shotId, kind);
  const ceilingMicros = items.length === 0 ? null : await studioItemsCeilingMicros(rt, address, items);
  if (ceilingMicros === null) {
    // The spend engine reaches stage views through admission; load it after this module initializes.
    const { studioClassCeiling } = await import("./spend.ts");
    const eligibility = items.length === 0 ? null : await studioClassCeiling(rt, address, items);
    return { kind: "held", line: eligibility?.kind === "held" ? `${STAGE_REASON_LINES[eligibility.reason]} Resolve that hold, then reload to see the retry price.` : STUDIO_RETRY_HELD_LINE };
  }
  const [pricedItems, fence] = await Promise.all([studioPricedItems(rt, address, items), studioPriceFence(rt.db, address)]);
  return {
    kind: "priced",
    line: `Try again starts the ${kind}: at most ${studioExactMoney(ceilingMicros)} on your keys.`,
    ceilingMicros,
    fence, items: pricedItems,
    digest: studioDigest({ stage: kind === "still" ? "sources" : "takes", call: "retry", retryId, fence, ceilingMicros, items: pricedItems.map(({ maximumMicros: _amount, ...item }) => item) }),
  };
}
