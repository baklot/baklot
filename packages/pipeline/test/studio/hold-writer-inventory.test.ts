import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { STUDIO_WRITER_ATTESTATION_PATH } from "../../src/hosted/studio/hold-writer-cutover.ts";
import { STUDIO_HOLD_PROTOCOL, STUDIO_HOLD_WRITER_IDS, STUDIO_HOLD_WRITERS, STUDIO_SHARED_STORE_WRITE_SITES, STUDIO_STORE_READERS, type StudioHoldWriter, type StudioReviewedWriteSite, type StudioStoreReader } from "../../src/hosted/studio/hold-writers.ts";

/**
 * The hold writer inventory. Pause, Archive and Restore are safe only while every process that can write the studio store
 * follows the hold protocol, so the processes that can are listed once, in hold-writers.ts, and this test keeps the list
 * true:
 *
 * - a process that opens the store (constructs FirestoreStateDatabase, or calls openFirestoreState) under apps/studio or
 *   scripts must be in the inventory, so a new writer cannot be added without saying how it is hold-aware;
 * - a writer that says it follows the fence must reach a call of the work fence through its value imports;
 * - a writer that says it touches no work state must give its reason and must not call the functions that start work;
 * - the attestation is written by the operator script alone (the deploy's revoke script may delete it), the deploy generation by the revoke
 *   script alone, and a readiness receipt by the create path and the operator;
 * - the service accounts that can write in Terraform are the ones the inventory names, so a new identity with a datastore
 *   grant has to be reviewed here, which is the IAM narrowing the activation depends on.
 *
 * This is a tripwire, not a proof. That every individual write passes the fence is the epoch structure test's rule.
 */

const REPOSITORY = fileURLToPath(new URL("../../../../", import.meta.url));
const OPENER_ROOTS = ["apps/studio", "scripts"];
const REFERENCE_ROOTS = ["apps", "packages", "scripts"];
const SKIPPED_DIRECTORIES: ReadonlySet<string> = new Set(["node_modules", "test", "tests", "proof", "dist", ".git"]);
/** Calls that start, claim, send or settle work. A writer that says it touches no work state must not make them itself. */
const WORK_STARTERS = [
  "enqueueStudioGeneration", "enqueueStudioGateAction", "claimAgentWork", "claimAgentRunner", "startStudioIntent", "writeStudioArtifact", "recordStageCall",
  "requestAgentWorkDispatch", "requestStudioReviewMedia", "runProductionWork", "armStudioSendPermit", "startStudioCloudRunJob", "sendStudioChange",
  "prepareStudioTranscription", "resumeStudioTranscriptions",
] as const;
const ATTESTATION_READER = "packages/pipeline/src/hosted/studio/hold-writer-cutover.ts";
const ATTESTATION_OPERATOR = "scripts/studio-migrations/hold-readiness.ts";
const ATTESTATION_REVOKER = "scripts/studio-migrations/hold-attestation-revoke.ts";
const ATTESTATION_REFERENCES: readonly string[] = [ATTESTATION_READER, "packages/pipeline/src/hosted/studio/change-send-index.ts", ATTESTATION_OPERATOR, ATTESTATION_REVOKER];
/** Who may change the attestation document, and how: the operator creates, replaces and deletes it, and the deploy's revoke step only deletes it. */
const ATTESTATION_WRITERS: Readonly<Record<string, readonly string[]>> = {
  [ATTESTATION_OPERATOR]: ["create", "set", "delete"],
  [ATTESTATION_REVOKER]: ["delete"],
};
const ATTESTATION_WRITERS_TEXT = Object.entries(ATTESTATION_WRITERS).map(([file, calls]) => `${file} (${calls.join(", ")})`).join(" and ");
/** The deploy generation: the revoke script sets it, and the operator's attest reads it where it writes the attestation. No one else reaches it. */
const GENERATION_REFERENCES: readonly string[] = [ATTESTATION_READER, ATTESTATION_OPERATOR, ATTESTATION_REVOKER];
const GENERATION_WRITERS: Readonly<Record<string, readonly string[]>> = { [ATTESTATION_REVOKER]: ["set"] };
const GENERATION_WRITERS_TEXT = Object.entries(GENERATION_WRITERS).map(([file, calls]) => `${file} (${calls.join(", ")})`).join(" and ");
const RECEIPT_WRITERS: readonly string[] = ["packages/pipeline/src/hosted/studio/change-send-index.ts", "packages/pipeline/src/hosted/studio/commission.ts", "scripts/studio-migrations/hold-readiness.ts"];

const posix = (path: string): string => path.split(sep).join("/");
const sourceOf = (file: string, text: string): ts.SourceFile => ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);

/** Production TypeScript under the roots, as repository-relative paths: no tests, no proof lanes, no declaration files. */
export function sourceFiles(root: string, roots: readonly string[]): string[] {
  const found: string[] = [];
  const walk = (directory: string): void => {
    if (!existsSync(directory)) return;
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (SKIPPED_DIRECTORIES.has(entry.name)) continue;
      const path = join(directory, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts") && !entry.name.endsWith(".d.ts")) found.push(posix(relative(root, path)));
    }
  };
  for (const base of roots) walk(join(root, base));
  return found.sort();
}

/** Whether the file constructs the Firestore-backed state database, directly or through openFirestoreState. */
export function opensStore(file: string, text: string): boolean {
  let opens = false;
  const visit = (node: ts.Node): void => {
    if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "FirestoreStateDatabase") opens = true;
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "openFirestoreState") opens = true;
    ts.forEachChild(node, visit);
  };
  visit(sourceOf(file, text));
  return opens;
}

/** The names a file calls, as a callee identifier or as the member of a property access. */
export function callsOf(file: string, text: string): ReadonlySet<string> {
  const names = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      if (ts.isIdentifier(node.expression)) names.add(node.expression.text);
      else if (ts.isPropertyAccessExpression(node.expression)) names.add(node.expression.name.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceOf(file, text));
  return names;
}

/** Repository files a file imports by value or re-exports. A type-only import is erased at runtime and reaches nothing. */
export function importsOf(root: string, file: string, text: string): string[] {
  const reached: string[] = [];
  for (const statement of sourceOf(file, text).statements) {
    let specifier: ts.Expression | undefined;
    if (ts.isImportDeclaration(statement)) {
      const clause = statement.importClause;
      const bindings = clause?.namedBindings;
      const typesOnly = clause !== undefined && (clause.isTypeOnly
        || (clause.name === undefined && bindings !== undefined && ts.isNamedImports(bindings) && bindings.elements.length > 0 && bindings.elements.every((element) => element.isTypeOnly)));
      if (!typesOnly) specifier = statement.moduleSpecifier;
    } else if (ts.isExportDeclaration(statement) && !statement.isTypeOnly) specifier = statement.moduleSpecifier;
    if (specifier === undefined || !ts.isStringLiteral(specifier) || !specifier.text.startsWith(".")) continue;
    const base = resolve(root, dirname(file), specifier.text);
    for (const candidate of [base, `${base}.ts`]) {
      if (candidate.endsWith(".ts") && existsSync(candidate)) { reached.push(posix(relative(root, candidate))); break; }
    }
  }
  return reached;
}

/** The entry and everything it reaches by value imports. */
export function closureOf(root: string, entry: string): string[] {
  const seen = new Set<string>([entry]);
  const queue = [entry];
  while (queue.length > 0) {
    const file = queue.pop()!;
    for (const next of importsOf(root, file, readFileSync(join(root, file), "utf8"))) {
      if (!seen.has(next)) { seen.add(next); queue.push(next); }
    }
  }
  return [...seen];
}

