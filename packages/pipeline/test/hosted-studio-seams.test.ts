import { createHash } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { BudgetRepository, productionBudgetPath, reservationPath, stationBudgetPath, type BudgetTarget } from "../src/hosted/budget-state.ts";
import { MemoryStateDatabase } from "../src/hosted/memory-state.ts";
import { computeAccountingTransition, validateAccountedOperation, type OperationAccounting } from "../src/hosted/operation-accounting.ts";
import { emptyActionOperationIndex, hostedActionOperationIndexPath, hostedOperationPath, OperationRepository, type TrustedQuote } from "../src/hosted/operation-state.ts";
import { ProductionRepository, type Lease } from "../src/hosted/production-state.ts";

const emptyBody = createHash("sha256").update("").digest("hex");
const beginRequest = { logicalStepId: "shot", inputBindingDigest: "binding" };

interface SeamFixture {
  db: MemoryStateDatabase;
  budget: BudgetRepository;
  operations: OperationRepository;
  binding: { productionId: string; expectedRevision: number; lease: Lease };
}

async function fixture(quote: Partial<TrustedQuote>, maximumMicros = 60): Promise<SeamFixture> {
  const db = new MemoryStateDatabase();
  const budget = new BudgetRepository(db, "account");
  const productions = new ProductionRepository(db, "account", { maxClockSkewMs: 0 });
  const base: TrustedQuote = {
    provider: "atlas.video",
    model: "kwaivgi/kling-v3.0-pro/image-to-video",
    credentialRevision: 1,
    requestDigest: "request",
    quoteDigest: "quote",
    maximumMicros,
    ...quote,
  };
  const operations = new OperationRepository(db, "account", {
    maxClockSkewMs: 0,
    authority: {
      quote: async () => base,
      dispatch: async () => { },
      cost: async () => ({ basis: "proven_not_submitted", micros: 0, evidenceDigest: "none" }),
    },
  });
  await productions.create("film", null);
  await budget.createProductionBudget("film", 1000);
  await productions.enqueue({ productionId: "film", expectedRevision: 0, nextStatus: "active", nextState: null, action: { id: "action", kind: "generate", paid: false, payload: null } });
  await db.transaction(async (tx) => {
    const path = hostedActionOperationIndexPath("account", "action");
    if (!(await tx.get(path))) tx.create(path, emptyActionOperationIndex("film", "action"));
  });
  const lease = await productions.claim("film", "action", 1, "worker", "claim", 60_000);
  if (!lease) throw new Error("missing lease");
  return { db, budget, operations, binding: { productionId: "film", expectedRevision: 1, lease } };
}

/** Admit, dispatch and acknowledge one operation, returning its id. */
async function acknowledged(s: SeamFixture, providerJobId: string): Promise<string> {
  const { operation } = await s.operations.beginOperation({ ...s.binding, ...beginRequest });
  const permit = await s.operations.authorizeDispatch({ ...s.binding, operationId: operation.id });
  await s.operations.recordAcknowledgement(permit, providerJobId, "ack");
  return operation.id;
}

function poll(s: SeamFixture, operationId: string, endpointId: string, url: string, method = "GET") {
  return s.operations.authorizePoll({ ...s.binding, operationId, transport: { endpointId, url, method, bodyDigest: emptyBody } });
}

async function revisionOf(budget: BudgetRepository, target: BudgetTarget): Promise<number> {
  const current = target.kind === "production" ? await budget.getProductionBudget(target.productionId) : await budget.getStationBudget(target.productionId, target.stationId);
  return current?.revision ?? 0;
}

/** Marks a budget breached with `spent` micros spent, through the stored document, as the accounting path does on a breach. */
async function markBreached(s: SeamFixture, target: BudgetTarget, spent: number): Promise<void> {
  const path = target.kind === "production" ? productionBudgetPath("account", target.productionId) : stationBudgetPath("account", target.productionId, target.stationId);
  await s.db.transaction(async (tx) => {
    const budget = await tx.get<{ limitMicros: number; reservedMicros: number; spentMicros: number; breached: boolean; revision?: number }>(path);
    if (!budget) throw new Error("missing budget");
    tx.set(path, { ...budget, spentMicros: spent, breached: true });
  });
}

