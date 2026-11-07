import { createHash } from "node:crypto";
import { hostedAccountKey, StateConflict } from "./production-state.ts";
import type { StateDatabase, StateTransaction } from "./production-state.ts";

export type IndexedOperationState = "reserved" | "dispatching" | "acknowledged" | "result_ready" | "settled" | "unknown" | "not_submitted";
const states: readonly IndexedOperationState[] = ["reserved", "dispatching", "acknowledged", "result_ready", "settled", "unknown", "not_submitted"];
export type OperationStateCounts = Record<IndexedOperationState, number>;
export interface ActionOperationIndex {
 format: "operation-index-v1"; productionId: string; actionId: string;
 revision: number; count: number; membershipDigest: string; stateCounts: OperationStateCounts;
}
interface MembershipPage { ordinal: number; operationId: string; previousDigest: string; digest: string }
export interface PreparedActionOperationMembership { readonly head: ActionOperationIndex; readonly operationIds: readonly string[] }
const preparedAccounts = new WeakMap<PreparedActionOperationMembership, string>();
function hash(value: unknown): string { return createHash("sha256").update(JSON.stringify(value)).digest("hex"); }
function initialDigest(productionId: string, actionId: string): string { return hash(["operation-membership-v1", productionId, actionId]); }
function pageDigest(previousDigest: string, ordinal: number, operationId: string): string { return hash(["operation-member-v1", previousDigest, ordinal, operationId]); }
export function hostedActionOperationIndexPath(accountId: string, actionId: string): string {
 if (!actionId || Buffer.byteLength(actionId, "utf8") > 500) throw new StateConflict("invalid action id");
 return `hostedAccounts/${hostedAccountKey(accountId)}/actionOperationIndexes/${Buffer.from(actionId).toString("base64url")}`;
}
function pagePath(accountId: string, actionId: string, ordinal: number): string {
 return `${hostedActionOperationIndexPath(accountId, actionId)}/members/${String(ordinal).padStart(16, "0")}`;
}
export function emptyActionOperationIndex(productionId: string, actionId: string): ActionOperationIndex {
 if (!productionId || !actionId) throw new StateConflict("invalid operation index scope");
 return { format: "operation-index-v1", productionId, actionId, revision: 0, count: 0, membershipDigest: initialDigest(productionId, actionId), stateCounts: { reserved: 0, dispatching: 0, acknowledged: 0, result_ready: 0, settled: 0, unknown: 0, not_submitted: 0 } };
}
function validate(head: ActionOperationIndex | null, productionId: string, actionId: string): asserts head is ActionOperationIndex {
 if (!head || head.format !== "operation-index-v1" || head.productionId !== productionId || head.actionId !== actionId || !Number.isSafeInteger(head.revision) || head.revision < 0 || !Number.isSafeInteger(head.count) || head.count < 0 || !/^[0-9a-f]{64}$/.test(head.membershipDigest) || !head.stateCounts || typeof head.stateCounts !== "object" || Object.keys(head.stateCounts).length !== states.length || states.some((state) => !Number.isSafeInteger(head.stateCounts[state]) || head.stateCounts[state] < 0) || states.reduce((sum, state) => sum + head.stateCounts[state], 0) !== head.count || (head.count === 0 && head.membershipDigest !== initialDigest(productionId, actionId))) throw new StateConflict("action operation index missing or invalid");
}
export async function readActionOperationIndexInTransaction(tx: StateTransaction, accountId: string, productionId: string, actionId: string): Promise<ActionOperationIndex> {
 const head = await tx.get<ActionOperationIndex>(hostedActionOperationIndexPath(accountId, actionId));
 validate(head, productionId, actionId); return head;
}
/** Before any transaction write, prepare a bounded singleton membership append. */
export async function prepareOperationIndexAppend(tx: StateTransaction, accountId: string, head: ActionOperationIndex, operationId: string): Promise<{ ordinal: number; commit(): void }> {
 validate(head, head.productionId, head.actionId);
 if (!/^operation-[a-f0-9]{64}$/.test(operationId) || !Number.isSafeInteger(head.count + 1) || !Number.isSafeInteger(head.revision + 1)) throw new StateConflict("operation index overflow");
 const ordinal = head.count, path = pagePath(accountId, head.actionId, ordinal);
 if (await tx.get<MembershipPage>(path)) throw new StateConflict("operation membership page conflict");
 const digest = pageDigest(head.membershipDigest, ordinal, operationId);
 const page: MembershipPage = { ordinal, operationId, previousDigest: head.membershipDigest, digest };
 return { ordinal, commit() { tx.create(path, page); tx.set(hostedActionOperationIndexPath(accountId, head.actionId), { ...head, revision: head.revision + 1, count: head.count + 1, membershipDigest: digest, stateCounts: { ...head.stateCounts, reserved: head.stateCounts.reserved + 1 } } satisfies ActionOperationIndex); } };
}
/** Validate membership and prepare an atomic state-count update before any writes. */
export async function prepareOperationIndexTransition(tx: StateTransaction, accountId: string, operation: { id: string; productionId: string; parentActionId: string; indexOrdinal?: number; state: IndexedOperationState }, nextState: IndexedOperationState): Promise<() => void> {
 const head = await readActionOperationIndexInTransaction(tx, accountId, operation.productionId, operation.parentActionId);
 const ordinal = operation.indexOrdinal;
 if (!Number.isSafeInteger(ordinal) || ordinal === undefined || ordinal < 0 || ordinal >= head.count || !states.includes(operation.state) || !states.includes(nextState) || !Number.isSafeInteger(head.revision + 1)) throw new StateConflict("invalid operation membership binding");
 const page = await tx.get<MembershipPage>(pagePath(accountId, operation.parentActionId, ordinal));
 if (!page || page.ordinal !== ordinal || page.operationId !== operation.id || page.digest !== pageDigest(page.previousDigest, ordinal, operation.id) || head.stateCounts[operation.state] < 1) throw new StateConflict("operation membership or state count conflict");
 const stateCounts = { ...head.stateCounts };
 if (nextState !== operation.state) { stateCounts[operation.state]--; stateCounts[nextState]++; }
 return () => tx.set(hostedActionOperationIndexPath(accountId, operation.parentActionId), { ...head, revision: head.revision + 1, stateCounts } satisfies ActionOperationIndex);
}
/** Load and validate immutable pages outside transactions; callers must CAS the
 * returned head inside the authoritative transaction before trusting the IDs. */
