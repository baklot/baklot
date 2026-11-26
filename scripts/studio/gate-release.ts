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
 * manifests/studio-controls/media/<instrument>.<medium>.json, and only when the manifest validates against the registry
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
import { dirname, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createIsProvenFromRegistry, loadControlsRegistry } from "../../packages/core/src/measurability.ts";
import { validateStudioGateRelease, type StudioGateRelease } from "../../packages/core/src/studio/gate-release.ts";
import { hasStudioReleaseOrderedChecks, type StudioCheckConfirmation } from "../../packages/core/src/studio/check-confirmation.ts";
import { validateStudioMediaControls, type StudioMediaControls } from "../../packages/core/src/studio/media-controls.ts";
import { validateStudioTechnique } from "../../packages/core/src/studio/technique.ts";
import { loadProviderCatalog } from "../../packages/pipeline/src/hosted/provider-catalog.ts";
import { studioDigest } from "../../packages/pipeline/src/hosted/studio/contract.ts";
import { STUDIO_DEPENDENCY_GRAPH, STUDIO_DEPENDENCY_GRAPH_SHA256 } from "../../packages/pipeline/src/hosted/studio/dependency-graph.ts";
import { runDocumentControls, type ControlFileInput } from "../../packages/pipeline/src/hosted/studio/instruments/controls.ts";
import { STUDIO_INSTRUMENTS, type StudioInstrumentDeps, type StudioMediaInstrumentEntry } from "../../packages/pipeline/src/hosted/studio/instruments/index.ts";
import { assemblyEditJudge } from "../../packages/pipeline/src/hosted/studio/instruments/edit-validity-judge.ts";

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
export const CONTROLS_DIR = "manifests/studio-controls";
export const DATA_PATH = "packages/pipeline/src/hosted/studio/release-data.ts";
export const COVERAGE_FLOOR_PATH = "scripts/studio/coverage-floor.json";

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
 // W2-MEASURE delivery slice and its finish.
 "claim-integrity": `${INSTRUMENTS_DIR}/claim-integrity.ts`,
 // The digest is taken over the judge's closure: it imports the instrument and assembly's own build, so a byte of either moves it.
 "edit-validity-buildtimeline": `${INSTRUMENTS_DIR}/edit-validity-judge.ts`,
 "caption-timing-vs-narration-cues": `${INSTRUMENTS_DIR}/caption-timing.ts`,
 "conformance-to-locked-edit": `${INSTRUMENTS_DIR}/conformance.ts`,
 "archive-matches-request": `${INSTRUMENTS_DIR}/media/archive.ts`,
 "package-inspection": `${INSTRUMENTS_DIR}/media/package.ts`,
};

/** The files whose own bytes every implemented instrument's implementation digest covers, whatever its module. */
export const SHARED_IMPLEMENTATION_FILES: readonly string[] = [`${INSTRUMENTS_DIR}/index.ts`, `${INSTRUMENTS_DIR}/controls.ts`];

export const MEDIA_CONTROLS_DIR = `${CONTROLS_DIR}/media`;
export const CONFIRMATIONS_DIR = `${CONTROLS_DIR}/confirmations`;
export const MEDIA_FILES_DIR = `${MEDIA_CONTROLS_DIR}/files`;
export const TOOLS_DIR = "contracts/studio/tools";
const WORKER_DIR = "packages/bridge/inspection-worker";

/**
 * What a worker-run instrument measures through: the worker modules that run its operation (their import closure joins the
 * implementation digest) and the tools whose declared commands those modules run. The command table and the runner every declared
 * command goes through (WORKER_COMMAND_MODULES) join the digest of an instrument that runs a tool, and so does each tool's contract as
 * a leaf, because the registry reads those files at run time and no import reaches them. An instrument whose checks only a model reads
 * runs no worker module and no tool. Every media instrument is listed, and no document instrument is.
 */
