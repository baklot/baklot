import { createHash } from "node:crypto";
import { hostedActionPath, hostedProductionPath, StateConflict, type AccountId, type Action, type Json, type Lease, type Production, type StateDatabase } from "../production-state.ts";
import { deriveNextReview, validateReviewCompletion, type Completion, type Evidence, type GateRecord, type NextReview, type ReviewSnapshot } from "./index.ts";
import type { HostedControllerRecord } from "../controller-state.ts";
import { deriveHostedWorkflowProjection } from "../controller.ts";
import { evaluateWorkflowGraph, type WorkflowEvidence, type WorkflowGraphInput } from "../workflow-graph.ts";

/** Server-only state.agentReview payload. Identity and version come from the production
 * envelope, never this document or the reviewer. The workflow owner writes this state;
 * clients must not be permitted to replace it via an unrestricted state endpoint. */
export type PersistedAgentReview = Omit<ReviewSnapshot, "productionId" | "productionVersion">;
export function agentReviewWakeId(accountId: string, productionId: string, actionId: string, resultDigest: string): string {
 return `wake-agent-${createHash("sha256").update(JSON.stringify([accountId, productionId, actionId, resultDigest])).digest("hex")}`;
}
export function createPersistedAgentReview(params: {
 stageId: string;
 artifactDigest: string;
 inputDigest: string;
 contextDigest: string;
 rubricDigest: string;
 policyDigest: string;
 implementationDigest: string;
 controlEvidenceDigest: string;
 requiredGateIds: readonly string[];
 gates: readonly GateRecord[];
 evidence: readonly Evidence[];
 feedbackStatus?: "clear" | "open" | "unknown";
}): PersistedAgentReview {
 return {
  stageId: params.stageId,
  stageStatus: "ready_for_review",
  reviewStatus: "pending",
  feedbackStatus: params.feedbackStatus ?? "clear",
  artifactDigest: params.artifactDigest,
  inputDigest: params.inputDigest,
  contextDigest: params.contextDigest,
  rubricDigest: params.rubricDigest,
  policyDigest: params.policyDigest,
  implementationDigest: params.implementationDigest,
  controlEvidenceDigest: params.controlEvidenceDigest,
  requiredGateIds: params.requiredGateIds,
  gates: params.gates,
  evidence: params.evidence,
 };
}

/** This store must resolve a digest only within the authenticated account. It must not
 * accept a caller-provided object path or URL. Returned bytes are verified independently. */
export interface AccountContentStore {
 read(accountId: AccountId, digest: string): Promise<{ bytes: Uint8Array; mediaType: string }>;
}
export interface BoundRead {
 productionId: string;
 actionId: string;
 productionVersion: number;
 kind: "artifact" | "input" | "context" | "rubric" | "evidence";
 digest: string;
}

function object(value: unknown): value is Record<string, unknown> {
 return value !== null && typeof value === "object" && !Array.isArray(value);
}
function snapshot(production: Production | null, productionId: string): ReviewSnapshot | null {
 if (!production || production.id !== productionId || production.status !== "awaiting_review"
  || !Number.isSafeInteger(production.revision) || production.revision < 0
  || !object(production.state) || !object(production.state.agentReview)) return null;
 const review = production.state.agentReview;
 // Explicit selection prevents persisted or client-controlled identity/version overrides.
 return {
  productionId, productionVersion: production.revision,
  stageId: review.stageId, stageStatus: review.stageStatus, reviewStatus: review.reviewStatus,
  feedbackStatus: review.feedbackStatus, artifactDigest: review.artifactDigest, inputDigest: review.inputDigest,
  contextDigest: review.contextDigest, rubricDigest: review.rubricDigest, policyDigest: review.policyDigest,
  implementationDigest: review.implementationDigest, controlEvidenceDigest: review.controlEvidenceDigest,
  requiredGateIds: review.requiredGateIds, gates: review.gates, evidence: review.evidence,
 } as unknown as ReviewSnapshot;
}

/** FirestoreStateDatabase supplies retryable serializable transactions. No provider call or
 * external side effect runs in a transaction callback. Authenticated server context supplies
 * accountId to every method; this class is not itself an authentication boundary. */
