import type { CreativeStation } from "../../../../core/src/studio/common.ts";
import type { StudioReviewVersion } from "../../../../core/src/studio/review.ts";
import type { StudioPolicySnapshot } from "../../../../core/src/studio/policy.ts";
import { StateConflict, type StateDatabase, type StateTransaction } from "../production-state.ts";
import { studioSubjectKey } from "./contract.ts";
import type { StudioAddress } from "./controller-core.ts";
import { studioJournalBackoffMs } from "./journal-backoff.ts";
import { readStudioPolicy } from "./production.ts";
import {
  checkedReviewNotice, checkedReviewNoticePending, REVIEW_NOTICE_CLAIM_MS, REVIEW_NOTICE_KEY_WINDOW_MS, REVIEW_NOTICE_MAX_FAILURES, REVIEW_NOTICE_MAX_KEY_REVS, reviewNoticeClosed, reviewNoticeKey,
  studioReviewNoticePath, studioReviewNoticePendingPath, type ReviewNoticeEntry, type ReviewNoticePending, type ReviewNoticeRecord,
} from "./review-notice-record.ts";
import { loadStudioReviewState, studioEligibility, type StudioReviewState } from "./review.ts";
import { assertStudioWorkActive, readStudioWorkFence, StudioWorkStopped } from "./resume-hold.ts";
import { armStudioSendPermit } from "./send-permit.ts";

export * from "./review-notice-record.ts";

/**
 * Sends the "a review is open" mail from the record that committed with the version (`review-notice-record.ts`).
 *
 * What it guarantees, and no more:
 * - Never two mails for one version and person inside 24 hours. The first request of a window is recorded on the entry, by the
 *   claim, before it goes out; every retry inside 24 hours of that first request reuses the same Resend idempotency key, so
 *   Resend answers with the first result and sends nothing.
 * - Never zero while the review still waits on that person. An outcome still unknown once the window has closed is sent once more
 *   under a new key (`:r2`, then `:r3`), and only when the version still has work for that person; each is counted. An outcome
 *   still unknown after the third window is recorded as unresolved and stops.
 * - After an outage longer than a key's life, a person can get a second mail for a review that is still open.
 * It does not claim exactly-once delivery.
 */

/** The time a permit lets one mail request run: the request is aborted at its end, below the claim's lease. */
export const REVIEW_NOTICE_SEND_TTL_MS = 60_000;

/** What a sender is asked to deliver: one version's mail to one person. `key` is the idempotency key; `signal` ends the request. */
export interface ReviewNoticeToSend {
  readonly address: StudioAddress;
  readonly stageId: CreativeStation;
  readonly version: StudioReviewVersion;
  readonly accountId: string;
  readonly key: string;
  readonly signal: AbortSignal;
}

/** "sent": the mail was accepted. "skipped": this person is owed no message. A refusal throws. */
export type ReviewNoticeSender = (notice: ReviewNoticeToSend) => Promise<"sent" | "skipped">;

const SENDER_FIELD = "reviewNoticeSender";

/**
 * What the provider said when a send did not go: "refused" (a request that will not succeed as it stands: counts toward the
 * cap), "retry" (nothing was sent and the provider asked to wait: no cap), or "unknown" (no answer was had: the mail may have been
 * accepted). `reason` is a short name for the log (a vendor's error name), never an address or a key.
 */
export class ReviewNoticeRefused extends Error {
  constructor(readonly reason: string, readonly answer: "refused" | "retry" | "unknown" = "refused") {
    super(`review mail ${answer === "unknown" ? "outcome unknown" : "refused"}: ${reason}`);
    this.name = "ReviewNoticeRefused";
  }
}

/**
 * The runtime's media port with the per-recipient sender beside it. The port's own types are inputs to release pins, so the
 * sender rides on the object and is read back only by `reviewNoticeSenderOf`. A copy of the port made with a spread keeps it.
 * A process with no mail credentials installs none.
 */
export function withReviewNoticeSender<T extends object>(media: T, send: ReviewNoticeSender): T {
  return Object.defineProperty({ ...media }, SENDER_FIELD, { value: send, enumerable: true, writable: false, configurable: false });
}

/** The one place the sender is read off a runtime. Null when this process has no mail to send: it leaves every notice owed. */
export function reviewNoticeSenderOf(rt: { readonly media?: object | undefined }): ReviewNoticeSender | null {
  if (rt.media === undefined) return null;
  const send: unknown = Reflect.get(rt.media, SENDER_FIELD);
  return typeof send === "function" ? send as ReviewNoticeSender : null;
}

