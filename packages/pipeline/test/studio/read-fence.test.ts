import { expect, test } from "bun:test";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { hostedAccountKey, hostedActionPath, type Action } from "../../src/hosted/production-state.ts";
import { hostedArtifactPath, hostedArtifactLayerGrantPath, hostedArtifactProductionGrantPath } from "../../src/hosted/artifact-grants.ts";
import { studioGrantedMediaFrom } from "../../src/hosted/studio/media-store.ts";
import type { StudioMediaStore } from "../../src/hosted/studio/media-ports.ts";
import { studioProjectsPath } from "../../src/hosted/studio/projects.ts";
import { recordStudioMediaStore, recordStudioReads, recordStudioRuntime, studioReadFenceHolds } from "../../src/hosted/studio/read-fence.ts";
import { studioDigest, type StudioRuntime } from "../../src/hosted/studio/contract.ts";

const address = { accountId: "fence-owner", productionId: "fence-film" };
const direct = "documents/direct";
const transactional = "documents/transactional";
const missing = "documents/missing";
const revision = "documents/root/revisions/one";
const stateValue = "documents/root/stateValues/one";
const action: Action = {
 id: "action-1", productionId: address.productionId, kind: "gate", paid: false, payload: {}, fingerprint: "one", status: "pending",
 epoch: 1, owner: null, claimId: null, expiresAtMs: null, createdAtMs: 1, updatedAtMs: 1, result: null,
};
const actionPath = hostedActionPath(address.accountId, action.id);

async function fixture() {
 const db = new MemoryStateDatabase();
 await db.transaction(async (tx) => {
  tx.set(direct, { b: 2, a: 1 });
  tx.set(transactional, { current: true });
  tx.set(revision, { value: "immutable revision" });
  tx.set(stateValue, { value: "immutable state" });
  tx.set(actionPath, action);
 });
 return db;
}

test("records direct reads, transaction reads and listed actions while skipping immutable paths", async () => {
 const db = await fixture();
 const recorded = recordStudioReads(db, address);
 await recorded.db.get(direct);
 await recorded.db.get(missing);
 await recorded.db.transaction(async (tx) => {
  await tx.get(transactional);
  await tx.get(revision);
  await tx.get(stateValue);
 });
 expect(await recorded.db.listActions(hostedAccountKey(address.accountId), address.productionId)).toEqual([action]);
 const fence = recorded.fence();
 expect(fence.consistent).toBe(true);
 expect([...fence.reads.keys()].sort()).toEqual([actionPath, direct, missing, transactional].sort());
 expect(fence.reads.get(direct)).toBe('{"a":1,"b":2}');
 expect(await studioReadFenceHolds(db, fence, { database: db })).toBe(true);
 for (const path of [direct, transactional, missing, actionPath]) {
  const previous = await db.get(path);
  await db.transaction(async (tx) => { tx.set(path, { changed: true }); });
  expect(await db.transaction((tx) => studioReadFenceHolds(tx, fence, { phase: "database" }))).toBe(false);
  await db.transaction(async (tx) => { if (previous === null) tx.delete(path); else tx.set(path, previous); });
 }
 await db.transaction(async (tx) => {
  tx.set(revision, { value: "changed revision" });
  tx.set(stateValue, { value: "changed state" });
 });
 expect(await db.transaction((tx) => studioReadFenceHolds(tx, fence, { phase: "database" }))).toBe(true);
});

test("a newly listed action invalidates the recorded query", async () => {
 const db = await fixture();
 const recorded = recordStudioReads(db, address);
 await recorded.db.listActions(hostedAccountKey(address.accountId), address.productionId);
 const fence = recorded.fence();
 expect(await studioReadFenceHolds(db, fence, { database: db })).toBe(true);
 const second = { ...action, id: "action-2" };
 await db.transaction(async (tx) => { tx.set(hostedActionPath(address.accountId, second.id), second); });
 expect(await studioReadFenceHolds(db, fence, { database: db })).toBe(false);
});

test("marks a repeated read inconsistent when its value moves", async () => {
 const db = await fixture();
 const recorded = recordStudioReads(db, address);
 await recorded.db.get(direct);
 await db.transaction(async (tx) => { tx.set(direct, { a: 3 }); });
 await recorded.db.transaction(async (tx) => { await tx.get(direct); });
 const fence = recorded.fence();
 expect(fence.consistent).toBe(false);
 expect(await db.transaction((tx) => studioReadFenceHolds(tx, fence))).toBe(false);
});

