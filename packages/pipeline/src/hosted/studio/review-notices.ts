import { createHash } from "node:crypto";
import type { CreativeStation, Principal } from "../../../../core/src/studio/common.ts";
import type { StudioReviewVersion } from "../../../../core/src/studio/review.ts";
import { hostedProductionPath, StateConflict, type StateDatabase, type StateTransaction } from "../production-state.ts";
import { assertStateMutationBudget } from "../state-values.ts";
import { studioJournalBackoffMs } from "./act-journal-store.ts";
import type { StudioAddress } from "./controller-core.ts";
import { prepareStudioOpenWork } from "./open-work-index.ts";
import { readStudioReviewVersion } from "./review-records.ts";

/**
 * The "a review is open" mail, kept as a record that commits with the review version it announces. One entry per person the
 * version names, fixed at that commit. A sender claims an entry, sends, then marks it; a crash at any point leaves the entry
 * unmarked, and it is due again once its claim lapses. The record outlives the send, so what was mailed can be read back.
 *
 * The retry rides the sweep that already visits a production with open work: the version's commit marks the production open,
 * and the pending index below keeps it there until every entry is sent, skipped or refused for good. Nothing scans productions.
 */

/** A refused send is tried again after the act journal's backoff, and stops after this many failures. */
export const REVIEW_NOTICE_MAX_FAILURES = 6;
/** How long a claimed entry belongs to its claimant. A claimant that dies leaves the entry due again after this. */
export const REVIEW_NOTICE_CLAIM_MS = 120_000;
const RESEND_KEY_LIMIT = 256;

export interface ReviewNoticeEntry {
  readonly accountId: string;
  readonly sentAtMs: number | null;
  readonly failures: number;
  /** When the entry may next be claimed: the commit time, a claim's end, or the end of a backoff. */
  readonly dueAtMs: number;
  /** Closed without a message: this deployment sends no review mail, or the person has the owner's address. */
  readonly skippedAtMs?: number;
  /** Closed after the last allowed failure. */
  readonly refusedAtMs?: number;
}

export interface ReviewNoticeRecord {
  readonly format: "studio-review-notice-v1";
  readonly productionId: string;
  readonly version: number;
  readonly stageId: CreativeStation;
  readonly recipients: readonly ReviewNoticeEntry[];
}

interface ReviewNoticePending {
  readonly format: "studio-review-notices-pending-v1";
  readonly versions: readonly number[];
}

export function studioReviewNoticePath(address: StudioAddress, version: number): string {
  return `${hostedProductionPath(address.accountId, address.productionId)}/studioWork/reviewNotice-${version}`;
}

function pendingPath(address: StudioAddress): string {
  return `${hostedProductionPath(address.accountId, address.productionId)}/studioWork/reviewNotices`;
}

const closed = (entry: ReviewNoticeEntry): boolean => entry.sentAtMs !== null || entry.skippedAtMs !== undefined || entry.refusedAtMs !== undefined;

function checkedRecord(value: ReviewNoticeRecord | null, address: StudioAddress, version: number): ReviewNoticeRecord | null {
  if (value === null) return null;
  if (value.format !== "studio-review-notice-v1" || value.productionId !== address.productionId || value.version !== version || !Array.isArray(value.recipients)) {
    throw new StateConflict("invalid review notice");
  }
  return value;
}

function checkedPending(value: ReviewNoticePending | null): ReviewNoticePending {
  if (value === null) return { format: "studio-review-notices-pending-v1", versions: [] };
  if (value.format !== "studio-review-notices-pending-v1" || !Array.isArray(value.versions) || value.versions.some((item) => !Number.isSafeInteger(item) || item < 1)) {
    throw new StateConflict("invalid review notice index");
  }
  return value;
}

/** Whether any version of the production still has an entry to send. The open-work clear reads it so the sweep keeps visiting. */
export async function hasPendingReviewNotices(reader: Pick<StateTransaction, "get">, address: StudioAddress): Promise<boolean> {
  return checkedPending(await reader.get<ReviewNoticePending>(pendingPath(address))).versions.length > 0;
}

/** The people a version names, other than the owner: each is mailed once. Sorted, so the record is the same wherever it is built. */
export function reviewNoticeRecipients(address: StudioAddress, eligible: Readonly<Partial<Record<string, readonly Principal[]>>>): readonly string[] {
  const ids = Object.values(eligible).flatMap((list) => (list ?? []).flatMap((person) => person.kind === "person" && person.accountId !== address.accountId ? [person.accountId] : []));
  return [...new Set(ids)].sort();
}

/**
 * One mail per version and person: the key Resend sees, and the key a test finds the mail by. Resend takes up to 256 characters
 * and keeps a key for 24 hours; a longer name is replaced by its digest rather than refused.
 */
