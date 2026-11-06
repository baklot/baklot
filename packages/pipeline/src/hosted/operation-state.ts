import { createHash, randomUUID } from "node:crypto";
import { BudgetRepository } from "./budget-state.ts";
import { hostedAccountKey, hostedActionPath, hostedProductionPath, StateConflict } from "./production-state.ts";
import type { Action, Json, Lease, Production, StateDatabase, StateTransaction } from "./production-state.ts";
import { prepareOperationIndexAppend, prepareOperationIndexTransition, readActionOperationIndexInTransaction } from "./operation-index.ts";
export { emptyActionOperationIndex, hostedActionOperationIndexPath, prepareActionOperationMembership, readActionOperationIndexInTransaction, verifyPreparedActionOperationMembershipInTransaction } from "./operation-index.ts";
export type { ActionOperationIndex, PreparedActionOperationMembership } from "./operation-index.ts";

/** Ordered arrays are significant: e.g. start and end reference plates differ. */
function canonical(value: Json): string {
 if (value === null || typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
 if (typeof value === "number" && Number.isFinite(value)) return JSON.stringify(value);
 if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
 if (typeof value === "object" && value !== null && Object.getPrototypeOf(value) === Object.prototype) return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key]!)}`).join(",")}}`;
 throw new Error("invalid JSON value");
}
export function operationInputDigest(value: Json): string { return createHash("sha256").update(canonical(value)).digest("hex"); }
function required(value: string, name: string): void {
 if (typeof value !== "string" || !value.trim() || Buffer.byteLength(value, "utf8") > 500) throw new Error(`invalid ${name}`);
}
function operationId(productionId: string, logicalStepId: string): string {
 required(productionId, "production id"); required(logicalStepId, "logical step id");
 return `operation-${operationInputDigest([productionId, logicalStepId])}`;
}
export function hostedOperationPath(accountId: string, id: string): string {
 required(id, "operation id");
 return `hostedAccounts/${hostedAccountKey(accountId)}/operations/${Buffer.from(id).toString("base64url")}`;
}
export interface TrustedQuote {
 provider: string; model: string; credentialRevision: number;
 requestDigest: string; quoteDigest: string; maximumMicros: number;
 /** Estimate is a reservation amount, not a guarantee of the final charge. */
 quoteKind?: "bounded" | "estimate";
 quoteSource?: "attested" | "provider_estimate" | "account_estimate";
 /** Digest of the exact credential-free HTTP transport, prepared before quoting. */
 transportDigest?: string;
}
export interface ProviderOperation extends TrustedQuote {
 id: string; productionId: string; parentActionId: string; logicalStepId: string; inputBindingDigest: string;
 state: "reserved" | "dispatching" | "acknowledged" | "result_ready" | "settled" | "unknown" | "not_submitted";
 dispatchNonce: string | null; providerJobId: string | null; acknowledgementDigest: string | null;
 resultDigest: string | null; costEvidenceDigest: string | null; actualMicros: number | null;
 indexOrdinal?: number;
 dispatchConsumed?: boolean;
}
export interface OperationContext { production: Production; action: Omit<Action, "payload" | "result"> & Partial<Pick<Action, "payload" | "result">>; lease: Lease; preparedAuthority?: unknown }
export interface OperationAuthority {
 /** Prepare controller content outside the transaction; the handle is produced
  * by trusted server code and revalidated by quote/dispatch inside the tx. */
 prepare?(input: { productionId: string; operationId: string; expectedRevision: number; lease: Lease; phase: "begin" | "observe" | "dispatch" | "poll" }): Promise<unknown>;
 /** Trusted server implementation checks current intent/reviews, credential metadata,
  * and resolves a bounded tariff. For model_review, rederive the current review
  * action and verify the exact input binding, request bytes, gate, evidence and
  * selected provider/model/credential revision. Read only; Firestore can retry. */
 quote(tx: StateTransaction, context: OperationContext & { logicalStepId: string; inputBindingDigest: string }): Promise<TrustedQuote>;
 /** Recheck the same authority, bindings and credential revision on dispatch or
  * model-review replay. */
 dispatch(tx: StateTransaction, context: OperationContext & { operation: ProviderOperation; phase?: "dispatch" | "poll" | "replay" }): Promise<void>;
 /** Verify final provider billing evidence or authoritative non-submission evidence. */
 cost(tx: StateTransaction, operation: ProviderOperation, evidenceDigest: string, kind: "result" | "not_submitted"): Promise<number>;
}
export interface OperationOptions { maxClockSkewMs: number; clock?: () => number; authority: OperationAuthority }
export interface BeginOperationRequest { productionId: string; expectedRevision: number; lease: Lease; logicalStepId: string; inputBindingDigest: string }
export interface DispatchPermit { operationId: string; nonce: string }
export interface OperationTransport { endpointId: string; url: string; method: string; bodyDigest: string }
export function operationTransportDigest(transport: OperationTransport): string {
 return operationInputDigest([transport.endpointId, transport.url, transport.method, transport.bodyDigest]);
}
export type OperationDisposition = "send" | "poll" | "reuse" | "held";
function disposition(operation: ProviderOperation): OperationDisposition {
 switch (operation.state) {
  case "reserved": return "send";
  case "acknowledged": return "poll";
  case "settled": return "reuse";
  default: return "held";
 }
}
function quoteValid(quote: TrustedQuote): void {
 required(quote.provider, "provider"); required(quote.model, "model"); required(quote.requestDigest, "request digest"); required(quote.quoteDigest, "quote digest");
 if (!Number.isSafeInteger(quote.credentialRevision) || quote.credentialRevision < 1 || !Number.isSafeInteger(quote.maximumMicros) || quote.maximumMicros < 1 || (quote.quoteKind !== undefined && quote.quoteKind !== "bounded" && quote.quoteKind !== "estimate")) throw new StateConflict("invalid trusted quote");
}

