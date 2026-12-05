#!/usr/bin/env bun
// Decides what the verify job of pr.yml has to run for a change, from the files that differ between the last tree that
// passed and this one. The rule (rulebook "ci-runs-only-what-changed"): a check runs when a file it reads changed; it runs
// in full when proof is missing (no passing record, a file nothing maps, a shared file); every decision is printed.
//
// Reads are found three ways, all static, none of them executed:
//   1. import graph:   import / export-from / require / import() specifiers, resolved to tracked files (workspace packages
//                      through their package.json "exports").
//   2. path literals:  a quoted string, or a run of quoted strings joined as path segments, that names a tracked file or a
//                      directory (every file below it). A dangling import counts too, so a deleted file still reaches its
//                      importers.
//   3. declared inputs: STEP_ENTRIES below, and FULL_RUN_PATTERNS for what no graph can show (lockfile, tsconfig, test
//                      preload, CI definitions, contracts, manifests, migrations, generated files).
// A changed file nothing reads, and that is not declared inert, is unmapped and gets the full run. Selection never narrows
// below what the graph proves: every edge is a over-approximation (a comment that names a file is an edge).
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { posix } from "node:path";

export type StepName = "tests" | "product" | "validate" | "path" | "otio" | "studioPath" | "lanes" | "broker" | "studioImage";

/** The entry files each step starts from. A step runs when any of these, or a file it reaches, changed. */
export const STEP_ENTRIES: Readonly<Record<Exclude<StepName, "tests">, readonly string[]>> = {
  // scripts/ci-blender-probe.py is the gate's wrapper and a full-run pattern; the two validators are the step itself.
  product: ["packages/product3d/validate/test_scene_records.py", "packages/product3d/validate/prove_turntable.py"],
  validate: ["packages/cli/src/verbs/pipeline.ts"],
  path: ["packages/cli/src/path.ts"],
  otio: ["packages/cli/src/otio-proof.ts"],
  studioPath: ["apps/studio/build.ts", "apps/studio/proof/path.ts"],
  lanes: ["apps/studio/build.ts", "apps/studio/proof/lanes.ts"],
  broker: ["packages/bridge/media-fetch-broker/server.mjs", "packages/bridge/media-fetch-broker/document.mjs", "packages/bridge/media-fetch-broker/server.test.mjs", "packages/bridge/media-fetch-broker/document.test.mjs"],
  // What the studio image builds copy from the context (apps/studio/Dockerfile, Dockerfile, packages/bridge/*.Dockerfile).
  studioImage: [],
};

