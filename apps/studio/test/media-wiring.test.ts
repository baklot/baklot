import { afterAll, afterEach, expect, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IsolatedMediaClient } from "../../../packages/bridge/src/isolated-media.ts";
import type { ListeningRoughRequest } from "../../../packages/bridge/src/inspection/listening-rough-types.ts";
import type { StudioReviewSource } from "../../../packages/core/src/studio/review-media.ts";
import { MemoryGcsStorageDriver } from "../../../packages/core/src/gcs-driver.ts";
import { withArtifactScope } from "../../../packages/core/src/gcs-store.ts";
import { MemoryStateDatabase } from "../../../packages/pipeline/src/hosted/memory-state.ts";
import { hostedProductionPath, type Production } from "../../../packages/pipeline/src/hosted/production-state.ts";
import { createStudioMediaStore } from "../../../packages/pipeline/src/hosted/studio/media-store.ts";
import { readStudioActJournal } from "../../../packages/pipeline/src/hosted/studio/act-journal-store.ts";
import type { StudioMediaLaunch } from "../../../packages/pipeline/src/hosted/studio/media-ports.ts";
import type { StateDatabase } from "../../../packages/pipeline/src/hosted/production-state.ts";
import type { StudioRuntime } from "../../../packages/pipeline/src/hosted/studio/contract.ts";
import { requestStudioReviewMedia, runStudioReviewMedia, type StudioReviewRuntime, type StudioReviewMediaState } from "../../../packages/pipeline/src/hosted/studio/review-media.ts";
import { fixedAgentReadiness } from "../../../packages/pipeline/test/studio/fixtures/readiness-port.ts";
import { executeStudioMediaJob } from "../server/media-job.ts";
import { localMediaJobs } from "../server/media-jobs.ts";
import { writeStudioArtifact } from "../../../packages/pipeline/src/hosted/studio/artifact-store.ts";
import { openStudioIntentReview } from "../../../packages/pipeline/src/hosted/studio/controller.ts";
import { openStudioRound, type StudioRoundStage } from "../../../packages/pipeline/src/hosted/studio/rounds.ts";
import { deliverReviewNotices, hasPendingReviewNotices, reviewNoticeKey, reviewNoticeSenderOf, ReviewNoticeRefused, studioReviewNoticePath, studioReviewNoticePendingPath, type ReviewNoticeRecord } from "../../../packages/pipeline/src/hosted/studio/review-notices.ts";
import { localStudioMediaRuntime, studioReviewNoticeSender } from "../server/media-runtime.ts";
import type { StudioServerDeps } from "../server/deps.ts";
import { clearStudioOpenWork, nudgeStudioWork, readStudioOpenWork, sweepStudioWork } from "../../../packages/pipeline/src/hosted/studio/work-index.ts";
import { studioRuntimeOf } from "../server/app.ts";
import { studioWorkRuntime } from "../server/runtime.ts";
import type { StudioStageView } from "../../../packages/pipeline/src/hosted/studio/stage-view.ts";
import { makeReviewFixture } from "../proof/fixtures/review-media.ts";
import { openBrowserSession } from "../proof/browser.ts";
import { LISTED, createProduction, send, signIn, startChangeStack, type Session } from "./integration-change-support.ts";
import type { StudioLocalStack } from "../server/local-stack.ts";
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


