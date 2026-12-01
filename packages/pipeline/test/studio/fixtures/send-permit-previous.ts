// The send-permit reader of the revision before the review-notice change (main 47227e58e), copied verbatim apart from its import paths.
// It rejects any permit kind it does not know in `studioWork/sendPermits` before it looks at expiry, which is why a mail permit
// must never be written there: a test reads this copy over a production holding one.
import { randomUUID } from "node:crypto";
import { hostedProductionPath, StateConflict, type StateTransaction } from "../../../src/hosted/production-state.ts";
import { assertStateMutationBudget } from "../../../src/hosted/state-values.ts";
import { studioDigest, type StudioRuntime } from "../../../src/hosted/studio/contract.ts";
import type { StudioAddress } from "../../../src/hosted/studio/controller-core.ts";
import { assertStudioWorkActive, readStudioWorkFence } from "../../../src/hosted/studio/resume-hold.ts";

export type StudioSendKind = "count" | "files" | "gcs" | "decoder";
/**
 * Which index a permit is armed in. Board object writes have their own, so a run of failed or refused ones fills only
 * their own capacity and can never refuse a model call, an interpretation or a review media send (#291). Archive and Pause
 * read both: a live permit in either is a wire effect in flight.
 */
export type StudioSendCapacity = "send" | "board";
interface StudioSendRecord {
  readonly id: string;
  readonly kind: StudioSendKind;
  readonly epoch: string | null;
  readonly subjectDigest: string;
  readonly expiresAtMs: number;
}
interface StudioSendIndex { readonly format: StudioSendIndexFormat; readonly entries: Readonly<Record<string, StudioSendRecord>> }
type StudioSendIndexFormat = "studio-send-permits-v1" | "studio-board-permits-v1";
export interface StudioBoundedSendPermit {
  readonly id: string;
  readonly epoch: string | null;
  readonly expiresAtMs: number;
  /** Sender's absolute cutoff; Archive retains the permit through expiry plus clock skew. */
  readonly safeCutoffMs: number;
  readonly now: () => number;
  /** Recheck the exact persisted permit, work epoch and caller authority at the send edge. */
  authorize(): Promise<void>;
  /** Sample the clock after authorization, immediately before opening the request. */
  signal(): AbortSignal;
  /** Remove this one-wire permit only after the transport has conclusively closed. */
  complete(): Promise<void>;
}
export interface StudioSendPermitInput {
  readonly kind: StudioSendKind;
  readonly subject: unknown;
  readonly expectedEpoch: string | null;
  readonly ttlMs: number;
  /** Read-only source, claim and nonce checks, called before any transaction write. */
  readonly guard?: (tx: StateTransaction) => Promise<void>;
  /** Defaults to "send". A board capacity holds only object writes (`gcs`). */
  readonly capacity?: StudioSendCapacity;
}
const MAX_PERMITS = 32;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const digest = /^sha256:[0-9a-f]{64}$/;
const kinds: readonly StudioSendKind[] = ["count", "files", "gcs", "decoder"];
const CAPACITIES: readonly StudioSendCapacity[] = ["send", "board"];
const FORMATS: Readonly<Record<StudioSendCapacity, StudioSendIndexFormat>> = { send: "studio-send-permits-v1", board: "studio-board-permits-v1" };
/** The send index holds every permit but a board object write's, `gcs` records for review staging and promotion included. */
export function studioSendPermitsPath(address: StudioAddress): string {
  return `${hostedProductionPath(address.accountId, address.productionId)}/studioWork/sendPermits`;
}
export function studioBoardPermitsPath(address: StudioAddress): string {
  return `${hostedProductionPath(address.accountId, address.productionId)}/studioWork/boardPermits`;
}
const pathOf = (address: StudioAddress, capacity: StudioSendCapacity): string =>
  capacity === "board" ? studioBoardPermitsPath(address) : studioSendPermitsPath(address);

function checkedTime(nowMs: number, skewMs: number): void {
  if (!Number.isSafeInteger(nowMs) || nowMs < 0 || !Number.isSafeInteger(skewMs) || skewMs < 0) throw new StateConflict("invalid send permit clock");
}
async function readIndex(reader: Pick<StateTransaction, "get">, address: StudioAddress, capacity: StudioSendCapacity): Promise<StudioSendIndex | null> {
  const value = await reader.get<unknown>(pathOf(address, capacity));
  if (value === null) return null;
  if (typeof value !== "object" || Array.isArray(value) || value === null) throw new StateConflict("invalid studio send permits");
  const index = value as StudioSendIndex;
  if (index.format !== FORMATS[capacity] || Object.keys(index).sort().join(",") !== "entries,format"
    || !index.entries || typeof index.entries !== "object" || Array.isArray(index.entries) || Object.keys(index.entries).length > MAX_PERMITS) {
    throw new StateConflict("invalid studio send permits");
  }
  for (const [key, record] of Object.entries(index.entries)) {
    if (!record || Object.keys(record).sort().join(",") !== "epoch,expiresAtMs,id,kind,subjectDigest" || record.id !== key || !uuid.test(key)
      || !kinds.includes(record.kind) || (capacity === "board" && record.kind !== "gcs") || (record.epoch !== null && (typeof record.epoch !== "string" || !uuid.test(record.epoch)))
      || typeof record.subjectDigest !== "string" || !digest.test(record.subjectDigest) || !Number.isSafeInteger(record.expiresAtMs) || record.expiresAtMs < 0) {
      throw new StateConflict("invalid studio send permit");
    }
  }
  return index;
}

