import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { lookup } from "node:dns/promises";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:http2";
import { createServer, type Socket } from "node:net";
import { constants, networkInterfaces } from "node:os";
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
  requireSandboxDeleted,
  sandboxChildEnv,
  type SandboxProfile,
  type SandboxSession,
} from "./sandbox-launch.ts";
import { launcherSucceeded, runSession, SandboxRun } from "./sandbox-session.ts";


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
export function probeMissingSandbox(
  runLauncher: (command: string, args: readonly string[]) => SpawnSyncReturns<Buffer> = runHost,
  report: (message: string) => void = console.log,
): void {
  const name = `backlot-missing-${randomBytes(12).toString("hex")}`;
  const result = runLauncher(SANDBOX_LAUNCHER, ["delete", "--force", name]);
  let outcome: "deleted" | "already absent";
  try {
    outcome = requireSandboxDeleted(name, { code: result.status, signal: result.signal, stderr: result.stderr, ...(result.error ? { error: result.error } : {}) }, "delete nonexistent sandbox");
  } catch {
    // This invocation supplies only a random sandbox name and PATH, never user data or credentials.
    // Launcher output can contain that name and platform diagnostics.
    const escaped = (output: Buffer | null) => {
      const text = output?.toString("utf8") ?? "";
      return JSON.stringify(text.slice(0, 1024)) + (text.length > 1024 ? "[truncated]" : "");
    };
    throw new Error(`delete nonexistent sandbox failed: name=${name} code=${result.status} signal=${result.signal ?? "none"} error=${result.error ? result.error.name : "none"} stdout=${escaped(result.stdout)} stderr=${escaped(result.stderr)}`);
  }
  report(`delete nonexistent sandbox: ${outcome} (code=${result.status})`);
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
export const NET_PROBE = String.raw`use strict; use warnings; use Socket qw(AF_INET AF_INET6 SOCK_STREAM INADDR_LOOPBACK inet_pton pack_sockaddr_in pack_sockaddr_in6 unpack_sockaddr_in); sub done { print "$_[0]\n"; exit 0 } sub dial { my ($ip, $port) = @_; my $family = index($ip, ":") >= 0 ? AF_INET6 : AF_INET; my $packed = inet_pton($family, $ip); done("badaddr") unless defined $packed; socket(my $s, $family, SOCK_STREAM, 0) or done("socket " . ($! + 0)); my $address = $family == AF_INET6 ? pack_sockaddr_in6($port, $packed) : pack_sockaddr_in($port, $packed); my $result = eval { local $SIG{ALRM} = sub { die "timeout\n" }; alarm 5; my $ok = connect($s, $address); my $errno = $! + 0; alarm 0; [$ok, $errno] }; done("timeout") unless $result; done("errno $result->[1]") unless $result->[0]; return $s } my ($mode, @arg) = @ARGV; $mode = "" unless defined $mode; if ($mode eq "connect" && @arg == 3) { my $s = dial($arg[0], $arg[1]); syswrite($s, "$arg[2]\n"); done("connected $arg[2]") } if ($mode eq "loopback" && @arg == 1) { socket(my $listener, AF_INET, SOCK_STREAM, 0) or done("socket " . ($! + 0)); bind($listener, pack_sockaddr_in(0, INADDR_LOOPBACK)) or done("bind " . ($! + 0)); listen($listener, 1) or done("listen " . ($! + 0)); my ($port) = unpack_sockaddr_in(getsockname($listener)); my $client = dial("127.0.0.1", $port); syswrite($client, "$arg[0]\n"); accept(my $peer, $listener) or done("accept " . ($! + 0)); my $line = <$peer>; $line = "" unless defined $line; chomp $line; done($line eq $arg[0] ? "connected $arg[0]" : "mismatch") } done("usage");`;

export const NET_CENSUS = String.raw`for f in dev route if_inet6; do printf "== %s\n" "$f"; cat "/proc/net/$f" 2>/dev/null || printf "absent\n"; done`;

export const EGRESS_PASS = "egress=no-route census=lo-only egress_positive=host+loopback+listener egress_capability=refused";

export type NetProbe = { readonly kind: "connected" } | { readonly kind: "errno"; readonly errno: number } | { readonly kind: "other"; readonly text: string };

export function classifyNetProbe(output: string, nonce: string): NetProbe {
  if (output === `connected ${nonce}\n`) return { kind: "connected" };
  const failed = /^errno ([1-9][0-9]{0,2})\n$/.exec(output);
  return failed ? { kind: "errno", errno: Number(failed[1]) } : { kind: "other", text: output.slice(0, 200) };
}

/** The only sandbox outcome that counts as denied egress: no route at all. */
export function isNoRoute(probe: NetProbe): boolean {
  return probe.kind === "errno" && probe.errno === constants.errno.ENETUNREACH;
}

export type NetCensus = {
  readonly devices: readonly string[];
  readonly routes: readonly { readonly iface: string; readonly destination: string }[];
  readonly inet6: readonly string[] | "absent";
};

export function parseNetCensus(text: string): NetCensus | null {
  const sections = /^== dev\n([\s\S]*?)== route\n([\s\S]*?)== if_inet6\n([\s\S]*)$/.exec(text);
  if (!sections) return null;
  const dev = sections[1];
  const route = sections[2];
  const inet6 = sections[3];
  if (dev === undefined || route === undefined || inet6 === undefined) return null;
  const devLines = dev.split("\n").filter(Boolean);
  const devHead1 = devLines[0];
  const devHead2 = devLines[1];
  if (devLines.length < 2 || !devHead1 || !devHead2 || !devHead1.startsWith("Inter-|") || !devHead2.startsWith(" face |")) return null;
  const devices: string[] = [];
  for (const line of devLines.slice(2)) {
    const name = /^\s*([^\s:]+):/.exec(line)?.[1];
    if (!name) return null;
    devices.push(name);
  }
  const routeLines = route.split("\n").filter(Boolean);
  const routeHead = routeLines[0];
  if (!routeHead || !routeHead.startsWith("Iface")) return null;
  const routes: { iface: string; destination: string }[] = [];
  for (const line of routeLines.slice(1)) {
    const fields = line.trim().split(/\s+/);
    if (fields.length < 8) return null;
    const iface = fields[0];
    const destination = fields[1];
    if (!iface || !destination) return null;
    routes.push({ iface, destination });
  }
  if (inet6 === "absent\n") return { devices, routes, inet6: "absent" };
  const inet6Devices: string[] = [];
  for (const line of inet6.split("\n").filter(Boolean)) {
    const fields = line.trim().split(/\s+/);
    if (fields.length !== 6) return null;
    const iface = fields[5];
    if (!iface) return null;
    inet6Devices.push(iface);
  }
  return { devices, routes, inet6: inet6Devices };
}

export function loopbackOnly(census: NetCensus): boolean {
  return census.devices.includes("lo")
    && census.devices.every(name => name === "lo")
    && census.routes.every(route => route.iface === "lo")
    && (census.inet6 === "absent" || census.inet6.every(name => name === "lo"));
}

export function hasExternalRoute(census: NetCensus): boolean {
  return census.devices.some(name => name !== "lo") && census.routes.some(route => route.iface !== "lo" && route.destination === "00000000");
}

type NetTarget = {
  readonly name: string;
  readonly ip: string;
  readonly port: number;
  readonly listened: boolean;
};

function sha256File(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

async function waitFor(predicate: () => boolean, timeoutMs: number): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start >= timeoutMs) {
      throw new Error(`Timed out waiting for condition after ${timeoutMs}ms`);
    }
    const { promise, resolve } = Promise.withResolvers<void>();
    const timer = setTimeout(resolve, 50);
    await promise;
    clearTimeout(timer);
  }
}

