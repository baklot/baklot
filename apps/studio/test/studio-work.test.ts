import { fixedAgentReadiness } from "../../../packages/pipeline/test/studio/fixtures/readiness-port.ts";
import { describe, expect, spyOn, test } from "bun:test";
import type { Firestore } from "@google-cloud/firestore";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultClassRoutingRecords } from "../../../packages/core/src/default-class-routing.ts";
import { digestBytes } from "../../../packages/core/src/fingerprint.ts";
import { creativeStationSchema } from "../../../packages/core/src/studio/common.ts";
import { validateStudioPolicySnapshot, type StudioPolicySnapshot } from "../../../packages/core/src/studio/policy.ts";
import { MemoryGcsStorageDriver } from "../../../packages/core/src/gcs-driver.ts";
import { ArtifactCacheCapacityError, GcsArtifactStore, holdArtifactScope, withArtifactScope } from "../../../packages/core/src/gcs-store.ts";
import { OPERATION_CLASSES } from "../../../packages/core/src/operation-classes.ts";
import { BudgetRepository, legacyAccountBudgetPath, type Reservation } from "../../../packages/pipeline/src/hosted/budget-state.ts";
import { operationClassSettingsPath } from "../../../packages/pipeline/src/hosted/operation-class-settings.ts";
import { loadProviderCatalog } from "../../../packages/pipeline/src/hosted/provider-catalog.ts";
import { loadStudioArtifacts, readStudioArtifact, writeStudioArtifact } from "../../../packages/pipeline/src/hosted/studio/artifact-store.ts";
import { enqueueFundedMediaJob as enqueueStudioMediaJob } from "../../../packages/pipeline/test/studio/funding.ts";
import { createStudioMediaStore, STUDIO_MEDIA_MAX_BYTES, STUDIO_MEDIA_PREFIX } from "../../../packages/pipeline/src/hosted/studio/media-store.ts";
import { commissionStudioProduction, readStudioPolicy } from "../../../packages/pipeline/src/hosted/studio/production.ts";
import { STUDIO_GENERATE_ACTION_FORMAT, STUDIO_GENERATE_ACTION_KIND } from "../../../packages/pipeline/src/hosted/studio/kind.ts";
import { F3_ACCOUNT_ID, F3_PRODUCTION_ID, f3Policy } from "../../../packages/pipeline/test/studio/fixtures/produce-production.ts";
import { createElevenLabsWireFake, ELEVENLABS_FAKE_API_KEY } from "../../../packages/providers/test/wire-fakes/elevenlabs.ts";
import type { ArtifactStore, StoredArtifact } from "../../../packages/core/src/ports.ts";
import { MemoryStateDatabase } from "../../../packages/pipeline/src/hosted/memory-state.ts";
import { reservationPath } from "../../../packages/pipeline/src/hosted/budget-state.ts";
import { hostedActionPath, hostedProductionPath, type Action, type Production } from "../../../packages/pipeline/src/hosted/production-state.ts";
import { hostedOperationAdmissionPath, hostedOperationId, hostedOperationPath, type ProviderOperation } from "../../../packages/pipeline/src/hosted/operation-state.ts";
import { emptyActionOperationIndex, hostedActionOperationIndexPath, prepareActionOperationMembership, prepareOperationIndexAppend, prepareOperationIndexTransition, type ActionOperationIndex } from "../../../packages/pipeline/src/hosted/operation-index.ts";
import { StateConflict, type StateDatabase, type StateTransaction } from "../../../packages/pipeline/src/hosted/production-state.ts";
import { createOxenPackWireFake, OXEN_FAKE_KEY } from "../../../packages/providers/test/wire-fakes/oxen.ts";
import { refreshStudioReleases } from "../../../packages/pipeline/src/hosted/studio/work-index.ts";
import type { StudioOxenReconcileState, StudioWorkStep } from "../../../packages/pipeline/src/hosted/studio/work-index.ts";
import { studioProviderFailurePath } from "../../../packages/pipeline/src/hosted/studio/settlement.ts";
import { STUDIO_RESUME_HOLD_FORMAT, studioResumeHoldPath } from "../../../packages/pipeline/src/hosted/studio/resume-hold.ts";
import type { StudioRuntime } from "../../../packages/pipeline/src/hosted/studio/front-door.ts";
import type { StudioMediaStore } from "../../../packages/pipeline/src/hosted/studio/media-ports.ts";
import type { StudioMediaRequest, StudioPrepareContext, StudioSpoolReservation } from "../../../packages/pipeline/src/hosted/studio/contract.ts";
import { readStudioConfig } from "../server/config.ts";
import { readStudioAccountsPage } from "../server/main.ts";
import type { StudioProviderIo, StudioServerDeps } from "../server/deps.ts";
import { acceptStudioRenderer, reconcileStudioUnknownOxen, studioCredentialsForAction, studioDownloadMedia, studioFetchPolicy, studioMediaRuntimeOf, studioProviderInputPolicy, studioProviderPermit, studioWorkMountOf, studioWorkRuntime } from "../server/runtime.ts";
import { StudioSpoolLedger, studioDirectAudioSpool } from "../server/direct-audio-spool.ts";
import { studioVault } from "../server/vault.ts";

const address = { accountId: "acct-owner", productionId: "production-one" };
const actionId = "media-action";
const owner = "worker-one";
const now = 1_000_000;
const digest = digestBytes("fake");
const artifact: StoredArtifact = { digest, bytes: 4, mediaType: "image/png", path: "/unused" };
const content: ArtifactStore = {
 async put() { throw new Error("not used"); },
 async get() { return null; },
 async verify() { return false; },
};

function policyFor(productionId: string): StudioPolicySnapshot {
 const base = f3Policy();
 const parsed = validateStudioPolicySnapshot({
  ...base, productionId,
  memberships: base.memberships.map((membership) => membership.scope === "production" && membership.scopeId === base.productionId ? { ...membership, scopeId: productionId } : membership),
 });
 if (!parsed.valid) throw new Error(`fixture policy for ${productionId} does not validate`);
 return parsed.value;
}

async function world(overrides: Partial<StudioProviderIo> = {}) {
 const db = new MemoryStateDatabase();
 const ttl: number[] = [];
 const downloads: { policy: string; types: readonly string[] }[] = [];
 const providerIo: StudioProviderIo = {
  content,
  async sign(_artifact, ttlMs, assertLive) { assertLive(); ttl.push(ttlMs); return { url: "https://storage.googleapis.com/test", expiresAtMs: now + ttlMs }; },
  async fetch(policy, _url, types, assertLive) { assertLive(); downloads.push({ policy, types }); return { bytes: new Uint8Array([1]), mediaType: types[0]! }; },
  ...overrides,
 };
 const deps: StudioServerDeps = {
  config: readStudioConfig({ STUDIO_PUBLIC_ORIGIN: "http://localhost:8080" }), db,
  clock: { now: () => now }, vendorFetch: async () => { throw new Error("network forbidden"); },
  vaultMaster: new Uint8Array(32).fill(7), providerIo,
 };
 const vault = studioVault(deps);
 await vault.save({ accountId: address.accountId }, "fal", "owner-key");
 await vault.save({ accountId: "acct-other" }, "fal", "other-key");
 const production: Production = { id: address.productionId, revision: 4, status: "active", state: {}, updatedAtMs: now };
 const action: Action = { id: actionId, productionId: address.productionId, kind: "studio.media", paid: false, payload: {}, fingerprint: "test", status: "running", epoch: 1, owner, claimId: "claim-one", expiresAtMs: now + 300_000, createdAtMs: now, updatedAtMs: now, result: null };
 const operation: ProviderOperation = {
  id: "operation-one", productionId: address.productionId, parentActionId: actionId, logicalStepId: "media/one",
  inputBindingDigest: "request", state: "acknowledged", dispatchNonce: "nonce", providerJobId: "job",
  acknowledgementDigest: "ack", resultDigest: null, costEvidenceDigest: null, actualMicros: null,
  provider: "fal", model: "fal-ai/flux-pro/kontext", operationClass: "still-edit", endpointId: "fal.queue",
  credentialRevision: 1, requestDigest: "request", quoteDigest: "quote", maximumMicros: 100,
 };
 await db.transaction(async (tx) => {
  tx.create(hostedProductionPath(address.accountId, address.productionId), production);
  tx.create(hostedActionPath(address.accountId, actionId), action);
  tx.create(hostedOperationPath(address.accountId, operation.id), operation);
  tx.create(reservationPath(address.accountId, operation.id), { actionId: operation.id, productionId: address.productionId, maximumMicros: 100, status: "reserved", actualMicros: null, settlementEvidence: null });
 });
 return { db, deps, action, operation, ttl, downloads };
}

async function withMemoryMedia(deps: StudioServerDeps) {
 const dir = await mkdtemp(join(tmpdir(), "studio-work-capacity-"));
 const driver = new MemoryGcsStorageDriver();
 const store = createStudioMediaStore({ db: deps.db, bucket: "work-capacity", driver, cacheDir: dir, probe: async () => ({ durationSeconds: 1 }) });
 return {
  deps: { ...deps, media: { store, tool: null, jobs: { async start() { return true; } }, async notify() { } } } satisfies StudioServerDeps,
  close: () => rm(dir, { recursive: true, force: true }),
 };
}

async function oxenWorld() {
 const w = await world();
 const fake = createOxenPackWireFake({ apiKey: OXEN_FAKE_KEY });
 await studioVault(w.deps).save({ accountId: address.accountId }, "oxen", OXEN_FAKE_KEY);
 const operation: ProviderOperation = {
  ...w.operation, id: `operation-${"c".repeat(64)}`, provider: "oxen", endpointId: "oxen.video",
  operationClass: "shot-video", model: "wan-v3-0-video", state: "reserved",
  providerJobId: null, acknowledgementDigest: null, dispatchNonce: null, transportDigest: "original-transport",
  indexOrdinal: 0, dispatchConsumed: false,
 };
 const indexPath = hostedActionOperationIndexPath(address.accountId, actionId);
 await w.db.transaction(async (tx) => { tx.create(indexPath, emptyActionOperationIndex(address.productionId, actionId)); });
 await w.db.transaction(async (tx) => {
  const head = await tx.get<ActionOperationIndex>(indexPath);
  if (head === null) throw new Error("missing test index");
  const append = await prepareOperationIndexAppend(tx, address.accountId, head, operation.id);
  tx.create(hostedOperationPath(address.accountId, operation.id), operation);
  tx.create(reservationPath(address.accountId, operation.id), { actionId: operation.id, productionId: address.productionId, maximumMicros: 100, status: "reserved", actualMicros: null, settlementEvidence: null });
  append.commit();
 });
 await w.db.transaction(async (tx) => {
  const transition = await prepareOperationIndexTransition(tx, address.accountId, operation, "unknown");
  tx.set(hostedOperationPath(address.accountId, operation.id), { ...operation, state: "unknown", dispatchNonce: "oxen-nonce", dispatchConsumed: true });
  transition();
 });
 const current = (await w.db.get<ProviderOperation>(hostedOperationPath(address.accountId, operation.id)))!;
 const claimPath = "testClaims/oxen";
 const continuationPath = "testContinuations/oxen";
 const pendingParent: Action = { ...w.action, kind: STUDIO_GENERATE_ACTION_KIND, status: "pending", owner: null, claimId: null, expiresAtMs: null, payload: { format: STUDIO_GENERATE_ACTION_FORMAT, mode: "generation", operationClass: "shot-video", logicalStepId: operation.logicalStepId } };
 await w.db.transaction(async (tx) => {
  tx.create(claimPath, { active: true });
  tx.create(continuationPath, { operationId: operation.id, targetRepo: "playground", active: true });
  tx.set(hostedActionPath(address.accountId, actionId), pendingParent);
 });
 const guard = async (tx: StateTransaction) => {
  if (!(await tx.get<{ active: boolean }>(claimPath))?.active) throw new StateConflict("reconciliation claim replaced");
 };
 const target = {
  targetRepo: "playground",
  async verifyContinuation(tx: StateTransaction, found: ProviderOperation) {
   const marker = await tx.get<{ active: boolean; operationId: string; targetRepo: string }>(continuationPath);
   if (!marker?.active || marker.operationId !== found.id || marker.targetRepo !== "playground") throw new StateConflict("durable continuation unavailable");
  },
 };
 const response = await fake.fetch("https://hub.oxen.ai/api/ai/queue", {
  method: "POST", headers: { authorization: `Bearer ${OXEN_FAKE_KEY}`, "content-type": "application/json" },
  body: JSON.stringify({ model: operation.model, num_generations: 1, target_repo: "playground", target_directory: `studio-op/${operation.id}` }),
 });
 if (!response.ok) throw new Error("Oxen fake setup refused");
 return { ...w, deps: { ...w.deps, vendorFetch: fake.fetch }, fake, current, guard, claimPath, continuationPath, pendingParent, target };
}

