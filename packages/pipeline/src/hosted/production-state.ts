import { createHash } from "node:crypto";
import type { StudioAgentWorkRecord } from "../../../core/src/studio/agent-work.ts";
import { isStudioState, STUDIO_GATE_ACTION_FORMAT, STUDIO_GATE_ACTION_KIND } from "./studio/kind.ts";
import type { StudioWorkFence } from "./studio/resume-hold.ts";
import type { StudioGateActionPayload } from "./studio/contract.ts";

/** Account IDs must come from the server's authenticated principal, never request data. */
export type AccountId = string;
export type ProductionStatus = "active" | "awaiting_review" | "completed" | "cancelled";
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

export interface Production {
 id: string;
 revision: number;
 status: ProductionStatus;
 state: Json;
 updatedAtMs: number;
}
export type ActionStatus = "pending" | "running" | "succeeded" | "failed";
export const OUTSTANDING_ACTION_STATUSES = ["pending", "running"] as const;
export interface StudioWorkHandoff {
 readonly format: "studio-work-handoff-v1";
 readonly workId: string;
 readonly previousWorkId: string;
 readonly authorizedEpoch: string | null;
 readonly executor: "assistant" | "studio";
 readonly executorRevision: number;
 readonly againId: string;
 readonly viewDigest: string;
 readonly ownerAccountId: string;
}

export interface Action {
 id: string;
 productionId: string;
 kind: string;
 paid: boolean;
 payload: Json;
 fingerprint: string;
 status: ActionStatus;
 epoch: number;
 owner: string | null;
 claimId: string | null;
 expiresAtMs: number | null;
 /** Studio hold epoch at claim time. Missing on legacy claims means null. */
 workEpoch?: string | null;
 /** Immutable producer epoch, distinct from the lease's claim-time epoch. */
 authorizedEpoch?: string | null;
 /** Immutable reviewed release that authorized this action's creation. */
 releaseHoldId?: string;
 /** Bound agent work; changes only through the owner's fenced Make-again handoff from a superseded work record. */
 studioWorkId?: string;
 /** Provenance of the owner's atomic Make-again handoff, when present. */
 studioWorkHandoff?: StudioWorkHandoff;
 /** Exact held renderer input from which a reviewed retry was created. */
 studioRendererSource?: { readonly logicalStepId: string; readonly actionId: string; readonly inputDigest: string };
 /** Named study released by a Resume: its request, and the job identity it authorizes. Refused unless released. */
 studioStudySource?: { readonly stageId: string; readonly trigger: string; readonly logicalStepId: string; readonly inputDigest: string };
 /** The confirmed call or decision price this action's operations count against (`call-budget.ts`). Absent: no confirmed price limits it. */
 spendBudgetId?: string;
 createdAtMs: number;
 updatedAtMs: number;
 result: Json | null;
}
export interface Lease {
 actionId: string;
 productionId: string;
 owner: string;
 claimId: string;
 epoch: number;
 /** Studio hold epoch at claim time. Missing on legacy leases means null. */
 workEpoch?: string | null;
 expiresAtMs: number;
}
export interface ActionSpec { id: string; kind: string; paid: boolean; payload: Json; releaseHoldId?: string; studioWorkId?: string; studioRendererSource?: { readonly logicalStepId: string; readonly actionId: string; readonly inputDigest: string }; studioStudySource?: { readonly stageId: string; readonly trigger: string; readonly logicalStepId: string; readonly inputDigest: string }; spendBudgetId?: string }
export interface EnqueueRequest {
 productionId: string;
 expectedRevision: number;
 nextStatus: "active" | "awaiting_review";
 nextState: Json;
 action: ActionSpec;
 /** Bind an asynchronous producer to the epoch in which it began, including null. */
 expectedWorkEpoch?: string | null;
 /** Optional. Runs inside the enqueue transaction before the action is created; a throw refuses the enqueue and writes nothing. */
 guard?: (tx: StateTransaction) => Promise<void>;
}
export interface FinishRequest {
 productionId: string;
 expectedRevision: number;
 lease: Lease;
 outcome: "succeeded" | "failed";
 result: Json;
 nextStatus: Exclude<ProductionStatus, "cancelled">;
 nextState: Json;
 /** Optional next outbox entry, fenced by this action's lease. */
 nextAction?: ActionSpec;
 /** Optional read-only fence, checked after the lease and before any transaction writes. */
 guard?: (tx: StateTransaction, action: Action, production: Production) => Promise<void>;
}

