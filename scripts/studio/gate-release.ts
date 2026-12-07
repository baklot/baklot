/**
 * Generates packages/pipeline/src/hosted/studio/release-data.ts: STUDIO_GATE_RELEASE (Phase D slice B5, decision L54).
 *
 *   bun scripts/studio/gate-release.ts           writes the generated file
 *   bun scripts/studio/gate-release.ts --check   exits 1 when the committed file differs from the generated text
 *
 * The release names the graph sha. For each instrument of the graph's non-human evidence nodes it carries the digest of
 * the instrument's implementation: the sha256 of each file in its module's local import closure, as one studioDigest. A
 * worker-run (media) instrument's digest also covers the closure of the worker modules it measures through, the worker's
 * request reader and the contract of each tool those modules run, so a change in the worker cannot leave a set confirmed on
 * code it was never confirmed on.
 * An implemented document instrument also carries `controls.document`, the sha256 of its control file, and only when the B4
 * runner reports every control of that file as met. A media instrument carries `controls[medium]`, the sha256 of
 * the linked pack's media controls, and only when the manifest validates against the registry
 * entry, every check it covers has at least one example that must pass and one that must fail, and every file it names is
 * present as its digest and size. Running the examples needs the worker's tools and speech models, so the test suite runs
 * them (media-controls.test.ts), not this generator. Everything else is `{implementationDigest: null, controls: {}}`.
 *
 * Pure apart from the reader the caller passes in: renderGateRelease maps the same inputs to the same text, so a second
 * run over the same sources is byte-identical.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createIsProvenFromRegistry, loadControlsRegistry } from "../../packages/core/src/measurability.ts";
import { validateStudioGateRelease, type StudioGateRelease } from "../../packages/core/src/studio/gate-release.ts";
import { hasStudioReleaseOrderedChecks, type StudioCheckConfirmation } from "../../packages/core/src/studio/check-confirmation.ts";
import { validateStudioMediaControls, type StudioMediaControls } from "../../packages/core/src/studio/media-controls.ts";
import { validateStudioTechnique } from "../../packages/core/src/studio/technique.ts";
import { manifestCoverage, parseCoverageFloor, type CoverageFloor } from "../../packages/core/src/studio/coverage-floor.ts";
import { loadProviderCatalog } from "../../packages/pipeline/src/hosted/provider-catalog.ts";
import { studioDigest } from "../../packages/pipeline/src/hosted/studio/contract.ts";
import { STUDIO_DEPENDENCY_GRAPH, STUDIO_DEPENDENCY_GRAPH_SHA256 } from "../../packages/pipeline/src/hosted/studio/dependency-graph.ts";
import { runDocumentControls, type ControlFileInput } from "../../packages/pipeline/src/hosted/studio/instruments/controls.ts";
import { STUDIO_INSTRUMENTS, type StudioInstrumentDeps, type StudioMediaInstrumentEntry } from "../../packages/pipeline/src/hosted/studio/instruments/index.ts";
import { packManifest, packRoot } from "../../packages/pipeline/src/hosted/studio/pack-link.ts";
import { loadStudioPack, studioGateControlsDir } from "../../packages/pipeline/src/hosted/studio/pack/load.ts";
import type { StudioPackManifest } from "../../packages/pipeline/src/hosted/studio/pack/api.ts";
import { importClosure } from "../../packages/pipeline/src/hosted/studio/pack/closure.ts";
export { importClosure } from "../../packages/pipeline/src/hosted/studio/pack/closure.ts";
const instrumentDeclarations: StudioPackManifest["instruments"] = packManifest.instruments;

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
export const CONTROLS_DIR = resolve(packRoot(), "controls");
export const DATA_PATH = resolve(packRoot(), "release.json");
export const COVERAGE_FLOOR_PATH = resolve(packRoot(), "content/coverage-floor.json");


export const MEDIA_CONTROLS_DIR = `${CONTROLS_DIR}/media`;
export const CONFIRMATIONS_DIR = `${CONTROLS_DIR}/confirmations`;
export const MEDIA_FILES_DIR = `${MEDIA_CONTROLS_DIR}/files`;
export const TOOLS_DIR = "contracts/studio/tools";

/** A repository file reader, by repository path. The generator reads through it, so a test can change one byte. */
export type SourceReader = (path: string) => Uint8Array;

