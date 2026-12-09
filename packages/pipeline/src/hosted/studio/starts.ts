import { OPERATION_CLASSES, type OperationClass } from "../../../../core/src/operation-classes.ts";
import type { CreativeStation, HumanStage, StatusReasonCode } from "../../../../core/src/studio/common.ts";
import type { StateDatabase, StateTransaction } from "../production-state.ts";
import { studioDigest, studioReviewHeadPath, type StudioRuntime } from "./contract.ts";
import { readAgentExecutor, reholdUnconfirmedEditorialWork, type AgentExecutorChoice } from "./agent-executor.ts";
import { productionMedium } from "./commission-store.ts";
import { nowOf, type StudioAddress, type StudioReader } from "./controller-core.ts";
import type { StudioCeilingItem, StudioCostCeiling, StudioPricedItem } from "./ceiling-types.ts";
import { readStudioProductionSpend, STAGE_REASON_LINES, studioExactMoney, type StudioLineLink, type StudioStageStarts } from "./stage-view.ts";
import type { StudioAgentTaskLookup } from "./agent-availability.ts";
import { effectiveStageDefinition, loadStudioStageRegistry } from "./stage-registry.ts";
import { studioStudyForCall, studioStudyForRejection, type StudioStudyStage } from "./study-request.ts";
import { loadStudioAgentTasks } from "./agent-instructions.ts";
import { AGENT_WORK_ATTEMPT_LIMIT } from "./agent-answers.ts";
import { readStageAgentState } from "./agent-records.ts";
import { isStudioEditorialStage, STUDIO_EDITORIAL_PRICE_LINE } from "./call-budget.ts";
import { readStudioWorkFence } from "./resume-hold.ts";
import { readStudioDecisionNotes, studioSendBackNotesDigest } from "./production-stage-support.ts";
import type { StudioAgentWorkRecord } from "../../../../core/src/studio/agent-work.ts";
import type { StudioAgentPreviewDeadline } from "./agent-work.ts";

/** Collect clock-dependent preview facts without changing the price or its digest. */
export type StudioCallDeadlineSink = (deadline: StudioAgentPreviewDeadline) => void;

/** The pricing enumerator needs the prospective jobs' spend shape, not the study engine. */
type StudioProspectiveStudyPlan =
 | { readonly kind: "waiting"; readonly reason: string }
 | { readonly kind: "complete" }
 | { readonly kind: "jobs"; readonly jobs: readonly { readonly input: { readonly stationId: CreativeStation | null; readonly operationClass: OperationClass; readonly result: { readonly artifactId: string } }; readonly workDigest?: string }[] };

/** Work actually started by one call, including separately priced hosted-agent work. */
export interface StudioCallStartWork {
 readonly stages: readonly CreativeStation[];
 readonly operations: readonly StudioCeilingItem[];
 readonly agentCeilings: readonly StudioCostCeiling[];
 /** Paid work the call also starts that admission debits no call budget for (a review of something the owner wrote): not in the price, and covered only by the production's spending limits. */
 readonly uncapped: readonly StudioCeilingItem[];
 /**
  * What the call also starts that cannot be bounded before it runs, in words ("agent work whose inputs are resolved only when it runs, priced then"). A
  * call with any of these prints no number: a partial maximum would be read as the ceiling.
  */
 readonly withheld: readonly string[];
 /** Exact requests priced prospectively, not generic operation-class estimates. */
 readonly prepriced?: readonly StudioPricedItem[];
 readonly studies?: readonly { readonly artifactId: string; readonly workDigest: string }[];
}

export interface StudioCallStartPlans {
 readonly accept: StudioCallStartWork;
 readonly sendBack: StudioCallStartWork;
}

type StartLine = { readonly line: string; readonly links: readonly StudioLineLink[] };
/**
 * What a call records as its confirmed price: the amount its line prints, `"unbounded"` when the line said the most it can cost is
 * not known (the person confirmed knowing that), and null where nothing was confirmed (no limit set, nothing can start yet). The
 * studies a call starts wait for the first two.
 */
export type StudioCallCeiling = number | "unbounded" | null;
const UNBOUNDED = "unbounded" as const;

/** A starts line with the amount it prints in microdollars, null where it prints none. The amount is what the call records as its confirmed price. */
type StartOf = StartLine & { readonly ceilingMicros: StudioCallCeiling };

