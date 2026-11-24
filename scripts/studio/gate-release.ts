/**
 * Generates packages/pipeline/src/hosted/studio/release-data.ts: STUDIO_GATE_RELEASE (Phase D slice B5, decision L54).
 *
 *   bun scripts/studio/gate-release.ts           writes the generated file
 *   bun scripts/studio/gate-release.ts --check   exits 1 when the committed file differs from the generated text
 *
 * The release names the graph sha. For each instrument of the graph's non-human evidence nodes it carries the digest of
 * the instrument's implementation: the sha256 of each file in its module's local import closure, as one studioDigest.
 * An implemented instrument also carries `controls.document`, the sha256 of its control file, and only when the B4
 * runner reports every control of that file as met. Everything else is `{implementationDigest: null, controls: {}}`.
 *
 * Pure apart from the reader the caller passes in: renderGateRelease maps the same inputs to the same text, so a second
 * run over the same sources is byte-identical.
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createIsProvenFromRegistry, loadControlsRegistry } from "../../packages/core/src/measurability.ts";
import { validateStudioGateRelease, type StudioGateRelease } from "../../packages/core/src/studio/gate-release.ts";
import { validateStudioTechnique } from "../../packages/core/src/studio/technique.ts";
import { loadProviderCatalog } from "../../packages/pipeline/src/hosted/provider-catalog.ts";
import { studioDigest } from "../../packages/pipeline/src/hosted/studio/contract.ts";
import { STUDIO_DEPENDENCY_GRAPH, STUDIO_DEPENDENCY_GRAPH_SHA256 } from "../../packages/pipeline/src/hosted/studio/dependency-graph.ts";
import { runDocumentControls, type ControlFileInput } from "../../packages/pipeline/src/hosted/studio/instruments/controls.ts";
import { STUDIO_INSTRUMENTS, type StudioInstrumentDeps } from "../../packages/pipeline/src/hosted/studio/instruments/index.ts";

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
export const CONTROLS_DIR = "manifests/studio-controls";
export const DATA_PATH = "packages/pipeline/src/hosted/studio/release-data.ts";

const INSTRUMENTS_DIR = "packages/pipeline/src/hosted/studio/instruments";

/**
 * The module each implemented instrument runs. Its implementation digest covers this file's local import closure, and the
 * SHARED_IMPLEMENTATION_FILES: the registry's wrappers and the controls runner, whose bytes every instrument's behaviour
 * runs through. A byte in index.ts or controls.ts therefore moves all five digests; a byte in one module moves only its own.
 */
export const INSTRUMENT_MODULES: Readonly<Record<string, string>> = {
 "plan-preflight": `${INSTRUMENTS_DIR}/plan-preflight.ts`,
 "plan-preflight-new-checks": `${INSTRUMENTS_DIR}/new-checks.ts`,
 "canon-guard": `${INSTRUMENTS_DIR}/canon-guard.ts`,
 "board-index": `${INSTRUMENTS_DIR}/board-index.ts`,
 "series-inheritance-digest": `${INSTRUMENTS_DIR}/series-inheritance.ts`,
 "shared-inheritance-digest": `${INSTRUMENTS_DIR}/shared-inheritance.ts`,
 "intro-conformance": `${INSTRUMENTS_DIR}/intro-conformance-check.ts`,
 "intro-cut-conformance": `${INSTRUMENTS_DIR}/intro-cut-conformance.ts`,
 "authoring-checks": `${INSTRUMENTS_DIR}/authoring-checks.ts`,
 "animatic-render-otio": `${INSTRUMENTS_DIR}/animatic-render-otio.ts`,
 "animatic-currency": `${INSTRUMENTS_DIR}/animatic-currency.ts`,
 // W2-MEASURE picture slice: the media instruments of media/picture.ts.
 "still-decode-dimensions": `${INSTRUMENTS_DIR}/media/picture.ts`,
 "still-forbidden-text": `${INSTRUMENTS_DIR}/media/picture.ts`,
 "still-plate-state": `${INSTRUMENTS_DIR}/media/picture.ts`,
 "container-facts-ffprobe": `${INSTRUMENTS_DIR}/media/picture.ts`,
 "shot-inspection": `${INSTRUMENTS_DIR}/media/picture.ts`,
 "technique-starts-on-still": `${INSTRUMENTS_DIR}/media/picture.ts`,
 // W2-MEASURE sound slice: the six sound instruments share one host module.
 "narration-overlap": `${INSTRUMENTS_DIR}/media/sound.ts`,
 "audio-duration-transcript-continuity": `${INSTRUMENTS_DIR}/media/sound.ts`,
 "score-duration-continuity": `${INSTRUMENTS_DIR}/media/sound.ts`,
 "sound-duration-continuity": `${INSTRUMENTS_DIR}/media/sound.ts`,
 "audio-cohesion-rendered-mix": `${INSTRUMENTS_DIR}/media/sound.ts`,
 "loudness-measured": `${INSTRUMENTS_DIR}/media/sound.ts`,
 // W2-MEASURE delivery slice.
 "claim-integrity": `${INSTRUMENTS_DIR}/claim-integrity.ts`,
 "edit-validity-buildtimeline": `${INSTRUMENTS_DIR}/edit-validity.ts`,
 "archive-matches-request": `${INSTRUMENTS_DIR}/media/archive.ts`,
 "package-inspection": `${INSTRUMENTS_DIR}/media/package.ts`,
};