/** What is wrong with the inventory against the source under `root`. An empty list is a true inventory. */
export function inventoryProblems(root: string, writers: readonly StudioHoldWriter[], readers: readonly StudioStoreReader[]): string[] {
  const problems: string[] = [];
  const text = (file: string): string => readFileSync(join(root, file), "utf8");
  const openers = sourceFiles(root, OPENER_ROOTS).filter((file) => opensStore(file, text(file)));
  const known = new Map<string, string>();
  for (const writer of writers) {
    if (known.has(writer.entry)) problems.push(`${writer.id}: ${writer.entry} is listed twice`);
    known.set(writer.entry, `writer ${writer.id}`);
  }
  for (const reader of readers) {
    if (known.has(reader.entry)) problems.push(`reader ${reader.entry} is listed as a writer too`);
    known.set(reader.entry, "reader");
  }
  if (new Set(writers.map((writer) => writer.id)).size !== writers.length) problems.push("a writer id is used twice");
  for (const file of openers) if (!known.has(file)) problems.push(`${file} opens the studio store and is in no inventory entry`);
  for (const [entry, who] of known) {
    if (!existsSync(join(root, entry))) problems.push(`${who}: ${entry} does not exist`);
    else if (!openers.includes(entry)) problems.push(`${who}: ${entry} no longer opens the studio store`);
  }
  for (const writer of writers) {
    if (!existsSync(join(root, writer.entry))) continue;
    if (writer.hold.kind === "fence") {
      const reached = new Set<string>();
      for (const file of closureOf(root, writer.entry)) for (const name of callsOf(file, text(file))) reached.add(name);
      if (!writer.hold.reaches.some((name) => reached.has(name))) problems.push(`${writer.id}: nothing it imports calls ${writer.hold.reaches.join(", ")}`);
    } else {
      if (writer.hold.reason.trim().length < 40) problems.push(`${writer.id}: says it touches no work state and gives no reason`);
      const own = callsOf(writer.entry, text(writer.entry));
      for (const starter of WORK_STARTERS) if (own.has(starter)) problems.push(`${writer.id}: says it touches no work state but calls ${starter}`);
    }
  }
  for (const reader of readers) {
    if (existsSync(join(root, reader.entry)) && /\b(?:transaction|runTransaction|batch|bulkWriter)\(/.test(text(reader.entry))) problems.push(`reader ${reader.entry} opens a transaction`);
  }
  return problems;
}

/** Who may write the attestation and the receipts. */
export function documentWriterProblems(root: string): string[] {
  const problems: string[] = [];
  for (const file of sourceFiles(root, REFERENCE_ROOTS)) {
    const body = readFileSync(join(root, file), "utf8");
    if (body.includes("studioHold/") && file !== ATTESTATION_READER) problems.push(`${file} names the attestation's collection; only ${ATTESTATION_READER} does`);
    if (body.includes("STUDIO_WRITER_ATTESTATION_PATH") && !ATTESTATION_REFERENCES.includes(file)) problems.push(`${file} reaches the attestation document`);
    if (body.includes("STUDIO_DEPLOY_GENERATION_PATH") && !GENERATION_REFERENCES.includes(file)) problems.push(`${file} reaches the deploy generation document`);
    if (!/STUDIO_WRITER_ATTESTATION_PATH|STUDIO_DEPLOY_GENERATION_PATH|writeStudioChangeSendReadiness/.test(body)) continue;
    const source = sourceOf(file, body);
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node)) {
        const callee = ts.isPropertyAccessExpression(node.expression) ? node.expression.name.text : ts.isIdentifier(node.expression) ? node.expression.text : "";
        const first = node.arguments[0];
        if (["create", "set", "delete"].includes(callee) && first !== undefined && ts.isIdentifier(first) && first.text === "STUDIO_WRITER_ATTESTATION_PATH" && !(ATTESTATION_WRITERS[file]?.includes(callee) ?? false)) {
          problems.push(`${file} writes the attestation; only ${ATTESTATION_WRITERS_TEXT} do`);
        }
        if (["create", "set", "delete"].includes(callee) && first !== undefined && ts.isIdentifier(first) && first.text === "STUDIO_DEPLOY_GENERATION_PATH" && !(GENERATION_WRITERS[file]?.includes(callee) ?? false)) {
          problems.push(`${file} writes the deploy generation; only ${GENERATION_WRITERS_TEXT} do`);
        }
        if (callee === "writeStudioChangeSendReadiness" && !RECEIPT_WRITERS.includes(file)) problems.push(`${file} writes a readiness receipt; only ${RECEIPT_WRITERS.join(" and ")} do`);
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return problems;
}

export interface DatastoreGrant { readonly resource: string; readonly role: string; readonly account: string }

/** The project-level datastore roles Terraform grants to service accounts, by the account id each service account declares. */
export function datastoreGrants(files: readonly { readonly text: string }[]): DatastoreGrant[] {
  const accounts = new Map<string, string>();
  for (const { text } of files) {
    for (const match of text.matchAll(/resource\s+"google_service_account"\s+"(\w+)"\s*\{([\s\S]*?)\n\}/g)) {
      const id = /account_id\s*=\s*"([^"]+)"/.exec(match[2]!)?.[1];
      if (id !== undefined) accounts.set(match[1]!, id);
    }
  }
  const grants: DatastoreGrant[] = [];
  for (const { text } of files) {
    for (const match of text.matchAll(/resource\s+"google_project_iam_member"\s+"(\w+)"\s*\{([\s\S]*?)\n\}/g)) {
      const role = /role\s*=\s*"([^"]+)"/.exec(match[2]!)?.[1];
      if (role === undefined || !role.startsWith("roles/datastore.")) continue;
      const member = /member\s*=\s*"serviceAccount:\$\{google_service_account\.(\w+)\.email\}"/.exec(match[2]!)?.[1];
      grants.push({ resource: match[1]!, role, account: member === undefined ? "(not a service account of this module)" : accounts.get(member) ?? member });
    }
  }
  return grants;
}

const sandboxes: string[] = [];
afterAll(() => { for (const dir of sandboxes) rmSync(dir, { recursive: true, force: true }); });
function repo(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "hold-writer-inventory-"));
  sandboxes.push(dir);
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), body);
  }
  return dir;
}

const OPENS = `import { FirestoreStateDatabase } from "../x.ts";\nconst db = new FirestoreStateDatabase(firestore);\n`;
const FENCED = (extra = ""): string => `${OPENS}import { guard } from "./guard.ts";\nguard();\n${extra}`;
const GUARD = `export function guard() { return assertStudioWorkActive(tx, address); }\n`;
const writer = (over: Partial<StudioHoldWriter> & Pick<StudioHoldWriter, "id" | "entry">): StudioHoldWriter => ({
  kind: "operator", identity: "studio-deployer", hold: { kind: "fence", reaches: ["assertStudioWorkActive"] }, ...over,
});

