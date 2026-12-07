import { fixedAgentReadiness } from "./fixtures/readiness-port.ts";
import { expect, test } from "bun:test";
import { BudgetRepository, productionBudgetPath, reservationPath, stationBudgetPath, type Budget, type Reservation } from "../../src/hosted/budget-state.ts";
import { hostedCredentialDocumentId } from "../../src/hosted/credential-identity.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { emptyActionOperationIndex, hostedActionOperationIndexPath, hostedOperationId, hostedOperationPath, OperationRepository } from "../../src/hosted/operation-state.ts";
import { operationClassSettingsPath } from "../../src/hosted/operation-class-settings.ts";
import { loadProviderCatalog } from "../../src/hosted/provider-catalog.ts";
import { hostedActionPath, type Action, type Lease } from "../../src/hosted/production-state.ts";
import { TariffRepository } from "../../src/hosted/tariff-state.ts";
import { admitStudioRequest, createStudioOperationAuthority, loadStudioAdmissionFacts, selectionDraftOver, StudioAdmissionHeld } from "../../src/hosted/studio/admission.ts";
import { studioArtifactFence } from "../../src/hosted/studio/artifact-store.ts";
import type { StudioMediaRequest } from "../../src/hosted/studio/contract.ts";
import { commissionStudioProduction } from "../../src/hosted/studio/production.ts";
import { studioRequestShape } from "../../src/hosted/studio/request-shape.ts";
import { studioClassCeiling } from "../../src/hosted/studio/spend.ts";
import { createStudioElevenLabsTransport } from "../../../cli/src/studio/elevenlabs-transport.ts";
import { createStudioQuoteSource } from "../../../cli/src/studio/quote-source.ts";
import { f1Policy, F1_PRODUCTION_ID } from "./fixtures/synthetic-production.ts";
import { MemoryArtifacts } from "./fixtures/produce-flow.ts";
import { fundBudget } from "./funding.ts";

const accountId = "ceiling-admission";
const productionId = F1_PRODUCTION_ID;
const address = { accountId, productionId };
const now = Date.UTC(2026, 10, 16, 12);
const clock = () => now;
const model = "eleven_v3";
const cap = 300_000;
const existing = 500_000;

