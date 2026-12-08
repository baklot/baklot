import { randomUUID } from "node:crypto";
import { withArtifactScope } from "../../../../core/src/gcs-store.ts";
import type { StudioAgentWorkIndex } from "../../../../core/src/studio/agent-work.ts";
import { reservationPath, type Reservation } from "../budget-state.ts";
import { readOperationLedger } from "../operation-ledger.ts";
import { prepareOperationIndexTransition } from "../operation-index.ts";
import { hostedOperationPath, OperationRepository, type OperationAuthority, type ProviderOperation } from "../operation-state.ts";
import { hostedAccountKey, hostedActionPath, hostedProductionPath, ProductionRepository, StateConflict, type Action, type Production, type StateDatabase, type StateTransaction } from "../production-state.ts";
import { assertStateMutationBudget } from "../state-values.ts";
import { inheritStrictAdmission } from "./admission-reader.ts";
import { assertStudioLease, fenceStudioWorkDatabase, type StudioAddress } from "./controller-core.ts";
import { recompileStudioPlan, StudioIntentBindingChanged } from "./controller.ts";
import { isStudioState, STUDIO_GATE_ACTION_FORMAT, STUDIO_GATE_ACTION_KIND, STUDIO_GENERATE_ACTION_KIND, STUDIO_INTERPRET_ACTION_KIND, STUDIO_MEDIA_ACTION_KIND } from "./kind.ts";
import { deferStudioRendererWait, dropStudioRendererWait, readStudioRendererWait, type StudioRendererResume, type StudioRendererWaitEntry } from "./renderer-wait.ts";
import { readStudioActJournal, type StudioActToken } from "./act-journal-store.ts";
import { readAgentExecutor } from "./agent-executor.ts";
import { effectiveAgentExecutor, readAgentWork, readAgentWorkIndex, readAgentWorkOpen } from "./agent-records.ts";
import type { StudioAdvanceWait } from "./loop.ts";
import { assertStudioWorkActive, readStudioReviewedRelease, readStudioResumeHold, readStudioWorkFence, studioReleaseScope, studioResumeHoldPath, StudioWorkStopped, type StudioReviewedResumeAct, type StudioResumeGate, type StudioResumeHold, type StudioWorkFence } from "./resume-hold.ts";
import { studioAfterWorkHeld, studioJournalEntryHeld } from "./follow-on.ts";
import { StudioFollowOnWaiting, StudioProductionWaiting, STUDIO_WAITING_RETRY_MS } from "./held-gates.ts";
import type { StudioReplayScope } from "./after-act.ts";
import { STUDIO_OPEN_WORK_IDLE_PASSES, STUDIO_OPEN_WORK_INDEX_PATH as INDEX_PATH, checkedStudioOpenWorkIndex as checkedIndex, studioOpenWorkKey as workKey, studioOpenWorkMemberPath as memberPath, markStudioOpenWork, prepareStudioOpenWorkPass, type StudioOpenWorkEntry, type StudioOpenWorkIndex } from "./open-work-index.ts";
import { readStudioStudyRequests, type StudioStudyRequest } from "./study-request.ts";
import { studioDigest } from "./contract.ts";
import { studioLiveInner, withStudioLiveFeed } from "./live-feed.ts";
import { studioAnimaticWorkPath } from "./animatic-record.ts";
import { hasPendingReviewNotices } from "./review-notices.ts";
import { readStudioAnimaticPriceWake } from "./animatic-greenlight.ts";
import { readStudioTranscriptionJobs } from "./audio/transcription-work.ts";
import { studioOpenEditorialRenders } from "./editorial/renders.ts";

const OPEN_STATES: Readonly<Partial<Record<ProviderOperation["state"], true>>> = { reserved: true, dispatching: true, acknowledged: true, result_ready: true, unknown: true };


/** The index is a discovery hint; every sweep checks the underlying actions and operations. */
export async function readStudioOpenWork(db: StateDatabase): Promise<readonly StudioOpenWorkEntry[]> {
 return Object.values(checkedIndex(await db.get<StudioOpenWorkIndex>(INDEX_PATH)).entries);
}

/** Remove only the unchanged entry after an outside-transaction check of all outstanding work. */
export async function clearStudioOpenWork(db: StateDatabase, address: StudioAddress, expectedEpoch?: string | null): Promise<boolean> {
 const workFence = await readStudioWorkFence(db, address);
 if (workFence.state !== "active" || (expectedEpoch !== undefined && expectedEpoch !== workFence.epoch)) return false;
 const key = workKey(address);
 const before = checkedIndex(await db.get<StudioOpenWorkIndex>(INDEX_PATH)).entries[key];
 if (before === undefined) return false;
 const productionPath = hostedProductionPath(address.accountId, address.productionId);
 const production = await db.get<Production>(productionPath);
 if (!production) throw new StateConflict("open work production missing");
 const terminal = production.status === "completed" || production.status === "cancelled";
 if (await studioOpenWorkKeptByWork(db, address, production, terminal ? [] : await db.listActions(hostedAccountKey(address.accountId), address.productionId))) return false;
 return db.transaction(async (tx) => {
  const release = await prepareStudioOpenWorkRelease(tx, address, { epoch: workFence.epoch, observedRevision: before.revision, terminal });
  if (release === null) return false;
  release();
  return true;
 });
}

/**
 * The checks `clearStudioOpenWork` makes before its transaction, for a caller that holds no database of its own: an outstanding
 * action of a production that is not finished, or an operation still open on the ledger, keeps the production in discovery.
 * Archive shares it, so it never drops an entry that work other than review mail still needs.
 */
export async function studioOpenWorkKeptByWork(reader: Pick<StateDatabase, "get">, address: StudioAddress, production: Production, actions: readonly Pick<Action, "status">[]): Promise<boolean> {
 const terminal = production.status === "completed" || production.status === "cancelled";
 if (!terminal && actions.some((action) => action.status === "pending" || action.status === "running")) return true;
 for (const item of await readOperationLedger(reader, address.accountId, address.productionId)) {
  const operation = await reader.get<ProviderOperation>(hostedOperationPath(address.accountId, item.operationId));
  if (operation === null || operation.productionId !== address.productionId) throw new StateConflict("open work ledger names a missing operation");
  if (OPEN_STATES[operation.state]) return true;
 }
 return false;
}

/** What keeps a production in discovery, and how its entry is removed: the reads of `clearStudioOpenWork`, as one step of a caller's transaction. */
export interface StudioOpenWorkReleaseOptions {
 /** The work epoch the production must be active under, unless `requireActive` is false. */
 readonly epoch: string | null;
 /** Refuse when the entry moved since the caller read it. Absent: any entry is the one. */
 readonly observedRevision?: number;
 /** The caller found the production completed or cancelled: refuse when it is not. */
 readonly terminal?: boolean;
 /** Archive cancels the notices in the same transaction, so they no longer keep the entry. */
 readonly ignoreNotices?: boolean;
 /** False inside Archive's own transaction, which holds the fence itself. */
 readonly requireActive?: boolean;
}

/**
 * Reads, in the caller's transaction, everything that still keeps the production in discovery, and returns the write that removes
 * its entry, or null when something does (or the entry is not there). Every read comes before the caller's first write.
 */
export async function prepareStudioOpenWorkRelease(tx: StateTransaction, address: StudioAddress, options: StudioOpenWorkReleaseOptions): Promise<(() => void) | null> {
 const key = workKey(address);
 const productionPath = hostedProductionPath(address.accountId, address.productionId);
 const [stored, currentProduction, obligations, journal, fence, hold, agentIndex, accountOpen, animaticWork, transcriptions, pendingNotices, animaticWake, editorialOpen] = await Promise.all([
  tx.get<StudioOpenWorkIndex>(INDEX_PATH), tx.get<Production>(productionPath), readStudioAfterWork(tx, address),
  readStudioActJournal(tx, address), readStudioWorkFence(tx, address), readStudioResumeHold(tx, address),
  readAgentWorkIndex(tx, address), readAgentWorkOpen(tx, address.accountId), tx.get<unknown>(studioAnimaticWorkPath(address)),
  readStudioTranscriptionJobs(tx, address), hasPendingReviewNotices(tx, address), readStudioAnimaticPriceWake(tx, address),
  studioOpenEditorialRenders(tx, address, options.epoch),
 ]);
 const rendererWait = currentProduction && !terminalProduction(currentProduction) ? await readStudioRendererWait(tx, address) : [];
 const index = checkedIndex(stored);
 const current = index.entries[key];
 if (options.requireActive !== false && (fence.state !== "active" || fence.epoch !== options.epoch)) return null;
 if (current === undefined || (options.observedRevision !== undefined && current.revision !== options.observedRevision)) return null;
 if (!currentProduction || (options.terminal === true && currentProduction.status !== "completed" && currentProduction.status !== "cancelled")) return null;
 if (obligations && Object.keys(obligations.obligations).length > 0) return null;
 if (journal && Object.keys(journal.entries).length > 0) return null;
 // A person owed the "review is open" mail keeps the production in discovery until the mail is sent, skipped or refused for good.
 if (pendingNotices && options.ignoreNotices !== true) return null;
 // An animatic render in flight belongs to the sweep: the deployed job that renders it cannot tell the studio it has finished.
 if (animaticWork !== null) return null;
 // An editorial render still queued or running under this epoch belongs to the sweep: its launch may have been refused and its job may have died, and only the sweep starts it again.
 if (!terminalProduction(currentProduction) && editorialOpen) return null;
 if (!terminalProduction(currentProduction) && animaticWake?.pending === true && animaticWake.epoch === fence.epoch) return null;
 if (!terminalProduction(currentProduction) && transcriptions !== null && Object.values(transcriptions.jobs).some((job) => job.state !== "done")) return null;
 if (hold?.state === "released" && hold.wake === "pending") return null;
 if (!terminalProduction(currentProduction) && rendererWait.length > 0) return null;
 const studyRequests = await readStudioStudyRequests(tx, address);
 if (!terminalProduction(currentProduction) && studyRequests.some((item) => item.state === "active" && item.priceNeeded !== true && item.priceWake !== undefined && item.priceWake.epoch === fence.epoch)) return null;
 // Discovery keeps a production with an active study request only until that request has been idle for the whole bound. A
 // parked request is read by the next Resume, and the next owner act or Resume writes the entry again.
 const parked = (current.idlePasses ?? 0) >= STUDIO_OPEN_WORK_IDLE_PASSES;
 if (!terminalProduction(currentProduction) && !parked && studyRequests.some((item) => item.state === "active")) return null;
 // Queue pins and the account index are read in the same transaction as the clear.
 // A runner or a launch ticket does not own the work: it can disappear before claiming.
 const accountIds = accountOpen.items.filter((item) => item.productionId === address.productionId).map((item) => item.workId);
 const workIds = [...new Set([...agentIndex.open.map((entry) => entry.workId), ...accountIds])];
 const work = await Promise.all(workIds.map((id) => readAgentWork(tx, address, id)));
 for (let i = 0; i < workIds.length; i++) {
  const record = work[i];
  const entry = agentIndex.open.find((item) => item.workId === workIds[i]);
  if (!record || !entry || record.stageId !== entry.stageId || record.kind !== entry.kind
   || record.executor !== entry.executor || record.state !== entry.state
   || record.state === "queued" || record.state === "running" || accountIds.includes(workIds[i]!)) return null;
 }
 const entries = { ...index.entries };
 delete entries[key];
 return () => {
  if (Object.keys(entries).length === 0) tx.delete(INDEX_PATH);
  else tx.set(INDEX_PATH, { format: "studio-open-work-v1", entries } satisfies StudioOpenWorkIndex);
  tx.delete(memberPath(key, "entries"));
 };
}

export type StudioWorkStep = "sent" | "polled" | "finished" | "held" | "nothing";
/**
 * The checks the refresh already ran on one production in this incarnation and did not record (a check that does not pass is deleted, never recorded), and the write that adds one. `record`
 * runs inside the transaction that deletes the check's action, so the receipt and the deletion commit together or not at all: a visit cut off by the deadline, or one whose cursor write
 * is lost, never runs the same check twice.
 */
export interface StudioRefreshAttempts {
 readonly actionIds: readonly string[];
 record(tx: StateTransaction, actionId: string): Promise<void>;
}
/**
 * Runs a production's owed free instrument checks once each, in dependency order. A check that passes is recorded; one that does not is deleted and listed in the attempts, and stays owed.
 * It resolves with how many checks are still owed afterwards, and throws Deferred when the pass was cut short or a live claim holds the rest, and Busy when owed checks remain that nothing live holds.
 * `expectedEpoch` is the work epoch the sweep fenced the database to. A port must return the count: the marker it leads to is terminal.
 */
export type StudioRefreshChecksPort = (
 db: StateDatabase,
 address: StudioAddress,
 options: {
  readonly untilMs: number;
  readonly expectedEpoch: string | null;
  readonly attempts: StudioRefreshAttempts;
  /** The process's own database, unfenced. The only write a refresh makes through it is releasing a claim it holds, which a process that a later deploy superseded must still be able to do so its claim does not stay held until the lease lapses. */
  readonly releaseDb?: StateDatabase;
 },
) => Promise<{ readonly leftOwed: number }>;
/** No new check may start before untilMs, or every owed check is held by another live claim. The sweep records "pending" and writes no marker. */
export class StudioRefreshDeferred extends Error {
 constructor(message = "release refresh deferred") {
  super(message);
  this.name = "StudioRefreshDeferred";
 }
}
/** Owed checks remain that nothing live holds (a suspended paid dispatch, a pending paid action, an epoch-bound gate): the production is marked waiting for the rest of the incarnation, not retried. */
export class StudioRefreshBusy extends Error {
 constructor(message = "release refresh busy") {
  super(message);
  this.name = "StudioRefreshBusy";
 }
}

/**
 * Whether this process is still the one the deploy generation names (hold-writer-cutover.ts studioRolloutFenceOf). It reads through the reader it is
 * given, so a transaction's read is part of that transaction.
 */
export type StudioRefreshFence = (reader: Pick<StateTransaction, "get">) => Promise<boolean>;
/** A deploy that started after this process superseded it, so a write of its release refresh was refused. Deliberately not a StateConflict: nothing retries or maps it. */
export class StudioRefreshSuperseded extends Error {
 constructor(message = "a later deploy superseded this process") {
  super(message);
  this.name = "StudioRefreshSuperseded";
 }
}
/**
 * `db` with the fence read first inside every transaction it opens, so a write of the release refresh commits only while this process is current.
 * Reads outside a transaction pass through: a read changes nothing.
 */