describe("the inventory analyzer", () => {
  test("accepts a fence writer that reaches the fence through a value import, and a reader that only reads", () => {
    const root = repo({
      "scripts/migrate.ts": FENCED(), "scripts/guard.ts": GUARD,
      "scripts/inspect.ts": `${OPENS}await db.get("x");\n`,
    });
    expect(inventoryProblems(root, [writer({ id: "migrate", entry: "scripts/migrate.ts" })], [{ entry: "scripts/inspect.ts", reason: "reads" }])).toEqual([]);
  });

  test("a new writer that opens the store without an inventory entry is reported by path", () => {
    const root = repo({ "scripts/migrate.ts": FENCED(), "scripts/guard.ts": GUARD, "scripts/studio-migrations/new-backfill.ts": OPENS });
    expect(inventoryProblems(root, [writer({ id: "migrate", entry: "scripts/migrate.ts" })], [])).toEqual(["scripts/studio-migrations/new-backfill.ts opens the studio store and is in no inventory entry"]);
    const viaClient = repo({ "scripts/migrate.ts": FENCED(), "scripts/guard.ts": GUARD, "apps/studio/server/job.ts": `const { db } = openFirestoreState(project, database);\n` });
    expect(inventoryProblems(viaClient, [writer({ id: "migrate", entry: "scripts/migrate.ts" })], [])).toEqual(["apps/studio/server/job.ts opens the studio store and is in no inventory entry"]);
  });

  test("an entry for a file that is gone, or that no longer opens the store, is reported", () => {
    const root = repo({ "scripts/migrate.ts": `export const x = 1;\n` });
    const quiet = (id: string, entry: string): StudioHoldWriter => writer({ id, entry, hold: { kind: "no_work_state", reason: "It writes one record that no work reads, and starts nothing of its own." } });
    expect(inventoryProblems(root, [quiet("migrate", "scripts/migrate.ts"), quiet("gone", "scripts/gone.ts")], [])).toEqual([
      "writer migrate: scripts/migrate.ts no longer opens the studio store", "writer gone: scripts/gone.ts does not exist",
    ]);
  });

  test("a writer that says it follows the fence must reach a fence call, and a type-only import reaches nothing", () => {
    const none = repo({ "scripts/migrate.ts": `${OPENS}import { other } from "./other.ts";\nother();\n`, "scripts/other.ts": `export function other() { return 1; }\n` });
    expect(inventoryProblems(none, [writer({ id: "migrate", entry: "scripts/migrate.ts" })], [])).toEqual(["migrate: nothing it imports calls assertStudioWorkActive"]);
    const typeOnly = repo({
      "scripts/migrate.ts": `${OPENS}import type { guard } from "./guard.ts";\nimport { type Other } from "./guard.ts";\n`, "scripts/guard.ts": GUARD,
    });
    expect(inventoryProblems(typeOnly, [writer({ id: "migrate", entry: "scripts/migrate.ts" })], [])).toEqual(["migrate: nothing it imports calls assertStudioWorkActive"]);
    const reexport = repo({ "scripts/migrate.ts": `${OPENS}export { guard } from "./guard.ts";\n`, "scripts/guard.ts": GUARD });
    expect(inventoryProblems(reexport, [writer({ id: "migrate", entry: "scripts/migrate.ts" })], [])).toEqual([]);
  });

  test("a writer that says it touches no work state needs a reason and must not start work", () => {
    const quiet = (reason: string): StudioHoldWriter => writer({ id: "ledger", entry: "scripts/ledger.ts", hold: { kind: "no_work_state", reason } });
    const reasonable = "It appends an entry for work that already exists and starts nothing of its own.";
    const clean = repo({ "scripts/ledger.ts": `${OPENS}await append(db);\n` });
    expect(inventoryProblems(clean, [quiet(reasonable)], [])).toEqual([]);
    expect(inventoryProblems(clean, [quiet("because")], [])).toEqual(["ledger: says it touches no work state and gives no reason"]);
    const starting = repo({ "scripts/ledger.ts": `${OPENS}await enqueueStudioGeneration(db, address, input);\nawait rt.claimAgentWork(x);\n` });
    expect(inventoryProblems(starting, [quiet(reasonable)], [])).toEqual([
      "ledger: says it touches no work state but calls enqueueStudioGeneration", "ledger: says it touches no work state but calls claimAgentWork",
    ]);
    const transcription = repo({ "scripts/ledger.ts": `${OPENS}await prepareStudioTranscription(tx, address);\nawait resumeStudioTranscriptions(rt, address);\n` });
    expect(inventoryProblems(transcription, [quiet(reasonable)], [])).toEqual([
      "ledger: says it touches no work state but calls prepareStudioTranscription", "ledger: says it touches no work state but calls resumeStudioTranscriptions",
    ]);
  });

  test("a reader that opens a transaction is reported, and an entry cannot be both a reader and a writer", () => {
    const root = repo({ "scripts/inspect.ts": `${OPENS}await db.transaction(async (tx) => tx.get("x"));\n`, "scripts/migrate.ts": FENCED(), "scripts/guard.ts": GUARD });
    expect(inventoryProblems(root, [writer({ id: "migrate", entry: "scripts/migrate.ts" })], [{ entry: "scripts/inspect.ts", reason: "reads" }])).toEqual(["reader scripts/inspect.ts opens a transaction"]);
    expect(inventoryProblems(root, [writer({ id: "migrate", entry: "scripts/migrate.ts" })], [{ entry: "scripts/migrate.ts", reason: "reads" }])).toContain("reader scripts/migrate.ts is listed as a writer too");
  });

  test("the operator script writes the attestation, the deploy's revoke script only deletes it, and a receipt is written by the create path and the operator", () => {
    const attestation = `export const STUDIO_WRITER_ATTESTATION_PATH = "studioHold/writerAttestation";\n`;
    const files = (extra: Record<string, string>) => repo({
      [ATTESTATION_READER]: `${attestation}export function read(tx) { return tx.get(STUDIO_WRITER_ATTESTATION_PATH); }\n`,
      [ATTESTATION_OPERATOR]: `tx.create(STUDIO_WRITER_ATTESTATION_PATH, value);\n`, ...extra,
    });
    const only = "only scripts/studio-migrations/hold-readiness.ts (create, set, delete) and scripts/studio-migrations/hold-attestation-revoke.ts (delete) do";
    expect(documentWriterProblems(files({}))).toEqual([]);
    expect(documentWriterProblems(files({ "apps/studio/server/routes/rogue.ts": `tx.set(STUDIO_WRITER_ATTESTATION_PATH, value);\n` }))).toEqual([
      "apps/studio/server/routes/rogue.ts reaches the attestation document", `apps/studio/server/routes/rogue.ts writes the attestation; ${only}`,
    ]);
    // The revoke script deletes the document and does nothing else to it; no other file deletes it.
    expect(documentWriterProblems(files({ [ATTESTATION_REVOKER]: `tx.delete(STUDIO_WRITER_ATTESTATION_PATH);\n` }))).toEqual([]);
    for (const call of ["set", "create"]) {
      expect({ call, problems: documentWriterProblems(files({ [ATTESTATION_REVOKER]: `tx.${call}(STUDIO_WRITER_ATTESTATION_PATH, value);\n` })) }).toEqual({ call, problems: [`${ATTESTATION_REVOKER} writes the attestation; ${only}`] });
    }
    expect(documentWriterProblems(files({ "scripts/studio-migrations/other.ts": `tx.delete(STUDIO_WRITER_ATTESTATION_PATH);\n` }))).toEqual([
      "scripts/studio-migrations/other.ts reaches the attestation document", `scripts/studio-migrations/other.ts writes the attestation; ${only}`,
    ]);
    expect(documentWriterProblems(files({ "apps/studio/server/rogue.ts": `await tx.delete("studioHold/writerAttestation");\n` }))).toEqual(["apps/studio/server/rogue.ts names the attestation's collection; only packages/pipeline/src/hosted/studio/hold-writer-cutover.ts does"]);
    expect(documentWriterProblems(files({ [ATTESTATION_REVOKER]: `const path = "studioHold/writerAttestation";\n` }))).toEqual([`${ATTESTATION_REVOKER} names the attestation's collection; only packages/pipeline/src/hosted/studio/hold-writer-cutover.ts does`]);
    expect(documentWriterProblems(files({ "apps/studio/server/rogue.ts": `writeStudioChangeSendReadiness(tx, address, receipt);\n` }))).toEqual([
      "apps/studio/server/rogue.ts writes a readiness receipt; only packages/pipeline/src/hosted/studio/change-send-index.ts and packages/pipeline/src/hosted/studio/commission.ts and scripts/studio-migrations/hold-readiness.ts do",
    ]);
  });

  test("the deploy generation is set by the revoke script alone and read by the operator where it writes the attestation, and nothing else reaches it", () => {
    const files = (extra: Record<string, string>) => repo({
      [ATTESTATION_READER]: `export const STUDIO_DEPLOY_GENERATION_PATH = "studioHold/deployGeneration";\nexport const STUDIO_WRITER_ATTESTATION_PATH = "studioHold/writerAttestation";\n`,
      [ATTESTATION_OPERATOR]: `await tx.get(STUDIO_DEPLOY_GENERATION_PATH);\ntx.create(STUDIO_WRITER_ATTESTATION_PATH, value);\n`,
      [ATTESTATION_REVOKER]: `tx.set(STUDIO_DEPLOY_GENERATION_PATH, generation);\ntx.delete(STUDIO_WRITER_ATTESTATION_PATH);\n`, ...extra,
    });
    const only = "only scripts/studio-migrations/hold-attestation-revoke.ts (set) do";
    expect(documentWriterProblems(files({}))).toEqual([]);
    expect(documentWriterProblems(files({ "apps/studio/server/routes/rogue.ts": `tx.set(STUDIO_DEPLOY_GENERATION_PATH, value);\n` }))).toEqual([
      "apps/studio/server/routes/rogue.ts reaches the deploy generation document", `apps/studio/server/routes/rogue.ts writes the deploy generation; ${only}`,
    ]);
    expect(documentWriterProblems(files({ "scripts/studio-migrations/other.ts": `await tx.get(STUDIO_DEPLOY_GENERATION_PATH);\n` }))).toEqual(["scripts/studio-migrations/other.ts reaches the deploy generation document"]);
    // The operator reads it and never writes it, and the revoke script sets it and does not create or delete it.
    for (const [file, call] of [[ATTESTATION_OPERATOR, "set"], [ATTESTATION_OPERATOR, "create"], [ATTESTATION_OPERATOR, "delete"], [ATTESTATION_REVOKER, "create"], [ATTESTATION_REVOKER, "delete"]] as const) {
      expect({ file, call, problems: documentWriterProblems(files({ [file]: `tx.${call}(STUDIO_DEPLOY_GENERATION_PATH, value);\n` })) }).toEqual({ file, call, problems: [`${file} writes the deploy generation; ${only}`] });
    }
    expect(documentWriterProblems(files({ [ATTESTATION_REVOKER]: `const path = "studioHold/deployGeneration";\n` }))).toEqual([`${ATTESTATION_REVOKER} names the attestation's collection; only ${ATTESTATION_READER} does`]);
    expect(documentWriterProblems(files({ "apps/studio/server/rogue.ts": `await tx.set("studioHold/deployGeneration", value);\n` }))).toEqual([`apps/studio/server/rogue.ts names the attestation's collection; only ${ATTESTATION_READER} does`]);
  });

  test("a route, MCP tool or sweep helper that writes the database its process already opened is reported until it fences that write or is reviewed", () => {
    const variants = [
      ["apps/studio/server/routes/rogue.ts", "handler", `export function handler(rt) { return rt.db.transaction(async (tx) => { tx.set("studioWork/x", { ok: true }); }); }\n`],
      ["apps/studio/server/sweep-helper.ts", "write", `export function write(tx) { tx.create("studioWork/y", 1); }\n`],
      ["apps/studio/server/mcp-rogue.ts", "tool", `export const tool = (rt) => rt.db.transaction(async (handle) => { handle.delete("studioWork/z"); });\n`],
    ] as const;
    const files = (extra: Record<string, string>) => repo({ "apps/studio/server/main.ts": FENCED(), "apps/studio/server/guard.ts": GUARD, ...extra });
    const entry = [writer({ id: "service", entry: "apps/studio/server/main.ts" })];
    const review = (file: string, site: string): StudioReviewedWriteSite => ({ file, site, writes: 1, reason: "Writes one document that no work reads, and starts nothing of its own." });
    for (const [path, site, handler] of variants) {
      const root = files({ [path]: handler });
      // It constructs nothing, so the opener scan passes it however the process itself is fenced.
      expect({ path, openers: inventoryProblems(root, entry, []) }).toEqual({ path, openers: [] });
      expect(sharedStoreProblems(root, [])).toEqual([`${path} writes the shared store in ${site} outside the work fence, and that write site is not reviewed`]);
      expect(sharedStoreProblems(root, [review(path, site)])).toEqual([]);
    }
    expect(sharedStoreProblems(files({}), [review("apps/studio/server/routes/gone.ts", "handler")])).toEqual(["shared-store inventory: apps/studio/server/routes/gone.ts handler no longer writes outside the fence, or is gone"]);
    // A transaction that only reads, and a Map that happens to have a set method, are not store writes.
    expect(sharedStoreProblems(files({ "apps/studio/server/routes/reader.ts": `const seen = new Map(); seen.set("a", 1); export const read = (rt) => rt.db.transaction(async (tx) => tx.get("x"));\n` }), [])).toEqual([]);
  });

  test("only the write's own transaction can fence it: a fence elsewhere in the function or the file covers nothing", () => {
    const files = (text: string) => repo({ "apps/studio/server/main.ts": FENCED(), "apps/studio/server/guard.ts": GUARD, "apps/studio/server/routes/r.ts": text });
    const own = `export function handler(rt) { return rt.db.transaction(async (tx) => { await assertStudioWorkActive(tx, address); tx.set("studioWork/x", 1); }); }\n`;
    expect(sharedStoreProblems(files(own), [])).toEqual([]);
    const outside = `export async function handler(rt) { await assertStudioWorkActive(rt.db, address); return rt.db.transaction(async (tx) => { tx.set("studioWork/x", 1); }); }\n`;
    expect(sharedStoreProblems(files(outside), [])).toEqual(["apps/studio/server/routes/r.ts writes the shared store in handler outside the work fence, and that write site is not reviewed"]);
    const unrelated = `${own}export function other(rt) { return rt.db.transaction(async (tx) => { tx.set("studioWork/y", 1); }); }\n`;
    expect(sharedStoreProblems(files(unrelated), [])).toEqual(["apps/studio/server/routes/r.ts writes the shared store in other outside the work fence, and that write site is not reviewed"]);
    const helper = `${own}export function helper(tx) { tx.create("b", 1); }\n`;
    expect(sharedStoreProblems(files(helper), [])).toEqual(["apps/studio/server/routes/r.ts writes the shared store in helper outside the work fence, and that write site is not reviewed"]);
    expect(sharedStoreProblems(files(`${own}export async function fenced(tx) { await assertStudioWorkActive(tx, address); tx.create("b", 1); }\n`), [])).toEqual([]);
  });

  test("a fence call is not enforcement: an ignored read, a read in a branch or on another handle, and an assertion that is late, unawaited or in a branch leave the write unfenced", () => {
    const files = (text: string) => repo({ "apps/studio/server/main.ts": FENCED(), "apps/studio/server/guard.ts": GUARD, "apps/studio/server/routes/r.ts": text });
    const around = (before: string, after = "") => `export function handler(rt) { return rt.db.transaction(async (tx) => { ${before} tx.set("studioWork/x", 1); ${after} }); }\n`;
    const READS = "apps/studio/server/routes/r.ts writes the shared store in handler and reads the work fence without enforcing it on that write's transaction, and that write site is not reviewed";
    const unenforced: readonly (readonly [string, string])[] = [
      ["a read nothing uses", around("await readStudioWorkFence(tx, address);")],
      ["a read in a nested branch", around("if (live) { await readStudioWorkFence(tx, address); }")],
      ["a read whose result nothing refuses on", around("const fence = await readStudioWorkFence(tx, address); log(fence);")],
      ["a read refused on only inside a branch", around(`const fence = await readStudioWorkFence(tx, address); if (live) { if (fence.state !== "active") throw new Error("stopped"); }`)],
      ["a read whose branch does not refuse", around(`const fence = await readStudioWorkFence(tx, address); if (fence.state !== "active") { log("stopped"); }`)],
      ["a read whose guard refuses only an archived production and lets a paused one through", around(`const fence = await readStudioWorkFence(tx, address); if (fence.state === "archived") throw new Error("stopped");`)],
      ["a read whose guard refuses only a paused production", around(`const fence = await readStudioWorkFence(tx, address); if (fence.state === "paused") { throw new Error("stopped"); }`)],
      ["a read whose guard is reversed and refuses an active production", around(`const fence = await readStudioWorkFence(tx, address); if (fence.state === "active") throw new Error("stopped");`)],
      ["a read whose guard compares the state with something that is not the literal active", around(`const fence = await readStudioWorkFence(tx, address); if (fence.state !== wanted) throw new Error("stopped");`)],
      ["a read whose guard looks at the epoch alone", around(`const fence = await readStudioWorkFence(tx, address); if (fence.epoch !== expected) throw new Error("stopped");`)],
      ["a read whose guard refuses only when the state and the epoch both disagree", around(`const fence = await readStudioWorkFence(tx, address); if (fence.state !== "active" && fence.epoch !== expected) throw new Error("stopped");`)],
      ["a read whose guard is another name's state", around(`const fence = await readStudioWorkFence(tx, address); if (other.state !== "active") throw new Error("stopped");`)],
      ["a destructured read whose guard is reversed", around(`const { state } = await readStudioWorkFence(tx, address); if (state === "active") throw new Error("stopped");`)],
      ["a destructured read whose guard names a binding that is not the state", around(`const { epoch } = await readStudioWorkFence(tx, address); if (epoch !== "active") throw new Error("stopped");`)],
      ["a read whose guard compares the state unequal to another literal and stops an active production", around(`const fence = await readStudioWorkFence(tx, address); if (fence.state !== "paused") throw new Error("stopped");`)],
      ["a read whose guard negates the equality with another literal", around(`const fence = await readStudioWorkFence(tx, address); if (!(fence.state === "archived")) throw new Error("stopped");`)],
      ["a read of another database", around("await readStudioWorkFence(rt.db, address);")],
      ["an assertion on another handle", around("await assertStudioWorkActive(other, address);")],
      ["an assertion in a nested branch", around("if (live) { await assertStudioWorkActive(tx, address); }")],
      ["an assertion in a try that swallows it", around("try { await assertStudioWorkActive(tx, address); } catch {}")],
      ["an assertion that is not awaited", around("assertStudioWorkActive(tx, address);")],
      ["an assertion in a list", around("await Promise.all([assertStudioWorkActive(tx, address)]);")],
      ["an assertion in a closure nothing calls", around("const check = async () => { await assertStudioWorkActive(tx, address); };")],
      ["an assertion after the write", around("", "await assertStudioWorkActive(tx, address);")],
    ];
    for (const [name, text] of unenforced) expect({ name, problems: sharedStoreProblems(files(text), []) }).toEqual({ name, problems: [READS] });
    // The same writes are covered by an assertion on the write's own transaction, or by a read the body refuses on.
    const enforced: readonly (readonly [string, string])[] = [
      ["an awaited assertion", around("await assertStudioWorkActive(tx, address);")],
      ["an assertion whose result is kept", around("const fence = await assertStudioWorkActive(tx, address, expectedEpoch);")],
      ["a read the body refuses on", around(`const fence = await readStudioWorkFence(tx, address); if (fence.state !== "active") throw new StudioWorkStopped(fence);`)],
      ["a destructured read the body refuses on", around(`const { state } = await readStudioWorkFence(tx, address); if (state !== "active") { throw new Error("stopped"); }`)],
      ["a read refused on with the comparison written the other way round", around(`const fence = await readStudioWorkFence(tx, address); if ("active" !== fence.state) throw new Error("stopped");`)],
      ["a read refused on by negating the equality with active", around(`const fence = await readStudioWorkFence(tx, address); if (!(fence.state === "active")) throw new StudioWorkStopped(fence);`)],
      ["a read whose guard also checks the epoch", around(`const fence = await readStudioWorkFence(tx, address); if (fence.state !== "active" || fence.epoch !== expectedEpoch) throw new StudioWorkStopped(fence);`)],
      ["a destructured state refused on beside the epoch", around(`const { state, epoch } = await readStudioWorkFence(tx, address); if ((epoch !== expected) || (state != "active")) { log(state); throw new Error("stopped"); }`)],
      ["a destructured state under another name", around(`const { state: current } = await readStudioWorkFence(tx, address); if (current !== "active") throw new Error("stopped");`)],
      ["an assertion before a write in a branch", `export function handler(rt) { return rt.db.transaction(async (tx) => { await assertStudioWorkActive(tx, address); if (live) { tx.set("studioWork/x", 1); } }); }\n`],
    ];
    for (const [name, text] of enforced) expect({ name, problems: sharedStoreProblems(files(text), []) }).toEqual({ name, problems: [] });
  });

  test("a site that reads the fence by hand is reviewed as a manual check with a note, and the note cannot outlive the read", () => {
    const site = (body: string) => repo({
      "apps/studio/server/main.ts": FENCED(), "apps/studio/server/guard.ts": GUARD,
      "apps/studio/server/routes/r.ts": `export function handler(rt) { return rt.db.transaction(async (tx) => { ${body} tx.set("studioWork/x", 1); }); }\n`,
    });
    const review: StudioReviewedWriteSite = { file: "apps/studio/server/routes/r.ts", site: "handler", writes: 1, reason: "Writes one document that no work reads, and starts nothing of its own." };
    const unnoted = ["apps/studio/server/routes/r.ts: handler reads the work fence without enforcing it on its write's transaction, so its review must say how that read refuses the write"];
    const reading = site("await readStudioWorkFence(tx, address);");
    expect(sharedStoreProblems(reading, [review])).toEqual(unnoted);
    expect(sharedStoreProblems(reading, [{ ...review, manualFenceCheck: "checked" }])).toEqual(unnoted);
    expect(sharedStoreProblems(reading, [{ ...review, manualFenceCheck: "The caller compares the epoch it read with the hold's before this transaction commits." }])).toEqual([]);
    // A guard that refuses only some of the states that stop work is not enforcement either: the site is reviewed by hand like any other read.
    const partial = site(`const fence = await readStudioWorkFence(tx, address); if (fence.state === "archived") throw new Error("stopped");`);
    expect(sharedStoreProblems(partial, [review])).toEqual(unnoted);
    expect(sharedStoreProblems(partial, [{ ...review, manualFenceCheck: "The caller checks the paused state with the epoch it read before this transaction commits." }])).toEqual([]);
    expect(sharedStoreProblems(site(""), [{ ...review, manualFenceCheck: "The caller compares the epoch it read with the hold's before this transaction commits." }])).toEqual([
      "shared-store inventory: apps/studio/server/routes/r.ts handler is reviewed as a manual fence check, and no fence call is in its transaction",
    ]);
  });

  test("a new write in a reviewed function, a new writing function in a reviewed file, and a review without a reason are each reported", () => {
    const base = `export function issue(tx) { tx.create("a", 1); }\n`;
    const files = (text: string) => repo({ "apps/studio/server/main.ts": FENCED(), "apps/studio/server/guard.ts": GUARD, "apps/studio/server/session.ts": text });
    const reviewed: StudioReviewedWriteSite[] = [{ file: "apps/studio/server/session.ts", site: "issue", writes: 1, reason: "Creates a session record: sign-in state, no production document." }];
    expect(sharedStoreProblems(files(base), reviewed)).toEqual([]);
    expect(sharedStoreProblems(files(`export function issue(tx) { tx.create("a", 1); tx.set("b", 2); }\n`), reviewed)).toEqual(["apps/studio/server/session.ts: issue has 2 unfenced writes and the review covers 1"]);
    expect(sharedStoreProblems(files(`${base}export function drop(tx) { tx.delete("a"); }\n`), reviewed)).toEqual(["apps/studio/server/session.ts writes the shared store in drop outside the work fence, and that write site is not reviewed"]);
    expect(sharedStoreProblems(files(base), [{ ...reviewed[0]!, reason: "ok" }])).toEqual(["shared-store inventory: apps/studio/server/session.ts issue gives no reason"]);
    expect(sharedStoreProblems(files(base), [...reviewed, ...reviewed])).toEqual(["shared-store inventory: apps/studio/server/session.ts issue is reviewed twice"]);
  });
  test("reads the datastore grants of a Terraform module by the account each service account declares", () => {
    const grants = datastoreGrants([{
      text: [
        `resource "google_service_account" "studio_runtime" {\n  account_id = "studio-runtime"\n}\n`,
        `resource "google_service_account" "studio_media" {\n  project    = var.project_id\n  account_id = "studio-media"\n}\n`,
        `resource "google_project_iam_member" "studio_runtime_datastore" {\n  role   = "roles/datastore.user"\n  member = "serviceAccount:\${google_service_account.studio_runtime.email}"\n}\n`,
        `resource "google_project_iam_member" "studio_media_datastore" {\n  role   = "roles/datastore.owner"\n  member = "serviceAccount:\${google_service_account.studio_media.email}"\n}\n`,
        `resource "google_project_iam_member" "other" {\n  role   = "roles/run.admin"\n  member = "serviceAccount:\${google_service_account.studio_media.email}"\n}\n`,
        `resource "google_project_iam_member" "user" {\n  role   = "roles/datastore.user"\n  member = "user:someone@example.com"\n}\n`,
      ].join("\n"),
    }]);
    expect(grants).toEqual([
      { resource: "studio_runtime_datastore", role: "roles/datastore.user", account: "studio-runtime" },
      { resource: "studio_media_datastore", role: "roles/datastore.owner", account: "studio-media" },
      { resource: "user", role: "roles/datastore.user", account: "(not a service account of this module)" },
    ]);
  });
});

