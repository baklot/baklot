/**
 * The catalog lock tool: a pack owner runs it against their own catalog.
 *
 *   bun scripts/catalog/lock.ts <pack-dir>           writes <pack-dir>/catalog/catalog-lock.json
 *   bun scripts/catalog/lock.ts <pack-dir> --check   exits 1 when the lock on disk differs from the one the catalog yields
 *
 * The catalog folder of a pack holds `catalog/<provider>.json` (the catalog files) and whatever those files cite: captured
 * sources, receipts, the data a generator reads. The lock pins:
 *   - `schemas`: the engine's two catalog schemas, keyed by their repository path;
 *   - `inputs`: every other file in the catalog folder, keyed by its path relative to the folder;
 *   - `files`: each catalog file, keyed `catalog/<provider>.json`;
 * and records the catalog revision. The revision is recomputed from the entries, and a catalog that does not verify
 * (an entry that fails the mirror, a revision that does not recompute, a fact with no single derivation) is refused.
 * The engine refuses to start on a catalog whose bytes or revision differ from the lock.
 * A pack that ships no provider has an empty `catalog/` folder: its lock pins zero files. The folder must still exist, so a missing catalog is an error and an empty one is stated.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { checkProviderCatalog } from "../../packages/pipeline/src/hosted/provider-catalog.ts";

export const ENGINE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
export const LOCK_NAME = "catalog-lock.json";
export const LOCK_GENERATOR = "scripts/catalog/lock.ts";
export const SCHEMA_PATHS: readonly string[] = ["contracts/catalog/catalog-file.schema.json", "contracts/catalog/entry.schema.json"];
const FILES_DIR = "catalog";
const PIN_KEY = /^[A-Za-z0-9_./-]+$/;

const byteOrder = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const digestOf = (bytes: Uint8Array): string => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

export class CatalogLockError extends Error { }

function refuse(message: string): never {
  throw new CatalogLockError(message);
}

/** Every regular file below `directory`, as paths relative to `base` with `/` separators. Dot files are not catalog content. */
function filesBelow(base: string, directory: string): string[] {
  const found: string[] = [];
  for (const name of readdirSync(directory).sort(byteOrder)) {
    if (name.startsWith(".")) continue;
    const absolute = resolve(directory, name);
    const stat = statSync(absolute);
    if (stat.isDirectory()) found.push(...filesBelow(base, absolute));
    else if (stat.isFile()) found.push(relative(base, absolute).split(sep).join("/"));
  }
  return found;
}

function pins(paths: readonly string[], bytesOf: (path: string) => Uint8Array, what: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const path of [...paths].sort(byteOrder)) {
    if (!PIN_KEY.test(path)) refuse(`${what} ${path} has a name the lock cannot pin (letters, digits, and _ . / - only)`);
    out[path] = digestOf(bytesOf(path));
  }
  return out;
}

/** The lock text for the catalog of `packDir`. `engineRoot` locates the schemas. */
export function renderCatalogLock(packDir: string, engineRoot: string = ENGINE_ROOT): string {
  const catalogDir = resolve(packDir, "catalog");
  const filesDir = resolve(catalogDir, FILES_DIR);
  if (!existsSync(filesDir)) refuse(`${filesDir} does not exist`);

  const catalogPaths = readdirSync(filesDir).filter((name) => name.endsWith(".json")).sort(byteOrder).map((name) => `${FILES_DIR}/${name}`);
  // A folder with no catalog file is an explicit empty catalog: the lock pins zero files. The folder itself must exist.
  const catalogBytes = new Map(catalogPaths.map((path) => [path, readFileSync(resolve(catalogDir, path))] as const));

  const parsed: Record<string, unknown> = {};
  for (const [path, bytes] of catalogBytes) {
    try {
      parsed[path] = JSON.parse(bytes.toString("utf8"));
    } catch (error) {
      refuse(`invalid JSON in ${resolve(catalogDir, path)}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  const catalog = checkProviderCatalog(parsed);

  const inputPaths = filesBelow(catalogDir, catalogDir).filter((path) => path !== LOCK_NAME && !path.startsWith(`${FILES_DIR}/`));
  if (inputPaths.length === 0) refuse(`${catalogDir} holds no input besides its catalog files`);

  const lock = {
    schemaVersion: 1,
    catalogRevision: catalog.revision,
    generator: LOCK_GENERATOR,
    schemas: pins(SCHEMA_PATHS, (path) => readFileSync(resolve(engineRoot, path)), "schema"),
    inputs: pins(inputPaths, (path) => readFileSync(resolve(catalogDir, path)), "input"),
    files: pins(catalogPaths, (path) => catalogBytes.get(path)!, "catalog file"),
  };
  return `${JSON.stringify(lock, null, 2)}\n`;
}

/** The lock path for `packDir`, and whether the lock on disk equals `text`. */
export function lockState(packDir: string, text: string): { path: string; matches: boolean } {
  const path = resolve(packDir, "catalog", LOCK_NAME);
  return { path, matches: existsSync(path) && readFileSync(path, "utf8") === text };
}

if (import.meta.main) {
  try {
    const args = process.argv.slice(2);
    const check = args.includes("--check");
    const rest = args.filter((arg) => arg !== "--check");
    if (rest.length !== 1) throw new CatalogLockError("usage: bun scripts/catalog/lock.ts <pack-dir> [--check]");
    const packDir = resolve(rest[0]!);
    const text = renderCatalogLock(packDir);
    const state = lockState(packDir, text);
    if (check) {
      if (!state.matches) {
        console.error(`differs: ${state.path}`);
        process.exitCode = 1;
      } else {
        console.log(`${state.path} matches the catalog`);
      }
    } else {
      writeFileSync(state.path, text);
      console.log(`wrote ${state.path}`);
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
