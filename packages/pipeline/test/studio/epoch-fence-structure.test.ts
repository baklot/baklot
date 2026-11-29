import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

/**
 * Every call to a studio write entry point in production source passes its work epoch: an argument where the callee takes
 * one, or an options object with an expectedEpoch property. A call that does neither is reported unless EXCUSED names it.
 * Tests and proof lanes are fixtures, not production source, and are not scanned.
 *
 * The same principle reaches every writer in studio source, by two further rules:
 * - a bare pass: a function that holds an options object carrying the caller's epoch must not hand that object to a fenced
 *   callee without also giving the callee an epoch. FORWARDED names the passes that are correct because the callee reads
 *   expectedEpoch from the object it receives.
 * - a shadowing read: a writer that was given an epoch and reads its own work fence must use the epoch it was given.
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
  { name: "openStudioIntentReview", argument: 4, form: "options" },
  { name: "requestEditorialRender", argument: 3, form: "options" },
  { name: "rederiveStudioEditDecision", argument: 2, form: "options" },
  { name: "advanceEditorial", argument: 2, form: "options" },
  { name: "advanceFinishing", argument: 2, form: "options" },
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
    file: "packages/pipeline/src/hosted/studio/import/write.ts", enclosing: "runImport", callee: "fenceStudioWorkDatabase", kind: "stopped",
    reason: "An import has no work epoch of its own to expect: it reads the epoch current when each production's write begins and writes through that fence, so a paused or stopped hold refuses it. Nothing earlier chose the epoch.",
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

/** Studio write paths: the studio source tree and the studio server. The epoch rules below read these files. */
const STUDIO_ROOTS = ["packages/pipeline/src/hosted/studio/", "apps/studio/server/"];

/** Parameters named as an epoch carry a work epoch as a value. */
const EPOCH_PARAMETER_NAMES: ReadonlySet<string> = new Set(["expectedEpoch", "expectedWorkEpoch", "workEpoch", "epoch"]);
/** Option members that carry a work epoch. A plain epoch member is usually an output field, so it is not one. */
const EPOCH_MEMBER_NAMES: ReadonlySet<string> = new Set(["expectedEpoch", "expectedWorkEpoch", "workEpoch"]);
const EPOCH_MEMBER_PATTERN = /\b(?:expectedEpoch|expectedWorkEpoch|workEpoch)\b/;
/** Calls that enforce the fence on a transaction. Called without an epoch, they read the caller's own fence instead. */
const FENCE_CALLEES: ReadonlySet<string> = new Set(["fenceStudioWorkDatabase", "assertStudioWorkActive"]);
const ENTRY_NAMES: ReadonlySet<string> = new Set(ENTRY_POINTS.map((entry) => entry.name));

/** A parameter that carries a work epoch into its function. */
export interface Carrier {
  readonly name: string;
  /** options: an options object whose type carries expectedEpoch. epoch: a parameter named as an epoch. */
  readonly kind: "options" | "epoch";
  /** Whether the body reads the epoch the parameter holds. */
  readonly used: boolean;
}

/** One call in a function body. */
export interface BodyCall {
  readonly callee: string;
  readonly line: number;
  /** Identifiers passed as arguments. A bare options object is one of them. */
  readonly identifiers: readonly string[];
  /** Whether an argument supplies an epoch: a value named as one, or an object literal that sets expectedEpoch. */
  readonly suppliesEpoch: boolean;
}

/** What the epoch rules need from one named function in studio source. */
export interface FunctionFact {
  readonly file: string;
  readonly line: number;
  readonly name: string;
  readonly carriers: readonly Carrier[];
  readonly calls: readonly BodyCall[];
  /** The body calls an entry point or a fence, so the function writes under the fence. */
  readonly fenced: boolean;
  /** The body reads the work fence itself: readStudioWorkFence, or a fence call that passes no epoch. */
  readonly readsFence: boolean;
}

/** An options object handed bare to a fenced callee, with no argument that supplies the epoch. */
export interface BarePass {
  readonly file: string;
  readonly line: number;
  readonly callee: string;
  readonly enclosing: string;
  readonly carrier: string;
}

/** A bare pass that is correct because the callee reads expectedEpoch from the object it receives. */
export interface Forwarded {
  readonly file: string;
  readonly enclosing: string;
  readonly callee: string;
  readonly reason: string;
}

