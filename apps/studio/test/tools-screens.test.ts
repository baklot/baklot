import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import type { Server } from "node:http";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Page } from "playwright";
import { MemoryStateDatabase } from "../../../packages/pipeline/src/hosted/memory-state.ts";
import { loadStudioTechniqueRegistry } from "../../../packages/pipeline/src/hosted/studio/techniques.ts";
import { studioTechniqueView, type StudioTechniqueView, type StudioToolsView, type StudioToolView } from "../../../packages/pipeline/src/hosted/studio/tool-views.ts";
import { openBrowserSession, type BrowserSession } from "../proof/browser.ts";
import { measureStudioPage, type StudioViewport } from "../proof/measure.ts";
import { settleStudioPage } from "../proof/settle.ts";
import { createStudioServer } from "../server/app.ts";
import { accountPath, identityPath, type StudioIdentityRecord } from "../server/identity.ts";
import { toolsRoutes } from "../server/routes/tools.ts";
import { openSession } from "../server/session.ts";
import { loadStudioBundle, studioStaticRoutes } from "../server/static.ts";
import { testBundleDirectory } from "./bundle.ts";
import { closeServer, listenLoopback, loopbackRequest, testDeps } from "./support.ts";

/*
 * The Tools screens (L-AGENTS 6.5) draw what the tools routes answer. The real route module runs over the shipped registries
 * with a real browser session; the page is the built studio, signed in, and each screen module is built on its own and
 * drawn into the page's main, the way the rail's test serves its module. Routing the three client paths and their API calls
 * is the wiring slice's: these tests read each view from the route the screen is for.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const WEB = path.join(here, "../web");
const VOCABULARY = path.join(here, "../../../docs/plans/identity/proof/vocabulary.mjs");
const BROWSER_TIMEOUT_MS = 900_000;
const ACCOUNT_ID = "acct_ABCDEFGHIJKLMNOPQRSTUVWXYZ";
const EMAIL = "owner@example.com";
/** The five widths the designer's acceptance names (L-AGENTS 8, S1 and V2). */
const VIEWPORTS: readonly StudioViewport[] = [
  { width: 1440, height: 900 },
  { width: 1024, height: 768 },
  { width: 768, height: 1024 },
  { width: 390, height: 844 },
  { width: 360, height: 740 },
];
const NOTICE = "Its controls are not confirmed yet, so a person is the check.";

type ScreenName = "tools" | "tool" | "technique";
const SCREENS: Readonly<Record<ScreenName, { readonly file: string; readonly exported: string }>> = {
  tools: { file: "screens/tools.ts", exported: "toolsScreen" },
  tool: { file: "screens/tool.ts", exported: "toolScreen" },
  technique: { file: "screens/technique.ts", exported: "techniqueScreen" },
};

interface Vocabulary {
  banned(text: string): string[];
  visibleWords(page: Page): Promise<string>;
}

describe("tools screens' source", () => {
  test("the three screens type in none of section 6.5's words: every title, line, tag and notice comes from the server", async () => {
    // Section 6.5's words, each computed by the server (tool-views.ts). A screen that typed one in would print it whatever
    // the registry says.
    const serverWords = [
      "The software the studio runs on its own servers. When a tool can do the job, the studio uses it before any model.",
      "Named ways of making a thing, chaining tools and models. Each says what it guarantees and how that is checked.",
      "Tools only", "Tools and a model", "Used on ", "Used in the shared library", "and the shared library",
      "Runs on", "Commercial work", "Not confirmed. ", "Not allowed",
      "What the studio uses it for", "What it is never used for", "How it runs", "What the studio runs", "Stages that use it", "Techniques that use it",
      "Licence: ", "How it works", "You decide.", "What it guarantees", "Checked by: ", NOTICE, "Where the studio uses it", "Never used for",
      "The studio cannot use this technique yet.",
    ];
    for (const screen of Object.values(SCREENS)) {
      const text = await readFile(path.join(WEB, screen.file), "utf8");
      expect({ file: screen.file, typed: serverWords.filter((words) => text.includes(words)) }).toEqual({ file: screen.file, typed: [] });
    }
  });
});

