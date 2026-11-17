import { describe, expect, test } from "bun:test";
import { validateRoutingRecord } from "../../../core/src/routing-record.ts";
import { lookupTextModelFacts, type TextProvider } from "../../../providers/src/text-model-facts.ts";
import { literalReplaceAnswer, type ScenarioAnswer } from "../../../providers/test/wire-fakes/text-scenarios.ts";
import { hostedOperationPath, OperationRepository, type ProviderOperation } from "../../src/hosted/operation-state.ts";
import { loadProviderCatalog, type ProviderCatalog } from "../../src/hosted/provider-catalog.ts";
import { ProductionRepository } from "../../src/hosted/production-state.ts";
import { studioProduction } from "../../src/hosted/studio/controller-core.ts";
import { createHostedChangeInterpreter, StudioInterpretationRefused } from "../../src/hosted/studio/interpretation.ts";
import { interpretationQuote, type InterpretationFacts } from "../../src/hosted/studio/interpretation-pricing.ts";
import { studioMoney } from "../../src/hosted/studio/stage-view.ts";
import { PAGES_STATION } from "../../src/hosted/studio/interpretation-availability.ts";
import { ADDRESS, ALL_MODELS, MODELS, NOW_MS, PERSON, ROUTING_TARGET, TODAY, budgetsOf, changeContext, changeRequest, fakesWith, interpreterFor, meteredMicrosOf, moveTarget, newLog, providerPort, requestCounts, seed, storedActions, storedOperations, storedText, testKeys, type CountLog, type Fakes, type RoutingRule } from "./fixtures/interpretation-harness.ts";

/** The quote the pricing module gives a model at a counted input, from the facts the registry holds. */
function quoteOf(model: string, countedInput: number): number {
  const entry = ALL_MODELS.find((item) => item.model === model);
  if (entry === undefined) throw new Error(`no model ${model}`);
  const facts = lookupTextModelFacts(entry.provider as TextProvider, entry.model);
  if (!facts.ok) throw new Error(facts.reason);
  const quote = interpretationQuote(facts.facts as InterpretationFacts, { countedInput, today: TODAY });
  if (quote === null) throw new Error(`no quote for ${model}`);
  return quote;
}

function interpret(interpreter: ReturnType<typeof interpreterFor>, requestId = "req-0001") {
  return interpreter.interpret({ address: ADDRESS, stationId: PAGES_STATION, person: PERSON as never, request: changeRequest(requestId), context: changeContext() });
}

async function operationOf(db: Awaited<ReturnType<typeof seed>>, id: string): Promise<ProviderOperation> {
  const operation = await db.get<ProviderOperation>(hostedOperationPath(ADDRESS.accountId, id));
  if (operation === null) throw new Error(`no operation ${id}`);
  return operation;
}

/** A held request writes nothing: no paid request, no operation, no action and no reservation. */
async function expectHeld(db: Awaited<ReturnType<typeof seed>>, fakes: Fakes, reason: string, detail?: string) {
  const interpreter = interpreterFor(db, fakes);
  const result = await interpret(interpreter);
  expect(result).toMatchObject({ kind: "held", reason });
  if (detail !== undefined && result.kind === "held") expect(result.detail).toContain(detail);
  expect(requestCounts(fakes).paid).toBe(0);
  expect(storedOperations(db)).toEqual([]);
  expect(await storedActions(db)).toEqual([]);
  const budgets = await budgetsOf(db);
  for (const budget of [budgets.account, budgets.production, budgets.station]) expect(budget?.reservedMicros ?? 0).toBe(0);
}

