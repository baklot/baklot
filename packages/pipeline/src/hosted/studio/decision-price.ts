/**
 * The owner's confirmed price for a member's decision (spend authority, option a: the owner confirms first).
 *
 * An approver's or a screener's decision can start paid picture work (the takes a Sources decision lets begin, the stills the screening
 * lets begin, the model an escalation chooses). The people who decide are not shown prices and do not own the production's keys, so the
 * owner is shown the price first, and confirms it for exactly what the decision starts. The member's decision is then recorded only under
 * that price: it becomes the budget of the decision (`decision:<challengeId>`), the work counts against it, and the confirmation is
 * spent by that one decision. A confirmation is for one stage and one call, a new confirmation replaces the old, and it holds only while
 * what the call starts (its digest, with no amount in it), the settings the price stands on (the price fence) and the work epoch are
 * what the owner saw. Confirming is a signed-in act of the owner without a passkey, as the editorial confirmation of #335 is.
 */
import type { CreativeStation } from "../../../../core/src/studio/common.ts";
import { OPERATION_CLASSES } from "../../../../core/src/operation-classes.ts";
import { productionMedium } from "./commission-store.ts";
import { hostedProductionPath } from "../production-state.ts";
import { assertStudioWorkActive, readStudioWorkFence } from "./resume-hold.ts";
import { studioDigest, type StudioPerson, type StudioRuntime } from "./contract.ts";
import type { StudioAddress, StudioReader } from "./controller-core.ts";
import { assertStudioPriceFence, studioPriceFence, validStudioPricedBoardStudies, type StudioPricedBoardStudy } from "./price-fence.ts";
import { readStudioDecisionNotes, studioSendBackNotesDigest } from "./production-stage-support.ts";
import { readStageCallsHead, readStageNotesHead, readStageSourceFence, stageCallFence, StudioStageCallRefused } from "./stage-calls.ts";
import { readStudioStageCallView, studioExactMoney, type StageId, type StudioPriceConfirmation, type StudioPriceConfirmations, type StudioStageViewOptions } from "./stage-view.ts";
import type { StudioPricedItem } from "./ceiling-types.ts";
import { STUDIO_GATE_RELEASE } from "./release-data.ts";
import { studioCallStartsDetailed, studioReviewRoundKey, studioStageRoundKey, studioStartsDigest, type StudioCallCeiling, type StudioStageStartsDetail } from "./starts.ts";
// The stage modules load this module through the stage view: they are loaded where a choice is priced.
import type { StudioReads } from "./views.ts";

export const STUDIO_DECISION_PRICE_FORMAT = "studio-decision-price-v1";
export type StudioDecisionCall = "accept" | "send_back" | "choose";

export interface StudioDecisionPrice {
  readonly format: typeof STUDIO_DECISION_PRICE_FORMAT;
  readonly stageId: CreativeStation;
  readonly call: StudioDecisionCall;
  readonly choice: string | null;
  /** What the call starts, with no amount in it (`whatDigest` of `starts.ts`), or the escalation choice's digest. */
  readonly whatDigest: string;
  readonly round: string | null;
  readonly items: readonly StudioPricedItem[];
  /** Exact storyboard replacements covered by this confirmation. */
  readonly boardStudies?: readonly StudioPricedBoardStudy[];
  /** Finite: what the owner's page printed. Becomes the ceiling of the decision's budget. */
  readonly ceilingMicros: number;
  /** The price fence (`price-fence.ts`) the confirmation stood on. */
  readonly fence: string;
  readonly authorizedEpoch: string | null;
  readonly person: { readonly kind: "person"; readonly accountId: string };
  readonly at: string;
}

/** One record per production, stage and call: a new confirmation replaces the old. */
export function studioDecisionPricePath(address: StudioAddress, stageId: string, call: StudioDecisionCall): string {
  return `${hostedProductionPath(address.accountId, address.productionId)}/decisionPrices/${stageId}-${call}`;
}