describe("hosted studio seams: poll routing", () => {
  test("an outbox KIE, fal or Atlas operation polls exactly the URLs it polled before", async () => {
    // Outbox operations carry no endpointId, so the poll endpoint is `provider`, exactly as before.
    const kie = await fixture({ provider: "kie.video", model: "model" });
    const kieId = await acknowledged(kie, "task-1");
    await poll(kie, kieId, "kie.video", "https://api.kie.ai/api/v1/jobs/recordInfo?taskId=task-1");
    await expect(poll(kie, kieId, "kie.video", "https://api.kie.ai/api/v1/jobs/recordInfo?taskId=other")).rejects.toThrow("binding conflict");

    const atlas = await fixture({});
    const atlasId = await acknowledged(atlas, "prediction_123");
    const atlasUrl = "https://api.atlascloud.ai/api/v1/model/prediction/prediction_123";
    await poll(atlas, atlasId, "atlas.video", atlasUrl);
    // The Atlas branch refuses an `atlas.image` transport and any search string.
    await expect(poll(atlas, atlasId, "atlas.image", atlasUrl)).rejects.toThrow("binding conflict");
    await expect(poll(atlas, atlasId, "atlas.video", `${atlasUrl}?q=search`)).rejects.toThrow("binding conflict");
  });

  test("a studio operation with provider oxen, endpointId oxen.video polls the Oxen queue on transport oxen.video.poll", async () => {
    const s = await fixture({ provider: "oxen", model: "oxen-model/video", endpointId: "oxen.video" });
    const id = await acknowledged(s, "Abc_123-x");
    const url = "https://hub.oxen.ai/api/ai/queue/Abc_123-x";
    await poll(s, id, "oxen.video.poll", url);
    // Refused for the endpoint itself, another id, a search string and another host.
    await expect(poll(s, id, "oxen.video", url)).rejects.toThrow("binding conflict");
    await expect(poll(s, id, "oxen.video.poll", "https://hub.oxen.ai/api/ai/queue/other_id")).rejects.toThrow("binding conflict");
    await expect(poll(s, id, "oxen.video.poll", `${url}?q=search`)).rejects.toThrow("binding conflict");
    await expect(poll(s, id, "oxen.video.poll", "https://attacker.example/api/ai/queue/Abc_123-x")).rejects.toThrow("binding conflict");
  });

  test("the studio quote path accepts provider_quote", async () => {
    // The outbox authority refuses `provider_quote` ("unrecognized provider quote source"). That refusal lives in
    // provider-quote.ts, outside this slice, so it is not pinned here. This test pins the seam: the vocabulary accepts it.
    const s = await fixture({ quoteSource: "provider_quote" });
    const { operation } = await s.operations.beginOperation({ ...s.binding, ...beginRequest });
    expect(operation.quoteSource).toBe("provider_quote");
  });

  test("an endpointId that fails the endpoint pattern is refused at admission", async () => {
    const s = await fixture({ endpointId: "Not A Valid Endpoint" });
    await expect(s.operations.beginOperation({ ...s.binding, ...beginRequest })).rejects.toThrow("invalid trusted quote");
  });
});

