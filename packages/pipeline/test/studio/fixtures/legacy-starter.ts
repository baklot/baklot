import type { Json, StateDatabase } from "../../../src/hosted/production-state.ts";
import { publishJsonValue } from "../../../src/hosted/state-values.ts";
import { prepareStudioArtifactRevision, prepareStudioArtifactWrite, writePreparedStudioArtifactRevisions } from "../../../src/hosted/studio/artifact-store.ts";
import { studioDigest } from "../../../src/hosted/studio/contract.ts";
import { STUDIO_ARTIFACT_INDEX_FORMAT } from "../../../src/hosted/studio/kind.ts";
import { commissionStudioProduction } from "../../../src/hosted/studio/production.ts";
import { studioLayerArtifactIndexPath, studioLayerArtifactPointerPath, studioLayerArtifactRevisionPath, studioLayerStateScope } from "../../../src/hosted/studio/scope-store.ts";
import { STUDIO_STARTER, studioStarterPolicy } from "../../../src/hosted/studio/starter.ts";

/** Materializes the pre-placement starter layout for migration and legacy-binding tests only. */
export async function seedLegacyStarter(db: StateDatabase, address: { accountId: string; productionId: string }, clock: () => number): Promise<void> {
 const actor = { kind: "person", accountId: address.accountId } as const;
 const at = new Date(clock()).toISOString();
 const layer = { kind: "project", projectId: STUDIO_STARTER.series.seriesId } as const;
 const content = STUDIO_STARTER.series.bible;
 const digest = studioDigest(content);
 await commissionStudioProduction(db, { ...address, budgetLimitMicros: 0, policy: studioStarterPolicy(address.productionId, actor, at) }, { clock });
 await publishJsonValue(db, studioLayerStateScope(address.accountId, layer), "studio-document", content);
 await db.transaction(async (tx) => {
  tx.create(studioLayerArtifactPointerPath(address.accountId, layer, "series-state"), { schemaVersion: 1, artifactId: "series-state", type: "series-state", revision: 1, digest });
  tx.create(studioLayerArtifactRevisionPath(address.accountId, layer, "series-state", 1), { artifactId: "series-state", type: "series-state", revision: 1, digest, parentRevision: null, baseDigest: null, schemaVersion: 1, createdAt: at, author: actor, origin: "human_edit", summary: "Legacy bible" });
  tx.create(studioLayerArtifactIndexPath(address.accountId, layer, "series-state"), { format: STUDIO_ARTIFACT_INDEX_FORMAT, type: "series-state", entries: { "series-state": { revision: 1, digest } } });
 });
 for (const doc of STUDIO_STARTER.documents) {
  const legacyContent: Json = doc.artifactId === "canon" ? STUDIO_STARTER.series.canon : doc.content;
  const prepared = await prepareStudioArtifactWrite(db, { ...address, artifactId: doc.artifactId, type: doc.type, content: legacyContent, baseRevision: null, author: actor, origin: "human_edit", summary: "Legacy starter", lineage: { from: "seed" } });
  await db.transaction(async (tx) => { const revision = await prepareStudioArtifactRevision(tx, prepared, at); writePreparedStudioArtifactRevisions(tx, [revision]); });
 }
}
