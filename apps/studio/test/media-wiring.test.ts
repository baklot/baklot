import { afterAll, afterEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StudioReviewSource } from "../../../packages/core/src/studio/review-media.ts";
import { MemoryGcsStorageDriver } from "../../../packages/core/src/gcs-driver.ts";
import { withArtifactScope } from "../../../packages/core/src/gcs-store.ts";
import { MemoryStateDatabase } from "../../../packages/pipeline/src/hosted/memory-state.ts";
import { hostedProductionPath, type Production } from "../../../packages/pipeline/src/hosted/production-state.ts";
import { createStudioMediaStore } from "../../../packages/pipeline/src/hosted/studio/media-store.ts";
import { requestStudioReviewMedia, runStudioReviewMedia, type StudioReviewRuntime, type StudioReviewMediaState } from "../../../packages/pipeline/src/hosted/studio/review-media.ts";
import { fixedAgentReadiness } from "../../../packages/pipeline/test/studio/fixtures/readiness-port.ts";
import { executeStudioMediaJob } from "../server/media-job.ts";
import { localMediaJobs } from "../server/media-jobs.ts";
import { writeStudioArtifact } from "../../../packages/pipeline/src/hosted/studio/artifact-store.ts";
import { openStudioIntentReview } from "../../../packages/pipeline/src/hosted/studio/controller.ts";
import { openStudioRound } from "../../../packages/pipeline/src/hosted/studio/rounds.ts";
import { studioRuntimeOf } from "../server/app.ts";
import type { StudioStageView } from "../../../packages/pipeline/src/hosted/studio/stage-view.ts";
import { makeReviewFixture } from "../proof/fixtures/review-media.ts";
import { openBrowserSession } from "../proof/browser.ts";
import { LISTED, createProduction, send, signIn, startChangeStack } from "./integration-change-support.ts";
import { fakeSpeech } from "./fake-speech.ts";
import { readDeployedConfig } from "../server/config.ts";
import { startDeployedStudio } from "../server/main.ts";
import { MASTER, deployedEnv } from "./deployed-env.ts";
import { testBundleDirectory } from "./bundle.ts";
import { closeServer, listenLoopback } from "./support.ts";

const address = { accountId: "acct_completion", productionId: "studio-example" };
const now = Date.UTC(2026, 10, 15, 12);
const dirs: string[] = [];
afterEach(async () => { for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }); });
const speech = await fakeSpeech();
afterAll(async () => { await speech.dispose(); });


async function world() {
  const dir = await mkdtemp(join(tmpdir(), "studio-media-wiring-")); dirs.push(dir);
  const db = new MemoryStateDatabase();
  const production: Production = { id: address.productionId, revision: 1, status: "active", state: { hostedAdmission: "studio-v1" }, updatedAtMs: now };
  await db.transaction(async (tx) => { tx.create(hostedProductionPath(address.accountId, address.productionId), production); });
  const store = createStudioMediaStore({ db, bucket: "media-wiring", driver: new MemoryGcsStorageDriver(), cacheDir: dir, probe: async () => ({ durationSeconds: 6 }) });
  const program = await store.put({ ...address, unitId: "fixture", operation: "fixture" }, Buffer.from("source"), "video/mp4");
  let beforeDerive: (() => Promise<void>) | undefined;
  const rt: StudioReviewRuntime = {
    db, clock: () => now, leaseMs: 30_000, maxClockSkewMs: 1000, isProven: () => false, agentReadiness: fixedAgentReadiness(), interpreter: null,
    media: {
      store, jobs: { async start() { return true; } }, async notify() { }, tool: {
        async derive(input) {
          await beforeDerive?.();
          const copy = await store.put(input.owner, Buffer.from("copy"), "video/mp4", input.guard);
          const windows = await Promise.all(input.windows.map(async (window, index) => {
            const media = await store.put(input.owner, Buffer.from(`window-${index}`), "video/mp4", input.guard);
            return { digest: media.digest, bytes: media.bytes, start: window.start, duration: window.duration };
          }));
          return { kind: "review-media", sourceDigest: input.program.digest, probe: { frames: 180, rate: 30, width: 320, height: 180, audio: false, durationSeconds: 6 }, sound: null, copy: { digest: copy.digest, bytes: copy.bytes, mediaType: "video/mp4", frames: 180, keyframeInterval: 15, bFrames: 0, moovFirst: true }, windows, preview: null, strip: null, tool: { name: "ffmpeg", version: "fixture" } };
        },
        async transcribe() { throw new Error("No audio to transcribe"); },
      }
    },
  };
  const fixture = JSON.parse(readFileSync(new URL("../../../contracts/studio/review-media/valid-source-cut.json", import.meta.url), "utf8")) as StudioReviewSource;
  const requested = await requestStudioReviewMedia(rt, address, { ...fixture, joins: null, programs: [{ key: "DEFAULT_MEDIA", digest: program.digest, mediaType: "video/mp4" }] }, null);
  const root = `${hostedProductionPath(address.accountId, address.productionId)}/reviewMedia/${requested.id}`;
  return { rt, db, requested, root, setHook(hook: (() => Promise<void>) | undefined) { beforeDerive = hook; } };
}