function joinNames(names: readonly string[]): string {
 if (names.length === 1) return names[0]!;
 if (names.length === 2) return `${names[0]} and ${names[1]}`;
 return `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

function heldLink(reason: StatusReasonCode): readonly StudioLineLink[] {
 if (reason === "credential_unavailable" || reason === "route_unavailable") return [{ text: "Keys", path: "/account/providers" }];
 if (reason === "spend_refused" || reason === "budget_breached") return [{ text: "Spending limits", path: "/account/limits" }];
 return [];
}

/**
 * What the printed price covers and what it does not, in the words the page shows beside it (the PR description repeats them).
 * The number is enforced for the studies and agent reads a call starts (`call-budget.ts`); the work below is started by other
 * acts, which record no price: the owner's candidate accept or send back, work started by a version, a commission or an
 * approval, and a decision recorded outside the passkey step. A study a Resume releases keeps the budget of the call that
 * requested it, so it is not on this list.
 */
export const STUDIO_PRICE_COVERS = "This price covers the studies and agent reads this call starts.";
export const STUDIO_PRICE_EXCLUDES = "It does not cap work you authorize separately, such as accepting or sending back an agent's proposal, a new version of your own, the review of something you wrote yourself, or a decision recorded another way.";
export const STUDIO_PRICE_SCOPE = `${STUDIO_PRICE_COVERS} ${STUDIO_PRICE_EXCLUDES}`;
export const STUDIO_AUDIO_PRICE_SCOPE = `This price covers the listening rough sources and the other priced work this call starts. ${STUDIO_PRICE_EXCLUDES}`;
/**
 * Said after a price when the same action also starts reviews it does not cover. It names no author: those reviews are of work
 * the owner wrote (no call budget) or of work an earlier call's price already covers, and the sentence is true for both.
 */
export const STUDIO_UNCAPPED_REVIEWS = "Other reviews this action starts are not included in this price: they draw on your production's spending limits or on a price already set earlier.";
/** The whole line when only such reviews start: there is no price to print. */
export const STUDIO_UNCAPPED_ONLY_ACCEPT = "Accepting starts reviews that no price here covers. They draw on your production's spending limits or on a price already set earlier.";
export const STUDIO_UNCAPPED_ONLY_SEND_BACK = "Sending it back starts reviews that no price here covers. They draw on your production's spending limits or on a price already set earlier.";
/** A call whose most cannot be shown has no limit of its own; the production's spending limits, station limits and caps per operation still apply to every provider reservation. */
export const STUDIO_NO_CAP = "No extra limit is set for this call; your production's spending limits still apply.";

/** Render only a bounded ceiling. A hold is not a zero-price estimate. */
export function studioStartLine(input: StartLineInput): StartLine | null {
 const start = studioStartOf(input);
 return start === null ? null : { line: start.line, links: start.links };
}

interface StartLineInput {
 readonly call: "accept" | "send_back";
 readonly labels: readonly string[];
 readonly budgetMicros: number | null;
 readonly spentMicros: number;
 readonly ceilings: readonly StudioCostCeiling[];
 readonly withheld?: readonly string[];
 /** The call also starts paid work that is in no price (reviews of something the owner wrote). */
 readonly uncapped?: boolean;
 readonly priceScope?: string;
}

function studioStartOf(input: StartLineInput): StartOf | null {
 const withheld = input.withheld ?? [];
 const uncapped = input.uncapped === true;
 if (input.ceilings.length === 0 && withheld.length === 0 && !uncapped) return null;
 // Only reviews of the owner's own work: there is no number to print and no budget to cap them, only the production's limits. The
 // headline names nothing, because everything it could name is outside any price.
 if (input.ceilings.length === 0 && withheld.length === 0) {
  if (input.budgetMicros === null) return { line: `${input.call === "accept" ? "Accepting" : "Sending it back"} starts reviews that no price here covers. Nothing can be spent until you set a spending limit.`, links: [{ text: "Spending limits", path: "/account/limits" }], ceilingMicros: null };
  return { line: input.call === "accept" ? STUDIO_UNCAPPED_ONLY_ACCEPT : STUDIO_UNCAPPED_ONLY_SEND_BACK, links: [], ceilingMicros: null };
 }
 if (input.labels.length === 0) throw new Error("priced work has no stage");
 const names = joinNames(input.labels);
 const lead = input.call === "accept" ? `Accepting starts ${names}` : "Sending it back starts a new version";
 // Never a partial number as if it were the ceiling: what cannot be bounded is named where the number would be.
 if (withheld.length > 0) return { line: `${lead}. The most it can cost is not known in advance. Also starts ${joinNames(withheld)}. ${STUDIO_NO_CAP}`, links: [], ceilingMicros: UNBOUNDED };
 const held = input.ceilings.filter((ceiling): ceiling is Extract<StudioCostCeiling, { kind: "held" }> => ceiling.kind === "held");
 const priced = input.ceilings.filter((ceiling): ceiling is Extract<StudioCostCeiling, { kind: "priced" }> => ceiling.kind === "priced");
 if (priced.length === 0 && held.length === 0) return {
  line: `${lead}. Your connected assistant makes ${input.call === "accept" ? "them" : "it"}, so the studio charges nothing.`, links: [], ceilingMicros: null,
 };
 if (input.budgetMicros === null) return { line: `${lead}. Nothing can be spent until you set a spending limit.`, links: [{ text: "Spending limits", path: "/account/limits" }], ceilingMicros: null };
 if (!Number.isSafeInteger(input.budgetMicros) || !Number.isSafeInteger(input.spentMicros) || input.spentMicros < 0 || input.budgetMicros < 0) throw new Error("invalid spending limit");
 if (priced.length === 0) {
  const reason = held[0]!.reason;
  return { line: `${lead}. It cannot start yet: ${STAGE_REASON_LINES[reason]}`, links: heldLink(reason), ceilingMicros: null };
 }
 if (priced.some((ceiling) => !Number.isSafeInteger(ceiling.maximumMicros) || ceiling.maximumMicros < 0)) throw new Error("invalid start ceiling");
 const total = priced.reduce((sum, ceiling) => sum + BigInt(ceiling.maximumMicros), 0n);
 const remaining = BigInt(Math.max(0, input.budgetMicros - input.spentMicros));
 // The amount admission enforces, to the microdollar: rounding it up would print a price above the limit that is set.
 const ceilingMicros = Number(total < remaining ? total : remaining);
 const shown = studioExactMoney(ceilingMicros);
 const suffix = held.length === 0 ? "" : ` Some work cannot start yet: ${STAGE_REASON_LINES[held[0]!.reason]}`;
 return { line: `${lead}: at most ${shown} on the production owner's keys.${suffix} ${input.priceScope ?? STUDIO_PRICE_SCOPE}${uncapped ? ` ${STUDIO_UNCAPPED_REVIEWS}` : ""}`, links: held.length === 0 ? [] : heldLink(held[0]!.reason), ceilingMicros };
}

/** The caller supplies the actual stage hook's operation list and each triggered agent ceiling. */
export async function studioStageStarts(rt: StudioRuntime, address: StudioAddress, plans: StudioCallStartPlans, budget: { readonly budgetMicros: number | null; readonly spentMicros: number }): Promise<StudioStageStarts | null> {
 return (await studioStageStartsDetailed(rt, address, plans, budget))?.starts ?? null;
}

/** The starts lines, and beside them the amount each prints, which a call records as its confirmed price. */
export interface StudioCallWork { readonly round: string | null; readonly items: readonly StudioPricedItem[] }

export interface StudioStageStartsDetail {
 readonly starts: StudioStageStarts;
 readonly ceilings: { readonly accept: StudioCallCeiling; readonly sendBack: StudioCallCeiling };
 /**
  * Whether each call starts any paid work at all, priced or not. The check on who may authorize a decision reads this, not the
  * price: work that is in no price still reserves production funds.
  */
 readonly startsPaidWork: { readonly accept: boolean; readonly sendBack: boolean };
 /**
  * The digest of what each call starts (its stages, operations, uncapped and withheld work) with no amount in it, so production spending
  * moving does not change it. A price an owner confirms for a member's decision is bound to it.
  */
 readonly whatDigest?: { readonly accept: string; readonly sendBack: string };
 readonly pricedWork?: { readonly accept: StudioCallWork; readonly sendBack: StudioCallWork };
 readonly sendBackNotesDigest?: string;
 readonly sendBackStudies?: readonly { readonly artifactId: string; readonly workDigest: string }[];
 readonly quoteWorkId?: string;
 readonly quoteExecutor?: AgentExecutorChoice;
}

/** Bind the displayed line and its item identities; a held make keeps its existing work-specific digest. */
export function studioStartsDigest(detail: StudioStageStartsDetail): string {
 if (detail.quoteWorkId !== undefined) return studioDigest({ starts: detail.starts, workId: detail.quoteWorkId, executor: detail.quoteExecutor });
 return detail.whatDigest === undefined ? studioDigest(detail.starts) : studioDigest({ starts: detail.starts, what: detail.whatDigest });
}

