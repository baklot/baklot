import { createHash } from "node:crypto";
import type { CreativeStation, Principal } from "../../../../core/src/studio/common.ts";
import { hostedProductionPath, StateConflict, type StateDatabase, type StateTransaction } from "../production-state.ts";
import { assertStateMutationBudget } from "../state-values.ts";
import type { StudioAddress } from "./controller-core.ts";
import { prepareStudioOpenWork } from "./open-work-index.ts";

/**
 * The "a review is open" mail as a record that commits with the review version it announces: the storage half of
 * `review-notices.ts`, which sends from it. It stands apart so the review module can write it in the version's own transaction.
 * One entry per person the version names, fixed at that commit.
 */

/** A refused send is tried again after the act journal's backoff, and stops after this many refusals that will not succeed as they stand. */
export const REVIEW_NOTICE_MAX_FAILURES = 6;
/** How long a claimed entry belongs to its claimant. A claimant that dies leaves the entry due again after this. */
export const REVIEW_NOTICE_CLAIM_MS = 120_000;
/** How long Resend keeps an idempotency key (its documentation says 24 hours), counted from the request it accepted. */
export const REVIEW_NOTICE_KEY_LIFE_MS = 24 * 3_600_000;
/**
 * How long after its first request goes on the wire a notice may be retried: an hour inside the key's life. A request the
 * provider accepted was accepted at or after that first request, so every retry that starts inside this limit reuses a key the
 * provider still holds, and a reviewer cannot get two mails for one notice. The hour is the margin: the permit's end is relative
 * (the clock is read once to compute it and once to arm it), so a request can run a few seconds past a cutoff, and a few
 * seconds of drift cannot reach the provider's 24 hours or produce a second mail. A request must still not START after the
 * limit, and the sender asks that as the last thing before it calls the provider.
 */
export const REVIEW_NOTICE_RETRY_LIMIT_MS = 23 * 3_600_000;
const RESEND_KEY_LIMIT = 256;

export interface ReviewNoticeEntry {
  readonly accountId: string;
  readonly sentAtMs: number | null;
  /** Sends that did not go, of any kind: sets the backoff. */
  readonly failures: number;
  /** Refusals that will not succeed as they stand: the cap counts these only. */
  readonly refusals?: number;
  /** When the entry may next be claimed: the commit time, a claim's end, or the end of a backoff. */
  readonly dueAtMs: number;
  /** Requests authorized to go on the wire, counted by the transaction that authorizes each one. */
  readonly attempts?: number;
  /** When the first request was authorized to go on the wire: the retry limit counts from it. Never moves. */
  readonly firstWireAtMs?: number;
  /**
   * Some request's answer is unknown: it may have been accepted. The transaction that authorizes a request sets it, since that
   * request's answer is not yet known. A definite answer to that request (a refusal, or a request that never opened) puts back
   * what it was before, so an unknown answer from an earlier request is never forgotten by a later refusal.
   */
  readonly uncertain?: boolean;
  /** Closed without a message: the person has the owner's address or no account. */
  readonly skippedAtMs?: number;
  /** Closed with no message: every request was answered with a refusal, and the retry limit or the cap came. */
  readonly refusedAtMs?: number;
  /** Closed with no message: the review no longer waits on this person (replaced, decided, withdrawn, not current) or the production was archived. */
  readonly obsoleteAtMs?: number;
  /** Closed with no further request: a request's answer was never known and the retry limit came. The mail may have been sent. */
  readonly unresolvedAtMs?: number;
}

export interface ReviewNoticeRecord {
  readonly format: "studio-review-notice-v1";
  readonly productionId: string;
  readonly version: number;
  readonly stageId: CreativeStation;
  readonly recipients: readonly ReviewNoticeEntry[];
}

export interface ReviewNoticePending {
  readonly format: "studio-review-notices-pending-v1";
  readonly versions: readonly number[];
  /**
   * Archive's one write: every version up to `throughVersion` is cancelled at `atMs`. The deliverer honours it and retires each
   * record as it reaches it, so cancelling costs one document however many notices were owed. Later versions are not covered.
   */
  readonly cancelled?: { readonly throughVersion: number; readonly atMs: number };
}

