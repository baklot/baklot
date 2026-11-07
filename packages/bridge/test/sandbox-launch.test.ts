import { describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import {
  ASSEMBLY_METADATA_LIMIT,
  DECODER_METADATA_LIMIT,
  SANDBOX_LAUNCHER,
  SANDBOX_ROOTFS,
  confinedSandboxLaunch,
  deployedLauncherRefusal,
  exposureFileLaunch,
  exposureNetworkLaunch,
  sandboxChildEnv,
} from "../src/sandbox-launch.ts";

describe("sandbox launch arguments (not deployed confinement proof)", () => {
  it("keeps service children on the isolated rootfs without egress, mounts, or credentials", () => {
    for (const profile of ["decoder", "assembler"] as const) {
      const launch = confinedSandboxLaunch(profile, ["/usr/local/bin/bun", "run", "worker.ts"]);
      expect(launch.command).toBe(SANDBOX_LAUNCHER);
      expect(launch.env).toEqual({});
      expect(launch.args).toContain("--rootfs");
      expect(launch.args).toContain(SANDBOX_ROOTFS);
      expect(launch.args).not.toContain("--allow-egress");
      expect(launch.args).not.toContain("--mount");
      expect(launch.args.join("\n")).not.toMatch(/SECRET|TOKEN|CREDENTIAL|PASSWORD|API_KEY/i);
      expect(sandboxChildEnv(profile).some(entry => entry.startsWith("HOME=/tmp"))).toBe(true);
    }
    const assembler = confinedSandboxLaunch("assembler", ["/usr/bin/true"], { writeOverlay: true });
    expect(assembler.args).toContain("--write");
    expect(assembler.args).toContain("BACKLOT_BROWSER_EXECUTABLE=/usr/local/bin/chrome-headless-shell");
    expect(confinedSandboxLaunch("decoder", ["/usr/bin/true"]).args.join(" ")).not.toContain("BACKLOT_BROWSER_EXECUTABLE");
  });

  it("keeps exposure probes out of the service launch and refuses a host-only launcher", () => {
    expect(exposureFileLaunch(["/bin/cat", "/tmp/sentinel"]).args).not.toContain("--rootfs");
    expect(exposureNetworkLaunch(["/usr/bin/curl", "https://example.com"]).args).toContain("--allow-egress");
    const refusal = deployedLauncherRefusal();
    expect(refusal).toBe(existsSync(SANDBOX_LAUNCHER) ? null : "REFUSED host-only execution is not deployed confinement proof");
    expect(DECODER_METADATA_LIMIT).toBe(4096);
    expect(ASSEMBLY_METADATA_LIMIT).toBe(16_384);
  });
});
