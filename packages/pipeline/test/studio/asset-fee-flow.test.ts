import { fixedAgentReadiness } from "./fixtures/readiness-port.ts";
import { describe, expect, test } from "bun:test";
import { MODEL_CAPABILITIES, type CatalogEntry, type Fact } from "../../../core/src/provider-catalog-entry.ts";
import { studioRouteFor } from "../../../core/src/provider-endpoints.ts";
import { legacyAccountBudgetPath, productionBudgetPath, reservationPath, type Reservation } from "../../src/hosted/budget-state.ts";
import { createOwnedArtifactStore } from "../../src/hosted/artifact-registry-v2.ts";
import { hostedCredentialDocumentId } from "../../src/hosted/credential-identity.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { operationClassSettingsPath } from "../../src/hosted/operation-class-settings.ts";
import { readOperationLedger } from "../../src/hosted/operation-ledger.ts";
import { createStudioProject } from "../../src/hosted/studio/projects.ts";
import { recordStudioRights, STUDIO_RIGHTS_ELSEWHERE_SENTENCE, STUDIO_RIGHTS_NONE_SENTENCE } from "../../src/hosted/studio/rights-ledger.ts";
import { readStudioAssetRightsHold } from "../../src/hosted/studio/production-rights.ts";
import { recordSourceGrant, sourceGrantFor } from "./fixtures/source-grant.ts";
import { hostedOperationPath, operationInputDigest, type ProviderOperation } from "../../src/hosted/operation-state.ts";
import { hostedAccountKey, hostedActionPath, hostedProductionPath, type Action, type Json, type StateDatabase } from "../../src/hosted/production-state.ts";
import { readStudioArtifact, writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { afterStudioAct } from "../../src/hosted/studio/after-act.ts";
import { assertStudioAssetGenerationRequestCurrent, studioAssetGenerationRequestPath, studioAssetGenerationSlotPath, type StudioAssetGenerationOwnerFence, type StudioAssetGenerationRequestInput } from "../../src/hosted/studio/asset-generation-request.ts";
import { readStudioAssetFee, studioAssetFeePath } from "../../src/hosted/studio/asset-fee-record.ts";
import { studioDigest, type StudioMediaRequest, type StudioMediaTransport, type StudioQuoteSource, type StudioRuntime } from "../../src/hosted/studio/contract.ts";
import { asJson } from "../../src/hosted/studio/controller-core.ts";
import { ensureStudioLibrary, studioLibraryAddress } from "../../src/hosted/studio/library.ts";
import { advanceStudioMediaJob, cancelStudioMediaJob, enqueueStudioAssetGeneration, enqueueStudioMediaJob, readStudioMediaJob, type StudioMediaRuntime } from "../../src/hosted/studio/media-jobs.ts";
import { ownerActChallengePath, ownerActConsumedPath } from "../../src/hosted/studio/owner-act-paths.ts";
import { personAccountAuthority, prepareOwnerAct, recordOwnerAct } from "../../src/hosted/studio/owner-acts.ts";
import { prepareStudioProviderFailure, studioProviderFailurePath } from "../../src/hosted/studio/settlement.ts";
import type { StudioMediaStore } from "../../src/hosted/studio/media-ports.ts";
import { nudgeStudioWork, type StudioWorkRuntime } from "../../src/hosted/studio/work-index.ts";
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

async function world(options: { readonly grant?: boolean } = {}) {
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
 await writeStudioArtifact(db, { lineage: { from: "no_recording_content" }, ...ADDRESS, artifactId: "source/reference/1", type: "source", baseRevision: null, content: null, digest: stored.digest, author: { kind: "system", component: "test" }, origin: "transform", summary: "Reference image", inputs: [], inputDigest: studioDigest({ reference: true }) }, { clock: () => NOW });
 if (options.grant !== false) await recordSourceGrant(db, ACCOUNT, stored.digest, NOW);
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
 const quotes: StudioQuoteSource = {
  async quote({ candidate, request }) {
   if (!("kind" in request)) throw new Error("expected a media quote");
   quoted.push(request);
   return { ...candidate, accountId: ACCOUNT, ref: `${candidate.provider}/${candidate.model}`, maximumMicroUsd: price, source: "provider_facts", current: true };
  }
 };
 const runtime: StudioMediaRuntime = {
  release: f3Release(), transport, quotes, artifacts: store, credentials: { forOperation: async () => "fake-key", forRead: async () => "fake-key" },
  pricing: { trustedTariffKeys: {}, quoteMaxAgeMs: null }, catalog: () => catalog, maxClockSkewMs: 0, workerId: "fee-flow", leaseMs: 1000, clock: () => NOW,
  measuredDuration: async () => null, downloadMedia: async () => { throw new Error("no external downloads"); },
 };
 return { db, store, input, options: { clock: () => NOW, ownerFence }, runtime, sent, quoted, setPrice(value: number) { price = value; }, setSendMode(value: "pending" | "lost") { sendMode = value; } };
}

type World = Awaited<ReturnType<typeof world>>;
const ownerOptions = { authority: personAccountAuthority, clock: () => NOW };
const verifier = {
 async verify({ response }: { response: Json }) {
  if (response !== "passkey-ok") throw new Error("invalid assertion");
  return { credentialId: "test-passkey" };
 }
};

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
 test("a missing cap holds the unsubmitted action until configuration is restored", async () => {
  const w = await world(), job = await enqueueStudioAssetGeneration(w.db, ACCOUNT, w.input, w.options);
  const settingsPath = operationClassSettingsPath(ACCOUNT), settings = await w.db.get(settingsPath);
  if (settings === null) throw new Error("settings missing");
  await w.db.transaction(async (tx) => { tx.delete(settingsPath); });
  expect((await advanceStudioMediaJob(w.db, ADDRESS, job.actionId, w.runtime)).kind).toBe("nothing");
  expect(await readStudioMediaJob(w.db, ADDRESS, job.actionId)).toMatchObject({ state: "held", outcome: { outcome: "held", reason: "spend_refused" } });
  expect(await w.db.get<Action>(hostedActionPath(ACCOUNT, job.actionId))).toMatchObject({ status: "pending", owner: null, claimId: null });
  expect(await w.db.get(studioAssetGenerationRequestPath(ACCOUNT, job.requestId))).toMatchObject({ status: "active" });
  expect(await w.db.get(studioAssetGenerationSlotPath(ACCOUNT, LAYER, "cast"))).not.toBeNull();
  expect(await readOperationLedger(w.db, ACCOUNT, ADDRESS.productionId)).toEqual([]);
  expect(w.sent).toHaveLength(0);
  await w.db.transaction(async (tx) => { tx.create(settingsPath, settings); });
  await advanceStudioMediaJob(w.db, ADDRESS, job.actionId, w.runtime);
  expect(await readStudioMediaJob(w.db, ADDRESS, job.actionId)).toMatchObject({ state: "waiting_approval", outcome: null, fee: { revision: 1 } });
  expect(await readOperationLedger(w.db, ACCOUNT, ADDRESS.productionId)).toEqual([]);
 });

 test("a hold after approval resumes without erasing the signed fee", async () => {
  const w = await world(), job = await enqueueStudioAssetGeneration(w.db, ACCOUNT, w.input, w.options);
  await advanceStudioMediaJob(w.db, ADDRESS, job.actionId, w.runtime);
  const approval = await prepareDecision(w, job.actionId, "approve_asset_fee", 1, 100);
  await signDecision(w, approval.challengeId);
  const path = operationClassSettingsPath(ACCOUNT), settings = await w.db.get(path);
  if (settings === null) throw new Error("settings missing");
  await w.db.transaction(async (tx) => { tx.delete(path); });
  await advanceStudioMediaJob(w.db, ADDRESS, job.actionId, w.runtime);
  expect(await readStudioMediaJob(w.db, ADDRESS, job.actionId)).toMatchObject({ state: "held", fee: { status: "approved" } });
  expect(await readOperationLedger(w.db, ACCOUNT, ADDRESS.productionId)).toEqual([]);
  await w.db.transaction(async (tx) => { tx.create(path, settings); });
  await advanceStudioMediaJob(w.db, ADDRESS, job.actionId, w.runtime);
  expect(w.sent).toHaveLength(1);
  expect(await readStudioMediaJob(w.db, ADDRESS, job.actionId)).toMatchObject({ outcome: null, fee: { status: "approved", revision: 1 } });
 });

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
  const runtime: StudioMediaRuntime = {
   ...w.runtime, catalog: () => changed ? { ...originalCatalog, revision: `sha256:${"4".repeat(64)}` } : originalCatalog, credentials: {
    ...w.runtime.credentials,
    async forOperation() { changed = true; return "fake-key"; },
   }
  };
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
  const changingVerifier = {
   async verify() {
    await w.db.transaction(async (tx) => {
     const path = ownerActChallengePath(ACCOUNT, decision.challengeId), challenge = await tx.get<Record<string, unknown>>(path);
     if (challenge === null) throw new Error("challenge missing");
     tx.set(path, { ...challenge, expiresAt: NOW + 999_999 });
    });
    return { credentialId: "test-passkey" };
   }
  };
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
  expect(await w.db.get(`${hostedProductionPath(ACCOUNT, ADDRESS.productionId)}/studioWork/afterWork`)).toBeNull();
  expect(w.sent).toHaveLength(0);
 });

 test("a declined fee cannot arm completion for a changed action binding", async () => {
  const w = await world(), job = await enqueueStudioAssetGeneration(w.db, ACCOUNT, w.input, w.options);
  await advanceStudioMediaJob(w.db, ADDRESS, job.actionId, w.runtime);
  const decline = await prepareDecision(w, job.actionId, "decline_asset_fee", 1, 100);
  await signDecision(w, decline.challengeId);
  const path = hostedActionPath(ACCOUNT, job.actionId), action = await w.db.get<Action>(path);
  if (action === null) throw new Error("action missing");
  await w.db.transaction(async (tx) => { tx.set(path, { ...action, payload: { ...job.payload, inputDigest: "sha256:wrong" } }); });
  await expect(advanceStudioMediaJob(w.db, ADDRESS, job.actionId, w.runtime)).rejects.toThrow();
  expect(await w.db.get(`${hostedProductionPath(ACCOUNT, ADDRESS.productionId)}/studioWork/afterWork`)).toBeNull();
  expect(await w.db.get(studioAssetGenerationSlotPath(ACCOUNT, LAYER, "cast"))).not.toBeNull();
  expect(await w.db.get<Action>(path)).toMatchObject({ status: "pending" });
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
  const runtime: StudioMediaRuntime = {
   ...w.runtime, credentials: {
    ...w.runtime.credentials,
    async forOperation() {
     const decline = await prepareDecision(w, job.actionId, "decline_asset_fee", 1, 100);
     await signDecision(w, decline.challengeId);
     return "fake-key";
    },
   }
  };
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

 for (const boundary of ["before_finish", "before_cleanup"] as const) {
  test(`direct worker recovers a signed decline interrupted ${boundary}`, async () => {
   const w = await world(), job = await enqueueStudioAssetGeneration(w.db, ACCOUNT, w.input, w.options);
   await advanceStudioMediaJob(w.db, ADDRESS, job.actionId, w.runtime);
   const decline = await prepareDecision(w, job.actionId, "decline_asset_fee", 1, 100);
   await signDecision(w, decline.challengeId);
   const slotPath = studioAssetGenerationSlotPath(ACCOUNT, LAYER, "cast");
   const afterPath = `${hostedProductionPath(ACCOUNT, ADDRESS.productionId)}/studioWork/afterWork`;
   let now = NOW, interrupted = false;
   const clock = () => now;
   const db: StateDatabase = {
    get: <T>(path: string) => w.db.get<T>(path),
    listActions: (accountKey, productionId) => w.db.listActions(accountKey, productionId),
    transaction: (body) => w.db.transaction(async (tx) => body({
     ...tx,
     set<T>(path: string, value: T) {
      if (!interrupted && boundary === "before_finish" && path === hostedActionPath(ACCOUNT, job.actionId) &&
       typeof value === "object" && value !== null && "status" in value && value.status === "succeeded") {
       interrupted = true;
       throw new Error("worker interrupted before finish");
      }
      tx.set(path, value);
     },
     delete(path) {
      if (!interrupted && boundary === "before_cleanup" && path === slotPath) { interrupted = true; throw new Error("worker interrupted during cleanup"); }
      tx.delete(path);
     },
    })),
   };
   const afterRuntime = { db, clock, leaseMs: 1_000, maxClockSkewMs: 0, isProven: () => false, agentReadiness: fixedAgentReadiness(), interpreter: null };
   const runtime: StudioWorkRuntime = {
    db, clock, leaseMs: 1_000, maxClockSkewMs: 0, workerId: "fee-sweep", releaseKey: `sha256:${"a".repeat(64)}`,
    async stepMedia(address, actionId) { return (await advanceStudioMediaJob(db, address, actionId, { ...w.runtime, clock })).kind; },
    async stepGeneration() { throw new Error("unexpected generation"); },
    async afterWork(address, actionId, expectedEpoch) { return afterStudioAct(afterRuntime, address, { kind: "action_finished", actionId }, expectedEpoch); },
    async reconcileUnknown() { return "held"; }, async settle() { return 0; }, async productions() { return []; }, log() { },
   };
   await expect(advanceStudioMediaJob(db, ADDRESS, job.actionId, { ...w.runtime, clock })).rejects.toThrow("worker interrupted");
   expect(await db.get<Action>(hostedActionPath(ACCOUNT, job.actionId))).toMatchObject(boundary === "before_finish" ? { status: "pending" } : { status: "succeeded", result: { outcome: "not_submitted" } });
   expect(await db.get(studioAssetGenerationRequestPath(ACCOUNT, job.requestId))).toMatchObject({ status: "active" });
   expect(await db.get(slotPath)).not.toBeNull();
   expect(await db.get(afterPath)).not.toBeNull();
   const receiptPath = ownerActConsumedPath(ACCOUNT, decline.challengeId), receipt = await db.get(receiptPath);
   if (receipt === null) throw new Error("decline receipt missing");
   await db.transaction(async (tx) => { tx.delete(receiptPath); });
   now += 1_001;
   await nudgeStudioWork(runtime, ADDRESS, { budgetMs: 10_000 });
   expect(await db.get(afterPath)).not.toBeNull();
   expect(await db.get(slotPath)).not.toBeNull();
   await db.transaction(async (tx) => { tx.create(receiptPath, receipt); });
   now += 60_001;
   await nudgeStudioWork(runtime, ADDRESS, { budgetMs: 10_000 });
   expect(await db.get(afterPath)).toBeNull();
   expect(await db.get(slotPath)).toBeNull();
   expect(await db.get(studioAssetGenerationRequestPath(ACCOUNT, job.requestId))).toMatchObject({ status: "declined" });
   expect(await readOperationLedger(db, ACCOUNT, ADDRESS.productionId)).toEqual([]);
   expect(w.sent).toHaveLength(0);
  });
 }

 for (const sample of [
  { label: "terminal Fal failure (COMPLETED with error)", body: JSON.stringify({ status: "COMPLETED", request_id: "fake-job", error: "request rejected by safety policy" }), accepted: true },
  { label: "ambiguous Fal timeout (COMPLETED with timeout error)", body: JSON.stringify({ status: "COMPLETED", request_id: "fake-job", error: "request timed out" }), accepted: false },
  // fal-queue-transport.ts:147-148 maps a FAILED status to state "failed"; the parser refuses it because fal documents no FAILED status.
  { label: "Fal FAILED status (real transport maps to failed, parser refuses)", body: JSON.stringify({ status: "FAILED", request_id: "fake-job", error: "request rejected by safety policy" }), accepted: false },
  // Hook-level stub only. The real Fal client throws on a non-JSON body, and poll() then releases the job to pending, not held.
  { label: "hook-level stub: non-JSON body reported as failed", body: "<html>bad gateway</html>", accepted: false },
 ] as const) {
  test(`${sample.label}: attested only when it proves a terminal failure`, async () => {
   const w = await world(), job = await enqueueStudioAssetGeneration(w.db, ACCOUNT, w.input, w.options);
   await advanceStudioMediaJob(w.db, ADDRESS, job.actionId, w.runtime);
   const approval = await prepareDecision(w, job.actionId, "approve_asset_fee", 1, 100);
   await signDecision(w, approval.challengeId);
   await advanceStudioMediaJob(w.db, ADDRESS, job.actionId, w.runtime);
   const rows = await readOperationLedger(w.db, ACCOUNT, ADDRESS.productionId), id = rows[0]!.operationId;
   const bytes = new TextEncoder().encode(sample.body);
   const runtime: StudioMediaRuntime = {
    ...w.runtime, transport: {
     ...w.runtime.transport, async poll() {
      return { state: "failed", reason: sample.label, evidence: { httpStatus: 200, responseBytes: bytes } };
     }
    }
   };
   await advanceStudioMediaJob(w.db, ADDRESS, job.actionId, runtime);
   expect(await w.db.get<ProviderOperation>(hostedOperationPath(ACCOUNT, id))).toMatchObject({ state: "acknowledged", dispatchConsumed: true });
   expect(await w.db.get<Reservation>(reservationPath(ACCOUNT, id))).toMatchObject({ status: "reserved", actualMicros: null });
   expect((await w.db.get(studioProviderFailurePath(ACCOUNT, id))) !== null).toBe(sample.accepted);
   expect(await readStudioMediaJob(w.db, ADDRESS, job.actionId)).toMatchObject(sample.accepted
    ? { state: "failed" }
    : { state: "held", outcome: { outcome: "held", reason: "submission_unknown" } });
   const media: Pick<StudioMediaStore, "stat" | "readRange"> = {
    async stat(address, digest) {
     if (address.accountId !== ACCOUNT || address.productionId !== ADDRESS.productionId) return null;
     try { const blob = w.store.bytesOf(digest); return { digest, bytes: blob.bytes.byteLength, mediaType: blob.mediaType, durationSeconds: null }; }
     catch { return null; }
    },
    async readRange(address, digest, range) {
     if (address.accountId !== ACCOUNT || address.productionId !== ADDRESS.productionId) return null;
     try { return w.store.bytesOf(digest).bytes.slice(range.start, range.end + 1); } catch { return null; }
    },
   };
   const providerFailure = (address: typeof ADDRESS, operationId: string) => prepareStudioProviderFailure(w.db, media, address, operationId);
   const options = { ...ownerOptions, providerFailure };
   const act = { actor: OWNER, act: { kind: "write_off" as const, operationId: id } };
   if (sample.accepted) {
    const prepared = await prepareOwnerAct(w.db, ACCOUNT, act, options);
    await recordOwnerAct(w.db, ACCOUNT, { actor: OWNER, challengeId: prepared.challengeId, response: "passkey-ok" }, { ...options, verifier });
    expect(await w.db.get<Reservation>(reservationPath(ACCOUNT, id))).toMatchObject({ status: "settled", actualMicros: 100, accounting: { basis: "owner_write_off" } });
   } else {
    const prepared = await prepareOwnerAct(w.db, ACCOUNT, act, options);
    await recordOwnerAct(w.db, ACCOUNT, { actor: OWNER, challengeId: prepared.challengeId, response: "passkey-ok" }, { ...options, verifier });
    expect(await w.db.get<Reservation>(reservationPath(ACCOUNT, id))).toMatchObject({ status: "settled", actualMicros: 100, accounting: { basis: "owner_unverified" } });
   }
   await advanceStudioMediaJob(w.db, ADDRESS, job.actionId, runtime);
   expect(w.sent).toHaveLength(1);
  });
 }

 test("decline is rejected before challenge and again at commit if dispatch wins the race", async () => {
  const w = await world(), job = await enqueueStudioAssetGeneration(w.db, ACCOUNT, w.input, w.options);
  await advanceStudioMediaJob(w.db, ADDRESS, job.actionId, w.runtime);
  const approval = await prepareDecision(w, job.actionId, "approve_asset_fee", 1, 100);
  await signDecision(w, approval.challengeId);
  const staleDecline = await prepareDecision(w, job.actionId, "decline_asset_fee", 1, 100);
  await advanceStudioMediaJob(w.db, ADDRESS, job.actionId, w.runtime);
  expect(w.sent).toHaveLength(1);
  await expect(prepareDecision(w, job.actionId, "decline_asset_fee", 1, 100)).rejects.toThrow();
  await expect(signDecision(w, staleDecline.challengeId)).rejects.toThrow();
  expect(await w.db.get(ownerActConsumedPath(ACCOUNT, staleDecline.challengeId))).toBeNull();
  expect(await readStudioAssetFee(w.db, ACCOUNT, job.actionId)).toMatchObject({ declined: null });
  expect(await w.db.get(studioAssetGenerationSlotPath(ACCOUNT, LAYER, "cast"))).not.toBeNull();
 });

 for (const winner of ["decline", "finish"] as const) {
  test(`${winner} wins the decline versus unsubmitted finish without losing a charge or slot`, async () => {
   const w = await world(), job = await enqueueStudioAssetGeneration(w.db, ACCOUNT, w.input, w.options);
   await advanceStudioMediaJob(w.db, ADDRESS, job.actionId, w.runtime);
   const approval = await prepareDecision(w, job.actionId, "approve_asset_fee", 1, 100);
   await signDecision(w, approval.challengeId);
   const decline = await prepareDecision(w, job.actionId, "decline_asset_fee", 1, 100);
   const feePath = studioAssetFeePath(ACCOUNT, job.actionId);
   let inject = false, signed = false;
   const db: StateDatabase = {
    async get<T>(path: string): Promise<T | null> {
     const before = await w.db.get<T>(path);
     if (winner === "decline" && inject && !signed && path === feePath) {
      signed = true;
      await signDecision(w, decline.challengeId);
     }
     return before;
    },
    listActions: (key, productionId) => w.db.listActions(key, productionId),
    transaction: (body) => w.db.transaction(body),
   };
   const runtime: StudioMediaRuntime = { ...w.runtime, credentials: { ...w.runtime.credentials, async forOperation() { inject = true; return null; } } };
   if (winner === "decline") {
    await expect(advanceStudioMediaJob(db, ADDRESS, job.actionId, runtime)).rejects.toThrow("asset fee decision moved");
    expect(await db.get<Action>(hostedActionPath(ACCOUNT, job.actionId))).toMatchObject({ status: "pending" });
    expect(await db.get(studioAssetGenerationSlotPath(ACCOUNT, LAYER, "cast"))).not.toBeNull();
    await advanceStudioMediaJob(db, ADDRESS, job.actionId, runtime);
    expect(await db.get(studioAssetGenerationRequestPath(ACCOUNT, job.requestId))).toMatchObject({ status: "declined" });
    expect(await db.get(studioAssetGenerationSlotPath(ACCOUNT, LAYER, "cast"))).toBeNull();
   } else {
    await advanceStudioMediaJob(db, ADDRESS, job.actionId, runtime);
    await expect(signDecision(w, decline.challengeId)).rejects.toThrow();
    expect(await db.get(studioAssetGenerationRequestPath(ACCOUNT, job.requestId))).toMatchObject({ status: "active" });
    expect(await db.get(studioAssetGenerationSlotPath(ACCOUNT, LAYER, "cast"))).not.toBeNull();
   }
   const rows = await readOperationLedger(db, ACCOUNT, ADDRESS.productionId);
   expect(rows).toHaveLength(1);
   expect(await db.get<Reservation>(reservationPath(ACCOUNT, rows[0]!.operationId))).toMatchObject({ status: "settled", actualMicros: 0 });
   expect(w.sent).toHaveLength(0);
  });
 }

 for (const kind of ["single", "batch"] as const) {
  test(`${kind} write-off refuses a mismatched operation document ID before and after signing`, async () => {
   const w = await world(), job = await enqueueStudioAssetGeneration(w.db, ACCOUNT, w.input, w.options);
   await advanceStudioMediaJob(w.db, ADDRESS, job.actionId, w.runtime);
   const approval = await prepareDecision(w, job.actionId, "approve_asset_fee", 1, 100);
   await signDecision(w, approval.challengeId);
   w.setSendMode("lost");
   await advanceStudioMediaJob(w.db, ADDRESS, job.actionId, w.runtime);
   const rows = await readOperationLedger(w.db, ACCOUNT, ADDRESS.productionId), id = rows[0]!.operationId;
   const act = kind === "single" ? { kind: "write_off" as const, operationId: id } : { kind: "write_off_many" as const, operationIds: [id] };
   const challenge = await prepareOwnerAct(w.db, ACCOUNT, { actor: OWNER, act }, ownerOptions);
   const path = hostedOperationPath(ACCOUNT, id), original = await w.db.get<ProviderOperation>(path);
   if (original === null) throw new Error("operation missing");
   const reservation = await w.db.get<Reservation>(reservationPath(ACCOUNT, id));
   await w.db.transaction(async (tx) => { tx.set(path, { ...original, id: `operation-${"f".repeat(64)}` }); });
   await expect(prepareOwnerAct(w.db, ACCOUNT, { actor: OWNER, act }, ownerOptions)).rejects.toThrow();
   await expect(signDecision(w, challenge.challengeId)).rejects.toThrow();
   expect(await w.db.get(ownerActConsumedPath(ACCOUNT, challenge.challengeId))).toBeNull();
   expect(await w.db.get(reservationPath(ACCOUNT, id))).toEqual(reservation);
   await w.db.transaction(async (tx) => { tx.set(path, original); });
   await signDecision(w, challenge.challengeId);
   expect(await w.db.get<Reservation>(reservationPath(ACCOUNT, id))).toMatchObject({ status: "settled", actualMicros: 100 });
  });
 }
});

