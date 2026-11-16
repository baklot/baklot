import { describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import { ASSEMBLY_METADATA_LIMIT, DECODER_METADATA_LIMIT, SANDBOX_LAUNCHER, SANDBOX_LAUNCHER_ENV, SANDBOX_ROOTFS, assertConfined, confinedSandboxSession, deployedLauncherRefusal, exposureFileSession, exposureNetworkSession, requireSandboxDeleted, sandboxChildEnv } from "../src/sandbox-launch.ts";
import canary from "./fixtures/sandbox-delete-canary.json";

describe("sandbox session arguments (not deployed confinement proof)", () => {
 it("binds unique detached sessions to the isolated root and a credential-free environment", () => {
  for (const profile of ["decoder", "assembler"] as const) {
   const session = confinedSandboxSession(profile, ["/usr/local/bin/bun", "run", "worker.ts"], { timeoutMs: 600_000 });
   expect(session.name).toMatch(new RegExp(`^backlot-${profile}-[0-9a-f]{24}$`));
   expect(session.nonce).toMatch(/^[0-9a-f]{32}$/);
   expect(session.start.args).toEqual(["run", session.name, "--rootfs", SANDBOX_ROOTFS, "--detach", "--", "/usr/bin/sleep", "660"]);
   expect(session.start.args).not.toContain("--allow-egress");
   expect(session.start.args).not.toContain("--mount");
   for (const launch of [session.start, session.ready, session.exec, session.remove]) {
    expect(launch.command).toBe(SANDBOX_LAUNCHER);
    expect(launch.env).toEqual(SANDBOX_LAUNCHER_ENV);
   }
   expect(session.exec.args.join("\n")).not.toMatch(/SECRET|TOKEN|CREDENTIAL|PASSWORD|API_KEY/i);
   expect(sandboxChildEnv(profile)).toContain("HOME=/tmp");
   expect(session.remove.args).toEqual(["delete", "--force", session.name]);
  }
  const a = confinedSandboxSession("assembler", ["/usr/bin/true"], { timeoutMs: 1_800_000, writeOverlay: true });
  const b = confinedSandboxSession("assembler", ["/usr/bin/true"], { timeoutMs: 1_800_000, writeOverlay: true });
  expect(a.name).not.toBe(b.name);
  expect(a.start.args).toContain("--write");
  expect(a.start.args.at(-1)).toBe("1860");
  expect(a.exec.args).not.toContain("--write");
  expect(a.exec.args).toContain("BACKLOT_BROWSER_EXECUTABLE=/usr/local/bin/chrome-headless-shell");
 });
 it("rejects a missing root or an exposure flag and reserves exposure sessions for controls", () => {
  const session = confinedSandboxSession("decoder", ["/usr/bin/true"], { timeoutMs: 60_000 });
  expect(() => assertConfined(session.start.args.filter(x => x !== "--rootfs"))).toThrow();
  expect(() => assertConfined([...session.start.args, "--allow-egress"])).toThrow();
  expect(() => assertConfined([...session.start.args, "--mount"])).toThrow();
  expect(exposureFileSession(["/bin/cat", "/sentinel"], 60_000).start.args).not.toContain("--rootfs");
  expect(exposureNetworkSession(["/usr/bin/curl", "https://example.com"], 60_000).start.args).toContain("--allow-egress");
  if (!existsSync(SANDBOX_LAUNCHER)) expect(deployedLauncherRefusal()).toContain("REFUSED");
  expect(DECODER_METADATA_LIMIT).toBe(4096);
  expect(ASSEMBLY_METADATA_LIMIT).toBe(16_384);
 });
});

describe("sandbox delete result", () => {
 const name = "backlot-missing-7a8ea33877f0d209fcc49f12";
 const logged = canary.line.split("error=none ")[1]!;
 const missing = { code: 1, signal: null, stderr: Buffer.from(`${logged}\n`) };

 it("accepts exit zero and the exact deployed missing-sandbox response", () => {
  expect(requireSandboxDeleted(name, { code: 0, signal: null, stderr: Buffer.alloc(0) })).toBe("deleted");
  expect(requireSandboxDeleted(name, missing)).toBe("already absent");
  expect(requireSandboxDeleted(name, { ...missing, stderr: Buffer.from(logged) })).toBe("already absent");
  expect(requireSandboxDeleted(name, { ...missing, stderr: Buffer.from(`${logged}\r\n`) })).toBe("already absent");
 });
 it("accepts the recorded sentence as a trimmed whole line in launcher output", () => {
  for (const output of [logged, `  ${logged} \t`, `warning\n${logged}\nmore output`, `\r\n \t${logged}\r\n`]) {
   expect(requireSandboxDeleted(name, { ...missing, stderr: Buffer.from(output) })).toBe("already absent");
  }
 });
 it("rejects other exit codes, errors, signals, and messages", () => {
  for (const result of [
   { ...missing, code: 2 },
   { ...missing, stderr: Buffer.from("permission denied\n") },
   { ...missing, stderr: Buffer.from(`${logged.replace(name, "another-sandbox")}\n`) },
   { ...missing, stderr: Buffer.from(`prefix ${logged}\n`) },
   { ...missing, stderr: Buffer.from(`resource not found: ${name}\n`) },
   { ...missing, stderr: Buffer.from("sandbox is not running\n") },
   { ...missing, signal: "SIGKILL" as const },
   { ...missing, error: new Error("launcher timed out") },
   { ...missing, code: 0, error: new Error("launcher failed") },
  ]) {
   expect(() => requireSandboxDeleted(name, result)).toThrow();
  }
  expect(() => requireSandboxDeleted(name, { ...missing, code: 2 })).toThrow(`code=2 signal=none error=none ${logged}`);
  expect(() => requireSandboxDeleted(name, { ...missing, stderr: Buffer.from("permission denied\n") })).toThrow("code=1 signal=none error=none permission denied");
 });
});