/** These storage primitives must provide serializable, retryable transactions. */
export interface StateTransaction {
 get<T>(path: string): Promise<T | null>;
 /** Read the complete outstanding action set of one production before any transaction write. */
 queryOutstandingActions?(accountKey: string, productionId: string): Promise<Action[]>;
 create<T>(path: string, value: T): void;
 set<T>(path: string, value: T): void;
 delete(path: string): void;
}
export interface StateDatabase {
 transaction<T>(body: (tx: StateTransaction) => Promise<T>): Promise<T>;
 get<T>(path: string): Promise<T | null>;
 listActions(accountKey: string, productionId?: string): Promise<Action[]>;
}

/** Called inside the enqueue transaction, before an outbox action is created.
 * It must reserve the operation's maximum cost or throw, using only this
 * transaction. Firestore may retry the callback, so no external side effects.
 */
export type PaidReservation = (tx: StateTransaction, input: {
 accountKey: string; production: Production; action: Action;
}) => Promise<void>;
export interface RepositoryOptions {
 maxClockSkewMs: number;
 clock?: () => number;
 reservePaid?: PaidReservation;
}

export class StateConflict extends Error {
 constructor(message: string) { super(message); this.name = "StateConflict"; }
}

function nonempty(value: string, name: string): void {
 if (typeof value !== "string" || value.length === 0 || Buffer.byteLength(value, "utf8") > 500) throw new Error(`invalid ${name}`);
}
function key(value: string, name: string): string {
 nonempty(value, name);
 return Buffer.from(value, "utf8").toString("base64url");
}
/** Validate the same account and optional production scope for both action-query adapters. */
export function outstandingActionCollectionPath(accountKey: string, productionId?: string): string {
 if (typeof accountKey !== "string" || !/^[A-Za-z0-9_-]+$/.test(accountKey) || accountKey.length > 667 || /^__.*__$/.test(accountKey)) {
  throw new Error("invalid account key");
 }
 if (productionId !== undefined) nonempty(productionId, "production id");
 return `hostedAccounts/${accountKey}/actions`;
}
/** An action's logical ID must identify the document returned by the collection query. */
export function assertOutstandingActionDocumentId(documentId: string, action: Action): void {
 if (key(action.id, "action id") !== documentId) throw new Error("invalid action document identity");
}
function canonical(value: Json): string {
 if (value === null || typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
 if (typeof value === "number") {
  if (!Number.isFinite(value)) throw new Error("invalid JSON number");
  return JSON.stringify(value);
 }
 if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
 if (typeof value !== "object" || (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)) throw new Error("invalid JSON value");
 return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonical(value[k]!)}`).join(",")}}`;
}
function digest(value: Json): string { return createHash("sha256").update(canonical(value)).digest("hex"); }
function productionPath(account: string, id: string): string { return `hostedAccounts/${account}/productions/${key(id, "production id")}`; }
function actionPath(account: string, id: string): string { return `hostedAccounts/${account}/actions/${key(id, "action id")}`; }

/** Helpers for other trusted control-plane transactions. */
export function hostedAccountKey(accountId: AccountId): string { return key(accountId, "account id"); }
export function hostedProductionPath(accountId: AccountId, productionId: string): string { return productionPath(hostedAccountKey(accountId), productionId); }
export function hostedActionPath(accountId: AccountId, actionId: string): string { return actionPath(hostedAccountKey(accountId), actionId); }
/** Shape validation does not itself authorize a handoff; the work records and active epoch must also match. */
export function validStudioWorkHandoff(value: unknown): value is StudioWorkHandoff {
 if (!value || typeof value !== "object" || Array.isArray(value)) return false;
 const item = value as Record<string, unknown>;
 const id = (input: unknown): input is string => typeof input === "string" && /^work_[a-f0-9]{64}$/.test(input);
 return Object.keys(item).sort().join(",") === "againId,authorizedEpoch,executor,executorRevision,format,ownerAccountId,previousWorkId,viewDigest,workId"
  && item.format === "studio-work-handoff-v1" && id(item.workId) && id(item.previousWorkId) && item.workId !== item.previousWorkId
  && (item.authorizedEpoch === null || (typeof item.authorizedEpoch === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(item.authorizedEpoch)))
  && (item.executor === "assistant" || item.executor === "studio")
  && typeof item.executorRevision === "number" && Number.isSafeInteger(item.executorRevision) && item.executorRevision >= 0
  && typeof item.againId === "string" && /^again_[a-f0-9]{32}$/.test(item.againId)
  && typeof item.viewDigest === "string" && /^sha256:[a-f0-9]{64}$/.test(item.viewDigest)
  && typeof item.ownerAccountId === "string" && item.ownerAccountId.length > 0 && Buffer.byteLength(item.ownerAccountId, "utf8") <= 500;
}

