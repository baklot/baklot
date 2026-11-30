import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { tmpdir } from "node:os";
import { dirname, extname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { loadStudioToolRegistry, validateStudioCommandSafety } from "../../pipeline/src/hosted/studio/tools.ts";
import { ASSEMBLY_COMMANDS, assemblyCommandSet } from "../../pipeline/src/hosted/studio/assembly-commands.ts";
import { conformAudioFilter, linearConformFilter } from "../../assembly/src/assemble.ts";
import { filmLookFilterGraph, grainPlateSource, type FilmLookOptions } from "../../assembly/src/film-look.ts";
import type { LoudnessExpectation } from "../../core/src/ports.ts";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const WORKER_ROOTS = ["packages/bridge/inspection-worker", "packages/bridge/assembly-worker", "packages/bridge/render-worker"];
// bundle-entry.ts is executed by the assembler's Bun child rather than imported directly.
const WORKER_ENTRIES = ["packages/assembly/src/bundle-entry.ts"];
const ROOTS = [...WORKER_ROOTS, "packages/bridge/src/inspection", "packages/bridge/src/tool-command.ts", "packages/bridge/src/program-client.ts", "packages/assembly/src/program", "apps/studio/server", "packages/pipeline/src/hosted/studio"];
const SOURCE_EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]);
type Site = { file: string; functionName: string; node: ts.CallExpression | ts.TaggedTemplateExpression; source: ts.SourceFile };

