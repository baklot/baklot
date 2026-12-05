import { createHash } from "node:crypto";
import { z } from "zod";
import { controlMediumSchema, creativeStationSchema, engineGateSchema, studioMediumSchema, unitKindSchema } from "../../../../../core/src/studio/common.ts";
import {
 STUDIO_DEPENDENCY_GRAPH_BASE,
 STUDIO_DEPENDENCY_GRAPH_BASE_SHA256,
 type StudioDependencyGraph,
 type StudioEvidenceNode,
} from "../dependency-graph-base.ts";

/** The evidence a pack supplies is missing, malformed, or does not fit the engine's base graph. */
export class StudioGraphEvidenceError extends Error {
 constructor(message: string) {
  super(`invalid studio graph evidence: ${message}`);
  this.name = "StudioGraphEvidenceError";
 }
}

const NON_BLANK = /\S/;

const inputSchema = z.object({
 selector: z.string().regex(NON_BLANK),
 edge: z.string().regex(NON_BLANK),
 requiredForMedium: z.array(studioMediumSchema).min(1).optional(),
}).strict();

/** A pack supplies instrument evidence only. Agent and human nodes belong to the engine's base graph. */
const nodeSchema = z.object({
 station: creativeStationSchema,
 unitKind: unitKindSchema,
 unit: z.string().regex(NON_BLANK),
 gate: engineGateSchema,
 instrument: z.string().regex(/^[a-z][a-z0-9-]*$/),
 authority: z.literal("instrument"),
 decides: z.enum(["required", "when_armed", "never"]),
 media: z.array(controlMediumSchema).min(1),
 inputs: z.array(inputSchema),
 requiredFor: z.array(z.enum(["film", "commercial", "episodic", "podcast"])).min(1).optional(),
 requiredForMedium: z.array(studioMediumSchema).min(1).optional(),
}).strict();

/** The shape of a pack's content/evidence.json. `afterBase` is how many base evidence nodes precede the node. */
export const studioGraphEvidenceSchema = z.object({
 schemaVersion: z.literal(1),
 baseSha256: z.string().regex(/^[a-f0-9]{64}$/),
 nodes: z.array(z.object({ afterBase: z.number().int().min(0), node: nodeSchema }).strict()),
}).strict();

export type StudioGraphEvidenceFile = z.infer<typeof studioGraphEvidenceSchema>;

/** The base graph with the pack's instrument evidence joined in. Everything but `evidence` keeps the base's literal types. */
export type StudioComposedGraph = Omit<typeof STUDIO_DEPENDENCY_GRAPH_BASE, "evidence"> & { readonly evidence: readonly StudioEvidenceNode[] };

export type StudioGraphComposition = { readonly graph: StudioComposedGraph; readonly sha256: string };

const SELECTOR_ROOT = /^(?:series:)?([a-z][a-z0-9-]*)/;

/** The SHA-256 of the composed graph: its compact JSON, with keys in the order the base declares them. */
export function studioGraphSha256(graph: StudioDependencyGraph): string {
 return createHash("sha256").update(JSON.stringify(graph)).digest("hex");
}

/**
 * Join a pack's instrument evidence to the engine base graph. Nothing is defaulted: missing evidence, evidence written for
 * another base graph, a node that duplicates another, a selector that names no base artifact type or projection, or evidence
 * out of order all refuse the composition. The result keeps the order the pack declares, so a pack that carries every
 * instrument node of the graph before it was split reproduces that graph exactly.
 */
export function composeStudioGraph(
 evidence: unknown,
 base: StudioDependencyGraph = STUDIO_DEPENDENCY_GRAPH_BASE,
 baseSha256: string = STUDIO_DEPENDENCY_GRAPH_BASE_SHA256,
): StudioGraphComposition {
 if (evidence === null || evidence === undefined) throw new StudioGraphEvidenceError("the pack supplies no evidence");
 const parsed = studioGraphEvidenceSchema.safeParse(evidence);
 if (!parsed.success) {
  throw new StudioGraphEvidenceError(parsed.error.issues.map((issue) => `${issue.path.join(".") || "file"}: ${issue.message}`).join("; "));
 }
 const file = parsed.data;
 if (file.baseSha256 !== baseSha256) {
  throw new StudioGraphEvidenceError(`written for base graph ${file.baseSha256}, but the engine's base graph is ${baseSha256}`);
 }
 const instrumentInBase = base.evidence.find((node) => node.authority === "instrument");
 if (instrumentInBase !== undefined) throw new StudioGraphEvidenceError(`the base graph carries instrument node ${instrumentInBase.instrument}`);
 const roots = new Set([...Object.keys(base.artifactTypes), ...Object.keys(base.projections).map((name) => name.split("#")[0]!)]);
 const key = (node: { station: string; unit: string; gate: string; instrument: string }): string => [node.station, node.unit, node.gate, node.instrument].join("\u0000");
 const taken = new Set(base.evidence.map(key));
 const mediaOf = new Map<string, string>();
 let previous = 0;
 file.nodes.forEach(({ afterBase, node }, index) => {
  const where = `nodes.${index}`;
  if (afterBase > base.evidence.length) throw new StudioGraphEvidenceError(`${where}: afterBase ${afterBase} is past the ${base.evidence.length} base nodes`);
  if (afterBase < previous) throw new StudioGraphEvidenceError(`${where}: afterBase ${afterBase} is out of order`);
  previous = afterBase;
  const id = key(node);
  if (taken.has(id)) throw new StudioGraphEvidenceError(`${where}: ${node.station}/${node.gate}/${node.instrument} is declared twice`);
  taken.add(id);
  const media = [...node.media].sort().join(",");
  const earlier = mediaOf.get(node.instrument);
  if (earlier !== undefined && earlier !== media) throw new StudioGraphEvidenceError(`${where}: ${node.instrument} lists media ${media}, an earlier node lists ${earlier}`);
  mediaOf.set(node.instrument, media);
  for (const input of node.inputs) {
   const root = SELECTOR_ROOT.exec(input.selector)?.[1];
   if (root === undefined || !roots.has(root)) {
    throw new StudioGraphEvidenceError(`${where}: input ${input.selector} names no artifact type or projection of the base graph`);
   }
  }
 });
 const merged: StudioEvidenceNode[] = [];
 let next = 0;
 for (let position = 0; position <= base.evidence.length; position++) {
  while (next < file.nodes.length && file.nodes[next]!.afterBase === position) merged.push(file.nodes[next++]!.node as unknown as StudioEvidenceNode);
  const own = base.evidence[position];
  if (own !== undefined) merged.push(own);
 }
 const graph = { ...base, evidence: merged } as unknown as StudioComposedGraph;
 return { graph, sha256: studioGraphSha256(graph) };
}