export const FORWARDED: readonly Forwarded[] = [
  {
    file: "packages/pipeline/src/hosted/studio/lock.ts", enclosing: "commitLock", callee: "commitStudioTransition",
    reason: "commitLock hands its options object to commitStudioTransition, which fences on options.expectedEpoch (controller-core.ts:202).",
  },
  {
    file: "packages/pipeline/src/hosted/studio/agent-candidates.ts", enclosing: "acceptStudioAgentCandidate", callee: "prepareCandidateAcceptance",
    reason: "prepareCandidateAcceptance reads input.expectedEpoch for the candidate view and fences on the view's work epoch (agent-candidates.ts:372).",
  },
  {
    file: "packages/pipeline/src/hosted/studio/agent-candidates.ts", enclosing: "prepareStudioAgentCandidateAccept", callee: "prepareCandidateAcceptance",
    reason: "prepareCandidateAcceptance reads input.expectedEpoch for the candidate view and fences on the view's work epoch (agent-candidates.ts:372).",
  },
  {
    file: "packages/pipeline/src/hosted/studio/front-door.ts", enclosing: "studioWithdrawStageNote", callee: "withdrawStageNote",
    reason: "withdrawStageNote reads input.expectedEpoch and asserts the work fence on it before it writes (stage-calls.ts:606).",
  },
];

export interface Source {
  readonly file: string;
  readonly text: string;
}

/** The members a type declares, and the names of the types it extends or intersects. */
interface Shape {
  readonly members: readonly ts.TypeElement[];
  readonly names: readonly string[];
}

function shapeOf(statement: ts.InterfaceDeclaration | ts.TypeAliasDeclaration): Shape {
  const members: ts.TypeElement[] = [];
  const names: string[] = [];
  const addType = (type: ts.TypeNode): void => {
    if (ts.isTypeLiteralNode(type)) members.push(...type.members);
    else if (ts.isIntersectionTypeNode(type)) type.types.forEach(addType);
    else if (ts.isTypeReferenceNode(type)) names.push(type.typeName.getText());
  };
  if (ts.isInterfaceDeclaration(statement)) {
    members.push(...statement.members);
    for (const clause of statement.heritageClauses ?? []) {
      for (const type of clause.types) names.push(type.expression.getText());
    }
  } else {
    addType(statement.type);
  }
  return { members, names };
}

/**
 * Type names that carry expectedEpoch: a type that declares the property, or extends or intersects a type that does. Only
 * declared members count, so a type that mentions the property inside a method signature does not carry it.
 */
export function epochTypesIn(sources: readonly Source[]): Set<string> {
  const declared = new Map<string, Shape>();
  for (const { file, text } of sources) {
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    for (const statement of source.statements) {
      if (ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement)) declared.set(statement.name.text, shapeOf(statement));
    }
  }
  const carriers = new Set<string>();
  let grew = true;
  while (grew) {
    grew = false;
    for (const [name, shape] of declared) {
      if (carriers.has(name)) continue;
      const own = shape.members.some((member) => ts.isPropertySignature(member) && EPOCH_MEMBER_NAMES.has(member.name.getText()));
      if (own || shape.names.some((other) => carriers.has(other))) {
        carriers.add(name);
        grew = true;
      }
    }
  }
  return carriers;
}

function namedFunctionOf(node: ts.Node): { readonly name: string; readonly fn: ts.FunctionLikeDeclaration } | null {
  if ((ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) && node.name !== undefined && node.body !== undefined) {
    return { name: node.name.getText(), fn: node };
  }
  if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer !== undefined
    && (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))) {
    return { name: node.name.text, fn: node.initializer };
  }
  return null;
}

function carrierKind(parameter: ts.ParameterDeclaration, source: ts.SourceFile, epochTypes: ReadonlySet<string>): Carrier["kind"] | null {
  if (!ts.isIdentifier(parameter.name)) return null;
  if (EPOCH_PARAMETER_NAMES.has(parameter.name.text)) return "epoch";
  const type = parameter.type?.getText(source) ?? "";
  const carries = EPOCH_MEMBER_PATTERN.test(type) || [...epochTypes].some((name) => new RegExp(`\\b${name}\\b`).test(type));
  return carries ? "options" : null;
}