describe("the studio's own writers", () => {
  test("every process that opens the studio store is in the inventory, and the inventory is true", () => {
    expect(inventoryProblems(REPOSITORY, STUDIO_HOLD_WRITERS, STUDIO_STORE_READERS)).toEqual([]);
  });

  test("the scan sees the processes the plan names", () => {
    const openers = sourceFiles(REPOSITORY, OPENER_ROOTS).filter((file) => opensStore(file, readFileSync(join(REPOSITORY, file), "utf8")));
    for (const entry of ["apps/studio/server/main.ts", "apps/studio/server/work-main.ts", "apps/studio/server/media-job.ts", "scripts/studio-migrations/scopes.ts", "scripts/studio-migrations/operation-ledger.ts", "scripts/studio-migrations/hold-readiness.ts"]) {
      expect(openers).toContain(entry);
    }
    expect(sourceFiles(REPOSITORY, OPENER_ROOTS).some((file) => /\.test\.ts$|\/proof\/|\/test\//.test(file))).toBe(false);
  });

  test("the attested writer ids are the inventory's, once each, and the protocol is named", () => {
    expect([...STUDIO_HOLD_WRITER_IDS].sort()).toEqual(STUDIO_HOLD_WRITERS.map((entry) => entry.id).sort());
    expect(new Set(STUDIO_HOLD_WRITER_IDS).size).toBe(STUDIO_HOLD_WRITER_IDS.length);
    for (const id of STUDIO_HOLD_WRITER_IDS) expect(id).toMatch(/^[a-z][a-z0-9-]*[a-z0-9]$/);
    expect(STUDIO_HOLD_PROTOCOL).toMatch(/^studio-hold-protocol-v[0-9]+$/);
  });

  test("only the operator script writes the attestation, and only the create path and the operator write a receipt", () => {
    expect(documentWriterProblems(REPOSITORY)).toEqual([]);
    expect(STUDIO_WRITER_ATTESTATION_PATH).toBe("studioHold/writerAttestation");
  });

  test("the server write sites outside the work fence are exactly the reviewed ones, each with its reason, and the fence names are the inventory's", () => {
    expect(sharedStoreProblems(REPOSITORY, STUDIO_SHARED_STORE_WRITE_SITES)).toEqual([]);
    const service = STUDIO_HOLD_WRITERS.find((entry) => entry.hold.kind === "fence");
    expect([...SHARED_STORE_FENCES].sort()).toEqual([...(service?.hold.kind === "fence" ? service.hold.reaches : [])].sort());
  });

  test("listening acceptance order is written by the fenced stage-call and decision transactions", () => {
    for (const [file, writer] of [
      ["packages/pipeline/src/hosted/studio/stage-calls.ts", "recordStageCall"],
      ["packages/pipeline/src/hosted/studio/review.ts", "recordStudioDecision"],
    ] as const) {
      const text = readFileSync(join(REPOSITORY, file), "utf8");
      expect(unfencedWriteSites(file, text).filter((site) => site.site.includes(writer))).toEqual([]);
    }
  });

  test("the editorial price confirmation writer enforces the work fence on its budget and journal transaction", () => {
    const file = "packages/pipeline/src/hosted/studio/editorial/price.ts";
    const text = readFileSync(join(REPOSITORY, file), "utf8");
    expect(unfencedWriteSites(file, text)).toEqual([]);
    const workFile = "packages/pipeline/src/hosted/studio/agent-work.ts";
    const workText = readFileSync(join(REPOSITORY, workFile), "utf8");
    const start = workText.indexOf("export async function confirmStudioEditorialHeldMake");
    const end = workText.indexOf("export async function recordAgentWorkSend", start);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    const confirm = workText.slice(start, end);
    expect(confirm).toContain("tx.create(confirmation.path, confirmation.value)");
    expect(unfencedWriteSites(workFile, confirm)).toEqual([]);
    const unsafeConfirm = confirm.replace("await assertStudioWorkActive(tx, address, input.expectedEpoch);", "");
    expect(unsafeConfirm).not.toBe(confirm);
    expect(unfencedWriteSites(workFile, unsafeConfirm).length).toBeGreaterThan(0);
    const holdStart = workText.indexOf("export async function holdAgentWork");
    const holdEnd = workText.indexOf("export async function recordConnectedAgentFailure", holdStart);
    expect(holdStart).toBeGreaterThanOrEqual(0);
    expect(holdEnd).toBeGreaterThan(holdStart);
    const hold = workText.slice(holdStart, holdEnd);
    expect(hold).toContain("studioEditorialMakeBudgetId(work.workId)");
    expect(unfencedWriteSites(workFile, hold)).toEqual([]);
    const unsafeHold = hold.replace("await assertStudioWorkActive(tx, address, input.lease.workEpoch ?? null);", "");
    expect(unsafeHold).not.toBe(hold);
    expect(unfencedWriteSites(workFile, unsafeHold).length).toBeGreaterThan(0);
    const executorFile = "packages/pipeline/src/hosted/studio/agent-executor.ts";
    const executorText = readFileSync(join(REPOSITORY, executorFile), "utf8");
    const reholdStart = executorText.indexOf("export async function reholdUnconfirmedEditorialWork");
    const reholdEnd = executorText.indexOf("/** Changes the choice", reholdStart);
    expect(reholdStart).toBeGreaterThanOrEqual(0);
    expect(reholdEnd).toBeGreaterThan(reholdStart);
    const rehold = executorText.slice(reholdStart, reholdEnd);
    expect(unfencedWriteSites(executorFile, rehold)).toEqual([]);
    const unsafeRehold = rehold.replace("await assertStudioWorkActive(tx, address, initialFence.epoch);", "");
    expect(unsafeRehold).not.toBe(rehold);
    expect(unfencedWriteSites(executorFile, unsafeRehold).length).toBeGreaterThan(0);
    const mutated = text.replace("await assertStudioWorkActive(tx, address, input.expectedEpoch);", "");
    expect(mutated).not.toBe(text);
    expect(unfencedWriteSites(file, mutated).length).toBeGreaterThan(0);
    const policyFile = "packages/pipeline/src/hosted/studio/production-policy.ts";
    const policy = readFileSync(join(REPOSITORY, policyFile), "utf8");
    expect(callsOf(policyFile, policy).has("amendStudioPolicy")).toBe(true);
    expect(callsOf(policyFile, policy).has("assertStudioWorkActive")).toBe(true);
    const withoutFence = policy.replace("await assertStudioWorkActive(tx, address, expectedEpoch);", "");
    expect(withoutFence).not.toBe(policy);
    expect(callsOf(policyFile, withoutFence).has("assertStudioWorkActive")).toBe(false);
  });

  test("the in-memory simulation seam is not reachable from a deployed process: only the runtime assembly, its types and the local stack name it", () => {
    const named = sourceFiles(REPOSITORY, ["apps/studio/server", "packages/pipeline/src"]).filter((file) => readFileSync(join(REPOSITORY, file), "utf8").includes("testOnlySimulatedHoldWriterCutover"));
    expect(named).toEqual([
      "apps/studio/server/app.ts", "apps/studio/server/deps.ts", "apps/studio/server/local-stack.ts",
      "packages/pipeline/src/hosted/studio/contract.ts", "packages/pipeline/src/hosted/studio/hold-writer-cutover.ts",
    ]);
    // The seam is set only through the local stack's options. No deployed entry reads it from configuration, and none reaches the local stack.
    for (const entry of STUDIO_HOLD_WRITERS.filter((writer) => writer.kind !== "operator").map((writer) => writer.entry)) {
      expect({ entry, local: closureOf(REPOSITORY, entry).includes("apps/studio/server/local-stack.ts") }).toEqual({ entry, local: false });
    }
    expect(readFileSync(join(REPOSITORY, "apps/studio/server/config.ts"), "utf8")).not.toMatch(/SIMULAT|HOLD_WRITER_CUTOVER/);
  });

  test("the service accounts with a datastore grant in Terraform are exactly the identities the inventory's services and jobs run as", () => {
    const directory = join(REPOSITORY, "infra/studio");
    const modules = readdirSync(directory).filter((name) => name.endsWith(".tf")).map((name) => ({ text: readFileSync(join(directory, name), "utf8") }));
    const grants = datastoreGrants(modules);
    expect(grants.map((grant) => grant.role)).toEqual(grants.map(() => "roles/datastore.user"));
    const granted = [...new Set(grants.map((grant) => grant.account))].sort();
    const named = [...new Set(STUDIO_HOLD_WRITERS.filter((entry) => entry.identity !== "studio-deployer").map((entry) => entry.identity))].sort();
    expect(granted).toEqual(named);
    expect(STUDIO_HOLD_WRITERS.filter((entry) => entry.kind === "operator").every((entry) => entry.identity === "studio-deployer" || entry.identity === "studio-hold-readiness")).toBe(true);
    expect(STUDIO_HOLD_WRITERS.find((entry) => entry.id === "operator-hold-readiness")?.identity).toBe("studio-hold-readiness");
  });

  test("the earlier engine's Firestore processes never import the studio's source", () => {
    const directory = join(REPOSITORY, "packages/cli/src");
    const processes = readdirSync(directory).filter((name) => /^hosted-.*\.ts$/.test(name) && /new Firestore\(|FirestoreStateDatabase/.test(readFileSync(join(directory, name), "utf8")));
    expect(processes.length).toBeGreaterThan(0);
    for (const name of processes) expect({ name, studio: /hosted\/studio\//.test(readFileSync(join(directory, name), "utf8")) }).toEqual({ name, studio: false });
  });
});

/** The calls that reach the work fence; the same names the inventory's fence writers must reach. */
const SHARED_STORE_FENCES: readonly string[] = ["assertStudioWorkActive", "fenceStudioWorkDatabase", "readStudioWorkFence"];
/** Throws unless the production is active: given a transaction, it enforces the fence on that transaction. */
const FENCE_ASSERTION = "assertStudioWorkActive";
/** Returns the fence and refuses nothing: it enforces the fence only where the body refuses on what it returned. */
const FENCE_READ = "readStudioWorkFence";

/** The name of the nearest named function around a node: a declaration, a method, or the variable or property a function expression is bound to. */
function siteOf(node: ts.Node): string {
  for (let parent: ts.Node | undefined = node.parent; parent !== undefined; parent = parent.parent) {
    if ((ts.isFunctionDeclaration(parent) || ts.isMethodDeclaration(parent)) && parent.name !== undefined) {
      const owner = ts.isMethodDeclaration(parent) && ts.isClassLike(parent.parent) && parent.parent.name !== undefined ? `${parent.parent.name.text}.` : "";
      return `${owner}${parent.name.getText()}`;
    }
    if ((ts.isArrowFunction(parent) || ts.isFunctionExpression(parent)) && (ts.isVariableDeclaration(parent.parent) || ts.isPropertyAssignment(parent.parent))) return parent.parent.name.getText();
  }
  return "<module>";
}

/** The name a call goes by: its identifier, or the member of an object. */
function calleeName(call: ts.CallExpression): string {
  const callee = call.expression;
  return ts.isIdentifier(callee) ? callee.text : ts.isPropertyAccessExpression(callee) ? callee.name.text : "";
}

/** Whether the node contains a call of the work fence in any form. A call shows that a site reads the fence; it does not show that the write is enforced. */
function callsFence(node: ts.Node): boolean {
  let found = false;
  const visit = (child: ts.Node): void => {
    if (ts.isCallExpression(child) && SHARED_STORE_FENCES.includes(calleeName(child))) found = true;
    ts.forEachChild(child, visit);
  };
  visit(node);
  return found;
}

/** What a fence read bound: the names that hold the whole fence, and the names that hold its state. A pattern of any other shape binds neither. */
interface FenceRead { readonly name: string; readonly objects: readonly string[]; readonly states: readonly string[] }

/**
 * A statement that awaits a fence call on the handle, as `await fence(handle, ...)` or `const x = await fence(handle, ...)`, with the names
 * it binds. Anything else says nothing about this transaction: a call in a branch, a loop, a try, a closure or a list may not run before
 * the write, a call on another handle guards another transaction, and one that is not awaited settles after the write.
 */
function awaitedFenceCall(statement: ts.Statement, handle: string): FenceRead | null {
  let expression: ts.Expression | undefined;
  const objects: string[] = [], states: string[] = [];
  if (ts.isExpressionStatement(statement)) expression = statement.expression;
  else if (ts.isVariableStatement(statement) && statement.declarationList.declarations.length === 1) {
    const declaration = statement.declarationList.declarations[0]!;
    expression = declaration.initializer;
    if (ts.isIdentifier(declaration.name)) objects.push(declaration.name.text);
    else if (ts.isObjectBindingPattern(declaration.name)) {
      for (const element of declaration.name.elements) {
        const key = element.propertyName ?? element.name;
        if (element.dotDotDotToken === undefined && ts.isIdentifier(key) && key.text === "state" && ts.isIdentifier(element.name)) states.push(element.name.text);
      }
    }
  }
  if (expression === undefined || !ts.isAwaitExpression(expression) || !ts.isCallExpression(expression.expression)) return null;
  const call = expression.expression, first = call.arguments[0], name = calleeName(call);
  if ((name !== FENCE_ASSERTION && name !== FENCE_READ) || first === undefined || !ts.isIdentifier(first) || first.text !== handle) return null;
  return { name, objects, states };
}

function withoutParentheses(node: ts.Expression): ts.Expression {
  return ts.isParenthesizedExpression(node) ? withoutParentheses(node.expression) : node;
}

/** Whether the comparison is between the fence's state and the literal "active", in either order. */
function comparesStateToActive(comparison: ts.BinaryExpression, read: FenceRead): boolean {
  const isState = (node: ts.Expression): boolean => {
    const inner = withoutParentheses(node);
    return (ts.isPropertyAccessExpression(inner) && inner.name.text === "state" && ts.isIdentifier(inner.expression) && read.objects.includes(inner.expression.text))
      || (ts.isIdentifier(inner) && read.states.includes(inner.text));
  };
  const isActive = (node: ts.Expression): boolean => {
    const inner = withoutParentheses(node);
    return ts.isStringLiteralLike(inner) && inner.text === "active";
  };
  return (isState(comparison.left) && isActive(comparison.right)) || (isActive(comparison.left) && isState(comparison.right));
}

/**
 * Whether a condition is true for every fence that is not active: the state compared unequal to "active", the equality with "active" negated,
 * or a disjunction with such a part (the epoch may be checked beside it). A comparison with any other state names only part of what a hold
 * stops, equality with "active" refuses the production that may work, and a conjunction refuses less than its parts do.
 */
function refusesInactive(condition: ts.Expression, read: FenceRead): boolean {
  const expression = withoutParentheses(condition);
  if (ts.isBinaryExpression(expression)) {
    const operator = expression.operatorToken.kind;
    if (operator === ts.SyntaxKind.BarBarToken) return refusesInactive(expression.left, read) || refusesInactive(expression.right, read);
    return (operator === ts.SyntaxKind.ExclamationEqualsEqualsToken || operator === ts.SyntaxKind.ExclamationEqualsToken) && comparesStateToActive(expression, read);
  }
  if (ts.isPrefixUnaryExpression(expression) && expression.operator === ts.SyntaxKind.ExclamationToken) {
    const inner = withoutParentheses(expression.operand);
    return ts.isBinaryExpression(inner) && (inner.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken || inner.operatorToken.kind === ts.SyntaxKind.EqualsEqualsToken) && comparesStateToActive(inner, read);
  }
  return false;
}

/** An `if` whose condition holds for every fence that is not active and whose branch throws: what makes the result of a fence read refuse the write. */
function refusesOn(statement: ts.Statement, read: FenceRead): boolean {
  if (!ts.isIfStatement(statement) || !refusesInactive(statement.expression, read)) return false;
  const branch = statement.thenStatement;
  return ts.isThrowStatement(branch) || (ts.isBlock(branch) && branch.statements.some((inner) => ts.isThrowStatement(inner)));
}

/**
 * Whether the work fence is enforced on the write's own transaction: before the statement of the scope's body that holds the write, the body
 * awaits `assertStudioWorkActive(handle, ...)`, or awaits `readStudioWorkFence(handle, ...)` and then refuses on what it returned, in the one
 * shape that stops every production that is not active (refusesInactive). Both are plain statements of that body. A read that nothing refuses
 * on, or that a guard refuses on in any other shape, enforces nothing, however it is reached: the site is reviewed by hand with a note instead.
 */
function enforcesFence(scope: ts.Node, handle: string, write: ts.Node): boolean {
  const body = (scope as ts.FunctionLikeDeclaration).body;
  if (body === undefined || !ts.isBlock(body)) return false;
  const statements = body.statements;
  const at = statements.findIndex((statement) => statement.pos <= write.pos && write.end <= statement.end);
  for (let index = 0; index < at; index++) {
    const read = awaitedFenceCall(statements[index]!, handle);
    if (read === null) continue;
    if (read.name === FENCE_ASSERTION) return true;
    if (statements.slice(index + 1, at).some((later) => refusesOn(later, read))) return true;
  }
  return false;
}

export interface StoreWriteSite { readonly file: string; readonly site: string; readonly writes: number; readonly readsFence: boolean }

/**
 * The direct writes of a server file (`set`, `create` or `delete` on a transaction handle) that the work fence does not cover, counted by
 * the named function they sit in. A write is covered only by enforcement on its own transaction (enforcesFence): the transaction's callback,
 * or a helper that is handed the transaction (named tx), awaits the assertion, or the read it refuses on, before the write. A fence call
 * elsewhere in the function or the file, in a branch or on another handle covers nothing. A site whose scope still calls the fence is
 * marked as one that reads it, because a reviewer must say how. Every handler, MCP tool and sweep helper of a process reaches the store
 * through the database that process opened, so none of them is an opener and nothing else would notice a new one.
 */
export function unfencedWriteSites(file: string, text: string): StoreWriteSite[] {
  const source = sourceOf(file, text);
  const callbacks: ts.FunctionLikeDeclaration[] = [];
  const calls: ts.CallExpression[] = [];
  const collect = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      calls.push(node);
      if (ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "transaction") {
        for (const argument of node.arguments) if (ts.isArrowFunction(argument) || ts.isFunctionExpression(argument)) callbacks.push(argument);
      }
    }
    ts.forEachChild(node, collect);
  };
  collect(source);
  const handleOf = (callback: ts.FunctionLikeDeclaration): string | undefined => {
    const parameter = callback.parameters[0];
    return parameter !== undefined && ts.isIdentifier(parameter.name) ? parameter.name.text : undefined;
  };
  const counts = new Map<string, { writes: number; readsFence: boolean }>();
  for (const call of calls) {
    if (!ts.isPropertyAccessExpression(call.expression) || !["set", "create", "delete"].includes(call.expression.name.text) || !ts.isIdentifier(call.expression.expression)) continue;
    const handle = call.expression.expression.text;
    const callback = callbacks
      .filter((candidate) => handleOf(candidate) === handle && candidate.pos <= call.pos && call.end <= candidate.end)
      .sort((a, b) => (a.end - a.pos) - (b.end - b.pos))[0];
    if (callback === undefined && handle !== "tx") continue;
    let scope: ts.Node = source;
    if (callback !== undefined) scope = callback;
    else for (let parent: ts.Node | undefined = call.parent; parent !== undefined; parent = parent.parent) if (ts.isFunctionLike(parent)) { scope = parent; break; }
    if (enforcesFence(scope, handle, call)) continue;
    const site = siteOf(call), seen = counts.get(site);
    counts.set(site, { writes: (seen?.writes ?? 0) + 1, readsFence: (seen?.readsFence ?? false) || callsFence(scope) });
  }
  return [...counts].map(([site, { writes, readsFence }]) => ({ file, site, writes, readsFence }));
}

/**
 * What is wrong with the server's unfenced write sites against the reviewed list: a site that is not reviewed, one whose number of writes
 * is not the number reviewed, a review whose site no longer writes outside the fence, one given twice, or one without a reason. A site that
 * calls the fence without enforcing it on its write is reviewed as a manual check, whose note says how the read refuses the write; a note
 * on a site that calls no fence is stale.
 */
export function sharedStoreProblems(root: string, reviewed: readonly StudioReviewedWriteSite[]): string[] {
  const problems: string[] = [];
  const found = sourceFiles(root, ["apps/studio/server"]).flatMap((file) => unfencedWriteSites(file, readFileSync(join(root, file), "utf8")));
  for (const site of found) {
    const entry = reviewed.find((candidate) => candidate.file === site.file && candidate.site === site.site);
    if (entry === undefined) {
      problems.push(site.readsFence
        ? `${site.file} writes the shared store in ${site.site} and reads the work fence without enforcing it on that write's transaction, and that write site is not reviewed`
        : `${site.file} writes the shared store in ${site.site} outside the work fence, and that write site is not reviewed`);
      continue;
    }
    if (entry.writes !== site.writes) problems.push(`${site.file}: ${site.site} has ${site.writes} unfenced write${site.writes === 1 ? "" : "s"} and the review covers ${entry.writes}`);
    if (site.readsFence && (entry.manualFenceCheck?.trim().length ?? 0) < 20) problems.push(`${site.file}: ${site.site} reads the work fence without enforcing it on its write's transaction, so its review must say how that read refuses the write`);
    if (!site.readsFence && entry.manualFenceCheck !== undefined) problems.push(`shared-store inventory: ${site.file} ${site.site} is reviewed as a manual fence check, and no fence call is in its transaction`);
  }
  reviewed.forEach((entry, index) => {
    if (!found.some((site) => site.file === entry.file && site.site === entry.site)) problems.push(`shared-store inventory: ${entry.file} ${entry.site} no longer writes outside the fence, or is gone`);
    if (entry.reason.trim().length < 20) problems.push(`shared-store inventory: ${entry.file} ${entry.site} gives no reason`);
    if (reviewed.findIndex((other) => other.file === entry.file && other.site === entry.site) !== index) problems.push(`shared-store inventory: ${entry.file} ${entry.site} is reviewed twice`);
  });
  return problems;
}
