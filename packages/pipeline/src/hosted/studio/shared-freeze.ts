import { validateReviewDecision, type StudioReviewDecision } from "../../../../core/src/studio/review.ts";
import { validateSharedFreeze, type StudioSharedFreeze } from "../../../../core/src/studio/shared-freeze.ts";
import type { StudioProjectKind } from "../../../../core/src/studio/projects.ts";
import { validateStudioPointer, type StudioPointer } from "../../../../core/src/studio/revision.ts";
import { StateConflict, type StateDatabase, type StateTransaction } from "../production-state.ts";
import { canonicalStateJson, StateValueIntegrityError } from "../state-values.ts";
import { loadStudioArtifacts } from "./artifact-store.ts";
import { studioArtifactIndexPath, studioArtifactPointerPath, studioReviewDecisionPath, studioReviewHeadPath, studioSubjectKey, type StudioArtifactIndex, type StudioArtifactSnapshot } from "./contract.ts";
import { buildStudioBindingState } from "./binding-state.ts";
import { studioDecisionBinding } from "./graph.ts";
import { readStudioPolicy } from "./production.ts";
import { HUMAN_CURRENCY_KEYS } from "./human-currency.ts";
import type { StudioAddress } from "./controller-core.ts";
import { effectiveStudioArtifacts, loadStudioLayers, type StudioLayerSnapshot } from "./effective.ts";
import { sharedLayerTypes, studioLayerArtifactIndexPath as sharedLayerIndexPath, studioLayerArtifactPointerPath as sharedLayerPointerPath, type StudioLayer } from "./scope-store.ts";
import { STUDIO_ARTIFACT_INDEX_FORMAT, STUDIO_REVIEW_HEAD_FORMAT } from "./kind.ts";
import { readStudioReviewVersion, type StudioReviewHead } from "./review-records.ts";
import { studioSharedFreezePath } from "./shared-freeze-path.ts";
import { studioProjectsPath } from "./projects.ts";

export interface StudioSharedFreezePrepared {
  readonly address: StudioAddress;
  readonly layers: StudioSharedFreeze["layers"];
  readonly scopes: unknown | null;
  readonly indexes: readonly { readonly path: string; readonly value: StudioArtifactIndex | null }[];
}


/** Reads every current source and the indexes that fence additions as well as changed pointers. */
export async function prepareStudioSharedFreeze(db: StateDatabase, address: StudioAddress): Promise<StudioSharedFreezePrepared> {
  const scopePath = studioProjectsPath(address.accountId);
  const scopes = await db.get<unknown>(scopePath);
  const layers = await loadStudioLayers(db, address);
  const own = await loadStudioArtifacts(db, address);
  effectiveStudioArtifacts(own, layers);
  const sources: StudioLayerSnapshot[] = [...layers.shared];
  if (layers.series !== null) {
    const layer: StudioLayer = { kind: "project", projectId: layers.series.seriesId };
    sources.push(...layers.seriesState.map((snapshot) => ({ ...snapshot, layer })));
  }
  const layerKinds: { layer: StudioLayer; kind: StudioProjectKind }[] = layers.chain.map((project) => ({ layer: { kind: "project", projectId: project.projectId }, kind: project.kind }));
  const indexes: { path: string; value: StudioArtifactIndex | null }[] = [];
  for (const item of layerKinds) {
    for (const type of sharedLayerTypes(item.kind).filter((type) => type !== "series-state" || item.layer.projectId === layers.series?.seriesId)) {
      const path = sharedLayerIndexPath(address.accountId, item.layer, type);
      const value = await db.get<StudioArtifactIndex>(path);
      const expected = sources.filter((source) => source.type === type && JSON.stringify(source.layer) === JSON.stringify(item.layer));
      const entries = value?.entries ?? {};
      if (Object.keys(entries).length !== expected.length || expected.some((source) => entries[source.artifactId]?.revision !== source.revision || entries[source.artifactId]?.digest !== source.digest)) {
        throw new StateConflict("shared artifacts moved while preparing the freeze");
      }
      indexes.push({ path, value });
    }
  }
  if (canonicalStateJson(await db.get<unknown>(scopePath)) !== canonicalStateJson(scopes)) throw new StateConflict("placement moved while preparing the freeze");
  const frozen = sources.map(({ layer, artifactId, type, revision, digest }) => ({ layer, artifactId, type, revision, digest }));
  frozen.sort((a, b) => {
    const aId = a.layer.projectId;
    const bId = b.layer.projectId;
    return aId < bId ? -1 : aId > bId ? 1 : a.artifactId < b.artifactId ? -1 : a.artifactId > b.artifactId ? 1 : 0;
  });
  return { address, layers: frozen, scopes, indexes };
}

