import { randomBytes } from "node:crypto";
import { readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { validateStudioGatePack } from "../../packages/pipeline/src/hosted/studio/pack/api.ts";
import { composeStudioGraph } from "../../packages/pipeline/src/hosted/studio/pack/graph-compose.ts";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const defaultOutput = resolve(repo, "packages/pipeline/src/hosted/studio/pack-link.ts");

function readJson(file: string): unknown {
 try { return JSON.parse(readFileSync(file, "utf8")); }
 catch (error) { throw new Error(`${file}: ${error instanceof Error ? error.message : String(error)}`); }
}

function file(path: string): void {
 try {
  if (!statSync(path).isFile()) throw new Error("not a regular file");
 } catch (error) {
  throw new Error(`${path}: ${error instanceof Error ? error.message : String(error)}`);
 }
}

function directory(path: string): void {
 try {
  if (!statSync(path).isDirectory()) throw new Error("not a directory");
 } catch (error) {
  throw new Error(`${path}: ${error instanceof Error ? error.message : String(error)}`);
 }
}

/** Bun resolves import specifiers as paths; URL construction separately needs escaped segments. */
function packSpecifiers(packDir: string, output: string): { module: string; url: string } {
 const path = relative(dirname(output), packDir);
 if (isAbsolute(path)) throw new Error("pack and link must be on the same filesystem volume");
 const parts = path.split(sep).filter(Boolean);
 const prefix = (value: string): string => value === "" ? "./" : `${value === ".." || value.startsWith("../") ? "" : "./"}${value}/`;
 return { module: prefix(parts.join("/")), url: prefix(parts.map((part) => encodeURIComponent(part)).join("/")) };
}

/** Validate the metadata consumed by this seam; loading the generated link validates its code. */
export function renderPackLink(packDir: string, output: string): string {
 const root = resolve(packDir);
 const destination = resolve(output);
 if (destination === resolve(root, "index.ts")) throw new Error("link output cannot replace the pack entry");
 for (const name of ["pack.json", "release.json", "index.ts", "content/evidence.json"]) file(resolve(root, name));
 directory(resolve(root, "controls"));
 const manifest = readJson(resolve(root, "pack.json"));
 const release = readJson(resolve(root, "release.json"));
 // The link generator does not execute pack code. The engine validates the real registry when it loads the link.
 validateStudioGatePack({ manifest, release, code: { instruments: {} } });
 composeStudioGraph(readJson(resolve(root, "content/evidence.json")));
 const prefix = packSpecifiers(root, destination);
 return [
  `export { default as packManifest } from ${JSON.stringify(`${prefix.module}pack.json`)};`,
  `export { default as packRelease } from ${JSON.stringify(`${prefix.module}release.json`)};`,
  `export { default as packEvidence } from ${JSON.stringify(`${prefix.module}content/evidence.json`)};`,
  'import { fileURLToPath } from "node:url";',
  `export function packRoot(): string { return fileURLToPath(new URL(${JSON.stringify(prefix.url)}, import.meta.url)); }`,
  `export { pack as packCode } from ${JSON.stringify(`${prefix.module}index.ts`)};`,
  "",
 ].join("\n");
}

export function writePackLink(packDir: string, output: string): void {
 const destination = resolve(output);
 const text = renderPackLink(packDir, destination);
 const temporary = `${destination}.${randomBytes(8).toString("hex")}.tmp`;
 let created = false;
 try {
  writeFileSync(temporary, text, { encoding: "utf8", flag: "wx" });
  created = true;
  renameSync(temporary, destination);
  created = false;
 } finally {
  if (created) unlinkSync(temporary);
 }
}

if (import.meta.main) {
 try {
  const args = process.argv.slice(2);
  if (args.length !== 1 && !(args.length === 3 && args[1] === "--output")) {
   throw new Error("usage: bun scripts/pack/link.ts <pack-dir> [--output <link.ts>]");
  }
  writePackLink(args[0]!, args[2] ?? defaultOutput);
 } catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
 }
}