export type GateReleaseInput = {
 readonly graphSha256: string;
 /** The instruments of the graph's non-human evidence nodes, sorted. */
 readonly graphInstruments: readonly string[];
 /** Every manifest under the linked pack's controls directory. */
 readonly controls: readonly { readonly file: string; readonly bytes: Uint8Array }[];
 /** Accepted confirmation records, as repository paths and bytes. */
 readonly confirmations?: readonly { readonly file: string; readonly bytes: Uint8Array }[];
 /** Every manifest under the linked pack's media controls directory. */
 readonly mediaControls: readonly { readonly file: string; readonly bytes: Uint8Array }[];
 /** The least coverage preserved from the committed media sets. */
 readonly coverageFloor?: CoverageFloor;
 /** The control media each non-human instrument's graph nodes list, by instrument. */
 readonly graphMedia: Readonly<Record<string, readonly string[]>>;
 readonly techniques: readonly string[];
 readonly read: SourceReader;
 readonly deps: StudioInstrumentDeps;
};

type InstrumentRelease = StudioGateRelease["instruments"][string];


const decoder = new TextDecoder();


export function implementationClosure(id: string, module: string, read: SourceReader): Record<string, string> {
 const closure = importClosure(`pack:${module}`, read);
 const worker = instrumentDeclarations[id]?.worker;
 if (worker !== undefined) Object.assign(closure, importClosure(`pack:${worker}`, read));
 for (const file of ["packages/pipeline/src/hosted/studio/instruments/index.ts", "packages/pipeline/src/hosted/studio/instruments/controls.ts"]) {
  const name = `engine:${file}`;
  closure[name] = sha256(read(name));
 }
 return Object.fromEntries(Object.entries(closure).sort(([a], [b]) => a.localeCompare(b)));
}

export function implementationDigest(id: string, module: string, read: SourceReader): string {
 return studioDigest(implementationClosure(id, module, read));
}

export const TECHNIQUES_DIR = resolve(packRoot(), "content/techniques");
const TECHNIQUE_INDEX = "pack:checks/techniques/index.ts";

