import { existsSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { bundleInSubprocess, type BundleSubprocessResult, type BundleTiming } from "../src/bundle-subprocess.ts";

export interface ProbeFixture {
  readonly fixtureDir: string;
  readonly entryPath: string;
  readonly loaderPath: string;
  readonly readyFile: string;
  readonly releaseFile: string;
  readonly outDir: string;
  cleanup: () => Promise<void>;
}

export async function createHoldingFixture(options: { ignoreSigterm?: boolean } = {}): Promise<ProbeFixture> {
  const fixtureDir = await fs.mkdtemp(path.join(os.tmpdir(), "backlot-probe-fixture-"));
  const readyFile = path.join(fixtureDir, "loader-ready.txt");
  const releaseFile = path.join(fixtureDir, "loader-release.txt");
  const dummyPath = path.join(fixtureDir, "dummy.js");
  const loaderPath = path.join(fixtureDir, "holding-loader.cjs");
  const entryPath = path.join(fixtureDir, "entry.tsx");
  const outDir = path.join(fixtureDir, "bundle-out");

  await fs.writeFile(dummyPath, "export default {};\n", "utf8");

  const loaderSource = `
const fs = require("node:fs");

module.exports = function (source) {
  if (typeof this.cacheable === "function") {
    this.cacheable(false);
  }
  const callback = this.async();
  const readyFile = process.env.BACKLOT_LOADER_READY_FILE;
  const releaseFile = process.env.BACKLOT_LOADER_RELEASE_FILE;
  const ignoreSigterm = process.env.BACKLOT_LOADER_IGNORE_SIGTERM === "1";

  if (ignoreSigterm) {
    process.removeAllListeners("SIGTERM");
    process.on("SIGTERM", () => {
      // Ignore SIGTERM to test SIGKILL escalation
    });
  }

  if (readyFile) {
    try {
      fs.writeFileSync(readyFile, String(process.pid), "utf8");
    } catch {}
  }

  const check = () => {
    if (releaseFile && fs.existsSync(releaseFile)) {
      callback(null, source);
    } else {
      setTimeout(check, 20);
    }
  };
  check();
};
`;
  await fs.writeFile(loaderPath, loaderSource, "utf8");

  const entrySource = `
import React from "react";
import { registerRoot } from "remotion";
import "!${loaderPath}!${dummyPath}";

export const Root: React.FC = () => null;
registerRoot(Root);
`;
  await fs.writeFile(entryPath, entrySource, "utf8");

  if (options.ignoreSigterm) {
    process.env.BACKLOT_LOADER_IGNORE_SIGTERM = "1";
  } else {
    delete process.env.BACKLOT_LOADER_IGNORE_SIGTERM;
  }
  process.env.BACKLOT_LOADER_READY_FILE = readyFile;
  process.env.BACKLOT_LOADER_RELEASE_FILE = releaseFile;

  const cleanup = async () => {
    delete process.env.BACKLOT_LOADER_IGNORE_SIGTERM;
    delete process.env.BACKLOT_LOADER_READY_FILE;
    delete process.env.BACKLOT_LOADER_RELEASE_FILE;
    await fs.rm(fixtureDir, { recursive: true, force: true }).catch(() => {});
  };

  return {
    fixtureDir,
    entryPath,
    loaderPath,
    readyFile,
    releaseFile,
    outDir,
    cleanup,
  };
}

async function waitForFile(filePath: string, maxWaitMs = 60_000): Promise<string> {
  const start = Date.now();
  while (Date.now() - start < maxWaitMs) {
    if (existsSync(filePath)) {
      try {
        const content = await fs.readFile(filePath, "utf8");
        if (content.trim()) return content.trim();
      } catch {}
    }
    const { promise, resolve } = Promise.withResolvers<void>();
    setTimeout(resolve, 20);
    await promise;
  }
  throw new Error(`Timed out waiting for file: ${filePath}`);
}

function assertProcessDead(pid: number): void {
  let isAlive = true;
  try {
    process.kill(pid, 0);
  } catch (err: unknown) {
    const error = err as NodeJS.ErrnoException;
    if (error.code === "ESRCH") {
      isAlive = false;
    }
  }
  if (isAlive) {
    throw new Error(`Expected process ${pid} to be dead with ESRCH, but process is still running`);
  }
}

/**
 * Proves that parent process.cwd() remains strictly invariant while webpack compilation
 * is actively pending in the child process.
 */
export async function runPendingCwdProbe(): Promise<void> {
  const initialCwd = process.cwd();
  const fixture = await createHoldingFixture();
  const controller = new AbortController();
  let bundlePromise: Promise<BundleSubprocessResult> | undefined;

  try {
    bundlePromise = bundleInSubprocess({
      entryPoint: fixture.entryPath,
      outDir: fixture.outDir,
      signal: controller.signal,
    });
    // Attach an immediate rejection handler without replacing the original promise
    bundlePromise.catch(() => {});

    // Wait until child webpack loader announces it is actively holding compilation
    const readyPidStr = await waitForFile(fixture.readyFile);

    // Sample cwd multiple times while compilation is held BEFORE validating reported PID
    const samples: string[] = [];
    for (let i = 0; i < 5; i++) {
      samples.push(process.cwd());
      const { promise, resolve } = Promise.withResolvers<void>();
      setTimeout(resolve, 20);
      await promise;
    }

    for (const sample of samples) {
      if (sample !== initialCwd) {
        throw new Error(
          `Cwd mutated while webpack compilation was pending! Expected: ${initialCwd}, Observed: ${sample}`,
        );
      }
    }

    // Validate reported PID AFTER asserting CWD invariant and before release
    const childPid = parseInt(readyPidStr, 10);
    if (!Number.isFinite(childPid) || childPid <= 0 || childPid === process.pid) {
      throw new Error(`Invalid child PID observed: ${readyPidStr}`);
    }

    // Release compilation
    await fs.writeFile(fixture.releaseFile, "release", "utf8");
    const result = await bundlePromise;

    if (process.cwd() !== initialCwd) {
      throw new Error(`Cwd mutated after completion! Expected: ${initialCwd}, Observed: ${process.cwd()}`);
    }
    if (!existsSync(path.join(result.bundleLocation, "index.html"))) {
      throw new Error("Missing bundle output index.html");
    }
  } finally {
    // 1. Write the release file, absorbing release-write failure during cleanup
    await fs.writeFile(fixture.releaseFile, "release", "utf8").catch(() => {});
    // 2. Abort the private controller
    controller.abort();
    // 3. Await the retained bundle promise, absorbing its cleanup-time rejection
    await bundlePromise?.catch(() => {});
    // 4. Delete the fixture
    await fixture.cleanup();
  }
}

/**
 * Proves that explicit abort while webpack compilation is held terminates and reaps
 * the live child, cleans up output, and throws AbortError.
 */
export async function runLiveAbortProbe(): Promise<void> {
  const initialCwd = process.cwd();
  const fixture = await createHoldingFixture();
  const controller = new AbortController();

  let capturedTiming: BundleTiming | undefined;

  try {
    const bundlePromise = bundleInSubprocess({
      entryPoint: fixture.entryPath,
      outDir: fixture.outDir,
      signal: controller.signal,
      onTiming: (timing) => {
        capturedTiming = timing;
      },
    });

    // Wait for the loader to confirm the child process is alive and compilation is held
    const readyPidStr = await waitForFile(fixture.readyFile);
    const childPid = parseInt(readyPidStr, 10);
    if (!Number.isFinite(childPid) || childPid <= 0 || childPid === process.pid) {
      throw new Error(`Invalid child PID: ${readyPidStr}`);
    }

    // Verify child is alive before abort
    let childAliveBefore = false;
    try {
      process.kill(childPid, 0);
      childAliveBefore = true;
    } catch {}
    if (!childAliveBefore) {
      throw new Error(`Expected child ${childPid} to be alive before aborting`);
    }

    // Abort while compilation remains held
    controller.abort();

    let thrownError: Error | undefined;
    try {
      await bundlePromise;
    } catch (err) {
      thrownError = err as Error;
    }

    if (!thrownError || thrownError.name !== "AbortError") {
      throw new Error(`Expected AbortError, got ${thrownError?.name}: ${thrownError?.message}`);
    }

    if (process.cwd() !== initialCwd) {
      throw new Error(`Cwd mutated after abort! Expected: ${initialCwd}, Observed: ${process.cwd()}`);
    }

    if (!capturedTiming || capturedTiming.pid !== childPid) {
      throw new Error(
        `Expected timing PID ${childPid}, got ${capturedTiming?.pid}`,
      );
    }

    // Assert child was reaped (process.kill throws ESRCH)
    assertProcessDead(childPid);

    // Assert entire bundle directory was cleaned up
    if (existsSync(fixture.outDir)) {
      const files = await fs.readdir(fixture.outDir).catch(() => []);
      if (files.length > 0) {
        throw new Error(`Surviving files found in outDir after abort: ${files.join(", ")}`);
      }
    }
  } finally {
    await fs.writeFile(fixture.releaseFile, "release", "utf8").catch(() => {});
    await fixture.cleanup();
  }
}

/**
 * Proves that a child ignoring SIGTERM is forcefully reaped by SIGKILL escalation.
 */
export async function runEscalationAbortProbe(): Promise<void> {
  const initialCwd = process.cwd();
  const fixture = await createHoldingFixture({ ignoreSigterm: true });
  const controller = new AbortController();

  let capturedTiming: BundleTiming | undefined;

  try {
    const bundlePromise = bundleInSubprocess({
      entryPoint: fixture.entryPath,
      outDir: fixture.outDir,
      signal: controller.signal,
      onTiming: (timing) => {
        capturedTiming = timing;
      },
    });

    const readyPidStr = await waitForFile(fixture.readyFile);
    const childPid = parseInt(readyPidStr, 10);
    if (!Number.isFinite(childPid) || childPid <= 0) {
      throw new Error(`Invalid child PID: ${readyPidStr}`);
    }

    controller.abort();

    let thrownError: Error | undefined;
    try {
      await bundlePromise;
    } catch (err) {
      thrownError = err as Error;
    }

    if (!thrownError || thrownError.name !== "AbortError") {
      throw new Error(`Expected AbortError on escalation abort, got ${thrownError?.message}`);
    }

    if (process.cwd() !== initialCwd) {
      throw new Error(`Cwd mutated on escalation abort! Expected: ${initialCwd}, Observed: ${process.cwd()}`);
    }

    if (!capturedTiming || capturedTiming.pid !== childPid) {
      throw new Error(`Expected timing PID ${childPid}, got ${capturedTiming?.pid}`);
    }

    if (capturedTiming.signalCode !== "SIGKILL") {
      throw new Error(
        `Expected timing signalCode to identify SIGKILL on escalation abort, got ${capturedTiming.signalCode}`,
      );
    }
    assertProcessDead(childPid);
  } finally {
    await fs.writeFile(fixture.releaseFile, "release", "utf8").catch(() => {});
    await fixture.cleanup();
  }
}

/**
 * Proves that pre-aborted signal cancels without spawning.
 */
export async function runPreAbortProbe(): Promise<void> {
  const initialCwd = process.cwd();
  const fixture = await createHoldingFixture();
  const controller = new AbortController();
  controller.abort();

  let capturedTiming: BundleTiming | undefined;

  try {
    let thrownError: Error | undefined;
    try {
      await bundleInSubprocess({
        entryPoint: fixture.entryPath,
        outDir: fixture.outDir,
        signal: controller.signal,
        onTiming: (timing) => {
          capturedTiming = timing;
        },
      });
    } catch (err) {
      thrownError = err as Error;
    }

    if (!thrownError || thrownError.name !== "AbortError") {
      throw new Error(`Expected AbortError on pre-aborted signal, got: ${thrownError?.message}`);
    }

    if (process.cwd() !== initialCwd) {
      throw new Error(`Cwd mutated on pre-abort!`);
    }

    if (capturedTiming !== undefined) {
      throw new Error(`Expected no timing for pre-aborted signal, but got PID ${capturedTiming.pid}`);
    }

    if (existsSync(fixture.readyFile)) {
      throw new Error("Pre-aborted call spawned child and reached loader ready!");
    }
  } finally {
    await fixture.cleanup();
  }
}

if (import.meta.main) {
  const mode = process.argv[2] ?? "all";
  try {
    if (mode === "pending-cwd" || mode === "all") {
      await runPendingCwdProbe();
    }
    if (mode === "live-abort" || mode === "all") {
      await runLiveAbortProbe();
    }
    if (mode === "escalation-abort" || mode === "all") {
      await runEscalationAbortProbe();
    }
    if (mode === "pre-abort" || mode === "all") {
      await runPreAbortProbe();
    }
    process.stdout.write(JSON.stringify({ ok: true }) + "\n");
    process.exit(0);
  } catch (err) {
    const msg = err instanceof Error ? (err.stack ?? err.message) : String(err);
    process.stderr.write(`Probe error: ${msg}\n`);
    process.stdout.write(JSON.stringify({ ok: false, error: msg }) + "\n");
    process.exit(1);
  }
}
