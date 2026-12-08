import { artifactRefSchema, artifactTypeSchema, type ArtifactRef, type ArtifactType } from "../../../../core/src/studio/common.ts";
import { validateScript } from "../../../../core/src/studio/documents/script.ts";
import { validateShotContract } from "../../../../core/src/studio/documents/shot-contract.ts";
import type { StudioPointer, StudioRevision } from "../../../../core/src/studio/revision.ts";
import { reservationPath, type Reservation } from "../budget-state.ts";
import { validateAccountedOperation } from "../operation-accounting.ts";
import { hostedOperationPath, type ProviderOperation } from "../operation-state.ts";
import { StateConflict, type StateDatabase, type StateTransaction } from "../production-state.ts";
import { StateValueIntegrityError } from "../state-values.ts";
import { captureStudioAudioConsent, studioAudioReviewConsent, studioConsentLibraryDetail, type StudioConsentHeldReason } from "./audio/consent.ts";
import { loadStudioArtifacts, readStudioArtifact } from "./artifact-store.ts";
import { studioArtifactIndexPath, studioArtifactPointerPath, studioDigest, type StudioArtifactIndex, type StudioRuntime } from "./contract.ts";
import type { StudioAddress } from "./controller-core.ts";
import { STUDIO_DEPENDENCY_GRAPH, type StudioArtifactTypeNode } from "./dependency-graph.ts";
import { STUDIO_ARTIFACT_INDEX_FORMAT } from "./kind.ts";
import { studioGrantedMediaFrom } from "./media-store.ts";
import type { StudioStoredMedia } from "./media-ports.ts";
import { loadStudioStageRegistry } from "./stage-registry.ts";
import type { StageId } from "./stage-view.ts";

/** The order and membership of the Library filter are product data, not file extensions. */
export const STUDIO_PRODUCTION_LIBRARY_KINDS = [
  { id: "all", label: "All", types: [] },
  { id: "sketches", label: "Sketches", types: ["poc-study", "board-study", "shot-still"] },
  { id: "narration", label: "Narration", types: ["scratch-narration", "voice-take"] },
  { id: "music", label: "Music", types: ["temp-score", "score-take"] },
  { id: "takes", label: "Takes", types: ["take", "bridge-take"] },
  { id: "cuts", label: "Cuts", types: ["cut-proxy", "finished-cut"] },
] as const satisfies readonly { readonly id: string; readonly label: string; readonly types: readonly ArtifactType[] }[];

export type StudioProductionLibraryKind = typeof STUDIO_PRODUCTION_LIBRARY_KINDS[number]["id"];
export type StudioProductionLibraryCategory = Exclude<StudioProductionLibraryKind, "all">;
export type StudioProductionLibraryMediaKind = "image" | "video" | "audio" | "other";

/** A descriptor, not a URL. The caller's authorized library media route must resolve it again. */
export interface StudioProductionLibraryMedia {
  readonly artifactId: string;
  readonly revision: number;
  readonly digest: string;
  readonly kind: StudioProductionLibraryMediaKind;
}

export interface StudioProductionLibraryItem {
  readonly artifactId: string;
  readonly type: ArtifactType;
  readonly revision: number;
  readonly digest: string;
  /** Null means the media appears only under All. */
  readonly kind: StudioProductionLibraryCategory | null;
  readonly caption: string;
  readonly text: string | null;
  readonly details: readonly string[];
  readonly createdAt: string;
  readonly model: string | null;
  /** Only an actual, recorded settlement of this exact result; never a quote or provisional charge. */
  readonly settledMicros: number | null;
  readonly stage: { readonly id: StageId; readonly label: string; readonly href: string } | null;
  readonly media: StudioProductionLibraryMedia;
  readonly mediaType: string;
  readonly held: StudioConsentHeldReason | null;
  readonly bytes: number;
  readonly durationSeconds: number | null;
}

export interface StudioProductionLibraryView {
  readonly productionId: string;
  readonly kind: StudioProductionLibraryKind;
  readonly kinds: typeof STUDIO_PRODUCTION_LIBRARY_KINDS;
  readonly items: readonly StudioProductionLibraryItem[];
}

export class StudioProductionLibraryKindRefused extends Error {
  readonly code = "invalid_kind";
  constructor() {
    super("Unknown production library kind");
    this.name = "StudioProductionLibraryKindRefused";
  }
}