export function studioRefreshFencedDatabase(db: StateDatabase, fence: StudioRefreshFence): StateDatabase {
 return inheritStrictAdmission(db, {
  get: db.get.bind(db),
  listActions: db.listActions.bind(db),
  transaction: <T>(body: (tx: StateTransaction) => Promise<T>) => db.transaction(async (tx) => {
   if (!await fence(tx)) throw new StudioRefreshSuperseded();
   return body(tx);
  }),
 });
}

/**
 * What one sweep pass made of a study request: "deferred" when after-work capacity is short, "done" when the pass started or
 * finished a job, or "waiting" with the reason the request names no job. A parked production logs that reason.
 */
export type StudioStudyResume = "done" | "deferred" | "stopped" | { readonly outcome: "waiting"; readonly reason: string };

/** The process supplies the paid and media paths, avoiding a cycle through their enqueue code. */
export interface StudioWorkRuntime {
 readonly db: StateDatabase;
 readonly clock: () => number;
 readonly maxClockSkewMs: number;
 readonly workerId: string;
 readonly leaseMs: number;
 readonly releaseKey: string;
 stepMedia(address: StudioAddress, actionId: string, untilMs: number, expectedEpoch?: string | null): Promise<StudioWorkStep>;
 stepGeneration(address: StudioAddress, actionId: string, untilMs: number, expectedEpoch?: string | null): Promise<StudioWorkStep>;
 afterWork(address: StudioAddress, actionId: string, expectedEpoch: string | null, scope?: StudioReplayScope): Promise<"delivered" | "stopped" | "held">;
 deliverJournalAct?(address: StudioAddress, token: StudioActToken, expectedEpoch: string | null): Promise<"delivered" | "stopped" | "held" | "waiting">;
 /** Sends the "review is open" mail still owed for the production, from its notice records, under the pass's epoch and before `untilMs`. Absent in a process with no mail to send: the notices stay owed. */
 deliverReviewNotices?(address: StudioAddress, expectedEpoch: string | null, untilMs: number): Promise<{ readonly refused: number; readonly unresolved: number } | void>;
 resumeGates?(address: StudioAddress, gates: readonly StudioResumeGate[], expectedEpoch: string | null, untilMs: number): Promise<void>;
 resumeDelivery?(address: StudioAddress, holdId: string): Promise<"done" | "deferred">;
 dispatchAgentWork?(address: StudioAddress, expectedEpoch: string | null): Promise<{ readonly ok: true } | { readonly ok: false; readonly error: unknown; readonly deferred?: true }>;
 retireAgentReads?(address: StudioAddress, expectedEpoch: string | null, after?: string): Promise<{ readonly retired: number; readonly nextCursor: string | null }>;
 reconcileUnknown(address: StudioAddress, operation: ProviderOperation, guard: (tx: StateTransaction) => Promise<void>, saved: StudioOxenReconcileState, save: (next: StudioOxenReconcileState) => Promise<void>, deadlines: { readonly admissionUntilMs: number; readonly claimUntilMs: number }): Promise<StudioReconcileResult>;
 settle(address: StudioAddress, expectedEpoch?: string | null): Promise<number>;
 resumeRendererWait?(address: StudioAddress, entry: StudioRendererWaitEntry, expectedEpoch?: string | null): Promise<StudioRendererResume>;
 /** Advance one study request for the sweep: `waiting` carries why it names no job; `deferred` waits for after-work capacity. */
 resumeStudyRequest?(address: StudioAddress, request: StudioStudyRequest, expectedEpoch: string | null, untilMs: number): Promise<StudioStudyResume>;
 /** Record the animatic's finished render, or drop one that cannot be recorded: `stopped` when the production holds another epoch. */
 resumeAnimatic?(address: StudioAddress, expectedEpoch: string | null): Promise<"done" | "stopped">;
 /** Start again the editorial renders of this production whose job launch was refused or whose job died. Absent in a process with no editorial job to start. */
 resumeEditorialRenders?(address: StudioAddress, expectedEpoch: string | null, untilMs: number): Promise<{ readonly relaunched: number; readonly refused: number }>;
 resumeTranscriptions?(address: StudioAddress, expectedEpoch: string | null, untilMs: number): Promise<void>;
 reclaimStaging?(untilMs: number): Promise<StudioStagingReclaim>;
 refreshChecks?: StudioRefreshChecksPort;
 /** The release refresh is available only with this, `refreshChecks` and `accountsPage`: every write it makes is passed through it. */
 refreshFence?: StudioRefreshFence;
 /**
 * The release incarnation this process runs under, read through the reader it is given (hold-writer-cutover.ts studioReleaseIncarnationOf): the id, or null
 * when the store names none for this release key. The scan's cursor and markers carry the id; bookkeeping of another incarnation reads as absent and is
 * overwritten in place. Absent: "local", the test seam.
 */
 refreshIncarnation?: (reader: Pick<StateTransaction, "get">) => Promise<string | null>;
 /** The incarnation id the refresh resolved at its opening. Set by `refreshStudioReleases` on the runtime it scans with; never supplied by a process. */
 refreshIncarnationId?: string;
 accountsPage?(after: string | null, limit: number): Promise<readonly string[]>;
 productions(accountId: string): Promise<readonly string[]>;
 log(line: string): void;
}

type StudioWorkPort = {
 [Key in keyof StudioWorkRuntime]-?: NonNullable<StudioWorkRuntime[Key]> extends (...args: never[]) => unknown ? Key : never;
}[keyof StudioWorkRuntime];

/** Includes inherited and imported callable types, not just methods written on this interface. */
export const STUDIO_WORK_PORTS = {
 clock: true, stepMedia: true, stepGeneration: true, afterWork: true, deliverJournalAct: true, deliverReviewNotices: true,
 resumeGates: true, dispatchAgentWork: true, retireAgentReads: true, reconcileUnknown: true, settle: true,
 resumeRendererWait: true, resumeStudyRequest: true, resumeAnimatic: true, resumeTranscriptions: true,
 reclaimStaging: true, refreshChecks: true, refreshFence: true, refreshIncarnation: true, resumeDelivery: true, resumeEditorialRenders: true, accountsPage: true, productions: true, log: true,
} as const satisfies Readonly<Record<StudioWorkPort, true>>;

export interface StudioWorkSweep {
 readonly productions: number;
 readonly steps: number;
 readonly settled: number;
 readonly released: number;
 readonly orphansRemoved: number;
 /** Review-open mails that ended this sweep without a message the person got: unresolved (maybe sent) or refused. Each has a log line naming its production and version. */
 readonly noticesEnded: number;
 readonly refresh: { readonly state: "unavailable" | "partial" | "complete" | "superseded"; readonly refreshed: number; readonly failed: number; readonly waiting?: number };
}

export interface StudioStagingReclaim {
 readonly state: "available" | "unavailable";
 readonly deleted: number;
 readonly promoted: number;
 readonly finished: number;
 readonly kept: number;
 readonly skipped: number;
 readonly complete: boolean;
}

export interface StudioOxenReconcileState {
 readonly job: { readonly providerJobId: string; readonly acknowledgementDigest: string } | null;
 readonly ready: { readonly resultDigest: string; readonly responseDigest: string; readonly httpStatus: number } | null;
 readonly failure: { readonly providerJobId: string; readonly responseDigest: string; readonly responseBytes: number; readonly httpStatus: number; readonly status: "failed" | "cancelled"; readonly recordedAtMs: number } | null;
 readonly held: string | null;
}
export type StudioReconcileResult = "adopted" | "held" | "not_applicable" | "pending" | "ready" | "result_ready";

const WORK_STEP_LIMIT = 10;
const REFRESH_PAGE_SIZE = 200;
const REFRESH_PAGE_BUDGET_MS = 10_000;
/** Time kept past the page admission for the cursor read, the account page and the first production's marker reads, so a sweep that reaches refresh with only the window left still admits a page. */
const REFRESH_READ_ALLOWANCE_MS = 5_000;
/** The last part of the route's budget, which only the release refresh may use: ordinary work and staging reclamation both stop before it. */
const REFRESH_RESERVE_MS = REFRESH_PAGE_BUDGET_MS + REFRESH_READ_ALLOWANCE_MS;
const REFRESH_BACKOFF_MS = 60_000;
const REFRESH_BACKOFF_MAX_MS = 86_400_000;
const OXEN_BACKOFF_MS = 60_000;
const OXEN_BACKOFF_MAX_MS = 86_400_000;
const recoveryAuthority: OperationAuthority = {
 async quote() { throw new StateConflict("recovery cannot quote"); },
 async dispatch() { throw new StateConflict("recovery cannot dispatch"); },
 async cost() { throw new StateConflict("recovery cannot accept provider evidence"); },
};

function deadline(rt: StudioWorkRuntime, budgetMs: number): number {
 const now = rt.clock();
 if (!Number.isSafeInteger(now) || now < 0 || !Number.isSafeInteger(budgetMs) || budgetMs <= 0 ||
  !Number.isSafeInteger(rt.maxClockSkewMs) || rt.maxClockSkewMs < 0 ||
  !Number.isSafeInteger(rt.leaseMs) || rt.leaseMs <= 2 * rt.maxClockSkewMs ||
  !rt.workerId || !Number.isSafeInteger(now + budgetMs)) throw new StateConflict("invalid work runtime");
 return now + budgetMs;
}

export interface AfterWorkObligation {
 readonly tokenId: string;
 readonly dueAtMs: number;
 readonly failures: number;
 readonly fingerprint?: string;
 readonly authorizedEpoch?: string | null;
 readonly releaseHoldId?: string;
}
export interface AfterWorkIndex {
 readonly format: "studio-after-work-v3";
 readonly obligations: Readonly<Record<string, AfterWorkObligation>>;
}
const AFTER_WORK_LIMIT = 32;
export const STUDIO_AFTER_WORK_LIMIT = AFTER_WORK_LIMIT;
const AFTER_WORK_RETRY_MS = 60_000;
const AFTER_WORK_RETRY_MAX_MS = 3_600_000;

export async function readStudioAfterWork(reader: Pick<StateTransaction, "get">, address: StudioAddress): Promise<AfterWorkIndex | null> {
 const value = await reader.get<AfterWorkIndex>(`${hostedProductionPath(address.accountId, address.productionId)}/studioWork/afterWork`);
 if (value === null) return null;
 if (value.format !== "studio-after-work-v3" || Object.keys(value).sort().join(",") !== "format,obligations" ||
  !value.obligations || typeof value.obligations !== "object" || Array.isArray(value.obligations) ||
  Object.keys(value.obligations).length > AFTER_WORK_LIMIT) throw new StateConflict("invalid after-work obligations");
 for (const [actionId, obligation] of Object.entries(value.obligations)) {
  if (!actionId || Buffer.byteLength(actionId, "utf8") > 500 || !obligation ||
   Object.keys(obligation).some((field) => !["dueAtMs", "failures", "tokenId", "fingerprint", "authorizedEpoch", "releaseHoldId"].includes(field)) ||
   typeof obligation.tokenId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(obligation.tokenId) ||
   (obligation.fingerprint !== undefined && (typeof obligation.fingerprint !== "string" || obligation.fingerprint.length === 0 || Buffer.byteLength(obligation.fingerprint, "utf8") > 500)) ||
   (obligation.releaseHoldId !== undefined && obligation.releaseHoldId !== obligation.authorizedEpoch) ||
   (obligation.authorizedEpoch !== undefined && obligation.authorizedEpoch !== null && !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(obligation.authorizedEpoch)) ||
   (obligation.releaseHoldId !== undefined && !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(obligation.releaseHoldId)) ||
   !Number.isSafeInteger(obligation.dueAtMs) || obligation.dueAtMs < 0 ||
   !Number.isSafeInteger(obligation.failures) || obligation.failures < 0) throw new StateConflict("invalid after-work obligation");
 }
 return value;
}

function writeAfterWork(tx: StateTransaction, address: StudioAddress, before: AfterWorkIndex | null, next: AfterWorkIndex | null): void {
 const path = `${hostedProductionPath(address.accountId, address.productionId)}/studioWork/afterWork`;
 if (next === null) { if (before !== null) tx.delete(path); return; }
 assertStateMutationBudget([next]);
 if (before === null) tx.create(path, next); else tx.set(path, next);
}
/** Only an exact reviewed renderer retry may inherit a release into a new action. */
export async function isReviewedRendererAction(reader: Pick<StateTransaction, "get">, address: StudioAddress, action: Action, epoch: string | null): Promise<boolean> {
 if (epoch === null || action.releaseHoldId !== epoch || action.authorizedEpoch !== epoch || action.productionId !== address.productionId || action.kind !== STUDIO_GENERATE_ACTION_KIND || action.paid !== false) return false;
 const source = action.studioRendererSource;
 const payload = action.payload as { readonly mode?: unknown; readonly logicalStepId?: unknown; readonly inputDigest?: unknown } | null;
 if (!source || !payload || payload.mode !== "transform" || payload.logicalStepId !== source.logicalStepId || payload.inputDigest !== source.inputDigest) return false;
 const release = await readStudioReviewedRelease(reader, address, epoch);
 if (!release?.rendererWaits.some((item) => item.logicalStepId === source.logicalStepId && item.actionId === source.actionId && item.inputDigest === source.inputDigest)) return false;
 const original = await reader.get<Action>(hostedActionPath(address.accountId, source.actionId));
 const prior = original?.payload as { readonly mode?: unknown; readonly logicalStepId?: unknown; readonly inputDigest?: unknown } | undefined;
 const result = original?.result as { readonly outcome?: unknown; readonly reason?: unknown } | null | undefined;
 return original?.id === source.actionId && original.productionId === address.productionId && original.kind === STUDIO_GENERATE_ACTION_KIND
  && original.status === "succeeded" && prior?.mode === "transform" && prior.logicalStepId === source.logicalStepId && prior.inputDigest === source.inputDigest
  && result?.outcome === "held" && result.reason === "renderer_unavailable";
}

/** A released study job is admitted only with the exact reviewed source named by the release act, and never otherwise. */
export async function isReviewedStudyAction(reader: Pick<StateTransaction, "get">, address: StudioAddress, action: Action, epoch: string | null): Promise<boolean> {
 if (epoch === null || action.releaseHoldId !== epoch || action.authorizedEpoch !== epoch || action.productionId !== address.productionId || action.kind !== STUDIO_MEDIA_ACTION_KIND || action.paid !== false) return false;
 const source = action.studioStudySource;
 const payload = action.payload as { readonly logicalStepId?: unknown; readonly inputDigest?: unknown; readonly operationClass?: unknown } | null;
 if (!source || !payload || payload.logicalStepId !== source.logicalStepId || payload.inputDigest !== source.inputDigest
  || payload.operationClass !== (source.stageId === "storyboard" ? "board-study" : "poc-study")) return false;
 const release = await readStudioReviewedRelease(reader, address, epoch);
 return release?.studies?.some((entry) => entry.stageId === source.stageId && entry.trigger === source.trigger
  && entry.jobs.some((job) => job.logicalStepId === source.logicalStepId && job.inputDigest === source.inputDigest)) === true;
}

