import { describe, expect, test } from "bun:test";
import type { Firestore } from "@google-cloud/firestore";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultClassRoutingRecords } from "../../../packages/core/src/default-class-routing.ts";
import { MemoryGcsStorageDriver } from "../../../packages/core/src/gcs-driver.ts";
import { ArtifactCacheCapacityError, GcsArtifactStore } from "../../../packages/core/src/gcs-store.ts";
import { OPERATION_CLASSES } from "../../../packages/core/src/operation-classes.ts";
import { BudgetRepository } from "../../../packages/pipeline/src/hosted/budget-state.ts";
import { operationClassSettingsPath } from "../../../packages/pipeline/src/hosted/operation-class-settings.ts";
import { loadProviderCatalog } from "../../../packages/pipeline/src/hosted/provider-catalog.ts";
import { readStudioArtifact } from "../../../packages/pipeline/src/hosted/studio/artifact-store.ts";
import { enqueueStudioMediaJob } from "../../../packages/pipeline/src/hosted/studio/media-jobs.ts";
import { createStudioMediaStore, STUDIO_MEDIA_PREFIX } from "../../../packages/pipeline/src/hosted/studio/media-store.ts";
import { commissionStudioProduction } from "../../../packages/pipeline/src/hosted/studio/production.ts";
import { STUDIO_GENERATE_ACTION_FORMAT, STUDIO_GENERATE_ACTION_KIND } from "../../../packages/pipeline/src/hosted/studio/kind.ts";
import { F3_ACCOUNT_ID, F3_PRODUCTION_ID, f3Policy } from "../../../packages/pipeline/test/studio/fixtures/produce-production.ts";
import { createElevenLabsWireFake, ELEVENLABS_FAKE_API_KEY } from "../../../packages/providers/test/wire-fakes/elevenlabs.ts";
import type { ArtifactStore, StoredArtifact } from "../../../packages/core/src/ports.ts";
import { MemoryStateDatabase } from "../../../packages/pipeline/src/hosted/memory-state.ts";
import { reservationPath } from "../../../packages/pipeline/src/hosted/budget-state.ts";
import { hostedActionPath, hostedProductionPath, type Action, type Production } from "../../../packages/pipeline/src/hosted/production-state.ts";
import { hostedOperationPath, type ProviderOperation } from "../../../packages/pipeline/src/hosted/operation-state.ts";
import { emptyActionOperationIndex, hostedActionOperationIndexPath, prepareOperationIndexAppend, prepareOperationIndexTransition, type ActionOperationIndex } from "../../../packages/pipeline/src/hosted/operation-index.ts";
import { StateConflict, type StateDatabase, type StateTransaction } from "../../../packages/pipeline/src/hosted/production-state.ts";
import { createOxenWireFake, OXEN_FAKE_KEY } from "../../../packages/providers/test/wire-fakes/oxen.ts";
import { refreshStudioReleases } from "../../../packages/pipeline/src/hosted/studio/work-index.ts";
import type { StudioOxenReconcileState } from "../../../packages/pipeline/src/hosted/studio/work-index.ts";
import { studioProviderFailurePath } from "../../../packages/pipeline/src/hosted/studio/settlement.ts";
import type { StudioRuntime } from "../../../packages/pipeline/src/hosted/studio/front-door.ts";
import type { StudioMediaStore } from "../../../packages/pipeline/src/hosted/studio/media-store.ts";
import { readStudioConfig } from "../server/config.ts";
import { readStudioAccountsPage } from "../server/main.ts";
import type { StudioProviderIo, StudioServerDeps } from "../server/deps.ts";
import { acceptStudioRenderer, reconcileStudioUnknownOxen, studioCredentialsForAction, studioDownloadMedia, studioFetchPolicy, studioMediaRuntimeOf, studioProviderInputPolicy, studioProviderPermit, studioWorkMountOf, studioWorkRuntime } from "../server/runtime.ts";
import { studioVault } from "../server/vault.ts";

