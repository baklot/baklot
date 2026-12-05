import { expect, test } from "bun:test";
import type { StateDatabase, StateTransaction } from "../../src/hosted/production-state.ts";
import { loadStudioArtifacts } from "../../src/hosted/studio/artifact-store.ts";
import { addStudioRecording } from "../../src/hosted/studio/audio/recordings.ts";
import { studioRecordingsThrough } from "../../src/hosted/studio/audio/recording-gate.ts";
import { studioArtifactPointerPath } from "../../src/hosted/studio/contract.ts";
import { listStudioRights, recordStudioRights, studioRightsIndexPath } from "../../src/hosted/studio/rights-ledger.ts";
import { audioRecordingFixture } from "./fixtures/audio-recording.ts";

const layer = { kind: "project" as const, projectId: "own" };
const productionLayer = (productionId: string) => [{ kind: "production" as const, productionId }];

/**
 * A take recorded under the one grant of its guest, then a second active grant of the same guest that is selected first for any new
 * intake. The take keeps citing the first grant, so a withdrawal of that grant holds the take while the intake check still passes.
 */
async function takeWithSecondGrant() {
 const w = await audioRecordingFixture();
 const original = await w.grant();
 const take = await addStudioRecording(w.rt, w.address, w.input);
 await recordStudioRights(w.db, w.address.accountId, layer, { ...original, useId: "alternate-consent" });
 const indexPath = studioRightsIndexPath(w.address.accountId, layer);
 await w.db.transaction(async (tx) => {
  const index = await tx.get<{ recordIds: string[] }>(indexPath);
  if (!index) throw new Error("rights index missing");
  tx.set(indexPath, { ...index, recordIds: [...index.recordIds].reverse() });
 });
 return { w, take };
}

test("a duplicate upload returns the existing take while its cited grant stands", async () => {
 const { w, take } = await takeWithSecondGrant();
 try {
  expect(take).toEqual({ artifactId: "recording/interview/1", revision: 1, setRevision: 1 });
  expect(await addStudioRecording(w.rt, w.address, w.input)).toEqual(take);
  expect((await listStudioRights(w.db, w.address.accountId, productionLayer(w.address.productionId))).map((use) => use.cites)).toEqual(["grant-person-a"]);
 } finally { await w.close(); }
});

test("a withdrawal of the duplicate's cited grant after its read holds the answer, while another grant stays active", async () => {
 const { w, take } = await takeWithSecondGrant();
 try {
  const usesBefore = await listStudioRights(w.db, w.address.accountId, productionLayer(w.address.productionId));
  const artifactsBefore = await loadStudioArtifacts(w.db, w.address, ["recording", "recording-set"]);
  let fired = false, readDuplicateSet = false;
  const setPointer = studioArtifactPointerPath(w.address.accountId, w.address.productionId, "recording-set");
  // previousSetRevision reads the historic set after identifying the duplicate.
  // Withdraw immediately before the next transaction, without inspecting its callback.
  const db: StateDatabase = {
   async get<T>(path: string): Promise<T | null> {
    if (path === setPointer && new Error().stack?.includes("previousSetRevision")) readDuplicateSet = true;
    const value = await w.db.get<T>(path);
    return value;
   },
   listActions: w.db.listActions.bind(w.db),
   async transaction<T>(body: (tx: StateTransaction) => Promise<T>): Promise<T> {
    if (!fired && readDuplicateSet) {
     fired = true;
     await w.withdraw();
    }
    return w.db.transaction(body);
   },
  };
  studioRecordingsThrough(db, w.db);
  const result = await addStudioRecording({ ...w.rt, db }, w.address, w.input).then(
   (value) => ({ value, error: null }),
   (error: unknown) => ({ value: null, error }),
  );
  expect(fired).toBe(true);
  expect(result.error).toMatchObject({
   code: "consent_withdrawn",
   line: "This is the file whose consent was withdrawn on 16 November. It stays held. Record it again and add the new file.",
  });
  expect(result.value).toBeNull();
  expect(await loadStudioArtifacts(w.db, w.address, ["recording", "recording-set"])).toEqual(artifactsBefore);
  expect(await listStudioRights(w.db, w.address.accountId, productionLayer(w.address.productionId))).toEqual(usesBefore);
  const grants = await listStudioRights(w.db, w.address.accountId, [layer]);
  expect(grants.find((grant) => grant.useId === "grant-person-a")?.status).toBe("withdrawn");
  expect(grants.find((grant) => grant.useId === "alternate-consent")?.status).toBe("active");
  expect(take.artifactId).toBe("recording/interview/1");
 } finally { await w.close(); }
}, 120_000);