export async function studioStageStartsDetailed(rt: StudioRuntime, address: StudioAddress, plans: StudioCallStartPlans, budget: { readonly budgetMicros: number | null; readonly spentMicros: number }): Promise<StudioStageStartsDetail | null> {
 const registry = loadStudioStageRegistry();
 const medium = await productionMedium(rt.db, address);
 const line = async (call: "accept" | "send_back", work: StudioCallStartWork): Promise<StartOf | null> => {
  // The headline names the stations the price covers: reviews outside it are named in their own sentence.
  const ids = [...new Set([...work.stages, ...work.operations.map((item) => item.stageId)])];
  if (ids.length === 0 && work.withheld.length > 0) throw new Error("withheld work names no stage");
  const stageLabels = ids.map((id) => {
   const stage = registry.byId[id];
   if (stage === undefined) throw new Error(`unknown start stage ${id}`);
   if (medium !== "audio") return stage.label;
   const scope = { medium, form: null, story: null } as const;
   const effective = effectiveStageDefinition(registry, id, scope);
   const shown = effective.notApplicable?.go ?? id;
   return effectiveStageDefinition(registry, shown, scope).definition.label;
  });
  const labels = medium === "audio" ? [...new Set(stageLabels)] : stageLabels;
  const groups = new Map<string, StudioCeilingItem[]>();
  for (const item of work.operations) {
   const key = `${item.stageId}\u0000${item.operationClass}`;
   const group = groups.get(key) ?? [];
   group.push(item);
   groups.set(key, group);
  }
 const { studioClassCeiling } = await import("./spend.ts");
 const ceilings = [...work.agentCeilings, ...await Promise.all([...groups.values()].map((items) => studioClassCeiling(rt, address, items))), ...(work.prepriced ?? []).map((item): StudioCostCeiling => ({ kind: "priced", maximumMicros: item.maximumMicros!, withinLimits: true }))];
  const audioSources = medium === "audio" && work.operations.some((item) => item.operationClass === "scratch-narration" || item.operationClass === "temp-score");
  return studioStartOf({ call, labels, budgetMicros: budget.budgetMicros, spentMicros: budget.spentMicros, ceilings, withheld: work.withheld, uncapped: work.uncapped.length > 0, ...(audioSources ? { priceScope: STUDIO_AUDIO_PRICE_SCOPE } : {}) });
 };
 const [accept, sendBack, acceptItems, sendBackItems, fence] = await Promise.all([
  line("accept", plans.accept), line("send_back", plans.sendBack),
  studioPricedItems(rt, address, plans.accept.operations).then((items) => [...items, ...(plans.accept.prepriced ?? [])]), studioPricedItems(rt, address, plans.sendBack.operations).then((items) => [...items, ...(plans.sendBack.prepriced ?? [])]),
  readStudioWorkFence(rt.db, address),
 ]);
 if (accept === null && sendBack === null) return null;
 const plain = (start: StartOf | null): StartLine | null => start === null ? null : { line: start.line, links: start.links };
 const pricedWork = { accept: { round: null, items: acceptItems }, sendBack: { round: null, items: sendBackItems } };
 return { starts: { accept: plain(accept), sendBack: plain(sendBack) }, ceilings: { accept: accept?.ceilingMicros ?? null, sendBack: sendBack?.ceilingMicros ?? null }, startsPaidWork: { accept: startsPaid(plans.accept), sendBack: startsPaid(plans.sendBack) }, pricedWork, whatDigest: { accept: whatDigestOf(address, fence.epoch, null, "accept", pricedWork.accept, plans.accept), sendBack: whatDigestOf(address, fence.epoch, null, "send_back", pricedWork.sendBack, plans.sendBack) } };
}

const NO_WORK: StudioCallStartWork = { stages: [], operations: [], agentCeilings: [], uncapped: [], withheld: [] };

/** Whether a call starts any paid work: priced, in no price, or not yet knowable. */
function startsPaid(work: StudioCallStartWork): boolean {
 return work.operations.length > 0 || (work.prepriced?.length ?? 0) > 0 || work.uncapped.length > 0 || work.agentCeilings.length > 0 || work.withheld.length > 0;
}

/**
 * Whether a call starts media: work that needs a finite price an owner confirmed. Analysis (agent text, model reads, gates) keeps PR #328's
 * standing limits and is not in it. A detail with no priced work reads as every paid start.
 */
export function studioStartsMedia(detail: Pick<StudioStageStartsDetail, "pricedWork" | "startsPaidWork">, which: "accept" | "sendBack"): boolean {
 if (detail.pricedWork === undefined) return detail.startsPaidWork[which];
 return detail.pricedWork[which].items.some((item) => OPERATION_CLASSES[item.operationClass]?.spendClass !== "analysis");
}

/**
 * The most a set of operations can cost through the class caps and the production's headroom admission enforces, or null when no finite
 * price can be shown for it (no limit set, a hold). The amount a retry, a re-price or a decision records as its confirmed price.
 */
export async function studioItemsCeilingMicros(rt: StudioRuntime, address: StudioAddress, operations: readonly StudioCeilingItem[]): Promise<number | null> {
 const spend = await readStudioProductionSpend(rt.db, address);
 const detail = await studioStageStartsDetailed(rt, address, { accept: { ...NO_WORK, operations }, sendBack: NO_WORK }, { budgetMicros: spend.budgetMicros, spentMicros: spend.spentMicros });
 const ceiling = detail?.ceilings.accept ?? null;
 return typeof ceiling === "number" ? ceiling : null;
}

/** Recomputes the shown ceiling in the transaction that records a confirmation: a price that moved since the page was read is refused, not recorded. */
export async function assertStudioPriceCeiling(tx: StateTransaction, rt: StudioRuntime, address: StudioAddress, items: readonly StudioPricedItem[], ceiling: number): Promise<void> {
 const db: StateDatabase = {
  get: tx.get.bind(tx),
  transaction: (body) => body(tx),
  listActions: async () => { throw new Error("actions are unavailable in a price transaction"); },
 };
 const { StudioStageCallRefused } = await import("./stage-calls.ts");
 const operations = items.map(({ stageId, operationClass, subject, quantity, attempts }) => ({
  stageId, operationClass, quantity, attempts, ...(subject === null ? {} : { subject }),
 }));
 if (await studioItemsCeilingMicros({ ...rt, db }, address, operations) !== ceiling) {
  throw new StudioStageCallRefused("price_changed", "the price this call showed has changed");
 }
}