function files(path: string): string[] {
  if (!existsSync(path)) return [];
  const entries = readdirSync(path, { withFileTypes: true });
  return entries.flatMap((entry) => entry.isDirectory() ? files(join(path, entry.name)) : SOURCE_EXTENSIONS.has(extname(entry.name)) ? [join(path, entry.name)] : []);
}
function sourceFile(path: string): ts.SourceFile {
  return ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true, /\.(?:tsx|jsx)$/.test(path) ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
}
function resolveImport(origin: string, specifier: string): string | null {
  if (!specifier.startsWith(".")) return null;
  const target = resolve(dirname(origin), specifier);
  const sourceStem = /\.(?:mjs|cjs|js)$/.test(target) ? target.slice(0, -extname(target).length) : target;
  for (const candidate of [target, ...[".ts", ".tsx", ".mts", ".cts", ".js", ".mjs", ".cjs"].map((extension) => sourceStem + extension), ...["index.ts", "index.tsx", "index.js"].map((name) => join(target, name))]) {
    if (SOURCE_EXTENSIONS.has(extname(candidate)) && existsSync(candidate)) return candidate;
  }
  return null;
}
/** Follow local worker imports as well as scanning every file under the worker roots. */
function workerClosure(initial: readonly string[]): string[] {
  const queue = [...initial], seen = new Set<string>();
  for (let i = 0; i < queue.length; i++) {
    const path = queue[i]!;
    if (seen.has(path)) continue;
    seen.add(path);
    const source = sourceFile(path);
    const visit = (node: ts.Node) => {
      if (ts.isImportDeclaration(node) && !node.importClause?.isTypeOnly && ts.isStringLiteral(node.moduleSpecifier)) {
        const target = resolveImport(path, node.moduleSpecifier.text);
        if (target) queue.push(target);
      } else if (ts.isExportDeclaration(node) && !node.isTypeOnly && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
        const target = resolveImport(path, node.moduleSpecifier.text);
        if (target) queue.push(target);
      } else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === "require"))) {
        if (!node.arguments[0] || !ts.isStringLiteral(node.arguments[0])) throw new Error(`${path}: dynamic import or require cannot be inventoried`);
        const target = resolveImport(path, node.arguments[0].text);
        if (target) queue.push(target);
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return [...seen];
}
function workerSources(): string[] {
  return workerClosure([...WORKER_ROOTS.flatMap((entry) => files(join(ROOT, entry))), ...WORKER_ENTRIES.map((entry) => join(ROOT, entry))]);
}
function containingFunction(node: ts.Node): string {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if ((ts.isFunctionDeclaration(parent) || ts.isMethodDeclaration(parent)) && parent.name) return parent.name.getText();
  }
  return "<module>";
}
function starts(path: string, root = ROOT): Site[] {
  const source = sourceFile(path);
  const aliases = new Set(["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "spawnChild", "fork"]);
  const shellAliases = new Set<string>();
  const shellConfigurators = new Set<string>();
  const importPromises = new Set<string>();
  const namespaces = new Set(["Bun"]);
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    const module = statement.moduleSpecifier.text;
    if (/^(?:node:)?child_process$/.test(module)) {
      if (statement.importClause?.name) namespaces.add(statement.importClause.name.text);
      const bindings = statement.importClause?.namedBindings;
      if (bindings && ts.isNamespaceImport(bindings)) namespaces.add(bindings.name.text);
      if (bindings && ts.isNamedImports(bindings)) for (const binding of bindings.elements) {
        const imported = binding.propertyName?.text ?? binding.name.text;
        if (aliases.has(imported)) aliases.add(binding.name.text);
        if (imported === "default") namespaces.add(binding.name.text);
      }
    } else if (module === "bun") {
      if (statement.importClause?.name) namespaces.add(statement.importClause.name.text);
      const bindings = statement.importClause?.namedBindings;
      if (bindings && ts.isNamespaceImport(bindings)) namespaces.add(bindings.name.text);
      if (bindings && ts.isNamedImports(bindings)) for (const binding of bindings.elements) {
        if ((binding.propertyName?.text ?? binding.name.text) === "$") shellAliases.add(binding.name.text);
      }
    }
  }
  const unwrap = (node: ts.Expression): ts.Expression => {
    while (ts.isAwaitExpression(node) || ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node)) node = node.expression;
    return node;
  };
  const childModule = (node: ts.Node): boolean => {
    if (!ts.isExpression(node)) return false;
    const expression = unwrap(node);
    return ts.isCallExpression(expression) &&
      (expression.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(expression.expression) && expression.expression.text === "require")) &&
      !!expression.arguments[0] && ts.isStringLiteral(expression.arguments[0]) && /^(?:node:)?child_process$/.test(expression.arguments[0].text);
  };
  const runtimeModule = (node: ts.Expression): boolean => {
    const expression = unwrap(node);
    return childModule(expression) || (ts.isCallExpression(expression) &&
      (expression.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(expression.expression) && expression.expression.text === "require")) &&
      !!expression.arguments[0] && ts.isStringLiteral(expression.arguments[0]) && expression.arguments[0].text === "bun");
  };
  const namespaceReference = (node: ts.Expression): boolean => {
    const expression = unwrap(node);
    return runtimeModule(expression) || (ts.isIdentifier(expression) && namespaces.has(expression.text)) ||
      (ts.isPropertyAccessExpression(expression) && expression.name.text === "default" && runtimeModule(expression.expression)) ||
      (ts.isElementAccessExpression(expression) && expression.expression.getText(source) === "globalThis" && !!expression.argumentExpression && ts.isStringLiteral(expression.argumentExpression) && expression.argumentExpression.text === "Bun") ||
      expression.getText(source) === "globalThis.Bun";
  };
  const shellReference = (node: ts.Expression): boolean => {
    const expression = unwrap(node);
    if (ts.isIdentifier(expression)) return shellAliases.has(expression.text);
    if (ts.isCallExpression(expression)) {
      const method = expression.expression;
      if (ts.isIdentifier(method)) return shellConfigurators.has(method.text);
      if (ts.isPropertyAccessExpression(method)) return ["cwd", "env", "nothrow", "throws"].includes(method.name.text) && shellReference(method.expression);
      if (ts.isElementAccessExpression(method) && method.argumentExpression) {
        return (!ts.isStringLiteral(method.argumentExpression) || ["cwd", "env", "nothrow", "throws"].includes(method.argumentExpression.text)) && shellReference(method.expression);
      }
    }
    if (ts.isPropertyAccessExpression(expression)) return expression.name.text === "$" && namespaceReference(expression.expression);
    return ts.isElementAccessExpression(expression) && !!expression.argumentExpression && ts.isStringLiteral(expression.argumentExpression) && expression.argumentExpression.text === "$" && namespaceReference(expression.expression);
  };
  const processReference = (node: ts.Expression): boolean => {
    const expression = unwrap(node);
    if (ts.isIdentifier(expression)) return aliases.has(expression.text);
    if (ts.isPropertyAccessExpression(expression)) return aliases.has(expression.name.text) && namespaceReference(expression.expression);
    if (ts.isElementAccessExpression(expression)) return !!expression.argumentExpression && ts.isStringLiteral(expression.argumentExpression) && aliases.has(expression.argumentExpression.text) && namespaceReference(expression.expression);
    return false;
  };
  const runtimeThen = (node: ts.Node): node is ts.CallExpression => {
    if (!ts.isCallExpression(node)) return false;
    const access = node.expression;
    if (!ts.isPropertyAccessExpression(access) && !ts.isElementAccessExpression(access)) return false;
    if (ts.isPropertyAccessExpression(access) ? access.name.text !== "then" :
      !access.argumentExpression || !ts.isStringLiteral(access.argumentExpression) || access.argumentExpression.text !== "then") return false;
    const receiver = unwrap(access.expression);
    return runtimeModule(receiver) || (ts.isIdentifier(receiver) && importPromises.has(receiver.text));
  };
  const inlineRuntimeCallback = (parameter: ts.ParameterDeclaration): boolean => {
    const callback = parameter.parent;
    if (!ts.isArrowFunction(callback) && !ts.isFunctionExpression(callback)) return false;
    let parent: ts.Node = callback.parent;
    while (ts.isParenthesizedExpression(parent)) parent = parent.parent;
    return runtimeThen(parent) && !!parent.arguments[0] && unwrap(parent.arguments[0]) === callback;
  };
  let changed = true;
  while (changed) {
    changed = false;
    const collectAliases = (node: ts.Node) => {
      if (ts.isVariableDeclaration(node) && node.initializer) {
        if (ts.isIdentifier(node.name) && processReference(node.initializer) && !aliases.has(node.name.text)) { aliases.add(node.name.text); changed = true; }
        if (ts.isIdentifier(node.name) && shellReference(node.initializer) && !shellAliases.has(node.name.text)) { shellAliases.add(node.name.text); changed = true; }
        if (ts.isIdentifier(node.name) && namespaceReference(node.initializer) && !namespaces.has(node.name.text)) { namespaces.add(node.name.text); changed = true; }
        if (ts.isIdentifier(node.name) && (runtimeModule(node.initializer) ||
            (ts.isIdentifier(unwrap(node.initializer)) && importPromises.has((unwrap(node.initializer) as ts.Identifier).text))) && !importPromises.has(node.name.text)) {
          importPromises.add(node.name.text); changed = true;
        }
        const initial = unwrap(node.initializer);
        if (ts.isIdentifier(node.name) && ts.isPropertyAccessExpression(initial) &&
            ["cwd", "env", "nothrow", "throws"].includes(initial.name.text) && shellReference(initial.expression) && !shellConfigurators.has(node.name.text)) {
          shellConfigurators.add(node.name.text); changed = true;
        }
        if (ts.isObjectBindingPattern(node.name) && shellReference(initial)) for (const item of node.name.elements) {
          const property = item.propertyName?.getText(source) ?? item.name.getText(source);
          if (ts.isIdentifier(item.name) && ["cwd", "env", "nothrow", "throws"].includes(property) && !shellConfigurators.has(item.name.text)) {
            shellConfigurators.add(item.name.text); changed = true;
          }
        }
        if (ts.isObjectBindingPattern(node.name) && namespaceReference(node.initializer)) for (const item of node.name.elements) {
          const property = item.propertyName?.getText(source) ?? item.name.getText(source);
          if (ts.isIdentifier(item.name) && aliases.has(property) && !aliases.has(item.name.text)) { aliases.add(item.name.text); changed = true; }
          if (ts.isIdentifier(item.name) && property === "$" && !shellAliases.has(item.name.text)) { shellAliases.add(item.name.text); changed = true; }
          if (ts.isIdentifier(item.name) && property === "default" && !namespaces.has(item.name.text)) { namespaces.add(item.name.text); changed = true; }
        }
      }
      if (ts.isParameter(node) && inlineRuntimeCallback(node)) {
        if (ts.isIdentifier(node.name) && !namespaces.has(node.name.text)) { namespaces.add(node.name.text); changed = true; }
        if (ts.isObjectBindingPattern(node.name)) for (const item of node.name.elements) {
          const property = item.propertyName?.getText(source) ?? item.name.getText(source);
          if (ts.isIdentifier(item.name) && aliases.has(property) && !aliases.has(item.name.text)) { aliases.add(item.name.text); changed = true; }
          if (ts.isIdentifier(item.name) && property === "$" && !shellAliases.has(item.name.text)) { shellAliases.add(item.name.text); changed = true; }
          if (ts.isIdentifier(item.name) && property === "default" && !namespaces.has(item.name.text)) { namespaces.add(item.name.text); changed = true; }
        }
      }
      ts.forEachChild(node, collectAliases);
    };
    collectAliases(source);
  }
  const result: Site[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node)) {
      const fn = node.expression;
      const direct = processReference(fn) || shellReference(fn);
      const member = ts.isPropertyAccessExpression(fn) && fn.expression.kind === ts.SyntaxKind.ThisKeyword && fn.name.text === "spawnChild";
      const callback = runtimeThen(node) && node.arguments[0] ? unwrap(node.arguments[0]) : null;
      const opaqueCallback = callback !== null && !ts.isArrowFunction(callback) && !ts.isFunctionExpression(callback);
      if (direct || member || opaqueCallback) result.push({ file: relative(root, path).split(sep).join("/"), functionName: containingFunction(node), node, source });
    } else if (ts.isTaggedTemplateExpression(node) && shellReference(node.tag)) {
      result.push({ file: relative(root, path).split(sep).join("/"), functionName: containingFunction(node), node, source });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return result;
}
function allSites(): Site[] {
  const rootFiles = ROOTS.flatMap((entry) => {
    const path = join(ROOT, entry);
    return SOURCE_EXTENSIONS.has(extname(path)) ? (existsSync(path) ? [path] : []) : files(path);
  });
  const workerFiles = workerSources();
  return [...new Set([...rootFiles, ...workerFiles])].flatMap((path) => starts(path));
}

