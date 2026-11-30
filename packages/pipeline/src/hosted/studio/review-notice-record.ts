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
/** How long Resend keeps an idempotency key (its documentation says 24 hours): a retry within this time of the first request reuses the key. */
export const REVIEW_NOTICE_KEY_WINDOW_MS = 24 * 3_600_000;
/** The keys a notice may use (`...`, `...:r2`, `...:r3`): an outcome still unknown after the last window is recorded, not sent again. */
export const REVIEW_NOTICE_MAX_KEY_REVS = 3;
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
  /** Requests started for this person, counted by the claim before each one goes out. */
  readonly attempts?: number;
  /** The key window the latest request belongs to: when its first request started, under which key revision. */
  readonly window?: { readonly startedAtMs: number; readonly rev: number };
  /** A request in the window may have been accepted: it was claimed and has no definite answer. */
  readonly uncertain?: boolean;
  /** Closed without a message: the person has the owner's address or no account. */
  readonly skippedAtMs?: number;
  /** Closed after the last allowed refusal. */
  readonly refusedAtMs?: number;
  /** Closed with no message: the review no longer waits on this person (replaced, decided, withdrawn) or the production was archived. */
  readonly obsoleteAtMs?: number;
  /** Closed with no further request: the outcome of the last request is still unknown after the last key window. */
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
  if (value.format !== "studio-review-notices-pending-v1" || !Array.isArray(value.versions) || value.versions.some((item) => !Number.isSafeInteger(item) || item < 1)) {
    throw new StateConflict("invalid review notice index");
  }
  return value;
}

/** Whether any version of the production still has an entry to send. The open-work clear reads it so the sweep keeps visiting. */
export async function hasPendingReviewNotices(reader: Pick<StateTransaction, "get">, address: StudioAddress): Promise<boolean> {
  return checkedReviewNoticePending(await reader.get<ReviewNoticePending>(studioReviewNoticePendingPath(address))).versions.length > 0;
}

/** The people a version names, other than the owner: each is mailed once. Sorted, so the record is the same wherever it is built. */
export function reviewNoticeRecipients(address: StudioAddress, eligible: Readonly<Partial<Record<string, readonly Principal[]>>>): readonly string[] {
  const ids = Object.values(eligible).flatMap((list) => (list ?? []).flatMap((person) => person.kind === "person" && person.accountId !== address.accountId ? [person.accountId] : []));
  return [...new Set(ids)].sort();
}

/**
 * The key Resend sees for one version, person and key revision, and the key a test finds the mail by. Resend takes up to 256
 * characters and keeps a key for 24 hours; a longer name is replaced by its digest rather than refused. Revision 1 is the bare
 * key; a later revision (the 24 hours ran out with the outcome unknown) ends in `:r2`, `:r3`.
 */
export function reviewNoticeKey(address: StudioAddress, version: number, accountId: string, rev = 1): string {
  const key = `${address.productionId}:v${version}:${accountId}${rev === 1 ? "" : `:r${rev}`}`;
  return key.length <= RESEND_KEY_LIMIT ? key : `sha256:${createHash("sha256").update(key).digest("hex")}`;
}

/**
 * Reads what the commit needs, before the version is written (a transaction reads before it writes). `create` then stages the
 * record, the pending index and the production's discovery entry beside the version. A version that names nobody writes nothing.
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
      const next: ReviewNoticePending = { format: "studio-review-notices-pending-v1", versions: [...before.versions, version] };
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
 * Archive closes every unsent entry (nobody is asked to review an archived production) and drops the pending index in the
 * archiving transaction. Reads first; `write` stages the writes. `any` says whether a pending index existed.
 */
export async function prepareCancelReviewNotices(tx: StateTransaction, address: StudioAddress, nowMs: number): Promise<{ readonly any: boolean; readonly documents: readonly unknown[]; write(): void }> {
  const pending = checkedReviewNoticePending(await tx.get<ReviewNoticePending>(studioReviewNoticePendingPath(address)));
  if (pending.versions.length === 0) return { any: false, documents: [], write() { } };
  const records = await Promise.all(pending.versions.map(async (version) => checkedReviewNotice(await tx.get<ReviewNoticeRecord>(studioReviewNoticePath(address, version)), address, version)));
  const changed = records.flatMap((record) => record === null || record.recipients.every(reviewNoticeClosed) ? [] : [{
    path: studioReviewNoticePath(address, record.version),
    value: { ...record, recipients: record.recipients.map((entry): ReviewNoticeEntry => reviewNoticeClosed(entry) ? entry : { ...entry, obsoleteAtMs: nowMs }) } satisfies ReviewNoticeRecord,
  }]);
  const documents = changed.map((item) => item.value);
  assertStateMutationBudget(documents);
  return {
    any: true, documents,
    write() {
      for (const item of changed) tx.set(item.path, item.value);
      tx.delete(studioReviewNoticePendingPath(address));
    },
  };
}
