import { afterAll, beforeAll, expect, test } from "bun:test";
import type { StudioProviderPageView } from "../../../packages/pipeline/src/hosted/studio/provider-pages.ts";
import type { StudioSetupView } from "../../../packages/pipeline/src/hosted/studio/provider-setup.ts";
import { type BrowserSession, openBrowserSession } from "../proof/browser.ts";
import type { StudioLocalStack } from "../server/local-stack.ts";
import { jsonOf, LISTED, send, signIn, startChangeStack } from "./integration-change-support.ts";

const TIMEOUT_MS = 300_000;
let stack: StudioLocalStack;
let browser: BrowserSession;
let served: StudioSetupView;
let atlas: StudioProviderPageView;

beforeAll(async () => {
  stack = await startChangeStack({ accounts: [LISTED] });
  browser = await openBrowserSession();
  const session = await signIn(stack, LISTED);
  await browser.context.addCookies([{ name: "baklot-studio", value: session.cookie.slice("baklot-studio=".length), url: stack.origin }]);
  served = jsonOf(await send(stack, "GET", "/api/studio/account/setup", session)) as StudioSetupView;
  atlas = jsonOf(await send(stack, "GET", "/api/studio/account/providers/atlasCloud", session)) as StudioProviderPageView;
}, TIMEOUT_MS);

afterAll(async () => {
  await browser?.close();
  await stack?.close();
});

/** Opens Set up at a width, answered by the server, or by `view` when given (the server's view with a field changed). */
async function open(width: number, view?: object): Promise<void> {
  await browser.page.unrouteAll({ behavior: "ignoreErrors" });
  await browser.page.setViewportSize({ width, height: 844 });
  if (view !== undefined) await browser.page.route((url) => url.pathname === "/api/studio/account/setup", (route) => route.fulfill({ status: 200, json: view }));
  await browser.page.goto(`${stack.origin}/account/setup`, { waitUntil: "load" });
  await browser.page.waitForSelector('main[data-screen="setup"][data-ready="true"]', { timeout: 30_000 });
}
const keyIds = () => browser.page.locator("main .setup-keys li").evaluateAll((items) => items.map((item) => item.getAttribute("data-key-provider")));

test("every keyed provider the server lists is drawn in its order, Atlas Cloud and Oxen included, with no step added", async () => {
  await open(1280);
  expect(served.keyProviders.map((row) => row.provider)).toEqual(expect.arrayContaining(["atlasCloud", "oxen"]));
  expect(await keyIds()).toEqual(served.keyProviders.map((row) => row.provider));
  expect(await browser.page.locator("main .setup-step").count()).toBe(served.steps.length + 2);
  // The steps sit under their own visible heading, after the keys.
  expect(await browser.page.locator("main #steps-title").isVisible()).toBe(true);
  expect(await browser.page.locator("main .setup-steps").getAttribute("aria-labelledby")).toBe("steps-title");
}, TIMEOUT_MS);

test("with no step recommended the keys stay listed; with no list or an empty one there is no key section", async () => {
  await open(1280, { ...served, steps: [] });
  expect(await keyIds()).toEqual(served.keyProviders.map((row) => row.provider));
  // An API from before the list sends no field at all.
  const { keyProviders: _dropped, ...older } = served;
  for (const view of [{ ...served, keyProviders: [] }, older]) {
    await open(1280, view);
    expect(await browser.page.locator("main .setup-keys").count()).toBe(0);
  }
}, TIMEOUT_MS);

test("each row is one link at least 44 px tall holding the name and stamp; on a phone one column, no overflow, nothing over it", async () => {
  for (const width of [1440, 390]) {
    await open(width);
    await browser.page.waitForSelector(".maker-seal", { state: "attached" });
    const report = await browser.page.evaluate(() => {
      const links = Array.from(document.querySelectorAll<HTMLAnchorElement>("main .setup-keys li > a"));
      const misses: string[] = [];
      for (const link of links) {
        link.scrollIntoView({ block: "end" });
        const box = link.getBoundingClientRect();
        if (box.height < 44 || box.width < 44) misses.push(`${link.href} ${box.width}x${box.height}`);
        if (link.querySelector(".key-name") === null || link.querySelector(".stamp") === null) misses.push(`${link.href} lacks name or stamp`);
        // Both ends of the row, where the name and the stamp sit, reach the link itself.
        for (const x of [box.left + 6, box.right - 6]) if (document.elementFromPoint(x, box.top + box.height / 2)?.closest("a") !== link) misses.push(`${link.href} covered`);
      }
      return {
        links: links.length === document.querySelectorAll("main .setup-keys li").length,
        overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
        columns: new Set(links.map((link) => Math.round(link.getBoundingClientRect().left))).size,
        misses,
      };
    });
    expect({ links: report.links, overflow: report.overflow, misses: report.misses }).toEqual({ links: true, overflow: false, misses: [] });
    if (width === 390) expect(report.columns).toBe(1);
  }
}, TIMEOUT_MS);

test("a provider's models fold by category with counts below the key form, and its category link opens that one", async () => {
  expect(atlas.categories.length).toBeGreaterThan(1);
  const target = atlas.categories[atlas.categories.length - 1]!;
  await browser.page.unrouteAll({ behavior: "ignoreErrors" });
  await browser.page.setViewportSize({ width: 1440, height: 900 });
  await browser.page.goto(`${stack.origin}/account/providers/atlasCloud?category=${target.id}`, { waitUntil: "load" });
  await browser.page.waitForSelector('main[data-screen="provider"][data-ready="true"]', { timeout: 30_000 });
  await browser.page.waitForFunction((id) => {
    const box = document.getElementById(`models-${id}-title`)?.getBoundingClientRect();
    return box !== undefined && box.top >= 0 && box.top < innerHeight;
  }, target.id, { timeout: 10_000 });
  const folds = await browser.page.locator("main details.model-category").evaluateAll((items) => items.map((item) => ({
    id: item.getAttribute("data-category"), open: (item as HTMLDetailsElement).open, count: item.querySelector("summary .model-count")?.textContent,
  })));
  expect(folds).toEqual(atlas.categories.map((category) => ({
    id: category.id, open: category.id === target.id, count: category.models.length === 1 ? "1 model" : `${category.models.length} models`,
  })));
  // The key form and charges stay above the folds and outside them.
  expect(await browser.page.locator("main details form, main details .spend-pane").count()).toBe(0);
  expect(await browser.page.locator('main form[data-action="save-key"][data-provider="atlasCloud"] input').isVisible()).toBe(true);
}, TIMEOUT_MS);

test("both Atlas Cloud and Oxen open their own Save key form from the status end of the row", async () => {
  for (const provider of ["atlasCloud", "oxen"]) {
    await open(1280);
    const row = browser.page.locator(`main .setup-keys li[data-key-provider="${provider}"]`);
    const box = (await row.boundingBox())!;
    await row.click({ position: { x: box.width - 10, y: box.height / 2 } });
    await browser.page.waitForSelector('main[data-screen="provider"][data-ready="true"]', { timeout: 30_000 });
    const form = browser.page.locator(`main form[data-action="save-key"][data-provider="${provider}"]`);
    expect(await form.locator('input[type="password"]').isVisible()).toBe(true);
    expect(await form.getByRole("button", { name: "Save key" }).isEnabled()).toBe(true);
  }
}, TIMEOUT_MS);
