/**
 * The studio dependency graph the process runs on: the engine's base graph (dependency-graph-base.ts) joined to the
 * instrument evidence the linked pack supplies (content/evidence.json). The graph is embedded and composed once when this
 * module loads, never parsed from outside input at runtime (decision L12). An unlinked pack, or evidence that is missing or
 * does not fit the base, prevents the process from starting.
 */
import { packEvidence } from "./pack-link.ts";
import { StudioPackNotLinkedError } from "./pack/errors.ts";
import { composeStudioGraph, type StudioComposedGraph, type StudioGraphComposition } from "./pack/graph-compose.ts";

export type {
 StudioArtifactTypeNode,
 StudioDecisionNode,
 StudioDependencyGraph,
 StudioEvidenceNode,
 StudioFindingNode,
 StudioInputRef,
 StudioProductionForm,
 StudioProjectionNode,
 StudioQualifierNode,
 StudioResolvedByNode,
} from "./dependency-graph-base.ts";
export { STUDIO_DEPENDENCY_GRAPH_BASE_SHA256, STUDIO_DEPENDENCY_GRAPH_SCHEMA_SHA256 } from "./dependency-graph-base.ts";

let composed: StudioGraphComposition | undefined;

function studioComposedGraph(): StudioGraphComposition {
 if (composed !== undefined) return composed;
 if (packEvidence === null) throw new StudioPackNotLinkedError();
 return composed = composeStudioGraph(packEvidence);
}

export function STUDIO_DEPENDENCY_GRAPH(): StudioComposedGraph { return studioComposedGraph().graph; }
/** The SHA-256 of the graph a release pins. */
export function STUDIO_DEPENDENCY_GRAPH_SHA256(): string { return studioComposedGraph().sha256; }