export function studioReviewNoticePath(address: StudioAddress, version: number): string {
  return `${hostedProductionPath(address.accountId, address.productionId)}/studioWork/reviewNotice-${version}`;
}

export function studioReviewNoticePendingPath(address: StudioAddress): string {
  return `${hostedProductionPath(address.accountId, address.productionId)}/studioWork/reviewNotices`;
}

export const reviewNoticeClosed = (entry: ReviewNoticeEntry): boolean =>
  entry.sentAtMs !== null || entry.skippedAtMs !== undefined || entry.refusedAtMs !== undefined || entry.obsoleteAtMs !== undefined || entry.unresolvedAtMs !== undefined;

export function checkedReviewNotice(value: ReviewNoticeRecord | null, address: StudioAddress, version: number): ReviewNoticeRecord | null {
  if (value === null) return null;
  if (value.format !== "studio-review-notice-v1" || value.productionId !== address.productionId || value.version !== version || !Array.isArray(value.recipients)) {
    throw new StateConflict("invalid review notice");
  }
  return value;
}

export function checkedReviewNoticePending(value: ReviewNoticePending | null): ReviewNoticePending {
  if (value === null) return { format: "studio-review-notices-pending-v1", versions: [] };
  if (value.format !== "studio-review-notices-pending-v1" || !Array.isArray(value.versions) || value.versions.some((item) => !Number.isSafeInteger(item) || item < 1)
    || (value.cancelled !== undefined && (!Number.isSafeInteger(value.cancelled.throughVersion) || !Number.isSafeInteger(value.cancelled.atMs)))) {
    throw new StateConflict("invalid review notice index");
  }
  return value;
}

/** The index with its pending versions replaced, keeping Archive's cutoff for the versions it still covers. */
export function reviewNoticePendingWith(pending: ReviewNoticePending, versions: readonly number[]): ReviewNoticePending {
  const cancelled = pending.cancelled !== undefined && versions.some((item) => item <= pending.cancelled!.throughVersion) ? pending.cancelled : undefined;
  return { format: "studio-review-notices-pending-v1", versions, ...(cancelled === undefined ? {} : { cancelled }) };
}

/** Whether a version is cancelled by the index's cutoff: Archive closed it without a message. */
export const reviewNoticeCancelled = (pending: ReviewNoticePending, version: number): boolean =>
  pending.cancelled !== undefined && version <= pending.cancelled.throughVersion;

/** Whether any version of the production still has an entry to send. A version Archive cancelled does not count. The open-work clear reads it so the sweep keeps visiting. */
export async function hasPendingReviewNotices(reader: Pick<StateTransaction, "get">, address: StudioAddress): Promise<boolean> {
  const pending = checkedReviewNoticePending(await reader.get<ReviewNoticePending>(studioReviewNoticePendingPath(address)));
  return pending.versions.some((version) => !reviewNoticeCancelled(pending, version));
}

/** The people a version names, other than the owner: each is mailed once. Sorted, so the record is the same wherever it is built. */
export function reviewNoticeRecipients(address: StudioAddress, eligible: Readonly<Partial<Record<string, readonly Principal[]>>>): readonly string[] {
  const ids = Object.values(eligible).flatMap((list) => (list ?? []).flatMap((person) => person.kind === "person" && person.accountId !== address.accountId ? [person.accountId] : []));
  return [...new Set(ids)].sort();
}

/**
 * The key Resend sees for one version and person, and the key a test finds the mail by. One key serves the notice for its whole
 * life. Resend takes up to 256 characters and keeps a key for 24 hours; a longer name is replaced by its digest rather than refused.
 */
export function reviewNoticeKey(address: StudioAddress, version: number, accountId: string): string {
  const key = `${address.productionId}:v${version}:${accountId}`;
  return key.length <= RESEND_KEY_LIMIT ? key : `sha256:${createHash("sha256").update(key).digest("hex")}`;
}

/**
 * Reads what the commit needs, before the version is written (a transaction reads before it writes). `create` then stages the
 * record, the pending index and the production's discovery entry beside the version. A version that names nobody writes nothing.
 *
 * Known limit: the discovery entry is the only production-wide pointer to an owed notice, and a revision that does not know
 * notices (47227e58e) prunes an entry that holds nothing else. During a deploy the new `studio-work` job runs before the new web
 * revision serves, so a notice committed in that window by the job, with the old sweep still running, can lose its pointer and end
 * with no mail and no event. The round is still open on the stage page. No staged pruner and no second index in this change.
 */
