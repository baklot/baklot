import { createHash } from "node:crypto";
import type { CreativeStation } from "../../../../core/src/studio/common.ts";
import type { StudioGateRelease } from "../../../../core/src/studio/gate-release.ts";
import type { StudioReviewVersion } from "../../../../core/src/studio/review.ts";
import type { StudioPolicySnapshot } from "../../../../core/src/studio/policy.ts";
import { StateConflict, type StateDatabase, type StateTransaction } from "../production-state.ts";
import { assertStudioWorkActive, readStudioWorkFence, StudioWorkStopped } from "./resume-hold.ts";
import { studioAccessFrom, StudioAccessRefused } from "./access.ts";
import { studioSubjectKey } from "./contract.ts";
import type { StudioAddress } from "./controller-core.ts";
import { studioJournalBackoffMs } from "./journal-backoff.ts";
import { readStudioPolicy } from "./production.ts";
import { STUDIO_GATE_RELEASE } from "./release-data.ts";
import {
  checkedReviewNotice, checkedReviewNoticePending, REVIEW_NOTICE_CLAIM_MS, REVIEW_NOTICE_MAX_FAILURES, REVIEW_NOTICE_RETRY_LIMIT_MS, reviewNoticeCancelled, reviewNoticeClosed, reviewNoticeKey,
  reviewNoticePendingWith, studioReviewNoticePath, studioReviewNoticePendingPath, type ReviewNoticeEntry, type ReviewNoticePending, type ReviewNoticeRecord,
} from "./review-notice-record.ts";
import { loadStudioReviewState, studioEligibility, type StudioReviewState } from "./review.ts";
import { assertStudioVersionOffer, readStudioVersionOffer, snapshotDatabase, type StudioVersionOffer } from "./round-currency.ts";
import { armStudioSendPermit, type StudioBoundedSendPermit, type StudioSendPermitPhase } from "./send-permit.ts";
import { StudioStageCallRefused } from "./stage-calls.ts";

export * from "./review-notice-record.ts";

/**
 * Sends the "a review is open" mail from the record that committed with the version (`review-notice-record.ts`).
 *
 * What it guarantees, and no more:
 * - At most one mail per notice (a version and a person). One idempotency key serves the notice for its whole life. A request
 *   the provider accepted was accepted at or after the notice's first request, so every retry that starts inside 23 hours of
 *   that first request falls inside the provider's 24-hour life of the key and gets the first result, never a second mail.
 *   The 23 hours are enforced when an entry is claimed and again when a request is about to go on the wire.
 * - Possibly none. After 23 hours without a confirmed send, or after the cap of definite refusals, the notice ends and nothing
 *   more is sent. It ends `unresolved` when any request's answer was ever unknown (it may have been sent) and `refused` when
 *   every answer was a refusal. Each ending is one structured log line and a count in the sweep's report line.
 */

/** The time a permit lets one mail request run at most: the request is aborted at its end, below the claim's lease. */
export const REVIEW_NOTICE_SEND_TTL_MS = 60_000;
/** The least time a request is given to finish: a request that could not finish inside it is not started. */
export const REVIEW_NOTICE_MIN_REQUEST_MS = 1_000;
/** How many times one entry's admission is read again because the production moved under it. */
const ADMISSION_ATTEMPTS = 3;
const CLAIM_ATTEMPTS = 4;

/**
 * What a sender is asked to deliver: one version's mail to one person. `key` is the idempotency key; `signal` ends the request.
 * `canStart` is the last word on whether the request may open: the sender prepares everything it needs first, asks this as the
 * last thing before it calls the provider, and throws `ReviewNoticeNotSent` when it says no.
 */