function validPrice(value: unknown, address: StudioAddress, stageId: string, call: StudioDecisionCall): value is StudioDecisionPrice {
  const price = value as Partial<StudioDecisionPrice> | null;
  return price !== null && typeof price === "object" && price.format === STUDIO_DECISION_PRICE_FORMAT && price.stageId === stageId && price.call === call
    && (price.choice === null || typeof price.choice === "string") && typeof price.whatDigest === "string"
    && (price.round === null || typeof price.round === "string") && Array.isArray(price.items)
    && (price.boardStudies === undefined || validStudioPricedBoardStudies(price.boardStudies))
    && Number.isSafeInteger(price.ceilingMicros) && (price.ceilingMicros as number) >= 0 && typeof price.fence === "string"
    && (price.authorizedEpoch === null || typeof price.authorizedEpoch === "string")
    && price.person?.kind === "person" && price.person.accountId === address.accountId && typeof price.at === "string";
}

/** The owner's confirmed price for this stage and call, or null when none was recorded or the record does not read as written. */
export async function readStudioDecisionPrice(reader: StudioReader, address: StudioAddress, stageId: string, call: StudioDecisionCall): Promise<StudioDecisionPrice | null> {
  const stored = await reader.get<unknown>(studioDecisionPricePath(address, stageId, call));
  return validPrice(stored, address, stageId, call) ? stored : null;
}

/** What a decision would start, and the most it can cost, read from the enumerator the owner's page is printed from. */
export interface StudioDecisionPriceQuote {
  readonly startsPaid: boolean;
  readonly whatDigest: string;
  readonly round: string | null;
  readonly items: readonly StudioPricedItem[];
  readonly boardStudies?: readonly StudioPricedBoardStudy[];
  readonly notesDigest?: string;
  readonly startsDigest?: string;
  readonly ceiling: StudioCallCeiling;
  readonly choice: string | null;
  /** The line the owner's page printed for the call, when it printed one. */
  readonly line: string | null;
}

interface PricedChoice { readonly id: string; readonly enabled: boolean; readonly maximumMicros?: number | null }

function pricedChoices(value: unknown): readonly PricedChoice[] {
  return Array.isArray(value) ? value.filter((item): item is PricedChoice => typeof item === "object" && item !== null && typeof (item as PricedChoice).id === "string") : [];
}

async function choiceWork(rt: StudioRuntime, address: StudioAddress, stageId: StageId, choice: string | null, maximum: number | null, reads: StudioReads): Promise<{ readonly round: string | null; readonly items: readonly StudioPricedItem[]; readonly whatDigest: string }> {
  // The handler imports the stage view, which imports this module, so it cannot be loaded statically here.
  const { studioEscalationPriceSubject } = await import("./production-handlers.ts");
  const [subject, round, fence] = await Promise.all([studioEscalationPriceSubject(rt, address, reads), studioReviewRoundKey(rt.db, address, "escalation"), readStudioWorkFence(rt.db, address)]);
  const items: readonly StudioPricedItem[] = subject === null || maximum === null ? [] : [{
    stageId: subject.context === "still" ? "sources" : "takes",
    operationClass: subject.context === "still" ? "shot-still" : "shot-video",
    subject: subject.shotId, quantity: subject.quantity, attempts: 2, state: "priced", maximumMicros: maximum,
  }];
  const whatDigest = studioDigest({ productionId: address.productionId, confirmedBy: address.accountId, epoch: fence.epoch, stage: stageId, call: "choose", choice, round,
    items: items.map(({ maximumMicros: _amount, ...item }) => item), uncapped: [], withheld: [] });
  return { round, items, whatDigest };
}