test("the winning stored copy wakes the production", async () => {
  const w = await world();
  const acts: unknown[] = [];
  expect(await executeStudioMediaJob(w.rt, address, w.requested.id, "winner", async (_rt, a, act) => { acts.push({ address: a, act }); })).toBe(0);
  expect(acts).toEqual([{ address, act: { kind: "media_ready", stageId: "animatic", version: 2 } }]);
});

test("duplicate execution cannot signal a finished copy twice", async () => {
  const w = await world(); const acts: unknown[] = [];
  const signal = async (_rt: unknown, _address: unknown, act: unknown) => { acts.push(act); };
  expect(await executeStudioMediaJob(w.rt, address, w.requested.id, "winner", signal)).toBe(0);
  expect(await executeStudioMediaJob(w.rt, address, w.requested.id, "replay", signal)).toBe(0);
  expect(acts).toEqual([{ kind: "media_ready", stageId: "animatic", version: 2 }]);
});

test("a finished copy without a signal is recovered once by concurrent replays", async () => {
  const w = await world();
  const finished = await runStudioReviewMedia(w.rt, address, w.requested.id, { runner: "original-winner" });
  expect(finished.state).toBe("finished");
  expect(await w.db.get(`${w.root}/signal/media-ready`)).toBeNull();
  const acts: unknown[] = [];
  const signal = async (_rt: unknown, _address: unknown, act: unknown) => { acts.push(act); };
  expect(await Promise.all([
    executeStudioMediaJob(w.rt, address, w.requested.id, "replay-one", signal),
    executeStudioMediaJob(w.rt, address, w.requested.id, "replay-two", signal),
  ])).toEqual([0, 0]);
  expect(acts).toEqual([{ kind: "media_ready", stageId: "animatic", version: 2 }]);
  expect(await w.db.get(`${w.root}/signal/media-ready`)).toEqual({
    schemaVersion: 1, runner: "original-winner", attempt: finished.attempt,
    generation: 1, timelineDigest: finished.outputs?.timeline.digest,
  });
  expect(await w.db.get(`${w.root}/state/current`)).toEqual(finished);
});

test("a lost lease never signals and its replacement signals once", async () => {
  const w = await world(); const acts: unknown[] = [];
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  w.setHook(async () => { entered.resolve(); await release.promise; });
  const signal = async (_rt: unknown, _address: unknown, act: unknown) => { acts.push(act); };
  const losing = executeStudioMediaJob(w.rt, address, w.requested.id, "loser", signal);
  await entered.promise;
  const previous = await w.db.get<StudioReviewMediaState>(`${w.root}/state/current`);
  if (!previous) throw new Error("missing claim");
  await w.db.transaction(async (tx) => { tx.set(`${w.root}/state/current`, { ...previous, leaseUntil: new Date(now - 1).toISOString() }); });
  w.setHook(undefined);
  expect(await executeStudioMediaJob(w.rt, address, w.requested.id, "winner", signal)).toBe(0);
  release.resolve();
  expect(await losing).toBe(0);
  expect(acts).toEqual([{ kind: "media_ready", stageId: "animatic", version: 2 }]);
});

