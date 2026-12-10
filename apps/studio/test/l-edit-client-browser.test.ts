import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readdir } from "node:fs/promises";
import type { Server } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Page } from "playwright";
import { STUDIO_LOUDNESS_STANDARDS } from "../../../packages/core/src/studio/loudness-standards.ts";
import { MemoryStateDatabase } from "../../../packages/pipeline/src/hosted/memory-state.ts";
import { ensureStudioTitle } from "../../../packages/pipeline/src/hosted/studio/commission.ts";
import { chooseProgramLoudness } from "../../../packages/pipeline/src/hosted/studio/editorial/loudness.ts";
import { STUDIO_GATE_RELEASE } from "../../../packages/pipeline/src/hosted/studio/release-data.ts";
import { readStudioStageView, type StudioProductionFrameView, type StudioStageView } from "../../../packages/pipeline/src/hosted/studio/stage-view.ts";
import { seedStudioStarter } from "../../../packages/pipeline/src/hosted/studio/starter.ts";
import { openBrowserSession, type BrowserSession } from "../proof/browser.ts";
import { measureStudioPage, STUDIO_VIEWPORTS } from "../proof/measure.ts";
import { createStudioServer, studioRuntimeOf } from "../server/app.ts";
import { accountPath } from "../server/identity.ts";
import { openSession } from "../server/session.ts";
import { loadStudioBundle, studioStaticRoutes } from "../server/static.ts";
import { testBundleDirectory } from "./bundle.ts";
import { closeServer, listenLoopback, testDeps } from "./support.ts";

