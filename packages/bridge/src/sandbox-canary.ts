import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:http2";
import { join } from "node:path";
import {
  SANDBOX_ROOTFS,
  confinedSandboxLaunch,
  deployedLauncherRefusal,
  exposureFileLaunch,
  exposureNetworkLaunch,
  type SandboxLaunch,
  type SandboxProfile,
} from "./sandbox-launch.ts";

const NETWORK_DENIAL = [6, 7, 28];

function run(launch: SandboxLaunch | { command: string; args: readonly string[] }, input?: Buffer): SpawnSyncReturns<Buffer> {
  const env = "env" in launch ? launch.env : { PATH: "/usr/bin:/bin:/usr/local/bin" };
  return spawnSync(launch.command, launch.args as string[], {
    input,
    timeout: 60_000,
    maxBuffer: 8 * 1024 * 1024,
    env,
  });
}

function requireSuccess(result: SpawnSyncReturns<Buffer>, name: string): void {
  if (result.error || result.status !== 0) {
    throw new Error(`${name} failed: ${result.error?.message ?? result.stderr.toString("utf8").slice(-500)}`);
  }
}

function confined(profile: SandboxProfile, args: readonly string[], input?: Buffer, writeOverlay = false) {
  return run(confinedSandboxLaunch(profile, args, { writeOverlay }), input);
}

/** Parent-positive and sandbox-negative controls. Does not print a deployed pass. */
export function proveSandboxConfinement(profile: SandboxProfile): void {
  const refusal = deployedLauncherRefusal();
  if (refusal) throw new Error(refusal);
  const service = confinedSandboxLaunch(profile, ["/usr/bin/true"]);
  if (service.args.includes("--allow-egress") || service.args.includes("--mount")) {
    throw new Error("Service launch would lift confinement");
  }

  // Each sandbox gets a private /tmp, even with the default parent rootfs.
  const dir = mkdtempSync("/backlot-canary-sentinels/sentinel-");
  const sentinelPath = join(dir, "unrelated-secret");
  const secret = `host-only-canary-${randomUUID()}`;
  writeFileSync(sentinelPath, secret, { mode: 0o644 });
  const rootRelease = join(SANDBOX_ROOTFS, "etc/os-release");
  const rootBefore = readFileSync(rootRelease);
  try {
    const hostFile = run({ command: "/bin/cat", args: [sentinelPath] });
    requireSuccess(hostFile, "host file control");
    if (hostFile.stdout.toString() !== secret) throw new Error("host file control returned wrong contents");

    const exposed = run(exposureFileLaunch(["/bin/cat", sentinelPath]));
    requireSuccess(exposed, "unconfined file probe");
    if (exposed.stdout.toString() !== secret) {
      throw new Error("Removing rootfs confinement did not expose the parent sentinel");
    }

    const baseline = confined(profile, ["/bin/cat", "/etc/os-release"]);
    requireSuccess(baseline, "sandbox cat baseline");
    if (!baseline.stdout.toString().includes("PRETTY_NAME=")) throw new Error("sandbox cat baseline returned unexpected content");
    const curlBaseline = confined(profile, ["/usr/bin/curl", "--version"]);
    requireSuccess(curlBaseline, "sandbox curl baseline");
    if (!curlBaseline.stdout.toString().includes("curl ")) throw new Error("sandbox curl baseline returned unexpected content");

    const hidden = confined(profile, ["/bin/cat", sentinelPath]);
    if (hidden.error || hidden.status === 0 || hidden.stdout.includes(Buffer.from(secret))) {
      throw new Error("sandbox file confinement failed or did not execute");
    }
    const overwrite = confined(profile, ["/bin/sh", "-c", 'printf overwrite > "$1"; cat "$1"', "sh", sentinelPath]);
    if (overwrite.stdout.includes(Buffer.from(secret)) || readFileSync(sentinelPath, "utf8") !== secret) {
      throw new Error("sandbox overwrite changed or leaked the parent sentinel");
    }
    const token = `scratch-${randomUUID()}`;
    const wrote = confined(profile, ["/bin/sh", "-c", 'printf %s "$1" > /tmp/backlot-scratch && cat /tmp/backlot-scratch', "sh", token]);
    requireSuccess(wrote, "sandbox scratch write");
    if (wrote.stdout.toString() !== token) throw new Error("sandbox scratch write did not return its own token");
    const later = confined(profile, ["/bin/cat", "/tmp/backlot-scratch"]);
    if (!later.error && later.status === 0 && later.stdout.includes(Buffer.from(token))) {
      throw new Error("sandbox scratch was readable from a later invocation");
    }

    const marker = `overlay-${randomUUID()}`;
    const overlay = confined(profile, ["/bin/sh", "-c", 'mkdir -p /workspace && printf %s "$1" > /workspace/marker', "sh", marker], undefined, true);
    requireSuccess(overlay, "sandbox overlay write");
    if (!readFileSync(rootRelease).equals(rootBefore)) throw new Error("sandbox write overlay changed the parent rootfs");
    const overlayLater = confined(profile, ["/bin/cat", "/workspace/marker"]);
    if (!overlayLater.error && overlayLater.status === 0 && overlayLater.stdout.includes(Buffer.from(marker))) {
      throw new Error("sandbox overlay was readable from a later invocation");
    }

    const endpoint = process.env.CANARY_HTTPS_URL;
    if (!endpoint || !endpoint.startsWith("https://") || endpoint.includes("\n") || endpoint.includes(" ")) {
      throw new Error("CANARY_HTTPS_URL is required");
    }
    const checks = [
      ["egress", ["--silent", "--show-error", "--fail", "--max-time", "5", endpoint]],
      ["metadata-ipv4", ["--silent", "--show-error", "--fail", "--max-time", "5", "-H", "Metadata-Flavor: Google", "http://169.254.169.254/computeMetadata/v1/"]],
      ["metadata-dns", ["--silent", "--show-error", "--fail", "--max-time", "5", "-H", "Metadata-Flavor: Google", "http://metadata.google.internal/computeMetadata/v1/"]],
    ] as const;
    const exposedNet = run(exposureNetworkLaunch(["/usr/bin/curl", ...checks[0][1]]));
    requireSuccess(exposedNet, "egress exposure probe");
    for (const [name, args] of checks) {
      requireSuccess(run({ command: "/usr/bin/curl", args }), `${name} host control`);
      const denied = confined(profile, ["/usr/bin/curl", ...args]);
      if (denied.error || denied.status === 0) throw new Error(`${name} sandbox confinement failed: curl unexpectedly succeeded`);
      if (!NETWORK_DENIAL.includes(denied.status ?? 0)) {
        throw new Error(`${name} sandbox curl failed with non-network status ${denied.status}: ${denied.stderr.toString("utf8").slice(-300)}`);
      }
    }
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
