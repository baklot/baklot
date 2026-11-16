import { describe, expect, test } from "bun:test";
import { requestStudioChange } from "../../src/hosted/studio/change.ts";
import { quoteStudioChange } from "../../src/hosted/studio/change-quote.ts";
import { createStudioProduction } from "../../src/hosted/studio/front-door.ts";
import { writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { PAGES_STATION } from "../../src/hosted/studio/interpretation-availability.ts";
import { literalReplaceAnswer, type ScenarioAnswer } from "../../../providers/test/wire-fakes/text-scenarios.ts";
import { ADDRESS, PERSON, budgetsOf, changeContext, changeRequest, fakesWith, interpreterFor, requestCounts, seed, storedActions, storedOperations } from "./fixtures/interpretation-harness.ts";
import { ADDRESS as CHANGE_ADDRESS, OWNER, STARTER_SCRIPT, runtimeOver, startedProduction } from "./fixtures/change-harness.ts";
import { scriptedInterpreter } from "./fixtures/scripted-interpreter.ts";
import type { Json, StateDatabase, StateTransaction } from "../../src/hosted/production-state.ts";

function tracking(memory: StateDatabase) {
 let count = 0;
 const db: StateDatabase = {
  get: (path) => memory.get(path),
  listActions: (accountKey, productionId) => memory.listActions(accountKey, productionId),
  transaction: (body) => memory.transaction((tx) => body({
   get: <T>(path: string) => tx.get<T>(path),
   create: <T>(path: string, value: T) => { count += 1; tx.create(path, value); },
   set: <T>(path: string, value: T) => { count += 1; tx.set(path, value); },
   delete: (path: string) => { count += 1; (tx as StateTransaction & { delete(path: string): void }).delete(path); },
  } as StateTransaction & { delete(path: string): void })),
 };
 return { db, writes: () => count };
}

const input = () => ({ address: ADDRESS, stationId: PAGES_STATION, person: PERSON, request: changeRequest(), context: changeContext() });

describe("interpretation quote and ceiling", () => {
 test("quote prices the actual request without an action, operation, reservation or paid send", async () => {
  const db = await seed({ keys: ["openai", "gemini"] });
  const fakes = fakesWith();
  const before = await budgetsOf(db);
  const quote = await interpreterFor(db, fakes).quote(input());
  expect(quote.kind).toBe("quoted");
  if (quote.kind !== "quoted") throw new Error("expected a quote");
  expect(quote.maximumMicros).toBeGreaterThan(0);
  expect(quote.maximumMicros).toBeLessThanOrEqual(quote.capMicros);
  expect(quote.quotedCandidates).toBeGreaterThan(0);
  expect(await budgetsOf(db)).toEqual(before);
  expect(storedOperations(db)).toEqual([]);
  expect(await storedActions(db)).toEqual([]);
  expect(requestCounts(fakes).paid).toBe(0);
 });

 test("a changed price above the person's ceiling refuses before writing or sending", async () => {
  const db = await seed({ keys: ["openai", "gemini"] });
  const fakes = fakesWith();
  const interpreter = interpreterFor(db, fakes);
  const quote = await interpreter.quote(input());
  if (quote.kind !== "quoted") throw new Error("expected a quote");
  const result = await interpreter.interpret({ ...input(), ceilingMicros: quote.maximumMicros - 1 });
  expect(result).toEqual({ kind: "over_quote", maximumMicros: quote.maximumMicros });
  expect(storedOperations(db)).toEqual([]);
  expect(await storedActions(db)).toEqual([]);
  expect(requestCounts(fakes).paid).toBe(0);
 });

 test("a retry cannot reserve more than remains of the quoted maximum", async () => {
  let answers = 0;
  const invalidThenValid = (message: string | null): ScenarioAnswer => {
   answers += 1;
   return answers === 1 ? ({ status: "unknown" } as unknown as ScenarioAnswer) : literalReplaceAnswer(message);
  };
  const db = await seed({ keys: ["openai", "gemini"] });
  const fakes = fakesWith(invalidThenValid);
  const interpreter = interpreterFor(db, fakes);
  const quote = await interpreter.quote(input());
  if (quote.kind !== "quoted") throw new Error("expected a quote");
  const result = await interpreter.interpret({ ...input(), ceilingMicros: quote.maximumMicros });
  expect(result.kind).toBe("proposal");
  const budgets = await budgetsOf(db);
  for (const budget of [budgets.account, budgets.production, budgets.station]) {
   expect((budget?.spentMicros ?? 0) + (budget?.reservedMicros ?? 0)).toBeLessThanOrEqual(quote.maximumMicros);
  }
  expect(requestCounts(fakes).paid).toBe(1);
  expect(storedOperations(db)).toHaveLength(1);
 });

 test("a retry still runs when both its reservation and the first cost fit the ceiling", async () => {
  let answers = 0;
  const db = await seed({ keys: ["openai", "gemini"] });
  const fakes = fakesWith((message) => {
   answers += 1;
   return answers === 1 ? ({ status: "unknown" } as unknown as ScenarioAnswer) : literalReplaceAnswer(message);
  });
  const interpreter = interpreterFor(db, fakes);
  const quote = await interpreter.quote(input());
  if (quote.kind !== "quoted") throw new Error("expected a quote");
  const ceiling = quote.maximumMicros * 3;
  const result = await interpreter.interpret({ ...input(), ceilingMicros: ceiling });
  expect(result.kind).toBe("proposal");
  if (result.kind !== "proposal") throw new Error("expected a proposal");
  expect(result.operationIds).toHaveLength(2);
  expect(requestCounts(fakes).paid).toBe(2);
  const budgets = await budgetsOf(db);
  expect((budgets.production?.spentMicros ?? 0) + (budgets.production?.reservedMicros ?? 0)).toBeLessThanOrEqual(ceiling);
 });

 test("a target that moves while the quote is held is refused expired without a request write", async () => {
  const db = new MemoryStateDatabase();
  const created = await createStudioProduction(runtimeOver(db, null), {
   accountId: OWNER.accountId, person: OWNER, title: "Quote", createToken: "quote-held-target-moved",
  });
  const address = { accountId: OWNER.accountId, productionId: created.productionId };
  const counted = tracking(db);
  const interpreter = {
   ...scriptedInterpreter(() => ({ kind: "held", reason: "quote_unavailable", detail: "not sent" })),
   quote: async () => {
    const content = JSON.parse(JSON.stringify(STARTER_SCRIPT).replace("Energy storage", "Battery storage")) as Json;
    await writeStudioArtifact(db, { ...address, artifactId: "script", type: "script", baseRevision: 1, content,
     author: OWNER, origin: "change_request", proposalId: "prop_fixture", summary: "A revised script" });
    return { kind: "held" as const, reason: "quote_unavailable" as const, detail: "not sent" };
   },
  };
  await expect(quoteStudioChange(runtimeOver(counted.db, interpreter), address, {
   person: OWNER, stageId: "pages", artifactId: "script", baseRevision: 1, text: "Change the script",
  })).rejects.toMatchObject({ code: "expired" });
  expect(counted.writes()).toBe(0);
 });

 test("a legacy request refuses an unexpected over_quote without writing", async () => {
  const counted = tracking(await startedProduction());
  const interpreter = scriptedInterpreter(() => ({ kind: "over_quote", maximumMicros: 42 }));
  await expect(requestStudioChange(runtimeOver(counted.db, interpreter), CHANGE_ADDRESS, {
   person: OWNER, artifactId: "script", baseRevision: 1, text: 'Replace "Energy storage" with "Battery storage"',
  })).rejects.toMatchObject({ code: "over_budget" });
  expect(counted.writes()).toBe(0);
 });
});
