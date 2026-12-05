import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { withArtifactScope } from "../../../packages/core/src/gcs-store.ts";
import { syntheticPng } from "../../../packages/providers/test/wire-fakes/png.ts";
import { hostedActionPath, hostedProductionPath } from "../../../packages/pipeline/src/hosted/production-state.ts";
import { readStudioArtifact, writeStudioArtifact } from "../../../packages/pipeline/src/hosted/studio/artifact-store.ts";
import { deriveStudioBoard } from "../../../packages/pipeline/src/hosted/studio/board.ts";
import { studioDigest } from "../../../packages/pipeline/src/hosted/studio/contract.ts";
import { loadStudioBindingState } from "../../../packages/pipeline/src/hosted/studio/controller.ts";
import { createStudioProduction } from "../../../packages/pipeline/src/hosted/studio/front-door.ts";
import { studioArtifactInputDigest } from "../../../packages/pipeline/src/hosted/studio/graph.ts";
import { f3Documents } from "../../../packages/pipeline/test/studio/fixtures/produce-production.ts";
import { openBrowserSession } from "../proof/browser.ts";
import { STUDIO_VIEWPORTS } from "../proof/measure.ts";
import { studioRuntimeOf } from "../server/app.ts";
import { LISTED, signIn, startChangeStack } from "./integration-change-support.ts";