let mediaIdPatterns: Map<ArtifactType, RegExp[]> | undefined;
function mediaTypes(): ArtifactType[] {
  const nodes: Readonly<Record<string, StudioArtifactTypeNode>> = STUDIO_DEPENDENCY_GRAPH().artifactTypes;
  return artifactTypeSchema.options.filter((item) => nodes[item]?.form === "media");
}
function matchesMediaIdentity(type: ArtifactType, artifactId: string): boolean {
  if (mediaIdPatterns === undefined) {
    const nodes: Readonly<Record<string, StudioArtifactTypeNode>> = STUDIO_DEPENDENCY_GRAPH().artifactTypes;
    mediaIdPatterns = new Map(mediaTypes().map((item) => [item, nodes[item]!.idPatterns.map((pattern) =>
      new RegExp(`^${pattern.split(/(\{[^}]+\})/).map((part) =>
        /^\{[^}]+\}$/.test(part) ? "[^/]+" : part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("")}$`))]));
  }
  return mediaIdPatterns.get(type)?.some((pattern) => pattern.test(artifactId)) ?? false;
}

function categoryOf(type: ArtifactType): StudioProductionLibraryCategory | null {
  for (const kind of STUDIO_PRODUCTION_LIBRARY_KINDS) {
    if (kind.id !== "all" && (kind.types as readonly ArtifactType[]).includes(type)) return kind.id;
  }
  return null;
}

function mediaKindOf(mediaType: string): StudioProductionLibraryMediaKind {
  if (mediaType.startsWith("image/")) return "image";
  if (mediaType.startsWith("video/")) return "video";
  if (mediaType.startsWith("audio/")) return "audio";
  return "other";
}

/** A render is never in a stage's patterns (a render landing must not move a call), so the library names the stage that shows it. */
const RENDER_STAGE: Readonly<Record<string, StageId>> = { "cut-proxy": "cut", "program-mix": "mix", "finished-cut": "qc" };

function stageOf(productionId: string, artifactId: string, type: ArtifactType): StudioProductionLibraryItem["stage"] {
  if (!matchesMediaIdentity(type, artifactId)) return null;
  const parts = artifactId.split("/");
  const registry = loadStudioStageRegistry();
  const shown = RENDER_STAGE[artifactId];
  const stage = shown !== undefined ? registry.byId[shown] : registry.inPhaseOrder.find(({ artifacts }) => artifacts.patterns.some((pattern) => {
    const expected = pattern.split("/");
    return expected.length === parts.length && expected.every((part, index) => part === "*" || part === parts[index]);
  }));
  return stage === undefined ? null : {
    id: stage.id, label: stage.label,
    href: `/studio/${encodeURIComponent(productionId)}/${encodeURIComponent(stage.id)}`,
  };
}

/** Text must come from the exact input revision the media cites, not the current version of a similarly named document. */
async function citedText(db: StateDatabase, address: StudioAddress, revision: StudioRevision): Promise<string | null> {
  if (!matchesMediaIdentity(revision.type, revision.artifactId)) return null;
  const parts = revision.artifactId.split("/");
  const shotId = revision.type === "board-study" || revision.type === "shot-still" || revision.type === "take" ? parts[1] : undefined;
  const lineId = revision.type === "scratch-narration" || revision.type === "voice-take" ? parts[1] : undefined;
  const target = shotId !== undefined ? `shot-contract/${shotId}` : lineId !== undefined ? "script" : null;
  if (target === null) return null;
  const input = revision.inputs?.find((entry) => entry.artifactId === target);
  if (input === undefined) return null;
  const artifact = await readStudioArtifact(db, { ...address, artifactId: target, revision: input.revision });
  if (artifact === null || artifact.revision.digest !== input.digest || artifact.content === null) return null;
  if (shotId !== undefined) {
    if (artifact.revision.type !== "shot-contract") return null;
    const checked = validateShotContract(artifact.content);
    if (!checked.valid || checked.value.id !== shotId) throw new StateValueIntegrityError("invalid cited shot contract");
    return checked.value.subjectAction ?? null;
  }
  if (artifact.revision.type !== "script") return null;
  const checked = validateScript(artifact.content);
  if (!checked.valid) throw new StateValueIntegrityError("invalid cited script");
  return checked.value.lines.find((line) => line.id === lineId)?.text ?? null;
}

async function actualSettlement(db: StateDatabase, address: StudioAddress, revision: StudioRevision): Promise<number | null> {
  if (revision.operationId === undefined || revision.generator === undefined) return null;
  const operation = await db.get<ProviderOperation>(hostedOperationPath(address.accountId, revision.operationId));
  if (operation === null || operation.id !== revision.operationId || operation.productionId !== address.productionId
    || operation.resultDigest !== revision.digest || operation.provider !== revision.generator.provider
    || operation.model !== revision.generator.model || operation.state !== "settled") return null;
  const basis = operation.accounting?.basis;
  if (basis !== undefined && basis !== "provider_billed" && basis !== "operator_invoice") return null;
  const reservation = await db.get<Reservation>(reservationPath(address.accountId, operation.id));
  if (reservation === null || reservation.actionId !== operation.id || reservation.productionId !== address.productionId
    || reservation.maximumMicros !== operation.maximumMicros) return null;
  validateAccountedOperation(operation, reservation);
  return operation.actualMicros;
}

