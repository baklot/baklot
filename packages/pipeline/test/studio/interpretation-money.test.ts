import { describe, expect, test } from "bun:test";
import { hostedOperationPath, type ProviderOperation } from "../../src/hosted/operation-state.ts";
import { StudioInterpretationRefused } from "../../src/hosted/studio/interpretation.ts";
import { PAGES_STATION } from "../../src/hosted/studio/interpretation-availability.ts";
import { ADDRESS, MODELS, PERSON, budgetsOf, changeContext, changeRequest, fakesWith, interpreterFor, meteredMicrosOf, newLog, requestCounts, seed, storedActions, storedOperations, storedText, withModelVersion, withUsage } from "./fixtures/interpretation-harness.ts";

async function operationOf(db: Awaited<ReturnType<typeof seed>>, id: string): Promise<ProviderOperation> {
  const operation = await db.get<ProviderOperation>(hostedOperationPath(ADDRESS.accountId, id));
  if (operation === null) throw new Error(`no operation ${id}`);
  return operation;
}

function interpret(interpreter: ReturnType<typeof interpreterFor>, requestId = "req-money") {
  return interpreter.interpret({ address: ADDRESS, stationId: PAGES_STATION, person: PERSON as never, request: changeRequest(requestId), context: changeContext() });
}

describe("change interpretation settlement (IN3)", () => {
  test("an unknown usage category writes no evidence and leaves the operation result_ready with its reservation held", async () => {
    const db = await seed({ keys: ["openai", "gemini"], routing: { mode: "pinned", pin: MODELS.openaiCheap } });
    const log = newLog();
    log.receipt = (receipt, provider) =>
      withUsage(receipt, provider, (usage) => {
        (usage["output_tokens_details"] as Record<string, number>)["mystery_tokens"] = 5;
      });
    const result = await interpret(interpreterFor(db, fakesWith(), { log }));
    if (result.kind !== "proposal") throw new Error(`expected a proposal, got ${result.reason}`);
    expect(result.proposal).toMatchObject({ status: "proposed" });

    const op = await operationOf(db, result.operationIds[0]!);
    expect(op.state).toBe("result_ready");
    expect(op.actualMicros).toBeNull();
    expect(op.costEvidenceDigest).toBeNull();
    const budgets = await budgetsOf(db);
    for (const budget of [budgets.production, budgets.station]) {
      expect(budget?.reservedMicros).toBe(op.maximumMicros);
      expect(budget?.spentMicros).toBe(0);
    }
    expect(storedText(db)).not.toContain("interpretationUsage");
  });

  test("a settlement above its reservation breaches the budgets it drew on, and settles at the metered amount", async () => {
    const db = await seed({ keys: ["openai", "gemini"], routing: { mode: "pinned", pin: MODELS.openaiCheap } });
    const log = newLog();
    log.receipt = (receipt, provider) =>
      withUsage(receipt, provider, (usage) => {
        usage["output_tokens"] = 64_096;
        usage["total_tokens"] = (usage["input_tokens"] as number) + 64_096;
      });
    const result = await interpret(interpreterFor(db, fakesWith(), { log }));
    if (result.kind !== "proposal") throw new Error(`expected a proposal, got ${result.reason}`);
    const op = await operationOf(db, result.operationIds[0]!);
    expect(op.state).toBe("settled");
    expect(meteredMicrosOf(op)).toBeGreaterThan(op.maximumMicros);
    const budgets = await budgetsOf(db);
    for (const budget of [budgets.production, budgets.station]) {
      expect(budget?.breached).toBe(true);
      expect(budget?.reservedMicros).toBe(0);
    }
  });

  test("a Gemini model version other than the requested model is refused submission_unknown and never resent", async () => {
    const model = { provider: "gemini", model: "gemini-3.5-flash-lite" };
    const db = await seed({ keys: ["openai", "gemini"], routing: { mode: "pinned", pin: model, permitted: [model] } });
    const fakes = fakesWith();
    const log = newLog();
    log.receipt = (receipt, provider) => (provider === "gemini" ? withModelVersion(receipt, "gemini-some-other-model") : receipt);
    const interpreter = interpreterFor(db, fakes, { log });

    const first = await interpret(interpreter).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(first).toBeInstanceOf(StudioInterpretationRefused);
    const refused = first as StudioInterpretationRefused;
    expect(refused.code).toBe("submission_unknown");
    expect((await operationOf(db, refused.operationId)).state).toBe("unknown");
    expect(requestCounts(fakes).paid).toBe(1);

    const again = await interpret(interpreter).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(again).toBeInstanceOf(StudioInterpretationRefused);
    expect(requestCounts(fakes).paid).toBe(1);
    expect(storedOperations(db)).toHaveLength(1);
    expect((await storedActions(db)).map((action) => action.status)).toEqual(["failed"]);
  });
});
