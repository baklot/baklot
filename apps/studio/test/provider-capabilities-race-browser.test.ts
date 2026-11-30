import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Page, Route } from "playwright";
import type { StudioPriceIndexView } from "../../../packages/pipeline/src/hosted/studio/price-index.ts";
import type { StudioCapabilityMatrix, StudioCoverage } from "../../../packages/pipeline/src/hosted/studio/provider-coverage.ts";
import { openBrowserSession, type BrowserSession } from "../proof/browser.ts";
import { isLoopbackHost } from "../server/config.ts";
import { startStudioLocalStack, type StudioLocalStack } from "../server/local-stack.ts";
import { testBundleDirectory } from "./bundle.ts";

/**
 * The capability pages and the owner's home when their reads answer late, out of order, or not at all, on the real local
 * stack in an isolated headless browser (review 1, findings 3 and 10). The browser holds chosen API answers back through
 * route interception, so two quick filter choices answer in reverse order and the home's coverage read answers after the
 * home, after the owner has left it, or fails as a network error. The newest filter choice wins the page and its address;
 * the home draws its productions on their own read and takes the setup notice only when it is still on screen.
 */

const BROWSER_TIMEOUT_MS = 900_000;
const OWNER = "owner@example.com";
/** Long enough for any render the page started to have finished after an answer arrives. */
const AFTER_ANSWER_MS = 750;

type ProvidersPage = { readonly matrix: StudioCapabilityMatrix; readonly coverage: StudioCoverage };

let stack: StudioLocalStack;
let session: BrowserSession;
let page: Page;
const outside: string[] = [];
const errors: string[] = [];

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

/**
 * Holds back the answer to every request of one API path that `matches` picks, until `release` is called; other requests
 * of the path pass. `seen` resolves when the first held request arrives. `release` lets the held answers go, ends the hold,
 * and resolves once they have reached the page and its renders have had time to finish.
 */
async function hold(pathname: string, matches: (url: URL) => boolean): Promise<{ readonly seen: Promise<void>; release(): Promise<void> }> {
  const arrived = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  const delivered: Promise<void>[] = [];
  const onPath = (url: URL) => url.pathname === pathname;
  // A request that never comes fails the step by name instead of stalling the test.
  const late = setTimeout(() => arrived.reject(new Error(`no request of ${pathname} arrived to hold`)), 30_000);
  const handler = async (route: Route) => {
    if (!matches(new URL(route.request().url()))) return route.continue();
    const done = Promise.withResolvers<void>();
    delivered.push(done.promise);
    clearTimeout(late);
    arrived.resolve();
    const response = await route.fetch();
    await released.promise;
    await route.fulfill({ response });
    done.resolve();
  };
  await page.route(onPath, handler);
  return {
    seen: arrived.promise,
    release: async () => {
      released.resolve();
      await Promise.all(delivered);
      await page.unroute(onPath, handler);
      await page.waitForTimeout(AFTER_ANSWER_MS);
    },
  };
}

function address(): { readonly path: string; readonly query: Record<string, string> } {
  const url = new URL(page.url());
  return { path: url.pathname, query: Object.fromEntries(url.searchParams) };
}

function checked(id: string): Promise<boolean> {
  return page.evaluate((id) => (document.getElementById(id) as HTMLInputElement | null)?.checked === true, id);
}