export async function studioActionAdmitted(reader: Pick<StateTransaction, "get">, address: StudioAddress, action: Action, epoch: string | null): Promise<boolean> {
 if (action.studioStudySource !== undefined) return isReviewedStudyAction(reader, address, action, epoch);
 const release = await readStudioReviewedRelease(reader, address, epoch);
 if (studioReleaseScope(action, epoch) === null) return true;
 if (release === null) return false;
 return (await isReviewedRendererAction(reader, address, action, epoch)) || (await isReviewedStudyAction(reader, address, action, epoch));
}


/** Reusing the same action's token lets a losing overlapping step erase nothing. */
async function armAfterWork(rt: Pick<StudioWorkRuntime, "db" | "clock" | "leaseMs" | "maxClockSkewMs">, address: StudioAddress, actionId: string, untilMs: number, expectedEpoch: string | null, guard?: (tx: StateTransaction) => Promise<void>): Promise<string | null> {
 if (!actionId || Buffer.byteLength(actionId, "utf8") > 500) throw new StateConflict("invalid after-work action");
 return rt.db.transaction(async (tx) => {
  const [before, fence, action] = await Promise.all([readStudioAfterWork(tx, address), readStudioWorkFence(tx, address), tx.get<Action>(hostedActionPath(address.accountId, actionId))]);
  if (fence.state !== "active" || fence.epoch !== expectedEpoch) return null;
  if (!action || action.id !== actionId || action.productionId !== address.productionId) return null;
  if (!await studioActionAdmitted(tx, address, action, expectedEpoch)) return null;
  const now = rt.clock();
  if (now >= untilMs) return null;
  const existing = before && Object.hasOwn(before.obligations, actionId) ? before.obligations[actionId] : undefined;
  if (!existing && before && Object.keys(before.obligations).length >= AFTER_WORK_LIMIT) throw new StateConflict("after-work obligations full");
  if (guard) await guard(tx);
  let obligation = existing;
  if (!obligation) {
   const dueAtMs = now + rt.leaseMs + rt.maxClockSkewMs;
   if (!Number.isSafeInteger(dueAtMs)) throw new StateConflict("after-work deadline overflow");
   obligation = {
    tokenId: randomUUID(), dueAtMs, failures: 0, fingerprint: action.fingerprint, authorizedEpoch: expectedEpoch,
    ...(studioReleaseScope(action, expectedEpoch) === null || expectedEpoch === null ? {} : { releaseHoldId: expectedEpoch })
   };
  }
  await markStudioOpenWork(tx, address, now);
  if (!existing) writeAfterWork(tx, address, before, { format: "studio-after-work-v3", obligations: { ...before?.obligations, [actionId]: obligation } });
  return obligation.tokenId;
 });
}

/** Arm the same durable completion obligation used by the sweep, under the caller's live action fence. */
export async function armStudioActionAfterWork(rt: Pick<StudioWorkRuntime, "db" | "clock" | "leaseMs" | "maxClockSkewMs">, address: StudioAddress, actionId: string, untilMs: number, guard: (tx: StateTransaction) => Promise<void>, expectedEpoch?: string | null): Promise<void> {
 if (typeof guard !== "function") throw new StateConflict("after-work guard missing");
 const fence = await assertStudioWorkActive(rt.db, address, expectedEpoch);
 if (await armAfterWork(rt, address, actionId, untilMs, fence.epoch, guard) === null) {
  await assertStudioWorkActive(rt.db, address, fence.epoch);
  throw new StateConflict("after-work deadline reached");
 }
}

async function removeAfterWork(rt: StudioWorkRuntime, address: StudioAddress, actionId: string, tokenId: string, when: "terminal" | "missing", expectedEpoch: string | null): Promise<boolean> {
 return rt.db.transaction(async (tx) => {
  const [before, action, fence] = await Promise.all([
   readStudioAfterWork(tx, address), tx.get<Action>(hostedActionPath(address.accountId, actionId)), readStudioWorkFence(tx, address),
  ]);
  if (fence.state !== "active" || fence.epoch !== expectedEpoch) return false;
  const obligation = before && Object.hasOwn(before.obligations, actionId) ? before.obligations[actionId] : undefined;
  if (!obligation || obligation.tokenId !== tokenId) return false;
  if (!(await afterWorkAuthority(tx, address, actionId, tokenId, expectedEpoch)).allowed) return false;
  const matches = action !== null && action.id === actionId && action.productionId === address.productionId;
  if (when === "terminal") {
   if (!action || !matches || (action.status !== "succeeded" && action.status !== "failed")) return false;
  } else if (matches) return false;
  const obligations = { ...before!.obligations };
  delete obligations[actionId];
  writeAfterWork(tx, address, before, Object.keys(obligations).length ? { format: "studio-after-work-v3", obligations } : null);
  return true;
 });
}

interface AbandonedAfterWorkObservation {
 readonly productionId: string;
 readonly productionRevision: number;
 readonly productionStatus: "completed" | "cancelled";
 readonly actionStatus: "pending" | "running";
 readonly actionEpoch: number;
}

/** Retire only the same unfinished action under the same terminal production snapshot. */
async function retireAbandonedAfterWork(rt: StudioWorkRuntime, address: StudioAddress, actionId: string, tokenId: string, observed: AbandonedAfterWorkObservation, expectedEpoch: string | null): Promise<boolean> {
 return rt.db.transaction(async (tx) => {
  const [before, action, production, fence] = await Promise.all([
   readStudioAfterWork(tx, address), tx.get<Action>(hostedActionPath(address.accountId, actionId)),
   tx.get<Production>(hostedProductionPath(address.accountId, address.productionId)), readStudioWorkFence(tx, address),
  ]);
  const obligation = before && Object.hasOwn(before.obligations, actionId) ? before.obligations[actionId] : undefined;
  if (fence.state !== "active" || fence.epoch !== expectedEpoch ||
   !obligation || obligation.tokenId !== tokenId || !production || observed.productionId !== address.productionId ||
   production.id !== observed.productionId || production.status !== observed.productionStatus ||
   !terminalProduction(production) || production.revision !== observed.productionRevision ||
   !action || action.id !== actionId || action.productionId !== address.productionId ||
   action.status !== observed.actionStatus || action.epoch !== observed.actionEpoch) return false;
  if (!(await afterWorkAuthority(tx, address, actionId, tokenId, expectedEpoch)).allowed) return false;
  const obligations = { ...before!.obligations };
  delete obligations[actionId];
  writeAfterWork(tx, address, before, Object.keys(obligations).length ? { format: "studio-after-work-v3", obligations } : null);
  return true;
 });
}

async function deferAfterWork(rt: StudioWorkRuntime, address: StudioAddress, actionId: string, tokenId: string, failure: boolean, expectedEpoch: string | null): Promise<void> {
 await rt.db.transaction(async (tx) => {
  const [before, action, fence] = await Promise.all([
   readStudioAfterWork(tx, address), failure ? Promise.resolve(null) : tx.get<Action>(hostedActionPath(address.accountId, actionId)), readStudioWorkFence(tx, address),
  ]);
  if (fence.state !== "active" || fence.epoch !== expectedEpoch) return;
  const obligation = before && Object.hasOwn(before.obligations, actionId) ? before.obligations[actionId] : undefined;
  if (!obligation || obligation.tokenId !== tokenId) return;
  if (!(await afterWorkAuthority(tx, address, actionId, tokenId, expectedEpoch)).allowed) return;
  if (!failure && (!action || action.id !== actionId || action.productionId !== address.productionId || (action.status !== "pending" && action.status !== "running"))) return;
  const failures = obligation.failures + (failure ? 1 : 0);
  const delay = failure ? Math.min(AFTER_WORK_RETRY_MAX_MS, AFTER_WORK_RETRY_MS * 2 ** Math.min(obligation.failures, 6)) : rt.leaseMs;
  const dueAtMs = rt.clock() + delay;
  if (!Number.isSafeInteger(failures) || !Number.isSafeInteger(dueAtMs)) throw new StateConflict("after-work retry overflow");
  writeAfterWork(tx, address, before, { format: "studio-after-work-v3", obligations: { ...before!.obligations, [actionId]: { ...obligation, dueAtMs, failures } } });
 });
}
/** The obligation of a production call that waits for work only another invocation can finish: it stays, with its failures as they were, due again after a pause. */
async function waitAfterWork(rt: StudioWorkRuntime, address: StudioAddress, actionId: string, tokenId: string, expectedEpoch: string | null): Promise<void> {
 await rt.db.transaction(async (tx) => {
  const [before, fence] = await Promise.all([readStudioAfterWork(tx, address), readStudioWorkFence(tx, address)]);
  if (fence.state !== "active" || fence.epoch !== expectedEpoch) return;
  const obligation = before && Object.hasOwn(before.obligations, actionId) ? before.obligations[actionId] : undefined;
  if (!obligation || obligation.tokenId !== tokenId) return;
  if (!(await afterWorkAuthority(tx, address, actionId, tokenId, expectedEpoch)).allowed) return;
  const dueAtMs = rt.clock() + STUDIO_WAITING_RETRY_MS;
  if (!Number.isSafeInteger(dueAtMs)) throw new StateConflict("after-work retry overflow");
  writeAfterWork(tx, address, before, { format: "studio-after-work-v3", obligations: { ...before!.obligations, [actionId]: { ...obligation, dueAtMs } } });
 });
}
/** Independently accepted obligations are distinct from tokens retained across a hold. */
async function afterWorkAuthority(reader: Pick<StateTransaction, "get">, address: StudioAddress, actionId: string, tokenId: string, epoch: string | null): Promise<{ readonly allowed: boolean; readonly scope?: StudioReplayScope; readonly release?: StudioReviewedResumeAct }> {
 const obligation = (await readStudioAfterWork(reader, address))?.obligations[actionId];
 if (!obligation || obligation.tokenId !== tokenId) return { allowed: false };
 const release = await readStudioReviewedRelease(reader, address, epoch);
 const action = await reader.get<Action>(hostedActionPath(address.accountId, actionId));
 if (obligation.fingerprint !== undefined && action !== null && obligation.fingerprint !== action.fingerprint) return { allowed: false };
 if (studioReleaseScope(obligation, epoch) === null) return { allowed: true, ...(release === null ? {} : { release }) };
 if (action === null || action.id !== actionId || action.productionId !== address.productionId) return { allowed: false };
 if (!studioAfterWorkHeld(obligation, actionId, action.fingerprint, epoch, release) && release !== null) {
  return { allowed: true, release, scope: { release, source: { kind: "after_work", actionId, tokenId } } };
 }
 return { allowed: false };
}
/** A held continuation needs a new owner-reviewed token, preserving any retained origin. */
async function rearmAfterWork(rt: StudioWorkRuntime, address: StudioAddress, actionId: string, tokenId: string, epoch: string, expectedRelease: StudioReviewedResumeAct, scope?: StudioReplayScope): Promise<void> {
 await rt.db.transaction(async (tx) => {
  const [before, action, fence] = await Promise.all([
   readStudioAfterWork(tx, address), tx.get<Action>(hostedActionPath(address.accountId, actionId)), readStudioWorkFence(tx, address),
  ]);
  if (fence.state !== "active" || fence.epoch !== epoch || !action || action.id !== actionId || action.productionId !== address.productionId
   || (action.status !== "succeeded" && action.status !== "failed")) return;
  const obligation = before?.obligations[actionId];
  if (!obligation || obligation.tokenId !== tokenId || (obligation.fingerprint !== undefined && obligation.fingerprint !== action.fingerprint)) return;
  const release = await readStudioReviewedRelease(tx, address, epoch);
  if (release === null || JSON.stringify(release) !== JSON.stringify(expectedRelease)
   || (scope !== undefined && studioAfterWorkHeld(obligation, actionId, action.fingerprint, epoch, release))) return;
  const dueAtMs = rt.clock();
  if (!Number.isSafeInteger(dueAtMs) || dueAtMs < 0) throw new StateConflict("invalid after-work time");
  let nextToken: string;
  do { nextToken = randomUUID(); } while (nextToken === tokenId);
  const origin = scope === undefined ? { authorizedEpoch: epoch, releaseHoldId: epoch } : {};
  writeAfterWork(tx, address, before, {
   format: "studio-after-work-v3", obligations: {
    ...before!.obligations, [actionId]: { ...obligation, ...origin, tokenId: nextToken, dueAtMs, failures: 0 },
   }
  });
 });
}



async function deliverAfterWork(rt: StudioWorkRuntime, address: StudioAddress, actionId: string, tokenId: string, expectedEpoch: string | null): Promise<void> {
 const authority = await afterWorkAuthority(rt.db, address, actionId, tokenId, expectedEpoch);
 if (!authority.allowed) return;
 try {
  const result = await rt.afterWork(address, actionId, expectedEpoch, authority.scope);
  if (result === "stopped") return;
  if (result === "held") {
   if (expectedEpoch === null || authority.release === undefined) throw new StateConflict("pre-hold after-work cannot be held");
   await rearmAfterWork(rt, address, actionId, tokenId, expectedEpoch, authority.release, authority.scope);
   return;
  }
 } catch (error) {
  if (error instanceof StudioProductionWaiting) { await waitAfterWork(rt, address, actionId, tokenId, expectedEpoch); return; }
  if (error instanceof StudioWorkStopped || error instanceof StudioFollowOnWaiting) return;
  await deferAfterWork(rt, address, actionId, tokenId, true, expectedEpoch);
  throw error;
 }
 await removeAfterWork(rt, address, actionId, tokenId, "terminal", expectedEpoch);
}

async function recoverAfterWork(rt: StudioWorkRuntime, address: StudioAddress, untilMs: number, expectedEpoch: string | null): Promise<void> {
 const saved = await readStudioAfterWork(rt.db, address);
 const entries = Object.entries(saved?.obligations ?? {}).sort(([a, x], [b, y]) => x.dueAtMs - y.dueAtMs || a.localeCompare(b));
 const production = await rt.db.get<Production>(hostedProductionPath(address.accountId, address.productionId));
 for (const [actionId, obligation] of entries) {
  if (rt.clock() >= untilMs) return;
  if (obligation.dueAtMs > rt.clock()) continue;
  await assertStudioWorkActive(rt.db, address, expectedEpoch);
  if (!(await afterWorkAuthority(rt.db, address, actionId, obligation.tokenId, expectedEpoch)).allowed) continue;
  const action = await rt.db.get<Action>(hostedActionPath(address.accountId, actionId));
  if (!action || action.id !== actionId || action.productionId !== address.productionId) await removeAfterWork(rt, address, actionId, obligation.tokenId, "missing", expectedEpoch);
  else if (action.status === "pending" || action.status === "running") {
   if (production && (production.status === "completed" || production.status === "cancelled")) {
    await retireAbandonedAfterWork(rt, address, actionId, obligation.tokenId, {
     productionId: production.id, productionRevision: production.revision, productionStatus: production.status, actionStatus: action.status, actionEpoch: action.epoch,
    }, expectedEpoch);
   } else await deferAfterWork(rt, address, actionId, obligation.tokenId, false, expectedEpoch);
  }
  else await deliverAfterWork(rt, address, actionId, obligation.tokenId, expectedEpoch);
 }
}

