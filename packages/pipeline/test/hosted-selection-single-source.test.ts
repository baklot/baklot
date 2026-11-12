import { readdir, readFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { describe, expect, test } from "bun:test";

// Phase E, DISPATCH.md section 4.3 contract C: provider quotes are ordered by one selection function,
// selectOutboxV2Quote (and so selectProvider), never by a local sort. This guard is a source-text check.
// Its behavioural proof is hosted-quote-selection.characterization.test.ts and the review-quote test.

/** Line numbers (1-based) of a `.sort(` whose comparator, on that line or the two after it, reads a maximum micro-USD amount. */
export function localPriceOrderings(source: string): number[] {
  const lines = source.split("\n");
  const found: number[] = [];
  lines.forEach((line, index) => {
    if (!line.includes(".sort(")) return;
    const comparator = lines.slice(index, index + 3).join("\n");
    if (/maximum\w*micro/i.test(comparator)) found.push(index + 1);
  });
  return found;
}

async function typeScriptFiles(root: string): Promise<string[]> {
  const names = await readdir(root, { recursive: true });
  return names.filter((name) => name.endsWith(".ts")).map((name) => join(root, name));
}

const SOURCE_ROOTS = [resolve(import.meta.dir, "../src"), resolve(import.meta.dir, "../../cli/src")];

describe("provider quote selection has a single source", () => {
  test("no module under packages/pipeline/src or packages/cli/src orders provider quotes by price itself", async () => {
    const offenders: string[] = [];
    for (const root of SOURCE_ROOTS) {
      for (const file of await typeScriptFiles(root)) {
        for (const line of localPriceOrderings(await readFile(file, "utf8"))) {
          offenders.push(`${relative(import.meta.dir, file)}:${line}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  test("negative control: the guard trips on a fixture that reintroduces a local sort", () => {
    const fixture = [
      "const quotes: TrustedQuote[] = [];",
      "quotes.sort((a, b) => a.maximumMicros - b.maximumMicros || a.model.localeCompare(b.model));",
      "const chosen = quotes[0];",
    ].join("\n");
    expect(localPriceOrderings(fixture)).toEqual([2]);
  });

  test("the guard ignores sorts that do not order by price", () => {
    const fixture = "const names = items.sort((a, b) => a.name.localeCompare(b.name));";
    expect(localPriceOrderings(fixture)).toEqual([]);
  });
});
