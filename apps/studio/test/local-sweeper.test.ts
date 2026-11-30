import { describe, expect, test } from "bun:test";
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
