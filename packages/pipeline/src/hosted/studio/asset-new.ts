import { createHash } from "node:crypto";
import { withArtifactScope } from "../../../../core/src/gcs-store.ts";
import { studioAssetRefSchema, type StudioAssetRef } from "../../../../core/src/studio/asset-ref.ts";
import { localIdSchema, recordIdSchema } from "../../../../core/src/studio/common.ts";
import { studioProjectChain } from "../../../../core/src/studio/projects.ts";
import type { RightsRecord } from "../../../../core/src/studio/rights.ts";
import { hostedProductionPath, StateConflict, type Production, type StateDatabase, type StateTransaction } from "../production-state.ts";
import { readStudioArtifact, StudioArtifactConflict, writeStudioArtifact } from "./artifact-store.ts";
import { readStudioAssetFee, type StudioAssetFee } from "./asset-fee-record.ts";
import { readStudioAssetGenerationRequest, type StudioAssetGenerationOwnerFence, type StudioAssetGenerationRequestInput, type StudioCastGenerationContent } from "./asset-generation-request.ts";
import { STUDIO_LIBRARY_PRODUCTION_ID, ensureStudioLibrary, isStudioLibrary, studioLibraryAddress } from "./library.ts";
import { enqueueStudioAssetGeneration, readStudioMediaJob } from "./media-jobs.ts";
import { readStudioProjects } from "./projects.ts";
import { readStudioLedger } from "./provider-views.ts";
import { normalizeStudioRaster } from "./raster-upload.ts";
import { prepareStudioRightsInTransaction, readStudioRightsByLayer, readStudioRightsRecord } from "./rights-ledger.ts";
import { studioDigest, type StudioRuntime } from "./contract.ts";
import { readStudioLayerArtifact } from "./scope-store.ts";
import { prepareStudioSharedAssetIndex } from "./shared-asset-index.ts";
import { studioMoney } from "./stage-view.ts";

/**
 * Freeform shared assets: the client's own files in, a bounded quote, the owner's passkey, then a generation on the
 * provider route that has a fetch row. Nothing here serves a file back out; SVG, PDF and 3D are refused at upload.
 */
/** The pictures a client may send. Each is decoded and stored as a clean PNG, so what the library keeps is always a PNG. */
export const STUDIO_LIBRARY_UPLOAD_TYPES = ["image/png", "image/jpeg", "image/webp"] as const;
export type StudioLibraryUploadType = (typeof STUDIO_LIBRARY_UPLOAD_TYPES)[number];
export const STUDIO_LIBRARY_UPLOAD_MAX_BYTES = 20 * 1024 * 1024;
/** The only kind the studio makes from words and a reference image today: a character in a cast. */
export const STUDIO_ASSET_MAKE_KIND = "characters-voices" as const;

export type StudioAssetNewRefusalCode = "unsupported_type" | "too_large" | "invalid_file" | "invalid_name" | "invalid_body"
  | "library_unavailable" | "kind_not_made" | "kind_not_here" | "file_required" | "rights_required" | "rights_moved" | "name_taken" | "busy" | "holder_unavailable" | "view_changed" | "not_found";

export class StudioAssetNewRefused extends Error {
  constructor(readonly code: StudioAssetNewRefusalCode, message: string) {
    super(message);
    this.name = "StudioAssetNewRefused";
  }
}

export interface StudioLibraryFileRecord {
  readonly format: "studio-library-file-v1";
  readonly artifactId: string;
  readonly digest: string;
  readonly mediaType: StudioLibraryUploadType;
  readonly bytes: number;
  readonly name: string;
}

/** What a person may say about the rights to a picture they add: they made it, it is licensed to them or their client, or it is stock they hold a licence for. */
export const STUDIO_LIBRARY_RIGHTS_BASES = ["made", "licensed", "stock"] as const;
export type StudioLibraryRightsBasis = (typeof STUDIO_LIBRARY_RIGHTS_BASES)[number];
/**
 * The owner's declaration for a picture they add: what rights they hold, where the licence is, the place it is added for, and
 * their word that those rights allow commercial editing and use. The studio edits the picture for pay, so rights that stop short of
 * that are never recorded: a declaration that does not say so is refused, whatever else it says.
 */
