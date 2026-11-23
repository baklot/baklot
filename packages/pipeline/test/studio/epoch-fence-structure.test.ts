import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

/**
 * Every call to a studio write entry point in production source passes its work epoch: an argument where the callee takes
 * one, or an options object with an expectedEpoch property. A call that does neither is reported unless EXCUSED names it.
 * Tests and proof lanes are fixtures, not production source, and are not scanned.
 */

export interface EntryPoint {
  readonly name: string;
  /** Index of the argument that carries the epoch. */
  readonly argument: number;
  /** present: the argument must exist. options: the argument must be an object literal with an expectedEpoch property. */
  readonly form: "present" | "options";
}

export const ENTRY_POINTS: readonly EntryPoint[] = [
  { name: "writeStudioArtifact", argument: 2, form: "options" },
  { name: "prepareStudioArtifactRevision", argument: 3, form: "present" },
  { name: "fenceStudioWorkDatabase", argument: 2, form: "present" },
  { name: "armStudioActionAfterWork", argument: 5, form: "present" },
  { name: "openStudioReviewVersion", argument: 3, form: "options" },
  { name: "prepareStudioDecision", argument: 3, form: "options" },
];

export interface Excused {
  readonly file: string;
  readonly enclosing: string;
  readonly callee: string;
  /** inherited-fence: the database argument is already fenced to the caller's epoch. stopped: unpinned by decision. */
  readonly kind: "inherited-fence" | "stopped";
  readonly reason: string;
}

/**
 * Not read-only uses: none exist. One call passes no epoch argument, for a stated reason, and is removed when its follow-up
 * lands. The test fails when an entry stops matching an unpinned call, so a fixed call cannot stay excused.
 */
export const EXCUSED: readonly Excused[] = [
  {
    file: "packages/pipeline/src/hosted/studio/rounds.ts",
    enclosing: "prepareStudioRoundCall",
    callee: "prepareStudioDecision",
    kind: "stopped",
    reason: "Stopped and left unpinned. It writes a decision challenge over an unfenced database, and no production code calls prepareStudioRoundCall. Pinning needs an expectedEpoch input read at entry and passed at line 388. Each attempt, a three-hunk pin, reflowed unrelated lines of rounds.ts (diff stat 30 insertions, 16 deletions), because HEAD's rounds.ts is not formatter-clean, so each was restored to HEAD. Follow-up: format rounds.ts in its own change, pin it, then delete this entry.",
  },
];

export interface Call {
  readonly file: string;
  readonly line: number;
  readonly callee: string;
  readonly enclosing: string;
  readonly explicit: boolean;
}

const isUndefined = (node: ts.Expression): boolean => ts.isIdentifier(node) && node.text === "undefined";

function hasExpectedEpoch(node: ts.Expression): boolean {
  if (!ts.isObjectLiteralExpression(node)) return false;
  return node.properties.some((property) => {
    if (ts.isShorthandPropertyAssignment(property)) return property.name.text === "expectedEpoch";
    if (!ts.isPropertyAssignment(property)) return false;
    const named = ts.isIdentifier(property.name) || ts.isStringLiteral(property.name) ? property.name.text : undefined;
    return named === "expectedEpoch" && !isUndefined(property.initializer);
  });
}

function passesEpoch(call: ts.CallExpression, entry: EntryPoint): boolean {
  const argument = call.arguments[entry.argument];
  if (argument === undefined || isUndefined(argument)) return false;
  return entry.form === "present" || hasExpectedEpoch(argument);
}

function calleeName(expression: ts.Expression): string | undefined {
  if (ts.isIdentifier(expression)) return expression.text;
  if (ts.isPropertyAccessExpression(expression)) return expression.name.text;
  return undefined;
}

/** The nearest named function that holds the call. A variable counts only when it holds a function, not a plain value. */
function enclosingName(node: ts.Node): string {
  let current: ts.Node | undefined = node.parent;
  while (current !== undefined) {
    if ((ts.isFunctionDeclaration(current) || ts.isMethodDeclaration(current)) && current.name !== undefined) return current.name.getText();
    if (ts.isVariableDeclaration(current) && ts.isIdentifier(current.name) && current.initializer !== undefined
      && (ts.isArrowFunction(current.initializer) || ts.isFunctionExpression(current.initializer))) return current.name.text;
    current = current.parent;
  }
  return "<module>";
}