export type InstrumentWorker = { readonly modules: readonly string[]; readonly tools: readonly string[]; /** The table that routes the operation to these modules: its own bytes join the digest, so removing or changing a route moves it. */ readonly dispatch?: string };
const PICTURE_WORKER: InstrumentWorker = { modules: [`${WORKER_DIR}/measure-picture-ops.ts`], tools: ["ffmpeg", "ffprobe"], dispatch: `${WORKER_DIR}/measure-picture.ts` };
const SOUND_WORKER: InstrumentWorker = { modules: [`${WORKER_DIR}/measure-sound-ops.ts`], tools: ["ffmpeg", "ffprobe", "whisper"], dispatch: `${WORKER_DIR}/measure-sound.ts` };
const READ_ONLY: InstrumentWorker = { modules: [], tools: [] };
export const INSTRUMENT_WORKERS: Readonly<Record<string, InstrumentWorker>> = {
 "still-decode-dimensions": PICTURE_WORKER,
 "still-forbidden-text": READ_ONLY,
 "still-plate-state": READ_ONLY,
 "container-facts-ffprobe": PICTURE_WORKER,
 "shot-inspection": PICTURE_WORKER,
 "technique-starts-on-still": PICTURE_WORKER,
 "narration-overlap": SOUND_WORKER,
 "audio-duration-transcript-continuity": SOUND_WORKER,
 "score-duration-continuity": SOUND_WORKER,
 "sound-duration-continuity": SOUND_WORKER,
 "audio-cohesion-rendered-mix": SOUND_WORKER,
 "loudness-measured": SOUND_WORKER,
 "archive-matches-request": { modules: [`${WORKER_DIR}/delivery-archive.ts`], tools: [], dispatch: `${WORKER_DIR}/measure-delivery.ts` },
 "package-inspection": { modules: [`${WORKER_DIR}/delivery-package.ts`], tools: ["ffmpeg", "ffprobe"], dispatch: `${WORKER_DIR}/measure-delivery.ts` },
};

/** The worker's own bytes every worker-run instrument's digest covers: the decoder's route into the dispatcher, and the request reader, the file digest checks and the operation dispatch. */
export const SHARED_WORKER_FILES: readonly string[] = [`${WORKER_DIR}/measure.ts`, `${WORKER_DIR}/decode.ts`];

/** The declared command table and the command runner; their import closure joins the digest of every instrument that runs a declared tool. */
export const WORKER_COMMAND_MODULES: readonly string[] = ["packages/pipeline/src/hosted/studio/tools.ts", "packages/bridge/src/tool-command.ts"];

/** A repository file reader, by repository path. The generator reads through it, so a test can change one byte. */
export type SourceReader = (path: string) => Uint8Array;

