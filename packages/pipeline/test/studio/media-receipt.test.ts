import { describe, expect, test } from "bun:test";
import { defaultClassRoutingRecords } from "../../../core/src/default-class-routing.ts";
import { MODEL_CAPABILITIES, type CatalogEntry, type Fact } from "../../../core/src/provider-catalog-entry.ts";
import { OPERATION_CLASSES } from "../../../core/src/operation-classes.ts";
import type { CreativeStation } from "../../../core/src/studio/common.ts";
import { BudgetRepository } from "../../src/hosted/budget-state.ts";
import { hostedCredentialDocumentId } from "../../src/hosted/credential-identity.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { operationClassSettingsPath } from "../../src/hosted/operation-class-settings.ts";
import { operationInputDigest } from "../../src/hosted/operation-state.ts";
import { hostedActionPath, type Json, type StateDatabase, type StateTransaction } from "../../src/hosted/production-state.ts";
import type { ProviderCatalog } from "../../src/hosted/provider-catalog.ts";
import type { StudioMediaTransport, StudioQuoteSource } from "../../src/hosted/studio/contract.ts";
import { advanceStudioMediaJob, readStudioMediaJob, type StudioMediaRuntime } from "../../src/hosted/studio/media-jobs.ts";
import { enqueueFundedMediaJob as enqueueStudioMediaJob } from "./funding.ts";
import { commissionStudioProduction } from "../../src/hosted/studio/production.ts";
import { studioSynchronousReceiptPath, type StudioSynchronousReceiptRecord } from "../../src/hosted/studio/settlement.ts";
import { MemoryArtifacts } from "./fixtures/produce-flow.ts";
import { F3_ACCOUNT_ID, F3_PRODUCTION_ID, f3Policy, f3Release } from "./fixtures/produce-production.ts";

const ACCOUNT = F3_ACCOUNT_ID;
const ADDRESS = { accountId: ACCOUNT, productionId: F3_PRODUCTION_ID };
const NOW = Date.UTC(2026, 10, 16);
const unknown = { unknown: true } as const;
const fact = <T>(value: T): Fact<T> => ({ value, source: { kind: "measurement", observedAt: "2026-11-16T00:00:00Z" } });

describe("synchronous media receipts", () => {
 test("the response header is persisted before the media action finishes", async () => {
  const inner = new MemoryStateDatabase();
  const events: string[] = [];
  let actionPath = "";
  const db: StateDatabase = {
   get: (path) => inner.get(path),
   listActions: (account, production) => inner.listActions(account, production),
   transaction: (body) => inner.transaction((tx) => {
    const observed: StateTransaction = {
     get: (path) => tx.get(path),
     create: (path, value) => { if (path.includes("/studioSynchronousReceipts/")) events.push("receipt"); tx.create(path, value); },
     set: (path, value) => { if (path === actionPath && typeof value === "object" && value !== null && "status" in value && value.status === "succeeded") events.push("finished"); tx.set(path, value); },
     delete: (path) => tx.delete(path),
    };
    return body(observed);
   }),
  };
  const entry: CatalogEntry = {
   schemaVersion: 1, provider: "elevenLabs", model: "test-voice", name: "Voice", identity: unknown,
   quoteRate: fact({ unit: "per_1k_characters" as const, amountMicroUsd: 1000, tier: "test" }), operationClasses: ["final-voice"],
   capabilities: Object.fromEntries(MODEL_CAPABILITIES.map((name) => [name, fact(true)])) as CatalogEntry["capabilities"],
   limits: { durationSeconds: unknown, aspectRatios: unknown, resolutions: unknown, inputBytes: unknown, promptChars: unknown }, outputHosts: unknown,
   rate: { requestsPerMinute: unknown, concurrentJobs: unknown }, region: unknown, licence: { commercialUse: fact("allowed" as const) }, deprecation: unknown, listPrice: unknown, revision: `sha256:${"1".repeat(64)}`,
  };
  const catalog: ProviderCatalog = { revision: `sha256:${"2".repeat(64)}`, entries: [entry], entry: (provider, model) => provider === entry.provider && model === entry.model ? entry : undefined, forClass: (kind) => entry.operationClasses.includes(kind) ? [entry] : [] };
  const routing = defaultClassRoutingRecords({ productionId: ADDRESS.productionId, catalog: [entry] }).records;
  await commissionStudioProduction(db, { ...ADDRESS, budgetLimitMicros: 100_000, policy: f3Policy(), classRouting: routing }, { clock: () => NOW });
  const budgets = new BudgetRepository(db, ACCOUNT);
  await db.transaction(async (tx) => {
   tx.create(operationClassSettingsPath(ACCOUNT), { schemaVersion: 1, revision: 1, classes: { "final-voice": { maxOperationMicroUsd: 1000 } } });
   tx.create(`providerCredentials/${hostedCredentialDocumentId(ACCOUNT, "elevenLabs")}`, { schema: 1, revision: 1, state: "active" });
  });
  const transport: StudioMediaTransport = {
   async prepare(request) { return { operationClass: request.operationClass, transport: { endpointId: "elevenlabs.tts", url: "https://vendor.test.invalid/speech", method: "POST", bodyDigest: operationInputDigest(request as unknown as Json) }, handle: request }; },
   async send() { return { providerJobId: null, result: { bytes: new TextEncoder().encode("voice"), mediaType: "audio/mpeg" }, receipt: { httpStatus: 200, headers: { "character-cost": "17" } } }; },
  };
  const quotes: StudioQuoteSource = { async quote({ candidate }) { return { ...candidate, accountId: ACCOUNT, ref: "fact", maximumMicroUsd: 100, source: "provider_facts", current: true }; } };
  const store = new MemoryArtifacts();
  const runtime: StudioMediaRuntime = { release: f3Release(), transport, quotes, artifacts: store, credentials: { forOperation: async () => "key", forRead: async () => "key" }, pricing: { trustedTariffKeys: {}, quoteMaxAgeMs: null }, catalog: () => catalog, maxClockSkewMs: 0, workerId: "worker", leaseMs: 1000, clock: () => NOW, measuredDuration: async () => null, downloadMedia: async () => { throw new Error("unused"); } };
  const definition = OPERATION_CLASSES["final-voice"].owningStation;
  const stationId: CreativeStation = definition.kind === "fixed" ? definition.station as CreativeStation : "sources";
  const job = await enqueueStudioMediaJob(db, ADDRESS, { operationClass: "final-voice", unit: { kind: "test", id: "one" }, stationId, scope: null, draft: { kind: "speech", text: "A line", voice: { provider: "elevenLabs", id: "voice" }, languageCode: null, settings: null }, technique: null, pin: null, attempt: 1, result: { artifactId: "voice-take/output/1", type: "voice-take", summary: "A voice", inputs: [] } }, { clock: () => NOW });
  actionPath = hostedActionPath(ACCOUNT, job.actionId);
  expect((await advanceStudioMediaJob(db, ADDRESS, job.actionId, runtime)).kind).toBe("finished");
  const view = await readStudioMediaJob(db, ADDRESS, job.actionId);
  expect(view.operationId).not.toBeNull();
  const receipt = await db.get<StudioSynchronousReceiptRecord>(studioSynchronousReceiptPath(ACCOUNT, view.operationId!));
  expect(receipt?.headers).toEqual({ "character-cost": "17" });
  expect(events).toEqual(["receipt", "finished"]);
 });
});