describe("change interpretation (IN3)", () => {
  test("with both keys, a cap, budgets and the class routing record, one request counts each eligible model once, reserves the cheapest quote on account, production and pages, sends exactly one request, records result_ready, settles from the fake's usage, releases the remainder and returns the proposal", async () => {
    const db = await seed({ keys: ["openai", "gemini"] });
    const fakes = fakesWith();
    const log = newLog();
    const result = await interpret(interpreterFor(db, fakes, { log }));
    if (result.kind !== "proposal") throw new Error(`expected a proposal, got ${result.reason}: ${result.detail}`);

    const counted = log.counts.map((count) => count.model);
    expect([...counted].sort()).toEqual(ALL_MODELS.map((model) => model.model).sort());
    expect(requestCounts(fakes).counts).toBe(ALL_MODELS.length);
    expect(requestCounts(fakes).paid).toBe(1);

    expect(result.operationIds).toHaveLength(1);
    const op = await operationOf(db, result.operationIds[0]!);
    expect(op.state).toBe("settled");
    expect((op as ProviderOperation & { quotedCandidates?: number }).quotedCandidates).toBe(ALL_MODELS.length);
    const cheapest = log.counts.map((count) => ({ model: count.model, quote: quoteOf(count.model, count.inputTokens) })).reduce((best, item) => (item.quote < best.quote ? item : best));
    expect(op.model).toBe(cheapest.model);
    expect(op.maximumMicros).toBe(cheapest.quote);
    const metered = meteredMicrosOf(op);
    expect(op.actualMicros).toBeNull();
    expect(op.costEvidenceDigest).not.toBeNull();
    expect(metered).toBeGreaterThan(0);
    expect(metered).toBeLessThan(op.maximumMicros);

    const budgets = await budgetsOf(db);
    for (const budget of [budgets.account, budgets.production, budgets.station]) {
      expect(budget?.reservedMicros).toBe(0);
      expect(budget?.spentMicros).toBe(metered);
    }
    expect(result.proposal).toMatchObject({
      status: "proposed",
      operations: [expect.objectContaining({ op: "set", path: "/lines/0/text" })],
      interpreter: { kind: "hosted", provider: op.provider, model: op.model },
    });
  });

  test("a pinned routing record chooses the pinned model even when it is dearer", async () => {
    const db = await seed({ keys: ["openai", "gemini"], routing: { mode: "pinned", pin: MODELS.openaiDear, permitted: ALL_MODELS } satisfies RoutingRule });
    const log = newLog();
    const result = await interpret(interpreterFor(db, fakesWith(), { log }));
    if (result.kind !== "proposal") throw new Error(`expected a proposal, got ${result.reason}`);
    const op = await operationOf(db, result.operationIds[0]!);
    expect(op.model).toBe(MODELS.openaiDear.model);
    expect(log.counts.map((count) => count.model)).toEqual([MODELS.openaiDear.model]);
  });

  test("a pinned model hold leads with the pinned model's own exclusion", async () => {
    const pin = { provider: "gemini", model: "gemini-2.0-flash" };
    const db = await seed({ keys: ["openai", "gemini"], routing: { mode: "pinned", pin, permitted: [pin] } });
    const fakes = fakesWith();
    const result = await interpret(interpreterFor(db, fakes));
    if (result.kind !== "held") throw new Error("expected the removed model to hold");
    expect(result.reason).toBe("route_unavailable");
    expect(result.detail.startsWith("change interpretation at stage pages: gemini/gemini-2.0-flash removal_date_passed")).toBe(true);
    expect(requestCounts(fakes).paid).toBe(0);
    expect(storedOperations(db)).toEqual([]);
    expect(await storedActions(db)).toEqual([]);
    const budgets = await budgetsOf(db);
    for (const budget of [budgets.account, budgets.production, budgets.station]) expect(budget?.reservedMicros ?? 0).toBe(0);
  });

  test("an identity pin is refused until the pinned judge widens routing and adds the interpretation case", () => {
    const record = {
      schemaVersion: 1,
      scope: { kind: "class", operationClass: "change-interpretation" },
      rules: { mode: "pinned", permitted: ALL_MODELS, fallback: false, estimates: false },
    };
    const identity = validateRoutingRecord({ ...record, rules: { ...record.rules, pin: { identity: "shared-model" } } });
    expect(identity.valid).toBe(false);
    if (identity.valid) throw new Error("expected the routing record to refuse an identity pin");
    expect(identity.failures.map((failure) => failure.field)).toContain("rules.pin.provider");
    expect(identity.failures.map((failure) => failure.field)).toContain("rules.pin.model");
    expect(validateRoutingRecord({ ...record, rules: { ...record.rules, pin: MODELS.openaiDear } }).valid).toBe(true);
  });

  test("each holds with nothing reserved and no paid request: no key, no cap, no routing record, no quote, a budget too small, a breached budget", async () => {
    await expectHeld(await seed({ keys: [] }), fakesWith(), "credential_unavailable");
    await expectHeld(await seed({ keys: ["openai", "gemini"], cap: null }), fakesWith(), "spend_refused");
    await expectHeld(await seed({ keys: ["openai", "gemini"], routing: null }), fakesWith(), "route_unavailable");

    const refusing = fakesWith();
    for (let i = 0; i < 4; i += 1) {
      refusing.openai.inject("openai.input-tokens", { kind: "status", status: 500 });
      refusing.gemini.inject("gemini.count-tokens", { kind: "status", status: 500 });
    }
    await expectHeld(await seed({ keys: ["openai", "gemini"] }), refusing, "quote_unavailable");

    await expectHeld(await seed({ keys: ["openai", "gemini"], budgets: { station: 1 } }), fakesWith(), "spend_refused", "budget");
    await expectHeld(await seed({ keys: ["openai", "gemini"], budgets: { stationBreached: true } }), fakesWith(), "budget_breached");
  });

  test("a quote over the class cap is held spend_refused with nothing reserved", async () => {
    // The negative control of this test removes the cap from the selection: the request is then admitted and the test fails.
    await expectHeld(await seed({ keys: ["openai", "gemini"], cap: 10 }), fakesWith(), "spend_refused", "over_operation_cap");
  });

  test("the hold detail leads with the cheapest cap exclusion even when earlier steps exclude four alphabetically earlier models", async () => {
    const original = loadProviderCatalog();
    const base = original.entry(MODELS.openaiCheap.provider, MODELS.openaiCheap.model);
    if (base === undefined) throw new Error("no admitted model");
    const early = Array.from({ length: 4 }, (_, index) => ({
      ...base, provider: "gemini", model: `aaa-unavailable-${index}`,
      capabilities: { ...base.capabilities, structuredOutput: { unknown: true } as const },
    }));
    const admitted = ALL_MODELS.map((model) => {
      const entry = original.entry(model.provider, model.model);
      if (entry === undefined) throw new Error(`missing ${model.provider}/${model.model}`);
      return entry;
    });
    const entries = [...early, ...admitted];
    const catalog: ProviderCatalog = {
      revision: original.revision,
      entries,
      entry: (provider, model) => entries.find((entry) => entry.provider === provider && entry.model === model),
      forClass: (operationClass) => entries.filter((entry) => entry.operationClasses.includes(operationClass)),
    };
    const log = newLog();
    const db = await seed({ keys: ["openai", "gemini"], cap: 10 });
    const interpreter = createHostedChangeInterpreter({ db, text: providerPort(fakesWith(), log), keys: testKeys, clock: () => NOW_MS, catalog: () => catalog });
    const result = await interpret(interpreter);
    if (result.kind !== "held") throw new Error("expected an operation-cap hold");
    expect(result.reason).toBe("spend_refused");
    const ranked = log.counts.map((count) => {
      const ref = ALL_MODELS.find((model) => model.model === count.model);
      if (ref === undefined) throw new Error(`no routing entry for ${count.model}`);
      return { key: `${ref.provider}/${ref.model}`, quote: quoteOf(count.model, count.inputTokens) };
    }).sort((a, b) => a.quote - b.quote || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    expect(ranked).toHaveLength(4);
    const expected = ranked.slice(0, 3).map((row) => `${row.key} over_operation_cap`).join("; ");
    expect(result.detail).toBe(`change interpretation at stage pages: ${expected}; 5 more`);
  });

  test("a schema-invalid first answer admits a second operation at the next ordinal with a fresh quote; a second invalid answer returns unsupported; never more than two paid requests", async () => {
    let answers = 0;
    const invalidThenValid = (message: string | null): ScenarioAnswer => {
      answers += 1;
      return answers === 1 ? ({ status: "unknown" } as unknown as ScenarioAnswer) : literalReplaceAnswer(message);
    };
    const repairDb = await seed({ keys: ["openai", "gemini"] });
    const repairFakes = fakesWith(invalidThenValid);
    const repaired = await interpret(interpreterFor(repairDb, repairFakes));
    if (repaired.kind !== "proposal") throw new Error(`expected a proposal, got ${repaired.reason}`);
    expect(repaired.proposal).toMatchObject({ status: "proposed" });
    expect(repaired.operationIds).toHaveLength(2);
    const ops = await Promise.all(repaired.operationIds.map((id) => operationOf(repairDb, id)));
    expect(ops.map((op) => op.admissionOrdinal)).toEqual([0, 1]);
    expect(ops.map((op) => op.operationClass)).toEqual(["change-interpretation", "change-interpretation"]);
    expect(ops[0]!.quoteDigest).not.toBe(ops[1]!.quoteDigest);
    expect(requestCounts(repairFakes).paid).toBe(2);

    const invalidDb = await seed({ keys: ["openai", "gemini"] });
    const invalidFakes = fakesWith(() => ({ status: "unknown" }) as unknown as ScenarioAnswer);
    const unsupported = await interpret(interpreterFor(invalidDb, invalidFakes));
    if (unsupported.kind !== "proposal") throw new Error(`expected a proposal, got ${unsupported.reason}`);
    expect(unsupported.proposal).toMatchObject({ status: "refused", refusal: { code: "unsupported" } });
    expect(unsupported.operationIds).toHaveLength(2);
    expect(requestCounts(invalidFakes).paid).toBe(2);
  });

  test("a catalog change after a settled invalid answer reports its cost and keeps the earlier operation", async () => {
    const db = await seed({ keys: ["openai", "gemini"] });
    const fakes = fakesWith(() => ({ status: "unknown" }) as unknown as ScenarioAnswer);
    const port = providerPort(fakes, newLog());
    const original = loadProviderCatalog();
    const changed = { ...original, revision: `sha256:${"7".repeat(64)}` };
    let catalogChanged = false;
    const interpreter = createHostedChangeInterpreter({
      db, keys: testKeys, clock: () => NOW_MS, catalog: () => catalogChanged ? changed : original,
      text: { ...port, send: async (call, options) => { const result = await port.send(call, options); catalogChanged = true; return result; } },
    });
    const result = await interpret(interpreter, "req-catalog-after-paid-attempt");
    expect(result.kind).toBe("held");
    if (result.kind !== "held") throw new Error("expected a catalog hold");
    const paid = storedOperations(db).find((operation) => operation.state === "settled");
    if (paid === undefined) throw new Error("no settled first operation");
    const amount = meteredMicrosOf(paid);
    expect(amount).toBeGreaterThan(0);
    expect(result.reason).toBe("catalog_changed");
    expect(result.operationIds).toEqual([paid.id]);
    expect(result.detail).toBe(`The price list changed before this was sent. Earlier work cost ${studioMoney(amount)}, from the listed rate. Ask again to see the new price.`);
    expect(requestCounts(fakes).paid).toBe(1);
    const action = (await storedActions(db))[0];
    expect(action?.result).toMatchObject({ outcome: "held", reason: "catalog_changed", operationIds: [paid.id] });
  });

  test("a catalog hold states the settled earlier charge without a listed-rate qualifier", async () => {
    const db = await seed({ keys: ["openai", "gemini"], routing: { mode: "pinned", pin: MODELS.openaiCheap } });
    const fakes = fakesWith(() => ({ status: "unknown" }) as unknown as ScenarioAnswer);
    const port = providerPort(fakes, newLog());
    const original = loadProviderCatalog();
    const changed = { ...original, revision: `sha256:${"8".repeat(64)}` };
    let sent = false;
    let billed = false;
    const interpreter = createHostedChangeInterpreter({
      db, keys: testKeys, clock: () => NOW_MS, catalog: () => sent ? changed : original,
      text: {
        ...port,
        send: async (call, options) => { const result = await port.send(call, options); sent = true; return result; },
        count: async (call, options) => {
          if (sent && !billed) {
            const operation = storedOperations(db).find((item) => item.state === "settled");
            if (!operation?.dispatchNonce || !operation.resultDigest) throw new Error("first operation was not settled");
            const repository = new OperationRepository(db, ADDRESS.accountId, { maxClockSkewMs: 0, clock: () => NOW_MS, authority: {
              quote: async () => { throw new Error("unexpected quote"); },
              dispatch: async () => {},
              cost: async (_tx, _operation, evidenceDigest) => ({ basis: "provider_billed", micros: 400, evidenceDigest }),
            } });
            await repository.recordResultAndAccount({ operationId: operation.id, nonce: operation.dispatchNonce }, operation.resultDigest, "final-bill");
            billed = true;
          }
          return port.count(call, options);
        },
      },
    });
    const result = await interpret(interpreter, "req-catalog-after-bill");
    expect(result.kind).toBe("held");
    if (result.kind !== "held") throw new Error("expected a catalog hold");
    expect(result.reason).toBe("catalog_changed");
    expect(result.detail).toBe("The price list changed before this was sent. Earlier work cost $0.0004. Ask again to see the new price.");
    expect(result.operationIds).toHaveLength(1);
    expect(requestCounts(fakes).paid).toBe(1);
  });

  test("network_after_accept leaves the operation unknown and the action failed, resends nothing, and refuses the request submission_unknown naming the operation", async () => {
    const db = await seed({ keys: ["openai", "gemini"] });
    const fakes = fakesWith();
    fakes.openai.inject("openai.responses", { kind: "network_after_accept" });
    fakes.gemini.inject("gemini.generate-content", { kind: "network_after_accept" });
    const interpreter = interpreterFor(db, fakes);

    const first = await interpret(interpreter).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(first).toBeInstanceOf(StudioInterpretationRefused);
    const refused = first as StudioInterpretationRefused;
    expect(refused.code).toBe("submission_unknown");
    expect(refused.message).toContain(refused.operationId);
    expect((await operationOf(db, refused.operationId)).state).toBe("unknown");
    expect((await storedActions(db)).map((action) => action.status)).toEqual(["failed"]);
    expect(requestCounts(fakes).paid).toBe(1);

    const again = await interpret(interpreter).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(again).toBeInstanceOf(StudioInterpretationRefused);
    expect((again as StudioInterpretationRefused).operationId).toBe(refused.operationId);
    expect(requestCounts(fakes).paid).toBe(1);
  });

  test("a late interpretation acknowledgement cannot revive a finished unknown operation", async () => {
    const db = await seed({ keys: ["openai", "gemini"] });
    const fakes = fakesWith();
    const port = providerPort(fakes, newLog());
    const received = Promise.withResolvers<void>();
    const reply = Promise.withResolvers<void>();
    let now = NOW_MS;
    const interpreter = createHostedChangeInterpreter({
      db, keys: testKeys, clock: () => now, leaseMs: 1000,
      text: { ...port, async send(call, options) {
        const result = await port.send(call, options);
        received.resolve();
        await reply.promise;
        return result;
      } },
    });
    const stale = interpret(interpreter, "req-late-ack");
    await received.promise;
    const operation = storedOperations(db)[0];
    const action = (await storedActions(db))[0];
    if (!operation?.dispatchNonce || !action) throw new Error("dispatched interpretation missing");
    now = NOW_MS + 1001;
    const production = await studioProduction(db, ADDRESS);
    const repository = new ProductionRepository(db, ADDRESS.accountId, { maxClockSkewMs: 0, clock: () => now });
    const lease = await repository.claim(ADDRESS.productionId, action.id, production.revision, "recovery", "later", 1000);
    if (lease === null) throw new Error("recovery claim missing");
    const operations = new OperationRepository(db, ADDRESS.accountId, { maxClockSkewMs: 0, clock: () => now, authority: {
      quote: async () => { throw new Error("no quote in recovery"); },
      dispatch: async () => {},
      cost: async () => { throw new Error("no accounting in recovery"); },
    } });
    await operations.markUnknown({ operationId: operation.id, nonce: operation.dispatchNonce });
    await repository.finish({ productionId: ADDRESS.productionId, expectedRevision: production.revision, lease, outcome: "failed", result: { outcome: "submission_unknown" }, nextStatus: "active", nextState: production.state });
    reply.resolve();
    await expect(stale).rejects.toThrow();
    const after = await operationOf(db, operation.id);
    expect(after.state).toBe("unknown");
    expect(after.providerJobId).toBeNull();
    expect((await budgetsOf(db)).account?.reservedMicros).toBeGreaterThan(0);
    expect(requestCounts(fakes).paid).toBe(1);
  });

  test("a 401 at the count excludes that provider before admission and nothing is reserved", async () => {
    const db = await seed({ keys: ["openai", "gemini"] });
    const fakes = fakesWith();
    for (let i = 0; i < 4; i += 1) fakes.openai.inject("openai.input-tokens", { kind: "status", status: 401 });
    const result = await interpret(interpreterFor(db, fakes));
    if (result.kind !== "proposal") throw new Error(`expected a proposal, got ${result.reason}`);
    expect(result.operationIds).toHaveLength(1);
    expect((await operationOf(db, result.operationIds[0]!)).provider).toBe("gemini");
    expect(storedOperations(db).every((op) => op.provider === "gemini")).toBe(true);

    const bothDb = await seed({ keys: ["openai", "gemini"] });
    const bothFakes = fakesWith();
    for (let i = 0; i < 4; i += 1) {
      bothFakes.openai.inject("openai.input-tokens", { kind: "status", status: 401 });
      bothFakes.gemini.inject("gemini.count-tokens", { kind: "status", status: 401 });
    }
    await expectHeld(bothDb, bothFakes, "credential_unavailable");
  });

  test("the target moving between reservation and dispatch cancels it not_submitted and sends nothing", async () => {
    const db = await seed({ keys: ["openai", "gemini"] });
    const fakes = fakesWith();
    const moving = interpreterFor(db, fakes, {
      wrap: (port) => ({
        ...port,
        count: async (call, options) => {
          const outcome = await port.count(call, options);
          await moveTarget(db);
          return outcome;
        },
      }),
    });
    const result = await moving.interpret({ address: ADDRESS, stationId: PAGES_STATION, person: PERSON as never, request: changeRequest("req-moved", undefined, ROUTING_TARGET), context: changeContext() });
    expect(result).toMatchObject({ kind: "held", reason: "spend_refused" });
    expect(requestCounts(fakes).paid).toBe(0);
    expect(storedOperations(db).map((op) => op.state)).toEqual(["not_submitted"]);
    const budgets = await budgetsOf(db);
    for (const budget of [budgets.account, budgets.production, budgets.station]) expect(budget?.reservedMicros).toBe(0);
  });

  test("an interpretation runs while a plan agent action is outstanding", async () => {
    const db = await seed({ keys: ["openai", "gemini"] });
    const production = await studioProduction(db, ADDRESS);
    await new ProductionRepository(db, ADDRESS.accountId, { maxClockSkewMs: 0, clock: () => Date.parse("2026-11-12T12:00:00Z") }).enqueue({
      productionId: ADDRESS.productionId,
      expectedRevision: production.revision,
      nextStatus: "active",
      nextState: production.state,
      action: { id: "plan-agent-action-1", kind: "agent.plan", paid: false, payload: { note: "waiting for an agent" } },
    });
    const result = await interpret(interpreterFor(db, fakesWith()));
    expect(result.kind).toBe("proposal");
    expect((await storedActions(db)).find((action) => action.id === "plan-agent-action-1")?.status).toBe("pending");
  });

  test("no key, prompt or response text is in any stored record or log line except the response digest and the usage evidence", async () => {
    const db = await seed({ keys: ["openai", "gemini"] });
    const result = await interpret(interpreterFor(db, fakesWith()));
    expect(result.kind).toBe("proposal");
    const text = storedText(db);
    for (const secret of ["openai-fake-key", "gemini-fake-key", "zorbling", "zebra", "The zorbling fox runs."]) expect(text).not.toContain(secret);
    expect(text).toContain("interpretationUsage");
    expect(text).toContain("resultDigest");
  });
});
