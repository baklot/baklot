import { chmodSync, copyFileSync, lstatSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";

/** Copy only manifest-declared files into an empty staging root. */
export function stageRuntime(packDir: string, destination: string): void {
 const root = resolve(packDir);
 const target = resolve(destination);
 if (target === root || target.startsWith(root + sep) || root.startsWith(target + sep)) throw new Error("pack and staging destination must not overlap");
 if (lstatSync(root).isSymbolicLink() || !lstatSync(root).isDirectory()) throw new Error("pack root must be a real directory");
 const manifest = JSON.parse(readFileSync(join(root, "pack.json"), "utf8"));
 if (!Array.isArray(manifest.runtime) || manifest.runtime.length === 0 || manifest.runtime.some((p: unknown) => typeof p !== "string")) throw new Error("pack runtime must be a nonempty list of paths");
 const files: string[] = [];
 function walk(dir: string, prefix = ""): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
   const name = prefix ? `${prefix}/${entry.name}` : entry.name;
   const path = join(dir, entry.name);
   const stat = lstatSync(path);
   if (stat.isSymbolicLink()) throw new Error(`pack contains symlink: ${name}`);
   if (stat.isDirectory()) walk(path, name);
   else if (stat.isFile()) files.push(name);
   else throw new Error(`pack contains non-regular file: ${name}`);
  }
 }
 walk(root);
 const selected = new Set<string>();
 for (const pattern of manifest.runtime as string[]) {
  if (!pattern || isAbsolute(pattern) || pattern.includes("\\") || pattern.split("/").some((part) => !part || part === "." || part === "..")) throw new Error(`invalid runtime path: ${pattern}`);
  const glob = new Bun.Glob(pattern);
  const matches = files.filter((name) => glob.match(name));
  if (!matches.length) throw new Error(`runtime path has no files: ${pattern}`);
  for (const name of matches) selected.add(name);
 }
 for (const name of ["pack.json", "release.json", "index.ts", "content/evidence.json"]) {
  if (!selected.has(name)) throw new Error(`runtime is missing required file: ${name}`);
 }
 mkdirSync(target, { recursive: true });
 if (readdirSync(target).length) throw new Error("staging destination must be empty");
 for (const name of selected) {
  const from = join(root, name);
  const to = join(target, name);
  mkdirSync(dirname(to), { recursive: true });
  copyFileSync(from, to);
  chmodSync(to, lstatSync(from).mode & 0o777);
 }
}

if (import.meta.main) {
 try {
  if (process.argv.length !== 4) throw new Error("usage: bun scripts/pack/stage-runtime.ts <pack-dir> <destination>");
  if (!/^packs\/[a-zA-Z0-9._-]+(?:\/[a-zA-Z0-9._-]+)*$/.test(process.argv[2]!) || process.argv[2]!.split("/").some((part) => part === "." || part === "..")) throw new Error("PACK_DIR must be a relative path below the packs directory");
  let current = process.cwd();
  for (const part of process.argv[2]!.split("/")) {
   current = join(current, part);
   if (lstatSync(current).isSymbolicLink()) throw new Error(`PACK_DIR contains symlink: ${current}`);
  }
  stageRuntime(process.argv[2]!, process.argv[3]!);
 } catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
 }
}
