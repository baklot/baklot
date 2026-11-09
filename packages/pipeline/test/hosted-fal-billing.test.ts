import { createHash } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { MemoryStateDatabase } from "../src/hosted/memory-state.ts";
import { BudgetRepository } from "../src/hosted/budget-state.ts";
import { ProductionRepository, hostedProductionPath, hostedActionPath, type Action, type Production } from "../src/hosted/production-state.ts";
import { emptyActionOperationIndex, hostedActionOperationIndexPath, OperationRepository, hostedOperationPath, operationTransportDigest, type ProviderOperation } from "../src/hosted/operation-state.ts";
import { reconcileHostedFalBilling, reconcileHostedFalBillingForAction, verifyFalBillingCostInTransaction } from "../src/hosted/fal-billing.ts";
const BASE_TIME = 1_794_000_000_000;

describe("Fal first-party billing reconciliation", () => {
 async function setup(options: { quoteMicros?: number; baseTime?: number } = {}) {
  const db = new MemoryStateDatabase();
  const accountId = "test-account", productionId = "film-1", actionId = "action-1";
  const baseTime = options.baseTime ?? BASE_TIME;
  const clock = () => baseTime;
  const maxQuote = options.quoteMicros ?? 50_000;
  const productions = new ProductionRepository(db, accountId, { maxClockSkewMs: 0, clock });
  await productions.create(productionId, null);
  const budgets = new BudgetRepository(db, accountId);
  await budgets.createAccountBudget(1_000_000);
  await budgets.createProductionBudget(productionId, 1_000_000);

  await productions.enqueue({
   productionId,
   expectedRevision: 0,
   nextStatus: "active",
   nextState: null,
   action: { id: actionId, kind: "generate", paid: false, payload: null },
  });

  await db.transaction(async tx => {
   const path = hostedActionOperationIndexPath(accountId, actionId);
   if (!await tx.get(path)) tx.create(path, emptyActionOperationIndex(productionId, actionId));
  });

  const operations = new OperationRepository(db, accountId, {
   maxClockSkewMs: 0,
   clock,
   authority: {
    quote: async () => ({
     provider: "fal.flux",
     model: "fal-ai/flux/schnell",
     credentialRevision: 1,
     requestDigest: "request-digest",
     quoteDigest: "quote-digest",
     maximumMicros: maxQuote,
     quoteKind: "estimate",
     quoteSource: "provider_estimate",
    }),
    dispatch: async () => { },
    cost: async () => { throw new Error("cost unverified"); },
   },
  });

  const lease = await productions.claim(productionId, actionId, 1, "worker", "claim", 100_000);
  if (!lease) throw new Error("claim failed");

  const { operation } = await operations.beginOperation({
   productionId,
   expectedRevision: 1,
   lease,
   logicalStepId: "board-study",
   inputBindingDigest: "binding-digest",
  });

  const permit = await operations.authorizeDispatch({
   productionId,
   expectedRevision: 1,
   lease,
   operationId: operation.id,
  });

  await operations.recordAcknowledgement(permit, "fal-req-12345", "ack-digest");
  await operations.recordResultPendingCost(permit, "sha256:1111111111111111111111111111111111111111111111111111111111111111");

  return { db, accountId, productionId, actionId, operationId: operation.id, budgets, baseTime };
 }

 test("retrieves billing event by request_id, calculates micro-USD with ceiling, and settles operation", async () => {
  const { db, accountId, operationId, baseTime } = await setup();
  const testNow = baseTime + 10_000;

  let requestedUrl = "";
  let authHeader = "";
  const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
   requestedUrl = String(input);
   authHeader = String(init?.headers && "Authorization" in (init.headers as Record<string, string>) ? (init.headers as Record<string, string>)["Authorization"] : "");
   return new Response(JSON.stringify({
    billing_events: [
     {
      request_id: "fal-req-12345",
      endpoint_id: "fal-ai/flux/schnell",
      timestamp: "2026-11-06T12:00:00Z",
      cost_estimate_nano_usd: 3_500_000,
      cost_total: 0.0035,
     },
    ],
   }), { status: 200 });
  };

  const result = await reconcileHostedFalBilling({
   db,
   accountId,
   operationId,
   resolveCredential: async () => "fake-fal-key",
   fetchImpl,
   clock: () => testNow,
  });

  expect(result.status).toBe("settled");
  if (result.status !== "settled") throw new Error("not settled");
  expect(result.actualMicros).toBe(3500);

  const parsed = new URL(requestedUrl);
  expect(parsed.origin).toBe("https://api.fal.ai");
  expect(parsed.pathname).toBe("/v1/models/billing-events");
  expect(parsed.searchParams.get("request_id")).toBe("fal-req-12345");
  const startIso = parsed.searchParams.get("start");
  const endIso = parsed.searchParams.get("end");
  expect(startIso).toBeDefined();
  expect(endIso).toBeDefined();
  const startMs = Date.parse(startIso!);
  const endMs = Date.parse(endIso!);
  expect(Number.isFinite(startMs)).toBe(true);
  expect(Number.isFinite(endMs)).toBe(true);
  expect(startMs).toBe(baseTime - 3_600_000);
  expect(endMs).toBe(testNow + 60_000);
  expect(startMs).toBeLessThanOrEqual(baseTime);
  expect(endMs).toBeGreaterThanOrEqual(baseTime);
  expect(authHeader).toBe("Key fake-fal-key");

  const settledOp = await db.get<ProviderOperation>(hostedOperationPath(accountId, operationId));
  expect(settledOp?.state).toBe("settled");
  expect(settledOp?.actualMicros).toBe(3500);
  expect(settledOp?.costEvidenceDigest).toBe(result.evidenceDigest);
  expect(settledOp?.accounting).toEqual({
   schema: 1,
   basis: "provider_billed",
   priorMetered: null,
  });
  // Idempotent retry returns settled immediately without network call
  let calls = 0;
  const noCallsFetch = async () => { calls++; return new Response("{}", { status: 200 }); };
  const retryResult = await reconcileHostedFalBilling({
   db,
   accountId,
   operationId,
   resolveCredential: async () => "fake-fal-key",
   fetchImpl: noCallsFetch,
   clock: () => testNow,
  });
  expect(retryResult.status).toBe("settled");
  expect(calls).toBe(0);
 });

 test("leaves operation pending when billing event has not been indexed yet", async () => {
  const { db, accountId, operationId, baseTime } = await setup();

  const fetchImpl = async (): Promise<Response> => {
   return new Response(JSON.stringify({ billing_events: [] }), { status: 200 });
  };

  const result = await reconcileHostedFalBilling({
   db,
   accountId,
   operationId,
   resolveCredential: async () => "fake-fal-key",
   fetchImpl,
   clock: () => baseTime + 10_000,
  });

  expect(result.status).toBe("pending");
  const op = await db.get<ProviderOperation>(hostedOperationPath(accountId, operationId));
  expect(op?.state).toBe("result_ready");
  expect(op?.actualMicros).toBeNull();
 });

 test("handles budget overrun correctly when actual cost exceeds reservation", async () => {
  const { db, accountId, productionId, operationId, budgets, baseTime } = await setup();

  const fetchImpl = async (): Promise<Response> => {
   return new Response(JSON.stringify({
    billing_events: [
     {
      request_id: "fal-req-12345",
      endpoint_id: "fal-ai/flux/schnell",
      cost_estimate_nano_usd: 60_000_000, // 60,000 micro-USD vs 50,000 reservation
      cost_total: 0.06,
     },
    ],
   }), { status: 200 });
  };

  const result = await reconcileHostedFalBilling({
   db,
   accountId,
   operationId,
   resolveCredential: async () => "fake-fal-key",
   fetchImpl,
   clock: () => baseTime + 10_000,
  });

  expect(result.status).toBe("settled");
  if (result.status !== "settled") throw new Error("not settled");
  expect(result.actualMicros).toBe(60_000);

  const accountBudget = await budgets.getAccountBudget();
  expect(accountBudget?.breached).toBe(true);
 });

 test("reconciles all operations for an action", async () => {
  const { db, accountId, productionId, actionId, baseTime } = await setup();

  const fetchImpl = async (): Promise<Response> => {
   return new Response(JSON.stringify({
    billing_events: [
     {
      request_id: "fal-req-12345",
      endpoint_id: "fal-ai/flux/schnell",
      cost_estimate_nano_usd: 4_000_000,
      cost_total: 0.004,
     },
    ],
   }), { status: 200 });
  };

  const results = await reconcileHostedFalBillingForAction({
   db,
   accountId,
   productionId,
   actionId,
   resolveCredential: async () => "fake-fal-key",
   fetchImpl,
   clock: () => baseTime + 10_000,
  });

  expect(results.length).toBe(1);
  expect(results[0]?.status).toBe("settled");
 });
 test("reconciles operation from metered_list_price to provider_billed with delta", async () => {
  const { db, accountId, operationId, budgets, baseTime } = await setup();

  // Settle as metered_list_price first (3000 micros)
  const op = await db.get<ProviderOperation>(hostedOperationPath(accountId, operationId));
  const ops = new OperationRepository(db, accountId, {
   maxClockSkewMs: 0,
   authority: {
    quote: async () => { throw new Error("no quote"); },
    dispatch: async () => { },
    cost: async (_tx, _o, d) => ({ basis: "metered_list_price", micros: 3000, evidenceDigest: d }),
   },
  });
  await ops.recordResultAndAccount({ operationId, nonce: op!.dispatchNonce! }, op!.resultDigest!, "sha256:metered-fal");

  expect((await budgets.getAccountBudget())?.spentMicros).toBe(3000);
  const meteredOp = await db.get<ProviderOperation>(hostedOperationPath(accountId, operationId));
  expect(meteredOp?.state).toBe("settled");
  expect(meteredOp?.actualMicros).toBeNull();
  expect(meteredOp?.accounting?.basis).toBe("metered_list_price");

  // Now reconcile with Fal billing event (3500 micros)
  const fetchImpl = async (): Promise<Response> => {
   return new Response(JSON.stringify({
    billing_events: [
     {
      request_id: "fal-req-12345",
      endpoint_id: "fal-ai/flux/schnell",
      cost_estimate_nano_usd: 3_500_000,
      cost_total: 0.0035,
     },
    ],
   }), { status: 200 });
  };

  const result = await reconcileHostedFalBilling({
   db,
   accountId,
   operationId,
   resolveCredential: async () => "fake-fal-key",
   fetchImpl,
   clock: () => baseTime + 10_000,
  });

  expect(result.status).toBe("settled");
  expect(result.actualMicros).toBe(3500);

  const billedOp = await db.get<ProviderOperation>(hostedOperationPath(accountId, operationId));
  expect(billedOp?.state).toBe("settled");
  expect(billedOp?.actualMicros).toBe(3500);
  expect(billedOp?.accounting).toEqual({
   schema: 1,
   basis: "provider_billed",
   priorMetered: { micros: 3000, evidenceDigest: "sha256:metered-fal" },
  });
  // Budget spent updated by delta: 3000 + (3500 - 3000) = 3500
  expect((await budgets.getAccountBudget())?.spentMicros).toBe(3500);
 });
 test("rejects contradictory cost_total and cost_estimate_nano_usd", async () => {
  const { db, accountId, operationId, baseTime } = await setup();

  const fetchImpl = async (): Promise<Response> => {
   return new Response(JSON.stringify({
    billing_events: [
     {
      request_id: "fal-req-12345",
      endpoint_id: "fal-ai/flux/schnell",
      cost_estimate_nano_usd: 3_500_000, // 3,500 micro-USD
      cost_total: 0.005, // 5,000 micro-USD (contradictory!)
     },
    ],
   }), { status: 200 });
  };

  const result = await reconcileHostedFalBilling({
   db,
   accountId,
   operationId,
   resolveCredential: async () => "fake-fal-key",
   fetchImpl,
   clock: () => baseTime + 10_000,
  });

  expect(result.status).toBe("held");
  if (result.status === "held") {
   expect(result.reason).toBe("fal_billing_cost_mismatch");
  }
 });

 test("preserves valid nano-only billed events", async () => {
  const { db, accountId, operationId, baseTime } = await setup();

  const fetchImpl = async (): Promise<Response> => {
   return new Response(JSON.stringify({
    billing_events: [
     {
      request_id: "fal-req-12345",
      endpoint_id: "fal-ai/flux/schnell",
      cost_estimate_nano_usd: 3_500_000, // only nano present
     },
    ],
   }), { status: 200 });
  };

  const result = await reconcileHostedFalBilling({
   db,
   accountId,
   operationId,
   resolveCredential: async () => "fake-fal-key",
   fetchImpl,
   clock: () => baseTime + 10_000,
  });

  expect(result.status).toBe("settled");
  if (result.status === "settled") {
   expect(result.actualMicros).toBe(3500);
  }
  const op = await db.get<ProviderOperation>(hostedOperationPath(accountId, operationId));
  expect(op?.state).toBe("settled");
  expect(op?.actualMicros).toBe(3500);
  expect(op?.accounting?.basis).toBe("provider_billed");
 });
 test("rejects subtle contradiction between cost_total and cost_estimate_nano_usd below 1 micro", async () => {
  const { db, accountId, operationId, baseTime } = await setup();

  const fetchImpl = async (): Promise<Response> => {
   return new Response(JSON.stringify({
    billing_events: [
     {
      request_id: "fal-req-12345",
      endpoint_id: "fal-ai/flux/schnell",
      cost_estimate_nano_usd: 1000, // 1,000 nano-USD = 0.000001 USD
      cost_total: 0.000002, // 2,000 nano-USD = 0.000002 USD
     },
    ],
   }), { status: 200 });
  };

  const result = await reconcileHostedFalBilling({
   db,
   accountId,
   operationId,
   resolveCredential: async () => "fake-fal-key",
   fetchImpl,
   clock: () => baseTime + 10_000,
  });

  expect(result.status).toBe("held");
  if (result.status === "held") {
   expect(result.reason).toBe("fal_billing_cost_mismatch");
  }
 });

 test("present invalid cost field holds without falling through to other field", async () => {
  const { db, accountId, operationId, baseTime } = await setup();

  // Valid nano paired with negative cost_total holds
  const fetchImpl1 = async (): Promise<Response> => {
   return new Response(JSON.stringify({
    billing_events: [
     {
      request_id: "fal-req-12345",
      endpoint_id: "fal-ai/flux/schnell",
      cost_estimate_nano_usd: 3_500_000,
      cost_total: -0.005,
     },
    ],
   }), { status: 200 });
  };

  const result1 = await reconcileHostedFalBilling({
   db,
   accountId,
   operationId,
   resolveCredential: async () => "fake-fal-key",
   fetchImpl: fetchImpl1,
   clock: () => baseTime + 10_000,
  });
  expect(result1.status).toBe("held");
  if (result1.status === "held") {
   expect(result1.reason).toBe("invalid_fal_billing_cost");
  }

  // Valid cost_total paired with negative nano holds
  const fetchImpl2 = async (): Promise<Response> => {
   return new Response(JSON.stringify({
    billing_events: [
     {
      request_id: "fal-req-12345",
      endpoint_id: "fal-ai/flux/schnell",
      cost_estimate_nano_usd: -500,
      cost_total: 0.0035,
     },
    ],
   }), { status: 200 });
  };

  const result2 = await reconcileHostedFalBilling({
   db,
   accountId,
   operationId,
   resolveCredential: async () => "fake-fal-key",
   fetchImpl: fetchImpl2,
   clock: () => baseTime + 10_000,
  });
  expect(result2.status).toBe("held");
  if (result2.status === "held") {
   expect(result2.reason).toBe("invalid_fal_billing_cost");
  }
 });

 test("queries bounded interval for operations older than 24h (>24h)", async () => {
  const { db, accountId, operationId, baseTime } = await setup();
  // Advance clock by 48 hours (>24h)
  const queryTime = baseTime + 48 * 3600 * 1000;

  let capturedUrl = "";
  const fetchImpl = async (input: RequestInfo | URL): Promise<Response> => {
   capturedUrl = String(input);
   return new Response(JSON.stringify({
    billing_events: [
     {
      request_id: "fal-req-12345",
      endpoint_id: "fal-ai/flux/schnell",
      cost_estimate_nano_usd: 3_500_000,
      cost_total: 0.0035,
     },
    ],
   }), { status: 200 });
  };

  const result = await reconcileHostedFalBilling({
   db,
   accountId,
   operationId,
   resolveCredential: async () => "fake-fal-key",
   fetchImpl,
   clock: () => queryTime,
  });

  expect(result.status).toBe("settled");
  const parsed = new URL(capturedUrl);
  // Start parameter must explicitly cover the >24h submission time
  expect(parsed.searchParams.get("start")).toBe(new Date(baseTime - 3_600_000).toISOString());
  expect(parsed.searchParams.get("request_id")).toBe("fal-req-12345");
 });

 test("queries historical window for operations older than 90d, retaining reservation when event is pending", async () => {
  const { db, accountId, operationId, budgets, baseTime } = await setup();
  // Advance clock by 95 days (>90d)
  const queryTime = baseTime + 95 * 24 * 3600 * 1000;

  let fetchCalled = false;
  let requestedUrl = "";
  const fetchImpl = async (input: RequestInfo | URL): Promise<Response> => {
   fetchCalled = true;
   requestedUrl = String(input);
   return new Response(JSON.stringify({ billing_events: [] }), { status: 200 });
  };

  const result = await reconcileHostedFalBilling({
   db,
   accountId,
   operationId,
   resolveCredential: async () => "fake-fal-key",
   fetchImpl,
   clock: () => queryTime,
  });

  expect(fetchCalled).toBe(true);
  expect(result.status).toBe("pending");
  if (result.status !== "pending") throw new Error("not pending");
  expect(result.reason).toBe("billing_event_pending");

  const parsed = new URL(requestedUrl);
  const startIso = parsed.searchParams.get("start");
  const endIso = parsed.searchParams.get("end");
  expect(startIso).toBeDefined();
  expect(endIso).toBeDefined();
  const startMs = Date.parse(startIso!);
  const endMs = Date.parse(endIso!);
  expect(startMs).toBe(baseTime - 3_600_000);
  expect(endMs - startMs).toBeLessThanOrEqual(90 * 24 * 60 * 60 * 1000);

  // Reservation remains held and operation stays in result_ready; never settles to zero
  const op = await db.get<ProviderOperation>(hostedOperationPath(accountId, operationId));
  expect(op?.state).toBe("result_ready");
  expect(op?.actualMicros).toBeNull();
  expect(op?.costEvidenceDigest).toBeNull();

  const accountBudget = await budgets.getAccountBudget();
  expect(accountBudget?.reservedMicros).toBe(50_000);
  expect(accountBudget?.spentMicros).toBe(0);
 });

 test("rejects operation with timestamp in the future, retaining reservation", async () => {
  const { db, accountId, operationId, budgets, baseTime } = await setup();
  // Attempt to reconcile with clock before operation creation
  const queryTime = baseTime - 60_000;

  let fetchCalled = false;
  const fetchImpl = async (): Promise<Response> => {
   fetchCalled = true;
   return new Response("{}", { status: 200 });
  };

  const result = await reconcileHostedFalBilling({
   db,
   accountId,
   operationId,
   resolveCredential: async () => "fake-fal-key",
   fetchImpl,
   clock: () => queryTime,
  });

  expect(result.status).toBe("held");
  if (result.status !== "held") throw new Error("not held");
  expect(result.reason).toBe("operation_timestamp_in_future");
  expect(fetchCalled).toBe(false);

  const op = await db.get<ProviderOperation>(hostedOperationPath(accountId, operationId));
  expect(op?.state).toBe("result_ready");
  expect(op?.actualMicros).toBeNull();

  const accountBudget = await budgets.getAccountBudget();
  expect(accountBudget?.reservedMicros).toBe(50_000);
 });

 test("paginates multiple pages when matching event is on a subsequent page", async () => {
  const { db, accountId, operationId, baseTime } = await setup();

  const urls: string[] = [];
  const fetchImpl = async (input: RequestInfo | URL): Promise<Response> => {
   const urlStr = String(input);
   urls.push(urlStr);
   const parsed = new URL(urlStr);
   const cursor = parsed.searchParams.get("cursor");

   if (!cursor) {
    return new Response(JSON.stringify({
     has_more: true,
     next_cursor: "page_2_cursor",
     billing_events: [
      {
       request_id: "other-req-999",
       endpoint_id: "fal-ai/flux/schnell",
       cost_estimate_nano_usd: 1_000_000,
      },
     ],
    }), { status: 200 });
   }

   return new Response(JSON.stringify({
    has_more: false,
    next_cursor: null,
    billing_events: [
     {
      request_id: "fal-req-12345",
      endpoint_id: "fal-ai/flux/schnell",
      cost_estimate_nano_usd: 5_000_000,
      cost_total: 0.005,
     },
    ],
   }), { status: 200 });
  };

  const result = await reconcileHostedFalBilling({
   db,
   accountId,
   operationId,
   resolveCredential: async () => "fake-fal-key",
   fetchImpl,
   clock: () => baseTime + 10_000,
  });

  expect(result.status).toBe("settled");
  if (result.status !== "settled") throw new Error("not settled");
  expect(result.actualMicros).toBe(5000);
  expect(urls.length).toBe(2);
  expect(new URL(urls[1]!).searchParams.get("cursor")).toBe("page_2_cursor");
 });

 describe("post-action v2 validation with expectedProductionId", () => {
  async function setupV2(options: {
   actionStatus?: string;
   missingMarker?: boolean;
   invalidAdmission?: boolean;
   tamperOrdinal?: boolean;
  } = {}) {
   const db = new MemoryStateDatabase();
   const accountId = "test-account";
   const productionId = `job_${"c".repeat(64)}`;
   const actionId = "action-1";
   const clock = () => BASE_TIME;

   const prodPath = hostedProductionPath(accountId, productionId);
   await db.transaction(async tx => {
    tx.create(prodPath, {
     id: productionId,
     revision: 1,
     status: "active",
     state: options.invalidAdmission
      ? { hostedAdmission: "outbox-v1", stateFormat: "inline-v1" }
      : { hostedAdmission: "outbox-v2", stateFormat: "immutable-pages-v1" },
     updatedAtMs: 1,
    });
    tx.create(hostedActionPath(accountId, actionId), {
     id: actionId,
     productionId,
     kind: "generate",
     paid: false,
     payloadRef: { format: "json-pages-v1", kind: "action-payload", digest: `sha256:${"f".repeat(64)}`, bytes: 1, pageCount: 1 },
     stateFormat: "immutable-pages-v1",
     fingerprint: "fingerprint",
     status: "running",
     epoch: 1,
     owner: "worker",
     claimId: "claim",
     expiresAtMs: clock() + 60_000,
     createdAtMs: 1,
     updatedAtMs: 1,
    });
    tx.create(hostedActionOperationIndexPath(accountId, actionId), emptyActionOperationIndex(productionId, actionId));
   });

   const markerId = createHash("sha256").update(JSON.stringify([accountId, productionId])).digest("hex");
   if (!options.missingMarker) {
    await db.transaction(async tx => {
     tx.set(`hostedNewProductions/${markerId}`, {
      accountId,
      productionId,
      stateFormat: "immutable-pages-v1",
      expiresAtMs: 0,
     });
    });
   }

   const budgets = new BudgetRepository(db, accountId);
   await budgets.createAccountBudget(1_000_000);
   await budgets.createProductionBudget(productionId, 1_000_000);

   const transport = {
    endpointId: "fal.flux",
    url: "https://queue.fal.run/fal-ai/flux/schnell",
    method: "POST",
    bodyDigest: createHash("sha256").update("").digest("hex"),
   };
   const transportDigest = operationTransportDigest(transport);

   const operations = new OperationRepository(db, accountId, {
    maxClockSkewMs: 0,
    clock,
    authority: {
     quote: async () => ({
      provider: "fal.flux",
      model: "fal-ai/flux/schnell",
      credentialRevision: 1,
      requestDigest: "request-digest",
      quoteDigest: "quote-digest",
      maximumMicros: 50_000,
      quoteKind: "estimate",
      quoteSource: "provider_estimate",
      transportDigest,
     }),
     dispatch: async () => { },
     cost: async () => { throw new Error("cost unverified"); },
    },
   });

   const lease = { productionId, actionId, revision: 1, owner: "worker", claimId: "claim", expiresAtMs: clock() + 60_000, epoch: 1 };

   const { operation } = await operations.beginOperation({
    productionId,
    expectedRevision: 1,
    lease,
    logicalStepId: "board-study",
    inputBindingDigest: "binding-digest",
   });

   const permit = await operations.authorizeDispatch({
    productionId,
    expectedRevision: 1,
    lease,
    operationId: operation.id,
   });

   await operations.consumeDispatch({
    permit,
    productionId,
    expectedRevision: 1,
    lease,
    transport,
   });

   await operations.recordAcknowledgement(permit, "fal-req-v2", "ack-digest");
   await operations.recordResultPendingCost(permit, "sha256:2222222222222222222222222222222222222222222222222222222222222222");

   await db.transaction(async tx => {
    const action = await tx.get<Action>(hostedActionPath(accountId, actionId));
    const op = options.tamperOrdinal ? await tx.get<ProviderOperation>(hostedOperationPath(accountId, operation.id)) : null;
    if (action) {
     tx.set(hostedActionPath(accountId, actionId), {
      ...action,
      status: options.actionStatus ?? "succeeded",
      owner: null,
      claimId: null,
      expiresAtMs: null,
     });
    }
    if (op) {
     tx.set(hostedOperationPath(accountId, operation.id), {
      ...op,
      indexOrdinal: 999,
     });
    }
   });

   return { db, accountId, productionId, actionId, operationId: operation.id, budgets };
  }

  test("settles an eligible result_ready Fal operation when all v2 checks pass", async () => {
   const { db, accountId, productionId, operationId } = await setupV2();
   const fetchImpl = async (): Promise<Response> =>
    new Response(JSON.stringify({
     billing_events: [
      {
       request_id: "fal-req-v2",
       endpoint_id: "fal-ai/flux/schnell",
       cost_estimate_nano_usd: 4_200_000,
       cost_total: 0.0042,
      },
     ],
    }), { status: 200 });

   const result = await reconcileHostedFalBilling({
    db,
    accountId,
    operationId,
    expectedProductionId: productionId,
    resolveCredential: async () => "fake-fal-key",
    fetchImpl,
    clock: () => BASE_TIME + 5000,
   });

   expect(result.status).toBe("settled");
   if (result.status !== "settled") throw new Error("not settled");
   expect(result.actualMicros).toBe(4200);

   const op = await db.get<ProviderOperation>(hostedOperationPath(accountId, operationId));
   expect(op?.state).toBe("settled");
   expect(op?.actualMicros).toBe(4200);

   // Second attempt is idempotent
   const secondResult = await reconcileHostedFalBilling({
    db,
    accountId,
    operationId,
    expectedProductionId: productionId,
    resolveCredential: async () => "fake-fal-key",
    fetchImpl,
    clock: () => BASE_TIME + 6000,
   });
   expect(secondResult.status).toBe("settled");
  });

  test("holds when marker is missing", async () => {
   const { db, accountId, productionId, operationId } = await setupV2({ missingMarker: true });
   const result = await reconcileHostedFalBilling({
    db,
    accountId,
    operationId,
    expectedProductionId: productionId,
    resolveCredential: async () => "fake-fal-key",
   });
   expect(result.status).toBe("held");
  });

  test("holds when production admission is not outbox-v2", async () => {
   const { db, accountId, productionId, operationId } = await setupV2({ invalidAdmission: true });
   const result = await reconcileHostedFalBilling({
    db,
    accountId,
    operationId,
    expectedProductionId: productionId,
    resolveCredential: async () => "fake-fal-key",
   });
   expect(result.status).toBe("held");
  });

  test("holds when parent action is not finished (still pending)", async () => {
   const { db, accountId, productionId, operationId } = await setupV2({ actionStatus: "pending" });
   const result = await reconcileHostedFalBilling({
    db,
    accountId,
    operationId,
    expectedProductionId: productionId,
    resolveCredential: async () => "fake-fal-key",
   });
   expect(result.status).toBe("held");
  });

  test("holds when operation ordinal does not match action-operation index member", async () => {
   const { db, accountId, productionId, operationId } = await setupV2({ tamperOrdinal: true });
   const result = await reconcileHostedFalBilling({
    db,
    accountId,
    operationId,
    expectedProductionId: productionId,
    resolveCredential: async () => "fake-fal-key",
   });
   expect(result.status).toBe("held");
  });

  test("settles historical operation submitted >90 days ago within <=90-day submission-anchored window without retention refusal", async () => {
   const submissionTime = BASE_TIME - (100 * 24 * 60 * 60 * 1000);
   const { db, accountId, productionId, operationId } = await setupV2();
   await db.transaction(async tx => {
    const op = await tx.get<ProviderOperation>(hostedOperationPath(accountId, operationId));
    if (op) {
     tx.set(hostedOperationPath(accountId, operationId), {
      ...op,
      createdAtMs: submissionTime,
     });
    }
   });

   let requestedUrl = "";
   const fetchImpl = async (input: RequestInfo | URL): Promise<Response> => {
    requestedUrl = String(input);
    return new Response(JSON.stringify({
     billing_events: [
      {
       request_id: "fal-req-v2",
       endpoint_id: "fal-ai/flux/schnell",
       cost_estimate_nano_usd: 1_500_000,
       cost_total: 0.0015,
      },
     ],
    }), { status: 200 });
   };

   const result = await reconcileHostedFalBilling({
    db,
    accountId,
    operationId,
    expectedProductionId: productionId,
    resolveCredential: async () => "fake-fal-key",
    fetchImpl,
    clock: () => BASE_TIME,
   });

   expect(result.status).toBe("settled");
   if (result.status !== "settled") throw new Error("not settled");
   expect(result.actualMicros).toBe(1500);

   const parsed = new URL(requestedUrl);
   const startIso = parsed.searchParams.get("start");
   const endIso = parsed.searchParams.get("end");
   expect(startIso).toBeDefined();
   expect(endIso).toBeDefined();
   const startMs = Date.parse(startIso!);
   const endMs = Date.parse(endIso!);
   expect(startMs).toBe(submissionTime - 3_600_000);
   expect(endMs - startMs).toBeLessThanOrEqual(90 * 24 * 60 * 60 * 1000);
   expect(endMs).toBeGreaterThan(submissionTime);
  });
 });
});