export async function studioDecisionPriceQuote(rt: StudioRuntime, address: StudioAddress, input: { readonly stageId: StageId; readonly call: StudioDecisionCall; readonly choice: string | null; readonly reads: StudioReads }): Promise<StudioDecisionPriceQuote> {
  if (input.call === "choose") {
    // The price of a choice is the signed maximum of that option: the ceiling its passkey consents to, never the stage's send back.
    const { studioStageModuleFor } = await import("./stages/modules.ts");
    const handler = studioStageModuleFor(input.stageId, await productionMedium(rt.db, address)).decision;
    const shown = handler === undefined ? null : await handler.view(rt, address, { kind: "person", accountId: address.accountId }, input.reads);
    const found = pricedChoices(shown?.choices).find((item) => item.id === input.choice && item.enabled);
    const maximum = typeof found?.maximumMicros === "number" ? found.maximumMicros : null;
    const work = await choiceWork(rt, address, input.stageId, input.choice, maximum, input.reads);
    return { startsPaid: maximum !== null, ...work, ceiling: work.items.length === 0 ? null : maximum, choice: input.choice, line: null };
  }
  const detail = await studioCallStartsDetailed(rt, address, input.stageId);
  const which = input.call === "accept" ? "accept" : "sendBack";
  return {
    startsPaid: detail?.startsPaidWork[which] ?? false,
    whatDigest: detail?.whatDigest?.[which] ?? studioDigest(null),
    round: detail?.pricedWork?.[which].round ?? null,
    items: detail?.pricedWork?.[which].items ?? [],
    ...(which === "sendBack" && detail?.sendBackStudies !== undefined ? { boardStudies: detail.sendBackStudies } : {}),
    ...(which === "sendBack" && detail?.sendBackNotesDigest !== undefined ? { notesDigest: detail.sendBackNotesDigest } : {}),
    ...(detail === null ? {} : { startsDigest: studioStartsDigest(detail) }),
    ceiling: detail?.ceilings[which] ?? null,
    choice: null,
    line: detail?.starts[which]?.line ?? null,
  };
}

/**
 * Whether the owner's record covers this decision as it would be prepared now: the same stage, call, choice and what it starts, the price
 * fence of the settings now, and the work epoch now. Any difference is a decision the owner did not see the price of.
 */
export function studioDecisionPriceHolds(record: StudioDecisionPrice | null, now: { readonly stageId: string; readonly call: StudioDecisionCall; readonly choice: string | null; readonly whatDigest: string; readonly fence: string; readonly epoch: string | null }): record is StudioDecisionPrice {
  return record !== null && record.stageId === now.stageId && record.call === now.call && record.choice === now.choice && record.whatDigest === now.whatDigest
    && record.fence === now.fence && record.authorizedEpoch === now.epoch;
}

/** What the owner is told when a price cannot be confirmed: nothing finite is shown for the call. */
export const STUDIO_DECISION_PRICE_NOT_ELIGIBLE = "This call has no finite price to confirm. Set the spending limit and the caps, then read the page again.";

export interface ConfirmStudioDecisionPriceInput {
  readonly person: StudioPerson;
  readonly stageId: StageId;
  readonly call: StudioDecisionCall;
  readonly choice: string | null;
  /** The digest of the page the owner was reading: a page that moved since is `view_changed`. */
  readonly viewDigest: string;
  /** The digest of the starts lines the page printed: a price that moved since is `price_changed`. */
  readonly startsDigest: string;
  readonly options: StudioStageViewOptions;
  readonly expectedEpoch?: string | null;
}

/**
 * Records the owner's confirmation of the price of one call on a decision stage. It re-reads the owner's view and refuses a page or a
 * price that moved since the owner read it, and a call with no finite number to confirm (`not_eligible`, with the page's own words).
 */
