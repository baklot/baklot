import { validateConstraints } from "../../../../core/src/studio/documents/constraints.ts";
import { validateShotContract } from "../../../../core/src/studio/documents/shot-contract.ts";
import type { StudioAgentCandidate } from "../../../../core/src/studio/agent-work.ts";
import type { ArtifactRef } from "../../../../core/src/studio/common.ts";
import { loadJsonValue } from "../state-values.ts";
import { studioAfterChange } from "./change.ts";
import { INTENT_UNIT, studioDigest, studioProductionScope, type StudioArtifactSnapshot, type StudioRuntime } from "./contract.ts";
import type { StudioAddress } from "./controller-core.ts";
import { studioPriceFence } from "./price-fence.ts";
import { studioShotDesignForecast, studioShotElementOffer, type StudioShotDesignForecast } from "./shot-elements.ts";
import { loadStageBindingSource, readStageSourceFence, StudioStageCallRefused } from "./stage-calls.ts";
import { studioCallStartsDetailed, studioStartsDigest, type StudioStageStartsDetail } from "./starts.ts";
import { readAgentExecutor, type AgentExecutorChoice } from "./agent-executor.ts";
import { studioAuthorityDecides, studioInstrumentCost, studioSubjectMedia } from "./control-standing.ts";
import { STUDIO_INSTRUMENTS, studioInstrumentOnStage } from "./instruments/index.ts";
import { studioEvidenceNodes } from "./graph.ts";
import { loadStudioStageRegistry } from "./stage-registry.ts";
import type { StudioShotAcceptedWorkSlot } from "./shot-acceptance.ts";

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
}

/** Compile the prospective candidate over its exact bases and price the studies that state would start. */
export async function studioShotCandidateQuote(rt: StudioRuntime, address: StudioAddress, candidate: StudioAgentCandidate): Promise<StudioShotCandidateQuote> {
 if (candidate.stageId !== "shot-plan" || candidate.kind !== "made" || candidate.state !== "current") throw new StudioStageCallRefused("view_changed", "the shot list candidate changed");
 const priceFence = await studioPriceFence(rt.db, address);
 const source = await loadStageBindingSource(rt.db, address, rt.release);
 const executor = await readAgentExecutor(rt.db, address.accountId);
 const callId = `call_${studioDigest({ stageId: "shot-plan", candidateId: candidate.candidateId }).slice(7, 39)}`;
 const held = async (line: string): Promise<StudioShotCandidateQuote> => {
  if (await studioPriceFence(rt.db, address) !== priceFence || studioDigest(await readStageSourceFence(rt.db, address, source.source.series?.id ?? null)) !== studioDigest(source.source)) throw new StudioStageCallRefused("view_changed", "the shot list or its price moved");
  const value = { candidateId: candidate.candidateId, callId, shotRefs: [], studies: [], studiesReady: false, slots: [], executor, starts: null, startsDigest: null, forecast: null, offerDigest: null, priceFence, hold: { code: "not_ready" as const, line } };
  return { ...value, digest: studioDigest(value) };
 };
 if (executor.choice === "studio") return held("Hosted Shot list checks need an exact confirmed price before this candidate can be accepted.");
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
 const paidRequired = studioEvidenceNodes(after).some((node) => node.authority === "instrument" && node.unitKind === "intent"
  && studioInstrumentOnStage(planStage, node) && (node.requiredFor === undefined || (form !== null && (node.requiredFor as readonly string[]).includes(form)))
  && studioAuthorityDecides({ nodes: [node], release: after.release, confirmed: production.checkCalls, catalog: production.checkCatalog, mediaOf: () => studioSubjectMedia({ state: after, unit: INTENT_UNIT, node }) })
  && studioInstrumentCost({ node, state: after, unit: INTENT_UNIT, release: after.release, registry: STUDIO_INSTRUMENTS() }) === "judged");
 if (paidRequired) return held("A required Shot list check needs an exact confirmed price before acceptance.");
 if (!constraints.valid || constraints.value.timebase.kind !== "picture") return held("Picture constraints are unavailable. Add a note and send it back.");
 const checkedShots = [...after.artifacts.values()].filter((artifact) => artifact.type === "shot-contract").map((artifact) => validateShotContract(artifact.content));
 if (checkedShots.some((item) => !item.valid)) return held("A shot contract is invalid. Add a note and send it back.");
 const shots = checkedShots.flatMap((item) => item.valid ? [item.value] : []).sort((a, b) => a.ordinal - b.ordinal || a.id.localeCompare(b.id));
 const shotRefs = [...after.artifacts.values()].filter((item) => item.type === "shot-contract").map(({ artifactId, revision, digest }) => ({ artifactId, revision, digest })).sort((a, b) => a.artifactId < b.artifactId ? -1 : a.artifactId > b.artifactId ? 1 : 0);
 // The study planner reaches generation; the front-door facade loads it only when a quote needs it.
 const { planProspectiveShotStudies } = await import("./intent-generation.ts");
 const studyPlan = await planProspectiveShotStudies(rt, address, after, callId);
 const studies = studyPlan.kind === "jobs" ? studyPlan.jobs.map(({ input, workDigest }) => ({ artifactId: input.result.artifactId, workDigest })).sort((a, b) => a.artifactId < b.artifactId ? -1 : a.artifactId > b.artifactId ? 1 : 0) : [];
 const [starts, forecast, offer] = await Promise.all([
  studioCallStartsDetailed(rt, address, "shot-plan", undefined, studyPlan),
  studioShotDesignForecast(rt, address, shots, constraints.value.timebase.fps, constraints.value.prohibitions),
  studioShotElementOffer(rt, address),
 ]);
 if (forecast.shots.some((shot) => shot.forecast.offerDigest !== offer.digest)) throw new StudioStageCallRefused("view_changed", "the shot design offer moved");
 const slots: StudioShotAcceptedWorkSlot[] = [];
 const pricedItems = starts?.pricedWork?.accept.items ?? [];
 const shown = starts?.ceilings.accept;
 if (typeof shown === "number") {
  for (const study of studies) {
   const matching = pricedItems.filter((item) => item.operationClass === "board-study" && item.subject === study.artifactId);
   const item = matching[0];
   if (matching.length !== 1 || item === undefined || item.state !== "priced" || item.maximumMicros === null || item.quantity !== 1 || item.attempts !== 1) return held("A study's exact price is unavailable.");
   slots.push({ kind: "study", stageId: item.stageId, operationClass: "board-study", artifactId: study.artifactId, workDigest: study.workDigest, attemptLimit: 1, maximumMicros: item.maximumMicros });
  }
  if (pricedItems.some((item) => item.state === "priced" && item.operationClass !== "board-study") || slots.reduce((sum, item) => sum + item.maximumMicros, 0) > shown) return held("Some Shot list work needs a separate exact price.");
 }
 if (await studioPriceFence(rt.db, address) !== priceFence || studioDigest(await readStageSourceFence(rt.db, address, source.source.series?.id ?? null)) !== studioDigest(source.source)) throw new StudioStageCallRefused("view_changed", "the shot list or its price moved");
 const value = { candidateId: candidate.candidateId, callId, shotRefs, studies, studiesReady: studyPlan.kind !== "waiting", slots, executor, starts, startsDigest: starts === null ? null : studioStartsDigest(starts), forecast, offerDigest: offer.digest, priceFence };
 return { ...value, digest: studioDigest(value) };
}