/** Retained epochs keep their executor pin; never-held retries remain portable. */
export async function studioGateRetryAuthorizes(
 reader: Pick<StateTransaction, "get">, address: { readonly accountId: string; readonly productionId: string },
 action: Action | null, work: StudioAgentWorkRecord, epoch: string | null, requestedExecutor?: "assistant" | "studio",
): Promise<boolean> {
 if (epoch === null) {
  if (action === null) return true;
  if (action.studioWorkHandoff === undefined) return action.studioWorkId === undefined || action.studioWorkId === work.workId;
 }
 return action !== null && provesStudioWorkHandoff(reader, address, action, work, epoch, epoch !== null, requestedExecutor);
}

/** Check the owner act against both persisted work records and the unchanged gate binding. */
async function provesStudioWorkHandoff(
 reader: Pick<StateTransaction, "get">, address: { readonly accountId: string; readonly productionId: string },
 action: Action, work: StudioAgentWorkRecord, epoch: string | null, pinExecutor: boolean, requestedExecutor?: "assistant" | "studio",
): Promise<boolean> {
 const handoff = action.studioWorkHandoff;
 if (!validStudioWorkHandoff(handoff) || handoff.workId !== work.workId || handoff.authorizedEpoch !== epoch
  || handoff.ownerAccountId !== address.accountId || action.studioWorkId !== work.workId || action.productionId !== address.productionId
  || action.kind !== STUDIO_GATE_ACTION_KIND || action.paid !== false || (action.status !== "pending" && action.status !== "running")
  || work.productionId !== address.productionId || work.authorizedEpoch !== epoch || work.releaseHoldId !== undefined
  || (pinExecutor && requestedExecutor !== undefined && requestedExecutor !== handoff.executor)
  || (work.state === "queued" ? requestedExecutor === undefined || work.executor !== null || work.lease !== null
   : work.state !== "running" || (pinExecutor && work.executor !== handoff.executor))
  || work.startedBy.kind !== "make_again" || work.startedBy.id !== handoff.againId || work.startedBy.stageId !== work.stageId
  || work.startedBy.person.kind !== "person" || work.startedBy.person.accountId !== address.accountId
  || work.subject?.kind !== "gate" || work.subject.actionId !== action.id) return false;
 const payload = action.payload as { readonly format?: unknown; readonly authority?: unknown; readonly binding?: unknown } | null;
 if (!payload || payload.format !== STUDIO_GATE_ACTION_FORMAT || payload.authority !== "agent" || !payload.binding || typeof payload.binding !== "object" || Array.isArray(payload.binding)) return false;
 // Agent record readers import the production state types; defer them to avoid an initialization cycle.
 const [{ readAgentWork }, { studioDigest }] = await Promise.all([
  import("./studio/agent-records.ts"), import("./studio/contract.ts"),
 ]);
 const prior = await readAgentWork(reader, address, handoff.previousWorkId);
 if (pinExecutor) {
  // The executor module also imports this module, so defer it past initialization.
  const { readAgentExecutor } = await import("./studio/agent-executor.ts");
  const choice = await readAgentExecutor(reader, address.accountId);
  if (choice.choice !== handoff.executor || choice.revision !== handoff.executorRevision) return false;
 }
 return prior !== null && prior.state === "superseded" && prior.lease === null && prior.productionId === work.productionId && prior.stageId === work.stageId
  && prior.kind === "read" && work.kind === "read" && prior.role === work.role && prior.attempt + 1 === work.attempt
  && prior.subject?.kind === "gate" && prior.subject.actionId === action.id && prior.inputBindingDigest === work.inputBindingDigest
  && work.inputBindingDigest === studioDigest({ actionId: action.id, binding: payload.binding });
}

function revision(production: Production | null, expected: number): asserts production is Production {
 if (!production) throw new StateConflict("production not found");
 if (!Number.isSafeInteger(expected) || expected < 0 || production.revision !== expected) throw new StateConflict("production revision conflict");
}
function active(production: Production): void {
 if (production.status === "cancelled" || production.status === "completed") throw new StateConflict("production is terminal");
}
function currentLease(action: Action | null, productionId: string, lease: Lease, now: number, skew: number): asserts action is Action & { expiresAtMs: number } {
 if (!action || lease.productionId !== productionId || action.id !== lease.actionId || action.productionId !== productionId || action.status !== "running" || action.epoch !== lease.epoch || action.owner !== lease.owner || action.claimId !== lease.claimId || (action.workEpoch ?? null) !== (lease.workEpoch ?? null) || action.expiresAtMs === null || action.expiresAtMs !== lease.expiresAtMs || action.expiresAtMs <= now + skew) throw new StateConflict("stale or expired lease");
}

