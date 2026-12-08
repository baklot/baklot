import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { createSyntheticFactory } from "../../core/test/synthetic-factory.ts";
import { loadPipeline } from "../src/load.ts";
import { MemoryStateDatabase } from "../src/hosted/memory-state.ts";
import { publishJsonValue, stateScopePath, type StateScope } from "../src/hosted/state-values.ts";
import { prepareNativeReviewAuthority, verifyPreparedNativeReviewAuthorityInTransaction } from "../src/hosted/native-review-paged.ts";
import { hostedContentDigest } from "../src/hosted/intent.ts";
import type { WorkflowGraphInput } from "../src/hosted/workflow-graph.ts";

const d = (c: string) => `sha256:${c.repeat(64)}`;
describe("paged native review authority", () => {
 test("requires exact current decision vector and detects a concurrent unresolved comment", async () => {
  const factory = createSyntheticFactory();
  const loaded = loadPipeline(factory.path); factory.cleanup(); if (!loaded.ok) throw new Error(JSON.stringify(loaded.problems));
  const db = new MemoryStateDatabase(), accountId = "owner@example.com", productionId = "p", reviewId = "review";
  const owner: StateScope = { kind: "review", accountId, reviewId }, path = stateScopePath(owner);
  const digests = { artifact: "a".repeat(64), input: "b".repeat(64), rubric: "c".repeat(64), config: "d".repeat(64) };
  const version = { number: 1, digests, eligibleReviewers: [accountId], production: { id: productionId, revision: 1, stageId: "board", policyVersion: "v" } };
  const decision = { id: "decision", version: 1, digests, actor: accountId, decision: "approve", createdAt: 10, committedSequence: 2 };
  const vector = await publishJsonValue(db, owner, "review-decisions", [decision]);
  const root = { format: "native-review-v1", accountId, id: reviewId, productionId, currentVersion: 1, stageLatestVersions: { board: 1 }, sequence: 2, tailDigest: d("8") };
  const versionState = { format: "native-review-state-v1", accountId, reviewId, version: 1, revision: 1, unresolvedCommentCount: 0, decisionVectorRef: vector, versionBindingDigest: hostedContentDigest(version) };
  const binding = { stageId: "board", artifactDigest: d("a"), inputDigest: d("b"), rubricDigest: d("c"), configDigest: d("d"), eligibleReviewers: [accountId], ownerId: accountId, policyVersion: "v" };
  const gateBinding = { artifactDigest: d("a"), inputDigest: d("b"), rubricDigest: d("c"), configDigest: d("d"), controlDigest: d("e"), implementationDigest: d("f") };
  const graph: WorkflowGraphInput = { productionId, pipeline: loaded.spec, run: { schemaVersion: 1, id: "run", pipelineId: loaded.spec.id, status: "active", activeStationIndex: 0, stations: loaded.spec.stations.map((station) => ({ slug: station.slug, status: "pending", lockedAt: null, units: [] })), createdAt: "now", updatedAt: "now" }, units: [], policies: [], evidence: [{ station: "intent", unitId: "u", gate: "greenlight", binding: gateBinding, evidenceId: decision.id, instrumentAvailable: true, result: "pass", authority: "human", reviewerId: accountId, policyVersion: "v", productionId, productionRevision: 1, reviewVersion: "1" }], humanAuthority: { production: { id: productionId, revision: 1, ownerId: accountId }, reviews: [{ station: "intent", unitId: "u", gate: "greenlight", binding, productionId, productionRevision: 1, reviewVersion: "1", currentReviewVersion: "1" }] } };
  const linkKey = createHash("sha256").update(JSON.stringify([accountId, productionId])).digest("hex");
  await db.transaction(async (tx) => { tx.set(`backlot_production_reviews/${linkKey}`, { accountId, productionId, reviewId }); tx.set(path, root); tx.set(`${path}/versions/1`, version); tx.set(`${path}/versionStates/1`, versionState); });
  const prepared = await prepareNativeReviewAuthority(db, accountId, productionId, graph);
  await db.transaction((tx) => verifyPreparedNativeReviewAuthorityInTransaction(tx, prepared, accountId, productionId));
  await db.transaction(async (tx) => { tx.set(`${path}/versionStates/1`, { ...versionState, revision: 2, unresolvedCommentCount: 1 }); });
  await expect(db.transaction((tx) => verifyPreparedNativeReviewAuthorityInTransaction(tx, prepared, accountId, productionId))).rejects.toThrow("changed");
 });
});
