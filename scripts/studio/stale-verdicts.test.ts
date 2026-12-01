import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { identityPath } from "../../apps/studio/server/identity.ts";
import { MemoryStateDatabase } from "../../packages/pipeline/src/hosted/memory-state.ts";
import { hostedActionPath, hostedProductionPath, type Json, type StateDatabase } from "../../packages/pipeline/src/hosted/production-state.ts";
import { buildStudioReleaseDrained, buildStudioReleaseIncarnation, STUDIO_RELEASE_DRAINED_PATH, STUDIO_RELEASE_INCARNATION_PATH } from "../../packages/pipeline/src/hosted/studio/hold-writer-cutover.ts";
import { STUDIO_STORE_READERS } from "../../packages/pipeline/src/hosted/studio/hold-writers.ts";
import { IMPORTED_ADMISSION, IMPORTED_STATE_FORMAT } from "../../packages/pipeline/src/hosted/studio/imported-kind.ts";
import { STUDIO_ADMISSION, STUDIO_STATE_FORMAT } from "../../packages/pipeline/src/hosted/studio/kind.ts";
import { STUDIO_PRODUCTION_INDEX_FORMAT, studioIndexPath } from "../../packages/pipeline/src/hosted/studio/production-index.ts";
import type { WorkflowBinding, WorkflowEvidence } from "../../packages/pipeline/src/hosted/workflow-graph.ts";
import { listStaleVerdicts, parseStaleVerdictsArguments, type StaleVerdictView } from "./stale-verdicts.ts";

// The listing a deploy's owner reads afterwards. It runs against the in-memory store with the production view injected, so each production's evidence is exactly
// what the case says; the controller's own read of a real production is not exercised here. Nothing reaches Firestore.

const KEY = `sha256:${"a".repeat(64)}`;
const OTHER_KEY = `sha256:${"b".repeat(64)}`;
const AT = "2026-11-30T10:00:00.000Z";
const EMAIL = "owner@example.com";
const ACCOUNT = "acct_OWNER";
const STUDIO: Json = { hostedAdmission: STUDIO_ADMISSION, stateFormat: STUDIO_STATE_FORMAT };
const IMPORTED: Json = { hostedAdmission: IMPORTED_ADMISSION, stateFormat: IMPORTED_STATE_FORMAT };

const binding = (tag: string): WorkflowBinding => ({ artifactDigest: `a-${tag}`, inputDigest: `i-${tag}`, rubricDigest: `r-${tag}`, configDigest: `c-${tag}`, controlDigest: `k-${tag}`, implementationDigest: `m-${tag}` });
const LIVE = binding("live");
const OLD = binding("old");

const evidence = (over: Partial<WorkflowEvidence> & { readonly evidenceId: string }): WorkflowEvidence => ({
  station: "plan" as WorkflowEvidence["station"], unitId: "shot-1", gate: "still", binding: LIVE, instrumentAvailable: false, result: "env_blocked", authority: "instrument", cost: "free", recordedAt: AT, ...over,
});
const view = (units: readonly { readonly id: string; readonly gates: Readonly<Record<string, Partial<Record<"free" | "judged", WorkflowBinding>>>> }[], items: readonly WorkflowEvidence[]): StaleVerdictView => ({
  evaluation: { units: units.map((unit) => ({ unit: { id: unit.id }, instrumentBindings: unit.gates })) },
  run: { evidence: items },
});

const incarnate = (db: MemoryStateDatabase, over: { readonly releaseKey?: string; readonly drained?: string | null } = {}) => db.transaction(async (tx) => {
  tx.set(STUDIO_RELEASE_INCARNATION_PATH, buildStudioReleaseIncarnation({ releaseKey: over.releaseKey ?? KEY, deployRunId: "900", attempt: "1", at: AT }));
  if (over.drained !== null) tx.set(STUDIO_RELEASE_DRAINED_PATH, buildStudioReleaseDrained({ incarnation: over.drained ?? "900-1", deployRunId: "900", attempt: "1", at: AT }));
});

interface Seed {
  /** Productions of the account, in index order: the record (null for none) and the view the injected reader answers with (an Error for a read that fails). */
  readonly productions: readonly { readonly id: string; readonly status?: string; readonly state?: Json; readonly record?: "missing" | "garbled"; readonly view?: StaleVerdictView | Error }[];
  readonly actions?: Readonly<Record<string, Json | "missing">>;
  readonly identity?: boolean;
  readonly index?: unknown;
}

