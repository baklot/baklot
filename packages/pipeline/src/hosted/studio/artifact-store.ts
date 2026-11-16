/**
 * The studio artifact store (Phase C1 slice S7). A document revision is accepted only through its registry mirror and the
 * revision mirror. Each revision is immutable; the pointer and the type index move in the same transaction that creates it.
 *
 * The store never writes the production document, the controller head or any action. An autosave therefore cannot move the
 * fence that starts, re-plans or finishes an action (14 build plan C1, DISPATCH section 8 S7).
 *
 * Document content is published as a content-addressed value before the transaction: publication writes pages in bounded
 * transactions and cannot run inside one. The transaction then verifies the published manifest, checks the base, and writes.
 */
import { planRequirementCapabilitySchema } from "../../../../core/src/production-plan-v3.ts";
import { routingArtifactId, validateRoutingRecord } from "../../../../core/src/routing-record.ts";
import type { ChangeRefusal } from "../../../../core/src/studio/change-proposal.ts";
import { artifactTypeSchema, type ArtifactRef, type ArtifactType, type ChangeOrigin, type Principal } from "../../../../core/src/studio/common.ts";
import { studioDocumentValidator } from "../../../../core/src/studio/documents/index.ts";
import type { ShotContract } from "../../../../core/src/studio/documents/shot-contract.ts";
import { validateStudioPointer, validateStudioRevision, type StudioPointer, type StudioRevision } from "../../../../core/src/studio/revision.ts";
import { hasArtifactProductionGrant, hostedArtifactPath } from "../artifact-grants.ts";
import type { OwnedArtifact } from "../artifact-registry-v2.ts";
import { hostedProductionPath, StateConflict, type Json, type Production, type StateDatabase, type StateTransaction } from "../production-state.ts";
import {
  assertStateMutationBudget,
  loadJsonValueByDigest,
  publishJsonValue,
  StateValueIntegrityError,
  verifyPublishedJsonValueByDigest,
} from "../state-values.ts";
import {
  studioArtifactIndexPath,
  studioArtifactPointerPath,
  studioArtifactRevisionPath,
  studioDigest,
  studioProductionScope,
  type StudioArtifactIndex,
  type StudioArtifactSnapshot,
} from "./contract.ts";
import { STUDIO_ARTIFACT_INDEX_FORMAT, isStudioState } from "./kind.ts";

export type StudioGenerator = NonNullable<StudioRevision["generator"]>;

export type StudioFailure = { readonly field: string; readonly reason: string };

/** The write was refused by a mirror or a store rule. Nothing was written. */
export class StudioArtifactRefused extends Error {
  constructor(message: string, readonly failures: readonly StudioFailure[]) {
    super(message);
    this.name = "StudioArtifactRefused";
  }
}

/** The base revision was not the artifact's current revision. `current` is the pointer the caller must rebase on. */
export class StudioArtifactConflict extends StateConflict {
  constructor(message: string, readonly current: StudioPointer | null) {
    super(message);
    this.name = "StudioArtifactConflict";
  }
}
/** A transaction guard refused an artifact write before its revision was created. */
export class StudioArtifactGuardRefused extends Error {
  constructor(readonly refusal: ChangeRefusal) {
    super(refusal.detail);
    this.name = "StudioArtifactGuardRefused";
  }
}

export type StudioArtifactWriteGuard = (tx: Pick<StateTransaction, "get">) => Promise<ChangeRefusal | null>;


export interface StudioArtifactWrite {
  readonly accountId: string;
  readonly productionId: string;
  readonly artifactId: string;
  readonly type: ArtifactType;
  /** The revision the caller read, or null when it creates the artifact. */
  readonly baseRevision: number | null;
  /** The document content, or null for a media revision. */
  readonly content: Json | null;
  /** Required for a media revision. For a document it must equal the content digest when given. */
  readonly digest?: string;
  readonly author: Principal;
  readonly origin: ChangeOrigin;
  readonly summary: string;
  readonly operationId?: string;
  readonly proposalId?: string;
  readonly generator?: StudioGenerator;
  readonly inputs?: readonly ArtifactRef[];
  readonly inputDigest?: string;
}

export interface StudioStoreOptions {
  readonly clock?: () => number;
}

