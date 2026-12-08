import { createHash } from "node:crypto";
import { hostedAccountKey, hostedProductionPath, StateConflict, type Json, type StateDatabase, type StateTransaction } from "./production-state.ts";
import { encodeFirestoreDocument } from "./firestore-codec.ts";
import { assertOutsideStateTransaction } from "./state-transaction-guard.ts";
import { inheritStrictAdmission } from "./studio/admission-reader.ts";

export const JSON_VALUE_PAGE_BYTES = 65_536;
export const JSON_VALUE_PUBLICATION_BATCH = 32;
export const STATE_MUTATION_MAX_BYTES = 4 * 1024 * 1024;
export const STATE_MUTATION_MAX_DOCUMENTS = 64;
export type StateScope = { kind: "production" | "bootstrap"; accountId: string; productionId: string } | { kind: "review"; accountId: string; reviewId: string } | { kind: "series"; accountId: string; seriesId: string } | { kind: "project"; accountId: string; projectId: string };
export type StateValueKind = "plan" | "plan-evidence" | "rubric" | "episode-scope" | "series-snapshot" | "graph" | "sound" | "provider-assets" | "action-payload" | "action-result" | "agent-review" | "gate-receipt" | "diagnostic" | "review-version" | "review-comment" | "review-decisions" | "operation-membership" | "studio-document" | "studio-run" | "review-media-items" | "review-media-outputs" | "review-media-files" | "imported-record";
export interface JsonValueRef { format: "json-pages-v1"; kind: StateValueKind; digest: string; bytes: number; pageCount: number }
interface Manifest { format: "json-pages-manifest-v1"; scope: string; ref: JsonValueRef }
interface Page { format: "json-page-v1"; scope: string; kind: StateValueKind; digest: string; ordinal: number; bytes: number; chunkDigest: string; data: string }
export class StateValueIntegrityError extends Error { constructor(message: string) { super(message); this.name = "StateValueIntegrityError"; } }
const kinds: Record<StateValueKind, true> = { "plan": true, "plan-evidence": true, "rubric": true, "episode-scope": true, "series-snapshot": true, "graph": true, "sound": true, "provider-assets": true, "action-payload": true, "action-result": true, "agent-review": true, "gate-receipt": true, "diagnostic": true, "review-version": true, "review-comment": true, "review-decisions": true, "operation-membership": true, "studio-document": true, "studio-run": true, "review-media-items": true, "review-media-outputs": true, "review-media-files": true, "imported-record": true };
const sha = (bytes: Uint8Array) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
const validId = (id: unknown): id is string => typeof id === "string" && id.length > 0 && Buffer.byteLength(id, "utf8") <= 500;
function encodedNodeOverhead(value: unknown): number {
 if (Array.isArray(value)) return 32 + value.reduce((sum, item) => sum + encodedNodeOverhead(item), 0);
 if (value !== null && typeof value === "object") return 32 + Object.entries(value).reduce((sum, [key, item]) => sum + 32 + Buffer.byteLength(key, "utf8") + encodedNodeOverhead(item), 0);
 return 32;
}

/** Conservative mutation accounting includes a per-document path/metadata
 * allowance. Callers must include every document in the complete transaction. */
export function assertStateMutationBudget(documents: readonly unknown[]): void {
 if (documents.length > STATE_MUTATION_MAX_DOCUMENTS) throw new StateValueIntegrityError("state mutation exceeds 64 document budget");
 let total = 0;
 for (const document of documents) {
  const encoded = encodeFirestoreDocument(document);
  total += Buffer.byteLength(JSON.stringify(encoded), "utf8") + encodedNodeOverhead(encoded) + 4096;
  if (total > STATE_MUTATION_MAX_BYTES) throw new StateValueIntegrityError("state mutation exceeds 4 MiB budget");
 }
}

/** Buffer a transaction's writes until the caller supplies the transaction that may commit them. */
export function bufferedTransaction(reader: Pick<StateTransaction, "get">) {
 const writes = new Map<string, { kind: "create" | "set" | "delete"; value?: unknown }>();
 const buffered: StateTransaction = {
  get: async <T>(path: string): Promise<T | null> => {
   const pending = writes.get(path);
   return pending ? (pending.kind === "delete" ? null : pending.value as T) : reader.get<T>(path);
  },
  create: (path, value) => {
   if (writes.has(path)) throw new StateConflict("duplicate transaction create");
   writes.set(path, { kind: "create", value });
  },
  set: (path, value) => { const old = writes.get(path); writes.set(path, { kind: old?.kind === "create" ? "create" : "set", value }); },
  delete: (path) => { writes.set(path, { kind: "delete" }); },
 };
 return {
  tx: inheritStrictAdmission(reader, buffered),
  flush: (target: StateTransaction) => {
   assertStateMutationBudget([...writes.values()].filter((item) => item.kind !== "delete").map((item) => item.value));
   for (const [path, item] of writes) {
    if (item.kind === "create") target.create(path, item.value);
    else if (item.kind === "set") target.set(path, item.value);
    else target.delete(path);
   }
  },
 };
}