// The fence imports this module for StateConflict, so load it only after module
// initialization. A static runtime import would create a class initialization cycle.
async function readWorkFence(tx: Pick<StateTransaction, "get">, accountId: AccountId, productionId: string): Promise<StudioWorkFence> {
 const { readStudioWorkFence } = await import("./studio/resume-hold.ts");
 return readStudioWorkFence(tx, { accountId, productionId });
}
async function assertWorkFence(tx: Pick<StateTransaction, "get">, accountId: AccountId, productionId: string, expectedEpoch?: string | null): Promise<StudioWorkFence> {
 const { assertStudioWorkActive, StudioWorkStopped } = await import("./studio/resume-hold.ts");
 try {
  return await assertStudioWorkActive(tx, { accountId, productionId }, expectedEpoch);
 } catch (error) {
  if (error instanceof StudioWorkStopped && error.fence.state === "archived") throw new StateConflict("production archived");
  throw error;
 }
}
/** A claimed lease cannot make a retained gate newly authorized. */
async function authorizeStudioGateClaim(tx: Pick<StateTransaction, "get">, accountId: string, productionId: string, action: Action, epoch: string | null, owner: string, claimId: string, now: number, skew: number): Promise<boolean> {
 if (action.kind !== STUDIO_GATE_ACTION_KIND) return true;
 const address = { accountId, productionId };
 const { readStudioReviewedRelease, studioReleaseScope } = await import("./studio/resume-hold.ts");
 const origin = studioReleaseScope(action, epoch);
 if (action.studioWorkHandoff !== undefined) {
  if (!action.studioWorkId) return false;
  // Agent record readers import this module; defer them to avoid initialization cycles.
  const [{ readAgentWork }, { studioDigest }] = await Promise.all([import("./studio/agent-records.ts"), import("./studio/contract.ts")]);
  const work = await readAgentWork(tx, address, action.studioWorkId);
  const payload = action.payload as { readonly format?: unknown; readonly authority?: unknown; readonly binding?: unknown } | null;
  if (!work || work.state !== "running" || work.lease === null || work.lease.owner !== owner || work.lease.claimId !== claimId
   || (work.lease.workEpoch ?? null) !== epoch || work.lease.expiresAtMs <= now + skew || work.subject?.kind !== "gate"
   || work.subject.actionId !== action.id || action.paid !== false || !payload || payload.format !== STUDIO_GATE_ACTION_FORMAT
   || payload.authority !== "agent" || work.inputBindingDigest !== studioDigest({ actionId: action.id, binding: payload.binding })) return false;
  const release = await readStudioReviewedRelease(tx, address, epoch);
  if (studioReleaseScope(work, epoch) === null) return studioGateRetryAuthorizes(tx, address, action, work, epoch);
  const reviewed = release?.agentWork.find((item) => item.workId === work.workId);
  return reviewed !== undefined && reviewed.inputBindingDigest === work.inputBindingDigest && reviewed.executor === work.executor;
 }
 const judged = action.payload as unknown as StudioGateActionPayload;
 if (judged?.format === STUDIO_GATE_ACTION_FORMAT && judged.authority === "instrument" && judged.cost === "judged" && judged.shotAcceptance !== undefined) {
  // The budget module depends on production-state; defer it to avoid an initialization cycle.
  const { assertStudioShotAcceptanceOrigin, studioCallBudgetId } = await import("./studio/call-budget.ts");
  const accepted = await assertStudioShotAcceptanceOrigin(tx, address, judged.shotAcceptance, epoch);
  return !action.paid && action.spendBudgetId === studioCallBudgetId("stage_call", judged.shotAcceptance.callId)
   && ((action.authorizedEpoch ?? null) === epoch || ((action.authorizedEpoch ?? null) === accepted.authorizedEpoch && accepted.authorizedEpoch !== epoch));
 }
 if (epoch === null) return origin === null;
 const release = await readStudioReviewedRelease(tx, address, epoch);
 if (release === null) return false;
 if (origin === null) return true;
 const payload = action.payload as { readonly format?: unknown; readonly authority?: unknown; readonly cost?: unknown; readonly binding?: unknown } | null;
 if (!payload || payload.format !== STUDIO_GATE_ACTION_FORMAT || action.paid !== false) return false;
 if (payload.authority === "instrument") {
  return payload.cost === "free" && release.instrumentGates.some((item) => item.actionId === action.id && item.fingerprint === action.fingerprint);
 }
 if (payload.authority !== "agent" || !action.studioWorkId) return false;
 // The action must be claimed by the same live agent-work lease.
 const [{ readAgentWork }, { studioDigest }] = await Promise.all([import("./studio/agent-records.ts"), import("./studio/contract.ts")]);
 const work = await readAgentWork(tx, address, action.studioWorkId);
 if (!work || work.productionId !== productionId || work.state !== "running" || work.lease === null
  || work.lease.owner !== owner || work.lease.claimId !== claimId || (work.lease.workEpoch ?? null) !== epoch
  || work.lease.expiresAtMs <= now + skew || work.subject?.kind !== "gate" || work.subject.actionId !== action.id
  || work.inputBindingDigest !== studioDigest({ actionId: action.id, binding: payload.binding })) return false;
 const reviewed = release.agentWork.find((item) => item.workId === work.workId);
 return reviewed !== undefined && work.inputBindingDigest === reviewed.inputBindingDigest && work.executor === reviewed.executor;
}