/** Whether a body reads the epoch a carrier holds: an epoch member of an options object, or the named epoch. */
function carrierUsed(body: ts.Node, source: ts.SourceFile, name: string, kind: Carrier["kind"]): boolean {
  let used = false;
  const visit = (node: ts.Node): void => {
    if (used) return;
    if (kind === "options" && ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression)
      && node.expression.text === name && EPOCH_MEMBER_NAMES.has(node.name.text)) used = true;
    if (kind === "options" && ts.isVariableDeclaration(node) && ts.isObjectBindingPattern(node.name) && node.initializer !== undefined
      && ts.isIdentifier(node.initializer) && node.initializer.text === name
      && node.name.elements.some((element) => EPOCH_MEMBER_NAMES.has((element.propertyName ?? element.name).getText(source)))) used = true;
    if (kind === "epoch" && ts.isIdentifier(node) && node.text === name) {
      // A property name (x.name, or name: value in an object literal) is not a use of the parameter.
      const named = (ts.isPropertyAccessExpression(node.parent) || ts.isPropertyAssignment(node.parent)) && node.parent.name === node;
      if (!named) used = true;
    }
    ts.forEachChild(node, visit);
  };
  visit(body);
  return used;
}

function suppliesEpoch(argument: ts.Expression): boolean {
  if (ts.isIdentifier(argument)) return EPOCH_PARAMETER_NAMES.has(argument.text);
  if (ts.isPropertyAccessExpression(argument)) return /epoch/i.test(argument.name.text);
  return hasExpectedEpoch(argument);
}

