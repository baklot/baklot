import { afterAll, beforeAll, expect, test } from "bun:test";
import type { StudioSetupView } from "../../../packages/pipeline/src/hosted/studio/provider-setup.ts";
import { type BrowserSession, openBrowserSession } from "../proof/browser.ts";
import type { StudioLocalStack } from "../server/local-stack.ts";
import { jsonOf, LISTED, send, signIn, startChangeStack } from "./integration-change-support.ts";

const TIMEOUT_MS = 300_000;
let stack: StudioLocalStack;
let browser: BrowserSession;
let served: StudioSetupView;

beforeAll(async () => {
  stack = await startChangeStack({ accounts: [LISTED] });
  browser = await openBrowserSession();
  const session = await signIn(stack, LISTED);
  await browser.context.addCookies([{ name: "baklot-studio", value: session.cookie.slice("baklot-studio=".length), url: stack.origin }]);
  served = jsonOf(await send(stack, "GET", "/api/studio/account/setup", session)) as StudioSetupView;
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

test("on a phone every patch is one 44 px column, nothing overflows, and no patch is covered by the seal or anything else", async () => {
  await open(390);
  await browser.page.waitForSelector(".maker-seal", { state: "attached" });
  const report = await browser.page.evaluate(() => {
    const items = Array.from(document.querySelectorAll<HTMLElement>("main .setup-keys li"));
    const covered: string[] = [];
    for (const item of items) {
      item.scrollIntoView({ block: "end" });
      const box = item.getBoundingClientRect();
      // The far end of the patch, where the stamp sits and where the seal floated.
      for (const x of [box.left + 6, box.right - 6]) if (!item.contains(document.elementFromPoint(x, box.top + box.height / 2))) covered.push(item.dataset["keyProvider"] ?? "");
    }
    return {
      overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
      short: items.filter((item) => item.getBoundingClientRect().height < 44).length,
      columns: new Set(items.map((item) => Math.round(item.getBoundingClientRect().left))).size,
      covered,
    };
  });
  expect(report).toEqual({ overflow: false, short: 0, columns: 1, covered: [] });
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