export async function confirmStudioDecisionPrice(rt: StudioRuntime, address: StudioAddress, input: ConfirmStudioDecisionPriceInput): Promise<{ readonly ceilingMicros: number }> {
  if (input.person.kind !== "person" || input.person.accountId !== address.accountId) throw new StudioStageCallRefused("not_found", "studio production not found");
  const fence = await assertStudioWorkActive(rt.db, address, input.expectedEpoch);
  const priceFence = await studioPriceFence(rt.db, address);
  const view = await readStudioStageCallView(rt, address, input.person, input.stageId, input.options);
  if (!view.decisionStage) throw new StudioStageCallRefused("not_a_decision", "this stage has no decision open");
  if (view.viewDigest !== input.viewDigest) throw new StudioStageCallRefused("view_changed", "the stage changed while it was being read");
  // The owner confirms a price their own page printed: a call whose page showed no finite number (no starts line, a hold, "unbounded") has nothing to confirm.
  const shown = input.call === "choose" ? null : (input.call === "accept" ? view.startsCeilings?.accept : view.startsCeilings?.sendBack) ?? null;
  if (input.call !== "choose" && typeof shown !== "number") throw new StudioStageCallRefused("not_eligible", STUDIO_DECISION_PRICE_NOT_ELIGIBLE, STUDIO_DECISION_PRICE_NOT_ELIGIBLE);
  if (input.call !== "choose" && input.startsDigest !== (view.startsDigest ?? "")) throw new StudioStageCallRefused("price_changed", "the price this call showed has changed");
  let choiceSnapshot: { readonly shotId: string; readonly context: "still" | "take"; readonly quantity: number; readonly maximumMicros: number } | null = null;
  if (input.call === "choose") {
    // These modules import the stage view, which imports this module; the handler digest binds the displayed shot, choices and review.
    const [{ studioStageModuleFor }, { studioEscalationPriceSubject }] = await Promise.all([import("./stages/modules.ts"), import("./production-handlers.ts")]);
    const handler = studioStageModuleFor(input.stageId, await productionMedium(rt.db, address)).decision;
    if (handler?.id !== "escalation") throw new StudioStageCallRefused("not_a_decision", "this stage has no escalation choice");
    const decision = await handler.view(rt, address, input.person, input.options.reads);
    if (decision.viewDigest !== view.decisionViewDigest) throw new StudioStageCallRefused("view_changed", "the escalation changed while it was being read");
    const selected = pricedChoices(decision.choices).find((item) => item.id === input.choice && item.enabled);
    const subject = await studioEscalationPriceSubject(rt, address, input.options.reads);
    if (subject === null || typeof selected?.maximumMicros !== "number" || !Number.isSafeInteger(selected.maximumMicros) || selected.maximumMicros < 0) {
      throw new StudioStageCallRefused("not_eligible", STUDIO_DECISION_PRICE_NOT_ELIGIBLE);
    }
    choiceSnapshot = { ...subject, maximumMicros: selected.maximumMicros };
  }
  const quote = await studioDecisionPriceQuote(rt, address, { stageId: input.stageId, call: input.call, choice: input.choice, reads: input.options.reads });
  if (!quote.startsPaid) throw new StudioStageCallRefused("not_eligible", "This call starts no paid work, so there is no price to confirm.");
  if (typeof quote.ceiling !== "number") throw new StudioStageCallRefused("not_eligible", quote.line ?? STUDIO_DECISION_PRICE_NOT_ELIGIBLE, quote.line ?? STUDIO_DECISION_PRICE_NOT_ELIGIBLE);
  if (input.call !== "choose" && (quote.ceiling !== shown || quote.startsDigest !== view.startsDigest)) throw new StudioStageCallRefused("price_changed", "the price this call showed has changed");
  if (choiceSnapshot !== null) {
    const item = quote.items[0];
    if (quote.items.length !== 1 || item?.subject !== choiceSnapshot.shotId || item.quantity !== choiceSnapshot.quantity
      || item.operationClass !== (choiceSnapshot.context === "still" ? "shot-still" : "shot-video")) {
      throw new StudioStageCallRefused("view_changed", "the escalation shot changed while its price was being read");
    }
    if (quote.ceiling !== choiceSnapshot.maximumMicros) throw new StudioStageCallRefused("price_changed", "the price this choice showed has changed");
  }
  const record: StudioDecisionPrice = {
    format: STUDIO_DECISION_PRICE_FORMAT, stageId: input.stageId, call: input.call, choice: input.choice, whatDigest: quote.whatDigest,
    round: quote.round, items: quote.items, ...(quote.boardStudies === undefined ? {} : { boardStudies: quote.boardStudies }),
    ceilingMicros: quote.ceiling, fence: priceFence, authorizedEpoch: fence.epoch, person: { kind: "person", accountId: address.accountId },
    at: new Date((rt.clock ?? Date.now)()).toISOString(),
  };
  const path = studioDecisionPricePath(address, input.stageId, input.call);
  await rt.db.transaction(async (tx) => {
    await assertStudioWorkActive(tx, address, fence.epoch);
    await assertStudioPriceFence(tx, address, priceFence);
    const [calls, notes, source] = await Promise.all([
      readStageCallsHead(tx, address, input.stageId), readStageNotesHead(tx, address, input.stageId),
      readStageSourceFence(tx, address, view.fence.source.series?.id ?? null),
    ]);
    if (studioDigest(stageCallFence(view.binding, calls, notes, source)) !== studioDigest(view.fence)) {
      throw new StudioStageCallRefused("view_changed", "the decision changed while its price was being read");
    }
    const round = input.call === "choose" ? await studioReviewRoundKey(tx, address, "escalation") : await studioStageRoundKey(tx, address, input.stageId);
    if (round !== quote.round) throw new StudioStageCallRefused("view_changed", "the review round changed while the price was being read");
    if (input.call === "send_back" && (quote.notesDigest === undefined || studioSendBackNotesDigest(await readStudioDecisionNotes(tx, address, input.stageId)) !== quote.notesDigest)) {
      throw new StudioStageCallRefused("view_changed", "the send-back notes changed while the price was being read");
    }
    tx.set(path, record);
  });
  return { ceilingMicros: quote.ceiling };
}

