import { deriveHostedWorkUnit, type HostedControllerSnapshot, type HostedSoundPlan, type HostedUnitEvent } from "./controller.ts";
import { evaluateWorkflowGraph, type HumanReviewBinding, type WorkflowGraphInput } from "./workflow-graph.ts";
import { hostedActionPath, hostedProductionPath, StateConflict, type Action, type Lease, type Production, type StateDatabase, type StateTransaction } from "./production-state.ts";
import { hostedContentDigest, type HostedIntentInput } from "./intent.ts";
import { verifyControllerNativeReviews } from "./controller-native-review.ts";
import { verifyControllerAuthoritativeInputs } from "./controller-authority.ts";

/** Server-owned input record. This is not a grant or a client command. Its
 * verifier must read the underlying plan, policies, gate evidence and native
 * passkey reviews in the same transaction, and reject every mismatch. */
export interface HostedControllerRecord {
 accountId: string;
 productionId: string;
 productionRevision: number;
 plan: unknown;
 planDigest: string;
 policy: HostedIntentInput["policy"];
 graphInput: WorkflowGraphInput;
 events: HostedUnitEvent[];
 humanReviews: Partial<Record<"greenlight" | "screening" | "package", HumanReviewBinding>>;
 sound: HostedSoundPlan | null;
 implementationDigest: string;
 controlDigest: string;
 heldReason?: string | null;
}
export type VerifyControllerInputs = (tx: StateTransaction, input: { accountId: string; production: Production; record: HostedControllerRecord }) => Promise<void>;

function recordPath(accountId: string, productionId: string): string {
 return `${hostedProductionPath(accountId, productionId)}/controller/current`;
}
function validLease(production: Production | null, action: Action | null, lease: Lease, revision: number, nowMs: number, maxClockSkewMs: number): asserts production is Production {
 if (!Number.isSafeInteger(nowMs) || !Number.isSafeInteger(maxClockSkewMs) || maxClockSkewMs < 0 || !production || production.id !== lease.productionId || production.revision !== revision || production.status === "cancelled" || production.status === "completed") throw new StateConflict("production revision or status changed");
 if (!action || action.id !== lease.actionId || action.productionId !== production.id || action.status !== "running" || action.epoch !== lease.epoch || action.owner !== lease.owner || action.claimId !== lease.claimId || action.expiresAtMs !== lease.expiresAtMs || action.expiresAtMs === null || action.expiresAtMs <= nowMs + maxClockSkewMs) throw new StateConflict("stale or expired controller lease");
}
function validateRecord(record: HostedControllerRecord, accountId: string, production: Production): void {
 if (record.accountId !== accountId || record.productionId !== production.id || record.productionRevision !== production.revision || record.graphInput.productionId !== production.id || hostedContentDigest(record.plan) !== record.planDigest) throw new StateConflict("controller record binding mismatch");
 if (record.graphInput.humanAuthority && (record.graphInput.humanAuthority.production.id !== production.id || record.graphInput.humanAuthority.production.revision !== production.revision || record.graphInput.humanAuthority.production.ownerId !== accountId)) throw new StateConflict("controller human authority binding mismatch");
}

/** Only a trusted controller may write this record. The first-party verifier
 * reads authority and evidence transactionally before the record is stored. */