/** Class readiness is retained for every item, including held work excluded from the printed amount. */
export async function studioPricedItems(rt: StudioRuntime, address: StudioAddress, items: readonly StudioCeilingItem[]): Promise<readonly StudioPricedItem[]> {
 if (items.length === 0) return [];
 // Static import cycles through admission and the stage view back into this module.
 const { studioClassCeiling } = await import("./spend.ts");
 return Promise.all(items.map(async (item) => {
  const ceiling = await studioClassCeiling(rt, address, [item]);
  return { ...item, subject: item.subject ?? null, state: ceiling.kind, maximumMicros: ceiling.kind === "priced" ? ceiling.maximumMicros : null };
 }));
}

/** The current review version and subjects, independent of work epochs and price amounts. */
export async function studioReviewRoundKey(reader: StudioReader, address: StudioAddress, humanStage: HumanStage): Promise<string | null> {
 const head = await reader.get<{ readonly current: Readonly<Record<string, number>> } | null>(studioReviewHeadPath(address.accountId, address.productionId));
 const entries = Object.entries(head?.current ?? {}).filter(([key]) => key.startsWith(`${humanStage}|`)).sort(([a], [b]) => a.localeCompare(b));
 return entries.length === 0 ? null : studioDigest(entries);
}

export async function studioStageRoundKey(reader: StudioReader, address: StudioAddress, stageId: CreativeStation): Promise<string | null> {
 const medium = await productionMedium(reader, address);
 const stage = effectiveStageDefinition(loadStudioStageRegistry(), stageId, { medium, form: null, story: null }).definition;
 const humanStage = stageId === "shot-review" ? "take" : stage.decision?.humanStage;
 return humanStage === undefined ? null : studioReviewRoundKey(reader, address, humanStage);
}

function whatDigestOf(address: StudioAddress, epoch: string | null, stageId: CreativeStation | null, call: Call, priced: StudioCallWork, work: StudioCallStartWork, notesDigest?: string): string {
 const items = priced.items.map(({ maximumMicros: _amount, ...item }) => item);
 return studioDigest({ productionId: address.productionId, confirmedBy: address.accountId, epoch, stage: stageId, call, choice: null, round: priced.round, stages: work.stages, items, uncapped: work.uncapped, withheld: work.withheld, ...(work.studies === undefined ? {} : { studies: work.studies }), ...(notesDigest === undefined ? {} : { notesDigest }) });
}
/** The id the preview gives the call the owner has not yet made. */
const PREVIEW_CALL_ID = "call_preview";
type Call = "accept" | "send_back";

/**
 * The study a call starts and the acceptance it would record. An owner's call goes through `studioStudyForCall`, and the
 * storyboard's rejection, which is a decision and not a stage call, through `studioStudyForRejection`: the same two
 * mappings the engine starts studies from.
 */
function studyOfCall(stageId: CreativeStation, call: Call): { readonly stage: StudioStudyStage; readonly accepts: "shot-plan" | "directions" | null } | null {
 const study = studioStudyForCall({ stageId, call, callId: PREVIEW_CALL_ID });
 if (study !== null) return { stage: study.stageId, accepts: call === "accept" && (study.callStageId === "shot-plan" || study.callStageId === "directions") ? study.callStageId : null };
 if (stageId === "storyboard" && call === "send_back") return { stage: studioStudyForRejection(PREVIEW_CALL_ID).stageId, accepts: null };
 return null;
}


/**
 * The reads a piece of finished work is read by: each enabled read of the stage that is not a gate read and is not made by
 * the same role that made the work (an agent does not read its own work). The engine queues them when the work finishes.
 */
function readsOf(lookup: StudioAgentTaskLookup, stageId: CreativeStation, madeBy: string | null): number {
 return (lookup(stageId)?.reads ?? []).filter((read) => read.enabled && !read.gate && read.role !== madeBy).length;
}

/**
 * The listening rough can start when the last of its three inputs is accepted. Price the missing sources against the same
 * accepted bindings and current artifacts the continuation reads, with only the call being previewed assumed accepted.
 */
async function listeningStarts(rt: StudioRuntime, address: StudioAddress, stageId: CreativeStation, call: Call): Promise<{ readonly items: readonly StudioCeilingItem[]; readonly withheld: readonly string[] }> {
 const none = { items: [], withheld: [] } as const;
 if (call !== "accept" || !["shot-plan", "pages", "bridges"].includes(stageId) || rt.media?.tool?.listeningRough === undefined) return none;
 if (await productionMedium(rt.db, address) !== "audio") return none;
 const [
  { loadStudioBindingState }, { STUDIO_GATE_RELEASE }, { animaticSpendStillAuthorized },
  { readStudioCommission }, { loadStageBindingSource, stageBindingFrom, readStageCalls, readStageCallsHead, stageCallState },
  { studioArtifactCurrency }, { validateAudioRelation }, { validateCast }, { validateVoiceDirection }, { validateDirections },
  { listeningRoughLoudness, studioListeningRoughSources, StudioListeningRoughRefused },
 ] = await Promise.all([
  import("./controller.ts"), import("./release-data.ts"), import("./animatic-greenlight.ts"),
  import("./commission-store.ts"), import("./stage-calls.ts"), import("./graph.ts"),
  import("../../../../core/src/studio/documents/audio-relation.ts"), import("../../../../core/src/studio/documents/cast.ts"),
  import("../../../../core/src/studio/documents/voice-direction.ts"), import("../../../../core/src/studio/documents/directions.ts"),
  import("./audio/listening-rough.ts"),
 ]);
 const release = rt.release ?? STUDIO_GATE_RELEASE();
 const [state, commission, source] = await Promise.all([
  loadStudioBindingState(rt.db, address, release), readStudioCommission(rt.db, address), loadStageBindingSource(rt.db, address, release),
 ]);
 if (state.medium !== "audio" || !state.audioPlan?.ok) return none;
 if (state.artifacts.get("animatic")?.animatic?.audio && studioArtifactCurrency(state, "animatic").current) return none;
 if (stageId !== "shot-plan" && !await animaticSpendStillAuthorized(rt.db, address, state)) return none;
 const scope = { medium: "audio" as const, form: commission?.form ?? null, story: commission?.story ?? null, seriesId: source.source.series?.id ?? null };
 const registry = loadStudioStageRegistry();
 for (const id of ["pages", "bridges"] as const) {
  if (id === stageId) continue;
  const stage = effectiveStageDefinition(registry, id, scope).definition;
  const head = await readStageCallsHead(rt.db, address, id);
  const binding = await stageBindingFrom(rt.db, address, source, stage, scope);
  const current = stageCallState(await readStageCalls(rt.db, address, id, head), binding.digest);
  if (current?.call !== "accept" || studioDigest(await readStageCallsHead(rt.db, address, id)) !== studioDigest(head)) return none;
 }
 const plan = state.audioPlan.plan;
 try { listeningRoughLoudness(plan); }
 catch (error) { if (error instanceof StudioListeningRoughRefused) return none; throw error; }
 const voice = validateVoiceDirection(state.artifacts.get("voice-direction")?.content);
 const cast = validateCast(state.artifacts.get("cast")?.content);
 const directions = validateDirections(state.artifacts.get("directions")?.content);
 if (!state.artifacts.has("script") || !state.artifacts.has("recording-plan")
  || !voice.valid || !cast.valid || !directions.valid || !directions.value.chosen || !directions.value.alternatives[directions.value.chosen]) return none;
 if (!state.artifacts.has("production-plan")) return { items: [], withheld: ["the listening rough whose plan is compiled when this call runs"] };
 const narrator = cast.value.members.find((member) => member.role === "narrator");
 if (!narrator || narrator.role !== "narrator" || (narrator.provider !== "elevenLabs" && narrator.provider !== "atlasCloud")) return none;
 const recordings = [...plan.recordings].sort((a, b) => a.order - b.order);
 for (let index = 1; index < recordings.length; index++) {
  const from = recordings[index - 1]!.id, to = recordings[index]!.id;
  const relation = validateAudioRelation(state.artifacts.get(`audio-relation/${from}~${to}`)?.content);
  if (!relation.valid || relation.value.from !== from || relation.value.to !== to) return none;
 }
 try {
  const sources = studioListeningRoughSources(state);
  return {
   items: sources.map((item) => ({ stageId: item.stationId, operationClass: item.operationClass, subject: item.artifactId, quantity: 1, attempts: 1 })),
   withheld: [],
  };
 } catch (error) {
  if (error instanceof StudioListeningRoughRefused) return none;
  throw error;
 }
}

