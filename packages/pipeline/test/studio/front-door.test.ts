import { studioGateControlsDir } from '../../src/hosted/studio/pack/load.ts';
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { StateDatabase, StateTransaction } from "../../src/hosted/production-state.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import type { StudioPerson } from "../../src/hosted/studio/contract.ts";
import * as frontDoor from "../../src/hosted/studio/front-door.ts";
import { createStudioProduction, studioProductionIdOf, type StudioRuntime } from "../../src/hosted/studio/front-door.ts";
import { runtimeWithFixedReadiness } from "./fixtures/readiness-port.ts";
import { createIsProvenFromRegistry, loadControlsRegistry } from "../../../core/src/measurability.ts";

/**
 * Phase D slice B11, milestones M1 to M4: the facade's export list and import closure, and create's refusals and replays.
 */

const FRONT_DOOR = fileURLToPath(new URL("../../src/hosted/studio/front-door.ts", import.meta.url));
const ACCOUNT = "acct_facade_owner";
const OWNER: StudioPerson = { kind: "person", accountId: ACCOUNT };
const COMMISSION = { from: "brief", form: "film", medium: "picture", story: "factual essay", ask: "Make a short film.", choice: { client: { projectId: "own" }, part: null } } as const;
const CLOCK_MS = Date.UTC(2026, 10, 12, 9, 0, 0);
const isProven = createIsProvenFromRegistry(loadControlsRegistry(studioGateControlsDir()));

/** Runtime facade exports. Types are erased and not listed. */
const M4_EXPORTS = [
  "createStudioProduction",
  "studioAcceptProposal",
  "studioAgentsView",
  "studioHomeView",
  "studioProductionFrame",
  "studioStageView",
  "studioStageCall",
  "studioPinStageNote",
  "studioWithdrawStageNote",
  "studioPrepareStageDecision",
  "studioRecordStageDecision",
  "studioNewProductionChoices",
  "studioProductionIdOf",
  "studioProposalView",
  "studioRejectProposal",
  "studioRequestChange",
];

function runtime(db: StateDatabase): StudioRuntime {
  return runtimeWithFixedReadiness({ db, clock: () => CLOCK_MS, leaseMs: 30_000, maxClockSkewMs: 1_000, isProven, interpreter: null });
}

type Counter = { writes: number; transactions: number };

function recording(db: StateDatabase, counter: Counter): StateDatabase {
  return {
    get: <T>(path: string) => db.get<T>(path),
    listActions: (accountKey: string, productionId?: string) => db.listActions(accountKey, productionId),
    transaction: <T>(body: (tx: StateTransaction) => Promise<T>) => {
      counter.transactions += 1;
      return db.transaction<T>((tx) =>
        body({
          get: <V>(path: string) => tx.get<V>(path),
          create: <V>(path: string, value: V) => {
            counter.writes += 1;
            tx.create(path, value);
          },
          set: <V>(path: string, value: V) => {
            counter.writes += 1;
            tx.set(path, value);
          },
          delete: (path: string) => {
            counter.writes += 1;
            tx.delete(path);
          },
        }),
      );
    },
  };
}

const OTIO_CONTRACT_FILES = new Set([
  resolve(dirname(FRONT_DOOR), "../../../../assembly/src/otio/schema.ts"),
  resolve(dirname(FRONT_DOOR), "../../../../assembly/src/otio/convert.ts"),
]);

function withoutTypeImports(source: string): string {
  return source.replace(/(?:import|export)\s+type\s+[\s\S]*?\s+from\s+["'][^"']+["']\s*;?/g, "");
}

/** Type imports count except in the two OTIO contracts, whose runtime boundary is checked separately. */
function relativeImportsOf(file: string): string[] {
  const raw = readFileSync(file, "utf8");
  const source = OTIO_CONTRACT_FILES.has(file) ? withoutTypeImports(raw) : raw;
  const specifiers = [...source.matchAll(/(?:import|export)\s[\s\S]*?from\s+["']([^"']+)["']/g)].map((match) => match[1]!);
  return specifiers.filter((specifier) => specifier.startsWith(".")).map((specifier) => resolve(dirname(file), specifier));
}

/** Every file reachable from a module through static imports. */
function importClosure(entry: string): Set<string> {
  const seen = new Set<string>();
  const pending = [entry];
  while (pending.length > 0) {
    const file = pending.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    pending.push(...relativeImportsOf(file).filter((next) => next.endsWith(".ts")));
  }
  return seen;
}

