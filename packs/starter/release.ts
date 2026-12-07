import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { STUDIO_DEPENDENCY_GRAPH_BASE_SHA256 } from "@baklot/pipeline/src/hosted/studio/dependency-graph-base.ts";
import { composeStudioGraph } from "@baklot/pipeline/src/hosted/studio/pack/graph-compose.ts";
import { pack } from "./index.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const packDir = resolve(root, "packs/starter");
const output = resolve(packDir, "release.json");
const source = resolve(packDir, "index.ts");
const controlFile = resolve(packDir, "controls/basic-plan-schema.json");
const evidenceFile = resolve(packDir, "content/evidence.json");
const hash = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");
const digest = (bytes: Uint8Array): string => `sha256:${hash(bytes)}`;
const rel = (path: string): string => relative(root, path).split(sep).join("/");
const scanner = new Bun.Transpiler({ loader: "ts" });

function localImport(from: string, specifier: string): string | null {
 if (specifier.startsWith("node:") || specifier.startsWith("bun:") || specifier === "zod") return null;
 let path: string;
 if (specifier.startsWith(".")) path = resolve(dirname(from), specifier);
 else {
  const match = /^@baklot\/(core|pipeline|bridge|providers)\/src\/(.+)$/.exec(specifier);
  if (!match) throw new Error(`${rel(from)}: unsupported import ${specifier}`);
  path = resolve(root, "packages", match[1]!, "src", match[2]!);
 }
 if (!path.startsWith(`${root}${sep}`)) throw new Error(`${rel(from)}: import escapes the engine tree`);
 if (!existsSync(path) && existsSync(`${path}.ts`)) path += ".ts";
 if (!existsSync(path)) throw new Error(`${rel(from)}: cannot resolve ${specifier}`);
 return path;
}

/** Include runtime imports, the registry and runner, and the engine dependency lock. */
export function implementationDigest(read: (path: string) => Buffer = readFileSync): string {
 const pending = [source];
 const files = new Map<string, string>();
 while (pending.length > 0) {
  const path = pending.pop()!;
  const name = rel(path);
  if (files.has(name)) continue;
  const bytes = read(path);
  files.set(name, hash(bytes));
  if (path.endsWith(".ts")) {
   for (const entry of scanner.scanImports(bytes.toString("utf8"))) {
    const next = localImport(path, entry.path);
    if (next !== null) pending.push(next);
   }
  }
 }
 for (const name of [
  "packages/pipeline/src/hosted/studio/instruments/index.ts",
  "packages/pipeline/src/hosted/studio/instruments/controls.ts",
  "packages/core/package.json",
  "packages/pipeline/package.json",
  "bun.lock",
 ]) files.set(name, hash(read(resolve(root, name))));
 const canonical = JSON.stringify(Object.fromEntries([...files].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)));
 return digest(Buffer.from(canonical));
}

/** Pin controls only after both positive and negative examples meet their expectations. */
function checkedControlDigest(read: (path: string) => Buffer): string {
 const bytes = read(controlFile);
 const manifest = JSON.parse(bytes.toString("utf8"));
 if (typeof manifest !== "object" || manifest === null || Array.isArray(manifest)
  || Object.keys(manifest).some((key) => !["schemaVersion", "instrument", "medium", "controls"].includes(key))
  || manifest.schemaVersion !== 1 || manifest.instrument !== "basic-plan-schema" || manifest.medium !== "document" || !Array.isArray(manifest.controls)) {
  throw new Error("invalid plan schema controls");
 }
 let positive = false;
 let negative = false;
 const ids = new Set<string>();
 for (const control of manifest.controls) {
  if (typeof control !== "object" || control === null || Array.isArray(control)
   || Object.keys(control).some((key) => !["id", "label", "expect", "reason", "input", "provenance"].includes(key))
   || typeof control.id !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(control.id) || ids.has(control.id)
   || typeof control.label !== "string" || !/\S/.test(control.label)
   || (control.expect !== "pass" && control.expect !== "not_pass")
   || (control.reason !== undefined && (typeof control.reason !== "string" || !/\S/.test(control.reason)))
   || typeof control.input !== "object" || control.input === null || Array.isArray(control.input)
   || typeof control.provenance !== "object" || control.provenance === null || Array.isArray(control.provenance)
   || Object.keys(control.provenance).some((key) => !["class", "sources"].includes(key))
   || control.provenance.class !== "synthetic" || !Array.isArray(control.provenance.sources)
   || control.provenance.sources.length === 0 || control.provenance.sources.some((s: unknown) => typeof s !== "string" || !/\S/.test(s))) {
   throw new Error("invalid plan schema control");
  }
  ids.add(control.id);
  const checked = pack.instruments["basic-plan-schema"]!;
  if (checked.kind === "media") throw new Error("plan schema check is not a document instrument");
  const actual = checked.runControl(control.input, { isProven: () => false });
  if (control.expect === "pass") {
   if (actual.result !== "pass") throw new Error(`control ${control.id} expected pass, got ${actual.result}`);
   positive = true;
  } else {
   if (typeof control.reason !== "string" || !/\S/.test(control.reason) || actual.result === "pass"
    || !actual.checks.some((check) => check.reasons.some((reason) => reason.includes(control.reason)))) {
    throw new Error(`control ${control.id} did not produce its expected failure`);
   }
   negative = true;
  }
 }
 if (!positive || !negative) throw new Error("plan schema controls require positive and negative examples");
 return digest(bytes);
}

export function renderRelease(read: (path: string) => Buffer = readFileSync): string {
 const baseSha256 = hash(read(resolve(root, "contracts/studio-dependency-graph.json")));
 if (baseSha256 !== STUDIO_DEPENDENCY_GRAPH_BASE_SHA256) throw new Error("engine dependency graph does not match its embedded pin");
 const graphSha256 = composeStudioGraph(JSON.parse(read(evidenceFile).toString("utf8"))).sha256;
 return `${JSON.stringify({
  gate: {
   schemaVersion: 1,
   graphSha256,
   instruments: { "basic-plan-schema": { implementationDigest: implementationDigest(read), controls: { document: checkedControlDigest(read) } } },
  },
  techniqueImplementationDigests: Object.fromEntries(Object.entries(pack.techniques).map(([id, entry]) => {
   const actual = digest(read(resolve(packDir, entry.module)));
   if (actual !== entry.digest) throw new Error(`technique ${id} implementation digest differs`);
   return [id, actual];
  })),
 }, null, 2)}\n`;
}

if (import.meta.main) {
 try {
  const args = process.argv.slice(2);
  if (args.length > 1 || (args.length === 1 && args[0] !== "--check")) throw new Error("usage: bun packs/starter/release.ts [--check]");
  const value = renderRelease();
  if (args[0] === "--check") {
   if (readFileSync(output, "utf8") !== value) throw new Error("starter release differs from its inputs");
  } else writeFileSync(output, value);
 } catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
 }
}
