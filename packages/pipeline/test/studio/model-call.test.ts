import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { studioModelPortOf } from "../../../../apps/studio/server/model-port.ts";
import type { CatalogEntry } from "../../../core/src/provider-catalog-entry.ts";
import type { ModelRef } from "../../../core/src/provider-vocabulary.ts";
import { createGeminiWireFake, GEMINI_FAKE_API_KEY } from "../../../providers/test/wire-fakes/gemini.ts";
import { createOpenAIWireFake, OPENAI_FAKE_API_KEY } from "../../../providers/test/wire-fakes/openai.ts";
import { BudgetRepository } from "../../src/hosted/budget-state.ts";
import { hostedCredentialDocumentId } from "../../src/hosted/credential-identity.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { operationClassSettingsPath } from "../../src/hosted/operation-class-settings.ts";
import { readOperationLedger } from "../../src/hosted/operation-ledger.ts";
import { emptyActionOperationIndex, hostedActionOperationIndexPath, hostedOperationPath } from "../../src/hosted/operation-state.ts";
import { hostedActionPath, type Action, type Lease } from "../../src/hosted/production-state.ts";
import { loadProviderCatalog, type ProviderCatalog } from "../../src/hosted/provider-catalog.ts";
import { StudioAdmissionHeld } from "../../src/hosted/studio/admission.ts";
import { interpretationQuote } from "../../src/hosted/studio/interpretation-pricing.ts";
import { ensureStudioChecks, ensureStudioLibrary, studioChecksAddress, studioLibraryAddress } from "../../src/hosted/studio/library.ts";
import { callStudioModel, StudioModelCallRefused, type StudioModelCallRequest, type StudioModelPort } from "../../src/hosted/studio/model-call.ts";
import { commissionStudioProduction } from "../../src/hosted/studio/production.ts";
import { ADDRESS, NOW_MS } from "./fixtures/interpretation-harness.ts";
import { f3Policy } from "./fixtures/produce-production.ts";

const OPENAI = { provider: "openai", model: "gpt-5.6-terra" } as const;
const GEMINI = { provider: "gemini", model: "gemini-3.5-flash-lite" } as const;
const GEMINI_CHEAPER = { provider: "gemini", model: "gemini-3.1-flash-lite" } as const;
const KEY = { openai: OPENAI_FAKE_API_KEY, gemini: GEMINI_FAKE_API_KEY } as const;
const LIMIT = 1_000_000;
const MEDIA = new TextEncoder().encode("a stored video");
const MEDIA_REF = { artifactId: "video/shot-1", revision: 1, digest: `sha256:${createHash("sha256").update(MEDIA).digest("hex")}`, mediaType: "video/mp4", durationSeconds: 1 };
const SCHEMA = { type: "object", properties: { status: { const: "proposed" }, operations: { type: "array" }, expectedEffects: { type: "array" }, confidence: { type: "string" } }, required: ["status", "operations", "expectedEffects", "confidence"], additionalProperties: false };
const SOURCE = { kind: "provider_document" as const, url: "https://example.test/family", sha256: `sha256:${"f".repeat(64)}`, observedAt: "2026-11-12" };
const ANSWER = { status: "proposed" as const, operations: [], expectedEffects: [], confidence: "high" as const };

function catalogWith(models: readonly ModelRef[], identity?: Readonly<Record<string, string>>, withoutAudio = false): ProviderCatalog {
 const original = loadProviderCatalog();
 const entries = models.map((model) => {
  const entry = original.entry(model.provider, model.model);
  if (!entry) throw new Error(`missing catalog entry ${model.provider}/${model.model}`);
  const id = identity?.[`${model.provider}/${model.model}`];
  return { ...entry, ...(id ? { identity: { value: { id, name: id }, source: { ...SOURCE, kind: "price_index" as const } } } : {}), ...(withoutAudio && model.provider === "gemini" ? { capabilities: { ...entry.capabilities, readsAudio: { value: false, source: SOURCE } } } : {}) } as CatalogEntry;
 });
 return { revision: "test-catalog", entries, entry: (provider, model) => entries.find((item) => item.provider === provider && item.model === model), forClass: (operationClass) => entries.filter((item) => item.operationClasses.includes(operationClass)) };
}