export function reviewNoticeKey(address: StudioAddress, version: number, accountId: string): string {
  const key = `${address.productionId}:v${version}:${accountId}`;
  return key.length <= RESEND_KEY_LIMIT ? key : `sha256:${createHash("sha256").update(key).digest("hex")}`;
}

/**
 * Reads what the commit needs, before the version is written (a transaction reads before it writes). `create` then stages the
 * record, the pending index and the production's discovery entry beside the version. A version that names nobody writes nothing.
 */
export async function prepareReviewNotices(tx: StateTransaction, address: StudioAddress, nowMs: number, recipients: readonly string[]): Promise<{ create(version: number, stageId: CreativeStation): void }> {
  if (recipients.length === 0) return { create() { } };
  const [pending, markOpen] = await Promise.all([tx.get<ReviewNoticePending>(pendingPath(address)), prepareStudioOpenWork(tx, address, nowMs)]);
  const before = checkedPending(pending);
  return {
    create(version, stageId) {
      const record: ReviewNoticeRecord = {
        format: "studio-review-notice-v1", productionId: address.productionId, version, stageId,
        recipients: recipients.map((accountId) => ({ accountId, sentAtMs: null, failures: 0, dueAtMs: nowMs })),
      };
      const next: ReviewNoticePending = { format: "studio-review-notices-pending-v1", versions: [...before.versions, version] };
      assertStateMutationBudget([record, next, ...markOpen.documents]);
      tx.create(studioReviewNoticePath(address, version), record);
      if (pending === null) tx.create(pendingPath(address), next); else tx.set(pendingPath(address), next);
      markOpen();
    },
  };
}

/** What a sender is asked to deliver: one version's mail to one person. `key` is the idempotency key. */
export interface ReviewNoticeToSend {
  readonly address: StudioAddress;
  readonly stageId: CreativeStation;
  readonly version: StudioReviewVersion;
  readonly accountId: string;
  readonly key: string;
}

/** "sent": the mail was accepted. "skipped": there is nothing to send this person. A refusal throws. */
export type ReviewNoticeSender = (notice: ReviewNoticeToSend) => Promise<"sent" | "skipped">;

const SENDER_FIELD = "reviewNoticeSender";

/** A send that did not go. `reason` is a short name for the log (a vendor's error name), never an address or a key. */
export class ReviewNoticeRefused extends Error {
  constructor(readonly reason: string) {
    super(`review mail refused: ${reason}`);
    this.name = "ReviewNoticeRefused";
  }
}

/**
 * The runtime's media port with the per-recipient sender beside it. The port's own types are inputs to release pins, so the
 * sender rides on the object and is read back only by `reviewNoticeSenderOf`. A copy of the port made with a spread keeps it.
 */
export function withReviewNoticeSender<T extends object>(media: T, send: ReviewNoticeSender): T {
  return Object.defineProperty({ ...media }, SENDER_FIELD, { value: send, enumerable: true, writable: false, configurable: false });
}

/** The one place the sender is read off a runtime. Null when this process has no mail to send. */
export function reviewNoticeSenderOf(rt: { readonly media?: object | undefined }): ReviewNoticeSender | null {
  if (rt.media === undefined) return null;
  const send: unknown = Reflect.get(rt.media, SENDER_FIELD);
  return typeof send === "function" ? send as ReviewNoticeSender : null;
}

export interface ReviewNoticeRuntime {
  readonly db: StateDatabase;
  readonly clock?: (() => number) | undefined;
  /** Where a line about a notice goes: the production and version, never an address or a key. */
  readonly log?: ((line: string) => void) | undefined;
}

export interface ReviewNoticeOutcome {
  readonly sent: number;
  readonly skipped: number;
  readonly failed: number;
  readonly refused: number;
}

const CLAIM_ATTEMPTS = 4;

type Claim = { readonly stageId: CreativeStation; readonly dueAtMs: number };

/** Takes one entry for the caller, or says nobody can: it is closed, not due, or another deliverer has it. */
async function claimEntry(db: StateDatabase, address: StudioAddress, version: number, accountId: string, now: number): Promise<Claim | null> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await db.transaction(async (tx) => {
        const record = checkedRecord(await tx.get<ReviewNoticeRecord>(studioReviewNoticePath(address, version)), address, version);
        const entry = record?.recipients.find((item) => item.accountId === accountId);
        if (record === null || entry === undefined || closed(entry) || entry.dueAtMs > now) return null;
        const dueAtMs = now + REVIEW_NOTICE_CLAIM_MS;
        tx.set(studioReviewNoticePath(address, version), { ...record, recipients: record.recipients.map((item) => item === entry ? { ...entry, dueAtMs } : item) });
        return { stageId: record.stageId, dueAtMs };
      });
    } catch (error) {
      if (!(error instanceof StateConflict) || attempt + 1 >= CLAIM_ATTEMPTS) throw error;
    }
  }
}