/** Account identity, clock and maximum clock error are trusted server configuration.
 * Every host must stay within maxClockSkewMs of the same time source. Lease use
 * ends early and reclaim starts late by that bound; if the bound cannot be
 * guaranteed, the service must not run workers. Firestore does not expose
 * server time for a conditional read and write in the same transaction.
 */
export class ProductionRepository {
 private readonly accountKey: string;
 private readonly clock: () => number;
 private readonly skew: number;
 private readonly reservePaid: PaidReservation | undefined;
 constructor(private readonly db: StateDatabase, private readonly accountId: AccountId, options: RepositoryOptions) {
  if (!Number.isSafeInteger(options.maxClockSkewMs) || options.maxClockSkewMs < 0) throw new Error("invalid clock skew bound");
  this.skew = options.maxClockSkewMs;
  this.clock = options.clock ?? Date.now;
  this.reservePaid = options.reservePaid;
  this.accountKey = key(accountId, "account id");
 }
 private now(): number {
  const now = this.clock();
  if (!Number.isSafeInteger(now) || now < 0) throw new Error("invalid server clock");
  return now;
 }
 async create(id: string, state: Json): Promise<Production> {
  canonical(state);
  const path = productionPath(this.accountKey, id);
  return this.db.transaction(async (tx) => {
   if (await tx.get<Production>(path)) throw new StateConflict("production already exists");
   const production: Production = { id, revision: 0, status: "active", state, updatedAtMs: this.now() };
   tx.create(path, production);
   return production;
  });
 }
 getProduction(id: string): Promise<Production | null> { return this.db.get(productionPath(this.accountKey, id)); }
 getAction(id: string): Promise<Action | null> { return this.db.get(actionPath(this.accountKey, id)); }

