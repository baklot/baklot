import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { encodeFirestoreDocument } from "./firestore-codec.ts";
import { StateConflict, type Json, type StateDatabase, type StateTransaction } from "./production-state.ts";
import { assertStateMutationBudget, canonicalStateJson, stateScopePath, StateValueIntegrityError, type StateScope } from "./state-values.ts";
import { assertOutsideStateTransaction } from "./state-transaction-guard.ts";

export const STATE_HEAD_MAX_BYTES = 16 * 1024;
export const HISTORY_ENTRY_MAX_BYTES = 64 * 1024;
export interface HistoryHead { sequence: number; tailDigest: string | null }
export interface HistoryEntry {
 format: "history-v1"; sequence: number; previousDigest: string | null; entryDigest: string;
 eventId: string; kind: string; productionRevisionBefore?: number; productionRevisionAfter?: number; payload: Json;
}
interface EventIndex { format: "history-event-index-v1"; sequence: number; entryDigest: string; bindingDigest: string; initialHeadDigest: string | null; headPatchDigest: string }
export interface HistoryAppendInput {
 scope: StateScope; headPath: string; expectedHead: HistoryHead; eventId: string; kind: string; payload: Json;
 initialHead?: Record<string, Json> & HistoryHead;
 productionRevisionBefore?: number; productionRevisionAfter?: number;
}
export interface PreparedHistoryAppend { entry: HistoryEntry; nextHead: HistoryHead; replayed: boolean; commit(headPatch?: Record<string, Json>): void }
const digest = (value: unknown): string => `sha256:${createHash("sha256").update(canonicalStateJson(value)).digest("hex")}`;
function encodedSize(value: unknown): number { return Buffer.byteLength(JSON.stringify(encodeFirestoreDocument(value)), "utf8"); }
function headValid(head: HistoryHead | null): head is HistoryHead {
 return !!head && Number.isSafeInteger(head.sequence) && head.sequence >= 0 && (head.sequence === 0 ? head.tailDigest === null : typeof head.tailDigest === "string" && /^sha256:[a-f0-9]{64}$/.test(head.tailDigest));
}
function historyPath(scopePath: string, sequence: number): string { return `${scopePath}/history/${String(sequence).padStart(20, "0")}`; }
function eventIndexPath(scopePath: string, eventId: string): string { return `${scopePath}/historyEventIds/${createHash("sha256").update(eventId).digest("hex")}`; }
function validText(value: unknown): value is string { return typeof value === "string" && value.trim().length > 0 && Buffer.byteLength(value, "utf8") <= 500; }
function entryDigest(scopePath: string, entry: Omit<HistoryEntry, "entryDigest">): string { return digest({ scope: scopePath, ...entry }); }
function binding(scopePath: string, input: Pick<HistoryAppendInput, "eventId" | "kind" | "payload" | "productionRevisionBefore" | "productionRevisionAfter">): string {
 return digest({ scope: scopePath, eventId: input.eventId, kind: input.kind, payload: input.payload, ...(input.productionRevisionBefore !== undefined ? { productionRevisionBefore: input.productionRevisionBefore } : {}), ...(input.productionRevisionAfter !== undefined ? { productionRevisionAfter: input.productionRevisionAfter } : {}) });
}
export function assertStateHeadBudget(head: unknown): void {
 if (encodedSize(head) > STATE_HEAD_MAX_BYTES) throw new StateValueIntegrityError("state head exceeds 16 KiB budget");
}
function assertEntry(entry: HistoryEntry, scopePath: string, sequence: number, previousDigest: string | null): void {
 if (!entry || entry.format !== "history-v1" || entry.sequence !== sequence || entry.previousDigest !== previousDigest || (sequence === 1 ? entry.previousDigest !== null : typeof entry.previousDigest !== "string" || !/^sha256:[0-9a-f]{64}$/.test(entry.previousDigest)) || !validText(entry.eventId) || !validText(entry.kind) || !/^sha256:[0-9a-f]{64}$/.test(entry.entryDigest) || encodedSize(entry) > HISTORY_ENTRY_MAX_BYTES) throw new StateValueIntegrityError("invalid history entry");
 const { entryDigest: actual, ...rest } = entry;
 if (entryDigest(scopePath, rest) !== actual) throw new StateValueIntegrityError("history entry digest mismatch");
}

/** Performs all its reads before returning. Call commit only after every other
 * transaction read; commit creates immutable entry/index and updates the head. */
