import { describe, expect, test } from "bun:test";

/** Each entry point must load first in its own process; warm module caches hide this cycle. */
describe("studio journal module initialization", () => {
  for (const moduleName of ["controller-core", "work-index", "after-act"]) {
    test(`${moduleName} imports as the first Studio module`, async () => {
      const moduleUrl = new URL(`../../src/hosted/studio/${moduleName}.ts`, import.meta.url).href;
      const child = Bun.spawn([process.execPath, "-e", `await import(${JSON.stringify(moduleUrl)})`], { stdout: "pipe", stderr: "pipe" });
      const [exit, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
      expect({ exit, stderr }).toEqual({ exit: 0, stderr: "" });
    });
  }
});