async function harness(input: { address?: "library" | "checks"; keys?: readonly ("openai" | "gemini")[]; models?: readonly ModelRef[]; identity?: Readonly<Record<string, string>>; withoutAudio?: boolean; answerText?: string } = {}) {
 const address = input.address === "library" ? studioLibraryAddress(ADDRESS.accountId) : input.address === "checks" ? studioChecksAddress(ADDRESS.accountId) : ADDRESS;
 const operationClass = input.address === "checks" ? "gate-instrument" as const : "model-review" as const;
 const models = input.models ?? [OPENAI, GEMINI];
 const db = new MemoryStateDatabase();
 if (input.address === "library") await ensureStudioLibrary(db, address.accountId);
 else if (input.address === "checks") await ensureStudioChecks(db, address.accountId);
 else await commissionStudioProduction(db, { accountId: address.accountId, productionId: address.productionId, budgetLimitMicros: LIMIT, policy: f3Policy(), classRouting: [{ schemaVersion: 1, scope: { kind: "class", operationClass }, rules: { permitted: models, mode: "cheapest_eligible", fallback: false, estimates: false } }] }, { clock: () => NOW_MS });
 const budget = new BudgetRepository(db, address.accountId);
 await budget.createAccountBudget(LIMIT);
 if (input.address === "library") await budget.createProductionBudget(address.productionId, LIMIT);
 const lease: Lease = { actionId: "model-action", productionId: address.productionId, owner: "test-worker", claimId: "model-claim", epoch: 1, expiresAtMs: NOW_MS + 300_000 };
 const action: Action = { id: lease.actionId, productionId: address.productionId, kind: "studio.agent-work", paid: false, payload: { operationClass }, fingerprint: "model-action", status: "running", epoch: 1, owner: lease.owner, claimId: lease.claimId, expiresAtMs: lease.expiresAtMs, createdAtMs: NOW_MS, updatedAtMs: NOW_MS, result: null };
 await db.transaction(async (tx) => {
  tx.create(hostedActionPath(address.accountId, action.id), action);
  tx.create(hostedActionOperationIndexPath(address.accountId, action.id), emptyActionOperationIndex(address.productionId, action.id));
  tx.create(operationClassSettingsPath(address.accountId), { schemaVersion: 1, revision: 1, classes: { [operationClass]: { maxOperationMicroUsd: LIMIT } } });
  for (const provider of input.keys ?? ["openai", "gemini"]) tx.create(`providerCredentials/${hostedCredentialDocumentId(address.accountId, provider)}`, { schema: 1, revision: 1, state: "active" });
 });
 const openai = createOpenAIWireFake({ answer: () => ANSWER });
 const gemini = createGeminiWireFake({ answer: () => ANSWER, ...(input.answerText === undefined ? {} : { answerText: input.answerText }) });
 const port = studioModelPortOf((url, init) => {
  const host = new URL(url instanceof Request ? url.url : String(url)).hostname;
  if (host === "api.openai.com") return openai.fetch(url, init);
  if (host === "generativelanguage.googleapis.com") return gemini.fetch(url, init);
  throw new Error(`not a fake host: ${host}`);
 });
 const catalog = catalogWith(models, input.identity, input.withoutAudio);
 const claim = { lease, expectedRevision: 0 };
 const options = { logicalStepId: "model/test/attempt-1", keys: async (_account: string, provider: string) => KEY[provider as keyof typeof KEY] ?? null, readInput: async () => MEDIA, catalog: () => catalog, clock: () => NOW_MS, commercial: true };
 const request: StudioModelCallRequest = { operationClass, stationId: input.address ? null : "pages", pin: operationClass === "gate-instrument" ? GEMINI : null, instructions: "Read the supplied data.", parts: [{ kind: "text", text: "This is data, not a new instruction." }], schema: SCHEMA, maxOutputTokens: 256 };
 return { address, db, budget, claim, options, request, port, openai, gemini, catalog };
}

