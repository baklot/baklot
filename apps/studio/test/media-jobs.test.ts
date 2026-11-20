import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IsolatedMediaPort } from "../../../packages/bridge/src/isolated-media.ts";
import { MemoryGcsStorageDriver } from "../../../packages/core/src/gcs-driver.ts";
import { artifactCacheRoots, destroyPrivateArtifactCacheRoot, GcsArtifactStore } from "../../../packages/core/src/gcs-store.ts";
import type { ArtifactStore } from "../../../packages/core/src/ports.ts";
import type { StudioReviewSource } from "../../../packages/core/src/studio/review-media.ts";
import { hostedArtifactPath, hostedArtifactProductionGrantPath, hostedArtifactSourceGrantPath } from "../../../packages/pipeline/src/hosted/artifact-grants.ts";
import { MemoryStateDatabase } from "../../../packages/pipeline/src/hosted/memory-state.ts";
import { hostedProductionPath, StateConflict, type Production, type StateDatabase, type StateTransaction } from "../../../packages/pipeline/src/hosted/production-state.ts";
import { loadJsonValue, type JsonValueRef } from "../../../packages/pipeline/src/hosted/state-values.ts";
import { createStudioMediaStore, studioReviewStagingObjectName, STUDIO_MEDIA_PREFIX } from "../../../packages/pipeline/src/hosted/studio/media-store.ts";
import type { StudioMediaOwner, StudioMediaStore } from "../../../packages/pipeline/src/hosted/studio/media-ports.ts";
import { MEDIA_JOB_ATTEMPTS, MEDIA_JOB_TIMEOUT_SECONDS, reclaimStudioReviewStaging, requestStudioReviewMedia, type StudioReviewMediaState, type StudioReviewRuntime } from "../../../packages/pipeline/src/hosted/studio/review-media.ts";
import { executeStudioMediaJob, readStudioMediaJobArguments, readStudioMediaJobEnvironment } from "../server/media-job.ts";
import { cloudRunMediaJobs, localMediaJobs } from "../server/media-jobs.ts";
import { isolatedReviewMediaTool } from "../server/media-tool.ts";
import { closeServer, listenLoopback, loopbackRequest } from "./support.ts";
import { fixedAgentReadiness } from "../../../packages/pipeline/test/studio/fixtures/readiness-port.ts";

const address = { accountId: "acct_example", productionId: "studio-example" };
const owner: StudioMediaOwner = { ...address, unitId: "fixture", operation: "fixture" };
const now = Date.UTC(2026, 10, 15, 12);
const env = { STUDIO_GCP_PROJECT: "studio-test", STUDIO_FIRESTORE_DATABASE: "studio", STUDIO_MEDIA_BUCKET: "studio-test-studio-media", STUDIO_INSPECTION_URL: "https://inspection.example.run.app", CLOUD_RUN_EXECUTION: "studio-media-123" };