test("real admissions stay below the cap-based ceiling for narration longer than the reference job", async () => {
 const db = new MemoryStateDatabase();
 const budget = new BudgetRepository(db, accountId);
 await commissionStudioProduction(db, { accountId, productionId, budgetLimitMicros: 1_000_000, policy: f1Policy() }, { clock });
 const spendBudgetId = await fundBudget(db, address, "owner-voice-price");
 await budget.createStationBudget(productionId, "voice", 1_000_000);
 const base = loadProviderCatalog();
 const template = base.entries[0]!;
 const entry = {
  ...template, provider: "elevenLabs", model, operationClasses: ["final-voice" as const],
  quoteRate: { value: { amountMicroUsd: 100_000, unit: "per_1k_characters" as const, tier: "synthetic" }, source: { kind: "measurement" as const, observedAt: "2026-01-01T00:00:00Z", title: "Synthetic test rate" } },
 };
 const catalog = { revision: base.revision, entries: [entry], entry: (provider: string, name: string) => provider === entry.provider && name === entry.model ? entry : undefined, forClass: (operationClass: string) => entry.operationClasses.some((item) => item === operationClass) ? [entry] : [] };
 await db.transaction(async (tx) => {
  tx.set(operationClassSettingsPath(accountId), { schemaVersion: 1, revision: 1, classes: { "final-voice": { maxOperationMicroUsd: cap } } });
  tx.set(`providerCredentials/${hostedCredentialDocumentId(accountId, "elevenLabs")}`, { schema: 1, revision: 1, state: "active" });
 });
 await db.transaction(async (tx) => { await budget.reserveInTransaction(tx, productionId, "other-work", existing, { stationId: "voice", optional: true }); });
 const runtime = { db, clock, leaseMs: 60_000, maxClockSkewMs: 0, isProven: () => false, agentReadiness: fixedAgentReadiness(), interpreter: null, catalog: [entry] };
 const items = [{ stageId: "voice" as const, operationClass: "final-voice" as const, quantity: 2, attempts: 1 }];
 const ceiling = await studioClassCeiling(runtime, address, items);
 expect(ceiling).toEqual({ kind: "priced", maximumMicros: 600_000, withinLimits: false });
 const priceChanged = { ...entry, listPrice: { unknown: true as const } };
 expect(await studioClassCeiling({ ...runtime, catalog: [priceChanged] }, address, items)).toEqual(ceiling);
 if (ceiling.kind !== "priced") throw new Error("expected a ceiling");
 let networkCalls = 0;
 const denyNetwork = () => { networkCalls++; throw new Error("network forbidden"); };
 const guardedFetch: typeof fetch = Object.assign(async () => denyNetwork(), { preconnect: denyNetwork });
 const transport = createStudioElevenLabsTransport({ fetch: guardedFetch });
 const quotes = createStudioQuoteSource({ db, accountId, store: new MemoryArtifacts(), tariffs: new TariffRepository(db, accountId, {}, clock), credentials: { forOperation: async () => null, forRead: async () => null }, clock, catalog: () => catalog });
 const candidate = { provider: "elevenLabs", model };
 const leases: Lease[] = [];
 await db.transaction(async (tx) => {
  for (let n = 0; n < 3; n++) {
   const actionId = `voice-action-${n}`;
   const lease: Lease = { actionId, productionId, owner: "worker", claimId: `claim-${n}`, epoch: 1, expiresAtMs: now + 60_000 };
   const action: Action = { id: actionId, productionId, kind: "studio.media", paid: false, payload: { operationClass: "final-voice" }, fingerprint: actionId, status: "running", epoch: 1, owner: lease.owner, claimId: lease.claimId, expiresAtMs: lease.expiresAtMs, createdAtMs: now, updatedAtMs: now, result: null, spendBudgetId };
   tx.create(hostedActionPath(accountId, actionId), action);
   tx.create(hostedActionOperationIndexPath(accountId, actionId), emptyActionOperationIndex(productionId, actionId));
   leases.push(lease);
  }
 });
 const fence = { artifacts: await studioArtifactFence(db, address), reviewSequence: null };
 async function prepare(n: number, characters: number) {
  const lease = leases[n]!;
  const logicalStepId = `voice-step-${n}`;
  const facts = await loadStudioAdmissionFacts(db, address, "final-voice", clock, catalog, "voice");
  const record = { schemaVersion: 1 as const, scope: { kind: "class" as const, operationClass: "final-voice" as const }, rules: { permitted: [candidate], mode: "cheapest_eligible" as const, fallback: false, estimates: false } };
  const plan = selectionDraftOver({ accountId, operationClass: "final-voice", facts, requirements: { generatorProhibited: false, capabilities: [], limits: {}, commercialUse: true }, routing: () => ({ classRecord: { record, revision: 1, digest: "routing" }, shotRecord: null }) });
  const request: StudioMediaRequest = { schemaVersion: 1, operationClass: "final-voice", provider: candidate.provider, model: candidate.model, kind: "speech", text: "a".repeat(characters), voice: { provider: "elevenLabs", id: "JBFqnCBsd6RMkjVDRZzb" }, languageCode: null, settings: null };
  return admitStudioRequest({
   db, address, actionId: lease.actionId, operationClass: "final-voice", payload: { logicalStepId }, facts, plan, fence, logicalStepId, expectedOrdinal: 0, clock, lease,
   requestShape: studioRequestShape, requestFor: () => request, prepare: (input, operationId) => transport.prepare(input, { operationId, publishInput: async () => { throw new Error("speech publishes no input"); } }),
   quote: ({ candidate: offer, request: input, prepared, authorize }) => quotes.quote({ accountId, productionId, actionId: lease.actionId, candidate: offer, operationClass: "final-voice", request: input, prepared, authorize }),
  });
 }
 let overCap: unknown;
 try { await prepare(2, 4_000); } catch (error) { overCap = error; }
 expect(overCap).toBeInstanceOf(StudioAdmissionHeld);
 expect((overCap as StudioAdmissionHeld).reason).toBe("spend_refused");
 expect(await db.get(hostedOperationPath(accountId, hostedOperationId(productionId, "voice-step-2", 0)))).toBeNull();
 const maxima: number[] = [];
 for (const [n, characters] of [3_000, 2_000].entries()) {
  const prepared = await prepare(n, characters);
  expect(prepared.quote.maximumMicros).toBe(Math.ceil(entry.quoteRate.value.amountMicroUsd * characters / 1000));
  expect(prepared.quote.maximumMicros).toBeGreaterThan(entry.quoteRate.value.amountMicroUsd);
  const authority = createStudioOperationAuthority({ db, accountId, transport, quotes, clock, catalog: () => catalog, context: async () => { throw new Error("unexpected shot preparation"); } });
  const operations = new OperationRepository(db, accountId, { clock, maxClockSkewMs: 0, authority: { ...authority, prepare: async () => prepared } });
  const begun = await operations.beginOperation({ productionId, expectedRevision: 0, lease: leases[n]!, logicalStepId: `voice-step-${n}`, inputBindingDigest: prepared.requestDigest });
  const reservation = await db.get<Reservation>(reservationPath(accountId, begun.operation.id));
  expect(reservation?.maximumMicros).toBe(prepared.quote.maximumMicros);
  expect(begun.operation.maximumMicros).toBe(prepared.quote.maximumMicros);
  maxima.push(begun.operation.maximumMicros);
 }
 const total = maxima.reduce((sum, value) => sum + value, 0);
 expect(total).toBeLessThanOrEqual(ceiling.maximumMicros);
 for (const path of [productionBudgetPath(accountId, productionId), stationBudgetPath(accountId, productionId, "voice")]) {
  const aggregate = await db.get<Budget>(path);
  expect(aggregate?.reservedMicros).toBe(existing + total);
  expect((aggregate?.spentMicros ?? 0) + (aggregate?.reservedMicros ?? 0) - existing).toBeLessThanOrEqual(ceiling.maximumMicros);
 }
 expect(networkCalls).toBe(0);
});