async function world(start?: (rt: StudioReviewRuntime, target: StudioMediaLaunch) => Promise<boolean>) {
  const dir = await mkdtemp(join(tmpdir(), "studio-media-wiring-")); dirs.push(dir);
  const db = new MemoryStateDatabase();
  const production: Production = { id: address.productionId, revision: 1, status: "active", state: { hostedAdmission: "studio-v1" }, updatedAtMs: now };
  await db.transaction(async (tx) => { tx.create(hostedProductionPath(address.accountId, address.productionId), production); });
  const store = createStudioMediaStore({
    db, bucket: "media-wiring", driver: new MemoryGcsStorageDriver(), cacheDir: dir, clock: () => now,
    probe: async (_source, _type, boundary) => {
      if (boundary) { await boundary.authorize(); boundary.signal().throwIfAborted(); await boundary.complete?.(); }
      return { durationSeconds: 6 };
    },
  });
  const program = await store.put({ ...address, unitId: "fixture", operation: "fixture" }, Buffer.from("source"), "video/mp4");
  let beforeDerive: (() => Promise<void>) | undefined;
  let launch: StudioMediaLaunch | undefined;
  const rt: StudioReviewRuntime = {
    db, clock: () => now, leaseMs: 30_000, maxClockSkewMs: 1000, isProven: () => false, agentReadiness: fixedAgentReadiness(), interpreter: null,
    media: {
      store, jobs: { async start(target) { launch = target; return start ? start(rt, target) : true; } }, async notify() { }, tool: {
        async derive(input) {
          const complete = input.send.complete;
          if (complete === undefined) throw new Error("review send completion missing");
          await input.send.authorize();
          const signal = input.send.signal();
          try {
            await beforeDerive?.();
            signal.throwIfAborted();
            const copy = await store.put(input.owner, Buffer.from("copy"), "video/mp4", input.guard, input.send);
            const windows = await Promise.all(input.windows.map(async (window, index) => {
              const media = await store.put(input.owner, Buffer.from(`window-${index}`), "video/mp4", input.guard, input.send);
              return { digest: media.digest, bytes: media.bytes, start: window.start, duration: window.duration };
            }));
            return { kind: "review-media", sourceDigest: input.program.digest, probe: { frames: 180, rate: 30, width: 320, height: 180, audio: false, durationSeconds: 6 }, sound: null, copy: { digest: copy.digest, bytes: copy.bytes, mediaType: "video/mp4", frames: 180, keyframeInterval: 15, bFrames: 0, moovFirst: true }, windows, preview: null, strip: null, tool: { name: "ffmpeg", version: "fixture" } };
          } finally {
            await complete.call(input.send);
          }
        },
        async transcribe() { throw new Error("No audio to transcribe"); },
      }
    },
  };
  const fixture = JSON.parse(readFileSync(new URL("../../../contracts/studio/review-media/valid-source-cut.json", import.meta.url), "utf8")) as StudioReviewSource;
  const requested = await requestStudioReviewMedia(rt, address, { ...fixture, joins: null, programs: [{ key: "DEFAULT_MEDIA", digest: program.digest, mediaType: "video/mp4" }] }, null);
  const root = `${hostedProductionPath(address.accountId, address.productionId)}/reviewMedia/${requested.id}`;
  return { rt, db, requested, root, launch: launch!, setHook(hook: (() => Promise<void>) | undefined) { beforeDerive = hook; } };
}

test("the winning stored copy journals its continuation", async () => {
  const w = await world();
  expect(await executeStudioMediaJob(w.rt, address, w.requested.id, "winner")).toBe(0);
  const journal = await readStudioActJournal(w.db, address);
  expect(Object.values(journal!.entries).map((entry) => entry.act)).toEqual([{ kind: "media_ready", stageId: "animatic", version: 2 }]);
});

test("duplicate execution preserves the finished copy's original journal token", async () => {
  const w = await world();
  expect(await executeStudioMediaJob(w.rt, address, w.requested.id, "winner")).toBe(0);
  const journal = await readStudioActJournal(w.db, address);
  expect(await executeStudioMediaJob(w.rt, address, w.requested.id, "replay")).toBe(0);
  expect(await readStudioActJournal(w.db, address)).toEqual(journal);
});

test("concurrent replays preserve the continuation installed with the finished copy", async () => {
  const w = await world();
  const finished = await runStudioReviewMedia(w.rt, address, w.requested.id, { runner: "original-winner" });
  expect(finished.state).toBe("finished");
  const journal = await readStudioActJournal(w.db, address);
  expect(Object.values(journal!.entries).map((entry) => entry.act)).toEqual([{ kind: "media_ready", stageId: "animatic", version: 2 }]);
  expect(await Promise.all([
    executeStudioMediaJob(w.rt, address, w.requested.id, "replay-one"),
    executeStudioMediaJob(w.rt, address, w.requested.id, "replay-two"),
  ])).toEqual([0, 0]);
  expect(await readStudioActJournal(w.db, address)).toEqual(journal);
  expect(await w.db.get(`${w.root}/signal/media-ready`)).toBeNull();
  expect(await w.db.get(`${w.root}/state/current`)).toEqual(finished);
});

