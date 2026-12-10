import { validateConstraints } from "../../../../core/src/studio/documents/constraints.ts";
import { validateShotContract } from "../../../../core/src/studio/documents/shot-contract.ts";
import type { StudioAgentCandidate } from "../../../../core/src/studio/agent-work.ts";
import type { ArtifactRef } from "../../../../core/src/studio/common.ts";
import { loadJsonValue } from "../state-values.ts";
import { MemoryStateDatabase } from "../memory-state.ts";
import { studioAfterChange } from "./change.ts";
import { INTENT_UNIT, studioDigest, studioProductionScope, type StudioArtifactSnapshot, type StudioRuntime } from "./contract.ts";
import type { StudioAddress } from "./controller-core.ts";
import { studioLiveInner } from "./live-inner.ts";
import { studioPriceFence } from "./price-fence.ts";
import { studioShotDesignForecast, studioShotElementOffer, type StudioShotDesignForecast } from "./shot-elements.ts";
import { loadStageBindingSource, readStageSourceFence, StudioStageCallRefused } from "./stage-calls.ts";
import { STUDIO_PRICE_SCOPE, studioCallStartPlans, studioCallStartsDetailed, studioStageStartsDetailed, studioStartsDigest, type StudioStageStartsDetail } from "./starts.ts";
import { readStudioProductionSpend } from "./stage-view.ts";
import { readAgentExecutor, type AgentExecutorChoice } from "./agent-executor.ts";
import { studioAuthorityDecides, studioCheckArming, studioInstrumentCost, studioSubjectMedia } from "./control-standing.ts";
import { STUDIO_INSTRUMENTS, studioCheckOnStage, studioInstrumentOnStage } from "./instruments/index.ts";
import { studioEvidenceNodes } from "./graph.ts";
import { loadStudioStageRegistry } from "./stage-registry.ts";
import { studioShotAcceptedWorkIdentity, type StudioShotAcceptedWorkSlot } from "./shot-acceptance.ts";
import type { StateTransaction } from "../production-state.ts";
import { studioActionSetsHold } from "./action-fence.ts";
import type { StudioGateInstrumentQuote } from "./loop.ts";

export interface StudioShotCandidateQuote {
 readonly candidateId: string;
 readonly callId: string;
 readonly shotRefs: readonly ArtifactRef[];
 readonly studies: readonly { readonly artifactId: string; readonly workDigest: string }[];
 readonly studiesReady: boolean;
 readonly slots: readonly StudioShotAcceptedWorkSlot[];
 readonly executor: AgentExecutorChoice;
 readonly starts: StudioStageStartsDetail | null;
 readonly startsDigest: string | null;
 readonly forecast: StudioShotDesignForecast | null;
 readonly offerDigest: string | null;
 readonly hold?: { readonly code: "not_ready"; readonly line: string };
 readonly priceFence: string;
 readonly digest: string;
 readonly judgedFenceDigest?: string;
}

type PricedJudgedQuote = Extract<StudioGateInstrumentQuote, { readonly slots: readonly StudioShotAcceptedWorkSlot[] }>;
const judgedRevalidations = new WeakMap<StudioShotCandidateQuote, Pick<PricedJudgedQuote, "evidence" | "actionFacts">>();

/** Recheck the quoted group inside the acceptance transaction before publishing the candidate. */
export async function studioShotQuoteCurrent(tx: StateTransaction, quote: StudioShotCandidateQuote): Promise<boolean> {
 if (!quote.slots.some((slot) => slot.kind === "gate_instrument")) return true;
 const snapshot = judgedRevalidations.get(quote);
 if (snapshot === undefined || await studioActionSetsHold(tx, snapshot.actionFacts) !== "holds") return false;
 for (const item of snapshot.evidence) if (studioDigest(await tx.get(item.path)) !== item.digest) return false;
 return true;
}

function matchesShotUnit(template: string): boolean {
 const expression = template.split(/(\{[^}]+\})/).map((part) => /^\{[^}]+\}$/.test(part) ? "[^/]+" : part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("");
 return new RegExp(`^${expression}$`).test(INTENT_UNIT.id);
}