export interface StudioLibraryRightsDeclaration {
  readonly holderId: string;
  readonly basis: StudioLibraryRightsBasis;
  readonly where: string | null;
  readonly commercialEditing: boolean;
}
const LICENCE_NOTE = /^[^\u0000-\u001f\u007f]{1,300}$/;
/** A declaration of the same file made again after a withdrawal is a new grant; this bounds how many the studio will keep for one declaration. */
const RIGHTS_DECLARATION_LIMIT = 50;

export interface StudioAssetMakeRecord {
  readonly format: "studio-asset-make-v1";
  readonly projectId: string;
  readonly key: string;
  readonly kind: typeof STUDIO_ASSET_MAKE_KIND;
  readonly name: string;
  readonly words: string;
  readonly file: { readonly artifactId: string; readonly digest: string };
  readonly requestId: string;
  readonly actionId: string;
  readonly createdAtMs: number;
}

export interface StudioAssetMakeInput {
  readonly token: string;
  readonly holderId: string;
  readonly kind: string;
  readonly name: string;
  readonly words: string;
  readonly file: { readonly artifactId: string; readonly digest: string };
}

/** A make as the asset page reads it: where it stands, and the quote when there is one. */
export interface StudioAssetMaking {
  readonly record: StudioAssetMakeRecord;
  /** The version the quote binds: the cast's next document revision, which is 1 only for the first character of a project. */
  readonly version: number;
  readonly status: "pricing" | "quote" | "approved" | "held" | "declined";
  readonly held: string | null;
  /** Whether nothing was sent and the make can be made again as it stands: a declined quote, or a make the studio did not start. */
  readonly retry: boolean;
  readonly why: string;
  readonly fee: null | { readonly revision: number; readonly maximumMicros: number; readonly provider: string; readonly model: string; readonly catalogRevision: string; readonly quotedAtMs: number };
}

const TEXT_LINE = /^[^\u0000-\u001f\u007f\\/]+$/;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export function isStudioLibraryUploadType(value: string): value is StudioLibraryUploadType {
  return (STUDIO_LIBRARY_UPLOAD_TYPES as readonly string[]).includes(value);
}

/** The type the leading bytes prove, or null. A declared type that disagrees with them is refused, so a renamed file cannot pass. */
export function sniffStudioLibraryUpload(bytes: Uint8Array): StudioLibraryUploadType | null {
  const head = Buffer.from(bytes.subarray(0, 12));
  if (head.subarray(0, 8).equals(PNG_SIGNATURE)) return "image/png";
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return "image/jpeg";
  if (head.length >= 12 && head.subarray(0, 4).toString("latin1") === "RIFF" && head.subarray(8, 12).toString("latin1") === "WEBP") return "image/webp";
  return null;
}

export function studioLibraryFilePath(accountId: string, artifactId: string): string {
  return `${hostedProductionPath(accountId, STUDIO_LIBRARY_PRODUCTION_ID)}/libraryFiles/${Buffer.from(artifactId, "utf8").toString("base64url")}`;
}

/** The declaration a source licence grant names by digest, kept so the words the owner gave stay readable. */
export function studioLibraryRightsPath(accountId: string, holderId: string, useId: string): string {
  return `${hostedProductionPath(accountId, STUDIO_LIBRARY_PRODUCTION_ID)}/libraryRights/${Buffer.from(`${holderId}/${useId}`, "utf8").toString("base64url")}`;
}

export function studioAssetMakePath(accountId: string, projectId: string, key: string): string {
  return `${hostedProductionPath(accountId, STUDIO_LIBRARY_PRODUCTION_ID)}/assetMakes/${Buffer.from(`${projectId}/${key}`, "utf8").toString("base64url")}`;
}