/** What one call can start: bounded operations, and what is started that cannot be bounded. Everything the preview prints comes from here. */
export interface StudioCallEnumeration {
 readonly stages: readonly CreativeStation[];
 readonly items: readonly StudioCeilingItem[];
 /** Paid starts admission debits no call budget for: not in `items`, so not in the price. */
 readonly uncapped: readonly StudioCeilingItem[];
 readonly withheld: readonly string[];
 readonly studies?: readonly { readonly artifactId: string; readonly workDigest: string }[];
}

/**
 * THE enumerator of everything a stage call can start, transitively, as hosted work that spends:
 *
 * - the studies the call starts, named by the study planner itself on the state the call would leave (a current study starts
 *   none; the notes a send back would send count; the storyboard's rejection counts), each at one attempt;
 * - the reads of those studies: when a study finishes, the engine replays the call and queues the stage's reads of it;
 * - the hosted agent work (makers, revisions, reads) the agent engine proposes for the call as if recorded, and the gate reads
 *   the same pass links, each at every attempt the work is allowed (a second, separately capped operation follows an answer
 *   that could not be used);
 * - the reads of the makers' and revisions' results, queued when the work finishes;
 * - the scratch narration and temporary score the animatic buys once the greenlight stands, which any call starts when it
 *   stands and the storyboard's accept starts by making it stand.
 *
 * With a connected assistant as executor no agent work spends. What cannot be resolved before it runs is returned as
 * `withheld`, never priced as nothing.
 */
