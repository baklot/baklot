import type { StudioPolicySnapshot } from "../../../../core/src/studio/policy.ts";
import type { StudioGateRelease } from "../../../../core/src/studio/gate-release.ts";
import type { Json } from "../production-state.ts";
import { StateValueIntegrityError } from "../state-values.ts";
import {
  STUDIO_COMPILED_CONTRACT_TYPES,
  type StudioArtifactSnapshot,
  type StudioBindingState,
  type StudioCompiledShotContract,
  type StudioPlanResolution,
} from "./contract.ts";
import { STUDIO_DEPENDENCY_GRAPH_SHA256 } from "./dependency-graph.ts";
import { compiledShotContract, compileStudioPlan, type StudioCompileDocument } from "./plan-compile.ts";

const SHOT_PREFIX = "shot-contract/";

/**
 * Everything a binding reads, resolved against the current revisions of the artifacts it is given. The plan is the
 * compile of every compiled contract type; each shot contract is compiled against the direction book and constraints
 * the production holds. A duplicate artifact id is an integrity fault in the caller's state, not authored content.
 */
export function buildStudioBindingState(input: {
  readonly productionId: string;
  readonly artifacts: readonly StudioArtifactSnapshot[];
  readonly policy: StudioPolicySnapshot;
  readonly release?: StudioGateRelease | null;
  /** The series the production's series-state names (L95), with its artifacts. Null when the production holds no episode state. */
  readonly series?: { readonly seriesId: string; readonly artifacts: readonly StudioArtifactSnapshot[] } | null;
  readonly layers?: StudioBindingState["layers"];
}): StudioBindingState {
  const release = input.release ?? null;
  if (release !== null && release.graphSha256 !== STUDIO_DEPENDENCY_GRAPH_SHA256) {
    throw new StateValueIntegrityError(`release names graph ${release.graphSha256}, not ${STUDIO_DEPENDENCY_GRAPH_SHA256}`);
  }
  const artifacts = new Map<string, StudioArtifactSnapshot>();
  for (const artifact of input.artifacts) {
    if (artifacts.has(artifact.artifactId)) throw new StateValueIntegrityError(`artifact ${artifact.artifactId} appears twice in the binding input`);
    artifacts.set(artifact.artifactId, artifact);
  }

  const directionBook = findContent(input.artifacts, "direction-book");
  const constraints = findContent(input.artifacts, "constraints");

  const compiledInputs = input.artifacts.filter((artifact) => (STUDIO_COMPILED_CONTRACT_TYPES as readonly string[]).includes(artifact.type));
  const missing = compiledInputs.filter((artifact) => artifact.content === null);
  let plan: StudioPlanResolution;
  if (missing.length > 0) {
    plan = { ok: false, failures: missing.map((artifact) => ({ artifactId: artifact.artifactId, field: "content", reason: "has no content to compile" })) };
  } else {
    const documents: StudioCompileDocument[] = compiledInputs.map((artifact) => ({
      artifactId: artifact.artifactId,
      type: artifact.type,
      revision: artifact.revision,
      digest: artifact.digest,
      content: artifact.content as Json,
    }));
    const compiled = compileStudioPlan(documents);
    plan = compiled.ok ? { ok: true, digest: compiled.digest, plan: compiled.plan } : { ok: false, failures: compiled.failures };
  }

  const shotContracts = new Map<string, StudioCompiledShotContract | { readonly unavailable: string }>();
  for (const artifact of input.artifacts) {
    if (artifact.type !== "shot-contract") continue;
    if (!artifact.artifactId.startsWith(SHOT_PREFIX)) {
      shotContracts.set(artifact.artifactId, { unavailable: `artifact id ${artifact.artifactId} is not a shot-contract/<id> id` });
      continue;
    }
    const shotId = artifact.artifactId.slice(SHOT_PREFIX.length);
    if (artifact.content === null) {
      shotContracts.set(shotId, { unavailable: "has no content to compile" });
      continue;
    }
    const compiled = compiledShotContract(artifact.content, { directionBook: directionBook ?? undefined, constraints: constraints ?? undefined });
    if ("unavailable" in compiled) {
      shotContracts.set(shotId, compiled);
    } else if (compiled.shotId !== shotId) {
      shotContracts.set(shotId, { unavailable: `id ${compiled.shotId} differs from the id in artifact ${artifact.artifactId}` });
    } else {
      shotContracts.set(shotId, compiled);
    }
  }
  if (input.layers !== undefined) {
    if (input.layers.placement.productionId !== input.productionId) throw new StateValueIntegrityError("binding placement names another production");
    if (input.series !== undefined && (input.series?.seriesId ?? null) !== input.layers.placement.seriesId) {
      throw new StateValueIntegrityError("binding series differs from the nearest project continuity");
    }
  }

  const series = seriesOf(input.series);
  return { productionId: input.productionId, artifacts, policy: input.policy, release, plan, shotContracts, ...(series === undefined ? {} : { series }), ...(input.layers === undefined ? {} : { layers: input.layers }) };
}

function findContent(artifacts: readonly StudioArtifactSnapshot[], type: StudioArtifactSnapshot["type"]): Json | null {
  return artifacts.find((artifact) => artifact.type === type)?.content ?? null;
}

/** The series a binding names, with its artifacts keyed by id. A duplicate id is an integrity fault, as for production artifacts. */
function seriesOf(
  input: { readonly seriesId: string; readonly artifacts: readonly StudioArtifactSnapshot[] } | null | undefined,
): StudioBindingState["series"] | undefined {
  if (input === undefined) return undefined;
  if (input === null) return null;
  const artifacts = new Map<string, StudioArtifactSnapshot>();
  for (const artifact of input.artifacts) {
    if (artifact.type !== "series-state") throw new StateValueIntegrityError(`series artifact ${artifact.artifactId} is a ${artifact.type}, not a series-state`);
    if (artifacts.has(artifact.artifactId)) throw new StateValueIntegrityError(`series artifact ${artifact.artifactId} appears twice in the binding input`);
    artifacts.set(artifact.artifactId, artifact);
  }
  return { seriesId: input.seriesId, artifacts };
}