function terminalProduction(production: Production | null): boolean {
 return production?.status === "completed" || production?.status === "cancelled";
}

async function operationsOf(db: StateDatabase, address: StudioAddress): Promise<ProviderOperation[]> {
 const entries = await readOperationLedger(db, address.accountId, address.productionId);
 const operations: ProviderOperation[] = [];
 for (const entry of entries) {
  const operation = await db.get<ProviderOperation>(hostedOperationPath(address.accountId, entry.operationId));
  if (!operation || operation.id !== entry.operationId || operation.productionId !== address.productionId || operation.parentActionId !== entry.actionId) throw new StateConflict("open work ledger operation mismatch");
  operations.push(operation);
 }
 return operations;
}

type RecoveryGuard = (tx: StateTransaction, operation: ProviderOperation) => Promise<void>;

/** A consumed or legacy ambiguous dispatch can never be treated as unsent. */
async function markConsumedUnknown(rt: StudioWorkRuntime, address: StudioAddress, operation: ProviderOperation, guard: RecoveryGuard): Promise<void> {
 const path = hostedOperationPath(address.accountId, operation.id);
 await rt.db.transaction(async (tx) => {
  const current = await tx.get<ProviderOperation>(path);
  if (!current || current.id !== operation.id || current.productionId !== address.productionId ||
   current.parentActionId !== operation.parentActionId || current.dispatchNonce !== operation.dispatchNonce) throw new StateConflict("recovered operation moved");
  await guard(tx, current);
  if (current.state === "unknown" || current.state === "acknowledged" || current.state === "result_ready" || current.state === "settled") return;
  if (current.state !== "dispatching" || current.dispatchConsumed === false) throw new StateConflict("recovered operation moved");
  const transition = await prepareOperationIndexTransition(tx, address.accountId, current, "unknown");
  tx.set(path, { ...current, state: "unknown" } satisfies ProviderOperation);
  transition();
 });
}

async function reconcileReservation(rt: StudioWorkRuntime, address: StudioAddress, operation: ProviderOperation, guard: RecoveryGuard): Promise<number> {
 if (operation.state === "reserved" || (operation.state === "dispatching" && operation.dispatchConsumed === false)) {
  const repository = new OperationRepository(rt.db, address.accountId, { clock: rt.clock, maxClockSkewMs: rt.maxClockSkewMs, authority: recoveryAuthority });
  await repository.cancelReservedOperation(operation.id, {
   unconsumedDispatch: true,
   guard: async (tx, current) => {
    await guard(tx, current);
    if (current.state !== operation.state || current.dispatchNonce !== operation.dispatchNonce || current.dispatchConsumed !== operation.dispatchConsumed) throw new StateConflict("recovered operation moved");
   },
  });
  return 1;
 }
 if (operation.state === "dispatching") await markConsumedUnknown(rt, address, operation, guard);
 return 0;
}

async function reconcileTerminalReservations(rt: StudioWorkRuntime, address: StudioAddress, operations: readonly ProviderOperation[], untilMs: number): Promise<number> {
 let released = 0;
 for (const operation of operations) {
  if (rt.clock() >= untilMs) break;
  if (operation.state !== "reserved" && operation.state !== "dispatching") continue;
  const actionPath = hostedActionPath(address.accountId, operation.parentActionId);
  const [action, production] = await Promise.all([
   rt.db.get<Action>(actionPath),
   rt.db.get<Production>(hostedProductionPath(address.accountId, address.productionId)),
  ]);
  if (!action || action.productionId !== address.productionId || !production) throw new StateConflict("operation parent unavailable");
  if (!terminalProduction(production) && action.status !== "failed" && action.status !== "succeeded") continue;
  const guard: RecoveryGuard = async (tx, current) => {
   const parent = await tx.get<Action>(actionPath);
   const film = await tx.get<Production>(hostedProductionPath(address.accountId, address.productionId));
   if (!parent || parent.id !== operation.parentActionId || parent.productionId !== address.productionId || !film ||
    current.parentActionId !== parent.id || current.productionId !== address.productionId ||
    (!terminalProduction(film) && parent.status !== "failed" && parent.status !== "succeeded")) throw new StateConflict("terminal parent moved");
  };
  if (rt.clock() >= untilMs) break;
  released += await reconcileReservation(rt, address, operation, guard);
 }
 return released;
}

/** Reclaim only the non-paid interpreter action, then fence each reservation on that claim. */
async function reconcileInterpretation(rt: StudioWorkRuntime, address: StudioAddress, action: Action, untilMs: number, expectedEpoch: string | null): Promise<number> {
 if (action.kind !== STUDIO_INTERPRET_ACTION_KIND || action.paid || action.status !== "running" ||
  action.expiresAtMs === null || action.expiresAtMs > rt.clock() - rt.maxClockSkewMs || rt.clock() >= untilMs) return 0;
 const repository = new ProductionRepository(rt.db, address.accountId, { clock: rt.clock, maxClockSkewMs: rt.maxClockSkewMs });
 const production = await repository.getProduction(address.productionId);
 if (!production || terminalProduction(production) || rt.clock() >= untilMs) return 0;
 const lease = await repository.claim(address.productionId, action.id, production.revision, rt.workerId, randomUUID(), rt.leaseMs, expectedEpoch);
 if (!lease) return 0;
 const guard: RecoveryGuard = async (tx, operation) => {
  await assertStudioWorkActive(tx, address, expectedEpoch);
  const current = await tx.get<Action>(hostedActionPath(address.accountId, action.id));
  const film = await tx.get<Production>(hostedProductionPath(address.accountId, address.productionId));
  assertStudioLease(current, lease, address.productionId, rt.clock(), rt.maxClockSkewMs);
  if (!film || terminalProduction(film) || film.revision !== production.revision || operation.productionId !== address.productionId || operation.parentActionId !== action.id) throw new StateConflict("interpretation claim moved");
 };
 let released = 0;
 let mayHaveBeenSent = false;
 for (const operation of await operationsOf(rt.db, address)) {
  if (operation.parentActionId !== action.id) continue;
  if ((operation.state === "dispatching" && operation.dispatchConsumed !== false) ||
   operation.state === "unknown" || operation.state === "acknowledged" || operation.state === "result_ready" ||
   (operation.state === "settled" && operation.accounting?.basis !== "proven_not_submitted")) mayHaveBeenSent = true;
  if (operation.state === "reserved" || operation.state === "dispatching") {
   if (rt.clock() >= untilMs) return released;
   released += await reconcileReservation(rt, address, operation, guard);
  }
 }
 if (rt.clock() >= untilMs) return released;
 const tokenId = await armAfterWork(rt, address, action.id, untilMs, expectedEpoch);
 if (tokenId === null) return released;
 await repository.finish({
  productionId: address.productionId, expectedRevision: production.revision, lease, outcome: "failed",
  result: { outcome: "error", message: mayHaveBeenSent ? "A request may have been sent. Check its cost before trying again." : "The request stopped before it was sent." },
  nextStatus: production.status === "awaiting_review" ? "awaiting_review" : "active", nextState: production.state,
 });
 await deliverAfterWork(rt, address, action.id, tokenId, expectedEpoch);
 return released;
}

interface ReconcileRecord extends StudioOxenReconcileState {
 readonly format: "studio-oxen-reconcile-v2";
 readonly attempts: number;
 readonly nextAtMs: number;
 readonly claimId: string | null;
 readonly untilMs: number;
 readonly legacyFailure?: { readonly responseDigest: string; readonly status: "failed" | "cancelled"; readonly httpStatus: number };
}
interface LegacyReconcileRecord {
 readonly format: "studio-oxen-reconcile-v1";
 readonly attempts: number;
 readonly nextAtMs: number;
 readonly claimId: string | null;
 readonly untilMs: number;
}
interface LegacyPartialFailureRecord extends Omit<ReconcileRecord, "failure"> {
 readonly failure: { readonly responseDigest: string; readonly status: "failed" | "cancelled"; readonly httpStatus: number };
}

function checkedReconcileState(state: StudioOxenReconcileState): void {
 const text = (value: unknown) => typeof value === "string" && value.length > 0 && Buffer.byteLength(value, "utf8") <= 500;
 if (!state || typeof state !== "object" ||
  (state.job !== null && (!state.job || !text(state.job.providerJobId) || !text(state.job.acknowledgementDigest))) ||
  (state.ready !== null && (!state.ready || !text(state.ready.resultDigest) || !text(state.ready.responseDigest) ||
   !Number.isSafeInteger(state.ready.httpStatus) || state.ready.httpStatus < 100 || state.ready.httpStatus > 599 || !state.job)) ||
  (state.failure !== null && (!state.failure || !text(state.failure.providerJobId) || !text(state.failure.responseDigest) ||
   !Number.isSafeInteger(state.failure.responseBytes) || state.failure.responseBytes < 1 || state.failure.responseBytes > 1_048_576 ||
   !Number.isSafeInteger(state.failure.recordedAtMs) || state.failure.recordedAtMs < 0 ||
   (state.failure.status !== "failed" && state.failure.status !== "cancelled") ||
   !Number.isSafeInteger(state.failure.httpStatus) || state.failure.httpStatus < 100 || state.failure.httpStatus > 599 ||
   state.ready !== null || !state.job || state.job.providerJobId !== state.failure.providerJobId)) ||
  (state.held !== null && !text(state.held))) throw new StateConflict("invalid reconciliation checkpoint");
}

async function readReconcile(reader: Pick<StateTransaction, "get">, path: string): Promise<ReconcileRecord | null> {
 const saved = await reader.get<ReconcileRecord | LegacyReconcileRecord | LegacyPartialFailureRecord>(path);
 if (saved === null) return null;
 if ((saved.format !== "studio-oxen-reconcile-v1" && saved.format !== "studio-oxen-reconcile-v2") ||
  !Number.isSafeInteger(saved.attempts) || saved.attempts < 0 || !Number.isSafeInteger(saved.nextAtMs) || saved.nextAtMs < 0 ||
  !Number.isSafeInteger(saved.untilMs) || saved.untilMs < 0 || (saved.claimId !== null && (typeof saved.claimId !== "string" || !saved.claimId))) throw new StateConflict("invalid reconciliation claim");
 let current: ReconcileRecord;
 if (saved.format === "studio-oxen-reconcile-v1") {
  current = { ...saved, format: "studio-oxen-reconcile-v2", job: null, ready: null, failure: null, held: null };
 } else {
  const failure = saved.failure;
  if (failure && (!("providerJobId" in failure) || !("responseBytes" in failure) || !("recordedAtMs" in failure))) {
   if (typeof failure.responseDigest !== "string" || !failure.responseDigest ||
    (failure.status !== "failed" && failure.status !== "cancelled") ||
    !Number.isSafeInteger(failure.httpStatus) || failure.httpStatus < 100 || failure.httpStatus > 599) throw new StateConflict("invalid legacy reconciliation failure");
   current = { ...saved, failure: null, legacyFailure: failure };
  } else current = { ...saved, failure: (failure ?? null) as StudioOxenReconcileState["failure"] };
 }
 checkedReconcileState(current);
 return current;
}