/** Scope paths are derived from trusted authenticated identities, never a client path. */
export function stateScopePath(scope: StateScope): string {
 if (!scope || !validId(scope.accountId)) throw new StateValueIntegrityError("invalid state scope");
 if (scope.kind === "production" && validId(scope.productionId)) return hostedProductionPath(scope.accountId, scope.productionId);
 if (scope.kind === "bootstrap" && validId(scope.productionId)) return `${hostedProductionPath(scope.accountId, scope.productionId)}/bootstrap/current`;
 if (scope.kind === "series" && validId(scope.seriesId)) return `hostedAccounts/${hostedAccountKey(scope.accountId)}/series/${Buffer.from(scope.seriesId, "utf8").toString("base64url")}`;
 if (scope.kind === "project" && validId(scope.projectId)) return `hostedAccounts/${hostedAccountKey(scope.accountId)}/projects/${Buffer.from(scope.projectId, "utf8").toString("base64url")}`;
 if (scope.kind === "review" && validId(scope.reviewId) && scope.accountId === scope.accountId.trim().toLowerCase()) return `backlot_native_reviews/${createHash("sha256").update(JSON.stringify([scope.accountId, scope.reviewId])).digest("hex")}`;
 throw new StateValueIntegrityError("invalid state scope");
}

/** Legacy series slugs retain their published series storage, including the starter bible. */
export function studioProjectStateScope(accountId: string, projectId: string): StateScope {
 return /^[a-z][a-z0-9-]{0,63}$/.test(projectId) && projectId !== "own"
  ? { kind: "series", accountId, seriesId: projectId }
  : { kind: "project", accountId, projectId };
}

/** Canonical JSON uses sorted object keys and preserves array order. */
export function canonicalStateJson(value: unknown): string {
 const ancestors = new Set<object>();
 const encode = (item: unknown): string => {
  if (item === null || typeof item === "boolean" || typeof item === "string") return JSON.stringify(item);
  if (typeof item === "number" && Number.isFinite(item)) return JSON.stringify(item);
  if (!item || typeof item !== "object" || ancestors.has(item)) throw new StateValueIntegrityError("invalid canonical JSON");
  const proto = Object.getPrototypeOf(item);
  if (!Array.isArray(item) && proto !== Object.prototype && proto !== null) throw new StateValueIntegrityError("invalid canonical JSON");
  ancestors.add(item);
  try {
   if (Array.isArray(item)) return `[${Array.from(item, encode).join(",")}]`;
   const object = item as Record<string, unknown>;
   return `{${Object.keys(object).sort().map(key => `${JSON.stringify(key)}:${encode(object[key])}`).join(",")}}`;
  } finally { ancestors.delete(item); }
 };
 return encode(value);
}
function validRef(ref: JsonValueRef): boolean {
 return !!ref && typeof ref === "object" && !Array.isArray(ref) && Object.keys(ref).sort().join(",") === "bytes,digest,format,kind,pageCount" && ref.format === "json-pages-v1" && Object.hasOwn(kinds, ref.kind) && typeof ref.digest === "string" && /^sha256:[0-9a-f]{64}$/.test(ref.digest) && Number.isSafeInteger(ref.bytes) && ref.bytes > 0 && Number.isSafeInteger(ref.pageCount) && ref.pageCount === Math.ceil(ref.bytes / JSON_VALUE_PAGE_BYTES);
}
function manifestPath(scopePath: string, ref: JsonValueRef): string { return `${scopePath}/stateValues/${ref.kind}-${ref.digest.slice(7)}`; }
function pagePath(base: string, ordinal: number): string { return `${base}/pages/${String(ordinal).padStart(12, "0")}`; }
function equal(a: unknown, b: unknown): boolean { return canonicalStateJson(a) === canonicalStateJson(b); }
function verifyPage(page: Page | null, scopePath: string, ref: JsonValueRef, ordinal: number): Buffer {
 if (!page || typeof page !== "object" || Array.isArray(page) || Object.keys(page).sort().join(",") !== "bytes,chunkDigest,data,digest,format,kind,ordinal,scope" || page.format !== "json-page-v1" || page.scope !== scopePath || page.kind !== ref.kind || page.digest !== ref.digest || page.ordinal !== ordinal || !Number.isSafeInteger(page.bytes) || typeof page.data !== "string" || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(page.data)) throw new StateValueIntegrityError("invalid or missing state value page");
 const bytes = Buffer.from(page.data, "base64");
 const expected = ordinal === ref.pageCount - 1 ? ref.bytes - ordinal * JSON_VALUE_PAGE_BYTES : JSON_VALUE_PAGE_BYTES;
 if (bytes.length !== expected || page.bytes !== expected || bytes.toString("base64") !== page.data || page.chunkDigest !== sha(bytes)) throw new StateValueIntegrityError("state value page integrity mismatch");
 return bytes;
}

