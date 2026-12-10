import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Server } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Page } from "playwright";
import { MemoryStateDatabase } from "../../../packages/pipeline/src/hosted/memory-state.ts";
import { readStudioStageView, type StudioProductionFrameView, type StudioStageView } from "../../../packages/pipeline/src/hosted/studio/stage-view.ts";
import { ACCOUNT, ADDRESS, APPROVER, decide, latestVersion, person } from "../../../packages/pipeline/test/studio/fixtures/produce-flow.ts";
import type { StudioRuntime } from "../../../packages/pipeline/src/hosted/studio/contract.ts";
import { studioStillCardWords } from "../../../packages/pipeline/src/hosted/studio/production-words.ts";
import { STUDIO_TITLE_FORMAT, studioTitlePath } from "../../../packages/pipeline/src/hosted/studio/title.ts";
import { DEPS, acceptStage, acceptedWorld, driveStudioProduction, exhaustedStillWorld, ownedWorld, runAction, setOperationCaps, stillRoundOpen } from "../../../packages/pipeline/test/studio/fixtures/l-prod-world.ts";
import { F3_SHOT_IDS } from "../../../packages/pipeline/test/studio/fixtures/produce-production.ts";
import { syntheticPng } from "../../../packages/providers/test/wire-fakes/png.ts";
import { openBrowserSession, type BrowserSession } from "../proof/browser.ts";
import { measureStudioPage, STUDIO_VIEWPORTS } from "../proof/measure.ts";
import { createStudioServer } from "../server/app.ts";
import { accountPath } from "../server/identity.ts";
import { openSession } from "../server/session.ts";
import { loadStudioBundle, studioStaticRoutes } from "../server/static.ts";
import { testBundleDirectory } from "./bundle.ts";
import { closeServer, listenLoopback, testDeps } from "./support.ts";

/*
 * The production stages' client (L-PROD 7.3 and 7.4): Sources' still round, Shot review's escalation choices and its aside,
 * drawn by the real stage screen inside the production's frame from the views the server's stage view builds on the l-prod
 * worlds. The page's calls to the stage's routes and its picture requests are answered here; nothing leaves loopback.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const WEB = path.join(here, "../web");
const BROWSER_TIMEOUT_MS = 900_000;
const ACCOUNT_ID = "acct_ABCDEFGHIJKLMNOPQRSTUVWXYZ";
const EMAIL = "owner@example.com";
const MODULES = { stage: "screens/stage.ts", rail: "frame/rail.ts", aside: "l-prod/aside.ts", blocks: "l-prod/blocks.ts" } as const;
type ModuleName = keyof typeof MODULES;
const PNG = syntheticPng(320, 180);

function frameOf(view: StudioStageView): StudioProductionFrameView {
  return {
    viewer: { kind: "owner" }, productionId: view.productionId, title: "Battery storage card", scope: "Episode · factual essay", waiting: view.stage.id, paused: false, followOn: 0,
    spend: { spentMicros: 0, reservedMicros: 0, budgetMicros: null, leftMicros: null, line: "No spending limit set. Nothing can be spent until you set one." },
    phases: [{
      id: "production", name: "Production", number: "07", stages: [
        { id: "sources", label: "Sources", purpose: "Every file the film is made from.", stamp: "waiting_human", word: "Waiting for you" },
        { id: "takes", label: "Takes", purpose: "The generated footage for each shot.", stamp: "pending", word: "Not started" },
        { id: "shot-review", label: "Shot review", purpose: "Each take checked against what its shot has to show.", stamp: "pending", word: "Not started" },
      ],
    }],
  } as unknown as StudioProductionFrameView;
}

/** Every picture address a view names, so the page's requests for them are answered with a still. */
function mediaUrls(value: unknown, into = new Set<string>()): Set<string> {
  if (Array.isArray(value)) for (const item of value) mediaUrls(item, into);
  else if (value !== null && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) {
      if (key === "url" && typeof item === "string") into.add(item);
      else mediaUrls(item, into);
    }
  }
  return into;
}

/**
 * The world's runtime with a media store that says each still's bytes are a PNG. The l-prod worlds make stills through the
 * wire fakes and keep no bytes, so the stage view would otherwise send no picture; the page's request for each picture is
 * answered by this test. Only `stat` is read by the production stages' views.
 */