test("media stat records every mutable metadata and grant path", async () => {
 const db = new MemoryStateDatabase();
 const digest = `sha256:${"a".repeat(64)}`;
 const artifact = hostedArtifactPath(address.accountId, digest);
 const productionGrant = hostedArtifactProductionGrantPath(address.accountId, digest, address.productionId);
 const projects = studioProjectsPath(address.accountId);
 const series = { kind: "project" as const, projectId: "series-one" };
 const ownGrant = hostedArtifactLayerGrantPath(address.accountId, digest, { kind: "project", projectId: "own" });
 const seriesGrant = hostedArtifactLayerGrantPath(address.accountId, digest, series);
 const actor = { kind: "person", accountId: address.accountId };
 const at = "2026-11-16T00:00:00.000Z";
 await db.transaction(async (tx) => {
  tx.set(artifact, { digest, bytes: 100, mediaType: "video/mp4", verifiedAtMs: 1, durationSeconds: 10 });
  tx.set(projects, { schemaVersion: 1, projects: [{ projectId: "series-one", kind: "series", parentId: "own", title: "Series", label: null, plannedEpisodes: 1, createdAt: at, createdBy: actor }], placements: [{ productionId: address.productionId, projectId: "series-one", placedAt: at, placedBy: actor }] });
  tx.set(seriesGrant, { digest, layer: series });
 });
 const store = { stat: (target: typeof address, id: string) => db.transaction((tx) => studioGrantedMediaFrom(tx, target, id, true)) } as unknown as StudioMediaStore;
 const recorded = recordStudioReads(db, address);
 const media = recordStudioMediaStore(recorded, store);
 expect(await media.stat(address, digest)).toEqual({ digest, bytes: 100, mediaType: "video/mp4", durationSeconds: 10 });
 const fence = recorded.fence();
 expect([...fence.reads.keys()].sort()).toEqual([artifact, productionGrant, projects, ownGrant, seriesGrant].sort());
 expect(fence.mediaReads).toEqual([{ address, digest, facts: studioDigest({ digest, bytes: 100, mediaType: "video/mp4", durationSeconds: 10 }) }]);
 expect(await studioReadFenceHolds(db, fence, { media: store })).toBe(true);
 expect(await db.transaction((tx) => studioReadFenceHolds(tx, fence, { phase: "database" }))).toBe(true);
 for (const path of [artifact, productionGrant, projects, ownGrant, seriesGrant]) {
  const before = await db.get(path);
  await db.transaction(async (tx) => { tx.set(path, { changed: true }); });
  expect(await db.transaction((tx) => studioReadFenceHolds(tx, fence, { phase: "database" }))).toBe(false);
  await db.transaction(async (tx) => { if (before === null) tx.delete(path); else tx.set(path, before); });
 }
 const customRead = recordStudioReads(db, address);
 let customValue: null | { digest: string; bytes: number; mediaType: string; durationSeconds: number } = null;
 const customStore = { ...store, stat: async () => customValue };
 expect(await recordStudioMediaStore(customRead, customStore).stat(address, digest)).toBeNull();
 const customFence = customRead.fence();
 expect(await studioReadFenceHolds(db, customFence, { media: customStore })).toBe(true);
 customValue = { digest, bytes: 100, mediaType: "video/mp4", durationSeconds: 10 };
 expect(await studioReadFenceHolds(db, customFence, { media: customStore })).toBe(false);
 await db.transaction(async (tx) => { tx.set(productionGrant, { digest, productionId: address.productionId }); });
 const ownRead = recordStudioReads(db, address);
 expect(await recordStudioMediaStore(ownRead, store).stat(address, digest)).not.toBeNull();
 expect([...ownRead.fence().reads.keys()].sort()).toEqual([artifact, productionGrant].sort());
});

test("an unrecordable runtime read fails closed", () => {
 const db = new MemoryStateDatabase();
 const probes = [
  (runtime: StudioRuntime) => runtime.tools,
  (runtime: StudioRuntime) => runtime.media?.tool,
  (runtime: StudioRuntime) => runtime.media?.store.readRange,
  (runtime: StudioRuntime) => Object.keys(runtime),
  (runtime: StudioRuntime) => Object.getOwnPropertyDescriptor(runtime, "db"),
 ];
 for (const probe of probes) {
  const recorded = recordStudioReads(db, address);
  const runtime = recordStudioRuntime({ db, media: { store: { stat: async () => null } }, tools: {} } as unknown as StudioRuntime, recorded);
  expect(() => probe(runtime)).toThrow("The studio could not verify a release prerequisite.");
  expect(recorded.fence().unpinned).toBe(true);
 }
});