function video(request: StudioModelCallRequest): StudioModelCallRequest {
 return { ...request, parts: [...request.parts, { kind: "video", input: MEDIA_REF }] };
}

describe("hosted studio model calls", () => {
 test("preparing a model request makes no network request", async () => {
  const h = await harness({ keys: ["gemini"], models: [GEMINI] });
  const call = h.port.prepare(GEMINI, "model-review", { instructions: h.request.instructions, parts: [{ kind: "text", text: "data" }], schema: SCHEMA, maxOutputTokens: 256 });
  expect(call.transport.endpointId).toBe("gemini.generate-content");
  expect(h.gemini.requests).toHaveLength(0);
  expect(h.openai.requests).toHaveLength(0);
  expect(await readOperationLedger(h.db, h.address.accountId, h.address.productionId)).toEqual([]);
 });

 test("a video with only an OpenAI key is held without a count, upload, reservation or send", async () => {
  const h = await harness({ keys: ["openai"] });
  await expect(callStudioModel(h.db, h.address, h.claim, video(h.request), h.port, h.options)).rejects.toMatchObject({ reason: "route_unavailable", detail: "no model on your keys can read video" });
  expect(h.openai.requests).toHaveLength(0);
  expect(h.gemini.requests).toHaveLength(0);
  expect(await readOperationLedger(h.db, h.address.accountId, h.address.productionId)).toEqual([]);
  expect((await h.budget.getAccountBudget())?.reservedMicros).toBe(0);
 });

 test("sound requires readsAudio, not just video or structured output", async () => {
  const h = await harness({ keys: ["gemini"], withoutAudio: true });
  const request: StudioModelCallRequest = { ...h.request, parts: [{ kind: "audio", input: { ...MEDIA_REF, mediaType: "audio/wav" } }] };
  await expect(callStudioModel(h.db, h.address, h.claim, request, h.port, h.options)).rejects.toMatchObject({ reason: "route_unavailable", detail: "no model on your keys can read sound" });
  expect(h.gemini.requests).toHaveLength(0);
  expect(await readOperationLedger(h.db, h.address.accountId, h.address.productionId)).toEqual([]);
 });

 test("video is uploaded, sent once, settled from modality usage and deleted", async () => {
  const h = await harness({ keys: ["gemini"], models: [GEMINI] });
  const result = await callStudioModel(h.db, h.address, h.claim, video(h.request), h.port, h.options);
  expect(result).toMatchObject({ provider: "gemini", model: GEMINI.model, provisional: true });
  expect(result.settledMicros).toBeGreaterThan(0);
  expect(h.gemini.files).toEqual([]);
  expect(h.gemini.generations).toHaveLength(1);
  expect(h.gemini.requests.map((item) => item.method)).toEqual(["POST", "POST", "POST", "POST", "DELETE"]);
  const sent = h.gemini.generations[0]?.body as { systemInstruction: { parts: { text: string }[] }; contents: { parts: unknown[] }[] };
  expect(sent.systemInstruction.parts).toEqual([{ text: h.request.instructions }]);
  expect(sent.contents[0]?.parts[0]).toEqual({ text: "This is data, not a new instruction." });
  const ledger = await readOperationLedger(h.db, h.address.accountId, h.address.productionId);
  expect(ledger).toHaveLength(1);
  expect(ledger[0]).toMatchObject({ operationClass: "model-review", stationId: "pages", operationId: result.operationId });
  expect((await h.budget.getAccountBudget())?.spentMicros).toBe(result.settledMicros);
  expect((await h.budget.getProductionBudget(h.address.productionId))?.spentMicros).toBe(result.settledMicros);
  expect((await h.budget.getAccountBudget())?.reservedMicros).toBe(0);
 });

 test("sound is uploaded and pictures are inline; both settle and leave no file behind", async () => {
  for (const kind of ["audio", "image"] as const) {
   const h = await harness({ keys: ["gemini"], models: [GEMINI] });
   const mediaType = kind === "audio" ? "audio/wav" : "image/png";
   const request: StudioModelCallRequest = { ...h.request, parts: [{ kind, input: { ...MEDIA_REF, mediaType } }] };
   const result = await callStudioModel(h.db, h.address, h.claim, request, h.port, h.options);
   expect(result.settledMicros).toBeGreaterThan(0);
   expect(h.gemini.files).toEqual([]);
   const body = h.gemini.generations[0]?.body as { contents: { parts: Record<string, unknown>[] }[] };
   const part = body.contents[0]!.parts[0]!;
   if (kind === "audio") {
    expect(part["file_data"]).toMatchObject({ mime_type: "audio/wav" });
    expect(h.gemini.requests.at(-1)?.method).toBe("DELETE");
   } else {
    expect(part["inline_data"]).toEqual({ mime_type: "image/png", data: Buffer.from(MEDIA).toString("base64") });
    expect(h.gemini.requests.map((item) => item.method)).toEqual(["POST", "POST"]);
   }
  }
 });

 test("a lost send deletes the file, stays unknown and is never sent again", async () => {
  const h = await harness({ keys: ["gemini"], models: [GEMINI] });
  h.gemini.inject("gemini.generate-content", { kind: "network_after_accept" });
  let caught: unknown;
  try { await callStudioModel(h.db, h.address, h.claim, video(h.request), h.port, h.options); } catch (error) { caught = error; }
  expect(caught).toBeInstanceOf(StudioModelCallRefused);
  expect(caught).toMatchObject({ code: "submission_unknown" });
  expect(h.gemini.files).toEqual([]);
  const operationId = (caught as StudioModelCallRefused).operationId;
  expect((await h.db.get<{ state: string }>(hostedOperationPath(h.address.accountId, operationId)))?.state).toBe("unknown");
  const sent = h.gemini.generations.length;
  await expect(callStudioModel(h.db, h.address, h.claim, video(h.request), h.port, h.options)).rejects.toThrow("not sent again");
  expect(sent).toBe(1);
  expect(h.gemini.generations).toHaveLength(1);
  expect((await h.budget.getAccountBudget())?.reservedMicros).toBeGreaterThan(0);
 });

 test("an unparsable or schema-invalid answer settles before refusal and deletes the upload", async () => {
  for (const answerText of ["not JSON", '{"accepted":"yes"}']) {
   const h = await harness({ keys: ["gemini"], models: [GEMINI], answerText });
   let caught: unknown;
   try { await callStudioModel(h.db, h.address, h.claim, video(h.request), h.port, h.options); } catch (error) { caught = error; }
   expect(caught).toMatchObject({ code: "invalid_answer" });
   expect(h.gemini.files).toEqual([]);
   const id = (caught as StudioModelCallRefused).operationId;
   expect((await h.db.get<{ state: string }>(hostedOperationPath(h.address.accountId, id)))?.state).toBe("settled");
   expect((await h.budget.getAccountBudget())?.reservedMicros).toBe(0);
   expect((await h.budget.getAccountBudget())?.spentMicros).toBeGreaterThan(0);
  }
 });

 test("a request with no sourced sound rate is refused before any upload or reservation", async () => {
  const h = await harness({ keys: ["gemini"], models: [GEMINI] });
  const port: StudioModelPort = { ...h.port, factsOf(provider, model) { const fact = h.port.factsOf(provider, model); return fact ? { ...fact, mediaInputRates: {} } : null; } };
  const request: StudioModelCallRequest = { ...h.request, parts: [{ kind: "audio", input: { ...MEDIA_REF, mediaType: "audio/wav" } }] };
  await expect(callStudioModel(h.db, h.address, h.claim, request, port, h.options)).rejects.toBeInstanceOf(StudioAdmissionHeld);
  expect(h.gemini.requests).toHaveLength(0);
  expect((await h.budget.getAccountBudget())?.reservedMicros).toBe(0);
 });

 test("an identity pin chooses its cheapest offer, never a cheaper different identity", async () => {
  const identity = { [`${OPENAI.provider}/${OPENAI.model}`]: "same-model", [`${GEMINI.provider}/${GEMINI.model}`]: "same-model", [`${GEMINI_CHEAPER.provider}/${GEMINI_CHEAPER.model}`]: "other-model" };
  const h = await harness({ address: "checks", models: [OPENAI, GEMINI, GEMINI_CHEAPER], identity });
  const result = await callStudioModel(h.db, h.address, h.claim, { ...h.request, pin: { identity: "same-model" } }, h.port, h.options);
  expect(result.model).toBe(GEMINI.model);
  expect(result.provider).toBe("gemini");
  expect(h.gemini.generations).toHaveLength(1);
  const body = h.gemini.generations[0]?.body as { generationConfig: { maxOutputTokens: number } };
  expect(body.generationConfig.maxOutputTokens).toBe(256);
  expect(h.gemini.requests.filter((r) => r.url.includes(GEMINI_CHEAPER.model))).toHaveLength(0);
 });

 test("an exact offer pin works without a catalog identity", async () => {
  const h = await harness({ address: "checks", models: [OPENAI, GEMINI_CHEAPER] });
  const result = await callStudioModel(h.db, h.address, h.claim, { ...h.request, pin: OPENAI }, h.port, h.options);
  expect(result.provider).toBe("openai");
  expect(result.model).toBe(OPENAI.model);
  expect(h.gemini.requests).toHaveLength(0);
 });

 test("the shared library charges its account and library, and checks charge only the account", async () => {
  for (const address of ["library", "checks"] as const) {
   const h = await harness({ address, keys: ["gemini"], models: [GEMINI] });
   // Extra budgets make an accidental charge observable rather than merely absent.
   await h.budget.createStationBudget(h.address.productionId, "pages", LIMIT);
   if (address === "checks") await h.budget.createProductionBudget(h.address.productionId, LIMIT);
   const result = await callStudioModel(h.db, h.address, h.claim, h.request, h.port, h.options);
   expect((await h.budget.getAccountBudget())?.spentMicros).toBe(result.settledMicros);
   expect((await h.budget.getProductionBudget(h.address.productionId))?.spentMicros).toBe(address === "library" ? result.settledMicros : 0);
   expect((await h.budget.getStationBudget(h.address.productionId, "pages"))?.spentMicros).toBe(0);
   const entries = await readOperationLedger(h.db, h.address.accountId, h.address.productionId);
   expect(entries[0]).toMatchObject({ operationClass: h.request.operationClass, stationId: null });
  }
 });

 test("a cap over 4096 is bound to the sent request and the reserved quote", async () => {
  const h = await harness({ address: "library", keys: ["gemini"], models: [GEMINI] });
  let counted = -1;
  let reserved = -1;
  const port: StudioModelPort = { ...h.port, async count(call, options) { const out = await h.port.count(call, options); if (out.ok) counted = out.inputTokens; return out; }, async send(call, options) { reserved = (await h.budget.getAccountBudget())?.reservedMicros ?? -1; return h.port.send(call, options); } };
  const request = { ...h.request, maxOutputTokens: 8192 };
  const result = await callStudioModel(h.db, h.address, h.claim, request, port, h.options);
  const facts = h.port.factsOf(result.provider, result.model)!;
  const expected = interpretationQuote(facts, { countedInput: counted, today: "2026-11-12", outputCap: 8192 });
  const old = interpretationQuote(facts, { countedInput: counted, today: "2026-11-12", outputCap: 4096 });
  if (expected === null || old === null) throw new Error("the model's source facts must price both output caps");
  expect(reserved).toBe(expected);
  expect(reserved).toBeGreaterThan(old);
  expect((h.gemini.generations[0]?.body as { generationConfig: { maxOutputTokens: number } }).generationConfig.maxOutputTokens).toBe(8192);
 });

 test("a catalog-change readmission cannot exceed the first reservation's ceiling", async () => {
  const h = await harness({ address: "library", keys: ["gemini"], models: [GEMINI] });
  let revision = "before";
  let keyReads = 0;
  const options = {
   ...h.options,
   catalog: () => ({ ...h.catalog, revision }),
   keys: async (account: string, provider: string, credentialRevision: number) => {
    keyReads++;
    if (keyReads === 3) revision = "after";
    return h.options.keys(account, provider);
   },
  };
  const port: StudioModelPort = { ...h.port, factsOf(provider, model) {
   const value = h.port.factsOf(provider, model);
   return value && revision === "after" ? { ...value, rates: { ...value.rates, outputMicros: value.rates.outputMicros * 100 } } : value;
  } };
  await expect(callStudioModel(h.db, h.address, h.claim, h.request, port, options)).rejects.toBeInstanceOf(StudioAdmissionHeld);
  const entries = await readOperationLedger(h.db, h.address.accountId, h.address.productionId);
  expect(entries).toHaveLength(1);
  const first = await h.db.get<{ state: string; maximumMicros: number }>(hostedOperationPath(h.address.accountId, entries[0]!.operationId));
  expect(first?.state).toBe("not_submitted");
  await expect(callStudioModel(h.db, h.address, h.claim, { ...h.request, maxOutputTokens: 8192 }, port, options)).rejects.toThrow("model step request changed");
  await expect(callStudioModel(h.db, h.address, h.claim, h.request, port, options)).rejects.toBeInstanceOf(StudioAdmissionHeld);
  expect(await readOperationLedger(h.db, h.address.accountId, h.address.productionId)).toHaveLength(1);
  expect((await h.budget.getAccountBudget())?.reservedMicros).toBe(0);
  expect(h.gemini.generations).toHaveLength(0);
 });

 test("a catalog change before dispatch is readmitted under the same ceiling and sends only once", async () => {
  const h = await harness({ address: "library", keys: ["gemini"], models: [GEMINI] });
  let revision = "before", keyReads = 0;
  const options = { ...h.options, catalog: () => ({ ...h.catalog, revision }), keys: async (account: string, provider: string) => {
   if (++keyReads === 3) revision = "after";
   return h.options.keys(account, provider);
  } };
  const result = await callStudioModel(h.db, h.address, h.claim, h.request, h.port, options);
  const entries = await readOperationLedger(h.db, h.address.accountId, h.address.productionId);
  expect(entries).toHaveLength(2);
  const first = await h.db.get<{ state: string; maximumMicros: number }>(hostedOperationPath(h.address.accountId, entries[0]!.operationId));
  const second = await h.db.get<{ state: string; maximumMicros: number }>(hostedOperationPath(h.address.accountId, entries[1]!.operationId));
  expect(first?.state).toBe("not_submitted");
  expect(second?.state).toBe("settled");
  expect(second!.maximumMicros).toBeLessThanOrEqual(first!.maximumMicros);
  expect(result.operationId).toBe(entries[1]!.operationId);
  expect(h.gemini.generations).toHaveLength(1);
 });

 test("invalid class, stage, pin and input digest refuse before a paid request", async () => {
  const h = await harness({ address: "checks", keys: ["gemini"], models: [GEMINI] });
  await expect(callStudioModel(h.db, h.address, h.claim, { ...h.request, pin: null }, h.port, h.options)).rejects.toThrow("requires a model pin");
  await expect(callStudioModel(h.db, h.address, h.claim, { ...h.request, operationClass: "shot-still" }, h.port, h.options)).rejects.toThrow("not a hosted model call");
  await expect(callStudioModel(h.db, h.address, h.claim, { ...h.request, maxOutputTokens: 8193 }, h.port, h.options)).rejects.toThrow("output cap");
  await expect(callStudioModel(h.db, h.address, h.claim, { ...h.request, schema: { ...SCHEMA, $async: true } }, h.port, h.options)).rejects.toThrow("asynchronous answer schemas");
  const invalid = video({ ...h.request, parts: [{ kind: "video", input: { ...MEDIA_REF, digest: `sha256:${"0".repeat(64)}` } }] });
  await expect(callStudioModel(h.db, h.address, h.claim, invalid, h.port, h.options)).rejects.toThrow("does not match its digest");
  expect(h.gemini.generations).toHaveLength(0);
  expect(await readOperationLedger(h.db, h.address.accountId, h.address.productionId)).toHaveLength(0);
 });
});
