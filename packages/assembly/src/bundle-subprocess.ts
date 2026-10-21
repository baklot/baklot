import * as fs from "node:fs/promises";
import * as path from "node:path";

export interface BundleTiming {
  readonly pid: number;
  readonly startTime: number;
  readonly endTime: number;
  readonly durationMs: number;
  readonly exitCode: number | null;
  readonly signalCode: string | null;
}

export interface BundleSubprocessOptions {
  /** Absolute or relative path to the Remotion root entrypoint (e.g. Root.tsx) */
  readonly entryPoint: string;
  /** Directory where bundle assets will be written */
  readonly outDir: string;
  /** Optional public directory */
  readonly publicDir?: string | null | undefined;
  /** Package directory for Remotion rootDir and child process cwd. Defaults to packages/assembly */
  readonly rootDir?: string | undefined;
  /** Optional abort signal to cancel bundling */
  readonly signal?: AbortSignal | undefined;
  /** Optional callback receiving subprocess timing information */
  readonly onTiming?: ((timing: BundleTiming) => void) | undefined;
  /** Optional custom script entry path (useful for testing or overrides) */
  readonly entryScriptPath?: string | undefined;
}

export interface BundleSubprocessResult {
  readonly bundleLocation: string;
  readonly timing: BundleTiming;
}

/**
 * Runs Remotion bundling inside an isolated child subprocess.
 *
 * This boundary prevents Remotion's internal Webpack runner from mutating
 * the parent process's global cwd.
 */
export async function bundleInSubprocess(
  options: BundleSubprocessOptions,
): Promise<BundleSubprocessResult> {
  const entryPoint = path.resolve(options.entryPoint);
  const outDir = path.resolve(options.outDir);
  const publicDir = options.publicDir ? path.resolve(options.publicDir) : null;
  const rootDir = options.rootDir ? path.resolve(options.rootDir) : path.resolve(__dirname, "..");
  const entryScript = options.entryScriptPath
    ? path.resolve(options.entryScriptPath)
    : path.resolve(__dirname, "bundle-entry.ts");

  await fs.mkdir(outDir, { recursive: true });

  const cleanupOutDir = async () => {
    await fs.rm(outDir, { recursive: true, force: true }).catch(() => {});
  };

  if (options.signal?.aborted) {
    await cleanupOutDir();
    const abortErr = new Error("Bundle subprocess aborted");
    abortErr.name = "AbortError";
    throw abortErr;
  }

  const startTime = Date.now();
  const proc = Bun.spawn([process.execPath, entryScript], {
    cwd: rootDir,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
    },
  });

  const pid = proc.pid;
  let killed = false;
  let killTimer: NodeJS.Timeout | undefined;

  const onAbort = () => {
    killed = true;
    try {
      proc.kill("SIGTERM");
    } catch {}
    killTimer = setTimeout(() => {
      try {
        proc.kill("SIGKILL");
      } catch {}
    }, 500);
    if (killTimer.unref) {
      killTimer.unref();
    }
  };

  if (options.signal) {
    options.signal.addEventListener("abort", onAbort, { once: true });
  }

  const payload = JSON.stringify({
    entryPoint,
    publicDir,
    outDir,
    rootDir,
  });

  try {
    proc.stdin.write(payload + "\n");
    await proc.stdin.flush();
    proc.stdin.end();
  } catch {
    // Child may have already exited before stdin write completed
  }

  // Concurrently drain stdout and stderr
  const [stdoutText, stderrText] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);

  const exitCode = await proc.exited;
  const endTime = Date.now();

  clearTimeout(killTimer);

  if (options.signal) {
    options.signal.removeEventListener("abort", onAbort);
  }

  const timing: BundleTiming = {
    pid,
    startTime,
    endTime,
    durationMs: endTime - startTime,
    exitCode: proc.exitCode,
    signalCode: proc.signalCode ? String(proc.signalCode) : null,
  };

  options.onTiming?.(timing);

  if (killed || options.signal?.aborted) {
    await cleanupOutDir();
    const abortErr = new Error("Bundle subprocess aborted");
    abortErr.name = "AbortError";
    throw abortErr;
  }

  if (exitCode !== 0) {
    await cleanupOutDir();
    let parsedError: string | undefined;
    try {
      const line = stdoutText
        .split("\n")
        .map((l) => l.trim())
        .find((l) => l.startsWith("{") && l.endsWith("}"));
      if (line) {
        const parsed = JSON.parse(line);
        if (parsed && typeof parsed.error === "string") {
          parsedError = parsed.error;
        }
      }
    } catch {}
    const errorDetails = parsedError ?? (stderrText.trim() || `Exit code ${exitCode}`);
    throw new Error(`Bundle failed in subprocess: ${errorDetails}`);
  }

  let parsed: { ok?: boolean; bundleLocation?: string; error?: string };
  try {
    const line = stdoutText
      .split("\n")
      .map((l) => l.trim())
      .find((l) => l.startsWith("{") && l.endsWith("}"));
    if (!line) {
      throw new Error(`Child process stdout did not contain JSON response. Stderr: ${stderrText}`);
    }
    parsed = JSON.parse(line);
  } catch (parseErr) {
    await cleanupOutDir();
    throw new Error(
      `Failed to parse bundle subprocess output: ${parseErr instanceof Error ? parseErr.message : String(parseErr)}. Stdout: ${stdoutText}. Stderr: ${stderrText}`,
    );
  }

  if (!parsed.ok || !parsed.bundleLocation) {
    await cleanupOutDir();
    throw new Error(`Bundle failed in subprocess: ${parsed.error ?? "unknown error"}`);
  }

  return {
    bundleLocation: parsed.bundleLocation,
    timing,
  };
}