describe("hosted studio seams: owner write-off", () => {
  test("a write-off of an unknown operation settles at its maximum on production and station and releases the reservation", async () => {
    const s = await fixture({ stationId: "shot-1" }, 60);
    await s.budget.createStationBudget("film", "shot-1", 500);
    const { operation } = await s.operations.beginOperation({ ...s.binding, ...beginRequest });
    const permit = await s.operations.authorizeDispatch({ ...s.binding, operationId: operation.id });
    await s.operations.markUnknown(permit);
    expect((await s.operations.getOperation(operation.id))?.state).toBe("unknown");
    expect((await s.budget.getProductionBudget("film"))?.reservedMicros).toBe(60);
    expect((await s.budget.getStationBudget("film", "shot-1"))?.reservedMicros).toBe(60);
    await s.operations.writeOffOperation({ operationId: operation.id, evidenceDigest: "owner:writeoff:1", states: ["unknown"] });
    const budgets = [await s.budget.getProductionBudget("film"), await s.budget.getStationBudget("film", "shot-1")];
    for (const budget of budgets) {
      expect(budget?.spentMicros).toBe(60);
      expect(budget?.reservedMicros).toBe(0);
      expect(budget?.breached).toBe(false);
    }
    const settled = await s.operations.getOperation(operation.id);
    expect(settled?.state).toBe("settled");
    expect(settled?.actualMicros).toBe(60);
    expect(settled?.accounting).toEqual({ schema: 1, basis: "owner_write_off" });
  });

  test("single and batch write-offs reject a document that names a sibling operation of the same action", async () => {
    for (const batch of [false, true]) {
      const s = await fixture({});
      const first = (await s.operations.beginOperation({ ...s.binding, ...beginRequest })).operation;
      const second = (await s.operations.beginOperation({ ...s.binding, ...beginRequest, logicalStepId: "shot-2" })).operation;
      for (const operation of [first, second]) {
        const permit = await s.operations.authorizeDispatch({ ...s.binding, operationId: operation.id });
        await s.operations.markUnknown(permit);
      }
      const original = await s.operations.getOperation(second.id);
      const firstBefore = await s.operations.getOperation(first.id);
      if (!original || !firstBefore) throw new Error("missing operation");
      const path = hostedOperationPath("account", second.id);
      await s.db.transaction(async (tx) => { tx.set(path, { ...original, id: first.id, indexOrdinal: firstBefore.indexOrdinal }); });
      const before = await s.budget.getProductionBudget("film");
      const indexBefore = await s.db.get(hostedActionOperationIndexPath("account", "action"));
      const reservationBefore = await s.db.get(reservationPath("account", first.id));
      let guardRan = false;
      const request = batch
        ? s.operations.writeOffManyOperations({ items: [first, second].map((operation) => ({ operationId: operation.id, evidenceDigest: "owner" })), states: ["unknown"], guard: async () => { guardRan = true; } })
        : s.operations.writeOffOperation({ operationId: second.id, evidenceDigest: "owner", states: ["unknown"], guard: async () => { guardRan = true; } });
      await expect(request).rejects.toThrow("operation identity mismatch");
      expect(guardRan).toBe(false);
      expect(await s.budget.getProductionBudget("film")).toEqual(before);
      expect(await s.db.get(hostedActionOperationIndexPath("account", "action"))).toEqual(indexBefore);
      expect(await s.operations.getOperation(first.id)).toEqual(firstBefore);
      expect(await s.db.get(reservationPath("account", first.id))).toEqual(reservationBefore);
      expect(await s.db.get(path)).toMatchObject({ id: first.id, state: "unknown", actualMicros: null });
    }
  });

  test("a write-off of an acknowledged operation not in states writes nothing", async () => {
    const s = await fixture({});
    const id = await acknowledged(s, "prediction_123");
    const before = await s.budget.getProductionBudget("film");
    await expect(s.operations.writeOffOperation({ operationId: id, evidenceDigest: "owner:writeoff:2", states: ["reserved", "not_submitted"] })).rejects.toThrow("cannot be written off");
    expect(await s.budget.getProductionBudget("film")).toEqual(before);
    expect((await s.operations.getOperation(id))?.state).toBe("acknowledged");
  });

  test("a refusing guard runs first and writes nothing", async () => {
    const s = await fixture({});
    const { operation } = await s.operations.beginOperation({ ...s.binding, ...beginRequest });
    const before = await s.budget.getProductionBudget("film");
    const refuse = async () => { throw new Error("guard refused"); };
    await expect(s.operations.writeOffOperation({ operationId: operation.id, evidenceDigest: "owner:writeoff:3", states: ["reserved"], guard: refuse })).rejects.toThrow("guard refused");
    expect(await s.budget.getProductionBudget("film")).toEqual(before);
    expect((await s.operations.getOperation(operation.id))?.state).toBe("reserved");
  });

  test("a finish hook that throws rolls the whole write-off back: the operation, the budgets and the reservation are unchanged", async () => {
    const s = await fixture({ stationId: "shot-1" }, 60);
    await s.budget.createStationBudget("film", "shot-1", 500);
    const { operation } = await s.operations.beginOperation({ ...s.binding, ...beginRequest });
    const permit = await s.operations.authorizeDispatch({ ...s.binding, operationId: operation.id });
    await s.operations.markUnknown(permit);
    const snapshot = async () => ({
      budgets: [await s.budget.getProductionBudget("film"), await s.budget.getStationBudget("film", "shot-1")],
      operation: await s.operations.getOperation(operation.id),
    });
    const before = await snapshot();
    expect(before.budgets[1]?.reservedMicros).toBe(60);
    const refuse = async () => { throw new Error("finish refused"); };
    await expect(s.operations.writeOffOperation({ operationId: operation.id, evidenceDigest: "owner:writeoff:4", states: ["unknown"], finish: refuse })).rejects.toThrow("finish refused");
    expect(await snapshot()).toEqual(before);
    expect((await s.operations.getOperation(operation.id))?.state).toBe("unknown");
  });

  test("a finish hook's own write rolls back with the settlement when the hook throws after it", async () => {
    const s = await fixture({ stationId: "shot-1" }, 60);
    await s.budget.createStationBudget("film", "shot-1", 500);
    const { operation } = await s.operations.beginOperation({ ...s.binding, ...beginRequest });
    const permit = await s.operations.authorizeDispatch({ ...s.binding, operationId: operation.id });
    await s.operations.markUnknown(permit);
    const before = await s.budget.getProductionBudget("film");
    await expect(s.operations.writeOffOperation({
      operationId: operation.id,
      evidenceDigest: "owner:writeoff:5",
      states: ["unknown"],
      finish: (tx) => {
        tx.create("studio/finish-marker", { written: true });
        throw new Error("finish refused after write");
      },
    })).rejects.toThrow("finish refused after write");
    expect(await s.db.get("studio/finish-marker")).toBeNull();
    expect(await s.budget.getProductionBudget("film")).toEqual(before);
    expect((await s.operations.getOperation(operation.id))?.state).toBe("unknown");
  });

  test("a finish hook runs last: after the guard and after every read and write of the write-off, and its write commits with the settlement", async () => {
    const s = await fixture({ stationId: "shot-1" }, 60);
    await s.budget.createStationBudget("film", "shot-1", 500);
    const { operation } = await s.operations.beginOperation({ ...s.binding, ...beginRequest });
    const permit = await s.operations.authorizeDispatch({ ...s.binding, operationId: operation.id });
    await s.operations.markUnknown(permit);
    const seen: string[] = [];
    await s.operations.writeOffOperation({
      operationId: operation.id,
      evidenceDigest: "owner:writeoff:6",
      states: ["unknown"],
      guard: async () => { seen.push("guard"); },
      finish: async (tx, seenOperation) => {
        seen.push(`finish:${seenOperation.state}`);
        tx.create("studio/finish-marker", { settled: true });
      },
    });
    expect(seen).toEqual(["guard", "finish:unknown"]);
    expect(await s.db.get("studio/finish-marker")).toEqual({ settled: true });
    expect((await s.operations.getOperation(operation.id))?.state).toBe("settled");
    expect((await s.budget.getProductionBudget("film"))?.spentMicros).toBe(60);
  });

  test("an owner_write_off observation below the maximum is refused (negative control)", () => {
    const pending: OperationAccounting = { schema: 1, basis: "pending" };
    expect(() => computeAccountingTransition(pending, "reserved", null, null, { basis: "owner_write_off", micros: 59, evidenceDigest: "owner:x" }, 60)).toThrow("owner write-off must settle at the reserved maximum");
    expect(() => computeAccountingTransition(pending, "reserved", null, null, { basis: "owner_write_off", micros: 61, evidenceDigest: "owner:x" }, 60)).toThrow("owner write-off must settle at the reserved maximum");
  });

  test("repeating the same owner_write_off observation is a no-op; any other observation out of it conflicts", () => {
    const written: OperationAccounting = { schema: 1, basis: "owner_write_off" };
    const repeat = computeAccountingTransition(written, "settled", 60, "owner:x", { basis: "owner_write_off", micros: 60, evidenceDigest: "owner:x" }, 60);
    expect(repeat.isNoop).toBe(true);
    expect(() => computeAccountingTransition(written, "settled", 60, "owner:x", { basis: "owner_write_off", micros: 60, evidenceDigest: "owner:y" }, 60)).toThrow("owner write-off accounting conflict");
    expect(() => computeAccountingTransition(written, "settled", 60, "owner:x", { basis: "provider_billed", micros: 60, evidenceDigest: "owner:x" }, 60)).toThrow();
  });

  test("an owner_unverified observation settles at the reserved maximum under its own basis, and repeats only as the same observation", () => {
    const pending: OperationAccounting = { schema: 1, basis: "pending" };
    expect(() => computeAccountingTransition(pending, "reserved", null, null, { basis: "owner_unverified", micros: 59, evidenceDigest: "owner:x" }, 60)).toThrow("owner unverified write-off must settle at the reserved maximum");
    const settled = computeAccountingTransition(pending, "reserved", null, null, { basis: "owner_unverified", micros: 60, evidenceDigest: "owner:x" }, 60);
    expect(settled.nextAccounting).toEqual({ schema: 1, basis: "owner_unverified" });
    expect(settled.nextState).toBe("settled");
    const written: OperationAccounting = { schema: 1, basis: "owner_unverified" };
    expect(computeAccountingTransition(written, "settled", 60, "owner:x", { basis: "owner_unverified", micros: 60, evidenceDigest: "owner:x" }, 60).isNoop).toBe(true);
    expect(() => computeAccountingTransition(written, "settled", 60, "owner:x", { basis: "owner_unverified", micros: 60, evidenceDigest: "owner:y" }, 60)).toThrow("owner unverified write-off accounting conflict");
    expect(() => computeAccountingTransition(written, "settled", 60, "owner:x", { basis: "owner_write_off", micros: 60, evidenceDigest: "owner:x" }, 60)).toThrow("owner unverified write-off accounting conflict");
  });

  test("every other transition into owner_write_off is a conflict", () => {
    const observation = { basis: "owner_write_off" as const, micros: 60, evidenceDigest: "owner:x" };
    const metered: OperationAccounting = { schema: 1, basis: "metered_list_price", provisionalMicros: 40 };
    const billed: OperationAccounting = { schema: 1, basis: "provider_billed", priorMetered: null };
    const notSubmitted: OperationAccounting = { schema: 1, basis: "proven_not_submitted" };
    expect(() => computeAccountingTransition(metered, "settled", null, "meter", observation, 60)).toThrow();
    expect(() => computeAccountingTransition(billed, "settled", 40, "bill", observation, 60)).toThrow();
    expect(() => computeAccountingTransition(notSubmitted, "not_submitted", 0, "cancel", observation, 60)).toThrow();
  });
});

