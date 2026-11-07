import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";

/** Cloud Run injects this binary only when sandboxLauncher is enabled. */
export const SANDBOX_LAUNCHER = "/usr/local/gcp/bin/sandbox";
/** Image copy the parent can read. The sandbox root is this tree, not the parent root. */
export const SANDBOX_ROOTFS = "/sandbox-root";
export const DECODER_METADATA_LIMIT = 4096;
export const ASSEMBLY_METADATA_LIMIT = 16_384;

const PATH_ENV = "PATH=/usr/local/bin:/usr/bin:/bin";
const SHARED_ENV = [
 PATH_ENV,
 "HOME=/tmp",
 "TMPDIR=/tmp",
 "LANG=C.UTF-8",
 "NODE_ENV=production",
 "FFMPEG_PATH=/usr/bin/ffmpeg",
 "FFPROBE_PATH=/usr/bin/ffprobe",
] as const;
const ASSEMBLER_ENV = [
 ...SHARED_ENV,
 "BACKLOT_BROWSER_EXECUTABLE=/usr/local/bin/chrome-headless-shell",
] as const;

const ALLOWED_NAMES = new Set([
 "PATH",
 "HOME",
 "TMPDIR",
 "LANG",
 "NODE_ENV",
 "FFMPEG_PATH",
 "FFPROBE_PATH",
 "BACKLOT_BROWSER_EXECUTABLE",
 "BACKLOT_CONTROL_STORE_ROOT",
 "BACKLOT_CONTROLS_DIR",
]);

export type SandboxProfile = "decoder" | "assembler";

export interface SandboxLaunch {
 readonly command: string;
 readonly args: readonly string[];
 /** Launcher process environment. Empty so parent credentials are not inherited. */
 readonly env: Readonly<Record<string, string>>;
}

function assertAllowlisted(entries: readonly string[]): readonly string[] {
 for (const entry of entries) {
  const eq = entry.indexOf("=");
  const name = eq > 0 ? entry.slice(0, eq) : "";
  const value = eq > 0 ? entry.slice(eq + 1) : "";
  if (!ALLOWED_NAMES.has(name) || value.length === 0 || /[\r\n\0]/.test(entry)) {
   throw new Error(`Sandbox environment refused: ${name || "invalid"}`);
  }
 }
 return entries;
}

export function sandboxChildEnv(profile: SandboxProfile): readonly string[] {
 const env: string[] = [...(profile === "assembler" ? ASSEMBLER_ENV : SHARED_ENV)];
 if (process.env.BACKLOT_CONTROL_STORE_ROOT && !/[\r\n\0]/.test(process.env.BACKLOT_CONTROL_STORE_ROOT)) {
  env.push(`BACKLOT_CONTROL_STORE_ROOT=${process.env.BACKLOT_CONTROL_STORE_ROOT}`);
 }
 if (process.env.BACKLOT_CONTROLS_DIR && !/[\r\n\0]/.test(process.env.BACKLOT_CONTROLS_DIR)) {
  env.push(`BACKLOT_CONTROLS_DIR=${process.env.BACKLOT_CONTROLS_DIR}`);
 }
 return assertAllowlisted(env);
}

function assertConfined(args: readonly string[]): readonly string[] {
 if (args.includes("--allow-egress") || args.includes("--mount") || args.includes("--import-tar") || args.includes("--sync-tar")) {
  throw new Error("Confined sandbox launch refused an egress or host mount flag");
 }
 const root = args.indexOf("--rootfs");
 if (root < 0 || args[root + 1] !== SANDBOX_ROOTFS) {
  throw new Error("Confined sandbox launch is missing the isolated rootfs");
 }
 return args;
}

/** Service and canary negative controls. No network, no host mounts, no credentials. */
export function confinedSandboxLaunch(
 profile: SandboxProfile,
 child: readonly string[],
 options: { readonly writeOverlay?: boolean } = {},
): SandboxLaunch {
 if (child.length === 0 || child.some(part => part.length === 0)) throw new Error("Sandbox command refused");
 const args = ["do", "--rootfs", SANDBOX_ROOTFS];
 if (options.writeOverlay) args.push("--write");
 for (const entry of sandboxChildEnv(profile)) args.push("--env", entry);
 args.push("--", ...child);
 return { command: SANDBOX_LAUNCHER, args: assertConfined(args), env: {} };
}

/**
 * Canary-only. Default rootfs is the parent container, so a removed --rootfs
 * confinement must be able to read the parent sentinel. Never use this for a service.
 */
export function exposureFileLaunch(child: readonly string[]): SandboxLaunch {
 if (child.length === 0) throw new Error("Sandbox command refused");
 return { command: SANDBOX_LAUNCHER, args: ["do", "--", ...child], env: { PATH: "/usr/bin:/bin" } };
}

/**
 * Canary-only. Proves a sandbox with egress can reach the selected HTTPS endpoint,
 * so a later denial is not a missing curl or a dead network namespace.
 */
export function exposureNetworkLaunch(child: readonly string[]): SandboxLaunch {
 if (child.length === 0) throw new Error("Sandbox command refused");
 return {
  command: SANDBOX_LAUNCHER,
  args: ["do", "--rootfs", SANDBOX_ROOTFS, "--allow-egress", "--env", PATH_ENV, "--", ...child],
  env: { PATH: "/usr/bin:/bin" },
 };
}

export function deployedLauncherRefusal(): string | null {
 if (!existsSync(SANDBOX_LAUNCHER)) {
  return "REFUSED host-only execution is not deployed confinement proof";
 }
 const help = spawnSync(SANDBOX_LAUNCHER, ["do", "--help"], {
  timeout: 15_000,
  encoding: "utf8",
  env: { PATH: "/usr/bin:/bin" },
 });
 const text = `${help.stdout ?? ""}\n${help.stderr ?? ""}`;
 if (help.error || (!text.includes("--rootfs") || !text.includes("--allow-egress"))) {
  return "REFUSED sandbox launcher does not expose confinement flags; host-only fake is not deployed proof";
 }
 return null;
}