async function reconcileOxen(rt: StudioWorkRuntime, address: StudioAddress, operation: ProviderOperation, untilMs: number, expectedEpoch: string | null): Promise<void> {
 if ((operation.endpointId ?? operation.provider) !== "oxen.video" || rt.clock() >= untilMs) return;
 const operationPath = hostedOperationPath(address.accountId, operation.id);
 const path = `${operationPath}/studioReconcile/current`;
 if (operation.state === "result_ready" || operation.state === "settled") {
  await rt.db.transaction(async (tx) => {
   const current = await tx.get<ProviderOperation>(operationPath);
   const saved = await readReconcile(tx, path);
   if (saved && current && current.productionId === address.productionId && (current.state === "result_ready" || current.state === "settled")) tx.delete(path);
  });
  return;
 }
 if (operation.state !== "unknown" && operation.state !== "acknowledged") return;
 const claimId = randomUUID();
 const claim = await rt.db.transaction(async (tx) => {
  const current = await tx.get<ProviderOperation>(operationPath);
  const saved = await readReconcile(tx, path);
  const parent = current ? await tx.get<Action>(hostedActionPath(address.accountId, current.parentActionId)) : null;
  const film = await tx.get<Production>(hostedProductionPath(address.accountId, address.productionId));
  if (!current || current.productionId !== address.productionId || current.id !== operation.id ||
   (current.endpointId ?? current.provider) !== "oxen.video" || !parent || parent.id !== current.parentActionId ||
   parent.productionId !== address.productionId || !film || film.id !== address.productionId) return null;
  const parentTerminal = terminalProduction(film) || parent.status === "succeeded" || parent.status === "failed";
  if (current.state !== "unknown" && !(parentTerminal && current.state === "acknowledged")) return null;
  if (saved?.legacyFailure || (current.state === "unknown" && saved?.failure)) return null;
  const now = rt.clock();
  if (now >= untilMs || (saved && (saved.nextAtMs > now || (saved.claimId !== null && saved.untilMs > now - rt.maxClockSkewMs)))) return null;
  const attempts = (saved?.attempts ?? 0) + 1;
  const claimUntil = now + rt.leaseMs;
  if (!Number.isSafeInteger(attempts) || !Number.isSafeInteger(claimUntil)) throw new StateConflict("reconciliation claim overflow");
  const next: ReconcileRecord = { format: "studio-oxen-reconcile-v2", attempts, nextAtMs: saved?.nextAtMs ?? 0, claimId, untilMs: claimUntil, job: saved?.job ?? null, ready: saved?.ready ?? null, failure: saved?.failure ?? null, held: saved?.held ?? null };
  assertStateMutationBudget([next]);
  if (saved) tx.set(path, next); else tx.create(path, next);
  return { operation: current, claim: next, parentTerminal, parentStatus: parent.status, productionStatus: film.status };
 });
 if (!claim) return;
 let authorized = false;
 const guard = async (tx: StateTransaction): Promise<void> => {
  await assertStudioWorkActive(tx, address, expectedEpoch);
  const current = await tx.get<ProviderOperation>(operationPath);
  const saved = await readReconcile(tx, path);
  const parent = await tx.get<Action>(hostedActionPath(address.accountId, claim.operation.parentActionId));
  const film = await tx.get<Production>(hostedProductionPath(address.accountId, address.productionId));
  const reservation = await tx.get<Reservation>(reservationPath(address.accountId, operation.id));
  const parentTerminal = !!parent && !!film && (terminalProduction(film) || parent.status === "succeeded" || parent.status === "failed");
  if (!current || current.id !== operation.id || current.productionId !== address.productionId ||
   current.parentActionId !== claim.operation.parentActionId || (current.state !== "unknown" && !(claim.parentTerminal && current.state === "acknowledged")) ||
   !current.dispatchNonce || current.dispatchNonce !== claim.operation.dispatchNonce || current.transportDigest !== claim.operation.transportDigest ||
   current.provider !== claim.operation.provider || current.model !== claim.operation.model || current.maximumMicros !== claim.operation.maximumMicros ||
   current.credentialRevision !== claim.operation.credentialRevision || (current.endpointId ?? current.provider) !== "oxen.video" ||
   !parent || parent.id !== claim.operation.parentActionId || parent.productionId !== address.productionId || parent.status !== claim.parentStatus ||
   !film || film.id !== address.productionId || film.status !== claim.productionStatus || parentTerminal !== claim.parentTerminal ||
   !reservation || reservation.actionId !== operation.id || reservation.productionId !== address.productionId ||
   reservation.status !== "reserved" || reservation.actualMicros !== null || reservation.settlementEvidence !== null ||
   reservation.maximumMicros !== current.maximumMicros || !saved || saved.claimId !== claimId ||
   saved.untilMs !== claim.claim.untilMs || saved.untilMs <= rt.clock() + rt.maxClockSkewMs) throw new StateConflict("reconciliation claim moved");
  if (current.state === "acknowledged" && ((claim.operation.state === "acknowledged" && current.providerJobId !== claim.operation.providerJobId) ||
   (claim.operation.state === "unknown" && current.providerJobId !== saved.job?.providerJobId) ||
   (saved.job !== null && current.providerJobId !== saved.job.providerJobId))) throw new StateConflict("reconciliation job moved");
  authorized = true;
 };
 const save = async (next: StudioOxenReconcileState): Promise<void> => {
  checkedReconcileState(next);
  await rt.db.transaction(async (tx) => {
   await guard(tx);
   const current = await readReconcile(tx, path);
   const live = await tx.get<ProviderOperation>(operationPath);
   if (!current) throw new StateConflict("reconciliation claim missing");
   if (!live || (live.state === "acknowledged" && next.job !== null && next.job.providerJobId !== live.providerJobId)) throw new StateConflict("reconciliation job moved");
   if (current.job && (!next.job || current.job.providerJobId !== next.job.providerJobId || current.job.acknowledgementDigest !== next.job.acknowledgementDigest)) throw new StateConflict("reconciliation job changed");
   if (current.ready && (!next.ready || current.ready.resultDigest !== next.ready.resultDigest || current.ready.responseDigest !== next.ready.responseDigest || current.ready.httpStatus !== next.ready.httpStatus)) throw new StateConflict("reconciliation result changed");
   if (current.failure && (!next.failure || current.failure.providerJobId !== next.failure.providerJobId ||
    current.failure.responseDigest !== next.failure.responseDigest || current.failure.responseBytes !== next.failure.responseBytes ||
    current.failure.status !== next.failure.status || current.failure.httpStatus !== next.failure.httpStatus ||
    current.failure.recordedAtMs !== next.failure.recordedAtMs)) throw new StateConflict("reconciliation failure changed");
   const updated: ReconcileRecord = { ...current, job: next.job, ready: next.ready, failure: next.failure, held: next.held };
   assertStateMutationBudget([updated]);
   tx.set(path, updated);
  });
 };
 let error: unknown = null, outcome: StudioReconcileResult = "pending";
 try {
  if (rt.clock() + rt.maxClockSkewMs >= claim.claim.untilMs) throw new StateConflict("reconciliation lease unavailable");
  if (rt.clock() < untilMs) outcome = await rt.reconcileUnknown(address, claim.operation, guard, { job: claim.claim.job, ready: claim.claim.ready, failure: claim.claim.failure, held: claim.claim.held }, save, { admissionUntilMs: untilMs, claimUntilMs: claim.claim.untilMs });
 } catch (caught) { error = caught; }
 await rt.db.transaction(async (tx) => {
  const saved = await readReconcile(tx, path);
  const current = await tx.get<ProviderOperation>(operationPath);
  if (!saved || saved.claimId !== claimId || saved.untilMs !== claim.claim.untilMs || saved.untilMs <= rt.clock() + rt.maxClockSkewMs) return;
  if (current && (current.state === "result_ready" || current.state === "settled")) { tx.delete(path); return; }
  if (!current) throw new StateConflict("reconciliation operation missing");
  if (outcome === "pending" && error === null && !authorized) {
   tx.set(path, { ...saved, attempts: saved.attempts - 1, claimId: null, untilMs: 0, nextAtMs: claim.claim.nextAtMs } satisfies ReconcileRecord);
   return;
  }
  const delay = Math.min(OXEN_BACKOFF_MAX_MS, OXEN_BACKOFF_MS * 2 ** Math.min(saved.attempts - 1, 11));
  const nextAtMs = rt.clock() + delay;
  if (!Number.isSafeInteger(nextAtMs)) throw new StateConflict("reconciliation backoff overflow");
  tx.set(path, { ...saved, claimId: null, untilMs: 0, nextAtMs } satisfies ReconcileRecord);
 });
 if (error !== null) throw error;
}

interface LegacyReleaseCursor {
 readonly format: "studio-release-refresh-v1";
 readonly release: string;
 readonly accounts: Readonly<Record<string, { readonly done: number; readonly last: string | null }>>;
}
interface ReleaseCursor {
 readonly format: "studio-release-refresh-v2";
 readonly releaseKey: string;
 readonly cycle: number;
 readonly accountAfter: string | null;
 readonly current: { readonly accountId: string; readonly productionAfter: string | null } | null;
 readonly refreshed: number;
 readonly pending: number;
 readonly complete: boolean;
 /** The incarnation whose scan this is. A cursor another incarnation wrote is another scan: it is read as not started and written over in place. */
 readonly incarnation: string;
 /** Productions this incarnation found waiting for their owner (a work epoch) or busy: counted apart from the retries, so a scan with only these left can finish. */
 readonly waiting: number;
 /** Productions whose owed checks the refresh ran once and did not record (they did not pass): left owed for the owner's next act, counted apart from the retries so the scan can finish. */
 readonly owed: number;
}
type StoredReleaseCursor = LegacyReleaseCursor | ReleaseCursor;
/** A marker the refresh wrote, always stamped with the incarnation it was written under. The first marker format carries none and is read as absent. */
type RefreshMarker =
 | { readonly format: "studio-release-refresh-marker-v2"; readonly state: "done"; readonly atMs: number; readonly incarnation: string }
 | { readonly format: "studio-release-refresh-marker-v2"; readonly state: "failed"; readonly attempts: number; readonly nextAtMs: number; readonly incarnation: string }
 | { readonly format: "studio-release-refresh-marker-v2"; readonly state: "waiting"; readonly atMs: number; readonly incarnation: string }
 | { readonly format: "studio-release-refresh-marker-v2"; readonly state: "owed"; readonly atMs: number; readonly incarnation: string };
/** What a stored marker may be: this format, or the first one (v1), which no incarnation wrote. */
type StoredRefreshMarker = RefreshMarker | { readonly format: "studio-release-refresh-marker-v1"; readonly state: string };

/** The document that holds one release key's refresh cursor. */
export function studioReleaseRefreshPath(release: string): string {
 if (!/^sha256:[a-f0-9]{64}$/.test(release)) throw new StateConflict("invalid release key");
 return `studioReleaseRefresh/${release.slice(7)}`;
}

function refreshCursor(value: StoredReleaseCursor | null, release: string, incarnation: string): ReleaseCursor {
 const initial: ReleaseCursor = { format: "studio-release-refresh-v2", releaseKey: release, cycle: 0, accountAfter: null, current: null, refreshed: 0, pending: 0, complete: false, incarnation, waiting: 0, owed: 0 };
 if (value === null) return initial;
 if (value.format === "studio-release-refresh-v1") {
  if (value.release !== release || !value.accounts || typeof value.accounts !== "object" || Array.isArray(value.accounts)) throw new StateConflict("invalid legacy release cursor");
  for (const progress of Object.values(value.accounts)) {
   if (!progress || !Number.isSafeInteger(progress.done) || progress.done < 0 ||
    (progress.last !== null && (typeof progress.last !== "string" || !progress.last)) ||
    (progress.done === 0) !== (progress.last === null)) throw new StateConflict("invalid legacy release progress");
  }
  return initial;
 }
 if (value.format === "studio-release-refresh-v2" && value.releaseKey === release && value.incarnation !== incarnation) return initial;
 if (value.format !== "studio-release-refresh-v2" || value.releaseKey !== release ||
  !Number.isSafeInteger(value.waiting) || value.waiting < 0 || !Number.isSafeInteger(value.owed) || value.owed < 0 ||
  !Number.isSafeInteger(value.cycle) || value.cycle < 0 ||
  !Number.isSafeInteger(value.refreshed) || value.refreshed < 0 ||
  !Number.isSafeInteger(value.pending) || value.pending < 0 || typeof value.complete !== "boolean" ||
  (value.accountAfter !== null && (typeof value.accountAfter !== "string" || !value.accountAfter)) ||
  (value.current !== null && (!value.current || typeof value.current.accountId !== "string" || !value.current.accountId ||
   (value.current.productionAfter !== null && (typeof value.current.productionAfter !== "string" || !value.current.productionAfter)) ||
   (value.accountAfter !== null && value.current.accountId <= value.accountAfter))) ||
  (value.complete && value.current !== null)) throw new StateConflict("invalid release cursor");
 return value;
}

function checkedMarker(marker: StoredRefreshMarker | null, incarnation: string): RefreshMarker | null {
 if (marker === null) return null;
 if (marker.format === "studio-release-refresh-marker-v1") return null;
 if (marker.format !== "studio-release-refresh-marker-v2") throw new StateConflict("invalid release marker");
 // A marker another incarnation wrote says nothing about this one: the scan reads it as absent and writes over it, in place.
 if (marker.incarnation !== incarnation) return null;
 if (marker.state === "done" || marker.state === "waiting" || marker.state === "owed") {
  if (!Number.isSafeInteger(marker.atMs) || marker.atMs < 0) throw new StateConflict("invalid release marker");
 } else if (marker.state === "failed") {
  if (!Number.isSafeInteger(marker.attempts) || marker.attempts < 1 || !Number.isSafeInteger(marker.nextAtMs) || marker.nextAtMs < 0) throw new StateConflict("invalid release marker");
 } else throw new StateConflict("invalid release marker");
 return marker;
}

function sameCursor(a: ReleaseCursor, b: ReleaseCursor): boolean {
 return a.cycle === b.cycle && a.accountAfter === b.accountAfter && a.complete === b.complete && a.waiting === b.waiting && a.owed === b.owed &&
  a.refreshed === b.refreshed && a.pending === b.pending &&
  a.current?.accountId === b.current?.accountId && a.current?.productionAfter === b.current?.productionAfter;
}

async function moveCursor(rt: StudioWorkRuntime, expected: ReleaseCursor, next: ReleaseCursor): Promise<ReleaseCursor | null> {
 const path = studioReleaseRefreshPath(rt.releaseKey);
 return rt.db.transaction(async (tx) => {
  const stored = await tx.get<StoredReleaseCursor>(path);
  if (!sameCursor(refreshCursor(stored, rt.releaseKey, rt.refreshIncarnationId ?? ""), expected)) return null;
  refreshCursor(next, rt.releaseKey, rt.refreshIncarnationId ?? "");
  assertStateMutationBudget([next]);
  if (stored === null) tx.create(path, next); else tx.set(path, next);
  return next;
 });
}

type RefreshOutcome = "done" | "pending" | "success" | "failure" | "skipped" | "waiting" | "owed";

/** The attempts one incarnation made on one production: the ids of the free actions the refresh ran and did not record. Another incarnation's document reads as empty. */
interface StoredRefreshAttempts { readonly format: "studio-release-refresh-attempts-v1"; readonly incarnation: string; readonly actionIds: readonly string[] }
function attemptsPathOf(rt: StudioWorkRuntime, address: StudioAddress): string {
 return `${hostedProductionPath(address.accountId, address.productionId)}/releaseRefreshAttempts/${rt.releaseKey.slice(7)}`;
}
function checkedAttempts(raw: StoredRefreshAttempts | null, incarnation: string): readonly string[] {
 if (raw === null) return [];
 if (raw.format !== "studio-release-refresh-attempts-v1" || typeof raw.incarnation !== "string" || !Array.isArray(raw.actionIds) || raw.actionIds.some((id) => typeof id !== "string" || id.length === 0)) throw new StateConflict("invalid release refresh attempts");
 return raw.incarnation === incarnation ? raw.actionIds : [];
}
/** The write the refresh's delete transaction makes: the id is appended once, read and written in the caller's transaction. */
function recordAttempt(rt: StudioWorkRuntime, address: StudioAddress, incarnation: string) {
 const path = attemptsPathOf(rt, address);
 return async (tx: StateTransaction, actionId: string): Promise<void> => {
  const stored = await tx.get<StoredRefreshAttempts>(path);
  const ids = checkedAttempts(stored, incarnation);
  if (ids.includes(actionId)) return;
  const next: StoredRefreshAttempts = { format: "studio-release-refresh-attempts-v1", incarnation, actionIds: [...ids, actionId] };
  assertStateMutationBudget([next]);
  if (stored === null) tx.create(path, next); else tx.set(path, next);
 };
}