describe("hosted studio seams: budget owner acts", () => {
  const production: BudgetTarget = { kind: "production", productionId: "film" };
  const station: BudgetTarget = { kind: "station", productionId: "film", stationId: "shot-1" };

  test("clearBreach refuses a budget that is not breached, for every target", async () => {
    const s = await fixture({});
    await s.budget.createStationBudget("film", "shot-1", 100);
    for (const target of [production, station]) {
      const revision = await revisionOf(s.budget, target);
      await s.db.transaction(async (tx) => {
        await expect(s.budget.clearBreachInTransaction(tx, target, { revision, limitMicros: 1000 })).rejects.toThrow("not breached");
      });
    }
  });

  test("clearBreach refuses a moved revision and a limit below spent plus reserved, then clears on a valid change", async () => {
    const s = await fixture({});
    await markBreached(s, production, 900);
    const revision = await revisionOf(s.budget, production);
    await s.db.transaction(async (tx) => {
      await expect(s.budget.clearBreachInTransaction(tx, production, { revision: revision + 1, limitMicros: 1000 })).rejects.toThrow("revision moved");
    });
    await s.db.transaction(async (tx) => {
      await expect(s.budget.clearBreachInTransaction(tx, production, { revision, limitMicros: 800 })).rejects.toThrow("below spent plus reserved");
    });
    await s.db.transaction(async (tx) => {
      await s.budget.clearBreachInTransaction(tx, production, { revision, limitMicros: 1000 });
    });
    expect(await s.budget.getProductionBudget("film")).toEqual({ limitMicros: 1000, reservedMicros: 0, spentMicros: 900, breached: false, revision: revision + 1 });
  });

  test("setLimit refuses a limit below spent plus reserved and leaves breached unchanged", async () => {
    const s = await fixture({});
    await s.budget.createStationBudget("film", "shot-1", 100);
    await markBreached(s, station, 90);
    const before = await s.budget.getStationBudget("film", "shot-1");
    const revision = before?.revision ?? 0;
    await s.db.transaction(async (tx) => {
      await expect(s.budget.setLimitInTransaction(tx, station, { revision, limitMicros: 50 })).rejects.toThrow("below spent plus reserved");
    });
    expect(await s.budget.getStationBudget("film", "shot-1")).toEqual(before);
    await s.db.transaction(async (tx) => {
      await s.budget.setLimitInTransaction(tx, station, { revision, limitMicros: 200 });
    });
    const after = await s.budget.getStationBudget("film", "shot-1");
    expect(after?.limitMicros).toBe(200);
    expect(after?.breached).toBe(true);
  });
});