export type GateReleaseInput = {
 readonly graphSha256: string;
 /** The instruments of the graph's non-human evidence nodes, sorted. */
 readonly graphInstruments: readonly string[];
 /** Every manifest under manifests/studio-controls/, as repository paths and bytes. */
 readonly controls: readonly { readonly file: string; readonly bytes: Uint8Array }[];
 /** Accepted confirmation records, as repository paths and bytes. */
 readonly confirmations?: readonly { readonly file: string; readonly bytes: Uint8Array }[];
 /** Every manifest under manifests/studio-controls/media/ (the .json files), as repository paths and bytes. */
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

/**
 * The files an instrument's implementation digest covers, with their sha256: its module's import closure, the closure of each
 * worker module it measures through, the shared files' own bytes, and for a worker-run instrument the worker's request reader, and
 * when it runs a declared tool the command table and runner (their closure) and each tool's contract.
 */
export function implementationClosure(id: string, module: string, read: SourceReader): Record<string, string> {
 const closure = importClosure(module, read);
 const worker = Object.hasOwn(INSTRUMENT_WORKERS, id) ? INSTRUMENT_WORKERS[id] : undefined;
 const own = (file: string): string => sha256(read(file));
 if (worker !== undefined) {
  for (const entry of worker.modules) Object.assign(closure, importClosure(entry, read));
  if (worker.modules.length > 0) for (const file of SHARED_WORKER_FILES) closure[file] = own(file);
  if (worker.dispatch !== undefined) closure[worker.dispatch] = own(worker.dispatch);
  if (worker.tools.length > 0) {
   for (const entry of WORKER_COMMAND_MODULES) Object.assign(closure, importClosure(entry, read));
   for (const tool of worker.tools) closure[`${TOOLS_DIR}/${tool}.json`] = own(`${TOOLS_DIR}/${tool}.json`);
  }
 }
 for (const file of SHARED_IMPLEMENTATION_FILES) closure[file] = own(file);
 const sorted: Record<string, string> = {};
 for (const path of Object.keys(closure).sort()) sorted[path] = closure[path]!;
 if (Object.hasOwn(sorted, DATA_PATH)) throw new Error(`the closure of ${id} reaches ${DATA_PATH}, which the closure would then digest`);
 return sorted;
}

/** The implementation digest of an instrument: studioDigest over its closure, keys sorted. */
export function implementationDigest(id: string, module: string, read: SourceReader): string {
 return studioDigest(implementationClosure(id, module, read));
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

export type CoverageFloor = Readonly<Record<string, readonly string[]>>;

/** Parse a floor strictly so malformed or duplicate checks never become an empty baseline. */
export function parseCoverageFloor(value: unknown): CoverageFloor {
 if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error("invalid coverage floor");
 const result: Record<string, string[]> = {};
 for (const [key, checks] of Object.entries(value)) {
  if (!/^[a-z][a-z0-9-]*\.(document|image|photoreal|cel_animation|audio)$/.test(key) || !Array.isArray(checks)) throw new Error(`invalid coverage floor entry: ${key}`);
  const parsed: string[] = [];
  for (const check of checks as unknown[]) {
   if (typeof check !== "string" || !/^[a-z][a-z0-9_-]*$/.test(check)) throw new Error(`invalid coverage floor entry: ${key}`);
   const previous = parsed[parsed.length - 1];
   if (previous !== undefined && previous >= check) throw new Error(`unsorted or duplicate coverage floor entry: ${key}`);
   parsed.push(check);
  }
  result[key] = parsed;
 }
 return result;
}

/** A check is covered only when the same manifest has both expected outcomes for it. */
export function mediaCoverage(items: readonly { readonly file: string; readonly bytes: Uint8Array }[]): CoverageFloor {
 const result: Record<string, string[]> = {};
 for (const item of items) {
  const parsed = validateStudioMediaControls(parseJson(item.bytes));
  if (!parsed.valid) continue;
  const manifest = parsed.value, key = `${manifest.instrument}.${manifest.medium}`;
  if (item.file !== `${MEDIA_CONTROLS_DIR}/${key}.json` || Object.hasOwn(result, key)) throw new Error(`invalid or duplicate media set: ${item.file}`);
  result[key] = [...new Set(manifest.controls.map((control) => control.check))].filter((check) =>
   manifest.controls.some((control) => control.check === check && control.expect === "pass")
   && manifest.controls.some((control) => control.check === check && control.expect === "not_pass")).sort();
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

/** Read only the trusted commit's floor, or its media sets during the one-time bootstrap. */
export function floorAtRef(ref: string, git: (args: readonly string[]) => string = (args) =>
 execFileSync("git", args, { cwd: REPO_ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })): { floor: CoverageFloor | null; media?: CoverageFloor } {
 if (!ref || ref.startsWith("-") || /[\s:]/.test(ref)) throw new Error("invalid coverage base ref");
 const commit = git(["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`]).trim();
 if (!/^[a-f0-9]{40,64}$/.test(commit)) throw new Error("invalid coverage base commit");
 const hasFloor = git(["ls-tree", "--name-only", commit, "--", COVERAGE_FLOOR_PATH]).trim() === COVERAGE_FLOOR_PATH;
 if (hasFloor) return { floor: parseCoverageFloor(JSON.parse(git(["show", `${commit}:${COVERAGE_FLOOR_PATH}`]))) };
 const names = git(["ls-tree", "-r", "--name-only", "-z", commit, "--", MEDIA_CONTROLS_DIR]).split("\0")
  .filter((path) => /^manifests\/studio-controls\/media\/[^/]+\.json$/.test(path)).sort();
 const media = names.map((file) => ({ file, bytes: Buffer.from(git(["show", `${commit}:${file}`])) }));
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
  const module = Object.hasOwn(INSTRUMENT_MODULES, id) ? INSTRUMENT_MODULES[id] : undefined;
  if (module === undefined) throw new Error(`implemented instrument ${id} has no module in INSTRUMENT_MODULES`);
  if ((entry.kind === "media") !== Object.hasOwn(INSTRUMENT_WORKERS, id)) {
   throw new Error(entry.kind === "media" ? `media instrument ${id} has no worker declaration in INSTRUMENT_WORKERS` : `document instrument ${id} has a worker declaration in INSTRUMENT_WORKERS`);
  }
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

const HEADER = [
 "// Generated by scripts/studio/gate-release.ts from manifests/studio-controls/ and the instrument registry. Do not edit.",
 'import type { StudioGateRelease } from "../../../../core/src/studio/gate-release.ts";',
 "",
 "/** The gate release the process runs (L54): the graph sha, and per instrument its implementation digest and the digest of each control set it has. */",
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
  mediaControls: manifests(MEDIA_CONTROLS_DIR),
  coverageFloor: parseCoverageFloor(parseJson(readRepo(COVERAGE_FLOOR_PATH))),
  techniques: readdirSync(resolve(REPO_ROOT, TECHNIQUES_DIR)).filter((name) => name.endsWith(".json")).sort().map((name) => `${TECHNIQUES_DIR}/${name}`),
  read: readRepo,
  deps: { isProven: createIsProvenFromRegistry(loadControlsRegistry()), catalog: loadProviderCatalog().entries, editJudge: assemblyEditJudge },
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