export class AgentReviewRepository {
 constructor(private readonly db: StateDatabase, private readonly content: AccountContentStore,
  private readonly clock: () => number = Date.now) { }

 async nextReview(accountId: AccountId, productionId: string): Promise<NextReview> {
  const path = hostedProductionPath(accountId, productionId);
  const current = snapshot(await this.db.get<Production>(path), productionId);
  return current ? deriveNextReview(current) : { status: "held", reason: "invalid_snapshot" };
 }

 async completeReview(accountId: AccountId, productionId: string, result: unknown): Promise<Completion> {
  const path = hostedProductionPath(accountId, productionId);
  return this.db.transaction(async (tx) => {
   const production = await tx.get<Production>(path);
   const current = snapshot(production, productionId);
   if (!current || !production || !object(production.state) || !object(production.state.agentReview)) {
    return { status: "refused", reason: "held:invalid_snapshot" };
   }
   const completion = validateReviewCompletion(current, result);
   if (completion.status !== "accepted") return completion;
   const now = this.clock();
   if (!Number.isSafeInteger(now) || now < 0) {
    throw new Error("invalid review transaction metadata");
   }
   const baseState = object(production.state) ? production.state : {};
   const agentReviewState = object(baseState.agentReview) ? baseState.agentReview : {};
   const state = {
    ...baseState,
    agentReview: {
     ...agentReviewState,
     reviewStatus: completion.review.outcome,
     agentResult: completion.review,
    },
   } as unknown as Json;
   const resultDigest = `sha256:${createHash("sha256").update(JSON.stringify(completion.review)).digest("hex")}`;
   const wakeId = agentReviewWakeId(accountId, productionId, completion.review.actionId, resultDigest);
   const actionPath = hostedActionPath(accountId, wakeId);
   const existing = await tx.get<Action>(actionPath);
   if (existing) throw new StateConflict("agent review wake already exists while review is pending");
   tx.set(path, { ...production, state, updatedAtMs: now });
   if (!existing) {
    const payload = {
     version: 1,
     productionId,
     actionId: completion.review.actionId,
     resultDigest,
     outcome: completion.review.outcome,
    };
    const wakeAction: Action = {
     id: wakeId,
     productionId,
     kind: "hosted.agent-review-wake",
     paid: false,
     payload: payload as unknown as Json,
     fingerprint: resultDigest.slice(7),
     status: "pending",
     epoch: 0,
     owner: null,
     claimId: null,
     expiresAtMs: null,
     createdAtMs: now,
     updatedAtMs: now,
     result: null,
    };
    tx.create(actionPath, wakeAction);
   }
   return completion;
  });
 }

 async readBound(accountId: AccountId, request: BoundRead): Promise<{ bytes: Uint8Array; mediaType: string }> {
  const allowed = async (): Promise<boolean> => {
   const next = await this.nextReview(accountId, request.productionId);
   if (next.status !== "ready" || next.action.id !== request.actionId
    || next.action.expectedProductionVersion !== request.productionVersion) return false;
   const bindings = next.action.bindings;
   switch (request.kind) {
    case "artifact": return request.digest === bindings.artifactDigest;
    case "input": return request.digest === bindings.inputDigest;
    case "context": return request.digest === bindings.contextDigest;
    case "rubric": return request.digest === bindings.rubricDigest;
    case "evidence": return bindings.evidence.some((e) => e.digest === request.digest);
    default: return false;
   }
  };
  if (!await allowed()) throw new Error("bound content unavailable");
  const content = await this.content.read(accountId, request.digest);
  if (!(content.bytes instanceof Uint8Array) || typeof content.mediaType !== "string" || !content.mediaType
   || `sha256:${createHash("sha256").update(content.bytes).digest("hex")}` !== request.digest
   || !await allowed()) throw new Error("bound content unavailable");
  return content;
 }
}

export interface WakeHostedAgentReviewInput {
 db: StateDatabase;
 accountId: string;
 lease: Lease;
 expectedRevision: number;
 clock?: () => number;
 maxClockSkewMs: number;
 assertLeaseActive?: () => void;
}

