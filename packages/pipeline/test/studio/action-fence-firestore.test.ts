import { describe, expect, test } from "bun:test";
import { Firestore } from "@google-cloud/firestore";
import { encodeFirestoreDocument } from "../../src/hosted/firestore-codec.ts";
import { FirestoreStateDatabase } from "../../src/hosted/firestore-state.ts";
import { hostedAccountKey, hostedActionPath, type Action } from "../../src/hosted/production-state.ts";
import { studioActionSetRecorder, studioActionSetsHold } from "../../src/hosted/studio/action-fence.ts";

const emulator = process.env.BACKLOT_TEST_FIRESTORE_EMULATOR === "1"
 && /^(?:localhost|127\.0\.0\.1):[1-9][0-9]*$/.test(process.env.FIRESTORE_EMULATOR_HOST ?? "");

describe.skipIf(!emulator)("outstanding action query isolation on Firestore", () => {
 test("an insert or re-armed action cannot commit before a decision that missed it", async () => {
  const client = new Firestore({ projectId: `backlot-${crypto.randomUUID().slice(0, 8)}` });
  try {
   const db = new FirestoreStateDatabase(client);
   for (let trial = 0; trial < 12; trial++) {
    const address = { accountId: "fence-race", productionId: `trial-${trial}` };
    const key = hostedAccountKey(address.accountId);
    const path = hostedActionPath(address.accountId, `action-${trial}`);
    const marker = `actionFenceDecisions/${crypto.randomUUID()}`;
    const pending: Action = { id: `action-${trial}`, productionId: address.productionId, kind: "test", paid: false, payload: {},
     fingerprint: `action-${trial}`, status: "pending", epoch: 0, owner: null, claimId: null, expiresAtMs: null,
     createdAtMs: 0, updatedAtMs: 0, result: null };
    if (trial % 2 === 1) await client.doc(path).set(encodeFirestoreDocument({ ...pending, status: "succeeded" }));
    const recorder = studioActionSetRecorder(address);
    recorder.record(key, address.productionId, await db.listActions(key, address.productionId));
    let started = false;
    let racing: Promise<unknown> = Promise.resolve();
    const decision = await db.transaction(async (tx) => {
     const result = await studioActionSetsHold(tx, recorder.facts());
     if (result !== "holds") return result;
     if (!started) {
      started = true;
      // The raw client models a writer outside the repository transaction guard.
      racing = client.doc(path).set(encodeFirestoreDocument(pending));
      // This varies real RPC ordering against the emulator; a fake clock cannot schedule the server's locks.
      await Bun.sleep(25 * (trial % 4));
     }
     tx.set(marker, { trial });
     return "committed";
    }).catch((error: unknown) => error);
    await racing;
    const [written, phantom] = await Promise.all([client.doc(marker).get(), client.doc(path).get()]);
    expect(started).toBe(true);
    expect(phantom.exists).toBe(true);
    if (decision === "moved") {
     expect(written.exists).toBe(false);
    } else if (decision instanceof Error) {
     expect((decision as Error & { code?: number }).code).toBe(10); // ABORTED after contention retries
     expect(written.exists).toBe(false);
    } else {
     expect(decision).toBe("committed");
     expect(written.exists).toBe(true);
     expect(written.updateTime!.valueOf() < phantom.updateTime!.valueOf()).toBe(true);
    }
   }
  } finally { await client.terminate(); }
 }, 30_000);
});