test("a change in observed media availability invalidates the fence", async () => {
 const db = new MemoryStateDatabase();
 const source: { db: typeof db; media: { store: { stat: () => Promise<null> } } | undefined } = { db, media: { store: { stat: async () => null } } };
 const recorded = recordStudioReads(db, address);
 const runtime = recordStudioRuntime(source as unknown as StudioRuntime, recorded);
 expect(runtime.media).toBeDefined();
 const fence = recorded.fence();
 expect(await studioReadFenceHolds(db, fence, { mediaPresence: { present: true, defined: true } })).toBe(true);
 source.media = undefined;
 expect(await studioReadFenceHolds(db, fence, { mediaPresence: { present: "media" in source, defined: source.media !== undefined } })).toBe(false);
});

test("release readiness refuses action queries that cannot be fenced in a transaction", async () => {
 const db = await fixture();
 const recorded = recordStudioReads(db, address);
 const runtime = recordStudioRuntime({ db } as unknown as StudioRuntime, recorded);
 await expect(runtime.db.listActions(hostedAccountKey(address.accountId), address.productionId))
  .rejects.toMatchObject({ code: "not_ready", message: "The studio could not verify a release prerequisite." });
 expect(recorded.fence().unpinned).toBe(true);
});

test("release admission records media metadata read by its production frame", async () => {
 const base = new URL("../../src/hosted/studio/", import.meta.url).href;
 const hosted = new URL("../../src/hosted/", import.meta.url).href;
 // The child isolates the production-frame mock from the other tests.
 const script = `
  import { mock } from "bun:test";
  const base = ${JSON.stringify(base)}, hosted = ${JSON.stringify(hosted)};
  const frame = await import(base + "stage-view.ts");
  const controller = await import(base + "controller.ts");
  const rights = await import(base + "production-rights.ts");
  const projects = await import(base + "projects.ts");
  const standing = await import(base + "delivery/package-standing.ts");
  const registry = await import(base + "stage-registry.ts");
  const { MemoryStateDatabase } = await import(hosted + "memory-state.ts");
  const { hostedArtifactPath, hostedArtifactProductionGrantPath } = await import(hosted + "artifact-grants.ts");
  const { studioGrantedMediaFrom } = await import(base + "media-store.ts");
  await import(base + "stages/index.ts");
  const db = new MemoryStateDatabase(), address = { accountId: "fence-owner", productionId: "fence-film" };
  const digest = "sha256:" + "b".repeat(64);
  const artifact = hostedArtifactPath(address.accountId, digest);
  const grant = hostedArtifactProductionGrantPath(address.accountId, digest, address.productionId);
  await db.transaction(async (tx) => {
   tx.set(artifact, { digest, bytes: 100, mediaType: "video/mp4", verifiedAtMs: 1, durationSeconds: 10 });
   tx.set(grant, { digest, productionId: address.productionId });
  });
  const store = { stat: (target, id) => db.transaction((tx) => studioGrantedMediaFrom(tx, target, id, true)) };
  const ids = Object.keys(registry.loadStudioStageRegistry().byId);
  mock.module(base + "stage-view.ts", () => ({ ...frame, readStudioProductionFrame: async (rt) => {
   await rt.media.store.stat(address, digest);
   return { phases: [{ stages: ids.map((id) => ({ id, stamp: "passed" })) }] };
  } }));
  mock.module(base + "controller.ts", () => ({ ...controller, readStudioProductionView: async () => ({}) }));
  mock.module(base + "production-rights.ts", () => ({ ...rights, readStudioRightsHold: async () => null }));
  mock.module(base + "projects.ts", () => ({ ...projects, readStudioPlacement: async () => ({}) }));
  mock.module(base + "delivery/package-standing.ts", () => ({ ...standing, studioPackageCheckWithStanding: () => true }));
  const { readStudioReleaseAdmission } = await import(base + "delivery/release.ts");
  const admission = await readStudioReleaseAdmission({ db, media: { store } }, address, { kind: "person", accountId: address.accountId }, { release: {}, agentGrants: [] });
  if (!admission.readiness.ready || !admission.fence.reads.has(artifact) || !admission.fence.reads.has(grant)) {
   throw new Error("media paths missing from admission: " + JSON.stringify([...admission.fence.reads.keys()]));
  }
 `;
 const child = Bun.spawn([process.execPath, "-e", script], { stdout: "pipe", stderr: "pipe" });
 const [exitCode, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
 expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
});

test("changed media facts and unrecordable runtime reads refuse a release without writes", async () => {
 const base = new URL("../../src/hosted/studio/", import.meta.url).href;
 const hosted = new URL("../../src/hosted/", import.meta.url).href;
 // The child isolates the frame and decision-transaction mocks.
 const script = `
  import { mock } from "bun:test";
  const base = ${JSON.stringify(base)}, hosted = ${JSON.stringify(hosted)};
  const frame = await import(base + "stage-view.ts");
  const controller = await import(base + "controller.ts");
  const rights = await import(base + "production-rights.ts");
  const projects = await import(base + "projects.ts");
  const standing = await import(base + "delivery/package-standing.ts");
  const rounds = await import(base + "rounds.ts");
  const shared = await import(base + "shared-freeze.ts");
  const registry = await import(base + "stage-registry.ts");
  const { MemoryStateDatabase } = await import(hosted + "memory-state.ts");
  const { studioReviewChallengePath, studioReviewConsumedPath } = await import(base + "contract.ts");
  const { studioSharedFreezePath } = await import(base + "shared-freeze-path.ts");
  await import(base + "stages/index.ts");
  const address = { accountId: "fence-owner", productionId: "fence-film" }, digest = "sha256:" + "c".repeat(64);
  const ids = Object.keys(registry.loadStudioStageRegistry().byId), decision = "testDecisions/release";
  let mode = "none", value = { digest, bytes: 100, mediaType: "video/mp4", durationSeconds: 10 };
  const store = { stat: async () => value };
  mock.module(base + "stage-view.ts", () => ({ ...frame, readStudioProductionFrame: async (rt) => {
   if (mode === "stat") await rt.media.store.stat(address, digest);
   if (mode === "unknown") await rt.tools.read();
   return { phases: [{ stages: ids.map((id) => ({ id, stamp: "passed" })) }] };
  } }));
  mock.module(base + "controller.ts", () => ({ ...controller, readStudioProductionView: async () => ({}) }));
  mock.module(base + "production-rights.ts", () => ({ ...rights, readStudioRightsHold: async () => null }));
  mock.module(base + "projects.ts", () => ({ ...projects, readStudioPlacement: async () => ({}) }));
  mock.module(base + "delivery/package-standing.ts", () => ({ ...standing, studioPackageCheckWithStanding: () => true }));
  mock.module(base + "shared-freeze.ts", () => ({ ...shared, prepareStudioSharedFreeze: async () => ({}) }));
  mock.module(base + "rounds.ts", () => ({ ...rounds, recordStudioRoundCall: async (rt, target, round, input, options) => {
   await options.verifier.verify({});
   await rt.db.transaction(async (tx) => {
    tx.set(decision, { approved: true });
    tx.set(studioReviewConsumedPath(target.accountId, target.productionId, input.challengeId), { consumed: true });
    tx.set(studioSharedFreezePath(target), { approved: true });
   });
   return { decisionIds: ["decision"] };
  } }));
  const { releaseDecision, readStudioReleaseAdmission } = await import(base + "delivery/release.ts");
  for (mode of ["stat", "unknown", "none"]) {
   const db = new MemoryStateDatabase(), challengeId = "challenge-" + mode;
   await db.transaction(async (tx) => tx.set(studioReviewChallengePath(address.accountId, address.productionId, challengeId), { challenge: { decision: "approve" } }));
   const rt = { db, media: { store }, tools: { read: async () => "not recorded" } };
   if (mode === "none") {
    const admission = await readStudioReleaseAdmission(rt, address, { kind: "person", accountId: address.accountId }, { release: {}, agentGrants: [] });
    if (admission.fence.mediaReads.length !== 0 || admission.fence.unpinned) throw new Error("ordinary release has an external read");
   }
   let refusal = null;
   try {
    await releaseDecision.record(rt, address, { person: { kind: "person", accountId: address.accountId }, challengeId, response: {} }, { verifier: { verify: async () => {
     if (mode === "stat") value = { ...value, durationSeconds: 11 };
     return {};
    } } });
   } catch (error) { refusal = error; }
   const expected = mode === "stat" ? "view_changed" : mode === "unknown" ? "not_ready" : null;
   if ((refusal?.code ?? null) !== expected) throw new Error(mode + " refusal: " + String(refusal));
   const writes = [await db.get(decision), await db.get(studioReviewConsumedPath(address.accountId, address.productionId, challengeId)), await db.get(studioSharedFreezePath(address))];
   if (mode === "none" ? writes.some((item) => item === null) : writes.some((item) => item !== null)) throw new Error(mode + " wrote the wrong records");
  }
 `;
 const child = Bun.spawn([process.execPath, "-e", script], { stdout: "pipe", stderr: "pipe" });
 const [exitCode, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
 expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
});