/** Stage immutable pages in bounded transactions, verify them, then publish manifest. */
export async function publishJsonValue(db: StateDatabase, scope: StateScope, kind: StateValueKind, value: Json, options: { assertActive?: () => void } = {}): Promise<JsonValueRef> {
 assertOutsideStateTransaction();
 options.assertActive?.();
 if (!Object.hasOwn(kinds, kind)) throw new StateValueIntegrityError("invalid state value kind");
 const scopePath = stateScopePath(scope), data = Buffer.from(canonicalStateJson(value), "utf8");
 const ref: JsonValueRef = { format: "json-pages-v1", kind, digest: sha(data), bytes: data.length, pageCount: Math.ceil(data.length / JSON_VALUE_PAGE_BYTES) };
 const base = manifestPath(scopePath, ref);
 for (let start = 0; start < ref.pageCount; start += JSON_VALUE_PUBLICATION_BATCH) {
  options.assertActive?.();
  const end = Math.min(start + JSON_VALUE_PUBLICATION_BATCH, ref.pageCount);
  const proposed: Page[] = [];
  for (let ordinal = start; ordinal < end; ordinal++) {
   const chunk = data.subarray(ordinal * JSON_VALUE_PAGE_BYTES, Math.min((ordinal + 1) * JSON_VALUE_PAGE_BYTES, data.length));
   proposed.push({ format: "json-page-v1", scope: scopePath, kind, digest: ref.digest, ordinal, bytes: chunk.length, chunkDigest: sha(chunk), data: chunk.toString("base64") });
  }
  assertStateMutationBudget(proposed);
  await db.transaction(async tx => {
   const existing = await Promise.all(proposed.map(page => tx.get<Page>(pagePath(base, page.ordinal))));
   for (let i = 0; i < proposed.length; i++) {
    const page = proposed[i]!, previous = existing[i];
    if (previous) { verifyPage(previous, scopePath, ref, page.ordinal); if (!equal(previous, page)) throw new StateValueIntegrityError("conflicting state value page"); }
   }
   options.assertActive?.();
   for (let i = 0; i < proposed.length; i++) if (!existing[i]) tx.create(pagePath(base, proposed[i]!.ordinal), proposed[i]!);
  });
  options.assertActive?.();
 }
 // Verify readback before the manifest can make the value authoritative.
 for (let ordinal = 0; ordinal < ref.pageCount; ordinal++) {
  options.assertActive?.();
  const actual = verifyPage(await db.get<Page>(pagePath(base, ordinal)), scopePath, ref, ordinal);
  options.assertActive?.();
  if (!actual.equals(data.subarray(ordinal * JSON_VALUE_PAGE_BYTES, Math.min((ordinal + 1) * JSON_VALUE_PAGE_BYTES, data.length)))) throw new StateValueIntegrityError("state value readback mismatch");
 }
 const manifest: Manifest = { format: "json-pages-manifest-v1", scope: scopePath, ref };
 assertStateMutationBudget([manifest]);
 options.assertActive?.();
 await db.transaction(async tx => {
  const existing = await tx.get<Manifest>(base);
  if (existing && !equal(existing, manifest)) throw new StateValueIntegrityError("conflicting state value manifest");
  options.assertActive?.();
  if (!existing) tx.create(base, manifest);
 });
 options.assertActive?.();
 return ref;
}