/** The files whose own bytes every implemented instrument's implementation digest covers, whatever its module. */
export const SHARED_IMPLEMENTATION_FILES: readonly string[] = [`${INSTRUMENTS_DIR}/index.ts`, `${INSTRUMENTS_DIR}/controls.ts`];

/** A repository file reader, by repository path. The generator reads through it, so a test can change one byte. */
export type SourceReader = (path: string) => Uint8Array;

export type GateReleaseInput = {
 readonly graphSha256: string;
 /** The instruments of the graph's non-human evidence nodes, sorted. */
 readonly graphInstruments: readonly string[];
 /** Every manifest under manifests/studio-controls/, as repository paths and bytes. */
 readonly controls: readonly { readonly file: string; readonly bytes: Uint8Array }[];
 readonly techniques: readonly string[];
 readonly read: SourceReader;
 readonly deps: StudioInstrumentDeps;
};

type InstrumentRelease = StudioGateRelease["instruments"][string];

const SPECIFIER = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)["'](\.{1,2}\/[^"'\n]+)["']/g;

const decoder = new TextDecoder();

/**
 * The local import closure of a module: each repository file it reaches through relative imports, with its sha256. A
 * TypeScript file's relative imports are followed. Any other file (a data file such as JSON) is a leaf.
 */
export function importClosure(module: string, read: SourceReader): Record<string, string> {
 const hashes: Record<string, string> = {};
 const pending = [module];
 while (pending.length > 0) {
  const file = pending.pop()!;
  if (Object.hasOwn(hashes, file)) continue;
  const bytes = read(file);
  hashes[file] = createHash("sha256").update(bytes).digest("hex");
  if (!file.endsWith(".ts")) continue;
  for (const match of decoder.decode(bytes).matchAll(SPECIFIER)) {
   pending.push(posix.normalize(posix.join(posix.dirname(file), match[1]!)));
  }
 }
 return hashes;
}

/** The implementation digest of an instrument module: studioDigest over its closure and the shared files' own bytes, keys sorted. */
export function implementationDigest(module: string, read: SourceReader): string {
 const closure = importClosure(module, read);
 for (const file of SHARED_IMPLEMENTATION_FILES) closure[file] = createHash("sha256").update(read(file)).digest("hex");
 const sorted: Record<string, string> = {};
 for (const path of Object.keys(closure).sort()) sorted[path] = closure[path]!;
 if (Object.hasOwn(sorted, DATA_PATH)) throw new Error(`the closure of ${module} reaches ${DATA_PATH}, which the closure would then digest`);
 return studioDigest(sorted);
}

export const TECHNIQUES_DIR = "contracts/studio/techniques";
const TECHNIQUE_INDEX = "packages/pipeline/src/hosted/studio/techniques/index.ts";

/** Bind each declared implementation's local import closure and the trusted implementation map. */
export function techniqueImplementationDigests(read: SourceReader, manifests: readonly string[]): Readonly<Record<string, string>> {
 const result: Record<string, string> = {};
 const indexDigest = createHash("sha256").update(read(TECHNIQUE_INDEX)).digest("hex");
 for (const file of [...manifests].sort()) {
  const parsed = validateStudioTechnique(parseJson(read(file)));
  if (!parsed.valid || file !== `${TECHNIQUES_DIR}/${parsed.value.id}.json`) throw new Error(`invalid technique manifest: ${file}`);
  if (parsed.value.implementation === null) continue;
  const relative = parsed.value.implementation.module;
  if (!/^techniques\/[a-z][a-z0-9-]*\.ts$/.test(relative)) throw new Error(`invalid technique module: ${relative}`);
  const module = `packages/pipeline/src/hosted/studio/${relative}`;
  const closure = importClosure(module, read);
  closure[TECHNIQUE_INDEX] = indexDigest;
  if (Object.hasOwn(closure, DATA_PATH)) throw new Error(`the closure of ${module} reaches ${DATA_PATH}, which the closure would then digest`);
  if (Object.hasOwn(result, parsed.value.id)) throw new Error(`duplicate technique: ${parsed.value.id}`);
  result[parsed.value.id] = studioDigest(Object.fromEntries(Object.entries(closure).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)));
 }
 return result;
}

