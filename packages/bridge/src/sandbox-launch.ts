import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { randomBytes } from "node:crypto";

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
 /** Constant launcher environment, never inherited from the parent. */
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

export const SANDBOX_LAUNCHER_ENV = Object.freeze({ PATH: "/usr/bin:/bin" });
export const DECODER_TIMEOUT_MS = 600_000;
export const REVIEW_MEDIA_TIMEOUT_MS = 1_800_000;
export const TRANSCRIBE_TIMEOUT_MS = 540_000;
export const ASSEMBLY_TIMEOUT_MS = 1_800_000;
export const PARENT_ROOT_MARKER = "parent-root";

export interface SandboxSession {
 readonly name: string;
 readonly nonce: string;
 readonly start: SandboxLaunch;
 readonly ready: SandboxLaunch;
 readonly exec: SandboxLaunch;
 readonly remove: SandboxLaunch;
}
/**
 * A successful force-delete or the launcher's missing-sandbox line for this
 * name means the named sandbox is gone. All other launcher outcomes fail.
 */
export function requireSandboxDeleted(
 name: string,
 result: { readonly code: number | null; readonly signal: NodeJS.Signals | null; readonly stderr: Buffer | null; readonly error?: Error },
 description = "Sandbox removal",
): "deleted" | "already absent" {
 const { code, signal, stderr, error } = result;
 const message = stderr?.toString("utf8") ?? "";
 if (!error && signal === null && code === 0) return "deleted";
 const missing = `Error: sandbox not found: sandbox ${name} is not running`;
 if (!error && signal === null && code === 1 && message.split(/\r\n|\r|\n/).some(line => line.trim() === missing)) {
  return "already absent";
 }
 throw new Error(`${description} failed: code=${code} signal=${signal ?? "none"} error=${error?.message ?? "none"} ${message}`.trim());
}


export function assertConfined(args: readonly string[]): void {
 if (["--allow-egress", "--mount", "--import-tar", "--export-tar", "--sync-tar"].some(flag => args.includes(flag))) throw new Error("Confined sandbox launch refused an egress or host mount flag");
 const root = args.indexOf("--rootfs");
 if (root < 0 || args[root + 1] !== SANDBOX_ROOTFS || !args.includes("--detach")) throw new Error("Confined sandbox launch is missing the isolated detached rootfs");
}

function session(profile: SandboxProfile | "exposure", child: readonly string[], options: { readonly timeoutMs: number; readonly writeOverlay?: boolean; readonly exposure?: "file" | "network" }): SandboxSession {
 if (!child.length || child.some(part => !part.length) || !Number.isSafeInteger(options.timeoutMs) || options.timeoutMs < 1) throw new Error("Sandbox command refused");
 const name = `backlot-${profile}-${randomBytes(12).toString("hex")}`;
 const nonce = randomBytes(16).toString("hex");
 const startArgs = ["run", name];
 if (options.exposure !== "file") startArgs.push("--rootfs", SANDBOX_ROOTFS);
 if (options.writeOverlay) startArgs.push("--write");
 if (options.exposure === "network") startArgs.push("--allow-egress");
 startArgs.push("--detach", "--", "/usr/bin/sleep", String(Math.ceil(options.timeoutMs / 1000) + 60));
 if (!options.exposure) assertConfined(startArgs);
 const marker = options.exposure === "file" ? 'printf %s "$1"' : 'if [ -e /sandbox-root ]; then printf parent-root; else printf %s "$1"; fi';
 const readyArgs = ["exec", name, "--", "/bin/sh", "-c", marker, "sh", nonce];
 const entries = profile === "exposure" ? (options.exposure === "network" ? [PATH_ENV] : []) : sandboxChildEnv(profile);
 const execArgs = ["exec", name, ...assertAllowlisted(entries).flatMap(entry => ["--env", entry]), "--", ...child];
 const wrap = (args: string[]): SandboxLaunch => ({ command: SANDBOX_LAUNCHER, args, env: SANDBOX_LAUNCHER_ENV });
 return { name, nonce, start: wrap(startArgs), ready: wrap(readyArgs), exec: wrap(execArgs), remove: wrap(["delete", "--force", name]) };
}

export function confinedSandboxSession(profile: SandboxProfile, child: readonly string[], options: { readonly timeoutMs: number; readonly writeOverlay?: boolean }): SandboxSession {
 return session(profile, child, options);
}

export function exposureFileSession(child: readonly string[], timeoutMs: number): SandboxSession {
 return session("exposure", child, { timeoutMs, exposure: "file" });
}

export function exposureNetworkSession(child: readonly string[], timeoutMs: number): SandboxSession {
 return session("exposure", child, { timeoutMs, exposure: "network" });
}

export function deployedLauncherRefusal(): string | null {
 if (!existsSync(SANDBOX_LAUNCHER)) return "REFUSED host-only execution is not deployed confinement proof";
 for (const [command, flags] of [["run", ["--rootfs", "--detach", "--write", "--allow-egress"]], ["exec", ["--env"]], ["delete", ["--force"]]] as const) {
  const help = spawnSync(SANDBOX_LAUNCHER, [command, "--help"], { timeout: 15_000, encoding: "utf8", env: SANDBOX_LAUNCHER_ENV });
  const text = `${help.stdout ?? ""}\n${help.stderr ?? ""}`;
  if (help.error || flags.some(flag => !text.includes(flag))) return "REFUSED sandbox launcher does not expose confinement flags; host-only fake is not deployed proof";
 }
 return null;
}