async function recordRefresh(rt: StudioWorkRuntime, expected: ReleaseCursor, address: StudioAddress, outcome: RefreshOutcome): Promise<{ readonly cursor: ReleaseCursor; readonly refreshed: boolean } | null> {
 const path = studioReleaseRefreshPath(rt.releaseKey);
 const markerPath = `${hostedProductionPath(address.accountId, address.productionId)}/releaseRefresh/${rt.releaseKey.slice(7)}`;
 const incarnation = rt.refreshIncarnationId ?? "";
 return rt.db.transaction(async (tx) => {
  const stored = await tx.get<StoredReleaseCursor>(path);
  const rawMarker = await tx.get<StoredRefreshMarker>(markerPath);
  const marker = checkedMarker(rawMarker, incarnation);
  const fence = await readStudioWorkFence(tx, address);
  // A production that is paused, archived or under a work epoch waits for its owner (the epoch never returns to null), read here in the transaction that records it, so a fence
  // that moved since the scan read it decides the outcome. One that is free again after a scan saw it waiting is tried again next cycle.
  const ownerWait = !(fence.state === "active" && fence.epoch === null);
  // A stored terminal marker keeps its class: an owed production that is paused later is still counted owed every cycle, and only an unmarked or failed one is reclassified by the fence.
  if (ownerWait && outcome !== "skipped" && outcome !== "done" && (marker === null || marker.state === "failed")) outcome = "waiting";
  const cursor = refreshCursor(stored, rt.releaseKey, incarnation);
  if (!sameCursor(cursor, expected) || cursor.current?.accountId !== address.accountId) return null;
  if (cursor.current.productionAfter !== null && address.productionId <= cursor.current.productionAfter) throw new StateConflict("release cursor cannot move backward");
  if (outcome === "done" && marker?.state !== "done") throw new StateConflict("release marker moved");
  let newlyRefreshed = false, pending = false, waiting = false, owed = false;
  let nextMarker: RefreshMarker | null = null;
  // A terminal marker of this incarnation (done, owed, waiting) is never replaced. A visit that finds one still counts what it is: owed and waiting every cycle.
  const terminal = marker !== null && marker.state !== "failed";
  if (outcome === "owed") {
   owed = true;
   if (!terminal) nextMarker = { format: "studio-release-refresh-marker-v2", state: "owed", atMs: rt.clock(), incarnation };
  } else if (outcome === "waiting") {
   waiting = true;
   if (!terminal) nextMarker = { format: "studio-release-refresh-marker-v2", state: "waiting", atMs: rt.clock(), incarnation };
  } else if (!terminal) {
   if (outcome === "success") {
    newlyRefreshed = true;
    nextMarker = { format: "studio-release-refresh-marker-v2", state: "done", atMs: rt.clock(), incarnation };
   } else if (outcome === "failure") {
    const previousAttempts = marker?.state === "failed" ? marker.attempts : 0;
    const attempts = previousAttempts + 1;
    const nextAtMs = rt.clock() + Math.min(REFRESH_BACKOFF_MAX_MS, REFRESH_BACKOFF_MS * 2 ** Math.min(previousAttempts, 11));
    if (!Number.isSafeInteger(attempts) || !Number.isSafeInteger(nextAtMs)) throw new StateConflict("release refresh retry overflow");
    nextMarker = { format: "studio-release-refresh-marker-v2", state: "failed", attempts, nextAtMs, incarnation };
    pending = true;
   } else if (outcome === "pending") pending = true;
  }
  const next: ReleaseCursor = {
   ...cursor,
   current: { accountId: address.accountId, productionAfter: address.productionId },
   refreshed: cursor.refreshed + (newlyRefreshed ? 1 : 0),
   pending: cursor.pending + (pending ? 1 : 0),
   waiting: cursor.waiting + (waiting ? 1 : 0),
   owed: cursor.owed + (owed ? 1 : 0),
  };
  if (!Number.isSafeInteger(next.refreshed) || !Number.isSafeInteger(next.pending)) throw new StateConflict("release refresh count overflow");
  assertStateMutationBudget(nextMarker ? [next, nextMarker] : [next]);
  if (nextMarker) { if (rawMarker === null) tx.create(markerPath, nextMarker); else tx.set(markerPath, nextMarker); }
  if (stored === null) tx.create(path, next); else tx.set(path, next);
  return { cursor: next, refreshed: newlyRefreshed };
 });
}

/**
 * What one scan observed, for the sweep's report line: how many times it moved the cursor or recorded a production (a read of a page is not
 * progress, because the cursor does not move until a production is reached), and whether the cursor or an account page could not be read.
 */
export interface StudioRefreshTrace { advanced: number; unavailable: boolean }

/** What the sweep read of the release's refresh before it split its budget: the one cursor read, and whether the deploy generation still names this process. */
export interface StudioRefreshOpening {
 /** The budget only the refresh may use: none once the scan finished for this release, or when a later deploy has superseded this process. */
 readonly windowMs: number;
 /** The scan finished for this release, as that cursor read saw it. A finished scan never reopens for the same key. */
 readonly complete: boolean;
 readonly superseded: boolean;
 /** The deploy generation could not be read, so whether this process is current is not known: nothing is scanned, and the scan is not reported complete. */
 readonly unavailable?: true;
 /** The release incarnation the store records for this release key, as the opening read it. Null: the store names none, so the refresh is unavailable and writes nothing. */
 readonly incarnation?: string | null;
}

/**
 * The incarnation id this process's scan bookkeeping carries: "local" where no reader is bound (the test seam), null when the store names none for this release key (fail-closed),
 * undefined when the read itself failed. A failed read says nothing about the record, so it is retried by the next sweep and never reported as a missing incarnation.
 */
async function resolveIncarnation(rt: StudioWorkRuntime): Promise<string | null | undefined> {
 if (rt.refreshIncarnation === undefined) return "local";
 try { return await rt.refreshIncarnation(rt.db); } catch { return undefined; }
}

/** The cursor is a scan position, not proof of success. Failed checks remain pending for a later cycle. */
export async function refreshStudioReleases(rt: StudioWorkRuntime, options: { readonly untilMs: number; readonly trace?: StudioRefreshTrace; readonly opening?: StudioRefreshOpening }): Promise<StudioWorkSweep["refresh"]> {
 if (!rt.refreshChecks || !rt.accountsPage || !rt.refreshFence) return { state: "unavailable", refreshed: 0, failed: 0 };
 if (!Number.isSafeInteger(options.untilMs) || options.untilMs < 0) throw new StateConflict("invalid release refresh deadline");
 if (options.opening?.superseded === true) return { state: "superseded", refreshed: 0, failed: 0 };
 if (options.opening?.unavailable === true) {
  rt.log("studio release refresh state unavailable");
  if (options.trace) options.trace.unavailable = true;
  return { state: "partial", refreshed: 0, failed: 1 };
 }
 const incarnation = options.opening?.incarnation !== undefined ? options.opening.incarnation : await resolveIncarnation(rt);
 if (incarnation === undefined) {
  rt.log("studio release refresh state unavailable");
  if (options.trace) options.trace.unavailable = true;
  return { state: "partial", refreshed: 0, failed: 1 };
 }
 if (incarnation === null) {
  rt.log("studio release refresh incarnation unavailable");
  return { state: "unavailable", refreshed: 0, failed: 0 };
 }
 if (options.opening?.complete === true) return { state: "complete", refreshed: 0, failed: 0 };
 // Every transaction the scan opens, and every one the port opens on the database it is handed, reads the deploy generation first. The fence goes around the
 // store itself, under the live feed, so the feed's own follow-up write of each commit is fenced too and cannot notify a page after a later deploy.
 const inner = studioLiveInner(rt.db);
 const fencedInner = studioRefreshFencedDatabase(inner, rt.refreshFence);
 const feed = inner === rt.db ? null : withStudioLiveFeed(fencedInner, { clock: rt.clock });
 const fenced: StudioWorkRuntime = { ...rt, db: feed ?? fencedInner, refreshIncarnationId: incarnation };
 const tally: { refreshed: number; failed: number; waiting?: number } = { refreshed: 0, failed: 0 };
 try { return await scanReleases(fenced, options, tally, rt.db); }
 catch (error) {
  if (!(error instanceof StudioRefreshSuperseded)) throw error;
  rt.log("studio release refresh superseded by a later deploy");
  return { state: "superseded", ...tally };
 } finally {
  // The feed's writes are not waited for by the transaction that scheduled them: they finish, or are refused by the fence, before the sweep reports.
  if (feed !== null) await feed.flushLive();
 }
}

async function scanReleases(rt: StudioWorkRuntime, options: { readonly untilMs: number; readonly trace?: StudioRefreshTrace }, tally: { refreshed: number; failed: number; waiting?: number }, releaseDb: StateDatabase): Promise<StudioWorkSweep["refresh"]> {
 if (!rt.refreshChecks || !rt.accountsPage) return { state: "unavailable", refreshed: 0, failed: 0 };
 const incarnation = rt.refreshIncarnationId ?? "";
 const path = studioReleaseRefreshPath(rt.releaseKey);
 let announced = false;
 const move = async (expected: ReleaseCursor, next: ReleaseCursor): Promise<ReleaseCursor | null> => {
  const saved = await moveCursor(rt, expected, next);
  if (saved !== null && options.trace) options.trace.advanced++;
  return saved;
 };
 while (rt.clock() < options.untilMs) {
  let cursor: ReleaseCursor;
  try { cursor = refreshCursor(await rt.db.get<StoredReleaseCursor>(path), rt.releaseKey, incarnation); }
  catch { rt.log("studio release refresh cursor unavailable"); if (options.trace) options.trace.unavailable = true; return { state: "partial", refreshed: tally.refreshed, failed: tally.failed + 1 }; }
  if (cursor.complete) return { state: "complete", ...tally };
  if (options.untilMs - rt.clock() < REFRESH_PAGE_BUDGET_MS) return { state: "partial", ...tally };
  let page: readonly string[];
  try {
   page = await rt.accountsPage(cursor.accountAfter, REFRESH_PAGE_SIZE);
   if (!Array.isArray(page) || page.length > REFRESH_PAGE_SIZE || page.some((id, i) =>
    typeof id !== "string" || !id || (cursor.accountAfter !== null && id <= cursor.accountAfter) || (i > 0 && id <= page[i - 1]!))) throw new StateConflict("invalid account page");
  } catch {
   rt.log("studio release refresh accounts unavailable");
   if (options.trace) options.trace.unavailable = true;
   return { state: "partial", refreshed: tally.refreshed, failed: tally.failed + 1 };
  }
  if (cursor.current && page.length === 0) return { state: "partial", refreshed: tally.refreshed, failed: tally.failed + 1 };
  const accounts = cursor.current
   ? [cursor.current.accountId, ...page.filter((id) => id > cursor.current!.accountId)]
   : page;
  let moved = false;
  for (const accountId of accounts) {
   if (rt.clock() >= options.untilMs) return { state: "partial", ...tally };
   if (cursor.current === null) {
    const next = await move(cursor, { ...cursor, current: { accountId, productionAfter: null } });
    if (!next) { moved = true; break; }
    cursor = next;
   }
   if (cursor.current === null || cursor.current.accountId !== accountId) { moved = true; break; }
   let productions: readonly string[];
   try {
    productions = [...await rt.productions(accountId)].sort();
    if (new Set(productions).size !== productions.length || productions.some((id) => typeof id !== "string" || !id)) throw new StateConflict("invalid production index");
   } catch {
    rt.log("studio release refresh account unavailable");
    tally.failed++;
    const next = await move(cursor, { ...cursor, accountAfter: accountId, current: null, pending: cursor.pending + 1 });
    if (!next) moved = true;
    else cursor = next;
    if (moved) break;
    continue;
   }
   for (const productionId of productions) {
    const current = cursor.current;
    if (current === null || current.accountId !== accountId) { moved = true; break; }
    if (current.productionAfter !== null && productionId <= current.productionAfter) continue;
    if (rt.clock() >= options.untilMs) return { state: "partial", ...tally };
    const address = { accountId, productionId };
    const markerPath = `${hostedProductionPath(accountId, productionId)}/releaseRefresh/${rt.releaseKey.slice(7)}`;
    let marker: RefreshMarker | null;
    let workFence: StudioWorkFence;
    let skipped: boolean;
    let attemptedIds: readonly string[];
    try {
     const [rawMarker, fence, production, rawAttempts] = await Promise.all([rt.db.get<StoredRefreshMarker>(markerPath), readStudioWorkFence(rt.db, address), rt.db.get<Production>(hostedProductionPath(accountId, productionId)), rt.db.get<StoredRefreshAttempts>(attemptsPathOf(rt, address))]);
     marker = checkedMarker(rawMarker, incarnation);
     attemptedIds = checkedAttempts(rawAttempts, incarnation);
     skipped = production !== null && (!isStudioState(production.state) || production.status === "completed" || production.status === "cancelled");
     workFence = fence;
    } catch {
     rt.log(`studio release refresh failed: ${productionId}`);
     tally.failed++;
     const next = await move(cursor, { ...cursor, current: { accountId, productionAfter: productionId }, pending: cursor.pending + 1 });
     if (!next) { moved = true; break; }
     cursor = next;
     continue;
    }
    let outcome: RefreshOutcome;
    if (skipped) outcome = "skipped";
    else if (marker?.state === "done") outcome = "done";
    else if (marker?.state === "owed") outcome = "owed";
    // Waiting (busy), paused, archived or under a work epoch: no port call. Only the owner's acts bring its checks back (a busy one: also the next incarnation).
    else if (marker?.state === "waiting" || !(workFence.state === "active" && workFence.epoch === null)) outcome = "waiting";
    else if (marker?.state === "failed" && marker.nextAtMs > rt.clock()) outcome = "pending";
    else {
     if (rt.clock() >= options.untilMs) return { state: "partial", ...tally };
     if (!announced) {
      // The cursor is written again, unchanged, through the fenced store: a superseded process stops here, and a sweep that has written it reports so before its first measurement, which can take minutes.
      const written = await move(cursor, { ...cursor });
      if (!written) { moved = true; break; }
      cursor = written;
      announced = true;
      rt.log(`studio work sweep progress: release ${rt.releaseKey.slice(7)}, incarnation ${incarnation}`);
     }
     try {
      // A process a later deploy has superseded starts no port call: the generation is read right before it, not only inside the port's own transactions.
      if (rt.refreshFence !== undefined && !await rt.refreshFence(rt.db)) throw new StudioRefreshSuperseded();
      const scoped = await fenceStudioWorkDatabase(rt.db, address, workFence.epoch);
      const result = await rt.refreshChecks(scoped.db, address, { untilMs: options.untilMs, expectedEpoch: workFence.epoch, releaseDb, attempts: { actionIds: attemptedIds, record: recordAttempt(rt, address, incarnation) } });
      outcome = result.leftOwed > 0 ? "owed" : "success";
     } catch (error) {
      // A superseded process stops here: the production in hand gets no marker, and nothing after it is scanned.
      if (error instanceof StudioRefreshSuperseded) throw error;
      if (error instanceof StudioRefreshBusy) outcome = "waiting";
      else if (error instanceof StudioWorkStopped || error instanceof StudioRefreshDeferred) outcome = "pending";
      else { tally.failed++; outcome = "failure"; rt.log(`studio release refresh failed: ${productionId}`); }
     }
    }
    const recorded = await recordRefresh(rt, cursor, address, outcome);
    if (!recorded) { moved = true; break; }
    if (options.trace) options.trace.advanced++;
    cursor = recorded.cursor;
    if (recorded.refreshed) tally.refreshed++;
    // The count is this cycle's, read from the cursor: a production counted in an earlier cycle is counted again only if it waits again.
    if (recorded.cursor.waiting > 0) tally.waiting = recorded.cursor.waiting; else delete tally.waiting;
   }
   if (moved) break;
   const next = await move(cursor, { ...cursor, accountAfter: accountId, current: null });
   if (!next) { moved = true; break; }
   cursor = next;
  }
  if (moved) continue;
  if (page.length === REFRESH_PAGE_SIZE) continue;
  const quiet = cursor.refreshed === 0 && cursor.pending === 0;
  const next = quiet
   ? { ...cursor, complete: true }
   : { ...cursor, cycle: cursor.cycle + 1, accountAfter: null, current: null, refreshed: 0, pending: 0, waiting: 0, owed: 0 };
  if (!Number.isSafeInteger(next.cycle)) throw new StateConflict("release refresh cycle overflow");
  const saved = await move(cursor, next);
  if (!saved) continue;
  if (quiet) return { state: "complete", ...tally };
  if (cursor.pending > 0) return { state: "partial", ...tally };
 }
 return { state: "partial", ...tally };
}