describe("the facade's export list", () => {
  test("equals the milestone's list", () => {
    expect(Object.keys(frontDoor).sort()).toEqual([...M4_EXPORTS].sort());
  });
});

describe("the facade's import closure", () => {
  const closure = importClosure(FRONT_DOOR);

  test("the timeline contract runtime imports stay in OTIO and core", () => {
    for (const file of OTIO_CONTRACT_FILES) {
      expect(closure.has(file)).toBe(true);
      const source = withoutTypeImports(readFileSync(file, "utf8"));
      expect(source).not.toMatch(/\b(?:import|require)\s*\(/);
      const imports = [...source.matchAll(/(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']/g)].map((match) => match[1]!);
      for (const specifier of imports) {
        expect(specifier.startsWith(".")).toBe(true);
        const name = resolve(dirname(file), specifier).replace(/^.*\/packages\//, "packages/");
        expect(name).toMatch(/^packages\/(?:assembly\/src\/otio|core)\//);
      }
    }
  });

  test("contains none of the excluded files", () => {
    for (const file of closure) {
      const name = file.replace(/^.*\/packages\//, "packages/");
      expect(name).not.toMatch(/\/studio\/generation\.ts$/);
      expect(name).not.toMatch(/transport/i);
      expect(name).not.toMatch(/^packages\/(cli|providers|gates)\//);
      if (name.startsWith("packages/assembly/")) expect(OTIO_CONTRACT_FILES.has(file)).toBe(true);
    }
  });

  // hold-writer-cutover.ts (studioLoopOptionsOf) reads the finished render's evidence through a lazy import: a static one would put the editorial gate runner's closure on the front door.
  test("keeps the editorial evidence reader out of the static closure", () => {
    const names = [...closure].map((file) => file.replace(/^.*\/packages\//, "packages/"));
    expect(names).toContain("packages/pipeline/src/hosted/studio/hold-writer-cutover.ts");
    expect(names).not.toContain("packages/pipeline/src/hosted/studio/editorial/evidence.ts");
  });

  test("reaches the views and the starter it is built from", () => {
    const names = [...closure].map((file) => file.split("/").pop());
    expect(names).toContain("views.ts");
    expect(names).toContain("starter.ts");
  });
});

describe("createStudioProduction refusals", () => {
  test("a title outside 1 to 200 bytes is refused before any write", async () => {
    const db = new MemoryStateDatabase();
    const counter: Counter = { writes: 0, transactions: 0 };
    for (const title of ["", "   ", "x".repeat(201)]) {
      const error = await createStudioProduction(runtime(recording(db, counter)), { ...COMMISSION, accountId: ACCOUNT, person: OWNER, title, createToken: "t" }).catch((caught: unknown) => caught);
      expect(error).toMatchObject({ name: "StudioViewRefused", code: "invalid_input" });
    }
    expect(counter).toEqual({ writes: 0, transactions: 0 });
  });

  test("a person outside the account is refused before any write", async () => {
    const db = new MemoryStateDatabase();
    const counter: Counter = { writes: 0, transactions: 0 };
    const stranger: StudioPerson = { kind: "person", accountId: "acct_facade_stranger" };
    const error = await createStudioProduction(runtime(recording(db, counter)), { ...COMMISSION, accountId: ACCOUNT, person: stranger, title: "Card", createToken: "t" }).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ name: "StudioViewRefused", code: "forbidden" });
    expect(counter).toEqual({ writes: 0, transactions: 0 });
  });

  test("a different title on a replayed create is refused and writes nothing", async () => {
    const db = new MemoryStateDatabase();
    await createStudioProduction(runtime(db), { ...COMMISSION, accountId: ACCOUNT, person: OWNER, title: "First", createToken: "replay" });
    const counter: Counter = { writes: 0, transactions: 0 };
    const error = await createStudioProduction(runtime(recording(db, counter)), { ...COMMISSION, accountId: ACCOUNT, person: OWNER, title: "Second", createToken: "replay" }).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ name: "StudioCommissionMismatch", code: "conflict" });
    expect(counter.writes).toBe(0);
  });
});

describe("studioProductionIdOf", () => {
  test("is studio- and 26 base32 characters, the same for the same account and token", () => {
    const id = studioProductionIdOf(ACCOUNT, "token-a");
    expect(id).toMatch(/^studio-[a-z2-7]{26}$/);
    expect(studioProductionIdOf(ACCOUNT, "token-a")).toBe(id);
    expect(studioProductionIdOf(ACCOUNT, "token-b")).not.toBe(id);
    expect(studioProductionIdOf("acct_facade_other", "token-a")).not.toBe(id);
  });
});
