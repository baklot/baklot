import { validateConstraints } from "../../../../core/src/studio/documents/constraints.ts";
import { validateShotContract } from "../../../../core/src/studio/documents/shot-contract.ts";
import type { StudioAgentCandidate } from "../../../../core/src/studio/agent-work.ts";
import type { ArtifactRef } from "../../../../core/src/studio/common.ts";
import { loadJsonValue } from "../state-values.ts";
import { studioAfterChange } from "./change.ts";
import { studioDigest, studioProductionScope, type StudioArtifactSnapshot, type StudioRuntime } from "./contract.ts";
import type { StudioAddress } from "./controller-core.ts";
import { studioPriceFence } from "./price-fence.ts";
import { studioShotDesignForecast, type StudioShotDesignForecast } from "./shot-elements.ts";
import { loadStageBindingSource, readStageSourceFence, StudioStageCallRefused } from "./stage-calls.ts";
import { studioCallStartsDetailed, studioStartsDigest, type StudioStageStartsDetail } from "./starts.ts";

export interface StudioShotCandidateQuote {
 readonly candidateId: string;
 readonly callId: string;
 readonly shotRefs: readonly ArtifactRef[];
 readonly studies: readonly { readonly artifactId: string; readonly workDigest: string }[];
 readonly studiesReady: boolean;
 readonly starts: StudioStageStartsDetail | null;
 readonly startsDigest: string | null;
 readonly forecast: StudioShotDesignForecast;
 readonly priceFence: string;
 readonly digest: string;
}

/** Compile the prospective candidate over its exact bases and price the studies that state would start. */
export async function studioShotCandidateQuote(rt: StudioRuntime, address: StudioAddress, candidate: StudioAgentCandidate): Promise<StudioShotCandidateQuote> {
 if (candidate.stageId !== "shot-plan" || candidate.kind !== "made" || candidate.state !== "current") throw new StudioStageCallRefused("view_changed", "the shot list candidate changed");
 const priceFence = await studioPriceFence(rt.db, address);
 const source = await loadStageBindingSource(rt.db, address, rt.release);
 const before = (await source.productionView()).state;
 const scope = studioProductionScope(address.accountId, address.productionId);
 const replacements: StudioArtifactSnapshot[] = [];
 for (const document of candidate.documents) {
  if (!document.artifactId.startsWith("shot-contract/")) throw new StudioStageCallRefused("view_changed", "the candidate contains an unexpected document");
  const base = source.snapshots.find((item) => item.artifactId === document.artifactId);
  if ((base?.revision ?? null) !== (document.base?.revision ?? null) || (base?.digest ?? null) !== (document.base?.digest ?? null)) throw new StudioStageCallRefused("view_changed", "the candidate base moved");
  const content = await loadJsonValue(rt.db, scope, document.content);
  if (!validateShotContract(content).valid) throw new StudioStageCallRefused("view_changed", "a candidate shot is invalid");
  replacements.push({ artifactId: document.artifactId, type: "shot-contract", revision: (document.base?.revision ?? 0) + 1, digest: document.content.digest, content, inputDigest: null });
 }
 const after = studioAfterChange(before, replacements);
 if (!after.plan.ok) throw new StudioStageCallRefused("not_ready", "the candidate shot list cannot be compiled");
 const constraints = validateConstraints(after.artifacts.get("constraints")?.content);
 if (!constraints.valid || constraints.value.timebase.kind !== "picture") throw new StudioStageCallRefused("not_ready", "picture constraints are unavailable");
 const shots = [...after.artifacts.values()].filter((artifact) => artifact.type === "shot-contract").map((artifact) => {
  const checked = validateShotContract(artifact.content);
  if (!checked.valid) throw new StudioStageCallRefused("view_changed", "a shot contract is invalid");
  return checked.value;
 }).sort((a, b) => a.ordinal - b.ordinal || a.id.localeCompare(b.id));
 const shotRefs = [...after.artifacts.values()].filter((item) => item.type === "shot-contract").map(({ artifactId, revision, digest }) => ({ artifactId, revision, digest })).sort((a, b) => a.artifactId < b.artifactId ? -1 : a.artifactId > b.artifactId ? 1 : 0);
 const callId = `call_${studioDigest({ stageId: "shot-plan", candidateId: candidate.candidateId }).slice(7, 39)}`;
 // The study planner reaches generation; the front-door facade loads it only when a quote needs it.
 const { planProspectiveShotStudies } = await import("./intent-generation.ts");
 const studyPlan = await planProspectiveShotStudies(rt, address, after, callId);
 const studies = studyPlan.kind === "jobs" ? studyPlan.jobs.map(({ input, workDigest }) => ({ artifactId: input.result.artifactId, workDigest })).sort((a, b) => a.artifactId < b.artifactId ? -1 : a.artifactId > b.artifactId ? 1 : 0) : [];
 const [starts, forecast] = await Promise.all([
  studioCallStartsDetailed(rt, address, "shot-plan", undefined, studyPlan),
  studioShotDesignForecast(rt, address, shots, constraints.value.timebase.fps, constraints.value.prohibitions),
 ]);
 if (await studioPriceFence(rt.db, address) !== priceFence || studioDigest(await readStageSourceFence(rt.db, address, source.source.series?.id ?? null)) !== studioDigest(source.source)) throw new StudioStageCallRefused("view_changed", "the shot list or its price moved");
 const value = { candidateId: candidate.candidateId, callId, shotRefs, studies, studiesReady: studyPlan.kind !== "waiting", starts, startsDigest: starts === null ? null : studioStartsDigest(starts), forecast, priceFence };
 return { ...value, digest: studioDigest(value) };
}