const MiB = 1024 * 1024;

async function directAudioWorld(options: { cacheBytes?: number; spoolBytes?: number; audioBytes?: number; omitRequestId?: boolean; remove?: (path: string) => Promise<void> } = {}) {
 const root = await mkdtemp(join(tmpdir(), "studio-audio-admission-"));
 const cacheDir = join(root, "cache");
 const bucket = "audio-admission";
 const cacheBytes = options.cacheBytes ?? 4 * MiB;
 const cache = { maxBytes: cacheBytes, requireScope: true };
 const raw = new MemoryStateDatabase();
 const events: string[] = [];
 const db: StateDatabase = {
  get: (path) => raw.get(path),
  listActions: (accountKey, productionId) => raw.listActions(accountKey, productionId),
  transaction: (body) => raw.transaction((tx) => body({
   ...tx,
   set(path, value) {
    if (path.includes("/actions/") && (value as { status?: string } | null)?.status === "running") events.push("claim");
    tx.set(path, value);
   },
  })),
 };
 const driver = new MemoryGcsStorageDriver();
 const fake = createElevenLabsWireFake();
 const fetches: string[] = [];
 const logs: string[] = [];
 const spool = new StudioSpoolLedger({
  root: join(root, "spool"), maxBytes: options.spoolBytes ?? 8 * MiB,
  log: (line) => logs.push(line), ...(options.remove === undefined ? {} : { remove: options.remove }),
 });
 const reservations: StudioSpoolReservation[] = [];
 const reserve = spool.reserve.bind(spool);
 const reserveSpy = spyOn(spool, "reserve").mockImplementation(async (bytes, untilMs) => {
  events.push("reserve");
  const result = await reserve(bytes, untilMs);
  if (result !== null) reservations.push(result);
  return result;
 });
 const store = createStudioMediaStore({ db, bucket, driver, cacheDir, cache, probe: async () => ({ durationSeconds: 1 }) });
 const source = new GcsArtifactStore({ bucket, storageDriver: driver, localCacheDir: cacheDir, cache, prefix: STUDIO_MEDIA_PREFIX, immutableWrites: true });
 let failPublish = false;
 let onPublish: ((path: string) => void) | undefined;
 const resultStore: StudioMediaStore = {
  ...store,
  artifactStore(owner, guard, storeOptions) {
   const original = store.artifactStore(owner, guard, storeOptions);
   return {
    ...original,
    async put(input, mediaType) {
     if (typeof input === "string") {
      expect(storeOptions?.files).toBe("publish");
      onPublish?.(input);
      if (failPublish) throw new Error("injected owned publish failure");
     }
     return original.put(input, mediaType);
    },
   };
  },
 };
 const audio = new Uint8Array(options.audioBytes ?? 256).fill(0x36);
 audio.set([0xff, 0xfb, 0x90, 0x64]);
 const io: StudioProviderIo = {
  content: source,
  async sign() { throw new Error("speech has no signed input"); },
  async fetch() { throw new Error("speech returns bytes directly"); },
 };
 const clock = () => Date.now();
 const target = { accountId: F3_ACCOUNT_ID, productionId: F3_PRODUCTION_ID };
 const catalog = loadProviderCatalog();
 const routing = defaultClassRoutingRecords({ productionId: target.productionId, catalog: catalog.entries, operationClasses: ["final-voice"] }).records;
 await commissionStudioProduction(db, { ...target, budgetLimitMicros: 10_000_000, policy: f3Policy(), classRouting: routing }, { clock });
 await db.transaction(async (tx) => {
  tx.create(operationClassSettingsPath(target.accountId), { schemaVersion: 1, revision: 1, classes: { "final-voice": { maxOperationMicroUsd: 1_000_000 } } });
 });
 const deps: StudioServerDeps = {
  config: readStudioConfig({ STUDIO_PUBLIC_ORIGIN: "http://localhost:8080" }), db, clock: { now: clock },
  vendorFetch: async (input, init) => {
   fetches.push(String(input));
   const response = await fake.fetch(input, init);
   if (!response.ok) return response;
   const headers = new Headers(response.headers);
   if (options.omitRequestId) headers.delete("request-id");
   headers.set("content-length", String(audio.byteLength));
   return new Response(audio, { status: response.status, headers });
  },
  vaultMaster: new Uint8Array(32).fill(5), providerIo: io,
  media: { store: resultStore, tool: null, jobs: { async start() { return false; } }, async notify() { } },
  pricing: { trustedTariffKeys: {}, quoteMaxAgeMs: null },
 };
 await studioVault(deps).save({ accountId: target.accountId }, "elevenLabs", ELEVENLABS_FAKE_API_KEY);
 await studioVault(deps).save({ accountId: target.accountId }, "atlasCloud", "atlas-fake-key");
 const studio: StudioRuntime = { db, clock, leaseMs: 30_000, maxClockSkewMs: 1_000, isProven: () => false, agentReadiness: fixedAgentReadiness(), interpreter: null };
 const work = studioWorkRuntime(deps, studio, { directAudioSpool: spool, log: () => { } });
 async function enqueue(id: string, provider: "elevenLabs" | "atlasCloud" = "elevenLabs", type: "voice-take" | "scratch-narration" = "voice-take") {
  const station = OPERATION_CLASSES["final-voice"].owningStation;
  if (station.kind !== "fixed") throw new Error("final-voice has no fixed stage");
  return enqueueStudioMediaJob(db, target, {
   operationClass: "final-voice", unit: { kind: "test", id }, stationId: creativeStationSchema.parse(station.station), scope: null,
   draft: { kind: "speech", text: "A spoken line.", voice: { provider, id: "voice-1" }, languageCode: null, settings: null },
   technique: null, pin: { provider, model: provider === "elevenLabs" ? "eleven_v4" : "elevenlabs/v3/text-to-speech" }, attempt: 1,
   result: { artifactId: type === "voice-take" ? `voice/${id}/1` : `scratch-narration/${id}`, type, summary: "A spoken line", inputs: [] },
  }, { clock });
 }
 async function action(id: string) { return db.get<Action>(hostedActionPath(target.accountId, id)); }
 async function index(id: string) { return db.get<ActionOperationIndex>(hostedActionOperationIndexPath(target.accountId, id)); }
 async function close() {
  reserveSpy.mockRestore();
  await store.dispose?.();
  await source.dispose();
  await rm(root, { recursive: true, force: true });
 }
 return {
  root, cacheDir, cacheBytes, bucket, db, raw, driver, fake, fetches, logs, spool, reservations, reserveSpy, events,
  store, source, deps, studio, work, target, audio, enqueue, action, index, close,
  failPublish(value: boolean) { failPublish = value; },
  onPublish(value: (path: string) => void) { onPublish = value; },
 };
}