export interface ReviewNoticeRuntime {
  readonly db: StateDatabase;
  readonly clock?: (() => number) | undefined;
  readonly maxClockSkewMs: number;
  /** How long one request may run, below the claim's lease. Default `REVIEW_NOTICE_SEND_TTL_MS`; a test shortens it. */
  readonly sendTtlMs?: number;
  /** Where a line about a notice goes: the production and version, never an address or a key. */
  readonly log?: ((line: string) => void) | undefined;
}

export interface ReviewNoticeDelivery {
  /** Deliver this version only. Absent: every pending version of the production. */
  readonly only?: number;
  /** The work epoch the caller began under. Absent: the epoch now in force. A send under another epoch is stopped. */
  readonly epoch?: string | null;
  /** No new request starts at or after this time. */
  readonly untilMs?: number;
}

export interface ReviewNoticeOutcome {
  readonly sent: number;
  readonly skipped: number;
  readonly failed: number;
  readonly refused: number;
  readonly obsolete: number;
  readonly unresolved: number;
}

const CLAIM_ATTEMPTS = 4;

type Standing = "needed" | "replaced" | "decided" | "withdrawn";

/**
 * Whether a version still has work for one person: it is current for a subject nobody has decided, the person has not decided
 * it, and the live policy still names them. A person who decided, a round that was replaced or decided, and a person withdrawn
 * are not asked.
 */
export function reviewNoticeStanding(state: StudioReviewState, policy: StudioPolicySnapshot, ownerAccountId: string, number: number, accountId: string): Standing {
  const record = state.versions.find((item) => item.version.version === number);
  if (record === undefined) return "replaced";
  const version = record.version;
  const subjects = version.round === undefined ? [version.subject] : version.round.items.map((item) => ({ kind: "shot" as const, shotId: item.shotId }));
  const live = subjects.filter((subject) => state.head?.current[studioSubjectKey(version.stage, subject)] === number);
  if (live.length === 0) return "replaced";
  const decided = new Set(record.decisions.map((decision) => studioSubjectKey(version.stage, decision.subject)));
  if (live.every((subject) => decided.has(studioSubjectKey(version.stage, subject)))) return "decided";
  if (record.decisions.some((decision) => decision.actor.kind === "person" && decision.actor.accountId === accountId)) return "decided";
  if (studioEligibility(policy, { kind: "person", accountId }, version.stage, ownerAccountId) === null) return "withdrawn";
  return "needed";
}

interface Claim {
  readonly stageId: CreativeStation;
  readonly dueAtMs: number;
  readonly rev: number;
  /** The entry's `uncertain` before this claim, restored when no request went out. */
  readonly priorUncertain: boolean;
}

type Claimed = { readonly claim: Claim } | { readonly closed: "unresolved" } | null;

/** Writes one record and drops the version from the pending index with the entry that closes it. Reads of both come before this. */
function stageRecord(tx: StateTransaction, address: StudioAddress, record: ReviewNoticeRecord, pending: ReturnType<typeof checkedReviewNoticePending>): void {
  tx.set(studioReviewNoticePath(address, record.version), record);
  if (!record.recipients.every(reviewNoticeClosed)) return;
  const versions = pending.versions.filter((item) => item !== record.version);
  if (versions.length === 0) tx.delete(studioReviewNoticePendingPath(address));
  else tx.set(studioReviewNoticePendingPath(address), { format: "studio-review-notices-pending-v1", versions });
}

/**
 * Takes one entry for the caller, or says nobody can: it is closed, not due, or another deliverer has it. The claim records the
 * request before it goes out: the attempt count, the window's first request and the revision of its key. It is made under the
 * work epoch, so a Pause or Archive that committed first stops it.
 */
