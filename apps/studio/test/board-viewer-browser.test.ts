import { STUDIO_PRICE_SCOPE } from "../../../packages/pipeline/src/hosted/studio/starts.ts";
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
import { createStudioProduction, studioStageCall } from "../../../packages/pipeline/src/hosted/studio/front-door.ts";
import { studioArtifactInputDigest } from "../../../packages/pipeline/src/hosted/studio/graph.ts";
import { studioClassCeiling } from "../../../packages/pipeline/src/hosted/studio/spend.ts";
import { STUDIO_STAGE_CALL_HEAD_FORMAT, STUDIO_STAGE_NOTE_HEAD_FORMAT } from "../../../packages/pipeline/src/hosted/studio/kind.ts";
import { StudioStageCallRefused, readStageBinding, studioStageCallPath, studioStageCallsHeadPath, studioStageNotePath, studioStageNotesHeadPath } from "../../../packages/pipeline/src/hosted/studio/stage-calls.ts";
import { loadStudioStageRegistry } from "../../../packages/pipeline/src/hosted/studio/stage-registry.ts";
import { STUDIO_GATE_RELEASE } from "../../../packages/pipeline/src/hosted/studio/release-data.ts";
import { readStudioStageCallView, studioExactMoney } from "../../../packages/pipeline/src/hosted/studio/stage-view.ts";
import { f3Documents } from "../../../packages/pipeline/test/studio/fixtures/produce-production.ts";
import { openBrowserSession } from "../proof/browser.ts";
import { measureStudioPage, STUDIO_VIEWPORTS } from "../proof/measure.ts";
import { studioRuntimeOf } from "../server/app.ts";
import { LISTED, signIn, startChangeStack } from "./integration-change-support.ts";

