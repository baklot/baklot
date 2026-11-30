import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";

/**
 * The proof worker may bind the interpreter a declared python3 starts (tool-command.ts `StudioToolOptions`). No deployed composition may:
 * the option is defined only by the shared command runner (the worker's executor forwards the options it is given), no deployed file
 * passes it, and no environment variable names an interpreter.
 */
const ROOT = resolve(import.meta.dir, "../../..");
const DEPLOYED = ["packages/bridge/render-worker", "packages/bridge/src", "apps/studio/server", "apps/studio/web", "packages/pipeline/src", "packages/core/src"];
const PLUMBING = ["packages/bridge/src/tool-command.ts"];

function sources(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return entry.name === "node_modules" || entry.name === "dist" ? [] : sources(path);
    return /\.(ts|tsx)$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [path] : [];
  });
}

test("only the shared command runner mentions the interpreter binding (the worker's executor forwards its options untouched), and no deployed file passes it", () => {
  const named: string[] = [];
  for (const base of DEPLOYED) {
    for (const file of sources(join(ROOT, base))) {
      const name = relative(ROOT, file);
      if (readFileSync(file, "utf8").includes("pythonInterpreter")) named.push(name);
    }
  }
  expect(named.sort()).toEqual([...PLUMBING].sort());
  // The deployed worker entry builds its executor with no options.
  expect(readFileSync(join(ROOT, "packages/bridge/render-worker/worker.ts"), "utf8")).toContain("executeRenderJob(job, process.stdin)");
});

test("no environment variable names an interpreter for the shared launcher", () => {
  for (const base of [...DEPLOYED, "apps/studio/proof"]) {
    for (const file of sources(join(ROOT, base))) expect(readFileSync(file, "utf8")).not.toContain("BACKLOT_LOCAL_PYTHON");
  }
});

test("the proof worker entry is the only file under apps/studio that passes the binding to an executor", () => {
  const passing = sources(join(ROOT, "apps/studio")).filter((file) => /pythonInterpreter\??\s*:/.test(readFileSync(file, "utf8"))).map((file) => relative(ROOT, file));
  expect(passing.sort()).toEqual(["apps/studio/proof/fixtures/mechanical-fix.ts", "apps/studio/proof/fixtures/place-the-mark.ts", "apps/studio/proof/fixtures/render-worker-local.ts"].sort());
});