async function claimEntry(db: StateDatabase, address: StudioAddress, version: number, accountId: string, now: number, epoch: string | null): Promise<Claimed> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await db.transaction(async (tx) => {
        await assertStudioWorkActive(tx, address, epoch);
        const [stored, storedPending] = await Promise.all([tx.get<ReviewNoticeRecord>(studioReviewNoticePath(address, version)), tx.get<ReviewNoticePending>(studioReviewNoticePendingPath(address))]);
        const record = checkedReviewNotice(stored, address, version);
        const entry = record?.recipients.find((item) => item.accountId === accountId);
        if (record === null || entry === undefined || reviewNoticeClosed(entry) || entry.dueAtMs > now) return null;
        const pending = checkedReviewNoticePending(storedPending);
        const change = (next: ReviewNoticeEntry) => ({ ...record, recipients: record.recipients.map((item) => item === entry ? next : item) });
        let window = entry.window ?? { startedAtMs: now, rev: 1 };
        if (entry.window !== undefined && now - entry.window.startedAtMs >= REVIEW_NOTICE_KEY_WINDOW_MS) {
          // The key's 24 hours are over. A request that may have been accepted is sent once more only under a new key.
          if (entry.uncertain === true && window.rev >= REVIEW_NOTICE_MAX_KEY_REVS) {
            stageRecord(tx, address, change({ ...entry, unresolvedAtMs: now }), pending);
            return { closed: "unresolved" as const };
          }
          window = { startedAtMs: now, rev: entry.uncertain === true ? window.rev + 1 : window.rev };
        }
        const dueAtMs = now + REVIEW_NOTICE_CLAIM_MS;
        stageRecord(tx, address, change({ ...entry, window, attempts: (entry.attempts ?? 0) + 1, uncertain: true, dueAtMs }), pending);
        return { claim: { stageId: record.stageId, dueAtMs, rev: window.rev, priorUncertain: entry.uncertain === true } };
      });
    } catch (error) {
      if (!(error instanceof StateConflict) || error instanceof StudioWorkStopped || attempt + 1 >= CLAIM_ATTEMPTS) throw error;
    }
  }
}

/**
 * Rewrites one entry if the caller's change accepts it, and drops the version from the pending index with the entry that closes
 * it. `change` returns the entry to write, or null to leave it: every write is a compare-and-set on what the caller saw.
 */
async function writeEntry(db: StateDatabase, address: StudioAddress, version: number, accountId: string, change: (entry: ReviewNoticeEntry) => ReviewNoticeEntry | null): Promise<ReviewNoticeEntry | null> {
  return db.transaction(async (tx) => {
    const [stored, storedPending] = await Promise.all([tx.get<ReviewNoticeRecord>(studioReviewNoticePath(address, version)), tx.get<ReviewNoticePending>(studioReviewNoticePendingPath(address))]);
    const record = checkedReviewNotice(stored, address, version);
    const entry = record?.recipients.find((item) => item.accountId === accountId);
    if (record === null || entry === undefined) return null;
    const next = change(entry);
    if (next === null) return null;
    stageRecord(tx, address, { ...record, recipients: record.recipients.map((item) => item === entry ? next : item) }, checkedReviewNoticePending(storedPending));
    return next;
  });
}

/** The claim is still the caller's: the entry is open and carries this claim's lease. Read-only, for the send permit's guard. */
async function assertStillClaimed(tx: StateTransaction, address: StudioAddress, version: number, accountId: string, claim: Claim): Promise<void> {
  const record = checkedReviewNotice(await tx.get<ReviewNoticeRecord>(studioReviewNoticePath(address, version)), address, version);
  const entry = record?.recipients.find((item) => item.accountId === accountId);
  if (entry === undefined || reviewNoticeClosed(entry) || entry.dueAtMs !== claim.dueAtMs) throw new StateConflict("review notice claim lost");
}

/**
 * Sends every entry that is unsent and due, for one version or for every pending version of the production. Safe to run from
 * two places at once: an entry is claimed before it is sent and marked by compare-and-set, so a second deliverer finds it taken
 * or closed. Before each request the version is checked to still have work for that person (else the entry closes as obsolete),
 * and a send permit under the caller's work epoch authorizes the wire: a Pause or Archive that commits first stops it, and one
 * that finds the permit live waits for it. No request starts after `untilMs`, and none runs past the permit's end.
 * It does not throw for a refusal; it throws for state it cannot read or write, and for a stopped work epoch.
 */
