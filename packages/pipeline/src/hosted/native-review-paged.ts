import { createHash } from "node:crypto";
import type { NativeReview } from "./intent.ts";
import type { WorkflowGraphInput } from "./workflow-graph.ts";
import { hostedContentDigest } from "./intent.ts";
import { loadJsonValue, stateScopePath, verifyPublishedJsonValue, type JsonValueRef, type StateScope } from "./state-values.ts";
import { StateConflict, type StateDatabase, type StateTransaction } from "./production-state.ts";

type Version = NativeReview["versions"][number];
type Decision = NativeReview["decisions"][number] & { committedSequence: number };
interface Root { format: "native-review-v1"; accountId: string; id: string; productionId: string; currentVersion: number; stageLatestVersions: Record<string, number>; sequence: number; tailDigest: string | null }
interface VersionState { format: "native-review-state-v1"; accountId: string; reviewId: string; version: number; revision: number; unresolvedCommentCount: number; decisionVectorRef: JsonValueRef; versionBindingDigest: string }
interface Stage { root: Root; state: VersionState; version: Version; decisions: Decision[] }
export interface PreparedNativeReviewAuthority { readonly accountId: string; readonly productionId: string; readonly stages: readonly Stage[] }
const prepared = new WeakSet<PreparedNativeReviewAuthority>();
function same(a: unknown, b: unknown): boolean { return hostedContentDigest(JSON.parse(JSON.stringify(a))) === hostedContentDigest(JSON.parse(JSON.stringify(b))); }
function scope(accountId: string, reviewId: string): StateScope { return { kind: "review", accountId, reviewId }; }
function freeze(value: unknown, seen = new Set<object>()): void { if (!value || typeof value !== "object" || seen.has(value)) return; seen.add(value); for (const child of Object.values(value)) freeze(child, seen); Object.freeze(value); }
/** Load a candidate native wake stage. The caller must build matching graph
 * evidence and run prepareNativeReviewAuthority before relying on it. */