export interface ReviewNoticeToSend {
  readonly address: StudioAddress;
  readonly stageId: CreativeStation;
  readonly version: StudioReviewVersion;
  readonly accountId: string;
  readonly key: string;
  readonly signal: AbortSignal;
  readonly canStart: () => boolean;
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

/** The sender did not open its request: `canStart` said a limit had passed while it was preparing. Nothing went on the wire. */
export class ReviewNoticeNotSent extends Error {
  constructor() {
    super("review mail not sent: a limit passed before the request opened");
    this.name = "ReviewNoticeNotSent";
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
  /** The gate release the stage reads its bindings under. Default: the studio's. */
  readonly release?: StudioGateRelease | undefined;
  /** How long one request may run at most, below the claim's lease. Default `REVIEW_NOTICE_SEND_TTL_MS`; a test shortens it. */
  readonly sendTtlMs?: number;
  /** Where a line about a notice goes: the production, the version and a hash of the person, never an address or a key. */
  readonly log?: ((line: string) => void) | undefined;
}

export interface ReviewNoticeDelivery {
  /** Deliver this version only. Absent: every pending version of the production. */
  readonly only?: number;
  /** The work epoch the caller began under. Absent: the epoch now in force. A send under another epoch is stopped. */
  readonly epoch?: string | null;
  /** No new request starts at or after this time, and none runs past it. */
  readonly untilMs?: number;
  /** No new request starts at or after this time, but one already in flight is not cut short by it: the opener's wait for its first send. */
  readonly startBy?: number;
}

export interface ReviewNoticeOutcome {
  readonly sent: number;
  readonly skipped: number;
  readonly failed: number;
  /** Notices that ended `refused` in this call: every answer was a refusal. */
  readonly refused: number;
  readonly obsolete: number;
  /** Notices that ended `unresolved` in this call: an answer was never known, so the mail may have been sent. */
  readonly unresolved: number;
}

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

/** A short stable name for a person in a log line: the line says which notice ended without naming an address, an account or a key. */
const recipientHash = (accountId: string): string => createHash("sha256").update(`review-notice:${accountId}`).digest("hex").slice(0, 16);

interface Claim {
  readonly stageId: CreativeStation;
  /** The lease's end: the claim's identity, and the latest a request may be open. */
  readonly dueAtMs: number;
  /** When the claim was taken: what a claim that sends nothing gives the entry back. */
  readonly atMs: number;
}

type Closed = { readonly closed: "unresolved" | "refused" | "obsolete"; readonly entry: ReviewNoticeEntry };
type Claimed = { readonly claim: Claim } | Closed | null;

/** Writes one record and drops the version from the pending index with the entry that closes it. Reads of both come before this. */
function stageRecord(tx: StateTransaction, address: StudioAddress, record: ReviewNoticeRecord, pending: ReviewNoticePending): void {
  tx.set(studioReviewNoticePath(address, record.version), record);
  if (!record.recipients.every(reviewNoticeClosed)) return;
  const versions = pending.versions.filter((item) => item !== record.version);
  if (versions.length === 0) tx.delete(studioReviewNoticePendingPath(address));
  else tx.set(studioReviewNoticePendingPath(address), reviewNoticePendingWith(pending, versions));
}

/**
 * Takes one entry for the caller, or says nobody can: it is closed, not due, or another deliverer has it. A claim changes the
 * lease and nothing else: the attempt count and the first request's time move only when a request is authorized to go on the
 * wire. It is made under the work epoch, so a Pause or Archive that committed first stops it. It also closes an entry that
 * Archive's cutoff covers, and one whose 23 hours from its first request are over.
 */
async function claimEntry(db: StateDatabase, address: StudioAddress, version: number, accountId: string, now: number, epoch: string | null): Promise<Claimed> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await db.transaction(async (tx): Promise<Claimed> => {
        await assertStudioWorkActive(tx, address, epoch);
        const [stored, storedPending] = await Promise.all([tx.get<ReviewNoticeRecord>(studioReviewNoticePath(address, version)), tx.get<ReviewNoticePending>(studioReviewNoticePendingPath(address))]);
        const record = checkedReviewNotice(stored, address, version);
        const entry = record?.recipients.find((item) => item.accountId === accountId);
        if (record === null || entry === undefined || reviewNoticeClosed(entry) || entry.dueAtMs > now) return null;
        const pending = checkedReviewNoticePending(storedPending);
        const change = (next: ReviewNoticeEntry): ReviewNoticeRecord => ({ ...record, recipients: record.recipients.map((item) => item === entry ? next : item) });
        if (reviewNoticeCancelled(pending, version)) {
          const closed = { ...entry, obsoleteAtMs: pending.cancelled!.atMs };
          stageRecord(tx, address, change(closed), pending);
          return { closed: "obsolete", entry: closed };
        }
        if (entry.firstWireAtMs !== undefined && now >= entry.firstWireAtMs + REVIEW_NOTICE_RETRY_LIMIT_MS) {
          // Past the retry limit no request may start. An answer that was ever unknown may have been a send: that is `unresolved`.
          const closed = entry.uncertain === true ? { ...entry, unresolvedAtMs: now } : { ...entry, refusedAtMs: now };
          stageRecord(tx, address, change(closed), pending);
          return { closed: entry.uncertain === true ? "unresolved" : "refused", entry: closed };
        }
        const dueAtMs = now + REVIEW_NOTICE_CLAIM_MS;
        stageRecord(tx, address, change({ ...entry, dueAtMs }), pending);
        return { claim: { stageId: record.stageId, dueAtMs, atMs: now } };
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

/** Why a request was not admitted to the wire. The entry is left as it was, apart from the lease. */
class NotAdmitted extends StateConflict {
  constructor(readonly why: "claim" | "deadline" | "limit" | "moved" | "standing", readonly standing?: Standing | "binding") {
    super(`review notice not admitted: ${why}`);
  }
}

interface Admission {
  readonly address: StudioAddress;
  readonly number: number;
  readonly accountId: string;
  readonly claim: Claim;
  readonly offer: StudioVersionOffer;
  readonly clock: () => number;
  readonly untilMs: number | undefined;
  /** The entry as it was when the request was authorized, and the time it was: what a request that never opens gives back. */
  prior: ReviewNoticeEntry | null;
  wireAtMs: number | null;
}

/**
 * Everything a request must still hold at the moment it goes on the wire, read in the transaction that authorizes it: the claim
 * is the caller's and still live, the sweep's time and the 23 hours are not spent, the production is as the offer was read (the
 * stage's decision currency: a binding change, a decision, a replacement or a withdrawal since refuses the request), the person is
 * still named by the live policy and still has access. In the `authorize` phase it returns the write that counts the request.
 */
async function admit(tx: StateTransaction, ctx: Admission, phase: StudioSendPermitPhase): Promise<void | (() => void)> {
  const { address, number, accountId, claim } = ctx;
  const [stored, storedPending] = await Promise.all([tx.get<ReviewNoticeRecord>(studioReviewNoticePath(address, number)), tx.get<ReviewNoticePending>(studioReviewNoticePendingPath(address))]);
  const record = checkedReviewNotice(stored, address, number);
  const entry = record?.recipients.find((item) => item.accountId === accountId);
  if (record === null || entry === undefined || reviewNoticeClosed(entry) || entry.dueAtMs !== claim.dueAtMs || reviewNoticeCancelled(checkedReviewNoticePending(storedPending), number)) throw new NotAdmitted("claim");
  const now = ctx.clock();
  if (now >= claim.dueAtMs) throw new NotAdmitted("claim");
  if (ctx.untilMs !== undefined && now >= ctx.untilMs) throw new NotAdmitted("deadline");
  if (entry.firstWireAtMs !== undefined && now >= entry.firstWireAtMs + REVIEW_NOTICE_RETRY_LIMIT_MS) throw new NotAdmitted("limit");
  if (phase === "arm") return;
  try {
    await assertStudioVersionOffer(tx, address, ctx.offer);
  } catch (error) {
    if (error instanceof StateConflict && !(error instanceof StudioWorkStopped)) throw new NotAdmitted("moved");
    throw error;
  }
  const standing = reviewNoticeStanding(await loadStudioReviewState(tx, address), await readStudioPolicy(snapshotDatabase(tx), address), address.accountId, number, accountId);
  if (standing !== "needed") throw new NotAdmitted("standing", standing);
  const account = await tx.get<{ readonly format?: unknown; readonly email?: unknown }>(`studioAccounts/${accountId}`);
  // A person with no account is owed no message: the sender skips it. One who has an account must still have access.
  if (account?.format === "studio-account-v1" && typeof account.email === "string") {
    try {
      const access = await studioAccessFrom(tx, { accountId, email: account.email }, address.productionId);
      if (access.address.accountId !== address.accountId) throw new StudioAccessRefused();
    } catch (error) {
      if (error instanceof StudioAccessRefused) throw new NotAdmitted("standing", "withdrawn");
      throw error;
    }
  }
  ctx.prior = entry;
  ctx.wireAtMs = now;
  return () => {
    const counted: ReviewNoticeEntry = { ...entry, attempts: (entry.attempts ?? 0) + 1, firstWireAtMs: entry.firstWireAtMs ?? now, uncertain: true };
    tx.set(studioReviewNoticePath(address, number), { ...record, recipients: record.recipients.map((item) => item === entry ? counted : item) });
  };
}

const isStaleRead = (error: unknown): boolean => error instanceof StudioStageCallRefused && error.code === "view_changed";

/**
 * Sends every entry that is unsent and due, for one version or for every pending version of the production. Safe to run from
 * two places at once: an entry is claimed before it is sent and marked by compare-and-set, so a second deliverer finds it taken
 * or closed. Before each request a send permit under the caller's work epoch authorizes the wire, and the transaction that
 * authorizes it checks that the claim is live, that the sweep's time and the notice's 23 hours are not spent, and that the round
 * is still one the person can act on; it also counts the request. A Pause or Archive that commits first stops the request, and
 * one that finds the permit live waits for it. A request runs no longer than the earliest of the permit, the claim and `untilMs`,
 * and one that could not finish inside that is not started. A known outcome is recorded while the permit is still live.
 * It does not throw for a refusal; it throws for state it cannot read or write, and for a stopped work epoch.
 */
export async function deliverReviewNotices(rt: ReviewNoticeRuntime, address: StudioAddress, send: ReviewNoticeSender, options: ReviewNoticeDelivery = {}): Promise<ReviewNoticeOutcome> {
  const clock = rt.clock ?? Date.now;
  const log = rt.log ?? ((line: string) => console.log(line));
  const release = rt.release ?? STUDIO_GATE_RELEASE();
  const skew = rt.maxClockSkewMs;
  /** The earliest time after which no request starts: the sweep's end, or the opener's wait. */
  const startLimit = options.untilMs === undefined ? options.startBy : options.startBy === undefined ? options.untilMs : Math.min(options.untilMs, options.startBy);
  const tally = { sent: 0, skipped: 0, failed: 0, refused: 0, obsolete: 0, unresolved: 0 };
  const epoch = options.epoch !== undefined ? options.epoch : (await readStudioWorkFence(rt.db, address)).epoch;
  const versions = options.only !== undefined ? [options.only] : checkedReviewNoticePending(await rt.db.get<ReviewNoticePending>(studioReviewNoticePendingPath(address))).versions;

  /**
   * Counts and logs a notice that ended without a message the person got, so an operator reads it without reading raw logs. The
   * ending itself is durable on the notice record, committed before this runs; the log line and the count are best effort: they are
   * lost if the process dies in between, and a later error in the same call can drop the count.
   */
  const ended = (kind: "unresolved" | "refused" | "obsolete", number: number, accountId: string, entry: ReviewNoticeEntry, extra: Readonly<Record<string, unknown>> = {}) => {
    tally[kind]++;
    if (kind === "obsolete") log(JSON.stringify({ event: "review_notice_obsolete", productionId: address.productionId, version: number, ...extra }));
    else log(JSON.stringify({ event: `review_notice_${kind}`, productionId: address.productionId, version: number, recipient: recipientHash(accountId), attempts: entry.attempts ?? 0, ...extra }));
  };

  /** Delivers one entry. "stop" says the caller's time is spent: no later entry starts either. */
  const deliverEntry = async (number: number, accountId: string): Promise<"stop" | undefined> => {
    // The claim is the only gate: it is atomic, so two deliverers cannot both hold an entry, and it says nothing is owed for an
    // entry that is closed or not yet due.
    const claimed = await claimEntry(rt.db, address, number, accountId, clock(), epoch);
    if (claimed === null) return;
    if ("closed" in claimed) {
      ended(claimed.closed, number, accountId, claimed.entry, claimed.closed === "obsolete" ? { why: "archived" } : {});
      return;
    }
    const { claim } = claimed;
    let ctx: Admission | null = null;
    /** Gives the entry back with only its lease changed: the attempt the authorizing transaction counted, if it committed, is undone, since no request opened. */
    const giveBack = () => writeEntry(rt.db, address, number, accountId, (current) => {
      if (reviewNoticeClosed(current) || current.dueAtMs !== claim.dueAtMs) return null;
      const counted = ctx?.prior != null && (current.attempts ?? 0) === (ctx.prior.attempts ?? 0) + 1;
      return { ...(counted ? ctx!.prior! : current), dueAtMs: claim.atMs };
    });
    const retire = async (why: string): Promise<void> => {
      const closedEntry = await writeEntry(rt.db, address, number, accountId, (current) => reviewNoticeClosed(current) ? null : { ...current, obsoleteAtMs: clock() });
      if (closedEntry !== null) ended("obsolete", number, accountId, closedEntry, { why });
    };
    for (let read = 0; read < ADMISSION_ATTEMPTS; read++) {
      let state: StudioReviewState;
      let policy: StudioPolicySnapshot;
      let offer: StudioVersionOffer;
      try {
        state = await loadStudioReviewState(rt.db, address);
        policy = await readStudioPolicy(rt.db, address);
        offer = await readStudioVersionOffer(rt.db, address, number, release);
      } catch (error) {
        if (isStaleRead(error)) continue;
        await giveBack();
        throw error;
      }
      const standing = reviewNoticeStanding(state, policy, address.accountId, number, accountId);
      if (standing !== "needed" || !offer.current) { await retire(standing !== "needed" ? standing : "binding"); return; }
      const version = state.versions.find((item) => item.version.version === number)?.version;
      if (version === undefined) throw new StateConflict("review notice names a version that is not there");
      // The request is bounded by the earliest of the permit's own time, the claim's end and the sweep's time.
      const now = clock();
      const end = Math.min(now + (rt.sendTtlMs ?? REVIEW_NOTICE_SEND_TTL_MS), claim.dueAtMs, options.untilMs ?? Infinity);
      const ttlMs = end - now;
      if (ttlMs <= 2 * skew || ttlMs - skew < REVIEW_NOTICE_MIN_REQUEST_MS) {
        await giveBack();
        return options.untilMs !== undefined && options.untilMs - now - skew < REVIEW_NOTICE_MIN_REQUEST_MS ? "stop" : undefined;
      }
      const admission: Admission = { address, number, accountId, claim, offer, clock, untilMs: startLimit, prior: null, wireAtMs: null };
      ctx = admission;
      let permit: StudioBoundedSendPermit | null = null;
      try {
        permit = await armStudioSendPermit({ db: rt.db, clock, maxClockSkewMs: skew }, address, {
          kind: "mail", subject: { version: number, accountId }, expectedEpoch: epoch, ttlMs,
          guard: (tx, phase) => admit(tx, admission, phase),
        });
        await permit.authorize();
      } catch (error) {
        // No request went out: the permit is removed and the entry is as it was before the claim, apart from its lease.
        await permit?.release().catch(() => undefined);
        // The production moved under the read: the claim still stands, and the admission is read again.
        if (error instanceof NotAdmitted && error.why === "moved") continue;
        await giveBack();
        if (error instanceof NotAdmitted && error.why === "standing") { await retire(error.standing ?? "standing"); return; }
        if (error instanceof NotAdmitted && error.why === "limit") {
          // The retry limit passed between the claim and the wire: the next claim closes the entry, so close it now.
          const again = await claimEntry(rt.db, address, number, accountId, clock(), epoch);
          if (again !== null && "closed" in again) ended(again.closed, number, accountId, again.entry);
          return;
        }
        if (error instanceof NotAdmitted && error.why === "deadline") return "stop";
        if (error instanceof StudioWorkStopped || !(error instanceof StateConflict)) throw error;
        return;
      }
      const wireAtMs = admission.wireAtMs!;
      const firstWireAtMs = admission.prior!.firstWireAtMs ?? wireAtMs;
      // The request must start before every one of its limits: it is not opened after any of them, however late this is reached.
      const startsAt = clock();
      if (startsAt >= claim.dueAtMs || (startLimit !== undefined && startsAt >= startLimit) || startsAt >= firstWireAtMs + REVIEW_NOTICE_RETRY_LIMIT_MS) {
        await permit.release().catch(() => undefined);
        await giveBack();
        return startLimit !== undefined && startsAt >= startLimit ? "stop" : undefined;
      }
      const prior = admission.prior!;
      let outcome: "sent" | "skipped" | null = null;
      let failure: unknown = null;
      try {
        let signal: AbortSignal;
        try {
          signal = permit.signal();
        } catch (error) {
          await permit.release().catch(() => undefined);
          await giveBack();
          if (error instanceof StateConflict) return;
          throw error;
        }
        try {
          const canStart = () => { const at = clock(); return at < claim.dueAtMs && (startLimit === undefined || at < startLimit) && at < firstWireAtMs + REVIEW_NOTICE_RETRY_LIMIT_MS; };
          outcome = await send({ address, stageId: claim.stageId, version, accountId, key: reviewNoticeKey(address, number, accountId), signal, canStart });
        } catch (error) {
          failure = error ?? new Error("unknown");
        }
        if (failure instanceof ReviewNoticeNotSent) {
          // The sender stopped before the request opened: nothing went out, so the count is given back like any request that never opened.
          await giveBack();
          return startLimit !== undefined && clock() >= startLimit ? "stop" : undefined;
        }
        // A known outcome is recorded while the permit is still live, so an Archive that finds no permit cannot find an unmarked entry.
        const markedAt = clock();
        if (outcome !== null) {
          // The mail is out whoever holds the entry now, so the mark ignores the claim: the first mark wins and a later one finds it closed.
          const marked = await writeEntry(rt.db, address, number, accountId, (current) => reviewNoticeClosed(current) ? null : outcome === "sent" ? { ...current, sentAtMs: markedAt, uncertain: false } : { ...current, skippedAtMs: markedAt, uncertain: false });
          if (marked !== null) tally[outcome]++;
          return;
        }
        const answer = failure instanceof ReviewNoticeRefused ? failure.answer : "unknown";
        const reason = failure instanceof ReviewNoticeRefused ? failure.reason : failure instanceof Error ? failure.name : "unknown";
        const failed = await writeEntry(rt.db, address, number, accountId, (current) => {
          if (reviewNoticeClosed(current) || current.dueAtMs !== claim.dueAtMs) return null;
          const refusals = (current.refusals ?? 0) + (answer === "refused" ? 1 : 0);
          // An unknown answer is never forgotten by a later definite one: the flag stays until the request that left it is answered.
          const uncertain = answer === "unknown" || prior.uncertain === true;
          const base = { ...current, failures: current.failures + 1, refusals, uncertain };
          const nextDueAtMs = markedAt + studioJournalBackoffMs(current.failures);
          // No later request can start once the retry would fall past the limit, or the cap of refusals is reached: the notice ends now.
          if ((answer === "refused" && refusals >= REVIEW_NOTICE_MAX_FAILURES) || nextDueAtMs >= firstWireAtMs + REVIEW_NOTICE_RETRY_LIMIT_MS) {
            return uncertain ? { ...base, unresolvedAtMs: markedAt } : { ...base, refusedAtMs: markedAt };
          }
          return { ...base, dueAtMs: nextDueAtMs };
        });
        if (failed === null) return;
        if (failed.unresolvedAtMs !== undefined) ended("unresolved", number, accountId, failed, { reason });
        else if (failed.refusedAtMs !== undefined) ended("refused", number, accountId, failed, { reason });
        else {
          tally.failed++;
          log(JSON.stringify({ event: "review_notice_retry", productionId: address.productionId, version: number, failures: failed.failures, reason, answer }));
        }
        return;
      } finally {
        if (permit !== null) await permit.complete().catch(() => undefined);
      }
    }
    // The production moved under every read of this entry's admission: it is left for the next pass.
    await giveBack();
    return;
  };

  for (const number of versions) {
    const record = checkedReviewNotice(await rt.db.get<ReviewNoticeRecord>(studioReviewNoticePath(address, number)), address, number);
    if (record === null) continue;
    for (const { accountId } of record.recipients) {
      if (startLimit !== undefined && clock() >= startLimit) return tally;
      if (await deliverEntry(number, accountId) === "stop") return tally;
    }
  }
  return tally;
}