export async function writeHostedControllerRecord(input: { db: StateDatabase; accountId: string; lease: Lease; expectedRevision: number; clock?: () => number; maxClockSkewMs: number; assertLeaseActive?: () => void; record: HostedControllerRecord }): Promise<void> {
 await input.db.transaction(async (tx) => {
  const production = await tx.get<Production>(hostedProductionPath(input.accountId, input.lease.productionId));
  const action = await tx.get<Action>(hostedActionPath(input.accountId, input.lease.actionId));
  const previous = await tx.get<HostedControllerRecord>(recordPath(input.accountId, input.lease.productionId));
  validLease(production, action, input.lease, input.expectedRevision, (input.clock ?? Date.now)(), input.maxClockSkewMs);
  validateRecord(input.record, input.accountId, production);
  if (!previous) throw new StateConflict("controller record must be created by bootstrap");
  if (hostedContentDigest(JSON.parse(JSON.stringify(previous.graphInput))) !== hostedContentDigest(JSON.parse(JSON.stringify(input.record.graphInput))) || hostedContentDigest(previous.humanReviews) !== hostedContentDigest(input.record.humanReviews)) throw new StateConflict("graph and review transitions require a dedicated authority");
  if (previous) for (const prior of previous.events) {
   const matches = input.record.events.filter((event) => event.logicalStepId === prior.logicalStepId && event.inputDigest === prior.inputDigest);
   if (matches.length !== 1 || ((prior.status === "succeeded" || prior.status === "failed") && hostedContentDigest(matches[0]) !== hostedContentDigest(prior))) throw new StateConflict("controller history cannot be removed or rewritten");
  }
  await verifyControllerNativeReviews(tx, input.accountId, input.record);
  await verifyControllerAuthoritativeInputs(tx, { accountId: input.accountId, production, record: input.record });
  validLease(production, action, input.lease, input.expectedRevision, (input.clock ?? Date.now)(), input.maxClockSkewMs);
  input.assertLeaseActive?.();
  tx.set(recordPath(input.accountId, production.id), input.record);
 });
}

/** Revalidates authoritative inputs and the exact running action within one
 * transaction. Only its own matching running event is removed for rederivation;
 * no other event, attempt or provider operation is discarded. */
export interface HostedSnapshotLoad {
 accountId: string; lease: Lease; expectedRevision: number; clock?: () => number;
 maxClockSkewMs: number; assertLeaseActive?: () => void;
}
export async function loadAuthorizedHostedControllerSnapshot(input: HostedSnapshotLoad & { db: StateDatabase }): Promise<HostedControllerSnapshot> {
 return input.db.transaction((tx) => loadAuthorizedHostedControllerSnapshotInTransaction(tx, input));
}
/** For operation admission: caller must complete all transaction reads before writes. */
export async function loadAuthorizedHostedControllerSnapshotInTransaction(tx: StateTransaction, input: HostedSnapshotLoad): Promise<HostedControllerSnapshot> {
 const production = await tx.get<Production>(hostedProductionPath(input.accountId, input.lease.productionId));
 const action = await tx.get<Action>(hostedActionPath(input.accountId, input.lease.actionId));
 const record = await tx.get<HostedControllerRecord>(recordPath(input.accountId, input.lease.productionId));
 validLease(production, action, input.lease, input.expectedRevision, (input.clock ?? Date.now)(), input.maxClockSkewMs);
 if (!record || !action) throw new StateConflict("controller record or action missing");
 validateRecord(record, input.accountId, production);
 await verifyControllerNativeReviews(tx, input.accountId, record);
 await verifyControllerAuthoritativeInputs(tx, { accountId: input.accountId, production, record });
 const payload = action.payload;
 if (!payload || typeof payload !== "object" || Array.isArray(payload) || typeof payload.logicalStepId !== "string" || typeof payload.inputDigest !== "string") throw new StateConflict("invalid claimed controller payload");
 const own = record.events.filter((event) => event.logicalStepId === payload.logicalStepId && event.inputDigest === payload.inputDigest);
 if (own.length > 1 || (own.length === 1 && own[0]?.status !== "running")) throw new StateConflict("claimed event is ambiguous or not running");
 const snapshot: HostedControllerSnapshot = { production, accountId: input.accountId, plan: record.plan, planDigest: record.planDigest, policy: record.policy, graph: evaluateWorkflowGraph(record.graphInput), events: record.events.filter((event) => event !== own[0]), humanReviews: record.humanReviews, sound: record.sound, implementationDigest: record.implementationDigest, controlDigest: record.controlDigest, ...(record.heldReason !== undefined ? { heldReason: record.heldReason } : {}) };
 const decision = deriveHostedWorkUnit(snapshot);
 if (decision.kind !== "action" || decision.action.id !== action.id || decision.action.kind !== action.kind || decision.action.paid !== action.paid || hostedContentDigest(decision.action.payload) !== hostedContentDigest(action.payload)) throw new StateConflict("claimed action is not the current authorized unit");
 validLease(production, action, input.lease, input.expectedRevision, (input.clock ?? Date.now)(), input.maxClockSkewMs);
 input.assertLeaseActive?.();
 return snapshot;
}