function itemOf(address: StudioAddress, revision: StudioRevision, media: StudioStoredMedia,
  text: string | null, settledMicros: number | null, held: StudioProductionLibraryItem["held"]): StudioProductionLibraryItem {
  const details = [`Version ${revision.revision}`];
  if (media.durationSeconds !== null) details.push(`Duration: ${media.durationSeconds} seconds`);
  return {
    artifactId: revision.artifactId, type: revision.type, revision: revision.revision, digest: revision.digest,
    kind: categoryOf(revision.type), caption: held === null ? revision.summary : revision.type === "recording" ? `Recording ${revision.artifactId.split("/")[1]} withheld` : "Media withheld", text: held === null ? text : null,
    details: held === null ? details : [...details, studioConsentLibraryDetail(held)], createdAt: revision.createdAt,
    model: revision.generator?.model ?? null, settledMicros, stage: stageOf(address.productionId, revision.artifactId, revision.type),
    media: { artifactId: revision.artifactId, revision: revision.revision, digest: revision.digest, kind: mediaKindOf(media.mediaType) },
    mediaType: media.mediaType, bytes: media.bytes, durationSeconds: media.durationSeconds, held,
  };
}

/** Resolve one indexed media revision without loading the production's library history. */
export async function readStudioProductionLibraryMedia(
  rt: StudioRuntime, address: StudioAddress, media: Pick<StudioProductionLibraryMedia, "artifactId" | "revision" | "digest">,
): Promise<StudioStoredMedia | null> {
  const ref = artifactRefSchema.safeParse(media);
  if (!ref.success || ref.data.artifactId.length > 500) return null;
  if (rt.media === undefined) throw new StateConflict("production library media store unavailable");
  const { artifactId, revision, digest } = ref.data;
  const { accountId, productionId } = address;
  const pointer = await rt.db.get<StudioPointer>(studioArtifactPointerPath(accountId, productionId, artifactId));
  if (pointer === null || !mediaTypes().includes(pointer.type)) return null;
  const record = await readStudioArtifact(rt.db, { ...address, artifactId, revision });
  if (record === null) return null;
  if (pointer.artifactId !== artifactId || record.pointer.artifactId !== artifactId || record.pointer.type !== pointer.type
    || record.revision.artifactId !== artifactId || record.revision.type !== pointer.type || record.content !== null) {
    throw new StateValueIntegrityError("production library artifact revision mismatch");
  }
  if (record.revision.digest !== digest) return null;
  const index = await rt.db.get<StudioArtifactIndex>(studioArtifactIndexPath(accountId, productionId, pointer.type));
  if (index === null) return null;
  if (index.format !== STUDIO_ARTIFACT_INDEX_FORMAT || index.type !== pointer.type || typeof index.entries !== "object"
    || index.entries === null || Array.isArray(index.entries)) throw new StateValueIntegrityError("invalid artifact index");
  if (!Object.hasOwn(index.entries, artifactId)) return null;
  const snapshot = await captureStudioAudioConsent(rt.db, address);
  const consent = await rt.db.transaction((tx) => studioAudioReviewConsent(tx, address, new Date((rt.clock ?? Date.now)()).toISOString(), snapshot, { refs: [ref.data], digests: [digest] }));
  if (!consent.covered) return null;
  const stored = await rt.media.store.stat(address, digest);
  return stored !== null && stored.digest === digest ? stored : null;
}

export class StudioProductionLibraryChanged extends Error {
  readonly code = "view_changed";
}

export interface StudioProductionLibraryRead extends StudioProductionLibraryView {
  readonly assertCurrent: (reader: Pick<StateTransaction, "get">) => Promise<void>;
}

/** Only media types are passed here. Their indexes, pointers and immutable revision records need no document hydration. */
async function discoverLibrary(db: StateDatabase, address: StudioAddress, types: readonly ArtifactType[]) {
  return db.transaction(async (tx) => {
    const basis = new Map<string, string>();
    const reader: StateDatabase = {
      get: async <T>(path: string) => {
        const value = await tx.get<T>(path);
        if (!path.includes("/revisions/")) basis.set(path, studioDigest(value));
        return value;
      },
      transaction: () => { throw new Error("library discovery cannot start a transaction"); },
      listActions: () => { throw new Error("library discovery cannot list actions"); },
    };
    return { snapshots: await loadStudioArtifacts(reader, address, types), basis };
  });
}

/** Only the media refs from this member's scoped stage projection, with a final response fence owned by the caller. */
export type StudioLibraryStageScope = (stageId: StageId) => Promise<readonly ArtifactRef[]>;