function factOf(file: string, source: ts.SourceFile, name: string, fn: ts.FunctionLikeDeclaration, epochTypes: ReadonlySet<string>): FunctionFact {
  const calls: BodyCall[] = [];
  let fenced = false;
  let readsFence = false;
  const visit = (node: ts.Node): void => {
    if (node !== fn && namedFunctionOf(node) !== null) return;
    if (ts.isCallExpression(node)) {
      const callee = calleeName(node.expression);
      if (callee !== undefined) {
        const args = [...node.arguments];
        const third = args[2];
        const identifiers = args.flatMap((argument) => (ts.isIdentifier(argument) ? [argument.text] : []));
        calls.push({ callee, line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1, identifiers, suppliesEpoch: args.some(suppliesEpoch) });
        if (ENTRY_NAMES.has(callee) || FENCE_CALLEES.has(callee)) fenced = true;
        if (callee === "readStudioWorkFence" || (FENCE_CALLEES.has(callee) && (third === undefined || isUndefined(third)))) readsFence = true;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(fn);
  const carriers: Carrier[] = [];
  for (const parameter of fn.parameters) {
    const kind = carrierKind(parameter, source, epochTypes);
    if (kind === null || !ts.isIdentifier(parameter.name)) continue;
    const used = fn.body !== undefined && carrierUsed(fn.body, source, parameter.name.text, kind);
    carriers.push({ name: parameter.name.text, kind, used });
  }
  return { file, line: source.getLineAndCharacterOfPosition(fn.getStart(source)).line + 1, name, carriers, calls, fenced, readsFence };
}

/** The facts of every named function in one source file. A call belongs to the nearest named function that holds it. */
export function functionFactsIn(file: string, text: string, epochTypes: ReadonlySet<string>): FunctionFact[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const facts: FunctionFact[] = [];
  const visit = (node: ts.Node): void => {
    const named = namedFunctionOf(node);
    if (named !== null) facts.push(factOf(file, source, named.name, named.fn, epochTypes));
    ts.forEachChild(node, visit);
  };
  visit(source);
  return facts;
}

/**
 * Bare passes: an options object that carries an epoch is handed to a fenced callee as a whole, and no argument of that call
 * supplies the epoch. A callee is fenced when it is an entry point, or when its name is declared once in studio source and its
 * body calls an entry point or a fence. The name rule keeps a common name from marking an unrelated function.
 */
export function barePassesIn(facts: readonly FunctionFact[]): BarePass[] {
  const declarations = new Map<string, number>();
  for (const fact of facts) declarations.set(fact.name, (declarations.get(fact.name) ?? 0) + 1);
  const fencedNames = new Set(facts.filter((fact) => fact.fenced && declarations.get(fact.name) === 1).map((fact) => fact.name));
  const passes: BarePass[] = [];
  for (const fact of facts) {
    const options = fact.carriers.filter((carrier) => carrier.kind === "options").map((carrier) => carrier.name);
    if (options.length === 0) continue;
    for (const call of fact.calls) {
      if (call.suppliesEpoch || !(ENTRY_NAMES.has(call.callee) || fencedNames.has(call.callee))) continue;
      for (const identifier of call.identifiers) {
        if (options.includes(identifier)) passes.push({ file: fact.file, line: call.line, callee: call.callee, enclosing: fact.name, carrier: identifier });
      }
    }
  }
  return passes;
}

/** Writers that read their own work fence although they were given an epoch, and never use that epoch. */
export function shadowingReadsIn(facts: readonly FunctionFact[]): FunctionFact[] {
  return facts.filter((fact) => fact.fenced && fact.readsFence && fact.carriers.length > 0 && !fact.carriers.some((carrier) => carrier.used));
}

function studioSources(): Source[] {
  return productionFiles()
    .filter((file) => STUDIO_ROOTS.some((root) => file.startsWith(root)))
    .map((file) => ({ file, text: readFileSync(join(REPOSITORY, file), "utf8") }));
}

function studioFacts(): FunctionFact[] {
  const sources = studioSources();
  const epochTypes = epochTypesIn(sources);
  return sources.flatMap(({ file, text }) => functionFactsIn(file, text, epochTypes));
}

/**
 * Writers that pin their fence to the work epoch a stored record names, not to whichever epoch is active when they write:
 * the call that enforces the fence must pass that epoch. The decision engine does this for a passkey challenge
 * (review.ts, `assertStudioWorkActive(..., preparedEpoch)`), and the history of a refused decision follows the same epoch.
 */
export interface PinnedWriter {
  readonly file: string;
  readonly enclosing: string;
  readonly callee: string;
  /** Index of the argument that carries the epoch. */
  readonly argument: number;
  readonly reason: string;
}

export const PINNED_WRITERS: readonly PinnedWriter[] = [
  {
    file: "packages/pipeline/src/hosted/studio/review-refusals.ts", enclosing: "recordStaleDecisionRefusal", callee: "assertStudioWorkActive", argument: 2,
    reason: "the history of a refused decision is written under the work epoch its challenge was prepared under (review.ts recordStudioDecision), so a pause and a resume between the refusal and the audit write keep it out.",
  },
];

/** The calls to one fence callee inside one named function, each marked explicit when it passes the epoch. */
export function pinnedCallsIn(file: string, text: string, writer: PinnedWriter): Call[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const entry: EntryPoint = { name: writer.callee, argument: writer.argument, form: "present" };
  const found: Call[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && calleeName(node.expression) === writer.callee && enclosingName(node) === writer.enclosing) {
      found.push({ file, line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1, callee: writer.callee, enclosing: writer.enclosing, explicit: passesEpoch(node, entry) });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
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

  test("no studio function hands an options object carrying an epoch to a fenced callee without an epoch, unless forwarded", () => {
    const passes = barePassesIn(studioFacts()).filter((pass) => !FORWARDED.some((entry) =>
      entry.file === pass.file && entry.enclosing === pass.enclosing && entry.callee === pass.callee));
    expect(passes.map((pass) => `${pass.file}:${pass.line} ${pass.callee} in ${pass.enclosing} passes ${pass.carrier}`)).toEqual([]);
  });

  test("every forwarded pass still matches a bare pass, and its callee reads the epoch from the object it receives", () => {
    const facts = studioFacts();
    const passes = barePassesIn(facts);
    const stale = FORWARDED.filter((entry) => !passes.some((pass) =>
      pass.file === entry.file && pass.enclosing === entry.enclosing && pass.callee === entry.callee));
    const unread = FORWARDED.filter((entry) => !facts.some((fact) =>
      fact.name === entry.callee && fact.carriers.some((carrier) => carrier.kind === "options" && carrier.used)));
    expect(stale.map((entry) => `${entry.file} ${entry.callee} in ${entry.enclosing}`)).toEqual([]);
    expect(unread.map((entry) => `${entry.file} ${entry.callee} in ${entry.enclosing}`)).toEqual([]);
  });

  test("no studio writer reads its own work fence when it was given an epoch and never uses that epoch", () => {
    const shadows = shadowingReadsIn(studioFacts());
    expect(shadows.map((fact) => `${fact.file}:${fact.line} ${fact.name}`)).toEqual([]);
  });

  test("every excuse states its reason", () => {
    for (const entry of EXCUSED) expect(entry.reason.trim().length).toBeGreaterThan(40);
    for (const entry of FORWARDED) expect(entry.reason.trim().length).toBeGreaterThan(40);
  });

  test("a writer that pins its fence to the epoch a record names passes that epoch in every fence call", () => {
    for (const writer of PINNED_WRITERS) {
      const found = pinnedCallsIn(writer.file, readFileSync(join(REPOSITORY, writer.file), "utf8"), writer);
      expect(found.length).toBeGreaterThan(0);
      expect(found.filter((call) => !call.explicit).map((call) => `${call.file}:${call.line} ${call.callee} in ${call.enclosing}`)).toEqual([]);
      expect(writer.reason.trim().length).toBeGreaterThan(40);
    }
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
      await openStudioIntentReview(db, address, "board", input, options);
      await openStudioIntentReview(db, address, "board", input, { ...options, expectedEpoch: epoch });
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
      ["openStudioIntentReview", false],
      ["openStudioIntentReview", true],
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

  test("the bare-pass rule flags an options object handed whole to a fenced callee, and accepts an explicit epoch", () => {
    const text = `
      async function writeIt(db, address, options: StudioClockOptions) {
        return fenceStudioWorkDatabase(db, address, options.expectedEpoch);
      }
      async function bad(db, address, options: StudioClockOptions) {
        return writeIt(db, address, options);
      }
      async function good(db, address, options: StudioClockOptions, workEpoch: string | null) {
        return writeIt(db, address, { ...options, expectedEpoch: workEpoch });
      }
      async function unrelated(db, address, options: StudioPlanReadOptions) {
        return writeIt(db, address, options);
      }
    `;
    const facts = functionFactsIn("sample.ts", text, new Set(["StudioClockOptions"]));
    expect(barePassesIn(facts).map((pass) => [pass.callee, pass.enclosing, pass.carrier])).toEqual([["writeIt", "bad", "options"]]);
  });

  test("the bare-pass rule accepts an options object whose call also names the epoch", () => {
    const text = `
      async function writeIt(db, address, options: StudioClockOptions, epoch: string | null) {
        return fenceStudioWorkDatabase(db, address, epoch);
      }
      async function forwardsWithEpoch(db, address, options: StudioClockOptions) {
        return writeIt(db, address, options, options.expectedEpoch);
      }
    `;
    const facts = functionFactsIn("sample.ts", text, new Set(["StudioClockOptions"]));
    expect(barePassesIn(facts)).toEqual([]);
  });

  test("the shadowing-read rule flags a writer that reads its own fence and never uses the epoch it was given", () => {
    const text = `
      async function shadows(db, address, options: StudioClockOptions) {
        const fence = await readStudioWorkFence(db, address);
        return writeStudioArtifact(db, write, { clock: options.clock, expectedEpoch: fence.epoch });
      }
      async function honours(db, address, options: StudioClockOptions) {
        const fence = options.expectedEpoch !== undefined ? { epoch: options.expectedEpoch } : await readStudioWorkFence(db, address);
        return writeStudioArtifact(db, write, { expectedEpoch: fence.epoch });
      }
      async function named(db, address, expectedEpoch: string | null) {
        const fence = await readStudioWorkFence(db, address);
        return writeStudioArtifact(db, write, { expectedEpoch: fence.epoch });
      }
      async function forwards(db, address, expectedEpoch: string | null) {
        return writeStudioArtifact(db, write, { expectedEpoch });
      }
    `;
    const facts = functionFactsIn("sample.ts", text, new Set(["StudioClockOptions"]));
    expect(shadowingReadsIn(facts).map((fact) => fact.name)).toEqual(["shadows", "named"]);
  });

  test("the pinned-writer rule flags a fence call without the record's epoch and accepts one that passes it", () => {
    const text = `
      async function pinned(db, address, challenge) { await assertStudioWorkActive(db, address, challenge.preparedWorkEpoch.epoch); }
      async function unpinned(db, address) { await assertStudioWorkActive(db, address); }
      async function undef(db, address) { await assertStudioWorkActive(db, address, undefined); }
      async function other(db, address) { await assertStudioWorkActive(db, address); }
    `;
    const writer = (enclosing: string): PinnedWriter => ({ file: "sample.ts", enclosing, callee: "assertStudioWorkActive", argument: 2, reason: "sample" });
    expect(pinnedCallsIn("sample.ts", text, writer("pinned")).map((call) => call.explicit)).toEqual([true]);
    expect(pinnedCallsIn("sample.ts", text, writer("unpinned")).map((call) => call.explicit)).toEqual([false]);
    expect(pinnedCallsIn("sample.ts", text, writer("undef")).map((call) => call.explicit)).toEqual([false]);
    expect(pinnedCallsIn("sample.ts", text, writer("missing"))).toEqual([]);
  });
});