/** Called before any writes in the release decision transaction. A changed source refuses the entire decision. */
export async function writeStudioSharedFreeze(tx: StateTransaction, prepared: StudioSharedFreezePrepared, decisionId: string, at: string): Promise<void> {
  const candidate = { schemaVersion: 1, productionId: prepared.address.productionId, decisionId, frozenAt: at, layers: prepared.layers };
  const checked = validateSharedFreeze(candidate);
  if (!checked.valid) throw new StateValueIntegrityError(`invalid shared freeze: ${JSON.stringify(checked.failures)}`);
  const scopes = await tx.get<unknown>(studioProjectsPath(prepared.address.accountId));
  if (canonicalStateJson(scopes) !== canonicalStateJson(prepared.scopes)) throw new StateConflict("placement moved before the release");
  for (const index of prepared.indexes) {
    const current = await tx.get<StudioArtifactIndex>(index.path);
    if (canonicalStateJson(current) !== canonicalStateJson(index.value)) throw new StateConflict("shared artifact index moved before the release");
  }
  for (const item of prepared.layers) {
    const pointer = await tx.get<StudioPointer>(sharedLayerPointerPath(prepared.address.accountId, item.layer, item.artifactId));
    if (pointer === null || !validateStudioPointer(pointer).valid || pointer.artifactId !== item.artifactId || pointer.type !== item.type || pointer.revision !== item.revision || pointer.digest !== item.digest) {
      throw new StateConflict("shared artifact moved before the release");
    }
  }
  tx.set(studioSharedFreezePath(prepared.address), checked.value);
}

/** Whether the production's shared record is frozen: `current`, legitimately `voided` (an input changed, or a newer decision), `corrupt` (a pointer disagrees with its index entry) or never frozen (`none`). */
export type StudioSharedFreezeState =
  | { readonly state: "none" | "voided" | "corrupt" }
  | { readonly state: "current"; readonly freeze: StudioSharedFreeze };