test("media settings are all present or all absent", () => {
  const settings = { STUDIO_MEDIA_BUCKET: "studio-media-test", STUDIO_INSPECTION_URL: "https://inspection.example.com", STUDIO_MEDIA_JOB: "us-central1/studio-media" };
  expect(readDeployedConfig(deployedEnv()).media).toBeUndefined();
  const names = Object.keys(settings) as (keyof typeof settings)[];
  for (let mask = 1; mask < 7; mask++) {
    const partial = Object.fromEntries(names.filter((_, index) => (mask & (1 << index)) !== 0).map((name) => [name, settings[name]]));
    const missing = names.find((_, index) => (mask & (1 << index)) === 0)!;
    expect(() => readDeployedConfig(deployedEnv(partial))).toThrow(missing);
  }
  expect(readDeployedConfig(deployedEnv(settings)).media).toEqual({ bucket: settings.STUDIO_MEDIA_BUCKET, inspectionUrl: settings.STUDIO_INSPECTION_URL, region: "us-central1", job: "studio-media" });
});

test("deployed startup constructs media without fetching credentials or calling the network", async () => {
  const listener = createServer(); const port = await listenLoopback(listener); await closeServer(listener);
  let tokens = 0, calls = 0;
  const studio = await startDeployedStudio(deployedEnv({
    PORT: String(port), STUDIO_BUNDLE_DIR: await testBundleDirectory(),
    STUDIO_MEDIA_BUCKET: "studio-media-test", STUDIO_INSPECTION_URL: "https://inspection.example.com", STUDIO_MEDIA_JOB: "us-central1/studio-media"
  }), {
    openDatabase: () => new MemoryStateDatabase(), secrets: { async access(name) { if (name !== MASTER) throw new Error("unexpected secret"); return Buffer.alloc(32); } },
    mediaDriver: new MemoryGcsStorageDriver(), mediaToken: async () => { tokens++; return "fake-token"; }, vendorFetch: async () => { calls++; throw new Error("unexpected fetch"); },
  });
  try {
    expect(studio.deps.media?.tool).toBeNull();
    expect(tokens).toBe(0); expect(calls).toBe(0);
  } finally { await studio.close(); }
});