const STUDY_CAP = 40_000;
// SH03 is a generated shot kept out by its own prohibition: the prohibition is the reason, and nothing says it is a diagram.
const NO_SKETCH = "No sketch. Prohibited: No generated imagery.";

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
      if (doc.artifactId === "brief" && record !== null) content = { ...record, story: "factual essay" };
      if (doc.artifactId === "shot-contract/SH03" && record !== null) content = { ...record, prohibitions: [{ kind: "generated_imagery", detail: "No generated imagery." }] };
      // Two sources, so a stage that drew only the first would show.
      if (doc.artifactId === "references" && record !== null && Array.isArray(record.entries)) content = { ...record, entries: [...record.entries, { ...(record.entries[0] as object), id: "src-2", claim: "The light moves across the room.", supportingPassage: "A second fixture passage." }] };
      if (doc.artifactId === "claims" && record !== null && Array.isArray(record.claims)) content = { ...record, claims: [{ ...(record.claims[0] as object), sourceIds: ["src-1", "src-2"] }] };
      await writeStudioArtifact(rt.db, { lineage: { from: "human_input" }, ...address, artifactId: doc.artifactId, type: doc.type, baseRevision: null, content, author: person, origin: "human_edit", summary: "Local board fixture" });
    }
    if (!rt.media) throw new Error("local media store missing");
    const stored = await withArtifactScope({ untilMs: Date.now() + 60_000 }, () => rt.media!.store.put({ ...address, unitId: "test-study", operation: "fixture" }, syntheticPng(320, 180), "image/png"));
    for (const shotId of ["SH01", "SH02"]) {
      const artifactId = `board-study/${shotId}`;
      const state = await loadStudioBindingState(rt.db, address);
      const input = studioArtifactInputDigest(state, artifactId);
      const shot = await readStudioArtifact(rt.db, { ...address, artifactId: `shot-contract/${shotId}` });
      if (!input.ok || !shot) throw new Error("fixture study inputs missing");
      await writeStudioArtifact(rt.db, { lineage: { from: "sources", refs: [{ artifactId: shot.revision.artifactId, revision: shot.revision.revision, digest: shot.revision.digest }] }, ...address, artifactId, type: "board-study", baseRevision: null, content: null, digest: stored.digest, author: { kind: "system", component: "fixture" }, origin: "transform", summary: "Fake provider image", inputs: [{ artifactId: shot.revision.artifactId, revision: shot.revision.revision, digest: shot.revision.digest }], inputDigest: input.digest });
    }
    await writeStudioArtifact(rt.db, { lineage: { from: "human_input" }, ...address, artifactId: "premise", type: "premise", baseRevision: null, content: { schemaVersion: 1, statement: "A room changes as the day passes." }, author: person, origin: "human_edit", summary: "Premise" });
    await writeStudioArtifact(rt.db, { lineage: { from: "human_input" }, ...address, artifactId: "directions", type: "directions", baseRevision: null, content: { schemaVersion: 1, chosen: "warm", alternatives: { warm: { text: "Warm light across a quiet room." }, cold: { text: "Blue light." } } }, author: person, origin: "human_edit", summary: "Directions" });
    // A proof-of-concept study records what it was made from (the direction, the premise and the constraints), as the studio writes it.
    const pocInputs: { artifactId: string; revision: number; digest: string }[] = [];
    for (const artifactId of ["directions", "premise", "constraints"]) {
      const source = await readStudioArtifact(rt.db, { ...address, artifactId });
      if (!source) throw new Error(`fixture ${artifactId} missing`);
      pocInputs.push({ artifactId: source.revision.artifactId, revision: source.revision.revision, digest: source.revision.digest });
    }
    await writeStudioArtifact(rt.db, { lineage: { from: "sources", refs: pocInputs }, ...address, artifactId: "poc-study/1", type: "poc-study", baseRevision: null, content: null, digest: stored.digest, author: { kind: "system", component: "fixture" }, origin: "transform", summary: "Fake concept image", inputs: pocInputs, inputDigest: studioDigest(pocInputs) });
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
      // SH01 has narration and a must-show clause: the caption keeps both.
      const narrated = board.locator("li", { has: page.locator('.frame[data-shot="SH01"]') });
      expect(await narrated.locator(".board-text").textContent()).toBe("The room is bright.");
      expect(await narrated.locator(".board-must").textContent()).toBe("Must show: the room");
      const measured = await measureStudioPage(page, { keyboard: true });
      expect({ viewport: measured.viewport, failures: measured.failures }).toEqual({ viewport: measured.viewport, failures: [] });
      // After the page settles: the exclusions row spans the board, and the board is no wider than the window.
      const geometry = await board.evaluate((element) => {
        const row = element.querySelector(".board-exclusions")!.getBoundingClientRect();
        const box = element.getBoundingClientRect();
        return { row: row.width, board: box.width, right: box.right, window: window.innerWidth, display: getComputedStyle(element).display, sheets: document.querySelectorAll('link[rel="stylesheet"][href^="/l-board-"]').length };
      });
      // The board's own sheet is lazy: it is linked once, and it is applied by the time the board is drawn.
      expect({ display: geometry.display, sheets: geometry.sheets }).toEqual({ display: "grid", sheets: 1 });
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

    // The board's own sheet never answers: the page draws when its deadline has passed, with no sheet, and its text still reads as words.
    const plain = await browser.context.newPage();
    await plain.route("**/l-board-*.css", () => undefined);
    // Wait for the navigation to commit, not for `load`: a held request for a sheet the page added before it loaded keeps `load` from firing at all, so a
    // goto that waits for it hits Playwright's 30 s default on a loaded runner (it did, at 32.58 s). The ready wait below is the page's own proof it drew,
    // and it is allowed far longer than the 8 s sheet deadline it waits out.
    await plain.goto(`${stack.origin}/studio/${pid}/storyboard`, { waitUntil: "commit" });
    await plain.waitForSelector('main[data-screen="storyboard"][data-ready="true"]', { timeout: 60_000 });
    expect(await plain.locator('link[href^="/l-board-"]').count()).toBe(0);
    expect(await plain.locator("ol.board").evaluate((element) => getComputedStyle(element).display)).toBe("block");
    const caption = plain.locator("li", { has: plain.locator('.frame[data-shot="SH01"]') }).locator("figcaption");
    expect(await caption.evaluate((element) => element.textContent)).toMatch(/^SH01 \d+ frames The room is bright\. Must show: the room composited$/);
    // Rendered, each part is on a line of its own.
    expect((await caption.evaluate((element) => (element as HTMLElement).innerText)).split("\n").map((line) => line.trim()).filter((line) => line !== "")).toEqual([expect.stringMatching(/^SH01 \d+ frames$/), "The room is bright.", "Must show: the room", "composited"]);
    await plain.close();

    // SH01's study stays current, so accepting the shot list makes none for it; SH02's shot changes, so its study is stale and is the one study the planner would make.
    const sh02 = await readStudioArtifact(rt.db, { ...address, artifactId: "shot-contract/SH02" });
    if (!sh02 || sh02.content === null || typeof sh02.content !== "object" || Array.isArray(sh02.content)) throw new Error("fixture SH02 missing");
    await writeStudioArtifact(rt.db, { lineage: { from: "human_input" }, ...address, artifactId: "shot-contract/SH02", type: "shot-contract", baseRevision: sh02.revision.revision, content: { ...sh02.content, prompt: "The room, the light crossing the floor slowly." }, author: person, origin: "human_edit", summary: "Reword SH02" });
    await open("shot-plan");
    const shotPlan = await page.evaluate(async (url) => (await fetch(url)).json(), `/api/studio/productions/${pid}/stages/shot-plan`) as { call: { kind: string } };
    expect(shotPlan.call.kind).toBe("decide");
    const ceiling = await studioClassCeiling(rt, address, [{ stageId: "storyboard", operationClass: "board-study", quantity: 1, attempts: 1 }]);
    if (ceiling.kind !== "priced") throw new Error(`expected a priced ceiling, got ${JSON.stringify(ceiling)}`);
    expect(ceiling.maximumMicros).toBe(STUDY_CAP);
    expect(await page.locator('.stage-call [data-starts="accept"]').textContent()).toBe(`Accepting starts Storyboard: at most ${studioExactMoney(ceiling.maximumMicros)} on the production owner's keys. ${STUDIO_PRICE_SCOPE}`);
    // The page shows the words that name only separately authorized work, and does not suggest a Resume lifts a cap.
    const printed = await page.locator('.stage-call [data-starts="accept"]').textContent();
    expect(printed).toContain("It does not cap work you authorize separately, such as accepting or sending back an agent's proposal, a new version of your own, the review of something you wrote yourself, or a decision recorded another way.");
    expect(printed).not.toMatch(/resume|nothing caps/i);
    for (const viewport of STUDIO_VIEWPORTS) {
      await page.setViewportSize(viewport);
      const measured = await measureStudioPage(page, { keyboard: true });
      expect({ viewport: measured.viewport, failures: measured.failures }).toEqual({ viewport: measured.viewport, failures: [] });
    }
    // A cap raised in another tab after this page was read: the call it shows is refused as a price change (and one that carries
    // no price, only the page's digest, as a changed view), and no study starts.
    const priceOptions = { reads: { release: rt.release ?? STUDIO_GATE_RELEASE(), agentGrants: [] }, hasPasskey: true, timeZone: "UTC" };
    const shown = await readStudioStageCallView(rt, address, person, "shot-plan", priceOptions);
    if (shown.startsDigest === undefined) throw new Error("the shot list shows no price");
    await rt.db.transaction(async (tx) => {
      const settings = await tx.get<{ schemaVersion: 1; revision: number; classes: Record<string, { maxOperationMicroUsd: number }> }>(operationClassSettingsPath(session.accountId));
      if (settings === null) throw new Error("the account has no class caps");
      tx.set(operationClassSettingsPath(session.accountId), { ...settings, revision: settings.revision + 1, classes: { ...settings.classes, "board-study": { maxOperationMicroUsd: STUDY_CAP + 10_000 } } });
    });
    const refusedAs = async (startsDigest: string | undefined): Promise<string> => {
      try { await studioStageCall(rt, address, { person, stageId: "shot-plan", call: "accept", viewDigest: shown.viewDigest, ...(startsDigest === undefined ? {} : { startsDigest }) }, priceOptions); return "accepted"; }
      catch (error) { return error instanceof StudioStageCallRefused ? error.code : String(error); }
    };
    expect(await refusedAs(shown.startsDigest)).toBe("price_changed");
    expect(await refusedAs(undefined)).toBe("view_changed");
    expect((await readStudioStageCallView(rt, address, person, "shot-plan", priceOptions)).viewDigest).not.toBe(shown.viewDigest);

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
    await writeStudioArtifact(rt.db, { lineage: { from: "human_input" }, ...address, artifactId: "premise", type: "premise", baseRevision: premise.revision.revision, content: { schemaVersion: 1, statement: "A room changes slowly." }, author: person, origin: "human_edit", summary: "Premise revised" });
    await open("direction-book");
    expect(await page.locator(".made-sketch").count()).toBe(0);
    // A new study from the premise now in force is the look again.
    const nowInputs: { artifactId: string; revision: number; digest: string }[] = [];
    for (const artifactId of ["directions", "premise", "constraints"]) {
      const source = await readStudioArtifact(rt.db, { ...address, artifactId });
      if (!source) throw new Error(`fixture ${artifactId} missing`);
      nowInputs.push({ artifactId: source.revision.artifactId, revision: source.revision.revision, digest: source.revision.digest });
    }
    await writeStudioArtifact(rt.db, { lineage: { from: "sources", refs: nowInputs }, ...address, artifactId: "poc-study/2", type: "poc-study", baseRevision: null, content: null, digest: stored.digest, author: { kind: "system", component: "fixture" }, origin: "transform", summary: "Fake concept image", inputs: nowInputs, inputDigest: studioDigest(nowInputs) });
    await open("direction-book");
    expect(await page.locator(".made-sketch .frame img").getAttribute("data-anchor-artifact")).toBe("poc-study/2");
    // Sent back with a note after it was made, the study is rejected: its replacement is the look, not this sketch.
    const study = loadStudioStageRegistry().byId["proof-of-concept"];
    const { binding } = await readStageBinding(rt.db, address, study, rt.release ?? STUDIO_GATE_RELEASE());
    const sentAt = new Date().toISOString();
    await rt.db.transaction(async (tx) => {
      tx.create(studioStageNotePath(address, "proof-of-concept", "note_look"), { schemaVersion: 1, id: "note_look", productionId, stageId: "proof-of-concept", madeOn: { version: null, bindingDigest: binding.digest }, anchor: null, author: person, body: "Warmer light.", createdAt: sentAt });
      tx.set(studioStageNotesHeadPath(address, "proof-of-concept"), { format: STUDIO_STAGE_NOTE_HEAD_FORMAT, productionId, stageId: "proof-of-concept", notes: [{ id: "note_look", answer: false, withdrawal: false }] });
      tx.create(studioStageCallPath(address, "proof-of-concept", "call_look"), { schemaVersion: 1, id: "call_look", productionId, stageId: "proof-of-concept", call: "send_back", binding, version: null, noteIds: ["note_look"], actor: person, createdAt: sentAt });
      tx.set(studioStageCallsHeadPath(address, "proof-of-concept"), { format: STUDIO_STAGE_CALL_HEAD_FORMAT, productionId, stageId: "proof-of-concept", callIds: ["call_look"] });
    });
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