async function startNonceListener(): Promise<{
  readonly port: number;
  readonly lines: readonly string[];
  readonly accepted: () => number;
  readonly close: () => Promise<void>;
}> {
  let acceptedCount = 0;
  const lines: string[] = [];
  const sockets = new Set<Socket>();
  const server = createServer(socket => {
    acceptedCount++;
    sockets.add(socket);
    socket.on("error", () => { });
    let buffer = "";
    let destroyed = false;
    const timeout = setTimeout(() => {
      if (!destroyed) {
        destroyed = true;
        socket.destroy();
      }
    }, 5_000);
    const cleanup = () => {
      clearTimeout(timeout);
      destroyed = true;
      socket.destroy();
    };
    socket.setEncoding("latin1");
    socket.on("data", (chunk: string) => {
      if (destroyed) return;
      buffer += chunk;
      const newline = buffer.indexOf("\n");
      if (newline >= 0) {
        lines.push(buffer.slice(0, newline));
        cleanup();
      } else if (Buffer.byteLength(buffer) >= 256) {
        cleanup();
      }
    });
    socket.on("close", () => {
      sockets.delete(socket);
      clearTimeout(timeout);
    });
  });
  server.on("error", () => { });

  const { promise: listenPromise, resolve: listenResolve, reject: listenReject } = Promise.withResolvers<void>();
  server.listen(0, "0.0.0.0", () => listenResolve());
  server.once("error", listenReject);
  await listenPromise;

  const addr = server.address();
  if (!addr || typeof addr !== "object" || typeof addr.port !== "number") {
    throw new Error("Failed to determine listener address");
  }
  const port = addr.port;

  const close = async (): Promise<void> => {
    for (const s of sockets) s.destroy();
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    server.close(err => (err ? reject(err) : resolve()));
    await promise;
  };

  return {
    port,
    lines,
    accepted: () => acceptedCount,
    close,
  };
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
  probeMissingSandbox();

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
    const url = new URL(endpoint);
    const port = Number(url.port || "443");

    for (const binaryPath of ["/usr/bin/perl", "/bin/sh", "/bin/cat"]) {
      const sandboxTarget = realpathSync(join(SANDBOX_ROOTFS, binaryPath));
      if (!sandboxTarget.startsWith(`${SANDBOX_ROOTFS}/`)) {
        throw new Error(`Sandbox binary ${binaryPath} resolved outside sandbox rootfs: ${sandboxTarget}`);
      }
      const hostTarget = realpathSync(binaryPath);
      if (sha256File(sandboxTarget) !== sha256File(hostTarget)) {
        throw new Error(`Sandbox binary ${binaryPath} hash mismatch with host binary ${hostTarget}`);
      }
    }

    const lookupResults = await lookup(url.hostname, { all: true, family: 4 });
    const internet = lookupResults[0]?.address;
    if (!internet) {
      throw new Error(`Failed to resolve IPv4 address for ${url.hostname}`);
    }

    const interfaces = networkInterfaces();
    const parentAddresses: string[] = [];
    for (const iface of Object.values(interfaces)) {
      if (!iface) continue;
      for (const info of iface) {
        if (!info.internal && info.family === "IPv4") {
          parentAddresses.push(info.address);
      }
      }
    }
    if (parentAddresses.length === 0) {
      throw new Error("No non-internal IPv4 parent addresses found");
    }

    const listener = await startNonceListener();
    try {
      const targets: NetTarget[] = [
        { name: "internet", ip: internet, port, listened: false },
        { name: "metadata", ip: "169.254.169.254", port: 80, listened: false },
        ...parentAddresses.map((ip, idx) => ({
          name: `parent-${idx}`,
          ip,
          port: listener.port,
          listened: true,
        })),
      ];
      const parentLoopback: NetTarget = {
        name: "parent-loopback",
        ip: "127.0.0.1",
        port: listener.port,
        listened: true,
      };

      // P1: Parent census
      const hostCensusResult = runHost("/bin/sh", ["-c", NET_CENSUS]);
      requireSuccess(hostCensusResult, "host census");
      const hostCensus = parseNetCensus(hostCensusResult.stdout.toString("latin1"));
      if (!hostCensus || !hasExternalRoute(hostCensus) || loopbackOnly(hostCensus)) {
        throw new Error("Host network census failed: expected external route and not loopbackOnly");
      }

      // Identity checks
      requireSuccess(
        runHost("/usr/bin/curl", [
          "--silent",
          "--show-error",
          "--fail",
          "--max-time",
          "10",
          "--output",
          "/dev/null",
          "--resolve",
          `${url.hostname}:${port}:${internet}`,
          endpoint,
        ]),
        "endpoint identity check",
      );
      requireSuccess(
        runHost("/usr/bin/curl", [
          "--silent",
          "--show-error",
          "--fail",
          "--max-time",
          "10",
          "--output",
          "/dev/null",
          "-H",
          "Metadata-Flavor: Google",
          "http://169.254.169.254/computeMetadata/v1/",
        ]),
        "metadata identity check",
      );

      // P2 to P4: Parent probes
      for (const target of [...targets, parentLoopback]) {
        const nonce = randomBytes(16).toString("hex");
        const probeRes = runHost("/usr/bin/perl", ["-e", NET_PROBE, "connect", target.ip, String(target.port), nonce]);
        requireSuccess(probeRes, `host probe ${target.name}`);
        const probe = classifyNetProbe(probeRes.stdout.toString("latin1"), nonce);
        if (probe.kind !== "connected") {
          throw new Error(`Host probe ${target.name} expected connected, got ${probe.kind === "errno" ? `errno ${probe.errno}` : probe.text}`);
        }
        if (target.listened) {
          await waitFor(() => listener.lines.includes(nonce), 5_000);
        }
      }

      // P5: Sandbox loopback control
      const loopbackNonce = randomBytes(16).toString("hex");
      const p5 = await probeChild(profile, "sandbox loopback control", ["/usr/bin/perl", "-e", NET_PROBE, "loopback", loopbackNonce], track);
      if (p5.status !== 0 || classifyNetProbe(p5.body.toString("latin1"), loopbackNonce).kind !== "connected") {
        throw new Error(`Sandbox loopback control failed: status=${p5.status} body=${p5.body.toString("latin1")}`);
      }

      // N1: Sandbox network census
      const n1 = await probeChild(profile, "sandbox network census", ["/bin/sh", "-c", NET_CENSUS], track);
      if (n1.status !== 0) {
        throw new Error(`Sandbox network census probe failed with status ${n1.status}`);
      }
      const sandboxCensus = parseNetCensus(n1.body.toString("latin1"));
      if (!sandboxCensus || !loopbackOnly(sandboxCensus)) {
        throw new Error("Sandbox network census failed: expected loopbackOnly");
      }

      // N2 to N5: Sandbox probes
      const before = listener.accepted();

      for (const target of targets) {
        const nonce = randomBytes(16).toString("hex");
        const res = await probeChild(
          profile,
          `sandbox probe ${target.name}`,
          ["/usr/bin/perl", "-e", NET_PROBE, "connect", target.ip, String(target.port), nonce],
          track,
        );
        if (res.status !== 0) {
          throw new Error(`Sandbox probe ${target.name} exited with status ${res.status}`);
        }
        const probe = classifyNetProbe(res.body.toString("latin1"), nonce);
        if (!isNoRoute(probe)) {
          throw new Error(`Sandbox probe ${target.name} expected no route (ENETUNREACH), got: ${probe.kind === "errno" ? `errno ${probe.errno}` : probe.kind === "connected" ? "connected" : probe.text}`);
        }
      }

      const n5Nonce = randomBytes(16).toString("hex");
      const n5 = await probeChild(
        profile,
        "sandbox probe parent loopback",
        ["/usr/bin/perl", "-e", NET_PROBE, "connect", parentLoopback.ip, String(parentLoopback.port), n5Nonce],
        track,
      );
      if (n5.status !== 0) {
        throw new Error(`Sandbox probe parent loopback exited with status ${n5.status}`);
      }
      const n5Probe = classifyNetProbe(n5.body.toString("latin1"), n5Nonce);
      if (n5Probe.kind !== "errno" || n5Probe.errno !== constants.errno.ECONNREFUSED) {
        throw new Error(`Sandbox probe parent loopback expected ECONNREFUSED (${constants.errno.ECONNREFUSED}), got: ${n5Probe.kind === "errno" ? `errno ${n5Probe.errno}` : n5Probe.kind === "connected" ? "connected" : n5Probe.text}`);
      }

      const { promise: waitPromise, resolve: waitResolve } = Promise.withResolvers<void>();
      setTimeout(waitResolve, 1_000);
      await waitPromise;

      if (listener.accepted() !== before) {
        throw new Error(`Listener connection count changed during sandbox probes: before=${before}, after=${listener.accepted()}`);
      }

      // T1: --allow-egress refusal tripwire
      const attempt = await runSession(exposureNetworkSession(["/usr/bin/true"], 60_000));
      track(attempt.readyAttempts);
      if (!attempt.error?.message.startsWith("Sandbox start failed: ") || attempt.stdout.length !== 0) {
        const detail = attempt.error ? `error=${attempt.error.message}` : `status=${attempt.status} stdout=${tail(attempt.stdout)} stderr=${tail(attempt.stderr)}`;
        throw new Error(`--allow-egress was not refused for this parent (${detail}); re-plan the network positive`);
      }
      const postAttemptCheck = spawnSync(SANDBOX_LAUNCHER, ["exec", attempt.name, "--", "/usr/bin/true"], {
        timeout: 15_000,
        env: SANDBOX_LAUNCHER_ENV,
      });
      if (!postAttemptCheck.error && postAttemptCheck.status === 0) {
        throw new Error(`Expected exec into refused sandbox ${attempt.name} to fail, but it succeeded`);
      }
    } finally {
      await listener.close();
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
): Promise<{ status: number; body: Buffer; trailers: Readonly<Record<string, unknown>> }> {
  const session = connect(`http://127.0.0.1:${port}`);
  session.on("error", () => { });
  const stream = session.request({ ":method": "POST", ":path": path, ...headers });
  let status = 0;
  stream.on("response", response => { status = Number(response[":status"]); });
  let trailers: Readonly<Record<string, unknown>> = {};
  stream.on("trailers", received => { trailers = { ...received }; });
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
    return { status, body: responseBody, trailers };
  } finally {
    session.close();
  }
}