test("the stage requests a copy on opening, reuses its job on reload, then serves it", async () => {
  const dir = await mkdtemp(join(tmpdir(), "studio-media-e2e-")); dirs.push(dir);
  const fixture = await makeReviewFixture(dir);
  const db = new MemoryStateDatabase();
  const stack = await startChangeStack({ accounts: [LISTED], db, inspectionSpawn: speech.spawn });
  const browser = await openBrowserSession();
  const release = Promise.withResolvers<void>();
  try {
    const session = await signIn(stack, LISTED);
    const productionId = await createProduction(stack, session, "media-wiring");
    const target = { accountId: session.accountId, productionId };
    const media = stack.deps.media;
    if (!media || !media.tool) throw new Error("local media runtime missing");
    const store = media.store;
    const start = media.jobs.start.bind(media.jobs);
    let starts = 0;
    Object.defineProperty(media.jobs, "start", {
      value: async (target: Parameters<typeof start>[0]) => {
        starts++;
        return start(target);
      }
    });
    // Fixture writes need the same bounded artifact scope as a request.
    const file = await withArtifactScope({ untilMs: Date.now() + 60_000 }, () => store.put({ ...target, unitId: "fixture", operation: "animatic" }, fixture.versions[0].bytes, "video/mp4"));
    await writeStudioArtifact(db, { ...target, artifactId: "animatic", type: "animatic", baseRevision: null, content: null, digest: file.digest, author: { kind: "person", accountId: session.accountId }, origin: "human_edit", summary: "Made." });
    const base = `/api/studio/productions/${productionId}/stages/animatic`;
    const initial = await send(stack, "GET", base, session);
    expect(initial.status).toBe(200);
    const view = JSON.parse(initial.body) as StudioStageView;
    expect(view.made.kind).toBe("player");
    if (view.made.kind !== "player") throw new Error("animatic player missing");
    expect(view.made.player.state).toBe("missing");
    expect(view.made.player.line).toBe("Preparing this for review.");
    const entered = Promise.withResolvers<string>();
    const settled = Promise.withResolvers<void>();
    const transact = db.transaction.bind(db);
    const reviewPrefix = `${hostedProductionPath(target.accountId, target.productionId)}/reviewMedia/`;
    let root = "", paused = false;
    db.transaction = async (body) => {
      const claim: { path: string | null } = { path: null };
      const result = await transact(async (tx) => body({
        get: (path) => tx.get(path),
        create: (path, value) => tx.create(path, value),
        delete: (path) => tx.delete(path),
        set(path, value) {
          if (!paused && path.startsWith(reviewPrefix) && /^rm_[a-f0-9]{40}\/state\/current$/.test(path.slice(reviewPrefix.length)) &&
            value !== null && typeof value === "object" && "state" in value && value.state === "running") claim.path = path;
          tx.set(path, value);
        },
      }));
      // Pause only after the winning claim has committed, not inside the database transaction.
      if (claim.path && !paused) {
        paused = true;
        root = claim.path.slice(0, -"/state/current".length);
        entered.resolve(root);
        await release.promise;
      }
      if (root && ["finished", "failed"].includes((await db.get<StudioReviewMediaState>(`${root}/state/current`))?.state ?? "")) settled.resolve();
      return result;
    };
    const waitFor = async <T>(promise: Promise<T>, label: string, timeoutMs: number): Promise<T> => {
      const timeout = Promise.withResolvers<never>();
      // This real integration runs a browser and a worker, so a wall-clock timeout bounds a broken barrier.
      const timer = setTimeout(() => timeout.reject(new Error(`${label} timed out; root=${root || "(unclaimed)"}`)), timeoutMs);
      try {
        return await Promise.race([promise, timeout.promise]);
      } catch (error) {
        const state = root ? await db.get<StudioReviewMediaState>(`${root}/state/current`) : null;
        throw new Error(`${label} failed; state=${JSON.stringify(state)}; starts=${starts}`, { cause: error });
      } finally {
        clearTimeout(timer);
      }
    };
    await browser.context.addCookies([{ name: "baklot-studio", value: session.cookie.slice("baklot-studio=".length), url: stack.origin }]);
    const browserErrors: string[] = [];
    browser.page.on("pageerror", (error) => browserErrors.push(error.message));
    const firstRequest = browser.page.waitForResponse((response) => new URL(response.url()).pathname === `${base}/review-media` && response.request().method() === "POST", { timeout: 15_000 });
    await browser.page.goto(`${stack.origin}/studio/${productionId}/animatic`, { waitUntil: "domcontentloaded" });
    const requested = await firstRequest.catch(async (error: unknown) => { throw new Error(`No review request at ${browser.page.url()}: ${await browser.page.locator("body").innerText()}; browser errors: ${browserErrors.join("; ")}`, { cause: error }); });
    expect(requested.status()).toBe(200);
    const payload: { ids: string[] } = await requested.json();
    const claimedRoot = await waitFor(entered.promise, "Review claim", 15_000);
    const record = payload.ids[0]!;
    expect(claimedRoot).toBe(`${reviewPrefix}${record}`);
    const preparing: StudioStageView = JSON.parse((await send(stack, "GET", base, session)).body);
    if (preparing.made.kind !== "player") throw new Error("preparing player missing");
    expect(preparing.made.player.state).toBe("preparing");
    expect(await browser.page.locator(".made-player").innerText()).toContain("Preparing this for review.");
    const secondRequest = browser.page.waitForResponse((response) => new URL(response.url()).pathname === `${base}/review-media` && response.request().method() === "POST");
    await browser.page.reload({ waitUntil: "domcontentloaded" });
    expect((await secondRequest).status()).toBe(200);
    expect(starts).toBe(1);
    release.resolve();
    if (!["finished", "failed"].includes((await db.get<StudioReviewMediaState>(`${root}/state/current`))?.state ?? "")) await waitFor(settled.promise, "Review completion", 60_000);
    const status = await send(stack, "GET", `${base}/review-media/${record}`, session);
    const statusBody: { state: string } = JSON.parse(status.body);
    expect(statusBody.state).toBe("finished");
    const ready: StudioStageView = JSON.parse((await send(stack, "GET", base, session)).body);
    if (ready.made.kind !== "player") throw new Error("ready player missing");
    expect(ready.made.player.state).toBe("ready");
    await browser.page.locator(".made-player .player").waitFor({ state: "visible" });
    expect(ready.made.player.timelines).toHaveLength(1);
    const timeline = ready.made.player.timelines[0]!;
    const otio = await send(stack, "GET", timeline.otio.url, session);
    expect(otio.status).toBe(200);
    const timelineBody: { OTIO_SCHEMA: string } = JSON.parse(otio.body);
    expect(timelineBody.OTIO_SCHEMA).toBe("Timeline.1");
    const copy = Object.values(timeline.media).find((ref) => ref.kind === "video");
    if (!copy) throw new Error("review copy missing");
    const bytes = await store.readRange(target, copy.digest, { start: 0, end: 15 });
    const response = Promise.withResolvers<{ status: number; bytes: Buffer }>();
    const request = httpRequest({ host: "127.0.0.1", port: stack.port, path: copy.url, headers: { cookie: session.cookie, range: "bytes=0-15" } }, (incoming) => {
      const chunks: Buffer[] = [];
      incoming.on("data", (chunk: Buffer) => chunks.push(chunk));
      incoming.on("end", () => response.resolve({ status: incoming.statusCode ?? 0, bytes: Buffer.concat(chunks) }));
      incoming.on("error", response.reject);
    });
    request.on("error", response.reject);
    request.end();
    const range = await response.promise;
    expect(range.status).toBe(206);
    expect(range.bytes).toEqual(Buffer.from(bytes!));
  } finally { release.resolve(); await browser.close(); await stack.close(); }
}, 120_000);