export async function enumerateStudioCallStarts(rt: StudioRuntime, address: StudioAddress, stageId: CreativeStation, call: Call, taskFor?: StudioAgentTaskLookup, prospectiveStudies?: StudioProspectiveStudyPlan, onDeadline?: StudioCallDeadlineSink): Promise<StudioCallEnumeration> {
 const at = new Date(nowOf(rt)).toISOString();
 const hosted = (await readAgentExecutor(rt.db, address.accountId)).choice === "studio";
 const { AGENT_WORK_ATTEMPT_LIMIT } = await import("./agent-answers.ts");
 const tasks = (await import("./agent-instructions.ts")).loadStudioAgentTasks();
 const lookup: StudioAgentTaskLookup = taskFor ?? ((id) => tasks[id]);
 const items: StudioCeilingItem[] = [];
 const uncapped: StudioCeilingItem[] = [];
 const stages: CreativeStation[] = [];
 const studies: { artifactId: string; workDigest: string }[] = [];
 const withheld: string[] = [];
 // The reads queued when work of `stage` finishes, `count` pieces of it, each at every attempt it is allowed.
 const readsAfter = (stage: CreativeStation, count: number, madeBy: string | null): void => {
  const reads = readsOf(lookup, stage, madeBy);
  if (reads > 0) items.push({ stageId: stage, operationClass: "model-review", quantity: reads * count, attempts: AGENT_WORK_ATTEMPT_LIMIT });
 };

 // Studies, and the reads of the studies when they finish.
 const target = studyOfCall(stageId, call);
 if (target !== null) {
  const [{ planStudioStudies }, { studioAssumedSend }] = await Promise.all([import("./intent-generation.ts"), import("./study-feedback.ts")]);
  const sends = call === "send_back" ? await studioAssumedSend(rt, address, target.stage, PREVIEW_CALL_ID, at) : [];
  // A send back with no note to send cannot be made, so it starts nothing.
  if (call !== "send_back" || sends.length > 0) {
   const plan = prospectiveStudies !== undefined && stageId === "shot-plan" && call === "accept"
    ? prospectiveStudies : await planStudioStudies(rt, address, target.stage, { assume: { callId: PREVIEW_CALL_ID, accepts: target.accepts, sends } });
   if (prospectiveStudies !== undefined && stageId === "shot-plan" && call === "accept" && plan.kind === "waiting") {
    stages.push("storyboard"); withheld.push("storyboard studies whose inputs are not ready");
   }
   if (stageId === "storyboard" && call === "send_back" && plan.kind === "waiting") {
    stages.push("storyboard"); withheld.push("storyboard replacement studies whose inputs are not ready");
   }
   if (plan.kind === "jobs") {
    for (const job of plan.jobs) {
     if (stageId === "storyboard" && call === "send_back") {
      if (typeof job.workDigest !== "string" || !/^sha256:[a-f0-9]{64}$/.test(job.workDigest)) {
       stages.push("storyboard"); withheld.push("storyboard replacement studies whose work is not identified");
      } else studies.push({ artifactId: job.input.result.artifactId, workDigest: job.workDigest });
     }
     if (job.input.stationId === null) throw new Error("a study job names no station");
     items.push({ stageId: job.input.stationId, operationClass: job.input.operationClass, subject: job.input.result.artifactId, quantity: 1, attempts: 1 });
    }
    if (hosted) readsAfter(target.stage, plan.jobs.length, null);
   }
  }
 }

 // Narration, Music and Sound effects: the units a Send back on them remakes, and the units an Accept of their input stages lets them make.
 // Each is one admitted operation, charged to this call's budget by the driver that queues it, so the price shown is the cap admission enforces.
 const [{ studioAudioCallItems }, { STUDIO_GATE_RELEASE: gateRelease }] = await Promise.all([import("./production-audio-stage.ts"), import("./release-data.ts")]);
 for (const item of await studioAudioCallItems({ rt, address, reads: { release: rt.release ?? gateRelease(), agentGrants: [] } }, stageId, call)) {
  items.push(item);
  if (!stages.includes(item.stageId)) stages.push(item.stageId);
 }

 // Picture work: the media the called stage's own hook names (takes, stills sent back), and the first stills the call that completes Sources' inputs starts.
 // Each is one admitted operation charged to the decision or call that starts it, so the price shown is the cap admission enforces.
 {
  // Loaded here, not at the top: the production read reaches the engine, which the front door's import closure must not include.
  const { studioModuleStartItems, studioFirstStillCallItems } = await import("./production-call-starts.ts");
  const pictureCtx = { rt, address, reads: { release: rt.release ?? gateRelease(), agentGrants: [] } };
  items.push(...await studioModuleStartItems(pictureCtx, stageId, call), ...await studioFirstStillCallItems(pictureCtx, stageId, call));
 }

 // Hosted agent work, the gate reads, and the reads of what the work makes.
 if (hosted) {
  const { previewStudioCallAgentWork } = await import("./agent-work.ts");
  const preview = await previewStudioCallAgentWork(rt, address, { stageId, call, person: { kind: "person", accountId: address.accountId }, at }, lookup);
  for (const deadline of preview.deadlines) onDeadline?.(deadline);
  for (const start of preview.starts) {
   // Work admission debits no call budget for (a read of something the owner wrote) is not part of the price, but it is paid work.
   (start.billed ? items : uncapped).push({ stageId: start.stageId, operationClass: start.operationClass, quantity: 1, attempts: AGENT_WORK_ATTEMPT_LIMIT });
   if (start.kind !== "read") readsAfter(start.stageId, 1, start.role);
  }
  if (preview.unresolved) { withheld.push("agent work whose inputs are resolved only when it runs, priced then"); stages.push(stageId); }
  // The intent pass an accepted call runs first can compile the plan and queue a gate, whose judge the agent pass then links under
  // the same call. Where the pass can say which judges it would queue they are priced. A gate that is not in the store yet is new:
  // the work the agent pass starts once it exists cannot be seen, and neither can what a compile will write, so a call whose pass
  // will make either, or cannot say, prints no number.
  const [{ prepareStudioIntentContinuation }, { outstandingStudioActions }, { STUDIO_GATE_ACTION_KIND }] = await Promise.all([import("./loop.ts"), import("./controller-core.ts"), import("./kind.ts")]);
  const intent = await prepareStudioIntentContinuation(rt, address);
  const stored = (await outstandingStudioActions(rt.db, address)).filter((action) => action.kind === STUDIO_GATE_ACTION_KIND).map((action) => action.payload as { readonly gate?: unknown; readonly authority?: unknown });
  const queued = intent.gates.filter((gate) => !preview.starts.some((start) => start.kind === "read" && start.gate && start.stageId === gate.stationId && start.role === gate.role));
  for (const gate of queued) items.push({ stageId: gate.stationId, operationClass: gate.operationClass, quantity: 1, attempts: AGENT_WORK_ATTEMPT_LIMIT });
  const created = intent.gates.some((gate) => !stored.some((action) => action.gate === gate.gate && action.authority === "agent"));
  if (intent.state === "unresolved" || created || intent.compiler?.willChange === true) {
   withheld.push("the judges and agent work the intent pass queues, priced when it runs");
   stages.push(stageId);
  }
 }

 // The animatic's sources, bought once the greenlight stands.
 if (rt.media !== undefined && rt.editorial !== undefined && !(stageId === "storyboard" && call === "send_back")) {
  const [{ planStudioAnimaticSources }, { animaticSpendStillAuthorized }, { loadStudioBindingState }, { STUDIO_GATE_RELEASE }] = await Promise.all([
   import("./intent-generation.ts"), import("./animatic-greenlight.ts"), import("./controller.ts"), import("./release-data.ts"),
  ]);
  const standing = (stageId === "storyboard" && call === "accept") || await animaticSpendStillAuthorized(rt.db, address, await loadStudioBindingState(rt.db, address, rt.release ?? STUDIO_GATE_RELEASE()));
  if (standing) {
   const sources = await planStudioAnimaticSources(rt, address, { pricing: true });
   if (sources.kind === "jobs") {
    for (const job of sources.jobs) {
     if (job.input.stationId === null) throw new Error("a source job names no station");
     items.push({ stageId: job.input.stationId, operationClass: job.input.operationClass, subject: job.input.result.artifactId, quantity: 1, attempts: 1 });
    }
   }
  }
 }
 const audio = await listeningStarts(rt, address, stageId, call);
 items.push(...audio.items);
 if (audio.withheld.length > 0) { stages.push("screening"); withheld.push(...audio.withheld); }
 const orderedStudies = studies.sort((a, b) => a.artifactId < b.artifactId ? -1 : a.artifactId > b.artifactId ? 1 : 0);
 if (orderedStudies.some((study, index) => index > 0 && orderedStudies[index - 1]!.artifactId === study.artifactId)) {
  stages.push("storyboard"); withheld.push("storyboard replacement studies whose work is ambiguous");
 }
 return { stages, items, uncapped, withheld, ...(stageId === "storyboard" && call === "send_back" ? { studies: orderedStudies } : {}) };
}

async function workOf(rt: StudioRuntime, address: StudioAddress, stageId: CreativeStation, call: Call, taskFor: StudioAgentTaskLookup | undefined, prospectiveStudies?: StudioProspectiveStudyPlan, onDeadline?: StudioCallDeadlineSink): Promise<StudioCallStartWork> {
 const found = await enumerateStudioCallStarts(rt, address, stageId, call, taskFor, prospectiveStudies, onDeadline);
 return found.items.length === 0 && found.uncapped.length === 0 && found.withheld.length === 0 && found.studies === undefined ? NO_WORK : { stages: found.stages, operations: found.items, agentCeilings: [], uncapped: found.uncapped, withheld: found.withheld, ...(found.studies === undefined ? {} : { studies: found.studies }) };
}
/** What accepting and sending back a stage would start, for the stage's decision call. The agent tasks default to the shipped ones the engine runs. */
export async function studioCallStartPlans(rt: StudioRuntime, address: StudioAddress, stageId: CreativeStation, taskFor?: StudioAgentTaskLookup, prospectiveStudies?: StudioProspectiveStudyPlan, onDeadline?: StudioCallDeadlineSink): Promise<StudioCallStartPlans> {
 const [accept, sendBack] = await Promise.all([workOf(rt, address, stageId, "accept", taskFor, prospectiveStudies, onDeadline), workOf(rt, address, stageId, "send_back", taskFor, undefined, onDeadline)]);
 return { accept, sendBack };
}

