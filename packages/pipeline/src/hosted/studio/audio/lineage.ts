import type { ArtifactRef, ArtifactType } from "../../../../../core/src/studio/common.ts";
import type { StateTransaction } from "../../production-state.ts";
import { StateValueIntegrityError } from "../../state-values.ts";
import { productionMedium } from "../commission-store.ts";
import { studioArtifactIndexPath, type StudioArtifactIndex } from "../contract.ts";

/**
 * The recordings a sound-only revision is made from, as the exact immutable revisions. A revision's `inputs` are what the consent hold walks
 * (audio/consent.ts), so a revision whose `inputs` do not reach its takes cannot be held when a take's grant is withdrawn. The store writes this
 * lineage when it creates a revision (`prepareStudioArtifactRevision`), so no writer has to remember to.
 */
export function studioRecordingLineage(refs: readonly ArtifactRef[]): ArtifactRef[] {
  const recordings = new Map<string, ArtifactRef>();
  for (const { artifactId, revision, digest } of refs) {
    if (artifactId.startsWith("recording/")) recordings.set(`${artifactId}@${revision}`, { artifactId, revision, digest });
  }
  return [...recordings.values()].sort((a, b) => a.artifactId.localeCompare(b.artifactId) || a.revision - b.revision);
}

const TAKE_ID = /^(recording|transcript)\/[A-Za-z0-9][A-Za-z0-9._-]*\/[1-9][0-9]*$/;
const DIGEST = /^sha256:[0-9a-f]{64}$/;

/** Every take and transcript ref anywhere in a value: an object with a take's artifact id, a revision of at least 1 and a sha256 digest. */
export function studioRecordingRefsIn(value: unknown): ArtifactRef[] {
  const found = new Map<string, ArtifactRef>();
  const visit = (node: unknown, depth: number): void => {
    if (depth > 64 || node === null || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item, depth + 1);
      return;
    }
    const record = node as Record<string, unknown>;
    const { artifactId, revision, digest } = record;
    if (typeof artifactId === "string" && TAKE_ID.test(artifactId) && typeof revision === "number" && Number.isSafeInteger(revision) && revision >= 1
      && typeof digest === "string" && DIGEST.test(digest)) {
      found.set(`${artifactId}@${revision}:${digest}`, { artifactId, revision, digest });
    }
    for (const child of Object.values(record)) visit(child, depth + 1);
  };
  visit(value, 0);
  return [...found.values()].sort((a, b) => a.artifactId.localeCompare(b.artifactId) || a.revision - b.revision);
}

/** The passages of a timeline: its recording id and the digest of the take it plays. A picture timeline has none. */
function timelinePassages(content: unknown): { readonly passageId: string; readonly digest: string }[] {
  const items = (content as { items?: unknown } | null)?.items;
  if (!Array.isArray(items)) return [];
  const passages: { passageId: string; digest: string }[] = [];
  for (const item of items) {
    if (item === null || typeof item !== "object") continue;
    const { kind, passageId, digest } = item as Record<string, unknown>;
    if (kind === "passage" && typeof passageId === "string" && typeof digest === "string") passages.push({ passageId, digest });
  }
  return passages;
}

/**
 * Every take and transcript a document's content names, and for a timeline the take each passage resolves to: the take `recording/<passageId>/<n>`
 * whose recorded digest is the passage's digest (the digest, never the latest take: a replaced take keeps its ordinal). Reads the `recording` type
 * index once, and only when the timeline has a passage, so a picture write reads nothing more than it did.
 */
