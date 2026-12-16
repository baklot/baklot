import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { OtioTimeline } from "../../../packages/assembly/src/otio/schema.ts";
import type { StateTransaction } from "../../../packages/pipeline/src/hosted/production-state.ts";

const JOURNEY_TIMEOUT_MS = 300_000;

// The pack link is process-global. Run the variant in a child so the suite's registry cannot see it.
if (process.env["BAKLOT_CUT_RECHECK_STACK_CHILD"] !== "1") {
  test("the resumed cut can be checked again through the served Studio", async () => {
    const child = Bun.spawn({
      cmd: [process.execPath, "test", "--preload", resolve(import.meta.dir, "cut-recheck-stack-preload.ts"), fileURLToPath(import.meta.url)],
      cwd: resolve(import.meta.dir, "../../.."),
      env: { ...process.env, BAKLOT_CUT_RECHECK_STACK_CHILD: "1" }, stdout: "pipe", stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    if (code !== 0) throw new Error(`cut recheck browser child exited ${code}\n${stdout}\n${stderr}`);
    const summaries = stdout.split("\n").filter((line) => line.startsWith("BROWSER "));
    if (!summaries.some((line) => line.startsWith("BROWSER REQUESTS "))) throw new Error("the browser child did not report its request windows");
    for (const summary of summaries) console.log(summary);
    const renderErrors = stderr.split("\n").filter((line) => line.includes('"event":"editorial_render_not_finished"'));
    if (renderErrors.length > 0) console.log(`BROWSER LOCAL RENDER LOG ${JSON.stringify(renderErrors)}`);
  }, JOURNEY_TIMEOUT_MS + 60_000);
} else {
  // These imports must follow the child-only pack-link preload, before the engine loads its registry.
  const { seedRecheckableCut } = await import("../../../packages/pipeline/test/studio/fixtures/cut-recheck.ts");
  const { ensureStudioIndexEntry, ensureStudioTitle } = await import("../../../packages/pipeline/src/hosted/studio/commission.ts");
  const { readStudioProductionView } = await import("../../../packages/pipeline/src/hosted/studio/controller.ts");
  const { CUT_UNIT, studioDigest, studioHeadPath, studioProductionScope } = await import("../../../packages/pipeline/src/hosted/studio/contract.ts");
  const { stateScopePath } = await import("../../../packages/pipeline/src/hosted/state-values.ts");
  const { studioPresencePath, studioLiveHeadPath, readStudioLiveHead } = await import("../../../packages/pipeline/src/hosted/studio/live-feed.ts");
  const { validateStudioLiveHead } = await import("../../../packages/core/src/studio/live.ts");
  const { studioChangeSendReadinessPath } = await import("../../../packages/pipeline/src/hosted/studio/change-send-index.ts");
  const { TEST_READINESS } = await import("../proof/archive-readiness-fixture.ts");
  const { enqueueStudioGateAction, finishStudioGateAction } = await import("../../../packages/pipeline/src/hosted/studio/controller.ts");
  const { movedPins } = await import("../../../packages/pipeline/test/studio/fixtures/moved-pins.ts");
  const { fixtureCheckRun } = await import("../../../packages/pipeline/test/studio/fixtures/check-run.ts");
  const { seedCheckCalls } = await import("../../../packages/pipeline/test/studio/fixtures/synthetic-production.ts");
  const { readStudioCutRecheck } = await import("../../../packages/pipeline/src/hosted/studio/editorial/cut-recheck.ts");
  const { ProductionRepository } = await import("../../../packages/pipeline/src/hosted/production-state.ts");
  const { studioReviewMediaId } = await import("../../../packages/core/src/studio/review-media.ts");
  const { withArtifactScope } = await import("../../../packages/core/src/gcs-store.ts");
  const { hostedActionPath, hostedProductionPath } = await import("../../../packages/pipeline/src/hosted/production-state.ts");
  const { readStudioArtifact } = await import("../../../packages/pipeline/src/hosted/studio/artifact-store.ts");
  const { editorialReviewSource } = await import("../../../packages/pipeline/src/hosted/studio/stages/cut.ts");
  const { buildStudioReviewTimeline } = await import("../../../packages/pipeline/src/hosted/studio/review-timeline.ts");
  const { serializeOtio } = await import("../../../packages/assembly/src/otio/convert.ts");
  const { ArchiveResumeObserver } = await import("../proof/archive-resume-observer.ts");
  const { openBrowserSession } = await import("../proof/browser.ts");
  const { startStudioLocalStack } = await import("../server/local-stack.ts");
  const { testBundleDirectory } = await import("./bundle.ts");
  const { send, signIn } = await import("./integration-change-support.ts");

  class ObservedDatabase extends ArchiveResumeObserver {
    readonly allWrites: string[] = [];
    override async transaction<T>(body: (tx: StateTransaction) => Promise<T>): Promise<T> {
      const paths: string[] = [];
      const result = await super.transaction((tx) => body({
        get: tx.get.bind(tx),
        ...(tx.queryOutstandingActions === undefined ? {} : { queryOutstandingActions: tx.queryOutstandingActions.bind(tx) }),
        create: (path, value) => { paths.push(path); tx.create(path, value); },
        set: (path, value) => { paths.push(path); tx.set(path, value); },
        delete: (path) => { paths.push(path); tx.delete(path); },
      }));
      this.allWrites.push(...paths);
      return result;
    }
  }

  test("an owner navigates and runs one free cut check while members cannot", async () => {
    const started = performance.now();
    const cpu = process.cpuUsage();
    const checkpoint = (name: string) => {
      const { user, system } = process.cpuUsage(cpu);
      console.log(`BROWSER PHASE ${name} elapsed=${Math.round(performance.now() - started)}ms cpu=${Math.round((user + system) / 1000)}ms`);
    };
    const ownerEmail = "cut-owner@example.test";
    const memberEmail = "cut-member@example.test";
    const outsiderEmail = "cut-outsider@example.test";
    const db = new ObservedDatabase();
    let phase: "setup" | "pre-resume" | "tested" = "setup";
    const rendersStarted: { phase: string; renderId: string; outcome: Promise<string> }[] = [];
    const stack = await startStudioLocalStack({ db, accounts: [ownerEmail, outsiderEmail], bundleDir: await testBundleDirectory(), sweeper: false,
      testOnlySimulatedHoldWriterCutover: async () => true,
      testOnlyEditorialJobObserver: (target, completion) => {
        rendersStarted.push({ phase, renderId: target.renderId, outcome: completion.then(() => "finished", () => "failed") });
      },
    });
    const browser = await openBrowserSession();
    try {
      checkpoint("ready");
      const owner = await signIn(stack, ownerEmail);
      const outsider = await signIn(stack, outsiderEmail);
      const seeded = await seedRecheckableCut(db, { ownerAccountId: owner.accountId, hold: "none", prior: false });
      const { address } = seeded;
      checkpoint("seeded");
      // F3 normally confirms a check named "fixture". This isolated proof confirms the three actual edit checks.
      const instrumentId = "edit-validity-buildtimeline";
      const fixtureInstrument = seeded.releaseA.instruments[instrumentId];
      const manifestDigest = fixtureInstrument?.controls.document;
      if (fixtureInstrument === undefined || manifestDigest === undefined) throw new Error("fixture edit controls are absent");
      const checks = ["builds", "handles", "placed"];
      const runId = "fixture-cut-recheck-document";
      const controlRun = fixtureCheckRun(instrumentId, "document", manifestDigest, runId, checks, null);
      const runDigest = controlRun.head.runDigest;
      const recordDigest = studioDigest({ schema: "studio-check-confirmation-v1", instrument: instrumentId, medium: "document", manifestDigest, runId, runDigest, checks, judge: null });
      const callId = `check-call-${studioDigest({ instrument: instrumentId, medium: "document", manifestDigest })}`;
      const call = { format: "studio-check-call-v1", callId, call: "accept", instrument: instrumentId, medium: "document", manifestDigest,
        runId, runDigest, checks, judge: null, recordDigest, actor: { kind: "person", accountId: owner.accountId },
        credentialId: "fixture", challengeId: "fixture", at: "2026-11-16T00:00:00.000Z" };
      await seedCheckCalls(db, [
        { path: `studioChecks/${instrumentId}~document/calls/${Buffer.from(callId).toString("base64url")}`, value: call },
        ...controlRun.withCall(callId),
      ]);
      const releaseA = { ...seeded.releaseA, instruments: { ...seeded.releaseA.instruments, [instrumentId]: {
        ...fixtureInstrument, armed: { ...fixtureInstrument.armed, document: { confirmation: { callId, recordDigest }, checks, judge: null } },
      } } };
      const releaseB = movedPins(releaseA, "cut", ["cut_lock"], "release-b");
      const initialRuntime = stack.composition().runtime;
      const earlier = await enqueueStudioGateAction(db, address, { unit: CUT_UNIT, gate: "cut_lock", authority: "instrument", cost: "free" }, { release: releaseA, clock: stack.deps.clock.now, maxClockSkewMs: initialRuntime.maxClockSkewMs });
      const earlierLease = await new ProductionRepository(db, address.accountId, { clock: stack.deps.clock.now, maxClockSkewMs: initialRuntime.maxClockSkewMs })
        .claim(address.productionId, earlier.action.id, earlier.production.revision, "proof-prior", randomUUID(), initialRuntime.leaseMs, null);
      if (earlierLease === null) throw new Error("the earlier check was not claimed");
      await finishStudioGateAction(db, address, { lease: earlierLease, expectedRevision: earlier.production.revision, outcome: {
        result: "pass", evidenceId: earlier.action.id, instrumentAvailable: true, detail: "fixture prior pass",
      } }, { clock: stack.deps.clock.now, maxClockSkewMs: initialRuntime.maxClockSkewMs });
      const priorEvidenceId = earlier.action.id;
      await ensureStudioTitle(db, address, "Cut recheck fixture");
      await ensureStudioIndexEntry(db, address.accountId, address.productionId, new Date().toISOString());
      await db.transaction(async (tx) => tx.set(studioChangeSendReadinessPath(address), TEST_READINESS));
      const decision = await readStudioArtifact(db, { ...address, artifactId: "edit-decision" });
      if (decision === null) throw new Error("the fixture has no edit decision");
      const media = stack.deps.media;
      if (media === undefined) throw new Error("the local media store is unavailable");
      // Seed finished copies as screening.test.ts does. Their source names the cut program; the proxy uses a local fixture clip.
      const fixtureClip = await readFile(resolve(import.meta.dir, "../../../packages/bridge/render-worker/fixtures/canary.mp4"));
      for (const stageId of ["cut", "cut-review"] as const) {
        const version = decision.revision.revision;
        const source = await editorialReviewSource(stack.composition().runtime, address, version, stageId);
        if (source === null || source.rate === null || source.frames === null) throw new Error(`no current ${stageId} review source`);
        const sourceBytes = Buffer.from(JSON.stringify(source));
        const owner = { ...address, unitId: `review-fixture/${stageId}`, operation: "seed-copy" };
        const store = (bytes: Uint8Array, mediaType: string) => withArtifactScope({ untilMs: Date.now() + 60_000 }, () => media.store.put(owner, bytes, mediaType));
        const sourceFile = await store(sourceBytes, "application/json");
        const program = source.programs[0];
        if (!program || !("digest" in program)) throw new Error("the cut has no program");
        const copyFile = await store(fixtureClip, "video/mp4");
        const proxy = { key: "DEFAULT_MEDIA" as const, digest: copyFile.digest, mediaType: copyFile.mediaType, bytes: copyFile.bytes, frames: source.frames, width: 320, height: 180, audio: false, keyframeInterval: 15, bFrames: 0 as const, moovFirst: true };
        const timeline = buildStudioReviewTimeline({ source, sourceDigest: sourceFile.digest, frames: source.frames, rate: source.rate, proxies: [proxy], windows: [] });
        const timelineFile = await store(Buffer.from(serializeOtio(timeline as unknown as OtioTimeline)), "application/json");
        const id = studioReviewMediaId("review-h264-v1", sourceFile.digest);
        const root = hostedProductionPath(address.accountId, address.productionId);
        const now = new Date().toISOString();
        await db.transaction(async (tx) => {
          tx.set(`${root}/reviewMediaIndex/${stageId}/versions/${String(version).padStart(20, "0")}`, { schemaVersion: 1, id });
          tx.set(`${root}/reviewMedia/${id}`, { schemaVersion: 1, id, productionId: address.productionId, stageId, version, sourceDigest: sourceFile.digest, profile: "review-h264-v1", requestedAt: now, requestedBy: null });
          tx.set(`${root}/reviewMedia/${id}/state/current`, {
            schemaVersion: 1, state: "finished", attempt: 1, runner: null, leaseUntil: null, updatedAt: now, failure: null,
            outputs: { rate: source.rate, frames: source.frames, timeline: { digest: timelineFile.digest, bytes: timelineFile.bytes }, proxies: [proxy], windows: [], tool: { name: "ffmpeg", version: "fixture" }, preview: null, strip: null } });
        });
      }
      const base = `/api/studio/productions/${encodeURIComponent(address.productionId)}`;
      const shell = `/studio/${encodeURIComponent(address.productionId)}`;
      const invited = await send(stack, "POST", `${base}/invitations`, { ...owner, json: { email: memberEmail, role: "delegate" } });
      expect(invited.status).toBe(200);
      const member = await signIn(stack, memberEmail);
      const readView = async (stage: string, cookie: string) => {
        const response = await send(stack, "GET", `${base}/stages/${stage}`, { cookie });
        expect(response.status).toBe(200);
        return JSON.parse(response.body) as { viewDigest: string; recheck?: { state: string; digest: string } };
      };
      phase = "pre-resume";
      stack.setRelease(releaseA);
      expect((await readView("continuity", owner.cookie)).recheck).toBeUndefined();
      stack.setRelease(releaseB);
      const initialView = await readView("continuity", owner.cookie);
      expect(initialView.recheck).toBeUndefined();
      const beforeResume = await send(stack, "POST", `${base}/stages/continuity/recheck-cut`, { ...owner, json: { viewDigest: initialView.viewDigest, recheckDigest: "unavailable" } });
      expect(beforeResume.status).toBe(409);
      expect(JSON.parse(beforeResume.body)).toMatchObject({ error: "not_offered", reason: "not_resumed" });
      expect(rendersStarted.filter((item) => item.phase === "pre-resume")).toEqual([]);
      phase = "setup";
      // Drain the fixture's existing continuation roots under release A, before introducing the tool update.
      const restoreRelease = stack.setRelease(releaseA);
      const { studioWorkRuntime } = await import("../server/runtime.ts");
      const { nudgeStudioWork } = await import("../../../packages/pipeline/src/hosted/studio/work-index.ts");
      const { readStudioContinuationState } = await import("../../../packages/pipeline/src/hosted/studio/follow-on.ts");
      const worker = studioWorkRuntime(stack.deps, { ...stack.composition().runtime, release: releaseA }, { log: () => {} });
      let remaining = await readStudioContinuationState(db, address);
      for (let attempt = 0; remaining.deliverable > 0 && attempt < 5; attempt++) {
        await nudgeStudioWork(worker, address, { budgetMs: 10_000 });
        remaining = await readStudioContinuationState(db, address);
        checkpoint(`drain-${attempt + 1}`);
      }
      if (remaining.deliverable !== 0) throw new Error(`fixture continuation did not drain: ${JSON.stringify(remaining)}`);
      const setupRenderOutcomes = await Promise.all(rendersStarted.map(async ({ phase, renderId, outcome }) => ({ phase, renderId, outcome: await outcome })));
      console.log(`BROWSER SETUP continuation renders=${JSON.stringify(setupRenderOutcomes)}`);
      checkpoint("setup");
      phase = "tested";
      restoreRelease();
      for (const act of ["pause", "archive", "restore"] as const) {
        const reply = await send(stack, "POST", `${base}/${act}`, { ...owner, json: {} });
        if (reply.status !== 200) throw new Error(`${act}: ${reply.status} ${reply.body}`);
      }
      const pausedView = await readView("continuity", owner.cookie);
      expect(pausedView.recheck).toBeUndefined();
      const paused = await send(stack, "POST", `${base}/stages/continuity/recheck-cut`, { ...owner, json: { viewDigest: pausedView.viewDigest, recheckDigest: "unavailable" } });
      expect(paused.status).toBe(409);
      expect(JSON.parse(paused.body)).toMatchObject({ error: "production_paused", links: [{ path: `${shell}/resume` }] });
      const resumeRead = await send(stack, "GET", `${base}/resume`, { cookie: owner.cookie });
      if (resumeRead.status !== 200) throw new Error(`resume read: ${resumeRead.status} ${resumeRead.body}`);
      const resume = JSON.parse(resumeRead.body) as { holdId: string; previewDigest: string; refusal: unknown };
      expect(resume.refusal).toBeNull();
      const resumed = await send(stack, "POST", `${base}/resume`, { ...owner, json: { holdId: resume.holdId, previewDigest: resume.previewDigest } });
      if (resumed.status !== 200) throw new Error(`resume: ${resumed.status} ${resumed.body}`);
      expect(JSON.parse(resumed.body)).toMatchObject({ productionId: address.productionId, changed: true });
      checkpoint("resumed");
      const a = await readStudioProductionView(db, address, releaseA);
      const before = await readStudioProductionView(db, address, releaseB);
      const binding = (view: typeof before) => view.evaluation?.units.find((entry) => entry.unit.id === "cut")?.instrumentBindings.cut_lock?.free;
      expect(binding(a)).toBeDefined();
      expect(binding(before)).toBeDefined();
      expect(studioDigest(binding(a))).not.toBe(studioDigest(binding(before)));
      const prior = (before.run?.evidence ?? []).filter((item) => item.unitId === "cut" && item.gate === "cut_lock" && item.authority === "instrument" && item.cost === "free");
      expect(prior.some((item) => item.evidenceId === priorEvidenceId)).toBe(true);
      const ownerView = await readView("continuity", owner.cookie);
      expect(ownerView.recheck?.state).toBe("offered");
      expect((await readView("cut-review", owner.cookie)).recheck?.state).toBe("offered");
      const memberView = await readView("continuity", member.cookie);
      expect(memberView.recheck).toBeUndefined();
      const body = { viewDigest: ownerView.viewDigest, recheckDigest: ownerView.recheck!.digest };
      for (const person of [member, outsider]) {
        const denied = await send(stack, "POST", `${base}/stages/continuity/recheck-cut`, { ...person, json: body });
        expect(denied.status).toBe(404);
        expect(JSON.parse(denied.body)).toEqual({ error: "not_found" });
      }

      const runtime = { ...stack.composition().runtime, release: releaseB };
      const offer = await readStudioCutRecheck(runtime, address);
      if (offer.state !== "offered") throw new Error(`expected offered, got ${JSON.stringify(offer)}`);
      const pending = await enqueueStudioGateAction(db, address, { unit: CUT_UNIT, gate: "cut_lock", authority: "instrument", cost: "free" }, { release: releaseB, clock: stack.deps.clock.now, maxClockSkewMs: runtime.maxClockSkewMs, expectedEpoch: offer.epoch });
      const repository = new ProductionRepository(db, address.accountId, { clock: stack.deps.clock.now, maxClockSkewMs: runtime.maxClockSkewMs });
      const lease = await repository.claim(address.productionId, pending.action.id, pending.production.revision, "proof-foreign", randomUUID(), runtime.leaseMs, offer.epoch);
      if (lease === null) throw new Error("fixture lease was not claimed");
      const busyView = await readView("continuity", owner.cookie);
      expect(busyView.recheck?.state).toBe("busy");
      const beforeBusy = db.allWrites.length;
      const busy = await send(stack, "POST", `${base}/stages/continuity/recheck-cut`, { ...owner, json: { viewDigest: busyView.viewDigest, recheckDigest: busyView.recheck!.digest } });
      expect(busy.status).toBe(409);
      expect(JSON.parse(busy.body)).toMatchObject({ error: "busy" });
      expect(db.allWrites.slice(beforeBusy)).toEqual([]);
      checkpoint("busy");

      const page = browser.page;
      const errors: string[] = [];
      const writes: string[] = [];
      const renders: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      browser.context.on("request", (request) => {
        const url = new URL(request.url());
        if (request.method() !== "GET" && request.method() !== "HEAD") writes.push(`${request.method()} ${url.pathname}`);
        if (url.pathname.endsWith("/render")) renders.push(`${request.method()} ${url.pathname}`);
      });
      const setCookie = (cookie: string) => browser.context.addCookies([{ name: "baklot-studio", value: cookie.split("=")[1]!, url: stack.origin }]);
      await setCookie(member.cookie);
      const controlMark = db.allWrites.length;
      const presence = page.waitForResponse((response) => new URL(response.url()).pathname === `${base}/presence` && response.request().method() === "POST");
      await page.goto(`${stack.origin}${shell}/continuity`, { waitUntil: "load" });
      await page.waitForSelector('main[data-screen="continuity"][data-ready="true"]');
      expect((await presence).status()).toBe(200);
      expect(db.allWrites.slice(controlMark)).toContain(studioPresencePath(address));
      expect(await page.locator('[data-action="recheck-cut"]').count()).toBe(0);

      await setCookie(owner.cookie);
      await page.goto(`${stack.origin}${shell}/continuity`, { waitUntil: "load" });
      await page.waitForSelector('main[data-screen="continuity"][data-ready="true"]');
      expect(await page.locator('[data-recheck="busy"]').innerText()).toContain("Other work on this production must finish before the cut can be checked again.");
      expect(await page.locator('[data-action="recheck-cut"]').count()).toBe(0);
      expect(db.allWrites.slice(controlMark).filter((path) => path !== studioPresencePath(address))).toEqual([]);
      await repository.release(address.productionId, pending.production.revision, lease);
      const queued = await readStudioCutRecheck(runtime, address);
      expect(queued).toMatchObject({ state: "offered", pendingActionId: pending.action.id });
      const navigationMark = db.allWrites.length;
      await page.reload({ waitUntil: "load" });
      await page.waitForSelector('main[data-screen="continuity"][data-ready="true"]');
      expect(await page.locator('[data-recheck="offered"] [data-action="recheck-cut"]').isVisible()).toBe(true);
      await page.locator(`#rail a[href="${shell}/cut-review"]`).click();
      await page.waitForSelector('main[data-screen="cut-review"][data-ready="true"]');
      expect(await page.locator('[data-recheck="offered"] [data-action="recheck-cut"]').isVisible()).toBe(true);
      await page.locator(`#rail a[href="${shell}/continuity"]`).click();
      await page.waitForSelector('main[data-screen="continuity"][data-ready="true"]');
      const second = await browser.context.newPage();
      second.on("pageerror", (error) => errors.push(error.message));
      await second.goto(`${stack.origin}${shell}/continuity`, { waitUntil: "load" });
      await second.waitForSelector('main[data-screen="continuity"][data-ready="true"]');
      expect(await second.locator('[data-recheck="offered"] [data-action="recheck-cut"]').isVisible()).toBe(true);
      checkpoint("navigation");
      const beforeClick = [...writes];
      expect(beforeClick.length).toBeGreaterThan(0);
      expect(beforeClick.every((write) => write === `POST ${base}/presence`)).toBe(true);
      expect(db.allWrites.slice(navigationMark).filter((path) => path !== studioPresencePath(address))).toEqual([]);
      expect(renders).toEqual([]);
      const actionPath = hostedActionPath(address.accountId, pending.action.id);
      const productionPath = hostedProductionPath(address.accountId, address.productionId);
      const scope = stateScopePath(studioProductionScope(address.accountId, address.productionId));
      const livePath = studioLiveHeadPath(address);
      const liveBefore = await readStudioLiveHead(db, address);
      const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const permitted = (path: string) => path === actionPath || path === productionPath
        || path === studioHeadPath(address.accountId, address.productionId) || path === studioPresencePath(address) || path === livePath
        || new RegExp(`^${escape(scope)}/history/\\d{20}$`).test(path)
        || new RegExp(`^${escape(scope)}/historyEventIds/[0-9a-f]{64}$`).test(path)
        || new RegExp(`^${escape(scope)}/stateValues/studio-run-[0-9a-f]{64}(?:/pages/\\d{12})?$`).test(path);
      for (const bad of [`${productionPath}/agentWork/example`, `${productionPath}/stageCalls/continuity`,
        `${productionPath}/archiveActs/resume-00000000-0000-4000-8000-000000000000`, `${productionPath}/studioWork/resumeHold`,
        studioLiveHeadPath({ ...address, productionId: "another-production" })]) {
        expect(permitted(bad)).toBe(false);
      }
      const mark = db.allWrites.length;
      const vendor = stack.vendor.served();
      const barrier = db.pauseAfterCommit((entries) => entries.some((entry) => entry.path === actionPath
        && typeof entry.value === "object" && entry.value !== null && Reflect.get(entry.value, "status") === "running"));
      const firstResponse = page.waitForResponse((response) => new URL(response.url()).pathname === `${base}/stages/continuity/recheck-cut` && response.request().method() === "POST");
      await page.locator('[data-action="recheck-cut"]').click();
      await barrier.reached;
      let responses: Awaited<typeof firstResponse>[];
      try {
        const otherResponse = second.waitForResponse((response) => new URL(response.url()).pathname === `${base}/stages/continuity/recheck-cut` && response.request().method() === "POST");
        await second.locator('[data-action="recheck-cut"]').click();
        const other = await otherResponse;
        expect(other.status()).toBe(409);
        expect(["busy", "not_offered"]).toContain((await other.json() as { error: string }).error);
        barrier.release();
        responses = [await firstResponse, other];
      } finally {
        barrier.release();
      }
      const success = responses.find((response) => response.status() === 200);
      expect(responses.map((response) => response.status()).sort()).toEqual([200, 409]);
      if (success === undefined) throw new Error("the owner race produced no success");
      const answer = await success.json() as { actionId: string; result: string };
      expect(answer).toMatchObject({ actionId: pending.action.id, result: "pass" });
      checkpoint("rechecked");
      await page.waitForSelector('[data-action="recheck-cut"]', { state: "detached" });
      const after = await readStudioProductionView(db, address, releaseB);
      const evidence = (after.run?.evidence ?? []).filter((item) => item.unitId === "cut" && item.gate === "cut_lock" && item.authority === "instrument" && item.cost === "free");
      expect(evidence).toHaveLength(prior.length + 1);
      expect(evidence.find((item) => item.evidenceId === answer.actionId)).toMatchObject({ result: "pass", instrumentAvailable: true, binding: binding(before) });
      expect((await readView("continuity", owner.cookie)).recheck).toBeUndefined();
      expect((await readView("cut-review", owner.cookie)).recheck).toBeUndefined();
      await second.reload({ waitUntil: "load" });
      await second.waitForSelector('main[data-screen="continuity"][data-ready="true"]');
      expect(await second.locator('[data-action="recheck-cut"]').count()).toBe(0);
      const continuityRows = await page.locator(".stage-evidence").innerText();
      if (await page.locator(".finding").filter({ hasText: "Footage to spare" }).locator('[data-status="passed"]').count() === 0) {
        throw new Error(`continuity has no passed Footage to spare row: ${continuityRows}; view=${JSON.stringify(await readView("continuity", owner.cookie))}`);
      }
      await second.locator(`#rail a[href="${shell}/cut-review"]`).click();
      await second.waitForSelector('main[data-screen="cut-review"][data-ready="true"]');
      expect(await second.locator(".finding").filter({ hasText: "Builds" }).locator('[data-status="passed"]').count()).toBeGreaterThan(0);
      expect(await second.locator(".finding").filter({ hasText: "Every shot accepted" }).locator('[data-status="passed"]').count()).toBeGreaterThan(0);
      const afterClick = writes.slice(beforeClick.length);
      expect(afterClick.filter((write) => write === `POST ${base}/stages/continuity/recheck-cut`)).toHaveLength(2);
      expect(afterClick.every((write) => write === `POST ${base}/stages/continuity/recheck-cut` || write === `POST ${base}/presence`)).toBe(true);
      console.log(`BROWSER REQUESTS before=${JSON.stringify(beforeClick)} after=${JSON.stringify(afterClick)}`);
      expect(renders).toEqual([]);
      expect(stack.vendor.served()).toBe(vendor);
      expect(stack.vendor.refused()).toBe(0);
      const nextContinuity = await readView("continuity", owner.cookie) as { call?: { kind: string } };
      const nextReview = await readView("cut-review", owner.cookie) as { call?: { kind: string } };
      console.log(`BROWSER NEXT continuity=${JSON.stringify(nextContinuity.call)} cutReview=${JSON.stringify(nextReview.call)}`);
      const changes = db.allWrites.slice(mark);
      expect(changes.filter((path) => !permitted(path))).toEqual([]);
      const liveAfter = validateStudioLiveHead(await db.get(livePath));
      if (!liveAfter.valid) throw new Error(`invalid notification head: ${JSON.stringify(liveAfter.failures)}`);
      const liveEvents = liveAfter.value.events.filter((event) => event.seq > liveBefore.seq);
      expect(changes.filter((path) => path === livePath).length).toBeGreaterThan(0);
      expect(liveAfter.value.seq).toBeGreaterThan(liveBefore.seq);
      expect(liveEvents.length).toBeGreaterThan(0);
      expect(liveEvents.every((event) => event.kinds.length === 1 && event.kinds[0] === "work")).toBe(true);
      console.log(`BROWSER NOTIFICATIONS writes=${changes.filter((path) => path === livePath).length} events=${JSON.stringify(liveEvents)}`);
      checkpoint("review");
      const actionWrites = changes.filter((path) => path.startsWith(actionPath.slice(0, actionPath.lastIndexOf("/") + 1)));
      expect(actionWrites.length).toBeGreaterThan(0);
      expect(actionWrites.every((path) => path === actionPath)).toBe(true);
      expect(await db.get(actionPath)).toMatchObject({ id: pending.action.id, productionId: address.productionId, status: "succeeded", paid: false });
      if (nextContinuity.call?.kind === "decide") {
        expect(await page.locator('[data-action="accept"]').isEnabled()).toBe(true);
        const accepted = page.waitForResponse((response) => new URL(response.url()).pathname === `${base}/stages/continuity/calls` && response.request().method() === "POST");
        await page.locator('[data-action="accept"]').click();
        expect((await accepted).status()).toBe(200);
        checkpoint("accepted");
        await page.waitForSelector('.stage-call a[data-primary]');
        checkpoint("next-link");
        const completed = await readView("continuity", owner.cookie) as { call?: { kind: string } };
        const next = await readView("cut-review", owner.cookie) as { call?: { kind: string } };
        expect(completed.call?.kind).toBe("made");
        expect(next.call?.kind).toBe("decide");
        console.log("BROWSER DECISION continuity accepted; cut-review decide");
      } else {
        expect(nextReview.call?.kind).toBe("decide");
        console.log("BROWSER DECISION cut-review decide directly");
      }
      expect(rendersStarted.filter((item) => item.phase === "tested")).toEqual([]);
      expect(errors).toEqual([]);
      expect(browser.nonLoopbackRequests()).toEqual([]);
      checkpoint("done");
    } finally {
      await browser.close();
      await stack.close();
    }
  }, JOURNEY_TIMEOUT_MS);
}
