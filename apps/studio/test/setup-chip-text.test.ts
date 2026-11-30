import { expect, test } from "bun:test";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { StudioSetupView } from "../../../packages/pipeline/src/hosted/studio/provider-setup.ts";
import { openBrowserSession } from "../proof/browser.ts";
import { jsonOf, LISTED, send, signIn, startChangeStack } from "./integration-change-support.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const WEB = path.join(here, "../web");
const BROWSER_TIMEOUT_MS = 300_000;
/** The server's words for the first unsaved chip in this view. No client file holds them, so a chip that shows them reads the view. */
const SERVER_WORDS = "A unique server sentence for the unsaved chip, zq-4417.";

async function clientFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { recursive: true, withFileTypes: true });
  return entries.filter((entry) => entry.isFile() && /\.(ts|css|html)$/.test(entry.name)).map((entry) => path.join(entry.parentPath, entry.name));
}

/**
 * The first step of a fresh account is unsaved, so its chips are drawn from the view's covers. The page is given the
 * server's view with that step's first chip worded by a sentence no client file holds, and the chip must say exactly
 * that sentence. A client that writes its own word for the chip (for example said: "Ready") fails here.
 */
test("an unsaved chip says the server's words for its kind, not a word the client wrote", async () => {
  const stack = await startChangeStack({ accounts: [LISTED] });
  const browser = await openBrowserSession();
  try {
    const session = await signIn(stack, LISTED);
    await browser.context.addCookies([{ name: "baklot-studio", value: session.cookie.slice("baklot-studio=".length), url: stack.origin }]);
    const served = jsonOf(await send(stack, "GET", "/api/studio/account/setup", session)) as StudioSetupView;
    const first = served.steps[0]!;
    const cover = first.covers[0]!;
    const fixture: StudioSetupView = {
      ...served,
      steps: served.steps.map((step, index) => (index !== 0 ? step : { ...step, covers: step.covers.map((item, at) => (at === 0 ? { ...item, text: SERVER_WORDS } : item)) })),
    };
    await browser.page.route((url) => url.pathname === "/api/studio/account/setup", (route) => route.fulfill({ status: 200, json: fixture }));
    await browser.page.goto(`${stack.origin}/account/setup`, { waitUntil: "load" });
    await browser.page.waitForSelector('main[data-screen="setup"][data-ready="true"]', { timeout: 30_000 });
    const row = `main .setup-step[data-provider="${first.provider}"]`;
    expect(await browser.page.locator(`${row}.is-done`).count()).toBe(0);
    const chip = browser.page.locator(`${row} .add-chips li[data-kind="${cover.id}"]`);
    await chip.waitFor({ timeout: 30_000 });
    expect(await chip.locator(".visually-hidden").textContent()).toBe(`: ${SERVER_WORDS}`);
    const accessible = (await chip.textContent()) ?? "";
    expect(accessible).toContain(SERVER_WORDS);
    expect(accessible).not.toContain("Ready");
    for (const file of await clientFiles(WEB)) {
      const relative = path.relative(WEB, file);
      expect({ file: relative, found: (await readFile(file, "utf8")).includes(SERVER_WORDS) }).toEqual({ file: relative, found: false });
    }
  } finally {
    await browser.close();
    await stack.close();
  }
}, BROWSER_TIMEOUT_MS);