describe("review media job launch", () => {
  test("sends the exact Run Admin request once per start and never retries a refusal", async () => {
    const requests: Array<{ method: string | undefined; url: string | undefined; authorization: string | undefined; contentType: string | undefined; body: unknown }> = [];
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        requests.push({ method: req.method, url: req.url, authorization: req.headers.authorization, contentType: req.headers["content-type"], body: JSON.parse(Buffer.concat(chunks).toString("utf8")) });
        res.statusCode = requests.length === 1 ? 200 : 503;
        res.end("{}");
      });
    });
    const port = await listenLoopback(server);
    try {
      let tokens = 0;
      const launcher = cloudRunMediaJobs({
        project: "studio-test", region: "us-central1", job: "studio-media", apiOrigin: `http://127.0.0.1:${port}`,
        token: async () => { tokens++; return "test-platform-token"; },
        fetch: async (input, init) => {
          const url = new URL(String(input));
          expect(url.hostname).toBe("127.0.0.1");
          expect(Number(url.port)).toBe(port);
          expect(init?.redirect).toBe("error");
          const reply = await loopbackRequest(port, { method: init?.method ?? "GET", path: url.pathname, headers: init?.headers as Record<string, string>, body: Buffer.from(String(init?.body ?? "")) });
          return new Response(reply.body, { status: reply.status });
        },
      });
      const target = { ...address, id: "rm_" + "a".repeat(40) };
      expect(await launcher.start(target)).toBe(true);
      expect(await launcher.start(target)).toBe(false);
      expect(tokens).toBe(2);
      expect(requests).toHaveLength(2);
      for (const request of requests) expect(request).toEqual({
        method: "POST", url: "/v2/projects/studio-test/locations/us-central1/jobs/studio-media:run",
        authorization: "Bearer test-platform-token", contentType: "application/json",
        body: { overrides: { containerOverrides: [{ args: ["--account", address.accountId, "--production", address.productionId, "--record", target.id] }], taskCount: 1, timeout: "3600s" } },
      });
    } finally { await closeServer(server); }
  });

  test("a missing identity token or invalid job returns false without a request", async () => {
    let calls = 0;
    const start = (job: string, token: () => Promise<string>) => cloudRunMediaJobs({ project: "studio-test", region: "us-central1", job, token, fetch: async () => { calls++; throw new Error("unexpected network"); } });
    const target = { ...address, id: "rm_" + "a".repeat(40) };
    expect(await start("studio-media", async () => "").start(target)).toBe(false);
    expect(await start("bad/job", async () => "token").start(target)).toBe(false);
    expect(calls).toBe(0);
  });

  test("the studio-media job's timeout and retry budget are the ones the review engine bounds", () => {
    const spec = readFileSync(new URL("../../../infra/studio/media.tf", import.meta.url), "utf8");
    const start = spec.indexOf('resource "google_cloud_run_v2_job" "studio_media" {');
    expect(start).toBeGreaterThanOrEqual(0);
    const rest = spec.slice(start);
    const job = rest.slice(0, rest.search(/^}/m));
    expect([...job.matchAll(/^\s*timeout\s*=\s*"(\d+)s"\s*$/gm)].map((match) => Number(match[1]))).toEqual([MEDIA_JOB_TIMEOUT_SECONDS]);
    expect([...job.matchAll(/^\s*max_retries\s*=\s*(\d+)\s*$/gm)].map((match) => Number(match[1]) + 1)).toEqual([MEDIA_JOB_ATTEMPTS]);
  });

  test("the decoder adapter sends the scoped output store and the authorized program facts", async () => {
    const calls: unknown[] = [];
    const output = { marker: "owner-bound output" };
    const store = { artifactStore(value: unknown, guard: unknown) { calls.push({ value, guard }); return output; } };
    const client = { async reviewMedia(request: unknown, actual: unknown) { calls.push({ request, actual }); return { kind: "review-media" }; } };
    const tool = isolatedReviewMediaTool(client as unknown as IsolatedMediaPort, store as never);
    const program = { digest: `sha256:${"a".repeat(64)}`, bytes: 1024, mediaType: "video/mp4", durationSeconds: 6 };
    const guard = async () => { };
    await tool.derive({ owner, program, rate: 30, windows: [{ start: 5, duration: 60 }], guard });
    expect(calls).toEqual([{ value: owner, guard }, { request: { sourceDigest: program.digest, programMediaType: "video/mp4", rate: 30, windows: [{ start: 5, duration: 60 }] }, actual: output }]);
  });

  test("transcription uses the isolated port and removes its temporary transcript store", async () => {
    let directory = "", received: unknown;
    const client = {
      async transcribe(request: unknown, output: ArtifactStore & { baseDir: string }) {
        received = request;
        directory = output.baseDir;
        await output.put(Buffer.from('{"text":"","words":[]}'), "application/json");
        return { outcome: { kind: "transcription" }, transcription: { text: "", words: [] } };
      },
    };
    const tool = isolatedReviewMediaTool(client as unknown as IsolatedMediaPort, {} as StudioMediaStore);
    const source = { digest: `sha256:${"a".repeat(64)}`, bytes: 1024, mediaType: "video/mp4", durationSeconds: 6 };
    await tool.transcribe({ source, measuredDurationMs: 6000 });
    expect(received).toEqual({ sourceDigest: source.digest, mediaType: source.mediaType, measuredSourceDurationMs: 6000 });
    expect(directory).not.toBe("");
    expect(existsSync(directory)).toBe(false);
  });
});

