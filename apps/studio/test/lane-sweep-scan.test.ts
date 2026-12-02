import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { STUDIO_LANE_SWEEP_BYPASS } from "../server/composition.ts";

const REPO = join(import.meta.dir, "../../..");
const PROOF = join(REPO, "apps/studio/proof");

/** A lane reaches the sweep through the mounted route (`local.sweep()`). These calls build or drive one directly. */
const SWEEP_CALLS = ["studioWorkRuntime(", "nudgeStudioWork(", "sweepStudioWork(", "refreshStudioChecks("];
/** A lane starts jobs only through the stack's launchers, never by building one. */
const LAUNCHER_CALLS = ["localEditorialJobs(", "localMediaJobs(", "localDeliveryJobs("];

/** Every file under apps/studio/proof, by path from the repository root. */
function proofFiles(): Readonly<Record<string, string>> {
  const files: Record<string, string> = {};
  const walk = (directory: string): void => {
    for (const name of readdirSync(directory).sort()) {
      const path = join(directory, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (/\.(?:ts|tsx|js|mjs)$/.test(name)) files[relative(REPO, path)] = readFileSync(path, "utf8");
    }
  };
  walk(PROOF);
  return files;
}

/** The files that call into the sweep directly, and those that build a launcher. */
function scan(files: Readonly<Record<string, string>>): { readonly sweep: readonly string[]; readonly launchers: readonly string[] } {
  const calling = (calls: readonly string[]) => Object.entries(files).filter(([, text]) => calls.some((call) => text.includes(call))).map(([path]) => path).sort();
  return { sweep: calling(SWEEP_CALLS), launchers: calling(LAUNCHER_CALLS) };
}

const FILES = proofFiles();

describe("lanes reach the sweep through the mounted route", () => {
  test("the proof files that build or drive the sweep directly are the frozen list", () => {
    expect(scan(FILES).sweep).toEqual(Object.keys(STUDIO_LANE_SWEEP_BYPASS).sort());
  });

  test("every bypass has a reason", () => {
    for (const [path, reason] of Object.entries(STUDIO_LANE_SWEEP_BYPASS)) expect([path, reason.trim().length > 20]).toEqual([path, true]);
  });

  test("no proof file builds a job launcher directly", () => {
    expect(scan(FILES).launchers).toEqual([]);
  });

  test("negative control: a lane that builds the sweep runtime is not in the frozen list", () => {
    const added = { ...FILES, "apps/studio/proof/lanes/new-lane.ts": "const work = studioWorkRuntime(deps, runtime, { log });\nawait sweepStudioWork(work, { budgetMs: 1 });" };
    expect(scan(added).sweep).not.toEqual(Object.keys(STUDIO_LANE_SWEEP_BYPASS).sort());
    expect(scan(added).sweep).toContain("apps/studio/proof/lanes/new-lane.ts");
  });

  test("negative control: each call the scan names is found in a lane string", () => {
    for (const call of SWEEP_CALLS) expect(scan({ "apps/studio/proof/x.ts": `await ${call}work);` }).sweep).toEqual(["apps/studio/proof/x.ts"]);
  });

  test("negative control: a lane that builds a launcher directly is found", () => {
    for (const call of LAUNCHER_CALLS) expect(scan({ "apps/studio/proof/x.ts": `const jobs = ${call}rt);` }).launchers).toEqual(["apps/studio/proof/x.ts"]);
  });

  test("negative control: a frozen bypass whose file stopped calling the sweep is found", () => {
    const path = Object.keys(STUDIO_LANE_SWEEP_BYPASS)[0]!;
    expect(scan({ ...FILES, [path]: "// no sweep call here" }).sweep).not.toEqual(Object.keys(STUDIO_LANE_SWEEP_BYPASS).sort());
  });
});