export async function prepareReviewNotices(tx: StateTransaction, address: StudioAddress, nowMs: number, recipients: readonly string[]): Promise<{ create(version: number, stageId: CreativeStation): void }> {
  if (recipients.length === 0) return { create() { } };
  const [pending, markOpen] = await Promise.all([tx.get<ReviewNoticePending>(studioReviewNoticePendingPath(address)), prepareStudioOpenWork(tx, address, nowMs)]);
  const before = checkedReviewNoticePending(pending);
  return {
    create(version, stageId) {
      const record: ReviewNoticeRecord = {
        format: "studio-review-notice-v1", productionId: address.productionId, version, stageId,
        recipients: recipients.map((accountId) => ({ accountId, sentAtMs: null, failures: 0, dueAtMs: nowMs })),
      };
      const next = reviewNoticePendingWith({ ...before, versions: [...before.versions, version] }, [...before.versions, version]);
      assertStateMutationBudget([record, next, ...markOpen.documents]);
      tx.create(studioReviewNoticePath(address, version), record);
      if (pending === null) tx.create(studioReviewNoticePendingPath(address), next); else tx.set(studioReviewNoticePendingPath(address), next);
      markOpen();
    },
  };
}

/** The number of the version a transaction body returned for this stage and production, or null when the body returned something else. */
function openedVersionNumber(value: unknown, address: StudioAddress, stage: string): number | null {
  if (value === null || typeof value !== "object" || !("version" in value) || typeof value.version !== "number" || !Number.isSafeInteger(value.version) || value.version < 1) return null;
  return "stage" in value && value.stage === stage && "productionId" in value && value.productionId === address.productionId ? value.version : null;
}

/**
 * The database an opener of a production's review runs against, so the version commits with its notice record: the reads the
 * record needs come before the opener's writes, and the record, the pending index and the discovery entry are written in the same
 * transaction as the version, whatever the opener does first. The opener may run transactions of its own that only read; only the
 * one that returns the version for `stage` writes the record. Every opening of a production's review (`openStudioRound`, and the
 * greenlight's board and plan) runs under this, so none commits without it. `notice` is the station the mail links to.
 */
export function withReviewNoticeRecord(db: StateDatabase, address: StudioAddress, options: { readonly stage: string; readonly notice: CreativeStation; readonly eligible: Readonly<Partial<Record<string, readonly Principal[]>>>; readonly now: () => number }): StateDatabase {
  const recipients = reviewNoticeRecipients(address, options.eligible);
  return {
    get: db.get.bind(db), listActions: db.listActions.bind(db),
    transaction: (body) => db.transaction(async (tx) => {
      const notices = await prepareReviewNotices(tx, address, options.now(), recipients);
      const result = await body(tx);
      const number = openedVersionNumber(result, address, options.stage);
      if (number !== null) notices.create(number, options.notice);
      return result;
    }),
  };
}

/**
 * Archive cancels every unsent notice with one write: a cutoff on the pending index, which the deliverer honours, retiring each
 * record as it reaches it. Nobody is asked to review an archived production. Reads first; `write` stages the one write. `any`
 * says whether any version was owed.
 */
export async function prepareCancelReviewNotices(tx: StateTransaction, address: StudioAddress, nowMs: number): Promise<{ readonly any: boolean; readonly documents: readonly unknown[]; write(): void }> {
  const pending = checkedReviewNoticePending(await tx.get<ReviewNoticePending>(studioReviewNoticePendingPath(address)));
  const owed = pending.versions.filter((version) => !reviewNoticeCancelled(pending, version));
  if (owed.length === 0) return { any: false, documents: [], write() { } };
  const next: ReviewNoticePending = { ...pending, cancelled: { throughVersion: Math.max(...pending.versions), atMs: nowMs } };
  assertStateMutationBudget([next]);
  return { any: true, documents: [next], write() { tx.set(studioReviewNoticePendingPath(address), next); } };
}