describe("studio provider work runtime", () => {
 test("a capped server composes only renderers with an enforceable output bound", () => {
  const lines: string[] = [];
  const render = async () => { throw new Error("not called"); };
  for (const maxOutputBytes of [undefined, 0, -1, 1.5, Number.NaN, 1_073_741_824]) {
   const renderer = maxOutputBytes === undefined ? { render } : { render, maxOutputBytes };
   expect(acceptStudioRenderer(renderer, (line) => lines.push(line))).toBeUndefined();
  }
  expect(lines).toHaveLength(6);
  const renderer = { render, maxOutputBytes: 1024 };
  expect(acceptStudioRenderer(renderer, (line) => lines.push(line))).toBe(renderer);
  expect(lines).toHaveLength(6);
 });
 test("a claimed operation reads only its account's matching reserved credential", async () => {
  const w = await world();
  const keys = studioCredentialsForAction(w.deps, w.db, address, actionId, owner, { clock: () => now, maxClockSkewMs: 1_000 });
  expect(await keys.forOperation(w.operation)).toBe("owner-key");
  expect(await keys.forOperation({ ...w.operation, credentialRevision: 2 })).toBeNull();
  expect(await keys.forOperation({ ...w.operation, provider: "kie" })).toBeNull();
  expect(await keys.forRead("fal", 1, { kind: "quote", claim: { state: "held", provider: "fal", credentialRevision: 1 } })).toBe("owner-key");
  expect(await keys.forRead("fal", 1, { kind: "probe" })).toBeNull();
  await w.db.transaction(async (tx) => { tx.set(hostedActionPath(address.accountId, actionId), { ...w.action, owner: "replacement", claimId: "replacement-claim", epoch: 2 }); });
  await expect(keys.forOperation(w.operation)).rejects.toThrow();
 });

 test("Hunyuan Pro and Rapid get the documented 24-hour URL while other routes remain short", async () => {
  const w = await world();
  for (const model of ["tencent/hunyuan3d-pro/image-to-3d", "tencent/hunyuan3d-rapid/image-to-3d", "atlas:tencent/hunyuan3d-pro/image-to-3d"]) {
   const policy = studioProviderInputPolicy(w.deps, w.db, address, actionId, owner, { provider: "atlasCloud", endpointId: "atlas.3d", operationClass: "model-3d", model }, () => now, 1_000)!;
   expect(policy.minValidityMs).toBeGreaterThanOrEqual(24 * 60 * 60_000);
   expect((await policy.sign(artifact)).expiresAtMs - now).toBeGreaterThanOrEqual(policy.minValidityMs);
  }
  const other = studioProviderInputPolicy(w.deps, w.db, address, actionId, owner, { provider: "fal", endpointId: "fal.queue", operationClass: "still-edit", model: "fal-ai/flux-pro/kontext" }, () => now, 1_000)!;
  await other.sign(artifact);
  expect(w.ttl.at(-1)).toBe(15 * 60_000);
  expect(studioProviderInputPolicy(w.deps, w.db, address, actionId, owner, { provider: "fal", endpointId: "atlas.3d", operationClass: "still-edit", model: "x" }, () => now, 1_000)).toBeNull();
 });

 test("provider claims reconstruct the exact released work epoch and reject a legacy epoch", async () => {
  const w = await world(), holdId = randomUUID(), at = new Date(now).toISOString();
  const person = { kind: "person" as const, accountId: address.accountId };
  await w.db.transaction(async (tx) => {
   tx.set(studioResumeHoldPath(address), {
    format: STUDIO_RESUME_HOLD_FORMAT, holdId, archivedAt: at, archivedBy: person,
    source: { kind: "archive_act", id: "archive-1" }, state: "released", wake: "done",
    release: { previewDigest: `sha256:${"a".repeat(64)}`, at, by: person },
   });
   tx.set(hostedActionPath(address.accountId, actionId), { ...w.action, workEpoch: holdId });
  });
  const policy = studioProviderInputPolicy(w.deps, w.db, address, actionId, owner, { provider: "fal", endpointId: "fal.queue", operationClass: "still-edit", model: "fal-ai/flux-pro/kontext" }, () => now, 1_000)!;
  await policy.sign(artifact);
  expect(w.ttl).toHaveLength(1);
  await w.db.transaction(async (tx) => tx.set(hostedActionPath(address.accountId, actionId), w.action));
  await expect(policy.sign(artifact)).rejects.toThrow();
  expect(w.ttl).toHaveLength(1);
 });

 test("the after-work runtime returns stopped without consuming a paused completion", async () => {
  const w = await world(), holdId = randomUUID(), at = new Date(now).toISOString();
  await w.db.transaction(async (tx) => tx.set(studioResumeHoldPath(address), {
   format: STUDIO_RESUME_HOLD_FORMAT, holdId, archivedAt: at, archivedBy: { kind: "person", accountId: address.accountId },
   source: { kind: "archive_act", id: "archive-1" }, state: "held",
  }));
  const studio: StudioRuntime = { db: w.db, clock: () => now, leaseMs: 30_000, maxClockSkewMs: 1_000, isProven: () => false, agentReadiness: fixedAgentReadiness(), interpreter: null };
  const work = studioWorkRuntime(w.deps, studio, { log: () => { } });
  expect(await work.afterWork(address, actionId, null)).toBe("stopped");
  expect(await w.db.get(hostedActionPath(address.accountId, actionId))).toEqual(w.action);
 });

 test("a stolen claim cannot return a newly signed input", async () => {
  const w = await world();
  const original = w.deps.providerIo!;
  const deps = {
   ...w.deps, providerIo: {
    ...original, async sign(_artifact: StoredArtifact, ttlMs: number) {
     await w.db.transaction(async (tx) => { tx.set(hostedActionPath(address.accountId, actionId), { ...w.action, owner: "replacement", claimId: "replacement-claim", epoch: 2 }); });
     return { url: "https://storage.googleapis.com/test", expiresAtMs: now + ttlMs };
    }
   }
  };
  const policy = studioProviderInputPolicy(deps, w.db, address, actionId, owner, { provider: "fal", endpointId: "fal.queue", operationClass: "still-edit", model: "fal-ai/flux-pro/kontext" }, () => now, 1_000)!;
  await expect(policy.sign(artifact)).rejects.toThrow();
 });

 test("the broker policy is bound to provider, endpoint and class, and unknown routes are refused", async () => {
  const w = await world();
  const binding = { operationId: w.operation.id, operationClass: "still-edit" as const, provider: "fal", model: w.operation.model, leaseExpiresAtMs: w.action.expiresAtMs! };
  expect(studioFetchPolicy(binding, "fal.queue")?.name).toBe("studio.fal");
  expect(studioFetchPolicy({ ...binding, operationClass: "model-3d" }, "fal.queue")).toBeNull();
  expect(studioFetchPolicy({ ...binding, provider: "kie" }, "kie.video")).toBeNull();
  await studioDownloadMedia(w.deps, w.db, address, actionId, owner, "fal.queue", "https://fal.media/result.png", binding, () => now, 1_000);
  expect(w.downloads).toEqual([{ policy: "studio.fal", types: ["image/png", "image/jpeg", "image/webp"] }]);
  await expect(studioDownloadMedia(w.deps, w.db, address, actionId, owner, "fal.queue", "https://fal.media/result.png", { ...binding, model: "different" }, () => now, 1_000)).rejects.toThrow();
  expect(w.downloads).toHaveLength(1);
 });

 test("a broker result returned after a lease is replaced is never released to the caller", async () => {
  const w = await world();
  const deps = {
   ...w.deps, providerIo: {
    ...w.deps.providerIo!, async fetch() {
     await w.db.transaction(async (tx) => { tx.set(hostedActionPath(address.accountId, actionId), { ...w.action, owner: "replacement", claimId: "replacement-claim", epoch: 2 }); });
     return { bytes: new Uint8Array([1]), mediaType: "image/png" };
    }
   }
  };
  const binding = { operationId: w.operation.id, operationClass: "still-edit" as const, provider: "fal", model: w.operation.model, leaseExpiresAtMs: w.action.expiresAtMs! };
  await expect(studioDownloadMedia(deps, w.db, address, actionId, owner, "fal.queue", "https://fal.media/result.png", binding, () => now, 1_000)).rejects.toThrow();
 });

 test("a broker result cannot be returned after its recorded operation changes", async () => {
  const w = await world();
  const deps = {
   ...w.deps, providerIo: {
    ...w.deps.providerIo!, async fetch() {
     await w.db.transaction(async (tx) => { tx.set(hostedOperationPath(address.accountId, w.operation.id), { ...w.operation, state: "unknown" }); });
     return { bytes: new Uint8Array([1]), mediaType: "image/png" };
    }
   }
  };
  const binding = { operationId: w.operation.id, operationClass: "still-edit" as const, provider: "fal", model: w.operation.model, leaseExpiresAtMs: w.action.expiresAtMs! };
  await expect(studioDownloadMedia(deps, w.db, address, actionId, owner, "fal.queue", "https://fal.media/result.png", binding, () => now, 1_000)).rejects.toThrow("operation changed");
 });
});