 /** The action ID is an account-scoped dispatch idempotency key. */
 async enqueue(request: EnqueueRequest): Promise<{ production: Production; action: Action }> {
  nonempty(request.action.kind, "action kind");
  if (typeof request.action.paid !== "boolean") throw new Error("invalid paid flag");
  if (request.action.studioWorkId !== undefined && !/^work_[a-f0-9]{64}$/.test(request.action.studioWorkId)) throw new StateConflict("invalid studio work id");
  if (request.action.studioRendererSource !== undefined && request.action.releaseHoldId === undefined) throw new StateConflict("renderer release provenance missing");
  if (request.action.studioStudySource !== undefined && request.action.releaseHoldId === undefined) throw new StateConflict("study release provenance missing");
  if (request.action.kind === "studio.media" && request.action.releaseHoldId !== undefined && request.action.studioStudySource === undefined && request.action.studioRendererSource === undefined) throw new StateConflict("media release provenance missing");
  if (request.nextStatus !== "active" && request.nextStatus !== "awaiting_review") throw new Error("invalid next status");
  const pp = productionPath(this.accountKey, request.productionId);
  const ap = actionPath(this.accountKey, request.action.id);
  const fingerprint = digest({ productionId: request.productionId, expectedRevision: request.expectedRevision, nextStatus: request.nextStatus, nextState: request.nextState, kind: request.action.kind, paid: request.action.paid, payload: request.action.payload });
  return this.db.transaction(async (tx) => {
   const production = await tx.get<Production>(pp);
   const existing = await tx.get<Action>(ap);
   if (existing) {
    if (existing.fingerprint !== fingerprint || existing.productionId !== request.productionId) throw new StateConflict("action id reused with different request");
    if (request.action.studioWorkId !== undefined && existing.studioWorkId !== request.action.studioWorkId) throw new StateConflict("action work identity changed");
    if (request.action.releaseHoldId !== undefined && existing.releaseHoldId !== request.action.releaseHoldId) throw new StateConflict("action release identity changed");
    if (request.action.studioRendererSource !== undefined && JSON.stringify(existing.studioRendererSource) !== JSON.stringify(request.action.studioRendererSource)) throw new StateConflict("action renderer identity changed");
    if (request.action.studioStudySource !== undefined && JSON.stringify(existing.studioStudySource) !== JSON.stringify(request.action.studioStudySource)) throw new StateConflict("action study identity changed");
    if (!production) throw new StateConflict("production not found");
    if (isStudioState(production.state)) {
     const fence = await readWorkFence(tx, this.accountId, request.productionId);
     if (fence.state === "paused" || (request.expectedWorkEpoch !== undefined && (fence.state !== "active" || fence.epoch !== request.expectedWorkEpoch))) {
      await assertWorkFence(tx, this.accountId, request.productionId, request.expectedWorkEpoch);
     }
    }
    return { production, action: existing };
   }
   revision(production, request.expectedRevision);
   active(production);
   const workFence = isStudioState(production.state) ? await assertWorkFence(tx, this.accountId, request.productionId, request.expectedWorkEpoch) : null;
   if (request.action.releaseHoldId !== undefined) {
    if (workFence === null || workFence.epoch !== request.action.releaseHoldId) throw new StateConflict("action release provenance changed");
    const { readStudioReviewedRelease } = await import("./studio/resume-hold.ts");
    const release = await readStudioReviewedRelease(tx, { accountId: this.accountId, productionId: request.productionId }, workFence.epoch);
    const source = request.action.studioRendererSource;
    if (source !== undefined && (!release || !release.rendererWaits.some((item) => item.logicalStepId === source.logicalStepId && item.actionId === source.actionId && item.inputDigest === source.inputDigest))) throw new StateConflict("renderer release identity changed");
    const study = request.action.studioStudySource;
    if (study !== undefined && (!release || !release.studies?.some((entry) => entry.stageId === study.stageId && entry.trigger === study.trigger
     && entry.jobs.some((job) => job.logicalStepId === study.logicalStepId && job.inputDigest === study.inputDigest)))) throw new StateConflict("study release identity changed");
   }
   if (request.guard !== undefined) await request.guard(tx);
   const now = this.now();
   const next: Production = { ...production, revision: production.revision + 1, status: request.nextStatus, state: request.nextState, updatedAtMs: now };
   const action: Action = {
    id: request.action.id, productionId: request.productionId, kind: request.action.kind, paid: request.action.paid, payload: request.action.payload, fingerprint, status: "pending", epoch: 0, owner: null, claimId: null, expiresAtMs: null, createdAtMs: now, updatedAtMs: now, result: null,
    ...(workFence === null ? {} : { authorizedEpoch: workFence.epoch }),
    ...(request.action.releaseHoldId === undefined ? {} : { releaseHoldId: request.action.releaseHoldId }),
    ...(request.action.studioRendererSource === undefined ? {} : { studioRendererSource: request.action.studioRendererSource }),
    ...(request.action.studioStudySource === undefined ? {} : { studioStudySource: request.action.studioStudySource }),
    ...(request.action.studioWorkId === undefined ? {} : { studioWorkId: request.action.studioWorkId }),
    ...(request.action.spendBudgetId === undefined ? {} : { spendBudgetId: request.action.spendBudgetId })
   };
   if (action.paid) {
    if (!this.reservePaid) throw new StateConflict("paid reservation authority not configured");
    await this.reservePaid(tx, { accountKey: this.accountKey, production, action });
   }
   tx.set(pp, next);
   tx.create(ap, action);
   return { production: next, action };
  });
 }

 /** A claim ID is unique to one dispatch attempt and can be retried safely. */
 async claim(productionId: string, actionId: string, expectedRevision: number, owner: string, claimId: string, leaseMs: number, expectedWorkEpoch?: string | null, authority?: (tx: StateTransaction) => Promise<void>): Promise<Lease | null> {
  nonempty(owner, "owner"); nonempty(claimId, "claim id");
  if (!Number.isSafeInteger(leaseMs) || leaseMs <= this.skew * 2) throw new Error("invalid lease duration");
  const pp = productionPath(this.accountKey, productionId), ap = actionPath(this.accountKey, actionId);
  return this.db.transaction(async (tx) => {
   if (authority !== undefined) await authority(tx);
   const production = await tx.get<Production>(pp);
   const action = await tx.get<Action>(ap);
   revision(production, expectedRevision);
   if (!action || action.productionId !== productionId) throw new StateConflict("action not found");
   active(production);
   const fence = isStudioState(production.state) ? await readWorkFence(tx, this.accountId, productionId) : null;
   if (fence !== null && (fence.state !== "active" || (expectedWorkEpoch !== undefined && fence.epoch !== expectedWorkEpoch))) return null;
   const now = this.now();
   if (fence !== null && !await authorizeStudioGateClaim(tx, this.accountId, productionId, action, fence.epoch, owner, claimId, now, this.skew)) return null;
   const workEpoch = fence === null ? {} : { workEpoch: fence.epoch };
   if (action.status === "succeeded" || action.status === "failed") return null;
   if (action.status === "running" && action.expiresAtMs !== null && action.expiresAtMs > now - this.skew) {
    if (action.expiresAtMs <= now + this.skew || action.owner !== owner || action.claimId !== claimId || (action.workEpoch ?? null) !== (fence?.epoch ?? null)) return null;
    return { actionId, productionId, owner, claimId, epoch: action.epoch, expiresAtMs: action.expiresAtMs, ...workEpoch };
   }
   // A paid dispatch may already have reached its provider. Expiry alone is
   // never evidence that it is safe to submit it again.
   if (action.status === "running" && action.paid) return null;
   const expiresAtMs = now + leaseMs;
   if (!Number.isSafeInteger(expiresAtMs) || !Number.isSafeInteger(action.epoch + 1)) throw new Error("lease overflow");
   const next: Action = { ...action, status: "running", owner, claimId, epoch: action.epoch + 1, expiresAtMs, updatedAtMs: now, ...workEpoch };
   tx.set(ap, next);
   return { actionId, productionId, owner, claimId, epoch: next.epoch, expiresAtMs, ...workEpoch };
  });
 }

