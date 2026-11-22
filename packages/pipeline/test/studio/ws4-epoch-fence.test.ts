import { describe, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { studioRenderOutputStore, studioRuntimeOf } from "../../../../apps/studio/server/app.ts";
import { MemoryGcsStorageDriver } from "../../../core/src/gcs-driver.ts";
import { hostedArtifactPath, hostedArtifactProductionGrantPath } from "../../src/hosted/artifact-grants.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { hostedProductionPath, type StateTransaction } from "../../src/hosted/production-state.ts";
import type { StudioRenderJob, StudioToolOutputOwner, StudioToolPort } from "../../src/hosted/studio/agent-ports.ts";
import { readStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import type { StudioRuntime } from "../../src/hosted/studio/contract.ts";
import { applyStudioEscalationOutcome } from "../../src/hosted/studio/escalation.ts";
import type { StudioMediaStore } from "../../src/hosted/studio/media-ports.ts";
import { createStudioMediaStore, STUDIO_MEDIA_PREFIX } from "../../src/hosted/studio/media-store.ts";
import { studioAudioSegmentGraph } from "../../src/hosted/studio/l-prod-graphs.ts";
import { readStudioPlacement } from "../../src/hosted/studio/projects.ts";
import { StudioWorkStopped } from "../../src/hosted/studio/resume-hold.ts";
import { buildStudioSourceLedger, renderStudioReel, requestStudioReelReviewMedia } from "../../src/hosted/studio/reels.ts";
import { runStudioRenderJob } from "../../src/hosted/studio/render-receipt.ts";
import { seedStudioStarter } from "../../src/hosted/studio/starter.ts";
import { runTechnique, type StudioTechniqueRunJob } from "../../src/hosted/studio/technique-runner.ts";
import { loadStudioToolRegistry, studioToolArgvTemplate } from "../../src/hosted/studio/tools.ts";
import { pauseAfterFirstHoldRead, pauseProduction, resumedHold } from "./fixtures/hold.ts";
import { reelWorld } from "./fixtures/reel-world.ts";

const ACCOUNT = "ws4-owner";
const ADDRESS = { accountId: ACCOUNT, productionId: "ws4-production" };
const PERSON = { kind: "person" as const, accountId: ACCOUNT };
const CLOCK_MS = Date.UTC(2026, 10, 21);
const OUTPUT_OWNER: StudioToolOutputOwner = { unitId: "reel/voice", operation: "reel_ws4" };
const MEDIA_OWNER = { ...ADDRESS, unitId: "ws4/controls", operation: "ws4_run" };
const BUCKET = "ws4-controls";

const sha256 = (bytes: Uint8Array): string => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
const objectPathOf = (digest: string): string => `${STUDIO_MEDIA_PREFIX}/sha256/${digest.slice(7, 9)}/${digest.slice(7)}`;

/** Every document in the database, so a stopped call can be shown to have written nothing. */
function documentsOf(db: MemoryStateDatabase): Map<string, unknown> {
  // Unchecked read of MemoryStateDatabase's private document map, which exists only for this test.
  const internals: { readonly documents: Map<string, unknown> } = db as unknown as { readonly documents: Map<string, unknown> };
  return structuredClone(internals.documents);
}

/** A production under a hold: held, so its epoch is the hold's id. */
async function pausedDatabase(): Promise<MemoryStateDatabase> {
  const db = new MemoryStateDatabase();
  await pauseProduction(db, ADDRESS);
  return db;
}

/** A production that was paused and then resumed: active, under a new epoch that a caller who started earlier does not hold. */
async function resumedDatabase(): Promise<{ readonly db: MemoryStateDatabase; readonly epoch: string }> {
  const db = new MemoryStateDatabase();
  return { db, epoch: await resumedHold(db, ADDRESS) };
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

/** One clip through the audio-segment graph the reel renderer writes: a job the validator accepts. */
const SEGMENT_GRAPH = studioAudioSegmentGraph({ samples: 24_000, clips: [{ startSample: 0, endSample: 24_000, delaySamples: 0 }] });
const validRenderJob: StudioRenderJob = {
  schemaVersion: 1, jobId: "job_ws4", command: "ffmpeg/reel-audio-segment", deadlineMs: 600000,
  params: { input: "clip-%d.audio", graph: SEGMENT_GRAPH, output: "segment.m4a" },
  inputs: [{ name: "clip-0.audio", digest: sha256(Buffer.from("clip")), bytes: 4, mediaType: "audio/wav" }],
};
/** The same job with a graph no audio segment writes; the validator rejects it for every production state. */
const invalidRenderJob: StudioRenderJob = { ...validRenderJob, params: { ...validRenderJob.params, graph: "[0:a]anull[out]" } };

/** What a render port saw: how many calls it answered, and the epoch the runner handed each one. */
interface PortLog { count: number; epochs: (string | null)[] }
const newPortLog = (): PortLog => ({ count: 0, epochs: [] });

/** A render port that answers with a receipt the validator accepts, and records every call it receives. */
function receiptTool(log: PortLog): StudioToolPort {
  return {
    async run(_address, job, _owner, expectedEpoch) {
      log.count++;
      log.epochs.push(expectedEpoch);
      const registry = loadStudioToolRegistry();
      const command = registry.commandsById[job.command];
      if (!command) throw new Error(`missing command ${job.command}`);
      const template = studioToolArgvTemplate(command, job.inputs.map((input) => input.mediaType));
      const argv = template.map((part) => {
        if (typeof part === "string") return part;
        if (part.param === "input") return `/tmp/ws4/${job.inputs[part.file ?? 0]!.name}`;
        if (part.param === "output") return `/tmp/ws4/${String(job.params.output)}`;
        return String(job.params[part.param]);
      });
      return {
        schemaVersion: 1, jobId: job.jobId, status: "ok", reason: null,
        outputs: [{ name: String(job.params.output), digest: sha256(Buffer.from("segment")), bytes: 128, mediaType: "audio/mp4" }],
        values: {}, tool: { id: command.tool, version: registry.byId[command.tool]!.version! }, argv, wallMs: 1,
      };
    },
  };
}

describe("WS4 paused productions run no studio work", () => {
  test("runStudioRenderJob makes no tool call and writes nothing for a valid job", async () => {
    const db = await pausedDatabase();
    const before = documentsOf(db);
    const calls = newPortLog();
    await expect(runStudioRenderJob({ db, tools: receiptTool(calls) }, ADDRESS, validRenderJob, OUTPUT_OWNER, null)).rejects.toBeInstanceOf(StudioWorkStopped);
    expect(calls.count).toBe(0);
    expect(documentsOf(db)).toEqual(before);
  });

  test("runStudioRenderJob refuses a paused production before it validates the job", async () => {
    // The job fails validation for an active production, so a refusal from a paused production comes from the entry check.
    await expect(runStudioRenderJob({ db: new MemoryStateDatabase(), tools: receiptTool(newPortLog()) }, ADDRESS, invalidRenderJob, OUTPUT_OWNER, null)).rejects.toThrow("unsafe filter parameter: graph");
    const db = await pausedDatabase();
    const before = documentsOf(db);
    const calls = newPortLog();
    await expect(runStudioRenderJob({ db, tools: receiptTool(calls) }, ADDRESS, invalidRenderJob, OUTPUT_OWNER, null)).rejects.toBeInstanceOf(StudioWorkStopped);
    expect(calls.count).toBe(0);
    expect(documentsOf(db)).toEqual(before);
  });

  test("runStudioRenderJob runs the valid job once while active (positive control)", async () => {
    const calls = newPortLog();
    const outcome = await runStudioRenderJob({ db: new MemoryStateDatabase(), tools: receiptTool(calls) }, ADDRESS, validRenderJob, OUTPUT_OWNER, null);
    expect(calls.count).toBe(1);
    expect(outcome.jobId).toBe(validRenderJob.jobId);
  });

  test("runStudioRenderJob's pre-call check stops a pause that lands after its entry check, before the tool call", async () => {
    const inner = new MemoryStateDatabase();
    const paused: { documents?: Map<string, unknown> } = {};
    const db = pauseAfterFirstHoldRead(inner, ADDRESS, () => { paused.documents = documentsOf(inner); });
    const calls = newPortLog();
    await expect(runStudioRenderJob({ db, tools: receiptTool(calls) }, ADDRESS, validRenderJob, OUTPUT_OWNER, null)).rejects.toBeInstanceOf(StudioWorkStopped);
    expect(calls.count).toBe(0);
    expect(paused.documents).toBeDefined();
    expect(documentsOf(inner)).toEqual(paused.documents!);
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

describe("WS4 a production resumed under a new epoch refuses work started under the old one", () => {
  // Pause then resume leaves the production active. Work that still carries its old epoch must be refused by the
  // fence that checks it, so nothing here relies on a hold being present.
  test("buildStudioSourceLedger refuses an old epoch once the production is active under a new one", async () => {
    const { db } = await resumedDatabase();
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

  test("applyStudioEscalationOutcome refuses an old epoch under a new one", async () => {
    const { db } = await resumedDatabase();
    const before = documentsOf(db);
    const rt = { db, clock: () => CLOCK_MS } as unknown as StudioRuntime;
    await expect(applyStudioEscalationOutcome(rt, ADDRESS, "decision-ws4", { reads: {} as never }, null)).rejects.toBeInstanceOf(StudioWorkStopped);
    expect(documentsOf(db)).toEqual(before);
  });

  test("runTechnique refuses an old epoch under a new one before any implementation or tool", async () => {
    const { db } = await resumedDatabase();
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

  test("renderStudioReel starts no render under an old epoch once the production is active under a new one", async () => {
    const { db } = await resumedDatabase();
    const before = documentsOf(db);
    let toolCalls = 0;
    const tools: StudioToolPort = { async run() { toolCalls++; throw new Error("unexpected tool call"); } };
    const rt = { db, clock: () => CLOCK_MS, tools, media: { store: {} as StudioMediaStore } } as unknown as StudioRuntime;
    await expect(renderStudioReel(rt, ADDRESS, "voice", null)).rejects.toBeInstanceOf(StudioWorkStopped);
    expect(toolCalls).toBe(0);
    expect(documentsOf(db)).toEqual(before);
  });

  test("requestStudioReelReviewMedia stages nothing under an old epoch once the production is active under a new one", async () => {
    const { db } = await resumedDatabase();
    const before = documentsOf(db);
    let staged = 0;
    const store = { staging: { async stageSource() { staged++; throw new Error("unexpected staging"); } } } as unknown as StudioMediaStore;
    const rt = { db, clock: () => CLOCK_MS, media: { store } } as unknown as StudioRuntime;
    await expect(requestStudioReelReviewMedia(rt, ADDRESS, "voice", null)).rejects.toBeInstanceOf(StudioWorkStopped);
    expect(staged).toBe(0);
    expect(documentsOf(db)).toEqual(before);
  });

  test("renderStudioReel refuses to publish when the production resumes under a new epoch during the join render", async () => {
    const world = await reelWorld(17);
    const resumed: { documents?: Map<string, unknown> } = {};
    world.setRunHook(async () => {
      if (world.jobs.at(-1)?.job.command !== "ffmpeg/reel-audio-join") return;
      await resumedHold(world.db, world.address);
      resumed.documents = documentsOf(world.db);
    });
    await expect(renderStudioReel(world.rt, world.address, "voice", null)).rejects.toBeInstanceOf(StudioWorkStopped);
    expect(resumed.documents).toBeDefined();
    expect(await readStudioArtifact(world.db, { ...world.address, artifactId: "reel/voice" })).toBeNull();
    expect(documentsOf(world.db)).toEqual(resumed.documents!);
  });

  test("buildStudioSourceLedger writes no ledger when a Resume lands before its commit", async () => {
    const world = await reelWorld(17);
    const store = world.rt.media!.store;
    let armed = true;
    const midRun = {
      ...store,
      checkIntegrity: async () => {
        if (armed) { armed = false; await resumedHold(world.db, world.address); }
        return { kind: "matched" as const, bytes: 128, mediaType: "audio/mp4" };
      },
    } as unknown as typeof store;
    const rt = { ...world.rt, media: { ...world.rt.media!, store: midRun } } as unknown as StudioRuntime;
    await expect(buildStudioSourceLedger(rt, world.address, null)).rejects.toBeInstanceOf(StudioWorkStopped);
    expect([...documentsOf(world.db).keys()].some((key) => key.endsWith("/sourceLedger/current"))).toBe(false);
  });
});

describe("WS4 the caller's epoch reaches the render port", () => {
  test("runStudioRenderJob hands the caller's epoch to the render port", async () => {
    const { db, epoch } = await resumedDatabase();
    const calls = newPortLog();
    await runStudioRenderJob({ db, tools: receiptTool(calls) }, ADDRESS, validRenderJob, OUTPUT_OWNER, epoch);
    expect(calls.count).toBe(1);
    expect(calls.epochs).toEqual([epoch]);
  });

  test("renderStudioReel hands the run's epoch to every render call it makes", async () => {
    const world = await reelWorld(17);
    const epoch = await resumedHold(world.db, world.address);
    await renderStudioReel(world.rt, world.address, "voice", epoch);
    expect(world.jobs.length).toBeGreaterThan(0);
    expect(world.jobs.every(({ expectedEpoch }) => expectedEpoch === epoch)).toBe(true);
  });

  test("the output grant guard that studioRuntimeOf builds for a render carries the caller's epoch", async () => {
    // The production is active and was never held, so its epoch is null. A caller that began under another epoch must be refused.
    const db = new MemoryStateDatabase();
    const guards: ((tx: StateTransaction) => Promise<void>)[] = [];
    const store = {
      artifactStore(_owner: unknown, guard: (tx: StateTransaction) => Promise<void>) { guards.push(guard); return {}; },
    } as unknown as StudioMediaStore;
    const runtime = studioRuntimeOf({
      db, clock: { now: () => CLOCK_MS }, media: { store }, renderUrl: "http://127.0.0.1:9", vaultMaster: new Uint8Array(32),
    } as unknown as Parameters<typeof studioRuntimeOf>[0]);
    const stale = randomUUID();
    // The render itself is not under test here: it cannot reach a worker. The guard is created before its first await.
    void runtime.tools!.run(ADDRESS, validRenderJob, OUTPUT_OWNER, stale).catch(() => undefined);
    expect(guards).toHaveLength(1);
    await expect(db.transaction((tx) => guards[0]!(tx))).rejects.toBeInstanceOf(StudioWorkStopped);
  });
});

describe("WS4 output grants pass the epoch guard", () => {
  test("a pause before the output grant writes no grant and no owned artifact", async () => {
    const world = await mediaWorld();
    try {
      await pauseProduction(world.db, ADDRESS);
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
