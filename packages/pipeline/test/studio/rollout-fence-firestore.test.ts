import { describe, expect, test } from "bun:test";
import { Firestore } from "@google-cloud/firestore";
import { adaptFirestoreTransaction, FirestoreStateDatabase } from "../../src/hosted/firestore-state.ts";
import { buildStudioDeployGeneration, STUDIO_DEPLOY_GENERATION_PATH, studioRolloutFenceOf } from "../../src/hosted/studio/hold-writer-cutover.ts";
import { studioRefreshFencedDatabase, StudioRefreshSuperseded } from "../../src/hosted/studio/work-index.ts";

const REVISION = "0123456789abcdef0123456789abcdef01234567";
const generation = (run: string) => buildStudioDeployGeneration({ deployRunId: run, attempt: "1", at: "2026-11-30T10:00:00.000Z" });

// Emulator execution is explicit; the normal suite never touches a live project.
const emulator = Boolean(process.env.FIRESTORE_EMULATOR_HOST) && process.env.BACKLOT_TEST_FIRESTORE_EMULATOR === "1";
describe.skipIf(!emulator)("the rollout fence on a Firestore transaction", () => {
    // Round 3 part 7, fact 5: a refresh write that races the deploy's revoke step either is refused or commits before the generation document does, never after it.
    test("a write that races the revoke step is refused, or commits before it, on every trial", async () => {
      const firestore = new Firestore({ projectId: `backlot-${crypto.randomUUID().slice(0, 8)}` });
      try {
        const db = new FirestoreStateDatabase(firestore);
        const outcomes = { refused: 0, landed: 0 };
        for (let trial = 0; trial < 12; trial++) {
          const run = String(100 + trial * 2);
          const next = String(101 + trial * 2);
          const target = `rolloutFenceTrial/${crypto.randomUUID()}`;
          await db.transaction(async (tx) => tx.set(STUDIO_DEPLOY_GENERATION_PATH, generation(run)));
          const fenced = studioRefreshFencedDatabase(db, studioRolloutFenceOf({ db, identity: { database: "projects/p/databases/studio", sourceRevision: REVISION, rolloutId: `c${REVISION.slice(0, 12)}-${run}-1` } }));
          let racing: Promise<unknown> = Promise.resolve();
          let started = false;
          const result = await fenced.transaction(async (tx) => {
            // The callback runs again if Firestore retries it: the revoke starts once, after the fence has read the generation.
            if (!started) {
              started = true;
              // The deploy's revoke step is its own transaction on its own connection, which the state guard of this process does not see: the raw client stands in for it.
              racing = firestore.runTransaction(async (other) => { adaptFirestoreTransaction(firestore, other).set(STUDIO_DEPLOY_GENERATION_PATH, generation(next)); });
              // A real delay on purpose: the trial varies how far the outer transaction has got when the revoke's lock request arrives, which only the emulator's own scheduling decides.
              await Bun.sleep(25 * (trial % 4));
            }
            tx.set(target, { trial });
            return "committed";
          }).catch((error: unknown) => error);
          await racing;
          const written = await firestore.doc(target).get();
          const gen = await firestore.doc(STUDIO_DEPLOY_GENERATION_PATH).get();
          if (result instanceof StudioRefreshSuperseded) {
            outcomes.refused++;
            expect(written.exists).toBe(false);
          } else {
            expect(result).toBe("committed");
            outcomes.landed++;
            expect(written.exists).toBe(true);
            // It committed before the revoke step's write did. (Timestamp.valueOf() is a zero-padded string, so strings compare as times.)
            expect(written.updateTime!.valueOf() <= gen.updateTime!.valueOf()).toBe(true);
          }
          // Once the revoke has committed, the process is superseded for good.
          const afterwards: unknown = await fenced.transaction(async (tx) => tx.set(`${target}-after`, { trial })).then(() => "wrote", (error: unknown) => error);
          expect(afterwards).toBeInstanceOf(StudioRefreshSuperseded);
          expect((await firestore.doc(`${target}-after`).get()).exists).toBe(false);
        }
        console.log(`rollout fence on Firestore: ${outcomes.refused} racing writes refused, ${outcomes.landed} committed before the revoke step`);
      } finally { await firestore.terminate(); }
    }, 120_000);
});