describe("studio work composition", () => {
 test("provider permits serialize instances and a released permit cannot release its successor", async () => {
  const first = await studioProviderPermit(0);
  expect(first).not.toBeNull();
  let second: (() => void) | null = null;
  let third: (() => void) | null = null;
  try {
   const waiting = studioProviderPermit(1_000);
   expect(await studioProviderPermit(0)).toBeNull();
   first!();
   second = await waiting;
   expect(second).not.toBeNull();
   first!();
   expect(await studioProviderPermit(0)).toBeNull();
   second!();
   third = await studioProviderPermit(0);
   expect(third).not.toBeNull();
  } finally {
   first?.();
   second?.();
   third?.();
  }
 });

 test("a timed-out provider waiter cannot consume a later permit", async () => {
  const first = await studioProviderPermit(0);
  let next: (() => void) | null = null;
  try {
   expect(await studioProviderPermit(1)).toBeNull();
   first!();
   next = await studioProviderPermit(0);
   expect(next).not.toBeNull();
  } finally {
   first?.();
   next?.();
  }
 });

 test("capacity refusal leaves the action unclaimed and makes no provider request", async () => {
  const w = await world();
  const media = await withMemoryMedia(w.deps);
  try {
   const pending: Action = { ...w.action, status: "pending", owner: null, claimId: null, expiresAtMs: null };
   await w.db.transaction(async (tx) => { tx.set(hostedActionPath(address.accountId, actionId), pending); });
   let requests = 0;
   const deps: StudioServerDeps = {
    ...media.deps,
    media: { ...media.deps.media!, store: { ...media.deps.media!.store, async reserveCapacity() { throw new ArtifactCacheCapacityError(1, 0); } } },
    vendorFetch: async () => { requests++; throw new Error("not sent"); },
   };
   const studio: StudioRuntime = { db: w.db, clock: () => now, leaseMs: 30_000, maxClockSkewMs: 1_000, isProven: () => false, agentReadiness: fixedAgentReadiness(), interpreter: null };
   expect(await studioWorkRuntime(deps, studio).stepMedia(address, actionId, now + 10_000)).toBe("nothing");
   expect(await w.db.get(hostedActionPath(address.accountId, actionId))).toEqual(pending);
   expect(requests).toBe(0);
  } finally { await media.close(); }
 });

 test("separate work runtimes wait before claiming and release the permit on errors", async () => {
  const w = await world();
  const media = await withMemoryMedia(w.deps);
  const pending: Action = { ...w.action, status: "pending", owner: null, claimId: null, expiresAtMs: null };
  await w.db.transaction(async (tx) => { tx.set(hostedActionPath(address.accountId, actionId), pending); });
  const studio: StudioRuntime = { db: w.db, clock: () => now, leaseMs: 30_000, maxClockSkewMs: 1_000, isProven: () => false, agentReadiness: fixedAgentReadiness(), interpreter: null };
  const held = await studioProviderPermit(0);
  let last: (() => void) | null = null;
  try {
   const first = studioWorkRuntime(media.deps, studio).stepMedia(address, actionId, now + 10_000);
   const second = studioWorkRuntime(media.deps, studio).stepMedia(address, actionId, now + 10_000);
   await Promise.resolve();
   expect(await w.db.get(hostedActionPath(address.accountId, actionId))).toEqual(pending);
   held!();
   expect((await Promise.allSettled([first, second])).map((result) => result.status)).toEqual(["rejected", "rejected"]);
   last = await studioProviderPermit(0);
   expect(last).not.toBeNull();
  } finally {
   held?.();
   last?.();
   await media.close();
  }
 });

 test("a provider permit granted after the deadline does not claim or call a vendor", async () => {
  const w = await world();
  const pending: Action = { ...w.action, status: "pending", owner: null, claimId: null, expiresAtMs: null };
  await w.db.transaction(async (tx) => { tx.set(hostedActionPath(address.accountId, actionId), pending); });
  let current = now;
  const studio: StudioRuntime = { db: w.db, clock: () => current, leaseMs: 30_000, maxClockSkewMs: 1_000, isProven: () => false, agentReadiness: fixedAgentReadiness(), interpreter: null };
  const held = await studioProviderPermit(0);
  let next: (() => void) | null = null;
  try {
   const work = studioWorkRuntime(w.deps, studio);
   const waiting = work.stepMedia(address, actionId, now + 500);
   await Promise.resolve();
   current = now + 500;
   held!();
   expect(await waiting).toBe("nothing");
   expect(await work.stepMedia(address, actionId, now + 500)).toBe("nothing");
   expect(await w.db.get(hostedActionPath(address.accountId, actionId))).toEqual(pending);
   next = await studioProviderPermit(0);
   expect(next).not.toBeNull();
  } finally {
   held?.();
   next?.();
  }
 });

 test("generation cannot claim if transactional reads cross its admission deadline", async () => {
  const w = await world();
  const media = await withMemoryMedia(w.deps);
  const pending: Action = { ...w.action, kind: STUDIO_GENERATE_ACTION_KIND, status: "pending", owner: null, claimId: null, expiresAtMs: null };
  await w.db.transaction(async (tx) => { tx.set(hostedActionPath(address.accountId, actionId), pending); });
  const deadline = now + 100;
  let current = now;
  const db: StateDatabase = {
   get: (path) => w.db.get(path),
   listActions: (accountKey, productionId) => w.db.listActions(accountKey, productionId),
   transaction: (body) => w.db.transaction((tx) => body({
    ...tx,
    async get<T>(path: string) {
     const value = await tx.get<T>(path);
     if (path === hostedActionPath(address.accountId, actionId)) current = deadline;
     return value;
    },
   })),
  };
  const studio: StudioRuntime = { db, clock: () => current, leaseMs: 30_000, maxClockSkewMs: 1_000, isProven: () => false, agentReadiness: fixedAgentReadiness(), interpreter: null };
  try {
   expect(await studioWorkRuntime(media.deps, studio).stepGeneration(address, actionId, deadline)).toBe("nothing");
   expect(await w.db.get(hostedActionPath(address.accountId, actionId))).toEqual(pending);
   expect(current).toBe(deadline);
  } finally { await media.close(); }
 });

 test("uses the running server database and never reports refresh complete without account discovery", async () => {
  const w = await world();
  const runtimeDb = new MemoryStateDatabase();
  const studio: StudioRuntime = { db: runtimeDb, clock: () => now, leaseMs: 30_000, maxClockSkewMs: 1_000, isProven: () => false, agentReadiness: fixedAgentReadiness(), interpreter: null };
  let calls = 0;
  const work = studioWorkRuntime(w.deps, studio, { refreshChecks: async () => { calls++; return { leftOwed: 0 }; }, log: () => { } });
  expect(work.db).toBe(runtimeDb);
  expect((await refreshStudioReleases(work, { untilMs: now + 1000 })).state).toBe("unavailable");
  expect(calls).toBe(0);
  expect(work.resumeRendererWait).toBeUndefined();
  const withRenderer = studioWorkRuntime(w.deps, studio, { renderer: { maxOutputBytes: 1024, async render() { throw new Error("not used"); } } });
  expect(typeof withRenderer.resumeRendererWait).toBe("function");
  expect(studioWorkMountOf(w.deps, studio)).toBeNull();
  const mount = studioWorkMountOf({ ...w.deps, sweeperEmail: "sweep@example.test" }, studio);
  expect(mount?.audience).toBe("http://localhost:8080/__work/sweep");
  const withDirectory = studioWorkRuntime({ ...w.deps, studioAccountsPage: async () => ["invited", "owner"] }, studio);
  expect(await withDirectory.accountsPage!(null, 200)).toEqual(["invited", "owner"]);
  expect((await refreshStudioReleases(withDirectory, { untilMs: now + 1000 })).state).toBe("unavailable");
 });

 test("the editorial relaunch hook is installed only when the studio has both an editorial runtime and a media runtime", async () => {
  const w = await world();
  const base: StudioRuntime = { db: new MemoryStateDatabase(), clock: () => now, leaseMs: 30_000, maxClockSkewMs: 1_000, isProven: () => false, agentReadiness: fixedAgentReadiness(), interpreter: null };
  const editorial = { worker: null, jobs: { async start() { return true; } } };
  const media = {} as NonNullable<StudioRuntime["media"]>;
  expect(studioWorkRuntime(w.deps, base).resumeEditorialRenders).toBeUndefined();
  expect(studioWorkRuntime(w.deps, { ...base, editorial }).resumeEditorialRenders).toBeUndefined();
  expect(studioWorkRuntime(w.deps, { ...base, media }).resumeEditorialRenders).toBeUndefined();
  expect(typeof studioWorkRuntime(w.deps, { ...base, editorial, media }).resumeEditorialRenders).toBe("function");
 });

 test("account discovery issues exactly one bounded Firestore query per page", async () => {
  const documents = ["acct_a", "acct_b", "acct_c", "acct_d", "acct_e"];
  const calls: string[] = [];
  const firestore = {
   collection(name: string) {
    calls.push(`collection:${name}`);
    let after: string | null = null;
    let limit = 0;
    const query = {
     orderBy() { calls.push("orderBy"); return query; },
     select() { calls.push("select"); return query; },
     limit(value: number) { calls.push(`limit:${value}`); limit = value; return query; },
     startAfter(value: string) { calls.push(`after:${value}`); after = value; return query; },
     async get() {
      calls.push("get");
      const start = after === null ? 0 : documents.indexOf(after) + 1;
      return { docs: documents.slice(start, start + limit).map((id) => ({ id })) };
     },
    };
    return query;
   },
  } as unknown as Pick<Firestore, "collection">;
  expect(await readStudioAccountsPage(firestore, null, 2)).toEqual(["acct_a", "acct_b"]);
  expect(await readStudioAccountsPage(firestore, "acct_b", 2)).toEqual(["acct_c", "acct_d"]);
  expect(await readStudioAccountsPage(firestore, "acct_d", 2)).toEqual(["acct_e"]);
  expect(calls.filter((call) => call === "get")).toHaveLength(3);
  expect(calls.filter((call) => call.startsWith("after:"))).toEqual(["after:acct_b", "after:acct_d"]);
  await expect(readStudioAccountsPage(firestore, null, 201)).rejects.toThrow("Invalid account page");
  expect(calls.filter((call) => call === "get")).toHaveLength(3);
 });

 test("timed provider inputs use only granted, measured media metadata", async () => {
  const w = await world();
  let duration: number | null = 12.5;
  const store: StudioMediaStore = {
   async stat(target, value) { return target.productionId === address.productionId && value === digest ? { digest, bytes: 4, mediaType: "video/mp4", durationSeconds: duration } : null; },
   async put() { throw new Error("not used"); },
   async putLayer() { throw new Error("not used"); },
   async statLayer() { throw new Error("not used"); },
   async readRangeLayer() { throw new Error("not used"); },
   async readRange() { return null; },
   artifactStore() { return content; },
  };
  const deps: StudioServerDeps = { ...w.deps, media: { store, tool: null, jobs: { async start() { return false; } }, async notify() { } } };
  const studio: StudioRuntime = { db: w.db, clock: () => now, leaseMs: 30_000, maxClockSkewMs: 1_000, isProven: () => false, agentReadiness: fixedAgentReadiness(), interpreter: null };
  const runtime = studioMediaRuntimeOf(deps, studio, address, actionId, owner);
  const input = { artifactId: "take/SH1/1", revision: 1, digest, mediaType: "video/mp4", durationSeconds: 999 };
  expect(await runtime.measuredDuration(address, input)).toBe(12.5);
  duration = null;
  expect(await runtime.measuredDuration(address, input)).toBeNull();
  expect(await runtime.measuredDuration({ ...address, productionId: "other" }, input)).toBeNull();
  expect(await runtime.measuredDuration(address, { ...input, mediaType: "audio/mp4" })).toBeNull();
  const direct = await runtime.transport.prepare({ schemaVersion: 1, operationClass: "sound-effect", provider: "elevenLabs", model: "eleven_text_to_sound_v2", kind: "sound_effect", description: "soft rain", durationSeconds: 3 });
  expect(direct.transport.endpointId).toBe("elevenlabs.sfx");
  await expect(runtime.transport.prepare({ schemaVersion: 1, operationClass: "shot-edit", provider: "atlasCloud", model: "alibaba/happyhorse-1.0/video-edit", kind: "video_edit", base: input, instruction: "remove the shadow", area: null })).rejects.toThrow("result route is not yet verified");
 });

 test("an unknown Oxen operation cannot reconcile without its original bound repository", async () => {
  const w = await world();
  const operation: ProviderOperation = { ...w.operation, provider: "oxen", endpointId: "oxen.video", model: "oxen/model", operationClass: "shot-video", state: "unknown", providerJobId: null, transportDigest: "transport" };
  let guarded = false;
  expect(await reconcileStudioUnknownOxen(w.deps, w.db, address, operation, async () => { guarded = true; }, null, () => now, 1_000)).toBe("held");
  expect(guarded).toBe(false);
 });

 test("a terminal Oxen parent records a real failed poll once and never polls over existing evidence", async () => {
  const w = await oxenWorld();
  const dir = await mkdtemp(join(tmpdir(), "studio-oxen-evidence-"));
  try {
   const driver = new MemoryGcsStorageDriver();
   const contentStore = new GcsArtifactStore({ bucket: "oxen-test", storageDriver: driver, localCacheDir: dir, prefix: STUDIO_MEDIA_PREFIX, immutableWrites: true });
   const store = createStudioMediaStore({ db: w.db, bucket: "oxen-test", driver, cacheDir: dir, probe: async () => ({ durationSeconds: 1 }) });
   const operation: ProviderOperation = { ...w.current, state: "acknowledged", providerJobId: "job-failure", acknowledgementDigest: "ack" };
   await w.db.transaction(async (tx) => {
    tx.set(hostedActionPath(address.accountId, actionId), { ...w.pendingParent, status: "succeeded", result: { outcome: "held", reason: "submission_unknown", detail: "The provider reported a terminal failure that this production cannot attest. The reservation remains until the owner resolves it.", route: "A" } });
    tx.set(hostedOperationPath(address.accountId, operation.id), operation);
   });
   let calls = 0;
   const deps: StudioServerDeps = {
    ...w.deps,
    providerIo: { ...w.deps.providerIo!, content: contentStore },
    media: { store, tool: null, jobs: { async start() { return true; } }, async notify() { } },
    vendorFetch: async () => {
     calls++;
     return new Response(JSON.stringify({ generation_id: "job-failure", status: "failed" }), { status: 200, headers: { "content-type": "application/json" } });
    },
   };
   const studio: StudioRuntime = { db: w.db, clock: () => now, leaseMs: 30_000, maxClockSkewMs: 1_000, isProven: () => false, agentReadiness: fixedAgentReadiness(), interpreter: null };
   const work = studioWorkRuntime(deps, studio);
   let saved: StudioOxenReconcileState = { job: null, ready: null, failure: null, held: null };
   const save = async (value: StudioOxenReconcileState) => { saved = value; };
   const deadlines = { admissionUntilMs: now + 10_000, claimUntilMs: now + 60_000 };
   expect(await work.reconcileUnknown(address, operation, w.guard, saved, save, deadlines)).toBe("held");
   expect(calls).toBe(1);
   expect(await w.db.get(studioProviderFailurePath(address.accountId, operation.id))).toMatchObject({ providerJobId: "job-failure", status: "failed" });
   expect(await work.reconcileUnknown(address, operation, w.guard, saved, save, deadlines)).toBe("held");
   expect(calls).toBe(1);
   expect(await w.db.get(hostedOperationPath(address.accountId, operation.id))).toEqual(operation);
   expect(await w.db.get(reservationPath(address.accountId, operation.id))).toMatchObject({ status: "reserved", maximumMicros: 100 });
  } finally { await rm(dir, { recursive: true, force: true }); }
 });

 test("a terminal unknown Oxen failure is durable without acknowledging or polling again", async () => {
  const w = await oxenWorld();
  const dir = await mkdtemp(join(tmpdir(), "studio-oxen-unknown-"));
  try {
   const driver = new MemoryGcsStorageDriver();
   const contentStore = new GcsArtifactStore({ bucket: "oxen-test", storageDriver: driver, localCacheDir: dir, prefix: STUDIO_MEDIA_PREFIX, immutableWrites: true });
   const store = createStudioMediaStore({ db: w.db, bucket: "oxen-test", driver, cacheDir: dir, probe: async () => ({ durationSeconds: 1 }) });
   await w.db.transaction(async (tx) => { tx.set(hostedActionPath(address.accountId, actionId), { ...w.pendingParent, status: "failed" }); });
   let calls = 0;
   const deps: StudioServerDeps = {
    ...w.deps,
    providerIo: { ...w.deps.providerIo!, content: contentStore },
    media: { store, tool: null, jobs: { async start() { return true; } }, async notify() { } },
    vendorFetch: async () => {
     calls++;
     return new Response(JSON.stringify({ generation_id: "job-failure", status: "failed" }), { status: 200, headers: { "content-type": "application/json" } });
    },
   };
   const studio: StudioRuntime = { db: w.db, clock: () => now, leaseMs: 30_000, maxClockSkewMs: 1_000, isProven: () => false, agentReadiness: fixedAgentReadiness(), interpreter: null };
   const work = studioWorkRuntime(deps, studio);
   let saved: StudioOxenReconcileState = { job: { providerJobId: "job-failure", acknowledgementDigest: "ack" }, ready: null, failure: null, held: null };
   const save = async (value: StudioOxenReconcileState) => { saved = value; };
   const deadlines = { admissionUntilMs: now + 10_000, claimUntilMs: now + 60_000 };
   expect(await work.reconcileUnknown(address, w.current, w.guard, saved, save, deadlines)).toBe("held");
   expect(saved.failure).toMatchObject({ providerJobId: "job-failure", status: "failed" });
   expect(await work.reconcileUnknown(address, w.current, w.guard, saved, save, deadlines)).toBe("held");
   expect(calls).toBe(1);
   expect(await w.db.get(hostedOperationPath(address.accountId, w.current.id))).toEqual(w.current);
   expect(await w.db.get(reservationPath(address.accountId, w.current.id))).toMatchObject({ status: "reserved", maximumMicros: 100 });
  } finally { await rm(dir, { recursive: true, force: true }); }
 });

 test("terminal Oxen discovery checkpoints the job without acknowledging or polling it", async () => {
  const w = await oxenWorld();
  const media = await withMemoryMedia(w.deps);
  try {
   await w.db.transaction(async (tx) => { tx.set(hostedActionPath(address.accountId, actionId), { ...w.pendingParent, status: "failed" }); });
   const studio: StudioRuntime = { db: w.db, clock: () => now, leaseMs: 30_000, maxClockSkewMs: 1_000, isProven: () => false, agentReadiness: fixedAgentReadiness(), interpreter: null };
   const work = studioWorkRuntime(media.deps, studio, { oxenTarget: async () => w.target });
   let saved: StudioOxenReconcileState = { job: null, ready: null, failure: null, held: null };
   const result = await work.reconcileUnknown(address, w.current, w.guard, saved, async (value) => { saved = value; }, { admissionUntilMs: now + 10_000, claimUntilMs: now + 60_000 });
   expect(result).toBe("pending");
   expect(saved.job?.providerJobId).toBe(w.fake.generations[0]!.generationId);
   expect(w.fake.requests.filter((request) => request.method === "GET")).toHaveLength(5);
   expect(w.fake.generations[0]!.polls).toBe(0);
   expect(await w.db.get(hostedOperationPath(address.accountId, w.current.id))).toEqual(w.current);
  } finally { await media.close(); }
 });

 test("terminal Oxen discovery holds when its original transport binding is missing", async () => {
  const w = await oxenWorld();
  const media = await withMemoryMedia(w.deps);
  try {
   await w.db.transaction(async (tx) => { tx.set(hostedActionPath(address.accountId, actionId), { ...w.pendingParent, status: "failed" }); });
   const studio: StudioRuntime = { db: w.db, clock: () => now, leaseMs: 30_000, maxClockSkewMs: 1_000, isProven: () => false, agentReadiness: fixedAgentReadiness(), interpreter: null };
   const work = studioWorkRuntime(media.deps, studio, { oxenTarget: async () => w.target });
   const { transportDigest, ...unbound } = w.current;
   expect(transportDigest).toBeDefined();
   let saved: StudioOxenReconcileState = { job: null, ready: null, failure: null, held: null };
   expect(await work.reconcileUnknown(address, unbound, w.guard, saved, async (value) => { saved = value; }, { admissionUntilMs: now + 10_000, claimUntilMs: now + 60_000 })).toBe("held");
   expect(saved.held).toBe("transport_binding_unavailable");
   expect(w.fake.requests.filter((request) => request.method === "GET")).toHaveLength(0);
   expect(await w.db.get(reservationPath(address.accountId, w.current.id))).toMatchObject({ status: "reserved" });
  } finally { await media.close(); }
 });

 test("an injected continuation guard permits five separately authorized fake Oxen reads and adoption", async () => {
  const w = await oxenWorld();
  let guards = 0;
  const guard = async (tx: StateTransaction) => { guards++; await w.guard(tx); };
  expect(await reconcileStudioUnknownOxen(w.deps, w.db, address, w.current, guard, w.target, () => now, 1_000)).toBe("adopted");
  const operation = await w.db.get<ProviderOperation>(hostedOperationPath(address.accountId, w.current.id));
  expect(operation?.state).toBe("acknowledged");
  expect(operation?.providerJobId).toBe(w.fake.generations[0]!.generationId);
  expect(w.fake.requests.filter((request) => request.method === "GET")).toHaveLength(5);
  expect(guards).toBeGreaterThanOrEqual(13);
  expect(await w.db.get(reservationPath(address.accountId, w.current.id))).toMatchObject({ status: "reserved", maximumMicros: 100 });
 });

 test("an Oxen listing cannot adopt after the reconciliation claim is replaced", async () => {
  const w = await oxenWorld();
  let reads = 0;
  const deps: StudioServerDeps = {
   ...w.deps, vendorFetch: async (input, init) => {
    const response = await w.fake.fetch(input, init);
    if (++reads === 1) await w.db.transaction(async (tx) => { tx.set(w.claimPath, { active: false }); });
    return response;
   }
  };
  await expect(reconcileStudioUnknownOxen(deps, w.db, address, w.current, w.guard, w.target, () => now, 1_000)).rejects.toThrow();
  expect((await w.db.get<ProviderOperation>(hostedOperationPath(address.accountId, w.current.id)))?.state).toBe("unknown");
  expect(w.fake.requests.filter((request) => request.method === "GET")).toHaveLength(1);
 });

 for (const status of ["succeeded", "failed"] as const) test(`a terminal ${status} parent keeps an unknown Oxen operation owner-settleable`, async () => {
  const w = await oxenWorld();
  await w.db.transaction(async (tx) => { tx.set(hostedActionPath(address.accountId, actionId), { ...w.pendingParent, status }); });
  expect(await reconcileStudioUnknownOxen(w.deps, w.db, address, w.current, w.guard, w.target, () => now, 1_000)).toBe("held");
  expect((await w.db.get<ProviderOperation>(hostedOperationPath(address.accountId, w.current.id)))?.state).toBe("unknown");
  expect(await w.db.get(reservationPath(address.accountId, w.current.id))).toMatchObject({ status: "reserved", maximumMicros: 100 });
  expect(w.fake.requests.filter((request) => request.method === "GET")).toHaveLength(0);
 });

 test("an Oxen parent finishing during its last listing cannot be adopted", async () => {
  const w = await oxenWorld();
  let reads = 0;
  const deps: StudioServerDeps = {
   ...w.deps, vendorFetch: async (input, init) => {
    const response = await w.fake.fetch(input, init);
    if (++reads === 5) await w.db.transaction(async (tx) => { tx.set(hostedActionPath(address.accountId, actionId), { ...w.pendingParent, status: "succeeded" }); });
    return response;
   }
  };
  await expect(reconcileStudioUnknownOxen(deps, w.db, address, w.current, w.guard, w.target, () => now, 1_000)).rejects.toThrow("resume polling");
  expect((await w.db.get<ProviderOperation>(hostedOperationPath(address.accountId, w.current.id)))?.state).toBe("unknown");
  expect(await w.db.get(reservationPath(address.accountId, w.current.id))).toMatchObject({ status: "reserved" });
 });

 test("an Oxen operation cannot adopt without its durable continuation", async () => {
  const w = await oxenWorld();
  await w.db.transaction(async (tx) => { tx.delete(w.continuationPath); });
  await expect(reconcileStudioUnknownOxen(w.deps, w.db, address, w.current, w.guard, w.target, () => now, 1_000)).rejects.toThrow("durable continuation unavailable");
  expect((await w.db.get<ProviderOperation>(hostedOperationPath(address.accountId, w.current.id)))?.state).toBe("unknown");
  expect(w.fake.requests.filter((request) => request.method === "GET")).toHaveLength(0);
 });

 for (const change of ["parent-epoch", "continuation"] as const) test(`an Oxen ${change} change before acknowledgement cannot strand the reservation`, async () => {
  const w = await oxenWorld();
  let reads = 0;
  const deps: StudioServerDeps = {
   ...w.deps, vendorFetch: async (input, init) => {
    const response = await w.fake.fetch(input, init);
    if (++reads === 5) await w.db.transaction(async (tx) => {
     if (change === "parent-epoch") tx.set(hostedActionPath(address.accountId, actionId), { ...w.pendingParent, epoch: w.pendingParent.epoch + 1 });
     else tx.delete(w.continuationPath);
    });
    return response;
   }
  };
  await expect(reconcileStudioUnknownOxen(deps, w.db, address, w.current, w.guard, w.target, () => now, 1_000)).rejects.toThrow();
  expect((await w.db.get<ProviderOperation>(hostedOperationPath(address.accountId, w.current.id)))?.state).toBe("unknown");
  expect(await w.db.get(reservationPath(address.accountId, w.current.id))).toMatchObject({ status: "reserved", maximumMicros: 100 });
 });

 test("a live direct-audio spool blocks a second send and finishes after admission closes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "studio-work-wire-"));
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const spoolObserved = Promise.withResolvers<string>();
  const persist = Promise.withResolvers<void>();
  type StepOutcome = { readonly kind: "resolved"; readonly value: StudioWorkStep } | { readonly kind: "rejected"; readonly error: unknown };
  type ObservedStep = { readonly done: Promise<StepOutcome>; settled(): StepOutcome | undefined };
  const started: ObservedStep[] = [];
  function observe(promise: Promise<StudioWorkStep>): ObservedStep {
   let settled: StepOutcome | undefined;
   const done = promise.then(
    (value): StepOutcome => (settled = { kind: "resolved", value }),
    (error: unknown): StepOutcome => (settled = { kind: "rejected", error }),
   );
   return { done, settled: () => settled };
  }
  function described(outcome: StepOutcome): string {
   if (outcome.kind === "resolved") return `resolved ${JSON.stringify(outcome.value)}`;
   return `rejected ${outcome.error instanceof Error ? `${outcome.error.name}: ${outcome.error.message}` : String(outcome.error)}`;
  }
  async function barrier<T>(name: string, gate: Promise<T>, watched: Readonly<Record<string, ObservedStep>>, state: () => Promise<unknown>): Promise<T> {
   let timer: ReturnType<typeof setTimeout> | undefined;
   // This integration path uses real filesystem and timer scheduling; the watchdog reports a stuck phase.
   const timeout = new Promise<{ readonly kind: "timeout" }>((resolve) => { timer = setTimeout(() => resolve({ kind: "timeout" }), 10_000); });
   try {
    const winner = await Promise.race([
     gate.then((value) => ({ kind: "gate" as const, value })),
     ...Object.entries(watched).map(([label, step]) => step.done.then((outcome) => ({ kind: "step" as const, label, outcome }))),
     timeout,
    ]);
    if (winner.kind === "gate") return winner.value;
    const why = winner.kind === "timeout" ? "neither the signal nor a step outcome arrived" : `step ${winner.label} ${described(winner.outcome)} first`;
    throw new Error(`barrier "${name}" did not open: ${why}; state ${JSON.stringify(await state())}`);
   } finally { clearTimeout(timer); }
  }
  async function resolvedValue(name: string, outcome: StepOutcome, state: () => Promise<unknown>): Promise<StudioWorkStep> {
   if (outcome.kind === "resolved") return outcome.value;
   throw new Error(`step "${name}" ${described(outcome)}; state ${JSON.stringify(await state())}`, { cause: outcome.error });
  }
  try {
   const db = new MemoryStateDatabase();
   const driver = new MemoryGcsStorageDriver();
   const fake = createElevenLabsWireFake();
   let current = Date.now();
   let start = current;
   const clock = () => current;
   const target = { accountId: F3_ACCOUNT_ID, productionId: F3_PRODUCTION_ID };
   const other = { ...target, productionId: `${target.productionId}-other` };
   const catalog = loadProviderCatalog();
   const routing = defaultClassRoutingRecords({ productionId: target.productionId, catalog: catalog.entries, operationClasses: ["final-voice"] }).records;
   await commissionStudioProduction(db, { ...target, budgetLimitMicros: 10_000_000, policy: f3Policy(), classRouting: routing }, { clock });
   const otherRouting = defaultClassRoutingRecords({ productionId: other.productionId, catalog: catalog.entries, operationClasses: ["final-voice"] }).records;
   await commissionStudioProduction(db, { ...other, budgetLimitMicros: 10_000_000, policy: policyFor(other.productionId), classRouting: otherRouting }, { clock });
   expect((await readStudioPolicy(db, other)).productionId).toBe(other.productionId);
   await db.transaction(async (tx) => {
    tx.create(operationClassSettingsPath(target.accountId), { schemaVersion: 1, revision: 1, classes: { "final-voice": { maxOperationMicroUsd: 1_000_000 } } });
   });
   const store = createStudioMediaStore({ db, bucket: "runtime-wire-test", driver, cacheDir: dir, probe: async () => ({ durationSeconds: 3 }) });
   let intercepted = false;
   const guardedStore: StudioMediaStore = {
    ...store,
    artifactStore(owner, guard, options) {
     const original = store.artifactStore(owner, guard, options);
     return {
      ...original,
      async put(input, mediaType) {
       if (typeof input === "string" && !intercepted) {
        intercepted = true;
        spoolObserved.resolve(input);
        await persist.promise;
       }
       return original.put(input, mediaType);
      },
     };
    },
   };
   const source = new GcsArtifactStore({ bucket: "runtime-wire-test", storageDriver: driver, localCacheDir: dir, prefix: STUDIO_MEDIA_PREFIX, immutableWrites: true });
   const io: StudioProviderIo = {
    content: source,
    async sign() { throw new Error("speech has no signed input"); },
    async fetch() { throw new Error("speech returns bytes directly"); },
   };
   const fetches: string[] = [];
   const deps: StudioServerDeps = {
    config: readStudioConfig({ STUDIO_PUBLIC_ORIGIN: "http://localhost:8080" }), db, clock: { now: clock },
    vendorFetch: async (input, init) => {
     fetches.push(String(input));
     const response = await fake.fetch(input, init);
     if (fake.generations.length !== 1) return response;
     const reader = response.body?.getReader();
     if (reader === undefined) throw new Error("the fake returned no audio");
     let firstChunk = true;
     return new Response(new ReadableStream({
      async pull(controller) {
       if (firstChunk) {
        firstChunk = false;
        entered.resolve();
        await release.promise;
        current = start + 20_000;
       }
       const part = await reader.read();
       if (part.done) controller.close(); else controller.enqueue(part.value);
      },
     }), { status: response.status, headers: response.headers });
    }, vaultMaster: new Uint8Array(32).fill(5), providerIo: io,
    media: { store: guardedStore, tool: null, jobs: { async start() { return false; } }, async notify() { } },
    pricing: { trustedTariffKeys: {}, quoteMaxAgeMs: null },
   };
   await studioVault(deps).save({ accountId: target.accountId }, "elevenLabs", ELEVENLABS_FAKE_API_KEY);
   const station = OPERATION_CLASSES["final-voice"].owningStation;
   if (station.kind !== "fixed") throw new Error("final-voice has no fixed stage");
   const stationId = creativeStationSchema.parse(station.station);
   const queued = await enqueueStudioMediaJob(db, target, {
    operationClass: "final-voice", unit: { kind: "test", id: "line-one" }, stationId, scope: null,
    draft: { kind: "speech", text: "A spoken line.", voice: { provider: "elevenLabs", id: "voice-1" }, languageCode: null, settings: null },
    technique: null, pin: { provider: "elevenLabs", model: "eleven_v4" }, attempt: 1,
    result: { artifactId: "voice/line-one/1", type: "voice-take", summary: "A spoken line", inputs: [] },
   }, { clock });
   const otherQueued = await enqueueStudioMediaJob(db, other, {
    operationClass: "final-voice", unit: { kind: "test", id: "line-two" }, stationId, scope: null,
    draft: { kind: "speech", text: "Another spoken line.", voice: { provider: "elevenLabs", id: "voice-1" }, languageCode: null, settings: null },
    technique: null, pin: { provider: "elevenLabs", model: "eleven_v4" }, attempt: 1,
    result: { artifactId: "voice/line-two/1", type: "voice-take", summary: "Another spoken line", inputs: [] },
   }, { clock });
   const studio: StudioRuntime = { db, clock, leaseMs: 30_000, maxClockSkewMs: 1_000, isProven: () => false, agentReadiness: fixedAgentReadiness(), interpreter: null };
   const ledger = new StudioSpoolLedger({ root: join(dir, "spool"), maxBytes: MiB, log: () => { } });
   const work = studioWorkRuntime(deps, studio, { directAudioSpool: ledger, log: () => { } });
   start = Date.now();
   current = start;
   const state = async () => {
    const view = (action: Action | null) => action === null ? null : { status: action.status, epoch: action.epoch, result: action.result };
    return {
     first: view(await db.get<Action>(hostedActionPath(target.accountId, queued.actionId))),
     other: view(await db.get<Action>(hostedActionPath(other.accountId, otherQueued.actionId))),
     generations: fake.generations.length, fetches, spoolUsedBytes: ledger.usedBytes, fakeClockAdvanceMs: current - start,
    };
   };
   const first = observe(work.stepMedia(target, queued.actionId, start + 10_000));
   started.push(first);
   await barrier("vendor audio body", entered.promise, { first }, state);
   const second = observe(work.stepMedia(other, otherQueued.actionId, start + 10_000));
   started.push(second);
   await Promise.resolve();
   const earlySecond = second.settled();
   expect(earlySecond === undefined || (earlySecond.kind === "resolved" && earlySecond.value === "nothing")).toBe(true);
   expect(fake.generations).toHaveLength(1);
   expect((await db.get<Action>(hostedActionPath(other.accountId, otherQueued.actionId)))?.status).toBe("pending");
   release.resolve();
   const spool = await barrier("spooled result publication", spoolObserved.promise, { first }, state);
   expect(existsSync(spool)).toBe(true);
   expect(fake.generations).toHaveLength(1);
   expect(ledger.usedBytes).toBe(ledger.maxBytes);
   const duringPublish = second.settled();
   expect(duringPublish === undefined || (duringPublish.kind === "resolved" && duringPublish.value === "nothing")).toBe(true);
   expect((await db.get<Action>(hostedActionPath(other.accountId, otherQueued.actionId)))?.status).toBe("pending");
   persist.resolve();
   expect(await resolvedValue("first", await barrier("first completion", first.done, {}, state), state)).toBe("finished");
   expect(existsSync(spool)).toBe(false);
   expect(await resolvedValue("second", await barrier("second refusal", second.done, {}, state), state)).toBe("nothing");
   const refused = await db.get<Action>(hostedActionPath(other.accountId, otherQueued.actionId));
   expect(refused?.status).toBe("pending");
   expect(refused?.epoch).toBe(0);
   expect(fake.generations).toHaveLength(1);
   expect(ledger.usedBytes).toBe(0);
   expect(current).toBeGreaterThan(start + 10_000);
   const third = observe(work.stepMedia(other, otherQueued.actionId, current + 10_000));
   started.push(third);
   expect(await resolvedValue("third", await barrier("post-admission completion", third.done, {}, state), state)).toBe("finished");
   expect(fake.generations).toHaveLength(2);
   expect(ledger.usedBytes).toBe(0);
   const action = await db.get<Action>(hostedActionPath(target.accountId, queued.actionId));
   expect(action?.status).toBe("succeeded");
   expect(action?.result).toMatchObject({ outcome: "result" });
   const result = await readStudioArtifact(db, { ...target, artifactId: "voice/line-one/1" });
   expect(result).not.toBeNull();
   expect((await store.stat(target, result!.pointer.digest))?.durationSeconds).toBe(3);
   const otherAction = await db.get<Action>(hostedActionPath(other.accountId, otherQueued.actionId));
   expect(otherAction?.status).toBe("succeeded");
   expect(otherAction?.result).toMatchObject({ outcome: "result" });
   expect(await readStudioArtifact(db, { ...other, artifactId: "voice/line-two/1" })).not.toBeNull();
   // Each production holds its own run in its own budget, and neither the runs nor the limits made an account record.
   const budgets = new BudgetRepository(db, target.accountId);
   for (const [address, actionId] of [[target, queued.actionId], [other, otherQueued.actionId]] as const) {
    const membership = await prepareActionOperationMembership(db, address.accountId, address.productionId, actionId);
    const reservation = await db.get<Reservation>(reservationPath(address.accountId, membership.operationIds[0]!));
    expect(reservation).toMatchObject({ productionId: address.productionId, status: "reserved", productionOnly: true });
    expect(await budgets.getProductionBudget(address.productionId)).toMatchObject({ spentMicros: 0, reservedMicros: reservation!.maximumMicros });
   }
   expect(await db.get(legacyAccountBudgetPath(target.accountId))).toBeNull();
  } finally {
   release.resolve();
   persist.resolve();
   const settled = Promise.allSettled(started.map((step) => step.done));
   let timer: ReturnType<typeof setTimeout> | undefined;
   // The real filesystem and permit must settle before deleting their private test directory.
   const finished = await Promise.race([
    settled.then(() => true),
    new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), 10_000); }),
   ]);
   clearTimeout(timer);
   if (finished) await rm(dir, { recursive: true, force: true });
   else void settled.then(() => rm(dir, { recursive: true, force: true })).catch((error: unknown) => console.error("studio test cleanup failed", error));
  }
 });
});

