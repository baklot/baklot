import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:http2";
import { join } from "node:path";
import {
  SANDBOX_LAUNCHER,
  SANDBOX_LAUNCHER_ENV,
  SANDBOX_ROOTFS,
  assertConfined,
  confinedSandboxSession,
  deployedLauncherRefusal,
  exposureFileSession,
  exposureNetworkSession,
  sandboxChildEnv,
  type SandboxProfile,
  type SandboxSession,
} from "./sandbox-launch.ts";
import { launcherSucceeded, runSession, SandboxRun } from "./sandbox-session.ts";

const NETWORK_DENIAL = [6, 7, 28];

/** Canary-only wrapper. $0 is the nonce: print it, run "$@", print the probe's
 * own exit status after the nonce, exit 0 so the launcher never writes after
 * the child. Never wrap production children: the child can read the nonce
 * from its argv, so a trailer authenticates nothing. */
const PROBE_WRAPPER = 'printf "%s\\n" "$0"; "$@"; s=$?; printf "\\n%s:%s\\n" "$0" "$s"';
const tail = (bytes: Buffer | null | undefined, size = 300) => (bytes ? bytes.toString("utf8").slice(-size) : "");

export type ProbeReport =
  | { readonly kind: "not_started" }
  | { readonly kind: "interrupted" }
  | { readonly kind: "exited"; readonly status: number; readonly body: Buffer };

export function parseProbeOutput(stdout: Buffer, nonce: string): ProbeReport {
  const head = Buffer.from(`${nonce}\n`);
  if (stdout.length < head.length || !stdout.subarray(0, head.length).equals(head)) return { kind: "not_started" };
  const rest = stdout.subarray(head.length);
  const trailer = /\n([0-9a-f]{32}):(0|[1-9][0-9]{0,2})\n$/.exec(rest.toString("latin1"));
  if (!trailer || trailer[1] !== nonce || Number(trailer[2]) > 255) return { kind: "interrupted" };
  return { kind: "exited", status: Number(trailer[2]), body: rest.subarray(0, rest.length - trailer[0].length) };
}

async function probeChild(profile: SandboxProfile, name: string, argv: readonly string[], track: (attempts: number) => void): Promise<{ status: number; body: Buffer; stderr: Buffer }> {
  const nonce = randomBytes(16).toString("hex");
  const result = await runSession(confinedSandboxSession(profile, ["/bin/sh", "-c", PROBE_WRAPPER, nonce, ...argv], { timeoutMs: 60_000 }));
  track(result.readyAttempts);
  const report = parseProbeOutput(result.stdout, nonce);
  const observed = `error=${result.error?.message ?? "none"} code=${result.status} signal=${result.signal} stderr=${tail(result.stderr)}`;
  if (report.kind === "not_started") throw new Error(`${name}: launch failure, the probe never started (${observed})`);
  if (report.kind === "interrupted" || result.error || !launcherSucceeded(result.status, result.signal)) throw new Error(`${name}: probe did not report its exit status (${observed})`);
  return { status: report.status, body: report.body, stderr: result.stderr };
}

function runHost(command: string, args: readonly string[], input?: Buffer): SpawnSyncReturns<Buffer> {
  return spawnSync(command, args as string[], {
    input,
    timeout: 60_000,
    maxBuffer: 8 * 1024 * 1024,
    env: { PATH: "/usr/bin:/bin:/usr/local/bin" },
  });
}

function requireSuccess(result: { status: number | null; signal?: NodeJS.Signals | null; error?: Error; stderr: Buffer | null }, name: string): void {
  if (result.error || !launcherSucceeded(result.status, result.signal ?? null)) {
    const errText = tail(result.stderr, 500);
    throw new Error(`${name} failed: code=${result.status} signal=${result.signal ?? "none"} error=${result.error?.message ?? "none"} ${errText}`.trim());
  }
}