describe("hosted studio seams: owner write-off validity", () => {
  const accounting: OperationAccounting = { schema: 1, basis: "owner_write_off" };
  const settled = { state: "settled", maximumMicros: 60, actualMicros: 60, costEvidenceDigest: "owner:x", accounting };
  const mirror = { status: "settled" as const, actualMicros: 60, settlementEvidence: "owner:x", accounting };

  test("accepts a settled owner_write_off that mirrors its reservation at the maximum", () => {
    expect(() => validateAccountedOperation(settled, mirror)).not.toThrow();
  });

  test("refuses owner_write_off that is not settled", () => {
    expect(() => validateAccountedOperation({ ...settled, state: "unknown" }, undefined)).toThrow("requires settled operation state");
  });

  test("refuses owner_write_off whose actualMicros is not the reserved maximum", () => {
    expect(() => validateAccountedOperation({ ...settled, actualMicros: 59 }, undefined)).toThrow("equal to the reserved maximum");
  });

  test("refuses owner_write_off without an evidence digest", () => {
    expect(() => validateAccountedOperation({ ...settled, costEvidenceDigest: " " }, undefined)).toThrow("non-empty costEvidenceDigest");
  });

  test("refuses owner_write_off whose reservation does not mirror it", () => {
    expect(() => validateAccountedOperation(settled, { ...mirror, settlementEvidence: "other" })).toThrow("does not mirror owner_write_off operation");
  });
});

