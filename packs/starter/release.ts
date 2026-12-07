import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { STUDIO_DEPENDENCY_GRAPH_BASE_SHA256 } from "@baklot/pipeline/src/hosted/studio/dependency-graph-base.ts";
import { composeStudioGraph } from "@baklot/pipeline/src/hosted/studio/pack/graph-compose.ts";
import { importClosure } from "@baklot/pipeline/src/hosted/studio/pack/closure.ts";
import { studioDigest } from "@baklot/pipeline/src/hosted/studio/contract.ts";
import { pack } from "./index.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const packDir = resolve(root, "packs/starter");
const output = resolve(packDir, "release.json");
const instrument = "checks/plan-schema.ts";
const controlFile = resolve(packDir, "controls/basic-plan-schema.json");
const evidenceFile = resolve(packDir, "content/evidence.json");
const hash = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");
const digest = (bytes: Uint8Array): string => `sha256:${hash(bytes)}`;
type SourceReader = (path: string) => Buffer;
function namespacedReader(read: SourceReader): SourceReader {
 return (path) => {
  if (path.startsWith("pack:")) return read(resolve(packDir, path.slice(5)));
  if (path.startsWith("engine:")) return read(resolve(root, path.slice(7)));
  throw new Error(`unsupported source namespace: ${path}`);
 };
}

/** Match the release gate's instrument closure and ordering. */
export function implementationDigest(read: SourceReader = readFileSync): string {
 const sourceReader = namespacedReader(read);
 const closure = importClosure(`pack:${instrument}`, sourceReader);
 for (const path of ["packages/pipeline/src/hosted/studio/instruments/index.ts", "packages/pipeline/src/hosted/studio/instruments/controls.ts"]) {
  closure[`engine:${path}`] = hash(read(resolve(root, path)));
 }
 return studioDigest(Object.fromEntries(Object.entries(closure).sort(([a], [b]) => a.localeCompare(b))));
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
 const { graph, sha256: graphSha256 } = composeStudioGraph(JSON.parse(read(evidenceFile).toString("utf8")));
 const ids = [...new Set([...graph.evidence.filter((node) => node.authority !== "human").map((node) => node.instrument), "basic-plan-schema"])].sort();
 return `${JSON.stringify({
  gate: {
   schemaVersion: 1,
   graphSha256,
   instruments: Object.fromEntries(ids.map((id) => [id, id === "basic-plan-schema"
    ? { implementationDigest: implementationDigest(read), controls: { document: checkedControlDigest(read) } }
    : { implementationDigest: null, controls: {} }])),
  },
  techniqueImplementationDigests: Object.fromEntries(Object.entries(pack.techniques).sort(([a], [b]) => a.localeCompare(b)).map(([id, entry]) => {
   const actual = digest(read(resolve(packDir, entry.module)));
   if (actual !== entry.digest) throw new Error(`technique ${id} implementation digest differs`);
   const closure = importClosure(`pack:${entry.module}`, namespacedReader(read));
   closure["pack:checks/techniques/index.ts"] = hash(read(resolve(packDir, "checks/techniques/index.ts")));
   return [id, studioDigest(Object.fromEntries(Object.entries(closure).sort(([a], [b]) => a.localeCompare(b))))];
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