function withPictures(rt: StudioRuntime): StudioRuntime {
  const store = { stat: async (_address: unknown, digest: string) => ({ digest, bytes: PNG.byteLength, mediaType: "image/png", durationSeconds: null }) };
  // Stands in for the store's one read the stage views make; the rest of the port is never reached here.
  const media = { store } as unknown as NonNullable<StudioRuntime["media"]>;
  return { ...rt, media };
}

describe("production stages in the browser", () => {
  const modules = new Map<ModuleName, string>();
  let server: Server;
  let origin = "";
  let token = "";
  let roundView: StudioStageView;
  let escalationView: StudioStageView;
  let heldSourcesView: StudioStageView;

  beforeAll(async () => {
    const db = new MemoryStateDatabase();
    const now = Date.now();
    await db.transaction(async (tx) => {
      tx.create(accountPath(ACCOUNT_ID), { format: "studio-account-v1", email: EMAIL, createdAt: now });
      token = openSession(tx, { accountId: ACCOUNT_ID, email: EMAIL, origin: "email_code", now, fresh: true });
    });
    const bundle = await loadStudioBundle(await testBundleDirectory());
    const shotsStylesheet = [...bundle.files.keys()].find((file) => /^l-shots-[0-9a-f]{64}\.css$/.test(file));
    if (shotsStylesheet === undefined) throw new Error("the production bundle has no Shots stylesheet");
    server = createStudioServer(testDeps({ db }), [studioStaticRoutes(bundle)]);
    origin = `http://127.0.0.1:${await listenLoopback(server)}`;
    for (const [name, file] of Object.entries(MODULES) as [ModuleName, string][]) {
      const built = await Bun.build({
        entrypoints: [path.join(WEB, file)], target: "browser", format: "esm",
        define: { STUDIO_SHOTS_STYLESHEET_URL: JSON.stringify(`/${shotsStylesheet}`) },
      });
      const output = built.outputs[0];
      if (!built.success || output === undefined) throw new Error(`could not build ${file}`);
      modules.set(name, await output.text());
    }
    const round = await acceptedWorld({ ownerAccountId: ACCOUNT });
    await round.db.transaction(async (tx) => {
      tx.create(`studioAccounts/${ACCOUNT}`, { format: "studio-account-v1", email: "owner@example.test" });
      tx.set(studioTitlePath(ACCOUNT, ADDRESS.productionId), { format: STUDIO_TITLE_FORMAT, title: "The still round" });
    });
    await stillRoundOpen(round);
    const options = (release: typeof round.release) => ({ hasPasskey: true, timeZone: "UTC", reads: { release, agentGrants: [] } });
    roundView = await readStudioStageView(withPictures(round.rt), ADDRESS, person(ACCOUNT), "sources", options(round.release));
    const stuck = await exhaustedStillWorld();
    const stuckRt = withPictures(stuck.rt);
    heldSourcesView = await readStudioStageView(stuckRt, ADDRESS, stuck.owner, "sources", options(stuck.world.release));
    // Shot review's own page: its call is the escalation's, offered because the decision is ready, whatever else the stage is doing. The view is read, never composed here.
    escalationView = await readStudioStageView(stuckRt, ADDRESS, stuck.owner, "shot-review", options(stuck.world.release));
  }, BROWSER_TIMEOUT_MS);

  afterAll(async () => {
    if (server !== undefined) await closeServer(server);
  });

  interface Sent { readonly path: string; readonly body: unknown }

  async function withBrowser<T>(views: readonly StudioStageView[], body: (session: BrowserSession, sent: Sent[]) => Promise<T>): Promise<T> {
    const session = await openBrowserSession();
    const sent: Sent[] = [];
    try {
      await session.context.addCookies([{ name: "baklot-studio", value: token, url: origin }]);
      await session.page.route("**/l-prod-test/*.js", (route) => {
        const text = modules.get(path.basename(new URL(route.request().url()).pathname, ".js") as ModuleName);
        return text === undefined ? route.fulfill({ status: 404, body: "" }) : route.fulfill({ contentType: "text/javascript", body: text });
      });
      const pictures = new Set<string>();
      for (const view of views) for (const url of mediaUrls(view)) pictures.add(new URL(url, origin).pathname);
      await session.page.route((url) => pictures.has(url.pathname), (route) => route.fulfill({ contentType: "image/png", body: Buffer.from(PNG) }));
      await session.page.route("**/api/studio/productions/*/stages/*/calls/prepare", (route) => {
        sent.push({ path: new URL(route.request().url()).pathname, body: route.request().postDataJSON() as unknown });
        return route.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ error: "choice_unavailable" }) });
      });
      await session.page.goto(`${origin}/studio`, { waitUntil: "load" });
      await session.page.waitForFunction(() => document.querySelector("main")?.dataset.ready === "true", undefined, { timeout: 20_000 });
      return await body(session, sent);
    } finally {
      await session.close();
    }
  }

  /** Draws the stage page from a view inside the production's frame, as the stage route does. */
  async function draw(page: Page, view: StudioStageView): Promise<void> {
    // The view crosses into the page as plain JSON; typing it as the view type makes Playwright's serialisable check recurse.
    const payload: unknown = view;
    const frame: unknown = frameOf(view);
    await page.evaluate(async ({ view, frame, stageId, stageUrl, railUrl }) => {
      // The test builds and serves these modules to the browser, outside the runner's module graph, so they load by address.
      const { stageScreen } = (await import(stageUrl)) as { stageScreen: (view: unknown, session: unknown, actions: unknown) => HTMLElement };
      const { frameShell } = (await import(railUrl)) as { frameShell: (frame: unknown, stageId: string, content: HTMLElement, showPaused: boolean, pause: unknown) => HTMLElement };
      const main = document.getElementById("main");
      if (main === null) throw new Error("the page has no main");
      const stage = stageScreen(view, { accountId: "acct_stub", email: "owner@example.com", standing: "owner", fresh: true, csrfToken: "csrf-stub" }, { reload: async () => undefined, go: () => undefined });
      main.replaceChildren(frameShell(frame, stageId, stage, false, { csrfToken: () => "csrf-stub", paused: () => undefined, leave: () => undefined }));
      main.dataset.screen = stageId;
      window.scrollTo(0, 0);
    }, { view: payload, frame, stageId: view.stage.id, stageUrl: "/l-prod-test/stage.js", railUrl: "/l-prod-test/rail.js" });
  }

  test("Sources and Takes enable free local retries and post no price digest", async () => {
    const still = await ownedWorld();
    await acceptStage(still.db, "references");
    await acceptStage(still.db, "shot-plan");
    await setOperationCaps(still.db, {}, 2);
    const firstStill = (await driveStudioProduction(still, DEPS)).enqueued[0]!;
    expect((await runAction(still.db, { ...still.runtime, renderer: undefined }, firstStill)).outcome).toMatchObject({ outcome: "held", reason: "renderer_unavailable" });
    const options = (release: typeof still.release) => ({ hasPasskey: true, timeZone: "UTC", reads: { release, agentGrants: [] } });
    const stillView = await readStudioStageView(withPictures(still.rt), ADDRESS, still.owner, "sources", options(still.release));

    const take = await ownedWorld();
    await stillRoundOpen(take);
    await decide(take.db, take.release, APPROVER, await latestVersion(take.db), { vector: F3_SHOT_IDS.map((shotId) => ({ shotId, decision: "approve" as const })) });
    await setOperationCaps(take.db, {}, 2);
    const firstTake = (await driveStudioProduction(take, DEPS)).enqueued[0]!;
    expect((await runAction(take.db, { ...take.runtime, renderer: undefined }, firstTake)).outcome).toMatchObject({ outcome: "held", reason: "renderer_unavailable" });
    const takeView = await readStudioStageView(withPictures(take.rt), ADDRESS, take.owner, "takes", options(take.release));

    await withBrowser([stillView, takeView], async ({ page, nonLoopbackRequests }) => {
      const requests: { readonly path: string; readonly body: unknown }[] = [];
      await page.route("**/api/studio/productions/*/stages/*/retry", (route) => {
        requests.push({ path: new URL(route.request().url()).pathname, body: route.request().postDataJSON() });
        return route.fulfill({ status: 200, contentType: "application/json", body: "{}" });
      });
      for (const view of [stillView, takeView]) {
        await draw(page, view);
        const button = page.locator('[data-action="try-again"][data-shot="SH01"]');
        expect(await button.isEnabled()).toBe(true);
        expect(await page.locator('.still-card[data-shot="SH01"] [data-starts="try-again"]').textContent()).toContain("No provider charge.");
        const posted = page.waitForResponse((response) => response.url().endsWith(`/stages/${view.stage.id}/retry`) && response.request().method() === "POST");
        await button.click();
        expect((await posted).status()).toBe(200);
      }
      expect(requests.map((request) => request.path.split("/").slice(-2))).toEqual([["sources", "retry"], ["takes", "retry"]]);
      expect(requests.map((request) => Object.keys(request.body as object).sort())).toEqual([["retryId", "shotId"], ["retryId", "shotId"]]);
      expect(nonLoopbackRequests()).toEqual([]);
    });
  }, BROWSER_TIMEOUT_MS);

  test("Sources draws the open still round: one card to a shot, the still pinnable, the sketch tagged, the server's words", async () => {
    await withBrowser([roundView], async (session) => {
      const { page } = session;
      await draw(page, roundView);
      const block = roundView.made.kind === "table" ? roundView.made.blocks.find((item) => item.type === "stills") : undefined;
      if (block === undefined || block.type !== "stills") throw new Error("the round view has no stills block");
      expect(block.round).not.toBeNull();
      expect(block.cards.length).toBeGreaterThan(0);
      expect(block.cards.every((card) => card.still !== null)).toBe(true);
      for (const viewport of STUDIO_VIEWPORTS) {
        await page.setViewportSize(viewport);
        const measured = await measureStudioPage(page, { keyboard: true });
        expect({ viewport, failures: measured.failures }).toEqual({ viewport, failures: [] });
        if (process.env.L_PROD_SCREENSHOT_DIR) await page.screenshot({ path: path.join(process.env.L_PROD_SCREENSHOT_DIR, `sources-${viewport.width}x${viewport.height}.png`), fullPage: true });
        const shown = await page.evaluate(() => ({
          line: document.querySelector(".still-round .still-round-line")?.textContent ?? null,
          label: document.querySelector(".still-round")?.getAttribute("aria-label") ?? null,
          cards: Array.from(document.querySelectorAll<HTMLElement>(".still-card")).map((card) => ({
            shot: card.querySelector("h3")?.textContent ?? null,
            still: card.querySelector<HTMLImageElement>(".still-pair img[data-anchor-artifact]")?.alt ?? null,
            loaded: Array.from(card.querySelectorAll<HTMLImageElement>(".still-pair img")).every((image) => image.complete && image.naturalWidth === 320),
            picker: card.querySelector(".still-pair .region-pick button") !== null,
            word: card.querySelector(".shot-state .stamp")?.textContent ?? null,
            meta: card.querySelector(".meta")?.textContent ?? null,
            contract: Array.from(card.querySelectorAll(".shot-contract dt")).map((term) => term.textContent),
          })),
          overflow: document.documentElement.scrollWidth - innerWidth,
        }));
        expect(shown.label).toBe("Stills");
        expect(shown.line).toBe(block.line);
        expect(shown.overflow).toBeLessThanOrEqual(0);
        expect(shown.cards.map((card) => card.shot)).toEqual(block.cards.map((card) => card.shotId));
        for (const [index, card] of shown.cards.entries()) {
          const sent = block.cards[index]!;
          expect(card.still).toBe(sent.still === null ? null : `${sent.shotId} still`);
          expect(card.loaded).toBe(true);
          expect(card.picker).toBe(sent.still !== null);
          expect(card.word).toBe(sent.word);
          expect(card.meta).toBe(`${sent.tries}. ${sent.source}`);
          expect(card.contract).toEqual(sent.contract.map(([label]) => label));
        }
      }
      expect(session.nonLoopbackRequests()).toEqual([]);
    });
  }, BROWSER_TIMEOUT_MS);

  test("a still sent back shows its earlier stills with the reasons, in a disclosure the keyboard opens", async () => {
    await withBrowser([heldSourcesView], async (session) => {
      const { page } = session;
      const block = heldSourcesView.made.kind === "table" ? heldSourcesView.made.blocks.find((item) => item.type === "stills") : undefined;
      if (block === undefined || block.type !== "stills") throw new Error("the sources view has no stills block");
      const sent = block.cards.find((card) => card.shotId === "SH03")!;
      expect(sent.earlier.length).toBeGreaterThan(0);
      await page.setViewportSize({ width: 1440, height: 900 });
      await draw(page, heldSourcesView);
      const card = page.locator('.still-card[data-shot="SH03"]');
      expect(await card.locator(".still-earlier summary").textContent()).toBe(`Sent back before (${sent.earlier.length})`);
      expect(await card.locator(".still-earlier li").first().isVisible()).toBe(false);
      await card.locator(".still-earlier summary").focus();
      await page.keyboard.press("Enter");
      expect(await card.locator(".still-earlier").evaluate((element) => ({ open: (element as HTMLDetailsElement).open, focused: document.activeElement?.tagName ?? null }))).toEqual({ open: true, focused: "SUMMARY" });
      // The identity eases a disclosure open (::details-content), so the list is read once its height has arrived.
      await card.locator(".still-earlier li").first().waitFor({ state: "visible" });
      expect(await card.locator(".still-earlier li p").allTextContents()).toEqual(sent.earlier.map((item) => `Sent back on ${item.date}: ${item.reason}`));
      expect(await card.locator(".still-earlier li img").evaluateAll((images) => images.every((image) => (image as HTMLImageElement).complete && (image as HTMLImageElement).naturalWidth === 320))).toBe(true);
      expect(await card.locator(".shot-state .stamp").textContent()).toBe(sent.word);
      expect(await card.locator(".shot-state-line").textContent()).toBe(sent.line);
      for (const viewport of STUDIO_VIEWPORTS) {
        await page.setViewportSize(viewport);
        expect({ viewport, failures: (await measureStudioPage(page, { keyboard: true })).failures }).toEqual({ viewport, failures: [] });
        if (process.env.L_PROD_SCREENSHOT_DIR) await page.screenshot({ path: path.join(process.env.L_PROD_SCREENSHOT_DIR, `sources-sent-back-${viewport.width}x${viewport.height}.png`), fullPage: true });
      }
    });
  }, BROWSER_TIMEOUT_MS);

  test("Shot review's escalation: each choice its button and line, a press prepares Choose with its id, a refusal says why", async () => {
    await withBrowser([escalationView], async (session, sent) => {
      const { page } = session;
      if (escalationView.call.kind !== "decide" || escalationView.call.choices == null) throw new Error("the escalation view offers no choices");
      const choices = escalationView.call.choices;
      await page.setViewportSize({ width: 1440, height: 900 });
      await draw(page, escalationView);
      expect(await page.locator(".stage-call .call-heading").textContent()).toBe(escalationView.call.heading ?? null);
      const drawn = await page.locator(".stage-call .choices button[data-choice]").evaluateAll((buttons) => buttons.map((button) => ({ id: button.getAttribute("data-choice"), label: button.textContent, disabled: (button as HTMLButtonElement).disabled })));
      expect(drawn.map(({ id, label }) => ({ id, label }))).toEqual(choices.map((choice) => ({ id: choice.id, label: choice.label })));
      for (const choice of choices) {
        expect(await page.locator(".stage-call .choices").innerText()).toContain(choice.line);
        if (choice.why !== null) expect(await page.locator(".stage-call .choices").innerText()).toContain(choice.why);
      }
      const model = choices.find((choice) => choice.enabled && choice.id.startsWith("model:"));
      if (model === undefined) throw new Error("no model choice is open");
      expect(model.line).toMatch(/^At most \$[\d.]+ on your keys\. Two tries\.$/);
      const button = page.locator(`.stage-call button[data-choice="${model.id}"]`);
      await button.focus();
      await page.keyboard.press("Enter");
      await page.waitForSelector(".stage-call .call-alert:not([hidden])");
      expect(sent).toEqual([{ path: `/api/studio/productions/${encodeURIComponent(escalationView.productionId)}/stages/shot-review/calls/prepare`, body: { viewDigest: escalationView.viewDigest, call: "choose", choice: model.id, tz: expect.any(String) } }]);
      expect(await page.locator(".stage-call .call-alert").textContent()).toBe("That choice is not open for this shot any more. Reload and choose again.");
      for (const viewport of STUDIO_VIEWPORTS) {
        await page.setViewportSize(viewport);
        expect({ viewport, failures: (await measureStudioPage(page, { keyboard: true })).failures }).toEqual({ viewport, failures: [] });
        if (process.env.L_PROD_SCREENSHOT_DIR) await page.screenshot({ path: path.join(process.env.L_PROD_SCREENSHOT_DIR, `shot-review-choices-${viewport.width}x${viewport.height}.png`), fullPage: true });
      }
    });
  }, BROWSER_TIMEOUT_MS);

  test("Shot review's aside follows the player's selected clip and says how to fill it until one is selected", async () => {
    await withBrowser([escalationView], async (session) => {
      const { page } = session;
      const block = escalationView.made.kind === "player" || escalationView.made.kind === "table" ? escalationView.made.blocks.find((item) => item.type === "shot-details") : undefined;
      if (block === undefined || block.type !== "shot-details") throw new Error("the Shot review view has no shot details");
      const shot = block.shots.find((item) => item.shotId === "SH01")!;
      const payload: unknown = escalationView;
      const details: unknown = block;
      const read = await page.evaluate(async ({ view, block, asideUrl }) => {
        // Served by this test outside the runner's module graph, so it loads by address.
        const { shotAside } = (await import(asideUrl)) as { shotAside: (view: unknown, block: unknown, player: HTMLElement) => HTMLElement };
        const player = document.createElement("div");
        const aside = shotAside(view, block, player);
        document.getElementById("main")?.replaceChildren(player, aside);
        const before = aside.textContent;
        player.dispatchEvent(new CustomEvent("player:select", { detail: { kind: "timeline", track: "V1", item: "SH01" }, bubbles: true }));
        const after = { h3: aside.querySelector("h3")?.textContent ?? null, figcaption: aside.querySelector("figcaption")?.textContent ?? null, heads: Array.from(aside.querySelectorAll("h4")).map((head) => head.textContent), live: aside.getAttribute("aria-live"), id: aside.id };
        player.dispatchEvent(new CustomEvent("player:select", { detail: null, bubbles: true }));
        return { before, after, cleared: aside.textContent };
      }, { view: payload, block: details, asideUrl: "/l-prod-test/aside.js" });
      expect(read.before).toBe("Select a clip in the timeline to see what its shot has to show.");
      expect(read.after.h3).toBe("SH01: what the shot has to show");
      expect(read.after.figcaption).toBe(shot.still === null ? null : "The approved still");
      expect(read.after.heads).toEqual([...(shot.checks.length === 0 ? [] : ["What the checks found"]), "What the picture reviewer read"]);
      expect(read.after.live).toBe("polite");
      expect(read.after.id).toBe("shot-aside");
      expect(read.cleared).toBe("Select a clip in the timeline to see what its shot has to show.");
    });
  }, BROWSER_TIMEOUT_MS);

  test("the player's own shot panel stays where no aside is mounted (a scoped view) and gives way where the aside is", async () => {
    await withBrowser([], async (session) => {
      const read = await session.page.evaluate(() => {
        const main = document.getElementById("main");
        if (main === null) throw new Error("the page has no main");
        const page = document.createElement("div");
        page.className = "stage-page";
        page.dataset["stage"] = "shot-review";
        const panel = document.createElement("div");
        panel.className = "player-shot-details";
        panel.textContent = "The player's own shot panel";
        page.append(panel);
        main.replaceChildren(page);
        const alone = getComputedStyle(panel).display;
        const aside = document.createElement("div");
        aside.className = "shot-aside";
        page.append(aside);
        return { alone, withAside: getComputedStyle(panel).display };
      });
      expect(read.alone).not.toBe("none");
      expect(read.withAside).toBe("none");
    });
  }, BROWSER_TIMEOUT_MS);

  test("a still whose tries are used names Shot review, and the name opens it; on Shot review itself it stays words", async () => {
    await withBrowser([], async (session) => {
      const exhausted = studioStillCardWords({ gate: "held", stillMade: true, approvedBy: null, approvedOn: null, round: null, exhausted: true, heldLine: null, failedWords: null });
      const stages = { sources: { ...escalationView, stage: { ...escalationView.stage, id: "sources" } } as unknown, shotReview: escalationView as unknown };
      const read = await session.page.evaluate(async ({ words, stages, blocksUrl }) => {
        // Served by this test outside the runner's module graph, so it loads by address.
        const { shotState } = (await import(blocksUrl)) as { shotState: (view: unknown, stamp: string, word: string, line: string) => HTMLElement };
        const onSources = shotState(stages.sources, words.stamp, words.word, words.line);
        const onShotReview = shotState(stages.shotReview, words.stamp, words.word, words.line);
        const link = onSources.querySelector("a");
        return { text: onSources.textContent, href: link?.getAttribute("href") ?? null, label: link?.textContent ?? null, linksOnShotReview: onShotReview.querySelectorAll("a").length };
      }, { words: exhausted, stages, blocksUrl: "/l-prod-test/blocks.js" });
      expect(read.text).toBe(`${exhausted.word}${exhausted.line}`);
      expect(read.label).toBe("Shot review");
      expect(read.href).toBe(`/studio/${encodeURIComponent(escalationView.productionId)}/shot-review`);
      expect(read.linksOnShotReview).toBe(0);
    });
  }, BROWSER_TIMEOUT_MS);
});