async function store(seed: Seed): Promise<{ readonly db: MemoryStateDatabase; readonly views: Map<string, StaleVerdictView | Error> }> {
  const db = new MemoryStateDatabase();
  const views = new Map<string, StaleVerdictView | Error>();
  await db.transaction(async (tx) => {
    if (seed.identity !== false) tx.set(identityPath(EMAIL), { format: "studio-identity-v1", accountId: ACCOUNT, email: EMAIL, createdAt: 1 });
    tx.set(studioIndexPath(ACCOUNT), seed.index ?? { format: STUDIO_PRODUCTION_INDEX_FORMAT, productions: seed.productions.map((item) => ({ productionId: item.id, createdAt: AT })) });
    for (const item of seed.productions) {
      if (item.view !== undefined) views.set(item.id, item.view);
      if (item.record === "missing") continue;
      tx.set(hostedProductionPath(ACCOUNT, item.id), item.record === "garbled" ? "not a production" : { id: item.id, revision: 1, status: item.status ?? "active", state: item.state ?? STUDIO, updatedAtMs: 1 });
    }
    for (const [id, result] of Object.entries(seed.actions ?? {})) {
      if (result !== "missing") tx.set(hostedActionPath(ACCOUNT, id), { id, productionId: "x", kind: "studio.gate", paid: false, payload: null, fingerprint: id, status: "succeeded", epoch: 1, owner: null, claimId: null, expiresAtMs: null, createdAtMs: 1, updatedAtMs: 1, result });
    }
  });
  return { db, views };
}

async function list(seed: Seed, over: { readonly incarnation?: Parameters<typeof incarnate>[1] | "none"; readonly accounts?: readonly string[] } = {}) {
  const { db, views } = await store(seed);
  if (over.incarnation !== "none") await incarnate(db, over.incarnation);
  const read: string[] = [];
  const result = await listStaleVerdicts(db, over.accounts ?? [EMAIL], {
    releaseKey: KEY,
    async view(_db, address) {
      read.push(address.productionId);
      const found = views.get(address.productionId);
      if (found === undefined || found instanceof Error) throw found ?? new Error("no view");
      return found;
    },
  });
  return { result, read, db };
}

