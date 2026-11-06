import { createHash } from "node:crypto";
import { StateConflict, type StateTransaction } from "./production-state.ts";
import type { NativeReview } from "./intent.ts";

type Version = NativeReview["versions"][number];
type Decision = NativeReview["decisions"][number];
export interface NativeReviewRoot { id: string; accountId: string; productionId?: string; sharded: true; currentVersion: number; stageLatestVersions: Record<string, number> }
export interface NativeVersionShard { accountId: string; reviewId: string; version: number; versionRecord: Version; unresolvedCommentCount: number; latestDecisions: Record<string, Decision> }
function key(a: string, b: string): string { return createHash("sha256").update(JSON.stringify([a, b])).digest("hex"); }
export async function readNativeReviewRoot(tx: StateTransaction, accountId: string, productionId: string): Promise<NativeReviewRoot> {
 const link = await tx.get<{ accountId: string; productionId: string; reviewId: string }>(`backlot_production_reviews/${key(accountId, productionId)}`);
 if (!link || link.accountId !== accountId || link.productionId !== productionId || typeof link.reviewId !== "string") throw new StateConflict("native production review link unavailable");
 const root = await tx.get<NativeReviewRoot>(`backlot_native_reviews/${key(accountId, link.reviewId)}`);
 if (!root || root.sharded !== true || root.id !== link.reviewId || root.accountId !== accountId || root.productionId !== productionId || !Number.isSafeInteger(root.currentVersion) || root.currentVersion < 1 || !root.stageLatestVersions || typeof root.stageLatestVersions !== "object" || Array.isArray(root.stageLatestVersions)) throw new StateConflict("sharded native review authority unavailable");
 return root;
}
export async function readNativeVersionShard(tx: StateTransaction, root: NativeReviewRoot, stageId: string, version: number): Promise<NativeVersionShard> {
 if (!Number.isSafeInteger(version) || version < 1 || root.stageLatestVersions[stageId] !== version || version > root.currentVersion) throw new StateConflict("native review version superseded");
 const shard = await tx.get<NativeVersionShard>(`backlot_native_review_version_shards/${key(root.accountId, root.id)}_${version}`);
 if (!shard || shard.accountId !== root.accountId || shard.reviewId !== root.id || shard.version !== version || shard.versionRecord?.number !== version || shard.versionRecord.production?.id !== root.productionId || shard.versionRecord.production?.stageId !== stageId || !Number.isSafeInteger(shard.unresolvedCommentCount) || shard.unresolvedCommentCount < 0 || !shard.latestDecisions || typeof shard.latestDecisions !== "object" || Array.isArray(shard.latestDecisions) || Object.keys(shard.latestDecisions).length > 100) throw new StateConflict("native review shard unavailable or invalid");
 return shard;
}