export interface StudioArtifactAddress {
  readonly accountId: string;
  readonly productionId: string;
  readonly artifactId: string;
  /** The revision to read. Omitted: the current revision. */
  readonly revision?: number;
}

export interface StudioArtifactRead {
  readonly pointer: StudioPointer;
  readonly revision: StudioRevision;
  readonly content: Json | null;
}

const DIGEST = /^sha256:[a-f0-9]{64}$/;

function refuse(message: string, failures: readonly StudioFailure[] = [{ field: "artifact", reason: message }]): never {
  throw new StudioArtifactRefused(message, failures);
}

function assertWritable(production: Production | null): asserts production is Production {
  if (production === null) throw new StateConflict("production not found");
  if (!isStudioState(production.state)) throw new StateConflict("production is not studio-v1");
  if (production.status === "cancelled" || production.status === "completed") throw new StateConflict("production is terminal");
}

function documentSchemaVersion(content: Json): number {
  const version = typeof content === "object" && content !== null && !Array.isArray(content) ? content.schemaVersion : undefined;
  if (typeof version !== "number" || !Number.isSafeInteger(version) || version < 1) refuse("document has no positive schemaVersion");
  return version;
}

/** A routing record is stored under the artifact id its own scope names (SD7). */
function checkRoutingScope(artifactId: string, content: Json): void {
  const parsed = validateRoutingRecord(content);
  if (!parsed.valid) refuse("routing record is not valid", parsed.failures);
  const expected = routingArtifactId(parsed.record.scope);
  if (expected !== artifactId) refuse(`routing record belongs at ${expected}, not ${artifactId}`);
}

/**
 * Writes one revision of an artifact. The base must be the artifact's current revision, or null for a new artifact.
 * Returns the revision record written.
 */
