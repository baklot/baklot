import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";

const catalog = join(import.meta.dir, "../../packs/starter/catalog");

test("starter lock pins every catalog input and provider file", () => {
 const lock = JSON.parse(readFileSync(join(catalog, "catalog-lock.json"), "utf8")) as { inputs: Record<string, string>; files: Record<string, string> };
 const inputs: string[] = [];
 function walk(dir: string): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
   if (entry.name.startsWith(".")) continue;
   const path = join(dir, entry.name);
   if (entry.isDirectory()) walk(path);
   else if (entry.isFile()) inputs.push(relative(catalog, path));
  }
 }
 walk(catalog);
 const expectedInputs = inputs.filter((path) => path !== "catalog-lock.json" && !path.startsWith("catalog/"));
 const expectedFiles = readdirSync(join(catalog, "catalog")).filter((name) => name.endsWith(".json")).map((name) => `catalog/${name}`);
 expect(Object.keys(lock.inputs).sort()).toEqual(expectedInputs.sort());
 expect(Object.keys(lock.files).sort()).toEqual(expectedFiles.sort());
 for (const [path, digest] of Object.entries({ ...lock.inputs, ...lock.files })) {
  expect(digest).toBe(`sha256:${createHash("sha256").update(readFileSync(join(catalog, path))).digest("hex")}`);
 }
});
