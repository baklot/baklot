import { describe, expect, test } from "bun:test";
import { INSTRUMENT_MODULES, implementationClosure, readRepo } from "../../../scripts/studio/gate-release.ts";

/**
 * The provider capabilities PR "See" moves no instrument pin: no file it adds or edits is inside any instrument's release
 * closure, so release-data.ts stays as it is. `bun scripts/studio/gate-release.ts --check` is the gate; this names the files.
 */
const HOSTED = "packages/pipeline/src/hosted/studio";
const SEE_FILES = [
  "packages/core/src/kinds-of-work.ts",
  `${HOSTED}/route-hold.ts`,
  `${HOSTED}/credential-standing.ts`,
  `${HOSTED}/provider-use.ts`,
  `${HOSTED}/provider-coverage.ts`,
  `${HOSTED}/provider-setup.ts`,
  `${HOSTED}/price-index.ts`,
  `${HOSTED}/reference-quote.ts`,
  `${HOSTED}/provider-pages.ts`,
  `${HOSTED}/class-readiness.ts`,
  `${HOSTED}/class-holds.ts`,
  "apps/studio/server/route-holds.ts",
  "apps/studio/server/reference-quotes.ts",
  "apps/studio/server/routes/providers.ts",
  "apps/studio/server/routes/setup.ts",
  "apps/studio/server/routes/prices.ts",
  "apps/studio/server/runtime.ts",
];

const closure = new Set<string>();
for (const [id, module] of Object.entries(INSTRUMENT_MODULES)) for (const file of Object.keys(implementationClosure(id, module, readRepo))) closure.add(file);

describe("provider capabilities PR 1 stays out of the instrument release closure", () => {
  test("no file it adds or edits is in any instrument closure", () => {
    for (const file of SEE_FILES) {
      readRepo(file);
      expect(closure.has(file)).toBe(false);
    }
  });

  test("negative control: the check does see a file that is in the closure", () => {
    expect(closure.has("packages/core/src/provider-selection.ts")).toBe(true);
    expect(closure.has("packages/pipeline/src/hosted/studio/contract.ts")).toBe(true);
  });
});
