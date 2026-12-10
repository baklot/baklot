import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";

const repository = resolve(import.meta.dir, "../../../..");

test("delivery can start before its archive tools are available", () => {
  const script = `
    import { mock } from "bun:test";
    for (const path of ["./packages/assembly/src/otio/archive.ts", "./packages/assembly/src/program/archive.ts"]) {
      mock.module(path, () => { throw new Error("archive tools are unavailable"); });
    }
    // The dependency failures must be installed before loading the consumer.
    await import("./packages/pipeline/src/hosted/studio/delivery/package.ts");
    console.log("delivery loaded");
  `;
  const result = spawnSync(process.execPath, ["-e", script], { cwd: repository, encoding: "utf8" });
  expect(result.stderr).toBe("");
  expect(result.status).toBe(0);
  expect(result.stdout.trim()).toBe("delivery loaded");
});