export async function writeStudioArtifact(db: StateDatabase, write: StudioArtifactWrite, options: StudioStoreOptions = {}, guard?: StudioArtifactWriteGuard): Promise<StudioRevision> {
  if (guard !== undefined) {
    const guardRefusal = await db.transaction((tx) => guard(tx));
    if (guardRefusal !== null) throw new StudioArtifactGuardRefused(guardRefusal);
  }
  const { accountId, productionId, artifactId, type, content } = write;
  if (!artifactTypeSchema.safeParse(type).success) refuse(`unknown artifact type ${String(type)}`);
  const scope = studioProductionScope(accountId, productionId);
  const validator = studioDocumentValidator(type);

  let digest: string;
  let schemaVersion: number | null;
  if (content !== null) {
    if (validator === undefined) refuse(`no runtime schema for ${type}`);
    const checked = validator(content);
    if (!checked.valid) refuse(`${type} does not match its schema`, checked.failures);
    if (type === "shot-contract") {
      // L-PROV P4 removes this guard after widening the production plan schema and mirror.
      const shot = checked.value as unknown as ShotContract;
      const failures = shot.requirements.capabilities.flatMap((capability, index) => {
        const result = planRequirementCapabilitySchema.safeParse(capability);
        return result.success ? [] : result.error.issues.map((issue) => ({
          field: `requirements.capabilities[${index}]`,
          reason: issue.message,
        }));
      });
      if (failures.length > 0) refuse(`${type} does not match its schema`, failures);
    }
    digest = studioDigest(content);
    if (write.digest !== undefined && write.digest !== digest) refuse("digest does not match the content");
    schemaVersion = documentSchemaVersion(content);
    if (type === "routing") checkRoutingScope(artifactId, content);
  } else {
    if (validator !== undefined) refuse(`${type} is a document and needs content`);
    if (write.digest === undefined || !DIGEST.test(write.digest)) refuse("a media revision needs a sha256 digest");
    digest = write.digest;
    schemaVersion = null;
  }

  if (content !== null) {
    const published = await publishJsonValue(db, scope, "studio-document", content);
    if (published.digest !== digest) throw new StateValueIntegrityError("published digest differs from the content digest");
  }

  const createdAt = new Date((options.clock ?? Date.now)()).toISOString();
  const productionPath = hostedProductionPath(accountId, productionId);
  const pointerPath = studioArtifactPointerPath(accountId, productionId, artifactId);
  const indexPath = studioArtifactIndexPath(accountId, productionId, type);
  return db.transaction(async (tx: StateTransaction) => {
    const production = await tx.get<Production>(productionPath);
    assertWritable(production);
    const guardRefusal = await guard?.(tx);
    if (guardRefusal !== undefined && guardRefusal !== null) throw new StudioArtifactGuardRefused(guardRefusal);
    const pointer = await tx.get<StudioPointer>(pointerPath);
    const index = await tx.get<StudioArtifactIndex>(indexPath);
    if (pointer !== null) {
      if (!validateStudioPointer(pointer).valid) throw new StateValueIntegrityError("invalid artifact pointer");
      if (pointer.type !== type) refuse(`${artifactId} is a ${pointer.type}, not a ${type}`);
    }
    const currentRevision = pointer === null ? null : pointer.revision;
    if (write.baseRevision !== currentRevision) {
      throw new StudioArtifactConflict(`base revision ${write.baseRevision ?? "none"} is not current (${currentRevision ?? "none"})`, pointer);
    }
    const entry = index?.entries[artifactId];
    if (pointer === null) {
      if (entry !== undefined) throw new StateValueIntegrityError("artifact index names an artifact without a pointer");
    } else if (entry === undefined || entry.revision !== pointer.revision || entry.digest !== pointer.digest) {
      throw new StateValueIntegrityError("artifact index is out of step with its pointer");
    }

    if (content !== null) {
      await verifyPublishedJsonValueByDigest(tx, scope, "studio-document", digest);
    } else {
      const owned = await tx.get<OwnedArtifact>(hostedArtifactPath(accountId, digest));
      const granted = await hasArtifactProductionGrant(tx, accountId, digest, productionId);
      if (owned === null || owned.digest !== digest || !granted) refuse("a media revision needs its owned-artifact record and this production's grant");
    }

    const revision = pointer === null ? 1 : pointer.revision + 1;
    const candidate: Record<string, unknown> = {
      artifactId,
      type,
      revision,
      digest,
      parentRevision: pointer === null ? null : pointer.revision,
      baseDigest: pointer === null ? null : pointer.digest,
      schemaVersion,
      createdAt,
      author: write.author,
      origin: write.origin,
      summary: write.summary,
    };
    if (write.operationId !== undefined) candidate.operationId = write.operationId;
    if (write.proposalId !== undefined) candidate.proposalId = write.proposalId;
    if (write.generator !== undefined) candidate.generator = write.generator;
    if (write.inputs !== undefined) candidate.inputs = [...write.inputs];
    if (write.inputDigest !== undefined) candidate.inputDigest = write.inputDigest;
    const checkedRevision = validateStudioRevision(candidate);
    if (!checkedRevision.valid) refuse("revision record is not valid", checkedRevision.failures);
    const record = checkedRevision.value;

    const nextPointer: StudioPointer = { schemaVersion: 1, artifactId, type, revision, digest };
    const nextIndex: StudioArtifactIndex = {
      format: STUDIO_ARTIFACT_INDEX_FORMAT,
      type,
      entries: { ...(index?.entries ?? {}), [artifactId]: { revision, digest } },
    };
    assertStateMutationBudget([record, nextPointer, nextIndex]);

    tx.create(studioArtifactRevisionPath(accountId, productionId, artifactId, revision), record);
    if (pointer === null) tx.create(pointerPath, nextPointer);
    else tx.set(pointerPath, nextPointer);
    if (index === null) tx.create(indexPath, nextIndex);
    else tx.set(indexPath, nextIndex);
    return record;
  });
}

/** The current pointer of an artifact, or one revision of it with its content. Null when the artifact or revision does not exist. */
export async function readStudioArtifact(db: StateDatabase, address: StudioArtifactAddress): Promise<StudioArtifactRead | null> {
  const { accountId, productionId, artifactId } = address;
  const pointer = await db.get<StudioPointer>(studioArtifactPointerPath(accountId, productionId, artifactId));
  if (pointer === null) return null;
  if (!validateStudioPointer(pointer).valid) throw new StateValueIntegrityError("invalid artifact pointer");
  const wanted = address.revision ?? pointer.revision;
  if (!Number.isSafeInteger(wanted) || wanted < 1 || wanted > pointer.revision) return null;
  const record = await db.get<StudioRevision>(studioArtifactRevisionPath(accountId, productionId, artifactId, wanted));
  if (record === null) throw new StateValueIntegrityError("artifact revision record missing");
  const valid = validateStudioRevision(record).valid;
  if (!valid || record.artifactId !== artifactId || record.revision !== wanted || (wanted === pointer.revision && record.digest !== pointer.digest)) {
    throw new StateValueIntegrityError("artifact revision record does not match its pointer");
  }
  const content = studioDocumentValidator(record.type) === undefined ? null : await loadJsonValueByDigest(db, studioProductionScope(accountId, productionId), "studio-document", record.digest);
  return { pointer, revision: record, content };
}

