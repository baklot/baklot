import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";

// A dry run and an admit make no vendor request, so they must not load a vendor transport either: the quote plan reads data-only
// modules, and the studio's runtime is loaded by the run alone, after both have returned. The static import graph is read here.

const REPO = resolve(import.meta.dir, "../../..");
const PROOF = resolve(REPO, "apps/studio/proof");
const FORBIDDEN: readonly RegExp[] = [
  /apps\/studio\/server\/(runtime|model-port|app)\.ts$/,
  /packages\/cli\/src\/studio\/[a-z-]*transport\.ts$/,
  /packages\/providers\/src\/(kie|atlas[a-z-]*|fal[a-z-]*|elevenlabs[a-z-]*|oxen[a-z-]*|gemini-files|text-interpretation)\.ts$/,
];
const IMPORT = /^(?:import|export)\s+(?!type\b)([^"';]*?)\s*(?:from\s*)?["'](\.[^"']+)["']/gm;
const ALL_TYPES = /^\{\s*(?:type\s+\w+\s*,?\s*)+\}$/;

/** The relative modules a file loads when it runs: `import type` and an import list of types only are erased. */
function staticImports(file: string): string[] {
  const found: string[] = [];
  for (const match of readFileSync(file, "utf8").matchAll(IMPORT)) {
    if (ALL_TYPES.test((match[1] ?? "").trim())) continue;
    const target = resolve(dirname(file), match[2] ?? "");
    if (target.endsWith(".ts") && existsSync(target)) found.push(target);
  }
  return found;
}

function closure(entry: string): ReadonlySet<string> {
  const seen = new Set<string>();
  const pending = [entry];
  for (let file = pending.pop(); file !== undefined; file = pending.pop()) {
    if (seen.has(file)) continue;
    seen.add(file);
    pending.push(...staticImports(file));
  }
  return seen;
}
const forbiddenIn = (files: ReadonlySet<string>): string[] => [...files].map((file) => relative(REPO, file)).filter((file) => FORBIDDEN.some((pattern) => pattern.test(file)));

describe("what the offline paid plan loads", () => {
  test("the quote plan's static imports reach no vendor transport, no vendor adapter and not the studio's runtime", () => {
    const files = closure(resolve(PROOF, "paid-plan.ts"));
    expect(files.size).toBeGreaterThan(5);
    expect(forbiddenIn(files)).toEqual([]);
    expect(files.has(resolve(REPO, "apps/studio/server/fetch-policy.ts"))).toBe(true);
    expect(files.has(resolve(REPO, "apps/studio/server/model-facts.ts"))).toBe(true);
  });

  test("the entry the workflow runs loads the vendor runtime only inside the run, after a dry run or an admit has returned", () => {
    const entry = resolve(PROOF, "paid-routes.ts");
    expect(forbiddenIn(closure(entry))).toEqual([]);
    const source = readFileSync(entry, "utf8");
    expect(source).toContain('await import("./paid-world.ts")');
    expect(source).toContain('await import("./paid-shots.ts")');
    expect(source).not.toMatch(/^import \{[^}]*\} from "\.\/paid-(world|shots)\.ts";$/m);
  });

  test("the walker can fail: the world the run builds does load the runtime and its vendor transports", () => {
    const loaded = forbiddenIn(closure(resolve(PROOF, "paid-world.ts")));
    expect(loaded.some((file) => file.endsWith("apps/studio/server/runtime.ts"))).toBe(true);
    expect(loaded.length).toBeGreaterThan(3);
  });
});
