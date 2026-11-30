import { expect, test } from "bun:test";
import { recordingsRoutes } from "../../../../apps/studio/server/routes/recordings.ts";
import { signIn, withServer } from "../../../../apps/studio/test/agent-support.ts";
import { loopbackRequest, testDeps } from "../../../../apps/studio/test/support.ts";
import type { StateDatabase, StateTransaction } from "../../src/hosted/production-state.ts";
import { loadStudioArtifacts } from "../../src/hosted/studio/artifact-store.ts";
import { addStudioRecording } from "../../src/hosted/studio/audio/recordings.ts";
import { listStudioRights, recordStudioRights, studioRightsIndexPath } from "../../src/hosted/studio/rights-ledger.ts";
import { AUDIO_BYTES, AUDIO_HEX, audioRecordingFixture } from "./fixtures/audio-recording.ts";

test("duplicate PUT rechecks the existing take's cited grant at the final transaction", async () => {
 const w = await audioRecordingFixture();
 try {
  const original = await w.grant();
  const take = await addStudioRecording(w.rt, w.address, w.input);
  const layer = { kind: "project" as const, projectId: "own" };
  await recordStudioRights(w.db, w.address.accountId, layer, { ...original, useId: "alternate-consent" });
  // Make the independent grant the first eligible intake grant without changing the take's citation.
  const indexPath = studioRightsIndexPath(w.address.accountId, layer);
  await w.db.transaction(async tx => {
   const index = await tx.get<{ recordIds: string[] }>(indexPath);
   if (!index) throw new Error("rights index missing");
   tx.set(indexPath, { ...index, recordIds: [...index.recordIds].reverse() });
  });
  const productionLayer = [{ kind: "production" as const, productionId: w.address.productionId }];
  const usesBefore = await listStudioRights(w.db, w.address.accountId, productionLayer);
  expect(usesBefore[0]?.cites).toBe(original.useId);
  const artifactsBefore = await loadStudioArtifacts(w.db, w.address, ["recording", "recording-set"]);
  const deps = testDeps({ db: w.db, clock: { now: () => 1763294400000 } });
  const owner = await signIn(deps, w.address.accountId);
  let inject = false, fired = false;
  const writes: string[] = [];
  const db: StateDatabase = {
   async transaction<T>(body: (tx: StateTransaction) => Promise<T>): Promise<T> {
    if (!inject || fired || !body.toString().includes("studioArtifactFence")) return w.db.transaction(body);
    fired = true;
    await w.withdraw();
    return w.db.transaction(tx => body({
     get: tx.get.bind(tx),
     create(path, value) { writes.push(path); tx.create(path, value); },
     set(path, value) { writes.push(path); tx.set(path, value); },
     delete(path) { writes.push(path); tx.delete(path); },
    }));
   },
  };
  await withServer(deps, [recordingsRoutes({ ...w.rt, db })], async port => {
   const send = () => loopbackRequest(port, { method: "PUT", path: `/api/studio/productions/${w.address.productionId}/recordings/interview/files/sha256/${AUDIO_HEX}`, headers: { cookie: owner.cookie, origin: "http://localhost:4317", "x-csrf-token": owner.csrf, "content-type": "audio/wav" }, body: AUDIO_BYTES });
   const standing = await send();
   expect(standing.status).toBe(200);
   expect(JSON.parse(standing.body)).toEqual(take);
   inject = true;
   const held = await send();
   expect(fired).toBe(true);
   expect(held.status).toBe(409);
   expect(JSON.parse(held.body)).toEqual({ error: "consent_withdrawn", line: "This is the file whose consent was withdrawn on 16 November. It stays held. Record it again and add the new file." });
  });
  expect(writes).toEqual([]);
  expect(await listStudioRights(w.db, w.address.accountId, productionLayer)).toEqual(usesBefore);
  expect(await loadStudioArtifacts(w.db, w.address, ["recording", "recording-set"])).toEqual(artifactsBefore);
  const grants = await listStudioRights(w.db, w.address.accountId, [layer]);
  expect(grants.find(record => record.useId === "alternate-consent")?.status).toBe("active");
 } finally { await w.close(); }
}, 120_000);