async function requireActiveLibrary(db: StateDatabase, accountId: string): Promise<void> {
  const library = await db.get<Production>(hostedProductionPath(accountId, STUDIO_LIBRARY_PRODUCTION_ID));
  if (!isStudioLibrary(library) || library?.status !== "active") throw new StudioAssetNewRefused("library_unavailable", "The shared library is not available.");
}

/**
 * The owner's live standing, re-run inside each transaction an upload commits. A sign-out or a downgrade that lands after the
 * route's own check refuses the write that follows it, so no grant, artifact or file record commits after it.
 */
function uploadFence(accountId: string, person: StudioAssetGenerationRequestInput["actor"], ownerFence: StudioAssetGenerationOwnerFence): (tx: StateTransaction) => Promise<void> {
  return async (tx) => {
    if (typeof ownerFence !== "function" || !(await ownerFence(tx, accountId, person))) throw new StateConflict("asset upload requires the account owner");
  };
}

function checkedRights(rights: StudioLibraryRightsDeclaration | null): StudioLibraryRightsDeclaration {
  if (rights === null || rights.commercialEditing !== true) throw new StudioAssetNewRefused("rights_required", "Say what rights you have for this picture, and that they allow commercial editing and use.");
  const where = rights.where === null ? null : rights.where.trim();
  if (!recordIdSchema.safeParse(rights.holderId).success || !(STUDIO_LIBRARY_RIGHTS_BASES as readonly string[]).includes(rights.basis)
    || (where !== null && where !== "" && !LICENCE_NOTE.test(where))) throw new StudioAssetNewRefused("invalid_body", "The rights for this picture could not be read.");
  return { holderId: rights.holderId, basis: rights.basis, where: where === "" ? null : where, commercialEditing: true };
}

async function requireHolder(db: StateDatabase, accountId: string, holderId: string): Promise<void> {
  try { studioProjectChain(await readStudioProjects(db, accountId), holderId); }
  catch { throw new StudioAssetNewRefused("holder_unavailable", "This place is not available."); }
}

/** The source licences at this place that stand withdrawn in the reader's snapshot, of one picture when `digest` is given and of every picture when it is not. */
async function withdrawnRightsAt(reader: Pick<StateTransaction, "get">, accountId: string, holderId: string, digest?: string): Promise<ReadonlySet<string>> {
  const records = await readStudioRightsByLayer(reader, accountId, [{ kind: "project", projectId: holderId }]);
  return new Set(records.filter(({ record }) => record.cites === null && record.kind === "source_licence" && (digest === undefined || record.subject === digest) && record.status === "withdrawn").map(({ record }) => record.useId));
}

/**
 * The owner's declaration, recorded as the source licence the studio needs before it edits this picture for pay: a grant of kind
 * source licence, its subject the file's digest, its scope the place the picture is added for. The words the owner gave are kept
 * beside it and the grant names them by digest. The same declaration of the same file is one grant; one that was withdrawn is
 * recorded again as a new grant, which is how a withdrawn picture is used again, but only by an upload whose declaration was accepted
 * after the withdrawal: `begun` is what stood withdrawn at this place when the declaration was accepted, read before the upload awaited
 * anything else, and a withdrawal that landed since is the owner's word, which an upload already in flight must not undo, so it is
 * refused and the person adds the picture again to declare their rights again. The reads come first and the writes are returned, so
 * the caller can read what it needs before it writes the file's record.
 */
