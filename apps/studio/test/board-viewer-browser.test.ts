import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { withArtifactScope } from "../../../packages/core/src/gcs-store.ts";
import { syntheticPng } from "../../../packages/providers/test/wire-fakes/png.ts";
import { productionBudgetPath } from "../../../packages/pipeline/src/hosted/budget-state.ts";
import { hostedCredentialDocumentId } from "../../../packages/pipeline/src/hosted/credential-identity.ts";
import { operationClassSettingsPath } from "../../../packages/pipeline/src/hosted/operation-class-settings.ts";
import { readStudioArtifact, writeStudioArtifact } from "../../../packages/pipeline/src/hosted/studio/artifact-store.ts";
import { deriveStudioBoard } from "../../../packages/pipeline/src/hosted/studio/board.ts";
import { studioDigest } from "../../../packages/pipeline/src/hosted/studio/contract.ts";
import { loadStudioBindingState } from "../../../packages/pipeline/src/hosted/studio/controller.ts";
import { createStudioProduction } from "../../../packages/pipeline/src/hosted/studio/front-door.ts";
import { studioArtifactInputDigest } from "../../../packages/pipeline/src/hosted/studio/graph.ts";
import { studioClassCeiling } from "../../../packages/pipeline/src/hosted/studio/spend.ts";
import { studioMoney } from "../../../packages/pipeline/src/hosted/studio/stage-view.ts";
import { f3Documents } from "../../../packages/pipeline/test/studio/fixtures/produce-production.ts";
import { openBrowserSession } from "../proof/browser.ts";
import { measureStudioPage, STUDIO_VIEWPORTS } from "../proof/measure.ts";
import { studioRuntimeOf } from "../server/app.ts";
import { LISTED, signIn, startChangeStack } from "./integration-change-support.ts";

const STUDY_CAP = 40_000;
const NO_SKETCH = "No sketch: this shot is drawn from set type and shapes.";

/**
 * The storyboard as the mock draws it (`ol.board.viewer`): two sketched shots and one text-only shot folded into the
 * exclusions row, measured at the five studio viewports with the keyboard; the shot list's Accept says the most its
 * storyboard studies can cost, the amount admission's ceiling gives for the same studies; Look & direction shows its
 * look as a sketch; References and Fact check show one record per source.
 */