export async function loadNativeWakeCandidate(db: StateDatabase, accountId: string, productionId: string, reviewId: string, versionNumber: number): Promise<{ version: Version; decisions: Decision[] }> {
 const linkKey = createHash("sha256").update(JSON.stringify([accountId, productionId])).digest("hex");
 const link = await db.get<{ accountId: string; productionId: string; reviewId: string }>(`backlot_production_reviews/${linkKey}`);
 if (!link || link.accountId !== accountId || link.productionId !== productionId || link.reviewId !== reviewId || !Number.isSafeInteger(versionNumber) || versionNumber < 1) throw new StateConflict("native wake link unavailable");
 const owner = scope(accountId, reviewId), path = stateScopePath(owner);
 const root = await db.get<Root>(path), state = await db.get<VersionState>(`${path}/versionStates/${versionNumber}`), version = await db.get<Version>(`${path}/versions/${versionNumber}`);
 if (!root || root.format !== "native-review-v1" || root.accountId !== accountId || root.productionId !== productionId || root.id !== reviewId || !state || state.accountId !== accountId || state.reviewId !== reviewId || state.version !== versionNumber || state.unresolvedCommentCount !== 0 || state.decisionVectorRef?.kind !== "review-decisions" || !version || hostedContentDigest(version) !== state.versionBindingDigest) throw new StateConflict("native wake stage unavailable");
 const vector = await loadJsonValue(db, owner, state.decisionVectorRef);
 if (!Array.isArray(vector) || vector.length > 100) throw new StateConflict("native wake vector invalid");
 return { version, decisions: vector as unknown as Decision[] };
}
/** Hydrate exact immutable version/decision vectors outside transaction. */
export async function prepareNativeReviewAuthority(db: StateDatabase, accountId: string, productionId: string, graph: WorkflowGraphInput): Promise<PreparedNativeReviewAuthority> {
 const reviews = graph.humanAuthority?.reviews ?? [], humanEvidence = graph.evidence.filter((item) => item.authority === "human");
 if (!reviews.length && humanEvidence.length) throw new StateConflict("human evidence lacks native review");
 const stages: Stage[] = [];
 for (const review of reviews) {
  const versionNumber = Number(review.reviewVersion), authority = graph.humanAuthority;
  if (!authority || !Number.isSafeInteger(versionNumber) || String(versionNumber) !== review.reviewVersion || review.currentReviewVersion !== review.reviewVersion || review.productionId !== productionId) throw new StateConflict("invalid native review binding");
  // Review id is server-owned in the current native link, never a caller path.
  const linkKey = createHash("sha256").update(JSON.stringify([accountId, productionId])).digest("hex");
  const link = await db.get<{ accountId: string; productionId: string; reviewId: string }>(`backlot_production_reviews/${linkKey}`);
  if (!link || link.accountId !== accountId || link.productionId !== productionId || typeof link.reviewId !== "string") throw new StateConflict("native review link unavailable");
  const owner = scope(accountId, link.reviewId), rootPath = stateScopePath(owner);
  const root = await db.get<Root>(rootPath), state = await db.get<VersionState>(`${rootPath}/versionStates/${versionNumber}`), version = await db.get<Version>(`${rootPath}/versions/${versionNumber}`);
  if (!root || root.format !== "native-review-v1" || root.accountId !== accountId || root.id !== link.reviewId || root.productionId !== productionId || root.stageLatestVersions?.[review.binding.stageId] !== versionNumber || !state || state.format !== "native-review-state-v1" || state.accountId !== accountId || state.reviewId !== root.id || state.version !== versionNumber || !Number.isSafeInteger(state.revision) || state.revision < 0 || state.unresolvedCommentCount !== 0 || state.decisionVectorRef?.kind !== "review-decisions" || !version || hostedContentDigest(version) !== state.versionBindingDigest || version.production?.id !== productionId || version.production.revision !== review.productionRevision || version.production.stageId !== review.binding.stageId || version.production.policyVersion !== review.binding.policyVersion || version.digests.artifact !== review.binding.artifactDigest.slice(7) || version.digests.input !== review.binding.inputDigest.slice(7) || version.digests.rubric !== review.binding.rubricDigest.slice(7) || version.digests.config !== review.binding.configDigest.slice(7) || !version.eligibleReviewers || !same([...version.eligibleReviewers].sort(), [...review.binding.eligibleReviewers].sort())) throw new StateConflict("native review state stale or unresolved");
  const vector = await loadJsonValue(db, owner, state.decisionVectorRef);
  if (!Array.isArray(vector) || vector.length > 100) throw new StateConflict("invalid native decision vector");
  const decisions = vector as unknown as Decision[];
  if (new Set(decisions.map((entry) => entry?.actor)).size !== decisions.length || decisions.some((entry) => !entry || typeof entry.id !== "string" || !entry.id || !version.eligibleReviewers!.includes(entry.actor) || entry.version !== versionNumber || (entry.decision !== "approve" && entry.decision !== "reject") || !Number.isSafeInteger(entry.createdAt) || entry.createdAt < 1 || !Number.isSafeInteger(entry.committedSequence) || entry.committedSequence < 1)) throw new StateConflict("invalid native decision vector entries");
  const relevant = humanEvidence.filter((item) => item.station === review.station && item.unitId === review.unitId && item.gate === review.gate);
  for (const decision of decisions) {
   const evidence = relevant.find((item) => item.evidenceId === decision.id && item.reviewerId === decision.actor);
   if (!evidence || evidence.result !== (decision.decision === "approve" ? "pass" : "fail") || !evidence.instrumentAvailable || evidence.policyVersion !== review.binding.policyVersion || evidence.productionId !== productionId || evidence.productionRevision !== review.productionRevision || evidence.reviewVersion !== review.reviewVersion || (evidence.recordedAt !== undefined && evidence.recordedAt !== new Date(decision.createdAt).toISOString()) || decision.digests.artifact !== version.digests.artifact || decision.digests.input !== version.digests.input || decision.digests.rubric !== version.digests.rubric || decision.digests.config !== version.digests.config) throw new StateConflict("native decision evidence mismatch");
  }
  if (relevant.length !== decisions.length) throw new StateConflict("extra native decision evidence");
  stages.push({ root, state, version, decisions });
 }
 const result: PreparedNativeReviewAuthority = { accountId, productionId, stages }; freeze(result); prepared.add(result); return result;
}
/** A prepared vector is usable only while its mutable root and version state are
 * unchanged; all reads are bounded by the fixed hosted stage count. */
export async function verifyPreparedNativeReviewAuthorityInTransaction(tx: StateTransaction, value: PreparedNativeReviewAuthority, accountId: string, productionId: string): Promise<void> {
 if (!prepared.has(value) || value.accountId !== accountId || value.productionId !== productionId || value.stages.length > 3) throw new StateConflict("native authority was not prepared for this production");
 if (value.stages.length) {
  const linkKey = createHash("sha256").update(JSON.stringify([accountId, productionId])).digest("hex");
  const link = await tx.get<{ accountId: string; productionId: string; reviewId: string }>(`backlot_production_reviews/${linkKey}`);
  if (!link || link.accountId !== accountId || link.productionId !== productionId || value.stages.some((stage) => stage.root.id !== link.reviewId)) throw new StateConflict("native review link changed");
 }
 for (const stage of value.stages) {
  const owner = scope(accountId, stage.root.id), path = stateScopePath(owner);
  const root = await tx.get<Root>(path), state = await tx.get<VersionState>(`${path}/versionStates/${stage.state.version}`);
  if (!root || root.format !== "native-review-v1" || root.accountId !== accountId || root.productionId !== productionId || root.id !== stage.root.id || root.stageLatestVersions?.[stage.version.production!.stageId] !== stage.state.version || !state || !same(state, stage.state)) throw new StateConflict("prepared native review changed");
  await verifyPublishedJsonValue(tx, owner, stage.state.decisionVectorRef);
 }
}