test("a lost lease never journals and its replacement journals once", async () => {
  const w = await world();
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  w.setHook(async () => { entered.resolve(); await release.promise; });
  const losing = executeStudioMediaJob(w.rt, address, w.requested.id, "loser");
  await entered.promise;
  const previous = await w.db.get<StudioReviewMediaState>(`${w.root}/state/current`);
  if (!previous) throw new Error("missing claim");
  await w.db.transaction(async (tx) => { tx.set(`${w.root}/state/current`, { ...previous, leaseUntil: new Date(now - 1).toISOString() }); });
  w.setHook(undefined);
  expect(await executeStudioMediaJob(w.rt, address, w.requested.id, "winner")).toBe(0);
  release.resolve();
  expect(await losing).toBe(0);
  expect(Object.values((await readStudioActJournal(w.db, address))!.entries).map((entry) => entry.act)).toEqual([{ kind: "media_ready", stageId: "animatic", version: 2 }]);
});

test("media settings are all present or all absent", () => {
  const settings = { STUDIO_MEDIA_BUCKET: "studio-media-test", STUDIO_INSPECTION_URL: "https://inspection.example.com", STUDIO_MEDIA_JOB: "us-central1/studio-media", STUDIO_DELIVERY_JOB: "us-central1/studio-delivery" };
  expect(readDeployedConfig(deployedEnv()).media).toBeUndefined();
  const names = Object.keys(settings) as (keyof typeof settings)[];
  for (let mask = 1; mask < 15; mask++) {
    const partial = Object.fromEntries(names.filter((_, index) => (mask & (1 << index)) !== 0).map((name) => [name, settings[name]]));
    const missing = names.find((_, index) => (mask & (1 << index)) === 0)!;
    expect(() => readDeployedConfig(deployedEnv(partial))).toThrow(missing);
  }
  expect(readDeployedConfig(deployedEnv(settings)).media).toEqual({ bucket: settings.STUDIO_MEDIA_BUCKET, inspectionUrl: settings.STUDIO_INSPECTION_URL, region: "us-central1", job: "studio-media", delivery: { region: "us-central1", job: "studio-delivery" } });
});