test("the board, the starts line, the direction-book sketch and the source records render as the mock draws them", async () => {
  const stack = await startChangeStack({ accounts: [LISTED] });
  const browser = await openBrowserSession();
  try {
    const session = await signIn(stack, LISTED);
    await browser.context.addCookies([{ name: "baklot-studio", value: session.cookie.slice("baklot-studio=".length), url: stack.origin }]);
    const person = { kind: "person", accountId: session.accountId } as const;
    const rt = studioRuntimeOf(stack.deps);
    const { productionId } = await createStudioProduction(rt, { accountId: session.accountId, person, from: "brief", createToken: randomBytes(16).toString("hex"), title: "Board viewer", form: "film", medium: "picture", story: "factual essay", ask: "Show a room as the light changes.", choice: { client: { projectId: "own" }, part: null } });
    const address = { accountId: session.accountId, productionId };
    for (const doc of f3Documents().filter((item) => item.artifactId !== "shot-contract/SH04")) {
      let content = doc.content;
      const record = content !== null && typeof content === "object" && !Array.isArray(content) ? content : null;
      if (doc.artifactId === "shot-contract/SH03" && record !== null) content = { ...record, prohibitions: [{ kind: "generated_imagery", detail: "No generated imagery." }] };
      // Two sources, so a stage that drew only the first would show.
      if (doc.artifactId === "references" && record !== null && Array.isArray(record.entries)) content = { ...record, entries: [...record.entries, { ...(record.entries[0] as object), id: "src-2", claim: "The light moves across the room.", supportingPassage: "A second fixture passage." }] };
      if (doc.artifactId === "claims" && record !== null && Array.isArray(record.claims)) content = { ...record, claims: [{ ...(record.claims[0] as object), sourceIds: ["src-1", "src-2"] }] };
      await writeStudioArtifact(rt.db, { ...address, artifactId: doc.artifactId, type: doc.type, baseRevision: null, content, author: person, origin: "human_edit", summary: "Local board fixture" });
    }
    if (!rt.media) throw new Error("local media store missing");
    const stored = await withArtifactScope({ untilMs: Date.now() + 60_000 }, () => rt.media!.store.put({ ...address, unitId: "test-study", operation: "fixture" }, syntheticPng(320, 180), "image/png"));
    for (const shotId of ["SH01", "SH02"]) {
      const artifactId = `board-study/${shotId}`;
      const state = await loadStudioBindingState(rt.db, address);
      const input = studioArtifactInputDigest(state, artifactId);
      const shot = await readStudioArtifact(rt.db, { ...address, artifactId: `shot-contract/${shotId}` });
      if (!input.ok || !shot) throw new Error("fixture study inputs missing");
      await writeStudioArtifact(rt.db, { ...address, artifactId, type: "board-study", baseRevision: null, content: null, digest: stored.digest, author: { kind: "system", component: "fixture" }, origin: "transform", summary: "Fake provider image", inputs: [{ artifactId: shot.revision.artifactId, revision: shot.revision.revision, digest: shot.revision.digest }], inputDigest: input.digest });
    }
    await writeStudioArtifact(rt.db, { ...address, artifactId: "premise", type: "premise", baseRevision: null, content: { schemaVersion: 1, statement: "A room changes as the day passes." }, author: person, origin: "human_edit", summary: "Premise" });
    await writeStudioArtifact(rt.db, { ...address, artifactId: "directions", type: "directions", baseRevision: null, content: { schemaVersion: 1, chosen: "warm", alternatives: { warm: { text: "Warm light across a quiet room." }, cold: { text: "Blue light." } } }, author: person, origin: "human_edit", summary: "Directions" });
    // A proof-of-concept study records what it was made from (the direction, the premise and the constraints), as the studio writes it.
    const pocInputs: { artifactId: string; revision: number; digest: string }[] = [];
    for (const artifactId of ["directions", "premise", "constraints"]) {
      const source = await readStudioArtifact(rt.db, { ...address, artifactId });
      if (!source) throw new Error(`fixture ${artifactId} missing`);
      pocInputs.push({ artifactId: source.revision.artifactId, revision: source.revision.revision, digest: source.revision.digest });
    }
    await writeStudioArtifact(rt.db, { ...address, artifactId: "poc-study/1", type: "poc-study", baseRevision: null, content: null, digest: stored.digest, author: { kind: "system", component: "fixture" }, origin: "transform", summary: "Fake concept image", inputs: pocInputs, inputDigest: studioDigest(pocInputs) });
    await deriveStudioBoard(rt, address, null);
    // A limit, a cap for storyboard studies and a key for a provider that makes them: the shot list's Accept can be priced.
    await rt.db.transaction(async (tx) => {
      const budget = await tx.get<Record<string, unknown>>(productionBudgetPath(session.accountId, productionId));
      if (budget === null) throw new Error("the production has no budget record");
      tx.set(productionBudgetPath(session.accountId, productionId), { ...budget, limitMicros: 20_000_000 });
      tx.set(operationClassSettingsPath(session.accountId), { schemaVersion: 1, revision: 1, classes: { "board-study": { maxOperationMicroUsd: STUDY_CAP } } });
      for (const provider of ["fal", "atlasCloud", "kie", "oxen"]) tx.set(`providerCredentials/${hostedCredentialDocumentId(session.accountId, provider)}`, { schema: 1, state: "active", revision: 1 });
    });
    const { page } = browser;
    const pid = encodeURIComponent(productionId);
    const open = async (stageId: string) => {
      await page.goto(`${stack.origin}/studio/${pid}/${stageId}`, { waitUntil: "load" });
      await page.waitForSelector(`main[data-screen="${stageId}"][data-ready="true"]`);
    };

    await open("storyboard");
    for (const viewport of STUDIO_VIEWPORTS) {
      await page.setViewportSize(viewport);
      const board = page.locator("ol.board.viewer");
      expect(await board.count()).toBe(1);
      expect(await board.getAttribute("aria-label")).toBe("Storyboard, 3 shots");
      const frames = board.locator("li > figure > .frame");
      expect(await frames.count()).toBe(2);
      expect(await frames.locator("img").evaluateAll((nodes) => nodes.every((node) => node instanceof HTMLImageElement && node.complete && node.naturalWidth === 320))).toBe(true);
      expect(await frames.locator(".study-tag").allTextContents()).toEqual(["Sketch", "Sketch"]);
      const excluded = board.locator("li.board-exclusions");
      expect(await excluded.count()).toBe(1);
      expect(await excluded.locator("summary").allTextContents()).toEqual(["SH03"]);
      expect(await excluded.locator("img").count()).toBe(0);
      expect(await excluded.locator(":scope > p").textContent()).toBe(NO_SKETCH);
      const measured = await measureStudioPage(page, { keyboard: true });
      expect({ viewport: measured.viewport, failures: measured.failures }).toEqual({ viewport: measured.viewport, failures: [] });
      // After the page settles: the exclusions row spans the board, and the board is no wider than the window.
      const geometry = await board.evaluate((element) => {
        const row = element.querySelector(".board-exclusions")!.getBoundingClientRect();
        const box = element.getBoundingClientRect();
        return { row: row.width, board: box.width, right: box.right, window: window.innerWidth };
      });
      expect(geometry.row).toBeGreaterThan(geometry.board - 2 * 32);
      expect(geometry.right).toBeLessThanOrEqual(geometry.window);
    }
    // The excluded shot opens from the keyboard to what it must show.
    const summary = page.locator(".board-exclusions summary").first();
    await summary.focus();
    expect(await summary.evaluate((element) => element.matches(":focus-visible"))).toBe(true);
    await page.keyboard.press("Enter");
    expect(await page.locator(".board-exclusions details").first().evaluate((element) => (element as HTMLDetailsElement).open)).toBe(true);
    expect(await page.locator(".board-exclusions dt").first().textContent()).toBe("Must show");

    await open("shot-plan");
    const shotPlan = await page.evaluate(async (url) => (await fetch(url)).json(), `/api/studio/productions/${pid}/stages/shot-plan`) as { call: { kind: string } };
    expect(shotPlan.call.kind).toBe("decide");
    const ceiling = await studioClassCeiling(rt, address, [{ stageId: "storyboard", operationClass: "board-study", quantity: 2, attempts: 1 }]);
    if (ceiling.kind !== "priced") throw new Error(`expected a priced ceiling, got ${JSON.stringify(ceiling)}`);
    expect(ceiling.maximumMicros).toBe(2 * STUDY_CAP);
    expect(await page.locator('.stage-call [data-starts="accept"]').textContent()).toBe(`Accepting starts Storyboard: at most ${studioMoney(ceiling.maximumMicros)} on the production owner's keys.`);
    for (const viewport of STUDIO_VIEWPORTS) {
      await page.setViewportSize(viewport);
      const measured = await measureStudioPage(page, { keyboard: true });
      expect({ viewport: measured.viewport, failures: measured.failures }).toEqual({ viewport: measured.viewport, failures: [] });
    }

    await open("direction-book");
    const look = page.locator(".made-sketch .frame img");
    expect(await look.count()).toBe(1);
    expect(await look.getAttribute("data-anchor-artifact")).toBe("poc-study/1");
    expect(await look.evaluate((node) => node instanceof HTMLImageElement && node.complete && node.naturalWidth === 320)).toBe(true);
    expect(await page.locator(".made-sketch .study-tag").textContent()).toBe("Sketch");
    for (const viewport of STUDIO_VIEWPORTS) {
      await page.setViewportSize(viewport);
      const measured = await measureStudioPage(page, { keyboard: true });
      expect({ viewport: measured.viewport, failures: measured.failures }).toEqual({ viewport: measured.viewport, failures: [] });
    }
    // A look that has since changed is not shown as the look: revising the premise the study was made from retires the sketch.
    const premise = await readStudioArtifact(rt.db, { ...address, artifactId: "premise" });
    if (!premise) throw new Error("fixture premise missing");
    await writeStudioArtifact(rt.db, { ...address, artifactId: "premise", type: "premise", baseRevision: premise.revision.revision, content: { schemaVersion: 1, statement: "A room changes slowly." }, author: person, origin: "human_edit", summary: "Premise revised" });
    await open("direction-book");
    expect(await page.locator(".made-sketch").count()).toBe(0);

    for (const stageId of ["references", "claims"]) {
      await open(stageId);
      const stage = await page.evaluate(async (url) => (await fetch(url)).json(), `/api/studio/productions/${pid}/stages/${stageId}`) as { made: { blocks?: { type: string; entries?: unknown[] }[] } };
      const entries = stage.made.blocks?.find((block) => block.type === "source")?.entries?.length ?? 0;
      expect(entries).toBe(2);
      expect(await page.locator(".source-records > .rules").count()).toBe(entries);
      for (const viewport of STUDIO_VIEWPORTS) {
        await page.setViewportSize(viewport);
        const measured = await measureStudioPage(page, { keyboard: true });
        expect({ stage: stageId, viewport: measured.viewport, failures: measured.failures }).toEqual({ stage: stageId, viewport: measured.viewport, failures: [] });
      }
    }
    expect(browser.nonLoopbackRequests()).toEqual([]);
  } finally {
    await browser.close();
    await stack.close();
  }
}, 300_000);