export const STUDIO_DECISION_PRICE_NEEDED = "An approver or a screener can decide this only after you confirm this price.";

/**
 * What the owner's page says about the price of what a member's decision on each call would start: nothing for a call that starts no
 * paid work or has no finite price, `needed` (with the Confirm button) until the owner confirms it, `confirmed` once this very work, under
 * the settings and epoch now, has been. A choice with a signed maximum is the same for its own call.
 */
export async function studioPriceConfirmations(rt: StudioRuntime, address: StudioAddress, stageId: StageId, detail: StudioStageStartsDetail | null, choices: unknown, reads: StudioReads = { release: rt.release ?? STUDIO_GATE_RELEASE(), agentGrants: [] }): Promise<StudioPriceConfirmations> {
  const [fence, work] = await Promise.all([studioPriceFence(rt.db, address), readStudioWorkFence(rt.db, address)]);
  const confirmation = async (call: StudioDecisionCall, choice: string | null, startsPaid: boolean, ceiling: StudioCallCeiling, whatDigest: string, items: readonly StudioPricedItem[]): Promise<StudioPriceConfirmation | null> => {
    if (!startsPaid || typeof ceiling !== "number") return null;
    const record = await readStudioDecisionPrice(rt.db, address, stageId, call);
    const confirmed = studioDecisionPriceHolds(record, { stageId, call, choice, whatDigest, fence, epoch: work.epoch });
    const rows = (confirmed ? record.items : items).map((item) => ({
      label: OPERATION_CLASSES[item.operationClass].job, subject: item.subject, quantity: item.quantity, attempts: item.attempts,
      state: item.state, maximum: item.maximumMicros === null ? null : studioExactMoney(item.maximumMicros),
    }));
    return confirmed
      ? { state: "confirmed", line: `You confirmed at most ${studioExactMoney(record.ceilingMicros)} for this call.`, work: rows }
      : { state: "needed", line: STUDIO_DECISION_PRICE_NEEDED, work: rows };
  };
  const acceptDigest = detail?.whatDigest?.accept ?? studioDigest(null);
  const sendBackDigest = detail?.whatDigest?.sendBack ?? studioDigest(null);
  const byChoice: Record<string, StudioPriceConfirmation> = {};
  for (const item of pricedChoices(choices)) {
    if (!item.enabled || typeof item.maximumMicros !== "number") continue;
    const choice = await choiceWork(rt, address, stageId, item.id, item.maximumMicros, reads);
    const found = await confirmation("choose", item.id, true, item.maximumMicros, choice.whatDigest, choice.items);
    if (found !== null) byChoice[item.id] = found;
  }
  return {
    accept: await confirmation("accept", null, detail?.startsPaidWork.accept ?? false, detail?.ceilings.accept ?? null, acceptDigest, detail?.pricedWork?.accept.items ?? []),
    sendBack: await confirmation("send_back", null, detail?.startsPaidWork.sendBack ?? false, detail?.ceilings.sendBack ?? null, sendBackDigest, detail?.pricedWork?.sendBack.items ?? []),
    ...(Object.keys(byChoice).length === 0 ? {} : { choices: byChoice }),
  };
}