function parseJson(bytes: Uint8Array): unknown {
 try {
  return JSON.parse(decoder.decode(bytes));
 } catch {
  return undefined;
 }
}

/** Pure: the release value for the given inputs. Throws when an implemented instrument has no module, or the result does not validate. */
export function buildGateRelease(input: GateReleaseInput): StudioGateRelease {
 const files: ControlFileInput[] = input.controls.map((item) => ({ file: item.file, json: parseJson(item.bytes) }));
 const outcome = runDocumentControls(files, input.deps);
 const ids = [...new Set([...input.graphInstruments, ...Object.keys(STUDIO_INSTRUMENTS)])].sort();
 const instruments: Record<string, InstrumentRelease> = {};
 for (const id of ids) {
  const entry = Object.hasOwn(STUDIO_INSTRUMENTS, id) ? STUDIO_INSTRUMENTS[id] : undefined;
  if (entry === undefined) {
   instruments[id] = { implementationDigest: null, controls: {} };
   continue;
  }
  const module = Object.hasOwn(INSTRUMENT_MODULES, id) ? INSTRUMENT_MODULES[id] : undefined;
  if (module === undefined) throw new Error(`implemented instrument ${id} has no module in INSTRUMENT_MODULES`);
  const own = outcome.files.filter((file) => file.instrument === id);
  const met = own.length === 1 && own[0]!.met;
  const manifest = met ? input.controls.find((item) => item.file === own[0]!.file) : undefined;
  instruments[id] = {
   implementationDigest: implementationDigest(module, input.read),
   controls: manifest === undefined ? {} : { document: `sha256:${createHash("sha256").update(manifest.bytes).digest("hex")}` },
  };
 }
 const release: StudioGateRelease = { schemaVersion: 1, graphSha256: input.graphSha256, instruments };
 const checked = validateStudioGateRelease(release);
 if (!checked.valid) throw new Error(`the generated release does not validate: ${JSON.stringify(checked.failures)}`);
 return release;
}

const HEADER = [
 "// Generated by scripts/studio/gate-release.ts from manifests/studio-controls/ and the instrument registry. Do not edit.",
 'import type { StudioGateRelease } from "../../../../core/src/studio/gate-release.ts";',
 "",
 "/** The gate release the process runs (L54): the graph sha, and per instrument its implementation digest and document control digest. */",
];

/** Pure: the exact text of the generated module for the given inputs. One-space indentation, as hosted/studio files use. */
export function renderGateRelease(input: GateReleaseInput): string {
 const release = buildGateRelease(input);
 return [...HEADER, `export const STUDIO_GATE_RELEASE: StudioGateRelease = ${JSON.stringify(release, null, 1)};`, "",
  "/** Import-closure digests of the shipped technique implementations. */",
 `export const STUDIO_TECHNIQUE_IMPLEMENTATION_DIGESTS: Readonly<Record<string, string>> = ${JSON.stringify(techniqueImplementationDigests(input.read, input.techniques), null, 1)};`, ""].join("\n");
}

/** The reader over the repository on disk. */
export const readRepo: SourceReader = (path) => readFileSync(resolve(REPO_ROOT, path));

/** The inputs of the repository as committed: the graph constant, every manifest on disk, the real registry and catalog. */
export function repoInput(): GateReleaseInput {
 const graphInstruments = [...new Set(STUDIO_DEPENDENCY_GRAPH.evidence.filter((node) => node.authority !== "human").map((node) => node.instrument))].sort();
 const controls = readdirSync(resolve(REPO_ROOT, CONTROLS_DIR))
  .filter((name) => name.endsWith(".json"))
  .sort()
  .map((name) => ({ file: `${CONTROLS_DIR}/${name}`, bytes: readFileSync(resolve(REPO_ROOT, CONTROLS_DIR, name)) }));
 return {
  graphSha256: STUDIO_DEPENDENCY_GRAPH_SHA256,
  graphInstruments,
  controls,
  techniques: readdirSync(resolve(REPO_ROOT, TECHNIQUES_DIR)).filter((name) => name.endsWith(".json")).sort().map((name) => `${TECHNIQUES_DIR}/${name}`),
  read: readRepo,
  deps: { isProven: createIsProvenFromRegistry(loadControlsRegistry()), catalog: loadProviderCatalog().entries },
 };
}

function main(argv: readonly string[]): number {
 const target = resolve(REPO_ROOT, DATA_PATH);
 const text = renderGateRelease(repoInput());
 if (argv.includes("--check")) {
  if (readFileSync(target, "utf8") !== text) {
   process.stderr.write(`${DATA_PATH} differs from the generated release; run bun scripts/studio/gate-release.ts\n`);
   return 1;
  }
  return 0;
 }
 writeFileSync(target, text);
 return 0;
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2));
