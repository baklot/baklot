import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { studioModelPortOf } from "../../../../apps/studio/server/model-port.ts";
import type { CatalogEntry } from "../../../core/src/provider-catalog-entry.ts";
import { MemoryGcsStorageDriver } from "../../../core/src/gcs-driver.ts";
import type { ReviewMediaRecord, ReviewMediaState } from "../../../core/src/studio/review-media.ts";
import type { ModelRef } from "../../../core/src/provider-vocabulary.ts";
import { withHostedExecution, withHostedSpendAuthority, type FetchImpl } from "../../../core/src/spend-authority.ts";
import { bindLoopbackFetch } from "../../../core/test/loopback-fetch.ts";
import { createGeminiWireFake, GEMINI_FAKE_API_KEY } from "../../../providers/test/wire-fakes/gemini.ts";
import { createOpenAIWireFake, OPENAI_FAKE_API_KEY } from "../../../providers/test/wire-fakes/openai.ts";
import { hostedArtifactProductionGrantPath } from "../../src/hosted/artifact-grants.ts";
import { BudgetRepository, productionBudgetPath, reservationPath, type Budget, type Reservation } from "../../src/hosted/budget-state.ts";
import { hostedCredentialDocumentId } from "../../src/hosted/credential-identity.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { operationClassSettingsPath } from "../../src/hosted/operation-class-settings.ts";
import { readOperationLedger } from "../../src/hosted/operation-ledger.ts";
import { emptyActionOperationIndex, hostedActionOperationIndexPath, hostedOperationId, hostedOperationPath, operationInputDigest, operationTransportDigest, OperationRepository, type ActionOperationIndex, type OperationAuthority, type OperationTransport, type ProviderOperation } from "../../src/hosted/operation-state.ts";
import { hostedAccountKey, hostedActionPath, hostedProductionPath, type Action, type Json, type Lease, type Production, type StateDatabase, type StateTransaction } from "../../src/hosted/production-state.ts";
import { loadProviderCatalog, type ProviderCatalog } from "../../src/hosted/provider-catalog.ts";
import { publishJsonValue } from "../../src/hosted/state-values.ts";
import { StudioAdmissionHeld } from "../../src/hosted/studio/admission.ts";
import { assertStudioLease } from "../../src/hosted/studio/controller-core.ts";
import { interpretationQuote } from "../../src/hosted/studio/interpretation-pricing.ts";
import { ensureStudioChecks, ensureStudioLibrary, studioChecksAddress, studioLibraryAddress } from "../../src/hosted/studio/library.ts";
import { callStudioModel, StudioModelCallRefused, type StudioModelCallRequest, type StudioModelInput, type StudioModelPart, type StudioModelPort, type StudioReviewRenditionRef } from "../../src/hosted/studio/model-call.ts";
import { createStudioMediaStore } from "../../src/hosted/studio/media-store.ts";
import { studioDigest } from "../../src/hosted/studio/contract.ts";
import { readStudioSettlementHold } from "../../src/hosted/studio/settlement.ts";
import { personAccountAuthority, prepareOwnerAct, recordOwnerAct } from "../../src/hosted/studio/owner-acts.ts";
import { commissionStudioProduction } from "../../src/hosted/studio/production.ts";
import { STUDIO_RESUME_HOLD_FORMAT, studioResumeHoldPath } from "../../src/hosted/studio/resume-hold.ts";
import { studioSendPermitsBlockArchive } from "../../src/hosted/studio/send-permit.ts";
import { prepareStudioConsentFence, StudioConsentHeld } from "../../src/hosted/studio/audio/consent-fence.ts";
import { ADDRESS, NOW_MS, storedText } from "./fixtures/interpretation-harness.ts";
import { studioActJournalPath } from "../../src/hosted/studio/act-journal-store.ts";
import { newStudioCallBudget, studioCallBudgetId, studioShotInstrumentStep } from "../../src/hosted/studio/call-budget.ts";
import { studioArtifactPointerPath, studioArtifactRevisionPath } from "../../src/hosted/studio/contract.ts";
import { STUDIO_GATE_ACTION_FORMAT, STUDIO_GATE_ACTION_KIND } from "../../src/hosted/studio/kind.ts";
import { STUDIO_SHOT_ACCEPTANCE_FORMAT, studioShotAcceptanceDigest, studioShotAcceptancePath, studioShotAcceptanceReadFencePath, studioShotAcceptanceSchema } from "../../src/hosted/studio/shot-acceptance.ts";
import { f3Policy } from "./fixtures/produce-production.ts";

