import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { resolve } from "node:path";
import { DATA_PATH, INSTRUMENT_MODULES, REPO_ROOT, TECHNIQUES_DIR, implementationClosure, readRepo, techniqueImplementationDigests } from "../../../scripts/studio/gate-release.ts";

/** Track the whole patch, not a hand-maintained subset. Include staged and unstaged tracked changes. */
function changedPaths(): string[] {
  const git = (...args: string[]) => execFileSync("git", args, { cwd: REPO_ROOT, encoding: "utf8" });
  const base = git("merge-base", "HEAD", "origin/main").trim();
  return git("diff", "--name-only", "-z", "--no-renames", base, "--").split("\0").filter(Boolean);
}

/** Use the same readers as the generator, including worker and shared inputs and technique implementations. */
function releaseInputs(): Set<string> {
  const files = new Set<string>([DATA_PATH]);
  for (const [id, module] of Object.entries(INSTRUMENT_MODULES)) {
    for (const file of Object.keys(implementationClosure(id, module, readRepo))) files.add(file);
  }
  const techniques = readdirSync(resolve(REPO_ROOT, TECHNIQUES_DIR)).filter((file) => file.endsWith(".json")).sort().map((file) => `${TECHNIQUES_DIR}/${file}`);
  techniqueImplementationDigests((file) => {
    files.add(file);
    return readRepo(file);
  }, techniques);
  return files;
}

const inputs = releaseInputs();
const pinnedChanges = (paths: readonly string[]) => paths.filter((file) => inputs.has(file));

describe("provider capabilities PR 1 stays out of release inputs", () => {
  test("no changed path is in an instrument or technique release closure", () => {
    expect(pinnedChanges(changedPaths())).toEqual([]);
  });

  test("negative control: changed instrument, shared worker and technique inputs are rejected", () => {
    const instrument = "packages/core/src/provider-selection.ts";
    const worker = "packages/bridge/inspection-worker/measure.ts";
    const technique = "packages/pipeline/src/hosted/studio/techniques/index.ts";
    expect(pinnedChanges(["apps/studio/server/app.ts", instrument, worker, technique])).toEqual([instrument, worker, technique]);
  });
});