describe("hosted studio seams: studio Atlas routes", () => {
  for (const endpointId of ["atlas.image", "atlas.audio"] as const) {
    test(`a studio operation with provider atlasCloud, endpointId ${endpointId} polls its acknowledged prediction on transport ${endpointId}`, async () => {
      const model = endpointId === "atlas.image" ? "black-forest-labs/flux-3/text-to-image" : "elevenlabs/v3/text-to-speech";
      const s = await fixture({ provider: "atlasCloud", model, endpointId });
      const id = await acknowledged(s, "prediction_9");
      const url = "https://api.atlascloud.ai/api/v1/model/prediction/prediction_9";
      await poll(s, id, endpointId, url);
      await expect(poll(s, id, "atlas.video", url)).rejects.toThrow("binding conflict");
      await expect(poll(s, id, endpointId, "https://api.atlascloud.ai/api/v1/model/prediction/prediction_other")).rejects.toThrow("binding conflict");
      await expect(poll(s, id, endpointId, `${url}?q=search`)).rejects.toThrow("binding conflict");
    });
  }
  test("an Atlas model without a captured poll route is refused", async () => {
    const s = await fixture({ provider: "atlasCloud", model: "atlas/route-model", endpointId: "atlas.image" });
    const id = await acknowledged(s, "prediction_9");
    await expect(poll(s, id, "atlas.image", "https://api.atlascloud.ai/api/v1/model/prediction/prediction_9")).rejects.toThrow("binding conflict");
  });
});

describe("hosted studio seams: quote validation is not weakened", () => {
  const outbox: Partial<TrustedQuote> = {};
  const studio: Partial<TrustedQuote> = { provider: "oxen", model: "oxen-model/video", endpointId: "oxen.video" };
  const bad: Array<[string, Record<string, unknown>]> = [
    ["credentialRevision 0", { credentialRevision: 0 }],
    ["a non-integer maximum", { maximumMicros: 1.5 }],
    ["a non-positive maximum", { maximumMicros: 0 }],
    ["an invalid quoteKind", { quoteKind: "guess" }],
  ];
  for (const [origin, base] of [["an outbox operation (no endpointId)", outbox], ["a studio operation", studio]] as const) {
    for (const [label, change] of bad) {
      test(`refuses ${label} on ${origin} with invalid trusted quote`, async () => {
        const s = await fixture({ ...base, ...change } as Partial<TrustedQuote>);
        await expect(s.operations.beginOperation({ ...s.binding, ...beginRequest })).rejects.toThrow("invalid trusted quote");
      });
    }
  }
});
