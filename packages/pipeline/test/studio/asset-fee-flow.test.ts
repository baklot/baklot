import { describe, expect, test } from "bun:test";
import { MODEL_CAPABILITIES, type CatalogEntry, type Fact } from "../../../core/src/provider-catalog-entry.ts";
import { studioRouteFor } from "../../../core/src/provider-endpoints.ts";
import { legacyAccountBudgetPath, productionBudgetPath, reservationPath, type Reservation } from "../../src/hosted/budget-state.ts";
import { createOwnedArtifactStore } from "../../src/hosted/artifact-registry-v2.ts";
import { hostedCredentialDocumentId } from "../../src/hosted/credential-identity.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { operationClassSettingsPath } from "../../src/hosted/operation-class-settings.ts";
import { readOperationLedger } from "../../src/hosted/operation-ledger.ts";
import { hostedOperationPath, operationInputDigest, type ProviderOperation } from "../../src/hosted/operation-state.ts";
import { hostedAccountKey, hostedActionPath, type Action, type Json } from "../../src/hosted/production-state.ts";
import { readStudioArtifact, writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { assertStudioAssetGenerationRequestCurrent, studioAssetGenerationRequestPath, studioAssetGenerationSlotPath, type StudioAssetGenerationOwnerFence, type StudioAssetGenerationRequestInput } from "../../src/hosted/studio/asset-generation-request.ts";
import { readStudioAssetFee } from "../../src/hosted/studio/asset-fee-record.ts";
import { studioDigest, type StudioMediaRequest, type StudioMediaTransport, type StudioQuoteSource } from "../../src/hosted/studio/contract.ts";
import { asJson } from "../../src/hosted/studio/controller-core.ts";
import { ensureStudioLibrary, studioLibraryAddress } from "../../src/hosted/studio/library.ts";
import { advanceStudioMediaJob, cancelStudioMediaJob, enqueueStudioAssetGeneration, enqueueStudioMediaJob, readStudioMediaJob, type StudioMediaRuntime } from "../../src/hosted/studio/media-jobs.ts";
import { ownerActChallengePath, ownerActConsumedPath } from "../../src/hosted/studio/owner-act-paths.ts";
import { personAccountAuthority, prepareOwnerAct, recordOwnerAct } from "../../src/hosted/studio/owner-acts.ts";
import { MemoryArtifacts } from "./fixtures/produce-flow.ts";
import { f3Release } from "./fixtures/produce-production.ts";

const ACCOUNT = "asset-flow-owner";
const OWNER = { kind: "person", accountId: ACCOUNT } as const;
const ADDRESS = studioLibraryAddress(ACCOUNT);
const LAYER = { kind: "project", projectId: "own" } as const;
const NOW = Date.UTC(2026, 10, 18);
const ownerFence: StudioAssetGenerationOwnerFence = async (tx, accountId, actor) => {
 const owner = await tx.get<{ accountId: string; active: boolean }>("fixture/owner");
 return owner?.active === true && owner.accountId === accountId && actor.accountId === accountId;
};

async function world() {
 const db = new MemoryStateDatabase();
 const store = new MemoryArtifacts();
 await ensureStudioLibrary(db, ACCOUNT);
 await db.transaction(async (tx) => {
  tx.create("fixture/owner", { accountId: ACCOUNT, active: true });
  tx.create(operationClassSettingsPath(ACCOUNT), { schemaVersion: 1, revision: 1, classes: { "still-edit": { maxOperationMicroUsd: 1000 } } });
  tx.create(`providerCredentials/${hostedCredentialDocumentId(ACCOUNT, "fal")}`, { schema: 1, revision: 1, state: "active" });
 });
 const owned = createOwnedArtifactStore({ accountId: ACCOUNT, source: { productionId: ADDRESS.productionId, unitId: "source", operation: "fixture" }, state: db, store });
 const stored = await owned.put("a reference image", "image/png");
 await writeStudioArtifact(db, { ...ADDRESS, artifactId: "source/reference/1", type: "source", baseRevision: null, content: null, digest: stored.digest, author: { kind: "system", component: "test" }, origin: "transform", summary: "Reference image", inputs: [], inputDigest: studioDigest({ reference: true }) }, { clock: () => NOW });
 const input: Omit<StudioAssetGenerationRequestInput, "nowMs"> = {
  actor: OWNER, createToken: "one", asset: { projectId: "own", type: "cast", key: "host" }, mode: "create", expectedBase: null, baseContent: null,
  content: { character: { role: "character", id: "host", name: "Host", visualIdentity: "A host in a blue coat." }, view: "front", draft: { kind: "image_edit", base: { artifactId: "source/reference/1", revision: 1, digest: stored.digest, mediaType: "image/png", durationSeconds: null }, instruction: "Change the lighting.", area: null }, pin: null, requiredCapabilities: [], result: { summary: "Host reference", inputs: [] } }, attempt: 1,
 };
 const unknown = { unknown: true } as const;
 const fact = <T>(value: T): Fact<T> => ({ value, source: { kind: "measurement", observedAt: "2026-11-18T00:00:00Z" } });
 const model = "fal-ai/flux-pro/kontext";
 const entry: CatalogEntry = {
  schemaVersion: 1, provider: "fal", model, name: model, identity: unknown, quoteRate: unknown, operationClasses: ["still-edit"],
  capabilities: Object.fromEntries(MODEL_CAPABILITIES.map((name) => [name, fact(true)])) as CatalogEntry["capabilities"],
  limits: { durationSeconds: unknown, aspectRatios: unknown, resolutions: unknown, inputBytes: unknown, promptChars: unknown },
  outputHosts: unknown, rate: { requestsPerMinute: unknown, concurrentJobs: unknown }, region: unknown,
  licence: { commercialUse: fact("allowed" as const) }, deprecation: unknown, listPrice: unknown, revision: `sha256:${"2".repeat(64)}`,
  requestShape: { editInput: fact(true) },
 };
 const catalog = { revision: `sha256:${"3".repeat(64)}`, entries: [entry], entry: (provider: string, id: string) => provider === "fal" && id === model ? entry : undefined, forClass: (value: string) => value === "still-edit" ? [entry] : [] };
 let price = 100, sendMode: "pending" | "lost" = "pending";
 const quoted: StudioMediaRequest[] = [], sent: StudioMediaRequest[] = [];
 const transport: StudioMediaTransport = {
  async prepare(request) {
   if (!("kind" in request)) throw new Error("expected a media request");
   const route = studioRouteFor(request.provider, request.operationClass);
   if (route === null) throw new Error("missing fake route");
   return { operationClass: request.operationClass, transport: { endpointId: route.endpointId, url: "https://vendor.test.invalid/submit", method: "POST", bodyDigest: operationInputDigest(request as unknown as Json) }, handle: request };
  },
  async send(prepared) {
   sent.push(prepared.handle as StudioMediaRequest);
   if (sendMode === "lost") throw new Error("response lost");
   return { providerJobId: "fake-job", pending: true };
  },
 };
 const quotes: StudioQuoteSource = { async quote({ candidate, request }) {
  if (!("kind" in request)) throw new Error("expected a media quote");
  quoted.push(request);
  return { ...candidate, accountId: ACCOUNT, ref: `${candidate.provider}/${candidate.model}`, maximumMicroUsd: price, source: "provider_facts", current: true };
 } };
 const runtime: StudioMediaRuntime = {
  release: f3Release(), transport, quotes, artifacts: store, credentials: { forOperation: async () => "fake-key", forRead: async () => "fake-key" },
  pricing: { trustedTariffKeys: {}, quoteMaxAgeMs: null }, catalog: () => catalog, maxClockSkewMs: 0, workerId: "fee-flow", leaseMs: 1000, clock: () => NOW,
  measuredDuration: async () => null, downloadMedia: async () => { throw new Error("no external downloads"); },
 };
 return { db, store, input, options: { clock: () => NOW, ownerFence }, runtime, sent, quoted, setPrice(value: number) { price = value; }, setSendMode(value: "pending" | "lost") { sendMode = value; } };
}

type World = Awaited<ReturnType<typeof world>>;
const ownerOptions = { authority: personAccountAuthority, clock: () => NOW };
const verifier = { async verify({ response }: { response: Json }) {
 if (response !== "passkey-ok") throw new Error("invalid assertion");
 return { credentialId: "test-passkey" };
} };

async function prepareDecision(w: World, actionId: string, kind: "approve_asset_fee" | "decline_asset_fee", revision: number, maximumMicros: number) {
 return prepareOwnerAct(w.db, ACCOUNT, { actor: OWNER, act: { kind, actionId, revision, maximumMicros } }, ownerOptions);
}
async function signDecision(w: World, challengeId: string, response = "passkey-ok") {
 return recordOwnerAct(w.db, ACCOUNT, { actor: OWNER, challengeId, response }, { ...ownerOptions, verifier });
}

describe("freeform asset enqueue", () => {
 test("one owner transaction creates the intended version, exclusive slot, bound action and open work", async () => {
  const w = await world();
  const first = await enqueueStudioAssetGeneration(w.db, ACCOUNT, w.input, w.options);
  const request = await w.db.get(studioAssetGenerationRequestPath(ACCOUNT, first.requestId));
  const slot = await w.db.get(studioAssetGenerationSlotPath(ACCOUNT, LAYER, "cast"));
  expect(request).toMatchObject({ requestId: first.requestId, actionId: first.actionId, assetRef: { projectId: "own", type: "cast", key: "host", version: 1 }, status: "active" });
  expect(slot).toMatchObject({ requestId: first.requestId, projectId: "own", layerArtifactId: "cast" });
  expect((await w.db.get<Action>(hostedActionPath(ACCOUNT, first.actionId)))?.payload).toEqual(asJson(first.payload));
  expect((await w.db.transaction((tx) => assertStudioAssetGenerationRequestCurrent(tx, ACCOUNT, first.requestId))).actionId).toBe(first.actionId);
  expect(await enqueueStudioAssetGeneration(w.db, ACCOUNT, w.input, w.options)).toEqual(first);
  expect(await readOperationLedger(w.db, ACCOUNT, ADDRESS.productionId)).toEqual([]);
  expect(await readStudioArtifact(w.db, { ...ADDRESS, artifactId: first.payload.result.artifactId })).toBeNull();
 });

 test("a foreign actor, unknown project, missing media or stale base cannot create a request or action", async () => {
  for (const change of ["actor", "project", "media", "base"] as const) {
   const w = await world();
   const value = change === "actor" ? { ...w.input, actor: { kind: "person" as const, accountId: "other" } }
    : change === "project" ? { ...w.input, asset: { ...w.input.asset, projectId: "p_aaaaaaaaaaaaaaaaaaaaaaaaaa" } }
     : change === "media" ? { ...w.input, content: { ...w.input.content, draft: { ...w.input.content.draft, base: { ...w.input.content.draft.base, digest: `sha256:${"b".repeat(64)}` } } } }
      : { ...w.input, expectedBase: { revision: 1, digest: `sha256:${"c".repeat(64)}` } };
   await expect(enqueueStudioAssetGeneration(w.db, ACCOUNT, value, w.options)).rejects.toThrow();
   expect(await w.db.get(studioAssetGenerationSlotPath(ACCOUNT, LAYER, "cast"))).toBeNull();
   expect(await w.db.listActions(hostedAccountKey(ACCOUNT), ADDRESS.productionId)).toEqual([]);
   expect(await readOperationLedger(w.db, ACCOUNT, ADDRESS.productionId)).toEqual([]);
  }
 });

 test("distinct requests cannot both obtain the same layer-document slot", async () => {
  const w = await world();
  const other = { ...w.input, createToken: "two", asset: { ...w.input.asset, key: "guest" }, content: { ...w.input.content, character: { ...w.input.content.character, id: "guest" } } };
  const results = await Promise.allSettled([enqueueStudioAssetGeneration(w.db, ACCOUNT, w.input, w.options), enqueueStudioAssetGeneration(w.db, ACCOUNT, other, w.options)]);
  expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
  expect(await w.db.listActions(hostedAccountKey(ACCOUNT), ADDRESS.productionId)).toHaveLength(1);
  expect(await readOperationLedger(w.db, ACCOUNT, ADDRESS.productionId)).toEqual([]);
 });

 test("the old unbound library enqueue cannot bypass the owner asset request", async () => {
  const w = await world();
  await expect(enqueueStudioMediaJob(w.db, ADDRESS, { operationClass: "still-edit", unit: { kind: "test", id: "one" }, stationId: null, scope: { kind: "client", id: "old" }, draft: w.input.content.draft, technique: "edit-by-note", pin: null, attempt: 1, result: { artifactId: "shot-still/output/1", type: "shot-still", summary: "Output", inputs: [] } })).rejects.toThrow("verified asset generation request");
  expect(await w.db.listActions(hostedAccountKey(ACCOUNT), ADDRESS.productionId)).toEqual([]);
 });

 test("replay tolerates only an advanced ordinal, not a changed request payload", async () => {
  const w = await world(), job = await enqueueStudioAssetGeneration(w.db, ACCOUNT, w.input, w.options);
  const path = hostedActionPath(ACCOUNT, job.actionId), action = await w.db.get<Action>(path);
  if (action === null) throw new Error("action missing");
  await w.db.transaction(async (tx) => { tx.set(path, { ...action, payload: { ...job.payload, expectedOrdinal: 1 } }); });
  expect((await enqueueStudioAssetGeneration(w.db, ACCOUNT, w.input, w.options)).payload.expectedOrdinal).toBe(1);
  await w.db.transaction(async (tx) => { tx.set(path, { ...action, payload: { ...job.payload, expectedOrdinal: 1, requiredCapabilities: ["textToVideo"] } }); });
  await expect(enqueueStudioAssetGeneration(w.db, ACCOUNT, w.input, w.options)).rejects.toThrow();
 });
});

describe("freeform asset fee worker", () => {
 test("quotes without a reservation, waits for the exact passkey decision, then sends once at a lower price", async () => {
  const w = await world(), job = await enqueueStudioAssetGeneration(w.db, ACCOUNT, w.input, w.options);
  await advanceStudioMediaJob(w.db, ADDRESS, job.actionId, w.runtime);
  const fee = await readStudioAssetFee(w.db, ACCOUNT, job.actionId);
  if (fee === null) throw new Error("fee was not quoted");
  expect(fee).toMatchObject({ revision: 1, identity: { requestId: job.requestId, scope: { kind: "project", id: "own" } }, quote: { maximumMicros: 100, provider: "fal", model: "fal-ai/flux-pro/kontext" }, approval: null });
  expect(await readStudioMediaJob(w.db, ADDRESS, job.actionId)).toMatchObject({ state: "waiting_approval", fee: { revision: 1, maximumMicros: 100, status: "waiting_approval" } });
  expect(await readOperationLedger(w.db, ACCOUNT, ADDRESS.productionId)).toEqual([]);
  expect(w.sent).toHaveLength(0);
  const quoteCount = w.quoted.length;
  await advanceStudioMediaJob(w.db, ADDRESS, job.actionId, w.runtime);
  expect(w.quoted).toHaveLength(quoteCount);
  await expect(prepareDecision(w, job.actionId, "approve_asset_fee", 2, 100)).rejects.toThrow();
  await expect(prepareDecision(w, job.actionId, "approve_asset_fee", 1, 101)).rejects.toThrow();
  await expect(prepareOwnerAct(w.db, ACCOUNT, { actor: { kind: "person", accountId: "other" }, act: { kind: "approve_asset_fee", actionId: job.actionId, revision: 1, maximumMicros: 100 } }, ownerOptions)).rejects.toThrow();
  const approval = await prepareDecision(w, job.actionId, "approve_asset_fee", 1, 100);
  await expect(signDecision(w, approval.challengeId, "bad-passkey")).rejects.toThrow();
  expect(await w.db.get(ownerActConsumedPath(ACCOUNT, approval.challengeId))).toBeNull();
  await signDecision(w, approval.challengeId);
  expect(await w.db.get(ownerActConsumedPath(ACCOUNT, approval.challengeId))).not.toBeNull();
  await expect(signDecision(w, approval.challengeId)).rejects.toThrow();
  w.setPrice(80);
  await advanceStudioMediaJob(w.db, ADDRESS, job.actionId, w.runtime);
  expect(w.sent).toHaveLength(1);
  expect(w.sent[0]).toMatchObject({ provider: fee.quote.provider, model: fee.quote.model });
  const rows = await readOperationLedger(w.db, ACCOUNT, ADDRESS.productionId);
  expect(rows).toHaveLength(1);
  const operation = await w.db.get<ProviderOperation>(hostedOperationPath(ACCOUNT, rows[0]!.operationId));
  const reservation = await w.db.get<Reservation>(reservationPath(ACCOUNT, rows[0]!.operationId));
  expect(operation).toMatchObject({ state: "acknowledged", dispatchConsumed: true, maximumMicros: 80, scope: { kind: "project", id: "own" } });
  expect(reservation).toMatchObject({ maximumMicros: 80, feeApproval: { actionId: job.actionId, revision: 1 } });
  expect(await w.db.get(legacyAccountBudgetPath(ACCOUNT))).toBeNull();
  expect(await w.db.get(productionBudgetPath(ACCOUNT, ADDRESS.productionId))).toBeNull();
 });

 test("a higher fresh quote makes a new revision and cannot spend on the old approval", async () => {
  const w = await world(), job = await enqueueStudioAssetGeneration(w.db, ACCOUNT, w.input, w.options);
  await advanceStudioMediaJob(w.db, ADDRESS, job.actionId, w.runtime);
  const first = await prepareDecision(w, job.actionId, "approve_asset_fee", 1, 100);
  await signDecision(w, first.challengeId);
  w.setPrice(150);
  await advanceStudioMediaJob(w.db, ADDRESS, job.actionId, w.runtime);
  expect(await readStudioAssetFee(w.db, ACCOUNT, job.actionId)).toMatchObject({ revision: 2, quote: { maximumMicros: 150 }, approval: null });
  expect(await readStudioMediaJob(w.db, ADDRESS, job.actionId)).toMatchObject({ state: "waiting_approval", fee: { revision: 2, maximumMicros: 150 } });
  expect(await readOperationLedger(w.db, ACCOUNT, ADDRESS.productionId)).toEqual([]);
  expect(w.sent).toHaveLength(0);
  await expect(prepareDecision(w, job.actionId, "approve_asset_fee", 1, 100)).rejects.toThrow();
  const second = await prepareDecision(w, job.actionId, "approve_asset_fee", 2, 150);
  await signDecision(w, second.challengeId);
  await advanceStudioMediaJob(w.db, ADDRESS, job.actionId, w.runtime);
  expect(w.sent).toHaveLength(1);
  expect(await readOperationLedger(w.db, ACCOUNT, ADDRESS.productionId)).toHaveLength(1);
 });

 test("catalog cancellation preserves zero liability, advances the ordinal, and requires approval of the new quote", async () => {
  const w = await world(), job = await enqueueStudioAssetGeneration(w.db, ACCOUNT, w.input, w.options);
  await advanceStudioMediaJob(w.db, ADDRESS, job.actionId, w.runtime);
  const first = await prepareDecision(w, job.actionId, "approve_asset_fee", 1, 100);
  await signDecision(w, first.challengeId);
  const originalCatalog = w.runtime.catalog!();
  let changed = false;
  const runtime: StudioMediaRuntime = { ...w.runtime, catalog: () => changed ? { ...originalCatalog, revision: `sha256:${"4".repeat(64)}` } : originalCatalog, credentials: {
   ...w.runtime.credentials,
   async forOperation() { changed = true; return "fake-key"; },
  } };
  await advanceStudioMediaJob(w.db, ADDRESS, job.actionId, runtime);
  let rows = await readOperationLedger(w.db, ACCOUNT, ADDRESS.productionId);
  expect(rows).toHaveLength(1);
  expect(await w.db.get<ProviderOperation>(hostedOperationPath(ACCOUNT, rows[0]!.operationId))).toMatchObject({ state: "not_submitted", notSubmittedReason: "catalog_changed", actualMicros: 0 });
  expect(w.sent).toHaveLength(0);
  await advanceStudioMediaJob(w.db, ADDRESS, job.actionId, runtime);
  expect(await readStudioAssetFee(w.db, ACCOUNT, job.actionId)).toMatchObject({ revision: 2, approval: null, historyOperationIds: [rows[0]!.operationId] });
  expect((await enqueueStudioAssetGeneration(w.db, ACCOUNT, w.input, w.options)).payload.expectedOrdinal).toBe(1);
  const second = await prepareDecision(w, job.actionId, "approve_asset_fee", 2, 100);
  await signDecision(w, second.challengeId);
  await advanceStudioMediaJob(w.db, ADDRESS, job.actionId, runtime);
  rows = await readOperationLedger(w.db, ACCOUNT, ADDRESS.productionId);
  expect(rows).toHaveLength(2);
  expect(rows[1]!.operationId).not.toBe(rows[0]!.operationId);
  expect(w.sent).toHaveLength(1);
 });

 test("a challenge changed after assertion verification cannot authorize the fee", async () => {
  const w = await world(), job = await enqueueStudioAssetGeneration(w.db, ACCOUNT, w.input, w.options);
  await advanceStudioMediaJob(w.db, ADDRESS, job.actionId, w.runtime);
  const decision = await prepareDecision(w, job.actionId, "approve_asset_fee", 1, 100);
  const changingVerifier = { async verify() {
   await w.db.transaction(async (tx) => {
    const path = ownerActChallengePath(ACCOUNT, decision.challengeId), challenge = await tx.get<Record<string, unknown>>(path);
    if (challenge === null) throw new Error("challenge missing");
    tx.set(path, { ...challenge, expiresAt: NOW + 999_999 });
   });
   return { credentialId: "test-passkey" };
  } };
  await expect(recordOwnerAct(w.db, ACCOUNT, { actor: OWNER, challengeId: decision.challengeId, response: "passkey-ok" }, { ...ownerOptions, verifier: changingVerifier })).rejects.toThrow();
  expect(await w.db.get(ownerActConsumedPath(ACCOUNT, decision.challengeId))).toBeNull();
  expect(await readStudioAssetFee(w.db, ACCOUNT, job.actionId)).toMatchObject({ approval: null });
  expect(w.sent).toHaveLength(0);
 });

 test("a decline marker without its consumed passkey receipt cannot cancel or free the slot", async () => {
  const w = await world(), job = await enqueueStudioAssetGeneration(w.db, ACCOUNT, w.input, w.options);
  await advanceStudioMediaJob(w.db, ADDRESS, job.actionId, w.runtime);
  const decision = await prepareDecision(w, job.actionId, "decline_asset_fee", 1, 100);
  await signDecision(w, decision.challengeId);
  await w.db.transaction(async (tx) => { tx.delete(ownerActConsumedPath(ACCOUNT, decision.challengeId)); });
  await expect(advanceStudioMediaJob(w.db, ADDRESS, job.actionId, w.runtime)).rejects.toThrow();
  expect(await w.db.get(studioAssetGenerationRequestPath(ACCOUNT, job.requestId))).toMatchObject({ status: "active" });
  expect(await w.db.get(studioAssetGenerationSlotPath(ACCOUNT, LAYER, "cast"))).not.toBeNull();
  expect(w.sent).toHaveLength(0);
 });

 test("a signed decline closes an unsent request and releases only its own slot", async () => {
  const w = await world(), job = await enqueueStudioAssetGeneration(w.db, ACCOUNT, w.input, w.options);
  await advanceStudioMediaJob(w.db, ADDRESS, job.actionId, w.runtime);
  await expect(cancelStudioMediaJob(w.db, ADDRESS, job.actionId, w.runtime)).rejects.toThrow();
  const decision = await prepareDecision(w, job.actionId, "decline_asset_fee", 1, 100);
  await signDecision(w, decision.challengeId);
  await advanceStudioMediaJob(w.db, ADDRESS, job.actionId, w.runtime);
  expect(await w.db.get(studioAssetGenerationRequestPath(ACCOUNT, job.requestId))).toMatchObject({ status: "declined" });
  expect(await w.db.get(studioAssetGenerationSlotPath(ACCOUNT, LAYER, "cast"))).toBeNull();
  expect(await readStudioMediaJob(w.db, ADDRESS, job.actionId)).toMatchObject({ outcome: { outcome: "not_submitted" }, fee: { status: "declined" } });
  expect(await readOperationLedger(w.db, ACCOUNT, ADDRESS.productionId)).toEqual([]);
  await advanceStudioMediaJob(w.db, ADDRESS, job.actionId, w.runtime);
  expect(w.sent).toHaveLength(0);
  const next = await enqueueStudioAssetGeneration(w.db, ACCOUNT, { ...w.input, createToken: "after-decline" }, w.options);
  expect(next.requestId).not.toBe(job.requestId);
  await advanceStudioMediaJob(w.db, ADDRESS, job.actionId, w.runtime);
  expect(await w.db.get(studioAssetGenerationSlotPath(ACCOUNT, LAYER, "cast"))).toMatchObject({ requestId: next.requestId });
 });

 test("a decline racing an unconsumed reservation cancels it before closing", async () => {
  const w = await world(), job = await enqueueStudioAssetGeneration(w.db, ACCOUNT, w.input, w.options);
  await advanceStudioMediaJob(w.db, ADDRESS, job.actionId, w.runtime);
  const approval = await prepareDecision(w, job.actionId, "approve_asset_fee", 1, 100);
  await signDecision(w, approval.challengeId);
  const runtime: StudioMediaRuntime = { ...w.runtime, credentials: {
   ...w.runtime.credentials,
   async forOperation() {
    const decline = await prepareDecision(w, job.actionId, "decline_asset_fee", 1, 100);
    await signDecision(w, decline.challengeId);
    return "fake-key";
   },
  } };
  await advanceStudioMediaJob(w.db, ADDRESS, job.actionId, runtime);
  const rows = await readOperationLedger(w.db, ACCOUNT, ADDRESS.productionId);
  expect(rows).toHaveLength(1);
  expect(await w.db.get<ProviderOperation>(hostedOperationPath(ACCOUNT, rows[0]!.operationId))).toMatchObject({ state: "not_submitted", actualMicros: 0 });
  expect(await w.db.get<Reservation>(reservationPath(ACCOUNT, rows[0]!.operationId))).toMatchObject({ status: "settled", actualMicros: 0 });
  expect(await w.db.get(studioAssetGenerationSlotPath(ACCOUNT, LAYER, "cast"))).toBeNull();
  expect(await w.db.get(studioAssetGenerationRequestPath(ACCOUNT, job.requestId))).toMatchObject({ status: "declined" });
  expect(w.sent).toHaveLength(0);
 });

 test("a consumed unknown dispatch cannot be declined, replayed, or released as free work", async () => {
  const w = await world(), job = await enqueueStudioAssetGeneration(w.db, ACCOUNT, w.input, w.options);
  await advanceStudioMediaJob(w.db, ADDRESS, job.actionId, w.runtime);
  const approval = await prepareDecision(w, job.actionId, "approve_asset_fee", 1, 100);
  await signDecision(w, approval.challengeId);
  w.setSendMode("lost");
  await advanceStudioMediaJob(w.db, ADDRESS, job.actionId, w.runtime);
  const rows = await readOperationLedger(w.db, ACCOUNT, ADDRESS.productionId), id = rows[0]!.operationId;
  expect(await w.db.get<ProviderOperation>(hostedOperationPath(ACCOUNT, id))).toMatchObject({ state: "unknown", dispatchConsumed: true });
  await expect(prepareDecision(w, job.actionId, "decline_asset_fee", 1, 100)).rejects.toThrow();
  await expect(cancelStudioMediaJob(w.db, ADDRESS, job.actionId, w.runtime)).rejects.toThrow();
  expect(await w.db.get(studioAssetGenerationSlotPath(ACCOUNT, LAYER, "cast"))).not.toBeNull();
  const writeoff = await prepareOwnerAct(w.db, ACCOUNT, { actor: OWNER, act: { kind: "write_off", operationId: id } }, ownerOptions);
  await signDecision(w, writeoff.challengeId);
  expect(await w.db.get<Reservation>(reservationPath(ACCOUNT, id))).toMatchObject({ status: "settled", actualMicros: 100, accounting: { basis: "owner_write_off" } });
  expect(await w.db.get(legacyAccountBudgetPath(ACCOUNT))).toBeNull();
  expect(await w.db.get(productionBudgetPath(ACCOUNT, ADDRESS.productionId))).toBeNull();
  await advanceStudioMediaJob(w.db, ADDRESS, job.actionId, w.runtime);
  expect(w.sent).toHaveLength(1);
 });
});