/*
 * The editorial and finishing stages' client (L-EDIT 6.7, 6.11): Mix's loudness choice drawn by the real stage screen in the
 * production's frame from the view the server builds for a seeded production, before and after the owner chooses, as an
 * invited person sees it, and a failed render's Try again. The page's writes are answered here; nothing leaves loopback.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const WEB = path.join(here, "../web");
const BROWSER_TIMEOUT_MS = 900_000;
const ACCOUNT_ID = "acct_LEDITCLIENTABCDEFGHIJKLMNO";
const EMAIL = "owner@example.com";
const OWNER = "acct_l_edit_client_owner";
const ADDRESS = { accountId: OWNER, productionId: "l-edit-client" };
const PERSON = { kind: "person" as const, accountId: OWNER };
const MODULES = { stage: "screens/stage.ts", rail: "frame/rail.ts" } as const;
type ModuleName = keyof typeof MODULES;

function frameOf(view: StudioStageView): StudioProductionFrameView {
  return {
    viewer: { kind: "owner" }, productionId: view.productionId, title: "Loudness", scope: "Episode · factual essay", waiting: view.stage.id, paused: false, followOn: 0,
    spend: { spentMicros: 0, reservedMicros: 0, budgetMicros: null, leftMicros: null, line: "No spending limit set. Nothing can be spent until you set one." },
    phases: [{ id: "finishing", name: "Finishing", number: "09", stages: [
      { id: "picture", label: "Color", purpose: "The picture graded.", stamp: "pending", word: "Not started" },
      { id: "mix", label: "Mix", purpose: "Narration, music and sound balanced into the final soundtrack.", stamp: "pending", word: "Not started" },
    ] }],
  } as unknown as StudioProductionFrameView;
}

const label = (option: { name: string; targetLufs: number; maxTruePeakDbfs: number }) => `${option.name}: ${option.targetLufs} LUFS, loudest peak ${option.maxTruePeakDbfs} dB`;

describe("Mix's loudness choice and a failed render in the browser", () => {
  const modules = new Map<ModuleName, string>();
  let server: Server;
  let origin = "";
  let token = "";
  let sheet = "";
  let unchosen: StudioStageView;
  let chosen: StudioStageView;

  beforeAll(async () => {
    const db = new MemoryStateDatabase();
    const now = Date.now();
    await db.transaction(async (tx) => {
      tx.create(accountPath(ACCOUNT_ID), { format: "studio-account-v1", email: EMAIL, createdAt: now });
      token = openSession(tx, { accountId: ACCOUNT_ID, email: EMAIL, origin: "email_code", now, fresh: true });
    });
    const directory = await testBundleDirectory();
    sheet = (await readdir(directory)).find((name) => /^l-edit-[a-f0-9]{64}\.css$/.test(name)) ?? "";
    const bundle = await loadStudioBundle(directory);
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
    // The views are the server's own, read for a seeded production before and after its owner chooses a standard.
    const world = new MemoryStateDatabase();
    await seedStudioStarter(world, ADDRESS, PERSON, { clock: () => now });
    await ensureStudioTitle(world, ADDRESS, "Loudness");
    const rt = studioRuntimeOf(testDeps({ db: world }));
    const options = { hasPasskey: true, timeZone: "UTC", reads: { release: rt.release ?? STUDIO_GATE_RELEASE(), agentGrants: [] } };
    unchosen = await readStudioStageView(rt, ADDRESS, PERSON, "mix", options);
    await chooseProgramLoudness(rt, ADDRESS, { person: PERSON, viewDigest: unchosen.viewDigest, standard: STUDIO_LOUDNESS_STANDARDS.standards[0]!.id });
    chosen = await readStudioStageView(rt, ADDRESS, PERSON, "mix", options);
  }, BROWSER_TIMEOUT_MS);

  afterAll(async () => {
    if (server !== undefined) await closeServer(server);
  });

  interface Sent { readonly path: string; readonly body: unknown }

  async function withBrowser<T>(answers: readonly { status: number; body: unknown }[], body: (session: BrowserSession, sent: Sent[]) => Promise<T>): Promise<T> {
    const session = await openBrowserSession();
    const sent: Sent[] = [];
    try {
      await session.context.addCookies([{ name: "baklot-studio", value: token, url: origin }]);
      await session.page.route("**/l-edit-test/*.js", (route) => {
        const text = modules.get(path.basename(new URL(route.request().url()).pathname, ".js") as ModuleName);
        return text === undefined ? route.fulfill({ status: 404, body: "" }) : route.fulfill({ contentType: "text/javascript", body: text });
      });
      await session.page.route(/\/api\/studio\/productions\/[^/]+\/(?:loudness|stages\/[a-z-]+\/render)(?:\?.*)?$/, (route) => {
        sent.push({ path: new URL(route.request().url()).pathname, body: route.request().postDataJSON() as unknown });
        const answer = answers[Math.min(sent.length - 1, answers.length - 1)] ?? { status: 200, body: {} };
        return route.fulfill({ status: answer.status, contentType: "application/json", body: JSON.stringify(answer.body) });
      });
      await session.page.goto(`${origin}/studio`, { waitUntil: "load" });
      await session.page.waitForFunction(() => document.querySelector("main")?.dataset.ready === "true", undefined, { timeout: 20_000 });
      return await body(session, sent);
    } finally {
      await session.close();
    }
  }

  /** Draws the stage page from a view inside the production's frame, with the editorial sheet in, as main.ts draws a stage. */
  async function draw(page: Page, view: StudioStageView): Promise<void> {
    const payload: unknown = view;
    const frame: unknown = frameOf(view);
    await page.evaluate(async ({ view, frame, stageId, stageUrl, railUrl, sheetUrl }) => {
      if (document.querySelector(`link[href="${sheetUrl}"]`) === null) {
        const link = document.createElement("link");
        link.rel = "stylesheet";
        link.href = sheetUrl;
        const { promise: loaded, resolve } = Promise.withResolvers<void>();
        link.addEventListener("load", () => resolve(), { once: true });
        document.head.append(link);
        await loaded;
      }
      // Served by this test outside the runner's module graph, so the modules load by address.
      const { stageScreen } = (await import(stageUrl)) as { stageScreen: (view: unknown, session: unknown, actions: unknown) => HTMLElement };
      const { frameShell } = (await import(railUrl)) as { frameShell: (frame: unknown, stageId: string, content: HTMLElement, showPaused: boolean, pause: unknown) => HTMLElement };
      const main = document.getElementById("main");
      if (main === null) throw new Error("the page has no main");
      const stage = stageScreen(view, { accountId: "acct_stub", email: "owner@example.com", standing: "owner", fresh: true, csrfToken: "csrf-stub" }, { reload: async () => { document.body.dataset.reloaded = "true"; }, go: () => undefined });
      main.replaceChildren(frameShell(frame, stageId, stage, false, { csrfToken: () => "csrf-stub", paused: () => undefined, leave: () => undefined }));
      main.dataset.screen = stageId;
      window.scrollTo(0, 0);
    }, { view: payload, frame, stageId: view.stage.id, stageUrl: "/l-edit-test/stage.js", railUrl: "/l-edit-test/rail.js", sheetUrl: `/${sheet}` });
  }

  async function measured(page: Page, name: string): Promise<void> {
    for (const viewport of STUDIO_VIEWPORTS) {
      await page.setViewportSize(viewport);
      expect({ viewport, failures: (await measureStudioPage(page, { keyboard: true })).failures }).toEqual({ viewport, failures: [] });
      if (process.env.L_EDIT_SCREENSHOT_DIR && (viewport.width === 1440 || viewport.width === 390)) {
        await page.screenshot({ path: path.join(process.env.L_EDIT_SCREENSHOT_DIR, `${name}-${viewport.width}x${viewport.height}.png`), fullPage: true });
      }
    }
  }

  test("the owner chooses among the server's standards in a fieldset whose legend is the heading, and the choice posts the view digest", async () => {
    expect(sheet).not.toBe("");
    const standards = unchosen.loudness?.standards ?? [];
    expect(standards.length).toBe(STUDIO_LOUDNESS_STANDARDS.standards.length);
    await withBrowser([{ status: 409, body: { error: "loudness_fixed" } }, { status: 400, body: { error: "invalid_standard" } }, { status: 200, body: { policyVersion: 2 } }], async ({ page, nonLoopbackRequests }, sent) => {
      await page.setViewportSize({ width: 1440, height: 900 });
      await draw(page, unchosen);
      const shown = await page.evaluate(() => {
        const section = document.querySelector("section.loudness-choice");
        return {
          heading: section?.querySelector("fieldset > legend > h2")?.textContent ?? null,
          lead: section?.querySelector("fieldset > p")?.textContent ?? null,
          labels: Array.from(section?.querySelectorAll("fieldset label") ?? [], (item) => item.textContent),
          radios: Array.from(section?.querySelectorAll<HTMLInputElement>("fieldset input[type=radio]") ?? [], (input) => ({ value: input.value, named: input.labels?.[0]?.textContent ?? null })),
          button: section?.querySelector("button.lit[data-primary]")?.textContent ?? null,
          styled: section === null ? -1 : section.querySelectorAll("[style]").length + (section.hasAttribute("style") ? 1 : 0),
          owner: document.querySelector(".loudness-owner") !== null,
        };
      });
      expect(shown).toEqual({
        heading: "How loud it plays",
        lead: "Choose the standard this film is mixed to. The mix agent mixes to it and a tool measures the mix against it.",
        labels: standards.map(label), radios: standards.map((option) => ({ value: option.id, named: label(option) })),
        button: "Use this standard", styled: 0, owner: false,
      });
      await measured(page, "mix-choose");
      await page.setViewportSize({ width: 1440, height: 900 });
      // Nothing chosen: said under the button, and nothing is sent.
      await page.click("section.loudness-choice button[data-primary]");
      expect(await page.textContent(".loudness-status")).toBe("Choose one of the standards.");
      expect(sent).toEqual([]);
      await page.click(`label[for="loudness-${standards[0]!.id}"]`);
      for (const words of ["The mix has been made, so this standard stays.", "Choose one of the standards."]) {
        await page.click("section.loudness-choice button[data-primary]");
        await page.waitForFunction((text) => document.querySelector(".loudness-status")?.textContent === text, words);
      }
      await page.click("section.loudness-choice button[data-primary]");
      await page.waitForFunction(() => document.body.dataset.reloaded === "true");
      const body = { viewDigest: unchosen.viewDigest, standard: standards[0]!.id };
      const route = `/api/studio/productions/${ADDRESS.productionId}/loudness`;
      expect(sent).toEqual([{ path: route, body }, { path: route, body }, { path: route, body }]);
      expect(nonLoopbackRequests()).toEqual([]);
    });
  }, BROWSER_TIMEOUT_MS);

  test("once a standard is chosen, the page says what the film is mixed to; anyone but the owner reads that the owner chooses", async () => {
    const first = STUDIO_LOUDNESS_STANDARDS.standards[0]!;
    expect(chosen.loudness?.chosen).toEqual({ id: first.id, name: first.name, targetLufs: first.targetLufs, maxTruePeakDbfs: first.maxTruePeakDbfs });
    const member = { ...unchosen, viewer: { kind: "member", role: "delegate" }, loudness: { ...unchosen.loudness!, canChoose: false } } as unknown as StudioStageView;
    await withBrowser([], async ({ page }, sent) => {
      await page.setViewportSize({ width: 1440, height: 900 });
      await draw(page, chosen);
      expect(await page.textContent(".stage-made .loudness-chosen")).toBe(`Mixed to ${label(first)}.`);
      expect(await page.locator("section.loudness-choice, .stage-made fieldset, .stage-made input[type=radio]").count()).toBe(0);
      await measured(page, "mix-chosen");
      await page.setViewportSize({ width: 1440, height: 900 });
      await draw(page, member);
      expect(await page.textContent(".stage-made .loudness-owner")).toBe("The owner chooses how loud the film plays.");
      expect(await page.locator("section.loudness-choice, .stage-made fieldset, .stage-made input[type=radio], .stage-made button[data-primary]").count()).toBe(0);
      await measured(page, "mix-member");
      expect(sent).toEqual([]);
    });
  }, BROWSER_TIMEOUT_MS);

  test("a failed render says why in the words of 6.11, and Try again posts the stage's render route with its view digest", async () => {
    const line = "The cut could not be rendered. A file this needs is missing.";
    const failed = {
      ...chosen,
      made: {
        kind: "player", madeBy: { maker: { kind: "unknown", label: "Maker not recorded" }, at: null }, blocks: [],
        player: { stageId: "mix", title: "The cut", focus: "sound", emphasize: [], shotDetails: false, range: null, current: 1, timelines: [], pins: [], state: "failed", line, records: [] },
        render: { renderId: `render_${"0".repeat(32)}`, state: "failed" },
      },
    } as unknown as StudioStageView;
    await withBrowser([{ status: 200, body: { renderIds: [`render_${"0".repeat(32)}`], started: true } }], async ({ page }, sent) => {
      await page.setViewportSize({ width: 1440, height: 900 });
      await draw(page, failed);
      expect(await page.textContent(".made-player .made-error [role=alert]")).toBe(line);
      await measured(page, "render-failed");
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.click('.made-player button[data-action="render-again"]');
      await page.waitForFunction(() => document.body.dataset.reloaded === "true");
      expect(sent).toEqual([{ path: `/api/studio/productions/${ADDRESS.productionId}/stages/mix/render`, body: { viewDigest: failed.viewDigest, retryFailed: true } }]);
    });
  }, BROWSER_TIMEOUT_MS);

  test("a failed input measurement offers Try again in the waiting call region", async () => {
    const line = "The studio could not measure the files. The studio's render worker did not answer.";
    const failed = { ...chosen, made: { kind: "nothing", text: "Nothing here yet." },
      call: { kind: "waiting", line, question: null, target: null, invite: null, links: [], renderRetry: true } } as unknown as StudioStageView;
    await withBrowser([{ status: 200, body: { renderIds: [`render_${"1".repeat(32)}`], started: true } }], async ({ page }, sent) => {
      await page.setViewportSize({ width: 1440, height: 900 });
      await draw(page, failed);
      expect(await page.textContent(".stage-call .call-question")).toBe(line);
      await page.click('.stage-call button[data-action="render-again"]');
      await page.waitForFunction(() => document.body.dataset.reloaded === "true");
      expect(sent).toEqual([{ path: `/api/studio/productions/${ADDRESS.productionId}/stages/mix/render`,
        body: { viewDigest: failed.viewDigest, retryFailed: true } }]);
    });
  }, BROWSER_TIMEOUT_MS);
});
