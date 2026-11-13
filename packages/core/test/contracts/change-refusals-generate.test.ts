import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { refusalCodeSchema } from "../../src/studio/common.ts";
import { CHANGE_REFUSALS } from "../../src/studio/change-refusals-data.ts";
import { DATA_PATH, REFUSALS_PATH, REPO_ROOT, renderChangeRefusals } from "../../../../scripts/studio/change-refusals.ts";
import { repoPath } from "./harness";

/** Phase D slice B0: the generated refusal rows are the data file's text, byte for byte, and every server validation has a row. */

const source = JSON.parse(readFileSync(repoPath(REFUSALS_PATH), "utf8")) as Parameters<typeof renderChangeRefusals>[0];

describe("the generated refusals module", () => {
  test("regenerating from contracts/change-refusals.json is byte-identical to the committed module, on every run", () => {
    const committed = readFileSync(`${REPO_ROOT}/${DATA_PATH}`, "utf8");
    const first = renderChangeRefusals(source);
    const second = renderChangeRefusals(source);
    expect(first).toBe(committed);
    expect(second).toBe(first);
  });

  test("its keys are exactly the refusalCode enum", () => {
    expect(Object.keys(CHANGE_REFUSALS).sort()).toEqual([...refusalCodeSchema.options].sort());
  });

  test("every server validation 1 to 8 has a detection row", () => {
    const numbers = new Set<number>();
    for (const row of Object.values(CHANGE_REFUSALS)) {
      for (const detection of row.detectedBy) {
        if (detection.layer === "server" && detection.serverValidation !== undefined) numbers.add(detection.serverValidation);
      }
    }
    expect([...numbers].sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });

  test("an interpreter detection never names a server validation", () => {
    for (const row of Object.values(CHANGE_REFUSALS)) {
      for (const detection of row.detectedBy) {
        if (detection.layer === "interpreter") expect(detection.serverValidation).toBeUndefined();
      }
    }
  });
});
