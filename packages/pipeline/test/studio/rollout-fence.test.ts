import { describe, expect, test } from "bun:test";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import type { StateDatabase } from "../../src/hosted/production-state.ts";
import type { StudioStoreIdentity } from "../../src/hosted/studio/contract.ts";
import { buildStudioDeployGeneration, STUDIO_DEPLOY_GENERATION_PATH, studioRolloutFenceOf } from "../../src/hosted/studio/hold-writer-cutover.ts";

/**
 * Round 3 test 16: the fence a release refresh passes every write through. A process is current only while the deploy generation names the run and
 * the attempt its own rollout id names; a memory store with no generation is the one test seam that is current without one.
 */

const REVISION = "0123456789abcdef0123456789abcdef01234567";
const rolloutOf = (run: string, attempt = "1", revision = REVISION): string => `c${revision.slice(0, 12)}-${run}-${attempt}`;
const identityOf = (run: string, attempt = "1", revision = REVISION): StudioStoreIdentity => ({ database: "projects/p/databases/studio", sourceRevision: revision, rolloutId: rolloutOf(run, attempt, revision) });

async function deploy(db: MemoryStateDatabase, run: string, attempt = "1"): Promise<void> {
  await db.transaction(async (tx) => tx.set(STUDIO_DEPLOY_GENERATION_PATH, buildStudioDeployGeneration({ deployRunId: run, attempt, at: "2026-11-30T10:00:00.000Z" })));
}

/** A store that is not in memory: every call goes to a memory store behind it, which is all a deployed Firestore store looks like to the fence. */
function deployed(inner: MemoryStateDatabase): StateDatabase {
  return { get: (path) => inner.get(path), listActions: (key, id) => inner.listActions(key, id), transaction: (body) => inner.transaction(body) };
}

const currentOf = (db: StateDatabase, identity: StudioStoreIdentity | undefined): Promise<boolean> =>
  studioRolloutFenceOf({ db, ...(identity === undefined ? {} : { identity }) })(db);

describe("the rollout fence", () => {
  test("[R3-16] a process is current only for the run and the attempt the generation names", async () => {
    const db = new MemoryStateDatabase();
    await deploy(db, "700", "2");
    expect(await currentOf(db, identityOf("700", "2"))).toBe(true);
    // Another run, another attempt of the same run, and a rollout id that names another commit's build are all superseded.
    expect(await currentOf(db, identityOf("699", "2"))).toBe(false);
    expect(await currentOf(db, identityOf("701", "2"))).toBe(false);
    expect(await currentOf(db, identityOf("700", "1"))).toBe(false);
    expect(await currentOf(db, identityOf("700", "3"))).toBe(false);
    expect(await currentOf(db, { database: "projects/p/databases/studio", sourceRevision: REVISION, rolloutId: rolloutOf("700", "2", "fedcba9876543210fedcba9876543210fedcba98") })).toBe(false);
    // A run whose id only starts like the generation's, and a rollout id that is not a build of this commit.
    expect(await currentOf(db, identityOf("7000", "2"))).toBe(false);
    expect(await currentOf(db, { database: "projects/p/databases/studio", sourceRevision: REVISION, rolloutId: "baklot-studio-build" })).toBe(false);
  });

  test("[R3-16] no identity, no rollout id, or a generation that does not parse is not current", async () => {
    const db = new MemoryStateDatabase();
    await deploy(db, "700");
    expect(await currentOf(db, undefined)).toBe(false);
    expect(await currentOf(db, { database: "projects/p/databases/studio", sourceRevision: REVISION })).toBe(false);
    for (const junk of [{ junk: 1 }, "deploy", 7, { format: "studio-deploy-generation-v1", deployRunId: "700", attempt: "1", at: "2026-11-30T10:00:00.000Z", extra: true },
      { format: "studio-deploy-generation-v1", deployRunId: "0", attempt: "1", at: "2026-11-30T10:00:00.000Z" },
      { format: "studio-deploy-generation-v1", deployRunId: "700", attempt: "1", at: "yesterday" }]) {
      const broken = new MemoryStateDatabase();
      await broken.transaction(async (tx) => tx.set(STUDIO_DEPLOY_GENERATION_PATH, junk));
      expect({ junk, current: await currentOf(broken, identityOf("700")) }).toEqual({ junk, current: false });
    }
  });

  test("[R3-16] a memory store with no generation is current; a store that is not in memory with none is not", async () => {
    const memory = new MemoryStateDatabase();
    expect(await currentOf(memory, identityOf("700"))).toBe(true);
    expect(await currentOf(memory, undefined)).toBe(true);
    expect(await currentOf(deployed(memory), identityOf("700"))).toBe(false);
    expect(await currentOf(deployed(memory), undefined)).toBe(false);
  });

  test("[R3-16] the generation is read through the reader it is given, so a transaction's read is part of that transaction", async () => {
    const db = new MemoryStateDatabase();
    await deploy(db, "700");
    const fence = studioRolloutFenceOf({ db, identity: identityOf("700") });
    expect(await db.transaction((tx) => fence(tx))).toBe(true);
    await deploy(db, "701");
    expect(await db.transaction((tx) => fence(tx))).toBe(false);
    // A forward deploy for this very build (a re-run is a new attempt, so it names another rollout) is the only way back.
    await deploy(db, "700");
    expect(await db.transaction((tx) => fence(tx))).toBe(true);
  });
});