export async function prepareHistoryAppend(tx: StateTransaction, input: HistoryAppendInput): Promise<PreparedHistoryAppend> {
 const scopePath = stateScopePath(input.scope);
 const segments = input.headPath.split("/");
 if (!(input.headPath === scopePath || input.headPath.startsWith(`${scopePath}/`)) || segments.length % 2 !== 0 || segments.some(segment => !segment || segment === "." || segment === "..") || !validText(input.eventId) || !validText(input.kind) || !headValid(input.expectedHead)) throw new StateValueIntegrityError("invalid history append request");
 for (const value of [input.productionRevisionBefore, input.productionRevisionAfter]) if (value !== undefined && (!Number.isSafeInteger(value) || value < 0)) throw new StateValueIntegrityError("invalid history revision");
 const persistedHead = await tx.get<Record<string, Json> & HistoryHead>(input.headPath);
 const indexPath = eventIndexPath(scopePath, input.eventId);
 const existing = await tx.get<EventIndex>(indexPath);
 if (!persistedHead && (!input.initialHead || input.expectedHead.sequence !== 0 || input.expectedHead.tailDigest !== null || input.initialHead.sequence !== 0 || input.initialHead.tailDigest !== null)) throw new StateValueIntegrityError("missing history head without explicit initial head");
 const head = persistedHead ?? input.initialHead!;
 if (!persistedHead && existing) throw new StateValueIntegrityError("history index exists without a head");
 if (!headValid(head)) throw new StateValueIntegrityError("missing or invalid history head");
 assertStateHeadBudget(head);
 const bindingDigest = binding(scopePath, input);
 if (existing) {
  if (existing.format !== "history-event-index-v1" || existing.bindingDigest !== bindingDigest || existing.initialHeadDigest !== (input.initialHead ? digest(input.initialHead) : null) || !Number.isSafeInteger(existing.sequence) || existing.sequence < 1 || existing.sequence > head.sequence) throw new StateConflict("history event id conflict");
  const entry = await tx.get<HistoryEntry>(historyPath(scopePath, existing.sequence));
  if (!entry || entry.entryDigest !== existing.entryDigest) throw new StateValueIntegrityError("history event index mismatch");
  assertEntry(entry, scopePath, existing.sequence, entry.previousDigest);
  if (binding(scopePath, entry) !== bindingDigest) throw new StateValueIntegrityError("history replay integrity mismatch");
  return { entry, nextHead: { sequence: head.sequence, tailDigest: head.tailDigest }, replayed: true, commit(headPatch = {}) { if (digest(headPatch) !== existing.headPatchDigest) throw new StateConflict("history event head patch conflict"); } };
 }
 if (persistedHead && input.initialHead) throw new StateConflict("history head already exists");
 if (head.sequence !== input.expectedHead.sequence || head.tailDigest !== input.expectedHead.tailDigest) throw new StateConflict("stale history head");
 const sequence = head.sequence + 1;
 if (!Number.isSafeInteger(sequence)) throw new StateValueIntegrityError("history sequence overflow");
 const existingNext = await tx.get<HistoryEntry>(historyPath(scopePath, sequence));
 if (existingNext) throw new StateValueIntegrityError("history sequence already exists");
 const body = { format: "history-v1" as const, sequence, previousDigest: head.tailDigest, eventId: input.eventId, kind: input.kind, ...(input.productionRevisionBefore !== undefined ? { productionRevisionBefore: input.productionRevisionBefore } : {}), ...(input.productionRevisionAfter !== undefined ? { productionRevisionAfter: input.productionRevisionAfter } : {}), payload: input.payload };
 const entry: HistoryEntry = { ...body, entryDigest: entryDigest(scopePath, body) };
 if (encodedSize(entry) > HISTORY_ENTRY_MAX_BYTES) throw new StateValueIntegrityError("history entry exceeds 64 KiB budget");
 const nextHead: HistoryHead = { sequence, tailDigest: entry.entryDigest };
 let committed = false;
 return {
  entry, nextHead, replayed: false, commit(headPatch = {}) {
   if (committed) throw new StateConflict("history append already committed");
   if ("sequence" in headPatch || "tailDigest" in headPatch) throw new StateValueIntegrityError("history patch cannot override sequence");
   const updated = { ...head, ...headPatch, ...nextHead };
   assertStateHeadBudget(updated);
   const index: EventIndex = { format: "history-event-index-v1", sequence, entryDigest: entry.entryDigest, bindingDigest, initialHeadDigest: input.initialHead ? digest(input.initialHead) : null, headPatchDigest: digest(headPatch) };
   assertStateMutationBudget([entry, index, updated]);
   tx.create(historyPath(scopePath, sequence), entry);
   tx.create(indexPath, index);
   if (persistedHead) tx.set(input.headPath, updated); else tx.create(input.headPath, updated);
   committed = true;
  }
 };
}

/** Load a pinned chain outside the authoritative transaction and fail closed on
 * any missing, reordered, modified or scope-mismatched entry. */
export async function loadHistory(db: StateDatabase, scope: StateScope, head: HistoryHead): Promise<HistoryEntry[]> {
 assertOutsideStateTransaction();
 if (!headValid(head)) throw new StateValueIntegrityError("invalid history head");
 const scopePath = stateScopePath(scope), entries: HistoryEntry[] = [];
 const eventIds = new Set<string>();
 let previous: string | null = null;
 for (let sequence = 1; sequence <= head.sequence; sequence++) {
  const entry = await db.get<HistoryEntry>(historyPath(scopePath, sequence));
  if (!entry) throw new StateValueIntegrityError("missing history entry");
  assertEntry(entry, scopePath, sequence, previous);
  if (eventIds.has(entry.eventId)) throw new StateValueIntegrityError("duplicate history event id");
  eventIds.add(entry.eventId);
  entries.push(entry); previous = entry.entryDigest;
 }
 if (previous !== head.tailDigest) throw new StateValueIntegrityError("history tail digest mismatch");
 return entries;
}