/** Inputs the graph cannot show for a step, declared by hand: a change under one of these gives the step a run. */
export const STEP_INPUTS: Readonly<Partial<Record<StepName, readonly RegExp[]>>> = {
  product: [/^packages\/product3d\//],
  broker: [/^packages\/bridge\/media-fetch-broker\//],
  studioPath: [/^apps\/studio\//],
  lanes: [/^apps\/studio\//],
};

/**
 * Changed files that nothing in the tree reads, and that need no full run, because another job owns them. These are the
 * paths infra/studio/change-scope.sh already keeps off the macOS suite: studio infrastructure and the site (studio-infra.yml,
 * site.yml run their tests on Linux), the workflows those jobs live in, root markdown, and documentation (which the scope
 * script keeps off the suite unless code names it).
 */
export const OWNED_ELSEWHERE: readonly RegExp[] = [
  /^infra\/studio\//,
  /^site\//,
  /^\.github\/workflows\/[^/]+\.yml$/,
  /^[^/]+\.md$/,
  /^(NOTICE|\.gitignore)$/,
  /^docs\//,
];

/** Path globs (as RegExp) whose change gives the studio-image job a run: everything an image build COPYs. */
export const STUDIO_IMAGE_INPUTS: readonly RegExp[] = [
  /^apps\/studio\//,
  /^packages\//,
  /^contracts\//,
  /^manifests\//,
  /^factories\//,
  /^(package\.json|bun\.lock|tsconfig\.json|tsconfig\.base\.json|Dockerfile|\.dockerignore)$/,
  /^\.github\/workflows\/pr\.yml$/,
];

/**
 * The explicit request for the whole suite on a pull request: a pull request that changes this file asks for a full run. It is read from the pull request's OWN diff (its
 * merge commit against its first parent), by the planner (the --merge-parent argument below) and by the trusted gate, never from the diff against the last green tree,
 * which the baseline decides and which can hide the change. The file is free text and is not part of the verification harness (scripts/ci-proven.ts). The file is also in
 * FULL_RUN_PATTERNS, so a baseline diff that shows it is ordinary scoping that runs everything; it is not read as a request.
 */
export const FULL_RUN_REQUEST = "ci/full-run-request";
export const fullRunRequested = (mergeDiff: readonly string[]): boolean => mergeDiff.includes(FULL_RUN_REQUEST);

/** A change to any of these gives the full run. What no import or path literal can show, or what every test depends on. */
export const FULL_RUN_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/^\.github\/(workflows\/(pr|ci-gate|studio-deploy)\.yml|CODEOWNERS)$/, "the CI definition"],
  // A local action (every file of it) and the scripts and data the verify jobs run are read by no test and no import, so only a full run proves them.
  [/^\.github\/actions\//, "a local action the CI jobs use"],
  [/^scripts\/ci\//, "a script or data file the verify jobs run"],
  [/^ci\/full-run-request$/, "the explicit full-run request file"],
  [/^(package\.json|bun\.lock|bunfig\.toml|tsconfig[^/]*\.json|Dockerfile|\.dockerignore)$/, "root build and dependency configuration"],
  [/(^|\/)(package\.json|package-lock\.json|tsconfig[^/]*\.json)$/, "a workspace manifest or tsconfig"],
  [/^scripts\/(ci-|run-|otio-|verify-otio)/, "a script the CI itself runs"],
  [/^infra\/studio\/change-scope(\.test)?\.sh$/, "the scope rules"],
  [/^packages\/core\/test\/setup\.ts$/, "the test preload"],
  // contracts/studio/** is read by the studio's own code and tests, which the graph reaches. Every other contract is shared
  // across packages and deployables, and some reach images no test builds.
  [/^contracts\/(?!studio\/)/, "a shared contract"],
  [/^manifests\//, "release and gate data"],
  [/(^|\/)migrations?\//, "a migration"],
  [/(^|\/)generated\/|\.generated\./, "a generated file"],
  [/^packages\/[^/]+\/(test|src)\/.*fixtures?\/.*\.(snap|lock)$/, "a snapshot"],
];

/** Code files the import graph reads. Everything else is a leaf, found only through a path literal. */
const CODE_EXTENSION = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const RESOLVE_SUFFIXES = ["", ".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".json", "/index.ts", "/index.tsx", "/index.js", "/index.mjs"];

/** The files bun test discovers (the same name rules as infra/studio/change-scope.sh), minus bunfig's *.live.test.ts and the private/ folder. */
export function isTestFile(path: string): boolean {
  const name = posix.basename(path);
  if (path.startsWith("private/")) return false;
  if (/\.live\.test\.[a-z]+$/i.test(name)) return false;
  return /(\.|_)(test|spec)\.(ts|tsx|js|jsx|mjs|cjs|mts|cts)$/i.test(name);
}

export interface Repo {
  readonly files: readonly string[];
  read(path: string): string;
}

export function repoFromGit(root: string): Repo {
  const out = execFileSync("git", ["ls-files", "-z"], { cwd: root, maxBuffer: 1 << 28 }).toString("utf8");
  const files = out.split("\0").filter((f) => f !== "").sort();
  return { files, read: (path) => readFileSync(posix.join(root, path), "utf8") };
}

export interface TreeEntry { readonly mode: string; readonly type: string; readonly sha: string; readonly path: string }

/**
 * Parses `git ls-tree -r -z`: records end in NUL, and each is `<mode> <type> <sha>\t<path>`. The path is the only part that can hold a
 * newline or a tab, and it comes last, so the first tab ends the header. A malformed record is an error, never skipped.
 */
export function parseTreeListing(listing: string): TreeEntry[] {
  const entries: TreeEntry[] = [];
  for (const record of listing.split("\0")) {
    if (record === "") continue;
    const tab = record.indexOf("\t");
    const header = tab === -1 ? [] : record.slice(0, tab).split(" ");
    if (header.length !== 3 || !/^[0-9a-f]{40,64}$/.test(header[2] as string)) throw new Error("malformed git ls-tree record");
    entries.push({ mode: header[0] as string, type: header[1] as string, sha: header[2] as string, path: record.slice(tab + 1) });
  }
  return entries;
}

/**
 * Parses `git cat-file --batch` output for the object ids that were asked for, in order. Each answer is `<sha> <type> <size>\n`, the
 * content, and a newline. The request is object ids, which never hold a newline, so no filename can shift the answers; an answer for
 * another object, a missing object or a short read is an error.
 */
export function parseBatch(output: Buffer, shas: readonly string[]): Map<string, string> {
  const contents = new Map<string, string>();
  let pos = 0;
  for (const sha of shas) {
    const newline = output.indexOf(10, pos);
    if (newline === -1) throw new Error("git cat-file ended before every object was answered");
    const [answered, kind, size] = output.subarray(pos, newline).toString("utf8").split(" ");
    if (answered !== sha || kind !== "blob" || !/^\d+$/.test(size ?? "")) throw new Error(`git cat-file answered ${JSON.stringify(answered)} for ${sha}`);
    const length = Number(size);
    if (newline + 1 + length + 1 > output.length) throw new Error(`git cat-file returned a short blob for ${sha}`);
    contents.set(sha, output.subarray(newline + 1, newline + 1 + length).toString("utf8"));
    pos = newline + 1 + length + 1;
  }
  if (pos !== output.length) throw new Error("git cat-file returned more than was asked for");
  return contents;
}

/** The tree of a commit, read without checking it out. Only code and JSON are read: those are what the graph looks at. */
export function repoFromRev(root: string, rev: string): Repo {
  const entries = parseTreeListing(execFileSync("git", ["ls-tree", "-r", "-z", rev], { cwd: root, maxBuffer: 1 << 28 }).toString("utf8")).filter((entry) => entry.type === "blob");
  const files = entries.map((entry) => entry.path).sort();
  const readable = entries.filter((entry) => CODE_EXTENSION.test(entry.path) || entry.path.endsWith(".json"));
  const shas = [...new Set(readable.map((entry) => entry.sha))];
  const output = execFileSync("git", ["cat-file", "--batch"], { cwd: root, input: shas.map((sha) => `${sha}\n`).join(""), maxBuffer: 1 << 30 });
  const blobs = parseBatch(output, shas);
  const byPath = new Map(readable.map((entry) => [entry.path, entry.sha] as const));
  return { files, read: (path) => blobs.get(byPath.get(path) ?? "") ?? "" };
}

export type Graph = {
  /** reverse edges: file -> files that read it. A file may be a path that no longer exists (a deleted import target). */
  readers: Map<string, Set<string>>;
  tracked: Set<string>;
};

function packageExports(repo: Repo): Map<string, { dir: string; exports: Map<string, string> }> {
  const out = new Map<string, { dir: string; exports: Map<string, string> }>();
  for (const file of repo.files) {
    if (!/^(packages|apps)\/[^/]+\/package\.json$/.test(file)) continue;
    let json: { name?: unknown; exports?: unknown; main?: unknown };
    try { json = JSON.parse(repo.read(file)); } catch { continue; }
    if (typeof json.name !== "string") continue;
    const dir = posix.dirname(file);
    const exports = new Map<string, string>();
    const walk = (key: string, value: unknown): void => {
      if (typeof value === "string") { exports.set(key, posix.join(dir, value)); return; }
      if (value !== null && typeof value === "object") for (const v of Object.values(value as Record<string, unknown>)) walk(key, v);
    };
    if (json.exports !== null && typeof json.exports === "object" && !Array.isArray(json.exports)) {
      for (const [key, value] of Object.entries(json.exports as Record<string, unknown>)) walk(key, value);
    } else if (typeof json.exports === "string") walk(".", json.exports);
    else if (typeof json.main === "string") walk(".", json.main);
    out.set(json.name, { dir, exports });
  }
  return out;
}

const SPECIFIER_PATTERNS: readonly RegExp[] = [
  /\bfrom\s*["'`]([^"'`\n]+)["'`]/g,
  /\bimport\s*["'`]([^"'`\n]+)["'`]/g,
  /\bimport\s*\(\s*["'`]([^"'`\n]+)["'`]/g,
  /\brequire\s*\(\s*["'`]([^"'`\n]+)["'`]/g,
  /\bimport\.meta\.resolve\s*\(\s*["'`]([^"'`\n]+)["'`]/g,
];
// import(`./lane/${name}.ts`): the text before ${ names a directory whose every file may be loaded.
const TEMPLATE_IMPORT = /\b(?:import|require)\s*\(\s*`([^`$\n]*)\$\{/g;
const STRING_LITERAL = /(["'`])((?:\\.|(?!\1)[^\\\n]){1,400})\1/g;
// A run of two or more string literals separated by commas, as path.join(root, "docs", "plans", "x") spells a path.
const LITERAL_RUN = /(?:(["'`])(?:\\.|(?!\1)[^\\\n]){1,200}\1\s*,\s*)+(["'`])(?:\\.|(?!\2)[^\\\n]){1,200}\2/g;
// What lets a file run or read another file by a path it holds.
const RUNS_OR_LOADS = /\b(?:spawn|spawnSync|execFile|execFileSync|exec|execSync|fork|Worker|readFile|readFileSync|createReadStream|readdir|readdirSync|statSync|existsSync)\b|\bBun\.(?:file|\$|spawn|spawnSync)\b|\b(?:import|require)\s*\(/;

// Comments name files without reading them. Strings are matched first so a // inside a URL literal stays.
const COMMENT_OR_STRING = /"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`|\/\/[^\n]*|\/\*[\s\S]*?\*\//g;
function stripComments(text: string): string {
  return text.replace(COMMENT_OR_STRING, (match) => (match.startsWith("//") || match.startsWith("/*") ? " " : match));
}

function normalise(path: string): string | undefined {
  const normal = posix.normalize(path).replace(/^\.\//, "").replace(/\/+$/, "");
  if (normal === "" || normal === "." || normal.startsWith("../") || normal === ".." || normal.startsWith("/")) return undefined;
  return normal;
}

export function buildGraph(repo: Repo): Graph {
  const tracked = new Set(repo.files);
  const dirs = new Map<string, string[]>();
  for (const file of repo.files) {
    let dir = posix.dirname(file);
    while (dir !== ".") {
      const list = dirs.get(dir);
      if (list) list.push(file); else dirs.set(dir, [file]);
      dir = posix.dirname(dir);
    }
  }
  const packages = packageExports(repo);
  const readers = new Map<string, Set<string>>();
  const link = (reader: string, target: string): void => {
    if (target === reader) return;
    const set = readers.get(target);
    if (set) set.add(reader); else readers.set(target, new Set([reader]));
  };
  // While a reader's string literals are linked, a file that can neither start a process nor load a module nor read a file
  // (no spawn, exec, import(), require(), readFile, Bun.file) only NAMES a code file in a data declaration, as hold-writers.ts
  // lists the entry file of each service. Naming runs nothing, so that edge is dropped. Data files stay linked: a file that
  // names a stylesheet or a contract may hand the path to something that reads it.
  let inLiteral = false;
  let literalCodeReads = true;
  const namesOnly = (file: string): boolean => inLiteral && !literalCodeReads && CODE_EXTENSION.test(file);
  const linkPath = (reader: string, candidate: string, dangling: boolean): boolean => {
    const path = normalise(candidate);
    if (path === undefined) return false;
    // A literal that ends in a slash names a folder, never a module of the same name (../proof/lanes/ is not lanes.ts). A literal
    // without the slash that a file and a folder both answer to (./lanes) is a read of both when a file reads it by path; an import
    // specifier resolves to the module alone.
    const folderOnly = candidate.endsWith("/");
    let found = false;
    // TypeScript imports a .ts source as ./x.js.
    const tsSource = path.replace(/\.js$/, ".ts").replace(/\.jsx$/, ".tsx").replace(/\.mjs$/, ".mts").replace(/\.cjs$/, ".cts");
    if (!folderOnly) {
      for (const hit of [...RESOLVE_SUFFIXES.map((suffix) => path + suffix), tsSource]) {
        if (tracked.has(hit)) {
          if (!namesOnly(hit)) link(reader, hit);
          found = true;
          break;
        }
      }
    }
    if (found && !(inLiteral && dirs.has(path))) return true;
    const below = dirs.get(path);
    // A literal naming a directory the reader sits in is a path to the package or repository root (resolve(here, "../..")),
    // not a read of everything below it. The reads that follow join further segments, and those are found on their own.
    // Documentation is read by what names a file or a folder at least three levels deep (docs/plans/x), as change-scope.sh
    // decides it: a join of "docs", "plans" and a variable names the folder docs/plans, which is no read of every plan.
    const shallowDocs = path === "docs" || /^docs\/[^/]+$/.test(path);
    if (below !== undefined && !shallowDocs && !reader.startsWith(`${path}/`)) { for (const file of below) if (!namesOnly(file)) link(reader, file); return true; }
    if (found) return true;
    if (dangling && !namesOnly(path)) { link(reader, path); return true; }
    return false;
  };
  const linkLoose = (reader: string, raw: string, readerDir: string): void => {
    const text = raw.replace(/\\(.)/g, "$1");
    // A command line names its files as separate words.
    const tokens = /\s/.test(text) ? text.split(/\s+/) : [text];
    for (const token of tokens) {
      if (token === "") continue;
      // A template literal or a glob names only what precedes the ${...} or the *: a folder, or the start of a file name.
      const cut = Math.min(...[token.indexOf("${"), token.search(/[*?]/)].filter((i) => i !== -1), token.length);
      let cleaned = token.slice(0, cut).replace(/^["'`]|["'`]$/g, "");
      if (cut < token.length && cleaned !== "" && !cleaned.endsWith("/")) cleaned = posix.dirname(cleaned);
      if (cleaned === "" || cleaned === "." || /[:<>|&=;,()\[\]{}$]/.test(cleaned)) continue;
      const hasSlash = cleaned.includes("/");
      const hasExtension = /\.[A-Za-z0-9]{1,8}$/.test(cleaned);
      // ./x and ../x are relative to the reader; .github/x is a folder at the root.
      if (/^\.\.?(\/|$)/.test(cleaned)) { linkPath(reader, posix.join(readerDir, cleaned), false); continue; }
      // A path-like literal is relative to the repository root, the reader, or any folder between them (a package root).
      if (hasSlash || (hasExtension && !cleaned.startsWith("."))) {
        for (let base = readerDir; ; base = posix.dirname(base)) {
          linkPath(reader, posix.join(base, cleaned), base === "." && hasSlash && hasExtension);
          if (base === ".") break;
        }
        continue;
      }
      if (!/^[\w.-]+$/.test(cleaned)) continue;
      // A bare name is a folder beside the reader (a fixtures folder), or, in a file that can read files, a folder at the root
      // (visit("contracts")). Never a root folder the reader sits in.
      if (dirs.has(posix.join(readerDir, cleaned))) linkPath(reader, posix.join(readerDir, cleaned), false);
      else if (literalCodeReads && dirs.has(cleaned) && !reader.startsWith(`${cleaned}/`)) linkPath(reader, cleaned, false);
    }
  };
  const resolveSpecifier = (reader: string, specifier: string): void => {
    if (specifier.startsWith(".") || specifier.startsWith("/")) {
      linkPath(reader, posix.join(posix.dirname(reader), specifier), true);
      return;
    }
    if (specifier.startsWith("node:") || specifier.startsWith("bun:")) return;
    // @baklot/core/domain: the package's exports map names the file. A subpath the map does not list reads the package.
    for (const [name, info] of packages) {
      if (specifier !== name && !specifier.startsWith(`${name}/`)) continue;
      const key = specifier === name ? "." : `.${specifier.slice(name.length)}`;
      const file = info.exports.get(key);
      if (file !== undefined) linkPath(reader, file, true);
      else for (const entry of dirs.get(info.dir) ?? []) link(reader, entry);
      return;
    }
  };

  for (const reader of repo.files) {
    if (!CODE_EXTENSION.test(reader)) continue;
    const text = stripComments(repo.read(reader));
    const readerDir = posix.dirname(reader);
    for (const pattern of SPECIFIER_PATTERNS) {
      for (const match of text.matchAll(pattern)) resolveSpecifier(reader, match[1] as string);
    }
    for (const match of text.matchAll(TEMPLATE_IMPORT)) {
      const prefix = match[1] as string;
      if (prefix.startsWith(".")) linkPath(reader, posix.join(readerDir, prefix.endsWith("/") ? prefix : posix.dirname(prefix)), false);
    }
    literalCodeReads = isTestFile(reader) || RUNS_OR_LOADS.test(text);
    inLiteral = true;
    for (const match of text.matchAll(STRING_LITERAL)) linkLoose(reader, match[2] as string, readerDir);
    for (const match of text.matchAll(LITERAL_RUN)) {
      const segments = [...(match[0] as string).matchAll(STRING_LITERAL)].map((m) => (m[2] as string).replace(/\$\{[^}]*\}.*$/, ""));
      // A segment with ${...} ends the run: what precedes it names the directory.
      const clean: string[] = [];
      for (const segment of segments) { if (segment === "") break; clean.push(segment); }
      if (clean.length === 0) continue;
      const joined = clean.join("/");
      // The run is relative to the repository root or to the reader, or to an ancestor of the reader (join(root, ...)).
      let base = readerDir;
      for (; ;) {
        linkPath(reader, posix.join(base, joined), false);
        if (base === ".") break;
        base = posix.dirname(base);
      }
    }
    inLiteral = false;
  }
  // A JSON file that names another file (a $ref, a provenance list of real instances) hands its readers that file: a test that
  // reads the JSON reads what it names. Only files and folders that exist are linked, relative to the JSON or to the root.
  for (const reader of repo.files) {
    if (!reader.endsWith(".json")) continue;
    const readerDir = posix.dirname(reader);
    for (const match of repo.read(reader).matchAll(STRING_LITERAL)) {
      const value = (match[2] as string).replace(/\\(.)/g, "$1");
      if (/\s|:\/\/|[*{}<>|]/.test(value)) continue;
      if (/^\.\.?\//.test(value)) linkPath(reader, posix.join(readerDir, value), false);
      else if (value.includes("/") && /\.[A-Za-z0-9]{1,8}$/.test(value)) { linkPath(reader, value, false); linkPath(reader, posix.join(readerDir, value), false); }
      else if (/^[\w.-]+\.[A-Za-z0-9]{1,8}$/.test(value)) linkPath(reader, posix.join(readerDir, value), false);
    }
  }
  return { readers, tracked };
}

/** Files that read a changed file, transitively, plus the changed files themselves. */
export function affectedSet(graph: Graph, changed: readonly string[]): Set<string> {
  const seen = new Set<string>(changed);
  const queue = [...changed];
  for (let i = 0; i < queue.length; i++) {
    for (const reader of graph.readers.get(queue[i] as string) ?? []) {
      if (!seen.has(reader)) { seen.add(reader); queue.push(reader); }
    }
  }
  return seen;
}

export interface Decision {
  readonly mode: "all" | "selected";
  readonly reason: string;
  readonly changed: readonly string[];
  readonly tests: readonly string[];
  readonly steps: Readonly<Record<StepName, boolean>>;
  /** Steps that need the macOS runner. When none is selected, verify runs on Linux. */
  readonly mac: boolean;
  readonly skipped: ReadonlyArray<{ step: string; why: string }>;
  /**
   * True when the tests are a full run only because the selected files would take longer than one shard of the full run (see decide). The
   * other steps keep what the graph chose, so nothing but the test jobs widens.
   */
  readonly widened?: boolean;
}

/** The shards of a full run's tests: pr.yml's verify-tests matrix and its `--shard=<n>/3`. A test keeps the two in step. */
export const TEST_SHARDS = 3;
/** bun's own timings file (milliseconds per test file), which the full run balances its shards by. */
export const TIMINGS_FILE = "scripts/ci/test-timings.json";
/** What a test file with no timing is counted at when no file has one at all. */
const UNTIMED_FALLBACK_MS = 1000;

export interface TestEstimate {
  readonly selectedMs: number;
  readonly totalMs: number;
  /** The selected files that have no timing. Each is counted at meanMs, the mean of the timed files (the cost the full run's shards give them). */
  readonly untimedSelected: number;
  readonly meanMs: number;
}

function readTimings(repo: Repo): Map<string, number> {
  const timings = new Map<string, number>();
  if (!repo.files.includes(TIMINGS_FILE)) return timings;
  try {
    const parsed: unknown = JSON.parse(repo.read(TIMINGS_FILE));
    if (typeof parsed !== "object" || parsed === null || !("files" in parsed)) return timings;
    const files = parsed.files;
    if (typeof files !== "object" || files === null) return timings;
    for (const [path, ms] of Object.entries(files)) if (typeof ms === "number" && Number.isFinite(ms) && ms >= 0) timings.set(path, ms);
  } catch {
    // An unreadable file gives no timings: every file is then counted at the fallback, and the reason says so.
  }
  return timings;
}

/** What the selected test files cost, and what the whole suite costs, by the timings file. A selected file with no timing is counted, never dropped. */
export function estimateTests(repo: Repo, allTests: readonly string[], selected: readonly string[]): TestEstimate {
  const timings = readTimings(repo);
  const timed = allTests.filter((file) => timings.has(file));
  const meanMs = timed.length === 0 ? UNTIMED_FALLBACK_MS : timed.reduce((sum, file) => sum + (timings.get(file) as number), 0) / timed.length;
  const cost = (file: string): number => timings.get(file) ?? meanMs;
  return {
    selectedMs: selected.reduce((sum, file) => sum + cost(file), 0),
    totalMs: allTests.reduce((sum, file) => sum + cost(file), 0),
    untimedSelected: selected.filter((file) => !timings.has(file)).length,
    meanMs,
  };
}

function minutes(ms: number): string {
  const min = ms / 60000;
  return min < 1 ? "under 1 min" : `${min < 10 ? Math.round(min * 10) / 10 : Math.round(min)} min`;
}

const SHARD_WORDS = ["zero", "one", "two", "three", "four", "five", "six"];

const ALL_STEPS: Readonly<Record<StepName, boolean>> = { tests: true, product: true, validate: true, path: true, otio: true, studioPath: true, lanes: true, broker: true, studioImage: true };

export function everything(reason: string, changed: readonly string[], repo?: Repo): Decision {
  const tests = repo === undefined ? [] : repo.files.filter(isTestFile);
  return { mode: "all", reason, changed, tests, steps: ALL_STEPS, mac: true, skipped: [] };
}

/** The export boundary table's test: every scoped decision selects it (see decide). */
export const BOUNDARY_TEST = "ops/export/boundary.test.ts";

export interface DecideOptions {
  /** A graph already built from the head tree. */
  readonly graph?: Graph;
  /** The tree of the last passing commit. What a deleted file was read by is found there: the head tree no longer names it. */
  readonly base?: Repo;
  readonly baseGraph?: Graph;
}

/**
 * What the verify job has to run for these changed files, given the tree they produce (repo). The full run answers every
 * case the graph cannot prove: a shared file, a file nothing maps, no passing record.
 */
export function decide(repo: Repo, changed: readonly string[], options: DecideOptions = {}): Decision {
  if (changed.length === 0) {
    const noSteps: Record<StepName, boolean> = { tests: false, product: false, validate: false, path: false, otio: false, studioPath: false, lanes: false, broker: false, studioImage: false };
    return { mode: "selected", reason: "the tree is identical to the last passing tree", changed, tests: [], steps: noSteps, mac: false, skipped: [{ step: "all", why: "identical tree, already proven" }] };
  }
  for (const file of changed) {
    for (const [pattern, why] of FULL_RUN_PATTERNS) {
      if (pattern.test(file)) return everything(`${why}: ${file}`, changed, repo);
    }
  }
  const graph = options.graph ?? buildGraph(repo);
  // A file the change deleted, or a path a reader named that the head tree no longer holds, is still read in the base tree.
  const baseGraph = options.baseGraph ?? (options.base === undefined ? undefined : buildGraph(options.base));
  const stepNames = (Object.keys(STEP_ENTRIES) as Array<Exclude<StepName, "tests">>).filter((step) => step !== "studioImage");
  const declaredInput = (file: string): boolean => stepNames.some((step) => (STEP_INPUTS[step] ?? []).some((pattern) => pattern.test(file)));
  // A changed file that no code reads cannot be mapped, so there is no proof it is inert. Code that nothing imports cannot
  // change a test result (tsc still checks it); a deleted file leaves no trace, so only its readers can show a read.
  for (const file of changed) {
    const deleted = !graph.tracked.has(file);
    const readBy = (graph.readers.get(file)?.size ?? 0) + (baseGraph?.readers.get(file)?.size ?? 0);
    if (readBy > 0 || isTestFile(file) || declaredInput(file) || OWNED_ELSEWHERE.some((pattern) => pattern.test(file))) continue;
    if (CODE_EXTENSION.test(file)) continue;
    return everything(`nothing maps this file to a check: ${file}`, changed, repo);
  }
  const affected = affectedSet(graph, changed);
  if (baseGraph !== undefined) for (const file of affectedSet(baseGraph, changed)) affected.add(file);
  const allTests = repo.files.filter(isTestFile);
  const selected = new Set(allTests.filter((file) => affected.has(file)));
  // A test beside documentation, or in a folder above it, runs whatever the documentation is (change-scope.sh, rule 1).
  const testsByDirectory = new Map<string, string[]>();
  for (const test of allTests) {
    const dir = posix.dirname(test);
    const list = testsByDirectory.get(dir);
    if (list) list.push(test); else testsByDirectory.set(dir, [test]);
  }
  for (const file of changed) {
    if (!file.startsWith("docs/")) continue;
    for (let dir = posix.dirname(file); ; dir = posix.dirname(dir)) {
      for (const test of testsByDirectory.get(dir) ?? []) selected.add(test);
      if (dir === ".") break;
    }
  }
  // The export boundary table must classify every path a change adds, so a pull request that adds a path nobody classified fails here
  // and not on the next full run. The test is quick, and it is selected whatever the change is.
  if (allTests.includes(BOUNDARY_TEST)) selected.add(BOUNDARY_TEST);
  const tests = allTests.filter((file) => selected.has(file));
  const steps: Record<StepName, boolean> = { tests: tests.length > 0, product: false, validate: false, path: false, otio: false, studioPath: false, lanes: false, broker: false, studioImage: false };
  const skipped: Array<{ step: string; why: string }> = [];
  for (const step of stepNames) {
    const byGraph = STEP_ENTRIES[step].some((entry) => affected.has(entry));
    const byInput = changed.some((file) => (STEP_INPUTS[step] ?? []).some((pattern) => pattern.test(file)));
    steps[step] = byGraph || byInput;
    if (!steps[step]) skipped.push({ step, why: "no changed file is read by its entry points or declared inputs" });
  }
  steps.studioImage = changed.some((file) => STUDIO_IMAGE_INPUTS.some((pattern) => pattern.test(file)));
  if (!steps.studioImage) skipped.push({ step: "studioImage", why: "no changed file is copied into an image build" });
  if (tests.length === 0) skipped.push({ step: "tests", why: "no test reads a changed file" });
  const mac = steps.tests || steps.product || steps.validate || steps.path || steps.otio || steps.studioPath || steps.lanes;
  const reason = `${changed.length} changed file(s); selected ${tests.length} of ${allTests.length} test files`;
  if (tests.length === 0) return { mode: "selected", reason: `${reason} (none read a changed file)`, changed, tests, steps, mac, skipped };
  // A scoped run puts every selected file on one runner, and the full run puts a third of the suite on each of three. When the selected
  // files would take longer than one shard of the full run, the scoped run is the slower one: the tests run in full instead.
  const estimate = estimateTests(repo, allTests, tests);
  const shardMs = estimate.totalMs / TEST_SHARDS;
  // A timing weight that is zero or not a finite number (a timings file of zeros, durations that sum past the largest number) cannot say what a
  // shard costs, and a comparison against it would keep even the whole suite on one runner. The files are then counted: one shard is a third of them.
  const weighed = [estimate.totalMs, estimate.selectedMs, estimate.meanMs].every((ms) => Number.isFinite(ms) && ms > 0);
  const widen = weighed ? estimate.selectedMs > shardMs : tests.length * TEST_SHARDS > allTests.length;
  const untimed = !weighed || estimate.untimedSelected === 0 ? "" : `; ${estimate.untimedSelected} of them have no timing and are counted at the ${Math.round(estimate.meanMs / 1000)} s average`;
  const verdict = widen ? `running the full ${SHARD_WORDS[TEST_SHARDS] ?? TEST_SHARDS}-shard suite` : "running only the selected files";
  const rule = weighed
    ? `${reason}, estimated ${minutes(estimate.selectedMs)}, ${widen ? "more than" : "within"} one shard (${minutes(shardMs)}): ${verdict}${untimed}`
    : `${reason}, the timings give no usable duration, so counting files: ${widen ? "more than" : "no more than"} one third of the test files: ${verdict}`;
  if (widen) return { mode: "all", reason: rule, changed, tests: allTests, steps, mac, skipped, widened: true };
  return { mode: "selected", reason: rule, changed, tests, steps, mac, skipped };
}

/** Files that differ between two commits. Both trees must be in the checkout; their history need not be. */
export function changedFiles(root: string, base: string, head: string): string[] {
  const out = execFileSync("git", ["diff", "--no-renames", "--name-only", "-z", base, head, "--"], { cwd: root, maxBuffer: 1 << 28 }).toString("utf8");
  return out.split("\0").filter((f) => f !== "");
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? undefined : process.argv[i + 1];
}

/** GITHUB_OUTPUT lines, and the lines of the job summary. */
export function render(decision: Decision): { outputs: string[]; summary: string[] } {
  const bool = (v: boolean): string => (v ? "true" : "false");
  const stepNames = Object.keys(decision.steps) as StepName[];
  const outputs = [
    `mode=${decision.mode}`,
    // Nothing to run: the tree is the last passing one. Anything else the planner scoped still runs verify, if only the typecheck.
    `idle=${bool(decision.mode === "selected" && decision.changed.length === 0)}`,
    `mac=${bool(decision.mac)}`,
    ...stepNames.map((s) => `${s}=${bool(decision.steps[s])}`),
    // A full run runs bun test with no file arguments, so the list is not needed.
    `selectedTests=${decision.mode === "all" ? "" : decision.tests.join(" ")}`,
  ];
  const summary = [
    `Affected-only decision: ${decision.mode}. ${decision.reason}`,
    "",
    `runner for verify: ${decision.mac ? "macos-26" : "ubuntu-latest"}`,
    ...stepNames.map((s) => `- ${decision.steps[s] ? "RUN " : "SKIP"} ${s}`),
    ...decision.skipped.map((s) => `- skipped ${s.step}: ${s.why}`),
    `- changed files since the last passing tree: ${decision.changed.length}${decision.changed.length > 0 ? ` (${decision.changed.slice(0, 12).join(", ")}${decision.changed.length > 12 ? ", ..." : ""})` : ""}`,
    `- selected test files: ${decision.mode === "all" ? "all" : decision.tests.length}`,
  ];
  return { outputs, summary };
}

/**
 * Whether studio-image has to run. It does when the verify decision is a full run (that run builds nothing from a narrower set
 * than the one it was made for), when nothing proves a passing image tree, when a file an image build copies changed, and when
 * a full-run file changed (bunfig.toml, a tsconfig: the job installs and builds the bundle in the checkout).
 */
export function studioImageDecision(decision: Decision, imageChanged: readonly string[] | undefined): { run: boolean; reason: string } {
  if (decision.mode === "all" && decision.widened !== true) return { run: true, reason: "the decision is a full run" };
  if (imageChanged === undefined) return { run: true, reason: "no passing record for the studio image" };
  const copied = imageChanged.find((file) => STUDIO_IMAGE_INPUTS.some((pattern) => pattern.test(file)));
  if (copied !== undefined) return { run: true, reason: `a file the image builds copy changed: ${copied}` };
  const shared = imageChanged.find((file) => FULL_RUN_PATTERNS.some(([pattern]) => pattern.test(file)));
  if (shared !== undefined) return { run: true, reason: `a file that gives a full run changed: ${shared}` };
  return { run: false, reason: "no changed file is copied into an image build" };
}

function fallback(root: string, base: string | undefined, head: string, repo: Repo, label: string): Decision {
  if (base === undefined || base === "") return everything(`no passing record to diff against (${label})`, [], repo);
  try {
    return decide(repo, changedFiles(root, base, head), { base: repoFromRev(root, base) });
  } catch (error) {
    return everything(`cannot diff against the last passing tree (${label}): ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`, [], repo);
  }
}

if (import.meta.main) {
  const root = process.cwd();
  const head = arg("head") ?? "HEAD";
  const repo = repoFromGit(root);
  // A pull request's own diff (merge commit against its first parent) decides whether a full run was asked for, whatever the baseline says.
  const mergeParent = arg("merge-parent");
  let requested = false;
  if (mergeParent !== undefined && mergeParent !== "") {
    try {
      requested = fullRunRequested(changedFiles(root, mergeParent, head));
    } catch {
      requested = false;
    }
  }
  const decision = requested ? everything(`a full run was asked for (${FULL_RUN_REQUEST} changed in the merge)`, [], repo) : fallback(root, arg("base"), head, repo, "verify");
  // The studio image has its own passing record: it can pass while verify is skipped or fails.
  const imageBase = arg("image-base");
  let imageChanged: string[] | undefined;
  let imageError = "";
  if (imageBase !== undefined && imageBase !== "") {
    try {
      imageChanged = changedFiles(root, imageBase, head);
    } catch (error) {
      imageError = ` (cannot diff against the last passing studio image: ${error instanceof Error ? error.message.split("\n")[0] : String(error)})`;
    }
  }
  const image = studioImageDecision(decision, imageChanged);
  const final: Decision = { ...decision, steps: { ...decision.steps, studioImage: image.run }, skipped: [...decision.skipped.filter((s) => s.step !== "studioImage"), ...(image.run ? [] : [{ step: "studioImage", why: image.reason }])] };
  const { outputs, summary } = render(final);
  for (const line of outputs) console.log(line);
  for (const line of summary) console.error(line);
  if (image.run) console.error(`- studio-image runs: ${image.reason}${imageError}`);
  const jsonPath = arg("json");
  if (jsonPath !== undefined) await Bun.write(jsonPath, `${JSON.stringify(final, null, 2)}\n`);
}
