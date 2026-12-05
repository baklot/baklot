import type { ArtifactRef, ArtifactType, StudioMedium } from "../../../../../core/src/studio/common.ts";
import type { StateTransaction } from "../../production-state.ts";
import { StateValueIntegrityError } from "../../state-values.ts";
import { productionMedium } from "../commission-store.ts";
import { studioArtifactIndexPath, type StudioArtifactIndex } from "../contract.ts";
import { STUDIO_RECORDING_LINEAGE, type StudioArtifactLineage } from "./lineage-classes.ts";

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
 * Whether a write's lineage or inputs depend on its production's medium. The store reads the medium before the write's transaction only for those
 * writes. Audio adds the sources a write declares and the takes its content names to a revision's inputs, and resolves a passage to its take; picture
 * keeps exactly the caller's inputs and resolves no passage. A write that declares no source, gives no inputs, names no take and is not a recording
 * reads nothing, as on main.
 */
export function studioLineageNeedsMedium(write: {
  readonly type: ArtifactType;
  readonly content: unknown;
  readonly inputs?: readonly ArtifactRef[] | undefined;
  readonly lineage?: StudioArtifactLineage | undefined;
}): boolean {
  if (write.inputs !== undefined || write.lineage?.from === "sources") return true;
  if (!Object.hasOwn(STUDIO_RECORDING_LINEAGE, write.type)) return false;
  const source = STUDIO_RECORDING_LINEAGE[write.type].from;
  if (source === "recording") return true;
  return source === "content" && (studioRecordingRefsIn(write.content).length > 0 || (write.type === "timeline" && timelinePassages(write.content).length > 0));
}

/**
 * Every take and transcript a document's content names, and for a timeline the take each passage resolves to. An outside reader passes no medium:
 * a timeline with a passage reads its production's medium here. A writer inside its transaction calls `studioContentLineageWith` with the medium it
 * read before that transaction.
 */
export async function studioContentLineage(reader: Pick<StateTransaction, "get">, address: { readonly accountId: string; readonly productionId: string },
  type: ArtifactType, content: unknown): Promise<ArtifactRef[]> {
  const medium = type === "timeline" && timelinePassages(content).length > 0 ? await productionMedium(reader, address) : null;
  return studioContentLineageWith(reader, address, type, content, medium);
}

/**
 * The lineage of `content` with its production's medium already read. A timeline's passage resolves to a take only for audio, and only inside the
 * transaction that writes it: the take is `recording/<passageId>/<n>` whose recorded digest is the passage's digest (the digest, never the latest
 * take, because a replaced take keeps its ordinal). A passage with no medium is refused, because the medium was not read before the transaction. A
 * picture timeline's passages are narration over a cut, not recordings, so nothing is resolved or refused for them.
 */
export async function studioContentLineageWith(reader: Pick<StateTransaction, "get">, address: { readonly accountId: string; readonly productionId: string },
  type: ArtifactType, content: unknown, medium: StudioMedium | null): Promise<ArtifactRef[]> {
  const refs = studioRecordingRefsIn(content);
  if (type === "timeline") {
    const passages = timelinePassages(content);
    if (passages.length > 0) {
      if (medium === null) throw new StateValueIntegrityError("a passage needs its production's medium, read before the write's transaction");
      if (medium === "audio") {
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
  }
  const unique = new Map<string, ArtifactRef>();
  for (const ref of refs) unique.set(`${ref.artifactId}@${ref.revision}`, ref);
  return [...unique.values()].sort((a, b) => a.artifactId.localeCompare(b.artifactId) || a.revision - b.revision);
}

export { STUDIO_RECORDING_LINEAGE, type StudioLineageSource } from "./lineage-classes.ts";

/**
 * These outputs cannot change the plan read by a consent snapshot. Keep this fence exclusion independent of the
 * exhaustive content classification: a planning document may contain words without ceasing to be a plan input.
 */
export const STUDIO_RECORDING_DERIVED_TYPES: ReadonlySet<ArtifactType> = new Set([
  "transcript", "timeline", "sound-edit", "edit-decision", "mix", "titles", "captions", "cut-proxy", "program-mix",
  "finished-cut", "master", "delivery-manifest",
]);