test("the local launcher signals after the durable fence is recorded", async () => {
  const w = await world();
  const done = Promise.withResolvers<void>();
  const events: unknown[] = [];
  const jobs = localMediaJobs(w.rt, async (_rt, _address, act) => {
    expect(await w.db.get(`${w.root}/signal/media-ready`)).not.toBeNull();
    events.push(act);
    done.resolve();
  });
  expect(await jobs.start({ ...address, id: w.requested.id })).toBe(true);
  await done.promise;
  expect(events).toEqual([{ kind: "media_ready", stageId: "animatic", version: 2 }]);
});

test("an after-act failure leaves a finished copy and replay cannot emit again", async () => {
  const w = await world();
  let calls = 0;
  const original = console.error;
  console.error = () => { };
  try {
    const failing = async () => { calls++; throw new Error("dispatch refused"); };
    expect(await executeStudioMediaJob(w.rt, address, w.requested.id, "winner", failing)).toBe(0);
    expect((await w.db.get<StudioReviewMediaState>(`${w.root}/state/current`))?.state).toBe("finished");
    expect(await executeStudioMediaJob(w.rt, address, w.requested.id, "replay", failing)).toBe(0);
    expect(calls).toBe(1);
    expect(await w.db.get(`${w.root}/signal/media-ready`)).not.toBeNull();
  } finally { console.error = original; }
});

test("opening a review mails the invited approver and never the owner", async () => {
  const stack = await startChangeStack({ accounts: [LISTED], inspectionSpawn: speech.spawn });
  try {
    const session = await signIn(stack, LISTED);
    const productionId = await createProduction(stack, session, "review-mail");
    const invited = await send(stack, "POST", `/api/studio/productions/${productionId}/invitations`, {
      ...session, json: { email: "approver@example.test", role: "approver" },
    });
    expect(invited.status).toBe(200);
    const before = stack.resend.messages().length;
    const rt = studioRuntimeOf(stack.deps);
    await openStudioRound(rt, { accountId: session.accountId, productionId }, {
      stageId: "storyboard", humanStage: "board", subject: { kind: "production" }, opensAtCall: false,
      open: (db, address, input, options) => openStudioIntentReview(db, address, "board", input, options),
    });
    const sent = stack.resend.messages().slice(before);
    expect(sent.map((mail) => mail.to)).toEqual(["approver@example.test"]);
    expect(sent[0]?.subject).toBe("Storyboard of Summer card is ready for your call");
    expect(sent[0]?.text).toContain(`/studio/${productionId}/storyboard`);
  } finally { await stack.close(); }
});

test("a failed copy never emits media_ready", async () => {
  const w = await world();
  const failure = { ...w.rt, media: { ...w.rt.media, tool: null } };
  const events: unknown[] = [];
  expect(await executeStudioMediaJob(failure, address, w.requested.id, "failure", async (_rt, _address, act) => { events.push(act); })).toBe(1);
  expect((await w.db.get<StudioReviewMediaState>(`${w.root}/state/current`))?.state).toBe("failed");
  expect(events).toEqual([]);
  expect(await w.db.get(`${w.root}/signal/media-ready`)).toBeNull();
});