 /** Renew with the exact current token. Each successful renewal invalidates it. */
 async renew(productionId: string, expectedRevision: number, lease: Lease, leaseMs: number): Promise<Lease> {
  if (!Number.isSafeInteger(leaseMs) || leaseMs <= this.skew * 2) throw new Error("invalid lease duration");
  const pp = productionPath(this.accountKey, productionId), ap = actionPath(this.accountKey, lease.actionId);
  return this.db.transaction(async (tx) => {
   const production = await tx.get<Production>(pp);
   const action = await tx.get<Action>(ap);
   revision(production, expectedRevision);
   active(production);
   const now = this.now();
   currentLease(action, productionId, lease, now, this.skew);
   if (isStudioState(production.state)) await assertWorkFence(tx, this.accountId, productionId, lease.workEpoch ?? null);
   const expiresAtMs = Math.max(action.expiresAtMs + 1, now + leaseMs);
   if (!Number.isSafeInteger(expiresAtMs)) throw new Error("lease overflow");
   tx.set(ap, { ...action, expiresAtMs, updatedAtMs: now });
   return { ...lease, expiresAtMs };
  });
 }

 /** Paid work may already have reached its provider. Suspending it preserves
  * the liability and requires reconciliation; it never returns to pending. */
 async release(productionId: string, expectedRevision: number, lease: Lease, authority?: (tx: StateTransaction) => Promise<void>): Promise<Action> {
  const pp = productionPath(this.accountKey, productionId), ap = actionPath(this.accountKey, lease.actionId);
  return this.db.transaction(async (tx) => {
   if (authority !== undefined) await authority(tx);
   const production = await tx.get<Production>(pp);
   const action = await tx.get<Action>(ap);
   revision(production, expectedRevision);
   active(production);
   const now = this.now();
   currentLease(action, productionId, lease, now, this.skew);
   if (isStudioState(production.state)) await assertWorkFence(tx, this.accountId, productionId, lease.workEpoch ?? null);
   const next: Action = { ...action, status: action.paid ? "running" : "pending", owner: null, claimId: null, expiresAtMs: action.paid ? now : null, updatedAtMs: now };
   tx.set(ap, next);
   return next;
  });
 }