/** Compile the prospective candidate over its exact bases and price the studies that state would start. */
export async function studioShotCandidateQuote(rt: StudioRuntime, address: StudioAddress, candidate: StudioAgentCandidate): Promise<StudioShotCandidateQuote> {
 if (candidate.stageId !== "shot-plan" || candidate.kind !== "made" || candidate.state !== "current") throw new StudioStageCallRefused("view_changed", "the shot list candidate changed");
 const priceFence = await studioPriceFence(rt.db, address);
 const source = await loadStageBindingSource(rt.db, address, rt.release);
 const executor = await readAgentExecutor(rt.db, address.accountId);
 const judgedQuoteLifted = rt.testOnlyShotJudgedQuote === true && studioLiveInner(rt.db) instanceof MemoryStateDatabase;
 const callId = `call_${studioDigest({ stageId: "shot-plan", candidateId: candidate.candidateId }).slice(7, 39)}`;
 const held = async (line: string): Promise<StudioShotCandidateQuote> => {
  if (await studioPriceFence(rt.db, address) !== priceFence || studioDigest(await readStageSourceFence(rt.db, address, source.source.series?.id ?? null)) !== studioDigest(source.source)) throw new StudioStageCallRefused("view_changed", "the shot list or its price moved");
  const value = { candidateId: candidate.candidateId, callId, shotRefs: [], studies: [], studiesReady: false, slots: [], executor, starts: null, startsDigest: null, forecast: null, offerDigest: null, priceFence, hold: { code: "not_ready" as const, line } };
  return { ...value, digest: studioDigest(value) };
 };
 if (executor.choice === "studio" && !judgedQuoteLifted) return held("Hosted Shot list checks need an exact confirmed price before this candidate can be accepted.");
 const production = await source.productionView();
 const before = production.state;
 const scope = studioProductionScope(address.accountId, address.productionId);
 const replacements: StudioArtifactSnapshot[] = [];
 for (const document of candidate.documents) {
  if (!document.artifactId.startsWith("shot-contract/")) throw new StudioStageCallRefused("view_changed", "the candidate contains an unexpected document");
  const base = source.snapshots.find((item) => item.artifactId === document.artifactId);
  if ((base?.revision ?? null) !== (document.base?.revision ?? null) || (base?.digest ?? null) !== (document.base?.digest ?? null)) return held("The candidate's base changed. Add a note and send it back.");
  const content = await loadJsonValue(rt.db, scope, document.content);
  if (!validateShotContract(content).valid) return held("A candidate shot is invalid. Add a note and send it back.");
  replacements.push({ artifactId: document.artifactId, type: "shot-contract", revision: (document.base?.revision ?? 0) + 1, digest: document.content.digest, content, inputDigest: null });
 }
 const after = studioAfterChange(before, replacements);
 if (!after.plan.ok) return held("The proposed Shot list does not compile. Add a note and send it back.");
 const constraints = validateConstraints(after.artifacts.get("constraints")?.content);
 const planStage = loadStudioStageRegistry().byId["shot-plan"];
 const brief = after.artifacts.get("brief")?.content;
 const form = brief !== null && brief !== undefined && typeof brief === "object" && !Array.isArray(brief) && typeof brief.form === "string" ? brief.form : null;
 const registry = STUDIO_INSTRUMENTS();
 const applicable = studioEvidenceNodes(after).filter((node) => node.authority === "instrument" && node.unitKind === "intent"
  && matchesShotUnit(node.unit) && studioInstrumentOnStage(planStage, node)
  && (node.requiredFor === undefined || (form !== null && (node.requiredFor as readonly string[]).includes(form))));
 const judged = [];
 for (const node of applicable) {
  const entry = registry[node.instrument];
  const requiredJudged = node.decides === "required" && entry?.kind === "media"
   ? entry.judged.filter((check) => studioCheckOnStage(planStage, [node], node.gate, node.instrument, check)) : [];
  let media = studioSubjectMedia({ state: after, unit: INTENT_UNIT, node });
  if (requiredJudged.length > 0) {
   if (entry?.kind !== "media") return held("A required Shot list check is unavailable.");
   let subjects;
   try { subjects = entry.subject(after, INTENT_UNIT); }
   catch { return held("A required Shot list check has no subject."); }
   if ("unavailable" in subjects) return held(subjects.unavailable);
   if (subjects.subjects.length === 0) {
    if (entry.emptyMeansNotApplicable === true) continue;
    return held("A required Shot list check has no subject.");
   }
   media = studioSubjectMedia({ state: after, unit: INTENT_UNIT, node, subjects });
   if (after.release === null || media === null) return held("A required Shot list check has no confirmed judge.");
   if (media.some((medium) => {
    const arming = studioCheckArming({ node, medium, release: after.release!, confirmed: production.checkCalls, catalog: production.checkCatalog });
    return arming?.judge == null || requiredJudged.some((check) => !arming.checks.includes(check));
   })) return held("A required Shot list check has no confirmed judge.");
  }
  if (!studioAuthorityDecides({ nodes: [node], release: after.release, confirmed: production.checkCalls, catalog: production.checkCatalog, mediaOf: () => media })) continue;
  if (studioInstrumentCost({ node, state: after, unit: INTENT_UNIT, release: after.release, registry }) === "judged") judged.push(node);
 }
 if (judged.length > 0 && !judgedQuoteLifted) return held("A required Shot list check needs an exact confirmed price before acceptance.");
 let judgedQuote: PricedJudgedQuote | null = null;
 if (judged.length > 0) {
  // Load the engine only for a judged quote, keeping it out of the front-door import closure.
  const [{ quoteStudioGateInstruments }, { loadProviderCatalog }] = await Promise.all([import("./loop.ts"), import("../provider-catalog.ts")]);
  const quoted = await quoteStudioGateInstruments(rt, address, after, INTENT_UNIT, judged, production.checkCalls, rt.catalog ?? loadProviderCatalog().entries);
  if ("hold" in quoted) return held(quoted.hold);
  judgedQuote = quoted;
 }
 if (!constraints.valid || constraints.value.timebase.kind !== "picture") return held("Picture constraints are unavailable. Add a note and send it back.");
 const checkedShots = [...after.artifacts.values()].filter((artifact) => artifact.type === "shot-contract").map((artifact) => validateShotContract(artifact.content));
 if (checkedShots.some((item) => !item.valid)) return held("A shot contract is invalid. Add a note and send it back.");
 const shots = checkedShots.flatMap((item) => item.valid ? [item.value] : []).sort((a, b) => a.ordinal - b.ordinal || a.id.localeCompare(b.id));
 const shotRefs = [...after.artifacts.values()].filter((item) => item.type === "shot-contract").map(({ artifactId, revision, digest }) => ({ artifactId, revision, digest })).sort((a, b) => a.artifactId < b.artifactId ? -1 : a.artifactId > b.artifactId ? 1 : 0);
 // The study planner reaches generation; the front-door facade loads it only when a quote needs it.
 const { planProspectiveShotStudies } = await import("./intent-generation.ts");
 const studyPlan = await planProspectiveShotStudies(rt, address, after, callId);
 const studies = studyPlan.kind === "jobs" ? studyPlan.jobs.map(({ input, workDigest }) => ({ artifactId: input.result.artifactId, workDigest })).sort((a, b) => a.artifactId < b.artifactId ? -1 : a.artifactId > b.artifactId ? 1 : 0) : [];
 const judgedItems = judgedQuote?.slots.map((slot) => ({
  stageId: slot.stageId, operationClass: slot.operationClass, subject: studioShotAcceptedWorkIdentity(slot),
  quantity: 1, attempts: slot.attemptLimit, state: "priced" as const, maximumMicros: slot.maximumMicros,
 }));
 const [ordinaryStarts, forecast, offer] = await Promise.all([
  studioCallStartsDetailed(rt, address, "shot-plan", undefined, studyPlan, undefined, judgedItems),
  studioShotDesignForecast(rt, address, shots, constraints.value.timebase.fps, constraints.value.prohibitions),
  studioShotElementOffer(rt, address),
 ]);
 if (forecast.shots.some((shot) => shot.forecast.offerDigest !== offer.digest)) throw new StudioStageCallRefused("view_changed", "the shot design offer moved");
 let starts = ordinaryStarts;
 if (judgedQuote !== null && executor.choice === "studio" && ordinaryStarts?.ceilings.accept === "unbounded") {
  if (studyPlan.kind === "waiting") return held("The Shot list studies are not ready to price.");
  const plans = await studioCallStartPlans(rt, address, "shot-plan", undefined, studyPlan);
  const operations = plans.accept.operations.filter((item) => item.operationClass === "board-study"
   && studies.some((study) => study.artifactId === item.subject));
  if (studies.some((study) => operations.filter((item) => item.subject === study.artifactId).length !== 1)) return held("A study's exact price is unavailable.");
  const spend = await readStudioProductionSpend(rt.db, address);
  starts = await studioStageStartsDetailed(rt, address, {
   accept: { stages: ["shot-plan", ...(operations.length > 0 ? ["storyboard" as const] : [])], operations, agentCeilings: [], uncapped: [], withheld: [], prepriced: judgedItems! },
   sendBack: plans.sendBack,
  }, { budgetMicros: spend.budgetMicros, spentMicros: spend.spentMicros });
 }
 if (judgedQuote !== null && starts?.starts.accept !== null && starts?.starts.accept !== undefined) {
  const line = starts.starts.accept.line.replace(STUDIO_PRICE_SCOPE, "This price covers the required judged checks and the quoted studies.")
   + (executor.choice === "studio" ? " Other hosted agent reads are held until separately priced." : "");
  starts = { ...starts, starts: { ...starts.starts, accept: { ...starts.starts.accept, line } } };
 }
 const slots: StudioShotAcceptedWorkSlot[] = [...(judgedQuote?.slots ?? [])];
 const pricedItems = starts?.pricedWork?.accept.items ?? [];
 const shown = starts?.ceilings.accept;
 if (judgedQuote !== null && typeof shown !== "number") return held("The required Shot list checks need a finite confirmed price.");
 if (typeof shown === "number") {
  for (const study of studies) {
   const matching = pricedItems.filter((item) => item.operationClass === "board-study" && item.subject === study.artifactId);
   const item = matching[0];
   if (matching.length !== 1 || item === undefined || item.state !== "priced" || item.maximumMicros === null || item.quantity !== 1 || item.attempts !== 1) return held("A study's exact price is unavailable.");
   slots.push({ kind: "study", stageId: item.stageId, operationClass: "board-study", artifactId: study.artifactId, workDigest: study.workDigest, attemptLimit: 1, maximumMicros: item.maximumMicros });
  }
  if (pricedItems.some((item) => item.state === "priced" && item.operationClass !== "board-study" && item.operationClass !== "gate-instrument")
   || slots.reduce((sum, item) => sum + item.maximumMicros, 0) > shown) return held("Some Shot list work needs a separate exact price.");
 }
 if (await studioPriceFence(rt.db, address) !== priceFence || studioDigest(await readStageSourceFence(rt.db, address, source.source.series?.id ?? null)) !== studioDigest(source.source)) throw new StudioStageCallRefused("view_changed", "the shot list or its price moved");
 const value = { candidateId: candidate.candidateId, callId, shotRefs, studies, studiesReady: studyPlan.kind !== "waiting", slots, executor, starts, startsDigest: starts === null ? null : studioStartsDigest(starts), forecast, offerDigest: offer.digest, priceFence,
  ...(judgedQuote === null ? {} : { judgedFenceDigest: studioDigest({ evidence: judgedQuote.evidence, actionFacts: judgedQuote.actionFacts }) }) };
 const result = { ...value, digest: studioDigest(value) };
 if (judgedQuote !== null) judgedRevalidations.set(result, { evidence: judgedQuote.evidence, actionFacts: judgedQuote.actionFacts });
 return result;
}