/** The starts lines printed before a stage call: the call's work, through the cost ceiling admission enforces. */
export async function studioCallStarts(rt: StudioRuntime, address: StudioAddress, stageId: CreativeStation, taskFor?: StudioAgentTaskLookup): Promise<StudioStageStarts | null> {
 return (await studioCallStartsDetailed(rt, address, stageId, taskFor))?.starts ?? null;
}

/** The starts lines and the amounts they print, read once so that what a call records is what its page showed. */
export async function studioCallStartsDetailed(rt: StudioRuntime, address: StudioAddress, stageId: CreativeStation, taskFor?: StudioAgentTaskLookup, prospectiveStudies?: StudioProspectiveStudyPlan, onDeadline?: StudioCallDeadlineSink, prepricedAccept?: readonly StudioPricedItem[]): Promise<StudioStageStartsDetail | null> {
 const basePlans = await studioCallStartPlans(rt, address, stageId, taskFor, prospectiveStudies, onDeadline);
 if (prepricedAccept?.some((item) => item.state !== "priced" || item.maximumMicros === null || !Number.isSafeInteger(item.maximumMicros) || item.maximumMicros <= 0 || item.quantity !== 1 || item.attempts !== 2 || item.operationClass !== "gate-instrument" || item.subject === null)) throw new Error("invalid prospective gate price");
 if (prepricedAccept !== undefined && new Set(prepricedAccept.map((item) => item.subject)).size !== prepricedAccept.length) throw new Error("duplicate prospective gate price");
 if (prepricedAccept !== undefined && basePlans.accept.operations.some((item) => item.operationClass === "gate-instrument")) throw new Error("gate work is already priced");
 const plans = prepricedAccept === undefined ? basePlans : { ...basePlans, accept: { ...basePlans.accept, prepriced: prepricedAccept, stages: [...new Set([...basePlans.accept.stages, ...prepricedAccept.map((item) => item.stageId)])] } };
 const none = (work: StudioCallStartWork): boolean => !startsPaid(work);
 const editorialNoSend = isStudioEditorialStage(stageId) && none(plans.sendBack);
 if (none(plans.accept) && none(plans.sendBack) && !editorialNoSend) return null;
 const spend = await readStudioProductionSpend(rt.db, address);
 const detail = await studioStageStartsDetailed(rt, address, plans, { budgetMicros: spend.budgetMicros, spentMicros: spend.spentMicros });
 const [round, fence, notes] = await Promise.all([studioStageRoundKey(rt.db, address, stageId), readStudioWorkFence(rt.db, address), readStudioDecisionNotes(rt.db, address, stageId)]);
 const sendBackNotesDigest = studioSendBackNotesDigest(notes);
 const pricedWork = detail?.pricedWork === undefined ? undefined : {
  accept: { ...detail.pricedWork.accept, round }, sendBack: { ...detail.pricedWork.sendBack, round },
 };
 const identified = detail === null || pricedWork === undefined ? detail : {
  ...detail, pricedWork, sendBackNotesDigest, ...(plans.sendBack.studies === undefined ? {} : { sendBackStudies: plans.sendBack.studies }), whatDigest: {
  accept: whatDigestOf(address, fence.epoch, stageId, "accept", pricedWork.accept, plans.accept), sendBack: whatDigestOf(address, fence.epoch, stageId, "send_back", pricedWork.sendBack, plans.sendBack, sendBackNotesDigest),
  }
 };
 if (!editorialNoSend) return identified;
 return {
  ...identified,
  starts: { accept: identified?.starts.accept ?? null, sendBack: { line: "Sending it back starts no hosted work.", links: [] } },
  ceilings: { accept: identified?.ceilings.accept ?? null, sendBack: 0 },
  startsPaidWork: { accept: identified?.startsPaidWork.accept ?? false, sendBack: false },
 };
}
/** The current unpriced maker, including makes deferred until media facts or a later policy choice. */
export async function studioEditorialHeldMake(rt: StudioRuntime, address: StudioAddress, stageId: CreativeStation): Promise<StudioAgentWorkRecord | null> {
 if (!isStudioEditorialStage(stageId)) return null;
 await reholdUnconfirmedEditorialWork(rt, address);
 const state = await readStageAgentState(rt.db, address, stageId);
 if (state.candidate?.state === "current") return null;
 const pending = state.work.filter((work) => work.kind !== "read" && (work.state === "queued" || work.state === "running" || work.state === "held" || work.state === "unusable"))
  .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
 return pending?.kind === "make" && pending.state === "held" && pending.hold?.detail === STUDIO_EDITORIAL_PRICE_LINE ? pending : null;
}

/** Bound this make and each independent read of its result at the same per-attempt caps as admission. */
export async function studioEditorialHeldMakeStartsDetailed(rt: StudioRuntime, address: StudioAddress, work: StudioAgentWorkRecord): Promise<StudioStageStartsDetail | null> {
 const executor = await readAgentExecutor(rt.db, address.accountId);
 const tasks = loadStudioAgentTasks();
 const task = tasks[work.stageId];
 const valid = work.kind === "make" && task?.make?.enabled === true && task.make.role === work.role;
 if (valid && executor.choice === "assistant") return {
  quoteWorkId: work.workId, quoteExecutor: executor,
  starts: { accept: { line: "Making this starts your connected assistant. The studio charges nothing.", links: [] }, sendBack: null },
  ceilings: { accept: 0, sendBack: null }, startsPaidWork: { accept: false, sendBack: false },
 };
 const reads = valid ? readsOf((id) => tasks[id], work.stageId, work.role) : 0;
 const operations: StudioCeilingItem[] = valid ? [
  { stageId: work.stageId, operationClass: "agent-authoring", quantity: 1, attempts: AGENT_WORK_ATTEMPT_LIMIT },
  ...(reads ? [{ stageId: work.stageId, operationClass: "model-review" as const, quantity: reads, attempts: AGENT_WORK_ATTEMPT_LIMIT }] : []),
 ] : [];
 // spend reaches the front door through admission, so load it after this module initializes.
 const { studioClassCeiling } = await import("./spend.ts");
 const ceiling = operations.length > 0 ? await studioClassCeiling(rt, address, operations) : null;
 const spend = await readStudioProductionSpend(rt.db, address);
 const stage = loadStudioStageRegistry().byId[work.stageId];
 const shown = valid && ceiling?.kind === "priced" ? studioStartOf({
  call: "accept", labels: [stage.label],
  budgetMicros: spend.budgetMicros, spentMicros: spend.spentMicros, ceilings: [ceiling]
 }) : null;
 if (shown === null || typeof shown.ceilingMicros !== "number") {
  return {
   starts: { accept: { line: "This make waits until a finite price is available. Check Spending limits and provider keys, then return to confirm it.", links: [{ text: "Spending limits", path: "/account/limits" }, { text: "Keys", path: "/account/providers" }] }, sendBack: null },
   ceilings: { accept: null, sendBack: null }, startsPaidWork: { accept: true, sendBack: false }, quoteWorkId: work.workId, quoteExecutor: executor
  };
 }
 return {
  quoteWorkId: work.workId, quoteExecutor: executor, starts: { accept: { line: shown.line.replace(/^Accepting starts /, "Making ").replace(STUDIO_PRICE_SCOPE, "This price caps this make and its agent reads."), links: shown.links }, sendBack: null },
  ceilings: { accept: shown.ceilingMicros, sendBack: null }, startsPaidWork: { accept: true, sendBack: false }
 };
}


