import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { OtioTimeline } from "../../../packages/assembly/src/otio/schema.ts";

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
    const summary = stdout.split("\n").find((line) => line.startsWith("BROWSER REQUESTS "));
    if (summary === undefined) throw new Error("the browser child did not report its request windows");
    console.log(summary);
  }, 120_000);
} else {
  // These imports must follow the child-only pack-link preload, before the engine loads its registry.
  const { seedRecheckableCut } = await import("../../../packages/pipeline/test/studio/fixtures/cut-recheck.ts");
  const { ensureStudioIndexEntry, ensureStudioTitle } = await import("../../../packages/pipeline/src/hosted/studio/commission.ts");
  const { readStudioProductionView } = await import("../../../packages/pipeline/src/hosted/studio/controller.ts");
  const { studioDigest } = await import("../../../packages/pipeline/src/hosted/studio/contract.ts");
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

  test("an owner navigates and runs one free cut check while members cannot", async () => {
    const ownerEmail = "cut-owner@example.test";
    const memberEmail = "cut-member@example.test";
    const outsiderEmail = "cut-outsider@example.test";
    const db = new ArchiveResumeObserver();
    const stack = await startStudioLocalStack({ db, accounts: [ownerEmail, outsiderEmail], bundleDir: await testBundleDirectory(), sweeper: false });
    const browser = await openBrowserSession();
    try {
      const owner = await signIn(stack, ownerEmail);
      const outsider = await signIn(stack, outsiderEmail);
      const seeded = await seedRecheckableCut(db, { ownerAccountId: owner.accountId, hold: "resumed", prior: true });
      const { address, releaseA, releaseB, priorEvidenceId } = seeded;
      await ensureStudioTitle(db, address, "Cut recheck fixture");
      await ensureStudioIndexEntry(db, address.accountId, address.productionId, new Date().toISOString());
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
      stack.setRelease(releaseA);
      expect((await readView("continuity", owner.cookie)).recheck).toBeUndefined();
      stack.setRelease(releaseB);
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

      const page = browser.page;
      const errors: string[] = [];
      const writes: string[] = [];
      const renders: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      page.on("request", (request) => {
        const url = new URL(request.url());
        if (request.method() !== "GET" && request.method() !== "HEAD") writes.push(`${request.method()} ${url.pathname}`);
        if (url.pathname.endsWith("/render")) renders.push(`${request.method()} ${url.pathname}`);
      });
      const setCookie = (cookie: string) => browser.context.addCookies([{ name: "baklot-studio", value: cookie.split("=")[1]!, url: stack.origin }]);
      await setCookie(member.cookie);
      await page.goto(`${stack.origin}${shell}/continuity`, { waitUntil: "load" });
      await page.waitForSelector('main[data-screen="continuity"][data-ready="true"]');
      expect(await page.locator('[data-action="recheck-cut"]').count()).toBe(0);

      await setCookie(owner.cookie);
      await page.goto(`${stack.origin}${shell}/continuity`, { waitUntil: "load" });
      await page.waitForSelector('main[data-screen="continuity"][data-ready="true"]');
      expect(await page.locator('[data-recheck="offered"] [data-action="recheck-cut"]').isVisible()).toBe(true);
      await page.locator(`#rail a[href="${shell}/cut-review"]`).click();
      await page.waitForSelector('main[data-screen="cut-review"][data-ready="true"]');
      expect(await page.locator('[data-recheck="offered"] [data-action="recheck-cut"]').isVisible()).toBe(true);
      await page.locator(`#rail a[href="${shell}/continuity"]`).click();
      await page.waitForSelector('main[data-screen="continuity"][data-ready="true"]');
      const beforeClick = [...writes];
      expect(beforeClick.length).toBeGreaterThan(0);
      expect(beforeClick.every((write) => write === `POST ${base}/presence`)).toBe(true);
      expect(renders).toEqual([]);
      const mark = db.mark();
      const vendor = stack.vendor.served();
      const request = page.waitForResponse((response) => new URL(response.url()).pathname === `${base}/stages/continuity/recheck-cut` && response.request().method() === "POST");
      await page.locator('[data-action="recheck-cut"]').click();
      const response = await request;
      expect(response.status()).toBe(200);
      const answer = await response.json() as { actionId: string; result: string };
      expect(answer.result).toBe("pass");
      await page.waitForSelector('[data-action="recheck-cut"]', { state: "detached" });
      const after = await readStudioProductionView(db, address, releaseB);
      const evidence = (after.run?.evidence ?? []).filter((item) => item.unitId === "cut" && item.gate === "cut_lock" && item.authority === "instrument" && item.cost === "free");
      expect(evidence).toHaveLength(prior.length + 1);
      expect(evidence.find((item) => item.evidenceId === answer.actionId)).toMatchObject({ result: "pass", instrumentAvailable: true, binding: binding(before) });
      expect((await readView("continuity", owner.cookie)).recheck).toBeUndefined();
      expect((await readView("cut-review", owner.cookie)).recheck).toBeUndefined();
      const afterClick = writes.slice(beforeClick.length);
      expect(afterClick.filter((write) => write === `POST ${base}/stages/continuity/recheck-cut`)).toHaveLength(1);
      expect(afterClick.every((write) => write === `POST ${base}/stages/continuity/recheck-cut` || write === `POST ${base}/presence`)).toBe(true);
      console.log(`BROWSER REQUESTS before=${JSON.stringify(beforeClick)} after=${JSON.stringify(afterClick)}`);
      expect(renders).toEqual([]);
      expect(stack.vendor.served()).toBe(vendor);
      expect(stack.vendor.refused()).toBe(0);
      const changes = db.writesSince(mark);
      const forbidden = changes.filter(({ path }) => /(?:operation|reservation|budget|agent-work|render|stage-call|policy|hold)/i.test(path));
      expect(forbidden).toEqual([]);
      const actionPath = hostedActionPath(address.accountId, answer.actionId);
      const actionWrites = changes.filter(({ path }) => path.startsWith(actionPath.slice(0, actionPath.lastIndexOf("/") + 1)));
      expect(actionWrites.length).toBeGreaterThan(0);
      expect(actionWrites.every(({ path }) => path === actionPath)).toBe(true);
      expect(await db.get(actionPath)).toMatchObject({ id: answer.actionId, productionId: address.productionId, status: "succeeded", paid: false });
      expect(errors).toEqual([]);
      expect(browser.nonLoopbackRequests()).toEqual([]);
    } finally {
      await browser.close();
      await stack.close();
    }
  }, 100_000);
}