const OPENAI = { provider: "openai", model: "gpt-5.4-mini-2026-03-17" } as const;
const GEMINI = { provider: "gemini", model: "gemini-3.5-flash-lite" } as const;
const GEMINI_CHEAPER = { provider: "gemini", model: "gemini-3.1-flash-lite" } as const;
const KEY = { openai: OPENAI_FAKE_API_KEY, gemini: GEMINI_FAKE_API_KEY, atlasCloud: "fake-atlas-key", oxen: "fake-oxen-key" } as const;
const LIMIT = 1_000_000;
const MEDIA = new TextEncoder().encode("a stored video");
const MEDIA_REF = { artifactId: "video/shot-1", revision: 1, digest: `sha256:${createHash("sha256").update(MEDIA).digest("hex")}`, mediaType: "video/mp4", durationSeconds: 1 };
const SCHEMA = { type: "object", properties: { status: { const: "proposed" }, operations: { type: "array" }, expectedEffects: { type: "array" }, confidence: { type: "string" } }, required: ["status", "operations", "expectedEffects", "confidence"], additionalProperties: false };
const SOURCE = { kind: "provider_document" as const, url: "https://example.test/family", sha256: `sha256:${"f".repeat(64)}`, observedAt: "2026-11-12" };
const ANSWER = { status: "proposed" as const, operations: [], expectedEffects: [], confidence: "high" as const };
const reviewDirs: string[] = [];
afterEach(async () => {
 await Promise.all(reviewDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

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

async function harness(input: { address?: "library" | "checks"; sharedAddress?: boolean; keys?: readonly ("openai" | "gemini" | "atlasCloud" | "oxen")[]; models?: readonly ModelRef[]; identity?: Readonly<Record<string, string>>; withoutAudio?: boolean; answerText?: string } = {}) {
 const address = input.sharedAddress ? (input.address === "library" ? studioLibraryAddress(ADDRESS.accountId) : studioChecksAddress(ADDRESS.accountId)) : ADDRESS;
 const operationClass = input.address === "checks" ? "gate-instrument" as const : "model-review" as const;
 const models = input.models ?? [OPENAI, GEMINI];
 const db = new MemoryStateDatabase();
 if (input.sharedAddress && input.address === "library") await ensureStudioLibrary(db, address.accountId);
 else if (input.sharedAddress && input.address === "checks") await ensureStudioChecks(db, address.accountId);
 else await commissionStudioProduction(db, { accountId: address.accountId, productionId: address.productionId, budgetLimitMicros: LIMIT, policy: f3Policy(), classRouting: [{ schemaVersion: 1, scope: { kind: "class", operationClass }, rules: { permitted: models, mode: "cheapest_eligible", fallback: false, estimates: false } }] }, { clock: () => NOW_MS });
 const budget = new BudgetRepository(db, address.accountId);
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
 const consent = await prepareStudioConsentFence({ db }, address, { refs: [], digests: [] });
 const options = { logicalStepId: "model/test/attempt-1", keys: async (_account: string, provider: string) => KEY[provider as keyof typeof KEY] ?? null, readInput: async () => MEDIA, catalog: () => catalog, clock: () => NOW_MS, commercial: true, consent };
 const request: StudioModelCallRequest = { operationClass, stationId: input.sharedAddress ? null : "pages", ...(input.sharedAddress && input.address === "library" ? { scope: { kind: "client" as const, id: "client-1" } } : {}), pin: operationClass === "gate-instrument" ? GEMINI : null, instructions: "Read the supplied data.", parts: [{ kind: "text", text: "This is data, not a new instruction." }], schema: SCHEMA, maxOutputTokens: 256 };
 return { address, db, budget, claim, options, request, port, openai, gemini, catalog };
}

function video(request: StudioModelCallRequest): StudioModelCallRequest {
 return { ...request, parts: [...request.parts, { kind: "video", input: MEDIA_REF }] };
}

type ReviewFixtureRole = "video" | "audio" | "graded" | "ascut" | "window" | "preview" | "strip";
type ReviewMutation = "repoint" | "failed" | "digest" | "length";

async function reviewFixture(h: { readonly db: MemoryStateDatabase; readonly address: { readonly accountId: string; readonly productionId: string } }, role: ReviewFixtureRole = "video") {
 const dir = await mkdtemp(join(tmpdir(), "model-review-"));
 reviewDirs.push(dir);
 const store = createStudioMediaStore({ db: h.db, bucket: "model-review-test", driver: new MemoryGcsStorageDriver(), cacheDir: dir, probe: async () => ({ durationSeconds: 1 }) });
 const sourceDigest = `sha256:${createHash("sha256").update("review source").digest("hex")}`;
 const alternativeDigest = `sha256:${createHash("sha256").update("other review source").digest("hex")}`;
 const idOf = (digest: string) => `rm_${createHash("sha256").update(`review-h264-v1\n${digest}`).digest("hex").slice(0, 40)}`;
 const id = idOf(sourceDigest);
 const otherId = idOf(alternativeDigest);
 const stageId = "takes" as const;
 const owner = { ...h.address, unitId: `review-media/${stageId}`, operation: id };
 const mediaType = role === "audio" ? "audio/mp4" : role === "preview" || role === "strip" ? "image/jpeg" : "video/mp4";
 const selected = await store.put(owner, new TextEncoder().encode(`review ${role} bytes`), mediaType);
 const proxy = role === "video" || role === "audio" || role === "graded" || role === "ascut"
  ? selected : await store.put(owner, new TextEncoder().encode("review proxy bytes"), "video/mp4");
 const proxyKey = role === "graded" ? "GRADED" as const : role === "ascut" ? "AS_CUT" as const : "DEFAULT_MEDIA" as const;
 const rendition: StudioReviewRenditionRef["rendition"] = role === "window" ? { role: "window", at: 10 }
  : role === "preview" || role === "strip" ? { role } : { role: "proxy", key: proxyKey };
 const ref: StudioReviewRenditionRef = { reviewMediaId: id, stageId, version: 1, rendition, digest: selected.digest, mediaType: selected.mediaType, bytes: selected.bytes };
 const kind = role === "audio" ? "audio" as const : role === "preview" || role === "strip" ? "image" as const : "video" as const;
 const record: ReviewMediaRecord = { schemaVersion: 1, id, productionId: h.address.productionId, stageId, version: 1, sourceDigest, profile: "review-h264-v1", requestedAt: new Date(NOW_MS).toISOString(), requestedBy: null };
 const state: ReviewMediaState = {
  schemaVersion: 1, state: "finished", attempt: 1, runner: null, leaseUntil: null, updatedAt: new Date(NOW_MS).toISOString(), failure: null,
  outputs: {
   rate: 30, frames: 30, timeline: { digest: proxy.digest, bytes: proxy.bytes },
   proxies: [{ key: proxyKey, digest: proxy.digest, bytes: proxy.bytes, mediaType: proxy.mediaType, frames: 30, width: proxy.mediaType === "audio/mp4" ? null : 320, height: proxy.mediaType === "audio/mp4" ? null : 180, audio: true, keyframeInterval: proxy.mediaType === "audio/mp4" ? null : 15, bFrames: 0, moovFirst: true }],
   windows: role === "window" ? [{ at: 10, before: "before", after: "after", label: "window", start: 0, duration: 20, digest: selected.digest, bytes: selected.bytes }] : [],
   tool: { name: "ffmpeg", version: "fixture" },
   preview: role === "preview" ? { digest: selected.digest, bytes: selected.bytes, mediaType: "image/jpeg", width: 320, height: 180 } : null,
   strip: role === "strip" ? { digest: selected.digest, bytes: selected.bytes, mediaType: "image/jpeg", width: 320, height: 180, frames: [0, 10, 20] } : null,
  },
 };
 const root = hostedProductionPath(h.address.accountId, h.address.productionId);
 const statePath = `${root}/reviewMedia/${id}/state/current`;
 const indexPath = `${root}/reviewMediaIndex/${stageId}/versions/${String(1).padStart(20, "0")}`;
 await h.db.transaction(async (tx) => {
  tx.create(`${root}/reviewMedia/${id}`, record);
  tx.create(statePath, state);
  tx.create(`${root}/reviewMedia/${otherId}`, { ...record, id: otherId, sourceDigest: alternativeDigest });
  tx.create(`${root}/reviewMedia/${otherId}/state/current`, state);
  tx.create(indexPath, { schemaVersion: 1, id });
 });
 const readInput = async (address: { readonly accountId: string; readonly productionId: string }, _claim: unknown, input: StudioModelInput): Promise<Uint8Array> => {
  if (!("reviewMediaId" in input)) return MEDIA;
  const value = await store.readRange(address, input.digest, { start: 0, end: input.bytes - 1 });
  if (value === null) throw new Error("rendition is not granted to this production");
  return value;
 };
 const mutate = async (change: ReviewMutation): Promise<void> => {
  await h.db.transaction(async (tx) => {
   if (change === "repoint") { tx.set(indexPath, { schemaVersion: 1, id: otherId }); return; }
   if (change === "failed") {
    tx.set(statePath, { ...state, state: "failed", outputs: null, failure: { code: "worker_unavailable", detail: "fixture failure" } });
    return;
   }
   const outputs = state.outputs!;
   const modify = <T extends { readonly digest: string; readonly bytes: number }>(file: T): T => ({ ...file, ...(change === "digest" ? { digest: `sha256:${"0".repeat(64)}` } : { bytes: file.bytes + 1 }) });
   const changed = rendition.role === "proxy"
    ? { ...outputs, proxies: outputs.proxies.map((item) => item.key === rendition.key ? modify(item) : item) }
    : rendition.role === "window" ? { ...outputs, windows: outputs.windows.map((item) => item.at === rendition.at ? modify(item) : item) }
     : rendition.role === "preview" ? { ...outputs, preview: outputs.preview === null ? null : modify(outputs.preview) }
      : { ...outputs, strip: outputs.strip === null ? null : modify(outputs.strip) };
   tx.set(statePath, { ...state, outputs: changed });
  });
 };
 return { ref, kind, store, readInput, mutate, state, statePath, indexPath };
}

function withUsage(port: StudioModelPort, kind: "missing" | "unrateable" | "unsafe" | "escaped" | "null" | "array" | "bad_json" | "not_object"): StudioModelPort {
 return {
  ...port, async send(call, options) {
   const outcome = await port.send(call, options);
   if (!outcome.ok) return outcome;
   if (kind === "bad_json" || kind === "not_object") return { ...outcome, receipt: new TextEncoder().encode(kind === "bad_json" ? "not JSON" : "[]") };
   const root = JSON.parse(new TextDecoder().decode(outcome.receipt)) as Record<string, unknown>;
   const field = call.transport.endpointId === "openai.responses" ? "usage" : "usageMetadata";
   if (kind === "missing") delete root[field];
   else if (kind === "unsafe") root[field] = { unrecognized: `nested ${options.apiKey}` };
   else if (kind === "escaped") root[field] = { nested: options.apiKey.split("").map((char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`).join("") };
   else if (kind === "null") root[field] = null;
   else if (kind === "array") root[field] = [1, { nested: "unexpected" }];
   else root[field] = { promptTokenCount: 42, unsupportedCharge: { units: 17, currency: "USD" } };
   return { ...outcome, receipt: new TextEncoder().encode(JSON.stringify(root)) };
  }
 };
}

function withNumericUsage(port: StudioModelPort, literal: string): StudioModelPort {
 return {
  ...port, async send(call, options) {
   const outcome = await port.send(call, options);
   if (!outcome.ok) return outcome;
   const root = JSON.parse(new TextDecoder().decode(outcome.receipt)) as Record<string, unknown>;
   const field = call.transport.endpointId === "openai.responses" ? "usage" : "usageMetadata";
   root[field] = "usage-numeric-sentinel";
   const raw = JSON.stringify(root).replace('"usage-numeric-sentinel"', `{"unpriced":${literal}}`);
   return { ...outcome, receipt: new TextEncoder().encode(raw) };
  }
 };
}

function withEscapedCredential(port: StudioModelPort, location: "id" | "usage" | "answer"): StudioModelPort {
 return {
  ...port, async send(call, options) {
   const outcome = await port.send(call, options);
   if (!outcome.ok) return outcome;
   const root = JSON.parse(new TextDecoder().decode(outcome.receipt)) as Record<string, unknown>;
   const sentinel = "injected-secret-sentinel";
   const openai = call.transport.endpointId === "openai.responses";
   if (location === "id") root[openai ? "id" : "responseId"] = sentinel;
   if (location === "usage") root[openai ? "usage" : "usageMetadata"] = { nested: sentinel };
   if (location === "answer") {
    if (openai) root["output"] = [{ type: "message", content: [{ type: "output_text", text: sentinel }] }];
    else root["candidates"] = [{ content: { role: "model", parts: [{ text: sentinel }] }, finishReason: "STOP" }];
   }
   const escaped = [...options.apiKey].map((char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`).join("");
   const raw = JSON.stringify(root).replace(JSON.stringify(sentinel), `"${escaped}"`);
   return {
    ...outcome,
    ...(location === "id" ? { providerResponseId: options.apiKey } : {}),
    ...(location === "answer" ? { answer: options.apiKey } : {}),
    receipt: new TextEncoder().encode(raw),
   };
  }
 };
}

async function failedModelCall(h: Awaited<ReturnType<typeof harness>>, port: StudioModelPort): Promise<string> {
 let error: unknown;
 try { await callStudioModel(h.db, h.address, h.claim, h.request, port, h.options); } catch (caught) { error = caught; }
 expect(error).toBeInstanceOf(StudioModelCallRefused);
 expect(error).toMatchObject({ code: "cost_unknown" });
 return (error as StudioModelCallRefused).operationId;
}

/** Recreates an operation left by a dead worker through the real reservation repository. */
async function seedOrphan(h: { db: StateDatabase; address: { accountId: string; productionId: string }; claim: { lease: Lease; expectedRevision: number }; request: StudioModelCallRequest }, state: "reserved" | "unconsumed" | "consumed", maximumMicros = 20_000): Promise<ProviderOperation> {
 const transport: OperationTransport = { endpointId: "gemini.generate-content", url: `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI.model}:generateContent`, method: "POST", bodyDigest: "0".repeat(64) };
 const binding = operationInputDigest({ provider: GEMINI.provider, model: GEMINI.model, request: h.request } as unknown as Json);
 const authority: OperationAuthority = {
  quote: async () => ({ operationClass: h.request.operationClass, provider: GEMINI.provider, model: GEMINI.model, credentialRevision: 1, requestDigest: binding, quoteDigest: "test-quote", maximumMicros, transportDigest: operationTransportDigest(transport), endpointId: transport.endpointId, quoteSource: "provider_facts" }),
  dispatch: async () => { },
  cost: async () => { throw new Error("not used"); },
 };
 const repo = new OperationRepository(h.db, h.address.accountId, { clock: () => NOW_MS, maxClockSkewMs: 0, authority });
 const begun = await repo.beginOperation({ productionId: h.address.productionId, expectedRevision: h.claim.expectedRevision, lease: h.claim.lease, logicalStepId: "model/test/attempt-1", inputBindingDigest: binding });
 if (state !== "reserved") {
  const permit = await repo.authorizeDispatch({ operationId: begun.operation.id, productionId: h.address.productionId, expectedRevision: h.claim.expectedRevision, lease: h.claim.lease });
  if (state === "consumed") await repo.consumeDispatch({ permit, productionId: h.address.productionId, expectedRevision: h.claim.expectedRevision, lease: h.claim.lease, transport });
 }
 return begun.operation;
}

async function reclaim(h: { db: StateDatabase; address: { accountId: string }; claim: { lease: Lease; expectedRevision: number } }, expiresAtMs = h.claim.lease.expiresAtMs) {
 const lease = { ...h.claim.lease, owner: "replacement-worker", claimId: "replacement-claim", epoch: 2, expiresAtMs };
 await h.db.transaction(async (tx) => {
  const path = hostedActionPath(h.address.accountId, lease.actionId);
  const action = await tx.get<Action>(path);
  if (!action) throw new Error("missing action");
  tx.set(path, { ...action, owner: lease.owner, claimId: lease.claimId, epoch: lease.epoch, expiresAtMs });
 });
 return { lease, expectedRevision: h.claim.expectedRevision };
}

async function bumpRevision(h: { db: StateDatabase; address: { accountId: string; productionId: string } }): Promise<void> {
 await h.db.transaction(async (tx) => {
  const path = hostedProductionPath(h.address.accountId, h.address.productionId);
  const production = await tx.get<Production>(path);
  if (!production) throw new Error("missing production");
  tx.set(path, { ...production, revision: production.revision + 1 });
 });
}

async function firstOperation(h: { db: StateDatabase; address: { accountId: string; productionId: string } }): Promise<ProviderOperation> {
 const entries = await readOperationLedger(h.db, h.address.accountId, h.address.productionId);
 if (!entries[0]) throw new Error("missing operation ledger entry");
 const operation = await h.db.get<ProviderOperation>(hostedOperationPath(h.address.accountId, entries[0].operationId));
 if (!operation) throw new Error("missing operation");
 return operation;
}

describe("hosted studio model calls", () => {
 test("a wire clearance cannot authorize a different prepared transport", async () => {
  const h = await harness({ keys: ["gemini"], models: [GEMINI] });
  let refusal = "";
  const port: StudioModelPort = {
   ...h.port,
   async send(_call, options) {
    const other = h.port.prepare(GEMINI, h.request.operationClass, {
     instructions: "A different request.", parts: [{ kind: "text", text: "Different material." }],
     schema: h.request.schema, maxOutputTokens: h.request.maxOutputTokens,
    });
    try { return await h.port.send(other, options); }
    catch (error) { refusal = error instanceof Error ? error.message : String(error); throw error; }
   },
  };
  await expect(callStudioModel(h.db, h.address, h.claim, h.request, port, h.options)).rejects.toMatchObject({ code: "submission_unknown" });
  expect(refusal).toBe("recording consent wire clearance unavailable");
  expect(h.gemini.generations).toHaveLength(0);
 });

 type WireGrant = Parameters<StudioModelPort["send"]>[1]["consent"];
 const badBindings: readonly [string, (grant: WireGrant) => WireGrant][] = [
  ["account", (grant) => ({ ...grant, address: { ...grant.address, accountId: "foreign-account" } })],
  ["production", (grant) => ({ ...grant, address: { ...grant.address, productionId: "foreign-production" } })],
  ["operation", (grant) => ({ ...grant, operationId: "foreign-operation" })],
  ["nonce", (grant) => ({ ...grant, nonce: "foreign-nonce" })],
  ["transport digest", (grant) => ({ ...grant, transportDigest: "foreign-transport" })],
 ];
 for (const [field, alter] of badBindings) test(`the wire grant rejects a different ${field}`, async () => {
  const h = await harness({ keys: ["gemini"], models: [GEMINI] });
  let refusal = "";
  const port: StudioModelPort = {
   ...h.port,
   async send(call, options) {
    try { return await h.port.send(call, { ...options, consent: alter(options.consent) }); }
    catch (error) { refusal = error instanceof Error ? error.message : String(error); throw error; }
   },
  };
  await expect(callStudioModel(h.db, h.address, h.claim, h.request, port, h.options)).rejects.toMatchObject({ code: "submission_unknown" });
  expect(refusal).toBe("recording consent wire clearance unavailable");
  expect(h.gemini.generations).toHaveLength(0);
 });

 for (const delivered of [false, true]) test(`a wire grant cannot be reused after ${delivered ? "a completed send" : "a failure before send"}`, async () => {
  const h = await harness({ keys: ["gemini"], models: [GEMINI] });
  const saved: { value?: { call: Parameters<StudioModelPort["send"]>[0]; options: Parameters<StudioModelPort["send"]>[1] } } = {};
  const port: StudioModelPort = {
   ...h.port,
   async send(call, options) {
    saved.value = { call, options };
    if (!delivered) throw new Error("transport never started");
    return h.port.send(call, options);
   },
  };
  if (delivered) await callStudioModel(h.db, h.address, h.claim, h.request, port, h.options);
  else await expect(callStudioModel(h.db, h.address, h.claim, h.request, port, h.options)).rejects.toMatchObject({ code: "submission_unknown" });
  if (!saved.value) throw new Error("wire grant was not received");
  const { call, options } = saved.value;
  await expect(withHostedExecution(() => withHostedSpendAuthority(async () => { }, () => h.port.send(call, options))))
   .rejects.toThrow("recording consent wire clearance unavailable");
  expect(h.gemini.generations).toHaveLength(delivered ? 1 : 0);
 });

 test("a rolled-back wire-mint transaction releases its reservation and a retry gets a new operation", async () => {
  const h = await harness({ keys: ["gemini"], models: [GEMINI] });
  let rolledBack = false;
  const db: StateDatabase = {
   get: h.db.get.bind(h.db), listActions: h.db.listActions.bind(h.db),
   async transaction<T>(body: (tx: StateTransaction) => Promise<T>): Promise<T> {
    return h.db.transaction(async (tx) => {
     let consuming = false;
     const result = await body({
      get: tx.get.bind(tx), create: tx.create.bind(tx), delete: tx.delete.bind(tx),
      set(path, value) {
       if (typeof value === "object" && value !== null && "state" in value && value.state === "dispatching"
        && "dispatchConsumed" in value && value.dispatchConsumed === true) consuming = true;
       tx.set(path, value);
      },
     });
     if (consuming && !rolledBack) { rolledBack = true; throw new Error("dispatch transaction rolled back"); }
     return result;
    });
   },
  };
  await expect(callStudioModel(db, h.address, h.claim, h.request, h.port, h.options)).rejects.toThrow("dispatch transaction rolled back");
  expect(rolledBack).toBe(true);
  const first = await firstOperation(h);
  expect(first.state).toBe("not_submitted");
  expect((await h.db.get<Budget>(productionBudgetPath(h.address.accountId, h.address.productionId)))?.reservedMicros).toBe(0);
  expect(h.gemini.generations).toHaveLength(0);
  const retry = await callStudioModel(h.db, h.address, h.claim, h.request, h.port, h.options);
  const next = await h.db.get<ProviderOperation>(hostedOperationPath(h.address.accountId, retry.operationId));
  expect(retry.operationId).not.toBe(first.id);
  expect(next?.dispatchNonce).not.toBe(first.dispatchNonce);
  expect(next?.state).toBe("settled");
  expect(h.gemini.generations).toHaveLength(1);
 });

 test("a consent-shaped error after the wire stays submission unknown", async () => {
  const h = await harness({ keys: ["gemini"], models: [GEMINI] });
  const port: StudioModelPort = {
   ...h.port,
   async send(call, options) {
    await h.port.send(call, options);
    throw new StudioConsentHeld("rights_withdrawn", new Date(NOW_MS).toISOString());
   },
  };
  await expect(callStudioModel(h.db, h.address, h.claim, h.request, port, h.options)).rejects.toMatchObject({ code: "submission_unknown" });
  expect(h.gemini.generations).toHaveLength(1);
  expect((await firstOperation(h)).state).toBe("unknown");
 });

 test("a hold after nonce consumption stops the actual send and leaves the admitted operation untouched", async () => {
  const h = await harness({ keys: ["gemini"], models: [GEMINI] });
  const hold = { format: STUDIO_RESUME_HOLD_FORMAT, holdId: "77777777-7777-4777-8777-777777777777", archivedAt: "2026-11-20T00:00:00.000Z", archivedBy: { kind: "person", accountId: h.address.accountId }, source: { kind: "legacy_archive_entry" }, state: "held" };
  let operationId: string | null = null;
  type HeldSnapshot = { operation: ProviderOperation | null; budget: Budget | null; index: ActionOperationIndex | null };
  const capture = async (id: string): Promise<HeldSnapshot> => ({
   operation: await h.db.get<ProviderOperation>(hostedOperationPath(h.address.accountId, id)),
   budget: await h.db.get<Budget>(productionBudgetPath(h.address.accountId, h.address.productionId)),
   index: await h.db.get<ActionOperationIndex>(hostedActionOperationIndexPath(h.address.accountId, h.claim.lease.actionId)),
  });
  let snapshot: HeldSnapshot | undefined;
  const db: StateDatabase = {
   get: (path) => h.db.get(path),
   listActions: (account, productionId) => h.db.listActions(account, productionId),
   transaction: async (body) => {
    let consumedId: string | null = null;
    const result = await h.db.transaction((tx) => body({
     get: (path) => tx.get(path),
     create: (path, value) => tx.create(path, value),
     set: (path, value) => {
      if (typeof value === "object" && value !== null && "state" in value && value.state === "dispatching" && "dispatchConsumed" in value && value.dispatchConsumed === true && "id" in value && typeof value.id === "string") consumedId = value.id;
      tx.set(path, value);
     },
     delete: (path) => tx.delete(path),
    }));
    if (consumedId !== null && operationId === null) {
     operationId = consumedId;
     await h.db.transaction(async (tx) => { tx.set(studioResumeHoldPath(h.address), hold); });
     snapshot = await capture(consumedId);
    }
    return result;
   },
  };
  await expect(callStudioModel(db, h.address, h.claim, h.request, h.port, h.options)).rejects.toThrow("production_paused");
  if (operationId === null) throw new Error("dispatch nonce was not consumed");
  if (snapshot === undefined) throw new Error("the held snapshot was not captured");
  expect(await capture(operationId)).toEqual(snapshot);
  expect(h.gemini.generations).toHaveLength(0);
 });

 test("current, granted review proxies, windows, previews and strips reach the model", async () => {
  for (const role of ["video", "audio", "graded", "ascut", "window", "preview", "strip"] as const) {
   const h = await harness({ keys: ["gemini"], models: [GEMINI] });
   const review = await reviewFixture(h, role);
   const request: StudioModelCallRequest = { ...h.request, parts: [{ kind: review.kind, rendition: review.ref }] };
   let reads = 0;
   const readInput = async (address: typeof h.address, claim: unknown, input: StudioModelInput) => {
    reads++;
    return review.readInput(address, claim, input);
   };
   const result = await callStudioModel(h.db, h.address, h.claim, request, h.port, { ...h.options, readInput });
   expect(result.answer).toEqual(ANSWER);
   expect(h.gemini.generations).toHaveLength(1);
   expect(reads).toBe(2);
   expect((await h.budget.getProductionBudget(h.address.productionId))?.reservedMicros).toBe(0);
   expect((await readOperationLedger(h.db, h.address.accountId, h.address.productionId))).toHaveLength(1);
   const sent = h.gemini.generations[0]!.body as { contents: { parts: Record<string, unknown>[] }[] };
   const part = sent.contents[0]!.parts[0]!;
   if (review.kind === "image") expect(part["inline_data"]).toMatchObject({ mime_type: "image/jpeg" });
   else expect(part["file_data"]).toMatchObject({ mime_type: review.ref.mediaType });
  }
 });

 test("a paged per-item rendition is sent only when its index and file match", async () => {
  for (const mismatch of [false, true]) {
   const h = await harness({ keys: ["gemini"], models: [GEMINI] });
   const review = await reviewFixture(h);
   const entries = [{ track: "V1", id: "SH1", source: { artifactId: "take/SH1/1", revision: 1, digest: review.ref.digest }, digest: review.ref.digest, bytes: review.ref.bytes, mediaType: "video/mp4", frames: 30, rate: 30, preview: null, strip: null }];
   const ref = await publishJsonValue(h.db, { kind: "production", accountId: h.address.accountId, productionId: h.address.productionId }, "review-media-items", entries);
   await h.db.transaction(async (tx) => tx.set(review.statePath, { ...review.state, outputs: { ...review.state.outputs!, items: ref } }));
   const rendition: StudioReviewRenditionRef = { ...review.ref, rendition: { role: "item", track: "V1", id: "SH1", index: ref.digest }, bytes: review.ref.bytes + (mismatch ? 1 : 0) };
   const request: StudioModelCallRequest = { ...h.request, parts: [{ kind: "video", rendition }] };
   if (mismatch) {
    await expect(callStudioModel(h.db, h.address, h.claim, request, h.port, { ...h.options, readInput: review.readInput })).rejects.toThrow("review rendition");
    expect(h.gemini.generations).toHaveLength(0);
   } else {
    const result = await callStudioModel(h.db, h.address, h.claim, request, h.port, { ...h.options, readInput: review.readInput });
    expect(result.answer).toEqual(ANSWER);
    expect(h.gemini.generations).toHaveLength(1);
   }
   expect((await h.budget.getProductionBudget(h.address.productionId))?.reservedMicros).toBe(0);
  }
 });

 test("a stale review index is refused before the owned media is read", async () => {
  const h = await harness({ keys: ["gemini"], models: [GEMINI] });
  const review = await reviewFixture(h);
  await review.mutate("repoint");
  let reads = 0;
  const readInput = async (address: typeof h.address, claim: unknown, input: StudioModelInput) => { reads++; return review.readInput(address, claim, input); };
  const request: StudioModelCallRequest = { ...h.request, parts: [{ kind: "video", rendition: review.ref }] };
  await expect(callStudioModel(h.db, h.address, h.claim, request, h.port, { ...h.options, readInput })).rejects.toThrow("review rendition");
  expect(reads).toBe(0);
  expect(h.gemini.requests).toEqual([]);
  expect(await readOperationLedger(h.db, h.address.accountId, h.address.productionId)).toEqual([]);
 });

 test("only the selected proxy key, window and existing preview or strip can be read", async () => {
  const h = await harness({ keys: ["gemini"], models: [GEMINI] });
  const review = await reviewFixture(h);
  const missing: StudioModelPart[] = [
   { kind: "video", rendition: { ...review.ref, rendition: { role: "proxy", key: "GRADED" } } },
   { kind: "video", rendition: { ...review.ref, rendition: { role: "window", at: 10 } } },
   { kind: "image", rendition: { ...review.ref, mediaType: "image/jpeg", rendition: { role: "preview" } } },
   { kind: "image", rendition: { ...review.ref, mediaType: "image/jpeg", rendition: { role: "strip" } } },
  ];
  for (const part of missing) {
   const request: StudioModelCallRequest = { ...h.request, parts: [part] };
   await expect(callStudioModel(h.db, h.address, h.claim, request, h.port, { ...h.options, readInput: review.readInput })).rejects.toThrow("review rendition");
  }
  expect(h.gemini.requests).toEqual([]);
  expect(await readOperationLedger(h.db, h.address.accountId, h.address.productionId)).toEqual([]);
 });

 test("review records are checked at free upload, free count, admission and dispatch", async () => {
  for (const phase of ["upload", "count", "admission", "dispatch"] as const) {
   for (const change of ["repoint", "failed", "digest", "length"] as const) {
    const h = await harness({ keys: ["gemini"], models: [GEMINI] });
    const review = await reviewFixture(h, phase === "upload" || phase === "dispatch" ? "video" : "preview");
    const request: StudioModelCallRequest = { ...h.request, parts: [{ kind: review.kind, rendition: review.ref }] };
    let keyReads = 0;
    const options = {
     ...h.options, readInput: review.readInput, keys: async (account: string, provider: string) => {
      keyReads++;
      if (((phase === "upload" || phase === "count") && keyReads === 1) || (phase === "dispatch" && keyReads === 3)) await review.mutate(change);
      return h.options.keys(account, provider);
     }
    };
    const port: StudioModelPort = phase === "admission" ? {
     ...h.port, async count(call, options) {
      const result = await h.port.count(call, options);
      await review.mutate(change);
      return result;
     }
    } : h.port;
    await expect(callStudioModel(h.db, h.address, h.claim, request, port, options)).rejects.toThrow("review rendition");
    expect(h.gemini.generations).toHaveLength(0);
    expect(h.openai.requests).toEqual([]);
    if (phase === "upload" || phase === "count") expect(h.gemini.requests).toEqual([]);
    const ledger = await readOperationLedger(h.db, h.address.accountId, h.address.productionId);
    if (phase === "dispatch") {
     expect(ledger).toHaveLength(1);
     expect((await h.db.get<ProviderOperation>(hostedOperationPath(h.address.accountId, ledger[0]!.operationId)))?.state).toBe("not_submitted");
    } else expect(ledger).toEqual([]);
    expect((await h.budget.getProductionBudget(h.address.productionId))?.reservedMicros).toBe(0);
   }
  }
 });

 test("rendition byte length and digest are checked before free work and again before dispatch", async () => {
  for (const phase of ["free", "dispatch"] as const) {
   for (const corruption of ["length", "digest"] as const) {
    const h = await harness({ keys: ["gemini"], models: [GEMINI] });
    const review = await reviewFixture(h);
    let reads = 0;
    const readInput = async (address: typeof h.address, claim: unknown, input: StudioModelInput) => {
     const actual = await review.readInput(address, claim, input);
     reads++;
     if (reads !== (phase === "free" ? 1 : 2)) return actual;
     if (corruption === "length") return actual.subarray(0, actual.length - 1);
     const changed = new Uint8Array(actual);
     changed[0] = (changed[0] ?? 0) ^ 1;
     return changed;
    };
    const request: StudioModelCallRequest = { ...h.request, parts: [{ kind: "video", rendition: review.ref }] };
    await expect(callStudioModel(h.db, h.address, h.claim, request, h.port, { ...h.options, readInput })).rejects.toThrow("model input");
    expect(reads).toBe(phase === "free" ? 1 : 2);
    expect(h.gemini.generations).toHaveLength(0);
    if (phase === "free") expect(h.gemini.requests).toEqual([]);
    const ledger = await readOperationLedger(h.db, h.address.accountId, h.address.productionId);
    if (phase === "dispatch") {
     expect(ledger).toHaveLength(1);
     expect((await h.db.get<ProviderOperation>(hostedOperationPath(h.address.accountId, ledger[0]!.operationId)))?.state).toBe("not_submitted");
    } else expect(ledger).toEqual([]);
    expect((await h.budget.getProductionBudget(h.address.productionId))?.reservedMicros).toBe(0);
   }
  }
 });

 test("a review output without this production's media grant is not read or sent", async () => {
  const h = await harness({ keys: ["gemini"], models: [GEMINI] });
  const review = await reviewFixture(h);
  await h.db.transaction(async (tx) => { tx.delete(hostedArtifactProductionGrantPath(h.address.accountId, review.ref.digest, h.address.productionId)); });
  const request: StudioModelCallRequest = { ...h.request, parts: [{ kind: "video", rendition: review.ref }] };
  await expect(callStudioModel(h.db, h.address, h.claim, request, h.port, { ...h.options, readInput: review.readInput })).rejects.toThrow("not granted");
  expect(h.gemini.requests).toEqual([]);
  expect(await readOperationLedger(h.db, h.address.accountId, h.address.productionId)).toEqual([]);
  expect((await h.budget.getProductionBudget(h.address.productionId))?.reservedMicros).toBe(0);
 });

 test("renditions require a valid record identity, role, media type and bounded coordinates", async () => {
  const h = await harness({ keys: ["gemini"], models: [GEMINI] });
  const review = await reviewFixture(h);
  const bad: unknown[] = [
   { kind: "video", rendition: { ...review.ref, reviewMediaId: "rm_wrong" } },
   { kind: "video", rendition: { ...review.ref, stageId: "not-a-stage" } },
   { kind: "video", rendition: { ...review.ref, version: 0 } },
   { kind: "video", rendition: { ...review.ref, bytes: 0 } },
   { kind: "video", rendition: { ...review.ref, bytes: 1.5 } },
   { kind: "video", rendition: { ...review.ref, digest: "sha256:bad" } },
   { kind: "video", rendition: { ...review.ref, rendition: { role: "proxy", key: "OTHER" } } },
   { kind: "audio", rendition: review.ref },
   { kind: "video", rendition: { ...review.ref, rendition: { role: "window", at: -1 } } },
   { kind: "video", rendition: { ...review.ref, rendition: { role: "preview" } } },
   { kind: "image", rendition: { ...review.ref, mediaType: "image/jpeg", rendition: { role: "item-strip", track: "V1", id: "shot", index: `sha256:${"a".repeat(64)}` } } },
   { kind: "audio", rendition: { ...review.ref, mediaType: "audio/mp4", rendition: { role: "speech" } } },
   { kind: "video", input: MEDIA_REF, rendition: review.ref },
  ];
  for (const part of bad) {
   const request: StudioModelCallRequest = { ...h.request, parts: [part as StudioModelPart] };
   await expect(callStudioModel(h.db, h.address, h.claim, request, h.port, { ...h.options, readInput: review.readInput })).rejects.toThrow();
  }
  expect(h.gemini.requests).toEqual([]);
  expect(await readOperationLedger(h.db, h.address.accountId, h.address.productionId)).toEqual([]);
 });

 test("OpenAI cannot receive a video review rendition", async () => {
  const h = await harness({ keys: ["openai"], models: [OPENAI] });
  const review = await reviewFixture(h);
  const request: StudioModelCallRequest = { ...h.request, parts: [{ kind: "video", rendition: review.ref }] };
  await expect(callStudioModel(h.db, h.address, h.claim, request, h.port, { ...h.options, readInput: review.readInput })).rejects.toMatchObject({ reason: "route_unavailable", detail: "no model on your keys can read video" });
  expect(h.openai.requests).toEqual([]);
  expect(h.gemini.requests).toEqual([]);
  expect((await h.budget.getProductionBudget(h.address.productionId))?.reservedMicros).toBe(0);
 });

 test("the exact known key in instructions, notes, schemas or image bytes is refused before any wire or reservation", async () => {
  for (const location of ["instructions", "note", "schema", "image"] as const) {
   const h = await harness({ keys: ["gemini"], models: [GEMINI] });
   const key = GEMINI_FAKE_API_KEY;
   const payload = new TextEncoder().encode(`image bytes containing ${key}`);
   const ref = { ...MEDIA_REF, mediaType: "image/png", digest: `sha256:${createHash("sha256").update(payload).digest("hex")}` };
   const request: StudioModelCallRequest = location === "image"
    ? { ...h.request, parts: [{ kind: "image", input: ref }] }
    : {
     ...video(h.request), ...(location === "instructions" ? { instructions: `Read ${key}` } : {}),
     ...(location === "note" ? { parts: [{ kind: "text" as const, text: `Note: ${key}` }, { kind: "video" as const, input: MEDIA_REF }] } : {}),
     ...(location === "schema" ? { schema: { ...SCHEMA, description: `Do not print ${key}` } } : {}),
    };
   const options = { ...h.options, readInput: async () => location === "image" ? payload : MEDIA };
   await expect(callStudioModel(h.db, h.address, h.claim, request, h.port, options)).rejects.toMatchObject({ reason: "prohibition", detail: "The request contains a saved provider key, so nothing was sent." });
   expect(h.openai.requests).toEqual([]);
   expect(h.gemini.requests).toEqual([]);
   expect(await readOperationLedger(h.db, h.address.accountId, h.address.productionId)).toEqual([]);
   expect((await h.budget.getProductionBudget(h.address.productionId))?.reservedMicros).toBe(0);
  }
 });

 test("a key resolved for the free count is scanned before that count", async () => {
  const h = await harness({ keys: ["gemini"], models: [GEMINI] });
  const request: StudioModelCallRequest = { ...h.request, parts: [{ kind: "text", text: `Note: ${GEMINI_FAKE_API_KEY}` }] };
  let reads = 0;
  const options = { ...h.options, keys: async () => ++reads === 1 ? "another-key" : GEMINI_FAKE_API_KEY };
  await expect(callStudioModel(h.db, h.address, h.claim, request, h.port, options)).rejects.toMatchObject({ reason: "prohibition" });
  expect(reads).toBe(2);
  expect(h.gemini.requests).toEqual([]);
  expect(await readOperationLedger(h.db, h.address.accountId, h.address.productionId)).toEqual([]);
 });

 test("a key resolved after reservation is scanned and the reservation is released", async () => {
  const h = await harness({ keys: ["gemini"], models: [GEMINI] });
  const rotated = "another-provider-key-returned-after-reservation";
  const request: StudioModelCallRequest = { ...h.request, parts: [{ kind: "text", text: `Note: ${rotated}` }] };
  let reads = 0;
  const options = { ...h.options, keys: async () => ++reads === 3 ? rotated : GEMINI_FAKE_API_KEY };
  await expect(callStudioModel(h.db, h.address, h.claim, request, h.port, options)).rejects.toMatchObject({ reason: "prohibition" });
  const ledger = await readOperationLedger(h.db, h.address.accountId, h.address.productionId);
  expect(ledger).toHaveLength(1);
  expect((await h.db.get<ProviderOperation>(hostedOperationPath(h.address.accountId, ledger[0]!.operationId)))?.state).toBe("not_submitted");
  expect((await h.budget.getProductionBudget(h.address.productionId))?.reservedMicros).toBe(0);
  expect(h.gemini.generations).toHaveLength(0);
 });

 test("an unrelated token remains unchanged in the model request", async () => {
  const h = await harness({ keys: ["gemini"], models: [GEMINI] });
  const note = "Preserve the unrelated token sk_test_public_example and the exact punctuation.";
  const request: StudioModelCallRequest = { ...h.request, parts: [{ kind: "text", text: note }] };
  const result = await callStudioModel(h.db, h.address, h.claim, request, h.port, h.options);
  expect(result.answer).toEqual(ANSWER);
  const sent = h.gemini.generations[0]!.body as { contents: { parts: { text: string }[] }[] };
  expect(sent.contents[0]!.parts[0]!.text).toBe(note);
 });

 test("an absent or passing caller guard preserves the single settled send", async () => {
  for (const guarded of [false, true]) {
   const h = await harness({ keys: ["gemini"], models: [GEMINI] });
   let checks = 0;
   const callerGuard = async (tx: StateTransaction) => {
    expect(await tx.get<Action>(hostedActionPath(h.address.accountId, h.claim.lease.actionId))).not.toBeNull();
    checks++;
   };
   const result = await callStudioModel(h.db, h.address, h.claim, h.request, h.port, guarded ? { ...h.options, callerGuard } : h.options);
   expect(result.answer).toEqual(ANSWER);
   expect(h.gemini.generations).toHaveLength(1);
   expect((await h.budget.getProductionBudget(h.address.productionId))?.reservedMicros).toBe(0);
   if (guarded) expect(checks).toBeGreaterThanOrEqual(3); else expect(checks).toBe(0);
  }
 });

 test("a caller guard refusal before free counts or uploads makes no wire request or operation", async () => {
  for (const freeWork of ["count", "upload"] as const) {
   const h = await harness({ keys: ["gemini"], models: [GEMINI] });
   const operationId = hostedOperationId(h.address.productionId, h.options.logicalStepId, 0);
   let checks = 0;
   const callerGuard = async (tx: StateTransaction) => {
    expect(await tx.get<Action>(hostedActionPath(h.address.accountId, h.claim.lease.actionId))).not.toBeNull();
    checks++;
    throw new Error(`caller fence moved before ${freeWork}`);
   };
   const request = freeWork === "upload" ? video(h.request) : h.request;
   await expect(callStudioModel(h.db, h.address, h.claim, request, h.port, { ...h.options, callerGuard })).rejects.toThrow(`caller fence moved before ${freeWork}`);
   expect(checks).toBe(1);
   expect(h.openai.requests).toEqual([]);
   expect(h.gemini.requests).toEqual([]);
   expect(await h.db.get(hostedOperationPath(h.address.accountId, operationId))).toBeNull();
   expect(await readOperationLedger(h.db, h.address.accountId, h.address.productionId)).toEqual([]);
   expect((await h.budget.getProductionBudget(h.address.productionId))?.reservedMicros).toBe(0);
  }
 });

 test("a caller fence moved after the count refuses admission without reserving or sending", async () => {
  const h = await harness({ keys: ["gemini"], models: [GEMINI] });
  const path = "testCallerFence/admission";
  await h.db.transaction(async (tx) => { tx.create(path, { current: true }); });
  const callerGuard = async (tx: StateTransaction) => {
   if (!(await tx.get<{ current: boolean }>(path))?.current) throw new Error("caller fence moved at admission");
  };
  const port: StudioModelPort = {
   ...h.port, async count(call, options) {
    const result = await h.port.count(call, options);
    await h.db.transaction(async (tx) => { tx.set(path, { current: false }); });
    return result;
   }
  };
  await expect(callStudioModel(h.db, h.address, h.claim, h.request, port, { ...h.options, callerGuard })).rejects.toThrow("caller fence moved at admission");
  expect(h.gemini.requests.length).toBeGreaterThan(0);
  expect(h.gemini.generations).toHaveLength(0);
  expect(h.openai.requests).toEqual([]);
  expect(await h.db.get(hostedOperationPath(h.address.accountId, hostedOperationId(h.address.productionId, h.options.logicalStepId, 0)))).toBeNull();
  expect(await readOperationLedger(h.db, h.address.accountId, h.address.productionId)).toEqual([]);
  expect((await h.budget.getProductionBudget(h.address.productionId))?.reservedMicros).toBe(0);
 });

 test("a caller fence moved after reservation refuses dispatch and releases the reservation", async () => {
  const h = await harness({ keys: ["gemini"], models: [GEMINI] });
  const operationId = hostedOperationId(h.address.productionId, h.options.logicalStepId, 0);
  const callerGuard = async (tx: StateTransaction) => {
   const operation = await tx.get<ProviderOperation>(hostedOperationPath(h.address.accountId, operationId));
   if (operation?.state === "reserved" || operation?.state === "dispatching") throw new Error("caller fence moved at dispatch");
  };
  await expect(callStudioModel(h.db, h.address, h.claim, h.request, h.port, { ...h.options, callerGuard })).rejects.toThrow("caller fence moved at dispatch");
  expect(h.gemini.generations).toHaveLength(0);
  expect(h.openai.requests).toEqual([]);
  expect((await h.db.get<ProviderOperation>(hostedOperationPath(h.address.accountId, operationId)))?.state).toBe("not_submitted");
  expect((await h.budget.getProductionBudget(h.address.productionId))?.reservedMicros).toBe(0);
  expect((await h.budget.getProductionBudget(h.address.productionId))?.spentMicros).toBe(0);
  expect((await readOperationLedger(h.db, h.address.accountId, h.address.productionId))).toHaveLength(1);
 });

 test("recovering a previously consumed operation does not call the caller guard", async () => {
  const h = await harness({ address: "library", keys: ["gemini"], models: [GEMINI] });
  const orphan = await seedOrphan(h, "consumed");
  const claim = await reclaim(h);
  let checks = 0;
  const callerGuard = async (_tx: StateTransaction) => { checks++; throw new Error("unexpected caller guard"); };
  await expect(callStudioModel(h.db, h.address, claim, h.request, h.port, { ...h.options, callerGuard })).rejects.toMatchObject({ code: "submission_unknown", operationId: orphan.id });
  expect(checks).toBe(0);
  expect(h.gemini.generations).toHaveLength(0);
 });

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
  expect((await h.budget.getProductionBudget(h.address.productionId))?.reservedMicros).toBe(0);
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
  expect((await h.budget.getProductionBudget(h.address.productionId))?.spentMicros).toBe(result.settledMicros);
  expect((await h.budget.getProductionBudget(h.address.productionId))?.spentMicros).toBe(result.settledMicros);
  expect((await h.budget.getProductionBudget(h.address.productionId))?.reservedMicros).toBe(0);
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
  expect((await h.budget.getProductionBudget(h.address.productionId))?.reservedMicros).toBeGreaterThan(0);
 });

 test("an unparsable or schema-invalid answer settles before refusal and deletes the upload", async () => {
  for (const answerText of ["not JSON", '{"accepted":"yes"}']) {
   const h = await harness({ keys: ["gemini"], models: [GEMINI], answerText });
   let caught: unknown;
   try { await callStudioModel(h.db, h.address, h.claim, video(h.request), h.port, h.options); } catch (error) { caught = error; }
   expect(caught).toMatchObject({ code: "invalid_answer" });
   expect(caught).toMatchObject({ failure: answerText === "not JSON" ? { kind: "parse" } : { kind: "schema", keyword: "required", schemaPath: "#/required" } });
   expect(h.gemini.files).toEqual([]);
   const id = (caught as StudioModelCallRefused).operationId;
   expect((await h.db.get<{ state: string }>(hostedOperationPath(h.address.accountId, id)))?.state).toBe("settled");
   expect((await h.budget.getProductionBudget(h.address.productionId))?.reservedMicros).toBe(0);
   expect((await h.budget.getProductionBudget(h.address.productionId))?.spentMicros).toBeGreaterThan(0);
  }
 });

 test("invalid-answer diagnostics never copy a provider's values or extra property names", async () => {
  const secretName = "untrustedExtraPropertyName";
  const secretValue = "untrustedResponseValue";
  const h = await harness({ keys: ["gemini"], models: [GEMINI], answerText: JSON.stringify({ ...ANSWER, [secretName]: secretValue }) });
  let caught: unknown;
  try { await callStudioModel(h.db, h.address, h.claim, h.request, h.port, h.options); } catch (error) { caught = error; }
  expect(caught).toMatchObject({ code: "invalid_answer", failure: { kind: "schema", keyword: "additionalProperties", schemaPath: "#/additionalProperties" } });
  const diagnostic = JSON.stringify(caught);
  expect(diagnostic).not.toContain(secretName);
  expect(diagnostic).not.toContain(secretValue);
  expect((await firstOperation(h)).state).toBe("settled");
 });

 test("a request with no sourced sound rate is refused before any upload or reservation", async () => {
  const h = await harness({ keys: ["gemini"], models: [GEMINI] });
  const port: StudioModelPort = { ...h.port, factsOf(provider, model) { const fact = h.port.factsOf(provider, model); return fact ? { ...fact, mediaInputRates: {} } : null; } };
  const request: StudioModelCallRequest = { ...h.request, parts: [{ kind: "audio", input: { ...MEDIA_REF, mediaType: "audio/wav" } }] };
  await expect(callStudioModel(h.db, h.address, h.claim, request, port, h.options)).rejects.toBeInstanceOf(StudioAdmissionHeld);
  expect(h.gemini.requests).toHaveLength(0);
  expect((await h.budget.getProductionBudget(h.address.productionId))?.reservedMicros).toBe(0);
 });




 test("a judge pinned outside its permitted models holds before upload or quotation", async () => {
  const h = await harness({ address: "checks", keys: ["gemini"], models: [GEMINI] });
  await expect(callStudioModel(h.db, h.address, h.claim, { ...h.request, pin: OPENAI }, h.port, h.options)).rejects.toMatchObject({ reason: "route_unavailable" });
  expect(h.gemini.requests).toHaveLength(0);
  expect(await readOperationLedger(h.db, h.address.accountId, h.address.productionId)).toHaveLength(0);
 });

 async function setChecksBudget(h: { readonly db: MemoryStateDatabase; readonly address: { readonly accountId: string; readonly productionId: string } }, limitMicros: number, spentMicros = 0): Promise<void> {
  await h.db.transaction(async (tx) => tx.create(productionBudgetPath(h.address.accountId, h.address.productionId), { limitMicros, reservedMicros: 0, spentMicros, breached: false, revision: 1 } satisfies Budget));
 }

 test("shared library and checks addresses cannot spend without a budget of their own", async () => {
  for (const address of ["library", "checks"] as const) {
   const h = await harness({ address, sharedAddress: true, keys: ["gemini"], models: [GEMINI] });
   const attempt = callStudioModel(h.db, h.address, h.claim, h.request, h.port, h.options);
   await expect(attempt).rejects.toBeInstanceOf(StudioAdmissionHeld);
   if (address === "checks") await expect(attempt).rejects.toMatchObject({ code: "checks_budget_unset" });
   expect(await h.budget.getProductionBudget(h.address.productionId)).toBeNull();
   expect(await readOperationLedger(h.db, h.address.accountId, h.address.productionId)).toEqual([]);
   expect(h.gemini.generations).toHaveLength(0);
  }
 });

 test("a spent Checks budget refuses before any provider request", async () => {
  const h = await harness({ address: "checks", sharedAddress: true, keys: ["gemini"], models: [GEMINI] });
  await setChecksBudget(h, LIMIT, LIMIT);
  await expect(callStudioModel(h.db, h.address, h.claim, h.request, h.port, h.options)).rejects.toMatchObject({ code: "checks_budget_spent" });
  expect(h.gemini.generations).toHaveLength(0);
  expect(await readOperationLedger(h.db, h.address.accountId, h.address.productionId)).toEqual([]);
 });

 test("concurrent Checks reads cannot reserve past the Checks budget", async () => {
  const sizing = await harness({ address: "checks", sharedAddress: true, keys: ["gemini"], models: [GEMINI] });
  await setChecksBudget(sizing, LIMIT);
  let reserved = -1;
  const port: StudioModelPort = { ...sizing.port, async send(call, options) { reserved = (await sizing.budget.getProductionBudget(sizing.address.productionId))?.reservedMicros ?? -1; return sizing.port.send(call, options); } };
  await callStudioModel(sizing.db, sizing.address, sizing.claim, sizing.request, port, sizing.options);
  expect(reserved).toBeGreaterThan(0);
  const h = await harness({ address: "checks", sharedAddress: true, keys: ["gemini"], models: [GEMINI] });
  await setChecksBudget(h, reserved);
  const settled = await Promise.allSettled(["first", "second"].map(step => callStudioModel(h.db, h.address, h.claim, h.request, h.port, { ...h.options, logicalStepId: `model/test/${step}` })));
  expect(settled.filter(outcome => outcome.status === "fulfilled")).toHaveLength(1);
  const refused = settled.find(outcome => outcome.status === "rejected") as PromiseRejectedResult;
  expect(refused.reason).toMatchObject({ code: "checks_budget_spent" });
  expect(h.gemini.generations).toHaveLength(1);
  const budget = await h.budget.getProductionBudget(h.address.productionId);
  expect((budget?.spentMicros ?? 0) + (budget?.reservedMicros ?? 0)).toBeLessThanOrEqual(reserved);
 });

 test("a retried Checks read reserves and spends nothing twice", async () => {
  const h = await harness({ address: "checks", sharedAddress: true, keys: ["gemini"], models: [GEMINI] });
  await setChecksBudget(h, LIMIT);
  await callStudioModel(h.db, h.address, h.claim, h.request, h.port, h.options);
  const once = await h.budget.getProductionBudget(h.address.productionId);
  await callStudioModel(h.db, h.address, h.claim, h.request, h.port, h.options).catch(() => undefined);
  expect(await h.budget.getProductionBudget(h.address.productionId)).toEqual(once);
  expect(h.gemini.generations).toHaveLength(1);
 });

 test("the requested 8192 and 16384 output caps reach the priced reservation and wire", async () => {
  for (const cap of [8192, 16384]) {
   const h = await harness({ address: "library", keys: ["gemini"], models: [GEMINI] });
   let counted = -1;
   let reserved = -1;
   const port: StudioModelPort = { ...h.port, async count(call, options) { const out = await h.port.count(call, options); if (out.ok) counted = out.inputTokens; return out; }, async send(call, options) { reserved = (await h.budget.getProductionBudget(h.address.productionId))?.reservedMicros ?? -1; return h.port.send(call, options); } };
   const result = await callStudioModel(h.db, h.address, h.claim, { ...h.request, maxOutputTokens: cap }, port, h.options);
   const facts = h.port.factsOf(result.provider, result.model)!;
   const expected = interpretationQuote(facts, { countedInput: counted, today: "2026-11-12", outputCap: cap });
   const old = interpretationQuote(facts, { countedInput: counted, today: "2026-11-12", outputCap: 4096 });
   if (expected === null || old === null) throw new Error("the model's source facts must price both output caps");
   expect(reserved).toBe(expected);
   expect(reserved).toBeGreaterThan(old);
   expect((h.gemini.generations[0]?.body as { generationConfig: { maxOutputTokens: number } }).generationConfig.maxOutputTokens).toBe(cap);
  }
 });

 test("a cap above 16384 refuses before quotation, reservation or send", async () => {
  const h = await harness({ address: "library", keys: ["gemini"], models: [GEMINI] });
  await expect(callStudioModel(h.db, h.address, h.claim, { ...h.request, maxOutputTokens: 16385 }, h.port, h.options)).rejects.toThrow("the output cap must be from 1 to 16384");
  expect(h.gemini.requests).toHaveLength(0);
  expect(await readOperationLedger(h.db, h.address.accountId, h.address.productionId)).toHaveLength(0);
  expect((await h.budget.getProductionBudget(h.address.productionId))?.reservedMicros).toBe(0);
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
  const port: StudioModelPort = {
   ...h.port, factsOf(provider, model) {
    const value = h.port.factsOf(provider, model);
    return value && revision === "after" ? { ...value, rates: { ...value.rates, outputMicros: value.rates.outputMicros * 100 } } : value;
   }
  };
  await expect(callStudioModel(h.db, h.address, h.claim, h.request, port, options)).rejects.toBeInstanceOf(StudioAdmissionHeld);
  const entries = await readOperationLedger(h.db, h.address.accountId, h.address.productionId);
  expect(entries).toHaveLength(1);
  const first = await h.db.get<{ state: string; maximumMicros: number }>(hostedOperationPath(h.address.accountId, entries[0]!.operationId));
  expect(first?.state).toBe("not_submitted");
  await expect(callStudioModel(h.db, h.address, h.claim, { ...h.request, maxOutputTokens: 8192 }, port, options)).rejects.toThrow("model step request changed");
  await expect(callStudioModel(h.db, h.address, h.claim, h.request, port, options)).rejects.toBeInstanceOf(StudioAdmissionHeld);
  expect(await readOperationLedger(h.db, h.address.accountId, h.address.productionId)).toHaveLength(1);
  expect((await h.budget.getProductionBudget(h.address.productionId))?.reservedMicros).toBe(0);
  expect(h.gemini.generations).toHaveLength(0);
 });

 test("a catalog change before dispatch is readmitted under the same ceiling and sends only once", async () => {
  const h = await harness({ address: "library", keys: ["gemini"], models: [GEMINI] });
  let revision = "before", keyReads = 0;
  const options = {
   ...h.options, catalog: () => ({ ...h.catalog, revision }), keys: async (account: string, provider: string) => {
    if (++keyReads === 3) revision = "after";
    return h.options.keys(account, provider);
   }
  };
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
  await expect(callStudioModel(h.db, h.address, h.claim, { ...h.request, maxOutputTokens: 16385 }, h.port, h.options)).rejects.toThrow("output cap");
  await expect(callStudioModel(h.db, h.address, h.claim, { ...h.request, schema: { ...SCHEMA, $async: true } }, h.port, h.options)).rejects.toThrow("asynchronous answer schemas");
  const invalid = video({ ...h.request, parts: [{ kind: "video", input: { ...MEDIA_REF, digest: `sha256:${"0".repeat(64)}` } }] });
  await expect(callStudioModel(h.db, h.address, h.claim, invalid, h.port, h.options)).rejects.toThrow("does not match its digest");
  expect(h.gemini.generations).toHaveLength(0);
  expect(await readOperationLedger(h.db, h.address.accountId, h.address.productionId)).toHaveLength(0);
 });

 test("a replacement claim releases reserved and unconsumed operations, then readmits within the original ceiling", async () => {
  for (const state of ["reserved", "unconsumed"] as const) {
   const h = await harness({ address: "library", keys: ["gemini"], models: [GEMINI] });
   const orphan = await seedOrphan(h, state);
   const next = await reclaim(h);
   await expect(callStudioModel(h.db, h.address, h.claim, h.request, h.port, h.options)).rejects.toThrow("stale or expired lease");
   expect((await h.db.get<ProviderOperation>(hostedOperationPath(h.address.accountId, orphan.id)))?.state).toBe(state === "reserved" ? "reserved" : "dispatching");
   const result = await callStudioModel(h.db, h.address, next, h.request, h.port, { ...h.options, expectedOrdinal: 0 });
   const entries = await readOperationLedger(h.db, h.address.accountId, h.address.productionId);
   const old = await h.db.get<ProviderOperation>(hostedOperationPath(h.address.accountId, orphan.id));
   const replacement = await h.db.get<ProviderOperation>(hostedOperationPath(h.address.accountId, result.operationId));
   expect(old?.state).toBe("not_submitted");
   expect(replacement?.state).toBe("settled");
   expect(replacement!.maximumMicros).toBeLessThanOrEqual(orphan.maximumMicros);
   expect(entries).toHaveLength(2);
   expect((await h.budget.getProductionBudget(h.address.productionId))?.reservedMicros).toBe(0);
   expect(h.gemini.generations).toHaveLength(1);
  }
 });

 test("a replacement claim marks consumed unresolved dispatch unknown without a second send", async () => {
  const h = await harness({ address: "library", keys: ["gemini"], models: [GEMINI] });
  const orphan = await seedOrphan(h, "consumed");
  const next = await reclaim(h);
  await expect(callStudioModel(h.db, h.address, next, h.request, h.port, h.options)).rejects.toMatchObject({ code: "submission_unknown", operationId: orphan.id });
  expect((await h.db.get<ProviderOperation>(hostedOperationPath(h.address.accountId, orphan.id)))?.state).toBe("unknown");
  expect((await h.budget.getProductionBudget(h.address.productionId))?.reservedMicros).toBe(orphan.maximumMicros);
  expect(h.gemini.generations).toHaveLength(0);
 });

 test("a rejected key lookup releases its reservation and preserves the original error", async () => {
  const h = await harness({ address: "library", keys: ["gemini"], models: [GEMINI] });
  let reads = 0;
  const options = {
   ...h.options, keys: async (account: string, provider: string) => {
    if (++reads === 3) throw new Error("vault unavailable");
    return h.options.keys(account, provider);
   }
  };
  await expect(callStudioModel(h.db, h.address, h.claim, h.request, h.port, options)).rejects.toThrow("vault unavailable");
  const entries = await readOperationLedger(h.db, h.address.accountId, h.address.productionId);
  expect((await h.db.get<ProviderOperation>(hostedOperationPath(h.address.accountId, entries[0]!.operationId)))?.state).toBe("not_submitted");
  expect((await h.budget.getProductionBudget(h.address.productionId))?.reservedMicros).toBe(0);
  const result = await callStudioModel(h.db, h.address, h.claim, h.request, h.port, h.options);
  expect(result.settledMicros).toBeGreaterThan(0);
  expect(h.gemini.generations).toHaveLength(1);
 });

 test("a failed reservation release reports safely and leaves the key error visible for recovery", async () => {
  const h = await harness({ address: "library", keys: ["gemini"], models: [GEMINI] });
  let refuseRelease = false, reads = 0;
  const db: StateDatabase = {
   get: <T>(path: string) => h.db.get<T>(path),
   listActions: (accountKey, productionId) => h.db.listActions(accountKey, productionId),
   transaction: <T>(body: (tx: StateTransaction) => Promise<T>) => h.db.transaction((tx) => body({
    get: <V>(path: string) => tx.get<V>(path),
    create: (path, value) => tx.create(path, value),
    set: (path, value) => {
     if (refuseRelease && path.includes("/operations/") && value !== null && typeof value === "object" && !Array.isArray(value) && "state" in value && value.state === "not_submitted") throw new Error(`private ${GEMINI_FAKE_API_KEY}`);
     tx.set(path, value);
    },
    delete: (path) => tx.delete(path),
   })),
  };
  const options = {
   ...h.options, keys: async (account: string, provider: string) => {
    if (++reads === 3) { refuseRelease = true; throw new Error("vault unavailable"); }
    return h.options.keys(account, provider);
   }
  };
  const warning = spyOn(console, "warn").mockImplementation(() => { });
  try {
   await expect(callStudioModel(db, h.address, h.claim, h.request, h.port, options)).rejects.toThrow("vault unavailable");
   const [entry] = await readOperationLedger(h.db, h.address.accountId, h.address.productionId);
   expect(warning.mock.calls).toEqual([[JSON.stringify({ event: "studio_model_reservation_release_failed", count: 1, operationId: entry!.operationId })]]);
   expect(JSON.stringify(warning.mock.calls)).not.toContain(GEMINI_FAKE_API_KEY);
   expect((await h.budget.getProductionBudget(h.address.productionId))?.reservedMicros).toBeGreaterThan(0);
   const result = await callStudioModel(h.db, h.address, h.claim, h.request, h.port, h.options);
   expect(result.settledMicros).toBeGreaterThan(0);
   expect((await h.budget.getProductionBudget(h.address.productionId))?.reservedMicros).toBe(0);
  } finally { warning.mockRestore(); }
 });

 test("a key error or missing key releases its own reservation after lease or revision movement", async () => {
  for (const movement of ["lease", "revision"] as const) for (const outcome of ["throws", "no-key"] as const) {
   const h = await harness({ address: "library", keys: ["gemini"], models: [GEMINI] });
   let now = NOW_MS, reads = 0;
   const options = {
    ...h.options, clock: () => now,
    keys: async (account: string, provider: string) => {
     if (++reads === 3) {
      if (movement === "lease") now = h.claim.lease.expiresAtMs;
      else await bumpRevision(h);
      if (outcome === "throws") throw new Error("vault unavailable");
      return null;
     }
     return h.options.keys(account, provider);
    },
   };
   const warning = spyOn(console, "warn").mockImplementation(() => { });
   try {
    const call = callStudioModel(h.db, h.address, h.claim, h.request, h.port, options);
    if (outcome === "throws") await expect(call).rejects.toThrow("vault unavailable");
    else await expect(call).rejects.toMatchObject({ reason: "credential_unavailable" });
    expect(await firstOperation(h)).toMatchObject({ state: "not_submitted", dispatchNonce: null, actualMicros: 0, costEvidenceDigest: "hosted:cancelled-before-dispatch", accounting: { basis: "proven_not_submitted" } });
    expect((await h.budget.getProductionBudget(h.address.productionId))?.reservedMicros).toBe(0);
    expect(warning.mock.calls).toEqual([]);
    expect(h.gemini.generations).toHaveLength(0);
   } finally { warning.mockRestore(); }
  }
 });

 test("dispatch rejection after a revision or lease move releases and permits one later send", async () => {
  for (const movement of ["revision", "lease"] as const) {
   const h = await harness({ address: "library", keys: ["gemini"], models: [GEMINI] });
   let now = NOW_MS, reads = 0, admitted = false, moved = false;
   const options = {
    ...h.options, clock: () => now,
    keys: async (account: string, provider: string) => {
     if (++reads === 3) {
      admitted = true;
      if (movement === "revision") await bumpRevision(h);
     }
     return h.options.keys(account, provider);
    },
    callerGuard: async () => {
     if (movement === "lease" && admitted && !moved) { moved = true; now = h.claim.lease.expiresAtMs; }
    },
   };
   const warning = spyOn(console, "warn").mockImplementation(() => { });
   try {
    await expect(callStudioModel(h.db, h.address, h.claim, h.request, h.port, options)).rejects.toThrow(movement === "revision" ? "production revision or status conflict" : "stale or expired lease");
    const first = await firstOperation(h);
    expect(first).toMatchObject({ state: "not_submitted", actualMicros: 0 });
    if (movement === "revision") expect(first.dispatchNonce).toBeNull();
    else expect(first).toMatchObject({ dispatchConsumed: false, dispatchNonce: expect.any(String) });
    expect((await h.budget.getProductionBudget(h.address.productionId))?.reservedMicros).toBe(0);
    expect(warning.mock.calls).toEqual([]);
    expect(h.gemini.generations).toHaveLength(0);
    const claim = movement === "revision" ? { lease: h.claim.lease, expectedRevision: 1 } : await reclaim(h, now + 300_000);
    await callStudioModel(h.db, h.address, claim, h.request, h.port, { ...h.options, clock: () => now });
    const entries = await readOperationLedger(h.db, h.address.accountId, h.address.productionId);
    expect(entries).toHaveLength(2);
    expect((await h.db.get<ProviderOperation>(hostedOperationPath(h.address.accountId, entries[1]!.operationId)))?.state).toBe("settled");
    expect((await h.budget.getProductionBudget(h.address.productionId))?.reservedMicros).toBe(0);
    expect(h.gemini.generations).toHaveLength(1);
   } finally { warning.mockRestore(); }
  }
 });

 test("a consumed permit is never zero-settled even when a stale read says unconsumed", async () => {
  const h = await harness({ address: "library", keys: ["gemini"], models: [GEMINI] });
  let now = NOW_MS, stale = false, lost = false;
  const db: StateDatabase = {
   async get<T>(path: string): Promise<T | null> {
    const value = await h.db.get<T>(path);
    if (stale && path.includes("/operations/") && value !== null && typeof value === "object") {
     stale = false;
     return { ...value, dispatchConsumed: false };
    }
    return value;
   },
   listActions: (accountKey, productionId) => h.db.listActions(accountKey, productionId),
   async transaction<T>(body: (tx: StateTransaction) => Promise<T>): Promise<T> {
    let consumed = false;
    const value = await h.db.transaction((tx) => body({
     get: <V>(path: string) => tx.get<V>(path),
     create: (path, data) => tx.create(path, data),
     set: (path, data) => {
      if (path.includes("/operations/") && data !== null && typeof data === "object" && "state" in data && data.state === "dispatching" && "dispatchConsumed" in data && data.dispatchConsumed === true) consumed = true;
      tx.set(path, data);
     },
     delete: (path) => tx.delete(path),
    }));
    if (consumed && !lost) { lost = true; stale = true; now = h.claim.lease.expiresAtMs; throw new Error("the consume acknowledgement was lost"); }
    return value;
   },
  };
  const warning = spyOn(console, "warn").mockImplementation(() => { });
  try {
   await expect(callStudioModel(db, h.address, h.claim, h.request, h.port, { ...h.options, clock: () => now })).rejects.toThrow("the consume acknowledgement was lost");
   const operation = await firstOperation(h);
   expect(operation).toMatchObject({ state: "dispatching", dispatchConsumed: true });
   expect((await h.budget.getProductionBudget(h.address.productionId))?.reservedMicros).toBe(operation.maximumMicros);
   expect(warning.mock.calls).toEqual([[JSON.stringify({ event: "studio_model_reservation_release_failed", count: 1, operationId: operation.id })]]);
   expect(h.gemini.generations).toHaveLength(0);
   const next = await reclaim(h, now + 300_000);
   await expect(callStudioModel(h.db, h.address, next, h.request, h.port, { ...h.options, clock: () => now })).rejects.toMatchObject({ code: "submission_unknown", operationId: operation.id });
   expect((await firstOperation(h)).state).toBe("unknown");
   expect((await h.budget.getProductionBudget(h.address.productionId))?.reservedMicros).toBe(operation.maximumMicros);
   expect(h.gemini.generations).toHaveLength(0);
  } finally { warning.mockRestore(); }
 });

 test("a release refuses a foreign permit issued after its stale reserved read", async () => {
  const h = await harness({ address: "library", keys: ["gemini"], models: [GEMINI] });
  let reads = 0, admitted = false, armed = false;
  const authority: OperationAuthority = {
   quote: async () => { throw new Error("not used"); },
   dispatch: async () => { },
   cost: async () => { throw new Error("not used"); },
  };
  const foreign = new OperationRepository(h.db, h.address.accountId, { clock: () => NOW_MS, maxClockSkewMs: 0, authority });
  const db: StateDatabase = {
   async get<T>(path: string): Promise<T | null> {
    const snapshot = await h.db.get<T>(path);
    if (armed && path.includes("/operations/") && snapshot !== null) {
     armed = false;
     const operation = await firstOperation(h);
     await foreign.authorizeDispatch({ operationId: operation.id, productionId: h.address.productionId, expectedRevision: h.claim.expectedRevision, lease: h.claim.lease });
    }
    return snapshot;
   },
   listActions: (accountKey, productionId) => h.db.listActions(accountKey, productionId),
   transaction: (body) => h.db.transaction(body),
  };
  const options = {
   ...h.options,
   keys: async (account: string, provider: string) => { if (++reads === 3) admitted = true; return h.options.keys(account, provider); },
   callerGuard: async () => { if (admitted) { armed = true; throw new Error("the caller moved"); } },
  };
  const warning = spyOn(console, "warn").mockImplementation(() => { });
  try {
   await expect(callStudioModel(db, h.address, h.claim, h.request, h.port, options)).rejects.toThrow("the caller moved");
   const operation = await firstOperation(h);
   expect(operation).toMatchObject({ state: "dispatching", dispatchConsumed: false, dispatchNonce: expect.any(String) });
   expect((await h.budget.getProductionBudget(h.address.productionId))?.reservedMicros).toBe(operation.maximumMicros);
   expect(warning.mock.calls).toEqual([[JSON.stringify({ event: "studio_model_reservation_release_failed", count: 1, operationId: operation.id })]]);
   expect(h.gemini.generations).toHaveLength(0);
  } finally { warning.mockRestore(); }
 });

 test("a release refuses changed admitted terms and preserves the key error", async () => {
  for (const field of ["quoteDigest", "transportDigest", "credentialRevision"] as const) {
   const h = await harness({ address: "library", keys: ["gemini"], models: [GEMINI] });
   let reads = 0;
   const options = {
    ...h.options, keys: async (account: string, provider: string) => {
     if (++reads === 3) {
      const operation = await firstOperation(h);
      const changed = field === "credentialRevision" ? { ...operation, credentialRevision: operation.credentialRevision + 1 }
       : { ...operation, [field]: `${operation[field]}-changed` };
      await h.db.transaction(async (tx) => { tx.set(hostedOperationPath(h.address.accountId, operation.id), changed); });
      throw new Error("vault unavailable");
     }
     return h.options.keys(account, provider);
    },
   };
   const warning = spyOn(console, "warn").mockImplementation(() => { });
   try {
    await expect(callStudioModel(h.db, h.address, h.claim, h.request, h.port, options)).rejects.toThrow("vault unavailable");
    const operation = await firstOperation(h);
    expect(operation.state).toBe("reserved");
    expect((await h.budget.getProductionBudget(h.address.productionId))?.reservedMicros).toBe(operation.maximumMicros);
    expect(warning.mock.calls).toEqual([[JSON.stringify({ event: "studio_model_reservation_release_failed", count: 1, operationId: operation.id })]]);
    expect(h.gemini.generations).toHaveLength(0);
   } finally { warning.mockRestore(); }
  }
 });

 test("an unacknowledged permit stays held for recovery and is not released by this call", async () => {
  const h = await harness({ address: "library", keys: ["gemini"], models: [GEMINI] });
  let lost = false;
  const db: StateDatabase = {
   get: <T>(path: string) => h.db.get<T>(path),
   listActions: (accountKey, productionId) => h.db.listActions(accountKey, productionId),
   async transaction<T>(body: (tx: StateTransaction) => Promise<T>): Promise<T> {
    let issued = false;
    const value = await h.db.transaction((tx) => body({
     get: <V>(path: string) => tx.get<V>(path),
     create: (path, data) => tx.create(path, data),
     set: (path, data) => {
      if (path.includes("/operations/") && data !== null && typeof data === "object" && "state" in data && data.state === "dispatching" && "dispatchConsumed" in data && data.dispatchConsumed === false) issued = true;
      tx.set(path, data);
     },
     delete: (path) => tx.delete(path),
    }));
    if (issued && !lost) { lost = true; throw new Error("the permit acknowledgement was lost"); }
    return value;
   },
  };
  const warning = spyOn(console, "warn").mockImplementation(() => { });
  try {
   await expect(callStudioModel(db, h.address, h.claim, h.request, h.port, h.options)).rejects.toThrow("the permit acknowledgement was lost");
   const operation = await firstOperation(h);
   expect(operation).toMatchObject({ state: "dispatching", dispatchConsumed: false, dispatchNonce: expect.any(String) });
   expect((await h.budget.getProductionBudget(h.address.productionId))?.reservedMicros).toBe(operation.maximumMicros);
   expect(warning.mock.calls).toEqual([]);
   expect(h.gemini.generations).toHaveLength(0);
   const claim = await reclaim(h);
   await callStudioModel(h.db, h.address, claim, h.request, h.port, h.options);
   expect((await firstOperation(h)).state).toBe("not_submitted");
   expect((await h.budget.getProductionBudget(h.address.productionId))?.reservedMicros).toBe(0);
   expect(h.gemini.generations).toHaveLength(1);
  } finally { warning.mockRestore(); }
 });

 test("readmission uses only its own step's ceiling, not a more expensive earlier action step", async () => {
  const h = await harness({ address: "library", keys: ["gemini"], models: [GEMINI] });
  const a = await callStudioModel(h.db, h.address, h.claim, { ...h.request, maxOutputTokens: 8192 }, h.port, { ...h.options, logicalStepId: "step-a" });
  let revision = "before", reads = 0;
  const options = {
   ...h.options, logicalStepId: "step-b", catalog: () => ({ ...h.catalog, revision }), keys: async (account: string, provider: string) => {
    if (++reads === 3) revision = "after";
    return h.options.keys(account, provider);
   }
  };
  const port: StudioModelPort = {
   ...h.port, factsOf(provider, model) {
    const facts = h.port.factsOf(provider, model);
    return facts && revision === "after" ? { ...facts, rates: { ...facts.rates, outputMicros: facts.rates.outputMicros * 3 } } : facts;
   }
  };
  await expect(callStudioModel(h.db, h.address, h.claim, h.request, port, options)).rejects.toBeInstanceOf(StudioAdmissionHeld);
  const entries = await readOperationLedger(h.db, h.address.accountId, h.address.productionId);
  expect(entries).toHaveLength(2);
  const first = await h.db.get<ProviderOperation>(hostedOperationPath(h.address.accountId, a.operationId));
  const second = await h.db.get<ProviderOperation>(hostedOperationPath(h.address.accountId, entries[1]!.operationId));
  expect(second?.state).toBe("not_submitted");
  expect(second!.maximumMicros).toBeLessThan(first!.maximumMicros);
  expect(h.gemini.generations).toHaveLength(1);
 });

 test("an earlier inexpensive action step does not shrink a later step's readmission ceiling", async () => {
  const h = await harness({ address: "library", keys: ["gemini"], models: [GEMINI] });
  await callStudioModel(h.db, h.address, h.claim, h.request, h.port, { ...h.options, logicalStepId: "step-a" });
  let revision = "before", reads = 0;
  const options = {
   ...h.options, logicalStepId: "step-b", catalog: () => ({ ...h.catalog, revision }), keys: async (account: string, provider: string) => {
    if (++reads === 3) revision = "after";
    return h.options.keys(account, provider);
   }
  };
  const result = await callStudioModel(h.db, h.address, h.claim, { ...h.request, maxOutputTokens: 8192 }, h.port, options);
  const entries = await readOperationLedger(h.db, h.address.accountId, h.address.productionId);
  expect(entries).toHaveLength(3);
  const previous = await h.db.get<ProviderOperation>(hostedOperationPath(h.address.accountId, entries[1]!.operationId));
  const settled = await h.db.get<ProviderOperation>(hostedOperationPath(h.address.accountId, result.operationId));
  expect(previous?.state).toBe("not_submitted");
  expect(settled?.state).toBe("settled");
  expect(settled!.maximumMicros).toBeLessThanOrEqual(previous!.maximumMicros);
  expect(h.gemini.generations).toHaveLength(2);
 });

 test("file deletion failures preserve both a settled answer and submission_unknown without logging secrets", async () => {
  for (const lost of [false, true]) {
   const h = await harness({ keys: ["gemini"], models: [GEMINI] });
   if (lost) h.gemini.inject("gemini.generate-content", { kind: "network_after_accept" });
   const port: StudioModelPort = { ...h.port, async delete() { throw new Error(`secret ${GEMINI_FAKE_API_KEY}`); } };
   const warning = spyOn(console, "warn").mockImplementation(() => { });
   try {
    if (lost) {
     await expect(callStudioModel(h.db, h.address, h.claim, video(h.request), port, h.options)).rejects.toMatchObject({ code: "submission_unknown" });
    } else {
     const result = await callStudioModel(h.db, h.address, h.claim, video(h.request), port, h.options);
     expect(result.answer).toEqual(ANSWER);
     expect((await h.db.get<ProviderOperation>(hostedOperationPath(h.address.accountId, result.operationId)))?.state).toBe("settled");
    }
    const [entry] = await readOperationLedger(h.db, h.address.accountId, h.address.productionId);
    expect(warning.mock.calls).toEqual([[JSON.stringify({ event: "studio_model_file_cleanup_failed", count: 1, operationId: entry!.operationId })]]);
    expect(JSON.stringify(warning.mock.calls)).not.toContain(GEMINI_FAKE_API_KEY);
    expect(h.gemini.generations).toHaveLength(1);
   } finally { warning.mockRestore(); }
  }
 });

 test("a response arriving after the claim changes cannot acknowledge a finished unknown hold", async () => {
  const h = await harness({ address: "library", keys: ["gemini"], models: [GEMINI] });
  const returned = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  const port: StudioModelPort = {
   ...h.port, async send(call, options) {
    const result = await h.port.send(call, options);
    returned.resolve();
    await resume.promise;
    return result;
   }
  };
  const oldCall = callStudioModel(h.db, h.address, h.claim, h.request, port, h.options);
  await returned.promise;
  const entries = await readOperationLedger(h.db, h.address.accountId, h.address.productionId);
  const next = await reclaim(h);
  await expect(callStudioModel(h.db, h.address, next, h.request, h.port, h.options)).rejects.toMatchObject({ code: "submission_unknown" });
  resume.resolve();
  await expect(oldCall).rejects.toThrow("stale or expired lease");
  const operation = await h.db.get<ProviderOperation>(hostedOperationPath(h.address.accountId, entries[0]!.operationId));
  expect(operation?.state).toBe("unknown");
  expect(operation?.providerJobId).toBeNull();
  expect((await h.budget.getProductionBudget(h.address.productionId))?.reservedMicros).toBeGreaterThan(0);
  expect(h.gemini.generations).toHaveLength(1);
 });

 test("late results under a stale claim cannot change acknowledged or unknown operations, budgets or evidence", async () => {
  for (const state of ["acknowledged", "unknown"] as const) {
   const h = await harness({ address: "library", keys: ["gemini"], models: [GEMINI] });
   const orphan = await seedOrphan(h, "consumed");
   const live = await h.db.get<ProviderOperation>(hostedOperationPath(h.address.accountId, orphan.id));
   if (!live?.dispatchNonce) throw new Error("missing dispatch nonce");
   const permit = { operationId: orphan.id, nonce: live.dispatchNonce };
   let costReads = 0;
   const authority: OperationAuthority = {
    quote: async () => { throw new Error("not used"); },
    dispatch: async () => { throw new Error("not used"); },
    cost: async (_tx, _operation, evidenceDigest) => { costReads++; return { basis: "metered_list_price", micros: 1, evidenceDigest }; },
   };
   const repo = new OperationRepository(h.db, h.address.accountId, { clock: () => NOW_MS, maxClockSkewMs: 0, authority });
   if (state === "acknowledged") await repo.recordAcknowledgement(permit, "provider-job", "ack-digest");
   const next = await reclaim(h);
   let replacement: unknown;
   try { await callStudioModel(h.db, h.address, next, h.request, h.port, h.options); } catch (error) { replacement = error; }
   expect(replacement).toMatchObject({ code: "submission_unknown", operationId: orphan.id });
   const guard = async (tx: StateTransaction) => {
    assertStudioLease(await tx.get<Action>(hostedActionPath(h.address.accountId, h.claim.lease.actionId)), h.claim.lease, h.address.productionId, NOW_MS, 0);
   };
   await expect(repo.recordResultPendingCost(permit, "late-result", { guard })).rejects.toThrow("stale or expired lease");
   await expect(repo.recordResultAndAccount(permit, "late-result", "late-evidence", { guard })).rejects.toThrow("stale or expired lease");
   const saved = await h.db.get<ProviderOperation>(hostedOperationPath(h.address.accountId, orphan.id));
   expect(saved?.state).toBe(state);
   expect(saved?.resultDigest).toBeNull();
   expect(saved?.costEvidenceDigest).toBeNull();
   expect(saved?.actualMicros).toBeNull();
   expect((await h.budget.getProductionBudget(h.address.productionId))?.reservedMicros).toBe(orphan.maximumMicros);
   expect((await h.budget.getProductionBudget(h.address.productionId))?.spentMicros).toBe(0);
   expect(costReads).toBe(0);
   expect(await readOperationLedger(h.db, h.address.accountId, h.address.productionId)).toHaveLength(1);
   expect(h.gemini.generations).toHaveLength(0);
  }
 });

 test("model result and settlement commits both recheck the claim after acknowledgement", async () => {
  for (const boundary of ["acknowledged", "result_ready", "usage_evidence"] as const) {
   const h = await harness({ address: "library", keys: ["gemini"], models: [GEMINI] });
   let switched = false, evidenceWrites = 0, evidencePath = "";
   const db: StateDatabase = {
    get: <T>(path: string) => h.db.get<T>(path),
    listActions: (accountKey, productionId) => h.db.listActions(accountKey, productionId),
    transaction: async <T>(body: (tx: StateTransaction) => Promise<T>) => {
     let reached = false;
     const result = await h.db.transaction((tx) => body({
      get: <V>(path: string) => tx.get<V>(path),
      create: (path, value) => {
       if (path.includes("/interpretationUsage/")) {
        evidenceWrites++;
        evidencePath = path;
        if (!switched && boundary === "usage_evidence") reached = true;
       }
       tx.create(path, value);
      },
      set: (path, value) => {
       if (!switched && path.includes("/operations/") && value !== null && typeof value === "object" && !Array.isArray(value) && "state" in value && value.state === boundary) reached = true;
       tx.set(path, value);
      },
      delete: (path) => tx.delete(path),
     }));
     if (reached) { switched = true; await reclaim(h); }
     return result;
    },
   };
   await expect(callStudioModel(db, h.address, h.claim, h.request, h.port, h.options)).rejects.toThrow("stale or expired lease");
   const entries = await readOperationLedger(h.db, h.address.accountId, h.address.productionId);
   const saved = await h.db.get<ProviderOperation>(hostedOperationPath(h.address.accountId, entries[0]!.operationId));
   expect(saved?.state).toBe(boundary === "usage_evidence" ? "result_ready" : boundary);
   expect(saved?.costEvidenceDigest).toBeNull();
   expect(saved?.actualMicros).toBeNull();
   expect(evidenceWrites).toBe(boundary === "usage_evidence" ? 1 : 0);
   if (boundary === "usage_evidence") {
    const evidence = await h.db.get<unknown>(evidencePath);
    expect(evidence).not.toBeNull();
    expect(JSON.stringify(evidence)).not.toContain("proposed");
    expect(JSON.stringify(evidence)).not.toContain(h.request.instructions);
   }
   expect((await h.budget.getProductionBudget(h.address.productionId))?.reservedMicros).toBe(saved!.maximumMicros);
   expect((await h.budget.getProductionBudget(h.address.productionId))?.spentMicros).toBe(0);
   expect(h.gemini.generations).toHaveLength(1);
  }
 });

 test("missing model usage is recorded as an unreported hold for either provider", async () => {
  for (const model of [OPENAI, GEMINI]) {
   const h = await harness({ keys: [model.provider], models: [model] });
   const id = await failedModelCall(h, withUsage(h.port, "missing"));
   const hold = await readStudioSettlementHold(h.db, h.address.accountId, id);
   expect(hold?.reason).toBe("unreported");
   expect(hold?.evidenceDigest).toMatch(/^sha256:[a-f0-9]{64}$/);
   const path = `hostedAccounts/${hostedAccountKey(h.address.accountId)}/studioModelUsageEvidence/${hold!.evidenceDigest.slice(7)}`;
   const evidence = await h.db.get<Record<string, unknown>>(path);
   expect(evidence).toMatchObject({ format: "studio-model-usage-evidence-v1", accountId: h.address.accountId, productionId: h.address.productionId, operationId: id, provider: model.provider, model: model.model, reason: "unreported", usage: { present: false } });
   expect(studioDigest(evidence)).toBe(hold!.evidenceDigest);
   expect(JSON.stringify(evidence)).not.toContain("proposed");
   expect(JSON.stringify(evidence)).not.toContain(KEY[model.provider]);
   expect((await h.budget.getProductionBudget(h.address.productionId))?.reservedMicros).toBeGreaterThan(0);
  }
 });

 test("served but unrateable model usage is retained exactly and exposed as unrated", async () => {
  for (const model of [OPENAI, GEMINI]) {
   const h = await harness({ keys: [model.provider], models: [model] });
   const id = await failedModelCall(h, withUsage(h.port, "unrateable"));
   const hold = await readStudioSettlementHold(h.db, h.address.accountId, id);
   expect(hold?.reason).toBe("unrated");
   const evidence = await h.db.get<Record<string, unknown>>(`hostedAccounts/${hostedAccountKey(h.address.accountId)}/studioModelUsageEvidence/${hold!.evidenceDigest.slice(7)}`);
   expect(evidence).toMatchObject({ operationId: id, provider: model.provider, reason: "unrated", usage: { present: true, value: { promptTokenCount: 42, unsupportedCharge: { units: 17, currency: "USD" } } } });
   expect(studioDigest(evidence)).toBe(hold!.evidenceDigest);
   expect(JSON.stringify(evidence)).not.toContain("proposed");
   expect(JSON.stringify(evidence)).not.toContain(KEY[model.provider]);
  }
 });

 test("a present null or array usage is preserved and is not mistaken for missing usage", async () => {
  for (const kind of ["null", "array"] as const) {
   const h = await harness({ keys: ["gemini"], models: [GEMINI] });
   const id = await failedModelCall(h, withUsage(h.port, kind));
   const hold = await readStudioSettlementHold(h.db, h.address.accountId, id);
   expect(hold?.reason).toBe("unrated");
   const evidence = await h.db.get<{ usage: unknown }>(`hostedAccounts/${hostedAccountKey(h.address.accountId)}/studioModelUsageEvidence/${hold!.evidenceDigest.slice(7)}`);
   expect(evidence?.usage).toEqual({ present: true, value: kind === "null" ? null : [1, { nested: "unexpected" }] });
  }
 });

 for (const literal of ["9007199254740993", "1e400", "9007199254740991.1"] as const) test(`unrepresentable usage number ${literal} is withheld rather than changed`, async () => {
  for (const model of [OPENAI, GEMINI]) {
   const h = await harness({ keys: [model.provider], models: [model] });
   const id = await failedModelCall(h, withNumericUsage(h.port, literal));
   const hold = await readStudioSettlementHold(h.db, h.address.accountId, id);
   expect(hold?.reason).toBe("unrated");
   const evidence = await h.db.get<Record<string, unknown>>(`hostedAccounts/${hostedAccountKey(h.address.accountId)}/studioModelUsageEvidence/${hold!.evidenceDigest.slice(7)}`);
   expect(evidence?.usage).toEqual({ present: true, withheld: "unrepresentable" });
   expect(JSON.stringify(evidence)).not.toContain("9007199254740992");
  }
 });

 test("round-trippable usage numbers keep their actual values", async () => {
  for (const literal of ["0.1", "1.20e2", "[1,2e1,0.0001]"] as const) {
   const h = await harness({ keys: ["gemini"], models: [GEMINI] });
   const id = await failedModelCall(h, withNumericUsage(h.port, literal));
   const hold = await readStudioSettlementHold(h.db, h.address.accountId, id);
   const evidence = await h.db.get<{ usage: unknown }>(`hostedAccounts/${hostedAccountKey(h.address.accountId)}/studioModelUsageEvidence/${hold!.evidenceDigest.slice(7)}`);
   expect(evidence?.usage).toEqual({ present: true, value: { unpriced: JSON.parse(literal) } });
  }
 });

 test("a credential echoed inside usage is withheld while the owner can settle", async () => {
  for (const kind of ["unsafe", "escaped"] as const) {
   const h = await harness({ keys: ["gemini"], models: [GEMINI] });
   const id = await failedModelCall(h, withUsage(h.port, kind));
   const hold = await readStudioSettlementHold(h.db, h.address.accountId, id);
   expect(hold?.reason).toBe("unrated");
   const evidence = await h.db.get<Record<string, unknown>>(`hostedAccounts/${hostedAccountKey(h.address.accountId)}/studioModelUsageEvidence/${hold!.evidenceDigest.slice(7)}`);
   expect(evidence).toMatchObject({ reason: "unrated", usage: { present: true, withheld: "credential" } });
   expect(JSON.stringify({ evidence, hold })).not.toContain(GEMINI_FAKE_API_KEY);
  }
 });

 for (const location of ["id", "usage", "answer"] as const) test(`an escaped credential in the response ${location} is never retained or returned`, async () => {
  for (const model of [OPENAI, GEMINI]) {
   const h = await harness({ keys: [model.provider], models: [model] });
   const port = withEscapedCredential(h.port, location);
   const writes: string[] = [];
   const db: StateDatabase = {
    get: <T>(path: string) => h.db.get<T>(path),
    listActions: (accountKey, productionId) => h.db.listActions(accountKey, productionId),
    transaction: <T>(body: (tx: StateTransaction) => Promise<T>) => h.db.transaction((tx) => body({
     get: <V>(path: string) => tx.get<V>(path),
     create: (path, value) => { writes.push(JSON.stringify(value)); tx.create(path, value); },
     set: (path, value) => { writes.push(JSON.stringify(value)); tx.set(path, value); },
     delete: (path) => tx.delete(path),
    })),
   };
   const warning = spyOn(console, "warn").mockImplementation(() => { });
   try {
    let refused: unknown;
    try { await callStudioModel(db, h.address, h.claim, h.request, port, h.options); } catch (error) { refused = error; }
    expect(refused).toBeInstanceOf(StudioModelCallRefused);
    expect(refused).toMatchObject({ code: "cost_unknown" });
    const id = (refused as StudioModelCallRefused).operationId;
    const hold = await readStudioSettlementHold(h.db, h.address.accountId, id);
    expect(hold?.reason).toBe("unrated");
    const evidence = await h.db.get<Record<string, unknown>>(`hostedAccounts/${hostedAccountKey(h.address.accountId)}/studioModelUsageEvidence/${hold!.evidenceDigest.slice(7)}`);
    expect(evidence).toMatchObject({ usage: { present: true, withheld: "credential" } });
    const operation = await h.db.get<ProviderOperation>(hostedOperationPath(h.address.accountId, id));
    expect(operation?.state).toBe("result_ready");
    expect(operation?.providerJobId).toBe("withheld");
    const secret = KEY[model.provider];
    const escaped = [...secret].map((char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`).join("");
    expect(JSON.stringify({ operation, hold, evidence, writes, logs: warning.mock.calls, refused })).not.toContain(secret);
    expect(JSON.stringify({ operation, hold, evidence, writes, logs: warning.mock.calls, refused })).not.toContain(escaped);
    const before = writes.length;
    await expect(callStudioModel(db, h.address, h.claim, h.request, port, h.options)).rejects.toMatchObject({ code: "submission_unknown" });
    expect(writes).toHaveLength(before);
    expect(model.provider === "openai" ? h.openai.generations : h.gemini.generations).toHaveLength(1);
   } finally { warning.mockRestore(); }
  }
 });

 test("rateable model usage settles without a hold", async () => {
  const h = await harness({ keys: ["gemini"], models: [GEMINI] });
  const result = await callStudioModel(h.db, h.address, h.claim, h.request, h.port, h.options);
  expect(await readStudioSettlementHold(h.db, h.address.accountId, result.operationId)).toBeNull();
  expect((await h.db.get<ProviderOperation>(hostedOperationPath(h.address.accountId, result.operationId)))?.state).toBe("settled");
  expect((await h.budget.getProductionBudget(h.address.productionId))?.reservedMicros).toBe(0);
 });

 test("replaying a cost-unknown model step creates no second operation or hold", async () => {
  const h = await harness({ keys: ["gemini"], models: [GEMINI] });
  const port = withUsage(h.port, "missing");
  const id = await failedModelCall(h, port);
  const hold = await readStudioSettlementHold(h.db, h.address.accountId, id);
  expect(hold?.reason).toBe("unreported");
  const before = { operation: await h.db.get(hostedOperationPath(h.address.accountId, id)), index: await h.db.get(hostedActionOperationIndexPath(h.address.accountId, h.claim.lease.actionId)), budget: await h.budget.getProductionBudget(h.address.productionId) };
  await expect(callStudioModel(h.db, h.address, h.claim, h.request, port, h.options)).rejects.toMatchObject({ code: "submission_unknown" });
  expect(await readStudioSettlementHold(h.db, h.address.accountId, id)).toEqual(hold);
  expect({ operation: await h.db.get(hostedOperationPath(h.address.accountId, id)), index: await h.db.get(hostedActionOperationIndexPath(h.address.accountId, h.claim.lease.actionId)), budget: await h.budget.getProductionBudget(h.address.productionId) }).toEqual(before);
  expect(h.gemini.generations).toHaveLength(1);
 });

 test("a failed evidence write cannot leave a result without its settlement hold", async () => {
  const h = await harness({ keys: ["gemini"], models: [GEMINI] });
  const db: StateDatabase = {
   get: <T>(path: string) => h.db.get<T>(path),
   listActions: (accountKey, productionId) => h.db.listActions(accountKey, productionId),
   transaction: <T>(body: (tx: StateTransaction) => Promise<T>) => h.db.transaction((tx) => body({
    get: <V>(path: string) => tx.get<V>(path),
    create: (path, value) => {
     if (path.includes("/studioModelUsageEvidence/")) throw new Error("evidence store unavailable");
     tx.create(path, value);
    },
    set: (path, value) => tx.set(path, value),
    delete: (path) => tx.delete(path),
   })),
  };
  await expect(callStudioModel(db, h.address, h.claim, h.request, withUsage(h.port, "missing"), h.options)).rejects.toThrow("evidence store unavailable");
  const [entry] = await readOperationLedger(h.db, h.address.accountId, h.address.productionId);
  const operation = await h.db.get<ProviderOperation>(hostedOperationPath(h.address.accountId, entry!.operationId));
  expect(operation?.state).toBe("dispatching");
  expect(operation?.providerJobId).toBeNull();
  expect(operation?.resultDigest).toBeNull();
  expect(await readStudioSettlementHold(h.db, h.address.accountId, entry!.operationId)).toBeNull();
  expect((await h.budget.getProductionBudget(h.address.productionId))?.reservedMicros).toBe(operation!.maximumMicros);
  expect(h.gemini.generations).toHaveLength(1);
 });

 test("a stale worker cannot record a missing-usage hold or result", async () => {
  const h = await harness({ keys: ["gemini"], models: [GEMINI] });
  const returned = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  const base = withUsage(h.port, "missing");
  const port: StudioModelPort = {
   ...base, async send(call, options) {
    const outcome = await base.send(call, options);
    returned.resolve();
    await resume.promise;
    return outcome;
   }
  };
  const run = callStudioModel(h.db, h.address, h.claim, h.request, port, h.options);
  await returned.promise;
  const [entry] = await readOperationLedger(h.db, h.address.accountId, h.address.productionId);
  const next = await reclaim(h);
  await expect(callStudioModel(h.db, h.address, next, h.request, h.port, h.options)).rejects.toMatchObject({ code: "submission_unknown" });
  resume.resolve();
  await expect(run).rejects.toThrow("stale or expired lease");
  expect(await readStudioSettlementHold(h.db, h.address.accountId, entry!.operationId)).toBeNull();
  const operation = await h.db.get<ProviderOperation>(hostedOperationPath(h.address.accountId, entry!.operationId));
  expect(operation?.state).toBe("unknown");
  expect(operation?.resultDigest).toBeNull();
 });

 test("owner settlement closes the reservation and removes the usage hold", async () => {
  for (const kind of ["missing", "unrateable", "unsafe", "escaped"] as const) {
   const h = await harness({ keys: ["gemini"], models: [GEMINI] });
   const id = await failedModelCall(h, withUsage(h.port, kind));
   const hold = await readStudioSettlementHold(h.db, h.address.accountId, id);
   expect(hold?.reason).toBe(kind === "missing" ? "unreported" : "unrated");
   if (kind === "unsafe" || kind === "escaped") {
    const evidence = await h.db.get<Record<string, unknown>>(`hostedAccounts/${hostedAccountKey(h.address.accountId)}/studioModelUsageEvidence/${hold!.evidenceDigest.slice(7)}`);
    expect(evidence).toMatchObject({ reason: "unrated", usage: { present: true, withheld: "credential" } });
    expect(JSON.stringify({ evidence, hold })).not.toContain(GEMINI_FAKE_API_KEY);
    expect(JSON.stringify(evidence)).not.toContain(GEMINI_FAKE_API_KEY.split("").map((char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`).join(""));
   }
   await h.db.transaction(async (tx) => {
    const path = hostedActionPath(h.address.accountId, h.claim.lease.actionId);
    const action = await tx.get<Action>(path);
    if (!action) throw new Error("missing action");
    tx.set(path, { ...action, status: "failed" });
   });
   const actor = { kind: "person" as const, accountId: h.address.accountId };
   const opts = { authority: personAccountAuthority, clock: () => NOW_MS };
   const challenge = await prepareOwnerAct(h.db, h.address.accountId, { actor, act: { kind: "write_off", operationId: id } }, opts);
   const record = { challengeId: challenge.challengeId, actor, response: "approved" };
   const recordOpts = { ...opts, verifier: { verify: async () => ({ credentialId: "test-passkey" }) } };
   await recordOwnerAct(h.db, h.address.accountId, record, recordOpts);
   const settled = await h.db.get<ProviderOperation>(hostedOperationPath(h.address.accountId, id));
   expect(settled?.state).toBe("settled");
   expect((await h.budget.getProductionBudget(h.address.productionId))?.reservedMicros).toBe(0);
   expect((await h.budget.getProductionBudget(h.address.productionId))?.spentMicros).toBe(settled!.maximumMicros);
   expect(await readStudioSettlementHold(h.db, h.address.accountId, id)).toBeNull();
   await expect(recordOwnerAct(h.db, h.address.accountId, record, recordOpts)).rejects.toMatchObject({ code: "consumed" });
   expect((await h.budget.getProductionBudget(h.address.productionId))?.spentMicros).toBe(settled!.maximumMicros);
  }
 });

 test("an unreadable returned receipt is marked unknown and never resent", async () => {
  for (const kind of ["bad_json", "not_object"] as const) {
   const h = await harness({ keys: ["openai"], models: [OPENAI] });
   const port = withUsage(h.port, kind);
   let error: unknown;
   try { await callStudioModel(h.db, h.address, h.claim, h.request, port, h.options); } catch (caught) { error = caught; }
   expect(error).toMatchObject({ code: "submission_unknown" });
   const id = (error as StudioModelCallRefused).operationId;
   expect((await h.db.get<ProviderOperation>(hostedOperationPath(h.address.accountId, id)))?.state).toBe("unknown");
   expect((await h.budget.getProductionBudget(h.address.productionId))?.reservedMicros).toBeGreaterThan(0);
   expect(await readStudioSettlementHold(h.db, h.address.accountId, id)).toBeNull();
   await expect(callStudioModel(h.db, h.address, h.claim, h.request, port, h.options)).rejects.toMatchObject({ code: "submission_unknown" });
   expect(h.openai.generations).toHaveLength(1);
  }
 });
});

/** Routes the real adapter over a socket, then hands only loopback bytes to the existing vendor fake. */
function modelLoopback(fake: FetchImpl, provider: "openai" | "gemini", processing = false, afterFinalize?: () => Promise<void>) {
 const host = provider === "openai" ? "api.openai.com" : "generativelanguage.googleapis.com";
 const requests: { method: string; path: string }[] = [];
 const server = Bun.serve({
  hostname: "127.0.0.1", port: 0, async fetch(request) {
   const url = new URL(request.url);
   requests.push({ method: request.method, path: url.pathname });
   const body = request.method === "GET" || request.method === "DELETE" ? undefined : new Uint8Array(await request.arrayBuffer());
   const response = await fake(`https://${host}${url.pathname}${url.search}`, { method: request.method, headers: request.headers, ...(body === undefined ? {} : { body }) });
   if (processing && request.method === "POST" && url.pathname.startsWith("/upload/v1beta/files/fake-") && response.ok) {
    const data = await response.json() as { file: { state: string } };
    data.file.state = "PROCESSING";
    return Response.json(data);
   }
   return response;
  }
 });
 const localFetch = bindLoopbackFetch(`https://${host}`, server.url);
 const fetchImpl: FetchImpl = async (input, init) => {
  const target = new URL(input instanceof Request ? input.url : String(input));
  const response = await localFetch(input, init);
  const method = init?.method ?? (input instanceof Request ? input.method : "GET");
  if (afterFinalize && method === "POST" && target.pathname.startsWith("/upload/v1beta/files/fake-")) await afterFinalize();
  return response;
 };
 return { fetchImpl, requests, close: () => server.stop(true) };
}

function trackModelWrites(memory: StateDatabase) {
 let writes = 0;
 const db: StateDatabase = {
  get: (path) => memory.get(path),
  listActions: (accountId, productionId) => memory.listActions(accountId, productionId),
  transaction: (body) => memory.transaction((tx) => body({
   get: <T>(path: string) => tx.get<T>(path),
   create: <T>(path: string, value: T) => { writes++; tx.create(path, value); },
   set: <T>(path: string, value: T) => { writes++; tx.set(path, value); },
   delete: (path: string) => { writes++; tx.delete(path); },
  })),
 };
 return { db, writes: () => writes };
}

async function holdThenReleaseModel(h: { db: StateDatabase; address: { accountId: string; productionId: string } }): Promise<void> {
 const hold = {
  format: STUDIO_RESUME_HOLD_FORMAT, holdId: "77777777-7777-4777-8777-777777777777",
  archivedAt: new Date(NOW_MS).toISOString(), archivedBy: { kind: "person" as const, accountId: h.address.accountId },
  source: { kind: "legacy_archive_entry" as const },
 };
 await h.db.transaction(async (tx) => { tx.create(studioResumeHoldPath(h.address), { ...hold, state: "held" }); });
 await h.db.transaction(async (tx) => { tx.set(studioResumeHoldPath(h.address), { ...hold, state: "released", release: { previewDigest: `sha256:${"a".repeat(64)}`, at: hold.archivedAt, by: hold.archivedBy }, wake: "done" }); });
}

describe("hosted model count and Files permit wire", () => {
 for (const [provider, model] of [["openai", OPENAI], ["gemini", GEMINI]] as const) {
  test(`${provider}: the active free count and ordinary paid admission reach loopback`, async () => {
   const h = await harness({ keys: [provider], models: [model] });
   const wire = modelLoopback(provider === "openai" ? h.openai.fetch : h.gemini.fetch, provider);
   try {
    const result = await callStudioModel(h.db, h.address, h.claim, h.request, studioModelPortOf(wire.fetchImpl), h.options);
    expect(result.answer).toEqual(ANSWER);
    expect(wire.requests.filter(({ path }) => path.endsWith("/input_tokens") || path.endsWith(":countTokens"))).toHaveLength(1);
    expect(wire.requests.filter(({ path }) => path.endsWith("/responses") || path.endsWith(":generateContent"))).toHaveLength(1);
    expect((await h.db.get<ProviderOperation>(hostedOperationPath(h.address.accountId, result.operationId)))?.state).toBe("settled");
   } finally { wire.close(); }
  });

  test(`${provider}: a held, expired model count cannot reach the socket or reserve`, async () => {
   const h = await harness({ keys: [provider], models: [model] });
   const tracked = trackModelWrites(h.db);
   const wire = modelLoopback(provider === "openai" ? h.openai.fetch : h.gemini.fetch, provider);
   const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
   let now = NOW_MS;
   try {
    const base = studioModelPortOf(wire.fetchImpl);
    const port: StudioModelPort = {
     ...base, count(call, options) {
      return base.count(call, {
       ...options, arm: async (subject) => {
        const permit = await options.arm(subject);
        return { ...permit, authorize: async () => { await permit.authorize(); entered.resolve(); await resume.promise; } };
       }
      });
     }
    };
    const pending = callStudioModel(tracked.db, h.address, h.claim, h.request, port, { ...h.options, clock: () => now });
    await Promise.race([entered.promise, pending.then(() => { throw new Error("model count did not reach the send edge"); })]);
    expect(await h.db.transaction((tx) => studioSendPermitsBlockArchive(tx, h.address, now, 0))).toBe(true);
    now += 30_001;
    await holdThenReleaseModel(h);
    const before = await h.db.get(productionBudgetPath(h.address.accountId, h.address.productionId));
    const permit = await h.db.get(`${hostedProductionPath(h.address.accountId, h.address.productionId)}/studioWork/sendPermits`);
    const snapshot = storedText(h.db), writes = tracked.writes();
    resume.resolve();
    await expect(pending).rejects.toThrow("send permit expired");
    expect(wire.requests).toEqual([]);
    expect(await h.db.get(productionBudgetPath(h.address.accountId, h.address.productionId))).toEqual(before);
    expect(await h.db.get(`${hostedProductionPath(h.address.accountId, h.address.productionId)}/studioWork/sendPermits`)).toEqual(permit);
    expect(await readOperationLedger(h.db, h.address.accountId, h.address.productionId)).toEqual([]);
    expect(storedText(h.db)).toBe(snapshot);
    expect(tracked.writes()).toBe(writes);
   } finally { resume.resolve(); wire.close(); }
  });
 }

 test("a replaced model claim cannot send its previously armed count", async () => {
  const h = await harness({ keys: ["openai"], models: [OPENAI] });
  const tracked = trackModelWrites(h.db), wire = modelLoopback(h.openai.fetch, "openai");
  const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  try {
   const base = studioModelPortOf(wire.fetchImpl);
   const port: StudioModelPort = {
    ...base, count(call, options) {
     return base.count(call, {
      ...options, arm: async (subject) => {
       const permit = await options.arm(subject);
       entered.resolve();
       await resume.promise;
       return permit;
      }
     });
    }
   };
   const pending = callStudioModel(tracked.db, h.address, h.claim, h.request, port, h.options);
   await Promise.race([entered.promise, pending.then(() => { throw new Error("model count did not arm"); })]);
   await h.db.transaction(async (tx) => {
    const path = hostedActionPath(h.address.accountId, h.claim.lease.actionId);
    const action = await tx.get<Action>(path);
    if (!action) throw new Error("model action missing");
    tx.set(path, { ...action, claimId: "replacement", epoch: action.epoch + 1 });
   });
   const writes = tracked.writes(), snapshot = storedText(h.db);
   resume.resolve();
   await expect(pending).rejects.toThrow("stale or expired lease");
   expect(wire.requests).toEqual([]);
   expect(tracked.writes()).toBe(writes);
   expect(storedText(h.db)).toBe(snapshot);
   expect(await readOperationLedger(h.db, h.address.accountId, h.address.productionId)).toEqual([]);
  } finally { resume.resolve(); wire.close(); }
 });

 test("active Gemini upload, polling and cleanup each cross the loopback wire", async () => {
  const h = await harness({ keys: ["gemini"], models: [GEMINI] });
  const wire = modelLoopback(h.gemini.fetch, "gemini", true);
  try {
   const result = await callStudioModel(h.db, h.address, h.claim, video(h.request), studioModelPortOf(wire.fetchImpl), h.options);
   expect(result.answer).toEqual(ANSWER);
   expect(wire.requests.map(({ method, path }) => [method, path])).toEqual([
    ["POST", "/upload/v1beta/files"], ["POST", "/upload/v1beta/files/fake-1"],
    ["GET", "/v1beta/files/fake-1"], ["POST", `/v1beta/models/${GEMINI.model}:countTokens`],
    ["POST", `/v1beta/models/${GEMINI.model}:generateContent`], ["DELETE", "/v1beta/files/fake-1"],
   ]);
   expect(h.gemini.files).toEqual([]);
   expect((await h.db.get<ProviderOperation>(hostedOperationPath(h.address.accountId, result.operationId)))?.state).toBe("settled");
  } finally { wire.close(); }
 });

 test("changed input bytes cannot cross the finalize wire or create a permit", async () => {
  const h = await harness({ keys: ["gemini"], models: [GEMINI] });
  const tracked = trackModelWrites(h.db), wire = modelLoopback(h.gemini.fetch, "gemini");
  const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  const inputBytes = Uint8Array.from(MEDIA);
  try {
   const base = studioModelPortOf(wire.fetchImpl);
   const port: StudioModelPort = {
    ...base, upload(bytes, mediaType, options) {
     return base.upload(bytes, mediaType, {
      ...options, arm: async (subject) => {
       if (subject.operation === "gemini.files.upload") { entered.resolve(); await resume.promise; }
       return options.arm(subject);
      }
     });
    }
   };
   const pending = callStudioModel(tracked.db, h.address, h.claim, video(h.request), port, {
    ...h.options, readInput: async () => inputBytes,
    keys: async (account, provider) => { inputBytes[0] = inputBytes[0]! ^ 1; return h.options.keys(account, provider); },
   });
   await Promise.race([entered.promise, pending.then(() => { throw new Error("upload did not reach finalize"); })]);
   const writes = tracked.writes(), snapshot = storedText(h.db);
   resume.resolve();
   await expect(pending).rejects.toThrow("the model input changed before upload");
   expect(wire.requests).toEqual([{ method: "POST", path: "/upload/v1beta/files" }]);
   expect(h.gemini.files).toEqual([]);
   expect(tracked.writes()).toBe(writes);
   expect(storedText(h.db)).toBe(snapshot);
   expect(await readOperationLedger(h.db, h.address.accountId, h.address.productionId)).toEqual([]);
  } finally { resume.resolve(); wire.close(); }
 });

 for (const phase of ["finalize", "poll"] as const) {
  test(`${phase}: authorization lost after upload leaves the file without an unfenced DELETE`, async () => {
   const h = await harness({ keys: ["gemini"], models: [GEMINI] });
   const tracked = trackModelWrites(h.db);
   const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
   let now = NOW_MS;
   const wire = modelLoopback(h.gemini.fetch, "gemini", true, phase === "finalize" ? async () => { entered.resolve(); await resume.promise; } : undefined);
   const warning = spyOn(console, "warn").mockImplementation(() => { });
   try {
    const base = studioModelPortOf(wire.fetchImpl);
    const port: StudioModelPort = phase === "poll" ? {
     ...base, upload(bytes, mediaType, options) {
      return base.upload(bytes, mediaType, {
       ...options, arm: async (subject) => {
        const permit = await options.arm(subject);
        if (subject.operation === "gemini.files.get") { entered.resolve(); await resume.promise; }
        return permit;
       }
      });
     }
    } : base;
    const pending = callStudioModel(tracked.db, h.address, h.claim, video(h.request), port, { ...h.options, clock: () => now });
    await Promise.race([entered.promise, pending.then(() => { throw new Error("upload did not reach the delayed edge"); })]);
    expect(await h.db.transaction((tx) => studioSendPermitsBlockArchive(tx, h.address, now, 0))).toBe(true);
    now += 30_001;
    await holdThenReleaseModel(h);
    const before = await h.db.get(productionBudgetPath(h.address.accountId, h.address.productionId));
    const permit = await h.db.get(`${hostedProductionPath(h.address.accountId, h.address.productionId)}/studioWork/sendPermits`);
    const snapshot = storedText(h.db), writes = tracked.writes();
    resume.resolve();
    await expect(pending).rejects.toThrow();
    expect(wire.requests.map(({ method }) => method)).toEqual(["POST", "POST"]);
    expect(h.gemini.files).toEqual(["files/fake-1"]);
    expect(h.gemini.generations).toHaveLength(0);
    expect(await h.db.get(productionBudgetPath(h.address.accountId, h.address.productionId))).toEqual(before);
    expect(await h.db.get(`${hostedProductionPath(h.address.accountId, h.address.productionId)}/studioWork/sendPermits`)).toEqual(permit);
    expect(await readOperationLedger(h.db, h.address.accountId, h.address.productionId)).toEqual([]);
    expect(storedText(h.db)).toBe(snapshot);
    expect(tracked.writes()).toBe(writes);
   } finally { resume.resolve(); warning.mockRestore(); wire.close(); }
  });
 }

 test("a held outer cleanup refuses DELETE after the paid response", async () => {
  const h = await harness({ keys: ["gemini"], models: [GEMINI] });
  const tracked = trackModelWrites(h.db);
  const wire = modelLoopback(h.gemini.fetch, "gemini", true);
  const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  const warning = spyOn(console, "warn").mockImplementation(() => { });
  let now = NOW_MS;
  try {
   const base = studioModelPortOf(wire.fetchImpl);
   const port: StudioModelPort = {
    ...base, async send(call, options) {
     const result = await base.send(call, options);
     entered.resolve();
     await resume.promise;
     return result;
    }
   };
   const pending = callStudioModel(tracked.db, h.address, h.claim, video(h.request), port, { ...h.options, clock: () => now });
   await Promise.race([entered.promise, pending.then(() => { throw new Error("paid response did not arrive"); })]);
   now += 30_001;
   await holdThenReleaseModel(h);
   const before = await h.db.get(productionBudgetPath(h.address.accountId, h.address.productionId));
   const snapshot = storedText(h.db), writes = tracked.writes();
   resume.resolve();
   await expect(pending).rejects.toThrow();
   expect(wire.requests.filter(({ method }) => method === "DELETE")).toHaveLength(0);
   expect(h.gemini.files).toEqual(["files/fake-1"]);
   expect(h.gemini.generations).toHaveLength(1);
   expect(await h.db.get(productionBudgetPath(h.address.accountId, h.address.productionId))).toEqual(before);
   expect(storedText(h.db)).toBe(snapshot);
   expect(tracked.writes()).toBe(writes);
  } finally { resume.resolve(); warning.mockRestore(); wire.close(); }
 });
});

test("a changed accepted gate after permit consumption cannot reach the model wire", async () => {
 const h = await harness({ address: "checks", keys: ["gemini"], models: [GEMINI] });
 const request = { ...h.request, stationId: "shot-plan" as const };
 const candidateId = `cand_${"a".repeat(32)}`, callId = `call_${"b".repeat(32)}`;
 const owner = { kind: "person" as const, accountId: h.address.accountId };
 const ref = { artifactId: "shot-contract/SH01", revision: 1, digest: studioDigest("shot") };
 const binding = { subject: "one" };
 const evidence = { stationId: "shot-plan", instrument: "judge", medium: "image" as const, operation: "inspect",
  checks: ["composition"] as [string, ...string[]], armingDigest: studioDigest("arming"), identityDigest: studioDigest("subject"), requestDigest: studioDigest(request) };
 const slot = { kind: "gate_instrument" as const, stageId: "shot-plan" as const, operationClass: "gate-instrument" as const,
  unitId: "intent", unitKind: "intent" as const, gate: "plan" as const, instrument: evidence.instrument, medium: evidence.medium,
  operation: evidence.operation, checks: evidence.checks, bindingDigest: studioDigest(binding), armingDigest: evidence.armingDigest,
  identityDigest: evidence.identityDigest, requestDigest: evidence.requestDigest, preCall: true as const, attemptLimit: 2 as const,
  maxAdmissionMicros: 500_000, maximumMicros: 1_000_000 };
 const item = { stageId: "shot-plan" as const, operationClass: "gate-instrument" as const, subject: "subject", quantity: 1, attempts: 2, state: "priced" as const, maximumMicros: 1_000_000 };
 const accepted = studioShotAcceptanceSchema.parse({ format: STUDIO_SHOT_ACCEPTANCE_FORMAT, state: "pending", productionId: h.address.productionId,
  candidateId, callId, owner, authorizedEpoch: null, acceptedAt: new Date(NOW_MS).toISOString(), shotRefs: [ref], studies: [], studiesReady: true,
  offerDigest: studioDigest("offer"), forecastDigest: studioDigest("forecast"), quoteDigest: studioDigest("quote"), startsDigest: studioDigest("starts"),
  ceilingMicros: 1_000_000, items: [item], slots: [slot], executor: { choice: "studio", revision: 1 }, readSlotsComplete: true });
 const act = { kind: "version" as const, stageId: "shot-plan", artifactId: ref.artifactId, revision: ref.revision };
 const key = studioDigest(act), tokenId = "8c955201-97fa-4d95-94e7-b41fa10c7479";
 const origin = { candidateId, callId, acceptanceDigest: studioShotAcceptanceDigest(accepted), journal: { key, tokenId } };
 const pointer = studioArtifactPointerPath(h.address.accountId, h.address.productionId, "production-plan");
 const budget = newStudioCallBudget(h.address, studioCallBudgetId("stage_call", callId), 1_000_000, [item]);
 const path = hostedActionPath(h.address.accountId, h.claim.lease.actionId);
 const action = (await h.db.get<Action>(path))!;
 await h.db.transaction(async (tx) => {
  tx.set(studioShotAcceptancePath(h.address, candidateId), accepted);
  tx.set(studioShotAcceptanceReadFencePath(h.address), { format: "studio-shot-acceptance-read-fence-v1", candidateId });
  tx.set(studioActJournalPath(h.address), { format: "studio-act-journal-v1", entries: { [key]: { key, tokenId, act, dueAtMs: NOW_MS, failures: 0, authorizedEpoch: null } } });
  tx.set(studioArtifactRevisionPath(h.address.accountId, h.address.productionId, ref.artifactId, ref.revision), {
   ...ref, type: "shot-contract", parentRevision: null, baseDigest: null, schemaVersion: 1, createdAt: accepted.acceptedAt,
   author: owner, origin: "agent_proposal", proposalId: candidateId, summary: "Accepted shot",
  });
  tx.set(pointer, { revision: 1, digest: studioDigest("plan") });
  tx.set(budget.path, budget.value);
  tx.set(path, { ...action, kind: STUDIO_GATE_ACTION_KIND, authorizedEpoch: null, spendBudgetId: budget.value.budgetId,
   payload: { format: STUDIO_GATE_ACTION_FORMAT, authority: "instrument", cost: "judged", unitId: "intent", unitKind: "intent", gate: "plan",
    binding, planRevision: 1, planDigest: studioDigest("plan"), shotAcceptance: origin } });
 });
 const step = studioShotInstrumentStep(action.id, slot);
 // A settled slot replays its validated verdict and cannot be sent again if its record disappears.
 const replayDb = MemoryStateDatabase.fromDocuments(h.db.exportDocuments());
 const replayWire = createGeminiWireFake({ answer: () => ANSWER });
 const replayPort = studioModelPortOf(replayWire.fetch);
 const replayOptions = { ...h.options, logicalStepId: step, gateInstrument: evidence, callerGuard: async () => {},
  judgedRead: (_answer: Json, source: { readonly operationId: string; readonly provider: string; readonly model: string }) => ({
   usable: true, checks: [{ check: "composition", result: "pass" as const, reasons: [],
    measured: { command: [], input: [], sha256: studioDigest("subject"), values: { operation: source.operationId },
     ran: new Date(NOW_MS).toISOString(), tool: "model read", toolVersion: source.model,
     read: { model: { provider: source.provider, model: source.model }, instructionsDigest: studioDigest("instructions") } } }],
  }),
 };
 const conflictDb = MemoryStateDatabase.fromDocuments(h.db.exportDocuments());
 const conflictWire = createGeminiWireFake({ answer: () => ANSWER });
 const conflictPort = studioModelPortOf(conflictWire.fetch);
 const conflictId = hostedOperationId(h.address.productionId, step, 0);
 const conflictPath = `${hostedOperationPath(h.address.accountId, conflictId)}/studioJudgedRead/current`;
 await conflictDb.transaction(async (tx) => tx.create(conflictPath, { format: "not-a-judged-read" }));
 await expect(callStudioModel(conflictDb, h.address, h.claim, request, conflictPort, replayOptions)).rejects.toThrow("judged read record changed");
 expect(await conflictDb.get<ProviderOperation>(hostedOperationPath(h.address.accountId, conflictId))).toMatchObject({ state: "result_ready", actualMicros: null, accounting: { basis: "pending" } });
 expect(await conflictDb.get(conflictPath)).toEqual({ format: "not-a-judged-read" });
 for (const judgedRead of [
  () => { throw new Error("mapper failure"); },
  () => ({ usable: true, checks: [] }),
 ]) {
  const failedDb = MemoryStateDatabase.fromDocuments(h.db.exportDocuments());
  const failedWire = createGeminiWireFake({ answer: () => ANSWER });
  const failedPort = studioModelPortOf(failedWire.fetch);
  const failedOptions = { ...replayOptions, judgedRead };
  await expect(callStudioModel(failedDb, h.address, h.claim, request, failedPort, failedOptions)).rejects.toMatchObject({ code: "invalid_answer" });
  const failedOp = await firstOperation({ db: failedDb, address: h.address });
  expect(failedOp).toMatchObject({ state: "settled", accounting: { basis: "metered_list_price" } });
  expect(await failedDb.get(`${hostedOperationPath(h.address.accountId, failedOp.id)}/studioJudgedRead/current`)).toBeNull();
  await expect(callStudioModel(failedDb, h.address, h.claim, request, failedPort, failedOptions)).rejects.toMatchObject({ code: "invalid_answer" });
  expect(failedWire.generations).toHaveLength(1);
 }
 const first = await callStudioModel(replayDb, h.address, h.claim, request, replayPort, replayOptions);
 const savedPath = `${hostedOperationPath(h.address.accountId, first.operationId)}/studioJudgedRead/current`;
 expect(await replayDb.get(savedPath)).toMatchObject({ operationId: first.operationId, actionId: action.id, usable: true });
 expect(await replayDb.get<ProviderOperation>(hostedOperationPath(h.address.accountId, first.operationId))).toMatchObject({ state: "settled", accounting: { basis: "metered_list_price" } });
 const replay = await callStudioModel(replayDb, h.address, h.claim, request, replayPort, replayOptions);
 expect(replay).toMatchObject({ answer: null, operationId: first.operationId, judged: first.judged, settledMicros: first.settledMicros });
 expect(replayWire.generations).toHaveLength(1);
 const originalRecord = await replayDb.get<Record<string, unknown>>(savedPath);
 if (originalRecord === null) throw new Error("judged record missing");
 for (const change of [
  { accountId: "foreign-account" }, { productionId: "foreign-production" }, { actionId: "foreign-action" },
  { operationId: "foreign-operation" }, { slotId: studioDigest("foreign slot") }, { logicalStepId: "foreign-step" },
  { dispatchNonce: "foreign-nonce" }, { resultDigest: studioDigest("foreign result") },
  { checks: [] }, { checks: [{ ...(originalRecord.checks as Record<string, unknown>[])[0], result: "unknown" }] },
 ]) {
  const tampered = MemoryStateDatabase.fromDocuments(replayDb.exportDocuments());
  await tampered.transaction(async (tx) => tx.set(savedPath, { ...originalRecord, ...change }));
  await expect(callStudioModel(tampered, h.address, h.claim, request, replayPort, replayOptions)).rejects.toMatchObject({ code: "invalid_answer", operationId: first.operationId });
  expect(replayWire.generations).toHaveLength(1);
 }
 const heldDb = MemoryStateDatabase.fromDocuments(replayDb.exportDocuments());
 const heldChecks = (originalRecord.checks as Record<string, unknown>[]).map((check) => ({ ...check, result: "held", reasons: ["inconclusive"] }));
 await heldDb.transaction(async (tx) => tx.set(savedPath, { ...originalRecord, usable: false, checks: heldChecks }));
 expect(await callStudioModel(heldDb, h.address, h.claim, request, replayPort, replayOptions)).toMatchObject({ judged: { usable: false, checks: heldChecks } });
 expect(replayWire.generations).toHaveLength(1);
 const inconsistentDb = MemoryStateDatabase.fromDocuments(replayDb.exportDocuments());
 await inconsistentDb.transaction(async (tx) => tx.delete(reservationPath(h.address.accountId, first.operationId)));
 await expect(callStudioModel(inconsistentDb, h.address, h.claim, request, replayPort, replayOptions)).rejects.toMatchObject({ code: "invalid_answer" });
 expect(replayWire.generations).toHaveLength(1);
 const writtenOffDb = MemoryStateDatabase.fromDocuments(replayDb.exportDocuments());
 const operationPath = hostedOperationPath(h.address.accountId, first.operationId);
 const reservePath = reservationPath(h.address.accountId, first.operationId);
 const writtenOp = await writtenOffDb.get<ProviderOperation>(operationPath);
 const writtenReservation = await writtenOffDb.get<Reservation>(reservePath);
 if (writtenOp === null || writtenReservation === null) throw new Error("settled operation missing");
 const writeoffEvidence = studioDigest("owner write-off");
 const writeoffAccounting = { schema: 1 as const, basis: "owner_write_off" as const };
 await writtenOffDb.transaction(async (tx) => {
  tx.set(operationPath, { ...writtenOp, costEvidenceDigest: writeoffEvidence, actualMicros: writtenOp.maximumMicros, accounting: writeoffAccounting });
  tx.set(reservePath, { ...writtenReservation, settlementEvidence: writeoffEvidence, actualMicros: writtenOp.maximumMicros, accounting: writeoffAccounting });
 });
 await expect(callStudioModel(writtenOffDb, h.address, h.claim, request, replayPort, replayOptions)).rejects.toMatchObject({ code: "invalid_answer" });
 expect(replayWire.generations).toHaveLength(1);
 await replayDb.transaction(async (tx) => tx.delete(savedPath));
 await expect(callStudioModel(replayDb, h.address, h.claim, request, replayPort, replayOptions)).rejects.toMatchObject({ code: "invalid_answer", operationId: first.operationId });
 expect(replayWire.generations).toHaveLength(1);
 for (const wrong of [
  { ...evidence, identityDigest: studioDigest("another subject") },
  { ...evidence, requestDigest: studioDigest("another request") },
  { ...evidence, armingDigest: studioDigest("another judge") },
  { ...evidence, stationId: "storyboard" },
  { ...evidence, checks: ["another check"] },
 ]) {
  await expect(callStudioModel(h.db, h.address, h.claim, request, h.port, { ...h.options, logicalStepId: step, gateInstrument: wrong, callerGuard: async () => {} })).rejects.toThrow();
  expect(await h.db.get(hostedOperationPath(h.address.accountId, hostedOperationId(h.address.productionId, step, 0)))).toBeNull();
  expect(h.gemini.requests).toEqual([]);
 }
 let sendEntered = false;
 const port: StudioModelPort = { ...h.port, async send(call, options) {
  sendEntered = true;
  await h.db.transaction(async (tx) => tx.set(pointer, { revision: 2, digest: studioDigest("changed") }));
  return h.port.send(call, options);
 } };
 await expect(callStudioModel(h.db, h.address, h.claim, request, port, {
  ...h.options, logicalStepId: step, gateInstrument: evidence, callerGuard: async () => {},
 })).rejects.toThrow("the accepted gate binding moved");
 expect(sendEntered).toBe(true);
 expect((await firstOperation(h)).state).toBe("not_submitted");
 expect(h.gemini.generations).toHaveLength(0);
});