export async function prepareActionOperationMembership(db: StateDatabase, accountId: string, productionId: string, actionId: string): Promise<PreparedActionOperationMembership> {
 const head = await db.get<ActionOperationIndex>(hostedActionOperationIndexPath(accountId, actionId)); validate(head, productionId, actionId);
 const operationIds: string[] = []; let digest = initialDigest(productionId, actionId);
 for (let ordinal = 0; ordinal < head.count; ordinal++) {
  const page = await db.get<MembershipPage>(pagePath(accountId, actionId, ordinal));
  if (!page || page.ordinal !== ordinal || !/^operation-[a-f0-9]{64}$/.test(page.operationId) || page.previousDigest !== digest || page.digest !== pageDigest(digest, ordinal, page.operationId)) throw new StateConflict("operation membership page missing or corrupt");
  operationIds.push(page.operationId); digest = page.digest;
 }
 if (digest !== head.membershipDigest || new Set(operationIds).size !== operationIds.length) throw new StateConflict("operation membership digest conflict");
 Object.freeze(head.stateCounts); Object.freeze(head); Object.freeze(operationIds);
 const prepared: PreparedActionOperationMembership = Object.freeze({ head, operationIds });
 preparedAccounts.set(prepared, accountId);
 return prepared;
}
export async function verifyPreparedActionOperationMembershipInTransaction(tx: StateTransaction, accountId: string, prepared: PreparedActionOperationMembership): Promise<ActionOperationIndex> {
 if (preparedAccounts.get(prepared) !== accountId) throw new StateConflict("operation membership was not prepared for this account");
 const head = await readActionOperationIndexInTransaction(tx, accountId, prepared.head.productionId, prepared.head.actionId);
 if (head.revision !== prepared.head.revision || head.count !== prepared.head.count || head.membershipDigest !== prepared.head.membershipDigest) throw new StateConflict("prepared operation membership stale");
 return head;
}