/**
 * Rewrites one entry if it is still the one the caller saw, and drops the version from the pending index with the entry that
 * closes it. `change` returns the entry to write, or null to leave it: the mark and the failure are both compare-and-set.
 */
async function writeEntry(db: StateDatabase, address: StudioAddress, version: number, accountId: string, change: (entry: ReviewNoticeEntry) => ReviewNoticeEntry | null): Promise<ReviewNoticeEntry | null> {
  return db.transaction(async (tx) => {
    const [stored, pending] = await Promise.all([tx.get<ReviewNoticeRecord>(studioReviewNoticePath(address, version)), tx.get<ReviewNoticePending>(pendingPath(address))]);
    const record = checkedRecord(stored, address, version);
    const entry = record?.recipients.find((item) => item.accountId === accountId);
    if (record === null || entry === undefined) return null;
    const next = change(entry);
    if (next === null) return null;
    const recipients = record.recipients.map((item) => item === entry ? next : item);
    tx.set(studioReviewNoticePath(address, version), { ...record, recipients });
    if (recipients.every(closed)) {
      const versions = checkedPending(pending).versions.filter((item) => item !== version);
      if (versions.length === 0) tx.delete(pendingPath(address)); else tx.set(pendingPath(address), { format: "studio-review-notices-pending-v1", versions });
    }
    return next;
  });
}

/**
 * Sends every entry that is unsent and due, for one version or for every pending version of the production. Safe to run from
 * two places at once: an entry is claimed before it is sent and marked by compare-and-set, so a second deliverer finds it taken
 * or closed. A refused send is counted and backed off, and the entry is closed as refused after `REVIEW_NOTICE_MAX_FAILURES`.
 * It does not throw for a refusal; it throws for state it cannot read or write.
 */
export async function deliverReviewNotices(rt: ReviewNoticeRuntime, address: StudioAddress, send: ReviewNoticeSender, only?: number): Promise<ReviewNoticeOutcome> {
  const clock = rt.clock ?? Date.now;
  const log = rt.log ?? ((line: string) => console.log(line));
  const tally = { sent: 0, skipped: 0, failed: 0, refused: 0 };
  const versions = only !== undefined ? [only] : checkedPending(await rt.db.get<ReviewNoticePending>(pendingPath(address))).versions;
  for (const number of versions) {
    const record = checkedRecord(await rt.db.get<ReviewNoticeRecord>(studioReviewNoticePath(address, number)), address, number);
    if (record === null) continue;
    let version: StudioReviewVersion | null = null;
    for (const { accountId } of record.recipients) {
      const claim = await claimEntry(rt.db, address, number, accountId, clock());
      if (claim === null) continue;
      version ??= (await readStudioReviewVersion(rt.db, address, number))?.version ?? null;
      if (version === null) throw new StateConflict("review notice names a version that is not there");
      let outcome: "sent" | "skipped";
      try {
        outcome = await send({ address, stageId: claim.stageId, version, accountId, key: reviewNoticeKey(address, number, accountId) });
      } catch (error) {
        const now = clock();
        const failed = await writeEntry(rt.db, address, number, accountId, (entry) => {
          if (closed(entry) || entry.dueAtMs !== claim.dueAtMs) return null;
          const failures = entry.failures + 1;
          return failures >= REVIEW_NOTICE_MAX_FAILURES
            ? { ...entry, failures, refusedAtMs: now }
            : { ...entry, failures, dueAtMs: now + studioJournalBackoffMs(entry.failures) };
        });
        if (failed === null) continue;
        const reason = error instanceof ReviewNoticeRefused ? error.reason : error instanceof Error ? error.name : "unknown";
        if (failed.refusedAtMs !== undefined) {
          tally.refused++;
          log(JSON.stringify({ event: "review_notice_refused", productionId: address.productionId, version: number, failures: failed.failures, reason }));
        } else {
          tally.failed++;
          log(JSON.stringify({ event: "review_notice_retry", productionId: address.productionId, version: number, failures: failed.failures, reason }));
        }
        continue;
      }
      // The mail is out whoever holds the entry now, so the mark ignores the claim: the first mark wins and a later one finds it closed.
      const now = clock();
      const marked = await writeEntry(rt.db, address, number, accountId, (entry) => closed(entry) ? null : outcome === "sent" ? { ...entry, sentAtMs: now } : { ...entry, skippedAtMs: now });
      if (marked !== null) tally[outcome]++;
    }
  }
  return tally;
}