/** The caller authorizes the production and rechecks access and the stage sources before returning the view. */
export async function readStudioProductionLibrary(rt: StudioRuntime, address: StudioAddress, kind?: string | null,
  scopeStage?: StudioLibraryStageScope): Promise<StudioProductionLibraryRead> {
  const selected = STUDIO_PRODUCTION_LIBRARY_KINDS.find((entry) => entry.id === (kind ?? "all"));
  if (selected === undefined) throw new StudioProductionLibraryKindRefused();
  const types: readonly ArtifactType[] = selected.id === "all" ? mediaTypes() : selected.types;
  const { snapshots, basis } = await discoverLibrary(rt.db, address, types);
  const consentSnapshot = await captureStudioAudioConsent(rt.db, address);
  if (snapshots.length > 0 && rt.media === undefined) throw new StateConflict("production library media store unavailable");
  const shownByStage = new Map<StageId, Promise<readonly ArtifactRef[]>>();
  const items = (await Promise.all(snapshots.map(async (snapshot) => {
    const resolve = async (version: number, shownDigest?: string): Promise<StudioProductionLibraryItem | null> => {
      const record = await readStudioArtifact(rt.db, { ...address, artifactId: snapshot.artifactId, revision: version });
      if (record === null) throw new StateValueIntegrityError("production library artifact revision missing");
      const revision = record.revision;
      if (record.pointer.artifactId !== snapshot.artifactId || record.pointer.type !== snapshot.type
        || revision.artifactId !== snapshot.artifactId || revision.type !== snapshot.type || record.content !== null) {
        throw new StateValueIntegrityError("production library artifact revision mismatch");
      }
      if (shownDigest !== undefined && revision.digest !== shownDigest) return null;
      const media = shownDigest === undefined ? await rt.media!.store.stat(address, revision.digest)
        : await rt.db.transaction((tx) => studioGrantedMediaFrom(tx, address, shownDigest, false));
      if (media === null || media.digest !== revision.digest) return null;
      const ref = { artifactId: revision.artifactId, revision: revision.revision, digest: revision.digest };
      const consent = await rt.db.transaction((tx) => studioAudioReviewConsent(tx, address, new Date((rt.clock ?? Date.now)()).toISOString(), consentSnapshot, { refs: [ref], digests: [ref.digest] }));
      const held = consent.covered ? null : consent.reason;
      const [text, settledMicros] = await Promise.all([
        held === null ? citedText(rt.db, address, revision) : null, shownDigest === undefined ? actualSettlement(rt.db, address, revision) : null,
      ]);
      return itemOf(address, revision, media, text, settledMicros, held);
    };
    if (scopeStage === undefined) return Promise.all(Array.from({ length: snapshot.revision }, (_, index) => resolve(index + 1)));
    const stage = stageOf(address.productionId, snapshot.artifactId, snapshot.type);
    if (stage === null) return [];
    let shown = shownByStage.get(stage.id);
    if (shown === undefined) {
      shown = scopeStage(stage.id);
      shownByStage.set(stage.id, shown);
    }
    const versions = new Map<number, string>();
    for (const ref of await shown) {
      if (ref.artifactId === snapshot.artifactId && ref.revision <= snapshot.revision) versions.set(ref.revision, ref.digest);
    }
    return Promise.all([...versions].map(([revision, digest]) => resolve(revision, digest)));
  }))).flat().filter((item): item is StudioProductionLibraryItem => item !== null);
  const order = (item: StudioProductionLibraryItem) => {
    const index = STUDIO_PRODUCTION_LIBRARY_KINDS.findIndex((entry) => entry.id === item.kind);
    return index < 0 ? STUDIO_PRODUCTION_LIBRARY_KINDS.length : index;
  };
  items.sort((a, b) => order(a) - order(b) || b.createdAt.localeCompare(a.createdAt)
    || a.artifactId.localeCompare(b.artifactId) || b.revision - a.revision);
  return {
    productionId: address.productionId, kind: selected.id, kinds: STUDIO_PRODUCTION_LIBRARY_KINDS, items,
    assertCurrent: async (reader) => {
      for (const [path, expected] of basis) {
        if (studioDigest(await reader.get(path)) !== expected) throw new StudioProductionLibraryChanged("The library changed while it was being read");
      }
      for (const item of items) {
        const ref = { artifactId: item.artifactId, revision: item.revision, digest: item.digest };
        const consent = await studioAudioReviewConsent(reader, address, new Date((rt.clock ?? Date.now)()).toISOString(), consentSnapshot, { refs: [ref], digests: [ref.digest] });
        if ((consent.covered ? null : consent.reason) !== item.held) throw new StudioProductionLibraryChanged("Recording consent changed while the library was being read");
      }
    },
  };
}