/** Fenced handler for hosted.agent-review-wake. Synchronizes advisory evidence into
 * controller record and workflow graph projection, never advances human approval. */
export async function wakeHostedAgentReview(input: WakeHostedAgentReviewInput): Promise<{ production: Production; nextAction: Action | null }> {
 return input.db.transaction(async (tx) => {
  const nowMs = (input.clock ?? Date.now)();
  if (!Number.isSafeInteger(nowMs) || !Number.isSafeInteger(input.maxClockSkewMs) || input.maxClockSkewMs < 0) {
   throw new StateConflict("invalid controller clock");
  }
  const path = hostedProductionPath(input.accountId, input.lease.productionId);
  const actionPath = hostedActionPath(input.accountId, input.lease.actionId);
  const production = await tx.get<Production>(path);
  const action = await tx.get<Action>(actionPath);
  const record = await tx.get<HostedControllerRecord>(`${path}/controller/current`);
  if (!production || !action || !record || production.revision !== input.expectedRevision
   || production.status !== "awaiting_review" || record.productionRevision !== production.revision
   || action.productionId !== production.id || action.kind !== "hosted.agent-review-wake"
   || action.paid || action.status !== "running" || action.owner !== input.lease.owner
   || action.claimId !== input.lease.claimId || action.epoch !== input.lease.epoch
   || action.expiresAtMs === null || action.expiresAtMs <= nowMs + input.maxClockSkewMs) {
   throw new StateConflict("stale agent review wake transition");
  }
  if (!object(action.payload) || action.payload.version !== 1 || action.payload.productionId !== production.id
   || typeof action.payload.actionId !== "string" || typeof action.payload.resultDigest !== "string"
   || typeof action.payload.outcome !== "string"
   || action.id !== agentReviewWakeId(input.accountId, production.id, action.payload.actionId, action.payload.resultDigest)) {
   throw new StateConflict("invalid agent review wake binding");
  }
  const { actionId, resultDigest, outcome } = action.payload;
  const state = object(production.state) ? production.state : {};
  const agentReview = object(state.agentReview) ? state.agentReview : null;
  if (!agentReview || !object(agentReview.agentResult)) {
   throw new StateConflict("authoritative agent review result unavailable");
  }
  const agentResult = agentReview.agentResult as Record<string, unknown>;
  if (agentResult.actionId !== actionId || agentResult.productionVersion !== production.revision
   || agentResult.outcome !== outcome
   || `sha256:${createHash("sha256").update(JSON.stringify(agentResult)).digest("hex")}` !== resultDigest) {
   throw new StateConflict("agent review result does not match wake binding");
  }

  const stageId = typeof agentReview.stageId === "string" ? agentReview.stageId : null;
  const gate = stageId === "board" ? "greenlight" : stageId === "screening" ? "screening" : stageId === "package" ? "package" : stageId === "produce" ? "review" : null;
  const station = gate === "package" ? "deliver" : gate === "review" ? "produce" : "intent";
  if (!gate) throw new StateConflict("unknown review gate for agent review");

  const matching = record.graphInput.units.filter((item) => item.station === station);
  const unit = matching[0];
  if (!unit) throw new StateConflict("workflow unit not found for agent review gate");
  const binding = unit.bindings[gate] ?? {
   artifactDigest: typeof agentReview.artifactDigest === "string" ? agentReview.artifactDigest : "",
   inputDigest: typeof agentReview.inputDigest === "string" ? agentReview.inputDigest : "",
   rubricDigest: typeof agentReview.rubricDigest === "string" ? agentReview.rubricDigest : "",
   configDigest: typeof agentReview.configDigest === "string" ? agentReview.configDigest : "",
   controlDigest: record.controlDigest,
   implementationDigest: record.implementationDigest,
  };

  const agentEvidence: WorkflowEvidence = {
   station,
   unitId: unit.unitId,
   gate,
   binding,
   evidenceId: actionId,
   instrumentAvailable: true,
   result: outcome === "pass" ? "pass" : "fail",
   authority: "agent",
   recordedAt: typeof agentResult.recordedAt === "string" ? agentResult.recordedAt : new Date(nowMs).toISOString(),
  };

  const graphInput: WorkflowGraphInput = {
   ...record.graphInput,
   evidence: [
    ...record.graphInput.evidence.filter((e) => !(e.authority === "agent" && e.station === station && e.unitId === unit.unitId && e.gate === gate)),
    agentEvidence,
   ],
  };

  const nextRecord: HostedControllerRecord = { ...record, graphInput };
  const workflow = deriveHostedWorkflowProjection({ id: production.id, revision: production.revision }, graphInput);
  const baseState = object(production.state) ? production.state : {};
  const nextProduction: Production = {
   ...production,
   state: { ...baseState, workflow } as unknown as Json,
   updatedAtMs: nowMs,
  };

  const result = { actionId, resultDigest, outcome, synchronizedAtMs: nowMs } as unknown as Json;
  const commitNow = (input.clock ?? Date.now)();
  if (!Number.isSafeInteger(commitNow) || action.expiresAtMs <= commitNow + input.maxClockSkewMs) {
   throw new StateConflict("controller lease expired before commit");
  }
  input.assertLeaseActive?.();

  tx.set(path, nextProduction);
  tx.set(`${path}/controller/current`, nextRecord);
  tx.set(actionPath, {
   ...action,
   status: "succeeded",
   owner: null,
   claimId: null,
   expiresAtMs: null,
   updatedAtMs: nowMs,
   result,
  });

  return { production: nextProduction, nextAction: null };
 });
}