/** A repository is scoped to the authenticated account, not request-supplied ownership.
 * Authority callbacks are server-owned and perform only transaction reads. */
export class OperationRepository {
 private readonly budget: BudgetRepository;
 private readonly clock: () => number;
 constructor(private readonly db: StateDatabase, private readonly accountId: string, private readonly options: OperationOptions) {
  hostedAccountKey(accountId);
  if (!Number.isSafeInteger(options.maxClockSkewMs) || options.maxClockSkewMs < 0 || !options.authority) throw new Error("invalid operation authority");
  this.budget = new BudgetRepository(db, accountId); this.clock = options.clock ?? Date.now;
 }
 private now(): number {
  const now = this.clock(); if (!Number.isSafeInteger(now) || now < 0) throw new Error("invalid server clock"); return now;
 }
 private async context(tx: StateTransaction, productionId: string, expectedRevision: number, lease: Lease, preparedAuthority: unknown): Promise<OperationContext> {
  const production = await tx.get<Production>(hostedProductionPath(this.accountId, productionId));
  const action = await tx.get<OperationContext["action"]>(hostedActionPath(this.accountId, lease.actionId));
  if (!production || !Number.isSafeInteger(expectedRevision) || production.revision !== expectedRevision) throw new StateConflict("production revision or status conflict");
  if (lease.productionId !== productionId || !action || action.productionId !== productionId || action.status !== "running" || action.owner !== lease.owner || action.claimId !== lease.claimId || action.epoch !== lease.epoch || action.expiresAtMs === null || action.expiresAtMs <= this.now() + this.options.maxClockSkewMs) throw new StateConflict("stale or expired lease");
  if (action.kind === "model_review" ? production.status !== "awaiting_review" : production.status !== "active") throw new StateConflict("production revision or status conflict");
  if (action.paid) throw new StateConflict("child operation requires unreserved parent action");
  return { production, action, lease, preparedAuthority };
 }
 getOperation(id: string): Promise<ProviderOperation | null> { return this.db.get(hostedOperationPath(this.accountId, id)); }
 async beginOperation(request: BeginOperationRequest): Promise<{ disposition: OperationDisposition; operation: ProviderOperation }> {
  required(request.inputBindingDigest, "input binding digest");
  const id = operationId(request.productionId, request.logicalStepId), path = hostedOperationPath(this.accountId, id);
  const observed = this.options.authority.prepare ? await this.db.get<ProviderOperation>(path) : null;
  const prepared = await this.options.authority.prepare?.({ productionId: request.productionId, operationId: id, expectedRevision: request.expectedRevision, lease: request.lease, phase: observed ? "observe" : "begin" });
  return this.db.transaction(async (tx) => {
   const context = await this.context(tx, request.productionId, request.expectedRevision, request.lease, prepared);
   const existing = await tx.get<ProviderOperation>(path);
   const index = await readActionOperationIndexInTransaction(tx, this.accountId, request.productionId, context.action.id);
   if (existing) {
    await prepareOperationIndexTransition(tx, this.accountId, existing, existing.state);
    if (existing.productionId !== request.productionId || existing.logicalStepId !== request.logicalStepId || existing.parentActionId !== context.action.id || existing.inputBindingDigest !== request.inputBindingDigest) throw new StateConflict("operation binding conflict");
    if (context.action.kind === "model_review") await this.options.authority.dispatch(tx, { ...context, operation: existing, phase: "replay" });
    return { disposition: disposition(existing), operation: existing };
   }
   const append = await prepareOperationIndexAppend(tx, this.accountId, index, id);
   const quote = await this.options.authority.quote(tx, { ...context, logicalStepId: request.logicalStepId, inputBindingDigest: request.inputBindingDigest });
   quoteValid(quote);
   const operation: ProviderOperation = { ...quote, id, productionId: request.productionId, parentActionId: context.action.id, logicalStepId: request.logicalStepId, inputBindingDigest: request.inputBindingDigest, indexOrdinal: append.ordinal, state: "reserved", dispatchNonce: null, providerJobId: null, acknowledgementDigest: null, resultDigest: null, costEvidenceDigest: null, actualMicros: null };
   await this.budget.reserveInTransaction(tx, request.productionId, id, quote.maximumMicros);
   tx.create(path, operation);
   append.commit();
   return { disposition: "send", operation };
  });
 }
 /** The transaction is the dispatch linearization point. A permit cannot be
  * reissued, even after a crash. Cancellation cannot revoke an issued permit. */
 async authorizeDispatch(request: { operationId: string; productionId: string; expectedRevision: number; lease: Lease }): Promise<DispatchPermit> {
  const nonce = randomUUID(), path = hostedOperationPath(this.accountId, request.operationId);
  const prepared = await this.options.authority.prepare?.({ productionId: request.productionId, operationId: request.operationId, expectedRevision: request.expectedRevision, lease: request.lease, phase: "dispatch" });
  return this.db.transaction(async (tx) => {
   const context = await this.context(tx, request.productionId, request.expectedRevision, request.lease, prepared);
   const operation = await tx.get<ProviderOperation>(path);
   if (!operation || operation.id !== request.operationId || operation.productionId !== request.productionId || operation.parentActionId !== context.action.id || operation.state !== "reserved") throw new StateConflict("operation not dispatchable");
   const transition = await prepareOperationIndexTransition(tx, this.accountId, operation, "dispatching");
   await this.options.authority.dispatch(tx, { ...context, operation, phase: "dispatch" });
   tx.set(path, { ...operation, state: "dispatching", dispatchNonce: nonce, dispatchConsumed: false } satisfies ProviderOperation);
   transition();
   return { operationId: operation.id, nonce };
  });
 }
 /** Atomically consume the issued nonce only for the exact transport selected
  * by trusted quote authority. This check precedes the external HTTP call. */
 async consumeDispatch(request: { permit: DispatchPermit; productionId: string; expectedRevision: number; lease: Lease; transport: OperationTransport }): Promise<void> {
  const path = hostedOperationPath(this.accountId, request.permit.operationId);
  const prepared = await this.options.authority.prepare?.({ productionId: request.productionId, operationId: request.permit.operationId, expectedRevision: request.expectedRevision, lease: request.lease, phase: "dispatch" });
  await this.db.transaction(async (tx) => {
   const context = await this.context(tx, request.productionId, request.expectedRevision, request.lease, prepared);
   const operation = await this.observation(tx, request.permit);
   if (operation.productionId !== request.productionId || operation.parentActionId !== context.action.id || operation.state !== "dispatching" || operation.dispatchConsumed !== false) throw new StateConflict("dispatch permit unavailable");
   if (!operation.transportDigest || operation.transportDigest !== operationTransportDigest(request.transport)) throw new StateConflict("dispatch transport binding conflict");
   const transition = await prepareOperationIndexTransition(tx, this.accountId, operation, "dispatching");
   await this.options.authority.dispatch(tx, { ...context, operation, phase: "dispatch" });
   tx.set(path, { ...operation, dispatchConsumed: true } satisfies ProviderOperation);
   transition();
  });
 }
 /** Poll only exact acknowledged KIE, Fal or Atlas job routes, never a URL
  * returned by a provider. Each GET receives its own scoped check. */
 async authorizePoll(request: { operationId: string; productionId: string; expectedRevision: number; lease: Lease; transport: OperationTransport }): Promise<void> {
  const prepared = await this.options.authority.prepare?.({ productionId: request.productionId, operationId: request.operationId, expectedRevision: request.expectedRevision, lease: request.lease, phase: "poll" });
  await this.db.transaction(async (tx) => {
   const context = await this.context(tx, request.productionId, request.expectedRevision, request.lease, prepared);
   const operation = await tx.get<ProviderOperation>(hostedOperationPath(this.accountId, request.operationId));
   if (!operation || operation.productionId !== request.productionId || operation.parentActionId !== context.action.id || operation.state !== "acknowledged" || !operation.providerJobId) throw new StateConflict("operation not pollable");
   const transport = request.transport;
   let url: URL;
   try { url = new URL(transport.url); } catch { throw new StateConflict("invalid poll URL"); }
   const emptyBody = createHash("sha256").update("").digest("hex");
   const kie = (operation.provider === "kie.video" || operation.provider === "kie.music") && url.host === "api.kie.ai" && url.pathname === "/api/v1/jobs/recordInfo" && [...url.searchParams.keys()].length === 1 && url.searchParams.get("taskId") === operation.providerJobId;
   const parts = operation.model.split("/");
   const falRoot = parts.length >= 2 && parts.slice(0, 2).every((part) => /^[a-zA-Z0-9_-]+$/.test(part)) ? `/${parts[0]}/${parts[1]}/requests/${operation.providerJobId}` : "";
   const fal = operation.provider === "fal.video" && url.host === "queue.fal.run" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(operation.providerJobId) && !url.search && (url.pathname === falRoot || url.pathname === `${falRoot}/status`);
   const atlas = operation.provider === "atlas.video" && url.host === "api.atlascloud.ai" && /^[a-zA-Z0-9_-]{1,500}$/.test(operation.providerJobId) && !url.search && url.pathname === `/api/v1/model/prediction/${operation.providerJobId}`;
   if ((!kie && !fal && !atlas) || transport.endpointId !== operation.provider || transport.method !== "GET" || transport.bodyDigest !== emptyBody || url.protocol !== "https:" || url.username || url.password || url.hash) throw new StateConflict("poll transport binding conflict");
   await this.options.authority.dispatch(tx, { ...context, operation, phase: "poll" });
  });
 }
 private async observation(tx: StateTransaction, permit: DispatchPermit): Promise<ProviderOperation> {
  required(permit.nonce, "dispatch nonce");
  const operation = await tx.get<ProviderOperation>(hostedOperationPath(this.accountId, permit.operationId));
  if (!operation || operation.dispatchNonce !== permit.nonce) throw new StateConflict("operation nonce conflict");
  return operation;
 }
 async recordAcknowledgement(permit: DispatchPermit, providerJobId: string, acknowledgementDigest: string): Promise<void> {
  required(providerJobId, "provider job id"); required(acknowledgementDigest, "acknowledgement digest");
  await this.db.transaction(async (tx) => {
   const operation = await this.observation(tx, permit);
   if (operation.providerJobId !== null) {
    if (operation.providerJobId !== providerJobId || operation.acknowledgementDigest !== acknowledgementDigest) throw new StateConflict("acknowledgement conflict");
    return;
   }
   if (operation.state !== "dispatching" && operation.state !== "unknown") throw new StateConflict("operation cannot acknowledge");
   const transition = await prepareOperationIndexTransition(tx, this.accountId, operation, "acknowledged");
   tx.set(hostedOperationPath(this.accountId, operation.id), { ...operation, state: "acknowledged", providerJobId, acknowledgementDigest } satisfies ProviderOperation);
   transition();
  });
 }
 async markUnknown(permit: DispatchPermit): Promise<void> {
  await this.db.transaction(async (tx) => {
   const operation = await this.observation(tx, permit);
   if (operation.state === "unknown") return;
   if (operation.state !== "dispatching") throw new StateConflict("operation is not awaiting submission");
   const transition = await prepareOperationIndexTransition(tx, this.accountId, operation, "unknown");
   tx.set(hostedOperationPath(this.accountId, operation.id), { ...operation, state: "unknown" } satisfies ProviderOperation);
   transition();
  });
 }
 /** Store a result whose cost remains unknown without releasing its reservation. */
 async recordResultPendingCost(permit: DispatchPermit, resultDigest: string): Promise<void> {
  required(resultDigest, "result digest");
  await this.db.transaction(async (tx) => {
   const operation = await this.observation(tx, permit);
   if (operation.resultDigest !== null && operation.resultDigest !== resultDigest) throw new StateConflict("result conflict");
   if (operation.state === "result_ready" || operation.state === "settled") return;
   if (!["dispatching", "acknowledged", "unknown"].includes(operation.state)) throw new StateConflict("operation cannot record result");
   const transition = await prepareOperationIndexTransition(tx, this.accountId, operation, "result_ready");
   tx.set(hostedOperationPath(this.accountId, operation.id), { ...operation, resultDigest, state: "result_ready" } satisfies ProviderOperation);
   transition();
  });
 }
 async recordResultAndSettle(permit: DispatchPermit, resultDigest: string, costEvidenceDigest: string): Promise<void> {
  required(resultDigest, "result digest"); required(costEvidenceDigest, "cost evidence digest");
  await this.db.transaction(async (tx) => {
   const operation = await this.observation(tx, permit);
   if (operation.state === "settled") {
    if (operation.resultDigest !== resultDigest || operation.costEvidenceDigest !== costEvidenceDigest) throw new StateConflict("settlement conflict");
    return;
   }
   if (!["dispatching", "acknowledged", "unknown", "result_ready"].includes(operation.state) || (operation.resultDigest !== null && operation.resultDigest !== resultDigest)) throw new StateConflict("operation result conflict");
   const transition = await prepareOperationIndexTransition(tx, this.accountId, operation, "settled");
   const actualMicros = await this.options.authority.cost(tx, operation, costEvidenceDigest, "result");
   await this.budget.settleInTransaction(tx, operation.id, actualMicros, costEvidenceDigest);
   tx.set(hostedOperationPath(this.accountId, operation.id), { ...operation, resultDigest, costEvidenceDigest, actualMicros, state: "settled" } satisfies ProviderOperation);
   transition();
  });
 }
 /** A never-authorized operation is known not to have been submitted. Racing
  * dispatch and cancellation conflict on the same operation document. */
 async cancelReservedOperation(id: string): Promise<void> {
  const path = hostedOperationPath(this.accountId, id);
  const evidence = "hosted:cancelled-before-dispatch";
  await this.db.transaction(async (tx) => {
   const operation = await tx.get<ProviderOperation>(path);
   if (!operation) throw new StateConflict("operation not found");
   if (operation.state === "not_submitted" && operation.costEvidenceDigest === evidence) return;
   if (operation.state !== "reserved" || operation.dispatchNonce !== null) throw new StateConflict("operation already dispatched");
   const transition = await prepareOperationIndexTransition(tx, this.accountId, operation, "not_submitted");
   await this.budget.settleInTransaction(tx, operation.id, 0, evidence);
   tx.set(path, { ...operation, state: "not_submitted", actualMicros: 0, costEvidenceDigest: evidence } satisfies ProviderOperation);
   transition();
  });
 }
 /** Only trusted authoritative non-submission evidence can release an uncertain
  * dispatched request. The operation is terminal, never silently resubmitted. */
 async reconcileOperation(permit: DispatchPermit, evidenceDigest: string): Promise<void> {
  required(evidenceDigest, "non-submission evidence digest");
  await this.db.transaction(async (tx) => {
   const operation = await this.observation(tx, permit);
   if (operation.state === "not_submitted") {
    if (operation.costEvidenceDigest !== evidenceDigest) throw new StateConflict("reconciliation conflict");
    return;
   }
   if (!["dispatching", "unknown"].includes(operation.state)) throw new StateConflict("operation cannot be reconciled as not submitted");
   const transition = await prepareOperationIndexTransition(tx, this.accountId, operation, "not_submitted");
   const actualMicros = await this.options.authority.cost(tx, operation, evidenceDigest, "not_submitted");
   if (actualMicros !== 0) throw new StateConflict("non-submission must have zero cost");
   await this.budget.settleInTransaction(tx, operation.id, 0, evidenceDigest);
   tx.set(hostedOperationPath(this.accountId, operation.id), { ...operation, costEvidenceDigest: evidenceDigest, actualMicros: 0, state: "not_submitted" } satisfies ProviderOperation);
   transition();
  });
 }
}