async function prepareLibraryFileRights(tx: StateTransaction, accountId: string, digest: string, rights: StudioLibraryRightsDeclaration, atMs: number, begun: ReadonlySet<string>): Promise<() => void> {
  for (const id of await withdrawnRightsAt(tx, accountId, rights.holderId, digest)) {
    if (!begun.has(id)) throw new StudioAssetNewRefused("rights_moved", "The rights for this picture changed while it was being added. Add it again and say what rights you have for it.");
  }
  const layer = { kind: "project", projectId: rights.holderId } as const;
  const declaration = { format: "studio-library-rights-v1", subject: digest, holderId: rights.holderId, basis: rights.basis, where: rights.where, commercialEditing: true };
  const evidenceDigest = studioDigest(declaration);
  const stem = `source-${evidenceDigest.slice("sha256:".length, "sha256:".length + 16)}`;
  for (let attempt = 1; attempt <= RIGHTS_DECLARATION_LIMIT; attempt += 1) {
    const useId = attempt === 1 ? stem : `${stem}-${attempt}`;
    const earlier = await readStudioRightsRecord(tx, accountId, layer, useId);
    if (earlier === null) {
      const grant: RightsRecord = {
        schemaVersion: 1, useId, kind: "source_licence", subject: digest, scope: "project", scopeId: rights.holderId, evidenceDigest,
        // Commercial use is recorded because the owner said, in the declaration this grant names by digest, that their rights allow commercial editing and use.
        terms: { commercialUse: "allowed" }, recordedBy: { kind: "person", accountId }, recordedAt: new Date(atMs).toISOString(),
        status: "active", withdrawnAt: null, withdrawnBy: null, cites: null,
      };
      const record = await prepareStudioRightsInTransaction(tx, accountId, layer, grant);
      return () => {
        tx.create(studioLibraryRightsPath(accountId, rights.holderId, useId), declaration);
        record();
      };
    }
    if (earlier.status === "active") return () => { };
  }
  throw new StateConflict("this picture has been declared and withdrawn too many times");
}

/**
 * Keep one client file in the owner's library. The picture is decoded and written again as a clean PNG with one frame and no
 * metadata, and that new file is what is stored. Every write the upload commits runs under the owner's live standing. The owner
 * says what rights they hold in the picture, and that declaration is recorded as their source licence for the file in the same
 * transaction as the file's record: a picture is never kept without it.
 */