export async function deliverReviewNotices(rt: ReviewNoticeRuntime, address: StudioAddress, send: ReviewNoticeSender, options: ReviewNoticeDelivery = {}): Promise<ReviewNoticeOutcome> {
  const clock = rt.clock ?? Date.now;
  const log = rt.log ?? ((line: string) => console.log(line));
  const tally = { sent: 0, skipped: 0, failed: 0, refused: 0, obsolete: 0, unresolved: 0 };
  const epoch = options.epoch !== undefined ? options.epoch : (await readStudioWorkFence(rt.db, address)).epoch;
  const versions = options.only !== undefined ? [options.only] : checkedReviewNoticePending(await rt.db.get<ReviewNoticePending>(studioReviewNoticePendingPath(address))).versions;
  for (const number of versions) {
    const record = checkedReviewNotice(await rt.db.get<ReviewNoticeRecord>(studioReviewNoticePath(address, number)), address, number);
    if (record === null) continue;
    for (const { accountId } of record.recipients) {
      if (options.untilMs !== undefined && clock() >= options.untilMs) return tally;
      const entry = (await rt.db.get<ReviewNoticeRecord>(studioReviewNoticePath(address, number)))?.recipients.find((item) => item.accountId === accountId);
      if (entry === undefined || reviewNoticeClosed(entry) || entry.dueAtMs > clock()) continue;
      const standing = reviewNoticeStanding(await loadStudioReviewState(rt.db, address), await readStudioPolicy(rt.db, address), address.accountId, number, accountId);
      if (standing !== "needed") {
        const closedEntry = await writeEntry(rt.db, address, number, accountId, (current) => reviewNoticeClosed(current) ? null : { ...current, obsoleteAtMs: clock() });
        if (closedEntry !== null) {
          tally.obsolete++;
          log(JSON.stringify({ event: "review_notice_obsolete", productionId: address.productionId, version: number, why: standing }));
        }
        continue;
      }
      const claimed = await claimEntry(rt.db, address, number, accountId, clock(), epoch);
      if (claimed === null) continue;
      if ("closed" in claimed) {
        tally.unresolved++;
        log(JSON.stringify({ event: "review_notice_unresolved", productionId: address.productionId, version: number }));
        continue;
      }
      const { claim } = claimed;
      const version = (await loadStudioReviewState(rt.db, address)).versions.find((item) => item.version.version === number)?.version;
      if (version === undefined) throw new StateConflict("review notice names a version that is not there");
      const releaseClaim = () => writeEntry(rt.db, address, number, accountId, (current) => reviewNoticeClosed(current) || current.dueAtMs !== claim.dueAtMs ? null : { ...current, uncertain: claim.priorUncertain });
      let permit: Awaited<ReturnType<typeof armStudioSendPermit>>;
      try {
        permit = await armStudioSendPermit({ db: rt.db, clock, maxClockSkewMs: rt.maxClockSkewMs }, address, {
          kind: "mail", subject: { version: number, accountId, rev: claim.rev }, expectedEpoch: epoch, ttlMs: rt.sendTtlMs ?? REVIEW_NOTICE_SEND_TTL_MS,
          guard: (tx) => assertStillClaimed(tx, address, number, accountId, claim),
        });
        await permit.authorize();
      } catch (error) {
        // No request went out: the entry is as it was before the claim, left to its lease.
        await releaseClaim();
        if (error instanceof StudioWorkStopped || !(error instanceof StateConflict)) throw error;
        continue;
      }
      let outcome: "sent" | "skipped" | null = null;
      let failure: unknown = null;
      let signalled = false;
      try {
        const signal = permit.signal();
        signalled = true;
        outcome = await send({ address, stageId: claim.stageId, version, accountId, key: reviewNoticeKey(address, number, accountId, claim.rev), signal });
      } catch (error) {
        failure = error ?? new Error("unknown");
      } finally {
        if (signalled) await permit.complete().catch(() => undefined);
      }
      if (outcome !== null) {
        // The mail is out whoever holds the entry now, so the mark ignores the claim: the first mark wins and a later one finds it closed.
        const now = clock();
        const marked = await writeEntry(rt.db, address, number, accountId, (current) => reviewNoticeClosed(current) ? null : outcome === "sent" ? { ...current, sentAtMs: now, uncertain: false } : { ...current, skippedAtMs: now, uncertain: false });
        if (marked !== null) tally[outcome]++;
        continue;
      }
      const answer = failure instanceof ReviewNoticeRefused ? failure.answer : "unknown";
      const now = clock();
      const failed = await writeEntry(rt.db, address, number, accountId, (current) => {
        if (reviewNoticeClosed(current) || current.dueAtMs !== claim.dueAtMs) return null;
        const refusals = (current.refusals ?? 0) + (answer === "refused" ? 1 : 0);
        const base = { ...current, failures: current.failures + 1, refusals, uncertain: answer === "unknown" };
        return answer === "refused" && refusals >= REVIEW_NOTICE_MAX_FAILURES ? { ...base, refusedAtMs: now } : { ...base, dueAtMs: now + studioJournalBackoffMs(current.failures) };
      });
      if (failed === null) continue;
      const reason = failure instanceof ReviewNoticeRefused ? failure.reason : failure instanceof Error ? failure.name : "unknown";
      if (failed.refusedAtMs !== undefined) {
        tally.refused++;
        log(JSON.stringify({ event: "review_notice_refused", productionId: address.productionId, version: number, failures: failed.failures, reason }));
      } else {
        tally.failed++;
        log(JSON.stringify({ event: "review_notice_retry", productionId: address.productionId, version: number, failures: failed.failures, reason, answer }));
      }
    }
  }
  return tally;
}