test("storyboard cards load their image media and keep prohibited shots text-only", async () => {
  const stack = await startChangeStack({ accounts: [LISTED] });
  const browser = await openBrowserSession();
  try {
    const session = await signIn(stack, LISTED);
    await browser.context.addCookies([{ name: "baklot-studio", value: session.cookie.slice("baklot-studio=".length), url: stack.origin }]);
    const person = { kind: "person", accountId: session.accountId } as const;
    const rt = studioRuntimeOf(stack.deps);
    const { productionId } = await createStudioProduction(rt, { accountId: session.accountId, person, from: "brief", createToken: randomBytes(16).toString("hex"), title: "Study cards", form: "film", medium: "picture", story: "scripted fiction", ask: "Show a room as the light changes.", choice: { client: { projectId: "own" }, part: null } });
    const address = { accountId: session.accountId, productionId };
    for (const doc of f3Documents().filter((item) => item.artifactId !== "shot-contract/SH04")) {
      const content = doc.artifactId === "shot-contract/SH03" && doc.content !== null && typeof doc.content === "object" && !Array.isArray(doc.content)
        ? { ...doc.content, prohibitions: [{ kind: "generated_imagery", detail: "No generated imagery." }] } : doc.content;
      await writeStudioArtifact(rt.db, { lineage: { from: "human_input" }, ...address, artifactId: doc.artifactId, type: doc.type, baseRevision: null, content, author: person, origin: "human_edit", summary: "Local storyboard fixture" });
    }
    if (!rt.media) throw new Error("local media store missing");
    const bytes = syntheticPng(320, 180);
    const stored = await withArtifactScope({ untilMs: Date.now() + 60_000 }, () => rt.media!.store.put({ ...address, unitId: "test-study", operation: "fixture" }, bytes, "image/png"));
    for (const shotId of ["SH01", "SH02"]) {
      const artifactId = `board-study/${shotId}`;
      const state = await loadStudioBindingState(rt.db, address);
      const input = studioArtifactInputDigest(state, artifactId);
      const shot = await readStudioArtifact(rt.db, { ...address, artifactId: `shot-contract/${shotId}` });
      if (!input.ok || !shot) throw new Error("fixture study inputs missing");
      await writeStudioArtifact(rt.db, { lineage: { from: "sources", refs: [{ artifactId: shot.revision.artifactId, revision: shot.revision.revision, digest: shot.revision.digest }] }, ...address, artifactId, type: "board-study", baseRevision: null, content: null, digest: stored.digest, author: { kind: "system", component: "fixture" }, origin: "transform", summary: "Fake provider image", inputs: [{ artifactId: shot.revision.artifactId, revision: shot.revision.revision, digest: shot.revision.digest }], inputDigest: input.digest });
    }
    await writeStudioArtifact(rt.db, { lineage: { from: "no_recording_content" }, ...address, artifactId: "poc-study/1", type: "poc-study", baseRevision: null, content: null, digest: stored.digest, author: { kind: "system", component: "fixture" }, origin: "transform", summary: "Fake concept image", inputs: [], inputDigest: studioDigest({ fixture: "concept" }) });
    await deriveStudioBoard(rt, address, null);
    const { page } = browser;
    await page.goto(`${stack.origin}/studio/${encodeURIComponent(productionId)}/storyboard`, { waitUntil: "load" });
    await page.waitForSelector('main[data-screen="storyboard"][data-ready="true"]');
    for (const viewport of STUDIO_VIEWPORTS) {
      await page.setViewportSize(viewport);
      const images = page.locator("ol.board.viewer .frame img");
      await expect(images.count()).resolves.toBe(2);
      expect(await images.evaluateAll((nodes) => nodes.every((node) => node instanceof HTMLImageElement && node.complete && node.naturalWidth === 320))).toBe(true);
      const excluded = page.locator("ol.board.viewer li.board-exclusions");
      expect(await excluded.count()).toBe(1);
      expect(await excluded.locator("img").count()).toBe(0);
      expect(await excluded.innerText()).toContain("SH03");
      const button = page.locator("ol.board.viewer .region-pick button").first();
      await button.focus();
      await page.keyboard.press("Tab");
      await page.keyboard.press("Shift+Tab");
      const contrast = await button.evaluate((element) => {
        const style = getComputedStyle(element);
        const card = element.closest(".frame");
        if (!card) throw new Error("button is outside a card");
        const background = getComputedStyle(card).backgroundColor;
        const luminance = (color: string) => {
          const values = color.match(/\d+(?:\.\d+)?/g)?.slice(0, 3).map((value) => Number(value) / 255);
          if (!values || values.length !== 3) throw new Error(`cannot measure ${color}`);
          const linear = values.map((value) => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
          return 0.2126 * linear[0]! + 0.7152 * linear[1]! + 0.0722 * linear[2]!;
        };
        const ratio = (color: string) => {
          const a = luminance(color), b = luminance(background);
          return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
        };
        return { text: ratio(style.color), border: ratio(style.borderColor), outline: ratio(style.outlineColor), outlineWidth: style.outlineWidth, focused: element.matches(":focus-visible") };
      });
      expect(contrast.text).toBeGreaterThanOrEqual(4.5);
      expect(contrast.border).toBeGreaterThanOrEqual(3);
      expect(contrast.outline).toBeGreaterThanOrEqual(3);
      expect(contrast.outlineWidth).toBe("2px");
      expect(contrast.focused).toBe(true);
      if (process.env.WS5_SCREENSHOT_DIR && (viewport.width === 1440 || viewport.width === 390)) await page.screenshot({ path: join(process.env.WS5_SCREENSHOT_DIR, `storyboard-${viewport.width}.png`), fullPage: true });
    }
    await page.locator("ol.board.viewer .region-pick button[data-action=\"region-start\"]").first().click();
    await page.locator(".region-surface").press("Enter");
    const shotChoice = page.locator('select[name="pin"] option[value="still board-study/SH01"]');
    expect(await shotChoice.count()).toBe(1);
    await page.selectOption('select[name="pin"]', "still board-study/SH01");
    await page.fill("[data-note-field]", "Move the camera lower.");
    const pinned = page.waitForResponse((response) => new URL(response.url()).pathname.endsWith("/stages/storyboard/notes") && response.request().method() === "POST");
    await page.click('button[data-action="note-pin"]');
    expect((await pinned).status()).toBe(200);
    const noteView = await page.evaluate(async (url) => (await fetch(url)).json(), `/api/studio/productions/${encodeURIComponent(productionId)}/stages/storyboard`) as { notes: { body: string; anchor: unknown }[] };
    expect(noteView.notes.find((note) => note.body === "Move the camera lower.")?.anchor).toEqual({ kind: "object", objectId: "SH01", digest: stored.digest });
    const heldAction = { id: "held-study", productionId, kind: "studio.media", status: "succeeded", result: { outcome: "held", reason: "route_unavailable", detail: "The provider's result route is not yet verified. Nothing was sent or reserved." } };
    const heldPath = hostedActionPath(session.accountId, heldAction.id);
    await rt.db.transaction(async (tx) => {
      tx.create(heldPath, heldAction);
      tx.create(`${hostedProductionPath(session.accountId, productionId)}/studyRequests/storyboard`, { format: "studio-study-request-v1", stageId: "storyboard", trigger: "call:fixture", state: "held", authorizedEpoch: null, lastActionId: heldAction.id });
    });
    await page.reload({ waitUntil: "load" });
    await page.waitForSelector('main[data-screen="storyboard"][data-ready="true"]');
    expect(await page.locator(".stage-head").getAttribute("data-status")).toBe("held");
    expect(await page.locator(".stage-status").innerText()).toContain("The storyboard study waits for a verified image route.");
    await rt.db.transaction(async (tx) => {
      tx.set(heldPath, { ...heldAction, result: { outcome: "held", reason: "budget", detail: "The budget is too small." } });
    });
    await page.reload({ waitUntil: "load" });
    await page.waitForSelector('main[data-screen="storyboard"][data-ready="true"]');
    expect(await page.locator(".stage-status").innerText()).not.toContain("waits for a verified image route");
    await page.goto(`${stack.origin}/studio/${encodeURIComponent(productionId)}/proof-of-concept`, { waitUntil: "load" });
    await page.waitForSelector('main[data-screen="proof-of-concept"][data-ready="true"]');
    const darkButton = page.locator(".made-sketch .region-pick button").first();
    expect(await darkButton.count()).toBe(1);
    expect(await darkButton.evaluate((element) => getComputedStyle(element).color)).toBe("rgb(238, 234, 227)");
    expect(browser.nonLoopbackRequests()).toEqual([]);
  } finally {
    await browser.close();
    await stack.close();
  }
}, 120_000);