/** The calls to the entry points in one source file, each marked explicit when it passes its epoch. */
export function callsIn(file: string, text: string): Call[] {
  if (!ENTRY_POINTS.some((entry) => text.includes(entry.name))) return [];
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const calls: Call[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const name = calleeName(node.expression);
      const entry = ENTRY_POINTS.find((item) => item.name === name);
      if (entry !== undefined) {
        const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
        calls.push({ file, line, callee: entry.name, enclosing: enclosingName(node), explicit: passesEpoch(node, entry) });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return calls;
}

const REPOSITORY = fileURLToPath(new URL("../../../../", import.meta.url));
const SCANNED_ROOTS = ["packages", "apps"];
const SKIPPED_DIRECTORIES: Record<string, true> = { node_modules: true, test: true, tests: true, proof: true, dist: true, ".git": true };

/** Production source is a src or server tree, excluding tests and declaration files. */
export function productionFiles(): string[] {
  const found: string[] = [];
  const walk = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        if (SKIPPED_DIRECTORIES[entry.name] !== true) walk(path);
      } else if (entry.isFile()) {
        found.push(relative(REPOSITORY, path).split(sep).join("/"));
      }
    }
  };
  for (const root of SCANNED_ROOTS) walk(join(REPOSITORY, root));
  return found
    .filter((path) => /(^|\/)(src|server)\//.test(path) && path.endsWith(".ts") && !path.endsWith(".test.ts") && !path.endsWith(".d.ts"))
    .sort();
}

function allCalls(): Call[] {
  return productionFiles().flatMap((file) => callsIn(file, readFileSync(join(REPOSITORY, file), "utf8")));
}

describe("epoch fences on studio write entry points", () => {
  const calls = allCalls();

  test("the scan reads production studio source and finds every entry point", () => {
    const files = productionFiles();
    expect(files).toContain("packages/pipeline/src/hosted/studio/artifact-store.ts");
    expect(files).toContain("apps/studio/server/runtime.ts");
    expect(files.some((file) => /\/(test|tests|proof)\//.test(file))).toBe(false);
    const found = new Set(calls.map((call) => call.callee));
    for (const entry of ENTRY_POINTS) expect(found.has(entry.name)).toBe(true);
  });

  test("every call passes its epoch, or is excused with a stated reason", () => {
    const unexplained = calls.filter((call) => !call.explicit && !EXCUSED.some((entry) =>
      entry.file === call.file && entry.enclosing === call.enclosing && entry.callee === call.callee));
    expect(unexplained.map((call) => `${call.file}:${call.line} ${call.callee} in ${call.enclosing}`)).toEqual([]);
  });

  test("every excuse still matches an unpinned call, so a fixed call cannot stay excused", () => {
    const stale = EXCUSED.filter((entry) => !calls.some((call) =>
      !call.explicit && call.file === entry.file && call.enclosing === entry.enclosing && call.callee === entry.callee));
    expect(stale.map((entry) => `${entry.file} ${entry.callee} in ${entry.enclosing}`)).toEqual([]);
  });

  test("every excuse states its reason", () => {
    for (const entry of EXCUSED) expect(entry.reason.trim().length).toBeGreaterThan(40);
  });
});

describe("the epoch analyzer", () => {
  const sample = `
    async function a(db, write, options) {
      await writeStudioArtifact(db, write);
      await writeStudioArtifact(db, write, { clock });
      await writeStudioArtifact(db, write, { clock, expectedEpoch: epoch });
      await writeStudioArtifact(db, write, options);
      await prepareStudioArtifactRevision(tx, prepared, at);
      await prepareStudioArtifactRevision(tx, prepared, at, epoch);
      await fenceStudioWorkDatabase(db, address, undefined);
      await fenceStudioWorkDatabase(db, address, options.expectedEpoch);
      await armStudioActionAfterWork(rt, address, id, until, guard, epoch);
      await armStudioActionAfterWork(rt, address, id, until, guard);
      await openStudioReviewVersion(db, address, input, { expectedEpoch: null });
      await prepareStudioDecision(db, address, input);
      store.writeStudioArtifact(db, write, { expectedEpoch: epoch });
    }
  `;

  test("flags an unpinned call and accepts a pinned one, in the enclosing function", () => {
    const calls = callsIn("sample.ts", sample);
    expect(calls.map((call) => [call.callee, call.explicit])).toEqual([
      ["writeStudioArtifact", false],
      ["writeStudioArtifact", false],
      ["writeStudioArtifact", true],
      ["writeStudioArtifact", false],
      ["prepareStudioArtifactRevision", false],
      ["prepareStudioArtifactRevision", true],
      ["fenceStudioWorkDatabase", false],
      ["fenceStudioWorkDatabase", true],
      ["armStudioActionAfterWork", true],
      ["armStudioActionAfterWork", false],
      ["openStudioReviewVersion", true],
      ["prepareStudioDecision", false],
      ["writeStudioArtifact", true],
    ]);
    expect(new Set(calls.map((call) => call.enclosing))).toEqual(new Set(["a"]));
  });

  test("names a call inside a const by the function that holds it, not the const", () => {
    const wrapped = `
      async function prepareStudioGreenlight(db) {
        const prepared = await prepareStudioDecision(db, address, input, options);
        return prepared;
      }
    `;
    expect(callsIn("wrapped.ts", wrapped).map((call) => call.enclosing)).toEqual(["prepareStudioGreenlight"]);
  });
});