/** Freeze currency is decision-binding based and independent of later check runs. `agreement` adds the index/pointer agreement check and belongs only to reads inside one transaction snapshot. */
export async function studioSharedFreezeStateFrom(reader: Pick<StateTransaction, "get">, address: StudioAddress, stored: unknown, options: { readonly agreement?: boolean } = {}): Promise<StudioSharedFreezeState> {
    if (stored === null) return { state: "none" };
    const checked = validateSharedFreeze(stored);
    if (!checked.valid || checked.value.productionId !== address.productionId) throw new StateValueIntegrityError("invalid shared freeze");
    const head = await reader.get<StudioReviewHead>(studioReviewHeadPath(address.accountId, address.productionId));
    if (head === null) return { state: "voided" };
    if (head.format !== STUDIO_REVIEW_HEAD_FORMAT || head.productionId !== address.productionId) throw new StateValueIntegrityError("invalid studio review head");
    const versionNumber = head.current[studioSubjectKey("package", { kind: "production" })];
    if (versionNumber === undefined) return { state: "voided" };
    const version = await readStudioReviewVersion(reader, address, versionNumber);
    // The head names a current review whose record is absent: the release record cannot be trusted, which is not the same as a newer review voiding it.
    if (version === null) return { state: "corrupt" };
    if (version.version.version !== versionNumber || version.version.productionId !== address.productionId || version.version.stage !== "package" || version.version.subject.kind !== "production" || version.state.version !== versionNumber) throw new StateValueIntegrityError("invalid current package review");
    let latest: StudioReviewDecision | null = null;
    for (const id of version.state.decisionIds) {
      const raw = await reader.get<unknown>(studioReviewDecisionPath(address.accountId, address.productionId, id));
      if (raw === null) throw new StateValueIntegrityError("package review decision is missing");
      const decision = validateReviewDecision(raw);
      if (!decision.valid || decision.value.id !== id || decision.value.version !== versionNumber || decision.value.stage !== "package" || decision.value.subject.kind !== "production") throw new StateValueIntegrityError("invalid package review decision");
      if (latest === null || decision.value.committedSequence > latest.committedSequence) latest = decision.value;
    }
    if (latest?.id !== checked.value.decisionId || latest.decision !== "approve") return { state: "voided" };
    // readStudioPolicy only uses get; no effective-layer lookup is made here.
    const policy = await readStudioPolicy(reader as StateDatabase, address);
    const artifacts: StudioArtifactSnapshot[] = [];
    for (const type of ["delivery-manifest", "master", "master-spec", "deliverables", "edit-decision", "finished-cut", "program-mix", "captions", "script"] as const) {
      const index = await reader.get<StudioArtifactIndex>(studioArtifactIndexPath(address.accountId, address.productionId, type));
      if (index === null) continue;
      if (index.format !== STUDIO_ARTIFACT_INDEX_FORMAT || index.type !== type) throw new StateValueIntegrityError("invalid artifact index");
      // The binding below is built from the index entry's revision and digest alone. The optimistic fence (artifactFence) reads it that way, because
      // a plain database can take a commit between two gets, which would read as corruption rather than as a changed view. A read that runs inside
      // one transaction snapshot (agreement: true) also requires each pointer to agree with its entry; a persisted disagreement fails closed, so the
      // release is not current, writes to the shared record are held (not unlocked), and nothing from the pointer's revision is shown as released.
      for (const [artifactId, entry] of Object.entries(index.entries)) {
        if (options.agreement === true) {
          const pointer = await reader.get<StudioPointer>(studioArtifactPointerPath(address.accountId, address.productionId, artifactId));
          if (pointer === null || !validateStudioPointer(pointer).valid || pointer.type !== type
            || pointer.artifactId !== artifactId || pointer.revision !== entry.revision || pointer.digest !== entry.digest) return { state: "corrupt" };
        }
        artifacts.push({ artifactId, type, revision: entry.revision, digest: entry.digest, content: null, inputDigest: null });
      }
    }
    // A live manifest pointer whose index or entry is missing is a mismatch, not an input that voided the release.
    if (options.agreement === true && !artifacts.some((item) => item.artifactId === "delivery-manifest")
      && await reader.get<StudioPointer>(studioArtifactPointerPath(address.accountId, address.productionId, "delivery-manifest")) !== null) return { state: "corrupt" };
    const state = buildStudioBindingState({ productionId: address.productionId, artifacts, policy });
    const binding = studioDecisionBinding(state, "package", { kind: "production" });
    return binding.ok && HUMAN_CURRENCY_KEYS.every((key) => binding.binding[key] === latest!.digests[key]) ? { state: "current", freeze: checked.value } : { state: "voided" };
}

export async function currentStudioSharedFreezeFrom(reader: Pick<StateTransaction, "get">, address: StudioAddress, stored: unknown, options: { readonly agreement?: boolean } = {}): Promise<StudioSharedFreeze | null> {
  const result = await studioSharedFreezeStateFrom(reader, address, stored, options);
  return result.state === "current" ? result.freeze : null;
}

/** For write guards: a corrupt release is not unfrozen. True while the shared record is frozen or its release record cannot be trusted. */
export async function studioSharedFreezeHoldsWrites(db: StateDatabase, address: StudioAddress): Promise<boolean> {
  const result = await db.transaction(async (reader) => studioSharedFreezeStateFrom(reader, address, await reader.get<unknown>(studioSharedFreezePath(address)), { agreement: true }));
  return result.state === "current" || result.state === "corrupt";
}

export async function readCurrentStudioSharedFreeze(db: StateDatabase, address: StudioAddress): Promise<StudioSharedFreeze | null> {
  return db.transaction(async (reader) => currentStudioSharedFreezeFrom(reader, address, await reader.get<unknown>(studioSharedFreezePath(address)), { agreement: true }));
}