export async function storeStudioLibraryUpload(rt: StudioRuntime, accountId: string, input: { readonly name: string; readonly declaredType: string; readonly bytes: Uint8Array }, person: StudioAssetGenerationRequestInput["actor"], ownerFence: StudioAssetGenerationOwnerFence, rights: StudioLibraryRightsDeclaration | null): Promise<StudioLibraryFileRecord> {
  const name = input.name.trim();
  if (name.length < 1 || Buffer.byteLength(name, "utf8") > 200 || !TEXT_LINE.test(name)) throw new StudioAssetNewRefused("invalid_name", "The file name is not valid.");
  if (!isStudioLibraryUploadType(input.declaredType)) throw new StudioAssetNewRefused("unsupported_type", "The studio takes PNG, JPEG or WebP files.");
  const declaredType: StudioLibraryUploadType = input.declaredType;
  if (input.bytes.length < 1) throw new StudioAssetNewRefused("invalid_file", "The file is empty.");
  if (input.bytes.length > STUDIO_LIBRARY_UPLOAD_MAX_BYTES) throw new StudioAssetNewRefused("too_large", "A file can be at most 20 MB.");
  if (sniffStudioLibraryUpload(input.bytes) !== declaredType) throw new StudioAssetNewRefused("invalid_file", "The file's contents do not match its type.");
  // The declaration is accepted here. What the owner has withdrawn at this place is read now, before this upload awaits anything else, because a
  // withdrawal that lands after it is theirs and is never undone, and every wait below (decoding the picture, looking up the place, writing the media) is a chance for one to land.
  const declaration = checkedRights(rights);
  const begun = await rt.db.transaction((tx) => withdrawnRightsAt(tx, accountId, declaration.holderId));
  // The leading bytes only name a format. The picture is decoded and written again, so what is kept is a PNG that decodes, with one frame and no metadata.
  const clean = await normalizeStudioRaster(input.bytes, declaredType);
  if (!clean.ok) throw new StudioAssetNewRefused("invalid_file", "The file is not one whole picture the studio can open.");
  if (clean.bytes.length > STUDIO_LIBRARY_UPLOAD_MAX_BYTES) throw new StudioAssetNewRefused("too_large", "The picture is larger than 20 MB once it is cleaned. Add a smaller one.");
  await requireHolder(rt.db, accountId, declaration.holderId);
  const digest = `sha256:${createHash("sha256").update(clean.bytes).digest("hex")}`;
  const media = rt.media;
  if (media === undefined) throw new StudioAssetNewRefused("library_unavailable", "The shared library is not available.");
  const fence = uploadFence(accountId, person, ownerFence);
  try {
    // The owner's library is created on first use; ensureStudioLibrary is idempotent and writes nothing when it exists.
    await ensureStudioLibrary(rt.db, accountId, fence);
    await requireActiveLibrary(rt.db, accountId);
    const { productionId } = studioLibraryAddress(accountId);
    const now = (rt.clock ?? Date.now)();
    const owner = { accountId, productionId, unitId: "library-files", operation: "upload" };
    // The object is written under a send permit for the library's work epoch (the library has no hold, so none). The owner fence runs when the permit is armed and again at the wire, so a demotion that lands after the library check publishes no bytes.
    const stored = await withArtifactScope({ untilMs: now + rt.leaseMs }, () => media.store.put(owner, clean.bytes, "image/png", fence, undefined, null));
    if (stored.digest !== digest) throw new StateConflict("the stored picture is not the one that was declared");
    // The id follows the content, so the same bytes uploaded twice name one artifact.
    const artifactId = `source/library/${stored.digest.slice("sha256:".length, "sha256:".length + 24)}`;
    if (await readStudioArtifact(rt.db, { accountId, productionId, artifactId }) === null) {
      try {
        await writeStudioArtifact(rt.db, {
          accountId, productionId, artifactId, type: "source", baseRevision: null, content: null, digest: stored.digest,
          author: { kind: "person", accountId }, origin: "human_edit", summary: name, inputs: [], lineage: { from: "human_input" },
          inputDigest: studioDigest({ artifactId, digest: stored.digest, mediaType: "image/png" }),
        }, { clock: () => now, expectedEpoch: null, guard: fence });
      } catch (error) {
        // A concurrent upload of the same bytes wrote the artifact first. The same digest is the same artifact; any other conflict is real.
        if (!(error instanceof StudioArtifactConflict) || (await readStudioArtifact(rt.db, { accountId, productionId, artifactId }))?.revision.digest !== stored.digest) throw error;
      }
    }
    const record: StudioLibraryFileRecord = { format: "studio-library-file-v1", artifactId, digest: stored.digest, mediaType: "image/png", bytes: clean.bytes.length, name };
    const path = studioLibraryFilePath(accountId, artifactId);
    await rt.db.transaction(async (tx) => {
      await fence(tx);
      const known = await tx.get(path) !== null;
      const declared = await prepareLibraryFileRights(tx, accountId, record.digest, declaration, now, begun);
      if (known) tx.set(path, record);
      else tx.create(path, record);
      declared();
    });
    return record;
  } catch (error) {
    if (error instanceof StateConflict && error.message.includes("requires the account owner")) throw new StudioAssetNewRefused("not_found", "Asset not found.");
    if (error instanceof StateConflict && error.message.includes("rights project does not exist")) throw new StudioAssetNewRefused("holder_unavailable", "This place is not available.");
    throw error;
  }
}