/** Every current artifact of the production: each type index, verified against its pointer and revision record. */
export async function loadStudioArtifacts(db: StateDatabase, address: { readonly accountId: string; readonly productionId: string }): Promise<StudioArtifactSnapshot[]> {
  const { accountId, productionId } = address;
  const valueOf = <T>(result: PromiseSettledResult<T>): T => {
    if (result.status === "rejected") throw result.reason;
    return result.value;
  };
  const types = artifactTypeSchema.options;
  const indexes = await Promise.allSettled(types.map((type) =>
    Promise.resolve().then(() => db.get<StudioArtifactIndex>(studioArtifactIndexPath(accountId, productionId, type))),
  ));
  const byType = await Promise.allSettled(types.map(async (type, indexOfType) => {
    const index = valueOf(indexes[indexOfType]!);
    if (index === null) return [];
    if (index.format !== STUDIO_ARTIFACT_INDEX_FORMAT || index.type !== type) throw new StateValueIntegrityError("invalid artifact index");
    const artifacts = await Promise.allSettled(Object.keys(index.entries).sort().map(async (artifactId): Promise<StudioArtifactSnapshot> => {
      const entry = index.entries[artifactId];
      if (entry === undefined) throw new StateValueIntegrityError("artifact index entry missing");
      const [pointerResult, recordResult, contentResult] = await Promise.allSettled([
        Promise.resolve().then(() => db.get<StudioPointer>(studioArtifactPointerPath(accountId, productionId, artifactId))),
        Promise.resolve().then(() => db.get<StudioRevision>(studioArtifactRevisionPath(accountId, productionId, artifactId, entry.revision))),
        Promise.resolve().then(() => studioDocumentValidator(type) === undefined ? null : loadJsonValueByDigest(db, studioProductionScope(accountId, productionId), "studio-document", entry.digest)),
      ] as const);
      const pointer = valueOf(pointerResult);
      if (pointer === null || !validateStudioPointer(pointer).valid || pointer.type !== type || pointer.revision !== entry.revision || pointer.digest !== entry.digest) {
        throw new StateValueIntegrityError("artifact index is out of step with its pointer");
      }
      const record = valueOf(recordResult);
      if (record === null || !validateStudioRevision(record).valid || record.digest !== entry.digest) {
        throw new StateValueIntegrityError("artifact revision record missing or mismatched");
      }
      const content = valueOf(contentResult);
      return { artifactId, type, revision: entry.revision, digest: entry.digest, content, inputDigest: record.inputDigest ?? null };
    }));
    return artifacts.map((result) => valueOf(result));
  }));
  return byType.flatMap((result) => valueOf(result));
}

/**
 * The fence of a production's artifacts: one digest over every type index. Any artifact write changes its type index in
 * the transaction that creates the revision, so the fence moves with every write. A caller computes it beside the state
 * it reads, and reads it again through its own transaction before it commits anything that depends on that state; a
 * different fence means the state is no longer the live one. Reads only `get`, so a transaction can run it.
 */
export async function studioArtifactFence(reader: Pick<StateTransaction, "get">, address: { readonly accountId: string; readonly productionId: string }): Promise<string> {
  const entries: Record<string, StudioArtifactIndex["entries"]> = {};
  const types = artifactTypeSchema.options;
  const indexes = await Promise.allSettled(types.map((type) =>
    Promise.resolve().then(() => reader.get<StudioArtifactIndex>(studioArtifactIndexPath(address.accountId, address.productionId, type))),
  ));
  for (let i = 0; i < types.length; i++) {
    const result = indexes[i]!;
    if (result.status === "rejected") throw result.reason;
    if (result.value !== null) entries[types[i]!] = result.value.entries;
  }
  return studioDigest(entries);
}