describe("the stale verdicts listing", () => {
  test("it refuses, listing nothing and reading no production, unless the incarnation names this release and the drained record names the incarnation", async () => {
    const seed: Seed = { productions: [{ id: "p1", view: view([{ id: "shot-1", gates: { still: { free: LIVE } } }], [evidence({ evidenceId: "act-1" })]) }], actions: { "act-1": { detail: "binding_moved: x" } } };
    const cases: readonly [string, Parameters<typeof incarnate>[1] | "none", string][] = [
      ["no incarnation", "none", "the store records no release incarnation"],
      ["an incarnation of another release", { releaseKey: OTHER_KEY }, `names ${OTHER_KEY}, not the release ${KEY}`],
      ["no drained record", { drained: null }, "the deploy's drain step has not recorded incarnation 900-1 as drained"],
      ["a drained record of another incarnation", { drained: "899-1" }, "the deploy's drain step has not recorded incarnation 900-1 as drained"],
    ];
    for (const [name, incarnation, reason] of cases) {
      const { result, read } = await list(seed, { incarnation });
      expect({ name, kind: result.kind, exitCode: result.exitCode, read }).toEqual({ name, kind: "refused", exitCode: 2, read: [] });
      expect({ name, reason: result.kind === "refused" && result.reason.includes(reason) }).toEqual({ name, reason: true });
    }
  });

  // R4-64
  test("[R4-64] lists only verdicts on live free bindings, joins moved and held to the action's detail, and skips imports and completed or cancelled records", async () => {
    const long = `shot_inspection: ${"the inspection could not be made because the worker timed out ".repeat(5)}`;
    const { result, read } = await list({
      productions: [
        {
          id: "film-a",
          view: view([
            { id: "shot-1", gates: { still: { free: LIVE, judged: OLD }, take: { free: LIVE } } },
            { id: "shot-2", gates: { still: { free: LIVE } } },
          ], [
            evidence({ evidenceId: "act-moved" }),
            evidence({ evidenceId: "act-held", gate: "take", recordedAt: "2026-11-30T10:05:00.000Z" }),
            // Not listed: a verdict on a binding that is not live, a deciding fail, a pass, a judged check's block, an advisory record of another authority, and another unit's gate with no live binding.
            evidence({ evidenceId: "act-old", binding: OLD }),
            evidence({ evidenceId: "act-fail", gate: "take", result: "fail" }),
            evidence({ evidenceId: "act-pass", gate: "take", result: "pass" }),
            evidence({ evidenceId: "act-judged", cost: "judged" }),
            evidence({ evidenceId: "act-agent", authority: "agent" }),
            evidence({ evidenceId: "act-other-unit", unitId: "shot-3" }),
            evidence({ evidenceId: "act-shot-2", unitId: "shot-2", recordedAt: "2026-11-30T10:07:00.000Z" }),
          ]),
        },
        { id: "imported", state: IMPORTED },
        { id: "done", status: "completed", view: new Error("a completed production is never read") },
        { id: "cancelled", status: "cancelled", view: new Error("a cancelled production is never read") },
        { id: "film-b", view: view([{ id: "shot-1", gates: { still: { free: LIVE } } }], [evidence({ evidenceId: "act-b-pass", result: "pass" })]) },
      ],
      actions: {
        "act-moved": { result: "env_blocked", detail: "binding_moved: the live binding is not the action's", evidenceId: "act-moved" },
        "act-held": { detail: long },
        "act-old": { detail: "binding_moved: old" }, "act-fail": { detail: "does_not_decode" }, "act-pass": { detail: "every required instrument passed" },
        "act-judged": { detail: "judged" }, "act-agent": { detail: "agent" }, "act-other-unit": { detail: "other" },
        "act-shot-2": { detail: "binding_moved: moved on shot-2" },
      },
    });
    // The records of an import and of a terminal production are read and skipped: only the two productions that can owe a check have a view read.
    expect(read).toEqual(["film-a", "film-b"]);
    expect(result).toEqual({
      kind: "listed", incomplete: false, exitCode: 1,
      lines: [
        `moved ${ACCOUNT} film-a shot-1 still act-moved ${AT}`,
        `held ${ACCOUNT} film-a shot-1 take act-held 2026-11-30T10:05:00.000Z ${long.replace(/\s+/g, " ").trim().slice(0, 120)}`,
        `moved ${ACCOUNT} film-a shot-2 still act-shot-2 2026-11-30T10:07:00.000Z`,
      ],
    });
    // The held detail is cut at 120 characters.
    const held = result.kind === "listed" ? result.lines[1]! : "";
    expect(held.slice(held.indexOf("2026-11-30T10:05:00.000Z ") + 25)).toHaveLength(120);
  });

  test("it prints nothing and exits 0 when no live free binding holds an env_blocked verdict", async () => {
    const { result } = await list({
      productions: [{ id: "film-a", view: view([{ id: "shot-1", gates: { still: { free: LIVE } } }], [evidence({ evidenceId: "act-pass", result: "pass" }), evidence({ evidenceId: "act-old", binding: OLD })]) }],
      actions: { "act-pass": { detail: "ok" }, "act-old": { detail: "binding_moved: old" } },
    });
    expect(result).toEqual({ kind: "listed", lines: [], incomplete: false, exitCode: 0 });
    // A production whose intent has not started has no evaluation and no run: nothing to list.
    const idle = await list({ productions: [{ id: "new", view: { evaluation: null, run: null } }] });
    expect(idle.result).toEqual({ kind: "listed", lines: [], incomplete: false, exitCode: 0 });
  });

  test("a record that is missing or cannot be read is printed as unreadable and makes the listing incomplete, whatever else it lists", async () => {
    const blocked = view([{ id: "shot-1", gates: { still: { free: LIVE } } }], [evidence({ evidenceId: "act-1" })]);
    const cases: readonly [string, Seed, string][] = [
      ["a production record that is missing", { productions: [{ id: "gone", record: "missing" }, { id: "film-a", view: blocked }], actions: { "act-1": { detail: "binding_moved: x" } } }, `unreadable ${ACCOUNT} gone record`],
      ["a production record that is not a record", { productions: [{ id: "garbled", record: "garbled" }, { id: "film-a", view: blocked }], actions: { "act-1": { detail: "binding_moved: x" } } }, `unreadable ${ACCOUNT} garbled record`],
      ["a state that is neither a studio nor an imported production", { productions: [{ id: "odd", state: { hostedAdmission: "outbox-v2" }, view: blocked }, { id: "film-a", view: blocked }], actions: { "act-1": { detail: "binding_moved: x" } } }, `unreadable ${ACCOUNT} odd not_a_studio_production`],
      ["a view that cannot be read", { productions: [{ id: "broken", view: new Error("the head is behind") }, { id: "film-a", view: blocked }], actions: { "act-1": { detail: "binding_moved: x" } } }, `unreadable ${ACCOUNT} broken view:_the_head_is_behind`],
      ["an action record that is missing", { productions: [{ id: "film-a", view: blocked }], actions: { "act-1": "missing" } }, `unreadable ${ACCOUNT} film-a shot-1 still act-1 action`],
      ["an action record without a detail", { productions: [{ id: "film-a", view: blocked }], actions: { "act-1": { result: "env_blocked" } } }, `unreadable ${ACCOUNT} film-a shot-1 still act-1 action`],
      ["a production index that does not parse", { productions: [], index: { format: "nope", productions: [] } }, `unreadable ${EMAIL} - account:_production_index_has_an_unknown_format`],
      ["an account that has not signed in", { productions: [], identity: false }, `unreadable ${EMAIL} - identity`],
    ];
    for (const [name, seed, line] of cases) {
      const { result } = await list(seed);
      expect({ name, kind: result.kind, exitCode: result.exitCode, incomplete: result.kind === "listed" && result.incomplete, printed: result.kind === "listed" && result.lines.includes(line) }).toEqual({ name, kind: "listed", exitCode: 2, incomplete: true, printed: true });
    }
  });

  test("it only reads: no write reaches the store and no transaction is opened", async () => {
    const seed: Seed = { productions: [{ id: "film-a", view: view([{ id: "shot-1", gates: { still: { free: LIVE } } }], [evidence({ evidenceId: "act-1" })]) }], actions: { "act-1": { detail: "binding_moved: x" } } };
    const { db, views } = await store(seed);
    await incarnate(db);
    const documents: unknown = Reflect.get(db, "documents");
    if (!(documents instanceof Map)) throw new Error("no document map");
    const before = JSON.stringify([...documents.entries()]);
    let transactions = 0;
    const watched: StateDatabase = { get: (path) => db.get(path), listActions: (key, id) => db.listActions(key, id), transaction: (body) => { transactions++; return db.transaction(body); } };
    const result = await listStaleVerdicts(watched, [EMAIL], {
      releaseKey: KEY,
      async view(_db, address) {
        const found = views.get(address.productionId);
        if (found === undefined || found instanceof Error) throw new Error("no view");
        return found;
      },
    });
    expect(result.kind === "listed" && result.exitCode).toBe(1);
    expect(transactions).toBe(0);
    expect(JSON.stringify([...documents.entries()])).toBe(before);
  });

  test("the inventory lists it as a reader that opens no transaction, and the command line takes a project, a database and accounts", () => {
    expect(STUDIO_STORE_READERS.map((reader) => reader.entry)).toContain("scripts/studio/stale-verdicts.ts");
    const text = readFileSync(new URL("./stale-verdicts.ts", import.meta.url), "utf8");
    expect(/\b(?:transaction|runTransaction|batch|bulkWriter)\(/.test(text)).toBe(false);
    expect(parseStaleVerdictsArguments(["--project", "studio-proj", "--database", "studio", "--accounts", "a@x.com, b@x.com"])).toEqual({ project: "studio-proj", database: "studio", accounts: ["a@x.com", "b@x.com"] });
    for (const bad of [[], ["--project", "studio-proj", "--database", "studio"], ["--project", "Bad_Project", "--database", "studio", "--accounts", "a@x.com"], ["--project", "studio-proj", "--database", "studio", "--accounts", ""],
      ["--project", "studio-proj", "--database", "studio", "--accounts", "a@x.com", "--force", "1"], ["--project", "studio-proj", "--project", "studio-proj", "--database", "studio", "--accounts", "a@x.com"]]) {
      expect(() => parseStaleVerdictsArguments(bad)).toThrow();
    }
  });
});