async function libraryFileOf(db: StateDatabase, accountId: string, ref: { readonly artifactId: string; readonly digest: string }): Promise<{ readonly artifactId: string; readonly digest: string; readonly mediaType: StudioLibraryUploadType; readonly revision: number; readonly name: string }> {
  const { productionId } = studioLibraryAddress(accountId);
  const record = await db.get<StudioLibraryFileRecord>(studioLibraryFilePath(accountId, ref.artifactId));
  const artifact = await readStudioArtifact(db, { accountId, productionId, artifactId: ref.artifactId });
  if (record === null || artifact === null || record.format !== "studio-library-file-v1" || record.digest !== ref.digest
    || artifact.revision.digest !== ref.digest || !isStudioLibraryUploadType(record.mediaType)) {
    throw new StudioAssetNewRefused("file_required", "Add the client's files first.");
  }
  return { artifactId: ref.artifactId, digest: ref.digest, mediaType: record.mediaType, revision: artifact.revision.revision, name: record.name };
}

/** The sentence a make's enqueue refusal becomes. Any conflict the make does not name reloads the page rather than guessing. */
function refusalOf(error: unknown): unknown {
  if (!(error instanceof StateConflict)) return error;
  const text = error.message;
  if (text.includes("cannot be generated in this project") || text.includes("does not exist in this account")) return new StudioAssetNewRefused("holder_unavailable", "This project cannot hold a character.");
  if (text.includes("owns this document slot") || text.includes("is outstanding for this production")) return new StudioAssetNewRefused("busy", "Another shared asset is being made in this project. Wait for it to finish.");
  if (text.includes("create or revise target")) return new StudioAssetNewRefused("name_taken", "A character with this name is already in this cast.");
  if (text.includes("library is unavailable")) return new StudioAssetNewRefused("library_unavailable", "The shared library is not available.");
  if (text.includes("requires the account owner")) return new StudioAssetNewRefused("not_found", "Asset not found.");
  return new StudioAssetNewRefused("view_changed", "This changed. Reload and try again.");
}

function keyOfName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60);
}

/**
 * Make a freeform shared asset: the request, its exclusive slot, its library action and the make record that the asset page
 * reads, all in one owner transaction (the enqueue). The quote comes later, from the work that runs the action.
 */
export async function makeStudioFreeformAsset(rt: StudioRuntime, accountId: string, input: StudioAssetMakeInput, person: StudioAssetGenerationRequestInput["actor"], ownerFence: StudioAssetGenerationOwnerFence): Promise<{ readonly asset: StudioAssetRef; readonly actionId: string; readonly requestId: string }> {
  if (input.kind !== STUDIO_ASSET_MAKE_KIND) throw new StudioAssetNewRefused("kind_not_made", "The studio makes characters from a reference image. It does not make this kind of shared asset yet.");
  const name = input.name.trim(), words = input.words.trim();
  if (name.length < 1 || name.length > 100 || !TEXT_LINE.test(name)) throw new StudioAssetNewRefused("invalid_name", "Give it a name.");
  const key = keyOfName(name);
  if (!localIdSchema.safeParse(key).success) throw new StudioAssetNewRefused("invalid_name", "Use letters or numbers in the name.");
  if (words.length < 1 || words.length > 1000) throw new StudioAssetNewRefused("invalid_body", "Describe it in your own words.");
  if (input.token.trim().length < 1 || input.token.length > 200) throw new StudioAssetNewRefused("invalid_body", "This request is not valid.");
  const file = await libraryFileOf(rt.db, accountId, input.file);
  const base = await readStudioLayerArtifact(rt.db, accountId, { kind: "project", projectId: input.holderId }, "cast");
  const content: StudioCastGenerationContent = {
    character: { role: "character", id: key, name, visualIdentity: words },
    view: "front",
    draft: { kind: "image_edit", base: { artifactId: file.artifactId, revision: file.revision, digest: file.digest, mediaType: file.mediaType, durationSeconds: null }, instruction: words, area: null },
    pin: null, requiredCapabilities: [], result: { summary: name, inputs: [] },
  };
  const request: Omit<StudioAssetGenerationRequestInput, "nowMs"> = {
    actor: person, createToken: input.token, asset: { projectId: input.holderId, type: "cast", key }, mode: "create",
    expectedBase: base === null ? null : { revision: base.pointer.revision, digest: base.pointer.digest },
    baseContent: base === null ? null : base.content, content, attempt: 1,
  };
  const now = (rt.clock ?? Date.now)();
  let enqueued: { readonly actionId: string; readonly requestId: string };
  try {
    enqueued = await enqueueStudioAssetGeneration(rt.db, accountId, request, {
      clock: () => now, ownerFence,
      // The make record and its index entry commit with the request, its slot and its action, so a make is never half-written and
      // the library lists it before it has a version. The index is read first, as the transaction requires; a replay never runs this.
      alongside: async (tx, created) => {
        const indexed = await prepareStudioSharedAssetIndex(tx, accountId, request.asset);
        const record: StudioAssetMakeRecord = {
          format: "studio-asset-make-v1", projectId: input.holderId, key, kind: STUDIO_ASSET_MAKE_KIND, name, words,
          file: { artifactId: file.artifactId, digest: file.digest }, requestId: created.requestId, actionId: created.actionId, createdAtMs: now,
        };
        return () => {
          indexed.commit();
          // A blind set creates the record when absent and replaces the record of an earlier make of this asset.
          tx.set(studioAssetMakePath(accountId, input.holderId, key), record);
        };
      },
    });
  } catch (error) {
    throw refusalOf(error);
  }
  return { asset: request.asset, actionId: enqueued.actionId, requestId: enqueued.requestId };
}

