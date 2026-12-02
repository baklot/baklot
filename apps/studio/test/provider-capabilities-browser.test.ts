import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import type { Page } from "playwright";
import type { StudioPriceIndexView } from "../../../packages/pipeline/src/hosted/studio/price-index.ts";
import type { StudioCapabilityMatrix, StudioCoverage } from "../../../packages/pipeline/src/hosted/studio/provider-coverage.ts";
import type { StudioSetupView } from "../../../packages/pipeline/src/hosted/studio/provider-setup.ts";
import { GEMINI_FAKE_API_KEY } from "../../../packages/providers/test/wire-fakes/gemini.ts";
import { openBrowserSession, type BrowserSession } from "../proof/browser.ts";
import { measureStudioPage, STUDIO_VIEWPORTS } from "../proof/measure.ts";
import { isLoopbackHost } from "../server/config.ts";
import { startStudioLocalStack, type StudioLocalStack } from "../server/local-stack.ts";
import { testBundleDirectory } from "./bundle.ts";

/**
 * The provider capability pages on the real local stack (provider capabilities S4): the owner opens Providers, follows a
 * provider's link out of the matrix, switches it to non-commercial work, compares prices for a kind of work, and sets up
 * the studio: saves the first step's key with the passkey, skips the next step and brings it back. Back on Providers the
 * provider's cells read ready. The text wire fakes the local stack mounts answer every vendor call; nothing leaves loopback.
 * Set S4_SHOTS_DIR to keep a full-page screenshot of each page at 1440 and 390 px.
 */

const BROWSER_TIMEOUT_MS = 900_000;
const OWNER = "owner@example.com";
const SHOTS = process.env["S4_SHOTS_DIR"] ?? null;
const VIEWPORTS = [{ width: 1440, height: 900 }, { width: 390, height: 844 }] as const;

type ProvidersPage = { readonly matrix: StudioCapabilityMatrix; readonly coverage: StudioCoverage; readonly categories: readonly { readonly id: string; readonly label: string }[]; readonly category: { readonly id: string } };

let stack: StudioLocalStack;
let session: BrowserSession;
let page: Page;
const outside: string[] = [];
const errors: string[] = [];
const misses: string[] = [];

beforeAll(async () => {
  stack = await startStudioLocalStack({ bundleDir: await testBundleDirectory(), accounts: [OWNER] });
  session = await openBrowserSession();
  page = session.page;
  page.on("pageerror", (error) => errors.push(error.message));
  session.context.on("request", (request) => {
    const url = URL.parse(request.url());
    if (url !== null && ["http:", "https:", "ws:", "wss:"].includes(url.protocol) && !isLoopbackHost(url.hostname)) outside.push(url.origin);
  });
}, BROWSER_TIMEOUT_MS);

afterAll(async () => {
  try {
    await session?.close();
  } finally {
    await stack?.close();
  }
});

/** A view read from the page, as the client reads it. */
async function view<T>(target: string): Promise<T> {
  const answer = await page.evaluate(async (target) => {
    const response = await fetch(target, { headers: { accept: "application/json" } });
    return { status: response.status, body: await response.json() };
  }, target) as { readonly status: number; readonly body: T };
  if (answer.status !== 200) throw new Error(`${target} answered ${answer.status}`);
  return answer.body;
}

async function ready(screen: string): Promise<void> {
  await page.waitForSelector(`main[data-screen="${screen}"][data-ready="true"]`, { timeout: 30_000 });
}

/** How far the page scrolls sideways at the current width: 0 when it does not. */
function sideways(): Promise<number> {
  return page.evaluate(() => Math.max(document.documentElement.scrollWidth, document.body.scrollWidth) - innerWidth);
}

/** Every provider card line whose kind and state overlap, or whose kind runs past its card. */
function collisions(): Promise<string[]> {
  return page.evaluate(() => Array.from(document.querySelectorAll(".cap-card .card-line")).flatMap((line) => {
    const card = line.closest(".cap-card")!.getBoundingClientRect();
    const cap = line.querySelector(".card-cap")!.getBoundingClientRect();
    const state = line.querySelector(".card-state")!.getBoundingClientRect();
    if (cap.width === 0) return [];
    const overlap = cap.right > state.left + 0.5 && state.right > cap.left + 0.5 && cap.bottom > state.top + 0.5 && state.bottom > cap.top + 0.5;
    return overlap || cap.right > card.right + 0.5 || state.right > card.right + 0.5 ? [line.textContent ?? ""] : [];
  }));
}