interface WorkCounts {
 productions: number;
 steps: number;
 settled: number;
 released: number;
 orphansRemoved: number;
 noticesEnded: number;
}

/** Apply an idle release's reviewed plan update; retained continuations carry their own intent. */
async function applyReviewedPlanUpdate(rt: StudioWorkRuntime, address: StudioAddress, epoch: string | null): Promise<void> {
 if (epoch === null) return;
 const hold = await readStudioResumeHold(rt.db, address);
 if (hold?.state !== "released" || hold.wake !== "pending" || hold.holdId !== epoch) return;
 const release = await readStudioReviewedRelease(rt.db, address, epoch);
 const compile = release?.intent?.compile ?? null;
 if (release === null || compile === null || release.journal.length > 0 || release.afterWork.length > 0) return;
 // The controller checks both the reviewed binding and the epoch at its committing transaction.
 try {
  await recompileStudioPlan(rt.db, address, { clock: rt.clock, expectedEpoch: epoch, reviewedCompile: compile });
 } catch (error) {
  if (error instanceof StudioIntentBindingChanged) {
   rt.log(`studio resume plan binding changed: ${address.productionId}; waiting for an authorized update or a new Resume review`);
  }
  // Keep the wake pending. A changed binding is not proof a later act updated the plan.
  throw error;
 }
}

/** Replay only journaled identities. The journal owns token acknowledgement and failure backoff. */
async function recoverJournal(rt: StudioWorkRuntime, address: StudioAddress, untilMs: number, epoch: string | null): Promise<void> {
 if (!rt.deliverJournalAct) return;
 const journal = await readStudioActJournal(rt.db, address);
 const release = await readStudioReviewedRelease(rt.db, address, epoch);
 const entries = Object.values(journal?.entries ?? {}).sort((a, b) => a.dueAtMs - b.dueAtMs || a.key.localeCompare(b.key));
 for (const entry of entries) {
  if (rt.clock() >= untilMs) return;
  if (entry.dueAtMs > rt.clock()) continue;
  await assertStudioWorkActive(rt.db, address, epoch);
  if (studioJournalEntryHeld(entry, epoch, release)) continue;
  if (await rt.deliverJournalAct(address, { key: entry.key, tokenId: entry.tokenId }, epoch) === "stopped") return;
 }
}

/** Sends the "review is open" mail a crash or a refusal left unsent. The record names what is owed; nothing is scanned for it. */
async function recoverReviewNotices(rt: StudioWorkRuntime, address: StudioAddress, untilMs: number, epoch: string | null, counts: WorkCounts): Promise<void> {
 if (!rt.deliverReviewNotices || !await hasPendingReviewNotices(rt.db, address)) return;
 if (rt.clock() >= untilMs) return;
 await assertStudioWorkActive(rt.db, address, epoch);
 const outcome = await rt.deliverReviewNotices(address, epoch, untilMs);
 if (outcome) counts.noticesEnded += outcome.refused + outcome.unresolved;
}

const WAKE_LAUNCH_RETRY_MS = 60_000;
interface RetirementCursor {
 readonly format: "studio-agent-retirement-cursor-v1";
 readonly epoch: string | null;
 readonly after: string;
}

/** Drain bounded pages before launch; an unfinished scan stays discoverable across restarts. */
async function retireBeforeLaunch(rt: StudioWorkRuntime, address: StudioAddress, untilMs: number, epoch: string | null): Promise<boolean> {
 if (!rt.retireAgentReads) return true;
 const path = `${hostedProductionPath(address.accountId, address.productionId)}/studioWork/agentRetirement`;
 const before = await rt.db.get<RetirementCursor>(path);
 if (before !== null && (before.format !== "studio-agent-retirement-cursor-v1"
  || (before.epoch !== null && typeof before.epoch !== "string") || !/^work_[a-f0-9]{64}$/.test(before.after))) throw new StateConflict("invalid agent retirement cursor");
 let after: string | undefined = before?.epoch === epoch ? before.after : undefined;
 let complete = false;
 for (let page = 0; page < WORK_STEP_LIMIT && rt.clock() < untilMs; page++) {
  const result = await rt.retireAgentReads(address, epoch, after);
  if (result.nextCursor === null) { complete = true; break; }
  if (!/^work_[a-f0-9]{64}$/.test(result.nextCursor) || (after !== undefined && result.nextCursor <= after)) throw new StateConflict("invalid agent retirement progress");
  after = result.nextCursor;
 }
 if (!complete && after === undefined) return false;
 return rt.db.transaction(async (tx) => {
  const current = await tx.get<RetirementCursor>(path);
  await assertStudioWorkActive(tx, address, epoch);
  if (JSON.stringify(current) !== JSON.stringify(before)) return false;
  if (complete) {
   if (current !== null) tx.delete(path);
   return true;
  }
  const next: RetirementCursor = { format: "studio-agent-retirement-cursor-v1", epoch, after: after! };
  assertStateMutationBudget([next]);
  if (current === null) tx.create(path, next); else tx.set(path, next);
  return false;
 });
}


/** Running work stays discoverable until it is terminal, including the skew dead band. */
async function hostedWakeWork(reader: Pick<StateTransaction, "get">, address: StudioAddress, index: StudioAgentWorkIndex, choice: "assistant" | "studio", now: number, skew: number): Promise<{ readonly outstanding: boolean; readonly claimable: boolean }> {
 let outstanding = false, claimable = false;
 for (const entry of index.open) {
  if (entry.state !== "queued" && entry.state !== "running") continue;
  const work = await readAgentWork(reader, address, entry.workId);
  if (!work || work.stageId !== entry.stageId || work.kind !== entry.kind || work.state !== entry.state || work.executor !== entry.executor) throw new StateConflict("agent work index moved");
  const selected = effectiveAgentExecutor(work, choice, now, skew);
  if (selected === "studio" || (selected === null && (work.executor === "studio" || choice === "studio"))) outstanding = true;
  if (selected === "studio" && (work.state === "queued" || (work.lease !== null && work.lease.expiresAtMs <= now - skew))) claimable = true;
 }
 return { outstanding, claimable };
}

/** Recovery uses the same logical ticket and send permit decision as every eager launch. */
async function recoverAgentDispatch(rt: StudioWorkRuntime, address: StudioAddress, untilMs: number, epoch: string | null): Promise<"idle" | "requested" | "deferred"> {
 if (rt.clock() >= untilMs) return "deferred";
 await assertStudioWorkActive(rt.db, address, epoch);
 if (!await retireBeforeLaunch(rt, address, untilMs, epoch)) return "deferred";
 const [index, executor] = await Promise.all([readAgentWorkIndex(rt.db, address), readAgentExecutor(rt.db, address.accountId)]);
 const now = rt.clock();
 const work = await hostedWakeWork(rt.db, address, index, executor.choice, now, rt.maxClockSkewMs);
 if (!work.outstanding) return "idle";
 if (!work.claimable || !rt.dispatchAgentWork || (index.runner !== null && index.runner.expiresAtMs + rt.maxClockSkewMs > now)) return "deferred";
 const launch = index.launch;
 const due = launch?.nextAttemptAtMs ?? (launch ? Date.parse(launch.at) + WAKE_LAUNCH_RETRY_MS : 0);
 const permitExpiry = launch?.sendPermit?.expiresAtMs ?? 0;
 if ((launch && now < Math.max(due, permitExpiry + rt.maxClockSkewMs)) || rt.clock() >= untilMs) return "deferred";
 const result = await rt.dispatchAgentWork(address, epoch);
 if (result.ok) return "requested";
 if (result.deferred) return "deferred";
 throw result.error;
}

function wakeManifestMatches(hold: StudioResumeHold | null, act: StudioReviewedResumeAct | null): act is StudioReviewedResumeAct {
 return hold?.state === "released" && act !== null && act.holdId === hold.holdId
  && act.previewDigest === hold.release.previewDigest && act.at === hold.release.at
  && act.by.kind === hold.release.by.kind && act.by.accountId === hold.release.by.accountId;
}

function wakeActionMatches(action: Action | null, address: StudioAddress, gate: StudioResumeGate): action is Action {
 if (!action || action.id !== gate.actionId || action.productionId !== address.productionId || action.paid !== false
  || action.kind !== STUDIO_GATE_ACTION_KIND || action.fingerprint !== gate.fingerprint) return false;
 const payload = action.payload as { readonly format?: unknown; readonly authority?: unknown; readonly cost?: unknown } | null;
 return payload !== null && typeof payload === "object" && payload.format === STUDIO_GATE_ACTION_FORMAT && payload.authority === "instrument" && payload.cost === "free";
}

/** Wake only the exact immutable review manifest; every unfinished action keeps its obligation. */
async function handoffResumeWake(rt: StudioWorkRuntime, address: StudioAddress, untilMs: number, epoch: string | null, deferCompletion: boolean): Promise<void> {
 const hold = await readStudioResumeHold(rt.db, address);
 if (hold?.state !== "released" || hold.wake !== "pending" || hold.holdId !== epoch) return;
 await assertStudioWorkActive(rt.db, address, epoch);
 let act: StudioReviewedResumeAct | null;
 try { act = await readStudioReviewedRelease(rt.db, address, hold.holdId); }
 catch (error) {
  if (error instanceof StateConflict) { rt.log(`studio resume wake manifest invalid: ${address.productionId}`); return; }
  throw error;
 }
 if (!wakeManifestMatches(hold, act)) {
  rt.log(`studio resume wake manifest missing or mismatched: ${address.productionId}`);
  return;
 }
 const reviewedAct = act;
 const actions = await Promise.all(reviewedAct.instrumentGates.map((gate) => rt.db.get<Action>(hostedActionPath(address.accountId, gate.actionId))));
 if (actions.some((action, i) => !wakeActionMatches(action, address, reviewedAct.instrumentGates[i]!))) {
  rt.log(`studio resume wake action unavailable: ${address.productionId}`);
  return;
 }
 const unfinished = reviewedAct.instrumentGates.filter((_gate, i) => actions[i]!.status === "pending" || actions[i]!.status === "running");
 if (unfinished.length > 0) {
  if (!rt.resumeGates || rt.clock() >= untilMs) return;
  await rt.resumeGates(address, unfinished, epoch, untilMs);
 }
 if (rt.resumeDelivery && await rt.resumeDelivery(address, hold.holdId) === "deferred") return;
 if (deferCompletion || rt.clock() >= untilMs) return;
 await rt.db.transaction(async (tx) => {
  const [current, fence, currentAct] = await Promise.all([
   readStudioResumeHold(tx, address), readStudioWorkFence(tx, address), readStudioReviewedRelease(tx, address, hold.holdId),
  ]);
  if (fence.state !== "active" || fence.epoch !== epoch || current?.state !== "released" || current.holdId !== epoch
   || current.wake !== "pending" || !wakeManifestMatches(current, currentAct)
   || JSON.stringify(currentAct) !== JSON.stringify(reviewedAct)) return;
  const currentActions = await Promise.all(currentAct.instrumentGates.map((gate) => tx.get<Action>(hostedActionPath(address.accountId, gate.actionId))));
  if (rt.clock() >= untilMs || currentActions.some((action, i) => !wakeActionMatches(action, address, currentAct.instrumentGates[i]!) || (action.status !== "succeeded" && action.status !== "failed"))) return;
  const next = { ...current, wake: "done" as const };
  assertStateMutationBudget([next]);
  tx.set(studioResumeHoldPath(address), next);
 });
}

/** A discovery entry as one pass observed it. Its revision guards the count write, and its count says whether a reset is due. */
interface OpenWorkSnapshot { readonly revision: number; readonly idlePasses: number }
/** One production's job state at one point of a pass. The digest is read only while a study request of the production is active. */
interface StudioPassState { readonly activeStudy: boolean; readonly digest: string }
/** A study request that names no job in one pass, with the reason. The sweep logs it when the production is parked. */
interface StudioStudyWait { readonly stageId: string; readonly reason: string }

/**
 * The job state a pass can change: the production's outstanding actions, its study requests, its after-work obligations and its
 * act journal. A production with no active study request is never idle, so the rest is read only for a production that has one.
 */
async function studioPassState(db: StateDatabase, address: StudioAddress): Promise<StudioPassState> {
 const requests = await readStudioStudyRequests(db, address);
 if (!requests.some((request) => request.state === "active")) return { activeStudy: false, digest: "" };
 const [actions, afterWork, journal] = await Promise.all([
  db.listActions(hostedAccountKey(address.accountId), address.productionId), readStudioAfterWork(db, address), readStudioActJournal(db, address),
 ]);
 const outstanding = actions.map(({ id, status, owner, claimId, expiresAtMs }) => ({ id, status, owner, claimId, expiresAtMs }))
  .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
 return { activeStudy: true, digest: studioDigest({ requests, outstanding, afterWork, journal }) };
}