/** The page's sentence for a make whose action ended with nothing sent to the provider and no decline: its dispatch was refused or it was cancelled. */
const NOT_STARTED = "The studio did not send this to the provider, so the make has not started and nothing was charged. Make it again.";

/** Where a make stands on its page. Null once the asset has its own version, or when no make is recorded for it. */
export async function readStudioAssetMaking(db: StateDatabase, accountId: string, asset: StudioAssetRef): Promise<StudioAssetMaking | null> {
  if (!studioAssetRefSchema.safeParse(asset).success || asset.type !== "cast") return null;
  const record = await db.get<StudioAssetMakeRecord>(studioAssetMakePath(accountId, asset.projectId, asset.key));
  if (record === null || record.format !== "studio-asset-make-v1") return null;
  const job = await readStudioMediaJob(db, studioLibraryAddress(accountId), record.actionId);
  const fee = await readStudioAssetFee(db, accountId, record.actionId);
  const request = await readStudioAssetGenerationRequest(db, accountId, record.requestId);
  // The version the quote is bound to, as the fee names it and else as the request does. It is the cast's next document revision, so a second character in a project binds version 2.
  const version = fee?.identity.assetRef.version ?? request?.assetRef.version;
  if (version === undefined) return null;
  const why = request?.content.pin ? "You pinned this model." : "The studio chose it from the models that can take this request.";
  const quote = fee === null ? null : { revision: fee.revision, maximumMicros: fee.quote.maximumMicros, provider: fee.quote.provider, model: fee.quote.model, catalogRevision: fee.quote.catalogRevision, quotedAtMs: fee.quote.quotedAtMs };
  const outcome = job.outcome;
  if (outcome !== null && outcome.outcome === "held") return { record, version, status: "held", held: outcome.detail, retry: false, why, fee: quote };
  if (fee !== null && fee.declined !== null) return { record, version, status: "declined", held: null, retry: true, why, fee: quote };
  // An action that ended with nothing sent and no decline (its dispatch was refused, or it was cancelled) stays on its page as a make that did not start.
  if (outcome !== null && outcome.outcome === "not_submitted") return { record, version, status: "held", held: NOT_STARTED, retry: true, why, fee: quote };
  if (job.state === "failed") return { record, version, status: "held", held: await failedMakeWords(db, accountId, outcome, fee), retry: false, why, fee: quote };
  if (job.state === "waiting_approval" && fee !== null) return { record, version, status: "quote", held: null, retry: false, why, fee: quote };
  if ((job.state === "queued" || job.state === "running") && fee !== null && fee.approval !== null) return { record, version, status: "approved", held: null, retry: false, why, fee: quote };
  if (job.state === "queued" || job.state === "running") return { record, version, status: "pricing", held: null, retry: false, why, fee: quote };
  return null;
}

