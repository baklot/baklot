import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { bundleInSubprocess, type BundleTiming } from "../src/bundle-subprocess.ts";
import { getRemotionRootPath } from "../src/remotion/project.ts";

describe("bundleInSubprocess isolation", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = path.join(
      process.cwd(),
      "node_modules",
      `.tmp-bundle-test-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    );
    await fs.mkdir(tmpDir, { recursive: true });
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  });

  it("preserves parent cwd through successful bundling and emits valid bundle output", async () => {
    const initialCwd = process.cwd();
    const outDir = path.join(tmpDir, "success-bundle");
    let observedTiming: BundleTiming | undefined;

    const result = await bundleInSubprocess({
      entryPoint: getRemotionRootPath(),
      outDir,
      onTiming: (timing) => {
        observedTiming = timing;
      },
    });

    // Parent cwd invariant assertion
    expect(process.cwd()).toBe(initialCwd);

    // Bundle location and assets verification
    expect(result.bundleLocation).toBe(path.resolve(outDir));
    expect(existsSync(path.join(result.bundleLocation, "index.html"))).toBe(true);

    // Timing metadata assertions
    expect(result.timing.pid).toBeGreaterThan(0);
    expect(result.timing.durationMs).toBeGreaterThanOrEqual(0);
    expect(result.timing.exitCode).toBe(0);
    expect(result.timing.signalCode).toBeNull();
    expect(observedTiming).toBeDefined();
    expect(observedTiming?.pid).toBe(result.timing.pid);
  }, 120_000);

  it("preserves parent cwd through missing-entry failure and leaves no surviving output", async () => {
    const initialCwd = process.cwd();
    const missingEntry = path.join(tmpDir, "missing-Root.tsx");
    const outDir = path.join(tmpDir, "missing-bundle");

    let thrownError: Error | undefined;
    try {
      await bundleInSubprocess({
        entryPoint: missingEntry,
        outDir,
      });
    } catch (err) {
      thrownError = err as Error;
    }

    // Parent cwd invariant assertion
    expect(process.cwd()).toBe(initialCwd);

    // Error propagation assertion
    expect(thrownError).toBeDefined();
    expect(thrownError?.message).toContain("Remotion entrypoint does not exist");

    // No surviving output assertion
    expect(existsSync(path.join(outDir, "index.html"))).toBe(false);
  });

  it("preserves parent cwd through explicit abort, kills and reaps child, leaving no surviving output", async () => {
    const initialCwd = process.cwd();
    const outDir = path.join(tmpDir, "aborted-bundle");
    const controller = new AbortController();

    let capturedTiming: BundleTiming | undefined;
    const bundlePromise = bundleInSubprocess({
      entryPoint: getRemotionRootPath(),
      outDir,
      signal: controller.signal,
      onTiming: (timing) => {
        capturedTiming = timing;
      },
    });

    // Abort once bundling is initiated
    queueMicrotask(() => {
      controller.abort();
    });

    let thrownError: Error | undefined;
    try {
      await bundlePromise;
    } catch (err) {
      thrownError = err as Error;
    }

    // Parent cwd invariant assertion
    expect(process.cwd()).toBe(initialCwd);

    // AbortError propagation
    expect(thrownError).toBeDefined();
    expect(thrownError?.name).toBe("AbortError");

    // No surviving output in outDir
    expect(existsSync(path.join(outDir, "index.html"))).toBe(false);

    // Verify child process was reaped (not lingering)
    if (capturedTiming) {
      expect(capturedTiming.pid).toBeGreaterThan(0);
      let isAlive = true;
      try {
        process.kill(capturedTiming.pid, 0);
      } catch {
        isAlive = false;
      }
      expect(isAlive).toBe(false);
    }
  }, 30_000);

  it("handles pre-aborted signal immediately without spawning child and leaves no surviving output", async () => {
    const initialCwd = process.cwd();
    const outDir = path.join(tmpDir, "pre-aborted-bundle");
    const controller = new AbortController();
    controller.abort();

    let thrownError: Error | undefined;
    try {
      await bundleInSubprocess({
        entryPoint: getRemotionRootPath(),
        outDir,
        signal: controller.signal,
      });
    } catch (err) {
      thrownError = err as Error;
    }

    expect(process.cwd()).toBe(initialCwd);
    expect(thrownError).toBeDefined();
    expect(thrownError?.name).toBe("AbortError");
    expect(existsSync(outDir)).toBe(false);
  });
});
