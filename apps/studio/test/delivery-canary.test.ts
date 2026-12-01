import { spawn } from "node:child_process";
import { expect, test } from "bun:test";
import { localInspectionRunner } from "../../../packages/bridge/src/local-inspection.ts";
import { MemoryStateDatabase } from "../../../packages/pipeline/src/hosted/memory-state.ts";
import { runDeliveryCanary } from "../server/canary/delivery/canary.ts";
import { startStudioLocalStack } from "../server/local-stack.ts";
import { localStudioMediaStorage } from "../server/media-runtime.ts";
import { testBundleDirectory } from "./bundle.ts";

test("the delivery canary makes a picture master and a sound master from its committed seeds, each matching its specification", async () => {
  // The local stack's inspection spawn is the lane's (it lets the host decoder run its review tools).
  const stack = await startStudioLocalStack({ db: new MemoryStateDatabase(), bundleDir: await testBundleDirectory(), clock: { now: () => Date.now() }, inspectionSpawn: spawn });
  try {
    const storage = localStudioMediaStorage(stack.deps.media!)!;
    expect(await runDeliveryCanary("https://inspection.local.test", { localRunner: localInspectionRunner(storage.inspectionRunner) })).toBe(0);
  } finally {
    await stack.close();
  }
}, 300_000);