 async finish(request: FinishRequest): Promise<{ production: Production; action: Action; nextAction: Action | null }> {
  canonical(request.result); canonical(request.nextState);
  if (!(request.outcome === "succeeded" || request.outcome === "failed")) throw new Error("invalid action outcome");
  if (!(request.nextStatus === "active" || request.nextStatus === "awaiting_review" || request.nextStatus === "completed")) throw new Error("invalid next status");
  if (request.lease.productionId !== request.productionId) throw new StateConflict("lease production mismatch");
  if (request.nextAction) {
   nonempty(request.nextAction.kind, "action kind");
   if (typeof request.nextAction.paid !== "boolean") throw new Error("invalid paid flag");
   if (request.nextStatus === "completed") throw new StateConflict("terminal production cannot enqueue");
  }
  const pp = productionPath(this.accountKey, request.productionId), ap = actionPath(this.accountKey, request.lease.actionId);
  const nextActionPath = request.nextAction ? actionPath(this.accountKey, request.nextAction.id) : null;
  return this.db.transaction(async (tx) => {
   const production = await tx.get<Production>(pp);
   const action = await tx.get<Action>(ap);
   const existingNext = nextActionPath ? await tx.get<Action>(nextActionPath) : null;
   revision(production, request.expectedRevision);
   active(production);
   const now = this.now();
   currentLease(action, request.productionId, request.lease, now, this.skew);
   const workFence = isStudioState(production.state) ? await assertWorkFence(tx, this.accountId, request.productionId, request.lease.workEpoch ?? null) : null;
   if (request.guard) await request.guard(tx, action, production);
   const next: Production = { ...production, revision: production.revision + 1, status: request.nextStatus, state: request.nextState, updatedAtMs: now };
   const done: Action = { ...action, status: request.outcome, result: request.result, owner: null, claimId: null, expiresAtMs: null, updatedAtMs: now };
   let nextAction: Action | null = null;
   if (request.nextAction && nextActionPath) {
    if (existingNext) throw new StateConflict("next action id already exists");
    const spec = request.nextAction;
    let releaseHoldId: string | undefined;
    if (workFence !== null) {
     const { readStudioReviewedRelease, studioReleaseScope } = await import("./studio/resume-hold.ts");
     const scope = studioReleaseScope(action, workFence.epoch);
     if (scope !== null) {
      const release = await readStudioReviewedRelease(tx, { accountId: this.accountId, productionId: request.productionId }, scope);
      const workId = spec.studioWorkId;
      if (!release || !workId || workId !== action.studioWorkId || !release.agentWork.some((item) => item.workId === workId)) throw new StateConflict("next action is not in the reviewed release");
      const { readAgentWork } = await import("./studio/agent-records.ts");
      const work = await readAgentWork(tx, { accountId: this.accountId, productionId: request.productionId }, workId);
      const reviewed = release.agentWork.find((item) => item.workId === workId);
      if (!work || !reviewed || work.inputBindingDigest !== reviewed.inputBindingDigest || work.executor !== reviewed.executor) throw new StateConflict("next action work binding changed");
      releaseHoldId = scope;
     }
    }
    const fingerprint = digest({ productionId: request.productionId, expectedRevision: request.expectedRevision, sourceActionId: action.id, sourceEpoch: action.epoch, nextStatus: request.nextStatus, nextState: request.nextState, kind: spec.kind, paid: spec.paid, payload: spec.payload });
    nextAction = {
     id: spec.id, productionId: request.productionId, kind: spec.kind, paid: spec.paid, payload: spec.payload, fingerprint, status: "pending", epoch: 0, owner: null, claimId: null, expiresAtMs: null, createdAtMs: now, updatedAtMs: now, result: null,
     ...(workFence === null ? {} : { authorizedEpoch: workFence.epoch }),
     ...(releaseHoldId === undefined ? {} : { releaseHoldId }),
     ...(spec.studioWorkId === undefined ? {} : { studioWorkId: spec.studioWorkId })
    };
    if (nextAction.paid) {
     if (!this.reservePaid) throw new StateConflict("paid reservation authority not configured");
     await this.reservePaid(tx, { accountKey: this.accountKey, production, action: nextAction });
    }
    tx.create(nextActionPath, nextAction);
   }
   tx.set(pp, next); tx.set(ap, done);
   return { production: next, action: done, nextAction };
  });
 }
 async cancel(id: string, expectedRevision: number): Promise<Production> {
  const pp = productionPath(this.accountKey, id);
  return this.db.transaction(async (tx) => {
   const production = await tx.get<Production>(pp);
   revision(production, expectedRevision); active(production);
   if (isStudioState(production.state)) await assertWorkFence(tx, this.accountId, id);
   const next: Production = { ...production, status: "cancelled", revision: production.revision + 1, updatedAtMs: this.now() };
   tx.set(pp, next);
   return next;
  });
 }
 /** Advisory snapshot only. A transaction-backed claim is required before doing work. */
 async recoverable(productionId?: string): Promise<Action[]> {
  const now = this.now();
  if (productionId !== undefined) {
   nonempty(productionId, "production id");
   const p = await this.getProduction(productionId);
   if (!p || p.status === "cancelled" || p.status === "completed") return [];
   if (isStudioState(p.state) && (await readWorkFence(this.db, this.accountId, productionId)).state !== "active") return [];
  }
  const actions = await this.db.listActions(this.accountKey, productionId);
  const candidates = actions.filter((a) => a.status === "pending" || (a.status === "running" && a.expiresAtMs !== null && a.expiresAtMs <= now - this.skew));
  if (productionId !== undefined) return candidates;
  const eligible = new Map<string, boolean>();
  for (const action of candidates) {
   if (eligible.has(action.productionId)) continue;
   const p = await this.getProduction(action.productionId);
   eligible.set(action.productionId, !!p && p.status !== "cancelled" && p.status !== "completed" &&
    (!isStudioState(p.state) || (await readWorkFence(this.db, this.accountId, action.productionId)).state === "active"));
  }
  return candidates.filter((a) => eligible.get(a.productionId) === true);
 }
}