/** The amount a make could have cost at most, as the page says it: rounded up to the hundredth of a cent, so it never reads below the bound. */
function atMostAmount(micros: number): string {
  return "$" + (Math.ceil(micros / 100) / 10000).toFixed(4);
}

/** What the ledger says about one operation a make sent: how it was settled, and the amount recorded for it. */
export interface StudioChargeRow {
  readonly basis: string | null;
  readonly spentMicros: number;
}

/**
 * The charge sentence of a failed make's page: the amount the owner approved, then what was charged. They are two facts. The
 * approval bounds what the studio sends, not the provider's invoice, and a settled invoice can exceed what was reserved, so the
 * approved amount is never called a ceiling on the charge. A charge that has not settled is said to be pending. A write-off
 * without confirmation is the studio's own record: it proves the amount was recorded, not that the provider charged it, so the
 * sentence says the provider's charge is not confirmed.
 */
export function studioChargeWords(approvedMicros: number, rows: readonly StudioChargeRow[]): string {
  const approved = `You approved at most ${atMostAmount(approvedMicros)}.`;
  if (rows.length === 0) return `${approved} Nothing was sent, so nothing was charged.`;
  if (rows.some((row) => row.basis === "pending" || row.basis === null)) return `${approved} The provider's charge is not settled yet.`;
  const spent = rows.reduce((sum, row) => sum + row.spentMicros, 0);
  if (rows.some((row) => row.basis === "unverified")) return `${approved} The studio recorded ${studioMoney(spent)} when the owner wrote it off without confirmation. Whether the provider charged that amount is not confirmed.`;
  if (rows.some((row) => row.basis === "write_off")) return `${approved} The charge was settled at the amount reserved, ${studioMoney(spent)}.`;
  if (rows.some((row) => row.basis === "provisional")) return `${approved} The charge so far is ${studioMoney(spent)}, from the listed rate, until the provider's bill settles it.`;
  return spent === 0 ? `${approved} Nothing was charged.` : `${approved} The provider charged ${studioMoney(spent)}.`;
}

/** The charge sentence for a make, read from its own fee and the ledger rows of the operations it sent. A make with no approved quote was never sent. */
async function chargeSentence(db: StateDatabase, accountId: string, fee: StudioAssetFee | null): Promise<string> {
  if (fee === null || fee.approval === null) return "Nothing was sent, so nothing was charged.";
  const history = new Set(fee.historyOperationIds);
  const rows = (await readStudioLedger(db, studioLibraryAddress(accountId))).rows.filter((row) => history.has(row.operationId));
  return studioChargeWords(fee.quote.maximumMicros, rows);
}

/** The page's sentence for a make whose action failed. A refused result, a moved cast or an exhausted proposal says why, and the charge is shown. Anything else is the plain failure. */
async function failedMakeWords(db: StateDatabase, accountId: string, outcome: { readonly outcome: string; readonly code?: string } | null, fee: StudioAssetFee | null): Promise<string> {
  const charge = await chargeSentence(db, accountId, fee);
  if (outcome !== null && outcome.outcome === "failed" && outcome.code === "result_mismatch") return `The provider's result did not match the copy kept for it, so nothing was kept as the asset. ${charge}`;
  if (outcome !== null && outcome.outcome === "failed" && outcome.code === "cast_changed") return `The cast changed while this was being kept, so nothing was kept as the asset. Make it again. ${charge}`;
  if (outcome !== null && outcome.outcome === "failed" && outcome.code === "proposal_refused") return `The make could not be kept after three tries, so nothing was kept as the asset. Make it again. ${charge}`;
  return `The make failed before a result was kept, so nothing was kept as the asset. ${charge}`;
}