/** Whether what each provider can make comes before the category pane on Providers. */
function matrixFirst(): Promise<boolean> {
  return page.evaluate(() => {
    const matrix = document.querySelector("main section.capabilities");
    const pane = document.querySelector("main section.category");
    return matrix !== null && pane !== null && (matrix.compareDocumentPosition(pane) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
  });
}

/** The outermost elements that run past the window's right edge, named by tag and class, so a sideways scroll says what caused it. */
function wideElements(): Promise<string[]> {
  return page.evaluate(() => {
    const past = (element: Element) => element.getBoundingClientRect().right > document.documentElement.clientWidth + 0.5;
    return Array.from(document.querySelectorAll("body *")).filter((element) => past(element) && (element.parentElement === null || !past(element.parentElement))).map((element) => `${element.tagName.toLowerCase()}.${Array.from(element.classList).join(".")}`);
  });
}

/** Two frames after a resize: the chrome's own resize work has run, so a measure reads the settled page. */
function settled(): Promise<void> {
  return page.evaluate(() => {
    const { promise, resolve } = Promise.withResolvers<void>();
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
    return promise;
  });
}

/** A full-page screenshot at each width, kept when S4_SHOTS_DIR is set; the page must not scroll sideways at either width. */
async function shoot(name: string, reload: () => Promise<void>): Promise<void> {
  for (const viewport of VIEWPORTS) {
    await page.setViewportSize(viewport);
    await reload();
    const over = await sideways();
    expect({ name, width: viewport.width, sideways: over, wide: over > 0 ? await wideElements() : [] }).toEqual({ name, width: viewport.width, sideways: 0, wide: [] });
    if (viewport.width === 390 && name.startsWith("providers")) expect({ name, collisions: await collisions() }).toEqual({ name, collisions: [] });
    if (SHOTS !== null) {
      await mkdir(SHOTS, { recursive: true });
      await page.screenshot({ path: path.join(SHOTS, `${viewport.width}-${name}.png`), fullPage: true });
    }
  }
  await page.setViewportSize(VIEWPORTS[0]);
}

/** The page as it stands at each width, not read again: for a state the page holds only until its next read. */
async function shootHere(name: string): Promise<void> {
  for (const viewport of VIEWPORTS) {
    await page.setViewportSize(viewport);
    await settled();
    const over = await sideways();
    expect({ name, width: viewport.width, sideways: over, wide: over > 0 ? await wideElements() : [] }).toEqual({ name, width: viewport.width, sideways: 0, wide: [] });
    if (SHOTS !== null) {
      await mkdir(SHOTS, { recursive: true });
      await page.screenshot({ path: path.join(SHOTS, `${viewport.width}-${name}.png`), fullPage: true });
    }
  }
  await page.setViewportSize(VIEWPORTS[0]);
}

/** The studio's design gate (13 section 7) at its five viewports, keyboard included; every miss is kept with its page and size. */
async function gated(name: string, reload: () => Promise<void>): Promise<void> {
  for (const viewport of STUDIO_VIEWPORTS) {
    await page.setViewportSize(viewport);
    await reload();
    for (const failure of (await measureStudioPage(page, { keyboard: true })).failures) misses.push(`${name} ${viewport.width}x${viewport.height}: ${failure}`);
  }
  await page.setViewportSize(VIEWPORTS[0]);
}

describe("the provider capability pages on the local stack", () => {
  test("the owner reads the matrix, follows a link, switches the use, compares prices, and sets up a key with a skip", async () => {
    // Sign in with the emailed code and add a passkey, as a person does.
    const before = stack.resend.messages().length;
    await page.goto(`${stack.origin}/signin`, { waitUntil: "load" });
    await ready("signin");
    await page.fill("#email", OWNER);
    await page.click('form[data-action="send-code"] button[type="submit"]');
    await page.waitForSelector('form[data-action="sign-in"]:not([hidden])');
    let code: string | undefined;
    for (let attempt = 0; attempt < 500 && code === undefined; attempt++) {
      code = /\b(\d{8})\b/.exec(stack.resend.messages().slice(before).filter((entry) => entry.to === OWNER).at(-1)?.text ?? "")?.[1];
      if (code === undefined) await page.waitForTimeout(10);
    }
    await page.fill("#code", code!);
    await page.click('form[data-action="sign-in"] button[type="submit"]');
    await ready("passkey");
    const enrolled = page.waitForResponse((response) => new URL(response.url()).pathname === "/account/passkeys/verify", { timeout: 20_000 });
    await page.getByRole("button", { name: "Add a passkey" }).click();
    expect((await enrolled).status()).toBe(200);

    // The studio home tells the owner what setup can add, in the server's words.
    const fresh = await view<StudioCoverage>("/api/studio/account/coverage");
    await page.goto(`${stack.origin}/studio`, { waitUntil: "load" });
    await ready("studio");
    expect(await page.textContent("main .setup-notice p")).toBe(`${fresh.headline} ${fresh.setupLine}`);
    const home = async () => {
      await page.goto(`${stack.origin}/studio`, { waitUntil: "load" });
      await ready("studio");
    };
    await shoot("studio-fresh", home);
    await gated("studio-fresh", home);

    // Providers: the matrix comes before the category pane, with the server's headline, reasons and every cell's words.
    await page.click('#topbar nav[aria-label="Account"] a[href="/account/providers"]');
    await ready("providers");
    expect(await page.getAttribute('#topbar a[href="/account/prices"]', "aria-current")).toBeNull();
    const commercial = await view<ProvidersPage>("/api/studio/account/providers");
    expect(await matrixFirst()).toBe(true);
    expect(await page.textContent("main .cov-head")).toBe(commercial.coverage.headline);
    // The page groups the kinds setup can fix before the kinds the studio cannot make yet, each group in the server's order,
    // and says each of the server's reasons once, beside every kind it gives that reason for.
    const missing = commercial.coverage.kinds.filter((kind) => !kind.ready);
    const groups = await page.$$eval("main .cap-summary .cov-group", (items) => items.map((group) => Array.from(group.querySelectorAll(".cov-entry"), (entry) => ({
      kinds: (entry.getAttribute("data-kinds") ?? "").split(" "),
      labels: Array.from(entry.querySelectorAll(".cov-kinds li"), (kind) => kind.textContent ?? ""),
      reason: entry.querySelector(".cov-reason")?.textContent ?? "",
    }))));
    // Each group holds its kinds once; an entry keeps the server's order of its kinds, and entries the order of their first.
    const place = (id: string) => missing.findIndex((kind) => kind.id === id);
    const inOrder = (ids: readonly string[]) => [...ids].sort((a, b) => place(a) - place(b));
    expect(groups.map((entries) => inOrder(entries.flatMap((entry) => entry.kinds)))).toEqual([missing.filter((kind) => kind.fixable), missing.filter((kind) => !kind.fixable)].filter((kinds) => kinds.length > 0).map((kinds) => kinds.map((kind) => kind.id)));
    for (const entries of groups) {
      expect(new Set(entries.map((entry) => entry.reason)).size).toBe(entries.length);
      expect(entries.map((entry) => place(entry.kinds[0]!))).toEqual(inOrder(entries.map((entry) => entry.kinds[0]!)).map(place));
      for (const entry of entries) {
        expect(entry.kinds).toEqual(inOrder(entry.kinds));
        const kinds = entry.kinds.map((id) => missing.find((kind) => kind.id === id)!);
        expect({ labels: entry.labels, reasons: [...new Set(kinds.map((kind) => kind.reason))] }).toEqual({ labels: kinds.map((kind) => kind.label), reasons: [entry.reason] });
      }
    }
    expect(await page.locator("main .cap-table tbody tr").count()).toBe(commercial.matrix.rows.length);
    expect(await page.locator("main .cap-table thead .cap-head").allTextContents()).toEqual(commercial.matrix.columns.map((column) => column.label));
    const said = await page.locator("main .cap-table td.cell .visually-hidden").allTextContents();
    expect(said).toEqual(commercial.matrix.rows.flatMap((row) => row.cells.map((cell, index) => [`${commercial.matrix.columns[index]!.label}: ${cell.text}`, cell.detail, cell.requestNote].filter((line) => line !== null).join(" "))));
    expect(await page.locator("main .legend dd").allTextContents()).toEqual(commercial.matrix.legend.map((item) => item.line));
    // The category pane's Compare prices opens Prices on the category's first kind of work.
    const firstKind = commercial.matrix.columns.find((column) => column.category === commercial.category.id)!.id;
    expect(await page.getAttribute('main section.category a[data-action="compare-prices"]', "href")).toBe(`/account/prices?kind=${firstKind}`);
    // Negative control: the order check fails once the matrix is moved under the category pane.
    await page.evaluate(() => document.querySelector("main section.category")!.after(document.querySelector("main section.capabilities")!));
    expect(await matrixFirst()).toBe(false);
    await shoot("providers-fresh", async () => {
      await page.goto(`${stack.origin}/account/providers`, { waitUntil: "load" });
      await ready("providers");
    });
    // Negative controls: the sideways measure sees a page wider than the window, and the collision measure sees a state
    // laid over its kind's name.
    await page.setViewportSize(VIEWPORTS[1]);
    await page.goto(`${stack.origin}/account/providers`, { waitUntil: "load" });
    await ready("providers");
    // The page's content policy refuses a style element, so the controls set their rules through the CSS object model.
    await page.evaluate(() => {
      const wide = document.createElement("div");
      wide.style.width = "2000px";
      wide.style.height = "1px";
      document.querySelector("main")!.append(wide);
      for (const state of Array.from(document.querySelectorAll<HTMLElement>(".card-state"))) {
        state.style.position = "absolute";
        state.style.left = "0";
      }
    });
    expect(await sideways()).toBeGreaterThan(0);
    expect((await collisions()).length).toBeGreaterThan(0);
    await page.setViewportSize(VIEWPORTS[0]);

    // A provider's name in the matrix opens its page.
    await page.goto(`${stack.origin}/account/providers`, { waitUntil: "load" });
    await ready("providers");
    await page.click('main .cap-table tr[data-cap-provider="gemini"] th a');
    await ready("provider");
    expect(new URL(page.url()).pathname).toBe("/account/providers/gemini");
    await page.goBack();
    await ready("providers");

    // The use switch reads the matrix again for non-commercial work, in place, and keeps the keyboard on the switch.
    await page.click('label[for="matrix-use-non_commercial"]');
    await page.waitForFunction(() => new URL(location.href).searchParams.get("use") === "non_commercial");
    await page.waitForFunction(() => (document.querySelector("#matrix-use-non_commercial") as HTMLInputElement | null)?.checked === true);
    const nonCommercial = await view<ProvidersPage>("/api/studio/account/providers?use=non_commercial");
    expect(nonCommercial.matrix.use).toBe("non_commercial");
    await page.waitForFunction((count) => document.querySelectorAll("main .legend dd").length === count, nonCommercial.matrix.legend.length);
    expect(await page.locator("main .legend dd").allTextContents()).toEqual(nonCommercial.matrix.legend.map((item) => item.line));
    expect(await page.evaluate(() => document.activeElement?.id)).toBe("matrix-use-non_commercial");
    // Sound effects are cleared for commercial work on published terms (decision 0019 D14) and v3 is quoted, so either use needs a key for them.
    const sounds = (matrix: StudioCapabilityMatrix) => matrix.rows.find((row) => row.provider === "elevenLabs")!.cells.find((cell) => cell.kind === "sound-effects")!;
    expect(sounds(commercial.matrix).state).toBe("needs_key");
    expect(sounds(nonCommercial.matrix).state).toBe("needs_key");
    expect(await page.getAttribute('main .cap-table tr[data-cap-provider="elevenLabs"] td[data-kind="sound-effects"]', "data-state")).toBe("needs_key");
    expect(await page.getAttribute('main section.category a[data-action="compare-prices"]', "href")).toBe(`/account/prices?kind=${firstKind}&use=non_commercial`);
    // Set up, from the section's link, is read for the same use: its switch says so, and its steps are that use's steps.
    expect(await page.getAttribute('main .cap-actions a[href^="/account/setup"]', "href")).toBe("/account/setup?use=non_commercial");
    await page.click('main .cap-actions a[href^="/account/setup"]');
    await ready("setup");
    const nonCommercialSetup = await view<StudioSetupView>("/api/studio/account/setup?use=non_commercial");
    expect(nonCommercialSetup.steps.flatMap((step) => step.covers.map((cover) => cover.id))).toContain("sound-effects");
    expect(await page.evaluate(() => (document.querySelector("#setup-use-non_commercial") as HTMLInputElement | null)?.checked)).toBe(true);
    expect(await page.locator("main .setup-step .add-chips li").evaluateAll((chips) => chips.map((chip) => chip.getAttribute("data-kind")))).toEqual(nonCommercialSetup.steps.flatMap((step) => step.covers.map((cover) => cover.id)));
    await page.goBack();
    await ready("providers");
    await shoot("providers-nc-fresh", async () => {
      await page.goto(`${stack.origin}/account/providers?use=non_commercial`, { waitUntil: "load" });
      await ready("providers");
    });

    // Prices, from the matrix's link, keeps the use; choosing a kind reads the index again with the server's pick.
    await page.click('main .cap-actions a[href^="/account/prices"]');
    await ready("prices");
    expect(new URL(page.url()).searchParams.get("use")).toBe("non_commercial");
    expect(await page.getAttribute('#topbar a[href="/account/prices"]', "aria-current")).toBe("page");
    await page.selectOption("#price-kind", "review");
    await page.waitForFunction(() => new URL(location.href).searchParams.get("kind") === "review");
    const review = await view<StudioPriceIndexView>("/api/studio/account/prices?kind=review&use=non_commercial");
    await page.waitForFunction((label) => document.querySelector("main #answer-title")?.textContent === label, review.kindLabel);
    expect(await page.textContent("main .answer-line")).toBe(review.pick);
    expect(await page.locator("main .price-table tbody tr").count()).toBe(review.groups.reduce((total, group) => total + group.offers.length, 0));
    await page.click('label[for="price-use-commercial"]');
    await page.waitForFunction(() => new URL(location.href).searchParams.get("use") === null);
    const shots = await view<StudioPriceIndexView>("/api/studio/account/prices?kind=shots");
    const prices = async () => {
      await page.goto(`${stack.origin}/account/prices`, { waitUntil: "load" });
      await ready("prices");
    };
    await shoot("prices-shots", prices);
    await gated("prices-shots", prices);
    expect(await page.textContent("main .answer-line")).toBe(shots.pick);
    expect(await page.textContent("main .more-unmatched > summary")).toBe(shots.unmatchedLine);
    expect(await page.textContent("main .revision")).toBe(shots.catalogLine);
    // Each priced cell cites its source by the words the server gives, linked to the page the price was read from.
    const cited = shots.groups.flatMap((group) => group.identity === null ? [] : group.offers.flatMap((offer) => [offer.listed.cite, offer.reference.cite]));
    expect(await page.locator("main .price-group:not(.unmatched) .cite").allTextContents()).toEqual(cited.flatMap((cite) => cite === null ? [] : [`${cite.text}, ${cite.date}`]));

    // Set up: the server's steps in order; the first step's key is saved with the passkey and stays in its step.
    const setup = await view<StudioSetupView>("/api/studio/account/setup");
    expect(setup.steps.length).toBeGreaterThan(1);
    await page.click('#topbar nav[aria-label="Account"] a[href="/account/setup"]');
    await ready("setup");
    const setupPage = async () => {
      await page.goto(`${stack.origin}/account/setup`, { waitUntil: "load" });
      await ready("setup");
    };
    await shoot("setup-fresh", setupPage);
    await gated("setup-fresh", setupPage);
    expect(await page.locator("main .setup-step[data-provider] h2").allTextContents()).toEqual(setup.steps.map((step) => step.name));
    const first = setup.steps[0]!;
    expect(first.provider).toBe("gemini");
    expect(await page.textContent("main .setup-step.is-current .skip-line")).toBe(first.skipLine);
    const saved = page.waitForResponse((response) => new URL(response.url()).pathname === "/account/keys/save", { timeout: 20_000 });
    await page.fill(`#setup-key-${first.provider}`, GEMINI_FAKE_API_KEY);
    await page.click('main form[data-action="save-key"] button[type="submit"]');
    expect((await saved).status()).toBe(200);
    await page.waitForSelector('main .setup-step.is-done[data-provider="gemini"] .stamp');
    expect(await page.textContent("#setup-status")).toBe("Gemini key saved.");
    // Each kind the saved step adds says how the studio now reads it, in words a screen reader reads beside the mark.
    const savedSetup = await view<StudioSetupView>("/api/studio/account/setup");
    expect(await page.locator("main .setup-step.is-done .add-chips li").allTextContents()).toEqual(first.covers.map((cover) => `${cover.label}: ${savedSetup.coverage.kinds.find((kind) => kind.id === cover.id)!.reason}`));
    expect(await page.locator('main .setup-step.is-done [data-action="test-key"]').count()).toBe(1);
    await shootHere("setup-saved-fresh");
    // The saved step lives in the page; a new read shows the steps the server lists now.
    await page.goto(`${stack.origin}/account/setup`, { waitUntil: "load" });
    await ready("setup");

    // Skip for now takes the open step out; Bring them back returns it.
    const after = await view<StudioSetupView>("/api/studio/account/setup");
    const next = after.steps[0]!;
    expect(after.steps.map((step) => step.provider)).not.toContain("gemini");
    // The limits step names each making cap the server says is still missing.
    expect(await page.locator('main .setup-step[data-step="limits"] .cap-classes li').allTextContents()).toEqual((after.limits?.classes ?? []).map((item) => item.label));
    const skipPost = page.waitForResponse((response) => new URL(response.url()).pathname === "/api/studio/account/setup/skip" && response.request().method() === "POST", { timeout: 20_000 });
    await page.click(`main .setup-step.is-current [data-action="skip"][data-provider="${next.provider}"]`);
    expect((await skipPost).status()).toBe(200);
    const skipped = await view<StudioSetupView>("/api/studio/account/setup");
    expect(skipped.skippedLine).not.toBeNull();
    await page.waitForFunction((line) => document.querySelector("main .skipped-line span")?.textContent === line, skipped.skippedLine);
    expect(skipped.steps.map((step) => step.provider)).not.toContain(next.provider);
    expect(await page.locator(`main .setup-step[data-provider="${next.provider}"]`).count()).toBe(0);
    // A kind only the skipped provider could add is named with the server's reason, beside the steps that remain.
    const uncovered = await page.locator("main .skipped .cov-entry").evaluateAll((entries) => entries.map((entry) => ({ kinds: (entry.getAttribute("data-kinds") ?? "").split(" "), reason: entry.querySelector(".cov-reason")?.textContent ?? null })));
    expect(uncovered.flatMap((entry) => entry.kinds)).toEqual(skipped.uncovered.map((item) => item.id));
    for (const entry of uncovered) expect(entry.reason).toBe(skipped.uncovered.find((item) => item.id === entry.kinds[0])!.reason);
    await page.click('main .skipped-line [data-action="resume"]');
    await page.waitForSelector("main .skipped-line", { state: "detached" });
    expect(await page.locator(`main .setup-step[data-provider="${next.provider}"]`).count()).toBe(1);

    // Back on Providers the saved provider's cells read ready.
    await page.goto(`${stack.origin}/account/providers`, { waitUntil: "load" });
    await ready("providers");
    const keyed = await view<ProvidersPage>("/api/studio/account/providers");
    const gemini = keyed.matrix.rows.find((row) => row.provider === "gemini")!;
    const readyKinds = gemini.cells.filter((cell) => cell.state === "ready").map((cell) => cell.kind);
    expect(readyKinds).toEqual(first.covers.map((cover) => cover.id));
    for (const kind of readyKinds) expect(await page.getAttribute(`main .cap-table tr[data-cap-provider="gemini"] td[data-kind="${kind}"]`, "data-state")).toBe("ready");
    expect(await page.textContent('main .cap-table tr[data-cap-provider="gemini"] .col-key .stamp')).toBe(gemini.key.stamp);
    await shoot("providers", async () => {
      await page.goto(`${stack.origin}/account/providers`, { waitUntil: "load" });
      await ready("providers");
    });
    await shoot("setup", async () => {
      await page.goto(`${stack.origin}/account/setup`, { waitUntil: "load" });
      await ready("setup");
    });

    expect(misses).toEqual([]);
    expect(errors).toEqual([]);
    expect(outside).toEqual([]);
  }, BROWSER_TIMEOUT_MS);
});