async function workProduction(rt: StudioWorkRuntime, address: StudioAddress, untilMs: number, counts: WorkCounts, observed: OpenWorkSnapshot | null, expectedEpoch?: string | null): Promise<void> {
 // Index entries also carry their own revision; it must never select an artifact revision.
 address = { accountId: address.accountId, productionId: address.productionId };
 counts.productions++;
 let epoch: string | null;
 try {
  const fenced = await fenceStudioWorkDatabase(rt.db, address, expectedEpoch);
  epoch = fenced.epoch;
  rt = { ...rt, db: fenced.db };
  await readStudioReviewedRelease(rt.db, address, epoch);
 } catch (error) {
  if (error instanceof StudioWorkStopped) return;
  rt.log(`studio work failed: ${address.productionId}`);
  return;
 }
 let failed = false;
 const reportFailure = (error: unknown): boolean => {
  if (error instanceof StudioWorkStopped) return true;
  failed = true;
  rt.log(`studio work failed: ${address.productionId}`);
  return false;
 };
 let start: StudioPassState | null = null;
 try { start = await studioPassState(rt.db, address); }
 catch (error) { if (reportFailure(error)) return; }
 const stepsAtStart = counts.steps;
 const releasedAtStart = counts.released;
 const settledAtStart = counts.settled;
 const waits: StudioStudyWait[] = [];
 try { await applyReviewedPlanUpdate(rt, address, epoch); }
 catch (error) { if (reportFailure(error)) return; }
 try {
  await recoverJournal(rt, address, untilMs, epoch);
  await recoverAfterWork(rt, address, untilMs, epoch);
 } catch (error) { if (reportFailure(error)) return; }
 // The owed review mail has its own step: a failure in the journal or after-work cannot defer it, nor can it defer them.
 try { await recoverReviewNotices(rt, address, untilMs, epoch, counts); }
 catch (error) { if (reportFailure(error)) return; }
 try {
  await assertStudioWorkActive(rt.db, address, epoch);
  const production = await rt.db.get<Production>(hostedProductionPath(address.accountId, address.productionId));
  if (!production) throw new StateConflict("work production unavailable");
  if (!terminalProduction(production) && rt.resumeRendererWait) {
   for (const entry of await readStudioRendererWait(rt.db, address)) {
    if (rt.clock() >= untilMs) break;
    if (entry.nextAtMs > rt.clock()) continue;
    await assertStudioWorkActive(rt.db, address, epoch);
    const outcome = await rt.resumeRendererWait(address, entry, epoch);
    if (outcome === "stopped") return;
    if (outcome === "stale") await dropStudioRendererWait(rt.db, address, entry, epoch);
    else if (outcome === "deferred") await deferStudioRendererWait(rt.db, address, entry, rt.clock() + 3_600_000, epoch);
   }
  }
  if (!terminalProduction(production) && rt.resumeStudyRequest) {
   for (const request of await readStudioStudyRequests(rt.db, address)) {
    if (request.state !== "active" || rt.clock() >= untilMs) continue;
    await assertStudioWorkActive(rt.db, address, epoch);
    const outcome = await rt.resumeStudyRequest(address, request, epoch, untilMs);
    if (outcome === "stopped") return;
    if (outcome === "deferred") waits.push({ stageId: request.stageId, reason: "the free after-work slots are below the owner reserve" });
    else if (outcome !== "done") waits.push({ stageId: request.stageId, reason: outcome.reason });
   }
  }
  // Render completion and an owner's committed price wake both require a replay after a process exit.
  const animaticWake = await readStudioAnimaticPriceWake(rt.db, address);
  if (!terminalProduction(production) && rt.resumeAnimatic && rt.clock() < untilMs && (await rt.db.get<unknown>(studioAnimaticWorkPath(address)) !== null || (animaticWake?.pending === true && animaticWake.epoch === epoch))) {
   await assertStudioWorkActive(rt.db, address, epoch);
   if (await rt.resumeAnimatic(address, epoch) === "stopped") return;
  }
  if (!terminalProduction(production) && rt.resumeTranscriptions && rt.clock() < untilMs && await readStudioTranscriptionJobs(rt.db, address) !== null) {
   await assertStudioWorkActive(rt.db, address, epoch);
   await rt.resumeTranscriptions(address, epoch, untilMs);
  }
  if (!terminalProduction(production) && rt.resumeEditorialRenders && rt.clock() < untilMs) {
   await assertStudioWorkActive(rt.db, address, epoch);
   const relaunch = await rt.resumeEditorialRenders(address, epoch, untilMs);
   if (relaunch.relaunched > 0 || relaunch.refused > 0) rt.log(`studio editorial relaunch: ${address.productionId} ${relaunch.relaunched} started, ${relaunch.refused} refused`);
  }
  if (!terminalProduction(production)) {
   for (let n = 0; n < WORK_STEP_LIMIT && rt.clock() < untilMs; n++) {
    await assertStudioWorkActive(rt.db, address, epoch);
    const candidates = (await rt.db.listActions(hostedAccountKey(address.accountId), address.productionId))
     .filter((action) => (action.kind === STUDIO_MEDIA_ACTION_KIND || action.kind === STUDIO_GENERATE_ACTION_KIND) &&
      (action.status === "pending" || (action.status === "running" && action.expiresAtMs !== null && action.expiresAtMs <= rt.clock() - rt.maxClockSkewMs)))
     .sort((a, b) => a.createdAtMs - b.createdAtMs || a.id.localeCompare(b.id));
    let due: Action | undefined;
    for (const candidate of candidates) {
     if (await studioActionAdmitted(rt.db, address, candidate, epoch)) { due = candidate; break; }
    }
    if (!due || rt.clock() >= untilMs) break;
    const tokenId = await armAfterWork(rt, address, due.id, untilMs, epoch);
    if (tokenId === null) break;
    await assertStudioWorkActive(rt.db, address, epoch);
    counts.steps++;
    const result = due.kind === STUDIO_MEDIA_ACTION_KIND
     ? await rt.stepMedia(address, due.id, untilMs, epoch)
     : await rt.stepGeneration(address, due.id, untilMs, epoch);
    if (result === "finished" || result === "held") await deliverAfterWork(rt, address, due.id, tokenId, epoch);
    else break;
   }
  }
 } catch (error) { if (reportFailure(error)) return; }

 if (rt.clock() < untilMs) {
  try {
   await assertStudioWorkActive(rt.db, address, epoch);
   counts.released += await reconcileTerminalReservations(rt, address, await operationsOf(rt.db, address), untilMs);
   const actions = await rt.db.listActions(hostedAccountKey(address.accountId), address.productionId);
   for (const action of actions) {
    if (rt.clock() >= untilMs) break;
    counts.released += await reconcileInterpretation(rt, address, action, untilMs, epoch);
   }
  } catch (error) { if (reportFailure(error)) return; }
 }
 if (rt.clock() < untilMs) {
  try {
   await assertStudioWorkActive(rt.db, address, epoch);
   for (const operation of await operationsOf(rt.db, address)) {
    if (rt.clock() >= untilMs) break;
    await reconcileOxen(rt, address, operation, untilMs, epoch);
   }
  } catch (error) { if (reportFailure(error)) return; }
 }
 if (rt.clock() < untilMs) {
  try {
   await assertStudioWorkActive(rt.db, address, epoch);
   const settled = await rt.settle(address, epoch);
   if (!Number.isSafeInteger(settled) || settled < 0) throw new StateConflict("invalid settlement count");
   counts.settled += settled;
  } catch (error) { if (reportFailure(error)) return; }
 }
 let agentHandoff: "idle" | "requested" | "deferred" = "idle";
 if (rt.clock() < untilMs) {
  try { agentHandoff = await recoverAgentDispatch(rt, address, untilMs, epoch); }
  catch (error) {
   if (reportFailure(error)) return;
   const detail = error instanceof Error ? error.message : "unexpected dispatcher error";
   rt.log(`studio agent dispatch failed: ${address.productionId}: ${detail}`);
  }
 }
 if (rt.clock() < untilMs) {
  try {
   await handoffResumeWake(rt, address, untilMs, epoch, failed || agentHandoff === "deferred");
   let parked = false;
   if (observed !== null && (observed.idlePasses > 0 || start?.activeStudy === true)) {
    const snapshot = observed;
    // A pass is idle only when it started no job, moved no job state and ran with an active study request.
    const idle = !failed && agentHandoff === "idle" && start !== null && start.activeStudy && counts.steps === stepsAtStart
     && counts.released === releasedAtStart && counts.settled === settledAtStart && (await studioPassState(rt.db, address)).digest === start.digest;
    const idlePasses = await rt.db.transaction(async (tx) => {
     const write = await prepareStudioOpenWorkPass(tx, address, { observedRevision: snapshot.revision, idle });
     write();
     return write.idlePasses;
    });
    parked = idle && idlePasses !== undefined && idlePasses >= STUDIO_OPEN_WORK_IDLE_PASSES && waits.length > 0;
   }
   if (!failed && agentHandoff !== "deferred") {
    const cleared = await clearStudioOpenWork(rt.db, address, epoch);
    // Logged only when the clear removes the entry, so a line never names a production that stayed in discovery.
    if (cleared && parked) for (const wait of waits) rt.log(`studio study parked: ${address.productionId} ${wait.stageId}: ${wait.reason}`);
   }
  } catch (error) { reportFailure(error); }
 }
}

/** The work epoch a pass reads before it fences. Undefined when unreadable: the pass's own fence then reports the same failure. */
async function readPassEpoch(db: StateDatabase, address: StudioAddress): Promise<string | null | undefined> {
 try { return (await readStudioWorkFence(db, address)).epoch; }
 catch { return undefined; }
}

/**
 * What the sweep reads before it splits its budget, and the one place it reads the release's cursor ahead of the scan. A process the deploy
 * generation no longer names refreshes nothing, so it keeps no window: ordinary work gets the whole budget. A scan that already finished for
 * this release needs no window either, and the scan is not read a second time; a cursor that cannot be read keeps the window, because the
 * refresh then reports it and must be able to try.
 */
async function openRefresh(rt: StudioWorkRuntime): Promise<StudioRefreshOpening> {
 if (!rt.refreshChecks || !rt.accountsPage || !rt.refreshFence) return { windowMs: 0, complete: false, superseded: false };
 // A generation that cannot be read is not a current one: without it the scan cannot say this process may report anything, so nothing is scanned and nothing is reported complete.
 let current: boolean;
 try { current = await rt.refreshFence(rt.db); } catch { return { windowMs: 0, complete: false, superseded: false, unavailable: true }; }
 if (!current) return { windowMs: 0, complete: false, superseded: true };
 // The incarnation is read after the fence. A store that names none for this release key has nothing the refresh may write its bookkeeping under.
 const incarnation = await resolveIncarnation(rt);
 // A read that failed is not a missing record: nothing is scanned and the sweep reports the keyed, retryable "scan unavailable", as for an unreadable generation.
 if (incarnation === undefined) return { windowMs: 0, complete: false, superseded: false, unavailable: true };
 if (incarnation === null) return { windowMs: 0, complete: false, superseded: false, incarnation: null };
 try {
  const complete = refreshCursor(await rt.db.get<StoredReleaseCursor>(studioReleaseRefreshPath(rt.releaseKey)), rt.releaseKey, incarnation).complete;
  return { windowMs: complete ? 0 : REFRESH_RESERVE_MS, complete, superseded: false, incarnation };
 } catch { return { windowMs: REFRESH_RESERVE_MS, complete: false, superseded: false, incarnation }; }
}

/**
 * What the sweep's report line says the release scan did: finished, was superseded by a later deploy, could not read the cursor or the accounts,
 * moved the cursor or recorded a production, or was cut before it did any of those (reading a page moves nothing).
 */
function scanOf(refresh: StudioWorkSweep["refresh"], trace: StudioRefreshTrace): "complete" | "superseded" | "unavailable" | "partial" | "skipped" {
 if (refresh.state === "complete") return "complete";
 if (refresh.state === "superseded") return "superseded";
 if (trace.unavailable) return "unavailable";
 return trace.advanced > 0 ? "partial" : "skipped";
}

/** Advance only indexed, already-enqueued work and reserve part of the budget for release refresh. */
export async function sweepStudioWork(rt: StudioWorkRuntime, options: { readonly budgetMs: number }): Promise<StudioWorkSweep> {
 const untilMs = deadline(rt, options.budgetMs);
 const opening = await openRefresh(rt);
 const workUntilMs = Math.max(rt.clock(), untilMs - opening.windowMs);
 const counts: WorkCounts = { productions: 0, steps: 0, settled: 0, released: 0, orphansRemoved: 0, noticesEnded: 0 };
 const entries = [...await readStudioOpenWork(rt.db)].sort((a, b) => a.sinceMs - b.sinceMs || a.accountId.localeCompare(b.accountId) || a.productionId.localeCompare(b.productionId));
 for (const entry of entries) {
  if (rt.clock() >= workUntilMs) break;
  const expectedEpoch = await readPassEpoch(rt.db, entry);
  await withArtifactScope({ untilMs: workUntilMs }, () => workProduction(rt, entry, workUntilMs, counts, { revision: entry.revision, idlePasses: entry.idlePasses ?? 0 }, expectedEpoch));
 }
 const reclaimStaging = rt.reclaimStaging;
 if (!reclaimStaging) rt.log("studio review orphan collection unavailable");
 else if (rt.clock() < workUntilMs) {
  try {
   const result = await withArtifactScope({ untilMs: workUntilMs }, () => reclaimStaging(workUntilMs));
   if ((result.state !== "available" && result.state !== "unavailable") ||
    !Number.isSafeInteger(result.deleted) || result.deleted < 0 || (result.state === "unavailable" && result.deleted !== 0)) throw new StateConflict("invalid staging reclaim count");
   if (result.state === "unavailable") rt.log("studio review orphan collection unavailable");
   else {
    counts.orphansRemoved += result.deleted;
    if (!result.complete) rt.log("studio review staging reclaim incomplete");
   }
  } catch { rt.log("studio review orphan collection unavailable"); }
 }
 else rt.log("studio review staging reclaim deferred");
 const trace: StudioRefreshTrace = { advanced: 0, unavailable: false };
 const refresh = await withArtifactScope({ untilMs }, () => refreshStudioReleases(rt, { untilMs, trace, opening }));
 rt.log(`studio work sweep: ${counts.productions} productions, ${counts.steps} steps, ${counts.settled} settled${counts.noticesEnded === 0 ? "" : `, ${counts.noticesEnded} review notices ended unsent`}${refresh.state === "unavailable" ? ", release refresh unavailable" : `, ${refresh.refreshed} refreshed${refresh.waiting === undefined ? "" : `, ${refresh.waiting} waiting for owner`}, release ${rt.releaseKey.slice(7)}, scan ${scanOf(refresh, trace)}`}`);
 return { ...counts, refresh };
}

/** A nudge does not run release refresh; a bound refresh remains partial, not complete. */
export async function nudgeStudioWork(rt: StudioWorkRuntime, address: StudioAddress, options: { readonly budgetMs: number }): Promise<StudioWorkSweep> {
 const untilMs = deadline(rt, options.budgetMs);
 const counts: WorkCounts = { productions: 0, steps: 0, settled: 0, released: 0, orphansRemoved: 0, noticesEnded: 0 };
 const expectedEpoch = await readPassEpoch(rt.db, address);
 const observed = checkedIndex(await rt.db.get<StudioOpenWorkIndex>(INDEX_PATH)).entries[workKey(address)];
 await withArtifactScope({ untilMs }, () => workProduction(rt, address, untilMs, counts, observed === undefined ? null : { revision: observed.revision, idlePasses: observed.idlePasses ?? 0 }, expectedEpoch));
 return { ...counts, refresh: { state: rt.refreshChecks && rt.accountsPage && rt.refreshFence ? "partial" : "unavailable", refreshed: 0, failed: 0 } };
}