export function techniqueImplementationDigests(read: SourceReader, manifests: readonly string[]): Readonly<Record<string, string>> {
 const result: Record<string, string> = {};
 const indexDigest = sha256(read(TECHNIQUE_INDEX));
 for (const file of [...manifests].sort()) {
  const parsed = validateStudioTechnique(parseJson(read(file)));
  if (!parsed.valid || file !== `${TECHNIQUES_DIR}/${parsed.value.id}.json`) throw new Error(`invalid technique manifest: ${file}`);
  if (parsed.value.implementation === null) continue;
  const path = parsed.value.implementation.module;
  if (!/^checks\/techniques\/[a-z][a-z0-9-]*\.ts$/.test(path)) throw new Error(`invalid technique module: ${path}`);
  const closure = importClosure(`pack:${path}`, read);
  closure[TECHNIQUE_INDEX] = indexDigest;
  result[parsed.value.id] = studioDigest(Object.fromEntries(Object.entries(closure).sort(([a], [b]) => a.localeCompare(b))));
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

export { parseCoverageFloor, coverageGaps, type CoverageFloor } from "../../packages/core/src/studio/coverage-floor.ts";

/** A check is covered only when the same manifest has both expected outcomes for it. */
export function mediaCoverage(items: readonly { readonly file: string; readonly bytes: Uint8Array }[]): CoverageFloor {
 const result: Record<string, string[]> = {};
 for (const item of items) {
  const parsed = validateStudioMediaControls(parseJson(item.bytes));
  if (!parsed.valid) continue;
  const manifest = parsed.value, key = `${manifest.instrument}.${manifest.medium}`;
  if (item.file !== `${MEDIA_CONTROLS_DIR}/${key}.json` || Object.hasOwn(result, key)) throw new Error(`invalid or duplicate media set: ${item.file}`);
  result[key] = [...manifestCoverage(manifest)];
 }
 return Object.fromEntries(Object.entries(result).sort(([a], [b]) => a.localeCompare(b)));
}

/** Refuse removal of any named set or previously covered check. */
export function assertCoverageFloor(floor: CoverageFloor, coverage: CoverageFloor): void {
 const missing: string[] = [];
 for (const [set, checks] of Object.entries(floor)) {
  if (!Object.hasOwn(coverage, set)) { missing.push(`${set}: missing set`); continue; }
  for (const check of checks) if (!coverage[set]?.includes(check)) missing.push(`${set}: ${check}`);
 }
 if (missing.length > 0) throw new Error(`coverage floor dropped checks: ${missing.join(", ")}`);
}

/** Regeneration is allowed only when it keeps the entire prior floor. */
export function updatedCoverageFloor(floor: CoverageFloor, items: readonly { readonly file: string; readonly bytes: Uint8Array }[]): CoverageFloor {
 const coverage = mediaCoverage(items);
 assertCoverageFloor(floor, coverage);
 return coverage;
}

/** The first floor must exactly reproduce the base tree; all later floors may only grow. */
export function assertCoverageFloorBase(current: CoverageFloor, base: CoverageFloor | null, baseMedia?: CoverageFloor): void {
 if (base !== null) { assertCoverageFloor(base, current); return; }
 if (baseMedia === undefined) throw new Error("base floor and base media are unavailable");
 assertCoverageFloor(baseMedia, current);
 assertCoverageFloor(current, baseMedia);
}

/** Where a base commit from before the floor and the media sets moved into the house pack kept them. */
const LEGACY_COVERAGE_FLOOR_PATH = "contracts/studio/coverage-floor.json";
const LEGACY_MEDIA_CONTROLS_DIR = "manifests/studio-controls/media";

/** Read only the trusted commit's floor, or its media sets during the one-time bootstrap. */
export function floorAtRef(ref: string, git: (args: readonly string[]) => string = (args) =>
 execFileSync("git", args, { cwd: REPO_ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })): { floor: CoverageFloor | null; media?: CoverageFloor } {
 if (!ref || ref.startsWith("-") || /[\s:]/.test(ref)) throw new Error("invalid coverage base ref");
 const commit = git(["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`]).trim();
 if (!/^[a-f0-9]{40,64}$/.test(commit)) throw new Error("invalid coverage base commit");
 for (const path of [relative(REPO_ROOT, COVERAGE_FLOOR_PATH), LEGACY_COVERAGE_FLOOR_PATH]) {
  if (git(["ls-tree", "--name-only", commit, "--", path]).trim() === path) return { floor: parseCoverageFloor(JSON.parse(git(["show", `${commit}:${path}`]))) };
 }
 const media: { file: string; bytes: Buffer }[] = [];
 for (const directory of [relative(REPO_ROOT, MEDIA_CONTROLS_DIR), LEGACY_MEDIA_CONTROLS_DIR]) {
  const names = git(["ls-tree", "-r", "--name-only", "-z", commit, "--", directory]).split("\0")
   .filter((path) => path.startsWith(`${directory}/`) && /^[^/]+\.json$/.test(path.slice(directory.length + 1))).sort();
  for (const path of names) media.push({ file: `${MEDIA_CONTROLS_DIR}/${path.slice(directory.length + 1)}`, bytes: Buffer.from(git(["show", `${commit}:${path}`])) });
  if (media.length > 0) break;
 }
 if (media.length === 0) throw new Error("base has no media sets for coverage bootstrap");
 for (const item of media) if (!validateStudioMediaControls(parseJson(item.bytes)).valid) throw new Error(`invalid base media set: ${item.file}`);
 return { floor: null, media: mediaCoverage(media) };
}

const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

function readOptional(read: SourceReader, path: string): Uint8Array | undefined {
 try {
  return read(path);
 } catch {
  return undefined;
 }
}

/**
 * Whether a media control set is whole: it covers checks of this entry only, each check it covers has at least one example that
 * must pass and one that must fail, and each file an example names is there as its digest and size. A measurement set covers the
 * checks a tool measures; a read set covers the checks a model reads.
 */
function mediaControlsComplete(entry: StudioMediaInstrumentEntry, manifest: StudioMediaControls, read: SourceReader): boolean {
 const covered = Object.keys(entry.labels).filter((check) => entry.judged.includes(check) === (manifest.kind === "read"));
 if (covered.length === 0 || manifest.controls.some((control) => !covered.includes(control.check))) return false;
 for (const check of covered) {
  const own = manifest.controls.filter((control) => control.check === check);
  if (!own.some((control) => control.expect === "pass") || !own.some((control) => control.expect === "not_pass")) return false;
 }
 for (const control of manifest.controls) {
  for (const file of control.subject.media) {
   const bytes = readOptional(read, `${MEDIA_FILES_DIR}/${file.sha256.slice("sha256:".length)}`);
   if (bytes === undefined || bytes.length !== file.bytes || `sha256:${sha256(bytes)}` !== file.sha256) return false;
  }
 }
 return true;
}

/** The control digest of each medium an instrument has a whole set for: the sha256 of the manifest's bytes, keys in medium order. */
function mediaControlDigests(id: string, entry: StudioMediaInstrumentEntry, input: GateReleaseInput): Record<string, string> {
 const sets: Record<string, string> = {};
 const listed = input.graphMedia[id] ?? [];
 for (const item of input.mediaControls) {
  const parsed = validateStudioMediaControls(parseJson(item.bytes));
  if (!parsed.valid || parsed.value.instrument !== id) continue;
  const manifest = parsed.value;
  // One file per instrument and medium, named for them; a medium no graph node of the instrument lists is not one it is judged in.
  if (item.file !== `${MEDIA_CONTROLS_DIR}/${id}.${manifest.medium}.json` || !listed.includes(manifest.medium) || Object.hasOwn(sets, manifest.medium)) continue;
  if (mediaControlsComplete(entry, manifest, input.read)) sets[manifest.medium] = `sha256:${sha256(item.bytes)}`;
 }
 return Object.fromEntries(Object.entries(sets).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

/** Resolve one accepted set without trusting its filename, contents, or digest independently. */
function confirmedArming(input: GateReleaseInput, file: string, bytes: Uint8Array): {
 confirmation: StudioCheckConfirmation; manifest: StudioMediaControls; manifestDigest: string
} {
 const raw = parseJson(bytes);
 if (!hasStudioReleaseOrderedChecks(raw)) throw new Error(`invalid or unsorted confirmation: ${file}`);
 const confirmation = raw;
 const { instrument, medium, checks, judge } = confirmation;
 if (file !== `${CONFIRMATIONS_DIR}/${instrument}.${medium}.json`) throw new Error(`confirmation filename does not match its set: ${file}`);
 if (!input.graphInstruments.includes(instrument) || !(input.graphMedia[instrument] ?? []).includes(medium)) {
  throw new Error(`confirmation names an unknown instrument or medium: ${instrument}.${medium}`);
 }
 const path = `${MEDIA_CONTROLS_DIR}/${instrument}.${medium}.json`;
 const matching = input.mediaControls.filter((item) => item.file === path);
 if (matching.length !== 1) throw new Error(`confirmation has no unique media set: ${instrument}.${medium}`);
 const item = matching[0];
 if (item === undefined) throw new Error(`confirmation has no media set: ${instrument}.${medium}`);
 const parsed = validateStudioMediaControls(parseJson(item.bytes));
 if (!parsed.valid || parsed.value.instrument !== instrument || parsed.value.medium !== medium) {
  throw new Error(`invalid media set for confirmation: ${instrument}.${medium}`);
 }
 const manifest = parsed.value;
 const manifestDigest = `sha256:${sha256(item.bytes)}`;
 if (manifestDigest !== confirmation.manifestDigest) throw new Error(`confirmation manifest digest mismatch: ${instrument}.${medium}`);
 const expected = studioDigest({
  schema: "studio-check-confirmation-v1", instrument, medium, manifestDigest, runId: confirmation.runId,
  runDigest: confirmation.runDigest, checks, judge,
 });
 if (confirmation.recordDigest !== expected) throw new Error(`confirmation record digest mismatch: ${instrument}.${medium}`);
 const entry = STUDIO_INSTRUMENTS[instrument];
 if (entry === undefined) throw new Error(`confirmation has no registered executor: ${instrument}.${medium}`);
 if (checks.length === 0 || checks.some((check) => !Object.hasOwn(entry.labels, check))) throw new Error(`confirmation names unknown checks: ${instrument}.${medium}`);
 for (const check of checks) {
  const examples = manifest.controls.filter((control) => control.check === check);
  if (!examples.some((control) => control.expect === "pass") || !examples.some((control) => control.expect === "not_pass")) {
   throw new Error(`confirmation lacks good and bad examples for ${instrument}.${medium}.${check}`);
  }
 }
 const needsJudge = entry.kind === "media" && checks.some((check) => entry.judged.includes(check));
 if ((judge !== null) !== needsJudge) throw new Error(`confirmation has the wrong judge for ${instrument}.${medium}`);
 if (judge !== null) {
  const offer = input.deps.catalog?.find((candidate) => candidate.provider === judge.model.provider && candidate.model === judge.model.model);
  if (offer === undefined) throw new Error(`confirmation names an unknown judge: ${instrument}.${medium}`);
  const identity = offer.identity !== undefined && "value" in offer.identity ? offer.identity.value.id : null;
  if (judge.identity !== identity) throw new Error(`confirmation judge identity mismatch: ${instrument}.${medium}`);
 }
 return { confirmation, manifest, manifestDigest };
}

/** Pure: the release value for the given inputs. Throws when an implemented instrument has no module or no worker declaration, or the result does not validate. */
export function buildGateRelease(input: GateReleaseInput): StudioGateRelease {
 if (input.coverageFloor !== undefined) assertCoverageFloor(input.coverageFloor, mediaCoverage(input.mediaControls));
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
  const module = instrumentDeclarations[id]?.module;
  if (module === undefined) throw new Error(`implemented instrument ${id} has no module declaration`);
  if (entry.kind !== "media" && instrumentDeclarations[id]?.worker !== undefined) throw new Error(`document instrument ${id} has a worker declaration`);
  if (entry.kind === "media") {
   instruments[id] = { implementationDigest: implementationDigest(id, module, input.read), controls: mediaControlDigests(id, entry, input) };
   continue;
  }
  const own = outcome.files.filter((file) => file.instrument === id);
  const met = own.length === 1 && own[0]!.met;
  const manifest = met ? input.controls.find((item) => item.file === own[0]!.file) : undefined;
  instruments[id] = {
   implementationDigest: implementationDigest(id, module, input.read),
   controls: manifest === undefined ? {} : { document: `sha256:${sha256(manifest.bytes)}` },
  };
 }
 for (const item of input.confirmations ?? []) {
  const { confirmation, manifestDigest } = confirmedArming(input, item.file, item.bytes);
  const { instrument, medium, callId, recordDigest, checks, judge } = confirmation;
  const existing = instruments[instrument];
  if (existing === undefined || existing.armed?.[medium] !== undefined) throw new Error(`duplicate or unknown confirmation: ${instrument}.${medium}`);
  instruments[instrument] = {
   ...existing,
   controls: { ...existing.controls, [medium]: manifestDigest },
   armed: { ...existing.armed, [medium]: { confirmation: { callId, recordDigest }, checks, judge } },
  };
 }
 const release: StudioGateRelease = { schemaVersion: 1, graphSha256: input.graphSha256, instruments };
 const checked = validateStudioGateRelease(release);
 if (!checked.valid) throw new Error(`the generated release does not validate: ${JSON.stringify(checked.failures)}`);
 return release;
}



/** Pure: the exact text of the generated module for the given inputs. One-space indentation, as hosted/studio files use. */
export function renderGateRelease(input: GateReleaseInput): string {
 return `${JSON.stringify({ gate: buildGateRelease(input), techniqueImplementationDigests: techniqueImplementationDigests(input.read, input.techniques) }, null, 2)}\n`;
}

/** The reader over the repository on disk. */
export const readRepo: SourceReader = (path) => {
 if (path.startsWith("engine:")) return readFileSync(resolve(REPO_ROOT, path.slice(7)));
 if (path.startsWith("pack:")) return readFileSync(resolve(packRoot(), path.slice(5)));
 return readFileSync(resolve(REPO_ROOT, path));
};

/** The inputs of the repository as committed: the graph constant, every manifest on disk, the real registry and catalog. */
export function repoInput(): GateReleaseInput {
 const instrumentNodes = STUDIO_DEPENDENCY_GRAPH.evidence.filter((node) => node.authority !== "human");
 const graphInstruments = [...new Set(instrumentNodes.map((node) => node.instrument))].sort();
 const graphMedia: Record<string, string[]> = {};
 for (const node of instrumentNodes) graphMedia[node.instrument] = [...new Set([...(graphMedia[node.instrument] ?? []), ...node.media])].sort();
 const manifests = (directory: string) => readdirSync(resolve(REPO_ROOT, directory))
  .filter((name) => name.endsWith(".json"))
  .sort()
  .map((name) => ({ file: `${directory}/${name}`, bytes: readFileSync(resolve(REPO_ROOT, directory, name)) }));
 return {
  graphSha256: STUDIO_DEPENDENCY_GRAPH_SHA256,
  graphInstruments,
  graphMedia,
  // The confirmer list is the Checks screens' authorization data, not a control set: it never reaches the release.
  controls: manifests(CONTROLS_DIR).filter((item) => item.file !== `${CONTROLS_DIR}/confirmers.json`),
  confirmations: existsSync(resolve(REPO_ROOT, CONFIRMATIONS_DIR)) ? manifests(CONFIRMATIONS_DIR) : [],
  mediaControls: existsSync(MEDIA_CONTROLS_DIR) ? manifests(MEDIA_CONTROLS_DIR) : [],
  coverageFloor: parseCoverageFloor(parseJson(readRepo(COVERAGE_FLOOR_PATH))),
  techniques: readdirSync(resolve(REPO_ROOT, TECHNIQUES_DIR)).filter((name) => name.endsWith(".json")).sort().map((name) => `${TECHNIQUES_DIR}/${name}`),
  read: readRepo,
  deps: { isProven: createIsProvenFromRegistry(loadControlsRegistry(studioGateControlsDir())), catalog: loadProviderCatalog().entries, editJudge: loadStudioPack().code.hooks.editValidityJudge },
 };
}

function main(argv: readonly string[]): number {
 const input = repoInput();
 const floor = input.coverageFloor;
 if (floor === undefined) throw new Error("coverage floor is missing");
 const coverage = mediaCoverage(input.mediaControls);
 assertCoverageFloor(floor, coverage);
 const baseIndex = argv.indexOf("--floor-base");
 if (baseIndex >= 0) {
  const ref = argv[baseIndex + 1];
  if (ref === undefined || ref.startsWith("--")) throw new Error("--floor-base needs a ref");
  const base = floorAtRef(ref);
  assertCoverageFloorBase(floor, base.floor, base.media);
 }
 if (argv.includes("--update-floor")) {
  writeFileSync(resolve(REPO_ROOT, COVERAGE_FLOOR_PATH), `${JSON.stringify(updatedCoverageFloor(floor, input.mediaControls), null, 2)}\n`);
  return 0;
 }
 const target = resolve(REPO_ROOT, DATA_PATH);
 const text = renderGateRelease(input);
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
