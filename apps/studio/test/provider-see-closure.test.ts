import { describe, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { resolve } from "node:path";
import { DATA_PATH, INSTRUMENT_MODULES, REPO_ROOT, TECHNIQUES_DIR, implementationClosure, readRepo, techniqueImplementationDigests } from "../../../scripts/studio/gate-release.ts";

/**
 * What the release gate hashes, read with the generator's own readers: every instrument's implementation closure (worker and
 * shared inputs included) and the technique implementations. The permanent gate for a change that must move no pin is
 * `bun scripts/studio/gate-release.ts --check`; this file only proves the membership test used for the one-off intersection
 * in the PR body can see a file that is in a closure. It makes no git call, so it runs in a shallow checkout.
 */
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

describe("the release closure membership check", () => {
  test("it sees instrument, shared worker and technique inputs and ignores a file that is in none", () => {
    const inputs = releaseInputs();
    const instrument = "packages/core/src/provider-selection.ts";
    const worker = "packages/bridge/inspection-worker/measure.ts";
    const technique = "packages/pipeline/src/hosted/studio/techniques/index.ts";
    const candidates = ["apps/studio/server/app.ts", instrument, worker, technique];
    expect(candidates.filter((file) => inputs.has(file))).toEqual([instrument, worker, technique]);
  });
});
