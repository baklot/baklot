import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";

/**
 * Three vendors independently grew two copies of the same error class.
 *
 * Adding providers in parallel produced `ReplicateError` in both replicate.ts and
 * replicate-video.ts, `FalError` in both fal.ts and fal-video.ts, and
 * `MissingReferenceImageError` in both kie-image-video.ts and kie-kling-elements.ts,
 * which predates the others. Each copy carried a different shape: one
 * `ReplicateError` typed its code `string` and the other `string | number`, and the
 * two Replicate clients could not even agree whether the credential field was
 * called `apiToken` or `apiKey`.
 *
 * Nothing caught any of it. Each module typechecks alone, each suite passes alone,
 * and a caller catching the error imported from one module never matches the one
 * thrown by the other. The failure only appears at an integration a human performs.
 *
 * So the rule is mechanical: an exported class or interface name belongs to exactly
 * one module under providers/src. A second copy is a merge accident every time,
 * never a design.
 */
const SRC_DIR = path.resolve(import.meta.dir, "../src");

function exportedTypeNames(fileContents: string): string[] {
  return [...fileContents.matchAll(/^export (?:class|interface) (\w+)/gm)].map((m) => m[1]!);
}

describe("providers: one definition per exported type", () => {
  it("defines every exported class and interface in exactly one module", () => {
    const owners = new Map<string, string[]>();

    for (const entry of fs.readdirSync(SRC_DIR)) {
      if (!entry.endsWith(".ts")) continue;
      const contents = fs.readFileSync(path.join(SRC_DIR, entry), "utf8");
      for (const name of exportedTypeNames(contents)) {
        owners.set(name, [...(owners.get(name) ?? []), entry]);
      }
    }

    const duplicated = [...owners.entries()]
      .filter(([, files]) => files.length > 1)
      .map(([name, files]) => `${name} defined in ${files.join(" and ")}`);

    expect(duplicated).toEqual([]);
  });
});