const address = { accountId: "acct-owner", productionId: "production-one" };
const actionId = "media-action";
const owner = "worker-one";
const now = 1_000_000;
const digest = `sha256:${"b".repeat(64)}` as const;
const artifact: StoredArtifact = { digest, bytes: 4, mediaType: "image/png", path: "/unused" };
const content: ArtifactStore = {
 async put() { throw new Error("not used"); },
 async get() { return null; },
 async verify() { return false; },
};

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
 const fake = createOxenWireFake({ apiKey: OXEN_FAKE_KEY });
 await studioVault(w.deps).save({ accountId: address.accountId }, "oxen", OXEN_FAKE_KEY);
 const operation: ProviderOperation = {
  ...w.operation, id: `operation-${"c".repeat(64)}`, provider: "oxen", endpointId: "oxen.video",
  operationClass: "shot-video", model: "kling-video-v4-0-image-to-video", state: "reserved",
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
  expect(studioFetchPolicy(binding, "fal.queue")?.name).toBe("studio.fal.image");
  expect(studioFetchPolicy({ ...binding, operationClass: "model-3d" }, "fal.queue")?.name).toBe("studio.fal.mesh");
  expect(studioFetchPolicy({ ...binding, provider: "kie" }, "kie.video")).toBeNull();
  await studioDownloadMedia(w.deps, w.db, address, actionId, owner, "fal.queue", "https://fal.media/result.png", binding, () => now, 1_000);
  expect(w.downloads).toEqual([{ policy: "studio.fal.image", types: ["image/png", "image/jpeg", "image/webp"] }]);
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
   const studio: StudioRuntime = { db: w.db, clock: () => now, leaseMs: 30_000, maxClockSkewMs: 1_000, isProven: () => false, interpreter: null };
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
  const studio: StudioRuntime = { db: w.db, clock: () => now, leaseMs: 30_000, maxClockSkewMs: 1_000, isProven: () => false, interpreter: null };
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
  const studio: StudioRuntime = { db: w.db, clock: () => current, leaseMs: 30_000, maxClockSkewMs: 1_000, isProven: () => false, interpreter: null };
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
  const studio: StudioRuntime = { db, clock: () => current, leaseMs: 30_000, maxClockSkewMs: 1_000, isProven: () => false, interpreter: null };
  try {
   expect(await studioWorkRuntime(media.deps, studio).stepGeneration(address, actionId, deadline)).toBe("nothing");
   expect(await w.db.get(hostedActionPath(address.accountId, actionId))).toEqual(pending);
   expect(current).toBe(deadline);
  } finally { await media.close(); }
 });

 test("uses the running server database and never reports refresh complete without account discovery", async () => {
  const w = await world();
  const runtimeDb = new MemoryStateDatabase();
  const studio: StudioRuntime = { db: runtimeDb, clock: () => now, leaseMs: 30_000, maxClockSkewMs: 1_000, isProven: () => false, interpreter: null };
  let calls = 0;
  const work = studioWorkRuntime(w.deps, studio, { refreshChecks: async () => { calls++; }, log: () => { } });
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
   async readRange() { return null; },
   artifactStore() { return content; },
  };
  const deps: StudioServerDeps = { ...w.deps, media: { store, tool: null, jobs: { async start() { return false; } }, async notify() { } } };
  const studio: StudioRuntime = { db: w.db, clock: () => now, leaseMs: 30_000, maxClockSkewMs: 1_000, isProven: () => false, interpreter: null };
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
    tx.set(hostedActionPath(address.accountId, actionId), { ...w.pendingParent, status: "failed" });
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
   const studio: StudioRuntime = { db: w.db, clock: () => now, leaseMs: 30_000, maxClockSkewMs: 1_000, isProven: () => false, interpreter: null };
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
   const studio: StudioRuntime = { db: w.db, clock: () => now, leaseMs: 30_000, maxClockSkewMs: 1_000, isProven: () => false, interpreter: null };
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
   const studio: StudioRuntime = { db: w.db, clock: () => now, leaseMs: 30_000, maxClockSkewMs: 1_000, isProven: () => false, interpreter: null };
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
  try {
   const db = new MemoryStateDatabase();
   const driver = new MemoryGcsStorageDriver();
   const fake = createElevenLabsWireFake();
   let current = Date.UTC(2026, 10, 16);
   const start = current;
   const clock = () => current;
   const target = { accountId: F3_ACCOUNT_ID, productionId: F3_PRODUCTION_ID };
   const other = { ...target, productionId: `${target.productionId}-other` };
   const catalog = loadProviderCatalog();
   const routing = defaultClassRoutingRecords({ productionId: target.productionId, catalog: catalog.entries, operationClasses: ["sound-effect"] }).records;
   await commissionStudioProduction(db, { ...target, budgetLimitMicros: 10_000_000, policy: f3Policy(), classRouting: routing }, { clock });
   const otherRouting = defaultClassRoutingRecords({ productionId: other.productionId, catalog: catalog.entries, operationClasses: ["sound-effect"] }).records;
   await commissionStudioProduction(db, { ...other, budgetLimitMicros: 10_000_000, policy: f3Policy(), classRouting: otherRouting }, { clock });
   await new BudgetRepository(db, target.accountId).createAccountBudget(10_000_000);
   await db.transaction(async (tx) => {
    tx.create(operationClassSettingsPath(target.accountId), { schemaVersion: 1, revision: 1, classes: { "sound-effect": { maxOperationMicroUsd: 1_000_000 } } });
   });
   const store = createStudioMediaStore({ db, bucket: "runtime-wire-test", driver, cacheDir: dir, probe: async () => ({ durationSeconds: 3 }) });
   let intercepted = false;
   const guardedStore: StudioMediaStore = {
    ...store,
    artifactStore(owner, guard) {
     const original = store.artifactStore(owner, guard);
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
    async sign() { throw new Error("sound generation has no signed input"); },
    async fetch() { throw new Error("sound generation returns bytes directly"); },
   };
   const deps: StudioServerDeps = {
    config: readStudioConfig({ STUDIO_PUBLIC_ORIGIN: "http://localhost:8080" }), db, clock: { now: clock },
    vendorFetch: async (input, init) => {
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
   const station = OPERATION_CLASSES["sound-effect"].owningStation;
   if (station.kind !== "fixed") throw new Error("sound-effect has no fixed stage");
   const queued = await enqueueStudioMediaJob(db, target, {
    operationClass: "sound-effect", unit: { kind: "test", id: "rain" }, stationId: station.station, scope: null,
    draft: { kind: "sound_effect", description: "Rain on a window", durationSeconds: 3 }, technique: null, pin: null, attempt: 1,
    result: { artifactId: "sound/rain/1", type: "sound", summary: "Rain", inputs: [] },
   }, { clock });
   const otherQueued = await enqueueStudioMediaJob(db, other, {
    operationClass: "sound-effect", unit: { kind: "test", id: "wind" }, stationId: station.station, scope: null,
    draft: { kind: "sound_effect", description: "Wind in trees", durationSeconds: 3 }, technique: null, pin: null, attempt: 1,
    result: { artifactId: "sound/wind/1", type: "sound", summary: "Wind", inputs: [] },
   }, { clock });
   const studio: StudioRuntime = { db, clock, leaseMs: 30_000, maxClockSkewMs: 1_000, isProven: () => false, interpreter: null };
   const work = studioWorkRuntime(deps, studio, { log: () => { } });
   const first = work.stepMedia(target, queued.actionId, start + 10_000);
   await entered.promise;
   const second = work.stepMedia(other, otherQueued.actionId, start + 10_000);
   await Promise.resolve();
   expect(fake.generations).toHaveLength(1);
   expect((await db.get<Action>(hostedActionPath(other.accountId, otherQueued.actionId)))?.status).toBe("pending");
   release.resolve();
   const spool = await spoolObserved.promise;
   expect(existsSync(spool)).toBe(true);
   expect(fake.generations).toHaveLength(1);
   persist.resolve();
   expect(await first).toBe("finished");
   expect(existsSync(spool)).toBe(false);
   expect(await second).toBe("nothing");
   expect(current).toBeGreaterThan(start + 10_000);
   expect(await work.stepMedia(other, otherQueued.actionId, current + 10_000)).toBe("finished");
   expect(fake.generations).toHaveLength(2);
   const action = await db.get<Action>(hostedActionPath(target.accountId, queued.actionId));
   expect(action?.status).toBe("succeeded");
   expect(action?.result).toMatchObject({ outcome: "result" });
   const result = await readStudioArtifact(db, { ...target, artifactId: "sound/rain/1" });
   expect(result).not.toBeNull();
   expect((await store.stat(target, result!.pointer.digest))?.durationSeconds).toBe(3);
  } finally {
   release.resolve();
   persist.resolve();
   await rm(dir, { recursive: true, force: true });
  }
 });
});