describe("speech evidence", () => {
 test("a voice take reports a model only when its operation, pin and draft agree", async () => {
  const w = await directAudioWorld();
  try {
   const queued = await w.enqueue("spoken");
   expect(await w.work.stepMedia(w.target, queued.actionId, Date.now() + 10_000)).toBe("finished");
   const take = async () => (await loadStudioArtifacts(w.db, w.target, ["voice-take"]))[0]!;
   const voice = { provider: "elevenLabs", voiceId: "voice-1", settings: null };
   const recorded = await take();
   expect(recorded.voice).toStrictEqual({ ...voice, model: "eleven_v4" });

   const source = await readStudioArtifact(w.db, { ...w.target, artifactId: queued.payload.result.artifactId });
   const path = hostedOperationPath(w.target.accountId, source!.revision.operationId!);
   const operation = (await w.db.get<ProviderOperation>(path))!;
   const { model, ...withoutModel } = operation;
   expect(model).toBe("eleven_v4");
   for (const changed of [withoutModel, { ...operation, model: "eleven_v3" }, { ...operation, provider: "atlasCloud" }]) {
    await w.db.transaction(async (tx) => { tx.set(path, changed); });
    expect((await take()).voice).toBeUndefined();
   }
   await w.db.transaction(async (tx) => { tx.set(path, operation); });

   const action = (await w.action(queued.actionId))!;
   const { draft, pin } = queued.payload;
   if (draft.kind !== "speech" || pin === null) throw new Error("expected pinned speech");
   for (const [change, expected] of [
    [{ pin: { ...pin, model: "eleven_v3" } }, undefined],
    [{ pin: { provider: pin.provider } }, undefined],
    [{ pin: { ...pin, extra: true } }, undefined],
    [{ draft: { ...draft, voice: { ...draft.voice, provider: "atlasCloud" } } }, undefined],
    [{ pin: null }, voice],
   ] as const) {
    await w.db.transaction(async (tx) => {
     tx.set(hostedActionPath(w.target.accountId, queued.actionId), { ...action, payload: { ...queued.payload, ...change } });
    });
    expect((await take()).voice).toStrictEqual(expected);
   }
  } finally { await w.close(); }
 });

 test("a kept take resolves its original scratch operation even after the scratch is replaced", async () => {
  const w = await directAudioWorld();
  try {
   const queued = await w.enqueue("intro", "elevenLabs", "scratch-narration");
   expect(await w.work.stepMedia(w.target, queued.actionId, Date.now() + 10_000)).toBe("finished");
   const first = (await loadStudioArtifacts(w.db, w.target, ["scratch-narration"]))[0]!;
   // Scratch snapshots are also hashed by existing readers. Their source metadata must not alter that record.
   expect(first).toStrictEqual({
    artifactId: "scratch-narration/intro", type: "scratch-narration", revision: 1, digest: first.digest,
    content: null, inputDigest: first.inputDigest,
   });
   const inputs = [{ artifactId: first.artifactId, revision: first.revision, digest: first.digest }];
   const transform = {
    ...w.target, origin: "transform" as const, author: { kind: "system" as const, component: "studio.audio" },
    content: null, digest: first.digest, inputDigest: first.inputDigest!,
   };
   await writeStudioArtifact(w.db, {
    ...transform, artifactId: "voice-take/intro/1", type: "voice-take", baseRevision: null, summary: "Kept narration",
    inputs, lineage: { from: "sources", refs: inputs },
   });
   await writeStudioArtifact(w.db, {
    ...transform, artifactId: first.artifactId, type: "scratch-narration", baseRevision: first.revision, summary: "Replaced narration",
    inputs: [], lineage: { from: "no_recording_content" },
   });
   const replacement = (await loadStudioArtifacts(w.db, w.target, ["scratch-narration"]))[0]!;
   expect(replacement.revision).toBe(first.revision + 1);
   expect(replacement).not.toHaveProperty("voice");
   const [kept] = await loadStudioArtifacts(w.db, w.target, ["voice-take"]);
   expect(kept?.voice).toStrictEqual({ provider: "elevenLabs", voiceId: "voice-1", settings: null, model: "eleven_v4" });
  } finally { await w.close(); }
 });
});