/** Archive must read this in the same transaction as the hold, before its first write. It reads every capacity. */
export async function studioSendPermitsBlockArchive(reader: Pick<StateTransaction, "get">, address: StudioAddress, nowMs: number, skewMs: number): Promise<boolean> {
  checkedTime(nowMs, skewMs);
  const indexes = await Promise.all(CAPACITIES.map((capacity) => readIndex(reader, address, capacity)));
  return indexes.some((index) => Object.values(index?.entries ?? {}).some((entry) => entry.expiresAtMs > nowMs - skewMs));
}

/** Arm before a wire effect; no payload or provider credential is persisted. */
export async function armStudioSendPermit(rt: Pick<StudioRuntime, "db" | "clock" | "maxClockSkewMs">, address: StudioAddress, input: StudioSendPermitInput): Promise<StudioBoundedSendPermit> {
  const now = rt.clock ?? Date.now;
  const nowMs = now(), skew = rt.maxClockSkewMs;
  checkedTime(nowMs, skew);
  const capacity = input.capacity ?? "send";
  if (!kinds.includes(input.kind) || !CAPACITIES.includes(capacity) || (capacity === "board" && input.kind !== "gcs")
    || !Number.isSafeInteger(input.ttlMs) || input.ttlMs <= 2 * skew
    || !Number.isSafeInteger(nowMs + input.ttlMs)) throw new StateConflict("invalid send permit duration");
  const path = pathOf(address, capacity);
  const format = FORMATS[capacity];
  const id = randomUUID(), subjectDigest = studioDigest(input.subject), expiresAtMs = nowMs + input.ttlMs;
  const safeCutoffMs = expiresAtMs - skew;
  await rt.db.transaction(async (tx) => {
    const [index] = await Promise.all([readIndex(tx, address, capacity), assertStudioWorkActive(tx, address, input.expectedEpoch)]);
    if (input.guard) await input.guard(tx);
    const current = now();
    checkedTime(current, skew);
    if (current >= safeCutoffMs) throw new StateConflict("send permit expired");
    const entries: Record<string, StudioSendRecord> = {};
    for (const [key, entry] of Object.entries(index?.entries ?? {})) if (entry.expiresAtMs > current - skew) entries[key] = entry;
    if (Object.keys(entries).length >= MAX_PERMITS) throw new StateConflict("send permits full");
    entries[id] = { id, kind: input.kind, epoch: input.expectedEpoch, subjectDigest, expiresAtMs };
    const next = { format, entries } satisfies StudioSendIndex;
    assertStateMutationBudget([next]);
    if (index === null) tx.create(path, next); else tx.set(path, next);
  });
  let authorized = false, signalled = false, completed = false;
  return {
    id, epoch: input.expectedEpoch, expiresAtMs, safeCutoffMs, now,
    async authorize() {
      if (completed) throw new StateConflict("send permit already completed");
      await rt.db.transaction(async (tx) => {
        const [index, fence] = await Promise.all([readIndex(tx, address, capacity), readStudioWorkFence(tx, address)]);
        const entry = index?.entries[id];
        if (fence.state !== "active" || fence.epoch !== input.expectedEpoch || !entry || entry.kind !== input.kind
          || entry.epoch !== input.expectedEpoch || entry.subjectDigest !== subjectDigest || entry.expiresAtMs !== expiresAtMs) {
          throw new StateConflict("send permit unavailable");
        }
        if (input.guard) await input.guard(tx);
      });
      const current = now();
      checkedTime(current, skew);
      if (current >= safeCutoffMs || completed) throw new StateConflict("send permit expired");
      authorized = true;
    },
    signal() {
      if (!authorized || signalled || completed) throw new StateConflict("send permit must authorize exactly one wire request");
      const current = now();
      checkedTime(current, skew);
      const remaining = safeCutoffMs - current;
      if (!Number.isSafeInteger(remaining) || remaining <= 0 || remaining > 2_147_483_647) throw new StateConflict("send permit expired");
      signalled = true;
      return AbortSignal.timeout(remaining);
    },
    async complete() {
      if (!signalled || completed) throw new StateConflict("send permit has no completed wire request");
      completed = true;
      await rt.db.transaction(async (tx) => {
        const [index, fence] = await Promise.all([readIndex(tx, address, capacity), readStudioWorkFence(tx, address)]);
        const entry = index?.entries[id];
        if (fence.state !== "active" || fence.epoch !== input.expectedEpoch || !entry || entry.kind !== input.kind
          || entry.epoch !== input.expectedEpoch || entry.subjectDigest !== subjectDigest || entry.expiresAtMs !== expiresAtMs) return;
        const entries = { ...index!.entries };
        delete entries[id];
        if (Object.keys(entries).length === 0) tx.delete(path);
        else {
          const next = { format, entries } satisfies StudioSendIndex;
          assertStateMutationBudget([next]);
          tx.set(path, next);
        }
      });
    },
  };
}
