import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import type { Page, Request, Route } from "playwright";
import type { StudioPriceIndexView } from "../../../packages/pipeline/src/hosted/studio/price-index.ts";
import type { StudioCapabilityMatrix, StudioCoverage } from "../../../packages/pipeline/src/hosted/studio/provider-coverage.ts";
import { openBrowserSession, type BrowserSession } from "../proof/browser.ts";
import { isLoopbackHost } from "../server/config.ts";
import { startStudioLocalStack, type StudioLocalStack } from "../server/local-stack.ts";
import { testBundleDirectory } from "./bundle.ts";

/**
 * The capability pages and the owner's home when their reads answer late, out of order, refused, or not at all, on the real
 * local stack in an isolated headless browser (review 1, findings 3 and 10; review 2, findings 2 and 8). The browser holds
 * chosen API answers back through route interception, so two quick choices on Prices, Providers or Setup answer in reverse
 * order, the older one with its view or with a 404, and the home's coverage read answers after the home, after the owner
 * has left it, or fails as a network error. Each step waits for the newer screen to be drawn before the older answer is let
 * go, and then for the browser to report what became of the older request, so no step guesses how long a render takes. The
 * newest choice wins the page and its address; a superseded read is aborted, and its answer, a 404 included, never replaces
 * the screen. The home draws its productions on their own read and takes the setup notice only when it is still on screen.
 */

const BROWSER_TIMEOUT_MS = 900_000;
const OWNER = "owner@example.com";
/** The longest a held request may take to be reported finished or failed once it is let go: a deadline, not a wait. */
const SETTLE_MS = 30_000;
/** The answer a page gets for an address the server does not serve it, as an account page answers a refusal. */
const NOT_FOUND = { status: 404, body: { error: "not_found" } } as const;

type ProvidersPage = { readonly matrix: StudioCapabilityMatrix; readonly coverage: StudioCoverage };
/** What became of a held request: the page aborted it, or the answer reached the page. */
type Settled = "aborted" | "answered" | `failed: ${string}`;

declare global {
  /** The draw log a step keeps in the page: every screen drawn since it started, and the observer that keeps it. */
  interface Window {
    raceDraws?: string[];
    raceObserver?: MutationObserver;
  }
}

let stack: StudioLocalStack;
let session: BrowserSession;
let page: Page;
const outside: string[] = [];
const errors: string[] = [];
/** The holds a failed step left open, let go after it so the next step starts clean. */
const open: (() => void)[] = [];

beforeAll(async () => {
  stack = await startStudioLocalStack({ bundleDir: await testBundleDirectory(), accounts: [OWNER] });
  session = await openBrowserSession();
  page = session.page;
  page.on("pageerror", (error) => errors.push(error.message));
  session.context.on("request", (request) => {
    const url = URL.parse(request.url());
    if (url !== null && ["http:", "https:", "ws:", "wss:"].includes(url.protocol) && !isLoopbackHost(url.hostname)) outside.push(url.origin);
  });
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
  if ((await enrolled).status() !== 200) throw new Error("the passkey was not added");
}, BROWSER_TIMEOUT_MS);