export async function studioContentLineage(reader: Pick<StateTransaction, "get">, address: { readonly accountId: string; readonly productionId: string },
  type: ArtifactType, content: unknown): Promise<ArtifactRef[]> {
  const refs = studioRecordingRefsIn(content);
  if (type === "timeline") {
    const passages = timelinePassages(content);
    // A picture production's timeline can carry passages too (narration over a cut): they are not recordings, so nothing is resolved or refused for them.
    // Only a timeline that has a passage reads the commission, so every other write reads nothing more than it did.
    if (passages.length > 0 && await productionMedium(reader, address) === "audio") {
      const index = await reader.get<StudioArtifactIndex>(studioArtifactIndexPath(address.accountId, address.productionId, "recording"));
      const resolved = new Set<number>();
      for (const [artifactId, entry] of Object.entries(index?.entries ?? {})) {
        if (!artifactId.startsWith("recording/") || entry === null || typeof entry !== "object") continue;
        const id = artifactId.split("/")[1];
        passages.forEach((passage, position) => {
          if (passage.passageId !== id || passage.digest !== entry.digest) return;
          resolved.add(position);
          refs.push({ artifactId, revision: entry.revision, digest: entry.digest });
        });
      }
      // A passage that plays no recorded take cannot be held when that take's grant is withdrawn: the write is refused, never recorded without its lineage.
      if (resolved.size !== passages.length) throw new StateValueIntegrityError("a passage names no recorded take");
    }
  }
  const unique = new Map<string, ArtifactRef>();
  for (const ref of refs) unique.set(`${ref.artifactId}@${ref.revision}`, ref);
  return [...unique.values()].sort((a, b) => a.artifactId.localeCompare(b.artifactId) || a.revision - b.revision);
}

export type StudioLineageSource =
  | { readonly from: "content" }
  | { readonly from: "producer"; readonly producers: readonly string[] }
  | { readonly from: "none"; readonly why: string };

/**
 * Every type downstream of `recording` or `transcript` in the audio dependency graph, and where its lineage comes from. The inventory test computes
 * this set from the graph and fails when a type is missing here, an entry names an unreachable type, a `content` type is one `studioContentLineage`
 * does not read, or a `producer` does not set `inputs`.
 */
export const STUDIO_RECORDING_LINEAGE: Readonly<Partial<Record<ArtifactType, StudioLineageSource>>> = {
  "recording-set": { from: "content" },
  transcript: { from: "content" },
  timeline: { from: "content" },
  "sound-edit": { from: "content" },
  "edit-decision": { from: "producer", producers: ["packages/pipeline/src/hosted/studio/edit-decision.ts#rederiveStudioEditDecision"] },
  mix: { from: "producer", producers: ["packages/pipeline/src/hosted/studio/agent-candidates.ts#bindCandidateInputDigests"] },
  titles: { from: "producer", producers: ["packages/pipeline/src/hosted/studio/agent-candidates.ts#bindCandidateInputDigests"] },
  captions: { from: "producer", producers: ["packages/pipeline/src/hosted/studio/editorial/captions.ts#writeStudioCaptions"] },
  "cut-proxy": { from: "producer", producers: ["packages/pipeline/src/hosted/studio/editorial/advance.ts#advanceEditorial"] },
  "program-mix": { from: "producer", producers: ["packages/pipeline/src/hosted/studio/editorial/finishing-advance.ts#advanceFinishing"] },
  "finished-cut": { from: "none", why: "Written only by a picture production's cut render; a sound-only production's final program is program-mix." },
  master: { from: "none", why: "No writer exists in this tree; the delivery lane must name its program in inputs (contract 4.8 of the consent boundary)." },
  "delivery-manifest": { from: "none", why: "No writer exists in this tree; the delivery lane must name what it packages in inputs (contract 4.8 of the consent boundary)." },
};

/**
 * The types made from recordings and transcripts. A consent snapshot fences the artifacts the *plan* is read from; these types cannot change a plan,
 * and a transcript or a render written while a review copy is being made must not move that fence (it read as missing consent).
 */
export const STUDIO_RECORDING_DERIVED_TYPES: ReadonlySet<ArtifactType> = new Set(
  (Object.keys(STUDIO_RECORDING_LINEAGE) as ArtifactType[]).filter((type) => type !== "recording-set"),
);