describe("the capability pages and the owner's home when reads answer late", () => {
  test("the newest filter choice wins, and the home draws before its setup notice", async () => {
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

    // Prices: two quick kind choices whose answers arrive in reverse order. The second choice is drawn and stays drawn.
    await page.goto(`${stack.origin}/account/prices?kind=shots`, { waitUntil: "load" });
    await ready("prices");
    const shots = await view<StudioPriceIndexView>("/api/studio/account/prices?kind=shots");
    const [first, second] = shots.kinds.filter((kind) => kind.id !== shots.kind).map((kind) => kind.id);
    const firstView = await view<StudioPriceIndexView>(`/api/studio/account/prices?kind=${first}`);
    const secondView = await view<StudioPriceIndexView>(`/api/studio/account/prices?kind=${second}`);
    expect(firstView.kindLabel).not.toBe(secondView.kindLabel);
    // The client names the use on every read of Prices.
    const slowKind = await hold("/api/studio/account/prices", (url) => url.searchParams.get("kind") === first && url.searchParams.get("use") === "commercial");
    await page.selectOption("#price-kind", first!);
    await slowKind.seen;
    await page.selectOption("#price-kind", second!);
    await page.waitForFunction((label) => document.getElementById("answer-title")?.textContent === label, secondView.kindLabel);
    await slowKind.release();
    expect({
      address: address(),
      title: await page.textContent("#answer-title"),
      kind: await page.inputValue("#price-kind"),
    }).toEqual({ address: { path: "/account/prices", query: { kind: second! } }, title: secondView.kindLabel, kind: second! });

    // Prices: a kind choice still being read is the base of the next use choice, which keeps that kind and wins.
    const firstNonCommercial = await view<StudioPriceIndexView>(`/api/studio/account/prices?kind=${first}&use=non_commercial`);
    const slowAgain = await hold("/api/studio/account/prices", (url) => url.searchParams.get("kind") === first && url.searchParams.get("use") === "commercial");
    await page.selectOption("#price-kind", first!);
    await slowAgain.seen;
    const nonCommercialAnswer = page.waitForResponse((response) => {
      const url = new URL(response.url());
      return url.pathname === "/api/studio/account/prices" && url.searchParams.get("use") === "non_commercial";
    });
    await page.click('label[for="price-use-non_commercial"]');
    await nonCommercialAnswer;
    await page.waitForTimeout(AFTER_ANSWER_MS);
    await slowAgain.release();
    expect({
      address: address(),
      title: await page.textContent("#answer-title"),
      kind: await page.inputValue("#price-kind"),
      nonCommercial: await checked("price-use-non_commercial"),
    }).toEqual({ address: { path: "/account/prices", query: { kind: first!, use: "non_commercial" } }, title: firstNonCommercial.kindLabel, kind: first!, nonCommercial: true });

    // Providers: non-commercial is chosen and answers late, then commercial is chosen and answers first. Commercial stays.
    await page.goto(`${stack.origin}/account/providers`, { waitUntil: "load" });
    await ready("providers");
    const commercial = await view<ProvidersPage>("/api/studio/account/providers");
    const nonCommercial = await view<ProvidersPage>("/api/studio/account/providers?use=non_commercial");
    const sounds = (matrix: StudioCapabilityMatrix) => matrix.rows.find((row) => row.provider === "elevenLabs")!.cells.find((cell) => cell.kind === "sound-effects")!.state;
    expect(sounds(commercial.matrix)).not.toBe(sounds(nonCommercial.matrix));
    const soundCell = 'main .cap-table tr[data-cap-provider="elevenLabs"] td[data-kind="sound-effects"]';
    const slowUse = await hold("/api/studio/account/providers", (url) => url.searchParams.get("use") === "non_commercial");
    await page.click('label[for="matrix-use-non_commercial"]');
    await slowUse.seen;
    const commercialAnswer = page.waitForResponse((response) => {
      const url = new URL(response.url());
      return url.pathname === "/api/studio/account/providers" && !url.searchParams.has("use");
    });
    await page.click('label[for="matrix-use-commercial"]');
    await commercialAnswer;
    await page.waitForTimeout(AFTER_ANSWER_MS);
    await slowUse.release();
    expect({
      address: address(),
      commercial: await checked("matrix-use-commercial"),
      sounds: await page.getAttribute(soundCell, "data-state"),
    }).toEqual({ address: { path: "/account/providers", query: {} }, commercial: true, sounds: sounds(commercial.matrix) });

    // The home draws its productions while the coverage read is held, and the notice joins them when it answers.
    const coverage = await view<StudioCoverage>("/api/studio/account/coverage");
    expect(coverage.setupLine).not.toBeNull();
    const slowCoverage = await hold("/api/studio/account/coverage", () => true);
    const homeAnswer = page.waitForResponse((response) => new URL(response.url()).pathname === "/api/studio/home");
    await page.goto(`${stack.origin}/studio`, { waitUntil: "load" });
    await slowCoverage.seen;
    await homeAnswer;
    await page.waitForTimeout(AFTER_ANSWER_MS);
    expect({ screen: await page.getAttribute("main", "data-screen"), head: await page.locator("main .studio > .studio-head h1").textContent({ timeout: 1_000 }).catch(() => null), notices: await page.locator("main .setup-notice").count() })
      .toEqual({ screen: "studio", head: "Productions", notices: 0 });
    await slowCoverage.release();
    expect(await page.textContent("main .setup-notice p")).toBe(`${coverage.headline} ${coverage.setupLine}`);
    expect(await page.evaluate(() => document.querySelector("main .studio > .studio-head")?.nextElementSibling?.classList.contains("setup-notice"))).toBe(true);

    // A coverage read that fails as a network error leaves the home drawn, without the notice.
    let refused = false;
    const coverageOnly = (url: URL) => url.pathname === "/api/studio/account/coverage";
    const refuse = async (route: Route) => {
      refused = true;
      await route.abort("failed");
    };
    await page.route(coverageOnly, refuse);
    await page.goto(`${stack.origin}/studio`, { waitUntil: "load" });
    await page.waitForSelector('main[data-ready="true"]', { timeout: 30_000 });
    await page.waitForTimeout(AFTER_ANSWER_MS);
    await page.unroute(coverageOnly, refuse);
    expect({ refused, screen: await page.getAttribute("main", "data-screen"), head: await page.locator("main .studio > .studio-head h1").textContent({ timeout: 1_000 }).catch(() => null), notices: await page.locator("main .setup-notice").count() })
      .toEqual({ refused: true, screen: "studio", head: "Productions", notices: 0 });

    // A coverage answer that arrives after the owner left the home adds nothing to the page they went to.
    const lateCoverage = await hold("/api/studio/account/coverage", () => true);
    await page.goto(`${stack.origin}/studio`, { waitUntil: "load" });
    await lateCoverage.seen;
    await ready("studio");
    await page.click('#topbar nav[aria-label="Account"] a[href="/account/providers"]');
    await ready("providers");
    await lateCoverage.release();
    expect({ screen: await page.getAttribute("main", "data-screen"), notices: await page.locator("main .setup-notice").count() }).toEqual({ screen: "providers", notices: 0 });

    expect(errors).toEqual([]);
    expect(outside).toEqual([]);
  }, BROWSER_TIMEOUT_MS);
});