afterEach(async () => {
  for (const release of open.splice(0)) release();
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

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

/** Marks the screen drawn now, so a later step can tell whether the page drew another in its place. */
async function mark(name: string): Promise<void> {
  await page.evaluate((name) => {
    const drawn = document.querySelector("main")?.firstElementChild;
    if (drawn === null || drawn === undefined) throw new Error("the page has drawn no screen to mark");
    drawn.setAttribute("data-race-mark", name);
  }, name);
}

/** Waits until the page has drawn `screen` in place of the one marked `name`. */
async function redrawnAfter(name: string, screen: string): Promise<void> {
  await page.waitForFunction(([name, screen]) => {
    const main = document.querySelector("main");
    const drawn = main?.firstElementChild;
    return main?.dataset.ready === "true" && main.dataset.screen === screen && drawn !== null && drawn !== undefined && drawn.getAttribute("data-race-mark") !== name;
  }, [name, screen] as const, { timeout: 30_000 });
}

/**
 * Starts a log of every screen the page draws from now on, in order, so a step can tell the newer screen was the only one
 * drawn: no error message or not-found page in between, and nothing after it. A screen is drawn when the page replaces the
 * children of `main`; the log takes the screen's name as the page set it for that draw.
 */
async function logDraws(): Promise<void> {
  await page.evaluate(() => {
    const main = document.querySelector("main");
    if (main === null) throw new Error("the page has no main");
    window.raceObserver?.disconnect();
    const draws: string[] = [];
    window.raceDraws = draws;
    window.raceObserver = new MutationObserver((records) => {
      if (records.some((record) => record.target === main)) draws.push(main.dataset.screen ?? "");
    });
    window.raceObserver.observe(main, { childList: true });
  });
}

/** The mark of the screen on the page now, what that screen is, and every screen drawn since the log started. */
async function onScreen(): Promise<{ readonly screen: string | null; readonly mark: string | null; readonly notFound: boolean; readonly draws: readonly string[] }> {
  return page.evaluate(() => {
    const main = document.querySelector("main");
    return {
      screen: main?.dataset.screen ?? null, mark: main?.firstElementChild?.getAttribute("data-race-mark") ?? null, notFound: document.getElementById("not-found-title") !== null,
      draws: window.raceDraws ?? ["the log was not started"],
    };
  });
}

/** What the browser reports became of one request: finished, or failed, and why. The deadline only names a request that hangs. */
function settledOf(request: Request): Promise<Settled> {
  const { promise, resolve, reject } = Promise.withResolvers<Settled>();
  const finished = (other: Request) => {
    if (other !== request) return;
    off();
    resolve("answered");
  };
  const failed = (other: Request) => {
    if (other !== request) return;
    off();
    const reason = other.failure()?.errorText ?? "unknown";
    resolve(reason.includes("ERR_ABORTED") ? "aborted" : `failed: ${reason}`);
  };
  const timer = setTimeout(() => {
    off();
    reject(new Error(`${request.url()} was neither finished nor failed`));
  }, SETTLE_MS);
  const off = () => {
    clearTimeout(timer);
    page.off("requestfinished", finished);
    page.off("requestfailed", failed);
  };
  page.on("requestfinished", finished);
  page.on("requestfailed", failed);
  return promise;
}

/**
 * Holds back the answer to every request of one API path that `matches` picks, until `release` is called; other requests
 * of the path pass. The held answer is the server's, or `answer` when one is given. `seen` resolves when the first held
 * request arrives. `release` lets the held answers go, ends the hold, and resolves with what the browser reports became of
 * each held request: the page aborted it, or the answer reached the page.
 */
async function hold(pathname: string, matches: (url: URL) => boolean, answer?: { readonly status: number; readonly body: unknown }): Promise<{ readonly seen: Promise<void>; release(): Promise<readonly Settled[]> }> {
  const arrived = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  open.push(released.resolve);
  const settled: Promise<Settled>[] = [];
  const onPath = (url: URL) => url.pathname === pathname;
  // A request that never comes fails the step by name instead of stalling the test: a deadline, not a wait.
  const late = setTimeout(() => arrived.reject(new Error(`no request of ${pathname} arrived to hold`)), 30_000);
  const handler = async (route: Route) => {
    if (!matches(new URL(route.request().url()))) return route.continue();
    settled.push(settledOf(route.request()));
    clearTimeout(late);
    arrived.resolve();
    const response = answer === undefined ? await route.fetch() : null;
    await released.promise;
    // A request the page has aborted takes no answer; what became of it is the browser's report.
    await (response === null ? route.fulfill({ status: answer!.status, json: answer!.body }) : route.fulfill({ response })).catch(() => undefined);
  };
  await page.route(onPath, handler);
  return {
    seen: arrived.promise,
    release: async () => {
      released.resolve();
      const reports = await Promise.all(settled);
      await page.unroute(onPath, handler);
      return reports;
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

/** Two kinds of work other than shots, with the second's view, read as the client reads them. */
async function otherKinds(): Promise<{ readonly first: string; readonly second: string; readonly secondView: StudioPriceIndexView }> {
  const shots = await view<StudioPriceIndexView>("/api/studio/account/prices?kind=shots");
  const [first, second] = shots.kinds.filter((kind) => kind.id !== shots.kind).map((kind) => kind.id);
  return { first: first!, second: second!, secondView: await view<StudioPriceIndexView>(`/api/studio/account/prices?kind=${second}`) };
}

/** Whether a Prices read names this kind and use. The client names the use on every read of Prices. */
const pricesOf = (kind: string, use: string) => (url: URL) => url.searchParams.get("kind") === kind && url.searchParams.get("use") === use;

describe("the capability pages and the owner's home when reads answer late", () => {
  test("Prices: of two quick kind choices answered in reverse order, the second is drawn and the first is aborted", async () => {
    await page.goto(`${stack.origin}/account/prices?kind=shots`, { waitUntil: "load" });
    await ready("prices");
    const { first, second, secondView } = await otherKinds();
    const firstView = await view<StudioPriceIndexView>(`/api/studio/account/prices?kind=${first}`);
    expect(firstView.kindLabel).not.toBe(secondView.kindLabel);
    const slowKind = await hold("/api/studio/account/prices", pricesOf(first, "commercial"));
    await page.selectOption("#price-kind", first);
    await slowKind.seen;
    await mark("before");
    await logDraws();
    await page.selectOption("#price-kind", second);
    await redrawnAfter("before", "prices");
    await mark("newest");
    expect(await slowKind.release()).toEqual(["aborted"]);
    expect({
      address: address(),
      title: await page.textContent("#answer-title"),
      kind: await page.inputValue("#price-kind"),
      drawn: await onScreen(),
    }).toEqual({ address: { path: "/account/prices", query: { kind: second } }, title: secondView.kindLabel, kind: second, drawn: { screen: "prices", mark: "newest", notFound: false, draws: ["prices"] } });
  }, BROWSER_TIMEOUT_MS);

  test("Prices: a kind choice still being read is the base of the next use choice, which keeps that kind and wins", async () => {
    await page.goto(`${stack.origin}/account/prices?kind=shots`, { waitUntil: "load" });
    await ready("prices");
    const { first } = await otherKinds();
    const firstNonCommercial = await view<StudioPriceIndexView>(`/api/studio/account/prices?kind=${first}&use=non_commercial`);
    const slowKind = await hold("/api/studio/account/prices", pricesOf(first, "commercial"));
    await page.selectOption("#price-kind", first);
    await slowKind.seen;
    await mark("before");
    await logDraws();
    await page.click('label[for="price-use-non_commercial"]');
    await redrawnAfter("before", "prices");
    await mark("newest");
    expect(await slowKind.release()).toEqual(["aborted"]);
    expect({
      address: address(),
      title: await page.textContent("#answer-title"),
      kind: await page.inputValue("#price-kind"),
      nonCommercial: await checked("price-use-non_commercial"),
      drawn: await onScreen(),
    }).toEqual({
      address: { path: "/account/prices", query: { kind: first, use: "non_commercial" } }, title: firstNonCommercial.kindLabel, kind: first, nonCommercial: true,
      drawn: { screen: "prices", mark: "newest", notFound: false, draws: ["prices"] },
    });
  }, BROWSER_TIMEOUT_MS);

  test("Prices: a superseded read that answers 404 after the newer kind is drawn leaves the newer kind on screen", async () => {
    await page.goto(`${stack.origin}/account/prices?kind=shots`, { waitUntil: "load" });
    await ready("prices");
    const { first, second, secondView } = await otherKinds();
    const refused = await hold("/api/studio/account/prices", pricesOf(first, "commercial"), NOT_FOUND);
    await page.selectOption("#price-kind", first);
    await refused.seen;
    await mark("before");
    await logDraws();
    await page.selectOption("#price-kind", second);
    await redrawnAfter("before", "prices");
    await mark("newest");
    expect(await refused.release()).toEqual(["aborted"]);
    expect({ address: address(), title: await page.textContent("#answer-title"), drawn: await onScreen() })
      .toEqual({ address: { path: "/account/prices", query: { kind: second } }, title: secondView.kindLabel, drawn: { screen: "prices", mark: "newest", notFound: false, draws: ["prices"] } });
  }, BROWSER_TIMEOUT_MS);

  test("Providers: non-commercial answers after commercial was chosen and drawn, and commercial stays, its own legend with it", async () => {
    await page.goto(`${stack.origin}/account/providers`, { waitUntil: "load" });
    await ready("providers");
    const commercial = await view<ProvidersPage>("/api/studio/account/providers");
    const nonCommercial = await view<ProvidersPage>("/api/studio/account/providers?use=non_commercial");
    // The table is drawn from the view of the use that won: its switch and its legend are that view's.
    expect(commercial.matrix.use).toBe("commercial");
    expect(nonCommercial.matrix.use).toBe("non_commercial");
    const slowUse = await hold("/api/studio/account/providers", (url) => url.searchParams.get("use") === "non_commercial");
    await page.click('label[for="matrix-use-non_commercial"]');
    await slowUse.seen;
    await mark("before");
    await logDraws();
    await page.click('label[for="matrix-use-commercial"]');
    await redrawnAfter("before", "providers");
    await mark("newest");
    expect(await slowUse.release()).toEqual(["aborted"]);
    expect({
      address: address(),
      commercial: await checked("matrix-use-commercial"),
      legend: await page.locator("main .legend dd").allTextContents(),
      drawn: await onScreen(),
    }).toEqual({ address: { path: "/account/providers", query: {} }, commercial: true, legend: commercial.matrix.legend.map((item) => item.line), drawn: { screen: "providers", mark: "newest", notFound: false, draws: ["providers"] } });
  }, BROWSER_TIMEOUT_MS);

  test("Providers: a superseded read that answers 404 after the newer use is drawn leaves the newer use on screen", async () => {
    await page.goto(`${stack.origin}/account/providers`, { waitUntil: "load" });
    await ready("providers");
    const refused = await hold("/api/studio/account/providers", (url) => url.searchParams.get("use") === "non_commercial", NOT_FOUND);
    await page.click('label[for="matrix-use-non_commercial"]');
    await refused.seen;
    await mark("before");
    await logDraws();
    await page.click('label[for="matrix-use-commercial"]');
    await redrawnAfter("before", "providers");
    await mark("newest");
    expect(await refused.release()).toEqual(["aborted"]);
    expect({ address: address(), commercial: await checked("matrix-use-commercial"), drawn: await onScreen() })
      .toEqual({ address: { path: "/account/providers", query: {} }, commercial: true, drawn: { screen: "providers", mark: "newest", notFound: false, draws: ["providers"] } });
  }, BROWSER_TIMEOUT_MS);

  test("Setup: of two quick use switches answered in reverse order, the second is drawn and the first is aborted", async () => {
    await page.goto(`${stack.origin}/account/setup`, { waitUntil: "load" });
    await ready("setup");
    const slowUse = await hold("/api/studio/account/setup", (url) => url.searchParams.get("use") === "non_commercial");
    await page.click('label[for="setup-use-non_commercial"]');
    await slowUse.seen;
    await mark("before");
    await logDraws();
    await page.click('label[for="setup-use-commercial"]');
    await redrawnAfter("before", "setup");
    await mark("newest");
    expect(await slowUse.release()).toEqual(["aborted"]);
    expect({ address: address(), commercial: await checked("setup-use-commercial"), drawn: await onScreen() })
      .toEqual({ address: { path: "/account/setup", query: {} }, commercial: true, drawn: { screen: "setup", mark: "newest", notFound: false, draws: ["setup"] } });
  }, BROWSER_TIMEOUT_MS);

  test("Setup: a superseded read that answers 404 after the newer use is drawn leaves the newer use on screen", async () => {
    await page.goto(`${stack.origin}/account/setup`, { waitUntil: "load" });
    await ready("setup");
    const refused = await hold("/api/studio/account/setup", (url) => url.searchParams.get("use") === "non_commercial", NOT_FOUND);
    await page.click('label[for="setup-use-non_commercial"]');
    await refused.seen;
    await mark("before");
    await logDraws();
    await page.click('label[for="setup-use-commercial"]');
    await redrawnAfter("before", "setup");
    await mark("newest");
    expect(await refused.release()).toEqual(["aborted"]);
    expect({ address: address(), commercial: await checked("setup-use-commercial"), drawn: await onScreen() })
      .toEqual({ address: { path: "/account/setup", query: {} }, commercial: true, drawn: { screen: "setup", mark: "newest", notFound: false, draws: ["setup"] } });
  }, BROWSER_TIMEOUT_MS);

  test("the home draws its productions while the coverage read is held, and the notice joins them when it answers", async () => {
    const coverage = await view<StudioCoverage>("/api/studio/account/coverage");
    expect(coverage.setupLine).not.toBeNull();
    const slowCoverage = await hold("/api/studio/account/coverage", () => true);
    await page.goto(`${stack.origin}/studio`, { waitUntil: "load" });
    await slowCoverage.seen;
    await ready("studio");
    // The coverage read is still held here, so whatever the home has drawn, it has drawn without it.
    expect({ head: await page.locator("main .studio > .studio-head h1").textContent({ timeout: 30_000 }), notices: await page.locator("main .setup-notice").count() })
      .toEqual({ head: "Productions", notices: 0 });
    expect(await slowCoverage.release()).toEqual(["answered"]);
    expect(await page.textContent("main .setup-notice p")).toBe(`${coverage.headline} ${coverage.setupLine}`);
    expect(await page.evaluate(() => document.querySelector("main .studio > .studio-head")?.nextElementSibling?.classList.contains("setup-notice"))).toBe(true);
  }, BROWSER_TIMEOUT_MS);

  test("a coverage read that fails as a network error leaves the home drawn, without the notice", async () => {
    const coverageOnly = (url: URL) => url.pathname === "/api/studio/account/coverage";
    await page.route(coverageOnly, (route) => route.abort("failed"));
    const failedRead = page.waitForEvent("requestfailed", { predicate: (request) => coverageOnly(new URL(request.url())), timeout: 30_000 });
    await page.goto(`${stack.origin}/studio`, { waitUntil: "load" });
    await ready("studio");
    expect((await failedRead).failure()?.errorText).toContain("ERR_FAILED");
    await page.unroute(coverageOnly);
    expect({ screen: await page.getAttribute("main", "data-screen"), head: await page.locator("main .studio > .studio-head h1").textContent({ timeout: 30_000 }), notices: await page.locator("main .setup-notice").count() })
      .toEqual({ screen: "studio", head: "Productions", notices: 0 });
  }, BROWSER_TIMEOUT_MS);

  test("a coverage read still held when the owner leaves the home is aborted and adds nothing to the page they went to", async () => {
    const lateCoverage = await hold("/api/studio/account/coverage", () => true);
    await page.goto(`${stack.origin}/studio`, { waitUntil: "load" });
    await lateCoverage.seen;
    await ready("studio");
    await page.click('#topbar nav[aria-label="Account"] a[href="/account/providers"]');
    await ready("providers");
    await mark("providers");
    await logDraws();
    expect(await lateCoverage.release()).toEqual(["aborted"]);
    expect({ drawn: await onScreen(), notices: await page.locator("main .setup-notice").count() }).toEqual({ drawn: { screen: "providers", mark: "providers", notFound: false, draws: [] }, notices: 0 });
  }, BROWSER_TIMEOUT_MS);

  test("no step raised a page error or reached outside the loopback stack", () => {
    expect(errors).toEqual([]);
    expect(outside).toEqual([]);
  });
});