/** Price the work a candidate's acceptance or send-back can start. */
export async function studioEditorialCandidateStartsDetailed(rt: StudioRuntime, address: StudioAddress, stageId: CreativeStation, hasOpenCandidateNote = true): Promise<StudioStageStartsDetail | null> {
 const plans = await studioCallStartPlans(rt, address, stageId);
 const hosted = (await readAgentExecutor(rt.db, address.accountId)).choice === "studio";
 const tasks = loadStudioAgentTasks();
 const gateReads = hosted && (stageId === "cut" || stageId === "sound-edit")
  ? (tasks.continuity?.reads ?? []).filter((read) => read.enabled && read.gate).length : 0;
 const followOnStages: readonly CreativeStation[] = stageId === "cut" || stageId === "sound-edit"
  ? ["cut", "sound-edit", "cut-review"] : [stageId];
 const advisory = hosted ? followOnStages.flatMap((stage) => (tasks[stage]?.reads ?? [])
  .filter((read) => read.enabled && !read.gate)
  .map(() => ({ stageId: stage, operationClass: "model-review" as const, quantity: 1, attempts: AGENT_WORK_ATTEMPT_LIMIT }))) : [];
 const base = {
  ...plans.accept,
  operations: [...plans.accept.operations, ...advisory,
   ...(gateReads === 0 ? [] : [{ stageId: "continuity" as const, operationClass: "model-review" as const, quantity: gateReads, attempts: AGENT_WORK_ATTEMPT_LIMIT }])],
 };
 // Candidate notes are not ordinary-version notes, so the hypothetical stage call cannot discover this revision.
 const revise = tasks[stageId]?.revise;
 const destination = revise?.at ?? stageId;
 const reviseReads = revise?.enabled ? (tasks[destination]?.reads ?? []).filter((read) => read.enabled && !read.gate && read.role !== revise.role).length : 0;
 const sendBack = !hasOpenCandidateNote ? NO_WORK : hosted && revise?.enabled ? {
  ...plans.sendBack,
  operations: [...plans.sendBack.operations,
   { stageId: destination, operationClass: "agent-authoring" as const, quantity: 1, attempts: AGENT_WORK_ATTEMPT_LIMIT },
   ...(reviseReads === 0 ? [] : [{ stageId: destination, operationClass: "model-review" as const, quantity: reviseReads, attempts: AGENT_WORK_ATTEMPT_LIMIT }])],
 } : plans.sendBack;
 const accept = hosted && !startsPaid(base) ? { ...base, stages: [stageId], withheld: ["follow-on work whose inputs are resolved after acceptance"] } : base;
 if (!hosted && !startsPaid(accept)) {
  const work = stageId === "cut" || stageId === "sound-edit" ? "the continuity read" : "follow-on work";
  return {
   starts: {
    accept: { line: `Accepting may start ${work} with your connected assistant. The studio charges nothing.`, links: [] },
    sendBack: revise?.enabled ? { line: "Sending it back starts a new version with your connected assistant. The studio charges nothing.", links: [] } : null
   },
   ceilings: { accept: 0, sendBack: revise?.enabled ? 0 : null }, startsPaidWork: { accept: false, sendBack: false },
  };
 }
 const spend = await readStudioProductionSpend(rt.db, address);
 const priced = await studioStageStartsDetailed(rt, address, { accept, sendBack }, { budgetMicros: spend.budgetMicros, spentMicros: spend.spentMicros });
 const calculated = hasOpenCandidateNote ? priced : {
  starts: { accept: priced?.starts.accept ?? null, sendBack: { line: "Sending it back starts no hosted work.", links: [] } },
  ceilings: { accept: priced?.ceilings.accept ?? null, sendBack: 0 },
  startsPaidWork: { accept: priced?.startsPaidWork.accept ?? false, sendBack: false },
 };
 if (calculated === null) return null;
 const sendBackLine = calculated.starts.sendBack;
 const detail = {
  ...calculated, starts: {
   ...calculated.starts, sendBack: calculated.ceilings.sendBack === "unbounded" ? {
   line: spend.budgetMicros === null
    ? "Sending it back starts a new version. Set the Spending limits; the work also waits until a finite price can be confirmed."
    : "Sending it back starts a new version. The most it can cost is not known in advance. It waits until a finite price can be confirmed.",
   links: spend.budgetMicros === null ? [{ text: "Spending limits", path: "/account/limits" }] : [],
   } : sendBackLine === null ? null : { ...sendBackLine, line: sendBackLine.line.replace(STUDIO_PRICE_SCOPE, "This price caps the hosted work this send back starts.") }
  },
 };
 if (detail.ceilings.accept === "unbounded") {
  if (spend.budgetMicros === null) {
   const line = "The continuity read and other follow-on work cannot start until a spending limit is set.";
   return { ...detail, starts: { ...detail.starts, accept: { line, links: [{ text: "Spending limits", path: "/account/limits" }] } }, ceilings: { ...detail.ceilings, accept: null } };
  }
  const maximum = Math.max(0, spend.budgetMicros - spend.spentMicros);
  const work = stageId === "cut" || stageId === "sound-edit" ? "the continuity read and other follow-on work" : "follow-on work";
  const line = `Accepting starts ${work}: at most ${studioExactMoney(maximum)} on the production owner's keys. This price caps the hosted work this acceptance starts.${accept.uncapped.length ? ` ${STUDIO_UNCAPPED_REVIEWS}` : ""}`;
  return { ...detail, starts: { ...detail.starts, accept: { line, links: [] } }, ceilings: { ...detail.ceilings, accept: maximum } };
 }
 const shown = detail.starts.accept;
 return shown === null ? detail : {
  ...detail, starts: {
   ...detail.starts, accept: {
  ...shown, line: shown.line.replace(STUDIO_PRICE_SCOPE, "This price caps the hosted work this acceptance starts."),
   }
  }
 };
}