interface HistoryCursor {
 format: "history-cursor-v1"; scope: string; headSequence: number; headDigest: string | null;
 nextSequence: number; expectedDigest: string | null;
}
function cursorMac(key: Uint8Array, payload: string): Buffer {
 return createHmac("sha256", key).update(payload).digest();
}
function encodeCursor(cursor: HistoryCursor, key: Uint8Array): string {
 const payload = Buffer.from(canonicalStateJson(cursor), "utf8").toString("base64url");
 return `${payload}.${cursorMac(key, payload).toString("base64url")}`;
}
function decodeCursor(token: string, key: Uint8Array): HistoryCursor {
 if (typeof token !== "string" || token.length > 4096) throw new StateValueIntegrityError("invalid history cursor");
 const parts = token.split(".");
 if (parts.length !== 2 || !parts[0] || !parts[1] || !/^[A-Za-z0-9_-]+$/.test(parts[0]) || !/^[A-Za-z0-9_-]+$/.test(parts[1])) throw new StateValueIntegrityError("invalid history cursor");
 const signature = Buffer.from(parts[1], "base64url"), expected = cursorMac(key, parts[0]);
 if (signature.toString("base64url") !== parts[1] || signature.length !== expected.length || !timingSafeEqual(signature, expected)) throw new StateValueIntegrityError("invalid history cursor signature");
 try {
  const bytes = Buffer.from(parts[0], "base64url");
  if (bytes.toString("base64url") !== parts[0]) throw new Error("noncanonical token");
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes), value = JSON.parse(text) as HistoryCursor;
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).sort().join(",") !== "expectedDigest,format,headDigest,headSequence,nextSequence,scope" || canonicalStateJson(value) !== text) throw new Error("invalid token");
  return value;
 } catch { throw new StateValueIntegrityError("invalid history cursor"); }
}

/** Read newest-first from the pinned tail. Every returned entry is hash-linked
 * back to a server-authenticated cursor; no transaction replays history.
 * `head` is server-read authority, not a client supplied unsigned head. */
export async function readHistoryPage(db: StateDatabase, scope: StateScope, head: HistoryHead, options: { cursor?: string; limit: number }, cursorKey: Uint8Array): Promise<{ entries: HistoryEntry[]; nextCursor: string | null; head: HistoryHead }> {
 assertOutsideStateTransaction();
 if (!headValid(head) || !(cursorKey instanceof Uint8Array) || cursorKey.byteLength < 32 || !options || !Number.isSafeInteger(options.limit) || options.limit < 1 || options.limit > 100) throw new StateValueIntegrityError("invalid history page request");
 const scopePath = stateScopePath(scope);
 const cursor: HistoryCursor = options.cursor ? decodeCursor(options.cursor, cursorKey) : { format: "history-cursor-v1", scope: scopePath, headSequence: head.sequence, headDigest: head.tailDigest, nextSequence: head.sequence, expectedDigest: head.tailDigest };
 const pinnedHead: HistoryHead = { sequence: cursor.headSequence, tailDigest: cursor.headDigest };
 if (cursor.format !== "history-cursor-v1" || cursor.scope !== scopePath || !headValid(pinnedHead) || pinnedHead.sequence > head.sequence || (pinnedHead.sequence === head.sequence && pinnedHead.tailDigest !== head.tailDigest) || !Number.isSafeInteger(cursor.nextSequence) || cursor.nextSequence < 0 || cursor.nextSequence > pinnedHead.sequence || (cursor.nextSequence === 0 ? cursor.expectedDigest !== null : typeof cursor.expectedDigest !== "string" || !/^sha256:[0-9a-f]{64}$/.test(cursor.expectedDigest))) throw new StateValueIntegrityError("history cursor binding mismatch");
 const entries: HistoryEntry[] = [];
 let sequence = cursor.nextSequence, expectedDigest = cursor.expectedDigest;
 while (sequence > 0 && entries.length < options.limit) {
  const entry = await db.get<HistoryEntry>(historyPath(scopePath, sequence));
  if (!entry || entry.entryDigest !== expectedDigest) throw new StateValueIntegrityError("missing or conflicting history entry");
  assertEntry(entry, scopePath, sequence, entry.previousDigest);
  entries.push(entry); expectedDigest = entry.previousDigest; sequence--;
 }
 if (sequence === 0 && expectedDigest !== null) throw new StateValueIntegrityError("history origin digest mismatch");
 const nextCursor = sequence ? encodeCursor({ ...cursor, nextSequence: sequence, expectedDigest }, cursorKey) : null;
 return { entries, nextCursor, head: pinnedHead };
}