/** Paged productions keep the immutable controller head. This wake only verifies
 * the already stored agent result and completes the wake action. It does not
 * write a human review or replace controller/current. */
export async function wakeHostedAgentReviewV2(input: WakeHostedAgentReviewInput): Promise<{ production: Production }> {
 const nowMs = (input.clock ?? Date.now)();
 if (!Number.isSafeInteger(nowMs) || !Number.isSafeInteger(input.maxClockSkewMs) || input.maxClockSkewMs < 0) throw new StateConflict("invalid controller clock");
 const path = hostedProductionPath(input.accountId, input.lease.productionId);
 const actionPath = hostedActionPath(input.accountId, input.lease.actionId);
 return input.db.transaction(async (tx) => {
  const production = await tx.get<Production>(path);
  const action = await tx.get<Action>(actionPath);
  const state = production && object(production.state) ? production.state : null;
  if (!production || !action || !state || state.hostedAdmission !== "outbox-v2" || state.stateFormat !== "immutable-pages-v1" || production.revision !== input.expectedRevision || production.id !== input.lease.productionId || action.productionId !== production.id || action.kind !== "hosted.agent-review-wake" || action.status !== "running" || action.owner !== input.lease.owner || action.claimId !== input.lease.claimId || action.epoch !== input.lease.epoch || action.expiresAtMs === null || action.expiresAtMs <= nowMs + input.maxClockSkewMs) throw new StateConflict("stale paged agent review wake");
  const payload = object(action.payload) ? action.payload : null;
  const agentReview = object(state.agentReview) ? state.agentReview : null;
  const agentResult = agentReview && object(agentReview.agentResult) ? agentReview.agentResult : null;
  if (!payload || payload.version !== 1 || payload.productionId !== production.id || typeof payload.actionId !== "string" || typeof payload.resultDigest !== "string" || typeof payload.outcome !== "string" || !agentResult || agentResult.actionId !== payload.actionId || agentResult.productionVersion !== production.revision || agentResult.outcome !== payload.outcome || `sha256:${createHash("sha256").update(JSON.stringify(agentResult)).digest("hex")}` !== payload.resultDigest || action.id !== agentReviewWakeId(input.accountId, production.id, payload.actionId, payload.resultDigest)) throw new StateConflict("paged agent review result does not match wake");
  input.assertLeaseActive?.();
  const finished: Action = { ...action, status: "succeeded", owner: null, claimId: null, expiresAtMs: null, updatedAtMs: nowMs, result: { actionId: payload.actionId, resultDigest: payload.resultDigest, outcome: payload.outcome, humanApproval: false } as unknown as Json };
  tx.set(actionPath, finished);
  return { production };
 });
}