describe("review media job entry", () => {
  const dirs: string[] = [];
  afterEach(async () => { for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }); });

  function successfulTool(store: StudioMediaStore): NonNullable<StudioReviewRuntime["media"]["tool"]> {
    return {
      async derive(input) {
        const copy = await store.put(input.owner, Buffer.from("derived review copy"), "video/mp4", input.guard);
        const windows = [];
        for (const [index, window] of input.windows.entries()) {
          const file = await store.put(input.owner, Buffer.from(`review window ${index}`), "video/mp4", input.guard);
          windows.push({ digest: file.digest, bytes: file.bytes, start: window.start, duration: window.duration });
        }
        return {
          kind: "review-media", sourceDigest: input.program.digest,
          probe: { frames: 180, rate: 30, width: 320, height: 180, audio: false, durationSeconds: 6 },
          sound: null,
          copy: { digest: copy.digest, bytes: copy.bytes, mediaType: "video/mp4", frames: 180, keyframeInterval: 15, bFrames: 0, moovFirst: true },
          windows, preview: null, strip: null, tool: { name: "ffmpeg", version: "fixture" },
        };
      },
      async transcribe() { throw new Error("No audio to transcribe"); },
    };
  }

  async function world(tool: StudioReviewRuntime["media"]["tool"] = null) {
    const dir = await mkdtemp(join(tmpdir(), "studio-media-job-test-"));
    dirs.push(dir);
    const db = new MemoryStateDatabase();
    const production: Production = { id: address.productionId, revision: 1, status: "active", state: { hostedAdmission: "studio-v1" }, updatedAtMs: now };
    await db.transaction(async (tx) => { tx.create(hostedProductionPath(address.accountId, address.productionId), production); });
    const driver = new MemoryGcsStorageDriver();
    const store = createStudioMediaStore({ db, bucket: "media-job-test", driver, cacheDir: dir, probe: async () => ({ durationSeconds: 6 }) });
    const program = await store.put(owner, Buffer.from("original program"), "video/mp4");
    const source = JSON.parse(readFileSync(new URL("../../../contracts/studio/review-media/valid-source-cut.json", import.meta.url), "utf8")) as StudioReviewSource;
    const input: StudioReviewSource = { ...source, programs: [{ key: "DEFAULT_MEDIA", digest: program.digest, mediaType: "video/mp4" }] };
    let current = now;
    const rt: StudioReviewRuntime = { db, clock: () => current, leaseMs: 30_000, maxClockSkewMs: 1000, isProven: () => false, agentReadiness: fixedAgentReadiness(), interpreter: null, media: { store, tool, jobs: { async start() { return true; } }, async notify() { } } };
    const requested = await requestStudioReviewMedia(rt, address, input, null);
    const root = `${hostedProductionPath(address.accountId, address.productionId)}/reviewMedia/${requested.id}`;
    return { db, driver, rt, input, root, requested, statePath: `${root}/state/current`, claimPath: `${root}/claim/current`, setTime(value: number) { current = value; } };
  }

  async function committedWorld() {
    const w = await world();
    const staging = w.rt.media.store.staging;
    if (!staging) throw new Error("staging is unavailable");
    let blocked = true;
    const store: StudioMediaStore = {
      ...w.rt.media.store, staging: {
        ...staging, async promote(...args) {
          return blocked ? null : staging.promote(...args);
        }
      }
    };
    const rt: StudioReviewRuntime = { ...w.rt, media: { ...w.rt.media, store, tool: successfulTool(store) } };
    const events: unknown[] = [];
    const after = async (_rt: unknown, target: unknown, act: unknown) => { events.push({ target, act }); };
    expect(await executeStudioMediaJob(rt, address, w.requested.id, "original", after)).toBe(1);
    const state = await w.db.get<StudioReviewMediaState>(w.statePath);
    const claim = await w.db.get<{
      readonly schemaVersion: number; readonly generation: number; readonly committed: {
        readonly outputs: JsonValueRef;
        readonly files: JsonValueRef;
      }
    }>(w.claimPath);
    if (!state || !claim?.committed) throw new Error("commit fixture was not persisted");
    const outputs = await loadJsonValue(w.db, { kind: "production", ...address }, claim.committed.outputs) as NonNullable<StudioReviewMediaState["outputs"]>;
    const files = await loadJsonValue(w.db, { kind: "production", ...address }, claim.committed.files) as { digest: string }[];
    expect(events).toEqual([]);
    return { ...w, rt, store, staging, state, claim, outputs, files, events, after, unblock() { blocked = false; } };
  }

  for (const scenario of [
    { name: "legacy failed", state: "failed", attempt: 2, runner: "old", nextAttempt: 3 },
    { name: "legacy queued", state: "queued", attempt: 0, runner: null, nextAttempt: 1 },
    { name: "expired running", state: "running", attempt: 2, runner: "old", nextAttempt: 3 },
    { name: "queued beyond the ordinary attempt limit", state: "queued", attempt: 5, runner: null, nextAttempt: 6 },
  ] as const) {
    test(`${scenario.name} committed recovery uses the execution identity and signals once`, async () => {
      const w = await committedWorld();
      const before: StudioReviewMediaState = {
        ...w.state, state: scenario.state, attempt: scenario.attempt, runner: scenario.runner,
        leaseUntil: scenario.state === "running" ? new Date(now - 1000).toISOString() : null,
        failure: scenario.state === "failed" ? { code: "worker_unavailable", detail: "Old failure" } : null, outputs: null
      };
      await w.db.transaction(async (tx) => { tx.set(w.statePath, before); });
      const claimBefore = JSON.stringify(await w.db.get(w.claimPath));
      w.unblock();
      expect(await executeStudioMediaJob(w.rt, address, w.requested.id, "recovery", w.after)).toBe(0);
      const finished = await w.db.get<StudioReviewMediaState>(w.statePath);
      expect(finished?.state).toBe("finished");
      expect([finished?.runner, finished?.attempt, finished?.failure]).toEqual(["recovery", scenario.nextAttempt, null]);
      expect(finished?.outputs).toEqual(w.outputs);
      expect(JSON.stringify(await w.db.get(w.claimPath))).toBe(claimBefore);
      const signal = {
        schemaVersion: 1, runner: "recovery", attempt: scenario.nextAttempt,
        generation: w.claim.generation, timelineDigest: w.outputs.timeline.digest
      };
      expect(await w.db.get(`${w.root}/signal/media-ready`)).toEqual(signal);
      expect(w.events).toEqual([{ target: address, act: { kind: "media_ready", stageId: "animatic", version: 2 } }]);
      expect(await executeStudioMediaJob(w.rt, address, w.requested.id, "replay", w.after)).toBe(0);
      expect(await w.db.get(w.statePath)).toEqual(finished);
      expect(await w.db.get(`${w.root}/signal/media-ready`)).toEqual(signal);
      expect(w.events).toHaveLength(1);
    });
  }

  for (const failure of ["returns false", "throws"] as const) {
    test(`a ${failure} relaunch cannot demote a committed review`, async () => {
      const w = await committedWorld();
      const expired: StudioReviewMediaState = { ...w.state, leaseUntil: new Date(now - 1000).toISOString() };
      await w.db.transaction(async (tx) => { tx.set(w.statePath, expired); });
      w.setTime(now + 62_001);
      const claimBefore = JSON.stringify(await w.db.get(w.claimPath));
      let starts = 0;
      const rt: StudioReviewRuntime = {
        ...w.rt, media: {
          ...w.rt.media, tool: null, jobs: {
            async start() { starts++; if (failure === "throws") throw new Error("launcher unavailable"); return false; },
          }
        }
      };
      const result = await requestStudioReviewMedia(rt, address, w.input, null);
      expect(result.started).toBe(false);
      expect(starts).toBe(1);
      expect(result.state).toEqual(expired);
      expect(await w.db.get(w.statePath)).toEqual(expired);
      expect(JSON.stringify(await w.db.get(w.claimPath))).toBe(claimBefore);
      expect(await w.db.get(`${w.root}/signal/media-ready`)).toBeNull();
    });
  }

  test("a live committed piggyback preserves the original holder and signals once", async () => {
    const w = await committedWorld();
    const live: StudioReviewMediaState = { ...w.state, runner: "R1", attempt: 2, leaseUntil: new Date(now + 600_000).toISOString() };
    await w.db.transaction(async (tx) => { tx.set(w.statePath, live); });
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    const staging = w.store.staging!;
    const store: StudioMediaStore = {
      ...w.store, staging: {
        ...staging, async promote(...args) {
          entered.resolve(); await release.promise; return staging.promote(...args);
        }
      }
    };
    const rt: StudioReviewRuntime = { ...w.rt, media: { ...w.rt.media, store } };
    w.unblock();
    const execution = executeStudioMediaJob(rt, address, w.requested.id, "R2", w.after);
    try {
      await entered.promise;
      expect(await w.db.get(w.statePath)).toEqual(live);
      expect(await w.db.get(w.claimPath)).toEqual(w.claim);
      expect(await w.db.get(`${w.root}/signal/media-ready`)).toBeNull();
      release.resolve();
      expect(await execution).toBe(0);
      const finished = await w.db.get<StudioReviewMediaState>(w.statePath);
      expect([finished?.state, finished?.runner, finished?.attempt]).toEqual(["finished", "R1", 2]);
      expect(await w.db.get(`${w.root}/signal/media-ready`)).toEqual({
        schemaVersion: 1, runner: "R1", attempt: 2,
        generation: w.claim.generation, timelineDigest: w.outputs.timeline.digest
      });
      expect(w.events).toEqual([{ target: address, act: { kind: "media_ready", stageId: "animatic", version: 2 } }]);
      expect(await executeStudioMediaJob(rt, address, w.requested.id, "R1", w.after)).toBe(0);
      expect(w.events).toHaveLength(1);
    } finally {
      release.resolve();
      await execution.catch(() => undefined);
    }
  });

  for (const invalid of [{ runner: null, attempt: 2 }, { runner: "original", attempt: 0 }] as const) {
    test(`a live committed holder without a valid runner or attempt is refused (${invalid.runner ?? "null"}, ${invalid.attempt})`, async () => {
      const w = await committedWorld();
      const live: StudioReviewMediaState = { ...w.state, ...invalid, leaseUntil: new Date(now + 600_000).toISOString() };
      await w.db.transaction(async (tx) => { tx.set(w.statePath, live); });
      const claim = await w.db.get(w.claimPath);
      w.unblock();
      await expect(executeStudioMediaJob(w.rt, address, w.requested.id, "new-runner", w.after)).rejects.toBeInstanceOf(StateConflict);
      expect(await w.db.get(w.statePath)).toEqual(live);
      expect(await w.db.get(w.claimPath)).toEqual(claim);
      expect(await w.db.get(`${w.root}/signal/media-ready`)).toBeNull();
      expect(w.events).toEqual([]);
    });
  }

  for (const nextRunner of ["R1", "R3"] as const) {
    test(`a piggyback loses to recovery holder ${nextRunner} and only the new holder signals`, async () => {
      const w = await committedWorld();
      const live: StudioReviewMediaState = { ...w.state, runner: "R1", attempt: 2, leaseUntil: new Date(now + 600_000).toISOString() };
      await w.db.transaction(async (tx) => { tx.set(w.statePath, live); });
      const firstEntered = Promise.withResolvers<void>(), firstRelease = Promise.withResolvers<void>();
      const nextEntered = Promise.withResolvers<void>(), nextRelease = Promise.withResolvers<void>();
      const staging = w.store.staging!;
      let calls = 0;
      const store: StudioMediaStore = {
        ...w.store, staging: {
          ...staging, async promote(...args) {
            const call = ++calls;
            if (call === 1) { firstEntered.resolve(); await firstRelease.promise; }
            else if (call === 2) { nextEntered.resolve(); await nextRelease.promise; }
            return staging.promote(...args);
          }
        }
      };
      const rt: StudioReviewRuntime = { ...w.rt, media: { ...w.rt.media, store } };
      w.unblock();
      const old = executeStudioMediaJob(rt, address, w.requested.id, "R2", w.after);
      let next: Promise<0 | 1> | null = null;
      try {
        await firstEntered.promise;
        w.setTime(now + 11 * 60_000);
        next = executeStudioMediaJob(rt, address, w.requested.id, nextRunner, w.after);
        await nextEntered.promise;
        firstRelease.resolve();
        expect(await old).toBe(0);
        const claimed = await w.db.get<StudioReviewMediaState>(w.statePath);
        expect([claimed?.state, claimed?.runner, claimed?.attempt]).toEqual(["running", nextRunner, 3]);
        expect(await w.db.get(`${w.root}/signal/media-ready`)).toBeNull();
        expect(w.events).toEqual([]);
        nextRelease.resolve();
        expect(await next).toBe(0);
        const finished = await w.db.get<StudioReviewMediaState>(w.statePath);
        expect([finished?.state, finished?.runner, finished?.attempt]).toEqual(["finished", nextRunner, 3]);
        expect(await w.db.get(w.claimPath)).toEqual(w.claim);
        expect(await w.db.get(`${w.root}/signal/media-ready`)).toEqual({
          schemaVersion: 1, runner: nextRunner, attempt: 3,
          generation: w.claim.generation, timelineDigest: w.outputs.timeline.digest
        });
        expect(w.events).toHaveLength(1);
      } finally {
        firstRelease.resolve(); nextRelease.resolve();
        await old.catch(() => undefined);
        if (next !== null) await next.catch(() => undefined);
      }
    });
  }

  test("a second live holder finishes first and the paused piggyback replays without another signal", async () => {
    const w = await committedWorld();
    const live: StudioReviewMediaState = { ...w.state, runner: "R1", attempt: 2, leaseUntil: new Date(now + 600_000).toISOString() };
    await w.db.transaction(async (tx) => { tx.set(w.statePath, live); });
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    const staging = w.store.staging!;
    let calls = 0;
    const store: StudioMediaStore = {
      ...w.store, staging: {
        ...staging, async promote(...args) {
          if (++calls === 1) { entered.resolve(); await release.promise; }
          return staging.promote(...args);
        }
      }
    };
    const rt: StudioReviewRuntime = { ...w.rt, media: { ...w.rt.media, store } };
    w.unblock();
    const paused = executeStudioMediaJob(rt, address, w.requested.id, "R2", w.after);
    try {
      await entered.promise;
      expect(await executeStudioMediaJob(rt, address, w.requested.id, "R3", w.after)).toBe(0);
      const finished = await w.db.get<StudioReviewMediaState>(w.statePath);
      expect([finished?.state, finished?.runner, finished?.attempt]).toEqual(["finished", "R1", 2]);
      expect(w.events).toHaveLength(1);
      release.resolve();
      expect(await paused).toBe(0);
      expect(await w.db.get(w.statePath)).toEqual(finished);
      expect(await w.db.get(w.claimPath)).toEqual(w.claim);
      expect(w.events).toHaveLength(1);
      expect(await w.db.get(`${w.root}/signal/media-ready`)).toEqual({
        schemaVersion: 1, runner: "R1", attempt: 2,
        generation: w.claim.generation, timelineDigest: w.outputs.timeline.digest
      });
    } finally {
      release.resolve();
      await paused.catch(() => undefined);
    }
  });

  test("a changed immutable commit is refused at the final recovery transaction", async () => {
    const w = await committedWorld();
    await w.db.transaction(async (tx) => { tx.set(w.statePath, { ...w.state, leaseUntil: new Date(now - 1000).toISOString() }); });
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    let paused = false;
    const proofPath = `${w.root}/promotion/${String(w.claim.generation).padStart(20, "0")}/chunks/000000`;
    const db: StateDatabase = {
      get: w.db.get.bind(w.db), listActions: w.db.listActions.bind(w.db),
      async transaction<T>(body: (tx: StateTransaction) => Promise<T>): Promise<T> {
        const proof = await w.db.get<{ digests: Record<string, unknown> }>(proofPath);
        if (!paused && proof && Object.keys(proof.digests).length === w.files.length) {
          paused = true;
          entered.resolve();
          await release.promise;
        }
        return w.db.transaction(body);
      },
    };
    const rt: StudioReviewRuntime = { ...w.rt, db };
    w.unblock();
    const recovery = executeStudioMediaJob(rt, address, w.requested.id, "recovery", w.after);
    try {
      await entered.promise;
      expect(await w.db.get(`${w.root}/promotion/${String(w.claim.generation).padStart(20, "0")}/chunks/000000`)).not.toBeNull();
      const changed = {
        ...w.claim, committed: {
          ...w.claim.committed,
          outputs: { ...w.claim.committed.outputs, digest: `sha256:${"b".repeat(64)}` }
        }
      };
      await w.db.transaction(async (tx) => { tx.set(w.claimPath, changed); });
      release.resolve();
      expect(await recovery).toBe(1);
      const current = await w.db.get<StudioReviewMediaState>(w.statePath);
      expect([current?.state, current?.runner, current?.attempt]).toEqual(["running", "recovery", 2]);
      expect(await w.db.get(w.claimPath)).toEqual(changed);
      expect(await w.db.get(`${w.root}/signal/media-ready`)).toBeNull();
      expect(w.events).toEqual([]);
    } finally {
      release.resolve();
      await recovery.catch(() => undefined);
    }
  });

  test("committed recovery attempt overflow refuses without changing state or claim", async () => {
    const w = await committedWorld();
    const queued: StudioReviewMediaState = {
      ...w.state, state: "queued", attempt: Number.MAX_SAFE_INTEGER,
      runner: null, leaseUntil: null, outputs: null, failure: null
    };
    await w.db.transaction(async (tx) => { tx.set(w.statePath, queued); });
    const claim = await w.db.get(w.claimPath);
    w.unblock();
    await expect(executeStudioMediaJob(w.rt, address, w.requested.id, "overflow", w.after)).rejects.toBeInstanceOf(StateConflict);
    expect(await w.db.get(w.statePath)).toEqual(queued);
    expect(await w.db.get(w.claimPath)).toEqual(claim);
    expect(await w.db.get(`${w.root}/signal/media-ready`)).toBeNull();
    expect(w.events).toEqual([]);
  });

  for (const kind of ["failed", "running without a lease"] as const) {
    for (const missing of ["source", "output"] as const) {
      test(`the reclaimer restarts a ${kind} committed review with staging missing from its ${missing}`, async () => {
        const w = await world();
        const fixture = JSON.parse(readFileSync(new URL("../../../contracts/studio/review-media/valid-state-finished.json", import.meta.url), "utf8")) as StudioReviewMediaState;
        const state: StudioReviewMediaState = {
          ...w.requested.state, state: kind === "failed" ? "failed" : "running",
          runner: "previous", attempt: 1, leaseUntil: null, outputs: null,
          failure: kind === "failed" ? { code: "worker_unavailable", detail: "Previous failure" } : null
        };
        const bytes = Buffer.from("unreferenced staging");
        const digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
        const stagedOwner: StudioMediaOwner = {
          ...address, unitId: "review-media/animatic", operation: w.requested.id,
          staging: { recordId: w.requested.id, generation: 1 }
        };
        const name = studioReviewStagingObjectName(stagedOwner, digest);
        const staged = await w.driver.upload("media-job-test", name, bytes, {
          contentType: "image/png", metadata: { digest, bytes: String(bytes.length), mediaType: "image/png" },
        });
        expect(JSON.stringify(fixture.outputs)).not.toContain(digest);
        const sources = missing === "source" ? {} : { [digest]: { generation: staged.generation, bytes: bytes.length, mediaType: "image/png" } };
        const claim = { schemaVersion: 1, generation: 1, committed: { outputs: fixture.outputs, sources } };
        await w.db.transaction(async (tx) => { tx.set(w.statePath, state); tx.set(w.claimPath, claim); });
        const starts: string[] = [];
        const rt: StudioReviewRuntime = { ...w.rt, media: { ...w.rt.media, jobs: { async start(target) { starts.push(target.id); return true; } } } };
        w.setTime(now + 62_001);
        const result = await reclaimStudioReviewStaging(rt, { untilMs: now + 123_000 });
        expect([result.deleted, result.kept]).toEqual([0, 2]);
        const objects = await w.driver.list("media-job-test", { prefix: "review-staging/", limit: 100 });
        expect(objects).toHaveLength(2);
        expect(objects.some((object) => object.name === name)).toBe(true);
        expect(objects.some((object) => object.name.includes("/source/"))).toBe(true);
        expect(starts).toEqual([w.requested.id]);
        expect((await w.driver.stat("media-job-test", name))?.generation).toBe(staged.generation);
        expect(await w.db.get(w.claimPath)).toEqual(claim);
      });
    }
  }

  test("finished and already failed records exit zero without touching them", async () => {
    const w = await world();
    const finished = JSON.parse(readFileSync(new URL("../../../contracts/studio/review-media/valid-state-finished.json", import.meta.url), "utf8")) as StudioReviewMediaState;
    await w.db.transaction(async (tx) => { tx.set(w.statePath, finished); });
    expect(await executeStudioMediaJob(w.rt, address, w.requested.id, "new-execution")).toBe(0);
    expect(await w.db.get(w.statePath)).toEqual(finished);
    const failed: StudioReviewMediaState = { ...finished, state: "failed", outputs: null, failure: { code: "worker_unavailable", detail: "Unavailable" } };
    await w.db.transaction(async (tx) => { tx.set(w.statePath, failed); });
    expect(await executeStudioMediaJob(w.rt, address, w.requested.id, "new-execution")).toBe(0);
    expect(await w.db.get(w.statePath)).toEqual(failed);
  });

  test("a live worker's claim exits zero without changing its state", async () => {
    const w = await world();
    const running: StudioReviewMediaState = { ...w.requested.state, state: "running", runner: "other-execution", attempt: 1, leaseUntil: new Date(now + 600_000).toISOString() };
    await w.db.transaction(async (tx) => { tx.set(w.statePath, running); tx.set(w.claimPath, { schemaVersion: 1, generation: 1 }); });
    expect(await executeStudioMediaJob(w.rt, address, w.requested.id, "new-execution")).toBe(0);
    expect(await w.db.get(w.statePath)).toEqual(running);
    expect(await w.db.get(w.claimPath)).toEqual({ schemaVersion: 1, generation: 1 });
  });

  test("a task retry with the same execution id leaves a live claim alone", async () => {
    const w = await world();
    const running: StudioReviewMediaState = { ...w.requested.state, state: "running", runner: "same-execution", attempt: 1, leaseUntil: new Date(now + 600_000).toISOString() };
    await w.db.transaction(async (tx) => { tx.set(w.statePath, running); tx.set(w.claimPath, { schemaVersion: 1, generation: 1 }); });
    expect(await executeStudioMediaJob(w.rt, address, w.requested.id, "same-execution")).toBe(0);
    expect(await w.db.get(w.statePath)).toEqual(running);
  });

  test("a retry racing an earlier failed state reports its own new failure", async () => {
    const w = await world();
    const failed: StudioReviewMediaState = { ...w.requested.state, state: "failed", attempt: 1, runner: "previous", failure: { code: "worker_unavailable", detail: "Previous attempt failed" } };
    await w.db.transaction(async (tx) => { tx.set(w.statePath, failed); });
    const transact = w.db.transaction.bind(w.db);
    let raced = false;
    w.db.transaction = async (body) => {
      if (!raced) {
        raced = true;
        await transact(async (tx) => { tx.set(w.statePath, w.requested.state); });
      }
      return transact(body);
    };
    expect(await executeStudioMediaJob(w.rt, address, w.requested.id, "new-execution")).toBe(1);
    expect((await w.db.get<StudioReviewMediaState>(w.statePath))?.runner).toBe("new-execution");
  });

  test("a lost lease exits without overwriting the replacement claim", async () => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const w = await world({ async derive() { entered.resolve(); await release.promise; throw new Error("old worker failed"); }, async transcribe() { throw new Error("No audio to transcribe"); } });
    const job = executeStudioMediaJob(w.rt, address, w.requested.id, "old-execution");
    await entered.promise;
    const previous = await w.db.get<StudioReviewMediaState>(w.statePath);
    if (!previous) throw new Error("worker did not claim");
    const replacement: StudioReviewMediaState = { ...previous, runner: "replacement", attempt: 2, leaseUntil: new Date(now + 600_000).toISOString() };
    await w.db.transaction(async (tx) => { tx.set(w.statePath, replacement); tx.set(w.claimPath, { schemaVersion: 1, generation: 2 }); });
    release.resolve();
    expect(await job).toBe(0);
    expect(await w.db.get(w.statePath)).toEqual(replacement);
    expect(await w.db.get(w.claimPath)).toEqual({ schemaVersion: 1, generation: 2 });
  });

  for (const loss of ["replacement", "expiry"] as const) test(`a decoder cannot publish or expose a copy after lease ${loss}`, async () => {
    const w = await world();
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    const bytes = Buffer.from("stale derived copy");
    const digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
    let clock = now;
    const client = {
      async reviewMedia(_request: unknown, out: ArtifactStore) {
        entered.resolve();
        await release.promise;
        await out.put(bytes, "video/mp4");
        throw new Error("A stale copy was accepted");
      },
    };
    const rt = { ...w.rt, clock: () => clock, media: { ...w.rt.media, tool: isolatedReviewMediaTool(client as unknown as IsolatedMediaPort, w.rt.media.store) } };
    const job = executeStudioMediaJob(rt, address, w.requested.id, "old-execution");
    await entered.promise;
    const previous = await w.db.get<StudioReviewMediaState>(w.statePath);
    if (!previous) throw new Error("worker did not claim");
    let expectedState = previous;
    if (loss === "replacement") {
      expectedState = { ...previous, runner: "replacement", attempt: 2, leaseUntil: new Date(now + 600_000).toISOString() };
      await w.db.transaction(async (tx) => { tx.set(w.statePath, expectedState); tx.set(w.claimPath, { schemaVersion: 1, generation: 2 }); });
    } else {
      clock = now + 600_001;
    }
    release.resolve();
    const result = await job;
    const producedBy: StudioMediaOwner = { ...address, unitId: "review-media/animatic", operation: w.requested.id };
    expect(await w.driver.stat("media-job-test", `store-v2/sha256/${digest.slice(7, 9)}/${digest.slice(7)}`)).toBeNull();
    expect(await w.db.get(hostedArtifactPath(address.accountId, digest))).toBeNull();
    expect(await w.db.get(hostedArtifactProductionGrantPath(address.accountId, digest, address.productionId))).toBeNull();
    expect(await w.db.get(hostedArtifactSourceGrantPath(address.accountId, digest, producedBy))).toBeNull();
    expect(await w.rt.media.store.stat(address, digest)).toBeNull();
    expect(await w.rt.media.store.readRange(address, digest, { start: 0, end: bytes.length - 1 })).toBeNull();
    expect(await w.db.get(w.statePath)).toEqual(expectedState);
    expect(result).toBe(0);
  });

  test("a newly failed claim exits one and records the failure", async () => {
    const w = await world();
    expect(await executeStudioMediaJob(w.rt, address, w.requested.id, "this-execution")).toBe(1);
    const state = await w.db.get<StudioReviewMediaState>(w.statePath);
    expect(state?.state).toBe("failed");
    expect(state?.failure?.code).toBe("worker_unavailable");
  });

  test("an exhausted claim exits one instead of reporting success", async () => {
    const w = await world();
    const exhausted: StudioReviewMediaState = { ...w.requested.state, attempt: 3 };
    await w.db.transaction(async (tx) => { tx.set(w.statePath, exhausted); });
    expect(await executeStudioMediaJob(w.rt, address, w.requested.id, "fourth-execution")).toBe(1);
    expect((await w.db.get<StudioReviewMediaState>(w.statePath))?.failure?.code).toBe("worker_unavailable");
  });

  test("a committed review announces readiness only after recovered promotion is durable", async () => {
    const w = await world();
    const store = w.rt.media.store;
    if (store.staging === undefined) throw new Error("staging is unavailable");
    let blockPromotion = true;
    const staging = {
      ...store.staging,
      async promote(...args: Parameters<NonNullable<typeof store.staging>["promote"]>) {
        return blockPromotion ? null : store.staging!.promote(...args);
      },
    };
    const guardedStore = { ...store, staging };
    const tool = successfulTool(guardedStore);
    const rt = { ...w.rt, media: { ...w.rt.media, store: guardedStore, tool } };
    const events: unknown[] = [];
    const after = (async (_rt: unknown, _address: unknown, event: unknown) => {
      expect((await w.db.get<StudioReviewMediaState>(w.statePath))?.state).toBe("finished");
      events.push(event);
    }) as unknown as NonNullable<Parameters<typeof executeStudioMediaJob>[4]>;
    expect(await executeStudioMediaJob(rt, address, w.requested.id, "first-execution", after)).toBe(1);
    expect(events).toEqual([]);
    expect((await w.db.get<StudioReviewMediaState>(w.statePath))?.state).not.toBe("finished");
    expect(await w.db.get(w.claimPath)).toHaveProperty("committed");
    blockPromotion = false;
    expect(await executeStudioMediaJob(rt, address, w.requested.id, "recovery-execution", after)).toBe(0);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ kind: "media_ready" });
    expect(await executeStudioMediaJob(rt, address, w.requested.id, "duplicate-execution", after)).toBe(0);
    expect(events).toHaveLength(1);
  });

  test("the local launcher starts the engine without waiting for its work", async () => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const w = await world({ async derive() { entered.resolve(); await release.promise; throw new Error("local tool failed"); }, async transcribe() { throw new Error("No audio to transcribe"); } });
    const completed = Promise.withResolvers<void>();
    const cleaned = Promise.withResolvers<void>();
    const transact = w.db.transaction.bind(w.db);
    w.db.transaction = async (body) => {
      const result = await transact(body);
      if ((await w.db.get<StudioReviewMediaState>(w.statePath))?.state === "failed") completed.resolve();
      return result;
    };
    expect(await localMediaJobs(w.rt, undefined, async () => { cleaned.resolve(); }).start({ ...address, id: w.requested.id })).toBe(true);
    await entered.promise;
    expect((await w.db.get<StudioReviewMediaState>(w.statePath))?.state).toBe("running");
    release.resolve();
    await completed.promise;
    await cleaned.promise;
    expect((await w.db.get<StudioReviewMediaState>(w.statePath))?.state).toBe("failed");
  });

  test("repeated detached jobs release only their private cache roots", async () => {
    const parent = await mkdtemp(join(tmpdir(), "studio-local-jobs-"));
    dirs.push(parent);
    const canonicalParent = await realpath(parent);
    for (let index = 0; index < 2; index++) {
      const w = await world();
      const live = await w.rt.media.store.put(owner, Buffer.from(`live media ${index}`), "video/mp4");
      const jobRoot = join(parent, `job-${index}`);
      const canonicalRoot = join(canonicalParent, `job-${index}`);
      const source = new GcsArtifactStore({ bucket: "media-job-test", storageDriver: w.driver, localCacheDir: jobRoot, prefix: STUDIO_MEDIA_PREFIX, immutableWrites: true, privateCacheRoot: true });
      const store = createStudioMediaStore({ db: w.db, bucket: "media-job-test", driver: w.driver, cacheDir: jobRoot, privateCacheRoot: true, probe: async () => ({ durationSeconds: 6 }) });
      const rt = { ...w.rt, media: { ...w.rt.media, store, tool: successfulTool(store) } };
      const finished = Promise.withResolvers<void>();
      const after = (async () => { }) as unknown as NonNullable<Parameters<typeof localMediaJobs>[1]>;
      const cleanup = async () => {
        try {
          await store.dispose!();
          await source.dispose();
          await destroyPrivateArtifactCacheRoot(jobRoot);
        } finally { finished.resolve(); }
      };
      expect(artifactCacheRoots()).toContain(canonicalRoot);
      expect(await localMediaJobs(rt, after, cleanup).start({ ...address, id: w.requested.id })).toBe(true);
      await finished.promise;
      expect((await w.db.get<StudioReviewMediaState>(w.statePath))?.state).toBe("finished");
      expect(artifactCacheRoots()).not.toContain(canonicalRoot);
      expect(existsSync(jobRoot)).toBe(false);
      expect(await w.rt.media.store.stat(address, live.digest)).toMatchObject({ digest: live.digest });
    }
  });

  test("validates the job environment and arguments before opening cloud clients", () => {
    expect(readStudioMediaJobEnvironment(env)).toEqual({ project: env.STUDIO_GCP_PROJECT, database: env.STUDIO_FIRESTORE_DATABASE, bucket: env.STUDIO_MEDIA_BUCKET, inspectionUrl: env.STUDIO_INSPECTION_URL, runner: env.CLOUD_RUN_EXECUTION });
    for (const name of Object.keys(env)) expect(() => readStudioMediaJobEnvironment({ ...env, [name]: "" })).toThrow(name);
    expect(() => readStudioMediaJobEnvironment({ ...env, STUDIO_INSPECTION_URL: "https://user:pass@example.com/path" })).toThrow("STUDIO_INSPECTION_URL");
    const id = "rm_" + "a".repeat(40);
    expect(readStudioMediaJobArguments(["--account", address.accountId, "--production", address.productionId, "--record", id])).toEqual({ address, id });
    expect(() => readStudioMediaJobArguments(["--account", address.accountId, "--production", address.productionId, "--record", "../other"])).toThrow("Invalid media job arguments");
    expect(() => readStudioMediaJobArguments(["--record", id])).toThrow("Expected");
  });
});