describe("direct-audio spool admission", () => {
 test("production reserves the complete media maximum", () => {
  expect(STUDIO_MEDIA_MAX_BYTES).toBe(2 * 1024 ** 3);
  expect(studioDirectAudioSpool().maxBytes).toBe(STUDIO_MEDIA_MAX_BYTES);
 });

 test("spool exhaustion leaves the action, budget and permit untouched", async () => {
  const w = await directAudioWorld({ spoolBytes: MiB });
  let held: StudioSpoolReservation | null = null;
  try {
   held = await w.spool.reserve(w.spool.maxBytes, Date.now() + 5_000);
   expect(held).not.toBeNull();
   const queued = await w.enqueue("no-spool");
   const before = await w.action(queued.actionId);
   const operationId = hostedOperationId(w.target.productionId, queued.payload.logicalStepId, queued.payload.expectedOrdinal);
   w.reserveSpy.mockClear();
   expect(await w.work.stepMedia(w.target, queued.actionId, Date.now() + 500)).toBe("nothing");
   expect(await w.action(queued.actionId)).toEqual(before);
   expect(await w.db.get(hostedOperationPath(w.target.accountId, operationId))).toBeNull();
   expect(await w.db.get(hostedOperationAdmissionPath(w.target.accountId, w.target.productionId, queued.payload.logicalStepId))).toBeNull();
   expect(await w.db.get(reservationPath(w.target.accountId, operationId))).toBeNull();
   expect(await w.index(queued.actionId)).toBeNull();
   expect(await new BudgetRepository(w.db, w.target.accountId).getProductionBudget(w.target.productionId)).toMatchObject({ reservedMicros: 0, spentMicros: 0 });
   expect(await w.db.get(legacyAccountBudgetPath(w.target.accountId))).toBeNull();
   expect(w.fetches).toHaveLength(0);
   expect(w.spool.usedBytes).toBe(w.spool.maxBytes);
   expect(w.reserveSpy.mock.calls[0]?.[0]).toBe(w.spool.maxBytes);
   const capacity = await w.store.reserveCapacity!(w.cacheBytes, Date.now() + 1_000);
   capacity.release();
   expect(await w.work.stepMedia(w.target, queued.actionId, Date.now() + 500)).toBe("nothing");
   expect(w.reserveSpy).toHaveBeenCalledTimes(2);
   expect(await held!.release()).toBe(true);
   expect(await w.work.stepMedia(w.target, queued.actionId, Date.now() + 5_000)).toBe("finished");
   expect(w.fake.generations).toHaveLength(1);
   expect((await w.action(queued.actionId))?.status).toBe("succeeded");
  } finally {
   if (held !== null) await held.release();
   await w.close();
  }
 });

 test("foreign pins exhausting cache prevent a claim before spool admission", async () => {
  const w = await directAudioWorld();
  const blocker = Promise.withResolvers<void>();
  const pinned = Promise.withResolvers<void>();
  const foreign = withArtifactScope({ untilMs: Date.now() + 10_000 }, async () => {
   await w.source.put(new Uint8Array(w.cacheBytes).fill(0x22), "application/octet-stream");
   holdArtifactScope(blocker.promise);
   pinned.resolve();
  });
  try {
   await pinned.promise;
   const queued = await w.enqueue("no-cache");
   const before = await w.action(queued.actionId);
   const operationId = hostedOperationId(w.target.productionId, queued.payload.logicalStepId, queued.payload.expectedOrdinal);
   expect(await w.work.stepMedia(w.target, queued.actionId, Date.now() + 500)).toBe("nothing");
   expect(await w.action(queued.actionId)).toEqual(before);
   expect(await w.db.get(hostedOperationPath(w.target.accountId, operationId))).toBeNull();
   expect(await w.db.get(hostedOperationAdmissionPath(w.target.accountId, w.target.productionId, queued.payload.logicalStepId))).toBeNull();
   expect(await w.db.get(reservationPath(w.target.accountId, operationId))).toBeNull();
   expect(await w.index(queued.actionId)).toBeNull();
   expect(await new BudgetRepository(w.db, w.target.accountId).getProductionBudget(w.target.productionId)).toMatchObject({ reservedMicros: 0, spentMicros: 0 });
   expect(await w.db.get(legacyAccountBudgetPath(w.target.accountId))).toBeNull();
   expect(w.fetches).toHaveLength(0);
   expect(w.spool.usedBytes).toBe(0);
   expect(w.reserveSpy).not.toHaveBeenCalled();
   blocker.resolve();
   await foreign;
   const capacity = await w.store.reserveCapacity!(w.cacheBytes, Date.now() + 1_000);
   capacity.release();
   expect(await w.work.stepMedia(w.target, queued.actionId, Date.now() + 5_000)).toBe("finished");
   expect(w.fake.generations).toHaveLength(1);
  } finally {
   blocker.resolve();
   await foreign;
   await w.close();
  }
 });

 for (const scenario of [
  { name: "under the cache cap with foreign pins", bytes: 3 * MiB, pinned: true },
  { name: "exactly at the cache cap with foreign pins", bytes: 4 * MiB, pinned: true },
  { name: "above the cache cap but within the spool cap", bytes: 6 * MiB, pinned: false },
 ]) test(`publishes direct audio ${scenario.name}`, async () => {
  const w = await directAudioWorld({ audioBytes: scenario.bytes, spoolBytes: 16 * MiB });
  const blocker = Promise.withResolvers<void>();
  const pinned = Promise.withResolvers<void>();
  const foreign = scenario.pinned ? withArtifactScope({ untilMs: Date.now() + 30_000 }, async () => {
   await w.source.put(new Uint8Array(2 * MiB).fill(0x22), "application/octet-stream");
   holdArtifactScope(blocker.promise);
   pinned.resolve();
  }) : null;
  try {
   if (foreign !== null) await pinned.promise;
   const queued = await w.enqueue(`publish-${scenario.bytes}`);
   const digest = `sha256:${createHash("sha256").update(w.audio).digest("hex")}`;
   let publishedFile = "";
   w.onPublish((path) => {
    const reservation = w.reservations.at(-1);
    expect(reservation).toBeDefined();
    expect(path).toBe(join(reservation!.directory, "result"));
    expect(existsSync(path)).toBe(true);
    expect(w.spool.usedBytes).toBe(w.spool.maxBytes);
    publishedFile = path;
   });
   expect(await w.work.stepMedia(w.target, queued.actionId, Date.now() + 10_000)).toBe("finished");
   expect(w.reserveSpy.mock.calls.at(-1)?.[0]).toBe(w.spool.maxBytes);
   expect(publishedFile).not.toBe("");
   const hex = digest.slice(7);
   const remotePath = join(STUDIO_MEDIA_PREFIX, "sha256", hex.slice(0, 2), hex);
   const object = await w.driver.download(w.bucket, remotePath);
   expect(object?.bytes.byteLength).toBe(scenario.bytes);
   expect(`sha256:${createHash("sha256").update(object!.bytes).digest("hex")}`).toBe(digest);
   const processDirs = await readdir(w.cacheDir).catch(() => [] as string[]);
   for (const entry of processDirs.filter((name) => name.startsWith("p-"))) {
    expect(existsSync(join(w.cacheDir, entry, remotePath))).toBe(false);
   }
   const action = await w.action(queued.actionId);
   expect(action).toMatchObject({ status: "succeeded", result: { outcome: "result", digest } });
   const membership = await prepareActionOperationMembership(w.db, w.target.accountId, w.target.productionId, queued.actionId);
   expect(membership.operationIds).toHaveLength(1);
   const operation = membership.operationIds[0]!;
   expect(await w.db.get<ProviderOperation>(hostedOperationPath(w.target.accountId, operation))).toMatchObject({ state: "result_ready", resultDigest: digest });
   // The run's most is held in the production's budget alone: no account record exists.
   const reservation = await w.db.get<Reservation>(reservationPath(w.target.accountId, operation));
   expect(reservation).toMatchObject({ status: "reserved", productionOnly: true });
   expect(await new BudgetRepository(w.db, w.target.accountId).getProductionBudget(w.target.productionId)).toMatchObject({ spentMicros: 0, reservedMicros: reservation!.maximumMicros });
   expect(await w.db.get(legacyAccountBudgetPath(w.target.accountId))).toBeNull();
   expect(w.fake.generations).toHaveLength(1);
   expect(existsSync(publishedFile)).toBe(false);
   expect(existsSync(w.reservations.at(-1)!.directory)).toBe(false);
   expect(w.spool.usedBytes).toBe(0);
   if (scenario.pinned) {
    const stillPinned = await w.store.reserveCapacity!(2 * MiB, Date.now() + 1_000);
    stillPinned.release();
    await expect(w.store.reserveCapacity!(2 * MiB + 1, Date.now() + 100)).rejects.toBeInstanceOf(ArtifactCacheCapacityError);
   }
  } finally {
   blocker.resolve();
   if (foreign !== null) await foreign;
   await w.close();
  }
 }, 30_000);

 test("failed spool deletion keeps capacity until a later reserve removes it", async () => {
  let removeWorks = false;
  const w = await directAudioWorld({
   spoolBytes: MiB,
   async remove(path) {
    if (!removeWorks) throw new Error("injected removal failure");
    await rm(path, { recursive: true, force: true });
   },
  });
  try {
   const first = await w.enqueue("leaked-first");
   expect(await w.work.stepMedia(w.target, first.actionId, Date.now() + 5_000)).toBe("finished");
   const leaked = w.reservations.at(-1)!;
   expect(w.spool.usedBytes).toBe(w.spool.maxBytes);
   expect(existsSync(leaked.directory)).toBe(true);
   expect(w.logs).toEqual(["studio direct audio spool removal failed"]);
   const second = await w.enqueue("leaked-second");
   const before = await w.action(second.actionId);
   const budgetBefore = await new BudgetRepository(w.db, w.target.accountId).getProductionBudget(w.target.productionId);
   const secondOperation = hostedOperationId(w.target.productionId, second.payload.logicalStepId, second.payload.expectedOrdinal);
   expect(await w.work.stepMedia(w.target, second.actionId, Date.now() + 500)).toBe("nothing");
   expect(await w.action(second.actionId)).toEqual(before);
   expect(await w.index(second.actionId)).toBeNull();
   expect(await w.db.get(hostedOperationPath(w.target.accountId, secondOperation))).toBeNull();
   expect(await w.db.get(reservationPath(w.target.accountId, secondOperation))).toBeNull();
   expect(await new BudgetRepository(w.db, w.target.accountId).getProductionBudget(w.target.productionId)).toEqual(budgetBefore);
   expect(w.fake.generations).toHaveLength(1);
   expect(w.logs).toEqual(["studio direct audio spool removal failed"]);
   removeWorks = true;
   expect(await w.work.stepMedia(w.target, second.actionId, Date.now() + 5_000)).toBe("finished");
   expect(existsSync(leaked.directory)).toBe(false);
   expect(w.spool.usedBytes).toBe(0);
   expect(w.fake.generations).toHaveLength(2);
  } finally {
   removeWorks = true;
   await w.close();
  }
 });

 for (const leaked of [false, true]) test(`Atlas-bound speech holds without writing the ${leaked ? "recovered" : "unused"} spool`, async () => {
  let removeWorks = !leaked;
  const removedContents: string[][] = [];
  const w = await directAudioWorld({
   async remove(path) {
    if (!removeWorks) throw new Error("injected removal failure");
    removedContents.push(await readdir(path));
    await rm(path, { recursive: true, force: true });
   },
  });
  try {
   if (leaked) {
    const old = await w.spool.reserve(w.spool.maxBytes, Date.now() + 5_000);
    expect(await old!.release()).toBe(false);
   }
   const queued = await w.enqueue(`atlas-${leaked}`, "atlasCloud");
   const before = await w.action(queued.actionId);
   const operationId = hostedOperationId(w.target.productionId, queued.payload.logicalStepId, queued.payload.expectedOrdinal);
   if (leaked) {
    expect(await w.work.stepMedia(w.target, queued.actionId, Date.now() + 500)).toBe("nothing");
    expect(await w.action(queued.actionId)).toEqual(before);
    expect(w.fetches).toHaveLength(0);
    removeWorks = true;
   }
   w.events.length = 0;
   w.reserveSpy.mockClear();
   expect(await w.work.stepMedia(w.target, queued.actionId, Date.now() + 5_000)).toBe("held");
   expect(w.events.indexOf("reserve")).toBeGreaterThanOrEqual(0);
   expect(w.events.indexOf("claim")).toBeGreaterThan(w.events.indexOf("reserve"));
   expect(w.reserveSpy.mock.calls[0]?.[0]).toBe(w.spool.maxBytes);
   expect(await w.action(queued.actionId)).toMatchObject({
    status: "succeeded",
    result: {
     outcome: "held", reason: "route_unavailable",
     detail: "atlasCloud/elevenlabs/v3/text-to-speech cannot take this request (route_unavailable: The provider's result route is not yet verified. Nothing was sent or reserved.)",
    },
   });
   expect(await w.db.get(hostedOperationPath(w.target.accountId, operationId))).toBeNull();
   expect(await w.db.get(hostedOperationAdmissionPath(w.target.accountId, w.target.productionId, queued.payload.logicalStepId))).toBeNull();
   expect(await w.db.get(reservationPath(w.target.accountId, operationId))).toBeNull();
   expect(await w.index(queued.actionId)).toBeNull();
   expect(await new BudgetRepository(w.db, w.target.accountId).getProductionBudget(w.target.productionId)).toMatchObject({ reservedMicros: 0, spentMicros: 0 });
   expect(await w.db.get(legacyAccountBudgetPath(w.target.accountId))).toBeNull();
   expect(w.fetches).toHaveLength(0);
   const reservation = w.reservations.at(-1)!;
   expect(removedContents.at(-1)).toEqual([]);
   expect(existsSync(join(reservation.directory, "result"))).toBe(false);
   expect(existsSync(reservation.directory)).toBe(false);
   expect(w.spool.usedBytes).toBe(0);
  } finally {
   removeWorks = true;
   await w.close();
  }
 });

 test("a failed owned publish releases the spool without a second send", async () => {
  const w = await directAudioWorld({ omitRequestId: true });
  try {
   const queued = await w.enqueue("publish-fails");
   w.failPublish(true);
   await expect(w.work.stepMedia(w.target, queued.actionId, Date.now() + 5_000)).rejects.toThrow("injected owned publish failure");
   const reservation = w.reservations.at(-1)!;
   expect(existsSync(reservation.directory)).toBe(false);
   expect(w.spool.usedBytes).toBe(0);
   expect(w.fake.generations).toHaveLength(1);
   const membership = await prepareActionOperationMembership(w.db, w.target.accountId, w.target.productionId, queued.actionId);
   expect(membership.operationIds).toHaveLength(1);
   const operationId = membership.operationIds[0]!;
   expect(await w.db.get<ProviderOperation>(hostedOperationPath(w.target.accountId, operationId))).toMatchObject({ state: "dispatching", dispatchConsumed: true });
   expect(await w.db.get(reservationPath(w.target.accountId, operationId))).toMatchObject({ status: "reserved" });
   w.failPublish(false);
   expect(await w.work.stepMedia(w.target, queued.actionId, Date.now() + 5_000)).toBe("held");
   expect(await w.action(queued.actionId)).toMatchObject({ result: { outcome: "held", reason: "submission_unknown" } });
   expect(w.fake.generations).toHaveLength(1);
  } finally { await w.close(); }
 });

 test("claim-bound direct-audio preparation requires a live spool", async () => {
  const w = await directAudioWorld();
  let live: StudioSpoolReservation | null = null;
  try {
   const request: StudioMediaRequest = {
    schemaVersion: 1, operationClass: "final-voice", provider: "elevenLabs", model: "eleven_v4",
    kind: "speech", text: "A spoken line.", voice: { provider: "elevenLabs", id: "voice-1" }, languageCode: null, settings: null,
   };
   const context: StudioPrepareContext = { async publishInput() { throw new Error("speech has no inputs"); } };
   const noSpool = studioMediaRuntimeOf(w.deps, w.studio, w.target, "prepare-test", "worker");
   await expect(noSpool.transport.prepare(request, context)).rejects.toBeInstanceOf(StateConflict);
   expect((await noSpool.transport.prepare(request)).transport.endpointId).toBe("elevenlabs.tts");
   const released = await w.spool.reserve(w.spool.maxBytes, Date.now() + 5_000);
   expect(await released!.release()).toBe(true);
   const old = studioMediaRuntimeOf(w.deps, w.studio, w.target, "prepare-test", "worker", undefined, released!);
   await expect(old.transport.prepare(request, context)).rejects.toBeInstanceOf(StateConflict);
   live = await w.spool.reserve(w.spool.maxBytes, Date.now() + 5_000);
   const ready = studioMediaRuntimeOf(w.deps, w.studio, w.target, "prepare-test", "worker", undefined, live!);
   expect((await ready.transport.prepare(request, context)).transport.endpointId).toBe("elevenlabs.tts");
   expect(w.fetches).toHaveLength(0);
  } finally {
   if (live !== null) await live.release();
   await w.close();
  }
 });

 test("a stale pre-claim read cannot admit a direct-audio operation without a spool", async () => {
  const w = await directAudioWorld();
  try {
   const queued = await w.enqueue("read-disagreement");
   const actionPath = hostedActionPath(w.target.accountId, queued.actionId);
   const operationId = hostedOperationId(w.target.productionId, queued.payload.logicalStepId, queued.payload.expectedOrdinal);
   let altered = false;
   const faultDb: StateDatabase = {
    transaction: (body) => w.db.transaction(body),
    listActions: (accountKey, productionId) => w.db.listActions(accountKey, productionId),
    async get<T>(path: string): Promise<T | null> {
     const found = await w.db.get<T>(path);
     if (path !== actionPath || altered || found === null) return found;
     altered = true;
     const actual = found as unknown as Action;
     const payload = { ...(actual.payload as unknown as Record<string, unknown>) };
     delete payload["operationClass"];
     return { ...actual, payload } as unknown as T;
    },
   };
   const faultWork = studioWorkRuntime({ ...w.deps, db: faultDb }, { ...w.studio, db: faultDb }, { directAudioSpool: w.spool, log: () => { } });
   await expect(faultWork.stepMedia(w.target, queued.actionId, Date.now() + 5_000)).rejects.toBeInstanceOf(StateConflict);
   expect(altered).toBe(true);
   expect(await w.action(queued.actionId)).toMatchObject({ status: "pending" });
   expect(await w.db.get(hostedOperationPath(w.target.accountId, operationId))).toBeNull();
   expect(await w.db.get(hostedOperationAdmissionPath(w.target.accountId, w.target.productionId, queued.payload.logicalStepId))).toBeNull();
   expect(await w.db.get(reservationPath(w.target.accountId, operationId))).toBeNull();
   expect(await w.index(queued.actionId)).toBeNull();
   expect(await new BudgetRepository(w.db, w.target.accountId).getProductionBudget(w.target.productionId)).toMatchObject({ reservedMicros: 0, spentMicros: 0 });
   expect(await w.db.get(legacyAccountBudgetPath(w.target.accountId))).toBeNull();
   expect(w.fetches).toHaveLength(0);
   expect(w.reserveSpy).not.toHaveBeenCalled();
   expect(await w.work.stepMedia(w.target, queued.actionId, Date.now() + 5_000)).toBe("finished");
   expect(w.fake.generations).toHaveLength(1);
   expect((await w.action(queued.actionId))?.status).toBe("succeeded");
  } finally { await w.close(); }
 });
});
