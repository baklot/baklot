import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";

// Final review finding 8 (and its P1): the drain guard on an ordinary moved-binding finish is a property of the service process, and every place that builds a loop
// runtime from a studio runtime must carry it. This inventory fails when a call of a gate runner in the service's sources does not take its runtime options through
// `studioLoopOptionsOf` (the drain guard of a service and the finished-render reader of an assembly check, both derived from the studio runtime), so a rebuilt runtime that drops the identity cannot go unnoticed. The release refresh (refreshStudioChecks) is never guarded and is not listed.

const ROOT = resolve(import.meta.dir, "../../../..");
const RUNNERS = ["advanceStudio", "runFreeIntentInstruments", "resumeStudioInstrumentGates", "runStudioGate"] as const;
const SOURCES = ["packages/pipeline/src", "apps/studio/server"];
/** The file that defines the runners. */
const DEFINITION = "packages/pipeline/src/hosted/studio/loop.ts";

function filesOf(directory: string): string[] {
  const found: string[] = [];
  for (const name of readdirSync(directory)) {
    const path = join(directory, name);
    if (statSync(path).isDirectory()) found.push(...filesOf(path));
    else if (name.endsWith(".ts") && !name.endsWith(".test.ts")) found.push(path);
  }
  return found;
}

/** The text of a call from its name to the parenthesis that closes it. */
function callText(source: string, start: number): string {
  let depth = 0;
  for (let index = source.indexOf("(", start); index < source.length; index++) {
    const char = source[index];
    if (char === "(") depth++;
    else if (char === ")" && --depth === 0) return source.slice(start, index + 1);
  }
  return source.slice(start);
}

describe("every gate runner call in the service's sources carries the drain guard", () => {
  const calls: { readonly file: string; readonly runner: string; readonly guarded: boolean }[] = [];
  for (const directory of SOURCES) {
    for (const path of filesOf(join(ROOT, directory))) {
      const file = relative(ROOT, path);
      if (file === DEFINITION) continue;
      const source = readFileSync(path, "utf8");
      for (const runner of RUNNERS) {
        for (const match of source.matchAll(new RegExp(`(?<![\\w.])${runner}\\(`, "g"))) {
          const line = source.slice(source.lastIndexOf("\n", match.index) + 1, match.index);
          if (/^\s*(\/\/|\*|import|export)/.test(line) || /\bfunction\s+$/.test(line)) continue;
          calls.push({ file, runner, guarded: callText(source, match.index!).includes("studioLoopOptionsOf(") });
        }
      }
    }
  }

  test("the inventory finds the known callers", () => {
    const seen = new Set(calls.map((call) => `${call.file}:${call.runner}`));
    for (const expected of [
      "packages/pipeline/src/hosted/studio/after-act.ts:advanceStudio",
      "packages/pipeline/src/hosted/studio/agent-work.ts:runFreeIntentInstruments",
      "packages/pipeline/src/hosted/studio/production-work.ts:advanceStudio",
      "packages/pipeline/src/hosted/studio/editorial/gates.ts:runStudioGate",
      "packages/pipeline/src/hosted/studio/editorial/cut-recheck.ts:runStudioGate",
      "apps/studio/server/runtime.ts:resumeStudioInstrumentGates",
    ]) expect(seen).toContain(expected);
  });

  test("none of them is unguarded", () => {
    expect(calls.filter((call) => !call.guarded).map((call) => `${call.file}: ${call.runner}`)).toEqual([]);
  });
});
