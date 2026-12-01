import { expect, test } from "bun:test";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { prepareStudioArtifactRevision, prepareStudioArtifactWrite, readStudioArtifact, writePreparedStudioArtifactRevisions, type StudioArtifactRead } from "../../src/hosted/studio/artifact-store.ts";
import { commissionStudioProduction } from "../../src/hosted/studio/production.ts";
import { migrateStudioProductionScopes, readStudioLayerArtifact } from "../../src/hosted/studio/scope-store.ts";
import { STUDIO_STARTER, studioStarterPolicy } from "../../src/hosted/studio/starter.ts";

const accountId = "migration-picture-inputs";
const person = { kind: "person", accountId } as const;
const at = "2026-11-16T12:00:00.000Z";
const clock = () => Date.parse(at);
const layer = { kind: "project", projectId: STUDIO_STARTER.series.seriesId } as const;

async function legacy(db: MemoryStateDatabase, productionId: string) {
  const address = { accountId, productionId };
  await commissionStudioProduction(db, { ...address, budgetLimitMicros: 0, policy: studioStarterPolicy(productionId, person, at) }, { clock });
  const episode = STUDIO_STARTER.documents.find((item) => item.artifactId === "series-state");
  if (episode === undefined) throw new Error("episode fixture missing");
  for (const doc of [episode, { artifactId: "canon", type: "canon" as const, content: STUDIO_STARTER.series.canon }]) {
    const prepared = await prepareStudioArtifactWrite(db, { ...address, ...doc, lineage: { from: "human_input" }, baseRevision: null, author: person, origin: "human_edit", summary: "Legacy fixture" });
    await db.transaction(async (tx) => { const revision = await prepareStudioArtifactRevision(tx, prepared, at); writePreparedStudioArtifactRevisions(tx, [revision]); });
  }
  return address;
}
function ref(record: StudioArtifactRead) {
function ref(record: NonNullable<Awaited<ReturnType<typeof readStudioArtifact>>>) {
  return { artifactId: "canon", revision: record.pointer.revision, digest: record.pointer.digest };
}

test("a migrated picture canon records the caller's one input in both layers", async () => {
  const db = new MemoryStateDatabase();
  const address = await legacy(db, "first");
  const before = await readStudioArtifact(db, { ...address, artifactId: "canon" });
  if (before === null) throw new Error("legacy canon missing");
  await migrateStudioProductionScopes(db, address, { clock });
  const shared = await readStudioLayerArtifact(db, accountId, layer, "canon");
  const residual = await readStudioArtifact(db, { ...address, artifactId: "canon" });
  expect(shared?.revision.inputs).toEqual([ref(before)]);
  expect(residual?.revision.inputs).toEqual([ref(before)]);
});

test("a migrated picture canon records source and existing destination in the residual", async () => {
  const db = new MemoryStateDatabase();
  const first = await legacy(db, "first");
  await migrateStudioProductionScopes(db, first, { clock });
  const shared = await readStudioLayerArtifact(db, accountId, layer, "canon");
  if (shared === null) throw new Error("shared canon missing");
  const second = await legacy(db, "second");
  const before = await readStudioArtifact(db, { ...second, artifactId: "canon" });
  if (before === null) throw new Error("legacy canon missing");
  await migrateStudioProductionScopes(db, second, { clock });
  const residual = await readStudioArtifact(db, { ...second, artifactId: "canon" });
  expect(residual?.revision.inputs).toEqual([ref(before), ref(shared)]);
  expect((await readStudioLayerArtifact(db, accountId, layer, "canon"))?.revision).toEqual(shared.revision);
});