describe("tools screens in the browser", () => {
  const registry = loadStudioTechniqueRegistry();
  const modules = new Map<ScreenName, string>();
  let vocabulary: Vocabulary;
  let server: Server;
  let port = 0;
  let origin = "";
  let token = "";

  beforeAll(async () => {
    const db = new MemoryStateDatabase();
    const now = Date.now();
    await db.transaction(async (tx) => {
      tx.create(accountPath(ACCOUNT_ID), { format: "studio-account-v1", email: EMAIL, createdAt: now });
      tx.create<StudioIdentityRecord>(identityPath(EMAIL), { format: "studio-identity-v1", accountId: ACCOUNT_ID, email: EMAIL, createdAt: now });
      token = openSession(tx, { accountId: ACCOUNT_ID, email: EMAIL, origin: "email_code", now, fresh: true });
    });
    const bundle = await loadStudioBundle(await testBundleDirectory());
    // The tools routes as the wiring slice mounts them: an extra module replaces a production route with the same path.
    const deps = testDeps({ db });
    // A person's session is honoured only while its address is admitted: this person is on the owner list.
    (deps.config.accounts as string[]).push(EMAIL);
    server = createStudioServer(deps, [studioStaticRoutes(bundle), toolsRoutes()]);
    port = await listenLoopback(server);
    origin = `http://127.0.0.1:${port}`;
    for (const [name, screen] of Object.entries(SCREENS) as [ScreenName, (typeof SCREENS)[ScreenName]][]) {
      const built = await Bun.build({ entrypoints: [path.join(WEB, screen.file)], target: "browser", format: "esm" });
      const output = built.outputs[0];
      if (!built.success || output === undefined) throw new Error(`could not build ${screen.file}`);
      modules.set(name, await output.text());
    }
    // The banned words are the identity proof's own JavaScript module, which carries no type declarations; the typechecker
    // admits no .mjs without them, so it is loaded at run time by its file address.
    vocabulary = (await import(pathToFileURL(VOCABULARY).href)) as Vocabulary;
  }, BROWSER_TIMEOUT_MS);

  afterAll(async () => {
    if (server !== undefined) await closeServer(server);
  });

  async function withBrowser<T>(body: (session: BrowserSession) => Promise<T>): Promise<T> {
    const session = await openBrowserSession();
    try {
      await session.context.addCookies([{ name: "baklot-studio", value: token, url: origin }]);
      await session.page.route("**/tools-screen-test/*.js", (route) => {
        const name = path.basename(new URL(route.request().url()).pathname, ".js") as ScreenName;
        const body = modules.get(name);
        return body === undefined ? route.fulfill({ status: 404, body: "" }) : route.fulfill({ contentType: "text/javascript", body });
      });
      return await body(session);
    } finally {
      await session.close();
    }
  }

  /** The route's answer, read by the test over loopback with the same session the page holds. */
  async function routeView<T>(apiPath: string): Promise<T> {
    const reply = await loopbackRequest(port, { method: "GET", path: apiPath, headers: { accept: "application/json", cookie: `baklot-studio=${token}` } });
    if (reply.status !== 200) throw new Error(`${apiPath}: http ${reply.status} ${reply.body}`);
    return JSON.parse(reply.body) as T;
  }

  /**
   * Opens the signed-in studio, then draws one screen into its main from a view: the one the page reads from `source` (an
   * API path), or the view given. Returns the view the screen was drawn from.
   */
  async function show(page: Page, screen: ScreenName, source: string | { readonly view: unknown }): Promise<unknown> {
    await page.goto(`${origin}/studio`, { waitUntil: "load" });
    await page.waitForFunction(() => document.querySelector("main")?.dataset.ready === "true", undefined, { timeout: 20_000 });
    return page.evaluate(
      async ({ moduleUrl, exported, name, apiPath, given }) => {
        // The test builds and serves this module to the browser, outside the runner's module graph.
        const module = (await import(moduleUrl)) as Record<string, (view: unknown) => HTMLElement>;
        const draw = module[exported];
        const main = document.getElementById("main");
        if (draw === undefined || main === null) throw new Error("the screen module or the page's main is missing");
        let view = given;
        if (apiPath !== null) {
          const response = await fetch(apiPath, { headers: { accept: "application/json" } });
          if (!response.ok) throw new Error(`${apiPath}: http ${response.status}`);
          view = (await response.json()) as unknown;
        }
        main.replaceChildren(draw(view));
        main.dataset.screen = name;
        window.scrollTo(0, 0);
        return view;
      },
      { moduleUrl: `/tools-screen-test/${screen}.js`, exported: SCREENS[screen].exported, name: screen, apiPath: typeof source === "string" ? source : null, given: typeof source === "string" ? null : source.view },
    );
  }

  function readTool(page: Page) {
    return page.evaluate(() => {
      const text = (node: Element | null | undefined): string | null => node?.textContent ?? null;
      const details = document.querySelector<HTMLDetailsElement>("main .body-pane > details");
      return {
        title: text(document.querySelector("main h1")),
        lead: text(document.querySelector("main .screen-head .lead")),
        facts: Array.from(document.querySelectorAll("main .facts-pane .rule")).map((rule) => [text(rule.querySelector("dt")), text(rule.querySelector("dd"))]),
        parts: Array.from(document.querySelectorAll("main .body-pane > .part")).map((part) => ({
          title: text(part.querySelector(":scope > h2")),
          rows: Array.from(part.querySelectorAll(":scope > ul > li, :scope > ol > li, :scope > p")).map((row) => {
            const code = row.querySelector(":scope > code");
            return code === null ? row.textContent : `${code.textContent} | ${text(row.querySelector(":scope > p"))}`;
          }),
          links: Array.from(part.querySelectorAll("a[href]")).map((link) => `${link.textContent} -> ${link.getAttribute("href")}`),
        })),
        details: details === null ? null : { summary: text(details.querySelector("summary")), line: text(details.querySelector(":scope > p")), open: details.open },
      };
    });
  }

  function expectedTool(view: StudioToolView) {
    const parts: { title: string; rows: string[]; links: string[] }[] = [];
    if (view.usedFor.length > 0) parts.push({ title: view.usedForTitle, rows: [...view.usedFor], links: [] });
    if (view.neverFor.length > 0) parts.push({ title: view.neverForTitle, rows: [...view.neverFor], links: [] });
    if (view.howItRuns !== null) parts.push({ title: view.howItRunsTitle, rows: [view.howItRuns], links: [] });
    if (view.commands.length > 0) parts.push({ title: view.commandsTitle, rows: view.commands.map((command) => `${command.command} | ${command.does}`), links: [] });
    if (view.stages.length > 0) parts.push({ title: view.stagesTitle, rows: [...view.stages], links: [] });
    if (view.techniques.length > 0) {
      parts.push({ title: view.techniquesTitle, rows: view.techniques.map((technique) => technique.name), links: view.techniques.map((technique) => `${technique.name} -> ${technique.path}`) });
    }
    return {
      title: view.title,
      lead: view.lead,
      facts: view.facts.map((fact) => [fact.label, fact.value]),
      parts,
      details: view.detail.licence === null ? null : { summary: "Details", line: view.detail.licence, open: false },
    };
  }

  function readTechnique(page: Page) {
    return page.evaluate(() => {
      const text = (node: Element | null | undefined): string | null => node?.textContent ?? null;
      const links = (node: Element) => Array.from(node.querySelectorAll("a[href]")).map((link) => ({ text: link.textContent, path: link.getAttribute("href") }));
      return {
        title: text(document.querySelector("main h1")),
        lead: text(document.querySelector("main .screen-head .lead")),
        tag: text(document.querySelector("main .screen-head .tag")),
        availability: text(document.querySelector("main .screen-head .meta")),
        titles: Array.from(document.querySelectorAll("main .body-pane > .part > h2")).map((title) => title.textContent),
        steps: Array.from(document.querySelectorAll("main .steps > li")).map((step) => ({ line: step.textContent, links: links(step) })),
        guarantees: Array.from(document.querySelectorAll("main .guarantees > li")).map((item) => {
          const check = item.querySelector(":scope > .meta");
          return {
            state: item.getAttribute("data-state"),
            says: text(item.querySelector(":scope > p:first-child")),
            check: { line: text(check), links: check === null ? [] : links(check) },
            notice: text(item.querySelector(":scope > .person-check")),
          };
        }),
        stages: Array.from(document.querySelectorAll("main .label-row > li")).map((label) => label.textContent),
        neverFor: Array.from(document.querySelectorAll("main #technique-never-title ~ .plain-list > li")).map((line) => line.textContent),
      };
    });
  }

  function expectedTechnique(view: StudioTechniqueView) {
    return {
      title: view.title,
      lead: view.lead,
      tag: view.tag,
      availability: view.availability,
      titles: [
        ...(view.steps.length > 0 ? [view.stepsTitle] : []),
        ...(view.guarantees.length > 0 ? [view.guaranteesTitle] : []),
        ...(view.stages.length > 0 ? [view.stagesTitle] : []),
        ...(view.neverFor.length > 0 ? [view.neverForTitle] : []),
      ],
      steps: view.steps.map((step) => ({ line: step.line, links: step.links.map((link) => ({ text: link.text, path: link.path })) })),
      guarantees: view.guarantees.map((guarantee) => ({
        state: guarantee.state,
        says: guarantee.says,
        check: { line: guarantee.check.line, links: guarantee.check.links.map((link) => ({ text: link.text, path: link.path })) },
        notice: guarantee.notice,
      })),
      stages: [...view.stages],
      neverFor: [...view.neverFor],
    };
  }

  test(
    "Tools prints every tool and technique the route sends, in its words, and links only those",
    async () => {
      await withBrowser(async (session) => {
        await session.page.setViewportSize({ width: 1440, height: 900 });
        const view = (await show(session.page, "tools", "/api/studio/tools")) as StudioToolsView;
        expect(view).toEqual(await routeView<StudioToolsView>("/api/studio/tools"));
        const shown = await session.page.evaluate(() => {
          const text = (node: Element | null | undefined): string | null => node?.textContent ?? null;
          const item = (selector: string) => Array.from(document.querySelectorAll(selector)).map((entry) => ({
            name: text(entry.querySelector(":scope > :is(h2, h3) > a")),
            path: entry.querySelector(":scope > :is(h2, h3) > a")?.getAttribute("href") ?? null,
            lines: Array.from(entry.querySelectorAll(":scope > p")).map((line) => line.textContent),
          }));
          return {
            title: text(document.querySelector("main h1")),
            lead: text(document.querySelector("main .screen-head .lead")),
            tools: item("main .tool-list > li"),
            techniquesTitle: text(document.querySelector("main #techniques-title")),
            techniquesLead: text(document.querySelector("main .list-lead")),
            techniques: item("main .technique-list > li"),
            links: Array.from(document.querySelectorAll("main a[href]")).map((link) => link.getAttribute("href")),
          };
        });
        expect(shown).toEqual({
          title: view.title,
          lead: view.lead,
          tools: view.tools.map((tool) => ({ name: tool.name, path: tool.path, lines: [tool.does, tool.meta, tool.used] })),
          techniquesTitle: view.techniquesTitle,
          techniquesLead: view.techniquesLead,
          techniques: view.techniques.map((technique) => ({ name: technique.name, path: technique.path, lines: [technique.sentence, technique.tag] })),
          links: [...view.tools.map((tool) => tool.path), ...view.techniques.map((technique) => technique.path)],
        });
        // The registries ship these; the page shows these and no other.
        expect(shown.tools.length).toBe(registry.tools.tools.length);
        expect(shown.techniques.map((technique) => technique.path)).toEqual(registry.techniques.map((technique) => `/techniques/${technique.id}`));
        expect(shown.title).toBe("Tools");
        expect(shown.techniquesTitle).toBe("Techniques");
        expect(session.nonLoopbackRequests()).toEqual([]);
      });
    },
    BROWSER_TIMEOUT_MS,
  );

  test(
    "a tool's page prints its record, its parts and its licence's Details exactly as the route sends them",
    async () => {
      await withBrowser(async (session) => {
        await session.page.setViewportSize({ width: 1440, height: 900 });
        for (const id of ["blender", "ffmpeg"]) {
          const view = (await show(session.page, "tool", `/api/studio/tools/${id}`)) as StudioToolView;
          expect(view).toEqual(await routeView<StudioToolView>(`/api/studio/tools/${id}`));
          const shown = await readTool(session.page);
          expect(shown).toEqual(expectedTool(view));
          expect(shown.facts.map(([label]) => label)).toEqual(["Runs on", "Version", "Licence", "Commercial work"]);
          expect(view.commands.length).toBeGreaterThan(0);
          expect(shown.details?.open).toBe(false);
        }
        // Details opens from the keyboard, and shows where the licence was read. The identity flows a disclosure open
        // (`details::details-content`, block-size and content-visibility); at the transition's first frame its content is
        // still hidden, so the line is read once the disclosure's own transitions have finished.
        await session.page.focus("main details > summary");
        await session.page.keyboard.press("Enter");
        expect(await session.page.evaluate(() => document.querySelector<HTMLDetailsElement>("main details")?.open)).toBe(true);
        await session.page.evaluate(async () => {
          const details = document.querySelector("main details");
          if (details === null) throw new Error("the page has no Details");
          await Promise.all(details.getAnimations({ subtree: true }).map((animation) => animation.finished.catch(() => undefined)));
        });
        expect(await session.page.isVisible("main details > p")).toBe(true);
        expect(await session.page.textContent("main details > p")).toBe((await routeView<StudioToolView>("/api/studio/tools/ffmpeg")).detail.licence);
        expect(session.nonLoopbackRequests()).toEqual([]);
      });
    },
    BROWSER_TIMEOUT_MS,
  );

  test(
    "on a phone a command line wraps between its words, and splits a word only when the word is wider than the line",
    async () => {
      await withBrowser(async (session) => {
        for (const viewport of [{ width: 360, height: 740 }, { width: 390, height: 844 }]) {
          await session.page.setViewportSize(viewport);
          for (const id of ["blender", "ffmpeg", "ffprobe"]) {
            await show(session.page, "tool", `/api/studio/tools/${id}`);
            await settleStudioPage(session.page);
            const read = await session.page.evaluate(() => {
              const split: string[] = [];
              let words = 0;
              for (const code of Array.from(document.querySelectorAll("main .commands code"))) {
                const style = getComputedStyle(code);
                const room = code.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
                const walker = document.createTreeWalker(code, NodeFilter.SHOW_TEXT);
                for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
                  for (const match of (node.textContent ?? "").matchAll(/\S+/g)) {
                    const range = document.createRange();
                    range.setStart(node, match.index);
                    range.setEnd(node, match.index + match[0].length);
                    const rects = Array.from(range.getClientRects());
                    const lines = new Set(rects.map((rect) => Math.round(rect.top))).size;
                    const width = rects.reduce((total, rect) => total + rect.width, 0);
                    words += 1;
                    if (lines > 1 && width <= room) split.push(match[0]);
                  }
                }
              }
              return { words, split };
            });
            expect(read.words).toBeGreaterThan(0);
            expect({ tool: id, width: viewport.width, split: read.split }).toEqual({ tool: id, width: viewport.width, split: [] });
          }
        }
      });
    },
    BROWSER_TIMEOUT_MS,
  );

  test(
    "Remotion's page shows the confirmed commercial condition and omits empty parts",
    async () => {
      await withBrowser(async (session) => {
        await session.page.setViewportSize({ width: 1440, height: 900 });
        const remotion = (await show(session.page, "tool", "/api/studio/tools/remotion")) as StudioToolView;
        const shown = await readTool(session.page);
        expect(shown).toEqual(expectedTool(remotion));
        expect(shown.facts).toContainEqual(["Commercial work", "Allowed"]);
        // The same record with every part empty: its facts, and no heading over nothing.
        const bare: StudioToolView = { ...remotion, usedFor: [], neverFor: [], howItRuns: null, commands: [], stages: [], techniques: [], detail: { licence: null } };
        await show(session.page, "tool", { view: bare });
        expect(await readTool(session.page)).toEqual({ title: remotion.title, lead: remotion.lead, facts: remotion.facts.map((fact) => [fact.label, fact.value]), parts: [], details: null });
        expect(await session.page.locator("main .body-pane").count()).toBe(0);
      });
    },
    BROWSER_TIMEOUT_MS,
  );

  test(
    "a technique prints its steps with their tools linked, each pending guarantee's notice, and that the studio cannot use it yet",
    async () => {
      await withBrowser(async (session) => {
        await session.page.setViewportSize({ width: 1440, height: 900 });
        for (const technique of registry.techniques) {
          const apiPath = `/api/studio/techniques/${technique.id}`;
          const view = (await show(session.page, "technique", apiPath)) as StudioTechniqueView;
          expect(view).toEqual(await routeView<StudioTechniqueView>(apiPath));
          const shown = await readTechnique(session.page);
          expect(shown).toEqual(expectedTechnique(view));
          // A pending guarantee carries the notice that a person is the check; a guaranteed one carries none.
          expect(shown.guarantees.map((guarantee) => [guarantee.state, guarantee.notice])).toEqual(shown.guarantees.map((guarantee) => [guarantee.state, guarantee.state === "pending" ? NOTICE : null]));
          const availability = technique.implementation !== null ? null : technique.id === "compose-the-intro"
            ? "This technique waits for the assembly service." : "The studio cannot use this technique yet.";
          expect(shown.availability).toBe(availability);
        }
        // On a fresh store no control is confirmed, so the product's measured checks are pending, each with its notice.
        await show(session.page, "technique", "/api/studio/techniques/stage-real-product");
        const product = await readTechnique(session.page);
        expect(product.guarantees.length).toBeGreaterThan(0);
        expect(product.guarantees.every((guarantee) => guarantee.state === "pending" && guarantee.notice === NOTICE)).toBe(true);
        expect(product.steps.some((step) => step.line === "You decide." && step.links.length === 0)).toBe(true);
        expect(product.steps.flatMap((step) => step.links)).toContainEqual({ text: "Blender", path: "/tools/blender" });
        expect(session.nonLoopbackRequests()).toEqual([]);
      });
    },
    BROWSER_TIMEOUT_MS,
  );

  test(
    "a guarantee whose check is armed carries no notice, beside one that is still pending",
    async () => {
      // One of the technique's two checks is registered and armed; the release and the store that would arm it are the
      // controls lane's. The view is the server's own, built over the shipped registry.
      const armed = "technique-product-shape-exact";
      const view = studioTechniqueView("stage-real-product", { registry, controls: { isRegistered: (id) => id === armed, isArmed: (id) => id === armed } });
      if (view === null) throw new Error("stage-real-product has no view");
      expect(view.guarantees.map((guarantee) => guarantee.state)).toEqual(["guaranteed", "pending"]);
      await withBrowser(async (session) => {
        await session.page.setViewportSize({ width: 1440, height: 900 });
        await show(session.page, "technique", { view });
        const shown = await readTechnique(session.page);
        expect(shown).toEqual(expectedTechnique(view));
        expect(shown.guarantees.map((guarantee) => [guarantee.state, guarantee.notice])).toEqual([["guaranteed", null], ["pending", NOTICE]]);
        expect(await session.page.locator("main .guarantees > li").first().locator(".person-check").count()).toBe(0);
      });
    },
    BROWSER_TIMEOUT_MS,
  );

  test(
    "every screen passes measurement and reaches every control from the keyboard at the five widths, with no banned word",
    async () => {
      const screens: readonly { readonly screen: ScreenName; readonly source: string }[] = [
        { screen: "tools", source: "/api/studio/tools" },
        { screen: "tool", source: "/api/studio/tools/blender" },
        { screen: "tool", source: "/api/studio/tools/ffmpeg" },
        { screen: "tool", source: "/api/studio/tools/remotion" },
        { screen: "technique", source: "/api/studio/techniques/stage-real-product" },
        { screen: "technique", source: "/api/studio/techniques/edit-by-note" },
      ];
      const misses: string[] = [];
      let measured = 0;
      await withBrowser(async (session) => {
        for (const viewport of VIEWPORTS) {
          await session.page.setViewportSize(viewport);
          for (const { screen, source } of screens) {
            await show(session.page, screen, source);
            const at = `${source} ${viewport.width}x${viewport.height}`;
            const result = await measureStudioPage(session.page, { keyboard: true });
            measured += 1;
            misses.push(...result.failures.map((failure) => `${at}: ${failure}`));
            if (await session.page.locator("main details > summary").count() > 0) {
              // The licence line is measured open too: its address is one long word.
              await session.page.click("main details > summary");
              const open = await measureStudioPage(session.page);
              misses.push(...open.failures.map((failure) => `${at} (Details open): ${failure}`));
            }
            misses.push(...vocabulary.banned(await vocabulary.visibleWords(session.page)).map((word) => `${at}: banned word ${word}`));
          }
        }
        expect(session.nonLoopbackRequests()).toEqual([]);
      });
      expect(misses).toEqual([]);
      expect(measured).toBe(VIEWPORTS.length * screens.length);
    },
    BROWSER_TIMEOUT_MS,
  );
});
