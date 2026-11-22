import { describe, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { studioRenderOutputStore } from "../../../../apps/studio/server/app.ts";
import { MemoryGcsStorageDriver } from "../../../core/src/gcs-driver.ts";
import { hostedArtifactPath, hostedArtifactProductionGrantPath } from "../../src/hosted/artifact-grants.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { hostedProductionPath } from "../../src/hosted/production-state.ts";
import type { StudioRenderJob, StudioToolOutputOwner, StudioToolPort } from "../../src/hosted/studio/agent-ports.ts";
import type { StudioRuntime } from "../../src/hosted/studio/contract.ts";
import { applyStudioEscalationOutcome } from "../../src/hosted/studio/escalation.ts";
import type { StudioMediaStore } from "../../src/hosted/studio/media-ports.ts";
import { createStudioMediaStore, STUDIO_MEDIA_PREFIX } from "../../src/hosted/studio/media-store.ts";
import { readStudioPlacement } from "../../src/hosted/studio/projects.ts";
import { StudioWorkStopped, studioResumeHoldPath } from "../../src/hosted/studio/resume-hold.ts";
import { buildStudioSourceLedger, renderStudioReel, requestStudioReelReviewMedia } from "../../src/hosted/studio/reels.ts";
import { runStudioRenderJob } from "../../src/hosted/studio/render-receipt.ts";
import { seedStudioStarter } from "../../src/hosted/studio/starter.ts";
import { runTechnique, type StudioTechniqueRunJob } from "../../src/hosted/studio/technique-runner.ts";

const ACCOUNT = "ws4-owner";
const ADDRESS = { accountId: ACCOUNT, productionId: "ws4-production" };
const PERSON = { kind: "person" as const, accountId: ACCOUNT };
const CLOCK_MS = Date.UTC(2026, 10, 21);
const PAUSE_EVENT = "1795176000000-pause-0123456789abcdef0123456789abcdef";
const OUTPUT_OWNER: StudioToolOutputOwner = { unitId: "reel/voice", operation: "reel_ws4" };
const MEDIA_OWNER = { ...ADDRESS, unitId: "ws4/controls", operation: "ws4_run" };
const BUCKET = "ws4-controls";

const sha256 = (bytes: Uint8Array): string => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
const objectPathOf = (digest: string): string => `${STUDIO_MEDIA_PREFIX}/sha256/${digest.slice(7, 9)}/${digest.slice(7)}`;

/** Writes the hold a Pause act writes. Without it the production is never held, so its epoch is null. */
async function pauseProduction(db: MemoryStateDatabase): Promise<void> {
  await db.transaction(async (tx) => {
    tx.create(studioResumeHoldPath(ADDRESS), {
      format: "studio-resume-hold-v1", holdId: randomUUID(), archivedAt: new Date(CLOCK_MS).toISOString(),
      archivedBy: PERSON, source: { kind: "pause_act", id: PAUSE_EVENT }, state: "held",
    });
  });
}

/** Every document in the database, so a stopped call can be shown to have written nothing. */
function documentsOf(db: MemoryStateDatabase): Map<string, unknown> {
  // Unchecked read of MemoryStateDatabase's private document map, which exists only for this test.
  const internals: { readonly documents: Map<string, unknown> } = db as unknown as { readonly documents: Map<string, unknown> };
  return structuredClone(internals.documents);
}

async function pausedDatabase(): Promise<MemoryStateDatabase> {
  const db = new MemoryStateDatabase();
  await pauseProduction(db);
  return db;
}

/** An active production with a real media store over the in-memory object driver. */
async function mediaWorld() {
  const directory = await mkdtemp(join(tmpdir(), "studio-ws4-"));
  const db = new MemoryStateDatabase();
  await db.transaction(async (tx) => {
    tx.create(hostedProductionPath(ACCOUNT, ADDRESS.productionId), {
      id: ADDRESS.productionId, revision: 1, status: "active", state: { hostedAdmission: "studio-v1" }, updatedAtMs: CLOCK_MS,
    });
  });
  const driver = new MemoryGcsStorageDriver();
  const store = createStudioMediaStore({
    db, driver, bucket: BUCKET, cacheDir: directory, probe: async () => ({ durationSeconds: 1 }), clock: () => CLOCK_MS,
  });
  return { db, driver, store, async close() { await store.dispose?.(); await rm(directory, { recursive: true, force: true }); } };
}

/** An active studio with a placed project, so a project layer exists for the layer media grants. */
async function layerWorld() {
  const directory = await mkdtemp(join(tmpdir(), "studio-ws4-layer-"));
  const db = new MemoryStateDatabase();
  await seedStudioStarter(db, ADDRESS, PERSON);
  const placement = await readStudioPlacement(db, ADDRESS);
  const project = placement?.chain.at(-1);
  if (project === undefined) throw new Error("starter series missing");
  const layer = { kind: "project" as const, projectId: project.projectId };
  const driver = new MemoryGcsStorageDriver();
  const store = createStudioMediaStore({ db, driver, bucket: BUCKET, cacheDir: directory, probe: async () => ({ durationSeconds: 1 }) });
  return { db, driver, store, layer, async close() { await store.dispose?.(); await rm(directory, { recursive: true, force: true }); } };
}

const renderJob: StudioRenderJob = {
  schemaVersion: 1, jobId: "job_ws4", command: "ffmpeg/reel-audio-segment", deadlineMs: 600000,
  params: { input: "clip-%d.audio", graph: "[0:a]anull[out]", output: "segment.m4a" },
  inputs: [{ name: "clip-0.audio", digest: sha256(Buffer.from("clip")), bytes: 4, mediaType: "audio/wav" }],
};

describe("WS4 paused productions run no studio work", () => {
  test("runStudioRenderJob makes no tool call and writes nothing", async () => {
    const db = await pausedDatabase();
    const before = documentsOf(db);
    let calls = 0;
    const tools: StudioToolPort = { async run() { calls++; throw new Error("unexpected tool call"); } };
    await expect(runStudioRenderJob({ db, tools }, ADDRESS, renderJob, OUTPUT_OWNER, null)).rejects.toBeInstanceOf(StudioWorkStopped);
    expect(calls).toBe(0);
    expect(documentsOf(db)).toEqual(before);
  });

  test("buildStudioSourceLedger checks no file and writes no ledger", async () => {
    const db = await pausedDatabase();
    const before = documentsOf(db);
    let checks = 0;
    const store = {
      async checkIntegrity() { checks++; throw new Error("unexpected integrity check"); },
    } as unknown as StudioMediaStore;
    const rt = { db, clock: () => CLOCK_MS, media: { store } } as unknown as StudioRuntime;
    await expect(buildStudioSourceLedger(rt, ADDRESS, null)).rejects.toBeInstanceOf(StudioWorkStopped);
    expect(checks).toBe(0);
    expect(documentsOf(db)).toEqual(before);
  });

  test("applyStudioEscalationOutcome applies nothing and writes nothing", async () => {
    const db = await pausedDatabase();
    const before = documentsOf(db);
    const rt = { db, clock: () => CLOCK_MS } as unknown as StudioRuntime;
    await expect(applyStudioEscalationOutcome(rt, ADDRESS, "decision-ws4", { reads: {} as never }, null)).rejects.toBeInstanceOf(StudioWorkStopped);
    expect(documentsOf(db)).toEqual(before);
  });

  test("runTechnique runs no implementation and calls no tool", async () => {
    const db = await pausedDatabase();
    const before = documentsOf(db);
    let runs = 0, toolCalls = 0;
    const tools: StudioToolPort = { async run() { toolCalls++; throw new Error("unexpected tool call"); } };
    const implementations = { "ws4-technique": { module: "techniques/ws4.ts", export: "run", digest: sha256(Buffer.from("ws4")), run: async () => { runs++; throw new Error("unexpected run"); } } };
    const job = {
      stage: "cut", commercial: true, ask: { kind: "turntable", product: { artifactId: "product/ws4", revision: 1, digest: sha256(Buffer.from("product")) }, assembly: "none" },
      registry: {}, availability: {}, controls: {}, implementations, expectedEpoch: null,
    } as unknown as StudioTechniqueRunJob;
    const rt = { db, clock: () => CLOCK_MS, tools } as unknown as StudioRuntime;
    await expect(runTechnique(rt, ADDRESS, job)).rejects.toBeInstanceOf(StudioWorkStopped);
    expect({ runs, toolCalls }).toEqual({ runs: 0, toolCalls: 0 });
    expect(documentsOf(db)).toEqual(before);
  });

  test("renderStudioReel starts no render and publishes no reel", async () => {
    const db = await pausedDatabase();
    const before = documentsOf(db);
    let toolCalls = 0;
    const tools: StudioToolPort = { async run() { toolCalls++; throw new Error("unexpected tool call"); } };
    const rt = { db, clock: () => CLOCK_MS, tools, media: { store: {} as StudioMediaStore } } as unknown as StudioRuntime;
    await expect(renderStudioReel(rt, ADDRESS, "voice", null)).rejects.toBeInstanceOf(StudioWorkStopped);
    expect(toolCalls).toBe(0);
    expect(documentsOf(db)).toEqual(before);
  });

  test("requestStudioReelReviewMedia stages no source and queues no review copy", async () => {
    const db = await pausedDatabase();
    const before = documentsOf(db);
    let staged = 0;
    const store = { staging: { async stageSource() { staged++; throw new Error("unexpected staging"); } } } as unknown as StudioMediaStore;
    const rt = { db, clock: () => CLOCK_MS, media: { store } } as unknown as StudioRuntime;
    await expect(requestStudioReelReviewMedia(rt, ADDRESS, "voice", null)).rejects.toBeInstanceOf(StudioWorkStopped);
    expect(staged).toBe(0);
    expect(documentsOf(db)).toEqual(before);
  });
});

describe("WS4 output grants pass the epoch guard", () => {
  test("a pause before the output grant writes no grant and no owned artifact", async () => {
    const world = await mediaWorld();
    try {
      await pauseProduction(world.db);
      const bytes = Buffer.from(JSON.stringify({ output: "refused" }));
      const artifacts = studioRenderOutputStore(world.store, ADDRESS, OUTPUT_OWNER, null);
      await expect(artifacts.put(bytes, "application/json")).rejects.toBeInstanceOf(StudioWorkStopped);
      expect(await world.db.get(hostedArtifactProductionGrantPath(ACCOUNT, sha256(bytes), ADDRESS.productionId))).toBeNull();
      expect(await world.db.get(hostedArtifactPath(ACCOUNT, sha256(bytes)))).toBeNull();
    } finally { await world.close(); }
  });

  test("an active production writes the output grant (positive control)", async () => {
    const world = await mediaWorld();
    try {
      const bytes = Buffer.from(JSON.stringify({ output: "granted" }));
      const artifacts = studioRenderOutputStore(world.store, ADDRESS, OUTPUT_OWNER, null);
      const stored = await artifacts.put(bytes, "application/json");
      expect(String(stored.digest)).toBe(sha256(bytes));
      expect(await world.db.get(hostedArtifactProductionGrantPath(ACCOUNT, stored.digest, ADDRESS.productionId))).not.toBeNull();
    } finally { await world.close(); }
  });

  test("an epoch that no longer matches the production writes no grant", async () => {
    const world = await mediaWorld();
    try {
      const bytes = Buffer.from(JSON.stringify({ output: "stale" }));
      const artifacts = studioRenderOutputStore(world.store, ADDRESS, OUTPUT_OWNER, "00000000-0000-4000-8000-000000000000");
      await expect(artifacts.put(bytes, "application/json")).rejects.toBeInstanceOf(StudioWorkStopped);
      expect(await world.db.get(hostedArtifactProductionGrantPath(ACCOUNT, sha256(bytes), ADDRESS.productionId))).toBeNull();
    } finally { await world.close(); }
  });
});

describe("WS4 media ranges return null for bytes that do not match the digest", () => {
  test("readRange returns the bytes while intact and null once the object differs from its digest", async () => {
    const world = await mediaWorld();
    try {
      const bytes = Buffer.from(JSON.stringify({ range: "intact-bytes" }));
      const stored = await world.store.put(MEDIA_OWNER, bytes, "application/json");
      const range = { start: 0, end: bytes.byteLength - 1 };
      const intact = await world.store.readRange(ADDRESS, stored.digest, range);
      expect(intact === null ? null : Buffer.from(intact).toString()).toBe(bytes.toString());
      const corrupt = Buffer.from(bytes);
      corrupt[0] = corrupt[0]! ^ 1;
      await world.driver.upload(BUCKET, objectPathOf(stored.digest), corrupt);
      expect(await world.store.readRange(ADDRESS, stored.digest, range)).toBeNull();
    } finally { await world.close(); }
  });

  test("readRangeLayer returns the bytes while intact and null once the object differs from its digest", async () => {
    const world = await layerWorld();
    try {
      const bytes = Buffer.from(JSON.stringify({ layer: "intact-bytes" }));
      const stored = await world.store.putLayer({ accountId: ACCOUNT, layer: world.layer, requestId: "ws4-request" }, bytes, "application/json");
      const range = { start: 0, end: bytes.byteLength - 1 };
      const intact = await world.store.readRangeLayer(ACCOUNT, world.layer, stored.digest, range);
      expect(intact === null ? null : Buffer.from(intact).toString()).toBe(bytes.toString());
      const corrupt = Buffer.from(bytes);
      corrupt[0] = corrupt[0]! ^ 1;
      await world.driver.upload(BUCKET, objectPathOf(stored.digest), corrupt);
      expect(await world.store.readRangeLayer(ACCOUNT, world.layer, stored.digest, range)).toBeNull();
    } finally { await world.close(); }
  });
});
