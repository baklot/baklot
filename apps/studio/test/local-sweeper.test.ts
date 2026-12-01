import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { MemoryStateDatabase } from "../../../packages/pipeline/src/hosted/memory-state.ts";
import { buildStudioDeployGeneration, STUDIO_DEPLOY_GENERATION_PATH } from "../../../packages/pipeline/src/hosted/studio/hold-writer-cutover.ts";
import { releaseRefreshCursor } from "../../../scripts/studio/live-facts.ts";
import { startStudioLocalStack } from "../server/local-stack.ts";
import { createLocalSweeper } from "../server/local-sweeper.ts";
import { STUDIO_WORK_SWEEP_PATH } from "../server/routes/work.ts";
import { testBundleDirectory } from "./bundle.ts";
import { loopbackRequest } from "./support.ts";

/** The local stack mounts the sweep route the deployed app serves, behind the same token check. */
describe("the local stack's sweep", () => {
  test("the mounted route answers a sweep, with the release refresh bound", async () => {
    const stack = await startStudioLocalStack({ bundleDir: await testBundleDirectory() });
    try {
      const sweep = await stack.sweep();
      expect(sweep).toMatchObject({ productions: 0, refresh: { state: "complete", refreshed: 0, failed: 0 } });
    } finally {
      await stack.close();
    }
  });

  test("a token signed by another key is refused, as is a request with none", async () => {
    const stack = await startStudioLocalStack({ bundleDir: await testBundleDirectory() });
    try {
      const post = (authorization: string | null) => loopbackRequest(stack.port, { method: "POST", path: STUDIO_WORK_SWEEP_PATH, headers: authorization === null ? {} : { authorization } });
      const stranger = createLocalSweeper();
      expect((await post(`Bearer ${stranger.token(`${stack.deps.config.publicOrigin}${STUDIO_WORK_SWEEP_PATH}`, Date.now())}`)).status).toBe(401);
      expect((await post(null)).status).toBe(401);
      await expect(stack.sweep()).resolves.toBeDefined();
    } finally {
      await stack.close();
    }
  });

  test("a stack started without the scheduler identity mounts no route", async () => {
    const stack = await startStudioLocalStack({ bundleDir: await testBundleDirectory(), sweeper: false });
    try {
      await expect(stack.sweep()).rejects.toThrow("mounts no sweep route");
      expect((await loopbackRequest(stack.port, { method: "POST", path: STUDIO_WORK_SWEEP_PATH })).status).toBe(404);
    } finally {
      await stack.close();
    }
  });
});

/** The deploy compares the key `release-key.ts` prints with the cursor the mounted sweep writes: they must be one release key, read from the sweep and not recomputed by the same function. */
describe("the deploy's release key and the mounted sweep's", () => {
  test("the cursor a mounted sweep writes is found under the key the deploy's CLI prints", async () => {
    const db = new MemoryStateDatabase();
    const stack = await startStudioLocalStack({ bundleDir: await testBundleDirectory(), db });
    try {
      await stack.sweep();
      const printed = spawnSync(process.execPath, [fileURLToPath(new URL("../../../scripts/studio/release-key.ts", import.meta.url))], { encoding: "utf8" }).stdout.trim();
      expect(await releaseRefreshCursor(db, printed)).toMatchObject({ state: "complete" });
      expect(await releaseRefreshCursor(db, `sha256:${"0".repeat(64)}`)).toMatchObject({ state: "absent" });
    } finally {
      await stack.close();
    }
  });

  // Finding 9: the sweep route answers `superseded` as it answers every other state, and the local response guard accepts it, so a lane or a test reads what Cloud Run serves.
  test("a stack the deploy generation no longer names answers the mounted route with a superseded refresh and writes no cursor", async () => {
    const db = new MemoryStateDatabase();
    const revision = "0123456789abcdef0123456789abcdef01234567";
    await db.transaction(async (tx) => tx.set(STUDIO_DEPLOY_GENERATION_PATH, buildStudioDeployGeneration({ deployRunId: "900", attempt: "1", at: "2026-11-30T10:00:00.000Z" })));
    const stack = await startStudioLocalStack({ bundleDir: await testBundleDirectory(), db, sourceRevision: revision, rolloutId: `c${revision.slice(0, 12)}-899-1` });
    try {
      const sweep = await stack.sweep();
      expect(sweep.refresh).toEqual({ state: "superseded", refreshed: 0, failed: 0 });
      // Ordinary work still ran (the staging cursor is its own); the release refresh wrote no cursor and no marker.
      expect([...(db as unknown as { documents: Map<string, unknown> }).documents.keys()].filter((path) => path.includes("eleaseRefresh"))).toEqual([]);
    } finally {
      await stack.close();
    }
  });
});