describe("rights a Shared library make relies on", () => {
 const SENTENCE = "The source licence grant for this file was withdrawn on 18 November. Productions that relied on it are held until each use is recorded under a new grant.";
 async function withdrawGrant(w: World, layer: { readonly kind: "project"; readonly projectId: string } = LAYER): Promise<void> {
  const prepared = await prepareOwnerAct(w.db, ACCOUNT, { actor: OWNER, act: { kind: "withdraw_rights_grant", layer, recordId: "source_grant" } }, ownerOptions);
  await recordOwnerAct(w.db, ACCOUNT, { actor: OWNER, challengeId: prepared.challengeId, response: "passkey-ok" }, { ...ownerOptions, verifier });
 }
 /** A library world with the source's grant on record and a make quoted, waiting for the owner. */
 async function quoted() {
  const w = await world();
  const job = await enqueueStudioAssetGeneration(w.db, ACCOUNT, w.input, w.options);
  await advanceStudioMediaJob(w.db, ADDRESS, job.actionId, w.runtime);
  expect(await readStudioMediaJob(w.db, ADDRESS, job.actionId)).toMatchObject({ state: "waiting_approval" });
  return { w, job };
 }
 async function approved() {
  const made = await quoted();
  await signDecision(made.w, (await prepareDecision(made.w, made.job.actionId, "approve_asset_fee", 1, 100)).challengeId);
  return made;
 }
 const heldWith = { state: "held", outcome: { outcome: "held", reason: "rights_withdrawn", detail: SENTENCE } };

 test("the owner's approval is refused in the sentence once the source licence is withdrawn, and writes nothing", async () => {
  const { w, job } = await quoted();
  const approval = await prepareDecision(w, job.actionId, "approve_asset_fee", 1, 100);
  await withdrawGrant(w);
  await expect(signDecision(w, approval.challengeId)).rejects.toMatchObject({ code: "rights_withdrawn", message: SENTENCE });
  expect(await readStudioAssetFee(w.db, ACCOUNT, job.actionId)).toMatchObject({ approval: null });
 });

 test("a grant withdrawn after the quote was made shows as a hold on that quote instead of a quote that waits", async () => {
  const { w, job } = await quoted();
  await withdrawGrant(w);
  await advanceStudioMediaJob(w.db, ADDRESS, job.actionId, w.runtime);
  expect(await readStudioMediaJob(w.db, ADDRESS, job.actionId)).toMatchObject(heldWith);
  expect(await readStudioAssetFee(w.db, ACCOUNT, job.actionId)).toMatchObject({ approval: null });
  expect(w.sent).toHaveLength(0);
 });

 test("an approved make is held with the sentence when the licence was withdrawn before admission, and nothing is reserved or sent", async () => {
  const { w, job } = await approved();
  await withdrawGrant(w);
  await advanceStudioMediaJob(w.db, ADDRESS, job.actionId, w.runtime);
  expect(await readStudioMediaJob(w.db, ADDRESS, job.actionId)).toMatchObject({ ...heldWith, fee: { status: "approved" } });
  expect(await readOperationLedger(w.db, ACCOUNT, ADDRESS.productionId)).toEqual([]);
  expect(w.sent).toHaveLength(0);
 });

 test("a withdrawal that lands while the fee is being quoted holds the make with the sentence, and no fee is recorded for the owner to sign", async () => {
  const w = await world();
  const job = await enqueueStudioAssetGeneration(w.db, ACCOUNT, w.input, w.options);
  let withdrawn = false;
  const runtime: StudioMediaRuntime = { ...w.runtime, quotes: { quote: async (input) => { if (!withdrawn) { withdrawn = true; await withdrawGrant(w); } return w.runtime.quotes.quote(input); } } };
  await advanceStudioMediaJob(w.db, ADDRESS, job.actionId, runtime);
  expect(withdrawn).toBe(true);
  expect(await readStudioMediaJob(w.db, ADDRESS, job.actionId)).toMatchObject(heldWith);
  expect(await readStudioAssetFee(w.db, ACCOUNT, job.actionId)).toBeNull();
  expect(w.sent).toHaveLength(0);
 });

 test("a withdrawal that lands after admission stops the reservation in its transaction, and the make is held with the sentence", async () => {
  const { w, job } = await approved();
  let withdrawn = false;
  const runtime: StudioMediaRuntime = { ...w.runtime, quotes: { quote: async (input) => { if (!withdrawn) { withdrawn = true; await withdrawGrant(w); } return w.runtime.quotes.quote(input); } } };
  await advanceStudioMediaJob(w.db, ADDRESS, job.actionId, runtime);
  expect(withdrawn).toBe(true);
  expect(await readStudioMediaJob(w.db, ADDRESS, job.actionId)).toMatchObject({ ...heldWith, fee: { status: "approved" } });
  expect(await readOperationLedger(w.db, ACCOUNT, ADDRESS.productionId)).toEqual([]);
  expect(w.sent).toHaveLength(0);
 });

 test("a withdrawal that lands after the reservation stops the permit, releases the unsent reservation and holds the make with the sentence", async () => {
  const { w, job } = await approved();
  const runtime: StudioMediaRuntime = { ...w.runtime, credentials: { ...w.runtime.credentials, async forOperation() { await withdrawGrant(w); return "fake-key"; } } };
  await advanceStudioMediaJob(w.db, ADDRESS, job.actionId, runtime);
  expect(await readStudioMediaJob(w.db, ADDRESS, job.actionId)).toMatchObject(heldWith);
  const rows = await readOperationLedger(w.db, ACCOUNT, ADDRESS.productionId);
  expect(rows).toHaveLength(1);
  expect(await w.db.get<ProviderOperation>(hostedOperationPath(ACCOUNT, rows[0]!.operationId))).toMatchObject({ state: "not_submitted", dispatchNonce: null, actualMicros: 0, accounting: { basis: "proven_not_submitted" } });
  expect(await w.db.get<Reservation>(reservationPath(ACCOUNT, rows[0]!.operationId))).toMatchObject({ status: "settled", actualMicros: 0, settlementEvidence: "hosted:cancelled-before-dispatch" });
  expect(w.sent).toHaveLength(0);
 });

 test("a licence that is still active changes nothing: the approved make is sent", async () => {
  const { w, job } = await approved();
  await advanceStudioMediaJob(w.db, ADDRESS, job.actionId, w.runtime);
  expect(w.sent).toHaveLength(1);
 });

 test("a file no grant names holds the make with the no-rights sentence before any quote, and nothing is sent", async () => {
  const w = await world({ grant: false });
  const job = await enqueueStudioAssetGeneration(w.db, ACCOUNT, w.input, w.options);
  await advanceStudioMediaJob(w.db, ADDRESS, job.actionId, w.runtime);
  expect(await readStudioMediaJob(w.db, ADDRESS, job.actionId)).toMatchObject({ state: "held", outcome: { outcome: "held", reason: "rights_missing", detail: STUDIO_RIGHTS_NONE_SENTENCE } });
  expect(await readStudioAssetFee(w.db, ACCOUNT, job.actionId)).toBeNull();
  expect(w.sent).toHaveLength(0);
 });

 // Deliberately conservative: a withdrawal found anywhere for the file holds a make that has no covering grant of its own, and it reads as withdrawn here though it happened in another project.
 test("a grant withdrawn on the same file in another project holds the make in this one: the file's identity decides, not the project chain", async () => {
  const w = await world({ grant: false });
  const rt = { db: w.db, clock: () => NOW, maxClockSkewMs: 0 } as unknown as StudioRuntime;
  const sibling = (await createStudioProject(rt, ACCOUNT, OWNER, { createToken: "sibling-client", parent: null, kind: "client", title: "Sibling client" })).projectId;
  const layer = { kind: "project", projectId: sibling } as const;
  await recordStudioRights(w.db, ACCOUNT, layer, { ...sourceGrantFor(ACCOUNT, w.input.content.draft.base.digest, NOW), scopeId: sibling });
  await withdrawGrant(w, layer);
  const job = await enqueueStudioAssetGeneration(w.db, ACCOUNT, w.input, w.options);
  await advanceStudioMediaJob(w.db, ADDRESS, job.actionId, w.runtime);
  expect(await readStudioMediaJob(w.db, ADDRESS, job.actionId)).toMatchObject(heldWith);
  expect(w.sent).toHaveLength(0);
 });

 test("a grant that names another file does not cover this one: the make is held with the no-rights sentence", async () => {
  const w = await world({ grant: false });
  await recordSourceGrant(w.db, ACCOUNT, `sha256:${"d".repeat(64)}`, NOW);
  const job = await enqueueStudioAssetGeneration(w.db, ACCOUNT, w.input, w.options);
  await advanceStudioMediaJob(w.db, ADDRESS, job.actionId, w.runtime);
  expect(await readStudioMediaJob(w.db, ADDRESS, job.actionId)).toMatchObject({ state: "held", outcome: { outcome: "held", reason: "rights_missing", detail: STUDIO_RIGHTS_NONE_SENTENCE } });
  expect(w.sent).toHaveLength(0);
 });

 test("a licence recorded again after a hold on the quote lets the quote wait for its signature again", async () => {
  const { w, job } = await quoted();
  await withdrawGrant(w);
  await advanceStudioMediaJob(w.db, ADDRESS, job.actionId, w.runtime);
  expect(await readStudioMediaJob(w.db, ADDRESS, job.actionId)).toMatchObject(heldWith);
  await recordSourceGrant(w.db, ACCOUNT, w.input.content.draft.base.digest, NOW, "source_grant_again");
  await advanceStudioMediaJob(w.db, ADDRESS, job.actionId, w.runtime);
  expect(await readStudioMediaJob(w.db, ADDRESS, job.actionId)).toMatchObject({ state: "waiting_approval", outcome: null, fee: { status: "waiting_approval" } });
  expect(w.sent).toHaveLength(0);
 });

 /** A project of the account, made through the studio's own writer. */
 const projectIn = async (w: World, token: string, parent: string | null, kind: "client" | "series"): Promise<string> =>
  (await createStudioProject({ db: w.db, clock: () => NOW, maxClockSkewMs: 0 } as unknown as StudioRuntime, ACCOUNT, OWNER, { createToken: token, parent, kind, title: token })).projectId;
 /** An active source licence for the world's file, recorded at one project. */
 const grantAt = (w: World, projectId: string, useId = "source_grant") =>
  recordStudioRights(w.db, ACCOUNT, { kind: "project", projectId }, { ...sourceGrantFor(ACCOUNT, w.input.content.draft.base.digest, NOW, useId), scopeId: projectId });
 /** The hold a make of the world's file in one project meets, read as admission reads it. */
 const holdIn = (w: World, projectId: string) =>
  w.db.transaction((tx) => readStudioAssetRightsHold(tx, ACCOUNT, { assetRef: { ...w.input.asset, projectId, version: 1 }, content: w.input.content } as never, new Date(NOW).toISOString()));

 test("an active grant on another client does not authorize this make: it is held with the sentence for this place, and nothing is sent", async () => {
  const w = await world({ grant: false });
  await grantAt(w, await projectIn(w, "client-b", null, "client"));
  const job = await enqueueStudioAssetGeneration(w.db, ACCOUNT, w.input, w.options);
  await advanceStudioMediaJob(w.db, ADDRESS, job.actionId, w.runtime);
  expect(await readStudioMediaJob(w.db, ADDRESS, job.actionId)).toMatchObject({ state: "held", outcome: { outcome: "held", reason: "rights_missing", detail: STUDIO_RIGHTS_ELSEWHERE_SENTENCE } });
  expect(w.sent).toHaveLength(0);
 });

 test("the make's own grant still covers it while another client's grant for the same file is on record", async () => {
  const { w, job } = await approved();
  await grantAt(w, await projectIn(w, "client-b", null, "client"));
  await advanceStudioMediaJob(w.db, ADDRESS, job.actionId, w.runtime);
  expect(w.sent).toHaveLength(1);
 });

 test("a grant covers the project it is recorded at and the projects inside it, never the projects above it or beside it", async () => {
  const w = await world({ grant: false });
  const client = await projectIn(w, "scope-client", null, "client");
  const series = await projectIn(w, "scope-series", client, "series");
  const beside = await projectIn(w, "scope-beside", null, "client");
  await grantAt(w, client);
  expect(await holdIn(w, client)).toBeNull();
  expect(await holdIn(w, series)).toBeNull();
  expect(await holdIn(w, beside)).toMatchObject({ reason: "rights_missing", detail: STUDIO_RIGHTS_ELSEWHERE_SENTENCE });
  expect(await holdIn(w, "own")).toMatchObject({ reason: "rights_missing" });
  const inside = await world({ grant: false });
  const outer = await projectIn(inside, "inner-client", null, "client");
  const inner = await projectIn(inside, "inner-series", outer, "series");
  await grantAt(inside, inner);
  expect(await holdIn(inside, inner)).toBeNull();
  expect(await holdIn(inside, outer)).toMatchObject({ reason: "rights_missing", detail: STUDIO_RIGHTS_ELSEWHERE_SENTENCE });
 });

 // Decided in review: a grant covers its own scope, so a withdrawal in another project holds only a make that has no grant of its own.
 test("the make's own active grant covers it although another project's grant for the same file was withdrawn", async () => {
  const { w, job } = await approved();
  const other = await projectIn(w, "client-withdrawn", null, "client");
  await grantAt(w, other);
  await withdrawGrant(w, { kind: "project", projectId: other });
  await advanceStudioMediaJob(w.db, ADDRESS, job.actionId, w.runtime);
  expect(w.sent).toHaveLength(1);
 });
});