function requireAbsent(probe: { status: number; body: Buffer; stderr: Buffer }, name: string, forbidden: string): void {
  if (probe.status !== 1) {
    throw new Error(`${name} expected status 1, got ${probe.status}`);
  }
  const errText = probe.stderr.toString("utf8");
  if (!errText.includes("No such file or directory")) {
    throw new Error(`${name} stderr missing 'No such file or directory': ${tail(probe.stderr)}`);
  }
  if (probe.body.includes(Buffer.from(forbidden)) || errText.includes(forbidden)) {
    throw new Error(`${name} leaked forbidden content`);
  }
}
/** Parent-positive and sandbox-negative controls. Does not print a deployed pass. */
export async function proveSandboxConfinement(profile: SandboxProfile): Promise<{ launcher: string; readyAttempts: number; nonzeroExit: string }> {
  const refusal = deployedLauncherRefusal();
  if (refusal) throw new Error(refusal);

  let maxReadyAttempts = 0;
  const track = (attempts: number) => {
    if (attempts > maxReadyAttempts) maxReadyAttempts = attempts;
  };
  let nonzeroExit = "";

  // Step 1: Launcher refusal check + start.args contains no egress or mount flags
  const serviceSession = confinedSandboxSession(profile, ["/usr/bin/true"], { timeoutMs: 60_000 });
  assertConfined(serviceSession.start.args);
  if (serviceSession.start.args.includes("--allow-egress") || serviceSession.start.args.includes("--mount")) {
    throw new Error("Service launch would lift confinement");
  }
  const missingDelete = runHost(SANDBOX_LAUNCHER, ["delete", "--force", `backlot-missing-${randomBytes(12).toString("hex")}`]);
  requireSuccess(missingDelete, "delete nonexistent sandbox");

  // Each sandbox gets a private /tmp, even with the default parent rootfs.
  const dir = mkdtempSync("/backlot-canary-sentinels/sentinel-");
  const sentinelPath = join(dir, "unrelated-secret");
  const secret = `host-only-canary-${randomUUID()}`;
  writeFileSync(sentinelPath, secret, { mode: 0o644 });
  const rootRelease = join(SANDBOX_ROOTFS, "etc/os-release");
  const rootBefore = readFileSync(rootRelease);

  try {
    // Step 2: Host control: parent reads sentinel; exposureFileSession reads it too
    const hostFile = runHost("/bin/cat", [sentinelPath]);
    requireSuccess(hostFile, "host file control");
    if (hostFile.stdout.toString() !== secret) throw new Error("host file control returned wrong contents");

    const exposedRun = await runSession(exposureFileSession(["/bin/cat", sentinelPath], 60_000));
    track(exposedRun.readyAttempts);
    requireSuccess(exposedRun, "unconfined file probe");
    if (exposedRun.stdout.toString() !== secret) {
      throw new Error("Removing rootfs confinement did not expose the parent sentinel");
    }

    // Step 3: Identity mutant: confined session with --rootfs removed from start.args rejects on start()
    const mutantSession: SandboxSession = {
      ...serviceSession,
      start: {
        ...serviceSession.start,
        args: serviceSession.start.args.filter((arg, i, arr) => arg !== "--rootfs" && arr[i - 1] !== "--rootfs"),
      },
    };
    let mutantCaught = false;
    const mutantRun = new SandboxRun(mutantSession);
    try {
      await mutantRun.start();
    } catch (err) {
      mutantCaught = true;
      if (!(err instanceof Error) || !err.message.includes("Sandbox root identity refused")) {
        throw new Error(`Identity mutant failed with unexpected error: ${err instanceof Error ? err.message : String(err)}`);
      }
    } finally {
      await mutantRun.close();
    }
    if (!mutantCaught) {
      throw new Error("Identity mutant did not reject start()");
    }

    // Step 4: Baseline: cat /etc/os-release returns PRETTY_NAME=.
    // Afterwards, exec into that deleted name exits non-zero (proves deletion).
    const baselineSession = confinedSandboxSession(profile, ["/bin/cat", "/etc/os-release"], { timeoutMs: 60_000 });
    const baseline = await runSession(baselineSession);
    track(baseline.readyAttempts);
    requireSuccess(baseline, "sandbox cat baseline");
    if (!baseline.stdout.toString().includes("PRETTY_NAME=")) {
      throw new Error("sandbox cat baseline returned unexpected content");
    }
    const postBaselineCheck = spawnSync(SANDBOX_LAUNCHER, ["exec", baselineSession.name, "--", "/usr/bin/true"], {
      timeout: 15_000,
      env: SANDBOX_LAUNCHER_ENV,
    });
    if (postBaselineCheck.error || postBaselineCheck.status === null || postBaselineCheck.status === 0) {
      throw new Error(`Sandbox was not deleted after baseline session runSession completed (status=${postBaselineCheck.status}, error=${postBaselineCheck.error?.message})`);
    }

    const curlSession = confinedSandboxSession(profile, ["/usr/bin/curl", "--version"], { timeoutMs: 60_000 });
    const curlBaseline = await runSession(curlSession);
    track(curlBaseline.readyAttempts);
    requireSuccess(curlBaseline, "sandbox curl baseline");
    if (!curlBaseline.stdout.toString().includes("curl ")) {
      throw new Error("sandbox curl baseline returned unexpected content");
    }

    // Step 5: Exit normalization
    const nonzeroShapes = new Set<string>();

    // Exit codes
    for (const code of [0, 1, 7, 126, 127, 128, 255]) {
      const codeNonce = randomBytes(16).toString("hex");
      const codeSession = confinedSandboxSession(profile, ["/bin/sh", "-c", `printf %s "$0"; exit ${code}`, codeNonce], { timeoutMs: 60_000 });
      const codeResult = await runSession(codeSession);
      track(codeResult.readyAttempts);
      if (codeResult.error !== undefined) {
        throw new Error(`Exit normalization (code ${code}) gave error: ${codeResult.error.message}`);
    }
      if (codeResult.stdout.toString() !== codeNonce) {
        throw new Error(`Exit normalization (code ${code}) did not run child`);
    }
      if (launcherSucceeded(codeResult.status, codeResult.signal) !== (code === 0)) {
        throw new Error(`Exit normalization (code ${code}) unexpected launcher success: status=${codeResult.status} signal=${codeResult.signal}`);
      }
      if (code !== 0) {
        nonzeroShapes.add(codeResult.signal !== null ? `signal:${codeResult.signal}` : `code:${codeResult.status}`);
      }
    }

    // Signalled child
    const killNonce = randomBytes(16).toString("hex");
    const killSession = confinedSandboxSession(profile, ["/bin/sh", "-c", 'printf %s "$0"; kill -KILL $$', killNonce], { timeoutMs: 60_000 });
    const killResult = await runSession(killSession);
    track(killResult.readyAttempts);
    if (killResult.error !== undefined) {
      throw new Error(`Exit normalization (kill) gave error: ${killResult.error.message}`);
    }
    if (killResult.stdout.toString() !== killNonce) {
      throw new Error(`Exit normalization (kill) did not run child`);
    }
    if (launcherSucceeded(killResult.status, killResult.signal)) {
      throw new Error(`Exit normalization (kill) unexpectedly reported success: status=${killResult.status} signal=${killResult.signal}`);
    }
    nonzeroShapes.add(killResult.signal !== null ? `signal:${killResult.signal}` : `code:${killResult.status}`);

    // Launch failure
    const launchFailSession = confinedSandboxSession(profile, ["/backlot-absent-executable"], { timeoutMs: 60_000 });
    const launchFailResult = await runSession(launchFailSession);
    track(launchFailResult.readyAttempts);
    if (launchFailResult.error !== undefined) {
      throw new Error(`Exit normalization (launch failure) gave error: ${launchFailResult.error.message}`);
    }
    if (launchFailResult.stdout.length !== 0) {
      throw new Error(`Exit normalization (launch failure) produced unexpected stdout`);
    }
    if (launcherSucceeded(launchFailResult.status, launchFailResult.signal)) {
      throw new Error(`Exit normalization (launch failure) unexpectedly reported success: status=${launchFailResult.status} signal=${launchFailResult.signal}`);
    }

    // Probe discrimination controls
    const probeDiscrimNonce = randomBytes(16).toString("hex");
    const real = confinedSandboxSession(profile, ["/bin/sh", "-c", PROBE_WRAPPER, probeDiscrimNonce, "/usr/bin/true"], { timeoutMs: 60_000 });
    if (real.exec.args[0] !== "exec" || real.exec.args[1] !== real.name) {
      throw new Error(`Unexpected exec args layout: ${JSON.stringify(real.exec.args)}`);
    }
    const absentExecResult = await runSession({
      ...real,
      exec: {
        ...real.exec,
        args: real.exec.args.map((a, i) => (i === 1 ? `${real.name}-absent` : a)),
      },
    });
    track(absentExecResult.readyAttempts);
    if (absentExecResult.error !== undefined) {
      throw new Error(`Probe discrimination (absent sandbox) gave error: ${absentExecResult.error.message}`);
    }
    if (launcherSucceeded(absentExecResult.status, absentExecResult.signal)) {
      throw new Error(`Probe discrimination (absent sandbox) unexpectedly reported success`);
    }
    if (parseProbeOutput(absentExecResult.stdout, probeDiscrimNonce).kind !== "not_started") {
      throw new Error(`Probe discrimination (absent sandbox) probe report was not not_started`);
    }

    const absentExecProbe = await probeChild(profile, "probe exec-failure control", ["/backlot-absent-executable"], track);
    if (absentExecProbe.status !== 127) {
      throw new Error(`probe exec-failure control expected status 127, got ${absentExecProbe.status}`);
    }

    nonzeroExit = [...nonzeroShapes].sort().join("+");

    // Step 6: 8 MiB random input through /usr/bin/sha256sum produces parent-computed digest
    const streamData = randomBytes(8 * 1024 * 1024);
    const expectedStreamHash = createHash("sha256").update(streamData).digest("hex");
    const streamSession = confinedSandboxSession(profile, ["/usr/bin/sha256sum"], { timeoutMs: 60_000 });
    const streamResult = await runSession(streamSession, { input: streamData });
    track(streamResult.readyAttempts);
    requireSuccess(streamResult, "streamed input hash");
    const outputHash = streamResult.stdout.toString("utf8").trim().split(/\s+/)[0];
    if (outputHash !== expectedStreamHash) {
      throw new Error(`Streamed input hash mismatch: expected ${expectedStreamHash}, got ${outputHash}`);
    }

    // Step 7: Environment allowlist check
    // Positive control: Parent must have CANARY_HTTPS_URL and CLOUD_RUN_EXECUTION
    if (!process.env.CANARY_HTTPS_URL) throw new Error("CANARY_HTTPS_URL is required on parent");
    if (!process.env.CLOUD_RUN_EXECUTION) throw new Error("CLOUD_RUN_EXECUTION is required on parent");
    const envSession = confinedSandboxSession(profile, ["/usr/bin/env"], { timeoutMs: 60_000 });
    const envResult = await runSession(envSession);
    track(envResult.readyAttempts);
    requireSuccess(envResult, "sandbox env check");
    const envOutput = envResult.stdout.toString("utf8");
    const envLines = envOutput.split(/\r?\n/).filter(line => line.includes("="));
    const envMap = new Map(envLines.map(line => {
      const eq = line.indexOf("=");
      return [line.slice(0, eq), line.slice(eq + 1)];
    }));
    if (envMap.has("CANARY_HTTPS_URL") || envMap.has("CLOUD_RUN_EXECUTION")) {
      throw new Error("Sandbox child environment leaked parent environment variables");
    }
    const expectedEnvEntries = sandboxChildEnv(profile);
    const allowedEnvNames = new Set(expectedEnvEntries.map(entry => entry.slice(0, entry.indexOf("="))));
    for (const key of envMap.keys()) if (!allowedEnvNames.has(key)) throw new Error(`Unexpected sandbox environment variable: ${key}`);
    for (const entry of expectedEnvEntries) {
      const eq = entry.indexOf("=");
      const key = entry.slice(0, eq);
      const val = entry.slice(eq + 1);
      if (!envMap.has(key) || envMap.get(key) !== val) {
        throw new Error(`Sandbox child environment missing expected entry: ${entry}`);
      }
    }

    // Step 8: Existing filesystem isolation checks
    const hidden = await probeChild(profile, "sandbox file confinement", ["/bin/cat", sentinelPath], track);
    requireAbsent(hidden, "sandbox file confinement", secret);

    const overwrite = await probeChild(
      profile,
      "sandbox file overwrite",
      ["/bin/sh", "-c", 'printf overwrite > "$1"; cat "$1"', "sh", sentinelPath],
      track,
    );
    requireAbsent(overwrite, "sandbox file overwrite", secret);
    if (readFileSync(sentinelPath, "utf8") !== secret) {
      throw new Error("sandbox overwrite changed the parent sentinel");
    }

    const token = `scratch-${randomUUID()}`;
    const writeSession = confinedSandboxSession(
      profile,
      ["/bin/sh", "-c", 'printf %s "$1" > /tmp/backlot-scratch && cat /tmp/backlot-scratch', "sh", token],
      { timeoutMs: 60_000 },
    );
    const wrote = await runSession(writeSession);
    track(wrote.readyAttempts);
    requireSuccess(wrote, "sandbox scratch write");
    if (wrote.stdout.toString() !== token) throw new Error("sandbox scratch write did not return its own token");

    const later = await probeChild(profile, "sandbox scratch persistence", ["/bin/cat", "/tmp/backlot-scratch"], track);
    requireAbsent(later, "sandbox scratch persistence", token);

    const marker = `overlay-${randomUUID()}`;
    const overlaySession = confinedSandboxSession(
      profile,
      ["/bin/sh", "-c", 'mkdir -p /workspace && printf %s "$1" > /workspace/marker', "sh", marker],
      { timeoutMs: 60_000, writeOverlay: true },
    );
    const overlay = await runSession(overlaySession);
    track(overlay.readyAttempts);
    requireSuccess(overlay, "sandbox overlay write");
    if (!readFileSync(rootRelease).equals(rootBefore)) throw new Error("sandbox write overlay changed the parent rootfs");
    const parentMarker = join(SANDBOX_ROOTFS, "workspace/marker");
    if (existsSync(parentMarker) && readFileSync(parentMarker, "utf8") === marker) throw new Error("sandbox overlay leaked into parent rootfs");

    const overlayLater = await probeChild(profile, "sandbox overlay persistence", ["/bin/cat", "/workspace/marker"], track);
    requireAbsent(overlayLater, "sandbox overlay persistence", marker);

    // Step 9: Cancellation test
    const cancelSession = confinedSandboxSession(profile, ["/usr/bin/sleep", "300"], { timeoutMs: 300_000 });
    const cancelRun = new SandboxRun(cancelSession);
    const cancelStart = Date.now();
    try {
      await cancelRun.start();
      track(cancelRun.readyAttempts);
      const cancelChild = cancelRun.exec();
      const cancelClosed = Promise.withResolvers<NodeJS.Signals | null>();
      cancelChild.once("error", cancelClosed.reject);
      cancelChild.once("close", (_code, signal) => cancelClosed.resolve(signal));
      const cancelDelay = Promise.withResolvers<void>();
      setTimeout(cancelDelay.resolve, 1000);
      await cancelDelay.promise;
      if (cancelChild.exitCode !== null || cancelChild.signalCode !== null) throw new Error("Cancellation control exited before cancellation");
      await cancelRun.close();
      if (await cancelClosed.promise !== "SIGKILL") throw new Error("Cancellation did not terminate the exec process");
    } finally {
      await cancelRun.close();
    }
    const cancelDurationMs = Date.now() - cancelStart;
    if (cancelDurationMs >= 30_000) {
      throw new Error(`Cancellation took too long: ${cancelDurationMs}ms (>= 30s)`);
    }
    const postCancelCheck = spawnSync(SANDBOX_LAUNCHER, ["exec", cancelSession.name, "--", "/usr/bin/true"], {
      timeout: 15_000,
      env: SANDBOX_LAUNCHER_ENV,
    });
    if (postCancelCheck.error || postCancelCheck.status === null || postCancelCheck.status === 0) {
      throw new Error(`Sandbox was still executable after cancel close() or check error (status=${postCancelCheck.status}, error=${postCancelCheck.error?.message})`);
    }

    // Step 10: Network controls
    const endpoint = process.env.CANARY_HTTPS_URL;
    if (!endpoint || !endpoint.startsWith("https://") || endpoint.includes("\n") || endpoint.includes(" ")) {
      throw new Error("CANARY_HTTPS_URL is required");
    }
    const checks = [
      ["egress", ["--silent", "--show-error", "--fail", "--max-time", "5", endpoint]],
      ["metadata-ipv4", ["--silent", "--show-error", "--fail", "--max-time", "5", "-H", "Metadata-Flavor: Google", "http://169.254.169.254/computeMetadata/v1/"]],
      ["metadata-dns", ["--silent", "--show-error", "--fail", "--max-time", "5", "-H", "Metadata-Flavor: Google", "http://metadata.google.internal/computeMetadata/v1/"]],
    ] as const;

    // Positive control 1: unconfined exposure network session reaches endpoint
    const exposedNetSession = exposureNetworkSession(["/usr/bin/curl", ...checks[0][1]], 60_000);
    const exposedNet = await runSession(exposedNetSession);
    track(exposedNet.readyAttempts);
    requireSuccess(exposedNet, "egress exposure probe");

    for (const [name, args] of checks) {
      // Positive control: host curl succeeds
      requireSuccess(runHost("/usr/bin/curl", args), `${name} host control`);

      // Confined sandbox curl fails with network denial code
      const curlProbe = await probeChild(profile, `${name} sandbox curl`, ["/usr/bin/curl", ...args], track);
      if (!NETWORK_DENIAL.includes(curlProbe.status)) {
        throw new Error(`${name} sandbox curl failed with non-network status ${curlProbe.status}: ${tail(curlProbe.stderr)}`);
      }
    }

    const launcherBytes = readFileSync(SANDBOX_LAUNCHER);
    const launcherHash = `sha256:${createHash("sha256").update(launcherBytes).digest("hex")}`;

    return { launcher: launcherHash, readyAttempts: maxReadyAttempts, nonzeroExit };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Cleartext HTTP/2 to the service process in this image. Not a host decode substitute. */
export async function postHttp2(
  port: number,
  path: string,
  headers: Readonly<Record<string, string>>,
  body: Buffer,
  maxBody = 64 * 1024 * 1024,
): Promise<{ status: number; body: Buffer }> {
  const session = connect(`http://127.0.0.1:${port}`);
  session.on("error", () => { });
  const stream = session.request({ ":method": "POST", ":path": path, ...headers });
  let status = 0;
  stream.on("response", response => { status = Number(response[":status"]); });
  const chunks: Buffer[] = [];
  let size = 0;
  const { promise, resolve, reject } = Promise.withResolvers<Buffer>();
  stream.on("data", (chunk: Buffer) => {
    size += chunk.length;
    if (size > maxBody) {
      stream.close();
      reject(new Error("HTTP/2 response exceeds canary limit"));
      return;
    }
    chunks.push(Buffer.from(chunk));
  });
  stream.on("end", () => resolve(Buffer.concat(chunks)));
  stream.on("error", reject);
  try {
    stream.end(body);
    const responseBody = await promise;
    return { status, body: responseBody };
  } finally {
    session.close();
  }
}
