import { StateConflict, type StateTransaction } from "./production-state.ts";
import type { HostedControllerRecord } from "./controller-state.ts";
import { readNativeReviewRoot, readNativeVersionShard, type NativeVersionShard } from "./native-review-reader.ts";

/** Only sharded native passkey authority is accepted for new productions.
 * Bounded summary shards are updated atomically with every decision/comment. */
export async function verifyControllerNativeReviews(tx: StateTransaction, accountId: string, record: HostedControllerRecord): Promise<void> {
 const humans = record.graphInput.evidence.filter((evidence) => evidence.authority === "human");
 const reviews = record.graphInput.humanAuthority?.reviews ?? [];
 if (!humans.length && !reviews.length) return;
 const root = await readNativeReviewRoot(tx, accountId, record.productionId);
 const shards = new Map<string, NativeVersionShard>();
 for (const review of reviews) {
  const versionNumber = Number(review.reviewVersion);
  if (!Number.isSafeInteger(versionNumber) || String(versionNumber) !== review.reviewVersion || review.currentReviewVersion !== review.reviewVersion) throw new StateConflict("invalid native review version");
  const shard = await readNativeVersionShard(tx, root, review.binding.stageId, versionNumber);
  const version = shard.versionRecord, b = review.binding, eligible = version.eligibleReviewers;
  if (version.production?.id !== record.productionId || version.production.revision !== review.productionRevision || version.production.stageId !== b.stageId || version.production.policyVersion !== b.policyVersion || b.ownerId !== accountId || !eligible || eligible.length !== b.eligibleReviewers.length || new Set(eligible).size !== eligible.length || eligible.some((id) => !b.eligibleReviewers.includes(id)) || version.digests.artifact !== b.artifactDigest.slice(7) || version.digests.input !== b.inputDigest.slice(7) || version.digests.rubric !== b.rubricDigest.slice(7) || version.digests.config !== b.configDigest.slice(7)) throw new StateConflict("native review version or binding mismatch");
  if (shard.unresolvedCommentCount !== 0) throw new StateConflict("native review has unresolved feedback");
  shards.set(`${review.binding.stageId}\0${review.reviewVersion}`, shard);
 }
 for (const evidence of humans) {
  const matching = reviews.filter((review) => review.station === evidence.station && review.unitId === evidence.unitId && review.gate === evidence.gate);
  if (matching.length !== 1 || !evidence.reviewerId || !evidence.reviewVersion) throw new StateConflict("human evidence lacks a bound native review");
  const review = matching[0]!, decision = shards.get(`${review.binding.stageId}\0${review.reviewVersion}`)?.latestDecisions[evidence.reviewerId];
  if (!decision || decision.id !== evidence.evidenceId || !review.binding.eligibleReviewers.includes(decision.actor) || evidence.productionId !== record.productionId || evidence.productionRevision !== review.productionRevision || evidence.policyVersion !== review.binding.policyVersion || evidence.reviewVersion !== review.reviewVersion || evidence.result !== (decision.decision === "approve" ? "pass" : "fail") || !evidence.instrumentAvailable || decision.digests.artifact !== review.binding.artifactDigest.slice(7) || decision.digests.input !== review.binding.inputDigest.slice(7) || decision.digests.rubric !== review.binding.rubricDigest.slice(7) || decision.digests.config !== review.binding.configDigest.slice(7) || (evidence.recordedAt !== undefined && evidence.recordedAt !== new Date(decision.createdAt).toISOString())) throw new StateConflict("human evidence does not match the latest native decision");
 }
}