// Existing request-serving worker sites: fixed ffmpeg/ffprobe allowlists or fixed literals.
// These entries shrink when their owners move the commands to tool-command.ts.
const ALLOWED: Readonly<Record<string, number>> = {
  "packages/bridge/src/tool-command.ts#runToolCommand": 1,
  "packages/bridge/src/inspection/index.ts#run": 1,
  "packages/bridge/src/inspection/transcribe.ts#runTranscribeTool": 1,
  "packages/bridge/inspection-worker/decode.ts#runBinary": 1,
  // Canary entry points generate synthetic media with a fixed /usr/bin/ffmpeg.
  "packages/bridge/inspection-worker/isolation-canary.ts#run": 1,
  "packages/bridge/assembly-worker/assembly-canary.ts#run": 1,
  // These are the sandbox launcher and its fixed-command confinement canary.
  "packages/bridge/src/sandbox-launch.ts#deployedLauncherRefusal": 1,
  "packages/bridge/src/sandbox-session.ts#control": 1,
  "packages/bridge/src/sandbox-session.ts#exec": 1,
  "packages/bridge/src/sandbox-canary.ts#runHost": 1,
  "packages/bridge/src/sandbox-canary.ts#proveSandboxConfinement": 3,
  // Existing gate calls use fixed worker-route defaults, not request-selected paths.
  "packages/gates/src/technical.ts#runCommand": 1,
  "packages/gates/src/camera-stability.ts#runBinaryCommand": 1,
  "packages/gates/src/motion-presence.ts#resolveFfmpeg": 1,
  "packages/gates/src/motion-presence.ts#measureMotion": 1,
  "packages/gates/src/shot-continuity.ts#resolveFfmpeg": 1,
  "packages/gates/src/shot-continuity.ts#motionAnalysis": 1,
  "packages/gates/src/review/strip.ts#probeVideoDimensions": 1,
  "packages/gates/src/review/strip.ts#extractRawFrames": 1,
  // CARRY 153: the bundle child is this runtime with a stdin payload, the parent's environment, its root as cwd and a stderr
  // file. The command runner carries none of those, so this start stays until it can. The other assembler starts are declared.
  "packages/assembly/src/bundle-subprocess.ts#runBundleChild": 1,
  // The local program runner runs program.ts on this host, for tests and local runs; production refuses it. The scanner names
  // a start by its nearest function, so this key is the runner's render method.
  "packages/bridge/src/program-client.ts#render": 1,
};
function counts(sites: readonly Site[]): Record<string, number> {
  const counts: Record<string, number> = Object.create(null) as Record<string, number>;
  for (const site of sites) {
    const key = `${site.file}#${site.functionName}`;
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return counts;
}
function siteArguments(site: Site): readonly ts.Expression[] {
  if (!ts.isCallExpression(site.node)) throw new Error(`unexpected tagged shell at ${site.file}`);
  return site.node.arguments;
}
function moduleSource(path: string): ts.SourceFile { return sourceFile(join(ROOT, path)); }
function calls(source: ts.SourceFile, predicate: (call: ts.CallExpression) => boolean): ts.CallExpression[] {
  const found: ts.CallExpression[] = [];
  const visit = (node: ts.Node) => { if (ts.isCallExpression(node) && predicate(node)) found.push(node); ts.forEachChild(node, visit); };
  visit(source); return found;
}
function functionDeclaration(source: ts.SourceFile, name: string): ts.FunctionDeclaration {
  const found = source.statements.find((node): node is ts.FunctionDeclaration => ts.isFunctionDeclaration(node) && node.name?.text === name);
  if (!found || !found.body) throw new Error(`missing function ${name}`);
  return found;
}
function assertLiteralCallers(source: ts.SourceFile, name: string, allowed: readonly string[], expected: number): void {
  const found = calls(source, (call) => ts.isIdentifier(call.expression) && call.expression.text === name);
  expect(found.length).toBeGreaterThan(0);
  expect(found.length).toBeLessThanOrEqual(expected);
  for (const call of found) expect(call.arguments[0] && ts.isStringLiteral(call.arguments[0]) && allowed.includes(call.arguments[0].text)).toBe(true);
}
function assertCheckedExecutables(source: ts.SourceFile, name: string, param: string, allowed: readonly string[]): void {
  const fn = functionDeclaration(source, name);
  const type = fn.parameters[0]?.type;
  expect(type && ts.isUnionTypeNode(type) ? type.types.map((part) => part.getText(source).replaceAll('"', "")).sort() : []).toEqual([...allowed].sort());
  const first = fn.body!.statements[0];
  expect(first && ts.isIfStatement(first)).toBe(true);
  if (!first || !ts.isIfStatement(first)) return;
  const expected = allowed.map((value) => `${param}!=="${value}"`).join("&&");
  expect(first.expression.getText(source).replace(/\s+/g, "")).toBe(expected);
  expect(first.thenStatement.getText(source)).toContain("throw ");
}
function objectFields(node: ts.Expression | undefined): string[] {
  if (!node || !ts.isObjectLiteralExpression(node)) return ["not-object"];
  return node.properties.map((property) => property.name?.getText() ?? "spread").sort();
}

describe("worker process source boundary", () => {
  test("only inventoried starts exist across worker roots and their local import closure", () => {
    const found = counts(allSites());
    expect(Object.entries(found).filter(([key, count]) => !Object.hasOwn(ALLOWED, key) || count > ALLOWED[key]!)).toEqual([]);
  });
  test("worker third-party imports are classified, including process-starting dependencies", () => {
    // The marks trace installed versions, not every transitive dependency; process trees run in the worker sandbox, not the command runner.
    const classified: Readonly<Record<string, string>> = {
      "@remotion/renderer": "Chromium and Remotion compositor",
      "@remotion/bundler": "esbuild native service through webpack",
      "google-auth-library": "gcloud config-helper while a client resolves its project id, and the executable source of external-account credentials",
      react: "none known", remotion: "none known", yauzl: "none known", yazl: "none known", zod: "none known",
    };
    const imported = new Set<string>();
    const builtins = new Set(builtinModules.flatMap((name) => [name, `node:${name}`]));
    for (const file of workerSources()) {
      const source = sourceFile(file);
      const visit = (node: ts.Node) => {
        let specifier: string | null = null;
        if (ts.isImportDeclaration(node) && !node.importClause?.isTypeOnly && ts.isStringLiteral(node.moduleSpecifier)) specifier = node.moduleSpecifier.text;
        else if (ts.isExportDeclaration(node) && !node.isTypeOnly && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) specifier = node.moduleSpecifier.text;
        else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === "require")) && node.arguments[0] && ts.isStringLiteral(node.arguments[0])) specifier = node.arguments[0].text;
        if (specifier && !specifier.startsWith(".") && !builtins.has(specifier)) {
          const parts = specifier.split("/");
          imported.add(specifier.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0]!);
        }
        ts.forEachChild(node, visit);
      };
      visit(source);
    }
    expect([...imported].sort()).toEqual(Object.keys(classified).sort());
    expect(Object.entries(classified).filter(([, process]) => process !== "none known").map(([name]) => name).sort()).toEqual(["@remotion/bundler", "@remotion/renderer", "google-auth-library"]);
    const renderer = dirname(import.meta.resolveSync("@remotion/renderer/package.json"));
    expect(readFileSync(join(renderer, "dist/browser/BrowserRunner.js"), "utf8")).toContain("childProcess.spawn(launch.executablePath");
    expect(readFileSync(join(renderer, "dist/compositor/compositor.js"), "utf8")).toContain("node_child_process_1.spawn)(launch.executablePath");
    const bundler = import.meta.resolveSync("@remotion/bundler");
    expect(readFileSync(join(dirname(bundler), "esbuild-loader/index.js"), "utf8")).toContain("await transform(source, transformOptions)");
    expect(readFileSync(import.meta.resolveSync("esbuild", bundler), "utf8")).toContain("child_process.spawn(command, args.concat");
    // google-auth-library mints the render canary job's identity token (render-canary.ts). Preparing a client resolves a project id, which tries
    // `gcloud config config-helper` before it asks the metadata server (the render image has no gcloud, so that start fails and the lookup moves on),
    // and an external-account credential with an executable source starts that executable. The job configures no such credential.
    const googleAuth = dirname(import.meta.resolveSync("google-auth-library/package.json"));
    const googleAuthClient = readFileSync(join(googleAuth, "build/src/auth/googleauth.js"), "utf8");
    expect(googleAuthClient).toContain("(0, child_process_1.exec)('gcloud config config-helper --format json'");
    expect(googleAuthClient).toContain("const projectId = await this.getProjectIdOptional();");
    expect(readFileSync(join(googleAuth, "build/src/auth/pluggable-auth-handler.js"), "utf8")).toContain("childProcess.spawn(this.commandComponents[0]");
  });
  test("a newly planted Bun.spawn fails the inventory", () => {
    const dir = mkdtempSync(join(tmpdir(), "studio-spawn-scan-"));
    try {
      const path = join(dir, "planted.ts");
      writeFileSync(path, 'export function planted() { Bun.spawn(["echo", "unexpected"]); }');
      expect(counts(starts(path, dir))).toEqual({ "planted.ts#planted": 1 });
      expect(Object.keys(counts(starts(path, dir))).every((key) => Object.hasOwn(ALLOWED, key))).toBe(false);
      writeFileSync(path, 'const launch = Bun.spawn; export function planted() { launch(["echo", "unexpected"]); }');
      expect(counts(starts(path, dir))).toEqual({ "planted.ts#planted": 1 });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  test("detects tagged shells, child-process imports and aliases", () => {
    const dir = mkdtempSync(join(tmpdir(), "studio-spawn-forms-"));
    try {
      const path = join(dir, "planted.ts");
      const forms = [
        'export async function planted() { await Bun.$`echo unexpected`; }',
        'const launch = Bun.$; export async function planted() { await launch`echo unexpected`; }',
        'import { $ as shell } from "bun"; export async function planted() { await shell`echo unexpected`; }',
        'export async function planted() { const { $: shell } = await import("bun"); await shell`echo unexpected`; }',
        'export async function planted() { await import("bun").then(({ $: shell }) => shell`echo unexpected`); }',
        'export async function planted() { await import("bun").then((bun) => bun.$`echo unexpected`); }',
        'export async function planted() { const cp = await import("node:child_process"); cp.spawn("echo"); }',
        'export async function planted() { (await import("node:child_process")).fork("script"); }',
        'export async function planted() { const { default: cp } = await import("node:child_process"); cp.spawn("echo"); }',
        'export async function planted() { await import("node:child_process").then(({ fork: launch }) => launch("script")); }',
        'import child from "node:child_process"; export function planted() { child.spawn("echo"); }',
        'const cp = require("node:child_process"); const alias = cp; const { spawn: launch } = alias; export function planted() { launch("echo"); }',
        'const { spawn: launch } = Bun; export function planted() { launch(["echo"]); }',
      ];
      for (const form of forms) {
        writeFileSync(path, form);
        expect(counts(starts(path, dir))).toEqual({ "planted.ts#planted": 1 });
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  for (const [label, source] of [
    ["cwd", "export async function planted() { await Bun.$.cwd('/tmp')`echo unexpected`; }"],
    ["env", "export async function planted() { await Bun.$.env({ MODE: 'test' })`echo unexpected`; }"],
    ["nothrow", "export async function planted() { await Bun.$.nothrow()`echo unexpected`; }"],
    ["throws", "export async function planted() { await Bun.$.throws(true)`echo unexpected`; }"],
    ["chained", "export async function planted() { await Bun.$.cwd('/tmp').env({ MODE: 'test' }).nothrow().throws(true)`echo unexpected`; }"],
    ["alias", "const sh = Bun.$.cwd('/tmp'); export async function planted() { await sh`echo unexpected`; }"],
    ["computed", "export async function planted() { await Bun.$['cwd']('/tmp')`echo unexpected`; }"],
    ["optional", "export async function planted() { await (Bun.$?.cwd?.('/tmp'))`echo unexpected`; }"],
    ["method alias", "const configure = Bun.$.cwd; export async function planted() { await configure('/tmp')`echo unexpected`; }"],
    ["destructured method", "const { cwd: configure } = Bun.$; export async function planted() { await configure('/tmp')`echo unexpected`; }"],
    ["global computed", "export async function planted() { await globalThis['Bun'].$.cwd('/tmp')`echo unexpected`; }"],
    ["result method", "export async function planted() { await Bun.$.cwd('/tmp')`echo unexpected`.text(); }"],
    ["computed dynamic method", "export async function planted() { const method = 'cwd'; await Bun.$[method]('/tmp')`echo unexpected`; }"],
  ] as const) {
    test(`detects configured Bun shell: ${label}`, () => {
      const dir = mkdtempSync(join(tmpdir(), "studio-configured-shell-"));
      try {
        const path = join(dir, "planted.ts");
        writeFileSync(path, source);
        expect(counts(starts(path, dir))).toEqual({ "planted.ts#planted": 1 });
      } finally { rmSync(dir, { recursive: true, force: true }); }
    });
  }
  test("does not mistake shell configuration and non-executing helpers for a start", () => {
    const dir = mkdtempSync(join(tmpdir(), "studio-shell-configuration-"));
    try {
      const path = join(dir, "planted.ts");
      writeFileSync(path, "Bun.$.cwd('/tmp').env({ MODE: 'test' }).nothrow().throws(true); Bun.$.braces('a{b,c}'); Bun.$.escape('literal');");
      expect(counts(starts(path, dir))).toEqual({});
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  for (const [label, callback] of [
    ["function", "function (cp) { cp.spawn('ffmpeg', []); }"],
    ["destructured", "function ({ spawn: launch }) { launch('ffmpeg', []); }"],
    ["async function", "async function (cp) { cp.spawn('ffmpeg', []); }"],
    ["async destructured", "async function ({ spawn: launch }) { launch('ffmpeg', []); }"],
  ] as const) {
    test(`detects dynamic import callback: ${label}`, () => {
      const dir = mkdtempSync(join(tmpdir(), "studio-import-callback-"));
      try {
        const path = join(dir, "planted.ts");
        writeFileSync(path, `export async function planted() { await import('node:child_process').then(${callback}); }`);
        expect(counts(starts(path, dir))).toEqual({ "planted.ts#planted": 1 });
      } finally { rmSync(dir, { recursive: true, force: true }); }
    });
  }
  test("detects named callbacks, optional calls and assigned import promises", () => {
    const dir = mkdtempSync(join(tmpdir(), "studio-import-alias-"));
    try {
      const path = join(dir, "planted.ts");
      for (const source of [
        "export async function planted() { const run = cp => cp.spawn('ffmpeg', []); await import('node:child_process').then(run); }",
        "export async function planted() { const pending = import('node:child_process'); await pending.then(function (cp) { cp.spawn('ffmpeg', []); }); }",
        "export async function planted() { await import('node:child_process').then?.(async function (cp) { cp.spawn?.('ffmpeg', []); }); }",
        "export async function planted() { const cp = await import('node:child_process'); cp?.spawn?.('ffmpeg', []); }",
        "export async function planted() { await import('node:child_process')['then']((function (cp) { cp.spawn('ffmpeg', []); })); }",
        "export async function planted() { const benign = cp => cp; await import('node:child_process').then(benign); }",
      ]) {
        writeFileSync(path, source);
        expect(counts(starts(path, dir))).toEqual({ "planted.ts#planted": 1 });
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  test("follows relative require into a worker helper and refuses dynamic requires", () => {
    const dir = mkdtempSync(join(tmpdir(), "studio-require-scan-"));
    try {
      const entry = join(dir, "entry.ts"), helper = join(dir, "helper.ts");
      writeFileSync(entry, 'require("./helper");');
      writeFileSync(helper, 'export function planted() { Bun.spawn(["echo", "unexpected"]); }');
      const closure = workerClosure([entry]);
      expect(closure).toContain(helper);
      expect(counts(closure.flatMap((path) => starts(path, dir)))).toEqual({ "helper.ts#planted": 1 });
      writeFileSync(entry, 'require("./helper.js");');
      expect(workerClosure([entry])).toContain(helper);
      writeFileSync(entry, "require(process.env.MODULE);");
      expect(() => workerClosure([entry])).toThrow("cannot be inventoried");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  test("legacy inspection starts check their executable before spawning", () => {
    const index = moduleSource("packages/bridge/src/inspection/index.ts");
    const transcribe = moduleSource("packages/bridge/src/inspection/transcribe.ts");
    const decoder = moduleSource("packages/bridge/inspection-worker/decode.ts");
    for (const [source, name, param, allowed, count] of [
      [index, "run", "command", ["ffmpeg", "ffprobe"], 6],
      [transcribe, "runTranscribeTool", "command", ["ffmpeg", "whisper-cli", "whisper-vad-speech-segments"], 4],
      [decoder, "runBinary", "executable", ["ffmpeg", "ffprobe"], 3],
    ] as const) {
      if (starts(source.fileName).some((site) => site.functionName === name)) {
        assertCheckedExecutables(source, name, param, allowed);
        assertLiteralCallers(source, name, allowed, count);
      }
    }
  });
  test("both narrowed helpers reject an undeclared executable before spawn", async () => {
    for (const [file, name] of [
      ["packages/bridge/src/inspection/index.ts", "run"],
      ["packages/bridge/src/inspection/transcribe.ts", "runTranscribeTool"],
    ] as const) {
      const source = moduleSource(file);
      if (!starts(source.fileName).some((site) => site.functionName === name)) continue;
      const fn = functionDeclaration(source, name).getText(source).replace(/^export\s+/, "");
      const js = ts.transpileModule(`${fn}\nglobalThis.subject = ${name};`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
      let spawned = 0;
      class TranscribeError extends Error { }
      const sandbox: { subject?: (command: string, args: string[], timeout: number) => Promise<unknown>; spawn: () => never; TranscribeError: typeof TranscribeError } = {
        spawn: () => { spawned++; throw new Error("process started"); }, TranscribeError,
      };
      runInNewContext(js, sandbox);
      await expect(sandbox.subject!("sh", ["-c", "exit 0"], 1000)).rejects.toThrow();
      expect(spawned).toBe(0);
    }
  });
  test("canary entry points choose their ffmpeg themselves", () => {
    for (const file of ["packages/bridge/inspection-worker/isolation-canary.ts", "packages/bridge/assembly-worker/assembly-canary.ts"]) {
      const source = moduleSource(file);
      if (starts(source.fileName).some((site) => site.functionName === "run")) assertLiteralCallers(source, "run", ["/usr/bin/ffmpeg"], file.includes("inspection-worker") ? 3 : 2);
    }
  });
  test("launcher readiness uses fixed scripts and a separately passed nonce", () => {
    const source = moduleSource("packages/bridge/src/sandbox-launch.ts");
    const declarations: Record<string, ts.VariableDeclaration> = {};
    const visit = (node: ts.Node) => {
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && ["marker", "readyArgs"].includes(node.name.text)) declarations[node.name.text] = node;
      ts.forEachChild(node, visit);
    };
    visit(functionDeclaration(source, "session"));
    const marker = declarations.marker?.initializer;
    expect(marker && ts.isConditionalExpression(marker)).toBe(true);
    if (!marker || !ts.isConditionalExpression(marker)) return;
    expect(marker.condition.getText(source).replace(/\s+/g, "")).toBe('options.exposure==="file"');
    expect(ts.isStringLiteral(marker.whenTrue) && marker.whenTrue.text).toBe('printf %s "$1"');
    expect(ts.isStringLiteral(marker.whenFalse) && marker.whenFalse.text).toBe('if [ -e /sandbox-root ]; then printf parent-root; else printf %s "$1"; fi');
    const ready = declarations.readyArgs?.initializer;
    expect(ready && ts.isArrayLiteralExpression(ready)).toBe(true);
    if (ready && ts.isArrayLiteralExpression(ready)) expect(ready.elements.map((element) => element.getText(source))).toEqual(['"exec"', "name", '"--"', '"/bin/sh"', '"-c"', "marker", '"sh"', "nonce"]);
  });
  test("canary shells run fixed scripts or a fixed finite exit-code list", () => {
    const source = moduleSource("packages/bridge/src/sandbox-canary.ts");
    const shellArrays: string[][] = [];
    const envNames: string[] = [];
    const scripts: Record<string, ts.Expression | undefined> = {};
    const visit = (node: ts.Node) => {
      if (ts.isArrayLiteralExpression(node) && node.elements[0] && ts.isStringLiteral(node.elements[0]) && node.elements[0].text === "/bin/sh") shellArrays.push(node.elements.map((part) => part.getText(source)));
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && ["PROBE_WRAPPER", "NET_CENSUS"].includes(node.name.text)) scripts[node.name.text] = node.initializer;
      if (ts.isPropertyAccessExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.getText(source) === "process.env") envNames.push(node.name.text);
      ts.forEachChild(node, visit);
    };
    visit(source);
    expect(shellArrays).toEqual([
      ['"/bin/sh"', '"-c"', "PROBE_WRAPPER", "nonce", "...argv"],
      ['"/bin/sh"', '"-c"', '`printf %s "$0"; exit ${code}`', "codeNonce"],
      ['"/bin/sh"', '"-c"', '\'printf %s "$0"; kill -KILL $$\'', "killNonce"],
      ['"/bin/sh"', '"-c"', "PROBE_WRAPPER", "probeDiscrimNonce", '"/usr/bin/true"'],
      ['"/bin/sh"', '"-c"', '\'printf overwrite > "$1"; cat "$1"\'', '"sh"', "sentinelPath"],
      ['"/bin/sh"', '"-c"', '\'printf %s "$1" > /tmp/backlot-scratch && cat /tmp/backlot-scratch\'', '"sh"', "token"],
      ['"/bin/sh"', '"-c"', '\'mkdir -p /workspace && printf %s "$1" > /workspace/marker\'', '"sh"', "marker"],
      ['"/bin/sh"', '"-c"', "NET_CENSUS"],
    ]);
    expect(scripts.PROBE_WRAPPER && ts.isStringLiteral(scripts.PROBE_WRAPPER)).toBe(true);
    const census = scripts.NET_CENSUS;
    expect(census && ts.isTaggedTemplateExpression(census) && ts.isNoSubstitutionTemplateLiteral(census.template)).toBe(true);
    expect(envNames).toEqual(["CANARY_HTTPS_URL", "CLOUD_RUN_EXECUTION", "CANARY_HTTPS_URL"]);
    const host = calls(source, (call) => ts.isIdentifier(call.expression) && call.expression.text === "runHost");
    const allowedHostPrograms: Readonly<Record<string, true>> = { SANDBOX_LAUNCHER: true, '"/bin/cat"': true, '"/bin/sh"': true, '"/usr/bin/curl"': true, '"/usr/bin/perl"': true };
    const unexpectedPrograms = host.map((call) => call.arguments[0]?.getText(source)).filter((program) => program === undefined || !Object.hasOwn(allowedHostPrograms, program));
    expect(unexpectedPrograms).toEqual([]);
    const shell = host.find((call) => call.arguments[0]?.getText(source) === '"/bin/sh"')!;
    expect(shell.arguments[1]?.getText(source)).toBe('["-c", NET_CENSUS]');
    expect(source.text).toContain("for (const code of [0, 1, 7, 126, 127, 128, 255])");
  });
  test("canary and launcher pass only their documented environment values", () => {
    const canary = moduleSource("packages/bridge/src/sandbox-canary.ts");
    expect(functionDeclaration(canary, "runHost").body!.getText(canary)).toContain('env: { PATH: "/usr/bin:/bin:/usr/local/bin" }');
    const direct = starts(join(ROOT, "packages/bridge/src/sandbox-canary.ts")).filter((site) => site.functionName === "proveSandboxConfinement");
    expect(direct.map((site) => siteArguments(site)[0]?.getText(canary))).toEqual(["SANDBOX_LAUNCHER", "SANDBOX_LAUNCHER", "SANDBOX_LAUNCHER"]);
    const launcher = moduleSource("packages/bridge/src/sandbox-launch.ts");
    const env = functionDeclaration(launcher, "sandboxChildEnv");
    const names: string[] = [];
    const visit = (node: ts.Node) => {
      if (ts.isPropertyAccessExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.getText(launcher) === "process.env") names.push(node.name.text);
      if (ts.isElementAccessExpression(node) && node.expression.getText(launcher) === "process.env") names.push("<computed>");
      ts.forEachChild(node, visit);
    };
    visit(env);
    expect(names).toEqual(["BACKLOT_CONTROL_STORE_ROOT", "BACKLOT_CONTROL_STORE_ROOT", "BACKLOT_CONTROL_STORE_ROOT", "BACKLOT_CONTROLS_DIR", "BACKLOT_CONTROLS_DIR", "BACKLOT_CONTROLS_DIR"]);
    const pushes = calls(launcher, (call) => containingFunction(call) === "sandboxChildEnv" && ts.isPropertyAccessExpression(call.expression) && call.expression.getText(launcher) === "env.push");
    expect(pushes.map((call) => call.arguments[0]?.getText(launcher))).toEqual([
      '`BACKLOT_CONTROL_STORE_ROOT=${process.env.BACKLOT_CONTROL_STORE_ROOT}`',
      '`BACKLOT_CONTROLS_DIR=${process.env.BACKLOT_CONTROLS_DIR}`',
    ]);
    expect(launcher.text).toContain('Object.freeze({ PATH: "/usr/bin:/bin" })');
  });
  test("worker gate constructors do not take executable paths from requests", () => {
    const decoder = moduleSource("packages/bridge/inspection-worker/decode.ts");
    const gates = moduleSource("packages/bridge/inspection-worker/shot-gates.ts");
    const constructors: ts.NewExpression[] = [];
    for (const source of [decoder, gates]) {
      const visit = (node: ts.Node) => {
        if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "FfprobeTechnicalGate") constructors.push(node);
        ts.forEachChild(node, visit);
      };
      visit(source);
    }
    expect(constructors).toHaveLength(3);
    for (const ctor of constructors) { expect(ctor.arguments).toHaveLength(1); expect(objectFields(ctor.arguments?.[0])).toEqual(["resolvePath"]); }
    const camera = calls(gates, (call) => ts.isPropertyAccessExpression(call.expression) && call.expression.name.text === "inspect" && ts.isNewExpression(call.expression.expression) && call.expression.expression.expression.getText() === "CameraStabilityGate");
    expect(camera).toHaveLength(1);
    const invocation = camera[0]!;
    expect(invocation.arguments).toHaveLength(1);
    const construction = (invocation.expression as ts.PropertyAccessExpression).expression as ts.NewExpression;
    expect(construction.arguments?.[0]?.getText(gates).replace(/\s+/g, "")).toBe('{ffmpegPath:"/usr/bin/ffmpeg"}');
    const technical = moduleSource("packages/gates/src/technical.ts");
    const selectors = calls(technical, (call) => ts.isIdentifier(call.expression) && call.expression.text === "findExecutable");
    expect(selectors.map((call) => call.arguments[1]?.getText(technical))).toEqual(['"ffprobe"', '"ffmpeg"']);
    expect(functionDeclaration(technical, "findExecutable").body!.getText(technical)).toContain("/opt/homebrew/bin/${defaultName}");
    for (const [file, helper] of [["motion-presence.ts", "measureMotion"], ["shot-continuity.ts", "motionAnalysis"]] as const) {
      const source = moduleSource(`packages/gates/src/${file}`);
      const inspectCalls = calls(source, (call) => ts.isIdentifier(call.expression) && call.expression.text === helper && containingFunction(call) === "inspect");
      expect(inspectCalls).toHaveLength(1);
      expect(inspectCalls[0]!.arguments.map((arg) => arg.getText(source))).toEqual(["videoPath"]);
      expect(functionDeclaration(source, "resolveFfmpeg").body!.getText(source)).toContain('["/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg", "ffmpeg"]');
    }
    for (const name of ["MotionPresenceGate", "ShotContinuityGate"]) {
      const found = calls(gates, (call) => ts.isPropertyAccessExpression(call.expression) && call.expression.name.text === "inspect" && ts.isNewExpression(call.expression.expression) && call.expression.expression.expression.getText() === name);
      expect(found).toHaveLength(1);
      expect(found[0]!.arguments.map((arg) => arg.getText(gates))).toEqual(["path"]);
    }
  });
  test("assembly starts are declared commands, and the bundle child is the one process start left", () => {
    // CARRY 150 and 153: the probes, stitch, conform, loudness and film look each run a declared assembly command.
    const files = ["packages/assembly/src/assemble.ts", "packages/assembly/src/film-look.ts"];
    for (const file of files) expect(starts(join(ROOT, file))).toEqual([]);
    const used = new Set<string>();
    for (const file of files) {
      const visit = (node: ts.Node) => {
        if (ts.isStringLiteral(node) && node.text.startsWith("assembly-") && !node.text.startsWith("assembly-job-")) used.add(node.text);
        ts.forEachChild(node, visit);
      };
      visit(moduleSource(file));
    }
    expect([...used].sort()).toEqual(Object.keys(ASSEMBLY_COMMANDS).map((key) => key.slice(key.indexOf("/") + 1)).sort());
    const bundle = moduleSource("packages/assembly/src/bundle-subprocess.ts");
    expect(functionDeclaration(bundle, "bundleInSubprocess").body!.getText(bundle)).toContain('path.resolve(__dirname, "bundle-entry.ts")');
    const bundleStarts = starts(join(ROOT, "packages/assembly/src/bundle-subprocess.ts"));
    expect(bundleStarts).toHaveLength(1);
    expect(siteArguments(bundleStarts[0]!)[0]?.getText(bundle)).toBe("[process.execPath, entryScript]");
  });
  test("the assembly declaration is the reviewed grammar's document, and every command loads through the safety grammar", () => {
    expect(readFileSync(join(ROOT, "contracts/studio/tool-commands/assembly.json"), "utf8")).toBe(`${JSON.stringify(assemblyCommandSet(), null, 2)}\n`);
    const ids = loadStudioToolRegistry().commands.filter((command) => command.id.startsWith("assembly-")).map((command) => `${command.tool}/${command.id}`);
    expect(ids).toEqual(Object.keys(ASSEMBLY_COMMANDS));
    const declared = loadStudioToolRegistry().commandsById["ffmpeg/assembly-loudness"]!;
    expect(() => validateStudioCommandSafety({ ...declared, argv: [...declared.argv, "-y"] })).toThrow("assembly-loudness: argv differs from its reviewed grammar");
  });
  test("each declared assembly argv is the argv the assembler built before, with its values as parameters", () => {
    const before: Readonly<Record<string, readonly string[]>> = {
      "ffprobe/assembly-frame-count": ["ffprobe", "-v", "error", "-select_streams", "v:0", "-count_packets", "-show_entries", "stream=nb_read_packets", "-of", "csv=p=0", "<input>"],
      "ffprobe/assembly-audio-duration": ["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", "<input>"],
      "ffprobe/assembly-video-duration": ["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=duration,time_base,duration_ts", "-of", "json", "<input>"],
      "ffprobe/assembly-wav-streams": ["ffprobe", "-v", "error", "-show_streams", "-show_entries", "stream=codec_type,codec_name,sample_rate,channels,time_base,duration_ts", "-of", "json", "<input>"],
      "ffprobe/assembly-timing-packets": ["ffprobe", "-v", "error", "-show_streams", "-show_packets", "-show_entries", "stream=index,codec_type,time_base,start_time,avg_frame_rate,r_frame_rate,duration_ts:packet=stream_index,pts", "-of", "json", "<input>"],
      "ffprobe/assembly-audio-present": ["ffprobe", "-v", "error", "-select_streams", "a", "-show_entries", "stream=index", "-of", "csv=p=0", "<input>"],
      "ffmpeg/assembly-stitch-picture": ["ffmpeg", "-y", "-v", "error", "-f", "concat", "-safe", "0", "-i", "<video>", "-map", "0:v:0", "-c:v", "copy", "-r", "<fps>", "-movflags", "+faststart", "<output>"],
      "ffmpeg/assembly-stitch-program": ["ffmpeg", "-y", "-v", "error", "-f", "concat", "-safe", "0", "-i", "<video>", "-f", "concat", "-safe", "0", "-i", "<audio>", "-map", "0:v:0", "-map", "1:a:0", "-c:v", "copy", "-r", "<fps>", "-c:a", "aac", "-b:a", "320k", "-cutoff", "18000", "-movflags", "+faststart", "<output>"],
      "ffmpeg/assembly-conform-audio": ["ffmpeg", "-y", "-i", "<input>", "-c:v", "copy", "-af", "<filter>", "-c:a", "aac", "<output>"],
      "ffmpeg/assembly-conform-linear": ["ffmpeg", "-y", "-v", "error", "-i", "<input>", "-map", "0:v?", "-map", "0:a", "-c:v", "copy", "-af", "<filter>", "-c:a", "aac", "-b:a", "256k", "-ar", "48000", "-ac", "2", "-movflags", "+faststart", "<output>"],
      "ffmpeg/assembly-loudness": ["ffmpeg", "-nostats", "-i", "<input>", "-filter_complex", "ebur128=peak=true", "-f", "null", "-"],
      "ffmpeg/assembly-film-look": ["ffmpeg", "-y", "-v", "error", "-i", "<input>", "-f", "lavfi", "-i", "<plate>", "-filter_complex", "<graph>", "-map", "[v]", "-map", "0:a?", "-c:v", "libx264", "-preset", "slow", "-tune", "grain", "-crf", "<crf>", "-pix_fmt", "yuv420p", "-profile:v", "high", "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-fps_mode", "cfr", "-r", "<fps>", "-frames:v", "<frames>", "-c:a", "copy", "-movflags", "+faststart", "<output>"],
    };
    const commands = loadStudioToolRegistry().commandsById;
    expect(Object.keys(before).sort()).toEqual(Object.keys(ASSEMBLY_COMMANDS).sort());
    for (const [key, argv] of Object.entries(before)) {
      expect(commands[key]!.argv.map((part) => (typeof part === "string" ? part : `<${part.param}>`))).toEqual([...argv]);
    }
  });
  test("generated filters, plates and graphs match the declared patterns, and nothing else does", () => {
    const accepts = (id: string, name: string, value: string) => new RegExp(`^(?:${ASSEMBLY_COMMANDS[`ffmpeg/${id}`]!.params[name]!.pattern})$`).test(value);
    const want: LoudnessExpectation = { targetLufs: -16, toleranceLu: 1, maxLoudnessRangeLu: 11, maxTruePeakDbfs: -1 };
    for (const seconds of [0.5, 12.345678, 4.166666666666667]) expect(accepts("assembly-conform-audio", "filter", conformAudioFilter(want, seconds))).toBe(true);
    for (const gain of [-3.2146, 0, 12.5]) for (const ceiling of [-2, -1.5, -0.25]) expect(accepts("assembly-conform-linear", "filter", linearConformFilter(gain, ceiling))).toBe(true);
    const look: FilmLookOptions = { grainStrength: 9, grainSigma: 0.8, grainSeed: 42, weavePx: { x: 0.6, y: 0.4 }, crf: 18 };
    expect(accepts("assembly-film-look", "plate", grainPlateSource({ fps: 30, frames: 150, width: 1920, height: 1080 }))).toBe(true);
    expect(accepts("assembly-film-look", "graph", filmLookFilterGraph({ fps: 24, frames: 240, width: 1920, height: 1080, look }))).toBe(true);
    expect(accepts("assembly-film-look", "graph", filmLookFilterGraph({ fps: 25, frames: 10, width: 640, height: 360, look: { ...look, grainStrength: 0, weavePx: { x: 0, y: 0 } } }))).toBe(true);
    expect(accepts("assembly-film-look", "graph", "[0:v]null[v]")).toBe(false);
    expect(accepts("assembly-conform-audio", "filter", "acompressor,volume=10")).toBe(false);
  });
  test("Remotion's Chromium start is the one start outside the command runner, and its sandbox is the proof", () => {
    // CARRY 167: @remotion/renderer (assemble.ts:7) starts Chromium and the compositor itself (BrowserRunner.js:82, compositor.js).
    // The sandbox confines that tree. Its proof is the deployed assembler canary, which renders through RemotionAssembler under
    // the sandbox launcher, and proveSandboxConfinement, which checks the confinement the canary relies on.
    expect(moduleSource("packages/assembly/src/assemble.ts").text).toContain('import { renderMedia, selectComposition } from "@remotion/renderer";');
    const canary = readFileSync(join(ROOT, "packages/bridge/assembly-worker/assembly-canary.ts"), "utf8");
    expect(canary).toContain('proveSandboxConfinement("assembler")');
    expect(canary).toContain("assembly=rendered");
    expect(readFileSync(join(ROOT, "packages/bridge/src/sandbox-canary.ts"), "utf8")).toContain("export async function proveSandboxConfinement(");
    expect(readFileSync(join(ROOT, "packages/bridge/src/sandbox-launch.ts"), "utf8")).toContain("export function deployedLauncherRefusal(");
  });
  test("the named exception list holds two starts, runBundleChild and the local program runner, and a third start in any scanned path fails", () => {
    // CARRY 153: the bundle child is this runtime, run with a stdin payload, the parent's environment, its root as cwd and a
    // stderr file. The command runner passes none of those, so the start stays direct. It is the one assembly exception.
    // The local program runner runs program.ts on this host for tests and local runs, and production refuses it. The scanner
    // names a start by its nearest function, which for that runner is its render method.
    const named = ["packages/assembly/src/bundle-subprocess.ts#runBundleChild", "packages/bridge/src/program-client.ts#render"] as const;
    const [bundleKey, runnerKey] = named;
    const assemblyLibrary = (key: string) => key.startsWith("packages/assembly/src/");
    const localRunner = (key: string) => key.startsWith("packages/bridge/src/program-client.ts#");
    expect(Object.keys(ALLOWED).filter(assemblyLibrary)).toEqual([bundleKey]);
    expect(Object.keys(ALLOWED).filter(localRunner)).toEqual([runnerKey]);
    const found = counts(allSites());
    expect(Object.keys(found).filter(assemblyLibrary)).toEqual([bundleKey]);
    expect(Object.keys(found).filter(localRunner)).toEqual([runnerKey]);
    expect(found[bundleKey]).toBe(1);
    expect(found[runnerKey]).toBe(1);
    expect(Object.keys(found).filter((key) => !Object.hasOwn(ALLOWED, key))).toEqual([]);
    const bundle = moduleSource("packages/assembly/src/bundle-subprocess.ts");
    const [site] = starts(join(ROOT, "packages/assembly/src/bundle-subprocess.ts"));
    const line = bundle.getLineAndCharacterOfPosition(site!.node.getStart(bundle)).line;
    expect(bundle.text.split("\n").slice(Math.max(0, line - 3), line).join("\n")).toContain("CARRY 153");
  });
  test("transcription declarations match the four worker invocations", () => {
    const source = moduleSource("packages/bridge/src/inspection/transcribe.ts");
    const sourceCalls = calls(source, (call) => ts.isIdentifier(call.expression) && call.expression.text === "runTranscribeTool");
    const commands = loadStudioToolRegistry().commandsById;
    const ids = ["ffmpeg/transcribe-audio", "whisper/version", "whisper/transcribe", "whisper/vad-speech-segments"];
    expect(sourceCalls).toHaveLength(ids.length);
    // `model` and `vadModel` are the sandbox constants unless the host's own cache is asked for, which production refuses.
    const flat = source.getText().replace(/\s+/g, "");
    expect(flat).toContain('constmodel=modelSource==="local"?join(homedir(),".cache/whisper-models/ggml-large-v3-turbo-q5_0.bin"):MODEL;');
    expect(flat).toContain('constvadModel=modelSource==="local"?join(homedir(),".cache/whisper/ggml-silero-v5.1.2.bin"):VAD_MODEL;');
    for (let i = 0; i < ids.length; i++) {
      const call = sourceCalls[i]!, executable = call.arguments[0], args = call.arguments[1];
      if (!executable || !ts.isStringLiteral(executable) || !args || !ts.isArrayLiteralExpression(args)) throw new Error("transcription command is not a fixed argument array");
      const convert = (node: ts.Expression): string | { param: string } => {
        if (ts.isStringLiteral(node)) return node.text;
        const text = node.getText(source).replace(/\s+/g, "");
        if (text === "String(TRANSCRIBE_MAX_WAV_BYTES)") return "536870912";
        if (text === "MODEL" || text === "model") return "/opt/whisper/ggml-large-v3-turbo-q5_0.bin";
        if (text === "VAD_MODEL" || text === "vadModel") return "/opt/whisper/ggml-silero-v5.1.2.bin";
        const symbols: Record<string, string> = { "AUDIO_FORMATS[request.mediaType]!": "format", path: "input", wav: i === 0 ? "output" : "input", native: "output" };
        if (!Object.hasOwn(symbols, text)) throw new Error(`unexpected transcription argument ${text}`);
        return { param: symbols[text]! };
      };
      expect([executable.text, ...args.elements.map(convert)]).toEqual(commands[ids[i]!]!.argv);
    }
  });
  test("decoder declarations keep their three fixed argument arrays", () => {
    const decoder = moduleSource("packages/bridge/inspection-worker/decode.ts");
    const sourceCalls = calls(decoder, (call) => ts.isIdentifier(call.expression) && call.expression.text === "runBinary");
    const commands = loadStudioToolRegistry().commandsById;
    const ids = ["ffmpeg/contact-sheet", "ffprobe/audio-duration", "ffmpeg/image-to-video"];
    expect(sourceCalls).toHaveLength(ids.length);
    for (let i = 0; i < ids.length; i++) {
      const call = sourceCalls[i]!, args = call.arguments[1];
      const executable = call.arguments[0];
      if (!args || !ts.isArrayLiteralExpression(args) || !executable || !ts.isStringLiteral(executable)) throw new Error("decoder command is not a fixed argument array");
      const convert = (node: ts.Expression): string | { param: string } => {
        if (ts.isStringLiteral(node)) return node.text;
        const text = node.getText(decoder).replace(/\s+/g, "");
        const symbols: Record<string, string> = { 'join(dir,"img_%d.png")': "input", tileFilter: "filter", outSheet: "output", path: "input", "String(fps)": "fps", scaleFilter: "filter", "String(targetFrames)": "frames", outPath: "output" };
        if (!Object.hasOwn(symbols, text)) throw new Error(`unexpected decoder argument ${text}`);
        return { param: symbols[text]! };
      };
      expect([executable.text, ...args.elements.map(convert)]).toEqual(commands[ids[i]!]!.argv);
    }
  });
});
