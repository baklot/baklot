import { studioDigest } from "../../../src/hosted/studio/contract.ts";
import { STUDIO_DEPENDENCY_GRAPH, type StudioEvidenceNode } from "../../../src/hosted/studio/dependency-graph.ts";
import type { StudioGateRelease } from "../../../../core/src/studio/gate-release.ts";

/** The release a deploy that moved the pins of the named gates' instruments leaves: those instruments' implementation digests changed, nothing else did. */
export function movedPins(base: StudioGateRelease, unitKind: string, gates: readonly string[], tag: string): StudioGateRelease {
  const names = new Set((STUDIO_DEPENDENCY_GRAPH().evidence as readonly StudioEvidenceNode[])
    .filter((node) => node.unitKind === unitKind && gates.includes(node.gate) && node.authority === "instrument").map((node) => node.instrument));
  return { ...base, instruments: Object.fromEntries(Object.entries(base.instruments).map(([id, entry]) =>
    names.has(id) && entry.implementationDigest !== null ? [id, { ...entry, implementationDigest: studioDigest({ tag, id }) }] : [id, entry])) };
}
