import { randomUUID } from "node:crypto";
import { fundBudget } from "../../../packages/pipeline/test/studio/funding.ts";
import { emptyActionOperationIndex, hostedActionOperationIndexPath, OperationRepository } from "../../../packages/pipeline/src/hosted/operation-state.ts";
import { hostedActionPath, hostedProductionPath, type Action, type Lease, type Production, type StateDatabase } from "../../../packages/pipeline/src/hosted/production-state.ts";
import { loadStudioPack } from "../../../packages/pipeline/src/hosted/studio/pack/load.ts";
import { studioRouteFor } from "../../../packages/core/src/provider-endpoints.ts";
import { hostedArtifactPath, hostedArtifactProductionGrantPath, type OwnedArtifact } from "../../../packages/pipeline/src/hosted/artifact-registry-v2.ts";
import { loadProviderCatalog } from "../../../packages/pipeline/src/hosted/provider-catalog.ts";
import { readStudioArtifact, writeStudioArtifact } from "../../../packages/pipeline/src/hosted/studio/artifact-store.ts";
import { studioDigest } from "../../../packages/pipeline/src/hosted/studio/contract.ts";
import { loadStudioBindingState } from "../../../packages/pipeline/src/hosted/studio/controller.ts";
import { studioArtifactInputDigest } from "../../../packages/pipeline/src/hosted/studio/graph.ts";
import { STUDIO_GATE_RELEASE } from "../../../packages/pipeline/src/hosted/studio/release-data.ts";
import type { StageId } from "../../../packages/pipeline/src/hosted/studio/stage-view.ts";

/**
 * Seeds `count` shot stills in the unknown state on a production, through the real operation engine. Each call adds one
 * failed studio.media action with its own id, and each operation reserves 60_000 micro-USD on fal and is marked unknown.
 * The production's current revision is read, so this works on a test world and on a real local-stack production.
 */
export async function addUnknownRuns(db: StateDatabase, input: { readonly accountId: string; readonly productionId: string; readonly count: number; readonly now: number; readonly stationId?: string }): Promise<string[]> {
 const { accountId, productionId, count, now, stationId = "sources" } = input;
 const production = await db.get<Production>(hostedProductionPath(accountId, productionId));
 if (production === null) throw new Error("the production does not exist");
 const actionId = `action-${randomUUID()}`;
 const spendBudgetId = await fundBudget(db, { accountId, productionId }, actionId, count * 60_000);
 const lease: Lease = { actionId, productionId, owner: "worker", claimId: "claim", epoch: 1, expiresAtMs: now + 100_000 };
 const action: Action = {
  id: actionId, productionId, kind: "studio.media", paid: false, payload: { operationClass: "shot-still" },
  fingerprint: "fixture", status: "running", epoch: 1, owner: lease.owner, claimId: lease.claimId, expiresAtMs: lease.expiresAtMs,
  createdAtMs: now, updatedAtMs: now, result: null, spendBudgetId
 };
 await db.transaction(async (tx) => {
  tx.create(hostedActionPath(accountId, actionId), action);
  tx.create(hostedActionOperationIndexPath(accountId, actionId), emptyActionOperationIndex(productionId, actionId));
 });
 const operations = new OperationRepository(db, accountId, {
  clock: () => now, maxClockSkewMs: 0, authority: {
   quote: async () => ({ provider: "fal", model: "fal-ai/flux/dev", credentialRevision: 1, requestDigest: "request", quoteDigest: "quote", maximumMicros: 60_000, stationId, operationClass: "shot-still" }),
   dispatch: async () => { }, cost: async () => ({ basis: "proven_not_submitted", micros: 0, evidenceDigest: "none" }),
  }
 });
 const ids: string[] = [];
 for (let i = 0; i < count; i++) {
  const binding = { productionId, expectedRevision: production.revision, lease };
  const { operation } = await operations.beginOperation({ ...binding, logicalStepId: `shot-${actionId}-${i}`, inputBindingDigest: `binding-${actionId}-${i}` });
  const permit = await operations.authorizeDispatch({ ...binding, operationId: operation.id });
  await operations.markUnknown(permit);
  ids.push(operation.id);
 }
 await db.transaction(async (tx) => { tx.set(hostedActionPath(accountId, actionId), { ...action, status: "failed" }); });
 return ids;
}

/**
 * Write an owner-visible generated board revision through the real artifact store. Like the existing F3 fixture, this
 * registers media metadata and a production grant without writing bytes; the storyboard renders from shot contracts.
 */
export async function addGeneratedRevision(
 db: StateDatabase,
 input: { readonly accountId: string; readonly productionId: string; readonly now: number },
): Promise<{ readonly stageId: StageId; readonly provider: string; readonly model: string; readonly providerName: string; readonly modelName: string }> {
 const { accountId, productionId, now } = input;
 const address = { accountId, productionId };
 const catalog = loadProviderCatalog();
 const entry = catalog.forClass("board-study").find((candidate) => {
  const name = loadStudioPack().code.providerData.records[candidate.provider]?.name;
  return name !== undefined && name !== candidate.provider && candidate.name !== candidate.model
   && studioRouteFor(candidate.provider, "board-study") !== null;
 });
 if (entry === undefined) throw new Error("catalog has no routed board-study with distinct display names");
 const state = await loadStudioBindingState(db, address, STUDIO_GATE_RELEASE());
 const binding = studioArtifactInputDigest(state, "board");
 if (!binding.ok) throw new Error(`board inputs unavailable: ${binding.reasons.join("; ")}`);
 const current = await readStudioArtifact(db, { ...address, artifactId: "board" });
 const identity = { productionId, nonce: randomUUID() };
 const digest = studioDigest({ generatedBoardFixture: identity });
 await db.transaction(async (tx) => {
  tx.create(hostedArtifactPath(accountId, digest), { digest, mediaType: "image/png", bytes: 4096, verifiedAtMs: now } satisfies OwnedArtifact);
  tx.create(hostedArtifactProductionGrantPath(accountId, digest, productionId), { digest, productionId });
 });
 await writeStudioArtifact(db, { lineage: { from: "no_recording_content" },
  ...address, artifactId: "board", type: "board", baseRevision: current?.pointer.revision ?? null, content: null, digest,
  author: { kind: "system", component: "studio.render" }, origin: "generation", summary: "Generated board fixture",
  operationId: `operation-${studioDigest(identity).slice(7)}`, inputDigest: binding.digest,
  generator: {
   provider: entry.provider, model: entry.model,
   parametersDigest: studioDigest({ parameters: identity }), promptDigest: studioDigest({ prompt: identity }), catalogRevision: catalog.revision,
  },
 }, { clock: () => now });
 return { stageId: "storyboard", provider: entry.provider, model: entry.model, providerName: loadStudioPack().code.providerData.records[entry.provider]!.name, modelName: entry.name };
}