/** Transaction-time check is bounded to the immutable manifest, not its pages. */
export async function verifyPublishedJsonValue(tx: Pick<StateTransaction, "get">, scope: StateScope, ref: JsonValueRef): Promise<void> {
 if (!validRef(ref)) throw new StateValueIntegrityError("invalid state value reference");
 const scopePath = stateScopePath(scope), manifest = await tx.get<Manifest>(manifestPath(scopePath, ref));
 if (!manifest || typeof manifest !== "object" || Array.isArray(manifest) || Object.keys(manifest).sort().join(",") !== "format,ref,scope" || manifest.format !== "json-pages-manifest-v1" || manifest.scope !== scopePath || !equal(manifest.ref, ref)) throw new StateValueIntegrityError("missing or conflicting state value manifest");
}

/** Hydration occurs outside authoritative transactions. */
export async function loadJsonValue(db: StateDatabase, scope: StateScope, ref: JsonValueRef): Promise<Json> {
 assertOutsideStateTransaction();
 if (!validRef(ref)) throw new StateValueIntegrityError("invalid state value reference");
 const scopePath = stateScopePath(scope), base = manifestPath(scopePath, ref);
 const manifest = await db.get<Manifest>(base);
 if (!manifest || typeof manifest !== "object" || Array.isArray(manifest) || Object.keys(manifest).sort().join(",") !== "format,ref,scope" || manifest.format !== "json-pages-manifest-v1" || manifest.scope !== scopePath || !equal(manifest.ref, ref)) throw new StateValueIntegrityError("missing or conflicting state value manifest");
 const chunks: Buffer[] = [];
 for (let ordinal = 0; ordinal < ref.pageCount; ordinal++) chunks.push(verifyPage(await db.get<Page>(pagePath(base, ordinal)), scopePath, ref, ordinal));
 const bytes = Buffer.concat(chunks, ref.bytes);
 if (bytes.length !== ref.bytes || sha(bytes) !== ref.digest) throw new StateValueIntegrityError("state value digest mismatch");
 try {
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes), value = JSON.parse(text) as Json;
  if (canonicalStateJson(value) !== text) throw new Error("noncanonical");
  return value;
 } catch (error) { throw new StateValueIntegrityError(`invalid canonical state value: ${error instanceof Error ? error.message : "decode failed"}`); }
}

/** The content-addressed manifest path of (kind, digest). It is the path manifestPath gives the same ref. */
function digestManifestPath(scopePath: string, kind: StateValueKind, digest: string): string { return `${scopePath}/stateValues/${kind}-${digest.slice(7)}`; }
function checkDigestReference(kind: StateValueKind, digest: string): void {
 if (!Object.hasOwn(kinds, kind) || !/^sha256:[0-9a-f]{64}$/.test(digest)) throw new StateValueIntegrityError("invalid state value reference");
}
/** The manifest at a (kind, digest) path must name that scope, kind and digest and carry a well-formed ref. */
function manifestRefByDigest(manifest: Manifest | null, scopePath: string, kind: StateValueKind, digest: string): JsonValueRef {
 if (!manifest || typeof manifest !== "object" || Array.isArray(manifest) || Object.keys(manifest).sort().join(",") !== "format,ref,scope" || manifest.format !== "json-pages-manifest-v1" || manifest.scope !== scopePath || !validRef(manifest.ref) || manifest.ref.kind !== kind || manifest.ref.digest !== digest) throw new StateValueIntegrityError("missing or conflicting state value manifest");
 return manifest.ref;
}

/** Hydrates the value published under (kind, digest). loadJsonValue runs the page and digest checks on the manifest's ref. */
export async function loadJsonValueByDigest(db: StateDatabase, scope: StateScope, kind: StateValueKind, digest: string): Promise<Json> {
 assertOutsideStateTransaction();
 checkDigestReference(kind, digest);
 const scopePath = stateScopePath(scope);
 return loadJsonValue(db, scope, manifestRefByDigest(await db.get<Manifest>(digestManifestPath(scopePath, kind, digest)), scopePath, kind, digest));
}

/** Transaction-time check of the value published under (kind, digest). Returns the published ref. */
export async function verifyPublishedJsonValueByDigest(tx: StateTransaction, scope: StateScope, kind: StateValueKind, digest: string): Promise<JsonValueRef> {
 checkDigestReference(kind, digest);
 const scopePath = stateScopePath(scope);
 return manifestRefByDigest(await tx.get<Manifest>(digestManifestPath(scopePath, kind, digest)), scopePath, kind, digest);
}