test("deployed startup wires listening rough to the isolated inspection client without calling the network", async () => {
  const listener = createServer(); const port = await listenLoopback(listener); await closeServer(listener);
  let tokens = 0, calls = 0;
  const studio = await startDeployedStudio(deployedEnv({
    PORT: String(port), STUDIO_BUNDLE_DIR: await testBundleDirectory(),
    STUDIO_MEDIA_BUCKET: "studio-media-test", STUDIO_INSPECTION_URL: "https://inspection.example.com", STUDIO_MEDIA_JOB: "us-central1/studio-media", STUDIO_DELIVERY_JOB: "us-central1/studio-delivery"
  }), {
    openDatabase: () => new MemoryStateDatabase(), secrets: { async access(name) { if (name !== MASTER) throw new Error("unexpected secret"); return Buffer.alloc(32); } },
    mediaDriver: new MemoryGcsStorageDriver(), mediaToken: async () => { tokens++; return "fake-token"; }, vendorFetch: async () => { calls++; throw new Error("unexpected fetch"); },
  });
  try {
    const tool = studio.deps.media?.tool;
    expect(typeof tool?.listeningRough).toBe("function");
    if (!tool?.listeningRough) throw new Error("Deployed listening renderer missing");
    const request = {} as ListeningRoughRequest;
    const send = { authorize: async () => {}, signal: () => new AbortController().signal };
    const refusal = new Error("inspection dispatch observed");
    const dispatch = spyOn(IsolatedMediaClient.prototype, "listeningRough").mockRejectedValue(refusal);
    try {
      await expect(tool.listeningRough({
        owner: { ...address, unitId: "animatic", operation: "wiring-test" }, request, guard: async () => {}, send,
      })).rejects.toBe(refusal);
      expect(dispatch).toHaveBeenCalledTimes(1);
      expect(dispatch.mock.calls[0]?.[0]).toBe(request);
      expect(dispatch.mock.calls[0]?.[2]).toBe(send);
    } finally { dispatch.mockRestore(); }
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
    await writeStudioArtifact(db, { lineage: { from: "human_input" }, ...target, artifactId: "animatic", type: "animatic", baseRevision: null, content: null, digest: file.digest, author: { kind: "person", accountId: session.accountId }, origin: "human_edit", summary: "Made." });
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

test("the local launcher installs the durable continuation before it exits", async () => {
  const done = Promise.withResolvers<void>();
  const w = await world((rt, target) => localMediaJobs(rt, async () => { done.resolve(); }).start(target));
  expect(w.requested.started).toBe(true);
  await done.promise;
  expect((await w.db.get<StudioReviewMediaState>(`${w.root}/state/current`))?.state).toBe("finished");
  expect(Object.values((await readStudioActJournal(w.db, address))!.entries).map((entry) => entry.act)).toEqual([{ kind: "media_ready", stageId: "animatic", version: 2 }]);
  expect(await w.db.get(`${w.root}/signal/media-ready`)).toBeNull();
});

/** The runtime of a process that opened the review and died before it sent: its media port carries no review-mail sender. */
function diedAfterCommit(rt: StudioRuntime): StudioRuntime {
  if (rt.media === undefined) throw new Error("the studio runtime has no media port");
  const { store, tool, jobs, notify, measure } = rt.media;
  return { ...rt, media: measure === undefined ? { store, tool, jobs, notify } : { store, tool, jobs, notify, measure } };
}

/** The principal a mail went to, read from the version's notice record, so a test names no address. */
async function noticeRecipients(db: StateDatabase, target: { readonly accountId: string; readonly productionId: string }, version: number): Promise<readonly string[]> {
  const record = await db.get<ReviewNoticeRecord>(studioReviewNoticePath(target, version));
  return (record?.recipients ?? []).map((entry) => entry.accountId);
}

async function inviteApprover(stack: StudioLocalStack, session: Session, name: string): Promise<string> {
  const productionId = await createProduction(stack, session, name);
  const invited = await send(stack, "POST", `/api/studio/productions/${productionId}/invitations`, {
    ...session, json: { email: "approver@example.test", role: "approver" },
  });
  expect(invited.status).toBe(200);
  return productionId;
}

const boardRound = {
  stageId: "storyboard", humanStage: "board", subject: { kind: "production" }, opensAtCall: false,
  open: (db, address, input, options) => openStudioIntentReview(db, address, "board", input, options),
} satisfies StudioRoundStage;

test("opening a review mails the invited approver and never the owner, once, with its idempotency key", async () => {
  const stack = await startChangeStack({ accounts: [LISTED], inspectionSpawn: speech.spawn });
  try {
    const session = await signIn(stack, LISTED);
    const productionId = await inviteApprover(stack, session, "review-mail");
    const before = stack.resend.messages().length;
    const requestsBefore = stack.resend.requests().length;
    const target = { accountId: session.accountId, productionId };
    const rt = studioRuntimeOf(stack.deps);
    await openStudioRound(rt, target, boardRound);
    const sent = stack.resend.messages().slice(before);
    expect(sent.map((mail) => mail.to)).toEqual(["approver@example.test"]);
    expect(sent[0]?.subject).toBe("Storyboard of Summer card is ready for your call");
    expect(sent[0]?.text).toContain(`/studio/${productionId}/storyboard`);
    const [accountId] = await noticeRecipients(stack.deps.db, target, 1);
    const requests = stack.resend.requests().slice(requestsBefore);
    expect(requests.map((request) => request.headers["idempotency-key"])).toEqual([`${productionId}:v1:${accountId}`]);
    // Delivered again by the retry path: nothing more goes out.
    await nudgeStudioWork(studioWorkRuntime(stack.deps, rt, { log: () => undefined }), target, { budgetMs: 10_000 });
    expect(stack.resend.messages().slice(before)).toHaveLength(1);
  } finally { await stack.close(); }
});

/** The runtime a deliverer uses, and the work-sweep runtime of the same process. */
function deliveryOf(stack: StudioLocalStack) {
  const rt = studioRuntimeOf(stack.deps);
  return { rt, sweep: studioWorkRuntime(stack.deps, rt, { log: () => undefined }) };
}

test("a crash between the version's commit and the send leaves the mail to the scheduled sweep, which finds it by discovery and sends exactly one", async () => {
  const stack = await startChangeStack({ accounts: [LISTED], inspectionSpawn: speech.spawn });
  try {
    const session = await signIn(stack, LISTED);
    const productionId = await inviteApprover(stack, session, "review-mail-crash");
    const before = stack.resend.messages().length;
    const requestsBefore = stack.resend.requests().length;
    const target = { accountId: session.accountId, productionId };
    const { rt, sweep } = deliveryOf(stack);
    // The process that opened the review died after the commit: the port it ran with carries no sender, so nothing is sent.
    await openStudioRound(diedAfterCommit(rt), target, boardRound);
    expect(stack.resend.messages().slice(before)).toEqual([]);
    // The owed mail keeps the production in the sweep's discovery: it cannot be cleared while an entry is unsent.
    const discovered = async () => (await readStudioOpenWork(stack.deps.db)).some((entry) => entry.accountId === target.accountId && entry.productionId === productionId);
    expect(await discovered()).toBe(true);
    expect(await clearStudioOpenWork(stack.deps.db, target)).toBe(false);
    // Only the scheduled sweep delivers here, finding the production by the index alone: nothing nudged it.
    await sweepStudioWork(sweep, { budgetMs: 30_000 });
    await sweepStudioWork(sweep, { budgetMs: 30_000 });
    expect(stack.resend.messages().slice(before).map((mail) => mail.to)).toEqual(["approver@example.test"]);
    const [accountId] = await noticeRecipients(stack.deps.db, target, 1);
    expect(stack.resend.requests().slice(requestsBefore).map((request) => request.headers["idempotency-key"])).toEqual([`${productionId}:v1:${accountId}`]);
    // Sent: nothing is owed, so the notice no longer keeps the production in discovery.
    expect(await hasPendingReviewNotices(stack.deps.db, target)).toBe(false);
  } finally { await stack.close(); }
});

test("a deliverer that holds the first request in flight keeps the sweep and the inline deliverer from sending a second", async () => {
  const stack = await startChangeStack({ accounts: [LISTED], inspectionSpawn: speech.spawn });
  try {
    const session = await signIn(stack, LISTED);
    const productionId = await inviteApprover(stack, session, "review-mail-race");
    const before = stack.resend.messages().length;
    const requestsBefore = stack.resend.requests().length;
    const target = { accountId: session.accountId, productionId };
    const { rt, sweep } = deliveryOf(stack);
    await openStudioRound(diedAfterCommit(rt), target, boardRound);
    // The first deliverer's request reaches the provider and waits there.
    const reached = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const gated: StudioServerDeps = { ...stack.deps, vendorFetch: async (input, init) => { reached.resolve(); await gate.promise; return stack.deps.vendorFetch(input, init); } };
    const first = deliverReviewNotices(rt, target, studioReviewNoticeSender(gated)!, { only: 1 });
    await reached.promise;
    // The sweep and the inline deliverer now reach the same entry while that request is in flight: they find it taken.
    await nudgeStudioWork(sweep, target, { budgetMs: 10_000 });
    await deliverReviewNotices(rt, target, reviewNoticeSenderOf(rt)!, { only: 1 });
    expect(stack.resend.requests().slice(requestsBefore)).toEqual([]);
    gate.resolve();
    await first;
    expect(stack.resend.messages().slice(before).map((mail) => mail.to)).toEqual(["approver@example.test"]);
    const [accountId] = await noticeRecipients(stack.deps.db, target, 1);
    expect(stack.resend.requests().slice(requestsBefore).map((request) => request.headers["idempotency-key"])).toEqual([`${productionId}:v1:${accountId}`]);
  } finally { await stack.close(); }
});

test("a request Resend accepted whose answer was lost is retried under the same key, and the provider's replay sends nothing", async () => {
  const stack = await startChangeStack({ accounts: [LISTED], inspectionSpawn: speech.spawn });
  try {
    const session = await signIn(stack, LISTED);
    const productionId = await inviteApprover(stack, session, "review-mail-lost-answer");
    const before = stack.resend.messages().length;
    const requestsBefore = stack.resend.requests().length;
    const target = { accountId: session.accountId, productionId };
    const { rt } = deliveryOf(stack);
    await openStudioRound(diedAfterCommit(rt), target, boardRound);
    // Resend accepts the mail and the connection drops before the answer arrives: the mark is never written.
    const losing: StudioServerDeps = { ...stack.deps, vendorFetch: async (input, init) => { await stack.deps.vendorFetch(input, init); throw new TypeError("connection reset"); } };
    await deliverReviewNotices({ ...rt, log: () => undefined }, target, studioReviewNoticeSender(losing)!, { only: 1 });
    expect(stack.resend.messages().slice(before)).toHaveLength(1);
    const lost = (await stack.deps.db.get<ReviewNoticeRecord>(studioReviewNoticePath(target, 1)))!.recipients[0]!;
    expect(lost).toMatchObject({ sentAtMs: null, attempts: 1, uncertain: true });
    // Its retry, inside the key's 24 hours, carries the same key: the provider answers with the first result.
    const later = lost.dueAtMs + 1;
    await deliverReviewNotices({ ...rt, clock: () => later }, target, reviewNoticeSenderOf(rt)!, { only: 1 });
    expect(stack.resend.messages().slice(before)).toHaveLength(1);
    const keys = stack.resend.requests().slice(requestsBefore).map((request) => request.headers["idempotency-key"]);
    expect(keys).toHaveLength(2);
    expect(new Set(keys).size).toBe(1);
    expect((await stack.deps.db.get<ReviewNoticeRecord>(studioReviewNoticePath(target, 1)))!.recipients[0]).toMatchObject({ sentAtMs: later, attempts: 2, uncertain: false });
  } finally { await stack.close(); }
});

test("a clock that crosses the start cutoff while the sender prepares its envelope sends no request", async () => {
  const stack = await startChangeStack({ accounts: [LISTED], inspectionSpawn: speech.spawn });
  try {
    const session = await signIn(stack, LISTED);
    const productionId = await inviteApprover(stack, session, "review-mail-late-envelope");
    const requestsBefore = stack.resend.requests().length;
    const target = { accountId: session.accountId, productionId };
    const { rt } = deliveryOf(stack);
    await openStudioRound(diedAfterCommit(rt), target, boardRound);
    const time = { ms: stack.deps.clock.now() };
    // The sender's reads of the accounts take five seconds of the clock: the cutoff (three seconds ahead) passes while it prepares.
    const slow: StudioServerDeps = { ...stack.deps, db: {
      get: async (path) => { if (path.startsWith("studioAccounts/")) time.ms += 5_000; return stack.deps.db.get(path); },
      transaction: (body) => stack.deps.db.transaction(body),
      listActions: (...args) => stack.deps.db.listActions(...args),
    } };
    await deliverReviewNotices({ ...rt, clock: () => time.ms, log: () => undefined }, target, studioReviewNoticeSender(slow)!, { only: 1, startBy: time.ms + 3_000 });
    expect(stack.resend.requests().slice(requestsBefore)).toEqual([]);
    // Nothing went on the wire: the count is given back, and the notice is still owed.
    const entry = (await stack.deps.db.get<ReviewNoticeRecord>(studioReviewNoticePath(target, 1)))!.recipients[0]!;
    expect(entry).toMatchObject({ sentAtMs: null });
    expect(entry.attempts).toBeUndefined();
    expect(entry.uncertain).toBeUndefined();
  } finally { await stack.close(); }
});

test("a process with no mail credentials installs no sender, and the notices it leaves are sent by a process that has them", async () => {
  const stack = await startChangeStack({ accounts: [LISTED], inspectionSpawn: speech.spawn });
  try {
    const session = await signIn(stack, LISTED);
    const productionId = await inviteApprover(stack, session, "review-mail-mailless");
    const before = stack.resend.messages().length;
    const target = { accountId: session.accountId, productionId };
    const { rt, sweep } = deliveryOf(stack);
    const bare: StudioServerDeps = { ...stack.deps };
    delete (bare as { mail?: unknown }).mail;
    expect(studioReviewNoticeSender(bare)).toBeNull();
    const port = localStudioMediaRuntime(bare);
    try {
      expect(reviewNoticeSenderOf({ media: port })).toBeNull();
      // The port's compatibility `notify` does nothing there.
      const version = await openStudioRound({ ...rt, media: port }, target, boardRound);
      await port.notify({ address: target, stageId: "storyboard", version });
    } finally { await port.store.dispose?.(); }
    expect(stack.resend.messages().slice(before)).toEqual([]);
    const owed = (await stack.deps.db.get<ReviewNoticeRecord>(studioReviewNoticePath(target, 1)))!.recipients[0]!;
    expect(owed).toMatchObject({ sentAtMs: null, failures: 0 });
    expect(owed.skippedAtMs).toBeUndefined();
    expect(await stack.deps.db.get(studioReviewNoticePendingPath(target))).not.toBeNull();
    // A process with mail then sends it.
    await sweepStudioWork(sweep, { budgetMs: 30_000 });
    expect(stack.resend.messages().slice(before).map((mail) => mail.to)).toEqual(["approver@example.test"]);
  } finally { await stack.close(); }
});

test("the review mail sender reads Resend's answers: a replay is sent, and each refusal says whether the mail may have gone, without an address or a key", async () => {
  const stack = await startChangeStack({ accounts: [LISTED], inspectionSpawn: speech.spawn });
  try {
    const session = await signIn(stack, LISTED);
    const productionId = await inviteApprover(stack, session, "review-mail-refusals");
    const target = { accountId: session.accountId, productionId };
    const rt = studioRuntimeOf(stack.deps);
    const version = await openStudioRound(diedAfterCommit(rt), target, boardRound);
    const [accountId] = await noticeRecipients(stack.deps.db, target, version.version);
    const key = reviewNoticeKey(target, version.version, accountId!);
    const answering = (status: number, name: string): StudioServerDeps => ({
      ...stack.deps, vendorFetch: async () => Response.json({ name, message: name }, { status }),
    });
    const ask = (deps: StudioServerDeps) => studioReviewNoticeSender(deps)!({ address: target, stageId: "storyboard", version, accountId: accountId!, key, signal: AbortSignal.timeout(5_000), canStart: () => true });
    // Resend already accepted this key on a request with other content: the mail went, so nothing is owed.
    expect(await ask(answering(409, "invalid_idempotent_request"))).toBe("sent");
    const cases: readonly (readonly [number, string, "refused" | "retry" | "unknown"])[] = [
      [422, "validation_error", "refused"], [429, "rate_limit_exceeded", "retry"],
      [409, "concurrent_idempotent_requests", "unknown"], [500, "internal_server_error", "unknown"],
    ];
    for (const [status, name, answer] of cases) {
      const error = await ask(answering(status, name)).then(() => null, (thrown: unknown) => thrown);
      expect(error).toBeInstanceOf(ReviewNoticeRefused);
      expect(error).toMatchObject({ reason: name, answer });
      expect(String(error)).not.toContain("approver@example.test");
      expect(String(error)).not.toContain(key);
    }
    // No answer at all (a dropped connection) leaves the outcome unknown.
    const dropped: StudioServerDeps = { ...stack.deps, vendorFetch: async () => { throw new TypeError("connection reset"); } };
    expect(await ask(dropped).then(() => null, (thrown: unknown) => thrown)).toMatchObject({ answer: "unknown" });
  } finally { await stack.close(); }
});

test("a failed copy never emits media_ready", async () => {
  const w = await world();
  const failure = { ...w.rt, media: { ...w.rt.media, tool: null } };
  expect(await executeStudioMediaJob(failure, address, w.requested.id, "failure")).toBe(1);
  expect((await w.db.get<StudioReviewMediaState>(`${w.root}/state/current`))?.state).toBe("failed");
  expect(await readStudioActJournal(w.db, address)).toBeNull();
  expect(await w.db.get(`${w.root}/signal/media-ready`)).toBeNull();
});
